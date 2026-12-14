import { describe, expect, test } from "vitest";
import { extractJsonLdEvents } from "../src/external-recs/events.ts";

describe("platform-jsonld-type-spaces", () => {
  test("platform-jsonld-type-spaces", () => {
    const html = `<script type = "application/ld+json">${JSON.stringify({ "@type": "Event", name: "Chess Night" })}</script>`;
    expect(extractJsonLdEvents(html)).toHaveLength(1);
  });
});
