import { describe, expect, test } from "vitest";
import { photoScreenFromEnv } from "../src/photo-screen.ts";

describe("plat-photoscreen-empty-image", () => {
  test("plat-photoscreen-empty-image", async () => {
    let calls = 0; const screen = photoScreenFromEnv({ CLOUDFLARE_AI_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" }, { fetch: (async () => { calls++; throw new Error("down"); }) as never });
    expect(await screen.screen({ bytes: new Uint8Array(0), contentType: "image/jpeg" }, "slop")).toEqual({ kind: "unusable" }); expect(calls).toBe(0);
    expect(await screen.screen({ bytes: new Uint8Array([1]), contentType: "image/jpeg" }, "slop")).toEqual({ kind: "unanswered" }); expect(calls).toBe(1);
  });
});
