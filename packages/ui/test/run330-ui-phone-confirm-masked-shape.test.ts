import { describe, expect, test } from "vitest";
import { confirmNumberChange } from "../src/api/phone.ts";

describe("ui-phone-confirm-masked-shape", () => {
  test("ui-phone-confirm-masked-shape", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ phoneMasked: "   " }), { status: 200 })) as never; await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved" }); globalThis.fetch = (async () => new Response(JSON.stringify({ phoneMasked: "(•••) •••-0132\u202Eevil" }), { status: 200 })) as never; await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ phoneMasked: " (•••) •••-0132 " }), { status: 200 })) as never; await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved", phoneMasked: "(•••) •••-0132" });
  });
});
