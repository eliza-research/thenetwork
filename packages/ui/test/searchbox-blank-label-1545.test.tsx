// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { SearchBox } from "../src/components/console/SearchBox.tsx";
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

const base = { value: "", groups: "NoHits" as const, hits: [], onValueChange: () => {}, onPick: () => {} };
it("a blank label and placeholder fall back to the defaults", () => {
  const host = show(<SearchBox {...base} label="   " placeholder=" " />);
  const input = host.querySelector("input");
  expect(input?.getAttribute("aria-label")).toBe("Search members, neighborhoods and opportunity ids");
  expect(input?.getAttribute("placeholder")).toBe("Search");
});
it("a real label and placeholder are kept", () => {
  const host = show(<SearchBox {...base} label="Find a member" placeholder="Name" />);
  const input = host.querySelector("input");
  expect(input?.getAttribute("aria-label")).toBe("Find a member");
  expect(input?.getAttribute("placeholder")).toBe("Name");
});
