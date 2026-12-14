import { describe, expect, test } from "vitest";
import { contributionHistoryRequest } from "../service/contribution-history.ts";

describe("contributionHistoryRequest spacing", () => {
  test("repeated spaces do not void the request", () => {
    expect(contributionHistoryRequest("show  my   contribution history")).toBe(1);
    expect(contributionHistoryRequest("show my contribution  history page  2")).toBe(2);
  });
  test("a plain request still parses", () => {
    expect(contributionHistoryRequest("show my contribution history")).toBe(1);
  });
});
