import { afterEach, describe, expect, it, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";
import { openHoldings } from "../src/api/photosMine.ts";

const answer = (data: Readonly<Record<string, unknown>>) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve({ status: 200, headers: { get: () => null }, json: () => Promise.resolve(data) })),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo addedOn day", () => {
  it("treats an impossible calendar day as a malformed holdings list", async () => {
    answer({ purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2026-02-30", access: [] }] });
    const result = await openHoldings("token");
    expect(result.answer.kind).toBe("OpenFailed");
    expect(result.photos).toEqual([]);
  });

  it("treats an impossible calendar day as a malformed check proposal", async () => {
    answer({
      purpose: "check",
      toFirstName: "Maya",
      notice: "hi",
      revision: 1,
      photos: [{ n: 1, label: null, addedOn: "2026-13-01", shared: false }],
      proposed: [1],
    });
    const result = await openPhotoCheck("token");
    expect(result.opened.kind).toBe("CheckOpenInvalid");
    expect(result.proposal).toBeUndefined();
  });

  it("still lists a real leap day", async () => {
    answer({ purpose: "mine", photos: [{ n: 1, label: null, addedOn: "2024-02-29", access: [] }] });
    const result = await openHoldings("token");
    expect(result.answer.kind).toBe("OpenListed");
    expect(result.photos[0]?.addedOn).toBe("2024-02-29");
  });
});
