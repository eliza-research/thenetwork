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

describe("discovery JSON-LD script tag scanning", () => {
  const page = (attrs: string, name: string) =>
    `<html><head><script ${attrs}>${JSON.stringify({ "@type": "Event", name })}</script></head></html>`;
  const titles = (attrs: string, name: string) =>
    parseLumaEvents(page(attrs, name), "2026-12-14T00:00:00.000Z").map((lead) => lead.title);

  test("a quoted > before the real type still matches", () => {
    expect(titles('data-config="a>b" type="application/ld+json"', "Quoted Gt Event")).toEqual(["Quoted Gt Event"]);
    expect(titles('type="application/ld+json" data-config="a>b"', "Trailing Gt Event")).toEqual(["Trailing Gt Event"]);
  });

  test("type inside another attribute value does not match", () => {
    expect(titles('data-template=" type=application/ld+json "', "Template Event")).toEqual([]);
  });
});
