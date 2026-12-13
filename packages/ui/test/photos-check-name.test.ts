import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

const answer = (toFirstName: unknown) => {
  vi.stubGlobal("fetch", async () =>
    new Response(
      JSON.stringify({
        purpose: "check",
        toFirstName,
        notice: "hi {{recipient}}",
        revision: 1,
        photos: [{ n: 1, label: "beach", addedOn: "2026-12-01", shared: false }],
        proposed: [1],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("check proposal name", () => {
  test("a padded name at the limit is trimmed and shown, not refused", async () => {
    answer(`  ${"x".repeat(30)}  `);
    const { opened, proposal } = await openPhotoCheck("token");
    expect(opened.kind).toBe("CheckOpenShown");
    expect(proposal?.toFirstName).toBe("x".repeat(30));
    expect(proposal?.notice).toBe(`hi ${"x".repeat(30)}`);
  });

  test("a name over the limit after trimming still fails the proposal", async () => {
    answer(`  ${"x".repeat(31)}  `);
    expect((await openPhotoCheck("token")).opened.kind).toBe("CheckOpenInvalid");
  });

  test("a blank name still fails the proposal", async () => {
    answer("   ");
    expect((await openPhotoCheck("token")).opened.kind).toBe("CheckOpenInvalid");
  });
});
