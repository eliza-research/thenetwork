import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-more-crm-keys", () => {
  test("harness-isolated-env-more-crm-keys", () => {
    for (const k of ["PIPEDRIVE_API_TOKEN", "CLOSE_API_KEY", "COPPER_API_KEY", "FRESHSALES_API_KEY", "ZOHO_CRM_ACCESS_TOKEN"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["PIPEDRIVE_API_TOKEN", "CLOSE_API_KEY", "COPPER_API_KEY", "FRESHSALES_API_KEY", "ZOHO_CRM_ACCESS_TOKEN"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["PIPEDRIVE_API_TOKEN", "CLOSE_API_KEY", "COPPER_API_KEY", "FRESHSALES_API_KEY", "ZOHO_CRM_ACCESS_TOKEN"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
