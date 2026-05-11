import { describe, it, expect } from 'vitest';
import { z } from 'zod';

const eventQuerySchema = z.object({
  eventType: z.string().optional(),
  endpointId: z.string().uuid().optional(),
  createdAfter: z.string().optional(),
  createdBefore: z.string().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional()
}).strict();

describe('Event Query Schema Validation', () => {
  describe('page parameter validation', () => {
    it('should accept valid positive integer page numbers', () => {
      expect(eventQuerySchema.parse({ page: '1' })).toEqual({ page: 1 });
      expect(eventQuerySchema.parse({ page: '10' })).toEqual({ page: 10 });
      expect(eventQuerySchema.parse({ page: 1 })).toEqual({ page: 1 });
    });

    it('should reject invalid page numbers', () => {
      expect(() => eventQuerySchema.parse({ page: '0' })).toThrow();
      expect(() => eventQuerySchema.parse({ page: '-1' })).toThrow();
      expect(() => eventQuerySchema.parse({ page: 'abc' })).toThrow();
      expect(() => eventQuerySchema.parse({ page: '1.5' })).toThrow();
    });
  });

  describe('limit parameter validation', () => {
    it('should accept valid positive integer limit numbers up to 100', () => {
      expect(eventQuerySchema.parse({ limit: '1' })).toEqual({ limit: 1 });
      expect(eventQuerySchema.parse({ limit: '50' })).toEqual({ limit: 50 });
      expect(eventQuerySchema.parse({ limit: '100' })).toEqual({ limit: 100 });
      expect(eventQuerySchema.parse({ limit: 10 })).toEqual({ limit: 10 });
    });

    it('should reject invalid limit numbers', () => {
      expect(() => eventQuerySchema.parse({ limit: '0' })).toThrow();
      expect(() => eventQuerySchema.parse({ limit: '-1' })).toThrow();
      expect(() => eventQuerySchema.parse({ limit: '101' })).toThrow();
      expect(() => eventQuerySchema.parse({ limit: 'abc' })).toThrow();
    });
  });

  describe('endpointId parameter validation', () => {
    it('should accept valid UUIDs', () => {
      const validUuid = 'a1b2c3d4-1234-5678-90ab-cdef01234567';
      expect(eventQuerySchema.parse({ endpointId: validUuid })).toEqual({ 
        endpointId: validUuid 
      });
    });

    it('should reject invalid UUIDs', () => {
      expect(() => eventQuerySchema.parse({ endpointId: 'invalid-uuid' })).toThrow();
      expect(() => eventQuerySchema.parse({ endpointId: '123' })).toThrow();
    });
  });

  describe('strict mode validation', () => {
    it('should reject unknown parameters', () => {
      expect(() => eventQuerySchema.parse({ unknownParam: 'value' })).toThrow();
      expect(() => eventQuerySchema.parse({ page: 1, extra: 'value' })).toThrow();
    });
  });

  describe('empty query parameters', () => {
    it('should accept empty object (no filter params)', () => {
      expect(eventQuerySchema.parse({})).toEqual({});
    });
  });

  describe('combined valid parameters', () => {
    it('should accept multiple valid parameters', () => {
      const validUuid = 'a1b2c3d4-1234-5678-90ab-cdef01234567';
      const result = eventQuerySchema.parse({
        eventType: 'order.created',
        endpointId: validUuid,
        createdAfter: '2024-01-01T00:00:00.000Z',
        createdBefore: '2024-12-31T23:59:59.999Z',
        page: '2',
        limit: '20'
      });

      expect(result).toEqual({
        eventType: 'order.created',
        endpointId: validUuid,
        createdAfter: '2024-01-01T00:00:00.000Z',
        createdBefore: '2024-12-31T23:59:59.999Z',
        page: 2,
        limit: 20
      });
    });
  });
});
