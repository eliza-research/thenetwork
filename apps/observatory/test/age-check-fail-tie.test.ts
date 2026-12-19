import { describe, expect, test } from "vitest";
import { photosAllowed } from "../src/appProfile.ts";

const detail = (facets: unknown[]) => ({
  member: { id: "m1", name: "M", city: "nyc", state: "open", joined: true, minor: false, age: 30,
    counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 } },
  facets, intents: [], presence: [], edges: [], opportunities: [], messages: [],
}) as never;
const facet = (id: string, validFrom: number, tag: string) =>
  ({ id, kind: "verify", value: "", tags: [tag], scope: "staff", validFrom });

describe("photosAllowed age-check tie", () => {
  test("a failed check is not hidden by a pass recorded at the same time", () => {
    const d = detail([facet("z-pass", 100, "verify:age:pass"), facet("a-fail", 100, "verify:age:fail")]);
    expect(photosAllowed(d)).toBe("needs_verification");
  });
  test("a newer pass still clears an older failure", () => {
    const d = detail([facet("a-fail", 100, "verify:age:fail"), facet("b-pass", 200, "verify:age:pass")]);
    expect(photosAllowed(d)).toBe("ok");
  });
});
