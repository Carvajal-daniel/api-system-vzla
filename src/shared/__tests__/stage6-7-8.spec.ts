import { describe, expect, it } from "vitest";
import { normalizePhoneE164 } from "../utils/phone-e164.js";

describe("Etapas 6, 7 e 8 — Validações de Contrato e E.164", () => {
  it("normalizes opportunity drawer numbers without truncating the 9th digit", () => {
    expect(normalizePhoneE164("+5585921842910")).toBe("+5585921842910");
    expect(normalizePhoneE164("85921842910")).toBe("+5585921842910");
    expect(normalizePhoneE164("558532221111")).toBe("+558532221111");
  });
});
