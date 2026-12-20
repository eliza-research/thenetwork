import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

afterEach(() => { vi.unstubAllGlobals(); });

const openWithLabel = async (label: string) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    purpose: "check", toFirstName: "Sam", notice: "hi", revision: 1,
    photos: [{ n: 1, label, addedOn: "2026-11-21", shared: false }], proposed: [1],
  })));
  return openPhotoCheck("t".repeat(43));
};

describe("photo check proposal label", () => {
  it("a blank label reads as no label", async () => {
    const { proposal } = await openWithLabel("   ");
    expect(proposal?.photos[0]?.label).toBeNull();
  });
  it("a real label is kept trimmed", async () => {
    const { proposal } = await openWithLabel("  cat  ");
    expect(proposal?.photos[0]?.label).toBe("cat");
  });
});
