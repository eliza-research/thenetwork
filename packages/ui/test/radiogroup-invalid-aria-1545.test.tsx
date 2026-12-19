// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { RadioGroup, RadioGroupItem } from "../src/components/RadioGroup.tsx";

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

it("keeps aria-invalid=true while invalid even when aria-invalid=false is passed", () => {
  const host = show(
    <RadioGroup invalid aria-invalid={false} aria-label="Choice">
      <RadioGroupItem value="a">A</RadioGroupItem>
    </RadioGroup>,
  );
  expect(host.querySelector('[role="radiogroup"]')?.getAttribute("aria-invalid")).toBe("true");
});
it("still honours a caller's aria-invalid when not invalid", () => {
  const host = show(
    <RadioGroup aria-invalid={true} aria-label="Choice">
      <RadioGroupItem value="a">A</RadioGroupItem>
    </RadioGroup>,
  );
  expect(host.querySelector('[role="radiogroup"]')?.getAttribute("aria-invalid")).toBe("true");
});
