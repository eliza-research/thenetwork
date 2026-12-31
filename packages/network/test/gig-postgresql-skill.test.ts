import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig skill stated as PostgreSQL", () => {
  test("PostgreSQL and Postgres read as the postgresql skill", () => {
    expect(parseGigPosting("need a developer with PostgreSQL, $75/hr").skills).toEqual(["postgresql"]);
    expect(parseGigPosting("need a developer with Postgres, $75/hr").skills).toEqual(["postgresql"]);
  });
  test("a refused PostgreSQL skill stays unread", () => {
    expect(parseGigPosting("need a developer, no PostgreSQL, $75/hr").skills).toBeUndefined();
  });
});
