import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-observability-keys", () => {
  test("harness-isolated-env-observability-keys", () => {
    const keys = ["DD_API_KEY", "DATADOG_API_KEY", "NEW_RELIC_LICENSE_KEY", "GRAFANA_API_KEY", "OPSGENIE_API_KEY"];
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    const savedControl = process.env.RUN369_CONTROL;
    for (const key of keys) process.env[key] = "caller-value";
    process.env.RUN369_CONTROL = "kept";
    const env = isolatedEnv();
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedControl === undefined) delete process.env.RUN369_CONTROL;
    else process.env.RUN369_CONTROL = savedControl;
    for (const key of keys) expect(env[key]).toBeUndefined();
    expect(env.RUN369_CONTROL).toBe("kept");
  });
});
