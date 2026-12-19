// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Popover, PopoverContent } from "../src/components/Popover.tsx";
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

it("carries no empty name for a blank aria-label", () => {
  for (const label of ["", "   "]) {
    show(
      <Popover open>
        <PopoverContent aria-label={label}>Filters</PopoverContent>
      </Popover>,
    );
    expect(document.body.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBeNull();
  }
});
it("still uses a real aria-label, trimmed", () => {
  show(
    <Popover open>
      <PopoverContent aria-label=" Filters ">Filters</PopoverContent>
    </Popover>,
  );
  expect(document.body.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Filters");
});
