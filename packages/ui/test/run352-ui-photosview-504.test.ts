import { describe, expect, test } from "vitest";
import { openPhotoView, reportPhotoView } from "../src/api/photosView.ts";

describe("ui-photosview-504", () => {
  test("ui-photosview-504", async () => {
    { const original = globalThis.fetch; globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "gateway_timeout" }), { status: 504, headers: { "content-type": "application/json" } })); try { expect((await openPhotoView("tok")).answer.kind).toBe("OpenUnreachable"); expect(await reportPhotoView("tok")).toBe("ReportUnreachable"); } finally { globalThis.fetch = original; } }
    { const original = globalThis.fetch; globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "link_unavailable" }), { status: 404, headers: { "content-type": "application/json" } })); try { expect((await openPhotoView("tok")).answer.kind).toBe("OpenReplaced"); } finally { globalThis.fetch = original; } }
  });
});
