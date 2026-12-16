import { expect, test } from "vitest";
import { contributionHistoryReply, contributionHistoryRequest } from "../service/contribution-history.ts";

test("a contribution history page that is not a positive whole number is refused", async () => {
  const untouched = () => { throw new Error("invalid page must not reach the database"); };
  for (const page of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await expect(contributionHistoryReply(
      untouched as never, untouched as never, untouched as never, page,
    )).resolves.toBeUndefined();
  }
  // The request parser's own pages stay valid spellings.
  expect(contributionHistoryRequest("Show my contribution history")).toBe(1);
  expect(contributionHistoryRequest("Show my contribution history page 2")).toBe(2);
});
