import { describe, expect, test } from "vitest";
import { parseHnStories, parsePartifulEvents } from "../src/discovery.ts";

describe("discovery cleanText entity decoding", () => {
  test("double-encoded entities decode once, not twice", () => {
    const leads = parseHnStories(
      {
        hits: [
          {
            objectID: "1",
            title: "NYC &amp;lt;tag&amp;gt; &amp;amp; more",
            author: "someone",
            points: 0,
            num_comments: 0,
          },
          {
            objectID: "2",
            title: "NYC a &lt; b &amp; c",
            author: "someone",
            points: 0,
            num_comments: 0,
          },
        ],
      },
      "2026-12-08T00:00:00.000Z",
    );
    expect(leads.map((lead) => lead.title)).toEqual([
      "NYC &lt;tag&gt; &amp; more",
      "NYC a < b & c",
    ]);
  });
});

describe("parsePartifulEvents Open Graph fallback", () => {
  test("keeps an apostrophe inside a double-quoted og:title and og:description", () => {
    const leads = parsePartifulEvents(
      `<html><head><meta property="og:title" content="Bob's Birthday Bash"><meta property="og:description" content="Let's celebrate in Brooklyn"></head><body></body></html>`,
      "https://partiful.com/e/abcDEF1234",
      "2026-12-08T00:00:00.000Z",
    );
    expect(leads).toHaveLength(1);
    expect(leads[0]?.title).toBe("Bob's Birthday Bash");
    expect(leads[0]?.summary).toBe("Let's celebrate in Brooklyn");
  });

  test("keeps a double quote inside a single-quoted og:title", () => {
    const leads = parsePartifulEvents(
      `<html><head><meta property='og:title' content='The "Big" Game Night'></head><body></body></html>`,
      "https://partiful.com/e/abcDEF1234",
      "2026-12-08T00:00:00.000Z",
    );
    expect(leads[0]?.title).toBe('The "Big" Game Night');
  });
});
