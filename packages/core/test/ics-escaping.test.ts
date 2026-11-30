import { expect, test } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

const NOW = Date.UTC(2026, 10, 20, 15, 0);
const START_MS = Date.UTC(2026, 10, 22, 19, 0);

function unfoldIcs(ics: string): string {
  return ics.replace(/\r\n[ \t]/g, "");
}

test("buildMeetupIcs escapes newlines as single RFC 5545 \\n and backslashes as \\\\", () => {
  const ics = buildMeetupIcs({
    uid: "escape123@ntwrk.party",
    dtstampMs: NOW,
    startMs: START_MS,
    summary: "Coffee\nCatch-up",
    location: "Room A\\B; Floor 2, West",
    description: "Line one\nLine two\r\nLine three\rPath C:\\cafe",
  });
  const unfolded = unfoldIcs(ics);

  expect(unfolded).toContain("SUMMARY:Coffee\\nCatch-up\r\n");
  expect(unfolded).not.toContain("SUMMARY:Coffee\\\\nCatch-up");
  expect(unfolded).toContain("LOCATION:Room A\\\\B\\; Floor 2\\, West\r\n");
  expect(unfolded).toContain("DESCRIPTION:Line one\\nLine two\\nLine three\\nPath C:\\\\cafe\r\n");
  expect(unfolded).not.toContain("Line one\\\\nLine two");
});
