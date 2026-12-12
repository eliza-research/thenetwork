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
  expect(parsePosting("We're seeking a data analyst to start Monday" + tail).title).toBe("data analyst");
  expect(parsePosting("Seeking a data analyst who knows SQL" + tail).title).toBe("data analyst");
  expect(parsePosting("We need a data analyst ASAP" + tail).title).toBe("data analyst");
  expect(parsePosting("We're seeking candidates" + tail).title).toBeUndefined();
  expect(parsePosting("Looking for help, $90k, remote").title).toBeUndefined();
  expect(parsePosting("Looking for a help desk analyst" + tail).title).toBe("help desk analyst");
});

test("a start clause after the role is not part of the seeking title", () => {
  expect(parsePosting("Seeking a data analyst starting Monday" + tail).title).toBe("data analyst");
  expect(parsePosting("Seeking a data analyst beginning January" + tail).title).toBe("data analyst");
  expect(parsePosting("Seeking a data analyst immediately" + tail).title).toBe("data analyst");
  expect(parsePosting("We need a data analyst now" + tail).title).toBe("data analyst");
  expect(parsePosting("We need a data analyst today" + tail).title).toBe("data analyst");
});
