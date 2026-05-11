import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { DeliveryService, MaxAttemptsExceededError } from './delivery.service';
import { 
  DeliveryExecutor, 
  DeliveryResult,
  RetryStrategy,
  RetryConfig,
  MockHttpClient,
  SignatureGenerator,
  HttpClient,
  HttpRequest,
  HttpResponse
} from '../core';

const deliveryQuerySchema = z.object({
  eventType: z.string().optional(),
  endpointId: z.string().uuid().optional(),
  status: z.enum(['success', 'failed']).optional(),
  createdAfter: z.string().optional(),
  createdBefore: z.string().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional()
}).strict();

vi.mock('./prisma-client', () => {
  const mockDeliveryAttempt = {
    count: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  };
  
  const mockWebhookEvent = {
    findUnique: vi.fn(),
    create: vi.fn(),
    deleteMany: vi.fn(),
  };
  
  const mockWebhookEndpoint = {
    findUnique: vi.fn(),
    create: vi.fn(),
    deleteMany: vi.fn(),
  };

  return {
    prisma: {
      deliveryAttempt: mockDeliveryAttempt,
      webhookEvent: mockWebhookEvent,
      webhookEndpoint: mockWebhookEndpoint,
    }
  };
});

import { prisma } from './prisma-client';

class MockHttpClientWithConfigurableResponse implements HttpClient {
  private responseHandler: (request: HttpRequest) => Promise<HttpResponse>;

  constructor(responseHandler?: (request: HttpRequest) => Promise<HttpResponse>) {
    this.responseHandler = responseHandler || (async () => ({
      statusCode: 200,
      durationMs: 10
    }));
  }

  setResponseHandler(handler: (request: HttpRequest) => Promise<HttpResponse>): void {
    this.responseHandler = handler;
  }

  async post(request: HttpRequest): Promise<HttpResponse> {
    return this.responseHandler(request);
  }
}

interface TestFixtures {
  retryStrategy: RetryStrategy;
  mockHttpClient: MockHttpClientWithConfigurableResponse;
  signatureGenerator: SignatureGenerator;
  deliveryExecutor: DeliveryExecutor;
  deliveryService: DeliveryService;
}

function createTestFixtures(retryConfig?: RetryConfig): TestFixtures {
  const retryStrategy = new RetryStrategy(retryConfig || {
    maxAttempts: 5,
    baseDelayMs: 1000,
    maxDelayMs: 60000,
    backoffMultiplier: 2
  });
  
  const mockHttpClient = new MockHttpClientWithConfigurableResponse();
  const signatureGenerator = new SignatureGenerator();
  const deliveryExecutor = new DeliveryExecutor(mockHttpClient, signatureGenerator);
  const deliveryService = new DeliveryService(deliveryExecutor, retryStrategy);

  return {
    retryStrategy,
    mockHttpClient,
    signatureGenerator,
    deliveryExecutor,
    deliveryService
  };
}

interface TestWebhookEvent {
  id: string;
  eventType: string;
  payload: string;
  createdAt: Date;
}

interface TestWebhookEndpoint {
  id: string;
  url: string;
  eventTypes: string;
  secret: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface TestDeliveryAttempt {
  id: string;
  eventId: string;
  endpointId: string;
  statusCode: number | null;
  durationMs: number;
  isSuccess: boolean;
  errorMessage: string | null;
  attemptNumber: number;
  createdAt: Date;
  event?: TestWebhookEvent;
  endpoint?: TestWebhookEndpoint;
}

function createTestEvent(overrides?: Partial<TestWebhookEvent>): TestWebhookEvent {
  return {
    id: 'event-' + Math.random().toString(36).substring(2, 10),
    eventType: 'order.created',
    payload: JSON.stringify({ orderId: 'ORD-001' }),
    createdAt: new Date(),
    ...overrides
  };
}

function createTestEndpoint(overrides?: Partial<TestWebhookEndpoint>): TestWebhookEndpoint {
  return {
    id: 'endpoint-' + Math.random().toString(36).substring(2, 10),
    url: 'https://example.com/webhook',
    eventTypes: '*',
    secret: 'test-secret-key',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  };
}

function createTestAttempt(overrides?: Partial<TestDeliveryAttempt>): TestDeliveryAttempt {
  return {
    id: 'attempt-' + Math.random().toString(36).substring(2, 10),
    eventId: 'event-123',
    endpointId: 'endpoint-123',
    statusCode: 200,
    durationMs: 50,
    isSuccess: true,
    errorMessage: null,
    attemptNumber: 1,
    createdAt: new Date(),
    ...overrides
  };
}

describe('Delivery Query Schema Validation', () => {
  describe('status parameter validation', () => {
    it('should accept valid status values', () => {
      expect(deliveryQuerySchema.parse({ status: 'success' })).toEqual({ status: 'success' });
      expect(deliveryQuerySchema.parse({ status: 'failed' })).toEqual({ status: 'failed' });
    });

    it('should reject invalid status values', () => {
      expect(() => deliveryQuerySchema.parse({ status: 'error' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ status: 'SUCCESS' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ status: 'pending' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ status: '' })).toThrow();
    });
  });

  describe('page parameter validation', () => {
    it('should accept valid positive integer page numbers', () => {
      expect(deliveryQuerySchema.parse({ page: '1' })).toEqual({ page: 1 });
      expect(deliveryQuerySchema.parse({ page: '10' })).toEqual({ page: 10 });
      expect(deliveryQuerySchema.parse({ page: 1 })).toEqual({ page: 1 });
    });

    it('should reject invalid page numbers', () => {
      expect(() => deliveryQuerySchema.parse({ page: '0' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ page: '-1' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ page: 'abc' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ page: '1.5' })).toThrow();
    });
  });

  describe('limit parameter validation', () => {
    it('should accept valid positive integer limit numbers up to 100', () => {
      expect(deliveryQuerySchema.parse({ limit: '1' })).toEqual({ limit: 1 });
      expect(deliveryQuerySchema.parse({ limit: '50' })).toEqual({ limit: 50 });
      expect(deliveryQuerySchema.parse({ limit: '100' })).toEqual({ limit: 100 });
      expect(deliveryQuerySchema.parse({ limit: 10 })).toEqual({ limit: 10 });
    });

    it('should reject invalid limit numbers', () => {
      expect(() => deliveryQuerySchema.parse({ limit: '0' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ limit: '-1' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ limit: '101' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ limit: 'abc' })).toThrow();
    });
  });

  describe('endpointId parameter validation', () => {
    it('should accept valid UUIDs', () => {
      const validUuid = 'a1b2c3d4-1234-5678-90ab-cdef01234567';
      expect(deliveryQuerySchema.parse({ endpointId: validUuid })).toEqual({ 
        endpointId: validUuid 
      });
    });

    it('should reject invalid UUIDs', () => {
      expect(() => deliveryQuerySchema.parse({ endpointId: 'invalid-uuid' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ endpointId: '123' })).toThrow();
    });
  });

  describe('strict mode validation', () => {
    it('should reject unknown parameters', () => {
      expect(() => deliveryQuerySchema.parse({ unknownParam: 'value' })).toThrow();
      expect(() => deliveryQuerySchema.parse({ page: 1, extra: 'value' })).toThrow();
    });
  });

  describe('empty query parameters', () => {
    it('should accept empty object (no filter params)', () => {
      expect(deliveryQuerySchema.parse({})).toEqual({});
    });
  });

  describe('combined valid parameters', () => {
    it('should accept multiple valid parameters', () => {
      const validUuid = 'a1b2c3d4-1234-5678-90ab-cdef01234567';
      const result = deliveryQuerySchema.parse({
        eventType: 'order.created',
        endpointId: validUuid,
        status: 'success',
        createdAfter: '2024-01-01T00:00:00.000Z',
        createdBefore: '2024-12-31T23:59:59.999Z',
        page: '2',
        limit: '20'
      });

      expect(result).toEqual({
        eventType: 'order.created',
        endpointId: validUuid,
        status: 'success',
        createdAfter: '2024-01-01T00:00:00.000Z',
        createdBefore: '2024-12-31T23:59:59.999Z',
        page: 2,
        limit: 20
      });
    });
  });

  describe('status parameter edge cases', () => {
    it('should work with status and eventType together', () => {
      expect(deliveryQuerySchema.parse({ 
        status: 'failed', 
        eventType: 'payment.failed' 
      })).toEqual({ 
        status: 'failed', 
        eventType: 'payment.failed' 
      });
    });

    it('should work with status and endpointId together', () => {
      const validUuid = 'a1b2c3d4-1234-5678-90ab-cdef01234567';
      expect(deliveryQuerySchema.parse({ 
        status: 'success', 
        endpointId: validUuid 
      })).toEqual({ 
        status: 'success', 
        endpointId: validUuid 
      });
    });
  });
});

describe('DeliveryService - 尝试计数相关方法', () => {
  let fixtures: TestFixtures;

  beforeEach(() => {
    vi.clearAllMocks();
    fixtures = createTestFixtures({
      maxAttempts: 5,
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      backoffMultiplier: 2
    });
  });

  describe('getAttemptCount', () => {
    it('应该返回数据库中的尝试次数', async () => {
      const eventId = 'event-123';
      const endpointId = 'endpoint-456';
      const expectedCount = 3;

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(expectedCount);

      const result = await fixtures.deliveryService.getAttemptCount(eventId, endpointId);

      expect(result).toBe(expectedCount);
      expect(prisma.deliveryAttempt.count).toHaveBeenCalledWith({
        where: { eventId, endpointId }
      });
    });

    it('当没有尝试记录时应返回 0', async () => {
      const eventId = 'event-none';
      const endpointId = 'endpoint-none';

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(0);

      const result = await fixtures.deliveryService.getAttemptCount(eventId, endpointId);

      expect(result).toBe(0);
    });
  });

  describe('isMaxAttemptsReached', () => {
    it('当尝试次数小于 maxAttempts 时应返回 false', async () => {
      const eventId = 'event-123';
      const endpointId = 'endpoint-456';

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(3);

      const result = await fixtures.deliveryService.isMaxAttemptsReached(eventId, endpointId);

      expect(result).toBe(false);
    });

    it('当尝试次数等于 maxAttempts 时应返回 true', async () => {
      const eventId = 'event-123';
      const endpointId = 'endpoint-456';

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(5);

      const result = await fixtures.deliveryService.isMaxAttemptsReached(eventId, endpointId);

      expect(result).toBe(true);
    });

    it('当尝试次数超过 maxAttempts 时应返回 true', async () => {
      const eventId = 'event-123';
      const endpointId = 'endpoint-456';

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(10);

      const result = await fixtures.deliveryService.isMaxAttemptsReached(eventId, endpointId);

      expect(result).toBe(true);
    });

    it('当没有尝试记录时应返回 false', async () => {
      const eventId = 'event-123';
      const endpointId = 'endpoint-456';

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(0);

      const result = await fixtures.deliveryService.isMaxAttemptsReached(eventId, endpointId);

      expect(result).toBe(false);
    });

    it('应使用自定义的 maxAttempts 配置', async () => {
      const customFixtures = createTestFixtures({
        maxAttempts: 3,
        baseDelayMs: 1000,
        maxDelayMs: 60000,
        backoffMultiplier: 2
      });

      const eventId = 'event-123';
      const endpointId = 'endpoint-456';

      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(3);

      const result = await customFixtures.deliveryService.isMaxAttemptsReached(eventId, endpointId);

      expect(result).toBe(true);
    });
  });

  describe('canRetryByAttemptCount', () => {
    it('当还有剩余尝试次数时应返回 true', async () => {
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(3);

      const result = await fixtures.deliveryService.canRetryByAttemptCount('event-123', 'endpoint-456');

      expect(result).toBe(true);
    });

    it('当已达到最大尝试次数时应返回 false', async () => {
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(5);

      const result = await fixtures.deliveryService.canRetryByAttemptCount('event-123', 'endpoint-456');

      expect(result).toBe(false);
    });
  });

  describe('getRemainingAttempts', () => {
    it('应正确计算剩余尝试次数', async () => {
      const testCases = [
        { current: 0, expected: 5 },
        { current: 1, expected: 4 },
        { current: 3, expected: 2 },
        { current: 4, expected: 1 },
        { current: 5, expected: 0 },
        { current: 10, expected: 0 },
      ];

      for (const tc of testCases) {
        vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(tc.current);

        const result = await fixtures.deliveryService.getRemainingAttempts('event-123', 'endpoint-456');

        expect(result).toBe(tc.expected);
      }
    });
  });
});

describe('DeliveryService - executeDelivery', () => {
  let fixtures: TestFixtures;
  let testEvent: TestWebhookEvent;
  let testEndpoint: TestWebhookEndpoint;

  beforeEach(() => {
    vi.clearAllMocks();
    fixtures = createTestFixtures();
    testEvent = createTestEvent();
    testEndpoint = createTestEndpoint();
  });

  describe('主路径 - 成功投递', () => {
    it('当 HTTP 请求返回 200 时应记录成功的尝试', async () => {
      const expectedStatusCode = 200;
      const expectedDuration = 42;

      fixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode: expectedStatusCode,
        durationMs: expectedDuration
      }));

      const expectedAttempt = createTestAttempt({
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: expectedStatusCode,
        durationMs: expectedDuration,
        isSuccess: true,
        errorMessage: null,
        attemptNumber: 1
      });

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(expectedAttempt as any);

      const result = await fixtures.deliveryService.executeDelivery(
        testEvent as any,
        testEndpoint as any
      );

      expect(result.isSuccess).toBe(true);
      expect(result.statusCode).toBe(expectedStatusCode);
      expect(result.durationMs).toBe(expectedDuration);
      expect(result.errorMessage).toBeNull();

      expect(prisma.deliveryAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventId: testEvent.id,
          endpointId: testEndpoint.id,
          statusCode: expectedStatusCode,
          durationMs: expectedDuration,
          isSuccess: true,
          errorMessage: undefined,
          attemptNumber: 1
        })
      });
    });

    it('应将所有 2xx 状态码视为成功', async () => {
      const successStatusCodes = [200, 201, 202, 204, 299];

      for (const statusCode of successStatusCodes) {
        vi.clearAllMocks();
        
        fixtures.mockHttpClient.setResponseHandler(async () => ({
          statusCode,
          durationMs: 50
        }));

        vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
          statusCode,
          isSuccess: true,
          errorMessage: null
        }) as any);

        const result = await fixtures.deliveryService.executeDelivery(
          testEvent as any,
          testEndpoint as any
        );

        expect(result.isSuccess).toBe(true);
        expect(result.statusCode).toBe(statusCode);
      }
    });

    it('应使用指定的 attemptNumber', async () => {
      const customAttemptNumber = 3;

      fixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode: 200,
        durationMs: 50
      }));

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
        attemptNumber: customAttemptNumber
      }) as any);

      await fixtures.deliveryService.executeDelivery(
        testEvent as any,
        testEndpoint as any,
        customAttemptNumber
      );

      expect(prisma.deliveryAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          attemptNumber: customAttemptNumber
        })
      });
    });
  });

  describe('可重试失败状态', () => {
    it('应记录 500 Internal Server Error 为失败但可重试', async () => {
      const statusCode = 500;
      const errorMessage = 'Internal Server Error';

      fixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode,
        durationMs: 100,
        errorMessage
      }));

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
        statusCode,
        isSuccess: false,
        errorMessage,
        durationMs: 100
      }) as any);

      const result = await fixtures.deliveryService.executeDelivery(
        testEvent as any,
        testEndpoint as any
      );

      expect(result.isSuccess).toBe(false);
      expect(result.statusCode).toBe(statusCode);
      expect(result.errorMessage).toBe(errorMessage);

      expect(fixtures.deliveryService.canRetry(statusCode)).toBe(true);
    });

    it('应记录所有可重试的 5xx 状态码', async () => {
      const retryable5xxStatuses = [500, 502, 503, 504];

      for (const statusCode of retryable5xxStatuses) {
        vi.clearAllMocks();

        fixtures.mockHttpClient.setResponseHandler(async () => ({
          statusCode,
          durationMs: 100,
          errorMessage: `HTTP ${statusCode}`
        }));

        vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
          statusCode,
          isSuccess: false,
          errorMessage: `HTTP ${statusCode}`
        }) as any);

        const result = await fixtures.deliveryService.executeDelivery(
          testEvent as any,
          testEndpoint as any
        );

        expect(result.isSuccess).toBe(false);
        expect(fixtures.deliveryService.canRetry(statusCode)).toBe(true);
      }
    });

    it('应记录可重试的 4xx 状态码 (408, 429)', async () => {
      const retryable4xxStatuses = [408, 429];

      for (const statusCode of retryable4xxStatuses) {
        vi.clearAllMocks();

        fixtures.mockHttpClient.setResponseHandler(async () => ({
          statusCode,
          durationMs: 100,
          errorMessage: `HTTP ${statusCode}`
        }));

        vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
          statusCode,
          isSuccess: false,
          errorMessage: `HTTP ${statusCode}`
        }) as any);

        const result = await fixtures.deliveryService.executeDelivery(
          testEvent as any,
          testEndpoint as any
        );

        expect(result.isSuccess).toBe(false);
        expect(fixtures.deliveryService.canRetry(statusCode)).toBe(true);
      }
    });
  });

  describe('不可重试失败状态', () => {
    it('应记录 404 Not Found 为失败且不可重试', async () => {
      const statusCode = 404;
      const errorMessage = 'Not Found';

      fixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode,
        durationMs: 50,
        errorMessage
      }));

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
        statusCode,
        isSuccess: false,
        errorMessage
      }) as any);

      const result = await fixtures.deliveryService.executeDelivery(
        testEvent as any,
        testEndpoint as any
      );

      expect(result.isSuccess).toBe(false);
      expect(result.statusCode).toBe(statusCode);
      expect(fixtures.deliveryService.canRetry(statusCode)).toBe(false);
    });

    it('应记录所有不可重试的 4xx 状态码', async () => {
      const nonRetryable4xxStatuses = [400, 401, 403, 404, 405, 422];

      for (const statusCode of nonRetryable4xxStatuses) {
        vi.clearAllMocks();

        fixtures.mockHttpClient.setResponseHandler(async () => ({
          statusCode,
          durationMs: 50,
          errorMessage: `HTTP ${statusCode}`
        }));

        vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
          statusCode,
          isSuccess: false,
          errorMessage: `HTTP ${statusCode}`
        }) as any);

        const result = await fixtures.deliveryService.executeDelivery(
          testEvent as any,
          testEndpoint as any
        );

        expect(result.isSuccess).toBe(false);
        expect(fixtures.deliveryService.canRetry(statusCode)).toBe(false);
      }
    });
  });

  describe('网络异常处理', () => {
    it('当 HttpClient 抛出异常时应记录 statusCode 为 0 的失败记录', async () => {
      const networkErrorMessage = 'Connection refused: ECONNREFUSED';

      const throwingClient = {
        post: vi.fn().mockRejectedValue(new Error(networkErrorMessage))
      };

      const executorWithThrowingClient = new DeliveryExecutor(
        throwingClient,
        fixtures.signatureGenerator
      );

      const serviceWithThrowingClient = new DeliveryService(
        executorWithThrowingClient,
        fixtures.retryStrategy
      );

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
        statusCode: 0,
        isSuccess: false,
        errorMessage: networkErrorMessage,
        durationMs: 0
      }) as any);

      const result = await serviceWithThrowingClient.executeDelivery(
        testEvent as any,
        testEndpoint as any
      );

      expect(result.isSuccess).toBe(false);
      expect(result.statusCode).toBe(0);
      expect(result.errorMessage).toBe(networkErrorMessage);

      expect(prisma.deliveryAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          statusCode: 0,
          isSuccess: false,
          errorMessage: networkErrorMessage,
          durationMs: 0
        })
      });
    });

    it('网络异常 (statusCode: 0) 应被视为可重试', () => {
      expect(fixtures.deliveryService.canRetry(0)).toBe(true);
      expect(fixtures.deliveryService.canRetry(null)).toBe(true);
      expect(fixtures.deliveryService.canRetry(undefined)).toBe(true);
    });

    it('当 HttpClient 抛出非 Error 对象时应处理为未知错误', async () => {
      const throwingClient = {
        post: vi.fn().mockRejectedValue('Some string error')
      };

      const executorWithThrowingClient = new DeliveryExecutor(
        throwingClient,
        fixtures.signatureGenerator
      );

      const serviceWithThrowingClient = new DeliveryService(
        executorWithThrowingClient,
        fixtures.retryStrategy
      );

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
        statusCode: 0,
        isSuccess: false,
        errorMessage: 'Unknown error',
        durationMs: 0
      }) as any);

      const result = await serviceWithThrowingClient.executeDelivery(
        testEvent as any,
        testEndpoint as any
      );

      expect(result.isSuccess).toBe(false);
      expect(result.statusCode).toBe(0);
    });
  });
});

describe('DeliveryService - retryDelivery', () => {
  let fixtures: TestFixtures;
  let testEvent: TestWebhookEvent;
  let testEndpoint: TestWebhookEndpoint;

  beforeEach(() => {
    vi.clearAllMocks();
    fixtures = createTestFixtures({
      maxAttempts: 5,
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      backoffMultiplier: 2
    });
    testEvent = createTestEvent();
    testEndpoint = createTestEndpoint();
  });

  describe('主路径 - 成功重试', () => {
    it('应找到现有尝试并执行新的投递', async () => {
      const attemptId = 'attempt-001';
      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        errorMessage: 'Internal Server Error',
        attemptNumber: 1,
        event: testEvent,
        endpoint: testEndpoint
      });

      const currentAttemptCount = 1;
      const newAttemptNumber = 2;

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(currentAttemptCount);

      fixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode: 200,
        durationMs: 42
      }));

      const expectedNewAttempt = createTestAttempt({
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 200,
        isSuccess: true,
        attemptNumber: newAttemptNumber,
        durationMs: 42
      });

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(expectedNewAttempt as any);

      const result = await fixtures.deliveryService.retryDelivery(attemptId);

      expect(prisma.deliveryAttempt.findUnique).toHaveBeenCalledWith({
        where: { id: attemptId },
        include: { event: true, endpoint: true }
      });

      expect(prisma.deliveryAttempt.count).toHaveBeenCalledWith({
        where: { eventId: testEvent.id, endpointId: testEndpoint.id }
      });

      expect(prisma.deliveryAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventId: testEvent.id,
          endpointId: testEndpoint.id,
          statusCode: 200,
          isSuccess: true,
          attemptNumber: newAttemptNumber
        })
      });

      expect(result.isSuccess).toBe(true);
      expect(result.attemptNumber).toBe(newAttemptNumber);
    });

    it('新的 attemptNumber 应为当前尝试次数 + 1', async () => {
      const attemptId = 'attempt-001';
      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 503,
        isSuccess: false,
        attemptNumber: 2,
        event: testEvent,
        endpoint: testEndpoint
      });

      const currentAttemptCount = 3;
      const expectedNewAttemptNumber = 4;

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(currentAttemptCount);

      fixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode: 200,
        durationMs: 50
      }));

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt({
        attemptNumber: expectedNewAttemptNumber
      }) as any);

      await fixtures.deliveryService.retryDelivery(attemptId);

      expect(prisma.deliveryAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          attemptNumber: expectedNewAttemptNumber
        })
      });
    });
  });

  describe('不可重试状态码 - 应抛出错误', () => {
    it('当原有尝试状态码为 404 时应拒绝重试', async () => {
      const attemptId = 'attempt-001';
      const nonRetryableStatusCode = 404;

      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: nonRetryableStatusCode,
        isSuccess: false,
        errorMessage: 'Not Found',
        attemptNumber: 1,
        event: testEvent,
        endpoint: testEndpoint
      });

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);

      await expect(
        fixtures.deliveryService.retryDelivery(attemptId)
      ).rejects.toThrow(`Cannot retry delivery with status code: ${nonRetryableStatusCode}`);

      expect(prisma.deliveryAttempt.create).not.toHaveBeenCalled();
    });

    it('应拒绝所有不可重试的 4xx 状态码', async () => {
      const nonRetryableStatusCodes = [400, 401, 403, 404, 405, 422];

      for (const statusCode of nonRetryableStatusCodes) {
        vi.clearAllMocks();

        const attemptId = `attempt-${statusCode}`;
        const existingAttempt = createTestAttempt({
          id: attemptId,
          eventId: testEvent.id,
          endpointId: testEndpoint.id,
          statusCode,
          isSuccess: false,
          attemptNumber: 1,
          event: testEvent,
          endpoint: testEndpoint
        });

        vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);

        await expect(
          fixtures.deliveryService.retryDelivery(attemptId)
        ).rejects.toThrow(`Cannot retry delivery with status code: ${statusCode}`);
      }
    });

    it('不应拒绝可重试的状态码', async () => {
      const retryableStatusCodes = [408, 429, 500, 502, 503, 504];

      for (const statusCode of retryableStatusCodes) {
        vi.clearAllMocks();

        const attemptId = `attempt-${statusCode}`;
        const existingAttempt = createTestAttempt({
          id: attemptId,
          eventId: testEvent.id,
          endpointId: testEndpoint.id,
          statusCode,
          isSuccess: false,
          attemptNumber: 1,
          event: testEvent,
          endpoint: testEndpoint
        });

        vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
        vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(1);

        fixtures.mockHttpClient.setResponseHandler(async () => ({
          statusCode: 200,
          durationMs: 50
        }));

        vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(createTestAttempt() as any);

        await expect(
          fixtures.deliveryService.retryDelivery(attemptId)
        ).resolves.toBeDefined();
      }
    });
  });

  describe('超出最大尝试次数 - 应抛出 MaxAttemptsExceededError', () => {
    it('当当前尝试次数等于 maxAttempts 时应抛出错误', async () => {
      const maxAttempts = 5;
      const customFixtures = createTestFixtures({
        maxAttempts,
        baseDelayMs: 1000,
        maxDelayMs: 60000,
        backoffMultiplier: 2
      });

      const attemptId = 'attempt-001';
      const currentAttemptCount = maxAttempts;

      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: maxAttempts,
        event: testEvent,
        endpoint: testEndpoint
      });

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(currentAttemptCount);

      await expect(
        customFixtures.deliveryService.retryDelivery(attemptId)
      ).rejects.toThrow(MaxAttemptsExceededError);

      await expect(
        customFixtures.deliveryService.retryDelivery(attemptId)
      ).rejects.toThrow(`Maximum attempts (${maxAttempts}) exceeded`);

      expect(prisma.deliveryAttempt.create).not.toHaveBeenCalled();
    });

    it('当当前尝试次数超过 maxAttempts 时应抛出错误', async () => {
      const maxAttempts = 3;
      const customFixtures = createTestFixtures({
        maxAttempts,
        baseDelayMs: 1000,
        maxDelayMs: 60000,
        backoffMultiplier: 2
      });

      const attemptId = 'attempt-001';
      const currentAttemptCount = 10;

      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 503,
        isSuccess: false,
        attemptNumber: 10,
        event: testEvent,
        endpoint: testEndpoint
      });

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(currentAttemptCount);

      await expect(
        customFixtures.deliveryService.retryDelivery(attemptId)
      ).rejects.toThrow(MaxAttemptsExceededError);

      await expect(
        customFixtures.deliveryService.retryDelivery(attemptId)
      ).rejects.toThrow(`Current attempts: ${currentAttemptCount}`);
    });

    it('MaxAttemptsExceededError 应包含正确的 name 属性', async () => {
      const maxAttempts = 3;
      const customFixtures = createTestFixtures({
        maxAttempts,
        baseDelayMs: 1000,
        maxDelayMs: 60000,
        backoffMultiplier: 2
      });

      const attemptId = 'attempt-001';
      const currentAttemptCount = maxAttempts;

      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: maxAttempts,
        event: testEvent,
        endpoint: testEndpoint
      });

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(currentAttemptCount);

      try {
        await customFixtures.deliveryService.retryDelivery(attemptId);
        fail('Expected to throw MaxAttemptsExceededError');
      } catch (error: any) {
        expect(error.name).toBe('MaxAttemptsExceededError');
      }
    });
  });

  describe('尝试记录不存在 - 应抛出错误', () => {
    it('当找不到指定的尝试记录时应抛出错误', async () => {
      const nonExistentAttemptId = 'non-existent-attempt-id';

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(null);

      await expect(
        fixtures.deliveryService.retryDelivery(nonExistentAttemptId)
      ).rejects.toThrow(`Delivery attempt not found: ${nonExistentAttemptId}`);

      expect(prisma.deliveryAttempt.create).not.toHaveBeenCalled();
      expect(prisma.deliveryAttempt.count).not.toHaveBeenCalled();
    });
  });

  describe('重试时的网络异常', () => {
    it('重试时遇到网络异常应记录为 statusCode: 0 的失败', async () => {
      const attemptId = 'attempt-001';
      const existingAttempt = createTestAttempt({
        id: attemptId,
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: 1,
        event: testEvent,
        endpoint: testEndpoint
      });

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(existingAttempt as any);
      vi.mocked(prisma.deliveryAttempt.count).mockResolvedValue(1);

      const networkErrorMessage = 'DNS resolution failed';
      const throwingClient = {
        post: vi.fn().mockRejectedValue(new Error(networkErrorMessage))
      };

      const executorWithThrowingClient = new DeliveryExecutor(
        throwingClient,
        fixtures.signatureGenerator
      );

      const serviceWithThrowingClient = new DeliveryService(
        executorWithThrowingClient,
        fixtures.retryStrategy
      );

      const expectedFailureRecord = createTestAttempt({
        statusCode: 0,
        isSuccess: false,
        errorMessage: networkErrorMessage,
        durationMs: 0,
        attemptNumber: 2
      });

      vi.mocked(prisma.deliveryAttempt.create).mockResolvedValue(expectedFailureRecord as any);

      const result = await serviceWithThrowingClient.retryDelivery(attemptId);

      expect(result.isSuccess).toBe(false);
      expect(result.statusCode).toBe(0);
      expect(result.errorMessage).toBe(networkErrorMessage);

      expect(prisma.deliveryAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          statusCode: 0,
          isSuccess: false,
          errorMessage: networkErrorMessage,
          attemptNumber: 2
        })
      });

      expect(serviceWithThrowingClient.canRetry(0)).toBe(true);
    });
  });
});

describe('DeliveryService - 集成行为验证', () => {
  let fixtures: TestFixtures;
  let testEvent: TestWebhookEvent;
  let testEndpoint: TestWebhookEndpoint;

  beforeEach(() => {
    vi.clearAllMocks();
    fixtures = createTestFixtures({
      maxAttempts: 3,
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      backoffMultiplier: 2
    });
    testEvent = createTestEvent();
    testEndpoint = createTestEndpoint();
  });

  describe('完整的重试场景模拟', () => {
    it('应正确执行多次失败后最终成功的投递流程', async () => {
      let attemptCallCount = 0;
      const responses = [
        { statusCode: 500, errorMessage: 'First failure' },
        { statusCode: 503, errorMessage: 'Second failure' },
        { statusCode: 200, errorMessage: undefined }
      ];

      fixtures.mockHttpClient.setResponseHandler(async () => {
        const response = responses[attemptCallCount];
        attemptCallCount++;
        return {
          statusCode: response.statusCode,
          durationMs: 50 + attemptCallCount * 10,
          errorMessage: response.errorMessage
        };
      });

      let currentAttemptCount = 0;

      vi.mocked(prisma.deliveryAttempt.count).mockImplementation(async () => currentAttemptCount);
      vi.mocked(prisma.deliveryAttempt.create).mockImplementation(async (args: any) => {
        currentAttemptCount++;
        return createTestAttempt({
          ...args.data,
          id: `attempt-${currentAttemptCount}`
        }) as any;
      });

      const result1 = await fixtures.deliveryService.executeDelivery(
        testEvent as any,
        testEndpoint as any,
        1
      );
      expect(result1.isSuccess).toBe(false);
      expect(result1.statusCode).toBe(500);
      expect(currentAttemptCount).toBe(1);
      expect(await fixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(false);

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(createTestAttempt({
        id: 'retry-1',
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: 1,
        event: testEvent,
        endpoint: testEndpoint
      }) as any);

      const result2 = await fixtures.deliveryService.retryDelivery('retry-1');
      expect(result2.isSuccess).toBe(false);
      expect(result2.statusCode).toBe(503);
      expect(currentAttemptCount).toBe(2);
      expect(await fixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(false);

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(createTestAttempt({
        id: 'retry-2',
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 503,
        isSuccess: false,
        attemptNumber: 2,
        event: testEvent,
        endpoint: testEndpoint
      }) as any);

      const result3 = await fixtures.deliveryService.retryDelivery('retry-2');
      expect(result3.isSuccess).toBe(true);
      expect(result3.statusCode).toBe(200);
      expect(currentAttemptCount).toBe(3);
      expect(await fixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(true);
    });

    it('当所有尝试都失败时应正确标记为耗尽', async () => {
      const maxAttempts = 3;
      const customFixtures = createTestFixtures({
        maxAttempts,
        baseDelayMs: 1000,
        maxDelayMs: 60000,
        backoffMultiplier: 2
      });

      customFixtures.mockHttpClient.setResponseHandler(async () => ({
        statusCode: 500,
        durationMs: 100,
        errorMessage: 'Internal Server Error'
      }));

      let currentAttemptCount = 0;
      vi.mocked(prisma.deliveryAttempt.count).mockImplementation(async () => currentAttemptCount);
      vi.mocked(prisma.deliveryAttempt.create).mockImplementation(async (args: any) => {
        currentAttemptCount++;
        return createTestAttempt({
          ...args.data,
          id: `attempt-${currentAttemptCount}`
        }) as any;
      });

      expect(await customFixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(false);
      expect(await customFixtures.deliveryService.canRetryByAttemptCount(testEvent.id, testEndpoint.id)).toBe(true);

      await customFixtures.deliveryService.executeDelivery(
        testEvent as any,
        testEndpoint as any,
        1
      );
      expect(currentAttemptCount).toBe(1);
      expect(await customFixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(false);
      expect(await customFixtures.deliveryService.canRetryByAttemptCount(testEvent.id, testEndpoint.id)).toBe(true);

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(createTestAttempt({
        id: 'retry-1',
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: 1,
        event: testEvent,
        endpoint: testEndpoint
      }) as any);

      await customFixtures.deliveryService.retryDelivery('retry-1');
      expect(currentAttemptCount).toBe(2);
      expect(await customFixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(false);
      expect(await customFixtures.deliveryService.canRetryByAttemptCount(testEvent.id, testEndpoint.id)).toBe(true);

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(createTestAttempt({
        id: 'retry-2',
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: 2,
        event: testEvent,
        endpoint: testEndpoint
      }) as any);

      await customFixtures.deliveryService.retryDelivery('retry-2');
      expect(currentAttemptCount).toBe(3);
      expect(await customFixtures.deliveryService.isMaxAttemptsReached(testEvent.id, testEndpoint.id)).toBe(true);
      expect(await customFixtures.deliveryService.canRetryByAttemptCount(testEvent.id, testEndpoint.id)).toBe(false);

      vi.mocked(prisma.deliveryAttempt.findUnique).mockResolvedValue(createTestAttempt({
        id: 'retry-3',
        eventId: testEvent.id,
        endpointId: testEndpoint.id,
        statusCode: 500,
        isSuccess: false,
        attemptNumber: 3,
        event: testEvent,
        endpoint: testEndpoint
      }) as any);

      await expect(
        customFixtures.deliveryService.retryDelivery('retry-3')
      ).rejects.toThrow(MaxAttemptsExceededError);

      await expect(
        customFixtures.deliveryService.retryDelivery('retry-3')
      ).rejects.toThrow(`Maximum attempts (${maxAttempts}) exceeded`);

      expect(currentAttemptCount).toBe(3);
    });
  });

  describe('canRetry 方法行为验证', () => {
    it('应与 RetryStrategy 的行为保持一致', () => {
      const testCases = [
        { statusCode: null, expected: true },
        { statusCode: undefined, expected: true },
        { statusCode: 0, expected: true },
        { statusCode: 200, expected: false },
        { statusCode: 201, expected: false },
        { statusCode: 400, expected: false },
        { statusCode: 401, expected: false },
        { statusCode: 403, expected: false },
        { statusCode: 404, expected: false },
        { statusCode: 408, expected: true },
        { statusCode: 429, expected: true },
        { statusCode: 500, expected: true },
        { statusCode: 502, expected: true },
        { statusCode: 503, expected: true },
        { statusCode: 504, expected: true },
        { statusCode: 301, expected: false },
        { statusCode: 302, expected: false },
      ];

      for (const tc of testCases) {
        expect(fixtures.deliveryService.canRetry(tc.statusCode as any))
          .toBe(tc.expected);
        
        expect(fixtures.deliveryService.canRetry(tc.statusCode as any))
          .toBe(fixtures.retryStrategy.canRetry(tc.statusCode as any));
      }
    });
  });

  describe('getNextAttemptNumber', () => {
    it('应返回现有尝试次数 + 1', () => {
      const testCases = [
        { existing: 0, expected: 1 },
        { existing: 1, expected: 2 },
        { existing: 5, expected: 6 },
        { existing: 10, expected: 11 },
      ];

      for (const tc of testCases) {
        expect(fixtures.deliveryService.getNextAttemptNumber(tc.existing))
          .toBe(tc.expected);
      }
    });
  });
});
