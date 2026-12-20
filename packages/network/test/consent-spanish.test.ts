import { expect, test } from "vitest";
import { bareYesNoAnswer, consentOf, isCompleteParticipationRefusal } from "../src/classify.ts";

// Spanish consent answers read through one table in classify.ts, rewritten
// to the canonical English shape the consent readers already read.
test("Spanish yes answers read as yes", () => {
  for (const reply of [
    "sí",
    "sí, claro",
    "claro que sí",
    "por supuesto",
    "por supuesto que sí",
    "desde luego",
    "obvio",
    "acepto",
    "yo acepto",
    "me apunto",
    "cuenta conmigo",
    "cuenten conmigo",
    "estoy dentro",
    "yo voy",
    "voy",
    "sí, voy",
    "quiero ir",
    "sí quiero",
    "me encantaría",
    "me encantaría ir",
    "con gusto",
    "encantado",
    "encantada",
    "de acuerdo",
    "estoy de acuerdo",
    "me parece bien",
    "me parece perfecto",
    "suena bien",
    "suena perfecto",
    "perfecto",
    "genial",
    "excelente",
    "dale",
    "vale",
    "órale",
    "va",
    "sale",
    "listo",
    "hecho",
    "trato hecho",
    "confirmo",
    "confirmado",
    "sí, confirmo",
    "puedes contar conmigo",
    "sin duda",
    "seguro",
    "seguro que sí",
    "sí, por favor",
    "sí, gracias",
    "gracias, sí",
    "claro, me apunto",
    "vamos",
    "vamos a hacerlo",
    "hagámoslo",
    "me sumo",
    "yo me sumo",
    "apúntame",
    "anótame",
    "puedo ir",
    "sí puedo",
    "claro que puedo",
    "ahí estaré",
    "nos vemos ahí",
    "sí, nos vemos",
    "me va bien",
    "me queda bien",
    "ese día puedo",
    "con todo gusto",
    "sí, pero no puedo el jueves",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("yes");
  }
});

test("Spanish refusal answers read as no", () => {
  for (const reply of [
    "no",
    "no, gracias",
    "gracias, pero no",
    "no quiero",
    "no puedo",
    "no voy",
    "no me interesa",
    "no estoy interesado",
    "no estoy interesada",
    "para nada",
    "de ninguna manera",
    "ni loco",
    "ni loca",
    "ni hablar",
    "mejor no",
    "prefiero que no",
    "prefiero no ir",
    "esta vez no",
    "ahora no",
    "hoy no puedo",
    "no creo",
    "imposible",
    "no me va bien",
    "no me queda bien",
    "no puedo ir",
    "no voy a poder",
    "no podré",
    "estoy ocupado",
    "estoy ocupada",
    "muy ocupado",
    "no tengo tiempo",
    "sin tiempo",
    "paso",
    "mejor paso",
    "yo paso",
    "estoy fuera",
    "cuenta sin mí",
    "no es para mí",
    "no me apetece",
    "no tengo ganas",
    "claro que no",
    "por supuesto que no",
    "absolutamente no",
    "definitivamente no",
    "lamentablemente no",
    "desafortunadamente no",
    "no, lo siento",
    "lo siento, no puedo",
    "gracias pero paso",
    "dispénsame",
    "no gracias, paso",
    "ni de broma",
    "jamás",
    "en absoluto",
    "no cuenten conmigo",
    "creo que no",
    "no me conviene",
    "no va a ser posible",
    "no será posible",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("no");
  }
});

test("Spanish hedge answers read as unclear", () => {
  for (const reply of [
    "tal vez",
    "quizás",
    "quizá",
    "a lo mejor",
    "no sé",
    "no lo sé",
    "no estoy seguro",
    "no estoy segura",
    "puede ser",
    "depende",
    "déjame ver",
    "déjame pensar",
    "lo pienso",
    "tengo que pensarlo",
    "ya veremos",
    "probablemente",
    "quién es",
    "quién va",
    "quién más va",
    "necesito revisar mi agenda",
    "déjame revisar",
    "te confirmo después",
    "después te confirmo",
    "cuéntame más",
    "de qué se trata",
    "dónde sería",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("unclear");
  }
});

test("Spanish conditional answers read as unclear", () => {
  for (const reply of [
    "sí, pero solo con otra persona",
    "solo si va mi amiga",
    "solo con mi amiga",
    "siempre que sea en grupo",
    "siempre y cuando sea en grupo",
    "con tal de que sea temprano",
    "sí, pero sin él",
    "no sola con él",
    "solo si es en un lugar público",
    "si puedo, sí",
    "si me da tiempo, sí",
    "sí, si es el sábado",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("unclear");
  }
});

test("Spanish counter answers read as counter", () => {
  for (const reply of [
    "otro día",
    "otra fecha",
    "otra hora",
    "otro momento",
    "la próxima semana",
    "la semana que viene",
    "más adelante",
    "¿podemos cambiar la fecha?",
    "¿qué tal otro día?",
    "¿y la próxima semana?",
    "mejor otro día",
    "mejor en otra ocasión",
    "prefiero otro día",
    "podemos reprogramar",
    "hay que reprogramarlo",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("counter");
  }
});

test("Spanish benign controls are not consent to the offer", () => {
  for (const reply of [
    "él dijo que sí",
    "ella dijo que no",
    "ella no quiere ir",
    "él quiere ir",
    "ella va a ir",
    "¿quieres ir?",
    "¿vas a ir?",
    "¿te apuntas?",
    "no quiero café",
    "no quiero comida, gracias",
    "vamos a ver",
    "sin problema",
    "no hay problema",
    "claro que él viene",
    "el sí de la reunión es mañana",
    "mi número es sí o no",
    "no puedo el jueves",
    "no puedo el viernes",
    "no... bueno, sí",
    "la casa es perfecta",
    "el lugar es genial",
    "quiero café",
    "gracias por la invitación",
    "me encantaría saber más",
    "estoy ocupado el jueves pero libre el viernes",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("unclear");
  }
});

test("Spanish bare yes/no answers", () => {
  for (const [reply, want] of [
    ["sí", "yes"],
    ["sí, claro", "yes"],
    ["claro que sí", "yes"],
    ["por supuesto", "yes"],
    ["acepto", "yes"],
    ["me apunto", "yes"],
    ["cuenta conmigo", "yes"],
    ["de acuerdo", "yes"],
    ["perfecto", "yes"],
    ["dale", "yes"],
    ["no", "no"],
    ["no, gracias", "no"],
    ["no quiero", "no"],
    ["prefiero que no", "no"],
    ["para nada", "no"],
    ["ni hablar", "no"],
    ["paso", "no"],
    ["no me interesa", "no"],
  ] as const) {
    expect(bareYesNoAnswer(reply), reply).toBe(want);
  }
});

test("Spanish complete refusals", () => {
  for (const reply of ["no", "no quiero", "no, gracias", "prefiero que no"]) {
    expect(isCompleteParticipationRefusal(reply), reply).toBe(true);
  }
  for (const reply of ["sí", "tal vez"]) {
    expect(isCompleteParticipationRefusal(reply), reply).toBe(false);
  }
});

test("English consent controls still read the same", () => {
  for (const [reply, want] of [
    ["yes", "yes"],
    ["sure", "yes"],
    ["count me in", "yes"],
    ["sounds good", "yes"],
    ["of course", "yes"],
    ["no", "no"],
    ["no thanks", "no"],
    ["can't make it", "no"],
    ["not interested", "no"],
    ["I'll pass", "no"],
    ["maybe", "unclear"],
    ["not sure", "unclear"],
    ["another day", "counter"],
    ["next week", "counter"],
  ] as const) {
    expect(consentOf(reply).answer, reply).toBe(want);
  }
});
