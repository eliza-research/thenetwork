import { describe, expect, test } from "vitest";
import { photoScreenFromEnv } from "../src/photo-screen.ts";

describe("photo screen image size guard", () => {
  test("an empty image is unusable and never reaches the model", async () => {
    let calls = 0;
    const screen = photoScreenFromEnv(
      { CLOUDFLARE_AI_TOKEN: "token", CLOUDFLARE_ACCOUNT_ID: "account" },
      {
        fetch: async () => {
          calls++;
          return { ok: false, status: 500, json: async () => ({}) };
        },
      },
    );
    const result = await screen.screen({ bytes: new Uint8Array(0), contentType: "image/jpeg" }, "slop");
    expect(result).toEqual({ kind: "unusable" });
    expect(calls).toBe(0);
  });

  test("an oversized image stays unusable and never reaches the model", async () => {
    let calls = 0;
    const screen = photoScreenFromEnv(
      { CLOUDFLARE_AI_TOKEN: "token", CLOUDFLARE_ACCOUNT_ID: "account" },
      {
        fetch: async () => {
          calls++;
          return { ok: false, status: 500, json: async () => ({}) };
        },
      },
    );
    const result = await screen.screen({ bytes: new Uint8Array(4_194_305), contentType: "image/jpeg" }, "slop");
    expect(result).toEqual({ kind: "unusable" });
    expect(calls).toBe(0);
  });
});
