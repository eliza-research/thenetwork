import { describe, expect, test } from "vitest";
import { buildMockServicesEnv } from "../src/twin-env.ts";

describe("mock-twin-env-base-query", () => {
  test("mock-twin-env-base-query", () => {
    expect(buildMockServicesEnv("http://127.0.0.1:4900/?x=1").MOCK_SERVICES_URL).toBe("http://127.0.0.1:4900");
    expect(buildMockServicesEnv("http://127.0.0.1:4900").MOCK_SERVICES_URL).toBe("http://127.0.0.1:4900");
  });
});
