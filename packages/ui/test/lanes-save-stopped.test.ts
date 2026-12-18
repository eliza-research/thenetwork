// spec/lanesPage.md, "The page reads the session and membership when it opens"
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveLanes } from "../src/api/lanes.ts";

const STORY = `spec/lanesPage.md, "The page reads the session and membership when it opens"`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe(`lanes save answers (${STORY})`, () => {
  it("a stopped member's refused save is blocked, not a failed request", async () => {
    // POST /api/me/domains answers a member who texted STOP with
    // 403 { error: "stopped", enabledDomains, availableDomains }.
    vi.stubGlobal("fetch", async () => new Response(
      JSON.stringify({ ok: false, error: "stopped", enabledDomains: ["friendship"], availableDomains: ["friendship", "dating"] }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));
    const result = await saveLanes(["dating"], []);
    expect(result.answer).toBe("SaveNotAllowed");
    expect(result.enabledDomains).toEqual(["friendship"]);
    expect(result.availableDomains).toEqual(["friendship", "dating"]);
  });

  it("an unknown 403 code is still a failed save", async () => {
    vi.stubGlobal("fetch", async () => new Response(
      JSON.stringify({ ok: false, error: "something_else" }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));
    const result = await saveLanes(["dating"], []);
    expect(result.answer).toBe("SaveFailed");
  });
});
