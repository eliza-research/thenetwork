import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply tentative yes hedges", () => {
  const hedged = [
    "tentatively yes",
    "yes, tentatively",
    "provisionally yes",
    "yes pending confirmation",
    "soft yes",
  ];
  for (const text of hedged) {
    test(`"${text}" is unsure leaning yes, not a firm yes`, () => {
      const r = parseReply(text);
      expect(r.answer).toBe("unsure");
      expect(r.leaning).toBe("yes");
    });
  }

  const scopedHedged = [
    "tentatively, yes",
    "yes. tentatively.",
    "pending confirmation, yes",
    "I'm tentatively in",
    "tentative yes",
    "Yes, Tuesday works tentatively",
    "soft  yes for Tuesday",
    "soft\tyes",
    "yes for Tuesday pending confirmation",
    "yes for Tuesday pending\nconfirmation",
    "yes pending  confirmation",
    "yes for Tuesday, tentatively",
    "yes please, tentatively",
    "sure thing, tentatively",
    "yes — tentatively",
    "tentatively — yes",
    "tentative-yes",
    "provisional-yes",
    "soft-yes",
  ];
  for (const text of scopedHedged) {
    test(`"${text}" is unsure, the qualifier scopes to the answer`, () => {
      expect(parseReply(text).answer).toBe("unsure");
    });
  }

  const firmWithBackup = [
    "Yes, I'm in. I tentatively held a backup.",
    "Yes, Tuesday works. I provisionally held Wednesday as a backup.",
    "Yes, I tentatively held a backup.",
    "Yes, tentatively held a backup.",
    "Yes, I'm in. I held a backup pending confirmation.",
    "Yes, I'm in. I held a tentative backup.",
    "Yes, I'm in. The backup works tentatively.",
    "Yes, I'm in. I held a backup pending\nconfirmation.",
    "Yes, I'm in. I tentatively held a backup for Tuesday.",
  ];
  for (const text of firmWithBackup) {
    test(`"${text}" stays a firm yes, the qualifier scopes to the backup`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }

  // Decision: a bare standalone "Tentative." after a yes hedges that yes. It
  // names no other referent, so the answer is the only thing it can qualify,
  // and an ambiguous qualifier must not read as firm consent. A tentative
  // statement that names its own referent (the backup) stays firm.
  test("bare standalone tentative hedges, named-referent tentative does not", () => {
    const bare = parseReply("Yes. Tentative.");
    expect(bare.answer).toBe("unsure");
    expect(bare.leaning).toBe("yes");
    expect(parseReply("Yes. The backup is tentative.").answer).toBe("yes");
    expect(parseReply("Yes. Tentative backup held.").answer).toBe("yes");
  });

  test("controls stay firm / hedged as before", () => {
    expect(parseReply("yes").answer).toBe("yes");
    const probably = parseReply("probably yes");
    expect(probably.answer).toBe("unsure");
    expect(probably.leaning).toBe("yes");
  });
});
