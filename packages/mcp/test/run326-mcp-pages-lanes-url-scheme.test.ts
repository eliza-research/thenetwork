import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { signupCompletePage } from "../src/pages.ts";

describe("mcp-pages-lanes-url-scheme", () => {
  test("mcp-pages-lanes-url-scheme", async () => {
    const res = signupCompletePage(defaultApps().ntwrk, { lanesUrl: "javascript:alert(1)" }); const html = await res.text(); expect(html).not.toContain("javascript:"); expect(html).toContain("/lanes");
    const backslash = signupCompletePage(defaultApps().ntwrk, { lanesUrl: "/\\evil.example" }); const backslashHtml = await backslash.text(); expect(backslashHtml).not.toContain("evil.example"); expect(backslashHtml).toContain("/lanes");
    const res2 = signupCompletePage(defaultApps().ntwrk, { lanesUrl: "https://example.test/lanes" }); expect(await res2.text()).toContain("https://example.test/lanes");
  });
});
