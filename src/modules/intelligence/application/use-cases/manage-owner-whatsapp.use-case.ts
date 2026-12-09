import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { DomainError } from "../../../../shared/Errors/domain-error.js";
import { normalizePhoneE164 } from "../../../../shared/utils/phone-e164.js";
import type { WhatsAppGatewayPort } from "../../../whatsapp/application/ports/whatsapp-gateway.port.js";
import type {
  OwnerWhatsAppPublicDTO,
  OwnerWhatsAppRecord,
  OwnerWhatsAppRepository,
} from "../../domain/repositories/owner-whatsapp.repository.js";

const MAX_OWNER_PHONES_PER_COMPANY = 2;
const VERIFICATION_CODE_TTL_MS = 10 * 60 * 1000;
const MAX_VERIFICATION_ATTEMPTS = 5;

export class OwnerWhatsAppError extends DomainError {
  constructor(
    message: string,
    code:
      | "VALIDATION"
      | "NOT_FOUND"
      | "CONFLICT"
      | "UNPROCESSABLE_ENTITY",
    reasonCode?: string,
  ) {
    super(message, code, reasonCode);
  }
}

function hashVerificationCode(
  companyId: string,
  normalizedPhone: string,
  code: string,
): string {
  return createHash("sha256")
    .update(`${companyId}:${normalizedPhone}:${code}`)
    .digest("hex");
}

function timingSafeHexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function toOwnerWhatsAppPublicDTO(
  record: OwnerWhatsAppRecord,
): OwnerWhatsAppPublicDTO {
  return {
    id: record.id,
    companyId: record.companyId,
    phone: record.phone,
    label: record.label,
    verified: Boolean(record.verifiedAt),
    verifiedAt: record.verifiedAt ? record.verifiedAt.toISOString() : null,
    dailyBriefingEnabled: record.dailyBriefingEnabled,
    nightlySummaryEnabled: record.nightlySummaryEnabled,
    dailyBriefingTime: record.dailyBriefingTime,
    nightlySummaryTime: record.nightlySummaryTime,
    realtimeAlertsEnabled: record.realtimeAlertsEnabled,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

// Gerencia até 2 números verificados de gestores por empresa e suas preferências de alertas proativos.
export class ManageOwnerWhatsAppUseCase {
  constructor(
    private readonly repository: OwnerWhatsAppRepository,
    private readonly whatsappGateway: Pick<WhatsAppGatewayPort, "sendText">,
  ) {}

  public async listOwnerPhones(
    companyId: string,
  ): Promise<OwnerWhatsAppPublicDTO[]> {
    const rows = await this.repository.listByCompany(companyId);
    return rows.map(toOwnerWhatsAppPublicDTO);
  }

  public async requestVerificationCode(input: {
    companyId: string;
    phone: string;
    label?: string | undefined;
    now?: Date | undefined;
  }): Promise<{
    ownerPhone: OwnerWhatsAppPublicDTO;
    expiresAt: string;
  }> {
    const now = input.now ?? new Date();
    const normalizedPhone = normalizePhoneE164(input.phone);
    if (!normalizedPhone) {
      throw new OwnerWhatsAppError(
        "Número de WhatsApp inválido. Informe com DDI e DDD.",
        "VALIDATION",
        "INVALID_PHONE",
      );
    }

    const existingList = await this.repository.listByCompany(input.companyId);
    const existingForPhone = existingList.find(
      (item) => item.phone === normalizedPhone,
    );

    if (
      !existingForPhone &&
      existingList.length >= MAX_OWNER_PHONES_PER_COMPANY
    ) {
      throw new OwnerWhatsAppError(
        `Limite máximo de ${MAX_OWNER_PHONES_PER_COMPANY} números de gestores atingido para esta empresa.`,
        "CONFLICT",
        "OWNER_PHONE_LIMIT_REACHED",
      );
    }

    const code = String(randomInt(100000, 1000000));
    const codeHash = hashVerificationCode(
      input.companyId,
      normalizedPhone,
      code,
    );
    const expiresAt = new Date(now.getTime() + VERIFICATION_CODE_TTL_MS);
    const cleanLabel =
      input.label?.trim() || existingForPhone?.label || "Proprietário";

    const saved = await this.repository.upsertVerificationRequest({
      companyId: input.companyId,
      phone: normalizedPhone,
      label: cleanLabel,
      verificationCodeHash: codeHash,
      verificationCodeExpiresAt: expiresAt,
      now,
    });

    await this.whatsappGateway.sendText({
      tenantId: input.companyId,
      to: normalizedPhone,
      purpose: "RECEPTION",
      text: `🔐 Seu código de verificação do *Assistente Executivo* é: *${code}*\n\nEle expira em 10 minutos. Digite este código no painel para ativar os relatórios e comandos por WhatsApp.`,
    });

    return {
      ownerPhone: toOwnerWhatsAppPublicDTO(saved),
      expiresAt: expiresAt.toISOString(),
    };
  }

  public async verifyCode(input: {
    companyId: string;
    phone: string;
    code: string;
    now?: Date | undefined;
  }): Promise<OwnerWhatsAppPublicDTO> {
    const now = input.now ?? new Date();
    const normalizedPhone = normalizePhoneE164(input.phone);
    if (!normalizedPhone) {
      throw new OwnerWhatsAppError(
        "Número de WhatsApp inválido.",
        "VALIDATION",
        "INVALID_PHONE",
      );
    }

    const cleanCode = input.code.replace(/\D/g, "").trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new OwnerWhatsAppError(
        "Informe o código numérico de 6 dígitos.",
        "VALIDATION",
        "INVALID_CODE_FORMAT",
      );
    }

    const record = await this.repository.findByCompanyAndPhone(
      input.companyId,
      normalizedPhone,
    );
    if (!record) {
      throw new OwnerWhatsAppError(
        "Número não encontrado. Solicite um novo código.",
        "NOT_FOUND",
        "OWNER_PHONE_NOT_FOUND",
      );
    }

    if (!record.verificationCodeHash || !record.verificationCodeExpiresAt) {
      throw new OwnerWhatsAppError(
        "Nenhum código pendente para este número. Solicite um novo código.",
        "UNPROCESSABLE_ENTITY",
        "NO_PENDING_CODE",
      );
    }

    if (record.verificationCodeExpiresAt.getTime() <= now.getTime()) {
      throw new OwnerWhatsAppError(
        "O código expirou (validade de 10 minutos). Solicite um novo código.",
        "UNPROCESSABLE_ENTITY",
        "VERIFICATION_CODE_EXPIRED",
      );
    }

    if (record.verificationAttempts >= MAX_VERIFICATION_ATTEMPTS) {
      throw new OwnerWhatsAppError(
        "Muitas tentativas inválidas. Solicite um novo código de verificação.",
        "UNPROCESSABLE_ENTITY",
        "MAX_VERIFICATION_ATTEMPTS",
      );
    }

    const expectedHash = hashVerificationCode(
      input.companyId,
      normalizedPhone,
      cleanCode,
    );
    if (!timingSafeHexEquals(expectedHash, record.verificationCodeHash)) {
      await this.repository.incrementVerificationAttempts(
        input.companyId,
        record.id,
        now,
      );
      throw new OwnerWhatsAppError(
        "Código de verificação incorreto.",
        "VALIDATION",
        "INVALID_VERIFICATION_CODE",
      );
    }

    const verified = await this.repository.markVerified(
      input.companyId,
      record.id,
      now,
    );
    if (!verified) {
      throw new OwnerWhatsAppError(
        "Número não encontrado.",
        "NOT_FOUND",
        "OWNER_PHONE_NOT_FOUND",
      );
    }

    return toOwnerWhatsAppPublicDTO(verified);
  }

  public async updatePreferences(input: {
    companyId: string;
    id?: string | undefined;
    phone?: string | undefined;
    label?: string | undefined;
    dailyBriefingEnabled?: boolean | undefined;
    nightlySummaryEnabled?: boolean | undefined;
    dailyBriefingTime?: string | undefined;
    nightlySummaryTime?: string | undefined;
    realtimeAlertsEnabled?: boolean | undefined;
    remove?: boolean | undefined;
    now?: Date | undefined;
  }): Promise<{
    removed: boolean;
    ownerPhone?: OwnerWhatsAppPublicDTO;
  }> {
    const now = input.now ?? new Date();
    const normalizedPhone = input.phone
      ? normalizePhoneE164(input.phone)
      : undefined;

    if (input.phone && !normalizedPhone) {
      throw new OwnerWhatsAppError(
        "Número de WhatsApp inválido.",
        "VALIDATION",
        "INVALID_PHONE",
      );
    }

    if (!input.id && !normalizedPhone) {
      throw new OwnerWhatsAppError(
        "Informe o id ou o telefone do gestor.",
        "VALIDATION",
        "TARGET_REQUIRED",
      );
    }

    if (input.remove) {
      const removed = input.id
        ? await this.repository.removeById(input.companyId, input.id)
        : await this.repository.removeByPhone(
            input.companyId,
            normalizedPhone!,
          );

      if (!removed) {
        throw new OwnerWhatsAppError(
          "Número do gestor não encontrado.",
          "NOT_FOUND",
          "OWNER_PHONE_NOT_FOUND",
        );
      }

      return { removed: true };
    }

    const updated = await this.repository.updatePreferences({
      companyId: input.companyId,
      id: input.id,
      phone: normalizedPhone ?? undefined,
      label: input.label?.trim() || undefined,
      dailyBriefingEnabled: input.dailyBriefingEnabled,
      nightlySummaryEnabled: input.nightlySummaryEnabled,
      dailyBriefingTime: input.dailyBriefingTime,
      nightlySummaryTime: input.nightlySummaryTime,
      realtimeAlertsEnabled: input.realtimeAlertsEnabled,
      now,
    });

    if (!updated) {
      throw new OwnerWhatsAppError(
        "Número do gestor não encontrado.",
        "NOT_FOUND",
        "OWNER_PHONE_NOT_FOUND",
      );
    }

    return {
      removed: false,
      ownerPhone: toOwnerWhatsAppPublicDTO(updated),
    };
  }
}
