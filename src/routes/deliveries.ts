import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { RouteDeps } from './index';

const attemptIdSchema = z.object({
  id: z.string().uuid()
});

const endpointIdParamSchema = z.object({
  endpointId: z.string().uuid()
});

const deliveryQuerySchema = z.object({
  eventType: z.string().optional(),
  endpointId: z.string().uuid().optional(),
  status: z.enum(['success', 'failed']).optional(),
  createdAfter: z.string().optional(),
  createdBefore: z.string().optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional()
}).strict();

export function registerDeliveryRoutes(
  fastify: FastifyInstance,
  deps: RouteDeps
): void {
  fastify.get(
    '/deliveries',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as Record<string, unknown>;
      
      const hasAnyQueryParams = Object.keys(query).length > 0;
      
      if (!hasAnyQueryParams) {
        const attempts = await deps.deliveryService.findAll();
        return reply.send(attempts);
      }
      
      try {
        const validated = deliveryQuerySchema.parse(query);
        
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
        
        let isSuccess: boolean | undefined;
        if (validated.status === 'success') {
          isSuccess = true;
        } else if (validated.status === 'failed') {
          isSuccess = false;
        }
        
        const result = await deps.deliveryService.findPaginated({
          eventType: validated.eventType,
          endpointId: validated.endpointId,
          isSuccess,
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
    '/deliveries/failed',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const attempts = await deps.deliveryService.findFailedAttempts();
      return reply.send(attempts);
    }
  );

  fastify.get(
    '/deliveries/:id',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = attemptIdSchema.parse(request.params);
      const attempt = await deps.deliveryService.findById(params.id);
      
      if (!attempt) {
        return reply.status(404).send({ error: 'Delivery attempt not found' });
      }
      
      return reply.send(attempt);
    }
  );

  fastify.post(
    '/deliveries/:id/retry',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = attemptIdSchema.parse(request.params);
      
      const existingAttempt = await deps.deliveryService.findById(params.id);
      if (!existingAttempt) {
        return reply.status(404).send({ error: 'Delivery attempt not found' });
      }

      if (!deps.deliveryService.canRetry(existingAttempt.statusCode)) {
        return reply.status(400).send({ 
          error: 'Cannot retry this delivery',
          reason: `Status code ${existingAttempt.statusCode} is not retryable`
        });
      }

      try {
        const newAttempt = await deps.deliveryService.retryDelivery(params.id);
        return reply.status(201).send(newAttempt);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        return reply.status(400).send({ error: errorMessage });
      }
    }
  );

  fastify.get(
    '/endpoints/:endpointId/deliveries',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = endpointIdParamSchema.parse(request.params);
      
      const endpoint = await deps.endpointService.findById(params.endpointId);
      if (!endpoint) {
        return reply.status(404).send({ error: 'Endpoint not found' });
      }
      
      const attempts = await deps.deliveryService.findByEndpointId(params.endpointId);
      return reply.send(attempts);
    }
  );

  fastify.get(
    '/endpoints/:endpointId/deliveries/failed',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = endpointIdParamSchema.parse(request.params);
      
      const endpoint = await deps.endpointService.findById(params.endpointId);
      if (!endpoint) {
        return reply.status(404).send({ error: 'Endpoint not found' });
      }
      
      const attempts = await deps.deliveryService.findFailedAttempts(params.endpointId);
      return reply.send(attempts);
    }
  );
}
