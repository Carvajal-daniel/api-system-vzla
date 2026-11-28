import { and, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "../../../../shared/database/database.js";
import { AiProactiveInsightsTable } from "../../../billing/infra/database/schema/ai-proactive-insights-schema.js";
import { AppointmentTable } from "../../infra/database/schema/appointments-schema.js";

export interface ForgottenAppointmentCandidate {
  id: string;
  companyId: string;
  clientName: string;
  serviceNameSnapshot: string;
  startsAt: Date;
  endsAt: Date;
}

export interface ForgottenAppointmentsPort {
  findConfirmedPastTwoHours(now: Date): Promise<ForgottenAppointmentCandidate[]>;
  hasPendingAlertForAppointment(
    companyId: string,
    appointmentId: string,
  ): Promise<boolean>;
  createForgottenAlert(candidate: ForgottenAppointmentCandidate): Promise<void>;
}

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const LOOKBACK_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class DrizzleForgottenAppointmentsPort implements ForgottenAppointmentsPort {
  async findConfirmedPastTwoHours(
    now: Date,
  ): Promise<ForgottenAppointmentCandidate[]> {
    const upperBound = new Date(now.getTime() - TWO_HOURS_MS);
    const lowerBound = new Date(now.getTime() - LOOKBACK_DAYS_MS);

    return db
      .select({
        id: AppointmentTable.id,
        companyId: AppointmentTable.companyId,
        clientName: AppointmentTable.clientName,
        serviceNameSnapshot: AppointmentTable.serviceNameSnapshot,
        startsAt: AppointmentTable.startsAt,
        endsAt: AppointmentTable.endsAt,
      })
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.status, "CONFIRMED"),
          lte(AppointmentTable.endsAt, upperBound),
          gte(AppointmentTable.endsAt, lowerBound),
        ),
      );
  }

  async hasPendingAlertForAppointment(
    companyId: string,
    appointmentId: string,
  ): Promise<boolean> {
    const [existing] = await db
      .select({ id: AiProactiveInsightsTable.id })
      .from(AiProactiveInsightsTable)
      .where(
        and(
          eq(AiProactiveInsightsTable.tenantId, companyId),
          eq(AiProactiveInsightsTable.type, "FORGOTTEN_APPOINTMENT"),
          sql`${AiProactiveInsightsTable.actionPayload}->>'appointmentId' = ${appointmentId}`,
        ),
      )
      .limit(1);

    return Boolean(existing);
  }

  async createForgottenAlert(
    candidate: ForgottenAppointmentCandidate,
  ): Promise<void> {
    await db.insert(AiProactiveInsightsTable).values({
      tenantId: candidate.companyId,
      module: "AGENDA",
      type: "FORGOTTEN_APPOINTMENT",
      title: `Atendimento pendente de confirmação: ${candidate.clientName}`,
      description: `O agendamento de ${candidate.serviceNameSnapshot} terminou há mais de 2 horas e continua como Confirmado. Confirme se foi Concluído ou Falta (No-Show).`,
      impactLabel: "Pendência de Agenda",
      actionPayload: {
        appointmentId: candidate.id,
        clientName: candidate.clientName,
        serviceName: candidate.serviceNameSnapshot,
        startsAt: candidate.startsAt.toISOString(),
        endsAt: candidate.endsAt.toISOString(),
        suggestedActions: ["COMPLETED", "NO_SHOW"],
      },
      status: "PENDING",
    });
  }
}

/**
 * Rotina de Agendamentos Esquecidos: sinaliza agendamentos CONFIRMED encerrados há mais de 2h
 * gerando notificação ao dono para confirmar COMPLETED ou NO_SHOW (nunca altera o status sozinha).
 */
export class ScanForgottenAppointmentsUseCase {
  constructor(
    private readonly port: ForgottenAppointmentsPort = new DrizzleForgottenAppointmentsPort(),
  ) {}

  public async execute(now: Date = new Date()): Promise<{
    scanned: number;
    notified: number;
  }> {
    const candidates = await this.port.findConfirmedPastTwoHours(now);
    let notified = 0;

    for (const candidate of candidates) {
      const alreadyNotified = await this.port.hasPendingAlertForAppointment(
        candidate.companyId,
        candidate.id,
      );
      if (alreadyNotified) {
        continue;
      }
      await this.port.createForgottenAlert(candidate);
      notified += 1;
    }

    return {
      scanned: candidates.length,
      notified,
    };
  }
}
