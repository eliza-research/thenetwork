import { describe, expect, test } from "vitest";
import { explicitRepeatRequest, planAgainOf } from "../src/replies.ts";

describe("planAgainOf Spanish answers", () => {
  test("Spanish refusals read as no, like their English twins", () => {
    for (const reply of ["nunca mas", "nunca más", "para nada", "de ninguna manera", "de ninguna forma", "ni loco", "ni hablar", "ni de broma", "jamás", "nunca", "en absoluto", "qué va", "imposible", "paso", "gracias, nunca mas", "nunca mas, gracias", "si, nunca mas", "nunca mas otra vez", "jamás otra vez", "nunca otra vez", "jamás de nuevo", "nunca de nuevo", "no, jamás", "jamás en la vida", "nunca jamás", "¡jamás!", "¡en absoluto!"]) {
      expect(planAgainOf(reply), reply).toBe("no");
    }
  });

  test("Spanish yeses read as yes, like their English twins", () => {
    for (const reply of ["si", "sí", "si, otra vez", "sí, otra vez", "claro", "si claro", "claro que si", "por supuesto", "dale", "vale", "me apunto", "cuenta conmigo", "con gusto", "me encantaría", "otra vez", "de nuevo", "hagamoslo otra vez", "vamos otra vez", "claro, otra vez", "si, en absoluto", "claro, en absoluto", "sin problema, si, otra vez", "no te preocupes, otra vez", "no pasa nada, dale", "¡sí!", "¡si!", "¡claro!", "¡dale!", "¡vamos otra vez!", "¡sí, otra vez!"]) {
      expect(planAgainOf(reply), reply).toBe("yes");
    }
  });

  test("Spanish hedges, attendance facts and roster changes stay unclear", () => {
    for (const reply of ["tal vez", "quizas", "no se", "no sé", "no estoy seguro", "no sé si puedo", "si puedo", "nunca he ido", "el nunca va", "nunca mas mensajes", "nunca mas he ido", "no pude ir", "no fui", "nadie mas vino", "si, pero con otro grupo", "con otro grupo", "otra gente", "sin ellos", "gracias otra vez", "sin problema, fue divertido", "vamos a ver", "jamás he ido", "jamas he ido", "él jamás va", "el jamas va", "jamás ha ido", "ella jamás viene", "yo jamás he ido", "jamás fui", "nunca he ido otra vez", "jamás he ido otra vez", "¡jamás he ido!"]) {
      expect(planAgainOf(reply), reply).toBe("unclear");
    }
    expect(planAgainOf("quizas otra vez")).toBe("yes");
    expect(planAgainOf("never again")).toBe("no");
    expect(planAgainOf("yes")).toBe("yes");
  });

  test("Spanish explicit repeat requests read explicitly", () => {
    expect(explicitRepeatRequest("hagamoslo otra vez")).toBe(true);
    expect(explicitRepeatRequest("hagámoslo otra vez")).toBe(true);
    expect(explicitRepeatRequest("vamos a hacerlo otra vez")).toBe(true);
    expect(explicitRepeatRequest("quiero hacerlo otra vez")).toBe(true);
    expect(explicitRepeatRequest("sin problema, hagamoslo otra vez")).toBe(true);
    expect(explicitRepeatRequest("vamos a ver")).toBe(false);
  });
});
