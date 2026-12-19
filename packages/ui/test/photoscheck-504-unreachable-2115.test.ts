import { afterEach, expect, it, vi } from "vitest";
import { answerPhotoCheck, openPhotoCheck } from "../src/api/photosCheck.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("reads a 504 photo-check open as unreachable, not as a page fault", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(openPhotoCheck("t".repeat(43))).resolves.toEqual({ opened: { kind: "CheckOpenUnreachable", photoCount: 0, proposedCount: 0 }, proposal: undefined });
});
it("reads a 504 photo-check answer as unreachable, not as a page fault", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  const reply = await answerPhotoCheck("t".repeat(43), 1, { answer: "send" }, [1]);
  expect(reply.answer.kind).toBe("CheckUnreachable");
});
