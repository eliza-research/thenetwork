import type { TimeOption } from "@thenetwork/core";
import { attention } from "@thenetwork/engine";
import {
  friendPlanEarliestCommon, friendPlanHasWindow, friendPlanOfferSlotAllowed, friendPlanProbeDeliveryPrefix, friendPlanReplyChoice,
  friendPlanReviewedWindowsValid, type FriendshipPlanWindow,
} from "@thenetwork/core/rules/friendshipPlanTimeChoice";
import { parseProbeReply } from "./classify.ts";

const KEYS = ["a", "b", "c"] as const;
const WHOLE_OFFER_REJECTION = /^(?:(?:sorry|thanks|thank you|yes|yeah|yep|sure|interested|i'?d love to|i would love to)[, ]+(?:but )?)?(?:neither(?: of (?:those|these|them)(?: (?:times|options|slots|days|dates))?| (?:one|option|time|slot|day|date))?(?: (?:really )?(?:works?|does)(?: for me)?| for me)?|none work|(?:those|these) (?:times |options |slots |days |dates )?don'?t work(?: for me)?|(?:both|all)(?: of (?:those|these|them)| the (?:times|options|slots|days|dates)| (?:two|three))? don'?t work(?: for me)?|not (?:those|these) times)(?:[, ]+(?:sorry|thanks|thank you))?[.! ]*$/;
/**
 * Portuguese time-choice answers, consolidated into one table. A member answering the
 * offered times in Portuguese ("sabado funciona, domingo nao", "nenhuma dessas opcoes
 * funciona", "tanto faz", "a primeira") used to fall through the English probe reader as
 * unclear, so the plan stalled and the member was asked again. Every Portuguese cue is
 * rewritten here to the canonical English shape parseProbeReply already reads, accents
 * optional, so picks, partial refusals, whole-offer refusals, hedges and counters keep
 * exactly the English semantics. Guards leave a third person choosing, a past choice or
 * a choice about something else (a menu, a car) untouched, so it stays unclear.
 */
const PT_TIME_CHOICE_GUARD =
  /\b(?:ontem|semana passada|mes passado|funcionou|podia|era melhor|menu|cardapio|carro|senha|ele|ela|eles|elas|minha irma|meu irmao|minha amiga|meu amigo|minha mae|meu pai|minha namorada|meu namorado)\b[^.!?;]*\b(?:funciona|funcionam|pode|podem|prefere|preferem|quer|querem|topa|aceita|vai|foi|era|podia)\b|\b(?:ontem|semana passada|funcionou)\b/;
const PT_DAY = "(?:segunda(?:-feira)?|terca(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|sabado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday|the first|the second|the third)";
const PT_HOUR_WORDS: Record<string, number> = {
  uma: 1, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12,
};
const PT_TIME_CHOICE_TABLE: [RegExp, string][] = [
  // Whole-offer refusals first, before any single "nao funciona" can claim one slot.
  [/\b(?:nenhuma|nenhum) (?:dessas|desses|destas|destes|das|dos) (?:opcoes|horarios|dias|datas|vezes)\b[^.!?;]*?\b(?:funciona|funcionam|da|serve|servem)\b/g, "none of those work"],
  [/\b(?:nenhuma|nenhum) (?:opcao|horario|dia|data) (?:funciona|da|serve)\b/g, "none of those work"],
  [/\b(?:nenhuma|nenhum) (?:funciona|da|serve)(?: para mim| pra mim)?\b/g, "none of those work"],
  [/\bnao (?:funciona|da|serve) (?:nenhuma|nenhum|nada)\b/g, "none of those work"],
  [/\bnem (?:um|uma) nem (?:outro|outra)\b/g, "neither"],
  [/\bnenhum dos (?:dois|tres)\b/g, "neither"],
  [/\b(?:esses|estas|essas|estes) (?:horarios|opcoes|dias|datas) nao (?:funcionam|dao|servem)\b/g, "those times don't work"],
  [/\b(?:os dois|as duas|ambos|ambas|todos|todas) nao (?:funcionam|dao|servem)\b/g, "both don't work"],
  [/\bnao sao esses horarios\b/g, "not these times"],
  // Either / both / any.
  [/\b(?:tanto faz|qualquer (?:um|uma|horario|opcao|dia) (?:funciona|da|serve|esta bom|ta bom)|pode ser qualquer (?:um|uma|horario|opcao)|qualquer um serve)\b/g, "either works"],
  [/\b(?:os dois|as duas|ambos|ambas) (?:funcionam|dao|servem|esta bom|ta bom)\b/g, "both work"],
  [/\b(?:todos|todas) (?:funcionam|dao|servem)\b/g, "all work"],
  [/\bqualquer horario\b/g, "any time"],
  // Ordinals and option letters, before "segunda" can read as Monday.
  [/\b(?:a )?primeira(?: (?:opcao|vez|data))?\b/g, "the first"],
  [/\b(?:a )?segunda opcao\b/g, "the second"],
  // A standalone "a segunda" is the second offered slot, not Monday; "segunda-feira" and a
  // bare "segunda" keep reading as Monday below.
  [/\ba segunda\b(?!-feira)/g, "the second"],
  [/\b(?:a )?terceira(?: (?:opcao|vez|data))?\b/g, "the third"],
  [/\bopcao ([abc])\b/g, "option $1"],
  [/\bletra ([abc])\b/g, "option $1"],
  // Days and relative days.
  [/\bhoje a noite\b/g, "tonight"],
  [/\bsegunda(?:-feira)?\b/g, "monday"],
  [/\bterca(?:-feira)?\b/g, "tuesday"],
  [/\bquarta(?:-feira)?\b/g, "wednesday"],
  [/\bquinta(?:-feira)?\b/g, "thursday"],
  [/\bsexta(?:-feira)?\b/g, "friday"],
  [/\bsabado\b/g, "saturday"],
  [/\bdomingo\b/g, "sunday"],
  [/\bamanha\b/g, "tomorrow"],
  [/\bhoje\b/g, "today"],
  [/\bsemana que vem\b/g, "next week"],
  [/\bproxima semana\b/g, "next week"],
  [/\bfim de semana\b/g, "weekend"],
  // Clock words: "as sete", "as 19h", "19:00", dayparts. Evening is the plan default,
  // exactly as the reschedule reader reads a bare hour.
  // Twelve at night is midnight, and "e meia" keeps its half hour in both dayparts.
  [/\b(?:as|a) doze e meia (?:da noite|de noite)\b/g, "at 12:30am"],
  [/\b(?:as|a) doze (?:da noite|de noite)\b/g, "at 12am"],
  [/\b(?:as|a) (uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze) e meia (?:da manha|de manha)\b/g, "at $1:30am"],
  [/\b(?:as|a) (uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze) e meia(?: da tarde| da noite| de noite)?\b/g, "at $1:30pm"],
  [/\b(?:as|a) (uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze) (?:da manha|de manha)\b/g, "at $1am"],
  [/\b(?:as|a) (uma|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)(?: da tarde| da noite| de noite)?\b/g, "at $1pm"],
  [/\bde manha\b/g, "morning"],
  [/\ba tarde\b/g, "afternoon"],
  [/\ba noite\b/g, "evening"],
  [/\bao meio-dia\b/g, "at noon"],
  // Preference and availability naming one slot.
  [new RegExp(String.raw`\bprefiro (?:o |a )?(${PT_DAY})\b`, "g"), "$1 works for me"],
  [new RegExp(String.raw`\bmelhor para mim (?:e )?(?:o |a )?(${PT_DAY})\b`, "g"), "$1 works for me"],
  [new RegExp(String.raw`\b(${PT_DAY}) (?:e|seria) melhor(?: para mim| pra mim)?\b`, "g"), "$1 is better"],
  [new RegExp(String.raw`\bquero (?:o |a )?(${PT_DAY})\b`, "g"), "$1 works for me"],
  [new RegExp(String.raw`\bnao posso (?:no |na |em )?(${PT_DAY})\b`, "g"), "can't do $1"],
  [new RegExp(String.raw`\bnao consigo (?:no |na |em )?(${PT_DAY})\b`, "g"), "can't do $1"],
  [new RegExp(String.raw`\bposso (?:no |na |em )?(${PT_DAY})\b`, "g"), "i can do $1"],
  [new RegExp(String.raw`\bconsigo (?:no |na |em )?(${PT_DAY})\b`, "g"), "i can do $1"],
  [new RegExp(String.raw`\bestou livre (?:no |na |em )?(${PT_DAY})\b`, "g"), "free $1"],
  [new RegExp(String.raw`\blivre (?:no |na |em )?(${PT_DAY})\b`, "g"), "free $1"],
  [new RegExp(String.raw`\bestou ocupad[oa] (?:no |na |em )?(${PT_DAY})\b`, "g"), "busy $1"],
  [new RegExp(String.raw`\btenho compromisso (?:no |na |em )?(${PT_DAY})\b`, "g"), "busy $1"],
  [new RegExp(String.raw`\b(${PT_DAY}) nao (?:funciona|da|serve)\b`, "g"), "$1 doesn't work"],
  [new RegExp(String.raw`\b(${PT_DAY}) (?:funciona|da|serve|esta bom|ta bom)\b`, "g"), "$1 works"],
  [new RegExp(String.raw`\b(${PT_DAY}) nao\b`, "g"), "$1 doesn't work"],
  [new RegExp(String.raw`\b(${PT_DAY}) (?:posso|consigo)\b`, "g"), "i can do $1"],
  [new RegExp(String.raw`\b(${PT_DAY}) estou livre\b`, "g"), "free $1"],
  [new RegExp(String.raw`\b(${PT_DAY}) estou ocupad[oa]\b`, "g"), "busy $1"],
  [new RegExp(String.raw`\b(?:no|na) (${PT_DAY})\b`, "g"), "$1"],
  [/\bnao funciona(?: para mim| pra mim)?\b/g, "doesn't work"],
  [/\bnao funcionam\b/g, "don't work"],
  [/\bfunciona para mim\b/g, "works for me"],
  [/\bpara mim funciona\b/g, "works for me"],
  [/\bpra mim funciona\b/g, "works for me"],
  [/\bfunciona\b/g, "works"],
  [/\bfuncionam\b/g, "work"],
  // Hedges, conditions and counters keep their English semantics.
  [/\b(?:talvez|quem sabe|nao sei|preciso (?:ver|confirmar|pensar)|vou (?:ver|confirmar|pensar)|deixa eu (?:ver|pensar)|depende)\b/g, "maybe"],
  [/\b(?:so se|apenas se|somente se|contanto que|desde que)\b/g, "only if"],
  [/\bse nao chover\b/g, "if it doesn't rain"],
  [/\bse chover\b/g, "if it rains"],
  [/\bse (?:voce|vc) quiser\b/g, "if you want"],
  [/\bque tal\b/g, "what about"],
  [/\bo que (?:voce|vc) acha de\b/g, "what about"],
  [/\boutro (?:dia|horario)\b/g, "another day"],
  [/\boutra (?:data|hora|opcao)\b/g, "another day"],
  // Bare yes / no on the offer.
  [/\b(?:claro que sim|com certeza|pode ser|combinado|fechado|topo|aceito|quero sim|vamos nessa|beleza|perfeito|otimo|esta bom|ta bom|ta otimo|para mim esta bom|pra mim esta bom|sim por favor|sim obrigad[oa])\b/g, "yes"],
  [/\bsim\b/g, "yes"],
  [/\b(?:nao posso|nao consigo|nao da|nao vai dar|nao quero|desta vez nao|dessa vez nao|infelizmente nao|de jeito nenhum|nem pensar|impossivel|passo|nao obrigad[oa]|obrigad[oa] mas nao)\b/g, "no"],
  [/\bnao\b/g, "no"],
  // Joiners, so a partial answer keeps both clauses.
  [/\bmas\b/g, "but"],
  [/\btambem\b/g, "too"],
  [/\bou\b/g, "or"],
  [/\bpara mim\b/g, "for me"],
  [/\bpra mim\b/g, "for me"],
  [/\bobrigad[oa]\b/g, "thanks"],
  [/\bpor favor\b/g, "please"],
  [/\bdesculpa\b/g, "sorry"],
];

function portugueseTimeChoiceText(body: string): string {
  const folded = body.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (PT_TIME_CHOICE_GUARD.test(folded)) return body;
  let text = ` ${folded.replace(/\s+/g, " ").trim()} `;
  // Numeric clocks before the word table: 19h / 19:00 / as 7 read as the offered hour.
  text = text.replace(/\b(as |a )?(\d{1,2})(?:h(\d{2})?|:(\d{2}))?( e meia)?( (?:da|de) (?:manha|tarde|noite)| ?[ap]m)?\b/g,
    (match, prefix: string | undefined, hour: string, hMin?: string, cMin?: string, meia?: string, daypart?: string) => {
      if (!prefix && hMin === undefined && cMin === undefined && !match.includes("h")) return match;
      const h = Number(hour);
      if (h > 23) return match;
      const minutes = hMin ?? cMin ?? (meia ? "30" : undefined);
      const shown = h % 12 === 0 ? 12 : h % 12;
      // An explicit am/pm or daypart wins; a clock form with minutes, an h-minutes form or a
      // leading zero reads as 24-hour; only a bare hour ("as 7", "7h") keeps the evening
      // default. Twelve at night is midnight.
      const suffix = daypart?.trim();
      const ampm = suffix === "am" || suffix === "pm" ? suffix
        : suffix?.endsWith("manha") ? "am"
        : suffix?.endsWith("noite") ? (h === 12 || h === 0 ? "am" : "pm")
        : suffix?.endsWith("tarde") ? "pm"
        : minutes !== undefined || hour.startsWith("0") || h === 0 ? (h < 12 ? "am" : "pm")
        : "pm";
      return `${shown}${minutes ? `:${minutes}` : ""}${ampm}`;
    });
  for (const [pattern, replacement] of PT_TIME_CHOICE_TABLE) {
    text = text.replace(pattern, (_match, ...groups: string[]) =>
      replacement.replace(/\$(\d)/g, (_d, index: string) => {
        const group = groups[Number(index) - 1] ?? "";
        return PT_HOUR_WORDS[group] !== undefined ? String(PT_HOUR_WORDS[group]) : group;
      }));
  }
  // "sabado e domingo" / "a primeira ou a segunda": the joiner between two named slots.
  text = text.replace(new RegExp(String.raw`\b(${PT_DAY}) e (${PT_DAY})\b`, "g"), "$1 and $2");
  return text.trim();
}

const exactTimes = (window: FriendshipPlanWindow) => Number.isSafeInteger(window.start) && Number.isSafeInteger(window.end);

export function friendshipPlanProbeDeliveryKey(oppId: string, revision: number, memberId: string): string {
  return friendPlanProbeDeliveryPrefix + [oppId, revision, memberId].map(encodeURIComponent).join(":");
}

export function validFriendshipPlanTimeWindows(windows: readonly FriendshipPlanWindow[]): boolean {
  return windows.every(exactTimes) && friendPlanReviewedWindowsValid([...windows]);
}

export function friendshipPlanOfferedWindows(reviewed: readonly FriendshipPlanWindow[], firstPicks?: readonly FriendshipPlanWindow[],
  viable: (window: FriendshipPlanWindow) => boolean = () => true): FriendshipPlanWindow[] {
  if (!validFriendshipPlanTimeWindows(reviewed)) return [];
  const picked = firstPicks?.filter(exactTimes);
  return reviewed.filter(window => friendPlanOfferSlotAllowed(true, picked === undefined,
    picked !== undefined && friendPlanHasWindow(picked, window.start, window.end), viable(window)));
}

/** Keep the reviewed letter even when some options are no longer offered. */
export function friendshipPlanTimeOptions(reviewed: readonly FriendshipPlanWindow[], offered: readonly FriendshipPlanWindow[], tz: string): TimeOption[] {
  if (!validFriendshipPlanTimeWindows(reviewed)) return [];
  const exact = offered.filter(exactTimes);
  return reviewed.flatMap((window, index) => friendPlanHasWindow(exact, window.start, window.end)
    ? [{ ...window, key: KEYS[index]!, label: attention.timeOptionsPhrase([window], tz) }] : []);
}

export function parseFriendshipPlanTimeReply(body: string, offered: readonly TimeOption[], ctx?: { now: number; tz: string }): {
  answer: "yes" | "no" | "unclear"; picks: FriendshipPlanWindow[];
} {
  const validOffer = offered.length > 0 && offered.length <= KEYS.length
    && new Set(offered.map(option => option.key)).size === offered.length
    && offered.every(option => KEYS.some(key => key === option.key) && exactTimes(option) && option.start >= 0 && option.start < option.end);
  if (!validOffer) return { answer: "unclear", picks: [] };
  const answerText = portugueseTimeChoiceText(body);
  const parsed = parseProbeReply(answerText, offered, true, ctx);
  const wholeOfferRefused = parsed.keys.length === 0
    && ((parsed.answer === "yes" && offered.every(option => parsed.refusedKeys?.includes(option.key)))
      || (parsed.answer !== "no"
          && WHOLE_OFFER_REJECTION.test(answerText.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " "))));
  if (wholeOfferRefused) return { answer: "no", picks: [] };
  const singleOfferedSlot = offered.length === 1;
  let picks = offered.filter(option => parsed.keys.includes(option.key)).map(({ start, end }) => ({ start, end }));
  let affirmative = parsed.answer === "yes";
  const blockedBareSingleWhy = parsed.why === "slot" || parsed.why === "counter" || parsed.why === "mixed"
    || parsed.why === "conditional" || parsed.why === "hedged" || parsed.why === "refusal";
  if (singleOfferedSlot && !affirmative && parsed.answer === "unclear" && !blockedBareSingleWhy) {
    const loose = parseProbeReply(answerText, offered, false, ctx);
    if (loose.answer === "yes" && loose.why !== "counter" && loose.keys.length === 1 && loose.keys[0] === offered[0]!.key) {
      affirmative = true;
      picks = [{ start: offered[0]!.start, end: offered[0]!.end }];
    }
  }
  const choice = friendPlanReplyChoice(affirmative, parsed.answer === "no", parsed.explicitTimeSelection === true,
    parsed.why === "counter", picks.length, singleOfferedSlot);
  if (choice === "AcceptTimeChoices") {
    return {
      answer: "yes",
      picks: picks.length ? picks : singleOfferedSlot ? [{ start: offered[0]!.start, end: offered[0]!.end }] : [],
    };
  }
  return { answer: choice === "DeclineTimeChoices" ? "no" : "unclear", picks: [] };
}

export function chooseFriendshipPlanWindow(reviewed: readonly FriendshipPlanWindow[], firstPicks: readonly FriendshipPlanWindow[],
  secondPicks: readonly FriendshipPlanWindow[], viable: (window: FriendshipPlanWindow) => boolean = () => true): FriendshipPlanWindow | undefined {
  if (!validFriendshipPlanTimeWindows(reviewed)) return;
  const selected = friendPlanEarliestCommon([...reviewed], firstPicks.filter(exactTimes), secondPicks.filter(exactTimes), reviewed.filter(viable));
  if (selected.start >= 0) return selected;
}
