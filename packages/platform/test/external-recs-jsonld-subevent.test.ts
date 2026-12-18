import { describe, expect, test } from "vitest";
import { extractJsonLdEvents } from "../src/external-recs/events.ts";

const page = (node: unknown) =>
  `<html><head><script type="application/ld+json">${JSON.stringify(node)}</script></head></html>`;

describe("extractJsonLdEvents subEvent", () => {
  test("a festival's sub-events are extracted alongside the parent event", () => {
    const html = page({
      "@type": "Festival",
      name: "Summer Festival",
      subEvent: [
        { "@type": "MusicEvent", name: "Opening Set" },
        { "@type": "MusicEvent", name: "Closing Set" },
      ],
    });
    expect(extractJsonLdEvents(html).map(e => e.name)).toEqual([
      "Summer Festival",
      "Opening Set",
      "Closing Set",
    ]);
  });

  test("a single (non-array) subEvent object is extracted too", () => {
    const html = page({
      "@type": "Event",
      name: "Conference",
      subEvent: { "@type": "Event", name: "Keynote" },
    });
    expect(extractJsonLdEvents(html).map(e => e.name)).toEqual(["Conference", "Keynote"]);
  });

  test("nested sub-events are reached, and non-event sub-nodes are ignored", () => {
    const html = page({
      "@type": "Event",
      name: "Expo",
      subEvent: [
        { "@type": "Thing", name: "Not An Event" },
        {
          "@type": "Event",
          name: "Hall A",
          subEvent: [{ "@type": "Event", name: "Booth Talk" }],
        },
      ],
    });
    expect(extractJsonLdEvents(html).map(e => e.name)).toEqual(["Expo", "Hall A", "Booth Talk"]);
  });
});
