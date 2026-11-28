import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { authenticate, authorizeRoles } from "../../../../shared/http/auth/authenticate.js";
import { readExecutiveSummary } from "../database/executive-summary.repository.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});

const querySchema = z.object({
  from: localDate,
  to: localDate,
  period: z.enum(["7", "30", "90"]).optional(),
}).refine((query) => query.from <= query.to, {
  path: ["from"],
  message: "from must be before or equal to to",
});

export async function analyticsRoutes(app: FastifyInstance) {
  app.get(
    "/analytics/executive-summary",
    { preHandler: [authenticate, authorizeRoles("OWNER")] },
    async (request, reply) => {
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) return reply.status(400).send({ message: "Invalid date range." });
      const summary = await readExecutiveSummary(
        request.actor!.companyId,
        parsed.data.from,
        parsed.data.to,
      );
      return reply.status(200).send(summary);
    },
  );
}
