import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { RouteDeps } from './index';

const createEventSchema = z.object({
  eventType: z.string().min(1),
  payload: z.record(z.unknown())
});

const eventIdSchema = z.object({
  id: z.string().uuid()
});

const eventQuerySchema = z.object({
  eventType: z.string().optional(),
  endpointId: z.string().uuid().optional(),
  createdAfter: z.string().optional(),
  createdBefore: z.string().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional()
}).strict();

export function registerEventRoutes(
  fastify: FastifyInstance,
  deps: RouteDeps
): void {
  fastify.post(
    '/events',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = createEventSchema.parse(request.body);
      
      const event = await deps.eventService.create(body);
      
      const allEndpoints = await deps.endpointService.findMatchingEndpoints(body.eventType);
      const matchingEndpoints = deps.eventService.filterMatchingEndpoints(
        allEndpoints,
        body.eventType
      );

      if (matchingEndpoints.length === 0) {
        return reply.status(201).send({
          message: 'Event created, no matching endpoints found',
          event: {
            id: event.id,
            eventType: event.eventType,
            createdAt: event.createdAt
          },
          matchedEndpoints: 0,
          deliveryAttempts: []
        });
      }

      const deliveryAttempts = [];

      for (const endpoint of matchingEndpoints) {
        const attempt = await deps.deliveryService.executeDelivery(event, endpoint, 1);
        deliveryAttempts.push(attempt);
      }

      return reply.status(201).send({
        message: 'Event created and delivered to matching endpoints',
        event: {
          id: event.id,
          eventType: event.eventType,
          createdAt: event.createdAt
        },
        matchedEndpoints: matchingEndpoints.length,
        deliveryAttempts
      });
    }
  );

  fastify.get(
    '/events',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as Record<string, unknown>;
      
      const hasAnyQueryParams = Object.keys(query).length > 0;
      
      if (!hasAnyQueryParams) {
        const events = await deps.eventService.findAll();
        return reply.send(events);
      }
      
      try {
        const validated = eventQuerySchema.parse(query);
        
        let createdAfter: Date | undefined;
        let createdBefore: Date | undefined;
        
        if (validated.createdAfter) {
          const parsedDate = new Date(validated.createdAfter);
          if (isNaN(parsedDate.getTime())) {
            return reply.status(400).send({ 
              error: 'Invalid createdAfter parameter. Must be a valid ISO date string.' 
            });
          }
          createdAfter = parsedDate;
        }
        
        if (validated.createdBefore) {
          const parsedDate = new Date(validated.createdBefore);
          if (isNaN(parsedDate.getTime())) {
            return reply.status(400).send({ 
              error: 'Invalid createdBefore parameter. Must be a valid ISO date string.' 
            });
          }
          createdBefore = parsedDate;
        }
        
        if (createdAfter && createdBefore && createdAfter > createdBefore) {
          return reply.status(400).send({ 
            error: 'Invalid date range. createdAfter must be before createdBefore.' 
          });
        }
        
        const result = await deps.eventService.findPaginated({
          eventType: validated.eventType,
          endpointId: validated.endpointId,
          createdAfter,
          createdBefore,
          page: validated.page,
          limit: validated.limit
        });
        
        return reply.send(result);
      } catch (error) {
        if (error instanceof z.ZodError) {
          const errors = error.issues.map(issue => ({
            field: issue.path.join('.'),
            message: issue.message
          }));
          return reply.status(400).send({ 
            error: 'Invalid query parameters',
            details: errors 
          });
        }
        throw error;
      }
    }
  );

  fastify.get(
    '/events/:id',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = eventIdSchema.parse(request.params);
      const event = await deps.eventService.findById(params.id);
      
      if (!event) {
        return reply.status(404).send({ error: 'Event not found' });
      }
      
      return reply.send(event);
    }
  );

  fastify.get(
    '/events/:id/attempts',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = eventIdSchema.parse(request.params);
      
      const event = await deps.eventService.findById(params.id);
      if (!event) {
        return reply.status(404).send({ error: 'Event not found' });
      }
      
      const attempts = await deps.deliveryService.findByEventId(params.id);
      return reply.send(attempts);
    }
  );
}
