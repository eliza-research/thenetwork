import { expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { mustMarks, parsePosting, postingFacts, postingFromDraft, POSTING_COPY, SEAT_COPY, seatJob } from "../src/jobs.ts";

// A posting must-have takes a level only from a digit that stands alone after a space, "(" or
// "level" ("python 4", "python (4)", "sql level 3"). A digit that is part of the skill name
// ("HTML5", "CSS3", "AWS S3", "Web3", "Java 11") is not a level: the employer gave no level.
const base = "hiring a web developer, $90k-$120k, hybrid in Brooklyn, requirements: ";

test("a digit at the end of a skill name is not a must-have level", () => {
  expect(parsePosting(base + "HTML5, CSS3, JavaScript").must).toEqual([
    { skill: "html5", level: 2 }, { skill: "css3", level: 2 }, { skill: "javascript", level: 2 },
  ]);
  expect(parsePosting(base + "AWS S3, Web3").must).toEqual([{ skill: "aws_s3", level: 2 }, { skill: "web3", level: 2 }]);
  expect(parsePosting(base + "Java 11, Windows 10").must).toEqual([{ skill: "java_11", level: 2 }, { skill: "windows_10", level: 2 }]);
  expect(POSTING_COPY.readBack(parsePosting(base + "HTML5, CSS3, AWS S3"))).toContain("Must-haves: html5, css3, aws s3.");
});

test("a level-3 candidate meets an HTML5 and CSS3 posting", () => {
  const now = Date.UTC(2026, 11, 14);
  const posting = postingFromDraft({ ...parsePosting(base + "HTML5, CSS3"), id: "post-1" }, "manager", now)!;
  const { intent, facets } = postingFacts(posting);
  const job = seatJob({ facets, intents: [intent] }, "manager");
  const skill = (s: string): Facet => ({
    id: `cand-${s}`, memberId: "cand", kind: "skill", value: `${s} level 3`, tags: [`career:skill:${s}:3`],
    scope: "matchable", provenance: "said", confidence: 0.9, validFrom: now, source: "chat", confirmedByMember: true,
  });
  const marks = mustMarks({ facets: [...facets, skill("html5"), skill("css3")] }, "cand", job);
  expect(marks).toEqual([{ skill: "html5", met: true }, { skill: "css3", met: true }]);
  expect(SEAT_COPY.managerProbe(job, marks)).toContain("Meets 2 of 2 must-haves");
});

test("a stated level still reads as the level", () => {
  expect(parsePosting(base + "Python (4), SQL").must).toEqual([{ skill: "python", level: 4 }, { skill: "sql", level: 2 }]);
  expect(parsePosting(base + "Python 4, SQL").must).toEqual([{ skill: "python", level: 4 }, { skill: "sql", level: 2 }]);
  expect(parsePosting(base + "SQL level 3, Python").must).toEqual([{ skill: "sql", level: 3 }, { skill: "python", level: 2 }]);
  expect(parsePosting(base + "Python(4), SQL (level 3)").must).toEqual([{ skill: "python", level: 4 }, { skill: "sql", level: 3 }]);
});
