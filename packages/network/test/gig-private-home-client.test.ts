import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (where: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, " + where);

test("the client's home reads as a private home like their apartment", () => {
  expect(gig("at the client's home").privateHome).toBe(true);
  expect(gig("at client's place").privateHome).toBe(true);
  expect(gig("at the customer's apartment").privateHome).toBe(true);
  expect(gig("at the host's house").privateHome).toBe(true);
  expect(gig("at their apartment").privateHome).toBe(true);
});

test("venue, studio, and refused client-home forms are unchanged", () => {
  expect(gig("at the venue").privateHome).toBe(false);
  expect(gig("at my apartment").privateHome).toBe(true);
  expect(gig("at my studio").privateHome).toBeUndefined();
  expect(gig("not at the client's home").privateHome).toBe(false);
});

test("plural-possessive and her/his homes read as private homes too", () => {
  expect(gig("at the clients' home").privateHome).toBe(true);
  expect(gig("at the customers' place").privateHome).toBe(true);
  expect(gig("at her apartment").privateHome).toBe(true);
  expect(gig("at his house").privateHome).toBe(true);
  expect(gig("not at her apartment").privateHome).toBe(false);
  expect(gig("not at the clients' home").privateHome).toBe(false);
});
