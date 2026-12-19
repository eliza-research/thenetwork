// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Input } from "../src/components/Input.tsx";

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

it("stays aria-invalid when invalid is set and a stray aria-invalid=false is passed", () => {
  const host = show(<Input invalid aria-invalid={false} aria-label="Name" />);
  expect(host.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
});
it("keeps a caller's aria-invalid when invalid is not set", () => {
  const host = show(<Input aria-invalid="spelling" aria-label="Name" />);
  expect(host.querySelector("input")?.getAttribute("aria-invalid")).toBe("spelling");
});
it("has no aria-invalid when neither is set", () => {
  const host = show(<Input aria-label="Name" />);
  expect(host.querySelector("input")?.hasAttribute("aria-invalid")).toBe(false);
});
