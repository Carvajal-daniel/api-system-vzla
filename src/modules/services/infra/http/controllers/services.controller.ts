import type { FastifyReply, FastifyRequest } from "fastify";
import type { CreateServiceUseCase } from "../../../application/use-cases/create-service.use-case.js";
import type { ListCompanyServicesUseCase } from "../../../application/use-cases/list-company-services.use-case.js";
import type { UpdateServiceStatusUseCase } from "../../../application/use-cases/update-service-status.use-case.js";
import type { UpdateServiceUseCase } from "../../../application/use-cases/update-service.use-case.js";
import type { ServicesRepository } from "../../../domain/repositories/services.repository.js";
import { getAiEnv } from "../../../../../shared/config/env.js";
import { fetchGeminiGenerateContentWithFallback } from "../../../../whatsapp/infra/ai/gemini-request-with-fallback.js";
import {
  aiServiceDescriptionBodySchema,
  createServiceBodySchema,
  serviceIdParamSchema,
  updateServiceBodySchema,
  updateServiceStatusBodySchema,
} from "../schemas/service-http.schemas.js";

function buildFallbackServiceDescription(input: {
  title: string;
  durationMinutes?: number | undefined;
  price?: number | undefined;
  category?: string | undefined;
}): string {
  const variations = [
    `${input.title} com acabamento preciso, técnica profissional e cuidado personalizado para valorizar seu estilo com conforto e praticidade.`,
    `Experiência completa de ${input.title}: precisão nos detalhes, produtos selecionados e resultado impecável para o seu dia a dia.`,
    `${input.title} executado por especialistas, unindo técnica moderna, relaxamento e acabamento de alto padrão do início ao fim.`,
  ];
  const chosen = variations[Math.floor(Math.random() * variations.length)]!;
  return chosen.slice(0, 220);
}

export interface ServicesControllerDeps {
  createServiceUseCase: CreateServiceUseCase;
  listCompanyServicesUseCase: ListCompanyServicesUseCase;
  updateServiceUseCase: UpdateServiceUseCase;
  updateServiceStatusUseCase: UpdateServiceStatusUseCase;
  servicesRepository?: ServicesRepository;
}

export class ServicesController {
  constructor(private readonly deps: ServicesControllerDeps) {}

  async create(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor) {
      return reply.status(401).send({ message: "Authentication required." });
    }

    const body = createServiceBodySchema.parse(request.body);
    const service = await this.deps.createServiceUseCase.execute(request.actor, body);

    return reply.status(201).send(service);
  }

  async list(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor) {
      return reply.status(401).send({ message: "Authentication required." });
    }

    const services = await this.deps.listCompanyServicesUseCase.execute(request.actor);

    return reply.status(200).send({ services });
  }

  async update(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor) {
      return reply.status(401).send({ message: "Authentication required." });
    }

    const { serviceId } = serviceIdParamSchema.parse(request.params);
    const body = updateServiceBodySchema.parse(request.body);
    const service = await this.deps.updateServiceUseCase.execute(request.actor, {
      serviceId,
      ...body,
    });

    return reply.status(200).send(service);
  }

  async updateStatus(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor) {
      return reply.status(401).send({ message: "Authentication required." });
    }

    const { serviceId } = serviceIdParamSchema.parse(request.params);
    const { active } = updateServiceStatusBodySchema.parse(request.body);
    const service = await this.deps.updateServiceStatusUseCase.execute(request.actor, {
      serviceId,
      active,
    });

    return reply.status(200).send(service);
  }

  async remove(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor || request.actor.role !== "OWNER") {
      return reply.status(403).send({ message: "You do not have permission to perform this action." });
    }

    const { serviceId } = serviceIdParamSchema.parse(request.params);
    const repo = this.deps.servicesRepository;
    if (!repo?.deleteInCompany) {
      return reply.status(501).send({ message: "Service deletion is not supported." });
    }

    const result = await repo.deleteInCompany(serviceId, request.actor.companyId);

    if (result === "not_found") {
      return reply.status(404).send({ message: "Service not found." });
    }
    if (result === "has_appointments") {
      return reply.status(409).send({
        message:
          "Cannot delete a service with linked appointments. Deactivate the service instead.",
      });
    }

    return reply.status(204).send();
  }

  async generateAiDescription(request: FastifyRequest, reply: FastifyReply) {
    if (!request.actor) {
      return reply.status(401).send({ message: "Authentication required." });
    }

    const body = aiServiceDescriptionBodySchema.parse(request.body);
    const aiEnv = getAiEnv();

    if (!aiEnv.geminiApiKey) {
      return reply.status(200).send({
        description: buildFallbackServiceDescription(body),
      });
    }

    const details = [
      `Serviço: ${body.title}`,
      body.durationMinutes ? `Duração: ${body.durationMinutes} minutos` : null,
      body.price !== undefined ? `Preço: R$ ${body.price.toFixed(2)}` : null,
      body.category ? `Categoria: ${body.category}` : null,
    ]
      .filter(Boolean)
      .join(" | ");

    const prompt = [
      "Você é um redator especialista em marketing para barbearias e salões de beleza de alto padrão no Brasil.",
      "Escreva UMA única descrição curta, persuasiva e comercial em português do Brasil para o serviço abaixo.",
      "Regras obrigatórias:",
      "- Máximo estrito de 200 caracteres (entre 110 e 200 caracteres).",
      "- Destaque benefícios, técnica e experiência do cliente.",
      "- Não use aspas, não use emojis, não use hashtags e não repita o preço.",
      `Dados: ${details}`,
    ].join("\n");

    try {
      const { response } = await fetchGeminiGenerateContentWithFallback({
        apiKey: aiEnv.geminiApiKey,
        primaryModel: aiEnv.geminiModel || "gemini-2.5-flash",
        fallbackModel: aiEnv.geminiFallbackModel || "gemini-2.5-flash-lite",
        timeoutMs: 12_000,
        body: {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.85,
            maxOutputTokens: 120,
          },
        },
      });

      if (response.ok) {
        const json = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text
          ?.replace(/^["'\s]+|["'\s]+$/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (rawText && rawText.length >= 20) {
          return reply.status(200).send({
            description: rawText.slice(0, 220),
          });
        }
      }
    } catch (error) {
      request.log.warn({ err: error }, "Gemini service description fallback triggered");
    }

    return reply.status(200).send({
      description: buildFallbackServiceDescription(body),
    });
  }
}
