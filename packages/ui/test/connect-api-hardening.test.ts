import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decideSuggestionBatch,
  disconnectConnectedSource,
  readSuggestionBatch,
  startGoogleSourceConnect,
  syncGoogleSource,
} from "../src/api/connect.ts";

describe("packages/ui/src/api/connect hardening", () => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  afterEach(() => {
    vi.unstubAllGlobals();
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  it("rejects non-http(s) redirect URLs such as javascript: and data: in startGoogleSourceConnect", async () => {
    Object.defineProperty(globalThis, "window", {
      value: { location: { href: "https://ntwrk.party/connect" } },
      writable: true,
      configurable: true,
    });

    for (const badUrl of ["", "   ", "javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "file:///etc/passwd"]) {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ ok: true, url: badUrl }))));
      const res = await startGoogleSourceConnect();
      expect(res).toEqual({ ok: false, error: "unknown" });
    }

    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ ok: true, url: "https://accounts.google.com/o/oauth2/v2/auth?state=1" }))));
    const okRes = await startGoogleSourceConnect();
    expect(okRes).toEqual({ ok: true, url: "https://accounts.google.com/o/oauth2/v2/auth?state=1" });
  });

  it("normalizes malformed sync responses and rejects blank source/batch ids before issuing requests", async () => {
    const fetchSpy = vi.fn(() =>
      Promise.resolve(
        Response.json({
          ok: true,
          source: ["not-a-source"],
          batchId: "   ",
          suggestionCount: -4,
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const synced = await syncGoogleSource();
    expect(synced).toEqual({
      ok: true,
      status: "connected",
      source: null,
      batchId: null,
      suggestionCount: 0,
    });

    fetchSpy.mockClear();
    expect(await disconnectConnectedSource("   ")).toBe(false);
    expect(await readSuggestionBatch("")).toBeNull();
    expect(await decideSuggestionBatch("  ", 1, [])).toEqual({ ok: false, error: "invalid_batch_id" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
