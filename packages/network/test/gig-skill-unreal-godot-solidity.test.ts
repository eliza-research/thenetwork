import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("unreal engine, godot game, and solidity read as gig skills like react, without the word developer", () => {
  expect(gig("unreal engine")).toMatchObject({ category: "dev_design", skills: ["unreal"] });
  expect(gig("godot game")).toMatchObject({ category: "dev_design", skills: ["godot"] });
  expect(gig("solidity")).toMatchObject({ category: "dev_design", skills: ["solidity"] });
  expect(gig("unreal engine and solidity")).toMatchObject({ category: "dev_design", skills: ["unreal", "solidity"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("an unreal sunset view").skills).toBeUndefined();
});
