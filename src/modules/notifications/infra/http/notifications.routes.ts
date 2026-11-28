import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { NotificationsService } from "../../application/notifications.service.js";

const categoryEnum = z.enum([
  "AGENDA",
  "FINANCE",
  "LOYALTY_CLIENTS",
  "AI_INSIGHTS",
]);

export async function notificationsRoutes(app: FastifyInstance): Promise<void> {
  const service = new NotificationsService();
  const staffGuard = [authenticate, authorizeRoles("OWNER", "COLLABORATOR")];

  app.get(
    "/v1/notifications",
    {
      preHandler: staffGuard,
      schema: {
        tags: ["Notifications"],
        summary: "List active notifications with real unread counts per category",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const query = z
        .object({ category: categoryEnum.optional() })
        .parse(request.query ?? {});
      return service.listWithCounts(request.actor!.companyId, query.category);
    },
  );

  app.patch(
    "/v1/notifications/:id/read",
    {
      preHandler: staffGuard,
      schema: {
        tags: ["Notifications"],
        summary: "Mark a notification as read",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const ok = await service.markRead(request.actor!.companyId, id);
      if (!ok) return reply.status(404).send({ message: "Notificação não encontrada." });
      return reply.status(200).send({ ok: true });
    },
  );

  app.patch(
    "/v1/notifications/:id/resolve",
    {
      preHandler: staffGuard,
      schema: {
        tags: ["Notifications"],
        summary: "Resolve a notification when its underlying action is completed",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const ok = await service.resolveById(request.actor!.companyId, id);
      if (!ok) return reply.status(404).send({ message: "Notificação não encontrada." });
      return reply.status(200).send({ ok: true });
    },
  );

  app.post(
    "/v1/notifications/read-all",
    {
      preHandler: staffGuard,
      schema: {
        tags: ["Notifications"],
        summary: "Mark all unread notifications as read (optionally filtered by category)",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const body = z
        .object({ category: categoryEnum.optional() })
        .parse(request.body ?? {});
      await service.markAllRead(request.actor!.companyId, body.category);
      return { ok: true };
    },
  );
}
