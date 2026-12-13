import { describe, expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";
describe("parseExternalProspectReply skepticism tails", () => {
  test("contracted and catfish/legit forms read as skepticism", () => {
    for (const s of ["you're a bot", "is this a catfish", "are you legit", "prove you're real", "are you a bot"]) {
      expect(parseExternalProspectReply(s).intent, s).toBe("skepticism");
    }
  });
  test("controls: an ordinary reply is not skepticism", () => {
    expect(parseExternalProspectReply("sounds good, Saturday works").intent).not.toBe("skepticism");
  });
});
