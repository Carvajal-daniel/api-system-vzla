import { createHash } from "node:crypto";
import bcrypt from "bcrypt";
import { config } from "dotenv";
import { and, asc, eq, sql } from "drizzle-orm";
import { AppointmentTable } from "../../../modules/appointments/infra/database/schema/appointments-schema.js";
import { ClubSubscriptionTable, SubscriptionPlanTable } from "../../../modules/appointments/infra/database/schema/subscription-plans-schema.js";
import { getLocalDateTimeParts, localDateTimeToUtc, parseLocalDateString } from "../../../modules/appointments/domain/services/timezone-utils.js";
import { AiProactiveInsightsTable } from "../../../modules/billing/infra/database/schema/ai-proactive-insights-schema.js";
import { ClientTable } from "../../../modules/clients/infra/database/schema/clients-schema.js";
import { RecoveryMessageTable } from "../../../modules/clients/infra/database/schema/recovery-messages-schema.js";
import { AiRescheduleQueueTable } from "../../../modules/Collaborators/infra/database/schema/ai-reschedule-queue-schema.js";
import { CollaboratorReviewTable } from "../../../modules/Collaborators/infra/database/schema/collaborator-reviews-schema.js";
import { CollaboratorTable } from "../../../modules/Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../modules/Company/infra/database/schema/companies-schema.js";
import type { PaymentMethod } from "../../../modules/finance/domain/collections.js";
import { FinancialDocumentTable, ReceiptTable } from "../../../modules/finance/infra/database/schema/collections-schema.js";
import { FinanceOrderAuditLogTable, FinanceOrderItemTable, FinanceOrderPaymentTable, FinanceOrderTable } from "../../../modules/finance/infra/database/schema/orders-schema.js";
import { CommissionDeductionApplicationTable, CommissionDeductionTable, CommissionSettlementTable, ExpenseTable } from "../../../modules/finance/infra/database/schema/outflows-schema.js";
import { InventoryItemTable, InventoryMovementTable } from "../../../modules/inventory/infra/database/schema/inventory-schema.js";
import { LoyaltyBalancesTable, LoyaltyLedgerTable, LoyaltyProgramsTable, LoyaltyRewardsTable } from "../../../modules/loyalty/infra/database/schema/loyalty-schema.js";
import { NotificationsTable } from "../../../modules/notifications/infra/database/schema/notifications-schema.js";
import { OwnerAlertTable, WaitlistEntryTable } from "../../../modules/operations/infra/database/schema/operations-schema.js";
import { ClientSubscriptionTable, PaymentChargeTable } from "../../../modules/payments/infra/database/schema/payments-schema.js";
import { CollaboratorServiceTable } from "../../../modules/services/infra/database/schema/collaborator-services-schema.js";
import { ServiceTable } from "../../../modules/services/infra/database/schema/services-schema.js";
import { AiConversationInsightsTable } from "../../../modules/whatsapp/infra/database/schema/ai-conversation-insights-schema.js";
import { WhatsAppConversationsTable } from "../../../modules/whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import { WhatsAppMessagesTable } from "../../../modules/whatsapp/infra/database/schema/whatsapp-messages-schema.js";
import { WorkScheduleTable } from "../../../modules/work-schedules/infra/database/schema/work-schedules-schema.js";

const TARGET_EMAIL = "correo@gmail.com";

function deterministicUuid(companyId: string, key: string): string {
  const hex = createHash("sha256").update(`seed-correo:${companyId}:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function shiftIsoDay(day: string, offsetDays: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function localInstant(day: string, totalMinutes: number, timezone: string): Date {
  const { year, month, day: date } = parseLocalDateString(day);
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  return localDateTimeToUtc(year, month, date, hour, minute, timezone);
}

const SERVICES_CATALOG = [
  {
    key: "corte-degrade",
    name: "Corte Masculino Degradê",
    description: "Degradê preciso na máquina e tesoura com acabamento navalhado e finalização com pomada matte.",
    durationMinutes: 40,
    priceInCents: 6500,
    imageUrl: "https://images.unsplash.com/photo-1599351431202-1e0f0137899a?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "barba-terapia",
    name: "Barba Terapia",
    description: "Modelagem completa da barba com toalha quente, esfoliação e balm hidratante.",
    durationMinutes: 35,
    priceInCents: 5500,
    imageUrl: "https://images.unsplash.com/photo-1621605815971-fbc98d665033?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "combo-corte-barba",
    name: "Combo Corte + Barba",
    description: "Experiência completa unindo corte personalizado e barba terapia com toalha quente e acabamento impecável.",
    durationMinutes: 65,
    priceInCents: 11000,
    imageUrl: "https://images.unsplash.com/photo-1503951914875-452162b0f3f1?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "hidratacao-capilar",
    name: "Hidratação Capilar Profunda",
    description: "Tratamento intensivo com máscara nutritiva e massagem relaxante para fios macios, fortes e brilhantes.",
    durationMinutes: 30,
    priceInCents: 5000,
    imageUrl: "https://images.unsplash.com/photo-1585747860715-2ba37e788b70?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "pigmentacao-barba",
    name: "Pigmentação de Barba",
    description: "Correção natural de falhas e realce do contorno da barba com pigmento de alta durabilidade.",
    durationMinutes: 40,
    priceInCents: 7500,
    imageUrl: "https://images.unsplash.com/photo-1517832606299-7ae9b720a186?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "sobrancelha-navalha",
    name: "Sobrancelha na Navalha",
    description: "Limpeza e alinhamento masculino na navalha mantendo o desenho natural e expressivo do olhar.",
    durationMinutes: 15,
    priceInCents: 2500,
    imageUrl: "https://images.unsplash.com/photo-1622286342621-4bd786c2447c?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "corte-infantil",
    name: "Corte Infantil",
    description: "Atendimento paciente e descontraído com corte moderno e confortável para crianças até 12 anos.",
    durationMinutes: 30,
    priceInCents: 4500,
    imageUrl: "https://images.unsplash.com/photo-1560066984-138dadb4c035?auto=format&fit=crop&w=600&q=80",
  },
  {
    key: "platinado-luzes",
    name: "Platinado / Luzes",
    description: "Descoloração controlada com proteção térmica, matização profissional e reconstrução pós-química.",
    durationMinutes: 90,
    priceInCents: 16000,
    imageUrl: "https://images.unsplash.com/photo-1521490683712-35a1cb235d1c?auto=format&fit=crop&w=600&q=80",
  },
] as const;

const PRODUCTS_CATALOG = [
  {
    key: "pomada-matte",
    name: "Pomada Modeladora Matte 120g",
    sku: "CORREO-POM-01",
    unit: "UN" as const,
    currentStock: 24,
    minStock: 5,
    costPriceCents: 2200,
    salePriceCents: 4800,
  },
  {
    key: "oleo-barba-cedro",
    name: "Óleo para Barba Cedro 30ml",
    sku: "CORREO-OLE-02",
    unit: "UN" as const,
    currentStock: 18,
    minStock: 4,
    costPriceCents: 1900,
    salePriceCents: 4200,
  },
  {
    key: "balm-pos-barba",
    name: "Balm Pós-Barba Refrescante 100ml",
    sku: "CORREO-BAL-03",
    unit: "UN" as const,
    currentStock: 15,
    minStock: 4,
    costPriceCents: 2100,
    salePriceCents: 4500,
  },
  {
    key: "shampoo-anticaspa",
    name: "Shampoo Anticaspa Mentolado 250ml",
    sku: "CORREO-SHA-04",
    unit: "UN" as const,
    currentStock: 20,
    minStock: 5,
    costPriceCents: 2400,
    salePriceCents: 5200,
  },
  {
    key: "cera-teia",
    name: "Cera Efeito Teia 100g",
    sku: "CORREO-CER-05",
    unit: "UN" as const,
    currentStock: 16,
    minStock: 4,
    costPriceCents: 2000,
    salePriceCents: 4600,
  },
  {
    key: "minoxidil-tonico",
    name: "Minoxidil Tônico Capilar",
    sku: "CORREO-MIN-06",
    unit: "UN" as const,
    currentStock: 12,
    minStock: 3,
    costPriceCents: 3800,
    salePriceCents: 8900,
  },
] as const;

const CLIENTS_LIST = [
  { name: "Lucas Ferreira Silva", phone: "+5585991010001", source: "instagram_ads", birth: "1994-03-14", points: 8 },
  { name: "Pedro Henrique Ribeiro", phone: "+5585991010002", source: "facebook_ads", birth: "1991-07-22", points: 5 },
  { name: "Gabriel Costa Oliveira", phone: "+5585991010003", source: "tiktok_ads", birth: "1998-11-05", points: 10 },
  { name: "Matheus Rocha Mendes", phone: "+5585991010004", source: "instagram_bio", birth: "1995-01-19", points: 4 },
  { name: "André Luiz Lima", phone: "+5585991010005", source: "google", birth: "1988-09-30", points: 7 },
  { name: "Felipe Martins Araújo", phone: "+5585991010006", source: "instagram_ads", birth: "1993-05-11", points: 3 },
  { name: "João Victor Carvalho", phone: "+5585991010007", source: "instagram_bio", birth: "1996-12-02", points: 6 },
  { name: "Gustavo Dias Barbosa", phone: "+5585991010008", source: "facebook_ads", birth: "1990-04-27", points: 2 },
  { name: "Thiago Lopes Nogueira", phone: "+5585991010009", source: "referral", birth: "1987-08-18", points: 10 },
  { name: "Daniel Santos Pereira", phone: "+5585991010010", source: "tiktok_ads", birth: "1999-02-09", points: 6 },
  { name: "Vinícius Souza Alencar", phone: "+5585991010011", source: "instagram_ads", birth: "1992-06-25", points: 6 },
  { name: "Marcelo Torres Cavalcante", phone: "+5585991010012", source: "google", birth: "1985-10-12", points: 8 },
  { name: "Eduardo Gomes Freitas", phone: "+5585991010013", source: "instagram_bio", birth: "1994-11-28", points: 4 },
  { name: "Renato Pereira Monteiro", phone: "+5585991010014", source: "facebook_ads", birth: "1989-01-07", points: 5 },
  { name: "Caio Rodrigues Teixeira", phone: "+5585991010015", source: "tiktok_ads", birth: "1997-04-16", points: 7 },
  { name: "Leonardo Silva Duarte", phone: "+5585991010016", source: "instagram_ads", birth: "1991-09-03", points: 3 },
  { name: "Ricardo Barbosa Vieira", phone: "+5585991010017", source: "organic", birth: "1986-12-21", points: 6 },
  { name: "Vitor Mendes Correia", phone: "+5585991010018", source: "referral", birth: "1995-07-08", points: 2 },
  { name: "Rafael Azevedo Pinto", phone: "+5585991010019", source: "facebook_ads", birth: "1993-02-15", points: 5 },
  { name: "Bruno César Machado", phone: "+5585991010020", source: "instagram_ads", birth: "1990-05-29", points: 8 },
  { name: "Henrique Castro Moura", phone: "+5585991010021", source: "tiktok_ads", birth: "1998-08-04", points: 4 },
  { name: "Rodrigo Santana Farias", phone: "+5585991010022", source: "google", birth: "1984-06-13", points: 9 },
  { name: "Diego Bezerra Queiroz", phone: "+5585991010023", source: "instagram_bio", birth: "1992-10-26", points: 3 },
  { name: "Igor Vasconcelos Braga", phone: "+5585991010024", source: "instagram_ads", birth: "1996-03-01", points: 6 },
  { name: "Murilo Tavares Cardoso", phone: "+5585991010025", source: "organic", birth: "1994-11-17", points: 2 },
] as const;

const DEFAULT_STAFF = [
  {
    name: "Rafael Monteiro",
    email: "rafael.correo.demo@barbearia.local",
    phone: "+5585988001001",
    specialty: "Cortes clássicos e degradê",
    commissionPercentage: 50,
    avatarUrl: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=400&q=80",
  },
  {
    name: "Diego Nascimento",
    email: "diego.correo.demo@barbearia.local",
    phone: "+5585988001002",
    specialty: "Barboterapia e visagismo",
    commissionPercentage: 45,
    avatarUrl: "https://images.unsplash.com/photo-1500648767791-00dcc994a43e?auto=format&fit=crop&w=400&q=80",
  },
  {
    name: "Bruno Almeida",
    email: "bruno.correo.demo@barbearia.local",
    phone: "+5585988001003",
    specialty: "Tratamentos capilares e platinado",
    commissionPercentage: 45,
    avatarUrl: "https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?auto=format&fit=crop&w=400&q=80",
  },
] as const;

const PAYMENT_METHODS_CYCLE: readonly PaymentMethod[] = [
  "PIX",
  "CREDIT_CARD",
  "PIX",
  "DEBIT_CARD",
  "CASH",
  "PIX",
  "CREDIT_CARD",
];

async function run() {
  config({ path: ".env", quiet: true });
  const { db } = await import("../database.js");

  try {
    const [company] = await db
      .select()
      .from(CompanyTable)
      .where(sql`lower(${CompanyTable.email}) = ${TARGET_EMAIL}`)
      .limit(1);

    if (!company) {
      throw new Error(
        `Usuário/empresa '${TARGET_EMAIL}' não encontrado no banco de dados. Operação abortada sem alterar nenhuma outra conta.`,
      );
    }

    const companyId = company.id;
    const timezone = company.timezone || "America/Sao_Paulo";
    const now = new Date();
    const localNow = getLocalDateTimeParts(now, timezone);
    const todayIso = `${localNow.year}-${String(localNow.month).padStart(2, "0")}-${String(localNow.day).padStart(2, "0")}`;
    const nowMinutes = localNow.hour * 60 + localNow.minute;

    const summary = await db.transaction(async (tx) => {
      // 1. Limpeza segura e isolada exclusivamente pelo companyId de correo@gmail.com (ordem estrita de FKs)
      await tx.delete(LoyaltyLedgerTable).where(eq(LoyaltyLedgerTable.companyId, companyId));
      await tx.delete(LoyaltyRewardsTable).where(eq(LoyaltyRewardsTable.companyId, companyId));
      await tx.delete(LoyaltyBalancesTable).where(eq(LoyaltyBalancesTable.companyId, companyId));

      await tx.delete(PaymentChargeTable).where(eq(PaymentChargeTable.companyId, companyId));
      await tx.delete(ClientSubscriptionTable).where(eq(ClientSubscriptionTable.companyId, companyId));

      await tx.delete(FinanceOrderAuditLogTable).where(eq(FinanceOrderAuditLogTable.companyId, companyId));
      await tx.delete(FinanceOrderPaymentTable).where(eq(FinanceOrderPaymentTable.companyId, companyId));
      await tx.delete(FinanceOrderItemTable).where(eq(FinanceOrderItemTable.companyId, companyId));
      await tx.delete(FinanceOrderTable).where(eq(FinanceOrderTable.companyId, companyId));

      await tx.delete(ReceiptTable).where(eq(ReceiptTable.companyId, companyId));
      await tx.delete(FinancialDocumentTable).where(eq(FinancialDocumentTable.companyId, companyId));
      await tx.delete(CommissionDeductionApplicationTable).where(eq(CommissionDeductionApplicationTable.companyId, companyId));
      await tx.delete(CommissionDeductionTable).where(eq(CommissionDeductionTable.companyId, companyId));
      await tx.delete(CommissionSettlementTable).where(eq(CommissionSettlementTable.companyId, companyId));
      await tx.delete(ExpenseTable).where(eq(ExpenseTable.companyId, companyId));

      await tx.delete(InventoryMovementTable).where(eq(InventoryMovementTable.companyId, companyId));
      await tx.delete(InventoryItemTable).where(eq(InventoryItemTable.companyId, companyId));

      await tx.delete(WhatsAppMessagesTable).where(eq(WhatsAppMessagesTable.companyId, companyId));
      await tx.delete(AiConversationInsightsTable).where(eq(AiConversationInsightsTable.companyId, companyId));
      await tx.delete(WhatsAppConversationsTable).where(eq(WhatsAppConversationsTable.companyId, companyId));

      await tx.delete(NotificationsTable).where(eq(NotificationsTable.companyId, companyId));
      await tx.delete(AiProactiveInsightsTable).where(eq(AiProactiveInsightsTable.tenantId, companyId));
      await tx.delete(OwnerAlertTable).where(eq(OwnerAlertTable.companyId, companyId));
      await tx.delete(WaitlistEntryTable).where(eq(WaitlistEntryTable.companyId, companyId));

      await tx.delete(CollaboratorReviewTable).where(eq(CollaboratorReviewTable.companyId, companyId));
      await tx.delete(AiRescheduleQueueTable).where(eq(AiRescheduleQueueTable.companyId, companyId));
      await tx.delete(RecoveryMessageTable).where(eq(RecoveryMessageTable.companyId, companyId));
      await tx.delete(AppointmentTable).where(eq(AppointmentTable.companyId, companyId));

      await tx.delete(ClubSubscriptionTable).where(eq(ClubSubscriptionTable.companyId, companyId));
      await tx.delete(SubscriptionPlanTable).where(eq(SubscriptionPlanTable.companyId, companyId));

      await tx.delete(CollaboratorServiceTable).where(eq(CollaboratorServiceTable.companyId, companyId));
      await tx.delete(ServiceTable).where(eq(ServiceTable.companyId, companyId));
      await tx.delete(ClientTable).where(eq(ClientTable.companyId, companyId));

      // 2. Preserva colaboradores ativos da empresa (ou cria equipe padrão caso não existam)
      let staff = await tx
        .select()
        .from(CollaboratorTable)
        .where(and(eq(CollaboratorTable.companyId, companyId), eq(CollaboratorTable.isActive, true)))
        .orderBy(asc(CollaboratorTable.createdAt));

      if (staff.length === 0) {
        const defaultPass = await bcrypt.hash("Demo1234!", 10);
        for (const member of DEFAULT_STAFF) {
          const id = deterministicUuid(companyId, `collab:${member.email}`);
          await tx
            .insert(CollaboratorTable)
            .values({
              id,
              companyId,
              name: member.name,
              email: member.email,
              password: defaultPass,
              phone: member.phone,
              specialty: member.specialty,
              avatarUrl: member.avatarUrl,
              isActive: true,
            })
            .onConflictDoNothing();
        }
        staff = await tx
          .select()
          .from(CollaboratorTable)
          .where(and(eq(CollaboratorTable.companyId, companyId), eq(CollaboratorTable.isActive, true)))
          .orderBy(asc(CollaboratorTable.createdAt));
      } else {
        // Atualiza avatar dos colaboradores ativos que estiverem sem foto
        for (let i = 0; i < staff.length; i++) {
          const member = staff[i]!;
          if (!member.avatarUrl) {
            const avatar = DEFAULT_STAFF[i % DEFAULT_STAFF.length]!.avatarUrl;
            await tx
              .update(CollaboratorTable)
              .set({ avatarUrl: avatar })
              .where(eq(CollaboratorTable.id, member.id));
          }
        }
      }

      // Garante grade de trabalho (Seg-Sáb 08:00-20:00) para cada colaborador ativo (inclusive sábado ativo)
      for (const member of staff) {
        const existingSchedules = await tx
          .select({
            id: WorkScheduleTable.id,
            dayOfWeek: WorkScheduleTable.dayOfWeek,
            isWorkingDay: WorkScheduleTable.isWorkingDay,
          })
          .from(WorkScheduleTable)
          .where(and(eq(WorkScheduleTable.companyId, companyId), eq(WorkScheduleTable.collaboratorId, member.id)));
        if (existingSchedules.length === 0) {
          await tx.insert(WorkScheduleTable).values(
            [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
              companyId,
              collaboratorId: member.id,
              dayOfWeek,
              isWorkingDay: dayOfWeek !== 0,
              startTime: dayOfWeek === 0 ? null : "08:00",
              endTime: dayOfWeek === 0 ? null : "20:00",
            })),
          );
        } else {
          // Garante que sábado (dayOfWeek = 6) esteja ativo para não acusar agenda 100% lotada aos sábados
          const sat = existingSchedules.find((s) => s.dayOfWeek === 6);
          if (!sat) {
            await tx.insert(WorkScheduleTable).values({
              companyId,
              collaboratorId: member.id,
              dayOfWeek: 6,
              isWorkingDay: true,
              startTime: "08:00",
              endTime: "20:00",
            });
          } else if (!sat.isWorkingDay) {
            await tx
              .update(WorkScheduleTable)
              .set({ isWorkingDay: true, startTime: "08:00", endTime: "20:00" })
              .where(eq(WorkScheduleTable.id, sat.id));
          }
        }
      }

      // 3. Popula 8 Serviços com imagens reais e vincula comissões aos profissionais
      const createdServices: Array<{ id: string; key: string; name: string; durationMinutes: number; priceInCents: number }> = [];
      for (const svc of SERVICES_CATALOG) {
        const id = deterministicUuid(companyId, `service:${svc.key}`);
        await tx.insert(ServiceTable).values({
          id,
          companyId,
          name: svc.name,
          description: svc.description,
          durationMinutes: svc.durationMinutes,
          priceInCents: svc.priceInCents,
          active: true,
          imageUrl: svc.imageUrl,
        });
        createdServices.push({ id, key: svc.key, name: svc.name, durationMinutes: svc.durationMinutes, priceInCents: svc.priceInCents });

        for (let i = 0; i < staff.length; i++) {
          const collab = staff[i]!;
          const commPct = i === 0 ? 50 : 45;
          await tx.insert(CollaboratorServiceTable).values({
            companyId,
            collaboratorId: collab.id,
            serviceId: id,
            commissionPercentage: commPct,
          });
        }
      }

      const svcByKey = new Map(createdServices.map((s) => [s.key, s]));

      // 4. Popula 3 Pacotes / Combos (SubscriptionPlanTable)
      const packagesData = [
        {
          key: "pkg-mensal-corte-barba",
          name: "Pacote Mensal Corte + Barba (4x)",
          description: "4 sessões mensais de Corte Degradê + Barba Terapia com prioridade na agenda e 18% de economia.",
          priceCents: 36000,
          includedServiceIds: [svcByKey.get("corte-degrade")!.id, svcByKey.get("barba-terapia")!.id],
          maxMonthlyUses: 4,
        },
        {
          key: "pkg-dia-do-noivo",
          name: "Combo Dia do Noivo / VIP",
          description: "Corte + Barba Terapia com Ozônio + Hidratação Profunda + Sobrancelha na Navalha com atendimento exclusivo.",
          priceCents: 29000,
          includedServiceIds: [
            svcByKey.get("combo-corte-barba")!.id,
            svcByKey.get("hidratacao-capilar")!.id,
            svcByKey.get("sobrancelha-navalha")!.id,
          ],
          maxMonthlyUses: 2,
        },
        {
          key: "pkg-pai-e-filho",
          name: "Combo Pai & Filho",
          description: "Corte Masculino Degradê + Corte Infantil no mesmo atendimento com condição especial de família.",
          priceCents: 9500,
          includedServiceIds: [svcByKey.get("corte-degrade")!.id, svcByKey.get("corte-infantil")!.id],
          maxMonthlyUses: 2,
        },
      ];

      for (const pkg of packagesData) {
        await tx.insert(SubscriptionPlanTable).values({
          id: deterministicUuid(companyId, `package:${pkg.key}`),
          companyId,
          name: pkg.name,
          description: pkg.description,
          priceCents: pkg.priceCents,
          billingCycle: "MONTHLY",
          includedServiceIds: pkg.includedServiceIds,
          maxMonthlyUses: pkg.maxMonthlyUses,
          active: true,
          allowedDaysOfWeek: [1, 2, 3, 4, 5, 6],
          gracePeriodDays: 3,
        });
      }

      // 5. Popula 6 Produtos de Estoque com estoque inicial real
      const createdProducts: Array<{ id: string; name: string; costPriceCents: number; salePriceCents: number }> = [];
      const purchaseDate = localInstant(shiftIsoDay(todayIso, -46), 540, timezone);
      for (const prod of PRODUCTS_CATALOG) {
        const id = deterministicUuid(companyId, `product:${prod.key}`);
        await tx.insert(InventoryItemTable).values({
          id,
          companyId,
          name: prod.name,
          sku: prod.sku,
          category: "RESALE_PRODUCT",
          unit: prod.unit,
          currentStock: prod.currentStock,
          minStock: prod.minStock,
          costPriceCents: prod.costPriceCents,
          salePriceCents: prod.salePriceCents,
          isActive: true,
        });
        await tx.insert(InventoryMovementTable).values({
          id: deterministicUuid(companyId, `inv-init:${prod.key}`),
          companyId,
          itemId: id,
          movementType: "PURCHASE_IN",
          quantity: prod.currentStock,
          stockDelta: prod.currentStock,
          unitCostCents: prod.costPriceCents,
          unitSaleCents: prod.salePriceCents,
          totalAmountCents: prod.costPriceCents * prod.currentStock,
          notes: "Estoque inicial — Seed demonstração",
          occurredAt: purchaseDate,
        });
        createdProducts.push({
          id,
          name: prod.name,
          costPriceCents: prod.costPriceCents,
          salePriceCents: prod.salePriceCents,
        });
      }

      // 6. Configura Programa de Fidelidade da empresa e cria 25 Clientes realistas
      await tx
        .insert(LoyaltyProgramsTable)
        .values({
          companyId,
          name: "Cartão Fidelidade VIP",
          isActive: true,
          pointsTarget: 10,
          rewardType: "FREE_SERVICE",
          rewardServiceId: createdServices[0]!.id,
          rewardValue: 0,
          commissionOnFreeService: "FULL",
          autoScoreOnComplete: true,
        })
        .onConflictDoUpdate({
          target: LoyaltyProgramsTable.companyId,
          set: {
            isActive: true,
            pointsTarget: 10,
            rewardServiceId: createdServices[0]!.id,
            updatedAt: now,
          },
        });

      const createdClients: Array<{ id: string; name: string; phone: string; source: string }> = [];
      for (let i = 0; i < CLIENTS_LIST.length; i++) {
        const c = CLIENTS_LIST[i]!;
        const id = deterministicUuid(companyId, `client:${i + 1}`);
        const slugName = c.name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, ".");
        await tx.insert(ClientTable).values({
          id,
          companyId,
          name: c.name,
          phone: c.phone,
          email: `${slugName}@exemplo.com.br`,
          birthDate: c.birth,
          tags: i % 5 === 0 ? ["VIP", "Fidelidade"] : i % 3 === 0 ? ["Recorrente"] : [],
          acquisitionSource: c.source,
          utmCampaign: c.source.endsWith("_ads") ? "campanha_piloto_barbearia" : null,
          sourceConfidence: c.source.endsWith("_ads") ? "HIGH" : "MEDIUM",
          totalSpentCents: 0,
        });

        await tx.insert(LoyaltyBalancesTable).values({
          companyId,
          clientId: id,
          currentPoints: c.points,
          availableRewardsCount: c.points >= 9 ? 1 : 0,
        });

        await tx.insert(LoyaltyLedgerTable).values({
          companyId,
          clientId: id,
          type: "EARN",
          pointsDelta: c.points,
          description: "Pontos acumulados em atendimentos anteriores",
          createdAt: localInstant(shiftIsoDay(todayIso, -(i % 20 + 2)), 600, timezone),
        });

        createdClients.push({ id, name: c.name, phone: c.phone, source: c.source });
      }

      // 7. Histórico dos últimos 45 dias: 60 atendimentos COMPLETED + Comandas CLOSED + Documentos/Recibos
      const clientSpentMap = new Map<string, { totalCents: number; lastVisitAt: Date }>();
      let appointmentsCount = 0;
      let ordersCount = 0;

      const recordClientVisit = (clientId: string, amountCents: number, visitAt: Date) => {
        const prev = clientSpentMap.get(clientId);
        if (!prev) {
          clientSpentMap.set(clientId, { totalCents: amountCents, lastVisitAt: visitAt });
        } else {
          clientSpentMap.set(clientId, {
            totalCents: prev.totalCents + amountCents,
            lastVisitAt: visitAt > prev.lastVisitAt ? visitAt : prev.lastVisitAt,
          });
        }
      };

      for (let i = 0; i < 60; i++) {
        // Distribui de -45 até -1 dias atrás
        const daysAgo = 45 - Math.floor((i * 44) / 59);
        const dayIso = shiftIsoDay(todayIso, -daysAgo);
        const svc = createdServices[i % createdServices.length]!;
        const collab = staff[i % staff.length]!;
        const client = createdClients[i % createdClients.length]!;
        const method = PAYMENT_METHODS_CYCLE[i % PAYMENT_METHODS_CYCLE.length]!;
        const slotIndexOnDay = i % 4;
        const startMin = 9 * 60 + slotIndexOnDay * 110;
        const startsAt = localInstant(dayIso, startMin, timezone);
        const endsAt = localInstant(dayIso, startMin + svc.durationMinutes, timezone);
        const commPct = i % staff.length === 0 ? 50 : 45;

        // Garante 18+ agendamentos digitais (AI e PUBLIC_PORTAL) nos últimos 30 dias vinculados a comandas pagas
        const digitalCreatedBy =
          daysAgo <= 28
            ? i % 3 === 0
              ? "AI"
              : i % 3 === 1
                ? "PUBLIC_PORTAL"
                : "OWNER"
            : i % 4 === 0
              ? "PUBLIC_PORTAL"
              : "OWNER";

        const apptId = deterministicUuid(companyId, `appt-past:${i + 1}`);
        await tx.insert(AppointmentTable).values({
          id: apptId,
          companyId,
          collaboratorId: collab.id,
          serviceId: svc.id,
          clientName: client.name,
          clientPhone: client.phone,
          startsAt,
          endsAt,
          status: "COMPLETED",
          completedAt: endsAt,
          serviceNameSnapshot: svc.name,
          servicePriceInCentsSnapshot: svc.priceInCents,
          serviceDurationMinutesSnapshot: svc.durationMinutes,
          commissionPercentageSnapshot: commPct,
          createdBy: digitalCreatedBy,
          acquisitionSource: client.source,
          createdAt: localInstant(shiftIsoDay(dayIso, -1), 600, timezone),
        });
        appointmentsCount++;

        // A cada 3 atendimentos, adiciona também um produto vendido na comanda
        const includeProduct = i % 3 === 0;
        const prod = includeProduct ? createdProducts[i % createdProducts.length]! : null;
        const subtotalCents = svc.priceInCents + (prod ? prod.salePriceCents : 0);
        const discountCents = i % 10 === 0 ? 500 : 0;
        const totalCents = Math.max(0, subtotalCents - discountCents);

        const orderId = deterministicUuid(companyId, `order-past:${i + 1}`);
        const orderCode = `CMD-${String(1001 + i)}`;
        await tx.insert(FinanceOrderTable).values({
          id: orderId,
          companyId,
          code: orderCode,
          appointmentId: apptId,
          clientName: client.name,
          clientPhone: client.phone,
          orderDate: dayIso,
          status: "CLOSED",
          subtotalCents,
          discountCents,
          totalCents,
          paidCents: totalCents,
          requestKey: deterministicUuid(companyId, `order-req-past:${i + 1}`),
          createdAt: endsAt,
          updatedAt: endsAt,
        });
        ordersCount++;

        await tx.insert(FinanceOrderItemTable).values({
          id: deterministicUuid(companyId, `order-item-svc:${i + 1}`),
          companyId,
          orderId,
          itemType: "SERVICE",
          referenceId: svc.id,
          name: svc.name,
          collaboratorId: collab.id,
          quantity: 1,
          unitPriceCents: svc.priceInCents,
          subtotalCents: svc.priceInCents,
          commissionPercentage: commPct,
          commissionCents: Math.round((svc.priceInCents * commPct) / 100),
          commissionStatus: daysAgo > 15 ? "PAID" : "PENDING",
          settledAt: daysAgo > 15 ? endsAt : null,
        });

        if (prod) {
          await tx.insert(FinanceOrderItemTable).values({
            id: deterministicUuid(companyId, `order-item-prod:${i + 1}`),
            companyId,
            orderId,
            itemType: "PRODUCT",
            referenceId: prod.id,
            name: prod.name,
            collaboratorId: collab.id,
            quantity: 1,
            unitPriceCents: prod.salePriceCents,
            subtotalCents: prod.salePriceCents,
            commissionPercentage: 10,
            commissionCents: Math.round((prod.salePriceCents * 10) / 100),
            commissionStatus: daysAgo > 15 ? "PAID" : "PENDING",
            settledAt: daysAgo > 15 ? endsAt : null,
          });
        }

        await tx.insert(FinanceOrderPaymentTable).values({
          id: deterministicUuid(companyId, `order-pay-past:${i + 1}`),
          companyId,
          orderId,
          method,
          amountCents: totalCents,
          paidAt: endsAt,
        });

        // Documento financeiro + Recibo para relatórios/métricas de coleção e agendamentos pagos
        const docId = deterministicUuid(companyId, `findoc-past:${i + 1}`);
        await tx.insert(FinancialDocumentTable).values({
          id: docId,
          companyId,
          appointmentId: apptId,
          currency: company.currency,
          netInCents: svc.priceInCents,
          generatedCommissionInCents: Math.round((svc.priceInCents * commPct) / 100),
          createdAt: endsAt,
        });

        await tx.insert(ReceiptTable).values({
          id: deterministicUuid(companyId, `receipt-past:${i + 1}`),
          companyId,
          documentId: docId,
          amountInCents: svc.priceInCents,
          method,
          effectiveOn: dayIso,
          requestKey: deterministicUuid(companyId, `receipt-req-past:${i + 1}`),
          recordedBy: companyId,
          position: 0,
          recordedAt: endsAt,
        });

        recordClientVisit(client.id, totalCents, endsAt);
      }

      // 8. Agendamentos de HOJE para validar todos os alertas da Agenda e Comanda
      // Calcula horários seguros relativos ao momento atual (respeitando limites do dia)
      const pastSlot1 = Math.max(8 * 60, Math.min(nowMinutes - 180, 10 * 60));
      const pastSlot2 = Math.max(8 * 60 + 45, Math.min(nowMinutes - 120, 11 * 60));
      const waitingConclusionStart = Math.max(9 * 60 + 30, Math.min(nowMinutes - 70, 13 * 60));
      const awaitingPaymentStart = Math.max(10 * 60 + 15, Math.min(nowMinutes - 50, 14 * 60));
      const futureBase = Math.max(nowMinutes + 45, 15 * 60);

      const todayScenarios = [
        // 2 concluídos e pagos hoje
        { key: "today-paid-1", startMin: pastSlot1, svcIdx: 0, collabIdx: 0, clientIdx: 0, status: "COMPLETED" as const, paid: true },
        { key: "today-paid-2", startMin: pastSlot2, svcIdx: 2, collabIdx: 1, clientIdx: 1, status: "COMPLETED" as const, paid: true },
        // 1 aguardando conclusão (CONFIRMED com horário já encerrado)
        { key: "today-awaiting-conclusion", startMin: waitingConclusionStart, svcIdx: 1, collabIdx: 0, clientIdx: 2, status: "CONFIRMED" as const, paid: false },
        // 1 concluído aguardando fechamento / pagamento pendente (comanda OPEN sem pagamento)
        { key: "today-awaiting-payment", startMin: awaitingPaymentStart, svcIdx: 2, collabIdx: 2 % staff.length, clientIdx: 3, status: "COMPLETED" as const, paid: false },
        // 3 futuros confirmados hoje
        { key: "today-future-1", startMin: Math.min(futureBase, 21 * 60), svcIdx: 0, collabIdx: 0, clientIdx: 4, status: "CONFIRMED" as const, paid: false },
        { key: "today-future-2", startMin: Math.min(futureBase + 50, 21 * 60 + 40), svcIdx: 1, collabIdx: 1 % staff.length, clientIdx: 5, status: "CONFIRMED" as const, paid: false },
        { key: "today-future-3", startMin: Math.min(futureBase + 100, 22 * 60 + 15), svcIdx: 3, collabIdx: 2 % staff.length, clientIdx: 6, status: "CONFIRMED" as const, paid: false },
      ];

      for (let i = 0; i < todayScenarios.length; i++) {
        const sc = todayScenarios[i]!;
        const svc = createdServices[sc.svcIdx]!;
        const collab = staff[sc.collabIdx % staff.length]!;
        const client = createdClients[sc.clientIdx]!;
        const startsAt = localInstant(todayIso, sc.startMin, timezone);
        const endsAt = localInstant(todayIso, sc.startMin + svc.durationMinutes, timezone);
        const apptId = deterministicUuid(companyId, `appt:${sc.key}`);

        await tx.insert(AppointmentTable).values({
          id: apptId,
          companyId,
          collaboratorId: collab.id,
          serviceId: svc.id,
          clientName: client.name,
          clientPhone: client.phone,
          startsAt,
          endsAt,
          status: sc.status,
          completedAt: sc.status === "COMPLETED" ? endsAt : null,
          serviceNameSnapshot: svc.name,
          servicePriceInCentsSnapshot: svc.priceInCents,
          serviceDurationMinutesSnapshot: svc.durationMinutes,
          commissionPercentageSnapshot: 50,
          createdBy: "OWNER",
          acquisitionSource: client.source,
        });
        appointmentsCount++;

        if (sc.paid) {
          const orderId = deterministicUuid(companyId, `order:${sc.key}`);
          await tx.insert(FinanceOrderTable).values({
            id: orderId,
            companyId,
            code: `CMD-HOJE-${i + 1}`,
            appointmentId: apptId,
            clientName: client.name,
            clientPhone: client.phone,
            orderDate: todayIso,
            status: "CLOSED",
            subtotalCents: svc.priceInCents,
            discountCents: 0,
            totalCents: svc.priceInCents,
            paidCents: svc.priceInCents,
            requestKey: deterministicUuid(companyId, `order-req:${sc.key}`),
            createdAt: endsAt,
            updatedAt: endsAt,
          });
          ordersCount++;

          await tx.insert(FinanceOrderItemTable).values({
            id: deterministicUuid(companyId, `order-item:${sc.key}`),
            companyId,
            orderId,
            itemType: "SERVICE",
            referenceId: svc.id,
            name: svc.name,
            collaboratorId: collab.id,
            quantity: 1,
            unitPriceCents: svc.priceInCents,
            subtotalCents: svc.priceInCents,
            commissionPercentage: 50,
            commissionCents: Math.round(svc.priceInCents * 0.5),
            commissionStatus: "PENDING",
          });

          await tx.insert(FinanceOrderPaymentTable).values({
            id: deterministicUuid(companyId, `order-pay:${sc.key}`),
            companyId,
            orderId,
            method: i === 0 ? "PIX" : "CREDIT_CARD",
            amountCents: svc.priceInCents,
            paidAt: endsAt,
          });

          const docId = deterministicUuid(companyId, `findoc:${sc.key}`);
          await tx.insert(FinancialDocumentTable).values({
            id: docId,
            companyId,
            appointmentId: apptId,
            currency: company.currency,
            netInCents: svc.priceInCents,
            generatedCommissionInCents: Math.round(svc.priceInCents * 0.5),
            createdAt: endsAt,
          });
          await tx.insert(ReceiptTable).values({
            id: deterministicUuid(companyId, `receipt:${sc.key}`),
            companyId,
            documentId: docId,
            amountInCents: svc.priceInCents,
            method: i === 0 ? "PIX" : "CREDIT_CARD",
            effectiveOn: todayIso,
            requestKey: deterministicUuid(companyId, `receipt-req:${sc.key}`),
            recordedBy: companyId,
            position: 0,
            recordedAt: endsAt,
          });

          recordClientVisit(client.id, svc.priceInCents, endsAt);
        } else if (sc.key === "today-awaiting-payment") {
          // Cria comanda OPEN com saldo pendente para testar fechamento/Pix na Comanda e alertas financeiros
          const orderId = deterministicUuid(companyId, `order:${sc.key}`);
          await tx.insert(FinanceOrderTable).values({
            id: orderId,
            companyId,
            code: "CMD-ABERTA-01",
            appointmentId: apptId,
            clientName: client.name,
            clientPhone: client.phone,
            orderDate: todayIso,
            status: "OPEN",
            subtotalCents: svc.priceInCents,
            discountCents: 0,
            totalCents: svc.priceInCents,
            paidCents: 0,
            requestKey: deterministicUuid(companyId, `order-req:${sc.key}`),
            createdAt: endsAt,
            updatedAt: endsAt,
          });
          ordersCount++;

          await tx.insert(FinanceOrderItemTable).values({
            id: deterministicUuid(companyId, `order-item:${sc.key}`),
            companyId,
            orderId,
            itemType: "SERVICE",
            referenceId: svc.id,
            name: svc.name,
            collaboratorId: collab.id,
            quantity: 1,
            unitPriceCents: svc.priceInCents,
            subtotalCents: svc.priceInCents,
            commissionPercentage: 50,
            commissionCents: Math.round(svc.priceInCents * 0.5),
            commissionStatus: "PENDING",
          });
        }
      }

      // 9. Agendamentos futuros nos próximos 7 dias (8 agendamentos: 6 CONFIRMED + 2 PENDING)
      for (let d = 1; d <= 7; d++) {
        const dayIso = shiftIsoDay(todayIso, d);
        const svc = createdServices[d % createdServices.length]!;
        const collab = staff[d % staff.length]!;
        const client = createdClients[(10 + d) % createdClients.length]!;
        const startMin = 10 * 60 + (d % 3) * 90;
        const startsAt = localInstant(dayIso, startMin, timezone);
        const endsAt = localInstant(dayIso, startMin + svc.durationMinutes, timezone);

        await tx.insert(AppointmentTable).values({
          id: deterministicUuid(companyId, `appt-future:${d}`),
          companyId,
          collaboratorId: collab.id,
          serviceId: svc.id,
          clientName: client.name,
          clientPhone: client.phone,
          startsAt,
          endsAt,
          status: d <= 2 ? "PENDING" : "CONFIRMED",
          serviceNameSnapshot: svc.name,
          servicePriceInCentsSnapshot: svc.priceInCents,
          serviceDurationMinutesSnapshot: svc.durationMinutes,
          commissionPercentageSnapshot: 50,
          createdBy: d <= 2 ? "PUBLIC_PORTAL" : "OWNER",
          acquisitionSource: client.source,
        });
        appointmentsCount++;
      }

      // Atualiza totalSpentCents e lastVisitAt dos clientes
      for (const [clientId, stats] of clientSpentMap.entries()) {
        await tx
          .update(ClientTable)
          .set({
            totalSpentCents: stats.totalCents,
            lastVisitAt: stats.lastVisitAt,
            updatedAt: now,
          })
          .where(and(eq(ClientTable.companyId, companyId), eq(ClientTable.id, clientId)));
      }

      // 10. 12 Conversas realistas no WhatsApp com histórico de mensagens + insights (4 quentes, 8 mornos)
      const WHATSAPP_DEMO_CONVERSATIONS = [
        {
          clientIndex: 0,
          status: "OPEN" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "HOT" as const,
          leadScore: 94,
          hoursAgo: 2,
          inbound: "Oi! Vocês têm horário hoje à tarde para Combo Corte + Barba com o Rafael?",
          outbound: "Olá Lucas! Temos vaga hoje às 16h30 e às 18h00 com o Rafael para o Combo Corte + Barba (R$ 110). Qual horário prefere que eu reserve?",
          summary: "Cliente pediu horário hoje à tarde para Combo Corte + Barba com Rafael; alta intenção de fechamento imediato.",
          objection: "NONE" as const,
          nextAction: "Confirmar reserva para 16h30 ou 18h00 no Inbox.",
          followup: "Oi Lucas! Ainda consigo segurar o horário das 18h00 com o Rafael para o seu Combo Corte + Barba. Posso confirmar?",
        },
        {
          clientIndex: 2,
          status: "OPEN" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "HOT" as const,
          leadScore: 91,
          hoursAgo: 4,
          inbound: "Quero agendar Platinado / Luzes para sexta-feira, aceita Pix ou cartão parcelado?",
          outbound: "Olá Gabriel! Aceitamos Pix e cartão de crédito em até 2x. Para sexta temos vagas às 14h00 e 16h00 com o Bruno. Quer garantir?",
          summary: "Interessado em Platinado / Luzes (ticket alto R$ 160) para sexta-feira; confirmando forma de pagamento.",
          objection: "PAYMENT_METHOD" as const,
          nextAction: "Enviar link de confirmação ou reservar horário de sexta.",
          followup: "Gabriel, já deixei pré-reservado 14h00 de sexta para seu Platinado! Quer confirmar por aqui?",
        },
        {
          clientIndex: 5,
          status: "CONVERTED" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "HOT" as const,
          leadScore: 96,
          hoursAgo: 6,
          inbound: "Pode marcar Corte Masculino Degradê amanhã às 10h com o Diego?",
          outbound: "Agendamento confirmado, Felipe! Corte Masculino Degradê amanhã às 10h00 com Diego Nascimento. Te esperamos!",
          summary: "Agendamento de Corte Degradê convertido automaticamente pela Recepcionista IA para amanhã às 10h.",
          objection: "NONE" as const,
          nextAction: "Acompanhar comparecimento e disparar lembrete 2h antes.",
          followup: "Oi Felipe! Tudo certo para o seu corte amanhã às 10h00?",
        },
        {
          clientIndex: 8,
          status: "OPEN" as const,
          assignedMode: "HUMAN" as const,
          leadTemperature: "HOT" as const,
          leadScore: 88,
          hoursAgo: 9,
          inbound: "Estou com 10 pontos na cartela VIP! Posso usar o prêmio junto com uma Barba Terapia amanhã?",
          outbound: "Parabéns pelos 10 pontos, Thiago! Vou transferir para o atendimento confirmar o encaixe da sua Barba Terapia com o prêmio.",
          summary: "Cliente VIP completou 10 pontos na fidelidade e quer agendar Barba Terapia amanhã resgatando o prêmio.",
          objection: "NONE" as const,
          nextAction: "Confirmar resgate do prêmio e encaixe da Barba Terapia.",
          followup: "Thiago, seu prêmio VIP já está liberado! Qual horário amanhã fica melhor para a Barba Terapia?",
        },
        {
          clientIndex: 1,
          status: "WAITING_CLIENT" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 74,
          hoursAgo: 14,
          inbound: "Qual o valor da Barba Terapia? Queria fazer antes do fim de semana.",
          outbound: "Olá Pedro! A Barba Terapia custa R$ 55,00 (35 min com toalha quente e balm). Temos horários quinta e sexta!",
          summary: "Consultou preço da Barba Terapia visando atendimento antes do fim de semana.",
          objection: "PRICE" as const,
          nextAction: "Oferecer Combo Corte + Barba com melhor custo-benefício.",
          followup: "Oi Pedro! Se quiser incluir o corte junto com a Barba Terapia, o Combo sai por R$ 110. Quer ver os horários de sexta?",
        },
        {
          clientIndex: 3,
          status: "WAITING_CLIENT" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 71,
          hoursAgo: 28,
          inbound: "Vocês atendem sábado depois das 17h? Trabalho até 16h30.",
          outbound: "Olá Matheus! Sábado atendemos até às 20h00. Temos vaga às 17h30 e 18h30. Algum desses funciona para você?",
          summary: "Procura encaixe no sábado após 17h por conta do expediente de trabalho; aguardando escolha do horário.",
          objection: "TIMING" as const,
          nextAction: "Retomar conversa oferecendo última vaga de sábado às 17h30.",
          followup: "Oi Matheus! Ainda temos o horário das 17h30 no sábado disponível para você. Posso garantir?",
        },
        {
          clientIndex: 4,
          status: "CONVERTED" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 82,
          hoursAgo: 18,
          inbound: "Vi vocês no Google Maps, quero marcar Hidratação Capilar Profunda + Corte.",
          outbound: "Seja bem-vindo, André! Agendei sua Hidratação Capilar + Corte para esta semana. Qualquer dúvida estou por aqui!",
          summary: "Lead vindo do Google Maps convertido pela IA para Hidratação Capilar Profunda + Corte.",
          objection: "NONE" as const,
          nextAction: "Garantir ótima primeira experiência e convidar para fidelidade.",
          followup: "Olá André! Estamos te aguardando para sua Hidratação Capilar + Corte!",
        },
        {
          clientIndex: 6,
          status: "WAITING_CLIENT" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 68,
          hoursAgo: 32,
          inbound: "Tem como encaixar Corte Degradê e Sobrancelha na Navalha na quarta de manhã?",
          outbound: "Oi João Victor! Na quarta de manhã temos às 09h30 e 11h00. Qual prefere?",
          summary: "Interesse em Corte Degradê + Sobrancelha na quarta pela manhã; conversa parada há mais de 24h.",
          objection: "TIMING" as const,
          nextAction: "Enviar lembrete rápido confirmando se quarta às 09h30 ainda serve.",
          followup: "Oi João Victor! Ainda quer garantir quarta às 09h30 para o Degradê + Sobrancelha?",
        },
        {
          clientIndex: 9,
          status: "OPEN" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 73,
          hoursAgo: 11,
          inbound: "Vi o vídeo no TikTok! Vocês fazem Pigmentação de Barba também?",
          outbound: "Fazemos sim, Daniel! A Pigmentação de Barba custa R$ 75,00 e dura 40 min. Quer agendar uma avaliação rápida esta semana?",
          summary: "Lead do TikTok Ads perguntando sobre Pigmentação de Barba; respondeu positivamente ao portfólio.",
          objection: "NONE" as const,
          nextAction: "Sugerir dois horários livres com Diego para fechar o agendamento.",
          followup: "Oi Daniel! O Diego tem horário livre amanhã às 15h para Pigmentação de Barba. Quer reservar?",
        },
        {
          clientIndex: 11,
          status: "CONVERTED" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 80,
          hoursAgo: 22,
          inbound: "Quero renovar meu corte e levar uma Pomada Matte 120g quando for aí.",
          outbound: "Perfeito, Marcelo! Horário confirmado e já separei sua Pomada Modeladora Matte 120g na recepção.",
          summary: "Agendamento de corte confirmado pela IA com reserva adicional de Pomada Matte 120g.",
          objection: "NONE" as const,
          nextAction: "Incluir Pomada Matte na comanda do atendimento.",
          followup: "Marcelo, sua Pomada Matte já está separada para o seu horário!",
        },
        {
          clientIndex: 14,
          status: "WAITING_CLIENT" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 65,
          hoursAgo: 38,
          inbound: "Vocês têm plano mensal de corte ilimitado ou clube de assinatura?",
          outbound: "Sim, Caio! Temos o Clube Corte Ilimitado por R$ 149/mês e o Clube Corte + Barba por R$ 229/mês. Quer conhecer os benefícios?",
          summary: "Demonstrou interesse nos planos de assinatura mensal (Clube Corte Ilimitado); aguardando resposta.",
          objection: "PRICE" as const,
          nextAction: "Mostrar economia mensal do Clube para quem corta 3x no mês.",
          followup: "Oi Caio! A partir de 3 cortes no mês o Clube já compensa muito. Quer que eu te envie o link para assinar?",
        },
        {
          clientIndex: 19,
          status: "CONVERTED" as const,
          assignedMode: "AI_AUTOPILOT" as const,
          leadTemperature: "WARM" as const,
          leadScore: 85,
          hoursAgo: 16,
          inbound: "Quero agendar Combo Corte + Barba pelo WhatsApp mesmo, tem para quinta às 19h?",
          outbound: "Confirmadíssimo, Bruno! Combo Corte + Barba reservado para quinta-feira às 19h00 com Rafael.",
          summary: "Combo Corte + Barba agendado pela Recepcionista IA para quinta às 19h (horário de pico noturno).",
          objection: "NONE" as const,
          nextAction: "Disparar lembrete automático na quinta-feira.",
          followup: "Oi Bruno! Confirmado para quinta às 19h00!",
        },
      ] as const;

      for (let idx = 0; idx < WHATSAPP_DEMO_CONVERSATIONS.length; idx++) {
        const item = WHATSAPP_DEMO_CONVERSATIONS[idx]!;
        const client = createdClients[item.clientIndex]!;
        const convId = deterministicUuid(companyId, `wa-conv:${idx + 1}`);
        const msgInAt = new Date(now.getTime() - (item.hoursAgo * 60 + 12) * 60 * 1000);
        const msgOutAt = new Date(now.getTime() - item.hoursAgo * 60 * 60 * 1000);

        await tx.insert(WhatsAppConversationsTable).values({
          id: convId,
          companyId,
          clientId: client.id,
          phone: client.phone,
          contactName: client.name,
          status: item.status,
          assignedMode: item.assignedMode,
          unreadCount: item.status === "OPEN" ? 1 : 0,
          lastMessageAt: msgOutAt,
          createdAt: msgInAt,
          updatedAt: msgOutAt,
        });

        await tx.insert(WhatsAppMessagesTable).values([
          {
            id: deterministicUuid(companyId, `wa-msg-in:${idx + 1}`),
            companyId,
            conversationId: convId,
            externalMessageId: `seed-correo-in-${idx + 1}`,
            direction: "INBOUND",
            senderType: "CLIENT",
            content: item.inbound,
            sentAt: msgInAt,
          },
          {
            id: deterministicUuid(companyId, `wa-msg-out:${idx + 1}`),
            companyId,
            conversationId: convId,
            externalMessageId: `seed-correo-out-${idx + 1}`,
            direction: "OUTBOUND",
            senderType: "AI_AGENT",
            content: item.outbound,
            sentAt: msgOutAt,
          },
        ]);

        await tx.insert(AiConversationInsightsTable).values({
          id: deterministicUuid(companyId, `wa-insight:${idx + 1}`),
          companyId,
          conversationId: convId,
          leadTemperature: item.leadTemperature,
          leadScore: item.leadScore,
          summary: item.summary,
          detectedObjection: item.objection,
          recommendedNextAction: item.nextAction,
          suggestedFollowupReply: item.followup,
          analyzedAt: msgOutAt,
          updatedAt: msgOutAt,
        });
      }

      // 11. Notificações categorizadas de demonstração (uma por módulo)
      await tx.insert(NotificationsTable).values([
        {
          companyId,
          category: "LOYALTY_CLIENTS",
          title: "Clientes prontos para resgatar prêmio",
          description: "Gabriel Costa Oliveira e Thiago Lopes Nogueira completaram 10/10 pontos no Cartão Fidelidade VIP.",
          actionUrl: "/owner/clients/loyalty",
          actionLabel: "Ver fidelidade",
          dedupeKey: `seed-correo:loyalty:${companyId}`,
        },
        {
          companyId,
          category: "AI_INSIGHTS",
          title: "Oportunidade de combo nos horários da tarde",
          description: "Combo Corte + Barba lidera o ticket médio dos últimos 30 dias.",
          actionUrl: "/owner/copiloto",
          actionLabel: "Ver insight",
          dedupeKey: `seed-correo:ai:${companyId}`,
        },
      ]);

      return {
        companyId,
        companyName: company.companyName,
        services: createdServices.length,
        packages: packagesData.length,
        products: createdProducts.length,
        clients: createdClients.length,
        appointments: appointmentsCount,
        orders: ordersCount,
        whatsappConversations: WHATSAPP_DEMO_CONVERSATIONS.length,
      };
    });

    console.log("✅ Seed correo@gmail.com concluído com sucesso!");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await db.$client.end();
  }
}

run().catch((err) => {
  console.error("❌ Erro ao executar seed:correo:", err);
  process.exit(1);
});
