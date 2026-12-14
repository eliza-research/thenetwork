import { describe, expect, test } from "vitest";
import { mountTurnstile } from "../src/api/turnstile.ts";

describe("ui-turnstile-blank-sitekey", () => {
  test("ui-turnstile-blank-sitekey", () => {
    let failed = 0; const remove = mountTurnstile(document.createElement("div"), "   ", { onPassed: () => {}, onFailed: () => { failed++; }, onExpired: () => {} }); expect(failed).toBe(1); expect(() => remove()).not.toThrow();
  });
});
