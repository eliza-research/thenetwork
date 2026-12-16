import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("tableau dashboard and power bi read as writing_ops gig skills like data entry", () => {
  expect(gig("tableau dashboard")).toMatchObject({ category: "writing_ops", skills: ["tableau"] });
  expect(gig("tableau dashboards")).toMatchObject({ category: "writing_ops", skills: ["tableau"] });
  expect(gig("tableau reports")).toMatchObject({ category: "writing_ops", skills: ["tableau"] });
  expect(gig("tableau analytics")).toMatchObject({ category: "writing_ops", skills: ["tableau"] });
  expect(gig("power bi")).toMatchObject({ category: "writing_ops", skills: ["power-bi"] });
  expect(gig("powerbi")).toMatchObject({ category: "writing_ops", skills: ["power-bi"] });
  expect(gig("tableau dashboard and power bi")).toMatchObject({ category: "writing_ops", skills: ["tableau", "power-bi"] });
});

test("tableau developer stays dev_design while gaining the tableau skill", () => {
  expect(gig("tableau developer")).toMatchObject({ category: "dev_design", skills: ["tableau"] });
  expect(parseGigPosting("need a tableau developer in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", skills: ["tableau"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("a tableau of dancers on stage").skills).toBeUndefined();
});
