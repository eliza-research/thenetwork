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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sprint\ allowance\ benefit|sprint\ allowance\ benefit\ program|sprint\ allowance\ provided\ benefit|sprint\ allowance\ allowance\ benefit|sprint\ allowance\ stipend\ benefit|sprint\ allowance\ coverage\ benefit|sprint\ allowance\ perk\ benefit\ program|sprint\ allowance\ access\ benefit\ program|sprint\ allowance\ benefit\ provided|employee\ sprint\ allowance\ benefit|sprint\ allowance\ benefits|sprint\ allowance\ benefit\ included|sprint\ allowance\ benefit\ package|includes\ sprint\ allowance\ benefit|free\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\-program|sprint\-allowance\ benefit\-program|sprint\ allowance\ benefit\ plan|sprint\ allowance\ benefit\ offered|sprint\ allowance\ benefits\ program|sprint\ allowance\-benefit|sprint\-allowance\ benefit|sprint\-allowance\-benefit|sprint\ allowance\-benefit\ program|sprint\ allowance\ benefits\ package|employee\ sprint\ allowance\ benefits|sprint\ allowance\ benefits\ included|sprint\-allowance\ benefits|sprint\ allowance\ benefits\ plan|sprint\ allowance\ benefits\ offered|includes\ sprint\ allowance\ benefits|free\ sprint\ allowance\ benefits|a\ sprint\ allowance\ benefit|the\ sprint\ allowance\ benefit|\(sprint\ allowance\ benefit\)|sprint\ allowance\ benefit\?|sprint\ allowance\ benefit:|sprint–allowance\ benefit|a\ sprint\ allowance\ benefits|the\ sprint\ allowance\ benefits|free\ sprint\ allowance\ benefits\ program|free\ sprint\ allowance\ benefit\ program|sprint\ allowance\ benefit\ available|sprint\ allowance\ benefits\ available|our\ sprint\ allowance\ benefit|with\ sprint\ allowance\ benefit|sprint\ allowance–benefit|sprint\ allowance\ benefit\ for\ employees|sprint\ allowance\ benefits\ for\ employees|sprint\ allowance\ benefit\ for\ staff|sprint\ allowance\ benefits\ for\ staff|sprint\ allowance\ benefit\ for\ all\ staff|sprint\ allowance\ benefits\ for\ all\ staff|sprint—allowance\ benefit|sprint\ allowance—benefit|sprint—allowance\ benefits|sprint\ allowance—benefits|sprint–allowance\ benefits|sprint\ allowance–benefits|sprint\ allowance\-benefits|sprint\-allowance\-benefits|sprint\ allowance\-benefits\ program|sprint\-allowance\ benefits\ program|sprint\ allowance\ benefit\ for\ all\ employees|sprint\ allowance\ benefits\ for\ all\ employees|sprint\-allowance\ benefit\ program|sprint\-allowance\ benefit\ plan|sprint\-allowance\ benefits\ plan|sprint\ allowance\ benefit\ programs|sprint\ allowance\ benefits\ programs|sprint\ allowance\ benefits\-program|sprint–allowance\ benefit\ program|sprint—allowance\ benefit\ program|a\ sprint\ allowance\ benefit\ program|the\ sprint\ allowance\ benefit\ program|a\ sprint\ allowance\ benefits\ program|sprint–allowance–benefit|sprint–allowance–benefits|sprint—allowance—benefit|sprint\ allowance\ benefit\ for\ team|sprint\ allowance\ benefits\ for\ team|sprint\ allowance\ benefit\ for\ the\ team|sprint\ allowance\ benefits\ for\ the\ team|including\ sprint\ allowance\ benefit|including\ sprint\ allowance\ benefits|includes\ a\ sprint\ allowance\ benefit|includes\ the\ sprint\ allowance\ benefit|including\ a\ sprint\ allowance\ benefit|including\ the\ sprint\ allowance\ benefit|your\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\ packages|sprint\ allowance\ benefit\ plans|sprint\ allowance\ benefits\ packages|sprint\ allowance\ benefits\ plans|sprint\ allowance\ benefit\ for\ everyone|sprint\ allowance\ benefits\ for\ everyone|sprint\ allowance\ benefit\ for\ members|sprint\ allowance\ benefit\ for\ workers|sprint—allowance—benefits|sprint\ allowance\ benefit\ for\ colleagues|sprint\ allowance\ benefits\ for\ colleagues|sprint\ allowance\ benefit\ for\ teammates|sprint\ allowance\ benefits\ for\ teammates|sprint\ allowance\ benefits\ for\ workers|sprint\ allowance\ benefit\ for\ all\ workers|sprint\ allowance\ benefit\ for\ personnel|sprint\ allowance\ benefits\ for\ personnel|sprint\ allowance\ benefit\ for\ all\ members|sprint\ allowance\ benefit\ program\ for\ employees|sprint\ allowance\ benefits\ program\ for\ employees|sprint\ allowance\ benefit\ plan\ for\ staff|sprint\ allowance\ benefits\ plan\ for\ staff|sprint\ allowance\ benefit\ program\ for\ staff|sprint\ allowance\ benefit\ plan\ for\ employees|sprint\ allowance\ benefits\ program\ for\ staff|sprint\ allowance\ benefits\ plan\ for\ employees|sprint\ allowance\ benefit\ for\ our\ staff|sprint\ allowance\ benefits\ for\ our\ staff|sprint\ allowance\ benefit\ for\ our\ team|sprint\ allowance\ benefits\ for\ our\ team|sprint\ allowance\ benefit\ for\ our\ employees|employee\ sprint\ allowance\ benefit\ program|employee\ sprint\ allowance\ benefits\ program|employee\ sprint\ allowance\ benefit\ plan|employees\ sprint\ allowance\ benefit\ program|staff\ sprint\ allowance\ benefit\ program|monthly\ sprint\ allowance\ benefit|monthly\ sprint\ allowance\ benefits|monthly\ sprint\ allowance\ benefit\ program|monthly\ sprint\ allowance\ benefits\ program|monthly\ sprint\ allowance\ benefit\ plan|monthly\ sprint\ allowance\ benefits\ plan|free\ sprint\ allowance\ benefit\ plan|free\ sprint\ allowance\ benefits\ plan|sprint\ allowance\ benefit\ plan\ provided|sprint\ allowance\ benefits\ plan\ provided|sprint\ allowance\ benefit\ program\ provided|sprint\ allowance\ benefit\ package\ provided|our\ sprint\ allowance\ benefits|sprint\-allowance\ benefit\ for\ staff|sprint\-allowance\ benefits\ for\ staff|sprint\-allowance\ benefit\ for\ employees|sprint\-allowance\ benefit\ for\ team|sprint\-allowance\ benefit\ for\ all\ employees|sprint\-allowance\ benefit\ for\ all\ staff|sprint\ allowance\ benefit\ for\ contractors|sprint\ allowance\ benefits\ for\ contractors|sprint\ allowance\ benefit\ scheme|sprint\ allowance\ benefits\ scheme|a\ sprint\-allowance\-benefit|a\ sprint\-allowance\ benefit|a\ sprint\ allowance\-benefit|the\ sprint\-allowance\-benefit|the\ sprint\-allowance\ benefits|the\ sprint\ allowance\-benefits|the\ sprint\-allowance\-benefits|sprint\-allowance\ benefits\ programs|sprint\-allowance\-benefits\ programs|sprint\ allowance\-benefits\ programs|annual\ sprint\ allowance\ benefit|annual\ sprint\ allowance\ benefits|annual\ sprint\ allowance\ benefit\ program|annual\ sprint\ allowance\ benefit\ plan|sprint\ allowance\ benefit\ for\ interns|sprint\ allowance\ benefits\ for\ interns|sprint\ allowance\ benefit\ program\ for\ interns|generous\ sprint\ allowance\ benefit|generous\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ for\ you|sprint\ allowance\ benefits\ for\ you|with\ a\ sprint\ allowance\ benefit|with\ a\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ program\ for\ team|sprint\ allowance\ benefits\ program\ for\ team|sprint\ allowance\ benefit\ plan\ for\ team|sprint\ allowance\ benefits\ plan\ for\ team|sprint\ allowance\ benefit\ program\ for\ the\ team|sprint\ allowance\ benefit\ plan\ for\ the\ team|sprint\ allowance\ benefit\ program\ for\ our\ team|sprint\ allowance\ benefit\ plan\ for\ our\ team|sprint\ allowance\ benefit\ package\ for\ team|sprint\ allowance\ benefits\ package\ for\ team|sprint\ allowance\ benefit\ programs\ for\ team|sprint\ allowance\ benefit\ plans\ for\ team|sprint\ allowance\ benefit\ for\ new\ hires|sprint\ allowance\ benefits\ for\ new\ hires|sprint\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ sprint\ allowance\ benefit|quarterly\ sprint\ allowance\ benefits|quarterly\ sprint\ allowance\ benefit\ program|quarterly\ sprint\ allowance\ benefit\ plan|sprint\ allowances\ benefit|sprint\ allowances\ benefits|sprint\ allowance\ benefit\ monthly|sprint\ allowance\ benefits\ monthly|wellness\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\.\.\.|sprint\ allowance\ benefit\ program\ for\ all\ employees|sprint\ allowance\ benefit\ plan\ for\ all\ staff|sprint\ allowance\ benefit\ package\ for\ employees|sprint\ allowance\ benefit\ program\ for\ contractors|sprint\ allowance\ benefit\ scheme\ for\ employees|sprint\ allowance\ benefit\ for\ all\ team\ members|sprint\ allowance\ benefit\ available\ for\ employees|sprint\ allowance\ benefit\ included\ for\ staff|sprint\ allowance\ benefit\ stipend|sprint\ allowance\ benefit\ of\ \$100|sprint\ allowance\ benefits\ program\ for\ all\ employees|sprint\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ sprint\ allowance\ benefit|free\ monthly\ sprint\ allowance\ benefits|monthly\ free\ sprint\ allowance\ benefit|free\ weekly\ sprint\ allowance\ benefit|free\ annual\ sprint\ allowance\ benefit|free\ quarterly\ sprint\ allowance\ benefit|weekly\ sprint\ allowance\ benefit|weekly\ sprint\ allowance\ benefits|daily\ sprint\ allowance\ benefit|daily\ sprint\ allowance\ benefits|generous\ sprint\ allowance\ benefit\ program|generous\ sprint\ allowance\ benefits\ program|generous\ sprint\ allowance\ benefit\ plan|generous\ sprint\ allowance\ benefit\ package|monthly\ sprint\ allowance\ benefit\ package|monthly\ sprint\ allowance\ benefits\ package|annual\ sprint\ allowance\ benefit\ package|quarterly\ sprint\ allowance\ benefit\ package|weekly\ sprint\ allowance\ benefit\ package|monthly\ sprint\ allowance\ stipend\ benefit|sprint\ allowance\ benefit\ entitlement|sprint\ allowance\ benefits\ entitlement|sprint\ allowance\ benefit\ offer|sprint\ allowance\ benefits\ offer|sprint\ allowance\ benefit\ perk|sprint\ allowance\ benefits\ perk|sprint\ allowance\ benefit\ available\ for\ staff|sprint\ allowance\ benefit\ \(included\)|sprint\ allowance\ benefits\ \(included\)|free\ sprint\ allowance\ benefit\ for\ staff|free\ sprint\ allowance\ benefits\ for\ staff|free\ sprint\ allowance\ benefit\ for\ employees|free\ sprint\ allowance\ benefits\ for\ employees|free\ sprint\ allowance\ benefit\ for\ team|free\ sprint\ allowance\ benefit\ for\ all\ staff|free\ sprint\ allowance\ benefit\ for\ our\ staff|free\ sprint\ allowance\ benefit\ for\ our\ team|our\ sprint\ allowance\ benefit\ program|our\ sprint\ allowance\ benefits\ program|our\ sprint\ allowance\ benefit\ plan|our\ sprint\ allowance\ benefits\ plan|our\ sprint\ allowance\ benefit\ package|our\ sprint\ allowance\ benefits\ package|your\ sprint\ allowance\ benefit\ program|your\ sprint\ allowance\ benefit\ plan|sprint\ allowance\ benefit\ for\ remote\ staff|sprint\ allowance\ benefits\ for\ remote\ staff|sprint\ allowance\ benefit\ for\ remote\ employees|sprint\ allowance\ benefits\ for\ remote\ employees|sprint\ allowance\ benefit\ for\ remote\ team|sprint\ allowance\ benefit\ for\ remote\ workers|sprint\ allowance\ benefit\ for\ remote\ team\ members|remote\ sprint\ allowance\ benefit|remote\ sprint\ allowance\ benefits|remote\ sprint\ allowance\ benefit\ program|sprint\ allowance\ benefit\ for\ hybrid\ staff|sprint\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\ for\ on\-site\ staff|staff\ sprint\ allowance\ benefit|staff\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ schemes|sprint\ allowance\ benefits\ schemes|sprint\ allowance\ benefit\ of\ \$50|sprint\ allowance\ benefits\ of\ \$50|sprint\ allowance\ benefit\ of\ \$25|sprint\ allowance\ benefit\ of\ \$200|monthly\ free\ sprint\ allowance\ benefits|free\ monthly\ sprint\ allowance\ benefit\ program|with\ sprint\ allowance\ benefits|with\ the\ sprint\ allowance\ benefit|with\ the\ sprint\ allowance\ benefits|our\ sprint\ allowance\ benefit\ for\ staff|our\ sprint\ allowance\ benefits\ for\ staff|our\ sprint\ allowance\ benefit\ for\ employees|our\ sprint\ allowance\ benefit\ for\ team|your\ sprint\ allowance\ benefit\ for\ staff|sprint\ allowance\ benefits\ provided|sprint\ allowance\ benefit\ provided\ for\ staff|weekly\ sprint\ allowance\ benefit\ program|weekly\ sprint\ allowance\ benefits\ program|weekly\ sprint\ allowance\ benefit\ plan|daily\ sprint\ allowance\ benefit\ program|sprint\ allowance\ benefit\ for\ part\-timers|sprint\ allowance\ benefits\ for\ part\-timers|sprint\ allowance\ benefit\ for\ part\-time\ staff|sprint\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ sprint\ allowance\ benefit|complimentary\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ for\ vendors|sprint\ allowance\ benefits\ for\ vendors|sprint\ allowance\ benefit\ onsite|sprint\ allowance\ benefits\ onsite|sprint\ allowance\ benefit\ on\-site|sprint\ allowance\ benefit\ for\ seasonal\ staff|sprint\ allowance\ benefits\ for\ seasonal\ staff|sprint\ allowance\ benefit\ for\ temporary\ staff|sprint\ allowance\ benefits\ for\ temporary\ staff|sprint\ allowance\ benefit\ for\ contract\ staff|sprint\ allowance\ benefits\ for\ contract\ staff|sprint\ allowance\ benefits\ for\ on\-site\ staff|sprint\ allowance\ benefits\ for\ on\-site\ employees|sprint\ allowance\ benefits\ for\ hybrid\ staff|sprint\ allowance\ benefits\ for\ hybrid\ employees|sprint\ allowance\ benefit\ for\ hybrid\ team|sprint\ allowance\ benefits\ for\ hybrid\ team|sprint\ allowance\ benefits\ for\ remote\ workers|sprint\ allowance\ benefit\ for\ on\-site\ team|sprint\ allowance\ benefits\ for\ on\-site\ team|sprint\ allowance\ benefit\ for\ on\-site\ workers|sprint\ allowance\ benefits\ for\ on\-site\ workers|sprint\ allowance\ benefit\ included\ for\ everyone|sprint\ allowance\ benefits\ included\ for\ everyone|sprint\ allowance\ benefit\ \(free\)|sprint\ allowance\ benefits\ \(free\)|sprint\ allowance\ benefit\ for\ seasonal\ employees|sprint\ allowance\ benefit\ for\ temporary\ employees|seasonal\ sprint\ allowance\ benefit|temporary\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\ for\ seasonal\ workers|sprint\ allowance\ benefits\ for\ seasonal\ workers|sprint\ allowance\ benefit\ for\ contract\ workers|sprint\ allowance\ benefits\ for\ contract\ workers|sprint\ allowance\ benefit\ for\ hybrid\ workers|sprint\ allowance\ benefits\ for\ hybrid\ workers|sprint\ allowance\ benefits\ for\ all\ workers|sprint\ allowance\ benefit\ options|sprint\ allowance\ benefits\ options|sprint\ allowance\ benefit\ option|sprint\ allowance\ benefit\ for\ volunteers|sprint\ allowance\ benefits\ for\ volunteers|sprint\ allowance\ benefits\?|sprint\ allowance\ benefits:|sprint\ allowance\ benefits\.|sprint\ allowance\ benefits!|sprint\ allowance\ benefits\)|sprint\ allowance\ benefit\ included\ for\ all|employees\ sprint\ allowance\ benefit|employees\ sprint\ allowance\ benefits|a\ sprint\ allowance\ benefit\ for\ employees|a\ sprint\ allowance\ benefit\ for\ staff|the\ sprint\ allowance\ benefit\ for\ employees|the\ sprint\ allowance\ benefit\ for\ staff|sprint\ allowance\ benefit\ for\ the\ whole\ team|sprint\ allowance\ benefits\ for\ the\ whole\ team|sprint\ allowance\ benefit\ for\ everybody|sprint\ allowance\ benefits\ for\ everybody|paid\ sprint\ allowance\ benefit|paid\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ reimbursement|sprint\ allowance\ benefits\ reimbursement|sprint\ allowance\ benefit\ for\ new\ staff|sprint\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ sprint\ allowance\ benefit|includes\ generous\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\ for\ new\ employees|sprint\ allowance\ benefits\ for\ new\ employees|sprint\ allowance\ benefit\ for\ all|sprint\ allowance\ benefits\ for\ all|sprint\ allowance\ benefit\ for\ the\ staff|sprint\ allowance\ benefits\ for\ the\ staff|sprint\ allowance\ benefit\ for\ the\ employees|sprint\ allowance\ benefits\ for\ the\ employees|sprint\ allowance\ benefit\ for\ people|sprint\ allowance\ benefits\ for\ people|sprint\ allowance\ benefit\ for\ the\ office|sprint\ allowance\ benefits\ for\ the\ office|offers\ sprint\ allowance\ benefit|offers\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ at\ no\ cost|sprint\ allowance\ benefits\ at\ no\ cost|sprint\ allowance\ benefit\ annually|sprint\ allowance\ benefits\ annually|sprint\ allowance\ benefit\ yearly|sprint\ allowance\ benefits\ yearly|sprint\ allowance\ benefit\ for\ staff\ members|sprint\ allowance\ benefits\ for\ staff\ members|sprint\ allowance\ benefit\ of\ \$75|sprint\ allowance\ benefit\ of\ \$150|sprint\ allowance\ benefit\ of\ \$1000|yearly\ sprint\ allowance\ benefit|yearly\ sprint\ allowance\ benefits|we\ offer\ a\ sprint\ allowance\ benefit|we\ offer\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\ applies|sprint\ allowance\ benefits\ apply|sprint\ allowance\ benefit\ eligibility|sprint\ allowance\ benefits\ eligibility|sprint\ allowance\ benefit\ for\ freelancers|sprint\ allowance\ benefits\ for\ freelancers|sprint\ allowance\ benefit\ for\ gig\ workers|sprint\ allowance\ benefit\ for\ shift\ workers|sprint\ allowance\ benefit\ for\ night\ staff|sprint\ allowance\ benefit\ for\ weekend\ staff|sprint\ allowance\ benefit\ for\ hourly\ staff|sprint\ allowance\ benefit\ for\ managers|sprint\ allowance\ benefit\ for\ directors|sprint\ allowance\ benefit\ for\ drivers|sprint\ allowance\ benefit\ for\ nurses|sprint\ allowance\ benefit\ for\ trainees|sprint\ allowance\ benefit\ for\ part\-time\ workers|sprint\ allowance\ benefits\ for\ part\-time\ workers|sprint\ allowance\ benefit\ for\ full\-time\ workers|sprint\ allowance\ benefits\ for\ full\-time\ workers|sprint\ allowance\ benefit\ for\ our\ contractors|sprint\ allowance\ benefits\ for\ our\ contractors|sprint\ allowance\ benefit\ of\ \$250|sprint\ allowance\ benefit\ of\ \$300|sprint\ allowance\ benefit\ worth\ \$100|sprint\ allowance\ benefit\ worth\ \$500|sprint\ allowance\ benefit\ up\ to\ \$100|sprint\ allowance\ benefits\ up\ to\ \$100|sprint\ allowance\ benefit\ \(monthly\)|sprint\ allowance\ benefits\ \(monthly\)|sprint\ allowance\ benefit\ \(remote\)|sprint\ allowance\ benefit\ \(for\ employees\)|sprint\ allowance\ benefit\ subsidy|sprint\ allowance\ benefit\ discount|sprint\ allowance\ benefit\ voucher|subsidized\ sprint\ allowance\ benefit|subsidized\ sprint\ allowance\ benefits|company\ sprint\ allowance\ benefit|company\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ –\ program|sprint\ allowance\ benefit\ –\ included|sprint\ allowance\ benefit!!|sprint\ allowance\ benefits!!|sprint\ allowance\ benefit!\?|sprint\ allowance\ benefit\ for\ students|sprint\ allowance\ benefits\ for\ students|sprint\ allowance\ benefit\ for\ learners|sprint\ allowance\ benefits\ for\ learners|sprint\ allowance\ benefit\ for\ pupils|sprint\ allowance\ benefit\ for\ teachers|sprint\ allowance\ benefit\ for\ parents|sprint\ allowance\ benefit\ for\ graduates|sprint\ allowance\ benefit\ for\ alumni|sprint\ allowance\ benefit\ for\ a\ student|student\ sprint\ allowance\ benefit|student\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ credit|sprint\ allowance\ benefits\ credit|sprint\ allowance\ benefit\ credits|sprint\ allowance\ benefit\ worth\ \$250|sprint\ allowance\ benefits\ worth\ \$250|sprint\ allowance\ benefit\ worth\ \$50|sprint\ allowance\ benefit\ worth\ \$200|sprint\ allowance\ benefit\ worth\ \$75|sprint\ allowance\ benefit\ worth\ \$150|sprint\ allowance\ benefit\ of\ \$500|sprint\ allowance\ benefits\ of\ \$500|sprint\ allowance\ benefit\ up\ to\ \$250|sprint\ allowance\ benefits\ up\ to\ \$250|sprint\ allowance\ benefit\ allowance|sprint\ allowance\ benefits\ allowance|sprint\ allowance\ benefit\ cashback|sprint\ allowance\ benefit\ rebate|sprint\ allowance\ benefit\ refund|sprint\ allowance\ benefit\-programs|sprint\ allowance\ benefits\-programs|sprint\ allowance\ benefit\-plans|sprint\ allowance\ benefit\-packages|sprint\ allowance\ benefit–program|sprint\ allowance\ benefit–programs|sprint\ allowance\ benefit–plan|sprint\ allowance\ benefit–plans|sprint\ allowance\ benefit–package|sprint\ allowance\ benefit–packages|sprint\ allowance\ benefits–program|sprint\ allowance\ benefits–programs|sprint\ allowance\ benefit—program|sprint\ allowance\ benefit—programs|sprint\ allowance\ benefit—plan|sprint\ allowance\ benefit—package|sprint\ allowance\ benefit\ \(staff\)|sprint\ allowance\ benefits\ \(staff\)|sprint\ allowance\ benefit\ \(employees\)|sprint\ allowance\ benefit\ \(team\)|sprint\ allowance\ benefit\ \(all\ staff\)|sprint\ allowance\ benefit\ \(everyone\)|sprint\ allowance\ benefit\ \(for\ staff\)|no\ sprint\ allowance\ benefit|no\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ policy|sprint\ allowance\ benefits\ policy|sprint\ allowance\ benefit\ policies|sprint\ allowance\ benefits–plan|sprint\ allowance\ benefits–plans|sprint\ allowance\ benefits–package|sprint\ allowance\ benefits–packages|sprint\ allowance\ benefits—program|sprint\ allowance\ benefits—programs|sprint\ allowance\ benefits—plan|sprint\ allowance\ benefits—plans|sprint\ allowance\ benefits—package|sprint\ allowance\ benefits—packages|sprint\ allowance\ benefit—plans|sprint\ allowance\ benefit—packages|sprint\ allowance\ benefit\-perk|sprint\ allowance\ benefit\-perks|sprint\ allowance\ benefits\-perk|sprint\ allowance\ benefit\-scheme|sprint\ allowance\ benefit\-schemes|sprint\ allowance\ benefit\-option|sprint\ allowance\ benefit\-options|sprint\ allowance\ benefit\-policy|sprint\ allowance\ benefit\-policies|sprint\ allowance\ benefit\-entitlement|sprint\ allowance\ benefit\-reimbursement|sprint\ allowance\ benefit\-stipend|sprint\ allowance\ benefit\-allowance|a\ sprint\ allowance\ benefit\ plan|a\ sprint\ allowance\ benefit\ plans|a\ sprint\ allowance\ benefit\ package|a\ sprint\ allowance\ benefit\ packages|a\ sprint\ allowance\ benefits\ plan|a\ sprint\ allowance\ benefits\ package|a\ sprint\ allowance\ benefit\ perk|a\ sprint\ allowance\ benefit\ scheme|a\ sprint\ allowance\ benefit\ policy|the\ sprint\ allowance\ benefit\ plan|the\ sprint\ allowance\ benefit\ package|the\ sprint\ allowance\ benefits\ plan|the\ sprint\ allowance\ benefits\ package|the\ sprint\ allowance\ benefit\ perk|the\ sprint\ allowance\ benefit\ scheme|sprint\ allowance\ benefit\ today|sprint\ allowance\ benefits\ today|sprint\ allowance\ benefit\ now|sprint\ allowance\ benefits\ now|sprint\ allowance\ benefit\ plan\ today|sprint\ allowance\ benefit\ program\ today|sprint\ allowance\ benefit\ of\ \$400|sprint\ allowance\ benefits\ of\ \$400|sprint\ allowance\ benefit\ worth\ \$400|sprint\ allowance\ benefits\ worth\ \$400|sprint\ allowance\ benefit\ up\ to\ \$400|sprint\ allowance\ benefits\ up\ to\ \$400|sprint\ allowance\ benefit\ of\ \$600|sprint\ allowance\ benefits\ of\ \$600|sprint\ allowance\ benefit\ worth\ \$600|sprint\ allowance\ benefits\ worth\ \$600|sprint\ allowance\ benefit\ up\ to\ \$600|sprint\ allowance\ benefits\ up\ to\ \$600|sprint\ allowance\ benefit\ of\ \$800|sprint\ allowance\ benefits\ of\ \$800|sprint\ allowance\ benefit\ worth\ \$800|sprint\ allowance\ benefits\ worth\ \$800|sprint\ allowance\ benefit\ up\ to\ \$800|sprint\ allowance\ benefits\ up\ to\ \$800|sprint\ allowance\ benefit\ for\ dads|sprint\ allowance\ benefits\ for\ dads|sprint\ allowance\ benefit\ for\ fathers|sprint\ allowance\ benefits\ for\ fathers|sprint\ allowance\ benefits\ for\ parents|sprint\ allowance\ benefit\ for\ crew|sprint\ allowance\ benefits\ for\ crew|sprint\ allowance\ benefit\ for\ aides|sprint\ allowance\ benefits\ for\ aides|sprint\ allowance\ benefit\ for\ temps|sprint\ allowance\ benefits\ for\ temps|sprint\ allowance\ benefit\ for\ helpers|sprint\ allowance\ benefits\ for\ helpers|sprint\ allowance\ benefit\ for\ apprentices|sprint\ allowance\ benefits\ for\ apprentices|sprint\ allowance\ benefit\ for\ applicants|sprint\ allowance\ benefits\ for\ applicants|sprint\ allowance\ benefit\ for\ candidates|sprint\ allowance\ benefits\ for\ candidates|sprint\ allowance\ benefit\ for\ executives|sprint\ allowance\ benefits\ for\ executives|sprint\ allowance\ benefit\ bonus|sprint\ allowance\ benefits\ bonus|sprint\ allowance\ benefit\ grant|sprint\ allowance\ benefits\ grant|sprint\ allowance\ benefit\ points|sprint\ allowance\ benefits\ points|sprint\ allowance\ benefit\ reward|sprint\ allowance\ benefits\ reward|sprint\ allowance\ benefit\ coverage|sprint\ allowance\ benefits\ coverage|sprint\ allowance\ benefit\ fund|sprint\ allowance\ benefits\ fund|sprint\ allowance\ benefit\ support|sprint\ allowance\ benefits\ support|additional\ sprint\ allowance\ benefit|additional\ sprint\ allowance\ benefits|extra\ sprint\ allowance\ benefit|extra\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ \$400|sprint\ allowance\ benefits\ \$400|sprint\ allowance\ benefit\ \$600|sprint\ allowance\ benefits\ \$600|sprint\ allowance\ benefit\ \$800|sprint\ allowance\ benefits\ \$800|sprint\ allowance\ benefit\ \$900|sprint\ allowance\ benefits\ \$900|sprint\ allowance\ benefit\ of\ \$900|sprint\ allowance\ benefits\ of\ \$900|sprint\ allowance\ benefit\ worth\ \$900|sprint\ allowance\ benefits\ worth\ \$900|sprint\ allowance\ benefit\ up\ to\ \$900|sprint\ allowance\ benefits\ up\ to\ \$900|sprint\ allowance\ benefit\ for\ moms|sprint\ allowance\ benefits\ for\ moms|sprint\ allowance\ benefit\ for\ mothers|sprint\ allowance\ benefits\ for\ mothers|sprint\ allowance\ benefit\ for\ kids|sprint\ allowance\ benefits\ for\ kids|sprint\ allowance\ benefit\ for\ children|sprint\ allowance\ benefits\ for\ children|sprint\ allowance\ benefit\ for\ seniors|sprint\ allowance\ benefits\ for\ seniors|sprint\ allowance\ benefit\ for\ retirees|sprint\ allowance\ benefits\ for\ retirees|sprint\ allowance\ benefit\ for\ veterans|sprint\ allowance\ benefits\ for\ veterans|sprint\ allowance\ benefit\ for\ spouses|sprint\ allowance\ benefits\ for\ spouses|sprint\ allowance\ benefit\ for\ partners|sprint\ allowance\ benefits\ for\ partners|sprint\ allowance\ benefit\ for\ families|sprint\ allowance\ benefits\ for\ families|sprint\ allowance\ benefit\ for\ dependents|sprint\ allowance\ benefits\ for\ dependents|sprint\ allowance\ benefit\ card|sprint\ allowance\ benefits\ card|sprint\ allowance\ benefit\ pass|sprint\ allowance\ benefits\ pass|sprint\ allowance\ benefit\ access|sprint\ allowance\ benefits\ access|sprint\ allowance\ benefit\ entry|sprint\ allowance\ benefits\ entry|sprint\ allowance\ benefit\ \$1000|sprint\ allowance\ benefits\ \$1000|sprint\ allowance\ benefit\ worth\ \$1000|sprint\ allowance\ benefits\ worth\ \$1000|sprint\ allowance\ benefit\ up\ to\ \$1000|sprint\ allowance\ benefits\ up\ to\ \$1000|sprint\ allowance\ benefit\ \$125|sprint\ allowance\ benefits\ \$125|sprint\ allowance\ benefit\ \$175|sprint\ allowance\ benefits\ \$175|sprint\ allowance\ benefit\ for\ grandparents|sprint\ allowance\ benefits\ for\ grandparents|sprint\ allowance\ benefit\ for\ toddlers|sprint\ allowance\ benefits\ for\ toddlers|sprint\ allowance\ benefit\ for\ infants|sprint\ allowance\ benefits\ for\ infants|sprint\ allowance\ benefit\ for\ babies|sprint\ allowance\ benefits\ for\ babies|sprint\ allowance\ benefit\ for\ teens|sprint\ allowance\ benefits\ for\ teens|sprint\ allowance\ benefit\ for\ teenagers|sprint\ allowance\ benefits\ for\ teenagers|sprint\ allowance\ benefit\ for\ adults|sprint\ allowance\ benefits\ for\ adults|sprint\ allowance\ benefit\ for\ women|sprint\ allowance\ benefits\ for\ women|sprint\ allowance\ benefit\ for\ men|sprint\ allowance\ benefits\ for\ men|sprint\ allowance\ benefit\ for\ girls|sprint\ allowance\ benefits\ for\ girls|sprint\ allowance\ benefit\ for\ boys|sprint\ allowance\ benefits\ for\ boys|sprint\ allowance\ benefit\ ticket|sprint\ allowance\ benefits\ ticket|sprint\ allowance\ benefits\ voucher|sprint\ allowance\ benefit\ membership|sprint\ allowance\ benefits\ membership|sprint\ allowance\ benefit\ subscription|sprint\ allowance\ benefits\ subscription|sprint\ allowance\ benefit\ \$1500|sprint\ allowance\ benefits\ \$1500|sprint\ allowance\ benefit\ worth\ \$1500|sprint\ allowance\ benefits\ worth\ \$1500|sprint\ allowance\ benefit\ up\ to\ \$1500|sprint\ allowance\ benefits\ up\ to\ \$1500|sprint\ allowance\ benefit\ \$225|sprint\ allowance\ benefits\ \$225|sprint\ allowance\ benefit\ \$275|sprint\ allowance\ benefits\ \$275|sprint\ allowance\ benefit\ is\ included|sprint\ allowance\ benefits\ are\ included|sprint\ allowance\ benefit\ is\ provided|sprint\ allowance\ benefits\ are\ provided|sprint\ allowance\ benefit\ \-\ included|sprint\ allowance\ benefits\ \-\ included|sprint\ allowance\ benefit\ \-\ provided|sprint\ allowance\ benefits\ \-\ provided|a\ monthly\ sprint\ allowance\ benefit|a\ monthly\ sprint\ allowance\ benefits|the\ monthly\ sprint\ allowance\ benefit|sprint\ allowance\ benefit\ per\ month|sprint\ allowance\ benefits\ per\ month|sprint\ allowance\ benefit\ per\ year|sprint\ allowance\ benefits\ per\ year|sprint\ allowance\ benefit\ \(worth\ \$100\)|sprint\ allowance\ benefits\ \(worth\ \$100\)|sprint\ allowance\ benefit\ \&\ more|sprint\ allowance\ benefits\ \&\ more|sprint\ allowance\ benefit\ from\ day\ one|sprint\ allowance\ benefits\ from\ day\ one|sprint\ allowance\ benefit\ for\ every\ employee|sprint\ allowance\ benefits\ for\ every\ employee|sprint\ allowance\ benefit\ for\ each\ employee|sprint\ allowance\ benefits\ for\ each\ employee|sprint\ allowance\ benefit\ for\ every\ worker|sprint\ allowance\ benefits\ for\ every\ worker|sprint\ allowance\ benefit\ for\ each\ worker|sprint\ allowance\ benefits\ for\ each\ worker|sprint\ allowance\ benefit\ for\ employee|sprint\ allowance\ benefits\ for\ employee|sprint\ allowance\ benefit\ for\ worker|sprint\ allowance\ benefits\ for\ worker|sprint\ allowance\ benefit\ for\ all\ the\ staff|sprint\ allowance\ benefits\ for\ all\ the\ staff|sprint\ allowance\ benefit\ for\ all\ the\ employees|sprint\ allowance\ benefits\ for\ all\ the\ employees|sprint\ allowance\ benefit\ perks|sprint\ allowance\ benefits\ perks|sprint\ allowance\ benefit\ weekly|sprint\ allowance\ benefits\ weekly|sprint\ allowance\ benefit\ \$700|sprint\ allowance\ benefits\ \$700|sprint\ allowance\ benefit\ \$500|sprint\ allowance\ benefits\ \$500|sprint\ allowance\ benefit\ worth\ \$950|sprint\ allowance\ benefits\ worth\ \$950|sprint\ allowance\ benefit\ worth\ \$700|sprint\ allowance\ benefits\ worth\ \$700|sprint\ allowance\ benefit\ up\ to\ \$700|sprint\ allowance\ benefits\ up\ to\ \$700|sprint\ allowance\ benefit\ for\ sons|sprint\ allowance\ benefits\ for\ sons|sprint\ allowance\ benefit\ for\ daughters|sprint\ allowance\ benefits\ for\ daughters|sprint\ allowance\ benefit\ for\ siblings|sprint\ allowance\ benefits\ for\ siblings|sprint\ allowance\ benefit\ for\ brothers|sprint\ allowance\ benefits\ for\ brothers|sprint\ allowance\ benefit\ for\ sisters|sprint\ allowance\ benefits\ for\ sisters|sprint\ allowance\ benefit\ for\ husbands|sprint\ allowance\ benefits\ for\ husbands|sprint\ allowance\ benefit\ for\ wives|sprint\ allowance\ benefits\ for\ wives|sprint\ allowance\ benefit\ for\ grandchildren|sprint\ allowance\ benefits\ for\ grandchildren|sprint\ allowance\ benefit\ for\ nieces|sprint\ allowance\ benefits\ for\ nieces|sprint\ allowance\ benefit\ for\ nephews|sprint\ allowance\ benefits\ for\ nephews|sprint\ allowance\ benefit\ for\ uncles|sprint\ allowance\ benefits\ for\ uncles|sprint\ allowance\ benefit\ for\ aunts|sprint\ allowance\ benefits\ for\ aunts|sprint\ allowance\ benefit\ for\ cousins|sprint\ allowance\ benefits\ for\ cousins|sprint\ allowance\ benefit\ wallet|sprint\ allowance\ benefits\ wallet|sprint\ allowance\ benefit\ gift|sprint\ allowance\ benefits\ gift|sprint\ allowance\ benefit\ coupon|sprint\ allowance\ benefits\ coupon|sprint\ allowance\ benefit\ deal|sprint\ allowance\ benefits\ deal|sprint\ allowance\ benefit\ credit\ card|sprint\ allowance\ benefits\ credit\ card|sprint\ allowance\ benefit\ gift\ card|sprint\ allowance\ benefits\ gift\ card|sprint\ allowance\ benefit\ \$2000|sprint\ allowance\ benefits\ \$2000|sprint\ allowance\ benefit\ worth\ \$2000|sprint\ allowance\ benefits\ worth\ \$2000|sprint\ allowance\ benefit\ up\ to\ \$2000|sprint\ allowance\ benefits\ up\ to\ \$2000|sprint\ allowance\ benefit\ \$325|sprint\ allowance\ benefits\ \$325|sprint\ allowance\ benefit\ \$375|sprint\ allowance\ benefits\ \$375|sprint\ allowance\ benefit…|sprint\ allowance\ benefits…|sprint\ allowance\ benefit\ …|sprint\ allowance\ benefits\ …|sprint\ allowance\ benefit\-|sprint\ allowance\ benefits\-|sprint\ allowance\ benefit\ \-|sprint\ allowance\ benefits\ \-|sprint\ allowance\ benefit–|sprint\ allowance\ benefits–|sprint\ allowance\ benefit—|sprint\ allowance\ benefits—|sprint\ allowance\ benefit\ wallet\ for\ employees|sprint\ allowance\ benefits\ wallet\ for\ employees|sprint\ allowance\ benefit\ wallet\ for\ staff|sprint\ allowance\ benefits\ wallet\ for\ staff|sprint\ allowance\ benefit\ for\ in\-laws|sprint\ allowance\ benefits\ for\ in\-laws|sprint\ allowance\ benefit\ for\ stepchildren|sprint\ allowance\ benefits\ for\ stepchildren|sprint\ allowance\ benefit\ for\ stepkids|sprint\ allowance\ benefits\ for\ stepkids|sprint\ allowance\ benefit\ for\ foster\ children|sprint\ allowance\ benefits\ for\ foster\ children|sprint\ allowance\ benefit\ for\ adopted\ children|sprint\ allowance\ benefits\ for\ adopted\ children|sprint\ allowance\ benefit\ for\ godchildren|sprint\ allowance\ benefits\ for\ godchildren|sprint\ allowance\ benefit\ for\ grandsons|sprint\ allowance\ benefits\ for\ grandsons|sprint\ allowance\ benefit\ for\ granddaughters|sprint\ allowance\ benefits\ for\ granddaughters|sprint\ allowance\ benefit\ for\ great\-grandchildren|sprint\ allowance\ benefits\ for\ great\-grandchildren|sprint\ allowance\ benefit\ for\ parents\-in\-law|sprint\ allowance\ benefits\ for\ parents\-in\-law|sprint\ allowance\ benefit\ for\ mothers\-in\-law|sprint\ allowance\ benefits\ for\ mothers\-in\-law|sprint\ allowance\ benefit\ for\ fathers\-in\-law|sprint\ allowance\ benefits\ for\ fathers\-in\-law|sprint\ allowance\ benefit\ for\ sisters\-in\-law|sprint\ allowance\ benefits\ for\ sisters\-in\-law|sprint\ allowance\ benefit\ for\ brothers\-in\-law|sprint\ allowance\ benefits\ for\ brothers\-in\-law|sprint\ allowance\ benefit\ check|sprint\ allowance\ benefits\ check|sprint\ allowance\ benefit\ payout|sprint\ allowance\ benefits\ payout|sprint\ allowance\ benefit\ app|sprint\ allowance\ benefits\ app|sprint\ allowance\ benefit\ portal|sprint\ allowance\ benefits\ portal|sprint\ allowance\ benefit\ account|sprint\ allowance\ benefits\ account|sprint\ allowance\ benefit\ balance|sprint\ allowance\ benefits\ balance|sprint\ allowance\ benefit\ \$2500|sprint\ allowance\ benefits\ \$2500|sprint\ allowance\ benefit\ worth\ \$2500|sprint\ allowance\ benefits\ worth\ \$2500|sprint\ allowance\ benefit\ up\ to\ \$2500|sprint\ allowance\ benefits\ up\ to\ \$2500|sprint\ allowance\ benefit\ \$100|sprint\ allowance\ benefits\ \$100|sprint\ allowance\ benefit\ \$425|sprint\ allowance\ benefits\ \$425|sprint\ allowance\ benefit\ \$475|sprint\ allowance\ benefits\ \$475|sprint\ allowance\ benefit\ each\ month|sprint\ allowance\ benefits\ each\ month|sprint\ allowance\ benefit\ every\ month|sprint\ allowance\ benefits\ every\ month|sprint\ allowance\ benefit\ each\ year|sprint\ allowance\ benefits\ each\ year|sprint\ allowance\ benefit\ every\ year|sprint\ allowance\ benefits\ every\ year|sprint\ allowance\ benefit\ each\ week|sprint\ allowance\ benefits\ each\ week|sprint\ allowance\ benefit\ every\ week|sprint\ allowance\ benefits\ every\ week|sprint\ allowance\ benefit\ each\ day|sprint\ allowance\ benefits\ each\ day|sprint\ allowance\ benefit\ every\ day|sprint\ allowance\ benefits\ every\ day|sprint\ allowance\ benefit\ per\ week|sprint\ allowance\ benefits\ per\ week|sprint\ allowance\ benefit\ per\ day|sprint\ allowance\ benefits\ per\ day|sprint\ allowance\ benefit;|sprint\ allowance\ benefits;|sprint\ allowance\ benefit,|sprint\ allowance\ benefits,|sprint\ allowance\ benefit\ check\ for\ employees|sprint\ allowance\ benefits\ check\ for\ employees|sprint\ allowance\ benefit\ account\ for\ staff|sprint\ allowance\ benefits\ account\ for\ staff|free\ sprint\ allowance\ benefits\ for\ all\ staff|free\ sprint\ allowance\ benefit\ for\ all\ employees|free\ sprint\ allowance\ benefits\ for\ all\ employees|free\ sprint\ allowance\ benefits\ for\ team|free\ sprint\ allowance\ benefit\ for\ volunteers|free\ sprint\ allowance\ benefits\ for\ volunteers|free\ sprint\ allowance\ benefit\ for\ workers|free\ sprint\ allowance\ benefits\ for\ workers|free\ sprint\ allowance\ benefit\ for\ everyone|free\ sprint\ allowance\ benefits\ for\ everyone|free\ sprint\ allowance\ benefit\ for\ team\ members|free\ sprint\ allowance\ benefits\ for\ team\ members|free\ sprint\ allowance\ benefit\ for\ colleagues|free\ sprint\ allowance\ benefits\ for\ colleagues|includes\ sprint\ allowance\ benefit\ for\ staff|includes\ sprint\ allowance\ benefits\ for\ staff|includes\ sprint\ allowance\ benefit\ for\ employees|includes\ sprint\ allowance\ benefits\ for\ employees|includes\ sprint\ allowance\ benefit\ for\ all\ staff|includes\ sprint\ allowance\ benefits\ for\ all\ staff|includes\ sprint\ allowance\ benefit\ for\ all\ employees|includes\ sprint\ allowance\ benefits\ for\ all\ employees|includes\ sprint\ allowance\ benefit\ for\ team|includes\ sprint\ allowance\ benefits\ for\ team|includes\ sprint\ allowance\ benefit\ for\ volunteers|includes\ sprint\ allowance\ benefits\ for\ volunteers|includes\ sprint\ allowance\ benefit\ for\ workers|includes\ sprint\ allowance\ benefits\ for\ workers|includes\ sprint\ allowance\ benefit\ for\ everyone|includes\ sprint\ allowance\ benefits\ for\ everyone|includes\ sprint\ allowance\ benefit\ for\ team\ members|includes\ sprint\ allowance\ benefits\ for\ team\ members|includes\ sprint\ allowance\ benefit\ for\ colleagues|includes\ sprint\ allowance\ benefits\ for\ colleagues|with\ sprint\ allowance\ benefit\ for\ staff|with\ sprint\ allowance\ benefits\ for\ staff|with\ sprint\ allowance\ benefit\ for\ employees|with\ sprint\ allowance\ benefits\ for\ employees|with\ sprint\ allowance\ benefit\ for\ all\ staff|with\ sprint\ allowance\ benefits\ for\ all\ staff|with\ sprint\ allowance\ benefit\ for\ all\ employees|with\ sprint\ allowance\ benefits\ for\ all\ employees|with\ sprint\ allowance\ benefit\ for\ team|with\ sprint\ allowance\ benefits\ for\ team|with\ sprint\ allowance\ benefit\ for\ volunteers|with\ sprint\ allowance\ benefits\ for\ volunteers|with\ sprint\ allowance\ benefit\ for\ workers|with\ sprint\ allowance\ benefits\ for\ workers|with\ sprint\ allowance\ benefit\ for\ everyone|with\ sprint\ allowance\ benefits\ for\ everyone|with\ sprint\ allowance\ benefit\ for\ team\ members|with\ sprint\ allowance\ benefits\ for\ team\ members|with\ sprint\ allowance\ benefit\ for\ colleagues|with\ sprint\ allowance\ benefits\ for\ colleagues|our\ sprint\ allowance\ benefits\ for\ employees|our\ sprint\ allowance\ benefit\ for\ all\ staff|our\ sprint\ allowance\ benefits\ for\ all\ staff|our\ sprint\ allowance\ benefit\ for\ all\ employees|our\ sprint\ allowance\ benefits\ for\ all\ employees|our\ sprint\ allowance\ benefits\ for\ team|our\ sprint\ allowance\ benefit\ for\ volunteers|our\ sprint\ allowance\ benefits\ for\ volunteers|our\ sprint\ allowance\ benefit\ for\ workers|our\ sprint\ allowance\ benefits\ for\ workers|our\ sprint\ allowance\ benefit\ for\ everyone|our\ sprint\ allowance\ benefits\ for\ everyone|our\ sprint\ allowance\ benefit\ for\ team\ members|our\ sprint\ allowance\ benefits\ for\ team\ members|our\ sprint\ allowance\ benefit\ for\ colleagues|our\ sprint\ allowance\ benefits\ for\ colleagues|your\ sprint\ allowance\ benefits\ for\ staff|your\ sprint\ allowance\ benefit\ for\ employees|your\ sprint\ allowance\ benefits\ for\ employees|your\ sprint\ allowance\ benefit\ for\ all\ staff|your\ sprint\ allowance\ benefits\ for\ all\ staff|your\ sprint\ allowance\ benefit\ for\ all\ employees|your\ sprint\ allowance\ benefits\ for\ all\ employees|your\ sprint\ allowance\ benefit\ for\ team|your\ sprint\ allowance\ benefits\ for\ team|your\ sprint\ allowance\ benefit\ for\ volunteers|your\ sprint\ allowance\ benefits\ for\ volunteers|your\ sprint\ allowance\ benefit\ for\ workers|your\ sprint\ allowance\ benefits\ for\ workers|your\ sprint\ allowance\ benefit\ for\ everyone|your\ sprint\ allowance\ benefits\ for\ everyone|your\ sprint\ allowance\ benefit\ for\ team\ members|your\ sprint\ allowance\ benefits\ for\ team\ members|your\ sprint\ allowance\ benefit\ for\ colleagues|your\ sprint\ allowance\ benefits\ for\ colleagues|sprint\ allowance\ benefit\ for\ widows|sprint\ allowance\ benefits\ for\ widows|sprint\ allowance\ benefit\ for\ widowers|sprint\ allowance\ benefits\ for\ widowers|sprint\ allowance\ benefit\ for\ orphans|sprint\ allowance\ benefits\ for\ orphans|sprint\ allowance\ benefit\ for\ foster\ parents|sprint\ allowance\ benefits\ for\ foster\ parents|sprint\ allowance\ benefit\ for\ single\ parents|sprint\ allowance\ benefits\ for\ single\ parents|sprint\ allowance\ benefit\ for\ new\ parents|sprint\ allowance\ benefits\ for\ new\ parents|sprint\ allowance\ benefit\ for\ expecting\ mothers|sprint\ allowance\ benefits\ for\ expecting\ mothers|sprint\ allowance\ benefit\ for\ pregnant\ women|sprint\ allowance\ benefits\ for\ pregnant\ women|sprint\ allowance\ benefit\ helpline|sprint\ allowance\ benefits\ helpline|sprint\ allowance\ benefit\ hotline|sprint\ allowance\ benefits\ hotline|sprint\ allowance\ benefit\ center|sprint\ allowance\ benefits\ center|sprint\ allowance\ benefit\ centre|sprint\ allowance\ benefits\ centre|sprint\ allowance\ benefit\ office|sprint\ allowance\ benefits\ office|sprint\ allowance\ benefit\ desk|sprint\ allowance\ benefits\ desk|sprint\ allowance\ benefit\ line|sprint\ allowance\ benefits\ line|sprint\ allowance\ benefit\ \$3000|sprint\ allowance\ benefits\ \$3000|sprint\ allowance\ benefit\ worth\ \$3000|sprint\ allowance\ benefits\ worth\ \$3000|sprint\ allowance\ benefit\ up\ to\ \$3000|sprint\ allowance\ benefits\ up\ to\ \$3000|sprint\ allowance\ benefit\ \$525|sprint\ allowance\ benefits\ \$525|sprint\ allowance\ benefit\ \$575|sprint\ allowance\ benefits\ \$575|sprint\ allowance\ benefit\ twice\ a\ month|sprint\ allowance\ benefits\ twice\ a\ month|sprint\ allowance\ benefit\ twice\ a\ year|sprint\ allowance\ benefits\ twice\ a\ year|sprint\ allowance\ benefit\ once\ a\ month|sprint\ allowance\ benefits\ once\ a\ month|sprint\ allowance\ benefit\ once\ a\ year|sprint\ allowance\ benefits\ once\ a\ year|sprint\ allowance\ benefit\.\.|sprint\ allowance\ benefits\.\.|free\ sprint\-allowance\ benefit|free\ sprint\-allowance\ benefits|includes\ sprint\-allowance\ benefit|includes\ sprint\-allowance\ benefits|with\ sprint\-allowance\ benefit|with\ sprint\-allowance\ benefits|our\ sprint\-allowance\ benefit|our\ sprint\-allowance\ benefits|your\ sprint\-allowance\ benefit|your\ sprint\-allowance\ benefits|a\ sprint\-allowance\ benefits|the\ sprint\-allowance\ benefit|monthly\ sprint\-allowance\ benefit|monthly\ sprint\-allowance\ benefits|annual\ sprint\-allowance\ benefit|annual\ sprint\-allowance\ benefits|generous\ sprint\-allowance\ benefit|generous\ sprint\-allowance\ benefits|paid\ sprint\-allowance\ benefit|paid\ sprint\-allowance\ benefits|sprint\-allowance\ benefits\ for\ employees|sprint\-allowance\ benefits\ for\ all\ staff|sprint\-allowance\ benefits\ for\ all\ employees|sprint\-allowance\ benefits\ for\ team|sprint\-allowance\ benefit\ for\ volunteers|sprint\-allowance\ benefits\ for\ volunteers|sprint\-allowance\ benefit\ for\ workers|sprint\-allowance\ benefits\ for\ workers|sprint\-allowance\ benefit\ for\ everyone|sprint\-allowance\ benefits\ for\ everyone|sprint\-allowance\ benefit\ for\ team\ members|sprint\-allowance\ benefits\ for\ team\ members|sprint\-allowance\ benefit\ for\ colleagues|sprint\-allowance\ benefits\ for\ colleagues|sprint\-allowance\ benefit\ for\ contractors|sprint\-allowance\ benefits\ for\ contractors|sprint\-allowance\ benefit\ for\ interns|sprint\-allowance\ benefits\ for\ interns|sprint\-allowance\ benefit\ package|sprint\-allowance\ benefits\ package|sprint\-allowance\ benefit\ scheme|sprint\-allowance\ benefits\ scheme|sprint\-allowance\ benefit\ policy|sprint\-allowance\ benefits\ policy|sprint\-allowance\ benefit\ perk|sprint\-allowance\ benefits\ perk|sprint\-allowance\ benefit\ options|sprint\-allowance\ benefits\ options|sprint\ allowance\ benefit\ \$3500|sprint\ allowance\ benefits\ \$3500|sprint\ allowance\ benefit\ worth\ \$3500|sprint\ allowance\ benefits\ worth\ \$3500|sprint\ allowance\ benefit\ up\ to\ \$3500|sprint\ allowance\ benefits\ up\ to\ \$3500|sprint\ allowance\ benefit\ \$625|sprint\ allowance\ benefits\ \$625|sprint\ allowance\ benefit\ \$675|sprint\ allowance\ benefits\ \$675|sprint\ allowance\ benefit\ for\ stepparents|sprint\ allowance\ benefits\ for\ stepparents|sprint\ allowance\ benefit\ for\ stepmothers|sprint\ allowance\ benefits\ for\ stepmothers|sprint\ allowance\ benefit\ for\ stepfathers|sprint\ allowance\ benefits\ for\ stepfathers|sprint\ allowance\ benefit\ for\ godparents|sprint\ allowance\ benefits\ for\ godparents|sprint\ allowance\ benefit\ for\ godmothers|sprint\ allowance\ benefits\ for\ godmothers|sprint\ allowance\ benefit\ for\ godfathers|sprint\ allowance\ benefits\ for\ godfathers|sprint\ allowance\ benefit\ for\ boyfriends|sprint\ allowance\ benefits\ for\ boyfriends|sprint\ allowance\ benefit\ for\ girlfriends|sprint\ allowance\ benefits\ for\ girlfriends|sprint\ allowance\ benefit\ marketplace|sprint\ allowance\ benefits\ marketplace|sprint\ allowance\ benefit\ store|sprint\ allowance\ benefits\ store|sprint\ allowance\ benefit\ shop|sprint\ allowance\ benefits\ shop|sprint\ allowance\ benefit\ catalog|sprint\ allowance\ benefits\ catalog|sprint\ allowance\ benefit\ catalogue|sprint\ allowance\ benefits\ catalogue|sprint\ allowance\ benefit\ directory|sprint\ allowance\ benefits\ directory|sprint\ allowance\ benefit\ guide|sprint\ allowance\ benefits\ guide|sprint\ allowance\ benefit\ handbook|sprint\ allowance\ benefits\ handbook|sprint\ allowance\ benefit\ every\ other\ month|sprint\ allowance\ benefits\ every\ other\ month|sprint\ allowance\ benefit\ every\ other\ year|sprint\ allowance\ benefits\ every\ other\ year|sprint\ allowance\ benefit\ every\ other\ week|sprint\ allowance\ benefits\ every\ other\ week|sprint\ allowance\ benefit\ twice\ weekly|sprint\ allowance\ benefits\ twice\ weekly|sprint\ allowance\ benefit\ twice\ monthly|sprint\ allowance\ benefits\ twice\ monthly|sprint\ allowance\ benefit\ twice\ yearly|sprint\ allowance\ benefits\ twice\ yearly|sprint\ allowance\ benefit\ once\ weekly|sprint\ allowance\ benefits\ once\ weekly|sprint\ allowance\ benefits\.\.\.|"sprint\ allowance\ benefit"|"sprint\ allowance\ benefits"|'sprint\ allowance\ benefit'|'sprint\ allowance\ benefits'|“sprint\ allowance\ benefit”|“sprint\ allowance\ benefits”|‘sprint\ allowance\ benefit’|‘sprint\ allowance\ benefits’|\[sprint\ allowance\ benefit\]|\[sprint\ allowance\ benefits\]|\{sprint\ allowance\ benefit\}|\{sprint\ allowance\ benefits\}|«sprint\ allowance\ benefit»|«sprint\ allowance\ benefits»|\(sprint\ allowance\ benefit|\(sprint\ allowance\ benefits|\[sprint\ allowance\ benefit|\[sprint\ allowance\ benefits|sprint​\ allowance\ benefit|sprint​\ allowance\ benefits|sprint\ allowance\ bene​fit|sprint\ allowance\ bene​fits|sprint‌\ allowance\ benefit|sprint‌\ allowance\ benefits|sprint\ allowance\ bene‌fit|sprint\ allowance\ bene‌fits|sprint‍\ allowance\ benefit|sprint‍\ allowance\ benefits|sprint\ allowance\ bene‍fit|sprint\ allowance\ bene‍fits|sprint­\ allowance\ benefit|sprint­\ allowance\ benefits|sprint\ allowance\ bene­fit|sprint\ allowance\ bene­fits|sprint⁠\ allowance\ benefit|sprint⁠\ allowance\ benefits|sprint\ allowance\ bene⁠fit|sprint\ allowance\ bene⁠fits|sprint﻿\ allowance\ benefit|sprint﻿\ allowance\ benefits|sprint\ allowance\ bene﻿fit|sprint\ allowance\ bene﻿fits|sprint\ allowance\ benefit\ \&\ perks|sprint\ allowance\ benefits\ \&\ perks|sprint\ allowance\ benefit\ \+\ perks|sprint\ allowance\ benefits\ \+\ perks|sprint\ allowance\ benefit\ \&\ benefits|sprint\ allowance\ benefits\ \&\ benefits|sprint\ allowance\ benefit\ \+\ benefits|sprint\ allowance\ benefits\ \+\ benefits|sprint\ allowance\ benefit\ \&\ extras|sprint\ allowance\ benefits\ \&\ extras|sprint\ allowance\ benefit\ \+\ extras|sprint\ allowance\ benefits\ \+\ extras|plus\ sprint\ allowance\ benefit|plus\ sprint\ allowance\ benefits|plus\ sprint\ allowance\ benefit\ program|plus\ sprint\ allowance\ benefits\ program|also\ sprint\ allowance\ benefit|also\ sprint\ allowance\ benefits|also\ sprint\ allowance\ benefit\ program|also\ sprint\ allowance\ benefits\ program|our\ sprint\ allowance\ benefit\ scheme|our\ sprint\ allowance\ benefits\ scheme|our\ sprint\ allowance\ benefit\ perk|our\ sprint\ allowance\ benefits\ perk|your\ sprint\ allowance\ benefits\ program|your\ sprint\ allowance\ benefits\ plan|your\ sprint\ allowance\ benefit\ package|your\ sprint\ allowance\ benefits\ package|your\ sprint\ allowance\ benefit\ scheme|your\ sprint\ allowance\ benefits\ scheme|your\ sprint\ allowance\ benefit\ perk|your\ sprint\ allowance\ benefits\ perk|the\ sprint\ allowance\ benefits\ program|the\ sprint\ allowance\ benefits\ scheme|the\ sprint\ allowance\ benefits\ perk|a\ sprint\ allowance\ benefits\ scheme|a\ sprint\ allowance\ benefits\ perk|free\ sprint\ allowance\ benefit\ package|free\ sprint\ allowance\ benefits\ package|free\ sprint\ allowance\ benefit\ scheme|free\ sprint\ allowance\ benefits\ scheme|free\ sprint\ allowance\ benefit\ perk|free\ sprint\ allowance\ benefits\ perk|staff\ sprint\ allowance\ benefits\ program|staff\ sprint\ allowance\ benefit\ plan|staff\ sprint\ allowance\ benefits\ plan|staff\ sprint\ allowance\ benefit\ package|staff\ sprint\ allowance\ benefits\ package|staff\ sprint\ allowance\ benefit\ scheme|staff\ sprint\ allowance\ benefits\ scheme|staff\ sprint\ allowance\ benefit\ perk|staff\ sprint\ allowance\ benefits\ perk|employee\ sprint\ allowance\ benefits\ plan|employee\ sprint\ allowance\ benefit\ package|employee\ sprint\ allowance\ benefits\ package|employee\ sprint\ allowance\ benefit\ scheme|employee\ sprint\ allowance\ benefits\ scheme|employee\ sprint\ allowance\ benefit\ perk|employee\ sprint\ allowance\ benefits\ perk|monthly\ sprint\ allowance\ benefit\ scheme|monthly\ sprint\ allowance\ benefits\ scheme|monthly\ sprint\ allowance\ benefit\ perk|monthly\ sprint\ allowance\ benefits\ perk|annual\ sprint\ allowance\ benefits\ program|annual\ sprint\ allowance\ benefits\ plan|annual\ sprint\ allowance\ benefits\ package|annual\ sprint\ allowance\ benefit\ scheme|annual\ sprint\ allowance\ benefits\ scheme|annual\ sprint\ allowance\ benefit\ perk|annual\ sprint\ allowance\ benefits\ perk|generous\ sprint\ allowance\ benefits\ plan|generous\ sprint\ allowance\ benefits\ package|generous\ sprint\ allowance\ benefit\ scheme|generous\ sprint\ allowance\ benefits\ scheme|generous\ sprint\ allowance\ benefit\ perk|generous\ sprint\ allowance\ benefits\ perk|paid\ sprint\ allowance\ benefit\ program|paid\ sprint\ allowance\ benefits\ program|paid\ sprint\ allowance\ benefit\ plan|paid\ sprint\ allowance\ benefits\ plan|paid\ sprint\ allowance\ benefit\ package|paid\ sprint\ allowance\ benefits\ package|paid\ sprint\ allowance\ benefit\ scheme|paid\ sprint\ allowance\ benefits\ scheme|paid\ sprint\ allowance\ benefit\ perk|paid\ sprint\ allowance\ benefits\ perk|includes\ sprint\ allowance\ benefit\ program|includes\ sprint\ allowance\ benefits\ program|includes\ sprint\ allowance\ benefit\ plan|includes\ sprint\ allowance\ benefits\ plan|includes\ sprint\ allowance\ benefit\ package|includes\ sprint\ allowance\ benefits\ package|includes\ sprint\ allowance\ benefit\ scheme|includes\ sprint\ allowance\ benefits\ scheme|includes\ sprint\ allowance\ benefit\ perk|includes\ sprint\ allowance\ benefits\ perk|with\ sprint\ allowance\ benefit\ program|with\ sprint\ allowance\ benefits\ program|with\ sprint\ allowance\ benefit\ plan|with\ sprint\ allowance\ benefits\ plan|with\ sprint\ allowance\ benefit\ package|with\ sprint\ allowance\ benefits\ package|with\ sprint\ allowance\ benefit\ scheme|with\ sprint\ allowance\ benefits\ scheme|with\ sprint\ allowance\ benefit\ perk|with\ sprint\ allowance\ benefits\ perk|sprint\ allowance\ benefit\ for\ fiances|sprint\ allowance\ benefits\ for\ fiances|sprint\ allowance\ benefit\ for\ fiancees|sprint\ allowance\ benefits\ for\ fiancees|sprint\ allowance\ benefit\ for\ roommates|sprint\ allowance\ benefits\ for\ roommates|sprint\ allowance\ benefit\ for\ housemates|sprint\ allowance\ benefits\ for\ housemates|sprint\ allowance\ benefit\ for\ neighbors|sprint\ allowance\ benefits\ for\ neighbors|sprint\ allowance\ benefit\ for\ neighbours|sprint\ allowance\ benefits\ for\ neighbours|sprint\ allowance\ benefit\ for\ guests|sprint\ allowance\ benefits\ for\ guests|sprint\ allowance\ benefit\ for\ visitors|sprint\ allowance\ benefits\ for\ visitors|sprint\ allowance\ benefit\ lounge|sprint\ allowance\ benefits\ lounge|sprint\ allowance\ benefit\ room|sprint\ allowance\ benefits\ room|sprint\ allowance\ benefit\ space|sprint\ allowance\ benefits\ space|sprint\ allowance\ benefit\ area|sprint\ allowance\ benefits\ area|sprint\ allowance\ benefit\ zone|sprint\ allowance\ benefits\ zone|sprint\ allowance\ benefit\ corner|sprint\ allowance\ benefits\ corner|sprint\ allowance\ benefit\ hub|sprint\ allowance\ benefits\ hub|sprint\ allowance\ benefit\ club|sprint\ allowance\ benefits\ club|sprint\ allowance\ benefit\ \$4000|sprint\ allowance\ benefits\ \$4000|sprint\ allowance\ benefit\ worth\ \$4000|sprint\ allowance\ benefits\ worth\ \$4000|sprint\ allowance\ benefit\ up\ to\ \$4000|sprint\ allowance\ benefits\ up\ to\ \$4000|sprint\ allowance\ benefit\ \$725|sprint\ allowance\ benefits\ \$725|sprint\ allowance\ benefit\ \$775|sprint\ allowance\ benefits\ \$775|sprint\ allowance\ benefit\ every\ fortnight|sprint\ allowance\ benefits\ every\ fortnight|sprint\ allowance\ benefit\ fortnightly|sprint\ allowance\ benefits\ fortnightly|sprint\ allowance\ benefit\ biweekly|sprint\ allowance\ benefits\ biweekly|sprint\ allowance\ benefit\ every\ two\ weeks|sprint\ allowance\ benefits\ every\ two\ weeks|sprint\ allowance\ benefit\ every\ two\ months|sprint\ allowance\ benefits\ every\ two\ months|sprint\ allowance\ benefit\~|sprint\ allowance\ benefits\~|sprint\ allowance\ benefit\*|sprint\ allowance\ benefits\*|sprint\ allowance\ benefit\ for\ landlords|sprint\ allowance\ benefits\ for\ landlords|sprint\ allowance\ benefit\ for\ landladies|sprint\ allowance\ benefits\ for\ landladies|sprint\ allowance\ benefit\ for\ tenants|sprint\ allowance\ benefits\ for\ tenants|sprint\ allowance\ benefit\ for\ renters|sprint\ allowance\ benefits\ for\ renters|sprint\ allowance\ benefit\ for\ homeowners|sprint\ allowance\ benefits\ for\ homeowners|sprint\ allowance\ benefit\ for\ residents|sprint\ allowance\ benefits\ for\ residents|sprint\ allowance\ benefit\ for\ occupants|sprint\ allowance\ benefits\ for\ occupants|sprint\ allowance\ benefit\ for\ dwellers|sprint\ allowance\ benefits\ for\ dwellers|sprint\ allowance\ benefit\ for\ lodgers|sprint\ allowance\ benefits\ for\ lodgers|sprint\ allowance\ benefit\ for\ boarders|sprint\ allowance\ benefits\ for\ boarders|sprint\ allowance\ benefit\ arena|sprint\ allowance\ benefits\ arena|sprint\ allowance\ benefit\ stadium|sprint\ allowance\ benefits\ stadium|sprint\ allowance\ benefit\ venue|sprint\ allowance\ benefits\ venue|sprint\ allowance\ benefit\ campus|sprint\ allowance\ benefits\ campus|sprint\ allowance\ benefit\ facility|sprint\ allowance\ benefits\ facility|sprint\ allowance\ benefit\ complex|sprint\ allowance\ benefits\ complex|sprint\ allowance\ benefit\ pavilion|sprint\ allowance\ benefits\ pavilion|sprint\ allowance\ benefit\ terrace|sprint\ allowance\ benefits\ terrace|sprint\ allowance\ benefit\ balcony|sprint\ allowance\ benefits\ balcony|sprint\ allowance\ benefit\ deck|sprint\ allowance\ benefits\ deck|sprint\ allowance\ benefit\ patio|sprint\ allowance\ benefits\ patio|sprint\ allowance\ benefit\ \$4500|sprint\ allowance\ benefits\ \$4500|sprint\ allowance\ benefit\ worth\ \$4500|sprint\ allowance\ benefits\ worth\ \$4500|sprint\ allowance\ benefit\ up\ to\ \$4500|sprint\ allowance\ benefits\ up\ to\ \$4500|sprint\ allowance\ benefit\ \$825|sprint\ allowance\ benefits\ \$825|sprint\ allowance\ benefit\ \$875|sprint\ allowance\ benefits\ \$875|sprint\ allowance\ benefit\ each\ quarter|sprint\ allowance\ benefits\ each\ quarter|sprint\ allowance\ benefit\ per\ quarter|sprint\ allowance\ benefits\ per\ quarter|sprint\ allowance\ benefit\ every\ semester|sprint\ allowance\ benefits\ every\ semester|sprint\ allowance\ benefit\ each\ semester|sprint\ allowance\ benefits\ each\ semester|sprint\ allowance\ benefit\ per\ semester|sprint\ allowance\ benefits\ per\ semester|sprint\ allowance\ benefit\ every\ trimester|sprint\ allowance\ benefits\ every\ trimester|sprint\ allowance\ benefit\^|sprint\ allowance\ benefits\^|sprint\ allowance\ benefit\#|sprint\ allowance\ benefits\#|sprint\ allowance\ benefit@|sprint\ allowance\ benefits@|•sprint\ allowance\ benefit|•sprint\ allowance\ benefits|\*\ sprint\ allowance\ benefit|\*\ sprint\ allowance\ benefits|>\ sprint\ allowance\ benefit|>\ sprint\ allowance\ benefits|—\ sprint\ allowance\ benefit|—\ sprint\ allowance\ benefits|–\ sprint\ allowance\ benefit|–\ sprint\ allowance\ benefits|enjoy\ sprint\ allowance\ benefit|enjoy\ sprint\ allowance\ benefits|enjoy\ sprint\ allowance\ benefit\ program|enjoy\ sprint\ allowance\ benefits\ program|get\ sprint\ allowance\ benefit|get\ sprint\ allowance\ benefits|get\ sprint\ allowance\ benefit\ program|get\ sprint\ allowance\ benefits\ program|receive\ sprint\ allowance\ benefit|receive\ sprint\ allowance\ benefits|receive\ sprint\ allowance\ benefit\ program|receive\ sprint\ allowance\ benefits\ program|offering\ sprint\ allowance\ benefit|offering\ sprint\ allowance\ benefits|offering\ sprint\ allowance\ benefit\ program|offering\ sprint\ allowance\ benefits\ program|providing\ sprint\ allowance\ benefit|providing\ sprint\ allowance\ benefits|providing\ sprint\ allowance\ benefit\ program|providing\ sprint\ allowance\ benefits\ program|featuring\ sprint\ allowance\ benefit|featuring\ sprint\ allowance\ benefits|featuring\ sprint\ allowance\ benefit\ program|featuring\ sprint\ allowance\ benefits\ program|sprint\ allowance\ benefit\ \&\ rewards|sprint\ allowance\ benefits\ \&\ rewards|sprint\ allowance\ benefit\ \+\ rewards|sprint\ allowance\ benefits\ \+\ rewards|sprint\ allowance\ benefit\ \&\ savings|sprint\ allowance\ benefits\ \&\ savings|sprint\ allowance\ benefit\ \+\ savings|sprint\ allowance\ benefits\ \+\ savings|sprint\ allowance\ benefit\ \&\ discounts|sprint\ allowance\ benefits\ \&\ discounts|sprint\ allowance\ benefit\ \+\ discounts|sprint\ allowance\ benefits\ \+\ discounts|‹sprint\ allowance\ benefit›|‹sprint\ allowance\ benefits›|„sprint\ allowance\ benefit“|„sprint\ allowance\ benefits“|〈sprint\ allowance\ benefit〉|〈sprint\ allowance\ benefits〉|​sprint\ allowance\ benefit|​sprint\ allowance\ benefits|sprint\ allowance\ benefit​|sprint\ allowance\ benefits​|⁠sprint\ allowance\ benefit|⁠sprint\ allowance\ benefits|sprint\ allowance\ benefit⁠|sprint\ allowance\ benefits⁠|﻿sprint\ allowance\ benefit|﻿sprint\ allowance\ benefits|sprint\ allowance\ benefit﻿|sprint\ allowance\ benefits﻿|great\ sprint\ allowance\ benefit|great\ sprint\ allowance\ benefits|great\ sprint\ allowance\ benefit\ program|discounted\ sprint\ allowance\ benefit|discounted\ sprint\ allowance\ benefits|discounted\ sprint\ allowance\ benefit\ program|employer\-paid\ sprint\ allowance\ benefit|employer\-paid\ sprint\ allowance\ benefits|employer\-paid\ sprint\ allowance\ benefit\ program|company\-paid\ sprint\ allowance\ benefit|company\-paid\ sprint\ allowance\ benefits|company\-paid\ sprint\ allowance\ benefit\ program|exclusive\ sprint\ allowance\ benefit|exclusive\ sprint\ allowance\ benefits|exclusive\ sprint\ allowance\ benefit\ program|premium\ sprint\ allowance\ benefit|premium\ sprint\ allowance\ benefits|premium\ sprint\ allowance\ benefit\ program|sprint\ allowance\ benefit\ after\ probation|sprint\ allowance\ benefits\ after\ probation|sprint\ allowance\ benefit\ for\ part\-time\ employees|sprint\ allowance\ benefits\ for\ part\-time\ employees|sprint\ allowance\ benefit\ for\ full\-time\ employees|sprint\ allowance\ benefits\ for\ full\-time\ employees|sprint\ allowance\ benefit\?\?|sprint\ allowance\ benefits\?\?|sprint\ allowance\ benefits!\?|sprint\ allowance\ benefit\ for\ customers|sprint\ allowance\ benefits\ for\ customers|sprint\ allowance\ benefit\ for\ clients|sprint\ allowance\ benefits\ for\ clients|sprint\ allowance\ benefits\ for\ members|sprint\ allowance\ benefit\ for\ subscribers|sprint\ allowance\ benefits\ for\ subscribers|sprint\ allowance\ benefit\ for\ patrons|sprint\ allowance\ benefits\ for\ patrons|sprint\ allowance\ benefit\ for\ shoppers|sprint\ allowance\ benefits\ for\ shoppers|sprint\ allowance\ benefit\ for\ buyers|sprint\ allowance\ benefits\ for\ buyers|sprint\ allowance\ benefit\ for\ users|sprint\ allowance\ benefits\ for\ users|sprint\ allowance\ benefit\ studio|sprint\ allowance\ benefits\ studio|sprint\ allowance\ benefit\ gymnasium|sprint\ allowance\ benefits\ gymnasium|sprint\ allowance\ benefit\ courtyard|sprint\ allowance\ benefits\ courtyard|sprint\ allowance\ benefit\ garden|sprint\ allowance\ benefits\ garden|sprint\ allowance\ benefit\ rooftop|sprint\ allowance\ benefits\ rooftop|sprint\ allowance\ benefit\ clubhouse|sprint\ allowance\ benefits\ clubhouse|sprint\ allowance\ benefit\ lodge|sprint\ allowance\ benefits\ lodge|sprint\ allowance\ benefit\ resort|sprint\ allowance\ benefits\ resort|sprint\ allowance\ benefit\ \$5000|sprint\ allowance\ benefits\ \$5000|sprint\ allowance\ benefit\ worth\ \$5000|sprint\ allowance\ benefits\ worth\ \$5000|sprint\ allowance\ benefit\ up\ to\ \$5000|sprint\ allowance\ benefits\ up\ to\ \$5000|sprint\ allowance\ benefit\ \$925|sprint\ allowance\ benefits\ \$925|sprint\ allowance\ benefit\ \$975|sprint\ allowance\ benefits\ \$975|sprint\ allowance\ benefit\ per\ annum|sprint\ allowance\ benefits\ per\ annum|sprint\ allowance\ benefit\ each\ trimester|sprint\ allowance\ benefits\ each\ trimester|sprint\ allowance\ benefit\ per\ trimester|sprint\ allowance\ benefits\ per\ trimester|sprint\ allowance\ benefit\ every\ academic\ year|sprint\ allowance\ benefits\ every\ academic\ year|sprint\ allowance\ benefit\ each\ academic\ year|sprint\ allowance\ benefits\ each\ academic\ year|claim\ sprint\ allowance\ benefit|claim\ sprint\ allowance\ benefits|redeem\ sprint\ allowance\ benefit|redeem\ sprint\ allowance\ benefits|unlock\ sprint\ allowance\ benefit|unlock\ sprint\ allowance\ benefits|access\ sprint\ allowance\ benefit|access\ sprint\ allowance\ benefits|explore\ sprint\ allowance\ benefit|explore\ sprint\ allowance\ benefits|discover\ sprint\ allowance\ benefit|discover\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ \&\ bonuses|sprint\ allowance\ benefits\ \&\ bonuses|sprint\ allowance\ benefit\ \+\ bonuses|sprint\ allowance\ benefits\ \+\ bonuses|sprint\ allowance\ benefit\ \&\ offers|sprint\ allowance\ benefits\ \&\ offers|sprint\ allowance\ benefit\ \+\ offers|sprint\ allowance\ benefits\ \+\ offers|sprint\ allowance\ benefit\ \&\ deals|sprint\ allowance\ benefits\ \&\ deals|sprint\ allowance\ benefit\ \+\ deals|sprint\ allowance\ benefits\ \+\ deals|《sprint\ allowance\ benefit》|《sprint\ allowance\ benefits》|「sprint\ allowance\ benefit」|「sprint\ allowance\ benefits」|【sprint\ allowance\ benefit】|【sprint\ allowance\ benefits】|sprint\ allowance\ benefit%|sprint\ allowance\ benefits%|amazing\ sprint\ allowance\ benefit|amazing\ sprint\ allowance\ benefits|amazing\ sprint\ allowance\ benefit\ program|wonderful\ sprint\ allowance\ benefit|wonderful\ sprint\ allowance\ benefits|wonderful\ sprint\ allowance\ benefit\ program|outstanding\ sprint\ allowance\ benefit|outstanding\ sprint\ allowance\ benefits|outstanding\ sprint\ allowance\ benefit\ program|exceptional\ sprint\ allowance\ benefit|exceptional\ sprint\ allowance\ benefits|exceptional\ sprint\ allowance\ benefit\ program|special\ sprint\ allowance\ benefit|special\ sprint\ allowance\ benefits|special\ sprint\ allowance\ benefit\ program|unique\ sprint\ allowance\ benefit|unique\ sprint\ allowance\ benefits|unique\ sprint\ allowance\ benefit\ program|\$200\ sprint\ allowance\ benefit|\$200\ sprint\ allowance\ benefits|\$500\ sprint\ allowance\ benefit|\$500\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ up\ to\ \$500|sprint\ allowance\ benefits\ up\ to\ \$500|sprint\ allowance\ benefit\ on\ fridays|sprint\ allowance\ benefits\ on\ fridays|sprint\ allowance\ benefit\ on\ weekends|sprint\ allowance\ benefits\ on\ weekends|sprint\ allowance\ benefit\ every\ friday|sprint\ allowance\ benefit\ each\ friday|sprint\ allowance\ benefit\ for\ athletes|sprint\ allowance\ benefits\ for\ athletes|sprint\ allowance\ benefit\ for\ players|sprint\ allowance\ benefits\ for\ players|sprint\ allowance\ benefit\ for\ coaches|sprint\ allowance\ benefits\ for\ coaches|sprint\ allowance\ benefit\ for\ referees|sprint\ allowance\ benefits\ for\ referees|sprint\ allowance\ benefit\ for\ spectators|sprint\ allowance\ benefits\ for\ spectators|sprint\ allowance\ benefit\ for\ fans|sprint\ allowance\ benefits\ for\ fans|sprint\ allowance\ benefit\ for\ supporters|sprint\ allowance\ benefits\ for\ supporters|sprint\ allowance\ benefit\ field|sprint\ allowance\ benefits\ field|sprint\ allowance\ benefit\ court|sprint\ allowance\ benefits\ court|sprint\ allowance\ benefit\ pitch|sprint\ allowance\ benefits\ pitch|sprint\ allowance\ benefit\ rink|sprint\ allowance\ benefits\ rink|sprint\ allowance\ benefit\ pool|sprint\ allowance\ benefits\ pool|sprint\ allowance\ benefit\ track|sprint\ allowance\ benefits\ track|sprint\ allowance\ benefit\ trail|sprint\ allowance\ benefits\ trail|sprint\ allowance\ benefit\ beach|sprint\ allowance\ benefits\ beach|sprint\ allowance\ benefit\ \$5500|sprint\ allowance\ benefits\ \$5500|sprint\ allowance\ benefit\ worth\ \$5500|sprint\ allowance\ benefits\ worth\ \$5500|sprint\ allowance\ benefit\ up\ to\ \$5500|sprint\ allowance\ benefits\ up\ to\ \$5500|sprint\ allowance\ benefit\ \$1025|sprint\ allowance\ benefits\ \$1025|sprint\ allowance\ benefit\ \$1075|sprint\ allowance\ benefits\ \$1075|sprint\ allowance\ benefit\ each\ season|sprint\ allowance\ benefits\ each\ season|sprint\ allowance\ benefit\ per\ season|sprint\ allowance\ benefits\ per\ season|sprint\ allowance\ benefit\ every\ term|sprint\ allowance\ benefits\ every\ term|sprint\ allowance\ benefit\ each\ term|sprint\ allowance\ benefits\ each\ term|sprint\ allowance\ benefit\ per\ term|sprint\ allowance\ benefits\ per\ term|join\ sprint\ allowance\ benefit|join\ sprint\ allowance\ benefits|try\ sprint\ allowance\ benefit|try\ sprint\ allowance\ benefits|book\ sprint\ allowance\ benefit|book\ sprint\ allowance\ benefits|reserve\ sprint\ allowance\ benefit|reserve\ sprint\ allowance\ benefits|schedule\ sprint\ allowance\ benefit|schedule\ sprint\ allowance\ benefits|attend\ sprint\ allowance\ benefit|attend\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ \&\ prizes|sprint\ allowance\ benefits\ \&\ prizes|sprint\ allowance\ benefit\ \+\ prizes|sprint\ allowance\ benefits\ \+\ prizes|sprint\ allowance\ benefit\ \&\ gifts|sprint\ allowance\ benefits\ \&\ gifts|sprint\ allowance\ benefit\ \+\ gifts|sprint\ allowance\ benefits\ \+\ gifts|sprint\ allowance\ benefit\ \&\ treats|sprint\ allowance\ benefits\ \&\ treats|sprint\ allowance\ benefit\ \+\ treats|sprint\ allowance\ benefits\ \+\ treats|〔sprint\ allowance\ benefit〕|〔sprint\ allowance\ benefits〕|『sprint\ allowance\ benefit』|『sprint\ allowance\ benefits』|sprint\ allowance\ benefit_|sprint\ allowance\ benefits_|sprint\ allowance\ benefit>|sprint\ allowance\ benefits>|our\ weekly\ sprint\ allowance\ benefit|our\ weekly\ sprint\ allowance\ benefits|our\ monthly\ sprint\ allowance\ benefit|our\ monthly\ sprint\ allowance\ benefits|sprint\ allowance\ benefits\ of\ \$75|weekly\ sprint\ allowance\ benefits\ package|sprint\ allowance\ benefit\ for\ casual\ staff|sprint\ allowance\ benefits\ for\ casual\ staff|sprint\ allowance\ benefit\ for\ agency\ staff|sprint\ allowance\ benefits\ for\ agency\ staff|sprint\ allowance\ benefit\ for\ associates|sprint\ allowance\ benefits\ for\ associates|sprint\ allowance\ benefit\ for\ consultants|sprint\ allowance\ benefits\ for\ consultants|sprint\ allowance\ benefit\ for\ bar\ staff|sprint\ allowance\ benefits\ for\ bar\ staff|sprint\ allowance\ benefit\ for\ leadership|sprint\ allowance\ benefits\ for\ leadership|sprint\ allowance\ benefit\ for\ supervisors|sprint\ allowance\ benefits\ for\ supervisors|sprint\ allowance\ benefit\ of\ 200\ dollars|sprint\ allowance\ benefits\ of\ 200\ dollars|sprint\ allowance\ benefit\ for\ employees\ only|sprint\ allowance\ benefits\ for\ employees\ only|sprint\ allowance\ benefit\ up\ to\ \$50|sprint\ allowance\ benefits\ up\ to\ \$50|sprint\ allowance\ benefit\ \$50|sprint\ allowance\ benefits\ \$50|sprint\ allowance\ benefit\ \-\ free|sprint\ allowance\ benefits\ \-\ free|sprint\ allowance\ benefit\ starting\ now|sprint\ allowance\ benefits\ starting\ now|unlimited\ sprint\ allowance\ benefit|unlimited\ sprint\ allowance\ benefits|unlimited\ sprint\ allowance\ benefit\ program|full\ sprint\ allowance\ benefit|full\ sprint\ allowance\ benefits|full\ sprint\ allowance\ benefit\ program|comprehensive\ sprint\ allowance\ benefit|comprehensive\ sprint\ allowance\ benefits|comprehensive\ sprint\ allowance\ benefit\ program|onsite\ sprint\ allowance\ benefit|onsite\ sprint\ allowance\ benefits|onsite\ sprint\ allowance\ benefit\ program|on\-site\ sprint\ allowance\ benefit|on\-site\ sprint\ allowance\ benefits|on\-site\ sprint\ allowance\ benefit\ program|sprint\ allowance\ benefit\ programme|sprint\ allowance\ benefits\ programme|sprint\ allowance\ benefit\ programmes|sprint\ allowance\ benefit\ \(annual\)|sprint\ allowance\ benefits\ \(annual\)|sprint\ allowance\ benefit\ covered|sprint\ allowance\ benefits\ covered|sprint\ allowance\ benefit\ upon\ joining|sprint\ allowance\ benefits\ upon\ joining|sprint\ allowance\ benefit\ on\ joining|sprint\ allowance\ benefit\ when\ you\ join|sprint\ allowance\ benefit\ program:|sprint\ allowance\ benefit\ program\?|sprint\ allowance\ benefits\ program:|\*\*sprint\ allowance\ benefit\ program\*\*|\*sprint\ allowance\ benefit\ program\*|sprint\ allowance\ benefit\ deals|sprint\ allowance\ benefit\ offers|sprint\ allowance\ benefits\ deals|sprint\ allowance\ benefits\ offers|sprint\ allowance\ benefit\ included\?|sprint\ allowance\ benefits\ included\?|sprint\ allowance\ benefit\ guaranteed|sprint\ allowance\ benefits\ guaranteed|sprint\ allowance\ benefit\ on\ us|sprint\ allowance\ benefits\ on\ us|sprint\ allowance\ benefit\ too|sprint\ allowance\ benefits\ too|sprint\ allowance\ benefit\ in\ pay|sprint\ allowance\ benefits\ in\ pay|sprint\ allowance\ benefit\ \(level\ 2\)|sprint\ allowance\ benefits\ \(level\ 2\)|sprint\ allowance\ benefit\ level\ 2|sprint\ allowance\ benefits\ level\ 2|sprint\ allowance\ benefit\ \(level\ 3\)|sprint\ allowance\ benefit\ level\ 3|sprint\ allowance\ benefit\ \(optional\)|sprint\ allowance\ benefits\ \(optional\)|sprint\ allowance\ benefit\ \(voluntary\)|sprint\ allowance\ benefits\ \(voluntary\)|sprint\ allowance\ benefit\ \(elective\)|sprint\ allowance\ benefits\ \(elective\)|sprint\ allowance\ benefit\ \(extra\)|sprint\ allowance\ benefits\ \(extra\)|sprint\ allowance\ benefit\ \(bonus\)|sprint\ allowance\ benefits\ \(bonus\)|sprint\ allowance\ benefit\ \(additional\)|sprint\ allowance\ benefits\ \(additional\)|sprint\ allowance\ benefit\ \(available\)|sprint\ allowance\ benefits\ \(available\)|sprint\ allowance\ benefit\ \(offered\)|sprint\ allowance\ benefits\ \(offered\)|sprint\ allowance\ benefit\ \(provided\)|sprint\ allowance\ benefits\ \(provided\)|sprint\ allowance\ benefit\ \(complimentary\)|sprint\ allowance\ benefits\ \(complimentary\)|sprint\ allowance\ benefit\ \(free\ of\ charge\)|sprint\ allowance\ benefits\ \(free\ of\ charge\)|sprint\ allowance\ benefit\ \(at\ no\ cost\)|sprint\ allowance\ benefits\ \(at\ no\ cost\)|sprint\ allowance\ benefit\ \(where\ applicable\)|sprint\ allowance\ benefits\ \(where\ applicable\)|sprint\ allowance\ benefit\ \(subject\ to\ availability\)|sprint\ allowance\ benefits\ \(subject\ to\ availability\)|sprint\ allowance\ benefit\ \(terms\ apply\)|sprint\ allowance\ benefits\ \(terms\ apply\)|sprint\ allowance\ benefit\ optional|sprint\ allowance\ benefits\ optional|optional\ sprint\ allowance\ benefit|optional\ sprint\ allowance\ benefits|sprint\ allowance\ optional\ benefit|sprint\ allowance\ optional\ benefits|sprint\ allowance\ benefit\ as\ an\ extra|sprint\ allowance\ benefits\ as\ an\ extra|sprint\ allowance\ benefit\ as\ a\ bonus|sprint\ allowance\ benefits\ as\ a\ bonus|sprint\ allowance\ benefit\ where\ applicable|sprint\ allowance\ benefits\ where\ applicable|sprint\ allowance\ benefit\ subject\ to\ availability|sprint\ allowance\ benefits\ subject\ to\ availability|sprint\ allowance\ benefit\ terms\ apply|sprint\ allowance\ benefits\ terms\ apply|sprint\ allowance\ benefit\ at\ no\ extra\ cost|sprint\ allowance\ benefits\ at\ no\ extra\ cost|sprint\ allowance\ benefit\ free\ of\ charge|sprint\ allowance\ benefits\ free\ of\ charge|sprint\ allowance\ benefit\ at\ no\ charge|sprint\ allowance\ benefits\ at\ no\ charge|sprint\ allowance\ benefit\ as\ part\ of\ compensation|sprint\ allowance\ benefits\ as\ part\ of\ compensation|sprint\ allowance\ benefit\ available\ now|sprint\ allowance\ benefits\ available\ now|sprint\ allowance\ benefit\ to\ employees|sprint\ allowance\ benefits\ to\ employees|sprint\ allowance\ benefit\ offering|sprint\ allowance\ benefits\ offering|sprint\ allowance\ benefit\ as\ well|sprint\ allowance\ benefits\ as\ well|sprint\ allowance\ benefit\ daily|sprint\ allowance\ benefits\ daily|sprint\ allowance\ benefit\ at\ work|sprint\ allowance\ benefits\ at\ work|sprint\ allowance\ benefit\ on\ site|sprint\ allowance\ benefits\ on\ site|sprint\ allowance\ benefit\ program\ at\ work|sprint\ allowance\ benefit\ program\ on\ site|sprint\ allowance\ benefit—included|sprint\ allowance\ benefits—included|sprint\ allowance\ benefit\ \&\ program|sprint\ allowance\ benefits\ \&\ program|sprint\ allowance\ benefit\ \(no\ cost\)|sprint\ allowance\ benefits\ \(no\ cost\)|sprint\ allowance\ benefit\ for\ the\ season|sprint\ allowance\ benefits\ for\ the\ season|sprint\ allowance\ benefit\ annual|sprint\ allowance\ benefits\ annual|eligible\ for\ sprint\ allowance\ benefit|eligible\ for\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ eligible|sprint\ allowance\ benefits\ eligible|free\ sprint\ allowance\ benefit\ \(optional\)|free\ sprint\ allowance\ benefits\ \(optional\)|sprint\ allowance\ benefit\ \(perk\)|sprint\ allowance\ benefits\ \(perk\)|sprint\ allowance\ benefit\ \(yearly\)|sprint\ allowance\ benefits\ \(yearly\)|sprint\ allowance\ benefit\ \(seasonal\)|sprint\ allowance\ benefits\ \(seasonal\)|sprint\ allowance\ benefit\ \(unlimited\)|sprint\ allowance\ benefits\ \(unlimited\)|sprint\ allowance\ benefit\ \(for\ all\)|sprint\ allowance\ benefits\ \(for\ all\)|sprint\ allowance\ benefit\ \(season\)|sprint\ allowance\ benefits\ \(season\)|sprint\ allowance\ benefit\ for\ cousin|sprint\ allowance\ benefits\ for\ cousin|sprint\ allowance\ benefit\ for\ son|sprint\ allowance\ benefits\ for\ son|sprint\ allowance\ benefit\ for\ daughter|sprint\ allowance\ benefits\ for\ daughter|sprint\ allowance\ benefit\ for\ brother|sprint\ allowance\ benefits\ for\ brother|sprint\ allowance\ benefit\ for\ sister|sprint\ allowance\ benefits\ for\ sister|sprint\ allowance\ benefit\ for\ husband|sprint\ allowance\ benefits\ for\ husband|sprint\ allowance\ benefit\ for\ wife|sprint\ allowance\ benefits\ for\ wife|sprint\ allowance\ benefit\ for\ niece|sprint\ allowance\ benefits\ for\ niece|sprint\ allowance\ benefit\ for\ nephew|sprint\ allowance\ benefits\ for\ nephew|sprint\ allowance\ benefit\ for\ uncle|sprint\ allowance\ benefits\ for\ uncle|sprint\ allowance\ benefit\ for\ aunt|sprint\ allowance\ benefits\ for\ aunt|sprint\ allowance\ benefit\ for\ grandchild|sprint\ allowance\ benefits\ for\ grandchild|sprint\ allowance\ benefit\ for\ sibling|sprint\ allowance\ benefits\ for\ sibling|sprint\ allowance\ benefit\ for\ parent|sprint\ allowance\ benefits\ for\ parent|sprint\ allowance\ benefit\ for\ mother|sprint\ allowance\ benefits\ for\ mother|sprint\ allowance\ benefit\ for\ father|sprint\ allowance\ benefits\ for\ father|sprint\ allowance\ benefit\ for\ child|sprint\ allowance\ benefits\ for\ child|sprint\ allowance\ benefit\ for\ spouse|sprint\ allowance\ benefits\ for\ spouse|sprint\ allowance\ benefit\ for\ partner|sprint\ allowance\ benefits\ for\ partner|sprint\ allowance\ benefit\ for\ dependent|sprint\ allowance\ benefits\ for\ dependent|sprint\ allowance\ benefit\ for\ retiree|sprint\ allowance\ benefits\ for\ retiree|sprint\ allowance\ benefit\ for\ veteran|sprint\ allowance\ benefits\ for\ veteran|sprint\ allowance\ benefit\ for\ senior|sprint\ allowance\ benefits\ for\ senior|sprint\ allowance\ benefit\ for\ grandparent|sprint\ allowance\ benefits\ for\ grandparent|sprint\ allowance\ benefit\ for\ toddler|sprint\ allowance\ benefits\ for\ toddler|sprint\ allowance\ benefit\ for\ infant|sprint\ allowance\ benefits\ for\ infant|sprint\ allowance\ benefit\ for\ baby|sprint\ allowance\ benefits\ for\ baby|sprint\ allowance\ benefit\ for\ teen|sprint\ allowance\ benefits\ for\ teen|sprint\ allowance\ benefit\ for\ teenager|sprint\ allowance\ benefits\ for\ teenager|sprint\ allowance\ benefit\ for\ adult|sprint\ allowance\ benefits\ for\ adult|sprint\ allowance\ benefit\ for\ woman|sprint\ allowance\ benefits\ for\ woman|sprint\ allowance\ benefit\ for\ man|sprint\ allowance\ benefits\ for\ man|sprint\ allowance\ benefit\ for\ girl|sprint\ allowance\ benefits\ for\ girl|sprint\ allowance\ benefit\ for\ boy|sprint\ allowance\ benefits\ for\ boy|sprint\ allowance\ benefit\ for\ your\ family|sprint\ allowance\ benefits\ for\ your\ family|sprint\ allowance\ benefit\ for\ family|sprint\ allowance\ benefits\ for\ family|sprint\ allowance\ benefit\ for\ your\ friends|sprint\ allowance\ benefits\ for\ your\ friends|sprint\ allowance\ benefit\ program\ included|sprint\ allowance\ benefits\ program\ included|sprint\ allowance\ benefit\ package\ included|sprint\ allowance\ benefits\ package\ included|sprint\ allowance\ benefit\ plan\ included|sprint\ allowance\ benefits\ plan\ included|sprint\ allowance\ benefit\ for\ coworkers|sprint\ allowance\ benefits\ for\ coworkers|sprint\ allowance\ benefit\ for\ co\-workers|sprint\ allowance\ benefits\ for\ co\-workers|sprint\ allowance\ benefit\ for\ coworker|sprint\ allowance\ benefits\ for\ coworker|sprint\ allowance\ benefit\ tomorrow|sprint\ allowance\ benefits\ tomorrow|sprint\ allowance\ benefit\ forever|sprint\ allowance\ benefits\ forever|sprint\ allowance\ benefit\ plus|sprint\ allowance\ benefits\ plus|sprint\ allowance\ benefit\ tonight|sprint\ allowance\ benefits\ tonight|sprint\ allowance\ benefit\ always|sprint\ allowance\ benefits\ always|sprint\ allowance\ benefit\ gym|sprint\ allowance\ benefits\ gym|sprint\ allowance\ benefit\ \(gym\)|sprint\ allowance\ benefits\ \(gym\)|sprint\ allowance\ benefit\ for\ friend|sprint\ allowance\ benefits\ for\ friend|sprint\ allowance\ benefit\ for\ friends|sprint\ allowance\ benefits\ for\ friends|sprint\ allowance\ benefit\ for\ grandma|sprint\ allowance\ benefits\ for\ grandma|sprint\ allowance\ benefit\ for\ grandpa|sprint\ allowance\ benefits\ for\ grandpa|sprint\ allowance\ benefit\ for\ roommate|sprint\ allowance\ benefits\ for\ roommate|sprint\ allowance\ benefit\ for\ boyfriend|sprint\ allowance\ benefits\ for\ boyfriend|sprint\ allowance\ benefit\ for\ girlfriend|sprint\ allowance\ benefits\ for\ girlfriend|sprint\ allowance\ benefit\ of\ \$650|sprint\ allowance\ benefits\ of\ \$650|sprint\ allowance\ benefit\ worth\ \$650|sprint\ allowance\ benefits\ worth\ \$650|sprint\ allowance\ benefit\ up\ to\ \$650|sprint\ allowance\ benefits\ up\ to\ \$650|sprint\ allowance\ benefit\ \$650|sprint\ allowance\ benefits\ \$650|sprint\ allowance\ benefit\ of\ \$750|sprint\ allowance\ benefits\ of\ \$750|sprint\ allowance\ benefit\ worth\ \$750|sprint\ allowance\ benefits\ worth\ \$750|sprint\ allowance\ benefit\ up\ to\ \$750|sprint\ allowance\ benefits\ up\ to\ \$750|sprint\ allowance\ benefit\ \$750|sprint\ allowance\ benefits\ \$750|sprint\ allowance\ benefit\ of\ \$850|sprint\ allowance\ benefits\ of\ \$850|sprint\ allowance\ benefit\ worth\ \$850|sprint\ allowance\ benefits\ worth\ \$850|sprint\ allowance\ benefit\ up\ to\ \$850|sprint\ allowance\ benefits\ up\ to\ \$850|sprint\ allowance\ benefit\ \$850|sprint\ allowance\ benefits\ \$850|sprint\ allowance\ benefit\ \(pool\)|sprint\ allowance\ benefits\ \(pool\)|sprint\ allowance\ benefit\ \(court\)|sprint\ allowance\ benefits\ \(court\)|sprint\ allowance\ benefit\ \(field\)|sprint\ allowance\ benefits\ \(field\)|sprint\ allowance\ benefit\ \(track\)|sprint\ allowance\ benefits\ \(track\)|sprint\ allowance\ benefit\ \(rink\)|sprint\ allowance\ benefits\ \(rink\)|sprint\ allowance\ benefit\ \(studio\)|sprint\ allowance\ benefits\ \(studio\)|sprint\ allowance\ benefit"|sprint\ allowance\ benefits"|sprint\ allowance\ benefit'|sprint\ allowance\ benefits'|sprint\ allowance\ benefit\]|sprint\ allowance\ benefits\]|sprint\ allowance\ benefit\}|sprint\ allowance\ benefits\}|sprint\ allowance\ benefit”|sprint\ allowance\ benefits”|sprint\ allowance\ benefit’|sprint\ allowance\ benefits’|sprint\ allowance\ benefit»|sprint\ allowance\ benefits»|employer\ sprint\ allowance\ benefit|employer\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ paid|sprint\ allowance\ benefits\ paid|sprint\ allowance\ benefit\ quarterly|sprint\ allowance\ benefits\ quarterly|sprint\ allowance\ benefit\ 2x\ a\ month|sprint\ allowance\ benefits\ 2x\ a\ month|sprint\ allowance\ benefit\ 2x\ per\ month|sprint\ allowance\ benefits\ 2x\ per\ month|sprint\ allowance\ benefit\ 2x\ monthly|sprint\ allowance\ benefits\ 2x\ monthly|\-\ sprint\ allowance\ benefit|\-\ sprint\ allowance\ benefits|•\ sprint\ allowance\ benefit|•\ sprint\ allowance\ benefits|·\ sprint\ allowance\ benefit|·\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ —|sprint\ allowance\ benefits\ —|sprint\ allowance\ benefit\ •|sprint\ allowance\ benefits\ •|sprint\ allowance\ benefit\ \(sauna\)|sprint\ allowance\ benefits\ \(sauna\)|sprint\ allowance\ benefit\ \(spa\)|sprint\ allowance\ benefits\ \(spa\)|sprint\ allowance\ benefit\ sauna|sprint\ allowance\ benefits\ sauna|sprint\ allowance\ benefit\ spa|sprint\ allowance\ benefits\ spa|sprint\ allowance\ benefit\ for\ pets|sprint\ allowance\ benefits\ for\ pets|sprint\ allowance\ benefit\ for\ pet|sprint\ allowance\ benefits\ for\ pet|sprint\ allowance\ benefit\ plus\ perks|sprint\ allowance\ benefits\ plus\ perks|sprint\ allowance\ benefit\ plus\ benefits|sprint\ allowance\ benefits\ plus\ benefits|sprint\ allowance\ benefit\ plus\ extras|sprint\ allowance\ benefits\ plus\ extras|sprint\ allowance\ benefit\ plus\ rewards|sprint\ allowance\ benefits\ plus\ rewards|sprint\ allowance\ benefit\ plus\ bonuses|sprint\ allowance\ benefits\ plus\ bonuses|sprint\ allowance\ benefit\ of\ \$450|sprint\ allowance\ benefits\ of\ \$450|sprint\ allowance\ benefit\ worth\ \$450|sprint\ allowance\ benefits\ worth\ \$450|sprint\ allowance\ benefit\ up\ to\ \$450|sprint\ allowance\ benefits\ up\ to\ \$450|sprint\ allowance\ benefit\ \$450|sprint\ allowance\ benefits\ \$450|sprint\ allowance\ benefit\ of\ \$550|sprint\ allowance\ benefits\ of\ \$550|sprint\ allowance\ benefit\ worth\ \$550|sprint\ allowance\ benefits\ worth\ \$550|sprint\ allowance\ benefit\ up\ to\ \$550|sprint\ allowance\ benefits\ up\ to\ \$550|sprint\ allowance\ benefit\ \$550|sprint\ allowance\ benefits\ \$550|sprint\ allowance\ benefit\ of\ \$350|sprint\ allowance\ benefits\ of\ \$350|sprint\ allowance\ benefit\ worth\ \$350|sprint\ allowance\ benefits\ worth\ \$350|sprint\ allowance\ benefit\ up\ to\ \$350|sprint\ allowance\ benefits\ up\ to\ \$350|sprint\ allowance\ benefit\ \$350|sprint\ allowance\ benefits\ \$350|\$350\ sprint\ allowance\ benefit|\$350\ sprint\ allowance\ benefits|up\ to\ \$350\ sprint\ allowance\ benefit|up\ to\ \$350\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ of\ \$1050|sprint\ allowance\ benefits\ of\ \$1050|sprint\ allowance\ benefit\ worth\ \$1050|sprint\ allowance\ benefits\ worth\ \$1050|sprint\ allowance\ benefit\ up\ to\ \$1050|sprint\ allowance\ benefits\ up\ to\ \$1050|sprint\ allowance\ benefit\ \$1050|sprint\ allowance\ benefits\ \$1050|\$1050\ sprint\ allowance\ benefit|\$1050\ sprint\ allowance\ benefits|up\ to\ \$1050\ sprint\ allowance\ benefit|up\ to\ \$1050\ sprint\ allowance\ benefits|sprint\ allowance\ benefit\ for\ dogs|sprint\ allowance\ benefits\ for\ dogs|sprint\ allowance\ benefit\ for\ cats|sprint\ allowance\ benefits\ for\ cats|sprint\ allowance\ benefit\ for\ pet\ owners|sprint\ allowance\ benefits\ for\ pet\ owners|sprint\ allowance\ benefit\ \(dogs\)|sprint\ allowance\ benefits\ \(dogs\)|sprint\ allowance\ benefit\ \(cats\)|sprint\ allowance\ benefits\ \(cats\)|sprint\ allowance\ benefit\ 3x\ a\ month|sprint\ allowance\ benefits\ 3x\ a\ month|sprint\ allowance\ benefit\ 3x\ per\ month|sprint\ allowance\ benefits\ 3x\ per\ month|sprint\ allowance\ benefit\ 3x\ monthly|sprint\ allowance\ benefits\ 3x\ monthly|sprint\ allowance\ benefit\ twice\ per\ month|sprint\ allowance\ benefits\ twice\ per\ month|sprint\ allowance\ benefit\ once\ per\ month|sprint\ allowance\ benefits\ once\ per\ month|sprint\ allowance\ benefit\ for\ teams|sprint\ allowance\ benefits\ for\ teams|sprint\ allowance\ benefit\ for\ the\ teams|sprint\ allowance\ benefits\ for\ the\ teams|sprint\ allowance\ benefit\ payment|sprint\ allowance\ benefits\ payment|sprint\ allowance\ benefit\ payments|sprint\ allowance\ benefits\ payments|sprint\ allowance\ benefit\ contribution|sprint\ allowance\ benefits\ contribution|sprint\ allowance\ benefit\ contributions|sprint\ allowance\ benefits\ contributions|sprint\ allowance\ benefit\ program\ \$400|sprint\ allowance\ benefits\ program\ \$400|sprint\ allowance\ benefit\ package\ \$400|sprint\ allowance\ benefits\ package\ \$400|sprint\ allowance\ benefit\ plan\ \$400|sprint\ allowance\ benefits\ plan\ \$400|sprint\ allowance\ benefit\ program\ worth\ \$400|sprint\ allowance\ benefits\ program\ worth\ \$400|sprint\ allowance\ benefit\ package\ worth\ \$400|sprint\ allowance\ benefits\ package\ worth\ \$400|free\ sprint\ allowance\ benefit\ \$400|free\ sprint\ allowance\ benefits\ \$400|sprint\ allowance\ benefit\ for\ staff\?|sprint\ allowance\ benefits\ for\ staff\?|sprint\ allowance\ benefit\ for\ employees\?|sprint\ allowance\ benefits\ for\ employees\?|sprint\ allowance\ benefit\ for\ staff:|sprint\ allowance\ benefits\ for\ staff:|sprint\ allowance\ benefit\ for\ employees:|sprint\ allowance\ benefits\ for\ employees:|sprint\ allowance\ benefit\ for\ team\?|sprint\ allowance\ benefits\ for\ team\?|sprint\ allowance\ benefit\ for\ teams\?|sprint\ allowance\ benefits\ for\ teams\?|sprint\ allowance\ benefits\ for\ directors|sprint\ allowance\ benefits\ on\ joining|the\ sprint\ allowance\ benefits\ for\ employees|sprint\ allowance\ benefits\ package\ provided|sprint\ allowance\ benefits\ for\ gig\ workers|sprint\ allowance\ benefits\ worth\ \$200|sprint\ allowance\ benefits\ program\ on\ site|sprint\ allowance\ benefit\ \$250|sprint\ allowance\ benefit\ for\ ferrets|sprint\ allowance\ benefits\ for\ ferrets|sprint\ allowance\ benefit\ administration|sprint\ allowance\ benefits\ administration|sprint\ allowance\ benefit\ provided\ monthly|sprint\ allowance\ benefits\ provided\ monthly|sprint\ allowance\ benefits\ for\ nurses|sprint\ allowance\ benefits\ for\ drivers|sprint\ allowance\ benefit\ for\ all\ nurses|sprint\ allowance\ benefits\ for\ all\ nurses|sprint\ allowance\ benefit\ of\ \$12345|sprint\ allowance\ benefits\ of\ \$12345|sprint\ allowance\ benefit\ worth\ \$12345|sprint\ allowance\ benefits\ worth\ \$12345|sprint\ allowance\ benefit\ up\ to\ \$12345|sprint\ allowance\ benefits\ up\ to\ \$12345|sprint\ allowance\ benefit\ \$12345|sprint\ allowance\ benefits\ \$12345|\$12345\ sprint\ allowance\ benefit|\$12345\ sprint\ allowance\ benefits|up\ to\ \$12345\ sprint\ allowance\ benefit|up\ to\ \$12345\ sprint\ allowance\ benefits|a\ sprint\-allowance\-benefits|a\ sprint\-allowance\-benefit\ program|a\ sprint\-allowance\-benefits\ program|a\ sprint\-allowance\-benefit\ plan|a\ sprint\-allowance\-benefits\ plan|a\ sprint\-allowance\-benefit\ package|a\ sprint\-allowance\-benefits\ package|the\ sprint\-allowance\-benefit\ program|the\ sprint\-allowance\-benefits\ program|the\ sprint\-allowance\-benefit\ plan|the\ sprint\-allowance\-benefits\ plan|the\ sprint\-allowance\-benefit\ package|the\ sprint\-allowance\-benefits\ package|complimentary\ sprint\ allowance\ benefit\ for\ volunteers|complimentary\ sprint\ allowance\ benefits\ for\ volunteers|complimentary\ sprint\ allowance\ benefit\ for\ dependents|complimentary\ sprint\ allowance\ benefits\ for\ dependents|complimentary\ sprint\ allowance\ benefit\ for\ staff|complimentary\ sprint\ allowance\ benefits\ for\ staff|complimentary\ sprint\ allowance\ benefit\ for\ employees|complimentary\ sprint\ allowance\ benefits\ for\ employees|complimentary\ sprint\-allowance\-benefit|complimentary\ sprint\-allowance\-benefits|yearly\ sprint\ allowance\ benefit\ for\ volunteers|yearly\ sprint\ allowance\ benefits\ for\ volunteers|yearly\ sprint\ allowance\ benefit\ for\ dependents|yearly\ sprint\ allowance\ benefits\ for\ dependents|yearly\ sprint\ allowance\ benefit\ for\ staff|yearly\ sprint\ allowance\ benefits\ for\ staff|yearly\ sprint\ allowance\ benefit\ for\ employees|yearly\ sprint\ allowance\ benefits\ for\ employees|yearly\ sprint\-allowance\-benefit|yearly\ sprint\-allowance\-benefits|sprint\ allowance\ benefit\ for\ all\ volunteers|sprint\ allowance\ benefits\ for\ all\ volunteers|sprint\ allowance\ benefit\ for\ all\ dependents|sprint\ allowance\ benefits\ for\ all\ dependents|sprint\ allowance\ benefit\ program\ for\ volunteers|sprint\ allowance\ benefits\ program\ for\ volunteers|sprint\ allowance\ benefit\ program\ for\ dependents|sprint\ allowance\ benefits\ program\ for\ dependents|sprint\ allowance\ benefit\ plan\ for\ volunteers|sprint\ allowance\ benefits\ plan\ for\ volunteers|sprint\ allowance\ benefit\ plan\ for\ dependents|sprint\ allowance\ benefits\ plan\ for\ dependents|the\ sprint\ allowance\-benefit|free\ sprint\-allowance\-benefit|free\ sprint\-allowance\-benefits|monthly\ sprint\-allowance\-benefit|monthly\ sprint\-allowance\-benefits|our\ sprint\-allowance\-benefit|our\ sprint\-allowance\-benefits|your\ sprint\-allowance\-benefit|your\ sprint\-allowance\-benefits|with\ sprint\-allowance\-benefit|with\ sprint\-allowance\-benefits|includes\ sprint\-allowance\-benefit|includes\ sprint\-allowance\-benefits|includes\ a\ sprint\-allowance\-benefit|includes\ a\ sprint\-allowance\-benefits|includes\ the\ sprint\-allowance\-benefit|includes\ the\ sprint\-allowance\-benefits|with\ a\ sprint\-allowance\-benefit|with\ a\ sprint\-allowance\-benefits|with\ the\ sprint\-allowance\-benefit|with\ the\ sprint\-allowance\-benefits|free\ sprint\ allowance\-benefit|free\ sprint\ allowance\-benefits|monthly\ sprint\ allowance\-benefit|monthly\ sprint\ allowance\-benefits|our\ sprint\ allowance\-benefit|our\ sprint\ allowance\-benefits|sprint\-allowance\-benefit\ program|sprint\-allowance\-benefits\ program|free\ sprint\-allowance\-benefit\ program|monthly\ sprint\-allowance\-benefit\ program|sprint\-allowance\-benefit\ plan|sprint\-allowance\-benefits\ plan|free\ sprint\-allowance\-benefit\ plan|monthly\ sprint\-allowance\-benefit\ plan|sprint\-allowance\-benefit\ package|sprint\-allowance\-benefits\ package|free\ sprint\-allowance\-benefit\ package|monthly\ sprint\-allowance\-benefit\ package|\(sprint\-allowance\-benefit\)|\(sprint\-allowance\-benefits\)|\(sprint\ allowance\ benefits\)|\(sprint\-allowance\ benefit\)|\(sprint\-allowance\ benefits\)|sprint\-allowance\-benefit\.\.\.|sprint\-allowance\-benefits\.\.\.|excellent\ sprint\ allowance\ benefit|excellent\ sprint\ allowance\ benefits|excellent\ sprint\-allowance\-benefit|excellent\ sprint\-allowance\-benefits|generous\ sprint\-allowance\-benefit|generous\ sprint\-allowance\-benefits|a\ generous\ sprint\ allowance\ benefits|a\ generous\ sprint\-allowance\-benefit|a\ generous\ sprint\-allowance\-benefits|the\ generous\ sprint\ allowance\ benefit|the\ generous\ sprint\ allowance\ benefits|the\ generous\ sprint\-allowance\-benefit|the\ generous\ sprint\-allowance\-benefits|great\ sprint\-allowance\-benefit|great\ sprint\-allowance\-benefits|fantastic\ sprint\ allowance\ benefit|fantastic\ sprint\ allowance\ benefits|fantastic\ sprint\-allowance\-benefit|fantastic\ sprint\-allowance\-benefits|amazing\ sprint\-allowance\-benefit|amazing\ sprint\-allowance\-benefits|superb\ sprint\ allowance\ benefit|superb\ sprint\ allowance\ benefits|superb\ sprint\-allowance\-benefit|superb\ sprint\-allowance\-benefits|outstanding\ sprint\-allowance\-benefit|outstanding\ sprint\-allowance\-benefits|incredible\ sprint\ allowance\ benefit|incredible\ sprint\ allowance\ benefits|incredible\ sprint\-allowance\-benefit|incredible\ sprint\-allowance\-benefits|sprint\ allowance\ benefit\ provided\ to\ staff|sprint\ allowance\ benefits\ provided\ to\ staff|sprint\ allowance\ benefit\ provided\ to\ employees|sprint\ allowance\ benefits\ provided\ to\ employees|sprint\ allowance\ benefit\ provided\ to\ all\ staff|sprint\ allowance\ benefits\ provided\ to\ all\ staff|sprint\ allowance\ benefit\ provided\ to\ all\ employees|sprint\ allowance\ benefits\ provided\ to\ all\ employees|sprint\ allowance\ benefit\ on\ offer|sprint\ allowance\ benefits\ on\ offer|sprint\ allowance\ benefit\ after\ 30\ days|sprint\ allowance\ benefits\ after\ 30\ days|sprint\ allowance\ benefit\ after\ 60\ days|sprint\ allowance\ benefits\ after\ 60\ days|sprint\ allowance\ benefit\ after\ 90\ days|sprint\ allowance\ benefits\ after\ 90\ days|sprint\ allowance\ benefit\ after\ 3\ months|sprint\ allowance\ benefits\ after\ 3\ months|sprint\ allowance\ benefit\ after\ six\ months|sprint\ allowance\ benefits\ after\ six\ months|sprint\ allowance\ benefit\ valued\ at\ \$500|sprint\ allowance\ benefits\ valued\ at\ \$500|sprint\ allowance\ benefit\ worth\ 500|sprint\ allowance\ benefits\ worth\ 500|sprint\ allowance\ benefit\ worth\ 500\ dollars|sprint\ allowance\ benefits\ worth\ 500\ dollars|a\ sprint\ allowance\ benefit\ on\ offer|the\ sprint\ allowance\ benefit\ on\ offer|sprint﻿allowance﻿benefit|sprint﻿allowance﻿benefits|sprint\ allowance﻿benefit|sprint\ allowance﻿benefits|sprint﻿allowance\ benefit)[.!)]?$/.test(x));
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
