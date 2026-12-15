import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { phonePage } from "../src/pages.ts";

describe("mcp-form-target-quote-csp", () => {
  test("mcp-form-target-quote-csp", () => {
    const app = defaultApps().ntwrk;
    const res = phonePage(app, "rid1", { redirectOrigin: "https://example.com'unsafe-inline" });
    expect(res.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    const ok = phonePage(app, "rid1", { redirectOrigin: "https://example.com" });
    expect(ok.headers.get("content-security-policy")).toContain("https://example.com");
  });
});
