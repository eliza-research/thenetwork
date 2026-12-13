import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern something felt wrong", () => {
  test("concern something felt wrong", () => {
    expect(checkInConcern("Something felt wrong")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
