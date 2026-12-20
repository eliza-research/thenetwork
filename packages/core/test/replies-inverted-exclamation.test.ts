import { describe, expect, test } from "vitest";
import { parseOptOut, parseReply } from "../src/replies.ts";

describe("parseReply Spanish opening exclamation mark", () => {
  test("\"¡\" forms read like their unmarked twins", () => {
    for (const text of ["¡Sí!", "¡Si!", "¡sí, gracias!", "gracias, ¡sí!", "¡Genial!", "¡Listo!", "¡Va!", "¡Dale!", "¡Claro!"]) {
      expect(parseReply(text).answer, text).toBe("yes");
    }
    for (const text of ["¡No!", "¡Para nada!", "¡No gracias!"]) {
      expect(parseReply(text).answer, text).toBe("no");
    }
  });

  test("questioned and hedged \"¡\" forms are unchanged", () => {
    expect(parseReply("¿Vamos?").answer).toBe("unsure");
    expect(parseReply("¿Sí?").answer).toBe("unsure");
    expect(parseReply("¡Vamos a ver!").answer).toBe("unsure");
    expect(parseReply("¡Tal vez!").answer).toBe("unsure");
    expect(parseReply("¡").answer).toBe("unsure");
    expect(parseReply("Sí!").answer).toBe("yes");
    expect(parseReply("No!").answer).toBe("no");
  });

  test("opt-out readings are unchanged", () => {
    expect(parseOptOut("¡Basta!").match).toBe("exact");
    expect(parseOptOut("¡No mas!").match).toBe("exact");
    expect(parseOptOut("¡Para!").match).toBe("exact");
    expect(parseOptOut("¡Sí!").match).toBe("none");
  });
});
