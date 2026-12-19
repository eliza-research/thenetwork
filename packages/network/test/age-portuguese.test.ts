import { expect, test } from "vitest";
import { ageAnswer, agesStated, birthChoiceAnswer, birthDateAnswer, birthDateStated, isBirthChoiceReply } from "../src/classify.ts";

// Portuguese age and birth-date answers read from one table in classify.ts,
// beside the Spanish one ("tenho 15 anos", "minha idade é quinze", "nasci em
// 12 de março de 2010"). Durations ("anos de experiência") never read as ages.
const DAY = 20261220;

test("Portuguese age statements read as the sender's age", () => {
  for (const [text, age] of [
    ["tenho 15 anos", 15],
    ["eu tenho 34 anos", 34],
    ["tenho só 16 anos", 16],
    ["tenho apenas 17 anos", 17],
    ["já tenho 18 anos", 18],
    ["tenho 12 anos", 12],
    ["tenho quinze anos", 15],
    ["tenho dezesseis anos", 16],
    ["tenho dezasseis anos", 16],
    ["tenho dezessete anos", 17],
    ["tenho dezoito anos", 18],
    ["tenho vinte e um anos", 21],
    ["tenho vinte e cinco anos", 25],
    ["tenho trinta e dois anos", 32],
    ["tenho quarenta e três anos", 43],
    ["tenho quarenta e tres anos", 43],
    ["tenho cinquenta anos", 50],
    ["tenho sessenta e sete anos", 67],
    ["minha idade é 15", 15],
    ["minha idade é quinze anos", 15],
    ["minha idade é 34 anos", 34],
    ["idade: 15", 15],
    ["idade: dezessete anos", 17],
    ["oi, idade 16 anos", 16],
    ["fiz 18 anos ontem", 18],
    ["completei 15 anos semana passada", 15],
    ["acabei de fazer 16 anos", 16],
    ["fiz dezessete anos", 17],
    ["tenho quase 16 anos", 15],
    ["quase 18 anos", 17],
    ["estou fazendo 17 anos amanhã", 16],
    ["vou fazer 18 anos mês que vem", 17],
    ["faço 16 anos em maio", 15],
    ["completando dezoito anos", 17],
    ["sou menor de idade", 17],
    ["sou de menor", 17],
    ["sou menor", 17],
    ["sou menor de 18 anos", 17],
    ["ainda não tenho 18 anos", 17],
    ["não tenho 18 ainda", 17],
    ["não completei 18 anos", 17],
    ["tenho menos de 18 anos", 17],
    ["15 anos", 15],
    ["quinze anos", 15],
    ["menor de idade", 17],
    ["oi, tenho 15 anos e moro aqui", 15],
    ["tenho 30 anos. tenho 15 anos", 15],
    ["não sou menor de idade, tenho 30 anos", 30],
    ["não tenho menos de 18 anos, tenho 30 anos", 30],
  ] as const) expect(agesStated(text).age, text).toBe(age);
});

test("Portuguese explicit age forms read as explicit", () => {
  for (const [text, age] of [
    ["tenho 15 anos", 15],
    ["tenho quinze anos", 15],
    ["minha idade é 12", 12],
    ["idade: 12 anos", 12],
    ["eu tenho doze anos", 12],
  ] as const) expect(agesStated(text).explicit, text).toBe(age);
});

test("Portuguese durations and other people's ages read no age", () => {
  for (const text of [
    "tenho 15 anos de experiência",
    "tenho 10 anos de trabalho",
    "tenho 20 anos de carreira",
    "tenho 5 anos de estudos",
    "tenho 3 anos de relacionamento",
    "tenho 7 anos de casamento",
    "tenho 15 anos trabalhando com isso",
    "tenho 4 anos morando aqui",
    "tenho 15 anos de empresa",
    "fiz 15 anos de empresa",
    "completei 10 anos de casado",
    "tenho 15 anos atrás eu morava lá",
    "ele tem 15 anos",
    "minha irmã tem 15 anos",
    "ela tem dezesseis anos",
    "quando eu tinha 15 anos",
    "se eu tivesse 15 anos",
    "não tenho 15 anos, tenho 30 anos de experiência",
    "minha idade não é 15",
    "sou menor que meu irmão",
    "vou fazer 18 anos daqui a 3 anos",
    "vou fazer 18 anos daqui a três anos",
    "tenho 15 reais",
    "tenho dois filhos",
    "idade da minha irmã é 15",
    "faz 15 anos que moro aqui",
    "daqui a 15 anos eu volto",
    "o aniversário de 15 anos dela é sábado",
    "imagina se eu tenho 15 anos",
    "faz de conta que tenho 15 anos",
    "ela disse que tenho 15 anos",
    "minha idade é 15 anos de experiência",
    "idade: 15 anos de experiência",
    "tenho 121 anos",
    "não tenho nem 15 anos",
    "não sou menor de idade",
    "não sou de menor",
    "eu não sou menor de idade",
    "nao sou menor de idade",
    "não sou menor",
    "não sou menor de 18 anos",
    "não tenho menos de 18 anos",
    "eu não tenho menos de 18 anos",
    "nunca sou menor de idade",
    "jamais sou de menor",
    "não sou mais menor de idade",
    "ele não é menor de idade",
  ]) expect(agesStated(text).age, text).toBeUndefined();
});

test("Portuguese age answers read as an age", () => {
  for (const [text, age] of [
    ["tenho 34 anos", 34],
    ["eu tenho quinze anos", 15],
    ["34 anos", 34],
    ["trinta e quatro anos", 34],
    ["quinze anos", 15],
    ["minha idade é 15", 15],
    ["minha idade é dezessete", 17],
    ["tenho só 16 anos", 16],
    ["vinte e um anos de idade", 21],
    ["tenho 18 anos de idade", 18],
  ] as const) expect(ageAnswer(text), text).toBe(age);
  for (const text of [
    "tenho 15 anos de experiência",
    "34 anos de trabalho",
    "quinze",
    "tenho 15 reais",
    "minha idade é segredo",
  ]) expect(ageAnswer(text), text).toBeUndefined();
});

test("Portuguese birth-date answers read as a birth key", () => {
  for (const [text, key] of [
    ["nasci em 12 de março de 2010", 20100312],
    ["nasci no dia 3 de janeiro de 2000", 20000103],
    ["meu aniversário é 12 de março de 2010", 20100312],
    ["minha data de nascimento é 25 de dezembro de 1995", 19951225],
    ["data de nascimento: 7 de setembro de 2008", 20080907],
    ["12 de março de 2010", 20100312],
    ["março 12, 2010", 20100312],
    ["oi, nasci em 1 de fevereiro de 2001", 20010201],
    ["nasci em 30 de junho de 1999", 19990630],
    ["meu aniversario e 5 de maio de 2005", 20050505],
    ["nasci em 12 de marco de 2010", 20100312],
    ["nasci em 9 de outubro de 2011", 20111009],
    ["nasci em 9 de novembro de 2011", 20111109],
    ["nasci em 9 de agosto de 2011", 20110809],
    ["nasci em 9 de abril de 2011", 20110409],
    ["nasci em 9 de julho de 2011", 20110709],
  ] as const) expect(birthDateAnswer(text, DAY), text).toBe(key);
  for (const [text, key] of [
    ["oi, nasci em 12 de março de 2010, moro aqui", 20100312],
    ["meu aniversário é 3 de janeiro de 2000. obrigado", 20000103],
    ["aliás, minha data de nascimento é 25 de dezembro de 1995", 19951225],
  ] as const) expect(birthDateStated(text, DAY), text).toBe(key);
  expect(isBirthChoiceReply("12 de março")).toBe(true);
  expect(birthChoiceAnswer("12 de março", { monthFirstKey: 20101203, dayFirstKey: 20100312 }, DAY)).toBe(20100312);
});

test("English and Spanish age and birth-date readings are unchanged", () => {
  for (const [text, age] of [
    ["I'm 15 years old", 15],
    ["tengo 11 años", 11],
    ["my age is 34", 34],
    ["I'm almost 16", 15],
    ["I'm a minor", 17],
  ] as const) expect(agesStated(text).age, text).toBe(age);
  for (const [text, age] of [
    ["34", 34],
    ["fifteen", 15],
    ["tengo quince años", 15],
  ] as const) expect(ageAnswer(text), text).toBe(age);
  for (const [text, key] of [
    ["my birthday is March 12, 2010", 20100312],
    ["nací el 12 de marzo de 2010", 20100312],
  ] as const) expect(birthDateAnswer(text, DAY), text).toBe(key);
});
