import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a stated sponsorship offer reads as sponsors", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, sponsorship provided").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, visa sponsorship is offered").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we offer sponsorship").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we provide visa sponsorship").sponsors).toBe(true);
});

test("explicit refusals take precedence and missing sponsorship stays unknown", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, sponsorship available").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, no sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, sponsorship is not provided").sponsors).toBe(false);
  expect(parsePosting("We provide visa sponsorship elsewhere. Sponsorship is not offered for this role.").sponsors).toBe(false);
  expect(parsePosting("We do not provide visa sponsorship.").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").sponsors).toBeUndefined();
});

test("a not-offering sponsorship refusal reads as no sponsors", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, not offering sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we are not providing visa sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, no longer offering sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we no longer offer sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we aren't offering sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we are offering visa sponsorship").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, not only offering sponsorship but also relocation").sponsors).toBeUndefined();
});

test("standard sponsorship refusal phrasings read as no sponsors", () => {
  const base = "We're hiring a data analyst, $90k-$120k, remote, ";
  expect(parsePosting(`${base}no H-1B sponsorship`).sponsors).toBe(false);
  expect(parsePosting(`${base}visa sponsorship cannot be provided`).sponsors).toBe(false);
  expect(parsePosting(`${base}sponsorship will not be provided`).sponsors).toBe(false);
  expect(parsePosting(`${base}candidates must be authorized to work without sponsorship`).sponsors).toBe(false);
  expect(parsePosting(`${base}candidates must be authorized to work without H-1B sponsorship`).sponsors).toBe(false);
  expect(parsePosting(`${base}we sponsor H-1B visas`).sponsors).toBe(true);
});
