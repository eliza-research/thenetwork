import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`We're hiring a data analyst, $90k-$120k, remote, ${tail}`);

test("contracted, passive and not-able sponsorship refusals read as no sponsorship", () => {
  expect(post("sponsorship isn't available").sponsors).toBe(false);
  expect(post("visa sponsorship is not an option").sponsors).toBe(false);
  expect(post("sponsorship cannot be provided").sponsors).toBe(false);
  expect(post("we are not able to sponsor").sponsors).toBe(false);
  expect(post("not able to offer visa sponsorship").sponsors).toBe(false);
});

test("sponsorship offers and unstated sponsorship are unchanged", () => {
  expect(post("sponsorship available").sponsors).toBe(true);
  expect(post("not only offering sponsorship but also relocation").sponsors).toBeUndefined();
  expect(post("discuss visa sponsorship at the interview").sponsors).toBeUndefined();
  expect(post("no sponsorship").sponsors).toBe(false);
});
