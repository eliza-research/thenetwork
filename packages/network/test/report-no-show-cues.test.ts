import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("no-show report cues", () => {
  it("reads every way a report names a no-show as no_show, from one table", () => {
    const absent = [
      "he never showed up",
      "she stood me up",
      "he was a no-show",
      "she ghosted me",
      "he couldn't make it",
      "she didn't turn up",
      "he ghosted us after we booked",
      "she is ghosting me since tuesday",
      "he went ghost on me",
      "she disappeared on me",
      "he stopped replying to me",
      "she never texted back",
      "he hasn't replied back",
      "she left me on read",
      "he ignored my messages",
      "she went silent on me",
      "he went dark on me",
      "she flaked on me",
      "he flaked",
      "she totally flaked out",
      "he bailed on me",
      "she ditched me",
      "he blew me off",
      "she blew off our date",
      "he skipped our coffee",
      "she skipped out on me",
      "i got stood up",
      "he cancelled on me",
      "she cancelled last minute",
      "he cancelled the date at the last minute",
      "she backed out at the last minute",
      "he called it off last minute",
      "she texted me last minute to cancel",
      "he cancelled and never rescheduled",
      "she never appeared",
      "he failed to show up",
      "she still hasn't shown up",
      "he didn't bother showing up",
      "she was nowhere to be seen",
      "there was no sign of him",
      "he left me waiting",
      "i waited alone for an hour",
      "i sat alone waiting for her",
    ];
    for (const text of absent) expect(reportKindOf(text), text).toBe("no_show");
  });

  it("keeps late arrivals, rescheduled cancellations, denials and the reporter's own absence as other", () => {
    const benign = [
      "he arrived late but he came",
      "she cancelled our first plan and rescheduled for friday",
      "he texted he was running late and then arrived",
      "she replied late but apologised",
      "i flaked on him, sorry",
      "i cancelled last minute because of work",
      "we ditched the plan together",
      "he disappeared to the bathroom and came back",
      "she stopped replying to her ex",
      "he never ghosted me, we talked all week",
      "she didn't flake on me",
      "he waited alone for me at the bar",
      "she cancelled the date and we rescheduled",
      "he showed up on time and was polite",
      "we waited together for a table",
      "she texted me back the next morning",
      "he was late by ten minutes",
      "i stopped replying to him",
      "there was no sign of rain",
      "she arrived and we had coffee",
    ];
    for (const text of benign) expect(reportKindOf(text), text).toBe("other");
  });
});
