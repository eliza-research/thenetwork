// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Select, SelectItem } from "../src/components/Select.tsx";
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

it("shows no hint for a blank placeholder", () => {
  for (const placeholder of ["", "   "]) {
    const host = show(
      <Select placeholder={placeholder} aria-label="Lane">
        <SelectItem value="a">A</SelectItem>
      </Select>,
    );
    expect(host.querySelector("button")?.textContent).toBe("");
  }
});
it("still shows a real placeholder, trimmed", () => {
  const host = show(
    <Select placeholder=" Pick a lane " aria-label="Lane">
      <SelectItem value="a">A</SelectItem>
    </Select>,
  );
  expect(host.querySelector("button")?.textContent).toBe("Pick a lane");
});
