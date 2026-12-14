import { describe, expect, test } from "vitest";
import { readPhotoLink } from "../src/api/photoUpload.ts";

describe("ui-photo-consent-bidi-text", () => {
  test("ui-photo-consent-bidi-text", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, consentRequired: true, consent: { text: "I agree \u202eevil", version: "v1" } }), { status: 200 })) as never;
    await expect(readPhotoLink("token")).resolves.toMatchObject({ linkStatus: { kind: "LinkStatusFailed" }, consent: undefined });
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, consentRequired: true, consent: { text: "I agree", version: "v1" } }), { status: 200 })) as never;
    await expect(readPhotoLink("token")).resolves.toMatchObject({ linkStatus: { kind: "LinkStatusOpen" }, consent: { text: "I agree", version: "v1" } });
  });
});
