import { describe, expect, test } from "vitest";
import { parseHnStories } from "../src/discovery.ts";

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

describe("parseHnStories local city code", () => {
  test("a short city code inside another word is not local", () => {
    const leads = parseHnStories(
      {
        hits: [
          { objectID: "la1", title: "Platform launch plans", author: "someone", points: 0, num_comments: 0 },
          { objectID: "la2", title: "LA platform launch", author: "someone", points: 0, num_comments: 0 },
          { objectID: "la3", title: "Los Angeles platform launch", author: "someone", points: 0, num_comments: 0 },
        ],
      },
      "2026-12-14T00:00:00.000Z",
      "la",
    );
    expect(leads.map((lead) => lead.tags.includes("la"))).toEqual([false, true, true]);
  });

  test("sf inside transfer is not local, standalone SF is", () => {
    const leads = parseHnStories(
      {
        hits: [
          { objectID: "sf1", title: "Transfer tools for teams", author: "someone", points: 0, num_comments: 0 },
          { objectID: "sf2", title: "SF transfer tools", author: "someone", points: 0, num_comments: 0 },
        ],
      },
      "2026-12-14T00:00:00.000Z",
      "sf",
    );
    expect(leads.map((lead) => lead.tags.includes("sf"))).toEqual([false, true]);
  });
});
