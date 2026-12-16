import { describe, expect, test } from "vitest";
import { resolveRouterTurnstileScriptUrl } from "./router.ts";

const url = "http://127.0.0.1:8787/turnstile/v0/api.js";

describe("router turnstile script env", () => {
  test("a padded or capitalised production NODE_ENV still refuses the dev script", () => {
    expect(resolveRouterTurnstileScriptUrl({ PLATFORM_ENV: "dev", NODE_ENV: " Production ", TURNSTILE_SCRIPT_URL: url })).toBe("");
  });

  test("a padded dev PLATFORM_ENV still names dev", () => {
    expect(resolveRouterTurnstileScriptUrl({ PLATFORM_ENV: " dev ", NODE_ENV: "development", TURNSTILE_SCRIPT_URL: url })).toBe(url);
  });
});
