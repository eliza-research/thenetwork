import { expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

test("every contact detail in a message is found, not one per kind", () => {
  const found = findContactDetails("call 415-555-0132 or 212-555-0145, mail a@example.com or b@example.org, ig: maya.climbs");
  expect(found).toContain("415-555-0132");
  expect(found).toContain("212-555-0145");
  expect(found).toContain("a@example.com");
  expect(found).toContain("b@example.org");
  expect(found.some(x => x.includes("maya.climbs"))).toBe(true);
});

test("a message with one or no contact detail keeps its reading", () => {
  expect(findContactDetails("call 415-555-0132 please")).toEqual(["415-555-0132"]);
  expect(findContactDetails("see you at the park at six")).toEqual([]);
});
