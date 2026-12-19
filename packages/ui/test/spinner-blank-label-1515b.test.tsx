// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Spinner } from "../src/components/Spinner.tsx";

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

it("names a blank-labelled spinner Loading", () => {
  const host = show(<Spinner label="   " />);
  const svg = host.querySelector("svg");
  expect(svg?.getAttribute("role")).toBe("status");
  expect(svg?.getAttribute("aria-label")).toBe("Loading");
});
it("still uses a real label", () => {
  const host = show(<Spinner label="Saving" />);
  expect(host.querySelector("svg")?.getAttribute("aria-label")).toBe("Saving");
});
