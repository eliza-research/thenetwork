import { describe, expect, test } from "vitest";
import { extractJsonLdEvents } from "../src/external-recs/events.ts";

describe("plat-jsonld-event-name-type-trim", () => {
  test("plat-jsonld-event-name-type-trim", () => {
    const html = `<script type="application/ld+json">[{"@type":" Event ","name":"  Gig Night  "},{"@type":"Event","name":"   "}]</script>`; expect(extractJsonLdEvents(html).map(e => e.name)).toEqual(["Gig Night"]);
    const html2 = `<script type="application/ld+json">{"@type":"Event","name":"Gig Night"}</script>`; expect(extractJsonLdEvents(html2).map(e => e.name)).toEqual(["Gig Night"]);
  });
});
