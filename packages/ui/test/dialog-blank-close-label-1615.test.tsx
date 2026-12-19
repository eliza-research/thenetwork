// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "../src/components/Dialog.tsx";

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

it("names the close button Close when closeLabel is blank", () => {
  show(
    <Dialog open>
      <DialogContent closeLabel="   ">
        <DialogTitle>Settings</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  expect(document.body.querySelector('button[aria-label="Close"]')).not.toBeNull();
});
it("keeps a real closeLabel", () => {
  show(
    <Dialog open>
      <DialogContent closeLabel="Dismiss settings">
        <DialogTitle>Settings</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  expect(document.body.querySelector('button[aria-label="Dismiss settings"]')).not.toBeNull();
});
