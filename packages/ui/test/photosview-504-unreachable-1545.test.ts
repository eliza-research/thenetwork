import { afterEach, expect, it, vi } from "vitest";
import { loadPhotoView, openPhotoView, reportPhotoView } from "../src/api/photosView.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("reads a 504 open answer as unreachable, not as a failed open", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(openPhotoView("token")).resolves.toEqual({ answer: { kind: "OpenUnreachable", count: 0 }, fromFirstName: "" });
});
it("reads a 504 image answer as unreachable, not as a failed image", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(loadPhotoView("token", 0)).resolves.toEqual({ answer: "ImageUnreachable", url: undefined });
});
it("reads a 504 report answer as unreachable, not as a failed report", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "api_unreachable" }, { status: 504 })));
  await expect(reportPhotoView("token")).resolves.toBe("ReportUnreachable");
});
