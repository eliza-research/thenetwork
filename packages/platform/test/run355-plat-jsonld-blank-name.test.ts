import { describe, expect, test } from "vitest";
import { extractJsonLdEvents } from "../src/external-recs/events.ts";

describe("plat-jsonld-blank-name", () => {
  test("plat-jsonld-blank-name", () => {
    const html = `<script type="application/ld+json">${JSON.stringify([{ "@type": "Event", name: "  " }, { "@type": "Event", name: "Picnic" }])}</script>`;
    expect(extractJsonLdEvents(html).map(e => e.name)).toEqual(["Picnic"]);
  });
});
