import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "../../../shared/database/database.js";
import { normalizePhoneE164 } from "../../../shared/utils/phone-e164.js";
import { AppointmentTable } from "../../appointments/infra/database/schema/appointments-schema.js";
import { AiProactiveInsightsTable } from "../../billing/infra/database/schema/ai-proactive-insights-schema.js";
import { CompanyTable } from "../../Company/infra/database/schema/companies-schema.js";
import { WhatsAppConversationsTable } from "../../whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import { DrizzleScheduledJobsRepository } from "../infra/database/repositories/drizzle-scheduled-jobs.repository.js";
import { ScheduledJobsTable } from "../infra/database/schema/scheduled-jobs-schema.js";

const SURVEY_DELAY_MS = 10 * 60 * 1000; // +10 minutos após conclusão
const SURVEY_COOLDOWN_DAYS = 15;
const WINDOW_START_MINUTES = 8 * 60 + 30; // 08:30
const WINDOW_END_MINUTES = 21 * 60; // 21:00
const NEXT_DAY_DISPATCH_HOUR = 9; // 09:00

function getLocalClockParts(date: Date, timezone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const map = Object.fromEntries(
    formatter.formatToParts(date).map((p) => [p.type, p.value]),
  );
  return {
    year: Number(map["year"]),
    month: Number(map["month"]),
    day: Number(map["day"]),
    hour: Number(map["hour"]),
    minute: Number(map["minute"]),
  };
}

/**
 * Calcula o instante exato de envio da pesquisa pós-atendimento (+10 min):
 * - Dentro de 08h30–21h00 (no fuso da empresa): envia em completedAt + 10 min.
 * - Fora dessa janela: ajusta automaticamente para 09h00 do dia seguinte (ou 09h00 do mesmo dia se antes de 08h30).
 */
export function computeSurveyScheduledFor(
  completedAt: Date,
  timezone: string = "America/Sao_Paulo",
): Date {
  const candidate = new Date(completedAt.getTime() + SURVEY_DELAY_MS);
  const local = getLocalClockParts(candidate, timezone);
  const localMinutes = local.hour * 60 + local.minute;

  if (localMinutes >= WINDOW_START_MINUTES && localMinutes <= WINDOW_END_MINUTES) {
    return candidate;
  }

  // Calcula diferença até 09h00 local (mesmo dia se < 08:30, dia seguinte se > 21:00).
  const targetMinutesOfDay = NEXT_DAY_DISPATCH_HOUR * 60;
  const deltaMinutes =
    localMinutes < WINDOW_START_MINUTES
      ? targetMinutesOfDay - localMinutes
      : 24 * 60 - localMinutes + targetMinutesOfDay;

  return new Date(candidate.getTime() + deltaMinutes * 60 * 1000);
}

export type InterpretedSurveyReply =
  | {
      status: "AMBIGUOUS";
      reply: string;
    }
  | {
      status: "POSITIVE";
      score: 4 | 5;
      sentiment: "POSITIVE";
      reply: string;
    }
  | {
      status: "NEGATIVE";
      score: 1 | 2 | 3;
      sentiment: "NEGATIVE" | "NEUTRAL";
      reply: string;
      apologyDraft: string;
      pauseAiHours: 2;
    };

/**
 * Interpreta a resposta do cliente à pesquisa pós-atendimento (nota 1 a 5 + sentimento).
 */
export function interpretPostVisitSurveyReply(input: {
  text: string;
  clientName: string;
  companyName: string;
  googleReviewUrl?: string | null | undefined;
}): InterpretedSurveyReply {
  const trimmed = input.text.trim();
  const match = trimmed.match(/\b([1-5])\b/);
  const score = match ? Number(match[1]) : null;

  if (!score || score < 1 || score > 5) {
    return {
      status: "AMBIGUOUS",
      reply: `Obrigado pelo retorno, ${input.clientName}! Para eu registrar certinho aqui, qual nota de 1 a 5 você dá para o seu atendimento?`,
    };
  }

  if (score >= 4) {
    const googlePart = input.googleReviewUrl?.trim()
      ? `\n\nSe puder nos ajudar com uma avaliação rápida no Google, vamos ficar muito felizes: ${input.googleReviewUrl.trim()}`
      : "";
    return {
      status: "POSITIVE",
      score: score as 4 | 5,
      sentiment: "POSITIVE",
      reply: `Muito obrigado pela nota ${score}, ${input.clientName}! Ficamos felizes que tenha gostado do atendimento na ${input.companyName}.${googlePart}`,
    };
  }

  return {
    status: "NEGATIVE",
    score: score as 1 | 2 | 3,
    sentiment: score === 3 ? "NEUTRAL" : "NEGATIVE",
    pauseAiHours: 2,
    reply: `Sentimos muito que sua experiência não tenha sido 5 estrelas, ${input.clientName}. Já avisei a gerência da ${input.companyName} para falar pessoalmente com você e resolver isso.`,
    apologyDraft: `Olá ${input.clientName}, aqui é da gerência da ${input.companyName}. Vi sua avaliação (${score}/5) e peço desculpas por não termos superado sua expectativa. Gostaria de entender o que houve para corrigirmos isso para você.`,
  };
}

export class PostVisitSurveyV2Service {
  constructor(
    private readonly scheduledJobsRepository = new DrizzleScheduledJobsRepository(),
  ) {}

  async enqueueForCompletedAppointment(input: {
    companyId: string;
    appointmentId: string;
    clientPhone: string;
    clientName: string;
    serviceName: string;
    collaboratorName?: string | null | undefined;
    completedAt?: Date | undefined;
    appointmentEndsAt?: Date | undefined;
    appointmentStatus?: string | undefined;
  }): Promise<{ scheduled: boolean; reason?: string; scheduledFor?: Date }> {
    const completedAt = input.completedAt ?? new Date();

    // Defesa imediata: nunca enfileira pesquisa se status != COMPLETED ou se o horário do corte (endsAt) ainda não passou.
    if (
      (input.appointmentStatus !== undefined &&
        input.appointmentStatus !== "COMPLETED") ||
      (input.appointmentEndsAt !== undefined &&
        input.appointmentEndsAt.getTime() > completedAt.getTime())
    ) {
      return { scheduled: false, reason: "APPOINTMENT_NOT_ELIGIBLE" };
    }

    const normalizedPhone = normalizePhoneE164(input.clientPhone);
    if (!normalizedPhone) {
      return { scheduled: false, reason: "INVALID_PHONE" };
    }

    // Revalida no banco (timestamptz/UTC) o status real e o horário de término do agendamento antes de enfileirar.
    const [appointment] = await db
      .select({
        status: AppointmentTable.status,
        endsAt: AppointmentTable.endsAt,
      })
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, input.companyId),
          eq(AppointmentTable.id, input.appointmentId),
        ),
      )
      .limit(1);

    if (
      !appointment ||
      appointment.status !== "COMPLETED" ||
      appointment.endsAt.getTime() > completedAt.getTime()
    ) {
      return { scheduled: false, reason: "APPOINTMENT_NOT_ELIGIBLE" };
    }

    const [company] = await db
      .select({
        companyName: CompanyTable.companyName,
        timezone: CompanyTable.timezone,
        enablePostVisitSurvey: CompanyTable.enablePostVisitSurvey,
        googleReviewUrl: CompanyTable.googleReviewUrl,
      })
      .from(CompanyTable)
      .where(eq(CompanyTable.id, input.companyId))
      .limit(1);

    if (!company || !company.enablePostVisitSurvey) {
      return { scheduled: false, reason: "SURVEY_DISABLED" };
    }

    // Regra de frequência: máximo de 1 pesquisa a cada 15 dias por cliente.
    const cooldownSince = new Date(
      completedAt.getTime() - SURVEY_COOLDOWN_DAYS * 24 * 60 * 60 * 1000,
    );

    const [recentJob] = await db
      .select({ id: ScheduledJobsTable.id })
      .from(ScheduledJobsTable)
      .where(
        and(
          eq(ScheduledJobsTable.companyId, input.companyId),
          eq(ScheduledJobsTable.jobType, "POST_VISIT_SURVEY"),
          gte(ScheduledJobsTable.createdAt, cooldownSince),
          sql`${ScheduledJobsTable.payload}->>'normalizedPhone' = ${normalizedPhone}`,
        ),
      )
      .limit(1);

    if (recentJob) {
      return { scheduled: false, reason: "COOLDOWN_15_DAYS" };
    }

    const scheduledFor = computeSurveyScheduledFor(completedAt, company.timezone);

    await this.scheduledJobsRepository.enqueue({
      companyId: input.companyId,
      jobType: "POST_VISIT_SURVEY",
      scheduledFor,
      idempotencyKey: `post_visit_survey:${input.appointmentId}`,
      payload: {
        appointmentId: input.appointmentId,
        normalizedPhone,
        clientName: input.clientName,
        serviceName: input.serviceName,
        collaboratorName: input.collaboratorName ?? "nossa equipe",
        companyName: company.companyName,
        googleReviewUrl: company.googleReviewUrl ?? null,
      },
    });

    return { scheduled: true, scheduledFor };
  }

  async handleNegativeScoreEscalation(input: {
    companyId: string;
    conversationId: string;
    appointmentId: string;
    clientName: string;
    clientPhone: string;
    score: 1 | 2 | 3;
    feedbackText: string;
    apologyDraft: string;
  }): Promise<void> {
    const pauseUntil = new Date(Date.now() + 2 * 60 * 60 * 1000);

    await db
      .update(WhatsAppConversationsTable)
      .set({
        aiPausedUntil: pauseUntil,
        assignedMode: "HUMAN",
        awaitingReviewForAppointmentId: null,
        awaitingReviewExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(WhatsAppConversationsTable.companyId, input.companyId),
          eq(WhatsAppConversationsTable.id, input.conversationId),
        ),
      );

    await db.insert(AiProactiveInsightsTable).values({
      tenantId: input.companyId,
      module: "CLIENTS",
      type: "NEGATIVE_REVIEW_RESCUE",
      title: `Avaliação Negativa (${input.score}/5) — ${input.clientName}`,
      description: `O cliente respondeu nota ${input.score}/5 ("${input.feedbackText.slice(0, 180)}"). A IA foi pausada por 2h para atendimento humano.`,
      impactLabel: "Resgate Prioritário",
      actionPayload: {
        appointmentId: input.appointmentId,
        conversationId: input.conversationId,
        clientName: input.clientName,
        clientPhone: input.clientPhone,
        score: input.score,
        suggestedMessage: input.apologyDraft,
      },
      status: "PENDING",
    });
  }
}
