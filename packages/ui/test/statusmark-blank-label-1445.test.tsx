// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { StatusMark } from "../src/components/console/StatusMark.tsx";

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

it("names the status from its tone when the label is blank", () => {
  const host = show(<StatusMark tone="warn" label="  " />);
  expect(host.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("Warning");
});
it("shows the tone word beside the shape when a blank label is shown", () => {
  const host = show(<StatusMark tone="ok" label="" showLabel />);
  expect(host.textContent).toBe("Good");
});
it("still uses a real label", () => {
  const host = show(<StatusMark tone="ok" label="Healthy" />);
  expect(host.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("Healthy");
});
