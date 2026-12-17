import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-pypi-token-suffix", () => {
  test("harness-isolated-env-pypi-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SNAKECHARM_PYPI_TOKEN: "x", VENOMFLASK_PYPI_TOKEN: "x", SCALELEDGER_PYPI_TOKEN: "x", FANGDRAWER_PYPI_TOKEN: "x", COILBASKET_PYPI_TOKEN: "x" }); expect(env.SNAKECHARM_PYPI_TOKEN).toBeUndefined(); expect(env.VENOMFLASK_PYPI_TOKEN).toBeUndefined(); expect(env.SCALELEDGER_PYPI_TOKEN).toBeUndefined(); expect(env.FANGDRAWER_PYPI_TOKEN).toBeUndefined(); expect(env.COILBASKET_PYPI_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PYPI_TOKEN: "x" }).NEW_VENDOR_PYPI_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PYPI_TOKENARY: "x" }).NEW_VENDOR_PYPI_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PYPI_TOKEN: "x" }).PYPI_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_pypi_token: "x" }).vendor_pypi_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPYPI_TOKEN: "x" }).MYPYPI_TOKEN).toBe("x");
  });
});
