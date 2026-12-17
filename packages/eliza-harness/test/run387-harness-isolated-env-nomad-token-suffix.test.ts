import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-nomad-token-suffix", () => {
  test("harness-isolated-env-nomad-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CARAVANROUTE_NOMAD_TOKEN: "x", DESERTWELL_NOMAD_TOKEN: "x", STEPPEMAP_NOMAD_TOKEN: "x", OASISLEDGER_NOMAD_TOKEN: "x", DUNECOMPASS_NOMAD_TOKEN: "x" }); expect(env.CARAVANROUTE_NOMAD_TOKEN).toBeUndefined(); expect(env.DESERTWELL_NOMAD_TOKEN).toBeUndefined(); expect(env.STEPPEMAP_NOMAD_TOKEN).toBeUndefined(); expect(env.OASISLEDGER_NOMAD_TOKEN).toBeUndefined(); expect(env.DUNECOMPASS_NOMAD_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_NOMAD_TOKEN: "x" }).NEW_VENDOR_NOMAD_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_NOMAD_TOKENARY: "x" }).NEW_VENDOR_NOMAD_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", NOMAD_TOKEN: "x" }).NOMAD_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_nomad_token: "x" }).vendor_nomad_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYNOMAD_TOKEN: "x" }).MYNOMAD_TOKEN).toBe("x");
  });
});
