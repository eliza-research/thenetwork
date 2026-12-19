// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { initial } from "@thenetwork/core/rules/consoleWorkspace";
import { RevealControl } from "../src/components/console/RevealControl.tsx";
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

const noop = () => {};
const granted = { ...initial.reveal, phase: "RevealGranted" as const, reasonReady: true };
function control(minutesLeft: number) {
  return (
    <RevealControl
      reveal={granted}
      canStart={false}
      canSubmit={false}
      reason=""
      minutesLeft={minutesLeft}
      onReasonChange={noop}
      onMinutesChange={noop}
      onStart={noop}
      onSubmit={noop}
      onCancel={noop}
      onEnd={noop}
    />
  );
}
it("reads non-finite minutes left as expired", () => {
  for (const minutesLeft of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const host = show(control(minutesLeft));
    expect(host.textContent).toContain("expired");
    expect(host.textContent).not.toContain("NaN");
    expect(host.textContent).not.toContain("Infinity");
  }
});
it("still shows real minutes left", () => {
  expect(show(control(12)).textContent).toContain("12m left");
});
