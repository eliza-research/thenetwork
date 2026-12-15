import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-more-voice-keys", () => {
  test("harness-isolated-env-more-voice-keys", () => {
    for (const k of ["CARTESIA_API_KEY", "PLAYHT_API_KEY", "MURF_API_KEY", "RESEMBLE_API_KEY", "LOVO_API_KEY"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["CARTESIA_API_KEY", "PLAYHT_API_KEY", "MURF_API_KEY", "RESEMBLE_API_KEY", "LOVO_API_KEY"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["CARTESIA_API_KEY", "PLAYHT_API_KEY", "MURF_API_KEY", "RESEMBLE_API_KEY", "LOVO_API_KEY"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
