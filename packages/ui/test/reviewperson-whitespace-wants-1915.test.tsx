// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ReviewPerson } from "../src/components/console/ReviewCard.tsx";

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

it("shows no empty quote for whitespace-only wants and told", () => {
  const text = show(<ReviewPerson name="Maya" wants="   " told="  " />).textContent ?? "";
  expect(text).not.toContain("wants:");
  expect(text).not.toContain("told:");
});
it("still shows real wants and told text", () => {
  const text = show(<ReviewPerson name="Maya" wants="a quiet cafe" told="see you there" />).textContent ?? "";
  expect(text).toContain("a quiet cafe");
  expect(text).toContain("see you there");
});
