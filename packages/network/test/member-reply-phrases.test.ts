import { expect, test } from "vitest";
import { classifyYesNo, planAgainOf } from "@thenetwork/core";
import { consentOf, parseProbeReply } from "../src/classify.ts";
import { inviteVouchEvidence } from "../src/invitation.ts";

test.each([
  "yeah, i'm in lol", "I'm in lol!", "Yes, I'd be up for that.",
  "Yes, I’d be up for that. Perfect timing!", "Yes, I’d be up for that. Looking forward to it.",
  "Yes, I’d be up for that. Thank you!", "Yes, I’d be up for that. 🙌💯",
  "Yeah, I am up for it, thanks!", "yes, i'd be up for that lol",
  "I'm so in", "I'm all in", "I'm totally in", "I am fully in", "I'm in", "I'm down",
  "I'm up for it", "I am up for that", "I'm so up for this", "I’m up for it, thanks!",
  "Yes! I'm up for it", "Yes. I'm so in", "Yep, I'm up for it", "Sure! I'd be up for that. Thank you!",
  "Sounds great, I'm up for that", "Absolutely - I'm all in", "Yep! I'm in lol",
])("accepts a complete offer answer in %j", text => {
  expect(classifyYesNo(text)).toBe("yes");
  expect(consentOf(text).answer).toBe("yes");
  expect(parseProbeReply(text).answer).toBe("yes");
});

test.each([
  "I'll sit this one out", "I have to bow out", "I'm going to sit this out", "I'm not up for it", "I'm not in", "Count me out",
])("declines the offer in %j", text => {
  expect(classifyYesNo(text)).toBe("no");
  expect(consentOf(text).answer).toBe("no");
  expect(parseProbeReply(text).answer).toBe("no");
});

test.each([
  "Please don't sit this one out", "You should bow out", "Do I have to bow out?", "I have to bow out of work to come",
  "He told me I'll sit this one out", "I'm so into it", "I'm up for a promotion",
])("keeps unrelated statements and reported refusals open in %j", text => {
  expect(classifyYesNo(text)).toBe("unsure");
  expect(parseProbeReply(text).answer).toBe("unclear");
});

test.each([
  "Yes, I'd be up for that. But don't book yet.", "Yes, I'd be up for that. Never mind.",
  "Yes, I'd be up for that. Just kidding.", "Yes, I'd be up for that. Not the date.",
  "Yes, I'd be up for that. Actually, no.", "Yes, I'd be up for that. Only if my friend goes.",
  "Yes, I'd be up for that. But can we do Friday?", "She said yes, I'd be up for that.",
  "Yes, I'd be up for that if the time changes", "Yes, I'd be up for that job", "Yes, I'd be up for that?",
  "She said yeah, I'm in lol", "Yeah, I'm in lol?", "Yeah, I'm in town lol", "Yeah, I'm in lol if my friend goes",
  "I'm so in love with chess", "I'm totally in pain", "I'm all in for chess, not this",
  "I'm up for that, but not the date", "I'm up for this job interview", "She said I'm up for it", "I'm up for it?",
  "Yes! I'm up for it?", "Yes! I'm so in pain", "She said yes! I'm up for it", "He said sure, I'm up for it",
  "Yes! I'm up for that, but not the date", "Sure, I'm totally in town", "Maybe. I'm up for it", "I guess, I'm up for it",
])("does not accept a qualified phrase or leave it open to a model override in %j", text => {
  expect(classifyYesNo(text)).not.toBe("yes");
  expect(consentOf(text).answer).not.toBe("yes");
  const reply = parseProbeReply(text);
  expect(reply.answer).not.toBe("yes");
  expect(reply.why).not.toBe("none");
});

test.each([
  "I'm in pain", "I am in town", "I'm in love with chess", "I'm in for chess, not this",
  "I'm definitely in pain, another day instead", "I'm definitely in town",
])("does not accept a description with an open time slot in %j", text => {
  expect(classifyYesNo(text)).not.toBe("yes");
  expect(parseProbeReply(text, [{ key: "tue", label: "Tuesday", start: 0, end: 1 }]).answer).not.toBe("yes");
  expect(planAgainOf(text)).not.toBe("yes");
});

test.each(["I'm in for Tuesday", "I'm in at 6pm", "Yes, I'm in!"])(
  "retains a direct acceptance in %j", text => expect(classifyYesNo(text)).toBe("yes"),
);

test.each([
  ["I'll skip the next one", "no"], ["Skip me next time", "no"], ["I'll pass", "no"],
  ["I'm up for another", "yes"], ["Let's do another round", "yes"], ["Count me in", "yes"],
  ["Don't skip me next time", "unclear"], ["I'm up for another with a different group", "unclear"],
  ["I don't think I'm up for another", "no"], ["I'm up for another one? No", "no"],
  ["Let's do another one, but not again with this group", "no"], ["I'm up for another, absolutely not with them", "no"],
  ["Let's do another round of drinks, not another meetup", "unclear"],
])("reads the repeat answer in %j as %s", (text, answer) => expect(planAgainOf(text)).toBe(answer));

test.each([
  ["Known her 5 years, she's like family", 60], ["Known him 3 years, we're ride or die", 36],
  ["Known her 4 years, thick as thieves", 48], ["Known him 2 years, joined at the hip", 24],
  ["Known her 6 years, she's like a sister to me", 72], ["Known her 5 years, I know her inside out", 60],
  ["Known him 3 years, we know each other inside and out", 36], ["Known her 4 years, I know her like the back of my hand", 48],
] as const)("recognizes a direct vouch in %j", (text, durationMonths) => {
  expect(inviteVouchEvidence(text)).toEqual({ durationMonths, depth: "well" });
});

test.each([
  ["Known her 5 years, not like family", 60], ["Known him 3 years, hardly ride or die", 36],
  ["Known her 5 years, I don't know her inside out", 60],
] as const)("distinguishes a negated claim in %j", (text, durationMonths) => {
  expect(inviteVouchEvidence(text)).toEqual({ durationMonths, depth: "somewhat" });
});

test.each([
  "Known her 5 years, I wouldn't say we're like family", "Known her 5 years, can't say I know her inside out",
  "Known her 5 years, she's family", "Known her 5 years, I know the city inside out", "I know her inside out",
])("requires the inviter's own direct claim and duration in %j", text => expect(inviteVouchEvidence(text)).toBeUndefined());
