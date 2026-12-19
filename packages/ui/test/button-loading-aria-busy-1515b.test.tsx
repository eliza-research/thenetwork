// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Button } from "../src/components/Button.tsx";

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

it("keeps aria-busy=true while loading even when aria-busy=false is passed", () => {
  const host = show(<Button loading aria-busy={false}>Save</Button>);
  expect(host.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
});
it("still honours a caller's aria-busy when not loading", () => {
  const host = show(<Button aria-busy={true}>Save</Button>);
  expect(host.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
});
