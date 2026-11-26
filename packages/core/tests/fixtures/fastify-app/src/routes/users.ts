import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../hooks';
import { createUser, getUser } from '../handlers';

export async function userRoutes(app: FastifyInstance) {
  app.get('/users/:id', { preHandler: [requireAuth] }, getUser);
  app.route({ method: 'POST', url: '/users', handler: createUser });
}
