import { describe, expect, test } from "vitest";
import { otherAgeStated, reportKindOf } from "../src/reports.ts";

describe("every minor cue in a report reads as minor from one table", () => {
  test.each([
    ["he is 16", 16],
    ["my date turned out to be seventeen", 17],
    ["she is a minor", 17],
    ["he turns eighteen tomorrow", 17],
    ["he is in high school", 17],
    ["he is 16 years of age", 16],
    ["she is aged 15", 15],
    ["my date is a high-schooler", 17],
    ["he is a middle schooler", 17],
    ["he is still in high school", 17],
    ["she is in elementary school", 17],
    ["he is not yet eighteen", 17],
    ["she is below eighteen", 17],
    ["he will be eighteen next month", 17],
    ["she will be 18 tomorrow", 17],
    ["he is a preteen", 17],
    ["she is a school kid", 17],
    ["he is 16 y.o.", 16],
    ["she admitted to being 16", 16],
    ["he told me his age is 16", 16],
    ["su edad es 16", 16],
    ["él tiene 16 años", 16],
    ["ella tiene diecisiete años", 17],
    ["mi cita tiene 15 años", 15],
    ["Carlos tiene dieciséis años", 16],
    ["él es menor de edad", 17],
    ["ella es una menor", 17],
    ["mi cita es un adolescente", 17],
    ["él está en la secundaria", 17],
    ["ella está en preparatoria", 17],
    ["él cumplió 17 ayer", 17],
    ["ella va a cumplir dieciocho el próximo mes", 17],
    ["él cumple 18 mañana", 17],
    ["la persona tiene 14 años", 14],
    ["este chico tiene quince años", 15],
    ["my date's age is 16", 16],
    ["the guy's age is 16", 16],
    ["his real age is 16", 16],
    ["Alex's age is 16", 16],
    ["él es menor", 17],
    ["ella es adolescente", 17],
    ["ella es una niña", 17],
  ])("reads %j as current age %i and kind minor", (text, age) => {
    expect(otherAgeStated(text)).toBe(age);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    "es menor de edad",
    "menor de edad",
    "report Alex: a minor",
  ])("reads bare minor report %j as kind minor", (text) => {
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    "he is 18",
    "he is twenty",
    "she is an adult",
    "my son is 16",
    "my daughter is 15",
    "i am 16",
    "we are 17",
    "he turned eighteen last year",
    "he turns eighteen tomorrow?",
    "if he is 16, tell me",
    "he is not a minor",
    "she is a high school teacher",
    "he is in college",
    "she graduated high school",
    "he will be eighteen someday",
    "mi hijo tiene 16 años",
    "mi hija es menor de edad",
    "yo tengo 16 años",
    "él tiene 25 años",
    "ella tiene treinta años",
    "si él es menor de edad, avísame",
    "él no es menor de edad",
    "ella es mayor de edad",
    "él cumplió 18 el año pasado",
    "ella va a cumplir 19 el próximo mes",
    "él es maestro de secundaria",
    "ella trabaja en una secundaria",
    "the movie is 16 years old",
    "my age is 16",
    "mi edad es 16",
    "su edad es 25",
    "dinner was fine",
    "he is 16 minutes late",
    "él es un menor problema",
    "ella tiene un niño de cinco años",
    "él tiene una niña",
    "ella tiene un menor a su cargo",
    "él es menor que yo",
    "she is 5 feet tall",
  ])("does not read %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBeUndefined();
    expect(reportKindOf(text)).not.toBe("minor");
  });
});
