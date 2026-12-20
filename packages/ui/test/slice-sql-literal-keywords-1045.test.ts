import { describe, expect, it } from "vitest";
import { validateReadOnlySql } from "../src/components/console/SliceExplorer.tsx";

describe("validateReadOnlySql", () => {
  it("allows write keywords and semicolons that are only data in a string literal", () => {
    expect(validateReadOnlySql("SELECT day FROM analytics_events WHERE label = 'delete; set'")).toBeNull();
    expect(validateReadOnlySql("SELECT day FROM analytics_events WHERE note LIKE '%update%'")).toBeNull();
    expect(validateReadOnlySql("SELECT $$drop; create$$ AS label FROM analytics_events")).toBeNull();
  });

  it("allows write keywords in quoted identifiers and comments", () => {
    expect(validateReadOnlySql('SELECT "delete" FROM analytics_events')).toBeNull();
    expect(validateReadOnlySql("-- daily delete report\nSELECT day FROM analytics_events")).toBeNull();
    expect(validateReadOnlySql("/* update /* nested */ still a comment */ SELECT day FROM analytics_events")).toBeNull();
  });

  it("keeps an escaped quote inside the literal it belongs to", () => {
    expect(validateReadOnlySql("SELECT day FROM analytics_events WHERE label = 'it''s a delete'")).toBeNull();
    expect(validateReadOnlySql(String.raw`SELECT day FROM analytics_events WHERE label = E'it\'s a delete'`)).toBeNull();
  });

  it("still blocks a real write, a second statement and a non-SELECT start", () => {
    expect(validateReadOnlySql("WITH gone AS (DELETE FROM analytics_events RETURNING day) SELECT day FROM gone")).toMatch(
      /Write statements are blocked/,
    );
    expect(validateReadOnlySql("SELECT day FROM analytics_events WHERE label = 'x'; DELETE FROM analytics_events")).toMatch(
      /single read-only statement/,
    );
    expect(validateReadOnlySql("DELETE FROM analytics_events")).toMatch(/must start with SELECT or WITH/);
    expect(validateReadOnlySql("-- only a comment")).toMatch(/Enter a read-only SELECT query/);
  });

  it("does not let a backslash hide the end of an ordinary string", () => {
    expect(validateReadOnlySql(String.raw`SELECT day FROM analytics_events WHERE label = 'a\'; DELETE FROM analytics_events`)).toMatch(
      /single read-only statement/,
    );
  });
});
