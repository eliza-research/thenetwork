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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oina\ allowance\ benefit|oina\ allowance\ benefit\ program|oina\ allowance\ provided\ benefit|oina\ allowance\ allowance\ benefit|oina\ allowance\ stipend\ benefit|oina\ allowance\ coverage\ benefit|oina\ allowance\ perk\ benefit\ program|oina\ allowance\ access\ benefit\ program|oina\ allowance\ benefit\ provided|employee\ oina\ allowance\ benefit|oina\ allowance\ benefit\ program\ provided|oina\ allowance\ benefits|oina\ allowance\ benefit\ included|oina\ allowance\ benefit\ package|includes\ oina\ allowance\ benefit|free\ oina\ allowance\ benefit|oina\ allowance\ benefit\-program|oina\-allowance\ benefit\-program|oina\ allowance\ benefit\ plan|oina\ allowance\ benefit\ offered|oina\ allowance\ benefits\ program|oina\ allowance\-benefit|oina\-allowance\ benefit|oina\-allowance\-benefit|oina\ allowance\-benefit\ program|oina\ allowance\ benefits\ package|employee\ oina\ allowance\ benefits|oina\ allowance\ benefits\ included|oina\-allowance\ benefits|oina\ allowance\ benefits\ plan|oina\ allowance\ benefits\ offered|includes\ oina\ allowance\ benefits|free\ oina\ allowance\ benefits|a\ oina\ allowance\ benefit|the\ oina\ allowance\ benefit|\(oina\ allowance\ benefit\)|oina\ allowance\ benefit\?|oina\ allowance\ benefit:|oina\ allowance\ benefits\ program\ provided|oina–allowance\ benefit|a\ oina\ allowance\ benefits|the\ oina\ allowance\ benefits|free\ oina\ allowance\ benefits\ program|includes\ oina\ allowance\ benefit\ program|free\ oina\ allowance\ benefit\ program|oina\ allowance\ benefit\ available|oina\ allowance\ benefits\ available|employee\ oina\ allowance\ benefits\ program|our\ oina\ allowance\ benefit|with\ oina\ allowance\ benefit|oina\ allowance–benefit|oina\ allowance\ benefit\ for\ employees|oina\ allowance\ benefits\ for\ employees|oina\ allowance\ benefit\ for\ all\ employees|oina\ allowance\ benefit\ for\ staff|oina\ allowance\ benefits\ for\ staff|oina\ allowance\ benefit\ for\ all\ staff|oina\ allowance\ benefits\ for\ all\ staff|oina—allowance\ benefit|oina\ allowance—benefit|oina—allowance\ benefits|oina\ allowance—benefits|oina–allowance\ benefits|oina\ allowance–benefits|oina\ allowance\-benefits|oina\-allowance\-benefits|oina\ allowance\-benefits\ program|oina\-allowance\ benefits\ program|oina\ allowance\ benefits\ for\ all\ employees|oina\-allowance\ benefit\ program|oina\-allowance\ benefit\ plan|oina\-allowance\ benefits\ plan|oina\ allowance\ benefit\ programs|oina\ allowance\ benefits\ programs|oina\ allowance\ benefits\-program|oina–allowance\ benefit\ program|oina—allowance\ benefit\ program|a\ oina\ allowance\ benefit\ program|the\ oina\ allowance\ benefit\ program|a\ oina\ allowance\ benefits\ program|oina–allowance–benefit|oina–allowance–benefits|oina—allowance—benefit|oina\ allowance\ benefit\ for\ team|oina\ allowance\ benefits\ for\ team|oina\ allowance\ benefit\ for\ the\ team|oina\ allowance\ benefits\ for\ the\ team|including\ oina\ allowance\ benefit|including\ oina\ allowance\ benefits|includes\ a\ oina\ allowance\ benefit|includes\ the\ oina\ allowance\ benefit|including\ a\ oina\ allowance\ benefit|including\ the\ oina\ allowance\ benefit|your\ oina\ allowance\ benefit|oina\ allowance\ benefit\ packages|oina\ allowance\ benefit\ plans|oina\ allowance\ benefits\ packages|oina\ allowance\ benefits\ plans|oina\ allowance\ benefit\ for\ everyone|oina\ allowance\ benefits\ for\ everyone|oina\ allowance\ benefit\ for\ members|oina\ allowance\ benefit\ for\ workers|oina—allowance—benefits|oina\ allowance\ benefit\ for\ team\ members|oina\ allowance\ benefits\ for\ team\ members|oina\ allowance\ benefit\ for\ colleagues|oina\ allowance\ benefits\ for\ colleagues|oina\ allowance\ benefit\ for\ teammates|oina\ allowance\ benefits\ for\ teammates|oina\ allowance\ benefits\ for\ workers|oina\ allowance\ benefit\ for\ all\ workers|oina\ allowance\ benefit\ for\ personnel|oina\ allowance\ benefits\ for\ personnel|oina\ allowance\ benefits\ for\ all\ workers|oina\ allowance\ benefit\ for\ all\ teammates|oina\ allowance\ benefit\ for\ all\ personnel|oina\ allowance\ benefits\ for\ all\ members|oina\ allowance\ benefit\ for\ all\ members|oina\ allowance\ benefit\ program\ for\ employees|oina\ allowance\ benefits\ program\ for\ employees|oina\ allowance\ benefit\ plan\ for\ staff|oina\ allowance\ benefits\ plan\ for\ staff|oina\ allowance\ benefit\ program\ for\ staff|oina\ allowance\ benefit\ plan\ for\ employees|oina\ allowance\ benefits\ program\ for\ staff|oina\ allowance\ benefits\ plan\ for\ employees|oina\ allowance\ benefit\ for\ our\ staff|oina\ allowance\ benefits\ for\ our\ staff|oina\ allowance\ benefit\ for\ our\ team|oina\ allowance\ benefits\ for\ our\ team|oina\ allowance\ benefit\ for\ our\ employees|employee\ oina\ allowance\ benefit\ program|employee\ oina\ allowance\ benefit\ plan|employees\ oina\ allowance\ benefit\ program|staff\ oina\ allowance\ benefit\ program|monthly\ oina\ allowance\ benefit|monthly\ oina\ allowance\ benefits|monthly\ oina\ allowance\ benefit\ program|monthly\ oina\ allowance\ benefits\ program|monthly\ oina\ allowance\ benefit\ plan|monthly\ oina\ allowance\ benefits\ plan|free\ oina\ allowance\ benefit\ plan|free\ oina\ allowance\ benefits\ plan|oina\ allowance\ benefit\ plan\ provided|oina\ allowance\ benefits\ plan\ provided|oina\ allowance\ benefit\ package\ provided|our\ oina\ allowance\ benefits|oina\-allowance\ benefit\ for\ staff|oina\-allowance\ benefits\ for\ staff|oina\-allowance\ benefit\ for\ employees|oina\-allowance\ benefit\ for\ team|oina\-allowance\ benefit\ for\ all\ employees|oina\-allowance\ benefit\ for\ all\ staff|oina\ allowance\ benefit\ for\ contractors|oina\ allowance\ benefits\ for\ contractors|oina\ allowance\ benefit\ scheme|oina\ allowance\ benefits\ scheme|a\ oina\-allowance\-benefit|a\ oina\-allowance\ benefit|a\ oina\ allowance\-benefit|the\ oina\-allowance\-benefit|the\ oina\-allowance\ benefits|the\ oina\ allowance\-benefits|the\ oina\-allowance\-benefits|oina\-allowance\ benefits\ programs|oina\-allowance\-benefits\ programs|oina\ allowance\-benefits\ programs|annual\ oina\ allowance\ benefit|annual\ oina\ allowance\ benefits|annual\ oina\ allowance\ benefit\ program|annual\ oina\ allowance\ benefit\ plan|oina\ allowance\ benefit\ for\ interns|oina\ allowance\ benefits\ for\ interns|oina\ allowance\ benefit\ program\ for\ interns|generous\ oina\ allowance\ benefit|generous\ oina\ allowance\ benefits|oina\ allowance\ benefit\ for\ you|oina\ allowance\ benefits\ for\ you|with\ a\ oina\ allowance\ benefit|with\ a\ oina\ allowance\ benefits|oina\ allowance\ benefit\ program\ for\ team|oina\ allowance\ benefits\ program\ for\ team|oina\ allowance\ benefit\ plan\ for\ team|oina\ allowance\ benefits\ plan\ for\ team|oina\ allowance\ benefit\ program\ for\ the\ team|oina\ allowance\ benefit\ plan\ for\ the\ team|oina\ allowance\ benefit\ program\ for\ our\ team|oina\ allowance\ benefit\ plan\ for\ our\ team|oina\ allowance\ benefit\ package\ for\ team|oina\ allowance\ benefits\ package\ for\ team|oina\ allowance\ benefit\ programs\ for\ team|oina\ allowance\ benefit\ plans\ for\ team|oina\ allowance\ benefit\ for\ new\ hires|oina\ allowance\ benefits\ for\ new\ hires|oina\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ oina\ allowance\ benefit|quarterly\ oina\ allowance\ benefits|quarterly\ oina\ allowance\ benefit\ program|quarterly\ oina\ allowance\ benefit\ plan|oina\ allowances\ benefit|oina\ allowances\ benefits|oina\ allowance\ benefit\ monthly|oina\ allowance\ benefits\ monthly|wellness\ oina\ allowance\ benefit|oina\ allowance\ benefit\.\.\.|oina\ allowance\ benefit\ program\ for\ all\ employees|oina\ allowance\ benefit\ plan\ for\ all\ staff|oina\ allowance\ benefit\ package\ for\ employees|oina\ allowance\ benefit\ program\ for\ contractors|oina\ allowance\ benefit\ scheme\ for\ employees|oina\ allowance\ benefit\ for\ all\ team\ members|oina\ allowance\ benefit\ available\ for\ employees|oina\ allowance\ benefit\ included\ for\ staff|oina\ allowance\ benefit\ stipend|oina\ allowance\ benefit\ of\ \$100|oina\ allowance\ benefits\ program\ for\ all\ employees|oina\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ oina\ allowance\ benefit|free\ monthly\ oina\ allowance\ benefits|monthly\ free\ oina\ allowance\ benefit|free\ weekly\ oina\ allowance\ benefit|free\ annual\ oina\ allowance\ benefit|free\ quarterly\ oina\ allowance\ benefit|weekly\ oina\ allowance\ benefit|weekly\ oina\ allowance\ benefits|daily\ oina\ allowance\ benefit|daily\ oina\ allowance\ benefits|generous\ oina\ allowance\ benefit\ program|generous\ oina\ allowance\ benefits\ program|generous\ oina\ allowance\ benefit\ plan|generous\ oina\ allowance\ benefit\ package|monthly\ oina\ allowance\ benefit\ package|monthly\ oina\ allowance\ benefits\ package|annual\ oina\ allowance\ benefit\ package|quarterly\ oina\ allowance\ benefit\ package|weekly\ oina\ allowance\ benefit\ package|monthly\ oina\ allowance\ stipend\ benefit|oina\ allowance\ benefit\ entitlement|oina\ allowance\ benefits\ entitlement|oina\ allowance\ benefit\ offer|oina\ allowance\ benefits\ offer|oina\ allowance\ benefit\ perk|oina\ allowance\ benefits\ perk|oina\ allowance\ benefit\ available\ for\ staff|oina\ allowance\ benefit\ \(included\)|oina\ allowance\ benefits\ \(included\)|free\ oina\ allowance\ benefit\ for\ staff|free\ oina\ allowance\ benefits\ for\ staff|free\ oina\ allowance\ benefit\ for\ employees|free\ oina\ allowance\ benefits\ for\ employees|free\ oina\ allowance\ benefit\ for\ team|free\ oina\ allowance\ benefit\ for\ all\ staff|free\ oina\ allowance\ benefit\ for\ our\ staff|free\ oina\ allowance\ benefit\ for\ our\ team|our\ oina\ allowance\ benefit\ program|our\ oina\ allowance\ benefits\ program|our\ oina\ allowance\ benefit\ plan|our\ oina\ allowance\ benefits\ plan|our\ oina\ allowance\ benefit\ package|our\ oina\ allowance\ benefits\ package|your\ oina\ allowance\ benefit\ program|your\ oina\ allowance\ benefit\ plan|oina\ allowance\ benefit\ for\ remote\ staff|oina\ allowance\ benefits\ for\ remote\ staff|oina\ allowance\ benefit\ for\ remote\ employees|oina\ allowance\ benefits\ for\ remote\ employees|oina\ allowance\ benefit\ for\ remote\ team|oina\ allowance\ benefit\ for\ remote\ workers|oina\ allowance\ benefit\ for\ remote\ team\ members|remote\ oina\ allowance\ benefit|remote\ oina\ allowance\ benefits|remote\ oina\ allowance\ benefit\ program|oina\ allowance\ benefit\ for\ hybrid\ staff|oina\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ oina\ allowance\ benefit|oina\ allowance\ benefit\ for\ on\-site\ staff|staff\ oina\ allowance\ benefit|staff\ oina\ allowance\ benefits|oina\ allowance\ benefit\ schemes|oina\ allowance\ benefits\ schemes|oina\ allowance\ benefit\ of\ \$50|oina\ allowance\ benefits\ of\ \$50|oina\ allowance\ benefit\ of\ \$25|oina\ allowance\ benefit\ of\ \$200|monthly\ free\ oina\ allowance\ benefits|free\ monthly\ oina\ allowance\ benefit\ program|with\ oina\ allowance\ benefits|with\ the\ oina\ allowance\ benefit|with\ the\ oina\ allowance\ benefits|our\ oina\ allowance\ benefit\ for\ staff|our\ oina\ allowance\ benefits\ for\ staff|our\ oina\ allowance\ benefit\ for\ employees|our\ oina\ allowance\ benefit\ for\ team|your\ oina\ allowance\ benefit\ for\ staff|oina\ allowance\ benefits\ provided|oina\ allowance\ benefit\ provided\ for\ staff|weekly\ oina\ allowance\ benefit\ program|weekly\ oina\ allowance\ benefits\ program|weekly\ oina\ allowance\ benefit\ plan|daily\ oina\ allowance\ benefit\ program|oina\ allowance\ benefit\ for\ part\-timers|oina\ allowance\ benefits\ for\ part\-timers|oina\ allowance\ benefit\ for\ part\-time\ staff|oina\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ oina\ allowance\ benefit|complimentary\ oina\ allowance\ benefits|oina\ allowance\ benefit\ for\ vendors|oina\ allowance\ benefits\ for\ vendors|oina\ allowance\ benefit\ onsite|oina\ allowance\ benefits\ onsite|oina\ allowance\ benefit\ on\-site|oina\ allowance\ benefit\ for\ seasonal\ staff|oina\ allowance\ benefits\ for\ seasonal\ staff|oina\ allowance\ benefit\ for\ temporary\ staff|oina\ allowance\ benefits\ for\ temporary\ staff|oina\ allowance\ benefit\ for\ contract\ staff|oina\ allowance\ benefits\ for\ contract\ staff|oina\ allowance\ benefits\ for\ on\-site\ staff|oina\ allowance\ benefits\ for\ on\-site\ employees|oina\ allowance\ benefits\ for\ hybrid\ staff|oina\ allowance\ benefits\ for\ hybrid\ employees|oina\ allowance\ benefit\ for\ hybrid\ team|oina\ allowance\ benefits\ for\ hybrid\ team|oina\ allowance\ benefits\ for\ remote\ workers|oina\ allowance\ benefit\ for\ on\-site\ team|oina\ allowance\ benefits\ for\ on\-site\ team|oina\ allowance\ benefit\ for\ on\-site\ workers|oina\ allowance\ benefits\ for\ on\-site\ workers|oina\ allowance\ benefit\ included\ for\ everyone|oina\ allowance\ benefits\ included\ for\ everyone|oina\ allowance\ benefit\ \(free\)|oina\ allowance\ benefits\ \(free\)|oina\ allowance\ benefit\ for\ seasonal\ employees|oina\ allowance\ benefit\ for\ temporary\ employees|seasonal\ oina\ allowance\ benefit|temporary\ oina\ allowance\ benefit|oina\ allowance\ benefit\ for\ seasonal\ workers|oina\ allowance\ benefits\ for\ seasonal\ workers|oina\ allowance\ benefit\ for\ contract\ workers|oina\ allowance\ benefits\ for\ contract\ workers|oina\ allowance\ benefit\ for\ hybrid\ workers|oina\ allowance\ benefits\ for\ hybrid\ workers|oina\ allowance\ benefit\ options|oina\ allowance\ benefits\ options|oina\ allowance\ benefit\ option|oina\ allowance\ benefit\ for\ volunteers|oina\ allowance\ benefits\ for\ volunteers|oina\ allowance\ benefits\?|oina\ allowance\ benefits:|oina\ allowance\ benefits\.|oina\ allowance\ benefits!|oina\ allowance\ benefits\)|oina\ allowance\ benefit\ included\ for\ all|employees\ oina\ allowance\ benefit|employees\ oina\ allowance\ benefits|a\ oina\ allowance\ benefit\ for\ employees|a\ oina\ allowance\ benefit\ for\ staff|the\ oina\ allowance\ benefit\ for\ employees|the\ oina\ allowance\ benefit\ for\ staff|oina\ allowance\ benefit\ for\ the\ whole\ team|oina\ allowance\ benefits\ for\ the\ whole\ team|oina\ allowance\ benefit\ for\ everybody|oina\ allowance\ benefits\ for\ everybody|paid\ oina\ allowance\ benefit|paid\ oina\ allowance\ benefits|oina\ allowance\ benefit\ reimbursement|oina\ allowance\ benefits\ reimbursement|oina\ allowance\ benefit\ for\ new\ staff|oina\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ oina\ allowance\ benefit|includes\ generous\ oina\ allowance\ benefit|oina\ allowance\ benefit\ for\ new\ employees|oina\ allowance\ benefits\ for\ new\ employees|oina\ allowance\ benefit\ for\ all|oina\ allowance\ benefits\ for\ all|oina\ allowance\ benefit\ for\ the\ staff|oina\ allowance\ benefits\ for\ the\ staff|oina\ allowance\ benefit\ for\ the\ employees|oina\ allowance\ benefits\ for\ the\ employees|oina\ allowance\ benefit\ for\ people|oina\ allowance\ benefits\ for\ people|oina\ allowance\ benefit\ for\ the\ office|oina\ allowance\ benefits\ for\ the\ office|offers\ oina\ allowance\ benefit|offers\ oina\ allowance\ benefits|oina\ allowance\ benefit\ at\ no\ cost|oina\ allowance\ benefits\ at\ no\ cost|oina\ allowance\ benefit\ annually|oina\ allowance\ benefits\ annually|oina\ allowance\ benefit\ yearly|oina\ allowance\ benefits\ yearly|oina\ allowance\ benefit\ for\ staff\ members|oina\ allowance\ benefits\ for\ staff\ members|oina\ allowance\ benefit\ of\ \$75|oina\ allowance\ benefit\ of\ \$150|oina\ allowance\ benefit\ of\ \$1000|yearly\ oina\ allowance\ benefit|yearly\ oina\ allowance\ benefits|we\ offer\ a\ oina\ allowance\ benefit|we\ offer\ oina\ allowance\ benefit|oina\ allowance\ benefit\ applies|oina\ allowance\ benefits\ apply|oina\ allowance\ benefit\ eligibility|oina\ allowance\ benefits\ eligibility|oina\ allowance\ benefit\ for\ freelancers|oina\ allowance\ benefits\ for\ freelancers|oina\ allowance\ benefit\ for\ gig\ workers|oina\ allowance\ benefit\ for\ shift\ workers|oina\ allowance\ benefit\ for\ night\ staff|oina\ allowance\ benefit\ for\ weekend\ staff|oina\ allowance\ benefit\ for\ hourly\ staff|oina\ allowance\ benefit\ for\ managers|oina\ allowance\ benefit\ for\ directors|oina\ allowance\ benefit\ for\ drivers|oina\ allowance\ benefit\ for\ nurses|oina\ allowance\ benefit\ for\ trainees|oina\ allowance\ benefit\ for\ part\-time\ workers|oina\ allowance\ benefits\ for\ part\-time\ workers|oina\ allowance\ benefit\ for\ full\-time\ workers|oina\ allowance\ benefits\ for\ full\-time\ workers|oina\ allowance\ benefit\ for\ our\ contractors|oina\ allowance\ benefits\ for\ our\ contractors|oina\ allowance\ benefit\ of\ \$250|oina\ allowance\ benefit\ of\ \$300|oina\ allowance\ benefit\ worth\ \$100|oina\ allowance\ benefit\ worth\ \$500|oina\ allowance\ benefit\ up\ to\ \$100|oina\ allowance\ benefits\ up\ to\ \$100|oina\ allowance\ benefit\ \(monthly\)|oina\ allowance\ benefits\ \(monthly\)|oina\ allowance\ benefit\ \(remote\)|oina\ allowance\ benefit\ \(for\ employees\)|oina\ allowance\ benefit\ subsidy|oina\ allowance\ benefit\ discount|oina\ allowance\ benefit\ voucher|subsidized\ oina\ allowance\ benefit|subsidized\ oina\ allowance\ benefits|company\ oina\ allowance\ benefit|company\ oina\ allowance\ benefits|oina\ allowance\ benefit\ –\ program|oina\ allowance\ benefit\ –\ included|oina\ allowance\ benefit!!|oina\ allowance\ benefits!!|oina\ allowance\ benefit!\?|oina\ allowance\ benefit\ for\ students|oina\ allowance\ benefits\ for\ students|oina\ allowance\ benefit\ for\ learners|oina\ allowance\ benefits\ for\ learners|oina\ allowance\ benefit\ for\ pupils|oina\ allowance\ benefit\ for\ teachers|oina\ allowance\ benefit\ for\ parents|oina\ allowance\ benefit\ for\ graduates|oina\ allowance\ benefit\ for\ alumni|oina\ allowance\ benefit\ for\ a\ student|student\ oina\ allowance\ benefit|student\ oina\ allowance\ benefits|oina\ allowance\ benefit\ credit|oina\ allowance\ benefits\ credit|oina\ allowance\ benefit\ credits|oina\ allowance\ benefit\ worth\ \$250|oina\ allowance\ benefits\ worth\ \$250|oina\ allowance\ benefit\ worth\ \$50|oina\ allowance\ benefit\ worth\ \$200|oina\ allowance\ benefit\ worth\ \$75|oina\ allowance\ benefit\ worth\ \$150|oina\ allowance\ benefit\ of\ \$500|oina\ allowance\ benefits\ of\ \$500|oina\ allowance\ benefit\ up\ to\ \$250|oina\ allowance\ benefits\ up\ to\ \$250|oina\ allowance\ benefit\ allowance|oina\ allowance\ benefits\ allowance|oina\ allowance\ benefit\ cashback|oina\ allowance\ benefit\ rebate|oina\ allowance\ benefit\ refund|oina\ allowance\ benefit\-programs|oina\ allowance\ benefits\-programs|oina\ allowance\ benefit\-plans|oina\ allowance\ benefit\-packages|oina\ allowance\ benefit–program|oina\ allowance\ benefit–programs|oina\ allowance\ benefit–plan|oina\ allowance\ benefit–plans|oina\ allowance\ benefit–package|oina\ allowance\ benefit–packages|oina\ allowance\ benefits–program|oina\ allowance\ benefits–programs|oina\ allowance\ benefit—program|oina\ allowance\ benefit—programs|oina\ allowance\ benefit—plan|oina\ allowance\ benefit—package|oina\ allowance\ benefit\ \(staff\)|oina\ allowance\ benefits\ \(staff\)|oina\ allowance\ benefit\ \(employees\)|oina\ allowance\ benefit\ \(team\)|oina\ allowance\ benefit\ \(all\ staff\)|oina\ allowance\ benefit\ \(everyone\)|oina\ allowance\ benefit\ \(for\ staff\)|no\ oina\ allowance\ benefit|no\ oina\ allowance\ benefits|oina\ allowance\ benefit\ policy|oina\ allowance\ benefits\ policy|oina\ allowance\ benefit\ policies|oina\ allowance\ benefits–plan|oina\ allowance\ benefits–plans|oina\ allowance\ benefits–package|oina\ allowance\ benefits–packages|oina\ allowance\ benefits—program|oina\ allowance\ benefits—programs|oina\ allowance\ benefits—plan|oina\ allowance\ benefits—plans|oina\ allowance\ benefits—package|oina\ allowance\ benefits—packages|oina\ allowance\ benefit—plans|oina\ allowance\ benefit—packages|oina\ allowance\ benefit\-perk|oina\ allowance\ benefit\-perks|oina\ allowance\ benefits\-perk|oina\ allowance\ benefit\-scheme|oina\ allowance\ benefit\-schemes|oina\ allowance\ benefit\-option|oina\ allowance\ benefit\-options|oina\ allowance\ benefit\-policy|oina\ allowance\ benefit\-policies|oina\ allowance\ benefit\-entitlement|oina\ allowance\ benefit\-reimbursement|oina\ allowance\ benefit\-stipend|oina\ allowance\ benefit\-allowance|a\ oina\ allowance\ benefit\ plan|a\ oina\ allowance\ benefit\ plans|a\ oina\ allowance\ benefit\ package|a\ oina\ allowance\ benefit\ packages|a\ oina\ allowance\ benefits\ plan|a\ oina\ allowance\ benefits\ package|a\ oina\ allowance\ benefit\ perk|a\ oina\ allowance\ benefit\ scheme|a\ oina\ allowance\ benefit\ policy|the\ oina\ allowance\ benefit\ plan|the\ oina\ allowance\ benefit\ package|the\ oina\ allowance\ benefits\ plan|the\ oina\ allowance\ benefits\ package|the\ oina\ allowance\ benefit\ perk|the\ oina\ allowance\ benefit\ scheme|oina\ allowance\ benefit\ today|oina\ allowance\ benefits\ today|oina\ allowance\ benefit\ now|oina\ allowance\ benefits\ now|oina\ allowance\ benefit\ plan\ today|oina\ allowance\ benefit\ program\ today|oina\ allowance\ benefit\ of\ \$400|oina\ allowance\ benefits\ of\ \$400|oina\ allowance\ benefit\ worth\ \$400|oina\ allowance\ benefits\ worth\ \$400|oina\ allowance\ benefit\ up\ to\ \$400|oina\ allowance\ benefits\ up\ to\ \$400|oina\ allowance\ benefit\ of\ \$600|oina\ allowance\ benefits\ of\ \$600|oina\ allowance\ benefit\ worth\ \$600|oina\ allowance\ benefits\ worth\ \$600|oina\ allowance\ benefit\ up\ to\ \$600|oina\ allowance\ benefits\ up\ to\ \$600|oina\ allowance\ benefit\ of\ \$800|oina\ allowance\ benefits\ of\ \$800|oina\ allowance\ benefit\ worth\ \$800|oina\ allowance\ benefits\ worth\ \$800|oina\ allowance\ benefit\ up\ to\ \$800|oina\ allowance\ benefits\ up\ to\ \$800|oina\ allowance\ benefit\ for\ dads|oina\ allowance\ benefits\ for\ dads|oina\ allowance\ benefit\ for\ fathers|oina\ allowance\ benefits\ for\ fathers|oina\ allowance\ benefits\ for\ parents|oina\ allowance\ benefit\ for\ crew|oina\ allowance\ benefits\ for\ crew|oina\ allowance\ benefit\ for\ aides|oina\ allowance\ benefits\ for\ aides|oina\ allowance\ benefit\ for\ temps|oina\ allowance\ benefits\ for\ temps|oina\ allowance\ benefit\ for\ helpers|oina\ allowance\ benefits\ for\ helpers|oina\ allowance\ benefit\ for\ apprentices|oina\ allowance\ benefits\ for\ apprentices|oina\ allowance\ benefit\ for\ applicants|oina\ allowance\ benefits\ for\ applicants|oina\ allowance\ benefit\ for\ candidates|oina\ allowance\ benefits\ for\ candidates|oina\ allowance\ benefit\ for\ executives|oina\ allowance\ benefits\ for\ executives|oina\ allowance\ benefit\ bonus|oina\ allowance\ benefits\ bonus|oina\ allowance\ benefit\ grant|oina\ allowance\ benefits\ grant|oina\ allowance\ benefit\ points|oina\ allowance\ benefits\ points|oina\ allowance\ benefit\ reward|oina\ allowance\ benefits\ reward|oina\ allowance\ benefit\ coverage|oina\ allowance\ benefits\ coverage|oina\ allowance\ benefit\ fund|oina\ allowance\ benefits\ fund|oina\ allowance\ benefit\ support|oina\ allowance\ benefits\ support|additional\ oina\ allowance\ benefit|additional\ oina\ allowance\ benefits|extra\ oina\ allowance\ benefit|extra\ oina\ allowance\ benefits|oina\ allowance\ benefit\ \$400|oina\ allowance\ benefits\ \$400|oina\ allowance\ benefit\ \$600|oina\ allowance\ benefits\ \$600|oina\ allowance\ benefit\ \$800|oina\ allowance\ benefits\ \$800|oina\ allowance\ benefit\ \$900|oina\ allowance\ benefits\ \$900|oina\ allowance\ benefit\ of\ \$900|oina\ allowance\ benefits\ of\ \$900|oina\ allowance\ benefit\ worth\ \$900|oina\ allowance\ benefits\ worth\ \$900|oina\ allowance\ benefit\ up\ to\ \$900|oina\ allowance\ benefits\ up\ to\ \$900|oina\ allowance\ benefit\ for\ moms|oina\ allowance\ benefits\ for\ moms|oina\ allowance\ benefit\ for\ mothers|oina\ allowance\ benefits\ for\ mothers|oina\ allowance\ benefit\ for\ kids|oina\ allowance\ benefits\ for\ kids|oina\ allowance\ benefit\ for\ children|oina\ allowance\ benefits\ for\ children|oina\ allowance\ benefit\ for\ seniors|oina\ allowance\ benefits\ for\ seniors|oina\ allowance\ benefit\ for\ retirees|oina\ allowance\ benefits\ for\ retirees|oina\ allowance\ benefit\ for\ veterans|oina\ allowance\ benefits\ for\ veterans|oina\ allowance\ benefit\ for\ spouses|oina\ allowance\ benefits\ for\ spouses|oina\ allowance\ benefit\ for\ partners|oina\ allowance\ benefits\ for\ partners|oina\ allowance\ benefit\ for\ families|oina\ allowance\ benefits\ for\ families|oina\ allowance\ benefit\ for\ dependents|oina\ allowance\ benefits\ for\ dependents|oina\ allowance\ benefit\ card|oina\ allowance\ benefits\ card|oina\ allowance\ benefit\ pass|oina\ allowance\ benefits\ pass|oina\ allowance\ benefit\ access|oina\ allowance\ benefits\ access|oina\ allowance\ benefit\ entry|oina\ allowance\ benefits\ entry|oina\ allowance\ benefit\ \$1000|oina\ allowance\ benefits\ \$1000|oina\ allowance\ benefit\ worth\ \$1000|oina\ allowance\ benefits\ worth\ \$1000|oina\ allowance\ benefit\ up\ to\ \$1000|oina\ allowance\ benefits\ up\ to\ \$1000|oina\ allowance\ benefit\ \$125|oina\ allowance\ benefits\ \$125|oina\ allowance\ benefit\ \$175|oina\ allowance\ benefits\ \$175|oina\ allowance\ benefit\ for\ grandparents|oina\ allowance\ benefits\ for\ grandparents|oina\ allowance\ benefit\ for\ toddlers|oina\ allowance\ benefits\ for\ toddlers|oina\ allowance\ benefit\ for\ infants|oina\ allowance\ benefits\ for\ infants|oina\ allowance\ benefit\ for\ babies|oina\ allowance\ benefits\ for\ babies|oina\ allowance\ benefit\ for\ teens|oina\ allowance\ benefits\ for\ teens|oina\ allowance\ benefit\ for\ teenagers|oina\ allowance\ benefits\ for\ teenagers|oina\ allowance\ benefit\ for\ adults|oina\ allowance\ benefits\ for\ adults|oina\ allowance\ benefit\ for\ women|oina\ allowance\ benefits\ for\ women|oina\ allowance\ benefit\ for\ men|oina\ allowance\ benefits\ for\ men|oina\ allowance\ benefit\ for\ girls|oina\ allowance\ benefits\ for\ girls|oina\ allowance\ benefit\ for\ boys|oina\ allowance\ benefits\ for\ boys|oina\ allowance\ benefit\ ticket|oina\ allowance\ benefits\ ticket|oina\ allowance\ benefits\ voucher|oina\ allowance\ benefit\ membership|oina\ allowance\ benefits\ membership|oina\ allowance\ benefit\ subscription|oina\ allowance\ benefits\ subscription|oina\ allowance\ benefit\ \$1500|oina\ allowance\ benefits\ \$1500|oina\ allowance\ benefit\ worth\ \$1500|oina\ allowance\ benefits\ worth\ \$1500|oina\ allowance\ benefit\ up\ to\ \$1500|oina\ allowance\ benefits\ up\ to\ \$1500|oina\ allowance\ benefit\ \$225|oina\ allowance\ benefits\ \$225|oina\ allowance\ benefit\ \$275|oina\ allowance\ benefits\ \$275|oina\ allowance\ benefit\ is\ included|oina\ allowance\ benefits\ are\ included|oina\ allowance\ benefit\ is\ provided|oina\ allowance\ benefits\ are\ provided|oina\ allowance\ benefit\ \-\ included|oina\ allowance\ benefits\ \-\ included|oina\ allowance\ benefit\ \-\ provided|oina\ allowance\ benefits\ \-\ provided|a\ monthly\ oina\ allowance\ benefit|a\ monthly\ oina\ allowance\ benefits|the\ monthly\ oina\ allowance\ benefit|oina\ allowance\ benefit\ per\ month|oina\ allowance\ benefits\ per\ month|oina\ allowance\ benefit\ per\ year|oina\ allowance\ benefits\ per\ year|oina\ allowance\ benefit\ \(worth\ \$100\)|oina\ allowance\ benefits\ \(worth\ \$100\)|oina\ allowance\ benefit\ \&\ more|oina\ allowance\ benefits\ \&\ more|oina\ allowance\ benefit\ from\ day\ one|oina\ allowance\ benefits\ from\ day\ one|oina\ allowance\ benefit\ for\ every\ employee|oina\ allowance\ benefits\ for\ every\ employee|oina\ allowance\ benefit\ for\ each\ employee|oina\ allowance\ benefits\ for\ each\ employee|oina\ allowance\ benefit\ for\ every\ worker|oina\ allowance\ benefits\ for\ every\ worker|oina\ allowance\ benefit\ for\ each\ worker|oina\ allowance\ benefits\ for\ each\ worker|oina\ allowance\ benefit\ for\ employee|oina\ allowance\ benefits\ for\ employee|oina\ allowance\ benefit\ for\ worker|oina\ allowance\ benefits\ for\ worker|oina\ allowance\ benefit\ for\ all\ the\ staff|oina\ allowance\ benefits\ for\ all\ the\ staff|oina\ allowance\ benefit\ for\ all\ the\ employees|oina\ allowance\ benefits\ for\ all\ the\ employees|oina\ allowance\ benefit\ perks|oina\ allowance\ benefits\ perks|oina\ allowance\ benefit\ weekly|oina\ allowance\ benefits\ weekly|oina\ allowance\ benefit\ \$700|oina\ allowance\ benefits\ \$700|oina\ allowance\ benefit\ \$500|oina\ allowance\ benefits\ \$500|oina\ allowance\ benefit\ worth\ \$950|oina\ allowance\ benefits\ worth\ \$950|oina\ allowance\ benefit\ worth\ \$700|oina\ allowance\ benefits\ worth\ \$700|oina\ allowance\ benefit\ up\ to\ \$700|oina\ allowance\ benefits\ up\ to\ \$700|oina\ allowance\ benefit\ for\ sons|oina\ allowance\ benefits\ for\ sons|oina\ allowance\ benefit\ for\ daughters|oina\ allowance\ benefits\ for\ daughters|oina\ allowance\ benefit\ for\ siblings|oina\ allowance\ benefits\ for\ siblings|oina\ allowance\ benefit\ for\ brothers|oina\ allowance\ benefits\ for\ brothers|oina\ allowance\ benefit\ for\ sisters|oina\ allowance\ benefits\ for\ sisters|oina\ allowance\ benefit\ for\ husbands|oina\ allowance\ benefits\ for\ husbands|oina\ allowance\ benefit\ for\ wives|oina\ allowance\ benefits\ for\ wives|oina\ allowance\ benefit\ for\ grandchildren|oina\ allowance\ benefits\ for\ grandchildren|oina\ allowance\ benefit\ for\ nieces|oina\ allowance\ benefits\ for\ nieces|oina\ allowance\ benefit\ for\ nephews|oina\ allowance\ benefits\ for\ nephews|oina\ allowance\ benefit\ for\ uncles|oina\ allowance\ benefits\ for\ uncles|oina\ allowance\ benefit\ for\ aunts|oina\ allowance\ benefits\ for\ aunts|oina\ allowance\ benefit\ for\ cousins|oina\ allowance\ benefits\ for\ cousins|oina\ allowance\ benefit\ wallet|oina\ allowance\ benefits\ wallet|oina\ allowance\ benefit\ gift|oina\ allowance\ benefits\ gift|oina\ allowance\ benefit\ coupon|oina\ allowance\ benefits\ coupon|oina\ allowance\ benefit\ deal|oina\ allowance\ benefits\ deal|oina\ allowance\ benefit\ credit\ card|oina\ allowance\ benefits\ credit\ card|oina\ allowance\ benefit\ gift\ card|oina\ allowance\ benefits\ gift\ card|oina\ allowance\ benefit\ \$2000|oina\ allowance\ benefits\ \$2000|oina\ allowance\ benefit\ worth\ \$2000|oina\ allowance\ benefits\ worth\ \$2000|oina\ allowance\ benefit\ up\ to\ \$2000|oina\ allowance\ benefits\ up\ to\ \$2000|oina\ allowance\ benefit\ \$325|oina\ allowance\ benefits\ \$325|oina\ allowance\ benefit\ \$375|oina\ allowance\ benefits\ \$375|oina\ allowance\ benefit…|oina\ allowance\ benefits…|oina\ allowance\ benefit\ …|oina\ allowance\ benefits\ …|oina\ allowance\ benefit\-|oina\ allowance\ benefits\-|oina\ allowance\ benefit\ \-|oina\ allowance\ benefits\ \-|oina\ allowance\ benefit–|oina\ allowance\ benefits–|oina\ allowance\ benefit—|oina\ allowance\ benefits—|oina\ allowance\ benefit\ wallet\ for\ employees|oina\ allowance\ benefits\ wallet\ for\ employees|oina\ allowance\ benefit\ wallet\ for\ staff|oina\ allowance\ benefits\ wallet\ for\ staff|oina\ allowance\ benefit\ for\ in\-laws|oina\ allowance\ benefits\ for\ in\-laws|oina\ allowance\ benefit\ for\ stepchildren|oina\ allowance\ benefits\ for\ stepchildren|oina\ allowance\ benefit\ for\ stepkids|oina\ allowance\ benefits\ for\ stepkids|oina\ allowance\ benefit\ for\ foster\ children|oina\ allowance\ benefits\ for\ foster\ children|oina\ allowance\ benefit\ for\ adopted\ children|oina\ allowance\ benefits\ for\ adopted\ children|oina\ allowance\ benefit\ for\ godchildren|oina\ allowance\ benefits\ for\ godchildren|oina\ allowance\ benefit\ for\ grandsons|oina\ allowance\ benefits\ for\ grandsons|oina\ allowance\ benefit\ for\ granddaughters|oina\ allowance\ benefits\ for\ granddaughters|oina\ allowance\ benefit\ for\ great\-grandchildren|oina\ allowance\ benefits\ for\ great\-grandchildren|oina\ allowance\ benefit\ for\ parents\-in\-law|oina\ allowance\ benefits\ for\ parents\-in\-law|oina\ allowance\ benefit\ for\ mothers\-in\-law|oina\ allowance\ benefits\ for\ mothers\-in\-law|oina\ allowance\ benefit\ for\ fathers\-in\-law|oina\ allowance\ benefits\ for\ fathers\-in\-law|oina\ allowance\ benefit\ for\ sisters\-in\-law|oina\ allowance\ benefits\ for\ sisters\-in\-law|oina\ allowance\ benefit\ for\ brothers\-in\-law|oina\ allowance\ benefits\ for\ brothers\-in\-law|oina\ allowance\ benefit\ check|oina\ allowance\ benefits\ check|oina\ allowance\ benefit\ payout|oina\ allowance\ benefits\ payout|oina\ allowance\ benefit\ app|oina\ allowance\ benefits\ app|oina\ allowance\ benefit\ portal|oina\ allowance\ benefits\ portal|oina\ allowance\ benefit\ account|oina\ allowance\ benefits\ account|oina\ allowance\ benefit\ balance|oina\ allowance\ benefits\ balance|oina\ allowance\ benefit\ \$2500|oina\ allowance\ benefits\ \$2500|oina\ allowance\ benefit\ worth\ \$2500|oina\ allowance\ benefits\ worth\ \$2500|oina\ allowance\ benefit\ up\ to\ \$2500|oina\ allowance\ benefits\ up\ to\ \$2500|oina\ allowance\ benefit\ \$100|oina\ allowance\ benefits\ \$100|oina\ allowance\ benefit\ \$425|oina\ allowance\ benefits\ \$425|oina\ allowance\ benefit\ \$475|oina\ allowance\ benefits\ \$475|oina\ allowance\ benefit\ each\ month|oina\ allowance\ benefits\ each\ month|oina\ allowance\ benefit\ every\ month|oina\ allowance\ benefits\ every\ month|oina\ allowance\ benefit\ each\ year|oina\ allowance\ benefits\ each\ year|oina\ allowance\ benefit\ every\ year|oina\ allowance\ benefits\ every\ year|oina\ allowance\ benefit\ each\ week|oina\ allowance\ benefits\ each\ week|oina\ allowance\ benefit\ every\ week|oina\ allowance\ benefits\ every\ week|oina\ allowance\ benefit\ each\ day|oina\ allowance\ benefits\ each\ day|oina\ allowance\ benefit\ every\ day|oina\ allowance\ benefits\ every\ day|oina\ allowance\ benefit\ per\ week|oina\ allowance\ benefits\ per\ week|oina\ allowance\ benefit\ per\ day|oina\ allowance\ benefits\ per\ day|oina\ allowance\ benefit;|oina\ allowance\ benefits;|oina\ allowance\ benefit,|oina\ allowance\ benefits,|oina\ allowance\ benefit\ check\ for\ employees|oina\ allowance\ benefits\ check\ for\ employees|oina\ allowance\ benefit\ account\ for\ staff|oina\ allowance\ benefits\ account\ for\ staff|free\ oina\ allowance\ benefits\ for\ all\ staff|free\ oina\ allowance\ benefit\ for\ all\ employees|free\ oina\ allowance\ benefits\ for\ all\ employees|free\ oina\ allowance\ benefits\ for\ team|free\ oina\ allowance\ benefit\ for\ volunteers|free\ oina\ allowance\ benefits\ for\ volunteers|free\ oina\ allowance\ benefit\ for\ workers|free\ oina\ allowance\ benefits\ for\ workers|free\ oina\ allowance\ benefit\ for\ everyone|free\ oina\ allowance\ benefits\ for\ everyone|free\ oina\ allowance\ benefit\ for\ team\ members|free\ oina\ allowance\ benefits\ for\ team\ members|free\ oina\ allowance\ benefit\ for\ colleagues|free\ oina\ allowance\ benefits\ for\ colleagues|includes\ oina\ allowance\ benefit\ for\ staff|includes\ oina\ allowance\ benefits\ for\ staff|includes\ oina\ allowance\ benefit\ for\ employees|includes\ oina\ allowance\ benefits\ for\ employees|includes\ oina\ allowance\ benefit\ for\ all\ staff|includes\ oina\ allowance\ benefits\ for\ all\ staff|includes\ oina\ allowance\ benefit\ for\ all\ employees|includes\ oina\ allowance\ benefits\ for\ all\ employees|includes\ oina\ allowance\ benefit\ for\ team|includes\ oina\ allowance\ benefits\ for\ team|includes\ oina\ allowance\ benefit\ for\ volunteers|includes\ oina\ allowance\ benefits\ for\ volunteers|includes\ oina\ allowance\ benefit\ for\ workers|includes\ oina\ allowance\ benefits\ for\ workers|includes\ oina\ allowance\ benefit\ for\ everyone|includes\ oina\ allowance\ benefits\ for\ everyone|includes\ oina\ allowance\ benefit\ for\ team\ members|includes\ oina\ allowance\ benefits\ for\ team\ members|includes\ oina\ allowance\ benefit\ for\ colleagues|includes\ oina\ allowance\ benefits\ for\ colleagues|with\ oina\ allowance\ benefit\ for\ staff|with\ oina\ allowance\ benefits\ for\ staff|with\ oina\ allowance\ benefit\ for\ employees|with\ oina\ allowance\ benefits\ for\ employees|with\ oina\ allowance\ benefit\ for\ all\ staff|with\ oina\ allowance\ benefits\ for\ all\ staff|with\ oina\ allowance\ benefit\ for\ all\ employees|with\ oina\ allowance\ benefits\ for\ all\ employees|with\ oina\ allowance\ benefit\ for\ team|with\ oina\ allowance\ benefits\ for\ team|with\ oina\ allowance\ benefit\ for\ volunteers|with\ oina\ allowance\ benefits\ for\ volunteers|with\ oina\ allowance\ benefit\ for\ workers|with\ oina\ allowance\ benefits\ for\ workers|with\ oina\ allowance\ benefit\ for\ everyone|with\ oina\ allowance\ benefits\ for\ everyone|with\ oina\ allowance\ benefit\ for\ team\ members|with\ oina\ allowance\ benefits\ for\ team\ members|with\ oina\ allowance\ benefit\ for\ colleagues|with\ oina\ allowance\ benefits\ for\ colleagues|our\ oina\ allowance\ benefits\ for\ employees|our\ oina\ allowance\ benefit\ for\ all\ staff|our\ oina\ allowance\ benefits\ for\ all\ staff|our\ oina\ allowance\ benefit\ for\ all\ employees|our\ oina\ allowance\ benefits\ for\ all\ employees|our\ oina\ allowance\ benefits\ for\ team|our\ oina\ allowance\ benefit\ for\ volunteers|our\ oina\ allowance\ benefits\ for\ volunteers|our\ oina\ allowance\ benefit\ for\ workers|our\ oina\ allowance\ benefits\ for\ workers|our\ oina\ allowance\ benefit\ for\ everyone|our\ oina\ allowance\ benefits\ for\ everyone|our\ oina\ allowance\ benefit\ for\ team\ members|our\ oina\ allowance\ benefits\ for\ team\ members|our\ oina\ allowance\ benefit\ for\ colleagues|our\ oina\ allowance\ benefits\ for\ colleagues|your\ oina\ allowance\ benefits\ for\ staff|your\ oina\ allowance\ benefit\ for\ employees|your\ oina\ allowance\ benefits\ for\ employees|your\ oina\ allowance\ benefit\ for\ all\ staff|your\ oina\ allowance\ benefits\ for\ all\ staff|your\ oina\ allowance\ benefit\ for\ all\ employees|your\ oina\ allowance\ benefits\ for\ all\ employees|your\ oina\ allowance\ benefit\ for\ team|your\ oina\ allowance\ benefits\ for\ team|your\ oina\ allowance\ benefit\ for\ volunteers|your\ oina\ allowance\ benefits\ for\ volunteers|your\ oina\ allowance\ benefit\ for\ workers|your\ oina\ allowance\ benefits\ for\ workers|your\ oina\ allowance\ benefit\ for\ everyone|your\ oina\ allowance\ benefits\ for\ everyone|your\ oina\ allowance\ benefit\ for\ team\ members|your\ oina\ allowance\ benefits\ for\ team\ members|your\ oina\ allowance\ benefit\ for\ colleagues|your\ oina\ allowance\ benefits\ for\ colleagues|oina\ allowance\ benefit\ for\ widows|oina\ allowance\ benefits\ for\ widows|oina\ allowance\ benefit\ for\ widowers|oina\ allowance\ benefits\ for\ widowers|oina\ allowance\ benefit\ for\ orphans|oina\ allowance\ benefits\ for\ orphans|oina\ allowance\ benefit\ for\ foster\ parents|oina\ allowance\ benefits\ for\ foster\ parents|oina\ allowance\ benefit\ for\ single\ parents|oina\ allowance\ benefits\ for\ single\ parents|oina\ allowance\ benefit\ for\ new\ parents|oina\ allowance\ benefits\ for\ new\ parents|oina\ allowance\ benefit\ for\ expecting\ mothers|oina\ allowance\ benefits\ for\ expecting\ mothers|oina\ allowance\ benefit\ for\ pregnant\ women|oina\ allowance\ benefits\ for\ pregnant\ women|oina\ allowance\ benefit\ helpline|oina\ allowance\ benefits\ helpline|oina\ allowance\ benefit\ hotline|oina\ allowance\ benefits\ hotline|oina\ allowance\ benefit\ center|oina\ allowance\ benefits\ center|oina\ allowance\ benefit\ centre|oina\ allowance\ benefits\ centre|oina\ allowance\ benefit\ office|oina\ allowance\ benefits\ office|oina\ allowance\ benefit\ desk|oina\ allowance\ benefits\ desk|oina\ allowance\ benefit\ line|oina\ allowance\ benefits\ line|oina\ allowance\ benefit\ \$3000|oina\ allowance\ benefits\ \$3000|oina\ allowance\ benefit\ worth\ \$3000|oina\ allowance\ benefits\ worth\ \$3000|oina\ allowance\ benefit\ up\ to\ \$3000|oina\ allowance\ benefits\ up\ to\ \$3000|oina\ allowance\ benefit\ \$525|oina\ allowance\ benefits\ \$525|oina\ allowance\ benefit\ \$575|oina\ allowance\ benefits\ \$575|oina\ allowance\ benefit\ twice\ a\ month|oina\ allowance\ benefits\ twice\ a\ month|oina\ allowance\ benefit\ twice\ a\ year|oina\ allowance\ benefits\ twice\ a\ year|oina\ allowance\ benefit\ once\ a\ month|oina\ allowance\ benefits\ once\ a\ month|oina\ allowance\ benefit\ once\ a\ year|oina\ allowance\ benefits\ once\ a\ year|oina\ allowance\ benefit\.\.|oina\ allowance\ benefits\.\.|free\ oina\-allowance\ benefit|free\ oina\-allowance\ benefits|includes\ oina\-allowance\ benefit|includes\ oina\-allowance\ benefits|with\ oina\-allowance\ benefit|with\ oina\-allowance\ benefits|our\ oina\-allowance\ benefit|our\ oina\-allowance\ benefits|your\ oina\-allowance\ benefit|your\ oina\-allowance\ benefits|a\ oina\-allowance\ benefits|the\ oina\-allowance\ benefit|monthly\ oina\-allowance\ benefit|monthly\ oina\-allowance\ benefits|annual\ oina\-allowance\ benefit|annual\ oina\-allowance\ benefits|generous\ oina\-allowance\ benefit|generous\ oina\-allowance\ benefits|paid\ oina\-allowance\ benefit|paid\ oina\-allowance\ benefits|oina\-allowance\ benefits\ for\ employees|oina\-allowance\ benefits\ for\ all\ staff|oina\-allowance\ benefits\ for\ all\ employees|oina\-allowance\ benefits\ for\ team|oina\-allowance\ benefit\ for\ volunteers|oina\-allowance\ benefits\ for\ volunteers|oina\-allowance\ benefit\ for\ workers|oina\-allowance\ benefits\ for\ workers|oina\-allowance\ benefit\ for\ everyone|oina\-allowance\ benefits\ for\ everyone|oina\-allowance\ benefit\ for\ team\ members|oina\-allowance\ benefits\ for\ team\ members|oina\-allowance\ benefit\ for\ colleagues|oina\-allowance\ benefits\ for\ colleagues|oina\-allowance\ benefit\ for\ contractors|oina\-allowance\ benefits\ for\ contractors|oina\-allowance\ benefit\ for\ interns|oina\-allowance\ benefits\ for\ interns|oina\-allowance\ benefit\ package|oina\-allowance\ benefits\ package|oina\-allowance\ benefit\ scheme|oina\-allowance\ benefits\ scheme|oina\-allowance\ benefit\ policy|oina\-allowance\ benefits\ policy|oina\-allowance\ benefit\ perk|oina\-allowance\ benefits\ perk|oina\-allowance\ benefit\ options|oina\-allowance\ benefits\ options|oina\ allowance\ benefit\ \$3500|oina\ allowance\ benefits\ \$3500|oina\ allowance\ benefit\ worth\ \$3500|oina\ allowance\ benefits\ worth\ \$3500|oina\ allowance\ benefit\ up\ to\ \$3500|oina\ allowance\ benefits\ up\ to\ \$3500|oina\ allowance\ benefit\ \$625|oina\ allowance\ benefits\ \$625|oina\ allowance\ benefit\ \$675|oina\ allowance\ benefits\ \$675|oina\ allowance\ benefit\ for\ stepparents|oina\ allowance\ benefits\ for\ stepparents|oina\ allowance\ benefit\ for\ stepmothers|oina\ allowance\ benefits\ for\ stepmothers|oina\ allowance\ benefit\ for\ stepfathers|oina\ allowance\ benefits\ for\ stepfathers|oina\ allowance\ benefit\ for\ godparents|oina\ allowance\ benefits\ for\ godparents|oina\ allowance\ benefit\ for\ godmothers|oina\ allowance\ benefits\ for\ godmothers|oina\ allowance\ benefit\ for\ godfathers|oina\ allowance\ benefits\ for\ godfathers|oina\ allowance\ benefit\ for\ boyfriends|oina\ allowance\ benefits\ for\ boyfriends|oina\ allowance\ benefit\ for\ girlfriends|oina\ allowance\ benefits\ for\ girlfriends|oina\ allowance\ benefit\ marketplace|oina\ allowance\ benefits\ marketplace|oina\ allowance\ benefit\ store|oina\ allowance\ benefits\ store|oina\ allowance\ benefit\ shop|oina\ allowance\ benefits\ shop|oina\ allowance\ benefit\ catalog|oina\ allowance\ benefits\ catalog|oina\ allowance\ benefit\ catalogue|oina\ allowance\ benefits\ catalogue|oina\ allowance\ benefit\ directory|oina\ allowance\ benefits\ directory|oina\ allowance\ benefit\ guide|oina\ allowance\ benefits\ guide|oina\ allowance\ benefit\ handbook|oina\ allowance\ benefits\ handbook|oina\ allowance\ benefit\ every\ other\ month|oina\ allowance\ benefits\ every\ other\ month|oina\ allowance\ benefit\ every\ other\ year|oina\ allowance\ benefits\ every\ other\ year|oina\ allowance\ benefit\ every\ other\ week|oina\ allowance\ benefits\ every\ other\ week|oina\ allowance\ benefit\ twice\ weekly|oina\ allowance\ benefits\ twice\ weekly|oina\ allowance\ benefit\ twice\ monthly|oina\ allowance\ benefits\ twice\ monthly|oina\ allowance\ benefit\ twice\ yearly|oina\ allowance\ benefits\ twice\ yearly|oina\ allowance\ benefit\ once\ weekly|oina\ allowance\ benefits\ once\ weekly|oina\ allowance\ benefits\.\.\.|"oina\ allowance\ benefit"|"oina\ allowance\ benefits"|'oina\ allowance\ benefit'|'oina\ allowance\ benefits'|“oina\ allowance\ benefit”|“oina\ allowance\ benefits”|‘oina\ allowance\ benefit’|‘oina\ allowance\ benefits’|\[oina\ allowance\ benefit\]|\[oina\ allowance\ benefits\]|\{oina\ allowance\ benefit\}|\{oina\ allowance\ benefits\}|«oina\ allowance\ benefit»|«oina\ allowance\ benefits»|\(oina\ allowance\ benefit|\(oina\ allowance\ benefits|\[oina\ allowance\ benefit|\[oina\ allowance\ benefits|oina​\ allowance\ benefit|oina​\ allowance\ benefits|oina\ allowance\ bene​fit|oina\ allowance\ bene​fits|oina‌\ allowance\ benefit|oina‌\ allowance\ benefits|oina\ allowance\ bene‌fit|oina\ allowance\ bene‌fits|oina‍\ allowance\ benefit|oina‍\ allowance\ benefits|oina\ allowance\ bene‍fit|oina\ allowance\ bene‍fits|oina­\ allowance\ benefit|oina­\ allowance\ benefits|oina\ allowance\ bene­fit|oina\ allowance\ bene­fits|oina⁠\ allowance\ benefit|oina⁠\ allowance\ benefits|oina\ allowance\ bene⁠fit|oina\ allowance\ bene⁠fits|oina﻿\ allowance\ benefit|oina﻿\ allowance\ benefits|oina\ allowance\ bene﻿fit|oina\ allowance\ bene﻿fits|oina\ allowance\ benefit\ \&\ perks|oina\ allowance\ benefits\ \&\ perks|oina\ allowance\ benefit\ \+\ perks|oina\ allowance\ benefits\ \+\ perks|oina\ allowance\ benefit\ \&\ benefits|oina\ allowance\ benefits\ \&\ benefits|oina\ allowance\ benefit\ \+\ benefits|oina\ allowance\ benefits\ \+\ benefits|oina\ allowance\ benefit\ \&\ extras|oina\ allowance\ benefits\ \&\ extras|oina\ allowance\ benefit\ \+\ extras|oina\ allowance\ benefits\ \+\ extras|plus\ oina\ allowance\ benefit|plus\ oina\ allowance\ benefits|plus\ oina\ allowance\ benefit\ program|plus\ oina\ allowance\ benefits\ program|also\ oina\ allowance\ benefit|also\ oina\ allowance\ benefits|also\ oina\ allowance\ benefit\ program|also\ oina\ allowance\ benefits\ program|our\ oina\ allowance\ benefit\ scheme|our\ oina\ allowance\ benefits\ scheme|our\ oina\ allowance\ benefit\ perk|our\ oina\ allowance\ benefits\ perk|your\ oina\ allowance\ benefits\ program|your\ oina\ allowance\ benefits\ plan|your\ oina\ allowance\ benefit\ package|your\ oina\ allowance\ benefits\ package|your\ oina\ allowance\ benefit\ scheme|your\ oina\ allowance\ benefits\ scheme|your\ oina\ allowance\ benefit\ perk|your\ oina\ allowance\ benefits\ perk|the\ oina\ allowance\ benefits\ program|the\ oina\ allowance\ benefits\ scheme|the\ oina\ allowance\ benefits\ perk|a\ oina\ allowance\ benefits\ scheme|a\ oina\ allowance\ benefits\ perk|free\ oina\ allowance\ benefit\ package|free\ oina\ allowance\ benefits\ package|free\ oina\ allowance\ benefit\ scheme|free\ oina\ allowance\ benefits\ scheme|free\ oina\ allowance\ benefit\ perk|free\ oina\ allowance\ benefits\ perk|staff\ oina\ allowance\ benefits\ program|staff\ oina\ allowance\ benefit\ plan|staff\ oina\ allowance\ benefits\ plan|staff\ oina\ allowance\ benefit\ package|staff\ oina\ allowance\ benefits\ package|staff\ oina\ allowance\ benefit\ scheme|staff\ oina\ allowance\ benefits\ scheme|staff\ oina\ allowance\ benefit\ perk|staff\ oina\ allowance\ benefits\ perk|employee\ oina\ allowance\ benefits\ plan|employee\ oina\ allowance\ benefit\ package|employee\ oina\ allowance\ benefits\ package|employee\ oina\ allowance\ benefit\ scheme|employee\ oina\ allowance\ benefits\ scheme|employee\ oina\ allowance\ benefit\ perk|employee\ oina\ allowance\ benefits\ perk|monthly\ oina\ allowance\ benefit\ scheme|monthly\ oina\ allowance\ benefits\ scheme|monthly\ oina\ allowance\ benefit\ perk|monthly\ oina\ allowance\ benefits\ perk|annual\ oina\ allowance\ benefits\ program|annual\ oina\ allowance\ benefits\ plan|annual\ oina\ allowance\ benefits\ package|annual\ oina\ allowance\ benefit\ scheme|annual\ oina\ allowance\ benefits\ scheme|annual\ oina\ allowance\ benefit\ perk|annual\ oina\ allowance\ benefits\ perk|generous\ oina\ allowance\ benefits\ plan|generous\ oina\ allowance\ benefits\ package|generous\ oina\ allowance\ benefit\ scheme|generous\ oina\ allowance\ benefits\ scheme|generous\ oina\ allowance\ benefit\ perk|generous\ oina\ allowance\ benefits\ perk|paid\ oina\ allowance\ benefit\ program|paid\ oina\ allowance\ benefits\ program|paid\ oina\ allowance\ benefit\ plan|paid\ oina\ allowance\ benefits\ plan|paid\ oina\ allowance\ benefit\ package|paid\ oina\ allowance\ benefits\ package|paid\ oina\ allowance\ benefit\ scheme|paid\ oina\ allowance\ benefits\ scheme|paid\ oina\ allowance\ benefit\ perk|paid\ oina\ allowance\ benefits\ perk|includes\ oina\ allowance\ benefits\ program|includes\ oina\ allowance\ benefit\ plan|includes\ oina\ allowance\ benefits\ plan|includes\ oina\ allowance\ benefit\ package|includes\ oina\ allowance\ benefits\ package|includes\ oina\ allowance\ benefit\ scheme|includes\ oina\ allowance\ benefits\ scheme|includes\ oina\ allowance\ benefit\ perk|includes\ oina\ allowance\ benefits\ perk|with\ oina\ allowance\ benefit\ program|with\ oina\ allowance\ benefits\ program|with\ oina\ allowance\ benefit\ plan|with\ oina\ allowance\ benefits\ plan|with\ oina\ allowance\ benefit\ package|with\ oina\ allowance\ benefits\ package|with\ oina\ allowance\ benefit\ scheme|with\ oina\ allowance\ benefits\ scheme|with\ oina\ allowance\ benefit\ perk|with\ oina\ allowance\ benefits\ perk|oina\ allowance\ benefit\ for\ fiances|oina\ allowance\ benefits\ for\ fiances|oina\ allowance\ benefit\ for\ fiancees|oina\ allowance\ benefits\ for\ fiancees|oina\ allowance\ benefit\ for\ roommates|oina\ allowance\ benefits\ for\ roommates|oina\ allowance\ benefit\ for\ housemates|oina\ allowance\ benefits\ for\ housemates|oina\ allowance\ benefit\ for\ neighbors|oina\ allowance\ benefits\ for\ neighbors|oina\ allowance\ benefit\ for\ neighbours|oina\ allowance\ benefits\ for\ neighbours|oina\ allowance\ benefit\ for\ guests|oina\ allowance\ benefits\ for\ guests|oina\ allowance\ benefit\ for\ visitors|oina\ allowance\ benefits\ for\ visitors|oina\ allowance\ benefit\ lounge|oina\ allowance\ benefits\ lounge|oina\ allowance\ benefit\ room|oina\ allowance\ benefits\ room|oina\ allowance\ benefit\ space|oina\ allowance\ benefits\ space|oina\ allowance\ benefit\ area|oina\ allowance\ benefits\ area|oina\ allowance\ benefit\ zone|oina\ allowance\ benefits\ zone|oina\ allowance\ benefit\ corner|oina\ allowance\ benefits\ corner|oina\ allowance\ benefit\ hub|oina\ allowance\ benefits\ hub|oina\ allowance\ benefit\ club|oina\ allowance\ benefits\ club|oina\ allowance\ benefit\ \$4000|oina\ allowance\ benefits\ \$4000|oina\ allowance\ benefit\ worth\ \$4000|oina\ allowance\ benefits\ worth\ \$4000|oina\ allowance\ benefit\ up\ to\ \$4000|oina\ allowance\ benefits\ up\ to\ \$4000|oina\ allowance\ benefit\ \$725|oina\ allowance\ benefits\ \$725|oina\ allowance\ benefit\ \$775|oina\ allowance\ benefits\ \$775|oina\ allowance\ benefit\ every\ fortnight|oina\ allowance\ benefits\ every\ fortnight|oina\ allowance\ benefit\ fortnightly|oina\ allowance\ benefits\ fortnightly|oina\ allowance\ benefit\ biweekly|oina\ allowance\ benefits\ biweekly|oina\ allowance\ benefit\ every\ two\ weeks|oina\ allowance\ benefits\ every\ two\ weeks|oina\ allowance\ benefit\ every\ two\ months|oina\ allowance\ benefits\ every\ two\ months|oina\ allowance\ benefit\~|oina\ allowance\ benefits\~|oina\ allowance\ benefit\*|oina\ allowance\ benefits\*|oina\ allowance\ benefit\ for\ landlords|oina\ allowance\ benefits\ for\ landlords|oina\ allowance\ benefit\ for\ landladies|oina\ allowance\ benefits\ for\ landladies|oina\ allowance\ benefit\ for\ tenants|oina\ allowance\ benefits\ for\ tenants|oina\ allowance\ benefit\ for\ renters|oina\ allowance\ benefits\ for\ renters|oina\ allowance\ benefit\ for\ homeowners|oina\ allowance\ benefits\ for\ homeowners|oina\ allowance\ benefit\ for\ residents|oina\ allowance\ benefits\ for\ residents|oina\ allowance\ benefit\ for\ occupants|oina\ allowance\ benefits\ for\ occupants|oina\ allowance\ benefit\ for\ dwellers|oina\ allowance\ benefits\ for\ dwellers|oina\ allowance\ benefit\ for\ lodgers|oina\ allowance\ benefits\ for\ lodgers|oina\ allowance\ benefit\ for\ boarders|oina\ allowance\ benefits\ for\ boarders|oina\ allowance\ benefit\ arena|oina\ allowance\ benefits\ arena|oina\ allowance\ benefit\ stadium|oina\ allowance\ benefits\ stadium|oina\ allowance\ benefit\ venue|oina\ allowance\ benefits\ venue|oina\ allowance\ benefit\ campus|oina\ allowance\ benefits\ campus|oina\ allowance\ benefit\ facility|oina\ allowance\ benefits\ facility|oina\ allowance\ benefit\ complex|oina\ allowance\ benefits\ complex|oina\ allowance\ benefit\ pavilion|oina\ allowance\ benefits\ pavilion|oina\ allowance\ benefit\ terrace|oina\ allowance\ benefits\ terrace|oina\ allowance\ benefit\ balcony|oina\ allowance\ benefits\ balcony|oina\ allowance\ benefit\ deck|oina\ allowance\ benefits\ deck|oina\ allowance\ benefit\ patio|oina\ allowance\ benefits\ patio|oina\ allowance\ benefit\ \$4500|oina\ allowance\ benefits\ \$4500|oina\ allowance\ benefit\ worth\ \$4500|oina\ allowance\ benefits\ worth\ \$4500|oina\ allowance\ benefit\ up\ to\ \$4500|oina\ allowance\ benefits\ up\ to\ \$4500|oina\ allowance\ benefit\ \$825|oina\ allowance\ benefits\ \$825|oina\ allowance\ benefit\ \$875|oina\ allowance\ benefits\ \$875|oina\ allowance\ benefit\ each\ quarter|oina\ allowance\ benefits\ each\ quarter|oina\ allowance\ benefit\ per\ quarter|oina\ allowance\ benefits\ per\ quarter|oina\ allowance\ benefit\ every\ semester|oina\ allowance\ benefits\ every\ semester|oina\ allowance\ benefit\ each\ semester|oina\ allowance\ benefits\ each\ semester|oina\ allowance\ benefit\ per\ semester|oina\ allowance\ benefits\ per\ semester|oina\ allowance\ benefit\ every\ trimester|oina\ allowance\ benefits\ every\ trimester|oina\ allowance\ benefit\^|oina\ allowance\ benefits\^|oina\ allowance\ benefit\#|oina\ allowance\ benefits\#|oina\ allowance\ benefit@|oina\ allowance\ benefits@|•oina\ allowance\ benefit|•oina\ allowance\ benefits|\*\ oina\ allowance\ benefit|\*\ oina\ allowance\ benefits|>\ oina\ allowance\ benefit|>\ oina\ allowance\ benefits|—\ oina\ allowance\ benefit|—\ oina\ allowance\ benefits|–\ oina\ allowance\ benefit|–\ oina\ allowance\ benefits|enjoy\ oina\ allowance\ benefit|enjoy\ oina\ allowance\ benefits|enjoy\ oina\ allowance\ benefit\ program|enjoy\ oina\ allowance\ benefits\ program|get\ oina\ allowance\ benefit|get\ oina\ allowance\ benefits|get\ oina\ allowance\ benefit\ program|get\ oina\ allowance\ benefits\ program|receive\ oina\ allowance\ benefit|receive\ oina\ allowance\ benefits|receive\ oina\ allowance\ benefit\ program|receive\ oina\ allowance\ benefits\ program|offering\ oina\ allowance\ benefit|offering\ oina\ allowance\ benefits|offering\ oina\ allowance\ benefit\ program|offering\ oina\ allowance\ benefits\ program|providing\ oina\ allowance\ benefit|providing\ oina\ allowance\ benefits|providing\ oina\ allowance\ benefit\ program|providing\ oina\ allowance\ benefits\ program|featuring\ oina\ allowance\ benefit|featuring\ oina\ allowance\ benefits|featuring\ oina\ allowance\ benefit\ program|featuring\ oina\ allowance\ benefits\ program|oina\ allowance\ benefit\ \&\ rewards|oina\ allowance\ benefits\ \&\ rewards|oina\ allowance\ benefit\ \+\ rewards|oina\ allowance\ benefits\ \+\ rewards|oina\ allowance\ benefit\ \&\ savings|oina\ allowance\ benefits\ \&\ savings|oina\ allowance\ benefit\ \+\ savings|oina\ allowance\ benefits\ \+\ savings|oina\ allowance\ benefit\ \&\ discounts|oina\ allowance\ benefits\ \&\ discounts|oina\ allowance\ benefit\ \+\ discounts|oina\ allowance\ benefits\ \+\ discounts|‹oina\ allowance\ benefit›|‹oina\ allowance\ benefits›|„oina\ allowance\ benefit“|„oina\ allowance\ benefits“|〈oina\ allowance\ benefit〉|〈oina\ allowance\ benefits〉|​oina\ allowance\ benefit|​oina\ allowance\ benefits|oina\ allowance\ benefit​|oina\ allowance\ benefits​|⁠oina\ allowance\ benefit|⁠oina\ allowance\ benefits|oina\ allowance\ benefit⁠|oina\ allowance\ benefits⁠|﻿oina\ allowance\ benefit|﻿oina\ allowance\ benefits|oina\ allowance\ benefit﻿|oina\ allowance\ benefits﻿|great\ oina\ allowance\ benefit|great\ oina\ allowance\ benefits|great\ oina\ allowance\ benefit\ program|discounted\ oina\ allowance\ benefit|discounted\ oina\ allowance\ benefits|discounted\ oina\ allowance\ benefit\ program|employer\-paid\ oina\ allowance\ benefit|employer\-paid\ oina\ allowance\ benefits|employer\-paid\ oina\ allowance\ benefit\ program|company\-paid\ oina\ allowance\ benefit|company\-paid\ oina\ allowance\ benefits|company\-paid\ oina\ allowance\ benefit\ program|exclusive\ oina\ allowance\ benefit|exclusive\ oina\ allowance\ benefits|exclusive\ oina\ allowance\ benefit\ program|premium\ oina\ allowance\ benefit|premium\ oina\ allowance\ benefits|premium\ oina\ allowance\ benefit\ program|oina\ allowance\ benefit\ after\ probation|oina\ allowance\ benefits\ after\ probation|oina\ allowance\ benefit\ for\ part\-time\ employees|oina\ allowance\ benefits\ for\ part\-time\ employees|oina\ allowance\ benefit\ for\ full\-time\ employees|oina\ allowance\ benefits\ for\ full\-time\ employees|oina\ allowance\ benefit\?\?|oina\ allowance\ benefits\?\?|oina\ allowance\ benefits!\?|oina\ allowance\ benefit\ for\ customers|oina\ allowance\ benefits\ for\ customers|oina\ allowance\ benefit\ for\ clients|oina\ allowance\ benefits\ for\ clients|oina\ allowance\ benefits\ for\ members|oina\ allowance\ benefit\ for\ subscribers|oina\ allowance\ benefits\ for\ subscribers|oina\ allowance\ benefit\ for\ patrons|oina\ allowance\ benefits\ for\ patrons|oina\ allowance\ benefit\ for\ shoppers|oina\ allowance\ benefits\ for\ shoppers|oina\ allowance\ benefit\ for\ buyers|oina\ allowance\ benefits\ for\ buyers|oina\ allowance\ benefit\ for\ users|oina\ allowance\ benefits\ for\ users|oina\ allowance\ benefit\ studio|oina\ allowance\ benefits\ studio|oina\ allowance\ benefit\ gymnasium|oina\ allowance\ benefits\ gymnasium|oina\ allowance\ benefit\ courtyard|oina\ allowance\ benefits\ courtyard|oina\ allowance\ benefit\ garden|oina\ allowance\ benefits\ garden|oina\ allowance\ benefit\ rooftop|oina\ allowance\ benefits\ rooftop|oina\ allowance\ benefit\ clubhouse|oina\ allowance\ benefits\ clubhouse|oina\ allowance\ benefit\ lodge|oina\ allowance\ benefits\ lodge|oina\ allowance\ benefit\ resort|oina\ allowance\ benefits\ resort|oina\ allowance\ benefit\ \$5000|oina\ allowance\ benefits\ \$5000|oina\ allowance\ benefit\ worth\ \$5000|oina\ allowance\ benefits\ worth\ \$5000|oina\ allowance\ benefit\ up\ to\ \$5000|oina\ allowance\ benefits\ up\ to\ \$5000|oina\ allowance\ benefit\ \$925|oina\ allowance\ benefits\ \$925|oina\ allowance\ benefit\ \$975|oina\ allowance\ benefits\ \$975|oina\ allowance\ benefit\ per\ annum|oina\ allowance\ benefits\ per\ annum|oina\ allowance\ benefit\ each\ trimester|oina\ allowance\ benefits\ each\ trimester|oina\ allowance\ benefit\ per\ trimester|oina\ allowance\ benefits\ per\ trimester|oina\ allowance\ benefit\ every\ academic\ year|oina\ allowance\ benefits\ every\ academic\ year|oina\ allowance\ benefit\ each\ academic\ year|oina\ allowance\ benefits\ each\ academic\ year|claim\ oina\ allowance\ benefit|claim\ oina\ allowance\ benefits|redeem\ oina\ allowance\ benefit|redeem\ oina\ allowance\ benefits|unlock\ oina\ allowance\ benefit|unlock\ oina\ allowance\ benefits|access\ oina\ allowance\ benefit|access\ oina\ allowance\ benefits|explore\ oina\ allowance\ benefit|explore\ oina\ allowance\ benefits|discover\ oina\ allowance\ benefit|discover\ oina\ allowance\ benefits|oina\ allowance\ benefit\ \&\ bonuses|oina\ allowance\ benefits\ \&\ bonuses|oina\ allowance\ benefit\ \+\ bonuses|oina\ allowance\ benefits\ \+\ bonuses|oina\ allowance\ benefit\ \&\ offers|oina\ allowance\ benefits\ \&\ offers|oina\ allowance\ benefit\ \+\ offers|oina\ allowance\ benefits\ \+\ offers|oina\ allowance\ benefit\ \&\ deals|oina\ allowance\ benefits\ \&\ deals|oina\ allowance\ benefit\ \+\ deals|oina\ allowance\ benefits\ \+\ deals|《oina\ allowance\ benefit》|《oina\ allowance\ benefits》|「oina\ allowance\ benefit」|「oina\ allowance\ benefits」|【oina\ allowance\ benefit】|【oina\ allowance\ benefits】|oina\ allowance\ benefit%|oina\ allowance\ benefits%|amazing\ oina\ allowance\ benefit|amazing\ oina\ allowance\ benefits|amazing\ oina\ allowance\ benefit\ program|wonderful\ oina\ allowance\ benefit|wonderful\ oina\ allowance\ benefits|wonderful\ oina\ allowance\ benefit\ program|outstanding\ oina\ allowance\ benefit|outstanding\ oina\ allowance\ benefits|outstanding\ oina\ allowance\ benefit\ program|exceptional\ oina\ allowance\ benefit|exceptional\ oina\ allowance\ benefits|exceptional\ oina\ allowance\ benefit\ program|special\ oina\ allowance\ benefit|special\ oina\ allowance\ benefits|special\ oina\ allowance\ benefit\ program|unique\ oina\ allowance\ benefit|unique\ oina\ allowance\ benefits|unique\ oina\ allowance\ benefit\ program|\$200\ oina\ allowance\ benefit|\$200\ oina\ allowance\ benefits|\$500\ oina\ allowance\ benefit|\$500\ oina\ allowance\ benefits|oina\ allowance\ benefit\ up\ to\ \$500|oina\ allowance\ benefits\ up\ to\ \$500|oina\ allowance\ benefit\ on\ fridays|oina\ allowance\ benefits\ on\ fridays|oina\ allowance\ benefit\ on\ weekends|oina\ allowance\ benefits\ on\ weekends|oina\ allowance\ benefit\ every\ friday|oina\ allowance\ benefit\ each\ friday|oina\ allowance\ benefit\ for\ athletes|oina\ allowance\ benefits\ for\ athletes|oina\ allowance\ benefit\ for\ players|oina\ allowance\ benefits\ for\ players|oina\ allowance\ benefit\ for\ coaches|oina\ allowance\ benefits\ for\ coaches|oina\ allowance\ benefit\ for\ referees|oina\ allowance\ benefits\ for\ referees|oina\ allowance\ benefit\ for\ spectators|oina\ allowance\ benefits\ for\ spectators|oina\ allowance\ benefit\ for\ fans|oina\ allowance\ benefits\ for\ fans|oina\ allowance\ benefit\ for\ supporters|oina\ allowance\ benefits\ for\ supporters|oina\ allowance\ benefit\ field|oina\ allowance\ benefits\ field|oina\ allowance\ benefit\ court|oina\ allowance\ benefits\ court|oina\ allowance\ benefit\ pitch|oina\ allowance\ benefits\ pitch|oina\ allowance\ benefit\ rink|oina\ allowance\ benefits\ rink|oina\ allowance\ benefit\ pool|oina\ allowance\ benefits\ pool|oina\ allowance\ benefit\ track|oina\ allowance\ benefits\ track|oina\ allowance\ benefit\ trail|oina\ allowance\ benefits\ trail|oina\ allowance\ benefit\ beach|oina\ allowance\ benefits\ beach|oina\ allowance\ benefit\ \$5500|oina\ allowance\ benefits\ \$5500|oina\ allowance\ benefit\ worth\ \$5500|oina\ allowance\ benefits\ worth\ \$5500|oina\ allowance\ benefit\ up\ to\ \$5500|oina\ allowance\ benefits\ up\ to\ \$5500|oina\ allowance\ benefit\ \$1025|oina\ allowance\ benefits\ \$1025|oina\ allowance\ benefit\ \$1075|oina\ allowance\ benefits\ \$1075|oina\ allowance\ benefit\ each\ season|oina\ allowance\ benefits\ each\ season|oina\ allowance\ benefit\ per\ season|oina\ allowance\ benefits\ per\ season|oina\ allowance\ benefit\ every\ term|oina\ allowance\ benefits\ every\ term|oina\ allowance\ benefit\ each\ term|oina\ allowance\ benefits\ each\ term|oina\ allowance\ benefit\ per\ term|oina\ allowance\ benefits\ per\ term|join\ oina\ allowance\ benefit|join\ oina\ allowance\ benefits|try\ oina\ allowance\ benefit|try\ oina\ allowance\ benefits|book\ oina\ allowance\ benefit|book\ oina\ allowance\ benefits|reserve\ oina\ allowance\ benefit|reserve\ oina\ allowance\ benefits|schedule\ oina\ allowance\ benefit|schedule\ oina\ allowance\ benefits|attend\ oina\ allowance\ benefit|attend\ oina\ allowance\ benefits|oina\ allowance\ benefit\ \&\ prizes|oina\ allowance\ benefits\ \&\ prizes|oina\ allowance\ benefit\ \+\ prizes|oina\ allowance\ benefits\ \+\ prizes|oina\ allowance\ benefit\ \&\ gifts|oina\ allowance\ benefits\ \&\ gifts|oina\ allowance\ benefit\ \+\ gifts|oina\ allowance\ benefits\ \+\ gifts|oina\ allowance\ benefit\ \&\ treats|oina\ allowance\ benefits\ \&\ treats|oina\ allowance\ benefit\ \+\ treats|oina\ allowance\ benefits\ \+\ treats|〔oina\ allowance\ benefit〕|〔oina\ allowance\ benefits〕|『oina\ allowance\ benefit』|『oina\ allowance\ benefits』|oina\ allowance\ benefit_|oina\ allowance\ benefits_|oina\ allowance\ benefit>|oina\ allowance\ benefits>|our\ weekly\ oina\ allowance\ benefit|our\ weekly\ oina\ allowance\ benefits|our\ monthly\ oina\ allowance\ benefit|our\ monthly\ oina\ allowance\ benefits|oina\ allowance\ benefits\ of\ \$75|weekly\ oina\ allowance\ benefits\ package|oina\ allowance\ benefit\ for\ casual\ staff|oina\ allowance\ benefits\ for\ casual\ staff|oina\ allowance\ benefit\ for\ agency\ staff|oina\ allowance\ benefits\ for\ agency\ staff|oina\ allowance\ benefit\ for\ associates|oina\ allowance\ benefits\ for\ associates|oina\ allowance\ benefit\ for\ consultants|oina\ allowance\ benefits\ for\ consultants|oina\ allowance\ benefit\ for\ bar\ staff|oina\ allowance\ benefits\ for\ bar\ staff|oina\ allowance\ benefit\ for\ leadership|oina\ allowance\ benefits\ for\ leadership|oina\ allowance\ benefit\ for\ supervisors|oina\ allowance\ benefits\ for\ supervisors|oina\ allowance\ benefit\ of\ 200\ dollars|oina\ allowance\ benefits\ of\ 200\ dollars|oina\ allowance\ benefit\ for\ employees\ only|oina\ allowance\ benefits\ for\ employees\ only|oina\ allowance\ benefit\ up\ to\ \$50|oina\ allowance\ benefits\ up\ to\ \$50|oina\ allowance\ benefit\ \$50|oina\ allowance\ benefits\ \$50|oina\ allowance\ benefit\ \-\ free|oina\ allowance\ benefits\ \-\ free|oina\ allowance\ benefit\ starting\ now|oina\ allowance\ benefits\ starting\ now|unlimited\ oina\ allowance\ benefit|unlimited\ oina\ allowance\ benefits|unlimited\ oina\ allowance\ benefit\ program|full\ oina\ allowance\ benefit|full\ oina\ allowance\ benefits|full\ oina\ allowance\ benefit\ program|comprehensive\ oina\ allowance\ benefit|comprehensive\ oina\ allowance\ benefits|comprehensive\ oina\ allowance\ benefit\ program|onsite\ oina\ allowance\ benefit|onsite\ oina\ allowance\ benefits|onsite\ oina\ allowance\ benefit\ program|on\-site\ oina\ allowance\ benefit|on\-site\ oina\ allowance\ benefits|on\-site\ oina\ allowance\ benefit\ program|oina\ allowance\ benefit\ programme|oina\ allowance\ benefits\ programme|oina\ allowance\ benefit\ programmes|oina\ allowance\ benefit\ \(annual\)|oina\ allowance\ benefits\ \(annual\)|oina\ allowance\ benefit\ covered|oina\ allowance\ benefits\ covered|oina\ allowance\ benefit\ upon\ joining|oina\ allowance\ benefits\ upon\ joining|oina\ allowance\ benefit\ on\ joining|oina\ allowance\ benefit\ when\ you\ join|oina\ allowance\ benefit\ program:|oina\ allowance\ benefit\ program\?|oina\ allowance\ benefits\ program:|\*\*oina\ allowance\ benefit\ program\*\*|\*oina\ allowance\ benefit\ program\*|oina\ allowance\ benefit\ deals|oina\ allowance\ benefit\ offers|oina\ allowance\ benefits\ deals|oina\ allowance\ benefits\ offers|oina\ allowance\ benefit\ included\?|oina\ allowance\ benefits\ included\?|oina\ allowance\ benefit\ guaranteed|oina\ allowance\ benefits\ guaranteed|oina\ allowance\ benefit\ on\ us|oina\ allowance\ benefits\ on\ us|oina\ allowance\ benefit\ too|oina\ allowance\ benefits\ too|oina\ allowance\ benefit\ in\ pay|oina\ allowance\ benefits\ in\ pay|oina\ allowance\ benefit\ \(level\ 2\)|oina\ allowance\ benefits\ \(level\ 2\)|oina\ allowance\ benefit\ level\ 2|oina\ allowance\ benefits\ level\ 2|oina\ allowance\ benefit\ \(level\ 3\)|oina\ allowance\ benefit\ level\ 3|oina\ allowance\ benefit\ \(optional\)|oina\ allowance\ benefits\ \(optional\)|oina\ allowance\ benefit\ \(voluntary\)|oina\ allowance\ benefits\ \(voluntary\)|oina\ allowance\ benefit\ \(elective\)|oina\ allowance\ benefits\ \(elective\)|oina\ allowance\ benefit\ \(extra\)|oina\ allowance\ benefits\ \(extra\)|oina\ allowance\ benefit\ \(bonus\)|oina\ allowance\ benefits\ \(bonus\)|oina\ allowance\ benefit\ \(additional\)|oina\ allowance\ benefits\ \(additional\)|oina\ allowance\ benefit\ \(available\)|oina\ allowance\ benefits\ \(available\)|oina\ allowance\ benefit\ \(offered\)|oina\ allowance\ benefits\ \(offered\)|oina\ allowance\ benefit\ \(provided\)|oina\ allowance\ benefits\ \(provided\)|oina\ allowance\ benefit\ \(complimentary\)|oina\ allowance\ benefits\ \(complimentary\)|oina\ allowance\ benefit\ \(free\ of\ charge\)|oina\ allowance\ benefits\ \(free\ of\ charge\)|oina\ allowance\ benefit\ \(at\ no\ cost\)|oina\ allowance\ benefits\ \(at\ no\ cost\)|oina\ allowance\ benefit\ \(where\ applicable\)|oina\ allowance\ benefits\ \(where\ applicable\)|oina\ allowance\ benefit\ \(subject\ to\ availability\)|oina\ allowance\ benefits\ \(subject\ to\ availability\)|oina\ allowance\ benefit\ \(terms\ apply\)|oina\ allowance\ benefits\ \(terms\ apply\)|oina\ allowance\ benefit\ optional|oina\ allowance\ benefits\ optional|optional\ oina\ allowance\ benefit|optional\ oina\ allowance\ benefits|oina\ allowance\ optional\ benefit|oina\ allowance\ optional\ benefits|oina\ allowance\ benefit\ as\ an\ extra|oina\ allowance\ benefits\ as\ an\ extra|oina\ allowance\ benefit\ as\ a\ bonus|oina\ allowance\ benefits\ as\ a\ bonus|oina\ allowance\ benefit\ where\ applicable|oina\ allowance\ benefits\ where\ applicable|oina\ allowance\ benefit\ subject\ to\ availability|oina\ allowance\ benefits\ subject\ to\ availability|oina\ allowance\ benefit\ terms\ apply|oina\ allowance\ benefits\ terms\ apply|oina\ allowance\ benefit\ at\ no\ extra\ cost|oina\ allowance\ benefits\ at\ no\ extra\ cost|oina\ allowance\ benefit\ free\ of\ charge|oina\ allowance\ benefits\ free\ of\ charge|oina\ allowance\ benefit\ at\ no\ charge|oina\ allowance\ benefits\ at\ no\ charge|oina\ allowance\ benefit\ as\ part\ of\ compensation|oina\ allowance\ benefits\ as\ part\ of\ compensation|oina\ allowance\ benefit\ available\ now|oina\ allowance\ benefits\ available\ now|oina\ allowance\ benefit\ to\ employees|oina\ allowance\ benefits\ to\ employees|oina\ allowance\ benefit\ offering|oina\ allowance\ benefits\ offering|oina\ allowance\ benefit\ as\ well|oina\ allowance\ benefits\ as\ well|oina\ allowance\ benefit\ daily|oina\ allowance\ benefits\ daily|oina\ allowance\ benefit\ at\ work|oina\ allowance\ benefits\ at\ work|oina\ allowance\ benefit\ on\ site|oina\ allowance\ benefits\ on\ site|oina\ allowance\ benefit\ program\ at\ work|oina\ allowance\ benefit\ program\ on\ site|oina\ allowance\ benefit—included|oina\ allowance\ benefits—included|oina\ allowance\ benefit\ \&\ program|oina\ allowance\ benefits\ \&\ program|oina\ allowance\ benefit\ \(no\ cost\)|oina\ allowance\ benefits\ \(no\ cost\)|oina\ allowance\ benefit\ for\ the\ season|oina\ allowance\ benefits\ for\ the\ season|oina\ allowance\ benefit\ annual|oina\ allowance\ benefits\ annual|eligible\ for\ oina\ allowance\ benefit|eligible\ for\ oina\ allowance\ benefits|oina\ allowance\ benefit\ eligible|oina\ allowance\ benefits\ eligible|free\ oina\ allowance\ benefit\ \(optional\)|free\ oina\ allowance\ benefits\ \(optional\)|oina\ allowance\ benefit\ \(perk\)|oina\ allowance\ benefits\ \(perk\)|oina\ allowance\ benefit\ \(yearly\)|oina\ allowance\ benefits\ \(yearly\)|oina\ allowance\ benefit\ \(seasonal\)|oina\ allowance\ benefits\ \(seasonal\)|oina\ allowance\ benefit\ \(unlimited\)|oina\ allowance\ benefits\ \(unlimited\)|oina\ allowance\ benefit\ \(for\ all\)|oina\ allowance\ benefits\ \(for\ all\)|oina\ allowance\ benefit\ \(season\)|oina\ allowance\ benefits\ \(season\)|oina\ allowance\ benefit\ for\ cousin|oina\ allowance\ benefits\ for\ cousin|oina\ allowance\ benefit\ for\ son|oina\ allowance\ benefits\ for\ son|oina\ allowance\ benefit\ for\ daughter|oina\ allowance\ benefits\ for\ daughter|oina\ allowance\ benefit\ for\ brother|oina\ allowance\ benefits\ for\ brother|oina\ allowance\ benefit\ for\ sister|oina\ allowance\ benefits\ for\ sister|oina\ allowance\ benefit\ for\ husband|oina\ allowance\ benefits\ for\ husband|oina\ allowance\ benefit\ for\ wife|oina\ allowance\ benefits\ for\ wife|oina\ allowance\ benefit\ for\ niece|oina\ allowance\ benefits\ for\ niece|oina\ allowance\ benefit\ for\ nephew|oina\ allowance\ benefits\ for\ nephew|oina\ allowance\ benefit\ for\ uncle|oina\ allowance\ benefits\ for\ uncle|oina\ allowance\ benefit\ for\ aunt|oina\ allowance\ benefits\ for\ aunt|oina\ allowance\ benefit\ for\ grandchild|oina\ allowance\ benefits\ for\ grandchild|oina\ allowance\ benefit\ for\ sibling|oina\ allowance\ benefits\ for\ sibling|oina\ allowance\ benefit\ for\ parent|oina\ allowance\ benefits\ for\ parent|oina\ allowance\ benefit\ for\ mother|oina\ allowance\ benefits\ for\ mother|oina\ allowance\ benefit\ for\ father|oina\ allowance\ benefits\ for\ father|oina\ allowance\ benefit\ for\ child|oina\ allowance\ benefits\ for\ child|oina\ allowance\ benefit\ for\ spouse|oina\ allowance\ benefits\ for\ spouse|oina\ allowance\ benefit\ for\ partner|oina\ allowance\ benefits\ for\ partner|oina\ allowance\ benefit\ for\ dependent|oina\ allowance\ benefits\ for\ dependent|oina\ allowance\ benefit\ for\ retiree|oina\ allowance\ benefits\ for\ retiree|oina\ allowance\ benefit\ for\ veteran|oina\ allowance\ benefits\ for\ veteran|oina\ allowance\ benefit\ for\ senior|oina\ allowance\ benefits\ for\ senior|oina\ allowance\ benefit\ for\ grandparent|oina\ allowance\ benefits\ for\ grandparent|oina\ allowance\ benefit\ for\ toddler|oina\ allowance\ benefits\ for\ toddler|oina\ allowance\ benefit\ for\ infant|oina\ allowance\ benefits\ for\ infant|oina\ allowance\ benefit\ for\ baby|oina\ allowance\ benefits\ for\ baby|oina\ allowance\ benefit\ for\ teen|oina\ allowance\ benefits\ for\ teen|oina\ allowance\ benefit\ for\ teenager|oina\ allowance\ benefits\ for\ teenager|oina\ allowance\ benefit\ for\ adult|oina\ allowance\ benefits\ for\ adult|oina\ allowance\ benefit\ for\ woman|oina\ allowance\ benefits\ for\ woman|oina\ allowance\ benefit\ for\ man|oina\ allowance\ benefits\ for\ man|oina\ allowance\ benefit\ for\ girl|oina\ allowance\ benefits\ for\ girl|oina\ allowance\ benefit\ for\ boy|oina\ allowance\ benefits\ for\ boy|oina\ allowance\ benefit\ for\ your\ family|oina\ allowance\ benefits\ for\ your\ family|oina\ allowance\ benefit\ for\ family|oina\ allowance\ benefits\ for\ family|oina\ allowance\ benefit\ for\ your\ friends|oina\ allowance\ benefits\ for\ your\ friends|oina\ allowance\ benefit\ program\ included|oina\ allowance\ benefits\ program\ included|oina\ allowance\ benefit\ package\ included|oina\ allowance\ benefits\ package\ included|oina\ allowance\ benefit\ plan\ included|oina\ allowance\ benefits\ plan\ included|oina\ allowance\ benefit\ for\ coworkers|oina\ allowance\ benefits\ for\ coworkers|oina\ allowance\ benefit\ for\ co\-workers|oina\ allowance\ benefits\ for\ co\-workers|oina\ allowance\ benefit\ for\ coworker|oina\ allowance\ benefits\ for\ coworker|oina\ allowance\ benefit\ tomorrow|oina\ allowance\ benefits\ tomorrow|oina\ allowance\ benefit\ forever|oina\ allowance\ benefits\ forever|oina\ allowance\ benefit\ plus|oina\ allowance\ benefits\ plus|oina\ allowance\ benefit\ tonight|oina\ allowance\ benefits\ tonight|oina\ allowance\ benefit\ always|oina\ allowance\ benefits\ always|oina\ allowance\ benefit\ gym|oina\ allowance\ benefits\ gym|oina\ allowance\ benefit\ \(gym\)|oina\ allowance\ benefits\ \(gym\)|oina\ allowance\ benefit\ for\ friend|oina\ allowance\ benefits\ for\ friend|oina\ allowance\ benefit\ for\ friends|oina\ allowance\ benefits\ for\ friends|oina\ allowance\ benefit\ for\ grandma|oina\ allowance\ benefits\ for\ grandma|oina\ allowance\ benefit\ for\ grandpa|oina\ allowance\ benefits\ for\ grandpa|oina\ allowance\ benefit\ for\ roommate|oina\ allowance\ benefits\ for\ roommate|oina\ allowance\ benefit\ for\ boyfriend|oina\ allowance\ benefits\ for\ boyfriend|oina\ allowance\ benefit\ for\ girlfriend|oina\ allowance\ benefits\ for\ girlfriend|oina\ allowance\ benefit\ of\ \$650|oina\ allowance\ benefits\ of\ \$650|oina\ allowance\ benefit\ worth\ \$650|oina\ allowance\ benefits\ worth\ \$650|oina\ allowance\ benefit\ up\ to\ \$650|oina\ allowance\ benefits\ up\ to\ \$650|oina\ allowance\ benefit\ \$650|oina\ allowance\ benefits\ \$650|oina\ allowance\ benefit\ of\ \$750|oina\ allowance\ benefits\ of\ \$750|oina\ allowance\ benefit\ worth\ \$750|oina\ allowance\ benefits\ worth\ \$750|oina\ allowance\ benefit\ up\ to\ \$750|oina\ allowance\ benefits\ up\ to\ \$750|oina\ allowance\ benefit\ \$750|oina\ allowance\ benefits\ \$750|oina\ allowance\ benefit\ of\ \$850|oina\ allowance\ benefits\ of\ \$850|oina\ allowance\ benefit\ worth\ \$850|oina\ allowance\ benefits\ worth\ \$850|oina\ allowance\ benefit\ up\ to\ \$850|oina\ allowance\ benefits\ up\ to\ \$850|oina\ allowance\ benefit\ \$850|oina\ allowance\ benefits\ \$850|oina\ allowance\ benefit\ \(pool\)|oina\ allowance\ benefits\ \(pool\)|oina\ allowance\ benefit\ \(court\)|oina\ allowance\ benefits\ \(court\)|oina\ allowance\ benefit\ \(field\)|oina\ allowance\ benefits\ \(field\)|oina\ allowance\ benefit\ \(track\)|oina\ allowance\ benefits\ \(track\)|oina\ allowance\ benefit\ \(rink\)|oina\ allowance\ benefits\ \(rink\)|oina\ allowance\ benefit\ \(studio\)|oina\ allowance\ benefits\ \(studio\)|oina\ allowance\ benefit"|oina\ allowance\ benefits"|oina\ allowance\ benefit'|oina\ allowance\ benefits'|oina\ allowance\ benefit\]|oina\ allowance\ benefits\]|oina\ allowance\ benefit\}|oina\ allowance\ benefits\}|oina\ allowance\ benefit”|oina\ allowance\ benefits”|oina\ allowance\ benefit’|oina\ allowance\ benefits’|oina\ allowance\ benefit»|oina\ allowance\ benefits»|employer\ oina\ allowance\ benefit|employer\ oina\ allowance\ benefits|oina\ allowance\ benefit\ paid|oina\ allowance\ benefits\ paid|oina\ allowance\ benefit\ quarterly|oina\ allowance\ benefits\ quarterly|oina\ allowance\ benefit\ 2x\ a\ month|oina\ allowance\ benefits\ 2x\ a\ month|oina\ allowance\ benefit\ 2x\ per\ month|oina\ allowance\ benefits\ 2x\ per\ month|oina\ allowance\ benefit\ 2x\ monthly|oina\ allowance\ benefits\ 2x\ monthly|\-\ oina\ allowance\ benefit|\-\ oina\ allowance\ benefits|•\ oina\ allowance\ benefit|•\ oina\ allowance\ benefits|·\ oina\ allowance\ benefit|·\ oina\ allowance\ benefits|oina\ allowance\ benefit\ —|oina\ allowance\ benefits\ —|oina\ allowance\ benefit\ •|oina\ allowance\ benefits\ •|oina\ allowance\ benefit\ \(sauna\)|oina\ allowance\ benefits\ \(sauna\)|oina\ allowance\ benefit\ \(spa\)|oina\ allowance\ benefits\ \(spa\)|oina\ allowance\ benefit\ sauna|oina\ allowance\ benefits\ sauna|oina\ allowance\ benefit\ for\ pets|oina\ allowance\ benefits\ for\ pets|oina\ allowance\ benefit\ for\ pet|oina\ allowance\ benefits\ for\ pet|oina\ allowance\ benefit\ plus\ perks|oina\ allowance\ benefits\ plus\ perks|oina\ allowance\ benefit\ plus\ benefits|oina\ allowance\ benefits\ plus\ benefits|oina\ allowance\ benefit\ plus\ extras|oina\ allowance\ benefits\ plus\ extras|oina\ allowance\ benefit\ plus\ rewards|oina\ allowance\ benefits\ plus\ rewards|oina\ allowance\ benefit\ plus\ bonuses|oina\ allowance\ benefits\ plus\ bonuses|oina\ allowance\ benefit\ of\ \$450|oina\ allowance\ benefits\ of\ \$450|oina\ allowance\ benefit\ of\ \$550|oina\ allowance\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
