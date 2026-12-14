import { describe, expect, test } from "vitest";
import { confirmNumberChange } from "../src/api/phone.ts";

describe("ui-phone-confirm-code-spaces", () => {
  test("ui-phone-confirm-code-spaces", async () => {
    let sent = ""; globalThis.fetch = (async (_url: string, init: { body: string }) => { sent = init.body; return new Response(JSON.stringify({ phoneMasked: "(•••) •••-0132" }), { status: 200 }); }) as never;
    await expect(confirmNumberChange("123 456")).resolves.toMatchObject({ answer: "PhoneConfirmMoved" }); expect(JSON.parse(sent)).toEqual({ code: "123456" });
    await confirmNumberChange("\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16"); expect(JSON.parse(sent)).toEqual({ code: "123456" });
  });
});
