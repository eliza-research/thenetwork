import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-credential-agents", () => {
  test("harness-isolated-env-credential-agents", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); for (const key of ["SSH_AUTH_SOCK", "GNUPGHOME", "AWS_SECRET_ACCESS_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "KUBECONFIG", "DOCKER_CONFIG", "_API_KEY", "_TOKEN"]) expect(source).toContain(key);
    expect(source).toContain("env.CI");
  });
});
