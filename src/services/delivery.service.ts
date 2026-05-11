import { prisma } from './prisma-client';
import { DeliveryAttempt, WebhookEvent, WebhookEndpoint, Prisma } from '@prisma/client';
import { 
  DeliveryExecutor, 
  DeliveryRequest, 
  DeliveryResult,
  RetryStrategy
} from '../core';

export interface DeliveryAttemptWithDetails extends DeliveryAttempt {
  event: WebhookEvent;
  endpoint: WebhookEndpoint;
}

export interface DeliveryQueryParams {
  eventType?: string;
  endpointId?: string;
  isSuccess?: boolean;
  createdAfter?: Date;
  createdBefore?: Date;
  page?: number;
  limit?: number;
}

export class MaxAttemptsExceededError extends Error {
  constructor(eventId: string, endpointId: string, currentAttempts: number, maxAttempts: number) {
    super(`Maximum attempts (${maxAttempts}) exceeded for event ${eventId} to endpoint ${endpointId}. Current attempts: ${currentAttempts}`);
    this.name = 'MaxAttemptsExceededError';
  }
}

export class DeliveryService {
  private readonly deliveryExecutor: DeliveryExecutor;
  private readonly retryStrategy: RetryStrategy;

  constructor(
    deliveryExecutor: DeliveryExecutor,
    retryStrategy: RetryStrategy
  ) {
    this.deliveryExecutor = deliveryExecutor;
    this.retryStrategy = retryStrategy;
  }

  async getAttemptCount(eventId: string, endpointId: string): Promise<number> {
    return prisma.deliveryAttempt.count({
      where: { eventId, endpointId }
    });
  }

  async canRetryByAttemptCount(eventId: string, endpointId: string): Promise<boolean> {
    const currentCount = await this.getAttemptCount(eventId, endpointId);
    return this.retryStrategy.canRetryByAttempt(currentCount);
  }

  async getRemainingAttempts(eventId: string, endpointId: string): Promise<number> {
    const currentCount = await this.getAttemptCount(eventId, endpointId);
    return this.retryStrategy.getTotalAttemptsAvailable(currentCount);
  }

  async isMaxAttemptsReached(eventId: string, endpointId: string): Promise<boolean> {
    const currentCount = await this.getAttemptCount(eventId, endpointId);
    return this.retryStrategy.isExhausted(currentCount);
  }

  async executeDelivery(
    event: WebhookEvent,
    endpoint: WebhookEndpoint,
    attemptNumber: number = 1
  ): Promise<DeliveryAttempt> {
    const deliveryRequest: DeliveryRequest = {
      eventId: event.id,
      eventType: event.eventType,
      payload: event.payload,
      endpointId: endpoint.id,
      endpointUrl: endpoint.url,
      endpointSecret: endpoint.secret,
      attemptNumber
    };

    const deliveryResult = await this.deliveryExecutor.execute(deliveryRequest);

    return this.recordAttempt(
      event.id,
      endpoint.id,
      deliveryResult,
      attemptNumber
    );
  }

  async recordAttempt(
    eventId: string,
    endpointId: string,
    result: DeliveryResult,
    attemptNumber: number
  ): Promise<DeliveryAttempt> {
    return prisma.deliveryAttempt.create({
      data: {
        eventId,
        endpointId,
        statusCode: result.statusCode,
        durationMs: result.durationMs,
        isSuccess: result.isSuccess,
        errorMessage: result.errorMessage,
        attemptNumber
      }
    });
  }

  async retryDelivery(attemptId: string): Promise<DeliveryAttempt> {
    const existingAttempt = await prisma.deliveryAttempt.findUnique({
      where: { id: attemptId },
      include: { event: true, endpoint: true }
    });

    if (!existingAttempt) {
      throw new Error(`Delivery attempt not found: ${attemptId}`);
    }

    if (!this.retryStrategy.canRetry(existingAttempt.statusCode)) {
      throw new Error(`Cannot retry delivery with status code: ${existingAttempt.statusCode}`);
    }

    const currentAttemptCount = await this.getAttemptCount(
      existingAttempt.eventId,
      existingAttempt.endpointId
    );

    if (!this.retryStrategy.canRetryByAttempt(currentAttemptCount)) {
      throw new MaxAttemptsExceededError(
        existingAttempt.eventId,
        existingAttempt.endpointId,
        currentAttemptCount,
        this.retryStrategy.getMaxAttempts()
      );
    }

    const newAttemptNumber = currentAttemptCount + 1;

    return this.executeDelivery(
      existingAttempt.event,
      existingAttempt.endpoint,
      newAttemptNumber
    );
  }

  async findByEndpointId(endpointId: string): Promise<DeliveryAttemptWithDetails[]> {
    return prisma.deliveryAttempt.findMany({
      where: { endpointId },
      include: { event: true, endpoint: true },
      orderBy: { createdAt: 'desc' }
    });
  }

  async findByEventId(eventId: string): Promise<DeliveryAttemptWithDetails[]> {
    return prisma.deliveryAttempt.findMany({
      where: { eventId },
      include: { event: true, endpoint: true },
      orderBy: { createdAt: 'desc' }
    });
  }

  async findById(attemptId: string): Promise<DeliveryAttemptWithDetails | null> {
    return prisma.deliveryAttempt.findUnique({
      where: { id: attemptId },
      include: { event: true, endpoint: true }
    });
  }

  async findAll(): Promise<DeliveryAttemptWithDetails[]> {
    return prisma.deliveryAttempt.findMany({
      include: { event: true, endpoint: true },
      orderBy: { createdAt: 'desc' }
    });
  }

  async findPaginated(params: DeliveryQueryParams): Promise<{
    data: DeliveryAttemptWithDetails[];
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
      hasNext: boolean;
      hasPrev: boolean;
    };
  }> {
    const { eventType, endpointId, isSuccess, createdAfter, createdBefore, page = 1, limit = 10 } = params;
    
    const where: Prisma.DeliveryAttemptWhereInput = {};
    
    if (endpointId) {
      where.endpointId = endpointId;
    }
    
    if (typeof isSuccess === 'boolean') {
      where.isSuccess = isSuccess;
    }
    
    if (eventType) {
      where.event = {
        eventType
      };
    }
    
    if (createdAfter || createdBefore) {
      where.createdAt = {};
      if (createdAfter) {
        where.createdAt.gte = createdAfter;
      }
      if (createdBefore) {
        where.createdAt.lte = createdBefore;
      }
    }
    
    const total = await prisma.deliveryAttempt.count({ where });
    const totalPages = Math.ceil(total / limit);
    const skip = (page - 1) * limit;
    
    const data = await prisma.deliveryAttempt.findMany({
      where,
      include: { event: true, endpoint: true },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    });
    
    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1
      }
    };
  }

  async findFailedAttempts(endpointId?: string): Promise<DeliveryAttemptWithDetails[]> {
    const where: Record<string, unknown> = { isSuccess: false };
    if (endpointId) {
      where.endpointId = endpointId;
    }

    return prisma.deliveryAttempt.findMany({
      where,
      include: { event: true, endpoint: true },
      orderBy: { createdAt: 'desc' }
    });
  }

  canRetry(statusCode: number | null | undefined): boolean {
    return this.retryStrategy.canRetry(statusCode);
  }

  getNextAttemptNumber(existingAttempts: number): number {
    return existingAttempts + 1;
  }
}
