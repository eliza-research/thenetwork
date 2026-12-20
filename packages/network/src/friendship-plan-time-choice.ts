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
 * Spanish time-choice answers, consolidated into one table. A member answering the
 * offered times in Spanish ("el sábado funciona, el domingo no", "ninguna de esas
 * opciones funciona", "me da igual", "la primera") used to fall through the English
 * probe reader as unclear (or, worse, a partial refusal read as a whole-offer no), so
 * the plan stalled and the member was asked again. Every Spanish cue is rewritten here
 * to the canonical English shape parseProbeReply already reads, accents optional, so
 * picks, partial refusals, whole-offer refusals, hedges and counters keep exactly the
 * English semantics. Guards leave a third person choosing, a past choice or a choice
 * about something else (a menu, a car) untouched, so it stays unclear. Folded "si" is
 * only a yes clause-initially before punctuation ("sí, el sábado funciona"); "si el
 * sábado funciona" is a condition and keeps its if.
 */
const ES_TIME_CHOICE_GUARD =
  /\b(?:ayer|la semana pasada|el mes pasado|funciono|funcionaba|podia|era mejor|menu|coche|carro|contrasena|ella|ellos|ellas|mi hermana|mi hermano|mi amiga|mi amigo|mi madre|mi padre|mi novia|mi novio)\b[^.!?;]*\b(?:funciona|funcionan|puede|pueden|prefiere|prefieren|quiere|quieren|acepta|va|fue|era|podia)\b|\b(?:ayer|la semana pasada|funciono|funcionaba)\b/;
const ES_DAY = "(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday|the first|the second|the third)";
const ES_ART = "(?:el |la |los |las )?";
const ES_HOUR_WORDS: Record<string, number> = {
  una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
};
const ES_TIME_CHOICE_TABLE: [RegExp, string][] = [
  // Whole-offer refusals first, before any single "no funciona" can claim one slot.
  [/\b(?:ninguna|ninguno|ningun) de (?:esas|esos|estas|estos|las|los) (?:opciones|horarios|dias|fechas)\b[^.!?;]*?\b(?:funciona|funcionan|me viene bien|me va bien|sirve|sirven)\b/g, "none of those work"],
  [/\b(?:ninguna|ninguno|ningun) (?:opcion|horario|dia|fecha) (?:funciona|me viene bien|me va bien|sirve)\b/g, "none of those work"],
  [/\b(?:ninguna|ninguno) (?:funciona|me viene bien|me va bien|sirve)(?: para mi)?\b/g, "none of those work"],
  [/\bno (?:funciona|me viene bien) (?:ninguna|ninguno|nada)\b/g, "none of those work"],
  [/\bni (?:uno|una) ni (?:otro|otra)\b/g, "neither"],
  [/\bninguno de los (?:dos|tres)\b/g, "neither"],
  [/\b(?:esos|esas|estos|estas) (?:horarios|opciones|dias|fechas) no (?:funcionan|me vienen bien|sirven)\b/g, "those times don't work"],
  [/\b(?:los dos|las dos|ambos|ambas|todos|todas) no (?:funcionan|me vienen bien|sirven)\b/g, "both don't work"],
  [/\bno son esos horarios\b/g, "not these times"],
  // Either / both / any.
  [/\b(?:me da igual|cualquiera (?:funciona|me viene bien|esta bien)|cualquier (?:horario|opcion|dia) (?:funciona|me viene bien|esta bien)|puede ser cualquiera|cualquiera me viene bien)\b/g, "either works"],
  [/\b(?:los dos|las dos|ambos|ambas) (?:funcionan|me vienen bien|estan bien)\b/g, "both work"],
  [/\b(?:todos|todas) (?:funcionan|me vienen bien)\b/g, "all work"],
  [/\bcualquier horario\b/g, "any time"],
  // Ordinals and option letters.
  [/\b(?:la )?primera(?: (?:opcion|vez|fecha))?\b/g, "the first"],
  [/\b(?:la )?segunda(?: (?:opcion|vez|fecha))?\b/g, "the second"],
  [/\b(?:la )?tercera(?: (?:opcion|vez|fecha))?\b/g, "the third"],
  [/\bopcion ([abc])\b/g, "option $1"],
  [/\bletra ([abc])\b/g, "option $1"],
  // Days and relative days. "esta noche" before "noche"; standalone "manana" is
  // tomorrow, while "de/por la manana" below is the morning.
  [/\besta noche\b/g, "tonight"],
  [/\blunes\b/g, "monday"],
  [/\bmartes\b/g, "tuesday"],
  [/\bmiercoles\b/g, "wednesday"],
  [/\bjueves\b/g, "thursday"],
  [/\bviernes\b/g, "friday"],
  [/\bsabado\b/g, "saturday"],
  [/\bdomingo\b/g, "sunday"],
  [/\bsemana que viene\b/g, "next week"],
  [/\bproxima semana\b/g, "next week"],
  [/\bfin de semana\b/g, "weekend"],
  // Clock words: "a las siete", "a la una", "y media", dayparts. Evening is the plan
  // default, exactly as the reschedule reader reads a bare hour. Twelve at night is
  // midnight, and "y media" keeps its half hour in both dayparts.
  [/\b(?:a las|a la) doce y media de la noche\b/g, "at 12:30am"],
  [/\b(?:a las|a la) doce de la noche\b/g, "at 12am"],
  [/\b(?:a las|a la) (una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce) y media de la manana\b/g, "at $1:30am"],
  [/\b(?:a las|a la) (una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce) y media(?: de la tarde| de la noche)?\b/g, "at $1:30pm"],
  [/\b(?:a las|a la) (una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce) de la manana\b/g, "at $1am"],
  [/\b(?:a las|a la) (una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)(?: de la tarde| de la noche)?\b/g, "at $1pm"],
  [/\b(?:de|por) la manana\b/g, "morning"],
  [/\b(?:de|por) la tarde\b/g, "afternoon"],
  [/\b(?:de|por) la noche\b/g, "evening"],
  [/\b(?:al|a) mediodia\b/g, "at noon"],
  [/\b(?:a )?medianoche\b/g, "at midnight"],
  [/\bmanana\b/g, "tomorrow"],
  [/\bhoy\b/g, "today"],
  // Preference and availability naming one slot.
  [new RegExp(String.raw`\bprefiero ${ES_ART}(${ES_DAY})\b`, "g"), "$1 works for me"],
  [new RegExp(String.raw`\bmejor para mi (?:es )?${ES_ART}(${ES_DAY})\b`, "g"), "$1 works for me"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) (?:es|seria) mejor(?: para mi)?\b`, "g"), "$1 is better"],
  [new RegExp(String.raw`\bquiero ${ES_ART}(${ES_DAY})\b`, "g"), "$1 works for me"],
  [new RegExp(String.raw`\bno (?:puedo|me viene bien|me va bien) ${ES_ART}(${ES_DAY})\b`, "g"), "can't do $1"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) no (?:puedo|me viene bien|me va bien)\b`, "g"), "can't do $1"],
  [new RegExp(String.raw`\bpuedo ${ES_ART}(${ES_DAY})\b`, "g"), "i can do $1"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) puedo\b`, "g"), "i can do $1"],
  [new RegExp(String.raw`\bestoy libre ${ES_ART}(${ES_DAY})\b`, "g"), "free $1"],
  [new RegExp(String.raw`\blibre ${ES_ART}(${ES_DAY})\b`, "g"), "free $1"],
  [new RegExp(String.raw`\bestoy ocupad[oa] ${ES_ART}(${ES_DAY})\b`, "g"), "busy $1"],
  [new RegExp(String.raw`\btengo (?:un )?compromiso ${ES_ART}(${ES_DAY})\b`, "g"), "busy $1"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) no (?:funciona|sirve)\b`, "g"), "$1 doesn't work"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) (?:funciona|me viene bien|me va bien|esta bien|sirve)\b`, "g"), "$1 works"],
  [new RegExp(String.raw`\bme (?:viene|va) bien ${ES_ART}(${ES_DAY})\b`, "g"), "$1 works"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) si\b`, "g"), "$1 works"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) no\b`, "g"), "$1 doesn't work"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) estoy libre\b`, "g"), "free $1"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY}) estoy ocupad[oa]\b`, "g"), "busy $1"],
  [new RegExp(String.raw`\b${ES_ART}(${ES_DAY})\b`, "g"), "$1"],
  [/\bno me (?:viene|va) bien\b/g, "doesn't work for me"],
  [/\bno funciona(?: para mi)?\b/g, "doesn't work"],
  [/\bno funcionan\b/g, "don't work"],
  [/\bfunciona para mi\b/g, "works for me"],
  [/\bpara mi funciona\b/g, "works for me"],
  [/\bme (?:viene|va) bien\b/g, "works for me"],
  [/\bfunciona\b/g, "works"],
  [/\bfuncionan\b/g, "work"],
  // Hedges, conditions and counters keep their English semantics. The conditional
  // "si" forms run before the bare-yes rule below can claim them.
  [/\b(?:quizas|quiza|tal vez|no se|necesito (?:verlo|ver|confirmar|pensarlo|pensar)|tengo que (?:verlo|confirmar|pensarlo)|dejame (?:ver|pensar)|depende)\b/g, "maybe"],
  [/\b(?:solo si|solamente si|unicamente si|siempre que)\b/g, "only if"],
  [/\bsi no llueve\b/g, "if it doesn't rain"],
  [/\bsi llueve\b/g, "if it rains"],
  [/\bsi (?:quieres|quiere)\b/g, "if you want"],
  [/\bsi\b(?=\s+(?:el|la|los|las|manana|hoy|funciona|funcionan|puedo|puedes|puede)\b)/g, "if"],
  [/\bque tal\b/g, "what about"],
  [/\botro (?:dia|horario)\b/g, "another day"],
  [/\botra (?:fecha|hora|opcion)\b/g, "another day"],
  // Bare yes / no on the offer.
  [/\b(?:claro que si|por supuesto|cuenta conmigo|trato hecho|de acuerdo|me apunto|puede ser|esta bien|claro|vale|perfecto|genial|acepto)\b/g, "yes"],
  [/(^|[,;]\s*)si(?=\s*[,;.!]|\s*$|\s+(?:por favor|gracias)\b)/g, "$1yes"],
  [/\b(?:no puedo|no me viene bien|no me va bien|no va a poder ser|no quiero|esta vez no|por desgracia no|de ninguna manera|ni hablar|imposible|paso|no gracias|gracias pero no)\b/g, "no"],
  // Joiners, so a partial answer keeps both clauses.
  [/\bpero\b/g, "but"],
  [/\btambien\b/g, "too"],
  [/\bpara mi\b/g, "for me"],
  [/\bgracias\b/g, "thanks"],
  [/\bpor favor\b/g, "please"],
  [/\b(?:perdon|lo siento|disculpa)\b/g, "sorry"],
];

function spanishTimeChoiceText(body: string): string {
  const folded = body.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (ES_TIME_CHOICE_GUARD.test(folded)) return body;
  let text = ` ${folded.replace(/\s+/g, " ").trim()} `;
  // Numeric clocks before the word table: "a las 19", "19:00", "19h" read as the
  // offered hour.
  text = text.replace(/\b(a las |a la )?(\d{1,2})(?:h(\d{2})?|:(\d{2}))?( y media)?( de la (?:manana|tarde|noche)| ?[ap]m)?\b/g,
    (match, prefix: string | undefined, hour: string, hMin?: string, cMin?: string, media?: string, daypart?: string) => {
      if (!prefix && hMin === undefined && cMin === undefined && !match.includes("h")) return match;
      const h = Number(hour);
      if (h > 23) return match;
      const minutes = hMin ?? cMin ?? (media ? "30" : undefined);
      const shown = h % 12 === 0 ? 12 : h % 12;
      // An explicit am/pm or daypart wins; a clock form with minutes, an h-minutes form or a
      // leading zero reads as 24-hour; only a bare hour ("a las 7", "7h") keeps the evening
      // default. Twelve at night is midnight.
      const suffix = daypart?.trim();
      const ampm = suffix === "am" || suffix === "pm" ? suffix
        : suffix?.endsWith("manana") ? "am"
        : suffix?.endsWith("noche") ? (h === 12 || h === 0 ? "am" : "pm")
        : suffix?.endsWith("tarde") ? "pm"
        : minutes !== undefined || hour.startsWith("0") || h === 0 ? (h < 12 ? "am" : "pm")
        : "pm";
      return `${shown}${minutes ? `:${minutes}` : ""}${ampm}`;
    });
  for (const [pattern, replacement] of ES_TIME_CHOICE_TABLE) {
    text = text.replace(pattern, (_match, ...groups: string[]) =>
      replacement.replace(/\$(\d)/g, (_d, index: string) => {
        const group = groups[Number(index) - 1] ?? "";
        return ES_HOUR_WORDS[group] !== undefined ? String(ES_HOUR_WORDS[group]) : group;
      }));
  }
  // "el sabado y el domingo" / "la primera o la segunda": the joiner between two
  // named slots.
  text = text.replace(new RegExp(String.raw`\b(${ES_DAY}) y (${ES_DAY})\b`, "g"), "$1 and $2");
  text = text.replace(new RegExp(String.raw`\b(${ES_DAY}) o (${ES_DAY})\b`, "g"), "$1 or $2");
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
  const answerText = spanishTimeChoiceText(body);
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
