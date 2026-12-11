import { and, asc, desc, eq, gt, gte, inArray, lt, sql } from "drizzle-orm";
import type { ActorContext } from "../../../../shared/auth/actor-context.js";
import { db } from "../../../../shared/database/database.js";
import { Phone } from "../../../../shared/value-objects/phone.value-object.js";
import { CreateAppointmentUseCase } from "../../../appointments/application/use-cases/create-appointment.use-case.js";
import { GetAvailabilityUseCase } from "../../../appointments/application/use-cases/get-availability.use-case.js";
import { SubscriptionPlanTable } from "../../../appointments/infra/database/schema/subscription-plans-schema.js";
import { AppointmentPolicyError } from "../../../appointments/domain/services/appointment-policy.service.js";
import { RescheduleAppointmentUseCase } from "../../../appointments/application/use-cases/reschedule-appointment.use-case.js";
import { UpdateAppointmentStatusUseCase } from "../../../appointments/application/use-cases/update-appointment-status.use-case.js";
import { AppointmentTimeConflictError } from "../../../appointments/domain/errors/appointment-errors.js";
import {
  getLocalDateTimeParts,
  localDateTimeToUtc,
} from "../../../appointments/domain/services/timezone-utils.js";
import { DrizzleAppointmentsRepository } from "../../../appointments/infra/database/repositories/drizzle-appointments.repository.js";
import { DrizzleScheduleBlocksRepository } from "../../../appointments/infra/database/repositories/drizzle-schedule-blocks.repository.js";
import { DrizzleSchedulingContextLookupRepository } from "../../../appointments/infra/database/repositories/drizzle-scheduling-context-lookup.repository.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { ScheduleBlockTable } from "../../../appointments/infra/database/schema/schedule-blocks-schema.js";
import { WorkScheduleTable } from "../../../work-schedules/infra/database/schema/work-schedules-schema.js";
import { ClientTable } from "../../../clients/infra/database/schema/clients-schema.js";
import { FinanceOrderTable } from "../../../finance/infra/database/schema/orders-schema.js";
import {
  LoyaltyBalancesTable,
  LoyaltyRewardsTable,
} from "../../../loyalty/infra/database/schema/loyalty-schema.js";
import {
  ClientSubscriptionTable,
  CompanyPaymentConfigTable,
  PaymentChargeTable,
} from "../../../payments/infra/database/schema/payments-schema.js";
import { DepositCancellationService } from "../../../payments/infra/database/deposit-cancellation.service.js";
import { WaitlistUseCase } from "../../../operations/application/waitlist.use-case.js";
import { DrizzleOperationsRepository } from "../../../operations/infra/database/repositories/drizzle-operations.repository.js";
import { WhatsAppOperationsNotificationAdapter } from "../../../operations/infra/notifications/whatsapp-operations-notification.adapter.js";
import { ProcessPaymentWebhookUseCase } from "../../../payments/application/use-cases/process-payment-webhook.use-case.js";
import { DrizzlePaymentWebhookRepository } from "../../../payments/infra/database/drizzle-payment-webhook.repository.js";
import { flushWhatsAppOutboxNow } from "../scheduler/whatsapp-outbox-scheduler.js";
import { triggerImmediateReminderForTenant } from "../scheduler/appointment-reminders-scheduler.js";
import { WhatsAppConversationsTable } from "../database/schema/whatsapp-conversations-schema.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { InventoryItemTable } from "../../../inventory/infra/database/schema/inventory-schema.js";
import { CompanySettingsTable } from "../../../Company/infra/database/schema/company-settings-schema.js";
import {
  evaluateDepositCancellationOutcome,
  evaluateDepositPolicy,
  evaluateSubscriptionRenewalAlert,
  isActiveClubSubscriber,
} from "../../../payments/domain/deposit-policy.service.js";
import {
  buildCanonicalBrazilianPhoneSqlMatch,
  buildFlexiblePhoneMatch,
  evaluateTenantDepositForClient,
  findActiveClubSubscriptionByPhone,
  findLatestClubSubscriptionByPhone,
  loadTenantDepositPolicy,
  phonesMatchBrazilianFlexible,
} from "../../../payments/infra/database/deposit-policy-lookup.js";
import { isValidCpf } from "../../domain/services/cpf-validator.service.js";
import { PaymentsRepository } from "../../../payments/infra/database/payments.repository.js";
import { CollaboratorServiceTable } from "../../../services/infra/database/schema/collaborator-services-schema.js";
import { ServiceTable } from "../../../services/infra/database/schema/services-schema.js";
import {
  classifyClientSegmentStrict,
  shouldRequireDepositForSegment,
  type ClientSegment,
  type ClientSegmentationInput,
} from "../../domain/services/client-segmentation.service.js";
import { computeClientHabit } from "../../domain/services/habit-engine.service.js";
import {
  DEFAULT_AI_LEAD_TIME_MINUTES,
  selectProactiveSlots,
  type AvailabilitySlotCandidate,
} from "../../domain/services/proactive-slots.service.js";
import type {
  AiBookingClosedAppointment,
  AiBookingCollaboratorSummary,
  AiBookingCompanyContext,
  AiBookingCustomerAppointment,
  AiBookingCustomerContext,
  AiBookingOperationalRules,
  AiBookingServiceCategoryGroup,
  AiBookingServiceSummary,
  AiBookingSubscriptionPlansResult,
  AiBookingToolExecutor,
} from "../../application/ports/ai-booking-agent.port.js";
import type { AiBookingContextProviderPort } from "../../application/ports/ai-booking-context-provider.port.js";
import {
  groupServicesByCategory,
  inferServiceCategory,
  isSubscriptionPlanService,
  resolveCustomerDisplayName,
  sanitizeCustomerName,
} from "./ai-booking-tool-definitions.js";

function normalizeCustomerPhone(rawPhone: string): string | null {
  try {
    return Phone.create(rawPhone).value.replace(/^\+/, "");
  } catch {
    return null;
  }
}

const HABITUAL_WEEKDAY_LABELS: Record<number, string> = {
  0: "aos domingos",
  1: "às segundas-feiras",
  2: "às terças-feiras",
  3: "às quartas-feiras",
  4: "às quintas-feiras",
  5: "às sextas-feiras",
  6: "aos sábados",
};

export interface CustomerVisitHistoryRow {
  serviceName: string;
  collaboratorName: string;
  startsAt: Date;
  status: string;
}

export interface CustomerVisitHistorySummary {
  isNewCustomer: boolean;
  totalVisits: number;
  mostFrequentServiceName: string | null;
  preferredCollaboratorName: string | null;
  lastCompletedVisit: {
    localDate: string;
    serviceName: string;
    collaboratorName: string;
  } | null;
  habitualWeekday: string | null;
}

export function classifyClientSegment(input: ClientSegmentationInput): ClientSegment {
  return classifyClientSegmentStrict(input);
}

// Resume o histórico de atendimentos concluídos/agendados do cliente para diferenciar clientes novos
// de recorrentes e detectar serviço mais frequente, profissional preferido e dia habitual (2+ visitas).
export function summarizeCustomerVisitHistory(
  rows: CustomerVisitHistoryRow[],
  timezone: string,
): CustomerVisitHistorySummary {
  if (rows.length === 0) {
    return {
      isNewCustomer: true,
      totalVisits: 0,
      mostFrequentServiceName: null,
      preferredCollaboratorName: null,
      lastCompletedVisit: null,
      habitualWeekday: null,
    };
  }

  // Como a consulta vem ordenada do mais recente para o mais antigo, empates preservam o atendimento mais recente.
  const serviceFreq = new Map<string, number>();
  const collaboratorFreq = new Map<string, number>();
  const weekdayFreq = new Map<number, number>();

  for (const row of rows) {
    serviceFreq.set(row.serviceName, (serviceFreq.get(row.serviceName) ?? 0) + 1);
    collaboratorFreq.set(
      row.collaboratorName,
      (collaboratorFreq.get(row.collaboratorName) ?? 0) + 1,
    );
    const localParts = getLocalDateTimeParts(row.startsAt, timezone);
    weekdayFreq.set(
      localParts.dayOfWeek,
      (weekdayFreq.get(localParts.dayOfWeek) ?? 0) + 1,
    );
  }

  let mostFrequentServiceName: string | null = null;
  let bestServiceCount = 0;
  for (const [serviceName, count] of serviceFreq.entries()) {
    if (count > bestServiceCount) {
      bestServiceCount = count;
      mostFrequentServiceName = serviceName;
    }
  }

  let preferredCollaboratorName: string | null = null;
  let bestCollaboratorCount = 0;
  for (const [collaboratorName, count] of collaboratorFreq.entries()) {
    if (count > bestCollaboratorCount) {
      bestCollaboratorCount = count;
      preferredCollaboratorName = collaboratorName;
    }
  }

  let habitualWeekday: string | null = null;
  // Exige repetição de 2 ou mais atendimentos no mesmo dia da semana para apontar hábito.
  let bestWeekdayCount = 1;
  for (const [dayOfWeek, count] of weekdayFreq.entries()) {
    if (count > bestWeekdayCount) {
      bestWeekdayCount = count;
      habitualWeekday = HABITUAL_WEEKDAY_LABELS[dayOfWeek] ?? null;
    }
  }

  const latestVisit =
    rows.find((row) => row.status === "COMPLETED") ?? rows[0] ?? null;

  return {
    isNewCustomer: false,
    totalVisits: rows.length,
    mostFrequentServiceName,
    preferredCollaboratorName,
    lastCompletedVisit: latestVisit
      ? {
          localDate: getLocalDateTimeParts(latestVisit.startsAt, timezone)
            .dateString,
          serviceName: latestVisit.serviceName,
          collaboratorName: latestVisit.collaboratorName,
        }
      : null,
    habitualWeekday,
  };
}

// Provedor de contexto da empresa e adaptador de ferramentas que conecta o agente de IA
// diretamente aos casos de uso reais da agenda com actorSource: 'WHATSAPP_AI'.
export class DrizzleAiBookingContextProvider
  implements AiBookingContextProviderPort
{
  private readonly lookupRepository =
    new DrizzleSchedulingContextLookupRepository();
  private readonly scheduleBlocksRepository =
    new DrizzleScheduleBlocksRepository();
  private readonly appointmentsRepository = new DrizzleAppointmentsRepository();

  private readonly getAvailabilityUseCase = new GetAvailabilityUseCase(
    this.lookupRepository,
    this.scheduleBlocksRepository,
    this.appointmentsRepository,
  );
  private readonly createAppointmentUseCase = new CreateAppointmentUseCase(
    this.lookupRepository,
    this.scheduleBlocksRepository,
    this.appointmentsRepository,
    ({ companyId, now }) =>
      triggerImmediateReminderForTenant({ companyId, now }),
  );
  private readonly rescheduleAppointmentUseCase =
    new RescheduleAppointmentUseCase(
      this.lookupRepository,
      this.scheduleBlocksRepository,
      this.appointmentsRepository,
    );
  private readonly depositCancellationService = new DepositCancellationService();
  private readonly waitlistUseCase = new WaitlistUseCase(
    new DrizzleOperationsRepository(),
    new WhatsAppOperationsNotificationAdapter(),
  );
  private readonly updateAppointmentStatusUseCase =
    new UpdateAppointmentStatusUseCase(
      this.appointmentsRepository,
      this.waitlistUseCase,
      undefined,
      undefined,
      this.depositCancellationService,
    );
  private readonly paymentsRepository = new PaymentsRepository();

  private async loadCatalog(companyId: string): Promise<{
    services: AiBookingServiceSummary[];
    servicesByCategory: AiBookingServiceCategoryGroup[];
    collaborators: AiBookingCollaboratorSummary[];
    subscriptionPlans: AiBookingSubscriptionPlansResult;
  }> {
    const [servicesRows, collaboratorsRows, linksRows, popularityRows, settingsRows, clubPlans] =
      await Promise.all([
        db
          .select({
            id: ServiceTable.id,
            name: ServiceTable.name,
            description: ServiceTable.description,
            durationMinutes: ServiceTable.durationMinutes,
            priceInCents: ServiceTable.priceInCents,
          })
          .from(ServiceTable)
          .where(
            and(
              eq(ServiceTable.companyId, companyId),
              eq(ServiceTable.active, true),
            ),
          )
          .orderBy(asc(ServiceTable.name)),
        db
          .select({
            id: CollaboratorTable.id,
            name: CollaboratorTable.name,
            specialty: CollaboratorTable.specialty,
          })
          .from(CollaboratorTable)
          .where(
            and(
              eq(CollaboratorTable.companyId, companyId),
              eq(CollaboratorTable.isActive, true),
            ),
          ),
        db
          .select({
            collaboratorId: CollaboratorServiceTable.collaboratorId,
            serviceId: CollaboratorServiceTable.serviceId,
          })
          .from(CollaboratorServiceTable)
          .where(eq(CollaboratorServiceTable.companyId, companyId)),
        // Ordena o catálogo priorizando os serviços mais agendados da empresa para compor o Top 3.
        db
          .select({
            serviceId: AppointmentTable.serviceId,
            totalBookings: sql<number>`count(*)::int`,
          })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, companyId),
              inArray(AppointmentTable.status, ["COMPLETED", "CONFIRMED", "PENDING"]),
            ),
          )
          .groupBy(AppointmentTable.serviceId),
        db
          .select({ preferences: CompanySettingsTable.preferences })
          .from(CompanySettingsTable)
          .where(eq(CompanySettingsTable.companyId, companyId))
          .limit(1),
        db.select({
          id: SubscriptionPlanTable.id,
          name: SubscriptionPlanTable.name,
          description: SubscriptionPlanTable.description,
          priceInCents: sql<number | null>`nullif(${SubscriptionPlanTable.priceCents}, 0)`,
          billingCycle: SubscriptionPlanTable.billingCycle,
          includedServiceIds: SubscriptionPlanTable.includedServiceIds,
          allowedDaysOfWeek: SubscriptionPlanTable.allowedDaysOfWeek,
          maxMonthlyUses: SubscriptionPlanTable.maxMonthlyUses,
        }).from(SubscriptionPlanTable)
          .where(and(eq(SubscriptionPlanTable.companyId, companyId), eq(SubscriptionPlanTable.active, true)))
          .orderBy(asc(SubscriptionPlanTable.name)),
      ]);

    const serviceIdsByCollaborator = new Map<string, string[]>();
    for (const link of linksRows) {
      const list = serviceIdsByCollaborator.get(link.collaboratorId) ?? [];
      list.push(link.serviceId);
      serviceIdsByCollaborator.set(link.collaboratorId, list);
    }

    const bookingCountByServiceId = new Map<string, number>();
    for (const row of popularityRows) {
      if (row.serviceId) {
        bookingCountByServiceId.set(row.serviceId, Number(row.totalBookings ?? 0));
      }
    }

    const services: AiBookingServiceSummary[] = servicesRows
      .map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description ?? null,
        category: inferServiceCategory({
          name: s.name,
          description: s.description,
        }),
        durationMinutes: s.durationMinutes,
        priceInCents: s.priceInCents,
      }))
      .sort((a, b) => {
        const countDiff =
          (bookingCountByServiceId.get(b.id) ?? 0) -
          (bookingCountByServiceId.get(a.id) ?? 0);
        if (countDiff !== 0) return countDiff;
        return a.name.localeCompare(b.name, "pt-BR");
      });

    const serviceNameById = new Map(services.map((s) => [s.id, s.name]));
    const packageSales = settingsRows[0]?.preferences?.packageSales ?? null;
    const planServices = services.filter((s) => isSubscriptionPlanService(s));
    const subscriptionPlans: AiBookingSubscriptionPlansResult = {
      enabled: Boolean(packageSales?.enabled) || clubPlans.length > 0 || planServices.length > 0,
      notes: packageSales?.enabled
        ? packageSales.notes?.trim() || null
        : null,
      plans: clubPlans.length > 0
        ? clubPlans.map((plan) => ({
            ...plan,
            includedServiceNames: (plan.includedServiceIds ?? [])
              .map((serviceId) => serviceNameById.get(serviceId))
              .filter((name): name is string => Boolean(name)),
          }))
        : planServices.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description ?? null,
            priceInCents: s.priceInCents,
            durationMinutes: s.durationMinutes,
          })),
    };

    return {
      services,
      servicesByCategory: groupServicesByCategory(services),
      collaborators: collaboratorsRows.map((c) => ({
        id: c.id,
        name: c.name,
        specialty: c.specialty || null,
        serviceIds: serviceIdsByCollaborator.get(c.id) ?? [],
      })),
      subscriptionPlans,
    };
  }

  // Carrega somente regras operacionais públicas da loja (endereço, Maps, pagamento, atraso e pacotes),
  // nunca expondo métricas financeiras internas ou comissões.
  private async loadOperationalRules(
    companyId: string,
  ): Promise<AiBookingOperationalRules> {
    const [settingsRow] = await db
      .select({ preferences: CompanySettingsTable.preferences })
      .from(CompanySettingsTable)
      .where(eq(CompanySettingsTable.companyId, companyId))
      .limit(1);

    const [company, schedules, collaborators, blocks] = await Promise.all([
      db.select({ operatingDays: CompanyTable.operatingDays, operatingSchedule: CompanyTable.operatingSchedule })
        .from(CompanyTable).where(eq(CompanyTable.id, companyId)).limit(1),
      db.select({ collaboratorId: WorkScheduleTable.collaboratorId, dayOfWeek: WorkScheduleTable.dayOfWeek, isWorkingDay: WorkScheduleTable.isWorkingDay, startTime: WorkScheduleTable.startTime, endTime: WorkScheduleTable.endTime, breakStart: WorkScheduleTable.breakStart, breakEnd: WorkScheduleTable.breakEnd })
        .from(WorkScheduleTable).where(eq(WorkScheduleTable.companyId, companyId)),
      db.select({ id: CollaboratorTable.id, name: CollaboratorTable.name }).from(CollaboratorTable)
        .where(and(eq(CollaboratorTable.companyId, companyId), eq(CollaboratorTable.isActive, true))),
      db.select({ collaboratorId: ScheduleBlockTable.collaboratorId, startsAt: ScheduleBlockTable.startsAt, endsAt: ScheduleBlockTable.endsAt, reason: ScheduleBlockTable.reason })
        .from(ScheduleBlockTable).where(and(eq(ScheduleBlockTable.companyId, companyId), gte(ScheduleBlockTable.endsAt, new Date()))),
    ]);
    const dayNames = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
    const operating = company[0];
    const prefs = settingsRow?.preferences ?? {};

    let formattedAddress: string | null = null;
    if (prefs.address) {
      if ("street" in prefs.address) {
        const parts = [
          [prefs.address.street, prefs.address.number].filter(Boolean).join(", "),
          prefs.address.district,
          [prefs.address.city, prefs.address.state].filter(Boolean).join(" - "),
          prefs.address.postalCode,
        ].filter((part) => Boolean(part && part.trim()));
        formattedAddress = parts.length > 0 ? parts.join(" · ") : null;
      } else {
        const parts = [
          prefs.address.addressLine,
          prefs.address.sector,
          [prefs.address.city, prefs.address.state].filter(Boolean).join(" - "),
          prefs.address.referencePoint
            ? `Ref: ${prefs.address.referencePoint}`
            : "",
        ].filter((part) => Boolean(part && part.trim()));
        formattedAddress = parts.length > 0 ? parts.join(" · ") : null;
      }
    }

    const paymentParts: string[] = [];
    if (prefs.onlinePayment?.enabled) {
      paymentParts.push(
        `Pagamento online/PIX ativo (${prefs.onlinePayment.pixKeyType}${prefs.onlinePayment.depositPercentage > 0 ? `, sinal de ${prefs.onlinePayment.depositPercentage}%` : ""})`,
      );
    }

    const delayParts: string[] = [];
    if (prefs.onlinePayment?.noShowPolicy?.trim()) {
      delayParts.push(prefs.onlinePayment.noShowPolicy.trim());
    }
    if (typeof prefs.cancelLeadTime === "number" && prefs.cancelLeadTime > 0) {
      delayParts.push(
        `Cancelamento permitido com antecedência mínima de ${prefs.cancelLeadTime} minutos.`,
      );
    }

    const packageNotes = prefs.packageSales?.enabled
      ? prefs.packageSales.notes?.trim() || "Venda de pacotes/assinaturas disponível na loja."
      : null;

    return {
      address: formattedAddress,
      googleMapsUrl: prefs.googleMapsUrl ?? null,
      paymentMethods: paymentParts.length > 0 ? paymentParts.join(" | ") : null,
      delayPolicy: delayParts.length > 0 ? delayParts.join(" ") : null,
      packageNotes,
      storeKnowledge: prefs.storeKnowledge?.trim() || null,
      offerClubToNewClients: prefs.offerClubToNewClients ?? true,
      pauseAiAfterBooking: prefs.pauseAiAfterBooking ?? true,
      companySchedule: JSON.stringify({ operatingDays: operating?.operatingDays ?? null, operatingSchedule: operating?.operatingSchedule ?? null }),
      collaboratorSchedules: JSON.stringify(schedules.map((s) => ({ name: collaborators.find((c) => c.id === s.collaboratorId)?.name ?? "Profissional", day: dayNames[s.dayOfWeek], working: s.isWorkingDay, start: s.startTime, end: s.endTime, breakStart: s.breakStart, breakEnd: s.breakEnd }))),
      upcomingBlocks: JSON.stringify(blocks.map((b) => ({ professional: b.collaboratorId ? collaborators.find((c) => c.id === b.collaboratorId)?.name ?? "Profissional" : "Empresa", startsAt: b.startsAt.toISOString(), endsAt: b.endsAt.toISOString(), reason: b.reason }))),
    };
  }

  // Carrega o perfil operacional, status do Clube VIP e histórico do cliente (matching flexível de 10/11 dígitos),
  // isolando estritamente por companyId sem expor métricas financeiras internas.
  private async loadCustomerContext(params: {
    companyId: string;
    pushName?: string | null | undefined;
    customerPhone: string;
    timezone: string;
    now: Date;
    servicesById: ReadonlyMap<string, string>;
    catalogServices?: readonly AiBookingServiceSummary[];
    activeCollaboratorIds: ReadonlySet<string>;
    activeServiceIds: ReadonlySet<string>;
  }): Promise<AiBookingCustomerContext> {
    const phone = normalizeCustomerPhone(params.customerPhone);
    if (!phone) {
      return {
        clientSegment: "NEW_CLIENT",
        clientSegmentStrict: "NEW_CLIENT",
        isNewCustomer: true,
        isBlocked: false,
        openDebtCents: 0,
        pendingBalanceCents: 0,
        openChargesCount: 0,
        isSubscriber: false,
        subscription: null,
        expiredSubscription: null,
        habit: null,
        lastClubInviteAt: null,
        totalVisits: 0,
        registeredName: sanitizeCustomerName(params.pushName),
      };
    }

    const phoneMatcher = eq(
      sql`regexp_replace(${AppointmentTable.clientPhone}, '[^0-9]', '', 'g')`,
      phone,
    );
    const clientPhoneMatcher = eq(
      sql`regexp_replace(${ClientTable.phone}, '[^0-9]', '', 'g')`,
      phone,
    );
    const conversationPhoneMatcher = eq(
      sql`regexp_replace(${WhatsAppConversationsTable.phone}, '[^0-9]', '', 'g')`,
      phone,
    );

    const [clientRows, conversationRows, historyRows, upcomingResult, recentClosedAppointments, latestSubscription] =
      await Promise.all([
        db
          .select({
            id: ClientTable.id,
            name: ClientTable.name,
            tags: ClientTable.tags,
            birthDate: ClientTable.birthDate,
            lastClubInviteAt: ClientTable.lastClubInviteAt,
          })
          .from(ClientTable)
          .where(
            and(eq(ClientTable.companyId, params.companyId), clientPhoneMatcher),
          )
          .limit(10),
        db
          .select({
            contactName: WhatsAppConversationsTable.contactName,
          })
          .from(WhatsAppConversationsTable)
          .where(
            and(
              eq(WhatsAppConversationsTable.companyId, params.companyId),
              conversationPhoneMatcher,
            ),
          )
          .limit(5),
        db
          .select({
            serviceId: AppointmentTable.serviceId,
            serviceName: AppointmentTable.serviceNameSnapshot,
            collaboratorId: AppointmentTable.collaboratorId,
            collaboratorName: CollaboratorTable.name,
            startsAt: AppointmentTable.startsAt,
            status: AppointmentTable.status,
          })
          .from(AppointmentTable)
          .innerJoin(
            CollaboratorTable,
            and(
              eq(AppointmentTable.collaboratorId, CollaboratorTable.id),
              eq(AppointmentTable.companyId, CollaboratorTable.companyId),
            ),
          )
          .where(
            and(
              eq(AppointmentTable.companyId, params.companyId),
              inArray(AppointmentTable.status, ["COMPLETED", "CONFIRMED", "PENDING", "PENDING_PAYMENT"]),
              phoneMatcher,
            ),
          )
          .orderBy(desc(AppointmentTable.startsAt))
          .limit(30),
        this.listCustomerUpcomingAppointments({
          companyId: params.companyId,
          customerPhone: params.customerPhone,
          timezone: params.timezone,
          // Retrocede 2h para incluir agendamentos de hoje em caso de atraso do cliente.
          now: new Date(params.now.getTime() - 2 * 60 * 60 * 1000),
        }),
        this.listRecentClosedAppointments({
          companyId: params.companyId,
          customerPhone: params.customerPhone,
          timezone: params.timezone,
          now: params.now,
        }),
        findLatestClubSubscriptionByPhone(params.companyId, params.customerPhone, params.now),
      ]);
    const clubSubscription = latestSubscription.active;

    const validClientName =
      clientRows
        .map((row) => sanitizeCustomerName(row.name))
        .find((name): name is string => Boolean(name)) ??
      null;
    const realWhatsAppName =
      sanitizeCustomerName(params.pushName) ??
      conversationRows
        .map((row) => sanitizeCustomerName(row.contactName))
        .find((name): name is string => Boolean(name)) ??
      null;
    const effectiveName = validClientName ?? realWhatsAppName ?? null;

    // Atualiza automaticamente registros de `clients` com nome placeholder (ex.: "Cliente Teste", "Cliente")
    // assim que um nome real do WhatsApp estiver disponível, evitando recorrência do bug.
    const placeholderClientIds = clientRows
      .filter((row) => !sanitizeCustomerName(row.name))
      .map((row) => row.id);
    if (placeholderClientIds.length > 0 && (realWhatsAppName ?? validClientName)) {
      const replacementName = (realWhatsAppName ?? validClientName)!;
      try {
        await db
          .update(ClientTable)
          .set({ name: replacementName, updatedAt: new Date() })
          .where(
            and(
              eq(ClientTable.companyId, params.companyId),
              clientPhoneMatcher,
              inArray(ClientTable.id, placeholderClientIds),
            ),
          );
      } catch {
        // Correção oportunista de placeholder não deve impedir a resposta ao cliente.
      }
    }

    const historySummary = summarizeCustomerVisitHistory(
      historyRows,
      params.timezone,
    );

    const todayLocalDate = getLocalDateTimeParts(
      params.now,
      params.timezone,
    ).dateString;
    const todayAppointments = upcomingResult.appointments.filter(
      (appt) => appt.localDate === todayLocalDate,
    );

    const tagSet = new Set<string>();
    let isBlocked = false;
    let birthDate: string | null = null;
    for (const row of clientRows) {
      if (!birthDate && row.birthDate) {
        birthDate = row.birthDate;
      }
      for (const tag of row.tags ?? []) {
        const cleaned = tag.trim();
        const lower = cleaned.toLowerCase();
        if (lower === "blocked") {
          isBlocked = true;
          continue;
        }
        if (cleaned.length > 0 && lower !== "whatsapp") {
          tagSet.add(cleaned);
        }
      }
    }
    const activePackagesOrTags = Array.from(tagSet);

    // Perfil 360º: consulta em paralelo pendências financeiras, fidelidade (pontos + prêmios EARNED) e aniversário.
    const clientIds = clientRows.map((row) => row.id);
    let openDebtCents = 0;
    let pendingBalanceCents = 0;
    let openChargesCount = 0;
    let loyaltyPoints = 0;
    let loyaltyAvailableRewards: Array<{ id: string; rewardName: string; rewardType: string }> = [];
    let pendingPayment: AiBookingCustomerContext["pendingPayment"] = null;

    if (clientIds.length > 0) {
      const [openOrders, pendingCharges, loyaltyBalances, earnedRewards, paymentConfigRow] = await Promise.all([
        db
          .select({
            totalCents: FinanceOrderTable.totalCents,
            paidCents: FinanceOrderTable.paidCents,
          })
          .from(FinanceOrderTable)
          .where(
            and(
              eq(FinanceOrderTable.companyId, params.companyId),
              buildFlexiblePhoneMatch(FinanceOrderTable.clientPhone, params.customerPhone),
              eq(FinanceOrderTable.status, "OPEN"),
            ),
          )
          .limit(20),
        db
          .select({
            id: PaymentChargeTable.id,
            referenceType: PaymentChargeTable.referenceType,
            referenceId: PaymentChargeTable.referenceId,
            amountCents: PaymentChargeTable.amountCents,
            pixCopyPaste: PaymentChargeTable.pixCopyPaste,
            expiresAt: PaymentChargeTable.expiresAt,
          })
          .from(PaymentChargeTable)
          .where(
            and(
              eq(PaymentChargeTable.companyId, params.companyId),
              inArray(PaymentChargeTable.clientId, clientIds),
              eq(PaymentChargeTable.status, "PENDING"),
            ),
          )
          .orderBy(desc(PaymentChargeTable.expiresAt))
          .limit(20),
        db
          .select({
            currentPoints: LoyaltyBalancesTable.currentPoints,
          })
          .from(LoyaltyBalancesTable)
          .where(
            and(
              eq(LoyaltyBalancesTable.companyId, params.companyId),
              inArray(LoyaltyBalancesTable.clientId, clientIds),
            ),
          ),
        db
          .select({
            id: LoyaltyRewardsTable.id,
            rewardName: LoyaltyRewardsTable.rewardName,
            rewardType: LoyaltyRewardsTable.rewardType,
          })
          .from(LoyaltyRewardsTable)
          .where(
            and(
              eq(LoyaltyRewardsTable.companyId, params.companyId),
              inArray(LoyaltyRewardsTable.clientId, clientIds),
              eq(LoyaltyRewardsTable.status, "EARNED"),
            ),
          )
          .limit(10),
        db
          .select({
            environment: CompanyPaymentConfigTable.environment,
            paymentProvider: CompanyPaymentConfigTable.paymentProvider,
          })
          .from(CompanyPaymentConfigTable)
          .where(eq(CompanyPaymentConfigTable.companyId, params.companyId))
          .limit(1)
          .then((rows) => rows[0] ?? null),
      ]);

      const environment: "SANDBOX" | "PRODUCTION" =
        paymentConfigRow?.environment === "SANDBOX" ||
        paymentConfigRow?.paymentProvider === "SANDBOX"
          ? "SANDBOX"
          : "PRODUCTION";

      const activePendingCharges = pendingCharges.filter(
        (c) => !c.expiresAt || c.expiresAt > params.now,
      );

      const latestCharge = activePendingCharges.find(
        (c) =>
          c.referenceType === "APPOINTMENT_DEPOSIT" || c.referenceType === "SUBSCRIPTION",
      );
      if (latestCharge) {
        let checkoutUrl: string | null = null;
        let planId: string | null = null;
        let label: string | null =
          latestCharge.referenceType === "APPOINTMENT_DEPOSIT" ? "Sinal de agendamento" : "Clube VIP";
        if (latestCharge.referenceType === "SUBSCRIPTION") {
          const [subRow] = await db
            .select({
              planId: ClientSubscriptionTable.planId,
              checkoutUrl: ClientSubscriptionTable.checkoutUrl,
              planName: SubscriptionPlanTable.name,
            })
            .from(ClientSubscriptionTable)
            .leftJoin(
              SubscriptionPlanTable,
              and(
                eq(SubscriptionPlanTable.companyId, params.companyId),
                eq(SubscriptionPlanTable.id, ClientSubscriptionTable.planId),
              ),
            )
            .where(eq(ClientSubscriptionTable.id, latestCharge.referenceId))
            .limit(1);
          checkoutUrl = subRow?.checkoutUrl ?? null;
          planId = subRow?.planId ?? null;
          if (subRow?.planName) label = subRow.planName;
        }
        pendingPayment = {
          chargeId: latestCharge.id,
          kind: latestCharge.referenceType === "APPOINTMENT_DEPOSIT" ? "DEPOSIT" : "CLUB",
          amountCents: latestCharge.amountCents,
          status: "PENDING",
          expiresAt: latestCharge.expiresAt ? latestCharge.expiresAt.toISOString() : null,
          pixCopyPaste: latestCharge.pixCopyPaste ?? null,
          checkoutUrl,
          environment,
          referenceId: latestCharge.referenceId,
          planId,
          label,
        };
      }

      const orderBalance = openOrders.reduce(
        (sum, order) => sum + Math.max(0, order.totalCents - order.paidCents),
        0,
      );
      const openOrderChargesBalance = activePendingCharges
        .filter((c) => c.referenceType === "ORDER")
        .reduce((sum, c) => sum + c.amountCents, 0);
      openDebtCents = Math.max(orderBalance, openOrderChargesBalance);
      pendingBalanceCents = openDebtCents;
      openChargesCount =
        openOrders.filter((order) => order.totalCents > order.paidCents).length +
        activePendingCharges.filter((c) => c.referenceType === "ORDER").length;
      loyaltyPoints = loyaltyBalances.reduce((sum, b) => sum + (b.currentPoints ?? 0), 0);
      loyaltyAvailableRewards = earnedRewards.map((r) => ({
        id: r.id,
        rewardName: r.rewardName,
        rewardType: r.rewardType,
      }));
    }

    let birthdayBenefit: AiBookingCustomerContext["birthdayBenefit"] = null;
    if (birthDate) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
      if (match) {
        const bMonth = Number(match[2]);
        const bDay = Number(match[3]);
        const nowLocal = getLocalDateTimeParts(params.now, params.timezone);
        const isBirthdayMonth = bMonth === nowLocal.month;
        const todayUtc = Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day);
        const birthdayThisYearUtc = Date.UTC(nowLocal.year, bMonth - 1, bDay);
        const diffDays = Math.abs(Math.round((birthdayThisYearUtc - todayUtc) / 86_400_000));
        const isBirthdayWeek = diffDays <= 3;
        if (isBirthdayMonth || isBirthdayWeek) {
          birthdayBenefit = { isBirthdayMonth, isBirthdayWeek, birthDate };
        }
      }
    }

    const completedVisits = historyRows
      .filter((row) => row.status === "COMPLETED")
      .map((row) => ({
        startsAt: row.startsAt,
        serviceId: row.serviceId,
        serviceName: row.serviceName,
        collaboratorId: row.collaboratorId,
        collaboratorName: row.collaboratorName,
      }));
    const habit = computeClientHabit({
      completedVisits,
      timezone: params.timezone,
      activeCollaboratorIds: params.activeCollaboratorIds,
      activeServiceIds: params.activeServiceIds,
      now: params.now,
    });
    const lastClubInviteAt =
      clientRows
        .map((row) => row.lastClubInviteAt ?? null)
        .find((value): value is Date => value !== null) ?? null;

    const activeSub = isActiveClubSubscriber(clubSubscription, params.now);
    const renewalAlert = evaluateSubscriptionRenewalAlert(clubSubscription, params.now, 5);
    const remainingUses =
      clubSubscription && clubSubscription.maxMonthlyUses !== null
        ? Math.max(0, clubSubscription.maxMonthlyUses - clubSubscription.usedThisPeriod)
        : null;

    const completedCount = completedVisits.length;
    const activeAppointments = upcomingResult.appointments.filter((appt) => Date.parse(appt.startsAt) >= params.now.getTime());
    const clientSegmentStrict = classifyClientSegment({
      isBlocked,
      hasActiveSubscription: activeSub,
      hasExpiredOrCanceledSubscription: !activeSub && Boolean(latestSubscription.expired),
      completedVisitsCount: completedCount,
    });
    return {
      clientSegment: clientSegmentStrict,
      clientSegmentStrict,
      isNewCustomer: !activeSub && !latestSubscription.expired && completedCount === 0,
      isBlocked,
      openDebtCents,
      pendingBalanceCents,
      openChargesCount,
      pendingPayment,
      loyaltyPoints,
      loyaltyAvailableRewards,
      birthdayBenefit,
      isSubscriber: activeSub,
      subscription:
        activeSub && clubSubscription
          ? {
              subscriptionId: clubSubscription.subscriptionId,
              planId: clubSubscription.planId,
              planName: clubSubscription.planName,
              status: clubSubscription.status,
              includedServiceIds: clubSubscription.includedServiceIds,
              includedServiceNames: clubSubscription.includedServiceIds
                .map((id) => params.servicesById.get(id))
                .filter((name): name is string => Boolean(name)),
              clubPlanServices: (params.catalogServices ?? []).filter((service) =>
                clubSubscription.includedServiceIds.includes(service.id),
              ),
              allowedDaysOfWeek: clubSubscription.allowedDaysOfWeek,
              maxMonthlyUses: clubSubscription.maxMonthlyUses,
              remainingUses,
              currentPeriodEnd: clubSubscription.currentPeriodEnd
                ? clubSubscription.currentPeriodEnd.toISOString()
                : null,
              daysUntilRenewal: renewalAlert.daysUntilRenewal,
              inGracePeriod: renewalAlert.inGracePeriod,
              needsRenewalAlert: renewalAlert.needsRenewalAlert,
              allowMultipleBookingsPerDay: clubSubscription.allowMultipleBookingsPerDay ?? false,
            }
          : null,
      expiredSubscription:
        !activeSub && latestSubscription.expired
          ? {
              subscriptionId: latestSubscription.expired.subscriptionId,
              planId: latestSubscription.expired.planId,
              planName: latestSubscription.expired.planName,
              status: latestSubscription.expired.status,
              expiredAt: latestSubscription.expired.expiredAt
                ? latestSubscription.expired.expiredAt.toISOString()
                : null,
            }
          : null,
      habit,
      lastClubInviteAt: lastClubInviteAt ? lastClubInviteAt.toISOString() : null,
      totalVisits: historySummary.totalVisits,
      registeredName: effectiveName,
      mostFrequentServiceName: habit.preferredServiceName ?? historySummary.mostFrequentServiceName,
      lastCompletedVisit: historySummary.lastCompletedVisit,
      preferredCollaboratorName: habit.preferredCollaboratorName ?? historySummary.preferredCollaboratorName,
      habitualWeekday: historySummary.habitualWeekday,
      activePackagesOrTags,
      todayAppointments,
      upcomingAppointments: activeAppointments,
      recentClosedAppointments,
    };
  }

  // Busca os últimos 3 agendamentos cancelados/expirados nos últimos 7 dias para contextualizar falas como "Eu tinha um".
  async listRecentClosedAppointments(input: {
    companyId: string;
    customerPhone: string;
    now?: Date | undefined;
    timezone?: string | undefined;
  }): Promise<AiBookingClosedAppointment[]> {
    const phone = normalizeCustomerPhone(input.customerPhone);
    if (!phone) return [];

    let timezone = input.timezone;
    if (!timezone) {
      const [companyRow] = await db
        .select({ timezone: CompanyTable.timezone })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, input.companyId))
        .limit(1);
      if (!companyRow) return [];
      timezone = companyRow.timezone;
    }

    const referenceNow = input.now ?? new Date();
    const sevenDaysAgo = new Date(referenceNow.getTime() - 7 * 24 * 60 * 60 * 1000);

    const rows = await db
      .select({
        appointmentId: AppointmentTable.id,
        serviceName: AppointmentTable.serviceNameSnapshot,
        collaboratorName: CollaboratorTable.name,
        startsAt: AppointmentTable.startsAt,
        status: AppointmentTable.status,
        cancellationReason: AppointmentTable.cancellationReason,
        updatedAt: AppointmentTable.updatedAt,
      })
      .from(AppointmentTable)
      .innerJoin(
        CollaboratorTable,
        and(
          eq(AppointmentTable.collaboratorId, CollaboratorTable.id),
          eq(AppointmentTable.companyId, CollaboratorTable.companyId),
        ),
      )
      .where(
        and(
          eq(AppointmentTable.companyId, input.companyId),
          eq(AppointmentTable.status, "CANCELED"),
          gte(AppointmentTable.updatedAt, sevenDaysAgo),
          buildCanonicalBrazilianPhoneSqlMatch(AppointmentTable.clientPhone, phone),
        ),
      )
      .orderBy(desc(AppointmentTable.updatedAt))
      .limit(3);

    return rows.map((row) => {
      const parts = getLocalDateTimeParts(row.startsAt, timezone);
      const hh = String(parts.hour).padStart(2, "0");
      const mm = String(parts.minute).padStart(2, "0");
      return {
        appointmentId: row.appointmentId,
        serviceName: row.serviceName,
        collaboratorName: row.collaboratorName,
        localDate: parts.dateString,
        localTime: `${hh}:${mm}`,
        startsAt: row.startsAt.toISOString(),
        status: row.status,
        cancellationReason: row.cancellationReason ?? null,
        updatedAt:
          row.updatedAt instanceof Date
            ? row.updatedAt.toISOString()
            : row.startsAt.toISOString(),
      };
    });
  }

  // Busca agendamentos futuros ativos (PENDING/PENDING_PAYMENT/CONFIRMED) do cliente na empresa,
  // usando matching brasileiro flexível (DDD + últimos 8 dígitos, tolerando +55 e 9º dígito).
  async listCustomerUpcomingAppointments(input: {
    companyId: string;
    customerPhone: string;
    now?: Date | undefined;
    timezone?: string | undefined;
  }): Promise<{
    appointments: AiBookingCustomerAppointment[];
    recentClosedAppointments: AiBookingClosedAppointment[];
  }> {
    const phone = normalizeCustomerPhone(input.customerPhone);
    if (!phone) {
      return { appointments: [], recentClosedAppointments: [] };
    }

    let timezone = input.timezone;
    if (!timezone) {
      const [companyRow] = await db
        .select({ timezone: CompanyTable.timezone })
        .from(CompanyTable)
        .where(eq(CompanyTable.id, input.companyId))
        .limit(1);
      if (!companyRow) {
        return { appointments: [], recentClosedAppointments: [] };
      }
      timezone = companyRow.timezone;
    }

    const referenceNow = input.now ?? new Date();
    const [rows, settingsPrefRow, recentClosedAppointments] = await Promise.all([
      db
        .select({
          appointmentId: AppointmentTable.id,
          serviceName: AppointmentTable.serviceNameSnapshot,
          collaboratorName: CollaboratorTable.name,
          startsAt: AppointmentTable.startsAt,
          status: AppointmentTable.status,
          depositPaidCents: AppointmentTable.depositPaidCents,
          usesClubBenefit: AppointmentTable.usesClubBenefit,
          reminder2hSentAt: AppointmentTable.reminder2hSentAt,
          reminder24hSentAt: AppointmentTable.reminder24hSentAt,
        })
        .from(AppointmentTable)
        .innerJoin(
          CollaboratorTable,
          and(
            eq(AppointmentTable.collaboratorId, CollaboratorTable.id),
            eq(AppointmentTable.companyId, CollaboratorTable.companyId),
          ),
        )
        .where(
          and(
            eq(AppointmentTable.companyId, input.companyId),
            inArray(AppointmentTable.status, ["PENDING", "PENDING_PAYMENT", "CONFIRMED"]),
            gte(AppointmentTable.startsAt, referenceNow),
            buildCanonicalBrazilianPhoneSqlMatch(AppointmentTable.clientPhone, phone),
          ),
        )
        .orderBy(asc(AppointmentTable.startsAt)),
      db
        .select({ preferences: CompanySettingsTable.preferences })
        .from(CompanySettingsTable)
        .where(eq(CompanySettingsTable.companyId, input.companyId))
        .limit(1)
        .then((res) => res[0] ?? null),
      this.listRecentClosedAppointments({
        companyId: input.companyId,
        customerPhone: input.customerPhone,
        timezone,
        now: referenceNow,
      }),
    ]);

    const autoRefundHours = settingsPrefRow?.preferences?.onlinePayment?.autoRefundHours ?? 24;
    const apptIds = rows.map((r) => r.appointmentId);
    const confirmedDeposits = apptIds.length > 0
      ? await db
          .select({
            referenceId: PaymentChargeTable.referenceId,
            amountCents: PaymentChargeTable.amountCents,
          })
          .from(PaymentChargeTable)
          .where(
            and(
              eq(PaymentChargeTable.companyId, input.companyId),
              eq(PaymentChargeTable.referenceType, "APPOINTMENT_DEPOSIT"),
              inArray(PaymentChargeTable.referenceId, apptIds),
              eq(PaymentChargeTable.status, "CONFIRMED"),
            ),
          )
      : [];
    const depositByAppointmentId = new Map<string, number>();
    for (const dep of confirmedDeposits) {
      depositByAppointmentId.set(
        dep.referenceId,
        Math.max(depositByAppointmentId.get(dep.referenceId) ?? 0, dep.amountCents),
      );
    }

    return {
      appointments: rows.map((row) => {
        const parts = getLocalDateTimeParts(row.startsAt, timezone);
        const hh = String(parts.hour).padStart(2, "0");
        const mm = String(parts.minute).padStart(2, "0");
        const depositPaidCents = Math.max(
          row.depositPaidCents ?? 0,
          depositByAppointmentId.get(row.appointmentId) ?? 0,
        );
        const depositRefundEligible =
          depositPaidCents > 0
            ? evaluateDepositCancellationOutcome({
                targetStatus: "CANCELED",
                startsAt: row.startsAt,
                now: referenceNow,
                autoRefundHours,
                chargeStatus: "CONFIRMED",
              }).outcome === "REFUND"
            : null;
        return {
          appointmentId: row.appointmentId,
          serviceName: row.serviceName,
          collaboratorName: row.collaboratorName,
          localDate: parts.dateString,
          localTime: `${hh}:${mm}`,
          startsAt: row.startsAt.toISOString(),
          status: row.status,
          depositPaidCents,
          usesClubBenefit: row.usesClubBenefit,
          depositRefundEligible,
          reminderSentAt:
            (row.reminder2hSentAt ?? row.reminder24hSentAt)?.toISOString() ?? null,
        };
      }),
      recentClosedAppointments,
    };
  }

  async buildContextAndTools({
    companyId,
    aiSystemPrompt,
    clientName,
    clientPhone,
  }: Parameters<AiBookingContextProviderPort["buildContextAndTools"]>[0]): Promise<{
    company: AiBookingCompanyContext;
    tools: AiBookingToolExecutor;
  } | null> {
    const [companyRow] = await db
      .select({
        id: CompanyTable.id,
        companyName: CompanyTable.companyName,
        slug: CompanyTable.slug,
        timezone: CompanyTable.timezone,
        currency: CompanyTable.currency,
        isActive: CompanyTable.isActive,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, companyId))
      .limit(1);

    if (!companyRow || !companyRow.isActive) {
      return null;
    }

    const frontendBase = (
      process.env.FRONTEND_URL?.trim() || "http://localhost:3000"
    ).replace(/\/+$/, "");
    const publicPortalUrl = companyRow.slug
      ? `${frontendBase}/${companyRow.slug}`
      : `${frontendBase}/book/${companyRow.id}`;

    const now = new Date();
    const product = InventoryItemTable;
    const [catalog, operationalRules, depositPolicy, settingsPrefRow, products] = await Promise.all([
      this.loadCatalog(companyId),
      this.loadOperationalRules(companyId),
      loadTenantDepositPolicy(companyId),
      db
        .select({ preferences: CompanySettingsTable.preferences })
        .from(CompanySettingsTable)
        .where(eq(CompanySettingsTable.companyId, companyId))
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db.select({
        name: product.name,
        description: product.description,
        salePriceCents: product.salePriceCents,
        available: sql<boolean>`${product.currentStock} > 0`,
      }).from(product)
        .where(and(eq(product.companyId, companyId), eq(product.isActive, true), eq(product.category, "RESALE_PRODUCT")))
        .orderBy(asc(product.name)),
    ]);
    const configuredLeadTime = settingsPrefRow?.preferences?.leadTime;
    const leadTimeMinutes =
      typeof configuredLeadTime === "number" && configuredLeadTime > 0
        ? configuredLeadTime
        : DEFAULT_AI_LEAD_TIME_MINUTES;

    const servicesById = new Map(catalog.services.map((s) => [s.id, s.name]));
    const activeCollaboratorIds = new Set(catalog.collaborators.map((c) => c.id));
    const activeServiceIds = new Set(catalog.services.map((s) => s.id));
    const customerContext = await this.loadCustomerContext({
      companyId,
      pushName: clientName,
      customerPhone: clientPhone,
      timezone: companyRow.timezone,
      now,
      servicesById,
      catalogServices: catalog.services,
      activeCollaboratorIds,
      activeServiceIds,
    });

    const ensureClientRecord = async (fallbackName: string) => {
      const [existing] = await db
        .select({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, companyId),
            buildFlexiblePhoneMatch(ClientTable.phone, clientPhone),
          ),
        )
        .limit(1);
      if (existing) return existing;

      const normalizedPhone = Phone.create(clientPhone).value;
      const [inserted] = await db
        .insert(ClientTable)
        .values({
          companyId,
          name: fallbackName,
          phone: normalizedPhone,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing({ target: [ClientTable.companyId, ClientTable.phone] })
        .returning({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone });
      if (inserted) return inserted;

      const [concurrent] = await db
        .select({ id: ClientTable.id, name: ClientTable.name, phone: ClientTable.phone })
        .from(ClientTable)
        .where(
          and(
            eq(ClientTable.companyId, companyId),
            buildFlexiblePhoneMatch(ClientTable.phone, clientPhone),
          ),
        )
        .limit(1);
      if (!concurrent) {
        throw new Error("Não foi possível identificar ou cadastrar o cliente.");
      }
      return concurrent;
    };

    const requireCustomerAppointment = async (appointmentId: string) => {
      const appointment = await this.appointmentsRepository.findById(companyId, appointmentId);
      if (
        !appointment ||
        !phonesMatchBrazilianFlexible(appointment.clientPhone, clientPhone)
      ) {
        throw new Error("Agendamento não encontrado para este número de WhatsApp.");
      }
    };

    const aiActor: ActorContext = {
      userId: companyId,
      companyId,
      role: "OWNER",
    };

    const formatLocalSlot = (isoOrDate: string | Date) => {
      const dateObj = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
      const parts = getLocalDateTimeParts(dateObj, companyRow.timezone);
      const hh = String(parts.hour).padStart(2, "0");
      const mm = String(parts.minute).padStart(2, "0");
      return {
        localDate: parts.dateString,
        localTime: `${hh}:${mm}`,
      };
    };

    // Interpreta startsAt com segurança: se vier sem Z/offset (horário local ingênuo),
    // converte usando o fuso horário real da empresa em vez do fuso do servidor Node.
    const parseStartsAtInCompanyTimezone = (rawStartsAt: string): Date => {
      const trimmed = rawStartsAt.trim();
      const naiveMatch =
        /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
      if (naiveMatch) {
        return localDateTimeToUtc(
          Number(naiveMatch[1]),
          Number(naiveMatch[2]),
          Number(naiveMatch[3]),
          Number(naiveMatch[4]),
          Number(naiveMatch[5]),
          companyRow.timezone,
        );
      }
      const parsed = new Date(trimmed);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error(`Data/hora inválida em startsAt: "${rawStartsAt}".`);
      }
      return parsed;
    };

    // Resolve o nome real do cliente estritamente na ordem: clients -> pushName -> null.
    const resolvedCustomerName = resolveCustomerDisplayName({
      clientName: customerContext.registeredName,
      pushName: clientName,
    });
    const normalizedCustomerContext: AiBookingCustomerContext = {
      ...customerContext,
      registeredName: resolvedCustomerName,
    };

    const tools: AiBookingToolExecutor = {
      listServicesAndProfessionals: async () => this.loadCatalog(companyId),

      listSubscriptionPlans: async () => {
        const freshCatalog = await this.loadCatalog(companyId);
        return freshCatalog.subscriptionPlans;
      },

      computeProactiveSlots: async ({
        serviceId,
        explicitDate,
        explicitPeriod,
        explicitTimeMinutes,
        collaboratorId,
        now: overrideNow,
      }) => {
        const refNow = overrideNow ?? new Date();
        const vipCoveredServices =
          customerContext.isSubscriber && customerContext.subscription
            ? (customerContext.subscription.clubPlanServices?.length
                ? customerContext.subscription.clubPlanServices
                : catalog.services.filter((s) =>
                    customerContext.subscription!.includedServiceIds.includes(s.id),
                  ))
            : [];
        const preferredHabitService = customerContext.habit?.preferredServiceId
          ? catalog.services.find((s) => s.id === customerContext.habit?.preferredServiceId)
          : undefined;
        const vipPreferredService =
          vipCoveredServices.length > 0
            ? (preferredHabitService &&
              vipCoveredServices.some((s) => s.id === preferredHabitService.id)
                ? preferredHabitService
                : vipCoveredServices.find(
                    (s) => s.category === "Combos" || s.name.includes("+") || /\bcombo\b/i.test(s.name),
                  ) ?? vipCoveredServices[0])
            : undefined;
        const chosenService =
          (serviceId ? catalog.services.find((s) => s.id === serviceId) : undefined) ??
          vipPreferredService ??
          preferredHabitService ??
          catalog.services.find((s) => !isSubscriptionPlanService(s)) ??
          catalog.services[0];

        if (!chosenService) {
          return {
            scenario: "NO_SLOTS_14_DAYS",
            targetDate: null,
            slots: [],
          };
        }

        const isCoveredByClub = Boolean(
          customerContext.isSubscriber &&
            customerContext.subscription?.includedServiceIds.includes(chosenService.id),
        );
        const depositEval = evaluateDepositPolicy({
          policy: depositPolicy,
          isActiveSubscriber: Boolean(customerContext.isSubscriber),
          servicePriceInCents: chosenService.priceInCents,
        });
        const segment = customerContext.clientSegmentStrict ?? "NEW_CLIENT";
        const requiresDeposit = shouldRequireDepositForSegment({
          segment,
          tenantDepositEnabled: depositEval.requiresDeposit,
          depositAmountCents: depositEval.depositAmountCents,
          hasActivePaymentProvider: depositPolicy.hasActivePaymentProvider,
        });
        const depositCents = requiresDeposit ? depositEval.depositAmountCents : 0;

        const todayLocal = getLocalDateTimeParts(refNow, companyRow.timezone).dateString;
        const [y, m, d] = todayLocal.split("-").map(Number);
        const candidatesByDate = new Map<string, AvailabilitySlotCandidate[]>();

        const fetchDateSlots = async (dateStr: string) => {
          if (candidatesByDate.has(dateStr)) return;
          const avail = await this.getAvailabilityUseCase
            .execute({
              companyId,
              serviceId: chosenService.id,
              date: dateStr,
              timezone: companyRow.timezone,
              actorSource: "WHATSAPP_AI",
              now: refNow,
            })
            .catch(() => null);

          const list: AvailabilitySlotCandidate[] = (avail?.slots ?? []).map((s) => {
            const startsAt = new Date(s.startsAt);
            const endsAt = new Date(s.endsAt);
            const local = getLocalDateTimeParts(startsAt, companyRow.timezone);
            const hh = String(local.hour).padStart(2, "0");
            const mm = String(local.minute).padStart(2, "0");
            return {
              startsAt,
              endsAt,
              localDate: local.dateString,
              localTime: `${hh}:${mm}`,
              minutesOfDay: local.minutesFromMidnight,
              collaboratorId: s.collaboratorId,
              collaboratorName: s.collaboratorName,
            };
          });
          candidatesByDate.set(dateStr, list);
        };

        if (explicitDate) {
          await fetchDateSlots(explicitDate);
        } else {
          // Hoje-Primeiro: consulta hoje; só avança para amanhã e até 14 dias se estiver 100% lotado.
          for (let offset = 0; offset <= 14; offset++) {
            const probe = new Date(Date.UTC(y!, m! - 1, d! + offset));
            const dateStr = `${probe.getUTCFullYear()}-${String(probe.getUTCMonth() + 1).padStart(2, "0")}-${String(probe.getUTCDate()).padStart(2, "0")}`;
            await fetchDateSlots(dateStr);
            const eligible = (candidatesByDate.get(dateStr) ?? []).filter(
              (s) => s.startsAt.getTime() >= refNow.getTime() + leadTimeMinutes * 60_000,
            );
            if (eligible.length > 0) break;
          }
        }

        const workScheduleRows = await db
          .select({
            collaboratorId: WorkScheduleTable.collaboratorId,
            dayOfWeek: WorkScheduleTable.dayOfWeek,
            isWorkingDay: WorkScheduleTable.isWorkingDay,
          })
          .from(WorkScheduleTable)
          .where(eq(WorkScheduleTable.companyId, companyId));

        const activeWorkingDaysByCollaborator = new Map<string, Set<number>>();
        for (const pro of catalog.collaborators) {
          activeWorkingDaysByCollaborator.set(pro.id, new Set<number>());
        }
        for (const ws of workScheduleRows) {
          if (!ws.isWorkingDay) continue;
          const set = activeWorkingDaysByCollaborator.get(ws.collaboratorId) ?? new Set<number>();
          set.add(ws.dayOfWeek);
          activeWorkingDaysByCollaborator.set(ws.collaboratorId, set);
        }

        return selectProactiveSlots({
          candidatesByDate,
          now: refNow,
          timezone: companyRow.timezone,
          leadTimeMinutes,
          service: {
            id: chosenService.id,
            name: chosenService.name,
            durationMinutes: chosenService.durationMinutes,
            priceCents: chosenService.priceInCents,
          },
          depositCents,
          isCoveredByClub,
          habit: customerContext.habit ?? null,
          activeWorkingDaysByCollaborator,
          explicitRequest:
            explicitDate || explicitPeriod || explicitTimeMinutes != null || collaboratorId
              ? {
                  date: explicitDate ?? null,
                  period: explicitPeriod ?? null,
                  targetMinutesOfDay: explicitTimeMinutes ?? null,
                  collaboratorId: collaboratorId ?? null,
                }
              : null,
        });
      },

      checkAvailability: async ({ serviceId, date, collaboratorId }) => {
        // Trava real antes mesmo de listar horários: clientes bloqueados não consultam vagas via IA.
        if (normalizedCustomerContext.isBlocked) {
          return {
            date,
            timezone: companyRow.timezone,
            serviceDurationMinutes: 0,
            slots: [],
            blocked: true,
            code: "CLIENT_BLOCKED",
            error:
              "😔 Seu cadastro está temporariamente bloqueado para novos agendamentos. Por favor, entre em contato com a nossa recepção para atendimento.",
          };
        }

        const normalizedCollaboratorId = collaboratorId?.trim() || undefined;
        let result = await this.getAvailabilityUseCase.execute({
          companyId,
          serviceId,
          date,
          collaboratorId: normalizedCollaboratorId,
          timezone: companyRow.timezone,
          actorSource: "WHATSAPP_AI",
        });

        // Verifica se o profissional solicitado possui bloqueio ativo na data pedida para informar o motivo ao cliente.
        let blockedCollaborator:
          | {
              collaboratorId: string;
              name: string;
              reason: string | null;
              startsAt: string;
              endsAt: string;
            }
          | undefined;

        if (normalizedCollaboratorId) {
          const [year, month, day] = date.split("-").map(Number);
          if (year && month && day) {
            const dayStartUtc = localDateTimeToUtc(year, month, day, 0, 0, companyRow.timezone);
            const dayEndUtc = new Date(dayStartUtc.getTime() + 24 * 60 * 60 * 1000);
            const [activeBlock] = await db
              .select({
                startsAt: ScheduleBlockTable.startsAt,
                endsAt: ScheduleBlockTable.endsAt,
                reason: ScheduleBlockTable.reason,
              })
              .from(ScheduleBlockTable)
              .where(
                and(
                  eq(ScheduleBlockTable.companyId, companyId),
                  eq(ScheduleBlockTable.collaboratorId, normalizedCollaboratorId),
                  lt(ScheduleBlockTable.startsAt, dayEndUtc),
                  gt(ScheduleBlockTable.endsAt, dayStartUtc),
                ),
              )
              .orderBy(asc(ScheduleBlockTable.startsAt))
              .limit(1);

            if (activeBlock) {
              const [collabRow] = await db
                .select({ name: CollaboratorTable.name })
                .from(CollaboratorTable)
                .where(
                  and(
                    eq(CollaboratorTable.companyId, companyId),
                    eq(CollaboratorTable.id, normalizedCollaboratorId),
                  ),
                )
                .limit(1);

              blockedCollaborator = {
                collaboratorId: normalizedCollaboratorId,
                name: collabRow?.name ?? "Profissional",
                reason: activeBlock.reason?.trim() || null,
                startsAt: activeBlock.startsAt.toISOString(),
                endsAt: activeBlock.endsAt.toISOString(),
              };
            } else if (result.slots.length === 0) {
              const targetDayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
              const [daySchedule, collabRow] = await Promise.all([
                db
                  .select({ isWorkingDay: WorkScheduleTable.isWorkingDay })
                  .from(WorkScheduleTable)
                  .where(
                    and(
                      eq(WorkScheduleTable.companyId, companyId),
                      eq(WorkScheduleTable.collaboratorId, normalizedCollaboratorId),
                      eq(WorkScheduleTable.dayOfWeek, targetDayOfWeek),
                    ),
                  )
                  .limit(1)
                  .then((rows) => rows[0] ?? null),
                db
                  .select({ name: CollaboratorTable.name })
                  .from(CollaboratorTable)
                  .where(
                    and(
                      eq(CollaboratorTable.companyId, companyId),
                      eq(CollaboratorTable.id, normalizedCollaboratorId),
                    ),
                  )
                  .limit(1)
                  .then((rows) => rows[0] ?? null),
              ]);
              if (!daySchedule || !daySchedule.isWorkingDay) {
                blockedCollaborator = {
                  collaboratorId: normalizedCollaboratorId,
                  name: collabRow?.name ?? "Profissional",
                  reason: "Profissional sem jornada de trabalho (folga) neste dia da semana.",
                  startsAt: dayStartUtc.toISOString(),
                  endsAt: dayEndUtc.toISOString(),
                };
              }
            }
          }
        }

        let fallbackAllProfessionals = false;
        // Se o profissional específico não tiver vaga no dia (incluindo por bloqueio), consulta automaticamente toda a equipe.
        if (result.slots.length === 0 && normalizedCollaboratorId) {
          const allProsResult = await this.getAvailabilityUseCase.execute({
            companyId,
            serviceId,
            date,
            timezone: companyRow.timezone,
            actorSource: "WHATSAPP_AI",
          });
          if (allProsResult.slots.length > 0) {
            result = allProsResult;
            fallbackAllProfessionals = true;
          }
        }

        // Se ainda não houver vaga na data pedida, busca automaticamente até 3 próximos dias livres
        // para que a IA nunca fique em loop repetindo "agenda lotada" sem oferecer alternativas reais.
        const nextAvailableDates: Array<{
          date: string;
          slots: Array<
            typeof result.slots[number] & { localDate: string; localTime: string }
          >;
        }> = [];
        if (result.slots.length === 0) {
          const baseDate = new Date(`${date}T12:00:00Z`);
          if (!Number.isNaN(baseDate.getTime())) {
            for (let offset = 1; offset <= 5 && nextAvailableDates.length < 3; offset++) {
              const candidate = new Date(baseDate.getTime() + offset * 86_400_000);
              const candidateIso = candidate.toISOString().slice(0, 10);
              const nextRes = await this.getAvailabilityUseCase
                .execute({
                  companyId,
                  serviceId,
                  date: candidateIso,
                  timezone: companyRow.timezone,
                  actorSource: "WHATSAPP_AI",
                })
                .catch(() => null);
              if (nextRes && nextRes.slots.length > 0) {
                nextAvailableDates.push({
                  date: nextRes.date,
                  slots: nextRes.slots.slice(0, 6).map((slot) => ({
                    ...slot,
                    ...formatLocalSlot(slot.startsAt),
                  })),
                });
              }
            }
          }
        }

        return {
          date: result.date,
          timezone: result.timezone,
          serviceDurationMinutes: result.serviceDurationMinutes,
          ...(blockedCollaborator ? { blockedCollaborator } : {}),
          ...(fallbackAllProfessionals ? { fallbackAllProfessionals: true } : {}),
          ...(nextAvailableDates.length > 0 ? { nextAvailableDates } : {}),
          slots: result.slots.map((slot) => ({
            ...slot,
            ...formatLocalSlot(slot.startsAt),
          })),
        };
      },

      // Sempre vincula a busca ao telefone autenticado da conversa atual para evitar acesso a dados de terceiros.
      listCustomerUpcomingAppointments: async () =>
        this.listCustomerUpcomingAppointments({
          companyId,
          customerPhone: clientPhone,
          timezone: companyRow.timezone,
        }),

      createAppointment: async ({
        serviceId,
        collaboratorId,
        startsAt,
        localDate,
        localTime,
        clientName,
        dependentName,
        notes,
        isGuest,
        payFullPrice,
        document,
        confirmReplace,
      }) => {
        // Guarda de perfil 360º: impede agendamento automático para clientes bloqueados.
        if (normalizedCustomerContext.isBlocked) {
          return {
            success: false,
            code: "CLIENT_BLOCKED",
            error:
              "😔 Seu cadastro está temporariamente bloqueado para novos agendamentos. Por favor, entre em contato com a nossa recepção para atendimento.",
            availableSlots: [],
          };
        }

        // Validação algorítmica de CPF antes de tocar a agenda ou o gateway de pagamento.
        if (document !== undefined && document.trim().length > 0 && !isValidCpf(document)) {
          return {
            success: false,
            code: "INVALID_CPF",
            error:
              "O CPF informado não é válido. Peça ao cliente para conferir e enviar novamente os 11 dígitos do CPF.",
            availableSlots: [],
          };
        }

        const normalizedCollaboratorId = collaboratorId.trim();
        const parsedStartsAt = parseStartsAtInCompanyTimezone(startsAt);
        const actualLocal = formatLocalSlot(parsedStartsAt);

        // Trava de segurança contra desfase de fuso: impede salvar horário UTC que não corresponde
        // à data/hora local informada pelo cliente (ex.: confundir 14:00Z com 14:00 local).
        const normalizedExpectedDate = localDate?.trim();
        const normalizedExpectedTime = localTime?.trim().slice(0, 5);
        if (
          (normalizedExpectedDate && normalizedExpectedDate !== actualLocal.localDate) ||
          (normalizedExpectedTime && normalizedExpectedTime !== actualLocal.localTime)
        ) {
          throw new Error(
            `Divergência de fuso horário: startsAt "${startsAt}" corresponde a ${actualLocal.localDate} às ${actualLocal.localTime} (${companyRow.timezone}), mas o horário solicitado foi ${normalizedExpectedDate ?? actualLocal.localDate} às ${normalizedExpectedTime ?? actualLocal.localTime}. Consulte consultar_horarios_livres e use o startsAt exato do slot correspondente.`,
          );
        }

        // Se o profissional escolhido tiver bloqueio ativo cobrindo o horário pedido, informa o motivo
        // e já retorna horários livres de outros profissionais da equipe.
        const [activeCollaboratorBlock] = await db
          .select({
            reason: ScheduleBlockTable.reason,
          })
          .from(ScheduleBlockTable)
          .where(
            and(
              eq(ScheduleBlockTable.companyId, companyId),
              eq(ScheduleBlockTable.collaboratorId, normalizedCollaboratorId),
              lt(ScheduleBlockTable.startsAt, new Date(parsedStartsAt.getTime() + 60_000)),
              gt(ScheduleBlockTable.endsAt, parsedStartsAt),
            ),
          )
          .limit(1);

        if (activeCollaboratorBlock) {
          const [collabRow, altAvailability] = await Promise.all([
            db
              .select({ name: CollaboratorTable.name })
              .from(CollaboratorTable)
              .where(
                and(
                  eq(CollaboratorTable.companyId, companyId),
                  eq(CollaboratorTable.id, normalizedCollaboratorId),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null),
            this.getAvailabilityUseCase
              .execute({
                companyId,
                serviceId,
                date: actualLocal.localDate,
                timezone: companyRow.timezone,
                actorSource: "WHATSAPP_AI",
              })
              .catch(() => ({ slots: [] })),
          ]);
          const proName = collabRow?.name ?? "o profissional selecionado";
          const blockReason = activeCollaboratorBlock.reason?.trim();
          const reasonSuffix = blockReason ? ` (motivo: ${blockReason})` : "";
          return {
            success: false,
            code: "COLLABORATOR_BLOCKED",
            error: `O profissional ${proName} está indisponível nesta data/horário${reasonSuffix}. Ofereça os outros profissionais disponíveis abaixo.`,
            availableSlots: altAvailability.slots.map((slot) => ({
              ...slot,
              ...formatLocalSlot(slot.startsAt),
            })),
          };
        }

        // O caso de uso valida o expediente e o repositório verifica o slot dentro da transação.
        const loadAvailableSlots = async () => {
          const availability = await this.getAvailabilityUseCase.execute({
            companyId,
            serviceId,
            date: actualLocal.localDate,
            collaboratorId: normalizedCollaboratorId,
            timezone: companyRow.timezone,
            actorSource: "WHATSAPP_AI",
          });
          return availability.slots.map((slot) => ({
            ...slot,
            ...formatLocalSlot(slot.startsAt),
          }));
        };

        const effectiveClientName =
          sanitizeCustomerName(clientName) ??
          resolvedCustomerName ??
          `Cliente ${clientPhone.replace(/\D/g, "").slice(-4) || "WhatsApp"}`;

        // Guarda anti-duplicidade: se o cliente já possui um agendamento futuro ativo no mesmo horário,
        // evita tentativa de duplicação (ex.: cliente apenas confirmando "Sim, terça às 17").
        if (!isGuest) {
          const existingUpcoming = await this.listCustomerUpcomingAppointments({
            companyId,
            customerPhone: clientPhone,
            timezone: companyRow.timezone,
            now: new Date(),
          });
          const duplicate = existingUpcoming.appointments.find(
            (appt) =>
              appt.localDate === actualLocal.localDate &&
              appt.localTime === actualLocal.localTime,
          );
          if (duplicate) {
            return {
              success: true,
              id: duplicate.appointmentId,
              startsAt: duplicate.startsAt,
              endsAt: new Date(
                Date.parse(duplicate.startsAt) +
                  (catalog.services.find((s) => s.id === serviceId)?.durationMinutes ?? 30) * 60_000,
              ).toISOString(),
              localDate: duplicate.localDate,
              localTime: duplicate.localTime,
              status: duplicate.status,
              serviceName: duplicate.serviceName,
              collaboratorId: normalizedCollaboratorId,
              requiresDeposit: false,
              pauseAiAfterBooking: operationalRules.pauseAiAfterBooking ?? true,
              depositAmountCents: 0,
              payment: null,
            };
          }
        }

        // Consulta a regra única de sinal anti-no-show: assinantes ativos do Clube VIP são sempre isentos.
        const matchedService = catalog.services.find((s) => s.id === serviceId);
        const depositCheck = await evaluateTenantDepositForClient({
          companyId,
          clientPhone,
          servicePriceInCents: matchedService?.priceInCents ?? 0,
        });
        const requiresDeposit =
          depositCheck.evaluation.requiresDeposit && depositCheck.policy.hasActivePaymentProvider;

        try {
          const bookingNow = new Date();
          const created = await this.createAppointmentUseCase.executeInternal({
            actor: aiActor,
            actorSource: "WHATSAPP_AI",
            serviceId,
            collaboratorId: normalizedCollaboratorId,
            startsAt: parsedStartsAt,
            clientName: effectiveClientName,
            clientPhone,
            dependentName,
            isGuest,
            payFullPrice,
            confirmReplace,
            notes: notes?.trim() || "Agendado via WhatsApp IA",
            initialStatus: requiresDeposit ? "PENDING_PAYMENT" : "PENDING",
            holdExpiresAt: requiresDeposit ? new Date(bookingNow.getTime() + 15 * 60_000) : null,
            now: bookingNow,
          });

          const replacedAppointment = created.replacedAppointment
            ? {
                ...created.replacedAppointment,
                ...formatLocalSlot(created.replacedAppointment.startsAt),
              }
            : null;

          if (!requiresDeposit) {
            return {
              success: true,
              id: created.id,
              startsAt: created.startsAt,
              endsAt: created.endsAt,
              ...formatLocalSlot(created.startsAt),
              servicePriceInCents: created.servicePriceInCentsSnapshot,
              status: created.status,
              serviceName: created.serviceNameSnapshot,
              collaboratorId: created.collaboratorId,
              coveredByClub: created.usesClubBenefit,
              ...(created.coverageStatus ? { coverageStatus: created.coverageStatus } : {}),
              ...(created.coverageNotice ? { coverageNotice: created.coverageNotice } : {}),
              requiresDeposit: false,
              pauseAiAfterBooking: operationalRules.pauseAiAfterBooking ?? true,
              depositAmountCents: 0,
              payment: null,
              replacedAppointment,
            };
          }

          try {
            const clientRecord = await ensureClientRecord(effectiveClientName);
            const charge = await this.paymentsRepository.createPix(companyId, {
              referenceType: "APPOINTMENT_DEPOSIT",
              referenceId: created.id,
              clientId: clientRecord.id,
              amountCents: depositCheck.evaluation.depositAmountCents,
              document,
            });
            return {
              success: true,
              id: created.id,
              startsAt: created.startsAt,
              endsAt: created.endsAt,
              ...formatLocalSlot(created.startsAt),
              servicePriceInCents: created.servicePriceInCentsSnapshot,
              status: created.status,
              serviceName: created.serviceNameSnapshot,
              collaboratorId: created.collaboratorId,
              coveredByClub: false,
              requiresDeposit: true,
              pauseAiAfterBooking: operationalRules.pauseAiAfterBooking ?? true,
              depositAmountCents: charge.amountCents,
              payment: {
                paymentId: charge.id,
                amountCents: charge.amountCents,
                status: charge.status,
                pixCopyPaste: charge.pixCopyPaste ?? null,
                checkoutUrl: null,
                expiresAt: charge.expiresAt ? charge.expiresAt.toISOString() : null,
              },
              replacedAppointment,
            };
          } catch (paymentError) {
            // Libera a pré-reserva PENDING caso a geração do Pix do sinal falhe.
            await this.updateAppointmentStatusUseCase
              .execute({
                actor: aiActor,
                actorSource: "WHATSAPP_AI",
                appointmentId: created.id,
                status: "CANCELED",
                cancellationReason: "Falha ao gerar cobrança Pix do sinal via WhatsApp IA.",
              })
              .catch(() => undefined);

            const errMessage =
              paymentError instanceof Error
                ? paymentError.message
                : "Não foi possível gerar o pagamento do sinal.";
            return {
              success: false,
              code:
                typeof paymentError === "object" &&
                paymentError !== null &&
                "reasonCode" in paymentError &&
                typeof paymentError.reasonCode === "string"
                  ? paymentError.reasonCode
                  : "DEPOSIT_PAYMENT_FAILED",
              error: errMessage,
              availableSlots: [],
            };
          }
        } catch (error) {
          if (error instanceof AppointmentPolicyError) return {
            success: false,
            code: error.reasonCode,
            error: error.message,
            currentAppointment: error.currentAppointment,
            availableSlots: [],
          };
          // Proteção extra para concorrência (race condition entre a consulta prévia e o lock transacional).
          if (error instanceof AppointmentTimeConflictError) {
            const refreshedSlots = await loadAvailableSlots();
            return {
              success: false,
              code: "SLOT_CONFLICT",
              error: "Horário já ocupado na agenda",
              availableSlots: refreshedSlots,
            };
          }
          throw error;
        }
      },

      createClubPayment: async ({ action, planId, paymentMethod, document }) => {
        if (document !== undefined && document.trim().length > 0 && !isValidCpf(document)) {
          return {
            ok: false,
            code: "INVALID_CPF",
            message:
              "O CPF informado não é válido. Peça ao cliente para conferir e enviar novamente os 11 dígitos do CPF.",
          };
        }
        if (!depositPolicy.hasActivePaymentProvider) {
          return {
            ok: false,
            code: "PAYMENT_PROVIDER_UNAVAILABLE",
            message:
              "O pagamento online ainda não está configurado nesta barbearia. Posso te encaminhar para a equipe concluir sua assinatura.",
          };
        }

        const effectiveClientName =
          resolvedCustomerName ??
          `Cliente ${clientPhone.replace(/\D/g, "").slice(-4) || "WhatsApp"}`;
        const clientRecord = await ensureClientRecord(effectiveClientName);

        try {
          let canceledPreviousPix = false;
          if (paymentMethod === "CREDIT_CARD") {
            const canceledCount = await this.paymentsRepository.cancelPendingClubPixCharges(
              companyId,
              clientRecord.id,
            );
            canceledPreviousPix = canceledCount > 0;
          }

          if (action === "RENEW") {
            const currentSub = await findActiveClubSubscriptionByPhone(companyId, clientPhone, new Date());
            const effectivePlanId =
              planId ??
              currentSub?.planId ??
              customerContext.pendingPayment?.planId ??
              customerContext.expiredSubscription?.planId ??
              catalog.subscriptionPlans.plans[0]?.id;
            if (!currentSub || currentSub.subscriptionId.startsWith("legacy:") || currentSub.status === "PAST_DUE") {
              if (!effectivePlanId) {
                return {
                  ok: false,
                  code: "SUBSCRIPTION_NOT_FOUND",
                  message: "Não encontrei uma assinatura digital vinculada para renovação automática.",
                };
              }
              // Para assinaturas antigas/canceladas ou em troca para Cartão, gera assinatura/link no método escolhido.
              const renewedSub =
                currentSub && !currentSub.subscriptionId.startsWith("legacy:") && paymentMethod === "CREDIT_CARD"
                  ? await this.paymentsRepository.generateCardCheckoutForSubscription(
                      companyId,
                      currentSub.subscriptionId,
                      document,
                    )
                  : await this.paymentsRepository.enroll(companyId, {
                      clientId: clientRecord.id,
                      planId: effectivePlanId,
                      paymentMethod,
                      document,
                    });
              if (paymentMethod === "CREDIT_CARD") {
                return {
                  ok: true,
                  subscriptionId: renewedSub.id,
                  canceledPreviousPix,
                  payment: {
                    paymentId: null,
                    amountCents: renewedSub.priceCents,
                    status: renewedSub.status,
                    pixCopyPaste: null,
                    checkoutUrl: renewedSub.checkoutUrl ?? null,
                    expiresAt: null,
                  },
                  message: "Link de renovação da assinatura gerado com sucesso.",
                };
              }
              const charge = await this.paymentsRepository.createPix(companyId, {
                referenceType: "SUBSCRIPTION",
                referenceId: renewedSub.id,
                clientId: clientRecord.id,
                document,
              });
              return {
                ok: true,
                subscriptionId: renewedSub.id,
                payment: {
                  paymentId: charge.id,
                  amountCents: charge.amountCents,
                  status: charge.status,
                  pixCopyPaste: charge.pixCopyPaste ?? null,
                  checkoutUrl: null,
                  expiresAt: charge.expiresAt ? charge.expiresAt.toISOString() : null,
                },
                message: "Cobrança Pix de renovação do Clube VIP gerada com sucesso.",
              };
            }
            if (paymentMethod === "CREDIT_CARD") {
              const cardSub = currentSub.checkoutUrl
                ? null
                : await this.paymentsRepository.generateCardCheckoutForSubscription(
                    companyId,
                    currentSub.subscriptionId,
                    document,
                  );
              return {
                ok: true,
                subscriptionId: currentSub.subscriptionId,
                canceledPreviousPix,
                payment: {
                  paymentId: null,
                  amountCents: cardSub?.priceCents ?? currentSub.priceCents ?? 0,
                  status: cardSub?.status ?? "PENDING",
                  pixCopyPaste: null,
                  checkoutUrl: cardSub?.checkoutUrl ?? currentSub.checkoutUrl ?? null,
                  expiresAt: null,
                },
                message: "Link de renovação da assinatura gerado com sucesso.",
              };
            }
            const charge = await this.paymentsRepository.createPix(companyId, {
              referenceType: "SUBSCRIPTION",
              referenceId: currentSub.subscriptionId,
              clientId: clientRecord.id,
              document,
            });
            return {
              ok: true,
              subscriptionId: currentSub.subscriptionId,
              payment: {
                paymentId: charge.id,
                amountCents: charge.amountCents,
                status: charge.status,
                pixCopyPaste: charge.pixCopyPaste ?? null,
                checkoutUrl: null,
                expiresAt: charge.expiresAt ? charge.expiresAt.toISOString() : null,
              },
              message: "Cobrança Pix de renovação do Clube VIP gerada com sucesso.",
            };
          }

          let resolvedPlanId =
            planId ??
            customerContext.pendingPayment?.planId ??
            customerContext.expiredSubscription?.planId;
          if (!resolvedPlanId) {
            const [pendingSub] = await db
              .select({ planId: ClientSubscriptionTable.planId })
              .from(ClientSubscriptionTable)
              .where(
                and(
                  eq(ClientSubscriptionTable.companyId, companyId),
                  eq(ClientSubscriptionTable.clientId, clientRecord.id),
                ),
              )
              .limit(1);
            resolvedPlanId = pendingSub?.planId ?? catalog.subscriptionPlans.plans[0]?.id;
          }

          if (!resolvedPlanId) {
            return {
              ok: false,
              code: "PLAN_ID_REQUIRED",
              message: "Informe qual plano do Clube VIP deseja assinar.",
            };
          }

          const subscription = await this.paymentsRepository.enroll(companyId, {
            clientId: clientRecord.id,
            planId: resolvedPlanId,
            paymentMethod,
            document,
          });

          if (paymentMethod === "CREDIT_CARD" || subscription.paymentProvider === "MERCADO_PAGO") {
            return {
              ok: true,
              subscriptionId: subscription.id,
              canceledPreviousPix,
              payment: {
                paymentId: null,
                amountCents: subscription.priceCents,
                status: subscription.status,
                pixCopyPaste: null,
                checkoutUrl: subscription.checkoutUrl ?? null,
                expiresAt: null,
              },
              message: "Link de pagamento da assinatura gerado com sucesso.",
            };
          }

          const charge = await this.paymentsRepository.createPix(companyId, {
            referenceType: "SUBSCRIPTION",
            referenceId: subscription.id,
            clientId: clientRecord.id,
            document,
          });

          return {
            ok: true,
            subscriptionId: subscription.id,
            payment: {
              paymentId: charge.id,
              amountCents: charge.amountCents,
              status: charge.status,
              pixCopyPaste: charge.pixCopyPaste ?? null,
              checkoutUrl: null,
              expiresAt: charge.expiresAt ? charge.expiresAt.toISOString() : null,
            },
            message: "Código Pix para ativação do Clube VIP gerado com sucesso.",
          };
        } catch (error) {
          return {
            ok: false,
            code:
              typeof error === "object" &&
              error !== null &&
              "reasonCode" in error &&
              typeof error.reasonCode === "string"
                ? error.reasonCode
                : "CLUB_PAYMENT_FAILED",
            message:
              error instanceof Error
                ? error.message
                : "Não foi possível gerar o pagamento da assinatura agora.",
          };
        }
      },

      checkPaymentStatus: async ({ paymentId }) => {
        const result = await this.paymentsRepository.status(companyId, paymentId);
        if (result.status === "PENDING") {
          try {
            const webhookRepo = new DrizzlePaymentWebhookRepository();
            const target = await webhookRepo.resolveTargetByChargeId({
              companyId,
              chargeId: paymentId,
            });
            if (target && !target.alreadyConfirmed) {
              const gateway = await webhookRepo.resolveGateway(target.companyId, target.provider);
              if (gateway) {
                const liveStatus = await gateway.getChargeStatus(target.externalId);
                if (liveStatus.status === "PAID") {
                  const settleUseCase = new ProcessPaymentWebhookUseCase(
                    webhookRepo,
                    () => flushWhatsAppOutboxNow(20),
                  );
                  await settleUseCase.execute({
                    provider: target.provider,
                    eventId: `active-check:${paymentId}`,
                    externalId: target.externalId,
                    companyId: target.companyId,
                    trustedSimulation: true,
                  });
                  return {
                    paymentId: result.id,
                    status: "CONFIRMED",
                    paidAt: (liveStatus.paidAt ?? new Date()).toISOString(),
                    expiresAt: result.expiresAt ? result.expiresAt.toISOString() : null,
                  };
                }
              }
            }
          } catch {
            // Falha temporária ao consultar gateway mantém o retorno seguro do status local.
          }
        }
        return {
          paymentId: result.id,
          status: result.status,
          paidAt: result.paidAt ? result.paidAt.toISOString() : null,
          expiresAt: result.expiresAt ? result.expiresAt.toISOString() : null,
        };
      },

      rescheduleAppointment: async ({
        appointmentId,
        startsAt,
        collaboratorId,
        payFullPrice,
      }) => {
        if (normalizedCustomerContext.isBlocked) {
          throw new Error(
            "😔 Seu cadastro está temporariamente bloqueado para novos agendamentos ou reagendamentos. Por favor, entre em contato com a nossa recepção para atendimento.",
          );
        }
        await requireCustomerAppointment(appointmentId);
        const updated = await this.rescheduleAppointmentUseCase.execute({
          actor: aiActor,
          actorSource: "WHATSAPP_AI",
          appointmentId,
          startsAt: parseStartsAtInCompanyTimezone(startsAt),
          collaboratorId,
          payFullPrice,
        });

        return {
          id: updated.id,
          servicePriceInCents: updated.servicePriceInCentsSnapshot,
          startsAt: updated.startsAt,
          endsAt: updated.endsAt,
          ...formatLocalSlot(updated.startsAt),
          status: updated.status,
          collaboratorId: updated.collaboratorId,
        };
      },

      confirmAppointment: async ({ appointmentId }) => {
        await requireCustomerAppointment(appointmentId);
        const updated = await this.updateAppointmentStatusUseCase.execute({
          actor: aiActor,
          actorSource: "WHATSAPP_AI",
          appointmentId,
          status: "CONFIRMED",
        });

        return {
          id: updated.id,
          status: updated.status,
          startsAt: updated.startsAt,
          ...formatLocalSlot(updated.startsAt),
          serviceName: updated.serviceNameSnapshot,
        };
      },

      cancelAppointment: async ({ appointmentId, cancellationReason }) => {
        await requireCustomerAppointment(appointmentId);
        const updated = await this.updateAppointmentStatusUseCase.execute({
          actor: aiActor,
          actorSource: "WHATSAPP_AI",
          appointmentId,
          status: "CANCELED",
          cancellationReason:
            cancellationReason?.trim() || "Cancelado pelo cliente via WhatsApp IA",
        });

        return {
          id: updated.id,
          status: updated.status,
          depositResolution: updated.depositResolution ?? null,
        };
      },

      requestHumanHandoff: async ({ reason }) => ({
        handoff: true as const,
        reason: reason?.trim() || "Cliente solicitou atendimento humano.",
      }),
    };

    return {
      company: {
        companyId: companyRow.id,
        companyName: companyRow.companyName,
        timezone: companyRow.timezone,
        leadTimeMinutes,
        publicPortalUrl,
        aiSystemPrompt,
        services: catalog.services,
        collaborators: catalog.collaborators,
        products,
        currency: companyRow.currency,
        subscriptionPlans: catalog.subscriptionPlans,
        operationalRules,
        depositPolicy: {
          enabled: depositPolicy.enabled,
          depositPercentage: depositPolicy.depositPercentage,
          fixedAmountCents: depositPolicy.fixedAmountCents ?? null,
          autoRefundHours: depositPolicy.autoRefundHours,
          hasActivePaymentProvider: depositPolicy.hasActivePaymentProvider,
        },
        customerContext: normalizedCustomerContext,
      },
      tools,
    };
  }
}
