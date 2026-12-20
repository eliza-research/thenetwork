import { describe, expect, it } from "vitest";
import { consentOf } from "../src/classify.ts";

describe("Spanish agreement words hecho, trato, va and bueno", () => {
  it.each(["hecho", "Hecho!", "trato hecho", "trato", "gracias, trato", "va", "Va!", "va, gracias", "va pues", "gracias, va", "bueno", "Bueno!", "bueno, gracias", "muy bueno", "bueno pues", "bueno el viernes"])(
    "accepts the complete reply %j",
    body => expect(consentOf(body).answer).toBe("yes"),
  );

  it.each(["lo he hecho", "está hecho", "bien hecho", "trato de ir", "buen trato", "Rechazo el trato.", "Necesito más detalles del trato.", "el trato", "el va", "va a ver", "ahi va", "se va", "va el viernes", "está bueno", "bueno, no sé"])(
    "does not infer consent from %j",
    body => expect(consentOf(body).answer).toBe("unclear"),
  );

  it("a refusal after bueno still refuses", () => {
    expect(consentOf("bueno, no puedo").answer).toBe("no");
  });
});
