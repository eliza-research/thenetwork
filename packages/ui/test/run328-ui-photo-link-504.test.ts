import { describe, expect, test } from "vitest";
import { readPhotoLink } from "../src/api/photoUpload.ts";

describe("ui-photo-link-504", () => {
  test("ui-photo-link-504", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "gateway_timeout" }), { status: 504 })) as never; await expect(readPhotoLink("token")).resolves.toMatchObject({ linkStatus: { kind: "LinkStatusUnreachable" } });
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "nope" }), { status: 500 })) as never; await expect(readPhotoLink("token")).resolves.toMatchObject({ linkStatus: { kind: "LinkStatusFailed" } });
  });
});
