import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("todoist projects and toggl timers read as ops gig skills like copywriter", () => {
  expect(gig("todoist")).toMatchObject({ category: "writing_ops", skills: ["todoist"] });
  expect(gig("todoist projects")).toMatchObject({ category: "writing_ops", skills: ["todoist"] });
  expect(gig("toggl")).toMatchObject({ category: "writing_ops", skills: ["toggl"] });
  expect(gig("todoist tasks and toggl timers")).toMatchObject({ category: "writing_ops", skills: ["todoist", "toggl"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
});
