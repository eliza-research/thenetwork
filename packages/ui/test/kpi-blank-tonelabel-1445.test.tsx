// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Kpi } from "../src/components/console/Kpi.tsx";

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

it("falls back to the tone word when the tone label is blank", () => {
  const host = show(<Kpi label="Members" value="42" tone="ok" toneLabel="  " />);
  expect(host.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("Good");
});
it("still uses a real tone label", () => {
  const host = show(<Kpi label="Members" value="42" tone="warn" toneLabel="Needs review" />);
  expect(host.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("Needs review");
});
