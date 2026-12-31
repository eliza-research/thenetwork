import { expect, test } from "vitest";
import { attendanceAbsences } from "../src/reports.ts";

test.each([
  ["I didn’t go. It looks like a nice park.", true],
  ["I didn't go", true],
  ["I didn't go, sorry.", true],
  ["I did not go to the park.", true],
  ["We did not go there.", true],
  ["we didn't go there in the end", true],
  ["I didn't go there alone. We both had a great time.", false],
  ["I didn't go there until 7. We had a great time.", false],
  ["We didn't go there by ourselves, it was great.", false],
  ["I didn't go to the park with my sister, we met there.", false],
  ["It didn't go well.", false],
  ["I didn't go back for seconds, it was great.", false],
  ["We didn't go home again until midnight. I'd meet again.", false],
])("a member's own 'didn't go' counts as missing the meetup only when it ends the clause: %s", (text, self) => {
  expect(attendanceAbsences(text).self).toBe(self);
});
