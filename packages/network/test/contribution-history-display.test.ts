import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contributionHistoryRequest display", () => {
  test("display reads the history like show, page included", () => {
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
    expect(contributionHistoryRequest("display my contribution history")).toBe(1);
    expect(contributionHistoryRequest("display my contribution history page 2")).toBe(2);
  });

  test("another member's history or deleting mine is not a read", () => {
    expect(contributionHistoryRequest("display your contribution history")).toBeUndefined();
    expect(contributionHistoryRequest("delete my contribution history")).toBeUndefined();
  });
});
