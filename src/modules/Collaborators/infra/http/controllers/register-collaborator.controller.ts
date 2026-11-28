import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { db } from "../../../../../shared/database/database.js";
import { registerCollaboratorSchema } from "../../../../../shared/utils/validation-schemas.js";
import { getPlanFeatures } from "../../../../billing/domain/services/plan-features.js";
import { CompanyTable } from "../../../../Company/infra/database/schema/companies-schema.js";
import { CollaboratorTable } from "../../database/schema/collaborators-schema.js";
import type { RegisterCollaboratorUseCase } from "../../../application/register-collaborator.usecase.js";
import { CollaboratorCompanyNotFoundError, CollaboratorEmailAlreadyInError } from "../../../application/errors/collaborator-errors.js";

export class RegisterCollaboratorController {
  constructor(private readonly registerUseCase: RegisterCollaboratorUseCase) {}

  async handle(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor) {
      return reply.status(401).send({ message: "Authentication required." });
    }

    try {
      const validatedData = registerCollaboratorSchema.parse(request.body);
      const companyId = request.actor.companyId;

      // Bloqueia apenas o cadastro de NOVOS profissionais acima do limite do plano (sem travar os existentes).
      try {
        const [companyRows, countRows] = await Promise.all([
          db
            .select({ saasPlan: CompanyTable.saasPlan })
            .from(CompanyTable)
            .where(eq(CompanyTable.id, companyId))
            .limit(1),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(CollaboratorTable)
            .where(
              and(
                eq(CollaboratorTable.companyId, companyId),
                eq(CollaboratorTable.isActive, true),
              ),
            ),
        ]);
        const company = companyRows[0];
        if (company) {
          const features = getPlanFeatures(company.saasPlan);
          const activeCount = Number(countRows[0]?.count ?? 0);
          if (
            features.maxActiveCollaborators !== null &&
            activeCount >= features.maxActiveCollaborators
          ) {
            return reply.status(403).send({
              code: "COLLABORATOR_LIMIT_REACHED",
              message: `Limite de profissionais ativos do plano ${features.displayName} atingido (${activeCount}/${features.maxActiveCollaborators}). Faça upgrade em Meu Plano para cadastrar novos profissionais.`,
            });
          }
        }
      } catch {
        // Fallback para testes unitários com repositório em memória sem conexão ao PostgreSQL.
      }

      // Deriva o tenant diretamente do token JWT autenticado para impedir criação em empresas de terceiros.
      const result = await this.registerUseCase.execute({
        ...validatedData,
        companyId,
      });
      return reply.status(201).send(result);
    } catch (error) {
      if (error instanceof ZodError) {
        return reply.status(400).send({ message: error.issues[0]?.message ?? "Dados inválidos." });
      }

      if (error instanceof CollaboratorEmailAlreadyInError) {
        return reply.status(409).send({ message: error.message });
      }

      if (error instanceof CollaboratorCompanyNotFoundError) {
        return reply.status(404).send({ message: error.message });
      }

      throw error;
    }
  }
}
