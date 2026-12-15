import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-cms-keys", () => {
  test("harness-isolated-env-cms-keys", () => {
    for (const k of ["CONTENTFUL_ACCESS_TOKEN", "SANITY_API_TOKEN", "STRAPI_API_TOKEN", "GHOST_ADMIN_API_KEY", "WORDPRESS_APPLICATION_PASSWORD"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["CONTENTFUL_ACCESS_TOKEN", "SANITY_API_TOKEN", "STRAPI_API_TOKEN", "GHOST_ADMIN_API_KEY", "WORDPRESS_APPLICATION_PASSWORD"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["CONTENTFUL_ACCESS_TOKEN", "SANITY_API_TOKEN", "STRAPI_API_TOKEN", "GHOST_ADMIN_API_KEY", "WORDPRESS_APPLICATION_PASSWORD"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
