import type { FastifyInstance } from 'fastify';
import { listUserAccess, roleForEmail, upsertUserAccess, type AccessRole } from '../services/user-access.js';

const ROLES = new Set<AccessRole>(['operator', 'managed', 'byo']);

/**
 * Operator-only access list.
 *   GET /v1/admin/access
 *   PUT /v1/admin/access  { email, role: operator|managed|byo, allowed }
 */
export async function adminAccessRoutes(fastify: FastifyInstance) {
  const requireOperator = async (request: { user?: { email: string } }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const role = await roleForEmail(request.user!.email);
    if (role !== 'operator') {
      return reply.code(403).send({ error: 'forbidden', message: 'Only operators can manage access.' });
    }
    return undefined;
  };

  fastify.get('/admin/access', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    if (await requireOperator(request, reply)) return;
    return { access: await listUserAccess() };
  });

  fastify.put<{ Body: { email?: unknown; role?: unknown; allowed?: unknown } }>(
    '/admin/access',
    { onRequest: [fastify.authenticate] },
    async (request, reply) => {
      if (await requireOperator(request, reply)) return;
      const email = typeof request.body?.email === 'string' ? request.body.email.trim() : '';
      const role = request.body?.role;
      const allowed = request.body?.allowed;
      if (!email || !email.includes('@')) return reply.code(400).send({ error: 'invalid_email' });
      if (typeof role !== 'string' || !ROLES.has(role as AccessRole)) {
        return reply.code(400).send({ error: 'invalid_role', message: 'role must be operator, managed or byo' });
      }
      if (typeof allowed !== 'boolean') return reply.code(400).send({ error: 'invalid_allowed' });
      const row = await upsertUserAccess({
        email,
        role: role as AccessRole,
        allowed,
        updatedBy: request.user!.email,
      });
      return { access: row };
    }
  );
}
