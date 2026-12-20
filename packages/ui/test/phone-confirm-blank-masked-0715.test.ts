import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmNumberChange } from "../src/api/phone.ts";

const jsonAnswer = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("phone change confirmation", () => {
  it("a blank masked number is omitted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ phoneMasked: "   " })));
    await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved" });
  });
  it("a real masked number is shown trimmed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ phoneMasked: "  +1 \u2022\u2022\u2022-\u2022\u2022\u2022-0101  " })));
    await expect(confirmNumberChange("123456")).resolves.toEqual({ answer: "PhoneConfirmMoved", phoneMasked: "+1 \u2022\u2022\u2022-\u2022\u2022\u2022-0101" });
  });
});
