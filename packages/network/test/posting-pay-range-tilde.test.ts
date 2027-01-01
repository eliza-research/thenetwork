import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a tilde-joined pay range is read like its hyphen twin", () => {
  const spaced = parsePosting("We're hiring a data analyst, contract, $90k ~ $120k, remote");
  expect(spaced.payMin).toBe(90);
  expect(spaced.payMax).toBe(120);
  const tight = parsePosting("We're hiring a data analyst, contract, $90k~$120k, remote");
  expect(tight.payMin).toBe(90);
  expect(tight.payMax).toBe(120);
  const bare = parsePosting("We're hiring a data analyst, contract, 90k ~ 120k, remote");
  expect(bare.payMin).toBe(90);
  expect(bare.payMax).toBe(120);
});

test("the hyphen/to ranges and a lone approximate amount are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").payMax).toBe(120);
  expect(parsePosting("We're hiring a data analyst, contract, $90k to $120k, remote").payMax).toBe(120);
  expect(parsePosting("We're hiring a data analyst, contract, ~$120k, remote").payMin).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, contract, salary ~$120k, remote").payMin).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, contract, team of 5 ~ 10, remote").payMin).toBeUndefined();
});
