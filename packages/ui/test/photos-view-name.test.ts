import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const openWithName = (fromFirstName: string) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    purpose: "view", fromFirstName, count: 2,
  }), { status: 200, headers: { "content-type": "application/json" } })));
  return openPhotoView("A".repeat(42) + "A");
};

describe("photo view sender name", () => {
  it("a name carrying control or bidi-override characters does not open as a shown name", async () => {
    for (const name of ["Maya\nAdmin", "Maya\u202eeyS", "Maya\u0007", "Maya\u2028Admin"]) {
      const opened = await openWithName(name);
      expect(opened.answer.kind).toBe("OpenFailed");
      expect(opened.fromFirstName).toBe("");
    }
  });

  it("a plain first name still opens", async () => {
    const opened = await openWithName(" Maya ");
    expect(opened.answer).toEqual({ kind: "OpenShown", count: 2 });
    expect(opened.fromFirstName).toBe("Maya");
  });
});
