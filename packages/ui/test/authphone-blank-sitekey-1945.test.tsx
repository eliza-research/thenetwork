// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { AuthPhoneView } from "../src/components/AuthPhoneView.tsx";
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

it("shows no security check for a blank site key", () => {
  for (const turnstileSiteKey of ["", "   "]) {
    const host = show(<AuthPhoneView app="Ntwrk" rid="r_0123456789abcdefghijk" turnstileSiteKey={turnstileSiteKey} />);
    expect(host.querySelector(".cf-turnstile")).toBeNull();
  }
});
it("still shows the security check for a real site key", () => {
  const host = show(<AuthPhoneView app="Ntwrk" rid="r_0123456789abcdefghijk" turnstileSiteKey="1x00000000000000000000AA" />);
  expect(host.querySelector(".cf-turnstile")?.getAttribute("data-sitekey")).toBe("1x00000000000000000000AA");
});
