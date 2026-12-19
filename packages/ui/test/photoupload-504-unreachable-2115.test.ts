import { afterEach, expect, it, vi } from "vitest";
import { readPhotoLink, sendPhotos } from "../src/api/photoUpload.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("reads a 504 photo-upload link check as unreachable, not as a failed link", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(readPhotoLink("t".repeat(43))).resolves.toEqual({ linkStatus: { kind: "LinkStatusUnreachable", consentRequired: false }, consent: undefined });
});
it("reads a 504 photo upload as unreachable, not as an invalid upload", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  const reply = await sendPhotos("t".repeat(43), [], undefined);
  expect(reply.answer.kind).toBe("UploadUnreachable");
});
