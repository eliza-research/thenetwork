import { describe, expect, test } from "vitest";
import { openPhotoView } from "../src/api/photosView.ts";

describe("ui-view-name-truncate", () => {
  test("ui-view-name-truncate", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ purpose: "view", fromFirstName: "A".repeat(80), count: 2 }), { status: 200 })) as never;
    const opened = await openPhotoView("t");
    expect(opened.answer).toMatchObject({ kind: "OpenShown", count: 2 });
    expect(opened.fromFirstName).toBe("A".repeat(60));
  });
});
