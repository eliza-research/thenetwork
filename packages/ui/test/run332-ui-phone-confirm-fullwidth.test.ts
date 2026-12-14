import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { confirmNumberChange } from "../src/api/phone.ts";

describe("ui-phone-confirm-fullwidth", () => {
  test("ui-phone-confirm-fullwidth", async () => {
    let sent = ""; vi.stubGlobal("fetch", async (_path: string, init: { body: string }) => { sent = init.body; return { status: 200, headers: { get: () => null }, json: async () => ({ phoneMasked: "(•••) •••-0147" }) }); const answer = await confirmNumberChange("１２３４５６"); expect(answer.answer).toBe("PhoneConfirmMoved"); expect(JSON.parse(sent).code).toBe("123456");
    let sent2 = ""; vi.stubGlobal("fetch", async (_path: string, init: { body: string }) => { sent2 = init.body; return { status: 400, headers: { get: () => null }, json: async () => ({ error: "invalid_code" }) }); const answer2 = await confirmNumberChange("123456"); expect(answer2.answer).toBe("PhoneConfirmInvalidCode"); expect(JSON.parse(sent2).code).toBe("123456");
  });
});
