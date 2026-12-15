import { describe, expect, test } from "vitest";
import { AuthShell } from "../src/components/AuthShell.tsx";

describe("ui-authshell-origin-slash", () => {
  test("ui-authshell-origin-slash", () => {
    { const out = JSON.stringify(AuthShell({ app: "Ntwrk", title: "Hi", siteOrigin: "https://example.com/", children: "Body" })); expect(out).toContain("\"href\":\"https://example.com/\""); expect(out).not.toContain("example.com//"); }
    { expect(JSON.stringify(AuthShell({ app: "Ntwrk", title: "Hi", homeHref: " /home ", children: "Body" }))).toContain("\"href\":\"/home\""); }
  });
});
