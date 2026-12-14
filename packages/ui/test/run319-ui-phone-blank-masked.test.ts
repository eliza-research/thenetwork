import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { confirmNumberChange } from "../src/api/phone.ts";

describe("ui-phone-blank-masked", () => {
  test("ui-phone-blank-masked", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ phoneMasked: "  " }), { status: 200 }));
    await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved" });
  });
});
