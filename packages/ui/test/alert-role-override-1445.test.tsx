// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Alert } from "../src/components/Alert.tsx";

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

it("keeps role=alert on a destructive alert even when a stray role is passed", () => {
  const host = show(<Alert variant="destructive" role="note">That did not save.</Alert>);
  expect(host.querySelector("div")?.getAttribute("role")).toBe("alert");
});
it("keeps role=status on a calm alert", () => {
  const host = show(<Alert variant="ok" role="alert">Saved.</Alert>);
  expect(host.querySelector("div")?.getAttribute("role")).toBe("status");
});
