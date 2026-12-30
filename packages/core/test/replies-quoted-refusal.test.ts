import { describe, expect, test } from "vitest";
import { parseReply, readParticipationWithdrawal } from "../src/replies.ts";

describe("parseReply quoted refusal vs member's own answer", () => {
  test("someone else's quoted refusal does not override the member's yes", () => {
    expect(parseReply('She said "no thanks", but yes').answer).toBe("yes");
    expect(parseReply("He said 'not interested', but I'm in").answer).toBe("yes");
    expect(parseReply('She said "hard pass", but count me in').answer).toBe("yes");
  });

  test("already-handled quoted refusals stay ignored", () => {
    expect(parseReply('She said "afraid not", but yes').answer).toBe("yes");
    expect(parseReply('She said "go ahead without me", but yes').answer).toBe("yes");
  });

  test("a negated affirmative is not the member's own yes", () => {
    expect(parseReply('She said "no thanks", but not sure').answer).not.toBe("yes");
    expect(readParticipationWithdrawal('She said "no thanks", but not sure').reading).toBe("NoWithdrawalWords");
    expect(parseReply('She said "no thanks", but not sounds good').answer).not.toBe("yes");
    expect(parseReply('She said "no thanks", but not really sure').answer).not.toBe("yes");
    expect(parseReply('She said "no thanks", but sure').answer).toBe("yes");
    expect(parseReply('She said "no thanks", but sounds good').answer).toBe("yes");
  });

  test("member's own refusal still reads no", () => {
    expect(parseReply('She said "no thanks", but no').answer).toBe("no");
    expect(parseReply('"no thanks"').answer).toBe("no");
    expect(parseReply("no thanks").answer).toBe("no");
  });
});
