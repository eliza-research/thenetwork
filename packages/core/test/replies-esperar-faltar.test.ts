import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply miss and esperar idioms", () => {
  const yeses = [
    "no puedo esperar",
    "no puedo esperar para verte",
    "sí, no puedo esperar",
    "no voy a faltar",
    "no me lo pierdo",
    "no me lo perdería",
    "no me lo voy a perder",
    "no quiero perdérmelo",
    "imposible que falte",
    "ni loco me lo pierdo",
    "i can't miss it",
    "won't miss it for the world",
    "i don't want to miss it",
    "not gonna miss it",
    "can't miss out on this",
    "i can't miss out",
    "no puedo esperar más",
    "no voy a faltar a la cita",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like "wouldn't miss it" / "can't wait"`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }

  test("harmless can't phrases are excitement, not refusals", () => {
    expect(parseReply("can't believe it!").answer).toBe("unsure");
    expect(parseReply("can't complain").answer).toBe("unsure");
    expect(parseReply("no puedo creerlo").answer).toBe("unsure");
    expect(parseReply("yes, can't believe it!").answer).toBe("yes");
  });

  test("the plain refusals underneath stay refusals", () => {
    expect(parseReply("no puedo").answer).toBe("no");
    expect(parseReply("no puedo ir").answer).toBe("no");
    expect(parseReply("no voy el jueves").answer).toBe("no");
    expect(parseReply("no quiero perder tiempo").answer).toBe("no");
    expect(parseReply("imposible que pueda").answer).toBe("no");
    expect(parseReply("i can't miss work").answer).toBe("no");
    expect(parseReply("i won't miss work").answer).toBe("no");
    expect(parseReply("no way i can miss work").answer).toBe("no");
    expect(parseReply("i can't miss out on work").answer).toBe("no");
    expect(parseReply("i won't miss out on overtime").answer).toBe("no");
    expect(parseReply("no voy a faltar al trabajo").answer).toBe("no");
    expect(parseReply("no puedo esperar más de diez minutos").answer).toBe("no");
    expect(parseReply("no puedo esperar más, me voy").answer).toBe("no");
    expect(parseReply("no puedo esperar a que llegues").answer).toBe("no");
    expect(parseReply("imposible que falte al trabajo").answer).toBe("no");
  });
});
