import { describe, expect, test } from "vitest";
import { startCloud } from "../src/api/join.ts";

describe("ui-startcloud-credentialed-url", () => {
  test("ui-startcloud-credentialed-url", () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ url: "https://user:pass@example.com/auth" }), { status: 200 })) as never;
    await expect(startCloud("/join")).resolves.toMatchObject({ ok: false, error: "unknown" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ url: "https://example.com/auth" }), { status: 200 })) as never;
    await expect(startCloud("/join")).resolves.toMatchObject({ ok: true, url: "https://example.com/auth" });
  });
});
