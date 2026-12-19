// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { StatusLine } from "../src/components/StatusLine.tsx";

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

const links = { joinMessage: "Join us", textLine: "+15555550100" };
it("keeps role=status even when a stray role is passed", () => {
  const host = show(<StatusLine status="AgentOpening" agent="Claude" links={links} role="note" />);
  expect(host.querySelector("p")?.getAttribute("role")).toBe("status");
});
it("does not let a stray role turn the line into an alert", () => {
  const host = show(<StatusLine status="AgentOpening" agent="Claude" links={links} role="alert" />);
  expect(host.querySelector("p")?.getAttribute("role")).toBe("status");
});
