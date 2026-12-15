import { describe, expect, test } from "vitest";
import { photoScreenFromEnv } from "../src/photo-screen.ts";

describe("plat-photo-screen-content-type", () => {
  test("plat-photo-screen-content-type", async () => {
    let calls = 0;
    const answers = Object.fromEntries(["unsafe.sexual", "unsafe.minor", "unsafe.violence", "unsafe.hate", "unsafe.contact"].map(id => [id, { noul: 0 }]));
    const fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ success: true, result: { answers } }) }; };
    const screen = photoScreenFromEnv({ CLOUDFLARE_AI_TOKEN: "tok", CLOUDFLARE_ACCOUNT_ID: "acct" }, { fetch: fetch as never });
    expect(await screen.screen({ bytes: new Uint8Array([1]), contentType: "text/html" as never }, "slop")).toEqual({ kind: "unusable" });
    expect(calls).toBe(0);
    expect(await screen.screen({ bytes: new Uint8Array([1]), contentType: "image/png" }, "slop")).toEqual({ kind: "answered", riskPerMille: 0 });
  });
});
