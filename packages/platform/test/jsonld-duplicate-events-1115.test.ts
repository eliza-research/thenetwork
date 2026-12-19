import { expect, test } from "vitest";
import { extractJsonLdEvents } from "../src/external-recs/events.ts";

const block = (body: string) => `<script type="application/ld+json">${body}</script>`;
const event = (name: string, url: string) =>
  JSON.stringify({ "@type": "Event", name, url, startDate: "2026-12-20T19:00:00-05:00" });

test("the same JSON-LD event in two script blocks is extracted once", () => {
  const html = block(event("Rooftop Social", "https://example.com/e/1"))
    + block(event("Rooftop Social", "https://example.com/e/1"))
    + block(event("Gallery Night", "https://example.com/e/2"));
  expect(extractJsonLdEvents(html).map(e => e.name)).toEqual(["Rooftop Social", "Gallery Night"]);
});

test("key order does not make a duplicate a different event", () => {
  const reordered = JSON.stringify({
    startDate: "2026-12-20T19:00:00-05:00", url: "https://example.com/e/1", name: "Rooftop Social", "@type": "Event",
  });
  const html = block(event("Rooftop Social", "https://example.com/e/1")) + block(reordered);
  expect(extractJsonLdEvents(html)).toHaveLength(1);
});
