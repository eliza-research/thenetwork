import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";
import { isPostingCommand, parsePosting, postingDetailsChanged, readPostingText } from "../src/jobs.ts";

test("hiring 2x a role reads as two openings with the role as title", () => {
  const post = parsePosting("We're hiring 2x data analysts, $90k-$120k, remote");
  expect(post.openings).toBe(2);
  expect(post.title).toBe("data analysts");
  expect(parsePosting("We're hiring 2 x data analysts, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring 3x engineers, $90k-$120k, remote").openings).toBe(3);
});

test("a gig for 2x a role reads as two slots with the role as title", () => {
  const gig = parseGigPosting("post a gig: need 2x movers in Brooklyn, $50/hr");
  expect(gig.slots).toBe(2);
  expect(gig.title).toBe("movers");
  expect(parseGigPosting("post a gig: need 2 x movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: 2x spots in Brooklyn, $50/hr").slots).toBe(2);
});

test("existing count readings are unchanged", () => {
  expect(parsePosting("We're hiring 2 data analysts, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring data analysts x2, $90k-$120k, remote").openings).toBe(2);
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a multiplier reaches bare hiring, gig intake and opening corrections", () => {
  const ctx = { postings: [], newId: "design", storedPosting: () => undefined };
  for (const count of ["2x", "2 x", "2X", "2×"]) {
    const body = "Hiring " + count + " designers, level 2, $90k-$120k, remote";
    expect(isPostingCommand(body), count).toBe(true);
    expect(readPostingText(body, ctx)).toMatchObject({ ready: true, draft: { title: "designers", openings: 2 } });
    const gig = "Need " + count + " movers in Brooklyn $50/hr";
    expect(isGigCommand(gig), count).toBe(true);
    expect(parseGigPosting(gig)).toMatchObject({ title: "movers", slots: 2 });
  }
  const draft = { title: "designers", mode: "remote", payMin: 90, payMax: 120, seniority: 2, asked: "openings" } as const;
  expect(readPostingText("2x", { ...ctx, draft })).toMatchObject({ ready: true, draft: { openings: 2 } });
  expect(postingDetailsChanged("Yes, 2x openings", { ...draft, openings: 1 })).toBe(true);
  expect(postingDetailsChanged("Yes, 2x designers", { ...draft, openings: 1 })).toBe(true);
  expect(parseGigPosting("Post a gig: 2x movers, $50/hr")).toMatchObject({ slots: 2, title: "movers" });
  expect(isPostingCommand("Hiring designers x2, $90k-$120k, remote")).toBe(true);
  expect(isPostingCommand("Hiring 2x designers, $90k-$120k, remote?")).toBe(false);
});

test("a malformed multiplier is not a valid headcount or a partial count", () => {
  for (const count of ["0x", "-3x", "1/2x", "2-3x", "2.5x"]) {
    expect(readPostingText("Hiring " + count + " designers, $90k-$120k, remote", {
      postings: [], newId: "design", storedPosting: () => undefined,
    }), count).toMatchObject({ ready: false, draft: { asked: "openings", openings: 0 } });
    expect(parseGigPosting("Need " + count + " movers in Brooklyn $50/hr").slots, count).toBe(0);
  }
  expect(parsePosting("Hiring a designer, $90k-$120k, remote, 2x salary bonus").openings).toBeUndefined();
  expect(parseGigPosting("Need a mover, $2x slots").slots).toBeUndefined();
  expect(parsePosting("Hiring six designers").openings).toBe(6);
  expect(parseGigPosting("Need two dozen movers").slots).toBe(24);
  expect(parsePosting("Hiring 2x dozen designers").openings).toBe(24);
  expect(parsePosting("Hiring a half dozen data analysts, $90k-$120k, remote").openings).toBe(6);
  expect(parsePosting("Hiring a couple of dozen data analysts, $90k-$120k, remote").openings).toBe(24);
  expect(parsePosting("Hiring half a dozen data analysts, $90k-$120k, remote").openings).toBe(6);
  expect(parsePosting("Hiring a couple dozen data analysts, $90k-$120k, remote").openings).toBe(24);
  expect(parseGigPosting("post a gig: need a half dozen movers in Brooklyn, $50/hr").slots).toBe(6);
  expect(parseGigPosting("post a gig: need a couple of dozen movers in Brooklyn, $50/hr").slots).toBe(24);
});
