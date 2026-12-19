import { expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

// Portuguese venue feedback reads through one table in classify.ts, rewritten
// to the canonical English shape the venue readers already read.
test("Portuguese venue-closed reports read as closed", () => {
  for (const reply of [
    "o lugar estava fechado",
    "o bar estava fechado quando chegamos",
    "estava fechado",
    "estava tudo fechado",
    "o restaurante fechou de vez",
    "fechou as portas",
    "fechou definitivamente",
    "o lugar fechou para sempre",
    "estava fechado para reforma",
    "fechado para evento privado",
    "o café estava fechado hoje",
    "o lugar encerrou as atividades",
    "o bar faliu",
    "as luzes estavam apagadas",
    "estava trancado",
    "o lugar estava lacrado",
    "fora de funcionamento",
    "fechado permanentemente",
    "a cafeteria estava fechada",
    "o lugar não funciona mais",
    "chegamos e estava fechado",
    "o parque estava fechado",
  ]) {
    expect(venueFeedbackOf(reply).venueClosed, reply).toBe(true);
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("disliked");
  }
});

test("Portuguese venue issues read as their issue", () => {
  for (const [reply, issue] of [
    ["estava muito barulhento", "too_loud"],
    ["barulho demais lá dentro", "too_loud"],
    ["não dava para ouvir nada", "too_loud"],
    ["não conseguia escutar ninguém", "too_loud"],
    ["a música estava muito alta", "too_loud"],
    ["era ensurdecedor", "too_loud"],
    ["estava lotado", "too_crowded"],
    ["muito cheio lá dentro", "too_crowded"],
    ["sem espaço para andar", "too_crowded"],
    ["tinha uma fila enorme", "too_crowded"],
    ["muita fila para entrar", "too_crowded"],
    ["uma hora de espera", "too_crowded"],
    ["ombro a ombro lá dentro", "too_crowded"],
    ["estava muito apertado", "too_crowded"],
    ["estava muito caro", "too_expensive"],
    ["caro demais para o que era", "too_expensive"],
    ["preços abusivos", "too_expensive"],
    ["foi um roubo", "too_expensive"],
    ["custou uma fortuna", "too_expensive"],
    ["preço absurdo", "too_expensive"],
    ["sem lugar para sentar", "bad_seating"],
    ["não tinha onde sentar", "bad_seating"],
    ["sem cadeiras", "bad_seating"],
    ["sem mesas livres", "bad_seating"],
    ["só tinha lugar em pé", "bad_seating"],
    ["cadeiras desconfortáveis", "bad_seating"],
    ["não conseguimos mesa", "bad_seating"],
    ["assentos ruins", "bad_seating"],
    ["clima estranho lá dentro", "wrong_vibe"],
    ["ambiente esquisito", "wrong_vibe"],
    ["lugar meio suspeito", "wrong_vibe"],
    ["estava morto lá dentro", "wrong_vibe"],
    ["vibe estranha", "wrong_vibe"],
    ["clima constrangedor", "wrong_vibe"],
  ] as const) {
    expect(venueFeedbackOf(reply).venueIssues, reply).toContain(issue);
  }
});

test("Portuguese venue rejection and no-return read as not interested", () => {
  for (const reply of [
    "não quero voltar lá",
    "não volto lá",
    "nunca mais volto naquele lugar",
    "não vou voltar nesse lugar",
    "não tenho interesse nesse lugar",
    "não gostei desse lugar",
    "prefiro ir a outro lugar",
    "outro lugar da próxima vez",
    "melhor outro lugar da próxima vez",
    "dispenso esse lugar",
    "não pretendo voltar lá",
    "sem interesse nesse bar",
  ]) {
    expect(venueFeedbackOf(reply).notInterested, reply).toBe(true);
  }
  expect(venueFeedbackOf("não tenho interesse no Café Luna", "Café Luna").notInterested).toBe(true);
  expect(venueFeedbackOf("nao tenho interesse no cafe luna", "Café Luna").notInterested).toBe(true);
});

test("Portuguese liked and disliked venues read as their sentiment", () => {
  for (const reply of [
    "adorei o lugar",
    "amei o restaurante",
    "gostei muito do lugar",
    "gostei do bar",
    "o lugar estava ótimo",
    "o restaurante era maravilhoso",
    "que lugar aconchegante",
    "lugar lindo",
    "o café estava ótimo",
    "que lugar legal",
    "adorei a cafeteria",
    "o parque estava lindo",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("liked");
  }
  for (const reply of [
    "odiei o lugar",
    "o lugar estava horrível",
    "que lugar horrível",
    "lugar sujo",
    "o bar estava terrível",
    "não gostei do lugar",
    "o restaurante estava horrível",
    "lugar ruim demais",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("disliked");
  }
  for (const reply of [
    "fomos ao restaurante",
    "o lugar fica perto da estação",
    "nos encontramos no parque",
    "o bar abre às sete",
  ]) {
    expect(venueFeedbackOf(reply).venueSentiment, reply).toBe("neutral");
  }
});

test("Portuguese schedules, negations and food praise stay unread as venue feedback", () => {
  for (const reply of [
    "o lugar fecha às segundas",
    "fechado nas terças, mas ótimo nos outros dias",
    "não estava fechado, estava aberto",
    "não estava lotado nem barulhento",
    "não era muito caro",
    "tinha lugar para sentar",
    "tinha cadeiras confortáveis",
    "a comida estava ótima",
    "ele gostou da comida",
    "quero voltar lá um dia",
    "o lugar abre cedo",
    "não tinha fila nenhuma",
    "sem fila para entrar",
    "não adorei o lugar, mas foi ok",
    "o lugar não estava fechado?",
    "não era um lugar ruim",
    "gostei da comida",
    "o preço estava bom",
    "estava tranquilo lá dentro",
    "tinha bastante espaço",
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
});

test("reviewer probes: negated closure, seating, named refusal, bare cues", () => {
  expect(venueFeedbackOf("não estava tudo fechado, conseguimos entrar").venueClosed).toBe(false);
  expect(venueFeedbackOf("não tinha lugar para sentar").venueIssues).toContain("bad_seating");
  expect(venueFeedbackOf("tinha lugar para sentar").venueIssues).toEqual([]);
  expect(venueFeedbackOf("Not interested in Cafeteria Aurora", "Cafeteria Aurora").notInterested).toBe(true);
  expect(venueFeedbackOf("Não tenho interesse na Cafeteria Aurora", "Cafeteria Aurora").notInterested).toBe(true);
  expect(venueFeedbackOf("Não tenho interesse na Cafeteria Aurora", "Bar Luna").notInterested).toBe(false);
  expect(venueFeedbackOf("superfaturado").venueIssues).toContain("too_expensive");
  expect(venueFeedbackOf("encerrou as atividades").venueClosed).toBe(true);
  expect(venueFeedbackOf("morto lá dentro").venueIssues).toContain("wrong_vibe");
  expect(venueFeedbackOf("só em pé").venueIssues).toContain("bad_seating");
});
