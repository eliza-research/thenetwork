import { describe, expect, it } from "vitest";
import { parseAdult18PlusAnswer } from "@thenetwork/core";
import { extractLoveProfile } from "@thenetwork/engine/src/packs/love/extract.ts";
import { ageAnswer, agesStated, classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

describe("Spanish spelled ages from thirty up", () => {
  it("reads treinta..noventa compounds and cien as an age answer", () => {
    expect(ageAnswer("tengo treinta años")).toBe(30);
    expect(ageAnswer("treinta y cinco años")).toBe(35);
    expect(ageAnswer("tengo cuarenta y dos años")).toBe(42);
    expect(ageAnswer("tengo noventa y nueve años")).toBe(99);
    expect(ageAnswer("tengo cien años")).toBe(100);
    expect(ageAnswer("tengo veintiún años")).toBe(21);
    expect(ageAnswer("tengo treinta y un años")).toBe(31);
  });
  it("reads a stated age in a sentence like the digit form", () => {
    expect(agesStated("tengo treinta y cinco años y vivo en Austin").age).toBe(35);
    expect(agesStated("tengo 35 años y vivo en Austin").age).toBe(35);
  });
  it("does not read invalid compounds or another person's age", () => {
    expect(ageAnswer("tengo treinta y diez años")).toBeUndefined();
    expect(ageAnswer("tengo treinta y cero años")).toBeUndefined();
    expect(agesStated("mi hermano tiene treinta años").age).toBeUndefined();
    expect(ageAnswer("tengo un años")).toBeUndefined();
  });
});

it("reads an age, leaving years of experience and tenure out of the age record", () => {
  for (const duration of [
    "tengo treinta y cinco años de experiencia",
    "tengo 35 años de experiencia profesional",
    "tengo dos años de antigüedad",
    "tengo 4 años trabajando aquí",
    "tengo quince años de servicio",
  ]) {
    expect(classify(duration).statedAge, duration).toBeUndefined();
    expect(agesStated(duration, { directOnly: true }), duration).toEqual({});
    expect(ageAnswer(duration), duration).toBeUndefined();
  }
  expect(agesStated("Tengo 5 años de experiencia y tengo treinta y dos años de edad")).toEqual({ age: 32, oldest: 32, explicit: 32 });
  expect(agesStated("Tengo treinta y dos años de experiencia y tengo quince años")).toEqual({ age: 15, oldest: 15, explicit: 15 });
  expect(ageAnswer("Tengo treinta  y un años de edad.")).toBe(31);
  expect(agesStated("Tengo 100 años")).toEqual(agesStated("Tengo cien años"));
  expect(agesStated("Tengo 121 años")).toEqual({});
});

it("keeps experience out of member state and restricts an actual conflicting child age", async () => {
  const w = new Mini([{ id: "ana", name: "Ana", age: 32, area: "Williamsburg" }]);
  await w.say("ana", "Tengo 5 años de experiencia");
  expect(w.net.exportState().members.find(m => m.id === "ana")).toMatchObject({ age: 32, minor: false });
  await w.say("ana", "Tengo cinco años de experiencia y tengo once años de edad");
  expect(w.net.exportState().members.find(m => m.id === "ana")).toMatchObject({ minor: true, ageConflict: true });
});

it("never uses professional experience to supply adult evidence", () => {
  const duration = "tengo 35 años de experiencia";
  expect(parseAdult18PlusAnswer(duration)).toBe(false);
  expect(extractLoveProfile([duration]).age).toBeUndefined();
  expect(parseAdult18PlusAnswer("Tengo 35 años de edad")).toBe(true);
  expect(extractLoveProfile(["Tengo 35 años de edad"]).age?.value).toBe(35);
});
