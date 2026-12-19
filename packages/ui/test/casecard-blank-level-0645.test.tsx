// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { initial } from "../../core/src/generated/consoleWorkspace.ts";
import { CaseCard } from "../src/components/console/CaseCard.tsx";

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
  row: { ...initial.caseRow, status: "CaseRowOpen" as const, onHold: true, expanded: true },
  name: "Jon Park",
  actionsShown: false,
  note: "",
  onNoteChange: () => {},
  canLift: false,
  canClose: false,
  onLift: () => {},
  onClose: () => {},
  onToggle: () => {},
};
it("names the level when its label is blank", () => {
  expect(show(<CaseCard {...base} level={{ tone: "destructive", label: "   " }} />).textContent).toContain("level unknown");
});
it("still shows a real level label, trimmed", () => {
  const text = show(<CaseCard {...base} level={{ tone: "destructive", label: "  hold  " }} />).textContent ?? "";
  expect(text).toContain("hold");
  expect(text).not.toContain("level unknown");
});
