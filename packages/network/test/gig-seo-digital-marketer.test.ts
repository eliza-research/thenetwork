import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an SEO specialist or consultant gig starts and reads as writing_ops with the seo skill", () => {
  expect(isGigCommand("I need an SEO specialist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("I need an SEO consultant in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need an SEO specialist in Brooklyn, $50/hr"))
    .toMatchObject({ category: "writing_ops", skills: ["seo"] });
  expect(parseGigPosting("post a gig: need an SEO consultant in Brooklyn, $50/hr"))
    .toMatchObject({ category: "writing_ops", skills: ["seo"] });
});

test("a digital marketer gig starts and reads as writing_ops with the digital_marketing skill", () => {
  expect(isGigCommand("I need a digital marketer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a digital marketer in Brooklyn, $50/hr"))
    .toMatchObject({ category: "writing_ops", skills: ["digital_marketing"] });
});

test("counted SEO and digital marketer roles carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 SEO specialists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two digital marketers in Brooklyn, $50/hr"))
    .toMatchObject({ category: "writing_ops", slots: 2 });
});

test("SEO and digital marketing offerers parse as offering", () => {
  expect(parseNaturalGigIntent("I'm an SEO specialist offering SEO services")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a digital marketer offering digital marketing")?.side).toBe("offering");
});
