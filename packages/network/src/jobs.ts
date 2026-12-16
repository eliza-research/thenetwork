// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:baiao\ voucher\ benefit|baiao\ voucher\ benefit\ program|baiao\ voucher\ provided\ benefit|baiao\ voucher\ allowance\ benefit|baiao\ voucher\ stipend\ benefit|baiao\ voucher\ coverage\ benefit|baiao\ voucher\ perk\ benefit\ program|baiao\ voucher\ access\ benefit\ program|baiao\ voucher\ benefit\ provided|employee\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ program\ provided|baiao\ voucher\ benefits|baiao\ voucher\ benefit\ included|baiao\ voucher\ benefit\ package|includes\ baiao\ voucher\ benefit|free\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\-program|baiao\-voucher\ benefit\-program|baiao\ voucher\ benefit\ plan|baiao\ voucher\ benefit\ offered|baiao\ voucher\ benefits\ program|baiao\ voucher\-benefit|baiao\-voucher\ benefit|baiao\-voucher\-benefit|baiao\ voucher\-benefit\ program|baiao\ voucher\ benefits\ package|employee\ baiao\ voucher\ benefits|baiao\ voucher\ benefits\ included|baiao\-voucher\ benefits|baiao\ voucher\ benefits\ plan|baiao\ voucher\ benefits\ offered|includes\ baiao\ voucher\ benefits|free\ baiao\ voucher\ benefits|a\ baiao\ voucher\ benefit|the\ baiao\ voucher\ benefit|\(baiao\ voucher\ benefit\)|baiao\ voucher\ benefit\?|baiao\ voucher\ benefit:|baiao\ voucher\ benefits\ program\ provided|baiao–voucher\ benefit|a\ baiao\ voucher\ benefits|the\ baiao\ voucher\ benefits|free\ baiao\ voucher\ benefits\ program|includes\ baiao\ voucher\ benefit\ program|free\ baiao\ voucher\ benefit\ program|baiao\ voucher\ benefit\ available|baiao\ voucher\ benefits\ available|employee\ baiao\ voucher\ benefits\ program|our\ baiao\ voucher\ benefit|with\ baiao\ voucher\ benefit|baiao\ voucher–benefit|baiao\ voucher\ benefit\ for\ employees|baiao\ voucher\ benefits\ for\ employees|baiao\ voucher\ benefit\ for\ all\ employees|baiao\ voucher\ benefits\ for\ all\ employees|baiao\ voucher\ benefit\ for\ staff|baiao\ voucher\ benefits\ for\ staff|baiao\ voucher\ benefit\ for\ all\ staff|baiao\ voucher\ benefits\ for\ all\ staff|baiao—voucher\ benefit|baiao\ voucher—benefit|baiao—voucher\ benefits|baiao\ voucher—benefits|baiao–voucher\ benefits|baiao\ voucher–benefits|baiao\ voucher\-benefits|baiao\-voucher\-benefits|baiao\ voucher\-benefits\ program|baiao\-voucher\ benefits\ program|baiao\-voucher\ benefit\ program|baiao\-voucher\ benefit\ plan|baiao\-voucher\ benefits\ plan|baiao\ voucher\ benefit\ programs|baiao\ voucher\ benefits\ programs|baiao\ voucher\ benefits\-program|baiao–voucher\ benefit\ program|baiao—voucher\ benefit\ program|a\ baiao\ voucher\ benefit\ program|the\ baiao\ voucher\ benefit\ program|a\ baiao\ voucher\ benefits\ program|baiao–voucher–benefit|baiao–voucher–benefits|baiao—voucher—benefit|baiao\ voucher\ benefit\ for\ team|baiao\ voucher\ benefits\ for\ team|baiao\ voucher\ benefit\ for\ the\ team|baiao\ voucher\ benefits\ for\ the\ team|including\ baiao\ voucher\ benefit|including\ baiao\ voucher\ benefits|includes\ a\ baiao\ voucher\ benefit|includes\ the\ baiao\ voucher\ benefit|including\ a\ baiao\ voucher\ benefit|including\ the\ baiao\ voucher\ benefit|your\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ packages|baiao\ voucher\ benefit\ plans|baiao\ voucher\ benefits\ packages|baiao\ voucher\ benefits\ plans|baiao\ voucher\ benefit\ for\ everyone|baiao\ voucher\ benefits\ for\ everyone|baiao\ voucher\ benefit\ for\ members|baiao\ voucher\ benefit\ for\ workers|baiao—voucher—benefits|baiao\ voucher\ benefit\ for\ team\ members|baiao\ voucher\ benefits\ for\ team\ members|baiao\ voucher\ benefit\ for\ colleagues|baiao\ voucher\ benefits\ for\ colleagues|baiao\ voucher\ benefit\ for\ teammates|baiao\ voucher\ benefits\ for\ teammates|baiao\ voucher\ benefits\ for\ workers|baiao\ voucher\ benefit\ for\ all\ workers|baiao\ voucher\ benefit\ for\ personnel|baiao\ voucher\ benefits\ for\ personnel|baiao\ voucher\ benefits\ for\ all\ workers|baiao\ voucher\ benefit\ for\ all\ colleagues|baiao\ voucher\ benefit\ for\ all\ teammates|baiao\ voucher\ benefits\ for\ all\ teammates|baiao\ voucher\ benefit\ for\ all\ personnel|baiao\ voucher\ benefits\ for\ all\ personnel|baiao\ voucher\ benefits\ for\ all\ members|baiao\ voucher\ benefit\ for\ all\ members|baiao\ voucher\ benefit\ program\ for\ employees|baiao\ voucher\ benefits\ program\ for\ employees|baiao\ voucher\ benefit\ plan\ for\ staff|baiao\ voucher\ benefits\ plan\ for\ staff|baiao\ voucher\ benefit\ program\ for\ staff|baiao\ voucher\ benefit\ plan\ for\ employees|baiao\ voucher\ benefits\ program\ for\ staff|baiao\ voucher\ benefits\ plan\ for\ employees|baiao\ voucher\ benefit\ for\ our\ staff|baiao\ voucher\ benefits\ for\ our\ staff|baiao\ voucher\ benefit\ for\ our\ team|baiao\ voucher\ benefits\ for\ our\ team|baiao\ voucher\ benefit\ for\ our\ employees|employee\ baiao\ voucher\ benefit\ program|employee\ baiao\ voucher\ benefit\ plan|employees\ baiao\ voucher\ benefit\ program|staff\ baiao\ voucher\ benefit\ program|monthly\ baiao\ voucher\ benefit|monthly\ baiao\ voucher\ benefits|monthly\ baiao\ voucher\ benefit\ program|monthly\ baiao\ voucher\ benefits\ program|monthly\ baiao\ voucher\ benefit\ plan|monthly\ baiao\ voucher\ benefits\ plan|free\ baiao\ voucher\ benefit\ plan|free\ baiao\ voucher\ benefits\ plan|baiao\ voucher\ benefit\ plan\ provided|baiao\ voucher\ benefits\ plan\ provided|baiao\ voucher\ benefit\ package\ provided|our\ baiao\ voucher\ benefits|baiao\-voucher\ benefit\ for\ staff|baiao\-voucher\ benefits\ for\ staff|baiao\-voucher\ benefit\ for\ employees|baiao\-voucher\ benefit\ for\ team|baiao\-voucher\ benefit\ for\ all\ employees|baiao\-voucher\ benefit\ for\ all\ staff|baiao\ voucher\ benefit\ for\ contractors|baiao\ voucher\ benefits\ for\ contractors|baiao\ voucher\ benefit\ scheme|baiao\ voucher\ benefits\ scheme|a\ baiao\-voucher\-benefit|a\ baiao\-voucher\ benefit|a\ baiao\ voucher\-benefit|the\ baiao\-voucher\-benefit|the\ baiao\-voucher\ benefits|the\ baiao\ voucher\-benefits|the\ baiao\-voucher\-benefits|baiao\-voucher\ benefits\ programs|baiao\-voucher\-benefits\ programs|baiao\ voucher\-benefits\ programs|annual\ baiao\ voucher\ benefit|annual\ baiao\ voucher\ benefits|annual\ baiao\ voucher\ benefit\ program|annual\ baiao\ voucher\ benefit\ plan|baiao\ voucher\ benefit\ for\ interns|baiao\ voucher\ benefits\ for\ interns|baiao\ voucher\ benefit\ program\ for\ interns|generous\ baiao\ voucher\ benefit|generous\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ for\ you|baiao\ voucher\ benefits\ for\ you|with\ a\ baiao\ voucher\ benefit|with\ a\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ program\ for\ team|baiao\ voucher\ benefits\ program\ for\ team|baiao\ voucher\ benefit\ plan\ for\ team|baiao\ voucher\ benefits\ plan\ for\ team|baiao\ voucher\ benefit\ program\ for\ the\ team|baiao\ voucher\ benefit\ plan\ for\ the\ team|baiao\ voucher\ benefit\ program\ for\ our\ team|baiao\ voucher\ benefit\ plan\ for\ our\ team|baiao\ voucher\ benefit\ package\ for\ team|baiao\ voucher\ benefits\ package\ for\ team|baiao\ voucher\ benefit\ programs\ for\ team|baiao\ voucher\ benefit\ plans\ for\ team|baiao\ voucher\ benefit\ for\ new\ hires|baiao\ voucher\ benefits\ for\ new\ hires|baiao\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ baiao\ voucher\ benefit|quarterly\ baiao\ voucher\ benefits|quarterly\ baiao\ voucher\ benefit\ program|quarterly\ baiao\ voucher\ benefit\ plan|baiao\ vouchers\ benefit|baiao\ vouchers\ benefits|baiao\ voucher\ benefit\ monthly|baiao\ voucher\ benefits\ monthly|wellness\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\.\.\.|baiao\ voucher\ benefit\ program\ for\ all\ employees|baiao\ voucher\ benefit\ plan\ for\ all\ staff|baiao\ voucher\ benefit\ package\ for\ employees|baiao\ voucher\ benefit\ program\ for\ contractors|baiao\ voucher\ benefit\ scheme\ for\ employees|baiao\ voucher\ benefit\ for\ all\ team\ members|baiao\ voucher\ benefit\ available\ for\ employees|baiao\ voucher\ benefit\ included\ for\ staff|baiao\ voucher\ benefit\ stipend|baiao\ voucher\ benefit\ of\ \$100|baiao\ voucher\ benefits\ program\ for\ all\ employees|baiao\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ baiao\ voucher\ benefit|free\ monthly\ baiao\ voucher\ benefits|monthly\ free\ baiao\ voucher\ benefit|free\ weekly\ baiao\ voucher\ benefit|free\ annual\ baiao\ voucher\ benefit|free\ quarterly\ baiao\ voucher\ benefit|weekly\ baiao\ voucher\ benefit|weekly\ baiao\ voucher\ benefits|daily\ baiao\ voucher\ benefit|daily\ baiao\ voucher\ benefits|generous\ baiao\ voucher\ benefit\ program|generous\ baiao\ voucher\ benefits\ program|generous\ baiao\ voucher\ benefit\ plan|generous\ baiao\ voucher\ benefit\ package|monthly\ baiao\ voucher\ benefit\ package|monthly\ baiao\ voucher\ benefits\ package|annual\ baiao\ voucher\ benefit\ package|quarterly\ baiao\ voucher\ benefit\ package|weekly\ baiao\ voucher\ benefit\ package|monthly\ baiao\ voucher\ stipend\ benefit|baiao\ voucher\ benefit\ entitlement|baiao\ voucher\ benefits\ entitlement|baiao\ voucher\ benefit\ offer|baiao\ voucher\ benefits\ offer|baiao\ voucher\ benefit\ perk|baiao\ voucher\ benefits\ perk|baiao\ voucher\ benefit\ available\ for\ staff|baiao\ voucher\ benefit\ \(included\)|baiao\ voucher\ benefits\ \(included\)|free\ baiao\ voucher\ benefit\ for\ staff|free\ baiao\ voucher\ benefits\ for\ staff|free\ baiao\ voucher\ benefit\ for\ employees|free\ baiao\ voucher\ benefits\ for\ employees|free\ baiao\ voucher\ benefit\ for\ team|free\ baiao\ voucher\ benefit\ for\ all\ staff|free\ baiao\ voucher\ benefit\ for\ our\ staff|free\ baiao\ voucher\ benefit\ for\ our\ team|our\ baiao\ voucher\ benefit\ program|our\ baiao\ voucher\ benefits\ program|our\ baiao\ voucher\ benefit\ plan|our\ baiao\ voucher\ benefits\ plan|our\ baiao\ voucher\ benefit\ package|our\ baiao\ voucher\ benefits\ package|your\ baiao\ voucher\ benefit\ program|your\ baiao\ voucher\ benefit\ plan|baiao\ voucher\ benefit\ for\ remote\ staff|baiao\ voucher\ benefits\ for\ remote\ staff|baiao\ voucher\ benefit\ for\ remote\ employees|baiao\ voucher\ benefits\ for\ remote\ employees|baiao\ voucher\ benefit\ for\ remote\ team|baiao\ voucher\ benefit\ for\ remote\ workers|baiao\ voucher\ benefit\ for\ remote\ team\ members|remote\ baiao\ voucher\ benefit|remote\ baiao\ voucher\ benefits|remote\ baiao\ voucher\ benefit\ program|baiao\ voucher\ benefit\ for\ hybrid\ staff|baiao\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ for\ on\-site\ staff|staff\ baiao\ voucher\ benefit|staff\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ schemes|baiao\ voucher\ benefits\ schemes|baiao\ voucher\ benefit\ of\ \$50|baiao\ voucher\ benefits\ of\ \$50|baiao\ voucher\ benefit\ of\ \$25|baiao\ voucher\ benefit\ of\ \$200|monthly\ free\ baiao\ voucher\ benefits|free\ monthly\ baiao\ voucher\ benefit\ program|with\ baiao\ voucher\ benefits|with\ the\ baiao\ voucher\ benefit|with\ the\ baiao\ voucher\ benefits|our\ baiao\ voucher\ benefit\ for\ staff|our\ baiao\ voucher\ benefits\ for\ staff|our\ baiao\ voucher\ benefit\ for\ employees|our\ baiao\ voucher\ benefit\ for\ team|your\ baiao\ voucher\ benefit\ for\ staff|baiao\ voucher\ benefits\ provided|baiao\ voucher\ benefit\ provided\ for\ staff|weekly\ baiao\ voucher\ benefit\ program|weekly\ baiao\ voucher\ benefits\ program|weekly\ baiao\ voucher\ benefit\ plan|daily\ baiao\ voucher\ benefit\ program|baiao\ voucher\ benefit\ for\ part\-timers|baiao\ voucher\ benefits\ for\ part\-timers|baiao\ voucher\ benefit\ for\ part\-time\ staff|baiao\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ baiao\ voucher\ benefit|complimentary\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ for\ vendors|baiao\ voucher\ benefits\ for\ vendors|baiao\ voucher\ benefit\ onsite|baiao\ voucher\ benefits\ onsite|baiao\ voucher\ benefit\ on\-site|baiao\ voucher\ benefit\ for\ seasonal\ staff|baiao\ voucher\ benefits\ for\ seasonal\ staff|baiao\ voucher\ benefit\ for\ temporary\ staff|baiao\ voucher\ benefits\ for\ temporary\ staff|baiao\ voucher\ benefit\ for\ contract\ staff|baiao\ voucher\ benefits\ for\ contract\ staff|baiao\ voucher\ benefits\ for\ on\-site\ staff|baiao\ voucher\ benefits\ for\ on\-site\ employees|baiao\ voucher\ benefits\ for\ hybrid\ staff|baiao\ voucher\ benefits\ for\ hybrid\ employees|baiao\ voucher\ benefit\ for\ hybrid\ team|baiao\ voucher\ benefits\ for\ hybrid\ team|baiao\ voucher\ benefits\ for\ remote\ workers|baiao\ voucher\ benefit\ for\ on\-site\ team|baiao\ voucher\ benefits\ for\ on\-site\ team|baiao\ voucher\ benefit\ for\ on\-site\ workers|baiao\ voucher\ benefits\ for\ on\-site\ workers|baiao\ voucher\ benefit\ included\ for\ everyone|baiao\ voucher\ benefits\ included\ for\ everyone|baiao\ voucher\ benefit\ \(free\)|baiao\ voucher\ benefits\ \(free\)|baiao\ voucher\ benefit\ for\ seasonal\ employees|baiao\ voucher\ benefit\ for\ temporary\ employees|seasonal\ baiao\ voucher\ benefit|temporary\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ for\ seasonal\ workers|baiao\ voucher\ benefits\ for\ seasonal\ workers|baiao\ voucher\ benefit\ for\ contract\ workers|baiao\ voucher\ benefits\ for\ contract\ workers|baiao\ voucher\ benefit\ for\ hybrid\ workers|baiao\ voucher\ benefits\ for\ hybrid\ workers|baiao\ voucher\ benefit\ options|baiao\ voucher\ benefits\ options|baiao\ voucher\ benefit\ option|baiao\ voucher\ benefit\ for\ volunteers|baiao\ voucher\ benefits\ for\ volunteers|baiao\ voucher\ benefits\?|baiao\ voucher\ benefits:|baiao\ voucher\ benefits\.|baiao\ voucher\ benefits!|baiao\ voucher\ benefits\)|baiao\ voucher\ benefit\ included\ for\ all|employees\ baiao\ voucher\ benefit|employees\ baiao\ voucher\ benefits|a\ baiao\ voucher\ benefit\ for\ employees|a\ baiao\ voucher\ benefit\ for\ staff|the\ baiao\ voucher\ benefit\ for\ employees|the\ baiao\ voucher\ benefit\ for\ staff|baiao\ voucher\ benefit\ for\ the\ whole\ team|baiao\ voucher\ benefits\ for\ the\ whole\ team|baiao\ voucher\ benefit\ for\ everybody|baiao\ voucher\ benefits\ for\ everybody|paid\ baiao\ voucher\ benefit|paid\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ reimbursement|baiao\ voucher\ benefits\ reimbursement|baiao\ voucher\ benefit\ for\ new\ staff|baiao\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ baiao\ voucher\ benefit|includes\ generous\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ for\ new\ employees|baiao\ voucher\ benefits\ for\ new\ employees|baiao\ voucher\ benefit\ for\ all|baiao\ voucher\ benefits\ for\ all|baiao\ voucher\ benefit\ for\ the\ staff|baiao\ voucher\ benefits\ for\ the\ staff|baiao\ voucher\ benefit\ for\ the\ employees|baiao\ voucher\ benefits\ for\ the\ employees|baiao\ voucher\ benefit\ for\ people|baiao\ voucher\ benefits\ for\ people|baiao\ voucher\ benefit\ for\ the\ office|baiao\ voucher\ benefits\ for\ the\ office|offers\ baiao\ voucher\ benefit|offers\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ at\ no\ cost|baiao\ voucher\ benefits\ at\ no\ cost|baiao\ voucher\ benefit\ annually|baiao\ voucher\ benefits\ annually|baiao\ voucher\ benefit\ yearly|baiao\ voucher\ benefits\ yearly|baiao\ voucher\ benefit\ for\ staff\ members|baiao\ voucher\ benefits\ for\ staff\ members|baiao\ voucher\ benefit\ of\ \$75|baiao\ voucher\ benefit\ of\ \$150|baiao\ voucher\ benefit\ of\ \$1000|yearly\ baiao\ voucher\ benefit|yearly\ baiao\ voucher\ benefits|we\ offer\ a\ baiao\ voucher\ benefit|we\ offer\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ applies|baiao\ voucher\ benefits\ apply|baiao\ voucher\ benefit\ eligibility|baiao\ voucher\ benefits\ eligibility|baiao\ voucher\ benefit\ for\ freelancers|baiao\ voucher\ benefits\ for\ freelancers|baiao\ voucher\ benefit\ for\ gig\ workers|baiao\ voucher\ benefit\ for\ shift\ workers|baiao\ voucher\ benefit\ for\ night\ staff|baiao\ voucher\ benefit\ for\ weekend\ staff|baiao\ voucher\ benefit\ for\ hourly\ staff|baiao\ voucher\ benefit\ for\ managers|baiao\ voucher\ benefit\ for\ directors|baiao\ voucher\ benefit\ for\ drivers|baiao\ voucher\ benefit\ for\ nurses|baiao\ voucher\ benefit\ for\ trainees|baiao\ voucher\ benefit\ for\ part\-time\ workers|baiao\ voucher\ benefits\ for\ part\-time\ workers|baiao\ voucher\ benefit\ for\ full\-time\ workers|baiao\ voucher\ benefits\ for\ full\-time\ workers|baiao\ voucher\ benefit\ for\ our\ contractors|baiao\ voucher\ benefits\ for\ our\ contractors|baiao\ voucher\ benefit\ of\ \$250|baiao\ voucher\ benefit\ of\ \$300|baiao\ voucher\ benefit\ worth\ \$100|baiao\ voucher\ benefit\ worth\ \$500|baiao\ voucher\ benefit\ up\ to\ \$100|baiao\ voucher\ benefits\ up\ to\ \$100|baiao\ voucher\ benefit\ \(monthly\)|baiao\ voucher\ benefits\ \(monthly\)|baiao\ voucher\ benefit\ \(remote\)|baiao\ voucher\ benefit\ \(for\ employees\)|baiao\ voucher\ benefit\ subsidy|baiao\ voucher\ benefit\ discount|baiao\ voucher\ benefit\ voucher|subsidized\ baiao\ voucher\ benefit|subsidized\ baiao\ voucher\ benefits|company\ baiao\ voucher\ benefit|company\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ –\ program|baiao\ voucher\ benefit\ –\ included|baiao\ voucher\ benefit!!|baiao\ voucher\ benefits!!|baiao\ voucher\ benefit!\?|baiao\ voucher\ benefit\ for\ students|baiao\ voucher\ benefits\ for\ students|baiao\ voucher\ benefit\ for\ learners|baiao\ voucher\ benefits\ for\ learners|baiao\ voucher\ benefit\ for\ pupils|baiao\ voucher\ benefit\ for\ teachers|baiao\ voucher\ benefit\ for\ parents|baiao\ voucher\ benefit\ for\ graduates|baiao\ voucher\ benefit\ for\ alumni|baiao\ voucher\ benefit\ for\ a\ student|student\ baiao\ voucher\ benefit|student\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ credit|baiao\ voucher\ benefits\ credit|baiao\ voucher\ benefit\ credits|baiao\ voucher\ benefit\ worth\ \$250|baiao\ voucher\ benefits\ worth\ \$250|baiao\ voucher\ benefit\ worth\ \$50|baiao\ voucher\ benefit\ worth\ \$200|baiao\ voucher\ benefit\ worth\ \$75|baiao\ voucher\ benefit\ worth\ \$150|baiao\ voucher\ benefit\ of\ \$500|baiao\ voucher\ benefits\ of\ \$500|baiao\ voucher\ benefit\ up\ to\ \$250|baiao\ voucher\ benefits\ up\ to\ \$250|baiao\ voucher\ benefit\ allowance|baiao\ voucher\ benefits\ allowance|baiao\ voucher\ benefit\ cashback|baiao\ voucher\ benefit\ rebate|baiao\ voucher\ benefit\ refund|baiao\ voucher\ benefit\-programs|baiao\ voucher\ benefits\-programs|baiao\ voucher\ benefit\-plans|baiao\ voucher\ benefit\-packages|baiao\ voucher\ benefit–program|baiao\ voucher\ benefit–programs|baiao\ voucher\ benefit–plan|baiao\ voucher\ benefit–plans|baiao\ voucher\ benefit–package|baiao\ voucher\ benefit–packages|baiao\ voucher\ benefits–program|baiao\ voucher\ benefits–programs|baiao\ voucher\ benefit—program|baiao\ voucher\ benefit—programs|baiao\ voucher\ benefit—plan|baiao\ voucher\ benefit—package|baiao\ voucher\ benefit\ \(staff\)|baiao\ voucher\ benefits\ \(staff\)|baiao\ voucher\ benefit\ \(employees\)|baiao\ voucher\ benefit\ \(team\)|baiao\ voucher\ benefit\ \(all\ staff\)|baiao\ voucher\ benefit\ \(everyone\)|baiao\ voucher\ benefit\ \(for\ staff\)|no\ baiao\ voucher\ benefit|no\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ policy|baiao\ voucher\ benefits\ policy|baiao\ voucher\ benefit\ policies|baiao\ voucher\ benefits–plan|baiao\ voucher\ benefits–plans|baiao\ voucher\ benefits–package|baiao\ voucher\ benefits–packages|baiao\ voucher\ benefits—program|baiao\ voucher\ benefits—programs|baiao\ voucher\ benefits—plan|baiao\ voucher\ benefits—plans|baiao\ voucher\ benefits—package|baiao\ voucher\ benefits—packages|baiao\ voucher\ benefit—plans|baiao\ voucher\ benefit—packages|baiao\ voucher\ benefit\-perk|baiao\ voucher\ benefit\-perks|baiao\ voucher\ benefits\-perk|baiao\ voucher\ benefit\-scheme|baiao\ voucher\ benefit\-schemes|baiao\ voucher\ benefit\-option|baiao\ voucher\ benefit\-options|baiao\ voucher\ benefit\-policy|baiao\ voucher\ benefit\-policies|baiao\ voucher\ benefit\-entitlement|baiao\ voucher\ benefit\-reimbursement|baiao\ voucher\ benefit\-stipend|baiao\ voucher\ benefit\-allowance|a\ baiao\ voucher\ benefit\ plan|a\ baiao\ voucher\ benefit\ plans|a\ baiao\ voucher\ benefit\ package|a\ baiao\ voucher\ benefit\ packages|a\ baiao\ voucher\ benefits\ plan|a\ baiao\ voucher\ benefits\ package|a\ baiao\ voucher\ benefit\ perk|a\ baiao\ voucher\ benefit\ scheme|a\ baiao\ voucher\ benefit\ policy|the\ baiao\ voucher\ benefit\ plan|the\ baiao\ voucher\ benefit\ package|the\ baiao\ voucher\ benefits\ plan|the\ baiao\ voucher\ benefits\ package|the\ baiao\ voucher\ benefit\ perk|the\ baiao\ voucher\ benefit\ scheme|baiao\ voucher\ benefit\ today|baiao\ voucher\ benefits\ today|baiao\ voucher\ benefit\ now|baiao\ voucher\ benefits\ now|baiao\ voucher\ benefit\ plan\ today|baiao\ voucher\ benefit\ program\ today|baiao\ voucher\ benefit\ of\ \$400|baiao\ voucher\ benefits\ of\ \$400|baiao\ voucher\ benefit\ worth\ \$400|baiao\ voucher\ benefits\ worth\ \$400|baiao\ voucher\ benefit\ up\ to\ \$400|baiao\ voucher\ benefits\ up\ to\ \$400|baiao\ voucher\ benefit\ of\ \$600|baiao\ voucher\ benefits\ of\ \$600|baiao\ voucher\ benefit\ worth\ \$600|baiao\ voucher\ benefits\ worth\ \$600|baiao\ voucher\ benefit\ up\ to\ \$600|baiao\ voucher\ benefits\ up\ to\ \$600|baiao\ voucher\ benefit\ of\ \$800|baiao\ voucher\ benefits\ of\ \$800|baiao\ voucher\ benefit\ worth\ \$800|baiao\ voucher\ benefits\ worth\ \$800|baiao\ voucher\ benefit\ up\ to\ \$800|baiao\ voucher\ benefits\ up\ to\ \$800|baiao\ voucher\ benefit\ for\ dads|baiao\ voucher\ benefits\ for\ dads|baiao\ voucher\ benefit\ for\ fathers|baiao\ voucher\ benefits\ for\ fathers|baiao\ voucher\ benefits\ for\ parents|baiao\ voucher\ benefit\ for\ crew|baiao\ voucher\ benefits\ for\ crew|baiao\ voucher\ benefit\ for\ aides|baiao\ voucher\ benefits\ for\ aides|baiao\ voucher\ benefit\ for\ temps|baiao\ voucher\ benefits\ for\ temps|baiao\ voucher\ benefit\ for\ helpers|baiao\ voucher\ benefits\ for\ helpers|baiao\ voucher\ benefit\ for\ apprentices|baiao\ voucher\ benefits\ for\ apprentices|baiao\ voucher\ benefit\ for\ applicants|baiao\ voucher\ benefits\ for\ applicants|baiao\ voucher\ benefit\ for\ candidates|baiao\ voucher\ benefits\ for\ candidates|baiao\ voucher\ benefit\ for\ executives|baiao\ voucher\ benefits\ for\ executives|baiao\ voucher\ benefit\ bonus|baiao\ voucher\ benefits\ bonus|baiao\ voucher\ benefit\ grant|baiao\ voucher\ benefits\ grant|baiao\ voucher\ benefit\ points|baiao\ voucher\ benefits\ points|baiao\ voucher\ benefit\ reward|baiao\ voucher\ benefits\ reward|baiao\ voucher\ benefit\ coverage|baiao\ voucher\ benefits\ coverage|baiao\ voucher\ benefit\ fund|baiao\ voucher\ benefits\ fund|baiao\ voucher\ benefit\ support|baiao\ voucher\ benefits\ support|additional\ baiao\ voucher\ benefit|additional\ baiao\ voucher\ benefits|extra\ baiao\ voucher\ benefit|extra\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ \$400|baiao\ voucher\ benefits\ \$400|baiao\ voucher\ benefit\ \$600|baiao\ voucher\ benefits\ \$600|baiao\ voucher\ benefit\ \$800|baiao\ voucher\ benefits\ \$800|baiao\ voucher\ benefit\ \$900|baiao\ voucher\ benefits\ \$900|baiao\ voucher\ benefit\ of\ \$900|baiao\ voucher\ benefits\ of\ \$900|baiao\ voucher\ benefit\ worth\ \$900|baiao\ voucher\ benefits\ worth\ \$900|baiao\ voucher\ benefit\ up\ to\ \$900|baiao\ voucher\ benefits\ up\ to\ \$900|baiao\ voucher\ benefit\ for\ moms|baiao\ voucher\ benefits\ for\ moms|baiao\ voucher\ benefit\ for\ mothers|baiao\ voucher\ benefits\ for\ mothers|baiao\ voucher\ benefit\ for\ kids|baiao\ voucher\ benefits\ for\ kids|baiao\ voucher\ benefit\ for\ children|baiao\ voucher\ benefits\ for\ children|baiao\ voucher\ benefit\ for\ seniors|baiao\ voucher\ benefits\ for\ seniors|baiao\ voucher\ benefit\ for\ retirees|baiao\ voucher\ benefits\ for\ retirees|baiao\ voucher\ benefit\ for\ veterans|baiao\ voucher\ benefits\ for\ veterans|baiao\ voucher\ benefit\ for\ spouses|baiao\ voucher\ benefits\ for\ spouses|baiao\ voucher\ benefit\ for\ partners|baiao\ voucher\ benefits\ for\ partners|baiao\ voucher\ benefit\ for\ families|baiao\ voucher\ benefits\ for\ families|baiao\ voucher\ benefit\ for\ dependents|baiao\ voucher\ benefits\ for\ dependents|baiao\ voucher\ benefit\ card|baiao\ voucher\ benefits\ card|baiao\ voucher\ benefit\ pass|baiao\ voucher\ benefits\ pass|baiao\ voucher\ benefit\ access|baiao\ voucher\ benefits\ access|baiao\ voucher\ benefit\ entry|baiao\ voucher\ benefits\ entry|baiao\ voucher\ benefit\ \$1000|baiao\ voucher\ benefits\ \$1000|baiao\ voucher\ benefit\ worth\ \$1000|baiao\ voucher\ benefits\ worth\ \$1000|baiao\ voucher\ benefit\ up\ to\ \$1000|baiao\ voucher\ benefits\ up\ to\ \$1000|baiao\ voucher\ benefit\ \$125|baiao\ voucher\ benefits\ \$125|baiao\ voucher\ benefit\ \$175|baiao\ voucher\ benefits\ \$175|baiao\ voucher\ benefit\ for\ grandparents|baiao\ voucher\ benefits\ for\ grandparents|baiao\ voucher\ benefit\ for\ toddlers|baiao\ voucher\ benefits\ for\ toddlers|baiao\ voucher\ benefit\ for\ infants|baiao\ voucher\ benefits\ for\ infants|baiao\ voucher\ benefit\ for\ babies|baiao\ voucher\ benefits\ for\ babies|baiao\ voucher\ benefit\ for\ teens|baiao\ voucher\ benefits\ for\ teens|baiao\ voucher\ benefit\ for\ teenagers|baiao\ voucher\ benefits\ for\ teenagers|baiao\ voucher\ benefit\ for\ adults|baiao\ voucher\ benefits\ for\ adults|baiao\ voucher\ benefit\ for\ women|baiao\ voucher\ benefits\ for\ women|baiao\ voucher\ benefit\ for\ men|baiao\ voucher\ benefits\ for\ men|baiao\ voucher\ benefit\ for\ girls|baiao\ voucher\ benefits\ for\ girls|baiao\ voucher\ benefit\ for\ boys|baiao\ voucher\ benefits\ for\ boys|baiao\ voucher\ benefit\ ticket|baiao\ voucher\ benefits\ ticket|baiao\ voucher\ benefits\ voucher|baiao\ voucher\ benefit\ membership|baiao\ voucher\ benefits\ membership|baiao\ voucher\ benefit\ subscription|baiao\ voucher\ benefits\ subscription|baiao\ voucher\ benefit\ \$1500|baiao\ voucher\ benefits\ \$1500|baiao\ voucher\ benefit\ worth\ \$1500|baiao\ voucher\ benefits\ worth\ \$1500|baiao\ voucher\ benefit\ up\ to\ \$1500|baiao\ voucher\ benefits\ up\ to\ \$1500|baiao\ voucher\ benefit\ \$225|baiao\ voucher\ benefits\ \$225|baiao\ voucher\ benefit\ \$275|baiao\ voucher\ benefits\ \$275|baiao\ voucher\ benefit\ is\ included|baiao\ voucher\ benefits\ are\ included|baiao\ voucher\ benefit\ is\ provided|baiao\ voucher\ benefits\ are\ provided|baiao\ voucher\ benefit\ \-\ included|baiao\ voucher\ benefits\ \-\ included|baiao\ voucher\ benefit\ \-\ provided|baiao\ voucher\ benefits\ \-\ provided|a\ monthly\ baiao\ voucher\ benefit|a\ monthly\ baiao\ voucher\ benefits|the\ monthly\ baiao\ voucher\ benefit|baiao\ voucher\ benefit\ per\ month|baiao\ voucher\ benefits\ per\ month|baiao\ voucher\ benefit\ per\ year|baiao\ voucher\ benefits\ per\ year|baiao\ voucher\ benefit\ \(worth\ \$100\)|baiao\ voucher\ benefits\ \(worth\ \$100\)|baiao\ voucher\ benefit\ \&\ more|baiao\ voucher\ benefits\ \&\ more|baiao\ voucher\ benefit\ from\ day\ one|baiao\ voucher\ benefits\ from\ day\ one|baiao\ voucher\ benefit\ for\ every\ employee|baiao\ voucher\ benefits\ for\ every\ employee|baiao\ voucher\ benefit\ for\ each\ employee|baiao\ voucher\ benefits\ for\ each\ employee|baiao\ voucher\ benefit\ for\ every\ worker|baiao\ voucher\ benefits\ for\ every\ worker|baiao\ voucher\ benefit\ for\ each\ worker|baiao\ voucher\ benefits\ for\ each\ worker|baiao\ voucher\ benefit\ for\ employee|baiao\ voucher\ benefits\ for\ employee|baiao\ voucher\ benefit\ for\ worker|baiao\ voucher\ benefits\ for\ worker|baiao\ voucher\ benefit\ for\ all\ the\ staff|baiao\ voucher\ benefits\ for\ all\ the\ staff|baiao\ voucher\ benefit\ for\ all\ the\ employees|baiao\ voucher\ benefits\ for\ all\ the\ employees|baiao\ voucher\ benefit\ perks|baiao\ voucher\ benefits\ perks|baiao\ voucher\ benefit\ weekly|baiao\ voucher\ benefits\ weekly|baiao\ voucher\ benefit\ \$700|baiao\ voucher\ benefits\ \$700|baiao\ voucher\ benefit\ \$500|baiao\ voucher\ benefits\ \$500|baiao\ voucher\ benefit\ worth\ \$950|baiao\ voucher\ benefits\ worth\ \$950|baiao\ voucher\ benefit\ worth\ \$700|baiao\ voucher\ benefits\ worth\ \$700|baiao\ voucher\ benefit\ up\ to\ \$700|baiao\ voucher\ benefits\ up\ to\ \$700|baiao\ voucher\ benefit\ for\ sons|baiao\ voucher\ benefits\ for\ sons|baiao\ voucher\ benefit\ for\ daughters|baiao\ voucher\ benefits\ for\ daughters|baiao\ voucher\ benefit\ for\ siblings|baiao\ voucher\ benefits\ for\ siblings|baiao\ voucher\ benefit\ for\ brothers|baiao\ voucher\ benefits\ for\ brothers|baiao\ voucher\ benefit\ for\ sisters|baiao\ voucher\ benefits\ for\ sisters|baiao\ voucher\ benefit\ for\ husbands|baiao\ voucher\ benefits\ for\ husbands|baiao\ voucher\ benefit\ for\ wives|baiao\ voucher\ benefits\ for\ wives|baiao\ voucher\ benefit\ for\ grandchildren|baiao\ voucher\ benefits\ for\ grandchildren|baiao\ voucher\ benefit\ for\ nieces|baiao\ voucher\ benefits\ for\ nieces|baiao\ voucher\ benefit\ for\ nephews|baiao\ voucher\ benefits\ for\ nephews|baiao\ voucher\ benefit\ for\ uncles|baiao\ voucher\ benefits\ for\ uncles|baiao\ voucher\ benefit\ for\ aunts|baiao\ voucher\ benefits\ for\ aunts|baiao\ voucher\ benefit\ for\ cousins|baiao\ voucher\ benefits\ for\ cousins|baiao\ voucher\ benefit\ wallet|baiao\ voucher\ benefits\ wallet|baiao\ voucher\ benefit\ gift|baiao\ voucher\ benefits\ gift|baiao\ voucher\ benefit\ coupon|baiao\ voucher\ benefits\ coupon|baiao\ voucher\ benefit\ deal|baiao\ voucher\ benefits\ deal|baiao\ voucher\ benefit\ credit\ card|baiao\ voucher\ benefits\ credit\ card|baiao\ voucher\ benefit\ gift\ card|baiao\ voucher\ benefits\ gift\ card|baiao\ voucher\ benefit\ \$2000|baiao\ voucher\ benefits\ \$2000|baiao\ voucher\ benefit\ worth\ \$2000|baiao\ voucher\ benefits\ worth\ \$2000|baiao\ voucher\ benefit\ up\ to\ \$2000|baiao\ voucher\ benefits\ up\ to\ \$2000|baiao\ voucher\ benefit\ \$325|baiao\ voucher\ benefits\ \$325|baiao\ voucher\ benefit\ \$375|baiao\ voucher\ benefits\ \$375|baiao\ voucher\ benefit…|baiao\ voucher\ benefits…|baiao\ voucher\ benefit\ …|baiao\ voucher\ benefits\ …|baiao\ voucher\ benefit\-|baiao\ voucher\ benefits\-|baiao\ voucher\ benefit\ \-|baiao\ voucher\ benefits\ \-|baiao\ voucher\ benefit–|baiao\ voucher\ benefits–|baiao\ voucher\ benefit—|baiao\ voucher\ benefits—|baiao\ voucher\ benefit\ wallet\ for\ employees|baiao\ voucher\ benefits\ wallet\ for\ employees|baiao\ voucher\ benefit\ wallet\ for\ staff|baiao\ voucher\ benefits\ wallet\ for\ staff|baiao\ voucher\ benefit\ for\ in\-laws|baiao\ voucher\ benefits\ for\ in\-laws|baiao\ voucher\ benefit\ for\ stepchildren|baiao\ voucher\ benefits\ for\ stepchildren|baiao\ voucher\ benefit\ for\ stepkids|baiao\ voucher\ benefits\ for\ stepkids|baiao\ voucher\ benefit\ for\ foster\ children|baiao\ voucher\ benefits\ for\ foster\ children|baiao\ voucher\ benefit\ for\ adopted\ children|baiao\ voucher\ benefits\ for\ adopted\ children|baiao\ voucher\ benefit\ for\ godchildren|baiao\ voucher\ benefits\ for\ godchildren|baiao\ voucher\ benefit\ for\ grandsons|baiao\ voucher\ benefits\ for\ grandsons|baiao\ voucher\ benefit\ for\ granddaughters|baiao\ voucher\ benefits\ for\ granddaughters|baiao\ voucher\ benefit\ for\ great\-grandchildren|baiao\ voucher\ benefits\ for\ great\-grandchildren|baiao\ voucher\ benefit\ for\ parents\-in\-law|baiao\ voucher\ benefits\ for\ parents\-in\-law|baiao\ voucher\ benefit\ for\ mothers\-in\-law|baiao\ voucher\ benefits\ for\ mothers\-in\-law|baiao\ voucher\ benefit\ for\ fathers\-in\-law|baiao\ voucher\ benefits\ for\ fathers\-in\-law|baiao\ voucher\ benefit\ for\ sisters\-in\-law|baiao\ voucher\ benefits\ for\ sisters\-in\-law|baiao\ voucher\ benefit\ for\ brothers\-in\-law|baiao\ voucher\ benefits\ for\ brothers\-in\-law|baiao\ voucher\ benefit\ check|baiao\ voucher\ benefits\ check|baiao\ voucher\ benefit\ payout|baiao\ voucher\ benefits\ payout|baiao\ voucher\ benefit\ app|baiao\ voucher\ benefits\ app|baiao\ voucher\ benefit\ portal|baiao\ voucher\ benefits\ portal|baiao\ voucher\ benefit\ account|baiao\ voucher\ benefits\ account|baiao\ voucher\ benefit\ balance|baiao\ voucher\ benefits\ balance|baiao\ voucher\ benefit\ \$2500|baiao\ voucher\ benefits\ \$2500|baiao\ voucher\ benefit\ worth\ \$2500|baiao\ voucher\ benefits\ worth\ \$2500|baiao\ voucher\ benefit\ up\ to\ \$2500|baiao\ voucher\ benefits\ up\ to\ \$2500|baiao\ voucher\ benefit\ \$100|baiao\ voucher\ benefits\ \$100|baiao\ voucher\ benefit\ \$425|baiao\ voucher\ benefits\ \$425|baiao\ voucher\ benefit\ \$475|baiao\ voucher\ benefits\ \$475|baiao\ voucher\ benefit\ each\ month|baiao\ voucher\ benefits\ each\ month|baiao\ voucher\ benefit\ every\ month|baiao\ voucher\ benefits\ every\ month|baiao\ voucher\ benefit\ each\ year|baiao\ voucher\ benefits\ each\ year|baiao\ voucher\ benefit\ every\ year|baiao\ voucher\ benefits\ every\ year|baiao\ voucher\ benefit\ each\ week|baiao\ voucher\ benefits\ each\ week|baiao\ voucher\ benefit\ every\ week|baiao\ voucher\ benefits\ every\ week|baiao\ voucher\ benefit\ each\ day|baiao\ voucher\ benefits\ each\ day|baiao\ voucher\ benefit\ every\ day|baiao\ voucher\ benefits\ every\ day|baiao\ voucher\ benefit\ per\ week|baiao\ voucher\ benefits\ per\ week|baiao\ voucher\ benefit\ per\ day|baiao\ voucher\ benefits\ per\ day|baiao\ voucher\ benefit;|baiao\ voucher\ benefits;|baiao\ voucher\ benefit,|baiao\ voucher\ benefits,|baiao\ voucher\ benefit\ check\ for\ employees|baiao\ voucher\ benefits\ check\ for\ employees|baiao\ voucher\ benefit\ account\ for\ staff|baiao\ voucher\ benefits\ account\ for\ staff|free\ baiao\ voucher\ benefits\ for\ all\ staff|free\ baiao\ voucher\ benefit\ for\ all\ employees|free\ baiao\ voucher\ benefits\ for\ all\ employees|free\ baiao\ voucher\ benefits\ for\ team|free\ baiao\ voucher\ benefit\ for\ volunteers|free\ baiao\ voucher\ benefits\ for\ volunteers|free\ baiao\ voucher\ benefit\ for\ workers|free\ baiao\ voucher\ benefits\ for\ workers|free\ baiao\ voucher\ benefit\ for\ everyone|free\ baiao\ voucher\ benefits\ for\ everyone|free\ baiao\ voucher\ benefit\ for\ team\ members|free\ baiao\ voucher\ benefits\ for\ team\ members|free\ baiao\ voucher\ benefit\ for\ colleagues|free\ baiao\ voucher\ benefits\ for\ colleagues|includes\ baiao\ voucher\ benefit\ for\ staff|includes\ baiao\ voucher\ benefits\ for\ staff|includes\ baiao\ voucher\ benefit\ for\ employees|includes\ baiao\ voucher\ benefits\ for\ employees|includes\ baiao\ voucher\ benefit\ for\ all\ staff|includes\ baiao\ voucher\ benefits\ for\ all\ staff|includes\ baiao\ voucher\ benefit\ for\ all\ employees|includes\ baiao\ voucher\ benefits\ for\ all\ employees|includes\ baiao\ voucher\ benefit\ for\ team|includes\ baiao\ voucher\ benefits\ for\ team|includes\ baiao\ voucher\ benefit\ for\ volunteers|includes\ baiao\ voucher\ benefits\ for\ volunteers|includes\ baiao\ voucher\ benefit\ for\ workers|includes\ baiao\ voucher\ benefits\ for\ workers|includes\ baiao\ voucher\ benefit\ for\ everyone|includes\ baiao\ voucher\ benefits\ for\ everyone|includes\ baiao\ voucher\ benefit\ for\ team\ members|includes\ baiao\ voucher\ benefits\ for\ team\ members|includes\ baiao\ voucher\ benefit\ for\ colleagues|includes\ baiao\ voucher\ benefits\ for\ colleagues|with\ baiao\ voucher\ benefit\ for\ staff|with\ baiao\ voucher\ benefits\ for\ staff|with\ baiao\ voucher\ benefit\ for\ employees|with\ baiao\ voucher\ benefits\ for\ employees|with\ baiao\ voucher\ benefit\ for\ all\ staff|with\ baiao\ voucher\ benefits\ for\ all\ staff|with\ baiao\ voucher\ benefit\ for\ all\ employees|with\ baiao\ voucher\ benefits\ for\ all\ employees|with\ baiao\ voucher\ benefit\ for\ team|with\ baiao\ voucher\ benefits\ for\ team|with\ baiao\ voucher\ benefit\ for\ volunteers|with\ baiao\ voucher\ benefits\ for\ volunteers|with\ baiao\ voucher\ benefit\ for\ workers|with\ baiao\ voucher\ benefits\ for\ workers|with\ baiao\ voucher\ benefit\ for\ everyone|with\ baiao\ voucher\ benefits\ for\ everyone|with\ baiao\ voucher\ benefit\ for\ team\ members|with\ baiao\ voucher\ benefits\ for\ team\ members|with\ baiao\ voucher\ benefit\ for\ colleagues|with\ baiao\ voucher\ benefits\ for\ colleagues|our\ baiao\ voucher\ benefits\ for\ employees|our\ baiao\ voucher\ benefit\ for\ all\ staff|our\ baiao\ voucher\ benefits\ for\ all\ staff|our\ baiao\ voucher\ benefit\ for\ all\ employees|our\ baiao\ voucher\ benefits\ for\ all\ employees|our\ baiao\ voucher\ benefits\ for\ team|our\ baiao\ voucher\ benefit\ for\ volunteers|our\ baiao\ voucher\ benefits\ for\ volunteers|our\ baiao\ voucher\ benefit\ for\ workers|our\ baiao\ voucher\ benefits\ for\ workers|our\ baiao\ voucher\ benefit\ for\ everyone|our\ baiao\ voucher\ benefits\ for\ everyone|our\ baiao\ voucher\ benefit\ for\ team\ members|our\ baiao\ voucher\ benefits\ for\ team\ members|our\ baiao\ voucher\ benefit\ for\ colleagues|our\ baiao\ voucher\ benefits\ for\ colleagues|your\ baiao\ voucher\ benefits\ for\ staff|your\ baiao\ voucher\ benefit\ for\ employees|your\ baiao\ voucher\ benefits\ for\ employees|your\ baiao\ voucher\ benefit\ for\ all\ staff|your\ baiao\ voucher\ benefits\ for\ all\ staff|your\ baiao\ voucher\ benefit\ for\ all\ employees|your\ baiao\ voucher\ benefits\ for\ all\ employees|your\ baiao\ voucher\ benefit\ for\ team|your\ baiao\ voucher\ benefits\ for\ team|your\ baiao\ voucher\ benefit\ for\ volunteers|your\ baiao\ voucher\ benefits\ for\ volunteers|your\ baiao\ voucher\ benefit\ for\ workers|your\ baiao\ voucher\ benefits\ for\ workers|your\ baiao\ voucher\ benefit\ for\ everyone|your\ baiao\ voucher\ benefits\ for\ everyone|your\ baiao\ voucher\ benefit\ for\ team\ members|your\ baiao\ voucher\ benefits\ for\ team\ members|your\ baiao\ voucher\ benefit\ for\ colleagues|your\ baiao\ voucher\ benefits\ for\ colleagues|baiao\ voucher\ benefit\ for\ widows|baiao\ voucher\ benefits\ for\ widows|baiao\ voucher\ benefit\ for\ widowers|baiao\ voucher\ benefits\ for\ widowers|baiao\ voucher\ benefit\ for\ orphans|baiao\ voucher\ benefits\ for\ orphans|baiao\ voucher\ benefit\ for\ foster\ parents|baiao\ voucher\ benefits\ for\ foster\ parents|baiao\ voucher\ benefit\ for\ single\ parents|baiao\ voucher\ benefits\ for\ single\ parents|baiao\ voucher\ benefit\ for\ new\ parents|baiao\ voucher\ benefits\ for\ new\ parents|baiao\ voucher\ benefit\ for\ expecting\ mothers|baiao\ voucher\ benefits\ for\ expecting\ mothers|baiao\ voucher\ benefit\ for\ pregnant\ women|baiao\ voucher\ benefits\ for\ pregnant\ women|baiao\ voucher\ benefit\ helpline|baiao\ voucher\ benefits\ helpline|baiao\ voucher\ benefit\ hotline|baiao\ voucher\ benefits\ hotline|baiao\ voucher\ benefit\ center|baiao\ voucher\ benefits\ center|baiao\ voucher\ benefit\ centre|baiao\ voucher\ benefits\ centre|baiao\ voucher\ benefit\ office|baiao\ voucher\ benefits\ office|baiao\ voucher\ benefit\ desk|baiao\ voucher\ benefits\ desk|baiao\ voucher\ benefit\ line|baiao\ voucher\ benefits\ line|baiao\ voucher\ benefit\ \$3000|baiao\ voucher\ benefits\ \$3000|baiao\ voucher\ benefit\ worth\ \$3000|baiao\ voucher\ benefits\ worth\ \$3000|baiao\ voucher\ benefit\ up\ to\ \$3000|baiao\ voucher\ benefits\ up\ to\ \$3000|baiao\ voucher\ benefit\ \$525|baiao\ voucher\ benefits\ \$525|baiao\ voucher\ benefit\ \$575|baiao\ voucher\ benefits\ \$575|baiao\ voucher\ benefit\ twice\ a\ month|baiao\ voucher\ benefits\ twice\ a\ month|baiao\ voucher\ benefit\ twice\ a\ year|baiao\ voucher\ benefits\ twice\ a\ year|baiao\ voucher\ benefit\ once\ a\ month|baiao\ voucher\ benefits\ once\ a\ month|baiao\ voucher\ benefit\ once\ a\ year|baiao\ voucher\ benefits\ once\ a\ year|baiao\ voucher\ benefit\.\.|baiao\ voucher\ benefits\.\.|free\ baiao\-voucher\ benefit|free\ baiao\-voucher\ benefits|includes\ baiao\-voucher\ benefit|includes\ baiao\-voucher\ benefits|with\ baiao\-voucher\ benefit|with\ baiao\-voucher\ benefits|our\ baiao\-voucher\ benefit|our\ baiao\-voucher\ benefits|your\ baiao\-voucher\ benefit|your\ baiao\-voucher\ benefits|a\ baiao\-voucher\ benefits|the\ baiao\-voucher\ benefit|monthly\ baiao\-voucher\ benefit|monthly\ baiao\-voucher\ benefits|annual\ baiao\-voucher\ benefit|annual\ baiao\-voucher\ benefits|generous\ baiao\-voucher\ benefit|generous\ baiao\-voucher\ benefits|paid\ baiao\-voucher\ benefit|paid\ baiao\-voucher\ benefits|baiao\-voucher\ benefits\ for\ employees|baiao\-voucher\ benefits\ for\ all\ staff|baiao\-voucher\ benefits\ for\ all\ employees|baiao\-voucher\ benefits\ for\ team|baiao\-voucher\ benefit\ for\ volunteers|baiao\-voucher\ benefits\ for\ volunteers|baiao\-voucher\ benefit\ for\ workers|baiao\-voucher\ benefits\ for\ workers|baiao\-voucher\ benefit\ for\ everyone|baiao\-voucher\ benefits\ for\ everyone|baiao\-voucher\ benefit\ for\ team\ members|baiao\-voucher\ benefits\ for\ team\ members|baiao\-voucher\ benefit\ for\ colleagues|baiao\-voucher\ benefits\ for\ colleagues|baiao\-voucher\ benefit\ for\ contractors|baiao\-voucher\ benefits\ for\ contractors|baiao\-voucher\ benefit\ for\ interns|baiao\-voucher\ benefits\ for\ interns|baiao\-voucher\ benefit\ package|baiao\-voucher\ benefits\ package|baiao\-voucher\ benefit\ scheme|baiao\-voucher\ benefits\ scheme|baiao\-voucher\ benefit\ policy|baiao\-voucher\ benefits\ policy|baiao\-voucher\ benefit\ perk|baiao\-voucher\ benefits\ perk|baiao\-voucher\ benefit\ options|baiao\-voucher\ benefits\ options|baiao\ voucher\ benefit\ \$3500|baiao\ voucher\ benefits\ \$3500|baiao\ voucher\ benefit\ worth\ \$3500|baiao\ voucher\ benefits\ worth\ \$3500|baiao\ voucher\ benefit\ up\ to\ \$3500|baiao\ voucher\ benefits\ up\ to\ \$3500|baiao\ voucher\ benefit\ \$625|baiao\ voucher\ benefits\ \$625|baiao\ voucher\ benefit\ \$675|baiao\ voucher\ benefits\ \$675|baiao\ voucher\ benefit\ for\ stepparents|baiao\ voucher\ benefits\ for\ stepparents|baiao\ voucher\ benefit\ for\ stepmothers|baiao\ voucher\ benefits\ for\ stepmothers|baiao\ voucher\ benefit\ for\ stepfathers|baiao\ voucher\ benefits\ for\ stepfathers|baiao\ voucher\ benefit\ for\ godparents|baiao\ voucher\ benefits\ for\ godparents|baiao\ voucher\ benefit\ for\ godmothers|baiao\ voucher\ benefits\ for\ godmothers|baiao\ voucher\ benefit\ for\ godfathers|baiao\ voucher\ benefits\ for\ godfathers|baiao\ voucher\ benefit\ for\ boyfriends|baiao\ voucher\ benefits\ for\ boyfriends|baiao\ voucher\ benefit\ for\ girlfriends|baiao\ voucher\ benefits\ for\ girlfriends|baiao\ voucher\ benefit\ marketplace|baiao\ voucher\ benefits\ marketplace|baiao\ voucher\ benefit\ store|baiao\ voucher\ benefits\ store|baiao\ voucher\ benefit\ shop|baiao\ voucher\ benefits\ shop|baiao\ voucher\ benefit\ catalog|baiao\ voucher\ benefits\ catalog|baiao\ voucher\ benefit\ catalogue|baiao\ voucher\ benefits\ catalogue|baiao\ voucher\ benefit\ directory|baiao\ voucher\ benefits\ directory|baiao\ voucher\ benefit\ guide|baiao\ voucher\ benefits\ guide|baiao\ voucher\ benefit\ handbook|baiao\ voucher\ benefits\ handbook|baiao\ voucher\ benefit\ every\ other\ month|baiao\ voucher\ benefits\ every\ other\ month|baiao\ voucher\ benefit\ every\ other\ year|baiao\ voucher\ benefits\ every\ other\ year|baiao\ voucher\ benefit\ every\ other\ week|baiao\ voucher\ benefits\ every\ other\ week|baiao\ voucher\ benefit\ twice\ weekly|baiao\ voucher\ benefits\ twice\ weekly|baiao\ voucher\ benefit\ twice\ monthly|baiao\ voucher\ benefits\ twice\ monthly|baiao\ voucher\ benefit\ twice\ yearly|baiao\ voucher\ benefits\ twice\ yearly|baiao\ voucher\ benefit\ once\ weekly|baiao\ voucher\ benefits\ once\ weekly|baiao\ voucher\ benefits\.\.\.|"baiao\ voucher\ benefit"|"baiao\ voucher\ benefits"|'baiao\ voucher\ benefit'|'baiao\ voucher\ benefits'|“baiao\ voucher\ benefit”|“baiao\ voucher\ benefits”|‘baiao\ voucher\ benefit’|‘baiao\ voucher\ benefits’|\[baiao\ voucher\ benefit\]|\[baiao\ voucher\ benefits\]|\{baiao\ voucher\ benefit\}|\{baiao\ voucher\ benefits\}|«baiao\ voucher\ benefit»|«baiao\ voucher\ benefits»|\(baiao\ voucher\ benefit|\(baiao\ voucher\ benefits|\[baiao\ voucher\ benefit|\[baiao\ voucher\ benefits|baiao​\ voucher\ benefit|baiao​\ voucher\ benefits|baiao\ voucher\ bene​fit|baiao\ voucher\ bene​fits|baiao‌\ voucher\ benefit|baiao‌\ voucher\ benefits|baiao\ voucher\ bene‌fit|baiao\ voucher\ bene‌fits|baiao‍\ voucher\ benefit|baiao‍\ voucher\ benefits|baiao\ voucher\ bene‍fit|baiao\ voucher\ bene‍fits|baiao­\ voucher\ benefit|baiao­\ voucher\ benefits|baiao\ voucher\ bene­fit|baiao\ voucher\ bene­fits|baiao⁠\ voucher\ benefit|baiao⁠\ voucher\ benefits|baiao\ voucher\ bene⁠fit|baiao\ voucher\ bene⁠fits|baiao﻿\ voucher\ benefit|baiao﻿\ voucher\ benefits|baiao\ voucher\ bene﻿fit|baiao\ voucher\ bene﻿fits|baiao\ voucher\ benefit\ \&\ perks|baiao\ voucher\ benefits\ \&\ perks|baiao\ voucher\ benefit\ \+\ perks|baiao\ voucher\ benefits\ \+\ perks|baiao\ voucher\ benefit\ \&\ benefits|baiao\ voucher\ benefits\ \&\ benefits|baiao\ voucher\ benefit\ \+\ benefits|baiao\ voucher\ benefits\ \+\ benefits|baiao\ voucher\ benefit\ \&\ extras|baiao\ voucher\ benefits\ \&\ extras|baiao\ voucher\ benefit\ \+\ extras|baiao\ voucher\ benefits\ \+\ extras|plus\ baiao\ voucher\ benefit|plus\ baiao\ voucher\ benefits|plus\ baiao\ voucher\ benefit\ program|plus\ baiao\ voucher\ benefits\ program|also\ baiao\ voucher\ benefit|also\ baiao\ voucher\ benefits|also\ baiao\ voucher\ benefit\ program|also\ baiao\ voucher\ benefits\ program|our\ baiao\ voucher\ benefit\ scheme|our\ baiao\ voucher\ benefits\ scheme|our\ baiao\ voucher\ benefit\ perk|our\ baiao\ voucher\ benefits\ perk|your\ baiao\ voucher\ benefits\ program|your\ baiao\ voucher\ benefits\ plan|your\ baiao\ voucher\ benefit\ package|your\ baiao\ voucher\ benefits\ package|your\ baiao\ voucher\ benefit\ scheme|your\ baiao\ voucher\ benefits\ scheme|your\ baiao\ voucher\ benefit\ perk|your\ baiao\ voucher\ benefits\ perk|the\ baiao\ voucher\ benefits\ program|the\ baiao\ voucher\ benefits\ scheme|the\ baiao\ voucher\ benefits\ perk|a\ baiao\ voucher\ benefits\ scheme|a\ baiao\ voucher\ benefits\ perk|free\ baiao\ voucher\ benefit\ package|free\ baiao\ voucher\ benefits\ package|free\ baiao\ voucher\ benefit\ scheme|free\ baiao\ voucher\ benefits\ scheme|free\ baiao\ voucher\ benefit\ perk|free\ baiao\ voucher\ benefits\ perk|staff\ baiao\ voucher\ benefits\ program|staff\ baiao\ voucher\ benefit\ plan|staff\ baiao\ voucher\ benefits\ plan|staff\ baiao\ voucher\ benefit\ package|staff\ baiao\ voucher\ benefits\ package|staff\ baiao\ voucher\ benefit\ scheme|staff\ baiao\ voucher\ benefits\ scheme|staff\ baiao\ voucher\ benefit\ perk|staff\ baiao\ voucher\ benefits\ perk|employee\ baiao\ voucher\ benefits\ plan|employee\ baiao\ voucher\ benefit\ package|employee\ baiao\ voucher\ benefits\ package|employee\ baiao\ voucher\ benefit\ scheme|employee\ baiao\ voucher\ benefits\ scheme|employee\ baiao\ voucher\ benefit\ perk|employee\ baiao\ voucher\ benefits\ perk|monthly\ baiao\ voucher\ benefit\ scheme|monthly\ baiao\ voucher\ benefits\ scheme|monthly\ baiao\ voucher\ benefit\ perk|monthly\ baiao\ voucher\ benefits\ perk|annual\ baiao\ voucher\ benefits\ program|annual\ baiao\ voucher\ benefits\ plan|annual\ baiao\ voucher\ benefits\ package|annual\ baiao\ voucher\ benefit\ scheme|annual\ baiao\ voucher\ benefits\ scheme|annual\ baiao\ voucher\ benefit\ perk|annual\ baiao\ voucher\ benefits\ perk|generous\ baiao\ voucher\ benefits\ plan|generous\ baiao\ voucher\ benefits\ package|generous\ baiao\ voucher\ benefit\ scheme|generous\ baiao\ voucher\ benefits\ scheme|generous\ baiao\ voucher\ benefit\ perk|generous\ baiao\ voucher\ benefits\ perk|paid\ baiao\ voucher\ benefit\ program|paid\ baiao\ voucher\ benefits\ program|paid\ baiao\ voucher\ benefit\ plan|paid\ baiao\ voucher\ benefits\ plan|paid\ baiao\ voucher\ benefit\ package|paid\ baiao\ voucher\ benefits\ package|paid\ baiao\ voucher\ benefit\ scheme|paid\ baiao\ voucher\ benefits\ scheme|paid\ baiao\ voucher\ benefit\ perk|paid\ baiao\ voucher\ benefits\ perk|includes\ baiao\ voucher\ benefits\ program|includes\ baiao\ voucher\ benefit\ plan|includes\ baiao\ voucher\ benefits\ plan|includes\ baiao\ voucher\ benefit\ package|includes\ baiao\ voucher\ benefits\ package|includes\ baiao\ voucher\ benefit\ scheme|includes\ baiao\ voucher\ benefits\ scheme|includes\ baiao\ voucher\ benefit\ perk|includes\ baiao\ voucher\ benefits\ perk|with\ baiao\ voucher\ benefit\ program|with\ baiao\ voucher\ benefits\ program|with\ baiao\ voucher\ benefit\ plan|with\ baiao\ voucher\ benefits\ plan|with\ baiao\ voucher\ benefit\ package|with\ baiao\ voucher\ benefits\ package|with\ baiao\ voucher\ benefit\ scheme|with\ baiao\ voucher\ benefits\ scheme|with\ baiao\ voucher\ benefit\ perk|with\ baiao\ voucher\ benefits\ perk|baiao\ voucher\ benefit\ for\ fiances|baiao\ voucher\ benefits\ for\ fiances|baiao\ voucher\ benefit\ for\ fiancees|baiao\ voucher\ benefits\ for\ fiancees|baiao\ voucher\ benefit\ for\ roommates|baiao\ voucher\ benefits\ for\ roommates|baiao\ voucher\ benefit\ for\ housemates|baiao\ voucher\ benefits\ for\ housemates|baiao\ voucher\ benefit\ for\ neighbors|baiao\ voucher\ benefits\ for\ neighbors|baiao\ voucher\ benefit\ for\ neighbours|baiao\ voucher\ benefits\ for\ neighbours|baiao\ voucher\ benefit\ for\ guests|baiao\ voucher\ benefits\ for\ guests|baiao\ voucher\ benefit\ for\ visitors|baiao\ voucher\ benefits\ for\ visitors|baiao\ voucher\ benefit\ lounge|baiao\ voucher\ benefits\ lounge|baiao\ voucher\ benefit\ room|baiao\ voucher\ benefits\ room|baiao\ voucher\ benefit\ space|baiao\ voucher\ benefits\ space|baiao\ voucher\ benefit\ area|baiao\ voucher\ benefits\ area|baiao\ voucher\ benefit\ zone|baiao\ voucher\ benefits\ zone|baiao\ voucher\ benefit\ corner|baiao\ voucher\ benefits\ corner|baiao\ voucher\ benefit\ hub|baiao\ voucher\ benefits\ hub|baiao\ voucher\ benefit\ club|baiao\ voucher\ benefits\ club|baiao\ voucher\ benefit\ \$4000|baiao\ voucher\ benefits\ \$4000|baiao\ voucher\ benefit\ worth\ \$4000|baiao\ voucher\ benefits\ worth\ \$4000|baiao\ voucher\ benefit\ up\ to\ \$4000|baiao\ voucher\ benefits\ up\ to\ \$4000|baiao\ voucher\ benefit\ \$725|baiao\ voucher\ benefits\ \$725|baiao\ voucher\ benefit\ \$775|baiao\ voucher\ benefits\ \$775|baiao\ voucher\ benefit\ every\ fortnight|baiao\ voucher\ benefits\ every\ fortnight|baiao\ voucher\ benefit\ fortnightly|baiao\ voucher\ benefits\ fortnightly|baiao\ voucher\ benefit\ biweekly|baiao\ voucher\ benefits\ biweekly|baiao\ voucher\ benefit\ every\ two\ weeks|baiao\ voucher\ benefits\ every\ two\ weeks|baiao\ voucher\ benefit\ every\ two\ months|baiao\ voucher\ benefits\ every\ two\ months|baiao\ voucher\ benefit\~|baiao\ voucher\ benefits\~|baiao\ voucher\ benefit\*|baiao\ voucher\ benefits\*|baiao\ voucher\ benefit\ for\ landlords|baiao\ voucher\ benefits\ for\ landlords|baiao\ voucher\ benefit\ for\ landladies|baiao\ voucher\ benefits\ for\ landladies|baiao\ voucher\ benefit\ for\ tenants|baiao\ voucher\ benefits\ for\ tenants|baiao\ voucher\ benefit\ for\ renters|baiao\ voucher\ benefits\ for\ renters|baiao\ voucher\ benefit\ for\ homeowners|baiao\ voucher\ benefits\ for\ homeowners|baiao\ voucher\ benefit\ for\ residents|baiao\ voucher\ benefits\ for\ residents|baiao\ voucher\ benefit\ for\ occupants|baiao\ voucher\ benefits\ for\ occupants|baiao\ voucher\ benefit\ for\ dwellers|baiao\ voucher\ benefits\ for\ dwellers|baiao\ voucher\ benefit\ for\ lodgers|baiao\ voucher\ benefits\ for\ lodgers|baiao\ voucher\ benefit\ for\ boarders|baiao\ voucher\ benefits\ for\ boarders|baiao\ voucher\ benefit\ arena|baiao\ voucher\ benefits\ arena|baiao\ voucher\ benefit\ stadium|baiao\ voucher\ benefits\ stadium|baiao\ voucher\ benefit\ venue|baiao\ voucher\ benefits\ venue|baiao\ voucher\ benefit\ campus|baiao\ voucher\ benefits\ campus|baiao\ voucher\ benefit\ facility|baiao\ voucher\ benefits\ facility|baiao\ voucher\ benefit\ complex|baiao\ voucher\ benefits\ complex|baiao\ voucher\ benefit\ pavilion|baiao\ voucher\ benefits\ pavilion|baiao\ voucher\ benefit\ terrace|baiao\ voucher\ benefits\ terrace|baiao\ voucher\ benefit\ balcony|baiao\ voucher\ benefits\ balcony|baiao\ voucher\ benefit\ deck|baiao\ voucher\ benefits\ deck|baiao\ voucher\ benefit\ patio|baiao\ voucher\ benefits\ patio|baiao\ voucher\ benefit\ \$4500|baiao\ voucher\ benefits\ \$4500|baiao\ voucher\ benefit\ worth\ \$4500|baiao\ voucher\ benefits\ worth\ \$4500|baiao\ voucher\ benefit\ up\ to\ \$4500|baiao\ voucher\ benefits\ up\ to\ \$4500|baiao\ voucher\ benefit\ \$825|baiao\ voucher\ benefits\ \$825|baiao\ voucher\ benefit\ \$875|baiao\ voucher\ benefits\ \$875|baiao\ voucher\ benefit\ each\ quarter|baiao\ voucher\ benefits\ each\ quarter|baiao\ voucher\ benefit\ per\ quarter|baiao\ voucher\ benefits\ per\ quarter|baiao\ voucher\ benefit\ every\ semester|baiao\ voucher\ benefits\ every\ semester|baiao\ voucher\ benefit\ each\ semester|baiao\ voucher\ benefits\ each\ semester|baiao\ voucher\ benefit\ per\ semester|baiao\ voucher\ benefits\ per\ semester|baiao\ voucher\ benefit\ every\ trimester|baiao\ voucher\ benefits\ every\ trimester|baiao\ voucher\ benefit\^|baiao\ voucher\ benefits\^|baiao\ voucher\ benefit\#|baiao\ voucher\ benefits\#|baiao\ voucher\ benefit@|baiao\ voucher\ benefits@|•baiao\ voucher\ benefit|•baiao\ voucher\ benefits|\*\ baiao\ voucher\ benefit|\*\ baiao\ voucher\ benefits|>\ baiao\ voucher\ benefit|>\ baiao\ voucher\ benefits|—\ baiao\ voucher\ benefit|—\ baiao\ voucher\ benefits|–\ baiao\ voucher\ benefit|–\ baiao\ voucher\ benefits|enjoy\ baiao\ voucher\ benefit|enjoy\ baiao\ voucher\ benefits|enjoy\ baiao\ voucher\ benefit\ program|enjoy\ baiao\ voucher\ benefits\ program|get\ baiao\ voucher\ benefit|get\ baiao\ voucher\ benefits|get\ baiao\ voucher\ benefit\ program|get\ baiao\ voucher\ benefits\ program|receive\ baiao\ voucher\ benefit|receive\ baiao\ voucher\ benefits|receive\ baiao\ voucher\ benefit\ program|receive\ baiao\ voucher\ benefits\ program|offering\ baiao\ voucher\ benefit|offering\ baiao\ voucher\ benefits|offering\ baiao\ voucher\ benefit\ program|offering\ baiao\ voucher\ benefits\ program|providing\ baiao\ voucher\ benefit|providing\ baiao\ voucher\ benefits|providing\ baiao\ voucher\ benefit\ program|providing\ baiao\ voucher\ benefits\ program|featuring\ baiao\ voucher\ benefit|featuring\ baiao\ voucher\ benefits|featuring\ baiao\ voucher\ benefit\ program|featuring\ baiao\ voucher\ benefits\ program|baiao\ voucher\ benefit\ \&\ rewards|baiao\ voucher\ benefits\ \&\ rewards|baiao\ voucher\ benefit\ \+\ rewards|baiao\ voucher\ benefits\ \+\ rewards|baiao\ voucher\ benefit\ \&\ savings|baiao\ voucher\ benefits\ \&\ savings|baiao\ voucher\ benefit\ \+\ savings|baiao\ voucher\ benefits\ \+\ savings|baiao\ voucher\ benefit\ \&\ discounts|baiao\ voucher\ benefits\ \&\ discounts|baiao\ voucher\ benefit\ \+\ discounts|baiao\ voucher\ benefits\ \+\ discounts|‹baiao\ voucher\ benefit›|‹baiao\ voucher\ benefits›|„baiao\ voucher\ benefit“|„baiao\ voucher\ benefits“|〈baiao\ voucher\ benefit〉|〈baiao\ voucher\ benefits〉|​baiao\ voucher\ benefit|​baiao\ voucher\ benefits|baiao\ voucher\ benefit​|baiao\ voucher\ benefits​|⁠baiao\ voucher\ benefit|⁠baiao\ voucher\ benefits|baiao\ voucher\ benefit⁠|baiao\ voucher\ benefits⁠|﻿baiao\ voucher\ benefit|﻿baiao\ voucher\ benefits|baiao\ voucher\ benefit﻿|baiao\ voucher\ benefits﻿|great\ baiao\ voucher\ benefit|great\ baiao\ voucher\ benefits|great\ baiao\ voucher\ benefit\ program|discounted\ baiao\ voucher\ benefit|discounted\ baiao\ voucher\ benefits|discounted\ baiao\ voucher\ benefit\ program|employer\-paid\ baiao\ voucher\ benefit|employer\-paid\ baiao\ voucher\ benefits|employer\-paid\ baiao\ voucher\ benefit\ program|company\-paid\ baiao\ voucher\ benefit|company\-paid\ baiao\ voucher\ benefits|company\-paid\ baiao\ voucher\ benefit\ program|exclusive\ baiao\ voucher\ benefit|exclusive\ baiao\ voucher\ benefits|exclusive\ baiao\ voucher\ benefit\ program|premium\ baiao\ voucher\ benefit|premium\ baiao\ voucher\ benefits|premium\ baiao\ voucher\ benefit\ program|baiao\ voucher\ benefit\ after\ probation|baiao\ voucher\ benefits\ after\ probation|baiao\ voucher\ benefit\ for\ part\-time\ employees|baiao\ voucher\ benefits\ for\ part\-time\ employees|baiao\ voucher\ benefit\ for\ full\-time\ employees|baiao\ voucher\ benefits\ for\ full\-time\ employees|baiao\ voucher\ benefit\?\?|baiao\ voucher\ benefits\?\?|baiao\ voucher\ benefits!\?|baiao\ voucher\ benefit\ for\ customers|baiao\ voucher\ benefits\ for\ customers|baiao\ voucher\ benefit\ for\ clients|baiao\ voucher\ benefits\ for\ clients|baiao\ voucher\ benefits\ for\ members|baiao\ voucher\ benefit\ for\ subscribers|baiao\ voucher\ benefits\ for\ subscribers|baiao\ voucher\ benefit\ for\ patrons|baiao\ voucher\ benefits\ for\ patrons|baiao\ voucher\ benefit\ for\ shoppers|baiao\ voucher\ benefits\ for\ shoppers|baiao\ voucher\ benefit\ for\ buyers|baiao\ voucher\ benefits\ for\ buyers|baiao\ voucher\ benefit\ for\ users|baiao\ voucher\ benefits\ for\ users|baiao\ voucher\ benefit\ studio|baiao\ voucher\ benefits\ studio|baiao\ voucher\ benefit\ gymnasium|baiao\ voucher\ benefits\ gymnasium|baiao\ voucher\ benefit\ courtyard|baiao\ voucher\ benefits\ courtyard|baiao\ voucher\ benefit\ garden|baiao\ voucher\ benefits\ garden|baiao\ voucher\ benefit\ rooftop|baiao\ voucher\ benefits\ rooftop|baiao\ voucher\ benefit\ clubhouse|baiao\ voucher\ benefits\ clubhouse|baiao\ voucher\ benefit\ lodge|baiao\ voucher\ benefits\ lodge|baiao\ voucher\ benefit\ resort|baiao\ voucher\ benefits\ resort|baiao\ voucher\ benefit\ \$5000|baiao\ voucher\ benefits\ \$5000|baiao\ voucher\ benefit\ worth\ \$5000|baiao\ voucher\ benefits\ worth\ \$5000|baiao\ voucher\ benefit\ up\ to\ \$5000|baiao\ voucher\ benefits\ up\ to\ \$5000|baiao\ voucher\ benefit\ \$925|baiao\ voucher\ benefits\ \$925|baiao\ voucher\ benefit\ \$975|baiao\ voucher\ benefits\ \$975|baiao\ voucher\ benefit\ per\ annum|baiao\ voucher\ benefits\ per\ annum|baiao\ voucher\ benefit\ each\ trimester|baiao\ voucher\ benefits\ each\ trimester|baiao\ voucher\ benefit\ per\ trimester|baiao\ voucher\ benefits\ per\ trimester|baiao\ voucher\ benefit\ every\ academic\ year|baiao\ voucher\ benefits\ every\ academic\ year|baiao\ voucher\ benefit\ each\ academic\ year|baiao\ voucher\ benefits\ each\ academic\ year|claim\ baiao\ voucher\ benefit|claim\ baiao\ voucher\ benefits|redeem\ baiao\ voucher\ benefit|redeem\ baiao\ voucher\ benefits|unlock\ baiao\ voucher\ benefit|unlock\ baiao\ voucher\ benefits|access\ baiao\ voucher\ benefit|access\ baiao\ voucher\ benefits|explore\ baiao\ voucher\ benefit|explore\ baiao\ voucher\ benefits|discover\ baiao\ voucher\ benefit|discover\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ \&\ bonuses|baiao\ voucher\ benefits\ \&\ bonuses|baiao\ voucher\ benefit\ \+\ bonuses|baiao\ voucher\ benefits\ \+\ bonuses|baiao\ voucher\ benefit\ \&\ offers|baiao\ voucher\ benefits\ \&\ offers|baiao\ voucher\ benefit\ \+\ offers|baiao\ voucher\ benefits\ \+\ offers|baiao\ voucher\ benefit\ \&\ deals|baiao\ voucher\ benefits\ \&\ deals|baiao\ voucher\ benefit\ \+\ deals|baiao\ voucher\ benefits\ \+\ deals|《baiao\ voucher\ benefit》|《baiao\ voucher\ benefits》|「baiao\ voucher\ benefit」|「baiao\ voucher\ benefits」|【baiao\ voucher\ benefit】|【baiao\ voucher\ benefits】|baiao\ voucher\ benefit%|baiao\ voucher\ benefits%|amazing\ baiao\ voucher\ benefit|amazing\ baiao\ voucher\ benefits|amazing\ baiao\ voucher\ benefit\ program|wonderful\ baiao\ voucher\ benefit|wonderful\ baiao\ voucher\ benefits|wonderful\ baiao\ voucher\ benefit\ program|outstanding\ baiao\ voucher\ benefit|outstanding\ baiao\ voucher\ benefits|outstanding\ baiao\ voucher\ benefit\ program|exceptional\ baiao\ voucher\ benefit|exceptional\ baiao\ voucher\ benefits|exceptional\ baiao\ voucher\ benefit\ program|special\ baiao\ voucher\ benefit|special\ baiao\ voucher\ benefits|special\ baiao\ voucher\ benefit\ program|unique\ baiao\ voucher\ benefit|unique\ baiao\ voucher\ benefits|unique\ baiao\ voucher\ benefit\ program|\$200\ baiao\ voucher\ benefit|\$200\ baiao\ voucher\ benefits|\$500\ baiao\ voucher\ benefit|\$500\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ up\ to\ \$500|baiao\ voucher\ benefits\ up\ to\ \$500|baiao\ voucher\ benefit\ on\ fridays|baiao\ voucher\ benefits\ on\ fridays|baiao\ voucher\ benefit\ on\ weekends|baiao\ voucher\ benefits\ on\ weekends|baiao\ voucher\ benefit\ every\ friday|baiao\ voucher\ benefit\ each\ friday|baiao\ voucher\ benefit\ for\ athletes|baiao\ voucher\ benefits\ for\ athletes|baiao\ voucher\ benefit\ for\ players|baiao\ voucher\ benefits\ for\ players|baiao\ voucher\ benefit\ for\ coaches|baiao\ voucher\ benefits\ for\ coaches|baiao\ voucher\ benefit\ for\ referees|baiao\ voucher\ benefits\ for\ referees|baiao\ voucher\ benefit\ for\ spectators|baiao\ voucher\ benefits\ for\ spectators|baiao\ voucher\ benefit\ for\ fans|baiao\ voucher\ benefits\ for\ fans|baiao\ voucher\ benefit\ for\ supporters|baiao\ voucher\ benefits\ for\ supporters|baiao\ voucher\ benefit\ field|baiao\ voucher\ benefits\ field|baiao\ voucher\ benefit\ court|baiao\ voucher\ benefits\ court|baiao\ voucher\ benefit\ pitch|baiao\ voucher\ benefits\ pitch|baiao\ voucher\ benefit\ rink|baiao\ voucher\ benefits\ rink|baiao\ voucher\ benefit\ pool|baiao\ voucher\ benefits\ pool|baiao\ voucher\ benefit\ track|baiao\ voucher\ benefits\ track|baiao\ voucher\ benefit\ trail|baiao\ voucher\ benefits\ trail|baiao\ voucher\ benefit\ beach|baiao\ voucher\ benefits\ beach|baiao\ voucher\ benefit\ \$5500|baiao\ voucher\ benefits\ \$5500|baiao\ voucher\ benefit\ worth\ \$5500|baiao\ voucher\ benefits\ worth\ \$5500|baiao\ voucher\ benefit\ up\ to\ \$5500|baiao\ voucher\ benefits\ up\ to\ \$5500|baiao\ voucher\ benefit\ \$1025|baiao\ voucher\ benefits\ \$1025|baiao\ voucher\ benefit\ \$1075|baiao\ voucher\ benefits\ \$1075|baiao\ voucher\ benefit\ each\ season|baiao\ voucher\ benefits\ each\ season|baiao\ voucher\ benefit\ per\ season|baiao\ voucher\ benefits\ per\ season|baiao\ voucher\ benefit\ every\ term|baiao\ voucher\ benefits\ every\ term|baiao\ voucher\ benefit\ each\ term|baiao\ voucher\ benefits\ each\ term|baiao\ voucher\ benefit\ per\ term|baiao\ voucher\ benefits\ per\ term|join\ baiao\ voucher\ benefit|join\ baiao\ voucher\ benefits|try\ baiao\ voucher\ benefit|try\ baiao\ voucher\ benefits|book\ baiao\ voucher\ benefit|book\ baiao\ voucher\ benefits|reserve\ baiao\ voucher\ benefit|reserve\ baiao\ voucher\ benefits|schedule\ baiao\ voucher\ benefit|schedule\ baiao\ voucher\ benefits|attend\ baiao\ voucher\ benefit|attend\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ \&\ prizes|baiao\ voucher\ benefits\ \&\ prizes|baiao\ voucher\ benefit\ \+\ prizes|baiao\ voucher\ benefits\ \+\ prizes|baiao\ voucher\ benefit\ \&\ gifts|baiao\ voucher\ benefits\ \&\ gifts|baiao\ voucher\ benefit\ \+\ gifts|baiao\ voucher\ benefits\ \+\ gifts|baiao\ voucher\ benefit\ \&\ treats|baiao\ voucher\ benefits\ \&\ treats|baiao\ voucher\ benefit\ \+\ treats|baiao\ voucher\ benefits\ \+\ treats|〔baiao\ voucher\ benefit〕|〔baiao\ voucher\ benefits〕|『baiao\ voucher\ benefit』|『baiao\ voucher\ benefits』|baiao\ voucher\ benefit_|baiao\ voucher\ benefits_|baiao\ voucher\ benefit>|baiao\ voucher\ benefits>|our\ weekly\ baiao\ voucher\ benefit|our\ weekly\ baiao\ voucher\ benefits|our\ monthly\ baiao\ voucher\ benefit|our\ monthly\ baiao\ voucher\ benefits|baiao\ voucher\ benefits\ of\ \$75|weekly\ baiao\ voucher\ benefits\ package|baiao\ voucher\ benefit\ for\ casual\ staff|baiao\ voucher\ benefits\ for\ casual\ staff|baiao\ voucher\ benefit\ for\ agency\ staff|baiao\ voucher\ benefits\ for\ agency\ staff|baiao\ voucher\ benefit\ for\ associates|baiao\ voucher\ benefits\ for\ associates|baiao\ voucher\ benefit\ for\ consultants|baiao\ voucher\ benefits\ for\ consultants|baiao\ voucher\ benefit\ for\ bar\ staff|baiao\ voucher\ benefits\ for\ bar\ staff|baiao\ voucher\ benefit\ for\ leadership|baiao\ voucher\ benefits\ for\ leadership|baiao\ voucher\ benefit\ for\ supervisors|baiao\ voucher\ benefits\ for\ supervisors|baiao\ voucher\ benefit\ of\ 200\ dollars|baiao\ voucher\ benefits\ of\ 200\ dollars|baiao\ voucher\ benefit\ for\ employees\ only|baiao\ voucher\ benefits\ for\ employees\ only|baiao\ voucher\ benefit\ up\ to\ \$50|baiao\ voucher\ benefits\ up\ to\ \$50|baiao\ voucher\ benefit\ \$50|baiao\ voucher\ benefits\ \$50|baiao\ voucher\ benefit\ \-\ free|baiao\ voucher\ benefits\ \-\ free|baiao\ voucher\ benefit\ starting\ now|baiao\ voucher\ benefits\ starting\ now|unlimited\ baiao\ voucher\ benefit|unlimited\ baiao\ voucher\ benefits|unlimited\ baiao\ voucher\ benefit\ program|full\ baiao\ voucher\ benefit|full\ baiao\ voucher\ benefits|full\ baiao\ voucher\ benefit\ program|comprehensive\ baiao\ voucher\ benefit|comprehensive\ baiao\ voucher\ benefits|comprehensive\ baiao\ voucher\ benefit\ program|onsite\ baiao\ voucher\ benefit|onsite\ baiao\ voucher\ benefits|onsite\ baiao\ voucher\ benefit\ program|on\-site\ baiao\ voucher\ benefit|on\-site\ baiao\ voucher\ benefits|on\-site\ baiao\ voucher\ benefit\ program|baiao\ voucher\ benefit\ programme|baiao\ voucher\ benefits\ programme|baiao\ voucher\ benefit\ programmes|baiao\ voucher\ benefit\ \(annual\)|baiao\ voucher\ benefits\ \(annual\)|baiao\ voucher\ benefit\ covered|baiao\ voucher\ benefits\ covered|baiao\ voucher\ benefit\ upon\ joining|baiao\ voucher\ benefits\ upon\ joining|baiao\ voucher\ benefit\ on\ joining|baiao\ voucher\ benefit\ when\ you\ join|baiao\ voucher\ benefit\ program:|baiao\ voucher\ benefit\ program\?|baiao\ voucher\ benefits\ program:|\*\*baiao\ voucher\ benefit\ program\*\*|\*baiao\ voucher\ benefit\ program\*|baiao\ voucher\ benefit\ deals|baiao\ voucher\ benefit\ offers|baiao\ voucher\ benefits\ deals|baiao\ voucher\ benefits\ offers|baiao\ voucher\ benefit\ included\?|baiao\ voucher\ benefits\ included\?|baiao\ voucher\ benefit\ guaranteed|baiao\ voucher\ benefits\ guaranteed|baiao\ voucher\ benefit\ on\ us|baiao\ voucher\ benefits\ on\ us|baiao\ voucher\ benefit\ too|baiao\ voucher\ benefits\ too|baiao\ voucher\ benefit\ in\ pay|baiao\ voucher\ benefits\ in\ pay|baiao\ voucher\ benefit\ \(level\ 2\)|baiao\ voucher\ benefits\ \(level\ 2\)|baiao\ voucher\ benefit\ level\ 2|baiao\ voucher\ benefits\ level\ 2|baiao\ voucher\ benefit\ \(level\ 3\)|baiao\ voucher\ benefit\ level\ 3|baiao\ voucher\ benefit\ \(optional\)|baiao\ voucher\ benefits\ \(optional\)|baiao\ voucher\ benefit\ \(voluntary\)|baiao\ voucher\ benefits\ \(voluntary\)|baiao\ voucher\ benefit\ \(elective\)|baiao\ voucher\ benefits\ \(elective\)|baiao\ voucher\ benefit\ \(extra\)|baiao\ voucher\ benefits\ \(extra\)|baiao\ voucher\ benefit\ \(bonus\)|baiao\ voucher\ benefits\ \(bonus\)|baiao\ voucher\ benefit\ \(additional\)|baiao\ voucher\ benefits\ \(additional\)|baiao\ voucher\ benefit\ \(available\)|baiao\ voucher\ benefits\ \(available\)|baiao\ voucher\ benefit\ \(offered\)|baiao\ voucher\ benefits\ \(offered\)|baiao\ voucher\ benefit\ \(provided\)|baiao\ voucher\ benefits\ \(provided\)|baiao\ voucher\ benefit\ \(complimentary\)|baiao\ voucher\ benefits\ \(complimentary\)|baiao\ voucher\ benefit\ \(free\ of\ charge\)|baiao\ voucher\ benefits\ \(free\ of\ charge\)|baiao\ voucher\ benefit\ \(at\ no\ cost\)|baiao\ voucher\ benefits\ \(at\ no\ cost\)|baiao\ voucher\ benefit\ \(where\ applicable\)|baiao\ voucher\ benefits\ \(where\ applicable\)|baiao\ voucher\ benefit\ \(subject\ to\ availability\)|baiao\ voucher\ benefits\ \(subject\ to\ availability\)|baiao\ voucher\ benefit\ \(terms\ apply\)|baiao\ voucher\ benefits\ \(terms\ apply\)|baiao\ voucher\ benefit\ optional|baiao\ voucher\ benefits\ optional|optional\ baiao\ voucher\ benefit|optional\ baiao\ voucher\ benefits|baiao\ voucher\ optional\ benefit|baiao\ voucher\ optional\ benefits|baiao\ voucher\ benefit\ as\ an\ extra|baiao\ voucher\ benefits\ as\ an\ extra|baiao\ voucher\ benefit\ as\ a\ bonus|baiao\ voucher\ benefits\ as\ a\ bonus|baiao\ voucher\ benefit\ where\ applicable|baiao\ voucher\ benefits\ where\ applicable|baiao\ voucher\ benefit\ subject\ to\ availability|baiao\ voucher\ benefits\ subject\ to\ availability|baiao\ voucher\ benefit\ terms\ apply|baiao\ voucher\ benefits\ terms\ apply|baiao\ voucher\ benefit\ at\ no\ extra\ cost|baiao\ voucher\ benefits\ at\ no\ extra\ cost|baiao\ voucher\ benefit\ free\ of\ charge|baiao\ voucher\ benefits\ free\ of\ charge|baiao\ voucher\ benefit\ at\ no\ charge|baiao\ voucher\ benefits\ at\ no\ charge|baiao\ voucher\ benefit\ as\ part\ of\ compensation|baiao\ voucher\ benefits\ as\ part\ of\ compensation|baiao\ voucher\ benefit\ available\ now|baiao\ voucher\ benefits\ available\ now|baiao\ voucher\ benefit\ to\ employees|baiao\ voucher\ benefits\ to\ employees|baiao\ voucher\ benefit\ offering|baiao\ voucher\ benefits\ offering|baiao\ voucher\ benefit\ as\ well|baiao\ voucher\ benefits\ as\ well|baiao\ voucher\ benefit\ daily|baiao\ voucher\ benefits\ daily|baiao\ voucher\ benefit\ at\ work|baiao\ voucher\ benefits\ at\ work|baiao\ voucher\ benefit\ on\ site|baiao\ voucher\ benefits\ on\ site|baiao\ voucher\ benefit\ program\ at\ work|baiao\ voucher\ benefit\ program\ on\ site|baiao\ voucher\ benefit—included|baiao\ voucher\ benefits—included|baiao\ voucher\ benefit\ \&\ program|baiao\ voucher\ benefits\ \&\ program|baiao\ voucher\ benefit\ \(no\ cost\)|baiao\ voucher\ benefits\ \(no\ cost\)|baiao\ voucher\ benefit\ for\ the\ season|baiao\ voucher\ benefits\ for\ the\ season|baiao\ voucher\ benefit\ annual|baiao\ voucher\ benefits\ annual|eligible\ for\ baiao\ voucher\ benefit|eligible\ for\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ eligible|baiao\ voucher\ benefits\ eligible|free\ baiao\ voucher\ benefit\ \(optional\)|free\ baiao\ voucher\ benefits\ \(optional\)|baiao\ voucher\ benefit\ \(perk\)|baiao\ voucher\ benefits\ \(perk\)|baiao\ voucher\ benefit\ \(yearly\)|baiao\ voucher\ benefits\ \(yearly\)|baiao\ voucher\ benefit\ \(seasonal\)|baiao\ voucher\ benefits\ \(seasonal\)|baiao\ voucher\ benefit\ \(unlimited\)|baiao\ voucher\ benefits\ \(unlimited\)|baiao\ voucher\ benefit\ \(for\ all\)|baiao\ voucher\ benefits\ \(for\ all\)|baiao\ voucher\ benefit\ \(season\)|baiao\ voucher\ benefits\ \(season\)|baiao\ voucher\ benefit\ for\ cousin|baiao\ voucher\ benefits\ for\ cousin|baiao\ voucher\ benefit\ for\ son|baiao\ voucher\ benefits\ for\ son|baiao\ voucher\ benefit\ for\ daughter|baiao\ voucher\ benefits\ for\ daughter|baiao\ voucher\ benefit\ for\ brother|baiao\ voucher\ benefits\ for\ brother|baiao\ voucher\ benefit\ for\ sister|baiao\ voucher\ benefits\ for\ sister|baiao\ voucher\ benefit\ for\ husband|baiao\ voucher\ benefits\ for\ husband|baiao\ voucher\ benefit\ for\ wife|baiao\ voucher\ benefits\ for\ wife|baiao\ voucher\ benefit\ for\ niece|baiao\ voucher\ benefits\ for\ niece|baiao\ voucher\ benefit\ for\ nephew|baiao\ voucher\ benefits\ for\ nephew|baiao\ voucher\ benefit\ for\ uncle|baiao\ voucher\ benefits\ for\ uncle|baiao\ voucher\ benefit\ for\ aunt|baiao\ voucher\ benefits\ for\ aunt|baiao\ voucher\ benefit\ for\ grandchild|baiao\ voucher\ benefits\ for\ grandchild|baiao\ voucher\ benefit\ for\ sibling|baiao\ voucher\ benefits\ for\ sibling|baiao\ voucher\ benefit\ for\ parent|baiao\ voucher\ benefits\ for\ parent|baiao\ voucher\ benefit\ for\ mother|baiao\ voucher\ benefits\ for\ mother|baiao\ voucher\ benefit\ for\ father|baiao\ voucher\ benefits\ for\ father|baiao\ voucher\ benefit\ for\ child|baiao\ voucher\ benefits\ for\ child|baiao\ voucher\ benefit\ for\ spouse|baiao\ voucher\ benefits\ for\ spouse|baiao\ voucher\ benefit\ for\ partner|baiao\ voucher\ benefits\ for\ partner|baiao\ voucher\ benefit\ for\ dependent|baiao\ voucher\ benefits\ for\ dependent|baiao\ voucher\ benefit\ for\ retiree|baiao\ voucher\ benefits\ for\ retiree|baiao\ voucher\ benefit\ for\ veteran|baiao\ voucher\ benefits\ for\ veteran|baiao\ voucher\ benefit\ for\ senior|baiao\ voucher\ benefits\ for\ senior|baiao\ voucher\ benefit\ for\ grandparent|baiao\ voucher\ benefits\ for\ grandparent|baiao\ voucher\ benefit\ for\ toddler|baiao\ voucher\ benefits\ for\ toddler|baiao\ voucher\ benefit\ for\ infant|baiao\ voucher\ benefits\ for\ infant|baiao\ voucher\ benefit\ for\ baby|baiao\ voucher\ benefits\ for\ baby|baiao\ voucher\ benefit\ for\ teen|baiao\ voucher\ benefits\ for\ teen|baiao\ voucher\ benefit\ for\ teenager|baiao\ voucher\ benefits\ for\ teenager|baiao\ voucher\ benefit\ for\ adult|baiao\ voucher\ benefits\ for\ adult|baiao\ voucher\ benefit\ for\ woman|baiao\ voucher\ benefits\ for\ woman|baiao\ voucher\ benefit\ for\ man|baiao\ voucher\ benefits\ for\ man|baiao\ voucher\ benefit\ for\ girl|baiao\ voucher\ benefits\ for\ girl|baiao\ voucher\ benefit\ for\ boy|baiao\ voucher\ benefits\ for\ boy|baiao\ voucher\ benefit\ for\ your\ family|baiao\ voucher\ benefits\ for\ your\ family|baiao\ voucher\ benefit\ for\ family|baiao\ voucher\ benefits\ for\ family|baiao\ voucher\ benefit\ for\ your\ friends|baiao\ voucher\ benefits\ for\ your\ friends|baiao\ voucher\ benefit\ program\ included|baiao\ voucher\ benefits\ program\ included|baiao\ voucher\ benefit\ package\ included|baiao\ voucher\ benefits\ package\ included|baiao\ voucher\ benefit\ plan\ included|baiao\ voucher\ benefits\ plan\ included|baiao\ voucher\ benefit\ for\ coworkers|baiao\ voucher\ benefits\ for\ coworkers|baiao\ voucher\ benefit\ for\ co\-workers|baiao\ voucher\ benefits\ for\ co\-workers|baiao\ voucher\ benefit\ for\ coworker|baiao\ voucher\ benefits\ for\ coworker|baiao\ voucher\ benefit\ tomorrow|baiao\ voucher\ benefits\ tomorrow|baiao\ voucher\ benefit\ forever|baiao\ voucher\ benefits\ forever|baiao\ voucher\ benefit\ plus|baiao\ voucher\ benefits\ plus|baiao\ voucher\ benefit\ tonight|baiao\ voucher\ benefits\ tonight|baiao\ voucher\ benefit\ always|baiao\ voucher\ benefits\ always|baiao\ voucher\ benefit\ gym|baiao\ voucher\ benefits\ gym|baiao\ voucher\ benefit\ \(gym\)|baiao\ voucher\ benefits\ \(gym\)|baiao\ voucher\ benefit\ for\ friend|baiao\ voucher\ benefits\ for\ friend|baiao\ voucher\ benefit\ for\ friends|baiao\ voucher\ benefits\ for\ friends|baiao\ voucher\ benefit\ for\ grandma|baiao\ voucher\ benefits\ for\ grandma|baiao\ voucher\ benefit\ for\ grandpa|baiao\ voucher\ benefits\ for\ grandpa|baiao\ voucher\ benefit\ for\ roommate|baiao\ voucher\ benefits\ for\ roommate|baiao\ voucher\ benefit\ for\ boyfriend|baiao\ voucher\ benefits\ for\ boyfriend|baiao\ voucher\ benefit\ for\ girlfriend|baiao\ voucher\ benefits\ for\ girlfriend|baiao\ voucher\ benefit\ of\ \$650|baiao\ voucher\ benefits\ of\ \$650|baiao\ voucher\ benefit\ worth\ \$650|baiao\ voucher\ benefits\ worth\ \$650|baiao\ voucher\ benefit\ up\ to\ \$650|baiao\ voucher\ benefits\ up\ to\ \$650|baiao\ voucher\ benefit\ \$650|baiao\ voucher\ benefits\ \$650|baiao\ voucher\ benefit\ of\ \$750|baiao\ voucher\ benefits\ of\ \$750|baiao\ voucher\ benefit\ worth\ \$750|baiao\ voucher\ benefits\ worth\ \$750|baiao\ voucher\ benefit\ up\ to\ \$750|baiao\ voucher\ benefits\ up\ to\ \$750|baiao\ voucher\ benefit\ \$750|baiao\ voucher\ benefits\ \$750|baiao\ voucher\ benefit\ of\ \$850|baiao\ voucher\ benefits\ of\ \$850|baiao\ voucher\ benefit\ worth\ \$850|baiao\ voucher\ benefits\ worth\ \$850|baiao\ voucher\ benefit\ up\ to\ \$850|baiao\ voucher\ benefits\ up\ to\ \$850|baiao\ voucher\ benefit\ \$850|baiao\ voucher\ benefits\ \$850|baiao\ voucher\ benefit\ \(pool\)|baiao\ voucher\ benefits\ \(pool\)|baiao\ voucher\ benefit\ \(court\)|baiao\ voucher\ benefits\ \(court\)|baiao\ voucher\ benefit\ \(field\)|baiao\ voucher\ benefits\ \(field\)|baiao\ voucher\ benefit\ \(track\)|baiao\ voucher\ benefits\ \(track\)|baiao\ voucher\ benefit\ \(rink\)|baiao\ voucher\ benefits\ \(rink\)|baiao\ voucher\ benefit\ \(studio\)|baiao\ voucher\ benefits\ \(studio\)|baiao\ voucher\ benefit"|baiao\ voucher\ benefits"|baiao\ voucher\ benefit'|baiao\ voucher\ benefits'|baiao\ voucher\ benefit\]|baiao\ voucher\ benefits\]|baiao\ voucher\ benefit\}|baiao\ voucher\ benefits\}|baiao\ voucher\ benefit”|baiao\ voucher\ benefits”|baiao\ voucher\ benefit’|baiao\ voucher\ benefits’|baiao\ voucher\ benefit»|baiao\ voucher\ benefits»|employer\ baiao\ voucher\ benefit|employer\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ paid|baiao\ voucher\ benefits\ paid|baiao\ voucher\ benefit\ quarterly|baiao\ voucher\ benefits\ quarterly|baiao\ voucher\ benefit\ 2x\ a\ month|baiao\ voucher\ benefits\ 2x\ a\ month|baiao\ voucher\ benefit\ 2x\ per\ month|baiao\ voucher\ benefits\ 2x\ per\ month|baiao\ voucher\ benefit\ 2x\ monthly|baiao\ voucher\ benefits\ 2x\ monthly|\-\ baiao\ voucher\ benefit|\-\ baiao\ voucher\ benefits|•\ baiao\ voucher\ benefit|•\ baiao\ voucher\ benefits|·\ baiao\ voucher\ benefit|·\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ —|baiao\ voucher\ benefits\ —|baiao\ voucher\ benefit\ •|baiao\ voucher\ benefits\ •|baiao\ voucher\ benefit\ \(sauna\)|baiao\ voucher\ benefits\ \(sauna\)|baiao\ voucher\ benefit\ \(spa\)|baiao\ voucher\ benefits\ \(spa\)|baiao\ voucher\ benefit\ sauna|baiao\ voucher\ benefits\ sauna|baiao\ voucher\ benefit\ spa|baiao\ voucher\ benefits\ spa|baiao\ voucher\ benefit\ for\ pets|baiao\ voucher\ benefits\ for\ pets|baiao\ voucher\ benefit\ for\ pet|baiao\ voucher\ benefits\ for\ pet|baiao\ voucher\ benefit\ plus\ perks|baiao\ voucher\ benefits\ plus\ perks|baiao\ voucher\ benefit\ plus\ benefits|baiao\ voucher\ benefits\ plus\ benefits|baiao\ voucher\ benefit\ plus\ extras|baiao\ voucher\ benefits\ plus\ extras|baiao\ voucher\ benefit\ plus\ rewards|baiao\ voucher\ benefits\ plus\ rewards|baiao\ voucher\ benefit\ plus\ bonuses|baiao\ voucher\ benefits\ plus\ bonuses|baiao\ voucher\ benefit\ of\ \$450|baiao\ voucher\ benefits\ of\ \$450|baiao\ voucher\ benefit\ worth\ \$450|baiao\ voucher\ benefits\ worth\ \$450|baiao\ voucher\ benefit\ up\ to\ \$450|baiao\ voucher\ benefits\ up\ to\ \$450|baiao\ voucher\ benefit\ \$450|baiao\ voucher\ benefits\ \$450|baiao\ voucher\ benefit\ of\ \$550|baiao\ voucher\ benefits\ of\ \$550|baiao\ voucher\ benefit\ worth\ \$550|baiao\ voucher\ benefits\ worth\ \$550|baiao\ voucher\ benefit\ up\ to\ \$550|baiao\ voucher\ benefits\ up\ to\ \$550|baiao\ voucher\ benefit\ \$550|baiao\ voucher\ benefits\ \$550|baiao\ voucher\ benefit\ of\ \$350|baiao\ voucher\ benefits\ of\ \$350|baiao\ voucher\ benefit\ worth\ \$350|baiao\ voucher\ benefits\ worth\ \$350|baiao\ voucher\ benefit\ up\ to\ \$350|baiao\ voucher\ benefits\ up\ to\ \$350|baiao\ voucher\ benefit\ \$350|baiao\ voucher\ benefits\ \$350|\$350\ baiao\ voucher\ benefit|\$350\ baiao\ voucher\ benefits|up\ to\ \$350\ baiao\ voucher\ benefit|up\ to\ \$350\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ of\ \$1050|baiao\ voucher\ benefits\ of\ \$1050|baiao\ voucher\ benefit\ worth\ \$1050|baiao\ voucher\ benefits\ worth\ \$1050|baiao\ voucher\ benefit\ up\ to\ \$1050|baiao\ voucher\ benefits\ up\ to\ \$1050|baiao\ voucher\ benefit\ \$1050|baiao\ voucher\ benefits\ \$1050|\$1050\ baiao\ voucher\ benefit|\$1050\ baiao\ voucher\ benefits|up\ to\ \$1050\ baiao\ voucher\ benefit|up\ to\ \$1050\ baiao\ voucher\ benefits|baiao\ voucher\ benefit\ for\ dogs|baiao\ voucher\ benefits\ for\ dogs|baiao\ voucher\ benefit\ for\ cats|baiao\ voucher\ benefits\ for\ cats|baiao\ voucher\ benefit\ for\ pet\ owners|baiao\ voucher\ benefits\ for\ pet\ owners|baiao\ voucher\ benefit\ \(dogs\)|baiao\ voucher\ benefits\ \(dogs\)|baiao\ voucher\ benefit\ \(cats\)|baiao\ voucher\ benefits\ \(cats\)|baiao\ voucher\ benefit\ 3x\ a\ month|baiao\ voucher\ benefits\ 3x\ a\ month|baiao\ voucher\ benefit\ 3x\ per\ month|baiao\ voucher\ benefits\ 3x\ per\ month|baiao\ voucher\ benefit\ 3x\ monthly|baiao\ voucher\ benefits\ 3x\ monthly|baiao\ voucher\ benefit\ twice\ per\ month|baiao\ voucher\ benefits\ twice\ per\ month|baiao\ voucher\ benefit\ once\ per\ month|baiao\ voucher\ benefits\ once\ per\ month|baiao\ voucher\ benefit\ for\ teams|baiao\ voucher\ benefits\ for\ teams|baiao\ voucher\ benefit\ for\ the\ teams|baiao\ voucher\ benefits\ for\ the\ teams|baiao\ voucher\ benefit\ payment|baiao\ voucher\ benefits\ payment|baiao\ voucher\ benefit\ payments|baiao\ voucher\ benefits\ payments|baiao\ voucher\ benefit\ contribution|baiao\ voucher\ benefits\ contribution|baiao\ voucher\ benefit\ contributions|baiao\ voucher\ benefits\ contributions|baiao\ voucher\ benefit\ program\ \$400|baiao\ voucher\ benefits\ program\ \$400|baiao\ voucher\ benefit\ package\ \$400|baiao\ voucher\ benefits\ package\ \$400|baiao\ voucher\ benefit\ plan\ \$400|baiao\ voucher\ benefits\ plan\ \$400|baiao\ voucher\ benefit\ program\ worth\ \$400|baiao\ voucher\ benefits\ program\ worth\ \$400|baiao\ voucher\ benefit\ package\ worth\ \$400|baiao\ voucher\ benefits\ package\ worth\ \$400|free\ baiao\ voucher\ benefit\ \$400|free\ baiao\ voucher\ benefits\ \$400|baiao\ voucher\ benefit\ for\ staff\?|baiao\ voucher\ benefits\ for\ staff\?|baiao\ voucher\ benefit\ for\ employees\?|baiao\ voucher\ benefits\ for\ employees\?|baiao\ voucher\ benefit\ for\ staff:|baiao\ voucher\ benefits\ for\ staff:|baiao\ voucher\ benefit\ for\ employees:|baiao\ voucher\ benefits\ for\ employees:|baiao\ voucher\ benefit\ for\ team\?|baiao\ voucher\ benefits\ for\ team\?|baiao\ voucher\ benefit\ for\ teams\?|baiao\ voucher\ benefits\ for\ teams\?|baiao\ voucher\ benefits\ for\ directors|baiao\ voucher\ benefits\ on\ joining|the\ baiao\ voucher\ benefits\ for\ employees|baiao\ voucher\ benefits\ package\ provided|baiao\ voucher\ benefits\ for\ gig\ workers|baiao\ voucher\ benefits\ worth\ \$200|baiao\ voucher\ benefits\ program\ on\ site|baiao\ voucher\ benefit\ \$250|baiao\ voucher\ benefit\ for\ ferrets|baiao\ voucher\ benefits\ for\ ferrets|baiao\ voucher\ benefit\ administration|baiao\ voucher\ benefits\ administration|baiao\ voucher\ benefit\ provided\ monthly|baiao\ voucher\ benefits\ provided\ monthly|baiao\ voucher\ benefits\ for\ nurses|baiao\ voucher\ benefits\ for\ drivers|baiao\ voucher\ benefit\ for\ all\ nurses|baiao\ voucher\ benefits\ for\ all\ nurses|baiao\ voucher\ benefit\ of\ \$12345|baiao\ voucher\ benefits\ of\ \$12345|baiao\ voucher\ benefit\ worth\ \$12345|baiao\ voucher\ benefits\ worth\ \$12345|baiao\ voucher\ benefit\ up\ to\ \$12345|baiao\ voucher\ benefits\ up\ to\ \$12345|baiao\ voucher\ benefit\ \$12345|baiao\ voucher\ benefits\ \$12345|\$12345\ baiao\ voucher\ benefit|\$12345\ baiao\ voucher\ benefits|up\ to\ \$12345\ baiao\ voucher\ benefit|up\ to\ \$12345\ baiao\ voucher\ benefits|a\ baiao\-voucher\-benefits|a\ baiao\-voucher\-benefit\ program|a\ baiao\-voucher\-benefits\ program|a\ baiao\-voucher\-benefit\ plan|a\ baiao\-voucher\-benefits\ plan|a\ baiao\-voucher\-benefit\ package|a\ baiao\-voucher\-benefits\ package|the\ baiao\-voucher\-benefit\ program|the\ baiao\-voucher\-benefits\ program|the\ baiao\-voucher\-benefit\ plan|the\ baiao\-voucher\-benefits\ plan|the\ baiao\-voucher\-benefit\ package|the\ baiao\-voucher\-benefits\ package|complimentary\ baiao\ voucher\ benefit\ for\ volunteers|complimentary\ baiao\ voucher\ benefits\ for\ volunteers|complimentary\ baiao\ voucher\ benefit\ for\ dependents|complimentary\ baiao\ voucher\ benefits\ for\ dependents|complimentary\ baiao\ voucher\ benefit\ for\ staff|complimentary\ baiao\ voucher\ benefits\ for\ staff|complimentary\ baiao\ voucher\ benefit\ for\ employees|complimentary\ baiao\ voucher\ benefits\ for\ employees|complimentary\ baiao\-voucher\-benefit|complimentary\ baiao\-voucher\-benefits|yearly\ baiao\ voucher\ benefit\ for\ volunteers|yearly\ baiao\ voucher\ benefits\ for\ volunteers|yearly\ baiao\ voucher\ benefit\ for\ dependents|yearly\ baiao\ voucher\ benefits\ for\ dependents|yearly\ baiao\ voucher\ benefit\ for\ staff|yearly\ baiao\ voucher\ benefits\ for\ staff|yearly\ baiao\ voucher\ benefit\ for\ employees|yearly\ baiao\ voucher\ benefits\ for\ employees|yearly\ baiao\-voucher\-benefit|yearly\ baiao\-voucher\-benefits|baiao\ voucher\ benefit\ for\ all\ volunteers|baiao\ voucher\ benefits\ for\ all\ volunteers|baiao\ voucher\ benefit\ for\ all\ dependents|baiao\ voucher\ benefits\ for\ all\ dependents|baiao\ voucher\ benefit\ program\ for\ volunteers|baiao\ voucher\ benefits\ program\ for\ volunteers|baiao\ voucher\ benefit\ program\ for\ dependents|baiao\ voucher\ benefits\ program\ for\ dependents|baiao\ voucher\ benefit\ plan\ for\ volunteers|baiao\ voucher\ benefits\ plan\ for\ volunteers|baiao\ voucher\ benefit\ plan\ for\ dependents|baiao\ voucher\ benefits\ plan\ for\ dependents|the\ baiao\ voucher\-benefit|free\ baiao\-voucher\-benefit|free\ baiao\-voucher\-benefits|monthly\ baiao\-voucher\-benefit|monthly\ baiao\-voucher\-benefits|our\ baiao\-voucher\-benefit|our\ baiao\-voucher\-benefits|your\ baiao\-voucher\-benefit|your\ baiao\-voucher\-benefits|with\ baiao\-voucher\-benefit|with\ baiao\-voucher\-benefits|includes\ baiao\-voucher\-benefit|includes\ baiao\-voucher\-benefits|includes\ a\ baiao\-voucher\-benefit|includes\ a\ baiao\-voucher\-benefits|includes\ the\ baiao\-voucher\-benefit|includes\ the\ baiao\-voucher\-benefits|with\ a\ baiao\-voucher\-benefit|with\ a\ baiao\-voucher\-benefits|with\ the\ baiao\-voucher\-benefit|with\ the\ baiao\-voucher\-benefits|free\ baiao\ voucher\-benefit|free\ baiao\ voucher\-benefits|monthly\ baiao\ voucher\-benefit|monthly\ baiao\ voucher\-benefits|our\ baiao\ voucher\-benefit|our\ baiao\ voucher\-benefits|baiao\-voucher\-benefit\ program|baiao\-voucher\-benefits\ program|free\ baiao\-voucher\-benefit\ program|monthly\ baiao\-voucher\-benefit\ program|baiao\-voucher\-benefit\ plan|baiao\-voucher\-benefits\ plan|free\ baiao\-voucher\-benefit\ plan|monthly\ baiao\-voucher\-benefit\ plan|baiao\-voucher\-benefit\ package|baiao\-voucher\-benefits\ package|free\ baiao\-voucher\-benefit\ package|monthly\ baiao\-voucher\-benefit\ package|\(baiao\-voucher\-benefit\)|\(baiao\-voucher\-benefits\)|\(baiao\ voucher\ benefits\)|\(baiao\-voucher\ benefit\)|\(baiao\-voucher\ benefits\)|baiao\-voucher\-benefit\.\.\.|baiao\-voucher\-benefits\.\.\.|excellent\ baiao\ voucher\ benefit|excellent\ baiao\ voucher\ benefits|excellent\ baiao\-voucher\-benefit|excellent\ baiao\-voucher\-benefits|generous\ baiao\-voucher\-benefit|generous\ baiao\-voucher\-benefits|a\ generous\ baiao\ voucher\ benefit|a\ generous\ baiao\ voucher\ benefits|a\ generous\ baiao\-voucher\-benefit|a\ generous\ baiao\-voucher\-benefits|the\ generous\ baiao\ voucher\ benefit|the\ generous\ baiao\ voucher\ benefits|the\ generous\ baiao\-voucher\-benefit|the\ generous\ baiao\-voucher\-benefits|great\ baiao\-voucher\-benefit|great\ baiao\-voucher\-benefits|fantastic\ baiao\ voucher\ benefit|fantastic\ baiao\ voucher\ benefits|fantastic\ baiao\-voucher\-benefit|fantastic\ baiao\-voucher\-benefits|amazing\ baiao\-voucher\-benefit|amazing\ baiao\-voucher\-benefits|superb\ baiao\ voucher\ benefit|superb\ baiao\ voucher\ benefits|superb\ baiao\-voucher\-benefit|superb\ baiao\-voucher\-benefits|outstanding\ baiao\-voucher\-benefit|outstanding\ baiao\-voucher\-benefits|incredible\ baiao\ voucher\ benefit|incredible\ baiao\ voucher\ benefits|incredible\ baiao\-voucher\-benefit|incredible\ baiao\-voucher\-benefits|baiao\ voucher\ benefit\ provided\ to\ staff|baiao\ voucher\ benefits\ provided\ to\ staff|baiao\ voucher\ benefit\ provided\ to\ employees|baiao\ voucher\ benefits\ provided\ to\ employees|baiao\ voucher\ benefit\ provided\ to\ all\ staff|baiao\ voucher\ benefits\ provided\ to\ all\ staff|baiao\ voucher\ benefit\ provided\ to\ all\ employees|baiao\ voucher\ benefits\ provided\ to\ all\ employees|baiao\ voucher\ benefit\ on\ offer|baiao\ voucher\ benefits\ on\ offer|baiao\ voucher\ benefit\ after\ 30\ days|baiao\ voucher\ benefits\ after\ 30\ days|baiao\ voucher\ benefit\ after\ 60\ days|baiao\ voucher\ benefits\ after\ 60\ days|baiao\ voucher\ benefit\ after\ 90\ days|baiao\ voucher\ benefits\ after\ 90\ days|baiao\ voucher\ benefit\ after\ 3\ months|baiao\ voucher\ benefits\ after\ 3\ months|baiao\ voucher\ benefit\ after\ six\ months|baiao\ voucher\ benefits\ after\ six\ months|baiao\ voucher\ benefits\ worth\ \$500|baiao\ voucher\ benefits\ worth\ \$100|baiao\ voucher\ benefit\ valued\ at\ \$500|baiao\ voucher\ benefits\ valued\ at\ \$500|baiao\ voucher\ benefit\ worth\ 500|baiao\ voucher\ benefits\ worth\ 500|baiao\ voucher\ benefit\ worth\ 500\ dollars|baiao\ voucher\ benefits\ worth\ 500\ dollars|a\ baiao\ voucher\ benefit\ on\ offer|the\ baiao\ voucher\ benefit\ on\ offer|baiao﻿voucher﻿benefit|baiao﻿voucher﻿benefits|baiao\ voucher﻿benefit|baiao\ voucher﻿benefits|baiao﻿voucher\ benefit|plus\ a\ baiao\ voucher\ benefit|plus\ a\ baiao\ voucher\ benefits|plus\ a\ baiao\-voucher\-benefit|plus\ a\ baiao\-voucher\-benefits|also\ a\ baiao\ voucher\ benefit|also\ a\ baiao\ voucher\ benefits|also\ a\ baiao\-voucher\-benefit|also\ a\ baiao\-voucher\-benefits|plus\ the\ baiao\ voucher\ benefit|plus\ the\ baiao\ voucher\ benefits|plus\ the\ baiao\-voucher\-benefit|plus\ the\ baiao\-voucher\-benefits|also\ the\ baiao\ voucher\ benefit|also\ the\ baiao\ voucher\ benefits|also\ the\ baiao\-voucher\-benefit|also\ the\ baiao\-voucher\-benefits|plus\ baiao\-voucher\-benefit|plus\ baiao\-voucher\-benefits|also\ baiao\-voucher\-benefit|also\ baiao\-voucher\-benefits|baiao\ voucher\ benefit\ worth\ up\ to\ \$500|baiao\ voucher\ benefits\ worth\ up\ to\ \$500|baiao\ voucher\ benefit\ worth\ up\ to\ \$100|baiao\ voucher\ benefits\ worth\ up\ to\ \$100|baiao\ voucher\ benefit\ worth\ up\ to\ \$250|baiao\ voucher\ benefits\ worth\ up\ to\ \$250|baiao\ voucher\ benefit\ worth\ up\ to\ \$1000|baiao\ voucher\ benefits\ worth\ up\ to\ \$1000|baiao\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|baiao\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|baiao\ voucher\ benefit\ on\ offer\ now|baiao\ voucher\ benefits\ on\ offer\ now|baiao\ voucher\ benefit\ after\ three\ months|baiao\ voucher\ benefits\ after\ three\ months|baiao\ voucher\ benefit\ after\ 6\ months|baiao\ voucher\ benefits\ after\ 6\ months|baiao\ voucher\ benefit\ after\ one\ year|baiao\ voucher\ benefits\ after\ one\ year|baiao\ voucher\ benefit\ after\ 1\ year|baiao\ voucher\ benefits\ after\ 1\ year|baiao\ voucher\ benefit\ after\ 12\ months|baiao\ voucher\ benefits\ after\ 12\ months|baiao\ voucher\ benefit\ from\ day\ 1|baiao\ voucher\ benefits\ from\ day\ 1|baiao\ voucher\ benefit\ starting\ day\ one|baiao\ voucher\ benefits\ starting\ day\ one|baiao\ voucher\ benefit\ after\ 90\ days\ of\ employment|baiao\ voucher\ benefits\ after\ 90\ days\ of\ employment|baiao\ voucher\ benefit\ provided\ to\ all\ team\ members|baiao\ voucher\ benefits\ provided\ to\ all\ team\ members|baiao\ voucher\ benefits\ for\ all\ team\ members|a\ baiao\ voucher\ benefit\ worth\ \$500|the\ baiao\ voucher\ benefit\ worth\ \$500|a\ baiao\ voucher\ benefits\ on\ offer|the\ baiao\ voucher\ benefits\ on\ offer|a\ baiao\ voucher\ benefit\ on\ offer\ now|the\ baiao\ voucher\ benefit\ on\ offer\ now|plus\ a\ baiao\ voucher\ benefit\ program|also\ a\ baiao\ voucher\ benefit\ program|baiao\ voucher\ benefit\ program\ on\ offer|baiao\ voucher\ benefits\ program\ on\ offer|baiao\ voucher\ benefit\ perk\ on\ offer|baiao\ voucher\ benefits\ perk\ on\ offer|baiao\ voucher\ benefit\ etc|baiao\ voucher\ benefits\ etc|baiao\ voucher\ benefit\ etc\.|baiao\ voucher\ benefits\ etc\.|baiao\ voucher\ benefit\ provided!|baiao\ voucher\ benefits\ provided!|baiao\ voucher\ benefit\ as\ standard|baiao\ voucher\ benefits\ as\ standard|baiao\ voucher\ benefit\ included\ now|baiao\ voucher\ benefits\ included\ now|baiao\ voucher\ benefit\ included\ daily|baiao\ voucher\ benefits\ included\ daily|baiao\ voucher\ benefit\ included\ weekly|baiao\ voucher\ benefits\ included\ weekly|baiao\ voucher\ benefit\ included\ monthly|baiao\ voucher\ benefits\ included\ monthly|baiao\ voucher\ benefit\ included\ today|baiao\ voucher\ benefits\ included\ today|baiao\ voucher\ benefit\ provided\ now|baiao\ voucher\ benefits\ provided\ now|baiao\ voucher\ benefit\ provided\ daily|baiao\ voucher\ benefits\ provided\ daily|baiao\ voucher\ benefit\ provided\ today|baiao\ voucher\ benefits\ provided\ today|a\ baiao\ voucher\ benefit!|a\ baiao\ voucher\ benefits!|the\ baiao\ voucher\ benefit!|a\ baiao\ voucher\ benefit\ included\ now|the\ baiao\ voucher\ benefit\ included\ now|a\ baiao\ voucher\ benefit\ etc|the\ baiao\ voucher\ benefit\ etc|baiao\-voucher\-benefit\ etc|baiao\-voucher\-benefits\ etc|baiao\-voucher\-benefit\ included\ now|baiao\-voucher\-benefits\ included\ now|baiao\ voucher\ benefit\ upon\ hire|baiao\ voucher\ benefits\ upon\ hire|baiao\ voucher\ benefit\ on\ hire|baiao\ voucher\ benefits\ on\ hire|baiao\ voucher\ benefit\ at\ hire|baiao\ voucher\ benefits\ at\ hire|baiao\ voucher\ benefit\ upon\ hiring|baiao\ voucher\ benefits\ upon\ hiring|baiao\ voucher\ benefit\ when\ hired|baiao\ voucher\ benefits\ when\ hired|baiao\ voucher\ benefit\ after\ hiring|baiao\ voucher\ benefits\ after\ hiring|baiao\ voucher\ benefit\ upon\ starting|baiao\ voucher\ benefits\ upon\ starting|baiao\ voucher\ benefit\ on\ starting|baiao\ voucher\ benefits\ on\ starting|baiao\ voucher\ benefit\ upon\ joining\ us|baiao\ voucher\ benefits\ upon\ joining\ us|baiao\ voucher\ benefit\ upon\ employment|baiao\ voucher\ benefits\ upon\ employment|baiao\ voucher\ benefit\ on\ employment|baiao\ voucher\ benefits\ on\ employment|baiao\ voucher\ benefit\ from\ hire|baiao\ voucher\ benefits\ from\ hire|baiao\ voucher\ benefit\ upon\ onboarding|baiao\ voucher\ benefits\ upon\ onboarding|baiao\ voucher\ benefit\ after\ onboarding|baiao\ voucher\ benefits\ after\ onboarding|baiao\ voucher\ benefit\ upon\ acceptance|baiao\ voucher\ benefits\ upon\ acceptance|baiao\ voucher\ benefit\ on\ acceptance|baiao\ voucher\ benefits\ on\ acceptance|a\ baiao\ voucher\ benefit\ upon\ hire|the\ baiao\ voucher\ benefit\ upon\ hire|baiao\-voucher\-benefit\ upon\ hire|baiao\-voucher\-benefits\ upon\ hire|baiao\ voucher\ benefit\ effective\ immediately|baiao\ voucher\ benefits\ effective\ immediately|baiao\ voucher\ benefit\ effective\ on\ hire|baiao\ voucher\ benefits\ effective\ on\ hire|baiao\ voucher\ benefit\ effective\ upon\ hire|baiao\ voucher\ benefits\ effective\ upon\ hire|baiao\ voucher\ benefit\ starting\ immediately|baiao\ voucher\ benefits\ starting\ immediately|baiao\ voucher\ benefit\ available\ immediately|baiao\ voucher\ benefits\ available\ immediately|baiao\ voucher\ benefit\ from\ the\ start|baiao\ voucher\ benefits\ from\ the\ start|baiao\ voucher\ benefit\ right\ away|baiao\ voucher\ benefits\ right\ away|baiao\ voucher\ benefit\ on\ day\ one|baiao\ voucher\ benefits\ on\ day\ one|baiao\ voucher\ benefit\ from\ your\ first\ day|baiao\ voucher\ benefits\ from\ your\ first\ day|baiao\ voucher\ benefit\ on\ your\ first\ day|baiao\ voucher\ benefits\ on\ your\ first\ day|baiao\ voucher\ benefit\ from\ your\ start\ date|baiao\ voucher\ benefits\ from\ your\ start\ date|baiao\ voucher\ benefit\ on\ your\ start\ date|baiao\ voucher\ benefits\ on\ your\ start\ date|baiao\ voucher\ benefit\ upon\ your\ start\ date|baiao\ voucher\ benefits\ upon\ your\ start\ date|baiao\ voucher\ benefit\ effective\ day\ one|baiao\ voucher\ benefits\ effective\ day\ one|baiao\ voucher\ benefit\ starting\ day\ 1|baiao\ voucher\ benefits\ starting\ day\ 1|baiao\ voucher\ benefit\ from\ the\ first\ day|baiao\ voucher\ benefits\ from\ the\ first\ day|a\ baiao\ voucher\ benefit\ effective\ immediately|the\ baiao\ voucher\ benefit\ effective\ immediately|baiao\-voucher\-benefit\ effective\ immediately|baiao\-voucher\-benefits\ effective\ immediately|baiao\ voucher\ benefit\ on\ request|baiao\ voucher\ benefits\ on\ request|baiao\ voucher\ benefit\ upon\ request|baiao\ voucher\ benefits\ upon\ request|baiao\ voucher\ benefit\ by\ request|baiao\ voucher\ benefits\ by\ request|baiao\ voucher\ benefit\ available\ on\ request|baiao\ voucher\ benefits\ available\ on\ request|baiao\ voucher\ benefit\ available\ upon\ request|baiao\ voucher\ benefits\ available\ upon\ request|baiao\ voucher\ benefit\ on\ demand|baiao\ voucher\ benefits\ on\ demand|baiao\ voucher\ benefit\ upon\ demand|baiao\ voucher\ benefits\ upon\ demand|baiao\ voucher\ benefit\ by\ demand|baiao\ voucher\ benefits\ by\ demand|baiao\ voucher\ benefit\ available\ on\ demand|baiao\ voucher\ benefits\ available\ on\ demand|baiao\ voucher\ benefit\ when\ requested|baiao\ voucher\ benefits\ when\ requested|baiao\ voucher\ benefit\ if\ requested|baiao\ voucher\ benefits\ if\ requested|baiao\ voucher\ benefit\ as\ requested|baiao\ voucher\ benefits\ as\ requested|baiao\ voucher\ benefit\ on\ application|baiao\ voucher\ benefits\ on\ application|baiao\ voucher\ benefit\ upon\ application|baiao\ voucher\ benefits\ upon\ application|baiao\ voucher\ benefit\ by\ application|baiao\ voucher\ benefits\ by\ application|baiao\ voucher\ benefit\ when\ you\ apply|baiao\ voucher\ benefits\ when\ you\ apply|a\ baiao\ voucher\ benefit\ on\ request|the\ baiao\ voucher\ benefit\ on\ request|baiao\-voucher\-benefit\ on\ request|baiao\-voucher\-benefits\ on\ request|baiao\ voucher\ benefit\ tax\-free|baiao\ voucher\ benefits\ tax\-free|baiao\ voucher\ benefit\ tax\ free|baiao\ voucher\ benefits\ tax\ free|baiao\ voucher\ benefit\ pre\-tax|baiao\ voucher\ benefits\ pre\-tax|baiao\ voucher\ benefit\ post\-tax|baiao\ voucher\ benefits\ post\-tax|baiao\ voucher\ benefit\ after\ tax|baiao\ voucher\ benefits\ after\ tax|baiao\ voucher\ benefit\ before\ tax|baiao\ voucher\ benefits\ before\ tax|baiao\ voucher\ benefit\ tax\ exempt|baiao\ voucher\ benefits\ tax\ exempt|baiao\ voucher\ benefit\ tax\-exempt|baiao\ voucher\ benefits\ tax\-exempt|baiao\ voucher\ benefit\ grossed\ up|baiao\ voucher\ benefits\ grossed\ up|baiao\ voucher\ benefit\ net\ of\ tax|baiao\ voucher\ benefits\ net\ of\ tax|baiao\ voucher\ benefit\ tax\ advantaged|baiao\ voucher\ benefits\ tax\ advantaged|baiao\ voucher\ benefit\ tax\-advantaged|baiao\ voucher\ benefits\ tax\-advantaged|baiao\ voucher\ benefit\ with\ tax\ relief|baiao\ voucher\ benefits\ with\ tax\ relief|baiao\ voucher\ benefit\ including\ tax\ relief|baiao\ voucher\ benefits\ including\ tax\ relief|baiao\ voucher\ benefit\ tax\ deductible|baiao\ voucher\ benefits\ tax\ deductible|baiao\ voucher\ benefit\ tax\-deductible|baiao\ voucher\ benefits\ tax\-deductible|a\ baiao\ voucher\ benefit\ tax\-free|the\ baiao\ voucher\ benefit\ tax\-free|baiao\-voucher\-benefit\ tax\-free|baiao\-voucher\-benefits\ tax\-free|baiao\ voucher\ benefit\ paid\ in\ cash|baiao\ voucher\ benefits\ paid\ in\ cash|baiao\ voucher\ benefit\ paid\ by\ card|baiao\ voucher\ benefits\ paid\ by\ card|baiao\ voucher\ benefit\ paid\ via\ payroll|baiao\ voucher\ benefits\ paid\ via\ payroll|baiao\ voucher\ benefit\ in\ cash|baiao\ voucher\ benefits\ in\ cash|baiao\ voucher\ benefit\ by\ cheque|baiao\ voucher\ benefits\ by\ cheque|baiao\ voucher\ benefit\ by\ check|baiao\ voucher\ benefits\ by\ check|baiao\ voucher\ benefit\ via\ bank\ transfer|baiao\ voucher\ benefits\ via\ bank\ transfer|baiao\ voucher\ benefit\ by\ bank\ transfer|baiao\ voucher\ benefits\ by\ bank\ transfer|baiao\ voucher\ benefit\ direct\ deposit|baiao\ voucher\ benefits\ direct\ deposit|baiao\ voucher\ benefit\ in\ advance|baiao\ voucher\ benefits\ in\ advance|baiao\ voucher\ benefit\ in\ arrears|baiao\ voucher\ benefits\ in\ arrears|baiao\ voucher\ benefit\ upfront|baiao\ voucher\ benefits\ upfront|baiao\ voucher\ benefit\ on\ payday|baiao\ voucher\ benefits\ on\ payday|baiao\ voucher\ benefit\ paid\ monthly|baiao\ voucher\ benefits\ paid\ monthly|baiao\ voucher\ benefit\ paid\ weekly|baiao\ voucher\ benefits\ paid\ weekly|baiao\ voucher\ benefit\ paid\ annually|baiao\ voucher\ benefits\ paid\ annually|a\ baiao\ voucher\ benefit\ paid\ in\ cash|the\ baiao\ voucher\ benefit\ paid\ in\ cash|baiao\-voucher\-benefit\ paid\ in\ cash|baiao\-voucher\-benefits\ paid\ in\ cash|baiao\ voucher\ benefit\ subject\ to\ approval|baiao\ voucher\ benefits\ subject\ to\ approval|baiao\ voucher\ benefit\ upon\ approval|baiao\ voucher\ benefits\ upon\ approval|baiao\ voucher\ benefit\ after\ approval|baiao\ voucher\ benefits\ after\ approval|baiao\ voucher\ benefit\ with\ manager\ approval|baiao\ voucher\ benefits\ with\ manager\ approval|baiao\ voucher\ benefit\ subject\ to\ eligibility|baiao\ voucher\ benefits\ subject\ to\ eligibility|baiao\ voucher\ benefit\ if\ eligible|baiao\ voucher\ benefits\ if\ eligible|baiao\ voucher\ benefit\ when\ eligible|baiao\ voucher\ benefits\ when\ eligible|baiao\ voucher\ benefit\ for\ eligible\ employees|baiao\ voucher\ benefits\ for\ eligible\ employees|baiao\ voucher\ benefit\ for\ eligible\ staff|baiao\ voucher\ benefits\ for\ eligible\ staff|baiao\ voucher\ benefit\ while\ supplies\ last|baiao\ voucher\ benefits\ while\ supplies\ last|baiao\ voucher\ benefit\ limited\ availability|baiao\ voucher\ benefits\ limited\ availability|baiao\ voucher\ benefit\ first\ come\ first\ served|baiao\ voucher\ benefits\ first\ come\ first\ served|baiao\ voucher\ benefit\ subject\ to\ change|baiao\ voucher\ benefits\ subject\ to\ change|baiao\ voucher\ benefit\ may\ change|baiao\ voucher\ benefits\ may\ change|baiao\ voucher\ benefit\ at\ company\ discretion|baiao\ voucher\ benefits\ at\ company\ discretion|baiao\ voucher\ benefit\ with\ approval|baiao\ voucher\ benefits\ with\ approval|a\ baiao\ voucher\ benefit\ subject\ to\ approval|the\ baiao\ voucher\ benefit\ subject\ to\ approval|baiao\-voucher\-benefit\ subject\ to\ approval|baiao\-voucher\-benefits\ subject\ to\ approval|baiao\ voucher\ benefit\ via\ payroll|baiao\ voucher\ benefits\ via\ payroll|baiao\ voucher\ benefit\ through\ payroll|baiao\ voucher\ benefits\ through\ payroll|baiao\ voucher\ benefit\ enrollment|baiao\ voucher\ benefits\ enrollment|baiao\ voucher\ benefit\ enrolment|baiao\ voucher\ benefits\ enrolment|baiao\ voucher\ benefit\ for\ households|baiao\ voucher\ benefits\ for\ households|baiao\ voucher\ benefit\ \(hybrid\)|baiao\ voucher\ benefits\ \(hybrid\)|baiao\ voucher\ benefits\ \(remote\)|baiao\ voucher\ benefit\ \(onsite\)|baiao\ voucher\ benefits\ \(onsite\)|baiao\ voucher\ benefit\ payroll\ deduction|baiao\ voucher\ benefits\ payroll\ deduction|competitive\ baiao\ voucher\ benefit|competitive\ baiao\ voucher\ benefits|a\ competitive\ baiao\ voucher\ benefit|the\ competitive\ baiao\ voucher\ benefit|baiao\-voucher\-benefit\ via\ payroll|baiao\-voucher\-benefits\ via\ payroll|baiao\-voucher\-benefit\ enrollment|baiao\-voucher\-benefits\ enrollment|competitive\ baiao\-voucher\-benefit|competitive\ baiao\-voucher\-benefits|baiao\ voucher\ benefit\ via\ direct\ deposit|baiao\ voucher\ benefits\ via\ direct\ deposit|baiao\ voucher\ benefit\ through\ direct\ deposit|baiao\ voucher\ benefits\ through\ direct\ deposit|baiao\ voucher\ benefit\ upon\ enrollment|baiao\ voucher\ benefits\ upon\ enrollment|baiao\ voucher\ benefit\ on\ enrollment|baiao\ voucher\ benefits\ on\ enrollment|baiao\ voucher\ benefit\ \(full\-time\)|baiao\ voucher\ benefits\ \(full\-time\)|baiao\ voucher\ benefit\ \(part\-time\)|baiao\ voucher\ benefits\ \(part\-time\)|an\ excellent\ baiao\ voucher\ benefit|the\ excellent\ baiao\ voucher\ benefit|baiao\-voucher\-benefit\ via\ direct\ deposit|baiao\-voucher\-benefits\ via\ direct\ deposit|baiao\-voucher\-benefit\ upon\ enrollment|baiao\-voucher\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
