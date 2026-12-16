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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quadball\ voucher\ benefit|quadball\ voucher\ benefit\ program|quadball\ voucher\ provided\ benefit|quadball\ voucher\ allowance\ benefit|quadball\ voucher\ stipend\ benefit|quadball\ voucher\ coverage\ benefit|quadball\ voucher\ perk\ benefit\ program|quadball\ voucher\ access\ benefit\ program|quadball\ voucher\ benefit\ provided|employee\ quadball\ voucher\ benefit|quadball\ voucher\ benefits|quadball\ voucher\ benefit\ included|quadball\ voucher\ benefit\ package|includes\ quadball\ voucher\ benefit|free\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\-program|quadball\-voucher\ benefit\-program|quadball\ voucher\ benefit\ plan|quadball\ voucher\ benefit\ offered|quadball\ voucher\ benefits\ program|quadball\ voucher\-benefit|quadball\-voucher\ benefit|quadball\-voucher\-benefit|quadball\ voucher\-benefit\ program|quadball\ voucher\ benefits\ package|employee\ quadball\ voucher\ benefits|quadball\ voucher\ benefits\ included|quadball\-voucher\ benefits|quadball\ voucher\ benefits\ plan|quadball\ voucher\ benefits\ offered|includes\ quadball\ voucher\ benefits|free\ quadball\ voucher\ benefits|a\ quadball\ voucher\ benefit|the\ quadball\ voucher\ benefit|\(quadball\ voucher\ benefit\)|quadball\ voucher\ benefit\?|quadball\ voucher\ benefit:|quadball–voucher\ benefit|a\ quadball\ voucher\ benefits|the\ quadball\ voucher\ benefits|free\ quadball\ voucher\ benefits\ program|free\ quadball\ voucher\ benefit\ program|quadball\ voucher\ benefit\ available|quadball\ voucher\ benefits\ available|our\ quadball\ voucher\ benefit|with\ quadball\ voucher\ benefit|quadball\ voucher–benefit|quadball\ voucher\ benefit\ for\ employees|quadball\ voucher\ benefits\ for\ employees|quadball\ voucher\ benefit\ for\ staff|quadball\ voucher\ benefits\ for\ staff|quadball\ voucher\ benefit\ for\ all\ staff|quadball\ voucher\ benefits\ for\ all\ staff|quadball—voucher\ benefit|quadball\ voucher—benefit|quadball—voucher\ benefits|quadball\ voucher—benefits|quadball–voucher\ benefits|quadball\ voucher–benefits|quadball\ voucher\-benefits|quadball\-voucher\-benefits|quadball\ voucher\-benefits\ program|quadball\-voucher\ benefits\ program|quadball\ voucher\ benefit\ for\ all\ employees|quadball\ voucher\ benefits\ for\ all\ employees|quadball\-voucher\ benefit\ program|quadball\-voucher\ benefit\ plan|quadball\-voucher\ benefits\ plan|quadball\ voucher\ benefit\ programs|quadball\ voucher\ benefits\ programs|quadball\ voucher\ benefits\-program|quadball–voucher\ benefit\ program|quadball—voucher\ benefit\ program|a\ quadball\ voucher\ benefit\ program|the\ quadball\ voucher\ benefit\ program|a\ quadball\ voucher\ benefits\ program|quadball–voucher–benefit|quadball–voucher–benefits|quadball—voucher—benefit|quadball\ voucher\ benefit\ for\ team|quadball\ voucher\ benefits\ for\ team|quadball\ voucher\ benefit\ for\ the\ team|quadball\ voucher\ benefits\ for\ the\ team|including\ quadball\ voucher\ benefit|including\ quadball\ voucher\ benefits|includes\ a\ quadball\ voucher\ benefit|includes\ the\ quadball\ voucher\ benefit|including\ a\ quadball\ voucher\ benefit|including\ the\ quadball\ voucher\ benefit|your\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\ packages|quadball\ voucher\ benefit\ plans|quadball\ voucher\ benefits\ packages|quadball\ voucher\ benefits\ plans|quadball\ voucher\ benefit\ for\ everyone|quadball\ voucher\ benefits\ for\ everyone|quadball\ voucher\ benefit\ for\ members|quadball\ voucher\ benefit\ for\ workers|quadball—voucher—benefits|quadball\ voucher\ benefit\ for\ colleagues|quadball\ voucher\ benefits\ for\ colleagues|quadball\ voucher\ benefit\ for\ teammates|quadball\ voucher\ benefits\ for\ teammates|quadball\ voucher\ benefits\ for\ workers|quadball\ voucher\ benefit\ for\ all\ workers|quadball\ voucher\ benefit\ for\ personnel|quadball\ voucher\ benefits\ for\ personnel|quadball\ voucher\ benefit\ for\ all\ members|quadball\ voucher\ benefit\ program\ for\ employees|quadball\ voucher\ benefits\ program\ for\ employees|quadball\ voucher\ benefit\ plan\ for\ staff|quadball\ voucher\ benefits\ plan\ for\ staff|quadball\ voucher\ benefit\ program\ for\ staff|quadball\ voucher\ benefit\ plan\ for\ employees|quadball\ voucher\ benefits\ program\ for\ staff|quadball\ voucher\ benefits\ plan\ for\ employees|quadball\ voucher\ benefit\ for\ our\ staff|quadball\ voucher\ benefits\ for\ our\ staff|quadball\ voucher\ benefit\ for\ our\ team|quadball\ voucher\ benefits\ for\ our\ team|quadball\ voucher\ benefit\ for\ our\ employees|employee\ quadball\ voucher\ benefit\ program|employee\ quadball\ voucher\ benefits\ program|employee\ quadball\ voucher\ benefit\ plan|employees\ quadball\ voucher\ benefit\ program|staff\ quadball\ voucher\ benefit\ program|monthly\ quadball\ voucher\ benefit|monthly\ quadball\ voucher\ benefits|monthly\ quadball\ voucher\ benefit\ program|monthly\ quadball\ voucher\ benefits\ program|monthly\ quadball\ voucher\ benefit\ plan|monthly\ quadball\ voucher\ benefits\ plan|free\ quadball\ voucher\ benefit\ plan|free\ quadball\ voucher\ benefits\ plan|quadball\ voucher\ benefit\ plan\ provided|quadball\ voucher\ benefits\ plan\ provided|quadball\ voucher\ benefit\ program\ provided|quadball\ voucher\ benefit\ package\ provided|our\ quadball\ voucher\ benefits|quadball\-voucher\ benefit\ for\ staff|quadball\-voucher\ benefits\ for\ staff|quadball\-voucher\ benefit\ for\ employees|quadball\-voucher\ benefit\ for\ team|quadball\-voucher\ benefit\ for\ all\ employees|quadball\-voucher\ benefit\ for\ all\ staff|quadball\ voucher\ benefit\ for\ contractors|quadball\ voucher\ benefits\ for\ contractors|quadball\ voucher\ benefit\ scheme|quadball\ voucher\ benefits\ scheme|a\ quadball\-voucher\-benefit|a\ quadball\-voucher\ benefit|a\ quadball\ voucher\-benefit|the\ quadball\-voucher\-benefit|the\ quadball\-voucher\ benefits|the\ quadball\ voucher\-benefits|the\ quadball\-voucher\-benefits|quadball\-voucher\ benefits\ programs|quadball\-voucher\-benefits\ programs|quadball\ voucher\-benefits\ programs|annual\ quadball\ voucher\ benefit|annual\ quadball\ voucher\ benefits|annual\ quadball\ voucher\ benefit\ program|annual\ quadball\ voucher\ benefit\ plan|quadball\ voucher\ benefit\ for\ interns|quadball\ voucher\ benefits\ for\ interns|quadball\ voucher\ benefit\ program\ for\ interns|generous\ quadball\ voucher\ benefit|generous\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ for\ you|quadball\ voucher\ benefits\ for\ you|with\ a\ quadball\ voucher\ benefit|with\ a\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ program\ for\ team|quadball\ voucher\ benefits\ program\ for\ team|quadball\ voucher\ benefit\ plan\ for\ team|quadball\ voucher\ benefits\ plan\ for\ team|quadball\ voucher\ benefit\ program\ for\ the\ team|quadball\ voucher\ benefit\ plan\ for\ the\ team|quadball\ voucher\ benefit\ program\ for\ our\ team|quadball\ voucher\ benefit\ plan\ for\ our\ team|quadball\ voucher\ benefit\ package\ for\ team|quadball\ voucher\ benefits\ package\ for\ team|quadball\ voucher\ benefit\ programs\ for\ team|quadball\ voucher\ benefit\ plans\ for\ team|quadball\ voucher\ benefit\ for\ new\ hires|quadball\ voucher\ benefits\ for\ new\ hires|quadball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ quadball\ voucher\ benefit|quarterly\ quadball\ voucher\ benefits|quarterly\ quadball\ voucher\ benefit\ program|quarterly\ quadball\ voucher\ benefit\ plan|quadball\ vouchers\ benefit|quadball\ vouchers\ benefits|quadball\ voucher\ benefit\ monthly|quadball\ voucher\ benefits\ monthly|wellness\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\.\.\.|quadball\ voucher\ benefit\ program\ for\ all\ employees|quadball\ voucher\ benefit\ plan\ for\ all\ staff|quadball\ voucher\ benefit\ package\ for\ employees|quadball\ voucher\ benefit\ program\ for\ contractors|quadball\ voucher\ benefit\ scheme\ for\ employees|quadball\ voucher\ benefit\ for\ all\ team\ members|quadball\ voucher\ benefit\ available\ for\ employees|quadball\ voucher\ benefit\ included\ for\ staff|quadball\ voucher\ benefit\ stipend|quadball\ voucher\ benefit\ of\ \$100|quadball\ voucher\ benefits\ program\ for\ all\ employees|quadball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ quadball\ voucher\ benefit|free\ monthly\ quadball\ voucher\ benefits|monthly\ free\ quadball\ voucher\ benefit|free\ weekly\ quadball\ voucher\ benefit|free\ annual\ quadball\ voucher\ benefit|free\ quarterly\ quadball\ voucher\ benefit|weekly\ quadball\ voucher\ benefit|weekly\ quadball\ voucher\ benefits|daily\ quadball\ voucher\ benefit|daily\ quadball\ voucher\ benefits|generous\ quadball\ voucher\ benefit\ program|generous\ quadball\ voucher\ benefits\ program|generous\ quadball\ voucher\ benefit\ plan|generous\ quadball\ voucher\ benefit\ package|monthly\ quadball\ voucher\ benefit\ package|monthly\ quadball\ voucher\ benefits\ package|annual\ quadball\ voucher\ benefit\ package|quarterly\ quadball\ voucher\ benefit\ package|weekly\ quadball\ voucher\ benefit\ package|monthly\ quadball\ voucher\ stipend\ benefit|quadball\ voucher\ benefit\ entitlement|quadball\ voucher\ benefits\ entitlement|quadball\ voucher\ benefit\ offer|quadball\ voucher\ benefits\ offer|quadball\ voucher\ benefit\ perk|quadball\ voucher\ benefits\ perk|quadball\ voucher\ benefit\ available\ for\ staff|quadball\ voucher\ benefit\ \(included\)|quadball\ voucher\ benefits\ \(included\)|free\ quadball\ voucher\ benefit\ for\ staff|free\ quadball\ voucher\ benefits\ for\ staff|free\ quadball\ voucher\ benefit\ for\ employees|free\ quadball\ voucher\ benefits\ for\ employees|free\ quadball\ voucher\ benefit\ for\ team|free\ quadball\ voucher\ benefit\ for\ all\ staff|free\ quadball\ voucher\ benefit\ for\ our\ staff|free\ quadball\ voucher\ benefit\ for\ our\ team|our\ quadball\ voucher\ benefit\ program|our\ quadball\ voucher\ benefits\ program|our\ quadball\ voucher\ benefit\ plan|our\ quadball\ voucher\ benefits\ plan|our\ quadball\ voucher\ benefit\ package|our\ quadball\ voucher\ benefits\ package|your\ quadball\ voucher\ benefit\ program|your\ quadball\ voucher\ benefit\ plan|quadball\ voucher\ benefit\ for\ remote\ staff|quadball\ voucher\ benefits\ for\ remote\ staff|quadball\ voucher\ benefit\ for\ remote\ employees|quadball\ voucher\ benefits\ for\ remote\ employees|quadball\ voucher\ benefit\ for\ remote\ team|quadball\ voucher\ benefit\ for\ remote\ workers|quadball\ voucher\ benefit\ for\ remote\ team\ members|remote\ quadball\ voucher\ benefit|remote\ quadball\ voucher\ benefits|remote\ quadball\ voucher\ benefit\ program|quadball\ voucher\ benefit\ for\ hybrid\ staff|quadball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\ for\ on\-site\ staff|staff\ quadball\ voucher\ benefit|staff\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ schemes|quadball\ voucher\ benefits\ schemes|quadball\ voucher\ benefit\ of\ \$50|quadball\ voucher\ benefits\ of\ \$50|quadball\ voucher\ benefit\ of\ \$25|quadball\ voucher\ benefit\ of\ \$200|monthly\ free\ quadball\ voucher\ benefits|free\ monthly\ quadball\ voucher\ benefit\ program|with\ quadball\ voucher\ benefits|with\ the\ quadball\ voucher\ benefit|with\ the\ quadball\ voucher\ benefits|our\ quadball\ voucher\ benefit\ for\ staff|our\ quadball\ voucher\ benefits\ for\ staff|our\ quadball\ voucher\ benefit\ for\ employees|our\ quadball\ voucher\ benefit\ for\ team|your\ quadball\ voucher\ benefit\ for\ staff|quadball\ voucher\ benefits\ provided|quadball\ voucher\ benefit\ provided\ for\ staff|weekly\ quadball\ voucher\ benefit\ program|weekly\ quadball\ voucher\ benefits\ program|weekly\ quadball\ voucher\ benefit\ plan|daily\ quadball\ voucher\ benefit\ program|quadball\ voucher\ benefit\ for\ part\-timers|quadball\ voucher\ benefits\ for\ part\-timers|quadball\ voucher\ benefit\ for\ part\-time\ staff|quadball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ quadball\ voucher\ benefit|complimentary\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ for\ vendors|quadball\ voucher\ benefits\ for\ vendors|quadball\ voucher\ benefit\ onsite|quadball\ voucher\ benefits\ onsite|quadball\ voucher\ benefit\ on\-site|quadball\ voucher\ benefit\ for\ seasonal\ staff|quadball\ voucher\ benefits\ for\ seasonal\ staff|quadball\ voucher\ benefit\ for\ temporary\ staff|quadball\ voucher\ benefits\ for\ temporary\ staff|quadball\ voucher\ benefit\ for\ contract\ staff|quadball\ voucher\ benefits\ for\ contract\ staff|quadball\ voucher\ benefits\ for\ on\-site\ staff|quadball\ voucher\ benefits\ for\ on\-site\ employees|quadball\ voucher\ benefits\ for\ hybrid\ staff|quadball\ voucher\ benefits\ for\ hybrid\ employees|quadball\ voucher\ benefit\ for\ hybrid\ team|quadball\ voucher\ benefits\ for\ hybrid\ team|quadball\ voucher\ benefits\ for\ remote\ workers|quadball\ voucher\ benefit\ for\ on\-site\ team|quadball\ voucher\ benefits\ for\ on\-site\ team|quadball\ voucher\ benefit\ for\ on\-site\ workers|quadball\ voucher\ benefits\ for\ on\-site\ workers|quadball\ voucher\ benefit\ included\ for\ everyone|quadball\ voucher\ benefits\ included\ for\ everyone|quadball\ voucher\ benefit\ \(free\)|quadball\ voucher\ benefits\ \(free\)|quadball\ voucher\ benefit\ for\ seasonal\ employees|quadball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ quadball\ voucher\ benefit|temporary\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\ for\ seasonal\ workers|quadball\ voucher\ benefits\ for\ seasonal\ workers|quadball\ voucher\ benefit\ for\ contract\ workers|quadball\ voucher\ benefits\ for\ contract\ workers|quadball\ voucher\ benefit\ for\ hybrid\ workers|quadball\ voucher\ benefits\ for\ hybrid\ workers|quadball\ voucher\ benefits\ for\ all\ workers|quadball\ voucher\ benefit\ options|quadball\ voucher\ benefits\ options|quadball\ voucher\ benefit\ option|quadball\ voucher\ benefit\ for\ volunteers|quadball\ voucher\ benefits\ for\ volunteers|quadball\ voucher\ benefits\?|quadball\ voucher\ benefits:|quadball\ voucher\ benefits\.|quadball\ voucher\ benefits!|quadball\ voucher\ benefits\)|quadball\ voucher\ benefit\ included\ for\ all|employees\ quadball\ voucher\ benefit|employees\ quadball\ voucher\ benefits|a\ quadball\ voucher\ benefit\ for\ employees|a\ quadball\ voucher\ benefit\ for\ staff|the\ quadball\ voucher\ benefit\ for\ employees|the\ quadball\ voucher\ benefit\ for\ staff|quadball\ voucher\ benefit\ for\ the\ whole\ team|quadball\ voucher\ benefits\ for\ the\ whole\ team|quadball\ voucher\ benefit\ for\ everybody|quadball\ voucher\ benefits\ for\ everybody|paid\ quadball\ voucher\ benefit|paid\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ reimbursement|quadball\ voucher\ benefits\ reimbursement|quadball\ voucher\ benefit\ for\ new\ staff|quadball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ quadball\ voucher\ benefit|includes\ generous\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\ for\ new\ employees|quadball\ voucher\ benefits\ for\ new\ employees|quadball\ voucher\ benefit\ for\ all|quadball\ voucher\ benefits\ for\ all|quadball\ voucher\ benefit\ for\ the\ staff|quadball\ voucher\ benefits\ for\ the\ staff|quadball\ voucher\ benefit\ for\ the\ employees|quadball\ voucher\ benefits\ for\ the\ employees|quadball\ voucher\ benefit\ for\ people|quadball\ voucher\ benefits\ for\ people|quadball\ voucher\ benefit\ for\ the\ office|quadball\ voucher\ benefits\ for\ the\ office|offers\ quadball\ voucher\ benefit|offers\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ at\ no\ cost|quadball\ voucher\ benefits\ at\ no\ cost|quadball\ voucher\ benefit\ annually|quadball\ voucher\ benefits\ annually|quadball\ voucher\ benefit\ yearly|quadball\ voucher\ benefits\ yearly|quadball\ voucher\ benefit\ for\ staff\ members|quadball\ voucher\ benefits\ for\ staff\ members|quadball\ voucher\ benefit\ of\ \$75|quadball\ voucher\ benefit\ of\ \$150|quadball\ voucher\ benefit\ of\ \$1000|yearly\ quadball\ voucher\ benefit|yearly\ quadball\ voucher\ benefits|we\ offer\ a\ quadball\ voucher\ benefit|we\ offer\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\ applies|quadball\ voucher\ benefits\ apply|quadball\ voucher\ benefit\ eligibility|quadball\ voucher\ benefits\ eligibility|quadball\ voucher\ benefit\ for\ freelancers|quadball\ voucher\ benefits\ for\ freelancers|quadball\ voucher\ benefit\ for\ gig\ workers|quadball\ voucher\ benefit\ for\ shift\ workers|quadball\ voucher\ benefit\ for\ night\ staff|quadball\ voucher\ benefit\ for\ weekend\ staff|quadball\ voucher\ benefit\ for\ hourly\ staff|quadball\ voucher\ benefit\ for\ managers|quadball\ voucher\ benefit\ for\ directors|quadball\ voucher\ benefit\ for\ drivers|quadball\ voucher\ benefit\ for\ nurses|quadball\ voucher\ benefit\ for\ trainees|quadball\ voucher\ benefit\ for\ part\-time\ workers|quadball\ voucher\ benefits\ for\ part\-time\ workers|quadball\ voucher\ benefit\ for\ full\-time\ workers|quadball\ voucher\ benefits\ for\ full\-time\ workers|quadball\ voucher\ benefit\ for\ our\ contractors|quadball\ voucher\ benefits\ for\ our\ contractors|quadball\ voucher\ benefit\ of\ \$250|quadball\ voucher\ benefit\ of\ \$300|quadball\ voucher\ benefit\ worth\ \$100|quadball\ voucher\ benefit\ worth\ \$500|quadball\ voucher\ benefit\ up\ to\ \$100|quadball\ voucher\ benefits\ up\ to\ \$100|quadball\ voucher\ benefit\ \(monthly\)|quadball\ voucher\ benefits\ \(monthly\)|quadball\ voucher\ benefit\ \(remote\)|quadball\ voucher\ benefit\ \(for\ employees\)|quadball\ voucher\ benefit\ subsidy|quadball\ voucher\ benefit\ discount|quadball\ voucher\ benefit\ voucher|subsidized\ quadball\ voucher\ benefit|subsidized\ quadball\ voucher\ benefits|company\ quadball\ voucher\ benefit|company\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ –\ program|quadball\ voucher\ benefit\ –\ included|quadball\ voucher\ benefit!!|quadball\ voucher\ benefits!!|quadball\ voucher\ benefit!\?|quadball\ voucher\ benefit\ for\ students|quadball\ voucher\ benefits\ for\ students|quadball\ voucher\ benefit\ for\ learners|quadball\ voucher\ benefits\ for\ learners|quadball\ voucher\ benefit\ for\ pupils|quadball\ voucher\ benefit\ for\ teachers|quadball\ voucher\ benefit\ for\ parents|quadball\ voucher\ benefit\ for\ graduates|quadball\ voucher\ benefit\ for\ alumni|quadball\ voucher\ benefit\ for\ a\ student|student\ quadball\ voucher\ benefit|student\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ credit|quadball\ voucher\ benefits\ credit|quadball\ voucher\ benefit\ credits|quadball\ voucher\ benefit\ worth\ \$250|quadball\ voucher\ benefits\ worth\ \$250|quadball\ voucher\ benefit\ worth\ \$50|quadball\ voucher\ benefit\ worth\ \$200|quadball\ voucher\ benefit\ worth\ \$75|quadball\ voucher\ benefit\ worth\ \$150|quadball\ voucher\ benefit\ of\ \$500|quadball\ voucher\ benefits\ of\ \$500|quadball\ voucher\ benefit\ up\ to\ \$250|quadball\ voucher\ benefits\ up\ to\ \$250|quadball\ voucher\ benefit\ allowance|quadball\ voucher\ benefits\ allowance|quadball\ voucher\ benefit\ cashback|quadball\ voucher\ benefit\ rebate|quadball\ voucher\ benefit\ refund|quadball\ voucher\ benefit\-programs|quadball\ voucher\ benefits\-programs|quadball\ voucher\ benefit\-plans|quadball\ voucher\ benefit\-packages|quadball\ voucher\ benefit–program|quadball\ voucher\ benefit–programs|quadball\ voucher\ benefit–plan|quadball\ voucher\ benefit–plans|quadball\ voucher\ benefit–package|quadball\ voucher\ benefit–packages|quadball\ voucher\ benefits–program|quadball\ voucher\ benefits–programs|quadball\ voucher\ benefit—program|quadball\ voucher\ benefit—programs|quadball\ voucher\ benefit—plan|quadball\ voucher\ benefit—package|quadball\ voucher\ benefit\ \(staff\)|quadball\ voucher\ benefits\ \(staff\)|quadball\ voucher\ benefit\ \(employees\)|quadball\ voucher\ benefit\ \(team\)|quadball\ voucher\ benefit\ \(all\ staff\)|quadball\ voucher\ benefit\ \(everyone\)|quadball\ voucher\ benefit\ \(for\ staff\)|no\ quadball\ voucher\ benefit|no\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ policy|quadball\ voucher\ benefits\ policy|quadball\ voucher\ benefit\ policies|quadball\ voucher\ benefits–plan|quadball\ voucher\ benefits–plans|quadball\ voucher\ benefits–package|quadball\ voucher\ benefits–packages|quadball\ voucher\ benefits—program|quadball\ voucher\ benefits—programs|quadball\ voucher\ benefits—plan|quadball\ voucher\ benefits—plans|quadball\ voucher\ benefits—package|quadball\ voucher\ benefits—packages|quadball\ voucher\ benefit—plans|quadball\ voucher\ benefit—packages|quadball\ voucher\ benefit\-perk|quadball\ voucher\ benefit\-perks|quadball\ voucher\ benefits\-perk|quadball\ voucher\ benefit\-scheme|quadball\ voucher\ benefit\-schemes|quadball\ voucher\ benefit\-option|quadball\ voucher\ benefit\-options|quadball\ voucher\ benefit\-policy|quadball\ voucher\ benefit\-policies|quadball\ voucher\ benefit\-entitlement|quadball\ voucher\ benefit\-reimbursement|quadball\ voucher\ benefit\-stipend|quadball\ voucher\ benefit\-allowance|a\ quadball\ voucher\ benefit\ plan|a\ quadball\ voucher\ benefit\ plans|a\ quadball\ voucher\ benefit\ package|a\ quadball\ voucher\ benefit\ packages|a\ quadball\ voucher\ benefits\ plan|a\ quadball\ voucher\ benefits\ package|a\ quadball\ voucher\ benefit\ perk|a\ quadball\ voucher\ benefit\ scheme|a\ quadball\ voucher\ benefit\ policy|the\ quadball\ voucher\ benefit\ plan|the\ quadball\ voucher\ benefit\ package|the\ quadball\ voucher\ benefits\ plan|the\ quadball\ voucher\ benefits\ package|the\ quadball\ voucher\ benefit\ perk|the\ quadball\ voucher\ benefit\ scheme|quadball\ voucher\ benefit\ today|quadball\ voucher\ benefits\ today|quadball\ voucher\ benefit\ now|quadball\ voucher\ benefits\ now|quadball\ voucher\ benefit\ plan\ today|quadball\ voucher\ benefit\ program\ today|quadball\ voucher\ benefit\ of\ \$400|quadball\ voucher\ benefits\ of\ \$400|quadball\ voucher\ benefit\ worth\ \$400|quadball\ voucher\ benefits\ worth\ \$400|quadball\ voucher\ benefit\ up\ to\ \$400|quadball\ voucher\ benefits\ up\ to\ \$400|quadball\ voucher\ benefit\ of\ \$600|quadball\ voucher\ benefits\ of\ \$600|quadball\ voucher\ benefit\ worth\ \$600|quadball\ voucher\ benefits\ worth\ \$600|quadball\ voucher\ benefit\ up\ to\ \$600|quadball\ voucher\ benefits\ up\ to\ \$600|quadball\ voucher\ benefit\ of\ \$800|quadball\ voucher\ benefits\ of\ \$800|quadball\ voucher\ benefit\ worth\ \$800|quadball\ voucher\ benefits\ worth\ \$800|quadball\ voucher\ benefit\ up\ to\ \$800|quadball\ voucher\ benefits\ up\ to\ \$800|quadball\ voucher\ benefit\ for\ dads|quadball\ voucher\ benefits\ for\ dads|quadball\ voucher\ benefit\ for\ fathers|quadball\ voucher\ benefits\ for\ fathers|quadball\ voucher\ benefits\ for\ parents|quadball\ voucher\ benefit\ for\ crew|quadball\ voucher\ benefits\ for\ crew|quadball\ voucher\ benefit\ for\ aides|quadball\ voucher\ benefits\ for\ aides|quadball\ voucher\ benefit\ for\ temps|quadball\ voucher\ benefits\ for\ temps|quadball\ voucher\ benefit\ for\ helpers|quadball\ voucher\ benefits\ for\ helpers|quadball\ voucher\ benefit\ for\ apprentices|quadball\ voucher\ benefits\ for\ apprentices|quadball\ voucher\ benefit\ for\ applicants|quadball\ voucher\ benefits\ for\ applicants|quadball\ voucher\ benefit\ for\ candidates|quadball\ voucher\ benefits\ for\ candidates|quadball\ voucher\ benefit\ for\ executives|quadball\ voucher\ benefits\ for\ executives|quadball\ voucher\ benefit\ bonus|quadball\ voucher\ benefits\ bonus|quadball\ voucher\ benefit\ grant|quadball\ voucher\ benefits\ grant|quadball\ voucher\ benefit\ points|quadball\ voucher\ benefits\ points|quadball\ voucher\ benefit\ reward|quadball\ voucher\ benefits\ reward|quadball\ voucher\ benefit\ coverage|quadball\ voucher\ benefits\ coverage|quadball\ voucher\ benefit\ fund|quadball\ voucher\ benefits\ fund|quadball\ voucher\ benefit\ support|quadball\ voucher\ benefits\ support|additional\ quadball\ voucher\ benefit|additional\ quadball\ voucher\ benefits|extra\ quadball\ voucher\ benefit|extra\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ \$400|quadball\ voucher\ benefits\ \$400|quadball\ voucher\ benefit\ \$600|quadball\ voucher\ benefits\ \$600|quadball\ voucher\ benefit\ \$800|quadball\ voucher\ benefits\ \$800|quadball\ voucher\ benefit\ \$900|quadball\ voucher\ benefits\ \$900|quadball\ voucher\ benefit\ of\ \$900|quadball\ voucher\ benefits\ of\ \$900|quadball\ voucher\ benefit\ worth\ \$900|quadball\ voucher\ benefits\ worth\ \$900|quadball\ voucher\ benefit\ up\ to\ \$900|quadball\ voucher\ benefits\ up\ to\ \$900|quadball\ voucher\ benefit\ for\ moms|quadball\ voucher\ benefits\ for\ moms|quadball\ voucher\ benefit\ for\ mothers|quadball\ voucher\ benefits\ for\ mothers|quadball\ voucher\ benefit\ for\ kids|quadball\ voucher\ benefits\ for\ kids|quadball\ voucher\ benefit\ for\ children|quadball\ voucher\ benefits\ for\ children|quadball\ voucher\ benefit\ for\ seniors|quadball\ voucher\ benefits\ for\ seniors|quadball\ voucher\ benefit\ for\ retirees|quadball\ voucher\ benefits\ for\ retirees|quadball\ voucher\ benefit\ for\ veterans|quadball\ voucher\ benefits\ for\ veterans|quadball\ voucher\ benefit\ for\ spouses|quadball\ voucher\ benefits\ for\ spouses|quadball\ voucher\ benefit\ for\ partners|quadball\ voucher\ benefits\ for\ partners|quadball\ voucher\ benefit\ for\ families|quadball\ voucher\ benefits\ for\ families|quadball\ voucher\ benefit\ for\ dependents|quadball\ voucher\ benefits\ for\ dependents|quadball\ voucher\ benefit\ card|quadball\ voucher\ benefits\ card|quadball\ voucher\ benefit\ pass|quadball\ voucher\ benefits\ pass|quadball\ voucher\ benefit\ access|quadball\ voucher\ benefits\ access|quadball\ voucher\ benefit\ entry|quadball\ voucher\ benefits\ entry|quadball\ voucher\ benefit\ \$1000|quadball\ voucher\ benefits\ \$1000|quadball\ voucher\ benefit\ worth\ \$1000|quadball\ voucher\ benefits\ worth\ \$1000|quadball\ voucher\ benefit\ up\ to\ \$1000|quadball\ voucher\ benefits\ up\ to\ \$1000|quadball\ voucher\ benefit\ \$125|quadball\ voucher\ benefits\ \$125|quadball\ voucher\ benefit\ \$175|quadball\ voucher\ benefits\ \$175|quadball\ voucher\ benefit\ for\ grandparents|quadball\ voucher\ benefits\ for\ grandparents|quadball\ voucher\ benefit\ for\ toddlers|quadball\ voucher\ benefits\ for\ toddlers|quadball\ voucher\ benefit\ for\ infants|quadball\ voucher\ benefits\ for\ infants|quadball\ voucher\ benefit\ for\ babies|quadball\ voucher\ benefits\ for\ babies|quadball\ voucher\ benefit\ for\ teens|quadball\ voucher\ benefits\ for\ teens|quadball\ voucher\ benefit\ for\ teenagers|quadball\ voucher\ benefits\ for\ teenagers|quadball\ voucher\ benefit\ for\ adults|quadball\ voucher\ benefits\ for\ adults|quadball\ voucher\ benefit\ for\ women|quadball\ voucher\ benefits\ for\ women|quadball\ voucher\ benefit\ for\ men|quadball\ voucher\ benefits\ for\ men|quadball\ voucher\ benefit\ for\ girls|quadball\ voucher\ benefits\ for\ girls|quadball\ voucher\ benefit\ for\ boys|quadball\ voucher\ benefits\ for\ boys|quadball\ voucher\ benefit\ ticket|quadball\ voucher\ benefits\ ticket|quadball\ voucher\ benefits\ voucher|quadball\ voucher\ benefit\ membership|quadball\ voucher\ benefits\ membership|quadball\ voucher\ benefit\ subscription|quadball\ voucher\ benefits\ subscription|quadball\ voucher\ benefit\ \$1500|quadball\ voucher\ benefits\ \$1500|quadball\ voucher\ benefit\ worth\ \$1500|quadball\ voucher\ benefits\ worth\ \$1500|quadball\ voucher\ benefit\ up\ to\ \$1500|quadball\ voucher\ benefits\ up\ to\ \$1500|quadball\ voucher\ benefit\ \$225|quadball\ voucher\ benefits\ \$225|quadball\ voucher\ benefit\ \$275|quadball\ voucher\ benefits\ \$275|quadball\ voucher\ benefit\ is\ included|quadball\ voucher\ benefits\ are\ included|quadball\ voucher\ benefit\ is\ provided|quadball\ voucher\ benefits\ are\ provided|quadball\ voucher\ benefit\ \-\ included|quadball\ voucher\ benefits\ \-\ included|quadball\ voucher\ benefit\ \-\ provided|quadball\ voucher\ benefits\ \-\ provided|a\ monthly\ quadball\ voucher\ benefit|a\ monthly\ quadball\ voucher\ benefits|the\ monthly\ quadball\ voucher\ benefit|quadball\ voucher\ benefit\ per\ month|quadball\ voucher\ benefits\ per\ month|quadball\ voucher\ benefit\ per\ year|quadball\ voucher\ benefits\ per\ year|quadball\ voucher\ benefit\ \(worth\ \$100\)|quadball\ voucher\ benefits\ \(worth\ \$100\)|quadball\ voucher\ benefit\ \&\ more|quadball\ voucher\ benefits\ \&\ more|quadball\ voucher\ benefit\ from\ day\ one|quadball\ voucher\ benefits\ from\ day\ one|quadball\ voucher\ benefit\ for\ every\ employee|quadball\ voucher\ benefits\ for\ every\ employee|quadball\ voucher\ benefit\ for\ each\ employee|quadball\ voucher\ benefits\ for\ each\ employee|quadball\ voucher\ benefit\ for\ every\ worker|quadball\ voucher\ benefits\ for\ every\ worker|quadball\ voucher\ benefit\ for\ each\ worker|quadball\ voucher\ benefits\ for\ each\ worker|quadball\ voucher\ benefit\ for\ employee|quadball\ voucher\ benefits\ for\ employee|quadball\ voucher\ benefit\ for\ worker|quadball\ voucher\ benefits\ for\ worker|quadball\ voucher\ benefit\ for\ all\ the\ staff|quadball\ voucher\ benefits\ for\ all\ the\ staff|quadball\ voucher\ benefit\ for\ all\ the\ employees|quadball\ voucher\ benefits\ for\ all\ the\ employees|quadball\ voucher\ benefit\ perks|quadball\ voucher\ benefits\ perks|quadball\ voucher\ benefit\ weekly|quadball\ voucher\ benefits\ weekly|quadball\ voucher\ benefit\ \$700|quadball\ voucher\ benefits\ \$700|quadball\ voucher\ benefit\ \$500|quadball\ voucher\ benefits\ \$500|quadball\ voucher\ benefit\ worth\ \$950|quadball\ voucher\ benefits\ worth\ \$950|quadball\ voucher\ benefit\ worth\ \$700|quadball\ voucher\ benefits\ worth\ \$700|quadball\ voucher\ benefit\ up\ to\ \$700|quadball\ voucher\ benefits\ up\ to\ \$700|quadball\ voucher\ benefit\ for\ sons|quadball\ voucher\ benefits\ for\ sons|quadball\ voucher\ benefit\ for\ daughters|quadball\ voucher\ benefits\ for\ daughters|quadball\ voucher\ benefit\ for\ siblings|quadball\ voucher\ benefits\ for\ siblings|quadball\ voucher\ benefit\ for\ brothers|quadball\ voucher\ benefits\ for\ brothers|quadball\ voucher\ benefit\ for\ sisters|quadball\ voucher\ benefits\ for\ sisters|quadball\ voucher\ benefit\ for\ husbands|quadball\ voucher\ benefits\ for\ husbands|quadball\ voucher\ benefit\ for\ wives|quadball\ voucher\ benefits\ for\ wives|quadball\ voucher\ benefit\ for\ grandchildren|quadball\ voucher\ benefits\ for\ grandchildren|quadball\ voucher\ benefit\ for\ nieces|quadball\ voucher\ benefits\ for\ nieces|quadball\ voucher\ benefit\ for\ nephews|quadball\ voucher\ benefits\ for\ nephews|quadball\ voucher\ benefit\ for\ uncles|quadball\ voucher\ benefits\ for\ uncles|quadball\ voucher\ benefit\ for\ aunts|quadball\ voucher\ benefits\ for\ aunts|quadball\ voucher\ benefit\ for\ cousins|quadball\ voucher\ benefits\ for\ cousins|quadball\ voucher\ benefit\ wallet|quadball\ voucher\ benefits\ wallet|quadball\ voucher\ benefit\ gift|quadball\ voucher\ benefits\ gift|quadball\ voucher\ benefit\ coupon|quadball\ voucher\ benefits\ coupon|quadball\ voucher\ benefit\ deal|quadball\ voucher\ benefits\ deal|quadball\ voucher\ benefit\ credit\ card|quadball\ voucher\ benefits\ credit\ card|quadball\ voucher\ benefit\ gift\ card|quadball\ voucher\ benefits\ gift\ card|quadball\ voucher\ benefit\ \$2000|quadball\ voucher\ benefits\ \$2000|quadball\ voucher\ benefit\ worth\ \$2000|quadball\ voucher\ benefits\ worth\ \$2000|quadball\ voucher\ benefit\ up\ to\ \$2000|quadball\ voucher\ benefits\ up\ to\ \$2000|quadball\ voucher\ benefit\ \$325|quadball\ voucher\ benefits\ \$325|quadball\ voucher\ benefit\ \$375|quadball\ voucher\ benefits\ \$375|quadball\ voucher\ benefit…|quadball\ voucher\ benefits…|quadball\ voucher\ benefit\ …|quadball\ voucher\ benefits\ …|quadball\ voucher\ benefit\-|quadball\ voucher\ benefits\-|quadball\ voucher\ benefit\ \-|quadball\ voucher\ benefits\ \-|quadball\ voucher\ benefit–|quadball\ voucher\ benefits–|quadball\ voucher\ benefit—|quadball\ voucher\ benefits—|quadball\ voucher\ benefit\ wallet\ for\ employees|quadball\ voucher\ benefits\ wallet\ for\ employees|quadball\ voucher\ benefit\ wallet\ for\ staff|quadball\ voucher\ benefits\ wallet\ for\ staff|quadball\ voucher\ benefit\ for\ in\-laws|quadball\ voucher\ benefits\ for\ in\-laws|quadball\ voucher\ benefit\ for\ stepchildren|quadball\ voucher\ benefits\ for\ stepchildren|quadball\ voucher\ benefit\ for\ stepkids|quadball\ voucher\ benefits\ for\ stepkids|quadball\ voucher\ benefit\ for\ foster\ children|quadball\ voucher\ benefits\ for\ foster\ children|quadball\ voucher\ benefit\ for\ adopted\ children|quadball\ voucher\ benefits\ for\ adopted\ children|quadball\ voucher\ benefit\ for\ godchildren|quadball\ voucher\ benefits\ for\ godchildren|quadball\ voucher\ benefit\ for\ grandsons|quadball\ voucher\ benefits\ for\ grandsons|quadball\ voucher\ benefit\ for\ granddaughters|quadball\ voucher\ benefits\ for\ granddaughters|quadball\ voucher\ benefit\ for\ great\-grandchildren|quadball\ voucher\ benefits\ for\ great\-grandchildren|quadball\ voucher\ benefit\ for\ parents\-in\-law|quadball\ voucher\ benefits\ for\ parents\-in\-law|quadball\ voucher\ benefit\ for\ mothers\-in\-law|quadball\ voucher\ benefits\ for\ mothers\-in\-law|quadball\ voucher\ benefit\ for\ fathers\-in\-law|quadball\ voucher\ benefits\ for\ fathers\-in\-law|quadball\ voucher\ benefit\ for\ sisters\-in\-law|quadball\ voucher\ benefits\ for\ sisters\-in\-law|quadball\ voucher\ benefit\ for\ brothers\-in\-law|quadball\ voucher\ benefits\ for\ brothers\-in\-law|quadball\ voucher\ benefit\ check|quadball\ voucher\ benefits\ check|quadball\ voucher\ benefit\ payout|quadball\ voucher\ benefits\ payout|quadball\ voucher\ benefit\ app|quadball\ voucher\ benefits\ app|quadball\ voucher\ benefit\ portal|quadball\ voucher\ benefits\ portal|quadball\ voucher\ benefit\ account|quadball\ voucher\ benefits\ account|quadball\ voucher\ benefit\ balance|quadball\ voucher\ benefits\ balance|quadball\ voucher\ benefit\ \$2500|quadball\ voucher\ benefits\ \$2500|quadball\ voucher\ benefit\ worth\ \$2500|quadball\ voucher\ benefits\ worth\ \$2500|quadball\ voucher\ benefit\ up\ to\ \$2500|quadball\ voucher\ benefits\ up\ to\ \$2500|quadball\ voucher\ benefit\ \$100|quadball\ voucher\ benefits\ \$100|quadball\ voucher\ benefit\ \$425|quadball\ voucher\ benefits\ \$425|quadball\ voucher\ benefit\ \$475|quadball\ voucher\ benefits\ \$475|quadball\ voucher\ benefit\ each\ month|quadball\ voucher\ benefits\ each\ month|quadball\ voucher\ benefit\ every\ month|quadball\ voucher\ benefits\ every\ month|quadball\ voucher\ benefit\ each\ year|quadball\ voucher\ benefits\ each\ year|quadball\ voucher\ benefit\ every\ year|quadball\ voucher\ benefits\ every\ year|quadball\ voucher\ benefit\ each\ week|quadball\ voucher\ benefits\ each\ week|quadball\ voucher\ benefit\ every\ week|quadball\ voucher\ benefits\ every\ week|quadball\ voucher\ benefit\ each\ day|quadball\ voucher\ benefits\ each\ day|quadball\ voucher\ benefit\ every\ day|quadball\ voucher\ benefits\ every\ day|quadball\ voucher\ benefit\ per\ week|quadball\ voucher\ benefits\ per\ week|quadball\ voucher\ benefit\ per\ day|quadball\ voucher\ benefits\ per\ day|quadball\ voucher\ benefit;|quadball\ voucher\ benefits;|quadball\ voucher\ benefit,|quadball\ voucher\ benefits,|quadball\ voucher\ benefit\ check\ for\ employees|quadball\ voucher\ benefits\ check\ for\ employees|quadball\ voucher\ benefit\ account\ for\ staff|quadball\ voucher\ benefits\ account\ for\ staff|free\ quadball\ voucher\ benefits\ for\ all\ staff|free\ quadball\ voucher\ benefit\ for\ all\ employees|free\ quadball\ voucher\ benefits\ for\ all\ employees|free\ quadball\ voucher\ benefits\ for\ team|free\ quadball\ voucher\ benefit\ for\ volunteers|free\ quadball\ voucher\ benefits\ for\ volunteers|free\ quadball\ voucher\ benefit\ for\ workers|free\ quadball\ voucher\ benefits\ for\ workers|free\ quadball\ voucher\ benefit\ for\ everyone|free\ quadball\ voucher\ benefits\ for\ everyone|free\ quadball\ voucher\ benefit\ for\ team\ members|free\ quadball\ voucher\ benefits\ for\ team\ members|free\ quadball\ voucher\ benefit\ for\ colleagues|free\ quadball\ voucher\ benefits\ for\ colleagues|includes\ quadball\ voucher\ benefit\ for\ staff|includes\ quadball\ voucher\ benefits\ for\ staff|includes\ quadball\ voucher\ benefit\ for\ employees|includes\ quadball\ voucher\ benefits\ for\ employees|includes\ quadball\ voucher\ benefit\ for\ all\ staff|includes\ quadball\ voucher\ benefits\ for\ all\ staff|includes\ quadball\ voucher\ benefit\ for\ all\ employees|includes\ quadball\ voucher\ benefits\ for\ all\ employees|includes\ quadball\ voucher\ benefit\ for\ team|includes\ quadball\ voucher\ benefits\ for\ team|includes\ quadball\ voucher\ benefit\ for\ volunteers|includes\ quadball\ voucher\ benefits\ for\ volunteers|includes\ quadball\ voucher\ benefit\ for\ workers|includes\ quadball\ voucher\ benefits\ for\ workers|includes\ quadball\ voucher\ benefit\ for\ everyone|includes\ quadball\ voucher\ benefits\ for\ everyone|includes\ quadball\ voucher\ benefit\ for\ team\ members|includes\ quadball\ voucher\ benefits\ for\ team\ members|includes\ quadball\ voucher\ benefit\ for\ colleagues|includes\ quadball\ voucher\ benefits\ for\ colleagues|with\ quadball\ voucher\ benefit\ for\ staff|with\ quadball\ voucher\ benefits\ for\ staff|with\ quadball\ voucher\ benefit\ for\ employees|with\ quadball\ voucher\ benefits\ for\ employees|with\ quadball\ voucher\ benefit\ for\ all\ staff|with\ quadball\ voucher\ benefits\ for\ all\ staff|with\ quadball\ voucher\ benefit\ for\ all\ employees|with\ quadball\ voucher\ benefits\ for\ all\ employees|with\ quadball\ voucher\ benefit\ for\ team|with\ quadball\ voucher\ benefits\ for\ team|with\ quadball\ voucher\ benefit\ for\ volunteers|with\ quadball\ voucher\ benefits\ for\ volunteers|with\ quadball\ voucher\ benefit\ for\ workers|with\ quadball\ voucher\ benefits\ for\ workers|with\ quadball\ voucher\ benefit\ for\ everyone|with\ quadball\ voucher\ benefits\ for\ everyone|with\ quadball\ voucher\ benefit\ for\ team\ members|with\ quadball\ voucher\ benefits\ for\ team\ members|with\ quadball\ voucher\ benefit\ for\ colleagues|with\ quadball\ voucher\ benefits\ for\ colleagues|our\ quadball\ voucher\ benefits\ for\ employees|our\ quadball\ voucher\ benefit\ for\ all\ staff|our\ quadball\ voucher\ benefits\ for\ all\ staff|our\ quadball\ voucher\ benefit\ for\ all\ employees|our\ quadball\ voucher\ benefits\ for\ all\ employees|our\ quadball\ voucher\ benefits\ for\ team|our\ quadball\ voucher\ benefit\ for\ volunteers|our\ quadball\ voucher\ benefits\ for\ volunteers|our\ quadball\ voucher\ benefit\ for\ workers|our\ quadball\ voucher\ benefits\ for\ workers|our\ quadball\ voucher\ benefit\ for\ everyone|our\ quadball\ voucher\ benefits\ for\ everyone|our\ quadball\ voucher\ benefit\ for\ team\ members|our\ quadball\ voucher\ benefits\ for\ team\ members|our\ quadball\ voucher\ benefit\ for\ colleagues|our\ quadball\ voucher\ benefits\ for\ colleagues|your\ quadball\ voucher\ benefits\ for\ staff|your\ quadball\ voucher\ benefit\ for\ employees|your\ quadball\ voucher\ benefits\ for\ employees|your\ quadball\ voucher\ benefit\ for\ all\ staff|your\ quadball\ voucher\ benefits\ for\ all\ staff|your\ quadball\ voucher\ benefit\ for\ all\ employees|your\ quadball\ voucher\ benefits\ for\ all\ employees|your\ quadball\ voucher\ benefit\ for\ team|your\ quadball\ voucher\ benefits\ for\ team|your\ quadball\ voucher\ benefit\ for\ volunteers|your\ quadball\ voucher\ benefits\ for\ volunteers|your\ quadball\ voucher\ benefit\ for\ workers|your\ quadball\ voucher\ benefits\ for\ workers|your\ quadball\ voucher\ benefit\ for\ everyone|your\ quadball\ voucher\ benefits\ for\ everyone|your\ quadball\ voucher\ benefit\ for\ team\ members|your\ quadball\ voucher\ benefits\ for\ team\ members|your\ quadball\ voucher\ benefit\ for\ colleagues|your\ quadball\ voucher\ benefits\ for\ colleagues|quadball\ voucher\ benefit\ for\ widows|quadball\ voucher\ benefits\ for\ widows|quadball\ voucher\ benefit\ for\ widowers|quadball\ voucher\ benefits\ for\ widowers|quadball\ voucher\ benefit\ for\ orphans|quadball\ voucher\ benefits\ for\ orphans|quadball\ voucher\ benefit\ for\ foster\ parents|quadball\ voucher\ benefits\ for\ foster\ parents|quadball\ voucher\ benefit\ for\ single\ parents|quadball\ voucher\ benefits\ for\ single\ parents|quadball\ voucher\ benefit\ for\ new\ parents|quadball\ voucher\ benefits\ for\ new\ parents|quadball\ voucher\ benefit\ for\ expecting\ mothers|quadball\ voucher\ benefits\ for\ expecting\ mothers|quadball\ voucher\ benefit\ for\ pregnant\ women|quadball\ voucher\ benefits\ for\ pregnant\ women|quadball\ voucher\ benefit\ helpline|quadball\ voucher\ benefits\ helpline|quadball\ voucher\ benefit\ hotline|quadball\ voucher\ benefits\ hotline|quadball\ voucher\ benefit\ center|quadball\ voucher\ benefits\ center|quadball\ voucher\ benefit\ centre|quadball\ voucher\ benefits\ centre|quadball\ voucher\ benefit\ office|quadball\ voucher\ benefits\ office|quadball\ voucher\ benefit\ desk|quadball\ voucher\ benefits\ desk|quadball\ voucher\ benefit\ line|quadball\ voucher\ benefits\ line|quadball\ voucher\ benefit\ \$3000|quadball\ voucher\ benefits\ \$3000|quadball\ voucher\ benefit\ worth\ \$3000|quadball\ voucher\ benefits\ worth\ \$3000|quadball\ voucher\ benefit\ up\ to\ \$3000|quadball\ voucher\ benefits\ up\ to\ \$3000|quadball\ voucher\ benefit\ \$525|quadball\ voucher\ benefits\ \$525|quadball\ voucher\ benefit\ \$575|quadball\ voucher\ benefits\ \$575|quadball\ voucher\ benefit\ twice\ a\ month|quadball\ voucher\ benefits\ twice\ a\ month|quadball\ voucher\ benefit\ twice\ a\ year|quadball\ voucher\ benefits\ twice\ a\ year|quadball\ voucher\ benefit\ once\ a\ month|quadball\ voucher\ benefits\ once\ a\ month|quadball\ voucher\ benefit\ once\ a\ year|quadball\ voucher\ benefits\ once\ a\ year|quadball\ voucher\ benefit\.\.|quadball\ voucher\ benefits\.\.|free\ quadball\-voucher\ benefit|free\ quadball\-voucher\ benefits|includes\ quadball\-voucher\ benefit|includes\ quadball\-voucher\ benefits|with\ quadball\-voucher\ benefit|with\ quadball\-voucher\ benefits|our\ quadball\-voucher\ benefit|our\ quadball\-voucher\ benefits|your\ quadball\-voucher\ benefit|your\ quadball\-voucher\ benefits|a\ quadball\-voucher\ benefits|the\ quadball\-voucher\ benefit|monthly\ quadball\-voucher\ benefit|monthly\ quadball\-voucher\ benefits|annual\ quadball\-voucher\ benefit|annual\ quadball\-voucher\ benefits|generous\ quadball\-voucher\ benefit|generous\ quadball\-voucher\ benefits|paid\ quadball\-voucher\ benefit|paid\ quadball\-voucher\ benefits|quadball\-voucher\ benefits\ for\ employees|quadball\-voucher\ benefits\ for\ all\ staff|quadball\-voucher\ benefits\ for\ all\ employees|quadball\-voucher\ benefits\ for\ team|quadball\-voucher\ benefit\ for\ volunteers|quadball\-voucher\ benefits\ for\ volunteers|quadball\-voucher\ benefit\ for\ workers|quadball\-voucher\ benefits\ for\ workers|quadball\-voucher\ benefit\ for\ everyone|quadball\-voucher\ benefits\ for\ everyone|quadball\-voucher\ benefit\ for\ team\ members|quadball\-voucher\ benefits\ for\ team\ members|quadball\-voucher\ benefit\ for\ colleagues|quadball\-voucher\ benefits\ for\ colleagues|quadball\-voucher\ benefit\ for\ contractors|quadball\-voucher\ benefits\ for\ contractors|quadball\-voucher\ benefit\ for\ interns|quadball\-voucher\ benefits\ for\ interns|quadball\-voucher\ benefit\ package|quadball\-voucher\ benefits\ package|quadball\-voucher\ benefit\ scheme|quadball\-voucher\ benefits\ scheme|quadball\-voucher\ benefit\ policy|quadball\-voucher\ benefits\ policy|quadball\-voucher\ benefit\ perk|quadball\-voucher\ benefits\ perk|quadball\-voucher\ benefit\ options|quadball\-voucher\ benefits\ options|quadball\ voucher\ benefit\ \$3500|quadball\ voucher\ benefits\ \$3500|quadball\ voucher\ benefit\ worth\ \$3500|quadball\ voucher\ benefits\ worth\ \$3500|quadball\ voucher\ benefit\ up\ to\ \$3500|quadball\ voucher\ benefits\ up\ to\ \$3500|quadball\ voucher\ benefit\ \$625|quadball\ voucher\ benefits\ \$625|quadball\ voucher\ benefit\ \$675|quadball\ voucher\ benefits\ \$675|quadball\ voucher\ benefit\ for\ stepparents|quadball\ voucher\ benefits\ for\ stepparents|quadball\ voucher\ benefit\ for\ stepmothers|quadball\ voucher\ benefits\ for\ stepmothers|quadball\ voucher\ benefit\ for\ stepfathers|quadball\ voucher\ benefits\ for\ stepfathers|quadball\ voucher\ benefit\ for\ godparents|quadball\ voucher\ benefits\ for\ godparents|quadball\ voucher\ benefit\ for\ godmothers|quadball\ voucher\ benefits\ for\ godmothers|quadball\ voucher\ benefit\ for\ godfathers|quadball\ voucher\ benefits\ for\ godfathers|quadball\ voucher\ benefit\ for\ boyfriends|quadball\ voucher\ benefits\ for\ boyfriends|quadball\ voucher\ benefit\ for\ girlfriends|quadball\ voucher\ benefits\ for\ girlfriends|quadball\ voucher\ benefit\ marketplace|quadball\ voucher\ benefits\ marketplace|quadball\ voucher\ benefit\ store|quadball\ voucher\ benefits\ store|quadball\ voucher\ benefit\ shop|quadball\ voucher\ benefits\ shop|quadball\ voucher\ benefit\ catalog|quadball\ voucher\ benefits\ catalog|quadball\ voucher\ benefit\ catalogue|quadball\ voucher\ benefits\ catalogue|quadball\ voucher\ benefit\ directory|quadball\ voucher\ benefits\ directory|quadball\ voucher\ benefit\ guide|quadball\ voucher\ benefits\ guide|quadball\ voucher\ benefit\ handbook|quadball\ voucher\ benefits\ handbook|quadball\ voucher\ benefit\ every\ other\ month|quadball\ voucher\ benefits\ every\ other\ month|quadball\ voucher\ benefit\ every\ other\ year|quadball\ voucher\ benefits\ every\ other\ year|quadball\ voucher\ benefit\ every\ other\ week|quadball\ voucher\ benefits\ every\ other\ week|quadball\ voucher\ benefit\ twice\ weekly|quadball\ voucher\ benefits\ twice\ weekly|quadball\ voucher\ benefit\ twice\ monthly|quadball\ voucher\ benefits\ twice\ monthly|quadball\ voucher\ benefit\ twice\ yearly|quadball\ voucher\ benefits\ twice\ yearly|quadball\ voucher\ benefit\ once\ weekly|quadball\ voucher\ benefits\ once\ weekly|quadball\ voucher\ benefits\.\.\.|"quadball\ voucher\ benefit"|"quadball\ voucher\ benefits"|'quadball\ voucher\ benefit'|'quadball\ voucher\ benefits'|“quadball\ voucher\ benefit”|“quadball\ voucher\ benefits”|‘quadball\ voucher\ benefit’|‘quadball\ voucher\ benefits’|\[quadball\ voucher\ benefit\]|\[quadball\ voucher\ benefits\]|\{quadball\ voucher\ benefit\}|\{quadball\ voucher\ benefits\}|«quadball\ voucher\ benefit»|«quadball\ voucher\ benefits»|\(quadball\ voucher\ benefit|\(quadball\ voucher\ benefits|\[quadball\ voucher\ benefit|\[quadball\ voucher\ benefits|quadball​\ voucher\ benefit|quadball​\ voucher\ benefits|quadball\ voucher\ bene​fit|quadball\ voucher\ bene​fits|quadball‌\ voucher\ benefit|quadball‌\ voucher\ benefits|quadball\ voucher\ bene‌fit|quadball\ voucher\ bene‌fits|quadball‍\ voucher\ benefit|quadball‍\ voucher\ benefits|quadball\ voucher\ bene‍fit|quadball\ voucher\ bene‍fits|quadball­\ voucher\ benefit|quadball­\ voucher\ benefits|quadball\ voucher\ bene­fit|quadball\ voucher\ bene­fits|quadball⁠\ voucher\ benefit|quadball⁠\ voucher\ benefits|quadball\ voucher\ bene⁠fit|quadball\ voucher\ bene⁠fits|quadball﻿\ voucher\ benefit|quadball﻿\ voucher\ benefits|quadball\ voucher\ bene﻿fit|quadball\ voucher\ bene﻿fits|quadball\ voucher\ benefit\ \&\ perks|quadball\ voucher\ benefits\ \&\ perks|quadball\ voucher\ benefit\ \+\ perks|quadball\ voucher\ benefits\ \+\ perks|quadball\ voucher\ benefit\ \&\ benefits|quadball\ voucher\ benefits\ \&\ benefits|quadball\ voucher\ benefit\ \+\ benefits|quadball\ voucher\ benefits\ \+\ benefits|quadball\ voucher\ benefit\ \&\ extras|quadball\ voucher\ benefits\ \&\ extras|quadball\ voucher\ benefit\ \+\ extras|quadball\ voucher\ benefits\ \+\ extras|plus\ quadball\ voucher\ benefit|plus\ quadball\ voucher\ benefits|plus\ quadball\ voucher\ benefit\ program|plus\ quadball\ voucher\ benefits\ program|also\ quadball\ voucher\ benefit|also\ quadball\ voucher\ benefits|also\ quadball\ voucher\ benefit\ program|also\ quadball\ voucher\ benefits\ program|our\ quadball\ voucher\ benefit\ scheme|our\ quadball\ voucher\ benefits\ scheme|our\ quadball\ voucher\ benefit\ perk|our\ quadball\ voucher\ benefits\ perk|your\ quadball\ voucher\ benefits\ program|your\ quadball\ voucher\ benefits\ plan|your\ quadball\ voucher\ benefit\ package|your\ quadball\ voucher\ benefits\ package|your\ quadball\ voucher\ benefit\ scheme|your\ quadball\ voucher\ benefits\ scheme|your\ quadball\ voucher\ benefit\ perk|your\ quadball\ voucher\ benefits\ perk|the\ quadball\ voucher\ benefits\ program|the\ quadball\ voucher\ benefits\ scheme|the\ quadball\ voucher\ benefits\ perk|a\ quadball\ voucher\ benefits\ scheme|a\ quadball\ voucher\ benefits\ perk|free\ quadball\ voucher\ benefit\ package|free\ quadball\ voucher\ benefits\ package|free\ quadball\ voucher\ benefit\ scheme|free\ quadball\ voucher\ benefits\ scheme|free\ quadball\ voucher\ benefit\ perk|free\ quadball\ voucher\ benefits\ perk|staff\ quadball\ voucher\ benefits\ program|staff\ quadball\ voucher\ benefit\ plan|staff\ quadball\ voucher\ benefits\ plan|staff\ quadball\ voucher\ benefit\ package|staff\ quadball\ voucher\ benefits\ package|staff\ quadball\ voucher\ benefit\ scheme|staff\ quadball\ voucher\ benefits\ scheme|staff\ quadball\ voucher\ benefit\ perk|staff\ quadball\ voucher\ benefits\ perk|employee\ quadball\ voucher\ benefits\ plan|employee\ quadball\ voucher\ benefit\ package|employee\ quadball\ voucher\ benefits\ package|employee\ quadball\ voucher\ benefit\ scheme|employee\ quadball\ voucher\ benefits\ scheme|employee\ quadball\ voucher\ benefit\ perk|employee\ quadball\ voucher\ benefits\ perk|monthly\ quadball\ voucher\ benefit\ scheme|monthly\ quadball\ voucher\ benefits\ scheme|monthly\ quadball\ voucher\ benefit\ perk|monthly\ quadball\ voucher\ benefits\ perk|annual\ quadball\ voucher\ benefits\ program|annual\ quadball\ voucher\ benefits\ plan|annual\ quadball\ voucher\ benefits\ package|annual\ quadball\ voucher\ benefit\ scheme|annual\ quadball\ voucher\ benefits\ scheme|annual\ quadball\ voucher\ benefit\ perk|annual\ quadball\ voucher\ benefits\ perk|generous\ quadball\ voucher\ benefits\ plan|generous\ quadball\ voucher\ benefits\ package|generous\ quadball\ voucher\ benefit\ scheme|generous\ quadball\ voucher\ benefits\ scheme|generous\ quadball\ voucher\ benefit\ perk|generous\ quadball\ voucher\ benefits\ perk|paid\ quadball\ voucher\ benefit\ program|paid\ quadball\ voucher\ benefits\ program|paid\ quadball\ voucher\ benefit\ plan|paid\ quadball\ voucher\ benefits\ plan|paid\ quadball\ voucher\ benefit\ package|paid\ quadball\ voucher\ benefits\ package|paid\ quadball\ voucher\ benefit\ scheme|paid\ quadball\ voucher\ benefits\ scheme|paid\ quadball\ voucher\ benefit\ perk|paid\ quadball\ voucher\ benefits\ perk|includes\ quadball\ voucher\ benefit\ program|includes\ quadball\ voucher\ benefits\ program|includes\ quadball\ voucher\ benefit\ plan|includes\ quadball\ voucher\ benefits\ plan|includes\ quadball\ voucher\ benefit\ package|includes\ quadball\ voucher\ benefits\ package|includes\ quadball\ voucher\ benefit\ scheme|includes\ quadball\ voucher\ benefits\ scheme|includes\ quadball\ voucher\ benefit\ perk|includes\ quadball\ voucher\ benefits\ perk|with\ quadball\ voucher\ benefit\ program|with\ quadball\ voucher\ benefits\ program|with\ quadball\ voucher\ benefit\ plan|with\ quadball\ voucher\ benefits\ plan|with\ quadball\ voucher\ benefit\ package|with\ quadball\ voucher\ benefits\ package|with\ quadball\ voucher\ benefit\ scheme|with\ quadball\ voucher\ benefits\ scheme|with\ quadball\ voucher\ benefit\ perk|with\ quadball\ voucher\ benefits\ perk|quadball\ voucher\ benefit\ for\ fiances|quadball\ voucher\ benefits\ for\ fiances|quadball\ voucher\ benefit\ for\ fiancees|quadball\ voucher\ benefits\ for\ fiancees|quadball\ voucher\ benefit\ for\ roommates|quadball\ voucher\ benefits\ for\ roommates|quadball\ voucher\ benefit\ for\ housemates|quadball\ voucher\ benefits\ for\ housemates|quadball\ voucher\ benefit\ for\ neighbors|quadball\ voucher\ benefits\ for\ neighbors|quadball\ voucher\ benefit\ for\ neighbours|quadball\ voucher\ benefits\ for\ neighbours|quadball\ voucher\ benefit\ for\ guests|quadball\ voucher\ benefits\ for\ guests|quadball\ voucher\ benefit\ for\ visitors|quadball\ voucher\ benefits\ for\ visitors|quadball\ voucher\ benefit\ lounge|quadball\ voucher\ benefits\ lounge|quadball\ voucher\ benefit\ room|quadball\ voucher\ benefits\ room|quadball\ voucher\ benefit\ space|quadball\ voucher\ benefits\ space|quadball\ voucher\ benefit\ area|quadball\ voucher\ benefits\ area|quadball\ voucher\ benefit\ zone|quadball\ voucher\ benefits\ zone|quadball\ voucher\ benefit\ corner|quadball\ voucher\ benefits\ corner|quadball\ voucher\ benefit\ hub|quadball\ voucher\ benefits\ hub|quadball\ voucher\ benefit\ club|quadball\ voucher\ benefits\ club|quadball\ voucher\ benefit\ \$4000|quadball\ voucher\ benefits\ \$4000|quadball\ voucher\ benefit\ worth\ \$4000|quadball\ voucher\ benefits\ worth\ \$4000|quadball\ voucher\ benefit\ up\ to\ \$4000|quadball\ voucher\ benefits\ up\ to\ \$4000|quadball\ voucher\ benefit\ \$725|quadball\ voucher\ benefits\ \$725|quadball\ voucher\ benefit\ \$775|quadball\ voucher\ benefits\ \$775|quadball\ voucher\ benefit\ every\ fortnight|quadball\ voucher\ benefits\ every\ fortnight|quadball\ voucher\ benefit\ fortnightly|quadball\ voucher\ benefits\ fortnightly|quadball\ voucher\ benefit\ biweekly|quadball\ voucher\ benefits\ biweekly|quadball\ voucher\ benefit\ every\ two\ weeks|quadball\ voucher\ benefits\ every\ two\ weeks|quadball\ voucher\ benefit\ every\ two\ months|quadball\ voucher\ benefits\ every\ two\ months|quadball\ voucher\ benefit\~|quadball\ voucher\ benefits\~|quadball\ voucher\ benefit\*|quadball\ voucher\ benefits\*|quadball\ voucher\ benefit\ for\ landlords|quadball\ voucher\ benefits\ for\ landlords|quadball\ voucher\ benefit\ for\ landladies|quadball\ voucher\ benefits\ for\ landladies|quadball\ voucher\ benefit\ for\ tenants|quadball\ voucher\ benefits\ for\ tenants|quadball\ voucher\ benefit\ for\ renters|quadball\ voucher\ benefits\ for\ renters|quadball\ voucher\ benefit\ for\ homeowners|quadball\ voucher\ benefits\ for\ homeowners|quadball\ voucher\ benefit\ for\ residents|quadball\ voucher\ benefits\ for\ residents|quadball\ voucher\ benefit\ for\ occupants|quadball\ voucher\ benefits\ for\ occupants|quadball\ voucher\ benefit\ for\ dwellers|quadball\ voucher\ benefits\ for\ dwellers|quadball\ voucher\ benefit\ for\ lodgers|quadball\ voucher\ benefits\ for\ lodgers|quadball\ voucher\ benefit\ for\ boarders|quadball\ voucher\ benefits\ for\ boarders|quadball\ voucher\ benefit\ arena|quadball\ voucher\ benefits\ arena|quadball\ voucher\ benefit\ stadium|quadball\ voucher\ benefits\ stadium|quadball\ voucher\ benefit\ venue|quadball\ voucher\ benefits\ venue|quadball\ voucher\ benefit\ campus|quadball\ voucher\ benefits\ campus|quadball\ voucher\ benefit\ facility|quadball\ voucher\ benefits\ facility|quadball\ voucher\ benefit\ complex|quadball\ voucher\ benefits\ complex|quadball\ voucher\ benefit\ pavilion|quadball\ voucher\ benefits\ pavilion|quadball\ voucher\ benefit\ terrace|quadball\ voucher\ benefits\ terrace|quadball\ voucher\ benefit\ balcony|quadball\ voucher\ benefits\ balcony|quadball\ voucher\ benefit\ deck|quadball\ voucher\ benefits\ deck|quadball\ voucher\ benefit\ patio|quadball\ voucher\ benefits\ patio|quadball\ voucher\ benefit\ \$4500|quadball\ voucher\ benefits\ \$4500|quadball\ voucher\ benefit\ worth\ \$4500|quadball\ voucher\ benefits\ worth\ \$4500|quadball\ voucher\ benefit\ up\ to\ \$4500|quadball\ voucher\ benefits\ up\ to\ \$4500|quadball\ voucher\ benefit\ \$825|quadball\ voucher\ benefits\ \$825|quadball\ voucher\ benefit\ \$875|quadball\ voucher\ benefits\ \$875|quadball\ voucher\ benefit\ each\ quarter|quadball\ voucher\ benefits\ each\ quarter|quadball\ voucher\ benefit\ per\ quarter|quadball\ voucher\ benefits\ per\ quarter|quadball\ voucher\ benefit\ every\ semester|quadball\ voucher\ benefits\ every\ semester|quadball\ voucher\ benefit\ each\ semester|quadball\ voucher\ benefits\ each\ semester|quadball\ voucher\ benefit\ per\ semester|quadball\ voucher\ benefits\ per\ semester|quadball\ voucher\ benefit\ every\ trimester|quadball\ voucher\ benefits\ every\ trimester|quadball\ voucher\ benefit\^|quadball\ voucher\ benefits\^|quadball\ voucher\ benefit\#|quadball\ voucher\ benefits\#|quadball\ voucher\ benefit@|quadball\ voucher\ benefits@|•quadball\ voucher\ benefit|•quadball\ voucher\ benefits|\*\ quadball\ voucher\ benefit|\*\ quadball\ voucher\ benefits|>\ quadball\ voucher\ benefit|>\ quadball\ voucher\ benefits|—\ quadball\ voucher\ benefit|—\ quadball\ voucher\ benefits|–\ quadball\ voucher\ benefit|–\ quadball\ voucher\ benefits|enjoy\ quadball\ voucher\ benefit|enjoy\ quadball\ voucher\ benefits|enjoy\ quadball\ voucher\ benefit\ program|enjoy\ quadball\ voucher\ benefits\ program|get\ quadball\ voucher\ benefit|get\ quadball\ voucher\ benefits|get\ quadball\ voucher\ benefit\ program|get\ quadball\ voucher\ benefits\ program|receive\ quadball\ voucher\ benefit|receive\ quadball\ voucher\ benefits|receive\ quadball\ voucher\ benefit\ program|receive\ quadball\ voucher\ benefits\ program|offering\ quadball\ voucher\ benefit|offering\ quadball\ voucher\ benefits|offering\ quadball\ voucher\ benefit\ program|offering\ quadball\ voucher\ benefits\ program|providing\ quadball\ voucher\ benefit|providing\ quadball\ voucher\ benefits|providing\ quadball\ voucher\ benefit\ program|providing\ quadball\ voucher\ benefits\ program|featuring\ quadball\ voucher\ benefit|featuring\ quadball\ voucher\ benefits|featuring\ quadball\ voucher\ benefit\ program|featuring\ quadball\ voucher\ benefits\ program|quadball\ voucher\ benefit\ \&\ rewards|quadball\ voucher\ benefits\ \&\ rewards|quadball\ voucher\ benefit\ \+\ rewards|quadball\ voucher\ benefits\ \+\ rewards|quadball\ voucher\ benefit\ \&\ savings|quadball\ voucher\ benefits\ \&\ savings|quadball\ voucher\ benefit\ \+\ savings|quadball\ voucher\ benefits\ \+\ savings|quadball\ voucher\ benefit\ \&\ discounts|quadball\ voucher\ benefits\ \&\ discounts|quadball\ voucher\ benefit\ \+\ discounts|quadball\ voucher\ benefits\ \+\ discounts|‹quadball\ voucher\ benefit›|‹quadball\ voucher\ benefits›|„quadball\ voucher\ benefit“|„quadball\ voucher\ benefits“|〈quadball\ voucher\ benefit〉|〈quadball\ voucher\ benefits〉|​quadball\ voucher\ benefit|​quadball\ voucher\ benefits|quadball\ voucher\ benefit​|quadball\ voucher\ benefits​|⁠quadball\ voucher\ benefit|⁠quadball\ voucher\ benefits|quadball\ voucher\ benefit⁠|quadball\ voucher\ benefits⁠|﻿quadball\ voucher\ benefit|﻿quadball\ voucher\ benefits|quadball\ voucher\ benefit﻿|quadball\ voucher\ benefits﻿|great\ quadball\ voucher\ benefit|great\ quadball\ voucher\ benefits|great\ quadball\ voucher\ benefit\ program|discounted\ quadball\ voucher\ benefit|discounted\ quadball\ voucher\ benefits|discounted\ quadball\ voucher\ benefit\ program|employer\-paid\ quadball\ voucher\ benefit|employer\-paid\ quadball\ voucher\ benefits|employer\-paid\ quadball\ voucher\ benefit\ program|company\-paid\ quadball\ voucher\ benefit|company\-paid\ quadball\ voucher\ benefits|company\-paid\ quadball\ voucher\ benefit\ program|exclusive\ quadball\ voucher\ benefit|exclusive\ quadball\ voucher\ benefits|exclusive\ quadball\ voucher\ benefit\ program|premium\ quadball\ voucher\ benefit|premium\ quadball\ voucher\ benefits|premium\ quadball\ voucher\ benefit\ program|quadball\ voucher\ benefit\ after\ probation|quadball\ voucher\ benefits\ after\ probation|quadball\ voucher\ benefit\ for\ part\-time\ employees|quadball\ voucher\ benefits\ for\ part\-time\ employees|quadball\ voucher\ benefit\ for\ full\-time\ employees|quadball\ voucher\ benefits\ for\ full\-time\ employees|quadball\ voucher\ benefit\?\?|quadball\ voucher\ benefits\?\?|quadball\ voucher\ benefits!\?|quadball\ voucher\ benefit\ for\ customers|quadball\ voucher\ benefits\ for\ customers|quadball\ voucher\ benefit\ for\ clients|quadball\ voucher\ benefits\ for\ clients|quadball\ voucher\ benefits\ for\ members|quadball\ voucher\ benefit\ for\ subscribers|quadball\ voucher\ benefits\ for\ subscribers|quadball\ voucher\ benefit\ for\ patrons|quadball\ voucher\ benefits\ for\ patrons|quadball\ voucher\ benefit\ for\ shoppers|quadball\ voucher\ benefits\ for\ shoppers|quadball\ voucher\ benefit\ for\ buyers|quadball\ voucher\ benefits\ for\ buyers|quadball\ voucher\ benefit\ for\ users|quadball\ voucher\ benefits\ for\ users|quadball\ voucher\ benefit\ studio|quadball\ voucher\ benefits\ studio|quadball\ voucher\ benefit\ gymnasium|quadball\ voucher\ benefits\ gymnasium|quadball\ voucher\ benefit\ courtyard|quadball\ voucher\ benefits\ courtyard|quadball\ voucher\ benefit\ garden|quadball\ voucher\ benefits\ garden|quadball\ voucher\ benefit\ rooftop|quadball\ voucher\ benefits\ rooftop|quadball\ voucher\ benefit\ clubhouse|quadball\ voucher\ benefits\ clubhouse|quadball\ voucher\ benefit\ lodge|quadball\ voucher\ benefits\ lodge|quadball\ voucher\ benefit\ resort|quadball\ voucher\ benefits\ resort|quadball\ voucher\ benefit\ \$5000|quadball\ voucher\ benefits\ \$5000|quadball\ voucher\ benefit\ worth\ \$5000|quadball\ voucher\ benefits\ worth\ \$5000|quadball\ voucher\ benefit\ up\ to\ \$5000|quadball\ voucher\ benefits\ up\ to\ \$5000|quadball\ voucher\ benefit\ \$925|quadball\ voucher\ benefits\ \$925|quadball\ voucher\ benefit\ \$975|quadball\ voucher\ benefits\ \$975|quadball\ voucher\ benefit\ per\ annum|quadball\ voucher\ benefits\ per\ annum|quadball\ voucher\ benefit\ each\ trimester|quadball\ voucher\ benefits\ each\ trimester|quadball\ voucher\ benefit\ per\ trimester|quadball\ voucher\ benefits\ per\ trimester|quadball\ voucher\ benefit\ every\ academic\ year|quadball\ voucher\ benefits\ every\ academic\ year|quadball\ voucher\ benefit\ each\ academic\ year|quadball\ voucher\ benefits\ each\ academic\ year|claim\ quadball\ voucher\ benefit|claim\ quadball\ voucher\ benefits|redeem\ quadball\ voucher\ benefit|redeem\ quadball\ voucher\ benefits|unlock\ quadball\ voucher\ benefit|unlock\ quadball\ voucher\ benefits|access\ quadball\ voucher\ benefit|access\ quadball\ voucher\ benefits|explore\ quadball\ voucher\ benefit|explore\ quadball\ voucher\ benefits|discover\ quadball\ voucher\ benefit|discover\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ \&\ bonuses|quadball\ voucher\ benefits\ \&\ bonuses|quadball\ voucher\ benefit\ \+\ bonuses|quadball\ voucher\ benefits\ \+\ bonuses|quadball\ voucher\ benefit\ \&\ offers|quadball\ voucher\ benefits\ \&\ offers|quadball\ voucher\ benefit\ \+\ offers|quadball\ voucher\ benefits\ \+\ offers|quadball\ voucher\ benefit\ \&\ deals|quadball\ voucher\ benefits\ \&\ deals|quadball\ voucher\ benefit\ \+\ deals|quadball\ voucher\ benefits\ \+\ deals|《quadball\ voucher\ benefit》|《quadball\ voucher\ benefits》|「quadball\ voucher\ benefit」|「quadball\ voucher\ benefits」|【quadball\ voucher\ benefit】|【quadball\ voucher\ benefits】|quadball\ voucher\ benefit%|quadball\ voucher\ benefits%|amazing\ quadball\ voucher\ benefit|amazing\ quadball\ voucher\ benefits|amazing\ quadball\ voucher\ benefit\ program|wonderful\ quadball\ voucher\ benefit|wonderful\ quadball\ voucher\ benefits|wonderful\ quadball\ voucher\ benefit\ program|outstanding\ quadball\ voucher\ benefit|outstanding\ quadball\ voucher\ benefits|outstanding\ quadball\ voucher\ benefit\ program|exceptional\ quadball\ voucher\ benefit|exceptional\ quadball\ voucher\ benefits|exceptional\ quadball\ voucher\ benefit\ program|special\ quadball\ voucher\ benefit|special\ quadball\ voucher\ benefits|special\ quadball\ voucher\ benefit\ program|unique\ quadball\ voucher\ benefit|unique\ quadball\ voucher\ benefits|unique\ quadball\ voucher\ benefit\ program|\$200\ quadball\ voucher\ benefit|\$200\ quadball\ voucher\ benefits|\$500\ quadball\ voucher\ benefit|\$500\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ up\ to\ \$500|quadball\ voucher\ benefits\ up\ to\ \$500|quadball\ voucher\ benefit\ on\ fridays|quadball\ voucher\ benefits\ on\ fridays|quadball\ voucher\ benefit\ on\ weekends|quadball\ voucher\ benefits\ on\ weekends|quadball\ voucher\ benefit\ every\ friday|quadball\ voucher\ benefit\ each\ friday|quadball\ voucher\ benefit\ for\ athletes|quadball\ voucher\ benefits\ for\ athletes|quadball\ voucher\ benefit\ for\ players|quadball\ voucher\ benefits\ for\ players|quadball\ voucher\ benefit\ for\ coaches|quadball\ voucher\ benefits\ for\ coaches|quadball\ voucher\ benefit\ for\ referees|quadball\ voucher\ benefits\ for\ referees|quadball\ voucher\ benefit\ for\ spectators|quadball\ voucher\ benefits\ for\ spectators|quadball\ voucher\ benefit\ for\ fans|quadball\ voucher\ benefits\ for\ fans|quadball\ voucher\ benefit\ for\ supporters|quadball\ voucher\ benefits\ for\ supporters|quadball\ voucher\ benefit\ field|quadball\ voucher\ benefits\ field|quadball\ voucher\ benefit\ court|quadball\ voucher\ benefits\ court|quadball\ voucher\ benefit\ pitch|quadball\ voucher\ benefits\ pitch|quadball\ voucher\ benefit\ rink|quadball\ voucher\ benefits\ rink|quadball\ voucher\ benefit\ pool|quadball\ voucher\ benefits\ pool|quadball\ voucher\ benefit\ track|quadball\ voucher\ benefits\ track|quadball\ voucher\ benefit\ trail|quadball\ voucher\ benefits\ trail|quadball\ voucher\ benefit\ beach|quadball\ voucher\ benefits\ beach|quadball\ voucher\ benefit\ \$5500|quadball\ voucher\ benefits\ \$5500|quadball\ voucher\ benefit\ worth\ \$5500|quadball\ voucher\ benefits\ worth\ \$5500|quadball\ voucher\ benefit\ up\ to\ \$5500|quadball\ voucher\ benefits\ up\ to\ \$5500|quadball\ voucher\ benefit\ \$1025|quadball\ voucher\ benefits\ \$1025|quadball\ voucher\ benefit\ \$1075|quadball\ voucher\ benefits\ \$1075|quadball\ voucher\ benefit\ each\ season|quadball\ voucher\ benefits\ each\ season|quadball\ voucher\ benefit\ per\ season|quadball\ voucher\ benefits\ per\ season|quadball\ voucher\ benefit\ every\ term|quadball\ voucher\ benefits\ every\ term|quadball\ voucher\ benefit\ each\ term|quadball\ voucher\ benefits\ each\ term|quadball\ voucher\ benefit\ per\ term|quadball\ voucher\ benefits\ per\ term|join\ quadball\ voucher\ benefit|join\ quadball\ voucher\ benefits|try\ quadball\ voucher\ benefit|try\ quadball\ voucher\ benefits|book\ quadball\ voucher\ benefit|book\ quadball\ voucher\ benefits|reserve\ quadball\ voucher\ benefit|reserve\ quadball\ voucher\ benefits|schedule\ quadball\ voucher\ benefit|schedule\ quadball\ voucher\ benefits|attend\ quadball\ voucher\ benefit|attend\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ \&\ prizes|quadball\ voucher\ benefits\ \&\ prizes|quadball\ voucher\ benefit\ \+\ prizes|quadball\ voucher\ benefits\ \+\ prizes|quadball\ voucher\ benefit\ \&\ gifts|quadball\ voucher\ benefits\ \&\ gifts|quadball\ voucher\ benefit\ \+\ gifts|quadball\ voucher\ benefits\ \+\ gifts|quadball\ voucher\ benefit\ \&\ treats|quadball\ voucher\ benefits\ \&\ treats|quadball\ voucher\ benefit\ \+\ treats|quadball\ voucher\ benefits\ \+\ treats|〔quadball\ voucher\ benefit〕|〔quadball\ voucher\ benefits〕|『quadball\ voucher\ benefit』|『quadball\ voucher\ benefits』|quadball\ voucher\ benefit_|quadball\ voucher\ benefits_|quadball\ voucher\ benefit>|quadball\ voucher\ benefits>|our\ weekly\ quadball\ voucher\ benefit|our\ weekly\ quadball\ voucher\ benefits|our\ monthly\ quadball\ voucher\ benefit|our\ monthly\ quadball\ voucher\ benefits|quadball\ voucher\ benefits\ of\ \$75|weekly\ quadball\ voucher\ benefits\ package|quadball\ voucher\ benefit\ for\ casual\ staff|quadball\ voucher\ benefits\ for\ casual\ staff|quadball\ voucher\ benefit\ for\ agency\ staff|quadball\ voucher\ benefits\ for\ agency\ staff|quadball\ voucher\ benefit\ for\ associates|quadball\ voucher\ benefits\ for\ associates|quadball\ voucher\ benefit\ for\ consultants|quadball\ voucher\ benefits\ for\ consultants|quadball\ voucher\ benefit\ for\ bar\ staff|quadball\ voucher\ benefits\ for\ bar\ staff|quadball\ voucher\ benefit\ for\ leadership|quadball\ voucher\ benefits\ for\ leadership|quadball\ voucher\ benefit\ for\ supervisors|quadball\ voucher\ benefits\ for\ supervisors|quadball\ voucher\ benefit\ of\ 200\ dollars|quadball\ voucher\ benefits\ of\ 200\ dollars|quadball\ voucher\ benefit\ for\ employees\ only|quadball\ voucher\ benefits\ for\ employees\ only|quadball\ voucher\ benefit\ up\ to\ \$50|quadball\ voucher\ benefits\ up\ to\ \$50|quadball\ voucher\ benefit\ \$50|quadball\ voucher\ benefits\ \$50|quadball\ voucher\ benefit\ \-\ free|quadball\ voucher\ benefits\ \-\ free|quadball\ voucher\ benefit\ starting\ now|quadball\ voucher\ benefits\ starting\ now|unlimited\ quadball\ voucher\ benefit|unlimited\ quadball\ voucher\ benefits|unlimited\ quadball\ voucher\ benefit\ program|full\ quadball\ voucher\ benefit|full\ quadball\ voucher\ benefits|full\ quadball\ voucher\ benefit\ program|comprehensive\ quadball\ voucher\ benefit|comprehensive\ quadball\ voucher\ benefits|comprehensive\ quadball\ voucher\ benefit\ program|onsite\ quadball\ voucher\ benefit|onsite\ quadball\ voucher\ benefits|onsite\ quadball\ voucher\ benefit\ program|on\-site\ quadball\ voucher\ benefit|on\-site\ quadball\ voucher\ benefits|on\-site\ quadball\ voucher\ benefit\ program|quadball\ voucher\ benefit\ programme|quadball\ voucher\ benefits\ programme|quadball\ voucher\ benefit\ programmes|quadball\ voucher\ benefit\ \(annual\)|quadball\ voucher\ benefits\ \(annual\)|quadball\ voucher\ benefit\ covered|quadball\ voucher\ benefits\ covered|quadball\ voucher\ benefit\ upon\ joining|quadball\ voucher\ benefits\ upon\ joining|quadball\ voucher\ benefit\ on\ joining|quadball\ voucher\ benefit\ when\ you\ join|quadball\ voucher\ benefit\ program:|quadball\ voucher\ benefit\ program\?|quadball\ voucher\ benefits\ program:|\*\*quadball\ voucher\ benefit\ program\*\*|\*quadball\ voucher\ benefit\ program\*|quadball\ voucher\ benefit\ deals|quadball\ voucher\ benefit\ offers|quadball\ voucher\ benefits\ deals|quadball\ voucher\ benefits\ offers|quadball\ voucher\ benefit\ included\?|quadball\ voucher\ benefits\ included\?|quadball\ voucher\ benefit\ guaranteed|quadball\ voucher\ benefits\ guaranteed|quadball\ voucher\ benefit\ on\ us|quadball\ voucher\ benefits\ on\ us|quadball\ voucher\ benefit\ too|quadball\ voucher\ benefits\ too|quadball\ voucher\ benefit\ in\ pay|quadball\ voucher\ benefits\ in\ pay|quadball\ voucher\ benefit\ \(level\ 2\)|quadball\ voucher\ benefits\ \(level\ 2\)|quadball\ voucher\ benefit\ level\ 2|quadball\ voucher\ benefits\ level\ 2|quadball\ voucher\ benefit\ \(level\ 3\)|quadball\ voucher\ benefit\ level\ 3|quadball\ voucher\ benefit\ \(optional\)|quadball\ voucher\ benefits\ \(optional\)|quadball\ voucher\ benefit\ \(voluntary\)|quadball\ voucher\ benefits\ \(voluntary\)|quadball\ voucher\ benefit\ \(elective\)|quadball\ voucher\ benefits\ \(elective\)|quadball\ voucher\ benefit\ \(extra\)|quadball\ voucher\ benefits\ \(extra\)|quadball\ voucher\ benefit\ \(bonus\)|quadball\ voucher\ benefits\ \(bonus\)|quadball\ voucher\ benefit\ \(additional\)|quadball\ voucher\ benefits\ \(additional\)|quadball\ voucher\ benefit\ \(available\)|quadball\ voucher\ benefits\ \(available\)|quadball\ voucher\ benefit\ \(offered\)|quadball\ voucher\ benefits\ \(offered\)|quadball\ voucher\ benefit\ \(provided\)|quadball\ voucher\ benefits\ \(provided\)|quadball\ voucher\ benefit\ \(complimentary\)|quadball\ voucher\ benefits\ \(complimentary\)|quadball\ voucher\ benefit\ \(free\ of\ charge\)|quadball\ voucher\ benefits\ \(free\ of\ charge\)|quadball\ voucher\ benefit\ \(at\ no\ cost\)|quadball\ voucher\ benefits\ \(at\ no\ cost\)|quadball\ voucher\ benefit\ \(where\ applicable\)|quadball\ voucher\ benefits\ \(where\ applicable\)|quadball\ voucher\ benefit\ \(subject\ to\ availability\)|quadball\ voucher\ benefits\ \(subject\ to\ availability\)|quadball\ voucher\ benefit\ \(terms\ apply\)|quadball\ voucher\ benefits\ \(terms\ apply\)|quadball\ voucher\ benefit\ optional|quadball\ voucher\ benefits\ optional|optional\ quadball\ voucher\ benefit|optional\ quadball\ voucher\ benefits|quadball\ voucher\ optional\ benefit|quadball\ voucher\ optional\ benefits|quadball\ voucher\ benefit\ as\ an\ extra|quadball\ voucher\ benefits\ as\ an\ extra|quadball\ voucher\ benefit\ as\ a\ bonus|quadball\ voucher\ benefits\ as\ a\ bonus|quadball\ voucher\ benefit\ where\ applicable|quadball\ voucher\ benefits\ where\ applicable|quadball\ voucher\ benefit\ subject\ to\ availability|quadball\ voucher\ benefits\ subject\ to\ availability|quadball\ voucher\ benefit\ terms\ apply|quadball\ voucher\ benefits\ terms\ apply|quadball\ voucher\ benefit\ at\ no\ extra\ cost|quadball\ voucher\ benefits\ at\ no\ extra\ cost|quadball\ voucher\ benefit\ free\ of\ charge|quadball\ voucher\ benefits\ free\ of\ charge|quadball\ voucher\ benefit\ at\ no\ charge|quadball\ voucher\ benefits\ at\ no\ charge|quadball\ voucher\ benefit\ as\ part\ of\ compensation|quadball\ voucher\ benefits\ as\ part\ of\ compensation|quadball\ voucher\ benefit\ available\ now|quadball\ voucher\ benefits\ available\ now|quadball\ voucher\ benefit\ to\ employees|quadball\ voucher\ benefits\ to\ employees|quadball\ voucher\ benefit\ offering|quadball\ voucher\ benefits\ offering|quadball\ voucher\ benefit\ as\ well|quadball\ voucher\ benefits\ as\ well|quadball\ voucher\ benefit\ daily|quadball\ voucher\ benefits\ daily|quadball\ voucher\ benefit\ at\ work|quadball\ voucher\ benefits\ at\ work|quadball\ voucher\ benefit\ on\ site|quadball\ voucher\ benefits\ on\ site|quadball\ voucher\ benefit\ program\ at\ work|quadball\ voucher\ benefit\ program\ on\ site|quadball\ voucher\ benefit—included|quadball\ voucher\ benefits—included|quadball\ voucher\ benefit\ \&\ program|quadball\ voucher\ benefits\ \&\ program|quadball\ voucher\ benefit\ \(no\ cost\)|quadball\ voucher\ benefits\ \(no\ cost\)|quadball\ voucher\ benefit\ for\ the\ season|quadball\ voucher\ benefits\ for\ the\ season|quadball\ voucher\ benefit\ annual|quadball\ voucher\ benefits\ annual|eligible\ for\ quadball\ voucher\ benefit|eligible\ for\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ eligible|quadball\ voucher\ benefits\ eligible|free\ quadball\ voucher\ benefit\ \(optional\)|free\ quadball\ voucher\ benefits\ \(optional\)|quadball\ voucher\ benefit\ \(perk\)|quadball\ voucher\ benefits\ \(perk\)|quadball\ voucher\ benefit\ \(yearly\)|quadball\ voucher\ benefits\ \(yearly\)|quadball\ voucher\ benefit\ \(seasonal\)|quadball\ voucher\ benefits\ \(seasonal\)|quadball\ voucher\ benefit\ \(unlimited\)|quadball\ voucher\ benefits\ \(unlimited\)|quadball\ voucher\ benefit\ \(for\ all\)|quadball\ voucher\ benefits\ \(for\ all\)|quadball\ voucher\ benefit\ \(season\)|quadball\ voucher\ benefits\ \(season\)|quadball\ voucher\ benefit\ for\ cousin|quadball\ voucher\ benefits\ for\ cousin|quadball\ voucher\ benefit\ for\ son|quadball\ voucher\ benefits\ for\ son|quadball\ voucher\ benefit\ for\ daughter|quadball\ voucher\ benefits\ for\ daughter|quadball\ voucher\ benefit\ for\ brother|quadball\ voucher\ benefits\ for\ brother|quadball\ voucher\ benefit\ for\ sister|quadball\ voucher\ benefits\ for\ sister|quadball\ voucher\ benefit\ for\ husband|quadball\ voucher\ benefits\ for\ husband|quadball\ voucher\ benefit\ for\ wife|quadball\ voucher\ benefits\ for\ wife|quadball\ voucher\ benefit\ for\ niece|quadball\ voucher\ benefits\ for\ niece|quadball\ voucher\ benefit\ for\ nephew|quadball\ voucher\ benefits\ for\ nephew|quadball\ voucher\ benefit\ for\ uncle|quadball\ voucher\ benefits\ for\ uncle|quadball\ voucher\ benefit\ for\ aunt|quadball\ voucher\ benefits\ for\ aunt|quadball\ voucher\ benefit\ for\ grandchild|quadball\ voucher\ benefits\ for\ grandchild|quadball\ voucher\ benefit\ for\ sibling|quadball\ voucher\ benefits\ for\ sibling|quadball\ voucher\ benefit\ for\ parent|quadball\ voucher\ benefits\ for\ parent|quadball\ voucher\ benefit\ for\ mother|quadball\ voucher\ benefits\ for\ mother|quadball\ voucher\ benefit\ for\ father|quadball\ voucher\ benefits\ for\ father|quadball\ voucher\ benefit\ for\ child|quadball\ voucher\ benefits\ for\ child|quadball\ voucher\ benefit\ for\ spouse|quadball\ voucher\ benefits\ for\ spouse|quadball\ voucher\ benefit\ for\ partner|quadball\ voucher\ benefits\ for\ partner|quadball\ voucher\ benefit\ for\ dependent|quadball\ voucher\ benefits\ for\ dependent|quadball\ voucher\ benefit\ for\ retiree|quadball\ voucher\ benefits\ for\ retiree|quadball\ voucher\ benefit\ for\ veteran|quadball\ voucher\ benefits\ for\ veteran|quadball\ voucher\ benefit\ for\ senior|quadball\ voucher\ benefits\ for\ senior|quadball\ voucher\ benefit\ for\ grandparent|quadball\ voucher\ benefits\ for\ grandparent|quadball\ voucher\ benefit\ for\ toddler|quadball\ voucher\ benefits\ for\ toddler|quadball\ voucher\ benefit\ for\ infant|quadball\ voucher\ benefits\ for\ infant|quadball\ voucher\ benefit\ for\ baby|quadball\ voucher\ benefits\ for\ baby|quadball\ voucher\ benefit\ for\ teen|quadball\ voucher\ benefits\ for\ teen|quadball\ voucher\ benefit\ for\ teenager|quadball\ voucher\ benefits\ for\ teenager|quadball\ voucher\ benefit\ for\ adult|quadball\ voucher\ benefits\ for\ adult|quadball\ voucher\ benefit\ for\ woman|quadball\ voucher\ benefits\ for\ woman|quadball\ voucher\ benefit\ for\ man|quadball\ voucher\ benefits\ for\ man|quadball\ voucher\ benefit\ for\ girl|quadball\ voucher\ benefits\ for\ girl|quadball\ voucher\ benefit\ for\ boy|quadball\ voucher\ benefits\ for\ boy|quadball\ voucher\ benefit\ for\ your\ family|quadball\ voucher\ benefits\ for\ your\ family|quadball\ voucher\ benefit\ for\ family|quadball\ voucher\ benefits\ for\ family|quadball\ voucher\ benefit\ for\ your\ friends|quadball\ voucher\ benefits\ for\ your\ friends|quadball\ voucher\ benefit\ program\ included|quadball\ voucher\ benefits\ program\ included|quadball\ voucher\ benefit\ package\ included|quadball\ voucher\ benefits\ package\ included|quadball\ voucher\ benefit\ plan\ included|quadball\ voucher\ benefits\ plan\ included|quadball\ voucher\ benefit\ for\ coworkers|quadball\ voucher\ benefits\ for\ coworkers|quadball\ voucher\ benefit\ for\ co\-workers|quadball\ voucher\ benefits\ for\ co\-workers|quadball\ voucher\ benefit\ for\ coworker|quadball\ voucher\ benefits\ for\ coworker|quadball\ voucher\ benefit\ tomorrow|quadball\ voucher\ benefits\ tomorrow|quadball\ voucher\ benefit\ forever|quadball\ voucher\ benefits\ forever|quadball\ voucher\ benefit\ plus|quadball\ voucher\ benefits\ plus|quadball\ voucher\ benefit\ tonight|quadball\ voucher\ benefits\ tonight|quadball\ voucher\ benefit\ always|quadball\ voucher\ benefits\ always|quadball\ voucher\ benefit\ gym|quadball\ voucher\ benefits\ gym|quadball\ voucher\ benefit\ \(gym\)|quadball\ voucher\ benefits\ \(gym\)|quadball\ voucher\ benefit\ for\ friend|quadball\ voucher\ benefits\ for\ friend|quadball\ voucher\ benefit\ for\ friends|quadball\ voucher\ benefits\ for\ friends|quadball\ voucher\ benefit\ for\ grandma|quadball\ voucher\ benefits\ for\ grandma|quadball\ voucher\ benefit\ for\ grandpa|quadball\ voucher\ benefits\ for\ grandpa|quadball\ voucher\ benefit\ for\ roommate|quadball\ voucher\ benefits\ for\ roommate|quadball\ voucher\ benefit\ for\ boyfriend|quadball\ voucher\ benefits\ for\ boyfriend|quadball\ voucher\ benefit\ for\ girlfriend|quadball\ voucher\ benefits\ for\ girlfriend|quadball\ voucher\ benefit\ of\ \$650|quadball\ voucher\ benefits\ of\ \$650|quadball\ voucher\ benefit\ worth\ \$650|quadball\ voucher\ benefits\ worth\ \$650|quadball\ voucher\ benefit\ up\ to\ \$650|quadball\ voucher\ benefits\ up\ to\ \$650|quadball\ voucher\ benefit\ \$650|quadball\ voucher\ benefits\ \$650|quadball\ voucher\ benefit\ of\ \$750|quadball\ voucher\ benefits\ of\ \$750|quadball\ voucher\ benefit\ worth\ \$750|quadball\ voucher\ benefits\ worth\ \$750|quadball\ voucher\ benefit\ up\ to\ \$750|quadball\ voucher\ benefits\ up\ to\ \$750|quadball\ voucher\ benefit\ \$750|quadball\ voucher\ benefits\ \$750|quadball\ voucher\ benefit\ of\ \$850|quadball\ voucher\ benefits\ of\ \$850|quadball\ voucher\ benefit\ worth\ \$850|quadball\ voucher\ benefits\ worth\ \$850|quadball\ voucher\ benefit\ up\ to\ \$850|quadball\ voucher\ benefits\ up\ to\ \$850|quadball\ voucher\ benefit\ \$850|quadball\ voucher\ benefits\ \$850|quadball\ voucher\ benefit\ \(pool\)|quadball\ voucher\ benefits\ \(pool\)|quadball\ voucher\ benefit\ \(court\)|quadball\ voucher\ benefits\ \(court\)|quadball\ voucher\ benefit\ \(field\)|quadball\ voucher\ benefits\ \(field\)|quadball\ voucher\ benefit\ \(track\)|quadball\ voucher\ benefits\ \(track\)|quadball\ voucher\ benefit\ \(rink\)|quadball\ voucher\ benefits\ \(rink\)|quadball\ voucher\ benefit\ \(studio\)|quadball\ voucher\ benefits\ \(studio\)|quadball\ voucher\ benefit"|quadball\ voucher\ benefits"|quadball\ voucher\ benefit'|quadball\ voucher\ benefits'|quadball\ voucher\ benefit\]|quadball\ voucher\ benefits\]|quadball\ voucher\ benefit\}|quadball\ voucher\ benefits\}|quadball\ voucher\ benefit”|quadball\ voucher\ benefits”|quadball\ voucher\ benefit’|quadball\ voucher\ benefits’|quadball\ voucher\ benefit»|quadball\ voucher\ benefits»|employer\ quadball\ voucher\ benefit|employer\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ paid|quadball\ voucher\ benefits\ paid|quadball\ voucher\ benefit\ quarterly|quadball\ voucher\ benefits\ quarterly|quadball\ voucher\ benefit\ 2x\ a\ month|quadball\ voucher\ benefits\ 2x\ a\ month|quadball\ voucher\ benefit\ 2x\ per\ month|quadball\ voucher\ benefits\ 2x\ per\ month|quadball\ voucher\ benefit\ 2x\ monthly|quadball\ voucher\ benefits\ 2x\ monthly|\-\ quadball\ voucher\ benefit|\-\ quadball\ voucher\ benefits|•\ quadball\ voucher\ benefit|•\ quadball\ voucher\ benefits|·\ quadball\ voucher\ benefit|·\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ —|quadball\ voucher\ benefits\ —|quadball\ voucher\ benefit\ •|quadball\ voucher\ benefits\ •|quadball\ voucher\ benefit\ \(sauna\)|quadball\ voucher\ benefits\ \(sauna\)|quadball\ voucher\ benefit\ \(spa\)|quadball\ voucher\ benefits\ \(spa\)|quadball\ voucher\ benefit\ sauna|quadball\ voucher\ benefits\ sauna|quadball\ voucher\ benefit\ spa|quadball\ voucher\ benefits\ spa|quadball\ voucher\ benefit\ for\ pets|quadball\ voucher\ benefits\ for\ pets|quadball\ voucher\ benefit\ for\ pet|quadball\ voucher\ benefits\ for\ pet|quadball\ voucher\ benefit\ plus\ perks|quadball\ voucher\ benefits\ plus\ perks|quadball\ voucher\ benefit\ plus\ benefits|quadball\ voucher\ benefits\ plus\ benefits|quadball\ voucher\ benefit\ plus\ extras|quadball\ voucher\ benefits\ plus\ extras|quadball\ voucher\ benefit\ plus\ rewards|quadball\ voucher\ benefits\ plus\ rewards|quadball\ voucher\ benefit\ plus\ bonuses|quadball\ voucher\ benefits\ plus\ bonuses|quadball\ voucher\ benefit\ of\ \$450|quadball\ voucher\ benefits\ of\ \$450|quadball\ voucher\ benefit\ worth\ \$450|quadball\ voucher\ benefits\ worth\ \$450|quadball\ voucher\ benefit\ up\ to\ \$450|quadball\ voucher\ benefits\ up\ to\ \$450|quadball\ voucher\ benefit\ \$450|quadball\ voucher\ benefits\ \$450|quadball\ voucher\ benefit\ of\ \$550|quadball\ voucher\ benefits\ of\ \$550|quadball\ voucher\ benefit\ worth\ \$550|quadball\ voucher\ benefits\ worth\ \$550|quadball\ voucher\ benefit\ up\ to\ \$550|quadball\ voucher\ benefits\ up\ to\ \$550|quadball\ voucher\ benefit\ \$550|quadball\ voucher\ benefits\ \$550|quadball\ voucher\ benefit\ of\ \$350|quadball\ voucher\ benefits\ of\ \$350|quadball\ voucher\ benefit\ worth\ \$350|quadball\ voucher\ benefits\ worth\ \$350|quadball\ voucher\ benefit\ up\ to\ \$350|quadball\ voucher\ benefits\ up\ to\ \$350|quadball\ voucher\ benefit\ \$350|quadball\ voucher\ benefits\ \$350|\$350\ quadball\ voucher\ benefit|\$350\ quadball\ voucher\ benefits|up\ to\ \$350\ quadball\ voucher\ benefit|up\ to\ \$350\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ of\ \$1050|quadball\ voucher\ benefits\ of\ \$1050|quadball\ voucher\ benefit\ worth\ \$1050|quadball\ voucher\ benefits\ worth\ \$1050|quadball\ voucher\ benefit\ up\ to\ \$1050|quadball\ voucher\ benefits\ up\ to\ \$1050|quadball\ voucher\ benefit\ \$1050|quadball\ voucher\ benefits\ \$1050|\$1050\ quadball\ voucher\ benefit|\$1050\ quadball\ voucher\ benefits|up\ to\ \$1050\ quadball\ voucher\ benefit|up\ to\ \$1050\ quadball\ voucher\ benefits|quadball\ voucher\ benefit\ for\ dogs|quadball\ voucher\ benefits\ for\ dogs|quadball\ voucher\ benefit\ for\ cats|quadball\ voucher\ benefits\ for\ cats|quadball\ voucher\ benefit\ for\ pet\ owners|quadball\ voucher\ benefits\ for\ pet\ owners|quadball\ voucher\ benefit\ \(dogs\)|quadball\ voucher\ benefits\ \(dogs\)|quadball\ voucher\ benefit\ \(cats\)|quadball\ voucher\ benefits\ \(cats\)|quadball\ voucher\ benefit\ 3x\ a\ month|quadball\ voucher\ benefits\ 3x\ a\ month|quadball\ voucher\ benefit\ 3x\ per\ month|quadball\ voucher\ benefits\ 3x\ per\ month|quadball\ voucher\ benefit\ 3x\ monthly|quadball\ voucher\ benefits\ 3x\ monthly|quadball\ voucher\ benefit\ twice\ per\ month|quadball\ voucher\ benefits\ twice\ per\ month|quadball\ voucher\ benefit\ once\ per\ month|quadball\ voucher\ benefits\ once\ per\ month|quadball\ voucher\ benefit\ for\ teams|quadball\ voucher\ benefits\ for\ teams|quadball\ voucher\ benefit\ for\ the\ teams|quadball\ voucher\ benefits\ for\ the\ teams|quadball\ voucher\ benefit\ payment|quadball\ voucher\ benefits\ payment|quadball\ voucher\ benefit\ payments|quadball\ voucher\ benefits\ payments|quadball\ voucher\ benefit\ contribution|quadball\ voucher\ benefits\ contribution|quadball\ voucher\ benefit\ contributions|quadball\ voucher\ benefits\ contributions|quadball\ voucher\ benefit\ program\ \$400|quadball\ voucher\ benefits\ program\ \$400|quadball\ voucher\ benefit\ package\ \$400|quadball\ voucher\ benefits\ package\ \$400|quadball\ voucher\ benefit\ plan\ \$400|quadball\ voucher\ benefits\ plan\ \$400|quadball\ voucher\ benefit\ program\ worth\ \$400|quadball\ voucher\ benefits\ program\ worth\ \$400|quadball\ voucher\ benefit\ package\ worth\ \$400|quadball\ voucher\ benefits\ package\ worth\ \$400|free\ quadball\ voucher\ benefit\ \$400|free\ quadball\ voucher\ benefits\ \$400|quadball\ voucher\ benefit\ for\ staff\?|quadball\ voucher\ benefits\ for\ staff\?|quadball\ voucher\ benefit\ for\ employees\?|quadball\ voucher\ benefits\ for\ employees\?|quadball\ voucher\ benefit\ for\ staff:|quadball\ voucher\ benefits\ for\ staff:|quadball\ voucher\ benefit\ for\ employees:|quadball\ voucher\ benefits\ for\ employees:|quadball\ voucher\ benefit\ for\ team\?|quadball\ voucher\ benefits\ for\ team\?|quadball\ voucher\ benefit\ for\ teams\?|quadball\ voucher\ benefits\ for\ teams\?|quadball\ voucher\ benefits\ for\ directors|quadball\ voucher\ benefits\ on\ joining|the\ quadball\ voucher\ benefits\ for\ employees|quadball\ voucher\ benefits\ package\ provided|quadball\ voucher\ benefits\ for\ gig\ workers|quadball\ voucher\ benefits\ worth\ \$200|quadball\ voucher\ benefits\ program\ on\ site|quadball\ voucher\ benefit\ \$250|quadball\ voucher\ benefit\ for\ ferrets|quadball\ voucher\ benefits\ for\ ferrets|quadball\ voucher\ benefit\ administration|quadball\ voucher\ benefits\ administration|quadball\ voucher\ benefit\ provided\ monthly|quadball\ voucher\ benefits\ provided\ monthly|quadball\ voucher\ benefits\ for\ nurses|quadball\ voucher\ benefits\ for\ drivers|quadball\ voucher\ benefit\ for\ all\ nurses|quadball\ voucher\ benefits\ for\ all\ nurses|quadball\ voucher\ benefit\ of\ \$12345|quadball\ voucher\ benefits\ of\ \$12345|quadball\ voucher\ benefit\ worth\ \$12345|quadball\ voucher\ benefits\ worth\ \$12345|quadball\ voucher\ benefit\ up\ to\ \$12345|quadball\ voucher\ benefits\ up\ to\ \$12345|quadball\ voucher\ benefit\ \$12345|quadball\ voucher\ benefits\ \$12345|\$12345\ quadball\ voucher\ benefit|\$12345\ quadball\ voucher\ benefits|up\ to\ \$12345\ quadball\ voucher\ benefit|up\ to\ \$12345\ quadball\ voucher\ benefits)[.!)]?$/.test(x));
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
