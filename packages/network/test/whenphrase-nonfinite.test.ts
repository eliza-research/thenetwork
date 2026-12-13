import { describe, expect, it } from "vitest";
import { whenPhrase } from "../src/copy.ts";

describe("whenPhrase non-finite time", () => {
  it("falls back instead of throwing", () => {
    expect(whenPhrase(Number.NaN)).toBe("soon");
    expect(whenPhrase(Number.POSITIVE_INFINITY)).toBe("soon");
  });
  it("controls: a real time still phrases", () => {
    expect(whenPhrase(Date.UTC(2026, 11, 17, 0, 0))).toContain("Wednesday");
  });
});
