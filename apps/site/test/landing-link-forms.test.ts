import { expect, test } from "vitest";
import { parseLinks } from "../src/site.ts";

const valid = {
  prompt: "Read https://ntwrk.party/skill.md and follow it",
  skillUrl: "https://ntwrk.party/skill.md",
  joinMessage: "join ntwrk",
  textLine: "+15551234567",
  messagesHref: "sms:+15551234567?body=join%20ntwrk",
};

test("landing links read back only in the forms the prerender writes", () => {
  expect(parseLinks({ ...valid, skillUrl: "javascript:alert(1)" })).toBeUndefined();
  expect(parseLinks({ ...valid, skillUrl: "http://ntwrk.party/skill.md" })).toBeUndefined();
  expect(parseLinks({ ...valid, skillUrl: "https://user:pass@ntwrk.party/skill.md" })).toBeUndefined();
  expect(parseLinks({ ...valid, messagesHref: "javascript:alert(1)" })).toBeUndefined();
  expect(parseLinks({ ...valid, messagesHref: "sms:+15550000000?body=join%20ntwrk" })).toBeUndefined();
  expect(parseLinks({ ...valid, messagesHref: "sms:+15551234567?body=other" })).toBeUndefined();
});

test("the prerendered landing links still read back", () => {
  expect(parseLinks(valid)).toEqual(valid);
  expect(parseLinks({ ...valid, skillUrl: "https://staging.example.test/skill.md" })).toEqual({
    ...valid,
    skillUrl: "https://staging.example.test/skill.md",
  });
});
