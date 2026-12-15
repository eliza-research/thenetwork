import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-search-keys", () => {
  test("harness-isolated-env-search-keys", () => {
    for (const k of ["TYPESENSE_API_KEY", "MEILISEARCH_API_KEY", "ELASTICSEARCH_API_KEY", "OPENSEARCH_INITIAL_ADMIN_PASSWORD", "SOLR_AUTHENTICATION_OPTS"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["TYPESENSE_API_KEY", "MEILISEARCH_API_KEY", "ELASTICSEARCH_API_KEY", "OPENSEARCH_INITIAL_ADMIN_PASSWORD", "SOLR_AUTHENTICATION_OPTS"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["TYPESENSE_API_KEY", "MEILISEARCH_API_KEY", "ELASTICSEARCH_API_KEY", "OPENSEARCH_INITIAL_ADMIN_PASSWORD", "SOLR_AUTHENTICATION_OPTS"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
