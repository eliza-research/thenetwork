import { describe, expect, test } from "vitest";
import { extractJsonLdEvents } from "../src/external-recs/events.ts";

describe("platform-jsonld-duplicate-events", () => {
  test("platform-jsonld-duplicate-events", () => {
    const block = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Picnic", startDate: "2026-12-20" })}</script>`; expect(extractJsonLdEvents(block + block)).toHaveLength(1);
    const one = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Picnic" })}</script>`; expect(extractJsonLdEvents(one)).toHaveLength(1);
  });
});
