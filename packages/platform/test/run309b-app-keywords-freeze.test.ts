import { describe, expect, test } from "vitest";
import { APP_KEYWORDS } from "../src/apps.ts";

describe("app keywords", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(APP_KEYWORDS)).toBe(true);
    expect(Object.isFrozen(APP_KEYWORDS.slop)).toBe(true);
  });
});
