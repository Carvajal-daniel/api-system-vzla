import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { LoyaltyService } from "../../application/loyalty.service.js";

const updateProgramBodySchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  isActive: z.boolean().optional(),
  pointsTarget: z.coerce.number().int().min(1).max(100).optional(),
  expirationDays: z.coerce.number().int().min(1).max(730).nullable().optional(),
  rewardType: z
    .enum(["FREE_SERVICE", "FREE_PRODUCT", "DISCOUNT_PERCENT", "DISCOUNT_FIXED"])
    .optional(),
  rewardServiceId: z.string().uuid().nullable().optional(),
  rewardProductId: z.string().uuid().nullable().optional(),
  rewardValue: z.coerce.number().int().min(0).max(100_000).optional(),
  commissionOnFreeService: z.enum(["FULL", "NONE"]).optional(),
  autoScoreOnComplete: z.boolean().optional(),
});

const reserveRewardBodySchema = z.object({
  appointmentId: z.string().uuid(),
});

const redeemRewardBodySchema = z.object({
  orderId: z.string().uuid(),
});

const scoreOrderBodySchema = z.object({
  clientId: z.string().uuid(),
  appointmentId: z.string().uuid().nullable().optional(),
  points: z.coerce.number().int().min(1).max(10).optional(),
});

const manualPointsBodySchema = z.object({
  points: z.coerce.number().int().min(1).max(20).optional(),
  note: z.string().trim().max(240).optional(),
});

const redeemClientPointsBodySchema = z.object({
  mode: z
    .enum(["DEFAULT_REWARD", "DISCOUNT_PERCENT", "DISCOUNT_FIXED", "PROFILE_CREDIT"])
    .default("DEFAULT_REWARD"),
  discountValue: z.coerce.number().min(0).max(100_000).optional(),
  customLabel: z.string().trim().max(160).optional(),
  sendWhatsApp: z.boolean().optional(),
  customWhatsAppMessage: z.string().trim().max(2000).optional(),
});

const resetClientPointsBodySchema = z.object({
  recordRedemption: z.boolean().optional(),
  mode: z
    .enum(["DEFAULT_REWARD", "DISCOUNT_PERCENT", "DISCOUNT_FIXED", "PROFILE_CREDIT"])
    .optional(),
  discountValue: z.coerce.number().min(0).max(100_000).optional(),
  customLabel: z.string().trim().max(160).optional(),
  sendWhatsApp: z.boolean().optional(),
});

export async function loyaltyRoutes(app: FastifyInstance): Promise<void> {
  const loyaltyService = new LoyaltyService();
  const ownerGuard = [authenticate, authorizeRoles("OWNER")];
  const staffGuard = [authenticate, authorizeRoles("OWNER", "COLLABORATOR")];

  app.get(
    "/v1/loyalty/overview",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Get loyalty program configuration, client balances, rewards, and immutable ledger",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => loyaltyService.getOverview(request.actor!.companyId),
  );

  app.put(
    "/v1/loyalty/program",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Configure the company's loyalty program rules",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const body = updateProgramBodySchema.parse(request.body ?? {});
      return loyaltyService.upsertProgram(request.actor!.companyId, body);
    },
  );

  app.get(
    "/v1/loyalty/clients/available-rewards",
    {
      preHandler: staffGuard,
      schema: {
        tags: ["Loyalty"],
        summary: "Lookup a client's available or reserved loyalty rewards by phone",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const query = z.object({ phone: z.string().trim().min(6).max(32) }).parse(request.query);
      return loyaltyService.findAvailableRewardsByPhone(
        request.actor!.companyId,
        query.phone,
      );
    },
  );

  app.post(
    "/v1/loyalty/rewards/:rewardId/reserve",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Reserve an EARNED loyalty reward for a specific appointment",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { rewardId } = z.object({ rewardId: z.string().uuid() }).parse(request.params);
      const { appointmentId } = reserveRewardBodySchema.parse(request.body ?? {});
      const updated = await loyaltyService.reserveRewardForAppointment(
        request.actor!.companyId,
        rewardId,
        appointmentId,
      );
      if (!updated) {
        return reply.status(404).send({ message: "Prêmio disponível não encontrado." });
      }
      return reply.status(200).send(updated);
    },
  );

  app.post(
    "/v1/loyalty/rewards/:rewardId/redeem",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Redeem a loyalty reward on a closed order (deducts stock if FREE_PRODUCT)",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { rewardId } = z.object({ rewardId: z.string().uuid() }).parse(request.params);
      const { orderId } = redeemRewardBodySchema.parse(request.body ?? {});
      const updated = await loyaltyService.redeemRewardOnOrder(
        request.actor!.companyId,
        rewardId,
        orderId,
      );
      if (!updated) {
        return reply.status(404).send({ message: "Prêmio não encontrado ou já resgatado." });
      }
      return reply.status(200).send(updated);
    },
  );

  app.post(
    "/v1/loyalty/orders/:orderId/score",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Idempotently score loyalty points for a closed order",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { orderId } = z.object({ orderId: z.string().uuid() }).parse(request.params);
      const body = scoreOrderBodySchema.parse(request.body ?? {});
      return loyaltyService.scoreOrderCompletion({
        companyId: request.actor!.companyId,
        orderId,
        clientId: body.clientId,
        appointmentId: body.appointmentId,
        points: body.points,
      });
    },
  );

  app.post(
    "/v1/loyalty/orders/:orderId/reverse",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Reverse loyalty points and unredeemed rewards when an order is cancelled or reopened",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { orderId } = z.object({ orderId: z.string().uuid() }).parse(request.params);
      return loyaltyService.reverseOrderLoyalty(request.actor!.companyId, orderId);
    },
  );

  app.post(
    "/v1/loyalty/clients/:clientId/points",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Manually add loyalty points to a client and send WhatsApp congrats when reaching pointsTarget",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { clientId } = z.object({ clientId: z.string().uuid() }).parse(request.params);
      const body = manualPointsBodySchema.parse(request.body ?? {});
      const result = await loyaltyService.addManualPoints({
        companyId: request.actor!.companyId,
        clientId,
        points: body.points,
        note: body.note,
      });
      if (!result) {
        return reply.status(404).send({ message: "Cliente não encontrado." });
      }
      return reply.status(200).send(result);
    },
  );

  app.post(
    "/v1/loyalty/clients/:clientId/redeem",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Redeem a client's loyalty card with default reward, discount (% or R$), or profile credit + optional internal WhatsApp congrats",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { clientId } = z.object({ clientId: z.string().uuid() }).parse(request.params);
      const body = redeemClientPointsBodySchema.parse(request.body ?? {});
      const result = await loyaltyService.redeemClientPoints({
        companyId: request.actor!.companyId,
        clientId,
        mode: body.mode,
        discountValue: body.discountValue,
        customLabel: body.customLabel,
        sendWhatsApp: body.sendWhatsApp,
        customWhatsAppMessage: body.customWhatsAppMessage,
      });
      if ("error" in result) {
        if (result.error === "CLIENT_NOT_FOUND") {
          return reply.status(404).send({ message: "Cliente não encontrado." });
        }
        return reply.status(409).send({
          message: `Pontos insuficientes (${result.currentPoints}/${result.pointsTarget}).`,
        });
      }
      return reply.status(200).send(result);
    },
  );

  app.post(
    "/v1/loyalty/clients/:clientId/reset",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Loyalty (Owner)"],
        summary: "Reset a client's loyalty points to 0 to start a new cycle, optionally recording a delivered reward/discount",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const { clientId } = z.object({ clientId: z.string().uuid() }).parse(request.params);
      const body = resetClientPointsBodySchema.parse(request.body ?? {});
      const result = await loyaltyService.resetClientPoints({
        companyId: request.actor!.companyId,
        clientId,
        recordRedemption: body.recordRedemption,
        mode: body.mode,
        discountValue: body.discountValue,
        customLabel: body.customLabel,
        sendWhatsApp: body.sendWhatsApp,
      });
      if ("error" in result) {
        return reply.status(404).send({ message: "Cliente não encontrado." });
      }
      return reply.status(200).send(result);
    },
  );
}
