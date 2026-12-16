import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-seed-phrase-suffix", () => {
  test("harness-isolated-env-seed-phrase-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CIPHER_SEED_PHRASE: "x", ENIGMA_SEED_PHRASE: "x", SCRAMBLE_SEED_PHRASE: "x", CODEBOOK_SEED_PHRASE: "x", KEYRING_SEED_PHRASE: "x" }); expect(env.CIPHER_SEED_PHRASE).toBeUndefined(); expect(env.ENIGMA_SEED_PHRASE).toBeUndefined(); expect(env.SCRAMBLE_SEED_PHRASE).toBeUndefined(); expect(env.CODEBOOK_SEED_PHRASE).toBeUndefined(); expect(env.KEYRING_SEED_PHRASE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SEED_PHRASE: "x" }).NEW_VENDOR_SEED_PHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SEED_PHRASEARY: "x" }).NEW_VENDOR_SEED_PHRASEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SEED_PHRASE: "x" }).SEED_PHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_seed_phrase: "x" }).vendor_seed_phrase).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSEED_PHRASE: "x" }).MYSEED_PHRASE).toBe("x");
  });
});
