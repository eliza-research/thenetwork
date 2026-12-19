// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { FieldError } from "../src/components/FieldError.tsx";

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

it("shows nothing for a whitespace-only error instead of an empty alert", () => {
  const host = show(<FieldError>{"   "}</FieldError>);
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.textContent).toBe("");
});
it("still announces a real error", () => {
  const host = show(<FieldError>That number is not valid.</FieldError>);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("That number is not valid.");
});
