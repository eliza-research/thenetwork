import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("platform-turnstile-blank-hostname", () => {
  test("platform-turnstile-blank-hostname", () => {
    const fetchFn = async () => ({ ok: true, json: async () => ({ success: true, hostname: "" }) }) as never;
    const v = new CloudflareTurnstile("secret", fetchFn);
    await expect(v.verify("tok", "1.2.3.4", [""])).resolves.toBe(false);
  });
});
