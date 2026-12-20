import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("Spanish paso and no creo answer only as refusals", () => {
  test('"paso" refuses like "I pass" when it is the pass idiom', () => {
    for (const reply of ["paso", "Paso!", "paso esta vez", "yo paso", "gracias, paso", "paso, gracias", "paso de eso", "paso en serio"]) {
      expect(parseReply(reply).answer, reply).toBe("no");
    }
  });

  test('"paso" with a motion complement is "stop by", not a refusal', () => {
    for (const reply of ["paso por tu casa el jueves", "paso a recogerte el jueves", "me paso por ahi en un rato"]) {
      expect(parseReply(reply).answer, reply).toBe("unsure");
    }
    expect(parseReply("si, paso por tu casa el jueves").answer).toBe("yes");
  });

  test('"paso" as a noun or in "qué pasó" is not an answer', () => {
    for (const reply of ["¿qué pasó?", "el paso siguiente es el jueves", "paso a paso"]) {
      expect(parseReply(reply).answer, reply).toBe("unsure");
    }
  });

  test('"no creo" refuses bare and before a complement that negates coming', () => {
    for (const reply of ["no creo", "no creo que pueda", "no creo que vaya", "no creo que este el jueves", "no creo que quiera ir"]) {
      expect(parseReply(reply).answer, reply).toBe("no");
    }
  });

  test('"i\'ll pass by" stops by instead of refusing, like "paso por"', () => {
    for (const reply of ["i'll pass by your place thursday", "i pass by your place on my way home", "gonna pass through town thursday"]) {
      expect(parseReply(reply).answer, reply).toBe("unsure");
    }
    expect(parseReply("yes, i'll pass by your place thursday").answer).toBe("yes");
    for (const reply of ["i'll pass", "i pass", "hard pass", "i'll pass on this", "i must pass"]) {
      expect(parseReply(reply).answer, reply).toBe("no");
    }
  });

  test('"no creo que" before a reassurance is not "don\'t think so"', () => {
    for (const reply of ["no creo que falte", "no creo que haya problema"]) {
      expect(parseReply(reply).answer, reply).toBe("unsure");
    }
    expect(parseReply("si, no creo que falte").answer).toBe("yes");
  });
});
