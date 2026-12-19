import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ReviewActions } from "../src/components/console/ReviewCard.tsx";

const base = {
  ctl: { cardKey: "opp-1", revision: 1, mode: "IdleReview" as const, noteNeeded: false },
  reasons: [{ code: "other", label: "Other" }],
  swaps: [{ id: "m2", name: "Jon" }],
  alternates: 1,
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
  test("a blank approve block does not block approval", () => {
    const html = renderToStaticMarkup(<ReviewActions {...base} approveBlock="   " />);
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('title="Approve (a)"');
  });

  test("a real approve block still blocks approval", () => {
    const html = renderToStaticMarkup(<ReviewActions {...base} approveBlock="No score yet" />);
    expect(html).toContain('disabled=""');
    expect(html).toContain('title="No score yet"');
  });
});
