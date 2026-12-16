import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contributionHistoryRequest view/see", () => {
  test("view and see read the history like show, page included", () => {
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
    expect(contributionHistoryRequest("view my contribution history")).toBe(1);
    expect(contributionHistoryRequest("see my contribution history")).toBe(1);
    expect(contributionHistoryRequest("view my contribution history page 2")).toBe(2);
  });

  test("another member's history or deleting mine is not a read", () => {
    expect(contributionHistoryRequest("view your contribution history")).toBeUndefined();
    expect(contributionHistoryRequest("see your contribution history")).toBeUndefined();
    expect(contributionHistoryRequest("delete my contribution history")).toBeUndefined();
  });
});
