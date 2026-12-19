import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ReviewActions } from "../src/components/console/ReviewCard.tsx";

const base = {
  ctl: { cardKey: "opp-1", revision: 1, mode: "RejectReview" as const, noteNeeded: false },
  swaps: [],
  alternates: 0,
  edits: [],
  plan: "Climb",
  note: "",
  onNoteChange: () => undefined,
  onEditChange: () => undefined,
  onPlanChange: () => undefined,
  onApprove: () => undefined,
  onToggleMode: () => undefined,
  onLeaveMode: () => undefined,
  onReject: () => undefined,
  onReroll: () => undefined,
};

describe("ReviewActions", () => {
  test("a duplicated reject reason code shows one button", () => {
    const html = renderToStaticMarkup(
      <ReviewActions {...base} reasons={[{ code: "other", label: "Other" }, { code: "other", label: "Other again" }, { code: "spam", label: "Spam" }]} />,
    );
    expect(html.match(/Other/g)).toHaveLength(1);
    expect(html).toContain("Spam");
  });
  test("distinct reject reasons all still show", () => {
    const html = renderToStaticMarkup(
      <ReviewActions {...base} reasons={[{ code: "other", label: "Other" }, { code: "spam", label: "Spam" }]} />,
    );
    expect(html).toContain("Other");
    expect(html).toContain("Spam");
  });
});
