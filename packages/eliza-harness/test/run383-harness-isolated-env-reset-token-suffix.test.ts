import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-reset-token-suffix", () => {
  test("harness-isolated-env-reset-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ETCHASKETCH_RESET_TOKEN: "x", SANDTIMER_RESET_TOKEN: "x", HOURGLASS_RESET_TOKEN: "x", STOPWATCH_RESET_TOKEN: "x", METRONOME_RESET_TOKEN: "x" }); expect(env.ETCHASKETCH_RESET_TOKEN).toBeUndefined(); expect(env.SANDTIMER_RESET_TOKEN).toBeUndefined(); expect(env.HOURGLASS_RESET_TOKEN).toBeUndefined(); expect(env.STOPWATCH_RESET_TOKEN).toBeUndefined(); expect(env.METRONOME_RESET_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RESET_TOKEN: "x" }).NEW_VENDOR_RESET_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RESET_TOKENARY: "x" }).NEW_VENDOR_RESET_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", RESET_TOKEN: "x" }).RESET_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_reset_token: "x" }).vendor_reset_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYRESET_TOKEN: "x" }).MYRESET_TOKEN).toBe("x");
  });
});
