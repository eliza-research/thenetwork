import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contributionHistoryRequest typed variants", () => {
  test("a courtesy word reads like the bare request", () => {
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
    expect(contributionHistoryRequest("show my contribution history please")).toBe(1);
    expect(contributionHistoryRequest("please show my contribution history")).toBe(1);
    expect(contributionHistoryRequest("show my contribution history page 2, thanks")).toBe(2);
    expect(contributionHistoryRequest("what have i contributed?")).toBe(1);
  });

  test("someone else's history or a bad page is not the request", () => {
    expect(contributionHistoryRequest("show his contribution history please")).toBeUndefined();
    expect(contributionHistoryRequest("show my contribution history page 0 please")).toBeUndefined();
  });
});
