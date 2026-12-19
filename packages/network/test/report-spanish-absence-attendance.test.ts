import { describe, expect, it } from "vitest";
import { absenceAboutDifferentPerson, attendanceAbsences, directFeedbackAbsence, groupFeedbackAbsence, reportKindOf } from "../src/reports.ts";

describe("Spanish absence statements in the attendance readers", () => {
  it("reads every Spanish counterpart absence as other, from one table", () => {
    const absent = [
 "él no vino",
 "ella no apareció",
 "mi cita no se presentó",
 "no vino",
 "nunca apareció",
 "jamás se presentó",
 "no llegó a la cita",
 "no asistió",
 "él no fue a la cita",
 "la persona que conocí no vino",
 "el chico no apareció",
 "la chica nunca llegó",
 "no ha venido",
 "todavía no ha aparecido",
 "aún no se ha presentado",
 "no ha llegado todavía",
 "sigue sin venir",
 "sigue sin aparecer",
 "continúa sin presentarse",
 "sigue sin llegar",
 "brilló por su ausencia",
 "faltó a la cita",
 "me dejó plantado",
 "me dejó plantada",
 "nos dejó plantados",
 "me dejó colgado",
 "me dejó tirada",
 "me dejó esperando",
 "me plantó",
 "esperé solo",
 "esperé sola en el café",
 "nadie vino",
 "nadie apareció",
 "no vino nadie",
 "no apareció nadie",
 "nadie se presentó",
 "carlos no vino",
 "carlos y ana no aparecieron",
 "mi hermano no vino",
 "no vino a la cita",
 "él no ha venido",
 "ella sigue sin aparecer",
 "perdón, él no vino",
 "todavía no vino",
 "sin duda él no vino",
 "sin duda faltó a la cita",
 "no solo faltó a la cita",
 "no se presentó a la reunión",
 "nunca vino",
 "tampoco vino",
    ];
    for (const text of absent) expect(attendanceAbsences(text), text).toEqual({ self: false, other: true });
  });

  it("reads every Spanish own absence as self, never as the counterpart's", () => {
    const absent = [
 "yo no fui",
 "yo no vine",
 "no fui",
 "no vine a la cita",
 "no asistí",
 "yo no asistí",
 "no pude ir",
 "no pude llegar",
 "no pude asistir",
 "no he podido ir",
 "tuve que cancelar",
 "no voy a poder ir",
 "no voy a poder llegar",
 "no podré asistir",
 "me fue imposible ir",
 "falté a la cita",
 "no me presenté",
 "cancelé la cita",
 "perdón, no pude ir",
 "nosotros no fuimos",
 "no fuimos",
 "yo no llegué a la cita",
 "no llegué a la cita",
 "lo siento, tuve que cancelar",
 "no pude presentarme",
    ];
    for (const text of absent) expect(attendanceAbsences(text), text).toEqual({ self: true, other: false });
    expect(reportKindOf("yo no fui")).toBe("other");
    expect(reportKindOf("él no vino")).toBe("no_show");
  });

  it("keeps Spanish denials, questions, conditions, late arrivals and honest reports as no absence", () => {
    const benign = [
 "él vino tarde pero vino",
 "llegó tarde",
 "no llegó a tiempo pero llegó",
 "no vino tarde, vino puntual",
 "no me dejó plantado",
 "nunca me dejó plantado",
 "jamás faltó a la cita",
 "no brilló por su ausencia",
 "nunca me plantó",
 "sí vino",
 "él sí apareció",
 "vino a la cita",
 "se presentó a tiempo",
 "¿no vino?",
 "¿él no apareció?",
 "si no viene, me voy",
 "en caso de que no aparezca, avísame",
 "no va a venir mañana",
 "él no viene los lunes",
 "en la película nadie vino",
 "en la serie ella no apareció",
 "no es verdad que no vino",
 "no es cierto que me dejó plantado",
 "fue una cita agradable",
 "no fue buena la cita",
 "ella no fue grosera",
 "mi coche no arranco",
 "el cafe estaba cerrado",
 "no pude dormir",
 "tuve que cancelar mi suscripción",
 "cancelé mi suscripción",
 "jamás me dejó esperando",
 "no es verdad que sigue sin venir",
 "nadie más llegó tarde",
 "nadie llegó tarde",
 "no llegó nadie tarde",
 "yo no llegué tarde",
 "no pude llegar a tiempo pero llegué",
 "me fue imposible llegar a tiempo, pero llegué",
 "no ha llegado tarde",
 "no faltó a la cita",
 "no solo no faltó a la cita",
 "no voy a poder dormir",
 "falté al trabajo ayer",
    ];
    for (const text of benign) expect(attendanceAbsences(text), text).toEqual({ self: false, other: false });
  });

  it("keeps the English attendance reading", () => {
    expect(attendanceAbsences("he never showed").other).toBe(true);
    expect(attendanceAbsences("i didn't show up").self).toBe(true);
    expect(attendanceAbsences("she stood me up").other).toBe(true);
  });

  it("reads a direct Spanish absence about the one counterpart", () => {
    expect(directFeedbackAbsence("nadie vino", []), "nadie vino").toBe(true);
    expect(directFeedbackAbsence("no vino", []), "no vino").toBe(true);
    expect(directFeedbackAbsence("él no vino", []), "él no vino").toBe(true);
    expect(directFeedbackAbsence("ella nunca apareció", []), "ella nunca apareció").toBe(true);
    expect(directFeedbackAbsence("mi cita no se presentó", []), "mi cita no se presentó").toBe(true);
    expect(directFeedbackAbsence("carlos no vino", ["Carlos"]), "carlos no vino").toBe(true);
    expect(directFeedbackAbsence("josé no apareció", ["José"]), "josé no apareció").toBe(true);
    expect(directFeedbackAbsence("me dejó plantado", []), "me dejó plantado").toBe(true);
    expect(directFeedbackAbsence("mi hermano no vino", []), "mi hermano no vino").toBe(false);
    expect(directFeedbackAbsence("yo no fui", []), "yo no fui").toBe(false);
    expect(directFeedbackAbsence("ana no vino", ["Carlos"]), "ana no vino").toBe(false);
    expect(directFeedbackAbsence("él vino tarde", []), "él vino tarde").toBe(false);
    expect(directFeedbackAbsence("¿él no vino?", []), "¿él no vino?").toBe(false);
    expect(directFeedbackAbsence("no me dejó plantado", []), "no me dejó plantado").toBe(false);
  });

  it("resolves named Spanish absences against the group roster", () => {
    expect(groupFeedbackAbsence("carlos no vino", [{"id":"c","names":["Carlos"]},{"id":"a","names":["Ana"]}]).sort(), "carlos no vino").toEqual(["c"]);
    expect(groupFeedbackAbsence("carlos y ana no aparecieron", [{"id":"c","names":["Carlos"]},{"id":"a","names":["Ana"]}]).sort(), "carlos y ana no aparecieron").toEqual(["a","c"]);
    expect(groupFeedbackAbsence("nadie más vino", [{"id":"c","names":["Carlos"]},{"id":"a","names":["Ana"]}]).sort(), "nadie más vino").toEqual(["a","c"]);
    expect(groupFeedbackAbsence("él no vino", [{"id":"c","names":["Carlos"]}]).sort(), "él no vino").toEqual([]);
    expect(groupFeedbackAbsence("nadie vino", [{"id":"c","names":["Carlos"]}]).sort(), "nadie vino").toEqual([]);
    expect(groupFeedbackAbsence("carlos vino tarde", [{"id":"c","names":["Carlos"]}]).sort(), "carlos vino tarde").toEqual([]);
    expect(groupFeedbackAbsence("nadie más llegó tarde", [{"id":"c","names":["Carlos"]},{"id":"a","names":["Ana"]}]).sort(), "nadie más llegó tarde").toEqual([]);
    expect(groupFeedbackAbsence("carlos no llegó, pero nadie más llegó tarde", [{"id":"c","names":["Carlos"]},{"id":"a","names":["Ana"]}]).sort(), "carlos no llegó, pero nadie más llegó tarde").toEqual(["c"]);
    expect(groupFeedbackAbsence("¿carlos no vino?", [{"id":"c","names":["Carlos"]}]).sort(), "¿carlos no vino?").toEqual([]);
  });

  it("tells a Spanish absence about someone else from one about the counterpart", () => {
    expect(absenceAboutDifferentPerson("mi hermano no vino", ["Carlos"], []), "mi hermano no vino").toBe(true);
    expect(absenceAboutDifferentPerson("mi conductor no apareció", ["Carlos"], []), "mi conductor no apareció").toBe(true);
    expect(absenceAboutDifferentPerson("ana no vino", ["Carlos"], ["Ana"]), "ana no vino").toBe(true);
    expect(absenceAboutDifferentPerson("él no vino", ["Carlos"], []), "él no vino").toBe(false);
    expect(absenceAboutDifferentPerson("mi cita no se presentó", ["Carlos"], []), "mi cita no se presentó").toBe(false);
    expect(absenceAboutDifferentPerson("carlos no vino", ["Carlos"], []), "carlos no vino").toBe(false);
    expect(absenceAboutDifferentPerson("yo no fui", ["Carlos"], []), "yo no fui").toBe(false);
    expect(absenceAboutDifferentPerson("no me dejó plantado", ["Carlos"], []), "no me dejó plantado").toBe(false);
  });
});
