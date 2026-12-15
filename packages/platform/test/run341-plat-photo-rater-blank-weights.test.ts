import { describe, expect, test } from "vitest";
import { photoRaterFromEnv } from "../src/photos.ts";

describe("plat-photo-rater-blank-weights", () => {
  test("plat-photo-rater-blank-weights", async () => {
    const env = { CLOUDFLARE_AI_TOKEN: "token", CLOUDFLARE_ACCOUNT_ID: "acct", CLEF_WEIGHTS_PATH: "   " };
    const out = await photoRaterFromEnv(env, { fetch: (async () => { throw new Error("unused"); }) as never, sleep: async () => {} });
    expect(out.status).toBe("on_placeholder");
    const bad = await photoRaterFromEnv({ ...env, CLEF_WEIGHTS_PATH: "weights.json" }, { readFile: async () => JSON.stringify({ version: "v1", placeholder: false, provenance: { fitter: " ", fittedAt: " " } }), sleep: async () => {} });
    expect(bad.status).toBe("refused_weights");
  });
});
