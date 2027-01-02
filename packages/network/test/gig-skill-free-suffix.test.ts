import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig skill named only to exclude it is not saved as a required skill", () => {
  expect(parseGigPosting("need 1 developer, react-free codebase, python, $40/hr, remote").skills).toEqual(["python"]);
  expect(parseGigPosting("need 1 developer, no-react codebase, typescript, $40/hr, remote").skills).toEqual(["typescript"]);
  expect(parseGigPosting("need 1 developer, non-python stack, react, $40/hr, remote").skills).toEqual(["react"]);
});

test("stated gig skills are unchanged", () => {
  expect(parseGigPosting("need 1 developer, react and python, $40/hr, remote").skills).toEqual(["react", "python"]);
  expect(parseGigPosting("need 1 developer, free react lessons, python, $40/hr, remote").skills).toEqual(["react", "python"]);
  expect(parseGigPosting("need 1 developer, no react needed, python, $40/hr, remote").skills).toEqual(["python"]);
  expect(parseGigPosting("need 1 developer, react-free legacy, react for the new build, $40/hr, remote").skills).toEqual(["react"]);
  expect(parseGigPosting("need 1 tutor, tutoring, $40/hr, remote").skills).toEqual(["tutoring"]);
});
