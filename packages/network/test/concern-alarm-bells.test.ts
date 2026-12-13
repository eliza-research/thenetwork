import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern alarm bells", () => {
  test("concern alarm bells", () => {
    expect(checkInConcern("Alarm bells were ringing")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
