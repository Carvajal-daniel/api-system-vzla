import { and, asc, eq, ilike, inArray, or } from "drizzle-orm";
import { db } from "../../../../../shared/database/database.js";
import { Client } from "../../../domain/entities/client.entity.js";
import {
  ClientDeletionConflictError,
  ClientNotFoundError,
  ClientPhoneAlreadyExistsError,
} from "../../../domain/errors/client-errors.js";
import type { ClientsRepository } from "../../../domain/repositories/clients.repository.js";
import {
  LoyaltyBalancesTable,
  LoyaltyLedgerTable,
  LoyaltyRewardsTable,
} from "../../../../loyalty/infra/database/schema/loyalty-schema.js";
import {
  ClientSubscriptionTable,
  ClubBenefitUseTable,
  PaymentChargeTable,
} from "../../../../payments/infra/database/schema/payments-schema.js";
import { WhatsAppConversationsTable } from "../../../../whatsapp/infra/database/schema/whatsapp-conversations-schema.js";
import { WhatsAppOutboxTable } from "../../../../whatsapp/infra/database/schema/whatsapp-outbox-schema.js";
import { ClientReturnScheduleTable } from "../schema/client-return-schedules-schema.js";
import { ClientTable } from "../schema/clients-schema.js";
import { DeletedClientTable } from "../schema/deleted-clients-schema.js";

export function normalizeClientSuppressionKey(phone?: string | null): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (/^55\d{10,11}$/.test(digits)) return digits.slice(2);
  if (/^0[24]\d{9}$/.test(digits)) return `58${digits.slice(1)}`;
  return digits.length >= 8 ? digits : "";
}

function mapRowToClient(row: typeof ClientTable.$inferSelect): Client {
  return Client.restore({
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    phone: row.phone,
    email: row.email,
    birthDate: row.birthDate,
    tags: Array.isArray(row.tags) ? row.tags : [],
    notes: row.notes,
    lastVisitAt: row.lastVisitAt,
    totalSpentCents: Number(row.totalSpentCents ?? 0),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: string; cause?: { code?: string } };
  return record.code === "23505" || record.cause?.code === "23505";
}

function isForeignKeyViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: string; cause?: { code?: string } };
  return record.code === "23503" || record.cause?.code === "23503";
}

export class DrizzleClientsRepository implements ClientsRepository {
  async listByCompany(companyId: string, search?: string): Promise<Client[]> {
    const trimmedSearch = search?.trim();
    const whereClause = trimmedSearch
      ? and(
          eq(ClientTable.companyId, companyId),
          or(
            ilike(ClientTable.name, `%${trimmedSearch}%`),
            ilike(ClientTable.phone, `%${trimmedSearch}%`),
          ),
        )
      : eq(ClientTable.companyId, companyId);

    const rows = await db
      .select()
      .from(ClientTable)
      .where(whereClause)
      .orderBy(asc(ClientTable.name));

    return rows.map(mapRowToClient);
  }

  async findById(companyId: string, id: string): Promise<Client | null> {
    const [row] = await db
      .select()
      .from(ClientTable)
      .where(and(eq(ClientTable.companyId, companyId), eq(ClientTable.id, id)))
      .limit(1);

    return row ? mapRowToClient(row) : null;
  }

  async findByPhone(
    companyId: string,
    normalizedPhone: string,
  ): Promise<Client | null> {
    const [row] = await db
      .select()
      .from(ClientTable)
      .where(
        and(
          eq(ClientTable.companyId, companyId),
          eq(ClientTable.phone, normalizedPhone),
        ),
      )
      .limit(1);

    return row ? mapRowToClient(row) : null;
  }

  async create(client: Client): Promise<Client> {
    const data = client.toPersistence();
    try {
      const [row] = await db.insert(ClientTable).values(data).returning();
      // Se o telefone havia sido excluído anteriormente, remove da lista de supressão ao recadastrar.
      const phoneKey = normalizeClientSuppressionKey(data.phone);
      if (phoneKey) {
        await db
          .delete(DeletedClientTable)
          .where(
            and(
              eq(DeletedClientTable.companyId, data.companyId),
              eq(DeletedClientTable.clientKey, phoneKey),
            ),
          )
          .catch(() => undefined);
      }
      return mapRowToClient(row!);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientPhoneAlreadyExistsError();
      }
      throw error;
    }
  }

  async update(client: Client): Promise<Client> {
    const data = client.toPersistence();
    try {
      const [row] = await db
        .update(ClientTable)
        .set({
          name: data.name,
          phone: data.phone,
          email: data.email,
          birthDate: data.birthDate,
          tags: data.tags,
          notes: data.notes,
          updatedAt: data.updatedAt,
        })
        .where(
          and(
            eq(ClientTable.companyId, data.companyId),
            eq(ClientTable.id, data.id),
          ),
        )
        .returning();

      if (!row) {
        throw new ClientNotFoundError();
      }

      return mapRowToClient(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientPhoneAlreadyExistsError();
      }
      throw error;
    }
  }

  // Remove o cliente com segurança em transação, tratando todas as FKs dependentes
  // (fidelidade, usos do clube, assinaturas, cobranças, conversas, outbox e retornos)
  // preservando registros contábeis históricos em appointments/finance_orders e evitando 500.
  async delete(companyId: string, id: string): Promise<boolean> {
    try {
      return await db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: ClientTable.id, phone: ClientTable.phone })
          .from(ClientTable)
          .where(
            and(eq(ClientTable.companyId, companyId), eq(ClientTable.id, id)),
          )
          .limit(1);

        if (!existing) {
          return false;
        }

        const phoneKey = normalizeClientSuppressionKey(existing.phone);
        if (phoneKey) {
          await tx
            .insert(DeletedClientTable)
            .values({ companyId, clientKey: phoneKey })
            .onConflictDoNothing({
              target: [DeletedClientTable.companyId, DeletedClientTable.clientKey],
            });
        }

        const linkedConversations = await tx
          .select({ id: WhatsAppConversationsTable.id })
          .from(WhatsAppConversationsTable)
          .where(
            and(
              eq(WhatsAppConversationsTable.companyId, companyId),
              eq(WhatsAppConversationsTable.clientId, id),
            ),
          );
        const conversationIds = linkedConversations.map((c) => c.id);

        await tx
          .update(WhatsAppConversationsTable)
          .set({ clientId: null, updatedAt: new Date() })
          .where(
            and(
              eq(WhatsAppConversationsTable.companyId, companyId),
              eq(WhatsAppConversationsTable.clientId, id),
            ),
          );

        const outboxTargets = [
          eq(WhatsAppOutboxTable.phone, existing.phone),
          ...(conversationIds.length > 0
            ? [inArray(WhatsAppOutboxTable.conversationId, conversationIds)]
            : []),
        ];
        await tx
          .update(WhatsAppOutboxTable)
          .set({
            status: "FAILED",
            lastError: "Cliente excluído.",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(WhatsAppOutboxTable.companyId, companyId),
              eq(WhatsAppOutboxTable.status, "PENDING"),
              or(...outboxTargets),
            ),
          );

        await tx
          .update(ClientReturnScheduleTable)
          .set({ clientId: null, updatedAt: new Date() })
          .where(
            and(
              eq(ClientReturnScheduleTable.companyId, companyId),
              eq(ClientReturnScheduleTable.clientId, id),
            ),
          );

        await tx
          .delete(LoyaltyLedgerTable)
          .where(
            and(
              eq(LoyaltyLedgerTable.companyId, companyId),
              eq(LoyaltyLedgerTable.clientId, id),
            ),
          );

        await tx
          .delete(LoyaltyRewardsTable)
          .where(
            and(
              eq(LoyaltyRewardsTable.companyId, companyId),
              eq(LoyaltyRewardsTable.clientId, id),
            ),
          );

        await tx
          .delete(LoyaltyBalancesTable)
          .where(
            and(
              eq(LoyaltyBalancesTable.companyId, companyId),
              eq(LoyaltyBalancesTable.clientId, id),
            ),
          );

        // Remove usos de benefício vinculados às assinaturas do cliente antes de excluir client_subscriptions
        // (club_benefit_uses.subscription_id possui ON DELETE RESTRICT).
        const subscriptions = await tx
          .select({ id: ClientSubscriptionTable.id })
          .from(ClientSubscriptionTable)
          .where(
            and(
              eq(ClientSubscriptionTable.companyId, companyId),
              eq(ClientSubscriptionTable.clientId, id),
            ),
          );
        const subscriptionIds = subscriptions.map((s) => s.id);
        if (subscriptionIds.length > 0) {
          await tx
            .delete(ClubBenefitUseTable)
            .where(
              and(
                eq(ClubBenefitUseTable.companyId, companyId),
                inArray(ClubBenefitUseTable.subscriptionId, subscriptionIds),
              ),
            );
        }

        await tx
          .delete(ClientSubscriptionTable)
          .where(
            and(
              eq(ClientSubscriptionTable.companyId, companyId),
              eq(ClientSubscriptionTable.clientId, id),
            ),
          );

        await tx
          .delete(PaymentChargeTable)
          .where(
            and(
              eq(PaymentChargeTable.companyId, companyId),
              eq(PaymentChargeTable.clientId, id),
            ),
          );

        const deleted = await tx
          .delete(ClientTable)
          .where(
            and(eq(ClientTable.companyId, companyId), eq(ClientTable.id, id)),
          )
          .returning({ id: ClientTable.id });

        return deleted.length > 0;
      });
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new ClientDeletionConflictError();
      }
      throw error;
    }
  }

  async listDeletedKeys(companyId: string): Promise<string[]> {
    try {
      const rows = await db
        .select({ clientKey: DeletedClientTable.clientKey })
        .from(DeletedClientTable)
        .where(eq(DeletedClientTable.companyId, companyId));
      return rows.map((r) => r.clientKey);
    } catch {
      return [];
    }
  }

  async hideClientKeys(companyId: string, keys: string[]): Promise<void> {
    const uniqueKeys = Array.from(
      new Set(keys.map((k) => k.trim()).filter((k) => k.length > 0)),
    );
    if (uniqueKeys.length === 0) return;

    await db
      .insert(DeletedClientTable)
      .values(uniqueKeys.map((clientKey) => ({ companyId, clientKey })))
      .onConflictDoNothing({
        target: [DeletedClientTable.companyId, DeletedClientTable.clientKey],
      });
  }
}
