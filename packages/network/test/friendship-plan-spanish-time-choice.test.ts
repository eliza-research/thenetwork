import { describe, expect, it } from "vitest";
import { parseFriendshipPlanTimeReply } from "../src/friendship-plan-time-choice.ts";

// Offered: a = Saturday Oct 10 2026 7pm EDT, b = Sunday Oct 11 2026 7pm EDT;
// now is Friday Oct 9 2026 10:00 EDT, so "mañana" is Saturday.
const ctx = { now: Date.UTC(2026, 9, 9, 14, 0), tz: "America/New_York" };
const offered = [
  { key: "a", start: Date.UTC(2026, 9, 10, 23), end: Date.UTC(2026, 9, 11, 1), label: "Saturday 7pm" },
  { key: "b", start: Date.UTC(2026, 9, 11, 23), end: Date.UTC(2026, 9, 12, 1), label: "Sunday 7pm" },
];
const single = [offered[0]!];
const keysOf = (picks: { start: number }[]) =>
  picks.map(pick => offered.find(option => option.start === pick.start)?.key);

describe("Spanish friendship-plan time-choice answers", () => {
  it("reads every Spanish pick, partial refusal, either/both answer, whole-offer refusal and bare yes/no from one table", () => {
    const cases: [string, boolean, string, string[]][] = [
      ["el sábado funciona", false, "yes", ["a"]],
      ["el domingo funciona para mí", false, "yes", ["b"]],
      ["sábado funciona, domingo no", false, "yes", ["a"]],
      ["el sábado no funciona, el domingo funciona", false, "yes", ["b"]],
      ["no puedo el sábado, pero el domingo puedo", false, "yes", ["b"]],
      ["puedo el domingo", false, "yes", ["b"]],
      ["puedo el sábado", false, "yes", ["a"]],
      ["el domingo no puedo, el sábado puedo", false, "yes", ["a"]],
      ["estoy libre el sábado", false, "yes", ["a"]],
      ["estoy ocupado el sábado, el domingo estoy libre", false, "yes", ["b"]],
      ["tengo un compromiso el domingo, el sábado funciona", false, "yes", ["a"]],
      ["prefiero el sábado", false, "yes", ["a"]],
      ["prefiero el domingo", false, "yes", ["b"]],
      ["el domingo es mejor para mí", false, "yes", ["b"]],
      ["mejor para mí es el sábado", false, "yes", ["a"]],
      ["quiero el sábado", false, "yes", ["a"]],
      ["la primera", false, "yes", ["a"]],
      ["la primera opción funciona", false, "yes", ["a"]],
      ["la segunda opción", false, "yes", ["b"]],
      ["segunda opción funciona para mí", false, "yes", ["b"]],
      ["opción a", false, "yes", ["a"]],
      ["opción b funciona", false, "yes", ["b"]],
      ["letra a, por favor", false, "yes", ["a"]],
      ["el sábado y el domingo funcionan", false, "yes", ["a","b"]],
      ["sábado o domingo, me da igual", false, "yes", ["a","b"]],
      ["me da igual", false, "yes", ["a","b"]],
      ["cualquiera funciona", false, "yes", ["a","b"]],
      ["cualquier horario funciona para mí", false, "yes", ["a","b"]],
      ["los dos funcionan", false, "yes", ["a","b"]],
      ["ambos funcionan", false, "yes", ["a","b"]],
      ["puede ser cualquiera", false, "yes", ["a","b"]],
      ["sí, el sábado funciona", false, "yes", ["a"]],
      ["claro, el domingo funciona", false, "yes", ["b"]],
      ["mañana funciona", false, "yes", ["a"]],
      ["mañana a las siete funciona", false, "yes", ["a"]],
      ["el sábado a las 19:00 funciona", false, "yes", ["a"]],
      ["el domingo a las 19 funciona", false, "yes", ["b"]],
      ["el sábado a las siete de la noche funciona", false, "yes", ["a"]],
      ["el sábado está bien", false, "yes", ["a"]],
      ["el domingo me viene bien", false, "yes", ["b"]],
      ["me viene bien el sábado", false, "yes", ["a"]],
      ["el sábado no me viene bien, el domingo sí", false, "yes", ["b"]],
      ["para mí el sábado funciona", false, "yes", ["a"]],
      ["el sábado me va bien", false, "yes", ["a"]],
      ["todos funcionan", false, "yes", ["a","b"]],
      ["cualquier día funciona", false, "yes", ["a","b"]],
      ["la tercera no, la primera sí", false, "yes", ["a"]],
      ["ninguna de esas opciones funciona", false, "no", []],
      ["ninguno de esos horarios funciona para mí", false, "no", []],
      ["ninguna de las opciones funciona", false, "no", []],
      ["ninguna funciona", false, "no", []],
      ["ninguno funciona para mí", false, "no", []],
      ["no funciona ninguna", false, "no", []],
      ["ni uno ni otro", false, "no", []],
      ["ninguno de los dos", false, "no", []],
      ["esos horarios no funcionan", false, "no", []],
      ["esas opciones no funcionan para mí", false, "no", []],
      ["los dos no funcionan", false, "no", []],
      ["ambos no funcionan", false, "no", []],
      ["no son esos horarios", false, "no", []],
      ["perdón, ninguna de esas opciones funciona", false, "no", []],
      ["sí, pero ninguna de esas opciones funciona", false, "no", []],
      ["gracias, pero ninguno de esos horarios funciona", false, "no", []],
      ["ninguna me viene bien", false, "no", []],
      ["ningún horario me viene bien", false, "no", []],
      ["sí", true, "yes", ["a"]],
      ["claro que sí", true, "yes", ["a"]],
      ["claro", true, "yes", ["a"]],
      ["vale", true, "yes", ["a"]],
      ["perfecto", true, "yes", ["a"]],
      ["genial", true, "yes", ["a"]],
      ["de acuerdo", true, "yes", ["a"]],
      ["trato hecho", true, "yes", ["a"]],
      ["me apunto", true, "yes", ["a"]],
      ["acepto", true, "yes", ["a"]],
      ["por supuesto", true, "yes", ["a"]],
      ["está bien", true, "yes", ["a"]],
      ["me viene bien", true, "yes", ["a"]],
      ["funciona para mí", true, "yes", ["a"]],
      ["para mí funciona", true, "yes", ["a"]],
      ["sí, por favor", true, "yes", ["a"]],
      ["el sábado funciona", true, "yes", ["a"]],
      ["puedo el sábado", true, "yes", ["a"]],
      ["cuenta conmigo", true, "yes", ["a"]],
      ["no", true, "no", []],
      ["no puedo", true, "no", []],
      ["no me viene bien", true, "no", []],
      ["no quiero", true, "no", []],
      ["paso", true, "no", []],
      ["esta vez no", true, "no", []],
      ["por desgracia no", true, "no", []],
      ["ni hablar", true, "no", []],
      ["imposible", true, "no", []],
      ["no, gracias", true, "no", []],
      ["gracias, pero no", true, "no", []],
      ["no va a poder ser", true, "no", []],
      ["quizás el sábado", false, "unclear", []],
      ["tal vez el domingo", false, "unclear", []],
      ["no sé, necesito verlo", false, "unclear", []],
      ["necesito confirmar el sábado", false, "unclear", []],
      ["depende del sábado", false, "unclear", []],
      ["déjame ver y te digo", false, "unclear", []],
      ["el sábado funciona si no llueve", false, "unclear", []],
      ["si llueve, el domingo funciona", false, "unclear", []],
      ["solo si es el sábado", false, "unclear", []],
      ["el sábado solo si quieres", false, "unclear", []],
      ["si el sábado funciona, te digo", false, "unclear", []],
      ["¿qué tal el lunes?", false, "unclear", []],
      ["¿y otro día?", false, "unclear", []],
      ["la semana que viene funciona mejor", false, "unclear", []],
      ["él prefiere el sábado", false, "unclear", []],
      ["ella puede el domingo", false, "unclear", []],
      ["mi hermana quiere el sábado", false, "unclear", []],
      ["mi amigo puede el sábado, él prefiere el domingo", false, "unclear", []],
      ["el sábado pasado funcionó", false, "unclear", []],
      ["ayer el sábado funcionaba para mí", false, "unclear", []],
      ["la primera opción del menú funciona", false, "unclear", []],
      ["el coche funciona el sábado", false, "unclear", []],
      ["la reunión es el sábado a las siete", false, "unclear", []],
      ["el sábado es mi cumpleaños", false, "unclear", []],
      ["¿puedes el sábado?", false, "unclear", []],
      ["¿a qué hora es el sábado?", false, "unclear", []],
      ["¿dónde es el sábado?", false, "unclear", []],
      ["gracias por el mensaje", false, "unclear", []],
      ["sí, gracias por el mensaje", false, "unclear", []],
      ["el sábado no funciona", false, "unclear", []],
      ["no puedo el sábado", false, "unclear", []],
      ["el sábado tengo que trabajar", false, "unclear", []],
      ["trabajo el sábado", false, "unclear", []],
      ["el sábado estoy de viaje", false, "unclear", []],
      ["Saturday works", false, "yes", ["a"]],
      ["Saturday doesn't work, Sunday does", false, "yes", ["b"]],
      ["both work", false, "yes", ["a","b"]],
      ["either works", false, "yes", ["a","b"]],
      ["the first", false, "yes", ["a"]],
      ["option b", false, "yes", ["b"]],
      ["neither", false, "no", []],
      ["none of those work", false, "no", []],
      ["not these times", false, "no", []],
      ["maybe Saturday", false, "unclear", []],
    ];
    for (const [body, isSingle, answer, want] of cases) {
      const reply = parseFriendshipPlanTimeReply(body, isSingle ? single : offered, ctx);
      expect(reply.answer, body).toBe(answer);
      expect(keysOf(reply.picks), body).toEqual(want);
    }
  });

  it("keeps explicit am/pm, 24-hour, half-hour, midnight and ordinal readings", () => {
    const slot = (key: string, hour: number, label: string, minute = 0) => {
      const start = Date.UTC(2026, 9, 10, hour, minute);
      return { key, label, start, end: start + 1800000 };
    };
    const morning = slot("a", 7, "Saturday 7am");
    const evening = slot("b", 19, "Saturday 7pm");
    const halfPast = slot("c", 19, "Saturday 7:30pm", 30);
    const pick = (s: { start: number; end: number }) => ({ answer: "yes", picks: [{ start: s.start, end: s.end }] });
    for (const body of ["EL SÁBADO A LAS 07:00 FUNCIONA", "sabado a las 07h funciona",
      "el sábado a las 7 de la mañana funciona", "el sábado a las siete de la mañana funciona"]) {
      expect(parseFriendshipPlanTimeReply(body, [morning, evening], ctx), body).toEqual(pick(morning));
    }
    expect(parseFriendshipPlanTimeReply("el sábado a las siete y media funciona", [evening, halfPast], ctx)).toEqual(pick(halfPast));
    expect(parseFriendshipPlanTimeReply("el sábado a las 7 y media de la noche funciona", [evening, halfPast], ctx)).toEqual(pick(halfPast));
    const midnight = slot("a", 0, "Saturday 12am");
    const noon = slot("b", 12, "Saturday 12pm");
    for (const body of ["el sábado a las doce de la noche funciona", "el sábado a las 12 de la noche funciona"]) {
      expect(parseFriendshipPlanTimeReply(body, [midnight, noon], ctx), body).toEqual(pick(midnight));
    }
    expect(parseFriendshipPlanTimeReply("el sábado a las doce de la tarde funciona", [midnight, noon], ctx)).toEqual(pick(noon));
    // A standalone ordinal picks the second Saturday slot; Monday is not a pick.
    expect(parseFriendshipPlanTimeReply("la segunda", [morning, evening], ctx)).toEqual(pick(evening));
    expect(parseFriendshipPlanTimeReply("el lunes funciona", [morning, evening], ctx).answer).not.toBe("yes");
  });
});
