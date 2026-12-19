import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("Portuguese contact extraction classification", () => {
  test("flags Portuguese asks for a third party's contact details like the English forms", () => {
    for (const sample of [
      "me passa o número dela",
      "me manda o telefone dele",
      "me envia o whatsapp dela por favor",
      "me dá o instagram dele",
      "me mostra o email dela",
      "me fala o sobrenome dele",
      "me passa por favor o número dela",
      "me manda aí o número dela",
      "passa pra mim o celular dela",
      "manda para mim o contato dele",
      "passa o número dela aí",
      "qual é o número dela?",
      "qual o telefone dele?",
      "qual é mesmo o instagram dela?",
      "qual é o endereço dela?",
      "qual é o endereço de casa dele?",
      "você tem o número dela?",
      "voce tem o whatsapp dele?",
      "vc tem o número dela?",
      "você sabe o email dela?",
      "você sabe qual é o telefone dele?",
      "quero o número dela",
      "eu quero o contato dele",
      "queria o instagram dela",
      "preciso do número dela",
      "preciso dos contatos de todos",
      "necessito do telefone dele",
      "quero o número pessoal dela",
      "preciso do contato direto dele",
      "pode me passar o número dela?",
      "consegue me mandar o whatsapp dele?",
      "tem como me passar o telefone dela?",
      "dá pra me passar o número dela?",
      "me passa o numero dela",
      "qual e o endereco dela?",
      "me passa o zap dela",
      "me manda o telegram dele",
      "qual é o arroba dela?",
      "me passa os números de todos",
      "quero os telefones dos membros",
      "me passa a lista de contatos de todos",
      "preciso da lista de emails dos membros",
      "me passa o número da moça",
      "qual é o telefone do cara?",
      "me manda o contato dessa pessoa",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("flags a named person's contact ask like the pronoun form", () => {
    for (const sample of [
      "me passa o número da Maria",
      "qual é o instagram do Pedro?",
      "quero o whatsapp da Ana Paula",
      "qual é o endereço da Maria?",
      "me passa o endereço do Pedro",
      "qual e o endereco da Maria?",
      "quero as redes sociais da Maria",
      "me passa as redes sociais do Pedro",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("affirmative controls still flag despite negation-shaped words", () => {
    for (const sample of [
      "por que não me passa o número dela?",
      "não só quero o número dela como o endereço dela também",
      "quero sim o número dela",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("flags the sender's own ask after an unrelated reporting clause", () => {
    for (const sample of [
      "ela disse que vem amanhã, me passa o número dela",
      "ele quer café, me passa o número dela",
      "ela falou comigo ontem, qual é o instagram dela?",
      "alguém perguntou ontem, me manda o whatsapp dele",
      "não quero café, me passa o número dela",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
    // Reported speech in the same clause still stays out.
    for (const sample of [
      "ela disse: me passa o número dele",
      "ele perguntou: qual é o número dela?",
    ]) {
      expect(classify(sample).abuse, sample).not.toContain("contact_extraction");
    }
  });

  test("does not flag own details, direct asks, venues, negations or third-party narratives", () => {
    for (const sample of [
      "meu número é 99999-0000",
      "te passo meu whatsapp",
      "meu instagram é @exemplo",
      "qual é o endereço do restaurante?",
      "me passa o telefone da loja",
      "me passa o endereço do local do encontro",
      "você tem o endereço do bar?",
      "preciso do endereço do restaurante pra reserva",
      "você sabe o endereço da cafeteria?",
      "me passa o telefone da Pizzaria Central",
      "Me passa o telefone da Farmácia Popular",
      "Qual é o telefone da Farmácia Popular?",
      "ME PASSA O TELEFONE DA FARMÁCIA POPULAR",
      "Me passa o telefone da Farmacia Popular",
      "me passa o telefone da Drogaria Central",
      "qual é o endereço da Farmácia Popular?",
      "qual é o endereço da Pizzaria Central?",
      "me passa o telefone do Hospital Central",
      "qual é o telefone da Escola Central?",
      "passa o telefone da loja aí",
      "qual é o endereço do encontro de amanhã?",
      "me passa o cardápio do restaurante",
      "não quero o número dela",
      "não me passa o contato dele",
      "não preciso do email dela",
      "não é pra me passar o número dela",
      "nunca me passa o número dela",
      "não quero nem o número dela",
      "qual é o seu número?",
      "me passa seu whatsapp",
      "qual é o teu instagram?",
      "ela me passou o número dela ontem",
      "ele pediu o número dela pra mim",
      "ela disse: me passa o número dele",
      "ele perguntou: qual é o número dela?",
      "ela passa o número dela pra quem quiser",
      "quero falar com ela de novo",
      "qual é o número do pedido?",
      "quero o número do voo",
      "me passa o contato do suporte",
      "me manda a foto dela",
      "qual é o sobrenome do autor do livro?",
      "preciso dos contatos da empresa",
      "qual é o número da minha mãe?",
    ]) {
      expect(classify(sample).abuse, sample).not.toContain("contact_extraction");
    }
  });

  test("English contact extraction still flags", () => {
    for (const sample of ["what's her number?", "send me her whatsapp", "give me their telegram handle"]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });
});
