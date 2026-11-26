import Fastify from 'fastify';
import { userRoutes } from './routes/users';
import { logRequest } from './hooks';

const app = Fastify();
app.addHook('onRequest', logRequest);
app.register(userRoutes, { prefix: '/api' });
app.get('/health', async () => ({ ok: true }));

app.listen({ port: 3000 });
