import { describe, expect, it } from "vitest";
import { isValidPhoneE164, normalizePhoneE164 } from "./phone-e164.js";
import { Phone } from "../value-objects/phone.value-object.js";

describe("Shared phone validators (BR +55 and VE +58)", () => {
  it("normalizes and validates Venezuelan mobile numbers (+58)", () => {
    expect(normalizePhoneE164("+584121234567")).toBe("+584121234567");
    expect(normalizePhoneE164("+58 414-555-7890")).toBe("+584145557890");
    expect(normalizePhoneE164("584241234567")).toBe("+584241234567");
    expect(normalizePhoneE164("04121234567", "VE")).toBe("+584121234567");
    expect(isValidPhoneE164("+584161234567")).toBe(true);
    expect(Phone.create("+58 412 123 4567").value).toBe("+584121234567");
  });

  it("preserves Brazilian phone validation (+55) and rejects invalid numbers", () => {
    expect(normalizePhoneE164("+5511999990000")).toBe("+5511999990000");
    expect(isValidPhoneE164("123")).toBe(false);
    expect(() => Phone.create("123")).toThrow();
  });
});
