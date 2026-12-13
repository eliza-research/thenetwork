import { afterEach, describe, expect, test, vi } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

const answer = (fromFirstName: unknown) => {
  vi.stubGlobal("fetch", async () =>
    new Response(JSON.stringify({ purpose: "view", fromFirstName, count: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo view sender name", () => {
  test("a padded sender name at the limit is shown trimmed, not refused", async () => {
    answer(`  ${"x".repeat(60)}  `);
    const opened = await openPhotoView("token");
    expect(opened.answer.kind).toBe("OpenShown");
    expect(opened.fromFirstName).toBe("x".repeat(60));
  });

  test("a padded sender name is shown trimmed", async () => {
    answer("  Ana  ");
    expect((await openPhotoView("token")).fromFirstName).toBe("Ana");
  });

  test("a sender name over the limit after trimming still fails the open", async () => {
    answer(`  ${"x".repeat(61)}  `);
    expect((await openPhotoView("token")).answer.kind).toBe("OpenFailed");
  });

  test("a blank sender name still fails the open", async () => {
    answer("   ");
    expect((await openPhotoView("token")).answer.kind).toBe("OpenFailed");
  });
});
