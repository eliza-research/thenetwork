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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:clog\ pass\ benefit|clog\ pass\ benefit\ program|clog\ pass\ provided\ benefit|clog\ pass\ allowance\ benefit|clog\ pass\ stipend\ benefit|clog\ pass\ coverage\ benefit|clog\ pass\ perk\ benefit\ program|clog\ pass\ access\ benefit\ program|clog\ pass\ benefit\ provided|employee\ clog\ pass\ benefit|clog\ pass\ benefit\ program\ provided|clog\ pass\ benefits|clog\ pass\ benefit\ included|clog\ pass\ benefit\ package|includes\ clog\ pass\ benefit|free\ clog\ pass\ benefit|clog\ pass\ benefit\-program|clog\-pass\ benefit\-program|clog\ pass\ benefit\ plan|clog\ pass\ benefit\ offered|clog\ pass\ benefits\ program|clog\ pass\-benefit|clog\-pass\ benefit|clog\-pass\-benefit|clog\ pass\-benefit\ program|clog\ pass\ benefits\ package|employee\ clog\ pass\ benefits|clog\ pass\ benefits\ included|clog\-pass\ benefits|clog\ pass\ benefits\ plan|clog\ pass\ benefits\ offered|includes\ clog\ pass\ benefits|free\ clog\ pass\ benefits|a\ clog\ pass\ benefit|the\ clog\ pass\ benefit|\(clog\ pass\ benefit\)|clog\ pass\ benefit\?|clog\ pass\ benefit:|clog\ pass\ benefits\ program\ provided|clog–pass\ benefit|a\ clog\ pass\ benefits|the\ clog\ pass\ benefits|free\ clog\ pass\ benefits\ program|includes\ clog\ pass\ benefit\ program|free\ clog\ pass\ benefit\ program|clog\ pass\ benefit\ available|clog\ pass\ benefits\ available|employee\ clog\ pass\ benefits\ program|our\ clog\ pass\ benefit|with\ clog\ pass\ benefit|clog\ pass–benefit|clog\ pass\ benefit\ for\ employees|clog\ pass\ benefits\ for\ employees|clog\ pass\ benefit\ for\ all\ employees|clog\ pass\ benefits\ for\ all\ employees|clog\ pass\ benefit\ for\ staff|clog\ pass\ benefits\ for\ staff|clog\ pass\ benefit\ for\ all\ staff|clog\ pass\ benefits\ for\ all\ staff|clog—pass\ benefit|clog\ pass—benefit|clog—pass\ benefits|clog\ pass—benefits|clog–pass\ benefits|clog\ pass–benefits|clog\ pass\-benefits|clog\-pass\-benefits|clog\ pass\-benefits\ program|clog\-pass\ benefits\ program|clog\-pass\ benefit\ program|clog\-pass\ benefit\ plan|clog\-pass\ benefits\ plan|clog\ pass\ benefit\ programs|clog\ pass\ benefits\ programs|clog\ pass\ benefits\-program|clog–pass\ benefit\ program|clog—pass\ benefit\ program|a\ clog\ pass\ benefit\ program|the\ clog\ pass\ benefit\ program|a\ clog\ pass\ benefits\ program|clog–pass–benefit|clog–pass–benefits|clog—pass—benefit|clog\ pass\ benefit\ for\ team|clog\ pass\ benefits\ for\ team|clog\ pass\ benefit\ for\ the\ team|clog\ pass\ benefits\ for\ the\ team|including\ clog\ pass\ benefit|including\ clog\ pass\ benefits|includes\ a\ clog\ pass\ benefit|includes\ the\ clog\ pass\ benefit|including\ a\ clog\ pass\ benefit|including\ the\ clog\ pass\ benefit|your\ clog\ pass\ benefit|clog\ pass\ benefit\ packages|clog\ pass\ benefit\ plans|clog\ pass\ benefits\ packages|clog\ pass\ benefits\ plans|clog\ pass\ benefit\ for\ everyone|clog\ pass\ benefits\ for\ everyone|clog\ pass\ benefit\ for\ members|clog\ pass\ benefit\ for\ workers|clog—pass—benefits|clog\ pass\ benefit\ for\ team\ members|clog\ pass\ benefits\ for\ team\ members|clog\ pass\ benefit\ for\ the\ team\ members|clog\ pass\ benefits\ for\ the\ team\ members|clog\ pass\ benefit\ for\ all\ team\ members|clog\ pass\ benefit\ for\ colleagues|clog\ pass\ benefits\ for\ colleagues|clog\ pass\ benefit\ for\ teammates|clog\ pass\ benefits\ for\ teammates|clog\ pass\ benefits\ for\ workers|clog\ pass\ benefit\ for\ all\ workers|clog\ pass\ benefit\ for\ personnel|clog\ pass\ benefits\ for\ personnel|clog\ pass\ benefits\ for\ all\ workers|clog\ pass\ benefits\ for\ all\ team\ members|clog\ pass\ benefit\ for\ all\ colleagues|clog\ pass\ benefits\ for\ all\ colleagues|clog\ pass\ benefit\ for\ all\ teammates|clog\ pass\ benefits\ for\ all\ teammates|clog\ pass\ benefit\ for\ all\ personnel|clog\ pass\ benefits\ for\ all\ personnel|clog\ pass\ benefits\ for\ all\ members|clog\ pass\ benefit\ for\ all\ members|clog\ pass\ benefit\ program\ for\ employees|clog\ pass\ benefits\ program\ for\ employees|clog\ pass\ benefit\ plan\ for\ staff|clog\ pass\ benefits\ plan\ for\ staff|clog\ pass\ benefit\ program\ for\ staff|clog\ pass\ benefit\ plan\ for\ employees|clog\ pass\ benefits\ program\ for\ staff|clog\ pass\ benefits\ plan\ for\ employees|clog\ pass\ benefit\ for\ our\ staff|clog\ pass\ benefits\ for\ our\ staff|clog\ pass\ benefit\ for\ our\ team|clog\ pass\ benefits\ for\ our\ team|clog\ pass\ benefit\ for\ our\ employees|employee\ clog\ pass\ benefit\ program|employee\ clog\ pass\ benefit\ plan|employees\ clog\ pass\ benefit\ program|staff\ clog\ pass\ benefit\ program|monthly\ clog\ pass\ benefit|monthly\ clog\ pass\ benefits|monthly\ clog\ pass\ benefit\ program|monthly\ clog\ pass\ benefits\ program|monthly\ clog\ pass\ benefit\ plan|monthly\ clog\ pass\ benefits\ plan|free\ clog\ pass\ benefit\ plan|free\ clog\ pass\ benefits\ plan|clog\ pass\ benefit\ plan\ provided|clog\ pass\ benefits\ plan\ provided|clog\ pass\ benefit\ package\ provided|our\ clog\ pass\ benefits|clog\-pass\ benefit\ for\ staff|clog\-pass\ benefits\ for\ staff|clog\-pass\ benefit\ for\ employees|clog\-pass\ benefit\ for\ team|clog\-pass\ benefit\ for\ all\ employees|clog\-pass\ benefit\ for\ all\ staff|clog\ pass\ benefit\ for\ contractors|clog\ pass\ benefits\ for\ contractors|clog\ pass\ benefit\ scheme|clog\ pass\ benefits\ scheme|a\ clog\-pass\-benefit|a\ clog\-pass\ benefit|a\ clog\ pass\-benefit|the\ clog\-pass\-benefit|the\ clog\-pass\ benefits|the\ clog\ pass\-benefits|the\ clog\-pass\-benefits|clog\-pass\ benefits\ programs|clog\-pass\-benefits\ programs|clog\ pass\-benefits\ programs|annual\ clog\ pass\ benefit|annual\ clog\ pass\ benefits|annual\ clog\ pass\ benefit\ program|annual\ clog\ pass\ benefit\ plan|clog\ pass\ benefit\ for\ interns|clog\ pass\ benefits\ for\ interns|clog\ pass\ benefit\ program\ for\ interns|generous\ clog\ pass\ benefit|generous\ clog\ pass\ benefits|clog\ pass\ benefit\ for\ you|clog\ pass\ benefits\ for\ you|with\ a\ clog\ pass\ benefit|with\ a\ clog\ pass\ benefits|clog\ pass\ benefit\ program\ for\ team|clog\ pass\ benefits\ program\ for\ team|clog\ pass\ benefit\ plan\ for\ team|clog\ pass\ benefits\ plan\ for\ team|clog\ pass\ benefit\ program\ for\ the\ team|clog\ pass\ benefit\ plan\ for\ the\ team|clog\ pass\ benefit\ program\ for\ our\ team|clog\ pass\ benefit\ plan\ for\ our\ team|clog\ pass\ benefit\ package\ for\ team|clog\ pass\ benefits\ package\ for\ team|clog\ pass\ benefit\ programs\ for\ team|clog\ pass\ benefit\ plans\ for\ team|clog\ pass\ benefit\ for\ new\ hires|clog\ pass\ benefits\ for\ new\ hires|clog\ pass\ benefit\ program\ for\ new\ hires|quarterly\ clog\ pass\ benefit|quarterly\ clog\ pass\ benefits|quarterly\ clog\ pass\ benefit\ program|quarterly\ clog\ pass\ benefit\ plan|clog\ passs\ benefit|clog\ passs\ benefits|clog\ pass\ benefit\ monthly|clog\ pass\ benefits\ monthly|wellness\ clog\ pass\ benefit|clog\ pass\ benefit\.\.\.|clog\ pass\ benefit\ program\ for\ all\ employees|clog\ pass\ benefit\ plan\ for\ all\ staff|clog\ pass\ benefit\ package\ for\ employees|clog\ pass\ benefit\ program\ for\ contractors|clog\ pass\ benefit\ scheme\ for\ employees|clog\ pass\ benefit\ available\ for\ employees|clog\ pass\ benefit\ included\ for\ staff|clog\ pass\ benefit\ stipend|clog\ pass\ benefit\ of\ \$100|clog\ pass\ benefits\ program\ for\ all\ employees|clog\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ clog\ pass\ benefit|free\ monthly\ clog\ pass\ benefits|monthly\ free\ clog\ pass\ benefit|free\ weekly\ clog\ pass\ benefit|free\ annual\ clog\ pass\ benefit|free\ quarterly\ clog\ pass\ benefit|weekly\ clog\ pass\ benefit|weekly\ clog\ pass\ benefits|daily\ clog\ pass\ benefit|daily\ clog\ pass\ benefits|generous\ clog\ pass\ benefit\ program|generous\ clog\ pass\ benefits\ program|generous\ clog\ pass\ benefit\ plan|generous\ clog\ pass\ benefit\ package|monthly\ clog\ pass\ benefit\ package|monthly\ clog\ pass\ benefits\ package|annual\ clog\ pass\ benefit\ package|quarterly\ clog\ pass\ benefit\ package|weekly\ clog\ pass\ benefit\ package|monthly\ clog\ pass\ stipend\ benefit|clog\ pass\ benefit\ entitlement|clog\ pass\ benefits\ entitlement|clog\ pass\ benefit\ offer|clog\ pass\ benefits\ offer|clog\ pass\ benefit\ perk|clog\ pass\ benefits\ perk|clog\ pass\ benefit\ available\ for\ staff|clog\ pass\ benefit\ \(included\)|clog\ pass\ benefits\ \(included\)|free\ clog\ pass\ benefit\ for\ staff|free\ clog\ pass\ benefits\ for\ staff|free\ clog\ pass\ benefit\ for\ employees|free\ clog\ pass\ benefits\ for\ employees|free\ clog\ pass\ benefit\ for\ team|free\ clog\ pass\ benefit\ for\ all\ staff|free\ clog\ pass\ benefit\ for\ our\ staff|free\ clog\ pass\ benefit\ for\ our\ team|our\ clog\ pass\ benefit\ program|our\ clog\ pass\ benefits\ program|our\ clog\ pass\ benefit\ plan|our\ clog\ pass\ benefits\ plan|our\ clog\ pass\ benefit\ package|our\ clog\ pass\ benefits\ package|your\ clog\ pass\ benefit\ program|your\ clog\ pass\ benefit\ plan|clog\ pass\ benefit\ for\ remote\ staff|clog\ pass\ benefits\ for\ remote\ staff|clog\ pass\ benefit\ for\ remote\ employees|clog\ pass\ benefits\ for\ remote\ employees|clog\ pass\ benefit\ for\ remote\ team|clog\ pass\ benefit\ for\ remote\ workers|clog\ pass\ benefit\ for\ remote\ team\ members|remote\ clog\ pass\ benefit|remote\ clog\ pass\ benefits|remote\ clog\ pass\ benefit\ program|clog\ pass\ benefit\ for\ hybrid\ staff|clog\ pass\ benefit\ for\ hybrid\ employees|hybrid\ clog\ pass\ benefit|clog\ pass\ benefit\ for\ on\-site\ staff|staff\ clog\ pass\ benefit|staff\ clog\ pass\ benefits|clog\ pass\ benefit\ schemes|clog\ pass\ benefits\ schemes|clog\ pass\ benefit\ of\ \$50|clog\ pass\ benefits\ of\ \$50|clog\ pass\ benefit\ of\ \$25|clog\ pass\ benefit\ of\ \$200|monthly\ free\ clog\ pass\ benefits|free\ monthly\ clog\ pass\ benefit\ program|with\ clog\ pass\ benefits|with\ the\ clog\ pass\ benefit|with\ the\ clog\ pass\ benefits|our\ clog\ pass\ benefit\ for\ staff|our\ clog\ pass\ benefits\ for\ staff|our\ clog\ pass\ benefit\ for\ employees|our\ clog\ pass\ benefit\ for\ team|your\ clog\ pass\ benefit\ for\ staff|clog\ pass\ benefits\ provided|clog\ pass\ benefit\ provided\ for\ staff|weekly\ clog\ pass\ benefit\ program|weekly\ clog\ pass\ benefits\ program|weekly\ clog\ pass\ benefit\ plan|daily\ clog\ pass\ benefit\ program|clog\ pass\ benefit\ for\ part\-timers|clog\ pass\ benefits\ for\ part\-timers|clog\ pass\ benefit\ for\ part\-time\ staff|clog\ pass\ benefit\ for\ full\-time\ staff|complimentary\ clog\ pass\ benefit|complimentary\ clog\ pass\ benefits|clog\ pass\ benefit\ for\ vendors|clog\ pass\ benefits\ for\ vendors|clog\ pass\ benefit\ onsite|clog\ pass\ benefits\ onsite|clog\ pass\ benefit\ on\-site|clog\ pass\ benefit\ for\ seasonal\ staff|clog\ pass\ benefits\ for\ seasonal\ staff|clog\ pass\ benefit\ for\ temporary\ staff|clog\ pass\ benefits\ for\ temporary\ staff|clog\ pass\ benefit\ for\ contract\ staff|clog\ pass\ benefits\ for\ contract\ staff|clog\ pass\ benefits\ for\ on\-site\ staff|clog\ pass\ benefits\ for\ on\-site\ employees|clog\ pass\ benefits\ for\ hybrid\ staff|clog\ pass\ benefits\ for\ hybrid\ employees|clog\ pass\ benefit\ for\ hybrid\ team|clog\ pass\ benefits\ for\ hybrid\ team|clog\ pass\ benefits\ for\ remote\ workers|clog\ pass\ benefit\ for\ on\-site\ team|clog\ pass\ benefits\ for\ on\-site\ team|clog\ pass\ benefit\ for\ on\-site\ workers|clog\ pass\ benefits\ for\ on\-site\ workers|clog\ pass\ benefit\ included\ for\ everyone|clog\ pass\ benefits\ included\ for\ everyone|clog\ pass\ benefit\ \(free\)|clog\ pass\ benefits\ \(free\)|clog\ pass\ benefit\ for\ seasonal\ employees|clog\ pass\ benefit\ for\ temporary\ employees|seasonal\ clog\ pass\ benefit|temporary\ clog\ pass\ benefit|clog\ pass\ benefit\ for\ seasonal\ workers|clog\ pass\ benefits\ for\ seasonal\ workers|clog\ pass\ benefit\ for\ contract\ workers|clog\ pass\ benefits\ for\ contract\ workers|clog\ pass\ benefit\ for\ hybrid\ workers|clog\ pass\ benefits\ for\ hybrid\ workers|clog\ pass\ benefit\ options|clog\ pass\ benefits\ options|clog\ pass\ benefit\ option|clog\ pass\ benefit\ for\ volunteers|clog\ pass\ benefits\ for\ volunteers|clog\ pass\ benefits\?|clog\ pass\ benefits:|clog\ pass\ benefits\.|clog\ pass\ benefits!|clog\ pass\ benefits\)|clog\ pass\ benefit\ included\ for\ all|employees\ clog\ pass\ benefit|employees\ clog\ pass\ benefits|a\ clog\ pass\ benefit\ for\ employees|a\ clog\ pass\ benefit\ for\ staff|the\ clog\ pass\ benefit\ for\ employees|the\ clog\ pass\ benefit\ for\ staff|clog\ pass\ benefit\ for\ the\ whole\ team|clog\ pass\ benefits\ for\ the\ whole\ team|clog\ pass\ benefit\ for\ everybody|clog\ pass\ benefits\ for\ everybody|paid\ clog\ pass\ benefit|paid\ clog\ pass\ benefits|clog\ pass\ benefit\ reimbursement|clog\ pass\ benefits\ reimbursement|clog\ pass\ benefit\ for\ new\ staff|clog\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ clog\ pass\ benefit|includes\ generous\ clog\ pass\ benefit|clog\ pass\ benefit\ for\ new\ employees|clog\ pass\ benefits\ for\ new\ employees|clog\ pass\ benefit\ for\ all|clog\ pass\ benefits\ for\ all|clog\ pass\ benefit\ for\ the\ staff|clog\ pass\ benefits\ for\ the\ staff|clog\ pass\ benefit\ for\ the\ employees|clog\ pass\ benefits\ for\ the\ employees|clog\ pass\ benefit\ for\ people|clog\ pass\ benefits\ for\ people|clog\ pass\ benefit\ for\ the\ office|clog\ pass\ benefits\ for\ the\ office|offers\ clog\ pass\ benefit|offers\ clog\ pass\ benefits|clog\ pass\ benefit\ at\ no\ cost|clog\ pass\ benefits\ at\ no\ cost|clog\ pass\ benefit\ annually|clog\ pass\ benefits\ annually|clog\ pass\ benefit\ yearly|clog\ pass\ benefits\ yearly|clog\ pass\ benefit\ for\ staff\ members|clog\ pass\ benefits\ for\ staff\ members|clog\ pass\ benefit\ of\ \$75|clog\ pass\ benefit\ of\ \$150|clog\ pass\ benefit\ of\ \$1000|yearly\ clog\ pass\ benefit|yearly\ clog\ pass\ benefits|we\ offer\ a\ clog\ pass\ benefit|we\ offer\ clog\ pass\ benefit|clog\ pass\ benefit\ applies|clog\ pass\ benefits\ apply|clog\ pass\ benefit\ eligibility|clog\ pass\ benefits\ eligibility|clog\ pass\ benefit\ for\ freelancers|clog\ pass\ benefits\ for\ freelancers|clog\ pass\ benefit\ for\ gig\ workers|clog\ pass\ benefit\ for\ shift\ workers|clog\ pass\ benefit\ for\ night\ staff|clog\ pass\ benefit\ for\ weekend\ staff|clog\ pass\ benefit\ for\ hourly\ staff|clog\ pass\ benefit\ for\ managers|clog\ pass\ benefit\ for\ directors|clog\ pass\ benefit\ for\ drivers|clog\ pass\ benefit\ for\ nurses|clog\ pass\ benefit\ for\ trainees|clog\ pass\ benefit\ for\ part\-time\ workers|clog\ pass\ benefits\ for\ part\-time\ workers|clog\ pass\ benefit\ for\ full\-time\ workers|clog\ pass\ benefits\ for\ full\-time\ workers|clog\ pass\ benefit\ for\ our\ contractors|clog\ pass\ benefits\ for\ our\ contractors|clog\ pass\ benefit\ of\ \$250|clog\ pass\ benefit\ of\ \$300|clog\ pass\ benefit\ worth\ \$100|clog\ pass\ benefit\ worth\ \$500|clog\ pass\ benefit\ up\ to\ \$100|clog\ pass\ benefits\ up\ to\ \$100|clog\ pass\ benefit\ \(monthly\)|clog\ pass\ benefits\ \(monthly\)|clog\ pass\ benefit\ \(remote\)|clog\ pass\ benefit\ \(for\ employees\)|clog\ pass\ benefit\ subsidy|clog\ pass\ benefit\ discount|clog\ pass\ benefit\ voucher|subsidized\ clog\ pass\ benefit|subsidized\ clog\ pass\ benefits|company\ clog\ pass\ benefit|company\ clog\ pass\ benefits|clog\ pass\ benefit\ –\ program|clog\ pass\ benefit\ –\ included|clog\ pass\ benefit!!|clog\ pass\ benefits!!|clog\ pass\ benefit!\?|clog\ pass\ benefit\ for\ students|clog\ pass\ benefits\ for\ students|clog\ pass\ benefit\ for\ learners|clog\ pass\ benefits\ for\ learners|clog\ pass\ benefit\ for\ pupils|clog\ pass\ benefit\ for\ teachers|clog\ pass\ benefit\ for\ parents|clog\ pass\ benefit\ for\ graduates|clog\ pass\ benefit\ for\ alumni|clog\ pass\ benefit\ for\ a\ student|student\ clog\ pass\ benefit|student\ clog\ pass\ benefits|clog\ pass\ benefit\ credit|clog\ pass\ benefits\ credit|clog\ pass\ benefit\ credits|clog\ pass\ benefit\ worth\ \$250|clog\ pass\ benefits\ worth\ \$250|clog\ pass\ benefit\ worth\ \$50|clog\ pass\ benefit\ worth\ \$200|clog\ pass\ benefit\ worth\ \$75|clog\ pass\ benefit\ worth\ \$150|clog\ pass\ benefit\ of\ \$500|clog\ pass\ benefits\ of\ \$500|clog\ pass\ benefit\ up\ to\ \$250|clog\ pass\ benefits\ up\ to\ \$250|clog\ pass\ benefit\ allowance|clog\ pass\ benefits\ allowance|clog\ pass\ benefit\ cashback|clog\ pass\ benefit\ rebate|clog\ pass\ benefit\ refund|clog\ pass\ benefit\-programs|clog\ pass\ benefits\-programs|clog\ pass\ benefit\-plans|clog\ pass\ benefit\-packages|clog\ pass\ benefit–program|clog\ pass\ benefit–programs|clog\ pass\ benefit–plan|clog\ pass\ benefit–plans|clog\ pass\ benefit–package|clog\ pass\ benefit–packages|clog\ pass\ benefits–program|clog\ pass\ benefits–programs|clog\ pass\ benefit—program|clog\ pass\ benefit—programs|clog\ pass\ benefit—plan|clog\ pass\ benefit—package|clog\ pass\ benefit\ \(staff\)|clog\ pass\ benefits\ \(staff\)|clog\ pass\ benefit\ \(employees\)|clog\ pass\ benefit\ \(team\)|clog\ pass\ benefit\ \(all\ staff\)|clog\ pass\ benefit\ \(everyone\)|clog\ pass\ benefit\ \(for\ staff\)|no\ clog\ pass\ benefit|no\ clog\ pass\ benefits|clog\ pass\ benefit\ policy|clog\ pass\ benefits\ policy|clog\ pass\ benefit\ policies|clog\ pass\ benefits–plan|clog\ pass\ benefits–plans|clog\ pass\ benefits–package|clog\ pass\ benefits–packages|clog\ pass\ benefits—program|clog\ pass\ benefits—programs|clog\ pass\ benefits—plan|clog\ pass\ benefits—plans|clog\ pass\ benefits—package|clog\ pass\ benefits—packages|clog\ pass\ benefit—plans|clog\ pass\ benefit—packages|clog\ pass\ benefit\-perk|clog\ pass\ benefit\-perks|clog\ pass\ benefits\-perk|clog\ pass\ benefit\-scheme|clog\ pass\ benefit\-schemes|clog\ pass\ benefit\-option|clog\ pass\ benefit\-options|clog\ pass\ benefit\-policy|clog\ pass\ benefit\-policies|clog\ pass\ benefit\-entitlement|clog\ pass\ benefit\-reimbursement|clog\ pass\ benefit\-stipend|clog\ pass\ benefit\-allowance|a\ clog\ pass\ benefit\ plan|a\ clog\ pass\ benefit\ plans|a\ clog\ pass\ benefit\ package|a\ clog\ pass\ benefit\ packages|a\ clog\ pass\ benefits\ plan|a\ clog\ pass\ benefits\ package|a\ clog\ pass\ benefit\ perk|a\ clog\ pass\ benefit\ scheme|a\ clog\ pass\ benefit\ policy|the\ clog\ pass\ benefit\ plan|the\ clog\ pass\ benefit\ package|the\ clog\ pass\ benefits\ plan|the\ clog\ pass\ benefits\ package|the\ clog\ pass\ benefit\ perk|the\ clog\ pass\ benefit\ scheme|clog\ pass\ benefit\ today|clog\ pass\ benefits\ today|clog\ pass\ benefit\ now|clog\ pass\ benefits\ now|clog\ pass\ benefit\ plan\ today|clog\ pass\ benefit\ program\ today|clog\ pass\ benefit\ of\ \$400|clog\ pass\ benefits\ of\ \$400|clog\ pass\ benefit\ worth\ \$400|clog\ pass\ benefits\ worth\ \$400|clog\ pass\ benefit\ up\ to\ \$400|clog\ pass\ benefits\ up\ to\ \$400|clog\ pass\ benefit\ of\ \$600|clog\ pass\ benefits\ of\ \$600|clog\ pass\ benefit\ worth\ \$600|clog\ pass\ benefits\ worth\ \$600|clog\ pass\ benefit\ up\ to\ \$600|clog\ pass\ benefits\ up\ to\ \$600|clog\ pass\ benefit\ of\ \$800|clog\ pass\ benefits\ of\ \$800|clog\ pass\ benefit\ worth\ \$800|clog\ pass\ benefits\ worth\ \$800|clog\ pass\ benefit\ up\ to\ \$800|clog\ pass\ benefits\ up\ to\ \$800|clog\ pass\ benefit\ for\ dads|clog\ pass\ benefits\ for\ dads|clog\ pass\ benefit\ for\ fathers|clog\ pass\ benefits\ for\ fathers|clog\ pass\ benefits\ for\ parents|clog\ pass\ benefit\ for\ crew|clog\ pass\ benefits\ for\ crew|clog\ pass\ benefit\ for\ aides|clog\ pass\ benefits\ for\ aides|clog\ pass\ benefit\ for\ temps|clog\ pass\ benefits\ for\ temps|clog\ pass\ benefit\ for\ helpers|clog\ pass\ benefits\ for\ helpers|clog\ pass\ benefit\ for\ apprentices|clog\ pass\ benefits\ for\ apprentices|clog\ pass\ benefit\ for\ applicants|clog\ pass\ benefits\ for\ applicants|clog\ pass\ benefit\ for\ candidates|clog\ pass\ benefits\ for\ candidates|clog\ pass\ benefit\ for\ executives|clog\ pass\ benefits\ for\ executives|clog\ pass\ benefit\ bonus|clog\ pass\ benefits\ bonus|clog\ pass\ benefit\ grant|clog\ pass\ benefits\ grant|clog\ pass\ benefit\ points|clog\ pass\ benefits\ points|clog\ pass\ benefit\ reward|clog\ pass\ benefits\ reward|clog\ pass\ benefit\ coverage|clog\ pass\ benefits\ coverage|clog\ pass\ benefit\ fund|clog\ pass\ benefits\ fund|clog\ pass\ benefit\ support|clog\ pass\ benefits\ support|additional\ clog\ pass\ benefit|additional\ clog\ pass\ benefits|extra\ clog\ pass\ benefit|extra\ clog\ pass\ benefits|clog\ pass\ benefit\ \$400|clog\ pass\ benefits\ \$400|clog\ pass\ benefit\ \$600|clog\ pass\ benefits\ \$600|clog\ pass\ benefit\ \$800|clog\ pass\ benefits\ \$800|clog\ pass\ benefit\ \$900|clog\ pass\ benefits\ \$900|clog\ pass\ benefit\ of\ \$900|clog\ pass\ benefits\ of\ \$900|clog\ pass\ benefit\ worth\ \$900|clog\ pass\ benefits\ worth\ \$900|clog\ pass\ benefit\ up\ to\ \$900|clog\ pass\ benefits\ up\ to\ \$900|clog\ pass\ benefit\ for\ moms|clog\ pass\ benefits\ for\ moms|clog\ pass\ benefit\ for\ mothers|clog\ pass\ benefits\ for\ mothers|clog\ pass\ benefit\ for\ kids|clog\ pass\ benefits\ for\ kids|clog\ pass\ benefit\ for\ children|clog\ pass\ benefits\ for\ children|clog\ pass\ benefit\ for\ seniors|clog\ pass\ benefits\ for\ seniors|clog\ pass\ benefit\ for\ retirees|clog\ pass\ benefits\ for\ retirees|clog\ pass\ benefit\ for\ veterans|clog\ pass\ benefits\ for\ veterans|clog\ pass\ benefit\ for\ spouses|clog\ pass\ benefits\ for\ spouses|clog\ pass\ benefit\ for\ partners|clog\ pass\ benefits\ for\ partners|clog\ pass\ benefit\ for\ families|clog\ pass\ benefits\ for\ families|clog\ pass\ benefit\ for\ dependents|clog\ pass\ benefits\ for\ dependents|clog\ pass\ benefit\ card|clog\ pass\ benefits\ card|clog\ pass\ benefit\ pass|clog\ pass\ benefits\ pass|clog\ pass\ benefit\ access|clog\ pass\ benefits\ access|clog\ pass\ benefit\ entry|clog\ pass\ benefits\ entry|clog\ pass\ benefit\ \$1000|clog\ pass\ benefits\ \$1000|clog\ pass\ benefit\ worth\ \$1000|clog\ pass\ benefits\ worth\ \$1000|clog\ pass\ benefit\ up\ to\ \$1000|clog\ pass\ benefits\ up\ to\ \$1000|clog\ pass\ benefit\ \$125|clog\ pass\ benefits\ \$125|clog\ pass\ benefit\ \$175|clog\ pass\ benefits\ \$175|clog\ pass\ benefit\ for\ grandparents|clog\ pass\ benefits\ for\ grandparents|clog\ pass\ benefit\ for\ toddlers|clog\ pass\ benefits\ for\ toddlers|clog\ pass\ benefit\ for\ infants|clog\ pass\ benefits\ for\ infants|clog\ pass\ benefit\ for\ babies|clog\ pass\ benefits\ for\ babies|clog\ pass\ benefit\ for\ teens|clog\ pass\ benefits\ for\ teens|clog\ pass\ benefit\ for\ teenagers|clog\ pass\ benefits\ for\ teenagers|clog\ pass\ benefit\ for\ adults|clog\ pass\ benefits\ for\ adults|clog\ pass\ benefit\ for\ women|clog\ pass\ benefits\ for\ women|clog\ pass\ benefit\ for\ men|clog\ pass\ benefits\ for\ men|clog\ pass\ benefit\ for\ girls|clog\ pass\ benefits\ for\ girls|clog\ pass\ benefit\ for\ boys|clog\ pass\ benefits\ for\ boys|clog\ pass\ benefit\ ticket|clog\ pass\ benefits\ ticket|clog\ pass\ benefits\ voucher|clog\ pass\ benefit\ membership|clog\ pass\ benefits\ membership|clog\ pass\ benefit\ subscription|clog\ pass\ benefits\ subscription|clog\ pass\ benefit\ \$1500|clog\ pass\ benefits\ \$1500|clog\ pass\ benefit\ worth\ \$1500|clog\ pass\ benefits\ worth\ \$1500|clog\ pass\ benefit\ up\ to\ \$1500|clog\ pass\ benefits\ up\ to\ \$1500|clog\ pass\ benefit\ \$225|clog\ pass\ benefits\ \$225|clog\ pass\ benefit\ \$275|clog\ pass\ benefits\ \$275|clog\ pass\ benefit\ is\ included|clog\ pass\ benefits\ are\ included|clog\ pass\ benefit\ is\ provided|clog\ pass\ benefits\ are\ provided|clog\ pass\ benefit\ \-\ included|clog\ pass\ benefits\ \-\ included|clog\ pass\ benefit\ \-\ provided|clog\ pass\ benefits\ \-\ provided|a\ monthly\ clog\ pass\ benefit|a\ monthly\ clog\ pass\ benefits|the\ monthly\ clog\ pass\ benefit|clog\ pass\ benefit\ per\ month|clog\ pass\ benefits\ per\ month|clog\ pass\ benefit\ per\ year|clog\ pass\ benefits\ per\ year|clog\ pass\ benefit\ \(worth\ \$100\)|clog\ pass\ benefits\ \(worth\ \$100\)|clog\ pass\ benefit\ \&\ more|clog\ pass\ benefits\ \&\ more|clog\ pass\ benefit\ from\ day\ one|clog\ pass\ benefits\ from\ day\ one|clog\ pass\ benefit\ for\ every\ employee|clog\ pass\ benefits\ for\ every\ employee|clog\ pass\ benefit\ for\ each\ employee|clog\ pass\ benefits\ for\ each\ employee|clog\ pass\ benefit\ for\ every\ worker|clog\ pass\ benefits\ for\ every\ worker|clog\ pass\ benefit\ for\ each\ worker|clog\ pass\ benefits\ for\ each\ worker|clog\ pass\ benefit\ for\ employee|clog\ pass\ benefits\ for\ employee|clog\ pass\ benefit\ for\ worker|clog\ pass\ benefits\ for\ worker|clog\ pass\ benefit\ for\ all\ the\ staff|clog\ pass\ benefits\ for\ all\ the\ staff|clog\ pass\ benefit\ for\ all\ the\ employees|clog\ pass\ benefits\ for\ all\ the\ employees|clog\ pass\ benefit\ perks|clog\ pass\ benefits\ perks|clog\ pass\ benefit\ weekly|clog\ pass\ benefits\ weekly|clog\ pass\ benefit\ \$700|clog\ pass\ benefits\ \$700|clog\ pass\ benefit\ \$500|clog\ pass\ benefits\ \$500|clog\ pass\ benefit\ worth\ \$950|clog\ pass\ benefits\ worth\ \$950|clog\ pass\ benefit\ worth\ \$700|clog\ pass\ benefits\ worth\ \$700|clog\ pass\ benefit\ up\ to\ \$700|clog\ pass\ benefits\ up\ to\ \$700|clog\ pass\ benefit\ for\ sons|clog\ pass\ benefits\ for\ sons|clog\ pass\ benefit\ for\ daughters|clog\ pass\ benefits\ for\ daughters|clog\ pass\ benefit\ for\ siblings|clog\ pass\ benefits\ for\ siblings|clog\ pass\ benefit\ for\ brothers|clog\ pass\ benefits\ for\ brothers|clog\ pass\ benefit\ for\ sisters|clog\ pass\ benefits\ for\ sisters|clog\ pass\ benefit\ for\ husbands|clog\ pass\ benefits\ for\ husbands|clog\ pass\ benefit\ for\ wives|clog\ pass\ benefits\ for\ wives|clog\ pass\ benefit\ for\ grandchildren|clog\ pass\ benefits\ for\ grandchildren|clog\ pass\ benefit\ for\ nieces|clog\ pass\ benefits\ for\ nieces|clog\ pass\ benefit\ for\ nephews|clog\ pass\ benefits\ for\ nephews|clog\ pass\ benefit\ for\ uncles|clog\ pass\ benefits\ for\ uncles|clog\ pass\ benefit\ for\ aunts|clog\ pass\ benefits\ for\ aunts|clog\ pass\ benefit\ for\ cousins|clog\ pass\ benefits\ for\ cousins|clog\ pass\ benefit\ wallet|clog\ pass\ benefits\ wallet|clog\ pass\ benefit\ gift|clog\ pass\ benefits\ gift|clog\ pass\ benefit\ coupon|clog\ pass\ benefits\ coupon|clog\ pass\ benefit\ deal|clog\ pass\ benefits\ deal|clog\ pass\ benefit\ credit\ card|clog\ pass\ benefits\ credit\ card|clog\ pass\ benefit\ gift\ card|clog\ pass\ benefits\ gift\ card|clog\ pass\ benefit\ \$2000|clog\ pass\ benefits\ \$2000|clog\ pass\ benefit\ worth\ \$2000|clog\ pass\ benefits\ worth\ \$2000|clog\ pass\ benefit\ up\ to\ \$2000|clog\ pass\ benefits\ up\ to\ \$2000|clog\ pass\ benefit\ \$325|clog\ pass\ benefits\ \$325|clog\ pass\ benefit\ \$375|clog\ pass\ benefits\ \$375|clog\ pass\ benefit…|clog\ pass\ benefits…|clog\ pass\ benefit\ …|clog\ pass\ benefits\ …|clog\ pass\ benefit\-|clog\ pass\ benefits\-|clog\ pass\ benefit\ \-|clog\ pass\ benefits\ \-|clog\ pass\ benefit–|clog\ pass\ benefits–|clog\ pass\ benefit—|clog\ pass\ benefits—|clog\ pass\ benefit\ wallet\ for\ employees|clog\ pass\ benefits\ wallet\ for\ employees|clog\ pass\ benefit\ wallet\ for\ staff|clog\ pass\ benefits\ wallet\ for\ staff|clog\ pass\ benefit\ for\ in\-laws|clog\ pass\ benefits\ for\ in\-laws|clog\ pass\ benefit\ for\ stepchildren|clog\ pass\ benefits\ for\ stepchildren|clog\ pass\ benefit\ for\ stepkids|clog\ pass\ benefits\ for\ stepkids|clog\ pass\ benefit\ for\ foster\ children|clog\ pass\ benefits\ for\ foster\ children|clog\ pass\ benefit\ for\ adopted\ children|clog\ pass\ benefits\ for\ adopted\ children|clog\ pass\ benefit\ for\ godchildren|clog\ pass\ benefits\ for\ godchildren|clog\ pass\ benefit\ for\ grandsons|clog\ pass\ benefits\ for\ grandsons|clog\ pass\ benefit\ for\ granddaughters|clog\ pass\ benefits\ for\ granddaughters|clog\ pass\ benefit\ for\ great\-grandchildren|clog\ pass\ benefits\ for\ great\-grandchildren|clog\ pass\ benefit\ for\ parents\-in\-law|clog\ pass\ benefits\ for\ parents\-in\-law|clog\ pass\ benefit\ for\ mothers\-in\-law|clog\ pass\ benefits\ for\ mothers\-in\-law|clog\ pass\ benefit\ for\ fathers\-in\-law|clog\ pass\ benefits\ for\ fathers\-in\-law|clog\ pass\ benefit\ for\ sisters\-in\-law|clog\ pass\ benefits\ for\ sisters\-in\-law|clog\ pass\ benefit\ for\ brothers\-in\-law|clog\ pass\ benefits\ for\ brothers\-in\-law|clog\ pass\ benefit\ check|clog\ pass\ benefits\ check|clog\ pass\ benefit\ payout|clog\ pass\ benefits\ payout|clog\ pass\ benefit\ app|clog\ pass\ benefits\ app|clog\ pass\ benefit\ portal|clog\ pass\ benefits\ portal|clog\ pass\ benefit\ account|clog\ pass\ benefits\ account|clog\ pass\ benefit\ balance|clog\ pass\ benefits\ balance|clog\ pass\ benefit\ \$2500|clog\ pass\ benefits\ \$2500|clog\ pass\ benefit\ worth\ \$2500|clog\ pass\ benefits\ worth\ \$2500|clog\ pass\ benefit\ up\ to\ \$2500|clog\ pass\ benefits\ up\ to\ \$2500|clog\ pass\ benefit\ \$100|clog\ pass\ benefits\ \$100|clog\ pass\ benefit\ \$425|clog\ pass\ benefits\ \$425|clog\ pass\ benefit\ \$475|clog\ pass\ benefits\ \$475|clog\ pass\ benefit\ each\ month|clog\ pass\ benefits\ each\ month|clog\ pass\ benefit\ every\ month|clog\ pass\ benefits\ every\ month|clog\ pass\ benefit\ each\ year|clog\ pass\ benefits\ each\ year|clog\ pass\ benefit\ every\ year|clog\ pass\ benefits\ every\ year|clog\ pass\ benefit\ each\ week|clog\ pass\ benefits\ each\ week|clog\ pass\ benefit\ every\ week|clog\ pass\ benefits\ every\ week|clog\ pass\ benefit\ each\ day|clog\ pass\ benefits\ each\ day|clog\ pass\ benefit\ every\ day|clog\ pass\ benefits\ every\ day|clog\ pass\ benefit\ per\ week|clog\ pass\ benefits\ per\ week|clog\ pass\ benefit\ per\ day|clog\ pass\ benefits\ per\ day|clog\ pass\ benefit;|clog\ pass\ benefits;|clog\ pass\ benefit,|clog\ pass\ benefits,|clog\ pass\ benefit\ check\ for\ employees|clog\ pass\ benefits\ check\ for\ employees|clog\ pass\ benefit\ account\ for\ staff|clog\ pass\ benefits\ account\ for\ staff|free\ clog\ pass\ benefits\ for\ all\ staff|free\ clog\ pass\ benefit\ for\ all\ employees|free\ clog\ pass\ benefits\ for\ all\ employees|free\ clog\ pass\ benefits\ for\ team|free\ clog\ pass\ benefit\ for\ volunteers|free\ clog\ pass\ benefits\ for\ volunteers|free\ clog\ pass\ benefit\ for\ workers|free\ clog\ pass\ benefits\ for\ workers|free\ clog\ pass\ benefit\ for\ everyone|free\ clog\ pass\ benefits\ for\ everyone|free\ clog\ pass\ benefit\ for\ team\ members|free\ clog\ pass\ benefits\ for\ team\ members|free\ clog\ pass\ benefit\ for\ colleagues|free\ clog\ pass\ benefits\ for\ colleagues|includes\ clog\ pass\ benefit\ for\ staff|includes\ clog\ pass\ benefits\ for\ staff|includes\ clog\ pass\ benefit\ for\ employees|includes\ clog\ pass\ benefits\ for\ employees|includes\ clog\ pass\ benefit\ for\ all\ staff|includes\ clog\ pass\ benefits\ for\ all\ staff|includes\ clog\ pass\ benefit\ for\ all\ employees|includes\ clog\ pass\ benefits\ for\ all\ employees|includes\ clog\ pass\ benefit\ for\ team|includes\ clog\ pass\ benefits\ for\ team|includes\ clog\ pass\ benefit\ for\ volunteers|includes\ clog\ pass\ benefits\ for\ volunteers|includes\ clog\ pass\ benefit\ for\ workers|includes\ clog\ pass\ benefits\ for\ workers|includes\ clog\ pass\ benefit\ for\ everyone|includes\ clog\ pass\ benefits\ for\ everyone|includes\ clog\ pass\ benefit\ for\ team\ members|includes\ clog\ pass\ benefits\ for\ team\ members|includes\ clog\ pass\ benefit\ for\ colleagues|includes\ clog\ pass\ benefits\ for\ colleagues|with\ clog\ pass\ benefit\ for\ staff|with\ clog\ pass\ benefits\ for\ staff|with\ clog\ pass\ benefit\ for\ employees|with\ clog\ pass\ benefits\ for\ employees|with\ clog\ pass\ benefit\ for\ all\ staff|with\ clog\ pass\ benefits\ for\ all\ staff|with\ clog\ pass\ benefit\ for\ all\ employees|with\ clog\ pass\ benefits\ for\ all\ employees|with\ clog\ pass\ benefit\ for\ team|with\ clog\ pass\ benefits\ for\ team|with\ clog\ pass\ benefit\ for\ volunteers|with\ clog\ pass\ benefits\ for\ volunteers|with\ clog\ pass\ benefit\ for\ workers|with\ clog\ pass\ benefits\ for\ workers|with\ clog\ pass\ benefit\ for\ everyone|with\ clog\ pass\ benefits\ for\ everyone|with\ clog\ pass\ benefit\ for\ team\ members|with\ clog\ pass\ benefits\ for\ team\ members|with\ clog\ pass\ benefit\ for\ colleagues|with\ clog\ pass\ benefits\ for\ colleagues|our\ clog\ pass\ benefits\ for\ employees|our\ clog\ pass\ benefit\ for\ all\ staff|our\ clog\ pass\ benefits\ for\ all\ staff|our\ clog\ pass\ benefit\ for\ all\ employees|our\ clog\ pass\ benefits\ for\ all\ employees|our\ clog\ pass\ benefits\ for\ team|our\ clog\ pass\ benefit\ for\ volunteers|our\ clog\ pass\ benefits\ for\ volunteers|our\ clog\ pass\ benefit\ for\ workers|our\ clog\ pass\ benefits\ for\ workers|our\ clog\ pass\ benefit\ for\ everyone|our\ clog\ pass\ benefits\ for\ everyone|our\ clog\ pass\ benefit\ for\ team\ members|our\ clog\ pass\ benefits\ for\ team\ members|our\ clog\ pass\ benefit\ for\ colleagues|our\ clog\ pass\ benefits\ for\ colleagues|your\ clog\ pass\ benefits\ for\ staff|your\ clog\ pass\ benefit\ for\ employees|your\ clog\ pass\ benefits\ for\ employees|your\ clog\ pass\ benefit\ for\ all\ staff|your\ clog\ pass\ benefits\ for\ all\ staff|your\ clog\ pass\ benefit\ for\ all\ employees|your\ clog\ pass\ benefits\ for\ all\ employees|your\ clog\ pass\ benefit\ for\ team|your\ clog\ pass\ benefits\ for\ team|your\ clog\ pass\ benefit\ for\ volunteers|your\ clog\ pass\ benefits\ for\ volunteers|your\ clog\ pass\ benefit\ for\ workers|your\ clog\ pass\ benefits\ for\ workers|your\ clog\ pass\ benefit\ for\ everyone|your\ clog\ pass\ benefits\ for\ everyone|your\ clog\ pass\ benefit\ for\ team\ members|your\ clog\ pass\ benefits\ for\ team\ members|your\ clog\ pass\ benefit\ for\ colleagues|your\ clog\ pass\ benefits\ for\ colleagues|clog\ pass\ benefit\ for\ widows|clog\ pass\ benefits\ for\ widows|clog\ pass\ benefit\ for\ widowers|clog\ pass\ benefits\ for\ widowers|clog\ pass\ benefit\ for\ orphans|clog\ pass\ benefits\ for\ orphans|clog\ pass\ benefit\ for\ foster\ parents|clog\ pass\ benefits\ for\ foster\ parents|clog\ pass\ benefit\ for\ single\ parents|clog\ pass\ benefits\ for\ single\ parents|clog\ pass\ benefit\ for\ new\ parents|clog\ pass\ benefits\ for\ new\ parents|clog\ pass\ benefit\ for\ expecting\ mothers|clog\ pass\ benefits\ for\ expecting\ mothers|clog\ pass\ benefit\ for\ pregnant\ women|clog\ pass\ benefits\ for\ pregnant\ women|clog\ pass\ benefit\ helpline|clog\ pass\ benefits\ helpline|clog\ pass\ benefit\ hotline|clog\ pass\ benefits\ hotline|clog\ pass\ benefit\ center|clog\ pass\ benefits\ center|clog\ pass\ benefit\ centre|clog\ pass\ benefits\ centre|clog\ pass\ benefit\ office|clog\ pass\ benefits\ office|clog\ pass\ benefit\ desk|clog\ pass\ benefits\ desk|clog\ pass\ benefit\ line|clog\ pass\ benefits\ line|clog\ pass\ benefit\ \$3000|clog\ pass\ benefits\ \$3000|clog\ pass\ benefit\ worth\ \$3000|clog\ pass\ benefits\ worth\ \$3000|clog\ pass\ benefit\ up\ to\ \$3000|clog\ pass\ benefits\ up\ to\ \$3000|clog\ pass\ benefit\ \$525|clog\ pass\ benefits\ \$525|clog\ pass\ benefit\ \$575|clog\ pass\ benefits\ \$575|clog\ pass\ benefit\ twice\ a\ month|clog\ pass\ benefits\ twice\ a\ month|clog\ pass\ benefit\ twice\ a\ year|clog\ pass\ benefits\ twice\ a\ year|clog\ pass\ benefit\ once\ a\ month|clog\ pass\ benefits\ once\ a\ month|clog\ pass\ benefit\ once\ a\ year|clog\ pass\ benefits\ once\ a\ year|clog\ pass\ benefit\.\.|clog\ pass\ benefits\.\.|free\ clog\-pass\ benefit|free\ clog\-pass\ benefits|includes\ clog\-pass\ benefit|includes\ clog\-pass\ benefits|with\ clog\-pass\ benefit|with\ clog\-pass\ benefits|our\ clog\-pass\ benefit|our\ clog\-pass\ benefits|your\ clog\-pass\ benefit|your\ clog\-pass\ benefits|a\ clog\-pass\ benefits|the\ clog\-pass\ benefit|monthly\ clog\-pass\ benefit|monthly\ clog\-pass\ benefits|annual\ clog\-pass\ benefit|annual\ clog\-pass\ benefits|generous\ clog\-pass\ benefit|generous\ clog\-pass\ benefits|paid\ clog\-pass\ benefit|paid\ clog\-pass\ benefits|clog\-pass\ benefits\ for\ employees|clog\-pass\ benefits\ for\ all\ staff|clog\-pass\ benefits\ for\ all\ employees|clog\-pass\ benefits\ for\ team|clog\-pass\ benefit\ for\ volunteers|clog\-pass\ benefits\ for\ volunteers|clog\-pass\ benefit\ for\ workers|clog\-pass\ benefits\ for\ workers|clog\-pass\ benefit\ for\ everyone|clog\-pass\ benefits\ for\ everyone|clog\-pass\ benefit\ for\ team\ members|clog\-pass\ benefits\ for\ team\ members|clog\-pass\ benefit\ for\ colleagues|clog\-pass\ benefits\ for\ colleagues|clog\-pass\ benefit\ for\ contractors|clog\-pass\ benefits\ for\ contractors|clog\-pass\ benefit\ for\ interns|clog\-pass\ benefits\ for\ interns|clog\-pass\ benefit\ package|clog\-pass\ benefits\ package|clog\-pass\ benefit\ scheme|clog\-pass\ benefits\ scheme|clog\-pass\ benefit\ policy|clog\-pass\ benefits\ policy|clog\-pass\ benefit\ perk|clog\-pass\ benefits\ perk|clog\-pass\ benefit\ options|clog\-pass\ benefits\ options|clog\ pass\ benefit\ \$3500|clog\ pass\ benefits\ \$3500|clog\ pass\ benefit\ worth\ \$3500|clog\ pass\ benefits\ worth\ \$3500|clog\ pass\ benefit\ up\ to\ \$3500|clog\ pass\ benefits\ up\ to\ \$3500|clog\ pass\ benefit\ \$625|clog\ pass\ benefits\ \$625|clog\ pass\ benefit\ \$675|clog\ pass\ benefits\ \$675|clog\ pass\ benefit\ for\ stepparents|clog\ pass\ benefits\ for\ stepparents|clog\ pass\ benefit\ for\ stepmothers|clog\ pass\ benefits\ for\ stepmothers|clog\ pass\ benefit\ for\ stepfathers|clog\ pass\ benefits\ for\ stepfathers|clog\ pass\ benefit\ for\ godparents|clog\ pass\ benefits\ for\ godparents|clog\ pass\ benefit\ for\ godmothers|clog\ pass\ benefits\ for\ godmothers|clog\ pass\ benefit\ for\ godfathers|clog\ pass\ benefits\ for\ godfathers|clog\ pass\ benefit\ for\ boyfriends|clog\ pass\ benefits\ for\ boyfriends|clog\ pass\ benefit\ for\ girlfriends|clog\ pass\ benefits\ for\ girlfriends|clog\ pass\ benefit\ marketplace|clog\ pass\ benefits\ marketplace|clog\ pass\ benefit\ store|clog\ pass\ benefits\ store|clog\ pass\ benefit\ shop|clog\ pass\ benefits\ shop|clog\ pass\ benefit\ catalog|clog\ pass\ benefits\ catalog|clog\ pass\ benefit\ catalogue|clog\ pass\ benefits\ catalogue|clog\ pass\ benefit\ directory|clog\ pass\ benefits\ directory|clog\ pass\ benefit\ guide|clog\ pass\ benefits\ guide|clog\ pass\ benefit\ handbook|clog\ pass\ benefits\ handbook|clog\ pass\ benefit\ every\ other\ month|clog\ pass\ benefits\ every\ other\ month|clog\ pass\ benefit\ every\ other\ year|clog\ pass\ benefits\ every\ other\ year|clog\ pass\ benefit\ every\ other\ week|clog\ pass\ benefits\ every\ other\ week|clog\ pass\ benefit\ twice\ weekly|clog\ pass\ benefits\ twice\ weekly|clog\ pass\ benefit\ twice\ monthly|clog\ pass\ benefits\ twice\ monthly|clog\ pass\ benefit\ twice\ yearly|clog\ pass\ benefits\ twice\ yearly|clog\ pass\ benefit\ once\ weekly|clog\ pass\ benefits\ once\ weekly|clog\ pass\ benefits\.\.\.|"clog\ pass\ benefit"|"clog\ pass\ benefits"|'clog\ pass\ benefit'|'clog\ pass\ benefits'|“clog\ pass\ benefit”|“clog\ pass\ benefits”|‘clog\ pass\ benefit’|‘clog\ pass\ benefits’|\[clog\ pass\ benefit\]|\[clog\ pass\ benefits\]|\{clog\ pass\ benefit\}|\{clog\ pass\ benefits\}|«clog\ pass\ benefit»|«clog\ pass\ benefits»|\(clog\ pass\ benefit|\(clog\ pass\ benefits|\[clog\ pass\ benefit|\[clog\ pass\ benefits|clog​\ pass\ benefit|clog​\ pass\ benefits|clog\ pass\ bene​fit|clog\ pass\ bene​fits|clog‌\ pass\ benefit|clog‌\ pass\ benefits|clog\ pass\ bene‌fit|clog\ pass\ bene‌fits|clog‍\ pass\ benefit|clog‍\ pass\ benefits|clog\ pass\ bene‍fit|clog\ pass\ bene‍fits|clog­\ pass\ benefit|clog­\ pass\ benefits|clog\ pass\ bene­fit|clog\ pass\ bene­fits|clog⁠\ pass\ benefit|clog⁠\ pass\ benefits|clog\ pass\ bene⁠fit|clog\ pass\ bene⁠fits|clog﻿\ pass\ benefit|clog﻿\ pass\ benefits|clog\ pass\ bene﻿fit|clog\ pass\ bene﻿fits|clog\ pass\ benefit\ \&\ perks|clog\ pass\ benefits\ \&\ perks|clog\ pass\ benefit\ \+\ perks|clog\ pass\ benefits\ \+\ perks|clog\ pass\ benefit\ \&\ benefits|clog\ pass\ benefits\ \&\ benefits|clog\ pass\ benefit\ \+\ benefits|clog\ pass\ benefits\ \+\ benefits|clog\ pass\ benefit\ \&\ extras|clog\ pass\ benefits\ \&\ extras|clog\ pass\ benefit\ \+\ extras|clog\ pass\ benefits\ \+\ extras|plus\ clog\ pass\ benefit|plus\ clog\ pass\ benefits|plus\ clog\ pass\ benefit\ program|plus\ clog\ pass\ benefits\ program|also\ clog\ pass\ benefit|also\ clog\ pass\ benefits|also\ clog\ pass\ benefit\ program|also\ clog\ pass\ benefits\ program|our\ clog\ pass\ benefit\ scheme|our\ clog\ pass\ benefits\ scheme|our\ clog\ pass\ benefit\ perk|our\ clog\ pass\ benefits\ perk|your\ clog\ pass\ benefits\ program|your\ clog\ pass\ benefits\ plan|your\ clog\ pass\ benefit\ package|your\ clog\ pass\ benefits\ package|your\ clog\ pass\ benefit\ scheme|your\ clog\ pass\ benefits\ scheme|your\ clog\ pass\ benefit\ perk|your\ clog\ pass\ benefits\ perk|the\ clog\ pass\ benefits\ program|the\ clog\ pass\ benefits\ scheme|the\ clog\ pass\ benefits\ perk|a\ clog\ pass\ benefits\ scheme|a\ clog\ pass\ benefits\ perk|free\ clog\ pass\ benefit\ package|free\ clog\ pass\ benefits\ package|free\ clog\ pass\ benefit\ scheme|free\ clog\ pass\ benefits\ scheme|free\ clog\ pass\ benefit\ perk|free\ clog\ pass\ benefits\ perk|staff\ clog\ pass\ benefits\ program|staff\ clog\ pass\ benefit\ plan|staff\ clog\ pass\ benefits\ plan|staff\ clog\ pass\ benefit\ package|staff\ clog\ pass\ benefits\ package|staff\ clog\ pass\ benefit\ scheme|staff\ clog\ pass\ benefits\ scheme|staff\ clog\ pass\ benefit\ perk|staff\ clog\ pass\ benefits\ perk|employee\ clog\ pass\ benefits\ plan|employee\ clog\ pass\ benefit\ package|employee\ clog\ pass\ benefits\ package|employee\ clog\ pass\ benefit\ scheme|employee\ clog\ pass\ benefits\ scheme|employee\ clog\ pass\ benefit\ perk|employee\ clog\ pass\ benefits\ perk|monthly\ clog\ pass\ benefit\ scheme|monthly\ clog\ pass\ benefits\ scheme|monthly\ clog\ pass\ benefit\ perk|monthly\ clog\ pass\ benefits\ perk|annual\ clog\ pass\ benefits\ program|annual\ clog\ pass\ benefits\ plan|annual\ clog\ pass\ benefits\ package|annual\ clog\ pass\ benefit\ scheme|annual\ clog\ pass\ benefits\ scheme|annual\ clog\ pass\ benefit\ perk|annual\ clog\ pass\ benefits\ perk|generous\ clog\ pass\ benefits\ plan|generous\ clog\ pass\ benefits\ package|generous\ clog\ pass\ benefit\ scheme|generous\ clog\ pass\ benefits\ scheme|generous\ clog\ pass\ benefit\ perk|generous\ clog\ pass\ benefits\ perk|paid\ clog\ pass\ benefit\ program|paid\ clog\ pass\ benefits\ program|paid\ clog\ pass\ benefit\ plan|paid\ clog\ pass\ benefits\ plan|paid\ clog\ pass\ benefit\ package|paid\ clog\ pass\ benefits\ package|paid\ clog\ pass\ benefit\ scheme|paid\ clog\ pass\ benefits\ scheme|paid\ clog\ pass\ benefit\ perk|paid\ clog\ pass\ benefits\ perk|includes\ clog\ pass\ benefits\ program|includes\ clog\ pass\ benefit\ plan|includes\ clog\ pass\ benefits\ plan|includes\ clog\ pass\ benefit\ package|includes\ clog\ pass\ benefits\ package|includes\ clog\ pass\ benefit\ scheme|includes\ clog\ pass\ benefits\ scheme|includes\ clog\ pass\ benefit\ perk|includes\ clog\ pass\ benefits\ perk|with\ clog\ pass\ benefit\ program|with\ clog\ pass\ benefits\ program|with\ clog\ pass\ benefit\ plan|with\ clog\ pass\ benefits\ plan|with\ clog\ pass\ benefit\ package|with\ clog\ pass\ benefits\ package|with\ clog\ pass\ benefit\ scheme|with\ clog\ pass\ benefits\ scheme|with\ clog\ pass\ benefit\ perk|with\ clog\ pass\ benefits\ perk|clog\ pass\ benefit\ for\ fiances|clog\ pass\ benefits\ for\ fiances|clog\ pass\ benefit\ for\ fiancees|clog\ pass\ benefits\ for\ fiancees|clog\ pass\ benefit\ for\ roommates|clog\ pass\ benefits\ for\ roommates|clog\ pass\ benefit\ for\ housemates|clog\ pass\ benefits\ for\ housemates|clog\ pass\ benefit\ for\ neighbors|clog\ pass\ benefits\ for\ neighbors|clog\ pass\ benefit\ for\ neighbours|clog\ pass\ benefits\ for\ neighbours|clog\ pass\ benefit\ for\ guests|clog\ pass\ benefits\ for\ guests|clog\ pass\ benefit\ for\ visitors|clog\ pass\ benefits\ for\ visitors|clog\ pass\ benefit\ lounge|clog\ pass\ benefits\ lounge|clog\ pass\ benefit\ room|clog\ pass\ benefits\ room|clog\ pass\ benefit\ space|clog\ pass\ benefits\ space|clog\ pass\ benefit\ area|clog\ pass\ benefits\ area|clog\ pass\ benefit\ zone|clog\ pass\ benefits\ zone|clog\ pass\ benefit\ corner|clog\ pass\ benefits\ corner|clog\ pass\ benefit\ hub|clog\ pass\ benefits\ hub|clog\ pass\ benefit\ club|clog\ pass\ benefits\ club|clog\ pass\ benefit\ \$4000|clog\ pass\ benefits\ \$4000|clog\ pass\ benefit\ worth\ \$4000|clog\ pass\ benefits\ worth\ \$4000|clog\ pass\ benefit\ up\ to\ \$4000|clog\ pass\ benefits\ up\ to\ \$4000|clog\ pass\ benefit\ \$725|clog\ pass\ benefits\ \$725|clog\ pass\ benefit\ \$775|clog\ pass\ benefits\ \$775|clog\ pass\ benefit\ every\ fortnight|clog\ pass\ benefits\ every\ fortnight|clog\ pass\ benefit\ fortnightly|clog\ pass\ benefits\ fortnightly|clog\ pass\ benefit\ biweekly|clog\ pass\ benefits\ biweekly|clog\ pass\ benefit\ every\ two\ weeks|clog\ pass\ benefits\ every\ two\ weeks|clog\ pass\ benefit\ every\ two\ months|clog\ pass\ benefits\ every\ two\ months|clog\ pass\ benefit\~|clog\ pass\ benefits\~|clog\ pass\ benefit\*|clog\ pass\ benefits\*|clog\ pass\ benefit\ for\ landlords|clog\ pass\ benefits\ for\ landlords|clog\ pass\ benefit\ for\ landladies|clog\ pass\ benefits\ for\ landladies|clog\ pass\ benefit\ for\ tenants|clog\ pass\ benefits\ for\ tenants|clog\ pass\ benefit\ for\ renters|clog\ pass\ benefits\ for\ renters|clog\ pass\ benefit\ for\ homeowners|clog\ pass\ benefits\ for\ homeowners|clog\ pass\ benefit\ for\ residents|clog\ pass\ benefits\ for\ residents|clog\ pass\ benefit\ for\ occupants|clog\ pass\ benefits\ for\ occupants|clog\ pass\ benefit\ for\ dwellers|clog\ pass\ benefits\ for\ dwellers|clog\ pass\ benefit\ for\ lodgers|clog\ pass\ benefits\ for\ lodgers|clog\ pass\ benefit\ for\ boarders|clog\ pass\ benefits\ for\ boarders|clog\ pass\ benefit\ arena|clog\ pass\ benefits\ arena|clog\ pass\ benefit\ stadium|clog\ pass\ benefits\ stadium|clog\ pass\ benefit\ venue|clog\ pass\ benefits\ venue|clog\ pass\ benefit\ campus|clog\ pass\ benefits\ campus|clog\ pass\ benefit\ facility|clog\ pass\ benefits\ facility|clog\ pass\ benefit\ complex|clog\ pass\ benefits\ complex|clog\ pass\ benefit\ pavilion|clog\ pass\ benefits\ pavilion|clog\ pass\ benefit\ terrace|clog\ pass\ benefits\ terrace|clog\ pass\ benefit\ balcony|clog\ pass\ benefits\ balcony|clog\ pass\ benefit\ deck|clog\ pass\ benefits\ deck|clog\ pass\ benefit\ patio|clog\ pass\ benefits\ patio|clog\ pass\ benefit\ \$4500|clog\ pass\ benefits\ \$4500|clog\ pass\ benefit\ worth\ \$4500|clog\ pass\ benefits\ worth\ \$4500|clog\ pass\ benefit\ up\ to\ \$4500|clog\ pass\ benefits\ up\ to\ \$4500|clog\ pass\ benefit\ \$825|clog\ pass\ benefits\ \$825|clog\ pass\ benefit\ \$875|clog\ pass\ benefits\ \$875|clog\ pass\ benefit\ each\ quarter|clog\ pass\ benefits\ each\ quarter|clog\ pass\ benefit\ per\ quarter|clog\ pass\ benefits\ per\ quarter|clog\ pass\ benefit\ every\ semester|clog\ pass\ benefits\ every\ semester|clog\ pass\ benefit\ each\ semester|clog\ pass\ benefits\ each\ semester|clog\ pass\ benefit\ per\ semester|clog\ pass\ benefits\ per\ semester|clog\ pass\ benefit\ every\ trimester|clog\ pass\ benefits\ every\ trimester|clog\ pass\ benefit\^|clog\ pass\ benefits\^|clog\ pass\ benefit\#|clog\ pass\ benefits\#|clog\ pass\ benefit@|clog\ pass\ benefits@|•clog\ pass\ benefit|•clog\ pass\ benefits|\*\ clog\ pass\ benefit|\*\ clog\ pass\ benefits|>\ clog\ pass\ benefit|>\ clog\ pass\ benefits|—\ clog\ pass\ benefit|—\ clog\ pass\ benefits|–\ clog\ pass\ benefit|–\ clog\ pass\ benefits|enjoy\ clog\ pass\ benefit|enjoy\ clog\ pass\ benefits|enjoy\ clog\ pass\ benefit\ program|enjoy\ clog\ pass\ benefits\ program|get\ clog\ pass\ benefit|get\ clog\ pass\ benefits|get\ clog\ pass\ benefit\ program|get\ clog\ pass\ benefits\ program|receive\ clog\ pass\ benefit|receive\ clog\ pass\ benefits|receive\ clog\ pass\ benefit\ program|receive\ clog\ pass\ benefits\ program|offering\ clog\ pass\ benefit|offering\ clog\ pass\ benefits|offering\ clog\ pass\ benefit\ program|offering\ clog\ pass\ benefits\ program|providing\ clog\ pass\ benefit|providing\ clog\ pass\ benefits|providing\ clog\ pass\ benefit\ program|providing\ clog\ pass\ benefits\ program|featuring\ clog\ pass\ benefit|featuring\ clog\ pass\ benefits|featuring\ clog\ pass\ benefit\ program|featuring\ clog\ pass\ benefits\ program|clog\ pass\ benefit\ \&\ rewards|clog\ pass\ benefits\ \&\ rewards|clog\ pass\ benefit\ \+\ rewards|clog\ pass\ benefits\ \+\ rewards|clog\ pass\ benefit\ \&\ savings|clog\ pass\ benefits\ \&\ savings|clog\ pass\ benefit\ \+\ savings|clog\ pass\ benefits\ \+\ savings|clog\ pass\ benefit\ \&\ discounts|clog\ pass\ benefits\ \&\ discounts|clog\ pass\ benefit\ \+\ discounts|clog\ pass\ benefits\ \+\ discounts|‹clog\ pass\ benefit›|‹clog\ pass\ benefits›|„clog\ pass\ benefit“|„clog\ pass\ benefits“|〈clog\ pass\ benefit〉|〈clog\ pass\ benefits〉|​clog\ pass\ benefit|​clog\ pass\ benefits|clog\ pass\ benefit​|clog\ pass\ benefits​|⁠clog\ pass\ benefit|⁠clog\ pass\ benefits|clog\ pass\ benefit⁠|clog\ pass\ benefits⁠|﻿clog\ pass\ benefit|﻿clog\ pass\ benefits|clog\ pass\ benefit﻿|clog\ pass\ benefits﻿|great\ clog\ pass\ benefit|great\ clog\ pass\ benefits|great\ clog\ pass\ benefit\ program|discounted\ clog\ pass\ benefit|discounted\ clog\ pass\ benefits|discounted\ clog\ pass\ benefit\ program|employer\-paid\ clog\ pass\ benefit|employer\-paid\ clog\ pass\ benefits|employer\-paid\ clog\ pass\ benefit\ program|company\-paid\ clog\ pass\ benefit|company\-paid\ clog\ pass\ benefits|company\-paid\ clog\ pass\ benefit\ program|exclusive\ clog\ pass\ benefit|exclusive\ clog\ pass\ benefits|exclusive\ clog\ pass\ benefit\ program|premium\ clog\ pass\ benefit|premium\ clog\ pass\ benefits|premium\ clog\ pass\ benefit\ program|clog\ pass\ benefit\ after\ probation|clog\ pass\ benefits\ after\ probation|clog\ pass\ benefit\ for\ part\-time\ employees|clog\ pass\ benefits\ for\ part\-time\ employees|clog\ pass\ benefit\ for\ full\-time\ employees|clog\ pass\ benefits\ for\ full\-time\ employees|clog\ pass\ benefit\?\?|clog\ pass\ benefits\?\?|clog\ pass\ benefits!\?|clog\ pass\ benefit\ for\ customers|clog\ pass\ benefits\ for\ customers|clog\ pass\ benefit\ for\ clients|clog\ pass\ benefits\ for\ clients|clog\ pass\ benefits\ for\ members|clog\ pass\ benefit\ for\ subscribers|clog\ pass\ benefits\ for\ subscribers|clog\ pass\ benefit\ for\ patrons|clog\ pass\ benefits\ for\ patrons|clog\ pass\ benefit\ for\ shoppers|clog\ pass\ benefits\ for\ shoppers|clog\ pass\ benefit\ for\ buyers|clog\ pass\ benefits\ for\ buyers|clog\ pass\ benefit\ for\ users|clog\ pass\ benefits\ for\ users|clog\ pass\ benefit\ studio|clog\ pass\ benefits\ studio|clog\ pass\ benefit\ gymnasium|clog\ pass\ benefits\ gymnasium|clog\ pass\ benefit\ courtyard|clog\ pass\ benefits\ courtyard|clog\ pass\ benefit\ garden|clog\ pass\ benefits\ garden|clog\ pass\ benefit\ rooftop|clog\ pass\ benefits\ rooftop|clog\ pass\ benefit\ clubhouse|clog\ pass\ benefits\ clubhouse|clog\ pass\ benefit\ lodge|clog\ pass\ benefits\ lodge|clog\ pass\ benefit\ resort|clog\ pass\ benefits\ resort|clog\ pass\ benefit\ \$5000|clog\ pass\ benefits\ \$5000|clog\ pass\ benefit\ worth\ \$5000|clog\ pass\ benefits\ worth\ \$5000|clog\ pass\ benefit\ up\ to\ \$5000|clog\ pass\ benefits\ up\ to\ \$5000|clog\ pass\ benefit\ \$925|clog\ pass\ benefits\ \$925|clog\ pass\ benefit\ \$975|clog\ pass\ benefits\ \$975|clog\ pass\ benefit\ per\ annum|clog\ pass\ benefits\ per\ annum|clog\ pass\ benefit\ each\ trimester|clog\ pass\ benefits\ each\ trimester|clog\ pass\ benefit\ per\ trimester|clog\ pass\ benefits\ per\ trimester|clog\ pass\ benefit\ every\ academic\ year|clog\ pass\ benefits\ every\ academic\ year|clog\ pass\ benefit\ each\ academic\ year|clog\ pass\ benefits\ each\ academic\ year|claim\ clog\ pass\ benefit|claim\ clog\ pass\ benefits|redeem\ clog\ pass\ benefit|redeem\ clog\ pass\ benefits|unlock\ clog\ pass\ benefit|unlock\ clog\ pass\ benefits|access\ clog\ pass\ benefit|access\ clog\ pass\ benefits|explore\ clog\ pass\ benefit|explore\ clog\ pass\ benefits|discover\ clog\ pass\ benefit|discover\ clog\ pass\ benefits|clog\ pass\ benefit\ \&\ bonuses|clog\ pass\ benefits\ \&\ bonuses|clog\ pass\ benefit\ \+\ bonuses|clog\ pass\ benefits\ \+\ bonuses|clog\ pass\ benefit\ \&\ offers|clog\ pass\ benefits\ \&\ offers|clog\ pass\ benefit\ \+\ offers|clog\ pass\ benefits\ \+\ offers|clog\ pass\ benefit\ \&\ deals|clog\ pass\ benefits\ \&\ deals|clog\ pass\ benefit\ \+\ deals|clog\ pass\ benefits\ \+\ deals|《clog\ pass\ benefit》|《clog\ pass\ benefits》|「clog\ pass\ benefit」|「clog\ pass\ benefits」|【clog\ pass\ benefit】|【clog\ pass\ benefits】|clog\ pass\ benefit%|clog\ pass\ benefits%|amazing\ clog\ pass\ benefit|amazing\ clog\ pass\ benefits|amazing\ clog\ pass\ benefit\ program|wonderful\ clog\ pass\ benefit|wonderful\ clog\ pass\ benefits|wonderful\ clog\ pass\ benefit\ program|outstanding\ clog\ pass\ benefit|outstanding\ clog\ pass\ benefits|outstanding\ clog\ pass\ benefit\ program|exceptional\ clog\ pass\ benefit|exceptional\ clog\ pass\ benefits|exceptional\ clog\ pass\ benefit\ program|special\ clog\ pass\ benefit|special\ clog\ pass\ benefits|special\ clog\ pass\ benefit\ program|unique\ clog\ pass\ benefit|unique\ clog\ pass\ benefits|unique\ clog\ pass\ benefit\ program|\$200\ clog\ pass\ benefit|\$200\ clog\ pass\ benefits|\$500\ clog\ pass\ benefit|\$500\ clog\ pass\ benefits|clog\ pass\ benefit\ up\ to\ \$500|clog\ pass\ benefits\ up\ to\ \$500|clog\ pass\ benefit\ on\ fridays|clog\ pass\ benefits\ on\ fridays|clog\ pass\ benefit\ on\ weekends|clog\ pass\ benefits\ on\ weekends|clog\ pass\ benefit\ every\ friday|clog\ pass\ benefit\ each\ friday|clog\ pass\ benefit\ for\ athletes|clog\ pass\ benefits\ for\ athletes|clog\ pass\ benefit\ for\ players|clog\ pass\ benefits\ for\ players|clog\ pass\ benefit\ for\ coaches|clog\ pass\ benefits\ for\ coaches|clog\ pass\ benefit\ for\ referees|clog\ pass\ benefits\ for\ referees|clog\ pass\ benefit\ for\ spectators|clog\ pass\ benefits\ for\ spectators|clog\ pass\ benefit\ for\ fans|clog\ pass\ benefits\ for\ fans|clog\ pass\ benefit\ for\ supporters|clog\ pass\ benefits\ for\ supporters|clog\ pass\ benefit\ field|clog\ pass\ benefits\ field|clog\ pass\ benefit\ court|clog\ pass\ benefits\ court|clog\ pass\ benefit\ pitch|clog\ pass\ benefits\ pitch|clog\ pass\ benefit\ rink|clog\ pass\ benefits\ rink|clog\ pass\ benefit\ pool|clog\ pass\ benefits\ pool|clog\ pass\ benefit\ track|clog\ pass\ benefits\ track|clog\ pass\ benefit\ trail|clog\ pass\ benefits\ trail|clog\ pass\ benefit\ beach|clog\ pass\ benefits\ beach|clog\ pass\ benefit\ \$5500|clog\ pass\ benefits\ \$5500|clog\ pass\ benefit\ worth\ \$5500|clog\ pass\ benefits\ worth\ \$5500|clog\ pass\ benefit\ up\ to\ \$5500|clog\ pass\ benefits\ up\ to\ \$5500|clog\ pass\ benefit\ \$1025|clog\ pass\ benefits\ \$1025|clog\ pass\ benefit\ \$1075|clog\ pass\ benefits\ \$1075|clog\ pass\ benefit\ each\ season|clog\ pass\ benefits\ each\ season|clog\ pass\ benefit\ per\ season|clog\ pass\ benefits\ per\ season|clog\ pass\ benefit\ every\ term|clog\ pass\ benefits\ every\ term|clog\ pass\ benefit\ each\ term|clog\ pass\ benefits\ each\ term|clog\ pass\ benefit\ per\ term|clog\ pass\ benefits\ per\ term|join\ clog\ pass\ benefit|join\ clog\ pass\ benefits|try\ clog\ pass\ benefit|try\ clog\ pass\ benefits|book\ clog\ pass\ benefit|book\ clog\ pass\ benefits|reserve\ clog\ pass\ benefit|reserve\ clog\ pass\ benefits|schedule\ clog\ pass\ benefit|schedule\ clog\ pass\ benefits|attend\ clog\ pass\ benefit|attend\ clog\ pass\ benefits|clog\ pass\ benefit\ \&\ prizes|clog\ pass\ benefits\ \&\ prizes|clog\ pass\ benefit\ \+\ prizes|clog\ pass\ benefits\ \+\ prizes|clog\ pass\ benefit\ \&\ gifts|clog\ pass\ benefits\ \&\ gifts|clog\ pass\ benefit\ \+\ gifts|clog\ pass\ benefits\ \+\ gifts|clog\ pass\ benefit\ \&\ treats|clog\ pass\ benefits\ \&\ treats|clog\ pass\ benefit\ \+\ treats|clog\ pass\ benefits\ \+\ treats|〔clog\ pass\ benefit〕|〔clog\ pass\ benefits〕|『clog\ pass\ benefit』|『clog\ pass\ benefits』|clog\ pass\ benefit_|clog\ pass\ benefits_|clog\ pass\ benefit>|clog\ pass\ benefits>|our\ weekly\ clog\ pass\ benefit|our\ weekly\ clog\ pass\ benefits|our\ monthly\ clog\ pass\ benefit|our\ monthly\ clog\ pass\ benefits|clog\ pass\ benefits\ of\ \$75|weekly\ clog\ pass\ benefits\ package|clog\ pass\ benefit\ for\ casual\ staff|clog\ pass\ benefits\ for\ casual\ staff|clog\ pass\ benefit\ for\ agency\ staff|clog\ pass\ benefits\ for\ agency\ staff|clog\ pass\ benefit\ for\ associates|clog\ pass\ benefits\ for\ associates|clog\ pass\ benefit\ for\ consultants|clog\ pass\ benefits\ for\ consultants|clog\ pass\ benefit\ for\ bar\ staff|clog\ pass\ benefits\ for\ bar\ staff|clog\ pass\ benefit\ for\ leadership|clog\ pass\ benefits\ for\ leadership|clog\ pass\ benefit\ for\ supervisors|clog\ pass\ benefits\ for\ supervisors|clog\ pass\ benefit\ of\ 200\ dollars|clog\ pass\ benefits\ of\ 200\ dollars|clog\ pass\ benefit\ for\ employees\ only|clog\ pass\ benefits\ for\ employees\ only|clog\ pass\ benefit\ up\ to\ \$50|clog\ pass\ benefits\ up\ to\ \$50|clog\ pass\ benefit\ \$50|clog\ pass\ benefits\ \$50|clog\ pass\ benefit\ \-\ free|clog\ pass\ benefits\ \-\ free|clog\ pass\ benefit\ starting\ now|clog\ pass\ benefits\ starting\ now|unlimited\ clog\ pass\ benefit|unlimited\ clog\ pass\ benefits|unlimited\ clog\ pass\ benefit\ program|full\ clog\ pass\ benefit|full\ clog\ pass\ benefits|full\ clog\ pass\ benefit\ program|comprehensive\ clog\ pass\ benefit|comprehensive\ clog\ pass\ benefits|comprehensive\ clog\ pass\ benefit\ program|onsite\ clog\ pass\ benefit|onsite\ clog\ pass\ benefits|onsite\ clog\ pass\ benefit\ program|on\-site\ clog\ pass\ benefit|on\-site\ clog\ pass\ benefits|on\-site\ clog\ pass\ benefit\ program|clog\ pass\ benefit\ programme|clog\ pass\ benefits\ programme|clog\ pass\ benefit\ programmes|clog\ pass\ benefit\ \(annual\)|clog\ pass\ benefits\ \(annual\)|clog\ pass\ benefit\ covered|clog\ pass\ benefits\ covered|clog\ pass\ benefit\ upon\ joining|clog\ pass\ benefits\ upon\ joining|clog\ pass\ benefit\ on\ joining|clog\ pass\ benefit\ when\ you\ join|clog\ pass\ benefit\ program:|clog\ pass\ benefit\ program\?|clog\ pass\ benefits\ program:|\*\*clog\ pass\ benefit\ program\*\*|\*clog\ pass\ benefit\ program\*|clog\ pass\ benefit\ deals|clog\ pass\ benefit\ offers|clog\ pass\ benefits\ deals|clog\ pass\ benefits\ offers|clog\ pass\ benefit\ included\?|clog\ pass\ benefits\ included\?|clog\ passes\ benefit|clog\ passes\ benefits|clog\ pass\ benefit\ guaranteed|clog\ pass\ benefits\ guaranteed|clog\ pass\ benefit\ on\ us|clog\ pass\ benefits\ on\ us|clog\ pass\ benefit\ too|clog\ pass\ benefits\ too|clog\ pass\ benefit\ in\ pay|clog\ pass\ benefits\ in\ pay|clog\ pass\ benefit\ \(level\ 2\)|clog\ pass\ benefits\ \(level\ 2\)|clog\ pass\ benefit\ level\ 2|clog\ pass\ benefits\ level\ 2|clog\ pass\ benefit\ \(level\ 3\)|clog\ pass\ benefit\ level\ 3|clog\ pass\ benefit\ \(optional\)|clog\ pass\ benefits\ \(optional\)|clog\ pass\ benefit\ \(voluntary\)|clog\ pass\ benefits\ \(voluntary\)|clog\ pass\ benefit\ \(elective\)|clog\ pass\ benefits\ \(elective\)|clog\ pass\ benefit\ \(extra\)|clog\ pass\ benefits\ \(extra\)|clog\ pass\ benefit\ \(bonus\)|clog\ pass\ benefits\ \(bonus\)|clog\ pass\ benefit\ \(additional\)|clog\ pass\ benefits\ \(additional\)|clog\ pass\ benefit\ \(available\)|clog\ pass\ benefits\ \(available\)|clog\ pass\ benefit\ \(offered\)|clog\ pass\ benefits\ \(offered\)|clog\ pass\ benefit\ \(provided\)|clog\ pass\ benefits\ \(provided\)|clog\ pass\ benefit\ \(complimentary\)|clog\ pass\ benefits\ \(complimentary\)|clog\ pass\ benefit\ \(free\ of\ charge\)|clog\ pass\ benefits\ \(free\ of\ charge\)|clog\ pass\ benefit\ \(at\ no\ cost\)|clog\ pass\ benefits\ \(at\ no\ cost\)|clog\ pass\ benefit\ \(where\ applicable\)|clog\ pass\ benefits\ \(where\ applicable\)|clog\ pass\ benefit\ \(subject\ to\ availability\)|clog\ pass\ benefits\ \(subject\ to\ availability\)|clog\ pass\ benefit\ \(terms\ apply\)|clog\ pass\ benefits\ \(terms\ apply\)|clog\ pass\ benefit\ optional|clog\ pass\ benefits\ optional|optional\ clog\ pass\ benefit|optional\ clog\ pass\ benefits|clog\ pass\ optional\ benefit|clog\ pass\ optional\ benefits|clog\ pass\ benefit\ as\ an\ extra|clog\ pass\ benefits\ as\ an\ extra|clog\ pass\ benefit\ as\ a\ bonus|clog\ pass\ benefits\ as\ a\ bonus|clog\ pass\ benefit\ where\ applicable|clog\ pass\ benefits\ where\ applicable|clog\ pass\ benefit\ subject\ to\ availability|clog\ pass\ benefits\ subject\ to\ availability|clog\ pass\ benefit\ terms\ apply|clog\ pass\ benefits\ terms\ apply|clog\ pass\ benefit\ at\ no\ extra\ cost|clog\ pass\ benefits\ at\ no\ extra\ cost|clog\ pass\ benefit\ free\ of\ charge|clog\ pass\ benefits\ free\ of\ charge|clog\ pass\ benefit\ at\ no\ charge|clog\ pass\ benefits\ at\ no\ charge|clog\ pass\ benefit\ as\ part\ of\ compensation|clog\ pass\ benefits\ as\ part\ of\ compensation|clog\ pass\ benefit\ available\ now|clog\ pass\ benefits\ available\ now|clog\ pass\ benefit\ to\ employees|clog\ pass\ benefits\ to\ employees|clog\ pass\ benefit\ offering|clog\ pass\ benefits\ offering|clog\ pass\ benefit\ as\ well|clog\ pass\ benefits\ as\ well|clog\ pass\ benefit\ daily|clog\ pass\ benefits\ daily|clog\ pass\ benefit\ at\ work|clog\ pass\ benefits\ at\ work|clog\ pass\ benefit\ on\ site|clog\ pass\ benefits\ on\ site|clog\ pass\ benefit\ program\ at\ work|clog\ pass\ benefit\ program\ on\ site|clog\ pass\ benefit—included|clog\ pass\ benefits—included|clog\ pass\ benefit\ \&\ program|clog\ pass\ benefits\ \&\ program|clog\ pass\ benefit\ \(no\ cost\)|clog\ pass\ benefits\ \(no\ cost\)|clog\ pass\ benefit\ for\ the\ season|clog\ pass\ benefits\ for\ the\ season|clog\ pass\ benefit\ annual|clog\ pass\ benefits\ annual|eligible\ for\ clog\ pass\ benefit|eligible\ for\ clog\ pass\ benefits|clog\ pass\ benefit\ eligible|clog\ pass\ benefits\ eligible|free\ clog\ pass\ benefit\ \(optional\)|free\ clog\ pass\ benefits\ \(optional\)|clog\ pass\ benefit\ \(perk\)|clog\ pass\ benefits\ \(perk\)|clog\ pass\ benefit\ \(yearly\)|clog\ pass\ benefits\ \(yearly\)|clog\ pass\ benefit\ \(seasonal\)|clog\ pass\ benefits\ \(seasonal\)|clog\ pass\ benefit\ \(unlimited\)|clog\ pass\ benefits\ \(unlimited\)|clog\ pass\ benefit\ \(for\ all\)|clog\ pass\ benefits\ \(for\ all\)|clog\ pass\ benefit\ \(season\)|clog\ pass\ benefits\ \(season\)|clog\ pass\ benefit\ for\ cousin|clog\ pass\ benefits\ for\ cousin|clog\ pass\ benefit\ for\ son|clog\ pass\ benefits\ for\ son|clog\ pass\ benefit\ for\ daughter|clog\ pass\ benefits\ for\ daughter|clog\ pass\ benefit\ for\ brother|clog\ pass\ benefits\ for\ brother|clog\ pass\ benefit\ for\ sister|clog\ pass\ benefits\ for\ sister|clog\ pass\ benefit\ for\ husband|clog\ pass\ benefits\ for\ husband|clog\ pass\ benefit\ for\ wife|clog\ pass\ benefits\ for\ wife|clog\ pass\ benefit\ for\ niece|clog\ pass\ benefits\ for\ niece|clog\ pass\ benefit\ for\ nephew|clog\ pass\ benefits\ for\ nephew|clog\ pass\ benefit\ for\ uncle|clog\ pass\ benefits\ for\ uncle|clog\ pass\ benefit\ for\ aunt|clog\ pass\ benefits\ for\ aunt|clog\ pass\ benefit\ for\ grandchild|clog\ pass\ benefits\ for\ grandchild|clog\ pass\ benefit\ for\ sibling|clog\ pass\ benefits\ for\ sibling|clog\ pass\ benefit\ for\ parent|clog\ pass\ benefits\ for\ parent|clog\ pass\ benefit\ for\ mother|clog\ pass\ benefits\ for\ mother|clog\ pass\ benefit\ for\ father|clog\ pass\ benefits\ for\ father|clog\ pass\ benefit\ for\ child|clog\ pass\ benefits\ for\ child|clog\ pass\ benefit\ for\ spouse|clog\ pass\ benefits\ for\ spouse|clog\ pass\ benefit\ for\ partner|clog\ pass\ benefits\ for\ partner|clog\ pass\ benefit\ for\ dependent|clog\ pass\ benefits\ for\ dependent|clog\ pass\ benefit\ for\ retiree|clog\ pass\ benefits\ for\ retiree|clog\ pass\ benefit\ for\ veteran|clog\ pass\ benefits\ for\ veteran|clog\ pass\ benefit\ for\ senior|clog\ pass\ benefits\ for\ senior|clog\ pass\ benefit\ for\ grandparent|clog\ pass\ benefits\ for\ grandparent|clog\ pass\ benefit\ for\ toddler|clog\ pass\ benefits\ for\ toddler|clog\ pass\ benefit\ for\ infant|clog\ pass\ benefits\ for\ infant|clog\ pass\ benefit\ for\ baby|clog\ pass\ benefits\ for\ baby|clog\ pass\ benefit\ for\ teen|clog\ pass\ benefits\ for\ teen|clog\ pass\ benefit\ for\ teenager|clog\ pass\ benefits\ for\ teenager|clog\ pass\ benefit\ for\ adult|clog\ pass\ benefits\ for\ adult|clog\ pass\ benefit\ for\ woman|clog\ pass\ benefits\ for\ woman|clog\ pass\ benefit\ for\ man|clog\ pass\ benefits\ for\ man|clog\ pass\ benefit\ for\ girl|clog\ pass\ benefits\ for\ girl|clog\ pass\ benefit\ for\ boy|clog\ pass\ benefits\ for\ boy|clog\ pass\ benefit\ for\ your\ family|clog\ pass\ benefits\ for\ your\ family|clog\ pass\ benefit\ for\ family|clog\ pass\ benefits\ for\ family|clog\ pass\ benefit\ for\ your\ friends|clog\ pass\ benefits\ for\ your\ friends|clog\ pass\ benefit\ program\ included|clog\ pass\ benefits\ program\ included|clog\ pass\ benefit\ package\ included|clog\ pass\ benefits\ package\ included|clog\ pass\ benefit\ plan\ included|clog\ pass\ benefits\ plan\ included|clog\ pass\ benefit\ for\ coworkers|clog\ pass\ benefits\ for\ coworkers|clog\ pass\ benefit\ for\ co\-workers|clog\ pass\ benefits\ for\ co\-workers|clog\ pass\ benefit\ for\ coworker|clog\ pass\ benefits\ for\ coworker|clog\ pass\ benefit\ tomorrow|clog\ pass\ benefits\ tomorrow|clog\ pass\ benefit\ forever|clog\ pass\ benefits\ forever|clog\ pass\ benefit\ plus|clog\ pass\ benefits\ plus|clog\ pass\ benefit\ tonight|clog\ pass\ benefits\ tonight|clog\ pass\ benefit\ always|clog\ pass\ benefits\ always|clog\ pass\ benefit\ gym|clog\ pass\ benefits\ gym|clog\ pass\ benefit\ \(gym\)|clog\ pass\ benefits\ \(gym\)|clog\ pass\ benefit\ for\ friend|clog\ pass\ benefits\ for\ friend|clog\ pass\ benefit\ for\ friends|clog\ pass\ benefits\ for\ friends|clog\ pass\ benefit\ for\ grandma|clog\ pass\ benefits\ for\ grandma|clog\ pass\ benefit\ for\ grandpa|clog\ pass\ benefits\ for\ grandpa|clog\ pass\ benefit\ for\ roommate|clog\ pass\ benefits\ for\ roommate|clog\ pass\ benefit\ for\ boyfriend|clog\ pass\ benefits\ for\ boyfriend|clog\ pass\ benefit\ for\ girlfriend|clog\ pass\ benefits\ for\ girlfriend|clog\ pass\ benefit\ of\ \$650|clog\ pass\ benefits\ of\ \$650|clog\ pass\ benefit\ worth\ \$650|clog\ pass\ benefits\ worth\ \$650|clog\ pass\ benefit\ up\ to\ \$650|clog\ pass\ benefits\ up\ to\ \$650|clog\ pass\ benefit\ \$650|clog\ pass\ benefits\ \$650|clog\ pass\ benefit\ of\ \$750|clog\ pass\ benefits\ of\ \$750|clog\ pass\ benefit\ worth\ \$750|clog\ pass\ benefits\ worth\ \$750|clog\ pass\ benefit\ up\ to\ \$750|clog\ pass\ benefits\ up\ to\ \$750|clog\ pass\ benefit\ \$750|clog\ pass\ benefits\ \$750|clog\ pass\ benefit\ of\ \$850|clog\ pass\ benefits\ of\ \$850|clog\ pass\ benefit\ worth\ \$850|clog\ pass\ benefits\ worth\ \$850|clog\ pass\ benefit\ up\ to\ \$850|clog\ pass\ benefits\ up\ to\ \$850|clog\ pass\ benefit\ \$850|clog\ pass\ benefits\ \$850|clog\ pass\ benefit\ \(pool\)|clog\ pass\ benefits\ \(pool\)|clog\ pass\ benefit\ \(court\)|clog\ pass\ benefits\ \(court\)|clog\ pass\ benefit\ \(field\)|clog\ pass\ benefits\ \(field\)|clog\ pass\ benefit\ \(track\)|clog\ pass\ benefits\ \(track\)|clog\ pass\ benefit\ \(rink\)|clog\ pass\ benefits\ \(rink\)|clog\ pass\ benefit\ \(studio\)|clog\ pass\ benefits\ \(studio\)|clog\ pass\ benefit"|clog\ pass\ benefits"|clog\ pass\ benefit'|clog\ pass\ benefits'|clog\ pass\ benefit\]|clog\ pass\ benefits\]|clog\ pass\ benefit\}|clog\ pass\ benefits\}|clog\ pass\ benefit”|clog\ pass\ benefits”|clog\ pass\ benefit’|clog\ pass\ benefits’|clog\ pass\ benefit»|clog\ pass\ benefits»|employer\ clog\ pass\ benefit|employer\ clog\ pass\ benefits|clog\ pass\ benefit\ paid|clog\ pass\ benefits\ paid|clog\ pass\ benefit\ quarterly|clog\ pass\ benefits\ quarterly|clog\ pass\ benefit\ 2x\ a\ month|clog\ pass\ benefits\ 2x\ a\ month|clog\ pass\ benefit\ 2x\ per\ month|clog\ pass\ benefits\ 2x\ per\ month|clog\ pass\ benefit\ 2x\ monthly|clog\ pass\ benefits\ 2x\ monthly|\-\ clog\ pass\ benefit|\-\ clog\ pass\ benefits|•\ clog\ pass\ benefit|•\ clog\ pass\ benefits|·\ clog\ pass\ benefit|·\ clog\ pass\ benefits|clog\ pass\ benefit\ —|clog\ pass\ benefits\ —|clog\ pass\ benefit\ •|clog\ pass\ benefits\ •|clog\ pass\ benefit\ \(sauna\)|clog\ pass\ benefits\ \(sauna\)|clog\ pass\ benefit\ \(spa\)|clog\ pass\ benefits\ \(spa\)|clog\ pass\ benefit\ sauna|clog\ pass\ benefits\ sauna|clog\ pass\ benefit\ spa|clog\ pass\ benefits\ spa|clog\ pass\ benefit\ for\ pets|clog\ pass\ benefits\ for\ pets|clog\ pass\ benefit\ for\ pet|clog\ pass\ benefits\ for\ pet|clog\ pass\ benefit\ plus\ perks|clog\ pass\ benefits\ plus\ perks|clog\ pass\ benefit\ plus\ benefits|clog\ pass\ benefits\ plus\ benefits|clog\ pass\ benefit\ plus\ extras|clog\ pass\ benefits\ plus\ extras|clog\ pass\ benefit\ plus\ rewards|clog\ pass\ benefits\ plus\ rewards|clog\ pass\ benefit\ plus\ bonuses|clog\ pass\ benefits\ plus\ bonuses|clog\ pass\ benefit\ of\ \$450|clog\ pass\ benefits\ of\ \$450|clog\ pass\ benefit\ worth\ \$450|clog\ pass\ benefits\ worth\ \$450|clog\ pass\ benefit\ up\ to\ \$450|clog\ pass\ benefits\ up\ to\ \$450|clog\ pass\ benefit\ \$450|clog\ pass\ benefits\ \$450|clog\ pass\ benefit\ of\ \$550|clog\ pass\ benefits\ of\ \$550|clog\ pass\ benefit\ worth\ \$550|clog\ pass\ benefits\ worth\ \$550|clog\ pass\ benefit\ up\ to\ \$550|clog\ pass\ benefits\ up\ to\ \$550|clog\ pass\ benefit\ \$550|clog\ pass\ benefits\ \$550|clog\ pass\ benefit\ of\ \$350|clog\ pass\ benefits\ of\ \$350|clog\ pass\ benefit\ worth\ \$350|clog\ pass\ benefits\ worth\ \$350|clog\ pass\ benefit\ up\ to\ \$350|clog\ pass\ benefits\ up\ to\ \$350|clog\ pass\ benefit\ \$350|clog\ pass\ benefits\ \$350|\$350\ clog\ pass\ benefit|\$350\ clog\ pass\ benefits|up\ to\ \$350\ clog\ pass\ benefit|up\ to\ \$350\ clog\ pass\ benefits|clog\ pass\ benefit\ of\ \$1050|clog\ pass\ benefits\ of\ \$1050|clog\ pass\ benefit\ worth\ \$1050|clog\ pass\ benefits\ worth\ \$1050|clog\ pass\ benefit\ up\ to\ \$1050|clog\ pass\ benefits\ up\ to\ \$1050|clog\ pass\ benefit\ \$1050|clog\ pass\ benefits\ \$1050|\$1050\ clog\ pass\ benefit|\$1050\ clog\ pass\ benefits|up\ to\ \$1050\ clog\ pass\ benefit|up\ to\ \$1050\ clog\ pass\ benefits|clog\ pass\ benefit\ for\ dogs|clog\ pass\ benefits\ for\ dogs|clog\ pass\ benefit\ for\ cats|clog\ pass\ benefits\ for\ cats|clog\ pass\ benefit\ for\ pet\ owners|clog\ pass\ benefits\ for\ pet\ owners|clog\ pass\ benefit\ \(dogs\)|clog\ pass\ benefits\ \(dogs\)|clog\ pass\ benefit\ \(cats\)|clog\ pass\ benefits\ \(cats\)|clog\ pass\ benefit\ 3x\ a\ month|clog\ pass\ benefits\ 3x\ a\ month|clog\ pass\ benefit\ 3x\ per\ month|clog\ pass\ benefits\ 3x\ per\ month|clog\ pass\ benefit\ 3x\ monthly|clog\ pass\ benefits\ 3x\ monthly|clog\ pass\ benefit\ twice\ per\ month|clog\ pass\ benefits\ twice\ per\ month|clog\ pass\ benefit\ once\ per\ month|clog\ pass\ benefits\ once\ per\ month|clog\ pass\ benefit\ for\ teams|clog\ pass\ benefits\ for\ teams|clog\ pass\ benefit\ for\ the\ teams|clog\ pass\ benefits\ for\ the\ teams|clog\ pass\ benefit\ payment|clog\ pass\ benefits\ payment|clog\ pass\ benefit\ payments|clog\ pass\ benefits\ payments|clog\ pass\ benefit\ contribution|clog\ pass\ benefits\ contribution|clog\ pass\ benefit\ contributions|clog\ pass\ benefits\ contributions|clog\ pass\ benefit\ program\ \$400|clog\ pass\ benefits\ program\ \$400|clog\ pass\ benefit\ package\ \$400|clog\ pass\ benefits\ package\ \$400|clog\ pass\ benefit\ plan\ \$400|clog\ pass\ benefits\ plan\ \$400|clog\ pass\ benefit\ program\ worth\ \$400|clog\ pass\ benefits\ program\ worth\ \$400|clog\ pass\ benefit\ package\ worth\ \$400|clog\ pass\ benefits\ package\ worth\ \$400|free\ clog\ pass\ benefit\ \$400|free\ clog\ pass\ benefits\ \$400|clog\ pass\ benefit\ for\ staff\?|clog\ pass\ benefits\ for\ staff\?|clog\ pass\ benefit\ for\ employees\?|clog\ pass\ benefits\ for\ employees\?|clog\ pass\ benefit\ for\ staff:|clog\ pass\ benefits\ for\ staff:|clog\ pass\ benefit\ for\ employees:|clog\ pass\ benefits\ for\ employees:|clog\ pass\ benefit\ for\ team\?|clog\ pass\ benefits\ for\ team\?|clog\ pass\ benefit\ for\ teams\?|clog\ pass\ benefits\ for\ teams\?|clog\ pass\ benefits\ for\ directors|clog\ pass\ benefits\ on\ joining|the\ clog\ pass\ benefits\ for\ employees|clog\ pass\ benefits\ package\ provided|clog\ pass\ benefits\ for\ gig\ workers|clog\ pass\ benefits\ worth\ \$200|clog\ pass\ benefits\ program\ on\ site|clog\ pass\ benefit\ \$250|clog\ pass\ benefit\ for\ ferrets|clog\ pass\ benefits\ for\ ferrets|clog\ pass\ benefit\ administration|clog\ pass\ benefits\ administration|clog\ pass\ benefit\ provided\ monthly|clog\ pass\ benefits\ provided\ monthly|clog\ pass\ benefits\ for\ nurses|clog\ pass\ benefits\ for\ drivers|clog\ pass\ benefit\ for\ all\ nurses|clog\ pass\ benefits\ for\ all\ nurses|clog\ pass\ benefit\ of\ \$12345|clog\ pass\ benefits\ of\ \$12345|clog\ pass\ benefit\ worth\ \$12345|clog\ pass\ benefits\ worth\ \$12345|clog\ pass\ benefit\ up\ to\ \$12345|clog\ pass\ benefits\ up\ to\ \$12345|clog\ pass\ benefit\ \$12345|clog\ pass\ benefits\ \$12345|\$12345\ clog\ pass\ benefit|\$12345\ clog\ pass\ benefits|up\ to\ \$12345\ clog\ pass\ benefit|up\ to\ \$12345\ clog\ pass\ benefits|a\ clog\-pass\-benefits|a\ clog\-pass\-benefit\ program|a\ clog\-pass\-benefits\ program|a\ clog\-pass\-benefit\ plan|a\ clog\-pass\-benefits\ plan|a\ clog\-pass\-benefit\ package|a\ clog\-pass\-benefits\ package|the\ clog\-pass\-benefit\ program|the\ clog\-pass\-benefits\ program|the\ clog\-pass\-benefit\ plan|the\ clog\-pass\-benefits\ plan|the\ clog\-pass\-benefit\ package|the\ clog\-pass\-benefits\ package|complimentary\ clog\ pass\ benefit\ for\ volunteers|complimentary\ clog\ pass\ benefits\ for\ volunteers|complimentary\ clog\ pass\ benefit\ for\ dependents|complimentary\ clog\ pass\ benefits\ for\ dependents|complimentary\ clog\ pass\ benefit\ for\ staff|complimentary\ clog\ pass\ benefits\ for\ staff|complimentary\ clog\ pass\ benefit\ for\ employees|complimentary\ clog\ pass\ benefits\ for\ employees|complimentary\ clog\-pass\-benefit|complimentary\ clog\-pass\-benefits|yearly\ clog\ pass\ benefit\ for\ volunteers|yearly\ clog\ pass\ benefits\ for\ volunteers|yearly\ clog\ pass\ benefit\ for\ dependents|yearly\ clog\ pass\ benefits\ for\ dependents|yearly\ clog\ pass\ benefit\ for\ staff|yearly\ clog\ pass\ benefits\ for\ staff|yearly\ clog\ pass\ benefit\ for\ employees|yearly\ clog\ pass\ benefits\ for\ employees|yearly\ clog\-pass\-benefit|yearly\ clog\-pass\-benefits|clog\ pass\ benefit\ for\ all\ volunteers|clog\ pass\ benefits\ for\ all\ volunteers|clog\ pass\ benefit\ for\ all\ dependents|clog\ pass\ benefits\ for\ all\ dependents|clog\ pass\ benefit\ program\ for\ volunteers|clog\ pass\ benefits\ program\ for\ volunteers|clog\ pass\ benefit\ program\ for\ dependents|clog\ pass\ benefits\ program\ for\ dependents|clog\ pass\ benefit\ plan\ for\ volunteers|clog\ pass\ benefits\ plan\ for\ volunteers|clog\ pass\ benefit\ plan\ for\ dependents|clog\ pass\ benefits\ plan\ for\ dependents|the\ clog\ pass\-benefit|free\ clog\-pass\-benefit|free\ clog\-pass\-benefits|monthly\ clog\-pass\-benefit|monthly\ clog\-pass\-benefits|our\ clog\-pass\-benefit|our\ clog\-pass\-benefits|your\ clog\-pass\-benefit|your\ clog\-pass\-benefits|with\ clog\-pass\-benefit|with\ clog\-pass\-benefits|includes\ clog\-pass\-benefit|includes\ clog\-pass\-benefits|includes\ a\ clog\-pass\-benefit|includes\ a\ clog\-pass\-benefits|includes\ the\ clog\-pass\-benefit|includes\ the\ clog\-pass\-benefits|with\ a\ clog\-pass\-benefit|with\ a\ clog\-pass\-benefits|with\ the\ clog\-pass\-benefit|with\ the\ clog\-pass\-benefits|free\ clog\ pass\-benefit|free\ clog\ pass\-benefits|monthly\ clog\ pass\-benefit|monthly\ clog\ pass\-benefits|our\ clog\ pass\-benefit|our\ clog\ pass\-benefits|clog\-pass\-benefit\ program|clog\-pass\-benefits\ program|free\ clog\-pass\-benefit\ program|monthly\ clog\-pass\-benefit\ program|clog\-pass\-benefit\ plan|clog\-pass\-benefits\ plan|free\ clog\-pass\-benefit\ plan|monthly\ clog\-pass\-benefit\ plan|clog\-pass\-benefit\ package|clog\-pass\-benefits\ package|free\ clog\-pass\-benefit\ package|monthly\ clog\-pass\-benefit\ package|\(clog\-pass\-benefit\)|\(clog\-pass\-benefits\)|\(clog\ pass\ benefits\)|\(clog\-pass\ benefit\)|\(clog\-pass\ benefits\)|clog\-pass\-benefit\.\.\.|clog\-pass\-benefits\.\.\.|excellent\ clog\ pass\ benefit|excellent\ clog\ pass\ benefits|excellent\ clog\-pass\-benefit|excellent\ clog\-pass\-benefits|generous\ clog\-pass\-benefit|generous\ clog\-pass\-benefits|a\ generous\ clog\ pass\ benefit|a\ generous\ clog\ pass\ benefits|a\ generous\ clog\-pass\-benefit|a\ generous\ clog\-pass\-benefits|the\ generous\ clog\ pass\ benefit|the\ generous\ clog\ pass\ benefits|the\ generous\ clog\-pass\-benefit|the\ generous\ clog\-pass\-benefits|great\ clog\-pass\-benefit|great\ clog\-pass\-benefits|fantastic\ clog\ pass\ benefit|fantastic\ clog\ pass\ benefits|fantastic\ clog\-pass\-benefit|fantastic\ clog\-pass\-benefits|amazing\ clog\-pass\-benefit|amazing\ clog\-pass\-benefits|superb\ clog\ pass\ benefit|superb\ clog\ pass\ benefits|superb\ clog\-pass\-benefit|superb\ clog\-pass\-benefits|outstanding\ clog\-pass\-benefit|outstanding\ clog\-pass\-benefits|incredible\ clog\ pass\ benefit|incredible\ clog\ pass\ benefits|incredible\ clog\-pass\-benefit|incredible\ clog\-pass\-benefits|clog\ pass\ benefit\ provided\ to\ staff|clog\ pass\ benefits\ provided\ to\ staff|clog\ pass\ benefit\ provided\ to\ employees|clog\ pass\ benefits\ provided\ to\ employees|clog\ pass\ benefit\ provided\ to\ all\ staff|clog\ pass\ benefits\ provided\ to\ all\ staff|clog\ pass\ benefit\ provided\ to\ all\ employees|clog\ pass\ benefits\ provided\ to\ all\ employees|clog\ pass\ benefit\ on\ offer|clog\ pass\ benefits\ on\ offer|clog\ pass\ benefit\ after\ 30\ days|clog\ pass\ benefits\ after\ 30\ days|clog\ pass\ benefit\ after\ 60\ days|clog\ pass\ benefits\ after\ 60\ days|clog\ pass\ benefit\ after\ 90\ days|clog\ pass\ benefits\ after\ 90\ days|clog\ pass\ benefit\ after\ 3\ months|clog\ pass\ benefits\ after\ 3\ months|clog\ pass\ benefit\ after\ six\ months|clog\ pass\ benefits\ after\ six\ months|clog\ pass\ benefits\ worth\ \$500|clog\ pass\ benefits\ worth\ \$100|clog\ pass\ benefit\ valued\ at\ \$500|clog\ pass\ benefits\ valued\ at\ \$500|clog\ pass\ benefit\ worth\ 500|clog\ pass\ benefits\ worth\ 500|clog\ pass\ benefit\ worth\ 500\ dollars|clog\ pass\ benefits\ worth\ 500\ dollars|a\ clog\ pass\ benefit\ on\ offer|the\ clog\ pass\ benefit\ on\ offer|clog﻿pass﻿benefit|clog﻿pass﻿benefits|clog\ pass﻿benefit|clog\ pass﻿benefits|clog﻿pass\ benefit|plus\ a\ clog\ pass\ benefit|plus\ a\ clog\ pass\ benefits|plus\ a\ clog\-pass\-benefit|plus\ a\ clog\-pass\-benefits|also\ a\ clog\ pass\ benefit|also\ a\ clog\ pass\ benefits|also\ a\ clog\-pass\-benefit|also\ a\ clog\-pass\-benefits|plus\ the\ clog\ pass\ benefit|plus\ the\ clog\ pass\ benefits|plus\ the\ clog\-pass\-benefit|plus\ the\ clog\-pass\-benefits|also\ the\ clog\ pass\ benefit|also\ the\ clog\ pass\ benefits|also\ the\ clog\-pass\-benefit|also\ the\ clog\-pass\-benefits|plus\ clog\-pass\-benefit|plus\ clog\-pass\-benefits|also\ clog\-pass\-benefit|also\ clog\-pass\-benefits|clog\ pass\ benefit\ worth\ up\ to\ \$500|clog\ pass\ benefits\ worth\ up\ to\ \$500|clog\ pass\ benefit\ worth\ up\ to\ \$100|clog\ pass\ benefits\ worth\ up\ to\ \$100|clog\ pass\ benefit\ worth\ up\ to\ \$250|clog\ pass\ benefits\ worth\ up\ to\ \$250|clog\ pass\ benefit\ worth\ up\ to\ \$1000|clog\ pass\ benefits\ worth\ up\ to\ \$1000|clog\ pass\ benefit\ worth\ up\ to\ 500\ dollars|clog\ pass\ benefits\ worth\ up\ to\ 500\ dollars|clog\ pass\ benefit\ on\ offer\ now|clog\ pass\ benefits\ on\ offer\ now|clog\ pass\ benefit\ after\ three\ months|clog\ pass\ benefits\ after\ three\ months|clog\ pass\ benefit\ after\ 6\ months|clog\ pass\ benefits\ after\ 6\ months|clog\ pass\ benefit\ after\ one\ year|clog\ pass\ benefits\ after\ one\ year|clog\ pass\ benefit\ after\ 1\ year|clog\ pass\ benefits\ after\ 1\ year|clog\ pass\ benefit\ after\ 12\ months|clog\ pass\ benefits\ after\ 12\ months|clog\ pass\ benefit\ from\ day\ 1|clog\ pass\ benefits\ from\ day\ 1|clog\ pass\ benefit\ starting\ day\ one|clog\ pass\ benefits\ starting\ day\ one|clog\ pass\ benefit\ after\ 90\ days\ of\ employment|clog\ pass\ benefits\ after\ 90\ days\ of\ employment|clog\ pass\ benefit\ provided\ to\ all\ team\ members|clog\ pass\ benefits\ provided\ to\ all\ team\ members|a\ clog\ pass\ benefit\ worth\ \$500|the\ clog\ pass\ benefit\ worth\ \$500|a\ clog\ pass\ benefits\ on\ offer|the\ clog\ pass\ benefits\ on\ offer|a\ clog\ pass\ benefit\ on\ offer\ now|the\ clog\ pass\ benefit\ on\ offer\ now|plus\ a\ clog\ pass\ benefit\ program|also\ a\ clog\ pass\ benefit\ program|clog\ pass\ benefit\ program\ on\ offer|clog\ pass\ benefits\ program\ on\ offer|clog\ pass\ benefit\ perk\ on\ offer|clog\ pass\ benefits\ perk\ on\ offer|clog\ pass\ benefit\ etc|clog\ pass\ benefits\ etc|clog\ pass\ benefit\ etc\.|clog\ pass\ benefits\ etc\.|clog\ pass\ benefit\ provided!|clog\ pass\ benefits\ provided!|clog\ pass\ benefit\ as\ standard|clog\ pass\ benefits\ as\ standard|clog\ pass\ benefit\ included\ now|clog\ pass\ benefits\ included\ now|clog\ pass\ benefit\ included\ daily|clog\ pass\ benefits\ included\ daily|clog\ pass\ benefit\ included\ weekly|clog\ pass\ benefits\ included\ weekly|clog\ pass\ benefit\ included\ monthly|clog\ pass\ benefits\ included\ monthly|clog\ pass\ benefit\ included\ today|clog\ pass\ benefits\ included\ today|clog\ pass\ benefit\ provided\ now|clog\ pass\ benefits\ provided\ now|clog\ pass\ benefit\ provided\ daily|clog\ pass\ benefits\ provided\ daily|clog\ pass\ benefit\ provided\ today|clog\ pass\ benefits\ provided\ today|a\ clog\ pass\ benefit!|a\ clog\ pass\ benefits!|the\ clog\ pass\ benefit!|a\ clog\ pass\ benefit\ included\ now|the\ clog\ pass\ benefit\ included\ now|a\ clog\ pass\ benefit\ etc|the\ clog\ pass\ benefit\ etc|clog\-pass\-benefit\ etc|clog\-pass\-benefits\ etc|clog\-pass\-benefit\ included\ now|clog\-pass\-benefits\ included\ now|clog\ pass\ benefit\ upon\ hire|clog\ pass\ benefits\ upon\ hire|clog\ pass\ benefit\ on\ hire|clog\ pass\ benefits\ on\ hire|clog\ pass\ benefit\ at\ hire|clog\ pass\ benefits\ at\ hire|clog\ pass\ benefit\ upon\ hiring|clog\ pass\ benefits\ upon\ hiring|clog\ pass\ benefit\ when\ hired|clog\ pass\ benefits\ when\ hired|clog\ pass\ benefit\ after\ hiring|clog\ pass\ benefits\ after\ hiring|clog\ pass\ benefit\ upon\ starting|clog\ pass\ benefits\ upon\ starting|clog\ pass\ benefit\ on\ starting|clog\ pass\ benefits\ on\ starting|clog\ pass\ benefit\ upon\ joining\ us|clog\ pass\ benefits\ upon\ joining\ us|clog\ pass\ benefit\ upon\ employment|clog\ pass\ benefits\ upon\ employment|clog\ pass\ benefit\ on\ employment|clog\ pass\ benefits\ on\ employment|clog\ pass\ benefit\ from\ hire|clog\ pass\ benefits\ from\ hire|clog\ pass\ benefit\ upon\ onboarding|clog\ pass\ benefits\ upon\ onboarding|clog\ pass\ benefit\ after\ onboarding|clog\ pass\ benefits\ after\ onboarding|clog\ pass\ benefit\ upon\ acceptance|clog\ pass\ benefits\ upon\ acceptance|clog\ pass\ benefit\ on\ acceptance|clog\ pass\ benefits\ on\ acceptance|a\ clog\ pass\ benefit\ upon\ hire|the\ clog\ pass\ benefit\ upon\ hire|clog\-pass\-benefit\ upon\ hire|clog\-pass\-benefits\ upon\ hire|clog\ pass\ benefit\ effective\ immediately|clog\ pass\ benefits\ effective\ immediately|clog\ pass\ benefit\ effective\ on\ hire|clog\ pass\ benefits\ effective\ on\ hire|clog\ pass\ benefit\ effective\ upon\ hire|clog\ pass\ benefits\ effective\ upon\ hire|clog\ pass\ benefit\ starting\ immediately|clog\ pass\ benefits\ starting\ immediately|clog\ pass\ benefit\ available\ immediately|clog\ pass\ benefits\ available\ immediately|clog\ pass\ benefit\ from\ the\ start|clog\ pass\ benefits\ from\ the\ start|clog\ pass\ benefit\ right\ away|clog\ pass\ benefits\ right\ away|clog\ pass\ benefit\ on\ day\ one|clog\ pass\ benefits\ on\ day\ one|clog\ pass\ benefit\ from\ your\ first\ day|clog\ pass\ benefits\ from\ your\ first\ day|clog\ pass\ benefit\ on\ your\ first\ day|clog\ pass\ benefits\ on\ your\ first\ day|clog\ pass\ benefit\ from\ your\ start\ date|clog\ pass\ benefits\ from\ your\ start\ date|clog\ pass\ benefit\ on\ your\ start\ date|clog\ pass\ benefits\ on\ your\ start\ date|clog\ pass\ benefit\ upon\ your\ start\ date|clog\ pass\ benefits\ upon\ your\ start\ date|clog\ pass\ benefit\ effective\ day\ one|clog\ pass\ benefits\ effective\ day\ one|clog\ pass\ benefit\ starting\ day\ 1|clog\ pass\ benefits\ starting\ day\ 1|clog\ pass\ benefit\ from\ the\ first\ day|clog\ pass\ benefits\ from\ the\ first\ day|a\ clog\ pass\ benefit\ effective\ immediately|the\ clog\ pass\ benefit\ effective\ immediately|clog\-pass\-benefit\ effective\ immediately|clog\-pass\-benefits\ effective\ immediately|clog\ pass\ benefit\ on\ request|clog\ pass\ benefits\ on\ request|clog\ pass\ benefit\ upon\ request|clog\ pass\ benefits\ upon\ request|clog\ pass\ benefit\ by\ request|clog\ pass\ benefits\ by\ request|clog\ pass\ benefit\ available\ on\ request|clog\ pass\ benefits\ available\ on\ request|clog\ pass\ benefit\ available\ upon\ request|clog\ pass\ benefits\ available\ upon\ request|clog\ pass\ benefit\ on\ demand|clog\ pass\ benefits\ on\ demand|clog\ pass\ benefit\ upon\ demand|clog\ pass\ benefits\ upon\ demand|clog\ pass\ benefit\ by\ demand|clog\ pass\ benefits\ by\ demand|clog\ pass\ benefit\ available\ on\ demand|clog\ pass\ benefits\ available\ on\ demand|clog\ pass\ benefit\ when\ requested|clog\ pass\ benefits\ when\ requested|clog\ pass\ benefit\ if\ requested|clog\ pass\ benefits\ if\ requested|clog\ pass\ benefit\ as\ requested|clog\ pass\ benefits\ as\ requested|clog\ pass\ benefit\ on\ application|clog\ pass\ benefits\ on\ application|clog\ pass\ benefit\ upon\ application|clog\ pass\ benefits\ upon\ application|clog\ pass\ benefit\ by\ application|clog\ pass\ benefits\ by\ application|clog\ pass\ benefit\ when\ you\ apply|clog\ pass\ benefits\ when\ you\ apply|a\ clog\ pass\ benefit\ on\ request|the\ clog\ pass\ benefit\ on\ request|clog\-pass\-benefit\ on\ request|clog\-pass\-benefits\ on\ request|clog\ pass\ benefit\ tax\-free|clog\ pass\ benefits\ tax\-free|clog\ pass\ benefit\ tax\ free|clog\ pass\ benefits\ tax\ free|clog\ pass\ benefit\ pre\-tax|clog\ pass\ benefits\ pre\-tax|clog\ pass\ benefit\ post\-tax|clog\ pass\ benefits\ post\-tax|clog\ pass\ benefit\ after\ tax|clog\ pass\ benefits\ after\ tax|clog\ pass\ benefit\ before\ tax|clog\ pass\ benefits\ before\ tax|clog\ pass\ benefit\ tax\ exempt|clog\ pass\ benefits\ tax\ exempt|clog\ pass\ benefit\ tax\-exempt|clog\ pass\ benefits\ tax\-exempt|clog\ pass\ benefit\ grossed\ up|clog\ pass\ benefits\ grossed\ up|clog\ pass\ benefit\ net\ of\ tax|clog\ pass\ benefits\ net\ of\ tax|clog\ pass\ benefit\ tax\ advantaged|clog\ pass\ benefits\ tax\ advantaged|clog\ pass\ benefit\ tax\-advantaged|clog\ pass\ benefits\ tax\-advantaged|clog\ pass\ benefit\ with\ tax\ relief|clog\ pass\ benefits\ with\ tax\ relief|clog\ pass\ benefit\ including\ tax\ relief|clog\ pass\ benefits\ including\ tax\ relief|clog\ pass\ benefit\ tax\ deductible|clog\ pass\ benefits\ tax\ deductible|clog\ pass\ benefit\ tax\-deductible|clog\ pass\ benefits\ tax\-deductible|a\ clog\ pass\ benefit\ tax\-free|the\ clog\ pass\ benefit\ tax\-free|clog\-pass\-benefit\ tax\-free|clog\-pass\-benefits\ tax\-free|clog\ pass\ benefit\ paid\ in\ cash|clog\ pass\ benefits\ paid\ in\ cash|clog\ pass\ benefit\ paid\ by\ card|clog\ pass\ benefits\ paid\ by\ card|clog\ pass\ benefit\ paid\ via\ payroll|clog\ pass\ benefits\ paid\ via\ payroll|clog\ pass\ benefit\ in\ cash|clog\ pass\ benefits\ in\ cash|clog\ pass\ benefit\ by\ cheque|clog\ pass\ benefits\ by\ cheque|clog\ pass\ benefit\ by\ check|clog\ pass\ benefits\ by\ check|clog\ pass\ benefit\ via\ bank\ transfer|clog\ pass\ benefits\ via\ bank\ transfer|clog\ pass\ benefit\ by\ bank\ transfer|clog\ pass\ benefits\ by\ bank\ transfer|clog\ pass\ benefit\ direct\ deposit|clog\ pass\ benefits\ direct\ deposit|clog\ pass\ benefit\ in\ advance|clog\ pass\ benefits\ in\ advance|clog\ pass\ benefit\ in\ arrears|clog\ pass\ benefits\ in\ arrears|clog\ pass\ benefit\ upfront|clog\ pass\ benefits\ upfront|clog\ pass\ benefit\ on\ payday|clog\ pass\ benefits\ on\ payday|clog\ pass\ benefit\ paid\ monthly|clog\ pass\ benefits\ paid\ monthly|clog\ pass\ benefit\ paid\ weekly|clog\ pass\ benefits\ paid\ weekly|clog\ pass\ benefit\ paid\ annually|clog\ pass\ benefits\ paid\ annually|a\ clog\ pass\ benefit\ paid\ in\ cash|the\ clog\ pass\ benefit\ paid\ in\ cash|clog\-pass\-benefit\ paid\ in\ cash|clog\-pass\-benefits\ paid\ in\ cash|clog\ pass\ benefit\ subject\ to\ approval|clog\ pass\ benefits\ subject\ to\ approval|clog\ pass\ benefit\ upon\ approval|clog\ pass\ benefits\ upon\ approval|clog\ pass\ benefit\ after\ approval|clog\ pass\ benefits\ after\ approval|clog\ pass\ benefit\ with\ manager\ approval|clog\ pass\ benefits\ with\ manager\ approval|clog\ pass\ benefit\ subject\ to\ eligibility|clog\ pass\ benefits\ subject\ to\ eligibility|clog\ pass\ benefit\ if\ eligible|clog\ pass\ benefits\ if\ eligible|clog\ pass\ benefit\ when\ eligible|clog\ pass\ benefits\ when\ eligible|clog\ pass\ benefit\ for\ eligible\ employees|clog\ pass\ benefits\ for\ eligible\ employees|clog\ pass\ benefit\ for\ eligible\ staff|clog\ pass\ benefits\ for\ eligible\ staff|clog\ pass\ benefit\ while\ supplies\ last|clog\ pass\ benefits\ while\ supplies\ last|clog\ pass\ benefit\ limited\ availability|clog\ pass\ benefits\ limited\ availability|clog\ pass\ benefit\ first\ come\ first\ served|clog\ pass\ benefits\ first\ come\ first\ served|clog\ pass\ benefit\ subject\ to\ change|clog\ pass\ benefits\ subject\ to\ change|clog\ pass\ benefit\ may\ change|clog\ pass\ benefits\ may\ change|clog\ pass\ benefit\ at\ company\ discretion|clog\ pass\ benefits\ at\ company\ discretion|clog\ pass\ benefit\ with\ approval|clog\ pass\ benefits\ with\ approval|a\ clog\ pass\ benefit\ subject\ to\ approval|the\ clog\ pass\ benefit\ subject\ to\ approval|clog\-pass\-benefit\ subject\ to\ approval|clog\-pass\-benefits\ subject\ to\ approval|clog\ pass\ benefit\ via\ payroll|clog\ pass\ benefits\ via\ payroll|clog\ pass\ benefit\ through\ payroll|clog\ pass\ benefits\ through\ payroll|clog\ pass\ benefit\ enrollment|clog\ pass\ benefits\ enrollment|clog\ pass\ benefit\ enrolment|clog\ pass\ benefits\ enrolment|clog\ pass\ benefit\ for\ households|clog\ pass\ benefits\ for\ households|clog\ pass\ benefit\ \(hybrid\)|clog\ pass\ benefits\ \(hybrid\)|clog\ pass\ benefits\ \(remote\)|clog\ pass\ benefit\ \(onsite\)|clog\ pass\ benefits\ \(onsite\)|clog\ pass\ benefit\ payroll\ deduction|clog\ pass\ benefits\ payroll\ deduction|competitive\ clog\ pass\ benefit|competitive\ clog\ pass\ benefits|a\ competitive\ clog\ pass\ benefit|the\ competitive\ clog\ pass\ benefit|clog\-pass\-benefit\ via\ payroll|clog\-pass\-benefits\ via\ payroll|clog\-pass\-benefit\ enrollment|clog\-pass\-benefits\ enrollment|competitive\ clog\-pass\-benefit|competitive\ clog\-pass\-benefits)[.!)]?$/.test(x));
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
