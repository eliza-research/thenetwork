import { describe, expect, test } from "vitest";
import { jsonLogger } from "./backend.ts";

describe("log secret key spellings", () => {
  test("camelCase and hyphenated secret keys are dropped like snake_case ones", () => {
    const lines: string[] = [];
    jsonLogger(line => lines.push(line)).info("provider reply", {
      route: "/oauth/token",
      accessToken: "synthetic-access-value",
      refreshToken: "synthetic-refresh-value",
      apiKey: "synthetic-api-value",
      "x-api-key": "synthetic-header-value",
      password: "synthetic-password-value",
      clientSecret: "synthetic-client-value",
      phoneNumber: "+15550100123",
      nested: { otpCode: "synthetic-otp-value", codeVerifier: "synthetic-pkce-value", tokenType: "Bearer" },
    });
    expect(lines[0]).not.toMatch(/synthetic-|15550100123/);
    const output = JSON.parse(lines[0]!);
    expect(output.route).toBe("/oauth/token");
    expect(output.nested).toEqual({ tokenType: "Bearer" });
  });

  test("ordinary fields that merely contain a secret word are kept", () => {
    const lines: string[] = [];
    jsonLogger(line => lines.push(line)).info("counts", { tokenCount: 3, codeCount: 2, secretRotationDays: 30 });
    const output = JSON.parse(lines[0]!);
    expect(output.tokenCount).toBe(3);
    expect(output.codeCount).toBe(2);
    expect(output.secretRotationDays).toBe(30);
  });
});
