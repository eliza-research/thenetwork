import { describe, expect, test } from "vitest";
import { sendPhotos } from "../src/api/photoUpload.ts";

describe("ui-photo-refusal-prototype", () => {
  test("ui-photo-refusal-prototype", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ refused: ["toString"] }), { status: 422 }));
    expect((await sendPhotos("t", [], undefined)).refused).toEqual(["other"]);
  });
});
