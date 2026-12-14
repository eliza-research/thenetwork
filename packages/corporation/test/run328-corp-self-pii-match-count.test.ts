import { describe, expect, test } from "vitest";
import { countSignalPiiMatches } from "../src/self-evolution.ts";

describe("corp-self-pii-match-count", () => {
  test("corp-self-pii-match-count", () => {
    expect(countSignalPiiMatches(["mail a@example.com or b@example.com"])).toBe(2);
    expect(countSignalPiiMatches(["no personal data here"])).toBe(0); expect(countSignalPiiMatches(["mail a@example.com"])).toBe(1);
  });
});
