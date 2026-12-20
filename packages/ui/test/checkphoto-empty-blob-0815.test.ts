import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCheckPhoto } from "../src/api/photosCheck.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("check photo load", () => {
  it("an empty image body is no photo", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob([]), { status: 200, headers: { "content-type": "image/jpeg" } })));
    await expect(loadCheckPhoto("t".repeat(43), 1)).resolves.toBeUndefined();
  });
  it("a real image body still loads", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["x"]), { status: 200, headers: { "content-type": "image/jpeg" } })));
    const blob = await loadCheckPhoto("t".repeat(43), 1);
    expect(blob?.size).toBe(1);
  });
});
