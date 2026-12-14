import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("an area refused after its name is not the posting area", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn is not an option, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn isn't an option, in Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn is not possible, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn won't work, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn does not work, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn is not an option, onsite").area).toBeUndefined();
  expect(parsePosting("hiring a nurse, $90k-$120k, Brooklyn isn’t an option, must have RN").area).toBeUndefined();
  expect(parsePosting("hiring a nurse, $90k-$120k, Brooklyn won’t work, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a nurse, $90k-$120k, Brooklyn is no longer an option, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a nurse, $90k-$120k, Brooklyn won't be possible, Queens, onsite").area).toBe("queens");
  expect(parsePosting("hiring a nurse, $90k-$120k, Brooklyn is not a place we hire, Queens, onsite").area).toBe("queens");
});

test("a stated area is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, Brooklyn is an option, onsite").area).toBe("brooklyn");
  expect(parsePosting("hiring a data analyst, $90k-$120k, in Queens, Brooklyn is not an option, onsite").area).toBe("queens");
  expect(parsePosting("hiring a data analyst, $90k-$120k, not in Brooklyn, in Queens, onsite").area).toBe("queens");
});
