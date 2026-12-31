import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply bare refusals", () => {
  const refused = [
    "not in",
    "not coming",
    "not going",
    "not attending",
    "not joining",
    "not happening",
    "not this time",
    "not this time thanks",
    "forget it",
    "swamped",
    "swamped at work",
    "busy",
    "busy tonight",
    "busy friday",
    "busy all week",
    "fully booked this week",
    "no time this week",
    "estoy ocupado",
    "ocupado el viernes",
    "ocupada",
    "not in town",
  ];
  for (const text of refused) {
    test(`"${text}" reads as a refusal, like "i'm not in"`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }

  test("busy on one day but free on another offers the other day", () => {
    const r = parseReply("busy friday but saturday works");
    expect(r.answer).toBe("unsure");
    expect(r.counter).toBe(true);
  });

  test("guarded forms keep their readings", () => {
    expect(parseReply("not busy").answer).toBe("unsure");
    expect(parseReply("i'm not busy").answer).toBe("unsure");
    expect(parseReply("don't forget it, sounds fun").answer).toBe("yes");
    expect(parseReply("not going to lie, sounds fun").answer).toBe("yes");
    expect(parseReply("not going to miss it").answer).toBe("unsure");
    expect(parseReply("i booked it").answer).toBe("unsure");
  });

  test("refusals that already read as no stay no", () => {
    expect(parseReply("i'm not in").answer).toBe("no");
    expect(parseReply("not down").answer).toBe("no");
    expect(parseReply("not in the mood").answer).toBe("no");
    expect(parseReply("not in a million years").answer).toBe("no");
    expect(parseReply("not in town on friday").answer).toBe("no");
    expect(parseReply("i'm busy").answer).toBe("no");
    expect(parseReply("booked up").answer).toBe("no");
  });
});
