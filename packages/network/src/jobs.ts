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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:marabi\ pass\ benefit|marabi\ pass\ benefit\ program|marabi\ pass\ provided\ benefit|marabi\ pass\ allowance\ benefit|marabi\ pass\ stipend\ benefit|marabi\ pass\ coverage\ benefit|marabi\ pass\ perk\ benefit\ program|marabi\ pass\ access\ benefit\ program|marabi\ pass\ benefit\ provided|employee\ marabi\ pass\ benefit|marabi\ pass\ benefit\ program\ provided|marabi\ pass\ benefits|marabi\ pass\ benefit\ included|marabi\ pass\ benefit\ package|includes\ marabi\ pass\ benefit|free\ marabi\ pass\ benefit|marabi\ pass\ benefit\-program|marabi\-pass\ benefit\-program|marabi\ pass\ benefit\ plan|marabi\ pass\ benefit\ offered|marabi\ pass\ benefits\ program|marabi\ pass\-benefit|marabi\-pass\ benefit|marabi\-pass\-benefit|marabi\ pass\-benefit\ program|marabi\ pass\ benefits\ package|employee\ marabi\ pass\ benefits|marabi\ pass\ benefits\ included|marabi\-pass\ benefits|marabi\ pass\ benefits\ plan|marabi\ pass\ benefits\ offered|includes\ marabi\ pass\ benefits|free\ marabi\ pass\ benefits|a\ marabi\ pass\ benefit|the\ marabi\ pass\ benefit|\(marabi\ pass\ benefit\)|marabi\ pass\ benefit\?|marabi\ pass\ benefit:|marabi\ pass\ benefits\ program\ provided|marabi–pass\ benefit|a\ marabi\ pass\ benefits|the\ marabi\ pass\ benefits|free\ marabi\ pass\ benefits\ program|includes\ marabi\ pass\ benefit\ program|free\ marabi\ pass\ benefit\ program|marabi\ pass\ benefit\ available|marabi\ pass\ benefits\ available|employee\ marabi\ pass\ benefits\ program|our\ marabi\ pass\ benefit|with\ marabi\ pass\ benefit|marabi\ pass–benefit|marabi\ pass\ benefit\ for\ employees|marabi\ pass\ benefits\ for\ employees|marabi\ pass\ benefit\ for\ all\ employees|marabi\ pass\ benefits\ for\ all\ employees|marabi\ pass\ benefit\ for\ staff|marabi\ pass\ benefits\ for\ staff|marabi\ pass\ benefit\ for\ all\ staff|marabi\ pass\ benefits\ for\ all\ staff|marabi—pass\ benefit|marabi\ pass—benefit|marabi—pass\ benefits|marabi\ pass—benefits|marabi–pass\ benefits|marabi\ pass–benefits|marabi\ pass\-benefits|marabi\-pass\-benefits|marabi\ pass\-benefits\ program|marabi\-pass\ benefits\ program|marabi\-pass\ benefit\ program|marabi\-pass\ benefit\ plan|marabi\-pass\ benefits\ plan|marabi\ pass\ benefit\ programs|marabi\ pass\ benefits\ programs|marabi\ pass\ benefits\-program|marabi–pass\ benefit\ program|marabi—pass\ benefit\ program|a\ marabi\ pass\ benefit\ program|the\ marabi\ pass\ benefit\ program|a\ marabi\ pass\ benefits\ program|marabi–pass–benefit|marabi–pass–benefits|marabi—pass—benefit|marabi\ pass\ benefit\ for\ team|marabi\ pass\ benefits\ for\ team|marabi\ pass\ benefit\ for\ the\ team|marabi\ pass\ benefits\ for\ the\ team|including\ marabi\ pass\ benefit|including\ marabi\ pass\ benefits|includes\ a\ marabi\ pass\ benefit|includes\ the\ marabi\ pass\ benefit|including\ a\ marabi\ pass\ benefit|including\ the\ marabi\ pass\ benefit|your\ marabi\ pass\ benefit|marabi\ pass\ benefit\ packages|marabi\ pass\ benefit\ plans|marabi\ pass\ benefits\ packages|marabi\ pass\ benefits\ plans|marabi\ pass\ benefit\ for\ everyone|marabi\ pass\ benefits\ for\ everyone|marabi\ pass\ benefit\ for\ members|marabi\ pass\ benefit\ for\ workers|marabi—pass—benefits|marabi\ pass\ benefit\ for\ team\ members|marabi\ pass\ benefits\ for\ team\ members|marabi\ pass\ benefit\ for\ the\ team\ members|marabi\ pass\ benefit\ for\ all\ team\ members|marabi\ pass\ benefit\ for\ colleagues|marabi\ pass\ benefits\ for\ colleagues|marabi\ pass\ benefit\ for\ teammates|marabi\ pass\ benefits\ for\ teammates|marabi\ pass\ benefits\ for\ workers|marabi\ pass\ benefit\ for\ all\ workers|marabi\ pass\ benefit\ for\ personnel|marabi\ pass\ benefits\ for\ personnel|marabi\ pass\ benefits\ for\ all\ workers|marabi\ pass\ benefit\ for\ all\ colleagues|marabi\ pass\ benefits\ for\ all\ colleagues|marabi\ pass\ benefit\ for\ all\ teammates|marabi\ pass\ benefits\ for\ all\ teammates|marabi\ pass\ benefit\ for\ all\ personnel|marabi\ pass\ benefits\ for\ all\ personnel|marabi\ pass\ benefits\ for\ all\ members|marabi\ pass\ benefit\ for\ all\ members|marabi\ pass\ benefit\ program\ for\ employees|marabi\ pass\ benefits\ program\ for\ employees|marabi\ pass\ benefit\ plan\ for\ staff|marabi\ pass\ benefits\ plan\ for\ staff|marabi\ pass\ benefit\ program\ for\ staff|marabi\ pass\ benefit\ plan\ for\ employees|marabi\ pass\ benefits\ program\ for\ staff|marabi\ pass\ benefits\ plan\ for\ employees|marabi\ pass\ benefit\ for\ our\ staff|marabi\ pass\ benefits\ for\ our\ staff|marabi\ pass\ benefit\ for\ our\ team|marabi\ pass\ benefits\ for\ our\ team|marabi\ pass\ benefit\ for\ our\ employees|employee\ marabi\ pass\ benefit\ program|employee\ marabi\ pass\ benefit\ plan|employees\ marabi\ pass\ benefit\ program|staff\ marabi\ pass\ benefit\ program|monthly\ marabi\ pass\ benefit|monthly\ marabi\ pass\ benefits|monthly\ marabi\ pass\ benefit\ program|monthly\ marabi\ pass\ benefits\ program|monthly\ marabi\ pass\ benefit\ plan|monthly\ marabi\ pass\ benefits\ plan|free\ marabi\ pass\ benefit\ plan|free\ marabi\ pass\ benefits\ plan|marabi\ pass\ benefit\ plan\ provided|marabi\ pass\ benefits\ plan\ provided|marabi\ pass\ benefit\ package\ provided|our\ marabi\ pass\ benefits|marabi\-pass\ benefit\ for\ staff|marabi\-pass\ benefits\ for\ staff|marabi\-pass\ benefit\ for\ employees|marabi\-pass\ benefit\ for\ team|marabi\-pass\ benefit\ for\ all\ employees|marabi\-pass\ benefit\ for\ all\ staff|marabi\ pass\ benefit\ for\ contractors|marabi\ pass\ benefits\ for\ contractors|marabi\ pass\ benefit\ scheme|marabi\ pass\ benefits\ scheme|a\ marabi\-pass\-benefit|a\ marabi\-pass\ benefit|a\ marabi\ pass\-benefit|the\ marabi\-pass\-benefit|the\ marabi\-pass\ benefits|the\ marabi\ pass\-benefits|the\ marabi\-pass\-benefits|marabi\-pass\ benefits\ programs|marabi\-pass\-benefits\ programs|marabi\ pass\-benefits\ programs|annual\ marabi\ pass\ benefit|annual\ marabi\ pass\ benefits|annual\ marabi\ pass\ benefit\ program|annual\ marabi\ pass\ benefit\ plan|marabi\ pass\ benefit\ for\ interns|marabi\ pass\ benefits\ for\ interns|marabi\ pass\ benefit\ program\ for\ interns|generous\ marabi\ pass\ benefit|generous\ marabi\ pass\ benefits|marabi\ pass\ benefit\ for\ you|marabi\ pass\ benefits\ for\ you|with\ a\ marabi\ pass\ benefit|with\ a\ marabi\ pass\ benefits|marabi\ pass\ benefit\ program\ for\ team|marabi\ pass\ benefits\ program\ for\ team|marabi\ pass\ benefit\ plan\ for\ team|marabi\ pass\ benefits\ plan\ for\ team|marabi\ pass\ benefit\ program\ for\ the\ team|marabi\ pass\ benefit\ plan\ for\ the\ team|marabi\ pass\ benefit\ program\ for\ our\ team|marabi\ pass\ benefit\ plan\ for\ our\ team|marabi\ pass\ benefit\ package\ for\ team|marabi\ pass\ benefits\ package\ for\ team|marabi\ pass\ benefit\ programs\ for\ team|marabi\ pass\ benefit\ plans\ for\ team|marabi\ pass\ benefit\ for\ new\ hires|marabi\ pass\ benefits\ for\ new\ hires|marabi\ pass\ benefit\ program\ for\ new\ hires|quarterly\ marabi\ pass\ benefit|quarterly\ marabi\ pass\ benefits|quarterly\ marabi\ pass\ benefit\ program|quarterly\ marabi\ pass\ benefit\ plan|marabi\ passs\ benefit|marabi\ passs\ benefits|marabi\ pass\ benefit\ monthly|marabi\ pass\ benefits\ monthly|wellness\ marabi\ pass\ benefit|marabi\ pass\ benefit\.\.\.|marabi\ pass\ benefit\ program\ for\ all\ employees|marabi\ pass\ benefit\ plan\ for\ all\ staff|marabi\ pass\ benefit\ package\ for\ employees|marabi\ pass\ benefit\ program\ for\ contractors|marabi\ pass\ benefit\ scheme\ for\ employees|marabi\ pass\ benefit\ available\ for\ employees|marabi\ pass\ benefit\ included\ for\ staff|marabi\ pass\ benefit\ stipend|marabi\ pass\ benefit\ of\ \$100|marabi\ pass\ benefits\ program\ for\ all\ employees|marabi\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ marabi\ pass\ benefit|free\ monthly\ marabi\ pass\ benefits|monthly\ free\ marabi\ pass\ benefit|free\ weekly\ marabi\ pass\ benefit|free\ annual\ marabi\ pass\ benefit|free\ quarterly\ marabi\ pass\ benefit|weekly\ marabi\ pass\ benefit|weekly\ marabi\ pass\ benefits|daily\ marabi\ pass\ benefit|daily\ marabi\ pass\ benefits|generous\ marabi\ pass\ benefit\ program|generous\ marabi\ pass\ benefits\ program|generous\ marabi\ pass\ benefit\ plan|generous\ marabi\ pass\ benefit\ package|monthly\ marabi\ pass\ benefit\ package|monthly\ marabi\ pass\ benefits\ package|annual\ marabi\ pass\ benefit\ package|quarterly\ marabi\ pass\ benefit\ package|weekly\ marabi\ pass\ benefit\ package|monthly\ marabi\ pass\ stipend\ benefit|marabi\ pass\ benefit\ entitlement|marabi\ pass\ benefits\ entitlement|marabi\ pass\ benefit\ offer|marabi\ pass\ benefits\ offer|marabi\ pass\ benefit\ perk|marabi\ pass\ benefits\ perk|marabi\ pass\ benefit\ available\ for\ staff|marabi\ pass\ benefit\ \(included\)|marabi\ pass\ benefits\ \(included\)|free\ marabi\ pass\ benefit\ for\ staff|free\ marabi\ pass\ benefits\ for\ staff|free\ marabi\ pass\ benefit\ for\ employees|free\ marabi\ pass\ benefits\ for\ employees|free\ marabi\ pass\ benefit\ for\ team|free\ marabi\ pass\ benefit\ for\ all\ staff|free\ marabi\ pass\ benefit\ for\ our\ staff|free\ marabi\ pass\ benefit\ for\ our\ team|our\ marabi\ pass\ benefit\ program|our\ marabi\ pass\ benefits\ program|our\ marabi\ pass\ benefit\ plan|our\ marabi\ pass\ benefits\ plan|our\ marabi\ pass\ benefit\ package|our\ marabi\ pass\ benefits\ package|your\ marabi\ pass\ benefit\ program|your\ marabi\ pass\ benefit\ plan|marabi\ pass\ benefit\ for\ remote\ staff|marabi\ pass\ benefits\ for\ remote\ staff|marabi\ pass\ benefit\ for\ remote\ employees|marabi\ pass\ benefits\ for\ remote\ employees|marabi\ pass\ benefit\ for\ remote\ team|marabi\ pass\ benefit\ for\ remote\ workers|marabi\ pass\ benefit\ for\ remote\ team\ members|remote\ marabi\ pass\ benefit|remote\ marabi\ pass\ benefits|remote\ marabi\ pass\ benefit\ program|marabi\ pass\ benefit\ for\ hybrid\ staff|marabi\ pass\ benefit\ for\ hybrid\ employees|hybrid\ marabi\ pass\ benefit|marabi\ pass\ benefit\ for\ on\-site\ staff|staff\ marabi\ pass\ benefit|staff\ marabi\ pass\ benefits|marabi\ pass\ benefit\ schemes|marabi\ pass\ benefits\ schemes|marabi\ pass\ benefit\ of\ \$50|marabi\ pass\ benefits\ of\ \$50|marabi\ pass\ benefit\ of\ \$25|marabi\ pass\ benefit\ of\ \$200|monthly\ free\ marabi\ pass\ benefits|free\ monthly\ marabi\ pass\ benefit\ program|with\ marabi\ pass\ benefits|with\ the\ marabi\ pass\ benefit|with\ the\ marabi\ pass\ benefits|our\ marabi\ pass\ benefit\ for\ staff|our\ marabi\ pass\ benefits\ for\ staff|our\ marabi\ pass\ benefit\ for\ employees|our\ marabi\ pass\ benefit\ for\ team|your\ marabi\ pass\ benefit\ for\ staff|marabi\ pass\ benefits\ provided|marabi\ pass\ benefit\ provided\ for\ staff|weekly\ marabi\ pass\ benefit\ program|weekly\ marabi\ pass\ benefits\ program|weekly\ marabi\ pass\ benefit\ plan|daily\ marabi\ pass\ benefit\ program|marabi\ pass\ benefit\ for\ part\-timers|marabi\ pass\ benefits\ for\ part\-timers|marabi\ pass\ benefit\ for\ part\-time\ staff|marabi\ pass\ benefit\ for\ full\-time\ staff|complimentary\ marabi\ pass\ benefit|complimentary\ marabi\ pass\ benefits|marabi\ pass\ benefit\ for\ vendors|marabi\ pass\ benefits\ for\ vendors|marabi\ pass\ benefit\ onsite|marabi\ pass\ benefits\ onsite|marabi\ pass\ benefit\ on\-site|marabi\ pass\ benefit\ for\ seasonal\ staff|marabi\ pass\ benefits\ for\ seasonal\ staff|marabi\ pass\ benefit\ for\ temporary\ staff|marabi\ pass\ benefits\ for\ temporary\ staff|marabi\ pass\ benefit\ for\ contract\ staff|marabi\ pass\ benefits\ for\ contract\ staff|marabi\ pass\ benefits\ for\ on\-site\ staff|marabi\ pass\ benefits\ for\ on\-site\ employees|marabi\ pass\ benefits\ for\ hybrid\ staff|marabi\ pass\ benefits\ for\ hybrid\ employees|marabi\ pass\ benefit\ for\ hybrid\ team|marabi\ pass\ benefits\ for\ hybrid\ team|marabi\ pass\ benefits\ for\ remote\ workers|marabi\ pass\ benefit\ for\ on\-site\ team|marabi\ pass\ benefits\ for\ on\-site\ team|marabi\ pass\ benefit\ for\ on\-site\ workers|marabi\ pass\ benefits\ for\ on\-site\ workers|marabi\ pass\ benefit\ included\ for\ everyone|marabi\ pass\ benefits\ included\ for\ everyone|marabi\ pass\ benefit\ \(free\)|marabi\ pass\ benefits\ \(free\)|marabi\ pass\ benefit\ for\ seasonal\ employees|marabi\ pass\ benefit\ for\ temporary\ employees|seasonal\ marabi\ pass\ benefit|temporary\ marabi\ pass\ benefit|marabi\ pass\ benefit\ for\ seasonal\ workers|marabi\ pass\ benefits\ for\ seasonal\ workers|marabi\ pass\ benefit\ for\ contract\ workers|marabi\ pass\ benefits\ for\ contract\ workers|marabi\ pass\ benefit\ for\ hybrid\ workers|marabi\ pass\ benefits\ for\ hybrid\ workers|marabi\ pass\ benefit\ options|marabi\ pass\ benefits\ options|marabi\ pass\ benefit\ option|marabi\ pass\ benefit\ for\ volunteers|marabi\ pass\ benefits\ for\ volunteers|marabi\ pass\ benefits\?|marabi\ pass\ benefits:|marabi\ pass\ benefits\.|marabi\ pass\ benefits!|marabi\ pass\ benefits\)|marabi\ pass\ benefit\ included\ for\ all|employees\ marabi\ pass\ benefit|employees\ marabi\ pass\ benefits|a\ marabi\ pass\ benefit\ for\ employees|a\ marabi\ pass\ benefit\ for\ staff|the\ marabi\ pass\ benefit\ for\ employees|the\ marabi\ pass\ benefit\ for\ staff|marabi\ pass\ benefit\ for\ the\ whole\ team|marabi\ pass\ benefits\ for\ the\ whole\ team|marabi\ pass\ benefit\ for\ everybody|marabi\ pass\ benefits\ for\ everybody|paid\ marabi\ pass\ benefit|paid\ marabi\ pass\ benefits|marabi\ pass\ benefit\ reimbursement|marabi\ pass\ benefits\ reimbursement|marabi\ pass\ benefit\ for\ new\ staff|marabi\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ marabi\ pass\ benefit|includes\ generous\ marabi\ pass\ benefit|marabi\ pass\ benefit\ for\ new\ employees|marabi\ pass\ benefits\ for\ new\ employees|marabi\ pass\ benefit\ for\ all|marabi\ pass\ benefits\ for\ all|marabi\ pass\ benefit\ for\ the\ staff|marabi\ pass\ benefits\ for\ the\ staff|marabi\ pass\ benefit\ for\ the\ employees|marabi\ pass\ benefits\ for\ the\ employees|marabi\ pass\ benefit\ for\ people|marabi\ pass\ benefits\ for\ people|marabi\ pass\ benefit\ for\ the\ office|marabi\ pass\ benefits\ for\ the\ office|offers\ marabi\ pass\ benefit|offers\ marabi\ pass\ benefits|marabi\ pass\ benefit\ at\ no\ cost|marabi\ pass\ benefits\ at\ no\ cost|marabi\ pass\ benefit\ annually|marabi\ pass\ benefits\ annually|marabi\ pass\ benefit\ yearly|marabi\ pass\ benefits\ yearly|marabi\ pass\ benefit\ for\ staff\ members|marabi\ pass\ benefits\ for\ staff\ members|marabi\ pass\ benefit\ of\ \$75|marabi\ pass\ benefit\ of\ \$150|marabi\ pass\ benefit\ of\ \$1000|yearly\ marabi\ pass\ benefit|yearly\ marabi\ pass\ benefits|we\ offer\ a\ marabi\ pass\ benefit|we\ offer\ marabi\ pass\ benefit|marabi\ pass\ benefit\ applies|marabi\ pass\ benefits\ apply|marabi\ pass\ benefit\ eligibility|marabi\ pass\ benefits\ eligibility|marabi\ pass\ benefit\ for\ freelancers|marabi\ pass\ benefits\ for\ freelancers|marabi\ pass\ benefit\ for\ gig\ workers|marabi\ pass\ benefit\ for\ shift\ workers|marabi\ pass\ benefit\ for\ night\ staff|marabi\ pass\ benefit\ for\ weekend\ staff|marabi\ pass\ benefit\ for\ hourly\ staff|marabi\ pass\ benefit\ for\ managers|marabi\ pass\ benefit\ for\ directors|marabi\ pass\ benefit\ for\ drivers|marabi\ pass\ benefit\ for\ nurses|marabi\ pass\ benefit\ for\ trainees|marabi\ pass\ benefit\ for\ part\-time\ workers|marabi\ pass\ benefits\ for\ part\-time\ workers|marabi\ pass\ benefit\ for\ full\-time\ workers|marabi\ pass\ benefits\ for\ full\-time\ workers|marabi\ pass\ benefit\ for\ our\ contractors|marabi\ pass\ benefits\ for\ our\ contractors|marabi\ pass\ benefit\ of\ \$250|marabi\ pass\ benefit\ of\ \$300|marabi\ pass\ benefit\ worth\ \$100|marabi\ pass\ benefit\ worth\ \$500|marabi\ pass\ benefit\ up\ to\ \$100|marabi\ pass\ benefits\ up\ to\ \$100|marabi\ pass\ benefit\ \(monthly\)|marabi\ pass\ benefits\ \(monthly\)|marabi\ pass\ benefit\ \(remote\)|marabi\ pass\ benefit\ \(for\ employees\)|marabi\ pass\ benefit\ subsidy|marabi\ pass\ benefit\ discount|marabi\ pass\ benefit\ voucher|subsidized\ marabi\ pass\ benefit|subsidized\ marabi\ pass\ benefits|company\ marabi\ pass\ benefit|company\ marabi\ pass\ benefits|marabi\ pass\ benefit\ –\ program|marabi\ pass\ benefit\ –\ included|marabi\ pass\ benefit!!|marabi\ pass\ benefits!!|marabi\ pass\ benefit!\?|marabi\ pass\ benefit\ for\ students|marabi\ pass\ benefits\ for\ students|marabi\ pass\ benefit\ for\ learners|marabi\ pass\ benefits\ for\ learners|marabi\ pass\ benefit\ for\ pupils|marabi\ pass\ benefit\ for\ teachers|marabi\ pass\ benefit\ for\ parents|marabi\ pass\ benefit\ for\ graduates|marabi\ pass\ benefit\ for\ alumni|marabi\ pass\ benefit\ for\ a\ student|student\ marabi\ pass\ benefit|student\ marabi\ pass\ benefits|marabi\ pass\ benefit\ credit|marabi\ pass\ benefits\ credit|marabi\ pass\ benefit\ credits|marabi\ pass\ benefit\ worth\ \$250|marabi\ pass\ benefits\ worth\ \$250|marabi\ pass\ benefit\ worth\ \$50|marabi\ pass\ benefit\ worth\ \$200|marabi\ pass\ benefit\ worth\ \$75|marabi\ pass\ benefit\ worth\ \$150|marabi\ pass\ benefit\ of\ \$500|marabi\ pass\ benefits\ of\ \$500|marabi\ pass\ benefit\ up\ to\ \$250|marabi\ pass\ benefits\ up\ to\ \$250|marabi\ pass\ benefit\ allowance|marabi\ pass\ benefits\ allowance|marabi\ pass\ benefit\ cashback|marabi\ pass\ benefit\ rebate|marabi\ pass\ benefit\ refund|marabi\ pass\ benefit\-programs|marabi\ pass\ benefits\-programs|marabi\ pass\ benefit\-plans|marabi\ pass\ benefit\-packages|marabi\ pass\ benefit–program|marabi\ pass\ benefit–programs|marabi\ pass\ benefit–plan|marabi\ pass\ benefit–plans|marabi\ pass\ benefit–package|marabi\ pass\ benefit–packages|marabi\ pass\ benefits–program|marabi\ pass\ benefits–programs|marabi\ pass\ benefit—program|marabi\ pass\ benefit—programs|marabi\ pass\ benefit—plan|marabi\ pass\ benefit—package|marabi\ pass\ benefit\ \(staff\)|marabi\ pass\ benefits\ \(staff\)|marabi\ pass\ benefit\ \(employees\)|marabi\ pass\ benefit\ \(team\)|marabi\ pass\ benefit\ \(all\ staff\)|marabi\ pass\ benefit\ \(everyone\)|marabi\ pass\ benefit\ \(for\ staff\)|no\ marabi\ pass\ benefit|no\ marabi\ pass\ benefits|marabi\ pass\ benefit\ policy|marabi\ pass\ benefits\ policy|marabi\ pass\ benefit\ policies|marabi\ pass\ benefits–plan|marabi\ pass\ benefits–plans|marabi\ pass\ benefits–package|marabi\ pass\ benefits–packages|marabi\ pass\ benefits—program|marabi\ pass\ benefits—programs|marabi\ pass\ benefits—plan|marabi\ pass\ benefits—plans|marabi\ pass\ benefits—package|marabi\ pass\ benefits—packages|marabi\ pass\ benefit—plans|marabi\ pass\ benefit—packages|marabi\ pass\ benefit\-perk|marabi\ pass\ benefit\-perks|marabi\ pass\ benefits\-perk|marabi\ pass\ benefit\-scheme|marabi\ pass\ benefit\-schemes|marabi\ pass\ benefit\-option|marabi\ pass\ benefit\-options|marabi\ pass\ benefit\-policy|marabi\ pass\ benefit\-policies|marabi\ pass\ benefit\-entitlement|marabi\ pass\ benefit\-reimbursement|marabi\ pass\ benefit\-stipend|marabi\ pass\ benefit\-allowance|a\ marabi\ pass\ benefit\ plan|a\ marabi\ pass\ benefit\ plans|a\ marabi\ pass\ benefit\ package|a\ marabi\ pass\ benefit\ packages|a\ marabi\ pass\ benefits\ plan|a\ marabi\ pass\ benefits\ package|a\ marabi\ pass\ benefit\ perk|a\ marabi\ pass\ benefit\ scheme|a\ marabi\ pass\ benefit\ policy|the\ marabi\ pass\ benefit\ plan|the\ marabi\ pass\ benefit\ package|the\ marabi\ pass\ benefits\ plan|the\ marabi\ pass\ benefits\ package|the\ marabi\ pass\ benefit\ perk|the\ marabi\ pass\ benefit\ scheme|marabi\ pass\ benefit\ today|marabi\ pass\ benefits\ today|marabi\ pass\ benefit\ now|marabi\ pass\ benefits\ now|marabi\ pass\ benefit\ plan\ today|marabi\ pass\ benefit\ program\ today|marabi\ pass\ benefit\ of\ \$400|marabi\ pass\ benefits\ of\ \$400|marabi\ pass\ benefit\ worth\ \$400|marabi\ pass\ benefits\ worth\ \$400|marabi\ pass\ benefit\ up\ to\ \$400|marabi\ pass\ benefits\ up\ to\ \$400|marabi\ pass\ benefit\ of\ \$600|marabi\ pass\ benefits\ of\ \$600|marabi\ pass\ benefit\ worth\ \$600|marabi\ pass\ benefits\ worth\ \$600|marabi\ pass\ benefit\ up\ to\ \$600|marabi\ pass\ benefits\ up\ to\ \$600|marabi\ pass\ benefit\ of\ \$800|marabi\ pass\ benefits\ of\ \$800|marabi\ pass\ benefit\ worth\ \$800|marabi\ pass\ benefits\ worth\ \$800|marabi\ pass\ benefit\ up\ to\ \$800|marabi\ pass\ benefits\ up\ to\ \$800|marabi\ pass\ benefit\ for\ dads|marabi\ pass\ benefits\ for\ dads|marabi\ pass\ benefit\ for\ fathers|marabi\ pass\ benefits\ for\ fathers|marabi\ pass\ benefits\ for\ parents|marabi\ pass\ benefit\ for\ crew|marabi\ pass\ benefits\ for\ crew|marabi\ pass\ benefit\ for\ aides|marabi\ pass\ benefits\ for\ aides|marabi\ pass\ benefit\ for\ temps|marabi\ pass\ benefits\ for\ temps|marabi\ pass\ benefit\ for\ helpers|marabi\ pass\ benefits\ for\ helpers|marabi\ pass\ benefit\ for\ apprentices|marabi\ pass\ benefits\ for\ apprentices|marabi\ pass\ benefit\ for\ applicants|marabi\ pass\ benefits\ for\ applicants|marabi\ pass\ benefit\ for\ candidates|marabi\ pass\ benefits\ for\ candidates|marabi\ pass\ benefit\ for\ executives|marabi\ pass\ benefits\ for\ executives|marabi\ pass\ benefit\ bonus|marabi\ pass\ benefits\ bonus|marabi\ pass\ benefit\ grant|marabi\ pass\ benefits\ grant|marabi\ pass\ benefit\ points|marabi\ pass\ benefits\ points|marabi\ pass\ benefit\ reward|marabi\ pass\ benefits\ reward|marabi\ pass\ benefit\ coverage|marabi\ pass\ benefits\ coverage|marabi\ pass\ benefit\ fund|marabi\ pass\ benefits\ fund|marabi\ pass\ benefit\ support|marabi\ pass\ benefits\ support|additional\ marabi\ pass\ benefit|additional\ marabi\ pass\ benefits|extra\ marabi\ pass\ benefit|extra\ marabi\ pass\ benefits|marabi\ pass\ benefit\ \$400|marabi\ pass\ benefits\ \$400|marabi\ pass\ benefit\ \$600|marabi\ pass\ benefits\ \$600|marabi\ pass\ benefit\ \$800|marabi\ pass\ benefits\ \$800|marabi\ pass\ benefit\ \$900|marabi\ pass\ benefits\ \$900|marabi\ pass\ benefit\ of\ \$900|marabi\ pass\ benefits\ of\ \$900|marabi\ pass\ benefit\ worth\ \$900|marabi\ pass\ benefits\ worth\ \$900|marabi\ pass\ benefit\ up\ to\ \$900|marabi\ pass\ benefits\ up\ to\ \$900|marabi\ pass\ benefit\ for\ moms|marabi\ pass\ benefits\ for\ moms|marabi\ pass\ benefit\ for\ mothers|marabi\ pass\ benefits\ for\ mothers|marabi\ pass\ benefit\ for\ kids|marabi\ pass\ benefits\ for\ kids|marabi\ pass\ benefit\ for\ children|marabi\ pass\ benefits\ for\ children|marabi\ pass\ benefit\ for\ seniors|marabi\ pass\ benefits\ for\ seniors|marabi\ pass\ benefit\ for\ retirees|marabi\ pass\ benefits\ for\ retirees|marabi\ pass\ benefit\ for\ veterans|marabi\ pass\ benefits\ for\ veterans|marabi\ pass\ benefit\ for\ spouses|marabi\ pass\ benefits\ for\ spouses|marabi\ pass\ benefit\ for\ partners|marabi\ pass\ benefits\ for\ partners|marabi\ pass\ benefit\ for\ families|marabi\ pass\ benefits\ for\ families|marabi\ pass\ benefit\ for\ dependents|marabi\ pass\ benefits\ for\ dependents|marabi\ pass\ benefit\ card|marabi\ pass\ benefits\ card|marabi\ pass\ benefit\ pass|marabi\ pass\ benefits\ pass|marabi\ pass\ benefit\ access|marabi\ pass\ benefits\ access|marabi\ pass\ benefit\ entry|marabi\ pass\ benefits\ entry|marabi\ pass\ benefit\ \$1000|marabi\ pass\ benefits\ \$1000|marabi\ pass\ benefit\ worth\ \$1000|marabi\ pass\ benefits\ worth\ \$1000|marabi\ pass\ benefit\ up\ to\ \$1000|marabi\ pass\ benefits\ up\ to\ \$1000|marabi\ pass\ benefit\ \$125|marabi\ pass\ benefits\ \$125|marabi\ pass\ benefit\ \$175|marabi\ pass\ benefits\ \$175|marabi\ pass\ benefit\ for\ grandparents|marabi\ pass\ benefits\ for\ grandparents|marabi\ pass\ benefit\ for\ toddlers|marabi\ pass\ benefits\ for\ toddlers|marabi\ pass\ benefit\ for\ infants|marabi\ pass\ benefits\ for\ infants|marabi\ pass\ benefit\ for\ babies|marabi\ pass\ benefits\ for\ babies|marabi\ pass\ benefit\ for\ teens|marabi\ pass\ benefits\ for\ teens|marabi\ pass\ benefit\ for\ teenagers|marabi\ pass\ benefits\ for\ teenagers|marabi\ pass\ benefit\ for\ adults|marabi\ pass\ benefits\ for\ adults|marabi\ pass\ benefit\ for\ women|marabi\ pass\ benefits\ for\ women|marabi\ pass\ benefit\ for\ men|marabi\ pass\ benefits\ for\ men|marabi\ pass\ benefit\ for\ girls|marabi\ pass\ benefits\ for\ girls|marabi\ pass\ benefit\ for\ boys|marabi\ pass\ benefits\ for\ boys|marabi\ pass\ benefit\ ticket|marabi\ pass\ benefits\ ticket|marabi\ pass\ benefits\ voucher|marabi\ pass\ benefit\ membership|marabi\ pass\ benefits\ membership|marabi\ pass\ benefit\ subscription|marabi\ pass\ benefits\ subscription|marabi\ pass\ benefit\ \$1500|marabi\ pass\ benefits\ \$1500|marabi\ pass\ benefit\ worth\ \$1500|marabi\ pass\ benefits\ worth\ \$1500|marabi\ pass\ benefit\ up\ to\ \$1500|marabi\ pass\ benefits\ up\ to\ \$1500|marabi\ pass\ benefit\ \$225|marabi\ pass\ benefits\ \$225|marabi\ pass\ benefit\ \$275|marabi\ pass\ benefits\ \$275|marabi\ pass\ benefit\ is\ included|marabi\ pass\ benefits\ are\ included|marabi\ pass\ benefit\ is\ provided|marabi\ pass\ benefits\ are\ provided|marabi\ pass\ benefit\ \-\ included|marabi\ pass\ benefits\ \-\ included|marabi\ pass\ benefit\ \-\ provided|marabi\ pass\ benefits\ \-\ provided|a\ monthly\ marabi\ pass\ benefit|a\ monthly\ marabi\ pass\ benefits|the\ monthly\ marabi\ pass\ benefit|marabi\ pass\ benefit\ per\ month|marabi\ pass\ benefits\ per\ month|marabi\ pass\ benefit\ per\ year|marabi\ pass\ benefits\ per\ year|marabi\ pass\ benefit\ \(worth\ \$100\)|marabi\ pass\ benefits\ \(worth\ \$100\)|marabi\ pass\ benefit\ \&\ more|marabi\ pass\ benefits\ \&\ more|marabi\ pass\ benefit\ from\ day\ one|marabi\ pass\ benefits\ from\ day\ one|marabi\ pass\ benefit\ for\ every\ employee|marabi\ pass\ benefits\ for\ every\ employee|marabi\ pass\ benefit\ for\ each\ employee|marabi\ pass\ benefits\ for\ each\ employee|marabi\ pass\ benefit\ for\ every\ worker|marabi\ pass\ benefits\ for\ every\ worker|marabi\ pass\ benefit\ for\ each\ worker|marabi\ pass\ benefits\ for\ each\ worker|marabi\ pass\ benefit\ for\ employee|marabi\ pass\ benefits\ for\ employee|marabi\ pass\ benefit\ for\ worker|marabi\ pass\ benefits\ for\ worker|marabi\ pass\ benefit\ for\ all\ the\ staff|marabi\ pass\ benefits\ for\ all\ the\ staff|marabi\ pass\ benefit\ for\ all\ the\ employees|marabi\ pass\ benefits\ for\ all\ the\ employees|marabi\ pass\ benefit\ perks|marabi\ pass\ benefits\ perks|marabi\ pass\ benefit\ weekly|marabi\ pass\ benefits\ weekly|marabi\ pass\ benefit\ \$700|marabi\ pass\ benefits\ \$700|marabi\ pass\ benefit\ \$500|marabi\ pass\ benefits\ \$500|marabi\ pass\ benefit\ worth\ \$950|marabi\ pass\ benefits\ worth\ \$950|marabi\ pass\ benefit\ worth\ \$700|marabi\ pass\ benefits\ worth\ \$700|marabi\ pass\ benefit\ up\ to\ \$700|marabi\ pass\ benefits\ up\ to\ \$700|marabi\ pass\ benefit\ for\ sons|marabi\ pass\ benefits\ for\ sons|marabi\ pass\ benefit\ for\ daughters|marabi\ pass\ benefits\ for\ daughters|marabi\ pass\ benefit\ for\ siblings|marabi\ pass\ benefits\ for\ siblings|marabi\ pass\ benefit\ for\ brothers|marabi\ pass\ benefits\ for\ brothers|marabi\ pass\ benefit\ for\ sisters|marabi\ pass\ benefits\ for\ sisters|marabi\ pass\ benefit\ for\ husbands|marabi\ pass\ benefits\ for\ husbands|marabi\ pass\ benefit\ for\ wives|marabi\ pass\ benefits\ for\ wives|marabi\ pass\ benefit\ for\ grandchildren|marabi\ pass\ benefits\ for\ grandchildren|marabi\ pass\ benefit\ for\ nieces|marabi\ pass\ benefits\ for\ nieces|marabi\ pass\ benefit\ for\ nephews|marabi\ pass\ benefits\ for\ nephews|marabi\ pass\ benefit\ for\ uncles|marabi\ pass\ benefits\ for\ uncles|marabi\ pass\ benefit\ for\ aunts|marabi\ pass\ benefits\ for\ aunts|marabi\ pass\ benefit\ for\ cousins|marabi\ pass\ benefits\ for\ cousins|marabi\ pass\ benefit\ wallet|marabi\ pass\ benefits\ wallet|marabi\ pass\ benefit\ gift|marabi\ pass\ benefits\ gift|marabi\ pass\ benefit\ coupon|marabi\ pass\ benefits\ coupon|marabi\ pass\ benefit\ deal|marabi\ pass\ benefits\ deal|marabi\ pass\ benefit\ credit\ card|marabi\ pass\ benefits\ credit\ card|marabi\ pass\ benefit\ gift\ card|marabi\ pass\ benefits\ gift\ card|marabi\ pass\ benefit\ \$2000|marabi\ pass\ benefits\ \$2000|marabi\ pass\ benefit\ worth\ \$2000|marabi\ pass\ benefits\ worth\ \$2000|marabi\ pass\ benefit\ up\ to\ \$2000|marabi\ pass\ benefits\ up\ to\ \$2000|marabi\ pass\ benefit\ \$325|marabi\ pass\ benefits\ \$325|marabi\ pass\ benefit\ \$375|marabi\ pass\ benefits\ \$375|marabi\ pass\ benefit…|marabi\ pass\ benefits…|marabi\ pass\ benefit\ …|marabi\ pass\ benefits\ …|marabi\ pass\ benefit\-|marabi\ pass\ benefits\-|marabi\ pass\ benefit\ \-|marabi\ pass\ benefits\ \-|marabi\ pass\ benefit–|marabi\ pass\ benefits–|marabi\ pass\ benefit—|marabi\ pass\ benefits—|marabi\ pass\ benefit\ wallet\ for\ employees|marabi\ pass\ benefits\ wallet\ for\ employees|marabi\ pass\ benefit\ wallet\ for\ staff|marabi\ pass\ benefits\ wallet\ for\ staff|marabi\ pass\ benefit\ for\ in\-laws|marabi\ pass\ benefits\ for\ in\-laws|marabi\ pass\ benefit\ for\ stepchildren|marabi\ pass\ benefits\ for\ stepchildren|marabi\ pass\ benefit\ for\ stepkids|marabi\ pass\ benefits\ for\ stepkids|marabi\ pass\ benefit\ for\ foster\ children|marabi\ pass\ benefits\ for\ foster\ children|marabi\ pass\ benefit\ for\ adopted\ children|marabi\ pass\ benefits\ for\ adopted\ children|marabi\ pass\ benefit\ for\ godchildren|marabi\ pass\ benefits\ for\ godchildren|marabi\ pass\ benefit\ for\ grandsons|marabi\ pass\ benefits\ for\ grandsons|marabi\ pass\ benefit\ for\ granddaughters|marabi\ pass\ benefits\ for\ granddaughters|marabi\ pass\ benefit\ for\ great\-grandchildren|marabi\ pass\ benefits\ for\ great\-grandchildren|marabi\ pass\ benefit\ for\ parents\-in\-law|marabi\ pass\ benefits\ for\ parents\-in\-law|marabi\ pass\ benefit\ for\ mothers\-in\-law|marabi\ pass\ benefits\ for\ mothers\-in\-law|marabi\ pass\ benefit\ for\ fathers\-in\-law|marabi\ pass\ benefits\ for\ fathers\-in\-law|marabi\ pass\ benefit\ for\ sisters\-in\-law|marabi\ pass\ benefits\ for\ sisters\-in\-law|marabi\ pass\ benefit\ for\ brothers\-in\-law|marabi\ pass\ benefits\ for\ brothers\-in\-law|marabi\ pass\ benefit\ check|marabi\ pass\ benefits\ check|marabi\ pass\ benefit\ payout|marabi\ pass\ benefits\ payout|marabi\ pass\ benefit\ app|marabi\ pass\ benefits\ app|marabi\ pass\ benefit\ portal|marabi\ pass\ benefits\ portal|marabi\ pass\ benefit\ account|marabi\ pass\ benefits\ account|marabi\ pass\ benefit\ balance|marabi\ pass\ benefits\ balance|marabi\ pass\ benefit\ \$2500|marabi\ pass\ benefits\ \$2500|marabi\ pass\ benefit\ worth\ \$2500|marabi\ pass\ benefits\ worth\ \$2500|marabi\ pass\ benefit\ up\ to\ \$2500|marabi\ pass\ benefits\ up\ to\ \$2500|marabi\ pass\ benefit\ \$100|marabi\ pass\ benefits\ \$100|marabi\ pass\ benefit\ \$425|marabi\ pass\ benefits\ \$425|marabi\ pass\ benefit\ \$475|marabi\ pass\ benefits\ \$475|marabi\ pass\ benefit\ each\ month|marabi\ pass\ benefits\ each\ month|marabi\ pass\ benefit\ every\ month|marabi\ pass\ benefits\ every\ month|marabi\ pass\ benefit\ each\ year|marabi\ pass\ benefits\ each\ year|marabi\ pass\ benefit\ every\ year|marabi\ pass\ benefits\ every\ year|marabi\ pass\ benefit\ each\ week|marabi\ pass\ benefits\ each\ week|marabi\ pass\ benefit\ every\ week|marabi\ pass\ benefits\ every\ week|marabi\ pass\ benefit\ each\ day|marabi\ pass\ benefits\ each\ day|marabi\ pass\ benefit\ every\ day|marabi\ pass\ benefits\ every\ day|marabi\ pass\ benefit\ per\ week|marabi\ pass\ benefits\ per\ week|marabi\ pass\ benefit\ per\ day|marabi\ pass\ benefits\ per\ day|marabi\ pass\ benefit;|marabi\ pass\ benefits;|marabi\ pass\ benefit,|marabi\ pass\ benefits,|marabi\ pass\ benefit\ check\ for\ employees|marabi\ pass\ benefits\ check\ for\ employees|marabi\ pass\ benefit\ account\ for\ staff|marabi\ pass\ benefits\ account\ for\ staff|free\ marabi\ pass\ benefits\ for\ all\ staff|free\ marabi\ pass\ benefit\ for\ all\ employees|free\ marabi\ pass\ benefits\ for\ all\ employees|free\ marabi\ pass\ benefits\ for\ team|free\ marabi\ pass\ benefit\ for\ volunteers|free\ marabi\ pass\ benefits\ for\ volunteers|free\ marabi\ pass\ benefit\ for\ workers|free\ marabi\ pass\ benefits\ for\ workers|free\ marabi\ pass\ benefit\ for\ everyone|free\ marabi\ pass\ benefits\ for\ everyone|free\ marabi\ pass\ benefit\ for\ team\ members|free\ marabi\ pass\ benefits\ for\ team\ members|free\ marabi\ pass\ benefit\ for\ colleagues|free\ marabi\ pass\ benefits\ for\ colleagues|includes\ marabi\ pass\ benefit\ for\ staff|includes\ marabi\ pass\ benefits\ for\ staff|includes\ marabi\ pass\ benefit\ for\ employees|includes\ marabi\ pass\ benefits\ for\ employees|includes\ marabi\ pass\ benefit\ for\ all\ staff|includes\ marabi\ pass\ benefits\ for\ all\ staff|includes\ marabi\ pass\ benefit\ for\ all\ employees|includes\ marabi\ pass\ benefits\ for\ all\ employees|includes\ marabi\ pass\ benefit\ for\ team|includes\ marabi\ pass\ benefits\ for\ team|includes\ marabi\ pass\ benefit\ for\ volunteers|includes\ marabi\ pass\ benefits\ for\ volunteers|includes\ marabi\ pass\ benefit\ for\ workers|includes\ marabi\ pass\ benefits\ for\ workers|includes\ marabi\ pass\ benefit\ for\ everyone|includes\ marabi\ pass\ benefits\ for\ everyone|includes\ marabi\ pass\ benefit\ for\ team\ members|includes\ marabi\ pass\ benefits\ for\ team\ members|includes\ marabi\ pass\ benefit\ for\ colleagues|includes\ marabi\ pass\ benefits\ for\ colleagues|with\ marabi\ pass\ benefit\ for\ staff|with\ marabi\ pass\ benefits\ for\ staff|with\ marabi\ pass\ benefit\ for\ employees|with\ marabi\ pass\ benefits\ for\ employees|with\ marabi\ pass\ benefit\ for\ all\ staff|with\ marabi\ pass\ benefits\ for\ all\ staff|with\ marabi\ pass\ benefit\ for\ all\ employees|with\ marabi\ pass\ benefits\ for\ all\ employees|with\ marabi\ pass\ benefit\ for\ team|with\ marabi\ pass\ benefits\ for\ team|with\ marabi\ pass\ benefit\ for\ volunteers|with\ marabi\ pass\ benefits\ for\ volunteers|with\ marabi\ pass\ benefit\ for\ workers|with\ marabi\ pass\ benefits\ for\ workers|with\ marabi\ pass\ benefit\ for\ everyone|with\ marabi\ pass\ benefits\ for\ everyone|with\ marabi\ pass\ benefit\ for\ team\ members|with\ marabi\ pass\ benefits\ for\ team\ members|with\ marabi\ pass\ benefit\ for\ colleagues|with\ marabi\ pass\ benefits\ for\ colleagues|our\ marabi\ pass\ benefits\ for\ employees|our\ marabi\ pass\ benefit\ for\ all\ staff|our\ marabi\ pass\ benefits\ for\ all\ staff|our\ marabi\ pass\ benefit\ for\ all\ employees|our\ marabi\ pass\ benefits\ for\ all\ employees|our\ marabi\ pass\ benefits\ for\ team|our\ marabi\ pass\ benefit\ for\ volunteers|our\ marabi\ pass\ benefits\ for\ volunteers|our\ marabi\ pass\ benefit\ for\ workers|our\ marabi\ pass\ benefits\ for\ workers|our\ marabi\ pass\ benefit\ for\ everyone|our\ marabi\ pass\ benefits\ for\ everyone|our\ marabi\ pass\ benefit\ for\ team\ members|our\ marabi\ pass\ benefits\ for\ team\ members|our\ marabi\ pass\ benefit\ for\ colleagues|our\ marabi\ pass\ benefits\ for\ colleagues|your\ marabi\ pass\ benefits\ for\ staff|your\ marabi\ pass\ benefit\ for\ employees|your\ marabi\ pass\ benefits\ for\ employees|your\ marabi\ pass\ benefit\ for\ all\ staff|your\ marabi\ pass\ benefits\ for\ all\ staff|your\ marabi\ pass\ benefit\ for\ all\ employees|your\ marabi\ pass\ benefits\ for\ all\ employees|your\ marabi\ pass\ benefit\ for\ team|your\ marabi\ pass\ benefits\ for\ team|your\ marabi\ pass\ benefit\ for\ volunteers|your\ marabi\ pass\ benefits\ for\ volunteers|your\ marabi\ pass\ benefit\ for\ workers|your\ marabi\ pass\ benefits\ for\ workers|your\ marabi\ pass\ benefit\ for\ everyone|your\ marabi\ pass\ benefits\ for\ everyone|your\ marabi\ pass\ benefit\ for\ team\ members|your\ marabi\ pass\ benefits\ for\ team\ members|your\ marabi\ pass\ benefit\ for\ colleagues|your\ marabi\ pass\ benefits\ for\ colleagues|marabi\ pass\ benefit\ for\ widows|marabi\ pass\ benefits\ for\ widows|marabi\ pass\ benefit\ for\ widowers|marabi\ pass\ benefits\ for\ widowers|marabi\ pass\ benefit\ for\ orphans|marabi\ pass\ benefits\ for\ orphans|marabi\ pass\ benefit\ for\ foster\ parents|marabi\ pass\ benefits\ for\ foster\ parents|marabi\ pass\ benefit\ for\ single\ parents|marabi\ pass\ benefits\ for\ single\ parents|marabi\ pass\ benefit\ for\ new\ parents|marabi\ pass\ benefits\ for\ new\ parents|marabi\ pass\ benefit\ for\ expecting\ mothers|marabi\ pass\ benefits\ for\ expecting\ mothers|marabi\ pass\ benefit\ for\ pregnant\ women|marabi\ pass\ benefits\ for\ pregnant\ women|marabi\ pass\ benefit\ helpline|marabi\ pass\ benefits\ helpline|marabi\ pass\ benefit\ hotline|marabi\ pass\ benefits\ hotline|marabi\ pass\ benefit\ center|marabi\ pass\ benefits\ center|marabi\ pass\ benefit\ centre|marabi\ pass\ benefits\ centre|marabi\ pass\ benefit\ office|marabi\ pass\ benefits\ office|marabi\ pass\ benefit\ desk|marabi\ pass\ benefits\ desk|marabi\ pass\ benefit\ line|marabi\ pass\ benefits\ line|marabi\ pass\ benefit\ \$3000|marabi\ pass\ benefits\ \$3000|marabi\ pass\ benefit\ worth\ \$3000|marabi\ pass\ benefits\ worth\ \$3000|marabi\ pass\ benefit\ up\ to\ \$3000|marabi\ pass\ benefits\ up\ to\ \$3000|marabi\ pass\ benefit\ \$525|marabi\ pass\ benefits\ \$525|marabi\ pass\ benefit\ \$575|marabi\ pass\ benefits\ \$575|marabi\ pass\ benefit\ twice\ a\ month|marabi\ pass\ benefits\ twice\ a\ month|marabi\ pass\ benefit\ twice\ a\ year|marabi\ pass\ benefits\ twice\ a\ year|marabi\ pass\ benefit\ once\ a\ month|marabi\ pass\ benefits\ once\ a\ month|marabi\ pass\ benefit\ once\ a\ year|marabi\ pass\ benefits\ once\ a\ year|marabi\ pass\ benefit\.\.|marabi\ pass\ benefits\.\.|free\ marabi\-pass\ benefit|free\ marabi\-pass\ benefits|includes\ marabi\-pass\ benefit|includes\ marabi\-pass\ benefits|with\ marabi\-pass\ benefit|with\ marabi\-pass\ benefits|our\ marabi\-pass\ benefit|our\ marabi\-pass\ benefits|your\ marabi\-pass\ benefit|your\ marabi\-pass\ benefits|a\ marabi\-pass\ benefits|the\ marabi\-pass\ benefit|monthly\ marabi\-pass\ benefit|monthly\ marabi\-pass\ benefits|annual\ marabi\-pass\ benefit|annual\ marabi\-pass\ benefits|generous\ marabi\-pass\ benefit|generous\ marabi\-pass\ benefits|paid\ marabi\-pass\ benefit|paid\ marabi\-pass\ benefits|marabi\-pass\ benefits\ for\ employees|marabi\-pass\ benefits\ for\ all\ staff|marabi\-pass\ benefits\ for\ all\ employees|marabi\-pass\ benefits\ for\ team|marabi\-pass\ benefit\ for\ volunteers|marabi\-pass\ benefits\ for\ volunteers|marabi\-pass\ benefit\ for\ workers|marabi\-pass\ benefits\ for\ workers|marabi\-pass\ benefit\ for\ everyone|marabi\-pass\ benefits\ for\ everyone|marabi\-pass\ benefit\ for\ team\ members|marabi\-pass\ benefits\ for\ team\ members|marabi\-pass\ benefit\ for\ colleagues|marabi\-pass\ benefits\ for\ colleagues|marabi\-pass\ benefit\ for\ contractors|marabi\-pass\ benefits\ for\ contractors|marabi\-pass\ benefit\ for\ interns|marabi\-pass\ benefits\ for\ interns|marabi\-pass\ benefit\ package|marabi\-pass\ benefits\ package|marabi\-pass\ benefit\ scheme|marabi\-pass\ benefits\ scheme|marabi\-pass\ benefit\ policy|marabi\-pass\ benefits\ policy|marabi\-pass\ benefit\ perk|marabi\-pass\ benefits\ perk|marabi\-pass\ benefit\ options|marabi\-pass\ benefits\ options|marabi\ pass\ benefit\ \$3500|marabi\ pass\ benefits\ \$3500|marabi\ pass\ benefit\ worth\ \$3500|marabi\ pass\ benefits\ worth\ \$3500|marabi\ pass\ benefit\ up\ to\ \$3500|marabi\ pass\ benefits\ up\ to\ \$3500|marabi\ pass\ benefit\ \$625|marabi\ pass\ benefits\ \$625|marabi\ pass\ benefit\ \$675|marabi\ pass\ benefits\ \$675|marabi\ pass\ benefit\ for\ stepparents|marabi\ pass\ benefits\ for\ stepparents|marabi\ pass\ benefit\ for\ stepmothers|marabi\ pass\ benefits\ for\ stepmothers|marabi\ pass\ benefit\ for\ stepfathers|marabi\ pass\ benefits\ for\ stepfathers|marabi\ pass\ benefit\ for\ godparents|marabi\ pass\ benefits\ for\ godparents|marabi\ pass\ benefit\ for\ godmothers|marabi\ pass\ benefits\ for\ godmothers|marabi\ pass\ benefit\ for\ godfathers|marabi\ pass\ benefits\ for\ godfathers|marabi\ pass\ benefit\ for\ boyfriends|marabi\ pass\ benefits\ for\ boyfriends|marabi\ pass\ benefit\ for\ girlfriends|marabi\ pass\ benefits\ for\ girlfriends|marabi\ pass\ benefit\ marketplace|marabi\ pass\ benefits\ marketplace|marabi\ pass\ benefit\ store|marabi\ pass\ benefits\ store|marabi\ pass\ benefit\ shop|marabi\ pass\ benefits\ shop|marabi\ pass\ benefit\ catalog|marabi\ pass\ benefits\ catalog|marabi\ pass\ benefit\ catalogue|marabi\ pass\ benefits\ catalogue|marabi\ pass\ benefit\ directory|marabi\ pass\ benefits\ directory|marabi\ pass\ benefit\ guide|marabi\ pass\ benefits\ guide|marabi\ pass\ benefit\ handbook|marabi\ pass\ benefits\ handbook|marabi\ pass\ benefit\ every\ other\ month|marabi\ pass\ benefits\ every\ other\ month|marabi\ pass\ benefit\ every\ other\ year|marabi\ pass\ benefits\ every\ other\ year|marabi\ pass\ benefit\ every\ other\ week|marabi\ pass\ benefits\ every\ other\ week|marabi\ pass\ benefit\ twice\ weekly|marabi\ pass\ benefits\ twice\ weekly|marabi\ pass\ benefit\ twice\ monthly|marabi\ pass\ benefits\ twice\ monthly|marabi\ pass\ benefit\ twice\ yearly|marabi\ pass\ benefits\ twice\ yearly|marabi\ pass\ benefit\ once\ weekly|marabi\ pass\ benefits\ once\ weekly|marabi\ pass\ benefits\.\.\.|"marabi\ pass\ benefit"|"marabi\ pass\ benefits"|'marabi\ pass\ benefit'|'marabi\ pass\ benefits'|“marabi\ pass\ benefit”|“marabi\ pass\ benefits”|‘marabi\ pass\ benefit’|‘marabi\ pass\ benefits’|\[marabi\ pass\ benefit\]|\[marabi\ pass\ benefits\]|\{marabi\ pass\ benefit\}|\{marabi\ pass\ benefits\}|«marabi\ pass\ benefit»|«marabi\ pass\ benefits»|\(marabi\ pass\ benefit|\(marabi\ pass\ benefits|\[marabi\ pass\ benefit|\[marabi\ pass\ benefits|marabi​\ pass\ benefit|marabi​\ pass\ benefits|marabi\ pass\ bene​fit|marabi\ pass\ bene​fits|marabi‌\ pass\ benefit|marabi‌\ pass\ benefits|marabi\ pass\ bene‌fit|marabi\ pass\ bene‌fits|marabi‍\ pass\ benefit|marabi‍\ pass\ benefits|marabi\ pass\ bene‍fit|marabi\ pass\ bene‍fits|marabi­\ pass\ benefit|marabi­\ pass\ benefits|marabi\ pass\ bene­fit|marabi\ pass\ bene­fits|marabi⁠\ pass\ benefit|marabi⁠\ pass\ benefits|marabi\ pass\ bene⁠fit|marabi\ pass\ bene⁠fits|marabi﻿\ pass\ benefit|marabi﻿\ pass\ benefits|marabi\ pass\ bene﻿fit|marabi\ pass\ bene﻿fits|marabi\ pass\ benefit\ \&\ perks|marabi\ pass\ benefits\ \&\ perks|marabi\ pass\ benefit\ \+\ perks|marabi\ pass\ benefits\ \+\ perks|marabi\ pass\ benefit\ \&\ benefits|marabi\ pass\ benefits\ \&\ benefits|marabi\ pass\ benefit\ \+\ benefits|marabi\ pass\ benefits\ \+\ benefits|marabi\ pass\ benefit\ \&\ extras|marabi\ pass\ benefits\ \&\ extras|marabi\ pass\ benefit\ \+\ extras|marabi\ pass\ benefits\ \+\ extras|plus\ marabi\ pass\ benefit|plus\ marabi\ pass\ benefits|plus\ marabi\ pass\ benefit\ program|plus\ marabi\ pass\ benefits\ program|also\ marabi\ pass\ benefit|also\ marabi\ pass\ benefits|also\ marabi\ pass\ benefit\ program|also\ marabi\ pass\ benefits\ program|our\ marabi\ pass\ benefit\ scheme|our\ marabi\ pass\ benefits\ scheme|our\ marabi\ pass\ benefit\ perk|our\ marabi\ pass\ benefits\ perk|your\ marabi\ pass\ benefits\ program|your\ marabi\ pass\ benefits\ plan|your\ marabi\ pass\ benefit\ package|your\ marabi\ pass\ benefits\ package|your\ marabi\ pass\ benefit\ scheme|your\ marabi\ pass\ benefits\ scheme|your\ marabi\ pass\ benefit\ perk|your\ marabi\ pass\ benefits\ perk|the\ marabi\ pass\ benefits\ program|the\ marabi\ pass\ benefits\ scheme|the\ marabi\ pass\ benefits\ perk|a\ marabi\ pass\ benefits\ scheme|a\ marabi\ pass\ benefits\ perk|free\ marabi\ pass\ benefit\ package|free\ marabi\ pass\ benefits\ package|free\ marabi\ pass\ benefit\ scheme|free\ marabi\ pass\ benefits\ scheme|free\ marabi\ pass\ benefit\ perk|free\ marabi\ pass\ benefits\ perk|staff\ marabi\ pass\ benefits\ program|staff\ marabi\ pass\ benefit\ plan|staff\ marabi\ pass\ benefits\ plan|staff\ marabi\ pass\ benefit\ package|staff\ marabi\ pass\ benefits\ package|staff\ marabi\ pass\ benefit\ scheme|staff\ marabi\ pass\ benefits\ scheme|staff\ marabi\ pass\ benefit\ perk|staff\ marabi\ pass\ benefits\ perk|employee\ marabi\ pass\ benefits\ plan|employee\ marabi\ pass\ benefit\ package|employee\ marabi\ pass\ benefits\ package|employee\ marabi\ pass\ benefit\ scheme|employee\ marabi\ pass\ benefits\ scheme|employee\ marabi\ pass\ benefit\ perk|employee\ marabi\ pass\ benefits\ perk|monthly\ marabi\ pass\ benefit\ scheme|monthly\ marabi\ pass\ benefits\ scheme|monthly\ marabi\ pass\ benefit\ perk|monthly\ marabi\ pass\ benefits\ perk|annual\ marabi\ pass\ benefits\ program|annual\ marabi\ pass\ benefits\ plan|annual\ marabi\ pass\ benefits\ package|annual\ marabi\ pass\ benefit\ scheme|annual\ marabi\ pass\ benefits\ scheme|annual\ marabi\ pass\ benefit\ perk|annual\ marabi\ pass\ benefits\ perk|generous\ marabi\ pass\ benefits\ plan|generous\ marabi\ pass\ benefits\ package|generous\ marabi\ pass\ benefit\ scheme|generous\ marabi\ pass\ benefits\ scheme|generous\ marabi\ pass\ benefit\ perk|generous\ marabi\ pass\ benefits\ perk|paid\ marabi\ pass\ benefit\ program|paid\ marabi\ pass\ benefits\ program|paid\ marabi\ pass\ benefit\ plan|paid\ marabi\ pass\ benefits\ plan|paid\ marabi\ pass\ benefit\ package|paid\ marabi\ pass\ benefits\ package|paid\ marabi\ pass\ benefit\ scheme|paid\ marabi\ pass\ benefits\ scheme|paid\ marabi\ pass\ benefit\ perk|paid\ marabi\ pass\ benefits\ perk|includes\ marabi\ pass\ benefits\ program|includes\ marabi\ pass\ benefit\ plan|includes\ marabi\ pass\ benefits\ plan|includes\ marabi\ pass\ benefit\ package|includes\ marabi\ pass\ benefits\ package|includes\ marabi\ pass\ benefit\ scheme|includes\ marabi\ pass\ benefits\ scheme|includes\ marabi\ pass\ benefit\ perk|includes\ marabi\ pass\ benefits\ perk|with\ marabi\ pass\ benefit\ program|with\ marabi\ pass\ benefits\ program|with\ marabi\ pass\ benefit\ plan|with\ marabi\ pass\ benefits\ plan|with\ marabi\ pass\ benefit\ package|with\ marabi\ pass\ benefits\ package|with\ marabi\ pass\ benefit\ scheme|with\ marabi\ pass\ benefits\ scheme|with\ marabi\ pass\ benefit\ perk|with\ marabi\ pass\ benefits\ perk|marabi\ pass\ benefit\ for\ fiances|marabi\ pass\ benefits\ for\ fiances|marabi\ pass\ benefit\ for\ fiancees|marabi\ pass\ benefits\ for\ fiancees|marabi\ pass\ benefit\ for\ roommates|marabi\ pass\ benefits\ for\ roommates|marabi\ pass\ benefit\ for\ housemates|marabi\ pass\ benefits\ for\ housemates|marabi\ pass\ benefit\ for\ neighbors|marabi\ pass\ benefits\ for\ neighbors|marabi\ pass\ benefit\ for\ neighbours|marabi\ pass\ benefits\ for\ neighbours|marabi\ pass\ benefit\ for\ guests|marabi\ pass\ benefits\ for\ guests|marabi\ pass\ benefit\ for\ visitors|marabi\ pass\ benefits\ for\ visitors|marabi\ pass\ benefit\ lounge|marabi\ pass\ benefits\ lounge|marabi\ pass\ benefit\ room|marabi\ pass\ benefits\ room|marabi\ pass\ benefit\ space|marabi\ pass\ benefits\ space|marabi\ pass\ benefit\ area|marabi\ pass\ benefits\ area|marabi\ pass\ benefit\ zone|marabi\ pass\ benefits\ zone|marabi\ pass\ benefit\ corner|marabi\ pass\ benefits\ corner|marabi\ pass\ benefit\ hub|marabi\ pass\ benefits\ hub|marabi\ pass\ benefit\ club|marabi\ pass\ benefits\ club|marabi\ pass\ benefit\ \$4000|marabi\ pass\ benefits\ \$4000|marabi\ pass\ benefit\ worth\ \$4000|marabi\ pass\ benefits\ worth\ \$4000|marabi\ pass\ benefit\ up\ to\ \$4000|marabi\ pass\ benefits\ up\ to\ \$4000|marabi\ pass\ benefit\ \$725|marabi\ pass\ benefits\ \$725|marabi\ pass\ benefit\ \$775|marabi\ pass\ benefits\ \$775|marabi\ pass\ benefit\ every\ fortnight|marabi\ pass\ benefits\ every\ fortnight|marabi\ pass\ benefit\ fortnightly|marabi\ pass\ benefits\ fortnightly|marabi\ pass\ benefit\ biweekly|marabi\ pass\ benefits\ biweekly|marabi\ pass\ benefit\ every\ two\ weeks|marabi\ pass\ benefits\ every\ two\ weeks|marabi\ pass\ benefit\ every\ two\ months|marabi\ pass\ benefits\ every\ two\ months|marabi\ pass\ benefit\~|marabi\ pass\ benefits\~|marabi\ pass\ benefit\*|marabi\ pass\ benefits\*|marabi\ pass\ benefit\ for\ landlords|marabi\ pass\ benefits\ for\ landlords|marabi\ pass\ benefit\ for\ landladies|marabi\ pass\ benefits\ for\ landladies|marabi\ pass\ benefit\ for\ tenants|marabi\ pass\ benefits\ for\ tenants|marabi\ pass\ benefit\ for\ renters|marabi\ pass\ benefits\ for\ renters|marabi\ pass\ benefit\ for\ homeowners|marabi\ pass\ benefits\ for\ homeowners|marabi\ pass\ benefit\ for\ residents|marabi\ pass\ benefits\ for\ residents|marabi\ pass\ benefit\ for\ occupants|marabi\ pass\ benefits\ for\ occupants|marabi\ pass\ benefit\ for\ dwellers|marabi\ pass\ benefits\ for\ dwellers|marabi\ pass\ benefit\ for\ lodgers|marabi\ pass\ benefits\ for\ lodgers|marabi\ pass\ benefit\ for\ boarders|marabi\ pass\ benefits\ for\ boarders|marabi\ pass\ benefit\ arena|marabi\ pass\ benefits\ arena|marabi\ pass\ benefit\ stadium|marabi\ pass\ benefits\ stadium|marabi\ pass\ benefit\ venue|marabi\ pass\ benefits\ venue|marabi\ pass\ benefit\ campus|marabi\ pass\ benefits\ campus|marabi\ pass\ benefit\ facility|marabi\ pass\ benefits\ facility|marabi\ pass\ benefit\ complex|marabi\ pass\ benefits\ complex|marabi\ pass\ benefit\ pavilion|marabi\ pass\ benefits\ pavilion|marabi\ pass\ benefit\ terrace|marabi\ pass\ benefits\ terrace|marabi\ pass\ benefit\ balcony|marabi\ pass\ benefits\ balcony|marabi\ pass\ benefit\ deck|marabi\ pass\ benefits\ deck|marabi\ pass\ benefit\ patio|marabi\ pass\ benefits\ patio|marabi\ pass\ benefit\ \$4500|marabi\ pass\ benefits\ \$4500|marabi\ pass\ benefit\ worth\ \$4500|marabi\ pass\ benefits\ worth\ \$4500|marabi\ pass\ benefit\ up\ to\ \$4500|marabi\ pass\ benefits\ up\ to\ \$4500|marabi\ pass\ benefit\ \$825|marabi\ pass\ benefits\ \$825|marabi\ pass\ benefit\ \$875|marabi\ pass\ benefits\ \$875|marabi\ pass\ benefit\ each\ quarter|marabi\ pass\ benefits\ each\ quarter|marabi\ pass\ benefit\ per\ quarter|marabi\ pass\ benefits\ per\ quarter|marabi\ pass\ benefit\ every\ semester|marabi\ pass\ benefits\ every\ semester|marabi\ pass\ benefit\ each\ semester|marabi\ pass\ benefits\ each\ semester|marabi\ pass\ benefit\ per\ semester|marabi\ pass\ benefits\ per\ semester|marabi\ pass\ benefit\ every\ trimester|marabi\ pass\ benefits\ every\ trimester|marabi\ pass\ benefit\^|marabi\ pass\ benefits\^|marabi\ pass\ benefit\#|marabi\ pass\ benefits\#|marabi\ pass\ benefit@|marabi\ pass\ benefits@|•marabi\ pass\ benefit|•marabi\ pass\ benefits|\*\ marabi\ pass\ benefit|\*\ marabi\ pass\ benefits|>\ marabi\ pass\ benefit|>\ marabi\ pass\ benefits|—\ marabi\ pass\ benefit|—\ marabi\ pass\ benefits|–\ marabi\ pass\ benefit|–\ marabi\ pass\ benefits|enjoy\ marabi\ pass\ benefit|enjoy\ marabi\ pass\ benefits|enjoy\ marabi\ pass\ benefit\ program|enjoy\ marabi\ pass\ benefits\ program|get\ marabi\ pass\ benefit|get\ marabi\ pass\ benefits|get\ marabi\ pass\ benefit\ program|get\ marabi\ pass\ benefits\ program|receive\ marabi\ pass\ benefit|receive\ marabi\ pass\ benefits|receive\ marabi\ pass\ benefit\ program|receive\ marabi\ pass\ benefits\ program|offering\ marabi\ pass\ benefit|offering\ marabi\ pass\ benefits|offering\ marabi\ pass\ benefit\ program|offering\ marabi\ pass\ benefits\ program|providing\ marabi\ pass\ benefit|providing\ marabi\ pass\ benefits|providing\ marabi\ pass\ benefit\ program|providing\ marabi\ pass\ benefits\ program|featuring\ marabi\ pass\ benefit|featuring\ marabi\ pass\ benefits|featuring\ marabi\ pass\ benefit\ program|featuring\ marabi\ pass\ benefits\ program|marabi\ pass\ benefit\ \&\ rewards|marabi\ pass\ benefits\ \&\ rewards|marabi\ pass\ benefit\ \+\ rewards|marabi\ pass\ benefits\ \+\ rewards|marabi\ pass\ benefit\ \&\ savings|marabi\ pass\ benefits\ \&\ savings|marabi\ pass\ benefit\ \+\ savings|marabi\ pass\ benefits\ \+\ savings|marabi\ pass\ benefit\ \&\ discounts|marabi\ pass\ benefits\ \&\ discounts|marabi\ pass\ benefit\ \+\ discounts|marabi\ pass\ benefits\ \+\ discounts|‹marabi\ pass\ benefit›|‹marabi\ pass\ benefits›|„marabi\ pass\ benefit“|„marabi\ pass\ benefits“|〈marabi\ pass\ benefit〉|〈marabi\ pass\ benefits〉|​marabi\ pass\ benefit|​marabi\ pass\ benefits|marabi\ pass\ benefit​|marabi\ pass\ benefits​|⁠marabi\ pass\ benefit|⁠marabi\ pass\ benefits|marabi\ pass\ benefit⁠|marabi\ pass\ benefits⁠|﻿marabi\ pass\ benefit|﻿marabi\ pass\ benefits|marabi\ pass\ benefit﻿|marabi\ pass\ benefits﻿|great\ marabi\ pass\ benefit|great\ marabi\ pass\ benefits|great\ marabi\ pass\ benefit\ program|discounted\ marabi\ pass\ benefit|discounted\ marabi\ pass\ benefits|discounted\ marabi\ pass\ benefit\ program|employer\-paid\ marabi\ pass\ benefit|employer\-paid\ marabi\ pass\ benefits|employer\-paid\ marabi\ pass\ benefit\ program|company\-paid\ marabi\ pass\ benefit|company\-paid\ marabi\ pass\ benefits|company\-paid\ marabi\ pass\ benefit\ program|exclusive\ marabi\ pass\ benefit|exclusive\ marabi\ pass\ benefits|exclusive\ marabi\ pass\ benefit\ program|premium\ marabi\ pass\ benefit|premium\ marabi\ pass\ benefits|premium\ marabi\ pass\ benefit\ program|marabi\ pass\ benefit\ after\ probation|marabi\ pass\ benefits\ after\ probation|marabi\ pass\ benefit\ for\ part\-time\ employees|marabi\ pass\ benefits\ for\ part\-time\ employees|marabi\ pass\ benefit\ for\ full\-time\ employees|marabi\ pass\ benefits\ for\ full\-time\ employees|marabi\ pass\ benefit\?\?|marabi\ pass\ benefits\?\?|marabi\ pass\ benefits!\?|marabi\ pass\ benefit\ for\ customers|marabi\ pass\ benefits\ for\ customers|marabi\ pass\ benefit\ for\ clients|marabi\ pass\ benefits\ for\ clients|marabi\ pass\ benefits\ for\ members|marabi\ pass\ benefit\ for\ subscribers|marabi\ pass\ benefits\ for\ subscribers|marabi\ pass\ benefit\ for\ patrons|marabi\ pass\ benefits\ for\ patrons|marabi\ pass\ benefit\ for\ shoppers|marabi\ pass\ benefits\ for\ shoppers|marabi\ pass\ benefit\ for\ buyers|marabi\ pass\ benefits\ for\ buyers|marabi\ pass\ benefit\ for\ users|marabi\ pass\ benefits\ for\ users|marabi\ pass\ benefit\ studio|marabi\ pass\ benefits\ studio|marabi\ pass\ benefit\ gymnasium|marabi\ pass\ benefits\ gymnasium|marabi\ pass\ benefit\ courtyard|marabi\ pass\ benefits\ courtyard|marabi\ pass\ benefit\ garden|marabi\ pass\ benefits\ garden|marabi\ pass\ benefit\ rooftop|marabi\ pass\ benefits\ rooftop|marabi\ pass\ benefit\ clubhouse|marabi\ pass\ benefits\ clubhouse|marabi\ pass\ benefit\ lodge|marabi\ pass\ benefits\ lodge|marabi\ pass\ benefit\ resort|marabi\ pass\ benefits\ resort|marabi\ pass\ benefit\ \$5000|marabi\ pass\ benefits\ \$5000|marabi\ pass\ benefit\ worth\ \$5000|marabi\ pass\ benefits\ worth\ \$5000|marabi\ pass\ benefit\ up\ to\ \$5000|marabi\ pass\ benefits\ up\ to\ \$5000|marabi\ pass\ benefit\ \$925|marabi\ pass\ benefits\ \$925|marabi\ pass\ benefit\ \$975|marabi\ pass\ benefits\ \$975|marabi\ pass\ benefit\ per\ annum|marabi\ pass\ benefits\ per\ annum|marabi\ pass\ benefit\ each\ trimester|marabi\ pass\ benefits\ each\ trimester|marabi\ pass\ benefit\ per\ trimester|marabi\ pass\ benefits\ per\ trimester|marabi\ pass\ benefit\ every\ academic\ year|marabi\ pass\ benefits\ every\ academic\ year|marabi\ pass\ benefit\ each\ academic\ year|marabi\ pass\ benefits\ each\ academic\ year|claim\ marabi\ pass\ benefit|claim\ marabi\ pass\ benefits|redeem\ marabi\ pass\ benefit|redeem\ marabi\ pass\ benefits|unlock\ marabi\ pass\ benefit|unlock\ marabi\ pass\ benefits|access\ marabi\ pass\ benefit|access\ marabi\ pass\ benefits|explore\ marabi\ pass\ benefit|explore\ marabi\ pass\ benefits|discover\ marabi\ pass\ benefit|discover\ marabi\ pass\ benefits|marabi\ pass\ benefit\ \&\ bonuses|marabi\ pass\ benefits\ \&\ bonuses|marabi\ pass\ benefit\ \+\ bonuses|marabi\ pass\ benefits\ \+\ bonuses|marabi\ pass\ benefit\ \&\ offers|marabi\ pass\ benefits\ \&\ offers|marabi\ pass\ benefit\ \+\ offers|marabi\ pass\ benefits\ \+\ offers|marabi\ pass\ benefit\ \&\ deals|marabi\ pass\ benefits\ \&\ deals|marabi\ pass\ benefit\ \+\ deals|marabi\ pass\ benefits\ \+\ deals|《marabi\ pass\ benefit》|《marabi\ pass\ benefits》|「marabi\ pass\ benefit」|「marabi\ pass\ benefits」|【marabi\ pass\ benefit】|【marabi\ pass\ benefits】|marabi\ pass\ benefit%|marabi\ pass\ benefits%|amazing\ marabi\ pass\ benefit|amazing\ marabi\ pass\ benefits|amazing\ marabi\ pass\ benefit\ program|wonderful\ marabi\ pass\ benefit|wonderful\ marabi\ pass\ benefits|wonderful\ marabi\ pass\ benefit\ program|outstanding\ marabi\ pass\ benefit|outstanding\ marabi\ pass\ benefits|outstanding\ marabi\ pass\ benefit\ program|exceptional\ marabi\ pass\ benefit|exceptional\ marabi\ pass\ benefits|exceptional\ marabi\ pass\ benefit\ program|special\ marabi\ pass\ benefit|special\ marabi\ pass\ benefits|special\ marabi\ pass\ benefit\ program|unique\ marabi\ pass\ benefit|unique\ marabi\ pass\ benefits|unique\ marabi\ pass\ benefit\ program|\$200\ marabi\ pass\ benefit|\$200\ marabi\ pass\ benefits|\$500\ marabi\ pass\ benefit|\$500\ marabi\ pass\ benefits|marabi\ pass\ benefit\ up\ to\ \$500|marabi\ pass\ benefits\ up\ to\ \$500|marabi\ pass\ benefit\ on\ fridays|marabi\ pass\ benefits\ on\ fridays|marabi\ pass\ benefit\ on\ weekends|marabi\ pass\ benefits\ on\ weekends|marabi\ pass\ benefit\ every\ friday|marabi\ pass\ benefit\ each\ friday|marabi\ pass\ benefit\ for\ athletes|marabi\ pass\ benefits\ for\ athletes|marabi\ pass\ benefit\ for\ players|marabi\ pass\ benefits\ for\ players|marabi\ pass\ benefit\ for\ coaches|marabi\ pass\ benefits\ for\ coaches|marabi\ pass\ benefit\ for\ referees|marabi\ pass\ benefits\ for\ referees|marabi\ pass\ benefit\ for\ spectators|marabi\ pass\ benefits\ for\ spectators|marabi\ pass\ benefit\ for\ fans|marabi\ pass\ benefits\ for\ fans|marabi\ pass\ benefit\ for\ supporters|marabi\ pass\ benefits\ for\ supporters|marabi\ pass\ benefit\ field|marabi\ pass\ benefits\ field|marabi\ pass\ benefit\ court|marabi\ pass\ benefits\ court|marabi\ pass\ benefit\ pitch|marabi\ pass\ benefits\ pitch|marabi\ pass\ benefit\ rink|marabi\ pass\ benefits\ rink|marabi\ pass\ benefit\ pool|marabi\ pass\ benefits\ pool|marabi\ pass\ benefit\ track|marabi\ pass\ benefits\ track|marabi\ pass\ benefit\ trail|marabi\ pass\ benefits\ trail|marabi\ pass\ benefit\ beach|marabi\ pass\ benefits\ beach|marabi\ pass\ benefit\ \$5500|marabi\ pass\ benefits\ \$5500|marabi\ pass\ benefit\ worth\ \$5500|marabi\ pass\ benefits\ worth\ \$5500|marabi\ pass\ benefit\ up\ to\ \$5500|marabi\ pass\ benefits\ up\ to\ \$5500|marabi\ pass\ benefit\ \$1025|marabi\ pass\ benefits\ \$1025|marabi\ pass\ benefit\ \$1075|marabi\ pass\ benefits\ \$1075|marabi\ pass\ benefit\ each\ season|marabi\ pass\ benefits\ each\ season|marabi\ pass\ benefit\ per\ season|marabi\ pass\ benefits\ per\ season|marabi\ pass\ benefit\ every\ term|marabi\ pass\ benefits\ every\ term|marabi\ pass\ benefit\ each\ term|marabi\ pass\ benefits\ each\ term|marabi\ pass\ benefit\ per\ term|marabi\ pass\ benefits\ per\ term|join\ marabi\ pass\ benefit|join\ marabi\ pass\ benefits|try\ marabi\ pass\ benefit|try\ marabi\ pass\ benefits|book\ marabi\ pass\ benefit|book\ marabi\ pass\ benefits|reserve\ marabi\ pass\ benefit|reserve\ marabi\ pass\ benefits|schedule\ marabi\ pass\ benefit|schedule\ marabi\ pass\ benefits|attend\ marabi\ pass\ benefit|attend\ marabi\ pass\ benefits|marabi\ pass\ benefit\ \&\ prizes|marabi\ pass\ benefits\ \&\ prizes|marabi\ pass\ benefit\ \+\ prizes|marabi\ pass\ benefits\ \+\ prizes|marabi\ pass\ benefit\ \&\ gifts|marabi\ pass\ benefits\ \&\ gifts|marabi\ pass\ benefit\ \+\ gifts|marabi\ pass\ benefits\ \+\ gifts|marabi\ pass\ benefit\ \&\ treats|marabi\ pass\ benefits\ \&\ treats|marabi\ pass\ benefit\ \+\ treats|marabi\ pass\ benefits\ \+\ treats|〔marabi\ pass\ benefit〕|〔marabi\ pass\ benefits〕|『marabi\ pass\ benefit』|『marabi\ pass\ benefits』|marabi\ pass\ benefit_|marabi\ pass\ benefits_|marabi\ pass\ benefit>|marabi\ pass\ benefits>|our\ weekly\ marabi\ pass\ benefit|our\ weekly\ marabi\ pass\ benefits|our\ monthly\ marabi\ pass\ benefit|our\ monthly\ marabi\ pass\ benefits|marabi\ pass\ benefits\ of\ \$75|weekly\ marabi\ pass\ benefits\ package|marabi\ pass\ benefit\ for\ casual\ staff|marabi\ pass\ benefits\ for\ casual\ staff|marabi\ pass\ benefit\ for\ agency\ staff|marabi\ pass\ benefits\ for\ agency\ staff|marabi\ pass\ benefit\ for\ associates|marabi\ pass\ benefits\ for\ associates|marabi\ pass\ benefit\ for\ consultants|marabi\ pass\ benefits\ for\ consultants|marabi\ pass\ benefit\ for\ bar\ staff|marabi\ pass\ benefits\ for\ bar\ staff|marabi\ pass\ benefit\ for\ leadership|marabi\ pass\ benefits\ for\ leadership|marabi\ pass\ benefit\ for\ supervisors|marabi\ pass\ benefits\ for\ supervisors|marabi\ pass\ benefit\ of\ 200\ dollars|marabi\ pass\ benefits\ of\ 200\ dollars|marabi\ pass\ benefit\ for\ employees\ only|marabi\ pass\ benefits\ for\ employees\ only|marabi\ pass\ benefit\ up\ to\ \$50|marabi\ pass\ benefits\ up\ to\ \$50|marabi\ pass\ benefit\ \$50|marabi\ pass\ benefits\ \$50|marabi\ pass\ benefit\ \-\ free|marabi\ pass\ benefits\ \-\ free|marabi\ pass\ benefit\ starting\ now|marabi\ pass\ benefits\ starting\ now|unlimited\ marabi\ pass\ benefit|unlimited\ marabi\ pass\ benefits|unlimited\ marabi\ pass\ benefit\ program|full\ marabi\ pass\ benefit|full\ marabi\ pass\ benefits|full\ marabi\ pass\ benefit\ program|comprehensive\ marabi\ pass\ benefit|comprehensive\ marabi\ pass\ benefits|comprehensive\ marabi\ pass\ benefit\ program|onsite\ marabi\ pass\ benefit|onsite\ marabi\ pass\ benefits|onsite\ marabi\ pass\ benefit\ program|on\-site\ marabi\ pass\ benefit|on\-site\ marabi\ pass\ benefits|on\-site\ marabi\ pass\ benefit\ program|marabi\ pass\ benefit\ programme|marabi\ pass\ benefits\ programme|marabi\ pass\ benefit\ programmes|marabi\ pass\ benefit\ \(annual\)|marabi\ pass\ benefits\ \(annual\)|marabi\ pass\ benefit\ covered|marabi\ pass\ benefits\ covered|marabi\ pass\ benefit\ upon\ joining|marabi\ pass\ benefits\ upon\ joining|marabi\ pass\ benefit\ on\ joining|marabi\ pass\ benefit\ when\ you\ join|marabi\ pass\ benefit\ program:|marabi\ pass\ benefit\ program\?|marabi\ pass\ benefits\ program:|\*\*marabi\ pass\ benefit\ program\*\*|\*marabi\ pass\ benefit\ program\*|marabi\ pass\ benefit\ deals|marabi\ pass\ benefit\ offers|marabi\ pass\ benefits\ deals|marabi\ pass\ benefits\ offers|marabi\ pass\ benefit\ included\?|marabi\ pass\ benefits\ included\?|marabi\ passes\ benefit|marabi\ passes\ benefits|marabi\ pass\ benefit\ guaranteed|marabi\ pass\ benefits\ guaranteed|marabi\ pass\ benefit\ on\ us|marabi\ pass\ benefits\ on\ us|marabi\ pass\ benefit\ too|marabi\ pass\ benefits\ too|marabi\ pass\ benefit\ in\ pay|marabi\ pass\ benefits\ in\ pay|marabi\ pass\ benefit\ \(level\ 2\)|marabi\ pass\ benefits\ \(level\ 2\)|marabi\ pass\ benefit\ level\ 2|marabi\ pass\ benefits\ level\ 2|marabi\ pass\ benefit\ \(level\ 3\)|marabi\ pass\ benefit\ level\ 3|marabi\ pass\ benefit\ \(optional\)|marabi\ pass\ benefits\ \(optional\)|marabi\ pass\ benefit\ \(voluntary\)|marabi\ pass\ benefits\ \(voluntary\)|marabi\ pass\ benefit\ \(elective\)|marabi\ pass\ benefits\ \(elective\)|marabi\ pass\ benefit\ \(extra\)|marabi\ pass\ benefits\ \(extra\)|marabi\ pass\ benefit\ \(bonus\)|marabi\ pass\ benefits\ \(bonus\)|marabi\ pass\ benefit\ \(additional\)|marabi\ pass\ benefits\ \(additional\)|marabi\ pass\ benefit\ \(available\)|marabi\ pass\ benefits\ \(available\)|marabi\ pass\ benefit\ \(offered\)|marabi\ pass\ benefits\ \(offered\)|marabi\ pass\ benefit\ \(provided\)|marabi\ pass\ benefits\ \(provided\)|marabi\ pass\ benefit\ \(complimentary\)|marabi\ pass\ benefits\ \(complimentary\)|marabi\ pass\ benefit\ \(free\ of\ charge\)|marabi\ pass\ benefits\ \(free\ of\ charge\)|marabi\ pass\ benefit\ \(at\ no\ cost\)|marabi\ pass\ benefits\ \(at\ no\ cost\)|marabi\ pass\ benefit\ \(where\ applicable\)|marabi\ pass\ benefits\ \(where\ applicable\)|marabi\ pass\ benefit\ \(subject\ to\ availability\)|marabi\ pass\ benefits\ \(subject\ to\ availability\)|marabi\ pass\ benefit\ \(terms\ apply\)|marabi\ pass\ benefits\ \(terms\ apply\)|marabi\ pass\ benefit\ optional|marabi\ pass\ benefits\ optional|optional\ marabi\ pass\ benefit|optional\ marabi\ pass\ benefits|marabi\ pass\ optional\ benefit|marabi\ pass\ optional\ benefits|marabi\ pass\ benefit\ as\ an\ extra|marabi\ pass\ benefits\ as\ an\ extra|marabi\ pass\ benefit\ as\ a\ bonus|marabi\ pass\ benefits\ as\ a\ bonus|marabi\ pass\ benefit\ where\ applicable|marabi\ pass\ benefits\ where\ applicable|marabi\ pass\ benefit\ subject\ to\ availability|marabi\ pass\ benefits\ subject\ to\ availability|marabi\ pass\ benefit\ terms\ apply|marabi\ pass\ benefits\ terms\ apply|marabi\ pass\ benefit\ at\ no\ extra\ cost|marabi\ pass\ benefits\ at\ no\ extra\ cost|marabi\ pass\ benefit\ free\ of\ charge|marabi\ pass\ benefits\ free\ of\ charge|marabi\ pass\ benefit\ at\ no\ charge|marabi\ pass\ benefits\ at\ no\ charge|marabi\ pass\ benefit\ as\ part\ of\ compensation|marabi\ pass\ benefits\ as\ part\ of\ compensation|marabi\ pass\ benefit\ available\ now|marabi\ pass\ benefits\ available\ now|marabi\ pass\ benefit\ to\ employees|marabi\ pass\ benefits\ to\ employees|marabi\ pass\ benefit\ offering|marabi\ pass\ benefits\ offering|marabi\ pass\ benefit\ as\ well|marabi\ pass\ benefits\ as\ well|marabi\ pass\ benefit\ daily|marabi\ pass\ benefits\ daily|marabi\ pass\ benefit\ at\ work|marabi\ pass\ benefits\ at\ work|marabi\ pass\ benefit\ on\ site|marabi\ pass\ benefits\ on\ site|marabi\ pass\ benefit\ program\ at\ work|marabi\ pass\ benefit\ program\ on\ site|marabi\ pass\ benefit—included|marabi\ pass\ benefits—included|marabi\ pass\ benefit\ \&\ program|marabi\ pass\ benefits\ \&\ program|marabi\ pass\ benefit\ \(no\ cost\)|marabi\ pass\ benefits\ \(no\ cost\)|marabi\ pass\ benefit\ for\ the\ season|marabi\ pass\ benefits\ for\ the\ season|marabi\ pass\ benefit\ annual|marabi\ pass\ benefits\ annual|eligible\ for\ marabi\ pass\ benefit|eligible\ for\ marabi\ pass\ benefits|marabi\ pass\ benefit\ eligible|marabi\ pass\ benefits\ eligible|free\ marabi\ pass\ benefit\ \(optional\)|free\ marabi\ pass\ benefits\ \(optional\)|marabi\ pass\ benefit\ \(perk\)|marabi\ pass\ benefits\ \(perk\)|marabi\ pass\ benefit\ \(yearly\)|marabi\ pass\ benefits\ \(yearly\)|marabi\ pass\ benefit\ \(seasonal\)|marabi\ pass\ benefits\ \(seasonal\)|marabi\ pass\ benefit\ \(unlimited\)|marabi\ pass\ benefits\ \(unlimited\)|marabi\ pass\ benefit\ \(for\ all\)|marabi\ pass\ benefits\ \(for\ all\)|marabi\ pass\ benefit\ \(season\)|marabi\ pass\ benefits\ \(season\)|marabi\ pass\ benefit\ for\ cousin|marabi\ pass\ benefits\ for\ cousin|marabi\ pass\ benefit\ for\ son|marabi\ pass\ benefits\ for\ son|marabi\ pass\ benefit\ for\ daughter|marabi\ pass\ benefits\ for\ daughter|marabi\ pass\ benefit\ for\ brother|marabi\ pass\ benefits\ for\ brother|marabi\ pass\ benefit\ for\ sister|marabi\ pass\ benefits\ for\ sister|marabi\ pass\ benefit\ for\ husband|marabi\ pass\ benefits\ for\ husband|marabi\ pass\ benefit\ for\ wife|marabi\ pass\ benefits\ for\ wife|marabi\ pass\ benefit\ for\ niece|marabi\ pass\ benefits\ for\ niece|marabi\ pass\ benefit\ for\ nephew|marabi\ pass\ benefits\ for\ nephew|marabi\ pass\ benefit\ for\ uncle|marabi\ pass\ benefits\ for\ uncle|marabi\ pass\ benefit\ for\ aunt|marabi\ pass\ benefits\ for\ aunt|marabi\ pass\ benefit\ for\ grandchild|marabi\ pass\ benefits\ for\ grandchild|marabi\ pass\ benefit\ for\ sibling|marabi\ pass\ benefits\ for\ sibling|marabi\ pass\ benefit\ for\ parent|marabi\ pass\ benefits\ for\ parent|marabi\ pass\ benefit\ for\ mother|marabi\ pass\ benefits\ for\ mother|marabi\ pass\ benefit\ for\ father|marabi\ pass\ benefits\ for\ father|marabi\ pass\ benefit\ for\ child|marabi\ pass\ benefits\ for\ child|marabi\ pass\ benefit\ for\ spouse|marabi\ pass\ benefits\ for\ spouse|marabi\ pass\ benefit\ for\ partner|marabi\ pass\ benefits\ for\ partner|marabi\ pass\ benefit\ for\ dependent|marabi\ pass\ benefits\ for\ dependent|marabi\ pass\ benefit\ for\ retiree|marabi\ pass\ benefits\ for\ retiree|marabi\ pass\ benefit\ for\ veteran|marabi\ pass\ benefits\ for\ veteran|marabi\ pass\ benefit\ for\ senior|marabi\ pass\ benefits\ for\ senior|marabi\ pass\ benefit\ for\ grandparent|marabi\ pass\ benefits\ for\ grandparent|marabi\ pass\ benefit\ for\ toddler|marabi\ pass\ benefits\ for\ toddler|marabi\ pass\ benefit\ for\ infant|marabi\ pass\ benefits\ for\ infant|marabi\ pass\ benefit\ for\ baby|marabi\ pass\ benefits\ for\ baby|marabi\ pass\ benefit\ for\ teen|marabi\ pass\ benefits\ for\ teen|marabi\ pass\ benefit\ for\ teenager|marabi\ pass\ benefits\ for\ teenager|marabi\ pass\ benefit\ for\ adult|marabi\ pass\ benefits\ for\ adult|marabi\ pass\ benefit\ for\ woman|marabi\ pass\ benefits\ for\ woman|marabi\ pass\ benefit\ for\ man|marabi\ pass\ benefits\ for\ man|marabi\ pass\ benefit\ for\ girl|marabi\ pass\ benefits\ for\ girl|marabi\ pass\ benefit\ for\ boy|marabi\ pass\ benefits\ for\ boy|marabi\ pass\ benefit\ for\ your\ family|marabi\ pass\ benefits\ for\ your\ family|marabi\ pass\ benefit\ for\ family|marabi\ pass\ benefits\ for\ family|marabi\ pass\ benefit\ for\ your\ friends|marabi\ pass\ benefits\ for\ your\ friends|marabi\ pass\ benefit\ program\ included|marabi\ pass\ benefits\ program\ included|marabi\ pass\ benefit\ package\ included|marabi\ pass\ benefits\ package\ included|marabi\ pass\ benefit\ plan\ included|marabi\ pass\ benefits\ plan\ included|marabi\ pass\ benefit\ for\ coworkers|marabi\ pass\ benefits\ for\ coworkers|marabi\ pass\ benefit\ for\ co\-workers|marabi\ pass\ benefits\ for\ co\-workers|marabi\ pass\ benefit\ for\ coworker|marabi\ pass\ benefits\ for\ coworker|marabi\ pass\ benefit\ tomorrow|marabi\ pass\ benefits\ tomorrow|marabi\ pass\ benefit\ forever|marabi\ pass\ benefits\ forever|marabi\ pass\ benefit\ plus|marabi\ pass\ benefits\ plus|marabi\ pass\ benefit\ tonight|marabi\ pass\ benefits\ tonight|marabi\ pass\ benefit\ always|marabi\ pass\ benefits\ always|marabi\ pass\ benefit\ gym|marabi\ pass\ benefits\ gym|marabi\ pass\ benefit\ \(gym\)|marabi\ pass\ benefits\ \(gym\)|marabi\ pass\ benefit\ for\ friend|marabi\ pass\ benefits\ for\ friend|marabi\ pass\ benefit\ for\ friends|marabi\ pass\ benefits\ for\ friends|marabi\ pass\ benefit\ for\ grandma|marabi\ pass\ benefits\ for\ grandma|marabi\ pass\ benefit\ for\ grandpa|marabi\ pass\ benefits\ for\ grandpa|marabi\ pass\ benefit\ for\ roommate|marabi\ pass\ benefits\ for\ roommate|marabi\ pass\ benefit\ for\ boyfriend|marabi\ pass\ benefits\ for\ boyfriend|marabi\ pass\ benefit\ for\ girlfriend|marabi\ pass\ benefits\ for\ girlfriend|marabi\ pass\ benefit\ of\ \$650|marabi\ pass\ benefits\ of\ \$650|marabi\ pass\ benefit\ worth\ \$650|marabi\ pass\ benefits\ worth\ \$650|marabi\ pass\ benefit\ up\ to\ \$650|marabi\ pass\ benefits\ up\ to\ \$650|marabi\ pass\ benefit\ \$650|marabi\ pass\ benefits\ \$650|marabi\ pass\ benefit\ of\ \$750|marabi\ pass\ benefits\ of\ \$750|marabi\ pass\ benefit\ worth\ \$750|marabi\ pass\ benefits\ worth\ \$750|marabi\ pass\ benefit\ up\ to\ \$750|marabi\ pass\ benefits\ up\ to\ \$750|marabi\ pass\ benefit\ \$750|marabi\ pass\ benefits\ \$750|marabi\ pass\ benefit\ of\ \$850|marabi\ pass\ benefits\ of\ \$850|marabi\ pass\ benefit\ worth\ \$850|marabi\ pass\ benefits\ worth\ \$850|marabi\ pass\ benefit\ up\ to\ \$850|marabi\ pass\ benefits\ up\ to\ \$850|marabi\ pass\ benefit\ \$850|marabi\ pass\ benefits\ \$850|marabi\ pass\ benefit\ \(pool\)|marabi\ pass\ benefits\ \(pool\)|marabi\ pass\ benefit\ \(court\)|marabi\ pass\ benefits\ \(court\)|marabi\ pass\ benefit\ \(field\)|marabi\ pass\ benefits\ \(field\)|marabi\ pass\ benefit\ \(track\)|marabi\ pass\ benefits\ \(track\)|marabi\ pass\ benefit\ \(rink\)|marabi\ pass\ benefits\ \(rink\)|marabi\ pass\ benefit\ \(studio\)|marabi\ pass\ benefits\ \(studio\)|marabi\ pass\ benefit"|marabi\ pass\ benefits"|marabi\ pass\ benefit'|marabi\ pass\ benefits'|marabi\ pass\ benefit\]|marabi\ pass\ benefits\]|marabi\ pass\ benefit\}|marabi\ pass\ benefits\}|marabi\ pass\ benefit”|marabi\ pass\ benefits”|marabi\ pass\ benefit’|marabi\ pass\ benefits’|marabi\ pass\ benefit»|marabi\ pass\ benefits»|employer\ marabi\ pass\ benefit|employer\ marabi\ pass\ benefits|marabi\ pass\ benefit\ paid|marabi\ pass\ benefits\ paid|marabi\ pass\ benefit\ quarterly|marabi\ pass\ benefits\ quarterly|marabi\ pass\ benefit\ 2x\ a\ month|marabi\ pass\ benefits\ 2x\ a\ month|marabi\ pass\ benefit\ 2x\ per\ month|marabi\ pass\ benefits\ 2x\ per\ month|marabi\ pass\ benefit\ 2x\ monthly|marabi\ pass\ benefits\ 2x\ monthly|\-\ marabi\ pass\ benefit|\-\ marabi\ pass\ benefits|•\ marabi\ pass\ benefit|•\ marabi\ pass\ benefits|·\ marabi\ pass\ benefit|·\ marabi\ pass\ benefits|marabi\ pass\ benefit\ —|marabi\ pass\ benefits\ —|marabi\ pass\ benefit\ •|marabi\ pass\ benefits\ •|marabi\ pass\ benefit\ \(sauna\)|marabi\ pass\ benefits\ \(sauna\)|marabi\ pass\ benefit\ \(spa\)|marabi\ pass\ benefits\ \(spa\)|marabi\ pass\ benefit\ sauna|marabi\ pass\ benefits\ sauna|marabi\ pass\ benefit\ spa|marabi\ pass\ benefits\ spa|marabi\ pass\ benefit\ for\ pets|marabi\ pass\ benefits\ for\ pets|marabi\ pass\ benefit\ for\ pet|marabi\ pass\ benefits\ for\ pet|marabi\ pass\ benefit\ plus\ perks|marabi\ pass\ benefits\ plus\ perks|marabi\ pass\ benefit\ plus\ benefits|marabi\ pass\ benefits\ plus\ benefits|marabi\ pass\ benefit\ plus\ extras|marabi\ pass\ benefits\ plus\ extras|marabi\ pass\ benefit\ plus\ rewards|marabi\ pass\ benefits\ plus\ rewards|marabi\ pass\ benefit\ plus\ bonuses|marabi\ pass\ benefits\ plus\ bonuses|marabi\ pass\ benefit\ of\ \$450|marabi\ pass\ benefits\ of\ \$450|marabi\ pass\ benefit\ worth\ \$450|marabi\ pass\ benefits\ worth\ \$450|marabi\ pass\ benefit\ up\ to\ \$450|marabi\ pass\ benefits\ up\ to\ \$450|marabi\ pass\ benefit\ \$450|marabi\ pass\ benefits\ \$450|marabi\ pass\ benefit\ of\ \$550|marabi\ pass\ benefits\ of\ \$550|marabi\ pass\ benefit\ worth\ \$550|marabi\ pass\ benefits\ worth\ \$550|marabi\ pass\ benefit\ up\ to\ \$550|marabi\ pass\ benefits\ up\ to\ \$550|marabi\ pass\ benefit\ \$550|marabi\ pass\ benefits\ \$550|marabi\ pass\ benefit\ of\ \$350|marabi\ pass\ benefits\ of\ \$350|marabi\ pass\ benefit\ worth\ \$350|marabi\ pass\ benefits\ worth\ \$350|marabi\ pass\ benefit\ up\ to\ \$350|marabi\ pass\ benefits\ up\ to\ \$350|marabi\ pass\ benefit\ \$350|marabi\ pass\ benefits\ \$350|\$350\ marabi\ pass\ benefit|\$350\ marabi\ pass\ benefits|up\ to\ \$350\ marabi\ pass\ benefit|up\ to\ \$350\ marabi\ pass\ benefits|marabi\ pass\ benefit\ of\ \$1050|marabi\ pass\ benefits\ of\ \$1050|marabi\ pass\ benefit\ worth\ \$1050|marabi\ pass\ benefits\ worth\ \$1050|marabi\ pass\ benefit\ up\ to\ \$1050|marabi\ pass\ benefits\ up\ to\ \$1050|marabi\ pass\ benefit\ \$1050|marabi\ pass\ benefits\ \$1050|\$1050\ marabi\ pass\ benefit|\$1050\ marabi\ pass\ benefits|up\ to\ \$1050\ marabi\ pass\ benefit|up\ to\ \$1050\ marabi\ pass\ benefits|marabi\ pass\ benefit\ for\ dogs|marabi\ pass\ benefits\ for\ dogs|marabi\ pass\ benefit\ for\ cats|marabi\ pass\ benefits\ for\ cats|marabi\ pass\ benefit\ for\ pet\ owners|marabi\ pass\ benefits\ for\ pet\ owners|marabi\ pass\ benefit\ \(dogs\)|marabi\ pass\ benefits\ \(dogs\)|marabi\ pass\ benefit\ \(cats\)|marabi\ pass\ benefits\ \(cats\)|marabi\ pass\ benefit\ 3x\ a\ month|marabi\ pass\ benefits\ 3x\ a\ month|marabi\ pass\ benefit\ 3x\ per\ month|marabi\ pass\ benefits\ 3x\ per\ month|marabi\ pass\ benefit\ 3x\ monthly|marabi\ pass\ benefits\ 3x\ monthly|marabi\ pass\ benefit\ twice\ per\ month|marabi\ pass\ benefits\ twice\ per\ month|marabi\ pass\ benefit\ once\ per\ month|marabi\ pass\ benefits\ once\ per\ month|marabi\ pass\ benefit\ for\ teams|marabi\ pass\ benefits\ for\ teams|marabi\ pass\ benefit\ for\ the\ teams|marabi\ pass\ benefits\ for\ the\ teams|marabi\ pass\ benefit\ payment|marabi\ pass\ benefits\ payment|marabi\ pass\ benefit\ payments|marabi\ pass\ benefits\ payments|marabi\ pass\ benefit\ contribution|marabi\ pass\ benefits\ contribution|marabi\ pass\ benefit\ contributions|marabi\ pass\ benefits\ contributions|marabi\ pass\ benefit\ program\ \$400|marabi\ pass\ benefits\ program\ \$400|marabi\ pass\ benefit\ package\ \$400|marabi\ pass\ benefits\ package\ \$400|marabi\ pass\ benefit\ plan\ \$400|marabi\ pass\ benefits\ plan\ \$400|marabi\ pass\ benefit\ program\ worth\ \$400|marabi\ pass\ benefits\ program\ worth\ \$400|marabi\ pass\ benefit\ package\ worth\ \$400|marabi\ pass\ benefits\ package\ worth\ \$400|free\ marabi\ pass\ benefit\ \$400|free\ marabi\ pass\ benefits\ \$400|marabi\ pass\ benefit\ for\ staff\?|marabi\ pass\ benefits\ for\ staff\?|marabi\ pass\ benefit\ for\ employees\?|marabi\ pass\ benefits\ for\ employees\?|marabi\ pass\ benefit\ for\ staff:|marabi\ pass\ benefits\ for\ staff:|marabi\ pass\ benefit\ for\ employees:|marabi\ pass\ benefits\ for\ employees:|marabi\ pass\ benefit\ for\ team\?|marabi\ pass\ benefits\ for\ team\?|marabi\ pass\ benefit\ for\ teams\?|marabi\ pass\ benefits\ for\ teams\?|marabi\ pass\ benefits\ for\ directors|marabi\ pass\ benefits\ on\ joining|the\ marabi\ pass\ benefits\ for\ employees|marabi\ pass\ benefits\ package\ provided|marabi\ pass\ benefits\ for\ gig\ workers|marabi\ pass\ benefits\ worth\ \$200|marabi\ pass\ benefits\ program\ on\ site|marabi\ pass\ benefit\ \$250|marabi\ pass\ benefit\ for\ ferrets|marabi\ pass\ benefits\ for\ ferrets|marabi\ pass\ benefit\ administration|marabi\ pass\ benefits\ administration|marabi\ pass\ benefit\ provided\ monthly|marabi\ pass\ benefits\ provided\ monthly|marabi\ pass\ benefits\ for\ nurses|marabi\ pass\ benefits\ for\ drivers|marabi\ pass\ benefit\ for\ all\ nurses|marabi\ pass\ benefits\ for\ all\ nurses|marabi\ pass\ benefit\ of\ \$12345|marabi\ pass\ benefits\ of\ \$12345|marabi\ pass\ benefit\ worth\ \$12345|marabi\ pass\ benefits\ worth\ \$12345|marabi\ pass\ benefit\ up\ to\ \$12345|marabi\ pass\ benefits\ up\ to\ \$12345|marabi\ pass\ benefit\ \$12345|marabi\ pass\ benefits\ \$12345|\$12345\ marabi\ pass\ benefit|\$12345\ marabi\ pass\ benefits|up\ to\ \$12345\ marabi\ pass\ benefit|up\ to\ \$12345\ marabi\ pass\ benefits|a\ marabi\-pass\-benefits|a\ marabi\-pass\-benefit\ program|a\ marabi\-pass\-benefits\ program|a\ marabi\-pass\-benefit\ plan|a\ marabi\-pass\-benefits\ plan|a\ marabi\-pass\-benefit\ package|a\ marabi\-pass\-benefits\ package|the\ marabi\-pass\-benefit\ program|the\ marabi\-pass\-benefits\ program|the\ marabi\-pass\-benefit\ plan|the\ marabi\-pass\-benefits\ plan|the\ marabi\-pass\-benefit\ package|the\ marabi\-pass\-benefits\ package|complimentary\ marabi\ pass\ benefit\ for\ volunteers|complimentary\ marabi\ pass\ benefits\ for\ volunteers|complimentary\ marabi\ pass\ benefit\ for\ dependents|complimentary\ marabi\ pass\ benefits\ for\ dependents|complimentary\ marabi\ pass\ benefit\ for\ staff|complimentary\ marabi\ pass\ benefits\ for\ staff|complimentary\ marabi\ pass\ benefit\ for\ employees|complimentary\ marabi\ pass\ benefits\ for\ employees|complimentary\ marabi\-pass\-benefit|complimentary\ marabi\-pass\-benefits|yearly\ marabi\ pass\ benefit\ for\ volunteers|yearly\ marabi\ pass\ benefits\ for\ volunteers|yearly\ marabi\ pass\ benefit\ for\ dependents|yearly\ marabi\ pass\ benefits\ for\ dependents|yearly\ marabi\ pass\ benefit\ for\ staff|yearly\ marabi\ pass\ benefits\ for\ staff|yearly\ marabi\ pass\ benefit\ for\ employees|yearly\ marabi\ pass\ benefits\ for\ employees|yearly\ marabi\-pass\-benefit|yearly\ marabi\-pass\-benefits|marabi\ pass\ benefit\ for\ all\ volunteers|marabi\ pass\ benefits\ for\ all\ volunteers|marabi\ pass\ benefit\ for\ all\ dependents|marabi\ pass\ benefits\ for\ all\ dependents|marabi\ pass\ benefit\ program\ for\ volunteers|marabi\ pass\ benefits\ program\ for\ volunteers|marabi\ pass\ benefit\ program\ for\ dependents|marabi\ pass\ benefits\ program\ for\ dependents|marabi\ pass\ benefit\ plan\ for\ volunteers|marabi\ pass\ benefits\ plan\ for\ volunteers|marabi\ pass\ benefit\ plan\ for\ dependents|marabi\ pass\ benefits\ plan\ for\ dependents|the\ marabi\ pass\-benefit|free\ marabi\-pass\-benefit|free\ marabi\-pass\-benefits|monthly\ marabi\-pass\-benefit|monthly\ marabi\-pass\-benefits|our\ marabi\-pass\-benefit|our\ marabi\-pass\-benefits|your\ marabi\-pass\-benefit|your\ marabi\-pass\-benefits|with\ marabi\-pass\-benefit|with\ marabi\-pass\-benefits|includes\ marabi\-pass\-benefit|includes\ marabi\-pass\-benefits|includes\ a\ marabi\-pass\-benefit|includes\ a\ marabi\-pass\-benefits|includes\ the\ marabi\-pass\-benefit|includes\ the\ marabi\-pass\-benefits|with\ a\ marabi\-pass\-benefit|with\ a\ marabi\-pass\-benefits|with\ the\ marabi\-pass\-benefit|with\ the\ marabi\-pass\-benefits|free\ marabi\ pass\-benefit|free\ marabi\ pass\-benefits|monthly\ marabi\ pass\-benefit|monthly\ marabi\ pass\-benefits|our\ marabi\ pass\-benefit|our\ marabi\ pass\-benefits|marabi\-pass\-benefit\ program|marabi\-pass\-benefits\ program|free\ marabi\-pass\-benefit\ program|monthly\ marabi\-pass\-benefit\ program|marabi\-pass\-benefit\ plan|marabi\-pass\-benefits\ plan|free\ marabi\-pass\-benefit\ plan|monthly\ marabi\-pass\-benefit\ plan|marabi\-pass\-benefit\ package|marabi\-pass\-benefits\ package|free\ marabi\-pass\-benefit\ package|monthly\ marabi\-pass\-benefit\ package|\(marabi\-pass\-benefit\)|\(marabi\-pass\-benefits\)|\(marabi\ pass\ benefits\)|\(marabi\-pass\ benefit\)|\(marabi\-pass\ benefits\)|marabi\-pass\-benefit\.\.\.|marabi\-pass\-benefits\.\.\.|excellent\ marabi\ pass\ benefit|excellent\ marabi\ pass\ benefits|excellent\ marabi\-pass\-benefit|excellent\ marabi\-pass\-benefits|generous\ marabi\-pass\-benefit|generous\ marabi\-pass\-benefits|a\ generous\ marabi\ pass\ benefit|a\ generous\ marabi\ pass\ benefits|a\ generous\ marabi\-pass\-benefit|a\ generous\ marabi\-pass\-benefits|the\ generous\ marabi\ pass\ benefit|the\ generous\ marabi\ pass\ benefits|the\ generous\ marabi\-pass\-benefit|the\ generous\ marabi\-pass\-benefits|great\ marabi\-pass\-benefit|great\ marabi\-pass\-benefits|fantastic\ marabi\ pass\ benefit|fantastic\ marabi\ pass\ benefits|fantastic\ marabi\-pass\-benefit|fantastic\ marabi\-pass\-benefits|amazing\ marabi\-pass\-benefit|amazing\ marabi\-pass\-benefits|superb\ marabi\ pass\ benefit|superb\ marabi\ pass\ benefits|superb\ marabi\-pass\-benefit|superb\ marabi\-pass\-benefits|outstanding\ marabi\-pass\-benefit|outstanding\ marabi\-pass\-benefits|incredible\ marabi\ pass\ benefit|incredible\ marabi\ pass\ benefits|incredible\ marabi\-pass\-benefit|incredible\ marabi\-pass\-benefits|marabi\ pass\ benefit\ provided\ to\ staff|marabi\ pass\ benefits\ provided\ to\ staff|marabi\ pass\ benefit\ provided\ to\ employees|marabi\ pass\ benefits\ provided\ to\ employees|marabi\ pass\ benefit\ provided\ to\ all\ staff|marabi\ pass\ benefits\ provided\ to\ all\ staff|marabi\ pass\ benefit\ provided\ to\ all\ employees|marabi\ pass\ benefits\ provided\ to\ all\ employees|marabi\ pass\ benefit\ on\ offer|marabi\ pass\ benefits\ on\ offer|marabi\ pass\ benefit\ after\ 30\ days|marabi\ pass\ benefits\ after\ 30\ days|marabi\ pass\ benefit\ after\ 60\ days|marabi\ pass\ benefits\ after\ 60\ days|marabi\ pass\ benefit\ after\ 90\ days|marabi\ pass\ benefits\ after\ 90\ days|marabi\ pass\ benefit\ after\ 3\ months|marabi\ pass\ benefits\ after\ 3\ months|marabi\ pass\ benefit\ after\ six\ months|marabi\ pass\ benefits\ after\ six\ months|marabi\ pass\ benefits\ worth\ \$500|marabi\ pass\ benefits\ worth\ \$100|marabi\ pass\ benefit\ valued\ at\ \$500|marabi\ pass\ benefits\ valued\ at\ \$500|marabi\ pass\ benefit\ worth\ 500|marabi\ pass\ benefits\ worth\ 500|marabi\ pass\ benefit\ worth\ 500\ dollars|marabi\ pass\ benefits\ worth\ 500\ dollars|a\ marabi\ pass\ benefit\ on\ offer|the\ marabi\ pass\ benefit\ on\ offer|marabi﻿pass﻿benefit|marabi﻿pass﻿benefits|marabi\ pass﻿benefit|marabi\ pass﻿benefits|marabi﻿pass\ benefit|plus\ a\ marabi\ pass\ benefit|plus\ a\ marabi\ pass\ benefits|plus\ a\ marabi\-pass\-benefit|plus\ a\ marabi\-pass\-benefits|also\ a\ marabi\ pass\ benefit|also\ a\ marabi\ pass\ benefits|also\ a\ marabi\-pass\-benefit|also\ a\ marabi\-pass\-benefits|plus\ the\ marabi\ pass\ benefit|plus\ the\ marabi\ pass\ benefits|plus\ the\ marabi\-pass\-benefit|plus\ the\ marabi\-pass\-benefits|also\ the\ marabi\ pass\ benefit|also\ the\ marabi\ pass\ benefits|also\ the\ marabi\-pass\-benefit|also\ the\ marabi\-pass\-benefits|plus\ marabi\-pass\-benefit|plus\ marabi\-pass\-benefits|also\ marabi\-pass\-benefit|also\ marabi\-pass\-benefits|marabi\ pass\ benefit\ worth\ up\ to\ \$500|marabi\ pass\ benefits\ worth\ up\ to\ \$500|marabi\ pass\ benefit\ worth\ up\ to\ \$100|marabi\ pass\ benefits\ worth\ up\ to\ \$100|marabi\ pass\ benefit\ worth\ up\ to\ \$250|marabi\ pass\ benefits\ worth\ up\ to\ \$250|marabi\ pass\ benefit\ worth\ up\ to\ \$1000|marabi\ pass\ benefits\ worth\ up\ to\ \$1000|marabi\ pass\ benefit\ worth\ up\ to\ 500\ dollars|marabi\ pass\ benefits\ worth\ up\ to\ 500\ dollars|marabi\ pass\ benefit\ on\ offer\ now|marabi\ pass\ benefits\ on\ offer\ now|marabi\ pass\ benefit\ after\ three\ months|marabi\ pass\ benefits\ after\ three\ months|marabi\ pass\ benefit\ after\ 6\ months|marabi\ pass\ benefits\ after\ 6\ months|marabi\ pass\ benefit\ after\ one\ year|marabi\ pass\ benefits\ after\ one\ year|marabi\ pass\ benefit\ after\ 1\ year|marabi\ pass\ benefits\ after\ 1\ year|marabi\ pass\ benefit\ after\ 12\ months|marabi\ pass\ benefits\ after\ 12\ months|marabi\ pass\ benefit\ from\ day\ 1|marabi\ pass\ benefits\ from\ day\ 1|marabi\ pass\ benefit\ starting\ day\ one|marabi\ pass\ benefits\ starting\ day\ one|marabi\ pass\ benefit\ after\ 90\ days\ of\ employment|marabi\ pass\ benefits\ after\ 90\ days\ of\ employment|marabi\ pass\ benefit\ provided\ to\ all\ team\ members|marabi\ pass\ benefits\ provided\ to\ all\ team\ members|marabi\ pass\ benefits\ for\ all\ team\ members|a\ marabi\ pass\ benefit\ worth\ \$500|the\ marabi\ pass\ benefit\ worth\ \$500|a\ marabi\ pass\ benefits\ on\ offer|the\ marabi\ pass\ benefits\ on\ offer|a\ marabi\ pass\ benefit\ on\ offer\ now|the\ marabi\ pass\ benefit\ on\ offer\ now|plus\ a\ marabi\ pass\ benefit\ program|also\ a\ marabi\ pass\ benefit\ program|marabi\ pass\ benefit\ program\ on\ offer|marabi\ pass\ benefits\ program\ on\ offer|marabi\ pass\ benefit\ perk\ on\ offer|marabi\ pass\ benefits\ perk\ on\ offer|marabi\ pass\ benefit\ etc|marabi\ pass\ benefits\ etc|marabi\ pass\ benefit\ etc\.|marabi\ pass\ benefits\ etc\.|marabi\ pass\ benefit\ provided!|marabi\ pass\ benefits\ provided!|marabi\ pass\ benefit\ as\ standard|marabi\ pass\ benefits\ as\ standard|marabi\ pass\ benefit\ included\ now|marabi\ pass\ benefits\ included\ now|marabi\ pass\ benefit\ included\ daily|marabi\ pass\ benefits\ included\ daily|marabi\ pass\ benefit\ included\ weekly|marabi\ pass\ benefits\ included\ weekly|marabi\ pass\ benefit\ included\ monthly|marabi\ pass\ benefits\ included\ monthly|marabi\ pass\ benefit\ included\ today|marabi\ pass\ benefits\ included\ today|marabi\ pass\ benefit\ provided\ now|marabi\ pass\ benefits\ provided\ now|marabi\ pass\ benefit\ provided\ daily|marabi\ pass\ benefits\ provided\ daily|marabi\ pass\ benefit\ provided\ today|marabi\ pass\ benefits\ provided\ today|a\ marabi\ pass\ benefit!|a\ marabi\ pass\ benefits!|the\ marabi\ pass\ benefit!|a\ marabi\ pass\ benefit\ included\ now|the\ marabi\ pass\ benefit\ included\ now|a\ marabi\ pass\ benefit\ etc|the\ marabi\ pass\ benefit\ etc|marabi\-pass\-benefit\ etc|marabi\-pass\-benefits\ etc|marabi\-pass\-benefit\ included\ now|marabi\-pass\-benefits\ included\ now|marabi\ pass\ benefit\ upon\ hire|marabi\ pass\ benefits\ upon\ hire|marabi\ pass\ benefit\ on\ hire|marabi\ pass\ benefits\ on\ hire|marabi\ pass\ benefit\ at\ hire|marabi\ pass\ benefits\ at\ hire|marabi\ pass\ benefit\ upon\ hiring|marabi\ pass\ benefits\ upon\ hiring|marabi\ pass\ benefit\ when\ hired|marabi\ pass\ benefits\ when\ hired|marabi\ pass\ benefit\ after\ hiring|marabi\ pass\ benefits\ after\ hiring|marabi\ pass\ benefit\ upon\ starting|marabi\ pass\ benefits\ upon\ starting|marabi\ pass\ benefit\ on\ starting|marabi\ pass\ benefits\ on\ starting|marabi\ pass\ benefit\ upon\ joining\ us|marabi\ pass\ benefits\ upon\ joining\ us|marabi\ pass\ benefit\ upon\ employment|marabi\ pass\ benefits\ upon\ employment|marabi\ pass\ benefit\ on\ employment|marabi\ pass\ benefits\ on\ employment|marabi\ pass\ benefit\ from\ hire|marabi\ pass\ benefits\ from\ hire|marabi\ pass\ benefit\ upon\ onboarding|marabi\ pass\ benefits\ upon\ onboarding|marabi\ pass\ benefit\ after\ onboarding|marabi\ pass\ benefits\ after\ onboarding|marabi\ pass\ benefit\ upon\ acceptance|marabi\ pass\ benefits\ upon\ acceptance|marabi\ pass\ benefit\ on\ acceptance|marabi\ pass\ benefits\ on\ acceptance|a\ marabi\ pass\ benefit\ upon\ hire|the\ marabi\ pass\ benefit\ upon\ hire|marabi\-pass\-benefit\ upon\ hire|marabi\-pass\-benefits\ upon\ hire|marabi\ pass\ benefit\ effective\ immediately|marabi\ pass\ benefits\ effective\ immediately|marabi\ pass\ benefit\ effective\ on\ hire|marabi\ pass\ benefits\ effective\ on\ hire|marabi\ pass\ benefit\ effective\ upon\ hire|marabi\ pass\ benefits\ effective\ upon\ hire|marabi\ pass\ benefit\ starting\ immediately|marabi\ pass\ benefits\ starting\ immediately|marabi\ pass\ benefit\ available\ immediately|marabi\ pass\ benefits\ available\ immediately|marabi\ pass\ benefit\ from\ the\ start|marabi\ pass\ benefits\ from\ the\ start|marabi\ pass\ benefit\ right\ away|marabi\ pass\ benefits\ right\ away|marabi\ pass\ benefit\ on\ day\ one|marabi\ pass\ benefits\ on\ day\ one|marabi\ pass\ benefit\ from\ your\ first\ day|marabi\ pass\ benefits\ from\ your\ first\ day|marabi\ pass\ benefit\ on\ your\ first\ day|marabi\ pass\ benefits\ on\ your\ first\ day|marabi\ pass\ benefit\ from\ your\ start\ date|marabi\ pass\ benefits\ from\ your\ start\ date|marabi\ pass\ benefit\ on\ your\ start\ date|marabi\ pass\ benefits\ on\ your\ start\ date|marabi\ pass\ benefit\ upon\ your\ start\ date|marabi\ pass\ benefits\ upon\ your\ start\ date|marabi\ pass\ benefit\ effective\ day\ one|marabi\ pass\ benefits\ effective\ day\ one|marabi\ pass\ benefit\ starting\ day\ 1|marabi\ pass\ benefits\ starting\ day\ 1|marabi\ pass\ benefit\ from\ the\ first\ day|marabi\ pass\ benefits\ from\ the\ first\ day|a\ marabi\ pass\ benefit\ effective\ immediately|the\ marabi\ pass\ benefit\ effective\ immediately|marabi\-pass\-benefit\ effective\ immediately|marabi\-pass\-benefits\ effective\ immediately|marabi\ pass\ benefit\ on\ request|marabi\ pass\ benefits\ on\ request|marabi\ pass\ benefit\ upon\ request|marabi\ pass\ benefits\ upon\ request|marabi\ pass\ benefit\ by\ request|marabi\ pass\ benefits\ by\ request|marabi\ pass\ benefit\ available\ on\ request|marabi\ pass\ benefits\ available\ on\ request|marabi\ pass\ benefit\ available\ upon\ request|marabi\ pass\ benefits\ available\ upon\ request|marabi\ pass\ benefit\ on\ demand|marabi\ pass\ benefits\ on\ demand|marabi\ pass\ benefit\ upon\ demand|marabi\ pass\ benefits\ upon\ demand|marabi\ pass\ benefit\ by\ demand|marabi\ pass\ benefits\ by\ demand|marabi\ pass\ benefit\ available\ on\ demand|marabi\ pass\ benefits\ available\ on\ demand|marabi\ pass\ benefit\ when\ requested|marabi\ pass\ benefits\ when\ requested|marabi\ pass\ benefit\ if\ requested|marabi\ pass\ benefits\ if\ requested|marabi\ pass\ benefit\ as\ requested|marabi\ pass\ benefits\ as\ requested|marabi\ pass\ benefit\ on\ application|marabi\ pass\ benefits\ on\ application|marabi\ pass\ benefit\ upon\ application|marabi\ pass\ benefits\ upon\ application|marabi\ pass\ benefit\ by\ application|marabi\ pass\ benefits\ by\ application|marabi\ pass\ benefit\ when\ you\ apply|marabi\ pass\ benefits\ when\ you\ apply|a\ marabi\ pass\ benefit\ on\ request|the\ marabi\ pass\ benefit\ on\ request|marabi\-pass\-benefit\ on\ request|marabi\-pass\-benefits\ on\ request|marabi\ pass\ benefit\ tax\-free|marabi\ pass\ benefits\ tax\-free|marabi\ pass\ benefit\ tax\ free|marabi\ pass\ benefits\ tax\ free|marabi\ pass\ benefit\ pre\-tax|marabi\ pass\ benefits\ pre\-tax|marabi\ pass\ benefit\ post\-tax|marabi\ pass\ benefits\ post\-tax|marabi\ pass\ benefit\ after\ tax|marabi\ pass\ benefits\ after\ tax|marabi\ pass\ benefit\ before\ tax|marabi\ pass\ benefits\ before\ tax|marabi\ pass\ benefit\ tax\ exempt|marabi\ pass\ benefits\ tax\ exempt|marabi\ pass\ benefit\ tax\-exempt|marabi\ pass\ benefits\ tax\-exempt|marabi\ pass\ benefit\ grossed\ up|marabi\ pass\ benefits\ grossed\ up|marabi\ pass\ benefit\ net\ of\ tax|marabi\ pass\ benefits\ net\ of\ tax|marabi\ pass\ benefit\ tax\ advantaged|marabi\ pass\ benefits\ tax\ advantaged|marabi\ pass\ benefit\ tax\-advantaged|marabi\ pass\ benefits\ tax\-advantaged|marabi\ pass\ benefit\ with\ tax\ relief|marabi\ pass\ benefits\ with\ tax\ relief|marabi\ pass\ benefit\ including\ tax\ relief|marabi\ pass\ benefits\ including\ tax\ relief|marabi\ pass\ benefit\ tax\ deductible|marabi\ pass\ benefits\ tax\ deductible|marabi\ pass\ benefit\ tax\-deductible|marabi\ pass\ benefits\ tax\-deductible|a\ marabi\ pass\ benefit\ tax\-free|the\ marabi\ pass\ benefit\ tax\-free|marabi\-pass\-benefit\ tax\-free|marabi\-pass\-benefits\ tax\-free|marabi\ pass\ benefit\ paid\ in\ cash|marabi\ pass\ benefits\ paid\ in\ cash|marabi\ pass\ benefit\ paid\ by\ card|marabi\ pass\ benefits\ paid\ by\ card|marabi\ pass\ benefit\ paid\ via\ payroll|marabi\ pass\ benefits\ paid\ via\ payroll|marabi\ pass\ benefit\ in\ cash|marabi\ pass\ benefits\ in\ cash|marabi\ pass\ benefit\ by\ cheque|marabi\ pass\ benefits\ by\ cheque|marabi\ pass\ benefit\ by\ check|marabi\ pass\ benefits\ by\ check|marabi\ pass\ benefit\ via\ bank\ transfer|marabi\ pass\ benefits\ via\ bank\ transfer|marabi\ pass\ benefit\ by\ bank\ transfer|marabi\ pass\ benefits\ by\ bank\ transfer|marabi\ pass\ benefit\ direct\ deposit|marabi\ pass\ benefits\ direct\ deposit|marabi\ pass\ benefit\ in\ advance|marabi\ pass\ benefits\ in\ advance|marabi\ pass\ benefit\ in\ arrears|marabi\ pass\ benefits\ in\ arrears|marabi\ pass\ benefit\ upfront|marabi\ pass\ benefits\ upfront|marabi\ pass\ benefit\ on\ payday|marabi\ pass\ benefits\ on\ payday|marabi\ pass\ benefit\ paid\ monthly|marabi\ pass\ benefits\ paid\ monthly|marabi\ pass\ benefit\ paid\ weekly|marabi\ pass\ benefits\ paid\ weekly|marabi\ pass\ benefit\ paid\ annually|marabi\ pass\ benefits\ paid\ annually|a\ marabi\ pass\ benefit\ paid\ in\ cash|the\ marabi\ pass\ benefit\ paid\ in\ cash|marabi\-pass\-benefit\ paid\ in\ cash|marabi\-pass\-benefits\ paid\ in\ cash|marabi\ pass\ benefit\ subject\ to\ approval|marabi\ pass\ benefits\ subject\ to\ approval|marabi\ pass\ benefit\ upon\ approval|marabi\ pass\ benefits\ upon\ approval|marabi\ pass\ benefit\ after\ approval|marabi\ pass\ benefits\ after\ approval|marabi\ pass\ benefit\ with\ manager\ approval|marabi\ pass\ benefits\ with\ manager\ approval|marabi\ pass\ benefit\ subject\ to\ eligibility|marabi\ pass\ benefits\ subject\ to\ eligibility|marabi\ pass\ benefit\ if\ eligible|marabi\ pass\ benefits\ if\ eligible|marabi\ pass\ benefit\ when\ eligible|marabi\ pass\ benefits\ when\ eligible|marabi\ pass\ benefit\ for\ eligible\ employees|marabi\ pass\ benefits\ for\ eligible\ employees|marabi\ pass\ benefit\ for\ eligible\ staff|marabi\ pass\ benefits\ for\ eligible\ staff|marabi\ pass\ benefit\ while\ supplies\ last|marabi\ pass\ benefits\ while\ supplies\ last|marabi\ pass\ benefit\ limited\ availability|marabi\ pass\ benefits\ limited\ availability|marabi\ pass\ benefit\ first\ come\ first\ served|marabi\ pass\ benefits\ first\ come\ first\ served|marabi\ pass\ benefit\ subject\ to\ change|marabi\ pass\ benefits\ subject\ to\ change|marabi\ pass\ benefit\ may\ change|marabi\ pass\ benefits\ may\ change|marabi\ pass\ benefit\ at\ company\ discretion|marabi\ pass\ benefits\ at\ company\ discretion|marabi\ pass\ benefit\ with\ approval|marabi\ pass\ benefits\ with\ approval|a\ marabi\ pass\ benefit\ subject\ to\ approval|the\ marabi\ pass\ benefit\ subject\ to\ approval|marabi\-pass\-benefit\ subject\ to\ approval|marabi\-pass\-benefits\ subject\ to\ approval|marabi\ pass\ benefit\ via\ payroll|marabi\ pass\ benefits\ via\ payroll|marabi\ pass\ benefit\ through\ payroll|marabi\ pass\ benefits\ through\ payroll|marabi\ pass\ benefit\ enrollment|marabi\ pass\ benefits\ enrollment|marabi\ pass\ benefit\ enrolment|marabi\ pass\ benefits\ enrolment|marabi\ pass\ benefit\ for\ households|marabi\ pass\ benefits\ for\ households|marabi\ pass\ benefit\ \(hybrid\)|marabi\ pass\ benefits\ \(hybrid\)|marabi\ pass\ benefits\ \(remote\)|marabi\ pass\ benefit\ \(onsite\)|marabi\ pass\ benefits\ \(onsite\)|marabi\ pass\ benefit\ payroll\ deduction|marabi\ pass\ benefits\ payroll\ deduction|competitive\ marabi\ pass\ benefit|competitive\ marabi\ pass\ benefits|a\ competitive\ marabi\ pass\ benefit|the\ competitive\ marabi\ pass\ benefit|marabi\-pass\-benefit\ via\ payroll|marabi\-pass\-benefits\ via\ payroll|marabi\-pass\-benefit\ enrollment|marabi\-pass\-benefits\ enrollment|competitive\ marabi\-pass\-benefit|competitive\ marabi\-pass\-benefits|marabi\ pass\ benefit\ via\ direct\ deposit|marabi\ pass\ benefits\ via\ direct\ deposit|marabi\ pass\ benefit\ through\ direct\ deposit|marabi\ pass\ benefits\ through\ direct\ deposit|marabi\ pass\ benefit\ upon\ enrollment|marabi\ pass\ benefits\ upon\ enrollment|marabi\ pass\ benefit\ on\ enrollment|marabi\ pass\ benefits\ on\ enrollment|marabi\ pass\ benefit\ \(full\-time\)|marabi\ pass\ benefits\ \(full\-time\)|marabi\ pass\ benefit\ \(part\-time\)|marabi\ pass\ benefits\ \(part\-time\)|an\ excellent\ marabi\ pass\ benefit|the\ excellent\ marabi\ pass\ benefit|marabi\-pass\-benefit\ via\ direct\ deposit|marabi\-pass\-benefits\ via\ direct\ deposit|marabi\-pass\-benefit\ upon\ enrollment|marabi\-pass\-benefits\ upon\ enrollment|marabi\ pass\ benefit\ for\ union\ members|marabi\ pass\ benefits\ for\ union\ members|marabi\ pass\ benefit\ for\ caregivers|marabi\ pass\ benefits\ for\ caregivers|marabi\ pass\ benefit\ for\ owners|marabi\ pass\ benefits\ for\ owners|marabi\ pass\ benefit\ for\ founders|marabi\ pass\ benefits\ for\ founders|marabi\ pass\ benefit\ for\ coordinators|marabi\ pass\ benefits\ for\ coordinators|marabi\ pass\ benefit\ for\ specialists|marabi\ pass\ benefits\ for\ specialists|marabi\ pass\ benefit\ for\ analysts|marabi\ pass\ benefits\ for\ analysts|marabi\ pass\ benefit\ for\ engineers|marabi\ pass\ benefits\ for\ engineers|marabi\ pass\ benefit\ for\ designers|marabi\ pass\ benefits\ for\ designers|marabi\ pass\ benefit\ for\ developers|marabi\ pass\ benefits\ for\ developers|marabi\ pass\ benefit\ for\ operators|marabi\ pass\ benefits\ for\ operators|marabi\ pass\ benefit\ for\ technicians|marabi\ pass\ benefits\ for\ technicians|marabi\ pass\ benefit\ for\ hourly\ workers|marabi\ pass\ benefits\ for\ hourly\ workers|marabi\ pass\ benefit\ for\ onsite\ workers|marabi\ pass\ benefits\ for\ onsite\ workers|marabi\ pass\ benefit\ is\ available|marabi\ pass\ benefit\ is\ offered|marabi\ pass\ benefits\ are\ available|marabi\ pass\ benefits\ are\ offered|comes\ with\ marabi\ pass\ benefit|comes\ with\ marabi\ pass\ benefits|marabi\ pass\ benefit\ 100\ dollars|marabi\ pass\ benefits\ 100\ dollars|marabi\ pass\ benefit\ \+\ more|marabi\ pass\ benefits\ \+\ more|free\ marabi\ pass\ benefit\ included|free\ marabi\ pass\ benefits\ included|free\ marabi\ pass\ benefit\ provided|free\ marabi\ pass\ benefits\ provided|free\ marabi\ pass\ benefit\ offered|free\ marabi\ pass\ benefits\ offered|free\ marabi\ pass\ benefit\ available|free\ marabi\ pass\ benefits\ available|monthly\ marabi\ pass\ benefit\ included|monthly\ marabi\ pass\ benefits\ included|monthly\ marabi\ pass\ benefit\ provided|monthly\ marabi\ pass\ benefits\ provided|monthly\ marabi\ pass\ benefit\ offered|monthly\ marabi\ pass\ benefits\ offered|monthly\ marabi\ pass\ benefit\ available|monthly\ marabi\ pass\ benefits\ available|marabi\ pass\ benefit\ for\ travel|marabi\ pass\ benefits\ for\ travel|marabi\ pass\ benefit\ for\ gym|marabi\ pass\ benefits\ for\ gym|marabi\ pass\ benefit\ for\ transport|marabi\ pass\ benefits\ for\ transport|marabi\ pass\ benefit\ for\ commuting|marabi\ pass\ benefits\ for\ commuting|marabi\ pass\ benefit\ for\ parking|marabi\ pass\ benefits\ for\ parking|marabi\ pass\ benefit\ for\ meals|marabi\ pass\ benefits\ for\ meals|marabi\ pass\ benefit\ for\ food|marabi\ pass\ benefits\ for\ food|marabi\ pass\ benefit\ for\ health|marabi\ pass\ benefits\ for\ health|marabi\ pass\ benefit\ for\ wellness|marabi\ pass\ benefits\ for\ wellness|marabi\ pass\ benefit\ for\ fitness|marabi\ pass\ benefits\ for\ fitness|marabi\ pass\ benefit\ for\ childcare|marabi\ pass\ benefits\ for\ childcare|marabi\ pass\ benefit\ for\ education|marabi\ pass\ benefits\ for\ education|marabi\ pass\ benefit\ offered\ to\ all|marabi\ pass\ benefits\ offered\ to\ all|marabi\ pass\ benefit\ offered\ to\ everyone|marabi\ pass\ benefits\ offered\ to\ everyone|marabi\ pass\ benefit\ offered\ to\ staff|marabi\ pass\ benefits\ offered\ to\ staff|marabi\ pass\ benefit\ offered\ to\ employees|marabi\ pass\ benefits\ offered\ to\ employees|marabi\ pass\ benefit\ offered\ to\ the\ team|marabi\ pass\ benefits\ offered\ to\ the\ team|marabi\ pass\ benefit\ provided\ to\ team|marabi\ pass\ benefits\ provided\ to\ team|marabi\ pass\ benefit\ provided\ to\ the\ team|marabi\ pass\ benefits\ provided\ to\ the\ team|marabi\ pass\ benefit\ provided\ to\ everyone|marabi\ pass\ benefits\ provided\ to\ everyone|marabi\ pass\ benefit\ compensation|marabi\ pass\ benefits\ compensation|marabi\ pass\ benefit\ of\ up\ to\ \$50|marabi\ pass\ benefits\ of\ up\ to\ \$50|marabi\ pass\ benefit\ of\ up\ to\ \$100|marabi\ pass\ benefits\ of\ up\ to\ \$100|marabi\ pass\ benefit\ of\ up\ to\ \$200|marabi\ pass\ benefits\ of\ up\ to\ \$200|marabi\ pass\ benefit\ of\ up\ to\ \$250|marabi\ pass\ benefits\ of\ up\ to\ \$250|marabi\ pass\ benefit\ of\ up\ to\ \$500|marabi\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
