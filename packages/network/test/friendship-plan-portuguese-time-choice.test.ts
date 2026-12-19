import { describe, expect, it } from "vitest";
import { parseFriendshipPlanTimeReply } from "../src/friendship-plan-time-choice.ts";

// Offered: a = Saturday Oct 10 2026 7pm EDT, b = Sunday Oct 11 2026 7pm EDT;
// now is Friday Oct 9 2026 10:00 EDT, so "amanha" is Saturday.
const ctx = { now: Date.UTC(2026, 9, 9, 14, 0), tz: "America/New_York" };
const offered = [
  { key: "a", start: Date.UTC(2026, 9, 10, 23), end: Date.UTC(2026, 9, 11, 1), label: "Saturday 7pm" },
  { key: "b", start: Date.UTC(2026, 9, 11, 23), end: Date.UTC(2026, 9, 12, 1), label: "Sunday 7pm" },
];
const single = [offered[0]!];
const keysOf = (picks: { start: number }[]) =>
  picks.map(pick => offered.find(option => option.start === pick.start)?.key);

describe("Portuguese friendship-plan time-choice answers", () => {
  it("reads every Portuguese pick, partial refusal and either/both answer", () => {
    const cases: [string, string[]][] = [
      ["sábado funciona", ["a"]],
      ["domingo funciona para mim", ["b"]],
      ["sabado funciona, domingo nao", ["a"]],
      ["sábado não funciona, domingo funciona", ["b"]],
      ["não posso sábado, mas domingo posso", ["b"]],
      ["posso no domingo", ["b"]],
      ["consigo sábado", ["a"]],
      ["não consigo domingo, sábado consigo", ["a"]],
      ["estou livre sábado", ["a"]],
      ["estou ocupado sábado, domingo estou livre", ["b"]],
      ["tenho compromisso domingo, sábado funciona", ["a"]],
      ["prefiro sábado", ["a"]],
      ["prefiro domingo", ["b"]],
      ["domingo é melhor para mim", ["b"]],
      ["melhor para mim é sábado", ["a"]],
      ["quero sábado", ["a"]],
      ["a primeira", ["a"]],
      ["a primeira opção funciona", ["a"]],
      ["a segunda opção", ["b"]],
      ["segunda opção funciona para mim", ["b"]],
      ["opção a", ["a"]],
      ["opção b funciona", ["b"]],
      ["letra a, por favor", ["a"]],
      ["sábado e domingo funcionam", ["a","b"]],
      ["sábado ou domingo, tanto faz", ["a","b"]],
      ["tanto faz", ["a","b"]],
      ["qualquer um funciona", ["a","b"]],
      ["qualquer horário funciona para mim", ["a","b"]],
      ["os dois funcionam", ["a","b"]],
      ["ambas funcionam", ["a","b"]],
      ["pode ser qualquer um", ["a","b"]],
      ["sim, sábado funciona", ["a"]],
      ["claro, domingo funciona", ["b"]],
      ["amanhã funciona", ["a"]],
      ["amanhã às sete funciona", ["a"]],
      ["sábado às 19h funciona", ["a"]],
      ["domingo às 19:00 funciona", ["b"]],
      ["sábado às sete da noite funciona", ["a"]],
      ["sábado tá bom", ["a"]],
      ["domingo está bom para mim", ["b"]],
      ["para mim sábado funciona", ["a"]],
    ];
    for (const [body, want] of cases) {
      const reply = parseFriendshipPlanTimeReply(body, offered, ctx);
      expect(reply.answer, body).toBe("yes");
      expect(keysOf(reply.picks), body).toEqual(want);
    }
  });

  it("reads every Portuguese whole-offer refusal as no", () => {
    for (const body of [
      "nenhuma dessas opções funciona",
      "nenhum desses horários funciona para mim",
      "nenhuma das opções funciona",
      "nenhuma funciona",
      "nenhum funciona para mim",
      "não funciona nenhuma",
      "nem um nem outro",
      "nenhum dos dois",
      "esses horários não funcionam",
      "essas opções não funcionam para mim",
      "os dois não funcionam",
      "ambas não funcionam",
      "não são esses horários",
      "desculpa, nenhuma dessas opções funciona",
      "sim, mas nenhuma dessas opções funciona",
      "obrigado, mas nenhum desses horários funciona",
    ]) {
      expect(parseFriendshipPlanTimeReply(body, offered, ctx), body).toEqual({ answer: "no", picks: [] });
    }
  });

  it("reads a bare Portuguese yes or no on a single offered slot", () => {
    for (const body of [
      "sim",
      "claro que sim",
      "pode ser",
      "combinado",
      "fechado",
      "topo",
      "aceito",
      "quero sim",
      "vamos nessa",
      "beleza",
      "perfeito",
      "ótimo",
      "tá bom",
      "está bom",
      "funciona para mim",
      "para mim funciona",
      "com certeza",
      "sim, por favor",
      "sábado funciona",
      "posso sábado",
    ]) {
      const reply = parseFriendshipPlanTimeReply(body, single, ctx);
      expect(reply.answer, body).toBe("yes");
      expect(reply.picks, body).toHaveLength(1);
    }
    for (const body of [
      "não",
      "não posso",
      "não dá",
      "não consigo",
      "não quero",
      "passo",
      "desta vez não",
      "infelizmente não",
      "de jeito nenhum",
      "nem pensar",
      "impossível",
      "não, obrigado",
      "obrigado, mas não",
      "não vai dar",
    ]) {
      expect(parseFriendshipPlanTimeReply(body, single, ctx), body).toEqual({ answer: "no", picks: [] });
    }
  });

  it("keeps a hedge, condition, counter, third person, past or other-object answer unclear", () => {
    for (const body of [
      "talvez sábado",
      "quem sabe domingo",
      "não sei, preciso ver",
      "preciso confirmar sábado",
      "depende do sábado",
      "vou ver e te falo",
      "sábado funciona se não chover",
      "se chover, domingo funciona",
      "só se for sábado",
      "sábado só se você quiser",
      "que tal segunda?",
      "e outro dia?",
      "semana que vem funciona melhor",
      "ele prefere sábado",
      "ela pode domingo",
      "minha irmã quer sábado",
      "meu amigo pode sábado, ele prefere domingo",
      "sábado passado funcionou",
      "ontem sábado funcionava para mim",
      "a primeira opção do menu funciona",
      "o carro funciona sábado",
      "a reunião é sábado às sete",
      "sábado é meu aniversário",
      "você pode sábado?",
      "que horas é sábado?",
      "onde é no sábado?",
      "obrigado pela mensagem",
      "sim, obrigado pela mensagem",
      "sábado não funciona",
      "não posso sábado",
    ]) {
      expect(parseFriendshipPlanTimeReply(body, offered, ctx).answer, body).toBe("unclear");
    }
  });

  it("keeps the English answers reading the same", () => {
    const cases: [string, string, string[]][] = [
      ["Saturday works", "yes", ["a"]],
      ["Saturday doesn't work, Sunday does", "yes", ["b"]],
      ["both work", "yes", ["a","b"]],
      ["either works", "yes", ["a","b"]],
      ["the first", "yes", ["a"]],
      ["option b", "yes", ["b"]],
      ["neither", "no", []],
      ["none of those work", "no", []],
      ["not these times", "no", []],
      ["maybe Saturday", "unclear", []],
    ];
    for (const [body, answer, want] of cases) {
      const reply = parseFriendshipPlanTimeReply(body, offered, ctx);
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
    for (const body of ["SÁBADO ÀS 07:00 FUNCIONA", "sabado as 07h funciona", "Saturday at 7:00 am works",
      "sábado às 7 da manhã funciona", "sábado às sete da manhã funciona"]) {
      expect(parseFriendshipPlanTimeReply(body, [morning, evening], ctx), body).toEqual(pick(morning));
    }
    expect(parseFriendshipPlanTimeReply("sábado às sete e meia funciona", [evening, halfPast], ctx)).toEqual(pick(halfPast));
    expect(parseFriendshipPlanTimeReply("sábado às 7 e meia da noite funciona", [evening, halfPast], ctx)).toEqual(pick(halfPast));
    const midnight = slot("a", 0, "Saturday 12am");
    const noon = slot("b", 12, "Saturday 12pm");
    for (const body of ["sábado às doze da noite funciona", "sábado às 12 da noite funciona"]) {
      expect(parseFriendshipPlanTimeReply(body, [midnight, noon], ctx), body).toEqual(pick(midnight));
    }
    expect(parseFriendshipPlanTimeReply("sábado às doze da tarde funciona", [midnight, noon], ctx)).toEqual(pick(noon));
    // A standalone ordinal picks the second Saturday slot; segunda-feira stays Monday.
    expect(parseFriendshipPlanTimeReply("a segunda", [morning, evening], ctx)).toEqual(pick(evening));
    expect(parseFriendshipPlanTimeReply("segunda-feira funciona", [morning, evening], ctx).answer).not.toBe("yes");
  });
});
