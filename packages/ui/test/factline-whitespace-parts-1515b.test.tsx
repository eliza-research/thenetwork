// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { FactLine } from "../src/components/console/FactLine.tsx";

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

it("shows nothing when every part is whitespace", () => {
  const host = show(<FactLine parts={["  ", "\t"]} />);
  expect(host.querySelector("p")).toBeNull();
});
it("drops whitespace parts between real facts", () => {
  const host = show(<FactLine parts={["Ana", " ", "3 lanes"]} />);
  expect(host.querySelectorAll("span")).toHaveLength(2);
  expect(host.textContent).toBe("Ana3 lanes");
});
