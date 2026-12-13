import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contribution history spelled page", () => {
  test("a page number written as a word reads as that page", () => {
    expect(contributionHistoryRequest("show my contribution history page two")).toBe(2);
    expect(contributionHistoryRequest("show my contribution history page Ten")).toBe(10);
    expect(contributionHistoryRequest("show my contribution history page 3")).toBe(3);
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
  });
});
