import { afterEach, describe, expect, it, vi } from "vitest";
import { startGoogleSourceConnect } from "../src/api/connect.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubAnswer(url: string): void {
  vi.stubGlobal("window", { location: { href: "https://ntwrk.party/connect" } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ url }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })));
}

describe("startGoogleSourceConnect address", () => {
  it("refuses a javascript: address the page would navigate to", async () => {
    stubAnswer("javascript:alert(1)");
    await expect(startGoogleSourceConnect()).resolves.toEqual({ ok: false, error: "unknown" });
  });

  it("refuses a data: address", async () => {
    stubAnswer("data:text/html,<script>alert(1)</script>");
    await expect(startGoogleSourceConnect()).resolves.toEqual({ ok: false, error: "unknown" });
  });

  it("accepts an https address", async () => {
    stubAnswer("https://accounts.google.com/o/oauth2/v2/auth?client_id=x");
    await expect(startGoogleSourceConnect()).resolves.toEqual({
      ok: true,
      url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
    });
  });
});
