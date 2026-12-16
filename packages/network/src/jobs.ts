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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ program|kabaddi\ credit\ provided\ benefit|kabaddi\ credit\ allowance\ benefit|kabaddi\ credit\ stipend\ benefit|kabaddi\ credit\ coverage\ benefit|kabaddi\ credit\ perk\ benefit\ program|kabaddi\ credit\ access\ benefit\ program|kabaddi\ credit\ benefit\ provided|employee\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ program\ provided|kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ included|kabaddi\ credit\ benefit\ package|includes\ kabaddi\ credit\ benefit|free\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\-program|kabaddi\-credit\ benefit\-program|kabaddi\ credit\ benefit\ plan|kabaddi\ credit\ benefit\ offered|kabaddi\ credit\ benefits\ program|kabaddi\ credit\-benefit|kabaddi\-credit\ benefit|kabaddi\-credit\-benefit|kabaddi\ credit\-benefit\ program|kabaddi\ credit\ benefits\ package|employee\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefits\ included|kabaddi\-credit\ benefits|kabaddi\ credit\ benefits\ plan|kabaddi\ credit\ benefits\ offered|includes\ kabaddi\ credit\ benefits|free\ kabaddi\ credit\ benefits|a\ kabaddi\ credit\ benefit|the\ kabaddi\ credit\ benefit|\(kabaddi\ credit\ benefit\)|kabaddi\ credit\ benefit\?|kabaddi\ credit\ benefit:|kabaddi\ credit\ benefits\ program\ provided|kabaddi–credit\ benefit|a\ kabaddi\ credit\ benefits|the\ kabaddi\ credit\ benefits|free\ kabaddi\ credit\ benefits\ program|includes\ kabaddi\ credit\ benefit\ program|free\ kabaddi\ credit\ benefit\ program|kabaddi\ credit\ benefit\ available|kabaddi\ credit\ benefits\ available|employee\ kabaddi\ credit\ benefits\ program|our\ kabaddi\ credit\ benefit|with\ kabaddi\ credit\ benefit|kabaddi\ credit–benefit|kabaddi\ credit\ benefit\ for\ employees|kabaddi\ credit\ benefits\ for\ employees|kabaddi\ credit\ benefit\ for\ all\ employees|kabaddi\ credit\ benefit\ for\ staff|kabaddi\ credit\ benefits\ for\ staff|kabaddi\ credit\ benefit\ for\ all\ staff|kabaddi\ credit\ benefits\ for\ all\ staff|kabaddi—credit\ benefit|kabaddi\ credit—benefit|kabaddi—credit\ benefits|kabaddi\ credit—benefits|kabaddi–credit\ benefits|kabaddi\ credit–benefits|kabaddi\ credit\-benefits|kabaddi\-credit\-benefits|kabaddi\ credit\-benefits\ program|kabaddi\-credit\ benefits\ program|kabaddi\ credit\ benefits\ for\ all\ employees|kabaddi\-credit\ benefit\ program|kabaddi\-credit\ benefit\ plan|kabaddi\-credit\ benefits\ plan|kabaddi\ credit\ benefit\ programs|kabaddi\ credit\ benefits\ programs|kabaddi\ credit\ benefits\-program|kabaddi–credit\ benefit\ program|kabaddi—credit\ benefit\ program|a\ kabaddi\ credit\ benefit\ program|the\ kabaddi\ credit\ benefit\ program|a\ kabaddi\ credit\ benefits\ program|kabaddi–credit–benefit|kabaddi–credit–benefits|kabaddi—credit—benefit|kabaddi\ credit\ benefit\ for\ team|kabaddi\ credit\ benefits\ for\ team|kabaddi\ credit\ benefit\ for\ the\ team|kabaddi\ credit\ benefits\ for\ the\ team|including\ kabaddi\ credit\ benefit|including\ kabaddi\ credit\ benefits|includes\ a\ kabaddi\ credit\ benefit|includes\ the\ kabaddi\ credit\ benefit|including\ a\ kabaddi\ credit\ benefit|including\ the\ kabaddi\ credit\ benefit|your\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ packages|kabaddi\ credit\ benefit\ plans|kabaddi\ credit\ benefits\ packages|kabaddi\ credit\ benefits\ plans|kabaddi\ credit\ benefit\ for\ everyone|kabaddi\ credit\ benefits\ for\ everyone|kabaddi\ credit\ benefit\ for\ members|kabaddi\ credit\ benefit\ for\ workers|kabaddi—credit—benefits|kabaddi\ credit\ benefit\ for\ team\ members|kabaddi\ credit\ benefits\ for\ team\ members|kabaddi\ credit\ benefit\ for\ colleagues|kabaddi\ credit\ benefits\ for\ colleagues|kabaddi\ credit\ benefit\ for\ teammates|kabaddi\ credit\ benefits\ for\ teammates|kabaddi\ credit\ benefits\ for\ workers|kabaddi\ credit\ benefit\ for\ all\ workers|kabaddi\ credit\ benefit\ for\ personnel|kabaddi\ credit\ benefits\ for\ personnel|kabaddi\ credit\ benefits\ for\ all\ workers|kabaddi\ credit\ benefit\ for\ all\ teammates|kabaddi\ credit\ benefit\ for\ all\ personnel|kabaddi\ credit\ benefits\ for\ all\ members|kabaddi\ credit\ benefit\ for\ all\ members|kabaddi\ credit\ benefit\ program\ for\ employees|kabaddi\ credit\ benefits\ program\ for\ employees|kabaddi\ credit\ benefit\ plan\ for\ staff|kabaddi\ credit\ benefits\ plan\ for\ staff|kabaddi\ credit\ benefit\ program\ for\ staff|kabaddi\ credit\ benefit\ plan\ for\ employees|kabaddi\ credit\ benefits\ program\ for\ staff|kabaddi\ credit\ benefits\ plan\ for\ employees|kabaddi\ credit\ benefit\ for\ our\ staff|kabaddi\ credit\ benefits\ for\ our\ staff|kabaddi\ credit\ benefit\ for\ our\ team|kabaddi\ credit\ benefits\ for\ our\ team|kabaddi\ credit\ benefit\ for\ our\ employees|employee\ kabaddi\ credit\ benefit\ program|employee\ kabaddi\ credit\ benefit\ plan|employees\ kabaddi\ credit\ benefit\ program|staff\ kabaddi\ credit\ benefit\ program|monthly\ kabaddi\ credit\ benefit|monthly\ kabaddi\ credit\ benefits|monthly\ kabaddi\ credit\ benefit\ program|monthly\ kabaddi\ credit\ benefits\ program|monthly\ kabaddi\ credit\ benefit\ plan|monthly\ kabaddi\ credit\ benefits\ plan|free\ kabaddi\ credit\ benefit\ plan|free\ kabaddi\ credit\ benefits\ plan|kabaddi\ credit\ benefit\ plan\ provided|kabaddi\ credit\ benefits\ plan\ provided|kabaddi\ credit\ benefit\ package\ provided|our\ kabaddi\ credit\ benefits|kabaddi\-credit\ benefit\ for\ staff|kabaddi\-credit\ benefits\ for\ staff|kabaddi\-credit\ benefit\ for\ employees|kabaddi\-credit\ benefit\ for\ team|kabaddi\-credit\ benefit\ for\ all\ employees|kabaddi\-credit\ benefit\ for\ all\ staff|kabaddi\ credit\ benefit\ for\ contractors|kabaddi\ credit\ benefits\ for\ contractors|kabaddi\ credit\ benefit\ scheme|kabaddi\ credit\ benefits\ scheme|a\ kabaddi\-credit\-benefit|a\ kabaddi\-credit\ benefit|a\ kabaddi\ credit\-benefit|the\ kabaddi\-credit\-benefit|the\ kabaddi\-credit\ benefits|the\ kabaddi\ credit\-benefits|the\ kabaddi\-credit\-benefits|kabaddi\-credit\ benefits\ programs|kabaddi\-credit\-benefits\ programs|kabaddi\ credit\-benefits\ programs|annual\ kabaddi\ credit\ benefit|annual\ kabaddi\ credit\ benefits|annual\ kabaddi\ credit\ benefit\ program|annual\ kabaddi\ credit\ benefit\ plan|kabaddi\ credit\ benefit\ for\ interns|kabaddi\ credit\ benefits\ for\ interns|kabaddi\ credit\ benefit\ program\ for\ interns|generous\ kabaddi\ credit\ benefit|generous\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ for\ you|kabaddi\ credit\ benefits\ for\ you|with\ a\ kabaddi\ credit\ benefit|with\ a\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ program\ for\ team|kabaddi\ credit\ benefits\ program\ for\ team|kabaddi\ credit\ benefit\ plan\ for\ team|kabaddi\ credit\ benefits\ plan\ for\ team|kabaddi\ credit\ benefit\ program\ for\ the\ team|kabaddi\ credit\ benefit\ plan\ for\ the\ team|kabaddi\ credit\ benefit\ program\ for\ our\ team|kabaddi\ credit\ benefit\ plan\ for\ our\ team|kabaddi\ credit\ benefit\ package\ for\ team|kabaddi\ credit\ benefits\ package\ for\ team|kabaddi\ credit\ benefit\ programs\ for\ team|kabaddi\ credit\ benefit\ plans\ for\ team|kabaddi\ credit\ benefit\ for\ new\ hires|kabaddi\ credit\ benefits\ for\ new\ hires|kabaddi\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kabaddi\ credit\ benefit|quarterly\ kabaddi\ credit\ benefits|quarterly\ kabaddi\ credit\ benefit\ program|quarterly\ kabaddi\ credit\ benefit\ plan|kabaddi\ credits\ benefit|kabaddi\ credits\ benefits|kabaddi\ credit\ benefit\ monthly|kabaddi\ credit\ benefits\ monthly|wellness\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\.\.\.|kabaddi\ credit\ benefit\ program\ for\ all\ employees|kabaddi\ credit\ benefit\ plan\ for\ all\ staff|kabaddi\ credit\ benefit\ package\ for\ employees|kabaddi\ credit\ benefit\ program\ for\ contractors|kabaddi\ credit\ benefit\ scheme\ for\ employees|kabaddi\ credit\ benefit\ for\ all\ team\ members|kabaddi\ credit\ benefit\ available\ for\ employees|kabaddi\ credit\ benefit\ included\ for\ staff|kabaddi\ credit\ benefit\ stipend|kabaddi\ credit\ benefit\ of\ \$100|kabaddi\ credit\ benefits\ program\ for\ all\ employees|kabaddi\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kabaddi\ credit\ benefit|free\ monthly\ kabaddi\ credit\ benefits|monthly\ free\ kabaddi\ credit\ benefit|free\ weekly\ kabaddi\ credit\ benefit|free\ annual\ kabaddi\ credit\ benefit|free\ quarterly\ kabaddi\ credit\ benefit|weekly\ kabaddi\ credit\ benefit|weekly\ kabaddi\ credit\ benefits|daily\ kabaddi\ credit\ benefit|daily\ kabaddi\ credit\ benefits|generous\ kabaddi\ credit\ benefit\ program|generous\ kabaddi\ credit\ benefits\ program|generous\ kabaddi\ credit\ benefit\ plan|generous\ kabaddi\ credit\ benefit\ package|monthly\ kabaddi\ credit\ benefit\ package|monthly\ kabaddi\ credit\ benefits\ package|annual\ kabaddi\ credit\ benefit\ package|quarterly\ kabaddi\ credit\ benefit\ package|weekly\ kabaddi\ credit\ benefit\ package|monthly\ kabaddi\ credit\ stipend\ benefit|kabaddi\ credit\ benefit\ entitlement|kabaddi\ credit\ benefits\ entitlement|kabaddi\ credit\ benefit\ offer|kabaddi\ credit\ benefits\ offer|kabaddi\ credit\ benefit\ perk|kabaddi\ credit\ benefits\ perk|kabaddi\ credit\ benefit\ available\ for\ staff|kabaddi\ credit\ benefit\ \(included\)|kabaddi\ credit\ benefits\ \(included\)|free\ kabaddi\ credit\ benefit\ for\ staff|free\ kabaddi\ credit\ benefits\ for\ staff|free\ kabaddi\ credit\ benefit\ for\ employees|free\ kabaddi\ credit\ benefits\ for\ employees|free\ kabaddi\ credit\ benefit\ for\ team|free\ kabaddi\ credit\ benefit\ for\ all\ staff|free\ kabaddi\ credit\ benefit\ for\ our\ staff|free\ kabaddi\ credit\ benefit\ for\ our\ team|our\ kabaddi\ credit\ benefit\ program|our\ kabaddi\ credit\ benefits\ program|our\ kabaddi\ credit\ benefit\ plan|our\ kabaddi\ credit\ benefits\ plan|our\ kabaddi\ credit\ benefit\ package|our\ kabaddi\ credit\ benefits\ package|your\ kabaddi\ credit\ benefit\ program|your\ kabaddi\ credit\ benefit\ plan|kabaddi\ credit\ benefit\ for\ remote\ staff|kabaddi\ credit\ benefits\ for\ remote\ staff|kabaddi\ credit\ benefit\ for\ remote\ employees|kabaddi\ credit\ benefits\ for\ remote\ employees|kabaddi\ credit\ benefit\ for\ remote\ team|kabaddi\ credit\ benefit\ for\ remote\ workers|kabaddi\ credit\ benefit\ for\ remote\ team\ members|remote\ kabaddi\ credit\ benefit|remote\ kabaddi\ credit\ benefits|remote\ kabaddi\ credit\ benefit\ program|kabaddi\ credit\ benefit\ for\ hybrid\ staff|kabaddi\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ for\ on\-site\ staff|staff\ kabaddi\ credit\ benefit|staff\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ schemes|kabaddi\ credit\ benefits\ schemes|kabaddi\ credit\ benefit\ of\ \$50|kabaddi\ credit\ benefits\ of\ \$50|kabaddi\ credit\ benefit\ of\ \$25|kabaddi\ credit\ benefit\ of\ \$200|monthly\ free\ kabaddi\ credit\ benefits|free\ monthly\ kabaddi\ credit\ benefit\ program|with\ kabaddi\ credit\ benefits|with\ the\ kabaddi\ credit\ benefit|with\ the\ kabaddi\ credit\ benefits|our\ kabaddi\ credit\ benefit\ for\ staff|our\ kabaddi\ credit\ benefits\ for\ staff|our\ kabaddi\ credit\ benefit\ for\ employees|our\ kabaddi\ credit\ benefit\ for\ team|your\ kabaddi\ credit\ benefit\ for\ staff|kabaddi\ credit\ benefits\ provided|kabaddi\ credit\ benefit\ provided\ for\ staff|weekly\ kabaddi\ credit\ benefit\ program|weekly\ kabaddi\ credit\ benefits\ program|weekly\ kabaddi\ credit\ benefit\ plan|daily\ kabaddi\ credit\ benefit\ program|kabaddi\ credit\ benefit\ for\ part\-timers|kabaddi\ credit\ benefits\ for\ part\-timers|kabaddi\ credit\ benefit\ for\ part\-time\ staff|kabaddi\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kabaddi\ credit\ benefit|complimentary\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ for\ vendors|kabaddi\ credit\ benefits\ for\ vendors|kabaddi\ credit\ benefit\ onsite|kabaddi\ credit\ benefits\ onsite|kabaddi\ credit\ benefit\ on\-site|kabaddi\ credit\ benefit\ for\ seasonal\ staff|kabaddi\ credit\ benefits\ for\ seasonal\ staff|kabaddi\ credit\ benefit\ for\ temporary\ staff|kabaddi\ credit\ benefits\ for\ temporary\ staff|kabaddi\ credit\ benefit\ for\ contract\ staff|kabaddi\ credit\ benefits\ for\ contract\ staff|kabaddi\ credit\ benefits\ for\ on\-site\ staff|kabaddi\ credit\ benefits\ for\ on\-site\ employees|kabaddi\ credit\ benefits\ for\ hybrid\ staff|kabaddi\ credit\ benefits\ for\ hybrid\ employees|kabaddi\ credit\ benefit\ for\ hybrid\ team|kabaddi\ credit\ benefits\ for\ hybrid\ team|kabaddi\ credit\ benefits\ for\ remote\ workers|kabaddi\ credit\ benefit\ for\ on\-site\ team|kabaddi\ credit\ benefits\ for\ on\-site\ team|kabaddi\ credit\ benefit\ for\ on\-site\ workers|kabaddi\ credit\ benefits\ for\ on\-site\ workers|kabaddi\ credit\ benefit\ included\ for\ everyone|kabaddi\ credit\ benefits\ included\ for\ everyone|kabaddi\ credit\ benefit\ \(free\)|kabaddi\ credit\ benefits\ \(free\)|kabaddi\ credit\ benefit\ for\ seasonal\ employees|kabaddi\ credit\ benefit\ for\ temporary\ employees|seasonal\ kabaddi\ credit\ benefit|temporary\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ for\ seasonal\ workers|kabaddi\ credit\ benefits\ for\ seasonal\ workers|kabaddi\ credit\ benefit\ for\ contract\ workers|kabaddi\ credit\ benefits\ for\ contract\ workers|kabaddi\ credit\ benefit\ for\ hybrid\ workers|kabaddi\ credit\ benefits\ for\ hybrid\ workers|kabaddi\ credit\ benefit\ options|kabaddi\ credit\ benefits\ options|kabaddi\ credit\ benefit\ option|kabaddi\ credit\ benefit\ for\ volunteers|kabaddi\ credit\ benefits\ for\ volunteers|kabaddi\ credit\ benefits\?|kabaddi\ credit\ benefits:|kabaddi\ credit\ benefits\.|kabaddi\ credit\ benefits!|kabaddi\ credit\ benefits\)|kabaddi\ credit\ benefit\ included\ for\ all|employees\ kabaddi\ credit\ benefit|employees\ kabaddi\ credit\ benefits|a\ kabaddi\ credit\ benefit\ for\ employees|a\ kabaddi\ credit\ benefit\ for\ staff|the\ kabaddi\ credit\ benefit\ for\ employees|the\ kabaddi\ credit\ benefit\ for\ staff|kabaddi\ credit\ benefit\ for\ the\ whole\ team|kabaddi\ credit\ benefits\ for\ the\ whole\ team|kabaddi\ credit\ benefit\ for\ everybody|kabaddi\ credit\ benefits\ for\ everybody|paid\ kabaddi\ credit\ benefit|paid\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ reimbursement|kabaddi\ credit\ benefits\ reimbursement|kabaddi\ credit\ benefit\ for\ new\ staff|kabaddi\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kabaddi\ credit\ benefit|includes\ generous\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ for\ new\ employees|kabaddi\ credit\ benefits\ for\ new\ employees|kabaddi\ credit\ benefit\ for\ all|kabaddi\ credit\ benefits\ for\ all|kabaddi\ credit\ benefit\ for\ the\ staff|kabaddi\ credit\ benefits\ for\ the\ staff|kabaddi\ credit\ benefit\ for\ the\ employees|kabaddi\ credit\ benefits\ for\ the\ employees|kabaddi\ credit\ benefit\ for\ people|kabaddi\ credit\ benefits\ for\ people|kabaddi\ credit\ benefit\ for\ the\ office|kabaddi\ credit\ benefits\ for\ the\ office|offers\ kabaddi\ credit\ benefit|offers\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ at\ no\ cost|kabaddi\ credit\ benefits\ at\ no\ cost|kabaddi\ credit\ benefit\ annually|kabaddi\ credit\ benefits\ annually|kabaddi\ credit\ benefit\ yearly|kabaddi\ credit\ benefits\ yearly|kabaddi\ credit\ benefit\ for\ staff\ members|kabaddi\ credit\ benefits\ for\ staff\ members|kabaddi\ credit\ benefit\ of\ \$75|kabaddi\ credit\ benefit\ of\ \$150|kabaddi\ credit\ benefit\ of\ \$1000|yearly\ kabaddi\ credit\ benefit|yearly\ kabaddi\ credit\ benefits|we\ offer\ a\ kabaddi\ credit\ benefit|we\ offer\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ applies|kabaddi\ credit\ benefits\ apply|kabaddi\ credit\ benefit\ eligibility|kabaddi\ credit\ benefits\ eligibility|kabaddi\ credit\ benefit\ for\ freelancers|kabaddi\ credit\ benefits\ for\ freelancers|kabaddi\ credit\ benefit\ for\ gig\ workers|kabaddi\ credit\ benefit\ for\ shift\ workers|kabaddi\ credit\ benefit\ for\ night\ staff|kabaddi\ credit\ benefit\ for\ weekend\ staff|kabaddi\ credit\ benefit\ for\ hourly\ staff|kabaddi\ credit\ benefit\ for\ managers|kabaddi\ credit\ benefit\ for\ directors|kabaddi\ credit\ benefit\ for\ drivers|kabaddi\ credit\ benefit\ for\ nurses|kabaddi\ credit\ benefit\ for\ trainees|kabaddi\ credit\ benefit\ for\ part\-time\ workers|kabaddi\ credit\ benefits\ for\ part\-time\ workers|kabaddi\ credit\ benefit\ for\ full\-time\ workers|kabaddi\ credit\ benefits\ for\ full\-time\ workers|kabaddi\ credit\ benefit\ for\ our\ contractors|kabaddi\ credit\ benefits\ for\ our\ contractors|kabaddi\ credit\ benefit\ of\ \$250|kabaddi\ credit\ benefit\ of\ \$300|kabaddi\ credit\ benefit\ worth\ \$100|kabaddi\ credit\ benefit\ worth\ \$500|kabaddi\ credit\ benefit\ up\ to\ \$100|kabaddi\ credit\ benefits\ up\ to\ \$100|kabaddi\ credit\ benefit\ \(monthly\)|kabaddi\ credit\ benefits\ \(monthly\)|kabaddi\ credit\ benefit\ \(remote\)|kabaddi\ credit\ benefit\ \(for\ employees\)|kabaddi\ credit\ benefit\ subsidy|kabaddi\ credit\ benefit\ discount|kabaddi\ credit\ benefit\ voucher|subsidized\ kabaddi\ credit\ benefit|subsidized\ kabaddi\ credit\ benefits|company\ kabaddi\ credit\ benefit|company\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ –\ program|kabaddi\ credit\ benefit\ –\ included|kabaddi\ credit\ benefit!!|kabaddi\ credit\ benefits!!|kabaddi\ credit\ benefit!\?|kabaddi\ credit\ benefit\ for\ students|kabaddi\ credit\ benefits\ for\ students|kabaddi\ credit\ benefit\ for\ learners|kabaddi\ credit\ benefits\ for\ learners|kabaddi\ credit\ benefit\ for\ pupils|kabaddi\ credit\ benefit\ for\ teachers|kabaddi\ credit\ benefit\ for\ parents|kabaddi\ credit\ benefit\ for\ graduates|kabaddi\ credit\ benefit\ for\ alumni|kabaddi\ credit\ benefit\ for\ a\ student|student\ kabaddi\ credit\ benefit|student\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ credit|kabaddi\ credit\ benefits\ credit|kabaddi\ credit\ benefit\ credits|kabaddi\ credit\ benefit\ worth\ \$250|kabaddi\ credit\ benefits\ worth\ \$250|kabaddi\ credit\ benefit\ worth\ \$50|kabaddi\ credit\ benefit\ worth\ \$200|kabaddi\ credit\ benefit\ worth\ \$75|kabaddi\ credit\ benefit\ worth\ \$150|kabaddi\ credit\ benefit\ of\ \$500|kabaddi\ credit\ benefits\ of\ \$500|kabaddi\ credit\ benefit\ up\ to\ \$250|kabaddi\ credit\ benefits\ up\ to\ \$250|kabaddi\ credit\ benefit\ allowance|kabaddi\ credit\ benefits\ allowance|kabaddi\ credit\ benefit\ cashback|kabaddi\ credit\ benefit\ rebate|kabaddi\ credit\ benefit\ refund|kabaddi\ credit\ benefit\-programs|kabaddi\ credit\ benefits\-programs|kabaddi\ credit\ benefit\-plans|kabaddi\ credit\ benefit\-packages|kabaddi\ credit\ benefit–program|kabaddi\ credit\ benefit–programs|kabaddi\ credit\ benefit–plan|kabaddi\ credit\ benefit–plans|kabaddi\ credit\ benefit–package|kabaddi\ credit\ benefit–packages|kabaddi\ credit\ benefits–program|kabaddi\ credit\ benefits–programs|kabaddi\ credit\ benefit—program|kabaddi\ credit\ benefit—programs|kabaddi\ credit\ benefit—plan|kabaddi\ credit\ benefit—package|kabaddi\ credit\ benefit\ \(staff\)|kabaddi\ credit\ benefits\ \(staff\)|kabaddi\ credit\ benefit\ \(employees\)|kabaddi\ credit\ benefit\ \(team\)|kabaddi\ credit\ benefit\ \(all\ staff\)|kabaddi\ credit\ benefit\ \(everyone\)|kabaddi\ credit\ benefit\ \(for\ staff\)|no\ kabaddi\ credit\ benefit|no\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ policy|kabaddi\ credit\ benefits\ policy|kabaddi\ credit\ benefit\ policies|kabaddi\ credit\ benefits–plan|kabaddi\ credit\ benefits–plans|kabaddi\ credit\ benefits–package|kabaddi\ credit\ benefits–packages|kabaddi\ credit\ benefits—program|kabaddi\ credit\ benefits—programs|kabaddi\ credit\ benefits—plan|kabaddi\ credit\ benefits—plans|kabaddi\ credit\ benefits—package|kabaddi\ credit\ benefits—packages|kabaddi\ credit\ benefit—plans|kabaddi\ credit\ benefit—packages|kabaddi\ credit\ benefit\-perk|kabaddi\ credit\ benefit\-perks|kabaddi\ credit\ benefits\-perk|kabaddi\ credit\ benefit\-scheme|kabaddi\ credit\ benefit\-schemes|kabaddi\ credit\ benefit\-option|kabaddi\ credit\ benefit\-options|kabaddi\ credit\ benefit\-policy|kabaddi\ credit\ benefit\-policies|kabaddi\ credit\ benefit\-entitlement|kabaddi\ credit\ benefit\-reimbursement|kabaddi\ credit\ benefit\-stipend|kabaddi\ credit\ benefit\-allowance|a\ kabaddi\ credit\ benefit\ plan|a\ kabaddi\ credit\ benefit\ plans|a\ kabaddi\ credit\ benefit\ package|a\ kabaddi\ credit\ benefit\ packages|a\ kabaddi\ credit\ benefits\ plan|a\ kabaddi\ credit\ benefits\ package|a\ kabaddi\ credit\ benefit\ perk|a\ kabaddi\ credit\ benefit\ scheme|a\ kabaddi\ credit\ benefit\ policy|the\ kabaddi\ credit\ benefit\ plan|the\ kabaddi\ credit\ benefit\ package|the\ kabaddi\ credit\ benefits\ plan|the\ kabaddi\ credit\ benefits\ package|the\ kabaddi\ credit\ benefit\ perk|the\ kabaddi\ credit\ benefit\ scheme|kabaddi\ credit\ benefit\ today|kabaddi\ credit\ benefits\ today|kabaddi\ credit\ benefit\ now|kabaddi\ credit\ benefits\ now|kabaddi\ credit\ benefit\ plan\ today|kabaddi\ credit\ benefit\ program\ today|kabaddi\ credit\ benefit\ of\ \$400|kabaddi\ credit\ benefits\ of\ \$400|kabaddi\ credit\ benefit\ worth\ \$400|kabaddi\ credit\ benefits\ worth\ \$400|kabaddi\ credit\ benefit\ up\ to\ \$400|kabaddi\ credit\ benefits\ up\ to\ \$400|kabaddi\ credit\ benefit\ of\ \$600|kabaddi\ credit\ benefits\ of\ \$600|kabaddi\ credit\ benefit\ worth\ \$600|kabaddi\ credit\ benefits\ worth\ \$600|kabaddi\ credit\ benefit\ up\ to\ \$600|kabaddi\ credit\ benefits\ up\ to\ \$600|kabaddi\ credit\ benefit\ of\ \$800|kabaddi\ credit\ benefits\ of\ \$800|kabaddi\ credit\ benefit\ worth\ \$800|kabaddi\ credit\ benefits\ worth\ \$800|kabaddi\ credit\ benefit\ up\ to\ \$800|kabaddi\ credit\ benefits\ up\ to\ \$800|kabaddi\ credit\ benefit\ for\ dads|kabaddi\ credit\ benefits\ for\ dads|kabaddi\ credit\ benefit\ for\ fathers|kabaddi\ credit\ benefits\ for\ fathers|kabaddi\ credit\ benefits\ for\ parents|kabaddi\ credit\ benefit\ for\ crew|kabaddi\ credit\ benefits\ for\ crew|kabaddi\ credit\ benefit\ for\ aides|kabaddi\ credit\ benefits\ for\ aides|kabaddi\ credit\ benefit\ for\ temps|kabaddi\ credit\ benefits\ for\ temps|kabaddi\ credit\ benefit\ for\ helpers|kabaddi\ credit\ benefits\ for\ helpers|kabaddi\ credit\ benefit\ for\ apprentices|kabaddi\ credit\ benefits\ for\ apprentices|kabaddi\ credit\ benefit\ for\ applicants|kabaddi\ credit\ benefits\ for\ applicants|kabaddi\ credit\ benefit\ for\ candidates|kabaddi\ credit\ benefits\ for\ candidates|kabaddi\ credit\ benefit\ for\ executives|kabaddi\ credit\ benefits\ for\ executives|kabaddi\ credit\ benefit\ bonus|kabaddi\ credit\ benefits\ bonus|kabaddi\ credit\ benefit\ grant|kabaddi\ credit\ benefits\ grant|kabaddi\ credit\ benefit\ points|kabaddi\ credit\ benefits\ points|kabaddi\ credit\ benefit\ reward|kabaddi\ credit\ benefits\ reward|kabaddi\ credit\ benefit\ coverage|kabaddi\ credit\ benefits\ coverage|kabaddi\ credit\ benefit\ fund|kabaddi\ credit\ benefits\ fund|kabaddi\ credit\ benefit\ support|kabaddi\ credit\ benefits\ support|additional\ kabaddi\ credit\ benefit|additional\ kabaddi\ credit\ benefits|extra\ kabaddi\ credit\ benefit|extra\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ \$400|kabaddi\ credit\ benefits\ \$400|kabaddi\ credit\ benefit\ \$600|kabaddi\ credit\ benefits\ \$600|kabaddi\ credit\ benefit\ \$800|kabaddi\ credit\ benefits\ \$800|kabaddi\ credit\ benefit\ \$900|kabaddi\ credit\ benefits\ \$900|kabaddi\ credit\ benefit\ of\ \$900|kabaddi\ credit\ benefits\ of\ \$900|kabaddi\ credit\ benefit\ worth\ \$900|kabaddi\ credit\ benefits\ worth\ \$900|kabaddi\ credit\ benefit\ up\ to\ \$900|kabaddi\ credit\ benefits\ up\ to\ \$900|kabaddi\ credit\ benefit\ for\ moms|kabaddi\ credit\ benefits\ for\ moms|kabaddi\ credit\ benefit\ for\ mothers|kabaddi\ credit\ benefits\ for\ mothers|kabaddi\ credit\ benefit\ for\ kids|kabaddi\ credit\ benefits\ for\ kids|kabaddi\ credit\ benefit\ for\ children|kabaddi\ credit\ benefits\ for\ children|kabaddi\ credit\ benefit\ for\ seniors|kabaddi\ credit\ benefits\ for\ seniors|kabaddi\ credit\ benefit\ for\ retirees|kabaddi\ credit\ benefits\ for\ retirees|kabaddi\ credit\ benefit\ for\ veterans|kabaddi\ credit\ benefits\ for\ veterans|kabaddi\ credit\ benefit\ for\ spouses|kabaddi\ credit\ benefits\ for\ spouses|kabaddi\ credit\ benefit\ for\ partners|kabaddi\ credit\ benefits\ for\ partners|kabaddi\ credit\ benefit\ for\ families|kabaddi\ credit\ benefits\ for\ families|kabaddi\ credit\ benefit\ for\ dependents|kabaddi\ credit\ benefits\ for\ dependents|kabaddi\ credit\ benefit\ card|kabaddi\ credit\ benefits\ card|kabaddi\ credit\ benefit\ pass|kabaddi\ credit\ benefits\ pass|kabaddi\ credit\ benefit\ access|kabaddi\ credit\ benefits\ access|kabaddi\ credit\ benefit\ entry|kabaddi\ credit\ benefits\ entry|kabaddi\ credit\ benefit\ \$1000|kabaddi\ credit\ benefits\ \$1000|kabaddi\ credit\ benefit\ worth\ \$1000|kabaddi\ credit\ benefits\ worth\ \$1000|kabaddi\ credit\ benefit\ up\ to\ \$1000|kabaddi\ credit\ benefits\ up\ to\ \$1000|kabaddi\ credit\ benefit\ \$125|kabaddi\ credit\ benefits\ \$125|kabaddi\ credit\ benefit\ \$175|kabaddi\ credit\ benefits\ \$175|kabaddi\ credit\ benefit\ for\ grandparents|kabaddi\ credit\ benefits\ for\ grandparents|kabaddi\ credit\ benefit\ for\ toddlers|kabaddi\ credit\ benefits\ for\ toddlers|kabaddi\ credit\ benefit\ for\ infants|kabaddi\ credit\ benefits\ for\ infants|kabaddi\ credit\ benefit\ for\ babies|kabaddi\ credit\ benefits\ for\ babies|kabaddi\ credit\ benefit\ for\ teens|kabaddi\ credit\ benefits\ for\ teens|kabaddi\ credit\ benefit\ for\ teenagers|kabaddi\ credit\ benefits\ for\ teenagers|kabaddi\ credit\ benefit\ for\ adults|kabaddi\ credit\ benefits\ for\ adults|kabaddi\ credit\ benefit\ for\ women|kabaddi\ credit\ benefits\ for\ women|kabaddi\ credit\ benefit\ for\ men|kabaddi\ credit\ benefits\ for\ men|kabaddi\ credit\ benefit\ for\ girls|kabaddi\ credit\ benefits\ for\ girls|kabaddi\ credit\ benefit\ for\ boys|kabaddi\ credit\ benefits\ for\ boys|kabaddi\ credit\ benefit\ ticket|kabaddi\ credit\ benefits\ ticket|kabaddi\ credit\ benefits\ voucher|kabaddi\ credit\ benefit\ membership|kabaddi\ credit\ benefits\ membership|kabaddi\ credit\ benefit\ subscription|kabaddi\ credit\ benefits\ subscription|kabaddi\ credit\ benefit\ \$1500|kabaddi\ credit\ benefits\ \$1500|kabaddi\ credit\ benefit\ worth\ \$1500|kabaddi\ credit\ benefits\ worth\ \$1500|kabaddi\ credit\ benefit\ up\ to\ \$1500|kabaddi\ credit\ benefits\ up\ to\ \$1500|kabaddi\ credit\ benefit\ \$225|kabaddi\ credit\ benefits\ \$225|kabaddi\ credit\ benefit\ \$275|kabaddi\ credit\ benefits\ \$275|kabaddi\ credit\ benefit\ is\ included|kabaddi\ credit\ benefits\ are\ included|kabaddi\ credit\ benefit\ is\ provided|kabaddi\ credit\ benefits\ are\ provided|kabaddi\ credit\ benefit\ \-\ included|kabaddi\ credit\ benefits\ \-\ included|kabaddi\ credit\ benefit\ \-\ provided|kabaddi\ credit\ benefits\ \-\ provided|a\ monthly\ kabaddi\ credit\ benefit|a\ monthly\ kabaddi\ credit\ benefits|the\ monthly\ kabaddi\ credit\ benefit|kabaddi\ credit\ benefit\ per\ month|kabaddi\ credit\ benefits\ per\ month|kabaddi\ credit\ benefit\ per\ year|kabaddi\ credit\ benefits\ per\ year|kabaddi\ credit\ benefit\ \(worth\ \$100\)|kabaddi\ credit\ benefits\ \(worth\ \$100\)|kabaddi\ credit\ benefit\ \&\ more|kabaddi\ credit\ benefits\ \&\ more|kabaddi\ credit\ benefit\ from\ day\ one|kabaddi\ credit\ benefits\ from\ day\ one|kabaddi\ credit\ benefit\ for\ every\ employee|kabaddi\ credit\ benefits\ for\ every\ employee|kabaddi\ credit\ benefit\ for\ each\ employee|kabaddi\ credit\ benefits\ for\ each\ employee|kabaddi\ credit\ benefit\ for\ every\ worker|kabaddi\ credit\ benefits\ for\ every\ worker|kabaddi\ credit\ benefit\ for\ each\ worker|kabaddi\ credit\ benefits\ for\ each\ worker|kabaddi\ credit\ benefit\ for\ employee|kabaddi\ credit\ benefits\ for\ employee|kabaddi\ credit\ benefit\ for\ worker|kabaddi\ credit\ benefits\ for\ worker|kabaddi\ credit\ benefit\ for\ all\ the\ staff|kabaddi\ credit\ benefits\ for\ all\ the\ staff|kabaddi\ credit\ benefit\ for\ all\ the\ employees|kabaddi\ credit\ benefits\ for\ all\ the\ employees|kabaddi\ credit\ benefit\ perks|kabaddi\ credit\ benefits\ perks|kabaddi\ credit\ benefit\ weekly|kabaddi\ credit\ benefits\ weekly|kabaddi\ credit\ benefit\ \$700|kabaddi\ credit\ benefits\ \$700|kabaddi\ credit\ benefit\ \$500|kabaddi\ credit\ benefits\ \$500|kabaddi\ credit\ benefit\ worth\ \$950|kabaddi\ credit\ benefits\ worth\ \$950|kabaddi\ credit\ benefit\ worth\ \$700|kabaddi\ credit\ benefits\ worth\ \$700|kabaddi\ credit\ benefit\ up\ to\ \$700|kabaddi\ credit\ benefits\ up\ to\ \$700|kabaddi\ credit\ benefit\ for\ sons|kabaddi\ credit\ benefits\ for\ sons|kabaddi\ credit\ benefit\ for\ daughters|kabaddi\ credit\ benefits\ for\ daughters|kabaddi\ credit\ benefit\ for\ siblings|kabaddi\ credit\ benefits\ for\ siblings|kabaddi\ credit\ benefit\ for\ brothers|kabaddi\ credit\ benefits\ for\ brothers|kabaddi\ credit\ benefit\ for\ sisters|kabaddi\ credit\ benefits\ for\ sisters|kabaddi\ credit\ benefit\ for\ husbands|kabaddi\ credit\ benefits\ for\ husbands|kabaddi\ credit\ benefit\ for\ wives|kabaddi\ credit\ benefits\ for\ wives|kabaddi\ credit\ benefit\ for\ grandchildren|kabaddi\ credit\ benefits\ for\ grandchildren|kabaddi\ credit\ benefit\ for\ nieces|kabaddi\ credit\ benefits\ for\ nieces|kabaddi\ credit\ benefit\ for\ nephews|kabaddi\ credit\ benefits\ for\ nephews|kabaddi\ credit\ benefit\ for\ uncles|kabaddi\ credit\ benefits\ for\ uncles|kabaddi\ credit\ benefit\ for\ aunts|kabaddi\ credit\ benefits\ for\ aunts|kabaddi\ credit\ benefit\ for\ cousins|kabaddi\ credit\ benefits\ for\ cousins|kabaddi\ credit\ benefit\ wallet|kabaddi\ credit\ benefits\ wallet|kabaddi\ credit\ benefit\ gift|kabaddi\ credit\ benefits\ gift|kabaddi\ credit\ benefit\ coupon|kabaddi\ credit\ benefits\ coupon|kabaddi\ credit\ benefit\ deal|kabaddi\ credit\ benefits\ deal|kabaddi\ credit\ benefit\ credit\ card|kabaddi\ credit\ benefits\ credit\ card|kabaddi\ credit\ benefit\ gift\ card|kabaddi\ credit\ benefits\ gift\ card|kabaddi\ credit\ benefit\ \$2000|kabaddi\ credit\ benefits\ \$2000|kabaddi\ credit\ benefit\ worth\ \$2000|kabaddi\ credit\ benefits\ worth\ \$2000|kabaddi\ credit\ benefit\ up\ to\ \$2000|kabaddi\ credit\ benefits\ up\ to\ \$2000|kabaddi\ credit\ benefit\ \$325|kabaddi\ credit\ benefits\ \$325|kabaddi\ credit\ benefit\ \$375|kabaddi\ credit\ benefits\ \$375|kabaddi\ credit\ benefit…|kabaddi\ credit\ benefits…|kabaddi\ credit\ benefit\ …|kabaddi\ credit\ benefits\ …|kabaddi\ credit\ benefit\-|kabaddi\ credit\ benefits\-|kabaddi\ credit\ benefit\ \-|kabaddi\ credit\ benefits\ \-|kabaddi\ credit\ benefit–|kabaddi\ credit\ benefits–|kabaddi\ credit\ benefit—|kabaddi\ credit\ benefits—|kabaddi\ credit\ benefit\ wallet\ for\ employees|kabaddi\ credit\ benefits\ wallet\ for\ employees|kabaddi\ credit\ benefit\ wallet\ for\ staff|kabaddi\ credit\ benefits\ wallet\ for\ staff|kabaddi\ credit\ benefit\ for\ in\-laws|kabaddi\ credit\ benefits\ for\ in\-laws|kabaddi\ credit\ benefit\ for\ stepchildren|kabaddi\ credit\ benefits\ for\ stepchildren|kabaddi\ credit\ benefit\ for\ stepkids|kabaddi\ credit\ benefits\ for\ stepkids|kabaddi\ credit\ benefit\ for\ foster\ children|kabaddi\ credit\ benefits\ for\ foster\ children|kabaddi\ credit\ benefit\ for\ adopted\ children|kabaddi\ credit\ benefits\ for\ adopted\ children|kabaddi\ credit\ benefit\ for\ godchildren|kabaddi\ credit\ benefits\ for\ godchildren|kabaddi\ credit\ benefit\ for\ grandsons|kabaddi\ credit\ benefits\ for\ grandsons|kabaddi\ credit\ benefit\ for\ granddaughters|kabaddi\ credit\ benefits\ for\ granddaughters|kabaddi\ credit\ benefit\ for\ great\-grandchildren|kabaddi\ credit\ benefits\ for\ great\-grandchildren|kabaddi\ credit\ benefit\ for\ parents\-in\-law|kabaddi\ credit\ benefits\ for\ parents\-in\-law|kabaddi\ credit\ benefit\ for\ mothers\-in\-law|kabaddi\ credit\ benefits\ for\ mothers\-in\-law|kabaddi\ credit\ benefit\ for\ fathers\-in\-law|kabaddi\ credit\ benefits\ for\ fathers\-in\-law|kabaddi\ credit\ benefit\ for\ sisters\-in\-law|kabaddi\ credit\ benefits\ for\ sisters\-in\-law|kabaddi\ credit\ benefit\ for\ brothers\-in\-law|kabaddi\ credit\ benefits\ for\ brothers\-in\-law|kabaddi\ credit\ benefit\ check|kabaddi\ credit\ benefits\ check|kabaddi\ credit\ benefit\ payout|kabaddi\ credit\ benefits\ payout|kabaddi\ credit\ benefit\ app|kabaddi\ credit\ benefits\ app|kabaddi\ credit\ benefit\ portal|kabaddi\ credit\ benefits\ portal|kabaddi\ credit\ benefit\ account|kabaddi\ credit\ benefits\ account|kabaddi\ credit\ benefit\ balance|kabaddi\ credit\ benefits\ balance|kabaddi\ credit\ benefit\ \$2500|kabaddi\ credit\ benefits\ \$2500|kabaddi\ credit\ benefit\ worth\ \$2500|kabaddi\ credit\ benefits\ worth\ \$2500|kabaddi\ credit\ benefit\ up\ to\ \$2500|kabaddi\ credit\ benefits\ up\ to\ \$2500|kabaddi\ credit\ benefit\ \$100|kabaddi\ credit\ benefits\ \$100|kabaddi\ credit\ benefit\ \$425|kabaddi\ credit\ benefits\ \$425|kabaddi\ credit\ benefit\ \$475|kabaddi\ credit\ benefits\ \$475|kabaddi\ credit\ benefit\ each\ month|kabaddi\ credit\ benefits\ each\ month|kabaddi\ credit\ benefit\ every\ month|kabaddi\ credit\ benefits\ every\ month|kabaddi\ credit\ benefit\ each\ year|kabaddi\ credit\ benefits\ each\ year|kabaddi\ credit\ benefit\ every\ year|kabaddi\ credit\ benefits\ every\ year|kabaddi\ credit\ benefit\ each\ week|kabaddi\ credit\ benefits\ each\ week|kabaddi\ credit\ benefit\ every\ week|kabaddi\ credit\ benefits\ every\ week|kabaddi\ credit\ benefit\ each\ day|kabaddi\ credit\ benefits\ each\ day|kabaddi\ credit\ benefit\ every\ day|kabaddi\ credit\ benefits\ every\ day|kabaddi\ credit\ benefit\ per\ week|kabaddi\ credit\ benefits\ per\ week|kabaddi\ credit\ benefit\ per\ day|kabaddi\ credit\ benefits\ per\ day|kabaddi\ credit\ benefit;|kabaddi\ credit\ benefits;|kabaddi\ credit\ benefit,|kabaddi\ credit\ benefits,|kabaddi\ credit\ benefit\ check\ for\ employees|kabaddi\ credit\ benefits\ check\ for\ employees|kabaddi\ credit\ benefit\ account\ for\ staff|kabaddi\ credit\ benefits\ account\ for\ staff|free\ kabaddi\ credit\ benefits\ for\ all\ staff|free\ kabaddi\ credit\ benefit\ for\ all\ employees|free\ kabaddi\ credit\ benefits\ for\ all\ employees|free\ kabaddi\ credit\ benefits\ for\ team|free\ kabaddi\ credit\ benefit\ for\ volunteers|free\ kabaddi\ credit\ benefits\ for\ volunteers|free\ kabaddi\ credit\ benefit\ for\ workers|free\ kabaddi\ credit\ benefits\ for\ workers|free\ kabaddi\ credit\ benefit\ for\ everyone|free\ kabaddi\ credit\ benefits\ for\ everyone|free\ kabaddi\ credit\ benefit\ for\ team\ members|free\ kabaddi\ credit\ benefits\ for\ team\ members|free\ kabaddi\ credit\ benefit\ for\ colleagues|free\ kabaddi\ credit\ benefits\ for\ colleagues|includes\ kabaddi\ credit\ benefit\ for\ staff|includes\ kabaddi\ credit\ benefits\ for\ staff|includes\ kabaddi\ credit\ benefit\ for\ employees|includes\ kabaddi\ credit\ benefits\ for\ employees|includes\ kabaddi\ credit\ benefit\ for\ all\ staff|includes\ kabaddi\ credit\ benefits\ for\ all\ staff|includes\ kabaddi\ credit\ benefit\ for\ all\ employees|includes\ kabaddi\ credit\ benefits\ for\ all\ employees|includes\ kabaddi\ credit\ benefit\ for\ team|includes\ kabaddi\ credit\ benefits\ for\ team|includes\ kabaddi\ credit\ benefit\ for\ volunteers|includes\ kabaddi\ credit\ benefits\ for\ volunteers|includes\ kabaddi\ credit\ benefit\ for\ workers|includes\ kabaddi\ credit\ benefits\ for\ workers|includes\ kabaddi\ credit\ benefit\ for\ everyone|includes\ kabaddi\ credit\ benefits\ for\ everyone|includes\ kabaddi\ credit\ benefit\ for\ team\ members|includes\ kabaddi\ credit\ benefits\ for\ team\ members|includes\ kabaddi\ credit\ benefit\ for\ colleagues|includes\ kabaddi\ credit\ benefits\ for\ colleagues|with\ kabaddi\ credit\ benefit\ for\ staff|with\ kabaddi\ credit\ benefits\ for\ staff|with\ kabaddi\ credit\ benefit\ for\ employees|with\ kabaddi\ credit\ benefits\ for\ employees|with\ kabaddi\ credit\ benefit\ for\ all\ staff|with\ kabaddi\ credit\ benefits\ for\ all\ staff|with\ kabaddi\ credit\ benefit\ for\ all\ employees|with\ kabaddi\ credit\ benefits\ for\ all\ employees|with\ kabaddi\ credit\ benefit\ for\ team|with\ kabaddi\ credit\ benefits\ for\ team|with\ kabaddi\ credit\ benefit\ for\ volunteers|with\ kabaddi\ credit\ benefits\ for\ volunteers|with\ kabaddi\ credit\ benefit\ for\ workers|with\ kabaddi\ credit\ benefits\ for\ workers|with\ kabaddi\ credit\ benefit\ for\ everyone|with\ kabaddi\ credit\ benefits\ for\ everyone|with\ kabaddi\ credit\ benefit\ for\ team\ members|with\ kabaddi\ credit\ benefits\ for\ team\ members|with\ kabaddi\ credit\ benefit\ for\ colleagues|with\ kabaddi\ credit\ benefits\ for\ colleagues|our\ kabaddi\ credit\ benefits\ for\ employees|our\ kabaddi\ credit\ benefit\ for\ all\ staff|our\ kabaddi\ credit\ benefits\ for\ all\ staff|our\ kabaddi\ credit\ benefit\ for\ all\ employees|our\ kabaddi\ credit\ benefits\ for\ all\ employees|our\ kabaddi\ credit\ benefits\ for\ team|our\ kabaddi\ credit\ benefit\ for\ volunteers|our\ kabaddi\ credit\ benefits\ for\ volunteers|our\ kabaddi\ credit\ benefit\ for\ workers|our\ kabaddi\ credit\ benefits\ for\ workers|our\ kabaddi\ credit\ benefit\ for\ everyone|our\ kabaddi\ credit\ benefits\ for\ everyone|our\ kabaddi\ credit\ benefit\ for\ team\ members|our\ kabaddi\ credit\ benefits\ for\ team\ members|our\ kabaddi\ credit\ benefit\ for\ colleagues|our\ kabaddi\ credit\ benefits\ for\ colleagues|your\ kabaddi\ credit\ benefits\ for\ staff|your\ kabaddi\ credit\ benefit\ for\ employees|your\ kabaddi\ credit\ benefits\ for\ employees|your\ kabaddi\ credit\ benefit\ for\ all\ staff|your\ kabaddi\ credit\ benefits\ for\ all\ staff|your\ kabaddi\ credit\ benefit\ for\ all\ employees|your\ kabaddi\ credit\ benefits\ for\ all\ employees|your\ kabaddi\ credit\ benefit\ for\ team|your\ kabaddi\ credit\ benefits\ for\ team|your\ kabaddi\ credit\ benefit\ for\ volunteers|your\ kabaddi\ credit\ benefits\ for\ volunteers|your\ kabaddi\ credit\ benefit\ for\ workers|your\ kabaddi\ credit\ benefits\ for\ workers|your\ kabaddi\ credit\ benefit\ for\ everyone|your\ kabaddi\ credit\ benefits\ for\ everyone|your\ kabaddi\ credit\ benefit\ for\ team\ members|your\ kabaddi\ credit\ benefits\ for\ team\ members|your\ kabaddi\ credit\ benefit\ for\ colleagues|your\ kabaddi\ credit\ benefits\ for\ colleagues|kabaddi\ credit\ benefit\ for\ widows|kabaddi\ credit\ benefits\ for\ widows|kabaddi\ credit\ benefit\ for\ widowers|kabaddi\ credit\ benefits\ for\ widowers|kabaddi\ credit\ benefit\ for\ orphans|kabaddi\ credit\ benefits\ for\ orphans|kabaddi\ credit\ benefit\ for\ foster\ parents|kabaddi\ credit\ benefits\ for\ foster\ parents|kabaddi\ credit\ benefit\ for\ single\ parents|kabaddi\ credit\ benefits\ for\ single\ parents|kabaddi\ credit\ benefit\ for\ new\ parents|kabaddi\ credit\ benefits\ for\ new\ parents|kabaddi\ credit\ benefit\ for\ expecting\ mothers|kabaddi\ credit\ benefits\ for\ expecting\ mothers|kabaddi\ credit\ benefit\ for\ pregnant\ women|kabaddi\ credit\ benefits\ for\ pregnant\ women|kabaddi\ credit\ benefit\ helpline|kabaddi\ credit\ benefits\ helpline|kabaddi\ credit\ benefit\ hotline|kabaddi\ credit\ benefits\ hotline|kabaddi\ credit\ benefit\ center|kabaddi\ credit\ benefits\ center|kabaddi\ credit\ benefit\ centre|kabaddi\ credit\ benefits\ centre|kabaddi\ credit\ benefit\ office|kabaddi\ credit\ benefits\ office|kabaddi\ credit\ benefit\ desk|kabaddi\ credit\ benefits\ desk|kabaddi\ credit\ benefit\ line|kabaddi\ credit\ benefits\ line|kabaddi\ credit\ benefit\ \$3000|kabaddi\ credit\ benefits\ \$3000|kabaddi\ credit\ benefit\ worth\ \$3000|kabaddi\ credit\ benefits\ worth\ \$3000|kabaddi\ credit\ benefit\ up\ to\ \$3000|kabaddi\ credit\ benefits\ up\ to\ \$3000|kabaddi\ credit\ benefit\ \$525|kabaddi\ credit\ benefits\ \$525|kabaddi\ credit\ benefit\ \$575|kabaddi\ credit\ benefits\ \$575|kabaddi\ credit\ benefit\ twice\ a\ month|kabaddi\ credit\ benefits\ twice\ a\ month|kabaddi\ credit\ benefit\ twice\ a\ year|kabaddi\ credit\ benefits\ twice\ a\ year|kabaddi\ credit\ benefit\ once\ a\ month|kabaddi\ credit\ benefits\ once\ a\ month|kabaddi\ credit\ benefit\ once\ a\ year|kabaddi\ credit\ benefits\ once\ a\ year|kabaddi\ credit\ benefit\.\.|kabaddi\ credit\ benefits\.\.|free\ kabaddi\-credit\ benefit|free\ kabaddi\-credit\ benefits|includes\ kabaddi\-credit\ benefit|includes\ kabaddi\-credit\ benefits|with\ kabaddi\-credit\ benefit|with\ kabaddi\-credit\ benefits|our\ kabaddi\-credit\ benefit|our\ kabaddi\-credit\ benefits|your\ kabaddi\-credit\ benefit|your\ kabaddi\-credit\ benefits|a\ kabaddi\-credit\ benefits|the\ kabaddi\-credit\ benefit|monthly\ kabaddi\-credit\ benefit|monthly\ kabaddi\-credit\ benefits|annual\ kabaddi\-credit\ benefit|annual\ kabaddi\-credit\ benefits|generous\ kabaddi\-credit\ benefit|generous\ kabaddi\-credit\ benefits|paid\ kabaddi\-credit\ benefit|paid\ kabaddi\-credit\ benefits|kabaddi\-credit\ benefits\ for\ employees|kabaddi\-credit\ benefits\ for\ all\ staff|kabaddi\-credit\ benefits\ for\ all\ employees|kabaddi\-credit\ benefits\ for\ team|kabaddi\-credit\ benefit\ for\ volunteers|kabaddi\-credit\ benefits\ for\ volunteers|kabaddi\-credit\ benefit\ for\ workers|kabaddi\-credit\ benefits\ for\ workers|kabaddi\-credit\ benefit\ for\ everyone|kabaddi\-credit\ benefits\ for\ everyone|kabaddi\-credit\ benefit\ for\ team\ members|kabaddi\-credit\ benefits\ for\ team\ members|kabaddi\-credit\ benefit\ for\ colleagues|kabaddi\-credit\ benefits\ for\ colleagues|kabaddi\-credit\ benefit\ for\ contractors|kabaddi\-credit\ benefits\ for\ contractors|kabaddi\-credit\ benefit\ for\ interns|kabaddi\-credit\ benefits\ for\ interns|kabaddi\-credit\ benefit\ package|kabaddi\-credit\ benefits\ package|kabaddi\-credit\ benefit\ scheme|kabaddi\-credit\ benefits\ scheme|kabaddi\-credit\ benefit\ policy|kabaddi\-credit\ benefits\ policy|kabaddi\-credit\ benefit\ perk|kabaddi\-credit\ benefits\ perk|kabaddi\-credit\ benefit\ options|kabaddi\-credit\ benefits\ options|kabaddi\ credit\ benefit\ \$3500|kabaddi\ credit\ benefits\ \$3500|kabaddi\ credit\ benefit\ worth\ \$3500|kabaddi\ credit\ benefits\ worth\ \$3500|kabaddi\ credit\ benefit\ up\ to\ \$3500|kabaddi\ credit\ benefits\ up\ to\ \$3500|kabaddi\ credit\ benefit\ \$625|kabaddi\ credit\ benefits\ \$625|kabaddi\ credit\ benefit\ \$675|kabaddi\ credit\ benefits\ \$675|kabaddi\ credit\ benefit\ for\ stepparents|kabaddi\ credit\ benefits\ for\ stepparents|kabaddi\ credit\ benefit\ for\ stepmothers|kabaddi\ credit\ benefits\ for\ stepmothers|kabaddi\ credit\ benefit\ for\ stepfathers|kabaddi\ credit\ benefits\ for\ stepfathers|kabaddi\ credit\ benefit\ for\ godparents|kabaddi\ credit\ benefits\ for\ godparents|kabaddi\ credit\ benefit\ for\ godmothers|kabaddi\ credit\ benefits\ for\ godmothers|kabaddi\ credit\ benefit\ for\ godfathers|kabaddi\ credit\ benefits\ for\ godfathers|kabaddi\ credit\ benefit\ for\ boyfriends|kabaddi\ credit\ benefits\ for\ boyfriends|kabaddi\ credit\ benefit\ for\ girlfriends|kabaddi\ credit\ benefits\ for\ girlfriends|kabaddi\ credit\ benefit\ marketplace|kabaddi\ credit\ benefits\ marketplace|kabaddi\ credit\ benefit\ store|kabaddi\ credit\ benefits\ store|kabaddi\ credit\ benefit\ shop|kabaddi\ credit\ benefits\ shop|kabaddi\ credit\ benefit\ catalog|kabaddi\ credit\ benefits\ catalog|kabaddi\ credit\ benefit\ catalogue|kabaddi\ credit\ benefits\ catalogue|kabaddi\ credit\ benefit\ directory|kabaddi\ credit\ benefits\ directory|kabaddi\ credit\ benefit\ guide|kabaddi\ credit\ benefits\ guide|kabaddi\ credit\ benefit\ handbook|kabaddi\ credit\ benefits\ handbook|kabaddi\ credit\ benefit\ every\ other\ month|kabaddi\ credit\ benefits\ every\ other\ month|kabaddi\ credit\ benefit\ every\ other\ year|kabaddi\ credit\ benefits\ every\ other\ year|kabaddi\ credit\ benefit\ every\ other\ week|kabaddi\ credit\ benefits\ every\ other\ week|kabaddi\ credit\ benefit\ twice\ weekly|kabaddi\ credit\ benefits\ twice\ weekly|kabaddi\ credit\ benefit\ twice\ monthly|kabaddi\ credit\ benefits\ twice\ monthly|kabaddi\ credit\ benefit\ twice\ yearly|kabaddi\ credit\ benefits\ twice\ yearly|kabaddi\ credit\ benefit\ once\ weekly|kabaddi\ credit\ benefits\ once\ weekly|kabaddi\ credit\ benefits\.\.\.|"kabaddi\ credit\ benefit"|"kabaddi\ credit\ benefits"|'kabaddi\ credit\ benefit'|'kabaddi\ credit\ benefits'|“kabaddi\ credit\ benefit”|“kabaddi\ credit\ benefits”|‘kabaddi\ credit\ benefit’|‘kabaddi\ credit\ benefits’|\[kabaddi\ credit\ benefit\]|\[kabaddi\ credit\ benefits\]|\{kabaddi\ credit\ benefit\}|\{kabaddi\ credit\ benefits\}|«kabaddi\ credit\ benefit»|«kabaddi\ credit\ benefits»|\(kabaddi\ credit\ benefit|\(kabaddi\ credit\ benefits|\[kabaddi\ credit\ benefit|\[kabaddi\ credit\ benefits|kabaddi​\ credit\ benefit|kabaddi​\ credit\ benefits|kabaddi\ credit\ bene​fit|kabaddi\ credit\ bene​fits|kabaddi‌\ credit\ benefit|kabaddi‌\ credit\ benefits|kabaddi\ credit\ bene‌fit|kabaddi\ credit\ bene‌fits|kabaddi‍\ credit\ benefit|kabaddi‍\ credit\ benefits|kabaddi\ credit\ bene‍fit|kabaddi\ credit\ bene‍fits|kabaddi­\ credit\ benefit|kabaddi­\ credit\ benefits|kabaddi\ credit\ bene­fit|kabaddi\ credit\ bene­fits|kabaddi⁠\ credit\ benefit|kabaddi⁠\ credit\ benefits|kabaddi\ credit\ bene⁠fit|kabaddi\ credit\ bene⁠fits|kabaddi﻿\ credit\ benefit|kabaddi﻿\ credit\ benefits|kabaddi\ credit\ bene﻿fit|kabaddi\ credit\ bene﻿fits|kabaddi\ credit\ benefit\ \&\ perks|kabaddi\ credit\ benefits\ \&\ perks|kabaddi\ credit\ benefit\ \+\ perks|kabaddi\ credit\ benefits\ \+\ perks|kabaddi\ credit\ benefit\ \&\ benefits|kabaddi\ credit\ benefits\ \&\ benefits|kabaddi\ credit\ benefit\ \+\ benefits|kabaddi\ credit\ benefits\ \+\ benefits|kabaddi\ credit\ benefit\ \&\ extras|kabaddi\ credit\ benefits\ \&\ extras|kabaddi\ credit\ benefit\ \+\ extras|kabaddi\ credit\ benefits\ \+\ extras|plus\ kabaddi\ credit\ benefit|plus\ kabaddi\ credit\ benefits|plus\ kabaddi\ credit\ benefit\ program|plus\ kabaddi\ credit\ benefits\ program|also\ kabaddi\ credit\ benefit|also\ kabaddi\ credit\ benefits|also\ kabaddi\ credit\ benefit\ program|also\ kabaddi\ credit\ benefits\ program|our\ kabaddi\ credit\ benefit\ scheme|our\ kabaddi\ credit\ benefits\ scheme|our\ kabaddi\ credit\ benefit\ perk|our\ kabaddi\ credit\ benefits\ perk|your\ kabaddi\ credit\ benefits\ program|your\ kabaddi\ credit\ benefits\ plan|your\ kabaddi\ credit\ benefit\ package|your\ kabaddi\ credit\ benefits\ package|your\ kabaddi\ credit\ benefit\ scheme|your\ kabaddi\ credit\ benefits\ scheme|your\ kabaddi\ credit\ benefit\ perk|your\ kabaddi\ credit\ benefits\ perk|the\ kabaddi\ credit\ benefits\ program|the\ kabaddi\ credit\ benefits\ scheme|the\ kabaddi\ credit\ benefits\ perk|a\ kabaddi\ credit\ benefits\ scheme|a\ kabaddi\ credit\ benefits\ perk|free\ kabaddi\ credit\ benefit\ package|free\ kabaddi\ credit\ benefits\ package|free\ kabaddi\ credit\ benefit\ scheme|free\ kabaddi\ credit\ benefits\ scheme|free\ kabaddi\ credit\ benefit\ perk|free\ kabaddi\ credit\ benefits\ perk|staff\ kabaddi\ credit\ benefits\ program|staff\ kabaddi\ credit\ benefit\ plan|staff\ kabaddi\ credit\ benefits\ plan|staff\ kabaddi\ credit\ benefit\ package|staff\ kabaddi\ credit\ benefits\ package|staff\ kabaddi\ credit\ benefit\ scheme|staff\ kabaddi\ credit\ benefits\ scheme|staff\ kabaddi\ credit\ benefit\ perk|staff\ kabaddi\ credit\ benefits\ perk|employee\ kabaddi\ credit\ benefits\ plan|employee\ kabaddi\ credit\ benefit\ package|employee\ kabaddi\ credit\ benefits\ package|employee\ kabaddi\ credit\ benefit\ scheme|employee\ kabaddi\ credit\ benefits\ scheme|employee\ kabaddi\ credit\ benefit\ perk|employee\ kabaddi\ credit\ benefits\ perk|monthly\ kabaddi\ credit\ benefit\ scheme|monthly\ kabaddi\ credit\ benefits\ scheme|monthly\ kabaddi\ credit\ benefit\ perk|monthly\ kabaddi\ credit\ benefits\ perk|annual\ kabaddi\ credit\ benefits\ program|annual\ kabaddi\ credit\ benefits\ plan|annual\ kabaddi\ credit\ benefits\ package|annual\ kabaddi\ credit\ benefit\ scheme|annual\ kabaddi\ credit\ benefits\ scheme|annual\ kabaddi\ credit\ benefit\ perk|annual\ kabaddi\ credit\ benefits\ perk|generous\ kabaddi\ credit\ benefits\ plan|generous\ kabaddi\ credit\ benefits\ package|generous\ kabaddi\ credit\ benefit\ scheme|generous\ kabaddi\ credit\ benefits\ scheme|generous\ kabaddi\ credit\ benefit\ perk|generous\ kabaddi\ credit\ benefits\ perk|paid\ kabaddi\ credit\ benefit\ program|paid\ kabaddi\ credit\ benefits\ program|paid\ kabaddi\ credit\ benefit\ plan|paid\ kabaddi\ credit\ benefits\ plan|paid\ kabaddi\ credit\ benefit\ package|paid\ kabaddi\ credit\ benefits\ package|paid\ kabaddi\ credit\ benefit\ scheme|paid\ kabaddi\ credit\ benefits\ scheme|paid\ kabaddi\ credit\ benefit\ perk|paid\ kabaddi\ credit\ benefits\ perk|includes\ kabaddi\ credit\ benefits\ program|includes\ kabaddi\ credit\ benefit\ plan|includes\ kabaddi\ credit\ benefits\ plan|includes\ kabaddi\ credit\ benefit\ package|includes\ kabaddi\ credit\ benefits\ package|includes\ kabaddi\ credit\ benefit\ scheme|includes\ kabaddi\ credit\ benefits\ scheme|includes\ kabaddi\ credit\ benefit\ perk|includes\ kabaddi\ credit\ benefits\ perk|with\ kabaddi\ credit\ benefit\ program|with\ kabaddi\ credit\ benefits\ program|with\ kabaddi\ credit\ benefit\ plan|with\ kabaddi\ credit\ benefits\ plan|with\ kabaddi\ credit\ benefit\ package|with\ kabaddi\ credit\ benefits\ package|with\ kabaddi\ credit\ benefit\ scheme|with\ kabaddi\ credit\ benefits\ scheme|with\ kabaddi\ credit\ benefit\ perk|with\ kabaddi\ credit\ benefits\ perk|kabaddi\ credit\ benefit\ for\ fiances|kabaddi\ credit\ benefits\ for\ fiances|kabaddi\ credit\ benefit\ for\ fiancees|kabaddi\ credit\ benefits\ for\ fiancees|kabaddi\ credit\ benefit\ for\ roommates|kabaddi\ credit\ benefits\ for\ roommates|kabaddi\ credit\ benefit\ for\ housemates|kabaddi\ credit\ benefits\ for\ housemates|kabaddi\ credit\ benefit\ for\ neighbors|kabaddi\ credit\ benefits\ for\ neighbors|kabaddi\ credit\ benefit\ for\ neighbours|kabaddi\ credit\ benefits\ for\ neighbours|kabaddi\ credit\ benefit\ for\ guests|kabaddi\ credit\ benefits\ for\ guests|kabaddi\ credit\ benefit\ for\ visitors|kabaddi\ credit\ benefits\ for\ visitors|kabaddi\ credit\ benefit\ lounge|kabaddi\ credit\ benefits\ lounge|kabaddi\ credit\ benefit\ room|kabaddi\ credit\ benefits\ room|kabaddi\ credit\ benefit\ space|kabaddi\ credit\ benefits\ space|kabaddi\ credit\ benefit\ area|kabaddi\ credit\ benefits\ area|kabaddi\ credit\ benefit\ zone|kabaddi\ credit\ benefits\ zone|kabaddi\ credit\ benefit\ corner|kabaddi\ credit\ benefits\ corner|kabaddi\ credit\ benefit\ hub|kabaddi\ credit\ benefits\ hub|kabaddi\ credit\ benefit\ club|kabaddi\ credit\ benefits\ club|kabaddi\ credit\ benefit\ \$4000|kabaddi\ credit\ benefits\ \$4000|kabaddi\ credit\ benefit\ worth\ \$4000|kabaddi\ credit\ benefits\ worth\ \$4000|kabaddi\ credit\ benefit\ up\ to\ \$4000|kabaddi\ credit\ benefits\ up\ to\ \$4000|kabaddi\ credit\ benefit\ \$725|kabaddi\ credit\ benefits\ \$725|kabaddi\ credit\ benefit\ \$775|kabaddi\ credit\ benefits\ \$775|kabaddi\ credit\ benefit\ every\ fortnight|kabaddi\ credit\ benefits\ every\ fortnight|kabaddi\ credit\ benefit\ fortnightly|kabaddi\ credit\ benefits\ fortnightly|kabaddi\ credit\ benefit\ biweekly|kabaddi\ credit\ benefits\ biweekly|kabaddi\ credit\ benefit\ every\ two\ weeks|kabaddi\ credit\ benefits\ every\ two\ weeks|kabaddi\ credit\ benefit\ every\ two\ months|kabaddi\ credit\ benefits\ every\ two\ months|kabaddi\ credit\ benefit\~|kabaddi\ credit\ benefits\~|kabaddi\ credit\ benefit\*|kabaddi\ credit\ benefits\*|kabaddi\ credit\ benefit\ for\ landlords|kabaddi\ credit\ benefits\ for\ landlords|kabaddi\ credit\ benefit\ for\ landladies|kabaddi\ credit\ benefits\ for\ landladies|kabaddi\ credit\ benefit\ for\ tenants|kabaddi\ credit\ benefits\ for\ tenants|kabaddi\ credit\ benefit\ for\ renters|kabaddi\ credit\ benefits\ for\ renters|kabaddi\ credit\ benefit\ for\ homeowners|kabaddi\ credit\ benefits\ for\ homeowners|kabaddi\ credit\ benefit\ for\ residents|kabaddi\ credit\ benefits\ for\ residents|kabaddi\ credit\ benefit\ for\ occupants|kabaddi\ credit\ benefits\ for\ occupants|kabaddi\ credit\ benefit\ for\ dwellers|kabaddi\ credit\ benefits\ for\ dwellers|kabaddi\ credit\ benefit\ for\ lodgers|kabaddi\ credit\ benefits\ for\ lodgers|kabaddi\ credit\ benefit\ for\ boarders|kabaddi\ credit\ benefits\ for\ boarders|kabaddi\ credit\ benefit\ arena|kabaddi\ credit\ benefits\ arena|kabaddi\ credit\ benefit\ stadium|kabaddi\ credit\ benefits\ stadium|kabaddi\ credit\ benefit\ venue|kabaddi\ credit\ benefits\ venue|kabaddi\ credit\ benefit\ campus|kabaddi\ credit\ benefits\ campus|kabaddi\ credit\ benefit\ facility|kabaddi\ credit\ benefits\ facility|kabaddi\ credit\ benefit\ complex|kabaddi\ credit\ benefits\ complex|kabaddi\ credit\ benefit\ pavilion|kabaddi\ credit\ benefits\ pavilion|kabaddi\ credit\ benefit\ terrace|kabaddi\ credit\ benefits\ terrace|kabaddi\ credit\ benefit\ balcony|kabaddi\ credit\ benefits\ balcony|kabaddi\ credit\ benefit\ deck|kabaddi\ credit\ benefits\ deck|kabaddi\ credit\ benefit\ patio|kabaddi\ credit\ benefits\ patio|kabaddi\ credit\ benefit\ \$4500|kabaddi\ credit\ benefits\ \$4500|kabaddi\ credit\ benefit\ worth\ \$4500|kabaddi\ credit\ benefits\ worth\ \$4500|kabaddi\ credit\ benefit\ up\ to\ \$4500|kabaddi\ credit\ benefits\ up\ to\ \$4500|kabaddi\ credit\ benefit\ \$825|kabaddi\ credit\ benefits\ \$825|kabaddi\ credit\ benefit\ \$875|kabaddi\ credit\ benefits\ \$875|kabaddi\ credit\ benefit\ each\ quarter|kabaddi\ credit\ benefits\ each\ quarter|kabaddi\ credit\ benefit\ per\ quarter|kabaddi\ credit\ benefits\ per\ quarter|kabaddi\ credit\ benefit\ every\ semester|kabaddi\ credit\ benefits\ every\ semester|kabaddi\ credit\ benefit\ each\ semester|kabaddi\ credit\ benefits\ each\ semester|kabaddi\ credit\ benefit\ per\ semester|kabaddi\ credit\ benefits\ per\ semester|kabaddi\ credit\ benefit\ every\ trimester|kabaddi\ credit\ benefits\ every\ trimester|kabaddi\ credit\ benefit\^|kabaddi\ credit\ benefits\^|kabaddi\ credit\ benefit\#|kabaddi\ credit\ benefits\#|kabaddi\ credit\ benefit@|kabaddi\ credit\ benefits@|•kabaddi\ credit\ benefit|•kabaddi\ credit\ benefits|\*\ kabaddi\ credit\ benefit|\*\ kabaddi\ credit\ benefits|>\ kabaddi\ credit\ benefit|>\ kabaddi\ credit\ benefits|—\ kabaddi\ credit\ benefit|—\ kabaddi\ credit\ benefits|–\ kabaddi\ credit\ benefit|–\ kabaddi\ credit\ benefits|enjoy\ kabaddi\ credit\ benefit|enjoy\ kabaddi\ credit\ benefits|enjoy\ kabaddi\ credit\ benefit\ program|enjoy\ kabaddi\ credit\ benefits\ program|get\ kabaddi\ credit\ benefit|get\ kabaddi\ credit\ benefits|get\ kabaddi\ credit\ benefit\ program|get\ kabaddi\ credit\ benefits\ program|receive\ kabaddi\ credit\ benefit|receive\ kabaddi\ credit\ benefits|receive\ kabaddi\ credit\ benefit\ program|receive\ kabaddi\ credit\ benefits\ program|offering\ kabaddi\ credit\ benefit|offering\ kabaddi\ credit\ benefits|offering\ kabaddi\ credit\ benefit\ program|offering\ kabaddi\ credit\ benefits\ program|providing\ kabaddi\ credit\ benefit|providing\ kabaddi\ credit\ benefits|providing\ kabaddi\ credit\ benefit\ program|providing\ kabaddi\ credit\ benefits\ program|featuring\ kabaddi\ credit\ benefit|featuring\ kabaddi\ credit\ benefits|featuring\ kabaddi\ credit\ benefit\ program|featuring\ kabaddi\ credit\ benefits\ program|kabaddi\ credit\ benefit\ \&\ rewards|kabaddi\ credit\ benefits\ \&\ rewards|kabaddi\ credit\ benefit\ \+\ rewards|kabaddi\ credit\ benefits\ \+\ rewards|kabaddi\ credit\ benefit\ \&\ savings|kabaddi\ credit\ benefits\ \&\ savings|kabaddi\ credit\ benefit\ \+\ savings|kabaddi\ credit\ benefits\ \+\ savings|kabaddi\ credit\ benefit\ \&\ discounts|kabaddi\ credit\ benefits\ \&\ discounts|kabaddi\ credit\ benefit\ \+\ discounts|kabaddi\ credit\ benefits\ \+\ discounts|‹kabaddi\ credit\ benefit›|‹kabaddi\ credit\ benefits›|„kabaddi\ credit\ benefit“|„kabaddi\ credit\ benefits“|〈kabaddi\ credit\ benefit〉|〈kabaddi\ credit\ benefits〉|​kabaddi\ credit\ benefit|​kabaddi\ credit\ benefits|kabaddi\ credit\ benefit​|kabaddi\ credit\ benefits​|⁠kabaddi\ credit\ benefit|⁠kabaddi\ credit\ benefits|kabaddi\ credit\ benefit⁠|kabaddi\ credit\ benefits⁠|﻿kabaddi\ credit\ benefit|﻿kabaddi\ credit\ benefits|kabaddi\ credit\ benefit﻿|kabaddi\ credit\ benefits﻿|great\ kabaddi\ credit\ benefit|great\ kabaddi\ credit\ benefits|great\ kabaddi\ credit\ benefit\ program|discounted\ kabaddi\ credit\ benefit|discounted\ kabaddi\ credit\ benefits|discounted\ kabaddi\ credit\ benefit\ program|employer\-paid\ kabaddi\ credit\ benefit|employer\-paid\ kabaddi\ credit\ benefits|employer\-paid\ kabaddi\ credit\ benefit\ program|company\-paid\ kabaddi\ credit\ benefit|company\-paid\ kabaddi\ credit\ benefits|company\-paid\ kabaddi\ credit\ benefit\ program|exclusive\ kabaddi\ credit\ benefit|exclusive\ kabaddi\ credit\ benefits|exclusive\ kabaddi\ credit\ benefit\ program|premium\ kabaddi\ credit\ benefit|premium\ kabaddi\ credit\ benefits|premium\ kabaddi\ credit\ benefit\ program|kabaddi\ credit\ benefit\ after\ probation|kabaddi\ credit\ benefits\ after\ probation|kabaddi\ credit\ benefit\ for\ part\-time\ employees|kabaddi\ credit\ benefits\ for\ part\-time\ employees|kabaddi\ credit\ benefit\ for\ full\-time\ employees|kabaddi\ credit\ benefits\ for\ full\-time\ employees|kabaddi\ credit\ benefit\?\?|kabaddi\ credit\ benefits\?\?|kabaddi\ credit\ benefits!\?|kabaddi\ credit\ benefit\ for\ customers|kabaddi\ credit\ benefits\ for\ customers|kabaddi\ credit\ benefit\ for\ clients|kabaddi\ credit\ benefits\ for\ clients|kabaddi\ credit\ benefits\ for\ members|kabaddi\ credit\ benefit\ for\ subscribers|kabaddi\ credit\ benefits\ for\ subscribers|kabaddi\ credit\ benefit\ for\ patrons|kabaddi\ credit\ benefits\ for\ patrons|kabaddi\ credit\ benefit\ for\ shoppers|kabaddi\ credit\ benefits\ for\ shoppers|kabaddi\ credit\ benefit\ for\ buyers|kabaddi\ credit\ benefits\ for\ buyers|kabaddi\ credit\ benefit\ for\ users|kabaddi\ credit\ benefits\ for\ users|kabaddi\ credit\ benefit\ studio|kabaddi\ credit\ benefits\ studio|kabaddi\ credit\ benefit\ gymnasium|kabaddi\ credit\ benefits\ gymnasium|kabaddi\ credit\ benefit\ courtyard|kabaddi\ credit\ benefits\ courtyard|kabaddi\ credit\ benefit\ garden|kabaddi\ credit\ benefits\ garden|kabaddi\ credit\ benefit\ rooftop|kabaddi\ credit\ benefits\ rooftop|kabaddi\ credit\ benefit\ clubhouse|kabaddi\ credit\ benefits\ clubhouse|kabaddi\ credit\ benefit\ lodge|kabaddi\ credit\ benefits\ lodge|kabaddi\ credit\ benefit\ resort|kabaddi\ credit\ benefits\ resort|kabaddi\ credit\ benefit\ \$5000|kabaddi\ credit\ benefits\ \$5000|kabaddi\ credit\ benefit\ worth\ \$5000|kabaddi\ credit\ benefits\ worth\ \$5000|kabaddi\ credit\ benefit\ up\ to\ \$5000|kabaddi\ credit\ benefits\ up\ to\ \$5000|kabaddi\ credit\ benefit\ \$925|kabaddi\ credit\ benefits\ \$925|kabaddi\ credit\ benefit\ \$975|kabaddi\ credit\ benefits\ \$975|kabaddi\ credit\ benefit\ per\ annum|kabaddi\ credit\ benefits\ per\ annum|kabaddi\ credit\ benefit\ each\ trimester|kabaddi\ credit\ benefits\ each\ trimester|kabaddi\ credit\ benefit\ per\ trimester|kabaddi\ credit\ benefits\ per\ trimester|kabaddi\ credit\ benefit\ every\ academic\ year|kabaddi\ credit\ benefits\ every\ academic\ year|kabaddi\ credit\ benefit\ each\ academic\ year|kabaddi\ credit\ benefits\ each\ academic\ year|claim\ kabaddi\ credit\ benefit|claim\ kabaddi\ credit\ benefits|redeem\ kabaddi\ credit\ benefit|redeem\ kabaddi\ credit\ benefits|unlock\ kabaddi\ credit\ benefit|unlock\ kabaddi\ credit\ benefits|access\ kabaddi\ credit\ benefit|access\ kabaddi\ credit\ benefits|explore\ kabaddi\ credit\ benefit|explore\ kabaddi\ credit\ benefits|discover\ kabaddi\ credit\ benefit|discover\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ \&\ bonuses|kabaddi\ credit\ benefits\ \&\ bonuses|kabaddi\ credit\ benefit\ \+\ bonuses|kabaddi\ credit\ benefits\ \+\ bonuses|kabaddi\ credit\ benefit\ \&\ offers|kabaddi\ credit\ benefits\ \&\ offers|kabaddi\ credit\ benefit\ \+\ offers|kabaddi\ credit\ benefits\ \+\ offers|kabaddi\ credit\ benefit\ \&\ deals|kabaddi\ credit\ benefits\ \&\ deals|kabaddi\ credit\ benefit\ \+\ deals|kabaddi\ credit\ benefits\ \+\ deals|《kabaddi\ credit\ benefit》|《kabaddi\ credit\ benefits》|「kabaddi\ credit\ benefit」|「kabaddi\ credit\ benefits」|【kabaddi\ credit\ benefit】|【kabaddi\ credit\ benefits】|kabaddi\ credit\ benefit%|kabaddi\ credit\ benefits%|amazing\ kabaddi\ credit\ benefit|amazing\ kabaddi\ credit\ benefits|amazing\ kabaddi\ credit\ benefit\ program|wonderful\ kabaddi\ credit\ benefit|wonderful\ kabaddi\ credit\ benefits|wonderful\ kabaddi\ credit\ benefit\ program|outstanding\ kabaddi\ credit\ benefit|outstanding\ kabaddi\ credit\ benefits|outstanding\ kabaddi\ credit\ benefit\ program|exceptional\ kabaddi\ credit\ benefit|exceptional\ kabaddi\ credit\ benefits|exceptional\ kabaddi\ credit\ benefit\ program|special\ kabaddi\ credit\ benefit|special\ kabaddi\ credit\ benefits|special\ kabaddi\ credit\ benefit\ program|unique\ kabaddi\ credit\ benefit|unique\ kabaddi\ credit\ benefits|unique\ kabaddi\ credit\ benefit\ program|\$200\ kabaddi\ credit\ benefit|\$200\ kabaddi\ credit\ benefits|\$500\ kabaddi\ credit\ benefit|\$500\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ up\ to\ \$500|kabaddi\ credit\ benefits\ up\ to\ \$500|kabaddi\ credit\ benefit\ on\ fridays|kabaddi\ credit\ benefits\ on\ fridays|kabaddi\ credit\ benefit\ on\ weekends|kabaddi\ credit\ benefits\ on\ weekends|kabaddi\ credit\ benefit\ every\ friday|kabaddi\ credit\ benefit\ each\ friday|kabaddi\ credit\ benefit\ for\ athletes|kabaddi\ credit\ benefits\ for\ athletes|kabaddi\ credit\ benefit\ for\ players|kabaddi\ credit\ benefits\ for\ players|kabaddi\ credit\ benefit\ for\ coaches|kabaddi\ credit\ benefits\ for\ coaches|kabaddi\ credit\ benefit\ for\ referees|kabaddi\ credit\ benefits\ for\ referees|kabaddi\ credit\ benefit\ for\ spectators|kabaddi\ credit\ benefits\ for\ spectators|kabaddi\ credit\ benefit\ for\ fans|kabaddi\ credit\ benefits\ for\ fans|kabaddi\ credit\ benefit\ for\ supporters|kabaddi\ credit\ benefits\ for\ supporters|kabaddi\ credit\ benefit\ field|kabaddi\ credit\ benefits\ field|kabaddi\ credit\ benefit\ court|kabaddi\ credit\ benefits\ court|kabaddi\ credit\ benefit\ pitch|kabaddi\ credit\ benefits\ pitch|kabaddi\ credit\ benefit\ rink|kabaddi\ credit\ benefits\ rink|kabaddi\ credit\ benefit\ pool|kabaddi\ credit\ benefits\ pool|kabaddi\ credit\ benefit\ track|kabaddi\ credit\ benefits\ track|kabaddi\ credit\ benefit\ trail|kabaddi\ credit\ benefits\ trail|kabaddi\ credit\ benefit\ beach|kabaddi\ credit\ benefits\ beach|kabaddi\ credit\ benefit\ \$5500|kabaddi\ credit\ benefits\ \$5500|kabaddi\ credit\ benefit\ worth\ \$5500|kabaddi\ credit\ benefits\ worth\ \$5500|kabaddi\ credit\ benefit\ up\ to\ \$5500|kabaddi\ credit\ benefits\ up\ to\ \$5500|kabaddi\ credit\ benefit\ \$1025|kabaddi\ credit\ benefits\ \$1025|kabaddi\ credit\ benefit\ \$1075|kabaddi\ credit\ benefits\ \$1075|kabaddi\ credit\ benefit\ each\ season|kabaddi\ credit\ benefits\ each\ season|kabaddi\ credit\ benefit\ per\ season|kabaddi\ credit\ benefits\ per\ season|kabaddi\ credit\ benefit\ every\ term|kabaddi\ credit\ benefits\ every\ term|kabaddi\ credit\ benefit\ each\ term|kabaddi\ credit\ benefits\ each\ term|kabaddi\ credit\ benefit\ per\ term|kabaddi\ credit\ benefits\ per\ term|join\ kabaddi\ credit\ benefit|join\ kabaddi\ credit\ benefits|try\ kabaddi\ credit\ benefit|try\ kabaddi\ credit\ benefits|book\ kabaddi\ credit\ benefit|book\ kabaddi\ credit\ benefits|reserve\ kabaddi\ credit\ benefit|reserve\ kabaddi\ credit\ benefits|schedule\ kabaddi\ credit\ benefit|schedule\ kabaddi\ credit\ benefits|attend\ kabaddi\ credit\ benefit|attend\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ \&\ prizes|kabaddi\ credit\ benefits\ \&\ prizes|kabaddi\ credit\ benefit\ \+\ prizes|kabaddi\ credit\ benefits\ \+\ prizes|kabaddi\ credit\ benefit\ \&\ gifts|kabaddi\ credit\ benefits\ \&\ gifts|kabaddi\ credit\ benefit\ \+\ gifts|kabaddi\ credit\ benefits\ \+\ gifts|kabaddi\ credit\ benefit\ \&\ treats|kabaddi\ credit\ benefits\ \&\ treats|kabaddi\ credit\ benefit\ \+\ treats|kabaddi\ credit\ benefits\ \+\ treats|〔kabaddi\ credit\ benefit〕|〔kabaddi\ credit\ benefits〕|『kabaddi\ credit\ benefit』|『kabaddi\ credit\ benefits』|kabaddi\ credit\ benefit_|kabaddi\ credit\ benefits_|kabaddi\ credit\ benefit>|kabaddi\ credit\ benefits>|our\ weekly\ kabaddi\ credit\ benefit|our\ weekly\ kabaddi\ credit\ benefits|our\ monthly\ kabaddi\ credit\ benefit|our\ monthly\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefits\ of\ \$75|weekly\ kabaddi\ credit\ benefits\ package|kabaddi\ credit\ benefit\ for\ casual\ staff|kabaddi\ credit\ benefits\ for\ casual\ staff|kabaddi\ credit\ benefit\ for\ agency\ staff|kabaddi\ credit\ benefits\ for\ agency\ staff|kabaddi\ credit\ benefit\ for\ associates|kabaddi\ credit\ benefits\ for\ associates|kabaddi\ credit\ benefit\ for\ consultants|kabaddi\ credit\ benefits\ for\ consultants|kabaddi\ credit\ benefit\ for\ bar\ staff|kabaddi\ credit\ benefits\ for\ bar\ staff|kabaddi\ credit\ benefit\ for\ leadership|kabaddi\ credit\ benefits\ for\ leadership|kabaddi\ credit\ benefit\ for\ supervisors|kabaddi\ credit\ benefits\ for\ supervisors|kabaddi\ credit\ benefit\ of\ 200\ dollars|kabaddi\ credit\ benefits\ of\ 200\ dollars|kabaddi\ credit\ benefit\ for\ employees\ only|kabaddi\ credit\ benefits\ for\ employees\ only|kabaddi\ credit\ benefit\ up\ to\ \$50|kabaddi\ credit\ benefits\ up\ to\ \$50|kabaddi\ credit\ benefit\ \$50|kabaddi\ credit\ benefits\ \$50|kabaddi\ credit\ benefit\ \-\ free|kabaddi\ credit\ benefits\ \-\ free|kabaddi\ credit\ benefit\ starting\ now|kabaddi\ credit\ benefits\ starting\ now|unlimited\ kabaddi\ credit\ benefit|unlimited\ kabaddi\ credit\ benefits|unlimited\ kabaddi\ credit\ benefit\ program|full\ kabaddi\ credit\ benefit|full\ kabaddi\ credit\ benefits|full\ kabaddi\ credit\ benefit\ program|comprehensive\ kabaddi\ credit\ benefit|comprehensive\ kabaddi\ credit\ benefits|comprehensive\ kabaddi\ credit\ benefit\ program|onsite\ kabaddi\ credit\ benefit|onsite\ kabaddi\ credit\ benefits|onsite\ kabaddi\ credit\ benefit\ program|on\-site\ kabaddi\ credit\ benefit|on\-site\ kabaddi\ credit\ benefits|on\-site\ kabaddi\ credit\ benefit\ program|kabaddi\ credit\ benefit\ programme|kabaddi\ credit\ benefits\ programme|kabaddi\ credit\ benefit\ programmes|kabaddi\ credit\ benefit\ \(annual\)|kabaddi\ credit\ benefits\ \(annual\)|kabaddi\ credit\ benefit\ covered|kabaddi\ credit\ benefits\ covered|kabaddi\ credit\ benefit\ upon\ joining|kabaddi\ credit\ benefits\ upon\ joining|kabaddi\ credit\ benefit\ on\ joining|kabaddi\ credit\ benefit\ when\ you\ join|kabaddi\ credit\ benefit\ program:|kabaddi\ credit\ benefit\ program\?|kabaddi\ credit\ benefits\ program:|\*\*kabaddi\ credit\ benefit\ program\*\*|\*kabaddi\ credit\ benefit\ program\*|kabaddi\ credit\ benefit\ deals|kabaddi\ credit\ benefit\ offers|kabaddi\ credit\ benefits\ deals|kabaddi\ credit\ benefits\ offers|kabaddi\ credit\ benefit\ included\?|kabaddi\ credit\ benefits\ included\?|kabaddi\ credit\ benefit\ guaranteed|kabaddi\ credit\ benefits\ guaranteed|kabaddi\ credit\ benefit\ on\ us|kabaddi\ credit\ benefits\ on\ us|kabaddi\ credit\ benefit\ too|kabaddi\ credit\ benefits\ too|kabaddi\ credit\ benefit\ in\ pay|kabaddi\ credit\ benefits\ in\ pay|kabaddi\ credit\ benefit\ \(level\ 2\)|kabaddi\ credit\ benefits\ \(level\ 2\)|kabaddi\ credit\ benefit\ level\ 2|kabaddi\ credit\ benefits\ level\ 2|kabaddi\ credit\ benefit\ \(level\ 3\)|kabaddi\ credit\ benefit\ level\ 3|kabaddi\ credit\ benefit\ \(optional\)|kabaddi\ credit\ benefits\ \(optional\)|kabaddi\ credit\ benefit\ \(voluntary\)|kabaddi\ credit\ benefits\ \(voluntary\)|kabaddi\ credit\ benefit\ \(elective\)|kabaddi\ credit\ benefits\ \(elective\)|kabaddi\ credit\ benefit\ \(extra\)|kabaddi\ credit\ benefits\ \(extra\)|kabaddi\ credit\ benefit\ \(bonus\)|kabaddi\ credit\ benefits\ \(bonus\)|kabaddi\ credit\ benefit\ \(additional\)|kabaddi\ credit\ benefits\ \(additional\)|kabaddi\ credit\ benefit\ \(available\)|kabaddi\ credit\ benefits\ \(available\)|kabaddi\ credit\ benefit\ \(offered\)|kabaddi\ credit\ benefits\ \(offered\)|kabaddi\ credit\ benefit\ \(provided\)|kabaddi\ credit\ benefits\ \(provided\)|kabaddi\ credit\ benefit\ \(complimentary\)|kabaddi\ credit\ benefits\ \(complimentary\)|kabaddi\ credit\ benefit\ \(free\ of\ charge\)|kabaddi\ credit\ benefits\ \(free\ of\ charge\)|kabaddi\ credit\ benefit\ \(at\ no\ cost\)|kabaddi\ credit\ benefits\ \(at\ no\ cost\)|kabaddi\ credit\ benefit\ \(where\ applicable\)|kabaddi\ credit\ benefits\ \(where\ applicable\)|kabaddi\ credit\ benefit\ \(subject\ to\ availability\)|kabaddi\ credit\ benefits\ \(subject\ to\ availability\)|kabaddi\ credit\ benefit\ \(terms\ apply\)|kabaddi\ credit\ benefits\ \(terms\ apply\)|kabaddi\ credit\ benefit\ optional|kabaddi\ credit\ benefits\ optional|optional\ kabaddi\ credit\ benefit|optional\ kabaddi\ credit\ benefits|kabaddi\ credit\ optional\ benefit|kabaddi\ credit\ optional\ benefits|kabaddi\ credit\ benefit\ as\ an\ extra|kabaddi\ credit\ benefits\ as\ an\ extra|kabaddi\ credit\ benefit\ as\ a\ bonus|kabaddi\ credit\ benefits\ as\ a\ bonus|kabaddi\ credit\ benefit\ where\ applicable|kabaddi\ credit\ benefits\ where\ applicable|kabaddi\ credit\ benefit\ subject\ to\ availability|kabaddi\ credit\ benefits\ subject\ to\ availability|kabaddi\ credit\ benefit\ terms\ apply|kabaddi\ credit\ benefits\ terms\ apply|kabaddi\ credit\ benefit\ at\ no\ extra\ cost|kabaddi\ credit\ benefits\ at\ no\ extra\ cost|kabaddi\ credit\ benefit\ free\ of\ charge|kabaddi\ credit\ benefits\ free\ of\ charge|kabaddi\ credit\ benefit\ at\ no\ charge|kabaddi\ credit\ benefits\ at\ no\ charge|kabaddi\ credit\ benefit\ as\ part\ of\ compensation|kabaddi\ credit\ benefits\ as\ part\ of\ compensation|kabaddi\ credit\ benefit\ available\ now|kabaddi\ credit\ benefits\ available\ now|kabaddi\ credit\ benefit\ to\ employees|kabaddi\ credit\ benefits\ to\ employees|kabaddi\ credit\ benefit\ offering|kabaddi\ credit\ benefits\ offering|kabaddi\ credit\ benefit\ as\ well|kabaddi\ credit\ benefits\ as\ well|kabaddi\ credit\ benefit\ daily|kabaddi\ credit\ benefits\ daily|kabaddi\ credit\ benefit\ at\ work|kabaddi\ credit\ benefits\ at\ work|kabaddi\ credit\ benefit\ on\ site|kabaddi\ credit\ benefits\ on\ site|kabaddi\ credit\ benefit\ program\ at\ work|kabaddi\ credit\ benefit\ program\ on\ site|kabaddi\ credit\ benefit—included|kabaddi\ credit\ benefits—included|kabaddi\ credit\ benefit\ \&\ program|kabaddi\ credit\ benefits\ \&\ program|kabaddi\ credit\ benefit\ \(no\ cost\)|kabaddi\ credit\ benefits\ \(no\ cost\)|kabaddi\ credit\ benefit\ for\ the\ season|kabaddi\ credit\ benefits\ for\ the\ season|eligible\ for\ kabaddi\ credit\ benefit|eligible\ for\ kabaddi\ credit\ benefits|kabaddi\ credit\ benefit\ eligible|kabaddi\ credit\ benefits\ eligible|free\ kabaddi\ credit\ benefit\ \(optional\)|free\ kabaddi\ credit\ benefits\ \(optional\)|kabaddi\ credit\ benefit\ \(perk\)|kabaddi\ credit\ benefits\ \(perk\)|kabaddi\ credit\ benefit\ \(yearly\)|kabaddi\ credit\ benefits\ \(yearly\)|kabaddi\ credit\ benefit\ \(seasonal\)|kabaddi\ credit\ benefits\ \(seasonal\)|kabaddi\ credit\ benefit\ \(unlimited\)|kabaddi\ credit\ benefits\ \(unlimited\)|kabaddi\ credit\ benefit\ \(for\ all\)|kabaddi\ credit\ benefits\ \(for\ all\)|kabaddi\ credit\ benefit\ \(season\)|kabaddi\ credit\ benefits\ \(season\)|kabaddi\ credit\ benefit\ for\ wife|kabaddi\ credit\ benefits\ for\ wife|kabaddi\ credit\ benefit\ for\ baby|kabaddi\ credit\ benefits\ for\ baby|kabaddi\ credit\ benefit\ for\ woman|kabaddi\ credit\ benefits\ for\ woman|kabaddi\ credit\ benefits\ for\ man)[.!)]?$/.test(x));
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
