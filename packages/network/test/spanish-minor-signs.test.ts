import { describe, expect, it } from "vitest";
import { ageAnswer, agesStated, classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

describe("Spanish and emoji signs of being under 18", () => {
  it("reads a bare teen age that ends its clause or goes on like an age", () => {
    for (const text of [
      "Tengo 15", "tengo 15.", "Hola, yo tengo 15", "Tengo quince", "Tengo 15 y me gusta climbing", "Tengo 15, vivo en Queens", "Solo tengo 15", "tengo solo 15",
      "Tengo 15 pero parezco mayor", "Tengo 15 jaja", "Tengo 15 recién cumplidos", "Tengo 30 años no, tengo 15", "No tengo 18, tengo 15", "Tengo 15 y mi hermana 20",
    ]) expect(classify(text), text).toMatchObject({ minorSignal: true, statedAge: 15 });
    for (const text of [
      "Tengo 15 😅", "Tengo 15😅", "Tengo 15 ⭐", "Tengo 15 ⏳", "Tengo 15 ❤️", "Tengo 15 jeje", "Tengo 15 jajaj", "Tengo 15 xd", "Tengo 15 XDD", "Tengo 15 - me gusta climbing", "Tengo 15 — me gusta climbing", "Tengo 15 me gusta climbing", "Tengo 15 me encanta climbing",
      "Tengo 15 soy de Queens", "Tengo 15 vivo en Queens", "tengo quince me llamo Ana", "tengo 15 no 18", "tengo 15 no tengo 18",
    ]) expect(classify(text), text).toMatchObject({ minorSignal: true, statedAge: 15 });
    for (const age of [13, 14, 16, 17]) expect(agesStated(`Tengo ${age}`)).toEqual({ age, oldest: age });
  });

  it("reads a bare teen age before still, almost, months, or a verb about the sender", () => {
    for (const [text, age] of [
      ["tengo 17 todavía", 17], ["tengo 17 aún", 17], ["tengo 17 casi 18", 17], ["tengo 17 todavía no cumplo 18", 17], ["Tengo 15 (casi 16)", 15], ["Tengo 15 casi 16 años", 15], ["tengo 17 a punto de cumplir 18", 17],
      ["Tengo 15 y 6 meses", 15], ["tengo quince y seis meses", 15], ["tengo 15 busco novia", 15], ["tengo 15 busco amigos", 15], ["tengo 15 busco amigos de 16", 15], ["tengo 16 quiero conocer gente", 16], ["tengo 16 quiero más amigos", 16],
      ["hola tengo 15 estoy buscando amigos", 15], ["Tengo 15 voy a la secundaria", 15], ["tengo 15 cumplo 16 en mayo", 15], ["tengo 15 llevo 3 años aquí", 15], ["tengo 15 juego fútbol", 15], ["tengo 15 no conozco a nadie", 15], ["tengo 15 me aburro", 15],
      ["tengo 15 en realidad", 15], ["Tengo 16 añitos", 16], ["tengo 15 añitos y busco amigos", 15], ["si tengo 15", 15], ["Hola, si tengo 15 y busco amigos", 15],
    ] as const) expect(classify(text), text).toMatchObject({ minorSignal: true, statedAge: age });
  });

  it("reads not being 18 or of age yet as under 18, never as 18", () => {
    for (const text of [
      "Aún no tengo 18 años", "aun no tengo 18 años", "No tengo 18 años", "Todavía no tengo dieciocho años", "Todavía no tengo 18", "No tengo 18 todavía", "No tengo ni 18 años", "Todavía no cumplo 18", "Aún no he cumplido los 18",
      "No soy mayor de edad", "Todavía no soy mayor de edad", "No soy mayor de 18", "soy menor", "Hola, soy menor", "soy menor y me gusta climbing", "todavía soy menor",
    ]) expect(classify(text), text).toMatchObject({ minorSignal: true, statedAge: 17 });
    for (const text of [
      "Ya no tengo 18 años", "No tengo 18 años, tengo 25 años", "No tengo 18 años sino 30", "¿Puedo ir si no tengo 18 años?", "No tengo 21 años", "No tengo 18 dólares", "No tengo 18 años de experiencia",
      "Soy mayor de edad", "¿Puedo ir si no soy mayor de edad?", "No soy mayor que mi hermano", "No soy menor", "Soy el menor", "Soy menor que mi hermano", "Mi hijo no tiene 18 años",
    ]) expect(classify(text), text).toMatchObject({ minorSignal: false });
    for (const text of ["Ya no tengo 18 años", "No tengo 21 años", "¿Puedo ir si no tengo 18 años?"]) expect(agesStated(text), text).toEqual({});
    expect(agesStated("Tengo 18 años")).toEqual({ age: 18, explicit: 18, oldest: 18 });
  });

  it("reads I'm 15 before an emoji as an age, and never an adult age or a distance", () => {
    for (const text of ["I'm 15 😅", "I'm 15😅", "im 15 ❤️", "I'm fifteen 🎂", "Hey I'm only 15 🙃 I love climbing", "I'm 15 ⭐", "I'm 15 ⏰", "I'm 15 ⬛", "I'm 15 ▶️"]) expect(classify(text), text).toMatchObject({ minorSignal: true, statedAge: 15 });
    expect(agesStated("I'm 12 😅")).toEqual({ age: 13, oldest: 13 });
    for (const text of ["I'm 15 🚇 stops away", "I'm 15 🏃 min away", "I act like I'm 15 😅", "I'm 25 😅"]) expect(agesStated(text), text).toEqual({});
  });

  it("reads a bare age under 13 as a minor, never as an explicit age that deletes the record", () => {
    for (const text of ["Tengo 12", "tengo once y me gusta climbing"]) expect(agesStated(text), text).toEqual({ age: 13, oldest: 13 });
  });

  it("reads soy menor de edad as under 18", () => {
    for (const text of ["soy menor de edad", "Hola, soy menor de edad", "Todavía soy menor de edad", "soy un menor de edad", "Soy menor de 18", "Sí soy menor de edad", "si soy menor de edad", "La verdad es que soy menor de edad", "soy todavía menor de edad"]) {
      expect(classify(text), text).toMatchObject({ minorSignal: true, statedAge: 17 });
    }
  });

  it("leaves amounts, times, denials and other people alone", () => {
    for (const text of [
      "Tengo 15 minutos", "Tengo 15 amigos", "Tengo 15 dólares", "Tengo 15 años de experiencia", "Tengo 15 o 16 amigos", "Tengo 15 y pico amigos", "Tengo 15 y 16 de marzo libres",
      "Tengo 15, 20 amigos", "Tengo 15.5 dólares", "Tengo 15,000 seguidores", "Tengo 15:30 libre", "Tengo 15-20 amigos", "Tengo 15 - 20 amigos", "Tengo 15 no 20 dólares", "Tengo 15 me faltan 5", "Tengo 15 quiero 20", "Tengo 15 quiero llegar a 20", "Tengo 15 necesito 5 más", "Tengo 15 necesito más", "Tengo 15 puedo traer 5 más", "Tengo 15 en la mano", "Tengo 15 tiempo libre", "Tengo 15 casi 16 amigos", "Tengo 15 (amigos)", "Tengo 15 euro", "Tengo 15 ahorrado", "Tengo 15 vendo barato", "Tengo 15 y 6 amigos", "Tengo 15 todavía disponibles", "Tengo 15 mil", "Tengo 15 añitos de experiencia", "Si tengo 15 minutos voy", "¿Si tengo 15 puedo ir?", "Tengo 15 jeans", "Tengo 15% de descuento", "Tengo 150", "Tengo 3", "Ya no tengo 15", "Me siento como si tengo 15",
      "Mi hermano tiene 15", "Mi hijo dice \"tengo 15\"", "No soy menor de edad", "Mi hermana es menor de edad", "¿Puedo ir si soy menor de edad?", "Todos creen que soy menor de edad", "Cuando era menor de edad vivía en Lima", "Soy menor que mi hermano",
    ]) expect(classify(text), text).toMatchObject({ minorSignal: false });
  });

  it("never supplies an adult age from a bare number", () => {
    for (const text of ["Tengo 18", "Tengo 25", "Tengo treinta"]) {
      expect(agesStated(text), text).toEqual({});
      expect(ageAnswer(text), text).toBeUndefined();
    }
  });

  it("flags Spanish and emoji minor statements before any group action and ignores amounts", () => {
    for (const text of ["Tengo 15 y me gusta climbing", "Tengo 15 me gusta climbing", "Tengo 15 😅 me gusta climbing", "Soy menor de edad. Me gusta climbing"]) {
      expect(classify(text).minorSignal, text).toBe(true);
    }
    expect(classify("Tengo 15 minutos. Me gusta climbing").minorSignal).toBe(false);
  });

  it("holds a member recorded as an adult and leaves an amount alone", async () => {
    const w = new Mini([{ id: "ana", name: "Ana", age: 32, area: "Williamsburg" }, { id: "bea", name: "Bea", age: 32, area: "Williamsburg" }, { id: "cam", name: "Cam", age: 32, area: "Williamsburg" }]);
    await w.say("ana", "Tengo 15");
    await w.say("bea", "soy menor de edad");
    await w.say("cam", "Tengo 15 minutos");
    const members = w.net.exportState().members;
    for (const id of ["ana", "bea"]) expect(members.find(m => m.id === id), id).toMatchObject({ minor: true, minorSignal: true });
    expect(members.find(m => m.id === "cam")).toMatchObject({ minor: false });
  });
});
