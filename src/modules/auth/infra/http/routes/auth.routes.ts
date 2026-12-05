import { registerPasswordRecovery, type PasswordResetDelivery } from "./password-recovery.routes.js";
import type { FastifyInstance } from "fastify";
import { authenticate } from "../../../../../shared/http/auth/authenticate.js";
import {
  makeAuthController,
  type AuthControllerDependencies,
} from "../factories/make-auth-controller.js";
import {
  getMeOpenApiSchema,
  loginOpenApiSchema,
  registerOwnerOpenApiSchema,
} from "../schemas/auth-http.schemas.js";

export async function authRoutes(
  app: FastifyInstance,
  options: AuthControllerDependencies & { passwordResetDelivery?: PasswordResetDelivery } = {},
): Promise<void> {
  const authController = makeAuthController(options);
  registerPasswordRecovery(app, options.passwordResetDelivery);

  app.post(
    "/auth/register",
    {
      schema: registerOwnerOpenApiSchema,
    },
    authController.register.bind(authController),
  );

  app.post(
    "/auth/login",
    {
      schema: loginOpenApiSchema,
    },
    authController.login.bind(authController),
  );

  app.get(
    "/me",
    {
      preHandler: [authenticate],
      schema: getMeOpenApiSchema,
    },
    authController.me.bind(authController),
  );

  app.patch(
    "/me/profile",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["Authentication"],
        summary: "Update authenticated user's profile (name, companyName, phone, avatarUrl, and operating schedule)",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 2, maxLength: 80 },
            companyName: { type: "string", minLength: 3, maxLength: 100 },
            phone: { type: "string", pattern: "^\\+[1-9]\\d{9,14}$" },
            avatarUrl: { type: "string", nullable: true },
            operatingDays: { type: "string", nullable: true },
            operatingSchedule: { type: "array", nullable: true },
          },
        },
      },
    },
    authController.updateProfile.bind(authController),
  );

  app.patch(
    "/me/password",
    {
      preHandler: [authenticate],
      schema: {
        tags: ["Authentication"],
        summary: "Change authenticated user's password after verifying current password",
        security: [{ bearerAuth: [] }],
      },
    },
    authController.updatePassword.bind(authController),
  );
}
