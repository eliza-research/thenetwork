import { describe, expect, test } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";
describe("parseExternalProspectReply romantic redirect tails", () => {
  test("date/meet me instead and go out with me read as romantic_redirect", () => {
    for (const s of ["date me instead", "meet me instead", "go out with me instead", "take you out"]) {
      expect(parseExternalProspectReply(s).intent, s).toBe("romantic_redirect");
    }
  });
  test("controls: meeting at a place is not a redirect", () => {
    expect(parseExternalProspectReply("meet me at the cafe").intent).not.toBe("romantic_redirect");
  });
});
