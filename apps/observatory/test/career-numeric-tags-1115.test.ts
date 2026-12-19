import { expect, test } from "vitest";
import { businessProfile } from "../src/appProfile.ts";
import type { MemberDetail } from "../src/types.ts";

const detail = (tags: string[]) =>
  ({
    member: { id: "j1" },
    facets: [{ id: "f1", kind: "fact", value: "job", scope: "matchable", tags }],
    intents: [],
    opportunities: [],
  }) as unknown as MemberDetail;

test("a blank or malformed seniority/openings tag does not read as a number", () => {
  const blank = businessProfile(detail([
    "career:entity:job", "career:family:nursing", "career:seniority:", "career:openings: ",
  ]));
  expect(blank.roles).toEqual([{ family: "nursing", verified: false }]);

  const malformed = businessProfile(detail([
    "career:entity:job", "career:family:nursing", "career:seniority:0x3", "career:openings:1e1",
  ]));
  expect(malformed.roles).toEqual([{ family: "nursing", verified: false }]);

  const zero = businessProfile(detail([
    "career:entity:job", "career:family:nursing", "career:seniority:0", "career:openings:0",
  ]));
  expect(zero.roles).toEqual([{ family: "nursing", verified: false }]);
});

test("plain positive seniority and openings still read as numbers", () => {
  const ok = businessProfile(detail([
    "career:entity:job", "career:family:nursing", "career:seniority:3", "career:openings:2",
  ]));
  expect(ok.roles).toEqual([{ family: "nursing", seniority: 3, openings: 2, verified: false }]);
});
