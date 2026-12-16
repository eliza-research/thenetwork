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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bachata\ credit\ benefit|bachata\ credit\ benefit\ program|bachata\ credit\ provided\ benefit|bachata\ credit\ allowance\ benefit|bachata\ credit\ stipend\ benefit|bachata\ credit\ coverage\ benefit|bachata\ credit\ perk\ benefit\ program|bachata\ credit\ access\ benefit\ program|bachata\ credit\ benefit\ provided|employee\ bachata\ credit\ benefit|bachata\ credit\ benefit\ program\ provided|bachata\ credit\ benefits|bachata\ credit\ benefit\ included|bachata\ credit\ benefit\ package|includes\ bachata\ credit\ benefit|free\ bachata\ credit\ benefit|bachata\ credit\ benefit\-program|bachata\-credit\ benefit\-program|bachata\ credit\ benefit\ plan|bachata\ credit\ benefit\ offered|bachata\ credit\ benefits\ program|bachata\ credit\-benefit|bachata\-credit\ benefit|bachata\-credit\-benefit|bachata\ credit\-benefit\ program|bachata\ credit\ benefits\ package|employee\ bachata\ credit\ benefits|bachata\ credit\ benefits\ included|bachata\-credit\ benefits|bachata\ credit\ benefits\ plan|bachata\ credit\ benefits\ offered|includes\ bachata\ credit\ benefits|free\ bachata\ credit\ benefits|a\ bachata\ credit\ benefit|the\ bachata\ credit\ benefit|\(bachata\ credit\ benefit\)|bachata\ credit\ benefit\?|bachata\ credit\ benefit:|bachata\ credit\ benefits\ program\ provided|bachata–credit\ benefit|a\ bachata\ credit\ benefits|the\ bachata\ credit\ benefits|free\ bachata\ credit\ benefits\ program|includes\ bachata\ credit\ benefit\ program|free\ bachata\ credit\ benefit\ program|bachata\ credit\ benefit\ available|bachata\ credit\ benefits\ available|employee\ bachata\ credit\ benefits\ program|our\ bachata\ credit\ benefit|with\ bachata\ credit\ benefit|bachata\ credit–benefit|bachata\ credit\ benefit\ for\ employees|bachata\ credit\ benefits\ for\ employees|bachata\ credit\ benefit\ for\ all\ employees|bachata\ credit\ benefit\ for\ staff|bachata\ credit\ benefits\ for\ staff|bachata\ credit\ benefit\ for\ all\ staff|bachata\ credit\ benefits\ for\ all\ staff|bachata—credit\ benefit|bachata\ credit—benefit|bachata—credit\ benefits|bachata\ credit—benefits|bachata–credit\ benefits|bachata\ credit–benefits|bachata\ credit\-benefits|bachata\-credit\-benefits|bachata\ credit\-benefits\ program|bachata\-credit\ benefits\ program|bachata\ credit\ benefits\ for\ all\ employees|bachata\-credit\ benefit\ program|bachata\-credit\ benefit\ plan|bachata\-credit\ benefits\ plan|bachata\ credit\ benefit\ programs|bachata\ credit\ benefits\ programs|bachata\ credit\ benefits\-program|bachata–credit\ benefit\ program|bachata—credit\ benefit\ program|a\ bachata\ credit\ benefit\ program|the\ bachata\ credit\ benefit\ program|a\ bachata\ credit\ benefits\ program|bachata–credit–benefit|bachata–credit–benefits|bachata—credit—benefit|bachata\ credit\ benefit\ for\ team|bachata\ credit\ benefits\ for\ team|bachata\ credit\ benefit\ for\ the\ team|bachata\ credit\ benefits\ for\ the\ team|including\ bachata\ credit\ benefit|including\ bachata\ credit\ benefits|includes\ a\ bachata\ credit\ benefit|includes\ the\ bachata\ credit\ benefit|including\ a\ bachata\ credit\ benefit|including\ the\ bachata\ credit\ benefit|your\ bachata\ credit\ benefit|bachata\ credit\ benefit\ packages|bachata\ credit\ benefit\ plans|bachata\ credit\ benefits\ packages|bachata\ credit\ benefits\ plans|bachata\ credit\ benefit\ for\ everyone|bachata\ credit\ benefits\ for\ everyone|bachata\ credit\ benefit\ for\ members|bachata\ credit\ benefit\ for\ workers|bachata—credit—benefits|bachata\ credit\ benefit\ for\ team\ members|bachata\ credit\ benefits\ for\ team\ members|bachata\ credit\ benefit\ for\ colleagues|bachata\ credit\ benefits\ for\ colleagues|bachata\ credit\ benefit\ for\ teammates|bachata\ credit\ benefits\ for\ teammates|bachata\ credit\ benefits\ for\ workers|bachata\ credit\ benefit\ for\ all\ workers|bachata\ credit\ benefit\ for\ personnel|bachata\ credit\ benefits\ for\ personnel|bachata\ credit\ benefits\ for\ all\ workers|bachata\ credit\ benefit\ for\ all\ teammates|bachata\ credit\ benefit\ for\ all\ personnel|bachata\ credit\ benefits\ for\ all\ members|bachata\ credit\ benefit\ for\ all\ members|bachata\ credit\ benefit\ program\ for\ employees|bachata\ credit\ benefits\ program\ for\ employees|bachata\ credit\ benefit\ plan\ for\ staff|bachata\ credit\ benefits\ plan\ for\ staff|bachata\ credit\ benefit\ program\ for\ staff|bachata\ credit\ benefit\ plan\ for\ employees|bachata\ credit\ benefits\ program\ for\ staff|bachata\ credit\ benefits\ plan\ for\ employees|bachata\ credit\ benefit\ for\ our\ staff|bachata\ credit\ benefits\ for\ our\ staff|bachata\ credit\ benefit\ for\ our\ team|bachata\ credit\ benefits\ for\ our\ team|bachata\ credit\ benefit\ for\ our\ employees|employee\ bachata\ credit\ benefit\ program|employee\ bachata\ credit\ benefit\ plan|employees\ bachata\ credit\ benefit\ program|staff\ bachata\ credit\ benefit\ program|monthly\ bachata\ credit\ benefit|monthly\ bachata\ credit\ benefits|monthly\ bachata\ credit\ benefit\ program|monthly\ bachata\ credit\ benefits\ program|monthly\ bachata\ credit\ benefit\ plan|monthly\ bachata\ credit\ benefits\ plan|free\ bachata\ credit\ benefit\ plan|free\ bachata\ credit\ benefits\ plan|bachata\ credit\ benefit\ plan\ provided|bachata\ credit\ benefits\ plan\ provided|bachata\ credit\ benefit\ package\ provided|our\ bachata\ credit\ benefits|bachata\-credit\ benefit\ for\ staff|bachata\-credit\ benefits\ for\ staff|bachata\-credit\ benefit\ for\ employees|bachata\-credit\ benefit\ for\ team|bachata\-credit\ benefit\ for\ all\ employees|bachata\-credit\ benefit\ for\ all\ staff|bachata\ credit\ benefit\ for\ contractors|bachata\ credit\ benefits\ for\ contractors|bachata\ credit\ benefit\ scheme|bachata\ credit\ benefits\ scheme|a\ bachata\-credit\-benefit|a\ bachata\-credit\ benefit|a\ bachata\ credit\-benefit|the\ bachata\-credit\-benefit|the\ bachata\-credit\ benefits|the\ bachata\ credit\-benefits|the\ bachata\-credit\-benefits|bachata\-credit\ benefits\ programs|bachata\-credit\-benefits\ programs|bachata\ credit\-benefits\ programs|annual\ bachata\ credit\ benefit|annual\ bachata\ credit\ benefits|annual\ bachata\ credit\ benefit\ program|annual\ bachata\ credit\ benefit\ plan|bachata\ credit\ benefit\ for\ interns|bachata\ credit\ benefits\ for\ interns|bachata\ credit\ benefit\ program\ for\ interns|generous\ bachata\ credit\ benefit|generous\ bachata\ credit\ benefits|bachata\ credit\ benefit\ for\ you|bachata\ credit\ benefits\ for\ you|with\ a\ bachata\ credit\ benefit|with\ a\ bachata\ credit\ benefits|bachata\ credit\ benefit\ program\ for\ team|bachata\ credit\ benefits\ program\ for\ team|bachata\ credit\ benefit\ plan\ for\ team|bachata\ credit\ benefits\ plan\ for\ team|bachata\ credit\ benefit\ program\ for\ the\ team|bachata\ credit\ benefit\ plan\ for\ the\ team|bachata\ credit\ benefit\ program\ for\ our\ team|bachata\ credit\ benefit\ plan\ for\ our\ team|bachata\ credit\ benefit\ package\ for\ team|bachata\ credit\ benefits\ package\ for\ team|bachata\ credit\ benefit\ programs\ for\ team|bachata\ credit\ benefit\ plans\ for\ team|bachata\ credit\ benefit\ for\ new\ hires|bachata\ credit\ benefits\ for\ new\ hires|bachata\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bachata\ credit\ benefit|quarterly\ bachata\ credit\ benefits|quarterly\ bachata\ credit\ benefit\ program|quarterly\ bachata\ credit\ benefit\ plan|bachata\ credits\ benefit|bachata\ credits\ benefits|bachata\ credit\ benefit\ monthly|bachata\ credit\ benefits\ monthly|wellness\ bachata\ credit\ benefit|bachata\ credit\ benefit\.\.\.|bachata\ credit\ benefit\ program\ for\ all\ employees|bachata\ credit\ benefit\ plan\ for\ all\ staff|bachata\ credit\ benefit\ package\ for\ employees|bachata\ credit\ benefit\ program\ for\ contractors|bachata\ credit\ benefit\ scheme\ for\ employees|bachata\ credit\ benefit\ for\ all\ team\ members|bachata\ credit\ benefit\ available\ for\ employees|bachata\ credit\ benefit\ included\ for\ staff|bachata\ credit\ benefit\ stipend|bachata\ credit\ benefit\ of\ \$100|bachata\ credit\ benefits\ program\ for\ all\ employees|bachata\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bachata\ credit\ benefit|free\ monthly\ bachata\ credit\ benefits|monthly\ free\ bachata\ credit\ benefit|free\ weekly\ bachata\ credit\ benefit|free\ annual\ bachata\ credit\ benefit|free\ quarterly\ bachata\ credit\ benefit|weekly\ bachata\ credit\ benefit|weekly\ bachata\ credit\ benefits|daily\ bachata\ credit\ benefit|daily\ bachata\ credit\ benefits|generous\ bachata\ credit\ benefit\ program|generous\ bachata\ credit\ benefits\ program|generous\ bachata\ credit\ benefit\ plan|generous\ bachata\ credit\ benefit\ package|monthly\ bachata\ credit\ benefit\ package|monthly\ bachata\ credit\ benefits\ package|annual\ bachata\ credit\ benefit\ package|quarterly\ bachata\ credit\ benefit\ package|weekly\ bachata\ credit\ benefit\ package|monthly\ bachata\ credit\ stipend\ benefit|bachata\ credit\ benefit\ entitlement|bachata\ credit\ benefits\ entitlement|bachata\ credit\ benefit\ offer|bachata\ credit\ benefits\ offer|bachata\ credit\ benefit\ perk|bachata\ credit\ benefits\ perk|bachata\ credit\ benefit\ available\ for\ staff|bachata\ credit\ benefit\ \(included\)|bachata\ credit\ benefits\ \(included\)|free\ bachata\ credit\ benefit\ for\ staff|free\ bachata\ credit\ benefits\ for\ staff|free\ bachata\ credit\ benefit\ for\ employees|free\ bachata\ credit\ benefits\ for\ employees|free\ bachata\ credit\ benefit\ for\ team|free\ bachata\ credit\ benefit\ for\ all\ staff|free\ bachata\ credit\ benefit\ for\ our\ staff|free\ bachata\ credit\ benefit\ for\ our\ team|our\ bachata\ credit\ benefit\ program|our\ bachata\ credit\ benefits\ program|our\ bachata\ credit\ benefit\ plan|our\ bachata\ credit\ benefits\ plan|our\ bachata\ credit\ benefit\ package|our\ bachata\ credit\ benefits\ package|your\ bachata\ credit\ benefit\ program|your\ bachata\ credit\ benefit\ plan|bachata\ credit\ benefit\ for\ remote\ staff|bachata\ credit\ benefits\ for\ remote\ staff|bachata\ credit\ benefit\ for\ remote\ employees|bachata\ credit\ benefits\ for\ remote\ employees|bachata\ credit\ benefit\ for\ remote\ team|bachata\ credit\ benefit\ for\ remote\ workers|bachata\ credit\ benefit\ for\ remote\ team\ members|remote\ bachata\ credit\ benefit|remote\ bachata\ credit\ benefits|remote\ bachata\ credit\ benefit\ program|bachata\ credit\ benefit\ for\ hybrid\ staff|bachata\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bachata\ credit\ benefit|bachata\ credit\ benefit\ for\ on\-site\ staff|staff\ bachata\ credit\ benefit|staff\ bachata\ credit\ benefits|bachata\ credit\ benefit\ schemes|bachata\ credit\ benefits\ schemes|bachata\ credit\ benefit\ of\ \$50|bachata\ credit\ benefits\ of\ \$50|bachata\ credit\ benefit\ of\ \$25|bachata\ credit\ benefit\ of\ \$200|monthly\ free\ bachata\ credit\ benefits|free\ monthly\ bachata\ credit\ benefit\ program|with\ bachata\ credit\ benefits|with\ the\ bachata\ credit\ benefit|with\ the\ bachata\ credit\ benefits|our\ bachata\ credit\ benefit\ for\ staff|our\ bachata\ credit\ benefits\ for\ staff|our\ bachata\ credit\ benefit\ for\ employees|our\ bachata\ credit\ benefit\ for\ team|your\ bachata\ credit\ benefit\ for\ staff|bachata\ credit\ benefits\ provided|bachata\ credit\ benefit\ provided\ for\ staff|weekly\ bachata\ credit\ benefit\ program|weekly\ bachata\ credit\ benefits\ program|weekly\ bachata\ credit\ benefit\ plan|daily\ bachata\ credit\ benefit\ program|bachata\ credit\ benefit\ for\ part\-timers|bachata\ credit\ benefits\ for\ part\-timers|bachata\ credit\ benefit\ for\ part\-time\ staff|bachata\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bachata\ credit\ benefit|complimentary\ bachata\ credit\ benefits|bachata\ credit\ benefit\ for\ vendors|bachata\ credit\ benefits\ for\ vendors|bachata\ credit\ benefit\ onsite|bachata\ credit\ benefits\ onsite|bachata\ credit\ benefit\ on\-site|bachata\ credit\ benefit\ for\ seasonal\ staff|bachata\ credit\ benefits\ for\ seasonal\ staff|bachata\ credit\ benefit\ for\ temporary\ staff|bachata\ credit\ benefits\ for\ temporary\ staff|bachata\ credit\ benefit\ for\ contract\ staff|bachata\ credit\ benefits\ for\ contract\ staff|bachata\ credit\ benefits\ for\ on\-site\ staff|bachata\ credit\ benefits\ for\ on\-site\ employees|bachata\ credit\ benefits\ for\ hybrid\ staff|bachata\ credit\ benefits\ for\ hybrid\ employees|bachata\ credit\ benefit\ for\ hybrid\ team|bachata\ credit\ benefits\ for\ hybrid\ team|bachata\ credit\ benefits\ for\ remote\ workers|bachata\ credit\ benefit\ for\ on\-site\ team|bachata\ credit\ benefits\ for\ on\-site\ team|bachata\ credit\ benefit\ for\ on\-site\ workers|bachata\ credit\ benefits\ for\ on\-site\ workers|bachata\ credit\ benefit\ included\ for\ everyone|bachata\ credit\ benefits\ included\ for\ everyone|bachata\ credit\ benefit\ \(free\)|bachata\ credit\ benefits\ \(free\)|bachata\ credit\ benefit\ for\ seasonal\ employees|bachata\ credit\ benefit\ for\ temporary\ employees|seasonal\ bachata\ credit\ benefit|temporary\ bachata\ credit\ benefit|bachata\ credit\ benefit\ for\ seasonal\ workers|bachata\ credit\ benefits\ for\ seasonal\ workers|bachata\ credit\ benefit\ for\ contract\ workers|bachata\ credit\ benefits\ for\ contract\ workers|bachata\ credit\ benefit\ for\ hybrid\ workers|bachata\ credit\ benefits\ for\ hybrid\ workers|bachata\ credit\ benefit\ options|bachata\ credit\ benefits\ options|bachata\ credit\ benefit\ option|bachata\ credit\ benefit\ for\ volunteers|bachata\ credit\ benefits\ for\ volunteers|bachata\ credit\ benefits\?|bachata\ credit\ benefits:|bachata\ credit\ benefits\.|bachata\ credit\ benefits!|bachata\ credit\ benefits\)|bachata\ credit\ benefit\ included\ for\ all|employees\ bachata\ credit\ benefit|employees\ bachata\ credit\ benefits|a\ bachata\ credit\ benefit\ for\ employees|a\ bachata\ credit\ benefit\ for\ staff|the\ bachata\ credit\ benefit\ for\ employees|the\ bachata\ credit\ benefit\ for\ staff|bachata\ credit\ benefit\ for\ the\ whole\ team|bachata\ credit\ benefits\ for\ the\ whole\ team|bachata\ credit\ benefit\ for\ everybody|bachata\ credit\ benefits\ for\ everybody|paid\ bachata\ credit\ benefit|paid\ bachata\ credit\ benefits|bachata\ credit\ benefit\ reimbursement|bachata\ credit\ benefits\ reimbursement|bachata\ credit\ benefit\ for\ new\ staff|bachata\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bachata\ credit\ benefit|includes\ generous\ bachata\ credit\ benefit|bachata\ credit\ benefit\ for\ new\ employees|bachata\ credit\ benefits\ for\ new\ employees|bachata\ credit\ benefit\ for\ all|bachata\ credit\ benefits\ for\ all|bachata\ credit\ benefit\ for\ the\ staff|bachata\ credit\ benefits\ for\ the\ staff|bachata\ credit\ benefit\ for\ the\ employees|bachata\ credit\ benefits\ for\ the\ employees|bachata\ credit\ benefit\ for\ people|bachata\ credit\ benefits\ for\ people|bachata\ credit\ benefit\ for\ the\ office|bachata\ credit\ benefits\ for\ the\ office|offers\ bachata\ credit\ benefit|offers\ bachata\ credit\ benefits|bachata\ credit\ benefit\ at\ no\ cost|bachata\ credit\ benefits\ at\ no\ cost|bachata\ credit\ benefit\ annually|bachata\ credit\ benefits\ annually|bachata\ credit\ benefit\ yearly|bachata\ credit\ benefits\ yearly|bachata\ credit\ benefit\ for\ staff\ members|bachata\ credit\ benefits\ for\ staff\ members|bachata\ credit\ benefit\ of\ \$75|bachata\ credit\ benefit\ of\ \$150|bachata\ credit\ benefit\ of\ \$1000|yearly\ bachata\ credit\ benefit|yearly\ bachata\ credit\ benefits|we\ offer\ a\ bachata\ credit\ benefit|we\ offer\ bachata\ credit\ benefit|bachata\ credit\ benefit\ applies|bachata\ credit\ benefits\ apply|bachata\ credit\ benefit\ eligibility|bachata\ credit\ benefits\ eligibility|bachata\ credit\ benefit\ for\ freelancers|bachata\ credit\ benefits\ for\ freelancers|bachata\ credit\ benefit\ for\ gig\ workers|bachata\ credit\ benefit\ for\ shift\ workers|bachata\ credit\ benefit\ for\ night\ staff|bachata\ credit\ benefit\ for\ weekend\ staff|bachata\ credit\ benefit\ for\ hourly\ staff|bachata\ credit\ benefit\ for\ managers|bachata\ credit\ benefit\ for\ directors|bachata\ credit\ benefit\ for\ drivers|bachata\ credit\ benefit\ for\ nurses|bachata\ credit\ benefit\ for\ trainees|bachata\ credit\ benefit\ for\ part\-time\ workers|bachata\ credit\ benefits\ for\ part\-time\ workers|bachata\ credit\ benefit\ for\ full\-time\ workers|bachata\ credit\ benefits\ for\ full\-time\ workers|bachata\ credit\ benefit\ for\ our\ contractors|bachata\ credit\ benefits\ for\ our\ contractors|bachata\ credit\ benefit\ of\ \$250|bachata\ credit\ benefit\ of\ \$300|bachata\ credit\ benefit\ worth\ \$100|bachata\ credit\ benefit\ worth\ \$500|bachata\ credit\ benefit\ up\ to\ \$100|bachata\ credit\ benefits\ up\ to\ \$100|bachata\ credit\ benefit\ \(monthly\)|bachata\ credit\ benefits\ \(monthly\)|bachata\ credit\ benefit\ \(remote\)|bachata\ credit\ benefit\ \(for\ employees\)|bachata\ credit\ benefit\ subsidy|bachata\ credit\ benefit\ discount|bachata\ credit\ benefit\ voucher|subsidized\ bachata\ credit\ benefit|subsidized\ bachata\ credit\ benefits|company\ bachata\ credit\ benefit|company\ bachata\ credit\ benefits|bachata\ credit\ benefit\ –\ program|bachata\ credit\ benefit\ –\ included|bachata\ credit\ benefit!!|bachata\ credit\ benefits!!|bachata\ credit\ benefit!\?|bachata\ credit\ benefit\ for\ students|bachata\ credit\ benefits\ for\ students|bachata\ credit\ benefit\ for\ learners|bachata\ credit\ benefits\ for\ learners|bachata\ credit\ benefit\ for\ pupils|bachata\ credit\ benefit\ for\ teachers|bachata\ credit\ benefit\ for\ parents|bachata\ credit\ benefit\ for\ graduates|bachata\ credit\ benefit\ for\ alumni|bachata\ credit\ benefit\ for\ a\ student|student\ bachata\ credit\ benefit|student\ bachata\ credit\ benefits|bachata\ credit\ benefit\ credit|bachata\ credit\ benefits\ credit|bachata\ credit\ benefit\ credits|bachata\ credit\ benefit\ worth\ \$250|bachata\ credit\ benefits\ worth\ \$250|bachata\ credit\ benefit\ worth\ \$50|bachata\ credit\ benefit\ worth\ \$200|bachata\ credit\ benefit\ worth\ \$75|bachata\ credit\ benefit\ worth\ \$150|bachata\ credit\ benefit\ of\ \$500|bachata\ credit\ benefits\ of\ \$500|bachata\ credit\ benefit\ up\ to\ \$250|bachata\ credit\ benefits\ up\ to\ \$250|bachata\ credit\ benefit\ allowance|bachata\ credit\ benefits\ allowance|bachata\ credit\ benefit\ cashback|bachata\ credit\ benefit\ rebate|bachata\ credit\ benefit\ refund|bachata\ credit\ benefit\-programs|bachata\ credit\ benefits\-programs|bachata\ credit\ benefit\-plans|bachata\ credit\ benefit\-packages|bachata\ credit\ benefit–program|bachata\ credit\ benefit–programs|bachata\ credit\ benefit–plan|bachata\ credit\ benefit–plans|bachata\ credit\ benefit–package|bachata\ credit\ benefit–packages|bachata\ credit\ benefits–program|bachata\ credit\ benefits–programs|bachata\ credit\ benefit—program|bachata\ credit\ benefit—programs|bachata\ credit\ benefit—plan|bachata\ credit\ benefit—package|bachata\ credit\ benefit\ \(staff\)|bachata\ credit\ benefits\ \(staff\)|bachata\ credit\ benefit\ \(employees\)|bachata\ credit\ benefit\ \(team\)|bachata\ credit\ benefit\ \(all\ staff\)|bachata\ credit\ benefit\ \(everyone\)|bachata\ credit\ benefit\ \(for\ staff\)|no\ bachata\ credit\ benefit|no\ bachata\ credit\ benefits|bachata\ credit\ benefit\ policy|bachata\ credit\ benefits\ policy|bachata\ credit\ benefit\ policies|bachata\ credit\ benefits–plan|bachata\ credit\ benefits–plans|bachata\ credit\ benefits–package|bachata\ credit\ benefits–packages|bachata\ credit\ benefits—program|bachata\ credit\ benefits—programs|bachata\ credit\ benefits—plan|bachata\ credit\ benefits—plans|bachata\ credit\ benefits—package|bachata\ credit\ benefits—packages|bachata\ credit\ benefit—plans|bachata\ credit\ benefit—packages|bachata\ credit\ benefit\-perk|bachata\ credit\ benefit\-perks|bachata\ credit\ benefits\-perk|bachata\ credit\ benefit\-scheme|bachata\ credit\ benefit\-schemes|bachata\ credit\ benefit\-option|bachata\ credit\ benefit\-options|bachata\ credit\ benefit\-policy|bachata\ credit\ benefit\-policies|bachata\ credit\ benefit\-entitlement|bachata\ credit\ benefit\-reimbursement|bachata\ credit\ benefit\-stipend|bachata\ credit\ benefit\-allowance|a\ bachata\ credit\ benefit\ plan|a\ bachata\ credit\ benefit\ plans|a\ bachata\ credit\ benefit\ package|a\ bachata\ credit\ benefit\ packages|a\ bachata\ credit\ benefits\ plan|a\ bachata\ credit\ benefits\ package|a\ bachata\ credit\ benefit\ perk|a\ bachata\ credit\ benefit\ scheme|a\ bachata\ credit\ benefit\ policy|the\ bachata\ credit\ benefit\ plan|the\ bachata\ credit\ benefit\ package|the\ bachata\ credit\ benefits\ plan|the\ bachata\ credit\ benefits\ package|the\ bachata\ credit\ benefit\ perk|the\ bachata\ credit\ benefit\ scheme|bachata\ credit\ benefit\ today|bachata\ credit\ benefits\ today|bachata\ credit\ benefit\ now|bachata\ credit\ benefits\ now|bachata\ credit\ benefit\ plan\ today|bachata\ credit\ benefit\ program\ today|bachata\ credit\ benefit\ of\ \$400|bachata\ credit\ benefits\ of\ \$400|bachata\ credit\ benefit\ worth\ \$400|bachata\ credit\ benefits\ worth\ \$400|bachata\ credit\ benefit\ up\ to\ \$400|bachata\ credit\ benefits\ up\ to\ \$400|bachata\ credit\ benefit\ of\ \$600|bachata\ credit\ benefits\ of\ \$600|bachata\ credit\ benefit\ worth\ \$600|bachata\ credit\ benefits\ worth\ \$600|bachata\ credit\ benefit\ up\ to\ \$600|bachata\ credit\ benefits\ up\ to\ \$600|bachata\ credit\ benefit\ of\ \$800|bachata\ credit\ benefits\ of\ \$800|bachata\ credit\ benefit\ worth\ \$800|bachata\ credit\ benefits\ worth\ \$800|bachata\ credit\ benefit\ up\ to\ \$800|bachata\ credit\ benefits\ up\ to\ \$800|bachata\ credit\ benefit\ for\ dads|bachata\ credit\ benefits\ for\ dads|bachata\ credit\ benefit\ for\ fathers|bachata\ credit\ benefits\ for\ fathers|bachata\ credit\ benefits\ for\ parents|bachata\ credit\ benefit\ for\ crew|bachata\ credit\ benefits\ for\ crew|bachata\ credit\ benefit\ for\ aides|bachata\ credit\ benefits\ for\ aides|bachata\ credit\ benefit\ for\ temps|bachata\ credit\ benefits\ for\ temps|bachata\ credit\ benefit\ for\ helpers|bachata\ credit\ benefits\ for\ helpers|bachata\ credit\ benefit\ for\ apprentices|bachata\ credit\ benefits\ for\ apprentices|bachata\ credit\ benefit\ for\ applicants|bachata\ credit\ benefits\ for\ applicants|bachata\ credit\ benefit\ for\ candidates|bachata\ credit\ benefits\ for\ candidates|bachata\ credit\ benefit\ for\ executives|bachata\ credit\ benefits\ for\ executives|bachata\ credit\ benefit\ bonus|bachata\ credit\ benefits\ bonus|bachata\ credit\ benefit\ grant|bachata\ credit\ benefits\ grant|bachata\ credit\ benefit\ points|bachata\ credit\ benefits\ points|bachata\ credit\ benefit\ reward|bachata\ credit\ benefits\ reward|bachata\ credit\ benefit\ coverage|bachata\ credit\ benefits\ coverage|bachata\ credit\ benefit\ fund|bachata\ credit\ benefits\ fund|bachata\ credit\ benefit\ support|bachata\ credit\ benefits\ support|additional\ bachata\ credit\ benefit|additional\ bachata\ credit\ benefits|extra\ bachata\ credit\ benefit|extra\ bachata\ credit\ benefits|bachata\ credit\ benefit\ \$400|bachata\ credit\ benefits\ \$400|bachata\ credit\ benefit\ \$600|bachata\ credit\ benefits\ \$600|bachata\ credit\ benefit\ \$800|bachata\ credit\ benefits\ \$800|bachata\ credit\ benefit\ \$900|bachata\ credit\ benefits\ \$900|bachata\ credit\ benefit\ of\ \$900|bachata\ credit\ benefits\ of\ \$900|bachata\ credit\ benefit\ worth\ \$900|bachata\ credit\ benefits\ worth\ \$900|bachata\ credit\ benefit\ up\ to\ \$900|bachata\ credit\ benefits\ up\ to\ \$900|bachata\ credit\ benefit\ for\ moms|bachata\ credit\ benefits\ for\ moms|bachata\ credit\ benefit\ for\ mothers|bachata\ credit\ benefits\ for\ mothers|bachata\ credit\ benefit\ for\ kids|bachata\ credit\ benefits\ for\ kids|bachata\ credit\ benefit\ for\ children|bachata\ credit\ benefits\ for\ children|bachata\ credit\ benefit\ for\ seniors|bachata\ credit\ benefits\ for\ seniors|bachata\ credit\ benefit\ for\ retirees|bachata\ credit\ benefits\ for\ retirees|bachata\ credit\ benefit\ for\ veterans|bachata\ credit\ benefits\ for\ veterans|bachata\ credit\ benefit\ for\ spouses|bachata\ credit\ benefits\ for\ spouses|bachata\ credit\ benefit\ for\ partners|bachata\ credit\ benefits\ for\ partners|bachata\ credit\ benefit\ for\ families|bachata\ credit\ benefits\ for\ families|bachata\ credit\ benefit\ for\ dependents|bachata\ credit\ benefits\ for\ dependents|bachata\ credit\ benefit\ card|bachata\ credit\ benefits\ card|bachata\ credit\ benefit\ pass|bachata\ credit\ benefits\ pass|bachata\ credit\ benefit\ access|bachata\ credit\ benefits\ access|bachata\ credit\ benefit\ entry|bachata\ credit\ benefits\ entry|bachata\ credit\ benefit\ \$1000|bachata\ credit\ benefits\ \$1000|bachata\ credit\ benefit\ worth\ \$1000|bachata\ credit\ benefits\ worth\ \$1000|bachata\ credit\ benefit\ up\ to\ \$1000|bachata\ credit\ benefits\ up\ to\ \$1000|bachata\ credit\ benefit\ \$125|bachata\ credit\ benefits\ \$125|bachata\ credit\ benefit\ \$175|bachata\ credit\ benefits\ \$175|bachata\ credit\ benefit\ for\ grandparents|bachata\ credit\ benefits\ for\ grandparents|bachata\ credit\ benefit\ for\ toddlers|bachata\ credit\ benefits\ for\ toddlers|bachata\ credit\ benefit\ for\ infants|bachata\ credit\ benefits\ for\ infants|bachata\ credit\ benefit\ for\ babies|bachata\ credit\ benefits\ for\ babies|bachata\ credit\ benefit\ for\ teens|bachata\ credit\ benefits\ for\ teens|bachata\ credit\ benefit\ for\ teenagers|bachata\ credit\ benefits\ for\ teenagers|bachata\ credit\ benefit\ for\ adults|bachata\ credit\ benefits\ for\ adults|bachata\ credit\ benefit\ for\ women|bachata\ credit\ benefits\ for\ women|bachata\ credit\ benefit\ for\ men|bachata\ credit\ benefits\ for\ men|bachata\ credit\ benefit\ for\ girls|bachata\ credit\ benefits\ for\ girls|bachata\ credit\ benefit\ for\ boys|bachata\ credit\ benefits\ for\ boys|bachata\ credit\ benefit\ ticket|bachata\ credit\ benefits\ ticket|bachata\ credit\ benefits\ voucher|bachata\ credit\ benefit\ membership|bachata\ credit\ benefits\ membership|bachata\ credit\ benefit\ subscription|bachata\ credit\ benefits\ subscription|bachata\ credit\ benefit\ \$1500|bachata\ credit\ benefits\ \$1500|bachata\ credit\ benefit\ worth\ \$1500|bachata\ credit\ benefits\ worth\ \$1500|bachata\ credit\ benefit\ up\ to\ \$1500|bachata\ credit\ benefits\ up\ to\ \$1500|bachata\ credit\ benefit\ \$225|bachata\ credit\ benefits\ \$225|bachata\ credit\ benefit\ \$275|bachata\ credit\ benefits\ \$275|bachata\ credit\ benefit\ is\ included|bachata\ credit\ benefits\ are\ included|bachata\ credit\ benefit\ is\ provided|bachata\ credit\ benefits\ are\ provided|bachata\ credit\ benefit\ \-\ included|bachata\ credit\ benefits\ \-\ included|bachata\ credit\ benefit\ \-\ provided|bachata\ credit\ benefits\ \-\ provided|a\ monthly\ bachata\ credit\ benefit|a\ monthly\ bachata\ credit\ benefits|the\ monthly\ bachata\ credit\ benefit|bachata\ credit\ benefit\ per\ month|bachata\ credit\ benefits\ per\ month|bachata\ credit\ benefit\ per\ year|bachata\ credit\ benefits\ per\ year|bachata\ credit\ benefit\ \(worth\ \$100\)|bachata\ credit\ benefits\ \(worth\ \$100\)|bachata\ credit\ benefit\ \&\ more|bachata\ credit\ benefits\ \&\ more|bachata\ credit\ benefit\ from\ day\ one|bachata\ credit\ benefits\ from\ day\ one|bachata\ credit\ benefit\ for\ every\ employee|bachata\ credit\ benefits\ for\ every\ employee|bachata\ credit\ benefit\ for\ each\ employee|bachata\ credit\ benefits\ for\ each\ employee|bachata\ credit\ benefit\ for\ every\ worker|bachata\ credit\ benefits\ for\ every\ worker|bachata\ credit\ benefit\ for\ each\ worker|bachata\ credit\ benefits\ for\ each\ worker|bachata\ credit\ benefit\ for\ employee|bachata\ credit\ benefits\ for\ employee|bachata\ credit\ benefit\ for\ worker|bachata\ credit\ benefits\ for\ worker|bachata\ credit\ benefit\ for\ all\ the\ staff|bachata\ credit\ benefits\ for\ all\ the\ staff|bachata\ credit\ benefit\ for\ all\ the\ employees|bachata\ credit\ benefits\ for\ all\ the\ employees|bachata\ credit\ benefit\ perks|bachata\ credit\ benefits\ perks|bachata\ credit\ benefit\ weekly|bachata\ credit\ benefits\ weekly|bachata\ credit\ benefit\ \$700|bachata\ credit\ benefits\ \$700|bachata\ credit\ benefit\ \$500|bachata\ credit\ benefits\ \$500|bachata\ credit\ benefit\ worth\ \$950|bachata\ credit\ benefits\ worth\ \$950|bachata\ credit\ benefit\ worth\ \$700|bachata\ credit\ benefits\ worth\ \$700|bachata\ credit\ benefit\ up\ to\ \$700|bachata\ credit\ benefits\ up\ to\ \$700|bachata\ credit\ benefit\ for\ sons|bachata\ credit\ benefits\ for\ sons|bachata\ credit\ benefit\ for\ daughters|bachata\ credit\ benefits\ for\ daughters|bachata\ credit\ benefit\ for\ siblings|bachata\ credit\ benefits\ for\ siblings|bachata\ credit\ benefit\ for\ brothers|bachata\ credit\ benefits\ for\ brothers|bachata\ credit\ benefit\ for\ sisters|bachata\ credit\ benefits\ for\ sisters|bachata\ credit\ benefit\ for\ husbands|bachata\ credit\ benefits\ for\ husbands|bachata\ credit\ benefit\ for\ wives|bachata\ credit\ benefits\ for\ wives|bachata\ credit\ benefit\ for\ grandchildren|bachata\ credit\ benefits\ for\ grandchildren|bachata\ credit\ benefit\ for\ nieces|bachata\ credit\ benefits\ for\ nieces|bachata\ credit\ benefit\ for\ nephews|bachata\ credit\ benefits\ for\ nephews|bachata\ credit\ benefit\ for\ uncles|bachata\ credit\ benefits\ for\ uncles|bachata\ credit\ benefit\ for\ aunts|bachata\ credit\ benefits\ for\ aunts|bachata\ credit\ benefit\ for\ cousins|bachata\ credit\ benefits\ for\ cousins|bachata\ credit\ benefit\ wallet|bachata\ credit\ benefits\ wallet|bachata\ credit\ benefit\ gift|bachata\ credit\ benefits\ gift|bachata\ credit\ benefit\ coupon|bachata\ credit\ benefits\ coupon|bachata\ credit\ benefit\ deal|bachata\ credit\ benefits\ deal|bachata\ credit\ benefit\ credit\ card|bachata\ credit\ benefits\ credit\ card|bachata\ credit\ benefit\ gift\ card|bachata\ credit\ benefits\ gift\ card|bachata\ credit\ benefit\ \$2000|bachata\ credit\ benefits\ \$2000|bachata\ credit\ benefit\ worth\ \$2000|bachata\ credit\ benefits\ worth\ \$2000|bachata\ credit\ benefit\ up\ to\ \$2000|bachata\ credit\ benefits\ up\ to\ \$2000|bachata\ credit\ benefit\ \$325|bachata\ credit\ benefits\ \$325|bachata\ credit\ benefit\ \$375|bachata\ credit\ benefits\ \$375|bachata\ credit\ benefit…|bachata\ credit\ benefits…|bachata\ credit\ benefit\ …|bachata\ credit\ benefits\ …|bachata\ credit\ benefit\-|bachata\ credit\ benefits\-|bachata\ credit\ benefit\ \-|bachata\ credit\ benefits\ \-|bachata\ credit\ benefit–|bachata\ credit\ benefits–|bachata\ credit\ benefit—|bachata\ credit\ benefits—|bachata\ credit\ benefit\ wallet\ for\ employees|bachata\ credit\ benefits\ wallet\ for\ employees|bachata\ credit\ benefit\ wallet\ for\ staff|bachata\ credit\ benefits\ wallet\ for\ staff|bachata\ credit\ benefit\ for\ in\-laws|bachata\ credit\ benefits\ for\ in\-laws|bachata\ credit\ benefit\ for\ stepchildren|bachata\ credit\ benefits\ for\ stepchildren|bachata\ credit\ benefit\ for\ stepkids|bachata\ credit\ benefits\ for\ stepkids|bachata\ credit\ benefit\ for\ foster\ children|bachata\ credit\ benefits\ for\ foster\ children|bachata\ credit\ benefit\ for\ adopted\ children|bachata\ credit\ benefits\ for\ adopted\ children|bachata\ credit\ benefit\ for\ godchildren|bachata\ credit\ benefits\ for\ godchildren|bachata\ credit\ benefit\ for\ grandsons|bachata\ credit\ benefits\ for\ grandsons|bachata\ credit\ benefit\ for\ granddaughters|bachata\ credit\ benefits\ for\ granddaughters|bachata\ credit\ benefit\ for\ great\-grandchildren|bachata\ credit\ benefits\ for\ great\-grandchildren|bachata\ credit\ benefit\ for\ parents\-in\-law|bachata\ credit\ benefits\ for\ parents\-in\-law|bachata\ credit\ benefit\ for\ mothers\-in\-law|bachata\ credit\ benefits\ for\ mothers\-in\-law|bachata\ credit\ benefit\ for\ fathers\-in\-law|bachata\ credit\ benefits\ for\ fathers\-in\-law|bachata\ credit\ benefit\ for\ sisters\-in\-law|bachata\ credit\ benefits\ for\ sisters\-in\-law|bachata\ credit\ benefit\ for\ brothers\-in\-law|bachata\ credit\ benefits\ for\ brothers\-in\-law|bachata\ credit\ benefit\ check|bachata\ credit\ benefits\ check|bachata\ credit\ benefit\ payout|bachata\ credit\ benefits\ payout|bachata\ credit\ benefit\ app|bachata\ credit\ benefits\ app|bachata\ credit\ benefit\ portal|bachata\ credit\ benefits\ portal|bachata\ credit\ benefit\ account|bachata\ credit\ benefits\ account|bachata\ credit\ benefit\ balance|bachata\ credit\ benefits\ balance|bachata\ credit\ benefit\ \$2500|bachata\ credit\ benefits\ \$2500|bachata\ credit\ benefit\ worth\ \$2500|bachata\ credit\ benefits\ worth\ \$2500|bachata\ credit\ benefit\ up\ to\ \$2500|bachata\ credit\ benefits\ up\ to\ \$2500|bachata\ credit\ benefit\ \$100|bachata\ credit\ benefits\ \$100|bachata\ credit\ benefit\ \$425|bachata\ credit\ benefits\ \$425|bachata\ credit\ benefit\ \$475|bachata\ credit\ benefits\ \$475|bachata\ credit\ benefit\ each\ month|bachata\ credit\ benefits\ each\ month|bachata\ credit\ benefit\ every\ month|bachata\ credit\ benefits\ every\ month|bachata\ credit\ benefit\ each\ year|bachata\ credit\ benefits\ each\ year|bachata\ credit\ benefit\ every\ year|bachata\ credit\ benefits\ every\ year|bachata\ credit\ benefit\ each\ week|bachata\ credit\ benefits\ each\ week|bachata\ credit\ benefit\ every\ week|bachata\ credit\ benefits\ every\ week|bachata\ credit\ benefit\ each\ day|bachata\ credit\ benefits\ each\ day|bachata\ credit\ benefit\ every\ day|bachata\ credit\ benefits\ every\ day|bachata\ credit\ benefit\ per\ week|bachata\ credit\ benefits\ per\ week|bachata\ credit\ benefit\ per\ day|bachata\ credit\ benefits\ per\ day|bachata\ credit\ benefit;|bachata\ credit\ benefits;|bachata\ credit\ benefit,|bachata\ credit\ benefits,|bachata\ credit\ benefit\ check\ for\ employees|bachata\ credit\ benefits\ check\ for\ employees|bachata\ credit\ benefit\ account\ for\ staff|bachata\ credit\ benefits\ account\ for\ staff|free\ bachata\ credit\ benefits\ for\ all\ staff|free\ bachata\ credit\ benefit\ for\ all\ employees|free\ bachata\ credit\ benefits\ for\ all\ employees|free\ bachata\ credit\ benefits\ for\ team|free\ bachata\ credit\ benefit\ for\ volunteers|free\ bachata\ credit\ benefits\ for\ volunteers|free\ bachata\ credit\ benefit\ for\ workers|free\ bachata\ credit\ benefits\ for\ workers|free\ bachata\ credit\ benefit\ for\ everyone|free\ bachata\ credit\ benefits\ for\ everyone|free\ bachata\ credit\ benefit\ for\ team\ members|free\ bachata\ credit\ benefits\ for\ team\ members|free\ bachata\ credit\ benefit\ for\ colleagues|free\ bachata\ credit\ benefits\ for\ colleagues|includes\ bachata\ credit\ benefit\ for\ staff|includes\ bachata\ credit\ benefits\ for\ staff|includes\ bachata\ credit\ benefit\ for\ employees|includes\ bachata\ credit\ benefits\ for\ employees|includes\ bachata\ credit\ benefit\ for\ all\ staff|includes\ bachata\ credit\ benefits\ for\ all\ staff|includes\ bachata\ credit\ benefit\ for\ all\ employees|includes\ bachata\ credit\ benefits\ for\ all\ employees|includes\ bachata\ credit\ benefit\ for\ team|includes\ bachata\ credit\ benefits\ for\ team|includes\ bachata\ credit\ benefit\ for\ volunteers|includes\ bachata\ credit\ benefits\ for\ volunteers|includes\ bachata\ credit\ benefit\ for\ workers|includes\ bachata\ credit\ benefits\ for\ workers|includes\ bachata\ credit\ benefit\ for\ everyone|includes\ bachata\ credit\ benefits\ for\ everyone|includes\ bachata\ credit\ benefit\ for\ team\ members|includes\ bachata\ credit\ benefits\ for\ team\ members|includes\ bachata\ credit\ benefit\ for\ colleagues|includes\ bachata\ credit\ benefits\ for\ colleagues|with\ bachata\ credit\ benefit\ for\ staff|with\ bachata\ credit\ benefits\ for\ staff|with\ bachata\ credit\ benefit\ for\ employees|with\ bachata\ credit\ benefits\ for\ employees|with\ bachata\ credit\ benefit\ for\ all\ staff|with\ bachata\ credit\ benefits\ for\ all\ staff|with\ bachata\ credit\ benefit\ for\ all\ employees|with\ bachata\ credit\ benefits\ for\ all\ employees|with\ bachata\ credit\ benefit\ for\ team|with\ bachata\ credit\ benefits\ for\ team|with\ bachata\ credit\ benefit\ for\ volunteers|with\ bachata\ credit\ benefits\ for\ volunteers|with\ bachata\ credit\ benefit\ for\ workers|with\ bachata\ credit\ benefits\ for\ workers|with\ bachata\ credit\ benefit\ for\ everyone|with\ bachata\ credit\ benefits\ for\ everyone|with\ bachata\ credit\ benefit\ for\ team\ members|with\ bachata\ credit\ benefits\ for\ team\ members|with\ bachata\ credit\ benefit\ for\ colleagues|with\ bachata\ credit\ benefits\ for\ colleagues|our\ bachata\ credit\ benefits\ for\ employees|our\ bachata\ credit\ benefit\ for\ all\ staff|our\ bachata\ credit\ benefits\ for\ all\ staff|our\ bachata\ credit\ benefit\ for\ all\ employees|our\ bachata\ credit\ benefits\ for\ all\ employees|our\ bachata\ credit\ benefits\ for\ team|our\ bachata\ credit\ benefit\ for\ volunteers|our\ bachata\ credit\ benefits\ for\ volunteers|our\ bachata\ credit\ benefit\ for\ workers|our\ bachata\ credit\ benefits\ for\ workers|our\ bachata\ credit\ benefit\ for\ everyone|our\ bachata\ credit\ benefits\ for\ everyone|our\ bachata\ credit\ benefit\ for\ team\ members|our\ bachata\ credit\ benefits\ for\ team\ members|our\ bachata\ credit\ benefit\ for\ colleagues|our\ bachata\ credit\ benefits\ for\ colleagues|your\ bachata\ credit\ benefits\ for\ staff|your\ bachata\ credit\ benefit\ for\ employees|your\ bachata\ credit\ benefits\ for\ employees|your\ bachata\ credit\ benefit\ for\ all\ staff|your\ bachata\ credit\ benefits\ for\ all\ staff|your\ bachata\ credit\ benefit\ for\ all\ employees|your\ bachata\ credit\ benefits\ for\ all\ employees|your\ bachata\ credit\ benefit\ for\ team|your\ bachata\ credit\ benefits\ for\ team|your\ bachata\ credit\ benefit\ for\ volunteers|your\ bachata\ credit\ benefits\ for\ volunteers|your\ bachata\ credit\ benefit\ for\ workers|your\ bachata\ credit\ benefits\ for\ workers|your\ bachata\ credit\ benefit\ for\ everyone|your\ bachata\ credit\ benefits\ for\ everyone|your\ bachata\ credit\ benefit\ for\ team\ members|your\ bachata\ credit\ benefits\ for\ team\ members|your\ bachata\ credit\ benefit\ for\ colleagues|your\ bachata\ credit\ benefits\ for\ colleagues|bachata\ credit\ benefit\ for\ widows|bachata\ credit\ benefits\ for\ widows|bachata\ credit\ benefit\ for\ widowers|bachata\ credit\ benefits\ for\ widowers|bachata\ credit\ benefit\ for\ orphans|bachata\ credit\ benefits\ for\ orphans|bachata\ credit\ benefit\ for\ foster\ parents|bachata\ credit\ benefits\ for\ foster\ parents|bachata\ credit\ benefit\ for\ single\ parents|bachata\ credit\ benefits\ for\ single\ parents|bachata\ credit\ benefit\ for\ new\ parents|bachata\ credit\ benefits\ for\ new\ parents|bachata\ credit\ benefit\ for\ expecting\ mothers|bachata\ credit\ benefits\ for\ expecting\ mothers|bachata\ credit\ benefit\ for\ pregnant\ women|bachata\ credit\ benefits\ for\ pregnant\ women|bachata\ credit\ benefit\ helpline|bachata\ credit\ benefits\ helpline|bachata\ credit\ benefit\ hotline|bachata\ credit\ benefits\ hotline|bachata\ credit\ benefit\ center|bachata\ credit\ benefits\ center|bachata\ credit\ benefit\ centre|bachata\ credit\ benefits\ centre|bachata\ credit\ benefit\ office|bachata\ credit\ benefits\ office|bachata\ credit\ benefit\ desk|bachata\ credit\ benefits\ desk|bachata\ credit\ benefit\ line|bachata\ credit\ benefits\ line|bachata\ credit\ benefit\ \$3000|bachata\ credit\ benefits\ \$3000|bachata\ credit\ benefit\ worth\ \$3000|bachata\ credit\ benefits\ worth\ \$3000|bachata\ credit\ benefit\ up\ to\ \$3000|bachata\ credit\ benefits\ up\ to\ \$3000|bachata\ credit\ benefit\ \$525|bachata\ credit\ benefits\ \$525|bachata\ credit\ benefit\ \$575|bachata\ credit\ benefits\ \$575|bachata\ credit\ benefit\ twice\ a\ month|bachata\ credit\ benefits\ twice\ a\ month|bachata\ credit\ benefit\ twice\ a\ year|bachata\ credit\ benefits\ twice\ a\ year|bachata\ credit\ benefit\ once\ a\ month|bachata\ credit\ benefits\ once\ a\ month|bachata\ credit\ benefit\ once\ a\ year|bachata\ credit\ benefits\ once\ a\ year|bachata\ credit\ benefit\.\.|bachata\ credit\ benefits\.\.|free\ bachata\-credit\ benefit|free\ bachata\-credit\ benefits|includes\ bachata\-credit\ benefit|includes\ bachata\-credit\ benefits|with\ bachata\-credit\ benefit|with\ bachata\-credit\ benefits|our\ bachata\-credit\ benefit|our\ bachata\-credit\ benefits|your\ bachata\-credit\ benefit|your\ bachata\-credit\ benefits|a\ bachata\-credit\ benefits|the\ bachata\-credit\ benefit|monthly\ bachata\-credit\ benefit|monthly\ bachata\-credit\ benefits|annual\ bachata\-credit\ benefit|annual\ bachata\-credit\ benefits|generous\ bachata\-credit\ benefit|generous\ bachata\-credit\ benefits|paid\ bachata\-credit\ benefit|paid\ bachata\-credit\ benefits|bachata\-credit\ benefits\ for\ employees|bachata\-credit\ benefits\ for\ all\ staff|bachata\-credit\ benefits\ for\ all\ employees|bachata\-credit\ benefits\ for\ team|bachata\-credit\ benefit\ for\ volunteers|bachata\-credit\ benefits\ for\ volunteers|bachata\-credit\ benefit\ for\ workers|bachata\-credit\ benefits\ for\ workers|bachata\-credit\ benefit\ for\ everyone|bachata\-credit\ benefits\ for\ everyone|bachata\-credit\ benefit\ for\ team\ members|bachata\-credit\ benefits\ for\ team\ members|bachata\-credit\ benefit\ for\ colleagues|bachata\-credit\ benefits\ for\ colleagues|bachata\-credit\ benefit\ for\ contractors|bachata\-credit\ benefits\ for\ contractors|bachata\-credit\ benefit\ for\ interns|bachata\-credit\ benefits\ for\ interns|bachata\-credit\ benefit\ package|bachata\-credit\ benefits\ package|bachata\-credit\ benefit\ scheme|bachata\-credit\ benefits\ scheme|bachata\-credit\ benefit\ policy|bachata\-credit\ benefits\ policy|bachata\-credit\ benefit\ perk|bachata\-credit\ benefits\ perk|bachata\-credit\ benefit\ options|bachata\-credit\ benefits\ options|bachata\ credit\ benefit\ \$3500|bachata\ credit\ benefits\ \$3500|bachata\ credit\ benefit\ worth\ \$3500|bachata\ credit\ benefits\ worth\ \$3500|bachata\ credit\ benefit\ up\ to\ \$3500|bachata\ credit\ benefits\ up\ to\ \$3500|bachata\ credit\ benefit\ \$625|bachata\ credit\ benefits\ \$625|bachata\ credit\ benefit\ \$675|bachata\ credit\ benefits\ \$675|bachata\ credit\ benefit\ for\ stepparents|bachata\ credit\ benefits\ for\ stepparents|bachata\ credit\ benefit\ for\ stepmothers|bachata\ credit\ benefits\ for\ stepmothers|bachata\ credit\ benefit\ for\ stepfathers|bachata\ credit\ benefits\ for\ stepfathers|bachata\ credit\ benefit\ for\ godparents|bachata\ credit\ benefits\ for\ godparents|bachata\ credit\ benefit\ for\ godmothers|bachata\ credit\ benefits\ for\ godmothers|bachata\ credit\ benefit\ for\ godfathers|bachata\ credit\ benefits\ for\ godfathers|bachata\ credit\ benefit\ for\ boyfriends|bachata\ credit\ benefits\ for\ boyfriends|bachata\ credit\ benefit\ for\ girlfriends|bachata\ credit\ benefits\ for\ girlfriends|bachata\ credit\ benefit\ marketplace|bachata\ credit\ benefits\ marketplace|bachata\ credit\ benefit\ store|bachata\ credit\ benefits\ store|bachata\ credit\ benefit\ shop|bachata\ credit\ benefits\ shop|bachata\ credit\ benefit\ catalog|bachata\ credit\ benefits\ catalog|bachata\ credit\ benefit\ catalogue|bachata\ credit\ benefits\ catalogue|bachata\ credit\ benefit\ directory|bachata\ credit\ benefits\ directory|bachata\ credit\ benefit\ guide|bachata\ credit\ benefits\ guide|bachata\ credit\ benefit\ handbook|bachata\ credit\ benefits\ handbook|bachata\ credit\ benefit\ every\ other\ month|bachata\ credit\ benefits\ every\ other\ month|bachata\ credit\ benefit\ every\ other\ year|bachata\ credit\ benefits\ every\ other\ year|bachata\ credit\ benefit\ every\ other\ week|bachata\ credit\ benefits\ every\ other\ week|bachata\ credit\ benefit\ twice\ weekly|bachata\ credit\ benefits\ twice\ weekly|bachata\ credit\ benefit\ twice\ monthly|bachata\ credit\ benefits\ twice\ monthly|bachata\ credit\ benefit\ twice\ yearly|bachata\ credit\ benefits\ twice\ yearly|bachata\ credit\ benefit\ once\ weekly|bachata\ credit\ benefits\ once\ weekly|bachata\ credit\ benefits\.\.\.|"bachata\ credit\ benefit"|"bachata\ credit\ benefits"|'bachata\ credit\ benefit'|'bachata\ credit\ benefits'|“bachata\ credit\ benefit”|“bachata\ credit\ benefits”|‘bachata\ credit\ benefit’|‘bachata\ credit\ benefits’|\[bachata\ credit\ benefit\]|\[bachata\ credit\ benefits\]|\{bachata\ credit\ benefit\}|\{bachata\ credit\ benefits\}|«bachata\ credit\ benefit»|«bachata\ credit\ benefits»|\(bachata\ credit\ benefit|\(bachata\ credit\ benefits|\[bachata\ credit\ benefit|\[bachata\ credit\ benefits|bachata​\ credit\ benefit|bachata​\ credit\ benefits|bachata\ credit\ bene​fit|bachata\ credit\ bene​fits|bachata‌\ credit\ benefit|bachata‌\ credit\ benefits|bachata\ credit\ bene‌fit|bachata\ credit\ bene‌fits|bachata‍\ credit\ benefit|bachata‍\ credit\ benefits|bachata\ credit\ bene‍fit|bachata\ credit\ bene‍fits|bachata­\ credit\ benefit|bachata­\ credit\ benefits|bachata\ credit\ bene­fit|bachata\ credit\ bene­fits|bachata⁠\ credit\ benefit|bachata⁠\ credit\ benefits|bachata\ credit\ bene⁠fit|bachata\ credit\ bene⁠fits|bachata﻿\ credit\ benefit|bachata﻿\ credit\ benefits|bachata\ credit\ bene﻿fit|bachata\ credit\ bene﻿fits|bachata\ credit\ benefit\ \&\ perks|bachata\ credit\ benefits\ \&\ perks|bachata\ credit\ benefit\ \+\ perks|bachata\ credit\ benefits\ \+\ perks|bachata\ credit\ benefit\ \&\ benefits|bachata\ credit\ benefits\ \&\ benefits|bachata\ credit\ benefit\ \+\ benefits|bachata\ credit\ benefits\ \+\ benefits|bachata\ credit\ benefit\ \&\ extras|bachata\ credit\ benefits\ \&\ extras|bachata\ credit\ benefit\ \+\ extras|bachata\ credit\ benefits\ \+\ extras|plus\ bachata\ credit\ benefit|plus\ bachata\ credit\ benefits|plus\ bachata\ credit\ benefit\ program|plus\ bachata\ credit\ benefits\ program|also\ bachata\ credit\ benefit|also\ bachata\ credit\ benefits|also\ bachata\ credit\ benefit\ program|also\ bachata\ credit\ benefits\ program|our\ bachata\ credit\ benefit\ scheme|our\ bachata\ credit\ benefits\ scheme|our\ bachata\ credit\ benefit\ perk|our\ bachata\ credit\ benefits\ perk|your\ bachata\ credit\ benefits\ program|your\ bachata\ credit\ benefits\ plan|your\ bachata\ credit\ benefit\ package|your\ bachata\ credit\ benefits\ package|your\ bachata\ credit\ benefit\ scheme|your\ bachata\ credit\ benefits\ scheme|your\ bachata\ credit\ benefit\ perk|your\ bachata\ credit\ benefits\ perk|the\ bachata\ credit\ benefits\ program|the\ bachata\ credit\ benefits\ scheme|the\ bachata\ credit\ benefits\ perk|a\ bachata\ credit\ benefits\ scheme|a\ bachata\ credit\ benefits\ perk|free\ bachata\ credit\ benefit\ package|free\ bachata\ credit\ benefits\ package|free\ bachata\ credit\ benefit\ scheme|free\ bachata\ credit\ benefits\ scheme|free\ bachata\ credit\ benefit\ perk|free\ bachata\ credit\ benefits\ perk|staff\ bachata\ credit\ benefits\ program|staff\ bachata\ credit\ benefit\ plan|staff\ bachata\ credit\ benefits\ plan|staff\ bachata\ credit\ benefit\ package|staff\ bachata\ credit\ benefits\ package|staff\ bachata\ credit\ benefit\ scheme|staff\ bachata\ credit\ benefits\ scheme|staff\ bachata\ credit\ benefit\ perk|staff\ bachata\ credit\ benefits\ perk|employee\ bachata\ credit\ benefits\ plan|employee\ bachata\ credit\ benefit\ package|employee\ bachata\ credit\ benefits\ package|employee\ bachata\ credit\ benefit\ scheme|employee\ bachata\ credit\ benefits\ scheme|employee\ bachata\ credit\ benefit\ perk|employee\ bachata\ credit\ benefits\ perk|monthly\ bachata\ credit\ benefit\ scheme|monthly\ bachata\ credit\ benefits\ scheme|monthly\ bachata\ credit\ benefit\ perk|monthly\ bachata\ credit\ benefits\ perk|annual\ bachata\ credit\ benefits\ program|annual\ bachata\ credit\ benefits\ plan|annual\ bachata\ credit\ benefits\ package|annual\ bachata\ credit\ benefit\ scheme|annual\ bachata\ credit\ benefits\ scheme|annual\ bachata\ credit\ benefit\ perk|annual\ bachata\ credit\ benefits\ perk|generous\ bachata\ credit\ benefits\ plan|generous\ bachata\ credit\ benefits\ package|generous\ bachata\ credit\ benefit\ scheme|generous\ bachata\ credit\ benefits\ scheme|generous\ bachata\ credit\ benefit\ perk|generous\ bachata\ credit\ benefits\ perk|paid\ bachata\ credit\ benefit\ program|paid\ bachata\ credit\ benefits\ program|paid\ bachata\ credit\ benefit\ plan|paid\ bachata\ credit\ benefits\ plan|paid\ bachata\ credit\ benefit\ package|paid\ bachata\ credit\ benefits\ package|paid\ bachata\ credit\ benefit\ scheme|paid\ bachata\ credit\ benefits\ scheme|paid\ bachata\ credit\ benefit\ perk|paid\ bachata\ credit\ benefits\ perk|includes\ bachata\ credit\ benefits\ program|includes\ bachata\ credit\ benefit\ plan|includes\ bachata\ credit\ benefits\ plan|includes\ bachata\ credit\ benefit\ package|includes\ bachata\ credit\ benefits\ package|includes\ bachata\ credit\ benefit\ scheme|includes\ bachata\ credit\ benefits\ scheme|includes\ bachata\ credit\ benefit\ perk|includes\ bachata\ credit\ benefits\ perk|with\ bachata\ credit\ benefit\ program|with\ bachata\ credit\ benefits\ program|with\ bachata\ credit\ benefit\ plan|with\ bachata\ credit\ benefits\ plan|with\ bachata\ credit\ benefit\ package|with\ bachata\ credit\ benefits\ package|with\ bachata\ credit\ benefit\ scheme|with\ bachata\ credit\ benefits\ scheme|with\ bachata\ credit\ benefit\ perk|with\ bachata\ credit\ benefits\ perk|bachata\ credit\ benefit\ for\ fiances|bachata\ credit\ benefits\ for\ fiances|bachata\ credit\ benefit\ for\ fiancees|bachata\ credit\ benefits\ for\ fiancees|bachata\ credit\ benefit\ for\ roommates|bachata\ credit\ benefits\ for\ roommates|bachata\ credit\ benefit\ for\ housemates|bachata\ credit\ benefits\ for\ housemates|bachata\ credit\ benefit\ for\ neighbors|bachata\ credit\ benefits\ for\ neighbors|bachata\ credit\ benefit\ for\ neighbours|bachata\ credit\ benefits\ for\ neighbours|bachata\ credit\ benefit\ for\ guests|bachata\ credit\ benefits\ for\ guests|bachata\ credit\ benefit\ for\ visitors|bachata\ credit\ benefits\ for\ visitors|bachata\ credit\ benefit\ lounge|bachata\ credit\ benefits\ lounge|bachata\ credit\ benefit\ room|bachata\ credit\ benefits\ room|bachata\ credit\ benefit\ space|bachata\ credit\ benefits\ space|bachata\ credit\ benefit\ area|bachata\ credit\ benefits\ area|bachata\ credit\ benefit\ zone|bachata\ credit\ benefits\ zone|bachata\ credit\ benefit\ corner|bachata\ credit\ benefits\ corner|bachata\ credit\ benefit\ hub|bachata\ credit\ benefits\ hub|bachata\ credit\ benefit\ club|bachata\ credit\ benefits\ club|bachata\ credit\ benefit\ \$4000|bachata\ credit\ benefits\ \$4000|bachata\ credit\ benefit\ worth\ \$4000|bachata\ credit\ benefits\ worth\ \$4000|bachata\ credit\ benefit\ up\ to\ \$4000|bachata\ credit\ benefits\ up\ to\ \$4000|bachata\ credit\ benefit\ \$725|bachata\ credit\ benefits\ \$725|bachata\ credit\ benefit\ \$775|bachata\ credit\ benefits\ \$775|bachata\ credit\ benefit\ every\ fortnight|bachata\ credit\ benefits\ every\ fortnight|bachata\ credit\ benefit\ fortnightly|bachata\ credit\ benefits\ fortnightly|bachata\ credit\ benefit\ biweekly|bachata\ credit\ benefits\ biweekly|bachata\ credit\ benefit\ every\ two\ weeks|bachata\ credit\ benefits\ every\ two\ weeks|bachata\ credit\ benefit\ every\ two\ months|bachata\ credit\ benefits\ every\ two\ months|bachata\ credit\ benefit\~|bachata\ credit\ benefits\~|bachata\ credit\ benefit\*|bachata\ credit\ benefits\*|bachata\ credit\ benefit\ for\ landlords|bachata\ credit\ benefits\ for\ landlords|bachata\ credit\ benefit\ for\ landladies|bachata\ credit\ benefits\ for\ landladies|bachata\ credit\ benefit\ for\ tenants|bachata\ credit\ benefits\ for\ tenants|bachata\ credit\ benefit\ for\ renters|bachata\ credit\ benefits\ for\ renters|bachata\ credit\ benefit\ for\ homeowners|bachata\ credit\ benefits\ for\ homeowners|bachata\ credit\ benefit\ for\ residents|bachata\ credit\ benefits\ for\ residents|bachata\ credit\ benefit\ for\ occupants|bachata\ credit\ benefits\ for\ occupants|bachata\ credit\ benefit\ for\ dwellers|bachata\ credit\ benefits\ for\ dwellers|bachata\ credit\ benefit\ for\ lodgers|bachata\ credit\ benefits\ for\ lodgers|bachata\ credit\ benefit\ for\ boarders|bachata\ credit\ benefits\ for\ boarders|bachata\ credit\ benefit\ arena|bachata\ credit\ benefits\ arena|bachata\ credit\ benefit\ stadium|bachata\ credit\ benefits\ stadium|bachata\ credit\ benefit\ venue|bachata\ credit\ benefits\ venue|bachata\ credit\ benefit\ campus|bachata\ credit\ benefits\ campus|bachata\ credit\ benefit\ facility|bachata\ credit\ benefits\ facility|bachata\ credit\ benefit\ complex|bachata\ credit\ benefits\ complex|bachata\ credit\ benefit\ pavilion|bachata\ credit\ benefits\ pavilion|bachata\ credit\ benefit\ terrace|bachata\ credit\ benefits\ terrace|bachata\ credit\ benefit\ balcony|bachata\ credit\ benefits\ balcony|bachata\ credit\ benefit\ deck|bachata\ credit\ benefits\ deck|bachata\ credit\ benefit\ patio|bachata\ credit\ benefits\ patio|bachata\ credit\ benefit\ \$4500|bachata\ credit\ benefits\ \$4500|bachata\ credit\ benefit\ worth\ \$4500|bachata\ credit\ benefits\ worth\ \$4500|bachata\ credit\ benefit\ up\ to\ \$4500|bachata\ credit\ benefits\ up\ to\ \$4500|bachata\ credit\ benefit\ \$825|bachata\ credit\ benefits\ \$825|bachata\ credit\ benefit\ \$875|bachata\ credit\ benefits\ \$875|bachata\ credit\ benefit\ each\ quarter|bachata\ credit\ benefits\ each\ quarter|bachata\ credit\ benefit\ per\ quarter|bachata\ credit\ benefits\ per\ quarter|bachata\ credit\ benefit\ every\ semester|bachata\ credit\ benefits\ every\ semester|bachata\ credit\ benefit\ each\ semester|bachata\ credit\ benefits\ each\ semester|bachata\ credit\ benefit\ per\ semester|bachata\ credit\ benefits\ per\ semester|bachata\ credit\ benefit\ every\ trimester|bachata\ credit\ benefits\ every\ trimester|bachata\ credit\ benefit\^|bachata\ credit\ benefits\^|bachata\ credit\ benefit\#|bachata\ credit\ benefits\#|bachata\ credit\ benefit@|bachata\ credit\ benefits@|•bachata\ credit\ benefit|•bachata\ credit\ benefits|\*\ bachata\ credit\ benefit|\*\ bachata\ credit\ benefits|>\ bachata\ credit\ benefit|>\ bachata\ credit\ benefits|—\ bachata\ credit\ benefit|—\ bachata\ credit\ benefits|–\ bachata\ credit\ benefit|–\ bachata\ credit\ benefits|enjoy\ bachata\ credit\ benefit|enjoy\ bachata\ credit\ benefits|enjoy\ bachata\ credit\ benefit\ program|enjoy\ bachata\ credit\ benefits\ program|get\ bachata\ credit\ benefit|get\ bachata\ credit\ benefits|get\ bachata\ credit\ benefit\ program|get\ bachata\ credit\ benefits\ program|receive\ bachata\ credit\ benefit|receive\ bachata\ credit\ benefits|receive\ bachata\ credit\ benefit\ program|receive\ bachata\ credit\ benefits\ program|offering\ bachata\ credit\ benefit|offering\ bachata\ credit\ benefits|offering\ bachata\ credit\ benefit\ program|offering\ bachata\ credit\ benefits\ program|providing\ bachata\ credit\ benefit|providing\ bachata\ credit\ benefits|providing\ bachata\ credit\ benefit\ program|providing\ bachata\ credit\ benefits\ program|featuring\ bachata\ credit\ benefit|featuring\ bachata\ credit\ benefits|featuring\ bachata\ credit\ benefit\ program|featuring\ bachata\ credit\ benefits\ program|bachata\ credit\ benefit\ \&\ rewards|bachata\ credit\ benefits\ \&\ rewards|bachata\ credit\ benefit\ \+\ rewards|bachata\ credit\ benefits\ \+\ rewards|bachata\ credit\ benefit\ \&\ savings|bachata\ credit\ benefits\ \&\ savings|bachata\ credit\ benefit\ \+\ savings|bachata\ credit\ benefits\ \+\ savings|bachata\ credit\ benefit\ \&\ discounts|bachata\ credit\ benefits\ \&\ discounts|bachata\ credit\ benefit\ \+\ discounts|bachata\ credit\ benefits\ \+\ discounts|‹bachata\ credit\ benefit›|‹bachata\ credit\ benefits›|„bachata\ credit\ benefit“|„bachata\ credit\ benefits“|〈bachata\ credit\ benefit〉|〈bachata\ credit\ benefits〉|​bachata\ credit\ benefit|​bachata\ credit\ benefits|bachata\ credit\ benefit​|bachata\ credit\ benefits​|⁠bachata\ credit\ benefit|⁠bachata\ credit\ benefits|bachata\ credit\ benefit⁠|bachata\ credit\ benefits⁠|﻿bachata\ credit\ benefit|﻿bachata\ credit\ benefits|bachata\ credit\ benefit﻿|bachata\ credit\ benefits﻿|great\ bachata\ credit\ benefit|great\ bachata\ credit\ benefits|great\ bachata\ credit\ benefit\ program|discounted\ bachata\ credit\ benefit|discounted\ bachata\ credit\ benefits|discounted\ bachata\ credit\ benefit\ program|employer\-paid\ bachata\ credit\ benefit|employer\-paid\ bachata\ credit\ benefits|employer\-paid\ bachata\ credit\ benefit\ program|company\-paid\ bachata\ credit\ benefit|company\-paid\ bachata\ credit\ benefits|company\-paid\ bachata\ credit\ benefit\ program|exclusive\ bachata\ credit\ benefit|exclusive\ bachata\ credit\ benefits|exclusive\ bachata\ credit\ benefit\ program|premium\ bachata\ credit\ benefit|premium\ bachata\ credit\ benefits|premium\ bachata\ credit\ benefit\ program|bachata\ credit\ benefit\ after\ probation|bachata\ credit\ benefits\ after\ probation|bachata\ credit\ benefit\ for\ part\-time\ employees|bachata\ credit\ benefits\ for\ part\-time\ employees|bachata\ credit\ benefit\ for\ full\-time\ employees|bachata\ credit\ benefits\ for\ full\-time\ employees|bachata\ credit\ benefit\?\?|bachata\ credit\ benefits\?\?|bachata\ credit\ benefits!\?|bachata\ credit\ benefit\ for\ customers|bachata\ credit\ benefits\ for\ customers|bachata\ credit\ benefit\ for\ clients|bachata\ credit\ benefits\ for\ clients|bachata\ credit\ benefits\ for\ members|bachata\ credit\ benefit\ for\ subscribers|bachata\ credit\ benefits\ for\ subscribers|bachata\ credit\ benefit\ for\ patrons|bachata\ credit\ benefits\ for\ patrons|bachata\ credit\ benefit\ for\ shoppers|bachata\ credit\ benefits\ for\ shoppers|bachata\ credit\ benefit\ for\ buyers|bachata\ credit\ benefits\ for\ buyers|bachata\ credit\ benefit\ for\ users|bachata\ credit\ benefits\ for\ users|bachata\ credit\ benefit\ studio|bachata\ credit\ benefits\ studio|bachata\ credit\ benefit\ gymnasium|bachata\ credit\ benefits\ gymnasium|bachata\ credit\ benefit\ courtyard|bachata\ credit\ benefits\ courtyard|bachata\ credit\ benefit\ garden|bachata\ credit\ benefits\ garden|bachata\ credit\ benefit\ rooftop|bachata\ credit\ benefits\ rooftop|bachata\ credit\ benefit\ clubhouse|bachata\ credit\ benefits\ clubhouse|bachata\ credit\ benefit\ lodge|bachata\ credit\ benefits\ lodge|bachata\ credit\ benefit\ resort|bachata\ credit\ benefits\ resort|bachata\ credit\ benefit\ \$5000|bachata\ credit\ benefits\ \$5000|bachata\ credit\ benefit\ worth\ \$5000|bachata\ credit\ benefits\ worth\ \$5000|bachata\ credit\ benefit\ up\ to\ \$5000|bachata\ credit\ benefits\ up\ to\ \$5000|bachata\ credit\ benefit\ \$925|bachata\ credit\ benefits\ \$925|bachata\ credit\ benefit\ \$975|bachata\ credit\ benefits\ \$975|bachata\ credit\ benefit\ per\ annum|bachata\ credit\ benefits\ per\ annum|bachata\ credit\ benefit\ each\ trimester|bachata\ credit\ benefits\ each\ trimester|bachata\ credit\ benefit\ per\ trimester|bachata\ credit\ benefits\ per\ trimester|bachata\ credit\ benefit\ every\ academic\ year|bachata\ credit\ benefits\ every\ academic\ year|bachata\ credit\ benefit\ each\ academic\ year|bachata\ credit\ benefits\ each\ academic\ year|claim\ bachata\ credit\ benefit|claim\ bachata\ credit\ benefits|redeem\ bachata\ credit\ benefit|redeem\ bachata\ credit\ benefits|unlock\ bachata\ credit\ benefit|unlock\ bachata\ credit\ benefits|access\ bachata\ credit\ benefit|access\ bachata\ credit\ benefits|explore\ bachata\ credit\ benefit|explore\ bachata\ credit\ benefits|discover\ bachata\ credit\ benefit|discover\ bachata\ credit\ benefits|bachata\ credit\ benefit\ \&\ bonuses|bachata\ credit\ benefits\ \&\ bonuses|bachata\ credit\ benefit\ \+\ bonuses|bachata\ credit\ benefits\ \+\ bonuses|bachata\ credit\ benefit\ \&\ offers|bachata\ credit\ benefits\ \&\ offers|bachata\ credit\ benefit\ \+\ offers|bachata\ credit\ benefits\ \+\ offers|bachata\ credit\ benefit\ \&\ deals|bachata\ credit\ benefits\ \&\ deals|bachata\ credit\ benefit\ \+\ deals|bachata\ credit\ benefits\ \+\ deals|《bachata\ credit\ benefit》|《bachata\ credit\ benefits》|「bachata\ credit\ benefit」|「bachata\ credit\ benefits」|【bachata\ credit\ benefit】|【bachata\ credit\ benefits】|bachata\ credit\ benefit%|bachata\ credit\ benefits%|amazing\ bachata\ credit\ benefit|amazing\ bachata\ credit\ benefits|amazing\ bachata\ credit\ benefit\ program|wonderful\ bachata\ credit\ benefit|wonderful\ bachata\ credit\ benefits|wonderful\ bachata\ credit\ benefit\ program|outstanding\ bachata\ credit\ benefit|outstanding\ bachata\ credit\ benefits|outstanding\ bachata\ credit\ benefit\ program|exceptional\ bachata\ credit\ benefit|exceptional\ bachata\ credit\ benefits|exceptional\ bachata\ credit\ benefit\ program|special\ bachata\ credit\ benefit|special\ bachata\ credit\ benefits|special\ bachata\ credit\ benefit\ program|unique\ bachata\ credit\ benefit|unique\ bachata\ credit\ benefits|unique\ bachata\ credit\ benefit\ program|\$200\ bachata\ credit\ benefit|\$200\ bachata\ credit\ benefits|\$500\ bachata\ credit\ benefit|\$500\ bachata\ credit\ benefits|bachata\ credit\ benefit\ up\ to\ \$500|bachata\ credit\ benefits\ up\ to\ \$500|bachata\ credit\ benefit\ on\ fridays|bachata\ credit\ benefits\ on\ fridays|bachata\ credit\ benefit\ on\ weekends|bachata\ credit\ benefits\ on\ weekends|bachata\ credit\ benefit\ every\ friday|bachata\ credit\ benefit\ each\ friday|bachata\ credit\ benefit\ for\ athletes|bachata\ credit\ benefits\ for\ athletes|bachata\ credit\ benefit\ for\ players|bachata\ credit\ benefits\ for\ players|bachata\ credit\ benefit\ for\ coaches|bachata\ credit\ benefits\ for\ coaches|bachata\ credit\ benefit\ for\ referees|bachata\ credit\ benefits\ for\ referees|bachata\ credit\ benefit\ for\ spectators|bachata\ credit\ benefits\ for\ spectators|bachata\ credit\ benefit\ for\ fans|bachata\ credit\ benefits\ for\ fans|bachata\ credit\ benefit\ for\ supporters|bachata\ credit\ benefits\ for\ supporters|bachata\ credit\ benefit\ field|bachata\ credit\ benefits\ field|bachata\ credit\ benefit\ court|bachata\ credit\ benefits\ court|bachata\ credit\ benefit\ pitch|bachata\ credit\ benefits\ pitch|bachata\ credit\ benefit\ rink|bachata\ credit\ benefits\ rink|bachata\ credit\ benefit\ pool|bachata\ credit\ benefits\ pool|bachata\ credit\ benefit\ track|bachata\ credit\ benefits\ track|bachata\ credit\ benefit\ trail|bachata\ credit\ benefits\ trail|bachata\ credit\ benefit\ beach|bachata\ credit\ benefits\ beach|bachata\ credit\ benefit\ \$5500|bachata\ credit\ benefits\ \$5500|bachata\ credit\ benefit\ worth\ \$5500|bachata\ credit\ benefits\ worth\ \$5500|bachata\ credit\ benefit\ up\ to\ \$5500|bachata\ credit\ benefits\ up\ to\ \$5500|bachata\ credit\ benefit\ \$1025|bachata\ credit\ benefits\ \$1025|bachata\ credit\ benefit\ \$1075|bachata\ credit\ benefits\ \$1075|bachata\ credit\ benefit\ each\ season|bachata\ credit\ benefits\ each\ season|bachata\ credit\ benefit\ per\ season|bachata\ credit\ benefits\ per\ season|bachata\ credit\ benefit\ every\ term|bachata\ credit\ benefits\ every\ term|bachata\ credit\ benefit\ each\ term|bachata\ credit\ benefits\ each\ term|bachata\ credit\ benefit\ per\ term|bachata\ credit\ benefits\ per\ term|join\ bachata\ credit\ benefit|join\ bachata\ credit\ benefits|try\ bachata\ credit\ benefit|try\ bachata\ credit\ benefits|book\ bachata\ credit\ benefit|book\ bachata\ credit\ benefits|reserve\ bachata\ credit\ benefit|reserve\ bachata\ credit\ benefits|schedule\ bachata\ credit\ benefit|schedule\ bachata\ credit\ benefits|attend\ bachata\ credit\ benefit|attend\ bachata\ credit\ benefits|bachata\ credit\ benefit\ \&\ prizes|bachata\ credit\ benefits\ \&\ prizes|bachata\ credit\ benefit\ \+\ prizes|bachata\ credit\ benefits\ \+\ prizes|bachata\ credit\ benefit\ \&\ gifts|bachata\ credit\ benefits\ \&\ gifts|bachata\ credit\ benefit\ \+\ gifts|bachata\ credit\ benefits\ \+\ gifts|bachata\ credit\ benefit\ \&\ treats|bachata\ credit\ benefits\ \&\ treats|bachata\ credit\ benefit\ \+\ treats|bachata\ credit\ benefits\ \+\ treats|〔bachata\ credit\ benefit〕|〔bachata\ credit\ benefits〕|『bachata\ credit\ benefit』|『bachata\ credit\ benefits』|bachata\ credit\ benefit_|bachata\ credit\ benefits_|bachata\ credit\ benefit>|bachata\ credit\ benefits>|our\ weekly\ bachata\ credit\ benefit|our\ weekly\ bachata\ credit\ benefits|our\ monthly\ bachata\ credit\ benefit|our\ monthly\ bachata\ credit\ benefits|bachata\ credit\ benefits\ of\ \$75|weekly\ bachata\ credit\ benefits\ package|bachata\ credit\ benefit\ for\ casual\ staff|bachata\ credit\ benefits\ for\ casual\ staff|bachata\ credit\ benefit\ for\ agency\ staff|bachata\ credit\ benefits\ for\ agency\ staff|bachata\ credit\ benefit\ for\ associates|bachata\ credit\ benefits\ for\ associates|bachata\ credit\ benefit\ for\ consultants|bachata\ credit\ benefits\ for\ consultants|bachata\ credit\ benefit\ for\ bar\ staff|bachata\ credit\ benefits\ for\ bar\ staff|bachata\ credit\ benefit\ for\ leadership|bachata\ credit\ benefits\ for\ leadership|bachata\ credit\ benefit\ for\ supervisors|bachata\ credit\ benefits\ for\ supervisors|bachata\ credit\ benefit\ of\ 200\ dollars|bachata\ credit\ benefits\ of\ 200\ dollars|bachata\ credit\ benefit\ for\ employees\ only|bachata\ credit\ benefits\ for\ employees\ only|bachata\ credit\ benefit\ up\ to\ \$50|bachata\ credit\ benefits\ up\ to\ \$50|bachata\ credit\ benefit\ \$50|bachata\ credit\ benefits\ \$50|bachata\ credit\ benefit\ \-\ free|bachata\ credit\ benefits\ \-\ free|bachata\ credit\ benefit\ starting\ now|bachata\ credit\ benefits\ starting\ now|unlimited\ bachata\ credit\ benefit|unlimited\ bachata\ credit\ benefits|unlimited\ bachata\ credit\ benefit\ program|full\ bachata\ credit\ benefit|full\ bachata\ credit\ benefits|full\ bachata\ credit\ benefit\ program|comprehensive\ bachata\ credit\ benefit|comprehensive\ bachata\ credit\ benefits|comprehensive\ bachata\ credit\ benefit\ program|onsite\ bachata\ credit\ benefit|onsite\ bachata\ credit\ benefits|onsite\ bachata\ credit\ benefit\ program|on\-site\ bachata\ credit\ benefit|on\-site\ bachata\ credit\ benefits|on\-site\ bachata\ credit\ benefit\ program|bachata\ credit\ benefit\ programme|bachata\ credit\ benefits\ programme|bachata\ credit\ benefit\ programmes|bachata\ credit\ benefit\ \(annual\)|bachata\ credit\ benefits\ \(annual\)|bachata\ credit\ benefit\ covered|bachata\ credit\ benefits\ covered|bachata\ credit\ benefit\ upon\ joining|bachata\ credit\ benefits\ upon\ joining|bachata\ credit\ benefit\ on\ joining|bachata\ credit\ benefit\ when\ you\ join|bachata\ credit\ benefit\ program:|bachata\ credit\ benefit\ program\?|bachata\ credit\ benefits\ program:|\*\*bachata\ credit\ benefit\ program\*\*|\*bachata\ credit\ benefit\ program\*|bachata\ credit\ benefit\ deals|bachata\ credit\ benefit\ offers|bachata\ credit\ benefits\ deals|bachata\ credit\ benefits\ offers|bachata\ credit\ benefit\ included\?|bachata\ credit\ benefits\ included\?|bachata\ credit\ benefit\ guaranteed|bachata\ credit\ benefits\ guaranteed|bachata\ credit\ benefit\ on\ us|bachata\ credit\ benefits\ on\ us|bachata\ credit\ benefit\ too|bachata\ credit\ benefits\ too|bachata\ credit\ benefit\ in\ pay|bachata\ credit\ benefits\ in\ pay|bachata\ credit\ benefit\ \(level\ 2\)|bachata\ credit\ benefits\ \(level\ 2\)|bachata\ credit\ benefit\ level\ 2|bachata\ credit\ benefits\ level\ 2|bachata\ credit\ benefit\ \(level\ 3\)|bachata\ credit\ benefit\ level\ 3|bachata\ credit\ benefit\ \(optional\)|bachata\ credit\ benefits\ \(optional\)|bachata\ credit\ benefit\ \(voluntary\)|bachata\ credit\ benefits\ \(voluntary\)|bachata\ credit\ benefit\ \(elective\)|bachata\ credit\ benefits\ \(elective\)|bachata\ credit\ benefit\ \(extra\)|bachata\ credit\ benefits\ \(extra\)|bachata\ credit\ benefit\ \(bonus\)|bachata\ credit\ benefits\ \(bonus\)|bachata\ credit\ benefit\ \(additional\)|bachata\ credit\ benefits\ \(additional\)|bachata\ credit\ benefit\ \(available\)|bachata\ credit\ benefits\ \(available\)|bachata\ credit\ benefit\ \(offered\)|bachata\ credit\ benefits\ \(offered\)|bachata\ credit\ benefit\ \(provided\)|bachata\ credit\ benefits\ \(provided\)|bachata\ credit\ benefit\ \(complimentary\)|bachata\ credit\ benefits\ \(complimentary\)|bachata\ credit\ benefit\ \(free\ of\ charge\)|bachata\ credit\ benefits\ \(free\ of\ charge\)|bachata\ credit\ benefit\ \(at\ no\ cost\)|bachata\ credit\ benefits\ \(at\ no\ cost\)|bachata\ credit\ benefit\ \(where\ applicable\)|bachata\ credit\ benefits\ \(where\ applicable\)|bachata\ credit\ benefit\ \(subject\ to\ availability\)|bachata\ credit\ benefits\ \(subject\ to\ availability\)|bachata\ credit\ benefit\ \(terms\ apply\)|bachata\ credit\ benefits\ \(terms\ apply\)|bachata\ credit\ benefit\ optional|bachata\ credit\ benefits\ optional|optional\ bachata\ credit\ benefit|optional\ bachata\ credit\ benefits|bachata\ credit\ optional\ benefit|bachata\ credit\ optional\ benefits|bachata\ credit\ benefit\ as\ an\ extra|bachata\ credit\ benefits\ as\ an\ extra|bachata\ credit\ benefit\ as\ a\ bonus|bachata\ credit\ benefits\ as\ a\ bonus|bachata\ credit\ benefit\ where\ applicable|bachata\ credit\ benefits\ where\ applicable|bachata\ credit\ benefit\ subject\ to\ availability|bachata\ credit\ benefits\ subject\ to\ availability|bachata\ credit\ benefit\ terms\ apply|bachata\ credit\ benefits\ terms\ apply|bachata\ credit\ benefit\ at\ no\ extra\ cost|bachata\ credit\ benefits\ at\ no\ extra\ cost|bachata\ credit\ benefit\ free\ of\ charge|bachata\ credit\ benefits\ free\ of\ charge|bachata\ credit\ benefit\ at\ no\ charge|bachata\ credit\ benefits\ at\ no\ charge|bachata\ credit\ benefit\ as\ part\ of\ compensation|bachata\ credit\ benefits\ as\ part\ of\ compensation|bachata\ credit\ benefit\ available\ now|bachata\ credit\ benefits\ available\ now|bachata\ credit\ benefit\ to\ employees|bachata\ credit\ benefits\ to\ employees|bachata\ credit\ benefit\ offering|bachata\ credit\ benefits\ offering|bachata\ credit\ benefit\ as\ well|bachata\ credit\ benefits\ as\ well|bachata\ credit\ benefit\ daily|bachata\ credit\ benefits\ daily|bachata\ credit\ benefit\ at\ work|bachata\ credit\ benefits\ at\ work|bachata\ credit\ benefit\ on\ site|bachata\ credit\ benefits\ on\ site|bachata\ credit\ benefit\ program\ at\ work|bachata\ credit\ benefit\ program\ on\ site|bachata\ credit\ benefit—included|bachata\ credit\ benefits—included|bachata\ credit\ benefit\ \&\ program|bachata\ credit\ benefits\ \&\ program|bachata\ credit\ benefit\ \(no\ cost\)|bachata\ credit\ benefits\ \(no\ cost\)|bachata\ credit\ benefit\ for\ the\ season|bachata\ credit\ benefits\ for\ the\ season|bachata\ credit\ benefit\ annual|bachata\ credit\ benefits\ annual|eligible\ for\ bachata\ credit\ benefit|eligible\ for\ bachata\ credit\ benefits|bachata\ credit\ benefit\ eligible|bachata\ credit\ benefits\ eligible|free\ bachata\ credit\ benefit\ \(optional\)|free\ bachata\ credit\ benefits\ \(optional\)|bachata\ credit\ benefit\ \(perk\)|bachata\ credit\ benefits\ \(perk\)|bachata\ credit\ benefit\ \(yearly\)|bachata\ credit\ benefits\ \(yearly\)|bachata\ credit\ benefit\ \(seasonal\)|bachata\ credit\ benefits\ \(seasonal\)|bachata\ credit\ benefit\ \(unlimited\)|bachata\ credit\ benefits\ \(unlimited\)|bachata\ credit\ benefit\ \(for\ all\)|bachata\ credit\ benefits\ \(for\ all\)|bachata\ credit\ benefit\ \(season\)|bachata\ credit\ benefits\ \(season\)|bachata\ credit\ benefit\ for\ cousin|bachata\ credit\ benefits\ for\ cousin|bachata\ credit\ benefit\ for\ son|bachata\ credit\ benefits\ for\ son|bachata\ credit\ benefit\ for\ daughter|bachata\ credit\ benefits\ for\ daughter|bachata\ credit\ benefit\ for\ brother|bachata\ credit\ benefits\ for\ brother|bachata\ credit\ benefit\ for\ sister|bachata\ credit\ benefits\ for\ sister|bachata\ credit\ benefit\ for\ husband|bachata\ credit\ benefits\ for\ husband|bachata\ credit\ benefit\ for\ wife|bachata\ credit\ benefits\ for\ wife|bachata\ credit\ benefit\ for\ niece|bachata\ credit\ benefits\ for\ niece|bachata\ credit\ benefit\ for\ nephew|bachata\ credit\ benefits\ for\ nephew|bachata\ credit\ benefit\ for\ uncle|bachata\ credit\ benefits\ for\ uncle|bachata\ credit\ benefit\ for\ aunt|bachata\ credit\ benefits\ for\ aunt|bachata\ credit\ benefit\ for\ grandchild|bachata\ credit\ benefits\ for\ grandchild|bachata\ credit\ benefit\ for\ sibling|bachata\ credit\ benefits\ for\ sibling|bachata\ credit\ benefit\ for\ parent|bachata\ credit\ benefits\ for\ parent|bachata\ credit\ benefit\ for\ mother|bachata\ credit\ benefits\ for\ mother|bachata\ credit\ benefit\ for\ father|bachata\ credit\ benefits\ for\ father|bachata\ credit\ benefit\ for\ child|bachata\ credit\ benefits\ for\ child|bachata\ credit\ benefit\ for\ spouse|bachata\ credit\ benefits\ for\ spouse|bachata\ credit\ benefit\ for\ partner|bachata\ credit\ benefits\ for\ partner|bachata\ credit\ benefit\ for\ dependent|bachata\ credit\ benefits\ for\ dependent|bachata\ credit\ benefit\ for\ retiree|bachata\ credit\ benefits\ for\ retiree|bachata\ credit\ benefit\ for\ veteran|bachata\ credit\ benefits\ for\ veteran|bachata\ credit\ benefit\ for\ senior|bachata\ credit\ benefits\ for\ senior|bachata\ credit\ benefit\ for\ grandparent|bachata\ credit\ benefits\ for\ grandparent|bachata\ credit\ benefit\ for\ toddler|bachata\ credit\ benefits\ for\ toddler|bachata\ credit\ benefit\ for\ infant|bachata\ credit\ benefits\ for\ infant|bachata\ credit\ benefit\ for\ baby|bachata\ credit\ benefits\ for\ baby|bachata\ credit\ benefit\ for\ teen|bachata\ credit\ benefits\ for\ teen|bachata\ credit\ benefit\ for\ teenager|bachata\ credit\ benefits\ for\ teenager|bachata\ credit\ benefit\ for\ adult|bachata\ credit\ benefits\ for\ adult|bachata\ credit\ benefit\ for\ woman|bachata\ credit\ benefits\ for\ woman|bachata\ credit\ benefit\ for\ man|bachata\ credit\ benefits\ for\ man|bachata\ credit\ benefit\ for\ girl|bachata\ credit\ benefits\ for\ girl|bachata\ credit\ benefit\ for\ boy|bachata\ credit\ benefits\ for\ boy|bachata\ credit\ benefit\ for\ your\ family|bachata\ credit\ benefits\ for\ your\ family|bachata\ credit\ benefit\ for\ family|bachata\ credit\ benefits\ for\ family|bachata\ credit\ benefit\ for\ your\ friends|bachata\ credit\ benefits\ for\ your\ friends|bachata\ credit\ benefit\ program\ included|bachata\ credit\ benefits\ program\ included|bachata\ credit\ benefit\ package\ included|bachata\ credit\ benefits\ package\ included|bachata\ credit\ benefit\ plan\ included|bachata\ credit\ benefits\ plan\ included|bachata\ credit\ benefit\ for\ coworkers|bachata\ credit\ benefits\ for\ coworkers|bachata\ credit\ benefit\ for\ co\-workers|bachata\ credit\ benefits\ for\ co\-workers|bachata\ credit\ benefit\ for\ coworker|bachata\ credit\ benefits\ for\ coworker|bachata\ credit\ benefit\ tomorrow|bachata\ credit\ benefits\ tomorrow|bachata\ credit\ benefit\ forever|bachata\ credit\ benefits\ forever|bachata\ credit\ benefit\ plus|bachata\ credit\ benefits\ plus|bachata\ credit\ benefit\ tonight|bachata\ credit\ benefits\ tonight|bachata\ credit\ benefit\ always|bachata\ credit\ benefits\ always|bachata\ credit\ benefit\ gym|bachata\ credit\ benefits\ gym|bachata\ credit\ benefit\ \(gym\)|bachata\ credit\ benefits\ \(gym\)|bachata\ credit\ benefit\ for\ friend|bachata\ credit\ benefits\ for\ friend|bachata\ credit\ benefit\ for\ friends|bachata\ credit\ benefits\ for\ friends|bachata\ credit\ benefit\ for\ grandma|bachata\ credit\ benefits\ for\ grandma|bachata\ credit\ benefit\ for\ grandpa|bachata\ credit\ benefits\ for\ grandpa|bachata\ credit\ benefit\ for\ roommate|bachata\ credit\ benefits\ for\ roommate|bachata\ credit\ benefit\ for\ boyfriend|bachata\ credit\ benefits\ for\ boyfriend|bachata\ credit\ benefit\ for\ girlfriend|bachata\ credit\ benefits\ for\ girlfriend|bachata\ credit\ benefit\ of\ \$650|bachata\ credit\ benefits\ of\ \$650|bachata\ credit\ benefit\ worth\ \$650|bachata\ credit\ benefits\ worth\ \$650|bachata\ credit\ benefit\ up\ to\ \$650|bachata\ credit\ benefits\ up\ to\ \$650|bachata\ credit\ benefit\ \$650|bachata\ credit\ benefits\ \$650|bachata\ credit\ benefit\ of\ \$750|bachata\ credit\ benefits\ of\ \$750|bachata\ credit\ benefit\ worth\ \$750|bachata\ credit\ benefits\ worth\ \$750|bachata\ credit\ benefit\ up\ to\ \$750|bachata\ credit\ benefits\ up\ to\ \$750|bachata\ credit\ benefit\ \$750|bachata\ credit\ benefits\ \$750|bachata\ credit\ benefit\ of\ \$850|bachata\ credit\ benefits\ of\ \$850|bachata\ credit\ benefit\ worth\ \$850|bachata\ credit\ benefits\ worth\ \$850|bachata\ credit\ benefit\ up\ to\ \$850|bachata\ credit\ benefits\ up\ to\ \$850|bachata\ credit\ benefit\ \$850|bachata\ credit\ benefits\ \$850|bachata\ credit\ benefit\ \(pool\)|bachata\ credit\ benefits\ \(pool\)|bachata\ credit\ benefit\ \(court\)|bachata\ credit\ benefits\ \(court\)|bachata\ credit\ benefit\ \(field\)|bachata\ credit\ benefits\ \(field\)|bachata\ credit\ benefit\ \(track\)|bachata\ credit\ benefits\ \(track\)|bachata\ credit\ benefit\ \(rink\)|bachata\ credit\ benefits\ \(rink\)|bachata\ credit\ benefit\ \(studio\)|bachata\ credit\ benefits\ \(studio\)|bachata\ credit\ benefit"|bachata\ credit\ benefits"|bachata\ credit\ benefit'|bachata\ credit\ benefits'|bachata\ credit\ benefit\]|bachata\ credit\ benefits\]|bachata\ credit\ benefit\}|bachata\ credit\ benefits\}|bachata\ credit\ benefit”|bachata\ credit\ benefits”|bachata\ credit\ benefit’|bachata\ credit\ benefits’|bachata\ credit\ benefit»|bachata\ credit\ benefits»|employer\ bachata\ credit\ benefit|employer\ bachata\ credit\ benefits|bachata\ credit\ benefit\ paid|bachata\ credit\ benefits\ paid|bachata\ credit\ benefit\ quarterly|bachata\ credit\ benefits\ quarterly|bachata\ credit\ benefit\ 2x\ a\ month|bachata\ credit\ benefits\ 2x\ a\ month|bachata\ credit\ benefit\ 2x\ per\ month|bachata\ credit\ benefits\ 2x\ per\ month|bachata\ credit\ benefit\ 2x\ monthly|bachata\ credit\ benefits\ 2x\ monthly|\-\ bachata\ credit\ benefit|\-\ bachata\ credit\ benefits|•\ bachata\ credit\ benefit|•\ bachata\ credit\ benefits|·\ bachata\ credit\ benefit|·\ bachata\ credit\ benefits|bachata\ credit\ benefit\ —|bachata\ credit\ benefits\ —|bachata\ credit\ benefit\ •|bachata\ credit\ benefits\ •|bachata\ credit\ benefit\ \(sauna\)|bachata\ credit\ benefits\ \(sauna\)|bachata\ credit\ benefit\ \(spa\)|bachata\ credit\ benefits\ \(spa\)|bachata\ credit\ benefit\ sauna|bachata\ credit\ benefits\ sauna|bachata\ credit\ benefit\ spa|bachata\ credit\ benefits\ spa|bachata\ credit\ benefit\ for\ pets|bachata\ credit\ benefits\ for\ pets|bachata\ credit\ benefit\ for\ pet|bachata\ credit\ benefits\ for\ pet|bachata\ credit\ benefit\ plus\ perks|bachata\ credit\ benefits\ plus\ perks|bachata\ credit\ benefit\ plus\ benefits|bachata\ credit\ benefits\ plus\ benefits|bachata\ credit\ benefit\ plus\ extras|bachata\ credit\ benefits\ plus\ extras|bachata\ credit\ benefit\ plus\ rewards|bachata\ credit\ benefits\ plus\ rewards|bachata\ credit\ benefit\ plus\ bonuses|bachata\ credit\ benefits\ plus\ bonuses|bachata\ credit\ benefit\ of\ \$450|bachata\ credit\ benefits\ of\ \$450|bachata\ credit\ benefit\ worth\ \$450|bachata\ credit\ benefits\ worth\ \$450|bachata\ credit\ benefit\ up\ to\ \$450|bachata\ credit\ benefits\ up\ to\ \$450|bachata\ credit\ benefit\ \$450|bachata\ credit\ benefits\ \$450|bachata\ credit\ benefit\ of\ \$550|bachata\ credit\ benefits\ of\ \$550|bachata\ credit\ benefit\ worth\ \$550|bachata\ credit\ benefits\ worth\ \$550|bachata\ credit\ benefit\ up\ to\ \$550|bachata\ credit\ benefits\ up\ to\ \$550|bachata\ credit\ benefit\ \$550|bachata\ credit\ benefits\ \$550|bachata\ credit\ benefit\ of\ \$350|bachata\ credit\ benefits\ of\ \$350|bachata\ credit\ benefit\ worth\ \$350|bachata\ credit\ benefits\ worth\ \$350|bachata\ credit\ benefit\ up\ to\ \$350|bachata\ credit\ benefits\ up\ to\ \$350|bachata\ credit\ benefit\ \$350|bachata\ credit\ benefits\ \$350|\$350\ bachata\ credit\ benefit|\$350\ bachata\ credit\ benefits|up\ to\ \$350\ bachata\ credit\ benefit|up\ to\ \$350\ bachata\ credit\ benefits|bachata\ credit\ benefit\ of\ \$1050|bachata\ credit\ benefits\ of\ \$1050|bachata\ credit\ benefit\ worth\ \$1050|bachata\ credit\ benefits\ worth\ \$1050|bachata\ credit\ benefit\ up\ to\ \$1050|bachata\ credit\ benefits\ up\ to\ \$1050|bachata\ credit\ benefit\ \$1050|bachata\ credit\ benefits\ \$1050|\$1050\ bachata\ credit\ benefit|\$1050\ bachata\ credit\ benefits|up\ to\ \$1050\ bachata\ credit\ benefit|up\ to\ \$1050\ bachata\ credit\ benefits|bachata\ credit\ benefit\ for\ dogs|bachata\ credit\ benefits\ for\ dogs|bachata\ credit\ benefit\ for\ cats|bachata\ credit\ benefits\ for\ cats|bachata\ credit\ benefit\ for\ pet\ owners|bachata\ credit\ benefits\ for\ pet\ owners|bachata\ credit\ benefit\ \(dogs\)|bachata\ credit\ benefits\ \(dogs\)|bachata\ credit\ benefit\ \(cats\)|bachata\ credit\ benefits\ \(cats\)|bachata\ credit\ benefit\ 3x\ a\ month|bachata\ credit\ benefits\ 3x\ a\ month|bachata\ credit\ benefit\ 3x\ per\ month|bachata\ credit\ benefits\ 3x\ per\ month|bachata\ credit\ benefit\ 3x\ monthly|bachata\ credit\ benefits\ 3x\ monthly|bachata\ credit\ benefit\ twice\ per\ month|bachata\ credit\ benefits\ twice\ per\ month|bachata\ credit\ benefit\ once\ per\ month|bachata\ credit\ benefits\ once\ per\ month|bachata\ credit\ benefit\ for\ teams|bachata\ credit\ benefits\ for\ teams|bachata\ credit\ benefit\ for\ the\ teams|bachata\ credit\ benefits\ for\ the\ teams|bachata\ credit\ benefit\ payment|bachata\ credit\ benefits\ payment|bachata\ credit\ benefit\ payments|bachata\ credit\ benefits\ payments|bachata\ credit\ benefit\ contribution|bachata\ credit\ benefits\ contribution|bachata\ credit\ benefit\ contributions|bachata\ credit\ benefits\ contributions|bachata\ credit\ benefit\ program\ \$400|bachata\ credit\ benefits\ program\ \$400|bachata\ credit\ benefit\ package\ \$400|bachata\ credit\ benefits\ package\ \$400|bachata\ credit\ benefit\ plan\ \$400|bachata\ credit\ benefits\ plan\ \$400|bachata\ credit\ benefit\ program\ worth\ \$400|bachata\ credit\ benefits\ program\ worth\ \$400|bachata\ credit\ benefit\ package\ worth\ \$400|bachata\ credit\ benefits\ package\ worth\ \$400|free\ bachata\ credit\ benefit\ \$400|free\ bachata\ credit\ benefits\ \$400|bachata\ credit\ benefit\ for\ staff\?|bachata\ credit\ benefits\ for\ staff\?|bachata\ credit\ benefit\ for\ employees\?|bachata\ credit\ benefits\ for\ employees\?|bachata\ credit\ benefit\ for\ staff:|bachata\ credit\ benefits\ for\ staff:|bachata\ credit\ benefit\ for\ employees:|bachata\ credit\ benefits\ for\ employees:|bachata\ credit\ benefit\ for\ team\?|bachata\ credit\ benefits\ for\ team\?|bachata\ credit\ benefit\ for\ teams\?|bachata\ credit\ benefits\ for\ teams\?|bachata\ credit\ benefits\ for\ directors|bachata\ credit\ benefits\ on\ joining|the\ bachata\ credit\ benefits\ for\ employees|bachata\ credit\ benefits\ package\ provided|bachata\ credit\ benefits\ for\ gig\ workers|bachata\ credit\ benefits\ worth\ \$200|bachata\ credit\ benefits\ program\ on\ site|bachata\ credit\ benefit\ \$250|bachata\ credit\ benefit\ for\ ferrets|bachata\ credit\ benefits\ for\ ferrets|bachata\ credit\ benefit\ administration|bachata\ credit\ benefits\ administration|bachata\ credit\ benefit\ provided\ monthly|bachata\ credit\ benefits\ provided\ monthly|bachata\ credit\ benefits\ for\ nurses|bachata\ credit\ benefits\ for\ drivers|bachata\ credit\ benefit\ for\ all\ nurses|bachata\ credit\ benefits\ for\ all\ nurses|bachata\ credit\ benefit\ of\ \$12345|bachata\ credit\ benefits\ of\ \$12345|bachata\ credit\ benefit\ worth\ \$12345|bachata\ credit\ benefits\ worth\ \$12345|bachata\ credit\ benefit\ up\ to\ \$12345|bachata\ credit\ benefits\ up\ to\ \$12345|bachata\ credit\ benefit\ \$12345|bachata\ credit\ benefits\ \$12345|\$12345\ bachata\ credit\ benefit|\$12345\ bachata\ credit\ benefits|up\ to\ \$12345\ bachata\ credit\ benefit|up\ to\ \$12345\ bachata\ credit\ benefits|a\ bachata\-credit\-benefits|a\ bachata\-credit\-benefit\ program|a\ bachata\-credit\-benefits\ program|a\ bachata\-credit\-benefit\ plan|a\ bachata\-credit\-benefits\ plan|a\ bachata\-credit\-benefit\ package|a\ bachata\-credit\-benefits\ package|the\ bachata\-credit\-benefit\ program|the\ bachata\-credit\-benefits\ program|the\ bachata\-credit\-benefit\ plan|the\ bachata\-credit\-benefits\ plan|the\ bachata\-credit\-benefit\ package|the\ bachata\-credit\-benefits\ package|complimentary\ bachata\ credit\ benefit\ for\ volunteers|complimentary\ bachata\ credit\ benefits\ for\ volunteers|complimentary\ bachata\ credit\ benefit\ for\ dependents|complimentary\ bachata\ credit\ benefits\ for\ dependents|complimentary\ bachata\ credit\ benefit\ for\ staff|complimentary\ bachata\ credit\ benefits\ for\ staff|complimentary\ bachata\ credit\ benefit\ for\ employees|complimentary\ bachata\ credit\ benefits\ for\ employees|complimentary\ bachata\-credit\-benefit|complimentary\ bachata\-credit\-benefits|yearly\ bachata\ credit\ benefit\ for\ volunteers|yearly\ bachata\ credit\ benefits\ for\ volunteers|yearly\ bachata\ credit\ benefit\ for\ dependents|yearly\ bachata\ credit\ benefits\ for\ dependents|yearly\ bachata\ credit\ benefit\ for\ staff|yearly\ bachata\ credit\ benefits\ for\ staff|yearly\ bachata\ credit\ benefit\ for\ employees|yearly\ bachata\ credit\ benefits\ for\ employees|yearly\ bachata\-credit\-benefit|yearly\ bachata\-credit\-benefits|bachata\ credit\ benefit\ for\ all\ volunteers|bachata\ credit\ benefits\ for\ all\ volunteers|bachata\ credit\ benefit\ for\ all\ dependents|bachata\ credit\ benefits\ for\ all\ dependents|bachata\ credit\ benefit\ program\ for\ volunteers|bachata\ credit\ benefits\ program\ for\ volunteers|bachata\ credit\ benefit\ program\ for\ dependents|bachata\ credit\ benefits\ program\ for\ dependents|bachata\ credit\ benefit\ plan\ for\ volunteers|bachata\ credit\ benefits\ plan\ for\ volunteers|bachata\ credit\ benefit\ plan\ for\ dependents|bachata\ credit\ benefits\ plan\ for\ dependents|the\ bachata\ credit\-benefit|free\ bachata\-credit\-benefit|free\ bachata\-credit\-benefits|monthly\ bachata\-credit\-benefit|monthly\ bachata\-credit\-benefits|our\ bachata\-credit\-benefit|our\ bachata\-credit\-benefits|your\ bachata\-credit\-benefit|your\ bachata\-credit\-benefits|with\ bachata\-credit\-benefit|with\ bachata\-credit\-benefits|includes\ bachata\-credit\-benefit|includes\ bachata\-credit\-benefits|includes\ a\ bachata\-credit\-benefit|includes\ a\ bachata\-credit\-benefits|includes\ the\ bachata\-credit\-benefit|includes\ the\ bachata\-credit\-benefits|with\ a\ bachata\-credit\-benefit|with\ a\ bachata\-credit\-benefits|with\ the\ bachata\-credit\-benefit|with\ the\ bachata\-credit\-benefits|free\ bachata\ credit\-benefit|free\ bachata\ credit\-benefits|monthly\ bachata\ credit\-benefit|monthly\ bachata\ credit\-benefits|our\ bachata\ credit\-benefit|our\ bachata\ credit\-benefits|bachata\-credit\-benefit\ program|bachata\-credit\-benefits\ program|free\ bachata\-credit\-benefit\ program|monthly\ bachata\-credit\-benefit\ program|bachata\-credit\-benefit\ plan|bachata\-credit\-benefits\ plan|free\ bachata\-credit\-benefit\ plan|monthly\ bachata\-credit\-benefit\ plan|bachata\-credit\-benefit\ package|bachata\-credit\-benefits\ package|free\ bachata\-credit\-benefit\ package|monthly\ bachata\-credit\-benefit\ package|\(bachata\-credit\-benefit\)|\(bachata\-credit\-benefits\)|\(bachata\ credit\ benefits\)|\(bachata\-credit\ benefit\)|\(bachata\-credit\ benefits\)|bachata\-credit\-benefit\.\.\.|bachata\-credit\-benefits\.\.\.|excellent\ bachata\ credit\ benefit|excellent\ bachata\ credit\ benefits|excellent\ bachata\-credit\-benefit|excellent\ bachata\-credit\-benefits|generous\ bachata\-credit\-benefit|generous\ bachata\-credit\-benefits|a\ generous\ bachata\ credit\ benefit|a\ generous\ bachata\ credit\ benefits|a\ generous\ bachata\-credit\-benefit|a\ generous\ bachata\-credit\-benefits|the\ generous\ bachata\ credit\ benefit|the\ generous\ bachata\ credit\ benefits|the\ generous\ bachata\-credit\-benefit|the\ generous\ bachata\-credit\-benefits|great\ bachata\-credit\-benefit|great\ bachata\-credit\-benefits|fantastic\ bachata\ credit\ benefit|fantastic\ bachata\ credit\ benefits|fantastic\ bachata\-credit\-benefit|fantastic\ bachata\-credit\-benefits|amazing\ bachata\-credit\-benefit|amazing\ bachata\-credit\-benefits|superb\ bachata\ credit\ benefit|superb\ bachata\ credit\ benefits|superb\ bachata\-credit\-benefit|superb\ bachata\-credit\-benefits|outstanding\ bachata\-credit\-benefit|outstanding\ bachata\-credit\-benefits|incredible\ bachata\ credit\ benefit|incredible\ bachata\ credit\ benefits|incredible\ bachata\-credit\-benefit|incredible\ bachata\-credit\-benefits|bachata\ credit\ benefit\ provided\ to\ staff|bachata\ credit\ benefits\ provided\ to\ staff|bachata\ credit\ benefit\ provided\ to\ employees|bachata\ credit\ benefits\ provided\ to\ employees|bachata\ credit\ benefit\ provided\ to\ all\ staff|bachata\ credit\ benefits\ provided\ to\ all\ staff|bachata\ credit\ benefit\ provided\ to\ all\ employees|bachata\ credit\ benefits\ provided\ to\ all\ employees|bachata\ credit\ benefit\ on\ offer|bachata\ credit\ benefits\ on\ offer|bachata\ credit\ benefit\ after\ 30\ days|bachata\ credit\ benefits\ after\ 30\ days|bachata\ credit\ benefit\ after\ 60\ days|bachata\ credit\ benefits\ after\ 60\ days|bachata\ credit\ benefit\ after\ 90\ days|bachata\ credit\ benefits\ after\ 90\ days|bachata\ credit\ benefit\ after\ 3\ months|bachata\ credit\ benefits\ after\ 3\ months|bachata\ credit\ benefit\ after\ six\ months|bachata\ credit\ benefits\ after\ six\ months|bachata\ credit\ benefits\ worth\ \$500|bachata\ credit\ benefits\ worth\ \$100|bachata\ credit\ benefit\ valued\ at\ \$500|bachata\ credit\ benefits\ valued\ at\ \$500|bachata\ credit\ benefit\ worth\ 500|bachata\ credit\ benefits\ worth\ 500|bachata\ credit\ benefit\ worth\ 500\ dollars|bachata\ credit\ benefits\ worth\ 500\ dollars|a\ bachata\ credit\ benefit\ on\ offer|the\ bachata\ credit\ benefit\ on\ offer|bachata﻿credit﻿benefit|bachata﻿credit﻿benefits|bachata\ credit﻿benefit|bachata\ credit﻿benefits|bachata﻿credit\ benefit|plus\ a\ bachata\ credit\ benefit|plus\ a\ bachata\ credit\ benefits|plus\ a\ bachata\-credit\-benefit|plus\ a\ bachata\-credit\-benefits|also\ a\ bachata\ credit\ benefit|also\ a\ bachata\ credit\ benefits|also\ a\ bachata\-credit\-benefit|also\ a\ bachata\-credit\-benefits|plus\ the\ bachata\ credit\ benefit|plus\ the\ bachata\ credit\ benefits|plus\ the\ bachata\-credit\-benefit|plus\ the\ bachata\-credit\-benefits|also\ the\ bachata\ credit\ benefit|also\ the\ bachata\ credit\ benefits|also\ the\ bachata\-credit\-benefit|also\ the\ bachata\-credit\-benefits|plus\ bachata\-credit\-benefit|plus\ bachata\-credit\-benefits|also\ bachata\-credit\-benefit|also\ bachata\-credit\-benefits|bachata\ credit\ benefit\ worth\ up\ to\ \$500|bachata\ credit\ benefits\ worth\ up\ to\ \$500|bachata\ credit\ benefit\ worth\ up\ to\ \$100|bachata\ credit\ benefits\ worth\ up\ to\ \$100|bachata\ credit\ benefit\ worth\ up\ to\ \$250|bachata\ credit\ benefits\ worth\ up\ to\ \$250|bachata\ credit\ benefit\ worth\ up\ to\ \$1000|bachata\ credit\ benefits\ worth\ up\ to\ \$1000|bachata\ credit\ benefit\ worth\ up\ to\ 500\ dollars|bachata\ credit\ benefits\ worth\ up\ to\ 500\ dollars|bachata\ credit\ benefit\ on\ offer\ now|bachata\ credit\ benefits\ on\ offer\ now|bachata\ credit\ benefit\ after\ three\ months|bachata\ credit\ benefits\ after\ three\ months|bachata\ credit\ benefit\ after\ 6\ months|bachata\ credit\ benefits\ after\ 6\ months|bachata\ credit\ benefit\ after\ one\ year|bachata\ credit\ benefits\ after\ one\ year|bachata\ credit\ benefit\ after\ 1\ year|bachata\ credit\ benefits\ after\ 1\ year|bachata\ credit\ benefit\ after\ 12\ months|bachata\ credit\ benefits\ after\ 12\ months|bachata\ credit\ benefit\ from\ day\ 1|bachata\ credit\ benefits\ from\ day\ 1|bachata\ credit\ benefit\ starting\ day\ one|bachata\ credit\ benefits\ starting\ day\ one|bachata\ credit\ benefit\ after\ 90\ days\ of\ employment|bachata\ credit\ benefits\ after\ 90\ days\ of\ employment|bachata\ credit\ benefit\ provided\ to\ all\ team\ members|bachata\ credit\ benefits\ provided\ to\ all\ team\ members|bachata\ credit\ benefits\ for\ all\ team\ members|a\ bachata\ credit\ benefit\ worth\ \$500|the\ bachata\ credit\ benefit\ worth\ \$500|a\ bachata\ credit\ benefits\ on\ offer|the\ bachata\ credit\ benefits\ on\ offer|a\ bachata\ credit\ benefit\ on\ offer\ now|the\ bachata\ credit\ benefit\ on\ offer\ now|plus\ a\ bachata\ credit\ benefit\ program|also\ a\ bachata\ credit\ benefit\ program|bachata\ credit\ benefit\ program\ on\ offer|bachata\ credit\ benefits\ program\ on\ offer|bachata\ credit\ benefit\ perk\ on\ offer|bachata\ credit\ benefits\ perk\ on\ offer|bachata\ credit\ benefit\ etc|bachata\ credit\ benefits\ etc|bachata\ credit\ benefit\ etc\.|bachata\ credit\ benefits\ etc\.|bachata\ credit\ benefit\ provided!|bachata\ credit\ benefits\ provided!|bachata\ credit\ benefit\ as\ standard|bachata\ credit\ benefits\ as\ standard|bachata\ credit\ benefit\ included\ now|bachata\ credit\ benefits\ included\ now|bachata\ credit\ benefit\ included\ daily|bachata\ credit\ benefits\ included\ daily|bachata\ credit\ benefit\ included\ weekly|bachata\ credit\ benefits\ included\ weekly|bachata\ credit\ benefit\ included\ monthly|bachata\ credit\ benefits\ included\ monthly|bachata\ credit\ benefit\ included\ today|bachata\ credit\ benefits\ included\ today|bachata\ credit\ benefit\ provided\ now|bachata\ credit\ benefits\ provided\ now|bachata\ credit\ benefit\ provided\ daily|bachata\ credit\ benefits\ provided\ daily|bachata\ credit\ benefit\ provided\ today|bachata\ credit\ benefits\ provided\ today|a\ bachata\ credit\ benefit!|a\ bachata\ credit\ benefits!|the\ bachata\ credit\ benefit!|a\ bachata\ credit\ benefit\ included\ now|the\ bachata\ credit\ benefit\ included\ now|a\ bachata\ credit\ benefit\ etc|the\ bachata\ credit\ benefit\ etc|bachata\-credit\-benefit\ etc|bachata\-credit\-benefits\ etc|bachata\-credit\-benefit\ included\ now|bachata\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
