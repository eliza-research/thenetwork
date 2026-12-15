import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-queue-secrets", () => {
  test("harness-isolated-env-queue-secrets", () => {
    for (const k of ["RABBITMQ_DEFAULT_PASS", "KAFKA_SASL_PASSWORD", "NATS_TOKEN", "REDIS_PASSWORD", "MEMCACHED_PASSWORD"]) process.env[k] = "secret"; process.env.RUN362_KEEP_ME = "keep";
    const env = isolatedEnv();
    for (const k of ["RABBITMQ_DEFAULT_PASS", "KAFKA_SASL_PASSWORD", "NATS_TOKEN", "REDIS_PASSWORD", "MEMCACHED_PASSWORD"]) expect(env[k]).toBeUndefined();
    expect(env.RUN362_KEEP_ME).toBe("keep");
    for (const k of ["RABBITMQ_DEFAULT_PASS", "KAFKA_SASL_PASSWORD", "NATS_TOKEN", "REDIS_PASSWORD", "MEMCACHED_PASSWORD"]) delete process.env[k]; delete process.env.RUN362_KEEP_ME;
  });
});
