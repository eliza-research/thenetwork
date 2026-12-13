import { describe, expect, test } from "vitest";
import { parseHnStories, parseLumaEvents } from "../src/discovery.ts";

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

describe("discovery JSON-LD event types", () => {
  const page = (obj: Record<string, unknown>) =>
    `<html><head><script type="application/ld+json">${JSON.stringify(obj)}</script></head></html>`;
  const titles = (obj: Record<string, unknown>) =>
    parseLumaEvents(page(obj), "2026-12-14T00:00:00.000Z").map((lead) => lead.title);

  test("array @type containing Event is read", () => {
    expect(titles({ "@type": ["Event", "Thing"], name: "Array Event" })).toEqual(["Array Event"]);
    expect(titles({ "@type": ["MusicEvent"], name: "Array Music" })).toEqual(["Array Music"]);
  });

  test("string @type still works and non-events are dropped", () => {
    expect(titles({ "@type": "Event", name: "String Event" })).toEqual(["String Event"]);
    expect(titles({ "@type": ["Thing"], name: "Thing Only" })).toEqual([]);
    expect(titles({ "@type": [123, null], name: "Bad Types" })).toEqual([]);
  });
});
