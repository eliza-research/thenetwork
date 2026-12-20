import { expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

// Spanish counterpart feedback reads through one table in classify.ts,
// rewritten to the canonical English shape the feedback readers already read.
test("Spanish positive feedback reads as positive", () => {
  for (const reply of [
    "fue genial",
    "fue maravilloso",
    "fue increíble",
    "fue muy bueno",
    "estuvo genial",
    "fue perfecto",
    "me encantó hablar con ella",
    "ella me gustó mucho",
    "me gustó ella",
    "me cayó muy bien",
    "me cae genial",
    "es buena onda",
    "ella es genial",
    "él es muy agradable",
    "muy fácil hablar con él",
    "fácil hablar con ella",
    "me divertí mucho",
    "fue muy divertido",
    "nos reímos mucho",
    "hubo química",
    "tuvimos química",
    "hicimos clic",
    "conectamos muy bien",
    "la conversación fluyó",
    "buena vibra",
    "todo salió muy bien",
    "disfruté mucho",
    "la pasé genial",
    "la pasamos muy bien",
    "la conversación fue genial",
    "él es encantador",
    "ella es adorable",
    "es súper tranquilo",
    "me encantó conocerla",
    "es buena gente",
    "súper genial",
    "muy divertido hablar con ella",
    "me gustó hablar con él",
    "me encantó conversar con ella",
    "lo pasé muy bien",
    "hubo conexión",
    "química entre nosotros",
    "me reí mucho",
    "me gustó mucho conversar con él",
    "me encantó",
    "me gustó",
    "me gustó mucho",
    "me encantó mucho.",
    "me gustó él",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("positive");
  }
});

test("Spanish negative feedback reads as negative", () => {
  for (const reply of [
    "no fue bueno",
    "no estuvo bien",
    "no fue genial",
    "no fue nada bueno",
    "no hubo química",
    "sin química ninguna",
    "cero química",
    "no conectamos",
    "no hicimos clic",
    "no hubo conexión",
    "no tenemos nada en común",
    "nada en común",
    "poco en común",
    "no es mi tipo",
    "no es para mí",
    "no me gustó ella",
    "me cayó mal",
    "fue incómodo",
    "me sentí incómoda",
    "él fue grosero",
    "ella fue grosera conmigo",
    "fue horrible",
    "fue terrible",
    "fue aburrido",
    "él es aburrido",
    "la conversación fue aburrida",
    "fue tedioso",
    "fue medio raro",
    "vibra rara",
    "no me divertí",
    "no disfruté",
    "no me gustó la conversación",
    "él es raro",
    "me pareció rara",
    "fue más o menos",
    "estuvo más o menos",
    "fue mediocre",
    "no sentí química",
    "ambiente incómodo",
    "no la pasé bien",
    "fue pésimo",
    "ella es aburrida",
    "es maleducado",
    "fue desagradable",
    "no me cayó bien",
    "la pasé mal",
    "no hubo quimica, no quiero otra vez",
    "no me gustó",
    "no me encantó",
    "no me gustó nada.",
    "no me gustó él",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("negative");
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
});

test("Spanish meet-again feedback reads as again", () => {
  for (const reply of [
    "quiero verla otra vez",
    "quiero verlo de nuevo",
    "me gustaría volver a verla",
    "quiero salir con él otra vez",
    "vamos a vernos otra vez",
    "quiero repetir",
    "me encantaría repetir el encuentro",
    "quiero otro encuentro",
    "quiero otra cita",
    "sí, otra vez",
    "sí, de nuevo",
    "hicimos clic",
    "quiero ver a María otra vez",
    "fue genial, quiero otra vez",
    "gracias otra vez, sí quiero",
    "quiero encontrarme con él de nuevo",
    "me gustaría verlo otra vez",
    "me gustaría repetir",
    "me encantaría repetir",
    "quisiera repetir",
    "sí, gracias otra vez",
    "quiero volver a salir con ella",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(true);
  }
});

test("Spanish meet-again declines do not read as again", () => {
  for (const reply of [
    "no quiero verlo otra vez",
    "no quiero verla de nuevo",
    "no quiero salir otra vez",
    "no tengo interés en verlo de nuevo",
    "sin interés en verla otra vez",
    "prefiero no verlo otra vez",
    "no pienso verla de nuevo",
    "nunca más quiero verlo",
    "no quiero repetir",
    "no quiero otro encuentro",
    "no quiero otra cita",
    "no quiero encontrarme de nuevo",
    "no quiero ver a María otra vez",
    "no quiero ver a Juan de nuevo",
    "no quiero volver a verla",
    "no quiero otra vez",
    "no quiero salir con él otra vez",
    "no quiero ver a nadie otra vez",
    "No me gustaría repetir.",
    "no me gustaria repetir",
    "no me encantaría repetir",
    "no quisiera repetir",
    "no me gustaría repetir el encuentro",
    "No me gustaría verla otra vez.",
    "no me gustaría verlo de nuevo",
    "no me encantaría volver a verla",
    "no me gustaría otro encuentro",
    "no me gustaría otra cita",
    "no me gustaría otra vez",
    "no me gustaría salir con él otra vez",
    "no me gustaría ver a nadie otra vez",
    "preferiría no verlo otra vez",
    "nunca más me gustaría verlo",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
  expect(againDeclineForCounterpart("no quiero ver a María otra vez", ["María"])).toBe(true);
  expect(againDeclineForCounterpart("no quiero ver a Juan de nuevo", ["Juan"])).toBe(true);
  expect(againDeclineForCounterpart("no quiero ver a María otra vez", ["Juan"])).toBe(false);
  expect(againDeclineForCounterpart("quiero ver a María otra vez", ["María"])).toBe(false);
  expect(againDeclineForCounterpart("No me gustaría repetir.", ["Ana"])).toBe(true);
  expect(againDeclineForCounterpart("No me gustaría ver a Ana otra vez", ["Ana"])).toBe(true);
  expect(againDeclineForCounterpart("No me gustaría ver a Ana otra vez", ["Juan"])).toBe(false);
  expect(againDeclineForCounterpart("me gustaría ver a Ana otra vez", ["Ana"])).toBe(false);
});

test("Spanish gratitude, negations, food and venue praise stay unread as counterpart feedback", () => {
  for (const reply of [
    "gracias otra vez",
    "muchas gracias de nuevo",
    "no fue incómodo",
    "no fue aburrido",
    "él no fue grosero",
    "no fue malo",
    "no me pareció raro",
    "no me cayó mal",
    "me gustó la comida",
    "me encantó el lugar",
    "la comida estaba buenísima",
    "el lugar era genial",
    "no me gustó la comida",
    "el lugar era horrible",
    "el asiento era incómodo",
    "llegó temprano",
    "vive cerca",
    "hablamos de trabajo",
    "nos encontramos a las siete",
    "trabaja en diseño",
    "quiero volver allí otra vez",
    "no sé si quiero otra vez",
    "fue bueno saberlo",
    "es alto",
    "es puntual",
    "llegó en autobús",
    "el encuentro fue a las seis",
    "estoy aburrido",
    "nos sentimos seguros",
    "me escondí del sol",
    "si puedo, te aviso",
    "me gustó el café",
    "quiero volver a ese bar otra vez",
    "fue genial el lugar",
    "no me gustó el café",
    "me encantaría volver a ese bar otra vez",
    "no sé si me gustaría repetir",
    "no me gustó el tiempo",
    "me gustó el tiempo",
  ]) {
    const v = feedbackOf(reply);
    expect(v.sentiment, reply).toBe("neutral");
    expect(v.again, reply).toBe(false);
  }
});

test("English counterpart feedback is unchanged", () => {
  expect(feedbackOf("it was great").sentiment).toBe("positive");
  expect(feedbackOf("we clicked").again).toBe(true);
  expect(feedbackOf("thanks again").again).toBe(false);
  expect(feedbackOf("thanks again, yes").again).toBe(true);
  expect(feedbackOf("it was not great").sentiment).toBe("negative");
  expect(feedbackOf("it was not awkward").sentiment).toBe("neutral");
  expect(feedbackOf("no chemistry").sentiment).toBe("negative");
  expect(feedbackOf("don't want to meet them again").again).toBe(false);
});
