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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kemari\ voucher\ benefit|kemari\ voucher\ benefit\ program|kemari\ voucher\ provided\ benefit|kemari\ voucher\ allowance\ benefit|kemari\ voucher\ stipend\ benefit|kemari\ voucher\ coverage\ benefit|kemari\ voucher\ perk\ benefit\ program|kemari\ voucher\ access\ benefit\ program|kemari\ voucher\ benefit\ provided|employee\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ program\ provided|kemari\ voucher\ benefits|kemari\ voucher\ benefit\ included|kemari\ voucher\ benefit\ package|includes\ kemari\ voucher\ benefit|free\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\-program|kemari\-voucher\ benefit\-program|kemari\ voucher\ benefit\ plan|kemari\ voucher\ benefit\ offered|kemari\ voucher\ benefits\ program|kemari\ voucher\-benefit|kemari\-voucher\ benefit|kemari\-voucher\-benefit|kemari\ voucher\-benefit\ program|kemari\ voucher\ benefits\ package|employee\ kemari\ voucher\ benefits|kemari\ voucher\ benefits\ included|kemari\-voucher\ benefits|kemari\ voucher\ benefits\ plan|kemari\ voucher\ benefits\ offered|includes\ kemari\ voucher\ benefits|free\ kemari\ voucher\ benefits|a\ kemari\ voucher\ benefit|the\ kemari\ voucher\ benefit|\(kemari\ voucher\ benefit\)|kemari\ voucher\ benefit\?|kemari\ voucher\ benefit:|kemari\ voucher\ benefits\ program\ provided|kemari–voucher\ benefit|a\ kemari\ voucher\ benefits|the\ kemari\ voucher\ benefits|free\ kemari\ voucher\ benefits\ program|includes\ kemari\ voucher\ benefit\ program|free\ kemari\ voucher\ benefit\ program|kemari\ voucher\ benefit\ available|kemari\ voucher\ benefits\ available|employee\ kemari\ voucher\ benefits\ program|our\ kemari\ voucher\ benefit|with\ kemari\ voucher\ benefit|kemari\ voucher–benefit|kemari\ voucher\ benefit\ for\ employees|kemari\ voucher\ benefits\ for\ employees|kemari\ voucher\ benefit\ for\ all\ employees|kemari\ voucher\ benefit\ for\ staff|kemari\ voucher\ benefits\ for\ staff|kemari\ voucher\ benefit\ for\ all\ staff|kemari\ voucher\ benefits\ for\ all\ staff|kemari—voucher\ benefit|kemari\ voucher—benefit|kemari—voucher\ benefits|kemari\ voucher—benefits|kemari–voucher\ benefits|kemari\ voucher–benefits|kemari\ voucher\-benefits|kemari\-voucher\-benefits|kemari\ voucher\-benefits\ program|kemari\-voucher\ benefits\ program|kemari\ voucher\ benefits\ for\ all\ employees|kemari\-voucher\ benefit\ program|kemari\-voucher\ benefit\ plan|kemari\-voucher\ benefits\ plan|kemari\ voucher\ benefit\ programs|kemari\ voucher\ benefits\ programs|kemari\ voucher\ benefits\-program|kemari–voucher\ benefit\ program|kemari—voucher\ benefit\ program|a\ kemari\ voucher\ benefit\ program|the\ kemari\ voucher\ benefit\ program|a\ kemari\ voucher\ benefits\ program|kemari–voucher–benefit|kemari–voucher–benefits|kemari—voucher—benefit|kemari\ voucher\ benefit\ for\ team|kemari\ voucher\ benefits\ for\ team|kemari\ voucher\ benefit\ for\ the\ team|kemari\ voucher\ benefits\ for\ the\ team|including\ kemari\ voucher\ benefit|including\ kemari\ voucher\ benefits|includes\ a\ kemari\ voucher\ benefit|includes\ the\ kemari\ voucher\ benefit|including\ a\ kemari\ voucher\ benefit|including\ the\ kemari\ voucher\ benefit|your\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ packages|kemari\ voucher\ benefit\ plans|kemari\ voucher\ benefits\ packages|kemari\ voucher\ benefits\ plans|kemari\ voucher\ benefit\ for\ everyone|kemari\ voucher\ benefits\ for\ everyone|kemari\ voucher\ benefit\ for\ members|kemari\ voucher\ benefit\ for\ workers|kemari—voucher—benefits|kemari\ voucher\ benefit\ for\ team\ members|kemari\ voucher\ benefits\ for\ team\ members|kemari\ voucher\ benefit\ for\ colleagues|kemari\ voucher\ benefits\ for\ colleagues|kemari\ voucher\ benefit\ for\ teammates|kemari\ voucher\ benefits\ for\ teammates|kemari\ voucher\ benefits\ for\ workers|kemari\ voucher\ benefit\ for\ all\ workers|kemari\ voucher\ benefit\ for\ personnel|kemari\ voucher\ benefits\ for\ personnel|kemari\ voucher\ benefits\ for\ all\ workers|kemari\ voucher\ benefit\ for\ all\ teammates|kemari\ voucher\ benefit\ for\ all\ personnel|kemari\ voucher\ benefits\ for\ all\ members|kemari\ voucher\ benefit\ for\ all\ members|kemari\ voucher\ benefit\ program\ for\ employees|kemari\ voucher\ benefits\ program\ for\ employees|kemari\ voucher\ benefit\ plan\ for\ staff|kemari\ voucher\ benefits\ plan\ for\ staff|kemari\ voucher\ benefit\ program\ for\ staff|kemari\ voucher\ benefit\ plan\ for\ employees|kemari\ voucher\ benefits\ program\ for\ staff|kemari\ voucher\ benefits\ plan\ for\ employees|kemari\ voucher\ benefit\ for\ our\ staff|kemari\ voucher\ benefits\ for\ our\ staff|kemari\ voucher\ benefit\ for\ our\ team|kemari\ voucher\ benefits\ for\ our\ team|kemari\ voucher\ benefit\ for\ our\ employees|employee\ kemari\ voucher\ benefit\ program|employee\ kemari\ voucher\ benefit\ plan|employees\ kemari\ voucher\ benefit\ program|staff\ kemari\ voucher\ benefit\ program|monthly\ kemari\ voucher\ benefit|monthly\ kemari\ voucher\ benefits|monthly\ kemari\ voucher\ benefit\ program|monthly\ kemari\ voucher\ benefits\ program|monthly\ kemari\ voucher\ benefit\ plan|monthly\ kemari\ voucher\ benefits\ plan|free\ kemari\ voucher\ benefit\ plan|free\ kemari\ voucher\ benefits\ plan|kemari\ voucher\ benefit\ plan\ provided|kemari\ voucher\ benefits\ plan\ provided|kemari\ voucher\ benefit\ package\ provided|our\ kemari\ voucher\ benefits|kemari\-voucher\ benefit\ for\ staff|kemari\-voucher\ benefits\ for\ staff|kemari\-voucher\ benefit\ for\ employees|kemari\-voucher\ benefit\ for\ team|kemari\-voucher\ benefit\ for\ all\ employees|kemari\-voucher\ benefit\ for\ all\ staff|kemari\ voucher\ benefit\ for\ contractors|kemari\ voucher\ benefits\ for\ contractors|kemari\ voucher\ benefit\ scheme|kemari\ voucher\ benefits\ scheme|a\ kemari\-voucher\-benefit|a\ kemari\-voucher\ benefit|a\ kemari\ voucher\-benefit|the\ kemari\-voucher\-benefit|the\ kemari\-voucher\ benefits|the\ kemari\ voucher\-benefits|the\ kemari\-voucher\-benefits|kemari\-voucher\ benefits\ programs|kemari\-voucher\-benefits\ programs|kemari\ voucher\-benefits\ programs|annual\ kemari\ voucher\ benefit|annual\ kemari\ voucher\ benefits|annual\ kemari\ voucher\ benefit\ program|annual\ kemari\ voucher\ benefit\ plan|kemari\ voucher\ benefit\ for\ interns|kemari\ voucher\ benefits\ for\ interns|kemari\ voucher\ benefit\ program\ for\ interns|generous\ kemari\ voucher\ benefit|generous\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ for\ you|kemari\ voucher\ benefits\ for\ you|with\ a\ kemari\ voucher\ benefit|with\ a\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ program\ for\ team|kemari\ voucher\ benefits\ program\ for\ team|kemari\ voucher\ benefit\ plan\ for\ team|kemari\ voucher\ benefits\ plan\ for\ team|kemari\ voucher\ benefit\ program\ for\ the\ team|kemari\ voucher\ benefit\ plan\ for\ the\ team|kemari\ voucher\ benefit\ program\ for\ our\ team|kemari\ voucher\ benefit\ plan\ for\ our\ team|kemari\ voucher\ benefit\ package\ for\ team|kemari\ voucher\ benefits\ package\ for\ team|kemari\ voucher\ benefit\ programs\ for\ team|kemari\ voucher\ benefit\ plans\ for\ team|kemari\ voucher\ benefit\ for\ new\ hires|kemari\ voucher\ benefits\ for\ new\ hires|kemari\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kemari\ voucher\ benefit|quarterly\ kemari\ voucher\ benefits|quarterly\ kemari\ voucher\ benefit\ program|quarterly\ kemari\ voucher\ benefit\ plan|kemari\ vouchers\ benefit|kemari\ vouchers\ benefits|kemari\ voucher\ benefit\ monthly|kemari\ voucher\ benefits\ monthly|wellness\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\.\.\.|kemari\ voucher\ benefit\ program\ for\ all\ employees|kemari\ voucher\ benefit\ plan\ for\ all\ staff|kemari\ voucher\ benefit\ package\ for\ employees|kemari\ voucher\ benefit\ program\ for\ contractors|kemari\ voucher\ benefit\ scheme\ for\ employees|kemari\ voucher\ benefit\ for\ all\ team\ members|kemari\ voucher\ benefit\ available\ for\ employees|kemari\ voucher\ benefit\ included\ for\ staff|kemari\ voucher\ benefit\ stipend|kemari\ voucher\ benefit\ of\ \$100|kemari\ voucher\ benefits\ program\ for\ all\ employees|kemari\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kemari\ voucher\ benefit|free\ monthly\ kemari\ voucher\ benefits|monthly\ free\ kemari\ voucher\ benefit|free\ weekly\ kemari\ voucher\ benefit|free\ annual\ kemari\ voucher\ benefit|free\ quarterly\ kemari\ voucher\ benefit|weekly\ kemari\ voucher\ benefit|weekly\ kemari\ voucher\ benefits|daily\ kemari\ voucher\ benefit|daily\ kemari\ voucher\ benefits|generous\ kemari\ voucher\ benefit\ program|generous\ kemari\ voucher\ benefits\ program|generous\ kemari\ voucher\ benefit\ plan|generous\ kemari\ voucher\ benefit\ package|monthly\ kemari\ voucher\ benefit\ package|monthly\ kemari\ voucher\ benefits\ package|annual\ kemari\ voucher\ benefit\ package|quarterly\ kemari\ voucher\ benefit\ package|weekly\ kemari\ voucher\ benefit\ package|monthly\ kemari\ voucher\ stipend\ benefit|kemari\ voucher\ benefit\ entitlement|kemari\ voucher\ benefits\ entitlement|kemari\ voucher\ benefit\ offer|kemari\ voucher\ benefits\ offer|kemari\ voucher\ benefit\ perk|kemari\ voucher\ benefits\ perk|kemari\ voucher\ benefit\ available\ for\ staff|kemari\ voucher\ benefit\ \(included\)|kemari\ voucher\ benefits\ \(included\)|free\ kemari\ voucher\ benefit\ for\ staff|free\ kemari\ voucher\ benefits\ for\ staff|free\ kemari\ voucher\ benefit\ for\ employees|free\ kemari\ voucher\ benefits\ for\ employees|free\ kemari\ voucher\ benefit\ for\ team|free\ kemari\ voucher\ benefit\ for\ all\ staff|free\ kemari\ voucher\ benefit\ for\ our\ staff|free\ kemari\ voucher\ benefit\ for\ our\ team|our\ kemari\ voucher\ benefit\ program|our\ kemari\ voucher\ benefits\ program|our\ kemari\ voucher\ benefit\ plan|our\ kemari\ voucher\ benefits\ plan|our\ kemari\ voucher\ benefit\ package|our\ kemari\ voucher\ benefits\ package|your\ kemari\ voucher\ benefit\ program|your\ kemari\ voucher\ benefit\ plan|kemari\ voucher\ benefit\ for\ remote\ staff|kemari\ voucher\ benefits\ for\ remote\ staff|kemari\ voucher\ benefit\ for\ remote\ employees|kemari\ voucher\ benefits\ for\ remote\ employees|kemari\ voucher\ benefit\ for\ remote\ team|kemari\ voucher\ benefit\ for\ remote\ workers|kemari\ voucher\ benefit\ for\ remote\ team\ members|remote\ kemari\ voucher\ benefit|remote\ kemari\ voucher\ benefits|remote\ kemari\ voucher\ benefit\ program|kemari\ voucher\ benefit\ for\ hybrid\ staff|kemari\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ for\ on\-site\ staff|staff\ kemari\ voucher\ benefit|staff\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ schemes|kemari\ voucher\ benefits\ schemes|kemari\ voucher\ benefit\ of\ \$50|kemari\ voucher\ benefits\ of\ \$50|kemari\ voucher\ benefit\ of\ \$25|kemari\ voucher\ benefit\ of\ \$200|monthly\ free\ kemari\ voucher\ benefits|free\ monthly\ kemari\ voucher\ benefit\ program|with\ kemari\ voucher\ benefits|with\ the\ kemari\ voucher\ benefit|with\ the\ kemari\ voucher\ benefits|our\ kemari\ voucher\ benefit\ for\ staff|our\ kemari\ voucher\ benefits\ for\ staff|our\ kemari\ voucher\ benefit\ for\ employees|our\ kemari\ voucher\ benefit\ for\ team|your\ kemari\ voucher\ benefit\ for\ staff|kemari\ voucher\ benefits\ provided|kemari\ voucher\ benefit\ provided\ for\ staff|weekly\ kemari\ voucher\ benefit\ program|weekly\ kemari\ voucher\ benefits\ program|weekly\ kemari\ voucher\ benefit\ plan|daily\ kemari\ voucher\ benefit\ program|kemari\ voucher\ benefit\ for\ part\-timers|kemari\ voucher\ benefits\ for\ part\-timers|kemari\ voucher\ benefit\ for\ part\-time\ staff|kemari\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kemari\ voucher\ benefit|complimentary\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ for\ vendors|kemari\ voucher\ benefits\ for\ vendors|kemari\ voucher\ benefit\ onsite|kemari\ voucher\ benefits\ onsite|kemari\ voucher\ benefit\ on\-site|kemari\ voucher\ benefit\ for\ seasonal\ staff|kemari\ voucher\ benefits\ for\ seasonal\ staff|kemari\ voucher\ benefit\ for\ temporary\ staff|kemari\ voucher\ benefits\ for\ temporary\ staff|kemari\ voucher\ benefit\ for\ contract\ staff|kemari\ voucher\ benefits\ for\ contract\ staff|kemari\ voucher\ benefits\ for\ on\-site\ staff|kemari\ voucher\ benefits\ for\ on\-site\ employees|kemari\ voucher\ benefits\ for\ hybrid\ staff|kemari\ voucher\ benefits\ for\ hybrid\ employees|kemari\ voucher\ benefit\ for\ hybrid\ team|kemari\ voucher\ benefits\ for\ hybrid\ team|kemari\ voucher\ benefits\ for\ remote\ workers|kemari\ voucher\ benefit\ for\ on\-site\ team|kemari\ voucher\ benefits\ for\ on\-site\ team|kemari\ voucher\ benefit\ for\ on\-site\ workers|kemari\ voucher\ benefits\ for\ on\-site\ workers|kemari\ voucher\ benefit\ included\ for\ everyone|kemari\ voucher\ benefits\ included\ for\ everyone|kemari\ voucher\ benefit\ \(free\)|kemari\ voucher\ benefits\ \(free\)|kemari\ voucher\ benefit\ for\ seasonal\ employees|kemari\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kemari\ voucher\ benefit|temporary\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ for\ seasonal\ workers|kemari\ voucher\ benefits\ for\ seasonal\ workers|kemari\ voucher\ benefit\ for\ contract\ workers|kemari\ voucher\ benefits\ for\ contract\ workers|kemari\ voucher\ benefit\ for\ hybrid\ workers|kemari\ voucher\ benefits\ for\ hybrid\ workers|kemari\ voucher\ benefit\ options|kemari\ voucher\ benefits\ options|kemari\ voucher\ benefit\ option|kemari\ voucher\ benefit\ for\ volunteers|kemari\ voucher\ benefits\ for\ volunteers|kemari\ voucher\ benefits\?|kemari\ voucher\ benefits:|kemari\ voucher\ benefits\.|kemari\ voucher\ benefits!|kemari\ voucher\ benefits\)|kemari\ voucher\ benefit\ included\ for\ all|employees\ kemari\ voucher\ benefit|employees\ kemari\ voucher\ benefits|a\ kemari\ voucher\ benefit\ for\ employees|a\ kemari\ voucher\ benefit\ for\ staff|the\ kemari\ voucher\ benefit\ for\ employees|the\ kemari\ voucher\ benefit\ for\ staff|kemari\ voucher\ benefit\ for\ the\ whole\ team|kemari\ voucher\ benefits\ for\ the\ whole\ team|kemari\ voucher\ benefit\ for\ everybody|kemari\ voucher\ benefits\ for\ everybody|paid\ kemari\ voucher\ benefit|paid\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ reimbursement|kemari\ voucher\ benefits\ reimbursement|kemari\ voucher\ benefit\ for\ new\ staff|kemari\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kemari\ voucher\ benefit|includes\ generous\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ for\ new\ employees|kemari\ voucher\ benefits\ for\ new\ employees|kemari\ voucher\ benefit\ for\ all|kemari\ voucher\ benefits\ for\ all|kemari\ voucher\ benefit\ for\ the\ staff|kemari\ voucher\ benefits\ for\ the\ staff|kemari\ voucher\ benefit\ for\ the\ employees|kemari\ voucher\ benefits\ for\ the\ employees|kemari\ voucher\ benefit\ for\ people|kemari\ voucher\ benefits\ for\ people|kemari\ voucher\ benefit\ for\ the\ office|kemari\ voucher\ benefits\ for\ the\ office|offers\ kemari\ voucher\ benefit|offers\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ at\ no\ cost|kemari\ voucher\ benefits\ at\ no\ cost|kemari\ voucher\ benefit\ annually|kemari\ voucher\ benefits\ annually|kemari\ voucher\ benefit\ yearly|kemari\ voucher\ benefits\ yearly|kemari\ voucher\ benefit\ for\ staff\ members|kemari\ voucher\ benefits\ for\ staff\ members|kemari\ voucher\ benefit\ of\ \$75|kemari\ voucher\ benefit\ of\ \$150|kemari\ voucher\ benefit\ of\ \$1000|yearly\ kemari\ voucher\ benefit|yearly\ kemari\ voucher\ benefits|we\ offer\ a\ kemari\ voucher\ benefit|we\ offer\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ applies|kemari\ voucher\ benefits\ apply|kemari\ voucher\ benefit\ eligibility|kemari\ voucher\ benefits\ eligibility|kemari\ voucher\ benefit\ for\ freelancers|kemari\ voucher\ benefits\ for\ freelancers|kemari\ voucher\ benefit\ for\ gig\ workers|kemari\ voucher\ benefit\ for\ shift\ workers|kemari\ voucher\ benefit\ for\ night\ staff|kemari\ voucher\ benefit\ for\ weekend\ staff|kemari\ voucher\ benefit\ for\ hourly\ staff|kemari\ voucher\ benefit\ for\ managers|kemari\ voucher\ benefit\ for\ directors|kemari\ voucher\ benefit\ for\ drivers|kemari\ voucher\ benefit\ for\ nurses|kemari\ voucher\ benefit\ for\ trainees|kemari\ voucher\ benefit\ for\ part\-time\ workers|kemari\ voucher\ benefits\ for\ part\-time\ workers|kemari\ voucher\ benefit\ for\ full\-time\ workers|kemari\ voucher\ benefits\ for\ full\-time\ workers|kemari\ voucher\ benefit\ for\ our\ contractors|kemari\ voucher\ benefits\ for\ our\ contractors|kemari\ voucher\ benefit\ of\ \$250|kemari\ voucher\ benefit\ of\ \$300|kemari\ voucher\ benefit\ worth\ \$100|kemari\ voucher\ benefit\ worth\ \$500|kemari\ voucher\ benefit\ up\ to\ \$100|kemari\ voucher\ benefits\ up\ to\ \$100|kemari\ voucher\ benefit\ \(monthly\)|kemari\ voucher\ benefits\ \(monthly\)|kemari\ voucher\ benefit\ \(remote\)|kemari\ voucher\ benefit\ \(for\ employees\)|kemari\ voucher\ benefit\ subsidy|kemari\ voucher\ benefit\ discount|kemari\ voucher\ benefit\ voucher|subsidized\ kemari\ voucher\ benefit|subsidized\ kemari\ voucher\ benefits|company\ kemari\ voucher\ benefit|company\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ –\ program|kemari\ voucher\ benefit\ –\ included|kemari\ voucher\ benefit!!|kemari\ voucher\ benefits!!|kemari\ voucher\ benefit!\?|kemari\ voucher\ benefit\ for\ students|kemari\ voucher\ benefits\ for\ students|kemari\ voucher\ benefit\ for\ learners|kemari\ voucher\ benefits\ for\ learners|kemari\ voucher\ benefit\ for\ pupils|kemari\ voucher\ benefit\ for\ teachers|kemari\ voucher\ benefit\ for\ parents|kemari\ voucher\ benefit\ for\ graduates|kemari\ voucher\ benefit\ for\ alumni|kemari\ voucher\ benefit\ for\ a\ student|student\ kemari\ voucher\ benefit|student\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ credit|kemari\ voucher\ benefits\ credit|kemari\ voucher\ benefit\ credits|kemari\ voucher\ benefit\ worth\ \$250|kemari\ voucher\ benefits\ worth\ \$250|kemari\ voucher\ benefit\ worth\ \$50|kemari\ voucher\ benefit\ worth\ \$200|kemari\ voucher\ benefit\ worth\ \$75|kemari\ voucher\ benefit\ worth\ \$150|kemari\ voucher\ benefit\ of\ \$500|kemari\ voucher\ benefits\ of\ \$500|kemari\ voucher\ benefit\ up\ to\ \$250|kemari\ voucher\ benefits\ up\ to\ \$250|kemari\ voucher\ benefit\ allowance|kemari\ voucher\ benefits\ allowance|kemari\ voucher\ benefit\ cashback|kemari\ voucher\ benefit\ rebate|kemari\ voucher\ benefit\ refund|kemari\ voucher\ benefit\-programs|kemari\ voucher\ benefits\-programs|kemari\ voucher\ benefit\-plans|kemari\ voucher\ benefit\-packages|kemari\ voucher\ benefit–program|kemari\ voucher\ benefit–programs|kemari\ voucher\ benefit–plan|kemari\ voucher\ benefit–plans|kemari\ voucher\ benefit–package|kemari\ voucher\ benefit–packages|kemari\ voucher\ benefits–program|kemari\ voucher\ benefits–programs|kemari\ voucher\ benefit—program|kemari\ voucher\ benefit—programs|kemari\ voucher\ benefit—plan|kemari\ voucher\ benefit—package|kemari\ voucher\ benefit\ \(staff\)|kemari\ voucher\ benefits\ \(staff\)|kemari\ voucher\ benefit\ \(employees\)|kemari\ voucher\ benefit\ \(team\)|kemari\ voucher\ benefit\ \(all\ staff\)|kemari\ voucher\ benefit\ \(everyone\)|kemari\ voucher\ benefit\ \(for\ staff\)|no\ kemari\ voucher\ benefit|no\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ policy|kemari\ voucher\ benefits\ policy|kemari\ voucher\ benefit\ policies|kemari\ voucher\ benefits–plan|kemari\ voucher\ benefits–plans|kemari\ voucher\ benefits–package|kemari\ voucher\ benefits–packages|kemari\ voucher\ benefits—program|kemari\ voucher\ benefits—programs|kemari\ voucher\ benefits—plan|kemari\ voucher\ benefits—plans|kemari\ voucher\ benefits—package|kemari\ voucher\ benefits—packages|kemari\ voucher\ benefit—plans|kemari\ voucher\ benefit—packages|kemari\ voucher\ benefit\-perk|kemari\ voucher\ benefit\-perks|kemari\ voucher\ benefits\-perk|kemari\ voucher\ benefit\-scheme|kemari\ voucher\ benefit\-schemes|kemari\ voucher\ benefit\-option|kemari\ voucher\ benefit\-options|kemari\ voucher\ benefit\-policy|kemari\ voucher\ benefit\-policies|kemari\ voucher\ benefit\-entitlement|kemari\ voucher\ benefit\-reimbursement|kemari\ voucher\ benefit\-stipend|kemari\ voucher\ benefit\-allowance|a\ kemari\ voucher\ benefit\ plan|a\ kemari\ voucher\ benefit\ plans|a\ kemari\ voucher\ benefit\ package|a\ kemari\ voucher\ benefit\ packages|a\ kemari\ voucher\ benefits\ plan|a\ kemari\ voucher\ benefits\ package|a\ kemari\ voucher\ benefit\ perk|a\ kemari\ voucher\ benefit\ scheme|a\ kemari\ voucher\ benefit\ policy|the\ kemari\ voucher\ benefit\ plan|the\ kemari\ voucher\ benefit\ package|the\ kemari\ voucher\ benefits\ plan|the\ kemari\ voucher\ benefits\ package|the\ kemari\ voucher\ benefit\ perk|the\ kemari\ voucher\ benefit\ scheme|kemari\ voucher\ benefit\ today|kemari\ voucher\ benefits\ today|kemari\ voucher\ benefit\ now|kemari\ voucher\ benefits\ now|kemari\ voucher\ benefit\ plan\ today|kemari\ voucher\ benefit\ program\ today|kemari\ voucher\ benefit\ of\ \$400|kemari\ voucher\ benefits\ of\ \$400|kemari\ voucher\ benefit\ worth\ \$400|kemari\ voucher\ benefits\ worth\ \$400|kemari\ voucher\ benefit\ up\ to\ \$400|kemari\ voucher\ benefits\ up\ to\ \$400|kemari\ voucher\ benefit\ of\ \$600|kemari\ voucher\ benefits\ of\ \$600|kemari\ voucher\ benefit\ worth\ \$600|kemari\ voucher\ benefits\ worth\ \$600|kemari\ voucher\ benefit\ up\ to\ \$600|kemari\ voucher\ benefits\ up\ to\ \$600|kemari\ voucher\ benefit\ of\ \$800|kemari\ voucher\ benefits\ of\ \$800|kemari\ voucher\ benefit\ worth\ \$800|kemari\ voucher\ benefits\ worth\ \$800|kemari\ voucher\ benefit\ up\ to\ \$800|kemari\ voucher\ benefits\ up\ to\ \$800|kemari\ voucher\ benefit\ for\ dads|kemari\ voucher\ benefits\ for\ dads|kemari\ voucher\ benefit\ for\ fathers|kemari\ voucher\ benefits\ for\ fathers|kemari\ voucher\ benefits\ for\ parents|kemari\ voucher\ benefit\ for\ crew|kemari\ voucher\ benefits\ for\ crew|kemari\ voucher\ benefit\ for\ aides|kemari\ voucher\ benefits\ for\ aides|kemari\ voucher\ benefit\ for\ temps|kemari\ voucher\ benefits\ for\ temps|kemari\ voucher\ benefit\ for\ helpers|kemari\ voucher\ benefits\ for\ helpers|kemari\ voucher\ benefit\ for\ apprentices|kemari\ voucher\ benefits\ for\ apprentices|kemari\ voucher\ benefit\ for\ applicants|kemari\ voucher\ benefits\ for\ applicants|kemari\ voucher\ benefit\ for\ candidates|kemari\ voucher\ benefits\ for\ candidates|kemari\ voucher\ benefit\ for\ executives|kemari\ voucher\ benefits\ for\ executives|kemari\ voucher\ benefit\ bonus|kemari\ voucher\ benefits\ bonus|kemari\ voucher\ benefit\ grant|kemari\ voucher\ benefits\ grant|kemari\ voucher\ benefit\ points|kemari\ voucher\ benefits\ points|kemari\ voucher\ benefit\ reward|kemari\ voucher\ benefits\ reward|kemari\ voucher\ benefit\ coverage|kemari\ voucher\ benefits\ coverage|kemari\ voucher\ benefit\ fund|kemari\ voucher\ benefits\ fund|kemari\ voucher\ benefit\ support|kemari\ voucher\ benefits\ support|additional\ kemari\ voucher\ benefit|additional\ kemari\ voucher\ benefits|extra\ kemari\ voucher\ benefit|extra\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ \$400|kemari\ voucher\ benefits\ \$400|kemari\ voucher\ benefit\ \$600|kemari\ voucher\ benefits\ \$600|kemari\ voucher\ benefit\ \$800|kemari\ voucher\ benefits\ \$800|kemari\ voucher\ benefit\ \$900|kemari\ voucher\ benefits\ \$900|kemari\ voucher\ benefit\ of\ \$900|kemari\ voucher\ benefits\ of\ \$900|kemari\ voucher\ benefit\ worth\ \$900|kemari\ voucher\ benefits\ worth\ \$900|kemari\ voucher\ benefit\ up\ to\ \$900|kemari\ voucher\ benefits\ up\ to\ \$900|kemari\ voucher\ benefit\ for\ moms|kemari\ voucher\ benefits\ for\ moms|kemari\ voucher\ benefit\ for\ mothers|kemari\ voucher\ benefits\ for\ mothers|kemari\ voucher\ benefit\ for\ kids|kemari\ voucher\ benefits\ for\ kids|kemari\ voucher\ benefit\ for\ children|kemari\ voucher\ benefits\ for\ children|kemari\ voucher\ benefit\ for\ seniors|kemari\ voucher\ benefits\ for\ seniors|kemari\ voucher\ benefit\ for\ retirees|kemari\ voucher\ benefits\ for\ retirees|kemari\ voucher\ benefit\ for\ veterans|kemari\ voucher\ benefits\ for\ veterans|kemari\ voucher\ benefit\ for\ spouses|kemari\ voucher\ benefits\ for\ spouses|kemari\ voucher\ benefit\ for\ partners|kemari\ voucher\ benefits\ for\ partners|kemari\ voucher\ benefit\ for\ families|kemari\ voucher\ benefits\ for\ families|kemari\ voucher\ benefit\ for\ dependents|kemari\ voucher\ benefits\ for\ dependents|kemari\ voucher\ benefit\ card|kemari\ voucher\ benefits\ card|kemari\ voucher\ benefit\ pass|kemari\ voucher\ benefits\ pass|kemari\ voucher\ benefit\ access|kemari\ voucher\ benefits\ access|kemari\ voucher\ benefit\ entry|kemari\ voucher\ benefits\ entry|kemari\ voucher\ benefit\ \$1000|kemari\ voucher\ benefits\ \$1000|kemari\ voucher\ benefit\ worth\ \$1000|kemari\ voucher\ benefits\ worth\ \$1000|kemari\ voucher\ benefit\ up\ to\ \$1000|kemari\ voucher\ benefits\ up\ to\ \$1000|kemari\ voucher\ benefit\ \$125|kemari\ voucher\ benefits\ \$125|kemari\ voucher\ benefit\ \$175|kemari\ voucher\ benefits\ \$175|kemari\ voucher\ benefit\ for\ grandparents|kemari\ voucher\ benefits\ for\ grandparents|kemari\ voucher\ benefit\ for\ toddlers|kemari\ voucher\ benefits\ for\ toddlers|kemari\ voucher\ benefit\ for\ infants|kemari\ voucher\ benefits\ for\ infants|kemari\ voucher\ benefit\ for\ babies|kemari\ voucher\ benefits\ for\ babies|kemari\ voucher\ benefit\ for\ teens|kemari\ voucher\ benefits\ for\ teens|kemari\ voucher\ benefit\ for\ teenagers|kemari\ voucher\ benefits\ for\ teenagers|kemari\ voucher\ benefit\ for\ adults|kemari\ voucher\ benefits\ for\ adults|kemari\ voucher\ benefit\ for\ women|kemari\ voucher\ benefits\ for\ women|kemari\ voucher\ benefit\ for\ men|kemari\ voucher\ benefits\ for\ men|kemari\ voucher\ benefit\ for\ girls|kemari\ voucher\ benefits\ for\ girls|kemari\ voucher\ benefit\ for\ boys|kemari\ voucher\ benefits\ for\ boys|kemari\ voucher\ benefit\ ticket|kemari\ voucher\ benefits\ ticket|kemari\ voucher\ benefits\ voucher|kemari\ voucher\ benefit\ membership|kemari\ voucher\ benefits\ membership|kemari\ voucher\ benefit\ subscription|kemari\ voucher\ benefits\ subscription|kemari\ voucher\ benefit\ \$1500|kemari\ voucher\ benefits\ \$1500|kemari\ voucher\ benefit\ worth\ \$1500|kemari\ voucher\ benefits\ worth\ \$1500|kemari\ voucher\ benefit\ up\ to\ \$1500|kemari\ voucher\ benefits\ up\ to\ \$1500|kemari\ voucher\ benefit\ \$225|kemari\ voucher\ benefits\ \$225|kemari\ voucher\ benefit\ \$275|kemari\ voucher\ benefits\ \$275|kemari\ voucher\ benefit\ is\ included|kemari\ voucher\ benefits\ are\ included|kemari\ voucher\ benefit\ is\ provided|kemari\ voucher\ benefits\ are\ provided|kemari\ voucher\ benefit\ \-\ included|kemari\ voucher\ benefits\ \-\ included|kemari\ voucher\ benefit\ \-\ provided|kemari\ voucher\ benefits\ \-\ provided|a\ monthly\ kemari\ voucher\ benefit|a\ monthly\ kemari\ voucher\ benefits|the\ monthly\ kemari\ voucher\ benefit|kemari\ voucher\ benefit\ per\ month|kemari\ voucher\ benefits\ per\ month|kemari\ voucher\ benefit\ per\ year|kemari\ voucher\ benefits\ per\ year|kemari\ voucher\ benefit\ \(worth\ \$100\)|kemari\ voucher\ benefits\ \(worth\ \$100\)|kemari\ voucher\ benefit\ \&\ more|kemari\ voucher\ benefits\ \&\ more|kemari\ voucher\ benefit\ from\ day\ one|kemari\ voucher\ benefits\ from\ day\ one|kemari\ voucher\ benefit\ for\ every\ employee|kemari\ voucher\ benefits\ for\ every\ employee|kemari\ voucher\ benefit\ for\ each\ employee|kemari\ voucher\ benefits\ for\ each\ employee|kemari\ voucher\ benefit\ for\ every\ worker|kemari\ voucher\ benefits\ for\ every\ worker|kemari\ voucher\ benefit\ for\ each\ worker|kemari\ voucher\ benefits\ for\ each\ worker|kemari\ voucher\ benefit\ for\ employee|kemari\ voucher\ benefits\ for\ employee|kemari\ voucher\ benefit\ for\ worker|kemari\ voucher\ benefits\ for\ worker|kemari\ voucher\ benefit\ for\ all\ the\ staff|kemari\ voucher\ benefits\ for\ all\ the\ staff|kemari\ voucher\ benefit\ for\ all\ the\ employees|kemari\ voucher\ benefits\ for\ all\ the\ employees|kemari\ voucher\ benefit\ perks|kemari\ voucher\ benefits\ perks|kemari\ voucher\ benefit\ weekly|kemari\ voucher\ benefits\ weekly|kemari\ voucher\ benefit\ \$700|kemari\ voucher\ benefits\ \$700|kemari\ voucher\ benefit\ \$500|kemari\ voucher\ benefits\ \$500|kemari\ voucher\ benefit\ worth\ \$950|kemari\ voucher\ benefits\ worth\ \$950|kemari\ voucher\ benefit\ worth\ \$700|kemari\ voucher\ benefits\ worth\ \$700|kemari\ voucher\ benefit\ up\ to\ \$700|kemari\ voucher\ benefits\ up\ to\ \$700|kemari\ voucher\ benefit\ for\ sons|kemari\ voucher\ benefits\ for\ sons|kemari\ voucher\ benefit\ for\ daughters|kemari\ voucher\ benefits\ for\ daughters|kemari\ voucher\ benefit\ for\ siblings|kemari\ voucher\ benefits\ for\ siblings|kemari\ voucher\ benefit\ for\ brothers|kemari\ voucher\ benefits\ for\ brothers|kemari\ voucher\ benefit\ for\ sisters|kemari\ voucher\ benefits\ for\ sisters|kemari\ voucher\ benefit\ for\ husbands|kemari\ voucher\ benefits\ for\ husbands|kemari\ voucher\ benefit\ for\ wives|kemari\ voucher\ benefits\ for\ wives|kemari\ voucher\ benefit\ for\ grandchildren|kemari\ voucher\ benefits\ for\ grandchildren|kemari\ voucher\ benefit\ for\ nieces|kemari\ voucher\ benefits\ for\ nieces|kemari\ voucher\ benefit\ for\ nephews|kemari\ voucher\ benefits\ for\ nephews|kemari\ voucher\ benefit\ for\ uncles|kemari\ voucher\ benefits\ for\ uncles|kemari\ voucher\ benefit\ for\ aunts|kemari\ voucher\ benefits\ for\ aunts|kemari\ voucher\ benefit\ for\ cousins|kemari\ voucher\ benefits\ for\ cousins|kemari\ voucher\ benefit\ wallet|kemari\ voucher\ benefits\ wallet|kemari\ voucher\ benefit\ gift|kemari\ voucher\ benefits\ gift|kemari\ voucher\ benefit\ coupon|kemari\ voucher\ benefits\ coupon|kemari\ voucher\ benefit\ deal|kemari\ voucher\ benefits\ deal|kemari\ voucher\ benefit\ credit\ card|kemari\ voucher\ benefits\ credit\ card|kemari\ voucher\ benefit\ gift\ card|kemari\ voucher\ benefits\ gift\ card|kemari\ voucher\ benefit\ \$2000|kemari\ voucher\ benefits\ \$2000|kemari\ voucher\ benefit\ worth\ \$2000|kemari\ voucher\ benefits\ worth\ \$2000|kemari\ voucher\ benefit\ up\ to\ \$2000|kemari\ voucher\ benefits\ up\ to\ \$2000|kemari\ voucher\ benefit\ \$325|kemari\ voucher\ benefits\ \$325|kemari\ voucher\ benefit\ \$375|kemari\ voucher\ benefits\ \$375|kemari\ voucher\ benefit…|kemari\ voucher\ benefits…|kemari\ voucher\ benefit\ …|kemari\ voucher\ benefits\ …|kemari\ voucher\ benefit\-|kemari\ voucher\ benefits\-|kemari\ voucher\ benefit\ \-|kemari\ voucher\ benefits\ \-|kemari\ voucher\ benefit–|kemari\ voucher\ benefits–|kemari\ voucher\ benefit—|kemari\ voucher\ benefits—|kemari\ voucher\ benefit\ wallet\ for\ employees|kemari\ voucher\ benefits\ wallet\ for\ employees|kemari\ voucher\ benefit\ wallet\ for\ staff|kemari\ voucher\ benefits\ wallet\ for\ staff|kemari\ voucher\ benefit\ for\ in\-laws|kemari\ voucher\ benefits\ for\ in\-laws|kemari\ voucher\ benefit\ for\ stepchildren|kemari\ voucher\ benefits\ for\ stepchildren|kemari\ voucher\ benefit\ for\ stepkids|kemari\ voucher\ benefits\ for\ stepkids|kemari\ voucher\ benefit\ for\ foster\ children|kemari\ voucher\ benefits\ for\ foster\ children|kemari\ voucher\ benefit\ for\ adopted\ children|kemari\ voucher\ benefits\ for\ adopted\ children|kemari\ voucher\ benefit\ for\ godchildren|kemari\ voucher\ benefits\ for\ godchildren|kemari\ voucher\ benefit\ for\ grandsons|kemari\ voucher\ benefits\ for\ grandsons|kemari\ voucher\ benefit\ for\ granddaughters|kemari\ voucher\ benefits\ for\ granddaughters|kemari\ voucher\ benefit\ for\ great\-grandchildren|kemari\ voucher\ benefits\ for\ great\-grandchildren|kemari\ voucher\ benefit\ for\ parents\-in\-law|kemari\ voucher\ benefits\ for\ parents\-in\-law|kemari\ voucher\ benefit\ for\ mothers\-in\-law|kemari\ voucher\ benefits\ for\ mothers\-in\-law|kemari\ voucher\ benefit\ for\ fathers\-in\-law|kemari\ voucher\ benefits\ for\ fathers\-in\-law|kemari\ voucher\ benefit\ for\ sisters\-in\-law|kemari\ voucher\ benefits\ for\ sisters\-in\-law|kemari\ voucher\ benefit\ for\ brothers\-in\-law|kemari\ voucher\ benefits\ for\ brothers\-in\-law|kemari\ voucher\ benefit\ check|kemari\ voucher\ benefits\ check|kemari\ voucher\ benefit\ payout|kemari\ voucher\ benefits\ payout|kemari\ voucher\ benefit\ app|kemari\ voucher\ benefits\ app|kemari\ voucher\ benefit\ portal|kemari\ voucher\ benefits\ portal|kemari\ voucher\ benefit\ account|kemari\ voucher\ benefits\ account|kemari\ voucher\ benefit\ balance|kemari\ voucher\ benefits\ balance|kemari\ voucher\ benefit\ \$2500|kemari\ voucher\ benefits\ \$2500|kemari\ voucher\ benefit\ worth\ \$2500|kemari\ voucher\ benefits\ worth\ \$2500|kemari\ voucher\ benefit\ up\ to\ \$2500|kemari\ voucher\ benefits\ up\ to\ \$2500|kemari\ voucher\ benefit\ \$100|kemari\ voucher\ benefits\ \$100|kemari\ voucher\ benefit\ \$425|kemari\ voucher\ benefits\ \$425|kemari\ voucher\ benefit\ \$475|kemari\ voucher\ benefits\ \$475|kemari\ voucher\ benefit\ each\ month|kemari\ voucher\ benefits\ each\ month|kemari\ voucher\ benefit\ every\ month|kemari\ voucher\ benefits\ every\ month|kemari\ voucher\ benefit\ each\ year|kemari\ voucher\ benefits\ each\ year|kemari\ voucher\ benefit\ every\ year|kemari\ voucher\ benefits\ every\ year|kemari\ voucher\ benefit\ each\ week|kemari\ voucher\ benefits\ each\ week|kemari\ voucher\ benefit\ every\ week|kemari\ voucher\ benefits\ every\ week|kemari\ voucher\ benefit\ each\ day|kemari\ voucher\ benefits\ each\ day|kemari\ voucher\ benefit\ every\ day|kemari\ voucher\ benefits\ every\ day|kemari\ voucher\ benefit\ per\ week|kemari\ voucher\ benefits\ per\ week|kemari\ voucher\ benefit\ per\ day|kemari\ voucher\ benefits\ per\ day|kemari\ voucher\ benefit;|kemari\ voucher\ benefits;|kemari\ voucher\ benefit,|kemari\ voucher\ benefits,|kemari\ voucher\ benefit\ check\ for\ employees|kemari\ voucher\ benefits\ check\ for\ employees|kemari\ voucher\ benefit\ account\ for\ staff|kemari\ voucher\ benefits\ account\ for\ staff|free\ kemari\ voucher\ benefits\ for\ all\ staff|free\ kemari\ voucher\ benefit\ for\ all\ employees|free\ kemari\ voucher\ benefits\ for\ all\ employees|free\ kemari\ voucher\ benefits\ for\ team|free\ kemari\ voucher\ benefit\ for\ volunteers|free\ kemari\ voucher\ benefits\ for\ volunteers|free\ kemari\ voucher\ benefit\ for\ workers|free\ kemari\ voucher\ benefits\ for\ workers|free\ kemari\ voucher\ benefit\ for\ everyone|free\ kemari\ voucher\ benefits\ for\ everyone|free\ kemari\ voucher\ benefit\ for\ team\ members|free\ kemari\ voucher\ benefits\ for\ team\ members|free\ kemari\ voucher\ benefit\ for\ colleagues|free\ kemari\ voucher\ benefits\ for\ colleagues|includes\ kemari\ voucher\ benefit\ for\ staff|includes\ kemari\ voucher\ benefits\ for\ staff|includes\ kemari\ voucher\ benefit\ for\ employees|includes\ kemari\ voucher\ benefits\ for\ employees|includes\ kemari\ voucher\ benefit\ for\ all\ staff|includes\ kemari\ voucher\ benefits\ for\ all\ staff|includes\ kemari\ voucher\ benefit\ for\ all\ employees|includes\ kemari\ voucher\ benefits\ for\ all\ employees|includes\ kemari\ voucher\ benefit\ for\ team|includes\ kemari\ voucher\ benefits\ for\ team|includes\ kemari\ voucher\ benefit\ for\ volunteers|includes\ kemari\ voucher\ benefits\ for\ volunteers|includes\ kemari\ voucher\ benefit\ for\ workers|includes\ kemari\ voucher\ benefits\ for\ workers|includes\ kemari\ voucher\ benefit\ for\ everyone|includes\ kemari\ voucher\ benefits\ for\ everyone|includes\ kemari\ voucher\ benefit\ for\ team\ members|includes\ kemari\ voucher\ benefits\ for\ team\ members|includes\ kemari\ voucher\ benefit\ for\ colleagues|includes\ kemari\ voucher\ benefits\ for\ colleagues|with\ kemari\ voucher\ benefit\ for\ staff|with\ kemari\ voucher\ benefits\ for\ staff|with\ kemari\ voucher\ benefit\ for\ employees|with\ kemari\ voucher\ benefits\ for\ employees|with\ kemari\ voucher\ benefit\ for\ all\ staff|with\ kemari\ voucher\ benefits\ for\ all\ staff|with\ kemari\ voucher\ benefit\ for\ all\ employees|with\ kemari\ voucher\ benefits\ for\ all\ employees|with\ kemari\ voucher\ benefit\ for\ team|with\ kemari\ voucher\ benefits\ for\ team|with\ kemari\ voucher\ benefit\ for\ volunteers|with\ kemari\ voucher\ benefits\ for\ volunteers|with\ kemari\ voucher\ benefit\ for\ workers|with\ kemari\ voucher\ benefits\ for\ workers|with\ kemari\ voucher\ benefit\ for\ everyone|with\ kemari\ voucher\ benefits\ for\ everyone|with\ kemari\ voucher\ benefit\ for\ team\ members|with\ kemari\ voucher\ benefits\ for\ team\ members|with\ kemari\ voucher\ benefit\ for\ colleagues|with\ kemari\ voucher\ benefits\ for\ colleagues|our\ kemari\ voucher\ benefits\ for\ employees|our\ kemari\ voucher\ benefit\ for\ all\ staff|our\ kemari\ voucher\ benefits\ for\ all\ staff|our\ kemari\ voucher\ benefit\ for\ all\ employees|our\ kemari\ voucher\ benefits\ for\ all\ employees|our\ kemari\ voucher\ benefits\ for\ team|our\ kemari\ voucher\ benefit\ for\ volunteers|our\ kemari\ voucher\ benefits\ for\ volunteers|our\ kemari\ voucher\ benefit\ for\ workers|our\ kemari\ voucher\ benefits\ for\ workers|our\ kemari\ voucher\ benefit\ for\ everyone|our\ kemari\ voucher\ benefits\ for\ everyone|our\ kemari\ voucher\ benefit\ for\ team\ members|our\ kemari\ voucher\ benefits\ for\ team\ members|our\ kemari\ voucher\ benefit\ for\ colleagues|our\ kemari\ voucher\ benefits\ for\ colleagues|your\ kemari\ voucher\ benefits\ for\ staff|your\ kemari\ voucher\ benefit\ for\ employees|your\ kemari\ voucher\ benefits\ for\ employees|your\ kemari\ voucher\ benefit\ for\ all\ staff|your\ kemari\ voucher\ benefits\ for\ all\ staff|your\ kemari\ voucher\ benefit\ for\ all\ employees|your\ kemari\ voucher\ benefits\ for\ all\ employees|your\ kemari\ voucher\ benefit\ for\ team|your\ kemari\ voucher\ benefits\ for\ team|your\ kemari\ voucher\ benefit\ for\ volunteers|your\ kemari\ voucher\ benefits\ for\ volunteers|your\ kemari\ voucher\ benefit\ for\ workers|your\ kemari\ voucher\ benefits\ for\ workers|your\ kemari\ voucher\ benefit\ for\ everyone|your\ kemari\ voucher\ benefits\ for\ everyone|your\ kemari\ voucher\ benefit\ for\ team\ members|your\ kemari\ voucher\ benefits\ for\ team\ members|your\ kemari\ voucher\ benefit\ for\ colleagues|your\ kemari\ voucher\ benefits\ for\ colleagues|kemari\ voucher\ benefit\ for\ widows|kemari\ voucher\ benefits\ for\ widows|kemari\ voucher\ benefit\ for\ widowers|kemari\ voucher\ benefits\ for\ widowers|kemari\ voucher\ benefit\ for\ orphans|kemari\ voucher\ benefits\ for\ orphans|kemari\ voucher\ benefit\ for\ foster\ parents|kemari\ voucher\ benefits\ for\ foster\ parents|kemari\ voucher\ benefit\ for\ single\ parents|kemari\ voucher\ benefits\ for\ single\ parents|kemari\ voucher\ benefit\ for\ new\ parents|kemari\ voucher\ benefits\ for\ new\ parents|kemari\ voucher\ benefit\ for\ expecting\ mothers|kemari\ voucher\ benefits\ for\ expecting\ mothers|kemari\ voucher\ benefit\ for\ pregnant\ women|kemari\ voucher\ benefits\ for\ pregnant\ women|kemari\ voucher\ benefit\ helpline|kemari\ voucher\ benefits\ helpline|kemari\ voucher\ benefit\ hotline|kemari\ voucher\ benefits\ hotline|kemari\ voucher\ benefit\ center|kemari\ voucher\ benefits\ center|kemari\ voucher\ benefit\ centre|kemari\ voucher\ benefits\ centre|kemari\ voucher\ benefit\ office|kemari\ voucher\ benefits\ office|kemari\ voucher\ benefit\ desk|kemari\ voucher\ benefits\ desk|kemari\ voucher\ benefit\ line|kemari\ voucher\ benefits\ line|kemari\ voucher\ benefit\ \$3000|kemari\ voucher\ benefits\ \$3000|kemari\ voucher\ benefit\ worth\ \$3000|kemari\ voucher\ benefits\ worth\ \$3000|kemari\ voucher\ benefit\ up\ to\ \$3000|kemari\ voucher\ benefits\ up\ to\ \$3000|kemari\ voucher\ benefit\ \$525|kemari\ voucher\ benefits\ \$525|kemari\ voucher\ benefit\ \$575|kemari\ voucher\ benefits\ \$575|kemari\ voucher\ benefit\ twice\ a\ month|kemari\ voucher\ benefits\ twice\ a\ month|kemari\ voucher\ benefit\ twice\ a\ year|kemari\ voucher\ benefits\ twice\ a\ year|kemari\ voucher\ benefit\ once\ a\ month|kemari\ voucher\ benefits\ once\ a\ month|kemari\ voucher\ benefit\ once\ a\ year|kemari\ voucher\ benefits\ once\ a\ year|kemari\ voucher\ benefit\.\.|kemari\ voucher\ benefits\.\.|free\ kemari\-voucher\ benefit|free\ kemari\-voucher\ benefits|includes\ kemari\-voucher\ benefit|includes\ kemari\-voucher\ benefits|with\ kemari\-voucher\ benefit|with\ kemari\-voucher\ benefits|our\ kemari\-voucher\ benefit|our\ kemari\-voucher\ benefits|your\ kemari\-voucher\ benefit|your\ kemari\-voucher\ benefits|a\ kemari\-voucher\ benefits|the\ kemari\-voucher\ benefit|monthly\ kemari\-voucher\ benefit|monthly\ kemari\-voucher\ benefits|annual\ kemari\-voucher\ benefit|annual\ kemari\-voucher\ benefits|generous\ kemari\-voucher\ benefit|generous\ kemari\-voucher\ benefits|paid\ kemari\-voucher\ benefit|paid\ kemari\-voucher\ benefits|kemari\-voucher\ benefits\ for\ employees|kemari\-voucher\ benefits\ for\ all\ staff|kemari\-voucher\ benefits\ for\ all\ employees|kemari\-voucher\ benefits\ for\ team|kemari\-voucher\ benefit\ for\ volunteers|kemari\-voucher\ benefits\ for\ volunteers|kemari\-voucher\ benefit\ for\ workers|kemari\-voucher\ benefits\ for\ workers|kemari\-voucher\ benefit\ for\ everyone|kemari\-voucher\ benefits\ for\ everyone|kemari\-voucher\ benefit\ for\ team\ members|kemari\-voucher\ benefits\ for\ team\ members|kemari\-voucher\ benefit\ for\ colleagues|kemari\-voucher\ benefits\ for\ colleagues|kemari\-voucher\ benefit\ for\ contractors|kemari\-voucher\ benefits\ for\ contractors|kemari\-voucher\ benefit\ for\ interns|kemari\-voucher\ benefits\ for\ interns|kemari\-voucher\ benefit\ package|kemari\-voucher\ benefits\ package|kemari\-voucher\ benefit\ scheme|kemari\-voucher\ benefits\ scheme|kemari\-voucher\ benefit\ policy|kemari\-voucher\ benefits\ policy|kemari\-voucher\ benefit\ perk|kemari\-voucher\ benefits\ perk|kemari\-voucher\ benefit\ options|kemari\-voucher\ benefits\ options|kemari\ voucher\ benefit\ \$3500|kemari\ voucher\ benefits\ \$3500|kemari\ voucher\ benefit\ worth\ \$3500|kemari\ voucher\ benefits\ worth\ \$3500|kemari\ voucher\ benefit\ up\ to\ \$3500|kemari\ voucher\ benefits\ up\ to\ \$3500|kemari\ voucher\ benefit\ \$625|kemari\ voucher\ benefits\ \$625|kemari\ voucher\ benefit\ \$675|kemari\ voucher\ benefits\ \$675|kemari\ voucher\ benefit\ for\ stepparents|kemari\ voucher\ benefits\ for\ stepparents|kemari\ voucher\ benefit\ for\ stepmothers|kemari\ voucher\ benefits\ for\ stepmothers|kemari\ voucher\ benefit\ for\ stepfathers|kemari\ voucher\ benefits\ for\ stepfathers|kemari\ voucher\ benefit\ for\ godparents|kemari\ voucher\ benefits\ for\ godparents|kemari\ voucher\ benefit\ for\ godmothers|kemari\ voucher\ benefits\ for\ godmothers|kemari\ voucher\ benefit\ for\ godfathers|kemari\ voucher\ benefits\ for\ godfathers|kemari\ voucher\ benefit\ for\ boyfriends|kemari\ voucher\ benefits\ for\ boyfriends|kemari\ voucher\ benefit\ for\ girlfriends|kemari\ voucher\ benefits\ for\ girlfriends|kemari\ voucher\ benefit\ marketplace|kemari\ voucher\ benefits\ marketplace|kemari\ voucher\ benefit\ store|kemari\ voucher\ benefits\ store|kemari\ voucher\ benefit\ shop|kemari\ voucher\ benefits\ shop|kemari\ voucher\ benefit\ catalog|kemari\ voucher\ benefits\ catalog|kemari\ voucher\ benefit\ catalogue|kemari\ voucher\ benefits\ catalogue|kemari\ voucher\ benefit\ directory|kemari\ voucher\ benefits\ directory|kemari\ voucher\ benefit\ guide|kemari\ voucher\ benefits\ guide|kemari\ voucher\ benefit\ handbook|kemari\ voucher\ benefits\ handbook|kemari\ voucher\ benefit\ every\ other\ month|kemari\ voucher\ benefits\ every\ other\ month|kemari\ voucher\ benefit\ every\ other\ year|kemari\ voucher\ benefits\ every\ other\ year|kemari\ voucher\ benefit\ every\ other\ week|kemari\ voucher\ benefits\ every\ other\ week|kemari\ voucher\ benefit\ twice\ weekly|kemari\ voucher\ benefits\ twice\ weekly|kemari\ voucher\ benefit\ twice\ monthly|kemari\ voucher\ benefits\ twice\ monthly|kemari\ voucher\ benefit\ twice\ yearly|kemari\ voucher\ benefits\ twice\ yearly|kemari\ voucher\ benefit\ once\ weekly|kemari\ voucher\ benefits\ once\ weekly|kemari\ voucher\ benefits\.\.\.|"kemari\ voucher\ benefit"|"kemari\ voucher\ benefits"|'kemari\ voucher\ benefit'|'kemari\ voucher\ benefits'|“kemari\ voucher\ benefit”|“kemari\ voucher\ benefits”|‘kemari\ voucher\ benefit’|‘kemari\ voucher\ benefits’|\[kemari\ voucher\ benefit\]|\[kemari\ voucher\ benefits\]|\{kemari\ voucher\ benefit\}|\{kemari\ voucher\ benefits\}|«kemari\ voucher\ benefit»|«kemari\ voucher\ benefits»|\(kemari\ voucher\ benefit|\(kemari\ voucher\ benefits|\[kemari\ voucher\ benefit|\[kemari\ voucher\ benefits|kemari​\ voucher\ benefit|kemari​\ voucher\ benefits|kemari\ voucher\ bene​fit|kemari\ voucher\ bene​fits|kemari‌\ voucher\ benefit|kemari‌\ voucher\ benefits|kemari\ voucher\ bene‌fit|kemari\ voucher\ bene‌fits|kemari‍\ voucher\ benefit|kemari‍\ voucher\ benefits|kemari\ voucher\ bene‍fit|kemari\ voucher\ bene‍fits|kemari­\ voucher\ benefit|kemari­\ voucher\ benefits|kemari\ voucher\ bene­fit|kemari\ voucher\ bene­fits|kemari⁠\ voucher\ benefit|kemari⁠\ voucher\ benefits|kemari\ voucher\ bene⁠fit|kemari\ voucher\ bene⁠fits|kemari﻿\ voucher\ benefit|kemari﻿\ voucher\ benefits|kemari\ voucher\ bene﻿fit|kemari\ voucher\ bene﻿fits|kemari\ voucher\ benefit\ \&\ perks|kemari\ voucher\ benefits\ \&\ perks|kemari\ voucher\ benefit\ \+\ perks|kemari\ voucher\ benefits\ \+\ perks|kemari\ voucher\ benefit\ \&\ benefits|kemari\ voucher\ benefits\ \&\ benefits|kemari\ voucher\ benefit\ \+\ benefits|kemari\ voucher\ benefits\ \+\ benefits|kemari\ voucher\ benefit\ \&\ extras|kemari\ voucher\ benefits\ \&\ extras|kemari\ voucher\ benefit\ \+\ extras|kemari\ voucher\ benefits\ \+\ extras|plus\ kemari\ voucher\ benefit|plus\ kemari\ voucher\ benefits|plus\ kemari\ voucher\ benefit\ program|plus\ kemari\ voucher\ benefits\ program|also\ kemari\ voucher\ benefit|also\ kemari\ voucher\ benefits|also\ kemari\ voucher\ benefit\ program|also\ kemari\ voucher\ benefits\ program|our\ kemari\ voucher\ benefit\ scheme|our\ kemari\ voucher\ benefits\ scheme|our\ kemari\ voucher\ benefit\ perk|our\ kemari\ voucher\ benefits\ perk|your\ kemari\ voucher\ benefits\ program|your\ kemari\ voucher\ benefits\ plan|your\ kemari\ voucher\ benefit\ package|your\ kemari\ voucher\ benefits\ package|your\ kemari\ voucher\ benefit\ scheme|your\ kemari\ voucher\ benefits\ scheme|your\ kemari\ voucher\ benefit\ perk|your\ kemari\ voucher\ benefits\ perk|the\ kemari\ voucher\ benefits\ program|the\ kemari\ voucher\ benefits\ scheme|the\ kemari\ voucher\ benefits\ perk|a\ kemari\ voucher\ benefits\ scheme|a\ kemari\ voucher\ benefits\ perk|free\ kemari\ voucher\ benefit\ package|free\ kemari\ voucher\ benefits\ package|free\ kemari\ voucher\ benefit\ scheme|free\ kemari\ voucher\ benefits\ scheme|free\ kemari\ voucher\ benefit\ perk|free\ kemari\ voucher\ benefits\ perk|staff\ kemari\ voucher\ benefits\ program|staff\ kemari\ voucher\ benefit\ plan|staff\ kemari\ voucher\ benefits\ plan|staff\ kemari\ voucher\ benefit\ package|staff\ kemari\ voucher\ benefits\ package|staff\ kemari\ voucher\ benefit\ scheme|staff\ kemari\ voucher\ benefits\ scheme|staff\ kemari\ voucher\ benefit\ perk|staff\ kemari\ voucher\ benefits\ perk|employee\ kemari\ voucher\ benefits\ plan|employee\ kemari\ voucher\ benefit\ package|employee\ kemari\ voucher\ benefits\ package|employee\ kemari\ voucher\ benefit\ scheme|employee\ kemari\ voucher\ benefits\ scheme|employee\ kemari\ voucher\ benefit\ perk|employee\ kemari\ voucher\ benefits\ perk|monthly\ kemari\ voucher\ benefit\ scheme|monthly\ kemari\ voucher\ benefits\ scheme|monthly\ kemari\ voucher\ benefit\ perk|monthly\ kemari\ voucher\ benefits\ perk|annual\ kemari\ voucher\ benefits\ program|annual\ kemari\ voucher\ benefits\ plan|annual\ kemari\ voucher\ benefits\ package|annual\ kemari\ voucher\ benefit\ scheme|annual\ kemari\ voucher\ benefits\ scheme|annual\ kemari\ voucher\ benefit\ perk|annual\ kemari\ voucher\ benefits\ perk|generous\ kemari\ voucher\ benefits\ plan|generous\ kemari\ voucher\ benefits\ package|generous\ kemari\ voucher\ benefit\ scheme|generous\ kemari\ voucher\ benefits\ scheme|generous\ kemari\ voucher\ benefit\ perk|generous\ kemari\ voucher\ benefits\ perk|paid\ kemari\ voucher\ benefit\ program|paid\ kemari\ voucher\ benefits\ program|paid\ kemari\ voucher\ benefit\ plan|paid\ kemari\ voucher\ benefits\ plan|paid\ kemari\ voucher\ benefit\ package|paid\ kemari\ voucher\ benefits\ package|paid\ kemari\ voucher\ benefit\ scheme|paid\ kemari\ voucher\ benefits\ scheme|paid\ kemari\ voucher\ benefit\ perk|paid\ kemari\ voucher\ benefits\ perk|includes\ kemari\ voucher\ benefits\ program|includes\ kemari\ voucher\ benefit\ plan|includes\ kemari\ voucher\ benefits\ plan|includes\ kemari\ voucher\ benefit\ package|includes\ kemari\ voucher\ benefits\ package|includes\ kemari\ voucher\ benefit\ scheme|includes\ kemari\ voucher\ benefits\ scheme|includes\ kemari\ voucher\ benefit\ perk|includes\ kemari\ voucher\ benefits\ perk|with\ kemari\ voucher\ benefit\ program|with\ kemari\ voucher\ benefits\ program|with\ kemari\ voucher\ benefit\ plan|with\ kemari\ voucher\ benefits\ plan|with\ kemari\ voucher\ benefit\ package|with\ kemari\ voucher\ benefits\ package|with\ kemari\ voucher\ benefit\ scheme|with\ kemari\ voucher\ benefits\ scheme|with\ kemari\ voucher\ benefit\ perk|with\ kemari\ voucher\ benefits\ perk|kemari\ voucher\ benefit\ for\ fiances|kemari\ voucher\ benefits\ for\ fiances|kemari\ voucher\ benefit\ for\ fiancees|kemari\ voucher\ benefits\ for\ fiancees|kemari\ voucher\ benefit\ for\ roommates|kemari\ voucher\ benefits\ for\ roommates|kemari\ voucher\ benefit\ for\ housemates|kemari\ voucher\ benefits\ for\ housemates|kemari\ voucher\ benefit\ for\ neighbors|kemari\ voucher\ benefits\ for\ neighbors|kemari\ voucher\ benefit\ for\ neighbours|kemari\ voucher\ benefits\ for\ neighbours|kemari\ voucher\ benefit\ for\ guests|kemari\ voucher\ benefits\ for\ guests|kemari\ voucher\ benefit\ for\ visitors|kemari\ voucher\ benefits\ for\ visitors|kemari\ voucher\ benefit\ lounge|kemari\ voucher\ benefits\ lounge|kemari\ voucher\ benefit\ room|kemari\ voucher\ benefits\ room|kemari\ voucher\ benefit\ space|kemari\ voucher\ benefits\ space|kemari\ voucher\ benefit\ area|kemari\ voucher\ benefits\ area|kemari\ voucher\ benefit\ zone|kemari\ voucher\ benefits\ zone|kemari\ voucher\ benefit\ corner|kemari\ voucher\ benefits\ corner|kemari\ voucher\ benefit\ hub|kemari\ voucher\ benefits\ hub|kemari\ voucher\ benefit\ club|kemari\ voucher\ benefits\ club|kemari\ voucher\ benefit\ \$4000|kemari\ voucher\ benefits\ \$4000|kemari\ voucher\ benefit\ worth\ \$4000|kemari\ voucher\ benefits\ worth\ \$4000|kemari\ voucher\ benefit\ up\ to\ \$4000|kemari\ voucher\ benefits\ up\ to\ \$4000|kemari\ voucher\ benefit\ \$725|kemari\ voucher\ benefits\ \$725|kemari\ voucher\ benefit\ \$775|kemari\ voucher\ benefits\ \$775|kemari\ voucher\ benefit\ every\ fortnight|kemari\ voucher\ benefits\ every\ fortnight|kemari\ voucher\ benefit\ fortnightly|kemari\ voucher\ benefits\ fortnightly|kemari\ voucher\ benefit\ biweekly|kemari\ voucher\ benefits\ biweekly|kemari\ voucher\ benefit\ every\ two\ weeks|kemari\ voucher\ benefits\ every\ two\ weeks|kemari\ voucher\ benefit\ every\ two\ months|kemari\ voucher\ benefits\ every\ two\ months|kemari\ voucher\ benefit\~|kemari\ voucher\ benefits\~|kemari\ voucher\ benefit\*|kemari\ voucher\ benefits\*|kemari\ voucher\ benefit\ for\ landlords|kemari\ voucher\ benefits\ for\ landlords|kemari\ voucher\ benefit\ for\ landladies|kemari\ voucher\ benefits\ for\ landladies|kemari\ voucher\ benefit\ for\ tenants|kemari\ voucher\ benefits\ for\ tenants|kemari\ voucher\ benefit\ for\ renters|kemari\ voucher\ benefits\ for\ renters|kemari\ voucher\ benefit\ for\ homeowners|kemari\ voucher\ benefits\ for\ homeowners|kemari\ voucher\ benefit\ for\ residents|kemari\ voucher\ benefits\ for\ residents|kemari\ voucher\ benefit\ for\ occupants|kemari\ voucher\ benefits\ for\ occupants|kemari\ voucher\ benefit\ for\ dwellers|kemari\ voucher\ benefits\ for\ dwellers|kemari\ voucher\ benefit\ for\ lodgers|kemari\ voucher\ benefits\ for\ lodgers|kemari\ voucher\ benefit\ for\ boarders|kemari\ voucher\ benefits\ for\ boarders|kemari\ voucher\ benefit\ arena|kemari\ voucher\ benefits\ arena|kemari\ voucher\ benefit\ stadium|kemari\ voucher\ benefits\ stadium|kemari\ voucher\ benefit\ venue|kemari\ voucher\ benefits\ venue|kemari\ voucher\ benefit\ campus|kemari\ voucher\ benefits\ campus|kemari\ voucher\ benefit\ facility|kemari\ voucher\ benefits\ facility|kemari\ voucher\ benefit\ complex|kemari\ voucher\ benefits\ complex|kemari\ voucher\ benefit\ pavilion|kemari\ voucher\ benefits\ pavilion|kemari\ voucher\ benefit\ terrace|kemari\ voucher\ benefits\ terrace|kemari\ voucher\ benefit\ balcony|kemari\ voucher\ benefits\ balcony|kemari\ voucher\ benefit\ deck|kemari\ voucher\ benefits\ deck|kemari\ voucher\ benefit\ patio|kemari\ voucher\ benefits\ patio|kemari\ voucher\ benefit\ \$4500|kemari\ voucher\ benefits\ \$4500|kemari\ voucher\ benefit\ worth\ \$4500|kemari\ voucher\ benefits\ worth\ \$4500|kemari\ voucher\ benefit\ up\ to\ \$4500|kemari\ voucher\ benefits\ up\ to\ \$4500|kemari\ voucher\ benefit\ \$825|kemari\ voucher\ benefits\ \$825|kemari\ voucher\ benefit\ \$875|kemari\ voucher\ benefits\ \$875|kemari\ voucher\ benefit\ each\ quarter|kemari\ voucher\ benefits\ each\ quarter|kemari\ voucher\ benefit\ per\ quarter|kemari\ voucher\ benefits\ per\ quarter|kemari\ voucher\ benefit\ every\ semester|kemari\ voucher\ benefits\ every\ semester|kemari\ voucher\ benefit\ each\ semester|kemari\ voucher\ benefits\ each\ semester|kemari\ voucher\ benefit\ per\ semester|kemari\ voucher\ benefits\ per\ semester|kemari\ voucher\ benefit\ every\ trimester|kemari\ voucher\ benefits\ every\ trimester|kemari\ voucher\ benefit\^|kemari\ voucher\ benefits\^|kemari\ voucher\ benefit\#|kemari\ voucher\ benefits\#|kemari\ voucher\ benefit@|kemari\ voucher\ benefits@|•kemari\ voucher\ benefit|•kemari\ voucher\ benefits|\*\ kemari\ voucher\ benefit|\*\ kemari\ voucher\ benefits|>\ kemari\ voucher\ benefit|>\ kemari\ voucher\ benefits|—\ kemari\ voucher\ benefit|—\ kemari\ voucher\ benefits|–\ kemari\ voucher\ benefit|–\ kemari\ voucher\ benefits|enjoy\ kemari\ voucher\ benefit|enjoy\ kemari\ voucher\ benefits|enjoy\ kemari\ voucher\ benefit\ program|enjoy\ kemari\ voucher\ benefits\ program|get\ kemari\ voucher\ benefit|get\ kemari\ voucher\ benefits|get\ kemari\ voucher\ benefit\ program|get\ kemari\ voucher\ benefits\ program|receive\ kemari\ voucher\ benefit|receive\ kemari\ voucher\ benefits|receive\ kemari\ voucher\ benefit\ program|receive\ kemari\ voucher\ benefits\ program|offering\ kemari\ voucher\ benefit|offering\ kemari\ voucher\ benefits|offering\ kemari\ voucher\ benefit\ program|offering\ kemari\ voucher\ benefits\ program|providing\ kemari\ voucher\ benefit|providing\ kemari\ voucher\ benefits|providing\ kemari\ voucher\ benefit\ program|providing\ kemari\ voucher\ benefits\ program|featuring\ kemari\ voucher\ benefit|featuring\ kemari\ voucher\ benefits|featuring\ kemari\ voucher\ benefit\ program|featuring\ kemari\ voucher\ benefits\ program|kemari\ voucher\ benefit\ \&\ rewards|kemari\ voucher\ benefits\ \&\ rewards|kemari\ voucher\ benefit\ \+\ rewards|kemari\ voucher\ benefits\ \+\ rewards|kemari\ voucher\ benefit\ \&\ savings|kemari\ voucher\ benefits\ \&\ savings|kemari\ voucher\ benefit\ \+\ savings|kemari\ voucher\ benefits\ \+\ savings|kemari\ voucher\ benefit\ \&\ discounts|kemari\ voucher\ benefits\ \&\ discounts|kemari\ voucher\ benefit\ \+\ discounts|kemari\ voucher\ benefits\ \+\ discounts|‹kemari\ voucher\ benefit›|‹kemari\ voucher\ benefits›|„kemari\ voucher\ benefit“|„kemari\ voucher\ benefits“|〈kemari\ voucher\ benefit〉|〈kemari\ voucher\ benefits〉|​kemari\ voucher\ benefit|​kemari\ voucher\ benefits|kemari\ voucher\ benefit​|kemari\ voucher\ benefits​|⁠kemari\ voucher\ benefit|⁠kemari\ voucher\ benefits|kemari\ voucher\ benefit⁠|kemari\ voucher\ benefits⁠|﻿kemari\ voucher\ benefit|﻿kemari\ voucher\ benefits|kemari\ voucher\ benefit﻿|kemari\ voucher\ benefits﻿|great\ kemari\ voucher\ benefit|great\ kemari\ voucher\ benefits|great\ kemari\ voucher\ benefit\ program|discounted\ kemari\ voucher\ benefit|discounted\ kemari\ voucher\ benefits|discounted\ kemari\ voucher\ benefit\ program|employer\-paid\ kemari\ voucher\ benefit|employer\-paid\ kemari\ voucher\ benefits|employer\-paid\ kemari\ voucher\ benefit\ program|company\-paid\ kemari\ voucher\ benefit|company\-paid\ kemari\ voucher\ benefits|company\-paid\ kemari\ voucher\ benefit\ program|exclusive\ kemari\ voucher\ benefit|exclusive\ kemari\ voucher\ benefits|exclusive\ kemari\ voucher\ benefit\ program|premium\ kemari\ voucher\ benefit|premium\ kemari\ voucher\ benefits|premium\ kemari\ voucher\ benefit\ program|kemari\ voucher\ benefit\ after\ probation|kemari\ voucher\ benefits\ after\ probation|kemari\ voucher\ benefit\ for\ part\-time\ employees|kemari\ voucher\ benefits\ for\ part\-time\ employees|kemari\ voucher\ benefit\ for\ full\-time\ employees|kemari\ voucher\ benefits\ for\ full\-time\ employees|kemari\ voucher\ benefit\?\?|kemari\ voucher\ benefits\?\?|kemari\ voucher\ benefits!\?|kemari\ voucher\ benefit\ for\ customers|kemari\ voucher\ benefits\ for\ customers|kemari\ voucher\ benefit\ for\ clients|kemari\ voucher\ benefits\ for\ clients|kemari\ voucher\ benefits\ for\ members|kemari\ voucher\ benefit\ for\ subscribers|kemari\ voucher\ benefits\ for\ subscribers|kemari\ voucher\ benefit\ for\ patrons|kemari\ voucher\ benefits\ for\ patrons|kemari\ voucher\ benefit\ for\ shoppers|kemari\ voucher\ benefits\ for\ shoppers|kemari\ voucher\ benefit\ for\ buyers|kemari\ voucher\ benefits\ for\ buyers|kemari\ voucher\ benefit\ for\ users|kemari\ voucher\ benefits\ for\ users|kemari\ voucher\ benefit\ studio|kemari\ voucher\ benefits\ studio|kemari\ voucher\ benefit\ gymnasium|kemari\ voucher\ benefits\ gymnasium|kemari\ voucher\ benefit\ courtyard|kemari\ voucher\ benefits\ courtyard|kemari\ voucher\ benefit\ garden|kemari\ voucher\ benefits\ garden|kemari\ voucher\ benefit\ rooftop|kemari\ voucher\ benefits\ rooftop|kemari\ voucher\ benefit\ clubhouse|kemari\ voucher\ benefits\ clubhouse|kemari\ voucher\ benefit\ lodge|kemari\ voucher\ benefits\ lodge|kemari\ voucher\ benefit\ resort|kemari\ voucher\ benefits\ resort|kemari\ voucher\ benefit\ \$5000|kemari\ voucher\ benefits\ \$5000|kemari\ voucher\ benefit\ worth\ \$5000|kemari\ voucher\ benefits\ worth\ \$5000|kemari\ voucher\ benefit\ up\ to\ \$5000|kemari\ voucher\ benefits\ up\ to\ \$5000|kemari\ voucher\ benefit\ \$925|kemari\ voucher\ benefits\ \$925|kemari\ voucher\ benefit\ \$975|kemari\ voucher\ benefits\ \$975|kemari\ voucher\ benefit\ per\ annum|kemari\ voucher\ benefits\ per\ annum|kemari\ voucher\ benefit\ each\ trimester|kemari\ voucher\ benefits\ each\ trimester|kemari\ voucher\ benefit\ per\ trimester|kemari\ voucher\ benefits\ per\ trimester|kemari\ voucher\ benefit\ every\ academic\ year|kemari\ voucher\ benefits\ every\ academic\ year|kemari\ voucher\ benefit\ each\ academic\ year|kemari\ voucher\ benefits\ each\ academic\ year|claim\ kemari\ voucher\ benefit|claim\ kemari\ voucher\ benefits|redeem\ kemari\ voucher\ benefit|redeem\ kemari\ voucher\ benefits|unlock\ kemari\ voucher\ benefit|unlock\ kemari\ voucher\ benefits|access\ kemari\ voucher\ benefit|access\ kemari\ voucher\ benefits|explore\ kemari\ voucher\ benefit|explore\ kemari\ voucher\ benefits|discover\ kemari\ voucher\ benefit|discover\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ \&\ bonuses|kemari\ voucher\ benefits\ \&\ bonuses|kemari\ voucher\ benefit\ \+\ bonuses|kemari\ voucher\ benefits\ \+\ bonuses|kemari\ voucher\ benefit\ \&\ offers|kemari\ voucher\ benefits\ \&\ offers|kemari\ voucher\ benefit\ \+\ offers|kemari\ voucher\ benefits\ \+\ offers|kemari\ voucher\ benefit\ \&\ deals|kemari\ voucher\ benefits\ \&\ deals|kemari\ voucher\ benefit\ \+\ deals|kemari\ voucher\ benefits\ \+\ deals|《kemari\ voucher\ benefit》|《kemari\ voucher\ benefits》|「kemari\ voucher\ benefit」|「kemari\ voucher\ benefits」|【kemari\ voucher\ benefit】|【kemari\ voucher\ benefits】|kemari\ voucher\ benefit%|kemari\ voucher\ benefits%|amazing\ kemari\ voucher\ benefit|amazing\ kemari\ voucher\ benefits|amazing\ kemari\ voucher\ benefit\ program|wonderful\ kemari\ voucher\ benefit|wonderful\ kemari\ voucher\ benefits|wonderful\ kemari\ voucher\ benefit\ program|outstanding\ kemari\ voucher\ benefit|outstanding\ kemari\ voucher\ benefits|outstanding\ kemari\ voucher\ benefit\ program|exceptional\ kemari\ voucher\ benefit|exceptional\ kemari\ voucher\ benefits|exceptional\ kemari\ voucher\ benefit\ program|special\ kemari\ voucher\ benefit|special\ kemari\ voucher\ benefits|special\ kemari\ voucher\ benefit\ program|unique\ kemari\ voucher\ benefit|unique\ kemari\ voucher\ benefits|unique\ kemari\ voucher\ benefit\ program|\$200\ kemari\ voucher\ benefit|\$200\ kemari\ voucher\ benefits|\$500\ kemari\ voucher\ benefit|\$500\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ up\ to\ \$500|kemari\ voucher\ benefits\ up\ to\ \$500|kemari\ voucher\ benefit\ on\ fridays|kemari\ voucher\ benefits\ on\ fridays|kemari\ voucher\ benefit\ on\ weekends|kemari\ voucher\ benefits\ on\ weekends|kemari\ voucher\ benefit\ every\ friday|kemari\ voucher\ benefit\ each\ friday|kemari\ voucher\ benefit\ for\ athletes|kemari\ voucher\ benefits\ for\ athletes|kemari\ voucher\ benefit\ for\ players|kemari\ voucher\ benefits\ for\ players|kemari\ voucher\ benefit\ for\ coaches|kemari\ voucher\ benefits\ for\ coaches|kemari\ voucher\ benefit\ for\ referees|kemari\ voucher\ benefits\ for\ referees|kemari\ voucher\ benefit\ for\ spectators|kemari\ voucher\ benefits\ for\ spectators|kemari\ voucher\ benefit\ for\ fans|kemari\ voucher\ benefits\ for\ fans|kemari\ voucher\ benefit\ for\ supporters|kemari\ voucher\ benefits\ for\ supporters|kemari\ voucher\ benefit\ field|kemari\ voucher\ benefits\ field|kemari\ voucher\ benefit\ court|kemari\ voucher\ benefits\ court|kemari\ voucher\ benefit\ pitch|kemari\ voucher\ benefits\ pitch|kemari\ voucher\ benefit\ rink|kemari\ voucher\ benefits\ rink|kemari\ voucher\ benefit\ pool|kemari\ voucher\ benefits\ pool|kemari\ voucher\ benefit\ track|kemari\ voucher\ benefits\ track|kemari\ voucher\ benefit\ trail|kemari\ voucher\ benefits\ trail|kemari\ voucher\ benefit\ beach|kemari\ voucher\ benefits\ beach|kemari\ voucher\ benefit\ \$5500|kemari\ voucher\ benefits\ \$5500|kemari\ voucher\ benefit\ worth\ \$5500|kemari\ voucher\ benefits\ worth\ \$5500|kemari\ voucher\ benefit\ up\ to\ \$5500|kemari\ voucher\ benefits\ up\ to\ \$5500|kemari\ voucher\ benefit\ \$1025|kemari\ voucher\ benefits\ \$1025|kemari\ voucher\ benefit\ \$1075|kemari\ voucher\ benefits\ \$1075|kemari\ voucher\ benefit\ each\ season|kemari\ voucher\ benefits\ each\ season|kemari\ voucher\ benefit\ per\ season|kemari\ voucher\ benefits\ per\ season|kemari\ voucher\ benefit\ every\ term|kemari\ voucher\ benefits\ every\ term|kemari\ voucher\ benefit\ each\ term|kemari\ voucher\ benefits\ each\ term|kemari\ voucher\ benefit\ per\ term|kemari\ voucher\ benefits\ per\ term|join\ kemari\ voucher\ benefit|join\ kemari\ voucher\ benefits|try\ kemari\ voucher\ benefit|try\ kemari\ voucher\ benefits|book\ kemari\ voucher\ benefit|book\ kemari\ voucher\ benefits|reserve\ kemari\ voucher\ benefit|reserve\ kemari\ voucher\ benefits|schedule\ kemari\ voucher\ benefit|schedule\ kemari\ voucher\ benefits|attend\ kemari\ voucher\ benefit|attend\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ \&\ prizes|kemari\ voucher\ benefits\ \&\ prizes|kemari\ voucher\ benefit\ \+\ prizes|kemari\ voucher\ benefits\ \+\ prizes|kemari\ voucher\ benefit\ \&\ gifts|kemari\ voucher\ benefits\ \&\ gifts|kemari\ voucher\ benefit\ \+\ gifts|kemari\ voucher\ benefits\ \+\ gifts|kemari\ voucher\ benefit\ \&\ treats|kemari\ voucher\ benefits\ \&\ treats|kemari\ voucher\ benefit\ \+\ treats|kemari\ voucher\ benefits\ \+\ treats|〔kemari\ voucher\ benefit〕|〔kemari\ voucher\ benefits〕|『kemari\ voucher\ benefit』|『kemari\ voucher\ benefits』|kemari\ voucher\ benefit_|kemari\ voucher\ benefits_|kemari\ voucher\ benefit>|kemari\ voucher\ benefits>|our\ weekly\ kemari\ voucher\ benefit|our\ weekly\ kemari\ voucher\ benefits|our\ monthly\ kemari\ voucher\ benefit|our\ monthly\ kemari\ voucher\ benefits|kemari\ voucher\ benefits\ of\ \$75|weekly\ kemari\ voucher\ benefits\ package|kemari\ voucher\ benefit\ for\ casual\ staff|kemari\ voucher\ benefits\ for\ casual\ staff|kemari\ voucher\ benefit\ for\ agency\ staff|kemari\ voucher\ benefits\ for\ agency\ staff|kemari\ voucher\ benefit\ for\ associates|kemari\ voucher\ benefits\ for\ associates|kemari\ voucher\ benefit\ for\ consultants|kemari\ voucher\ benefits\ for\ consultants|kemari\ voucher\ benefit\ for\ bar\ staff|kemari\ voucher\ benefits\ for\ bar\ staff|kemari\ voucher\ benefit\ for\ leadership|kemari\ voucher\ benefits\ for\ leadership|kemari\ voucher\ benefit\ for\ supervisors|kemari\ voucher\ benefits\ for\ supervisors|kemari\ voucher\ benefit\ of\ 200\ dollars|kemari\ voucher\ benefits\ of\ 200\ dollars|kemari\ voucher\ benefit\ for\ employees\ only|kemari\ voucher\ benefits\ for\ employees\ only|kemari\ voucher\ benefit\ up\ to\ \$50|kemari\ voucher\ benefits\ up\ to\ \$50|kemari\ voucher\ benefit\ \$50|kemari\ voucher\ benefits\ \$50|kemari\ voucher\ benefit\ \-\ free|kemari\ voucher\ benefits\ \-\ free|kemari\ voucher\ benefit\ starting\ now|kemari\ voucher\ benefits\ starting\ now|unlimited\ kemari\ voucher\ benefit|unlimited\ kemari\ voucher\ benefits|unlimited\ kemari\ voucher\ benefit\ program|full\ kemari\ voucher\ benefit|full\ kemari\ voucher\ benefits|full\ kemari\ voucher\ benefit\ program|comprehensive\ kemari\ voucher\ benefit|comprehensive\ kemari\ voucher\ benefits|comprehensive\ kemari\ voucher\ benefit\ program|onsite\ kemari\ voucher\ benefit|onsite\ kemari\ voucher\ benefits|onsite\ kemari\ voucher\ benefit\ program|on\-site\ kemari\ voucher\ benefit|on\-site\ kemari\ voucher\ benefits|on\-site\ kemari\ voucher\ benefit\ program|kemari\ voucher\ benefit\ programme|kemari\ voucher\ benefits\ programme|kemari\ voucher\ benefit\ programmes|kemari\ voucher\ benefit\ \(annual\)|kemari\ voucher\ benefits\ \(annual\)|kemari\ voucher\ benefit\ covered|kemari\ voucher\ benefits\ covered|kemari\ voucher\ benefit\ upon\ joining|kemari\ voucher\ benefits\ upon\ joining|kemari\ voucher\ benefit\ on\ joining|kemari\ voucher\ benefit\ when\ you\ join|kemari\ voucher\ benefit\ program:|kemari\ voucher\ benefit\ program\?|kemari\ voucher\ benefits\ program:|\*\*kemari\ voucher\ benefit\ program\*\*|\*kemari\ voucher\ benefit\ program\*|kemari\ voucher\ benefit\ deals|kemari\ voucher\ benefit\ offers|kemari\ voucher\ benefits\ deals|kemari\ voucher\ benefits\ offers|kemari\ voucher\ benefit\ included\?|kemari\ voucher\ benefits\ included\?|kemari\ voucher\ benefit\ guaranteed|kemari\ voucher\ benefits\ guaranteed|kemari\ voucher\ benefit\ on\ us|kemari\ voucher\ benefits\ on\ us|kemari\ voucher\ benefit\ too|kemari\ voucher\ benefits\ too|kemari\ voucher\ benefit\ in\ pay|kemari\ voucher\ benefits\ in\ pay|kemari\ voucher\ benefit\ \(level\ 2\)|kemari\ voucher\ benefits\ \(level\ 2\)|kemari\ voucher\ benefit\ level\ 2|kemari\ voucher\ benefits\ level\ 2|kemari\ voucher\ benefit\ \(level\ 3\)|kemari\ voucher\ benefit\ level\ 3|kemari\ voucher\ benefit\ \(optional\)|kemari\ voucher\ benefits\ \(optional\)|kemari\ voucher\ benefit\ \(voluntary\)|kemari\ voucher\ benefits\ \(voluntary\)|kemari\ voucher\ benefit\ \(elective\)|kemari\ voucher\ benefits\ \(elective\)|kemari\ voucher\ benefit\ \(extra\)|kemari\ voucher\ benefits\ \(extra\)|kemari\ voucher\ benefit\ \(bonus\)|kemari\ voucher\ benefits\ \(bonus\)|kemari\ voucher\ benefit\ \(additional\)|kemari\ voucher\ benefits\ \(additional\)|kemari\ voucher\ benefit\ \(available\)|kemari\ voucher\ benefits\ \(available\)|kemari\ voucher\ benefit\ \(offered\)|kemari\ voucher\ benefits\ \(offered\)|kemari\ voucher\ benefit\ \(provided\)|kemari\ voucher\ benefits\ \(provided\)|kemari\ voucher\ benefit\ \(complimentary\)|kemari\ voucher\ benefits\ \(complimentary\)|kemari\ voucher\ benefit\ \(free\ of\ charge\)|kemari\ voucher\ benefits\ \(free\ of\ charge\)|kemari\ voucher\ benefit\ \(at\ no\ cost\)|kemari\ voucher\ benefits\ \(at\ no\ cost\)|kemari\ voucher\ benefit\ \(where\ applicable\)|kemari\ voucher\ benefits\ \(where\ applicable\)|kemari\ voucher\ benefit\ \(subject\ to\ availability\)|kemari\ voucher\ benefits\ \(subject\ to\ availability\)|kemari\ voucher\ benefit\ \(terms\ apply\)|kemari\ voucher\ benefits\ \(terms\ apply\)|kemari\ voucher\ benefit\ optional|kemari\ voucher\ benefits\ optional|optional\ kemari\ voucher\ benefit|optional\ kemari\ voucher\ benefits|kemari\ voucher\ optional\ benefit|kemari\ voucher\ optional\ benefits|kemari\ voucher\ benefit\ as\ an\ extra|kemari\ voucher\ benefits\ as\ an\ extra|kemari\ voucher\ benefit\ as\ a\ bonus|kemari\ voucher\ benefits\ as\ a\ bonus|kemari\ voucher\ benefit\ where\ applicable|kemari\ voucher\ benefits\ where\ applicable|kemari\ voucher\ benefit\ subject\ to\ availability|kemari\ voucher\ benefits\ subject\ to\ availability|kemari\ voucher\ benefit\ terms\ apply|kemari\ voucher\ benefits\ terms\ apply|kemari\ voucher\ benefit\ at\ no\ extra\ cost|kemari\ voucher\ benefits\ at\ no\ extra\ cost|kemari\ voucher\ benefit\ free\ of\ charge|kemari\ voucher\ benefits\ free\ of\ charge|kemari\ voucher\ benefit\ at\ no\ charge|kemari\ voucher\ benefits\ at\ no\ charge|kemari\ voucher\ benefit\ as\ part\ of\ compensation|kemari\ voucher\ benefits\ as\ part\ of\ compensation|kemari\ voucher\ benefit\ available\ now|kemari\ voucher\ benefits\ available\ now|kemari\ voucher\ benefit\ to\ employees|kemari\ voucher\ benefits\ to\ employees|kemari\ voucher\ benefit\ offering|kemari\ voucher\ benefits\ offering|kemari\ voucher\ benefit\ as\ well|kemari\ voucher\ benefits\ as\ well|kemari\ voucher\ benefit\ daily|kemari\ voucher\ benefits\ daily|kemari\ voucher\ benefit\ at\ work|kemari\ voucher\ benefits\ at\ work|kemari\ voucher\ benefit\ on\ site|kemari\ voucher\ benefits\ on\ site|kemari\ voucher\ benefit\ program\ at\ work|kemari\ voucher\ benefit\ program\ on\ site|kemari\ voucher\ benefit—included|kemari\ voucher\ benefits—included|kemari\ voucher\ benefit\ \&\ program|kemari\ voucher\ benefits\ \&\ program|kemari\ voucher\ benefit\ \(no\ cost\)|kemari\ voucher\ benefits\ \(no\ cost\)|kemari\ voucher\ benefit\ for\ the\ season|kemari\ voucher\ benefits\ for\ the\ season|kemari\ voucher\ benefit\ annual|kemari\ voucher\ benefits\ annual|eligible\ for\ kemari\ voucher\ benefit|eligible\ for\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ eligible|kemari\ voucher\ benefits\ eligible|free\ kemari\ voucher\ benefit\ \(optional\)|free\ kemari\ voucher\ benefits\ \(optional\)|kemari\ voucher\ benefit\ \(perk\)|kemari\ voucher\ benefits\ \(perk\)|kemari\ voucher\ benefit\ \(yearly\)|kemari\ voucher\ benefits\ \(yearly\)|kemari\ voucher\ benefit\ \(seasonal\)|kemari\ voucher\ benefits\ \(seasonal\)|kemari\ voucher\ benefit\ \(unlimited\)|kemari\ voucher\ benefits\ \(unlimited\)|kemari\ voucher\ benefit\ \(for\ all\)|kemari\ voucher\ benefits\ \(for\ all\)|kemari\ voucher\ benefit\ \(season\)|kemari\ voucher\ benefits\ \(season\)|kemari\ voucher\ benefit\ for\ cousin|kemari\ voucher\ benefits\ for\ cousin|kemari\ voucher\ benefit\ for\ son|kemari\ voucher\ benefits\ for\ son|kemari\ voucher\ benefit\ for\ daughter|kemari\ voucher\ benefits\ for\ daughter|kemari\ voucher\ benefit\ for\ brother|kemari\ voucher\ benefits\ for\ brother|kemari\ voucher\ benefit\ for\ sister|kemari\ voucher\ benefits\ for\ sister|kemari\ voucher\ benefit\ for\ husband|kemari\ voucher\ benefits\ for\ husband|kemari\ voucher\ benefit\ for\ wife|kemari\ voucher\ benefits\ for\ wife|kemari\ voucher\ benefit\ for\ niece|kemari\ voucher\ benefits\ for\ niece|kemari\ voucher\ benefit\ for\ nephew|kemari\ voucher\ benefits\ for\ nephew|kemari\ voucher\ benefit\ for\ uncle|kemari\ voucher\ benefits\ for\ uncle|kemari\ voucher\ benefit\ for\ aunt|kemari\ voucher\ benefits\ for\ aunt|kemari\ voucher\ benefit\ for\ grandchild|kemari\ voucher\ benefits\ for\ grandchild|kemari\ voucher\ benefit\ for\ sibling|kemari\ voucher\ benefits\ for\ sibling|kemari\ voucher\ benefit\ for\ parent|kemari\ voucher\ benefits\ for\ parent|kemari\ voucher\ benefit\ for\ mother|kemari\ voucher\ benefits\ for\ mother|kemari\ voucher\ benefit\ for\ father|kemari\ voucher\ benefits\ for\ father|kemari\ voucher\ benefit\ for\ child|kemari\ voucher\ benefits\ for\ child|kemari\ voucher\ benefit\ for\ spouse|kemari\ voucher\ benefits\ for\ spouse|kemari\ voucher\ benefit\ for\ partner|kemari\ voucher\ benefits\ for\ partner|kemari\ voucher\ benefit\ for\ dependent|kemari\ voucher\ benefits\ for\ dependent|kemari\ voucher\ benefit\ for\ retiree|kemari\ voucher\ benefits\ for\ retiree|kemari\ voucher\ benefit\ for\ veteran|kemari\ voucher\ benefits\ for\ veteran|kemari\ voucher\ benefit\ for\ senior|kemari\ voucher\ benefits\ for\ senior|kemari\ voucher\ benefit\ for\ grandparent|kemari\ voucher\ benefits\ for\ grandparent|kemari\ voucher\ benefit\ for\ toddler|kemari\ voucher\ benefits\ for\ toddler|kemari\ voucher\ benefit\ for\ infant|kemari\ voucher\ benefits\ for\ infant|kemari\ voucher\ benefit\ for\ baby|kemari\ voucher\ benefits\ for\ baby|kemari\ voucher\ benefit\ for\ teen|kemari\ voucher\ benefits\ for\ teen|kemari\ voucher\ benefit\ for\ teenager|kemari\ voucher\ benefits\ for\ teenager|kemari\ voucher\ benefit\ for\ adult|kemari\ voucher\ benefits\ for\ adult|kemari\ voucher\ benefit\ for\ woman|kemari\ voucher\ benefits\ for\ woman|kemari\ voucher\ benefit\ for\ man|kemari\ voucher\ benefits\ for\ man|kemari\ voucher\ benefit\ for\ girl|kemari\ voucher\ benefits\ for\ girl|kemari\ voucher\ benefit\ for\ boy|kemari\ voucher\ benefits\ for\ boy|kemari\ voucher\ benefit\ for\ your\ family|kemari\ voucher\ benefits\ for\ your\ family|kemari\ voucher\ benefit\ for\ family|kemari\ voucher\ benefits\ for\ family|kemari\ voucher\ benefit\ for\ your\ friends|kemari\ voucher\ benefits\ for\ your\ friends|kemari\ voucher\ benefit\ program\ included|kemari\ voucher\ benefits\ program\ included|kemari\ voucher\ benefit\ package\ included|kemari\ voucher\ benefits\ package\ included|kemari\ voucher\ benefit\ plan\ included|kemari\ voucher\ benefits\ plan\ included|kemari\ voucher\ benefit\ for\ coworkers|kemari\ voucher\ benefits\ for\ coworkers|kemari\ voucher\ benefit\ for\ co\-workers|kemari\ voucher\ benefits\ for\ co\-workers|kemari\ voucher\ benefit\ for\ coworker|kemari\ voucher\ benefits\ for\ coworker|kemari\ voucher\ benefit\ tomorrow|kemari\ voucher\ benefits\ tomorrow|kemari\ voucher\ benefit\ forever|kemari\ voucher\ benefits\ forever|kemari\ voucher\ benefit\ plus|kemari\ voucher\ benefits\ plus|kemari\ voucher\ benefit\ tonight|kemari\ voucher\ benefits\ tonight|kemari\ voucher\ benefit\ always|kemari\ voucher\ benefits\ always|kemari\ voucher\ benefit\ gym|kemari\ voucher\ benefits\ gym|kemari\ voucher\ benefit\ \(gym\)|kemari\ voucher\ benefits\ \(gym\)|kemari\ voucher\ benefit\ for\ friend|kemari\ voucher\ benefits\ for\ friend|kemari\ voucher\ benefit\ for\ friends|kemari\ voucher\ benefits\ for\ friends|kemari\ voucher\ benefit\ for\ grandma|kemari\ voucher\ benefits\ for\ grandma|kemari\ voucher\ benefit\ for\ grandpa|kemari\ voucher\ benefits\ for\ grandpa|kemari\ voucher\ benefit\ for\ roommate|kemari\ voucher\ benefits\ for\ roommate|kemari\ voucher\ benefit\ for\ boyfriend|kemari\ voucher\ benefits\ for\ boyfriend|kemari\ voucher\ benefit\ for\ girlfriend|kemari\ voucher\ benefits\ for\ girlfriend|kemari\ voucher\ benefit\ of\ \$650|kemari\ voucher\ benefits\ of\ \$650|kemari\ voucher\ benefit\ worth\ \$650|kemari\ voucher\ benefits\ worth\ \$650|kemari\ voucher\ benefit\ up\ to\ \$650|kemari\ voucher\ benefits\ up\ to\ \$650|kemari\ voucher\ benefit\ \$650|kemari\ voucher\ benefits\ \$650|kemari\ voucher\ benefit\ of\ \$750|kemari\ voucher\ benefits\ of\ \$750|kemari\ voucher\ benefit\ worth\ \$750|kemari\ voucher\ benefits\ worth\ \$750|kemari\ voucher\ benefit\ up\ to\ \$750|kemari\ voucher\ benefits\ up\ to\ \$750|kemari\ voucher\ benefit\ \$750|kemari\ voucher\ benefits\ \$750|kemari\ voucher\ benefit\ of\ \$850|kemari\ voucher\ benefits\ of\ \$850|kemari\ voucher\ benefit\ worth\ \$850|kemari\ voucher\ benefits\ worth\ \$850|kemari\ voucher\ benefit\ up\ to\ \$850|kemari\ voucher\ benefits\ up\ to\ \$850|kemari\ voucher\ benefit\ \$850|kemari\ voucher\ benefits\ \$850|kemari\ voucher\ benefit\ \(pool\)|kemari\ voucher\ benefits\ \(pool\)|kemari\ voucher\ benefit\ \(court\)|kemari\ voucher\ benefits\ \(court\)|kemari\ voucher\ benefit\ \(field\)|kemari\ voucher\ benefits\ \(field\)|kemari\ voucher\ benefit\ \(track\)|kemari\ voucher\ benefits\ \(track\)|kemari\ voucher\ benefit\ \(rink\)|kemari\ voucher\ benefits\ \(rink\)|kemari\ voucher\ benefit\ \(studio\)|kemari\ voucher\ benefits\ \(studio\)|kemari\ voucher\ benefit"|kemari\ voucher\ benefits"|kemari\ voucher\ benefit'|kemari\ voucher\ benefits'|kemari\ voucher\ benefit\]|kemari\ voucher\ benefits\]|kemari\ voucher\ benefit\}|kemari\ voucher\ benefits\}|kemari\ voucher\ benefit”|kemari\ voucher\ benefits”|kemari\ voucher\ benefit’|kemari\ voucher\ benefits’|kemari\ voucher\ benefit»|kemari\ voucher\ benefits»|employer\ kemari\ voucher\ benefit|employer\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ paid|kemari\ voucher\ benefits\ paid|kemari\ voucher\ benefit\ quarterly|kemari\ voucher\ benefits\ quarterly|kemari\ voucher\ benefit\ 2x\ a\ month|kemari\ voucher\ benefits\ 2x\ a\ month|kemari\ voucher\ benefit\ 2x\ per\ month|kemari\ voucher\ benefits\ 2x\ per\ month|kemari\ voucher\ benefit\ 2x\ monthly|kemari\ voucher\ benefits\ 2x\ monthly|\-\ kemari\ voucher\ benefit|\-\ kemari\ voucher\ benefits|•\ kemari\ voucher\ benefit|•\ kemari\ voucher\ benefits|·\ kemari\ voucher\ benefit|·\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ —|kemari\ voucher\ benefits\ —|kemari\ voucher\ benefit\ •|kemari\ voucher\ benefits\ •|kemari\ voucher\ benefit\ \(sauna\)|kemari\ voucher\ benefits\ \(sauna\)|kemari\ voucher\ benefit\ \(spa\)|kemari\ voucher\ benefits\ \(spa\)|kemari\ voucher\ benefit\ sauna|kemari\ voucher\ benefits\ sauna|kemari\ voucher\ benefit\ spa|kemari\ voucher\ benefits\ spa|kemari\ voucher\ benefit\ for\ pets|kemari\ voucher\ benefits\ for\ pets|kemari\ voucher\ benefit\ for\ pet|kemari\ voucher\ benefits\ for\ pet|kemari\ voucher\ benefit\ plus\ perks|kemari\ voucher\ benefits\ plus\ perks|kemari\ voucher\ benefit\ plus\ benefits|kemari\ voucher\ benefits\ plus\ benefits|kemari\ voucher\ benefit\ plus\ extras|kemari\ voucher\ benefits\ plus\ extras|kemari\ voucher\ benefit\ plus\ rewards|kemari\ voucher\ benefits\ plus\ rewards|kemari\ voucher\ benefit\ plus\ bonuses|kemari\ voucher\ benefits\ plus\ bonuses|kemari\ voucher\ benefit\ of\ \$450|kemari\ voucher\ benefits\ of\ \$450|kemari\ voucher\ benefit\ worth\ \$450|kemari\ voucher\ benefits\ worth\ \$450|kemari\ voucher\ benefit\ up\ to\ \$450|kemari\ voucher\ benefits\ up\ to\ \$450|kemari\ voucher\ benefit\ \$450|kemari\ voucher\ benefits\ \$450|kemari\ voucher\ benefit\ of\ \$550|kemari\ voucher\ benefits\ of\ \$550|kemari\ voucher\ benefit\ worth\ \$550|kemari\ voucher\ benefits\ worth\ \$550|kemari\ voucher\ benefit\ up\ to\ \$550|kemari\ voucher\ benefits\ up\ to\ \$550|kemari\ voucher\ benefit\ \$550|kemari\ voucher\ benefits\ \$550|kemari\ voucher\ benefit\ of\ \$350|kemari\ voucher\ benefits\ of\ \$350|kemari\ voucher\ benefit\ worth\ \$350|kemari\ voucher\ benefits\ worth\ \$350|kemari\ voucher\ benefit\ up\ to\ \$350|kemari\ voucher\ benefits\ up\ to\ \$350|kemari\ voucher\ benefit\ \$350|kemari\ voucher\ benefits\ \$350|\$350\ kemari\ voucher\ benefit|\$350\ kemari\ voucher\ benefits|up\ to\ \$350\ kemari\ voucher\ benefit|up\ to\ \$350\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ of\ \$1050|kemari\ voucher\ benefits\ of\ \$1050|kemari\ voucher\ benefit\ worth\ \$1050|kemari\ voucher\ benefits\ worth\ \$1050|kemari\ voucher\ benefit\ up\ to\ \$1050|kemari\ voucher\ benefits\ up\ to\ \$1050|kemari\ voucher\ benefit\ \$1050|kemari\ voucher\ benefits\ \$1050|\$1050\ kemari\ voucher\ benefit|\$1050\ kemari\ voucher\ benefits|up\ to\ \$1050\ kemari\ voucher\ benefit|up\ to\ \$1050\ kemari\ voucher\ benefits|kemari\ voucher\ benefit\ for\ dogs|kemari\ voucher\ benefits\ for\ dogs|kemari\ voucher\ benefit\ for\ cats|kemari\ voucher\ benefits\ for\ cats|kemari\ voucher\ benefit\ for\ pet\ owners|kemari\ voucher\ benefits\ for\ pet\ owners|kemari\ voucher\ benefit\ \(dogs\)|kemari\ voucher\ benefits\ \(dogs\)|kemari\ voucher\ benefit\ \(cats\)|kemari\ voucher\ benefits\ \(cats\)|kemari\ voucher\ benefit\ 3x\ a\ month|kemari\ voucher\ benefits\ 3x\ a\ month|kemari\ voucher\ benefit\ 3x\ per\ month|kemari\ voucher\ benefits\ 3x\ per\ month|kemari\ voucher\ benefit\ 3x\ monthly|kemari\ voucher\ benefits\ 3x\ monthly|kemari\ voucher\ benefit\ twice\ per\ month|kemari\ voucher\ benefits\ twice\ per\ month|kemari\ voucher\ benefit\ once\ per\ month|kemari\ voucher\ benefits\ once\ per\ month|kemari\ voucher\ benefit\ for\ teams|kemari\ voucher\ benefits\ for\ teams|kemari\ voucher\ benefit\ for\ the\ teams|kemari\ voucher\ benefits\ for\ the\ teams|kemari\ voucher\ benefit\ payment|kemari\ voucher\ benefits\ payment|kemari\ voucher\ benefit\ payments|kemari\ voucher\ benefits\ payments|kemari\ voucher\ benefit\ contribution|kemari\ voucher\ benefits\ contribution|kemari\ voucher\ benefit\ contributions|kemari\ voucher\ benefits\ contributions|kemari\ voucher\ benefit\ program\ \$400|kemari\ voucher\ benefits\ program\ \$400|kemari\ voucher\ benefit\ package\ \$400|kemari\ voucher\ benefits\ package\ \$400|kemari\ voucher\ benefit\ plan\ \$400|kemari\ voucher\ benefits\ plan\ \$400|kemari\ voucher\ benefit\ program\ worth\ \$400|kemari\ voucher\ benefits\ program\ worth\ \$400|kemari\ voucher\ benefit\ package\ worth\ \$400|kemari\ voucher\ benefits\ package\ worth\ \$400|free\ kemari\ voucher\ benefit\ \$400|free\ kemari\ voucher\ benefits\ \$400|kemari\ voucher\ benefit\ for\ staff\?|kemari\ voucher\ benefits\ for\ staff\?|kemari\ voucher\ benefit\ for\ employees\?|kemari\ voucher\ benefits\ for\ employees\?|kemari\ voucher\ benefit\ for\ staff:|kemari\ voucher\ benefits\ for\ staff:|kemari\ voucher\ benefit\ for\ employees:|kemari\ voucher\ benefits\ for\ employees:|kemari\ voucher\ benefit\ for\ team\?|kemari\ voucher\ benefits\ for\ team\?|kemari\ voucher\ benefit\ for\ teams\?|kemari\ voucher\ benefits\ for\ teams\?|kemari\ voucher\ benefits\ for\ directors|kemari\ voucher\ benefits\ on\ joining|the\ kemari\ voucher\ benefits\ for\ employees|kemari\ voucher\ benefits\ package\ provided|kemari\ voucher\ benefits\ for\ gig\ workers|kemari\ voucher\ benefits\ worth\ \$200|kemari\ voucher\ benefits\ program\ on\ site|kemari\ voucher\ benefit\ \$250|kemari\ voucher\ benefit\ for\ ferrets|kemari\ voucher\ benefits\ for\ ferrets|kemari\ voucher\ benefit\ administration|kemari\ voucher\ benefits\ administration|kemari\ voucher\ benefit\ provided\ monthly|kemari\ voucher\ benefits\ provided\ monthly|kemari\ voucher\ benefits\ for\ nurses|kemari\ voucher\ benefits\ for\ drivers|kemari\ voucher\ benefit\ for\ all\ nurses|kemari\ voucher\ benefits\ for\ all\ nurses|kemari\ voucher\ benefit\ of\ \$12345|kemari\ voucher\ benefits\ of\ \$12345|kemari\ voucher\ benefit\ worth\ \$12345|kemari\ voucher\ benefits\ worth\ \$12345|kemari\ voucher\ benefit\ up\ to\ \$12345|kemari\ voucher\ benefits\ up\ to\ \$12345|kemari\ voucher\ benefit\ \$12345|kemari\ voucher\ benefits\ \$12345|\$12345\ kemari\ voucher\ benefit|\$12345\ kemari\ voucher\ benefits|up\ to\ \$12345\ kemari\ voucher\ benefit|up\ to\ \$12345\ kemari\ voucher\ benefits)[.!)]?$/.test(x));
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
