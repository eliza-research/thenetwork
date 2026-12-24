import { describe, expect, test } from "vitest";
import { parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig skill stated as WordPress", () => {
  test("a WordPress gig skill is read", () => {
    expect(parseGigPosting("need a developer with WordPress, $75/hr").skills).toEqual(["wordpress"]);
  });
  test("a refused WordPress skill stays unread", () => {
    expect(parseGigPosting("need a developer, no WordPress, $75/hr").skills ?? []).toEqual([]); }); test("WordPress alone sets the dev_design category", () => { expect(parseGigPosting("need WordPress help, $75/hr").category).toBe("dev_design"); expect(parseNaturalGigIntent("I'm a WordPress developer looking for gigs")?.category).toBe("dev_design"); }); test("refusal carries through or and nor skill lists", () => { expect(parseGigPosting("Post a gig: no React or WordPress help needed, $50 fixed, remote").skills ?? []).toEqual([]); expect(parseGigPosting("Post a gig: neither React nor WordPress help needed, $50 fixed, remote").skills ?? []).toEqual([]); expect(parseNaturalGigIntent("I'm a WordPress developer looking for gigs, no React or WordPress")?.skills).toEqual([]);
  });
});
