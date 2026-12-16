import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("elixir programming and erlang read as gig skills like python", () => {
  expect(gig("elixir developer")).toMatchObject({ category: "dev_design", skills: ["elixir"] });
  expect(gig("elixir developers")).toMatchObject({ category: "dev_design", skills: ["elixir"] });
  expect(gig("elixir programming")).toMatchObject({ category: "dev_design", skills: ["elixir"] });
  expect(gig("erlang")).toMatchObject({ category: "dev_design", skills: ["erlang"] });
  expect(gig("elixir programming and erlang")).toMatchObject({ category: "dev_design", skills: ["elixir", "erlang"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("a magic elixir").skills).toBeUndefined();
  expect(gig("elixir").skills).toBeUndefined();
});
