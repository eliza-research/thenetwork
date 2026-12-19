// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { DoneStep } from "../src/components/DoneStep.tsx";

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

it("greets without a name when the first name is blank", () => {
  const host = show(<DoneStep firstName="   " />);
  expect(host.querySelector("h1")?.textContent).toBe("You\u2019re in.");
});
it("trims a padded first name in the greeting", () => {
  const host = show(<DoneStep firstName=" Ana " />);
  expect(host.querySelector("h1")?.textContent).toBe("You\u2019re in, Ana.");
});
