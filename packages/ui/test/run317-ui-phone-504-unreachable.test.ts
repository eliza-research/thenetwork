import { describe, expect, test } from "vitest";
import { startNumberChange } from "../src/api/phone.ts";

describe("ui-phone-504-unreachable", () => {
  test("ui-phone-504-unreachable", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "gateway_timeout" }), { status: 504, headers: { "content-type": "application/json" } }));
    expect((await startNumberChange("+12125550147")).answer).toBe("PhoneStartUnreachable");
  });
});
