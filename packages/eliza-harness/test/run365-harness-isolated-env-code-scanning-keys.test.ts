import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-code-scanning-keys", () => {
  test("harness-isolated-env-code-scanning-keys", () => {
    const env = isolatedEnv({ SNYK_TOKEN: "x", SONAR_TOKEN: "x", CODECOV_TOKEN: "x", SEMGREP_APP_TOKEN: "x", GITGUARDIAN_API_KEY: "x", KEEP_ME: "yes" }); expect(env["SNYK_TOKEN"]).toBeUndefined(); expect(env["SONAR_TOKEN"]).toBeUndefined(); expect(env["CODECOV_TOKEN"]).toBeUndefined(); expect(env["SEMGREP_APP_TOKEN"]).toBeUndefined(); expect(env["GITGUARDIAN_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
