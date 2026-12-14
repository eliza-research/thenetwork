import { describe, expect, test } from "vitest";
import { mountTurnstile } from "../src/api/turnstile.ts";

describe("ui-turnstile-render-throws", () => {
  test("ui-turnstile-render-throws", () => {
    // stub script load so window.turnstile.render throws; then mount
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});
