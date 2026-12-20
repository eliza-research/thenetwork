import { describe, expect, test } from "vitest";
import { scrubPartifulTelecomCopy } from "../src/externalEvents.ts";

describe("scrubPartifulTelecomCopy leetspeak phrases", () => {
  test("multiword phrases written in leetspeak are scrubbed like the plain forms", () => {
    expect(scrubPartifulTelecomCopy("h4ppy h0ur tonight").text).toBe("evening hangout tonight");
    expect(scrubPartifulTelecomCopy("0pen b4r at mine").text).toBe("social hangout at mine");
    expect(scrubPartifulTelecomCopy("b4r cr4wl downtown").text).toBe("neighborhood walk downtown");
    expect(scrubPartifulTelecomCopy("wine b4r meetup").text).toBe("cozy cafe meetup");
  });

  test("innocent leetspeak is left alone", () => {
    expect(scrubPartifulTelecomCopy("h4ppy birthday walk").text).toBe("h4ppy birthday walk");
    expect(scrubPartifulTelecomCopy("coffee and a walk").text).toBe("coffee and a walk");
  });
});
