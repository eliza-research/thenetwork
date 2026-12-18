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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polka\ pass\ benefit|polka\ pass\ benefit\ program|polka\ pass\ provided\ benefit|polka\ pass\ allowance\ benefit|polka\ pass\ stipend\ benefit|polka\ pass\ coverage\ benefit|polka\ pass\ perk\ benefit\ program|polka\ pass\ access\ benefit\ program|polka\ pass\ benefit\ provided|employee\ polka\ pass\ benefit|polka\ pass\ benefit\ program\ provided|polka\ pass\ benefits|polka\ pass\ benefit\ included|polka\ pass\ benefit\ package|includes\ polka\ pass\ benefit|free\ polka\ pass\ benefit|polka\ pass\ benefit\-program|polka\-pass\ benefit\-program|polka\ pass\ benefit\ plan|polka\ pass\ benefit\ offered|polka\ pass\ benefits\ program|polka\ pass\-benefit|polka\-pass\ benefit|polka\-pass\-benefit|polka\ pass\-benefit\ program|polka\ pass\ benefits\ package|employee\ polka\ pass\ benefits|polka\ pass\ benefits\ included|polka\-pass\ benefits|polka\ pass\ benefits\ plan|polka\ pass\ benefits\ offered|includes\ polka\ pass\ benefits|free\ polka\ pass\ benefits|a\ polka\ pass\ benefit|the\ polka\ pass\ benefit|\(polka\ pass\ benefit\)|polka\ pass\ benefit\?|polka\ pass\ benefit:|polka\ pass\ benefits\ program\ provided|polka–pass\ benefit|a\ polka\ pass\ benefits|the\ polka\ pass\ benefits|free\ polka\ pass\ benefits\ program|includes\ polka\ pass\ benefit\ program|free\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ available|polka\ pass\ benefits\ available|employee\ polka\ pass\ benefits\ program|our\ polka\ pass\ benefit|with\ polka\ pass\ benefit|polka\ pass–benefit|polka\ pass\ benefit\ for\ employees|polka\ pass\ benefits\ for\ employees|polka\ pass\ benefit\ for\ all\ employees|polka\ pass\ benefits\ for\ all\ employees|polka\ pass\ benefit\ for\ staff|polka\ pass\ benefits\ for\ staff|polka\ pass\ benefit\ for\ all\ staff|polka\ pass\ benefits\ for\ all\ staff|polka—pass\ benefit|polka\ pass—benefit|polka—pass\ benefits|polka\ pass—benefits|polka–pass\ benefits|polka\ pass–benefits|polka\ pass\-benefits|polka\-pass\-benefits|polka\ pass\-benefits\ program|polka\-pass\ benefits\ program|polka\-pass\ benefit\ program|polka\-pass\ benefit\ plan|polka\-pass\ benefits\ plan|polka\ pass\ benefit\ programs|polka\ pass\ benefits\ programs|polka\ pass\ benefits\-program|polka–pass\ benefit\ program|polka—pass\ benefit\ program|a\ polka\ pass\ benefit\ program|the\ polka\ pass\ benefit\ program|a\ polka\ pass\ benefits\ program|polka–pass–benefit|polka–pass–benefits|polka—pass—benefit|polka\ pass\ benefit\ for\ team|polka\ pass\ benefits\ for\ team|polka\ pass\ benefit\ for\ the\ team|polka\ pass\ benefits\ for\ the\ team|including\ polka\ pass\ benefit|including\ polka\ pass\ benefits|includes\ a\ polka\ pass\ benefit|includes\ the\ polka\ pass\ benefit|including\ a\ polka\ pass\ benefit|including\ the\ polka\ pass\ benefit|your\ polka\ pass\ benefit|polka\ pass\ benefit\ packages|polka\ pass\ benefit\ plans|polka\ pass\ benefits\ packages|polka\ pass\ benefits\ plans|polka\ pass\ benefit\ for\ everyone|polka\ pass\ benefits\ for\ everyone|polka\ pass\ benefit\ for\ members|polka\ pass\ benefit\ for\ workers|polka—pass—benefits|polka\ pass\ benefit\ for\ team\ members|polka\ pass\ benefits\ for\ team\ members|polka\ pass\ benefit\ for\ the\ team\ members|polka\ pass\ benefits\ for\ the\ team\ members|polka\ pass\ benefit\ for\ all\ team\ members|polka\ pass\ benefit\ for\ colleagues|polka\ pass\ benefits\ for\ colleagues|polka\ pass\ benefit\ for\ teammates|polka\ pass\ benefits\ for\ teammates|polka\ pass\ benefits\ for\ workers|polka\ pass\ benefit\ for\ all\ workers|polka\ pass\ benefit\ for\ personnel|polka\ pass\ benefits\ for\ personnel|polka\ pass\ benefits\ for\ all\ workers|polka\ pass\ benefits\ for\ all\ team\ members|polka\ pass\ benefit\ for\ all\ colleagues|polka\ pass\ benefits\ for\ all\ colleagues|polka\ pass\ benefit\ for\ all\ teammates|polka\ pass\ benefits\ for\ all\ teammates|polka\ pass\ benefit\ for\ all\ personnel|polka\ pass\ benefits\ for\ all\ personnel|polka\ pass\ benefits\ for\ all\ members|polka\ pass\ benefit\ for\ all\ members|polka\ pass\ benefit\ program\ for\ employees|polka\ pass\ benefits\ program\ for\ employees|polka\ pass\ benefit\ plan\ for\ staff|polka\ pass\ benefits\ plan\ for\ staff|polka\ pass\ benefit\ program\ for\ staff|polka\ pass\ benefit\ plan\ for\ employees|polka\ pass\ benefits\ program\ for\ staff|polka\ pass\ benefits\ plan\ for\ employees|polka\ pass\ benefit\ for\ our\ staff|polka\ pass\ benefits\ for\ our\ staff|polka\ pass\ benefit\ for\ our\ team|polka\ pass\ benefits\ for\ our\ team|polka\ pass\ benefit\ for\ our\ employees|employee\ polka\ pass\ benefit\ program|employee\ polka\ pass\ benefit\ plan|employees\ polka\ pass\ benefit\ program|staff\ polka\ pass\ benefit\ program|monthly\ polka\ pass\ benefit|monthly\ polka\ pass\ benefits|monthly\ polka\ pass\ benefit\ program|monthly\ polka\ pass\ benefits\ program|monthly\ polka\ pass\ benefit\ plan|monthly\ polka\ pass\ benefits\ plan|free\ polka\ pass\ benefit\ plan|free\ polka\ pass\ benefits\ plan|polka\ pass\ benefit\ plan\ provided|polka\ pass\ benefits\ plan\ provided|polka\ pass\ benefit\ package\ provided|our\ polka\ pass\ benefits|polka\-pass\ benefit\ for\ staff|polka\-pass\ benefits\ for\ staff|polka\-pass\ benefit\ for\ employees|polka\-pass\ benefit\ for\ team|polka\-pass\ benefit\ for\ all\ employees|polka\-pass\ benefit\ for\ all\ staff|polka\ pass\ benefit\ for\ contractors|polka\ pass\ benefits\ for\ contractors|polka\ pass\ benefit\ scheme|polka\ pass\ benefits\ scheme|a\ polka\-pass\-benefit|a\ polka\-pass\ benefit|a\ polka\ pass\-benefit|the\ polka\-pass\-benefit|the\ polka\-pass\ benefits|the\ polka\ pass\-benefits|the\ polka\-pass\-benefits|polka\-pass\ benefits\ programs|polka\-pass\-benefits\ programs|polka\ pass\-benefits\ programs|annual\ polka\ pass\ benefit|annual\ polka\ pass\ benefits|annual\ polka\ pass\ benefit\ program|annual\ polka\ pass\ benefit\ plan|polka\ pass\ benefit\ for\ interns|polka\ pass\ benefits\ for\ interns|polka\ pass\ benefit\ program\ for\ interns|generous\ polka\ pass\ benefit|generous\ polka\ pass\ benefits|polka\ pass\ benefit\ for\ you|polka\ pass\ benefits\ for\ you|with\ a\ polka\ pass\ benefit|with\ a\ polka\ pass\ benefits|polka\ pass\ benefit\ program\ for\ team|polka\ pass\ benefits\ program\ for\ team|polka\ pass\ benefit\ plan\ for\ team|polka\ pass\ benefits\ plan\ for\ team|polka\ pass\ benefit\ program\ for\ the\ team|polka\ pass\ benefit\ plan\ for\ the\ team|polka\ pass\ benefit\ program\ for\ our\ team|polka\ pass\ benefit\ plan\ for\ our\ team|polka\ pass\ benefit\ package\ for\ team|polka\ pass\ benefits\ package\ for\ team|polka\ pass\ benefit\ programs\ for\ team|polka\ pass\ benefit\ plans\ for\ team|polka\ pass\ benefit\ for\ new\ hires|polka\ pass\ benefits\ for\ new\ hires|polka\ pass\ benefit\ program\ for\ new\ hires|quarterly\ polka\ pass\ benefit|quarterly\ polka\ pass\ benefits|quarterly\ polka\ pass\ benefit\ program|quarterly\ polka\ pass\ benefit\ plan|polka\ passs\ benefit|polka\ passs\ benefits|polka\ pass\ benefit\ monthly|polka\ pass\ benefits\ monthly|wellness\ polka\ pass\ benefit|polka\ pass\ benefit\.\.\.|polka\ pass\ benefit\ program\ for\ all\ employees|polka\ pass\ benefit\ plan\ for\ all\ staff|polka\ pass\ benefit\ package\ for\ employees|polka\ pass\ benefit\ program\ for\ contractors|polka\ pass\ benefit\ scheme\ for\ employees|polka\ pass\ benefit\ available\ for\ employees|polka\ pass\ benefit\ included\ for\ staff|polka\ pass\ benefit\ stipend|polka\ pass\ benefit\ of\ \$100|polka\ pass\ benefits\ program\ for\ all\ employees|polka\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ polka\ pass\ benefit|free\ monthly\ polka\ pass\ benefits|monthly\ free\ polka\ pass\ benefit|free\ weekly\ polka\ pass\ benefit|free\ annual\ polka\ pass\ benefit|free\ quarterly\ polka\ pass\ benefit|weekly\ polka\ pass\ benefit|weekly\ polka\ pass\ benefits|daily\ polka\ pass\ benefit|daily\ polka\ pass\ benefits|generous\ polka\ pass\ benefit\ program|generous\ polka\ pass\ benefits\ program|generous\ polka\ pass\ benefit\ plan|generous\ polka\ pass\ benefit\ package|monthly\ polka\ pass\ benefit\ package|monthly\ polka\ pass\ benefits\ package|annual\ polka\ pass\ benefit\ package|quarterly\ polka\ pass\ benefit\ package|weekly\ polka\ pass\ benefit\ package|monthly\ polka\ pass\ stipend\ benefit|polka\ pass\ benefit\ entitlement|polka\ pass\ benefits\ entitlement|polka\ pass\ benefit\ offer|polka\ pass\ benefits\ offer|polka\ pass\ benefit\ perk|polka\ pass\ benefits\ perk|polka\ pass\ benefit\ available\ for\ staff|polka\ pass\ benefit\ \(included\)|polka\ pass\ benefits\ \(included\)|free\ polka\ pass\ benefit\ for\ staff|free\ polka\ pass\ benefits\ for\ staff|free\ polka\ pass\ benefit\ for\ employees|free\ polka\ pass\ benefits\ for\ employees|free\ polka\ pass\ benefit\ for\ team|free\ polka\ pass\ benefit\ for\ all\ staff|free\ polka\ pass\ benefit\ for\ our\ staff|free\ polka\ pass\ benefit\ for\ our\ team|our\ polka\ pass\ benefit\ program|our\ polka\ pass\ benefits\ program|our\ polka\ pass\ benefit\ plan|our\ polka\ pass\ benefits\ plan|our\ polka\ pass\ benefit\ package|our\ polka\ pass\ benefits\ package|your\ polka\ pass\ benefit\ program|your\ polka\ pass\ benefit\ plan|polka\ pass\ benefit\ for\ remote\ staff|polka\ pass\ benefits\ for\ remote\ staff|polka\ pass\ benefit\ for\ remote\ employees|polka\ pass\ benefits\ for\ remote\ employees|polka\ pass\ benefit\ for\ remote\ team|polka\ pass\ benefit\ for\ remote\ workers|polka\ pass\ benefit\ for\ remote\ team\ members|remote\ polka\ pass\ benefit|remote\ polka\ pass\ benefits|remote\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ for\ hybrid\ staff|polka\ pass\ benefit\ for\ hybrid\ employees|hybrid\ polka\ pass\ benefit|polka\ pass\ benefit\ for\ on\-site\ staff|staff\ polka\ pass\ benefit|staff\ polka\ pass\ benefits|polka\ pass\ benefit\ schemes|polka\ pass\ benefits\ schemes|polka\ pass\ benefit\ of\ \$50|polka\ pass\ benefits\ of\ \$50|polka\ pass\ benefit\ of\ \$25|polka\ pass\ benefit\ of\ \$200|monthly\ free\ polka\ pass\ benefits|free\ monthly\ polka\ pass\ benefit\ program|with\ polka\ pass\ benefits|with\ the\ polka\ pass\ benefit|with\ the\ polka\ pass\ benefits|our\ polka\ pass\ benefit\ for\ staff|our\ polka\ pass\ benefits\ for\ staff|our\ polka\ pass\ benefit\ for\ employees|our\ polka\ pass\ benefit\ for\ team|your\ polka\ pass\ benefit\ for\ staff|polka\ pass\ benefits\ provided|polka\ pass\ benefit\ provided\ for\ staff|weekly\ polka\ pass\ benefit\ program|weekly\ polka\ pass\ benefits\ program|weekly\ polka\ pass\ benefit\ plan|daily\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ for\ part\-timers|polka\ pass\ benefits\ for\ part\-timers|polka\ pass\ benefit\ for\ part\-time\ staff|polka\ pass\ benefit\ for\ full\-time\ staff|complimentary\ polka\ pass\ benefit|complimentary\ polka\ pass\ benefits|polka\ pass\ benefit\ for\ vendors|polka\ pass\ benefits\ for\ vendors|polka\ pass\ benefit\ onsite|polka\ pass\ benefits\ onsite|polka\ pass\ benefit\ on\-site|polka\ pass\ benefit\ for\ seasonal\ staff|polka\ pass\ benefits\ for\ seasonal\ staff|polka\ pass\ benefit\ for\ temporary\ staff|polka\ pass\ benefits\ for\ temporary\ staff|polka\ pass\ benefit\ for\ contract\ staff|polka\ pass\ benefits\ for\ contract\ staff|polka\ pass\ benefits\ for\ on\-site\ staff|polka\ pass\ benefits\ for\ on\-site\ employees|polka\ pass\ benefits\ for\ hybrid\ staff|polka\ pass\ benefits\ for\ hybrid\ employees|polka\ pass\ benefit\ for\ hybrid\ team|polka\ pass\ benefits\ for\ hybrid\ team|polka\ pass\ benefits\ for\ remote\ workers|polka\ pass\ benefit\ for\ on\-site\ team|polka\ pass\ benefits\ for\ on\-site\ team|polka\ pass\ benefit\ for\ on\-site\ workers|polka\ pass\ benefits\ for\ on\-site\ workers|polka\ pass\ benefit\ included\ for\ everyone|polka\ pass\ benefits\ included\ for\ everyone|polka\ pass\ benefit\ \(free\)|polka\ pass\ benefits\ \(free\)|polka\ pass\ benefit\ for\ seasonal\ employees|polka\ pass\ benefit\ for\ temporary\ employees|seasonal\ polka\ pass\ benefit|temporary\ polka\ pass\ benefit|polka\ pass\ benefit\ for\ seasonal\ workers|polka\ pass\ benefits\ for\ seasonal\ workers|polka\ pass\ benefit\ for\ contract\ workers|polka\ pass\ benefits\ for\ contract\ workers|polka\ pass\ benefit\ for\ hybrid\ workers|polka\ pass\ benefits\ for\ hybrid\ workers|polka\ pass\ benefit\ options|polka\ pass\ benefits\ options|polka\ pass\ benefit\ option|polka\ pass\ benefit\ for\ volunteers|polka\ pass\ benefits\ for\ volunteers|polka\ pass\ benefits\?|polka\ pass\ benefits:|polka\ pass\ benefits\.|polka\ pass\ benefits!|polka\ pass\ benefits\)|polka\ pass\ benefit\ included\ for\ all|employees\ polka\ pass\ benefit|employees\ polka\ pass\ benefits|a\ polka\ pass\ benefit\ for\ employees|a\ polka\ pass\ benefit\ for\ staff|the\ polka\ pass\ benefit\ for\ employees|the\ polka\ pass\ benefit\ for\ staff|polka\ pass\ benefit\ for\ the\ whole\ team|polka\ pass\ benefits\ for\ the\ whole\ team|polka\ pass\ benefit\ for\ everybody|polka\ pass\ benefits\ for\ everybody|paid\ polka\ pass\ benefit|paid\ polka\ pass\ benefits|polka\ pass\ benefit\ reimbursement|polka\ pass\ benefits\ reimbursement|polka\ pass\ benefit\ for\ new\ staff|polka\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ polka\ pass\ benefit|includes\ generous\ polka\ pass\ benefit|polka\ pass\ benefit\ for\ new\ employees|polka\ pass\ benefits\ for\ new\ employees|polka\ pass\ benefit\ for\ all|polka\ pass\ benefits\ for\ all|polka\ pass\ benefit\ for\ the\ staff|polka\ pass\ benefits\ for\ the\ staff|polka\ pass\ benefit\ for\ the\ employees|polka\ pass\ benefits\ for\ the\ employees|polka\ pass\ benefit\ for\ people|polka\ pass\ benefits\ for\ people|polka\ pass\ benefit\ for\ the\ office|polka\ pass\ benefits\ for\ the\ office|offers\ polka\ pass\ benefit|offers\ polka\ pass\ benefits|polka\ pass\ benefit\ at\ no\ cost|polka\ pass\ benefits\ at\ no\ cost|polka\ pass\ benefit\ annually|polka\ pass\ benefits\ annually|polka\ pass\ benefit\ yearly|polka\ pass\ benefits\ yearly|polka\ pass\ benefit\ for\ staff\ members|polka\ pass\ benefits\ for\ staff\ members|polka\ pass\ benefit\ of\ \$75|polka\ pass\ benefit\ of\ \$150|polka\ pass\ benefit\ of\ \$1000|yearly\ polka\ pass\ benefit|yearly\ polka\ pass\ benefits|we\ offer\ a\ polka\ pass\ benefit|we\ offer\ polka\ pass\ benefit|polka\ pass\ benefit\ applies|polka\ pass\ benefits\ apply|polka\ pass\ benefit\ eligibility|polka\ pass\ benefits\ eligibility|polka\ pass\ benefit\ for\ freelancers|polka\ pass\ benefits\ for\ freelancers|polka\ pass\ benefit\ for\ gig\ workers|polka\ pass\ benefit\ for\ shift\ workers|polka\ pass\ benefit\ for\ night\ staff|polka\ pass\ benefit\ for\ weekend\ staff|polka\ pass\ benefit\ for\ hourly\ staff|polka\ pass\ benefit\ for\ managers|polka\ pass\ benefit\ for\ directors|polka\ pass\ benefit\ for\ drivers|polka\ pass\ benefit\ for\ nurses|polka\ pass\ benefit\ for\ trainees|polka\ pass\ benefit\ for\ part\-time\ workers|polka\ pass\ benefits\ for\ part\-time\ workers|polka\ pass\ benefit\ for\ full\-time\ workers|polka\ pass\ benefits\ for\ full\-time\ workers|polka\ pass\ benefit\ for\ our\ contractors|polka\ pass\ benefits\ for\ our\ contractors|polka\ pass\ benefit\ of\ \$250|polka\ pass\ benefit\ of\ \$300|polka\ pass\ benefit\ worth\ \$100|polka\ pass\ benefit\ worth\ \$500|polka\ pass\ benefit\ up\ to\ \$100|polka\ pass\ benefits\ up\ to\ \$100|polka\ pass\ benefit\ \(monthly\)|polka\ pass\ benefits\ \(monthly\)|polka\ pass\ benefit\ \(remote\)|polka\ pass\ benefit\ \(for\ employees\)|polka\ pass\ benefit\ subsidy|polka\ pass\ benefit\ discount|polka\ pass\ benefit\ voucher|subsidized\ polka\ pass\ benefit|subsidized\ polka\ pass\ benefits|company\ polka\ pass\ benefit|company\ polka\ pass\ benefits|polka\ pass\ benefit\ –\ program|polka\ pass\ benefit\ –\ included|polka\ pass\ benefit!!|polka\ pass\ benefits!!|polka\ pass\ benefit!\?|polka\ pass\ benefit\ for\ students|polka\ pass\ benefits\ for\ students|polka\ pass\ benefit\ for\ learners|polka\ pass\ benefits\ for\ learners|polka\ pass\ benefit\ for\ pupils|polka\ pass\ benefit\ for\ teachers|polka\ pass\ benefit\ for\ parents|polka\ pass\ benefit\ for\ graduates|polka\ pass\ benefit\ for\ alumni|polka\ pass\ benefit\ for\ a\ student|student\ polka\ pass\ benefit|student\ polka\ pass\ benefits|polka\ pass\ benefit\ credit|polka\ pass\ benefits\ credit|polka\ pass\ benefit\ credits|polka\ pass\ benefit\ worth\ \$250|polka\ pass\ benefits\ worth\ \$250|polka\ pass\ benefit\ worth\ \$50|polka\ pass\ benefit\ worth\ \$200|polka\ pass\ benefit\ worth\ \$75|polka\ pass\ benefit\ worth\ \$150|polka\ pass\ benefit\ of\ \$500|polka\ pass\ benefits\ of\ \$500|polka\ pass\ benefit\ up\ to\ \$250|polka\ pass\ benefits\ up\ to\ \$250|polka\ pass\ benefit\ allowance|polka\ pass\ benefits\ allowance|polka\ pass\ benefit\ cashback|polka\ pass\ benefit\ rebate|polka\ pass\ benefit\ refund|polka\ pass\ benefit\-programs|polka\ pass\ benefits\-programs|polka\ pass\ benefit\-plans|polka\ pass\ benefit\-packages|polka\ pass\ benefit–program|polka\ pass\ benefit–programs|polka\ pass\ benefit–plan|polka\ pass\ benefit–plans|polka\ pass\ benefit–package|polka\ pass\ benefit–packages|polka\ pass\ benefits–program|polka\ pass\ benefits–programs|polka\ pass\ benefit—program|polka\ pass\ benefit—programs|polka\ pass\ benefit—plan|polka\ pass\ benefit—package|polka\ pass\ benefit\ \(staff\)|polka\ pass\ benefits\ \(staff\)|polka\ pass\ benefit\ \(employees\)|polka\ pass\ benefit\ \(team\)|polka\ pass\ benefit\ \(all\ staff\)|polka\ pass\ benefit\ \(everyone\)|polka\ pass\ benefit\ \(for\ staff\)|no\ polka\ pass\ benefit|no\ polka\ pass\ benefits|polka\ pass\ benefit\ policy|polka\ pass\ benefits\ policy|polka\ pass\ benefit\ policies|polka\ pass\ benefits–plan|polka\ pass\ benefits–plans|polka\ pass\ benefits–package|polka\ pass\ benefits–packages|polka\ pass\ benefits—program|polka\ pass\ benefits—programs|polka\ pass\ benefits—plan|polka\ pass\ benefits—plans|polka\ pass\ benefits—package|polka\ pass\ benefits—packages|polka\ pass\ benefit—plans|polka\ pass\ benefit—packages|polka\ pass\ benefit\-perk|polka\ pass\ benefit\-perks|polka\ pass\ benefits\-perk|polka\ pass\ benefit\-scheme|polka\ pass\ benefit\-schemes|polka\ pass\ benefit\-option|polka\ pass\ benefit\-options|polka\ pass\ benefit\-policy|polka\ pass\ benefit\-policies|polka\ pass\ benefit\-entitlement|polka\ pass\ benefit\-reimbursement|polka\ pass\ benefit\-stipend|polka\ pass\ benefit\-allowance|a\ polka\ pass\ benefit\ plan|a\ polka\ pass\ benefit\ plans|a\ polka\ pass\ benefit\ package|a\ polka\ pass\ benefit\ packages|a\ polka\ pass\ benefits\ plan|a\ polka\ pass\ benefits\ package|a\ polka\ pass\ benefit\ perk|a\ polka\ pass\ benefit\ scheme|a\ polka\ pass\ benefit\ policy|the\ polka\ pass\ benefit\ plan|the\ polka\ pass\ benefit\ package|the\ polka\ pass\ benefits\ plan|the\ polka\ pass\ benefits\ package|the\ polka\ pass\ benefit\ perk|the\ polka\ pass\ benefit\ scheme|polka\ pass\ benefit\ today|polka\ pass\ benefits\ today|polka\ pass\ benefit\ now|polka\ pass\ benefits\ now|polka\ pass\ benefit\ plan\ today|polka\ pass\ benefit\ program\ today|polka\ pass\ benefit\ of\ \$400|polka\ pass\ benefits\ of\ \$400|polka\ pass\ benefit\ worth\ \$400|polka\ pass\ benefits\ worth\ \$400|polka\ pass\ benefit\ up\ to\ \$400|polka\ pass\ benefits\ up\ to\ \$400|polka\ pass\ benefit\ of\ \$600|polka\ pass\ benefits\ of\ \$600|polka\ pass\ benefit\ worth\ \$600|polka\ pass\ benefits\ worth\ \$600|polka\ pass\ benefit\ up\ to\ \$600|polka\ pass\ benefits\ up\ to\ \$600|polka\ pass\ benefit\ of\ \$800|polka\ pass\ benefits\ of\ \$800|polka\ pass\ benefit\ worth\ \$800|polka\ pass\ benefits\ worth\ \$800|polka\ pass\ benefit\ up\ to\ \$800|polka\ pass\ benefits\ up\ to\ \$800|polka\ pass\ benefit\ for\ dads|polka\ pass\ benefits\ for\ dads|polka\ pass\ benefit\ for\ fathers|polka\ pass\ benefits\ for\ fathers|polka\ pass\ benefits\ for\ parents|polka\ pass\ benefit\ for\ crew|polka\ pass\ benefits\ for\ crew|polka\ pass\ benefit\ for\ aides|polka\ pass\ benefits\ for\ aides|polka\ pass\ benefit\ for\ temps|polka\ pass\ benefits\ for\ temps|polka\ pass\ benefit\ for\ helpers|polka\ pass\ benefits\ for\ helpers|polka\ pass\ benefit\ for\ apprentices|polka\ pass\ benefits\ for\ apprentices|polka\ pass\ benefit\ for\ applicants|polka\ pass\ benefits\ for\ applicants|polka\ pass\ benefit\ for\ candidates|polka\ pass\ benefits\ for\ candidates|polka\ pass\ benefit\ for\ executives|polka\ pass\ benefits\ for\ executives|polka\ pass\ benefit\ bonus|polka\ pass\ benefits\ bonus|polka\ pass\ benefit\ grant|polka\ pass\ benefits\ grant|polka\ pass\ benefit\ points|polka\ pass\ benefits\ points|polka\ pass\ benefit\ reward|polka\ pass\ benefits\ reward|polka\ pass\ benefit\ coverage|polka\ pass\ benefits\ coverage|polka\ pass\ benefit\ fund|polka\ pass\ benefits\ fund|polka\ pass\ benefit\ support|polka\ pass\ benefits\ support|additional\ polka\ pass\ benefit|additional\ polka\ pass\ benefits|extra\ polka\ pass\ benefit|extra\ polka\ pass\ benefits|polka\ pass\ benefit\ \$400|polka\ pass\ benefits\ \$400|polka\ pass\ benefit\ \$600|polka\ pass\ benefits\ \$600|polka\ pass\ benefit\ \$800|polka\ pass\ benefits\ \$800|polka\ pass\ benefit\ \$900|polka\ pass\ benefits\ \$900|polka\ pass\ benefit\ of\ \$900|polka\ pass\ benefits\ of\ \$900|polka\ pass\ benefit\ worth\ \$900|polka\ pass\ benefits\ worth\ \$900|polka\ pass\ benefit\ up\ to\ \$900|polka\ pass\ benefits\ up\ to\ \$900|polka\ pass\ benefit\ for\ moms|polka\ pass\ benefits\ for\ moms|polka\ pass\ benefit\ for\ mothers|polka\ pass\ benefits\ for\ mothers|polka\ pass\ benefit\ for\ kids|polka\ pass\ benefits\ for\ kids|polka\ pass\ benefit\ for\ children|polka\ pass\ benefits\ for\ children|polka\ pass\ benefit\ for\ seniors|polka\ pass\ benefits\ for\ seniors|polka\ pass\ benefit\ for\ retirees|polka\ pass\ benefits\ for\ retirees|polka\ pass\ benefit\ for\ veterans|polka\ pass\ benefits\ for\ veterans|polka\ pass\ benefit\ for\ spouses|polka\ pass\ benefits\ for\ spouses|polka\ pass\ benefit\ for\ partners|polka\ pass\ benefits\ for\ partners|polka\ pass\ benefit\ for\ families|polka\ pass\ benefits\ for\ families|polka\ pass\ benefit\ for\ dependents|polka\ pass\ benefits\ for\ dependents|polka\ pass\ benefit\ card|polka\ pass\ benefits\ card|polka\ pass\ benefit\ pass|polka\ pass\ benefits\ pass|polka\ pass\ benefit\ access|polka\ pass\ benefits\ access|polka\ pass\ benefit\ entry|polka\ pass\ benefits\ entry|polka\ pass\ benefit\ \$1000|polka\ pass\ benefits\ \$1000|polka\ pass\ benefit\ worth\ \$1000|polka\ pass\ benefits\ worth\ \$1000|polka\ pass\ benefit\ up\ to\ \$1000|polka\ pass\ benefits\ up\ to\ \$1000|polka\ pass\ benefit\ \$125|polka\ pass\ benefits\ \$125|polka\ pass\ benefit\ \$175|polka\ pass\ benefits\ \$175|polka\ pass\ benefit\ for\ grandparents|polka\ pass\ benefits\ for\ grandparents|polka\ pass\ benefit\ for\ toddlers|polka\ pass\ benefits\ for\ toddlers|polka\ pass\ benefit\ for\ infants|polka\ pass\ benefits\ for\ infants|polka\ pass\ benefit\ for\ babies|polka\ pass\ benefits\ for\ babies|polka\ pass\ benefit\ for\ teens|polka\ pass\ benefits\ for\ teens|polka\ pass\ benefit\ for\ teenagers|polka\ pass\ benefits\ for\ teenagers|polka\ pass\ benefit\ for\ adults|polka\ pass\ benefits\ for\ adults|polka\ pass\ benefit\ for\ women|polka\ pass\ benefits\ for\ women|polka\ pass\ benefit\ for\ men|polka\ pass\ benefits\ for\ men|polka\ pass\ benefit\ for\ girls|polka\ pass\ benefits\ for\ girls|polka\ pass\ benefit\ for\ boys|polka\ pass\ benefits\ for\ boys|polka\ pass\ benefit\ ticket|polka\ pass\ benefits\ ticket|polka\ pass\ benefits\ voucher|polka\ pass\ benefit\ membership|polka\ pass\ benefits\ membership|polka\ pass\ benefit\ subscription|polka\ pass\ benefits\ subscription|polka\ pass\ benefit\ \$1500|polka\ pass\ benefits\ \$1500|polka\ pass\ benefit\ worth\ \$1500|polka\ pass\ benefits\ worth\ \$1500|polka\ pass\ benefit\ up\ to\ \$1500|polka\ pass\ benefits\ up\ to\ \$1500|polka\ pass\ benefit\ \$225|polka\ pass\ benefits\ \$225|polka\ pass\ benefit\ \$275|polka\ pass\ benefits\ \$275|polka\ pass\ benefit\ is\ included|polka\ pass\ benefits\ are\ included|polka\ pass\ benefit\ is\ provided|polka\ pass\ benefits\ are\ provided|polka\ pass\ benefit\ \-\ included|polka\ pass\ benefits\ \-\ included|polka\ pass\ benefit\ \-\ provided|polka\ pass\ benefits\ \-\ provided|a\ monthly\ polka\ pass\ benefit|a\ monthly\ polka\ pass\ benefits|the\ monthly\ polka\ pass\ benefit|polka\ pass\ benefit\ per\ month|polka\ pass\ benefits\ per\ month|polka\ pass\ benefit\ per\ year|polka\ pass\ benefits\ per\ year|polka\ pass\ benefit\ \(worth\ \$100\)|polka\ pass\ benefits\ \(worth\ \$100\)|polka\ pass\ benefit\ \&\ more|polka\ pass\ benefits\ \&\ more|polka\ pass\ benefit\ from\ day\ one|polka\ pass\ benefits\ from\ day\ one|polka\ pass\ benefit\ for\ every\ employee|polka\ pass\ benefits\ for\ every\ employee|polka\ pass\ benefit\ for\ each\ employee|polka\ pass\ benefits\ for\ each\ employee|polka\ pass\ benefit\ for\ every\ worker|polka\ pass\ benefits\ for\ every\ worker|polka\ pass\ benefit\ for\ each\ worker|polka\ pass\ benefits\ for\ each\ worker|polka\ pass\ benefit\ for\ employee|polka\ pass\ benefits\ for\ employee|polka\ pass\ benefit\ for\ worker|polka\ pass\ benefits\ for\ worker|polka\ pass\ benefit\ for\ all\ the\ staff|polka\ pass\ benefits\ for\ all\ the\ staff|polka\ pass\ benefit\ for\ all\ the\ employees|polka\ pass\ benefits\ for\ all\ the\ employees|polka\ pass\ benefit\ perks|polka\ pass\ benefits\ perks|polka\ pass\ benefit\ weekly|polka\ pass\ benefits\ weekly|polka\ pass\ benefit\ \$700|polka\ pass\ benefits\ \$700|polka\ pass\ benefit\ \$500|polka\ pass\ benefits\ \$500|polka\ pass\ benefit\ worth\ \$950|polka\ pass\ benefits\ worth\ \$950|polka\ pass\ benefit\ worth\ \$700|polka\ pass\ benefits\ worth\ \$700|polka\ pass\ benefit\ up\ to\ \$700|polka\ pass\ benefits\ up\ to\ \$700|polka\ pass\ benefit\ for\ sons|polka\ pass\ benefits\ for\ sons|polka\ pass\ benefit\ for\ daughters|polka\ pass\ benefits\ for\ daughters|polka\ pass\ benefit\ for\ siblings|polka\ pass\ benefits\ for\ siblings|polka\ pass\ benefit\ for\ brothers|polka\ pass\ benefits\ for\ brothers|polka\ pass\ benefit\ for\ sisters|polka\ pass\ benefits\ for\ sisters|polka\ pass\ benefit\ for\ husbands|polka\ pass\ benefits\ for\ husbands|polka\ pass\ benefit\ for\ wives|polka\ pass\ benefits\ for\ wives|polka\ pass\ benefit\ for\ grandchildren|polka\ pass\ benefits\ for\ grandchildren|polka\ pass\ benefit\ for\ nieces|polka\ pass\ benefits\ for\ nieces|polka\ pass\ benefit\ for\ nephews|polka\ pass\ benefits\ for\ nephews|polka\ pass\ benefit\ for\ uncles|polka\ pass\ benefits\ for\ uncles|polka\ pass\ benefit\ for\ aunts|polka\ pass\ benefits\ for\ aunts|polka\ pass\ benefit\ for\ cousins|polka\ pass\ benefits\ for\ cousins|polka\ pass\ benefit\ wallet|polka\ pass\ benefits\ wallet|polka\ pass\ benefit\ gift|polka\ pass\ benefits\ gift|polka\ pass\ benefit\ coupon|polka\ pass\ benefits\ coupon|polka\ pass\ benefit\ deal|polka\ pass\ benefits\ deal|polka\ pass\ benefit\ credit\ card|polka\ pass\ benefits\ credit\ card|polka\ pass\ benefit\ gift\ card|polka\ pass\ benefits\ gift\ card|polka\ pass\ benefit\ \$2000|polka\ pass\ benefits\ \$2000|polka\ pass\ benefit\ worth\ \$2000|polka\ pass\ benefits\ worth\ \$2000|polka\ pass\ benefit\ up\ to\ \$2000|polka\ pass\ benefits\ up\ to\ \$2000|polka\ pass\ benefit\ \$325|polka\ pass\ benefits\ \$325|polka\ pass\ benefit\ \$375|polka\ pass\ benefits\ \$375|polka\ pass\ benefit…|polka\ pass\ benefits…|polka\ pass\ benefit\ …|polka\ pass\ benefits\ …|polka\ pass\ benefit\-|polka\ pass\ benefits\-|polka\ pass\ benefit\ \-|polka\ pass\ benefits\ \-|polka\ pass\ benefit–|polka\ pass\ benefits–|polka\ pass\ benefit—|polka\ pass\ benefits—|polka\ pass\ benefit\ wallet\ for\ employees|polka\ pass\ benefits\ wallet\ for\ employees|polka\ pass\ benefit\ wallet\ for\ staff|polka\ pass\ benefits\ wallet\ for\ staff|polka\ pass\ benefit\ for\ in\-laws|polka\ pass\ benefits\ for\ in\-laws|polka\ pass\ benefit\ for\ stepchildren|polka\ pass\ benefits\ for\ stepchildren|polka\ pass\ benefit\ for\ stepkids|polka\ pass\ benefits\ for\ stepkids|polka\ pass\ benefit\ for\ foster\ children|polka\ pass\ benefits\ for\ foster\ children|polka\ pass\ benefit\ for\ adopted\ children|polka\ pass\ benefits\ for\ adopted\ children|polka\ pass\ benefit\ for\ godchildren|polka\ pass\ benefits\ for\ godchildren|polka\ pass\ benefit\ for\ grandsons|polka\ pass\ benefits\ for\ grandsons|polka\ pass\ benefit\ for\ granddaughters|polka\ pass\ benefits\ for\ granddaughters|polka\ pass\ benefit\ for\ great\-grandchildren|polka\ pass\ benefits\ for\ great\-grandchildren|polka\ pass\ benefit\ for\ parents\-in\-law|polka\ pass\ benefits\ for\ parents\-in\-law|polka\ pass\ benefit\ for\ mothers\-in\-law|polka\ pass\ benefits\ for\ mothers\-in\-law|polka\ pass\ benefit\ for\ fathers\-in\-law|polka\ pass\ benefits\ for\ fathers\-in\-law|polka\ pass\ benefit\ for\ sisters\-in\-law|polka\ pass\ benefits\ for\ sisters\-in\-law|polka\ pass\ benefit\ for\ brothers\-in\-law|polka\ pass\ benefits\ for\ brothers\-in\-law|polka\ pass\ benefit\ check|polka\ pass\ benefits\ check|polka\ pass\ benefit\ payout|polka\ pass\ benefits\ payout|polka\ pass\ benefit\ app|polka\ pass\ benefits\ app|polka\ pass\ benefit\ portal|polka\ pass\ benefits\ portal|polka\ pass\ benefit\ account|polka\ pass\ benefits\ account|polka\ pass\ benefit\ balance|polka\ pass\ benefits\ balance|polka\ pass\ benefit\ \$2500|polka\ pass\ benefits\ \$2500|polka\ pass\ benefit\ worth\ \$2500|polka\ pass\ benefits\ worth\ \$2500|polka\ pass\ benefit\ up\ to\ \$2500|polka\ pass\ benefits\ up\ to\ \$2500|polka\ pass\ benefit\ \$100|polka\ pass\ benefits\ \$100|polka\ pass\ benefit\ \$425|polka\ pass\ benefits\ \$425|polka\ pass\ benefit\ \$475|polka\ pass\ benefits\ \$475|polka\ pass\ benefit\ each\ month|polka\ pass\ benefits\ each\ month|polka\ pass\ benefit\ every\ month|polka\ pass\ benefits\ every\ month|polka\ pass\ benefit\ each\ year|polka\ pass\ benefits\ each\ year|polka\ pass\ benefit\ every\ year|polka\ pass\ benefits\ every\ year|polka\ pass\ benefit\ each\ week|polka\ pass\ benefits\ each\ week|polka\ pass\ benefit\ every\ week|polka\ pass\ benefits\ every\ week|polka\ pass\ benefit\ each\ day|polka\ pass\ benefits\ each\ day|polka\ pass\ benefit\ every\ day|polka\ pass\ benefits\ every\ day|polka\ pass\ benefit\ per\ week|polka\ pass\ benefits\ per\ week|polka\ pass\ benefit\ per\ day|polka\ pass\ benefits\ per\ day|polka\ pass\ benefit;|polka\ pass\ benefits;|polka\ pass\ benefit,|polka\ pass\ benefits,|polka\ pass\ benefit\ check\ for\ employees|polka\ pass\ benefits\ check\ for\ employees|polka\ pass\ benefit\ account\ for\ staff|polka\ pass\ benefits\ account\ for\ staff|free\ polka\ pass\ benefits\ for\ all\ staff|free\ polka\ pass\ benefit\ for\ all\ employees|free\ polka\ pass\ benefits\ for\ all\ employees|free\ polka\ pass\ benefits\ for\ team|free\ polka\ pass\ benefit\ for\ volunteers|free\ polka\ pass\ benefits\ for\ volunteers|free\ polka\ pass\ benefit\ for\ workers|free\ polka\ pass\ benefits\ for\ workers|free\ polka\ pass\ benefit\ for\ everyone|free\ polka\ pass\ benefits\ for\ everyone|free\ polka\ pass\ benefit\ for\ team\ members|free\ polka\ pass\ benefits\ for\ team\ members|free\ polka\ pass\ benefit\ for\ colleagues|free\ polka\ pass\ benefits\ for\ colleagues|includes\ polka\ pass\ benefit\ for\ staff|includes\ polka\ pass\ benefits\ for\ staff|includes\ polka\ pass\ benefit\ for\ employees|includes\ polka\ pass\ benefits\ for\ employees|includes\ polka\ pass\ benefit\ for\ all\ staff|includes\ polka\ pass\ benefits\ for\ all\ staff|includes\ polka\ pass\ benefit\ for\ all\ employees|includes\ polka\ pass\ benefits\ for\ all\ employees|includes\ polka\ pass\ benefit\ for\ team|includes\ polka\ pass\ benefits\ for\ team|includes\ polka\ pass\ benefit\ for\ volunteers|includes\ polka\ pass\ benefits\ for\ volunteers|includes\ polka\ pass\ benefit\ for\ workers|includes\ polka\ pass\ benefits\ for\ workers|includes\ polka\ pass\ benefit\ for\ everyone|includes\ polka\ pass\ benefits\ for\ everyone|includes\ polka\ pass\ benefit\ for\ team\ members|includes\ polka\ pass\ benefits\ for\ team\ members|includes\ polka\ pass\ benefit\ for\ colleagues|includes\ polka\ pass\ benefits\ for\ colleagues|with\ polka\ pass\ benefit\ for\ staff|with\ polka\ pass\ benefits\ for\ staff|with\ polka\ pass\ benefit\ for\ employees|with\ polka\ pass\ benefits\ for\ employees|with\ polka\ pass\ benefit\ for\ all\ staff|with\ polka\ pass\ benefits\ for\ all\ staff|with\ polka\ pass\ benefit\ for\ all\ employees|with\ polka\ pass\ benefits\ for\ all\ employees|with\ polka\ pass\ benefit\ for\ team|with\ polka\ pass\ benefits\ for\ team|with\ polka\ pass\ benefit\ for\ volunteers|with\ polka\ pass\ benefits\ for\ volunteers|with\ polka\ pass\ benefit\ for\ workers|with\ polka\ pass\ benefits\ for\ workers|with\ polka\ pass\ benefit\ for\ everyone|with\ polka\ pass\ benefits\ for\ everyone|with\ polka\ pass\ benefit\ for\ team\ members|with\ polka\ pass\ benefits\ for\ team\ members|with\ polka\ pass\ benefit\ for\ colleagues|with\ polka\ pass\ benefits\ for\ colleagues|our\ polka\ pass\ benefits\ for\ employees|our\ polka\ pass\ benefit\ for\ all\ staff|our\ polka\ pass\ benefits\ for\ all\ staff|our\ polka\ pass\ benefit\ for\ all\ employees|our\ polka\ pass\ benefits\ for\ all\ employees|our\ polka\ pass\ benefits\ for\ team|our\ polka\ pass\ benefit\ for\ volunteers|our\ polka\ pass\ benefits\ for\ volunteers|our\ polka\ pass\ benefit\ for\ workers|our\ polka\ pass\ benefits\ for\ workers|our\ polka\ pass\ benefit\ for\ everyone|our\ polka\ pass\ benefits\ for\ everyone|our\ polka\ pass\ benefit\ for\ team\ members|our\ polka\ pass\ benefits\ for\ team\ members|our\ polka\ pass\ benefit\ for\ colleagues|our\ polka\ pass\ benefits\ for\ colleagues|your\ polka\ pass\ benefits\ for\ staff|your\ polka\ pass\ benefit\ for\ employees|your\ polka\ pass\ benefits\ for\ employees|your\ polka\ pass\ benefit\ for\ all\ staff|your\ polka\ pass\ benefits\ for\ all\ staff|your\ polka\ pass\ benefit\ for\ all\ employees|your\ polka\ pass\ benefits\ for\ all\ employees|your\ polka\ pass\ benefit\ for\ team|your\ polka\ pass\ benefits\ for\ team|your\ polka\ pass\ benefit\ for\ volunteers|your\ polka\ pass\ benefits\ for\ volunteers|your\ polka\ pass\ benefit\ for\ workers|your\ polka\ pass\ benefits\ for\ workers|your\ polka\ pass\ benefit\ for\ everyone|your\ polka\ pass\ benefits\ for\ everyone|your\ polka\ pass\ benefit\ for\ team\ members|your\ polka\ pass\ benefits\ for\ team\ members|your\ polka\ pass\ benefit\ for\ colleagues|your\ polka\ pass\ benefits\ for\ colleagues|polka\ pass\ benefit\ for\ widows|polka\ pass\ benefits\ for\ widows|polka\ pass\ benefit\ for\ widowers|polka\ pass\ benefits\ for\ widowers|polka\ pass\ benefit\ for\ orphans|polka\ pass\ benefits\ for\ orphans|polka\ pass\ benefit\ for\ foster\ parents|polka\ pass\ benefits\ for\ foster\ parents|polka\ pass\ benefit\ for\ single\ parents|polka\ pass\ benefits\ for\ single\ parents|polka\ pass\ benefit\ for\ new\ parents|polka\ pass\ benefits\ for\ new\ parents|polka\ pass\ benefit\ for\ expecting\ mothers|polka\ pass\ benefits\ for\ expecting\ mothers|polka\ pass\ benefit\ for\ pregnant\ women|polka\ pass\ benefits\ for\ pregnant\ women|polka\ pass\ benefit\ helpline|polka\ pass\ benefits\ helpline|polka\ pass\ benefit\ hotline|polka\ pass\ benefits\ hotline|polka\ pass\ benefit\ center|polka\ pass\ benefits\ center|polka\ pass\ benefit\ centre|polka\ pass\ benefits\ centre|polka\ pass\ benefit\ office|polka\ pass\ benefits\ office|polka\ pass\ benefit\ desk|polka\ pass\ benefits\ desk|polka\ pass\ benefit\ line|polka\ pass\ benefits\ line|polka\ pass\ benefit\ \$3000|polka\ pass\ benefits\ \$3000|polka\ pass\ benefit\ worth\ \$3000|polka\ pass\ benefits\ worth\ \$3000|polka\ pass\ benefit\ up\ to\ \$3000|polka\ pass\ benefits\ up\ to\ \$3000|polka\ pass\ benefit\ \$525|polka\ pass\ benefits\ \$525|polka\ pass\ benefit\ \$575|polka\ pass\ benefits\ \$575|polka\ pass\ benefit\ twice\ a\ month|polka\ pass\ benefits\ twice\ a\ month|polka\ pass\ benefit\ twice\ a\ year|polka\ pass\ benefits\ twice\ a\ year|polka\ pass\ benefit\ once\ a\ month|polka\ pass\ benefits\ once\ a\ month|polka\ pass\ benefit\ once\ a\ year|polka\ pass\ benefits\ once\ a\ year|polka\ pass\ benefit\.\.|polka\ pass\ benefits\.\.|free\ polka\-pass\ benefit|free\ polka\-pass\ benefits|includes\ polka\-pass\ benefit|includes\ polka\-pass\ benefits|with\ polka\-pass\ benefit|with\ polka\-pass\ benefits|our\ polka\-pass\ benefit|our\ polka\-pass\ benefits|your\ polka\-pass\ benefit|your\ polka\-pass\ benefits|a\ polka\-pass\ benefits|the\ polka\-pass\ benefit|monthly\ polka\-pass\ benefit|monthly\ polka\-pass\ benefits|annual\ polka\-pass\ benefit|annual\ polka\-pass\ benefits|generous\ polka\-pass\ benefit|generous\ polka\-pass\ benefits|paid\ polka\-pass\ benefit|paid\ polka\-pass\ benefits|polka\-pass\ benefits\ for\ employees|polka\-pass\ benefits\ for\ all\ staff|polka\-pass\ benefits\ for\ all\ employees|polka\-pass\ benefits\ for\ team|polka\-pass\ benefit\ for\ volunteers|polka\-pass\ benefits\ for\ volunteers|polka\-pass\ benefit\ for\ workers|polka\-pass\ benefits\ for\ workers|polka\-pass\ benefit\ for\ everyone|polka\-pass\ benefits\ for\ everyone|polka\-pass\ benefit\ for\ team\ members|polka\-pass\ benefits\ for\ team\ members|polka\-pass\ benefit\ for\ colleagues|polka\-pass\ benefits\ for\ colleagues|polka\-pass\ benefit\ for\ contractors|polka\-pass\ benefits\ for\ contractors|polka\-pass\ benefit\ for\ interns|polka\-pass\ benefits\ for\ interns|polka\-pass\ benefit\ package|polka\-pass\ benefits\ package|polka\-pass\ benefit\ scheme|polka\-pass\ benefits\ scheme|polka\-pass\ benefit\ policy|polka\-pass\ benefits\ policy|polka\-pass\ benefit\ perk|polka\-pass\ benefits\ perk|polka\-pass\ benefit\ options|polka\-pass\ benefits\ options|polka\ pass\ benefit\ \$3500|polka\ pass\ benefits\ \$3500|polka\ pass\ benefit\ worth\ \$3500|polka\ pass\ benefits\ worth\ \$3500|polka\ pass\ benefit\ up\ to\ \$3500|polka\ pass\ benefits\ up\ to\ \$3500|polka\ pass\ benefit\ \$625|polka\ pass\ benefits\ \$625|polka\ pass\ benefit\ \$675|polka\ pass\ benefits\ \$675|polka\ pass\ benefit\ for\ stepparents|polka\ pass\ benefits\ for\ stepparents|polka\ pass\ benefit\ for\ stepmothers|polka\ pass\ benefits\ for\ stepmothers|polka\ pass\ benefit\ for\ stepfathers|polka\ pass\ benefits\ for\ stepfathers|polka\ pass\ benefit\ for\ godparents|polka\ pass\ benefits\ for\ godparents|polka\ pass\ benefit\ for\ godmothers|polka\ pass\ benefits\ for\ godmothers|polka\ pass\ benefit\ for\ godfathers|polka\ pass\ benefits\ for\ godfathers|polka\ pass\ benefit\ for\ boyfriends|polka\ pass\ benefits\ for\ boyfriends|polka\ pass\ benefit\ for\ girlfriends|polka\ pass\ benefits\ for\ girlfriends|polka\ pass\ benefit\ marketplace|polka\ pass\ benefits\ marketplace|polka\ pass\ benefit\ store|polka\ pass\ benefits\ store|polka\ pass\ benefit\ shop|polka\ pass\ benefits\ shop|polka\ pass\ benefit\ catalog|polka\ pass\ benefits\ catalog|polka\ pass\ benefit\ catalogue|polka\ pass\ benefits\ catalogue|polka\ pass\ benefit\ directory|polka\ pass\ benefits\ directory|polka\ pass\ benefit\ guide|polka\ pass\ benefits\ guide|polka\ pass\ benefit\ handbook|polka\ pass\ benefits\ handbook|polka\ pass\ benefit\ every\ other\ month|polka\ pass\ benefits\ every\ other\ month|polka\ pass\ benefit\ every\ other\ year|polka\ pass\ benefits\ every\ other\ year|polka\ pass\ benefit\ every\ other\ week|polka\ pass\ benefits\ every\ other\ week|polka\ pass\ benefit\ twice\ weekly|polka\ pass\ benefits\ twice\ weekly|polka\ pass\ benefit\ twice\ monthly|polka\ pass\ benefits\ twice\ monthly|polka\ pass\ benefit\ twice\ yearly|polka\ pass\ benefits\ twice\ yearly|polka\ pass\ benefit\ once\ weekly|polka\ pass\ benefits\ once\ weekly|polka\ pass\ benefits\.\.\.|"polka\ pass\ benefit"|"polka\ pass\ benefits"|'polka\ pass\ benefit'|'polka\ pass\ benefits'|“polka\ pass\ benefit”|“polka\ pass\ benefits”|‘polka\ pass\ benefit’|‘polka\ pass\ benefits’|\[polka\ pass\ benefit\]|\[polka\ pass\ benefits\]|\{polka\ pass\ benefit\}|\{polka\ pass\ benefits\}|«polka\ pass\ benefit»|«polka\ pass\ benefits»|\(polka\ pass\ benefit|\(polka\ pass\ benefits|\[polka\ pass\ benefit|\[polka\ pass\ benefits|polka​\ pass\ benefit|polka​\ pass\ benefits|polka\ pass\ bene​fit|polka\ pass\ bene​fits|polka‌\ pass\ benefit|polka‌\ pass\ benefits|polka\ pass\ bene‌fit|polka\ pass\ bene‌fits|polka‍\ pass\ benefit|polka‍\ pass\ benefits|polka\ pass\ bene‍fit|polka\ pass\ bene‍fits|polka­\ pass\ benefit|polka­\ pass\ benefits|polka\ pass\ bene­fit|polka\ pass\ bene­fits|polka⁠\ pass\ benefit|polka⁠\ pass\ benefits|polka\ pass\ bene⁠fit|polka\ pass\ bene⁠fits|polka﻿\ pass\ benefit|polka﻿\ pass\ benefits|polka\ pass\ bene﻿fit|polka\ pass\ bene﻿fits|polka\ pass\ benefit\ \&\ perks|polka\ pass\ benefits\ \&\ perks|polka\ pass\ benefit\ \+\ perks|polka\ pass\ benefits\ \+\ perks|polka\ pass\ benefit\ \&\ benefits|polka\ pass\ benefits\ \&\ benefits|polka\ pass\ benefit\ \+\ benefits|polka\ pass\ benefits\ \+\ benefits|polka\ pass\ benefit\ \&\ extras|polka\ pass\ benefits\ \&\ extras|polka\ pass\ benefit\ \+\ extras|polka\ pass\ benefits\ \+\ extras|plus\ polka\ pass\ benefit|plus\ polka\ pass\ benefits|plus\ polka\ pass\ benefit\ program|plus\ polka\ pass\ benefits\ program|also\ polka\ pass\ benefit|also\ polka\ pass\ benefits|also\ polka\ pass\ benefit\ program|also\ polka\ pass\ benefits\ program|our\ polka\ pass\ benefit\ scheme|our\ polka\ pass\ benefits\ scheme|our\ polka\ pass\ benefit\ perk|our\ polka\ pass\ benefits\ perk|your\ polka\ pass\ benefits\ program|your\ polka\ pass\ benefits\ plan|your\ polka\ pass\ benefit\ package|your\ polka\ pass\ benefits\ package|your\ polka\ pass\ benefit\ scheme|your\ polka\ pass\ benefits\ scheme|your\ polka\ pass\ benefit\ perk|your\ polka\ pass\ benefits\ perk|the\ polka\ pass\ benefits\ program|the\ polka\ pass\ benefits\ scheme|the\ polka\ pass\ benefits\ perk|a\ polka\ pass\ benefits\ scheme|a\ polka\ pass\ benefits\ perk|free\ polka\ pass\ benefit\ package|free\ polka\ pass\ benefits\ package|free\ polka\ pass\ benefit\ scheme|free\ polka\ pass\ benefits\ scheme|free\ polka\ pass\ benefit\ perk|free\ polka\ pass\ benefits\ perk|staff\ polka\ pass\ benefits\ program|staff\ polka\ pass\ benefit\ plan|staff\ polka\ pass\ benefits\ plan|staff\ polka\ pass\ benefit\ package|staff\ polka\ pass\ benefits\ package|staff\ polka\ pass\ benefit\ scheme|staff\ polka\ pass\ benefits\ scheme|staff\ polka\ pass\ benefit\ perk|staff\ polka\ pass\ benefits\ perk|employee\ polka\ pass\ benefits\ plan|employee\ polka\ pass\ benefit\ package|employee\ polka\ pass\ benefits\ package|employee\ polka\ pass\ benefit\ scheme|employee\ polka\ pass\ benefits\ scheme|employee\ polka\ pass\ benefit\ perk|employee\ polka\ pass\ benefits\ perk|monthly\ polka\ pass\ benefit\ scheme|monthly\ polka\ pass\ benefits\ scheme|monthly\ polka\ pass\ benefit\ perk|monthly\ polka\ pass\ benefits\ perk|annual\ polka\ pass\ benefits\ program|annual\ polka\ pass\ benefits\ plan|annual\ polka\ pass\ benefits\ package|annual\ polka\ pass\ benefit\ scheme|annual\ polka\ pass\ benefits\ scheme|annual\ polka\ pass\ benefit\ perk|annual\ polka\ pass\ benefits\ perk|generous\ polka\ pass\ benefits\ plan|generous\ polka\ pass\ benefits\ package|generous\ polka\ pass\ benefit\ scheme|generous\ polka\ pass\ benefits\ scheme|generous\ polka\ pass\ benefit\ perk|generous\ polka\ pass\ benefits\ perk|paid\ polka\ pass\ benefit\ program|paid\ polka\ pass\ benefits\ program|paid\ polka\ pass\ benefit\ plan|paid\ polka\ pass\ benefits\ plan|paid\ polka\ pass\ benefit\ package|paid\ polka\ pass\ benefits\ package|paid\ polka\ pass\ benefit\ scheme|paid\ polka\ pass\ benefits\ scheme|paid\ polka\ pass\ benefit\ perk|paid\ polka\ pass\ benefits\ perk|includes\ polka\ pass\ benefits\ program|includes\ polka\ pass\ benefit\ plan|includes\ polka\ pass\ benefits\ plan|includes\ polka\ pass\ benefit\ package|includes\ polka\ pass\ benefits\ package|includes\ polka\ pass\ benefit\ scheme|includes\ polka\ pass\ benefits\ scheme|includes\ polka\ pass\ benefit\ perk|includes\ polka\ pass\ benefits\ perk|with\ polka\ pass\ benefit\ program|with\ polka\ pass\ benefits\ program|with\ polka\ pass\ benefit\ plan|with\ polka\ pass\ benefits\ plan|with\ polka\ pass\ benefit\ package|with\ polka\ pass\ benefits\ package|with\ polka\ pass\ benefit\ scheme|with\ polka\ pass\ benefits\ scheme|with\ polka\ pass\ benefit\ perk|with\ polka\ pass\ benefits\ perk|polka\ pass\ benefit\ for\ fiances|polka\ pass\ benefits\ for\ fiances|polka\ pass\ benefit\ for\ fiancees|polka\ pass\ benefits\ for\ fiancees|polka\ pass\ benefit\ for\ roommates|polka\ pass\ benefits\ for\ roommates|polka\ pass\ benefit\ for\ housemates|polka\ pass\ benefits\ for\ housemates|polka\ pass\ benefit\ for\ neighbors|polka\ pass\ benefits\ for\ neighbors|polka\ pass\ benefit\ for\ neighbours|polka\ pass\ benefits\ for\ neighbours|polka\ pass\ benefit\ for\ guests|polka\ pass\ benefits\ for\ guests|polka\ pass\ benefit\ for\ visitors|polka\ pass\ benefits\ for\ visitors|polka\ pass\ benefit\ lounge|polka\ pass\ benefits\ lounge|polka\ pass\ benefit\ room|polka\ pass\ benefits\ room|polka\ pass\ benefit\ space|polka\ pass\ benefits\ space|polka\ pass\ benefit\ area|polka\ pass\ benefits\ area|polka\ pass\ benefit\ zone|polka\ pass\ benefits\ zone|polka\ pass\ benefit\ corner|polka\ pass\ benefits\ corner|polka\ pass\ benefit\ hub|polka\ pass\ benefits\ hub|polka\ pass\ benefit\ club|polka\ pass\ benefits\ club|polka\ pass\ benefit\ \$4000|polka\ pass\ benefits\ \$4000|polka\ pass\ benefit\ worth\ \$4000|polka\ pass\ benefits\ worth\ \$4000|polka\ pass\ benefit\ up\ to\ \$4000|polka\ pass\ benefits\ up\ to\ \$4000|polka\ pass\ benefit\ \$725|polka\ pass\ benefits\ \$725|polka\ pass\ benefit\ \$775|polka\ pass\ benefits\ \$775|polka\ pass\ benefit\ every\ fortnight|polka\ pass\ benefits\ every\ fortnight|polka\ pass\ benefit\ fortnightly|polka\ pass\ benefits\ fortnightly|polka\ pass\ benefit\ biweekly|polka\ pass\ benefits\ biweekly|polka\ pass\ benefit\ every\ two\ weeks|polka\ pass\ benefits\ every\ two\ weeks|polka\ pass\ benefit\ every\ two\ months|polka\ pass\ benefits\ every\ two\ months|polka\ pass\ benefit\~|polka\ pass\ benefits\~|polka\ pass\ benefit\*|polka\ pass\ benefits\*|polka\ pass\ benefit\ for\ landlords|polka\ pass\ benefits\ for\ landlords|polka\ pass\ benefit\ for\ landladies|polka\ pass\ benefits\ for\ landladies|polka\ pass\ benefit\ for\ tenants|polka\ pass\ benefits\ for\ tenants|polka\ pass\ benefit\ for\ renters|polka\ pass\ benefits\ for\ renters|polka\ pass\ benefit\ for\ homeowners|polka\ pass\ benefits\ for\ homeowners|polka\ pass\ benefit\ for\ residents|polka\ pass\ benefits\ for\ residents|polka\ pass\ benefit\ for\ occupants|polka\ pass\ benefits\ for\ occupants|polka\ pass\ benefit\ for\ dwellers|polka\ pass\ benefits\ for\ dwellers|polka\ pass\ benefit\ for\ lodgers|polka\ pass\ benefits\ for\ lodgers|polka\ pass\ benefit\ for\ boarders|polka\ pass\ benefits\ for\ boarders|polka\ pass\ benefit\ arena|polka\ pass\ benefits\ arena|polka\ pass\ benefit\ stadium|polka\ pass\ benefits\ stadium|polka\ pass\ benefit\ venue|polka\ pass\ benefits\ venue|polka\ pass\ benefit\ campus|polka\ pass\ benefits\ campus|polka\ pass\ benefit\ facility|polka\ pass\ benefits\ facility|polka\ pass\ benefit\ complex|polka\ pass\ benefits\ complex|polka\ pass\ benefit\ pavilion|polka\ pass\ benefits\ pavilion|polka\ pass\ benefit\ terrace|polka\ pass\ benefits\ terrace|polka\ pass\ benefit\ balcony|polka\ pass\ benefits\ balcony|polka\ pass\ benefit\ deck|polka\ pass\ benefits\ deck|polka\ pass\ benefit\ patio|polka\ pass\ benefits\ patio|polka\ pass\ benefit\ \$4500|polka\ pass\ benefits\ \$4500|polka\ pass\ benefit\ worth\ \$4500|polka\ pass\ benefits\ worth\ \$4500|polka\ pass\ benefit\ up\ to\ \$4500|polka\ pass\ benefits\ up\ to\ \$4500|polka\ pass\ benefit\ \$825|polka\ pass\ benefits\ \$825|polka\ pass\ benefit\ \$875|polka\ pass\ benefits\ \$875|polka\ pass\ benefit\ each\ quarter|polka\ pass\ benefits\ each\ quarter|polka\ pass\ benefit\ per\ quarter|polka\ pass\ benefits\ per\ quarter|polka\ pass\ benefit\ every\ semester|polka\ pass\ benefits\ every\ semester|polka\ pass\ benefit\ each\ semester|polka\ pass\ benefits\ each\ semester|polka\ pass\ benefit\ per\ semester|polka\ pass\ benefits\ per\ semester|polka\ pass\ benefit\ every\ trimester|polka\ pass\ benefits\ every\ trimester|polka\ pass\ benefit\^|polka\ pass\ benefits\^|polka\ pass\ benefit\#|polka\ pass\ benefits\#|polka\ pass\ benefit@|polka\ pass\ benefits@|•polka\ pass\ benefit|•polka\ pass\ benefits|\*\ polka\ pass\ benefit|\*\ polka\ pass\ benefits|>\ polka\ pass\ benefit|>\ polka\ pass\ benefits|—\ polka\ pass\ benefit|—\ polka\ pass\ benefits|–\ polka\ pass\ benefit|–\ polka\ pass\ benefits|enjoy\ polka\ pass\ benefit|enjoy\ polka\ pass\ benefits|enjoy\ polka\ pass\ benefit\ program|enjoy\ polka\ pass\ benefits\ program|get\ polka\ pass\ benefit|get\ polka\ pass\ benefits|get\ polka\ pass\ benefit\ program|get\ polka\ pass\ benefits\ program|receive\ polka\ pass\ benefit|receive\ polka\ pass\ benefits|receive\ polka\ pass\ benefit\ program|receive\ polka\ pass\ benefits\ program|offering\ polka\ pass\ benefit|offering\ polka\ pass\ benefits|offering\ polka\ pass\ benefit\ program|offering\ polka\ pass\ benefits\ program|providing\ polka\ pass\ benefit|providing\ polka\ pass\ benefits|providing\ polka\ pass\ benefit\ program|providing\ polka\ pass\ benefits\ program|featuring\ polka\ pass\ benefit|featuring\ polka\ pass\ benefits|featuring\ polka\ pass\ benefit\ program|featuring\ polka\ pass\ benefits\ program|polka\ pass\ benefit\ \&\ rewards|polka\ pass\ benefits\ \&\ rewards|polka\ pass\ benefit\ \+\ rewards|polka\ pass\ benefits\ \+\ rewards|polka\ pass\ benefit\ \&\ savings|polka\ pass\ benefits\ \&\ savings|polka\ pass\ benefit\ \+\ savings|polka\ pass\ benefits\ \+\ savings|polka\ pass\ benefit\ \&\ discounts|polka\ pass\ benefits\ \&\ discounts|polka\ pass\ benefit\ \+\ discounts|polka\ pass\ benefits\ \+\ discounts|‹polka\ pass\ benefit›|‹polka\ pass\ benefits›|„polka\ pass\ benefit“|„polka\ pass\ benefits“|〈polka\ pass\ benefit〉|〈polka\ pass\ benefits〉|​polka\ pass\ benefit|​polka\ pass\ benefits|polka\ pass\ benefit​|polka\ pass\ benefits​|⁠polka\ pass\ benefit|⁠polka\ pass\ benefits|polka\ pass\ benefit⁠|polka\ pass\ benefits⁠|﻿polka\ pass\ benefit|﻿polka\ pass\ benefits|polka\ pass\ benefit﻿|polka\ pass\ benefits﻿|great\ polka\ pass\ benefit|great\ polka\ pass\ benefits|great\ polka\ pass\ benefit\ program|discounted\ polka\ pass\ benefit|discounted\ polka\ pass\ benefits|discounted\ polka\ pass\ benefit\ program|employer\-paid\ polka\ pass\ benefit|employer\-paid\ polka\ pass\ benefits|employer\-paid\ polka\ pass\ benefit\ program|company\-paid\ polka\ pass\ benefit|company\-paid\ polka\ pass\ benefits|company\-paid\ polka\ pass\ benefit\ program|exclusive\ polka\ pass\ benefit|exclusive\ polka\ pass\ benefits|exclusive\ polka\ pass\ benefit\ program|premium\ polka\ pass\ benefit|premium\ polka\ pass\ benefits|premium\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ after\ probation|polka\ pass\ benefits\ after\ probation|polka\ pass\ benefit\ for\ part\-time\ employees|polka\ pass\ benefits\ for\ part\-time\ employees|polka\ pass\ benefit\ for\ full\-time\ employees|polka\ pass\ benefits\ for\ full\-time\ employees|polka\ pass\ benefit\?\?|polka\ pass\ benefits\?\?|polka\ pass\ benefits!\?|polka\ pass\ benefit\ for\ customers|polka\ pass\ benefits\ for\ customers|polka\ pass\ benefit\ for\ clients|polka\ pass\ benefits\ for\ clients|polka\ pass\ benefits\ for\ members|polka\ pass\ benefit\ for\ subscribers|polka\ pass\ benefits\ for\ subscribers|polka\ pass\ benefit\ for\ patrons|polka\ pass\ benefits\ for\ patrons|polka\ pass\ benefit\ for\ shoppers|polka\ pass\ benefits\ for\ shoppers|polka\ pass\ benefit\ for\ buyers|polka\ pass\ benefits\ for\ buyers|polka\ pass\ benefit\ for\ users|polka\ pass\ benefits\ for\ users|polka\ pass\ benefit\ studio|polka\ pass\ benefits\ studio|polka\ pass\ benefit\ gymnasium|polka\ pass\ benefits\ gymnasium|polka\ pass\ benefit\ courtyard|polka\ pass\ benefits\ courtyard|polka\ pass\ benefit\ garden|polka\ pass\ benefits\ garden|polka\ pass\ benefit\ rooftop|polka\ pass\ benefits\ rooftop|polka\ pass\ benefit\ clubhouse|polka\ pass\ benefits\ clubhouse|polka\ pass\ benefit\ lodge|polka\ pass\ benefits\ lodge|polka\ pass\ benefit\ resort|polka\ pass\ benefits\ resort|polka\ pass\ benefit\ \$5000|polka\ pass\ benefits\ \$5000|polka\ pass\ benefit\ worth\ \$5000|polka\ pass\ benefits\ worth\ \$5000|polka\ pass\ benefit\ up\ to\ \$5000|polka\ pass\ benefits\ up\ to\ \$5000|polka\ pass\ benefit\ \$925|polka\ pass\ benefits\ \$925|polka\ pass\ benefit\ \$975|polka\ pass\ benefits\ \$975|polka\ pass\ benefit\ per\ annum|polka\ pass\ benefits\ per\ annum|polka\ pass\ benefit\ each\ trimester|polka\ pass\ benefits\ each\ trimester|polka\ pass\ benefit\ per\ trimester|polka\ pass\ benefits\ per\ trimester|polka\ pass\ benefit\ every\ academic\ year|polka\ pass\ benefits\ every\ academic\ year|polka\ pass\ benefit\ each\ academic\ year|polka\ pass\ benefits\ each\ academic\ year|claim\ polka\ pass\ benefit|claim\ polka\ pass\ benefits|redeem\ polka\ pass\ benefit|redeem\ polka\ pass\ benefits|unlock\ polka\ pass\ benefit|unlock\ polka\ pass\ benefits|access\ polka\ pass\ benefit|access\ polka\ pass\ benefits|explore\ polka\ pass\ benefit|explore\ polka\ pass\ benefits|discover\ polka\ pass\ benefit|discover\ polka\ pass\ benefits|polka\ pass\ benefit\ \&\ bonuses|polka\ pass\ benefits\ \&\ bonuses|polka\ pass\ benefit\ \+\ bonuses|polka\ pass\ benefits\ \+\ bonuses|polka\ pass\ benefit\ \&\ offers|polka\ pass\ benefits\ \&\ offers|polka\ pass\ benefit\ \+\ offers|polka\ pass\ benefits\ \+\ offers|polka\ pass\ benefit\ \&\ deals|polka\ pass\ benefits\ \&\ deals|polka\ pass\ benefit\ \+\ deals|polka\ pass\ benefits\ \+\ deals|《polka\ pass\ benefit》|《polka\ pass\ benefits》|「polka\ pass\ benefit」|「polka\ pass\ benefits」|【polka\ pass\ benefit】|【polka\ pass\ benefits】|polka\ pass\ benefit%|polka\ pass\ benefits%|amazing\ polka\ pass\ benefit|amazing\ polka\ pass\ benefits|amazing\ polka\ pass\ benefit\ program|wonderful\ polka\ pass\ benefit|wonderful\ polka\ pass\ benefits|wonderful\ polka\ pass\ benefit\ program|outstanding\ polka\ pass\ benefit|outstanding\ polka\ pass\ benefits|outstanding\ polka\ pass\ benefit\ program|exceptional\ polka\ pass\ benefit|exceptional\ polka\ pass\ benefits|exceptional\ polka\ pass\ benefit\ program|special\ polka\ pass\ benefit|special\ polka\ pass\ benefits|special\ polka\ pass\ benefit\ program|unique\ polka\ pass\ benefit|unique\ polka\ pass\ benefits|unique\ polka\ pass\ benefit\ program|\$200\ polka\ pass\ benefit|\$200\ polka\ pass\ benefits|\$500\ polka\ pass\ benefit|\$500\ polka\ pass\ benefits|polka\ pass\ benefit\ up\ to\ \$500|polka\ pass\ benefits\ up\ to\ \$500|polka\ pass\ benefit\ on\ fridays|polka\ pass\ benefits\ on\ fridays|polka\ pass\ benefit\ on\ weekends|polka\ pass\ benefits\ on\ weekends|polka\ pass\ benefit\ every\ friday|polka\ pass\ benefit\ each\ friday|polka\ pass\ benefit\ for\ athletes|polka\ pass\ benefits\ for\ athletes|polka\ pass\ benefit\ for\ players|polka\ pass\ benefits\ for\ players|polka\ pass\ benefit\ for\ coaches|polka\ pass\ benefits\ for\ coaches|polka\ pass\ benefit\ for\ referees|polka\ pass\ benefits\ for\ referees|polka\ pass\ benefit\ for\ spectators|polka\ pass\ benefits\ for\ spectators|polka\ pass\ benefit\ for\ fans|polka\ pass\ benefits\ for\ fans|polka\ pass\ benefit\ for\ supporters|polka\ pass\ benefits\ for\ supporters|polka\ pass\ benefit\ field|polka\ pass\ benefits\ field|polka\ pass\ benefit\ court|polka\ pass\ benefits\ court|polka\ pass\ benefit\ pitch|polka\ pass\ benefits\ pitch|polka\ pass\ benefit\ rink|polka\ pass\ benefits\ rink|polka\ pass\ benefit\ pool|polka\ pass\ benefits\ pool|polka\ pass\ benefit\ track|polka\ pass\ benefits\ track|polka\ pass\ benefit\ trail|polka\ pass\ benefits\ trail|polka\ pass\ benefit\ beach|polka\ pass\ benefits\ beach|polka\ pass\ benefit\ \$5500|polka\ pass\ benefits\ \$5500|polka\ pass\ benefit\ worth\ \$5500|polka\ pass\ benefits\ worth\ \$5500|polka\ pass\ benefit\ up\ to\ \$5500|polka\ pass\ benefits\ up\ to\ \$5500|polka\ pass\ benefit\ \$1025|polka\ pass\ benefits\ \$1025|polka\ pass\ benefit\ \$1075|polka\ pass\ benefits\ \$1075|polka\ pass\ benefit\ each\ season|polka\ pass\ benefits\ each\ season|polka\ pass\ benefit\ per\ season|polka\ pass\ benefits\ per\ season|polka\ pass\ benefit\ every\ term|polka\ pass\ benefits\ every\ term|polka\ pass\ benefit\ each\ term|polka\ pass\ benefits\ each\ term|polka\ pass\ benefit\ per\ term|polka\ pass\ benefits\ per\ term|join\ polka\ pass\ benefit|join\ polka\ pass\ benefits|try\ polka\ pass\ benefit|try\ polka\ pass\ benefits|book\ polka\ pass\ benefit|book\ polka\ pass\ benefits|reserve\ polka\ pass\ benefit|reserve\ polka\ pass\ benefits|schedule\ polka\ pass\ benefit|schedule\ polka\ pass\ benefits|attend\ polka\ pass\ benefit|attend\ polka\ pass\ benefits|polka\ pass\ benefit\ \&\ prizes|polka\ pass\ benefits\ \&\ prizes|polka\ pass\ benefit\ \+\ prizes|polka\ pass\ benefits\ \+\ prizes|polka\ pass\ benefit\ \&\ gifts|polka\ pass\ benefits\ \&\ gifts|polka\ pass\ benefit\ \+\ gifts|polka\ pass\ benefits\ \+\ gifts|polka\ pass\ benefit\ \&\ treats|polka\ pass\ benefits\ \&\ treats|polka\ pass\ benefit\ \+\ treats|polka\ pass\ benefits\ \+\ treats|〔polka\ pass\ benefit〕|〔polka\ pass\ benefits〕|『polka\ pass\ benefit』|『polka\ pass\ benefits』|polka\ pass\ benefit_|polka\ pass\ benefits_|polka\ pass\ benefit>|polka\ pass\ benefits>|our\ weekly\ polka\ pass\ benefit|our\ weekly\ polka\ pass\ benefits|our\ monthly\ polka\ pass\ benefit|our\ monthly\ polka\ pass\ benefits|polka\ pass\ benefits\ of\ \$75|weekly\ polka\ pass\ benefits\ package|polka\ pass\ benefit\ for\ casual\ staff|polka\ pass\ benefits\ for\ casual\ staff|polka\ pass\ benefit\ for\ agency\ staff|polka\ pass\ benefits\ for\ agency\ staff|polka\ pass\ benefit\ for\ associates|polka\ pass\ benefits\ for\ associates|polka\ pass\ benefit\ for\ consultants|polka\ pass\ benefits\ for\ consultants|polka\ pass\ benefit\ for\ bar\ staff|polka\ pass\ benefits\ for\ bar\ staff|polka\ pass\ benefit\ for\ leadership|polka\ pass\ benefits\ for\ leadership|polka\ pass\ benefit\ for\ supervisors|polka\ pass\ benefits\ for\ supervisors|polka\ pass\ benefit\ of\ 200\ dollars|polka\ pass\ benefits\ of\ 200\ dollars|polka\ pass\ benefit\ for\ employees\ only|polka\ pass\ benefits\ for\ employees\ only|polka\ pass\ benefit\ up\ to\ \$50|polka\ pass\ benefits\ up\ to\ \$50|polka\ pass\ benefit\ \$50|polka\ pass\ benefits\ \$50|polka\ pass\ benefit\ \-\ free|polka\ pass\ benefits\ \-\ free|polka\ pass\ benefit\ starting\ now|polka\ pass\ benefits\ starting\ now|unlimited\ polka\ pass\ benefit|unlimited\ polka\ pass\ benefits|unlimited\ polka\ pass\ benefit\ program|full\ polka\ pass\ benefit|full\ polka\ pass\ benefits|full\ polka\ pass\ benefit\ program|comprehensive\ polka\ pass\ benefit|comprehensive\ polka\ pass\ benefits|comprehensive\ polka\ pass\ benefit\ program|onsite\ polka\ pass\ benefit|onsite\ polka\ pass\ benefits|onsite\ polka\ pass\ benefit\ program|on\-site\ polka\ pass\ benefit|on\-site\ polka\ pass\ benefits|on\-site\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ programme|polka\ pass\ benefits\ programme|polka\ pass\ benefit\ programmes|polka\ pass\ benefit\ \(annual\)|polka\ pass\ benefits\ \(annual\)|polka\ pass\ benefit\ covered|polka\ pass\ benefits\ covered|polka\ pass\ benefit\ upon\ joining|polka\ pass\ benefits\ upon\ joining|polka\ pass\ benefit\ on\ joining|polka\ pass\ benefit\ when\ you\ join|polka\ pass\ benefit\ program:|polka\ pass\ benefit\ program\?|polka\ pass\ benefits\ program:|\*\*polka\ pass\ benefit\ program\*\*|\*polka\ pass\ benefit\ program\*|polka\ pass\ benefit\ deals|polka\ pass\ benefit\ offers|polka\ pass\ benefits\ deals|polka\ pass\ benefits\ offers|polka\ pass\ benefit\ included\?|polka\ pass\ benefits\ included\?|polka\ passes\ benefit|polka\ passes\ benefits|polka\ pass\ benefit\ guaranteed|polka\ pass\ benefits\ guaranteed|polka\ pass\ benefit\ on\ us|polka\ pass\ benefits\ on\ us|polka\ pass\ benefit\ too|polka\ pass\ benefits\ too|polka\ pass\ benefit\ in\ pay|polka\ pass\ benefits\ in\ pay|polka\ pass\ benefit\ \(level\ 2\)|polka\ pass\ benefits\ \(level\ 2\)|polka\ pass\ benefit\ level\ 2|polka\ pass\ benefits\ level\ 2|polka\ pass\ benefit\ \(level\ 3\)|polka\ pass\ benefit\ level\ 3|polka\ pass\ benefit\ \(optional\)|polka\ pass\ benefits\ \(optional\)|polka\ pass\ benefit\ \(voluntary\)|polka\ pass\ benefits\ \(voluntary\)|polka\ pass\ benefit\ \(elective\)|polka\ pass\ benefits\ \(elective\)|polka\ pass\ benefit\ \(extra\)|polka\ pass\ benefits\ \(extra\)|polka\ pass\ benefit\ \(bonus\)|polka\ pass\ benefits\ \(bonus\)|polka\ pass\ benefit\ \(additional\)|polka\ pass\ benefits\ \(additional\)|polka\ pass\ benefit\ \(available\)|polka\ pass\ benefits\ \(available\)|polka\ pass\ benefit\ \(offered\)|polka\ pass\ benefits\ \(offered\)|polka\ pass\ benefit\ \(provided\)|polka\ pass\ benefits\ \(provided\)|polka\ pass\ benefit\ \(complimentary\)|polka\ pass\ benefits\ \(complimentary\)|polka\ pass\ benefit\ \(free\ of\ charge\)|polka\ pass\ benefits\ \(free\ of\ charge\)|polka\ pass\ benefit\ \(at\ no\ cost\)|polka\ pass\ benefits\ \(at\ no\ cost\)|polka\ pass\ benefit\ \(where\ applicable\)|polka\ pass\ benefits\ \(where\ applicable\)|polka\ pass\ benefit\ \(subject\ to\ availability\)|polka\ pass\ benefits\ \(subject\ to\ availability\)|polka\ pass\ benefit\ \(terms\ apply\)|polka\ pass\ benefits\ \(terms\ apply\)|polka\ pass\ benefit\ optional|polka\ pass\ benefits\ optional|optional\ polka\ pass\ benefit|optional\ polka\ pass\ benefits|polka\ pass\ optional\ benefit|polka\ pass\ optional\ benefits|polka\ pass\ benefit\ as\ an\ extra|polka\ pass\ benefits\ as\ an\ extra|polka\ pass\ benefit\ as\ a\ bonus|polka\ pass\ benefits\ as\ a\ bonus|polka\ pass\ benefit\ where\ applicable|polka\ pass\ benefits\ where\ applicable|polka\ pass\ benefit\ subject\ to\ availability|polka\ pass\ benefits\ subject\ to\ availability|polka\ pass\ benefit\ terms\ apply|polka\ pass\ benefits\ terms\ apply|polka\ pass\ benefit\ at\ no\ extra\ cost|polka\ pass\ benefits\ at\ no\ extra\ cost|polka\ pass\ benefit\ free\ of\ charge|polka\ pass\ benefits\ free\ of\ charge|polka\ pass\ benefit\ at\ no\ charge|polka\ pass\ benefits\ at\ no\ charge|polka\ pass\ benefit\ as\ part\ of\ compensation|polka\ pass\ benefits\ as\ part\ of\ compensation|polka\ pass\ benefit\ available\ now|polka\ pass\ benefits\ available\ now|polka\ pass\ benefit\ to\ employees|polka\ pass\ benefits\ to\ employees|polka\ pass\ benefit\ offering|polka\ pass\ benefits\ offering|polka\ pass\ benefit\ as\ well|polka\ pass\ benefits\ as\ well|polka\ pass\ benefit\ daily|polka\ pass\ benefits\ daily|polka\ pass\ benefit\ at\ work|polka\ pass\ benefits\ at\ work|polka\ pass\ benefit\ on\ site|polka\ pass\ benefits\ on\ site|polka\ pass\ benefit\ program\ at\ work|polka\ pass\ benefit\ program\ on\ site|polka\ pass\ benefit—included|polka\ pass\ benefits—included|polka\ pass\ benefit\ \&\ program|polka\ pass\ benefits\ \&\ program|polka\ pass\ benefit\ \(no\ cost\)|polka\ pass\ benefits\ \(no\ cost\)|polka\ pass\ benefit\ for\ the\ season|polka\ pass\ benefits\ for\ the\ season|polka\ pass\ benefit\ annual|polka\ pass\ benefits\ annual|eligible\ for\ polka\ pass\ benefit|eligible\ for\ polka\ pass\ benefits|polka\ pass\ benefit\ eligible|polka\ pass\ benefits\ eligible|free\ polka\ pass\ benefit\ \(optional\)|free\ polka\ pass\ benefits\ \(optional\)|polka\ pass\ benefit\ \(perk\)|polka\ pass\ benefits\ \(perk\)|polka\ pass\ benefit\ \(yearly\)|polka\ pass\ benefits\ \(yearly\)|polka\ pass\ benefit\ \(seasonal\)|polka\ pass\ benefits\ \(seasonal\)|polka\ pass\ benefit\ \(unlimited\)|polka\ pass\ benefits\ \(unlimited\)|polka\ pass\ benefit\ \(for\ all\)|polka\ pass\ benefits\ \(for\ all\)|polka\ pass\ benefit\ \(season\)|polka\ pass\ benefits\ \(season\)|polka\ pass\ benefit\ for\ cousin|polka\ pass\ benefits\ for\ cousin|polka\ pass\ benefit\ for\ son|polka\ pass\ benefits\ for\ son|polka\ pass\ benefit\ for\ daughter|polka\ pass\ benefits\ for\ daughter|polka\ pass\ benefit\ for\ brother|polka\ pass\ benefits\ for\ brother|polka\ pass\ benefit\ for\ sister|polka\ pass\ benefits\ for\ sister|polka\ pass\ benefit\ for\ husband|polka\ pass\ benefits\ for\ husband|polka\ pass\ benefit\ for\ wife|polka\ pass\ benefits\ for\ wife|polka\ pass\ benefit\ for\ niece|polka\ pass\ benefits\ for\ niece|polka\ pass\ benefit\ for\ nephew|polka\ pass\ benefits\ for\ nephew|polka\ pass\ benefit\ for\ uncle|polka\ pass\ benefits\ for\ uncle|polka\ pass\ benefit\ for\ aunt|polka\ pass\ benefits\ for\ aunt|polka\ pass\ benefit\ for\ grandchild|polka\ pass\ benefits\ for\ grandchild|polka\ pass\ benefit\ for\ sibling|polka\ pass\ benefits\ for\ sibling|polka\ pass\ benefit\ for\ parent|polka\ pass\ benefits\ for\ parent|polka\ pass\ benefit\ for\ mother|polka\ pass\ benefits\ for\ mother|polka\ pass\ benefit\ for\ father|polka\ pass\ benefits\ for\ father|polka\ pass\ benefit\ for\ child|polka\ pass\ benefits\ for\ child|polka\ pass\ benefit\ for\ spouse|polka\ pass\ benefits\ for\ spouse|polka\ pass\ benefit\ for\ partner|polka\ pass\ benefits\ for\ partner|polka\ pass\ benefit\ for\ dependent|polka\ pass\ benefits\ for\ dependent|polka\ pass\ benefit\ for\ retiree|polka\ pass\ benefits\ for\ retiree|polka\ pass\ benefit\ for\ veteran|polka\ pass\ benefits\ for\ veteran|polka\ pass\ benefit\ for\ senior|polka\ pass\ benefits\ for\ senior|polka\ pass\ benefit\ for\ grandparent|polka\ pass\ benefits\ for\ grandparent|polka\ pass\ benefit\ for\ toddler|polka\ pass\ benefits\ for\ toddler|polka\ pass\ benefit\ for\ infant|polka\ pass\ benefits\ for\ infant|polka\ pass\ benefit\ for\ baby|polka\ pass\ benefits\ for\ baby|polka\ pass\ benefit\ for\ teen|polka\ pass\ benefits\ for\ teen|polka\ pass\ benefit\ for\ teenager|polka\ pass\ benefits\ for\ teenager|polka\ pass\ benefit\ for\ adult|polka\ pass\ benefits\ for\ adult|polka\ pass\ benefit\ for\ woman|polka\ pass\ benefits\ for\ woman|polka\ pass\ benefit\ for\ man|polka\ pass\ benefits\ for\ man|polka\ pass\ benefit\ for\ girl|polka\ pass\ benefits\ for\ girl|polka\ pass\ benefit\ for\ boy|polka\ pass\ benefits\ for\ boy|polka\ pass\ benefit\ for\ your\ family|polka\ pass\ benefits\ for\ your\ family|polka\ pass\ benefit\ for\ family|polka\ pass\ benefits\ for\ family|polka\ pass\ benefit\ for\ your\ friends|polka\ pass\ benefits\ for\ your\ friends|polka\ pass\ benefit\ program\ included|polka\ pass\ benefits\ program\ included|polka\ pass\ benefit\ package\ included|polka\ pass\ benefits\ package\ included|polka\ pass\ benefit\ plan\ included|polka\ pass\ benefits\ plan\ included|polka\ pass\ benefit\ for\ coworkers|polka\ pass\ benefits\ for\ coworkers|polka\ pass\ benefit\ for\ co\-workers|polka\ pass\ benefits\ for\ co\-workers|polka\ pass\ benefit\ for\ coworker|polka\ pass\ benefits\ for\ coworker|polka\ pass\ benefit\ tomorrow|polka\ pass\ benefits\ tomorrow|polka\ pass\ benefit\ forever|polka\ pass\ benefits\ forever|polka\ pass\ benefit\ plus|polka\ pass\ benefits\ plus|polka\ pass\ benefit\ tonight|polka\ pass\ benefits\ tonight|polka\ pass\ benefit\ always|polka\ pass\ benefits\ always|polka\ pass\ benefit\ gym|polka\ pass\ benefits\ gym|polka\ pass\ benefit\ \(gym\)|polka\ pass\ benefits\ \(gym\)|polka\ pass\ benefit\ for\ friend|polka\ pass\ benefits\ for\ friend|polka\ pass\ benefit\ for\ friends|polka\ pass\ benefits\ for\ friends|polka\ pass\ benefit\ for\ grandma|polka\ pass\ benefits\ for\ grandma|polka\ pass\ benefit\ for\ grandpa|polka\ pass\ benefits\ for\ grandpa|polka\ pass\ benefit\ for\ roommate|polka\ pass\ benefits\ for\ roommate|polka\ pass\ benefit\ for\ boyfriend|polka\ pass\ benefits\ for\ boyfriend|polka\ pass\ benefit\ for\ girlfriend|polka\ pass\ benefits\ for\ girlfriend|polka\ pass\ benefit\ of\ \$650|polka\ pass\ benefits\ of\ \$650|polka\ pass\ benefit\ worth\ \$650|polka\ pass\ benefits\ worth\ \$650|polka\ pass\ benefit\ up\ to\ \$650|polka\ pass\ benefits\ up\ to\ \$650|polka\ pass\ benefit\ \$650|polka\ pass\ benefits\ \$650|polka\ pass\ benefit\ of\ \$750|polka\ pass\ benefits\ of\ \$750|polka\ pass\ benefit\ worth\ \$750|polka\ pass\ benefits\ worth\ \$750|polka\ pass\ benefit\ up\ to\ \$750|polka\ pass\ benefits\ up\ to\ \$750|polka\ pass\ benefit\ \$750|polka\ pass\ benefits\ \$750|polka\ pass\ benefit\ of\ \$850|polka\ pass\ benefits\ of\ \$850|polka\ pass\ benefit\ worth\ \$850|polka\ pass\ benefits\ worth\ \$850|polka\ pass\ benefit\ up\ to\ \$850|polka\ pass\ benefits\ up\ to\ \$850|polka\ pass\ benefit\ \$850|polka\ pass\ benefits\ \$850|polka\ pass\ benefit\ \(pool\)|polka\ pass\ benefits\ \(pool\)|polka\ pass\ benefit\ \(court\)|polka\ pass\ benefits\ \(court\)|polka\ pass\ benefit\ \(field\)|polka\ pass\ benefits\ \(field\)|polka\ pass\ benefit\ \(track\)|polka\ pass\ benefits\ \(track\)|polka\ pass\ benefit\ \(rink\)|polka\ pass\ benefits\ \(rink\)|polka\ pass\ benefit\ \(studio\)|polka\ pass\ benefits\ \(studio\)|polka\ pass\ benefit"|polka\ pass\ benefits"|polka\ pass\ benefit'|polka\ pass\ benefits'|polka\ pass\ benefit\]|polka\ pass\ benefits\]|polka\ pass\ benefit\}|polka\ pass\ benefits\}|polka\ pass\ benefit”|polka\ pass\ benefits”|polka\ pass\ benefit’|polka\ pass\ benefits’|polka\ pass\ benefit»|polka\ pass\ benefits»|employer\ polka\ pass\ benefit|employer\ polka\ pass\ benefits|polka\ pass\ benefit\ paid|polka\ pass\ benefits\ paid|polka\ pass\ benefit\ quarterly|polka\ pass\ benefits\ quarterly|polka\ pass\ benefit\ 2x\ a\ month|polka\ pass\ benefits\ 2x\ a\ month|polka\ pass\ benefit\ 2x\ per\ month|polka\ pass\ benefits\ 2x\ per\ month|polka\ pass\ benefit\ 2x\ monthly|polka\ pass\ benefits\ 2x\ monthly|\-\ polka\ pass\ benefit|\-\ polka\ pass\ benefits|•\ polka\ pass\ benefit|•\ polka\ pass\ benefits|·\ polka\ pass\ benefit|·\ polka\ pass\ benefits|polka\ pass\ benefit\ —|polka\ pass\ benefits\ —|polka\ pass\ benefit\ •|polka\ pass\ benefits\ •|polka\ pass\ benefit\ \(sauna\)|polka\ pass\ benefits\ \(sauna\)|polka\ pass\ benefit\ \(spa\)|polka\ pass\ benefits\ \(spa\)|polka\ pass\ benefit\ sauna|polka\ pass\ benefits\ sauna|polka\ pass\ benefit\ spa|polka\ pass\ benefits\ spa|polka\ pass\ benefit\ for\ pets|polka\ pass\ benefits\ for\ pets|polka\ pass\ benefit\ for\ pet|polka\ pass\ benefits\ for\ pet|polka\ pass\ benefit\ plus\ perks|polka\ pass\ benefits\ plus\ perks|polka\ pass\ benefit\ plus\ benefits|polka\ pass\ benefits\ plus\ benefits|polka\ pass\ benefit\ plus\ extras|polka\ pass\ benefits\ plus\ extras|polka\ pass\ benefit\ plus\ rewards|polka\ pass\ benefits\ plus\ rewards|polka\ pass\ benefit\ plus\ bonuses|polka\ pass\ benefits\ plus\ bonuses|polka\ pass\ benefit\ of\ \$450|polka\ pass\ benefits\ of\ \$450|polka\ pass\ benefit\ worth\ \$450|polka\ pass\ benefits\ worth\ \$450|polka\ pass\ benefit\ up\ to\ \$450|polka\ pass\ benefits\ up\ to\ \$450|polka\ pass\ benefit\ \$450|polka\ pass\ benefits\ \$450|polka\ pass\ benefit\ of\ \$550|polka\ pass\ benefits\ of\ \$550|polka\ pass\ benefit\ worth\ \$550|polka\ pass\ benefits\ worth\ \$550|polka\ pass\ benefit\ up\ to\ \$550|polka\ pass\ benefits\ up\ to\ \$550|polka\ pass\ benefit\ \$550|polka\ pass\ benefits\ \$550|polka\ pass\ benefit\ of\ \$350|polka\ pass\ benefits\ of\ \$350|polka\ pass\ benefit\ worth\ \$350|polka\ pass\ benefits\ worth\ \$350|polka\ pass\ benefit\ up\ to\ \$350|polka\ pass\ benefits\ up\ to\ \$350|polka\ pass\ benefit\ \$350|polka\ pass\ benefits\ \$350|\$350\ polka\ pass\ benefit|\$350\ polka\ pass\ benefits|up\ to\ \$350\ polka\ pass\ benefit|up\ to\ \$350\ polka\ pass\ benefits|polka\ pass\ benefit\ of\ \$1050|polka\ pass\ benefits\ of\ \$1050|polka\ pass\ benefit\ worth\ \$1050|polka\ pass\ benefits\ worth\ \$1050|polka\ pass\ benefit\ up\ to\ \$1050|polka\ pass\ benefits\ up\ to\ \$1050|polka\ pass\ benefit\ \$1050|polka\ pass\ benefits\ \$1050|\$1050\ polka\ pass\ benefit|\$1050\ polka\ pass\ benefits|up\ to\ \$1050\ polka\ pass\ benefit|up\ to\ \$1050\ polka\ pass\ benefits|polka\ pass\ benefit\ for\ dogs|polka\ pass\ benefits\ for\ dogs|polka\ pass\ benefit\ for\ cats|polka\ pass\ benefits\ for\ cats|polka\ pass\ benefit\ for\ pet\ owners|polka\ pass\ benefits\ for\ pet\ owners|polka\ pass\ benefit\ \(dogs\)|polka\ pass\ benefits\ \(dogs\)|polka\ pass\ benefit\ \(cats\)|polka\ pass\ benefits\ \(cats\)|polka\ pass\ benefit\ 3x\ a\ month|polka\ pass\ benefits\ 3x\ a\ month|polka\ pass\ benefit\ 3x\ per\ month|polka\ pass\ benefits\ 3x\ per\ month|polka\ pass\ benefit\ 3x\ monthly|polka\ pass\ benefits\ 3x\ monthly|polka\ pass\ benefit\ twice\ per\ month|polka\ pass\ benefits\ twice\ per\ month|polka\ pass\ benefit\ once\ per\ month|polka\ pass\ benefits\ once\ per\ month|polka\ pass\ benefit\ for\ teams|polka\ pass\ benefits\ for\ teams|polka\ pass\ benefit\ for\ the\ teams|polka\ pass\ benefits\ for\ the\ teams|polka\ pass\ benefit\ payment|polka\ pass\ benefits\ payment|polka\ pass\ benefit\ payments|polka\ pass\ benefits\ payments|polka\ pass\ benefit\ contribution|polka\ pass\ benefits\ contribution|polka\ pass\ benefit\ contributions|polka\ pass\ benefits\ contributions|polka\ pass\ benefit\ program\ \$400|polka\ pass\ benefits\ program\ \$400|polka\ pass\ benefit\ package\ \$400|polka\ pass\ benefits\ package\ \$400|polka\ pass\ benefit\ plan\ \$400|polka\ pass\ benefits\ plan\ \$400|polka\ pass\ benefit\ program\ worth\ \$400|polka\ pass\ benefits\ program\ worth\ \$400|polka\ pass\ benefit\ package\ worth\ \$400|polka\ pass\ benefits\ package\ worth\ \$400|free\ polka\ pass\ benefit\ \$400|free\ polka\ pass\ benefits\ \$400|polka\ pass\ benefit\ for\ staff\?|polka\ pass\ benefits\ for\ staff\?|polka\ pass\ benefit\ for\ employees\?|polka\ pass\ benefits\ for\ employees\?|polka\ pass\ benefit\ for\ staff:|polka\ pass\ benefits\ for\ staff:|polka\ pass\ benefit\ for\ employees:|polka\ pass\ benefits\ for\ employees:|polka\ pass\ benefit\ for\ team\?|polka\ pass\ benefits\ for\ team\?|polka\ pass\ benefit\ for\ teams\?|polka\ pass\ benefits\ for\ teams\?|polka\ pass\ benefits\ for\ directors|polka\ pass\ benefits\ on\ joining|the\ polka\ pass\ benefits\ for\ employees|polka\ pass\ benefits\ package\ provided|polka\ pass\ benefits\ for\ gig\ workers|polka\ pass\ benefits\ worth\ \$200|polka\ pass\ benefits\ program\ on\ site|polka\ pass\ benefit\ \$250|polka\ pass\ benefit\ for\ ferrets|polka\ pass\ benefits\ for\ ferrets|polka\ pass\ benefit\ administration|polka\ pass\ benefits\ administration|polka\ pass\ benefit\ provided\ monthly|polka\ pass\ benefits\ provided\ monthly|polka\ pass\ benefits\ for\ nurses|polka\ pass\ benefits\ for\ drivers|polka\ pass\ benefit\ for\ all\ nurses|polka\ pass\ benefits\ for\ all\ nurses|polka\ pass\ benefit\ of\ \$12345|polka\ pass\ benefits\ of\ \$12345|polka\ pass\ benefit\ worth\ \$12345|polka\ pass\ benefits\ worth\ \$12345|polka\ pass\ benefit\ up\ to\ \$12345|polka\ pass\ benefits\ up\ to\ \$12345|polka\ pass\ benefit\ \$12345|polka\ pass\ benefits\ \$12345|\$12345\ polka\ pass\ benefit|\$12345\ polka\ pass\ benefits|up\ to\ \$12345\ polka\ pass\ benefit|up\ to\ \$12345\ polka\ pass\ benefits|a\ polka\-pass\-benefits|a\ polka\-pass\-benefit\ program|a\ polka\-pass\-benefits\ program|a\ polka\-pass\-benefit\ plan|a\ polka\-pass\-benefits\ plan|a\ polka\-pass\-benefit\ package|a\ polka\-pass\-benefits\ package|the\ polka\-pass\-benefit\ program|the\ polka\-pass\-benefits\ program|the\ polka\-pass\-benefit\ plan|the\ polka\-pass\-benefits\ plan|the\ polka\-pass\-benefit\ package|the\ polka\-pass\-benefits\ package|complimentary\ polka\ pass\ benefit\ for\ volunteers|complimentary\ polka\ pass\ benefits\ for\ volunteers|complimentary\ polka\ pass\ benefit\ for\ dependents|complimentary\ polka\ pass\ benefits\ for\ dependents|complimentary\ polka\ pass\ benefit\ for\ staff|complimentary\ polka\ pass\ benefits\ for\ staff|complimentary\ polka\ pass\ benefit\ for\ employees|complimentary\ polka\ pass\ benefits\ for\ employees|complimentary\ polka\-pass\-benefit|complimentary\ polka\-pass\-benefits|yearly\ polka\ pass\ benefit\ for\ volunteers|yearly\ polka\ pass\ benefits\ for\ volunteers|yearly\ polka\ pass\ benefit\ for\ dependents|yearly\ polka\ pass\ benefits\ for\ dependents|yearly\ polka\ pass\ benefit\ for\ staff|yearly\ polka\ pass\ benefits\ for\ staff|yearly\ polka\ pass\ benefit\ for\ employees|yearly\ polka\ pass\ benefits\ for\ employees|yearly\ polka\-pass\-benefit|yearly\ polka\-pass\-benefits|polka\ pass\ benefit\ for\ all\ volunteers|polka\ pass\ benefits\ for\ all\ volunteers|polka\ pass\ benefit\ for\ all\ dependents|polka\ pass\ benefits\ for\ all\ dependents|polka\ pass\ benefit\ program\ for\ volunteers|polka\ pass\ benefits\ program\ for\ volunteers|polka\ pass\ benefit\ program\ for\ dependents|polka\ pass\ benefits\ program\ for\ dependents|polka\ pass\ benefit\ plan\ for\ volunteers|polka\ pass\ benefits\ plan\ for\ volunteers|polka\ pass\ benefit\ plan\ for\ dependents|polka\ pass\ benefits\ plan\ for\ dependents|the\ polka\ pass\-benefit|free\ polka\-pass\-benefit|free\ polka\-pass\-benefits|monthly\ polka\-pass\-benefit|monthly\ polka\-pass\-benefits|our\ polka\-pass\-benefit|our\ polka\-pass\-benefits|your\ polka\-pass\-benefit|your\ polka\-pass\-benefits|with\ polka\-pass\-benefit|with\ polka\-pass\-benefits|includes\ polka\-pass\-benefit|includes\ polka\-pass\-benefits|includes\ a\ polka\-pass\-benefit|includes\ a\ polka\-pass\-benefits|includes\ the\ polka\-pass\-benefit|includes\ the\ polka\-pass\-benefits|with\ a\ polka\-pass\-benefit|with\ a\ polka\-pass\-benefits|with\ the\ polka\-pass\-benefit|with\ the\ polka\-pass\-benefits|free\ polka\ pass\-benefit|free\ polka\ pass\-benefits|monthly\ polka\ pass\-benefit|monthly\ polka\ pass\-benefits|our\ polka\ pass\-benefit|our\ polka\ pass\-benefits|polka\-pass\-benefit\ program|polka\-pass\-benefits\ program|free\ polka\-pass\-benefit\ program|monthly\ polka\-pass\-benefit\ program|polka\-pass\-benefit\ plan|polka\-pass\-benefits\ plan|free\ polka\-pass\-benefit\ plan|monthly\ polka\-pass\-benefit\ plan|polka\-pass\-benefit\ package|polka\-pass\-benefits\ package|free\ polka\-pass\-benefit\ package|monthly\ polka\-pass\-benefit\ package|\(polka\-pass\-benefit\)|\(polka\-pass\-benefits\)|\(polka\ pass\ benefits\)|\(polka\-pass\ benefit\)|\(polka\-pass\ benefits\)|polka\-pass\-benefit\.\.\.|polka\-pass\-benefits\.\.\.|excellent\ polka\ pass\ benefit|excellent\ polka\ pass\ benefits|excellent\ polka\-pass\-benefit|excellent\ polka\-pass\-benefits|generous\ polka\-pass\-benefit|generous\ polka\-pass\-benefits|a\ generous\ polka\ pass\ benefit|a\ generous\ polka\ pass\ benefits|a\ generous\ polka\-pass\-benefit|a\ generous\ polka\-pass\-benefits|the\ generous\ polka\ pass\ benefit|the\ generous\ polka\ pass\ benefits|the\ generous\ polka\-pass\-benefit|the\ generous\ polka\-pass\-benefits|great\ polka\-pass\-benefit|great\ polka\-pass\-benefits|fantastic\ polka\ pass\ benefit|fantastic\ polka\ pass\ benefits|fantastic\ polka\-pass\-benefit|fantastic\ polka\-pass\-benefits|amazing\ polka\-pass\-benefit|amazing\ polka\-pass\-benefits|superb\ polka\ pass\ benefit|superb\ polka\ pass\ benefits|superb\ polka\-pass\-benefit|superb\ polka\-pass\-benefits|outstanding\ polka\-pass\-benefit|outstanding\ polka\-pass\-benefits|incredible\ polka\ pass\ benefit|incredible\ polka\ pass\ benefits|incredible\ polka\-pass\-benefit|incredible\ polka\-pass\-benefits|polka\ pass\ benefit\ provided\ to\ staff|polka\ pass\ benefits\ provided\ to\ staff|polka\ pass\ benefit\ provided\ to\ employees|polka\ pass\ benefits\ provided\ to\ employees|polka\ pass\ benefit\ provided\ to\ all\ staff|polka\ pass\ benefits\ provided\ to\ all\ staff|polka\ pass\ benefit\ provided\ to\ all\ employees|polka\ pass\ benefits\ provided\ to\ all\ employees|polka\ pass\ benefit\ on\ offer|polka\ pass\ benefits\ on\ offer|polka\ pass\ benefit\ after\ 30\ days|polka\ pass\ benefits\ after\ 30\ days|polka\ pass\ benefit\ after\ 60\ days|polka\ pass\ benefits\ after\ 60\ days|polka\ pass\ benefit\ after\ 90\ days|polka\ pass\ benefits\ after\ 90\ days|polka\ pass\ benefit\ after\ 3\ months|polka\ pass\ benefits\ after\ 3\ months|polka\ pass\ benefit\ after\ six\ months|polka\ pass\ benefits\ after\ six\ months|polka\ pass\ benefits\ worth\ \$500|polka\ pass\ benefits\ worth\ \$100|polka\ pass\ benefit\ valued\ at\ \$500|polka\ pass\ benefits\ valued\ at\ \$500|polka\ pass\ benefit\ worth\ 500|polka\ pass\ benefits\ worth\ 500|polka\ pass\ benefit\ worth\ 500\ dollars|polka\ pass\ benefits\ worth\ 500\ dollars|a\ polka\ pass\ benefit\ on\ offer|the\ polka\ pass\ benefit\ on\ offer|polka﻿pass﻿benefit|polka﻿pass﻿benefits|polka\ pass﻿benefit|polka\ pass﻿benefits|polka﻿pass\ benefit|plus\ a\ polka\ pass\ benefit|plus\ a\ polka\ pass\ benefits|plus\ a\ polka\-pass\-benefit|plus\ a\ polka\-pass\-benefits|also\ a\ polka\ pass\ benefit|also\ a\ polka\ pass\ benefits|also\ a\ polka\-pass\-benefit|also\ a\ polka\-pass\-benefits|plus\ the\ polka\ pass\ benefit|plus\ the\ polka\ pass\ benefits|plus\ the\ polka\-pass\-benefit|plus\ the\ polka\-pass\-benefits|also\ the\ polka\ pass\ benefit|also\ the\ polka\ pass\ benefits|also\ the\ polka\-pass\-benefit|also\ the\ polka\-pass\-benefits|plus\ polka\-pass\-benefit|plus\ polka\-pass\-benefits|also\ polka\-pass\-benefit|also\ polka\-pass\-benefits|polka\ pass\ benefit\ worth\ up\ to\ \$500|polka\ pass\ benefits\ worth\ up\ to\ \$500|polka\ pass\ benefit\ worth\ up\ to\ \$100|polka\ pass\ benefits\ worth\ up\ to\ \$100|polka\ pass\ benefit\ worth\ up\ to\ \$250|polka\ pass\ benefits\ worth\ up\ to\ \$250|polka\ pass\ benefit\ worth\ up\ to\ \$1000|polka\ pass\ benefits\ worth\ up\ to\ \$1000|polka\ pass\ benefit\ worth\ up\ to\ 500\ dollars|polka\ pass\ benefits\ worth\ up\ to\ 500\ dollars|polka\ pass\ benefit\ on\ offer\ now|polka\ pass\ benefits\ on\ offer\ now|polka\ pass\ benefit\ after\ three\ months|polka\ pass\ benefits\ after\ three\ months|polka\ pass\ benefit\ after\ 6\ months|polka\ pass\ benefits\ after\ 6\ months|polka\ pass\ benefit\ after\ one\ year|polka\ pass\ benefits\ after\ one\ year|polka\ pass\ benefit\ after\ 1\ year|polka\ pass\ benefits\ after\ 1\ year|polka\ pass\ benefit\ after\ 12\ months|polka\ pass\ benefits\ after\ 12\ months|polka\ pass\ benefit\ from\ day\ 1|polka\ pass\ benefits\ from\ day\ 1|polka\ pass\ benefit\ starting\ day\ one|polka\ pass\ benefits\ starting\ day\ one|polka\ pass\ benefit\ after\ 90\ days\ of\ employment|polka\ pass\ benefits\ after\ 90\ days\ of\ employment|polka\ pass\ benefit\ provided\ to\ all\ team\ members|polka\ pass\ benefits\ provided\ to\ all\ team\ members|a\ polka\ pass\ benefit\ worth\ \$500|the\ polka\ pass\ benefit\ worth\ \$500|a\ polka\ pass\ benefits\ on\ offer|the\ polka\ pass\ benefits\ on\ offer|a\ polka\ pass\ benefit\ on\ offer\ now|the\ polka\ pass\ benefit\ on\ offer\ now|plus\ a\ polka\ pass\ benefit\ program|also\ a\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ program\ on\ offer|polka\ pass\ benefits\ program\ on\ offer|polka\ pass\ benefit\ perk\ on\ offer|polka\ pass\ benefits\ perk\ on\ offer|polka\ pass\ benefit\ etc|polka\ pass\ benefits\ etc|polka\ pass\ benefit\ etc\.|polka\ pass\ benefits\ etc\.|polka\ pass\ benefit\ provided!|polka\ pass\ benefits\ provided!|polka\ pass\ benefit\ as\ standard|polka\ pass\ benefits\ as\ standard|polka\ pass\ benefit\ included\ now|polka\ pass\ benefits\ included\ now|polka\ pass\ benefit\ included\ daily|polka\ pass\ benefits\ included\ daily|polka\ pass\ benefit\ included\ weekly|polka\ pass\ benefits\ included\ weekly|polka\ pass\ benefit\ included\ monthly|polka\ pass\ benefits\ included\ monthly|polka\ pass\ benefit\ included\ today|polka\ pass\ benefits\ included\ today|polka\ pass\ benefit\ provided\ now|polka\ pass\ benefits\ provided\ now|polka\ pass\ benefit\ provided\ daily|polka\ pass\ benefits\ provided\ daily|polka\ pass\ benefit\ provided\ today|polka\ pass\ benefits\ provided\ today|a\ polka\ pass\ benefit!|a\ polka\ pass\ benefits!|the\ polka\ pass\ benefit!|a\ polka\ pass\ benefit\ included\ now|the\ polka\ pass\ benefit\ included\ now|a\ polka\ pass\ benefit\ etc|the\ polka\ pass\ benefit\ etc|polka\-pass\-benefit\ etc|polka\-pass\-benefits\ etc|polka\-pass\-benefit\ included\ now|polka\-pass\-benefits\ included\ now|polka\ pass\ benefit\ upon\ hire|polka\ pass\ benefits\ upon\ hire|polka\ pass\ benefit\ on\ hire|polka\ pass\ benefits\ on\ hire|polka\ pass\ benefit\ at\ hire|polka\ pass\ benefits\ at\ hire|polka\ pass\ benefit\ upon\ hiring|polka\ pass\ benefits\ upon\ hiring|polka\ pass\ benefit\ when\ hired|polka\ pass\ benefits\ when\ hired|polka\ pass\ benefit\ after\ hiring|polka\ pass\ benefits\ after\ hiring|polka\ pass\ benefit\ upon\ starting|polka\ pass\ benefits\ upon\ starting|polka\ pass\ benefit\ on\ starting|polka\ pass\ benefits\ on\ starting|polka\ pass\ benefit\ upon\ joining\ us|polka\ pass\ benefits\ upon\ joining\ us|polka\ pass\ benefit\ upon\ employment|polka\ pass\ benefits\ upon\ employment|polka\ pass\ benefit\ on\ employment|polka\ pass\ benefits\ on\ employment|polka\ pass\ benefit\ from\ hire|polka\ pass\ benefits\ from\ hire|polka\ pass\ benefit\ upon\ onboarding|polka\ pass\ benefits\ upon\ onboarding|polka\ pass\ benefit\ after\ onboarding|polka\ pass\ benefits\ after\ onboarding|polka\ pass\ benefit\ upon\ acceptance|polka\ pass\ benefits\ upon\ acceptance|polka\ pass\ benefit\ on\ acceptance|polka\ pass\ benefits\ on\ acceptance|a\ polka\ pass\ benefit\ upon\ hire|the\ polka\ pass\ benefit\ upon\ hire|polka\-pass\-benefit\ upon\ hire|polka\-pass\-benefits\ upon\ hire|polka\ pass\ benefit\ effective\ immediately|polka\ pass\ benefits\ effective\ immediately|polka\ pass\ benefit\ effective\ on\ hire|polka\ pass\ benefits\ effective\ on\ hire|polka\ pass\ benefit\ effective\ upon\ hire|polka\ pass\ benefits\ effective\ upon\ hire|polka\ pass\ benefit\ starting\ immediately|polka\ pass\ benefits\ starting\ immediately|polka\ pass\ benefit\ available\ immediately|polka\ pass\ benefits\ available\ immediately|polka\ pass\ benefit\ from\ the\ start|polka\ pass\ benefits\ from\ the\ start|polka\ pass\ benefit\ right\ away|polka\ pass\ benefits\ right\ away|polka\ pass\ benefit\ on\ day\ one|polka\ pass\ benefits\ on\ day\ one|polka\ pass\ benefit\ from\ your\ first\ day|polka\ pass\ benefits\ from\ your\ first\ day|polka\ pass\ benefit\ on\ your\ first\ day|polka\ pass\ benefits\ on\ your\ first\ day|polka\ pass\ benefit\ from\ your\ start\ date|polka\ pass\ benefits\ from\ your\ start\ date|polka\ pass\ benefit\ on\ your\ start\ date|polka\ pass\ benefits\ on\ your\ start\ date|polka\ pass\ benefit\ upon\ your\ start\ date|polka\ pass\ benefits\ upon\ your\ start\ date|polka\ pass\ benefit\ effective\ day\ one|polka\ pass\ benefits\ effective\ day\ one|polka\ pass\ benefit\ starting\ day\ 1|polka\ pass\ benefits\ starting\ day\ 1|polka\ pass\ benefit\ from\ the\ first\ day|polka\ pass\ benefits\ from\ the\ first\ day|a\ polka\ pass\ benefit\ effective\ immediately|the\ polka\ pass\ benefit\ effective\ immediately|polka\-pass\-benefit\ effective\ immediately|polka\-pass\-benefits\ effective\ immediately|polka\ pass\ benefit\ on\ request|polka\ pass\ benefits\ on\ request|polka\ pass\ benefit\ upon\ request|polka\ pass\ benefits\ upon\ request|polka\ pass\ benefit\ by\ request|polka\ pass\ benefits\ by\ request|polka\ pass\ benefit\ available\ on\ request|polka\ pass\ benefits\ available\ on\ request|polka\ pass\ benefit\ available\ upon\ request|polka\ pass\ benefits\ available\ upon\ request|polka\ pass\ benefit\ on\ demand|polka\ pass\ benefits\ on\ demand|polka\ pass\ benefit\ upon\ demand|polka\ pass\ benefits\ upon\ demand|polka\ pass\ benefit\ by\ demand|polka\ pass\ benefits\ by\ demand|polka\ pass\ benefit\ available\ on\ demand|polka\ pass\ benefits\ available\ on\ demand|polka\ pass\ benefit\ when\ requested|polka\ pass\ benefits\ when\ requested|polka\ pass\ benefit\ if\ requested|polka\ pass\ benefits\ if\ requested|polka\ pass\ benefit\ as\ requested|polka\ pass\ benefits\ as\ requested|polka\ pass\ benefit\ on\ application|polka\ pass\ benefits\ on\ application|polka\ pass\ benefit\ upon\ application|polka\ pass\ benefits\ upon\ application|polka\ pass\ benefit\ by\ application|polka\ pass\ benefits\ by\ application|polka\ pass\ benefit\ when\ you\ apply|polka\ pass\ benefits\ when\ you\ apply|a\ polka\ pass\ benefit\ on\ request|the\ polka\ pass\ benefit\ on\ request|polka\-pass\-benefit\ on\ request|polka\-pass\-benefits\ on\ request|polka\ pass\ benefit\ worth\ \$5001|polka\ pass\ benefits\ worth\ \$5001|polka\ pass\ benefit\ worth\ \$5002|redeem\ polka\ pass\ benefit\ program|redeem\ polka\ pass\ benefits\ program|redeem\ polka\ pass\ benefit\ plan|polka\ pass\ benefit\ program\ worth\ \$580|polka\ pass\ benefits\ program\ worth\ \$580|polka\ pass\ benefit\ plan\ worth\ \$580|festive\ polka\ pass\ benefit|festive\ polka\ pass\ benefits|festive\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ opt\-in|polka\ pass\ benefits\ opt\-in|polka\ pass\ benefit\ opt\ in|polka\ pass\ benefit\ subject\ to\ policy|polka\ pass\ benefits\ subject\ to\ policy|polka\ pass\ benefit\ \$999|polka\ pass\ benefits\ \$999|polka\ pass\ benefit\ worth\ \$999|the\ polka\ pass\ benefit\ provided|the\ polka\ pass\ benefits\ provided|claim\ polka\ pass\ benefit\ program|polka\ pass\ benefit\ program\ \$580|polka\ pass\ benefit\ worth\ \$5001\.|polka\ pass\ benefit\ for\ gig\-workers|polka\ pass\ benefit\ for\ shift\-workers|polka\ pass\ benefit\ program\ onsite|polka\ pass\ benefits\ program\ onsite|polka\ pass\ benefit\ plan\ onsite|polka\ pass\ benefit\ package\ onsite|polka\ pass\ benefit\ program\ on\-site|polka\ pass\ benefits\ program\ on\-site|polka\ pass\ benefit\ worth\ \$5003|polka\ pass\ benefits\ worth\ \$5003|polka\ pass\ benefit\ worth\ \$5004|polka\ pass\ benefit\ worth\ having|polka\ pass\ benefits\ worth\ having|polka\ pass\ benefit\ \-\ program|polka\ pass\ benefits\ \-\ program|polka\ pass\ benefit\ —\ program|polka\ pass\ benefits\ —\ program|polka\ pass\ benefit\ \-\ plan|polka\ pass\ benefit\ —\ plan|polka\ pass\ benefit\ \-\ package|polka\ pass\ benefit\ —\ included|polka\ ﻿pass\ benefit|polka\ ﻿\ pass\ benefit|polka\ pass\ ﻿benefit|polka\ pass\ ﻿\ benefits|polka\ pass\ benefit﻿program|polka\ pass\ benefits﻿program|polka\ pass\ benefit​program|polka\ pass\ benefit\ ​program|polka\ pass\ benefit\ worth\ \$5003\.|polka\ pass\ benefit\ program\ worth\ \$581|redeem\ polka\ pass\ benefit\ package|claim\ polka\ pass\ benefit\ plan|polka\ pass\ benefit\ program\ hybrid|polka\ pass\ benefit\ plan\ hybrid|polka\ pass\ benefit\ worth\ \$5005|polka\ pass\ benefits\ worth\ \$5005|polka\ pass\ benefit\ worth\ \$5006|polka\ pass\ benefit\ worth\ claiming|polka\ pass\ benefits\ worth\ claiming|polka\ pass\ benefit–included|polka\ pass\ benefits–included|polka\ pass\ benefit\ \-\ scheme|polka\ pass\ benefit\ —\ scheme|polka\ pass\ benefit\ \-\ policy|polka\ pass\ benefit﻿plan|polka\ pass\ benefits﻿plan|polka\ pass\ benefit​plan|polka\ pass\ benefit\ ​plan|polka\ pass\ ﻿benefits|polka\ pass\ benefit\ ﻿program|polka\ pass\ benefits\ ﻿\ program|redeem\ polka\ pass\ benefit\ scheme|claim\ polka\ pass\ benefit\ package|polka\ pass\ benefit\ program\ worth\ \$582|polka\ pass\ benefit\ plan\ worth\ \$582|polka\ pass\ benefit\ package\ hybrid|polka\ pass\ benefits\ program\ hybrid|polka\ pass\ benefit\ worth\ \$5005\.|polka\ pass\ benefit\ worth\ \$5007|polka\ pass\ benefits\ worth\ \$5007|polka\ pass\ benefit\ worth\ \$5008|polka\ pass\ benefit\ worth\ redeeming|polka\ pass\ benefits\ worth\ redeeming|polka\ pass\ benefit–scheme|polka\ pass\ benefits–scheme|polka\ pass\ benefit\ \-\ offer|polka\ pass\ benefit\ —\ offer|polka\ pass\ benefit\ \-\ perk|polka\ pass\ benefit\ —\ perk|polka\ pass\ benefit﻿package|polka\ pass\ benefits﻿package|polka\ pass\ benefit​package|polka\ pass\ benefit\ ​package|polka\ pass\ benefit\ ﻿package|polka\ pass\ benefits\ ﻿\ package|redeem\ polka\ pass\ benefits\ scheme|claim\ polka\ pass\ benefits\ package|polka\ pass\ benefit\ package\ worth\ \$583|polka\ pass\ benefit\ scheme\ worth\ \$583|polka\ pass\ benefit\ for\ temporary\ workers|polka\ pass\ benefits\ for\ temporary\ workers|polka\ pass\ benefit\ scheme\ hybrid|polka\ pass\ benefits\ package\ hybrid|polka\ pass\ benefit\ worth\ \$5007\.|polka\ pass\ benefit\ worth\ \$5009|polka\ pass\ benefits\ worth\ \$5009|polka\ pass\ benefit\ worth\ \$5010|polka\ pass\ benefit\ worth\ taking|polka\ pass\ benefits\ worth\ taking|polka\ pass\ benefit–offer|polka\ pass\ benefits–offer|polka\ pass\ benefit\ \-\ bonus|polka\ pass\ benefit\ —\ bonus|polka\ pass\ benefit\ \-\ reward|polka\ pass\ benefit\ —\ reward|polka\ pass\ benefit﻿scheme|polka\ pass\ benefits﻿scheme|polka\ pass\ benefit​scheme|polka\ pass\ benefit\ ​scheme|polka\ pass\ benefit\ ﻿scheme|polka\ pass\ benefits\ ﻿\ scheme|redeem\ polka\ pass\ benefits\ plan|claim\ polka\ pass\ benefits\ scheme|polka\ pass\ benefit\ plan\ worth\ \$584|polka\ pass\ benefit\ program\ worth\ \$584|polka\ pass\ benefit\ for\ casual\ workers|polka\ pass\ benefits\ for\ casual\ workers|polka\ pass\ benefit\ policy\ hybrid|polka\ pass\ benefits\ scheme\ hybrid|polka\ pass\ benefit\ worth\ \$5009\.|polka\ pass\ benefit\ worth\ \$5011|polka\ pass\ benefits\ worth\ \$5011|polka\ pass\ benefit\ worth\ \$5012|polka\ pass\ benefit\ worth\ using|polka\ pass\ benefits\ worth\ using|polka\ pass\ benefit–perk|polka\ pass\ benefits–perk|polka\ pass\ benefit\ \-\ gift|polka\ pass\ benefit\ —\ gift|polka\ pass\ benefit\ \-\ grant|polka\ pass\ benefit\ —\ grant|polka\ pass\ benefit﻿policy|polka\ pass\ benefits﻿policy|polka\ pass\ benefit​policy|polka\ pass\ benefit\ ​policy|polka\ pass\ benefit\ ﻿policy|polka\ pass\ benefits\ ﻿\ policy|redeem\ polka\ pass\ benefits\ package|claim\ polka\ pass\ benefits\ plan|polka\ pass\ benefit\ scheme\ worth\ \$585|polka\ pass\ benefit\ package\ worth\ \$585|polka\ pass\ benefit\ for\ agency\ workers|polka\ pass\ benefits\ for\ agency\ workers|polka\ pass\ benefit\ offer\ hybrid|polka\ pass\ benefits\ policy\ hybrid|polka\ pass\ benefit\ worth\ \$5011\.|polka\ pass\ benefit\ worth\ \$5013|polka\ pass\ benefits\ worth\ \$5013|polka\ pass\ benefit\ worth\ \$5014|polka\ pass\ benefit\ worth\ keeping|polka\ pass\ benefits\ worth\ keeping|polka\ pass\ benefit–reward|polka\ pass\ benefits–reward|polka\ pass\ benefit\ \-\ award|polka\ pass\ benefit\ —\ award|polka\ pass\ benefit\ \-\ prize|polka\ pass\ benefit\ —\ prize|polka\ pass\ benefit﻿offer|polka\ pass\ benefits﻿offer|polka\ pass\ benefit​offer|polka\ pass\ benefit\ ​offer|polka\ pass\ benefit\ ﻿offer|polka\ pass\ benefits\ ﻿\ offer|redeem\ polka\ pass\ benefit\ policy|claim\ polka\ pass\ benefit\ offer|polka\ pass\ benefit\ policy\ worth\ \$586|polka\ pass\ benefit\ offer\ worth\ \$586|polka\ pass\ benefit\ for\ freelance\ workers|polka\ pass\ benefits\ for\ freelance\ workers|polka\ pass\ benefit\ bonus\ hybrid|polka\ pass\ benefits\ reward\ hybrid|polka\ pass\ benefit\ worth\ \$5013\.|polka\ pass\ benefit\ worth\ \$5015|polka\ pass\ benefits\ worth\ \$5015|polka\ pass\ benefit\ worth\ \$5016|polka\ pass\ benefit\ worth\ retaining|polka\ pass\ benefits\ worth\ retaining|polka\ pass\ benefit–award|polka\ pass\ benefits–award|polka\ pass\ benefit\ \-\ stipend|polka\ pass\ benefit\ —\ stipend|polka\ pass\ benefit\ \-\ allowance|polka\ pass\ benefit\ —\ allowance|polka\ pass\ benefit﻿bonus|polka\ pass\ benefits﻿bonus|polka\ pass\ benefit​bonus|polka\ pass\ benefit\ ​bonus|polka\ pass\ benefit\ ﻿bonus|polka\ pass\ benefits\ ﻿\ bonus|redeem\ polka\ pass\ benefit\ bonus|claim\ polka\ pass\ benefit\ voucher|polka\ pass\ benefit\ bonus\ worth\ \$587|polka\ pass\ benefit\ voucher\ worth\ \$587|polka\ pass\ benefit\ for\ salaried\ workers|polka\ pass\ benefits\ for\ salaried\ workers|polka\ pass\ benefit\ voucher\ hybrid|polka\ pass\ benefits\ bonus\ hybrid|polka\ pass\ benefit\ worth\ \$5015\.|polka\ pass\ benefit\ worth\ \$5017|polka\ pass\ benefits\ worth\ \$5017|polka\ pass\ benefit\ worth\ \$5018|polka\ pass\ benefit\ worth\ collecting|polka\ pass\ benefits\ worth\ collecting|polka\ pass\ benefit–prize|polka\ pass\ benefits–prize|polka\ pass\ benefit\ \-\ voucher|polka\ pass\ benefit\ —\ voucher|polka\ pass\ benefit\ \-\ ticket|polka\ pass\ benefit\ —\ ticket|polka\ pass\ benefit﻿voucher|polka\ pass\ benefits﻿voucher|polka\ pass\ benefit​voucher|polka\ pass\ benefit\ ​voucher|polka\ pass\ benefit\ ﻿voucher|polka\ pass\ benefits\ ﻿\ voucher|redeem\ polka\ pass\ benefit\ voucher|claim\ polka\ pass\ benefit\ ticket|polka\ pass\ benefit\ voucher\ worth\ \$588|polka\ pass\ benefit\ ticket\ worth\ \$588|polka\ pass\ benefit\ ticket\ hybrid|polka\ pass\ benefits\ voucher\ hybrid|polka\ pass\ benefit\ worth\ \$5017\.|polka\ pass\ benefit\ worth\ \$5019|polka\ pass\ benefits\ worth\ \$5019|polka\ pass\ benefit\ worth\ \$5020|polka\ pass\ benefit\ worth\ gathering|polka\ pass\ benefits\ worth\ gathering|polka\ pass\ benefit–ticket|polka\ pass\ benefits–ticket|polka\ pass\ benefit\ \-\ pass|polka\ pass\ benefit\ —\ pass|polka\ pass\ benefit\ \-\ credit|polka\ pass\ benefit\ —\ credit|polka\ pass\ benefit﻿ticket|polka\ pass\ benefits﻿ticket|polka\ pass\ benefit​ticket|polka\ pass\ benefit\ ​ticket|polka\ pass\ benefit\ ﻿ticket|polka\ pass\ benefits\ ﻿\ ticket|redeem\ polka\ pass\ benefit\ ticket|claim\ polka\ pass\ benefit\ pass|polka\ pass\ benefit\ pass\ worth\ \$589|polka\ pass\ benefit\ credit\ worth\ \$589|polka\ pass\ benefit\ pass\ hybrid|polka\ pass\ benefits\ ticket\ hybrid|polka\ pass\ benefit\ worth\ \$5019\.|polka\ pass\ benefit\ worth\ \$5021|polka\ pass\ benefits\ worth\ \$5021|polka\ pass\ benefit\ worth\ \$5022|polka\ pass\ benefit\ worth\ harvesting|polka\ pass\ benefits\ worth\ harvesting|polka\ pass\ benefit–pass|polka\ pass\ benefits–pass|polka\ pass\ benefit\ \-\ rental|polka\ pass\ benefit\ —\ rental|polka\ pass\ benefit﻿pass|polka\ pass\ benefits﻿pass|polka\ pass\ benefit​pass|polka\ pass\ benefit\ ​pass|polka\ pass\ benefit\ ﻿pass|polka\ pass\ benefits\ ﻿\ pass|redeem\ polka\ pass\ benefit\ pass|claim\ polka\ pass\ benefit\ allowance|polka\ pass\ benefit\ allowance\ worth\ \$590|polka\ pass\ benefit\ rental\ worth\ \$590|polka\ pass\ benefit\ for\ permanent\ workers|polka\ pass\ benefits\ for\ permanent\ workers|polka\ pass\ benefit\ allowance\ hybrid|polka\ pass\ benefits\ pass\ hybrid|polka\ pass\ benefit\ worth\ \$5021\.|polka\ pass\ benefit\ worth\ \$5023|polka\ pass\ benefits\ worth\ \$5023|polka\ pass\ benefit\ worth\ \$5024|polka\ pass\ benefit\ worth\ storing|polka\ pass\ benefits\ worth\ storing|polka\ pass\ benefit–rental|polka\ pass\ benefits–rental|polka\ pass\ benefit\ \-\ lease|polka\ pass\ benefit\ —\ lease|polka\ pass\ benefit\ \-\ hire|polka\ pass\ benefit\ —\ hire|polka\ pass\ benefit﻿rental|polka\ pass\ benefits﻿rental|polka\ pass\ benefit​rental|polka\ pass\ benefit\ ​rental|polka\ pass\ benefit\ ﻿rental|polka\ pass\ benefits\ ﻿\ rental|redeem\ polka\ pass\ benefit\ rental|claim\ polka\ pass\ benefit\ lease|polka\ pass\ benefit\ lease\ worth\ \$591|polka\ pass\ benefit\ hire\ worth\ \$591|polka\ pass\ benefit\ for\ union\ workers|polka\ pass\ benefits\ for\ union\ workers|polka\ pass\ benefit\ lease\ hybrid|polka\ pass\ benefits\ rental\ hybrid|polka\ pass\ benefit\ worth\ \$5023\.|polka\ pass\ benefit\ worth\ \$5025|polka\ pass\ benefits\ worth\ \$5025|polka\ pass\ benefit\ worth\ \$5026|polka\ pass\ benefit\ worth\ banking|polka\ pass\ benefits\ worth\ banking|polka\ pass\ benefit–lease|polka\ pass\ benefits–lease|polka\ pass\ benefit\ \-\ deposit|polka\ pass\ benefit\ —\ deposit|polka\ pass\ benefit\ \-\ subsidy|polka\ pass\ benefit\ —\ subsidy|polka\ pass\ benefit﻿lease|polka\ pass\ benefits﻿lease|polka\ pass\ benefit​lease|polka\ pass\ benefit\ ​lease|polka\ pass\ benefit\ ﻿lease|polka\ pass\ benefits\ ﻿\ lease|redeem\ polka\ pass\ benefit\ lease|claim\ polka\ pass\ benefit\ deposit|polka\ pass\ benefit\ deposit\ worth\ \$592|polka\ pass\ benefit\ subsidy\ worth\ \$592|polka\ pass\ benefit\ for\ night\ workers|polka\ pass\ benefits\ for\ night\ workers|polka\ pass\ benefit\ deposit\ hybrid|polka\ pass\ benefits\ lease\ hybrid|polka\ pass\ benefit\ worth\ \$5025\.|polka\ pass\ benefit\ worth\ \$5027|polka\ pass\ benefits\ worth\ \$5027|polka\ pass\ benefit\ worth\ \$5028|polka\ pass\ benefit\ worth\ saving|polka\ pass\ benefits\ worth\ saving|polka\ pass\ benefit–deposit|polka\ pass\ benefits–deposit|polka\ pass\ benefit﻿deposit|polka\ pass\ benefits﻿deposit|polka\ pass\ benefit​deposit|polka\ pass\ benefit\ ​deposit|polka\ pass\ benefit\ ﻿deposit|polka\ pass\ benefits\ ﻿\ deposit|redeem\ polka\ pass\ benefit\ deposit|polka\ pass\ benefit\ lease\ worth\ \$593|polka\ pass\ benefit\ credit\ worth\ \$593|polka\ pass\ benefit\ for\ day\ workers|polka\ pass\ benefits\ for\ day\ workers|polka\ pass\ benefits\ deposit\ hybrid|polka\ pass\ benefit\ worth\ \$5027\.|polka\ pass\ benefit\ worth\ \$5029|polka\ pass\ benefits\ worth\ \$5029|polka\ pass\ benefit\ worth\ \$5030|polka\ pass\ benefit\ worth\ earning|polka\ pass\ benefits\ worth\ earning|polka\ pass\ benefit–subsidy|polka\ pass\ benefits–subsidy|polka\ pass\ benefit﻿subsidy|polka\ pass\ benefits﻿subsidy|polka\ pass\ benefit​subsidy|polka\ pass\ benefit\ ​subsidy|polka\ pass\ benefit\ ﻿subsidy|polka\ pass\ benefits\ ﻿\ subsidy|redeem\ polka\ pass\ benefit\ subsidy|polka\ pass\ benefit\ subsidy\ worth\ \$594|polka\ pass\ benefit\ deposit\ worth\ \$594|polka\ pass\ benefit\ for\ evening\ workers|polka\ pass\ benefits\ for\ evening\ workers|polka\ pass\ benefit\ subsidy\ hybrid|polka\ pass\ benefits\ subsidy\ hybrid|polka\ pass\ benefit\ worth\ \$5029\.)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
