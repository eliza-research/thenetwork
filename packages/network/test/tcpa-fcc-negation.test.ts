import { describe, expect, test } from "vitest";
import { detectFccRevocation } from "../src/transport/tcpa-consent.ts";

describe("detectFccRevocation negated revocation phrases", () => {
  test("a negated revocation phrase does not revoke consent", () => {
    for (const text of [
      "don't stop texting me",
      "do not stop texting me",
      "never stop texting me",
      "I don't want you to stop contacting me",
      "please don't take me off this list",
      "do not remove me from this list",
      "never opt me out",
      "don't lose my number",
      "don't leave me alone",
      "don't revoke my consent",
      "don’t stop texting me",
      "won't stop texting me",
      "can't stop texting me",
      "cannot stop texting me",
      "can not stop texting me",
      "won't opt me out",
      "won’t stop texting me",
    ]) {
      expect(detectFccRevocation(text).revoked, text).toBe(false);
    }
  });

  test("unnegated revocations still revoke, including beside a negated phrase", () => {
    for (const text of [
      "stop texting me",
      "leave me alone",
      "don't text me",
      "never contact me again",
      "take me off this list",
      "don't stop texting me, but stop contacting me about ads",
      "stop texting me, don't stop the reminders though",
    ]) {
      expect(detectFccRevocation(text).revoked, text).toBe(true);
    }
    expect(detectFccRevocation("don't text me after 10 pm").revoked).toBe(false);
  });
});
