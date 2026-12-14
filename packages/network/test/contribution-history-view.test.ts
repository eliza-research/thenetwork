import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contributionHistoryRequest view and see", () => {
  test("view and see read the history like show and list", () => {
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
    expect(contributionHistoryRequest("view my contribution history")).toBe(1);
    expect(contributionHistoryRequest("see my contribution history page 2")).toBe(2);
    expect(contributionHistoryRequest("view me my contribution history")).toBe(1);
  });

  test("another member's history or deleting it is not a read", () => {
    expect(contributionHistoryRequest("view your contribution history")).toBeUndefined();
    expect(contributionHistoryRequest("delete my contribution history")).toBeUndefined();
  });
});
