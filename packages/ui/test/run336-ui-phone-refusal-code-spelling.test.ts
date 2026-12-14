import { describe, expect, test } from "vitest";
import { confirmNumberChange, startNumberChange } from "../src/api/phone.ts";

describe("ui-phone-refusal-code-spelling", () => {
  test("ui-phone-refusal-code-spelling", async () => {
    (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 400, headers: { get: () => null }, json: async () => ({ error: " INVALID_PHONE " }) }); expect((await startNumberChange("+12125550199")).answer).toBe("PhoneStartInvalidPhone");
    (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 409, headers: { get: () => null }, json: async () => ({ error: "Number_In_Use" }) }); expect((await confirmNumberChange("123456")).answer).toBe("PhoneConfirmNumberInUse");
  });
});
