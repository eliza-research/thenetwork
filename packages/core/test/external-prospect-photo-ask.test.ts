import { expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";

test("a direct photo or number ask is not read as acceptance", () => {
  for (const sample of [
    "yes, send me pics",
    "yes, send me a selfie",
    "send us photos",
    "can I see your photo?",
    "could you show me a picture?",
    "yes, what is your number?",
  ]) {
    expect(parseExternalProspectReply(sample).intent, sample).toBe("photo_or_social_ask");
  }
});

test("ordinary acceptance and past photo mentions stay acceptance", () => {
  for (const sample of [
    "yes Saturday works",
    "I sent a photo to my sister, yes Saturday works",
  ]) {
    expect(parseExternalProspectReply(sample).intent, sample).toBe("accept");
  }
});
