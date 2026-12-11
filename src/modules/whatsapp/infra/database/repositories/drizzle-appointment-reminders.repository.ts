import { and, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { AppointmentTable } from "../../../../appointments/infra/database/schema/appointments-schema.js";
import { CollaboratorTable } from "../../../../Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import { CompanySettingsTable } from "../../../../Company/infra/database/schema/company-settings-schema.js";
import type {
  AppointmentRemindersRepository,
  PendingReminderAppointment,
  ReminderWindowType,
} from "../../../domain/repositories/appointment-reminders.repository.js";

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const POLL_GRACE_MS = 2 * MINUTE_MS;

/**
 * Avalia se o agendamento futuro já entrou na antecedência configurada em Comunicação
 * (1h, 2h, 4h ou 24h), garantindo disparo imediato mesmo para reservas criadas já dentro
 * da janela de antecedência (ex.: criadas 20 ou 60 minutos antes do início).
 */
export function isWithinReminderLeadWindow(params: {
  leadMs: number;
  windowType: ReminderWindowType;
  configuredHours: number | null;
}): boolean {
  if (params.leadMs <= 0) return false;

  if (params.windowType === "24H") {
    if (params.configuredHours === 24) {
      return params.leadMs <= 24 * HOUR_MS + POLL_GRACE_MS;
    }
    if (params.configuredHours === null) {
      return (
        params.leadMs > 22 * HOUR_MS &&
        params.leadMs <= 24 * HOUR_MS + POLL_GRACE_MS
      );
    }
    return false;
  }

  if (params.configuredHours === 24) {
    return false;
  }

  const targetHours = params.configuredHours ?? 2;
  const upperMs = targetHours * HOUR_MS + POLL_GRACE_MS;
  return params.leadMs <= upperMs;
}

export class DrizzleAppointmentRemindersRepository
  implements AppointmentRemindersRepository
{
  public async findPendingReminders(params: {
    tenantId?: string | undefined;
    now: Date;
    windowType: ReminderWindowType;
  }): Promise<PendingReminderAppointment[]> {
    // Busca todos os agendamentos futuros (startsAt > now em UTC) cuja janela máxima de até 24h já abriu
    // e aplica o filtro fino pela antecedência configurada em company_settings.preferences.reminders.
    const maxLeadMs = 24 * HOUR_MS + 5 * MINUTE_MS;

    const windowEnd = new Date(params.now.getTime() + maxLeadMs);

    const conditions = [
      inArray(AppointmentTable.status, ["PENDING", "PENDING_PAYMENT", "CONFIRMED"]),
      gt(AppointmentTable.startsAt, params.now),
      lte(AppointmentTable.startsAt, windowEnd),
      params.windowType === "24H"
        ? isNull(AppointmentTable.reminder24hSentAt)
        : isNull(AppointmentTable.reminder2hSentAt),
      eq(CompanyTable.isActive, true),
    ];

    if (params.tenantId) {
      conditions.push(eq(AppointmentTable.companyId, params.tenantId));
    }

    const rows = await db
      .select({
        appointmentId: AppointmentTable.id,
        companyId: AppointmentTable.companyId,
        companyName: CompanyTable.companyName,
        companySlug: CompanyTable.slug,
        companyTimezone: CompanyTable.timezone,
        clientName: AppointmentTable.clientName,
        clientPhone: AppointmentTable.clientPhone,
        serviceName: AppointmentTable.serviceNameSnapshot,
        collaboratorName: CollaboratorTable.name,
        startsAt: AppointmentTable.startsAt,
        preferences: CompanySettingsTable.preferences,
        appearance: CompanySettingsTable.appearance,
      })
      .from(AppointmentTable)
      .innerJoin(CompanyTable, eq(AppointmentTable.companyId, CompanyTable.id))
      .innerJoin(
        CollaboratorTable,
        and(
          eq(AppointmentTable.collaboratorId, CollaboratorTable.id),
          eq(AppointmentTable.companyId, CollaboratorTable.companyId),
        ),
      )
      .leftJoin(
        CompanySettingsTable,
        eq(CompanySettingsTable.companyId, AppointmentTable.companyId),
      )
      .where(and(...conditions));

    const matched: PendingReminderAppointment[] = [];
    for (const row of rows) {
      const reminderPref = row.preferences?.reminders ?? null;

      // Se a barbearia desativou explicitamente os lembretes nas configurações, não dispara.
      if (reminderPref && !reminderPref.enabled) {
        continue;
      }

      const startsAtDate =
        row.startsAt instanceof Date ? row.startsAt : new Date(row.startsAt);
      const leadMs = startsAtDate.getTime() - params.now.getTime();
      if (
        !isWithinReminderLeadWindow({
          leadMs,
          windowType: params.windowType,
          configuredHours: reminderPref?.hours ?? null,
        })
      ) {
        continue;
      }

      matched.push({
        appointmentId: row.appointmentId,
        companyId: row.companyId,
        companyName: row.companyName,
        companySlug: row.companySlug,
        companyTimezone: row.companyTimezone,
        companyLocale: row.appearance?.locale === "es" ? "es" : "pt-BR",
        clientName: row.clientName,
        clientPhone: row.clientPhone,
        serviceName: row.serviceName,
        collaboratorName: row.collaboratorName,
        startsAt: startsAtDate,
        reminderSettings: reminderPref
          ? {
              enabled: reminderPref.enabled,
              hours: reminderPref.hours,
              template: reminderPref.template,
              servicePhone: reminderPref.servicePhone ?? null,
              message: reminderPref.message,
              externalUrl: reminderPref.externalUrl,
            }
          : null,
      });
    }

    return matched;
  }

  public async markReminderSent(params: {
    companyId: string;
    appointmentId: string;
    windowType: ReminderWindowType;
    sentAt: Date;
  }): Promise<boolean> {
    // Atualização condicional atômica garante idempotência mesmo sob execuções concorrentes do job.
    const [updated] = await db
      .update(AppointmentTable)
      .set(
        params.windowType === "24H"
          ? { reminder24hSentAt: params.sentAt, updatedAt: params.sentAt }
          : { reminder2hSentAt: params.sentAt, updatedAt: params.sentAt },
      )
      .where(
        and(
          eq(AppointmentTable.companyId, params.companyId),
          eq(AppointmentTable.id, params.appointmentId),
          params.windowType === "24H"
            ? isNull(AppointmentTable.reminder24hSentAt)
            : isNull(AppointmentTable.reminder2hSentAt),
        ),
      )
      .returning({ id: AppointmentTable.id });

    return Boolean(updated);
  }
}
