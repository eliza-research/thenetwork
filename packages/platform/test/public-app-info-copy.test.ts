import { describe, expect, test } from "vitest";
import { APPS, publicAppInfo } from "../src/apps.ts";

describe("publicAppInfo consent copy", () => {
  test("mutating returned consent does not rewrite the canonical wording", () => {
    const original = APPS.love.consent.text;
    const info = publicAppInfo(APPS.love);
    info.consent.text = "mutated";
    info.consent.version = "mutated";
    expect(APPS.love.consent.text).toBe(original);
    expect(publicAppInfo(APPS.love).consent.text).toBe(original);
  });
});
