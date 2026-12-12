import type { CreateAppointmentAuditLogInput } from "../../domain/repositories/appointments.repository.js";

export interface UnconfirmedExpirationCandidate {
  id: string;
  companyId: string;
  collaboratorId: string;
  serviceId: string;
  serviceNameSnapshot: string;
  clientName: string;
  clientPhone: string;
  status: "PENDING" | "PENDING_PAYMENT";
  startsAt: Date;
  endsAt: Date;
  createdAt: Date;
  depositPaidCents: number;
  cancelDeadlineMinutes: number;
}

export interface UnconfirmedDepositResolutionResult {
  outcome: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE";
  chargeId: string | null;
  amountCents: number;
  policyNote: string | null;
}

export interface UnconfirmedExpirationRepositoryPort {
  findCandidates(params: {
    companyId?: string | undefined;
    limit: number;
  }): Promise<UnconfirmedExpirationCandidate[]>;
  markAsNoShowAtomically(params: {
    companyId: string;
    appointmentId: string;
    expectedStatus: "PENDING" | "PENDING_PAYMENT";
    now: Date;
  }): Promise<boolean>;
  recordAuditLog(
    companyId: string,
    appointmentId: string,
    audit: CreateAppointmentAuditLogInput,
  ): Promise<unknown>;
}

export interface UnconfirmedDepositRetentionPort {
  resolveForAppointmentStatusChange(input: {
    companyId: string;
    appointmentId: string;
    targetStatus: "CANCELED" | "NO_SHOW";
    startsAt: Date;
    now?: Date | undefined;
  }): Promise<UnconfirmedDepositResolutionResult>;
}

export interface UnconfirmedWaitlistHook {
  notifyNextCompatibleForCanceledAppointment(input: {
    companyId: string;
    collaboratorId: string;
    startsAt: Date;
    now?: Date | undefined;
  }): Promise<unknown>;
}

export interface UnconfirmedLoyaltyReleaseHook {
  releaseReservedRewardsForAppointment(
    companyId: string,
    appointmentId: string,
  ): Promise<number>;
}

export interface UnconfirmedNoShowNotificationHook {
  notifyNoShow(input: {
    companyId: string;
    appointmentId: string;
    clientName: string;
    clientPhone: string;
    serviceName: string;
    startsAt: Date;
    depositOutcome?: "REFUNDED" | "RETAINED" | "CANCELED_PENDING" | "NONE" | null | undefined;
    depositAmountCents?: number | undefined;
    now?: Date | undefined;
  }): Promise<unknown>;
}

export type UnconfirmedExpirationReason = "DEADLINE_EXPIRED" | "START_TIME_PASSED";

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Avalia se um agendamento ainda PENDING / PENDING_PAYMENT expirou sem confirmação:
 * - Se já passou o horário de início (`now >= startsAt`), expira sempre.
 * - Se o agendamento foi criado já dentro da janela de cancelamento (`createdAt >= startsAt - deadline`),
 *   aguarda até `startsAt` para não cancelar automaticamente reservas/encaixes feitos de última hora.
 * - Caso contrário, se `now >= startsAt - deadline` (com deadline > 0), expira por estouro do prazo.
 */
export function shouldExpireUnconfirmedAppointment(
  candidate: Pick<
    UnconfirmedExpirationCandidate,
    "startsAt" | "createdAt" | "cancelDeadlineMinutes"
  >,
  now: Date,
): { expired: boolean; reason: UnconfirmedExpirationReason | null } {
  const nowMs = now.getTime();
  const startsAtMs = candidate.startsAt.getTime();

  if (nowMs >= startsAtMs) {
    return { expired: true, reason: "START_TIME_PASSED" };
  }

  const deadlineMs = Math.max(0, candidate.cancelDeadlineMinutes) * 60_000;
  if (deadlineMs <= 0) {
    return { expired: false, reason: null };
  }

  const deadlineAtMs = startsAtMs - deadlineMs;

  // Proteção para agendamentos/encaixes criados já dentro da janela de cancelamento.
  if (candidate.createdAt.getTime() >= deadlineAtMs) {
    return { expired: false, reason: null };
  }

  if (nowMs >= deadlineAtMs) {
    return { expired: true, reason: "DEADLINE_EXPIRED" };
  }

  return { expired: false, reason: null };
}

function formatDeadlineLabel(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    return `${minutes / 60}h`;
  }
  return `${minutes} min`;
}

function buildAuditReason(
  candidate: UnconfirmedExpirationCandidate,
  expirationReason: UnconfirmedExpirationReason,
  depositResolution: UnconfirmedDepositResolutionResult | null,
): string {
  const base =
    expirationReason === "DEADLINE_EXPIRED"
      ? `Prazo de confirmação de ${formatDeadlineLabel(candidate.cancelDeadlineMinutes)} antes do horário expirou sem confirmação do cliente.`
      : "Horário de início do agendamento passou sem confirmação do cliente.";

  const retainedCents =
    depositResolution?.outcome === "RETAINED"
      ? depositResolution.amountCents
      : candidate.depositPaidCents;

  if (retainedCents > 0 || depositResolution?.outcome === "RETAINED") {
    const formattedAmount = (retainedCents / 100).toFixed(2).replace(".", ",");
    return `${base} Status alterado automaticamente para Não compareceu (NO_SHOW), mantendo o sinal pago de R$ ${formattedAmount} retido sem reembolso.`;
  }

  return `${base} Status alterado automaticamente para Não compareceu (NO_SHOW) sem reembolso de sinal.`;
}

// Job e rotina sob demanda para converter agendamentos PENDING / PENDING_PAYMENT vencidos em NO_SHOW,
// retendo eventual sinal pago sem reembolso, registrando auditoria e acionando a Fila de Espera.
export class ExpireUnconfirmedAppointmentsUseCase {
  constructor(
    private readonly repository: UnconfirmedExpirationRepositoryPort,
    private readonly depositRetentionPort?: UnconfirmedDepositRetentionPort,
    private readonly waitlistHook?: UnconfirmedWaitlistHook,
    private readonly loyaltyReleaseHook?: UnconfirmedLoyaltyReleaseHook,
    private readonly noShowNotificationHook?: UnconfirmedNoShowNotificationHook,
  ) {}

  public async execute(input: {
    companyId?: string | undefined;
    now?: Date | undefined;
    limit?: number | undefined;
  } = {}): Promise<{
    scanned: number;
    expiredCount: number;
    depositsRetainedCount: number;
    waitlistNotifiedCount: number;
  }> {
    const now = input.now ?? new Date();
    const limit = input.limit ?? 100;
    const candidates = await this.repository.findCandidates({
      companyId: input.companyId,
      limit,
    });

    let expiredCount = 0;
    let depositsRetainedCount = 0;
    let waitlistNotifiedCount = 0;

    for (const candidate of candidates) {
      const evaluation = shouldExpireUnconfirmedAppointment(candidate, now);
      if (!evaluation.expired || !evaluation.reason) {
        continue;
      }

      const transitioned = await this.repository.markAsNoShowAtomically({
        companyId: candidate.companyId,
        appointmentId: candidate.id,
        expectedStatus: candidate.status,
        now,
      });

      if (!transitioned) {
        continue;
      }

      expiredCount += 1;

      let depositResolution: UnconfirmedDepositResolutionResult | null = null;
      if (this.depositRetentionPort) {
        try {
          depositResolution =
            await this.depositRetentionPort.resolveForAppointmentStatusChange({
              companyId: candidate.companyId,
              appointmentId: candidate.id,
              targetStatus: "NO_SHOW",
              startsAt: candidate.startsAt,
              now,
            });
          if (
            depositResolution.outcome === "RETAINED" ||
            candidate.depositPaidCents > 0
          ) {
            depositsRetainedCount += 1;
          }
        } catch {
          // Isola falhas na retenção do sinal para não abortar a liberação do horário.
        }
      } else if (candidate.depositPaidCents > 0) {
        depositsRetainedCount += 1;
      }

      if (this.loyaltyReleaseHook) {
        try {
          await this.loyaltyReleaseHook.releaseReservedRewardsForAppointment(
            candidate.companyId,
            candidate.id,
          );
        } catch {
          // Isola falhas na devolução de fidelidade.
        }
      }

      if (this.noShowNotificationHook) {
        try {
          await this.noShowNotificationHook.notifyNoShow({
            companyId: candidate.companyId,
            appointmentId: candidate.id,
            clientName: candidate.clientName,
            clientPhone: candidate.clientPhone,
            serviceName: candidate.serviceNameSnapshot,
            startsAt: candidate.startsAt,
            depositOutcome: depositResolution?.outcome ?? null,
            depositAmountCents:
              depositResolution?.amountCents ?? candidate.depositPaidCents,
            now,
          });
        } catch {
          // Isola falhas na notificação de falta para nunca abortar o processamento em lote.
        }
      }

      let waitlistNotified = false;
      let waitlistEntryId: string | null = null;
      if (
        candidate.startsAt.getTime() > now.getTime() &&
        this.waitlistHook
      ) {
        try {
          const offerResult =
            await this.waitlistHook.notifyNextCompatibleForCanceledAppointment({
              companyId: candidate.companyId,
              collaboratorId: candidate.collaboratorId,
              startsAt: candidate.startsAt,
              now,
            });
          const notifiedEntry =
            offerResult &&
            typeof offerResult === "object" &&
            "notifiedEntry" in offerResult
              ? (offerResult as { notifiedEntry?: { id?: string } | null }).notifiedEntry
              : null;
          if (notifiedEntry && typeof notifiedEntry.id === "string") {
            waitlistNotified = true;
            waitlistEntryId = notifiedEntry.id;
            waitlistNotifiedCount += 1;
          }
        } catch {
          // Isola falhas na fila de espera para não abortar a auditoria do NO_SHOW.
        }
      }

      try {
        await this.repository.recordAuditLog(candidate.companyId, candidate.id, {
          action: "AUTO_NO_SHOW_CONFIRMATION_EXPIRED",
          previousStatus: candidate.status,
          newStatus: "NO_SHOW",
          reason: buildAuditReason(
            candidate,
            evaluation.reason,
            depositResolution,
          ),
          authorizedById: SYSTEM_ACTOR_ID,
          authorizedByName: "Automação do Sistema",
          authorizedByRole: "SYSTEM",
          beforeSnapshot: {
            status: candidate.status,
            startsAt: candidate.startsAt.toISOString(),
            depositPaidCents: candidate.depositPaidCents,
            cancelDeadlineMinutes: candidate.cancelDeadlineMinutes,
          },
          afterSnapshot: {
            status: "NO_SHOW",
            expirationReason: evaluation.reason,
            depositPaidCents: candidate.depositPaidCents,
            depositOutcome:
              depositResolution?.outcome ??
              (candidate.depositPaidCents > 0 ? "RETAINED" : "NONE"),
            waitlistNotified,
            waitlistEntryId,
          },
        });
      } catch {
        // Isola falhas de auditoria para manter o processamento em lote resiliente.
      }
    }

    return {
      scanned: candidates.length,
      expiredCount,
      depositsRetainedCount,
      waitlistNotifiedCount,
    };
  }
}
