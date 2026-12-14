import { describe, expect, test } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

describe("ui-stepcall-code-normalise", () => {
  test("ui-stepcall-code-normalise", () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: " Turnstile " }), { status: 400 })) as never;
    await expect(stepCall("/api/auth/otp/start", { method: "POST", json: {} })).resolves.toMatchObject({ reached: true, status: 400, code: "turnstile" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "link_expired" }), { status: 410 })) as never;
    await expect(stepCall("/api/photos/page/open", { method: "POST", json: {} })).resolves.toMatchObject({ code: "link_expired" });
  });
});
