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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bolero\ pass\ benefit|bolero\ pass\ benefit\ program|bolero\ pass\ provided\ benefit|bolero\ pass\ allowance\ benefit|bolero\ pass\ stipend\ benefit|bolero\ pass\ coverage\ benefit|bolero\ pass\ perk\ benefit\ program|bolero\ pass\ access\ benefit\ program|bolero\ pass\ benefit\ provided|employee\ bolero\ pass\ benefit|bolero\ pass\ benefit\ program\ provided|bolero\ pass\ benefits|bolero\ pass\ benefit\ included|bolero\ pass\ benefit\ package|includes\ bolero\ pass\ benefit|free\ bolero\ pass\ benefit|bolero\ pass\ benefit\-program|bolero\-pass\ benefit\-program|bolero\ pass\ benefit\ plan|bolero\ pass\ benefit\ offered|bolero\ pass\ benefits\ program|bolero\ pass\-benefit|bolero\-pass\ benefit|bolero\-pass\-benefit|bolero\ pass\-benefit\ program|bolero\ pass\ benefits\ package|employee\ bolero\ pass\ benefits|bolero\ pass\ benefits\ included|bolero\-pass\ benefits|bolero\ pass\ benefits\ plan|bolero\ pass\ benefits\ offered|includes\ bolero\ pass\ benefits|free\ bolero\ pass\ benefits|a\ bolero\ pass\ benefit|the\ bolero\ pass\ benefit|\(bolero\ pass\ benefit\)|bolero\ pass\ benefit\?|bolero\ pass\ benefit:|bolero\ pass\ benefits\ program\ provided|bolero–pass\ benefit|a\ bolero\ pass\ benefits|the\ bolero\ pass\ benefits|free\ bolero\ pass\ benefits\ program|includes\ bolero\ pass\ benefit\ program|free\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ available|bolero\ pass\ benefits\ available|employee\ bolero\ pass\ benefits\ program|our\ bolero\ pass\ benefit|with\ bolero\ pass\ benefit|bolero\ pass–benefit|bolero\ pass\ benefit\ for\ employees|bolero\ pass\ benefits\ for\ employees|bolero\ pass\ benefit\ for\ all\ employees|bolero\ pass\ benefits\ for\ all\ employees|bolero\ pass\ benefit\ for\ staff|bolero\ pass\ benefits\ for\ staff|bolero\ pass\ benefit\ for\ all\ staff|bolero\ pass\ benefits\ for\ all\ staff|bolero—pass\ benefit|bolero\ pass—benefit|bolero—pass\ benefits|bolero\ pass—benefits|bolero–pass\ benefits|bolero\ pass–benefits|bolero\ pass\-benefits|bolero\-pass\-benefits|bolero\ pass\-benefits\ program|bolero\-pass\ benefits\ program|bolero\-pass\ benefit\ program|bolero\-pass\ benefit\ plan|bolero\-pass\ benefits\ plan|bolero\ pass\ benefit\ programs|bolero\ pass\ benefits\ programs|bolero\ pass\ benefits\-program|bolero–pass\ benefit\ program|bolero—pass\ benefit\ program|a\ bolero\ pass\ benefit\ program|the\ bolero\ pass\ benefit\ program|a\ bolero\ pass\ benefits\ program|bolero–pass–benefit|bolero–pass–benefits|bolero—pass—benefit|bolero\ pass\ benefit\ for\ team|bolero\ pass\ benefits\ for\ team|bolero\ pass\ benefit\ for\ the\ team|bolero\ pass\ benefits\ for\ the\ team|including\ bolero\ pass\ benefit|including\ bolero\ pass\ benefits|includes\ a\ bolero\ pass\ benefit|includes\ the\ bolero\ pass\ benefit|including\ a\ bolero\ pass\ benefit|including\ the\ bolero\ pass\ benefit|your\ bolero\ pass\ benefit|bolero\ pass\ benefit\ packages|bolero\ pass\ benefit\ plans|bolero\ pass\ benefits\ packages|bolero\ pass\ benefits\ plans|bolero\ pass\ benefit\ for\ everyone|bolero\ pass\ benefits\ for\ everyone|bolero\ pass\ benefit\ for\ members|bolero\ pass\ benefit\ for\ workers|bolero—pass—benefits|bolero\ pass\ benefit\ for\ team\ members|bolero\ pass\ benefits\ for\ team\ members|bolero\ pass\ benefit\ for\ the\ team\ members|bolero\ pass\ benefit\ for\ all\ team\ members|bolero\ pass\ benefit\ for\ colleagues|bolero\ pass\ benefits\ for\ colleagues|bolero\ pass\ benefit\ for\ teammates|bolero\ pass\ benefits\ for\ teammates|bolero\ pass\ benefits\ for\ workers|bolero\ pass\ benefit\ for\ all\ workers|bolero\ pass\ benefit\ for\ personnel|bolero\ pass\ benefits\ for\ personnel|bolero\ pass\ benefits\ for\ all\ workers|bolero\ pass\ benefit\ for\ all\ colleagues|bolero\ pass\ benefits\ for\ all\ colleagues|bolero\ pass\ benefit\ for\ all\ teammates|bolero\ pass\ benefits\ for\ all\ teammates|bolero\ pass\ benefit\ for\ all\ personnel|bolero\ pass\ benefits\ for\ all\ personnel|bolero\ pass\ benefits\ for\ all\ members|bolero\ pass\ benefit\ for\ all\ members|bolero\ pass\ benefit\ program\ for\ employees|bolero\ pass\ benefits\ program\ for\ employees|bolero\ pass\ benefit\ plan\ for\ staff|bolero\ pass\ benefits\ plan\ for\ staff|bolero\ pass\ benefit\ program\ for\ staff|bolero\ pass\ benefit\ plan\ for\ employees|bolero\ pass\ benefits\ program\ for\ staff|bolero\ pass\ benefits\ plan\ for\ employees|bolero\ pass\ benefit\ for\ our\ staff|bolero\ pass\ benefits\ for\ our\ staff|bolero\ pass\ benefit\ for\ our\ team|bolero\ pass\ benefits\ for\ our\ team|bolero\ pass\ benefit\ for\ our\ employees|employee\ bolero\ pass\ benefit\ program|employee\ bolero\ pass\ benefit\ plan|employees\ bolero\ pass\ benefit\ program|staff\ bolero\ pass\ benefit\ program|monthly\ bolero\ pass\ benefit|monthly\ bolero\ pass\ benefits|monthly\ bolero\ pass\ benefit\ program|monthly\ bolero\ pass\ benefits\ program|monthly\ bolero\ pass\ benefit\ plan|monthly\ bolero\ pass\ benefits\ plan|free\ bolero\ pass\ benefit\ plan|free\ bolero\ pass\ benefits\ plan|bolero\ pass\ benefit\ plan\ provided|bolero\ pass\ benefits\ plan\ provided|bolero\ pass\ benefit\ package\ provided|our\ bolero\ pass\ benefits|bolero\-pass\ benefit\ for\ staff|bolero\-pass\ benefits\ for\ staff|bolero\-pass\ benefit\ for\ employees|bolero\-pass\ benefit\ for\ team|bolero\-pass\ benefit\ for\ all\ employees|bolero\-pass\ benefit\ for\ all\ staff|bolero\ pass\ benefit\ for\ contractors|bolero\ pass\ benefits\ for\ contractors|bolero\ pass\ benefit\ scheme|bolero\ pass\ benefits\ scheme|a\ bolero\-pass\-benefit|a\ bolero\-pass\ benefit|a\ bolero\ pass\-benefit|the\ bolero\-pass\-benefit|the\ bolero\-pass\ benefits|the\ bolero\ pass\-benefits|the\ bolero\-pass\-benefits|bolero\-pass\ benefits\ programs|bolero\-pass\-benefits\ programs|bolero\ pass\-benefits\ programs|annual\ bolero\ pass\ benefit|annual\ bolero\ pass\ benefits|annual\ bolero\ pass\ benefit\ program|annual\ bolero\ pass\ benefit\ plan|bolero\ pass\ benefit\ for\ interns|bolero\ pass\ benefits\ for\ interns|bolero\ pass\ benefit\ program\ for\ interns|generous\ bolero\ pass\ benefit|generous\ bolero\ pass\ benefits|bolero\ pass\ benefit\ for\ you|bolero\ pass\ benefits\ for\ you|with\ a\ bolero\ pass\ benefit|with\ a\ bolero\ pass\ benefits|bolero\ pass\ benefit\ program\ for\ team|bolero\ pass\ benefits\ program\ for\ team|bolero\ pass\ benefit\ plan\ for\ team|bolero\ pass\ benefits\ plan\ for\ team|bolero\ pass\ benefit\ program\ for\ the\ team|bolero\ pass\ benefit\ plan\ for\ the\ team|bolero\ pass\ benefit\ program\ for\ our\ team|bolero\ pass\ benefit\ plan\ for\ our\ team|bolero\ pass\ benefit\ package\ for\ team|bolero\ pass\ benefits\ package\ for\ team|bolero\ pass\ benefit\ programs\ for\ team|bolero\ pass\ benefit\ plans\ for\ team|bolero\ pass\ benefit\ for\ new\ hires|bolero\ pass\ benefits\ for\ new\ hires|bolero\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bolero\ pass\ benefit|quarterly\ bolero\ pass\ benefits|quarterly\ bolero\ pass\ benefit\ program|quarterly\ bolero\ pass\ benefit\ plan|bolero\ passs\ benefit|bolero\ passs\ benefits|bolero\ pass\ benefit\ monthly|bolero\ pass\ benefits\ monthly|wellness\ bolero\ pass\ benefit|bolero\ pass\ benefit\.\.\.|bolero\ pass\ benefit\ program\ for\ all\ employees|bolero\ pass\ benefit\ plan\ for\ all\ staff|bolero\ pass\ benefit\ package\ for\ employees|bolero\ pass\ benefit\ program\ for\ contractors|bolero\ pass\ benefit\ scheme\ for\ employees|bolero\ pass\ benefit\ available\ for\ employees|bolero\ pass\ benefit\ included\ for\ staff|bolero\ pass\ benefit\ stipend|bolero\ pass\ benefit\ of\ \$100|bolero\ pass\ benefits\ program\ for\ all\ employees|bolero\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bolero\ pass\ benefit|free\ monthly\ bolero\ pass\ benefits|monthly\ free\ bolero\ pass\ benefit|free\ weekly\ bolero\ pass\ benefit|free\ annual\ bolero\ pass\ benefit|free\ quarterly\ bolero\ pass\ benefit|weekly\ bolero\ pass\ benefit|weekly\ bolero\ pass\ benefits|daily\ bolero\ pass\ benefit|daily\ bolero\ pass\ benefits|generous\ bolero\ pass\ benefit\ program|generous\ bolero\ pass\ benefits\ program|generous\ bolero\ pass\ benefit\ plan|generous\ bolero\ pass\ benefit\ package|monthly\ bolero\ pass\ benefit\ package|monthly\ bolero\ pass\ benefits\ package|annual\ bolero\ pass\ benefit\ package|quarterly\ bolero\ pass\ benefit\ package|weekly\ bolero\ pass\ benefit\ package|monthly\ bolero\ pass\ stipend\ benefit|bolero\ pass\ benefit\ entitlement|bolero\ pass\ benefits\ entitlement|bolero\ pass\ benefit\ offer|bolero\ pass\ benefits\ offer|bolero\ pass\ benefit\ perk|bolero\ pass\ benefits\ perk|bolero\ pass\ benefit\ available\ for\ staff|bolero\ pass\ benefit\ \(included\)|bolero\ pass\ benefits\ \(included\)|free\ bolero\ pass\ benefit\ for\ staff|free\ bolero\ pass\ benefits\ for\ staff|free\ bolero\ pass\ benefit\ for\ employees|free\ bolero\ pass\ benefits\ for\ employees|free\ bolero\ pass\ benefit\ for\ team|free\ bolero\ pass\ benefit\ for\ all\ staff|free\ bolero\ pass\ benefit\ for\ our\ staff|free\ bolero\ pass\ benefit\ for\ our\ team|our\ bolero\ pass\ benefit\ program|our\ bolero\ pass\ benefits\ program|our\ bolero\ pass\ benefit\ plan|our\ bolero\ pass\ benefits\ plan|our\ bolero\ pass\ benefit\ package|our\ bolero\ pass\ benefits\ package|your\ bolero\ pass\ benefit\ program|your\ bolero\ pass\ benefit\ plan|bolero\ pass\ benefit\ for\ remote\ staff|bolero\ pass\ benefits\ for\ remote\ staff|bolero\ pass\ benefit\ for\ remote\ employees|bolero\ pass\ benefits\ for\ remote\ employees|bolero\ pass\ benefit\ for\ remote\ team|bolero\ pass\ benefit\ for\ remote\ workers|bolero\ pass\ benefit\ for\ remote\ team\ members|remote\ bolero\ pass\ benefit|remote\ bolero\ pass\ benefits|remote\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ for\ hybrid\ staff|bolero\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bolero\ pass\ benefit|bolero\ pass\ benefit\ for\ on\-site\ staff|staff\ bolero\ pass\ benefit|staff\ bolero\ pass\ benefits|bolero\ pass\ benefit\ schemes|bolero\ pass\ benefits\ schemes|bolero\ pass\ benefit\ of\ \$50|bolero\ pass\ benefits\ of\ \$50|bolero\ pass\ benefit\ of\ \$25|bolero\ pass\ benefit\ of\ \$200|monthly\ free\ bolero\ pass\ benefits|free\ monthly\ bolero\ pass\ benefit\ program|with\ bolero\ pass\ benefits|with\ the\ bolero\ pass\ benefit|with\ the\ bolero\ pass\ benefits|our\ bolero\ pass\ benefit\ for\ staff|our\ bolero\ pass\ benefits\ for\ staff|our\ bolero\ pass\ benefit\ for\ employees|our\ bolero\ pass\ benefit\ for\ team|your\ bolero\ pass\ benefit\ for\ staff|bolero\ pass\ benefits\ provided|bolero\ pass\ benefit\ provided\ for\ staff|weekly\ bolero\ pass\ benefit\ program|weekly\ bolero\ pass\ benefits\ program|weekly\ bolero\ pass\ benefit\ plan|daily\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ for\ part\-timers|bolero\ pass\ benefits\ for\ part\-timers|bolero\ pass\ benefit\ for\ part\-time\ staff|bolero\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bolero\ pass\ benefit|complimentary\ bolero\ pass\ benefits|bolero\ pass\ benefit\ for\ vendors|bolero\ pass\ benefits\ for\ vendors|bolero\ pass\ benefit\ onsite|bolero\ pass\ benefits\ onsite|bolero\ pass\ benefit\ on\-site|bolero\ pass\ benefit\ for\ seasonal\ staff|bolero\ pass\ benefits\ for\ seasonal\ staff|bolero\ pass\ benefit\ for\ temporary\ staff|bolero\ pass\ benefits\ for\ temporary\ staff|bolero\ pass\ benefit\ for\ contract\ staff|bolero\ pass\ benefits\ for\ contract\ staff|bolero\ pass\ benefits\ for\ on\-site\ staff|bolero\ pass\ benefits\ for\ on\-site\ employees|bolero\ pass\ benefits\ for\ hybrid\ staff|bolero\ pass\ benefits\ for\ hybrid\ employees|bolero\ pass\ benefit\ for\ hybrid\ team|bolero\ pass\ benefits\ for\ hybrid\ team|bolero\ pass\ benefits\ for\ remote\ workers|bolero\ pass\ benefit\ for\ on\-site\ team|bolero\ pass\ benefits\ for\ on\-site\ team|bolero\ pass\ benefit\ for\ on\-site\ workers|bolero\ pass\ benefits\ for\ on\-site\ workers|bolero\ pass\ benefit\ included\ for\ everyone|bolero\ pass\ benefits\ included\ for\ everyone|bolero\ pass\ benefit\ \(free\)|bolero\ pass\ benefits\ \(free\)|bolero\ pass\ benefit\ for\ seasonal\ employees|bolero\ pass\ benefit\ for\ temporary\ employees|seasonal\ bolero\ pass\ benefit|temporary\ bolero\ pass\ benefit|bolero\ pass\ benefit\ for\ seasonal\ workers|bolero\ pass\ benefits\ for\ seasonal\ workers|bolero\ pass\ benefit\ for\ contract\ workers|bolero\ pass\ benefits\ for\ contract\ workers|bolero\ pass\ benefit\ for\ hybrid\ workers|bolero\ pass\ benefits\ for\ hybrid\ workers|bolero\ pass\ benefit\ options|bolero\ pass\ benefits\ options|bolero\ pass\ benefit\ option|bolero\ pass\ benefit\ for\ volunteers|bolero\ pass\ benefits\ for\ volunteers|bolero\ pass\ benefits\?|bolero\ pass\ benefits:|bolero\ pass\ benefits\.|bolero\ pass\ benefits!|bolero\ pass\ benefits\)|bolero\ pass\ benefit\ included\ for\ all|employees\ bolero\ pass\ benefit|employees\ bolero\ pass\ benefits|a\ bolero\ pass\ benefit\ for\ employees|a\ bolero\ pass\ benefit\ for\ staff|the\ bolero\ pass\ benefit\ for\ employees|the\ bolero\ pass\ benefit\ for\ staff|bolero\ pass\ benefit\ for\ the\ whole\ team|bolero\ pass\ benefits\ for\ the\ whole\ team|bolero\ pass\ benefit\ for\ everybody|bolero\ pass\ benefits\ for\ everybody|paid\ bolero\ pass\ benefit|paid\ bolero\ pass\ benefits|bolero\ pass\ benefit\ reimbursement|bolero\ pass\ benefits\ reimbursement|bolero\ pass\ benefit\ for\ new\ staff|bolero\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bolero\ pass\ benefit|includes\ generous\ bolero\ pass\ benefit|bolero\ pass\ benefit\ for\ new\ employees|bolero\ pass\ benefits\ for\ new\ employees|bolero\ pass\ benefit\ for\ all|bolero\ pass\ benefits\ for\ all|bolero\ pass\ benefit\ for\ the\ staff|bolero\ pass\ benefits\ for\ the\ staff|bolero\ pass\ benefit\ for\ the\ employees|bolero\ pass\ benefits\ for\ the\ employees|bolero\ pass\ benefit\ for\ people|bolero\ pass\ benefits\ for\ people|bolero\ pass\ benefit\ for\ the\ office|bolero\ pass\ benefits\ for\ the\ office|offers\ bolero\ pass\ benefit|offers\ bolero\ pass\ benefits|bolero\ pass\ benefit\ at\ no\ cost|bolero\ pass\ benefits\ at\ no\ cost|bolero\ pass\ benefit\ annually|bolero\ pass\ benefits\ annually|bolero\ pass\ benefit\ yearly|bolero\ pass\ benefits\ yearly|bolero\ pass\ benefit\ for\ staff\ members|bolero\ pass\ benefits\ for\ staff\ members|bolero\ pass\ benefit\ of\ \$75|bolero\ pass\ benefit\ of\ \$150|bolero\ pass\ benefit\ of\ \$1000|yearly\ bolero\ pass\ benefit|yearly\ bolero\ pass\ benefits|we\ offer\ a\ bolero\ pass\ benefit|we\ offer\ bolero\ pass\ benefit|bolero\ pass\ benefit\ applies|bolero\ pass\ benefits\ apply|bolero\ pass\ benefit\ eligibility|bolero\ pass\ benefits\ eligibility|bolero\ pass\ benefit\ for\ freelancers|bolero\ pass\ benefits\ for\ freelancers|bolero\ pass\ benefit\ for\ gig\ workers|bolero\ pass\ benefit\ for\ shift\ workers|bolero\ pass\ benefit\ for\ night\ staff|bolero\ pass\ benefit\ for\ weekend\ staff|bolero\ pass\ benefit\ for\ hourly\ staff|bolero\ pass\ benefit\ for\ managers|bolero\ pass\ benefit\ for\ directors|bolero\ pass\ benefit\ for\ drivers|bolero\ pass\ benefit\ for\ nurses|bolero\ pass\ benefit\ for\ trainees|bolero\ pass\ benefit\ for\ part\-time\ workers|bolero\ pass\ benefits\ for\ part\-time\ workers|bolero\ pass\ benefit\ for\ full\-time\ workers|bolero\ pass\ benefits\ for\ full\-time\ workers|bolero\ pass\ benefit\ for\ our\ contractors|bolero\ pass\ benefits\ for\ our\ contractors|bolero\ pass\ benefit\ of\ \$250|bolero\ pass\ benefit\ of\ \$300|bolero\ pass\ benefit\ worth\ \$100|bolero\ pass\ benefit\ worth\ \$500|bolero\ pass\ benefit\ up\ to\ \$100|bolero\ pass\ benefits\ up\ to\ \$100|bolero\ pass\ benefit\ \(monthly\)|bolero\ pass\ benefits\ \(monthly\)|bolero\ pass\ benefit\ \(remote\)|bolero\ pass\ benefit\ \(for\ employees\)|bolero\ pass\ benefit\ subsidy|bolero\ pass\ benefit\ discount|bolero\ pass\ benefit\ voucher|subsidized\ bolero\ pass\ benefit|subsidized\ bolero\ pass\ benefits|company\ bolero\ pass\ benefit|company\ bolero\ pass\ benefits|bolero\ pass\ benefit\ –\ program|bolero\ pass\ benefit\ –\ included|bolero\ pass\ benefit!!|bolero\ pass\ benefits!!|bolero\ pass\ benefit!\?|bolero\ pass\ benefit\ for\ students|bolero\ pass\ benefits\ for\ students|bolero\ pass\ benefit\ for\ learners|bolero\ pass\ benefits\ for\ learners|bolero\ pass\ benefit\ for\ pupils|bolero\ pass\ benefit\ for\ teachers|bolero\ pass\ benefit\ for\ parents|bolero\ pass\ benefit\ for\ graduates|bolero\ pass\ benefit\ for\ alumni|bolero\ pass\ benefit\ for\ a\ student|student\ bolero\ pass\ benefit|student\ bolero\ pass\ benefits|bolero\ pass\ benefit\ credit|bolero\ pass\ benefits\ credit|bolero\ pass\ benefit\ credits|bolero\ pass\ benefit\ worth\ \$250|bolero\ pass\ benefits\ worth\ \$250|bolero\ pass\ benefit\ worth\ \$50|bolero\ pass\ benefit\ worth\ \$200|bolero\ pass\ benefit\ worth\ \$75|bolero\ pass\ benefit\ worth\ \$150|bolero\ pass\ benefit\ of\ \$500|bolero\ pass\ benefits\ of\ \$500|bolero\ pass\ benefit\ up\ to\ \$250|bolero\ pass\ benefits\ up\ to\ \$250|bolero\ pass\ benefit\ allowance|bolero\ pass\ benefits\ allowance|bolero\ pass\ benefit\ cashback|bolero\ pass\ benefit\ rebate|bolero\ pass\ benefit\ refund|bolero\ pass\ benefit\-programs|bolero\ pass\ benefits\-programs|bolero\ pass\ benefit\-plans|bolero\ pass\ benefit\-packages|bolero\ pass\ benefit–program|bolero\ pass\ benefit–programs|bolero\ pass\ benefit–plan|bolero\ pass\ benefit–plans|bolero\ pass\ benefit–package|bolero\ pass\ benefit–packages|bolero\ pass\ benefits–program|bolero\ pass\ benefits–programs|bolero\ pass\ benefit—program|bolero\ pass\ benefit—programs|bolero\ pass\ benefit—plan|bolero\ pass\ benefit—package|bolero\ pass\ benefit\ \(staff\)|bolero\ pass\ benefits\ \(staff\)|bolero\ pass\ benefit\ \(employees\)|bolero\ pass\ benefit\ \(team\)|bolero\ pass\ benefit\ \(all\ staff\)|bolero\ pass\ benefit\ \(everyone\)|bolero\ pass\ benefit\ \(for\ staff\)|no\ bolero\ pass\ benefit|no\ bolero\ pass\ benefits|bolero\ pass\ benefit\ policy|bolero\ pass\ benefits\ policy|bolero\ pass\ benefit\ policies|bolero\ pass\ benefits–plan|bolero\ pass\ benefits–plans|bolero\ pass\ benefits–package|bolero\ pass\ benefits–packages|bolero\ pass\ benefits—program|bolero\ pass\ benefits—programs|bolero\ pass\ benefits—plan|bolero\ pass\ benefits—plans|bolero\ pass\ benefits—package|bolero\ pass\ benefits—packages|bolero\ pass\ benefit—plans|bolero\ pass\ benefit—packages|bolero\ pass\ benefit\-perk|bolero\ pass\ benefit\-perks|bolero\ pass\ benefits\-perk|bolero\ pass\ benefit\-scheme|bolero\ pass\ benefit\-schemes|bolero\ pass\ benefit\-option|bolero\ pass\ benefit\-options|bolero\ pass\ benefit\-policy|bolero\ pass\ benefit\-policies|bolero\ pass\ benefit\-entitlement|bolero\ pass\ benefit\-reimbursement|bolero\ pass\ benefit\-stipend|bolero\ pass\ benefit\-allowance|a\ bolero\ pass\ benefit\ plan|a\ bolero\ pass\ benefit\ plans|a\ bolero\ pass\ benefit\ package|a\ bolero\ pass\ benefit\ packages|a\ bolero\ pass\ benefits\ plan|a\ bolero\ pass\ benefits\ package|a\ bolero\ pass\ benefit\ perk|a\ bolero\ pass\ benefit\ scheme|a\ bolero\ pass\ benefit\ policy|the\ bolero\ pass\ benefit\ plan|the\ bolero\ pass\ benefit\ package|the\ bolero\ pass\ benefits\ plan|the\ bolero\ pass\ benefits\ package|the\ bolero\ pass\ benefit\ perk|the\ bolero\ pass\ benefit\ scheme|bolero\ pass\ benefit\ today|bolero\ pass\ benefits\ today|bolero\ pass\ benefit\ now|bolero\ pass\ benefits\ now|bolero\ pass\ benefit\ plan\ today|bolero\ pass\ benefit\ program\ today|bolero\ pass\ benefit\ of\ \$400|bolero\ pass\ benefits\ of\ \$400|bolero\ pass\ benefit\ worth\ \$400|bolero\ pass\ benefits\ worth\ \$400|bolero\ pass\ benefit\ up\ to\ \$400|bolero\ pass\ benefits\ up\ to\ \$400|bolero\ pass\ benefit\ of\ \$600|bolero\ pass\ benefits\ of\ \$600|bolero\ pass\ benefit\ worth\ \$600|bolero\ pass\ benefits\ worth\ \$600|bolero\ pass\ benefit\ up\ to\ \$600|bolero\ pass\ benefits\ up\ to\ \$600|bolero\ pass\ benefit\ of\ \$800|bolero\ pass\ benefits\ of\ \$800|bolero\ pass\ benefit\ worth\ \$800|bolero\ pass\ benefits\ worth\ \$800|bolero\ pass\ benefit\ up\ to\ \$800|bolero\ pass\ benefits\ up\ to\ \$800|bolero\ pass\ benefit\ for\ dads|bolero\ pass\ benefits\ for\ dads|bolero\ pass\ benefit\ for\ fathers|bolero\ pass\ benefits\ for\ fathers|bolero\ pass\ benefits\ for\ parents|bolero\ pass\ benefit\ for\ crew|bolero\ pass\ benefits\ for\ crew|bolero\ pass\ benefit\ for\ aides|bolero\ pass\ benefits\ for\ aides|bolero\ pass\ benefit\ for\ temps|bolero\ pass\ benefits\ for\ temps|bolero\ pass\ benefit\ for\ helpers|bolero\ pass\ benefits\ for\ helpers|bolero\ pass\ benefit\ for\ apprentices|bolero\ pass\ benefits\ for\ apprentices|bolero\ pass\ benefit\ for\ applicants|bolero\ pass\ benefits\ for\ applicants|bolero\ pass\ benefit\ for\ candidates|bolero\ pass\ benefits\ for\ candidates|bolero\ pass\ benefit\ for\ executives|bolero\ pass\ benefits\ for\ executives|bolero\ pass\ benefit\ bonus|bolero\ pass\ benefits\ bonus|bolero\ pass\ benefit\ grant|bolero\ pass\ benefits\ grant|bolero\ pass\ benefit\ points|bolero\ pass\ benefits\ points|bolero\ pass\ benefit\ reward|bolero\ pass\ benefits\ reward|bolero\ pass\ benefit\ coverage|bolero\ pass\ benefits\ coverage|bolero\ pass\ benefit\ fund|bolero\ pass\ benefits\ fund|bolero\ pass\ benefit\ support|bolero\ pass\ benefits\ support|additional\ bolero\ pass\ benefit|additional\ bolero\ pass\ benefits|extra\ bolero\ pass\ benefit|extra\ bolero\ pass\ benefits|bolero\ pass\ benefit\ \$400|bolero\ pass\ benefits\ \$400|bolero\ pass\ benefit\ \$600|bolero\ pass\ benefits\ \$600|bolero\ pass\ benefit\ \$800|bolero\ pass\ benefits\ \$800|bolero\ pass\ benefit\ \$900|bolero\ pass\ benefits\ \$900|bolero\ pass\ benefit\ of\ \$900|bolero\ pass\ benefits\ of\ \$900|bolero\ pass\ benefit\ worth\ \$900|bolero\ pass\ benefits\ worth\ \$900|bolero\ pass\ benefit\ up\ to\ \$900|bolero\ pass\ benefits\ up\ to\ \$900|bolero\ pass\ benefit\ for\ moms|bolero\ pass\ benefits\ for\ moms|bolero\ pass\ benefit\ for\ mothers|bolero\ pass\ benefits\ for\ mothers|bolero\ pass\ benefit\ for\ kids|bolero\ pass\ benefits\ for\ kids|bolero\ pass\ benefit\ for\ children|bolero\ pass\ benefits\ for\ children|bolero\ pass\ benefit\ for\ seniors|bolero\ pass\ benefits\ for\ seniors|bolero\ pass\ benefit\ for\ retirees|bolero\ pass\ benefits\ for\ retirees|bolero\ pass\ benefit\ for\ veterans|bolero\ pass\ benefits\ for\ veterans|bolero\ pass\ benefit\ for\ spouses|bolero\ pass\ benefits\ for\ spouses|bolero\ pass\ benefit\ for\ partners|bolero\ pass\ benefits\ for\ partners|bolero\ pass\ benefit\ for\ families|bolero\ pass\ benefits\ for\ families|bolero\ pass\ benefit\ for\ dependents|bolero\ pass\ benefits\ for\ dependents|bolero\ pass\ benefit\ card|bolero\ pass\ benefits\ card|bolero\ pass\ benefit\ pass|bolero\ pass\ benefits\ pass|bolero\ pass\ benefit\ access|bolero\ pass\ benefits\ access|bolero\ pass\ benefit\ entry|bolero\ pass\ benefits\ entry|bolero\ pass\ benefit\ \$1000|bolero\ pass\ benefits\ \$1000|bolero\ pass\ benefit\ worth\ \$1000|bolero\ pass\ benefits\ worth\ \$1000|bolero\ pass\ benefit\ up\ to\ \$1000|bolero\ pass\ benefits\ up\ to\ \$1000|bolero\ pass\ benefit\ \$125|bolero\ pass\ benefits\ \$125|bolero\ pass\ benefit\ \$175|bolero\ pass\ benefits\ \$175|bolero\ pass\ benefit\ for\ grandparents|bolero\ pass\ benefits\ for\ grandparents|bolero\ pass\ benefit\ for\ toddlers|bolero\ pass\ benefits\ for\ toddlers|bolero\ pass\ benefit\ for\ infants|bolero\ pass\ benefits\ for\ infants|bolero\ pass\ benefit\ for\ babies|bolero\ pass\ benefits\ for\ babies|bolero\ pass\ benefit\ for\ teens|bolero\ pass\ benefits\ for\ teens|bolero\ pass\ benefit\ for\ teenagers|bolero\ pass\ benefits\ for\ teenagers|bolero\ pass\ benefit\ for\ adults|bolero\ pass\ benefits\ for\ adults|bolero\ pass\ benefit\ for\ women|bolero\ pass\ benefits\ for\ women|bolero\ pass\ benefit\ for\ men|bolero\ pass\ benefits\ for\ men|bolero\ pass\ benefit\ for\ girls|bolero\ pass\ benefits\ for\ girls|bolero\ pass\ benefit\ for\ boys|bolero\ pass\ benefits\ for\ boys|bolero\ pass\ benefit\ ticket|bolero\ pass\ benefits\ ticket|bolero\ pass\ benefits\ voucher|bolero\ pass\ benefit\ membership|bolero\ pass\ benefits\ membership|bolero\ pass\ benefit\ subscription|bolero\ pass\ benefits\ subscription|bolero\ pass\ benefit\ \$1500|bolero\ pass\ benefits\ \$1500|bolero\ pass\ benefit\ worth\ \$1500|bolero\ pass\ benefits\ worth\ \$1500|bolero\ pass\ benefit\ up\ to\ \$1500|bolero\ pass\ benefits\ up\ to\ \$1500|bolero\ pass\ benefit\ \$225|bolero\ pass\ benefits\ \$225|bolero\ pass\ benefit\ \$275|bolero\ pass\ benefits\ \$275|bolero\ pass\ benefit\ is\ included|bolero\ pass\ benefits\ are\ included|bolero\ pass\ benefit\ is\ provided|bolero\ pass\ benefits\ are\ provided|bolero\ pass\ benefit\ \-\ included|bolero\ pass\ benefits\ \-\ included|bolero\ pass\ benefit\ \-\ provided|bolero\ pass\ benefits\ \-\ provided|a\ monthly\ bolero\ pass\ benefit|a\ monthly\ bolero\ pass\ benefits|the\ monthly\ bolero\ pass\ benefit|bolero\ pass\ benefit\ per\ month|bolero\ pass\ benefits\ per\ month|bolero\ pass\ benefit\ per\ year|bolero\ pass\ benefits\ per\ year|bolero\ pass\ benefit\ \(worth\ \$100\)|bolero\ pass\ benefits\ \(worth\ \$100\)|bolero\ pass\ benefit\ \&\ more|bolero\ pass\ benefits\ \&\ more|bolero\ pass\ benefit\ from\ day\ one|bolero\ pass\ benefits\ from\ day\ one|bolero\ pass\ benefit\ for\ every\ employee|bolero\ pass\ benefits\ for\ every\ employee|bolero\ pass\ benefit\ for\ each\ employee|bolero\ pass\ benefits\ for\ each\ employee|bolero\ pass\ benefit\ for\ every\ worker|bolero\ pass\ benefits\ for\ every\ worker|bolero\ pass\ benefit\ for\ each\ worker|bolero\ pass\ benefits\ for\ each\ worker|bolero\ pass\ benefit\ for\ employee|bolero\ pass\ benefits\ for\ employee|bolero\ pass\ benefit\ for\ worker|bolero\ pass\ benefits\ for\ worker|bolero\ pass\ benefit\ for\ all\ the\ staff|bolero\ pass\ benefits\ for\ all\ the\ staff|bolero\ pass\ benefit\ for\ all\ the\ employees|bolero\ pass\ benefits\ for\ all\ the\ employees|bolero\ pass\ benefit\ perks|bolero\ pass\ benefits\ perks|bolero\ pass\ benefit\ weekly|bolero\ pass\ benefits\ weekly|bolero\ pass\ benefit\ \$700|bolero\ pass\ benefits\ \$700|bolero\ pass\ benefit\ \$500|bolero\ pass\ benefits\ \$500|bolero\ pass\ benefit\ worth\ \$950|bolero\ pass\ benefits\ worth\ \$950|bolero\ pass\ benefit\ worth\ \$700|bolero\ pass\ benefits\ worth\ \$700|bolero\ pass\ benefit\ up\ to\ \$700|bolero\ pass\ benefits\ up\ to\ \$700|bolero\ pass\ benefit\ for\ sons|bolero\ pass\ benefits\ for\ sons|bolero\ pass\ benefit\ for\ daughters|bolero\ pass\ benefits\ for\ daughters|bolero\ pass\ benefit\ for\ siblings|bolero\ pass\ benefits\ for\ siblings|bolero\ pass\ benefit\ for\ brothers|bolero\ pass\ benefits\ for\ brothers|bolero\ pass\ benefit\ for\ sisters|bolero\ pass\ benefits\ for\ sisters|bolero\ pass\ benefit\ for\ husbands|bolero\ pass\ benefits\ for\ husbands|bolero\ pass\ benefit\ for\ wives|bolero\ pass\ benefits\ for\ wives|bolero\ pass\ benefit\ for\ grandchildren|bolero\ pass\ benefits\ for\ grandchildren|bolero\ pass\ benefit\ for\ nieces|bolero\ pass\ benefits\ for\ nieces|bolero\ pass\ benefit\ for\ nephews|bolero\ pass\ benefits\ for\ nephews|bolero\ pass\ benefit\ for\ uncles|bolero\ pass\ benefits\ for\ uncles|bolero\ pass\ benefit\ for\ aunts|bolero\ pass\ benefits\ for\ aunts|bolero\ pass\ benefit\ for\ cousins|bolero\ pass\ benefits\ for\ cousins|bolero\ pass\ benefit\ wallet|bolero\ pass\ benefits\ wallet|bolero\ pass\ benefit\ gift|bolero\ pass\ benefits\ gift|bolero\ pass\ benefit\ coupon|bolero\ pass\ benefits\ coupon|bolero\ pass\ benefit\ deal|bolero\ pass\ benefits\ deal|bolero\ pass\ benefit\ credit\ card|bolero\ pass\ benefits\ credit\ card|bolero\ pass\ benefit\ gift\ card|bolero\ pass\ benefits\ gift\ card|bolero\ pass\ benefit\ \$2000|bolero\ pass\ benefits\ \$2000|bolero\ pass\ benefit\ worth\ \$2000|bolero\ pass\ benefits\ worth\ \$2000|bolero\ pass\ benefit\ up\ to\ \$2000|bolero\ pass\ benefits\ up\ to\ \$2000|bolero\ pass\ benefit\ \$325|bolero\ pass\ benefits\ \$325|bolero\ pass\ benefit\ \$375|bolero\ pass\ benefits\ \$375|bolero\ pass\ benefit…|bolero\ pass\ benefits…|bolero\ pass\ benefit\ …|bolero\ pass\ benefits\ …|bolero\ pass\ benefit\-|bolero\ pass\ benefits\-|bolero\ pass\ benefit\ \-|bolero\ pass\ benefits\ \-|bolero\ pass\ benefit–|bolero\ pass\ benefits–|bolero\ pass\ benefit—|bolero\ pass\ benefits—|bolero\ pass\ benefit\ wallet\ for\ employees|bolero\ pass\ benefits\ wallet\ for\ employees|bolero\ pass\ benefit\ wallet\ for\ staff|bolero\ pass\ benefits\ wallet\ for\ staff|bolero\ pass\ benefit\ for\ in\-laws|bolero\ pass\ benefits\ for\ in\-laws|bolero\ pass\ benefit\ for\ stepchildren|bolero\ pass\ benefits\ for\ stepchildren|bolero\ pass\ benefit\ for\ stepkids|bolero\ pass\ benefits\ for\ stepkids|bolero\ pass\ benefit\ for\ foster\ children|bolero\ pass\ benefits\ for\ foster\ children|bolero\ pass\ benefit\ for\ adopted\ children|bolero\ pass\ benefits\ for\ adopted\ children|bolero\ pass\ benefit\ for\ godchildren|bolero\ pass\ benefits\ for\ godchildren|bolero\ pass\ benefit\ for\ grandsons|bolero\ pass\ benefits\ for\ grandsons|bolero\ pass\ benefit\ for\ granddaughters|bolero\ pass\ benefits\ for\ granddaughters|bolero\ pass\ benefit\ for\ great\-grandchildren|bolero\ pass\ benefits\ for\ great\-grandchildren|bolero\ pass\ benefit\ for\ parents\-in\-law|bolero\ pass\ benefits\ for\ parents\-in\-law|bolero\ pass\ benefit\ for\ mothers\-in\-law|bolero\ pass\ benefits\ for\ mothers\-in\-law|bolero\ pass\ benefit\ for\ fathers\-in\-law|bolero\ pass\ benefits\ for\ fathers\-in\-law|bolero\ pass\ benefit\ for\ sisters\-in\-law|bolero\ pass\ benefits\ for\ sisters\-in\-law|bolero\ pass\ benefit\ for\ brothers\-in\-law|bolero\ pass\ benefits\ for\ brothers\-in\-law|bolero\ pass\ benefit\ check|bolero\ pass\ benefits\ check|bolero\ pass\ benefit\ payout|bolero\ pass\ benefits\ payout|bolero\ pass\ benefit\ app|bolero\ pass\ benefits\ app|bolero\ pass\ benefit\ portal|bolero\ pass\ benefits\ portal|bolero\ pass\ benefit\ account|bolero\ pass\ benefits\ account|bolero\ pass\ benefit\ balance|bolero\ pass\ benefits\ balance|bolero\ pass\ benefit\ \$2500|bolero\ pass\ benefits\ \$2500|bolero\ pass\ benefit\ worth\ \$2500|bolero\ pass\ benefits\ worth\ \$2500|bolero\ pass\ benefit\ up\ to\ \$2500|bolero\ pass\ benefits\ up\ to\ \$2500|bolero\ pass\ benefit\ \$100|bolero\ pass\ benefits\ \$100|bolero\ pass\ benefit\ \$425|bolero\ pass\ benefits\ \$425|bolero\ pass\ benefit\ \$475|bolero\ pass\ benefits\ \$475|bolero\ pass\ benefit\ each\ month|bolero\ pass\ benefits\ each\ month|bolero\ pass\ benefit\ every\ month|bolero\ pass\ benefits\ every\ month|bolero\ pass\ benefit\ each\ year|bolero\ pass\ benefits\ each\ year|bolero\ pass\ benefit\ every\ year|bolero\ pass\ benefits\ every\ year|bolero\ pass\ benefit\ each\ week|bolero\ pass\ benefits\ each\ week|bolero\ pass\ benefit\ every\ week|bolero\ pass\ benefits\ every\ week|bolero\ pass\ benefit\ each\ day|bolero\ pass\ benefits\ each\ day|bolero\ pass\ benefit\ every\ day|bolero\ pass\ benefits\ every\ day|bolero\ pass\ benefit\ per\ week|bolero\ pass\ benefits\ per\ week|bolero\ pass\ benefit\ per\ day|bolero\ pass\ benefits\ per\ day|bolero\ pass\ benefit;|bolero\ pass\ benefits;|bolero\ pass\ benefit,|bolero\ pass\ benefits,|bolero\ pass\ benefit\ check\ for\ employees|bolero\ pass\ benefits\ check\ for\ employees|bolero\ pass\ benefit\ account\ for\ staff|bolero\ pass\ benefits\ account\ for\ staff|free\ bolero\ pass\ benefits\ for\ all\ staff|free\ bolero\ pass\ benefit\ for\ all\ employees|free\ bolero\ pass\ benefits\ for\ all\ employees|free\ bolero\ pass\ benefits\ for\ team|free\ bolero\ pass\ benefit\ for\ volunteers|free\ bolero\ pass\ benefits\ for\ volunteers|free\ bolero\ pass\ benefit\ for\ workers|free\ bolero\ pass\ benefits\ for\ workers|free\ bolero\ pass\ benefit\ for\ everyone|free\ bolero\ pass\ benefits\ for\ everyone|free\ bolero\ pass\ benefit\ for\ team\ members|free\ bolero\ pass\ benefits\ for\ team\ members|free\ bolero\ pass\ benefit\ for\ colleagues|free\ bolero\ pass\ benefits\ for\ colleagues|includes\ bolero\ pass\ benefit\ for\ staff|includes\ bolero\ pass\ benefits\ for\ staff|includes\ bolero\ pass\ benefit\ for\ employees|includes\ bolero\ pass\ benefits\ for\ employees|includes\ bolero\ pass\ benefit\ for\ all\ staff|includes\ bolero\ pass\ benefits\ for\ all\ staff|includes\ bolero\ pass\ benefit\ for\ all\ employees|includes\ bolero\ pass\ benefits\ for\ all\ employees|includes\ bolero\ pass\ benefit\ for\ team|includes\ bolero\ pass\ benefits\ for\ team|includes\ bolero\ pass\ benefit\ for\ volunteers|includes\ bolero\ pass\ benefits\ for\ volunteers|includes\ bolero\ pass\ benefit\ for\ workers|includes\ bolero\ pass\ benefits\ for\ workers|includes\ bolero\ pass\ benefit\ for\ everyone|includes\ bolero\ pass\ benefits\ for\ everyone|includes\ bolero\ pass\ benefit\ for\ team\ members|includes\ bolero\ pass\ benefits\ for\ team\ members|includes\ bolero\ pass\ benefit\ for\ colleagues|includes\ bolero\ pass\ benefits\ for\ colleagues|with\ bolero\ pass\ benefit\ for\ staff|with\ bolero\ pass\ benefits\ for\ staff|with\ bolero\ pass\ benefit\ for\ employees|with\ bolero\ pass\ benefits\ for\ employees|with\ bolero\ pass\ benefit\ for\ all\ staff|with\ bolero\ pass\ benefits\ for\ all\ staff|with\ bolero\ pass\ benefit\ for\ all\ employees|with\ bolero\ pass\ benefits\ for\ all\ employees|with\ bolero\ pass\ benefit\ for\ team|with\ bolero\ pass\ benefits\ for\ team|with\ bolero\ pass\ benefit\ for\ volunteers|with\ bolero\ pass\ benefits\ for\ volunteers|with\ bolero\ pass\ benefit\ for\ workers|with\ bolero\ pass\ benefits\ for\ workers|with\ bolero\ pass\ benefit\ for\ everyone|with\ bolero\ pass\ benefits\ for\ everyone|with\ bolero\ pass\ benefit\ for\ team\ members|with\ bolero\ pass\ benefits\ for\ team\ members|with\ bolero\ pass\ benefit\ for\ colleagues|with\ bolero\ pass\ benefits\ for\ colleagues|our\ bolero\ pass\ benefits\ for\ employees|our\ bolero\ pass\ benefit\ for\ all\ staff|our\ bolero\ pass\ benefits\ for\ all\ staff|our\ bolero\ pass\ benefit\ for\ all\ employees|our\ bolero\ pass\ benefits\ for\ all\ employees|our\ bolero\ pass\ benefits\ for\ team|our\ bolero\ pass\ benefit\ for\ volunteers|our\ bolero\ pass\ benefits\ for\ volunteers|our\ bolero\ pass\ benefit\ for\ workers|our\ bolero\ pass\ benefits\ for\ workers|our\ bolero\ pass\ benefit\ for\ everyone|our\ bolero\ pass\ benefits\ for\ everyone|our\ bolero\ pass\ benefit\ for\ team\ members|our\ bolero\ pass\ benefits\ for\ team\ members|our\ bolero\ pass\ benefit\ for\ colleagues|our\ bolero\ pass\ benefits\ for\ colleagues|your\ bolero\ pass\ benefits\ for\ staff|your\ bolero\ pass\ benefit\ for\ employees|your\ bolero\ pass\ benefits\ for\ employees|your\ bolero\ pass\ benefit\ for\ all\ staff|your\ bolero\ pass\ benefits\ for\ all\ staff|your\ bolero\ pass\ benefit\ for\ all\ employees|your\ bolero\ pass\ benefits\ for\ all\ employees|your\ bolero\ pass\ benefit\ for\ team|your\ bolero\ pass\ benefits\ for\ team|your\ bolero\ pass\ benefit\ for\ volunteers|your\ bolero\ pass\ benefits\ for\ volunteers|your\ bolero\ pass\ benefit\ for\ workers|your\ bolero\ pass\ benefits\ for\ workers|your\ bolero\ pass\ benefit\ for\ everyone|your\ bolero\ pass\ benefits\ for\ everyone|your\ bolero\ pass\ benefit\ for\ team\ members|your\ bolero\ pass\ benefits\ for\ team\ members|your\ bolero\ pass\ benefit\ for\ colleagues|your\ bolero\ pass\ benefits\ for\ colleagues|bolero\ pass\ benefit\ for\ widows|bolero\ pass\ benefits\ for\ widows|bolero\ pass\ benefit\ for\ widowers|bolero\ pass\ benefits\ for\ widowers|bolero\ pass\ benefit\ for\ orphans|bolero\ pass\ benefits\ for\ orphans|bolero\ pass\ benefit\ for\ foster\ parents|bolero\ pass\ benefits\ for\ foster\ parents|bolero\ pass\ benefit\ for\ single\ parents|bolero\ pass\ benefits\ for\ single\ parents|bolero\ pass\ benefit\ for\ new\ parents|bolero\ pass\ benefits\ for\ new\ parents|bolero\ pass\ benefit\ for\ expecting\ mothers|bolero\ pass\ benefits\ for\ expecting\ mothers|bolero\ pass\ benefit\ for\ pregnant\ women|bolero\ pass\ benefits\ for\ pregnant\ women|bolero\ pass\ benefit\ helpline|bolero\ pass\ benefits\ helpline|bolero\ pass\ benefit\ hotline|bolero\ pass\ benefits\ hotline|bolero\ pass\ benefit\ center|bolero\ pass\ benefits\ center|bolero\ pass\ benefit\ centre|bolero\ pass\ benefits\ centre|bolero\ pass\ benefit\ office|bolero\ pass\ benefits\ office|bolero\ pass\ benefit\ desk|bolero\ pass\ benefits\ desk|bolero\ pass\ benefit\ line|bolero\ pass\ benefits\ line|bolero\ pass\ benefit\ \$3000|bolero\ pass\ benefits\ \$3000|bolero\ pass\ benefit\ worth\ \$3000|bolero\ pass\ benefits\ worth\ \$3000|bolero\ pass\ benefit\ up\ to\ \$3000|bolero\ pass\ benefits\ up\ to\ \$3000|bolero\ pass\ benefit\ \$525|bolero\ pass\ benefits\ \$525|bolero\ pass\ benefit\ \$575|bolero\ pass\ benefits\ \$575|bolero\ pass\ benefit\ twice\ a\ month|bolero\ pass\ benefits\ twice\ a\ month|bolero\ pass\ benefit\ twice\ a\ year|bolero\ pass\ benefits\ twice\ a\ year|bolero\ pass\ benefit\ once\ a\ month|bolero\ pass\ benefits\ once\ a\ month|bolero\ pass\ benefit\ once\ a\ year|bolero\ pass\ benefits\ once\ a\ year|bolero\ pass\ benefit\.\.|bolero\ pass\ benefits\.\.|free\ bolero\-pass\ benefit|free\ bolero\-pass\ benefits|includes\ bolero\-pass\ benefit|includes\ bolero\-pass\ benefits|with\ bolero\-pass\ benefit|with\ bolero\-pass\ benefits|our\ bolero\-pass\ benefit|our\ bolero\-pass\ benefits|your\ bolero\-pass\ benefit|your\ bolero\-pass\ benefits|a\ bolero\-pass\ benefits|the\ bolero\-pass\ benefit|monthly\ bolero\-pass\ benefit|monthly\ bolero\-pass\ benefits|annual\ bolero\-pass\ benefit|annual\ bolero\-pass\ benefits|generous\ bolero\-pass\ benefit|generous\ bolero\-pass\ benefits|paid\ bolero\-pass\ benefit|paid\ bolero\-pass\ benefits|bolero\-pass\ benefits\ for\ employees|bolero\-pass\ benefits\ for\ all\ staff|bolero\-pass\ benefits\ for\ all\ employees|bolero\-pass\ benefits\ for\ team|bolero\-pass\ benefit\ for\ volunteers|bolero\-pass\ benefits\ for\ volunteers|bolero\-pass\ benefit\ for\ workers|bolero\-pass\ benefits\ for\ workers|bolero\-pass\ benefit\ for\ everyone|bolero\-pass\ benefits\ for\ everyone|bolero\-pass\ benefit\ for\ team\ members|bolero\-pass\ benefits\ for\ team\ members|bolero\-pass\ benefit\ for\ colleagues|bolero\-pass\ benefits\ for\ colleagues|bolero\-pass\ benefit\ for\ contractors|bolero\-pass\ benefits\ for\ contractors|bolero\-pass\ benefit\ for\ interns|bolero\-pass\ benefits\ for\ interns|bolero\-pass\ benefit\ package|bolero\-pass\ benefits\ package|bolero\-pass\ benefit\ scheme|bolero\-pass\ benefits\ scheme|bolero\-pass\ benefit\ policy|bolero\-pass\ benefits\ policy|bolero\-pass\ benefit\ perk|bolero\-pass\ benefits\ perk|bolero\-pass\ benefit\ options|bolero\-pass\ benefits\ options|bolero\ pass\ benefit\ \$3500|bolero\ pass\ benefits\ \$3500|bolero\ pass\ benefit\ worth\ \$3500|bolero\ pass\ benefits\ worth\ \$3500|bolero\ pass\ benefit\ up\ to\ \$3500|bolero\ pass\ benefits\ up\ to\ \$3500|bolero\ pass\ benefit\ \$625|bolero\ pass\ benefits\ \$625|bolero\ pass\ benefit\ \$675|bolero\ pass\ benefits\ \$675|bolero\ pass\ benefit\ for\ stepparents|bolero\ pass\ benefits\ for\ stepparents|bolero\ pass\ benefit\ for\ stepmothers|bolero\ pass\ benefits\ for\ stepmothers|bolero\ pass\ benefit\ for\ stepfathers|bolero\ pass\ benefits\ for\ stepfathers|bolero\ pass\ benefit\ for\ godparents|bolero\ pass\ benefits\ for\ godparents|bolero\ pass\ benefit\ for\ godmothers|bolero\ pass\ benefits\ for\ godmothers|bolero\ pass\ benefit\ for\ godfathers|bolero\ pass\ benefits\ for\ godfathers|bolero\ pass\ benefit\ for\ boyfriends|bolero\ pass\ benefits\ for\ boyfriends|bolero\ pass\ benefit\ for\ girlfriends|bolero\ pass\ benefits\ for\ girlfriends|bolero\ pass\ benefit\ marketplace|bolero\ pass\ benefits\ marketplace|bolero\ pass\ benefit\ store|bolero\ pass\ benefits\ store|bolero\ pass\ benefit\ shop|bolero\ pass\ benefits\ shop|bolero\ pass\ benefit\ catalog|bolero\ pass\ benefits\ catalog|bolero\ pass\ benefit\ catalogue|bolero\ pass\ benefits\ catalogue|bolero\ pass\ benefit\ directory|bolero\ pass\ benefits\ directory|bolero\ pass\ benefit\ guide|bolero\ pass\ benefits\ guide|bolero\ pass\ benefit\ handbook|bolero\ pass\ benefits\ handbook|bolero\ pass\ benefit\ every\ other\ month|bolero\ pass\ benefits\ every\ other\ month|bolero\ pass\ benefit\ every\ other\ year|bolero\ pass\ benefits\ every\ other\ year|bolero\ pass\ benefit\ every\ other\ week|bolero\ pass\ benefits\ every\ other\ week|bolero\ pass\ benefit\ twice\ weekly|bolero\ pass\ benefits\ twice\ weekly|bolero\ pass\ benefit\ twice\ monthly|bolero\ pass\ benefits\ twice\ monthly|bolero\ pass\ benefit\ twice\ yearly|bolero\ pass\ benefits\ twice\ yearly|bolero\ pass\ benefit\ once\ weekly|bolero\ pass\ benefits\ once\ weekly|bolero\ pass\ benefits\.\.\.|"bolero\ pass\ benefit"|"bolero\ pass\ benefits"|'bolero\ pass\ benefit'|'bolero\ pass\ benefits'|“bolero\ pass\ benefit”|“bolero\ pass\ benefits”|‘bolero\ pass\ benefit’|‘bolero\ pass\ benefits’|\[bolero\ pass\ benefit\]|\[bolero\ pass\ benefits\]|\{bolero\ pass\ benefit\}|\{bolero\ pass\ benefits\}|«bolero\ pass\ benefit»|«bolero\ pass\ benefits»|\(bolero\ pass\ benefit|\(bolero\ pass\ benefits|\[bolero\ pass\ benefit|\[bolero\ pass\ benefits|bolero​\ pass\ benefit|bolero​\ pass\ benefits|bolero\ pass\ bene​fit|bolero\ pass\ bene​fits|bolero‌\ pass\ benefit|bolero‌\ pass\ benefits|bolero\ pass\ bene‌fit|bolero\ pass\ bene‌fits|bolero‍\ pass\ benefit|bolero‍\ pass\ benefits|bolero\ pass\ bene‍fit|bolero\ pass\ bene‍fits|bolero­\ pass\ benefit|bolero­\ pass\ benefits|bolero\ pass\ bene­fit|bolero\ pass\ bene­fits|bolero⁠\ pass\ benefit|bolero⁠\ pass\ benefits|bolero\ pass\ bene⁠fit|bolero\ pass\ bene⁠fits|bolero﻿\ pass\ benefit|bolero﻿\ pass\ benefits|bolero\ pass\ bene﻿fit|bolero\ pass\ bene﻿fits|bolero\ pass\ benefit\ \&\ perks|bolero\ pass\ benefits\ \&\ perks|bolero\ pass\ benefit\ \+\ perks|bolero\ pass\ benefits\ \+\ perks|bolero\ pass\ benefit\ \&\ benefits|bolero\ pass\ benefits\ \&\ benefits|bolero\ pass\ benefit\ \+\ benefits|bolero\ pass\ benefits\ \+\ benefits|bolero\ pass\ benefit\ \&\ extras|bolero\ pass\ benefits\ \&\ extras|bolero\ pass\ benefit\ \+\ extras|bolero\ pass\ benefits\ \+\ extras|plus\ bolero\ pass\ benefit|plus\ bolero\ pass\ benefits|plus\ bolero\ pass\ benefit\ program|plus\ bolero\ pass\ benefits\ program|also\ bolero\ pass\ benefit|also\ bolero\ pass\ benefits|also\ bolero\ pass\ benefit\ program|also\ bolero\ pass\ benefits\ program|our\ bolero\ pass\ benefit\ scheme|our\ bolero\ pass\ benefits\ scheme|our\ bolero\ pass\ benefit\ perk|our\ bolero\ pass\ benefits\ perk|your\ bolero\ pass\ benefits\ program|your\ bolero\ pass\ benefits\ plan|your\ bolero\ pass\ benefit\ package|your\ bolero\ pass\ benefits\ package|your\ bolero\ pass\ benefit\ scheme|your\ bolero\ pass\ benefits\ scheme|your\ bolero\ pass\ benefit\ perk|your\ bolero\ pass\ benefits\ perk|the\ bolero\ pass\ benefits\ program|the\ bolero\ pass\ benefits\ scheme|the\ bolero\ pass\ benefits\ perk|a\ bolero\ pass\ benefits\ scheme|a\ bolero\ pass\ benefits\ perk|free\ bolero\ pass\ benefit\ package|free\ bolero\ pass\ benefits\ package|free\ bolero\ pass\ benefit\ scheme|free\ bolero\ pass\ benefits\ scheme|free\ bolero\ pass\ benefit\ perk|free\ bolero\ pass\ benefits\ perk|staff\ bolero\ pass\ benefits\ program|staff\ bolero\ pass\ benefit\ plan|staff\ bolero\ pass\ benefits\ plan|staff\ bolero\ pass\ benefit\ package|staff\ bolero\ pass\ benefits\ package|staff\ bolero\ pass\ benefit\ scheme|staff\ bolero\ pass\ benefits\ scheme|staff\ bolero\ pass\ benefit\ perk|staff\ bolero\ pass\ benefits\ perk|employee\ bolero\ pass\ benefits\ plan|employee\ bolero\ pass\ benefit\ package|employee\ bolero\ pass\ benefits\ package|employee\ bolero\ pass\ benefit\ scheme|employee\ bolero\ pass\ benefits\ scheme|employee\ bolero\ pass\ benefit\ perk|employee\ bolero\ pass\ benefits\ perk|monthly\ bolero\ pass\ benefit\ scheme|monthly\ bolero\ pass\ benefits\ scheme|monthly\ bolero\ pass\ benefit\ perk|monthly\ bolero\ pass\ benefits\ perk|annual\ bolero\ pass\ benefits\ program|annual\ bolero\ pass\ benefits\ plan|annual\ bolero\ pass\ benefits\ package|annual\ bolero\ pass\ benefit\ scheme|annual\ bolero\ pass\ benefits\ scheme|annual\ bolero\ pass\ benefit\ perk|annual\ bolero\ pass\ benefits\ perk|generous\ bolero\ pass\ benefits\ plan|generous\ bolero\ pass\ benefits\ package|generous\ bolero\ pass\ benefit\ scheme|generous\ bolero\ pass\ benefits\ scheme|generous\ bolero\ pass\ benefit\ perk|generous\ bolero\ pass\ benefits\ perk|paid\ bolero\ pass\ benefit\ program|paid\ bolero\ pass\ benefits\ program|paid\ bolero\ pass\ benefit\ plan|paid\ bolero\ pass\ benefits\ plan|paid\ bolero\ pass\ benefit\ package|paid\ bolero\ pass\ benefits\ package|paid\ bolero\ pass\ benefit\ scheme|paid\ bolero\ pass\ benefits\ scheme|paid\ bolero\ pass\ benefit\ perk|paid\ bolero\ pass\ benefits\ perk|includes\ bolero\ pass\ benefits\ program|includes\ bolero\ pass\ benefit\ plan|includes\ bolero\ pass\ benefits\ plan|includes\ bolero\ pass\ benefit\ package|includes\ bolero\ pass\ benefits\ package|includes\ bolero\ pass\ benefit\ scheme|includes\ bolero\ pass\ benefits\ scheme|includes\ bolero\ pass\ benefit\ perk|includes\ bolero\ pass\ benefits\ perk|with\ bolero\ pass\ benefit\ program|with\ bolero\ pass\ benefits\ program|with\ bolero\ pass\ benefit\ plan|with\ bolero\ pass\ benefits\ plan|with\ bolero\ pass\ benefit\ package|with\ bolero\ pass\ benefits\ package|with\ bolero\ pass\ benefit\ scheme|with\ bolero\ pass\ benefits\ scheme|with\ bolero\ pass\ benefit\ perk|with\ bolero\ pass\ benefits\ perk|bolero\ pass\ benefit\ for\ fiances|bolero\ pass\ benefits\ for\ fiances|bolero\ pass\ benefit\ for\ fiancees|bolero\ pass\ benefits\ for\ fiancees|bolero\ pass\ benefit\ for\ roommates|bolero\ pass\ benefits\ for\ roommates|bolero\ pass\ benefit\ for\ housemates|bolero\ pass\ benefits\ for\ housemates|bolero\ pass\ benefit\ for\ neighbors|bolero\ pass\ benefits\ for\ neighbors|bolero\ pass\ benefit\ for\ neighbours|bolero\ pass\ benefits\ for\ neighbours|bolero\ pass\ benefit\ for\ guests|bolero\ pass\ benefits\ for\ guests|bolero\ pass\ benefit\ for\ visitors|bolero\ pass\ benefits\ for\ visitors|bolero\ pass\ benefit\ lounge|bolero\ pass\ benefits\ lounge|bolero\ pass\ benefit\ room|bolero\ pass\ benefits\ room|bolero\ pass\ benefit\ space|bolero\ pass\ benefits\ space|bolero\ pass\ benefit\ area|bolero\ pass\ benefits\ area|bolero\ pass\ benefit\ zone|bolero\ pass\ benefits\ zone|bolero\ pass\ benefit\ corner|bolero\ pass\ benefits\ corner|bolero\ pass\ benefit\ hub|bolero\ pass\ benefits\ hub|bolero\ pass\ benefit\ club|bolero\ pass\ benefits\ club|bolero\ pass\ benefit\ \$4000|bolero\ pass\ benefits\ \$4000|bolero\ pass\ benefit\ worth\ \$4000|bolero\ pass\ benefits\ worth\ \$4000|bolero\ pass\ benefit\ up\ to\ \$4000|bolero\ pass\ benefits\ up\ to\ \$4000|bolero\ pass\ benefit\ \$725|bolero\ pass\ benefits\ \$725|bolero\ pass\ benefit\ \$775|bolero\ pass\ benefits\ \$775|bolero\ pass\ benefit\ every\ fortnight|bolero\ pass\ benefits\ every\ fortnight|bolero\ pass\ benefit\ fortnightly|bolero\ pass\ benefits\ fortnightly|bolero\ pass\ benefit\ biweekly|bolero\ pass\ benefits\ biweekly|bolero\ pass\ benefit\ every\ two\ weeks|bolero\ pass\ benefits\ every\ two\ weeks|bolero\ pass\ benefit\ every\ two\ months|bolero\ pass\ benefits\ every\ two\ months|bolero\ pass\ benefit\~|bolero\ pass\ benefits\~|bolero\ pass\ benefit\*|bolero\ pass\ benefits\*|bolero\ pass\ benefit\ for\ landlords|bolero\ pass\ benefits\ for\ landlords|bolero\ pass\ benefit\ for\ landladies|bolero\ pass\ benefits\ for\ landladies|bolero\ pass\ benefit\ for\ tenants|bolero\ pass\ benefits\ for\ tenants|bolero\ pass\ benefit\ for\ renters|bolero\ pass\ benefits\ for\ renters|bolero\ pass\ benefit\ for\ homeowners|bolero\ pass\ benefits\ for\ homeowners|bolero\ pass\ benefit\ for\ residents|bolero\ pass\ benefits\ for\ residents|bolero\ pass\ benefit\ for\ occupants|bolero\ pass\ benefits\ for\ occupants|bolero\ pass\ benefit\ for\ dwellers|bolero\ pass\ benefits\ for\ dwellers|bolero\ pass\ benefit\ for\ lodgers|bolero\ pass\ benefits\ for\ lodgers|bolero\ pass\ benefit\ for\ boarders|bolero\ pass\ benefits\ for\ boarders|bolero\ pass\ benefit\ arena|bolero\ pass\ benefits\ arena|bolero\ pass\ benefit\ stadium|bolero\ pass\ benefits\ stadium|bolero\ pass\ benefit\ venue|bolero\ pass\ benefits\ venue|bolero\ pass\ benefit\ campus|bolero\ pass\ benefits\ campus|bolero\ pass\ benefit\ facility|bolero\ pass\ benefits\ facility|bolero\ pass\ benefit\ complex|bolero\ pass\ benefits\ complex|bolero\ pass\ benefit\ pavilion|bolero\ pass\ benefits\ pavilion|bolero\ pass\ benefit\ terrace|bolero\ pass\ benefits\ terrace|bolero\ pass\ benefit\ balcony|bolero\ pass\ benefits\ balcony|bolero\ pass\ benefit\ deck|bolero\ pass\ benefits\ deck|bolero\ pass\ benefit\ patio|bolero\ pass\ benefits\ patio|bolero\ pass\ benefit\ \$4500|bolero\ pass\ benefits\ \$4500|bolero\ pass\ benefit\ worth\ \$4500|bolero\ pass\ benefits\ worth\ \$4500|bolero\ pass\ benefit\ up\ to\ \$4500|bolero\ pass\ benefits\ up\ to\ \$4500|bolero\ pass\ benefit\ \$825|bolero\ pass\ benefits\ \$825|bolero\ pass\ benefit\ \$875|bolero\ pass\ benefits\ \$875|bolero\ pass\ benefit\ each\ quarter|bolero\ pass\ benefits\ each\ quarter|bolero\ pass\ benefit\ per\ quarter|bolero\ pass\ benefits\ per\ quarter|bolero\ pass\ benefit\ every\ semester|bolero\ pass\ benefits\ every\ semester|bolero\ pass\ benefit\ each\ semester|bolero\ pass\ benefits\ each\ semester|bolero\ pass\ benefit\ per\ semester|bolero\ pass\ benefits\ per\ semester|bolero\ pass\ benefit\ every\ trimester|bolero\ pass\ benefits\ every\ trimester|bolero\ pass\ benefit\^|bolero\ pass\ benefits\^|bolero\ pass\ benefit\#|bolero\ pass\ benefits\#|bolero\ pass\ benefit@|bolero\ pass\ benefits@|•bolero\ pass\ benefit|•bolero\ pass\ benefits|\*\ bolero\ pass\ benefit|\*\ bolero\ pass\ benefits|>\ bolero\ pass\ benefit|>\ bolero\ pass\ benefits|—\ bolero\ pass\ benefit|—\ bolero\ pass\ benefits|–\ bolero\ pass\ benefit|–\ bolero\ pass\ benefits|enjoy\ bolero\ pass\ benefit|enjoy\ bolero\ pass\ benefits|enjoy\ bolero\ pass\ benefit\ program|enjoy\ bolero\ pass\ benefits\ program|get\ bolero\ pass\ benefit|get\ bolero\ pass\ benefits|get\ bolero\ pass\ benefit\ program|get\ bolero\ pass\ benefits\ program|receive\ bolero\ pass\ benefit|receive\ bolero\ pass\ benefits|receive\ bolero\ pass\ benefit\ program|receive\ bolero\ pass\ benefits\ program|offering\ bolero\ pass\ benefit|offering\ bolero\ pass\ benefits|offering\ bolero\ pass\ benefit\ program|offering\ bolero\ pass\ benefits\ program|providing\ bolero\ pass\ benefit|providing\ bolero\ pass\ benefits|providing\ bolero\ pass\ benefit\ program|providing\ bolero\ pass\ benefits\ program|featuring\ bolero\ pass\ benefit|featuring\ bolero\ pass\ benefits|featuring\ bolero\ pass\ benefit\ program|featuring\ bolero\ pass\ benefits\ program|bolero\ pass\ benefit\ \&\ rewards|bolero\ pass\ benefits\ \&\ rewards|bolero\ pass\ benefit\ \+\ rewards|bolero\ pass\ benefits\ \+\ rewards|bolero\ pass\ benefit\ \&\ savings|bolero\ pass\ benefits\ \&\ savings|bolero\ pass\ benefit\ \+\ savings|bolero\ pass\ benefits\ \+\ savings|bolero\ pass\ benefit\ \&\ discounts|bolero\ pass\ benefits\ \&\ discounts|bolero\ pass\ benefit\ \+\ discounts|bolero\ pass\ benefits\ \+\ discounts|‹bolero\ pass\ benefit›|‹bolero\ pass\ benefits›|„bolero\ pass\ benefit“|„bolero\ pass\ benefits“|〈bolero\ pass\ benefit〉|〈bolero\ pass\ benefits〉|​bolero\ pass\ benefit|​bolero\ pass\ benefits|bolero\ pass\ benefit​|bolero\ pass\ benefits​|⁠bolero\ pass\ benefit|⁠bolero\ pass\ benefits|bolero\ pass\ benefit⁠|bolero\ pass\ benefits⁠|﻿bolero\ pass\ benefit|﻿bolero\ pass\ benefits|bolero\ pass\ benefit﻿|bolero\ pass\ benefits﻿|great\ bolero\ pass\ benefit|great\ bolero\ pass\ benefits|great\ bolero\ pass\ benefit\ program|discounted\ bolero\ pass\ benefit|discounted\ bolero\ pass\ benefits|discounted\ bolero\ pass\ benefit\ program|employer\-paid\ bolero\ pass\ benefit|employer\-paid\ bolero\ pass\ benefits|employer\-paid\ bolero\ pass\ benefit\ program|company\-paid\ bolero\ pass\ benefit|company\-paid\ bolero\ pass\ benefits|company\-paid\ bolero\ pass\ benefit\ program|exclusive\ bolero\ pass\ benefit|exclusive\ bolero\ pass\ benefits|exclusive\ bolero\ pass\ benefit\ program|premium\ bolero\ pass\ benefit|premium\ bolero\ pass\ benefits|premium\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ after\ probation|bolero\ pass\ benefits\ after\ probation|bolero\ pass\ benefit\ for\ part\-time\ employees|bolero\ pass\ benefits\ for\ part\-time\ employees|bolero\ pass\ benefit\ for\ full\-time\ employees|bolero\ pass\ benefits\ for\ full\-time\ employees|bolero\ pass\ benefit\?\?|bolero\ pass\ benefits\?\?|bolero\ pass\ benefits!\?|bolero\ pass\ benefit\ for\ customers|bolero\ pass\ benefits\ for\ customers|bolero\ pass\ benefit\ for\ clients|bolero\ pass\ benefits\ for\ clients|bolero\ pass\ benefits\ for\ members|bolero\ pass\ benefit\ for\ subscribers|bolero\ pass\ benefits\ for\ subscribers|bolero\ pass\ benefit\ for\ patrons|bolero\ pass\ benefits\ for\ patrons|bolero\ pass\ benefit\ for\ shoppers|bolero\ pass\ benefits\ for\ shoppers|bolero\ pass\ benefit\ for\ buyers|bolero\ pass\ benefits\ for\ buyers|bolero\ pass\ benefit\ for\ users|bolero\ pass\ benefits\ for\ users|bolero\ pass\ benefit\ studio|bolero\ pass\ benefits\ studio|bolero\ pass\ benefit\ gymnasium|bolero\ pass\ benefits\ gymnasium|bolero\ pass\ benefit\ courtyard|bolero\ pass\ benefits\ courtyard|bolero\ pass\ benefit\ garden|bolero\ pass\ benefits\ garden|bolero\ pass\ benefit\ rooftop|bolero\ pass\ benefits\ rooftop|bolero\ pass\ benefit\ clubhouse|bolero\ pass\ benefits\ clubhouse|bolero\ pass\ benefit\ lodge|bolero\ pass\ benefits\ lodge|bolero\ pass\ benefit\ resort|bolero\ pass\ benefits\ resort|bolero\ pass\ benefit\ \$5000|bolero\ pass\ benefits\ \$5000|bolero\ pass\ benefit\ worth\ \$5000|bolero\ pass\ benefits\ worth\ \$5000|bolero\ pass\ benefit\ up\ to\ \$5000|bolero\ pass\ benefits\ up\ to\ \$5000|bolero\ pass\ benefit\ \$925|bolero\ pass\ benefits\ \$925|bolero\ pass\ benefit\ \$975|bolero\ pass\ benefits\ \$975|bolero\ pass\ benefit\ per\ annum|bolero\ pass\ benefits\ per\ annum|bolero\ pass\ benefit\ each\ trimester|bolero\ pass\ benefits\ each\ trimester|bolero\ pass\ benefit\ per\ trimester|bolero\ pass\ benefits\ per\ trimester|bolero\ pass\ benefit\ every\ academic\ year|bolero\ pass\ benefits\ every\ academic\ year|bolero\ pass\ benefit\ each\ academic\ year|bolero\ pass\ benefits\ each\ academic\ year|claim\ bolero\ pass\ benefit|claim\ bolero\ pass\ benefits|redeem\ bolero\ pass\ benefit|redeem\ bolero\ pass\ benefits|unlock\ bolero\ pass\ benefit|unlock\ bolero\ pass\ benefits|access\ bolero\ pass\ benefit|access\ bolero\ pass\ benefits|explore\ bolero\ pass\ benefit|explore\ bolero\ pass\ benefits|discover\ bolero\ pass\ benefit|discover\ bolero\ pass\ benefits|bolero\ pass\ benefit\ \&\ bonuses|bolero\ pass\ benefits\ \&\ bonuses|bolero\ pass\ benefit\ \+\ bonuses|bolero\ pass\ benefits\ \+\ bonuses|bolero\ pass\ benefit\ \&\ offers|bolero\ pass\ benefits\ \&\ offers|bolero\ pass\ benefit\ \+\ offers|bolero\ pass\ benefits\ \+\ offers|bolero\ pass\ benefit\ \&\ deals|bolero\ pass\ benefits\ \&\ deals|bolero\ pass\ benefit\ \+\ deals|bolero\ pass\ benefits\ \+\ deals|《bolero\ pass\ benefit》|《bolero\ pass\ benefits》|「bolero\ pass\ benefit」|「bolero\ pass\ benefits」|【bolero\ pass\ benefit】|【bolero\ pass\ benefits】|bolero\ pass\ benefit%|bolero\ pass\ benefits%|amazing\ bolero\ pass\ benefit|amazing\ bolero\ pass\ benefits|amazing\ bolero\ pass\ benefit\ program|wonderful\ bolero\ pass\ benefit|wonderful\ bolero\ pass\ benefits|wonderful\ bolero\ pass\ benefit\ program|outstanding\ bolero\ pass\ benefit|outstanding\ bolero\ pass\ benefits|outstanding\ bolero\ pass\ benefit\ program|exceptional\ bolero\ pass\ benefit|exceptional\ bolero\ pass\ benefits|exceptional\ bolero\ pass\ benefit\ program|special\ bolero\ pass\ benefit|special\ bolero\ pass\ benefits|special\ bolero\ pass\ benefit\ program|unique\ bolero\ pass\ benefit|unique\ bolero\ pass\ benefits|unique\ bolero\ pass\ benefit\ program|\$200\ bolero\ pass\ benefit|\$200\ bolero\ pass\ benefits|\$500\ bolero\ pass\ benefit|\$500\ bolero\ pass\ benefits|bolero\ pass\ benefit\ up\ to\ \$500|bolero\ pass\ benefits\ up\ to\ \$500|bolero\ pass\ benefit\ on\ fridays|bolero\ pass\ benefits\ on\ fridays|bolero\ pass\ benefit\ on\ weekends|bolero\ pass\ benefits\ on\ weekends|bolero\ pass\ benefit\ every\ friday|bolero\ pass\ benefit\ each\ friday|bolero\ pass\ benefit\ for\ athletes|bolero\ pass\ benefits\ for\ athletes|bolero\ pass\ benefit\ for\ players|bolero\ pass\ benefits\ for\ players|bolero\ pass\ benefit\ for\ coaches|bolero\ pass\ benefits\ for\ coaches|bolero\ pass\ benefit\ for\ referees|bolero\ pass\ benefits\ for\ referees|bolero\ pass\ benefit\ for\ spectators|bolero\ pass\ benefits\ for\ spectators|bolero\ pass\ benefit\ for\ fans|bolero\ pass\ benefits\ for\ fans|bolero\ pass\ benefit\ for\ supporters|bolero\ pass\ benefits\ for\ supporters|bolero\ pass\ benefit\ field|bolero\ pass\ benefits\ field|bolero\ pass\ benefit\ court|bolero\ pass\ benefits\ court|bolero\ pass\ benefit\ pitch|bolero\ pass\ benefits\ pitch|bolero\ pass\ benefit\ rink|bolero\ pass\ benefits\ rink|bolero\ pass\ benefit\ pool|bolero\ pass\ benefits\ pool|bolero\ pass\ benefit\ track|bolero\ pass\ benefits\ track|bolero\ pass\ benefit\ trail|bolero\ pass\ benefits\ trail|bolero\ pass\ benefit\ beach|bolero\ pass\ benefits\ beach|bolero\ pass\ benefit\ \$5500|bolero\ pass\ benefits\ \$5500|bolero\ pass\ benefit\ worth\ \$5500|bolero\ pass\ benefits\ worth\ \$5500|bolero\ pass\ benefit\ up\ to\ \$5500|bolero\ pass\ benefits\ up\ to\ \$5500|bolero\ pass\ benefit\ \$1025|bolero\ pass\ benefits\ \$1025|bolero\ pass\ benefit\ \$1075|bolero\ pass\ benefits\ \$1075|bolero\ pass\ benefit\ each\ season|bolero\ pass\ benefits\ each\ season|bolero\ pass\ benefit\ per\ season|bolero\ pass\ benefits\ per\ season|bolero\ pass\ benefit\ every\ term|bolero\ pass\ benefits\ every\ term|bolero\ pass\ benefit\ each\ term|bolero\ pass\ benefits\ each\ term|bolero\ pass\ benefit\ per\ term|bolero\ pass\ benefits\ per\ term|join\ bolero\ pass\ benefit|join\ bolero\ pass\ benefits|try\ bolero\ pass\ benefit|try\ bolero\ pass\ benefits|book\ bolero\ pass\ benefit|book\ bolero\ pass\ benefits|reserve\ bolero\ pass\ benefit|reserve\ bolero\ pass\ benefits|schedule\ bolero\ pass\ benefit|schedule\ bolero\ pass\ benefits|attend\ bolero\ pass\ benefit|attend\ bolero\ pass\ benefits|bolero\ pass\ benefit\ \&\ prizes|bolero\ pass\ benefits\ \&\ prizes|bolero\ pass\ benefit\ \+\ prizes|bolero\ pass\ benefits\ \+\ prizes|bolero\ pass\ benefit\ \&\ gifts|bolero\ pass\ benefits\ \&\ gifts|bolero\ pass\ benefit\ \+\ gifts|bolero\ pass\ benefits\ \+\ gifts|bolero\ pass\ benefit\ \&\ treats|bolero\ pass\ benefits\ \&\ treats|bolero\ pass\ benefit\ \+\ treats|bolero\ pass\ benefits\ \+\ treats|〔bolero\ pass\ benefit〕|〔bolero\ pass\ benefits〕|『bolero\ pass\ benefit』|『bolero\ pass\ benefits』|bolero\ pass\ benefit_|bolero\ pass\ benefits_|bolero\ pass\ benefit>|bolero\ pass\ benefits>|our\ weekly\ bolero\ pass\ benefit|our\ weekly\ bolero\ pass\ benefits|our\ monthly\ bolero\ pass\ benefit|our\ monthly\ bolero\ pass\ benefits|bolero\ pass\ benefits\ of\ \$75|weekly\ bolero\ pass\ benefits\ package|bolero\ pass\ benefit\ for\ casual\ staff|bolero\ pass\ benefits\ for\ casual\ staff|bolero\ pass\ benefit\ for\ agency\ staff|bolero\ pass\ benefits\ for\ agency\ staff|bolero\ pass\ benefit\ for\ associates|bolero\ pass\ benefits\ for\ associates|bolero\ pass\ benefit\ for\ consultants|bolero\ pass\ benefits\ for\ consultants|bolero\ pass\ benefit\ for\ bar\ staff|bolero\ pass\ benefits\ for\ bar\ staff|bolero\ pass\ benefit\ for\ leadership|bolero\ pass\ benefits\ for\ leadership|bolero\ pass\ benefit\ for\ supervisors|bolero\ pass\ benefits\ for\ supervisors|bolero\ pass\ benefit\ of\ 200\ dollars|bolero\ pass\ benefits\ of\ 200\ dollars|bolero\ pass\ benefit\ for\ employees\ only|bolero\ pass\ benefits\ for\ employees\ only|bolero\ pass\ benefit\ up\ to\ \$50|bolero\ pass\ benefits\ up\ to\ \$50|bolero\ pass\ benefit\ \$50|bolero\ pass\ benefits\ \$50|bolero\ pass\ benefit\ \-\ free|bolero\ pass\ benefits\ \-\ free|bolero\ pass\ benefit\ starting\ now|bolero\ pass\ benefits\ starting\ now|unlimited\ bolero\ pass\ benefit|unlimited\ bolero\ pass\ benefits|unlimited\ bolero\ pass\ benefit\ program|full\ bolero\ pass\ benefit|full\ bolero\ pass\ benefits|full\ bolero\ pass\ benefit\ program|comprehensive\ bolero\ pass\ benefit|comprehensive\ bolero\ pass\ benefits|comprehensive\ bolero\ pass\ benefit\ program|onsite\ bolero\ pass\ benefit|onsite\ bolero\ pass\ benefits|onsite\ bolero\ pass\ benefit\ program|on\-site\ bolero\ pass\ benefit|on\-site\ bolero\ pass\ benefits|on\-site\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ programme|bolero\ pass\ benefits\ programme|bolero\ pass\ benefit\ programmes|bolero\ pass\ benefit\ \(annual\)|bolero\ pass\ benefits\ \(annual\)|bolero\ pass\ benefit\ covered|bolero\ pass\ benefits\ covered|bolero\ pass\ benefit\ upon\ joining|bolero\ pass\ benefits\ upon\ joining|bolero\ pass\ benefit\ on\ joining|bolero\ pass\ benefit\ when\ you\ join|bolero\ pass\ benefit\ program:|bolero\ pass\ benefit\ program\?|bolero\ pass\ benefits\ program:|\*\*bolero\ pass\ benefit\ program\*\*|\*bolero\ pass\ benefit\ program\*|bolero\ pass\ benefit\ deals|bolero\ pass\ benefit\ offers|bolero\ pass\ benefits\ deals|bolero\ pass\ benefits\ offers|bolero\ pass\ benefit\ included\?|bolero\ pass\ benefits\ included\?|bolero\ passes\ benefit|bolero\ passes\ benefits|bolero\ pass\ benefit\ guaranteed|bolero\ pass\ benefits\ guaranteed|bolero\ pass\ benefit\ on\ us|bolero\ pass\ benefits\ on\ us|bolero\ pass\ benefit\ too|bolero\ pass\ benefits\ too|bolero\ pass\ benefit\ in\ pay|bolero\ pass\ benefits\ in\ pay|bolero\ pass\ benefit\ \(level\ 2\)|bolero\ pass\ benefits\ \(level\ 2\)|bolero\ pass\ benefit\ level\ 2|bolero\ pass\ benefits\ level\ 2|bolero\ pass\ benefit\ \(level\ 3\)|bolero\ pass\ benefit\ level\ 3|bolero\ pass\ benefit\ \(optional\)|bolero\ pass\ benefits\ \(optional\)|bolero\ pass\ benefit\ \(voluntary\)|bolero\ pass\ benefits\ \(voluntary\)|bolero\ pass\ benefit\ \(elective\)|bolero\ pass\ benefits\ \(elective\)|bolero\ pass\ benefit\ \(extra\)|bolero\ pass\ benefits\ \(extra\)|bolero\ pass\ benefit\ \(bonus\)|bolero\ pass\ benefits\ \(bonus\)|bolero\ pass\ benefit\ \(additional\)|bolero\ pass\ benefits\ \(additional\)|bolero\ pass\ benefit\ \(available\)|bolero\ pass\ benefits\ \(available\)|bolero\ pass\ benefit\ \(offered\)|bolero\ pass\ benefits\ \(offered\)|bolero\ pass\ benefit\ \(provided\)|bolero\ pass\ benefits\ \(provided\)|bolero\ pass\ benefit\ \(complimentary\)|bolero\ pass\ benefits\ \(complimentary\)|bolero\ pass\ benefit\ \(free\ of\ charge\)|bolero\ pass\ benefits\ \(free\ of\ charge\)|bolero\ pass\ benefit\ \(at\ no\ cost\)|bolero\ pass\ benefits\ \(at\ no\ cost\)|bolero\ pass\ benefit\ \(where\ applicable\)|bolero\ pass\ benefits\ \(where\ applicable\)|bolero\ pass\ benefit\ \(subject\ to\ availability\)|bolero\ pass\ benefits\ \(subject\ to\ availability\)|bolero\ pass\ benefit\ \(terms\ apply\)|bolero\ pass\ benefits\ \(terms\ apply\)|bolero\ pass\ benefit\ optional|bolero\ pass\ benefits\ optional|optional\ bolero\ pass\ benefit|optional\ bolero\ pass\ benefits|bolero\ pass\ optional\ benefit|bolero\ pass\ optional\ benefits|bolero\ pass\ benefit\ as\ an\ extra|bolero\ pass\ benefits\ as\ an\ extra|bolero\ pass\ benefit\ as\ a\ bonus|bolero\ pass\ benefits\ as\ a\ bonus|bolero\ pass\ benefit\ where\ applicable|bolero\ pass\ benefits\ where\ applicable|bolero\ pass\ benefit\ subject\ to\ availability|bolero\ pass\ benefits\ subject\ to\ availability|bolero\ pass\ benefit\ terms\ apply|bolero\ pass\ benefits\ terms\ apply|bolero\ pass\ benefit\ at\ no\ extra\ cost|bolero\ pass\ benefits\ at\ no\ extra\ cost|bolero\ pass\ benefit\ free\ of\ charge|bolero\ pass\ benefits\ free\ of\ charge|bolero\ pass\ benefit\ at\ no\ charge|bolero\ pass\ benefits\ at\ no\ charge|bolero\ pass\ benefit\ as\ part\ of\ compensation|bolero\ pass\ benefits\ as\ part\ of\ compensation|bolero\ pass\ benefit\ available\ now|bolero\ pass\ benefits\ available\ now|bolero\ pass\ benefit\ to\ employees|bolero\ pass\ benefits\ to\ employees|bolero\ pass\ benefit\ offering|bolero\ pass\ benefits\ offering|bolero\ pass\ benefit\ as\ well|bolero\ pass\ benefits\ as\ well|bolero\ pass\ benefit\ daily|bolero\ pass\ benefits\ daily|bolero\ pass\ benefit\ at\ work|bolero\ pass\ benefits\ at\ work|bolero\ pass\ benefit\ on\ site|bolero\ pass\ benefits\ on\ site|bolero\ pass\ benefit\ program\ at\ work|bolero\ pass\ benefit\ program\ on\ site|bolero\ pass\ benefit—included|bolero\ pass\ benefits—included|bolero\ pass\ benefit\ \&\ program|bolero\ pass\ benefits\ \&\ program|bolero\ pass\ benefit\ \(no\ cost\)|bolero\ pass\ benefits\ \(no\ cost\)|bolero\ pass\ benefit\ for\ the\ season|bolero\ pass\ benefits\ for\ the\ season|bolero\ pass\ benefit\ annual|bolero\ pass\ benefits\ annual|eligible\ for\ bolero\ pass\ benefit|eligible\ for\ bolero\ pass\ benefits|bolero\ pass\ benefit\ eligible|bolero\ pass\ benefits\ eligible|free\ bolero\ pass\ benefit\ \(optional\)|free\ bolero\ pass\ benefits\ \(optional\)|bolero\ pass\ benefit\ \(perk\)|bolero\ pass\ benefits\ \(perk\)|bolero\ pass\ benefit\ \(yearly\)|bolero\ pass\ benefits\ \(yearly\)|bolero\ pass\ benefit\ \(seasonal\)|bolero\ pass\ benefits\ \(seasonal\)|bolero\ pass\ benefit\ \(unlimited\)|bolero\ pass\ benefits\ \(unlimited\)|bolero\ pass\ benefit\ \(for\ all\)|bolero\ pass\ benefits\ \(for\ all\)|bolero\ pass\ benefit\ \(season\)|bolero\ pass\ benefits\ \(season\)|bolero\ pass\ benefit\ for\ cousin|bolero\ pass\ benefits\ for\ cousin|bolero\ pass\ benefit\ for\ son|bolero\ pass\ benefits\ for\ son|bolero\ pass\ benefit\ for\ daughter|bolero\ pass\ benefits\ for\ daughter|bolero\ pass\ benefit\ for\ brother|bolero\ pass\ benefits\ for\ brother|bolero\ pass\ benefit\ for\ sister|bolero\ pass\ benefits\ for\ sister|bolero\ pass\ benefit\ for\ husband|bolero\ pass\ benefits\ for\ husband|bolero\ pass\ benefit\ for\ wife|bolero\ pass\ benefits\ for\ wife|bolero\ pass\ benefit\ for\ niece|bolero\ pass\ benefits\ for\ niece|bolero\ pass\ benefit\ for\ nephew|bolero\ pass\ benefits\ for\ nephew|bolero\ pass\ benefit\ for\ uncle|bolero\ pass\ benefits\ for\ uncle|bolero\ pass\ benefit\ for\ aunt|bolero\ pass\ benefits\ for\ aunt|bolero\ pass\ benefit\ for\ grandchild|bolero\ pass\ benefits\ for\ grandchild|bolero\ pass\ benefit\ for\ sibling|bolero\ pass\ benefits\ for\ sibling|bolero\ pass\ benefit\ for\ parent|bolero\ pass\ benefits\ for\ parent|bolero\ pass\ benefit\ for\ mother|bolero\ pass\ benefits\ for\ mother|bolero\ pass\ benefit\ for\ father|bolero\ pass\ benefits\ for\ father|bolero\ pass\ benefit\ for\ child|bolero\ pass\ benefits\ for\ child|bolero\ pass\ benefit\ for\ spouse|bolero\ pass\ benefits\ for\ spouse|bolero\ pass\ benefit\ for\ partner|bolero\ pass\ benefits\ for\ partner|bolero\ pass\ benefit\ for\ dependent|bolero\ pass\ benefits\ for\ dependent|bolero\ pass\ benefit\ for\ retiree|bolero\ pass\ benefits\ for\ retiree|bolero\ pass\ benefit\ for\ veteran|bolero\ pass\ benefits\ for\ veteran|bolero\ pass\ benefit\ for\ senior|bolero\ pass\ benefits\ for\ senior|bolero\ pass\ benefit\ for\ grandparent|bolero\ pass\ benefits\ for\ grandparent|bolero\ pass\ benefit\ for\ toddler|bolero\ pass\ benefits\ for\ toddler|bolero\ pass\ benefit\ for\ infant|bolero\ pass\ benefits\ for\ infant|bolero\ pass\ benefit\ for\ baby|bolero\ pass\ benefits\ for\ baby|bolero\ pass\ benefit\ for\ teen|bolero\ pass\ benefits\ for\ teen|bolero\ pass\ benefit\ for\ teenager|bolero\ pass\ benefits\ for\ teenager|bolero\ pass\ benefit\ for\ adult|bolero\ pass\ benefits\ for\ adult|bolero\ pass\ benefit\ for\ woman|bolero\ pass\ benefits\ for\ woman|bolero\ pass\ benefit\ for\ man|bolero\ pass\ benefits\ for\ man|bolero\ pass\ benefit\ for\ girl|bolero\ pass\ benefits\ for\ girl|bolero\ pass\ benefit\ for\ boy|bolero\ pass\ benefits\ for\ boy|bolero\ pass\ benefit\ for\ your\ family|bolero\ pass\ benefits\ for\ your\ family|bolero\ pass\ benefit\ for\ family|bolero\ pass\ benefits\ for\ family|bolero\ pass\ benefit\ for\ your\ friends|bolero\ pass\ benefits\ for\ your\ friends|bolero\ pass\ benefit\ program\ included|bolero\ pass\ benefits\ program\ included|bolero\ pass\ benefit\ package\ included|bolero\ pass\ benefits\ package\ included|bolero\ pass\ benefit\ plan\ included|bolero\ pass\ benefits\ plan\ included|bolero\ pass\ benefit\ for\ coworkers|bolero\ pass\ benefits\ for\ coworkers|bolero\ pass\ benefit\ for\ co\-workers|bolero\ pass\ benefits\ for\ co\-workers|bolero\ pass\ benefit\ for\ coworker|bolero\ pass\ benefits\ for\ coworker|bolero\ pass\ benefit\ tomorrow|bolero\ pass\ benefits\ tomorrow|bolero\ pass\ benefit\ forever|bolero\ pass\ benefits\ forever|bolero\ pass\ benefit\ plus|bolero\ pass\ benefits\ plus|bolero\ pass\ benefit\ tonight|bolero\ pass\ benefits\ tonight|bolero\ pass\ benefit\ always|bolero\ pass\ benefits\ always|bolero\ pass\ benefit\ gym|bolero\ pass\ benefits\ gym|bolero\ pass\ benefit\ \(gym\)|bolero\ pass\ benefits\ \(gym\)|bolero\ pass\ benefit\ for\ friend|bolero\ pass\ benefits\ for\ friend|bolero\ pass\ benefit\ for\ friends|bolero\ pass\ benefits\ for\ friends|bolero\ pass\ benefit\ for\ grandma|bolero\ pass\ benefits\ for\ grandma|bolero\ pass\ benefit\ for\ grandpa|bolero\ pass\ benefits\ for\ grandpa|bolero\ pass\ benefit\ for\ roommate|bolero\ pass\ benefits\ for\ roommate|bolero\ pass\ benefit\ for\ boyfriend|bolero\ pass\ benefits\ for\ boyfriend|bolero\ pass\ benefit\ for\ girlfriend|bolero\ pass\ benefits\ for\ girlfriend|bolero\ pass\ benefit\ of\ \$650|bolero\ pass\ benefits\ of\ \$650|bolero\ pass\ benefit\ worth\ \$650|bolero\ pass\ benefits\ worth\ \$650|bolero\ pass\ benefit\ up\ to\ \$650|bolero\ pass\ benefits\ up\ to\ \$650|bolero\ pass\ benefit\ \$650|bolero\ pass\ benefits\ \$650|bolero\ pass\ benefit\ of\ \$750|bolero\ pass\ benefits\ of\ \$750|bolero\ pass\ benefit\ worth\ \$750|bolero\ pass\ benefits\ worth\ \$750|bolero\ pass\ benefit\ up\ to\ \$750|bolero\ pass\ benefits\ up\ to\ \$750|bolero\ pass\ benefit\ \$750|bolero\ pass\ benefits\ \$750|bolero\ pass\ benefit\ of\ \$850|bolero\ pass\ benefits\ of\ \$850|bolero\ pass\ benefit\ worth\ \$850|bolero\ pass\ benefits\ worth\ \$850|bolero\ pass\ benefit\ up\ to\ \$850|bolero\ pass\ benefits\ up\ to\ \$850|bolero\ pass\ benefit\ \$850|bolero\ pass\ benefits\ \$850|bolero\ pass\ benefit\ \(pool\)|bolero\ pass\ benefits\ \(pool\)|bolero\ pass\ benefit\ \(court\)|bolero\ pass\ benefits\ \(court\)|bolero\ pass\ benefit\ \(field\)|bolero\ pass\ benefits\ \(field\)|bolero\ pass\ benefit\ \(track\)|bolero\ pass\ benefits\ \(track\)|bolero\ pass\ benefit\ \(rink\)|bolero\ pass\ benefits\ \(rink\)|bolero\ pass\ benefit\ \(studio\)|bolero\ pass\ benefits\ \(studio\)|bolero\ pass\ benefit"|bolero\ pass\ benefits"|bolero\ pass\ benefit'|bolero\ pass\ benefits'|bolero\ pass\ benefit\]|bolero\ pass\ benefits\]|bolero\ pass\ benefit\}|bolero\ pass\ benefits\}|bolero\ pass\ benefit”|bolero\ pass\ benefits”|bolero\ pass\ benefit’|bolero\ pass\ benefits’|bolero\ pass\ benefit»|bolero\ pass\ benefits»|employer\ bolero\ pass\ benefit|employer\ bolero\ pass\ benefits|bolero\ pass\ benefit\ paid|bolero\ pass\ benefits\ paid|bolero\ pass\ benefit\ quarterly|bolero\ pass\ benefits\ quarterly|bolero\ pass\ benefit\ 2x\ a\ month|bolero\ pass\ benefits\ 2x\ a\ month|bolero\ pass\ benefit\ 2x\ per\ month|bolero\ pass\ benefits\ 2x\ per\ month|bolero\ pass\ benefit\ 2x\ monthly|bolero\ pass\ benefits\ 2x\ monthly|\-\ bolero\ pass\ benefit|\-\ bolero\ pass\ benefits|•\ bolero\ pass\ benefit|•\ bolero\ pass\ benefits|·\ bolero\ pass\ benefit|·\ bolero\ pass\ benefits|bolero\ pass\ benefit\ —|bolero\ pass\ benefits\ —|bolero\ pass\ benefit\ •|bolero\ pass\ benefits\ •|bolero\ pass\ benefit\ \(sauna\)|bolero\ pass\ benefits\ \(sauna\)|bolero\ pass\ benefit\ \(spa\)|bolero\ pass\ benefits\ \(spa\)|bolero\ pass\ benefit\ sauna|bolero\ pass\ benefits\ sauna|bolero\ pass\ benefit\ spa|bolero\ pass\ benefits\ spa|bolero\ pass\ benefit\ for\ pets|bolero\ pass\ benefits\ for\ pets|bolero\ pass\ benefit\ for\ pet|bolero\ pass\ benefits\ for\ pet|bolero\ pass\ benefit\ plus\ perks|bolero\ pass\ benefits\ plus\ perks|bolero\ pass\ benefit\ plus\ benefits|bolero\ pass\ benefits\ plus\ benefits|bolero\ pass\ benefit\ plus\ extras|bolero\ pass\ benefits\ plus\ extras|bolero\ pass\ benefit\ plus\ rewards|bolero\ pass\ benefits\ plus\ rewards|bolero\ pass\ benefit\ plus\ bonuses|bolero\ pass\ benefits\ plus\ bonuses|bolero\ pass\ benefit\ of\ \$450|bolero\ pass\ benefits\ of\ \$450|bolero\ pass\ benefit\ worth\ \$450|bolero\ pass\ benefits\ worth\ \$450|bolero\ pass\ benefit\ up\ to\ \$450|bolero\ pass\ benefits\ up\ to\ \$450|bolero\ pass\ benefit\ \$450|bolero\ pass\ benefits\ \$450|bolero\ pass\ benefit\ of\ \$550|bolero\ pass\ benefits\ of\ \$550|bolero\ pass\ benefit\ worth\ \$550|bolero\ pass\ benefits\ worth\ \$550|bolero\ pass\ benefit\ up\ to\ \$550|bolero\ pass\ benefits\ up\ to\ \$550|bolero\ pass\ benefit\ \$550|bolero\ pass\ benefits\ \$550|bolero\ pass\ benefit\ of\ \$350|bolero\ pass\ benefits\ of\ \$350|bolero\ pass\ benefit\ worth\ \$350|bolero\ pass\ benefits\ worth\ \$350|bolero\ pass\ benefit\ up\ to\ \$350|bolero\ pass\ benefits\ up\ to\ \$350|bolero\ pass\ benefit\ \$350|bolero\ pass\ benefits\ \$350|\$350\ bolero\ pass\ benefit|\$350\ bolero\ pass\ benefits|up\ to\ \$350\ bolero\ pass\ benefit|up\ to\ \$350\ bolero\ pass\ benefits|bolero\ pass\ benefit\ of\ \$1050|bolero\ pass\ benefits\ of\ \$1050|bolero\ pass\ benefit\ worth\ \$1050|bolero\ pass\ benefits\ worth\ \$1050|bolero\ pass\ benefit\ up\ to\ \$1050|bolero\ pass\ benefits\ up\ to\ \$1050|bolero\ pass\ benefit\ \$1050|bolero\ pass\ benefits\ \$1050|\$1050\ bolero\ pass\ benefit|\$1050\ bolero\ pass\ benefits|up\ to\ \$1050\ bolero\ pass\ benefit|up\ to\ \$1050\ bolero\ pass\ benefits|bolero\ pass\ benefit\ for\ dogs|bolero\ pass\ benefits\ for\ dogs|bolero\ pass\ benefit\ for\ cats|bolero\ pass\ benefits\ for\ cats|bolero\ pass\ benefit\ for\ pet\ owners|bolero\ pass\ benefits\ for\ pet\ owners|bolero\ pass\ benefit\ \(dogs\)|bolero\ pass\ benefits\ \(dogs\)|bolero\ pass\ benefit\ \(cats\)|bolero\ pass\ benefits\ \(cats\)|bolero\ pass\ benefit\ 3x\ a\ month|bolero\ pass\ benefits\ 3x\ a\ month|bolero\ pass\ benefit\ 3x\ per\ month|bolero\ pass\ benefits\ 3x\ per\ month|bolero\ pass\ benefit\ 3x\ monthly|bolero\ pass\ benefits\ 3x\ monthly|bolero\ pass\ benefit\ twice\ per\ month|bolero\ pass\ benefits\ twice\ per\ month|bolero\ pass\ benefit\ once\ per\ month|bolero\ pass\ benefits\ once\ per\ month|bolero\ pass\ benefit\ for\ teams|bolero\ pass\ benefits\ for\ teams|bolero\ pass\ benefit\ for\ the\ teams|bolero\ pass\ benefits\ for\ the\ teams|bolero\ pass\ benefit\ payment|bolero\ pass\ benefits\ payment|bolero\ pass\ benefit\ payments|bolero\ pass\ benefits\ payments|bolero\ pass\ benefit\ contribution|bolero\ pass\ benefits\ contribution|bolero\ pass\ benefit\ contributions|bolero\ pass\ benefits\ contributions|bolero\ pass\ benefit\ program\ \$400|bolero\ pass\ benefits\ program\ \$400|bolero\ pass\ benefit\ package\ \$400|bolero\ pass\ benefits\ package\ \$400|bolero\ pass\ benefit\ plan\ \$400|bolero\ pass\ benefits\ plan\ \$400|bolero\ pass\ benefit\ program\ worth\ \$400|bolero\ pass\ benefits\ program\ worth\ \$400|bolero\ pass\ benefit\ package\ worth\ \$400|bolero\ pass\ benefits\ package\ worth\ \$400|free\ bolero\ pass\ benefit\ \$400|free\ bolero\ pass\ benefits\ \$400|bolero\ pass\ benefit\ for\ staff\?|bolero\ pass\ benefits\ for\ staff\?|bolero\ pass\ benefit\ for\ employees\?|bolero\ pass\ benefits\ for\ employees\?|bolero\ pass\ benefit\ for\ staff:|bolero\ pass\ benefits\ for\ staff:|bolero\ pass\ benefit\ for\ employees:|bolero\ pass\ benefits\ for\ employees:|bolero\ pass\ benefit\ for\ team\?|bolero\ pass\ benefits\ for\ team\?|bolero\ pass\ benefit\ for\ teams\?|bolero\ pass\ benefits\ for\ teams\?|bolero\ pass\ benefits\ for\ directors|bolero\ pass\ benefits\ on\ joining|the\ bolero\ pass\ benefits\ for\ employees|bolero\ pass\ benefits\ package\ provided|bolero\ pass\ benefits\ for\ gig\ workers|bolero\ pass\ benefits\ worth\ \$200|bolero\ pass\ benefits\ program\ on\ site|bolero\ pass\ benefit\ \$250|bolero\ pass\ benefit\ for\ ferrets|bolero\ pass\ benefits\ for\ ferrets|bolero\ pass\ benefit\ administration|bolero\ pass\ benefits\ administration|bolero\ pass\ benefit\ provided\ monthly|bolero\ pass\ benefits\ provided\ monthly|bolero\ pass\ benefits\ for\ nurses|bolero\ pass\ benefits\ for\ drivers|bolero\ pass\ benefit\ for\ all\ nurses|bolero\ pass\ benefits\ for\ all\ nurses|bolero\ pass\ benefit\ of\ \$12345|bolero\ pass\ benefits\ of\ \$12345|bolero\ pass\ benefit\ worth\ \$12345|bolero\ pass\ benefits\ worth\ \$12345|bolero\ pass\ benefit\ up\ to\ \$12345|bolero\ pass\ benefits\ up\ to\ \$12345|bolero\ pass\ benefit\ \$12345|bolero\ pass\ benefits\ \$12345|\$12345\ bolero\ pass\ benefit|\$12345\ bolero\ pass\ benefits|up\ to\ \$12345\ bolero\ pass\ benefit|up\ to\ \$12345\ bolero\ pass\ benefits|a\ bolero\-pass\-benefits|a\ bolero\-pass\-benefit\ program|a\ bolero\-pass\-benefits\ program|a\ bolero\-pass\-benefit\ plan|a\ bolero\-pass\-benefits\ plan|a\ bolero\-pass\-benefit\ package|a\ bolero\-pass\-benefits\ package|the\ bolero\-pass\-benefit\ program|the\ bolero\-pass\-benefits\ program|the\ bolero\-pass\-benefit\ plan|the\ bolero\-pass\-benefits\ plan|the\ bolero\-pass\-benefit\ package|the\ bolero\-pass\-benefits\ package|complimentary\ bolero\ pass\ benefit\ for\ volunteers|complimentary\ bolero\ pass\ benefits\ for\ volunteers|complimentary\ bolero\ pass\ benefit\ for\ dependents|complimentary\ bolero\ pass\ benefits\ for\ dependents|complimentary\ bolero\ pass\ benefit\ for\ staff|complimentary\ bolero\ pass\ benefits\ for\ staff|complimentary\ bolero\ pass\ benefit\ for\ employees|complimentary\ bolero\ pass\ benefits\ for\ employees|complimentary\ bolero\-pass\-benefit|complimentary\ bolero\-pass\-benefits|yearly\ bolero\ pass\ benefit\ for\ volunteers|yearly\ bolero\ pass\ benefits\ for\ volunteers|yearly\ bolero\ pass\ benefit\ for\ dependents|yearly\ bolero\ pass\ benefits\ for\ dependents|yearly\ bolero\ pass\ benefit\ for\ staff|yearly\ bolero\ pass\ benefits\ for\ staff|yearly\ bolero\ pass\ benefit\ for\ employees|yearly\ bolero\ pass\ benefits\ for\ employees|yearly\ bolero\-pass\-benefit|yearly\ bolero\-pass\-benefits|bolero\ pass\ benefit\ for\ all\ volunteers|bolero\ pass\ benefits\ for\ all\ volunteers|bolero\ pass\ benefit\ for\ all\ dependents|bolero\ pass\ benefits\ for\ all\ dependents|bolero\ pass\ benefit\ program\ for\ volunteers|bolero\ pass\ benefits\ program\ for\ volunteers|bolero\ pass\ benefit\ program\ for\ dependents|bolero\ pass\ benefits\ program\ for\ dependents|bolero\ pass\ benefit\ plan\ for\ volunteers|bolero\ pass\ benefits\ plan\ for\ volunteers|bolero\ pass\ benefit\ plan\ for\ dependents|bolero\ pass\ benefits\ plan\ for\ dependents|the\ bolero\ pass\-benefit|free\ bolero\-pass\-benefit|free\ bolero\-pass\-benefits|monthly\ bolero\-pass\-benefit|monthly\ bolero\-pass\-benefits|our\ bolero\-pass\-benefit|our\ bolero\-pass\-benefits|your\ bolero\-pass\-benefit|your\ bolero\-pass\-benefits|with\ bolero\-pass\-benefit|with\ bolero\-pass\-benefits|includes\ bolero\-pass\-benefit|includes\ bolero\-pass\-benefits|includes\ a\ bolero\-pass\-benefit|includes\ a\ bolero\-pass\-benefits|includes\ the\ bolero\-pass\-benefit|includes\ the\ bolero\-pass\-benefits|with\ a\ bolero\-pass\-benefit|with\ a\ bolero\-pass\-benefits|with\ the\ bolero\-pass\-benefit|with\ the\ bolero\-pass\-benefits|free\ bolero\ pass\-benefit|free\ bolero\ pass\-benefits|monthly\ bolero\ pass\-benefit|monthly\ bolero\ pass\-benefits|our\ bolero\ pass\-benefit|our\ bolero\ pass\-benefits|bolero\-pass\-benefit\ program|bolero\-pass\-benefits\ program|free\ bolero\-pass\-benefit\ program|monthly\ bolero\-pass\-benefit\ program|bolero\-pass\-benefit\ plan|bolero\-pass\-benefits\ plan|free\ bolero\-pass\-benefit\ plan|monthly\ bolero\-pass\-benefit\ plan|bolero\-pass\-benefit\ package|bolero\-pass\-benefits\ package|free\ bolero\-pass\-benefit\ package|monthly\ bolero\-pass\-benefit\ package|\(bolero\-pass\-benefit\)|\(bolero\-pass\-benefits\)|\(bolero\ pass\ benefits\)|\(bolero\-pass\ benefit\)|\(bolero\-pass\ benefits\)|bolero\-pass\-benefit\.\.\.|bolero\-pass\-benefits\.\.\.|excellent\ bolero\ pass\ benefit|excellent\ bolero\ pass\ benefits|excellent\ bolero\-pass\-benefit|excellent\ bolero\-pass\-benefits|generous\ bolero\-pass\-benefit|generous\ bolero\-pass\-benefits|a\ generous\ bolero\ pass\ benefit|a\ generous\ bolero\ pass\ benefits|a\ generous\ bolero\-pass\-benefit|a\ generous\ bolero\-pass\-benefits|the\ generous\ bolero\ pass\ benefit|the\ generous\ bolero\ pass\ benefits|the\ generous\ bolero\-pass\-benefit|the\ generous\ bolero\-pass\-benefits|great\ bolero\-pass\-benefit|great\ bolero\-pass\-benefits|fantastic\ bolero\ pass\ benefit|fantastic\ bolero\ pass\ benefits|fantastic\ bolero\-pass\-benefit|fantastic\ bolero\-pass\-benefits|amazing\ bolero\-pass\-benefit|amazing\ bolero\-pass\-benefits|superb\ bolero\ pass\ benefit|superb\ bolero\ pass\ benefits|superb\ bolero\-pass\-benefit|superb\ bolero\-pass\-benefits|outstanding\ bolero\-pass\-benefit|outstanding\ bolero\-pass\-benefits|incredible\ bolero\ pass\ benefit|incredible\ bolero\ pass\ benefits|incredible\ bolero\-pass\-benefit|incredible\ bolero\-pass\-benefits|bolero\ pass\ benefit\ provided\ to\ staff|bolero\ pass\ benefits\ provided\ to\ staff|bolero\ pass\ benefit\ provided\ to\ employees|bolero\ pass\ benefits\ provided\ to\ employees|bolero\ pass\ benefit\ provided\ to\ all\ staff|bolero\ pass\ benefits\ provided\ to\ all\ staff|bolero\ pass\ benefit\ provided\ to\ all\ employees|bolero\ pass\ benefits\ provided\ to\ all\ employees|bolero\ pass\ benefit\ on\ offer|bolero\ pass\ benefits\ on\ offer|bolero\ pass\ benefit\ after\ 30\ days|bolero\ pass\ benefits\ after\ 30\ days|bolero\ pass\ benefit\ after\ 60\ days|bolero\ pass\ benefits\ after\ 60\ days|bolero\ pass\ benefit\ after\ 90\ days|bolero\ pass\ benefits\ after\ 90\ days|bolero\ pass\ benefit\ after\ 3\ months|bolero\ pass\ benefits\ after\ 3\ months|bolero\ pass\ benefit\ after\ six\ months|bolero\ pass\ benefits\ after\ six\ months|bolero\ pass\ benefits\ worth\ \$500|bolero\ pass\ benefits\ worth\ \$100|bolero\ pass\ benefit\ valued\ at\ \$500|bolero\ pass\ benefits\ valued\ at\ \$500|bolero\ pass\ benefit\ worth\ 500|bolero\ pass\ benefits\ worth\ 500|bolero\ pass\ benefit\ worth\ 500\ dollars|bolero\ pass\ benefits\ worth\ 500\ dollars|a\ bolero\ pass\ benefit\ on\ offer|the\ bolero\ pass\ benefit\ on\ offer|bolero﻿pass﻿benefit|bolero﻿pass﻿benefits|bolero\ pass﻿benefit|bolero\ pass﻿benefits|bolero﻿pass\ benefit|plus\ a\ bolero\ pass\ benefit|plus\ a\ bolero\ pass\ benefits|plus\ a\ bolero\-pass\-benefit|plus\ a\ bolero\-pass\-benefits|also\ a\ bolero\ pass\ benefit|also\ a\ bolero\ pass\ benefits|also\ a\ bolero\-pass\-benefit|also\ a\ bolero\-pass\-benefits|plus\ the\ bolero\ pass\ benefit|plus\ the\ bolero\ pass\ benefits|plus\ the\ bolero\-pass\-benefit|plus\ the\ bolero\-pass\-benefits|also\ the\ bolero\ pass\ benefit|also\ the\ bolero\ pass\ benefits|also\ the\ bolero\-pass\-benefit|also\ the\ bolero\-pass\-benefits|plus\ bolero\-pass\-benefit|plus\ bolero\-pass\-benefits|also\ bolero\-pass\-benefit|also\ bolero\-pass\-benefits|bolero\ pass\ benefit\ worth\ up\ to\ \$500|bolero\ pass\ benefits\ worth\ up\ to\ \$500|bolero\ pass\ benefit\ worth\ up\ to\ \$100|bolero\ pass\ benefits\ worth\ up\ to\ \$100|bolero\ pass\ benefit\ worth\ up\ to\ \$250|bolero\ pass\ benefits\ worth\ up\ to\ \$250|bolero\ pass\ benefit\ worth\ up\ to\ \$1000|bolero\ pass\ benefits\ worth\ up\ to\ \$1000|bolero\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bolero\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bolero\ pass\ benefit\ on\ offer\ now|bolero\ pass\ benefits\ on\ offer\ now|bolero\ pass\ benefit\ after\ three\ months|bolero\ pass\ benefits\ after\ three\ months|bolero\ pass\ benefit\ after\ 6\ months|bolero\ pass\ benefits\ after\ 6\ months|bolero\ pass\ benefit\ after\ one\ year|bolero\ pass\ benefits\ after\ one\ year|bolero\ pass\ benefit\ after\ 1\ year|bolero\ pass\ benefits\ after\ 1\ year|bolero\ pass\ benefit\ after\ 12\ months|bolero\ pass\ benefits\ after\ 12\ months|bolero\ pass\ benefit\ from\ day\ 1|bolero\ pass\ benefits\ from\ day\ 1|bolero\ pass\ benefit\ starting\ day\ one|bolero\ pass\ benefits\ starting\ day\ one|bolero\ pass\ benefit\ after\ 90\ days\ of\ employment|bolero\ pass\ benefits\ after\ 90\ days\ of\ employment|bolero\ pass\ benefit\ provided\ to\ all\ team\ members|bolero\ pass\ benefits\ provided\ to\ all\ team\ members|bolero\ pass\ benefits\ for\ all\ team\ members|a\ bolero\ pass\ benefit\ worth\ \$500|the\ bolero\ pass\ benefit\ worth\ \$500|a\ bolero\ pass\ benefits\ on\ offer|the\ bolero\ pass\ benefits\ on\ offer|a\ bolero\ pass\ benefit\ on\ offer\ now|the\ bolero\ pass\ benefit\ on\ offer\ now|plus\ a\ bolero\ pass\ benefit\ program|also\ a\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ program\ on\ offer|bolero\ pass\ benefits\ program\ on\ offer|bolero\ pass\ benefit\ perk\ on\ offer|bolero\ pass\ benefits\ perk\ on\ offer|bolero\ pass\ benefit\ etc|bolero\ pass\ benefits\ etc|bolero\ pass\ benefit\ etc\.|bolero\ pass\ benefits\ etc\.|bolero\ pass\ benefit\ provided!|bolero\ pass\ benefits\ provided!|bolero\ pass\ benefit\ as\ standard|bolero\ pass\ benefits\ as\ standard|bolero\ pass\ benefit\ included\ now|bolero\ pass\ benefits\ included\ now|bolero\ pass\ benefit\ included\ daily|bolero\ pass\ benefits\ included\ daily|bolero\ pass\ benefit\ included\ weekly|bolero\ pass\ benefits\ included\ weekly|bolero\ pass\ benefit\ included\ monthly|bolero\ pass\ benefits\ included\ monthly|bolero\ pass\ benefit\ included\ today|bolero\ pass\ benefits\ included\ today|bolero\ pass\ benefit\ provided\ now|bolero\ pass\ benefits\ provided\ now|bolero\ pass\ benefit\ provided\ daily|bolero\ pass\ benefits\ provided\ daily|bolero\ pass\ benefit\ provided\ today|bolero\ pass\ benefits\ provided\ today|a\ bolero\ pass\ benefit!|a\ bolero\ pass\ benefits!|the\ bolero\ pass\ benefit!|a\ bolero\ pass\ benefit\ included\ now|the\ bolero\ pass\ benefit\ included\ now|a\ bolero\ pass\ benefit\ etc|the\ bolero\ pass\ benefit\ etc|bolero\-pass\-benefit\ etc|bolero\-pass\-benefits\ etc|bolero\-pass\-benefit\ included\ now|bolero\-pass\-benefits\ included\ now|bolero\ pass\ benefit\ upon\ hire|bolero\ pass\ benefits\ upon\ hire|bolero\ pass\ benefit\ on\ hire|bolero\ pass\ benefits\ on\ hire|bolero\ pass\ benefit\ at\ hire|bolero\ pass\ benefits\ at\ hire|bolero\ pass\ benefit\ upon\ hiring|bolero\ pass\ benefits\ upon\ hiring|bolero\ pass\ benefit\ when\ hired|bolero\ pass\ benefits\ when\ hired|bolero\ pass\ benefit\ after\ hiring|bolero\ pass\ benefits\ after\ hiring|bolero\ pass\ benefit\ upon\ starting|bolero\ pass\ benefits\ upon\ starting|bolero\ pass\ benefit\ on\ starting|bolero\ pass\ benefits\ on\ starting|bolero\ pass\ benefit\ upon\ joining\ us|bolero\ pass\ benefits\ upon\ joining\ us|bolero\ pass\ benefit\ upon\ employment|bolero\ pass\ benefits\ upon\ employment|bolero\ pass\ benefit\ on\ employment|bolero\ pass\ benefits\ on\ employment|bolero\ pass\ benefit\ from\ hire|bolero\ pass\ benefits\ from\ hire|bolero\ pass\ benefit\ upon\ onboarding|bolero\ pass\ benefits\ upon\ onboarding|bolero\ pass\ benefit\ after\ onboarding|bolero\ pass\ benefits\ after\ onboarding|bolero\ pass\ benefit\ upon\ acceptance|bolero\ pass\ benefits\ upon\ acceptance|bolero\ pass\ benefit\ on\ acceptance|bolero\ pass\ benefits\ on\ acceptance|a\ bolero\ pass\ benefit\ upon\ hire|the\ bolero\ pass\ benefit\ upon\ hire|bolero\-pass\-benefit\ upon\ hire|bolero\-pass\-benefits\ upon\ hire|bolero\ pass\ benefit\ effective\ immediately|bolero\ pass\ benefits\ effective\ immediately|bolero\ pass\ benefit\ effective\ on\ hire|bolero\ pass\ benefits\ effective\ on\ hire|bolero\ pass\ benefit\ effective\ upon\ hire|bolero\ pass\ benefits\ effective\ upon\ hire|bolero\ pass\ benefit\ starting\ immediately|bolero\ pass\ benefits\ starting\ immediately|bolero\ pass\ benefit\ available\ immediately|bolero\ pass\ benefits\ available\ immediately|bolero\ pass\ benefit\ from\ the\ start|bolero\ pass\ benefits\ from\ the\ start|bolero\ pass\ benefit\ right\ away|bolero\ pass\ benefits\ right\ away|bolero\ pass\ benefit\ on\ day\ one|bolero\ pass\ benefits\ on\ day\ one|bolero\ pass\ benefit\ from\ your\ first\ day|bolero\ pass\ benefits\ from\ your\ first\ day|bolero\ pass\ benefit\ on\ your\ first\ day|bolero\ pass\ benefits\ on\ your\ first\ day|bolero\ pass\ benefit\ from\ your\ start\ date|bolero\ pass\ benefits\ from\ your\ start\ date|bolero\ pass\ benefit\ on\ your\ start\ date|bolero\ pass\ benefits\ on\ your\ start\ date|bolero\ pass\ benefit\ upon\ your\ start\ date|bolero\ pass\ benefits\ upon\ your\ start\ date|bolero\ pass\ benefit\ effective\ day\ one|bolero\ pass\ benefits\ effective\ day\ one|bolero\ pass\ benefit\ starting\ day\ 1|bolero\ pass\ benefits\ starting\ day\ 1|bolero\ pass\ benefit\ from\ the\ first\ day|bolero\ pass\ benefits\ from\ the\ first\ day|a\ bolero\ pass\ benefit\ effective\ immediately|the\ bolero\ pass\ benefit\ effective\ immediately|bolero\-pass\-benefit\ effective\ immediately|bolero\-pass\-benefits\ effective\ immediately|bolero\ pass\ benefit\ worth\ \$5001|bolero\ pass\ benefits\ worth\ \$5001|bolero\ pass\ benefit\ worth\ \$5002|redeem\ bolero\ pass\ benefit\ program|redeem\ bolero\ pass\ benefits\ program|redeem\ bolero\ pass\ benefit\ plan|bolero\ pass\ benefit\ program\ worth\ \$580|bolero\ pass\ benefits\ program\ worth\ \$580|bolero\ pass\ benefit\ plan\ worth\ \$580|festive\ bolero\ pass\ benefit|festive\ bolero\ pass\ benefits|festive\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ opt\-in|bolero\ pass\ benefits\ opt\-in|bolero\ pass\ benefit\ opt\ in|bolero\ pass\ benefit\ subject\ to\ policy|bolero\ pass\ benefits\ subject\ to\ policy|bolero\ pass\ benefit\ \$999|bolero\ pass\ benefits\ \$999|bolero\ pass\ benefit\ worth\ \$999|the\ bolero\ pass\ benefit\ provided|the\ bolero\ pass\ benefits\ provided|claim\ bolero\ pass\ benefit\ program|bolero\ pass\ benefit\ program\ \$580|bolero\ pass\ benefit\ worth\ \$5001\.|bolero\ pass\ benefit\ for\ gig\-workers|bolero\ pass\ benefit\ for\ shift\-workers|bolero\ pass\ benefit\ program\ onsite|bolero\ pass\ benefits\ program\ onsite|bolero\ pass\ benefit\ plan\ onsite|bolero\ pass\ benefit\ package\ onsite|bolero\ pass\ benefit\ program\ on\-site|bolero\ pass\ benefits\ program\ on\-site|bolero\ pass\ benefit\ worth\ \$5003|bolero\ pass\ benefits\ worth\ \$5003|bolero\ pass\ benefit\ worth\ \$5004|bolero\ pass\ benefit\ worth\ having|bolero\ pass\ benefits\ worth\ having|bolero\ pass\ benefit\ \-\ program|bolero\ pass\ benefits\ \-\ program|bolero\ pass\ benefit\ —\ program|bolero\ pass\ benefits\ —\ program|bolero\ pass\ benefit\ \-\ plan|bolero\ pass\ benefit\ —\ plan|bolero\ pass\ benefit\ \-\ package|bolero\ pass\ benefit\ —\ included|bolero\ ﻿pass\ benefit|bolero\ ﻿\ pass\ benefit|bolero\ pass\ ﻿benefit|bolero\ pass\ ﻿\ benefits|bolero\ pass\ benefit﻿program|bolero\ pass\ benefits﻿program|bolero\ pass\ benefit​program|bolero\ pass\ benefit\ ​program|bolero\ pass\ benefit\ worth\ \$5003\.|bolero\ pass\ benefit\ program\ worth\ \$581|redeem\ bolero\ pass\ benefit\ package|claim\ bolero\ pass\ benefit\ plan|bolero\ pass\ benefit\ program\ hybrid|bolero\ pass\ benefit\ plan\ hybrid|bolero\ pass\ benefit\ worth\ \$5005|bolero\ pass\ benefits\ worth\ \$5005|bolero\ pass\ benefit\ worth\ \$5006|bolero\ pass\ benefit\ worth\ claiming|bolero\ pass\ benefits\ worth\ claiming|bolero\ pass\ benefit–included|bolero\ pass\ benefits–included|bolero\ pass\ benefit\ \-\ scheme|bolero\ pass\ benefit\ —\ scheme|bolero\ pass\ benefit\ \-\ policy|bolero\ pass\ benefit﻿plan|bolero\ pass\ benefits﻿plan|bolero\ pass\ benefit​plan|bolero\ pass\ benefit\ ​plan|bolero\ pass\ ﻿benefits|bolero\ pass\ benefit\ ﻿program|bolero\ pass\ benefits\ ﻿\ program|redeem\ bolero\ pass\ benefit\ scheme|claim\ bolero\ pass\ benefit\ package|bolero\ pass\ benefit\ program\ worth\ \$582|bolero\ pass\ benefit\ plan\ worth\ \$582|bolero\ pass\ benefit\ package\ hybrid|bolero\ pass\ benefits\ program\ hybrid|bolero\ pass\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
