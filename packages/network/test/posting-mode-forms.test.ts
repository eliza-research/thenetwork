import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { isPostingCommand, parsePosting, postingReplyQualified } from "../src/jobs.ts";

test("remotely and on site read as the work mode they state", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, work remotely").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on site in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, work remotely, $50/hr").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a mover on site in Brooklyn $50/hr").mode).toBe("onsite");
});

test("existing work modes and refusals are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on-site in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not remotely, on site in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Brooklyn").mode).toBe("hybrid");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k").mode).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn $50/hr, not remotely").mode).toBe("onsite");
});

test("on site keeps the title and gives the job location priority", () => {
  const post = "Hiring a photographer on site in Brooklyn, working with staff in Williamsburg, $90k-$120k";
  expect(isPostingCommand(post)).toBe(true);
  expect(parsePosting(post)).toMatchObject({ title: "photographer", mode: "onsite", area: "brooklyn" });
  expect(parseGigPosting("Need a developer remotely, $75/hr")).toMatchObject({ title: "developer", mode: "remote" });
});

test("a refused remote arrangement never counts as an offer", () => {
  for (const mode of ["onsite", "onsite, WFH", "remote unavailable", "remote work unavailable", "remote is not an option", "cannot work remotely", "cannot WFH", "can’t WFH", "not working remotely", "working remotely is not allowed"]) {
    expect(parsePosting("Hiring a data analyst, $90k-$120k, " + mode).mode).toBe("onsite");
    expect(parseGigPosting("Need a designer, $50/hr, " + mode).mode).toBe("onsite");
  }
  expect(parsePosting("Hiring a data analyst, not remotely or on site").mode).toBeUndefined();
  expect(parseGigPosting("Need a designer, not remotely or on site").mode).toBeUndefined();
  expect(postingReplyQualified("yes, remote unavailable", { mode: "remote" })).toBe(true);
  expect(postingReplyQualified("yes, not remotely", { mode: "remote" })).toBe(true);
  expect(postingReplyQualified("yes, not on site", { mode: "onsite" })).toBe(true);
});

test("a refusal at the end covers all listed workplaces", () => {
  for (const phrase of ["onsite or WFH not available", "remote or on site unavailable", "on site or remotely isn't possible"]) {
    expect(parsePosting("Hiring a designer, " + phrase).mode, phrase).toBeUndefined();
    expect(parseGigPosting("Need a designer, " + phrase).mode, phrase).toBeUndefined();
    expect(postingReplyQualified("yes, " + phrase, { mode: "onsite" }), phrase).toBe(true);
  }
});
