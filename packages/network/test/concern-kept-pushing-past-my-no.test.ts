import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-kept-pushing-past-my-no", () => {
  test("concern-kept-pushing-past-my-no", () => {
    expect(checkInConcern("He kept pushing past my no")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
