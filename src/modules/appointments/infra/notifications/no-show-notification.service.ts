import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import { CompanySettingsTable } from "../../../Company/infra/database/schema/company-settings-schema.js";
import { PaymentChargeTable } from "../../../payments/infra/database/schema/payments-schema.js";
import {
  formatCurrencyBrl,
  formatLocalDateTimeLabel,
  renderCanonicalTemplate,
  resolveContextualGreeting,
} from "../../../whatsapp/domain/services/canonical-templates.service.js";
import { insertOutboxIdempotent } from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-outbox.repository.js";
import { flushWhatsAppOutboxNow } from "../../../whatsapp/infra/scheduler/whatsapp-outbox-scheduler.js";
import { getLocalDateTimeParts } from "../../domain/services/timezone-utils.js";
import { AppointmentTable } from "../database/schema/appointments-schema.js";

function buildPublicPortalUrl(companyId: string, slug: string | null): string {
  const base = (process.env.FRONTEND_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
  return slug ? `${base}/${slug}` : `${base}/book/${companyId}`;
}

// Chave determinística por agendamento: garante idempotência global entre marcação manual na Agenda
// e automação de expiração de confirmação pendente, evitando envio duplicado de aviso de falta.
export function buildNoShowIdempotencyKey(appointmentId: string): string {
  return `no-show:appointment:${appointmentId}`;
}

export interface NotifyNoShowInput {
  companyId: string;
  appointmentId: string;
  clientName: string;
  clientPhone: string;
  serviceName: string;
  startsAt: Date;
  depositOutcome?: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE" | null | undefined;
  depositAmountCents?: number | undefined;
  now?: Date | undefined;
}

export interface NoShowContextSnapshot {
  companyName: string;
  timezone: string;
  slug: string | null;
  depositEnabled: boolean;
  paidDepositCents: number;
}

export interface NoShowNotificationResult {
  enqueued: boolean;
  templateKey: "NO_SHOW_WITH_DEPOSIT" | "NO_SHOW_WITHOUT_DEPOSIT";
  payloadText: string;
  idempotencyKey: string;
}

export interface NoShowNotificationDeps {
  loadContext?: (companyId: string, appointmentId: string) => Promise<NoShowContextSnapshot>;
  enqueueOutbox?: (input: {
    companyId: string;
    phone: string;
    idempotencyKey: string;
    templateKey: "NO_SHOW_WITH_DEPOSIT" | "NO_SHOW_WITHOUT_DEPOSIT";
    payloadText: string;
    now: Date;
  }) => Promise<{ created: boolean; id: string | null }>;
  flushOutbox?: () => Promise<unknown>;
}

async function defaultLoadContext(
  companyId: string,
  appointmentId: string,
): Promise<NoShowContextSnapshot> {
  const [[company], [settingsRow], [apptRow], depositCharges] = await Promise.all([
    db
      .select({
        companyName: CompanyTable.companyName,
        timezone: CompanyTable.timezone,
        slug: CompanyTable.slug,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, companyId))
      .limit(1),
    db
      .select({ preferences: CompanySettingsTable.preferences })
      .from(CompanySettingsTable)
      .where(eq(CompanySettingsTable.companyId, companyId))
      .limit(1),
    db
      .select({ depositPaidCents: AppointmentTable.depositPaidCents })
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, companyId),
          eq(AppointmentTable.id, appointmentId),
        ),
      )
      .limit(1),
    db
      .select({
        amountCents: PaymentChargeTable.amountCents,
        status: PaymentChargeTable.status,
      })
      .from(PaymentChargeTable)
      .where(
        and(
          eq(PaymentChargeTable.companyId, companyId),
          eq(PaymentChargeTable.referenceType, "APPOINTMENT_DEPOSIT"),
          eq(PaymentChargeTable.referenceId, appointmentId),
          inArray(PaymentChargeTable.status, ["CONFIRMED", "RETAINED"]),
        ),
      ),
  ]);

  const paidCharge = depositCharges.find((row) => row.amountCents > 0);
  const paidDepositCents = Math.max(
    paidCharge?.amountCents ?? 0,
    apptRow?.depositPaidCents ?? 0,
  );

  return {
    companyName: company?.companyName?.trim() || "nossa equipe",
    timezone: company?.timezone || "America/Sao_Paulo",
    slug: company?.slug ?? null,
    depositEnabled: Boolean(settingsRow?.preferences?.onlinePayment?.enabled),
    paidDepositCents,
  };
}

// Serviço dedicado para disparo humanizado e idempotente de mensagem WhatsApp/IA
// quando um agendamento transita para NO_SHOW (manual na Agenda ou automático).
export class NoShowNotificationService {
  private readonly loadContext: (
    companyId: string,
    appointmentId: string,
  ) => Promise<NoShowContextSnapshot>;
  private readonly enqueueOutbox: (input: {
    companyId: string;
    phone: string;
    idempotencyKey: string;
    templateKey: "NO_SHOW_WITH_DEPOSIT" | "NO_SHOW_WITHOUT_DEPOSIT";
    payloadText: string;
    now: Date;
  }) => Promise<{ created: boolean; id: string | null }>;
  private readonly flushOutbox: () => Promise<unknown>;

  constructor(deps: NoShowNotificationDeps = {}) {
    this.loadContext = deps.loadContext ?? defaultLoadContext;
    this.enqueueOutbox =
      deps.enqueueOutbox ?? ((input) => insertOutboxIdempotent(db, input));
    this.flushOutbox = deps.flushOutbox ?? (() => flushWhatsAppOutboxNow(20));
  }

  async notifyNoShow(input: NotifyNoShowInput): Promise<NoShowNotificationResult> {
    const now = input.now ?? new Date();
    const idempotencyKey = buildNoShowIdempotencyKey(input.appointmentId);
    const context = await this.loadContext(input.companyId, input.appointmentId);

    const effectivePaidDepositCents = Math.max(
      context.paidDepositCents,
      input.depositOutcome === "RETAINED" ? (input.depositAmountCents ?? 0) : 0,
    );
    // Regra condicional do sinal: só informa não reembolso quando a empresa utiliza cobrança de sinal
    // E o cliente efetivamente pagou sinal vinculado a este agendamento.
    const hasRetainedPaidDeposit =
      context.depositEnabled &&
      (effectivePaidDepositCents > 0 || input.depositOutcome === "RETAINED");

    const local = getLocalDateTimeParts(input.startsAt, context.timezone);
    const hhmm = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
    const dataHora = formatLocalDateTimeLabel(
      local.dateString,
      hhmm,
      now,
      context.timezone,
    );
    const saudacao = resolveContextualGreeting(now, context.timezone);
    const templateKey = hasRetainedPaidDeposit
      ? "NO_SHOW_WITH_DEPOSIT"
      : "NO_SHOW_WITHOUT_DEPOSIT";

    const payloadText = renderCanonicalTemplate(
      templateKey,
      {
        saudacao,
        nome: input.clientName,
        casa: context.companyName,
        servico: input.serviceName || "Atendimento",
        dataHora,
        valorSinal:
          effectivePaidDepositCents > 0
            ? formatCurrencyBrl(effectivePaidDepositCents)
            : null,
        publicBookingUrl: buildPublicPortalUrl(input.companyId, context.slug),
      },
      { isFirstSessionMessage: true },
    );

    const inserted = await this.enqueueOutbox({
      companyId: input.companyId,
      phone: input.clientPhone,
      idempotencyKey,
      templateKey,
      payloadText,
      now,
    });

    if (inserted.created) {
      await this.flushOutbox().catch(() => undefined);
    }

    return {
      enqueued: inserted.created,
      templateKey,
      payloadText,
      idempotencyKey,
    };
  }
}
