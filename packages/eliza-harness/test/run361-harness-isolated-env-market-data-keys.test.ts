import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-market-data-keys", () => {
  test("harness-isolated-env-market-data-keys", () => {
    for (const k of ["ALPHA_VANTAGE_API_KEY", "POLYGON_API_KEY", "FINNHUB_API_KEY", "TWELVE_DATA_API_KEY", "FMP_API_KEY"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["ALPHA_VANTAGE_API_KEY", "POLYGON_API_KEY", "FINNHUB_API_KEY", "TWELVE_DATA_API_KEY", "FMP_API_KEY"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["ALPHA_VANTAGE_API_KEY", "POLYGON_API_KEY", "FINNHUB_API_KEY", "TWELVE_DATA_API_KEY", "FMP_API_KEY"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
