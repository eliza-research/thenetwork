import { describe, expect, test } from "vitest";
import { openPhotoCheck, answerPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-photoscheck-504", () => {
  test("ui-photoscheck-504", async () => {
    { const original = globalThis.fetch; globalThis.fetch = async () => new Response(JSON.stringify({ error: "gateway_timeout" }), { status: 504, headers: { "content-type": "application/json" } }); try { expect((await openPhotoCheck("tok")).opened.kind).toBe("CheckOpenUnreachable"); } finally { globalThis.fetch = original; } }
    { const original = globalThis.fetch; globalThis.fetch = async () => new Response(JSON.stringify({ error: "link_unavailable" }), { status: 404, headers: { "content-type": "application/json" } }); try { expect((await openPhotoCheck("tok")).opened.kind).toBe("CheckOpenGone"); } finally { globalThis.fetch = original; } }
  });
});
