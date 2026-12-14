import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contributionHistoryRequest show my contributions", () => {
  test("the contributions form reads like the contribution history form, with its page", () => {
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
    expect(contributionHistoryRequest("show my contributions")).toBe(1);
    expect(contributionHistoryRequest("list me my contributions page 2")).toBe(2);
  });

  test("another member's contributions or a page zero is not the request", () => {
    expect(contributionHistoryRequest("show his contributions")).toBeUndefined();
    expect(contributionHistoryRequest("show my contributions page 0")).toBeUndefined();
  });
});
