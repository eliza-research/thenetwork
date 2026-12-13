import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contribution history courtesy", () => {
  test("please, thanks and doubled spaces keep the request and its page", () => {
    expect(contributionHistoryRequest("show my contribution history please")).toBe(1);
    expect(contributionHistoryRequest("please show  my contribution history page 2")).toBe(2);
    expect(contributionHistoryRequest("what have i contributed, thanks")).toBe(1);
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
  });
});
