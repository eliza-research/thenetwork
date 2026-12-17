import { describe, expect, test } from "vitest";
import { openHoldings } from "../src/api/photosMine.ts";

describe("ui-photosmine-504", () => {
  test("ui-photosmine-504", async () => {
    { const original = globalThis.fetch; globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "gateway_timeout" }), { status: 504, headers: { "content-type": "application/json" } })); try { expect((await openHoldings("tok")).answer.kind).toBe("OpenUnreachable"); } finally { globalThis.fetch = original; } }
    { const original = globalThis.fetch; globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "link_expired" }), { status: 410, headers: { "content-type": "application/json" } })); try { expect((await openHoldings("tok")).answer.kind).toBe("OpenTimedOut"); } finally { globalThis.fetch = original; } }
  });
});
