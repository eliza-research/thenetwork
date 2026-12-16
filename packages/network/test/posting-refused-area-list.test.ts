import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a coordinated refused area list saves none of its areas as the posting area", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, not in Brooklyn or Queens, in Manhattan, onsite").area).toBe("manhattan");
  expect(parsePosting("hiring a data analyst, $90k-$120k, not in Queens or Brooklyn, in Manhattan, onsite").area).toBe("manhattan");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn or Queens is not an option, Manhattan, onsite").area).toBe("manhattan");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn and Queens won't work, Manhattan, onsite").area).toBe("manhattan");
});

test("stated areas are unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, not in Brooklyn, in Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, in Brooklyn or Queens, onsite").area).toBe("brooklyn");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn is an option, Queens, onsite").area).toBe("brooklyn");
});
