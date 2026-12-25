import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig role list refused after it is named saves none of its slots", () => {
  expect(parseGigPosting("2 bartenders and 3 waiters are not needed, need 1 tutor, $40/hr, remote").slots).toBe(1);
  expect(parseGigPosting("2 bartenders aren't needed, need 1 tutor, $40/hr, remote").slots).toBe(1);
  expect(parseGigPosting("3 bartenders are no longer needed, need 2 tutors, $40/hr, remote").slots).toBe(2);
  expect(parseGigPosting("two bartenders are not wanted, need one tutor, $40/hr, remote").slots).toBe(1);
  expect(parseGigPosting("post a gig, bartenders are not needed, tutoring help, $40/hr, remote").category).toBe("tutoring");
});

test("stated and preposed-refused gig roles are unchanged", () => {
  expect(parseGigPosting("need 2 bartenders and 3 waiters, $40/hr, remote").slots).toBe(2);
  expect(parseGigPosting("2 bartenders are needed, $40/hr, remote").slots).toBe(2);
  expect(parseGigPosting("not 2 bartenders, need 1 tutor, $40/hr, remote").slots).toBe(1);
  expect(parseGigPosting("need 2 bartenders, waiters are not needed, $40/hr, remote").slots).toBe(2);
  expect(parseGigPosting("need 2 bartenders and waiters are not needed, $40/hr, remote").slots).toBe(2);
  expect(parseGigPosting("looking for 2 bartenders and waiters are not needed, $40/hr, remote").slots).toBe(2);
  expect(parseGigPosting("need 1 tutor, $40/hr, remote").slots).toBe(1);
});
