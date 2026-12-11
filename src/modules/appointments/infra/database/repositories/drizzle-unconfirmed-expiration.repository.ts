import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import { CompanySettingsTable } from "../../../../Company/infra/database/schema/company-settings-schema.js";
import type {
  UnconfirmedExpirationCandidate,
  UnconfirmedExpirationRepositoryPort,
} from "../../../application/use-cases/expire-unconfirmed-appointments.use-case.js";
import type { CreateAppointmentAuditLogInput } from "../../../domain/repositories/appointments.repository.js";
import {
  AppointmentAuditLogTable,
  AppointmentTable,
} from "../schema/appointments-schema.js";

export class DrizzleUnconfirmedExpirationRepository
  implements UnconfirmedExpirationRepositoryPort
{
  async findCandidates(params: {
    companyId?: string | undefined;
    limit: number;
  }): Promise<UnconfirmedExpirationCandidate[]> {
    const conditions = [
      inArray(AppointmentTable.status, ["PENDING", "PENDING_PAYMENT"]),
      eq(CompanyTable.isActive, true),
    ];

    if (params.companyId) {
      conditions.push(eq(AppointmentTable.companyId, params.companyId));
    }

    const rows = await db
      .select({
        id: AppointmentTable.id,
        companyId: AppointmentTable.companyId,
        collaboratorId: AppointmentTable.collaboratorId,
        serviceId: AppointmentTable.serviceId,
        serviceNameSnapshot: AppointmentTable.serviceNameSnapshot,
        clientName: AppointmentTable.clientName,
        clientPhone: AppointmentTable.clientPhone,
        status: AppointmentTable.status,
        startsAt: AppointmentTable.startsAt,
        endsAt: AppointmentTable.endsAt,
        createdAt: AppointmentTable.createdAt,
        depositPaidCents: AppointmentTable.depositPaidCents,
        preferences: CompanySettingsTable.preferences,
      })
      .from(AppointmentTable)
      .innerJoin(CompanyTable, eq(AppointmentTable.companyId, CompanyTable.id))
      .leftJoin(
        CompanySettingsTable,
        eq(CompanySettingsTable.companyId, AppointmentTable.companyId),
      )
      .where(and(...conditions))
      .orderBy(asc(AppointmentTable.startsAt))
      .limit(params.limit);

    return rows.map((row) => {
      const rawLead =
        row.preferences?.cancelLeadTime ?? row.preferences?.leadTime ?? 0;
      const cancelDeadlineMinutes =
        typeof rawLead === "number" && Number.isFinite(rawLead)
          ? Math.max(0, Math.round(rawLead))
          : 0;

      return {
        id: row.id,
        companyId: row.companyId,
        collaboratorId: row.collaboratorId,
        serviceId: row.serviceId,
        serviceNameSnapshot: row.serviceNameSnapshot,
        clientName: row.clientName,
        clientPhone: row.clientPhone,
        status: row.status as "PENDING" | "PENDING_PAYMENT",
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        createdAt: row.createdAt,
        depositPaidCents: row.depositPaidCents,
        cancelDeadlineMinutes,
      };
    });
  }

  async markAsNoShowAtomically(params: {
    companyId: string;
    appointmentId: string;
    expectedStatus: "PENDING" | "PENDING_PAYMENT";
    now: Date;
  }): Promise<boolean> {
    // Atualização condicional atômica evita corrida entre o worker periódico e ações manuais/IA.
    const [updated] = await db
      .update(AppointmentTable)
      .set({
        status: "NO_SHOW",
        updatedAt: params.now,
      })
      .where(
        and(
          eq(AppointmentTable.companyId, params.companyId),
          eq(AppointmentTable.id, params.appointmentId),
          eq(AppointmentTable.status, params.expectedStatus),
        ),
      )
      .returning({ id: AppointmentTable.id });

    return Boolean(updated);
  }

  async recordAuditLog(
    companyId: string,
    appointmentId: string,
    audit: CreateAppointmentAuditLogInput,
  ): Promise<void> {
    await db.insert(AppointmentAuditLogTable).values({
      companyId,
      appointmentId,
      action: audit.action,
      previousStatus: audit.previousStatus,
      newStatus: audit.newStatus,
      reason: audit.reason,
      authorizedById: audit.authorizedById,
      authorizedByName: audit.authorizedByName,
      authorizedByRole: audit.authorizedByRole,
      beforeSnapshot: audit.beforeSnapshot ?? null,
      afterSnapshot: audit.afterSnapshot ?? null,
    });
  }
}
