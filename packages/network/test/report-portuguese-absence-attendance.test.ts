import { describe, expect, test } from "vitest";
import { absenceAboutDifferentPerson, attendanceAbsences, directFeedbackAbsence, groupFeedbackAbsence, reportKindOf } from "../src/reports.ts";

// Portuguese absence statements read as their English equivalents in the
// attendance readers, from the one PT_ABSENCE_CUES table in reports.ts, each
// cue carrying who was absent. Denials, questions, conditions, a film's plot,
// a thing as the subject and arriving late or another way stay no absence,
// and the speaker's own absence never reads as the counterpart's.
describe("every Portuguese absence statement reads from one table", () => {
  test.each([
    "ele não veio",
    "ela não apareceu",
    "meu date não compareceu",
    "não veio",
    "nunca apareceu",
    "jamais se apresentou",
    "ele não chegou ao café",
    "ela não compareceu",
    "ele não foi ao encontro",
    "a pessoa que conheci não veio",
    "o cara não apareceu",
    "a garota nunca chegou",
    "ainda não veio",
    "ele ainda não apareceu",
    "ela ainda não chegou",
    "continua sem vir",
    "ele continua sem aparecer",
    "segue sem comparecer",
    "continuam sem vir",
    "brilhou pela ausência",
    "ela brilhou por sua ausência",
    "faltou ao encontro",
    "faltou ao nosso café",
    "faltaram ao jantar",
    "me deu um bolo",
    "ela me deu bolo",
    "nos deu um bolo",
    "deu um bolo em mim",
    "deu bolo na gente",
    "me deixou plantada",
    "me deixou plantado",
    "nos deixou plantados",
    "me deixou esperando",
    "me deixou no vácuo",
    "esperei sozinha",
    "esperei sozinho no café",
    "fiquei esperando sozinha",
    "esperei uma hora e nada",
    "esperei por horas e nada",
    "ninguém veio",
    "ninguém apareceu",
    "não veio ninguém",
    "não apareceu ninguém",
    "ninguém compareceu",
    "ninguém se apresentou",
    "carlos não veio",
    "carlos e ana não apareceram",
    "carlos, ana e bruno não vieram",
    "meu irmão não veio",
    "não veio ao encontro",
    "ele não veio ao café",
    "desculpa, ele não veio",
    "sem dúvida ele não veio",
    "sem dúvida faltou ao encontro",
    "não só faltou ao encontro",
    "tampouco veio",
    "nem sequer apareceu",
    "ele não deu as caras",
    "ela nunca deu as caras",
    "eu cheguei, mas ele não veio",
    "cheguei lá, ninguém veio",
  ])("reads %j as the counterpart's absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: false, other: true });
  });

  test.each([
    "eu não fui",
    "eu não vim",
    "não fui",
    "não vim ao encontro",
    "não compareci",
    "eu não compareci",
    "não apareci",
    "não consegui ir",
    "não pude chegar",
    "não consegui comparecer",
    "não vou conseguir ir",
    "não vou poder chegar",
    "não poderei ir",
    "tive que cancelar",
    "tive que cancelar o encontro",
    "tivemos que cancelar",
    "foi impossível ir",
    "me foi impossível chegar",
    "faltei ao encontro",
    "faltei no café",
    "faltamos ao jantar",
    "não me apresentei",
    "não nos apresentamos",
    "cancelei o encontro",
    "cancelamos o café",
    "desculpa, não consegui ir",
    "foi mal, não fui",
    "nós não fomos",
    "não fomos",
    "não viemos",
    "eu não cheguei ao café",
    "não cheguei ao encontro",
    "dei um bolo nele",
    "dei bolo nela",
  ])("reads %j as the speaker's own absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: true, other: false });
  });

  test.each([
    "eu não fui e ele não veio",
    "ele não apareceu e eu não compareci",
  ])("reads %j as both absent", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: true, other: true });
  });

  test.each([
    "ele veio atrasado, mas veio",
    "chegou tarde",
    "ele não chegou a tempo, mas chegou",
    "não veio tarde, veio pontual",
    "ele não me deixou plantada",
    "nunca me deu um bolo",
    "jamais faltou ao encontro",
    "não brilhou pela ausência",
    "ele veio sim",
    "ela apareceu sim",
    "veio ao encontro",
    "se apresentou na hora",
    "ele chegou cedo",
    "ele não veio?",
    "ela não apareceu?",
    "será que ele não veio",
    "se ele não vier, eu vou embora",
    "caso ela não apareça, me avisa",
    "ele não vem amanhã",
    "ele não vem aos domingos",
    "no filme ninguém veio",
    "na série ela não apareceu",
    "na novela ele faltou ao encontro",
    "não é verdade que ele não veio",
    "mentira que ela me deixou plantada",
    "não é verdade que eu não fui",
    "foi um encontro agradável",
    "ele veio de carro",
    "ela não veio de carro, veio de ônibus",
    "ele não apareceu na foto",
    "ela não apareceu no vídeo",
    "não chegou a comida",
    "não chegou o trem",
    "não veio o ônibus",
    "não chegou o voo",
    "não apareceu o sol",
    "não chegou a encomenda",
    "não apareceu o pacote",
    "o ônibus não veio",
    "a encomenda não chegou",
    "o pacote não apareceu",
    "a chuva não veio",
    "o voo não chegou",
    "não fui eu",
    "não fui eu quem cancelou",
    "ainda não cheguei",
    "ainda não cheguei ao café",
    "ele não foi gentil",
    "ela não foi muito simpática",
    "eu fui ao encontro",
    "nós fomos ao café",
    "ele cancelou e remarcamos",
    "ela remarcou para outro dia",
    "não consegui dormir",
    "ele não chegou atrasado",
    "ela não veio cedo, veio na hora",
    "o sinal não chegou",
    "minha mensagem não chegou",
    "ele não faltou ao encontro",
    "nunca faltei ao encontro",
    "não dei bolo nele",
    "ele não continua sem vir",
    "ninguém veio tarde, todo mundo chegou",
    "tive que cancelar minha assinatura",
    "cancelei minha assinatura",
    "faltei ao trabalho ontem",
    "eu não fui ao trabalho, mas fui ao encontro",
    "não consegui ir ao escritório, mas cheguei ao encontro",
    "ele não veio ao trabalho, mas veio ao encontro",
    "não é verdade que ele continua sem vir",
    "ninguém mais chegou tarde",
    "eu não cheguei tarde",
  ])("does not read %j as an absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: false, other: false });
  });

  test.each([
    "he never showed",
    "she didn't come",
    "he never turned up",
    "he stood me up",
  ])("still reads English %j as the counterpart's absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: false, other: true });
  });

  test.each([
    "i couldn't make it",
    "sorry, i had to bail",
  ])("still reads English %j as the speaker's own absence", (text) => {
    expect(attendanceAbsences(text)).toEqual({ self: true, other: false });
  });

  test.each([
    "ele não veio",
    "ela não apareceu",
    "meu date não compareceu",
    "não veio",
    "ninguém veio",
    "não apareceu ninguém",
    "carlos não veio",
    "ele me deu um bolo",
    "me deixou plantada",
    "a pessoa que conheci não veio",
    "o cara faltou ao encontro",
    "eu cheguei, mas ele não veio",
    "cheguei lá, ninguém veio",
    "ele continua sem aparecer",
  ])("reads %j as a direct absence statement about the counterpart", (text) => {
    expect(directFeedbackAbsence(text, ["Carlos"])).toBe(true);
  });

  test.each([
    "minha amiga não veio",
    "meu irmão não apareceu",
    "eu não fui",
    "não consegui ir",
    "ele veio atrasado",
    "ele não veio?",
    "o ônibus não veio",
    "não veio o ônibus",
    "não chegou o trem",
    "foi um encontro agradável",
    "ana não veio",
  ])("does not read %j as a direct absence statement about the counterpart", (text) => {
    expect(directFeedbackAbsence(text, ["Carlos"])).toBe(false);
  });

  test.each([
    "meu irmão não veio",
    "minha irmã não apareceu",
    "o motorista não chegou",
    "minha colega faltou ao encontro",
    "ana não veio",
    "meu chefe não compareceu",
    "a vizinha me deu um bolo",
  ])("reads %j as an absence about a different person", (text) => {
    expect(absenceAboutDifferentPerson(text, ["Carlos"], ["Ana"])).toBe(true);
  });

  test.each([
    "ele não veio",
    "carlos não veio",
    "não veio",
    "minha amiga não veio",
    "eu não fui",
    "ninguém veio",
    "ele veio atrasado",
    "o ônibus não veio",
  ])("does not read %j as an absence about a different person", (text) => {
    expect(absenceAboutDifferentPerson(text, ["Carlos"], ["Ana"])).toBe(false);
  });

  const attendees = [{ id: "c1", names: ["Carlos"] }, { id: "a1", names: ["Ana"] }, { id: "b1", names: ["Bruno"] }] as const;

  test.each([
    ["carlos não veio", ["c1"]],
    ["ana não apareceu", ["a1"]],
    ["carlos e ana não apareceram", ["c1","a1"]],
    ["carlos, ana e bruno não vieram", ["c1","a1","b1"]],
    ["carlos, ana, bruno não vieram", ["c1","a1","b1"]],
    ["ninguém mais veio", ["c1","a1","b1"]],
    ["ana faltou ao encontro", ["a1"]],
    ["carlos me deu um bolo", ["c1"]],
  ] as const)("reads %j as the named attendees absent", (text, ids) => {
    expect([...groupFeedbackAbsence(text, [...attendees])].sort()).toEqual([...ids].sort());
  });

  test.each([
    "ele não veio",
    "minha amiga não veio",
    "carlos veio atrasado",
    "carlos não veio?",
    "eu não fui",
  ])("does not read %j as a named attendee absent", (text) => {
    expect(groupFeedbackAbsence(text, [...attendees])).toEqual([]);
  });

  test("keeps the speaker's own absence out of the no-show report kind", () => {
    expect(reportKindOf("eu não fui")).toBe("other");
    expect(reportKindOf("ele não veio")).toBe("no_show");
  });
});
