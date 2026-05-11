import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fastify from 'fastify';
import { registerRoutes, createDeps, RouteDeps } from './index';
import { prisma } from '../services';

describe('Events and Deliveries API Integration Tests', () => {
  let app: ReturnType<typeof fastify>;
  let deps: RouteDeps;

  beforeAll(async () => {
    app = fastify();
    deps = createDeps();
    await registerRoutes(app, deps);
    await app.ready();
  });

  afterAll(async () => {
    await prisma.deliveryAttempt.deleteMany({});
    await prisma.webhookEvent.deleteMany({});
    await prisma.webhookEndpoint.deleteMany({});
    await app.close();
  });

  beforeEach(async () => {
    await prisma.deliveryAttempt.deleteMany({});
    await prisma.webhookEvent.deleteMany({});
    await prisma.webhookEndpoint.deleteMany({});
  });

  describe('向后兼容性测试', () => {
    it('GET /api/events 无参数时应返回数组（向后兼容）', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(Array.isArray(body)).toBe(true);
    });

    it('GET /api/deliveries 无参数时应返回数组（向后兼容）', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(Array.isArray(body)).toBe(true);
    });
  });

  describe('Events API - 主路径测试', () => {
    it('应支持分页查询', async () => {
      for (let i = 0; i < 15; i++) {
        await prisma.webhookEvent.create({
          data: {
            eventType: `test.event.${i}`,
            payload: JSON.stringify({ index: i })
          }
        });
      }

      const response = await app.inject({
        method: 'GET',
        url: '/api/events?page=2&limit=5'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);

      expect(body).toHaveProperty('data');
      expect(body).toHaveProperty('pagination');
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.pagination.page).toBe(2);
      expect(body.pagination.limit).toBe(5);
      expect(body.pagination.total).toBe(15);
      expect(body.pagination.totalPages).toBe(3);
      expect(body.pagination.hasNext).toBe(true);
      expect(body.pagination.hasPrev).toBe(true);
    });

    it('应支持按 eventType 过滤', async () => {
      await prisma.webhookEvent.createMany({
        data: [
          { eventType: 'order.created', payload: '{}' },
          { eventType: 'order.created', payload: '{}' },
          { eventType: 'payment.failed', payload: '{}' }
        ]
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/events?eventType=order.created'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);

      expect(body.pagination.total).toBe(2);
      body.data.forEach((event: { eventType: string }) => {
        expect(event.eventType).toBe('order.created');
      });
    });

    it('应支持按时间范围过滤', async () => {
      const now = new Date();
      const past = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const future = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      await prisma.webhookEvent.create({
        data: {
          eventType: 'test.past',
          payload: '{}',
          createdAt: past
        }
      });

      const response = await app.inject({
        method: 'GET',
        url: `/api/events?createdAfter=${past.toISOString()}&createdBefore=${future.toISOString()}`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.pagination.total).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Deliveries API - 主路径测试', () => {
    it('应支持分页查询', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'http://test.com/webhook',
          eventTypes: '*',
          secret: 'test-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'test.event',
          payload: '{}'
        }
      });

      for (let i = 0; i < 12; i++) {
        await prisma.deliveryAttempt.create({
          data: {
            eventId: event.id,
            endpointId: endpoint.id,
            statusCode: 200,
            durationMs: 50,
            isSuccess: true,
            attemptNumber: i + 1
          }
        });
      }

      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?page=1&limit=10'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);

      expect(body.pagination.page).toBe(1);
      expect(body.pagination.limit).toBe(10);
      expect(body.pagination.total).toBe(12);
      expect(body.pagination.totalPages).toBe(2);
      expect(body.pagination.hasNext).toBe(true);
      expect(body.pagination.hasPrev).toBe(false);
    });

    it('应支持按 status 过滤成功的投递', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'http://test.com/webhook',
          eventTypes: '*',
          secret: 'test-secret'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'test.event',
          payload: '{}'
        }
      });

      await prisma.deliveryAttempt.createMany({
        data: [
          {
            eventId: event.id,
            endpointId: endpoint.id,
            statusCode: 200,
            durationMs: 50,
            isSuccess: true,
            attemptNumber: 1
          },
          {
            eventId: event.id,
            endpointId: endpoint.id,
            statusCode: 500,
            durationMs: 100,
            isSuccess: false,
            attemptNumber: 2
          }
        ]
      });

      const successResponse = await app.inject({
        method: 'GET',
        url: '/api/deliveries?status=success'
      });

      const successBody = JSON.parse(successResponse.body);
      expect(successBody.pagination.total).toBe(1);
      successBody.data.forEach((delivery: { isSuccess: boolean }) => {
        expect(delivery.isSuccess).toBe(true);
      });

      const failedResponse = await app.inject({
        method: 'GET',
        url: '/api/deliveries?status=failed'
      });

      const failedBody = JSON.parse(failedResponse.body);
      expect(failedBody.pagination.total).toBe(1);
      failedBody.data.forEach((delivery: { isSuccess: boolean }) => {
        expect(delivery.isSuccess).toBe(false);
      });
    });

    it('应支持按 endpointId 过滤', async () => {
      const endpoint1 = await prisma.webhookEndpoint.create({
        data: {
          url: 'http://test1.com/webhook',
          eventTypes: '*',
          secret: 'test-secret-1'
        }
      });

      const endpoint2 = await prisma.webhookEndpoint.create({
        data: {
          url: 'http://test2.com/webhook',
          eventTypes: '*',
          secret: 'test-secret-2'
        }
      });

      const event = await prisma.webhookEvent.create({
        data: {
          eventType: 'test.event',
          payload: '{}'
        }
      });

      await prisma.deliveryAttempt.create({
        data: {
          eventId: event.id,
          endpointId: endpoint1.id,
          statusCode: 200,
          durationMs: 50,
          isSuccess: true,
          attemptNumber: 1
        }
      });

      const response = await app.inject({
        method: 'GET',
        url: `/api/deliveries?endpointId=${endpoint1.id}`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.pagination.total).toBe(1);
      expect(body.data[0].endpointId).toBe(endpoint1.id);
    });

    it('应支持按 eventType 过滤', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'http://test.com/webhook',
          eventTypes: '*',
          secret: 'test-secret'
        }
      });

      const event1 = await prisma.webhookEvent.create({
        data: {
          eventType: 'order.created',
          payload: '{}'
        }
      });

      const event2 = await prisma.webhookEvent.create({
        data: {
          eventType: 'payment.failed',
          payload: '{}'
        }
      });

      await prisma.deliveryAttempt.createMany({
        data: [
          {
            eventId: event1.id,
            endpointId: endpoint.id,
            statusCode: 200,
            durationMs: 50,
            isSuccess: true,
            attemptNumber: 1
          },
          {
            eventId: event2.id,
            endpointId: endpoint.id,
            statusCode: 200,
            durationMs: 50,
            isSuccess: true,
            attemptNumber: 1
          }
        ]
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?eventType=order.created'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.pagination.total).toBe(1);
      expect(body.data[0].event.eventType).toBe('order.created');
    });
  });

  describe('Events 非法分页参数测试', () => {
    it('应拒绝 page = 0', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?page=0'
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Invalid query parameters');
    });

    it('应拒绝 page 为负数', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?page=-1'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 limit = 0', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?limit=0'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 limit > 100', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?limit=101'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝非数字的 page', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?page=abc'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝未知的查询参数', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?unknownParam=value'
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('Deliveries 非法分页参数测试', () => {
    it('应拒绝 page = 0', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?page=0'
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Invalid query parameters');
    });

    it('应拒绝 page 为负数', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?page=-1'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 page 为负数 -2', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?page=-2'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 limit = 0', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?limit=0'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 limit 为负数', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?limit=-1'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 limit > 100', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?limit=101'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 limit 远大于 100', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?limit=1000'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝非数字的 page', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?page=abc'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝小数的 page', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?page=1.5'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝小数的 limit', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?limit=10.5'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝未知的查询参数', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?unknownParam=value'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝无效的 status 枚举值', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?status=invalid'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝大写的 status 值', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?status=SUCCESS'
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('时间范围反转测试', () => {
    it('当 createdAfter > createdBefore 时应返回 400', async () => {
      const now = new Date();
      const past = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      const response = await app.inject({
        method: 'GET',
        url: `/api/events?createdAfter=${now.toISOString()}&createdBefore=${past.toISOString()}`
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('Invalid date range. createdAfter must be before createdBefore.');
    });

    it('当 createdAfter > createdBefore 时 deliveries 也应返回 400', async () => {
      const now = new Date();
      const past = new Date(now.getTime() - 24 * 60 * 60 * 1000);

      const response = await app.inject({
        method: 'GET',
        url: `/api/deliveries?createdAfter=${now.toISOString()}&createdBefore=${past.toISOString()}`
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('无效日期格式测试', () => {
    it('应拒绝无效的 createdAfter 日期格式', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?createdAfter=invalid-date'
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toContain('Invalid createdAfter');
    });

    it('应拒绝无效的 createdBefore 日期格式', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?createdBefore=not-a-date'
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toContain('Invalid createdBefore');
    });
  });

  describe('空结果页测试', () => {
    it('当查询超出范围的页码时应返回空数据', async () => {
      await prisma.webhookEvent.create({
        data: {
          eventType: 'test.event',
          payload: '{}'
        }
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/events?page=10&limit=10'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);

      expect(body.data).toEqual([]);
      expect(body.pagination.page).toBe(10);
      expect(body.pagination.limit).toBe(10);
      expect(body.pagination.total).toBe(1);
      expect(body.pagination.totalPages).toBe(1);
      expect(body.pagination.hasNext).toBe(false);
      expect(body.pagination.hasPrev).toBe(true);
    });

    it('当按不存在的 eventType 过滤时应返回空数据', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?eventType=non.existent.event'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);

      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
      expect(body.pagination.totalPages).toBe(0);
      expect(body.pagination.hasNext).toBe(false);
      expect(body.pagination.hasPrev).toBe(false);
    });

    it('当按不存在的 endpointId 过滤时应返回空数据', async () => {
      const fakeUuid = '00000000-0000-0000-0000-000000000000';

      const response = await app.inject({
        method: 'GET',
        url: `/api/deliveries?endpointId=${fakeUuid}`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);

      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
    });
  });

  describe('无效 UUID 测试', () => {
    it('应拒绝无效的 endpointId UUID 格式', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/events?endpointId=invalid-uuid'
      });

      expect(response.statusCode).toBe(400);
    });

    it('应拒绝 deliveries 中无效的 endpointId UUID', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/deliveries?endpointId=not-a-uuid'
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('组合查询测试', () => {
    it('应支持多种过滤条件组合', async () => {
      const endpoint = await prisma.webhookEndpoint.create({
        data: {
          url: 'http://test.com/webhook',
          eventTypes: '*',
          secret: 'test-secret'
        }
      });

      const event1 = await prisma.webhookEvent.create({
        data: {
          eventType: 'order.created',
          payload: '{}'
        }
      });

      const event2 = await prisma.webhookEvent.create({
        data: {
          eventType: 'order.created',
          payload: '{}'
        }
      });

      await prisma.deliveryAttempt.createMany({
        data: [
          {
            eventId: event1.id,
            endpointId: endpoint.id,
            statusCode: 200,
            durationMs: 50,
            isSuccess: true,
            attemptNumber: 1
          },
          {
            eventId: event2.id,
            endpointId: endpoint.id,
            statusCode: 500,
            durationMs: 100,
            isSuccess: false,
            attemptNumber: 1
          }
        ]
      });

      const response = await app.inject({
        method: 'GET',
        url: `/api/deliveries?eventType=order.created&endpointId=${endpoint.id}&status=success&page=1&limit=10`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.pagination.total).toBe(1);
      expect(body.data[0].isSuccess).toBe(true);
      expect(body.data[0].event.eventType).toBe('order.created');
      expect(body.data[0].endpointId).toBe(endpoint.id);
    });
  });
});
