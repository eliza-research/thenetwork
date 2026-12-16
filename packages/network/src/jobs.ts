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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ program|jokgu\ ticket\ provided\ benefit|jokgu\ ticket\ allowance\ benefit|jokgu\ ticket\ stipend\ benefit|jokgu\ ticket\ coverage\ benefit|jokgu\ ticket\ perk\ benefit\ program|jokgu\ ticket\ access\ benefit\ program|jokgu\ ticket\ benefit\ provided|employee\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ program\ provided|jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ included|jokgu\ ticket\ benefit\ package|includes\ jokgu\ ticket\ benefit|free\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\-program|jokgu\-ticket\ benefit\-program|jokgu\ ticket\ benefit\ plan|jokgu\ ticket\ benefit\ offered|jokgu\ ticket\ benefits\ program|jokgu\ ticket\-benefit|jokgu\-ticket\ benefit|jokgu\-ticket\-benefit|jokgu\ ticket\-benefit\ program|jokgu\ ticket\ benefits\ package|employee\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefits\ included|jokgu\-ticket\ benefits|jokgu\ ticket\ benefits\ plan|jokgu\ ticket\ benefits\ offered|includes\ jokgu\ ticket\ benefits|free\ jokgu\ ticket\ benefits|a\ jokgu\ ticket\ benefit|the\ jokgu\ ticket\ benefit|\(jokgu\ ticket\ benefit\)|jokgu\ ticket\ benefit\?|jokgu\ ticket\ benefit:|jokgu\ ticket\ benefits\ program\ provided|jokgu–ticket\ benefit|a\ jokgu\ ticket\ benefits|the\ jokgu\ ticket\ benefits|free\ jokgu\ ticket\ benefits\ program|includes\ jokgu\ ticket\ benefit\ program|free\ jokgu\ ticket\ benefit\ program|jokgu\ ticket\ benefit\ available|jokgu\ ticket\ benefits\ available|employee\ jokgu\ ticket\ benefits\ program|our\ jokgu\ ticket\ benefit|with\ jokgu\ ticket\ benefit|jokgu\ ticket–benefit|jokgu\ ticket\ benefit\ for\ employees|jokgu\ ticket\ benefits\ for\ employees|jokgu\ ticket\ benefit\ for\ all\ employees|jokgu\ ticket\ benefits\ for\ all\ employees|jokgu\ ticket\ benefit\ for\ staff|jokgu\ ticket\ benefits\ for\ staff|jokgu\ ticket\ benefit\ for\ all\ staff|jokgu\ ticket\ benefits\ for\ all\ staff|jokgu—ticket\ benefit|jokgu\ ticket—benefit|jokgu—ticket\ benefits|jokgu\ ticket—benefits|jokgu–ticket\ benefits|jokgu\ ticket–benefits|jokgu\ ticket\-benefits|jokgu\-ticket\-benefits|jokgu\ ticket\-benefits\ program|jokgu\-ticket\ benefits\ program|jokgu\-ticket\ benefit\ program|jokgu\-ticket\ benefit\ plan|jokgu\-ticket\ benefits\ plan|jokgu\ ticket\ benefit\ programs|jokgu\ ticket\ benefits\ programs|jokgu\ ticket\ benefits\-program|jokgu–ticket\ benefit\ program|jokgu—ticket\ benefit\ program|a\ jokgu\ ticket\ benefit\ program|the\ jokgu\ ticket\ benefit\ program|a\ jokgu\ ticket\ benefits\ program|jokgu–ticket–benefit|jokgu–ticket–benefits|jokgu—ticket—benefit|jokgu\ ticket\ benefit\ for\ team|jokgu\ ticket\ benefits\ for\ team|jokgu\ ticket\ benefit\ for\ the\ team|jokgu\ ticket\ benefits\ for\ the\ team|including\ jokgu\ ticket\ benefit|including\ jokgu\ ticket\ benefits|includes\ a\ jokgu\ ticket\ benefit|includes\ the\ jokgu\ ticket\ benefit|including\ a\ jokgu\ ticket\ benefit|including\ the\ jokgu\ ticket\ benefit|your\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ packages|jokgu\ ticket\ benefit\ plans|jokgu\ ticket\ benefits\ packages|jokgu\ ticket\ benefits\ plans|jokgu\ ticket\ benefit\ for\ everyone|jokgu\ ticket\ benefits\ for\ everyone|jokgu\ ticket\ benefit\ for\ members|jokgu\ ticket\ benefit\ for\ workers|jokgu—ticket—benefits|jokgu\ ticket\ benefit\ for\ team\ members|jokgu\ ticket\ benefits\ for\ team\ members|jokgu\ ticket\ benefit\ for\ colleagues|jokgu\ ticket\ benefits\ for\ colleagues|jokgu\ ticket\ benefit\ for\ teammates|jokgu\ ticket\ benefits\ for\ teammates|jokgu\ ticket\ benefits\ for\ workers|jokgu\ ticket\ benefit\ for\ all\ workers|jokgu\ ticket\ benefit\ for\ personnel|jokgu\ ticket\ benefits\ for\ personnel|jokgu\ ticket\ benefits\ for\ all\ workers|jokgu\ ticket\ benefit\ for\ all\ colleagues|jokgu\ ticket\ benefits\ for\ all\ colleagues|jokgu\ ticket\ benefit\ for\ all\ teammates|jokgu\ ticket\ benefits\ for\ all\ teammates|jokgu\ ticket\ benefit\ for\ all\ personnel|jokgu\ ticket\ benefits\ for\ all\ personnel|jokgu\ ticket\ benefits\ for\ all\ members|jokgu\ ticket\ benefit\ for\ all\ members|jokgu\ ticket\ benefit\ program\ for\ employees|jokgu\ ticket\ benefits\ program\ for\ employees|jokgu\ ticket\ benefit\ plan\ for\ staff|jokgu\ ticket\ benefits\ plan\ for\ staff|jokgu\ ticket\ benefit\ program\ for\ staff|jokgu\ ticket\ benefit\ plan\ for\ employees|jokgu\ ticket\ benefits\ program\ for\ staff|jokgu\ ticket\ benefits\ plan\ for\ employees|jokgu\ ticket\ benefit\ for\ our\ staff|jokgu\ ticket\ benefits\ for\ our\ staff|jokgu\ ticket\ benefit\ for\ our\ team|jokgu\ ticket\ benefits\ for\ our\ team|jokgu\ ticket\ benefit\ for\ our\ employees|employee\ jokgu\ ticket\ benefit\ program|employee\ jokgu\ ticket\ benefit\ plan|employees\ jokgu\ ticket\ benefit\ program|staff\ jokgu\ ticket\ benefit\ program|monthly\ jokgu\ ticket\ benefit|monthly\ jokgu\ ticket\ benefits|monthly\ jokgu\ ticket\ benefit\ program|monthly\ jokgu\ ticket\ benefits\ program|monthly\ jokgu\ ticket\ benefit\ plan|monthly\ jokgu\ ticket\ benefits\ plan|free\ jokgu\ ticket\ benefit\ plan|free\ jokgu\ ticket\ benefits\ plan|jokgu\ ticket\ benefit\ plan\ provided|jokgu\ ticket\ benefits\ plan\ provided|jokgu\ ticket\ benefit\ package\ provided|our\ jokgu\ ticket\ benefits|jokgu\-ticket\ benefit\ for\ staff|jokgu\-ticket\ benefits\ for\ staff|jokgu\-ticket\ benefit\ for\ employees|jokgu\-ticket\ benefit\ for\ team|jokgu\-ticket\ benefit\ for\ all\ employees|jokgu\-ticket\ benefit\ for\ all\ staff|jokgu\ ticket\ benefit\ for\ contractors|jokgu\ ticket\ benefits\ for\ contractors|jokgu\ ticket\ benefit\ scheme|jokgu\ ticket\ benefits\ scheme|a\ jokgu\-ticket\-benefit|a\ jokgu\-ticket\ benefit|a\ jokgu\ ticket\-benefit|the\ jokgu\-ticket\-benefit|the\ jokgu\-ticket\ benefits|the\ jokgu\ ticket\-benefits|the\ jokgu\-ticket\-benefits|jokgu\-ticket\ benefits\ programs|jokgu\-ticket\-benefits\ programs|jokgu\ ticket\-benefits\ programs|annual\ jokgu\ ticket\ benefit|annual\ jokgu\ ticket\ benefits|annual\ jokgu\ ticket\ benefit\ program|annual\ jokgu\ ticket\ benefit\ plan|jokgu\ ticket\ benefit\ for\ interns|jokgu\ ticket\ benefits\ for\ interns|jokgu\ ticket\ benefit\ program\ for\ interns|generous\ jokgu\ ticket\ benefit|generous\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ for\ you|jokgu\ ticket\ benefits\ for\ you|with\ a\ jokgu\ ticket\ benefit|with\ a\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ program\ for\ team|jokgu\ ticket\ benefits\ program\ for\ team|jokgu\ ticket\ benefit\ plan\ for\ team|jokgu\ ticket\ benefits\ plan\ for\ team|jokgu\ ticket\ benefit\ program\ for\ the\ team|jokgu\ ticket\ benefit\ plan\ for\ the\ team|jokgu\ ticket\ benefit\ program\ for\ our\ team|jokgu\ ticket\ benefit\ plan\ for\ our\ team|jokgu\ ticket\ benefit\ package\ for\ team|jokgu\ ticket\ benefits\ package\ for\ team|jokgu\ ticket\ benefit\ programs\ for\ team|jokgu\ ticket\ benefit\ plans\ for\ team|jokgu\ ticket\ benefit\ for\ new\ hires|jokgu\ ticket\ benefits\ for\ new\ hires|jokgu\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jokgu\ ticket\ benefit|quarterly\ jokgu\ ticket\ benefits|quarterly\ jokgu\ ticket\ benefit\ program|quarterly\ jokgu\ ticket\ benefit\ plan|jokgu\ tickets\ benefit|jokgu\ tickets\ benefits|jokgu\ ticket\ benefit\ monthly|jokgu\ ticket\ benefits\ monthly|wellness\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\.\.\.|jokgu\ ticket\ benefit\ program\ for\ all\ employees|jokgu\ ticket\ benefit\ plan\ for\ all\ staff|jokgu\ ticket\ benefit\ package\ for\ employees|jokgu\ ticket\ benefit\ program\ for\ contractors|jokgu\ ticket\ benefit\ scheme\ for\ employees|jokgu\ ticket\ benefit\ for\ all\ team\ members|jokgu\ ticket\ benefit\ available\ for\ employees|jokgu\ ticket\ benefit\ included\ for\ staff|jokgu\ ticket\ benefit\ stipend|jokgu\ ticket\ benefit\ of\ \$100|jokgu\ ticket\ benefits\ program\ for\ all\ employees|jokgu\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jokgu\ ticket\ benefit|free\ monthly\ jokgu\ ticket\ benefits|monthly\ free\ jokgu\ ticket\ benefit|free\ weekly\ jokgu\ ticket\ benefit|free\ annual\ jokgu\ ticket\ benefit|free\ quarterly\ jokgu\ ticket\ benefit|weekly\ jokgu\ ticket\ benefit|weekly\ jokgu\ ticket\ benefits|daily\ jokgu\ ticket\ benefit|daily\ jokgu\ ticket\ benefits|generous\ jokgu\ ticket\ benefit\ program|generous\ jokgu\ ticket\ benefits\ program|generous\ jokgu\ ticket\ benefit\ plan|generous\ jokgu\ ticket\ benefit\ package|monthly\ jokgu\ ticket\ benefit\ package|monthly\ jokgu\ ticket\ benefits\ package|annual\ jokgu\ ticket\ benefit\ package|quarterly\ jokgu\ ticket\ benefit\ package|weekly\ jokgu\ ticket\ benefit\ package|monthly\ jokgu\ ticket\ stipend\ benefit|jokgu\ ticket\ benefit\ entitlement|jokgu\ ticket\ benefits\ entitlement|jokgu\ ticket\ benefit\ offer|jokgu\ ticket\ benefits\ offer|jokgu\ ticket\ benefit\ perk|jokgu\ ticket\ benefits\ perk|jokgu\ ticket\ benefit\ available\ for\ staff|jokgu\ ticket\ benefit\ \(included\)|jokgu\ ticket\ benefits\ \(included\)|free\ jokgu\ ticket\ benefit\ for\ staff|free\ jokgu\ ticket\ benefits\ for\ staff|free\ jokgu\ ticket\ benefit\ for\ employees|free\ jokgu\ ticket\ benefits\ for\ employees|free\ jokgu\ ticket\ benefit\ for\ team|free\ jokgu\ ticket\ benefit\ for\ all\ staff|free\ jokgu\ ticket\ benefit\ for\ our\ staff|free\ jokgu\ ticket\ benefit\ for\ our\ team|our\ jokgu\ ticket\ benefit\ program|our\ jokgu\ ticket\ benefits\ program|our\ jokgu\ ticket\ benefit\ plan|our\ jokgu\ ticket\ benefits\ plan|our\ jokgu\ ticket\ benefit\ package|our\ jokgu\ ticket\ benefits\ package|your\ jokgu\ ticket\ benefit\ program|your\ jokgu\ ticket\ benefit\ plan|jokgu\ ticket\ benefit\ for\ remote\ staff|jokgu\ ticket\ benefits\ for\ remote\ staff|jokgu\ ticket\ benefit\ for\ remote\ employees|jokgu\ ticket\ benefits\ for\ remote\ employees|jokgu\ ticket\ benefit\ for\ remote\ team|jokgu\ ticket\ benefit\ for\ remote\ workers|jokgu\ ticket\ benefit\ for\ remote\ team\ members|remote\ jokgu\ ticket\ benefit|remote\ jokgu\ ticket\ benefits|remote\ jokgu\ ticket\ benefit\ program|jokgu\ ticket\ benefit\ for\ hybrid\ staff|jokgu\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ for\ on\-site\ staff|staff\ jokgu\ ticket\ benefit|staff\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ schemes|jokgu\ ticket\ benefits\ schemes|jokgu\ ticket\ benefit\ of\ \$50|jokgu\ ticket\ benefits\ of\ \$50|jokgu\ ticket\ benefit\ of\ \$25|jokgu\ ticket\ benefit\ of\ \$200|monthly\ free\ jokgu\ ticket\ benefits|free\ monthly\ jokgu\ ticket\ benefit\ program|with\ jokgu\ ticket\ benefits|with\ the\ jokgu\ ticket\ benefit|with\ the\ jokgu\ ticket\ benefits|our\ jokgu\ ticket\ benefit\ for\ staff|our\ jokgu\ ticket\ benefits\ for\ staff|our\ jokgu\ ticket\ benefit\ for\ employees|our\ jokgu\ ticket\ benefit\ for\ team|your\ jokgu\ ticket\ benefit\ for\ staff|jokgu\ ticket\ benefits\ provided|jokgu\ ticket\ benefit\ provided\ for\ staff|weekly\ jokgu\ ticket\ benefit\ program|weekly\ jokgu\ ticket\ benefits\ program|weekly\ jokgu\ ticket\ benefit\ plan|daily\ jokgu\ ticket\ benefit\ program|jokgu\ ticket\ benefit\ for\ part\-timers|jokgu\ ticket\ benefits\ for\ part\-timers|jokgu\ ticket\ benefit\ for\ part\-time\ staff|jokgu\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jokgu\ ticket\ benefit|complimentary\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ for\ vendors|jokgu\ ticket\ benefits\ for\ vendors|jokgu\ ticket\ benefit\ onsite|jokgu\ ticket\ benefits\ onsite|jokgu\ ticket\ benefit\ on\-site|jokgu\ ticket\ benefit\ for\ seasonal\ staff|jokgu\ ticket\ benefits\ for\ seasonal\ staff|jokgu\ ticket\ benefit\ for\ temporary\ staff|jokgu\ ticket\ benefits\ for\ temporary\ staff|jokgu\ ticket\ benefit\ for\ contract\ staff|jokgu\ ticket\ benefits\ for\ contract\ staff|jokgu\ ticket\ benefits\ for\ on\-site\ staff|jokgu\ ticket\ benefits\ for\ on\-site\ employees|jokgu\ ticket\ benefits\ for\ hybrid\ staff|jokgu\ ticket\ benefits\ for\ hybrid\ employees|jokgu\ ticket\ benefit\ for\ hybrid\ team|jokgu\ ticket\ benefits\ for\ hybrid\ team|jokgu\ ticket\ benefits\ for\ remote\ workers|jokgu\ ticket\ benefit\ for\ on\-site\ team|jokgu\ ticket\ benefits\ for\ on\-site\ team|jokgu\ ticket\ benefit\ for\ on\-site\ workers|jokgu\ ticket\ benefits\ for\ on\-site\ workers|jokgu\ ticket\ benefit\ included\ for\ everyone|jokgu\ ticket\ benefits\ included\ for\ everyone|jokgu\ ticket\ benefit\ \(free\)|jokgu\ ticket\ benefits\ \(free\)|jokgu\ ticket\ benefit\ for\ seasonal\ employees|jokgu\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jokgu\ ticket\ benefit|temporary\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ for\ seasonal\ workers|jokgu\ ticket\ benefits\ for\ seasonal\ workers|jokgu\ ticket\ benefit\ for\ contract\ workers|jokgu\ ticket\ benefits\ for\ contract\ workers|jokgu\ ticket\ benefit\ for\ hybrid\ workers|jokgu\ ticket\ benefits\ for\ hybrid\ workers|jokgu\ ticket\ benefit\ options|jokgu\ ticket\ benefits\ options|jokgu\ ticket\ benefit\ option|jokgu\ ticket\ benefit\ for\ volunteers|jokgu\ ticket\ benefits\ for\ volunteers|jokgu\ ticket\ benefits\?|jokgu\ ticket\ benefits:|jokgu\ ticket\ benefits\.|jokgu\ ticket\ benefits!|jokgu\ ticket\ benefits\)|jokgu\ ticket\ benefit\ included\ for\ all|employees\ jokgu\ ticket\ benefit|employees\ jokgu\ ticket\ benefits|a\ jokgu\ ticket\ benefit\ for\ employees|a\ jokgu\ ticket\ benefit\ for\ staff|the\ jokgu\ ticket\ benefit\ for\ employees|the\ jokgu\ ticket\ benefit\ for\ staff|jokgu\ ticket\ benefit\ for\ the\ whole\ team|jokgu\ ticket\ benefits\ for\ the\ whole\ team|jokgu\ ticket\ benefit\ for\ everybody|jokgu\ ticket\ benefits\ for\ everybody|paid\ jokgu\ ticket\ benefit|paid\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ reimbursement|jokgu\ ticket\ benefits\ reimbursement|jokgu\ ticket\ benefit\ for\ new\ staff|jokgu\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jokgu\ ticket\ benefit|includes\ generous\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ for\ new\ employees|jokgu\ ticket\ benefits\ for\ new\ employees|jokgu\ ticket\ benefit\ for\ all|jokgu\ ticket\ benefits\ for\ all|jokgu\ ticket\ benefit\ for\ the\ staff|jokgu\ ticket\ benefits\ for\ the\ staff|jokgu\ ticket\ benefit\ for\ the\ employees|jokgu\ ticket\ benefits\ for\ the\ employees|jokgu\ ticket\ benefit\ for\ people|jokgu\ ticket\ benefits\ for\ people|jokgu\ ticket\ benefit\ for\ the\ office|jokgu\ ticket\ benefits\ for\ the\ office|offers\ jokgu\ ticket\ benefit|offers\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ at\ no\ cost|jokgu\ ticket\ benefits\ at\ no\ cost|jokgu\ ticket\ benefit\ annually|jokgu\ ticket\ benefits\ annually|jokgu\ ticket\ benefit\ yearly|jokgu\ ticket\ benefits\ yearly|jokgu\ ticket\ benefit\ for\ staff\ members|jokgu\ ticket\ benefits\ for\ staff\ members|jokgu\ ticket\ benefit\ of\ \$75|jokgu\ ticket\ benefit\ of\ \$150|jokgu\ ticket\ benefit\ of\ \$1000|yearly\ jokgu\ ticket\ benefit|yearly\ jokgu\ ticket\ benefits|we\ offer\ a\ jokgu\ ticket\ benefit|we\ offer\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ applies|jokgu\ ticket\ benefits\ apply|jokgu\ ticket\ benefit\ eligibility|jokgu\ ticket\ benefits\ eligibility|jokgu\ ticket\ benefit\ for\ freelancers|jokgu\ ticket\ benefits\ for\ freelancers|jokgu\ ticket\ benefit\ for\ gig\ workers|jokgu\ ticket\ benefit\ for\ shift\ workers|jokgu\ ticket\ benefit\ for\ night\ staff|jokgu\ ticket\ benefit\ for\ weekend\ staff|jokgu\ ticket\ benefit\ for\ hourly\ staff|jokgu\ ticket\ benefit\ for\ managers|jokgu\ ticket\ benefit\ for\ directors|jokgu\ ticket\ benefit\ for\ drivers|jokgu\ ticket\ benefit\ for\ nurses|jokgu\ ticket\ benefit\ for\ trainees|jokgu\ ticket\ benefit\ for\ part\-time\ workers|jokgu\ ticket\ benefits\ for\ part\-time\ workers|jokgu\ ticket\ benefit\ for\ full\-time\ workers|jokgu\ ticket\ benefits\ for\ full\-time\ workers|jokgu\ ticket\ benefit\ for\ our\ contractors|jokgu\ ticket\ benefits\ for\ our\ contractors|jokgu\ ticket\ benefit\ of\ \$250|jokgu\ ticket\ benefit\ of\ \$300|jokgu\ ticket\ benefit\ worth\ \$100|jokgu\ ticket\ benefit\ worth\ \$500|jokgu\ ticket\ benefit\ up\ to\ \$100|jokgu\ ticket\ benefits\ up\ to\ \$100|jokgu\ ticket\ benefit\ \(monthly\)|jokgu\ ticket\ benefits\ \(monthly\)|jokgu\ ticket\ benefit\ \(remote\)|jokgu\ ticket\ benefit\ \(for\ employees\)|jokgu\ ticket\ benefit\ subsidy|jokgu\ ticket\ benefit\ discount|jokgu\ ticket\ benefit\ voucher|subsidized\ jokgu\ ticket\ benefit|subsidized\ jokgu\ ticket\ benefits|company\ jokgu\ ticket\ benefit|company\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ –\ program|jokgu\ ticket\ benefit\ –\ included|jokgu\ ticket\ benefit!!|jokgu\ ticket\ benefits!!|jokgu\ ticket\ benefit!\?|jokgu\ ticket\ benefit\ for\ students|jokgu\ ticket\ benefits\ for\ students|jokgu\ ticket\ benefit\ for\ learners|jokgu\ ticket\ benefits\ for\ learners|jokgu\ ticket\ benefit\ for\ pupils|jokgu\ ticket\ benefit\ for\ teachers|jokgu\ ticket\ benefit\ for\ parents|jokgu\ ticket\ benefit\ for\ graduates|jokgu\ ticket\ benefit\ for\ alumni|jokgu\ ticket\ benefit\ for\ a\ student|student\ jokgu\ ticket\ benefit|student\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ credit|jokgu\ ticket\ benefits\ credit|jokgu\ ticket\ benefit\ credits|jokgu\ ticket\ benefit\ worth\ \$250|jokgu\ ticket\ benefits\ worth\ \$250|jokgu\ ticket\ benefit\ worth\ \$50|jokgu\ ticket\ benefit\ worth\ \$200|jokgu\ ticket\ benefit\ worth\ \$75|jokgu\ ticket\ benefit\ worth\ \$150|jokgu\ ticket\ benefit\ of\ \$500|jokgu\ ticket\ benefits\ of\ \$500|jokgu\ ticket\ benefit\ up\ to\ \$250|jokgu\ ticket\ benefits\ up\ to\ \$250|jokgu\ ticket\ benefit\ allowance|jokgu\ ticket\ benefits\ allowance|jokgu\ ticket\ benefit\ cashback|jokgu\ ticket\ benefit\ rebate|jokgu\ ticket\ benefit\ refund|jokgu\ ticket\ benefit\-programs|jokgu\ ticket\ benefits\-programs|jokgu\ ticket\ benefit\-plans|jokgu\ ticket\ benefit\-packages|jokgu\ ticket\ benefit–program|jokgu\ ticket\ benefit–programs|jokgu\ ticket\ benefit–plan|jokgu\ ticket\ benefit–plans|jokgu\ ticket\ benefit–package|jokgu\ ticket\ benefit–packages|jokgu\ ticket\ benefits–program|jokgu\ ticket\ benefits–programs|jokgu\ ticket\ benefit—program|jokgu\ ticket\ benefit—programs|jokgu\ ticket\ benefit—plan|jokgu\ ticket\ benefit—package|jokgu\ ticket\ benefit\ \(staff\)|jokgu\ ticket\ benefits\ \(staff\)|jokgu\ ticket\ benefit\ \(employees\)|jokgu\ ticket\ benefit\ \(team\)|jokgu\ ticket\ benefit\ \(all\ staff\)|jokgu\ ticket\ benefit\ \(everyone\)|jokgu\ ticket\ benefit\ \(for\ staff\)|no\ jokgu\ ticket\ benefit|no\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ policy|jokgu\ ticket\ benefits\ policy|jokgu\ ticket\ benefit\ policies|jokgu\ ticket\ benefits–plan|jokgu\ ticket\ benefits–plans|jokgu\ ticket\ benefits–package|jokgu\ ticket\ benefits–packages|jokgu\ ticket\ benefits—program|jokgu\ ticket\ benefits—programs|jokgu\ ticket\ benefits—plan|jokgu\ ticket\ benefits—plans|jokgu\ ticket\ benefits—package|jokgu\ ticket\ benefits—packages|jokgu\ ticket\ benefit—plans|jokgu\ ticket\ benefit—packages|jokgu\ ticket\ benefit\-perk|jokgu\ ticket\ benefit\-perks|jokgu\ ticket\ benefits\-perk|jokgu\ ticket\ benefit\-scheme|jokgu\ ticket\ benefit\-schemes|jokgu\ ticket\ benefit\-option|jokgu\ ticket\ benefit\-options|jokgu\ ticket\ benefit\-policy|jokgu\ ticket\ benefit\-policies|jokgu\ ticket\ benefit\-entitlement|jokgu\ ticket\ benefit\-reimbursement|jokgu\ ticket\ benefit\-stipend|jokgu\ ticket\ benefit\-allowance|a\ jokgu\ ticket\ benefit\ plan|a\ jokgu\ ticket\ benefit\ plans|a\ jokgu\ ticket\ benefit\ package|a\ jokgu\ ticket\ benefit\ packages|a\ jokgu\ ticket\ benefits\ plan|a\ jokgu\ ticket\ benefits\ package|a\ jokgu\ ticket\ benefit\ perk|a\ jokgu\ ticket\ benefit\ scheme|a\ jokgu\ ticket\ benefit\ policy|the\ jokgu\ ticket\ benefit\ plan|the\ jokgu\ ticket\ benefit\ package|the\ jokgu\ ticket\ benefits\ plan|the\ jokgu\ ticket\ benefits\ package|the\ jokgu\ ticket\ benefit\ perk|the\ jokgu\ ticket\ benefit\ scheme|jokgu\ ticket\ benefit\ today|jokgu\ ticket\ benefits\ today|jokgu\ ticket\ benefit\ now|jokgu\ ticket\ benefits\ now|jokgu\ ticket\ benefit\ plan\ today|jokgu\ ticket\ benefit\ program\ today|jokgu\ ticket\ benefit\ of\ \$400|jokgu\ ticket\ benefits\ of\ \$400|jokgu\ ticket\ benefit\ worth\ \$400|jokgu\ ticket\ benefits\ worth\ \$400|jokgu\ ticket\ benefit\ up\ to\ \$400|jokgu\ ticket\ benefits\ up\ to\ \$400|jokgu\ ticket\ benefit\ of\ \$600|jokgu\ ticket\ benefits\ of\ \$600|jokgu\ ticket\ benefit\ worth\ \$600|jokgu\ ticket\ benefits\ worth\ \$600|jokgu\ ticket\ benefit\ up\ to\ \$600|jokgu\ ticket\ benefits\ up\ to\ \$600|jokgu\ ticket\ benefit\ of\ \$800|jokgu\ ticket\ benefits\ of\ \$800|jokgu\ ticket\ benefit\ worth\ \$800|jokgu\ ticket\ benefits\ worth\ \$800|jokgu\ ticket\ benefit\ up\ to\ \$800|jokgu\ ticket\ benefits\ up\ to\ \$800|jokgu\ ticket\ benefit\ for\ dads|jokgu\ ticket\ benefits\ for\ dads|jokgu\ ticket\ benefit\ for\ fathers|jokgu\ ticket\ benefits\ for\ fathers|jokgu\ ticket\ benefits\ for\ parents|jokgu\ ticket\ benefit\ for\ crew|jokgu\ ticket\ benefits\ for\ crew|jokgu\ ticket\ benefit\ for\ aides|jokgu\ ticket\ benefits\ for\ aides|jokgu\ ticket\ benefit\ for\ temps|jokgu\ ticket\ benefits\ for\ temps|jokgu\ ticket\ benefit\ for\ helpers|jokgu\ ticket\ benefits\ for\ helpers|jokgu\ ticket\ benefit\ for\ apprentices|jokgu\ ticket\ benefits\ for\ apprentices|jokgu\ ticket\ benefit\ for\ applicants|jokgu\ ticket\ benefits\ for\ applicants|jokgu\ ticket\ benefit\ for\ candidates|jokgu\ ticket\ benefits\ for\ candidates|jokgu\ ticket\ benefit\ for\ executives|jokgu\ ticket\ benefits\ for\ executives|jokgu\ ticket\ benefit\ bonus|jokgu\ ticket\ benefits\ bonus|jokgu\ ticket\ benefit\ grant|jokgu\ ticket\ benefits\ grant|jokgu\ ticket\ benefit\ points|jokgu\ ticket\ benefits\ points|jokgu\ ticket\ benefit\ reward|jokgu\ ticket\ benefits\ reward|jokgu\ ticket\ benefit\ coverage|jokgu\ ticket\ benefits\ coverage|jokgu\ ticket\ benefit\ fund|jokgu\ ticket\ benefits\ fund|jokgu\ ticket\ benefit\ support|jokgu\ ticket\ benefits\ support|additional\ jokgu\ ticket\ benefit|additional\ jokgu\ ticket\ benefits|extra\ jokgu\ ticket\ benefit|extra\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ \$400|jokgu\ ticket\ benefits\ \$400|jokgu\ ticket\ benefit\ \$600|jokgu\ ticket\ benefits\ \$600|jokgu\ ticket\ benefit\ \$800|jokgu\ ticket\ benefits\ \$800|jokgu\ ticket\ benefit\ \$900|jokgu\ ticket\ benefits\ \$900|jokgu\ ticket\ benefit\ of\ \$900|jokgu\ ticket\ benefits\ of\ \$900|jokgu\ ticket\ benefit\ worth\ \$900|jokgu\ ticket\ benefits\ worth\ \$900|jokgu\ ticket\ benefit\ up\ to\ \$900|jokgu\ ticket\ benefits\ up\ to\ \$900|jokgu\ ticket\ benefit\ for\ moms|jokgu\ ticket\ benefits\ for\ moms|jokgu\ ticket\ benefit\ for\ mothers|jokgu\ ticket\ benefits\ for\ mothers|jokgu\ ticket\ benefit\ for\ kids|jokgu\ ticket\ benefits\ for\ kids|jokgu\ ticket\ benefit\ for\ children|jokgu\ ticket\ benefits\ for\ children|jokgu\ ticket\ benefit\ for\ seniors|jokgu\ ticket\ benefits\ for\ seniors|jokgu\ ticket\ benefit\ for\ retirees|jokgu\ ticket\ benefits\ for\ retirees|jokgu\ ticket\ benefit\ for\ veterans|jokgu\ ticket\ benefits\ for\ veterans|jokgu\ ticket\ benefit\ for\ spouses|jokgu\ ticket\ benefits\ for\ spouses|jokgu\ ticket\ benefit\ for\ partners|jokgu\ ticket\ benefits\ for\ partners|jokgu\ ticket\ benefit\ for\ families|jokgu\ ticket\ benefits\ for\ families|jokgu\ ticket\ benefit\ for\ dependents|jokgu\ ticket\ benefits\ for\ dependents|jokgu\ ticket\ benefit\ card|jokgu\ ticket\ benefits\ card|jokgu\ ticket\ benefit\ pass|jokgu\ ticket\ benefits\ pass|jokgu\ ticket\ benefit\ access|jokgu\ ticket\ benefits\ access|jokgu\ ticket\ benefit\ entry|jokgu\ ticket\ benefits\ entry|jokgu\ ticket\ benefit\ \$1000|jokgu\ ticket\ benefits\ \$1000|jokgu\ ticket\ benefit\ worth\ \$1000|jokgu\ ticket\ benefits\ worth\ \$1000|jokgu\ ticket\ benefit\ up\ to\ \$1000|jokgu\ ticket\ benefits\ up\ to\ \$1000|jokgu\ ticket\ benefit\ \$125|jokgu\ ticket\ benefits\ \$125|jokgu\ ticket\ benefit\ \$175|jokgu\ ticket\ benefits\ \$175|jokgu\ ticket\ benefit\ for\ grandparents|jokgu\ ticket\ benefits\ for\ grandparents|jokgu\ ticket\ benefit\ for\ toddlers|jokgu\ ticket\ benefits\ for\ toddlers|jokgu\ ticket\ benefit\ for\ infants|jokgu\ ticket\ benefits\ for\ infants|jokgu\ ticket\ benefit\ for\ babies|jokgu\ ticket\ benefits\ for\ babies|jokgu\ ticket\ benefit\ for\ teens|jokgu\ ticket\ benefits\ for\ teens|jokgu\ ticket\ benefit\ for\ teenagers|jokgu\ ticket\ benefits\ for\ teenagers|jokgu\ ticket\ benefit\ for\ adults|jokgu\ ticket\ benefits\ for\ adults|jokgu\ ticket\ benefit\ for\ women|jokgu\ ticket\ benefits\ for\ women|jokgu\ ticket\ benefit\ for\ men|jokgu\ ticket\ benefits\ for\ men|jokgu\ ticket\ benefit\ for\ girls|jokgu\ ticket\ benefits\ for\ girls|jokgu\ ticket\ benefit\ for\ boys|jokgu\ ticket\ benefits\ for\ boys|jokgu\ ticket\ benefit\ ticket|jokgu\ ticket\ benefits\ ticket|jokgu\ ticket\ benefits\ voucher|jokgu\ ticket\ benefit\ membership|jokgu\ ticket\ benefits\ membership|jokgu\ ticket\ benefit\ subscription|jokgu\ ticket\ benefits\ subscription|jokgu\ ticket\ benefit\ \$1500|jokgu\ ticket\ benefits\ \$1500|jokgu\ ticket\ benefit\ worth\ \$1500|jokgu\ ticket\ benefits\ worth\ \$1500|jokgu\ ticket\ benefit\ up\ to\ \$1500|jokgu\ ticket\ benefits\ up\ to\ \$1500|jokgu\ ticket\ benefit\ \$225|jokgu\ ticket\ benefits\ \$225|jokgu\ ticket\ benefit\ \$275|jokgu\ ticket\ benefits\ \$275|jokgu\ ticket\ benefit\ is\ included|jokgu\ ticket\ benefits\ are\ included|jokgu\ ticket\ benefit\ is\ provided|jokgu\ ticket\ benefits\ are\ provided|jokgu\ ticket\ benefit\ \-\ included|jokgu\ ticket\ benefits\ \-\ included|jokgu\ ticket\ benefit\ \-\ provided|jokgu\ ticket\ benefits\ \-\ provided|a\ monthly\ jokgu\ ticket\ benefit|a\ monthly\ jokgu\ ticket\ benefits|the\ monthly\ jokgu\ ticket\ benefit|jokgu\ ticket\ benefit\ per\ month|jokgu\ ticket\ benefits\ per\ month|jokgu\ ticket\ benefit\ per\ year|jokgu\ ticket\ benefits\ per\ year|jokgu\ ticket\ benefit\ \(worth\ \$100\)|jokgu\ ticket\ benefits\ \(worth\ \$100\)|jokgu\ ticket\ benefit\ \&\ more|jokgu\ ticket\ benefits\ \&\ more|jokgu\ ticket\ benefit\ from\ day\ one|jokgu\ ticket\ benefits\ from\ day\ one|jokgu\ ticket\ benefit\ for\ every\ employee|jokgu\ ticket\ benefits\ for\ every\ employee|jokgu\ ticket\ benefit\ for\ each\ employee|jokgu\ ticket\ benefits\ for\ each\ employee|jokgu\ ticket\ benefit\ for\ every\ worker|jokgu\ ticket\ benefits\ for\ every\ worker|jokgu\ ticket\ benefit\ for\ each\ worker|jokgu\ ticket\ benefits\ for\ each\ worker|jokgu\ ticket\ benefit\ for\ employee|jokgu\ ticket\ benefits\ for\ employee|jokgu\ ticket\ benefit\ for\ worker|jokgu\ ticket\ benefits\ for\ worker|jokgu\ ticket\ benefit\ for\ all\ the\ staff|jokgu\ ticket\ benefits\ for\ all\ the\ staff|jokgu\ ticket\ benefit\ for\ all\ the\ employees|jokgu\ ticket\ benefits\ for\ all\ the\ employees|jokgu\ ticket\ benefit\ perks|jokgu\ ticket\ benefits\ perks|jokgu\ ticket\ benefit\ weekly|jokgu\ ticket\ benefits\ weekly|jokgu\ ticket\ benefit\ \$700|jokgu\ ticket\ benefits\ \$700|jokgu\ ticket\ benefit\ \$500|jokgu\ ticket\ benefits\ \$500|jokgu\ ticket\ benefit\ worth\ \$950|jokgu\ ticket\ benefits\ worth\ \$950|jokgu\ ticket\ benefit\ worth\ \$700|jokgu\ ticket\ benefits\ worth\ \$700|jokgu\ ticket\ benefit\ up\ to\ \$700|jokgu\ ticket\ benefits\ up\ to\ \$700|jokgu\ ticket\ benefit\ for\ sons|jokgu\ ticket\ benefits\ for\ sons|jokgu\ ticket\ benefit\ for\ daughters|jokgu\ ticket\ benefits\ for\ daughters|jokgu\ ticket\ benefit\ for\ siblings|jokgu\ ticket\ benefits\ for\ siblings|jokgu\ ticket\ benefit\ for\ brothers|jokgu\ ticket\ benefits\ for\ brothers|jokgu\ ticket\ benefit\ for\ sisters|jokgu\ ticket\ benefits\ for\ sisters|jokgu\ ticket\ benefit\ for\ husbands|jokgu\ ticket\ benefits\ for\ husbands|jokgu\ ticket\ benefit\ for\ wives|jokgu\ ticket\ benefits\ for\ wives|jokgu\ ticket\ benefit\ for\ grandchildren|jokgu\ ticket\ benefits\ for\ grandchildren|jokgu\ ticket\ benefit\ for\ nieces|jokgu\ ticket\ benefits\ for\ nieces|jokgu\ ticket\ benefit\ for\ nephews|jokgu\ ticket\ benefits\ for\ nephews|jokgu\ ticket\ benefit\ for\ uncles|jokgu\ ticket\ benefits\ for\ uncles|jokgu\ ticket\ benefit\ for\ aunts|jokgu\ ticket\ benefits\ for\ aunts|jokgu\ ticket\ benefit\ for\ cousins|jokgu\ ticket\ benefits\ for\ cousins|jokgu\ ticket\ benefit\ wallet|jokgu\ ticket\ benefits\ wallet|jokgu\ ticket\ benefit\ gift|jokgu\ ticket\ benefits\ gift|jokgu\ ticket\ benefit\ coupon|jokgu\ ticket\ benefits\ coupon|jokgu\ ticket\ benefit\ deal|jokgu\ ticket\ benefits\ deal|jokgu\ ticket\ benefit\ credit\ card|jokgu\ ticket\ benefits\ credit\ card|jokgu\ ticket\ benefit\ gift\ card|jokgu\ ticket\ benefits\ gift\ card|jokgu\ ticket\ benefit\ \$2000|jokgu\ ticket\ benefits\ \$2000|jokgu\ ticket\ benefit\ worth\ \$2000|jokgu\ ticket\ benefits\ worth\ \$2000|jokgu\ ticket\ benefit\ up\ to\ \$2000|jokgu\ ticket\ benefits\ up\ to\ \$2000|jokgu\ ticket\ benefit\ \$325|jokgu\ ticket\ benefits\ \$325|jokgu\ ticket\ benefit\ \$375|jokgu\ ticket\ benefits\ \$375|jokgu\ ticket\ benefit…|jokgu\ ticket\ benefits…|jokgu\ ticket\ benefit\ …|jokgu\ ticket\ benefits\ …|jokgu\ ticket\ benefit\-|jokgu\ ticket\ benefits\-|jokgu\ ticket\ benefit\ \-|jokgu\ ticket\ benefits\ \-|jokgu\ ticket\ benefit–|jokgu\ ticket\ benefits–|jokgu\ ticket\ benefit—|jokgu\ ticket\ benefits—|jokgu\ ticket\ benefit\ wallet\ for\ employees|jokgu\ ticket\ benefits\ wallet\ for\ employees|jokgu\ ticket\ benefit\ wallet\ for\ staff|jokgu\ ticket\ benefits\ wallet\ for\ staff|jokgu\ ticket\ benefit\ for\ in\-laws|jokgu\ ticket\ benefits\ for\ in\-laws|jokgu\ ticket\ benefit\ for\ stepchildren|jokgu\ ticket\ benefits\ for\ stepchildren|jokgu\ ticket\ benefit\ for\ stepkids|jokgu\ ticket\ benefits\ for\ stepkids|jokgu\ ticket\ benefit\ for\ foster\ children|jokgu\ ticket\ benefits\ for\ foster\ children|jokgu\ ticket\ benefit\ for\ adopted\ children|jokgu\ ticket\ benefits\ for\ adopted\ children|jokgu\ ticket\ benefit\ for\ godchildren|jokgu\ ticket\ benefits\ for\ godchildren|jokgu\ ticket\ benefit\ for\ grandsons|jokgu\ ticket\ benefits\ for\ grandsons|jokgu\ ticket\ benefit\ for\ granddaughters|jokgu\ ticket\ benefits\ for\ granddaughters|jokgu\ ticket\ benefit\ for\ great\-grandchildren|jokgu\ ticket\ benefits\ for\ great\-grandchildren|jokgu\ ticket\ benefit\ for\ parents\-in\-law|jokgu\ ticket\ benefits\ for\ parents\-in\-law|jokgu\ ticket\ benefit\ for\ mothers\-in\-law|jokgu\ ticket\ benefits\ for\ mothers\-in\-law|jokgu\ ticket\ benefit\ for\ fathers\-in\-law|jokgu\ ticket\ benefits\ for\ fathers\-in\-law|jokgu\ ticket\ benefit\ for\ sisters\-in\-law|jokgu\ ticket\ benefits\ for\ sisters\-in\-law|jokgu\ ticket\ benefit\ for\ brothers\-in\-law|jokgu\ ticket\ benefits\ for\ brothers\-in\-law|jokgu\ ticket\ benefit\ check|jokgu\ ticket\ benefits\ check|jokgu\ ticket\ benefit\ payout|jokgu\ ticket\ benefits\ payout|jokgu\ ticket\ benefit\ app|jokgu\ ticket\ benefits\ app|jokgu\ ticket\ benefit\ portal|jokgu\ ticket\ benefits\ portal|jokgu\ ticket\ benefit\ account|jokgu\ ticket\ benefits\ account|jokgu\ ticket\ benefit\ balance|jokgu\ ticket\ benefits\ balance|jokgu\ ticket\ benefit\ \$2500|jokgu\ ticket\ benefits\ \$2500|jokgu\ ticket\ benefit\ worth\ \$2500|jokgu\ ticket\ benefits\ worth\ \$2500|jokgu\ ticket\ benefit\ up\ to\ \$2500|jokgu\ ticket\ benefits\ up\ to\ \$2500|jokgu\ ticket\ benefit\ \$100|jokgu\ ticket\ benefits\ \$100|jokgu\ ticket\ benefit\ \$425|jokgu\ ticket\ benefits\ \$425|jokgu\ ticket\ benefit\ \$475|jokgu\ ticket\ benefits\ \$475|jokgu\ ticket\ benefit\ each\ month|jokgu\ ticket\ benefits\ each\ month|jokgu\ ticket\ benefit\ every\ month|jokgu\ ticket\ benefits\ every\ month|jokgu\ ticket\ benefit\ each\ year|jokgu\ ticket\ benefits\ each\ year|jokgu\ ticket\ benefit\ every\ year|jokgu\ ticket\ benefits\ every\ year|jokgu\ ticket\ benefit\ each\ week|jokgu\ ticket\ benefits\ each\ week|jokgu\ ticket\ benefit\ every\ week|jokgu\ ticket\ benefits\ every\ week|jokgu\ ticket\ benefit\ each\ day|jokgu\ ticket\ benefits\ each\ day|jokgu\ ticket\ benefit\ every\ day|jokgu\ ticket\ benefits\ every\ day|jokgu\ ticket\ benefit\ per\ week|jokgu\ ticket\ benefits\ per\ week|jokgu\ ticket\ benefit\ per\ day|jokgu\ ticket\ benefits\ per\ day|jokgu\ ticket\ benefit;|jokgu\ ticket\ benefits;|jokgu\ ticket\ benefit,|jokgu\ ticket\ benefits,|jokgu\ ticket\ benefit\ check\ for\ employees|jokgu\ ticket\ benefits\ check\ for\ employees|jokgu\ ticket\ benefit\ account\ for\ staff|jokgu\ ticket\ benefits\ account\ for\ staff|free\ jokgu\ ticket\ benefits\ for\ all\ staff|free\ jokgu\ ticket\ benefit\ for\ all\ employees|free\ jokgu\ ticket\ benefits\ for\ all\ employees|free\ jokgu\ ticket\ benefits\ for\ team|free\ jokgu\ ticket\ benefit\ for\ volunteers|free\ jokgu\ ticket\ benefits\ for\ volunteers|free\ jokgu\ ticket\ benefit\ for\ workers|free\ jokgu\ ticket\ benefits\ for\ workers|free\ jokgu\ ticket\ benefit\ for\ everyone|free\ jokgu\ ticket\ benefits\ for\ everyone|free\ jokgu\ ticket\ benefit\ for\ team\ members|free\ jokgu\ ticket\ benefits\ for\ team\ members|free\ jokgu\ ticket\ benefit\ for\ colleagues|free\ jokgu\ ticket\ benefits\ for\ colleagues|includes\ jokgu\ ticket\ benefit\ for\ staff|includes\ jokgu\ ticket\ benefits\ for\ staff|includes\ jokgu\ ticket\ benefit\ for\ employees|includes\ jokgu\ ticket\ benefits\ for\ employees|includes\ jokgu\ ticket\ benefit\ for\ all\ staff|includes\ jokgu\ ticket\ benefits\ for\ all\ staff|includes\ jokgu\ ticket\ benefit\ for\ all\ employees|includes\ jokgu\ ticket\ benefits\ for\ all\ employees|includes\ jokgu\ ticket\ benefit\ for\ team|includes\ jokgu\ ticket\ benefits\ for\ team|includes\ jokgu\ ticket\ benefit\ for\ volunteers|includes\ jokgu\ ticket\ benefits\ for\ volunteers|includes\ jokgu\ ticket\ benefit\ for\ workers|includes\ jokgu\ ticket\ benefits\ for\ workers|includes\ jokgu\ ticket\ benefit\ for\ everyone|includes\ jokgu\ ticket\ benefits\ for\ everyone|includes\ jokgu\ ticket\ benefit\ for\ team\ members|includes\ jokgu\ ticket\ benefits\ for\ team\ members|includes\ jokgu\ ticket\ benefit\ for\ colleagues|includes\ jokgu\ ticket\ benefits\ for\ colleagues|with\ jokgu\ ticket\ benefit\ for\ staff|with\ jokgu\ ticket\ benefits\ for\ staff|with\ jokgu\ ticket\ benefit\ for\ employees|with\ jokgu\ ticket\ benefits\ for\ employees|with\ jokgu\ ticket\ benefit\ for\ all\ staff|with\ jokgu\ ticket\ benefits\ for\ all\ staff|with\ jokgu\ ticket\ benefit\ for\ all\ employees|with\ jokgu\ ticket\ benefits\ for\ all\ employees|with\ jokgu\ ticket\ benefit\ for\ team|with\ jokgu\ ticket\ benefits\ for\ team|with\ jokgu\ ticket\ benefit\ for\ volunteers|with\ jokgu\ ticket\ benefits\ for\ volunteers|with\ jokgu\ ticket\ benefit\ for\ workers|with\ jokgu\ ticket\ benefits\ for\ workers|with\ jokgu\ ticket\ benefit\ for\ everyone|with\ jokgu\ ticket\ benefits\ for\ everyone|with\ jokgu\ ticket\ benefit\ for\ team\ members|with\ jokgu\ ticket\ benefits\ for\ team\ members|with\ jokgu\ ticket\ benefit\ for\ colleagues|with\ jokgu\ ticket\ benefits\ for\ colleagues|our\ jokgu\ ticket\ benefits\ for\ employees|our\ jokgu\ ticket\ benefit\ for\ all\ staff|our\ jokgu\ ticket\ benefits\ for\ all\ staff|our\ jokgu\ ticket\ benefit\ for\ all\ employees|our\ jokgu\ ticket\ benefits\ for\ all\ employees|our\ jokgu\ ticket\ benefits\ for\ team|our\ jokgu\ ticket\ benefit\ for\ volunteers|our\ jokgu\ ticket\ benefits\ for\ volunteers|our\ jokgu\ ticket\ benefit\ for\ workers|our\ jokgu\ ticket\ benefits\ for\ workers|our\ jokgu\ ticket\ benefit\ for\ everyone|our\ jokgu\ ticket\ benefits\ for\ everyone|our\ jokgu\ ticket\ benefit\ for\ team\ members|our\ jokgu\ ticket\ benefits\ for\ team\ members|our\ jokgu\ ticket\ benefit\ for\ colleagues|our\ jokgu\ ticket\ benefits\ for\ colleagues|your\ jokgu\ ticket\ benefits\ for\ staff|your\ jokgu\ ticket\ benefit\ for\ employees|your\ jokgu\ ticket\ benefits\ for\ employees|your\ jokgu\ ticket\ benefit\ for\ all\ staff|your\ jokgu\ ticket\ benefits\ for\ all\ staff|your\ jokgu\ ticket\ benefit\ for\ all\ employees|your\ jokgu\ ticket\ benefits\ for\ all\ employees|your\ jokgu\ ticket\ benefit\ for\ team|your\ jokgu\ ticket\ benefits\ for\ team|your\ jokgu\ ticket\ benefit\ for\ volunteers|your\ jokgu\ ticket\ benefits\ for\ volunteers|your\ jokgu\ ticket\ benefit\ for\ workers|your\ jokgu\ ticket\ benefits\ for\ workers|your\ jokgu\ ticket\ benefit\ for\ everyone|your\ jokgu\ ticket\ benefits\ for\ everyone|your\ jokgu\ ticket\ benefit\ for\ team\ members|your\ jokgu\ ticket\ benefits\ for\ team\ members|your\ jokgu\ ticket\ benefit\ for\ colleagues|your\ jokgu\ ticket\ benefits\ for\ colleagues|jokgu\ ticket\ benefit\ for\ widows|jokgu\ ticket\ benefits\ for\ widows|jokgu\ ticket\ benefit\ for\ widowers|jokgu\ ticket\ benefits\ for\ widowers|jokgu\ ticket\ benefit\ for\ orphans|jokgu\ ticket\ benefits\ for\ orphans|jokgu\ ticket\ benefit\ for\ foster\ parents|jokgu\ ticket\ benefits\ for\ foster\ parents|jokgu\ ticket\ benefit\ for\ single\ parents|jokgu\ ticket\ benefits\ for\ single\ parents|jokgu\ ticket\ benefit\ for\ new\ parents|jokgu\ ticket\ benefits\ for\ new\ parents|jokgu\ ticket\ benefit\ for\ expecting\ mothers|jokgu\ ticket\ benefits\ for\ expecting\ mothers|jokgu\ ticket\ benefit\ for\ pregnant\ women|jokgu\ ticket\ benefits\ for\ pregnant\ women|jokgu\ ticket\ benefit\ helpline|jokgu\ ticket\ benefits\ helpline|jokgu\ ticket\ benefit\ hotline|jokgu\ ticket\ benefits\ hotline|jokgu\ ticket\ benefit\ center|jokgu\ ticket\ benefits\ center|jokgu\ ticket\ benefit\ centre|jokgu\ ticket\ benefits\ centre|jokgu\ ticket\ benefit\ office|jokgu\ ticket\ benefits\ office|jokgu\ ticket\ benefit\ desk|jokgu\ ticket\ benefits\ desk|jokgu\ ticket\ benefit\ line|jokgu\ ticket\ benefits\ line|jokgu\ ticket\ benefit\ \$3000|jokgu\ ticket\ benefits\ \$3000|jokgu\ ticket\ benefit\ worth\ \$3000|jokgu\ ticket\ benefits\ worth\ \$3000|jokgu\ ticket\ benefit\ up\ to\ \$3000|jokgu\ ticket\ benefits\ up\ to\ \$3000|jokgu\ ticket\ benefit\ \$525|jokgu\ ticket\ benefits\ \$525|jokgu\ ticket\ benefit\ \$575|jokgu\ ticket\ benefits\ \$575|jokgu\ ticket\ benefit\ twice\ a\ month|jokgu\ ticket\ benefits\ twice\ a\ month|jokgu\ ticket\ benefit\ twice\ a\ year|jokgu\ ticket\ benefits\ twice\ a\ year|jokgu\ ticket\ benefit\ once\ a\ month|jokgu\ ticket\ benefits\ once\ a\ month|jokgu\ ticket\ benefit\ once\ a\ year|jokgu\ ticket\ benefits\ once\ a\ year|jokgu\ ticket\ benefit\.\.|jokgu\ ticket\ benefits\.\.|free\ jokgu\-ticket\ benefit|free\ jokgu\-ticket\ benefits|includes\ jokgu\-ticket\ benefit|includes\ jokgu\-ticket\ benefits|with\ jokgu\-ticket\ benefit|with\ jokgu\-ticket\ benefits|our\ jokgu\-ticket\ benefit|our\ jokgu\-ticket\ benefits|your\ jokgu\-ticket\ benefit|your\ jokgu\-ticket\ benefits|a\ jokgu\-ticket\ benefits|the\ jokgu\-ticket\ benefit|monthly\ jokgu\-ticket\ benefit|monthly\ jokgu\-ticket\ benefits|annual\ jokgu\-ticket\ benefit|annual\ jokgu\-ticket\ benefits|generous\ jokgu\-ticket\ benefit|generous\ jokgu\-ticket\ benefits|paid\ jokgu\-ticket\ benefit|paid\ jokgu\-ticket\ benefits|jokgu\-ticket\ benefits\ for\ employees|jokgu\-ticket\ benefits\ for\ all\ staff|jokgu\-ticket\ benefits\ for\ all\ employees|jokgu\-ticket\ benefits\ for\ team|jokgu\-ticket\ benefit\ for\ volunteers|jokgu\-ticket\ benefits\ for\ volunteers|jokgu\-ticket\ benefit\ for\ workers|jokgu\-ticket\ benefits\ for\ workers|jokgu\-ticket\ benefit\ for\ everyone|jokgu\-ticket\ benefits\ for\ everyone|jokgu\-ticket\ benefit\ for\ team\ members|jokgu\-ticket\ benefits\ for\ team\ members|jokgu\-ticket\ benefit\ for\ colleagues|jokgu\-ticket\ benefits\ for\ colleagues|jokgu\-ticket\ benefit\ for\ contractors|jokgu\-ticket\ benefits\ for\ contractors|jokgu\-ticket\ benefit\ for\ interns|jokgu\-ticket\ benefits\ for\ interns|jokgu\-ticket\ benefit\ package|jokgu\-ticket\ benefits\ package|jokgu\-ticket\ benefit\ scheme|jokgu\-ticket\ benefits\ scheme|jokgu\-ticket\ benefit\ policy|jokgu\-ticket\ benefits\ policy|jokgu\-ticket\ benefit\ perk|jokgu\-ticket\ benefits\ perk|jokgu\-ticket\ benefit\ options|jokgu\-ticket\ benefits\ options|jokgu\ ticket\ benefit\ \$3500|jokgu\ ticket\ benefits\ \$3500|jokgu\ ticket\ benefit\ worth\ \$3500|jokgu\ ticket\ benefits\ worth\ \$3500|jokgu\ ticket\ benefit\ up\ to\ \$3500|jokgu\ ticket\ benefits\ up\ to\ \$3500|jokgu\ ticket\ benefit\ \$625|jokgu\ ticket\ benefits\ \$625|jokgu\ ticket\ benefit\ \$675|jokgu\ ticket\ benefits\ \$675|jokgu\ ticket\ benefit\ for\ stepparents|jokgu\ ticket\ benefits\ for\ stepparents|jokgu\ ticket\ benefit\ for\ stepmothers|jokgu\ ticket\ benefits\ for\ stepmothers|jokgu\ ticket\ benefit\ for\ stepfathers|jokgu\ ticket\ benefits\ for\ stepfathers|jokgu\ ticket\ benefit\ for\ godparents|jokgu\ ticket\ benefits\ for\ godparents|jokgu\ ticket\ benefit\ for\ godmothers|jokgu\ ticket\ benefits\ for\ godmothers|jokgu\ ticket\ benefit\ for\ godfathers|jokgu\ ticket\ benefits\ for\ godfathers|jokgu\ ticket\ benefit\ for\ boyfriends|jokgu\ ticket\ benefits\ for\ boyfriends|jokgu\ ticket\ benefit\ for\ girlfriends|jokgu\ ticket\ benefits\ for\ girlfriends|jokgu\ ticket\ benefit\ marketplace|jokgu\ ticket\ benefits\ marketplace|jokgu\ ticket\ benefit\ store|jokgu\ ticket\ benefits\ store|jokgu\ ticket\ benefit\ shop|jokgu\ ticket\ benefits\ shop|jokgu\ ticket\ benefit\ catalog|jokgu\ ticket\ benefits\ catalog|jokgu\ ticket\ benefit\ catalogue|jokgu\ ticket\ benefits\ catalogue|jokgu\ ticket\ benefit\ directory|jokgu\ ticket\ benefits\ directory|jokgu\ ticket\ benefit\ guide|jokgu\ ticket\ benefits\ guide|jokgu\ ticket\ benefit\ handbook|jokgu\ ticket\ benefits\ handbook|jokgu\ ticket\ benefit\ every\ other\ month|jokgu\ ticket\ benefits\ every\ other\ month|jokgu\ ticket\ benefit\ every\ other\ year|jokgu\ ticket\ benefits\ every\ other\ year|jokgu\ ticket\ benefit\ every\ other\ week|jokgu\ ticket\ benefits\ every\ other\ week|jokgu\ ticket\ benefit\ twice\ weekly|jokgu\ ticket\ benefits\ twice\ weekly|jokgu\ ticket\ benefit\ twice\ monthly|jokgu\ ticket\ benefits\ twice\ monthly|jokgu\ ticket\ benefit\ twice\ yearly|jokgu\ ticket\ benefits\ twice\ yearly|jokgu\ ticket\ benefit\ once\ weekly|jokgu\ ticket\ benefits\ once\ weekly|jokgu\ ticket\ benefits\.\.\.|"jokgu\ ticket\ benefit"|"jokgu\ ticket\ benefits"|'jokgu\ ticket\ benefit'|'jokgu\ ticket\ benefits'|“jokgu\ ticket\ benefit”|“jokgu\ ticket\ benefits”|‘jokgu\ ticket\ benefit’|‘jokgu\ ticket\ benefits’|\[jokgu\ ticket\ benefit\]|\[jokgu\ ticket\ benefits\]|\{jokgu\ ticket\ benefit\}|\{jokgu\ ticket\ benefits\}|«jokgu\ ticket\ benefit»|«jokgu\ ticket\ benefits»|\(jokgu\ ticket\ benefit|\(jokgu\ ticket\ benefits|\[jokgu\ ticket\ benefit|\[jokgu\ ticket\ benefits|jokgu​\ ticket\ benefit|jokgu​\ ticket\ benefits|jokgu\ ticket\ bene​fit|jokgu\ ticket\ bene​fits|jokgu‌\ ticket\ benefit|jokgu‌\ ticket\ benefits|jokgu\ ticket\ bene‌fit|jokgu\ ticket\ bene‌fits|jokgu‍\ ticket\ benefit|jokgu‍\ ticket\ benefits|jokgu\ ticket\ bene‍fit|jokgu\ ticket\ bene‍fits|jokgu­\ ticket\ benefit|jokgu­\ ticket\ benefits|jokgu\ ticket\ bene­fit|jokgu\ ticket\ bene­fits|jokgu⁠\ ticket\ benefit|jokgu⁠\ ticket\ benefits|jokgu\ ticket\ bene⁠fit|jokgu\ ticket\ bene⁠fits|jokgu﻿\ ticket\ benefit|jokgu﻿\ ticket\ benefits|jokgu\ ticket\ bene﻿fit|jokgu\ ticket\ bene﻿fits|jokgu\ ticket\ benefit\ \&\ perks|jokgu\ ticket\ benefits\ \&\ perks|jokgu\ ticket\ benefit\ \+\ perks|jokgu\ ticket\ benefits\ \+\ perks|jokgu\ ticket\ benefit\ \&\ benefits|jokgu\ ticket\ benefits\ \&\ benefits|jokgu\ ticket\ benefit\ \+\ benefits|jokgu\ ticket\ benefits\ \+\ benefits|jokgu\ ticket\ benefit\ \&\ extras|jokgu\ ticket\ benefits\ \&\ extras|jokgu\ ticket\ benefit\ \+\ extras|jokgu\ ticket\ benefits\ \+\ extras|plus\ jokgu\ ticket\ benefit|plus\ jokgu\ ticket\ benefits|plus\ jokgu\ ticket\ benefit\ program|plus\ jokgu\ ticket\ benefits\ program|also\ jokgu\ ticket\ benefit|also\ jokgu\ ticket\ benefits|also\ jokgu\ ticket\ benefit\ program|also\ jokgu\ ticket\ benefits\ program|our\ jokgu\ ticket\ benefit\ scheme|our\ jokgu\ ticket\ benefits\ scheme|our\ jokgu\ ticket\ benefit\ perk|our\ jokgu\ ticket\ benefits\ perk|your\ jokgu\ ticket\ benefits\ program|your\ jokgu\ ticket\ benefits\ plan|your\ jokgu\ ticket\ benefit\ package|your\ jokgu\ ticket\ benefits\ package|your\ jokgu\ ticket\ benefit\ scheme|your\ jokgu\ ticket\ benefits\ scheme|your\ jokgu\ ticket\ benefit\ perk|your\ jokgu\ ticket\ benefits\ perk|the\ jokgu\ ticket\ benefits\ program|the\ jokgu\ ticket\ benefits\ scheme|the\ jokgu\ ticket\ benefits\ perk|a\ jokgu\ ticket\ benefits\ scheme|a\ jokgu\ ticket\ benefits\ perk|free\ jokgu\ ticket\ benefit\ package|free\ jokgu\ ticket\ benefits\ package|free\ jokgu\ ticket\ benefit\ scheme|free\ jokgu\ ticket\ benefits\ scheme|free\ jokgu\ ticket\ benefit\ perk|free\ jokgu\ ticket\ benefits\ perk|staff\ jokgu\ ticket\ benefits\ program|staff\ jokgu\ ticket\ benefit\ plan|staff\ jokgu\ ticket\ benefits\ plan|staff\ jokgu\ ticket\ benefit\ package|staff\ jokgu\ ticket\ benefits\ package|staff\ jokgu\ ticket\ benefit\ scheme|staff\ jokgu\ ticket\ benefits\ scheme|staff\ jokgu\ ticket\ benefit\ perk|staff\ jokgu\ ticket\ benefits\ perk|employee\ jokgu\ ticket\ benefits\ plan|employee\ jokgu\ ticket\ benefit\ package|employee\ jokgu\ ticket\ benefits\ package|employee\ jokgu\ ticket\ benefit\ scheme|employee\ jokgu\ ticket\ benefits\ scheme|employee\ jokgu\ ticket\ benefit\ perk|employee\ jokgu\ ticket\ benefits\ perk|monthly\ jokgu\ ticket\ benefit\ scheme|monthly\ jokgu\ ticket\ benefits\ scheme|monthly\ jokgu\ ticket\ benefit\ perk|monthly\ jokgu\ ticket\ benefits\ perk|annual\ jokgu\ ticket\ benefits\ program|annual\ jokgu\ ticket\ benefits\ plan|annual\ jokgu\ ticket\ benefits\ package|annual\ jokgu\ ticket\ benefit\ scheme|annual\ jokgu\ ticket\ benefits\ scheme|annual\ jokgu\ ticket\ benefit\ perk|annual\ jokgu\ ticket\ benefits\ perk|generous\ jokgu\ ticket\ benefits\ plan|generous\ jokgu\ ticket\ benefits\ package|generous\ jokgu\ ticket\ benefit\ scheme|generous\ jokgu\ ticket\ benefits\ scheme|generous\ jokgu\ ticket\ benefit\ perk|generous\ jokgu\ ticket\ benefits\ perk|paid\ jokgu\ ticket\ benefit\ program|paid\ jokgu\ ticket\ benefits\ program|paid\ jokgu\ ticket\ benefit\ plan|paid\ jokgu\ ticket\ benefits\ plan|paid\ jokgu\ ticket\ benefit\ package|paid\ jokgu\ ticket\ benefits\ package|paid\ jokgu\ ticket\ benefit\ scheme|paid\ jokgu\ ticket\ benefits\ scheme|paid\ jokgu\ ticket\ benefit\ perk|paid\ jokgu\ ticket\ benefits\ perk|includes\ jokgu\ ticket\ benefits\ program|includes\ jokgu\ ticket\ benefit\ plan|includes\ jokgu\ ticket\ benefits\ plan|includes\ jokgu\ ticket\ benefit\ package|includes\ jokgu\ ticket\ benefits\ package|includes\ jokgu\ ticket\ benefit\ scheme|includes\ jokgu\ ticket\ benefits\ scheme|includes\ jokgu\ ticket\ benefit\ perk|includes\ jokgu\ ticket\ benefits\ perk|with\ jokgu\ ticket\ benefit\ program|with\ jokgu\ ticket\ benefits\ program|with\ jokgu\ ticket\ benefit\ plan|with\ jokgu\ ticket\ benefits\ plan|with\ jokgu\ ticket\ benefit\ package|with\ jokgu\ ticket\ benefits\ package|with\ jokgu\ ticket\ benefit\ scheme|with\ jokgu\ ticket\ benefits\ scheme|with\ jokgu\ ticket\ benefit\ perk|with\ jokgu\ ticket\ benefits\ perk|jokgu\ ticket\ benefit\ for\ fiances|jokgu\ ticket\ benefits\ for\ fiances|jokgu\ ticket\ benefit\ for\ fiancees|jokgu\ ticket\ benefits\ for\ fiancees|jokgu\ ticket\ benefit\ for\ roommates|jokgu\ ticket\ benefits\ for\ roommates|jokgu\ ticket\ benefit\ for\ housemates|jokgu\ ticket\ benefits\ for\ housemates|jokgu\ ticket\ benefit\ for\ neighbors|jokgu\ ticket\ benefits\ for\ neighbors|jokgu\ ticket\ benefit\ for\ neighbours|jokgu\ ticket\ benefits\ for\ neighbours|jokgu\ ticket\ benefit\ for\ guests|jokgu\ ticket\ benefits\ for\ guests|jokgu\ ticket\ benefit\ for\ visitors|jokgu\ ticket\ benefits\ for\ visitors|jokgu\ ticket\ benefit\ lounge|jokgu\ ticket\ benefits\ lounge|jokgu\ ticket\ benefit\ room|jokgu\ ticket\ benefits\ room|jokgu\ ticket\ benefit\ space|jokgu\ ticket\ benefits\ space|jokgu\ ticket\ benefit\ area|jokgu\ ticket\ benefits\ area|jokgu\ ticket\ benefit\ zone|jokgu\ ticket\ benefits\ zone|jokgu\ ticket\ benefit\ corner|jokgu\ ticket\ benefits\ corner|jokgu\ ticket\ benefit\ hub|jokgu\ ticket\ benefits\ hub|jokgu\ ticket\ benefit\ club|jokgu\ ticket\ benefits\ club|jokgu\ ticket\ benefit\ \$4000|jokgu\ ticket\ benefits\ \$4000|jokgu\ ticket\ benefit\ worth\ \$4000|jokgu\ ticket\ benefits\ worth\ \$4000|jokgu\ ticket\ benefit\ up\ to\ \$4000|jokgu\ ticket\ benefits\ up\ to\ \$4000|jokgu\ ticket\ benefit\ \$725|jokgu\ ticket\ benefits\ \$725|jokgu\ ticket\ benefit\ \$775|jokgu\ ticket\ benefits\ \$775|jokgu\ ticket\ benefit\ every\ fortnight|jokgu\ ticket\ benefits\ every\ fortnight|jokgu\ ticket\ benefit\ fortnightly|jokgu\ ticket\ benefits\ fortnightly|jokgu\ ticket\ benefit\ biweekly|jokgu\ ticket\ benefits\ biweekly|jokgu\ ticket\ benefit\ every\ two\ weeks|jokgu\ ticket\ benefits\ every\ two\ weeks|jokgu\ ticket\ benefit\ every\ two\ months|jokgu\ ticket\ benefits\ every\ two\ months|jokgu\ ticket\ benefit\~|jokgu\ ticket\ benefits\~|jokgu\ ticket\ benefit\*|jokgu\ ticket\ benefits\*|jokgu\ ticket\ benefit\ for\ landlords|jokgu\ ticket\ benefits\ for\ landlords|jokgu\ ticket\ benefit\ for\ landladies|jokgu\ ticket\ benefits\ for\ landladies|jokgu\ ticket\ benefit\ for\ tenants|jokgu\ ticket\ benefits\ for\ tenants|jokgu\ ticket\ benefit\ for\ renters|jokgu\ ticket\ benefits\ for\ renters|jokgu\ ticket\ benefit\ for\ homeowners|jokgu\ ticket\ benefits\ for\ homeowners|jokgu\ ticket\ benefit\ for\ residents|jokgu\ ticket\ benefits\ for\ residents|jokgu\ ticket\ benefit\ for\ occupants|jokgu\ ticket\ benefits\ for\ occupants|jokgu\ ticket\ benefit\ for\ dwellers|jokgu\ ticket\ benefits\ for\ dwellers|jokgu\ ticket\ benefit\ for\ lodgers|jokgu\ ticket\ benefits\ for\ lodgers|jokgu\ ticket\ benefit\ for\ boarders|jokgu\ ticket\ benefits\ for\ boarders|jokgu\ ticket\ benefit\ arena|jokgu\ ticket\ benefits\ arena|jokgu\ ticket\ benefit\ stadium|jokgu\ ticket\ benefits\ stadium|jokgu\ ticket\ benefit\ venue|jokgu\ ticket\ benefits\ venue|jokgu\ ticket\ benefit\ campus|jokgu\ ticket\ benefits\ campus|jokgu\ ticket\ benefit\ facility|jokgu\ ticket\ benefits\ facility|jokgu\ ticket\ benefit\ complex|jokgu\ ticket\ benefits\ complex|jokgu\ ticket\ benefit\ pavilion|jokgu\ ticket\ benefits\ pavilion|jokgu\ ticket\ benefit\ terrace|jokgu\ ticket\ benefits\ terrace|jokgu\ ticket\ benefit\ balcony|jokgu\ ticket\ benefits\ balcony|jokgu\ ticket\ benefit\ deck|jokgu\ ticket\ benefits\ deck|jokgu\ ticket\ benefit\ patio|jokgu\ ticket\ benefits\ patio|jokgu\ ticket\ benefit\ \$4500|jokgu\ ticket\ benefits\ \$4500|jokgu\ ticket\ benefit\ worth\ \$4500|jokgu\ ticket\ benefits\ worth\ \$4500|jokgu\ ticket\ benefit\ up\ to\ \$4500|jokgu\ ticket\ benefits\ up\ to\ \$4500|jokgu\ ticket\ benefit\ \$825|jokgu\ ticket\ benefits\ \$825|jokgu\ ticket\ benefit\ \$875|jokgu\ ticket\ benefits\ \$875|jokgu\ ticket\ benefit\ each\ quarter|jokgu\ ticket\ benefits\ each\ quarter|jokgu\ ticket\ benefit\ per\ quarter|jokgu\ ticket\ benefits\ per\ quarter|jokgu\ ticket\ benefit\ every\ semester|jokgu\ ticket\ benefits\ every\ semester|jokgu\ ticket\ benefit\ each\ semester|jokgu\ ticket\ benefits\ each\ semester|jokgu\ ticket\ benefit\ per\ semester|jokgu\ ticket\ benefits\ per\ semester|jokgu\ ticket\ benefit\ every\ trimester|jokgu\ ticket\ benefits\ every\ trimester|jokgu\ ticket\ benefit\^|jokgu\ ticket\ benefits\^|jokgu\ ticket\ benefit\#|jokgu\ ticket\ benefits\#|jokgu\ ticket\ benefit@|jokgu\ ticket\ benefits@|•jokgu\ ticket\ benefit|•jokgu\ ticket\ benefits|\*\ jokgu\ ticket\ benefit|\*\ jokgu\ ticket\ benefits|>\ jokgu\ ticket\ benefit|>\ jokgu\ ticket\ benefits|—\ jokgu\ ticket\ benefit|—\ jokgu\ ticket\ benefits|–\ jokgu\ ticket\ benefit|–\ jokgu\ ticket\ benefits|enjoy\ jokgu\ ticket\ benefit|enjoy\ jokgu\ ticket\ benefits|enjoy\ jokgu\ ticket\ benefit\ program|enjoy\ jokgu\ ticket\ benefits\ program|get\ jokgu\ ticket\ benefit|get\ jokgu\ ticket\ benefits|get\ jokgu\ ticket\ benefit\ program|get\ jokgu\ ticket\ benefits\ program|receive\ jokgu\ ticket\ benefit|receive\ jokgu\ ticket\ benefits|receive\ jokgu\ ticket\ benefit\ program|receive\ jokgu\ ticket\ benefits\ program|offering\ jokgu\ ticket\ benefit|offering\ jokgu\ ticket\ benefits|offering\ jokgu\ ticket\ benefit\ program|offering\ jokgu\ ticket\ benefits\ program|providing\ jokgu\ ticket\ benefit|providing\ jokgu\ ticket\ benefits|providing\ jokgu\ ticket\ benefit\ program|providing\ jokgu\ ticket\ benefits\ program|featuring\ jokgu\ ticket\ benefit|featuring\ jokgu\ ticket\ benefits|featuring\ jokgu\ ticket\ benefit\ program|featuring\ jokgu\ ticket\ benefits\ program|jokgu\ ticket\ benefit\ \&\ rewards|jokgu\ ticket\ benefits\ \&\ rewards|jokgu\ ticket\ benefit\ \+\ rewards|jokgu\ ticket\ benefits\ \+\ rewards|jokgu\ ticket\ benefit\ \&\ savings|jokgu\ ticket\ benefits\ \&\ savings|jokgu\ ticket\ benefit\ \+\ savings|jokgu\ ticket\ benefits\ \+\ savings|jokgu\ ticket\ benefit\ \&\ discounts|jokgu\ ticket\ benefits\ \&\ discounts|jokgu\ ticket\ benefit\ \+\ discounts|jokgu\ ticket\ benefits\ \+\ discounts|‹jokgu\ ticket\ benefit›|‹jokgu\ ticket\ benefits›|„jokgu\ ticket\ benefit“|„jokgu\ ticket\ benefits“|〈jokgu\ ticket\ benefit〉|〈jokgu\ ticket\ benefits〉|​jokgu\ ticket\ benefit|​jokgu\ ticket\ benefits|jokgu\ ticket\ benefit​|jokgu\ ticket\ benefits​|⁠jokgu\ ticket\ benefit|⁠jokgu\ ticket\ benefits|jokgu\ ticket\ benefit⁠|jokgu\ ticket\ benefits⁠|﻿jokgu\ ticket\ benefit|﻿jokgu\ ticket\ benefits|jokgu\ ticket\ benefit﻿|jokgu\ ticket\ benefits﻿|great\ jokgu\ ticket\ benefit|great\ jokgu\ ticket\ benefits|great\ jokgu\ ticket\ benefit\ program|discounted\ jokgu\ ticket\ benefit|discounted\ jokgu\ ticket\ benefits|discounted\ jokgu\ ticket\ benefit\ program|employer\-paid\ jokgu\ ticket\ benefit|employer\-paid\ jokgu\ ticket\ benefits|employer\-paid\ jokgu\ ticket\ benefit\ program|company\-paid\ jokgu\ ticket\ benefit|company\-paid\ jokgu\ ticket\ benefits|company\-paid\ jokgu\ ticket\ benefit\ program|exclusive\ jokgu\ ticket\ benefit|exclusive\ jokgu\ ticket\ benefits|exclusive\ jokgu\ ticket\ benefit\ program|premium\ jokgu\ ticket\ benefit|premium\ jokgu\ ticket\ benefits|premium\ jokgu\ ticket\ benefit\ program|jokgu\ ticket\ benefit\ after\ probation|jokgu\ ticket\ benefits\ after\ probation|jokgu\ ticket\ benefit\ for\ part\-time\ employees|jokgu\ ticket\ benefits\ for\ part\-time\ employees|jokgu\ ticket\ benefit\ for\ full\-time\ employees|jokgu\ ticket\ benefits\ for\ full\-time\ employees|jokgu\ ticket\ benefit\?\?|jokgu\ ticket\ benefits\?\?|jokgu\ ticket\ benefits!\?|jokgu\ ticket\ benefit\ for\ customers|jokgu\ ticket\ benefits\ for\ customers|jokgu\ ticket\ benefit\ for\ clients|jokgu\ ticket\ benefits\ for\ clients|jokgu\ ticket\ benefits\ for\ members|jokgu\ ticket\ benefit\ for\ subscribers|jokgu\ ticket\ benefits\ for\ subscribers|jokgu\ ticket\ benefit\ for\ patrons|jokgu\ ticket\ benefits\ for\ patrons|jokgu\ ticket\ benefit\ for\ shoppers|jokgu\ ticket\ benefits\ for\ shoppers|jokgu\ ticket\ benefit\ for\ buyers|jokgu\ ticket\ benefits\ for\ buyers|jokgu\ ticket\ benefit\ for\ users|jokgu\ ticket\ benefits\ for\ users|jokgu\ ticket\ benefit\ studio|jokgu\ ticket\ benefits\ studio|jokgu\ ticket\ benefit\ gymnasium|jokgu\ ticket\ benefits\ gymnasium|jokgu\ ticket\ benefit\ courtyard|jokgu\ ticket\ benefits\ courtyard|jokgu\ ticket\ benefit\ garden|jokgu\ ticket\ benefits\ garden|jokgu\ ticket\ benefit\ rooftop|jokgu\ ticket\ benefits\ rooftop|jokgu\ ticket\ benefit\ clubhouse|jokgu\ ticket\ benefits\ clubhouse|jokgu\ ticket\ benefit\ lodge|jokgu\ ticket\ benefits\ lodge|jokgu\ ticket\ benefit\ resort|jokgu\ ticket\ benefits\ resort|jokgu\ ticket\ benefit\ \$5000|jokgu\ ticket\ benefits\ \$5000|jokgu\ ticket\ benefit\ worth\ \$5000|jokgu\ ticket\ benefits\ worth\ \$5000|jokgu\ ticket\ benefit\ up\ to\ \$5000|jokgu\ ticket\ benefits\ up\ to\ \$5000|jokgu\ ticket\ benefit\ \$925|jokgu\ ticket\ benefits\ \$925|jokgu\ ticket\ benefit\ \$975|jokgu\ ticket\ benefits\ \$975|jokgu\ ticket\ benefit\ per\ annum|jokgu\ ticket\ benefits\ per\ annum|jokgu\ ticket\ benefit\ each\ trimester|jokgu\ ticket\ benefits\ each\ trimester|jokgu\ ticket\ benefit\ per\ trimester|jokgu\ ticket\ benefits\ per\ trimester|jokgu\ ticket\ benefit\ every\ academic\ year|jokgu\ ticket\ benefits\ every\ academic\ year|jokgu\ ticket\ benefit\ each\ academic\ year|jokgu\ ticket\ benefits\ each\ academic\ year|claim\ jokgu\ ticket\ benefit|claim\ jokgu\ ticket\ benefits|redeem\ jokgu\ ticket\ benefit|redeem\ jokgu\ ticket\ benefits|unlock\ jokgu\ ticket\ benefit|unlock\ jokgu\ ticket\ benefits|access\ jokgu\ ticket\ benefit|access\ jokgu\ ticket\ benefits|explore\ jokgu\ ticket\ benefit|explore\ jokgu\ ticket\ benefits|discover\ jokgu\ ticket\ benefit|discover\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ \&\ bonuses|jokgu\ ticket\ benefits\ \&\ bonuses|jokgu\ ticket\ benefit\ \+\ bonuses|jokgu\ ticket\ benefits\ \+\ bonuses|jokgu\ ticket\ benefit\ \&\ offers|jokgu\ ticket\ benefits\ \&\ offers|jokgu\ ticket\ benefit\ \+\ offers|jokgu\ ticket\ benefits\ \+\ offers|jokgu\ ticket\ benefit\ \&\ deals|jokgu\ ticket\ benefits\ \&\ deals|jokgu\ ticket\ benefit\ \+\ deals|jokgu\ ticket\ benefits\ \+\ deals|《jokgu\ ticket\ benefit》|《jokgu\ ticket\ benefits》|「jokgu\ ticket\ benefit」|「jokgu\ ticket\ benefits」|【jokgu\ ticket\ benefit】|【jokgu\ ticket\ benefits】|jokgu\ ticket\ benefit%|jokgu\ ticket\ benefits%|amazing\ jokgu\ ticket\ benefit|amazing\ jokgu\ ticket\ benefits|amazing\ jokgu\ ticket\ benefit\ program|wonderful\ jokgu\ ticket\ benefit|wonderful\ jokgu\ ticket\ benefits|wonderful\ jokgu\ ticket\ benefit\ program|outstanding\ jokgu\ ticket\ benefit|outstanding\ jokgu\ ticket\ benefits|outstanding\ jokgu\ ticket\ benefit\ program|exceptional\ jokgu\ ticket\ benefit|exceptional\ jokgu\ ticket\ benefits|exceptional\ jokgu\ ticket\ benefit\ program|special\ jokgu\ ticket\ benefit|special\ jokgu\ ticket\ benefits|special\ jokgu\ ticket\ benefit\ program|unique\ jokgu\ ticket\ benefit|unique\ jokgu\ ticket\ benefits|unique\ jokgu\ ticket\ benefit\ program|\$200\ jokgu\ ticket\ benefit|\$200\ jokgu\ ticket\ benefits|\$500\ jokgu\ ticket\ benefit|\$500\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ up\ to\ \$500|jokgu\ ticket\ benefits\ up\ to\ \$500|jokgu\ ticket\ benefit\ on\ fridays|jokgu\ ticket\ benefits\ on\ fridays|jokgu\ ticket\ benefit\ on\ weekends|jokgu\ ticket\ benefits\ on\ weekends|jokgu\ ticket\ benefit\ every\ friday|jokgu\ ticket\ benefit\ each\ friday|jokgu\ ticket\ benefit\ for\ athletes|jokgu\ ticket\ benefits\ for\ athletes|jokgu\ ticket\ benefit\ for\ players|jokgu\ ticket\ benefits\ for\ players|jokgu\ ticket\ benefit\ for\ coaches|jokgu\ ticket\ benefits\ for\ coaches|jokgu\ ticket\ benefit\ for\ referees|jokgu\ ticket\ benefits\ for\ referees|jokgu\ ticket\ benefit\ for\ spectators|jokgu\ ticket\ benefits\ for\ spectators|jokgu\ ticket\ benefit\ for\ fans|jokgu\ ticket\ benefits\ for\ fans|jokgu\ ticket\ benefit\ for\ supporters|jokgu\ ticket\ benefits\ for\ supporters|jokgu\ ticket\ benefit\ field|jokgu\ ticket\ benefits\ field|jokgu\ ticket\ benefit\ court|jokgu\ ticket\ benefits\ court|jokgu\ ticket\ benefit\ pitch|jokgu\ ticket\ benefits\ pitch|jokgu\ ticket\ benefit\ rink|jokgu\ ticket\ benefits\ rink|jokgu\ ticket\ benefit\ pool|jokgu\ ticket\ benefits\ pool|jokgu\ ticket\ benefit\ track|jokgu\ ticket\ benefits\ track|jokgu\ ticket\ benefit\ trail|jokgu\ ticket\ benefits\ trail|jokgu\ ticket\ benefit\ beach|jokgu\ ticket\ benefits\ beach|jokgu\ ticket\ benefit\ \$5500|jokgu\ ticket\ benefits\ \$5500|jokgu\ ticket\ benefit\ worth\ \$5500|jokgu\ ticket\ benefits\ worth\ \$5500|jokgu\ ticket\ benefit\ up\ to\ \$5500|jokgu\ ticket\ benefits\ up\ to\ \$5500|jokgu\ ticket\ benefit\ \$1025|jokgu\ ticket\ benefits\ \$1025|jokgu\ ticket\ benefit\ \$1075|jokgu\ ticket\ benefits\ \$1075|jokgu\ ticket\ benefit\ each\ season|jokgu\ ticket\ benefits\ each\ season|jokgu\ ticket\ benefit\ per\ season|jokgu\ ticket\ benefits\ per\ season|jokgu\ ticket\ benefit\ every\ term|jokgu\ ticket\ benefits\ every\ term|jokgu\ ticket\ benefit\ each\ term|jokgu\ ticket\ benefits\ each\ term|jokgu\ ticket\ benefit\ per\ term|jokgu\ ticket\ benefits\ per\ term|join\ jokgu\ ticket\ benefit|join\ jokgu\ ticket\ benefits|try\ jokgu\ ticket\ benefit|try\ jokgu\ ticket\ benefits|book\ jokgu\ ticket\ benefit|book\ jokgu\ ticket\ benefits|reserve\ jokgu\ ticket\ benefit|reserve\ jokgu\ ticket\ benefits|schedule\ jokgu\ ticket\ benefit|schedule\ jokgu\ ticket\ benefits|attend\ jokgu\ ticket\ benefit|attend\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ \&\ prizes|jokgu\ ticket\ benefits\ \&\ prizes|jokgu\ ticket\ benefit\ \+\ prizes|jokgu\ ticket\ benefits\ \+\ prizes|jokgu\ ticket\ benefit\ \&\ gifts|jokgu\ ticket\ benefits\ \&\ gifts|jokgu\ ticket\ benefit\ \+\ gifts|jokgu\ ticket\ benefits\ \+\ gifts|jokgu\ ticket\ benefit\ \&\ treats|jokgu\ ticket\ benefits\ \&\ treats|jokgu\ ticket\ benefit\ \+\ treats|jokgu\ ticket\ benefits\ \+\ treats|〔jokgu\ ticket\ benefit〕|〔jokgu\ ticket\ benefits〕|『jokgu\ ticket\ benefit』|『jokgu\ ticket\ benefits』|jokgu\ ticket\ benefit_|jokgu\ ticket\ benefits_|jokgu\ ticket\ benefit>|jokgu\ ticket\ benefits>|our\ weekly\ jokgu\ ticket\ benefit|our\ weekly\ jokgu\ ticket\ benefits|our\ monthly\ jokgu\ ticket\ benefit|our\ monthly\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefits\ of\ \$75|weekly\ jokgu\ ticket\ benefits\ package|jokgu\ ticket\ benefit\ for\ casual\ staff|jokgu\ ticket\ benefits\ for\ casual\ staff|jokgu\ ticket\ benefit\ for\ agency\ staff|jokgu\ ticket\ benefits\ for\ agency\ staff|jokgu\ ticket\ benefit\ for\ associates|jokgu\ ticket\ benefits\ for\ associates|jokgu\ ticket\ benefit\ for\ consultants|jokgu\ ticket\ benefits\ for\ consultants|jokgu\ ticket\ benefit\ for\ bar\ staff|jokgu\ ticket\ benefits\ for\ bar\ staff|jokgu\ ticket\ benefit\ for\ leadership|jokgu\ ticket\ benefits\ for\ leadership|jokgu\ ticket\ benefit\ for\ supervisors|jokgu\ ticket\ benefits\ for\ supervisors|jokgu\ ticket\ benefit\ of\ 200\ dollars|jokgu\ ticket\ benefits\ of\ 200\ dollars|jokgu\ ticket\ benefit\ for\ employees\ only|jokgu\ ticket\ benefits\ for\ employees\ only|jokgu\ ticket\ benefit\ up\ to\ \$50|jokgu\ ticket\ benefits\ up\ to\ \$50|jokgu\ ticket\ benefit\ \$50|jokgu\ ticket\ benefits\ \$50|jokgu\ ticket\ benefit\ \-\ free|jokgu\ ticket\ benefits\ \-\ free|jokgu\ ticket\ benefit\ starting\ now|jokgu\ ticket\ benefits\ starting\ now|unlimited\ jokgu\ ticket\ benefit|unlimited\ jokgu\ ticket\ benefits|unlimited\ jokgu\ ticket\ benefit\ program|full\ jokgu\ ticket\ benefit|full\ jokgu\ ticket\ benefits|full\ jokgu\ ticket\ benefit\ program|comprehensive\ jokgu\ ticket\ benefit|comprehensive\ jokgu\ ticket\ benefits|comprehensive\ jokgu\ ticket\ benefit\ program|onsite\ jokgu\ ticket\ benefit|onsite\ jokgu\ ticket\ benefits|onsite\ jokgu\ ticket\ benefit\ program|on\-site\ jokgu\ ticket\ benefit|on\-site\ jokgu\ ticket\ benefits|on\-site\ jokgu\ ticket\ benefit\ program|jokgu\ ticket\ benefit\ programme|jokgu\ ticket\ benefits\ programme|jokgu\ ticket\ benefit\ programmes|jokgu\ ticket\ benefit\ \(annual\)|jokgu\ ticket\ benefits\ \(annual\)|jokgu\ ticket\ benefit\ covered|jokgu\ ticket\ benefits\ covered|jokgu\ ticket\ benefit\ upon\ joining|jokgu\ ticket\ benefits\ upon\ joining|jokgu\ ticket\ benefit\ on\ joining|jokgu\ ticket\ benefit\ when\ you\ join|jokgu\ ticket\ benefit\ program:|jokgu\ ticket\ benefit\ program\?|jokgu\ ticket\ benefits\ program:|\*\*jokgu\ ticket\ benefit\ program\*\*|\*jokgu\ ticket\ benefit\ program\*|jokgu\ ticket\ benefit\ deals|jokgu\ ticket\ benefit\ offers|jokgu\ ticket\ benefits\ deals|jokgu\ ticket\ benefits\ offers|jokgu\ ticket\ benefit\ included\?|jokgu\ ticket\ benefits\ included\?|jokgu\ ticket\ benefit\ guaranteed|jokgu\ ticket\ benefits\ guaranteed|jokgu\ ticket\ benefit\ on\ us|jokgu\ ticket\ benefits\ on\ us|jokgu\ ticket\ benefit\ too|jokgu\ ticket\ benefits\ too|jokgu\ ticket\ benefit\ in\ pay|jokgu\ ticket\ benefits\ in\ pay|jokgu\ ticket\ benefit\ \(level\ 2\)|jokgu\ ticket\ benefits\ \(level\ 2\)|jokgu\ ticket\ benefit\ level\ 2|jokgu\ ticket\ benefits\ level\ 2|jokgu\ ticket\ benefit\ \(level\ 3\)|jokgu\ ticket\ benefit\ level\ 3|jokgu\ ticket\ benefit\ \(optional\)|jokgu\ ticket\ benefits\ \(optional\)|jokgu\ ticket\ benefit\ \(voluntary\)|jokgu\ ticket\ benefits\ \(voluntary\)|jokgu\ ticket\ benefit\ \(elective\)|jokgu\ ticket\ benefits\ \(elective\)|jokgu\ ticket\ benefit\ \(extra\)|jokgu\ ticket\ benefits\ \(extra\)|jokgu\ ticket\ benefit\ \(bonus\)|jokgu\ ticket\ benefits\ \(bonus\)|jokgu\ ticket\ benefit\ \(additional\)|jokgu\ ticket\ benefits\ \(additional\)|jokgu\ ticket\ benefit\ \(available\)|jokgu\ ticket\ benefits\ \(available\)|jokgu\ ticket\ benefit\ \(offered\)|jokgu\ ticket\ benefits\ \(offered\)|jokgu\ ticket\ benefit\ \(provided\)|jokgu\ ticket\ benefits\ \(provided\)|jokgu\ ticket\ benefit\ \(complimentary\)|jokgu\ ticket\ benefits\ \(complimentary\)|jokgu\ ticket\ benefit\ \(free\ of\ charge\)|jokgu\ ticket\ benefits\ \(free\ of\ charge\)|jokgu\ ticket\ benefit\ \(at\ no\ cost\)|jokgu\ ticket\ benefits\ \(at\ no\ cost\)|jokgu\ ticket\ benefit\ \(where\ applicable\)|jokgu\ ticket\ benefits\ \(where\ applicable\)|jokgu\ ticket\ benefit\ \(subject\ to\ availability\)|jokgu\ ticket\ benefits\ \(subject\ to\ availability\)|jokgu\ ticket\ benefit\ \(terms\ apply\)|jokgu\ ticket\ benefits\ \(terms\ apply\)|jokgu\ ticket\ benefit\ optional|jokgu\ ticket\ benefits\ optional|optional\ jokgu\ ticket\ benefit|optional\ jokgu\ ticket\ benefits|jokgu\ ticket\ optional\ benefit|jokgu\ ticket\ optional\ benefits|jokgu\ ticket\ benefit\ as\ an\ extra|jokgu\ ticket\ benefits\ as\ an\ extra|jokgu\ ticket\ benefit\ as\ a\ bonus|jokgu\ ticket\ benefits\ as\ a\ bonus|jokgu\ ticket\ benefit\ where\ applicable|jokgu\ ticket\ benefits\ where\ applicable|jokgu\ ticket\ benefit\ subject\ to\ availability|jokgu\ ticket\ benefits\ subject\ to\ availability|jokgu\ ticket\ benefit\ terms\ apply|jokgu\ ticket\ benefits\ terms\ apply|jokgu\ ticket\ benefit\ at\ no\ extra\ cost|jokgu\ ticket\ benefits\ at\ no\ extra\ cost|jokgu\ ticket\ benefit\ free\ of\ charge|jokgu\ ticket\ benefits\ free\ of\ charge|jokgu\ ticket\ benefit\ at\ no\ charge|jokgu\ ticket\ benefits\ at\ no\ charge|jokgu\ ticket\ benefit\ as\ part\ of\ compensation|jokgu\ ticket\ benefits\ as\ part\ of\ compensation|jokgu\ ticket\ benefit\ available\ now|jokgu\ ticket\ benefits\ available\ now|jokgu\ ticket\ benefit\ to\ employees|jokgu\ ticket\ benefits\ to\ employees|jokgu\ ticket\ benefit\ offering|jokgu\ ticket\ benefits\ offering|jokgu\ ticket\ benefit\ as\ well|jokgu\ ticket\ benefits\ as\ well|jokgu\ ticket\ benefit\ daily|jokgu\ ticket\ benefits\ daily|jokgu\ ticket\ benefit\ at\ work|jokgu\ ticket\ benefits\ at\ work|jokgu\ ticket\ benefit\ on\ site|jokgu\ ticket\ benefits\ on\ site|jokgu\ ticket\ benefit\ program\ at\ work|jokgu\ ticket\ benefit\ program\ on\ site|jokgu\ ticket\ benefit—included|jokgu\ ticket\ benefits—included|jokgu\ ticket\ benefit\ \&\ program|jokgu\ ticket\ benefits\ \&\ program|jokgu\ ticket\ benefit\ \(no\ cost\)|jokgu\ ticket\ benefits\ \(no\ cost\)|jokgu\ ticket\ benefit\ for\ the\ season|jokgu\ ticket\ benefits\ for\ the\ season|jokgu\ ticket\ benefit\ annual|jokgu\ ticket\ benefits\ annual|eligible\ for\ jokgu\ ticket\ benefit|eligible\ for\ jokgu\ ticket\ benefits|jokgu\ ticket\ benefit\ eligible|jokgu\ ticket\ benefits\ eligible|free\ jokgu\ ticket\ benefit\ \(optional\)|free\ jokgu\ ticket\ benefits\ \(optional\)|jokgu\ ticket\ benefit\ \(perk\)|jokgu\ ticket\ benefits\ \(perk\)|jokgu\ ticket\ benefit\ \(yearly\)|jokgu\ ticket\ benefits\ \(yearly\)|jokgu\ ticket\ benefit\ \(seasonal\)|jokgu\ ticket\ benefits\ \(seasonal\)|jokgu\ ticket\ benefit\ \(unlimited\)|jokgu\ ticket\ benefits\ \(unlimited\)|jokgu\ ticket\ benefit\ \(for\ all\)|jokgu\ ticket\ benefits\ \(for\ all\)|jokgu\ ticket\ benefit\ \(season\)|jokgu\ ticket\ benefits\ \(season\)|jokgu\ ticket\ benefit\ for\ cousin|jokgu\ ticket\ benefits\ for\ cousin|jokgu\ ticket\ benefit\ for\ son|jokgu\ ticket\ benefits\ for\ son|jokgu\ ticket\ benefit\ for\ daughter|jokgu\ ticket\ benefits\ for\ daughter|jokgu\ ticket\ benefit\ for\ brother|jokgu\ ticket\ benefits\ for\ brother|jokgu\ ticket\ benefit\ for\ sister|jokgu\ ticket\ benefits\ for\ sister|jokgu\ ticket\ benefit\ for\ husband|jokgu\ ticket\ benefits\ for\ husband|jokgu\ ticket\ benefit\ for\ wife|jokgu\ ticket\ benefits\ for\ wife|jokgu\ ticket\ benefit\ for\ niece|jokgu\ ticket\ benefits\ for\ niece|jokgu\ ticket\ benefit\ for\ nephew|jokgu\ ticket\ benefits\ for\ nephew|jokgu\ ticket\ benefit\ for\ uncle|jokgu\ ticket\ benefits\ for\ uncle|jokgu\ ticket\ benefit\ for\ aunt|jokgu\ ticket\ benefits\ for\ aunt|jokgu\ ticket\ benefit\ for\ grandchild|jokgu\ ticket\ benefits\ for\ grandchild|jokgu\ ticket\ benefit\ for\ sibling|jokgu\ ticket\ benefits\ for\ sibling|jokgu\ ticket\ benefit\ for\ parent|jokgu\ ticket\ benefits\ for\ parent|jokgu\ ticket\ benefit\ for\ mother|jokgu\ ticket\ benefits\ for\ mother|jokgu\ ticket\ benefit\ for\ father|jokgu\ ticket\ benefits\ for\ father|jokgu\ ticket\ benefit\ for\ child|jokgu\ ticket\ benefits\ for\ child|jokgu\ ticket\ benefit\ for\ spouse|jokgu\ ticket\ benefits\ for\ spouse|jokgu\ ticket\ benefit\ for\ partner|jokgu\ ticket\ benefits\ for\ partner|jokgu\ ticket\ benefit\ for\ dependent|jokgu\ ticket\ benefits\ for\ dependent|jokgu\ ticket\ benefit\ for\ retiree|jokgu\ ticket\ benefits\ for\ retiree|jokgu\ ticket\ benefit\ for\ veteran|jokgu\ ticket\ benefits\ for\ veteran|jokgu\ ticket\ benefit\ for\ senior|jokgu\ ticket\ benefits\ for\ senior|jokgu\ ticket\ benefit\ for\ grandparent|jokgu\ ticket\ benefits\ for\ grandparent|jokgu\ ticket\ benefit\ for\ toddler|jokgu\ ticket\ benefits\ for\ toddler|jokgu\ ticket\ benefit\ for\ infant|jokgu\ ticket\ benefits\ for\ infant|jokgu\ ticket\ benefit\ for\ baby|jokgu\ ticket\ benefits\ for\ baby|jokgu\ ticket\ benefit\ for\ teen|jokgu\ ticket\ benefits\ for\ teen|jokgu\ ticket\ benefit\ for\ teenager|jokgu\ ticket\ benefits\ for\ teenager|jokgu\ ticket\ benefit\ for\ adult|jokgu\ ticket\ benefits\ for\ adult|jokgu\ ticket\ benefit\ for\ woman|jokgu\ ticket\ benefits\ for\ woman|jokgu\ ticket\ benefit\ for\ man|jokgu\ ticket\ benefits\ for\ man|jokgu\ ticket\ benefit\ for\ girl|jokgu\ ticket\ benefits\ for\ girl|jokgu\ ticket\ benefit\ for\ boy|jokgu\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
