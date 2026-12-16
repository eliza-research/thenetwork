import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("discord bots and telegram bots read as gig skills like python", () => {
  expect(gig("discord bot")).toMatchObject({ category: "dev_design", skills: ["discord_bot"] });
  expect(gig("discord bots")).toMatchObject({ category: "dev_design", skills: ["discord_bot"] });
  expect(gig("telegram bot")).toMatchObject({ category: "dev_design", skills: ["telegram_bot"] });
  expect(gig("discord bots and telegram bots")).toMatchObject({ category: "dev_design", skills: ["discord_bot", "telegram_bot"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("discord").skills).toBeUndefined();
  expect(gig("telegram").skills).toBeUndefined();
});
