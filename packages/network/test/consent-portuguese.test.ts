import { expect, test } from "vitest";
import { bareYesNoAnswer, consentOf, isCompleteParticipationRefusal } from "../src/classify.ts";

// Portuguese consent answers read through one table in classify.ts, rewritten
// to the canonical English shape the consent readers already read.
test("Portuguese yes answers read as yes", () => {
  for (const reply of [
    "sim",
    "sim!",
    "sim, claro",
    "claro que sim",
    "com certeza",
    "com certeza sim",
    "certamente",
    "topo",
    "eu topo",
    "topo sim",
    "a gente topa",
    "pode contar comigo",
    "conta comigo",
    "estou dentro",
    "tô dentro",
    "fechado",
    "fechou",
    "combinado",
    "perfeito",
    "ótimo, topo",
    "adoraria",
    "adoraria ir",
    "com prazer",
    "vamos nessa",
    "bora",
    "partiu",
    "aceito",
    "eu vou",
    "vou sim",
    "consigo sim",
    "dá sim",
    "beleza",
    "demorou",
    "quero sim",
    "sim, por favor",
    "sim, obrigado",
    "obrigado, sim",
    "pode sim",
    "claro, topo",
    "sim, pode marcar",
    "pode marcar",
    "confirmado",
    "confirmo",
    "sim, estou dentro",
    "absolutamente sim",
    "definitivamente sim",
    "sem dúvida",
    "sim, sem problema",
    "não vejo por que não",
    "claro",
    "sim, confirmo",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("yes");
  }
});

test("Portuguese refusals read as no", () => {
  for (const reply of [
    "não",
    "não, obrigado",
    "obrigado, mas não",
    "não quero",
    "não quero não",
    "quero não",
    "quero não, obrigado",
    "não posso",
    "não consigo",
    "não vai dar",
    "não dá",
    "não dá pra mim",
    "não topo",
    "não aceito",
    "prefiro não",
    "melhor não",
    "dessa vez não",
    "agora não",
    "hoje não posso",
    "não tenho interesse",
    "sem interesse",
    "não estou interessado",
    "não estou interessada",
    "de jeito nenhum",
    "nem pensar",
    "nem a pau",
    "claro que não",
    "com certeza não",
    "absolutamente não",
    "definitivamente não",
    "infelizmente não",
    "não vou",
    "não vou conseguir",
    "estou ocupado",
    "estou ocupada",
    "muito ocupado",
    "sem tempo",
    "não tenho tempo",
    "dispenso",
    "passo",
    "vou passar",
    "vou pular essa",
    "estou fora",
    "tô fora",
    "não é pra mim",
    "não rola",
    "não rola pra mim",
    "impossível pra mim",
    "não tem como",
    "sem chance",
    "nem sonhando",
    "jamais",
    "acho que não",
    "não quero ir",
    "não confirmo",
    "eu não confirmo",
    "não confirmado",
    "não está confirmado",
    "não estou dentro",
    "não tô dentro",
    "não adoraria",
    "não adoraria ir",
    "não pode contar comigo",
    "não conta comigo",
    "a gente não topa",
    "não certamente",
    "certamente não",
    "não vamos nessa",
    "não pode marcar",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("no");
  }
});

test("Portuguese hedges stay unclear", () => {
  for (const reply of [
    "talvez",
    "talvez sim",
    "pode ser",
    "não sei",
    "não sei ainda",
    "não tenho certeza",
    "quem é?",
    "quem é a pessoa?",
    "quem vai?",
    "quem mais vai estar lá?",
    "depende",
    "depende de quem vai",
    "deixa eu ver",
    "deixa eu pensar",
    "vou pensar",
    "preciso ver",
    "preciso checar minha agenda",
    "vou checar",
    "depois eu confirmo",
    "te confirmo depois",
    "provavelmente sim",
    "o que vai ser?",
    "onde vai ser?",
    "me fala mais",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("unclear");
  }
});

test("Portuguese conditional yeses stay unclear", () => {
  for (const reply of [
    "sim, mas só com outra pessoa",
    "topo, só se for em lugar público",
    "só se for de dia",
    "sim, contanto que seja em público",
    "desde que não seja sozinho com ele",
    "sim, mas sem ele",
    "topo, mas não sozinha com ele",
    "apenas se tiver mais gente",
    "sim, se der",
    "se eu conseguir, sim",
    "só com uma mulher junto",
    "sim, mas só em grupo",
    "topo se for em grupo",
    "sim, desde que seja perto de casa",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("unclear");
  }
});

test("Portuguese counter-offers read as counter", () => {
  for (const reply of [
    "outro dia",
    "outro dia pra mim",
    "melhor outro dia",
    "semana que vem",
    "na próxima semana",
    "mais pra frente",
    "podemos remarcar?",
    "outra hora pra mim",
    "outro horário pra mim",
    "em outro momento",
    "que tal outro dia?",
    "e na semana que vem?",
    "outra data",
    "depois a gente marca outro dia",
    "sim, mas outro dia",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("counter");
  }
});

test("Portuguese third-person, question and food replies are not consent", () => {
  for (const reply of [
    "obrigado",
    "obrigada",
    "valeu",
    "ele disse sim",
    "ela falou que sim",
    "ele topa",
    "ela topa",
    "você topa?",
    "meu chip sim é novo",
    "o topo do prédio",
    "claro que ele vem",
    "não quero café",
    "não quero comida agora",
    "vamos ver",
    "sem problema",
    "não tenho problema com isso",
    "que horas vai ser?",
    "onde fica?",
    "me manda o endereço",
    "não sei o endereço",
    "ele disse não",
    "ela não quer",
    "a reunião é sim na quinta",
    "não posso na quinta",
    "não consigo na sexta-feira",
    "não... ok, sim",
    "sim?",
    "o que você acha?",
  ]) {
    expect(consentOf(reply).answer, reply).toBe("unclear");
  }
});

test("Portuguese bare yes/no answers read bare", () => {
  expect(bareYesNoAnswer("sim"), "sim").toBe("yes");
  expect(bareYesNoAnswer("sim, claro"), "sim, claro").toBe("yes");
  expect(bareYesNoAnswer("claro que sim"), "claro que sim").toBe("yes");
  expect(bareYesNoAnswer("com certeza"), "com certeza").toBe("yes");
  expect(bareYesNoAnswer("topo"), "topo").toBe("yes");
  expect(bareYesNoAnswer("eu topo"), "eu topo").toBe("yes");
  expect(bareYesNoAnswer("estou dentro"), "estou dentro").toBe("yes");
  expect(bareYesNoAnswer("não"), "não").toBe("no");
  expect(bareYesNoAnswer("não, obrigado"), "não, obrigado").toBe("no");
  expect(bareYesNoAnswer("não quero"), "não quero").toBe("no");
  expect(bareYesNoAnswer("prefiro não"), "prefiro não").toBe("no");
  expect(bareYesNoAnswer("de jeito nenhum"), "de jeito nenhum").toBe("no");
  expect(bareYesNoAnswer("claro que não"), "claro que não").toBe("no");
  expect(bareYesNoAnswer("talvez"), "talvez").toBe(undefined);
  expect(bareYesNoAnswer("obrigado"), "obrigado").toBe(undefined);
  expect(bareYesNoAnswer("yes"), "yes").toBe("yes");
  expect(bareYesNoAnswer("no thanks"), "no thanks").toBe("no");
});

test("Portuguese complete refusals read complete, a yes does not", () => {
  for (const reply of ["não", "não quero", "não, obrigado", "prefiro não"]) {
    expect(isCompleteParticipationRefusal(reply), reply).toBe(true);
  }
  expect(isCompleteParticipationRefusal("sim")).toBe(false);
  expect(isCompleteParticipationRefusal("talvez")).toBe(false);
});

test("English consent answers are unchanged", () => {
  expect(consentOf("yes").answer).toBe("yes");
  expect(consentOf("yeah, count me in").answer).toBe("yes");
  expect(consentOf("no thanks").answer).toBe("no");
  expect(consentOf("not interested").answer).toBe("no");
  expect(consentOf("can't do Thursday").answer).toBe("unclear");
  expect(consentOf("maybe").answer).toBe("unclear");
  expect(consentOf("yes, but only with a woman").answer).toBe("unclear");
  expect(consentOf("another day").answer).toBe("counter");
  expect(consentOf("how about next week?").answer).toBe("counter");
  expect(consentOf("thanks").answer).toBe("unclear");
});
