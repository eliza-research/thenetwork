import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("Spanish agreement words hecho, trato and va", () => {
  test('"hecho" and "trato" read as yeses like "deal"', () => {
    for (const reply of ["hecho", "Hecho!", "si, hecho", "hecho, gracias", "trato hecho", "trato", "Trato!", "gracias, trato", "dicho y hecho"]) {
      expect(parseReply(reply).answer, reply).toBe("yes");
    }
  });

  test('"va" reads as a yes like "okay" when it answers', () => {
    for (const reply of ["va", "Va!", "si, va", "va, gracias", "va pues", "gracias, va", "pero va", "va, perfecto"]) {
      expect(parseReply(reply).answer, reply).toBe("yes");
    }
  });

  test("participles, verb uses and noun uses stay unsure", () => {
    for (const reply of ["lo he hecho", "está hecho", "bien hecho", "trato de ir", "buen trato", "Rechazo el trato.", "Necesito más detalles del trato.", "el trato", "el va", "va a ver", "ahi va", "se va", "va el viernes", "está bueno"]) {
      expect(parseReply(reply).answer, reply).toBe("unsure");
    }
    // "qué va" is a refusal once the Spanish bare-refusal rules land; it must never read as a va yes.
    expect(parseReply("que va").answer).not.toBe("yes");
  });

  test("hedges and refusals around bueno keep their reading", () => {
    expect(parseReply("bueno").answer).toBe("yes");
    expect(parseReply("bueno, no sé").answer).toBe("unsure");
    expect(parseReply("bueno, no puedo").answer).toBe("no");
  });
});
