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
function step(error?: string) {
  return <CodeStep phoneShown="(•••) •••-0123" code="" error={error} onCodeChange={noop} onSubmitCode={noop} onResend={noop} onChangeNumber={noop} />;
}
it("does not mark the field invalid for a blank error", () => {
  for (const error of ["", "   "]) {
    const host = show(step(error));
    const input = host.querySelector("input");
    expect(input?.getAttribute("aria-invalid")).toBeNull();
    expect(input?.getAttribute("aria-describedby")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  }
});
it("still marks the field invalid for a real error", () => {
  const host = show(step("That code did not work."));
  const input = host.querySelector("input");
  expect(input?.getAttribute("aria-invalid")).toBe("true");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("That code did not work.");
});
