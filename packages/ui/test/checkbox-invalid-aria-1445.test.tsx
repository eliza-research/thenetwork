// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";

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

it("keeps aria-invalid on an invalid checkbox even when aria-invalid=false is also passed", () => {
  const host = show(<Checkbox invalid aria-invalid={false} aria-label="Agree" />);
  expect(host.querySelector("[role=checkbox]")?.getAttribute("aria-invalid")).toBe("true");
});
it("still honours a caller's aria-invalid when the checkbox is not marked invalid", () => {
  const host = show(<Checkbox aria-invalid aria-label="Agree" />);
  expect(host.querySelector("[role=checkbox]")?.getAttribute("aria-invalid")).toBe("true");
});
