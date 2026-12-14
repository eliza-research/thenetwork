import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { phonePage } from "../src/pages.ts";

describe("mcp-phonepage-blank-turnstile", () => {
  test("mcp-phonepage-blank-turnstile", async () => {
    const app = defaultApps().ntwrk;
    const blank = phonePage(app, "rid1", { turnstileSiteKey: "   " }); expect(blank.status).toBe(200); expect(await blank.text()).not.toContain("challenges.cloudflare.com");
    const armed = phonePage(app, "rid1", { turnstileSiteKey: "site-key" }); expect(await armed.text()).toContain("challenges.cloudflare.com");
  });
});
