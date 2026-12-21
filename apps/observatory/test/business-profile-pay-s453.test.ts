import { describe, expect, test } from "vitest";
import { businessProfile } from "../src/appProfile.ts";

const detail = (pay: string) => ({
  member: { id: "m1" },
  facets: [{
    id: "f1", memberId: "m1", kind: "career", value: "", scope: "shareable",
    provenance: "said", confidence: 1,
    tags: ["career:entity:job", `career:pay:${pay}`],
  }],
  intents: [], opportunities: [],
}) as never;

describe("businessProfile pay", () => {
  test.each(["", " ", "abc", "-5", "0"])("a malformed pay tag %j is not shown as pay", (pay) => {
    expect(businessProfile(detail(pay)).roles[0]).not.toHaveProperty("pay");
  });

  test("a real pay tag still reads in thousands", () => {
    expect(businessProfile(detail("120")).roles[0]).toMatchObject({ pay: "$120k" });
  });
});
