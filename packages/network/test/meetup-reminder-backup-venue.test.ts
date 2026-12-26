import { expect, test } from "vitest";
import type { VenueRecord } from "@thenetwork/core";
import { MeetupCoordinator, type MeetupPartyInfo } from "../src/meetup-coord.ts";
import { VenueManager } from "../src/venue-manager.ts";
import { Mini } from "./mini.ts";

async function booked() {
  const ids = ["a", "b"];
  const w = new Mini(ids.map((id, i) => ({
    id,
    name: ["Ana Diaz", "Ben Ito"][i]!,
    age: 30,
    area: "Greenpoint",
    interests: ["climbing", "hiking"],
    skills: ["belaying"],
    quietHours: [23, 7] as [number, number],
  })), { plans: false, growth: false, arrivalBriefs: true });
  await w.onboard(...ids);
  const id = w.propose(ids);
  await w.answerProbes(ids);
  const start = w.meetings[0]!.at;
  const at = async (minutes: number) => {
    w.clock.set(start + 60000 * minutes);
    await w.net.tick(w.clock.now());
  };
  return { w, id, start, at, mark: w.mark() };
}

test("the pre-meeting reminder does not advertise a quarantined backup venue", async () => {
  const { w, mark, at } = await booked();
  const backup = w.net.exportState().meetups!.meetups[0]!.backupVenueId!;
  w.net.venues.quarantineVenue(backup, "a", w.clock.now());
  await at(-75);
  const briefs = w.sent.slice(mark).map(s => s.body).filter(body => body.startsWith("Heads up for"));
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).not.toContain("Backup:");
});

test("the pre-meeting reminder does not name the pivoted venue as its own backup", async () => {
  const { w, start, mark, at } = await booked();
  w.clock.set(start - 70 * 60000);
  await w.say("a", "The cafe is closed today!");
  await at(-69);
  const briefs = w.sent.slice(mark).map(s => s.body).filter(body => body.startsWith("Heads up for"));
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).not.toContain("Backup:");
});

test("the pre-meeting reminder still advertises a valid backup venue", async () => {
  const { w, mark, at } = await booked();
  await at(-75);
  const briefs = w.sent.slice(mark).map(s => s.body).filter(body => body.startsWith("Heads up for"));
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).toContain("Backup: VITAL Climbing Gym (Brooklyn).");
});

// Direct coordinator cases for the reminder backup gates the Mini journey cannot
// stage: hours at meetup start, name-only listings, host validation, minors.
const START_MS = Date.UTC(2026, 11, 28, 23, 0); // 18:00 America/New_York

function directBrief(opts: {
  backup?: Partial<VenueRecord>;
  ages?: [number, number];
  validateBackupVenue?: () => boolean;
  pivoted?: boolean;
} = {}): string[] {
  const venues = new VenueManager();
  const backup: VenueRecord = { ...venues.getVenue("nyc-vital-williamsburg")!, ...opts.backup };
  venues.upsertVenue(backup);
  const ages = opts.ages ?? [30, 30];
  const parties = new Map<string, MeetupPartyInfo>([
    ["a", { id: "a", firstName: "Ana", age: ages[0], optedOut: false, confirmed: true, teenReady: true, birthKey: 20090101 }],
    ["b", { id: "b", firstName: "Ben", age: ages[1], optedOut: false, confirmed: true, teenReady: true, birthKey: 20090101 }],
  ]);
  const sent: string[] = [];
  const coord = new MeetupCoordinator({
    venues,
    ...(opts.validateBackupVenue ? { validateBackupVenue: opts.validateBackupVenue } : {}),
    teenFriendRosterAllowed: () => true,
    party: (_meetupId, id) => parties.get(id),
    blocked: () => false,
    privateFacts: () => ({ forbidden: [], canaries: [] }),
    ratesPhotos: false,
    send: (_to, body) => { sent.push(body); },
  });
  coord.registerMeetup({
    meetupId: "m1",
    app: "friends",
    city: "nyc",
    startMs: START_MS,
    participants: ["a", "b"],
    primaryVenueId: "nyc-hex-and-co-union",
    backupVenueId: backup.id,
  });
  if (opts.pivoted) {
    coord.applyBackupPivot("m1", { id: backup.id, name: backup.name, address: backup.address, arrivalLandmark: backup.arrivalLandmark });
  }
  coord.tick(START_MS - 75 * 60000);
  return sent.filter(body => body.startsWith("Heads up for"));
}

test("the reminder does not advertise a backup that closes too soon after the meetup start", () => {
  // Open at brief time (16:45, 105 min left) but only 30 min left at the 18:00 start.
  const hours = Array.from({ length: 7 }, (_, weekday) => ({ weekday, openMin: 7 * 60, closeMin: 18 * 60 + 30 }));
  const briefs = directBrief({ backup: { hours } });
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).not.toContain("Backup:");
});

test("the reminder does not advertise a name-only backup listing", () => {
  const briefs = directBrief({ backup: { id: "org-nyc-vital-williamsburg", source: "listing" } });
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).not.toContain("Backup:");
});

test("the reminder does not advertise a backup the host validator rejects", () => {
  const briefs = directBrief({ validateBackupVenue: () => false });
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).not.toContain("Backup:");
});

test("a minor meetup brief names no backup, all-ages or not", () => {
  const briefs = directBrief({ ages: [16, 17], backup: { allAges: false } });
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).not.toContain("Backup:");
});

test("an adult reminder still advertises a non-all-ages backup", () => {
  const briefs = directBrief({ backup: { allAges: false } });
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) expect(brief).toContain("Backup: VITAL Climbing Gym (Brooklyn).");
});

test("the post-pivot brief names the pivoted venue as the main venue and offers no replacement backup", () => {
  const briefs = directBrief({ pivoted: true });
  expect(briefs.length).toBeGreaterThan(0);
  for (const brief of briefs) {
    expect(brief).toContain("VITAL Climbing Gym (Brooklyn)");
    expect(brief).not.toContain("Backup:");
  }
});
