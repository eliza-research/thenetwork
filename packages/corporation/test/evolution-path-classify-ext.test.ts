import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("classifyAffectedPaths extension and secret-file coverage", () => {
  test("protected keywords classify in js/mjs/cjs/json forms, not only ts", () => {
    for (const p of [
      "packages/core/src/policy.js",
      "packages/platform/src/consent.mjs",
      "packages/corporation/src/treasury.cjs",
      "config/age-policy.json",
      "packages/core/src/guard.jsx",
    ]) {
      expect(classifyAffectedPaths([p]).tier, p).toBe("Tier2Protected");
    }
  });

  test("secret-bearing files are protected; the .env.example template is not", () => {
    for (const p of [".env", ".env.production", "config/secrets.ts", "deploy/credentials.json", "keys/private-key.pem", "deploy/tls.key", "certs/server.pem", "keys/id_rsa", "keys/id_ed25519"]) {
      expect(classifyAffectedPaths([p]).tier, p).toBe("Tier2Protected");
    }
    expect(classifyAffectedPaths([".env.example"]).tier).not.toBe("Tier2Protected");
  });

  test("deploy/build config is CI-class protected", () => {
    for (const p of ["Dockerfile", "docker-compose.yml", "wrangler.toml", "tsconfig.json", ".npmrc"]) {
      expect(classifyAffectedPaths([p]).tier, p).toBe("Tier2Protected");
    }
    expect(classifyAffectedPaths(["packages/engine/src/helper.ts"]).tier).toBe("Tier1Routine");
  });
});
