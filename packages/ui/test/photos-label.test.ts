import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";
import { openHoldings } from "../src/api/photosMine.ts";

const answer = (data: unknown) => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo label", () => {
  test("a padded holding label is trimmed and a blank one is no name", async () => {
    answer({
      purpose: "mine",
      photos: [
        { n: 1, label: "  beach  ", addedOn: "2026-12-01", access: [] },
        { n: 2, label: "   ", addedOn: "2026-12-01", access: [] },
        { n: 3, label: `  ${"x".repeat(24)}  `, addedOn: "2026-12-01", access: [] },
      ],
    });
    const { answer: opened, photos } = await openHoldings("token");
    expect(opened.kind).toBe("OpenListed");
    expect(photos.map((photo) => photo.label)).toEqual(["beach", null, "x".repeat(24)]);
  });

  test("a holding label over the limit after trimming still fails the list", async () => {
    answer({ purpose: "mine", photos: [{ n: 1, label: "x".repeat(25), addedOn: "2026-12-01", access: [] }] });
    expect((await openHoldings("token")).answer.kind).toBe("OpenFailed");
  });

  test("a padded check label is trimmed and an empty one is no name", async () => {
    answer({
      purpose: "check",
      toFirstName: "Maya",
      notice: "hi {{recipient}}",
      revision: 1,
      photos: [
        { n: 1, label: "  beach  ", addedOn: "2026-12-01", shared: false },
        { n: 2, label: "", addedOn: "2026-12-01", shared: true },
      ],
      proposed: [1],
    });
    const { opened, proposal } = await openPhotoCheck("token");
    expect(opened.kind).toBe("CheckOpenShown");
    expect(proposal?.photos.map((photo) => photo.label)).toEqual(["beach", null]);
  });
});
