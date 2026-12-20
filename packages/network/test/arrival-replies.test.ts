import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";
import { parseArrivalText } from "../src/meetup-coord.ts";

test.each([
  ["I’ll be a quarter of an hour late", 15],
  ["sorry, running late by a quarter hour", 15],
  ["running three-quarter hour late", 45],
  ["I'll get there three quarters of an hour late", 45],
  ["we'll be there half an hour late", 30],
  ["we will be twenty minutes late", 20],
  ["we are 20 minutes late", 20],
  ["I'm behind by 20 minutes", 20],
  ["behind by half an hour", 30],
  ["my train is 20 minutes delayed", 20],
  ["half an hour delayed", 30],
  ["sorry, 20 minutes delayed", 20],
  ["stuck in traffic, about 10 minutes", 10],
  ["I'm delayed by about twenty minutes", 20],
  ["running late by like 10 minutes", 10],
  ["I'm behind schedule by about an hour", 60],
  ["I'll be late by about an hour and a quarter", 75],
])("reads an ETA from %j", (body, etaMinutes) => {
  expect(parseLateArrivalReport(body)).toEqual({ isLate: true, etaMinutes });
  expect(parseArrivalText(body)).toMatchObject({ state: "late", etaMinutes });
});

test.each([
  "I'm slightly late", "I'm somewhat late", "I'm kind of late", "I'm kinda late", "I'm quite late",
  "I'm rather late", "I'm a tad late", "I'm very slightly late", "I'm slightly behind schedule",
  "sorry, running pretty late", "I'll be there late", "I'm behind by a few minutes", "we're running late",
  "we are running late", "we'll be late", "sorry, we're late", "stuck in traffic",
  "sorry, stuck in traffic, running late",
])("reads a late report without inventing an ETA for %j", body => {
  expect(parseLateArrivalReport(body)).toEqual({ isLate: true });
});

test.each([
  "I'm slightly early", "I'm not slightly late", "I'm pretty late yesterday", "is she slightly late?",
  "we are not late", "we're on time", "we'll be there at 7", "I'll be there in a quarter of an hour",
  "behind by a lot", "the project is behind by 20 minutes", "the flight was 20 minutes delayed yesterday",
  "is it 20 minutes delayed?", "stuck in traffic yesterday was awful", "we'll get there on time",
])("keeps other messages out of late notices for %j", body => {
  expect(parseLateArrivalReport(body)).toEqual({ isLate: false });
});

test.each([
  "Her train is stuck", "His subway is stuck", "Their bus is stuck", "Her traffic is bad",
  "She's stuck in traffic", "He is stuck in traffic", "They're stuck in traffic",
])("does not relay a third person's stuck trip as the sender running late for %j", body => {
  expect(parseArrivalText(body)).toBeUndefined();
});

test.each(["My train is stuck", "I'm stuck in traffic", "Traffic is bad", "Train is stuck", "Stuck in traffic"])(
  "still relays the sender's own stuck trip for %j",
  body => expect(parseArrivalText(body)?.state).toBe("late"),
);

test("a direct late report after a third person's stuck trip still relays with its ETA", () => {
  expect(parseArrivalText("Her train is stuck, I'm running 10 min late")).toMatchObject({ state: "late", etaMinutes: 10 });
});

test.each(["I'm inside", "im inside", "I am inside", "we're inside", "we are inside"])(
  "reads a current arrival in %j",
  body => expect(parseArrivalText(body)?.state).toBe("arrived"),
);

test.each(["found seats", "got seats", "got a seat", "grabbed a seat", "grabbed seats", "got a table"])(
  "keeps seating separate from meeting for %j",
  body => expect(parseArrivalText(body)?.state).toBe("seated"),
);

test.each(["we're all here", "we are all here", "everyone is here", "everybody's here", "all here together"])(
  "accepts a direct whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);

test.each([
  "I can't see you", "cant see you", "cannot see you", "I can't see anyone", "cannot spot you",
  "cannot spot the group", "can't spot you", "looking for him", "looking for her", "I don't see her",
])("keeps looking for a person after %j", body => {
  expect(parseArrivalText(body)?.state).toBe("cannot_find");
});

test.each(["I'm with you", "I am with you!", "I'm with her", "I found you", "I see you"])(
  "keeps a direct meeting distinct from whole-group confirmation in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: false }),
);

test.each([
  "inside", "I'm inside my car", "if we are inside", "we are inside?", "I'm with a friend",
  "I'm with you on that", "I cannot see the menu", "cannot spot a table", "I can't spot my wallet",
  "if we're all here", "everyone is here?", "we're all here yesterday",
])("keeps unrelated, past and uncertain statements out of arrivals for %j", body => {
  expect(parseArrivalText(body)).toBeUndefined();
});
