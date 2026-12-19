import { afterEach, expect, it, vi } from "vitest";
import { readLanes, saveLanes } from "../src/api/lanes.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("reads a 504 lanes load as unreadable, not as a signed-out or empty answer", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(readLanes()).resolves.toEqual({ result: "LoadUnreadable", enabledDomains: [], availableDomains: [] });
});
it("reads a 504 lanes save as unreachable, not as a failed save", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(saveLanes([], [])).resolves.toEqual({ answer: "SaveUnreachable" });
});
