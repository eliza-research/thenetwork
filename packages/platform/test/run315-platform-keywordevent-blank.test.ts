import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { keywordEvent } from "../src/consent.ts";

describe("platform-keywordevent-blank", () => {
  test("platform-keywordevent-blank", () => {
    expect(() => keywordEvent("stop", "  ", APPS.slop, 0)).toThrow(/e164/);
    expect(() => keywordEvent("stop", "+12125550101", APPS.slop, Number.NaN)).toThrow(/finite/);
  });
});
