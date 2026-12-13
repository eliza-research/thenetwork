import { describe, expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";
describe("parseExternalProspectReply photo/social tails", () => {
  test("any/got pics, tiktok and handle asks read as photo_or_social_ask", () => {
    for (const s of ["any pics?", "got pics of him?", "what's his tiktok", "what's their handle", "send a pic"]) {
      expect(parseExternalProspectReply(s).intent, s).toBe("photo_or_social_ask");
    }
  });
  test("controls: asking about work is not a photo/social ask", () => {
    expect(parseExternalProspectReply("what does he do for work").intent).not.toBe("photo_or_social_ask");
  });
});
