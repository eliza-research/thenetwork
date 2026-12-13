import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoCheck } from "../src/api/photosCheck.ts";

const answer = (notice: unknown) => {
  vi.stubGlobal("fetch", async () =>
    new Response(
      JSON.stringify({
        purpose: "check",
        toFirstName: "Ana",
        notice,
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

describe("check proposal notice", () => {
  test("a padded notice at the limit is trimmed and shown, not refused", async () => {
    answer(`  ${"x".repeat(1600)}  `);
    const { opened, proposal } = await openPhotoCheck("token");
    expect(opened.kind).toBe("CheckOpenShown");
    expect(proposal?.notice).toBe("x".repeat(1600));
  });

  test("a padded notice is shown trimmed with the recipient filled", async () => {
    answer("  hi {{recipient}}  ");
    const { proposal } = await openPhotoCheck("token");
    expect(proposal?.notice).toBe("hi Ana");
  });

  test("a notice over the limit after trimming still fails the proposal", async () => {
    answer(`  ${"x".repeat(1601)}  `);
    expect((await openPhotoCheck("token")).opened.kind).toBe("CheckOpenInvalid");
  });
});
