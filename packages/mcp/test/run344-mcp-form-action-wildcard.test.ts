import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { phonePage } from "../src/pages.ts";

describe("mcp-form-action-wildcard", () => {
  test("mcp-form-action-wildcard", () => {
    const app = defaultApps().ntwrk;
    const res = phonePage(app, "rid1", { redirectOrigin: "*" });
    expect(res.headers.get("content-security-policy")).not.toContain("form-action 'self' *");
    const ok = phonePage(app, "rid1", { redirectOrigin: "https://example.test" });
    expect(ok.headers.get("content-security-policy")).toContain("form-action 'self' https://example.test");
    const ctl = phonePage(app, "rid1", { redirectOrigin: "https://example.test/\u0001" });
    expect(ctl.headers.get("content-security-policy")).not.toContain("example.test");
  });
});
