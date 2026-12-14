import { afterEach, describe, expect, test, vi } from "vitest";
import { readPhotoLink } from "../src/api/photoUpload.ts";

const answer = (text: unknown) => {
  vi.stubGlobal("fetch", async () =>
    new Response(JSON.stringify({ ok: true, consentRequired: true, consent: { text, version: "v1" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("photo consent text", () => {
  test("a padded consent text at the limit is shown trimmed, not refused", async () => {
    answer(`  ${"x".repeat(2000)}  `);
    const read = await readPhotoLink("token");
    expect(read.linkStatus.kind).toBe("LinkStatusOpen");
    expect(read.consent?.text).toBe("x".repeat(2000));
    expect(read.consent?.version).toBe("v1");
  });

  test("a padded consent text is shown trimmed, inner spacing kept", async () => {
    answer("  I agree  to  this.  ");
    expect((await readPhotoLink("token")).consent?.text).toBe("I agree  to  this.");
  });

  test("a consent text over the limit after trimming still fails the open", async () => {
    answer(`  ${"x".repeat(2001)}  `);
    expect((await readPhotoLink("token")).linkStatus.kind).toBe("LinkStatusFailed");
  });

  test("a blank consent text still fails the open", async () => {
    answer("   ");
    expect((await readPhotoLink("token")).linkStatus.kind).toBe("LinkStatusFailed");
  });
});
