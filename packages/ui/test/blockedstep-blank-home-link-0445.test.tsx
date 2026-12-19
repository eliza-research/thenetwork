// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { BlockedStep } from "../src/components/BlockedStep.tsx";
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

it("still leads home for a blank label and address", () => {
  const host = show(<BlockedStep reason="UnderAge" homeLabel="   " homeHref="  " />);
  const link = host.querySelector("a");
  expect(link?.textContent).toContain("Back home");
  expect(link?.getAttribute("href")).toBe("/");
});
it("still shows a real label and address, trimmed", () => {
  const host = show(<BlockedStep reason="UnderAge" homeLabel=" Back to peon.biz " homeHref=" /home " />);
  const link = host.querySelector("a");
  expect(link?.textContent).toContain("Back to peon.biz");
  expect(link?.getAttribute("href")).toBe("/home");
});
