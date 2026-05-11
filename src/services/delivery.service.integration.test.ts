import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { prisma } from './prisma-client';
import { DeliveryService, MaxAttemptsExceededError } from './delivery.service';
import {
  DeliveryExecutor,
  RetryStrategy,
  SignatureGenerator,
  HttpClient,
  HttpRequest,
  HttpResponse
} from '../core';

class ConfigurableHttpClient implements HttpClient {
  private responseHandler: (request: HttpRequest) => Promise<HttpResponse>;

  constructor() {
    this.responseHandler = async () => ({
      statusCode: 200,
      durationMs: 50
    });
  }

  setResponseHandler(handler: (request: HttpRequest) => Promise<HttpResponse>): void {
    this.responseHandler = handler;
  }

  async post(request: HttpRequest): Promise<HttpResponse> {
    return this.responseHandler(request);
  }
}

describe('DeliveryService - 真实数据库集成测试', () => {
  let httpClient: ConfigurableHttpClient;
  let signatureGenerator: SignatureGenerator;
  let deliveryExecutor: DeliveryExecutor;
  let retryStrategy: RetryStrategy;
  let deliveryService: DeliveryService;

  beforeAll(async () => {
    httpClient = new ConfigurableHttpClient();
    signatureGenerator = new SignatureGenerator();
    deliveryExecutor = new DeliveryExecutor(httpClient, signatureGenerator);
    retryStrategy = new RetryStrategy({
      maxAttempts: 5,
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      backoffMultiplier: 2
    });
    deliveryService = new DeliveryService(deliveryExecutor, retryStrategy);
  });

  afterAll(async () => {
    await prisma.deliveryAttempt.deleteMany({});
    await prisma.webhookEvent.deleteMany({});
    await prisma.webhookEndpoint.deleteMany({});
  });

  beforeEach(async () => {
    await prisma.deliveryAttempt.deleteMany({});
    await prisma.webhookEvent.deleteMany({});
    await prisma.webhookEndpoint.deleteMany({});
    
    httpClient.setResponseHandler(async () => ({
      statusCode: 200,
      durationMs: 50
    }));
  });

  describe('成功重试场景 - 真实落库验证', () => {
    it('应创建 WebhookEndpoint、WebhookEvent、DeliveryAttempt 并成功重试', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://test.example.com/webhook/receiver',
          eventTypes: 'order.created,payment.failed',
          secret: 'test-integration-secret-key-12345',
          isActive: true
        }
      });

      expect(endpoint.id).toBeDefined();
      expect(endpoint.url).toBe('https://test.example.com/webhook/receiver');
      expect(endpoint.secret).toBe('test-integration-secret-key-12345');

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'order.created',
          payload: JSON.stringify({
            orderId: 'ORD-2024-001',
            customerId: 'CUST-001',
            amount: 99.99,
            items: ['product-a', 'product-b']
          })
        }
      });

      expect(event.id).toBeDefined();
      expect(event.eventType).toBe('order.created');

      httpClient.setResponseHandler(async () => ({
        statusCode: 503,
        durationMs: 120,
        errorMessage: 'Service Unavailable - Temporary outage'
      }));

      const firstAttempt = await deliveryService.executeDelivery(
        event,
        endpoint,
        1
      );

      expect(firstAttempt.id).toBeDefined();
      expect(firstAttempt.eventId).toBe(event.id);
      expect(firstAttempt.endpointId).toBe(endpoint.id);
      expect(firstAttempt.statusCode).toBe(503);
      expect(firstAttempt.isSuccess).toBe(false);
      expect(firstAttempt.errorMessage).toBe('Service Unavailable - Temporary outage');
      expect(firstAttempt.attemptNumber).toBe(1);
      expect(firstAttempt.durationMs).toBe(120);

      const savedFirstAttempt = await prisma.deliveryAttempt.findUnique({
        where: { id: firstAttempt.id },
        include: { event: true, endpoint: true }
      });

      expect(savedFirstAttempt).not.toBeNull();
      expect(savedFirstAttempt?.statusCode).toBe(503);
      expect(savedFirstAttempt?.isSuccess).toBe(false);
      expect(savedFirstAttempt?.event?.id).toBe(event.id);
      expect(savedFirstAttempt?.endpoint?.id).toBe(endpoint.id);

      const attemptCountAfterFirst = await deliveryService.getAttemptCount(event.id, endpoint.id);
      expect(attemptCountAfterFirst).toBe(1);
      expect(await deliveryService.isMaxAttemptsReached(event.id, endpoint.id)).toBe(false);

      httpClient.setResponseHandler(async () => ({
        statusCode: 200,
        durationMs: 45
      }));

      const retryAttempt = await deliveryService.retryDelivery(firstAttempt.id);

      expect(retryAttempt.id).toBeDefined();
      expect(retryAttempt.id).not.toBe(firstAttempt.id);
      expect(retryAttempt.eventId).toBe(event.id);
      expect(retryAttempt.endpointId).toBe(endpoint.id);
      expect(retryAttempt.statusCode).toBe(200);
      expect(retryAttempt.isSuccess).toBe(true);
      expect(retryAttempt.errorMessage).toBeNull();
      expect(retryAttempt.attemptNumber).toBe(2);

      const savedRetryAttempt = await prisma.deliveryAttempt.findUnique({
        where: { id: retryAttempt.id }
      });

      expect(savedRetryAttempt).not.toBeNull();
      expect(savedRetryAttempt?.statusCode).toBe(200);
      expect(savedRetryAttempt?.isSuccess).toBe(true);
      expect(savedRetryAttempt?.attemptNumber).toBe(2);

      const allAttempts = await prisma.deliveryAttempt.findMany({
        where: { eventId: event.id, endpointId: endpoint.id },
        orderBy: { attemptNumber: 'asc' }
      });

      expect(allAttempts.length).toBe(2);
      expect(allAttempts[0].attemptNumber).toBe(1);
      expect(allAttempts[0].statusCode).toBe(503);
      expect(allAttempts[0].isSuccess).toBe(false);
      expect(allAttempts[1].attemptNumber).toBe(2);
      expect(allAttempts[1].statusCode).toBe(200);
      expect(allAttempts[1].isSuccess).toBe(true);

      const finalAttemptCount = await deliveryService.getAttemptCount(event.id, endpoint.id);
      expect(finalAttemptCount).toBe(2);

      const remainingAttempts = await deliveryService.getRemainingAttempts(event.id, endpoint.id);
      expect(remainingAttempts).toBe(3);
    });

    it('应验证 canRetry 方法与数据库记录的一致性', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://retry-test.example.com/webhook',
          eventTypes: '*',
          secret: 'retry-test-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'payment.failed',
          payload: JSON.stringify({ paymentId: 'PAY-001' })
        }
      });

      const testCases = [
        { statusCode: 200, canRetry: false, description: '200 成功 - 不可重试' },
        { statusCode: 400, canRetry: false, description: '400 Bad Request - 不可重试' },
        { statusCode: 404, canRetry: false, description: '404 Not Found - 不可重试' },
        { statusCode: 408, canRetry: true, description: '408 Timeout - 可重试' },
        { statusCode: 429, canRetry: true, description: '429 Too Many Requests - 可重试' },
        { statusCode: 500, canRetry: true, description: '500 Internal Error - 可重试' },
        { statusCode: 502, canRetry: true, description: '502 Bad Gateway - 可重试' },
        { statusCode: 503, canRetry: true, description: '503 Service Unavailable - 可重试' },
        { statusCode: 504, canRetry: true, description: '504 Gateway Timeout - 可重试' },
      ];

      for (const tc of testCases) {
        httpClient.setResponseHandler(async () => ({
          statusCode: tc.statusCode,
          durationMs: 50,
          errorMessage: tc.canRetry ? `HTTP ${tc.statusCode}` : undefined
        }));

        const attempt = await deliveryService.executeDelivery(event, endpoint, 1);
        
        const savedAttempt = await prisma.deliveryAttempt.findUnique({
          where: { id: attempt.id }
        });

        expect(savedAttempt).not.toBeNull();
        expect(savedAttempt?.statusCode).toBe(tc.statusCode);
        
        expect(deliveryService.canRetry(savedAttempt?.statusCode ?? undefined)).toBe(tc.canRetry);

        await prisma.deliveryAttempt.deleteMany({
          where: { eventId: event.id, endpointId: endpoint.id }
        });
      }
    });
  });

  describe('statusCode 为 0 的失败落库 - 网络异常场景', () => {
    it('网络异常时应记录 statusCode 为 0 的 DeliveryAttempt 到数据库', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://offline.example.com/unreachable',
          eventTypes: '*',
          secret: 'network-error-test-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'user.updated',
          payload: JSON.stringify({
            userId: 'USER-007',
            changes: ['email', 'phone']
          })
        }
      });

      const networkErrorMessage = 'connect ECONNREFUSED 192.168.1.100:443';

      httpClient.setResponseHandler(async () => {
        throw new Error(networkErrorMessage);
      });

      const attempt = await deliveryService.executeDelivery(event, endpoint, 1);

      expect(attempt.id).toBeDefined();
      expect(attempt.eventId).toBe(event.id);
      expect(attempt.endpointId).toBe(endpoint.id);
      expect(attempt.statusCode).toBe(0);
      expect(attempt.isSuccess).toBe(false);
      expect(attempt.errorMessage).toBe(networkErrorMessage);
      expect(attempt.durationMs).toBe(0);
      expect(attempt.attemptNumber).toBe(1);

      const savedAttempt = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt.id },
        include: { event: true, endpoint: true }
      });

      expect(savedAttempt).not.toBeNull();
      expect(savedAttempt?.statusCode).toBe(0);
      expect(savedAttempt?.isSuccess).toBe(false);
      expect(savedAttempt?.errorMessage).toBe(networkErrorMessage);
      expect(savedAttempt?.durationMs).toBe(0);
      expect(savedAttempt?.attemptNumber).toBe(1);

      expect(savedAttempt?.event?.id).toBe(event.id);
      expect(savedAttempt?.event?.eventType).toBe('user.updated');
      expect(savedAttempt?.endpoint?.id).toBe(endpoint.id);
      expect(savedAttempt?.endpoint?.url).toBe('https://offline.example.com/unreachable');

      expect(deliveryService.canRetry(savedAttempt?.statusCode)).toBe(true);
      expect(deliveryService.canRetry(0)).toBe(true);
      expect(deliveryService.canRetry(null)).toBe(true);
      expect(deliveryService.canRetry(undefined)).toBe(true);

      const attemptCount = await deliveryService.getAttemptCount(event.id, endpoint.id);
      expect(attemptCount).toBe(1);

      const isMaxReached = await deliveryService.isMaxAttemptsReached(event.id, endpoint.id);
      expect(isMaxReached).toBe(false);

      const remaining = await deliveryService.getRemainingAttempts(event.id, endpoint.id);
      expect(remaining).toBe(4);
    });

    it('网络异常后应允许重试并成功', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://flaky.example.com/webhook',
          eventTypes: '*',
          secret: 'flaky-service-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'notification.sent',
          payload: JSON.stringify({ notificationId: 'NOTIF-999' })
        }
      });

      httpClient.setResponseHandler(async () => {
        throw new Error('DNS resolution failed: ENOTFOUND flaky.example.com');
      });

      const failedAttempt = await deliveryService.executeDelivery(event, endpoint, 1);

      expect(failedAttempt.statusCode).toBe(0);
      expect(failedAttempt.isSuccess).toBe(false);

      const savedFailed = await prisma.deliveryAttempt.findUnique({
        where: { id: failedAttempt.id }
      });
      expect(savedFailed?.statusCode).toBe(0);

      httpClient.setResponseHandler(async () => ({
        statusCode: 202,
        durationMs: 75
      }));

      const savedFailedWithDetails = await prisma.deliveryAttempt.findUnique({
        where: { id: failedAttempt.id },
        include: { event: true, endpoint: true }
      });

      expect(savedFailedWithDetails).not.toBeNull();
      expect(savedFailedWithDetails?.event).not.toBeNull();
      expect(savedFailedWithDetails?.endpoint).not.toBeNull();

      const successAttempt = await deliveryService.retryDelivery(failedAttempt.id);

      expect(successAttempt.statusCode).toBe(202);
      expect(successAttempt.isSuccess).toBe(true);
      expect(successAttempt.attemptNumber).toBe(2);

      const allAttempts = await prisma.deliveryAttempt.findMany({
        where: { eventId: event.id, endpointId: endpoint.id },
        orderBy: { attemptNumber: 'asc' }
      });

      expect(allAttempts.length).toBe(2);
      expect(allAttempts[0].statusCode).toBe(0);
      expect(allAttempts[0].isSuccess).toBe(false);
      expect(allAttempts[1].statusCode).toBe(202);
      expect(allAttempts[1].isSuccess).toBe(true);
    });

    it('多次网络异常后最终成功的完整流程', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://very-flaky.example.com/api/webhook',
          eventTypes: '*',
          secret: 'very-flaky-secret-key'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'order.shipped',
          payload: JSON.stringify({
            orderId: 'ORDER-SHIPPED-001',
            trackingNumber: 'TRK-1234567890'
          })
        }
      });

      let attemptCounter = 0;
      const responses: Array<{ type: 'error' | 'success'; message?: string; statusCode?: number }> = [
        { type: 'error', message: 'Connection reset by peer' },
        { type: 'error', message: 'Timeout awaiting response' },
        { type: 'success', statusCode: 200 }
      ];

      httpClient.setResponseHandler(async () => {
        const response = responses[attemptCounter];
        attemptCounter++;

        if (response.type === 'error') {
          throw new Error(response.message!);
        }

        return {
          statusCode: response.statusCode!,
          durationMs: 50
        };
      });

      const attempt1 = await deliveryService.executeDelivery(event, endpoint, 1);
      expect(attempt1.statusCode).toBe(0);
      expect(attempt1.isSuccess).toBe(false);
      expect(attempt1.errorMessage).toBe('Connection reset by peer');

      const savedAttempt1 = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt1.id }
      });
      expect(savedAttempt1?.statusCode).toBe(0);

      const savedAttempt1WithDetails = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt1.id },
        include: { event: true, endpoint: true }
      });

      const attempt2 = await deliveryService.retryDelivery(attempt1.id);
      expect(attempt2.statusCode).toBe(0);
      expect(attempt2.isSuccess).toBe(false);
      expect(attempt2.errorMessage).toBe('Timeout awaiting response');

      const savedAttempt2 = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt2.id }
      });
      expect(savedAttempt2?.statusCode).toBe(0);

      const savedAttempt2WithDetails = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt2.id },
        include: { event: true, endpoint: true }
      });

      const attempt3 = await deliveryService.retryDelivery(attempt2.id);
      expect(attempt3.statusCode).toBe(200);
      expect(attempt3.isSuccess).toBe(true);

      const allAttempts = await prisma.deliveryAttempt.findMany({
        where: { eventId: event.id, endpointId: endpoint.id },
        orderBy: { attemptNumber: 'asc' }
      });

      expect(allAttempts.length).toBe(3);
      
      expect(allAttempts[0].attemptNumber).toBe(1);
      expect(allAttempts[0].statusCode).toBe(0);
      expect(allAttempts[0].isSuccess).toBe(false);
      expect(allAttempts[0].errorMessage).toBe('Connection reset by peer');

      expect(allAttempts[1].attemptNumber).toBe(2);
      expect(allAttempts[1].statusCode).toBe(0);
      expect(allAttempts[1].isSuccess).toBe(false);
      expect(allAttempts[1].errorMessage).toBe('Timeout awaiting response');

      expect(allAttempts[2].attemptNumber).toBe(3);
      expect(allAttempts[2].statusCode).toBe(200);
      expect(allAttempts[2].isSuccess).toBe(true);
      expect(allAttempts[2].errorMessage).toBeNull();

      const finalCount = await deliveryService.getAttemptCount(event.id, endpoint.id);
      expect(finalCount).toBe(3);

      const isMaxReached = await deliveryService.isMaxAttemptsReached(event.id, endpoint.id);
      expect(isMaxReached).toBe(false);
    });

    it('网络异常 (statusCode: 0) 与其他可重试状态码的行为一致性', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://comparison-test.example.com/webhook',
          eventTypes: '*',
          secret: 'comparison-test-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'test.comparison',
          payload: JSON.stringify({ test: true })
        }
      });

      httpClient.setResponseHandler(async () => {
        throw new Error('Network error for comparison test');
      });

      const networkErrorAttempt = await deliveryService.executeDelivery(event, endpoint, 1);
      expect(networkErrorAttempt.statusCode).toBe(0);

      await prisma.deliveryAttempt.deleteMany({});

      httpClient.setResponseHandler(async () => ({
        statusCode: 503,
        durationMs: 100,
        errorMessage: 'Service Unavailable'
      }));

      const serverErrorAttempt = await deliveryService.executeDelivery(event, endpoint, 1);
      expect(serverErrorAttempt.statusCode).toBe(503);

      expect(deliveryService.canRetry(networkErrorAttempt.statusCode)).toBe(true);
      expect(deliveryService.canRetry(serverErrorAttempt.statusCode)).toBe(true);

      expect(deliveryService.canRetry(0)).toBe(deliveryService.canRetry(503));
      expect(deliveryService.canRetry(0)).toBe(deliveryService.canRetry(500));
      expect(deliveryService.canRetry(0)).toBe(deliveryService.canRetry(408));
    });
  });

  describe('超出最大尝试次数 - 真实数据库验证', () => {
    it('达到最大尝试次数后应抛出 MaxAttemptsExceededError', async () => {
      const limitedRetryStrategy = new RetryStrategy({
        maxAttempts: 2,
        baseDelayMs: 1000,
        maxDelayMs: 60000,
        backoffMultiplier: 2
      });

      const limitedDeliveryService = new DeliveryService(deliveryExecutor, limitedRetryStrategy);

      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'https://always-down.example.com/webhook',
          eventTypes: '*',
          secret: 'always-down-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'max.attempts.test',
          payload: JSON.stringify({ maxAttempts: 2 })
        }
      });

      httpClient.setResponseHandler(async () => {
        throw new Error('Permanent network failure');
      });

      const attempt1 = await limitedDeliveryService.executeDelivery(event, endpoint, 1);
      expect(attempt1.statusCode).toBe(0);
      expect(attempt1.attemptNumber).toBe(1);

      const countAfter1 = await limitedDeliveryService.getAttemptCount(event.id, endpoint.id);
      expect(countAfter1).toBe(1);
      expect(await limitedDeliveryService.isMaxAttemptsReached(event.id, endpoint.id)).toBe(false);

      const savedAttempt1 = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt1.id },
        include: { event: true, endpoint: true }
      });

      const attempt2 = await limitedDeliveryService.retryDelivery(attempt1.id);
      expect(attempt2.statusCode).toBe(0);
      expect(attempt2.attemptNumber).toBe(2);

      const countAfter2 = await limitedDeliveryService.getAttemptCount(event.id, endpoint.id);
      expect(countAfter2).toBe(2);
      expect(await limitedDeliveryService.isMaxAttemptsReached(event.id, endpoint.id)).toBe(true);

      const savedAttempt2 = await prisma.deliveryAttempt.findUnique({
        where: { id: attempt2.id },
        include: { event: true, endpoint: true }
      });

      await expect(
        limitedDeliveryService.retryDelivery(attempt2.id)
      ).rejects.toThrow(MaxAttemptsExceededError);

      await expect(
        limitedDeliveryService.retryDelivery(attempt2.id)
      ).rejects.toThrow('Maximum attempts (2) exceeded');

      const allAttempts = await prisma.deliveryAttempt.findMany({
        where: { eventId: event.id, endpointId: endpoint.id },
        orderBy: { attemptNumber: 'asc' }
      });

      expect(allAttempts.length).toBe(2);
      allAttempts.forEach((a) => {
        expect(a.statusCode).toBe(0);
        expect(a.isSuccess).toBe(false);
      });
    });
  });
});
