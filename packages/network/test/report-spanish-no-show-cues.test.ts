import { expect, test } from "vitest";
import { checkInReport, reportKindOf } from "../src/reports.ts";

// A no-show report in Spanish names the same absence as its English equivalent;
// the reporter's own absence, a denial, arriving late and a rescheduled
// cancellation are not a no-show.
test("every Spanish no-show cue reads as no_show from one table", () => {
  expect(reportKindOf("no vino")).toBe("no_show");
  expect(reportKindOf("nunca vino")).toBe("no_show");
  expect(reportKindOf("él no vino")).toBe("no_show");
  expect(reportKindOf("ella nunca apareció")).toBe("no_show");
  expect(reportKindOf("no apareció")).toBe("no_show");
  expect(reportKindOf("no se presentó")).toBe("no_show");
  expect(reportKindOf("nunca se presentó")).toBe("no_show");
  expect(reportKindOf("no llegó")).toBe("no_show");
  expect(reportKindOf("nunca llegó")).toBe("no_show");
  expect(reportKindOf("ni apareció")).toBe("no_show");
  expect(reportKindOf("ni siquiera vino")).toBe("no_show");
  expect(reportKindOf("jamás apareció")).toBe("no_show");
  expect(reportKindOf("todavía no ha aparecido")).toBe("no_show");
  expect(reportKindOf("aún no ha llegado")).toBe("no_show");
  expect(reportKindOf("no ha venido")).toBe("no_show");
  expect(reportKindOf("no aparece por ningún lado")).toBe("no_show");
  expect(reportKindOf("no hay rastro de él")).toBe("no_show");
  expect(reportKindOf("no hay rastro de ella")).toBe("no_show");
  expect(reportKindOf("brilló por su ausencia")).toBe("no_show");
  expect(reportKindOf("faltó a la cita")).toBe("no_show");
  expect(reportKindOf("no se dignó a venir")).toBe("no_show");
  expect(reportKindOf("no asistió")).toBe("no_show");
  expect(reportKindOf("quedamos a las siete y no vino")).toBe("no_show");
  expect(reportKindOf("teníamos una cita y no apareció")).toBe("no_show");
  expect(reportKindOf("me dejó plantado")).toBe("no_show");
  expect(reportKindOf("me dejó plantada")).toBe("no_show");
  expect(reportKindOf("nos dejó plantados")).toBe("no_show");
  expect(reportKindOf("me plantó")).toBe("no_show");
  expect(reportKindOf("me dejó esperando")).toBe("no_show");
  expect(reportKindOf("me dejó colgado")).toBe("no_show");
  expect(reportKindOf("me dejó colgada")).toBe("no_show");
  expect(reportKindOf("me dejó tirada")).toBe("no_show");
  expect(reportKindOf("esperé sola")).toBe("no_show");
  expect(reportKindOf("esperé solo")).toBe("no_show");
  expect(reportKindOf("estuve esperando sola")).toBe("no_show");
  expect(reportKindOf("me quedé esperando solo")).toBe("no_show");
  expect(reportKindOf("me ghosteó")).toBe("no_show");
  expect(reportKindOf("me hizo ghosting")).toBe("no_show");
  expect(reportKindOf("desapareció")).toBe("no_show");
  expect(reportKindOf("desapareció sin decir nada")).toBe("no_show");
  expect(reportKindOf("dejó de responderme")).toBe("no_show");
  expect(reportKindOf("dejó de contestar")).toBe("no_show");
  expect(reportKindOf("dejó de escribirme")).toBe("no_show");
  expect(reportKindOf("nunca respondió")).toBe("no_show");
  expect(reportKindOf("no volvió a responder")).toBe("no_show");
  expect(reportKindOf("no volvió a escribir")).toBe("no_show");
  expect(reportKindOf("me dejó en visto")).toBe("no_show");
  expect(reportKindOf("ignoró mis mensajes")).toBe("no_show");
  expect(reportKindOf("no dio señales de vida")).toBe("no_show");
  expect(reportKindOf("canceló a última hora")).toBe("no_show");
  expect(reportKindOf("canceló la cita a última hora")).toBe("no_show");
  expect(reportKindOf("canceló en el último momento")).toBe("no_show");
  expect(reportKindOf("canceló justo antes")).toBe("no_show");
  expect(reportKindOf("canceló una hora antes")).toBe("no_show");
  expect(reportKindOf("canceló el mismo día")).toBe("no_show");
  expect(reportKindOf("me canceló")).toBe("no_show");
  expect(reportKindOf("canceló y nunca reprogramó")).toBe("no_show");
  expect(reportKindOf("canceló la cita y no reprogramó")).toBe("no_show");
  expect(reportKindOf("no aparecio")).toBe("no_show");
  expect(reportKindOf("me dejo plantado")).toBe("no_show");
  expect(reportKindOf("cancelo a ultima hora")).toBe("no_show");
  expect(reportKindOf("me ghosteo")).toBe("no_show");
  expect(reportKindOf("dejo de responderme")).toBe("no_show");
  expect(reportKindOf("nunca llego")).toBe("no_show");
  expect(reportKindOf("he never showed")).toBe("no_show");
  expect(reportKindOf("she didn't show up")).toBe("no_show");
  expect(reportKindOf("he stood me up")).toBe("no_show");
  expect(reportKindOf("ghosted me")).toBe("no_show");
  expect(reportKindOf("she couldn't make it")).toBe("no_show");
});

test("own absence, denials, late arrival and rescheduled cancellations stay other", () => {
  expect(reportKindOf("yo no fui")).toBe("other");
  expect(reportKindOf("no fui")).toBe("other");
  expect(reportKindOf("yo cancelé a última hora")).toBe("other");
  expect(reportKindOf("cancelé la cita")).toBe("other");
  expect(reportKindOf("yo no llegué")).toBe("other");
  expect(reportKindOf("nunca me dejó plantado")).toBe("other");
  expect(reportKindOf("no me ghosteó")).toBe("other");
  expect(reportKindOf("no desapareció")).toBe("other");
  expect(reportKindOf("él nunca canceló a última hora")).toBe("other");
  expect(reportKindOf("nunca dejó de responderme")).toBe("other");
  expect(reportKindOf("no me dejó esperando")).toBe("other");
  expect(reportKindOf("vino tarde pero vino")).toBe("other");
  expect(reportKindOf("llegó tarde pero llegó")).toBe("other");
  expect(reportKindOf("no llegó a tiempo")).toBe("other");
  expect(reportKindOf("sí vino")).toBe("other");
  expect(reportKindOf("al final apareció")).toBe("other");
  expect(reportKindOf("llegó veinte minutos tarde")).toBe("other");
  expect(reportKindOf("vino a tiempo")).toBe("other");
  expect(reportKindOf("canceló a última hora pero reprogramamos y nos vimos")).toBe("other");
  expect(reportKindOf("me canceló pero quedamos otro día")).toBe("other");
  expect(reportKindOf("canceló justo antes pero nos vimos al día siguiente")).toBe("other");
  expect(reportKindOf("si no viene, me voy")).toBe("other");
  expect(reportKindOf("no vendrá mañana")).toBe("other");
  expect(reportKindOf("¿vienes mañana?")).toBe("other");
  expect(reportKindOf("va a cancelar la reserva del hotel")).toBe("other");
  expect(reportKindOf("fue muy amable")).toBe("other");
  expect(reportKindOf("la pasamos bien")).toBe("other");
  expect(reportKindOf("no es mi tipo")).toBe("other");
  expect(reportKindOf("todo bien")).toBe("other");
  expect(reportKindOf("respondió enseguida")).toBe("other");
  expect(reportKindOf("he arrived late but he came")).toBe("other");
  expect(reportKindOf("it was fine")).toBe("other");
});

// Coordinated negation carries across "ni": the second denied event is not
// affirmative, while a contrast or a negated arrival verb still is a no-show.
test("a coordinated denial does not become a no-show", () => {
  expect(reportKindOf("No me ghosteó ni me dejó plantada. La cita fue bien.")).toBe("other");
  expect(checkInReport("No me ghosteó ni me dejó plantada. La cita fue bien.")).toBeUndefined();
  expect(reportKindOf("NO ME GHOSTEO NI ME DEJO PLANTADA.")).toBe("other");
  expect(reportKindOf("Nunca desapareció ni dejó de responderme.")).toBe("other");
  expect(reportKindOf("Ni me ghosteó ni me dejó plantada.")).toBe("other");
  expect(reportKindOf("No me ghosteó ni tampoco me dejó plantada.")).toBe("other");
  expect(reportKindOf("No me canceló ni me dejó plantada.")).toBe("other");
  expect(reportKindOf("No me ghosteó ni me canceló.")).toBe("other");
  expect(reportKindOf("Jamás me dejó plantada ni desapareció.")).toBe("other");
  // Positive controls: contrast, conjunction and negated arrival stay no_show.
  expect(reportKindOf("Ni siquiera vino.")).toBe("no_show");
  expect(reportKindOf("No me ghosteó, pero me dejó plantada.")).toBe("no_show");
  expect(reportKindOf("Me ghosteó y me dejó plantada.")).toBe("no_show");
  expect(reportKindOf("No me ghosteó y me dejó plantada.")).toBe("no_show");
  expect(reportKindOf("No vino ni apareció.")).toBe("no_show");
  expect(reportKindOf("Nos dejó\nplantadas.")).toBe("no_show");
});

// "No llegó tarde" says the date arrived on time; a reschedule counts in the
// third person too, and a denied reschedule does not excuse a cancellation.
test("punctual arrival and reschedule polarity stay other or no_show as said", () => {
  expect(reportKindOf("No llegó.")).toBe("no_show");
  expect(reportKindOf("No llegó tarde, llegó puntual.")).toBe("other");
  expect(checkInReport("No llegó tarde, llegó puntual.")).toBeUndefined();
  expect(reportKindOf("No vino tarde, vino puntual.")).toBe("other");
  expect(reportKindOf("No llegó con retraso.")).toBe("other");
  expect(reportKindOf("No vino a tiempo, vino tarde.")).toBe("other");
  expect(reportKindOf("No llegó hasta las ocho.")).toBe("other");
  expect(reportKindOf("canceló a última hora pero reprogramó para el viernes")).toBe("other");
  expect(reportKindOf("canceló a última hora pero reagendó para el viernes")).toBe("other");
  expect(reportKindOf("me canceló pero lo dejó para otro día")).toBe("other");
  expect(reportKindOf("canceló a última hora pero quedó para otro día")).toBe("other");
  expect(reportKindOf("Me canceló a última hora y reprogramamos.")).toBe("other");
  expect(reportKindOf("Me canceló a última hora, no nos vimos, pero reprogramamos.")).toBe("other");
  expect(reportKindOf("Me canceló a última hora y no reprogramamos.")).toBe("no_show");
  expect(reportKindOf("me canceló y no nos vimos")).toBe("no_show");
  expect(reportKindOf("canceló a última hora ni reprogramó")).toBe("no_show");
});
