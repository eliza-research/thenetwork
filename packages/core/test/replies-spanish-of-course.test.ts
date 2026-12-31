import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply Spanish of-course idioms", () => {
  const yeses = [
    "desde luego",
    "obvio",
    "obviamente",
    "seguro",
    "seguro que voy",
    "obvio que voy",
    "como no",
    "como no!",
    "como no, claro",
    "claro, como no",
    "como no, gracias",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like "por supuesto"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }

  test("the no forms stay refusals", () => {
    expect(parseReply("desde luego que no").answer).toBe("no");
    expect(parseReply("obvio que no").answer).toBe("no");
    expect(parseReply("obviamente no").answer).toBe("no");
    expect(parseReply("obviamente no puedo").answer).toBe("no");
    expect(parseReply("seguro que no").answer).toBe("no");
    expect(parseReply("claro que no").answer).toBe("no");
    expect(parseReply("por supuesto que no").answer).toBe("no");
  });

  test("como as a conjunction is not an answer", () => {
    expect(parseReply("como no puedo").answer).toBe("no");
    expect(parseReply("como no quiero").answer).toBe("no");
    expect(parseReply("como no vas").answer).toBe("unsure");
  });

  test("existing Spanish readings stay put", () => {
    expect(parseReply("desde luego que si").answer).toBe("yes");
    expect(parseReply("por supuesto").answer).toBe("yes");
    expect(parseReply("claro").answer).toBe("yes");
    expect(parseReply("no estoy seguro").answer).toBe("unsure");
  });
});
