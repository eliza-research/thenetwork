// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { initial } from "../../core/src/generated/staffReview.ts";
import { ReviewActions } from "../src/components/console/ReviewCard.tsx";

const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const previous = environment.IS_REACT_ACT_ENVIRONMENT;
let root: Root | undefined;
function show(node: ReactNode) {
  act(() => { root?.unmount(); });
  document.body.replaceChildren();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => { root?.render(node); });
  return host;
}
beforeAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { act(() => { root?.unmount(); }); root = undefined; document.body.replaceChildren(); });
afterAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = previous; });

const base = {
  ctl: { ...initial, cardKey: "opp-1", mode: "RerollReview" as const },
  reasons: [],
  swaps: [{ id: "m2", name: "Jon" }],
  edits: [],
  plan: "",
  note: "",
  onNoteChange: () => {},
  onEditChange: () => {},
  onPlanChange: () => {},
  onApprove: () => {},
  onToggleMode: () => {},
  onLeaveMode: () => {},
  onReject: () => {},
  onReroll: () => {},
};
it("reads a NaN or negative alternate count as no alternates", () => {
  expect(show(<ReviewActions {...base} alternates={Number.NaN} />).textContent).toContain("No alternates");
  expect(show(<ReviewActions {...base} alternates={-2} />).textContent).not.toContain("-2");
});
it("still shows a real alternate count", () => {
  expect(show(<ReviewActions {...base} alternates={2} />).textContent).toContain("2 alternates");
});
