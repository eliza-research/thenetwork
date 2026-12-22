import { expect, test } from "vitest";
import { businessProfile } from "../src/appProfile.ts";
import type { MemberDetail } from "../src/types.ts";

test("the same career family listed twice is one role in the business profile", () => {
  const detail = {
    member: { id: "m1" },
    facets: [
      {
        id: "m1:career",
        kind: "career",
        value: "",
        scope: "shared",
        tags: ["career:family:engineering", "career:family:engineering", "career:family:design"],
      },
    ],
    intents: [],
    opportunities: [],
  } as unknown as MemberDetail;
  expect(businessProfile(detail).roles).toEqual([{ family: "engineering" }, { family: "design" }]);
});
