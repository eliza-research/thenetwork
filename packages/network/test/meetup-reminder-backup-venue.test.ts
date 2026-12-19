import { expect, test } from "vitest";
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
