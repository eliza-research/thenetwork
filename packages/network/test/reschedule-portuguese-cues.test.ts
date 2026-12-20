import { describe, expect, it } from "vitest";
import { parseNamedRescheduleRequest, parseNaturalReschedule } from "../src/rescheduling.ts";

// Friday Oct 9 2026, 10:00 EDT; the booked meeting is Saturday Oct 10, 18:00 EDT.
const NOW = Date.UTC(2026, 9, 9, 14, 0);
const ORIGINAL = Date.UTC(2026, 9, 10, 22, 0);
const opts = { nowMs: NOW, tz: "America/New_York", originalAt: ORIGINAL };

describe("Portuguese reschedule answers, from one table", () => {
  it("reads every Portuguese move request to the named day and time", () => {
    const cases: [string, number][] = [
    ["podemos remarcar para sexta às 7?",1791586800000],
    ["podemos remarcar para sexta às sete",1791586800000],
    ["podemos mudar a reunião para domingo às 6 da tarde?",1791756000000],
    ["preciso reagendar para amanhã às sete",1791673200000],
    ["podemos passar para a próxima sexta às 7?",1792191600000],
    ["podemos adiar até domingo?",1791756000000],
    ["remarca para segunda às 7",1791846000000],
    ["muda isso para hoje às 8",1791590400000],
    ["podemos remarcar para hoje à noite às 8?",1791590400000],
    ["troca a reunião para terça às sete e meia",1791934200000],
    ["podemos remarcar para quarta às sete e quinze?",1792019700000],
    ["muda a reunião para quinta às 19:00",1792105200000],
    ["muda a reunião para quinta às 19h",1792105200000],
    ["que tal domingo às 8?",1791763200000],
    ["o que você acha de segunda à tarde?",1791831600000],
    ["podemos fazer domingo à noite?",1791759600000],
    ["podemos fazer amanhã de manhã?",1791640800000],
    ["quero remarcar para domingo ao meio-dia",1791734400000],
    ["temos que remarcar para a sexta que vem às 7",1792191600000],
    ["podemos empurrar para sábado às 8 da noite?",1791676800000],
    ["transfere isso para domingo à uma da tarde",1791738000000],
    ["remarcar para domingo às 10 da manhã",1791727200000],
    ["podemos mudar isso para este domingo às 6?",1791756000000],
    ["por favor, muda a reunião para segunda às 6:30 da tarde",1791844200000],
    ["não posso sábado, podemos remarcar para domingo às 6?",1791756000000],
    ["podemos remarcar para sexta às sete e quarenta e cinco",1791589500000],
    ["podemos remarcar para sexta às sete e cinquenta",1791589800000],
    ["dá para remarcar para domingo às 6?",1791756000000],
    ["podemos remarcar pra domingo às 6?",1791756000000],
    ["vamos remarcar para segunda-feira às 7?",1791846000000],
    ["podemos remarcar para domingo às 18h30",1791757800000],
    ["podemos remarcar para sabado as 8 da noite",1791676800000],
    ["podemos remarcar para domingo se você quiser",1791756000000],
    ["você pode remarcar para domingo às 6?",1791756000000],
    ];
    for (const [text, proposedAt] of cases) {
      expect(parseNaturalReschedule(text, opts), text).toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt });
    }
  });

  it("reads a Portuguese named-day request against the booked roster", () => {
    const bookings = [{ meetingAt: ORIGINAL }, { meetingAt: Date.UTC(2026, 9, 11, 22, 0) }];
    const cases: [string, number, number][] = [
    ["muda a reunião de sábado para domingo às 6 da tarde",1791669600000,1791756000000],
    ["podemos mudar a reunião de domingo para segunda às 7?",1791756000000,1791846000000],
    ["troca o encontro de sábado para sexta às 7",1791669600000,1791586800000],
    ["reagenda a reunião de amanhã para domingo às 8",1791669600000,1791763200000],
    ];
    for (const [text, originalAt, proposedAt] of cases) {
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: "America/New_York", bookings }), text)
        .toEqual({ kind: "request", originalAt, proposedAt });
    }
  });

  it("reads every Portuguese relative shift", () => {
    const cases: [string, number][] = [
    ["podemos adiar uma hora?",1791673200000],
    ["atrasar duas horas",1791676800000],
    ["adiar meia hora",1791671400000],
    ["muda isso uma hora mais tarde",1791673200000],
    ["antecipa isso uma hora",1791666000000],
    ["podemos antecipar trinta minutos?",1791667800000],
    ["adiar quarenta e cinco minutos",1791672300000],
    ["adiar cinquenta minutos",1791672600000],
    ["adiar uma hora e meia",1791675000000],
    ["muda isso para uma hora mais cedo",1791666000000],
    ];
    for (const [text, proposedAt] of cases) {
      expect(parseNaturalReschedule(text, opts), text).toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt });
    }
  });

  it("reads Portuguese yes and no votes on an open offer", () => {
    const open = { ...opts, openRef: "abcdefghijklmnop" };
    for (const text of [
    "sim",
    "claro que sim",
    "perfeito",
    "pode ser",
    "funciona para mim",
    "para mim funciona",
    "combinado",
    "conta comigo",
    "sim, perfeito",
    "para mim está bom",
    "funciona pra mim",
    ]) expect(parseNaturalReschedule(text, open), text).toMatchObject({ kind: "vote", accepted: true });
    for (const text of [
    "não posso",
    "não consigo",
    "não funciona para mim",
    "para mim não funciona",
    "não dá",
    "deixa como está",
    "melhor o original",
    "passo",
    "não, obrigado",
    "não",
    ]) expect(parseNaturalReschedule(text, open), text).toMatchObject({ kind: "vote", accepted: false });
  });

  it("keeps Portuguese denials, conditions and moving something else as no request", () => {
    for (const text of [
    "não remarca para sexta",
    "nunca muda isso para domingo",
    "não quero remarcar para sexta",
    "se chover, remarcamos para sábado",
    "em caso de chuva, passamos para domingo",
    "podemos remarcar para sexta se chover",
    "não quero antecipar uma hora",
    "não podemos adiar uma hora mais tarde",
    "você pode mudar o carro na sexta?",
    "quero mudar de ideia na sexta",
    "remarcamos ontem para sexta",
    "quando é a reunião?",
    "quero mudar de casa no domingo",
    "troca a senha na sexta",
    "sexta às 7 funciona para mim",
    "a reunião é domingo às 6",
    "não posso sábado",
    "podemos nos encontrar sexta às 7?",
    "muda a mesa para domingo",
    "já remarquei para sexta",
    "ele vai remarcar para sexta",
    "ela quer mudar a reunião para domingo",
    "o voo foi remarcado para sexta",
    "minha irmã quer remarcar para sexta",
    ]) expect(parseNaturalReschedule(text, opts), text).toBeUndefined();
  });

  it("keeps the English reading", () => {
    expect(parseNaturalReschedule("change it to Sunday at 6pm", opts))
      .toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt: 1791756000000 });
    expect(parseNaturalReschedule("move it to Friday at 7", opts))
      .toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt: 1791586800000 });
    expect(parseNaturalReschedule("push it back an hour", opts))
      .toEqual({ kind: "request", originalAt: ORIGINAL, proposedAt: 1791673200000 });
    expect(parseNaturalReschedule("don't change it to Sunday at 6pm", opts)).toBeUndefined();
  });
});
