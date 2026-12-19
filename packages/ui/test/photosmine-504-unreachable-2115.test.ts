import { afterEach, expect, it, vi } from "vitest";
import { openHoldings, takeBackShare } from "../src/api/photosMine.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("reads a 504 my-photos open as unreachable, not as a page fault", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(openHoldings("t".repeat(43))).resolves.toEqual({ answer: { kind: "OpenUnreachable", photos: 0, grants: 0 }, photos: [] });
});
it("reads a 504 take-back as unreachable, not as a failed take-back", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(takeBackShare("t".repeat(43), "s".repeat(43))).resolves.toBe("TakeBackUnreachable");
});
