import { describe, expect, test } from "vitest";
import { photoScreenFromEnv } from "../src/photo-screen.ts";

const answers = Object.fromEntries(
  ["unsafe.sexual", "unsafe.minor", "unsafe.violence", "unsafe.hate", "unsafe.contact"]
    .map(id => [id, { noul: 0.1 }]),
);

describe("photo screen observer", () => {
  test("a throwing onCall does not discard an answered screen", async () => {
    const screen = photoScreenFromEnv(
      { CLOUDFLARE_AI_TOKEN: "test-token", CLOUDFLARE_ACCOUNT_ID: "test-account" },
      {
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { answers } }) }),
        onCall: () => { throw new Error("observer down"); },
      },
    );
    await expect(screen.screen({ bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" }, "ntwrk"))
      .resolves.toEqual({ kind: "answered", riskPerMille: 100 });
  });

  test("a throwing onCall does not mask an unanswered screen", async () => {
    const screen = photoScreenFromEnv(
      { CLOUDFLARE_AI_TOKEN: "test-token", CLOUDFLARE_ACCOUNT_ID: "test-account" },
      {
        fetch: async () => { throw new Error("network down"); },
        onCall: () => { throw new Error("observer down"); },
      },
    );
    await expect(screen.screen({ bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg" }, "ntwrk"))
      .resolves.toEqual({ kind: "unanswered" });
  });
});
