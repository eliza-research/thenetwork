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

describe("discovery JSON-LD array @type", () => {
  test("reads events whose @type is an array, drops non-events", () => {
    const block = (type: unknown, name: string) =>
      `<script type="application/ld+json">${JSON.stringify({ "@type": type, name, url: "https://lu.ma/example" })}</script>`;
    const html = [
      block(["Event", "Thing"], "NYC Array Event"),
      block(["MusicEvent"], "NYC Array Music"),
      block("Event", "NYC String Event"),
      block(["Thing"], "NYC Not An Event"),
      block([42, null], "NYC Bad Types"),
    ].join("\n");
    const leads = parseLumaEvents(html, "2026-12-14T00:00:00.000Z");
    expect(leads.map((lead) => lead.title)).toEqual([
      "NYC Array Event",
      "NYC Array Music",
      "NYC String Event",
    ]);
  });
});
