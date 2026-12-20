import { expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

// Spanish venue feedback reads through one table in classify.ts, rewritten
// to the canonical English shape the venue readers already read.
test("Spanish venue-closed reports read as closed", () => {
  for (const reply of [
    "el lugar estaba cerrado",
    "el bar estaba cerrado cuando llegamos",
    "estaba cerrado",
    "estaba todo cerrado",
    "el restaurante cerró definitivamente",
    "cerró sus puertas",
    "cerró para siempre",
    "el lugar cerró para siempre",
    "estaba cerrado por reformas",
    "cerrado por un evento privado",
    "el café estaba cerrado hoy",
    "el bar quebró",
    "las luces estaban apagadas",
    "estaba cerrado con llave",
    "el lugar estaba tapiado",
    "cerrado permanentemente",
    "la cafetería estaba cerrada",
    "el lugar ya no funciona",
    "llegamos y estaba cerrado",
    "el parque estaba cerrado",
    "estaba clausurado",
    "el restaurante dejó de funcionar",
  ]) {
    expect(venueFeedbackOf(reply).venueClosed, reply).toBe(true);
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("disliked");
  }
});

test("Spanish venue issues read as their issue", () => {
  for (const [reply, issue] of [
    ["estaba muy ruidoso","too_loud"],
    ["demasiado ruido ahí dentro","too_loud"],
    ["no se podía oír nada","too_loud"],
    ["no podía escuchar a nadie","too_loud"],
    ["la música estaba muy alta","too_loud"],
    ["era ensordecedor","too_loud"],
    ["ruidosísimo","too_loud"],
    ["mucho ruido","too_loud"],
    ["estaba lleno","too_crowded"],
    ["muy abarrotado ahí dentro","too_crowded"],
    ["sin espacio para andar","too_crowded"],
    ["había una cola enorme","too_crowded"],
    ["mucha cola para entrar","too_crowded"],
    ["una hora de espera","too_crowded"],
    ["hombro con hombro ahí dentro","too_crowded"],
    ["estaba muy apretado","too_crowded"],
    ["llenísimo","too_crowded"],
    ["no cabía un alfiler","too_crowded"],
    ["estaba muy caro","too_expensive"],
    ["demasiado caro para lo que era","too_expensive"],
    ["precios abusivos","too_expensive"],
    ["fue un robo","too_expensive"],
    ["costó una fortuna","too_expensive"],
    ["precio absurdo","too_expensive"],
    ["carísimo","too_expensive"],
    ["precios inflados","too_expensive"],
    ["sin sitio para sentarse","bad_seating"],
    ["no había dónde sentarse","bad_seating"],
    ["sin sillas","bad_seating"],
    ["sin mesas libres","bad_seating"],
    ["solo había sitio de pie","bad_seating"],
    ["sillas incómodas","bad_seating"],
    ["no conseguimos mesa","bad_seating"],
    ["asientos malos","bad_seating"],
    ["ambiente raro ahí dentro","wrong_vibe"],
    ["ambiente extraño","wrong_vibe"],
    ["lugar medio sospechoso","wrong_vibe"],
    ["estaba muerto ahí dentro","wrong_vibe"],
    ["vibra extraña","wrong_vibe"],
    ["ambiente incómodo","wrong_vibe"],
  ] as const) {
    expect(venueFeedbackOf(reply).venueIssues, reply).toContain(issue);
  }
});

test("Spanish venue rejection and no-return read as not interested", () => {
  for (const reply of [
    "no quiero volver allí",
    "no vuelvo allí",
    "nunca más vuelvo a ese lugar",
    "no voy a volver a ese lugar",
    "no me interesa ese lugar",
    "no me gustó ese lugar",
    "prefiero ir a otro lugar",
    "otro lugar la próxima vez",
    "mejor otro lugar la próxima vez",
    "descarto ese lugar",
    "no pienso volver allí",
    "sin interés en ese bar",
    "paso de ese bar",
    "no tengo interés en ese restaurante",
  ]) {
    expect(venueFeedbackOf(reply).notInterested, reply).toBe(true);
  }
  expect(venueFeedbackOf("no me interesa el Café Luna", "Café Luna").notInterested).toBe(true);
  expect(venueFeedbackOf("no me interesa la Cafeteria Aurora", "Cafeteria Aurora").notInterested).toBe(true);
  expect(venueFeedbackOf("no me interesa la Cafeteria Aurora", "Bar Luna").notInterested).toBe(false);
  expect(venueFeedbackOf("no tengo interés en el Café Luna", "Café Luna").notInterested).toBe(true);
});

test("Spanish liked and disliked venues read as their sentiment", () => {
  for (const reply of [
    "me encantó el lugar",
    "me encantó el restaurante",
    "me gustó mucho el lugar",
    "me gustó el bar",
    "el lugar estaba genial",
    "el restaurante era maravilloso",
    "qué lugar tan acogedor",
    "lugar bonito",
    "el café estaba genial",
    "qué lugar tan increíble",
    "me encantó la cafetería",
    "el parque estaba precioso",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("liked");
  }
  for (const reply of [
    "odié el lugar",
    "el lugar estaba horrible",
    "qué lugar tan horrible",
    "lugar sucio",
    "el bar estaba terrible",
    "no me gustó el lugar",
    "el restaurante estaba horrible",
    "lugar malísimo",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("disliked");
  }
  for (const reply of [
    "fuimos al restaurante",
    "el lugar queda cerca de la estación",
    "nos encontramos en el parque",
    "el bar abre a las siete",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("neutral");
  }
});

test("Spanish schedules, negations and food praise stay unread as venue feedback", () => {
  for (const reply of [
    "el lugar cierra los lunes",
    "cerrado los martes, pero genial los demás días",
    "no estaba cerrado, estaba abierto",
    "no estaba lleno ni ruidoso",
    "no era muy caro",
    "había sitio para sentarse",
    "había sillas cómodas",
    "la comida estaba buenísima",
    "le gustó la comida",
    "quiero volver allí algún día",
    "el lugar abre temprano",
    "no había cola",
    "sin cola para entrar",
    "no me encantó el lugar, pero estuvo bien",
    "¿el lugar no estaba cerrado?",
    "no era un lugar malo",
    "me gustó la comida",
    "el precio estaba bien",
    "estaba tranquilo ahí dentro",
    "había mucho espacio",
    "no estaba todo cerrado, pudimos entrar",
    "había mucho sitio para sentarse",
    "cierra los fines de semana",
    "no cerro, sigue abierto",
  ]) {
    const v = venueFeedbackOf(reply);
    expect(v.venueClosed, reply).toBe(false);
    expect(v.venueIssues, reply).toEqual([]);
    expect(v.notInterested, reply).toBe(false);
    expect(v.venueSentiment, reply).not.toBe("disliked");
    expect(v.venueSentiment, reply).not.toBe("liked");
  }
});

test("English venue feedback is unchanged", () => {
  expect(venueFeedbackOf("the place was closed").venueClosed).toBe(true);
  expect(venueFeedbackOf("the place is closed on Mondays").venueClosed).toBe(false);
  expect(venueFeedbackOf("it was way too loud").venueIssues).toContain("too_loud");
  expect(venueFeedbackOf("it was not too loud, easy to talk").venueIssues).toEqual([]);
  expect(venueFeedbackOf("loved the place").venueSentiment).toBe("liked");
  expect(venueFeedbackOf("the restaurant was terrible").venueSentiment).toBe("disliked");
  expect(venueFeedbackOf("won't go back there").notInterested).toBe(true);
  expect(venueFeedbackOf("terrible place").venueSentiment).toBe("disliked");
  expect(venueFeedbackOf("the cafe was great").venueSentiment).toBe("liked");
});
