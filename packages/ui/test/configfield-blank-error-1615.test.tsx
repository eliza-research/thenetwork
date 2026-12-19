// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ConfigField } from "../src/components/console/ConfigField.tsx";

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
  control: "ReadOnlyNote" as const,
  phase: "ConfigIdle" as never,
  matchingOn: true,
  canPress: false,
  canConfirm: false,
  onPress: () => {},
  onConfirm: () => {},
};
it("shows no alert for a whitespace-only error", () => {
  const host = show(<ConfigField {...base} error="   " />);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it("still alerts a real error", () => {
  const host = show(<ConfigField {...base} error="Save refused" />);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Save refused");
});
