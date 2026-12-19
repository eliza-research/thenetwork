// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { VenueLink } from "../src/components/console/SubjectLink.tsx";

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

it("shows nothing when the venue name is blank", () => {
  expect(show(<VenueLink onShow={() => {}>   </VenueLink>).querySelector("button")).toBeNull();
});
it("still shows a named venue link", () => {
  expect(show(<VenueLink onShow={() => {}>Blue Bottle</VenueLink>).querySelector("button")?.textContent).toContain("Blue Bottle");
});
