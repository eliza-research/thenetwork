import { describe, expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";

describe("core-prospect-skepticism-photo-asks", () => {
  test("core-prospect-skepticism-photo-asks", () => {
    { expect(parseExternalProspectReply("how did you get my number?").intent).toBe("skepticism"); expect(parseExternalProspectReply("who is this").intent).toBe("skepticism"); expect(parseExternalProspectReply("what is her tiktok?").intent).toBe("photo_or_social_ask"); expect(parseExternalProspectReply("send your whatsapp").intent).toBe("photo_or_social_ask"); }
    { expect(parseExternalProspectReply("yes, sounds good").intent).not.toBe("skepticism"); }
  });
});
