import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerErrorHandler } from "../../../shared/http/error-handler.js";
import { CreateClientUseCase } from "../application/use-cases/create-client.use-case.js";
import { DeleteClientUseCase } from "../application/use-cases/delete-client.use-case.js";
import { GetClientByIdUseCase } from "../application/use-cases/get-client-by-id.use-case.js";
import { ListClientsUseCase } from "../application/use-cases/list-clients.use-case.js";
import { UpdateClientUseCase } from "../application/use-cases/update-client.use-case.js";
import type { Client } from "../domain/entities/client.entity.js";
import {
  ClientDeletionConflictError,
  ClientNotFoundError,
  ClientPhoneAlreadyExistsError,
} from "../domain/errors/client-errors.js";
import type { ClientsRepository } from "../domain/repositories/clients.repository.js";
import { DrizzleClientsRepository } from "../infra/database/repositories/drizzle-clients.repository.js";
import { db } from "../../../shared/database/database.js";
import {
  ClientSubscriptionTable,
  ClubBenefitUseTable,
  PaymentChargeTable,
} from "../../payments/infra/database/schema/payments-schema.js";
import { WhatsAppConversationsTable } from "../../whatsapp/infra/database/schema/whatsapp-conversations-schema.js";

class InMemoryClientsRepository implements ClientsRepository {
  private readonly items = new Map<string, Client>();

  async listByCompany(companyId: string, search?: string): Promise<Client[]> {
    const query = search?.trim().toLowerCase();
    return Array.from(this.items.values()).filter((client) => {
      if (client.companyId !== companyId) return false;
      if (!query) return true;
      return (
        client.name.toLowerCase().includes(query) ||
        client.phone.toLowerCase().includes(query)
      );
    });
  }

  async findById(companyId: string, id: string): Promise<Client | null> {
    const found = this.items.get(id);
    return found && found.companyId === companyId ? found : null;
  }

  async findByPhone(
    companyId: string,
    normalizedPhone: string,
  ): Promise<Client | null> {
    for (const client of this.items.values()) {
      if (client.companyId === companyId && client.phone === normalizedPhone) {
        return client;
      }
    }
    return null;
  }

  async create(client: Client): Promise<Client> {
    this.items.set(client.id, client);
    return client;
  }

  async update(client: Client): Promise<Client> {
    this.items.set(client.id, client);
    return client;
  }

  async delete(companyId: string, id: string): Promise<boolean> {
    const found = this.items.get(id);
    if (!found || found.companyId !== companyId) return false;
    return this.items.delete(id);
  }
}

describe("Clients Hexagonal Use Cases (multi-tenant)", () => {
  const companyA = "11111111-1111-4111-8111-111111111111";
  const companyB = "22222222-2222-4222-8222-222222222222";

  it("normalizes phone via Phone VO, prevents duplicate phone per company, and isolates tenants", async () => {
    const repo = new InMemoryClientsRepository();
    const createClient = new CreateClientUseCase(repo);
    const listClients = new ListClientsUseCase(repo);
    const getClientById = new GetClientByIdUseCase(repo);
    const updateClient = new UpdateClientUseCase(repo);

    const createdA = await createClient.execute({
      companyId: companyA,
      name: "Carlos Eduardo",
      phone: "+55 (11) 98765-4321",
      email: "Carlos@Example.com",
      tags: ["VIP", "vip"],
    });

    expect(createdA.phone).toBe("+5511987654321");
    expect(createdA.email).toBe("carlos@example.com");
    expect(createdA.tags).toEqual(["vip"]);

    // Mesmo telefone na mesma empresa deve falhar com conflito
    await expect(
      createClient.execute({
        companyId: companyA,
        name: "Outro Carlos",
        phone: "+55 11 98765-4321",
      }),
    ).rejects.toBeInstanceOf(ClientPhoneAlreadyExistsError);

    // Mesmo telefone em outra empresa é permitido (isolamento multi-tenant)
    const createdB = await createClient.execute({
      companyId: companyB,
      name: "Carlos Empresa B",
      phone: "+5511987654321",
    });

    expect(createdB.companyId).toBe(companyB);
    expect((await listClients.execute(companyA)).length).toBe(1);
    expect((await listClients.execute(companyB)).length).toBe(1);

    // Empresa B não pode acessar cliente da Empresa A
    await expect(
      getClientById.execute(companyB, createdA.id),
    ).rejects.toBeInstanceOf(ClientNotFoundError);

    // Atualização de cliente na empresa proprietária
    const updatedA = await updateClient.execute({
      companyId: companyA,
      id: createdA.id,
      notes: "Prefere corte degradê navalhado.",
      tags: ["vip", "recorrente"],
    });

    expect(updatedA.notes).toBe("Prefere corte degradê navalhado.");
    expect(updatedA.tags).toEqual(["vip", "recorrente"]);

    // Exclusão isolada por tenant
    const deleteClient = new DeleteClientUseCase(repo);
    await expect(
      deleteClient.execute(companyB, createdA.id),
    ).rejects.toBeInstanceOf(ClientNotFoundError);

    await deleteClient.execute(companyA, createdA.id);
    expect((await listClients.execute(companyA)).length).toBe(0);
    expect((await listClients.execute(companyB)).length).toBe(1);
  });

  it("deletes client with Club VIP subscription, benefit uses, and WhatsApp conversation in transaction order and maps FK conflicts to 409 instead of 500", async () => {
    const ops: unknown[] = [];
    const subId = "33333333-3333-4333-8333-333333333333";
    const convId = "44444444-4444-4444-8444-444444444444";
    let selectCall = 0;

    const fakeTx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            selectCall += 1;
            if (selectCall === 1) {
              return {
                limit: async () => [{ id: "cli-vip", phone: "+5511999990001" }],
              };
            }
            if (table === WhatsAppConversationsTable) {
              return Promise.resolve([{ id: convId }]);
            }
            if (table === ClientSubscriptionTable) {
              return Promise.resolve([{ id: subId }]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: () => ({
          onConflictDoNothing: async () => {
            ops.push({ op: "insert", table });
          },
        }),
      }),
      update: (table: unknown) => ({
        set: () => ({
          where: async () => {
            ops.push({ op: "update", table });
          },
        }),
      }),
      delete: (table: unknown) => ({
        where: () => {
          ops.push({ op: "delete", table });
          return {
            returning: async () => [{ id: "cli-vip" }],
          };
        },
      }),
    };

    const txSpy = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(async (fn) => fn(fakeTx as never));

    const drizzleRepo = new DrizzleClientsRepository();
    const deleted = await drizzleRepo.delete(companyA, "cli-vip");
    expect(deleted).toBe(true);

    // Verifica que ClubBenefitUseTable foi removido ANTES de ClientSubscriptionTable e PaymentChargeTable antes de ClientTable
    const deleteTables = ops
      .filter((entry): entry is { op: "delete"; table: unknown } => (entry as { op: string }).op === "delete")
      .map((entry) => entry.table);
    expect(deleteTables.indexOf(ClubBenefitUseTable)).toBeGreaterThan(-1);
    expect(deleteTables.indexOf(ClubBenefitUseTable)).toBeLessThan(
      deleteTables.indexOf(ClientSubscriptionTable),
    );
    expect(deleteTables.indexOf(PaymentChargeTable)).toBeGreaterThan(-1);

    // Se houver violação de FK 23503 residual, traduz para 409 Conflict (nunca 500 Internal Server Error)
    txSpy.mockRejectedValueOnce({ code: "23503" });
    await expect(drizzleRepo.delete(companyA, "cli-vip")).rejects.toBeInstanceOf(
      ClientDeletionConflictError,
    );

    const app = Fastify();
    registerErrorHandler(app);
    app.delete("/clients/:id", async () => {
      throw new ClientDeletionConflictError();
    });
    const response = await app.inject({ method: "DELETE", url: "/clients/cli-vip" });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "CLIENT_DELETION_CONFLICT" });
    await app.close();
    txSpy.mockRestore();
  });
});
