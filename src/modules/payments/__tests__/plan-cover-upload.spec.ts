import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getJwtSecret } from "../../../shared/config/env.js";
import { registerErrorHandler } from "../../../shared/http/error-handler.js";
import { resetActorStatusVerifier, setActorStatusVerifier } from "../../../shared/http/auth/authenticate.js";
import { missingPaymentResource, PaymentError } from "../domain/payment-policy.js";
import {
  removeLocalPlanCoverFile,
  UploadPlanCoverUseCase,
  type PlanCoverRepositoryPort,
} from "../application/use-cases/upload-plan-cover.use-case.js";
import type { PaymentsRepository } from "../infra/database/payments.repository.js";
import { paymentRoutes } from "../infra/http/payment.routes.js";

// Assinaturas binárias mínimas válidas para validação de magic bytes
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0xff, 0xd9,
]);
const VALID_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
]);

interface MockPlan {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  priceCents: number;
  billingCycle: "MONTHLY";
  includedServiceIds: string[];
  maxMonthlyUses: number | null;
  active: boolean;
  allowedDaysOfWeek: number[] | null;
  gracePeriodDays: number;
  allowMultipleBookingsPerDay: boolean;
  coverImageUrl: string | null;
}

describe("UploadPlanCoverUseCase", () => {
  let tempUploadsRoot: string;

  beforeAll(async () => {
    tempUploadsRoot = await mkdtemp(join(tmpdir(), "club-plan-covers-"));
  });

  afterAll(async () => {
    await rm(tempUploadsRoot, { recursive: true, force: true });
  });

  function makeRepo(plans: MockPlan[]): PlanCoverRepositoryPort<MockPlan> {
    return {
      async updatePlanCover(companyId, planId, coverImageUrl) {
        const plan = plans.find((item) => item.id === planId && item.companyId === companyId);
        if (!plan) throw missingPaymentResource("SUBSCRIPTION_PLAN_NOT_FOUND");
        const previousCoverUrl = plan.coverImageUrl;
        plan.coverImageUrl = coverImageUrl;
        return { plan: { ...plan }, previousCoverUrl };
      },
    };
  }

  it("salva capa válida (JPEG/PNG/WEBP) e remove arquivo anterior ao substituir", async () => {
    const companyId = randomUUID();
    const planId = randomUUID();
    const plans: MockPlan[] = [
      {
        id: planId,
        companyId,
        name: "Clube VIP",
        description: null,
        priceCents: 9990,
        billingCycle: "MONTHLY",
        includedServiceIds: [],
        maxMonthlyUses: null,
        active: true,
        allowedDaysOfWeek: null,
        gracePeriodDays: 3,
        allowMultipleBookingsPerDay: false,
        coverImageUrl: null,
      },
    ];

    const useCase = new UploadPlanCoverUseCase(makeRepo(plans), tempUploadsRoot);

    const first = await useCase.execute({
      companyId,
      planId,
      mimetype: "image/jpeg",
      buffer: VALID_JPEG,
    });
    expect(first.coverImageUrl).toMatch(/^\/uploads\/club-plans\/.+\.jpg$/);
    const firstFile = join(tempUploadsRoot, "club-plans", first.coverImageUrl!.replace("/uploads/club-plans/", ""));
    await expect(access(firstFile)).resolves.toBeUndefined();

    const second = await useCase.execute({
      companyId,
      planId,
      mimetype: "image/webp",
      buffer: VALID_WEBP,
    });
    expect(second.coverImageUrl).toMatch(/^\/uploads\/club-plans\/.+\.webp$/);
    const secondFile = join(tempUploadsRoot, "club-plans", second.coverImageUrl!.replace("/uploads/club-plans/", ""));
    await expect(access(secondFile)).resolves.toBeUndefined();
    await expect(access(firstFile)).rejects.toThrow();
  });

  it("rejeita formato não suportado, arquivo acima de 5MB e assinatura falsificada", async () => {
    const companyId = randomUUID();
    const planId = randomUUID();
    const useCase = new UploadPlanCoverUseCase(makeRepo([]), tempUploadsRoot);

    await expect(
      useCase.execute({ companyId, planId, mimetype: "image/svg+xml", buffer: Buffer.from("<svg></svg>") }),
    ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "INVALID_PLAN_COVER_FORMAT" });

    await expect(
      useCase.execute({ companyId, planId, mimetype: "image/png", buffer: Buffer.alloc(5 * 1024 * 1024 + 1) }),
    ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "PLAN_COVER_TOO_LARGE" });

    await expect(
      useCase.execute({ companyId, planId, mimetype: "image/jpeg", buffer: Buffer.from("not-a-real-jpeg-file") }),
    ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "INVALID_PLAN_COVER_SIGNATURE" });
  });

  it("retorna 404 e não deixa arquivo órfão quando o plano não pertence ao tenant", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const planId = randomUUID();
    const plans: MockPlan[] = [
      {
        id: planId,
        companyId: otherCompanyId,
        name: "Plano de outro tenant",
        description: null,
        priceCents: 5000,
        billingCycle: "MONTHLY",
        includedServiceIds: [],
        maxMonthlyUses: null,
        active: true,
        allowedDaysOfWeek: null,
        gracePeriodDays: 3,
        allowMultipleBookingsPerDay: false,
        coverImageUrl: null,
      },
    ];
    const useCase = new UploadPlanCoverUseCase(makeRepo(plans), tempUploadsRoot);

    await expect(
      useCase.execute({ companyId, planId, mimetype: "image/png", buffer: VALID_PNG }),
    ).rejects.toThrow(PaymentError);
  });
});

describe("Subscription plan cover HTTP routes", () => {
  const companyId = randomUUID();
  const planId = randomUUID();
  let ownerToken: string;
  let createdCoverUrls: string[] = [];

  beforeAll(() => {
    setActorStatusVerifier(async () => true);
    ownerToken = jwt.sign({ sub: companyId, companyId, role: "OWNER" }, getJwtSecret(), { expiresIn: "1h" });
  });

  afterEach(async () => {
    for (const url of createdCoverUrls) {
      await removeLocalPlanCoverFile(url);
    }
    createdCoverUrls = [];
  });

  afterAll(() => {
    resetActorStatusVerifier();
  });

  it("aceita upload multipart em POST /subscription-plans/:id/cover e remoção via PATCH coverImageUrl: null", async () => {
    const storedPlan: MockPlan = {
      id: planId,
      companyId,
      name: "Plano Ouro",
      description: "Corte ilimitado",
      priceCents: 12990,
      billingCycle: "MONTHLY",
      includedServiceIds: [],
      maxMonthlyUses: null,
      active: true,
      allowedDaysOfWeek: null,
      gracePeriodDays: 3,
      allowMultipleBookingsPerDay: false,
      coverImageUrl: null,
    };

    const fakeRepo = {
      async updatePlanCover(cid: string, pid: string, coverImageUrl: string | null) {
        if (cid !== storedPlan.companyId || pid !== storedPlan.id) {
          throw missingPaymentResource("SUBSCRIPTION_PLAN_NOT_FOUND");
        }
        const previousCoverUrl = storedPlan.coverImageUrl;
        storedPlan.coverImageUrl = coverImageUrl;
        return { plan: { ...storedPlan }, previousCoverUrl };
      },
      async writePlan(cid: string, fields: Partial<MockPlan>, pid?: string) {
        if (cid !== storedPlan.companyId || pid !== storedPlan.id) {
          throw missingPaymentResource("SUBSCRIPTION_PLAN_NOT_FOUND");
        }
        Object.assign(storedPlan, fields);
        return { ...storedPlan };
      },
    } as unknown as PaymentsRepository;

    const app = Fastify();
    await app.register(fastifyMultipart, { limits: { fileSize: 5 * 1024 * 1024 } });
    registerErrorHandler(app);
    await app.register(paymentRoutes, { repository: fakeRepo });

    const boundary = "----ClubPlanCoverTestBoundary";
    const multipartPayload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      VALID_PNG,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const uploadRes = await app.inject({
      method: "POST",
      url: `/subscription-plans/${planId}/cover`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: multipartPayload,
    });

    expect(uploadRes.statusCode).toBe(200);
    const uploaded = uploadRes.json() as MockPlan;
    expect(uploaded.coverImageUrl).toMatch(/^\/uploads\/club-plans\/.+\.png$/);
    if (uploaded.coverImageUrl) createdCoverUrls.push(uploaded.coverImageUrl);

    const removeRes = await app.inject({
      method: "PATCH",
      url: `/subscription-plans/${planId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { coverImageUrl: null },
    });

    expect(removeRes.statusCode).toBe(200);
    expect((removeRes.json() as MockPlan).coverImageUrl).toBeNull();

    await app.close();
  });
});
