import { describe, expect, test } from "vitest";
import { parseDiscoveryRequest } from "../src/validation.ts";

describe("parseDiscoveryRequest", () => {
  test("a repeated source or category is listed once", () => {
    const parsed = parseDiscoveryRequest({
      includeSources: ["hn", "hn", "github", "hn"],
      categories: ["Jobs", "jobs", "Events", "EVENTS"],
      redditSubreddits: ["nyc", "nyc"],
    });
    expect(parsed.includeSources).toEqual(["hn", "github"]);
    expect(parsed.categories).toEqual(["jobs", "events"]);
    expect(parsed.redditSubreddits).toEqual(["nyc"]);
  });
});
