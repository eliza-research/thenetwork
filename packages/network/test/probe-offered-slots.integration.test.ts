import { Schema } from "effect";
import { expect, test } from "vitest";
import { CITY_TZ, DAY, fromLocal, HOUR, LAUNCH_CITIES, LLMBudget, MINUTE, OpenAILLM, recommenderLLM, seedVenuesForCity, SimClock, type City } from "@thenetwork/core";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";

const thursday = { label: "Thursday 7pm", start: Date.UTC(2026, 9, 15, 23) };
const friday = { label: "Friday 7pm", start: Date.UTC(2026, 9, 16, 23) };
const saturday = { label: "Saturday 11am", start: Date.UTC(2026, 9, 17, 15) };
const earlierSaturday = { label: "Saturday 10am", start: Date.UTC(2026, 9, 17, 14) };
const sunday = { label: "Sunday 2pm", start: Date.UTC(2026, 9, 18, 18) };
const saturdayLate = { label: "Saturday 11pm", start: Date.UTC(2026, 9, 18, 3) };
const three = [thursday, saturday, sunday];
const weekend = [saturday.start, sunday.start];
const clarifyTime = "Which of the offered times work for you? Reply with the letters or the times.";

const cityCatalogs = {
  nyc: { neighborhood: "Flatiron / Union Square", top: [
    "nyc-eataly-flatiron", "nyc-hex-and-co-union", "nyc-moynihan-food-hall", "nyc-le-district", "nyc-paquita-union",
  ] },
  sf: { neighborhood: "SoMa / Yerba Buena", top: [
    "sf-sightglass-soma", "sf-ferry-building", "sf-ritual-octavia", "sf-reveille-steiner", "sf-reveille-north-beach",
  ] },
  la: { neighborhood: "Silver Lake", top: [
    "la-silver-lake-meadow", "la-grand-central-market", "la-verve-arts-district", "la-original-farmers-market", "la-stories-echo-park",
  ] },
  chicago: { neighborhood: "River North", top: [
    "chi-starbucks-reserve", "chi-french-market", "chi-qahwah-house-loop", "chi-first-ascent-loop", "chi-millennium-park",
  ] },
  miami: { neighborhood: "Downtown / Arts & Entertainment", top: [
    "mia-all-day", "mia-pamm-gallery", "mia-ferre-park", "mia-1800-lucky", "mia-veza-sur",
  ] },
} satisfies Record<City, { neighborhood: string; top: [string, string, string, string, string] }>;

const decodeVenueRankRequest = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
}));
const decodeVenueRankPrompt = Schema.decodeUnknownSync(Schema.Struct({
  candidates: Schema.Array(Schema.Struct({ id: Schema.String })),
}));

function venueRankIds(body: string) {
  const request = decodeVenueRankRequest(JSON.parse(body));
  const data = request.messages.find(message => message.role === "user")?.content.split("\n")[1];
  const prompt = decodeVenueRankPrompt(JSON.parse(data ?? "{}"));
  return prompt.candidates.map(candidate => candidate.id);
}

type Scenario = {
  scene: string;
  slots: typeof three;
  text: string;
  picked: number[];
  legacyClarification?: true;
  generalPrelude?: true;
  guardedLandmark?: true;
  followUp?: { text: string; picked: number[]; closeReason?: string; restart?: true; general?: true; unqualified?: string[] };
} & (
  | { catalogCity: City; venueRerank: "accepted" | "live" }
  | {
    catalogCity?: never;
    venueRerank?: "accepted" | "closed" | "unlisted" | "single" | "clear-winner" | "primary-only" | "stopped" | "late-stop" | "unavailable" | "truncated";
  }
);

const scenarios: Scenario[] = [
  { scene: "the fresh eligible venue shortlist has a model-selected place",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "accepted" },
  { scene: "a selected cafe closes during model ranking",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "closed" },
  { scene: "the model returns an unlisted venue",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "unlisted" },
  { scene: "only one verified venue remains and ranking bypasses the model",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "single" },
  { scene: 'an optional landmark fails the contact guard (spec/meetingSettlement.md, "Confirmation needs an accepted invitation and a delivered booking")',
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "single", guardedLandmark: true },
  { scene: "a 25-point clear winner bypasses the model",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "clear-winner" },
  { scene: "the selected venue is the only survivor and retains no backup",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "primary-only" },
  { scene: "the peer opts out during model ranking",
    slots: three, text: "Saturday works.", picked: [], venueRerank: "stopped" },
  { scene: "late signed STOP wins before booking save",
    slots: three, text: "Saturday works.", picked: [], venueRerank: "late-stop" },
  { scene: "a retryable model transport failure keeps the first eligible venue",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "unavailable" },
  { scene: "a truncated model response keeps the first eligible venue",
    slots: three, text: "Saturday works.", picked: [saturday.start], venueRerank: "truncated" },
  { scene: "both names and a separate refusal leave another time unmentioned",
    slots: [thursday, friday, saturday, sunday], text: "Both Saturday and Sunday, not Thursday.", picked: weekend },
  { scene: "a later exclusion withdraws an earlier name",
    slots: three, text: "Both Saturday and Sunday except Sunday.", picked: [saturday.start] },
  { scene: "both follows the abbreviated offered days",
    slots: three, text: "Sat and Sun both, not Thursday.", picked: weekend },
  { scene: "an unpunctuated separate exclusion keeps the named pair",
    slots: three, text: "Sat and Sun both except Thursday.", picked: weekend },
  { scene: "a reported pair does not add a choice to the sender's own answer",
    slots: three, text: "Saturday works. Ana said, Sat and Sun both.", picked: [saturday.start] },
  { scene: "a trailing clock does not silently select mismatched times",
    slots: three, text: "Sat and Sun both at 11am.", picked: [],
    followUp: { text: "Sat and Sun both.", picked: weekend,
      unqualified: ["Both work.", "Ana said Saturday and Sunday both work.", "\"Saturday and Sunday both work.\"", "Ana said, the third works."] } },
  { scene: "an unavailable partly named pair needs clarification",
    slots: [thursday, friday, saturday], text: "Sat and Sun both.", picked: [] },
  { scene: "an unrelated refusal cannot complete one named choice",
    slots: three, text: "Both Saturday, not Thursday.", picked: [], generalPrelude: true,
    followUp: { text: "Sunday works.", picked: [sunday.start], restart: true } },
  { scene: "two aliases of one offered time do not name a pair",
    slots: three, text: "Both Saturday and the second time, not Thursday.", picked: [] },
  { scene: "either names offered times",
    slots: three, text: "Either Saturday or Sunday.", picked: weekend },
  { scene: "bare either accepts the whole offer",
    slots: three, text: "Either works.", picked: three.map(slot => slot.start) },
  { scene: "a trailing either keeps both abbreviated days",
    slots: three, text: "Sat and Sun either.", picked: weekend },
  { scene: "a trailing either keeps both named ordinals",
    slots: three, text: "The 2nd and 3rd either work.", picked: weekend },
  { scene: "a bare ordinal list without a joiner keeps both choices",
    slots: three, text: "The 2nd 3rd either work.", picked: weekend },
  { scene: "a bare three-item ordinal list keeps all three choices",
    slots: three, text: "The 1st 2nd 3rd either work.", picked: three.map(slot => slot.start) },
  { scene: "a bare ordinal refusal with a later pick books only the picked time",
    slots: three, text: "The 2nd 3rd don't work, Thursday works.", picked: [thursday.start] },
  { scene: "a plural are-good keeps both named ordinals",
    slots: three, text: "The 2nd and 3rd are good.", picked: weekend },
  { scene: "an ordinal affirmative with a trailing please selects only the named slot",
    slots: three, text: "second works please", picked: [saturday.start] },
  { scene: "an ordinal affirmative with a trailing thanks selects only the named slot",
    slots: three, text: "the second one works thanks", picked: [saturday.start] },
  { scene: "a works affirmative with a thanks intensifier selects only the named slot",
    slots: three, text: "second works thanks a lot", picked: [saturday.start] },
  { scene: "a works affirmative with a thank-you intensifier selects only the named slot",
    slots: three, text: "second works thank you so much", picked: [saturday.start] },
  { scene: "a comma courtesy tail after an ordinal selects only the named slot",
    slots: three, text: "the second one, please", picked: [saturday.start] },
  { scene: "a comma courtesy tail with an intensifier selects only the named slot",
    slots: three, text: "the second one, thanks a lot", picked: [saturday.start] },
  { scene: "a comma thank-you tail with an intensifier selects only the named slot",
    slots: three, text: "the second one, thank you so much", picked: [saturday.start] },
  { scene: "a leading courtesy sentence before a named day selects only that day",
    slots: three, text: "First, thank you! Sunday works.", picked: [sunday.start] },
  { scene: "a refused ordinal with a comma courtesy tail selects nothing and closes the offer",
    slots: three, text: "Later works.", picked: [],
    followUp: { text: "No, the second one, thanks", picked: [] } },
  { scene: "a refused ordinal with an intensified comma courtesy tail selects nothing and closes the offer",
    slots: three, text: "Later works.", picked: [],
    followUp: { text: "No, the second one, thanks a lot", picked: [] } },
  { scene: "a courtesy opener before none work closes the offer without picking slot one",
    slots: three, text: "Later works.", picked: [],
    followUp: { text: "First, thanks. None of these work for me.", picked: [] } },
  { scene: "a trailing clock after either asks again",
    slots: three, text: "Sat and Sun either at 11am.", picked: [],
    followUp: { text: "Sat and Sun either.", picked: weekend } },
  { scene: "a reported pair after either does not add a choice to the sender's own answer",
    slots: three, text: "Saturday works. Ana said, Sat and Sun either.", picked: [saturday.start] },
  { scene: "a bare abbreviated day list keeps both days",
    slots: three, text: "Sat Sun.", picked: weekend },
  { scene: "a bare abbreviated day list keeps all three days",
    slots: three, text: "Sat Sun and Thu.", picked: three.map(slot => slot.start) },
  { scene: "a bare abbreviated day list in either order keeps both days",
    slots: three, text: "Sun Sat.", picked: weekend },
  { scene: "an abbreviated day before a full day name counts",
    slots: three, text: "Sat Sunday works.", picked: weekend },
  { scene: "a reported bare pair does not add a choice to the sender's own answer",
    slots: three, text: "Saturday works. Ana said, Sat Sun both.", picked: [saturday.start] },
  { scene: "a day named only inside a condition does not book",
    slots: three, text: "If Ana can't make Sunday, Saturday works.", picked: [] },
  { scene: "a day named only inside a condition before book it does not book",
    slots: three, text: "If Sunday works for Ana, book it", picked: [] },
  { scene: "a bare when clause keeps the picked day unbooked",
    slots: three, text: "Saturday works when Ana is free", picked: [] },
  { scene: "a leading when clause keeps the picked day unbooked",
    slots: three, text: "When Ana is free, Saturday works", picked: [] },
  { scene: "an unconditional pick still books when a later day is when-conditional",
    slots: three, text: "Saturday works. Sunday works when Ana is free", picked: [saturday.start] },
  { scene: "a conditional yes does not book every offered time",
    slots: three, text: "If Sunday works for Ana, yes", picked: [] },
  { scene: "a conditional day after an unconditional pick does not add a choice",
    slots: three, text: "Saturday works. If Ana can't make Sunday, Sunday works.", picked: [saturday.start] },
  { scene: "a conditional clause does not turn an unconditional pick into a refusal",
    slots: three, text: "Sunday works, unless Ana can't make it", picked: [] },
  { scene: "a bare if before a named day keeps the conditional yes unbooked",
    slots: three, text: "Yes if Saturday.", picked: [] },
  { scene: "a bare if before a clock keeps the conditional yes unbooked",
    slots: three, text: "Yes if 11am.", picked: [] },
  { scene: "an unconditional pick still books beside a bare-if day",
    slots: three, text: "Saturday works, tell me if Sunday is better.", picked: [saturday.start] },
  { scene: "the later option works picks only the last offered time",
    slots: three, text: "The later option works.", picked: [sunday.start] },
  { scene: "the later time works picks only the last offered time",
    slots: three, text: "The later time works.", picked: [sunday.start] },
  { scene: "a bare later without a noun still asks again",
    slots: three, text: "Later works.", picked: [] },
  { scene: "a month and ordinal day answer asks again",
    slots: three, text: "October 17th works.", picked: [],
    followUp: { text: "Saturday works.", picked: [saturday.start] } },
  { scene: "a day before the month answer asks again",
    slots: three, text: "17 October works.", picked: [],
    followUp: { text: "Saturday works.", picked: [saturday.start] } },
  { scene: "a day-of-month answer asks again",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday the 17th works.", picked: [saturday.start] } },
  { scene: "a word day-of-month answer asks again",
    slots: three, text: "The twelfth works.", picked: [],
    followUp: { text: "Saturday works.", picked: [saturday.start] } },
  { scene: "a weekday with its matching date books that time",
    slots: three, text: "Thursday the 15th works.", picked: [thursday.start] },
  { scene: "a weekday with its matching date and clock books that time",
    slots: three, text: "Saturday the 17th at 11am works.", picked: [saturday.start] },
  { scene: "a yes with a weekday and matching date books that time",
    slots: three, text: "yes, Saturday the 17th", picked: [saturday.start] },
  { scene: "a date with its matching clock books that time",
    slots: three, text: "the 18th at 2pm works", picked: [sunday.start] },
  { scene: "a clock before may is not a date",
    slots: three, text: "Sunday at 2 may be best for me.", picked: [sunday.start] },
  { scene: "a single offered time with its matching date books that time",
    slots: [saturday], text: "Yes! See you on the 17th", picked: [saturday.start] },
  { scene: "a weekday before a comma and its matching date books that time",
    slots: three, text: "Saturday, the 17th works.", picked: [saturday.start] },
  { scene: "a date with its matching weekday in brackets books that time",
    slots: three, text: "The 17th (Saturday) works.", picked: [saturday.start] },
  { scene: "a comma weekday after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday, the 17th works.", picked: [saturday.start] } },
  { scene: "a bracketed weekday after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "The 17th (Saturday) works.", picked: [saturday.start] } },
  { scene: "a weekday on its matching date books that time",
    slots: three, text: "Saturday on the 17th works.", picked: [saturday.start] },
  { scene: "a weekday before a dash and its matching date books that time",
    slots: three, text: "Saturday - the 17th works.", picked: [saturday.start] },
  { scene: "a weekday before an en-dash and its matching date books that time",
    slots: three, text: "Saturday – the 17th works.", picked: [saturday.start] },
  { scene: "a weekday before a slash and its matching date books that time",
    slots: three, text: "Saturday/the 17th works.", picked: [saturday.start] },
  { scene: "a weekday before a semicolon and its matching date books that time",
    slots: three, text: "Saturday; the 17th works.", picked: [saturday.start] },
  { scene: "a weekday before a colon and its matching date books that time",
    slots: three, text: "Saturday: the 17th works.", picked: [saturday.start] },
  { scene: "a date on its matching weekday books that time",
    slots: three, text: "The 17th on Saturday works.", picked: [saturday.start] },
  { scene: "a weekday on its matching date after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday on the 17th works.", picked: [saturday.start] } },
  { scene: "a dash weekday after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday - the 17th works.", picked: [saturday.start] } },
  { scene: "an abbreviated weekday with its matching date books that time",
    slots: three, text: "Sat. the 17th works.", picked: [saturday.start] },
  { scene: "an abbreviated weekday with its matching date after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Sat. the 17th works.", picked: [saturday.start] } },
  { scene: "a weekday and a short word before its matching date books that time",
    slots: three, text: "Saturday, so the 17th works.", picked: [saturday.start] },
  { scene: "a weekday and a short word before its matching date after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday, so the 17th works.", picked: [saturday.start] } },
  { scene: "a weekday in the sentence before its matching date books that time",
    slots: three, text: "Saturday. The 17th works.", picked: [saturday.start] },
  { scene: "a weekday in the sentence before its matching date after a date-only re-ask books that time",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday. The 17th works.", picked: [saturday.start] } },
  { scene: "a weekday before an ellipsis and its matching date books that time",
    slots: three, text: "Saturday... the 17th works.", picked: [saturday.start] },
  { scene: "an abbreviated weekday before a comma and its matching date books that time",
    slots: three, text: "Sat., the 17th works.", picked: [saturday.start] },
  { scene: "two weekdays with their matching dates book both times",
    slots: three, text: "Saturday the 17th or Sunday the 18th works.", picked: [saturday.start, sunday.start] },
  { scene: "two weekdays with their matching dates after a date-only re-ask book both times",
    slots: three, text: "The 17th works.", picked: [],
    followUp: { text: "Saturday the 17th or Sunday the 18th works.", picked: [saturday.start, sunday.start] } },
  { scene: "two dates with their matching clocks book both times",
    slots: three, text: "the 17th at 11am or the 18th at 2pm works", picked: [saturday.start, sunday.start] },
  { scene: "a same-day multi-slot offer with matching date and clock books that time",
    slots: [earlierSaturday, saturday, sunday], text: "Saturday the 17th at 11am works.", picked: [saturday.start] },
  { scene: "a weekday with another offered date asks again",
    slots: three, text: "Saturday the 18th works.", picked: [] },
  { scene: "a date with another offered clock asks again",
    slots: three, text: "the 17th at 2pm works", picked: [] },
  { scene: "a weekday with a date in another month asks again",
    slots: three, text: "Saturday 17 November works.", picked: [] },
  { scene: "a weekday and date with another time's clock asks again",
    slots: three, text: "Saturday the 17th at 2pm works.", picked: [] },
  { scene: "another weekday with a date and its matching clock asks again",
    slots: three, text: "Sunday the 17th at 11am works.", picked: [] },
  { scene: "a late weekday with its matching date books that time",
    slots: [thursday, saturdayLate, sunday], text: "Saturday the 17th works.", picked: [saturdayLate.start] },
  { scene: "a reported day does not add a choice to the sender's own answer",
    slots: three, text: "Saturday works. Ana said, Sunday.", picked: [saturday.start] },
  { scene: "a reported day alone does not book any offered time",
    slots: three, text: "Ana said Sunday works.", picked: [] },
  { scene: "a reported broad choice alone does not book any offered time",
    slots: three, text: "Ana said both work.", picked: [] },
  { scene: "a reported ordinal alone does not book any offered time",
    slots: three, text: "Ana said the second works.", picked: [] },
  { scene: "a reported day before but does not take the sender's own choice",
    slots: three, text: "Ana said Sunday works, but Saturday works for me.", picked: [saturday.start] },
  { scene: "a quoted day alone does not book any offered time",
    slots: three, text: "\"Saturday works\"", picked: [] },
  { scene: "a day quoted after ok does not book any offered time",
    slots: three, text: "ok \"Saturday\" works", picked: [] },
  { scene: "a yes before a report accepts the whole offer",
    slots: three, text: "yes, Ana said hi", picked: three.map(slot => slot.start) },
  { scene: "a first-person want before a named day keeps the sender's own choice",
    slots: three, text: "I've wanted to go there forever, Saturday works", picked: [saturday.start] },
  { scene: "the verb sat does not add Saturday to a separate choice",
    slots: three, text: "Sunday works. I sat Sunday.", picked: [sunday.start] },
  { scene: "the verb sat does not add Saturday after a time clarification",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Sunday works. I sat Sunday.", picked: [sunday.start] } },
  { scene: "an unavailable day in a spaced list leaves the offer open",
    slots: [thursday, friday, saturday], text: "Sat Sun.", picked: [] },
  { scene: "an ambiguous day in a spaced list leaves both clocks unselected",
    slots: [thursday, earlierSaturday, saturday, sunday], text: "Sat Sun.", picked: [] },
  { scene: "the noun sun does not add an extra day to a direct choice",
    slots: three, text: "Yeah, we can meet in the sun Saturday.", picked: [saturday.start] },
  { scene: "a joined abbreviated list keeps both choices before an affirmative phrase",
    slots: three, text: "Sat and Sun are good.", picked: weekend },
  { scene: "a joined abbreviated list keeps both choices with courtesy after clarification",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Sat and Sun please.", picked: weekend } },
  { scene: "a joined list with an ambiguous named day must ask which precise times work",
    slots: [thursday, earlierSaturday, saturday, sunday], text: "Sat and Sun please.", picked: [],
    followUp: { text: "Sunday works.", picked: [sunday.start] } },
  { scene: "a missing day in a joined abbreviated list leaves the offer open",
    slots: [thursday, friday, saturday], text: "Sat and Sun are good.", picked: [] },
  { scene: "an explicit alternative preserves an offered day when another day is missing",
    slots: [thursday, friday, saturday], text: "Monday or Saturday works.", picked: [saturday.start] },
  { scene: "an explicit alternative with an ambiguous named day requires a time choice",
    slots: [thursday, earlierSaturday, saturday, sunday], text: "Sat or Sun are fine.", picked: [] },
  { scene: "a leading either keeps both abbreviated days",
    slots: three, text: "Either Sat Sun.", picked: weekend },
  { scene: "a leading either keeps all three abbreviated days",
    slots: three, text: "Either Sat Sun Thu.", picked: three.map(slot => slot.start) },
  { scene: "a leading both keeps both abbreviated days",
    slots: three, text: "Both Sat Sun.", picked: weekend },
  { scene: "a leading either before a refusal asks again",
    slots: three, text: "Either Sat Sun doesn't work.", picked: [],
    followUp: { text: "Sat Sun.", picked: weekend } },
  { scene: "a leading either with an ambiguous day asks again",
    slots: [thursday, earlierSaturday, saturday, sunday], text: "Either Sat Sun.", picked: [],
    followUp: { text: "Sunday works.", picked: [sunday.start] } },
  { scene: "a leading either with a missing day asks again",
    slots: [thursday, friday, saturday], text: "Either Sat Sun.", picked: [] },
  { scene: "a bare day list before a refusal keeps the other day",
    slots: three, text: "Sat Sun busy, Thu works.", picked: [thursday.start] },
  { scene: "a bare day list before a refusal asks again",
    slots: three, text: "Sat Sun no good.", picked: [],
    followUp: { text: "Thu works.", picked: [thursday.start], general: true } },
  { scene: "a trailing neither with a qualifier refuses the last named time beside a pick",
    slots: three, text: "Thursday works, Sunday neither for me", picked: [thursday.start] },
  { scene: "a trailing neither with an adverb refuses the last named time beside a pick",
    slots: three, text: "Thursday works, Sunday neither really works", picked: [thursday.start] },
  { scene: "a trailing neither with at all refuses the last named time beside a pick",
    slots: three, text: "Thursday works, Sunday neither at all", picked: [thursday.start] },
  { scene: "a yes that refuses one time with neither books the times not refused",
    slots: three, text: "Yes, Sunday neither works.", picked: [thursday.start, saturday.start] },
  { scene: "a yes that refuses two times with neither books the time not refused",
    slots: three, text: "Yes, Saturday and Sunday neither works.", picked: [thursday.start] },
  { scene: "a neither inside reported speech does not book the reported day",
    slots: three, text: "He said Sunday neither works for me", picked: [] },
  { scene: "a neither inside reported speech does not refuse a separate pick",
    slots: three, text: "He said Sunday neither works for me. Sunday works for me.", picked: [sunday.start] },
  { scene: "a neither inside a condition does not book the conditional clause",
    slots: three, text: "If Sunday neither works for me, Thursday works", picked: [] },
  { scene: "an ordinary first-turn yes accepts the whole offer",
    slots: three, text: "Yes.", picked: three.map(slot => slot.start) },
  { scene: "a plain yes after a new general clarification accepts the whole offer",
    slots: three, text: "Maybe.", picked: [],
    followUp: { text: "Yes.", picked: three.map(slot => slot.start), general: true } },
  { scene: "both selects two offered times after a time clarification",
    slots: [saturday, sunday], text: "Thursday works.", picked: [],
    followUp: { text: "Both of those work.", picked: weekend } },
  { scene: "explicit acceptance of all offered times resolves a time clarification",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Any of those work.", picked: three.map(slot => slot.start) } },
  { scene: "an unrelated availability statement does not select a specific offered time",
    slots: [thursday, friday, saturday], text: "Monday works.", picked: [],
    followUp: { text: "Weekends work best. Saturday at 11am works.", picked: [saturday.start],
      unqualified: ["Weekends work best.", "Saturdays work best.", "I am usually free Saturday.", "Mornings work best.",
        "She can do Saturday 11am.", "Ana can do Saturday 11am.", "Saturday in two weeks works.", "Saturday after next works."] } },
  { scene: "a direct weekend preference still selects the offered weekend on a first reply",
    slots: [thursday, friday, saturday], text: "Weekends work best.", picked: [saturday.start] },
  { scene: "the named pair is the only availability",
    slots: three, text: "Either Saturday or Sunday only, no other times.", picked: weekend },
  { scene: "either named slot can be the single booking",
    slots: three, text: "Either Saturday or Sunday but not both.", picked: weekend },
  { scene: "both of the offered times are refused",
    slots: [saturday, sunday], text: "Yes, both of them don't work.", picked: [] },
  { scene: "a refusal alone does not book",
    slots: three, text: "Thursday doesn't work.", picked: [] },
  { scene: "a leading either with one abbreviated refusal does not book",
    slots: three, text: "Either Sat doesn't work.", picked: [] },
  { scene: "a leading both with one abbreviated refusal does not book",
    slots: three, text: "Both Sat doesn't work.", picked: [] },
  { scene: "a single abbreviated refusal with isn't good does not book",
    slots: three, text: "Either Sat isn't good.", picked: [] },
  { scene: "a trailing refusal applies to both full dayparts after time clarification",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Saturday morning and Sunday afternoon don't work for me, Thursday works.", picked: [thursday.start] } },
  { scene: "a compact list of abbreviated days refuses both days",
    slots: three, text: "Sat/Sun don't work for me, Thursday works.", picked: [thursday.start] },
  { scene: "both belongs to the refused time list instead of the separate choice",
    slots: three, text: "Thursday works, Saturday and Sunday both don't.", picked: [thursday.start] },
  { scene: "a broad yes with both named refusals does not pick an unnamed time",
    slots: three, text: "Yes, Saturday and Sunday both don't work.", picked: [] },
  { scene: "a broad yes with a negated remainder does not book it",
    slots: three, text: "Yes, Saturday and Sunday don't work, the rest don't work.", picked: [] },
  { scene: "a broad yes that affirms the remainder still books it",
    slots: three, text: "Yes, Saturday and Sunday don't work, the rest work.", picked: [thursday.start] },
  { scene: "a broad yes that affirms general availability still books the remainder",
    slots: three, text: "Yes, Saturday and Sunday don't work, I'm free.", picked: [thursday.start] },
  { scene: "saying two times are not booked does not refuse either time",
    slots: three, text: "Saturday and Sunday aren't booked and both work for me.", picked: weekend },
  { scene: "a favorable assessment keeps both named picks instead of an unnamed time",
    slots: three, text: "Saturday and Sunday aren't bad, so both work for me.", picked: weekend },
  { scene: "a complete clock refusal does not book an earlier joined clock",
    slots: three, text: "Saturday at 11am and Sunday at 2pm don't work for me.", picked: [] },
  { scene: "a schedule explanation leaves the earlier joined times refused",
    slots: three, text: "Saturday and Sunday don't work with my schedule. Thursday works.", picked: [thursday.start] },
  { scene: "a trailing qualifier does not revive a refused time",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Saturday and Sunday don't work for me anymore. Thursday works.", picked: [thursday.start] } },
  { scene: "a time that does not fit the member's schedule stays refused",
    slots: three, text: "Saturday and Sunday don't fit my schedule. Thursday works.", picked: [thursday.start] },
  { scene: "a scheduling reason does not weaken the shared refusal after clarification",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Saturday and Sunday don't work for me due to work. Thursday works.", picked: [thursday.start] } },
  { scene: "a complete refusal of ordinal options leaves only the third choice",
    slots: three, text: "The first option and the second option don't work for me. The third works.", picked: [sunday.start] },
  { scene: "a time noun in a joined ordinal refusal leaves only the third choice",
    slots: three, text: "The first time and second aren't available. The third works.", picked: [sunday.start] },
  { scene: "a complete refusal of the first and second waits for a time",
    slots: three, text: "The first and second aren't available for me.", picked: [] },
  { scene: "an affirmative ordinal pair retains both precise positions",
    slots: three, text: "The first and second work for me.", picked: [thursday.start, saturday.start] },
  { scene: "an ordinal and a day can share a refusal without discarding the positive day",
    slots: three, text: "The first option and Sunday don't work for me. Saturday works.", picked: [saturday.start] },
  { scene: "a redundant daypart still identifies the exact refused clock",
    slots: three, text: "Saturday at 11am in the morning and Sunday at 2pm in the afternoon don't work for me.", picked: [] },
  { scene: "a refused exact clock does not remove a distinct clock in the same daypart",
    slots: [thursday, earlierSaturday, saturday, sunday], text: "Monday works.", picked: [],
    followUp: { text: "Saturday at 11am in the morning and Sunday at 2pm in the afternoon don't work. Saturday 10am works.",
      picked: [earlierSaturday.start] } },
  { scene: "a repeated clock keeps its trailing day and leaves a distinct clock available",
    slots: [thursday, earlierSaturday, saturday, sunday], text: "Monday works.", picked: [],
    followUp: { text: "11am in the morning on Saturday and 2pm in the afternoon on Sunday don't work. Saturday 10am works.",
      picked: [earlierSaturday.start] } },
  { scene: "a qualifier before the refusal verb does not book the refused time",
    slots: three, text: "Saturday for me doesn't work.", picked: [] },
  { scene: "a qualifier before a joined refusal does not book either joined time",
    slots: three, text: "Saturday and Sunday for me don't work.", picked: [] },
  { scene: "a qualifier before a joined refusal keeps a separate affirmative pick",
    slots: three, text: "Saturday and Sunday for me don't work, Thursday works.", picked: [thursday.start] },
  { scene: "a qualified refusal keeps an abbreviated day in the refused list",
    slots: three, text: "Thursday works. Saturday and Sun for me don't work.", picked: [thursday.start] },
  { scene: "a qualified refusal of an abbreviated day keeps a separate choice",
    slots: three, text: "Thursday works. Sat for me doesn't work.", picked: [thursday.start] },
  { scene: "a qualified named-time refusal keeps the opportunity open for another time",
    slots: three, text: "Saturday for me absolutely won't work.", picked: [],
    followUp: { text: "Thursday works.", picked: [thursday.start] } },
  { scene: "a separate acceptance survives a qualified won't-work statement",
    slots: three, text: "Saturday for me won't work. Thursday works.", picked: [thursday.start] },
  { scene: "a conditional refusal cannot award the named consequence",
    slots: three, text: "If Saturday for me won't work, Thursday works.", picked: [] },
  { scene: "an incomplete condition does not decline the opportunity",
    slots: three, text: "If Saturday for me won't work.", picked: [],
    followUp: { text: "Thursday works.", picked: [thursday.start], general: true } },
  { scene: "a reported refusal after a condition cannot decline the opportunity",
    slots: three, text: "If Saturday for me won't work. Ana said, no thanks.", picked: [] },
  { scene: "a conditional no in the same sentence keeps the offer open",
    slots: three, text: "If Saturday for me won't work, no thanks.", picked: [] },
  { scene: "a direct refusal after a condition can still decline the opportunity",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "If Saturday for me won't work. I don't want to meet.", picked: [] } },
  { scene: "a separate refusal declines the opportunity after a qualified time constraint",
    slots: three, text: "Monday works.", picked: [],
    followUp: { text: "Saturday for me won't work. No thanks.", picked: [] } },
  { scene: "a qualifier before a joined plural refusal does not book either joined time",
    slots: three, text: "Saturday and Sunday for me aren't good.", picked: [] },
  { scene: "a qualifier before a clock refusal does not book the refused clock",
    slots: three, text: "Saturday at 11am for me doesn't work.", picked: [] },
  { scene: "a qualifier before a daypart refusal does not book the refused daypart",
    slots: three, text: "Saturday morning for me doesn't work.", picked: [] },
  { scene: "a qualifier before an ordinal refusal does not book the refused position",
    slots: three, text: "The first for me doesn't work.", picked: [] },
  { scene: "a qualifier before a joined ordinal refusal does not book either position",
    slots: three, text: "The first and second for me don't work.", picked: [] },
  { scene: "a vague later reference does not select the second position",
    slots: three, text: "The first and later works.", picked: [thursday.start] },
  { scene: "a qualified statement that a day is not a problem keeps its choice",
    slots: three, text: "Saturday is fine. Sunday for me isn't a problem.", picked: weekend },
  { scene: "a qualified statement that a day does not look good keeps the offer open",
    slots: three, text: "Saturday for me doesn't look good.", picked: [] },
  { scene: "a qualifier before a restated clock refusal does not book the refused clock",
    slots: three, text: "Saturday at 11am in the morning for me doesn't work.", picked: [] },
  { scene: "a qualifier before a joined restated clock refusal does not book either clock",
    slots: three, text: "Saturday at 11am in the morning and Sunday at 2pm in the afternoon for me don't work.", picked: [] },
  { scene: "a plural refusal verb does not book the refused time",
    slots: three, text: "Saturday aren't good.", picked: [] },
  { scene: "none of those work records unavailability after a time clarification",
    slots: three, text: "Both Saturday, not Thursday.", picked: [],
    followUp: { text: "None of those work.", picked: [], closeReason: "no common time" } },
  { scene: "an outright decline still closes a probe after a time clarification",
    slots: three, text: "Both Saturday, not Thursday.", picked: [],
    followUp: { text: "No.", picked: [] } },
  { scene: "a stored legacy clarification still needs an explicit time choice",
    slots: three, text: "Yes.", picked: [], legacyClarification: true,
    followUp: { text: "Sunday works.", picked: [sunday.start] } },
];

async function verifySignedProbe({ slots, text, picked, followUp, legacyClarification, generalPrelude, venueRerank, catalogCity, guardedLandmark }: Scenario) {
  const clock = new SimClock(Date.UTC(2026, 9, 12, 16));
  const app = APPS.friends;
  const city = catalogCity ?? "nyc";
  const networkId = `friends:${city}`;
  const catalog = catalogCity ? cityCatalogs[catalogCity] : undefined;
  const area = catalog?.neighborhood ?? (venueRerank ? "Williamsburg" : "Greenpoint");
  const secret = "synthetic-probe-offered-slots-test-secret";
  let chosenId = catalog?.top[1] ?? "fixture-venue-4";
  const modelRequests: string[] = [];
  let service: NetworkService | undefined;
  let stopDuringRerank: (() => Promise<void>) | undefined;
  const liveRanker = venueRerank === "live" ? recommenderLLM({
    budget: new LLMBudget({ maxRequests: 1, maxCostMicro: 40_000 }),
    fetch: async (url, request) => {
      const body = String(request.body);
      expect(new URL(url).origin).toBe("https://api.surplusintelligence.ai");
      expect(body).not.toContain("+12125550431");
      expect(body).not.toContain("+12125550432");
      expect(venueRankIds(body)).toEqual(cityCatalogs[catalogCity].top);
      modelRequests.push(body);
      return fetch(url, request);
    },
    onResponse: event => {
      chosenId = "";
      try {
        const parsed: unknown = JSON.parse(event.data?.choices?.[0]?.message?.content ?? "");
        if (parsed && typeof parsed === "object" && "picked_id" in parsed
          && typeof parsed.picked_id === "string" && cityCatalogs[catalogCity].top.includes(parsed.picked_id)) chosenId = parsed.picked_id;
      } catch {
        chosenId = "";
      }
      process.stdout.write("SIGNED_VENUE_ATTEMPT " + JSON.stringify({
        city: catalogCity, provider: "surplus", model: event.model, status: event.status, latencyMs: Math.round(event.latencyMs),
        tokensIn: event.usage.promptTokens, tokensOut: event.usage.completionTokens,
        cachedTokens: event.usage.cachedPromptTokens ?? 0, reasoningTokens: event.usage.reasoningTokens,
        costMicro: event.costMicro, costKnown: event.costKnown, fallback: Boolean(event.fallback),
      }) + "\n");
    },
  }) : undefined;
  const engineJudge = liveRanker ?? (venueRerank ? new OpenAILLM("synthetic-venue-model", "gpt-6-luna", "http://127.0.0.1:1/v1", {
    retryBaseMs: 0,
    fetch: async (_url, request) => {
      modelRequests.push(String(request.body));
      if (venueRerank === "stopped") await stopDuringRerank!();
      if (venueRerank === "unavailable") return new Response(null, { status: 503 });
      if (venueRerank === "truncated") return Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] });
      if (venueRerank === "primary-only") {
        for (let index = 0; index < 4; index++) {
          await service!.meetup.updateVenueStatus("fixture-venue-" + index, "closed_permanent");
        }
      }
      if (venueRerank === "closed") {
        expect((await service!.meetup.updateVenueStatus(chosenId, "closed_permanent"))?.venue.status).toBe("closed_permanent");
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        reasoning: "The list has similar venues.", picked_id: venueRerank === "unlisted" ? "invented-id" : chosenId,
        why: "There is room to play chess.",
      }) } }] });
    },
  }, [{ baseUrl: "http://127.0.0.1:2/v1", apiKey: "synthetic-fallback-model" }]) : undefined);
  const url = await migratedDb("probe_offered_slots");
  let server: Awaited<ReturnType<typeof serveHttp>> | undefined;
  const start = async () => {
    const current = new NetworkService({
      url, clock, photoStorage: null, networks: [{ id: networkId, matchingEnabled: false }],
      env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off", SERVICE_TURN_SECRET: secret },
      network: { seed: 1, plans: false, growth: false }, notify: false, engineJudge,
      log: () => {}, adapter: () => new DryRunAdapter(() => {}),
    });
    service = current;
    await current.start();
    server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => current.fetch(req) });
    return current;
  };
  const stop = async () => {
    await server?.stop(true);
    await service?.close();
  };
  try {
    const initial = await start();
    const runtime = () => service!.runtimes.get(networkId)!;
    const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
    const recipients = [{ name: "Jo", e164: "+12125550431" }, { name: "Rae", e164: "+12125550432" }];
    const people = [];
    for (const { name, e164 } of recipients) {
      const joined = await initial.accounts.join(app, { e164, personId: null }, {
        firstName: name, age: 30, ...(catalog ? { homeCity: city, neighborhood: area } : {}),
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}`);
      for (const check of ["age", "liveness"] as const) {
        expect(await initial.verify(staff, runtime(), joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      people.push({ id: joined.membership.memberId, name, age: 30, area });
    }
    const [first, second] = people.map(person => person.id) as [string, string];
    const fixture = new Mini(people, { app: app.id, city, plans: false, growth: false });
    fixture.clock.set(clock.now());
    await fixture.onboard(first, second);
    const now = clock.now();
    if (catalog) {
      expect(runtime().matchingAllowed).toBe(false);
      for (const venue of seedVenuesForCity(city)) {
        await runtime().meetup.upsertVenue({ ...venue, lastVerifiedAt: now });
      }
    } else if (venueRerank) {
      const template = seedVenuesForCity("nyc").find(venue => venue.id === "nyc-conwell-coffee");
      if (!template) throw new Error("Missing fixture cafe");
      const venueCount = venueRerank === "single" ? 1 : venueRerank === "clear-winner" ? 2 : 5;
      for (let index = 0; index < venueCount; index++) {
        const lessSuitable = venueRerank === "clear-winner" && index === 1 ? {
          separateChecks: false, walkInGroupCapacity: 2, noiseLevel: "loud" as const, servesVegan: false,
          safetyScore: 7, transitScore: 3, personaPriors: { default: { alpha: 1, beta: 4 } },
        } : {};
        await runtime().meetup.upsertVenue({ ...template, ...lessSuitable, id: "fixture-venue-" + index, name: "Fixture Cafe " + index,
          neighborhood: "Williamsburg", halalFriendly: true, lastVerifiedAt: now,
          arrivalLandmark: guardedLandmark ? "At the 70 Pine St lobby entrance" : "At the courtyard gate",
          hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, openMin: 0, closeMin: 1440 })) });
      }
    }
    // Start from a delivered probe. The service currently emits up to three options, and the
    // four-option case restores an explicit offer to exercise the extra unmentioned time.
    const offered = slots.map((slot, i) => ({ ...slot, key: "abcd"[i]!, end: slot.start + 2 * HOUR }));
    const id = "fixture-probe-offered-slots";
    const opportunity: NetworkState["opps"][number] = {
      id, origin: "player", kind: "intro", category: "hobby", objective: "play chess over the board",
      detail: "", participants: [first, second], alternates: [], primed: [first],
      status: [[first, "available"], [second, "probing"]], explanations: {}, stage: "probing",
      review: { queuedAt: now - HOUR, deadline: now + DAY, decision: "approve", reviewer: "fixture-staff", decidedAt: now - HOUR },
      deadline: now + DAY, createdAt: now - HOUR, score: 0.5, generator: "fixture",
      components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0,
        interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
      exploration: false, sameDay: false, contacted: [first, second], reminded: [], tags: [], replacements: 0, feedbackFrom: [],
      first, sentAt: { [first]: now - HOUR, [second]: now }, offered: { [first]: offered, [second]: offered },
      picks: { [first]: offered.map(slot => slot.start) },
    };
    await runtime().unitOfWork(net => net.importState({
      ...net.exportState(), opps: [opportunity], members: fixture.net.exportState().members.map(member =>
        member.id === second ? {
          ...member, awaiting: { kind: "probe", oppId: id, at: now, ...(legacyClarification ? { clarified: true } : {}) },
        } : member),
    }));
    const postSigned = async (messageId: string, text: string, replay = false, from = recipients[1]!.e164) => {
      if (!replay) clock.advance(MINUTE);
      const input: TurnRequest = { app: app.id, channel: "blooio", from, to: null, text,
        messageId, transport: "imessage", receivedAt: clock.now() };
      const body = JSON.stringify(input);
      const signature = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body,
        nowS: Math.floor(clock.now() / 1000) });
      return fetch(new URL(TURN_PATH, server!.url), {
        method: "POST", headers: { "content-type": "application/json", ...signature }, body,
      });
    };
    const signed = async (messageId: string, text: string, replay = false, from?: string) => {
      const response = await postSigned(messageId, text, replay, from);
      expect(response.status).toBe(200);
      return response.json();
    };
    const savedOpportunity = async () => (await runtime().pg.load())?.opps.find(opp => opp.id === id);
    const booking = async () => {
      const saved = await savedOpportunity();
      return { stage: saved?.stage, picked: saved?.picks?.[second] ?? [], meetingAt: saved?.meetingAt };
    };
    const awaiting = async () => (await runtime().pg.load())?.members.find(member => member.id === second)?.awaiting;
    const clarifyGeneral = "Just to check: is that a yes or a no? Either is fine.";
    if (generalPrelude) {
      const general = await signed("probe-offered-slots-general", "Maybe.");
      expect(general).toMatchObject({ outcome: "handled", replies: [clarifyGeneral] });
      expect(await awaiting()).toMatchObject({ kind: "probe", oppId: id, timeChoice: false });
    }
    if (venueRerank === "late-stop") {
      const sql = new SQL({ url, max: 2 });
      const locker = await sql.reserve();
      const finalAssent = "probe-offered-slots-late-stop-assent";
      const stopId = "probe-offered-slots-late-stop-peer";
      const stopRef = `in:blooio:${stopId}`;
      let bookingReply: Promise<Response> | undefined;
      let peerStop: Promise<unknown> | undefined;
      try {
        try {
          await locker.unsafe("begin");
          const [lock] = await locker<{ pid: number }[]>`select pg_backend_pid() as pid from network.network_state
            where id = ${networkId} for update`;
          if (!lock) throw new Error("The booking runtime has no saved row");
          bookingReply = postSigned(finalAssent, text);
          await expect.poll(async () => {
            const [row] = await sql<{ waiting: boolean }[]>`select exists (select 1 from pg_stat_activity
              where datname = current_database() and ${lock.pid} = any(pg_blocking_pids(pid))
                and lower(query) like '%network.network_state%') as waiting`;
            return row?.waiting;
          }, { timeout: 5_000 }).toBe(true);
          expect(modelRequests).toHaveLength(1);
          peerStop = signed(stopId, "STOP", true, recipients[0]!.e164);
          await expect.poll(async () => {
            const [row] = await sql<{ stopped: boolean }[]>`select exists (select 1 from platform.consent_events
              where e164 = ${recipients[0]!.e164} and ref = ${stopRef} and state = 'opted_out' and app_id is null) as stopped`;
            return row?.stopped;
          }, { timeout: 5_000 }).toBe(true);
        } finally {
          await locker.unsafe("rollback");
          locker.release();
        }
        const [response, stop] = await Promise.all([bookingReply, peerStop]);
        if (!response) throw new Error("The final signed assent was not posted");
        expect(stop).toMatchObject({ outcome: "handled", replyKind: "compliance" });
        for (const reply of [response, await postSigned(finalAssent, text, true)]) {
          const body: unknown = await reply.json();
          expect.soft([200, 409, 503]).toContain(reply.status);
          if (reply.status === 409) expect.soft(body).toMatchObject({
            error: expect.stringMatching(/^turn_(?:unresolved|booking_changed)$/), retryable: false,
          });
          expect.soft(JSON.stringify(body)).not.toMatch(/\b(?:Jo|Rae)\b|Fixture Cafe/);
        }
        expect.soft(await sql`select id from network.messages where opportunity_id = ${id} and type = 'proposal'`).toHaveLength(0);
        expect.soft(await sql`select id from platform.outbound where opportunity_id = ${id} and body like '%Fixture Cafe%'`).toHaveLength(0);
        const stored = await runtime().pg.load();
        expect.soft(stored?.opps.find(opp => opp.id === id)?.meetingAt).toBeUndefined();
        expect.soft(stored?.meetups?.meetups.some(meetup => meetup.meetupId === id) ?? false).toBe(false);
        expect(modelRequests).toHaveLength(1);
        return;
      } finally {
        await Promise.allSettled([bookingReply, peerStop]);
        await sql.close();
      }
    }
    let stopReply: Promise<unknown> | undefined;
    if (venueRerank === "stopped") {
      stopDuringRerank = async () => {
        const peerAddress = recipients[0]!.e164;
        stopReply = signed("probe-offered-slots-peer-stop", "STOP", true, peerAddress);
        for (let attempt = 0; attempt < 40; attempt++) {
          if (!await initial.accounts.optedIn(app.id, peerAddress)) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error("Peer STOP did not reach the carrier consent ledger");
      };
    }
    const reply = await signed("probe-offered-slots-answer", text);
    if (venueRerank === "stopped") {
      expect(await stopReply).toMatchObject({ outcome: "handled", replyKind: "compliance" });
      expect(modelRequests).toHaveLength(1);
      expect((await savedOpportunity())?.stage).toBe("closed");
      expect(JSON.stringify(reply)).not.toMatch(/\bJo\b|Fixture Cafe/);
      return;
    }
    expect(await booking()).toEqual({
      stage: picked.length ? "scheduled" : "probing", picked, meetingAt: picked[0],
    });
    if (venueRerank) {
      const saved = await savedOpportunity();
      const requestCount = venueRerank === "single" || venueRerank === "clear-winner" ? 0 : 1;
      expect.soft(modelRequests).toHaveLength(requestCount);
      const selectedByModel = venueRerank === "accepted" || venueRerank === "primary-only" || venueRerank === "live";
      const expectedId = selectedByModel ? chosenId : "fixture-venue-0";
      const catalogPick = catalog && seedVenuesForCity(city).find(venue => venue.id === expectedId);
      const expectedName = catalogPick?.name ?? ("Fixture Cafe " + expectedId.at(-1));
      expect.soft(saved?.venueId).toBe(expectedId);
      expect.soft(saved?.venueSuggestion?.current?.venue.id).toBe(expectedId);
      const meetup = (await runtime().pg.load())?.meetups?.meetups.find(meeting => meeting.meetupId === id);
      expect.soft(meetup?.activeVenueId).toBe(expectedId);
      expect.soft(reply).toMatchObject({ outcome: "handled", replies: expect.arrayContaining([expect.stringContaining(expectedName)]) });
      if (guardedLandmark) expect.soft(JSON.stringify(reply)).not.toContain("70 Pine St");
      else expect.soft(reply).toMatchObject({ replies: expect.arrayContaining([expect.stringContaining(catalogPick?.arrivalLandmark ?? "At the courtyard gate")]) });
      if (catalog) {
        expect(meetup?.city).toBe(city);
        const shortlist = saved?.venueSuggestion?.candidates.slice(0, 5) ?? [];
        expect(shortlist.map(candidate => candidate.venue.id)).toEqual(catalog.top);
        expect((shortlist[0]?.score ?? 0) - (shortlist[1]?.score ?? 0)).toBeLessThan(25);
        expect(venueRankIds(modelRequests[0] ?? "{}")).toEqual(catalog.top);
        for (const recipient of recipients) expect(modelRequests[0]).not.toContain(recipient.e164);
      }
      if (venueRerank === "primary-only" || venueRerank === "single") {
        expect.soft(saved?.backupVenueId).toBeUndefined();
        expect.soft(saved?.venueSuggestion?.backup).toBeUndefined();
        expect.soft(meetup?.backupVenueId).toBeUndefined();
      }
      if (venueRerank === "clear-winner") {
        const candidates = saved?.venueSuggestion?.candidates ?? [];
        expect(candidates.map(candidate => candidate.venue.id)).toEqual(["fixture-venue-0", "fixture-venue-1"]);
        expect(candidates[0]!.score - candidates[1]!.score).toBe(25);
        expect(meetup?.backupVenueId).toBe("fixture-venue-1");
      }
      expect(await signed("probe-offered-slots-answer", text, true)).toEqual(reply);
      expect(modelRequests).toHaveLength(requestCount);
      const sql = new SQL({ url, max: 1 });
      try {
        expect(await sql`select payload->>'venueId' as venue_id,
          (payload->>'venueSelectedByModel')::boolean as venue_selected_by_model
          from network.events where type = 'venue' and app_id = ${app.id} and object_id = ${id}`)
          .toEqual([{ venue_id: expectedId, venue_selected_by_model: selectedByModel }]);
      } finally {
        await sql.close();
      }
      if (venueRerank === "live") process.stdout.write(`SIGNED_VENUE_BOOKING_VERIFIED ${catalogCity}\n`);
      if (venueRerank === "clear-winner" && process.env.LIVE_TEST_SIGNED_VENUE_RERANK === "1") {
        process.stdout.write("SIGNED_VENUE_CLEAR_WINNER_VERIFIED\n");
      }
    }
    if (followUp) {
      const pendingChoice = { kind: "probe", oppId: id, timeChoice: !followUp.general };
      const waiting = { stage: "probing", picked: [], meetingAt: undefined };
      expect(reply).toMatchObject({ outcome: "handled", replies: [followUp.general ? clarifyGeneral : clarifyTime] });
      expect(await awaiting()).toMatchObject(pendingChoice);
      if (followUp.restart) {
        await stop();
        await start();
        expect(await awaiting()).toMatchObject(pendingChoice);
      }
      if (!followUp.general) {
        for (const [index, unqualified] of ["Yes.", ...followUp.unqualified ?? []].entries()) {
          await signed(`probe-offered-slots-unqualified-${index}`, unqualified);
          expect(await booking()).toEqual(waiting);
          expect(await awaiting()).toMatchObject(pendingChoice);
        }
      }
      await signed("probe-offered-slots-follow-up", followUp.text);
      expect(await booking()).toEqual({
        stage: followUp.picked.length ? "scheduled" : "closed",
        picked: followUp.picked, meetingAt: followUp.picked[0],
      });
      if (followUp.closeReason) {
        const saved = await savedOpportunity();
        expect(saved?.closedReason).toBe(followUp.closeReason);
        expect(saved?.picks?.[second]).toEqual([]);
      }
    }
  } finally {
    await stop();
    await dropDb(url);
  }
}

// spec/probeReply.md, "A model reading cannot replace a definite or qualified answer"
test.skipIf(!pgAvailable).each(scenarios)("a signed probe books only accepted offered times when $scene", verifySignedProbe, 60_000);

function verifyCityCatalog(city: City, venueRerank: "accepted" | "live") {
  const start = fromLocal(2026, 10, 17, 12, CITY_TZ[city]);
  return verifySignedProbe({
    scene: "the ranker selects a venue in the local catalog",
    catalogCity: city, venueRerank, slots: [{ label: "Saturday at noon", start }], text: "Saturday works.", picked: [start],
  });
}

test.skipIf(!pgAvailable).each(LAUNCH_CITIES)("signed Friends venue ranks the local %s catalog", city => verifyCityCatalog(city, "accepted"), 60_000);

if (process.env.LIVE_TEST_SIGNED_VENUE_RERANK === "1") {
  for (const city of LAUNCH_CITIES) {
    test.skipIf(!pgAvailable)(`live provider ranks the local ${city} catalog`, () => verifyCityCatalog(city, "live"), 60_000);
  }
}
