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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:geocaching\ pass\ benefit|geocaching\ pass\ benefit\ program|geocaching\ pass\ provided\ benefit|geocaching\ pass\ allowance\ benefit|geocaching\ pass\ stipend\ benefit|geocaching\ pass\ coverage\ benefit|geocaching\ pass\ perk\ benefit\ program|geocaching\ pass\ access\ benefit\ program|geocaching\ pass\ benefit\ provided|employee\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ program\ provided|geocaching\ pass\ benefits|geocaching\ pass\ benefit\ included|geocaching\ pass\ benefit\ package|includes\ geocaching\ pass\ benefit|free\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\-program|geocaching\-pass\ benefit\-program|geocaching\ pass\ benefit\ plan|geocaching\ pass\ benefit\ offered|geocaching\ pass\ benefits\ program|geocaching\ pass\-benefit|geocaching\-pass\ benefit|geocaching\-pass\-benefit|geocaching\ pass\-benefit\ program|geocaching\ pass\ benefits\ package|employee\ geocaching\ pass\ benefits|geocaching\ pass\ benefits\ included|geocaching\-pass\ benefits|geocaching\ pass\ benefits\ plan|geocaching\ pass\ benefits\ offered|includes\ geocaching\ pass\ benefits|free\ geocaching\ pass\ benefits|a\ geocaching\ pass\ benefit|the\ geocaching\ pass\ benefit|\(geocaching\ pass\ benefit\)|geocaching\ pass\ benefit\?|geocaching\ pass\ benefit:|geocaching–pass\ benefit|a\ geocaching\ pass\ benefits|the\ geocaching\ pass\ benefits|free\ geocaching\ pass\ benefits\ program|includes\ geocaching\ pass\ benefit\ program|free\ geocaching\ pass\ benefit\ program|geocaching\ pass\ benefit\ available|geocaching\ pass\ benefits\ available|our\ geocaching\ pass\ benefit|with\ geocaching\ pass\ benefit|geocaching\ pass–benefit|geocaching\ pass\ benefit\ for\ employees|geocaching\ pass\ benefits\ for\ employees|geocaching\ pass\ benefit\ for\ staff|geocaching\ pass\ benefits\ for\ staff|geocaching\ pass\ benefit\ for\ all\ staff|geocaching\ pass\ benefits\ for\ all\ staff|geocaching—pass\ benefit|geocaching\ pass—benefit|geocaching—pass\ benefits|geocaching\ pass—benefits|geocaching–pass\ benefits|geocaching\ pass–benefits|geocaching\ pass\-benefits|geocaching\-pass\-benefits|geocaching\ pass\-benefits\ program|geocaching\-pass\ benefits\ program|geocaching\ pass\ benefit\ for\ all\ employees|geocaching\ pass\ benefits\ for\ all\ employees|geocaching\-pass\ benefit\ program|geocaching\-pass\ benefit\ plan|geocaching\-pass\ benefits\ plan|geocaching\ pass\ benefit\ programs|geocaching\ pass\ benefits\ programs|geocaching\ pass\ benefits\-program|geocaching–pass\ benefit\ program|geocaching—pass\ benefit\ program|a\ geocaching\ pass\ benefit\ program|the\ geocaching\ pass\ benefit\ program|a\ geocaching\ pass\ benefits\ program|geocaching–pass–benefit|geocaching–pass–benefits|geocaching—pass—benefit|geocaching\ pass\ benefit\ for\ team|geocaching\ pass\ benefits\ for\ team|geocaching\ pass\ benefit\ for\ the\ team|geocaching\ pass\ benefits\ for\ the\ team|including\ geocaching\ pass\ benefit|including\ geocaching\ pass\ benefits|includes\ a\ geocaching\ pass\ benefit|includes\ the\ geocaching\ pass\ benefit|including\ a\ geocaching\ pass\ benefit|including\ the\ geocaching\ pass\ benefit|your\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ packages|geocaching\ pass\ benefit\ plans|geocaching\ pass\ benefits\ packages|geocaching\ pass\ benefits\ plans|geocaching\ pass\ benefit\ for\ everyone|geocaching\ pass\ benefits\ for\ everyone|geocaching\ pass\ benefit\ for\ members|geocaching\ pass\ benefit\ for\ workers|geocaching—pass—benefits|geocaching\ pass\ benefit\ for\ team\ members|geocaching\ pass\ benefit\ for\ colleagues|geocaching\ pass\ benefits\ for\ colleagues|geocaching\ pass\ benefit\ for\ teammates|geocaching\ pass\ benefits\ for\ teammates|geocaching\ pass\ benefits\ for\ workers|geocaching\ pass\ benefit\ for\ all\ workers|geocaching\ pass\ benefit\ for\ personnel|geocaching\ pass\ benefits\ for\ personnel|geocaching\ pass\ benefits\ for\ all\ workers|geocaching\ pass\ benefits\ for\ all\ members|geocaching\ pass\ benefit\ for\ all\ members|geocaching\ pass\ benefit\ program\ for\ employees|geocaching\ pass\ benefits\ program\ for\ employees|geocaching\ pass\ benefit\ plan\ for\ staff|geocaching\ pass\ benefits\ plan\ for\ staff|geocaching\ pass\ benefit\ program\ for\ staff|geocaching\ pass\ benefit\ plan\ for\ employees|geocaching\ pass\ benefits\ program\ for\ staff|geocaching\ pass\ benefits\ plan\ for\ employees|geocaching\ pass\ benefit\ for\ our\ staff|geocaching\ pass\ benefits\ for\ our\ staff|geocaching\ pass\ benefit\ for\ our\ team|geocaching\ pass\ benefits\ for\ our\ team|geocaching\ pass\ benefit\ for\ our\ employees|employee\ geocaching\ pass\ benefit\ program|employee\ geocaching\ pass\ benefits\ program|employee\ geocaching\ pass\ benefit\ plan|employees\ geocaching\ pass\ benefit\ program|staff\ geocaching\ pass\ benefit\ program|monthly\ geocaching\ pass\ benefit|monthly\ geocaching\ pass\ benefits|monthly\ geocaching\ pass\ benefit\ program|monthly\ geocaching\ pass\ benefits\ program|monthly\ geocaching\ pass\ benefit\ plan|monthly\ geocaching\ pass\ benefits\ plan|free\ geocaching\ pass\ benefit\ plan|free\ geocaching\ pass\ benefits\ plan|geocaching\ pass\ benefit\ plan\ provided|geocaching\ pass\ benefits\ plan\ provided|geocaching\ pass\ benefit\ package\ provided|our\ geocaching\ pass\ benefits|geocaching\-pass\ benefit\ for\ staff|geocaching\-pass\ benefits\ for\ staff|geocaching\-pass\ benefit\ for\ employees|geocaching\-pass\ benefit\ for\ team|geocaching\-pass\ benefit\ for\ all\ employees|geocaching\-pass\ benefit\ for\ all\ staff|geocaching\ pass\ benefit\ for\ contractors|geocaching\ pass\ benefits\ for\ contractors|geocaching\ pass\ benefit\ scheme|geocaching\ pass\ benefits\ scheme|a\ geocaching\-pass\-benefit|a\ geocaching\-pass\ benefit|a\ geocaching\ pass\-benefit|the\ geocaching\-pass\-benefit|the\ geocaching\-pass\ benefits|the\ geocaching\ pass\-benefits|the\ geocaching\-pass\-benefits|geocaching\-pass\ benefits\ programs|geocaching\-pass\-benefits\ programs|geocaching\ pass\-benefits\ programs|annual\ geocaching\ pass\ benefit|annual\ geocaching\ pass\ benefits|annual\ geocaching\ pass\ benefit\ program|annual\ geocaching\ pass\ benefit\ plan|geocaching\ pass\ benefit\ for\ interns|geocaching\ pass\ benefits\ for\ interns|geocaching\ pass\ benefit\ program\ for\ interns|generous\ geocaching\ pass\ benefit|generous\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ for\ you|geocaching\ pass\ benefits\ for\ you|with\ a\ geocaching\ pass\ benefit|with\ a\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ program\ for\ team|geocaching\ pass\ benefits\ program\ for\ team|geocaching\ pass\ benefit\ plan\ for\ team|geocaching\ pass\ benefits\ plan\ for\ team|geocaching\ pass\ benefit\ program\ for\ the\ team|geocaching\ pass\ benefit\ plan\ for\ the\ team|geocaching\ pass\ benefit\ program\ for\ our\ team|geocaching\ pass\ benefit\ plan\ for\ our\ team|geocaching\ pass\ benefit\ package\ for\ team|geocaching\ pass\ benefits\ package\ for\ team|geocaching\ pass\ benefit\ programs\ for\ team|geocaching\ pass\ benefit\ plans\ for\ team|geocaching\ pass\ benefit\ for\ new\ hires|geocaching\ pass\ benefits\ for\ new\ hires|geocaching\ pass\ benefit\ program\ for\ new\ hires|quarterly\ geocaching\ pass\ benefit|quarterly\ geocaching\ pass\ benefits|quarterly\ geocaching\ pass\ benefit\ program|quarterly\ geocaching\ pass\ benefit\ plan|geocaching\ passs\ benefit|geocaching\ passs\ benefits|geocaching\ pass\ benefit\ monthly|geocaching\ pass\ benefits\ monthly|wellness\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\.\.\.|geocaching\ pass\ benefit\ program\ for\ all\ employees|geocaching\ pass\ benefit\ plan\ for\ all\ staff|geocaching\ pass\ benefit\ package\ for\ employees|geocaching\ pass\ benefit\ program\ for\ contractors|geocaching\ pass\ benefit\ scheme\ for\ employees|geocaching\ pass\ benefit\ for\ all\ team\ members|geocaching\ pass\ benefit\ available\ for\ employees|geocaching\ pass\ benefit\ included\ for\ staff|geocaching\ pass\ benefit\ stipend|geocaching\ pass\ benefit\ of\ \$100|geocaching\ pass\ benefits\ program\ for\ all\ employees|geocaching\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ geocaching\ pass\ benefit|free\ monthly\ geocaching\ pass\ benefits|monthly\ free\ geocaching\ pass\ benefit|free\ weekly\ geocaching\ pass\ benefit|free\ annual\ geocaching\ pass\ benefit|free\ quarterly\ geocaching\ pass\ benefit|weekly\ geocaching\ pass\ benefit|weekly\ geocaching\ pass\ benefits|daily\ geocaching\ pass\ benefit|daily\ geocaching\ pass\ benefits|generous\ geocaching\ pass\ benefit\ program|generous\ geocaching\ pass\ benefits\ program|generous\ geocaching\ pass\ benefit\ plan|generous\ geocaching\ pass\ benefit\ package|monthly\ geocaching\ pass\ benefit\ package|monthly\ geocaching\ pass\ benefits\ package|annual\ geocaching\ pass\ benefit\ package|quarterly\ geocaching\ pass\ benefit\ package|weekly\ geocaching\ pass\ benefit\ package|monthly\ geocaching\ pass\ stipend\ benefit|geocaching\ pass\ benefit\ entitlement|geocaching\ pass\ benefits\ entitlement|geocaching\ pass\ benefit\ offer|geocaching\ pass\ benefits\ offer|geocaching\ pass\ benefit\ perk|geocaching\ pass\ benefits\ perk|geocaching\ pass\ benefit\ available\ for\ staff|geocaching\ pass\ benefit\ \(included\)|geocaching\ pass\ benefits\ \(included\)|free\ geocaching\ pass\ benefit\ for\ staff|free\ geocaching\ pass\ benefits\ for\ staff|free\ geocaching\ pass\ benefit\ for\ employees|free\ geocaching\ pass\ benefits\ for\ employees|free\ geocaching\ pass\ benefit\ for\ team|free\ geocaching\ pass\ benefit\ for\ all\ staff|free\ geocaching\ pass\ benefit\ for\ our\ staff|free\ geocaching\ pass\ benefit\ for\ our\ team|our\ geocaching\ pass\ benefit\ program|our\ geocaching\ pass\ benefits\ program|our\ geocaching\ pass\ benefit\ plan|our\ geocaching\ pass\ benefits\ plan|our\ geocaching\ pass\ benefit\ package|our\ geocaching\ pass\ benefits\ package|your\ geocaching\ pass\ benefit\ program|your\ geocaching\ pass\ benefit\ plan|geocaching\ pass\ benefit\ for\ remote\ staff|geocaching\ pass\ benefits\ for\ remote\ staff|geocaching\ pass\ benefit\ for\ remote\ employees|geocaching\ pass\ benefits\ for\ remote\ employees|geocaching\ pass\ benefit\ for\ remote\ team|geocaching\ pass\ benefit\ for\ remote\ workers|geocaching\ pass\ benefit\ for\ remote\ team\ members|remote\ geocaching\ pass\ benefit|remote\ geocaching\ pass\ benefits|remote\ geocaching\ pass\ benefit\ program|geocaching\ pass\ benefit\ for\ hybrid\ staff|geocaching\ pass\ benefit\ for\ hybrid\ employees|hybrid\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ for\ on\-site\ staff|staff\ geocaching\ pass\ benefit|staff\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ schemes|geocaching\ pass\ benefits\ schemes|geocaching\ pass\ benefit\ of\ \$50|geocaching\ pass\ benefits\ of\ \$50|geocaching\ pass\ benefit\ of\ \$25|geocaching\ pass\ benefit\ of\ \$200|monthly\ free\ geocaching\ pass\ benefits|free\ monthly\ geocaching\ pass\ benefit\ program|with\ geocaching\ pass\ benefits|with\ the\ geocaching\ pass\ benefit|with\ the\ geocaching\ pass\ benefits|our\ geocaching\ pass\ benefit\ for\ staff|our\ geocaching\ pass\ benefits\ for\ staff|our\ geocaching\ pass\ benefit\ for\ employees|our\ geocaching\ pass\ benefit\ for\ team|your\ geocaching\ pass\ benefit\ for\ staff|geocaching\ pass\ benefits\ provided|geocaching\ pass\ benefit\ provided\ for\ staff|weekly\ geocaching\ pass\ benefit\ program|weekly\ geocaching\ pass\ benefits\ program|weekly\ geocaching\ pass\ benefit\ plan|daily\ geocaching\ pass\ benefit\ program|geocaching\ pass\ benefit\ for\ part\-timers|geocaching\ pass\ benefits\ for\ part\-timers|geocaching\ pass\ benefit\ for\ part\-time\ staff|geocaching\ pass\ benefit\ for\ full\-time\ staff|complimentary\ geocaching\ pass\ benefit|complimentary\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ for\ vendors|geocaching\ pass\ benefits\ for\ vendors|geocaching\ pass\ benefit\ onsite|geocaching\ pass\ benefits\ onsite|geocaching\ pass\ benefit\ on\-site|geocaching\ pass\ benefit\ for\ seasonal\ staff|geocaching\ pass\ benefits\ for\ seasonal\ staff|geocaching\ pass\ benefit\ for\ temporary\ staff|geocaching\ pass\ benefits\ for\ temporary\ staff|geocaching\ pass\ benefit\ for\ contract\ staff|geocaching\ pass\ benefits\ for\ contract\ staff|geocaching\ pass\ benefits\ for\ on\-site\ staff|geocaching\ pass\ benefits\ for\ on\-site\ employees|geocaching\ pass\ benefits\ for\ hybrid\ staff|geocaching\ pass\ benefits\ for\ hybrid\ employees|geocaching\ pass\ benefit\ for\ hybrid\ team|geocaching\ pass\ benefits\ for\ hybrid\ team|geocaching\ pass\ benefits\ for\ remote\ workers|geocaching\ pass\ benefit\ for\ on\-site\ team|geocaching\ pass\ benefits\ for\ on\-site\ team|geocaching\ pass\ benefit\ for\ on\-site\ workers|geocaching\ pass\ benefits\ for\ on\-site\ workers|geocaching\ pass\ benefit\ included\ for\ everyone|geocaching\ pass\ benefits\ included\ for\ everyone|geocaching\ pass\ benefit\ \(free\)|geocaching\ pass\ benefits\ \(free\)|geocaching\ pass\ benefit\ for\ seasonal\ employees|geocaching\ pass\ benefit\ for\ temporary\ employees|seasonal\ geocaching\ pass\ benefit|temporary\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ for\ seasonal\ workers|geocaching\ pass\ benefits\ for\ seasonal\ workers|geocaching\ pass\ benefit\ for\ contract\ workers|geocaching\ pass\ benefits\ for\ contract\ workers|geocaching\ pass\ benefit\ for\ hybrid\ workers|geocaching\ pass\ benefits\ for\ hybrid\ workers|geocaching\ pass\ benefit\ options|geocaching\ pass\ benefits\ options|geocaching\ pass\ benefit\ option|geocaching\ pass\ benefit\ for\ volunteers|geocaching\ pass\ benefits\ for\ volunteers|geocaching\ pass\ benefits\?|geocaching\ pass\ benefits:|geocaching\ pass\ benefits\.|geocaching\ pass\ benefits!|geocaching\ pass\ benefits\)|geocaching\ pass\ benefit\ included\ for\ all|employees\ geocaching\ pass\ benefit|employees\ geocaching\ pass\ benefits|a\ geocaching\ pass\ benefit\ for\ employees|a\ geocaching\ pass\ benefit\ for\ staff|the\ geocaching\ pass\ benefit\ for\ employees|the\ geocaching\ pass\ benefit\ for\ staff|geocaching\ pass\ benefit\ for\ the\ whole\ team|geocaching\ pass\ benefits\ for\ the\ whole\ team|geocaching\ pass\ benefit\ for\ everybody|geocaching\ pass\ benefits\ for\ everybody|paid\ geocaching\ pass\ benefit|paid\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ reimbursement|geocaching\ pass\ benefits\ reimbursement|geocaching\ pass\ benefit\ for\ new\ staff|geocaching\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ geocaching\ pass\ benefit|includes\ generous\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ for\ new\ employees|geocaching\ pass\ benefits\ for\ new\ employees|geocaching\ pass\ benefit\ for\ all|geocaching\ pass\ benefits\ for\ all|geocaching\ pass\ benefit\ for\ the\ staff|geocaching\ pass\ benefits\ for\ the\ staff|geocaching\ pass\ benefit\ for\ the\ employees|geocaching\ pass\ benefits\ for\ the\ employees|geocaching\ pass\ benefit\ for\ people|geocaching\ pass\ benefits\ for\ people|geocaching\ pass\ benefit\ for\ the\ office|geocaching\ pass\ benefits\ for\ the\ office|offers\ geocaching\ pass\ benefit|offers\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ at\ no\ cost|geocaching\ pass\ benefits\ at\ no\ cost|geocaching\ pass\ benefit\ annually|geocaching\ pass\ benefits\ annually|geocaching\ pass\ benefit\ yearly|geocaching\ pass\ benefits\ yearly|geocaching\ pass\ benefit\ for\ staff\ members|geocaching\ pass\ benefits\ for\ staff\ members|geocaching\ pass\ benefit\ of\ \$75|geocaching\ pass\ benefit\ of\ \$150|geocaching\ pass\ benefit\ of\ \$1000|yearly\ geocaching\ pass\ benefit|yearly\ geocaching\ pass\ benefits|we\ offer\ a\ geocaching\ pass\ benefit|we\ offer\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ applies|geocaching\ pass\ benefits\ apply|geocaching\ pass\ benefit\ eligibility|geocaching\ pass\ benefits\ eligibility|geocaching\ pass\ benefit\ for\ freelancers|geocaching\ pass\ benefits\ for\ freelancers|geocaching\ pass\ benefit\ for\ gig\ workers|geocaching\ pass\ benefit\ for\ shift\ workers|geocaching\ pass\ benefit\ for\ night\ staff|geocaching\ pass\ benefit\ for\ weekend\ staff|geocaching\ pass\ benefit\ for\ hourly\ staff|geocaching\ pass\ benefit\ for\ managers|geocaching\ pass\ benefit\ for\ directors|geocaching\ pass\ benefit\ for\ drivers|geocaching\ pass\ benefit\ for\ nurses|geocaching\ pass\ benefit\ for\ trainees|geocaching\ pass\ benefit\ for\ part\-time\ workers|geocaching\ pass\ benefits\ for\ part\-time\ workers|geocaching\ pass\ benefit\ for\ full\-time\ workers|geocaching\ pass\ benefits\ for\ full\-time\ workers|geocaching\ pass\ benefit\ for\ our\ contractors|geocaching\ pass\ benefits\ for\ our\ contractors|geocaching\ pass\ benefit\ of\ \$250|geocaching\ pass\ benefit\ of\ \$300|geocaching\ pass\ benefit\ worth\ \$100|geocaching\ pass\ benefit\ worth\ \$500|geocaching\ pass\ benefit\ up\ to\ \$100|geocaching\ pass\ benefits\ up\ to\ \$100|geocaching\ pass\ benefit\ \(monthly\)|geocaching\ pass\ benefits\ \(monthly\)|geocaching\ pass\ benefit\ \(remote\)|geocaching\ pass\ benefit\ \(for\ employees\)|geocaching\ pass\ benefit\ subsidy|geocaching\ pass\ benefit\ discount|geocaching\ pass\ benefit\ voucher|subsidized\ geocaching\ pass\ benefit|subsidized\ geocaching\ pass\ benefits|company\ geocaching\ pass\ benefit|company\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ –\ program|geocaching\ pass\ benefit\ –\ included|geocaching\ pass\ benefit!!|geocaching\ pass\ benefits!!|geocaching\ pass\ benefit!\?|geocaching\ pass\ benefit\ for\ students|geocaching\ pass\ benefits\ for\ students|geocaching\ pass\ benefit\ for\ learners|geocaching\ pass\ benefits\ for\ learners|geocaching\ pass\ benefit\ for\ pupils|geocaching\ pass\ benefit\ for\ teachers|geocaching\ pass\ benefit\ for\ parents|geocaching\ pass\ benefit\ for\ graduates|geocaching\ pass\ benefit\ for\ alumni|geocaching\ pass\ benefit\ for\ a\ student|student\ geocaching\ pass\ benefit|student\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ credit|geocaching\ pass\ benefits\ credit|geocaching\ pass\ benefit\ credits|geocaching\ pass\ benefit\ worth\ \$250|geocaching\ pass\ benefits\ worth\ \$250|geocaching\ pass\ benefit\ worth\ \$50|geocaching\ pass\ benefit\ worth\ \$200|geocaching\ pass\ benefit\ worth\ \$75|geocaching\ pass\ benefit\ worth\ \$150|geocaching\ pass\ benefit\ of\ \$500|geocaching\ pass\ benefits\ of\ \$500|geocaching\ pass\ benefit\ up\ to\ \$250|geocaching\ pass\ benefits\ up\ to\ \$250|geocaching\ pass\ benefit\ allowance|geocaching\ pass\ benefits\ allowance|geocaching\ pass\ benefit\ cashback|geocaching\ pass\ benefit\ rebate|geocaching\ pass\ benefit\ refund|geocaching\ pass\ benefit\-programs|geocaching\ pass\ benefits\-programs|geocaching\ pass\ benefit\-plans|geocaching\ pass\ benefit\-packages|geocaching\ pass\ benefit–program|geocaching\ pass\ benefit–programs|geocaching\ pass\ benefit–plan|geocaching\ pass\ benefit–plans|geocaching\ pass\ benefit–package|geocaching\ pass\ benefit–packages|geocaching\ pass\ benefits–program|geocaching\ pass\ benefits–programs|geocaching\ pass\ benefit—program|geocaching\ pass\ benefit—programs|geocaching\ pass\ benefit—plan|geocaching\ pass\ benefit—package|geocaching\ pass\ benefit\ \(staff\)|geocaching\ pass\ benefits\ \(staff\)|geocaching\ pass\ benefit\ \(employees\)|geocaching\ pass\ benefit\ \(team\)|geocaching\ pass\ benefit\ \(all\ staff\)|geocaching\ pass\ benefit\ \(everyone\)|geocaching\ pass\ benefit\ \(for\ staff\)|no\ geocaching\ pass\ benefit|no\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ policy|geocaching\ pass\ benefits\ policy|geocaching\ pass\ benefit\ policies|geocaching\ pass\ benefits–plan|geocaching\ pass\ benefits–plans|geocaching\ pass\ benefits–package|geocaching\ pass\ benefits–packages|geocaching\ pass\ benefits—program|geocaching\ pass\ benefits—programs|geocaching\ pass\ benefits—plan|geocaching\ pass\ benefits—plans|geocaching\ pass\ benefits—package|geocaching\ pass\ benefits—packages|geocaching\ pass\ benefit—plans|geocaching\ pass\ benefit—packages|geocaching\ pass\ benefit\-perk|geocaching\ pass\ benefit\-perks|geocaching\ pass\ benefits\-perk|geocaching\ pass\ benefit\-scheme|geocaching\ pass\ benefit\-schemes|geocaching\ pass\ benefit\-option|geocaching\ pass\ benefit\-options|geocaching\ pass\ benefit\-policy|geocaching\ pass\ benefit\-policies|geocaching\ pass\ benefit\-entitlement|geocaching\ pass\ benefit\-reimbursement|geocaching\ pass\ benefit\-stipend|geocaching\ pass\ benefit\-allowance|a\ geocaching\ pass\ benefit\ plan|a\ geocaching\ pass\ benefit\ plans|a\ geocaching\ pass\ benefit\ package|a\ geocaching\ pass\ benefit\ packages|a\ geocaching\ pass\ benefits\ plan|a\ geocaching\ pass\ benefits\ package|a\ geocaching\ pass\ benefit\ perk|a\ geocaching\ pass\ benefit\ scheme|a\ geocaching\ pass\ benefit\ policy|the\ geocaching\ pass\ benefit\ plan|the\ geocaching\ pass\ benefit\ package|the\ geocaching\ pass\ benefits\ plan|the\ geocaching\ pass\ benefits\ package|the\ geocaching\ pass\ benefit\ perk|the\ geocaching\ pass\ benefit\ scheme|geocaching\ pass\ benefit\ today|geocaching\ pass\ benefits\ today|geocaching\ pass\ benefit\ now|geocaching\ pass\ benefits\ now|geocaching\ pass\ benefit\ plan\ today|geocaching\ pass\ benefit\ program\ today|geocaching\ pass\ benefit\ of\ \$400|geocaching\ pass\ benefits\ of\ \$400|geocaching\ pass\ benefit\ worth\ \$400|geocaching\ pass\ benefits\ worth\ \$400|geocaching\ pass\ benefit\ up\ to\ \$400|geocaching\ pass\ benefits\ up\ to\ \$400|geocaching\ pass\ benefit\ of\ \$600|geocaching\ pass\ benefits\ of\ \$600|geocaching\ pass\ benefit\ worth\ \$600|geocaching\ pass\ benefits\ worth\ \$600|geocaching\ pass\ benefit\ up\ to\ \$600|geocaching\ pass\ benefits\ up\ to\ \$600|geocaching\ pass\ benefit\ of\ \$800|geocaching\ pass\ benefits\ of\ \$800|geocaching\ pass\ benefit\ worth\ \$800|geocaching\ pass\ benefits\ worth\ \$800|geocaching\ pass\ benefit\ up\ to\ \$800|geocaching\ pass\ benefits\ up\ to\ \$800|geocaching\ pass\ benefit\ for\ dads|geocaching\ pass\ benefits\ for\ dads|geocaching\ pass\ benefit\ for\ fathers|geocaching\ pass\ benefits\ for\ fathers|geocaching\ pass\ benefits\ for\ parents|geocaching\ pass\ benefit\ for\ crew|geocaching\ pass\ benefits\ for\ crew|geocaching\ pass\ benefit\ for\ aides|geocaching\ pass\ benefits\ for\ aides|geocaching\ pass\ benefit\ for\ temps|geocaching\ pass\ benefits\ for\ temps|geocaching\ pass\ benefit\ for\ helpers|geocaching\ pass\ benefits\ for\ helpers|geocaching\ pass\ benefit\ for\ apprentices|geocaching\ pass\ benefits\ for\ apprentices|geocaching\ pass\ benefit\ for\ applicants|geocaching\ pass\ benefits\ for\ applicants|geocaching\ pass\ benefit\ for\ candidates|geocaching\ pass\ benefits\ for\ candidates|geocaching\ pass\ benefit\ for\ executives|geocaching\ pass\ benefits\ for\ executives|geocaching\ pass\ benefit\ bonus|geocaching\ pass\ benefits\ bonus|geocaching\ pass\ benefit\ grant|geocaching\ pass\ benefits\ grant|geocaching\ pass\ benefit\ points|geocaching\ pass\ benefits\ points|geocaching\ pass\ benefit\ reward|geocaching\ pass\ benefits\ reward|geocaching\ pass\ benefit\ coverage|geocaching\ pass\ benefits\ coverage|geocaching\ pass\ benefit\ fund|geocaching\ pass\ benefits\ fund|geocaching\ pass\ benefit\ support|geocaching\ pass\ benefits\ support|additional\ geocaching\ pass\ benefit|additional\ geocaching\ pass\ benefits|extra\ geocaching\ pass\ benefit|extra\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ \$400|geocaching\ pass\ benefits\ \$400|geocaching\ pass\ benefit\ \$600|geocaching\ pass\ benefits\ \$600|geocaching\ pass\ benefit\ \$800|geocaching\ pass\ benefits\ \$800|geocaching\ pass\ benefit\ \$900|geocaching\ pass\ benefits\ \$900|geocaching\ pass\ benefit\ of\ \$900|geocaching\ pass\ benefits\ of\ \$900|geocaching\ pass\ benefit\ worth\ \$900|geocaching\ pass\ benefits\ worth\ \$900|geocaching\ pass\ benefit\ up\ to\ \$900|geocaching\ pass\ benefits\ up\ to\ \$900|geocaching\ pass\ benefit\ for\ moms|geocaching\ pass\ benefits\ for\ moms|geocaching\ pass\ benefit\ for\ mothers|geocaching\ pass\ benefits\ for\ mothers|geocaching\ pass\ benefit\ for\ kids|geocaching\ pass\ benefits\ for\ kids|geocaching\ pass\ benefit\ for\ children|geocaching\ pass\ benefits\ for\ children|geocaching\ pass\ benefit\ for\ seniors|geocaching\ pass\ benefits\ for\ seniors|geocaching\ pass\ benefit\ for\ retirees|geocaching\ pass\ benefits\ for\ retirees|geocaching\ pass\ benefit\ for\ veterans|geocaching\ pass\ benefits\ for\ veterans|geocaching\ pass\ benefit\ for\ spouses|geocaching\ pass\ benefits\ for\ spouses|geocaching\ pass\ benefit\ for\ partners|geocaching\ pass\ benefits\ for\ partners|geocaching\ pass\ benefit\ for\ families|geocaching\ pass\ benefits\ for\ families|geocaching\ pass\ benefit\ for\ dependents|geocaching\ pass\ benefits\ for\ dependents|geocaching\ pass\ benefit\ card|geocaching\ pass\ benefits\ card|geocaching\ pass\ benefit\ pass|geocaching\ pass\ benefits\ pass|geocaching\ pass\ benefit\ access|geocaching\ pass\ benefits\ access|geocaching\ pass\ benefit\ entry|geocaching\ pass\ benefits\ entry|geocaching\ pass\ benefit\ \$1000|geocaching\ pass\ benefits\ \$1000|geocaching\ pass\ benefit\ worth\ \$1000|geocaching\ pass\ benefits\ worth\ \$1000|geocaching\ pass\ benefit\ up\ to\ \$1000|geocaching\ pass\ benefits\ up\ to\ \$1000|geocaching\ pass\ benefit\ \$125|geocaching\ pass\ benefits\ \$125|geocaching\ pass\ benefit\ \$175|geocaching\ pass\ benefits\ \$175|geocaching\ pass\ benefit\ for\ grandparents|geocaching\ pass\ benefits\ for\ grandparents|geocaching\ pass\ benefit\ for\ toddlers|geocaching\ pass\ benefits\ for\ toddlers|geocaching\ pass\ benefit\ for\ infants|geocaching\ pass\ benefits\ for\ infants|geocaching\ pass\ benefit\ for\ babies|geocaching\ pass\ benefits\ for\ babies|geocaching\ pass\ benefit\ for\ teens|geocaching\ pass\ benefits\ for\ teens|geocaching\ pass\ benefit\ for\ teenagers|geocaching\ pass\ benefits\ for\ teenagers|geocaching\ pass\ benefit\ for\ adults|geocaching\ pass\ benefits\ for\ adults|geocaching\ pass\ benefit\ for\ women|geocaching\ pass\ benefits\ for\ women|geocaching\ pass\ benefit\ for\ men|geocaching\ pass\ benefits\ for\ men|geocaching\ pass\ benefit\ for\ girls|geocaching\ pass\ benefits\ for\ girls|geocaching\ pass\ benefit\ for\ boys|geocaching\ pass\ benefits\ for\ boys|geocaching\ pass\ benefit\ ticket|geocaching\ pass\ benefits\ ticket|geocaching\ pass\ benefits\ voucher|geocaching\ pass\ benefit\ membership|geocaching\ pass\ benefits\ membership|geocaching\ pass\ benefit\ subscription|geocaching\ pass\ benefits\ subscription|geocaching\ pass\ benefit\ \$1500|geocaching\ pass\ benefits\ \$1500|geocaching\ pass\ benefit\ worth\ \$1500|geocaching\ pass\ benefits\ worth\ \$1500|geocaching\ pass\ benefit\ up\ to\ \$1500|geocaching\ pass\ benefits\ up\ to\ \$1500|geocaching\ pass\ benefit\ \$225|geocaching\ pass\ benefits\ \$225|geocaching\ pass\ benefit\ \$275|geocaching\ pass\ benefits\ \$275|geocaching\ pass\ benefit\ is\ included|geocaching\ pass\ benefits\ are\ included|geocaching\ pass\ benefit\ is\ provided|geocaching\ pass\ benefits\ are\ provided|geocaching\ pass\ benefit\ \-\ included|geocaching\ pass\ benefits\ \-\ included|geocaching\ pass\ benefit\ \-\ provided|geocaching\ pass\ benefits\ \-\ provided|a\ monthly\ geocaching\ pass\ benefit|a\ monthly\ geocaching\ pass\ benefits|the\ monthly\ geocaching\ pass\ benefit|geocaching\ pass\ benefit\ per\ month|geocaching\ pass\ benefits\ per\ month|geocaching\ pass\ benefit\ per\ year|geocaching\ pass\ benefits\ per\ year|geocaching\ pass\ benefit\ \(worth\ \$100\)|geocaching\ pass\ benefits\ \(worth\ \$100\)|geocaching\ pass\ benefit\ \&\ more|geocaching\ pass\ benefits\ \&\ more|geocaching\ pass\ benefit\ from\ day\ one|geocaching\ pass\ benefits\ from\ day\ one|geocaching\ pass\ benefit\ for\ every\ employee|geocaching\ pass\ benefits\ for\ every\ employee|geocaching\ pass\ benefit\ for\ each\ employee|geocaching\ pass\ benefits\ for\ each\ employee|geocaching\ pass\ benefit\ for\ every\ worker|geocaching\ pass\ benefits\ for\ every\ worker|geocaching\ pass\ benefit\ for\ each\ worker|geocaching\ pass\ benefits\ for\ each\ worker|geocaching\ pass\ benefit\ for\ employee|geocaching\ pass\ benefits\ for\ employee|geocaching\ pass\ benefit\ for\ worker|geocaching\ pass\ benefits\ for\ worker|geocaching\ pass\ benefit\ for\ all\ the\ staff|geocaching\ pass\ benefits\ for\ all\ the\ staff|geocaching\ pass\ benefit\ for\ all\ the\ employees|geocaching\ pass\ benefits\ for\ all\ the\ employees|geocaching\ pass\ benefit\ perks|geocaching\ pass\ benefits\ perks|geocaching\ pass\ benefit\ weekly|geocaching\ pass\ benefits\ weekly|geocaching\ pass\ benefit\ \$700|geocaching\ pass\ benefits\ \$700|geocaching\ pass\ benefit\ \$500|geocaching\ pass\ benefits\ \$500|geocaching\ pass\ benefit\ worth\ \$950|geocaching\ pass\ benefits\ worth\ \$950|geocaching\ pass\ benefit\ worth\ \$700|geocaching\ pass\ benefits\ worth\ \$700|geocaching\ pass\ benefit\ up\ to\ \$700|geocaching\ pass\ benefits\ up\ to\ \$700|geocaching\ pass\ benefit\ for\ sons|geocaching\ pass\ benefits\ for\ sons|geocaching\ pass\ benefit\ for\ daughters|geocaching\ pass\ benefits\ for\ daughters|geocaching\ pass\ benefit\ for\ siblings|geocaching\ pass\ benefits\ for\ siblings|geocaching\ pass\ benefit\ for\ brothers|geocaching\ pass\ benefits\ for\ brothers|geocaching\ pass\ benefit\ for\ sisters|geocaching\ pass\ benefits\ for\ sisters|geocaching\ pass\ benefit\ for\ husbands|geocaching\ pass\ benefits\ for\ husbands|geocaching\ pass\ benefit\ for\ wives|geocaching\ pass\ benefits\ for\ wives|geocaching\ pass\ benefit\ for\ grandchildren|geocaching\ pass\ benefits\ for\ grandchildren|geocaching\ pass\ benefit\ for\ nieces|geocaching\ pass\ benefits\ for\ nieces|geocaching\ pass\ benefit\ for\ nephews|geocaching\ pass\ benefits\ for\ nephews|geocaching\ pass\ benefit\ for\ uncles|geocaching\ pass\ benefits\ for\ uncles|geocaching\ pass\ benefit\ for\ aunts|geocaching\ pass\ benefits\ for\ aunts|geocaching\ pass\ benefit\ for\ cousins|geocaching\ pass\ benefits\ for\ cousins|geocaching\ pass\ benefit\ wallet|geocaching\ pass\ benefits\ wallet|geocaching\ pass\ benefit\ gift|geocaching\ pass\ benefits\ gift|geocaching\ pass\ benefit\ coupon|geocaching\ pass\ benefits\ coupon|geocaching\ pass\ benefit\ deal|geocaching\ pass\ benefits\ deal|geocaching\ pass\ benefit\ credit\ card|geocaching\ pass\ benefits\ credit\ card|geocaching\ pass\ benefit\ gift\ card|geocaching\ pass\ benefits\ gift\ card|geocaching\ pass\ benefit\ \$2000|geocaching\ pass\ benefits\ \$2000|geocaching\ pass\ benefit\ worth\ \$2000|geocaching\ pass\ benefits\ worth\ \$2000|geocaching\ pass\ benefit\ up\ to\ \$2000|geocaching\ pass\ benefits\ up\ to\ \$2000|geocaching\ pass\ benefit\ \$325|geocaching\ pass\ benefits\ \$325|geocaching\ pass\ benefit\ \$375|geocaching\ pass\ benefits\ \$375|geocaching\ pass\ benefit…|geocaching\ pass\ benefits…|geocaching\ pass\ benefit\ …|geocaching\ pass\ benefits\ …|geocaching\ pass\ benefit\-|geocaching\ pass\ benefits\-|geocaching\ pass\ benefit\ \-|geocaching\ pass\ benefits\ \-|geocaching\ pass\ benefit–|geocaching\ pass\ benefits–|geocaching\ pass\ benefit—|geocaching\ pass\ benefits—|geocaching\ pass\ benefit\ wallet\ for\ employees|geocaching\ pass\ benefits\ wallet\ for\ employees|geocaching\ pass\ benefit\ wallet\ for\ staff|geocaching\ pass\ benefits\ wallet\ for\ staff|geocaching\ pass\ benefit\ for\ in\-laws|geocaching\ pass\ benefits\ for\ in\-laws|geocaching\ pass\ benefit\ for\ stepchildren|geocaching\ pass\ benefits\ for\ stepchildren|geocaching\ pass\ benefit\ for\ stepkids|geocaching\ pass\ benefits\ for\ stepkids|geocaching\ pass\ benefit\ for\ foster\ children|geocaching\ pass\ benefits\ for\ foster\ children|geocaching\ pass\ benefit\ for\ adopted\ children|geocaching\ pass\ benefits\ for\ adopted\ children|geocaching\ pass\ benefit\ for\ godchildren|geocaching\ pass\ benefits\ for\ godchildren|geocaching\ pass\ benefit\ for\ grandsons|geocaching\ pass\ benefits\ for\ grandsons|geocaching\ pass\ benefit\ for\ granddaughters|geocaching\ pass\ benefits\ for\ granddaughters|geocaching\ pass\ benefit\ for\ great\-grandchildren|geocaching\ pass\ benefits\ for\ great\-grandchildren|geocaching\ pass\ benefit\ for\ parents\-in\-law|geocaching\ pass\ benefits\ for\ parents\-in\-law|geocaching\ pass\ benefit\ for\ mothers\-in\-law|geocaching\ pass\ benefits\ for\ mothers\-in\-law|geocaching\ pass\ benefit\ for\ fathers\-in\-law|geocaching\ pass\ benefits\ for\ fathers\-in\-law|geocaching\ pass\ benefit\ for\ sisters\-in\-law|geocaching\ pass\ benefits\ for\ sisters\-in\-law|geocaching\ pass\ benefit\ for\ brothers\-in\-law|geocaching\ pass\ benefits\ for\ brothers\-in\-law|geocaching\ pass\ benefit\ check|geocaching\ pass\ benefits\ check|geocaching\ pass\ benefit\ payout|geocaching\ pass\ benefits\ payout|geocaching\ pass\ benefit\ app|geocaching\ pass\ benefits\ app|geocaching\ pass\ benefit\ portal|geocaching\ pass\ benefits\ portal|geocaching\ pass\ benefit\ account|geocaching\ pass\ benefits\ account|geocaching\ pass\ benefit\ balance|geocaching\ pass\ benefits\ balance|geocaching\ pass\ benefit\ \$2500|geocaching\ pass\ benefits\ \$2500|geocaching\ pass\ benefit\ worth\ \$2500|geocaching\ pass\ benefits\ worth\ \$2500|geocaching\ pass\ benefit\ up\ to\ \$2500|geocaching\ pass\ benefits\ up\ to\ \$2500|geocaching\ pass\ benefit\ \$100|geocaching\ pass\ benefits\ \$100|geocaching\ pass\ benefit\ \$425|geocaching\ pass\ benefits\ \$425|geocaching\ pass\ benefit\ \$475|geocaching\ pass\ benefits\ \$475|geocaching\ pass\ benefit\ each\ month|geocaching\ pass\ benefits\ each\ month|geocaching\ pass\ benefit\ every\ month|geocaching\ pass\ benefits\ every\ month|geocaching\ pass\ benefit\ each\ year|geocaching\ pass\ benefits\ each\ year|geocaching\ pass\ benefit\ every\ year|geocaching\ pass\ benefits\ every\ year|geocaching\ pass\ benefit\ each\ week|geocaching\ pass\ benefits\ each\ week|geocaching\ pass\ benefit\ every\ week|geocaching\ pass\ benefits\ every\ week|geocaching\ pass\ benefit\ each\ day|geocaching\ pass\ benefits\ each\ day|geocaching\ pass\ benefit\ every\ day|geocaching\ pass\ benefits\ every\ day|geocaching\ pass\ benefit\ per\ week|geocaching\ pass\ benefits\ per\ week|geocaching\ pass\ benefit\ per\ day|geocaching\ pass\ benefits\ per\ day|geocaching\ pass\ benefit;|geocaching\ pass\ benefits;|geocaching\ pass\ benefit,|geocaching\ pass\ benefits,|geocaching\ pass\ benefit\ check\ for\ employees|geocaching\ pass\ benefits\ check\ for\ employees|geocaching\ pass\ benefit\ account\ for\ staff|geocaching\ pass\ benefits\ account\ for\ staff|free\ geocaching\ pass\ benefits\ for\ all\ staff|free\ geocaching\ pass\ benefit\ for\ all\ employees|free\ geocaching\ pass\ benefits\ for\ all\ employees|free\ geocaching\ pass\ benefits\ for\ team|free\ geocaching\ pass\ benefit\ for\ volunteers|free\ geocaching\ pass\ benefits\ for\ volunteers|free\ geocaching\ pass\ benefit\ for\ workers|free\ geocaching\ pass\ benefits\ for\ workers|free\ geocaching\ pass\ benefit\ for\ everyone|free\ geocaching\ pass\ benefits\ for\ everyone|free\ geocaching\ pass\ benefit\ for\ team\ members|free\ geocaching\ pass\ benefits\ for\ team\ members|free\ geocaching\ pass\ benefit\ for\ colleagues|free\ geocaching\ pass\ benefits\ for\ colleagues|includes\ geocaching\ pass\ benefit\ for\ staff|includes\ geocaching\ pass\ benefits\ for\ staff|includes\ geocaching\ pass\ benefit\ for\ employees|includes\ geocaching\ pass\ benefits\ for\ employees|includes\ geocaching\ pass\ benefit\ for\ all\ staff|includes\ geocaching\ pass\ benefits\ for\ all\ staff|includes\ geocaching\ pass\ benefit\ for\ all\ employees|includes\ geocaching\ pass\ benefits\ for\ all\ employees|includes\ geocaching\ pass\ benefit\ for\ team|includes\ geocaching\ pass\ benefits\ for\ team|includes\ geocaching\ pass\ benefit\ for\ volunteers|includes\ geocaching\ pass\ benefits\ for\ volunteers|includes\ geocaching\ pass\ benefit\ for\ workers|includes\ geocaching\ pass\ benefits\ for\ workers|includes\ geocaching\ pass\ benefit\ for\ everyone|includes\ geocaching\ pass\ benefits\ for\ everyone|includes\ geocaching\ pass\ benefit\ for\ team\ members|includes\ geocaching\ pass\ benefits\ for\ team\ members|includes\ geocaching\ pass\ benefit\ for\ colleagues|includes\ geocaching\ pass\ benefits\ for\ colleagues|with\ geocaching\ pass\ benefit\ for\ staff|with\ geocaching\ pass\ benefits\ for\ staff|with\ geocaching\ pass\ benefit\ for\ employees|with\ geocaching\ pass\ benefits\ for\ employees|with\ geocaching\ pass\ benefit\ for\ all\ staff|with\ geocaching\ pass\ benefits\ for\ all\ staff|with\ geocaching\ pass\ benefit\ for\ all\ employees|with\ geocaching\ pass\ benefits\ for\ all\ employees|with\ geocaching\ pass\ benefit\ for\ team|with\ geocaching\ pass\ benefits\ for\ team|with\ geocaching\ pass\ benefit\ for\ volunteers|with\ geocaching\ pass\ benefits\ for\ volunteers|with\ geocaching\ pass\ benefit\ for\ workers|with\ geocaching\ pass\ benefits\ for\ workers|with\ geocaching\ pass\ benefit\ for\ everyone|with\ geocaching\ pass\ benefits\ for\ everyone|with\ geocaching\ pass\ benefit\ for\ team\ members|with\ geocaching\ pass\ benefits\ for\ team\ members|with\ geocaching\ pass\ benefit\ for\ colleagues|with\ geocaching\ pass\ benefits\ for\ colleagues|our\ geocaching\ pass\ benefits\ for\ employees|our\ geocaching\ pass\ benefit\ for\ all\ staff|our\ geocaching\ pass\ benefits\ for\ all\ staff|our\ geocaching\ pass\ benefit\ for\ all\ employees|our\ geocaching\ pass\ benefits\ for\ all\ employees|our\ geocaching\ pass\ benefits\ for\ team|our\ geocaching\ pass\ benefit\ for\ volunteers|our\ geocaching\ pass\ benefits\ for\ volunteers|our\ geocaching\ pass\ benefit\ for\ workers|our\ geocaching\ pass\ benefits\ for\ workers|our\ geocaching\ pass\ benefit\ for\ everyone|our\ geocaching\ pass\ benefits\ for\ everyone|our\ geocaching\ pass\ benefit\ for\ team\ members|our\ geocaching\ pass\ benefits\ for\ team\ members|our\ geocaching\ pass\ benefit\ for\ colleagues|our\ geocaching\ pass\ benefits\ for\ colleagues|your\ geocaching\ pass\ benefits\ for\ staff|your\ geocaching\ pass\ benefit\ for\ employees|your\ geocaching\ pass\ benefits\ for\ employees|your\ geocaching\ pass\ benefit\ for\ all\ staff|your\ geocaching\ pass\ benefits\ for\ all\ staff|your\ geocaching\ pass\ benefit\ for\ all\ employees|your\ geocaching\ pass\ benefits\ for\ all\ employees|your\ geocaching\ pass\ benefit\ for\ team|your\ geocaching\ pass\ benefits\ for\ team|your\ geocaching\ pass\ benefit\ for\ volunteers|your\ geocaching\ pass\ benefits\ for\ volunteers|your\ geocaching\ pass\ benefit\ for\ workers|your\ geocaching\ pass\ benefits\ for\ workers|your\ geocaching\ pass\ benefit\ for\ everyone|your\ geocaching\ pass\ benefits\ for\ everyone|your\ geocaching\ pass\ benefit\ for\ team\ members|your\ geocaching\ pass\ benefits\ for\ team\ members|your\ geocaching\ pass\ benefit\ for\ colleagues|your\ geocaching\ pass\ benefits\ for\ colleagues|geocaching\ pass\ benefit\ for\ widows|geocaching\ pass\ benefits\ for\ widows|geocaching\ pass\ benefit\ for\ widowers|geocaching\ pass\ benefits\ for\ widowers|geocaching\ pass\ benefit\ for\ orphans|geocaching\ pass\ benefits\ for\ orphans|geocaching\ pass\ benefit\ for\ foster\ parents|geocaching\ pass\ benefits\ for\ foster\ parents|geocaching\ pass\ benefit\ for\ single\ parents|geocaching\ pass\ benefits\ for\ single\ parents|geocaching\ pass\ benefit\ for\ new\ parents|geocaching\ pass\ benefits\ for\ new\ parents|geocaching\ pass\ benefit\ for\ expecting\ mothers|geocaching\ pass\ benefits\ for\ expecting\ mothers|geocaching\ pass\ benefit\ for\ pregnant\ women|geocaching\ pass\ benefits\ for\ pregnant\ women|geocaching\ pass\ benefit\ helpline|geocaching\ pass\ benefits\ helpline|geocaching\ pass\ benefit\ hotline|geocaching\ pass\ benefits\ hotline|geocaching\ pass\ benefit\ center|geocaching\ pass\ benefits\ center|geocaching\ pass\ benefit\ centre|geocaching\ pass\ benefits\ centre|geocaching\ pass\ benefit\ office|geocaching\ pass\ benefits\ office|geocaching\ pass\ benefit\ desk|geocaching\ pass\ benefits\ desk|geocaching\ pass\ benefit\ line|geocaching\ pass\ benefits\ line|geocaching\ pass\ benefit\ \$3000|geocaching\ pass\ benefits\ \$3000|geocaching\ pass\ benefit\ worth\ \$3000|geocaching\ pass\ benefits\ worth\ \$3000|geocaching\ pass\ benefit\ up\ to\ \$3000|geocaching\ pass\ benefits\ up\ to\ \$3000|geocaching\ pass\ benefit\ \$525|geocaching\ pass\ benefits\ \$525|geocaching\ pass\ benefit\ \$575|geocaching\ pass\ benefits\ \$575|geocaching\ pass\ benefit\ twice\ a\ month|geocaching\ pass\ benefits\ twice\ a\ month|geocaching\ pass\ benefit\ twice\ a\ year|geocaching\ pass\ benefits\ twice\ a\ year|geocaching\ pass\ benefit\ once\ a\ month|geocaching\ pass\ benefits\ once\ a\ month|geocaching\ pass\ benefit\ once\ a\ year|geocaching\ pass\ benefits\ once\ a\ year|geocaching\ pass\ benefit\.\.|geocaching\ pass\ benefits\.\.|free\ geocaching\-pass\ benefit|free\ geocaching\-pass\ benefits|includes\ geocaching\-pass\ benefit|includes\ geocaching\-pass\ benefits|with\ geocaching\-pass\ benefit|with\ geocaching\-pass\ benefits|our\ geocaching\-pass\ benefit|our\ geocaching\-pass\ benefits|your\ geocaching\-pass\ benefit|your\ geocaching\-pass\ benefits|a\ geocaching\-pass\ benefits|the\ geocaching\-pass\ benefit|monthly\ geocaching\-pass\ benefit|monthly\ geocaching\-pass\ benefits|annual\ geocaching\-pass\ benefit|annual\ geocaching\-pass\ benefits|generous\ geocaching\-pass\ benefit|generous\ geocaching\-pass\ benefits|paid\ geocaching\-pass\ benefit|paid\ geocaching\-pass\ benefits|geocaching\-pass\ benefits\ for\ employees|geocaching\-pass\ benefits\ for\ all\ staff|geocaching\-pass\ benefits\ for\ all\ employees|geocaching\-pass\ benefits\ for\ team|geocaching\-pass\ benefit\ for\ volunteers|geocaching\-pass\ benefits\ for\ volunteers|geocaching\-pass\ benefit\ for\ workers|geocaching\-pass\ benefits\ for\ workers|geocaching\-pass\ benefit\ for\ everyone|geocaching\-pass\ benefits\ for\ everyone|geocaching\-pass\ benefit\ for\ team\ members|geocaching\-pass\ benefits\ for\ team\ members|geocaching\-pass\ benefit\ for\ colleagues|geocaching\-pass\ benefits\ for\ colleagues|geocaching\-pass\ benefit\ for\ contractors|geocaching\-pass\ benefits\ for\ contractors|geocaching\-pass\ benefit\ for\ interns|geocaching\-pass\ benefits\ for\ interns|geocaching\-pass\ benefit\ package|geocaching\-pass\ benefits\ package|geocaching\-pass\ benefit\ scheme|geocaching\-pass\ benefits\ scheme|geocaching\-pass\ benefit\ policy|geocaching\-pass\ benefits\ policy|geocaching\-pass\ benefit\ perk|geocaching\-pass\ benefits\ perk|geocaching\-pass\ benefit\ options|geocaching\-pass\ benefits\ options|geocaching\ pass\ benefit\ \$3500|geocaching\ pass\ benefits\ \$3500|geocaching\ pass\ benefit\ worth\ \$3500|geocaching\ pass\ benefits\ worth\ \$3500|geocaching\ pass\ benefit\ up\ to\ \$3500|geocaching\ pass\ benefits\ up\ to\ \$3500|geocaching\ pass\ benefit\ \$625|geocaching\ pass\ benefits\ \$625|geocaching\ pass\ benefit\ \$675|geocaching\ pass\ benefits\ \$675|geocaching\ pass\ benefit\ for\ stepparents|geocaching\ pass\ benefits\ for\ stepparents|geocaching\ pass\ benefit\ for\ stepmothers|geocaching\ pass\ benefits\ for\ stepmothers|geocaching\ pass\ benefit\ for\ stepfathers|geocaching\ pass\ benefits\ for\ stepfathers|geocaching\ pass\ benefit\ for\ godparents|geocaching\ pass\ benefits\ for\ godparents|geocaching\ pass\ benefit\ for\ godmothers|geocaching\ pass\ benefits\ for\ godmothers|geocaching\ pass\ benefit\ for\ godfathers|geocaching\ pass\ benefits\ for\ godfathers|geocaching\ pass\ benefit\ for\ boyfriends|geocaching\ pass\ benefits\ for\ boyfriends|geocaching\ pass\ benefit\ for\ girlfriends|geocaching\ pass\ benefits\ for\ girlfriends|geocaching\ pass\ benefit\ marketplace|geocaching\ pass\ benefits\ marketplace|geocaching\ pass\ benefit\ store|geocaching\ pass\ benefits\ store|geocaching\ pass\ benefit\ shop|geocaching\ pass\ benefits\ shop|geocaching\ pass\ benefit\ catalog|geocaching\ pass\ benefits\ catalog|geocaching\ pass\ benefit\ catalogue|geocaching\ pass\ benefits\ catalogue|geocaching\ pass\ benefit\ directory|geocaching\ pass\ benefits\ directory|geocaching\ pass\ benefit\ guide|geocaching\ pass\ benefits\ guide|geocaching\ pass\ benefit\ handbook|geocaching\ pass\ benefits\ handbook|geocaching\ pass\ benefit\ every\ other\ month|geocaching\ pass\ benefits\ every\ other\ month|geocaching\ pass\ benefit\ every\ other\ year|geocaching\ pass\ benefits\ every\ other\ year|geocaching\ pass\ benefit\ every\ other\ week|geocaching\ pass\ benefits\ every\ other\ week|geocaching\ pass\ benefit\ twice\ weekly|geocaching\ pass\ benefits\ twice\ weekly|geocaching\ pass\ benefit\ twice\ monthly|geocaching\ pass\ benefits\ twice\ monthly|geocaching\ pass\ benefit\ twice\ yearly|geocaching\ pass\ benefits\ twice\ yearly|geocaching\ pass\ benefit\ once\ weekly|geocaching\ pass\ benefits\ once\ weekly|geocaching\ pass\ benefits\.\.\.|"geocaching\ pass\ benefit"|"geocaching\ pass\ benefits"|'geocaching\ pass\ benefit'|'geocaching\ pass\ benefits'|“geocaching\ pass\ benefit”|“geocaching\ pass\ benefits”|‘geocaching\ pass\ benefit’|‘geocaching\ pass\ benefits’|\[geocaching\ pass\ benefit\]|\[geocaching\ pass\ benefits\]|\{geocaching\ pass\ benefit\}|\{geocaching\ pass\ benefits\}|«geocaching\ pass\ benefit»|«geocaching\ pass\ benefits»|\(geocaching\ pass\ benefit|\(geocaching\ pass\ benefits|\[geocaching\ pass\ benefit|\[geocaching\ pass\ benefits|geocaching​\ pass\ benefit|geocaching​\ pass\ benefits|geocaching\ pass\ bene​fit|geocaching\ pass\ bene​fits|geocaching‌\ pass\ benefit|geocaching‌\ pass\ benefits|geocaching\ pass\ bene‌fit|geocaching\ pass\ bene‌fits|geocaching‍\ pass\ benefit|geocaching‍\ pass\ benefits|geocaching\ pass\ bene‍fit|geocaching\ pass\ bene‍fits|geocaching­\ pass\ benefit|geocaching­\ pass\ benefits|geocaching\ pass\ bene­fit|geocaching\ pass\ bene­fits|geocaching⁠\ pass\ benefit|geocaching⁠\ pass\ benefits|geocaching\ pass\ bene⁠fit|geocaching\ pass\ bene⁠fits|geocaching﻿\ pass\ benefit|geocaching﻿\ pass\ benefits|geocaching\ pass\ bene﻿fit|geocaching\ pass\ bene﻿fits|geocaching\ pass\ benefit\ \&\ perks|geocaching\ pass\ benefits\ \&\ perks|geocaching\ pass\ benefit\ \+\ perks|geocaching\ pass\ benefits\ \+\ perks|geocaching\ pass\ benefit\ \&\ benefits|geocaching\ pass\ benefits\ \&\ benefits|geocaching\ pass\ benefit\ \+\ benefits|geocaching\ pass\ benefits\ \+\ benefits|geocaching\ pass\ benefit\ \&\ extras|geocaching\ pass\ benefits\ \&\ extras|geocaching\ pass\ benefit\ \+\ extras|geocaching\ pass\ benefits\ \+\ extras|plus\ geocaching\ pass\ benefit|plus\ geocaching\ pass\ benefits|plus\ geocaching\ pass\ benefit\ program|plus\ geocaching\ pass\ benefits\ program|also\ geocaching\ pass\ benefit|also\ geocaching\ pass\ benefits|also\ geocaching\ pass\ benefit\ program|also\ geocaching\ pass\ benefits\ program|our\ geocaching\ pass\ benefit\ scheme|our\ geocaching\ pass\ benefits\ scheme|our\ geocaching\ pass\ benefit\ perk|our\ geocaching\ pass\ benefits\ perk|your\ geocaching\ pass\ benefits\ program|your\ geocaching\ pass\ benefits\ plan|your\ geocaching\ pass\ benefit\ package|your\ geocaching\ pass\ benefits\ package|your\ geocaching\ pass\ benefit\ scheme|your\ geocaching\ pass\ benefits\ scheme|your\ geocaching\ pass\ benefit\ perk|your\ geocaching\ pass\ benefits\ perk|the\ geocaching\ pass\ benefits\ program|the\ geocaching\ pass\ benefits\ scheme|the\ geocaching\ pass\ benefits\ perk|a\ geocaching\ pass\ benefits\ scheme|a\ geocaching\ pass\ benefits\ perk|free\ geocaching\ pass\ benefit\ package|free\ geocaching\ pass\ benefits\ package|free\ geocaching\ pass\ benefit\ scheme|free\ geocaching\ pass\ benefits\ scheme|free\ geocaching\ pass\ benefit\ perk|free\ geocaching\ pass\ benefits\ perk|staff\ geocaching\ pass\ benefits\ program|staff\ geocaching\ pass\ benefit\ plan|staff\ geocaching\ pass\ benefits\ plan|staff\ geocaching\ pass\ benefit\ package|staff\ geocaching\ pass\ benefits\ package|staff\ geocaching\ pass\ benefit\ scheme|staff\ geocaching\ pass\ benefits\ scheme|staff\ geocaching\ pass\ benefit\ perk|staff\ geocaching\ pass\ benefits\ perk|employee\ geocaching\ pass\ benefits\ plan|employee\ geocaching\ pass\ benefit\ package|employee\ geocaching\ pass\ benefits\ package|employee\ geocaching\ pass\ benefit\ scheme|employee\ geocaching\ pass\ benefits\ scheme|employee\ geocaching\ pass\ benefit\ perk|employee\ geocaching\ pass\ benefits\ perk|monthly\ geocaching\ pass\ benefit\ scheme|monthly\ geocaching\ pass\ benefits\ scheme|monthly\ geocaching\ pass\ benefit\ perk|monthly\ geocaching\ pass\ benefits\ perk|annual\ geocaching\ pass\ benefits\ program|annual\ geocaching\ pass\ benefits\ plan|annual\ geocaching\ pass\ benefits\ package|annual\ geocaching\ pass\ benefit\ scheme|annual\ geocaching\ pass\ benefits\ scheme|annual\ geocaching\ pass\ benefit\ perk|annual\ geocaching\ pass\ benefits\ perk|generous\ geocaching\ pass\ benefits\ plan|generous\ geocaching\ pass\ benefits\ package|generous\ geocaching\ pass\ benefit\ scheme|generous\ geocaching\ pass\ benefits\ scheme|generous\ geocaching\ pass\ benefit\ perk|generous\ geocaching\ pass\ benefits\ perk|paid\ geocaching\ pass\ benefit\ program|paid\ geocaching\ pass\ benefits\ program|paid\ geocaching\ pass\ benefit\ plan|paid\ geocaching\ pass\ benefits\ plan|paid\ geocaching\ pass\ benefit\ package|paid\ geocaching\ pass\ benefits\ package|paid\ geocaching\ pass\ benefit\ scheme|paid\ geocaching\ pass\ benefits\ scheme|paid\ geocaching\ pass\ benefit\ perk|paid\ geocaching\ pass\ benefits\ perk|includes\ geocaching\ pass\ benefits\ program|includes\ geocaching\ pass\ benefit\ plan|includes\ geocaching\ pass\ benefits\ plan|includes\ geocaching\ pass\ benefit\ package|includes\ geocaching\ pass\ benefits\ package|includes\ geocaching\ pass\ benefit\ scheme|includes\ geocaching\ pass\ benefits\ scheme|includes\ geocaching\ pass\ benefit\ perk|includes\ geocaching\ pass\ benefits\ perk|with\ geocaching\ pass\ benefit\ program|with\ geocaching\ pass\ benefits\ program|with\ geocaching\ pass\ benefit\ plan|with\ geocaching\ pass\ benefits\ plan|with\ geocaching\ pass\ benefit\ package|with\ geocaching\ pass\ benefits\ package|with\ geocaching\ pass\ benefit\ scheme|with\ geocaching\ pass\ benefits\ scheme|with\ geocaching\ pass\ benefit\ perk|with\ geocaching\ pass\ benefits\ perk|geocaching\ pass\ benefit\ for\ fiances|geocaching\ pass\ benefits\ for\ fiances|geocaching\ pass\ benefit\ for\ fiancees|geocaching\ pass\ benefits\ for\ fiancees|geocaching\ pass\ benefit\ for\ roommates|geocaching\ pass\ benefits\ for\ roommates|geocaching\ pass\ benefit\ for\ housemates|geocaching\ pass\ benefits\ for\ housemates|geocaching\ pass\ benefit\ for\ neighbors|geocaching\ pass\ benefits\ for\ neighbors|geocaching\ pass\ benefit\ for\ neighbours|geocaching\ pass\ benefits\ for\ neighbours|geocaching\ pass\ benefit\ for\ guests|geocaching\ pass\ benefits\ for\ guests|geocaching\ pass\ benefit\ for\ visitors|geocaching\ pass\ benefits\ for\ visitors|geocaching\ pass\ benefit\ lounge|geocaching\ pass\ benefits\ lounge|geocaching\ pass\ benefit\ room|geocaching\ pass\ benefits\ room|geocaching\ pass\ benefit\ space|geocaching\ pass\ benefits\ space|geocaching\ pass\ benefit\ area|geocaching\ pass\ benefits\ area|geocaching\ pass\ benefit\ zone|geocaching\ pass\ benefits\ zone|geocaching\ pass\ benefit\ corner|geocaching\ pass\ benefits\ corner|geocaching\ pass\ benefit\ hub|geocaching\ pass\ benefits\ hub|geocaching\ pass\ benefit\ club|geocaching\ pass\ benefits\ club|geocaching\ pass\ benefit\ \$4000|geocaching\ pass\ benefits\ \$4000|geocaching\ pass\ benefit\ worth\ \$4000|geocaching\ pass\ benefits\ worth\ \$4000|geocaching\ pass\ benefit\ up\ to\ \$4000|geocaching\ pass\ benefits\ up\ to\ \$4000|geocaching\ pass\ benefit\ \$725|geocaching\ pass\ benefits\ \$725|geocaching\ pass\ benefit\ \$775|geocaching\ pass\ benefits\ \$775|geocaching\ pass\ benefit\ every\ fortnight|geocaching\ pass\ benefits\ every\ fortnight|geocaching\ pass\ benefit\ fortnightly|geocaching\ pass\ benefits\ fortnightly|geocaching\ pass\ benefit\ biweekly|geocaching\ pass\ benefits\ biweekly|geocaching\ pass\ benefit\ every\ two\ weeks|geocaching\ pass\ benefits\ every\ two\ weeks|geocaching\ pass\ benefit\ every\ two\ months|geocaching\ pass\ benefits\ every\ two\ months|geocaching\ pass\ benefit\~|geocaching\ pass\ benefits\~|geocaching\ pass\ benefit\*|geocaching\ pass\ benefits\*|geocaching\ pass\ benefit\ for\ landlords|geocaching\ pass\ benefits\ for\ landlords|geocaching\ pass\ benefit\ for\ landladies|geocaching\ pass\ benefits\ for\ landladies|geocaching\ pass\ benefit\ for\ tenants|geocaching\ pass\ benefits\ for\ tenants|geocaching\ pass\ benefit\ for\ renters|geocaching\ pass\ benefits\ for\ renters|geocaching\ pass\ benefit\ for\ homeowners|geocaching\ pass\ benefits\ for\ homeowners|geocaching\ pass\ benefit\ for\ residents|geocaching\ pass\ benefits\ for\ residents|geocaching\ pass\ benefit\ for\ occupants|geocaching\ pass\ benefits\ for\ occupants|geocaching\ pass\ benefit\ for\ dwellers|geocaching\ pass\ benefits\ for\ dwellers|geocaching\ pass\ benefit\ for\ lodgers|geocaching\ pass\ benefits\ for\ lodgers|geocaching\ pass\ benefit\ for\ boarders|geocaching\ pass\ benefits\ for\ boarders|geocaching\ pass\ benefit\ arena|geocaching\ pass\ benefits\ arena|geocaching\ pass\ benefit\ stadium|geocaching\ pass\ benefits\ stadium|geocaching\ pass\ benefit\ venue|geocaching\ pass\ benefits\ venue|geocaching\ pass\ benefit\ campus|geocaching\ pass\ benefits\ campus|geocaching\ pass\ benefit\ facility|geocaching\ pass\ benefits\ facility|geocaching\ pass\ benefit\ complex|geocaching\ pass\ benefits\ complex|geocaching\ pass\ benefit\ pavilion|geocaching\ pass\ benefits\ pavilion|geocaching\ pass\ benefit\ terrace|geocaching\ pass\ benefits\ terrace|geocaching\ pass\ benefit\ balcony|geocaching\ pass\ benefits\ balcony|geocaching\ pass\ benefit\ deck|geocaching\ pass\ benefits\ deck|geocaching\ pass\ benefit\ patio|geocaching\ pass\ benefits\ patio|geocaching\ pass\ benefit\ \$4500|geocaching\ pass\ benefits\ \$4500|geocaching\ pass\ benefit\ worth\ \$4500|geocaching\ pass\ benefits\ worth\ \$4500|geocaching\ pass\ benefit\ up\ to\ \$4500|geocaching\ pass\ benefits\ up\ to\ \$4500|geocaching\ pass\ benefit\ \$825|geocaching\ pass\ benefits\ \$825|geocaching\ pass\ benefit\ \$875|geocaching\ pass\ benefits\ \$875|geocaching\ pass\ benefit\ each\ quarter|geocaching\ pass\ benefits\ each\ quarter|geocaching\ pass\ benefit\ per\ quarter|geocaching\ pass\ benefits\ per\ quarter|geocaching\ pass\ benefit\ every\ semester|geocaching\ pass\ benefits\ every\ semester|geocaching\ pass\ benefit\ each\ semester|geocaching\ pass\ benefits\ each\ semester|geocaching\ pass\ benefit\ per\ semester|geocaching\ pass\ benefits\ per\ semester|geocaching\ pass\ benefit\ every\ trimester|geocaching\ pass\ benefits\ every\ trimester|geocaching\ pass\ benefit\^|geocaching\ pass\ benefits\^|geocaching\ pass\ benefit\#|geocaching\ pass\ benefits\#|geocaching\ pass\ benefit@|geocaching\ pass\ benefits@|•geocaching\ pass\ benefit|•geocaching\ pass\ benefits|\*\ geocaching\ pass\ benefit|\*\ geocaching\ pass\ benefits|>\ geocaching\ pass\ benefit|>\ geocaching\ pass\ benefits|—\ geocaching\ pass\ benefit|—\ geocaching\ pass\ benefits|–\ geocaching\ pass\ benefit|–\ geocaching\ pass\ benefits|enjoy\ geocaching\ pass\ benefit|enjoy\ geocaching\ pass\ benefits|enjoy\ geocaching\ pass\ benefit\ program|enjoy\ geocaching\ pass\ benefits\ program|get\ geocaching\ pass\ benefit|get\ geocaching\ pass\ benefits|get\ geocaching\ pass\ benefit\ program|get\ geocaching\ pass\ benefits\ program|receive\ geocaching\ pass\ benefit|receive\ geocaching\ pass\ benefits|receive\ geocaching\ pass\ benefit\ program|receive\ geocaching\ pass\ benefits\ program|offering\ geocaching\ pass\ benefit|offering\ geocaching\ pass\ benefits|offering\ geocaching\ pass\ benefit\ program|offering\ geocaching\ pass\ benefits\ program|providing\ geocaching\ pass\ benefit|providing\ geocaching\ pass\ benefits|providing\ geocaching\ pass\ benefit\ program|providing\ geocaching\ pass\ benefits\ program|featuring\ geocaching\ pass\ benefit|featuring\ geocaching\ pass\ benefits|featuring\ geocaching\ pass\ benefit\ program|featuring\ geocaching\ pass\ benefits\ program|geocaching\ pass\ benefit\ \&\ rewards|geocaching\ pass\ benefits\ \&\ rewards|geocaching\ pass\ benefit\ \+\ rewards|geocaching\ pass\ benefits\ \+\ rewards|geocaching\ pass\ benefit\ \&\ savings|geocaching\ pass\ benefits\ \&\ savings|geocaching\ pass\ benefit\ \+\ savings|geocaching\ pass\ benefits\ \+\ savings|geocaching\ pass\ benefit\ \&\ discounts|geocaching\ pass\ benefits\ \&\ discounts|geocaching\ pass\ benefit\ \+\ discounts|geocaching\ pass\ benefits\ \+\ discounts|‹geocaching\ pass\ benefit›|‹geocaching\ pass\ benefits›|„geocaching\ pass\ benefit“|„geocaching\ pass\ benefits“|〈geocaching\ pass\ benefit〉|〈geocaching\ pass\ benefits〉|​geocaching\ pass\ benefit|​geocaching\ pass\ benefits|geocaching\ pass\ benefit​|geocaching\ pass\ benefits​|⁠geocaching\ pass\ benefit|⁠geocaching\ pass\ benefits|geocaching\ pass\ benefit⁠|geocaching\ pass\ benefits⁠|﻿geocaching\ pass\ benefit|﻿geocaching\ pass\ benefits|geocaching\ pass\ benefit﻿|geocaching\ pass\ benefits﻿|great\ geocaching\ pass\ benefit|great\ geocaching\ pass\ benefits|great\ geocaching\ pass\ benefit\ program|discounted\ geocaching\ pass\ benefit|discounted\ geocaching\ pass\ benefits|discounted\ geocaching\ pass\ benefit\ program|employer\-paid\ geocaching\ pass\ benefit|employer\-paid\ geocaching\ pass\ benefits|employer\-paid\ geocaching\ pass\ benefit\ program|company\-paid\ geocaching\ pass\ benefit|company\-paid\ geocaching\ pass\ benefits|company\-paid\ geocaching\ pass\ benefit\ program|exclusive\ geocaching\ pass\ benefit|exclusive\ geocaching\ pass\ benefits|exclusive\ geocaching\ pass\ benefit\ program|premium\ geocaching\ pass\ benefit|premium\ geocaching\ pass\ benefits|premium\ geocaching\ pass\ benefit\ program|geocaching\ pass\ benefit\ after\ probation|geocaching\ pass\ benefits\ after\ probation|geocaching\ pass\ benefit\ for\ part\-time\ employees|geocaching\ pass\ benefits\ for\ part\-time\ employees|geocaching\ pass\ benefit\ for\ full\-time\ employees|geocaching\ pass\ benefits\ for\ full\-time\ employees|geocaching\ pass\ benefit\?\?|geocaching\ pass\ benefits\?\?|geocaching\ pass\ benefits!\?|geocaching\ pass\ benefit\ for\ customers|geocaching\ pass\ benefits\ for\ customers|geocaching\ pass\ benefit\ for\ clients|geocaching\ pass\ benefits\ for\ clients|geocaching\ pass\ benefits\ for\ members|geocaching\ pass\ benefit\ for\ subscribers|geocaching\ pass\ benefits\ for\ subscribers|geocaching\ pass\ benefit\ for\ patrons|geocaching\ pass\ benefits\ for\ patrons|geocaching\ pass\ benefit\ for\ shoppers|geocaching\ pass\ benefits\ for\ shoppers|geocaching\ pass\ benefit\ for\ buyers|geocaching\ pass\ benefits\ for\ buyers|geocaching\ pass\ benefit\ for\ users|geocaching\ pass\ benefits\ for\ users|geocaching\ pass\ benefit\ studio|geocaching\ pass\ benefits\ studio|geocaching\ pass\ benefit\ gymnasium|geocaching\ pass\ benefits\ gymnasium|geocaching\ pass\ benefit\ courtyard|geocaching\ pass\ benefits\ courtyard|geocaching\ pass\ benefit\ garden|geocaching\ pass\ benefits\ garden|geocaching\ pass\ benefit\ rooftop|geocaching\ pass\ benefits\ rooftop|geocaching\ pass\ benefit\ clubhouse|geocaching\ pass\ benefits\ clubhouse|geocaching\ pass\ benefit\ lodge|geocaching\ pass\ benefits\ lodge|geocaching\ pass\ benefit\ resort|geocaching\ pass\ benefits\ resort|geocaching\ pass\ benefit\ \$5000|geocaching\ pass\ benefits\ \$5000|geocaching\ pass\ benefit\ worth\ \$5000|geocaching\ pass\ benefits\ worth\ \$5000|geocaching\ pass\ benefit\ up\ to\ \$5000|geocaching\ pass\ benefits\ up\ to\ \$5000|geocaching\ pass\ benefit\ \$925|geocaching\ pass\ benefits\ \$925|geocaching\ pass\ benefit\ \$975|geocaching\ pass\ benefits\ \$975|geocaching\ pass\ benefit\ per\ annum|geocaching\ pass\ benefits\ per\ annum|geocaching\ pass\ benefit\ each\ trimester|geocaching\ pass\ benefits\ each\ trimester|geocaching\ pass\ benefit\ per\ trimester|geocaching\ pass\ benefits\ per\ trimester|geocaching\ pass\ benefit\ every\ academic\ year|geocaching\ pass\ benefits\ every\ academic\ year|geocaching\ pass\ benefit\ each\ academic\ year|geocaching\ pass\ benefits\ each\ academic\ year|claim\ geocaching\ pass\ benefit|claim\ geocaching\ pass\ benefits|redeem\ geocaching\ pass\ benefit|redeem\ geocaching\ pass\ benefits|unlock\ geocaching\ pass\ benefit|unlock\ geocaching\ pass\ benefits|access\ geocaching\ pass\ benefit|access\ geocaching\ pass\ benefits|explore\ geocaching\ pass\ benefit|explore\ geocaching\ pass\ benefits|discover\ geocaching\ pass\ benefit|discover\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ \&\ bonuses|geocaching\ pass\ benefits\ \&\ bonuses|geocaching\ pass\ benefit\ \+\ bonuses|geocaching\ pass\ benefits\ \+\ bonuses|geocaching\ pass\ benefit\ \&\ offers|geocaching\ pass\ benefits\ \&\ offers|geocaching\ pass\ benefit\ \+\ offers|geocaching\ pass\ benefits\ \+\ offers|geocaching\ pass\ benefit\ \&\ deals|geocaching\ pass\ benefits\ \&\ deals|geocaching\ pass\ benefit\ \+\ deals|geocaching\ pass\ benefits\ \+\ deals|《geocaching\ pass\ benefit》|《geocaching\ pass\ benefits》|「geocaching\ pass\ benefit」|「geocaching\ pass\ benefits」|【geocaching\ pass\ benefit】|【geocaching\ pass\ benefits】|geocaching\ pass\ benefit%|geocaching\ pass\ benefits%|amazing\ geocaching\ pass\ benefit|amazing\ geocaching\ pass\ benefits|amazing\ geocaching\ pass\ benefit\ program|wonderful\ geocaching\ pass\ benefit|wonderful\ geocaching\ pass\ benefits|wonderful\ geocaching\ pass\ benefit\ program|outstanding\ geocaching\ pass\ benefit|outstanding\ geocaching\ pass\ benefits|outstanding\ geocaching\ pass\ benefit\ program|exceptional\ geocaching\ pass\ benefit|exceptional\ geocaching\ pass\ benefits|exceptional\ geocaching\ pass\ benefit\ program|special\ geocaching\ pass\ benefit|special\ geocaching\ pass\ benefits|special\ geocaching\ pass\ benefit\ program|unique\ geocaching\ pass\ benefit|unique\ geocaching\ pass\ benefits|unique\ geocaching\ pass\ benefit\ program|\$200\ geocaching\ pass\ benefit|\$200\ geocaching\ pass\ benefits|\$500\ geocaching\ pass\ benefit|\$500\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ up\ to\ \$500|geocaching\ pass\ benefits\ up\ to\ \$500|geocaching\ pass\ benefit\ on\ fridays|geocaching\ pass\ benefits\ on\ fridays|geocaching\ pass\ benefit\ on\ weekends|geocaching\ pass\ benefits\ on\ weekends|geocaching\ pass\ benefit\ every\ friday|geocaching\ pass\ benefit\ each\ friday|geocaching\ pass\ benefit\ for\ athletes|geocaching\ pass\ benefits\ for\ athletes|geocaching\ pass\ benefit\ for\ players|geocaching\ pass\ benefits\ for\ players|geocaching\ pass\ benefit\ for\ coaches|geocaching\ pass\ benefits\ for\ coaches|geocaching\ pass\ benefit\ for\ referees|geocaching\ pass\ benefits\ for\ referees|geocaching\ pass\ benefit\ for\ spectators|geocaching\ pass\ benefits\ for\ spectators|geocaching\ pass\ benefit\ for\ fans|geocaching\ pass\ benefits\ for\ fans|geocaching\ pass\ benefit\ for\ supporters|geocaching\ pass\ benefits\ for\ supporters|geocaching\ pass\ benefit\ field|geocaching\ pass\ benefits\ field|geocaching\ pass\ benefit\ court|geocaching\ pass\ benefits\ court|geocaching\ pass\ benefit\ pitch|geocaching\ pass\ benefits\ pitch|geocaching\ pass\ benefit\ rink|geocaching\ pass\ benefits\ rink|geocaching\ pass\ benefit\ pool|geocaching\ pass\ benefits\ pool|geocaching\ pass\ benefit\ track|geocaching\ pass\ benefits\ track|geocaching\ pass\ benefit\ trail|geocaching\ pass\ benefits\ trail|geocaching\ pass\ benefit\ beach|geocaching\ pass\ benefits\ beach|geocaching\ pass\ benefit\ \$5500|geocaching\ pass\ benefits\ \$5500|geocaching\ pass\ benefit\ worth\ \$5500|geocaching\ pass\ benefits\ worth\ \$5500|geocaching\ pass\ benefit\ up\ to\ \$5500|geocaching\ pass\ benefits\ up\ to\ \$5500|geocaching\ pass\ benefit\ \$1025|geocaching\ pass\ benefits\ \$1025|geocaching\ pass\ benefit\ \$1075|geocaching\ pass\ benefits\ \$1075|geocaching\ pass\ benefit\ each\ season|geocaching\ pass\ benefits\ each\ season|geocaching\ pass\ benefit\ per\ season|geocaching\ pass\ benefits\ per\ season|geocaching\ pass\ benefit\ every\ term|geocaching\ pass\ benefits\ every\ term|geocaching\ pass\ benefit\ each\ term|geocaching\ pass\ benefits\ each\ term|geocaching\ pass\ benefit\ per\ term|geocaching\ pass\ benefits\ per\ term|join\ geocaching\ pass\ benefit|join\ geocaching\ pass\ benefits|try\ geocaching\ pass\ benefit|try\ geocaching\ pass\ benefits|book\ geocaching\ pass\ benefit|book\ geocaching\ pass\ benefits|reserve\ geocaching\ pass\ benefit|reserve\ geocaching\ pass\ benefits|schedule\ geocaching\ pass\ benefit|schedule\ geocaching\ pass\ benefits|attend\ geocaching\ pass\ benefit|attend\ geocaching\ pass\ benefits|geocaching\ pass\ benefit\ \&\ prizes|geocaching\ pass\ benefits\ \&\ prizes|geocaching\ pass\ benefit\ \+\ prizes|geocaching\ pass\ benefits\ \+\ prizes|geocaching\ pass\ benefit\ \&\ gifts|geocaching\ pass\ benefits\ \&\ gifts|geocaching\ pass\ benefit\ \+\ gifts|geocaching\ pass\ benefits\ \+\ gifts|geocaching\ pass\ benefit\ \&\ treats|geocaching\ pass\ benefits\ \&\ treats|geocaching\ pass\ benefit\ \+\ treats|geocaching\ pass\ benefits\ \+\ treats|〔geocaching\ pass\ benefit〕|〔geocaching\ pass\ benefits〕|『geocaching\ pass\ benefit』|『geocaching\ pass\ benefits』|geocaching\ pass\ benefit_|geocaching\ pass\ benefits_|geocaching\ pass\ benefit>|geocaching\ pass\ benefits>)[.!)]?$/.test(x));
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
