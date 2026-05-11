import { prisma } from './prisma-client';
import { WebhookEvent, WebhookEndpoint, Prisma } from '@prisma/client';
import { EventMatcher } from '../core';

export interface CreateWebhookEventInput {
  eventType: string;
  payload: Record<string, unknown>;
}

export interface EventQueryParams {
  eventType?: string;
  endpointId?: string;
  createdAfter?: Date;
  createdBefore?: Date;
  page?: number;
  limit?: number;
}

export interface PaginatedResult<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

export class WebhookEventService {
  private readonly eventMatcher: EventMatcher;

  constructor(eventMatcher: EventMatcher) {
    this.eventMatcher = eventMatcher;
  }

  async create(input: CreateWebhookEventInput): Promise<WebhookEvent> {
    return prisma.webhookEvent.create({
      data: {
        eventType: input.eventType,
        payload: JSON.stringify(input.payload)
      }
    });
  }

  async findById(id: string): Promise<WebhookEvent | null> {
    return prisma.webhookEvent.findUnique({
      where: { id },
      include: { deliveryAttempts: true }
    });
  }

  async findAll(): Promise<WebhookEvent[]> {
    return prisma.webhookEvent.findMany({
      orderBy: { createdAt: 'desc' },
      include: { deliveryAttempts: true }
    });
  }

  async findPaginated(params: EventQueryParams): Promise<PaginatedResult<WebhookEvent>> {
    const { eventType, endpointId, createdAfter, createdBefore, page = 1, limit = 10 } = params;
    
    const where: Prisma.WebhookEventWhereInput = {};
    
    if (eventType) {
      where.eventType = eventType;
    }
    
    if (endpointId) {
      where.deliveryAttempts = {
        some: {
          endpointId
        }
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
    
    const total = await prisma.webhookEvent.count({ where });
    const totalPages = Math.ceil(total / limit);
    const skip = (page - 1) * limit;
    
    const data = await prisma.webhookEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { deliveryAttempts: true },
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

  filterMatchingEndpoints(
    endpoints: WebhookEndpoint[],
    eventType: string
  ): WebhookEndpoint[] {
    return endpoints.filter(endpoint => 
      this.eventMatcher.isMatch(endpoint.eventTypes, eventType)
    );
  }
}
