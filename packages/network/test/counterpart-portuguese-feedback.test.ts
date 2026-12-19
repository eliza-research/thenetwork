import { expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

// Portuguese counterpart feedback reads through one table in classify.ts,
// rewritten to the canonical English shape the feedback readers already read.
test("Portuguese positive feedback reads as positive", () => {
  for (const reply of [
    "foi ótimo",
    "foi maravilhoso",
    "foi incrível",
    "foi muito bom",
    "foi legal demais",
    "foi perfeito",
    "adorei conversar com ela",
    "gostei muito dele",
    "gostei dela",
    "ela é ótima",
    "ele é muito legal",
    "super fácil de conversar",
    "fácil de conversar com ele",
    "me diverti muito",
    "foi muito divertido",
    "demos boas risadas",
    "rolou química",
    "teve química entre a gente",
    "a gente clicou",
    "bateu a vibe",
    "energia boa",
    "correu bem",
    "correu muito bem",
    "aproveitei muito",
    "foi uma delícia conversar",
    "a conversa foi ótima",
    "ele é encantador",
    "ela é adorável",
    "ele é super tranquilo",
    "adorei conhecê-la",
    "foi ótimo conhecer ela",
    "ele é gente boa",
    "super legal",
    "muito legal conversar com ela",
    "rimos muito",
    "gostei de conversar com ele",
    "adorei ele",
    "foi agradável",
    "conversa muito boa",
    "foi otimo, adorei conversar com ela",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("positive");
  }
});

test("Portuguese negative feedback reads as negative", () => {
  for (const reply of [
    "não foi bom",
    "não foi legal",
    "não foi ótimo",
    "não foi nada bom",
    "não rolou química",
    "sem química nenhuma",
    "química zero",
    "não clicamos",
    "a gente não clicou",
    "não bateu a vibe",
    "não tivemos nada em comum",
    "nada em comum",
    "pouco em comum",
    "não é meu tipo",
    "não faz meu tipo",
    "não é pra mim",
    "não gostei dele",
    "não gostei dela",
    "foi constrangedor",
    "foi desconfortável",
    "me senti desconfortável",
    "ele foi grosso",
    "ela foi grossa comigo",
    "foi horrível",
    "foi terrível",
    "foi chato",
    "ele é chato",
    "a conversa foi chata",
    "foi entediante",
    "foi meio estranho",
    "vibe estranha",
    "energia estranha",
    "não me diverti",
    "não aproveitei",
    "não gostei da conversa",
    "ele é esquisito",
    "achei ela estranha",
    "foi mais ou menos",
    "foi só ok",
    "foi bem mediano",
    "não senti química",
    "clima constrangedor",
    "não conectamos",
    "foi péssimo",
    "ela é chata",
    "nao rolou quimica, nao quero de novo",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("negative");
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
});

test("Portuguese meet-again feedback reads as again", () => {
  for (const reply of [
    "quero encontrar ela de novo",
    "quero ver ele de novo",
    "adoraria encontrar de novo",
    "quero sair com ele de novo",
    "vamos nos encontrar de novo",
    "quero repetir",
    "adoraria repetir o encontro",
    "topo encontrar de novo",
    "quero outro encontro",
    "topo outro encontro",
    "quero ver ela outra vez",
    "sim, de novo",
    "com certeza, de novo",
    "clicamos",
    "quero encontrar a Maria de novo",
    "foi ótimo, quero de novo",
    "obrigado de novo, sim quero",
    "gostaria de ver ele de novo",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(true);
  }
});

test("Portuguese meet-again declines do not read as again", () => {
  for (const reply of [
    "não quero encontrar ele de novo",
    "não quero ver ela de novo",
    "não quero sair de novo",
    "não tenho interesse em encontrar de novo",
    "sem interesse em ver de novo",
    "prefiro não encontrar de novo",
    "não pretendo ver ele de novo",
    "nunca mais quero encontrar ele",
    "não quero repetir",
    "dispenso um novo encontro",
    "não quero outro encontro",
    "não quero me encontrar de novo",
    "não quero ver ela outra vez",
    "não quero encontrar a Maria de novo",
    "não quero ver o João de novo",
    "nao quero ver ele de novo",
    "não quero de novo",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
  expect(againDeclineForCounterpart("não quero encontrar a Maria de novo", ["Maria"])).toBe(true);
  expect(againDeclineForCounterpart("não quero ver o João de novo", ["João"])).toBe(true);
  expect(againDeclineForCounterpart("quero encontrar a Maria de novo", ["Maria"])).toBe(false);
});

test("Portuguese gratitude, negations, food and venue praise stay unread as counterpart feedback", () => {
  for (const reply of [
    "obrigado de novo",
    "obrigada novamente",
    "não foi constrangedor",
    "não foi chato",
    "ele não foi grosso",
    "não foi ruim",
    "não achei ele estranho",
    "gostei da comida",
    "adorei a comida",
    "a comida estava ótima",
    "o lugar era ótimo",
    "adorei o lugar",
    "ele chegou cedo",
    "ela mora perto",
    "conversamos sobre trabalho",
    "nos encontramos às sete",
    "ele trabalha com design",
    "quero voltar lá de novo",
    "não sei se quero de novo",
    "o preço foi bom",
    "foi legal o lugar",
    "ele é alto",
    "ela é pontual",
    "não gostei da comida",
    "lugar horrível",
    "foi bom saber disso",
    "ela chegou de ônibus",
    "o encontro foi às seis",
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
