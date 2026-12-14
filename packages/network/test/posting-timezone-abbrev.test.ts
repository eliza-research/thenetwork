import { expect, test } from "vitest";
import { parsePosting, type JobPosting } from "../src/jobs.ts";
import { Mini } from "./mini.ts";

test("a bare ET, CT, MT, or PT reads as the timezone it states", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, ET").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, CT").timezone).toBe("America/Chicago");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, MT").timezone).toBe("America/Denver");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, PT").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("Remote role, working hours ET.").timezone).toBe("America/New_York");
  expect(parsePosting("Remote role, PT hours.").timezone).toBe("America/Los_Angeles");
});

test("an abbreviation that is not a timezone stays unread", () => {
  expect(parsePosting("We're hiring a PT, $90k-$120k, remote").timezone).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, et").timezone).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, EST").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").timezone).toBeUndefined();
});

test("postal codes and job titles do not imply working hours", () => {
  expect(parsePosting("Hiring a designer in Hartford, CT, $90k-$120k").timezone).toBeUndefined();
  expect(parsePosting("Role based in MT").timezone).toBeUndefined();
  expect(parsePosting("Hiring a physical therapist (PT), $90k-$120k").timezone).toBeUndefined();
  expect(parsePosting("Remote, timezone: PT").timezone).toBe("America/Los_Angeles");
  expect(parsePosting("Remote role, timezone: ET").timezone).toBe("America/New_York");
  expect(parsePosting("Remote role, hours are ET").timezone).toBe("America/New_York");
  expect(parsePosting("Remote role, timezone is ET").timezone).toBe("America/New_York");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, based in MT").timezone).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, located in CT").timezone).toBeUndefined();
});

test("an explicit schedule reaches the confirmed job", async () => {
  const jobs: JobPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onPosting: job => jobs.push(job),
  });
  await w.onboard("mgr");
  await w.say("mgr", "We're hiring a data analyst, level 2, $90k-$120k, remote, 9am-5pm ET");
  expect(jobs).toHaveLength(0);
  expect(w.to("mgr").at(-1)?.body).toContain("Eastern time");
  await w.say("mgr", "yes, PT");
  expect(jobs).toHaveLength(0);
  expect(w.to("mgr").at(-1)?.body).toContain("Pacific time");
  await w.say("mgr", "yes");
  expect(jobs).toMatchObject([{ timezone: "America/Los_Angeles" }]);
});
