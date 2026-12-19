import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a stated Svelte gig skill is read like a React skill", () => {
  expect(parseGigPosting("need a developer with Svelte, $75/hr").skills).toEqual(["svelte"]);
  expect(parseGigPosting("need a developer with SvelteKit, $75/hr").skills).toEqual(["svelte"]);
  expect(parseGigPosting("need a developer with React, $75/hr").skills).toEqual(["react"]);
  expect(parseGigPosting("need a developer, no Svelte, $75/hr").skills).toBeUndefined();
});
