import { describe, expect, test } from "vitest";
import { isCompleteParticipationRefusal, parseYesNo } from "../src/classify.ts";

describe("consent greeting-prefixed answers", () => {
  const completeRefusals = [
    "hola, no",
    "hola no",
    "hey, no",
    "hi no",
    "buenas, no",
    "buenas tardes, no",
    "buenas noches, no",
    "hello, nope",
    "que tal, no",
  ];
  for (const text of completeRefusals) {
    test(`"${text}" is a complete refusal like "sorry, no"`, () => {
      expect(isCompleteParticipationRefusal(text)).toBe(true);
      expect(parseYesNo(text)).toBe("no");
    });
  }

  test("a greeting alone, a name, or a hedge after a greeting is not a complete refusal", () => {
    expect(isCompleteParticipationRefusal("hola")).toBe(false);
    expect(isCompleteParticipationRefusal("hola, sarah")).toBe(false);
    expect(isCompleteParticipationRefusal("hey, yes")).toBe(false);
    expect(isCompleteParticipationRefusal("hola, no se")).toBe(false);
    expect(isCompleteParticipationRefusal("hi, not sure")).toBe(false);
    expect(isCompleteParticipationRefusal("hola, no heavy networking")).toBe(false);
  });

  test("a greeting before great/perfect still answers yes", () => {
    expect(parseYesNo("hey perfect")).toBe("yes");
    expect(parseYesNo("hi great")).toBe("yes");
    expect(parseYesNo("hello perfect")).toBe("yes");
    expect(parseYesNo("hey, perfect")).toBe("yes");
    expect(parseYesNo("hola, si")).toBe("yes");
  });

  test("great/perfect describing the moment stays unclear", () => {
    expect(parseYesNo("this is great timing")).toBe("unclear");
    expect(parseYesNo("the timing is great")).toBe("unclear");
  });

  test("a greeting plus an adjective plus a noun compliments, it does not answer", () => {
    expect(parseYesNo("hey great photos")).toBe("unclear");
    expect(parseYesNo("hello perfect weather")).toBe("unclear");
    expect(parseYesNo("hey perfect!")).toBe("yes");
    expect(parseYesNo("hey perfect, see you then")).toBe("yes");
  });
});
