import { describe, expect, test } from "vitest";
import { resolveDevLoopbackUrl } from "../src/dev-loopback.ts";

describe("resolveDevLoopbackUrl mock base", () => {
  test("a query or fragment on the mock base does not swallow the mock path", () => {
    for (const base of ["http://127.0.0.1:4849/base?x=1#frag", "http://127.0.0.1:4849/base#frag", "http://127.0.0.1:4849/base"]) {
      expect(resolveDevLoopbackUrl(undefined, "https://example.com", { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: base }, "/api"))
        .toBe("http://127.0.0.1:4849/base/api");
    }
  });
});
