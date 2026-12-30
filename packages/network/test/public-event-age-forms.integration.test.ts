import { expect, test } from "vitest";
import { listedEventMinimumAge } from "../../core/src/public-event-age.ts";
import { publicEventMemberAllowsMatch } from "../../core/src/generated/publicEventCatalog.ts";
import { soloEventAgeAllowed } from "../../core/src/generated/soloConcierge.ts";
import { publicEventRevision } from "../src/public-event-revision.ts";
import type { NetworkEvent } from "@thenetwork/core";
import { Mini } from "./mini.ts";

test("listedEventMinimumAge gates 18-to-20 adults out of ampersand, range, and minimum-age 21+ public events", async () => {
  const w = new Mini([
    { id: "jun", name: "Jun Park", age: 19 },
    { id: "sana", name: "Sana Lin", age: 23 },
    { id: "omar", name: "Omar Patel", age: 25 },
  ]);
  const start = w.clock.now() + 3_600_000;
  const end = start + 3_600_000;
  const link = "https://www.nycgovparks.org/events/2026/10/07/rooftop-jazz";
  const baseEvent: NetworkEvent = {
    id: "nyc-parks:rooftop-jazz",
    title: "Rooftop Jazz (21 and above)",
    city: "nyc",
    area: "Williamsburg",
    start,
    end,
    tags: ["music"],
    category: "hobby",
    listing: { venue: "McCarren Park", lat: 40.7206, lng: -73.9518, url: link },
  };
  const baseCtx = w.ctx();
  w.net.init({ ...baseCtx, snapshot: () => ({ ...baseCtx.snapshot(), events: [baseEvent] }) });
  await w.onboard("jun");
  await w.onboard("sana");
  await w.onboard("omar");

  const opps = (w.net as unknown as { opps: Map<string, unknown> }).opps;
  opps.set("opp_under_21", {
    id: "opp_under_21",
    category: "hobby",
    stage: "scheduled",
    participants: ["jun", "sana"],
    status: new Map([["jun", "yes"], ["sana", "yes"]]),
    plan: { eventId: baseEvent.id },
    publicEventRevision: publicEventRevision(baseEvent),
  });
  opps.set("opp_21_plus", {
    id: "opp_21_plus",
    category: "hobby",
    stage: "scheduled",
    participants: ["sana", "omar"],
    status: new Map([["sana", "yes"], ["omar", "yes"]]),
    plan: { eventId: baseEvent.id },
    publicEventRevision: publicEventRevision(baseEvent),
  });

  expect(w.net.approvedPublicEventLink("opp_21_plus", "sana", `Confirmed\n${link}`)).toBe(link);
  expect(w.net.approvedPublicEventLink("opp_under_21", "jun", `Confirmed\n${link}`)).toBeUndefined();

  for (const event of [
    { title: "Rooftop Jazz (21 & over)", tags: ["music"] },
    { title: "Founders Mixer — 21 & up", tags: ["networking"] },
    { title: "Late Lounge (21 and upwards)", tags: ["nightlife"] },
    { title: "Gallery Late Night (21 years and older)", tags: ["art"] },
    { title: "Supper Club", tags: ["food", "Ages 21-35"] },
    { title: "Wine Tasting", tags: ["food", "Age 21 to 35"] },
    { title: "Rooftop Jazz", tags: ["music", "21 years of age or older"] },
    { title: "Late Lounge", tags: ["nightlife", "Must be at least 21 to enter"] },
    { title: "Vinyl Listening Room", tags: ["music", "Minimum age: 21"] },
    { title: "Trivia Night", tags: ["games", "Min. age 21"] },
    { title: "Rooftop Jazz — Over 21s only", tags: ["music"] },
    { title: "Late Lounge (21s and over)", tags: ["nightlife"] },
    { title: "Rooftop Jazz — 21-and-over", tags: ["music"] },
    { title: "Late Lounge (21-and-older)", tags: ["nightlife"] },
    { title: "Wine Tasting", tags: ["food", "21s-and-over"] },
    { title: "Supper Club", tags: ["food", "21-years-and-over"] },
    { title: "Wine Tasting", tags: ["food", "No under-21s"] },
    { title: "Supper Club", tags: ["food", "Must be 21 to enter"] },
    { title: "Trivia Night", tags: ["games", "Must be 21 with valid ID"] },
    { title: "Late Lounge", tags: ["nightlife", "You must be 21 w/ ID"] },
    { title: "Rooftop Jazz", tags: ["music", "Guests must be 21 years old with a valid photo ID"] },
    { title: "Rooftop Jazz — 21 plus", tags: ["music"] },
    { title: "Late Lounge (21-plus)", tags: ["nightlife"] },
  ]) {
    const minimum = listedEventMinimumAge(event);
    expect(minimum).toBe(21);
    expect(publicEventMemberAllowsMatch(true, 19 >= minimum, true, true)).toBe(false);
    expect(soloEventAgeAllowed(19, minimum, false)).toBe(false);
    expect(publicEventMemberAllowsMatch(true, 21 >= minimum, true, true)).toBe(true);
  }
  expect(listedEventMinimumAge({ title: "Open Mic (18 & up)", tags: ["comedy"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Gallery Late", tags: ["art", "18 years of age and over"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Open Mic", tags: ["comedy", "Must be at least 18 years old to attend"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Open Mic (18 plus)", tags: ["comedy"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "18-and-over show", tags: ["music"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Salon For Adults", tags: ["books"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Mixer", tags: ["Ages 35-21"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Ice Age 2 Outdoor Screening", tags: ["film"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "9-11 Memorial Walk", tags: ["history"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "10 to 12 Mile Trail Run", tags: ["running"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 21 people expected", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "21 songs and over an hour of music", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Community Dinner — $25 plus tax", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Early Bird $18 plus tax", tags: ["art"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Tickets $30 plus fees", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Street Fair with 50 plus vendors", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Craft Market with 21 plus vendors", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Book Swap — 100 plus books", tags: ["books"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Community Dinner — $21+ tax", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Tickets $18+ fees", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Gallery $25+ suggested donation", tags: ["art"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Craft Market with 21+ vendors", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Rooftop Jazz (21+)", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "21+ guests only", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Open to 21+ guests", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "18+ guests welcome", tags: ["music"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "21+ drinks specials, ID required", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Rooftop Jazz — 21+ drinks", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "18+ drinks specials", tags: ["music"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "21 plus drinks specials", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Street Fair with 21 plus guests expected", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Late Lounge — No one under 21 admitted", tags: ["nightlife"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Open Mic — Nobody under 18", tags: ["comedy"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Gallery Late", tags: ["art", "Guests under 21 will not be admitted"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Trivia Night", tags: ["games", "Under 21 not allowed"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Community Dinner — No one under 21 admitted free", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Community Dinner — No one under 21 admitted for free", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Community Dinner — No one under 21 gets in free", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Family Matinee — Under 21 welcome", tags: ["film"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Cinema Late — Under 21 will never be admitted", tags: ["film"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Community Dinner — Under 21 not admitted free", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Community Dinner — Under 21 not admitted for free", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Roller Coaster — No one under 48 inches allowed", tags: ["park"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Zip Line — No one under 5 feet allowed", tags: ["park"] })).toBe(0);
});

test("explicit attendance estimates and inventory counts do not impose an age limit", () => {
  expect(listedEventMinimumAge({ title: "Street Fair with 50+ attendees expected", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Concert expecting 100+ participants", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Market with 15+ stalls", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Festival with 40+ food trucks", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Raffle with 100+ raffle prizes", tags: ["social"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Zine fest with 50+ pages", tags: ["books"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Night market featuring 30+ food trucks." })).toBe(0);
  expect(listedEventMinimumAge({ title: "Rally expecting 80+ participants" })).toBe(0);
});

test("inventory and attendance counts still impose no age limit when the field continues past them", () => {
  expect(listedEventMinimumAge({ title: "Festival with 40+ food trucks on site", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Market with 15+ stalls and 40+ food trucks", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Concert expecting 100+ participants tonight", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Raffle with 100+ raffle prizes tonight", tags: ["social"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Zine fest with 50+ pages of comics", tags: ["books"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Market, 15+ stalls, open late", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Ages 21+ with 40+ food trucks on site", tags: ["food"] })).toBe(21);
});

test("an ambiguous count cannot make a restricted event available to a minor", () => {
  for (const [title, age] of [
    ["Singles meetup with 25+ singles", 25],
    ["Walk with 21+ guests", 21],
    ["Event expecting 21+ guests only", 21],
    ["Workshop expecting 18+ participants, ID required", 18],
    ["Lounge with 21+ guests expected to show ID", 21],
    ["Dinner expecting 21 plus attendees only", 21],
    ["Lounge with 18+ tickets", 18],
    ["Workshop with 18+ attendees", 18],
    ["Fair with 21+members", 21],
    ["Concert with 21 plus participants", 21],
    ["Festival with 21+ stages", 21],
    ["Outdoor event with 18+ seats", 18],
    ["Seniors lunch with 65+ seniors expected", 65],
    ["Ages 21+ with 40+ food trucks", 21],
  ] as const) {
    const minimum = listedEventMinimumAge({ title, tags: ["All ages"] });
    expect(minimum, title).toBe(age);
    expect(soloEventAgeAllowed(16, minimum, true)).toBe(false);
  }
});

test("an attendance or inventory noun cannot cancel a stated age limit", () => {
  for (const title of [
    "Ages 21+ attendees only",
    "Must be 21+ members only",
    "21+ singles night",
    "Open to 21+ participants",
    "21 years old+ tickets left",
    "21 plus ticketed event",
    "21 plus guests only",
    "Admission only with 21+ tickets",
    "Event with 21+ participants only",
    "Event with 21+ participants, ID required",
    "Event with 21+ tickets required",
    "Admission restricted to ages 21+ tickets required",
  ]) {
    const minimum = listedEventMinimumAge({ title, tags: ["All ages"] });
    expect(minimum, title).toBe(21);
    expect(soloEventAgeAllowed(17, minimum, true)).toBe(false);
    expect(publicEventMemberAllowsMatch(true, 19 >= minimum, true, true)).toBe(false);
  }
  expect(listedEventMinimumAge({ title: "Seniors lunch 65+ seniors", tags: ["food"] })).toBe(65);
  expect(listedEventMinimumAge({ title: "Open to 65+ seniors" })).toBe(65);
  expect(listedEventMinimumAge({ title: "Workshop 18+", description: "Participants welcome." })).toBe(18);
  expect(listedEventMinimumAge({ title: "Jazz 21+", description: "Concert expecting 100+ participants" })).toBe(21);
  expect(listedEventMinimumAge({ title: "Rooftop Jazz — 21+ only", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Late Lounge — 21+ nightclub", tags: ["nightlife"] })).toBe(21);
});

test("an apostrophe plural age gate keeps minors and under-age adults out like the plain plural", () => {
  for (const [title, age] of [
    ["Rooftop Jazz — Over 21's only", 21],
    ["Late Lounge — Over 21’s only", 21],
    ["Comedy Club — OVER 18'S ONLY", 18],
    ["Open Mic — Over-18's night", 18],
    ["Late Lounge (21's and over)", 21],
    ["Wine Tasting — 21’s & over", 21],
    ["Gallery Late — Under 18's will not be admitted", 18],
    ["Trivia Night — Under 21ʼs not allowed", 21],
  ] as const) {
    const minimum = listedEventMinimumAge({ title, tags: ["All ages"] });
    expect(minimum, title).toBe(age);
    expect(soloEventAgeAllowed(16, minimum, true), title).toBe(false);
    expect(publicEventMemberAllowsMatch(true, 16 >= minimum, true, true), title).toBe(false);
  }
  expect(publicEventMemberAllowsMatch(true, 19 >= listedEventMinimumAge({ title: "Supper Club — Over 21's only" }), true, true)).toBe(false);
  expect(listedEventMinimumAge({ title: "Hits of the 70's, 80's and 90's", tags: ["music"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Kids' Corner — Under 12's free", tags: ["family"] })).toBe(0);
});

test("listedEventMinimumAge reads must-be-over and to-get-in forms", () => {
  const cases: [string, number][] = [
    ["Must be over 21", 21],
    ["must be over 21 to get in", 21],
    ["must be over 21 to enter", 21],
    ["you must be 21 to get in", 21],
    ["must be at least 21 to get in", 21],
    ["Guests must be over 18 to attend", 18],
    ["Must be over 18", 18],
    ["must be above 21 to enter", 21],
    ["Must be over 21, ID required", 21],
    ["Must be over 21 years old", 21],
  ];
  for (const [title, want] of cases) {
    expect(listedEventMinimumAge({ title, tags: [] })).toBe(want);
  }
  expect(listedEventMinimumAge({ title: "Must be 21 to enter", tags: [] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Over 21 people expected", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be over 21 people", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be 21 characters", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Kids must be 5 with a parent", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Team must be 4 with ID", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Team size must be 21 with ID", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Group size must be 18 with ID", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be over 50%", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Temperature must be above 60 degrees", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be over 10 miles", tags: [] })).toBe(0);
});

test("listedEventMinimumAge reads must-be-at-least minimum ages without a to-enter tail", () => {
  expect(listedEventMinimumAge({ title: "Rooftop Jazz (21 & over)", tags: ["music"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Late Lounge", tags: ["nightlife", "Must be at least 21 to enter"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Open Mic", tags: ["comedy", "Must be at least 18 years old to attend"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Rooftop Jazz", tags: ["music", "Must be at least 21 years old"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Gallery Late — Guests must be at least 21 years old.", tags: ["art"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Open Mic", tags: ["comedy", "Must be at least 18"] })).toBe(18);
  expect(listedEventMinimumAge({ title: "Trivia Night — You must be at least 21 years of age", tags: ["games"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Supper Club", tags: ["food", "Attendees must be 21 years old"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Vinyl Listening Room", tags: ["music", "must be 21 years of age"] })).toBe(21);
  expect(listedEventMinimumAge({ title: "Group booking must be at least 10 people", tags: ["food"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be at least 18 characters", tags: ["games"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be at least 50% full", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be at least 21 years of experience", tags: ["work"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Must be at least 21 days old", tags: ["market"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Trivia Night", tags: ["games", "Your team must be at least 4"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Birthday Social", tags: ["social", "Party must be at least 8"] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Pickup Game", tags: ["sports", "Must be at least 5 players"] })).toBe(0);
});

test("listedEventMinimumAge reads bare over-N age gates without a must-be tail", () => {
  const cases: [string, number][] = [
    ["Over 21 only", 21],
    ["Over-21 only", 21],
    ["Guests over 21 welcome", 21],
    ["Over 21, ID required", 21],
    ["Over 21. ID required.", 21],
    ["Strictly over 21", 21],
    ["Over 18 only", 18],
    ["Over 25 only", 25],
  ];
  for (const [title, want] of cases) {
    expect(listedEventMinimumAge({ title, tags: [] })).toBe(want);
  }
  expect(listedEventMinimumAge({ title: "Over 21 people expected", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 21 attendees expected", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 21 guests", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 21 years in business", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 21 miles of trails", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 21 minutes long", tags: [] })).toBe(0);
  // Quantity copy is not an age gate: the bare "over N" form needs an
  // age-gate context (only / welcome / admitted / ID required / strictly).
  expect(listedEventMinimumAge({ title: "Family fair: over 30 rides and games", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 50 stalls", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 100 prizes to win", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 40 flavors to try", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Over 60 tables set up", tags: [] })).toBe(0);
  expect(listedEventMinimumAge({ title: "Strictly over 21 people expected", tags: [] })).toBe(0);
});
