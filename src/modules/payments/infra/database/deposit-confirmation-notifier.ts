import { and, eq } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { getLocalDateTimeParts } from "../../../appointments/domain/services/timezone-utils.js";
import { AppointmentTable } from "../../../appointments/infra/database/schema/appointments-schema.js";
import { CollaboratorTable } from "../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../Company/infra/database/schema/companies-schema.js";
import {
  formatCurrencyBrl,
  formatLocalDateTimeLabel,
  renderCanonicalTemplate,
} from "../../../whatsapp/domain/services/canonical-templates.service.js";
import {
  insertOutboxIdempotent,
  type OutboxDbExecutor,
} from "../../../whatsapp/infra/database/repositories/drizzle-whatsapp-outbox.repository.js";
import { flushWhatsAppOutboxNow } from "../../../whatsapp/infra/scheduler/whatsapp-outbox-scheduler.js";
import { PaymentChargeTable } from "./schema/payments-schema.js";

function buildPublicPortalUrl(companyId: string, slug: string | null): string {
  const base = (process.env.FRONTEND_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
  return slug ? `${base}/${slug}` : `${base}/book/${companyId}`;
}

// Chave determinística por agendamento: garante idempotência global entre webhooks reenviados
// (Asaas, Mercado Pago, Sandbox) e confirmação manual no painel.
export function buildPixPaidIdempotencyKey(appointmentId: string): string {
  return `pix-paid:appointment:${appointmentId}`;
}

export interface EnqueueDepositConfirmedInput {
  companyId: string;
  appointmentId: string;
  clientName: string;
  clientPhone: string;
  serviceName: string;
  servicePriceCents: number;
  collaboratorId: string;
  startsAt: Date;
  depositPaidCents: number;
  paidAt: Date;
}

// Enfileira a mensagem canônica PIX_PAID na whatsapp_outbox dentro da mesma transação SQL,
// contendo serviço, profissional, data e horário. O worker ProcessWhatsAppOutboxUseCase
// envia pelo WhatsApp e persiste no histórico da conversa na Central de Atendimento.
export async function enqueueDepositConfirmedOutbox(
  tx: OutboxDbExecutor,
  input: EnqueueDepositConfirmedInput,
): Promise<{ created: boolean; id: string | null }> {
  const queryTx = tx as typeof db;
  const [[company], [collaborator]] = await Promise.all([
    queryTx
      .select({
        timezone: CompanyTable.timezone,
        slug: CompanyTable.slug,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, input.companyId))
      .limit(1),
    queryTx
      .select({ name: CollaboratorTable.name })
      .from(CollaboratorTable)
      .where(
        and(
          eq(CollaboratorTable.companyId, input.companyId),
          eq(CollaboratorTable.id, input.collaboratorId),
        ),
      )
      .limit(1),
  ]);

  const timezone = company?.timezone || "America/Sao_Paulo";
  const local = getLocalDateTimeParts(input.startsAt, timezone);
  const hhmm = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
  const dataHora = formatLocalDateTimeLabel(
    local.dateString,
    hhmm,
    input.paidAt,
    timezone,
  );
  const remainingCents =
    input.depositPaidCents > 0
      ? Math.max(0, input.servicePriceCents - input.depositPaidCents)
      : 0;

  const payloadText = renderCanonicalTemplate(
    "PIX_PAID",
    {
      nome: input.clientName,
      valorSinal:
        input.depositPaidCents > 0
          ? formatCurrencyBrl(input.depositPaidCents)
          : "sinal",
      servico: input.serviceName || "Atendimento",
      profissional: collaborator?.name ?? "nossa equipe",
      dataHora,
      showRemainingValue: remainingCents > 0,
      valorRestante: remainingCents > 0 ? formatCurrencyBrl(remainingCents) : null,
      publicBookingUrl: buildPublicPortalUrl(input.companyId, company?.slug ?? null),
    },
    { isFirstSessionMessage: false },
  );

  return insertOutboxIdempotent(tx, {
    companyId: input.companyId,
    phone: input.clientPhone,
    idempotencyKey: buildPixPaidIdempotencyKey(input.appointmentId),
    templateKey: "PIX_PAID",
    payloadText,
    now: input.paidAt,
  });
}

// Serviço usado na confirmação manual de um agendamento PENDING_PAYMENT -> CONFIRMED:
// liquida eventual cobrança Pix pendente, enfileira PIX_PAID de forma idempotente e dispara flush imediato.
export class DepositConfirmationNotificationService {
  constructor(
    private readonly flushOutbox: () => Promise<unknown> = () => flushWhatsAppOutboxNow(20),
  ) {}

  async notifyDepositConfirmed(input: {
    companyId: string;
    appointmentId: string;
    clientName: string;
    clientPhone: string;
    serviceName: string;
    servicePriceCents: number;
    collaboratorId: string;
    startsAt: Date;
    paidAt: Date;
  }): Promise<{ enqueued: boolean }> {
    const enqueued = await db.transaction(async (tx) => {
      const [pendingCharge] = await tx
        .select({
          id: PaymentChargeTable.id,
          amountCents: PaymentChargeTable.amountCents,
          status: PaymentChargeTable.status,
        })
        .from(PaymentChargeTable)
        .where(
          and(
            eq(PaymentChargeTable.companyId, input.companyId),
            eq(PaymentChargeTable.referenceType, "APPOINTMENT_DEPOSIT"),
            eq(PaymentChargeTable.referenceId, input.appointmentId),
          ),
        )
        .limit(1);

      let depositPaidCents = pendingCharge?.amountCents ?? 0;

      if (pendingCharge && pendingCharge.status === "PENDING") {
        await tx
          .update(PaymentChargeTable)
          .set({ status: "CONFIRMED", paidAt: input.paidAt })
          .where(eq(PaymentChargeTable.id, pendingCharge.id));
      }

      if (depositPaidCents > 0) {
        await tx
          .update(AppointmentTable)
          .set({
            depositPaidCents,
            holdExpiresAt: null,
            updatedAt: input.paidAt,
          })
          .where(
            and(
              eq(AppointmentTable.companyId, input.companyId),
              eq(AppointmentTable.id, input.appointmentId),
            ),
          );
      } else {
        const [appt] = await tx
          .select({ depositPaidCents: AppointmentTable.depositPaidCents })
          .from(AppointmentTable)
          .where(
            and(
              eq(AppointmentTable.companyId, input.companyId),
              eq(AppointmentTable.id, input.appointmentId),
            ),
          )
          .limit(1);
        depositPaidCents = appt?.depositPaidCents ?? 0;
      }

      const result = await enqueueDepositConfirmedOutbox(tx, {
        ...input,
        depositPaidCents,
      });
      return result.created;
    });

    if (enqueued) {
      await this.flushOutbox().catch(() => undefined);
    }

    return { enqueued };
  }
}
