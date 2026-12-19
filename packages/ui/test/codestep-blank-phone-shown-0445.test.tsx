// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { CodeStep } from "../src/components/CodeStep.tsx";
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
function step(phoneShown: string) {
  return <CodeStep phoneShown={phoneShown} code="" onCodeChange={noop} onSubmitCode={noop} onResend={noop} onChangeNumber={noop} />;
}
it("still says where the code went for a blank shown number", () => {
  for (const phoneShown of ["", "   "]) {
    const host = show(step(phoneShown));
    expect(host.textContent).toContain("Sent to your phone.");
  }
});
it("still shows a real masked number", () => {
  const host = show(step(" (•••) •••-0123 "));
  expect(host.textContent).toContain("Sent to (•••) •••-0123.");
});
