import { DomainError } from "../Errors/domain-error.js";
import { normalizePhoneE164 } from "../utils/phone-e164.js";

export class InvalidPhoneError extends DomainError {
  constructor(message = "O número de telefone informado é inválido.") {
    super(message, "VALIDATION");
  }
}

export class Phone {
  private readonly _value: string;

  private constructor(value: string) {
    this._value = value;
    Object.freeze(this);
  }

  /**
   * Normaliza e valida números de telefone utilizando o utilitário único E.164 (libphonenumber-js),
   * preservando compatibilidade com formatos internacionais (+55, +58) e números locais sem DDI.
   */
  public static create(value: string): Phone {
    const trimmed = (value || "").trim();
    const cleanPhone = trimmed.replace(/[\s().-]+/g, "");

    if (!cleanPhone) {
      throw new InvalidPhoneError();
    }

    if (cleanPhone.startsWith("+")) {
      const normalized = normalizePhoneE164(cleanPhone);
      if (!normalized) {
        throw new InvalidPhoneError();
      }
      return new Phone(normalized);
    }

    // Mantém retrocompatibilidade com números locais sem '+' validados via libphonenumber-js.
    const normalized = normalizePhoneE164(cleanPhone);
    if (!normalized) {
      throw new InvalidPhoneError();
    }

    return new Phone(cleanPhone);
  }

  public get value(): string {
    return this._value;
  }
}
