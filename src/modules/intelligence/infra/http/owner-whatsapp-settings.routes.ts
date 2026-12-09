import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import {
  authenticate,
  authorizeRoles,
} from "../../../../shared/http/auth/authenticate.js";
import { WhatsAppGatewayRouter } from "../../../whatsapp/infra/adapters/whatsapp/whatsapp-gateway.router.js";
import { DrizzleTenantWhatsAppChannelsRepository } from "../../../whatsapp/infra/database/repositories/drizzle-tenant-whatsapp-channels.repository.js";
import { ManageOwnerWhatsAppUseCase } from "../../application/use-cases/manage-owner-whatsapp.use-case.js";
import { DrizzleOwnerWhatsAppRepository } from "../database/repositories/drizzle-owner-whatsapp.repository.js";

const requestCodeBodySchema = z.object({
  phone: z.string().trim().min(8).max(32),
  label: z.string().trim().min(1).max(60).optional(),
});

const verifyCodeBodySchema = z.object({
  phone: z.string().trim().min(8).max(32),
  code: z.string().trim().min(6).max(12),
});

const preferencesBodySchema = z.object({
  id: z.string().uuid().optional(),
  phone: z.string().trim().min(8).max(32).optional(),
  label: z.string().trim().min(1).max(60).optional(),
  dailyBriefingEnabled: z.boolean().optional(),
  nightlySummaryEnabled: z.boolean().optional(),
  dailyBriefingTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  nightlySummaryTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  realtimeAlertsEnabled: z.boolean().optional(),
  remove: z.boolean().optional(),
});

const ownerPhoneSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    companyId: { type: "string", format: "uuid" },
    phone: { type: "string" },
    label: { type: "string" },
    verified: { type: "boolean" },
    verifiedAt: { type: ["string", "null"] },
    dailyBriefingEnabled: { type: "boolean" },
    nightlySummaryEnabled: { type: "boolean" },
    dailyBriefingTime: { type: "string" },
    nightlySummaryTime: { type: "string" },
    realtimeAlertsEnabled: { type: "boolean" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
} as const;

export interface OwnerWhatsAppSettingsRoutesOptions
  extends FastifyPluginOptions {
  manageOwnerWhatsAppUseCase?: ManageOwnerWhatsAppUseCase;
}

const ownerGuard = [authenticate, authorizeRoles("OWNER")];

export async function ownerWhatsAppSettingsRoutes(
  app: FastifyInstance,
  options: OwnerWhatsAppSettingsRoutesOptions = {},
): Promise<void> {
  const useCase =
    options.manageOwnerWhatsAppUseCase ??
    new ManageOwnerWhatsAppUseCase(
      new DrizzleOwnerWhatsAppRepository(),
      new WhatsAppGatewayRouter(new DrizzleTenantWhatsAppChannelsRepository()),
    );

  app.get(
    "/settings/owner-whatsapp",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Owner WhatsApp Proactive"],
        summary: "List configured owner/manager WhatsApp numbers and preferences",
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: "object",
            properties: {
              ownerPhones: { type: "array", items: ownerPhoneSchema },
            },
            required: ["ownerPhones"],
          },
        },
      },
    },
    async (request) => {
      const ownerPhones = await useCase.listOwnerPhones(request.actor!.companyId);
      return { ownerPhones };
    },
  );

  app.post(
    "/settings/owner-whatsapp/request-code",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Owner WhatsApp Proactive"],
        summary: "Generate a 6-digit verification code (TTL 10m) and send it via company WhatsApp",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["phone"],
          properties: {
            phone: { type: "string" },
            label: { type: "string" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              ownerPhone: ownerPhoneSchema,
              expiresAt: { type: "string" },
            },
            required: ["ownerPhone", "expiresAt"],
          },
        },
      },
    },
    async (request) => {
      const body = requestCodeBodySchema.parse(request.body ?? {});
      return useCase.requestVerificationCode({
        companyId: request.actor!.companyId,
        phone: body.phone,
        label: body.label,
      });
    },
  );

  app.post(
    "/settings/owner-whatsapp/verify-code",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Owner WhatsApp Proactive"],
        summary: "Validate the 6-digit code and activate the owner/manager WhatsApp number",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["phone", "code"],
          properties: {
            phone: { type: "string" },
            code: { type: "string" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              ownerPhone: ownerPhoneSchema,
            },
            required: ["ownerPhone"],
          },
        },
      },
    },
    async (request) => {
      const body = verifyCodeBodySchema.parse(request.body ?? {});
      const ownerPhone = await useCase.verifyCode({
        companyId: request.actor!.companyId,
        phone: body.phone,
        code: body.code,
      });
      return { ownerPhone };
    },
  );

  app.patch(
    "/settings/owner-whatsapp/preferences",
    {
      preHandler: ownerGuard,
      schema: {
        tags: ["Owner WhatsApp Proactive"],
        summary: "Toggle proactive notification preferences or remove an owner WhatsApp number",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            phone: { type: "string" },
            label: { type: "string" },
            dailyBriefingEnabled: { type: "boolean" },
            nightlySummaryEnabled: { type: "boolean" },
            dailyBriefingTime: { type: "string" },
            nightlySummaryTime: { type: "string" },
            realtimeAlertsEnabled: { type: "boolean" },
            remove: { type: "boolean" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              removed: { type: "boolean" },
              ownerPhone: ownerPhoneSchema,
            },
            required: ["removed"],
          },
        },
      },
    },
    async (request) => {
      const body = preferencesBodySchema.parse(request.body ?? {});
      return useCase.updatePreferences({
        companyId: request.actor!.companyId,
        id: body.id,
        phone: body.phone,
        label: body.label,
        dailyBriefingEnabled: body.dailyBriefingEnabled,
        nightlySummaryEnabled: body.nightlySummaryEnabled,
        dailyBriefingTime: body.dailyBriefingTime,
        nightlySummaryTime: body.nightlySummaryTime,
        realtimeAlertsEnabled: body.realtimeAlertsEnabled,
        remove: body.remove,
      });
    },
  );
}
