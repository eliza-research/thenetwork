import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("openPhotoCheck notice", () => {
  test("a recipient name with a dollar pattern is shown as the name, not as a replacement pattern", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({
      purpose: "check", toFirstName: "$&", notice: "Photos for {{recipient}}.", revision: 1, photos: [], proposed: [],
    }))));
    const { proposal } = await openPhotoCheck("token");
    expect(proposal?.notice).toBe("Photos for $&.");
  });
  test("an ordinary name is unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({
      purpose: "check", toFirstName: "Sam", notice: "Photos for {{recipient}}.", revision: 1, photos: [], proposed: [],
    }))));
    const { proposal } = await openPhotoCheck("token");
    expect(proposal?.notice).toBe("Photos for Sam.");
  });
});
