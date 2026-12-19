import { describe, expect, it } from "vitest";
import { parseNamedRescheduleRequest, parseNaturalReschedule } from "../src/rescheduling.ts";

// Friday Oct 9 2026, 10:00 EDT; the booked meeting is Saturday Oct 10, 18:00 EDT.
const NOW = Date.UTC(2026, 9, 9, 14, 0);
const ORIGINAL = Date.UTC(2026, 9, 10, 22, 0);
const opts = { nowMs: NOW, tz: "America/New_York", originalAt: ORIGINAL };

describe("Spanish reschedule answers, from one table", () => {
  it("reads every Spanish move request to the named day and time", () => {
    const cases: [string, number][] = [
    ["¿podemos moverlo al viernes a las 7?",1791586800000],
    ["podemos moverlo al viernes a las siete",1791586800000],
    ["¿podemos cambiar la cita para el domingo a las 6 de la tarde?",1791756000000],
    ["necesito reprogramar para mañana a las siete",1791673200000],
    ["¿lo pasamos para el próximo viernes a las 7?",1792191600000],
    ["¿podemos posponerlo hasta el domingo?",1791756000000],
    ["aplázalo al lunes a las 7",1791846000000],
    ["muévelo a hoy a las 8",1791590400000],
    ["¿podemos moverlo para esta noche a las 8?",1791590400000],
    ["cambia la cita al martes a las 7 y media",1791934200000],
    ["¿podemos moverlo al miércoles a las 7 y cuarto?",1792019700000],
    ["mueve la reunión al jueves a las 19:00",1792105200000],
    ["¿qué tal el domingo a las 8?",1791763200000],
    ["¿qué te parece el lunes por la tarde?",1791831600000],
    ["¿podemos hacerlo el domingo por la noche?",1791759600000],
    ["¿podemos hacerlo mañana por la mañana?",1791640800000],
    ["quiero moverlo al domingo al mediodía",1791734400000],
    ["hay que reprogramarlo para el viernes que viene a las 7",1792191600000],
    ["¿podemos correrlo al sábado a las 8 de la noche?",1791676800000],
    ["trasládalo al domingo a la una de la tarde",1791738000000],
    ["moverlo al domingo a las 10 de la mañana",1791727200000],
    ["¿podemos cambiarlo para este domingo a las 6?",1791756000000],
    ["por favor, mueve la cita al lunes a las 6:30 de la tarde",1791844200000],
    ["no puedo el sábado, ¿podemos moverlo al domingo a las 6?",1791756000000],
    ["podemos moverlo al viernes a las siete y cuarenta y cinco",1791589500000],
    ["podemos moverlo al viernes a las siete y cincuenta",1791589800000],
    ];
    for (const [text, proposedAt] of cases) {
      expect(parseNaturalReschedule(text, opts), text).toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt });
    }
  });

  it("reads a Spanish named-day request against the booked roster", () => {
    const bookings = [{ meetingAt: ORIGINAL }, { meetingAt: Date.UTC(2026, 9, 11, 22, 0) }];
    const cases: [string, number, number][] = [
    ["mueve la cita del sábado al domingo a las 6 de la tarde",1791669600000,1791756000000],
    ["¿podemos mover la reunión del domingo al lunes a las 7?",1791756000000,1791846000000],
    ["cambia el encuentro del sábado para el viernes a las 7",1791669600000,1791586800000],
    ["reprograma la cita de mañana para el domingo a las 8",1791669600000,1791763200000],
    ];
    for (const [text, originalAt, proposedAt] of cases) {
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: "America/New_York", bookings }), text)
        .toEqual({ kind: "request", originalAt, proposedAt });
    }
  });

  it("reads every Spanish relative shift", () => {
    const cases: [string, number][] = [
    ["¿podemos atrasarlo una hora?",1791673200000],
    ["retrasarlo dos horas",1791676800000],
    ["posponerlo media hora",1791671400000],
    ["muévelo una hora más tarde",1791673200000],
    ["adelántalo una hora",1791666000000],
    ["¿podemos adelantarlo treinta minutos?",1791667800000],
    ["atrasarlo cuarenta y cinco minutos",1791672300000],
    ["atrasarlo cincuenta minutos",1791672600000],
    ["atrasarlo una hora y media",1791675000000],
    ["cámbialo a una hora más temprano",1791666000000],
    ];
    for (const [text, proposedAt] of cases) {
      expect(parseNaturalReschedule(text, opts), text).toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt });
    }
  });

  it("reads Spanish yes and no votes on an open offer", () => {
    const open = { ...opts, openRef: "abcdefghijklmnop" };
    for (const text of [
    "sí",
    "claro que sí",
    "perfecto",
    "me funciona",
    "me viene bien",
    "de acuerdo",
    "cuenta conmigo",
    "sí, perfecto",
    "vale",
    "me va bien",
    ]) expect(parseNaturalReschedule(text, open), text).toMatchObject({ kind: "vote", accepted: true });
    for (const text of [
    "no puedo",
    "no me funciona",
    "no me viene bien",
    "déjalo como está",
    "mejor el original",
    "paso",
    "no, gracias",
    "déjala como está",
    ]) expect(parseNaturalReschedule(text, open), text).toMatchObject({ kind: "vote", accepted: false });
  });

  it("keeps Spanish denials, conditions and moving something else as no request", () => {
    for (const text of [
    "no lo muevas al viernes",
    "nunca lo cambies al domingo",
    "no quiero moverlo al viernes",
    "si llueve, lo movemos al sábado",
    "en caso de que llueva, lo pasamos al domingo",
    "podemos moverlo al viernes si llueve",
    "lo pasamos al domingo en caso de que llueva",
    "no quiero adelantarlo una hora",
    "no quiero retrasarlo una hora",
    "no quiero atrasarlo una hora",
    "no podemos moverlo una hora más tarde",
    "¿puedes mover el coche el viernes?",
    "quiero cambiar de opinión el viernes",
    "movimos la cita al viernes",
    "¿cuándo es la cita?",
    "quiero cambiar el lugar el domingo",
    "cambia la contraseña el viernes",
    "el viernes a las 7 me viene bien",
    "la cita es el domingo a las 6",
    "no puedo el sábado",
    "¿podemos vernos el viernes a las 7?",
    "mueve la mesa al domingo",
    ]) expect(parseNaturalReschedule(text, opts), text).toBeUndefined();
  });

  it("keeps the English reading", () => {
    expect(parseNaturalReschedule("change it to Sunday at 6pm", opts)?.proposedAt).toBe(1791756000000);
    expect(parseNaturalReschedule("move it to Friday at 7", opts)?.proposedAt).toBe(1791586800000);
    expect(parseNaturalReschedule("push it back an hour", opts)?.proposedAt).toBe(1791673200000);
    expect(parseNaturalReschedule("don't change it to Sunday at 6pm", opts)).toBeUndefined();
  });
});
