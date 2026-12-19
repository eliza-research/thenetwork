// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { initial } from "../../core/src/generated/consoleWorkspace.ts";
import { ReportCard } from "../src/components/console/ReportCard.tsx";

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
  report: { ...initial.report, present: true },
  expanded: true,
  onToggle: () => {},
  kind: { tone: "destructive" as const, label: "harassment" },
  name: "Jon Park",
  note: "Two reports, same pattern",
  onNoteChange: () => {},
  onAct: () => {},
};
it("shows a duplicated decision step once, not twice", () => {
  const host = show(<ReportCard {...base} steps={[{ step: "HoldPersonStep", enabled: true }, { step: "HoldPersonStep", enabled: true }, { step: "DismissStep", enabled: true }]} />);
  const buttons = [...host.querySelectorAll("button")].map((button) => button.textContent);
  expect(buttons.filter((text) => text === "Hold")).toHaveLength(1);
  expect(buttons.filter((text) => text === "Dismiss")).toHaveLength(1);
});
it("still shows every distinct decision step", () => {
  const host = show(<ReportCard {...base} steps={[{ step: "HoldPersonStep", enabled: true }, { step: "BanPhoneStep", enabled: true }]} />);
  const buttons = [...host.querySelectorAll("button")].map((button) => button.textContent);
  expect(buttons).toContain("Hold");
  expect(buttons).toContain("Ban phone");
});
