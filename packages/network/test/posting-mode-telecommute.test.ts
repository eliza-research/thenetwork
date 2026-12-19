import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { isPostingCommand, parsePosting, postingReplyQualified } from "../src/jobs.ts";

test("telecommute and work from anywhere read as remote", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, telecommute").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, telecommuting").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, work from anywhere").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, telecommute, $50/hr").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, work from anywhere, $50/hr").mode).toBe("remote");
});

test("office-based and on premises read as onsite", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, office-based in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on premises in Brooklyn").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, office-based in Brooklyn, $50/hr").mode).toBe("onsite");
  expect(parseGigPosting("post a gig: need a designer, on premises in Brooklyn, $50/hr").mode).toBe("onsite");
});

test("refusals and existing modes are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not telecommute, office-based in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not office-based, telecommute").mode).toBe("remote");
  expect(parseGigPosting("post a gig: need a designer, not telecommute, office-based in Brooklyn, $50/hr").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").mode).toBe("remote");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, in-office in Brooklyn").mode).toBe("onsite");
  expect(parsePosting("We're hiring a data analyst telecommute, $90k-$120k")).toMatchObject({ title: "data analyst", mode: "remote" });
});

test("a bare hiring command keeps the title and the location attached to the work mode", () => {
  for (const term of ["telecommute", "work from anywhere", "office-based", "on premises", "telecommuting unavailable", "not office-based"]) {
    const body = "Hiring a designer " + term + ", $90k-$120k";
    expect(isPostingCommand(body), term).toBe(true);
    expect(parsePosting(body).title, term).toBe("designer");
    expect(parseGigPosting("Need a designer " + term + ", $50/hr").title, term).toBe("designer");
  }
  expect(parsePosting("Hiring a designer office-based in Brooklyn, working with staff in Williamsburg, $90k-$120k").area).toBe("brooklyn");
});

test("declined work arrangements are not offers or confirmations", () => {
  for (const term of ["cannot work from anywhere", "telecommuting unavailable", "can't telecommute", "onsite, telecommute"]) {
    expect(parsePosting("Hiring a designer, $90k-$120k, " + term).mode, term).toBe("onsite");
    expect(parseGigPosting("Need a designer, $50/hr, " + term).mode, term).toBe("onsite");
  }
  expect(parsePosting("Hiring a designer, not telecommute or office-based").mode).toBeUndefined();
  expect(parseGigPosting("Need a designer, office-based is not available").mode).toBeUndefined();
  expect(postingReplyQualified("yes, not office-based", { mode: "onsite" })).toBe(true);
  expect(postingReplyQualified("yes, not telecommuting", { mode: "remote" })).toBe(true);
});
