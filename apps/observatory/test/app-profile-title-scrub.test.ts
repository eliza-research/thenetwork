import { expect, test } from "vitest";
import { appProfile } from "../src/appProfile.ts";
import type { MemberDetail } from "../src/types.ts";

const detail = (): MemberDetail =>
  ({
    member: { id: "m1", age: 34, minor: false, ageUnknown: false, declined: false, domains: ["business"] },
    facets: [
      {
        id: "m1:peon",
        memberId: "m1",
        kind: "fact",
        value: "job seat",
        tags: ["peon:entity:job", "peon:family:care"],
        scope: "matchable",
        provenance: "said",
        confidence: 0.9,
      },
    ],
    intents: [
      {
        id: "i1",
        memberId: "m1",
        objective: "hire: weekend nanny, text me at 212-555-0102 or maya@example.com",
        category: "professional",
        details: "peon:job",
        horizonDays: 60,
        status: "active",
        createdAt: 0,
      },
    ],
    presence: [],
    edges: [],
    opportunities: [],
    messages: [],
  }) as unknown as MemberDetail;

test("the peon panel masks contact details in the job title without a reveal grant", () => {
  const profile = appProfile("peon", detail(), { revealed: false });
  expect(profile).toMatchObject({ app: "peon", entity: "job" });
  const title = (profile as { roles: { title?: string }[] }).roles[0]?.title ?? "";
  expect(title).not.toContain("212-555-0102");
  expect(title).not.toContain("maya@example.com");
  expect(title).toContain("[phone]");
  expect(title).toContain("[email]");
});

test("the peon panel shows the job title as written with a reveal grant", () => {
  const profile = appProfile("peon", detail(), { revealed: true });
  const title = (profile as { roles: { title?: string }[] }).roles[0]?.title ?? "";
  expect(title).toBe("weekend nanny, text me at 212-555-0102 or maya@example.com");
});
