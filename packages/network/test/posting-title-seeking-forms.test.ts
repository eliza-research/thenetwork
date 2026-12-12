import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const tail = ", $90k-$120k, remote";

test("a seeking, looking-for, or need lead reads the title it names", () => {
  expect(parsePosting("We're seeking a data analyst" + tail).title).toBe("data analyst");
  expect(parsePosting("Looking for a data analyst" + tail).title).toBe("data analyst");
  expect(parsePosting("We need a data analyst" + tail).title).toBe("data analyst");
  expect(parsePosting("Seeking data analyst" + tail).title).toBe("data analyst");
});

test("existing title forms and non-title seeking are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst" + tail).title).toBe("data analyst");
  expect(parsePosting("Looking for work" + tail).title).toBeUndefined();
  expect(parsePosting("Seeking employment" + tail).title).toBeUndefined();
  expect(parsePosting("Looking for a technical cofounder" + tail).title).toBeUndefined();
});
