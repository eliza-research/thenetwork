import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { reviewLine } from "../web/review.tsx";
import type { Opp } from "../web/store.ts";

const line = (decision: string) => renderToStaticMarkup(
  <>{reviewLine({ review: { queuedAt: 0, deadline: 0, decision, reviewer: "token:maya" } } as unknown as Opp)}</>,
);

describe("reviewLine decisions", () => {
  test("only a rejection is labelled rejected", () => {
    expect(line("reject")).toContain("Rejected in review");
    expect(line("approve")).toContain("Approved by maya");
    expect(line("deferred")).toContain("Review decision: deferred");
    expect(line("deferred")).not.toContain("Rejected");
  });
});
