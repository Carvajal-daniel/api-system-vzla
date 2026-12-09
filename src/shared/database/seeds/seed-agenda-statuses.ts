import "dotenv/config";
import crypto from "node:crypto";
import { and, eq, gte, ilike, inArray, like, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { AppointmentTable } from "../../../modules/appointments/infra/database/schema/appointments-schema.js";
import {
  getLocalDateTimeParts,
  localDateTimeToUtc,
} from "../../../modules/appointments/domain/services/timezone-utils.js";
import { CollaboratorTable } from "../../../modules/Collaborators/infra/database/schema/collaborators-schema.js";
import { CompanyTable } from "../../../modules/Company/infra/database/schema/companies-schema.js";
import { ServiceTable } from "../../../modules/services/infra/database/schema/services-schema.js";

const SEED_MARKER = "[SEED_AGENDA_STATUS:";

async function run() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set.");
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle({ client: pool });

  try {
    // Localiza a empresa ativa "Tapa no Corte" (com fallback para primeira empresa ativa).
    const [matchedCompany] = await db
      .select()
      .from(CompanyTable)
      .where(and(eq(CompanyTable.isActive, true), ilike(CompanyTable.companyName, "%Tapa no Corte%")))
      .limit(1);

    const company =
      matchedCompany ??
      (
        await db
          .select()
          .from(CompanyTable)
          .where(eq(CompanyTable.isActive, true))
          .limit(1)
      )[0];

    if (!company) {
      throw new Error("Nenhuma empresa ativa encontrada no banco.");
    }

    const collaborators = await db
      .select()
      .from(CollaboratorTable)
      .where(and(eq(CollaboratorTable.companyId, company.id), eq(CollaboratorTable.isActive, true)));

    const services = await db
      .select()
      .from(ServiceTable)
      .where(and(eq(ServiceTable.companyId, company.id), eq(ServiceTable.active, true)));

    if (collaborators.length === 0 || services.length === 0) {
      throw new Error(
        `Empresa "${company.companyName}" precisa ter ao menos 1 profissional ativo e 1 serviço ativo.`,
      );
    }

    const timezone = company.timezone || "America/Sao_Paulo";
    const now = new Date();
    const today = getLocalDateTimeParts(now, timezone);

    const dayStart = localDateTimeToUtc(today.year, today.month, today.day, 0, 0, timezone);
    const nextDayDate = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
    const dayEnd = localDateTimeToUtc(
      nextDayDate.getUTCFullYear(),
      nextDayDate.getUTCMonth() + 1,
      nextDayDate.getUTCDate(),
      0,
      0,
      timezone,
    );

    // Idempotência: remove apenas agendamentos criados anteriormente por este seed na data de hoje.
    await db
      .delete(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, company.id),
          gte(AppointmentTable.startsAt, dayStart),
          lt(AppointmentTable.startsAt, dayEnd),
          like(AppointmentTable.notes, `${SEED_MARKER}%`),
        ),
      );

    // Carrega agendamentos ativos já existentes hoje para evitar conflito na constraint GIST.
    const existingActive = await db
      .select({
        collaboratorId: AppointmentTable.collaboratorId,
        startsAt: AppointmentTable.startsAt,
        endsAt: AppointmentTable.endsAt,
      })
      .from(AppointmentTable)
      .where(
        and(
          eq(AppointmentTable.companyId, company.id),
          gte(AppointmentTable.startsAt, dayStart),
          lt(AppointmentTable.startsAt, dayEnd),
          inArray(AppointmentTable.status, ["PENDING", "PENDING_PAYMENT", "CONFIRMED"]),
        ),
      );

    const occupied = [...existingActive];

    function findFreeSlot(collaboratorId: string, preferredHour: number, preferredMinute: number, durationMin: number) {
      let totalMinutes = preferredHour * 60 + preferredMinute;
      for (let attempt = 0; attempt < 24; attempt += 1) {
        const hh = Math.floor(totalMinutes / 60);
        const mm = totalMinutes % 60;
        if (hh >= 23) break;
        const startsAt = localDateTimeToUtc(today.year, today.month, today.day, hh, mm, timezone);
        const endsAt = new Date(startsAt.getTime() + durationMin * 60_000);
        const clashes = occupied.some(
          (row) =>
            row.collaboratorId === collaboratorId &&
            row.startsAt.getTime() < endsAt.getTime() &&
            row.endsAt.getTime() > startsAt.getTime(),
        );
        if (!clashes) {
          occupied.push({ collaboratorId, startsAt, endsAt });
          return { startsAt, endsAt };
        }
        totalMinutes += 30;
      }
      const fallbackStart = localDateTimeToUtc(today.year, today.month, today.day, preferredHour, preferredMinute, timezone);
      return { startsAt: fallbackStart, endsAt: new Date(fallbackStart.getTime() + durationMin * 60_000) };
    }

    const pickCollab = (index: number) => collaborators[index % collaborators.length]!;
    const pickService = (index: number) => services[index % services.length]!;

    const svc0 = pickService(0);
    const svc1 = pickService(1);
    const svc2 = pickService(2);
    const col0 = pickCollab(0);
    const col1 = pickCollab(1);
    const col2 = pickCollab(2);

    const pendingSlot = findFreeSlot(col0.id, 18, 0, Math.min(30, svc0.durationMinutes));
    const confirmedSlot = findFreeSlot(col1.id, 18, 30, Math.min(30, svc1.durationMinutes));
    const completedStart = localDateTimeToUtc(today.year, today.month, today.day, 10, 0, timezone);
    const completedEnd = new Date(completedStart.getTime() + Math.min(30, svc2.durationMinutes) * 60_000);
    const canceledStart = localDateTimeToUtc(today.year, today.month, today.day, 11, 0, timezone);
    const canceledEnd = new Date(canceledStart.getTime() + Math.min(30, svc0.durationMinutes) * 60_000);
    const noShowStart = localDateTimeToUtc(today.year, today.month, today.day, 11, 30, timezone);
    const noShowEnd = new Date(noShowStart.getTime() + Math.min(30, svc1.durationMinutes) * 60_000);

    const rowsToInsert = [
      {
        id: crypto.randomUUID(),
        companyId: company.id,
        collaboratorId: col0.id,
        serviceId: svc0.id,
        clientName: "Lucas Mendes (Aguardando)",
        clientPhone: "+5511991000001",
        startsAt: pendingSlot.startsAt,
        endsAt: pendingSlot.endsAt,
        status: "PENDING",
        isFitIn: false,
        cancellationReason: null,
        notes: `${SEED_MARKER}PENDING] Agendamento teste aguardando confirmação.`,
        completedAt: null,
        serviceNameSnapshot: svc0.name,
        servicePriceInCentsSnapshot: svc0.priceInCents,
        serviceDurationMinutesSnapshot: Math.round((pendingSlot.endsAt.getTime() - pendingSlot.startsAt.getTime()) / 60_000),
        commissionPercentageSnapshot: 40,
      },
      {
        id: crypto.randomUUID(),
        companyId: company.id,
        collaboratorId: col1.id,
        serviceId: svc1.id,
        clientName: "Gabriel Souza (Confirmado)",
        clientPhone: "+5511991000002",
        startsAt: confirmedSlot.startsAt,
        endsAt: confirmedSlot.endsAt,
        status: "CONFIRMED",
        isFitIn: false,
        cancellationReason: null,
        notes: `${SEED_MARKER}CONFIRMED] Agendamento teste confirmado.`,
        completedAt: null,
        serviceNameSnapshot: svc1.name,
        servicePriceInCentsSnapshot: svc1.priceInCents,
        serviceDurationMinutesSnapshot: Math.round((confirmedSlot.endsAt.getTime() - confirmedSlot.startsAt.getTime()) / 60_000),
        commissionPercentageSnapshot: 40,
      },
      {
        id: crypto.randomUUID(),
        companyId: company.id,
        collaboratorId: col2.id,
        serviceId: svc2.id,
        clientName: "Rafael Costa (Concluído)",
        clientPhone: "+5511991000003",
        startsAt: completedStart,
        endsAt: completedEnd,
        status: "COMPLETED",
        isFitIn: false,
        cancellationReason: null,
        notes: `${SEED_MARKER}COMPLETED] Atendimento teste concluído.`,
        completedAt: completedEnd,
        serviceNameSnapshot: svc2.name,
        servicePriceInCentsSnapshot: svc2.priceInCents,
        serviceDurationMinutesSnapshot: Math.round((completedEnd.getTime() - completedStart.getTime()) / 60_000),
        commissionPercentageSnapshot: 40,
      },
      {
        id: crypto.randomUUID(),
        companyId: company.id,
        collaboratorId: col0.id,
        serviceId: svc0.id,
        clientName: "André Oliveira (Cancelado)",
        clientPhone: "+5511991000004",
        startsAt: canceledStart,
        endsAt: canceledEnd,
        status: "CANCELED",
        isFitIn: false,
        cancellationReason: "Cliente precisou remarcar o horário.",
        notes: `${SEED_MARKER}CANCELED] Agendamento teste cancelado.`,
        completedAt: null,
        serviceNameSnapshot: svc0.name,
        servicePriceInCentsSnapshot: svc0.priceInCents,
        serviceDurationMinutesSnapshot: Math.round((canceledEnd.getTime() - canceledStart.getTime()) / 60_000),
        commissionPercentageSnapshot: 40,
      },
      {
        id: crypto.randomUUID(),
        companyId: company.id,
        collaboratorId: col1.id,
        serviceId: svc1.id,
        clientName: "Thiago Lima (Faltou)",
        clientPhone: "+5511991000005",
        startsAt: noShowStart,
        endsAt: noShowEnd,
        status: "NO_SHOW",
        isFitIn: false,
        cancellationReason: null,
        notes: `${SEED_MARKER}NO_SHOW] Agendamento teste não compareceu.`,
        completedAt: null,
        serviceNameSnapshot: svc1.name,
        servicePriceInCentsSnapshot: svc1.priceInCents,
        serviceDurationMinutesSnapshot: Math.round((noShowEnd.getTime() - noShowStart.getTime()) / 60_000),
        commissionPercentageSnapshot: 40,
      },
      {
        id: crypto.randomUUID(),
        companyId: company.id,
        collaboratorId: col1.id,
        serviceId: svc0.id,
        clientName: "Bruno Rocha (Encaixe)",
        clientPhone: "+5511991000006",
        // Posicionado no mesmo horário e profissional do Confirmado para testar visualização lado a lado + cor Encaixe.
        startsAt: confirmedSlot.startsAt,
        endsAt: confirmedSlot.endsAt,
        status: "CONFIRMED",
        isFitIn: true,
        cancellationReason: null,
        notes: `${SEED_MARKER}FIT_IN] Encaixe administrativo de teste.`,
        completedAt: null,
        serviceNameSnapshot: svc0.name,
        servicePriceInCentsSnapshot: svc0.priceInCents,
        serviceDurationMinutesSnapshot: Math.round((confirmedSlot.endsAt.getTime() - confirmedSlot.startsAt.getTime()) / 60_000),
        commissionPercentageSnapshot: 40,
      },
    ];

    await db.insert(AppointmentTable).values(rowsToInsert);

    console.log(
      `Seed de status da Agenda concluído para "${company.companyName}" (${today.dateString}, ${timezone}): ${rowsToInsert.length} agendamentos criados.`,
    );
    for (const item of rowsToInsert) {
      console.log(
        ` - ${item.clientName} | status=${item.status} | isFitIn=${item.isFitIn} | startsAt=${item.startsAt.toISOString()}`,
      );
    }
  } finally {
    await pool.end();
  }
}

run()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error("Erro ao executar seed-agenda-statuses:", error);
    process.exit(1);
  });
