import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a customer support or customer service rep starts gig intake like an assistant", () => {
  expect(isGigCommand("need a customer support rep, remote, $25/hr")).toBe(true);
  expect(isGigCommand("need a customer service rep, remote, $25/hr")).toBe(true);
  expect(isGigCommand("looking for a customer service representative, remote, $25/hr")).toBe(true);
  expect(isGigCommand("need a freelance customer support agent, remote, $25/hr")).toBe(true);
  expect(isGigCommand("need an assistant, remote, $25/hr")).toBe(true);
});

test("counted customer support reps read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 customer support reps, remote, $25/hr")).toBe(true);
  expect(parseGigPosting("need 2 customer support reps, remote, $25/hr")).toMatchObject({
    slots: 2, category: "writing_ops", mode: "remote",
  });
  expect(isGigCommand("need two customer service reps, remote, $25/hr")).toBe(true);
  expect(parseGigPosting("need two customer service reps, remote, $25/hr").slots).toBe(2);
});

test("a customer support rep gig reads as writing_ops with its title", () => {
  expect(parseGigPosting("need a customer support rep, remote, $25/hr")).toMatchObject({
    title: "customer support rep", category: "writing_ops", mode: "remote",
  });
  expect(parseGigPosting("post a gig: need a customer service rep, remote, $25/hr").category).toBe("writing_ops");
});

test("a question or a lookalike does not start customer support intake", () => {
  expect(isGigCommand("Do you need a customer support rep?")).toBe(false);
  expect(isGigCommand("need a customer, remote, $25/hr")).toBe(false);
  expect(isGigCommand("need a customer supportx rep, remote, $25/hr")).toBe(false);
});
