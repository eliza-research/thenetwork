import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

describe("platform-boot-blank-turnstile-database", () => {
  test("platform-boot-blank-turnstile-database", () => {
    const env = { PLATFORM_ENV: "production", TURNSTILE_SECRET_KEY: "   ", DATABASE_URL: "   " } as never;
    const problems = bootConfigProblems(env);
    expect(problems).toContain("TURNSTILE_SECRET_KEY");
    expect(problems).toContain("NETWORK_DATABASE_URL or DATABASE_URL");
  });
});
