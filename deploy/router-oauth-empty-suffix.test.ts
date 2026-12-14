import { expect, test } from "vitest";
import { isBackendPath } from "./router.ts";

test("the bare oauth- prefix with no endpoint after it is not a backend path", () => {
  expect(isBackendPath("/.well-known/oauth-")).toBe(false);
  expect(isBackendPath("/.well-known/oauth-authorization-server")).toBe(true);
  expect(isBackendPath("/api")).toBe(true);
});
