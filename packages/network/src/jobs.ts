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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ provided\ benefit|foxtrot\ voucher\ allowance\ benefit|foxtrot\ voucher\ stipend\ benefit|foxtrot\ voucher\ coverage\ benefit|foxtrot\ voucher\ perk\ benefit\ program|foxtrot\ voucher\ access\ benefit\ program|foxtrot\ voucher\ benefit\ provided|employee\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ program\ provided|foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ included|foxtrot\ voucher\ benefit\ package|includes\ foxtrot\ voucher\ benefit|free\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\-program|foxtrot\-voucher\ benefit\-program|foxtrot\ voucher\ benefit\ plan|foxtrot\ voucher\ benefit\ offered|foxtrot\ voucher\ benefits\ program|foxtrot\ voucher\-benefit|foxtrot\-voucher\ benefit|foxtrot\-voucher\-benefit|foxtrot\ voucher\-benefit\ program|foxtrot\ voucher\ benefits\ package|employee\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefits\ included|foxtrot\-voucher\ benefits|foxtrot\ voucher\ benefits\ plan|foxtrot\ voucher\ benefits\ offered|includes\ foxtrot\ voucher\ benefits|free\ foxtrot\ voucher\ benefits|a\ foxtrot\ voucher\ benefit|the\ foxtrot\ voucher\ benefit|\(foxtrot\ voucher\ benefit\)|foxtrot\ voucher\ benefit\?|foxtrot\ voucher\ benefit:|foxtrot–voucher\ benefit|a\ foxtrot\ voucher\ benefits|the\ foxtrot\ voucher\ benefits|free\ foxtrot\ voucher\ benefits\ program|includes\ foxtrot\ voucher\ benefit\ program|free\ foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ benefit\ available|foxtrot\ voucher\ benefits\ available|our\ foxtrot\ voucher\ benefit|with\ foxtrot\ voucher\ benefit|foxtrot\ voucher–benefit|foxtrot\ voucher\ benefit\ for\ employees|foxtrot\ voucher\ benefits\ for\ employees|foxtrot\ voucher\ benefit\ for\ staff|foxtrot\ voucher\ benefits\ for\ staff|foxtrot\ voucher\ benefit\ for\ all\ staff|foxtrot\ voucher\ benefits\ for\ all\ staff|foxtrot—voucher\ benefit|foxtrot\ voucher—benefit|foxtrot—voucher\ benefits|foxtrot\ voucher—benefits|foxtrot–voucher\ benefits|foxtrot\ voucher–benefits|foxtrot\ voucher\-benefits|foxtrot\-voucher\-benefits|foxtrot\ voucher\-benefits\ program|foxtrot\-voucher\ benefits\ program|foxtrot\ voucher\ benefit\ for\ all\ employees|foxtrot\ voucher\ benefits\ for\ all\ employees|foxtrot\-voucher\ benefit\ program|foxtrot\-voucher\ benefit\ plan|foxtrot\-voucher\ benefits\ plan|foxtrot\ voucher\ benefit\ programs|foxtrot\ voucher\ benefits\ programs|foxtrot\ voucher\ benefits\-program|foxtrot–voucher\ benefit\ program|foxtrot—voucher\ benefit\ program|a\ foxtrot\ voucher\ benefit\ program|the\ foxtrot\ voucher\ benefit\ program|a\ foxtrot\ voucher\ benefits\ program|foxtrot–voucher–benefit|foxtrot–voucher–benefits|foxtrot—voucher—benefit|foxtrot\ voucher\ benefit\ for\ team|foxtrot\ voucher\ benefits\ for\ team|foxtrot\ voucher\ benefit\ for\ the\ team|foxtrot\ voucher\ benefits\ for\ the\ team|including\ foxtrot\ voucher\ benefit|including\ foxtrot\ voucher\ benefits|includes\ a\ foxtrot\ voucher\ benefit|includes\ the\ foxtrot\ voucher\ benefit|including\ a\ foxtrot\ voucher\ benefit|including\ the\ foxtrot\ voucher\ benefit|your\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ packages|foxtrot\ voucher\ benefit\ plans|foxtrot\ voucher\ benefits\ packages|foxtrot\ voucher\ benefits\ plans|foxtrot\ voucher\ benefit\ for\ everyone|foxtrot\ voucher\ benefits\ for\ everyone|foxtrot\ voucher\ benefit\ for\ members|foxtrot\ voucher\ benefit\ for\ workers|foxtrot—voucher—benefits|foxtrot\ voucher\ benefit\ for\ team\ members|foxtrot\ voucher\ benefit\ for\ colleagues|foxtrot\ voucher\ benefits\ for\ colleagues|foxtrot\ voucher\ benefit\ for\ teammates|foxtrot\ voucher\ benefits\ for\ teammates|foxtrot\ voucher\ benefits\ for\ workers|foxtrot\ voucher\ benefit\ for\ all\ workers|foxtrot\ voucher\ benefit\ for\ personnel|foxtrot\ voucher\ benefits\ for\ personnel|foxtrot\ voucher\ benefits\ for\ all\ workers|foxtrot\ voucher\ benefits\ for\ all\ members|foxtrot\ voucher\ benefit\ for\ all\ members|foxtrot\ voucher\ benefit\ program\ for\ employees|foxtrot\ voucher\ benefits\ program\ for\ employees|foxtrot\ voucher\ benefit\ plan\ for\ staff|foxtrot\ voucher\ benefits\ plan\ for\ staff|foxtrot\ voucher\ benefit\ program\ for\ staff|foxtrot\ voucher\ benefit\ plan\ for\ employees|foxtrot\ voucher\ benefits\ program\ for\ staff|foxtrot\ voucher\ benefits\ plan\ for\ employees|foxtrot\ voucher\ benefit\ for\ our\ staff|foxtrot\ voucher\ benefits\ for\ our\ staff|foxtrot\ voucher\ benefit\ for\ our\ team|foxtrot\ voucher\ benefits\ for\ our\ team|foxtrot\ voucher\ benefit\ for\ our\ employees|employee\ foxtrot\ voucher\ benefit\ program|employee\ foxtrot\ voucher\ benefits\ program|employee\ foxtrot\ voucher\ benefit\ plan|employees\ foxtrot\ voucher\ benefit\ program|staff\ foxtrot\ voucher\ benefit\ program|monthly\ foxtrot\ voucher\ benefit|monthly\ foxtrot\ voucher\ benefits|monthly\ foxtrot\ voucher\ benefit\ program|monthly\ foxtrot\ voucher\ benefits\ program|monthly\ foxtrot\ voucher\ benefit\ plan|monthly\ foxtrot\ voucher\ benefits\ plan|free\ foxtrot\ voucher\ benefit\ plan|free\ foxtrot\ voucher\ benefits\ plan|foxtrot\ voucher\ benefit\ plan\ provided|foxtrot\ voucher\ benefits\ plan\ provided|foxtrot\ voucher\ benefit\ package\ provided|our\ foxtrot\ voucher\ benefits|foxtrot\-voucher\ benefit\ for\ staff|foxtrot\-voucher\ benefits\ for\ staff|foxtrot\-voucher\ benefit\ for\ employees|foxtrot\-voucher\ benefit\ for\ team|foxtrot\-voucher\ benefit\ for\ all\ employees|foxtrot\-voucher\ benefit\ for\ all\ staff|foxtrot\ voucher\ benefit\ for\ contractors|foxtrot\ voucher\ benefits\ for\ contractors|foxtrot\ voucher\ benefit\ scheme|foxtrot\ voucher\ benefits\ scheme|a\ foxtrot\-voucher\-benefit|a\ foxtrot\-voucher\ benefit|a\ foxtrot\ voucher\-benefit|the\ foxtrot\-voucher\-benefit|the\ foxtrot\-voucher\ benefits|the\ foxtrot\ voucher\-benefits|the\ foxtrot\-voucher\-benefits|foxtrot\-voucher\ benefits\ programs|foxtrot\-voucher\-benefits\ programs|foxtrot\ voucher\-benefits\ programs|annual\ foxtrot\ voucher\ benefit|annual\ foxtrot\ voucher\ benefits|annual\ foxtrot\ voucher\ benefit\ program|annual\ foxtrot\ voucher\ benefit\ plan|foxtrot\ voucher\ benefit\ for\ interns|foxtrot\ voucher\ benefits\ for\ interns|foxtrot\ voucher\ benefit\ program\ for\ interns|generous\ foxtrot\ voucher\ benefit|generous\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ for\ you|foxtrot\ voucher\ benefits\ for\ you|with\ a\ foxtrot\ voucher\ benefit|with\ a\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ program\ for\ team|foxtrot\ voucher\ benefits\ program\ for\ team|foxtrot\ voucher\ benefit\ plan\ for\ team|foxtrot\ voucher\ benefits\ plan\ for\ team|foxtrot\ voucher\ benefit\ program\ for\ the\ team|foxtrot\ voucher\ benefit\ plan\ for\ the\ team|foxtrot\ voucher\ benefit\ program\ for\ our\ team|foxtrot\ voucher\ benefit\ plan\ for\ our\ team|foxtrot\ voucher\ benefit\ package\ for\ team|foxtrot\ voucher\ benefits\ package\ for\ team|foxtrot\ voucher\ benefit\ programs\ for\ team|foxtrot\ voucher\ benefit\ plans\ for\ team|foxtrot\ voucher\ benefit\ for\ new\ hires|foxtrot\ voucher\ benefits\ for\ new\ hires|foxtrot\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ foxtrot\ voucher\ benefit|quarterly\ foxtrot\ voucher\ benefits|quarterly\ foxtrot\ voucher\ benefit\ program|quarterly\ foxtrot\ voucher\ benefit\ plan|foxtrot\ vouchers\ benefit|foxtrot\ vouchers\ benefits|foxtrot\ voucher\ benefit\ monthly|foxtrot\ voucher\ benefits\ monthly|wellness\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\.\.\.|foxtrot\ voucher\ benefit\ program\ for\ all\ employees|foxtrot\ voucher\ benefit\ plan\ for\ all\ staff|foxtrot\ voucher\ benefit\ package\ for\ employees|foxtrot\ voucher\ benefit\ program\ for\ contractors|foxtrot\ voucher\ benefit\ scheme\ for\ employees|foxtrot\ voucher\ benefit\ for\ all\ team\ members|foxtrot\ voucher\ benefit\ available\ for\ employees|foxtrot\ voucher\ benefit\ included\ for\ staff|foxtrot\ voucher\ benefit\ stipend|foxtrot\ voucher\ benefit\ of\ \$100|foxtrot\ voucher\ benefits\ program\ for\ all\ employees|foxtrot\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ foxtrot\ voucher\ benefit|free\ monthly\ foxtrot\ voucher\ benefits|monthly\ free\ foxtrot\ voucher\ benefit|free\ weekly\ foxtrot\ voucher\ benefit|free\ annual\ foxtrot\ voucher\ benefit|free\ quarterly\ foxtrot\ voucher\ benefit|weekly\ foxtrot\ voucher\ benefit|weekly\ foxtrot\ voucher\ benefits|daily\ foxtrot\ voucher\ benefit|daily\ foxtrot\ voucher\ benefits|generous\ foxtrot\ voucher\ benefit\ program|generous\ foxtrot\ voucher\ benefits\ program|generous\ foxtrot\ voucher\ benefit\ plan|generous\ foxtrot\ voucher\ benefit\ package|monthly\ foxtrot\ voucher\ benefit\ package|monthly\ foxtrot\ voucher\ benefits\ package|annual\ foxtrot\ voucher\ benefit\ package|quarterly\ foxtrot\ voucher\ benefit\ package|weekly\ foxtrot\ voucher\ benefit\ package|monthly\ foxtrot\ voucher\ stipend\ benefit|foxtrot\ voucher\ benefit\ entitlement|foxtrot\ voucher\ benefits\ entitlement|foxtrot\ voucher\ benefit\ offer|foxtrot\ voucher\ benefits\ offer|foxtrot\ voucher\ benefit\ perk|foxtrot\ voucher\ benefits\ perk|foxtrot\ voucher\ benefit\ available\ for\ staff|foxtrot\ voucher\ benefit\ \(included\)|foxtrot\ voucher\ benefits\ \(included\)|free\ foxtrot\ voucher\ benefit\ for\ staff|free\ foxtrot\ voucher\ benefits\ for\ staff|free\ foxtrot\ voucher\ benefit\ for\ employees|free\ foxtrot\ voucher\ benefits\ for\ employees|free\ foxtrot\ voucher\ benefit\ for\ team|free\ foxtrot\ voucher\ benefit\ for\ all\ staff|free\ foxtrot\ voucher\ benefit\ for\ our\ staff|free\ foxtrot\ voucher\ benefit\ for\ our\ team|our\ foxtrot\ voucher\ benefit\ program|our\ foxtrot\ voucher\ benefits\ program|our\ foxtrot\ voucher\ benefit\ plan|our\ foxtrot\ voucher\ benefits\ plan|our\ foxtrot\ voucher\ benefit\ package|our\ foxtrot\ voucher\ benefits\ package|your\ foxtrot\ voucher\ benefit\ program|your\ foxtrot\ voucher\ benefit\ plan|foxtrot\ voucher\ benefit\ for\ remote\ staff|foxtrot\ voucher\ benefits\ for\ remote\ staff|foxtrot\ voucher\ benefit\ for\ remote\ employees|foxtrot\ voucher\ benefits\ for\ remote\ employees|foxtrot\ voucher\ benefit\ for\ remote\ team|foxtrot\ voucher\ benefit\ for\ remote\ workers|foxtrot\ voucher\ benefit\ for\ remote\ team\ members|remote\ foxtrot\ voucher\ benefit|remote\ foxtrot\ voucher\ benefits|remote\ foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ benefit\ for\ hybrid\ staff|foxtrot\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ for\ on\-site\ staff|staff\ foxtrot\ voucher\ benefit|staff\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ schemes|foxtrot\ voucher\ benefits\ schemes|foxtrot\ voucher\ benefit\ of\ \$50|foxtrot\ voucher\ benefits\ of\ \$50|foxtrot\ voucher\ benefit\ of\ \$25|foxtrot\ voucher\ benefit\ of\ \$200|monthly\ free\ foxtrot\ voucher\ benefits|free\ monthly\ foxtrot\ voucher\ benefit\ program|with\ foxtrot\ voucher\ benefits|with\ the\ foxtrot\ voucher\ benefit|with\ the\ foxtrot\ voucher\ benefits|our\ foxtrot\ voucher\ benefit\ for\ staff|our\ foxtrot\ voucher\ benefits\ for\ staff|our\ foxtrot\ voucher\ benefit\ for\ employees|our\ foxtrot\ voucher\ benefit\ for\ team|your\ foxtrot\ voucher\ benefit\ for\ staff|foxtrot\ voucher\ benefits\ provided|foxtrot\ voucher\ benefit\ provided\ for\ staff|weekly\ foxtrot\ voucher\ benefit\ program|weekly\ foxtrot\ voucher\ benefits\ program|weekly\ foxtrot\ voucher\ benefit\ plan|daily\ foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ benefit\ for\ part\-timers|foxtrot\ voucher\ benefits\ for\ part\-timers|foxtrot\ voucher\ benefit\ for\ part\-time\ staff|foxtrot\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ foxtrot\ voucher\ benefit|complimentary\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ for\ vendors|foxtrot\ voucher\ benefits\ for\ vendors|foxtrot\ voucher\ benefit\ onsite|foxtrot\ voucher\ benefits\ onsite|foxtrot\ voucher\ benefit\ on\-site|foxtrot\ voucher\ benefit\ for\ seasonal\ staff|foxtrot\ voucher\ benefits\ for\ seasonal\ staff|foxtrot\ voucher\ benefit\ for\ temporary\ staff|foxtrot\ voucher\ benefits\ for\ temporary\ staff|foxtrot\ voucher\ benefit\ for\ contract\ staff|foxtrot\ voucher\ benefits\ for\ contract\ staff|foxtrot\ voucher\ benefits\ for\ on\-site\ staff|foxtrot\ voucher\ benefits\ for\ on\-site\ employees|foxtrot\ voucher\ benefits\ for\ hybrid\ staff|foxtrot\ voucher\ benefits\ for\ hybrid\ employees|foxtrot\ voucher\ benefit\ for\ hybrid\ team|foxtrot\ voucher\ benefits\ for\ hybrid\ team|foxtrot\ voucher\ benefits\ for\ remote\ workers|foxtrot\ voucher\ benefit\ for\ on\-site\ team|foxtrot\ voucher\ benefits\ for\ on\-site\ team|foxtrot\ voucher\ benefit\ for\ on\-site\ workers|foxtrot\ voucher\ benefits\ for\ on\-site\ workers|foxtrot\ voucher\ benefit\ included\ for\ everyone|foxtrot\ voucher\ benefits\ included\ for\ everyone|foxtrot\ voucher\ benefit\ \(free\)|foxtrot\ voucher\ benefits\ \(free\)|foxtrot\ voucher\ benefit\ for\ seasonal\ employees|foxtrot\ voucher\ benefit\ for\ temporary\ employees|seasonal\ foxtrot\ voucher\ benefit|temporary\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ for\ seasonal\ workers|foxtrot\ voucher\ benefits\ for\ seasonal\ workers|foxtrot\ voucher\ benefit\ for\ contract\ workers|foxtrot\ voucher\ benefits\ for\ contract\ workers|foxtrot\ voucher\ benefit\ for\ hybrid\ workers|foxtrot\ voucher\ benefits\ for\ hybrid\ workers|foxtrot\ voucher\ benefit\ options|foxtrot\ voucher\ benefits\ options|foxtrot\ voucher\ benefit\ option|foxtrot\ voucher\ benefit\ for\ volunteers|foxtrot\ voucher\ benefits\ for\ volunteers|foxtrot\ voucher\ benefits\?|foxtrot\ voucher\ benefits:|foxtrot\ voucher\ benefits\.|foxtrot\ voucher\ benefits!|foxtrot\ voucher\ benefits\)|foxtrot\ voucher\ benefit\ included\ for\ all|employees\ foxtrot\ voucher\ benefit|employees\ foxtrot\ voucher\ benefits|a\ foxtrot\ voucher\ benefit\ for\ employees|a\ foxtrot\ voucher\ benefit\ for\ staff|the\ foxtrot\ voucher\ benefit\ for\ employees|the\ foxtrot\ voucher\ benefit\ for\ staff|foxtrot\ voucher\ benefit\ for\ the\ whole\ team|foxtrot\ voucher\ benefits\ for\ the\ whole\ team|foxtrot\ voucher\ benefit\ for\ everybody|foxtrot\ voucher\ benefits\ for\ everybody|paid\ foxtrot\ voucher\ benefit|paid\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ reimbursement|foxtrot\ voucher\ benefits\ reimbursement|foxtrot\ voucher\ benefit\ for\ new\ staff|foxtrot\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ foxtrot\ voucher\ benefit|includes\ generous\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ for\ new\ employees|foxtrot\ voucher\ benefits\ for\ new\ employees|foxtrot\ voucher\ benefit\ for\ all|foxtrot\ voucher\ benefits\ for\ all|foxtrot\ voucher\ benefit\ for\ the\ staff|foxtrot\ voucher\ benefits\ for\ the\ staff|foxtrot\ voucher\ benefit\ for\ the\ employees|foxtrot\ voucher\ benefits\ for\ the\ employees|foxtrot\ voucher\ benefit\ for\ people|foxtrot\ voucher\ benefits\ for\ people|foxtrot\ voucher\ benefit\ for\ the\ office|foxtrot\ voucher\ benefits\ for\ the\ office|offers\ foxtrot\ voucher\ benefit|offers\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ at\ no\ cost|foxtrot\ voucher\ benefits\ at\ no\ cost|foxtrot\ voucher\ benefit\ annually|foxtrot\ voucher\ benefits\ annually|foxtrot\ voucher\ benefit\ yearly|foxtrot\ voucher\ benefits\ yearly|foxtrot\ voucher\ benefit\ for\ staff\ members|foxtrot\ voucher\ benefits\ for\ staff\ members|foxtrot\ voucher\ benefit\ of\ \$75|foxtrot\ voucher\ benefit\ of\ \$150|foxtrot\ voucher\ benefit\ of\ \$1000|yearly\ foxtrot\ voucher\ benefit|yearly\ foxtrot\ voucher\ benefits|we\ offer\ a\ foxtrot\ voucher\ benefit|we\ offer\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ applies|foxtrot\ voucher\ benefits\ apply|foxtrot\ voucher\ benefit\ eligibility|foxtrot\ voucher\ benefits\ eligibility|foxtrot\ voucher\ benefit\ for\ freelancers|foxtrot\ voucher\ benefits\ for\ freelancers|foxtrot\ voucher\ benefit\ for\ gig\ workers|foxtrot\ voucher\ benefit\ for\ shift\ workers|foxtrot\ voucher\ benefit\ for\ night\ staff|foxtrot\ voucher\ benefit\ for\ weekend\ staff|foxtrot\ voucher\ benefit\ for\ hourly\ staff|foxtrot\ voucher\ benefit\ for\ managers|foxtrot\ voucher\ benefit\ for\ directors|foxtrot\ voucher\ benefit\ for\ drivers|foxtrot\ voucher\ benefit\ for\ nurses|foxtrot\ voucher\ benefit\ for\ trainees|foxtrot\ voucher\ benefit\ for\ part\-time\ workers|foxtrot\ voucher\ benefits\ for\ part\-time\ workers|foxtrot\ voucher\ benefit\ for\ full\-time\ workers|foxtrot\ voucher\ benefits\ for\ full\-time\ workers|foxtrot\ voucher\ benefit\ for\ our\ contractors|foxtrot\ voucher\ benefits\ for\ our\ contractors|foxtrot\ voucher\ benefit\ of\ \$250|foxtrot\ voucher\ benefit\ of\ \$300|foxtrot\ voucher\ benefit\ worth\ \$100|foxtrot\ voucher\ benefit\ worth\ \$500|foxtrot\ voucher\ benefit\ up\ to\ \$100|foxtrot\ voucher\ benefits\ up\ to\ \$100|foxtrot\ voucher\ benefit\ \(monthly\)|foxtrot\ voucher\ benefits\ \(monthly\)|foxtrot\ voucher\ benefit\ \(remote\)|foxtrot\ voucher\ benefit\ \(for\ employees\)|foxtrot\ voucher\ benefit\ subsidy|foxtrot\ voucher\ benefit\ discount|foxtrot\ voucher\ benefit\ voucher|subsidized\ foxtrot\ voucher\ benefit|subsidized\ foxtrot\ voucher\ benefits|company\ foxtrot\ voucher\ benefit|company\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ –\ program|foxtrot\ voucher\ benefit\ –\ included|foxtrot\ voucher\ benefit!!|foxtrot\ voucher\ benefits!!|foxtrot\ voucher\ benefit!\?|foxtrot\ voucher\ benefit\ for\ students|foxtrot\ voucher\ benefits\ for\ students|foxtrot\ voucher\ benefit\ for\ learners|foxtrot\ voucher\ benefits\ for\ learners|foxtrot\ voucher\ benefit\ for\ pupils|foxtrot\ voucher\ benefit\ for\ teachers|foxtrot\ voucher\ benefit\ for\ parents|foxtrot\ voucher\ benefit\ for\ graduates|foxtrot\ voucher\ benefit\ for\ alumni|foxtrot\ voucher\ benefit\ for\ a\ student|student\ foxtrot\ voucher\ benefit|student\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ credit|foxtrot\ voucher\ benefits\ credit|foxtrot\ voucher\ benefit\ credits|foxtrot\ voucher\ benefit\ worth\ \$250|foxtrot\ voucher\ benefits\ worth\ \$250|foxtrot\ voucher\ benefit\ worth\ \$50|foxtrot\ voucher\ benefit\ worth\ \$200|foxtrot\ voucher\ benefit\ worth\ \$75|foxtrot\ voucher\ benefit\ worth\ \$150|foxtrot\ voucher\ benefit\ of\ \$500|foxtrot\ voucher\ benefits\ of\ \$500|foxtrot\ voucher\ benefit\ up\ to\ \$250|foxtrot\ voucher\ benefits\ up\ to\ \$250|foxtrot\ voucher\ benefit\ allowance|foxtrot\ voucher\ benefits\ allowance|foxtrot\ voucher\ benefit\ cashback|foxtrot\ voucher\ benefit\ rebate|foxtrot\ voucher\ benefit\ refund|foxtrot\ voucher\ benefit\-programs|foxtrot\ voucher\ benefits\-programs|foxtrot\ voucher\ benefit\-plans|foxtrot\ voucher\ benefit\-packages|foxtrot\ voucher\ benefit–program|foxtrot\ voucher\ benefit–programs|foxtrot\ voucher\ benefit–plan|foxtrot\ voucher\ benefit–plans|foxtrot\ voucher\ benefit–package|foxtrot\ voucher\ benefit–packages|foxtrot\ voucher\ benefits–program|foxtrot\ voucher\ benefits–programs|foxtrot\ voucher\ benefit—program|foxtrot\ voucher\ benefit—programs|foxtrot\ voucher\ benefit—plan|foxtrot\ voucher\ benefit—package|foxtrot\ voucher\ benefit\ \(staff\)|foxtrot\ voucher\ benefits\ \(staff\)|foxtrot\ voucher\ benefit\ \(employees\)|foxtrot\ voucher\ benefit\ \(team\)|foxtrot\ voucher\ benefit\ \(all\ staff\)|foxtrot\ voucher\ benefit\ \(everyone\)|foxtrot\ voucher\ benefit\ \(for\ staff\)|no\ foxtrot\ voucher\ benefit|no\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ policy|foxtrot\ voucher\ benefits\ policy|foxtrot\ voucher\ benefit\ policies|foxtrot\ voucher\ benefits–plan|foxtrot\ voucher\ benefits–plans|foxtrot\ voucher\ benefits–package|foxtrot\ voucher\ benefits–packages|foxtrot\ voucher\ benefits—program|foxtrot\ voucher\ benefits—programs|foxtrot\ voucher\ benefits—plan|foxtrot\ voucher\ benefits—plans|foxtrot\ voucher\ benefits—package|foxtrot\ voucher\ benefits—packages|foxtrot\ voucher\ benefit—plans|foxtrot\ voucher\ benefit—packages|foxtrot\ voucher\ benefit\-perk|foxtrot\ voucher\ benefit\-perks|foxtrot\ voucher\ benefits\-perk|foxtrot\ voucher\ benefit\-scheme|foxtrot\ voucher\ benefit\-schemes|foxtrot\ voucher\ benefit\-option|foxtrot\ voucher\ benefit\-options|foxtrot\ voucher\ benefit\-policy|foxtrot\ voucher\ benefit\-policies|foxtrot\ voucher\ benefit\-entitlement|foxtrot\ voucher\ benefit\-reimbursement|foxtrot\ voucher\ benefit\-stipend|foxtrot\ voucher\ benefit\-allowance|a\ foxtrot\ voucher\ benefit\ plan|a\ foxtrot\ voucher\ benefit\ plans|a\ foxtrot\ voucher\ benefit\ package|a\ foxtrot\ voucher\ benefit\ packages|a\ foxtrot\ voucher\ benefits\ plan|a\ foxtrot\ voucher\ benefits\ package|a\ foxtrot\ voucher\ benefit\ perk|a\ foxtrot\ voucher\ benefit\ scheme|a\ foxtrot\ voucher\ benefit\ policy|the\ foxtrot\ voucher\ benefit\ plan|the\ foxtrot\ voucher\ benefit\ package|the\ foxtrot\ voucher\ benefits\ plan|the\ foxtrot\ voucher\ benefits\ package|the\ foxtrot\ voucher\ benefit\ perk|the\ foxtrot\ voucher\ benefit\ scheme|foxtrot\ voucher\ benefit\ today|foxtrot\ voucher\ benefits\ today|foxtrot\ voucher\ benefit\ now|foxtrot\ voucher\ benefits\ now|foxtrot\ voucher\ benefit\ plan\ today|foxtrot\ voucher\ benefit\ program\ today|foxtrot\ voucher\ benefit\ of\ \$400|foxtrot\ voucher\ benefits\ of\ \$400|foxtrot\ voucher\ benefit\ worth\ \$400|foxtrot\ voucher\ benefits\ worth\ \$400|foxtrot\ voucher\ benefit\ up\ to\ \$400|foxtrot\ voucher\ benefits\ up\ to\ \$400|foxtrot\ voucher\ benefit\ of\ \$600|foxtrot\ voucher\ benefits\ of\ \$600|foxtrot\ voucher\ benefit\ worth\ \$600|foxtrot\ voucher\ benefits\ worth\ \$600|foxtrot\ voucher\ benefit\ up\ to\ \$600|foxtrot\ voucher\ benefits\ up\ to\ \$600|foxtrot\ voucher\ benefit\ of\ \$800|foxtrot\ voucher\ benefits\ of\ \$800|foxtrot\ voucher\ benefit\ worth\ \$800|foxtrot\ voucher\ benefits\ worth\ \$800|foxtrot\ voucher\ benefit\ up\ to\ \$800|foxtrot\ voucher\ benefits\ up\ to\ \$800|foxtrot\ voucher\ benefit\ for\ dads|foxtrot\ voucher\ benefits\ for\ dads|foxtrot\ voucher\ benefit\ for\ fathers|foxtrot\ voucher\ benefits\ for\ fathers|foxtrot\ voucher\ benefits\ for\ parents|foxtrot\ voucher\ benefit\ for\ crew|foxtrot\ voucher\ benefits\ for\ crew|foxtrot\ voucher\ benefit\ for\ aides|foxtrot\ voucher\ benefits\ for\ aides|foxtrot\ voucher\ benefit\ for\ temps|foxtrot\ voucher\ benefits\ for\ temps|foxtrot\ voucher\ benefit\ for\ helpers|foxtrot\ voucher\ benefits\ for\ helpers|foxtrot\ voucher\ benefit\ for\ apprentices|foxtrot\ voucher\ benefits\ for\ apprentices|foxtrot\ voucher\ benefit\ for\ applicants|foxtrot\ voucher\ benefits\ for\ applicants|foxtrot\ voucher\ benefit\ for\ candidates|foxtrot\ voucher\ benefits\ for\ candidates|foxtrot\ voucher\ benefit\ for\ executives|foxtrot\ voucher\ benefits\ for\ executives|foxtrot\ voucher\ benefit\ bonus|foxtrot\ voucher\ benefits\ bonus|foxtrot\ voucher\ benefit\ grant|foxtrot\ voucher\ benefits\ grant|foxtrot\ voucher\ benefit\ points|foxtrot\ voucher\ benefits\ points|foxtrot\ voucher\ benefit\ reward|foxtrot\ voucher\ benefits\ reward|foxtrot\ voucher\ benefit\ coverage|foxtrot\ voucher\ benefits\ coverage|foxtrot\ voucher\ benefit\ fund|foxtrot\ voucher\ benefits\ fund|foxtrot\ voucher\ benefit\ support|foxtrot\ voucher\ benefits\ support|additional\ foxtrot\ voucher\ benefit|additional\ foxtrot\ voucher\ benefits|extra\ foxtrot\ voucher\ benefit|extra\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ \$400|foxtrot\ voucher\ benefits\ \$400|foxtrot\ voucher\ benefit\ \$600|foxtrot\ voucher\ benefits\ \$600|foxtrot\ voucher\ benefit\ \$800|foxtrot\ voucher\ benefits\ \$800|foxtrot\ voucher\ benefit\ \$900|foxtrot\ voucher\ benefits\ \$900|foxtrot\ voucher\ benefit\ of\ \$900|foxtrot\ voucher\ benefits\ of\ \$900|foxtrot\ voucher\ benefit\ worth\ \$900|foxtrot\ voucher\ benefits\ worth\ \$900|foxtrot\ voucher\ benefit\ up\ to\ \$900|foxtrot\ voucher\ benefits\ up\ to\ \$900|foxtrot\ voucher\ benefit\ for\ moms|foxtrot\ voucher\ benefits\ for\ moms|foxtrot\ voucher\ benefit\ for\ mothers|foxtrot\ voucher\ benefits\ for\ mothers|foxtrot\ voucher\ benefit\ for\ kids|foxtrot\ voucher\ benefits\ for\ kids|foxtrot\ voucher\ benefit\ for\ children|foxtrot\ voucher\ benefits\ for\ children|foxtrot\ voucher\ benefit\ for\ seniors|foxtrot\ voucher\ benefits\ for\ seniors|foxtrot\ voucher\ benefit\ for\ retirees|foxtrot\ voucher\ benefits\ for\ retirees|foxtrot\ voucher\ benefit\ for\ veterans|foxtrot\ voucher\ benefits\ for\ veterans|foxtrot\ voucher\ benefit\ for\ spouses|foxtrot\ voucher\ benefits\ for\ spouses|foxtrot\ voucher\ benefit\ for\ partners|foxtrot\ voucher\ benefits\ for\ partners|foxtrot\ voucher\ benefit\ for\ families|foxtrot\ voucher\ benefits\ for\ families|foxtrot\ voucher\ benefit\ for\ dependents|foxtrot\ voucher\ benefits\ for\ dependents|foxtrot\ voucher\ benefit\ card|foxtrot\ voucher\ benefits\ card|foxtrot\ voucher\ benefit\ pass|foxtrot\ voucher\ benefits\ pass|foxtrot\ voucher\ benefit\ access|foxtrot\ voucher\ benefits\ access|foxtrot\ voucher\ benefit\ entry|foxtrot\ voucher\ benefits\ entry|foxtrot\ voucher\ benefit\ \$1000|foxtrot\ voucher\ benefits\ \$1000|foxtrot\ voucher\ benefit\ worth\ \$1000|foxtrot\ voucher\ benefits\ worth\ \$1000|foxtrot\ voucher\ benefit\ up\ to\ \$1000|foxtrot\ voucher\ benefits\ up\ to\ \$1000|foxtrot\ voucher\ benefit\ \$125|foxtrot\ voucher\ benefits\ \$125|foxtrot\ voucher\ benefit\ \$175|foxtrot\ voucher\ benefits\ \$175|foxtrot\ voucher\ benefit\ for\ grandparents|foxtrot\ voucher\ benefits\ for\ grandparents|foxtrot\ voucher\ benefit\ for\ toddlers|foxtrot\ voucher\ benefits\ for\ toddlers|foxtrot\ voucher\ benefit\ for\ infants|foxtrot\ voucher\ benefits\ for\ infants|foxtrot\ voucher\ benefit\ for\ babies|foxtrot\ voucher\ benefits\ for\ babies|foxtrot\ voucher\ benefit\ for\ teens|foxtrot\ voucher\ benefits\ for\ teens|foxtrot\ voucher\ benefit\ for\ teenagers|foxtrot\ voucher\ benefits\ for\ teenagers|foxtrot\ voucher\ benefit\ for\ adults|foxtrot\ voucher\ benefits\ for\ adults|foxtrot\ voucher\ benefit\ for\ women|foxtrot\ voucher\ benefits\ for\ women|foxtrot\ voucher\ benefit\ for\ men|foxtrot\ voucher\ benefits\ for\ men|foxtrot\ voucher\ benefit\ for\ girls|foxtrot\ voucher\ benefits\ for\ girls|foxtrot\ voucher\ benefit\ for\ boys|foxtrot\ voucher\ benefits\ for\ boys|foxtrot\ voucher\ benefit\ ticket|foxtrot\ voucher\ benefits\ ticket|foxtrot\ voucher\ benefits\ voucher|foxtrot\ voucher\ benefit\ membership|foxtrot\ voucher\ benefits\ membership|foxtrot\ voucher\ benefit\ subscription|foxtrot\ voucher\ benefits\ subscription|foxtrot\ voucher\ benefit\ \$1500|foxtrot\ voucher\ benefits\ \$1500|foxtrot\ voucher\ benefit\ worth\ \$1500|foxtrot\ voucher\ benefits\ worth\ \$1500|foxtrot\ voucher\ benefit\ up\ to\ \$1500|foxtrot\ voucher\ benefits\ up\ to\ \$1500|foxtrot\ voucher\ benefit\ \$225|foxtrot\ voucher\ benefits\ \$225|foxtrot\ voucher\ benefit\ \$275|foxtrot\ voucher\ benefits\ \$275|foxtrot\ voucher\ benefit\ is\ included|foxtrot\ voucher\ benefits\ are\ included|foxtrot\ voucher\ benefit\ is\ provided|foxtrot\ voucher\ benefits\ are\ provided|foxtrot\ voucher\ benefit\ \-\ included|foxtrot\ voucher\ benefits\ \-\ included|foxtrot\ voucher\ benefit\ \-\ provided|foxtrot\ voucher\ benefits\ \-\ provided|a\ monthly\ foxtrot\ voucher\ benefit|a\ monthly\ foxtrot\ voucher\ benefits|the\ monthly\ foxtrot\ voucher\ benefit|foxtrot\ voucher\ benefit\ per\ month|foxtrot\ voucher\ benefits\ per\ month|foxtrot\ voucher\ benefit\ per\ year|foxtrot\ voucher\ benefits\ per\ year|foxtrot\ voucher\ benefit\ \(worth\ \$100\)|foxtrot\ voucher\ benefits\ \(worth\ \$100\)|foxtrot\ voucher\ benefit\ \&\ more|foxtrot\ voucher\ benefits\ \&\ more|foxtrot\ voucher\ benefit\ from\ day\ one|foxtrot\ voucher\ benefits\ from\ day\ one|foxtrot\ voucher\ benefit\ for\ every\ employee|foxtrot\ voucher\ benefits\ for\ every\ employee|foxtrot\ voucher\ benefit\ for\ each\ employee|foxtrot\ voucher\ benefits\ for\ each\ employee|foxtrot\ voucher\ benefit\ for\ every\ worker|foxtrot\ voucher\ benefits\ for\ every\ worker|foxtrot\ voucher\ benefit\ for\ each\ worker|foxtrot\ voucher\ benefits\ for\ each\ worker|foxtrot\ voucher\ benefit\ for\ employee|foxtrot\ voucher\ benefits\ for\ employee|foxtrot\ voucher\ benefit\ for\ worker|foxtrot\ voucher\ benefits\ for\ worker|foxtrot\ voucher\ benefit\ for\ all\ the\ staff|foxtrot\ voucher\ benefits\ for\ all\ the\ staff|foxtrot\ voucher\ benefit\ for\ all\ the\ employees|foxtrot\ voucher\ benefits\ for\ all\ the\ employees|foxtrot\ voucher\ benefit\ perks|foxtrot\ voucher\ benefits\ perks|foxtrot\ voucher\ benefit\ weekly|foxtrot\ voucher\ benefits\ weekly|foxtrot\ voucher\ benefit\ \$700|foxtrot\ voucher\ benefits\ \$700|foxtrot\ voucher\ benefit\ \$500|foxtrot\ voucher\ benefits\ \$500|foxtrot\ voucher\ benefit\ worth\ \$950|foxtrot\ voucher\ benefits\ worth\ \$950|foxtrot\ voucher\ benefit\ worth\ \$700|foxtrot\ voucher\ benefits\ worth\ \$700|foxtrot\ voucher\ benefit\ up\ to\ \$700|foxtrot\ voucher\ benefits\ up\ to\ \$700|foxtrot\ voucher\ benefit\ for\ sons|foxtrot\ voucher\ benefits\ for\ sons|foxtrot\ voucher\ benefit\ for\ daughters|foxtrot\ voucher\ benefits\ for\ daughters|foxtrot\ voucher\ benefit\ for\ siblings|foxtrot\ voucher\ benefits\ for\ siblings|foxtrot\ voucher\ benefit\ for\ brothers|foxtrot\ voucher\ benefits\ for\ brothers|foxtrot\ voucher\ benefit\ for\ sisters|foxtrot\ voucher\ benefits\ for\ sisters|foxtrot\ voucher\ benefit\ for\ husbands|foxtrot\ voucher\ benefits\ for\ husbands|foxtrot\ voucher\ benefit\ for\ wives|foxtrot\ voucher\ benefits\ for\ wives|foxtrot\ voucher\ benefit\ for\ grandchildren|foxtrot\ voucher\ benefits\ for\ grandchildren|foxtrot\ voucher\ benefit\ for\ nieces|foxtrot\ voucher\ benefits\ for\ nieces|foxtrot\ voucher\ benefit\ for\ nephews|foxtrot\ voucher\ benefits\ for\ nephews|foxtrot\ voucher\ benefit\ for\ uncles|foxtrot\ voucher\ benefits\ for\ uncles|foxtrot\ voucher\ benefit\ for\ aunts|foxtrot\ voucher\ benefits\ for\ aunts|foxtrot\ voucher\ benefit\ for\ cousins|foxtrot\ voucher\ benefits\ for\ cousins|foxtrot\ voucher\ benefit\ wallet|foxtrot\ voucher\ benefits\ wallet|foxtrot\ voucher\ benefit\ gift|foxtrot\ voucher\ benefits\ gift|foxtrot\ voucher\ benefit\ coupon|foxtrot\ voucher\ benefits\ coupon|foxtrot\ voucher\ benefit\ deal|foxtrot\ voucher\ benefits\ deal|foxtrot\ voucher\ benefit\ credit\ card|foxtrot\ voucher\ benefits\ credit\ card|foxtrot\ voucher\ benefit\ gift\ card|foxtrot\ voucher\ benefits\ gift\ card|foxtrot\ voucher\ benefit\ \$2000|foxtrot\ voucher\ benefits\ \$2000|foxtrot\ voucher\ benefit\ worth\ \$2000|foxtrot\ voucher\ benefits\ worth\ \$2000|foxtrot\ voucher\ benefit\ up\ to\ \$2000|foxtrot\ voucher\ benefits\ up\ to\ \$2000|foxtrot\ voucher\ benefit\ \$325|foxtrot\ voucher\ benefits\ \$325|foxtrot\ voucher\ benefit\ \$375|foxtrot\ voucher\ benefits\ \$375|foxtrot\ voucher\ benefit…|foxtrot\ voucher\ benefits…|foxtrot\ voucher\ benefit\ …|foxtrot\ voucher\ benefits\ …|foxtrot\ voucher\ benefit\-|foxtrot\ voucher\ benefits\-|foxtrot\ voucher\ benefit\ \-|foxtrot\ voucher\ benefits\ \-|foxtrot\ voucher\ benefit–|foxtrot\ voucher\ benefits–|foxtrot\ voucher\ benefit—|foxtrot\ voucher\ benefits—|foxtrot\ voucher\ benefit\ wallet\ for\ employees|foxtrot\ voucher\ benefits\ wallet\ for\ employees|foxtrot\ voucher\ benefit\ wallet\ for\ staff|foxtrot\ voucher\ benefits\ wallet\ for\ staff|foxtrot\ voucher\ benefit\ for\ in\-laws|foxtrot\ voucher\ benefits\ for\ in\-laws|foxtrot\ voucher\ benefit\ for\ stepchildren|foxtrot\ voucher\ benefits\ for\ stepchildren|foxtrot\ voucher\ benefit\ for\ stepkids|foxtrot\ voucher\ benefits\ for\ stepkids|foxtrot\ voucher\ benefit\ for\ foster\ children|foxtrot\ voucher\ benefits\ for\ foster\ children|foxtrot\ voucher\ benefit\ for\ adopted\ children|foxtrot\ voucher\ benefits\ for\ adopted\ children|foxtrot\ voucher\ benefit\ for\ godchildren|foxtrot\ voucher\ benefits\ for\ godchildren|foxtrot\ voucher\ benefit\ for\ grandsons|foxtrot\ voucher\ benefits\ for\ grandsons|foxtrot\ voucher\ benefit\ for\ granddaughters|foxtrot\ voucher\ benefits\ for\ granddaughters|foxtrot\ voucher\ benefit\ for\ great\-grandchildren|foxtrot\ voucher\ benefits\ for\ great\-grandchildren|foxtrot\ voucher\ benefit\ for\ parents\-in\-law|foxtrot\ voucher\ benefits\ for\ parents\-in\-law|foxtrot\ voucher\ benefit\ for\ mothers\-in\-law|foxtrot\ voucher\ benefits\ for\ mothers\-in\-law|foxtrot\ voucher\ benefit\ for\ fathers\-in\-law|foxtrot\ voucher\ benefits\ for\ fathers\-in\-law|foxtrot\ voucher\ benefit\ for\ sisters\-in\-law|foxtrot\ voucher\ benefits\ for\ sisters\-in\-law|foxtrot\ voucher\ benefit\ for\ brothers\-in\-law|foxtrot\ voucher\ benefits\ for\ brothers\-in\-law|foxtrot\ voucher\ benefit\ check|foxtrot\ voucher\ benefits\ check|foxtrot\ voucher\ benefit\ payout|foxtrot\ voucher\ benefits\ payout|foxtrot\ voucher\ benefit\ app|foxtrot\ voucher\ benefits\ app|foxtrot\ voucher\ benefit\ portal|foxtrot\ voucher\ benefits\ portal|foxtrot\ voucher\ benefit\ account|foxtrot\ voucher\ benefits\ account|foxtrot\ voucher\ benefit\ balance|foxtrot\ voucher\ benefits\ balance|foxtrot\ voucher\ benefit\ \$2500|foxtrot\ voucher\ benefits\ \$2500|foxtrot\ voucher\ benefit\ worth\ \$2500|foxtrot\ voucher\ benefits\ worth\ \$2500|foxtrot\ voucher\ benefit\ up\ to\ \$2500|foxtrot\ voucher\ benefits\ up\ to\ \$2500|foxtrot\ voucher\ benefit\ \$100|foxtrot\ voucher\ benefits\ \$100|foxtrot\ voucher\ benefit\ \$425|foxtrot\ voucher\ benefits\ \$425|foxtrot\ voucher\ benefit\ \$475|foxtrot\ voucher\ benefits\ \$475|foxtrot\ voucher\ benefit\ each\ month|foxtrot\ voucher\ benefits\ each\ month|foxtrot\ voucher\ benefit\ every\ month|foxtrot\ voucher\ benefits\ every\ month|foxtrot\ voucher\ benefit\ each\ year|foxtrot\ voucher\ benefits\ each\ year|foxtrot\ voucher\ benefit\ every\ year|foxtrot\ voucher\ benefits\ every\ year|foxtrot\ voucher\ benefit\ each\ week|foxtrot\ voucher\ benefits\ each\ week|foxtrot\ voucher\ benefit\ every\ week|foxtrot\ voucher\ benefits\ every\ week|foxtrot\ voucher\ benefit\ each\ day|foxtrot\ voucher\ benefits\ each\ day|foxtrot\ voucher\ benefit\ every\ day|foxtrot\ voucher\ benefits\ every\ day|foxtrot\ voucher\ benefit\ per\ week|foxtrot\ voucher\ benefits\ per\ week|foxtrot\ voucher\ benefit\ per\ day|foxtrot\ voucher\ benefits\ per\ day|foxtrot\ voucher\ benefit;|foxtrot\ voucher\ benefits;|foxtrot\ voucher\ benefit,|foxtrot\ voucher\ benefits,|foxtrot\ voucher\ benefit\ check\ for\ employees|foxtrot\ voucher\ benefits\ check\ for\ employees|foxtrot\ voucher\ benefit\ account\ for\ staff|foxtrot\ voucher\ benefits\ account\ for\ staff|free\ foxtrot\ voucher\ benefits\ for\ all\ staff|free\ foxtrot\ voucher\ benefit\ for\ all\ employees|free\ foxtrot\ voucher\ benefits\ for\ all\ employees|free\ foxtrot\ voucher\ benefits\ for\ team|free\ foxtrot\ voucher\ benefit\ for\ volunteers|free\ foxtrot\ voucher\ benefits\ for\ volunteers|free\ foxtrot\ voucher\ benefit\ for\ workers|free\ foxtrot\ voucher\ benefits\ for\ workers|free\ foxtrot\ voucher\ benefit\ for\ everyone|free\ foxtrot\ voucher\ benefits\ for\ everyone|free\ foxtrot\ voucher\ benefit\ for\ team\ members|free\ foxtrot\ voucher\ benefits\ for\ team\ members|free\ foxtrot\ voucher\ benefit\ for\ colleagues|free\ foxtrot\ voucher\ benefits\ for\ colleagues|includes\ foxtrot\ voucher\ benefit\ for\ staff|includes\ foxtrot\ voucher\ benefits\ for\ staff|includes\ foxtrot\ voucher\ benefit\ for\ employees|includes\ foxtrot\ voucher\ benefits\ for\ employees|includes\ foxtrot\ voucher\ benefit\ for\ all\ staff|includes\ foxtrot\ voucher\ benefits\ for\ all\ staff|includes\ foxtrot\ voucher\ benefit\ for\ all\ employees|includes\ foxtrot\ voucher\ benefits\ for\ all\ employees|includes\ foxtrot\ voucher\ benefit\ for\ team|includes\ foxtrot\ voucher\ benefits\ for\ team|includes\ foxtrot\ voucher\ benefit\ for\ volunteers|includes\ foxtrot\ voucher\ benefits\ for\ volunteers|includes\ foxtrot\ voucher\ benefit\ for\ workers|includes\ foxtrot\ voucher\ benefits\ for\ workers|includes\ foxtrot\ voucher\ benefit\ for\ everyone|includes\ foxtrot\ voucher\ benefits\ for\ everyone|includes\ foxtrot\ voucher\ benefit\ for\ team\ members|includes\ foxtrot\ voucher\ benefits\ for\ team\ members|includes\ foxtrot\ voucher\ benefit\ for\ colleagues|includes\ foxtrot\ voucher\ benefits\ for\ colleagues|with\ foxtrot\ voucher\ benefit\ for\ staff|with\ foxtrot\ voucher\ benefits\ for\ staff|with\ foxtrot\ voucher\ benefit\ for\ employees|with\ foxtrot\ voucher\ benefits\ for\ employees|with\ foxtrot\ voucher\ benefit\ for\ all\ staff|with\ foxtrot\ voucher\ benefits\ for\ all\ staff|with\ foxtrot\ voucher\ benefit\ for\ all\ employees|with\ foxtrot\ voucher\ benefits\ for\ all\ employees|with\ foxtrot\ voucher\ benefit\ for\ team|with\ foxtrot\ voucher\ benefits\ for\ team|with\ foxtrot\ voucher\ benefit\ for\ volunteers|with\ foxtrot\ voucher\ benefits\ for\ volunteers|with\ foxtrot\ voucher\ benefit\ for\ workers|with\ foxtrot\ voucher\ benefits\ for\ workers|with\ foxtrot\ voucher\ benefit\ for\ everyone|with\ foxtrot\ voucher\ benefits\ for\ everyone|with\ foxtrot\ voucher\ benefit\ for\ team\ members|with\ foxtrot\ voucher\ benefits\ for\ team\ members|with\ foxtrot\ voucher\ benefit\ for\ colleagues|with\ foxtrot\ voucher\ benefits\ for\ colleagues|our\ foxtrot\ voucher\ benefits\ for\ employees|our\ foxtrot\ voucher\ benefit\ for\ all\ staff|our\ foxtrot\ voucher\ benefits\ for\ all\ staff|our\ foxtrot\ voucher\ benefit\ for\ all\ employees|our\ foxtrot\ voucher\ benefits\ for\ all\ employees|our\ foxtrot\ voucher\ benefits\ for\ team|our\ foxtrot\ voucher\ benefit\ for\ volunteers|our\ foxtrot\ voucher\ benefits\ for\ volunteers|our\ foxtrot\ voucher\ benefit\ for\ workers|our\ foxtrot\ voucher\ benefits\ for\ workers|our\ foxtrot\ voucher\ benefit\ for\ everyone|our\ foxtrot\ voucher\ benefits\ for\ everyone|our\ foxtrot\ voucher\ benefit\ for\ team\ members|our\ foxtrot\ voucher\ benefits\ for\ team\ members|our\ foxtrot\ voucher\ benefit\ for\ colleagues|our\ foxtrot\ voucher\ benefits\ for\ colleagues|your\ foxtrot\ voucher\ benefits\ for\ staff|your\ foxtrot\ voucher\ benefit\ for\ employees|your\ foxtrot\ voucher\ benefits\ for\ employees|your\ foxtrot\ voucher\ benefit\ for\ all\ staff|your\ foxtrot\ voucher\ benefits\ for\ all\ staff|your\ foxtrot\ voucher\ benefit\ for\ all\ employees|your\ foxtrot\ voucher\ benefits\ for\ all\ employees|your\ foxtrot\ voucher\ benefit\ for\ team|your\ foxtrot\ voucher\ benefits\ for\ team|your\ foxtrot\ voucher\ benefit\ for\ volunteers|your\ foxtrot\ voucher\ benefits\ for\ volunteers|your\ foxtrot\ voucher\ benefit\ for\ workers|your\ foxtrot\ voucher\ benefits\ for\ workers|your\ foxtrot\ voucher\ benefit\ for\ everyone|your\ foxtrot\ voucher\ benefits\ for\ everyone|your\ foxtrot\ voucher\ benefit\ for\ team\ members|your\ foxtrot\ voucher\ benefits\ for\ team\ members|your\ foxtrot\ voucher\ benefit\ for\ colleagues|your\ foxtrot\ voucher\ benefits\ for\ colleagues|foxtrot\ voucher\ benefit\ for\ widows|foxtrot\ voucher\ benefits\ for\ widows|foxtrot\ voucher\ benefit\ for\ widowers|foxtrot\ voucher\ benefits\ for\ widowers|foxtrot\ voucher\ benefit\ for\ orphans|foxtrot\ voucher\ benefits\ for\ orphans|foxtrot\ voucher\ benefit\ for\ foster\ parents|foxtrot\ voucher\ benefits\ for\ foster\ parents|foxtrot\ voucher\ benefit\ for\ single\ parents|foxtrot\ voucher\ benefits\ for\ single\ parents|foxtrot\ voucher\ benefit\ for\ new\ parents|foxtrot\ voucher\ benefits\ for\ new\ parents|foxtrot\ voucher\ benefit\ for\ expecting\ mothers|foxtrot\ voucher\ benefits\ for\ expecting\ mothers|foxtrot\ voucher\ benefit\ for\ pregnant\ women|foxtrot\ voucher\ benefits\ for\ pregnant\ women|foxtrot\ voucher\ benefit\ helpline|foxtrot\ voucher\ benefits\ helpline|foxtrot\ voucher\ benefit\ hotline|foxtrot\ voucher\ benefits\ hotline|foxtrot\ voucher\ benefit\ center|foxtrot\ voucher\ benefits\ center|foxtrot\ voucher\ benefit\ centre|foxtrot\ voucher\ benefits\ centre|foxtrot\ voucher\ benefit\ office|foxtrot\ voucher\ benefits\ office|foxtrot\ voucher\ benefit\ desk|foxtrot\ voucher\ benefits\ desk|foxtrot\ voucher\ benefit\ line|foxtrot\ voucher\ benefits\ line|foxtrot\ voucher\ benefit\ \$3000|foxtrot\ voucher\ benefits\ \$3000|foxtrot\ voucher\ benefit\ worth\ \$3000|foxtrot\ voucher\ benefits\ worth\ \$3000|foxtrot\ voucher\ benefit\ up\ to\ \$3000|foxtrot\ voucher\ benefits\ up\ to\ \$3000|foxtrot\ voucher\ benefit\ \$525|foxtrot\ voucher\ benefits\ \$525|foxtrot\ voucher\ benefit\ \$575|foxtrot\ voucher\ benefits\ \$575|foxtrot\ voucher\ benefit\ twice\ a\ month|foxtrot\ voucher\ benefits\ twice\ a\ month|foxtrot\ voucher\ benefit\ twice\ a\ year|foxtrot\ voucher\ benefits\ twice\ a\ year|foxtrot\ voucher\ benefit\ once\ a\ month|foxtrot\ voucher\ benefits\ once\ a\ month|foxtrot\ voucher\ benefit\ once\ a\ year|foxtrot\ voucher\ benefits\ once\ a\ year|foxtrot\ voucher\ benefit\.\.|foxtrot\ voucher\ benefits\.\.|free\ foxtrot\-voucher\ benefit|free\ foxtrot\-voucher\ benefits|includes\ foxtrot\-voucher\ benefit|includes\ foxtrot\-voucher\ benefits|with\ foxtrot\-voucher\ benefit|with\ foxtrot\-voucher\ benefits|our\ foxtrot\-voucher\ benefit|our\ foxtrot\-voucher\ benefits|your\ foxtrot\-voucher\ benefit|your\ foxtrot\-voucher\ benefits|a\ foxtrot\-voucher\ benefits|the\ foxtrot\-voucher\ benefit|monthly\ foxtrot\-voucher\ benefit|monthly\ foxtrot\-voucher\ benefits|annual\ foxtrot\-voucher\ benefit|annual\ foxtrot\-voucher\ benefits|generous\ foxtrot\-voucher\ benefit|generous\ foxtrot\-voucher\ benefits|paid\ foxtrot\-voucher\ benefit|paid\ foxtrot\-voucher\ benefits|foxtrot\-voucher\ benefits\ for\ employees|foxtrot\-voucher\ benefits\ for\ all\ staff|foxtrot\-voucher\ benefits\ for\ all\ employees|foxtrot\-voucher\ benefits\ for\ team|foxtrot\-voucher\ benefit\ for\ volunteers|foxtrot\-voucher\ benefits\ for\ volunteers|foxtrot\-voucher\ benefit\ for\ workers|foxtrot\-voucher\ benefits\ for\ workers|foxtrot\-voucher\ benefit\ for\ everyone|foxtrot\-voucher\ benefits\ for\ everyone|foxtrot\-voucher\ benefit\ for\ team\ members|foxtrot\-voucher\ benefits\ for\ team\ members|foxtrot\-voucher\ benefit\ for\ colleagues|foxtrot\-voucher\ benefits\ for\ colleagues|foxtrot\-voucher\ benefit\ for\ contractors|foxtrot\-voucher\ benefits\ for\ contractors|foxtrot\-voucher\ benefit\ for\ interns|foxtrot\-voucher\ benefits\ for\ interns|foxtrot\-voucher\ benefit\ package|foxtrot\-voucher\ benefits\ package|foxtrot\-voucher\ benefit\ scheme|foxtrot\-voucher\ benefits\ scheme|foxtrot\-voucher\ benefit\ policy|foxtrot\-voucher\ benefits\ policy|foxtrot\-voucher\ benefit\ perk|foxtrot\-voucher\ benefits\ perk|foxtrot\-voucher\ benefit\ options|foxtrot\-voucher\ benefits\ options|foxtrot\ voucher\ benefit\ \$3500|foxtrot\ voucher\ benefits\ \$3500|foxtrot\ voucher\ benefit\ worth\ \$3500|foxtrot\ voucher\ benefits\ worth\ \$3500|foxtrot\ voucher\ benefit\ up\ to\ \$3500|foxtrot\ voucher\ benefits\ up\ to\ \$3500|foxtrot\ voucher\ benefit\ \$625|foxtrot\ voucher\ benefits\ \$625|foxtrot\ voucher\ benefit\ \$675|foxtrot\ voucher\ benefits\ \$675|foxtrot\ voucher\ benefit\ for\ stepparents|foxtrot\ voucher\ benefits\ for\ stepparents|foxtrot\ voucher\ benefit\ for\ stepmothers|foxtrot\ voucher\ benefits\ for\ stepmothers|foxtrot\ voucher\ benefit\ for\ stepfathers|foxtrot\ voucher\ benefits\ for\ stepfathers|foxtrot\ voucher\ benefit\ for\ godparents|foxtrot\ voucher\ benefits\ for\ godparents|foxtrot\ voucher\ benefit\ for\ godmothers|foxtrot\ voucher\ benefits\ for\ godmothers|foxtrot\ voucher\ benefit\ for\ godfathers|foxtrot\ voucher\ benefits\ for\ godfathers|foxtrot\ voucher\ benefit\ for\ boyfriends|foxtrot\ voucher\ benefits\ for\ boyfriends|foxtrot\ voucher\ benefit\ for\ girlfriends|foxtrot\ voucher\ benefits\ for\ girlfriends|foxtrot\ voucher\ benefit\ marketplace|foxtrot\ voucher\ benefits\ marketplace|foxtrot\ voucher\ benefit\ store|foxtrot\ voucher\ benefits\ store|foxtrot\ voucher\ benefit\ shop|foxtrot\ voucher\ benefits\ shop|foxtrot\ voucher\ benefit\ catalog|foxtrot\ voucher\ benefits\ catalog|foxtrot\ voucher\ benefit\ catalogue|foxtrot\ voucher\ benefits\ catalogue|foxtrot\ voucher\ benefit\ directory|foxtrot\ voucher\ benefits\ directory|foxtrot\ voucher\ benefit\ guide|foxtrot\ voucher\ benefits\ guide|foxtrot\ voucher\ benefit\ handbook|foxtrot\ voucher\ benefits\ handbook|foxtrot\ voucher\ benefit\ every\ other\ month|foxtrot\ voucher\ benefits\ every\ other\ month|foxtrot\ voucher\ benefit\ every\ other\ year|foxtrot\ voucher\ benefits\ every\ other\ year|foxtrot\ voucher\ benefit\ every\ other\ week|foxtrot\ voucher\ benefits\ every\ other\ week|foxtrot\ voucher\ benefit\ twice\ weekly|foxtrot\ voucher\ benefits\ twice\ weekly|foxtrot\ voucher\ benefit\ twice\ monthly|foxtrot\ voucher\ benefits\ twice\ monthly|foxtrot\ voucher\ benefit\ twice\ yearly|foxtrot\ voucher\ benefits\ twice\ yearly|foxtrot\ voucher\ benefit\ once\ weekly|foxtrot\ voucher\ benefits\ once\ weekly|foxtrot\ voucher\ benefits\.\.\.|"foxtrot\ voucher\ benefit"|"foxtrot\ voucher\ benefits"|'foxtrot\ voucher\ benefit'|'foxtrot\ voucher\ benefits'|“foxtrot\ voucher\ benefit”|“foxtrot\ voucher\ benefits”|‘foxtrot\ voucher\ benefit’|‘foxtrot\ voucher\ benefits’|\[foxtrot\ voucher\ benefit\]|\[foxtrot\ voucher\ benefits\]|\{foxtrot\ voucher\ benefit\}|\{foxtrot\ voucher\ benefits\}|«foxtrot\ voucher\ benefit»|«foxtrot\ voucher\ benefits»|\(foxtrot\ voucher\ benefit|\(foxtrot\ voucher\ benefits|\[foxtrot\ voucher\ benefit|\[foxtrot\ voucher\ benefits|foxtrot​\ voucher\ benefit|foxtrot​\ voucher\ benefits|foxtrot\ voucher\ bene​fit|foxtrot\ voucher\ bene​fits|foxtrot‌\ voucher\ benefit|foxtrot‌\ voucher\ benefits|foxtrot\ voucher\ bene‌fit|foxtrot\ voucher\ bene‌fits|foxtrot‍\ voucher\ benefit|foxtrot‍\ voucher\ benefits|foxtrot\ voucher\ bene‍fit|foxtrot\ voucher\ bene‍fits|foxtrot­\ voucher\ benefit|foxtrot­\ voucher\ benefits|foxtrot\ voucher\ bene­fit|foxtrot\ voucher\ bene­fits|foxtrot⁠\ voucher\ benefit|foxtrot⁠\ voucher\ benefits|foxtrot\ voucher\ bene⁠fit|foxtrot\ voucher\ bene⁠fits|foxtrot﻿\ voucher\ benefit|foxtrot﻿\ voucher\ benefits|foxtrot\ voucher\ bene﻿fit|foxtrot\ voucher\ bene﻿fits|foxtrot\ voucher\ benefit\ \&\ perks|foxtrot\ voucher\ benefits\ \&\ perks|foxtrot\ voucher\ benefit\ \+\ perks|foxtrot\ voucher\ benefits\ \+\ perks|foxtrot\ voucher\ benefit\ \&\ benefits|foxtrot\ voucher\ benefits\ \&\ benefits|foxtrot\ voucher\ benefit\ \+\ benefits|foxtrot\ voucher\ benefits\ \+\ benefits|foxtrot\ voucher\ benefit\ \&\ extras|foxtrot\ voucher\ benefits\ \&\ extras|foxtrot\ voucher\ benefit\ \+\ extras|foxtrot\ voucher\ benefits\ \+\ extras|plus\ foxtrot\ voucher\ benefit|plus\ foxtrot\ voucher\ benefits|plus\ foxtrot\ voucher\ benefit\ program|plus\ foxtrot\ voucher\ benefits\ program|also\ foxtrot\ voucher\ benefit|also\ foxtrot\ voucher\ benefits|also\ foxtrot\ voucher\ benefit\ program|also\ foxtrot\ voucher\ benefits\ program|our\ foxtrot\ voucher\ benefit\ scheme|our\ foxtrot\ voucher\ benefits\ scheme|our\ foxtrot\ voucher\ benefit\ perk|our\ foxtrot\ voucher\ benefits\ perk|your\ foxtrot\ voucher\ benefits\ program|your\ foxtrot\ voucher\ benefits\ plan|your\ foxtrot\ voucher\ benefit\ package|your\ foxtrot\ voucher\ benefits\ package|your\ foxtrot\ voucher\ benefit\ scheme|your\ foxtrot\ voucher\ benefits\ scheme|your\ foxtrot\ voucher\ benefit\ perk|your\ foxtrot\ voucher\ benefits\ perk|the\ foxtrot\ voucher\ benefits\ program|the\ foxtrot\ voucher\ benefits\ scheme|the\ foxtrot\ voucher\ benefits\ perk|a\ foxtrot\ voucher\ benefits\ scheme|a\ foxtrot\ voucher\ benefits\ perk|free\ foxtrot\ voucher\ benefit\ package|free\ foxtrot\ voucher\ benefits\ package|free\ foxtrot\ voucher\ benefit\ scheme|free\ foxtrot\ voucher\ benefits\ scheme|free\ foxtrot\ voucher\ benefit\ perk|free\ foxtrot\ voucher\ benefits\ perk|staff\ foxtrot\ voucher\ benefits\ program|staff\ foxtrot\ voucher\ benefit\ plan|staff\ foxtrot\ voucher\ benefits\ plan|staff\ foxtrot\ voucher\ benefit\ package|staff\ foxtrot\ voucher\ benefits\ package|staff\ foxtrot\ voucher\ benefit\ scheme|staff\ foxtrot\ voucher\ benefits\ scheme|staff\ foxtrot\ voucher\ benefit\ perk|staff\ foxtrot\ voucher\ benefits\ perk|employee\ foxtrot\ voucher\ benefits\ plan|employee\ foxtrot\ voucher\ benefit\ package|employee\ foxtrot\ voucher\ benefits\ package|employee\ foxtrot\ voucher\ benefit\ scheme|employee\ foxtrot\ voucher\ benefits\ scheme|employee\ foxtrot\ voucher\ benefit\ perk|employee\ foxtrot\ voucher\ benefits\ perk|monthly\ foxtrot\ voucher\ benefit\ scheme|monthly\ foxtrot\ voucher\ benefits\ scheme|monthly\ foxtrot\ voucher\ benefit\ perk|monthly\ foxtrot\ voucher\ benefits\ perk|annual\ foxtrot\ voucher\ benefits\ program|annual\ foxtrot\ voucher\ benefits\ plan|annual\ foxtrot\ voucher\ benefits\ package|annual\ foxtrot\ voucher\ benefit\ scheme|annual\ foxtrot\ voucher\ benefits\ scheme|annual\ foxtrot\ voucher\ benefit\ perk|annual\ foxtrot\ voucher\ benefits\ perk|generous\ foxtrot\ voucher\ benefits\ plan|generous\ foxtrot\ voucher\ benefits\ package|generous\ foxtrot\ voucher\ benefit\ scheme|generous\ foxtrot\ voucher\ benefits\ scheme|generous\ foxtrot\ voucher\ benefit\ perk|generous\ foxtrot\ voucher\ benefits\ perk|paid\ foxtrot\ voucher\ benefit\ program|paid\ foxtrot\ voucher\ benefits\ program|paid\ foxtrot\ voucher\ benefit\ plan|paid\ foxtrot\ voucher\ benefits\ plan|paid\ foxtrot\ voucher\ benefit\ package|paid\ foxtrot\ voucher\ benefits\ package|paid\ foxtrot\ voucher\ benefit\ scheme|paid\ foxtrot\ voucher\ benefits\ scheme|paid\ foxtrot\ voucher\ benefit\ perk|paid\ foxtrot\ voucher\ benefits\ perk|includes\ foxtrot\ voucher\ benefits\ program|includes\ foxtrot\ voucher\ benefit\ plan|includes\ foxtrot\ voucher\ benefits\ plan|includes\ foxtrot\ voucher\ benefit\ package|includes\ foxtrot\ voucher\ benefits\ package|includes\ foxtrot\ voucher\ benefit\ scheme|includes\ foxtrot\ voucher\ benefits\ scheme|includes\ foxtrot\ voucher\ benefit\ perk|includes\ foxtrot\ voucher\ benefits\ perk|with\ foxtrot\ voucher\ benefit\ program|with\ foxtrot\ voucher\ benefits\ program|with\ foxtrot\ voucher\ benefit\ plan|with\ foxtrot\ voucher\ benefits\ plan|with\ foxtrot\ voucher\ benefit\ package|with\ foxtrot\ voucher\ benefits\ package|with\ foxtrot\ voucher\ benefit\ scheme|with\ foxtrot\ voucher\ benefits\ scheme|with\ foxtrot\ voucher\ benefit\ perk|with\ foxtrot\ voucher\ benefits\ perk|foxtrot\ voucher\ benefit\ for\ fiances|foxtrot\ voucher\ benefits\ for\ fiances|foxtrot\ voucher\ benefit\ for\ fiancees|foxtrot\ voucher\ benefits\ for\ fiancees|foxtrot\ voucher\ benefit\ for\ roommates|foxtrot\ voucher\ benefits\ for\ roommates|foxtrot\ voucher\ benefit\ for\ housemates|foxtrot\ voucher\ benefits\ for\ housemates|foxtrot\ voucher\ benefit\ for\ neighbors|foxtrot\ voucher\ benefits\ for\ neighbors|foxtrot\ voucher\ benefit\ for\ neighbours|foxtrot\ voucher\ benefits\ for\ neighbours|foxtrot\ voucher\ benefit\ for\ guests|foxtrot\ voucher\ benefits\ for\ guests|foxtrot\ voucher\ benefit\ for\ visitors|foxtrot\ voucher\ benefits\ for\ visitors|foxtrot\ voucher\ benefit\ lounge|foxtrot\ voucher\ benefits\ lounge|foxtrot\ voucher\ benefit\ room|foxtrot\ voucher\ benefits\ room|foxtrot\ voucher\ benefit\ space|foxtrot\ voucher\ benefits\ space|foxtrot\ voucher\ benefit\ area|foxtrot\ voucher\ benefits\ area|foxtrot\ voucher\ benefit\ zone|foxtrot\ voucher\ benefits\ zone|foxtrot\ voucher\ benefit\ corner|foxtrot\ voucher\ benefits\ corner|foxtrot\ voucher\ benefit\ hub|foxtrot\ voucher\ benefits\ hub|foxtrot\ voucher\ benefit\ club|foxtrot\ voucher\ benefits\ club|foxtrot\ voucher\ benefit\ \$4000|foxtrot\ voucher\ benefits\ \$4000|foxtrot\ voucher\ benefit\ worth\ \$4000|foxtrot\ voucher\ benefits\ worth\ \$4000|foxtrot\ voucher\ benefit\ up\ to\ \$4000|foxtrot\ voucher\ benefits\ up\ to\ \$4000|foxtrot\ voucher\ benefit\ \$725|foxtrot\ voucher\ benefits\ \$725|foxtrot\ voucher\ benefit\ \$775|foxtrot\ voucher\ benefits\ \$775|foxtrot\ voucher\ benefit\ every\ fortnight|foxtrot\ voucher\ benefits\ every\ fortnight|foxtrot\ voucher\ benefit\ fortnightly|foxtrot\ voucher\ benefits\ fortnightly|foxtrot\ voucher\ benefit\ biweekly|foxtrot\ voucher\ benefits\ biweekly|foxtrot\ voucher\ benefit\ every\ two\ weeks|foxtrot\ voucher\ benefits\ every\ two\ weeks|foxtrot\ voucher\ benefit\ every\ two\ months|foxtrot\ voucher\ benefits\ every\ two\ months|foxtrot\ voucher\ benefit\~|foxtrot\ voucher\ benefits\~|foxtrot\ voucher\ benefit\*|foxtrot\ voucher\ benefits\*|foxtrot\ voucher\ benefit\ for\ landlords|foxtrot\ voucher\ benefits\ for\ landlords|foxtrot\ voucher\ benefit\ for\ landladies|foxtrot\ voucher\ benefits\ for\ landladies|foxtrot\ voucher\ benefit\ for\ tenants|foxtrot\ voucher\ benefits\ for\ tenants|foxtrot\ voucher\ benefit\ for\ renters|foxtrot\ voucher\ benefits\ for\ renters|foxtrot\ voucher\ benefit\ for\ homeowners|foxtrot\ voucher\ benefits\ for\ homeowners|foxtrot\ voucher\ benefit\ for\ residents|foxtrot\ voucher\ benefits\ for\ residents|foxtrot\ voucher\ benefit\ for\ occupants|foxtrot\ voucher\ benefits\ for\ occupants|foxtrot\ voucher\ benefit\ for\ dwellers|foxtrot\ voucher\ benefits\ for\ dwellers|foxtrot\ voucher\ benefit\ for\ lodgers|foxtrot\ voucher\ benefits\ for\ lodgers|foxtrot\ voucher\ benefit\ for\ boarders|foxtrot\ voucher\ benefits\ for\ boarders|foxtrot\ voucher\ benefit\ arena|foxtrot\ voucher\ benefits\ arena|foxtrot\ voucher\ benefit\ stadium|foxtrot\ voucher\ benefits\ stadium|foxtrot\ voucher\ benefit\ venue|foxtrot\ voucher\ benefits\ venue|foxtrot\ voucher\ benefit\ campus|foxtrot\ voucher\ benefits\ campus|foxtrot\ voucher\ benefit\ facility|foxtrot\ voucher\ benefits\ facility|foxtrot\ voucher\ benefit\ complex|foxtrot\ voucher\ benefits\ complex|foxtrot\ voucher\ benefit\ pavilion|foxtrot\ voucher\ benefits\ pavilion|foxtrot\ voucher\ benefit\ terrace|foxtrot\ voucher\ benefits\ terrace|foxtrot\ voucher\ benefit\ balcony|foxtrot\ voucher\ benefits\ balcony|foxtrot\ voucher\ benefit\ deck|foxtrot\ voucher\ benefits\ deck|foxtrot\ voucher\ benefit\ patio|foxtrot\ voucher\ benefits\ patio|foxtrot\ voucher\ benefit\ \$4500|foxtrot\ voucher\ benefits\ \$4500|foxtrot\ voucher\ benefit\ worth\ \$4500|foxtrot\ voucher\ benefits\ worth\ \$4500|foxtrot\ voucher\ benefit\ up\ to\ \$4500|foxtrot\ voucher\ benefits\ up\ to\ \$4500|foxtrot\ voucher\ benefit\ \$825|foxtrot\ voucher\ benefits\ \$825|foxtrot\ voucher\ benefit\ \$875|foxtrot\ voucher\ benefits\ \$875|foxtrot\ voucher\ benefit\ each\ quarter|foxtrot\ voucher\ benefits\ each\ quarter|foxtrot\ voucher\ benefit\ per\ quarter|foxtrot\ voucher\ benefits\ per\ quarter|foxtrot\ voucher\ benefit\ every\ semester|foxtrot\ voucher\ benefits\ every\ semester|foxtrot\ voucher\ benefit\ each\ semester|foxtrot\ voucher\ benefits\ each\ semester|foxtrot\ voucher\ benefit\ per\ semester|foxtrot\ voucher\ benefits\ per\ semester|foxtrot\ voucher\ benefit\ every\ trimester|foxtrot\ voucher\ benefits\ every\ trimester|foxtrot\ voucher\ benefit\^|foxtrot\ voucher\ benefits\^|foxtrot\ voucher\ benefit\#|foxtrot\ voucher\ benefits\#|foxtrot\ voucher\ benefit@|foxtrot\ voucher\ benefits@|•foxtrot\ voucher\ benefit|•foxtrot\ voucher\ benefits|\*\ foxtrot\ voucher\ benefit|\*\ foxtrot\ voucher\ benefits|>\ foxtrot\ voucher\ benefit|>\ foxtrot\ voucher\ benefits|—\ foxtrot\ voucher\ benefit|—\ foxtrot\ voucher\ benefits|–\ foxtrot\ voucher\ benefit|–\ foxtrot\ voucher\ benefits|enjoy\ foxtrot\ voucher\ benefit|enjoy\ foxtrot\ voucher\ benefits|enjoy\ foxtrot\ voucher\ benefit\ program|enjoy\ foxtrot\ voucher\ benefits\ program|get\ foxtrot\ voucher\ benefit|get\ foxtrot\ voucher\ benefits|get\ foxtrot\ voucher\ benefit\ program|get\ foxtrot\ voucher\ benefits\ program|receive\ foxtrot\ voucher\ benefit|receive\ foxtrot\ voucher\ benefits|receive\ foxtrot\ voucher\ benefit\ program|receive\ foxtrot\ voucher\ benefits\ program|offering\ foxtrot\ voucher\ benefit|offering\ foxtrot\ voucher\ benefits|offering\ foxtrot\ voucher\ benefit\ program|offering\ foxtrot\ voucher\ benefits\ program|providing\ foxtrot\ voucher\ benefit|providing\ foxtrot\ voucher\ benefits|providing\ foxtrot\ voucher\ benefit\ program|providing\ foxtrot\ voucher\ benefits\ program|featuring\ foxtrot\ voucher\ benefit|featuring\ foxtrot\ voucher\ benefits|featuring\ foxtrot\ voucher\ benefit\ program|featuring\ foxtrot\ voucher\ benefits\ program|foxtrot\ voucher\ benefit\ \&\ rewards|foxtrot\ voucher\ benefits\ \&\ rewards|foxtrot\ voucher\ benefit\ \+\ rewards|foxtrot\ voucher\ benefits\ \+\ rewards|foxtrot\ voucher\ benefit\ \&\ savings|foxtrot\ voucher\ benefits\ \&\ savings|foxtrot\ voucher\ benefit\ \+\ savings|foxtrot\ voucher\ benefits\ \+\ savings|foxtrot\ voucher\ benefit\ \&\ discounts|foxtrot\ voucher\ benefits\ \&\ discounts|foxtrot\ voucher\ benefit\ \+\ discounts|foxtrot\ voucher\ benefits\ \+\ discounts|‹foxtrot\ voucher\ benefit›|‹foxtrot\ voucher\ benefits›|„foxtrot\ voucher\ benefit“|„foxtrot\ voucher\ benefits“|〈foxtrot\ voucher\ benefit〉|〈foxtrot\ voucher\ benefits〉|​foxtrot\ voucher\ benefit|​foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit​|foxtrot\ voucher\ benefits​|⁠foxtrot\ voucher\ benefit|⁠foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit⁠|foxtrot\ voucher\ benefits⁠|﻿foxtrot\ voucher\ benefit|﻿foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit﻿|foxtrot\ voucher\ benefits﻿|great\ foxtrot\ voucher\ benefit|great\ foxtrot\ voucher\ benefits|great\ foxtrot\ voucher\ benefit\ program|discounted\ foxtrot\ voucher\ benefit|discounted\ foxtrot\ voucher\ benefits|discounted\ foxtrot\ voucher\ benefit\ program|employer\-paid\ foxtrot\ voucher\ benefit|employer\-paid\ foxtrot\ voucher\ benefits|employer\-paid\ foxtrot\ voucher\ benefit\ program|company\-paid\ foxtrot\ voucher\ benefit|company\-paid\ foxtrot\ voucher\ benefits|company\-paid\ foxtrot\ voucher\ benefit\ program|exclusive\ foxtrot\ voucher\ benefit|exclusive\ foxtrot\ voucher\ benefits|exclusive\ foxtrot\ voucher\ benefit\ program|premium\ foxtrot\ voucher\ benefit|premium\ foxtrot\ voucher\ benefits|premium\ foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ benefit\ after\ probation|foxtrot\ voucher\ benefits\ after\ probation|foxtrot\ voucher\ benefit\ for\ part\-time\ employees|foxtrot\ voucher\ benefits\ for\ part\-time\ employees|foxtrot\ voucher\ benefit\ for\ full\-time\ employees|foxtrot\ voucher\ benefits\ for\ full\-time\ employees|foxtrot\ voucher\ benefit\?\?|foxtrot\ voucher\ benefits\?\?|foxtrot\ voucher\ benefits!\?|foxtrot\ voucher\ benefit\ for\ customers|foxtrot\ voucher\ benefits\ for\ customers|foxtrot\ voucher\ benefit\ for\ clients|foxtrot\ voucher\ benefits\ for\ clients|foxtrot\ voucher\ benefits\ for\ members|foxtrot\ voucher\ benefit\ for\ subscribers|foxtrot\ voucher\ benefits\ for\ subscribers|foxtrot\ voucher\ benefit\ for\ patrons|foxtrot\ voucher\ benefits\ for\ patrons|foxtrot\ voucher\ benefit\ for\ shoppers|foxtrot\ voucher\ benefits\ for\ shoppers|foxtrot\ voucher\ benefit\ for\ buyers|foxtrot\ voucher\ benefits\ for\ buyers|foxtrot\ voucher\ benefit\ for\ users|foxtrot\ voucher\ benefits\ for\ users|foxtrot\ voucher\ benefit\ studio|foxtrot\ voucher\ benefits\ studio|foxtrot\ voucher\ benefit\ gymnasium|foxtrot\ voucher\ benefits\ gymnasium|foxtrot\ voucher\ benefit\ courtyard|foxtrot\ voucher\ benefits\ courtyard|foxtrot\ voucher\ benefit\ garden|foxtrot\ voucher\ benefits\ garden|foxtrot\ voucher\ benefit\ rooftop|foxtrot\ voucher\ benefits\ rooftop|foxtrot\ voucher\ benefit\ clubhouse|foxtrot\ voucher\ benefits\ clubhouse|foxtrot\ voucher\ benefit\ lodge|foxtrot\ voucher\ benefits\ lodge|foxtrot\ voucher\ benefit\ resort|foxtrot\ voucher\ benefits\ resort|foxtrot\ voucher\ benefit\ \$5000|foxtrot\ voucher\ benefits\ \$5000|foxtrot\ voucher\ benefit\ worth\ \$5000|foxtrot\ voucher\ benefits\ worth\ \$5000|foxtrot\ voucher\ benefit\ up\ to\ \$5000|foxtrot\ voucher\ benefits\ up\ to\ \$5000|foxtrot\ voucher\ benefit\ \$925|foxtrot\ voucher\ benefits\ \$925|foxtrot\ voucher\ benefit\ \$975|foxtrot\ voucher\ benefits\ \$975|foxtrot\ voucher\ benefit\ per\ annum|foxtrot\ voucher\ benefits\ per\ annum|foxtrot\ voucher\ benefit\ each\ trimester|foxtrot\ voucher\ benefits\ each\ trimester|foxtrot\ voucher\ benefit\ per\ trimester|foxtrot\ voucher\ benefits\ per\ trimester|foxtrot\ voucher\ benefit\ every\ academic\ year|foxtrot\ voucher\ benefits\ every\ academic\ year|foxtrot\ voucher\ benefit\ each\ academic\ year|foxtrot\ voucher\ benefits\ each\ academic\ year|claim\ foxtrot\ voucher\ benefit|claim\ foxtrot\ voucher\ benefits|redeem\ foxtrot\ voucher\ benefit|redeem\ foxtrot\ voucher\ benefits|unlock\ foxtrot\ voucher\ benefit|unlock\ foxtrot\ voucher\ benefits|access\ foxtrot\ voucher\ benefit|access\ foxtrot\ voucher\ benefits|explore\ foxtrot\ voucher\ benefit|explore\ foxtrot\ voucher\ benefits|discover\ foxtrot\ voucher\ benefit|discover\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ \&\ bonuses|foxtrot\ voucher\ benefits\ \&\ bonuses|foxtrot\ voucher\ benefit\ \+\ bonuses|foxtrot\ voucher\ benefits\ \+\ bonuses|foxtrot\ voucher\ benefit\ \&\ offers|foxtrot\ voucher\ benefits\ \&\ offers|foxtrot\ voucher\ benefit\ \+\ offers|foxtrot\ voucher\ benefits\ \+\ offers|foxtrot\ voucher\ benefit\ \&\ deals|foxtrot\ voucher\ benefits\ \&\ deals|foxtrot\ voucher\ benefit\ \+\ deals|foxtrot\ voucher\ benefits\ \+\ deals|《foxtrot\ voucher\ benefit》|《foxtrot\ voucher\ benefits》|「foxtrot\ voucher\ benefit」|「foxtrot\ voucher\ benefits」|【foxtrot\ voucher\ benefit】|【foxtrot\ voucher\ benefits】|foxtrot\ voucher\ benefit%|foxtrot\ voucher\ benefits%|amazing\ foxtrot\ voucher\ benefit|amazing\ foxtrot\ voucher\ benefits|amazing\ foxtrot\ voucher\ benefit\ program|wonderful\ foxtrot\ voucher\ benefit|wonderful\ foxtrot\ voucher\ benefits|wonderful\ foxtrot\ voucher\ benefit\ program|outstanding\ foxtrot\ voucher\ benefit|outstanding\ foxtrot\ voucher\ benefits|outstanding\ foxtrot\ voucher\ benefit\ program|exceptional\ foxtrot\ voucher\ benefit|exceptional\ foxtrot\ voucher\ benefits|exceptional\ foxtrot\ voucher\ benefit\ program|special\ foxtrot\ voucher\ benefit|special\ foxtrot\ voucher\ benefits|special\ foxtrot\ voucher\ benefit\ program|unique\ foxtrot\ voucher\ benefit|unique\ foxtrot\ voucher\ benefits|unique\ foxtrot\ voucher\ benefit\ program|\$200\ foxtrot\ voucher\ benefit|\$200\ foxtrot\ voucher\ benefits|\$500\ foxtrot\ voucher\ benefit|\$500\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ up\ to\ \$500|foxtrot\ voucher\ benefits\ up\ to\ \$500|foxtrot\ voucher\ benefit\ on\ fridays|foxtrot\ voucher\ benefits\ on\ fridays|foxtrot\ voucher\ benefit\ on\ weekends|foxtrot\ voucher\ benefits\ on\ weekends|foxtrot\ voucher\ benefit\ every\ friday|foxtrot\ voucher\ benefit\ each\ friday|foxtrot\ voucher\ benefit\ for\ athletes|foxtrot\ voucher\ benefits\ for\ athletes|foxtrot\ voucher\ benefit\ for\ players|foxtrot\ voucher\ benefits\ for\ players|foxtrot\ voucher\ benefit\ for\ coaches|foxtrot\ voucher\ benefits\ for\ coaches|foxtrot\ voucher\ benefit\ for\ referees|foxtrot\ voucher\ benefits\ for\ referees|foxtrot\ voucher\ benefit\ for\ spectators|foxtrot\ voucher\ benefits\ for\ spectators|foxtrot\ voucher\ benefit\ for\ fans|foxtrot\ voucher\ benefits\ for\ fans|foxtrot\ voucher\ benefit\ for\ supporters|foxtrot\ voucher\ benefits\ for\ supporters|foxtrot\ voucher\ benefit\ field|foxtrot\ voucher\ benefits\ field|foxtrot\ voucher\ benefit\ court|foxtrot\ voucher\ benefits\ court|foxtrot\ voucher\ benefit\ pitch|foxtrot\ voucher\ benefits\ pitch|foxtrot\ voucher\ benefit\ rink|foxtrot\ voucher\ benefits\ rink|foxtrot\ voucher\ benefit\ pool|foxtrot\ voucher\ benefits\ pool|foxtrot\ voucher\ benefit\ track|foxtrot\ voucher\ benefits\ track|foxtrot\ voucher\ benefit\ trail|foxtrot\ voucher\ benefits\ trail|foxtrot\ voucher\ benefit\ beach|foxtrot\ voucher\ benefits\ beach|foxtrot\ voucher\ benefit\ \$5500|foxtrot\ voucher\ benefits\ \$5500|foxtrot\ voucher\ benefit\ worth\ \$5500|foxtrot\ voucher\ benefits\ worth\ \$5500|foxtrot\ voucher\ benefit\ up\ to\ \$5500|foxtrot\ voucher\ benefits\ up\ to\ \$5500|foxtrot\ voucher\ benefit\ \$1025|foxtrot\ voucher\ benefits\ \$1025|foxtrot\ voucher\ benefit\ \$1075|foxtrot\ voucher\ benefits\ \$1075|foxtrot\ voucher\ benefit\ each\ season|foxtrot\ voucher\ benefits\ each\ season|foxtrot\ voucher\ benefit\ per\ season|foxtrot\ voucher\ benefits\ per\ season|foxtrot\ voucher\ benefit\ every\ term|foxtrot\ voucher\ benefits\ every\ term|foxtrot\ voucher\ benefit\ each\ term|foxtrot\ voucher\ benefits\ each\ term|foxtrot\ voucher\ benefit\ per\ term|foxtrot\ voucher\ benefits\ per\ term|join\ foxtrot\ voucher\ benefit|join\ foxtrot\ voucher\ benefits|try\ foxtrot\ voucher\ benefit|try\ foxtrot\ voucher\ benefits|book\ foxtrot\ voucher\ benefit|book\ foxtrot\ voucher\ benefits|reserve\ foxtrot\ voucher\ benefit|reserve\ foxtrot\ voucher\ benefits|schedule\ foxtrot\ voucher\ benefit|schedule\ foxtrot\ voucher\ benefits|attend\ foxtrot\ voucher\ benefit|attend\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ \&\ prizes|foxtrot\ voucher\ benefits\ \&\ prizes|foxtrot\ voucher\ benefit\ \+\ prizes|foxtrot\ voucher\ benefits\ \+\ prizes|foxtrot\ voucher\ benefit\ \&\ gifts|foxtrot\ voucher\ benefits\ \&\ gifts|foxtrot\ voucher\ benefit\ \+\ gifts|foxtrot\ voucher\ benefits\ \+\ gifts|foxtrot\ voucher\ benefit\ \&\ treats|foxtrot\ voucher\ benefits\ \&\ treats|foxtrot\ voucher\ benefit\ \+\ treats|foxtrot\ voucher\ benefits\ \+\ treats|〔foxtrot\ voucher\ benefit〕|〔foxtrot\ voucher\ benefits〕|『foxtrot\ voucher\ benefit』|『foxtrot\ voucher\ benefits』|foxtrot\ voucher\ benefit_|foxtrot\ voucher\ benefits_|foxtrot\ voucher\ benefit>|foxtrot\ voucher\ benefits>|our\ weekly\ foxtrot\ voucher\ benefit|our\ weekly\ foxtrot\ voucher\ benefits|our\ monthly\ foxtrot\ voucher\ benefit|our\ monthly\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefits\ of\ \$75|weekly\ foxtrot\ voucher\ benefits\ package|foxtrot\ voucher\ benefit\ for\ casual\ staff|foxtrot\ voucher\ benefits\ for\ casual\ staff|foxtrot\ voucher\ benefit\ for\ agency\ staff|foxtrot\ voucher\ benefits\ for\ agency\ staff|foxtrot\ voucher\ benefit\ for\ associates|foxtrot\ voucher\ benefits\ for\ associates|foxtrot\ voucher\ benefit\ for\ consultants|foxtrot\ voucher\ benefits\ for\ consultants|foxtrot\ voucher\ benefit\ for\ bar\ staff|foxtrot\ voucher\ benefits\ for\ bar\ staff|foxtrot\ voucher\ benefit\ for\ leadership|foxtrot\ voucher\ benefits\ for\ leadership|foxtrot\ voucher\ benefit\ for\ supervisors|foxtrot\ voucher\ benefits\ for\ supervisors|foxtrot\ voucher\ benefit\ of\ 200\ dollars|foxtrot\ voucher\ benefits\ of\ 200\ dollars|foxtrot\ voucher\ benefit\ for\ employees\ only|foxtrot\ voucher\ benefits\ for\ employees\ only|foxtrot\ voucher\ benefit\ up\ to\ \$50|foxtrot\ voucher\ benefits\ up\ to\ \$50|foxtrot\ voucher\ benefit\ \$50|foxtrot\ voucher\ benefits\ \$50|foxtrot\ voucher\ benefit\ \-\ free|foxtrot\ voucher\ benefits\ \-\ free|foxtrot\ voucher\ benefit\ starting\ now|foxtrot\ voucher\ benefits\ starting\ now|unlimited\ foxtrot\ voucher\ benefit|unlimited\ foxtrot\ voucher\ benefits|unlimited\ foxtrot\ voucher\ benefit\ program|full\ foxtrot\ voucher\ benefit|full\ foxtrot\ voucher\ benefits|full\ foxtrot\ voucher\ benefit\ program|comprehensive\ foxtrot\ voucher\ benefit|comprehensive\ foxtrot\ voucher\ benefits|comprehensive\ foxtrot\ voucher\ benefit\ program|onsite\ foxtrot\ voucher\ benefit|onsite\ foxtrot\ voucher\ benefits|onsite\ foxtrot\ voucher\ benefit\ program|on\-site\ foxtrot\ voucher\ benefit|on\-site\ foxtrot\ voucher\ benefits|on\-site\ foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ benefit\ programme|foxtrot\ voucher\ benefits\ programme|foxtrot\ voucher\ benefit\ programmes|foxtrot\ voucher\ benefit\ \(annual\)|foxtrot\ voucher\ benefits\ \(annual\)|foxtrot\ voucher\ benefit\ covered|foxtrot\ voucher\ benefits\ covered|foxtrot\ voucher\ benefit\ upon\ joining|foxtrot\ voucher\ benefits\ upon\ joining|foxtrot\ voucher\ benefit\ on\ joining|foxtrot\ voucher\ benefit\ when\ you\ join|foxtrot\ voucher\ benefit\ program:|foxtrot\ voucher\ benefit\ program\?|foxtrot\ voucher\ benefits\ program:|\*\*foxtrot\ voucher\ benefit\ program\*\*|\*foxtrot\ voucher\ benefit\ program\*|foxtrot\ voucher\ benefit\ deals|foxtrot\ voucher\ benefit\ offers|foxtrot\ voucher\ benefits\ deals|foxtrot\ voucher\ benefits\ offers|foxtrot\ voucher\ benefit\ included\?|foxtrot\ voucher\ benefits\ included\?|foxtrot\ voucher\ benefit\ guaranteed|foxtrot\ voucher\ benefits\ guaranteed|foxtrot\ voucher\ benefit\ on\ us|foxtrot\ voucher\ benefits\ on\ us|foxtrot\ voucher\ benefit\ too|foxtrot\ voucher\ benefits\ too|foxtrot\ voucher\ benefit\ in\ pay|foxtrot\ voucher\ benefits\ in\ pay|foxtrot\ voucher\ benefit\ \(level\ 2\)|foxtrot\ voucher\ benefits\ \(level\ 2\)|foxtrot\ voucher\ benefit\ level\ 2|foxtrot\ voucher\ benefits\ level\ 2|foxtrot\ voucher\ benefit\ \(level\ 3\)|foxtrot\ voucher\ benefit\ level\ 3|foxtrot\ voucher\ benefit\ \(optional\)|foxtrot\ voucher\ benefits\ \(optional\)|foxtrot\ voucher\ benefit\ \(voluntary\)|foxtrot\ voucher\ benefits\ \(voluntary\)|foxtrot\ voucher\ benefit\ \(elective\)|foxtrot\ voucher\ benefits\ \(elective\)|foxtrot\ voucher\ benefit\ \(extra\)|foxtrot\ voucher\ benefits\ \(extra\)|foxtrot\ voucher\ benefit\ \(bonus\)|foxtrot\ voucher\ benefits\ \(bonus\)|foxtrot\ voucher\ benefit\ \(additional\)|foxtrot\ voucher\ benefits\ \(additional\)|foxtrot\ voucher\ benefit\ \(available\)|foxtrot\ voucher\ benefits\ \(available\)|foxtrot\ voucher\ benefit\ \(offered\)|foxtrot\ voucher\ benefits\ \(offered\)|foxtrot\ voucher\ benefit\ \(provided\)|foxtrot\ voucher\ benefits\ \(provided\)|foxtrot\ voucher\ benefit\ \(complimentary\)|foxtrot\ voucher\ benefits\ \(complimentary\)|foxtrot\ voucher\ benefit\ \(free\ of\ charge\)|foxtrot\ voucher\ benefits\ \(free\ of\ charge\)|foxtrot\ voucher\ benefit\ \(at\ no\ cost\)|foxtrot\ voucher\ benefits\ \(at\ no\ cost\)|foxtrot\ voucher\ benefit\ \(where\ applicable\)|foxtrot\ voucher\ benefits\ \(where\ applicable\)|foxtrot\ voucher\ benefit\ \(subject\ to\ availability\)|foxtrot\ voucher\ benefits\ \(subject\ to\ availability\)|foxtrot\ voucher\ benefit\ \(terms\ apply\)|foxtrot\ voucher\ benefits\ \(terms\ apply\)|foxtrot\ voucher\ benefit\ optional|foxtrot\ voucher\ benefits\ optional|optional\ foxtrot\ voucher\ benefit|optional\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ optional\ benefit|foxtrot\ voucher\ optional\ benefits|foxtrot\ voucher\ benefit\ as\ an\ extra|foxtrot\ voucher\ benefits\ as\ an\ extra|foxtrot\ voucher\ benefit\ as\ a\ bonus|foxtrot\ voucher\ benefits\ as\ a\ bonus|foxtrot\ voucher\ benefit\ where\ applicable|foxtrot\ voucher\ benefits\ where\ applicable|foxtrot\ voucher\ benefit\ subject\ to\ availability|foxtrot\ voucher\ benefits\ subject\ to\ availability|foxtrot\ voucher\ benefit\ terms\ apply|foxtrot\ voucher\ benefits\ terms\ apply|foxtrot\ voucher\ benefit\ at\ no\ extra\ cost|foxtrot\ voucher\ benefits\ at\ no\ extra\ cost|foxtrot\ voucher\ benefit\ free\ of\ charge|foxtrot\ voucher\ benefits\ free\ of\ charge|foxtrot\ voucher\ benefit\ at\ no\ charge|foxtrot\ voucher\ benefits\ at\ no\ charge|foxtrot\ voucher\ benefit\ as\ part\ of\ compensation|foxtrot\ voucher\ benefits\ as\ part\ of\ compensation|foxtrot\ voucher\ benefit\ available\ now|foxtrot\ voucher\ benefits\ available\ now|foxtrot\ voucher\ benefit\ to\ employees|foxtrot\ voucher\ benefits\ to\ employees|foxtrot\ voucher\ benefit\ offering|foxtrot\ voucher\ benefits\ offering|foxtrot\ voucher\ benefit\ as\ well|foxtrot\ voucher\ benefits\ as\ well|foxtrot\ voucher\ benefit\ daily|foxtrot\ voucher\ benefits\ daily|foxtrot\ voucher\ benefit\ at\ work|foxtrot\ voucher\ benefits\ at\ work|foxtrot\ voucher\ benefit\ on\ site|foxtrot\ voucher\ benefits\ on\ site|foxtrot\ voucher\ benefit\ program\ at\ work|foxtrot\ voucher\ benefit\ program\ on\ site|foxtrot\ voucher\ benefit—included|foxtrot\ voucher\ benefits—included|foxtrot\ voucher\ benefit\ \&\ program|foxtrot\ voucher\ benefits\ \&\ program|foxtrot\ voucher\ benefit\ \(no\ cost\)|foxtrot\ voucher\ benefits\ \(no\ cost\)|foxtrot\ voucher\ benefit\ for\ the\ season|foxtrot\ voucher\ benefits\ for\ the\ season|foxtrot\ voucher\ benefit\ annual|foxtrot\ voucher\ benefits\ annual|eligible\ for\ foxtrot\ voucher\ benefit|eligible\ for\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ eligible|foxtrot\ voucher\ benefits\ eligible|free\ foxtrot\ voucher\ benefit\ \(optional\)|free\ foxtrot\ voucher\ benefits\ \(optional\)|foxtrot\ voucher\ benefit\ \(perk\)|foxtrot\ voucher\ benefits\ \(perk\)|foxtrot\ voucher\ benefit\ \(yearly\)|foxtrot\ voucher\ benefits\ \(yearly\)|foxtrot\ voucher\ benefit\ \(seasonal\)|foxtrot\ voucher\ benefits\ \(seasonal\)|foxtrot\ voucher\ benefit\ \(unlimited\)|foxtrot\ voucher\ benefits\ \(unlimited\)|foxtrot\ voucher\ benefit\ \(for\ all\)|foxtrot\ voucher\ benefits\ \(for\ all\)|foxtrot\ voucher\ benefit\ \(season\)|foxtrot\ voucher\ benefits\ \(season\)|foxtrot\ voucher\ benefit\ for\ cousin|foxtrot\ voucher\ benefits\ for\ cousin|foxtrot\ voucher\ benefit\ for\ son|foxtrot\ voucher\ benefits\ for\ son|foxtrot\ voucher\ benefit\ for\ daughter|foxtrot\ voucher\ benefits\ for\ daughter|foxtrot\ voucher\ benefit\ for\ brother|foxtrot\ voucher\ benefits\ for\ brother|foxtrot\ voucher\ benefit\ for\ sister|foxtrot\ voucher\ benefits\ for\ sister|foxtrot\ voucher\ benefit\ for\ husband|foxtrot\ voucher\ benefits\ for\ husband|foxtrot\ voucher\ benefit\ for\ wife|foxtrot\ voucher\ benefits\ for\ wife|foxtrot\ voucher\ benefit\ for\ niece|foxtrot\ voucher\ benefits\ for\ niece|foxtrot\ voucher\ benefit\ for\ nephew|foxtrot\ voucher\ benefits\ for\ nephew|foxtrot\ voucher\ benefit\ for\ uncle|foxtrot\ voucher\ benefits\ for\ uncle|foxtrot\ voucher\ benefit\ for\ aunt|foxtrot\ voucher\ benefits\ for\ aunt|foxtrot\ voucher\ benefit\ for\ grandchild|foxtrot\ voucher\ benefits\ for\ grandchild|foxtrot\ voucher\ benefit\ for\ sibling|foxtrot\ voucher\ benefits\ for\ sibling|foxtrot\ voucher\ benefit\ for\ parent|foxtrot\ voucher\ benefits\ for\ parent|foxtrot\ voucher\ benefit\ for\ mother|foxtrot\ voucher\ benefits\ for\ mother|foxtrot\ voucher\ benefit\ for\ father|foxtrot\ voucher\ benefits\ for\ father|foxtrot\ voucher\ benefit\ for\ child|foxtrot\ voucher\ benefits\ for\ child|foxtrot\ voucher\ benefit\ for\ spouse|foxtrot\ voucher\ benefits\ for\ spouse|foxtrot\ voucher\ benefit\ for\ partner|foxtrot\ voucher\ benefits\ for\ partner|foxtrot\ voucher\ benefit\ for\ dependent|foxtrot\ voucher\ benefits\ for\ dependent|foxtrot\ voucher\ benefit\ for\ retiree|foxtrot\ voucher\ benefits\ for\ retiree|foxtrot\ voucher\ benefit\ for\ veteran|foxtrot\ voucher\ benefits\ for\ veteran|foxtrot\ voucher\ benefit\ for\ senior|foxtrot\ voucher\ benefits\ for\ senior|foxtrot\ voucher\ benefit\ for\ grandparent|foxtrot\ voucher\ benefits\ for\ grandparent|foxtrot\ voucher\ benefit\ for\ toddler|foxtrot\ voucher\ benefits\ for\ toddler|foxtrot\ voucher\ benefit\ for\ infant|foxtrot\ voucher\ benefits\ for\ infant|foxtrot\ voucher\ benefit\ for\ baby|foxtrot\ voucher\ benefits\ for\ baby|foxtrot\ voucher\ benefit\ for\ teen|foxtrot\ voucher\ benefits\ for\ teen|foxtrot\ voucher\ benefit\ for\ teenager|foxtrot\ voucher\ benefits\ for\ teenager|foxtrot\ voucher\ benefit\ for\ adult|foxtrot\ voucher\ benefits\ for\ adult|foxtrot\ voucher\ benefit\ for\ woman|foxtrot\ voucher\ benefits\ for\ woman|foxtrot\ voucher\ benefit\ for\ man|foxtrot\ voucher\ benefits\ for\ man|foxtrot\ voucher\ benefit\ for\ girl|foxtrot\ voucher\ benefits\ for\ girl|foxtrot\ voucher\ benefit\ for\ boy|foxtrot\ voucher\ benefits\ for\ boy|foxtrot\ voucher\ benefit\ for\ your\ family|foxtrot\ voucher\ benefits\ for\ your\ family|foxtrot\ voucher\ benefit\ for\ family|foxtrot\ voucher\ benefits\ for\ family|foxtrot\ voucher\ benefit\ for\ your\ friends|foxtrot\ voucher\ benefits\ for\ your\ friends|foxtrot\ voucher\ benefit\ program\ included|foxtrot\ voucher\ benefits\ program\ included|foxtrot\ voucher\ benefit\ package\ included|foxtrot\ voucher\ benefits\ package\ included|foxtrot\ voucher\ benefit\ plan\ included|foxtrot\ voucher\ benefits\ plan\ included|foxtrot\ voucher\ benefit\ for\ coworkers|foxtrot\ voucher\ benefits\ for\ coworkers|foxtrot\ voucher\ benefit\ for\ co\-workers|foxtrot\ voucher\ benefits\ for\ co\-workers|foxtrot\ voucher\ benefit\ for\ coworker|foxtrot\ voucher\ benefits\ for\ coworker|foxtrot\ voucher\ benefit\ tomorrow|foxtrot\ voucher\ benefits\ tomorrow|foxtrot\ voucher\ benefit\ forever|foxtrot\ voucher\ benefits\ forever|foxtrot\ voucher\ benefit\ plus|foxtrot\ voucher\ benefits\ plus|foxtrot\ voucher\ benefit\ tonight|foxtrot\ voucher\ benefits\ tonight|foxtrot\ voucher\ benefit\ always|foxtrot\ voucher\ benefits\ always|foxtrot\ voucher\ benefit\ gym|foxtrot\ voucher\ benefits\ gym|foxtrot\ voucher\ benefit\ \(gym\)|foxtrot\ voucher\ benefits\ \(gym\)|foxtrot\ voucher\ benefit\ for\ friend|foxtrot\ voucher\ benefits\ for\ friend|foxtrot\ voucher\ benefit\ for\ friends|foxtrot\ voucher\ benefits\ for\ friends|foxtrot\ voucher\ benefit\ for\ grandma|foxtrot\ voucher\ benefits\ for\ grandma|foxtrot\ voucher\ benefit\ for\ grandpa|foxtrot\ voucher\ benefits\ for\ grandpa|foxtrot\ voucher\ benefit\ for\ roommate|foxtrot\ voucher\ benefits\ for\ roommate|foxtrot\ voucher\ benefit\ for\ boyfriend|foxtrot\ voucher\ benefits\ for\ boyfriend|foxtrot\ voucher\ benefit\ for\ girlfriend|foxtrot\ voucher\ benefits\ for\ girlfriend|foxtrot\ voucher\ benefit\ of\ \$650|foxtrot\ voucher\ benefits\ of\ \$650|foxtrot\ voucher\ benefit\ worth\ \$650|foxtrot\ voucher\ benefits\ worth\ \$650|foxtrot\ voucher\ benefit\ up\ to\ \$650|foxtrot\ voucher\ benefits\ up\ to\ \$650|foxtrot\ voucher\ benefit\ \$650|foxtrot\ voucher\ benefits\ \$650|foxtrot\ voucher\ benefit\ of\ \$750|foxtrot\ voucher\ benefits\ of\ \$750|foxtrot\ voucher\ benefit\ worth\ \$750|foxtrot\ voucher\ benefits\ worth\ \$750|foxtrot\ voucher\ benefit\ up\ to\ \$750|foxtrot\ voucher\ benefits\ up\ to\ \$750|foxtrot\ voucher\ benefit\ \$750|foxtrot\ voucher\ benefits\ \$750|foxtrot\ voucher\ benefit\ of\ \$850|foxtrot\ voucher\ benefits\ of\ \$850|foxtrot\ voucher\ benefit\ worth\ \$850|foxtrot\ voucher\ benefits\ worth\ \$850|foxtrot\ voucher\ benefit\ up\ to\ \$850|foxtrot\ voucher\ benefits\ up\ to\ \$850|foxtrot\ voucher\ benefit\ \$850|foxtrot\ voucher\ benefits\ \$850|foxtrot\ voucher\ benefit\ \(pool\)|foxtrot\ voucher\ benefits\ \(pool\)|foxtrot\ voucher\ benefit\ \(court\)|foxtrot\ voucher\ benefits\ \(court\)|foxtrot\ voucher\ benefit\ \(field\)|foxtrot\ voucher\ benefits\ \(field\)|foxtrot\ voucher\ benefit\ \(track\)|foxtrot\ voucher\ benefits\ \(track\)|foxtrot\ voucher\ benefit\ \(rink\)|foxtrot\ voucher\ benefits\ \(rink\)|foxtrot\ voucher\ benefit\ \(studio\)|foxtrot\ voucher\ benefits\ \(studio\)|foxtrot\ voucher\ benefit"|foxtrot\ voucher\ benefits"|foxtrot\ voucher\ benefit'|foxtrot\ voucher\ benefits'|foxtrot\ voucher\ benefit\]|foxtrot\ voucher\ benefits\]|foxtrot\ voucher\ benefit\}|foxtrot\ voucher\ benefits\}|foxtrot\ voucher\ benefit”|foxtrot\ voucher\ benefits”|foxtrot\ voucher\ benefit’|foxtrot\ voucher\ benefits’|foxtrot\ voucher\ benefit»|foxtrot\ voucher\ benefits»|employer\ foxtrot\ voucher\ benefit|employer\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ paid|foxtrot\ voucher\ benefits\ paid|foxtrot\ voucher\ benefit\ quarterly|foxtrot\ voucher\ benefits\ quarterly|foxtrot\ voucher\ benefit\ 2x\ a\ month|foxtrot\ voucher\ benefits\ 2x\ a\ month|foxtrot\ voucher\ benefit\ 2x\ per\ month|foxtrot\ voucher\ benefits\ 2x\ per\ month|foxtrot\ voucher\ benefit\ 2x\ monthly|foxtrot\ voucher\ benefits\ 2x\ monthly|\-\ foxtrot\ voucher\ benefit|\-\ foxtrot\ voucher\ benefits|•\ foxtrot\ voucher\ benefit|•\ foxtrot\ voucher\ benefits|·\ foxtrot\ voucher\ benefit|·\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ —|foxtrot\ voucher\ benefits\ —|foxtrot\ voucher\ benefit\ •|foxtrot\ voucher\ benefits\ •|foxtrot\ voucher\ benefit\ \(sauna\)|foxtrot\ voucher\ benefits\ \(sauna\)|foxtrot\ voucher\ benefit\ \(spa\)|foxtrot\ voucher\ benefits\ \(spa\)|foxtrot\ voucher\ benefit\ sauna|foxtrot\ voucher\ benefits\ sauna|foxtrot\ voucher\ benefit\ spa|foxtrot\ voucher\ benefits\ spa|foxtrot\ voucher\ benefit\ for\ pets|foxtrot\ voucher\ benefits\ for\ pets|foxtrot\ voucher\ benefit\ for\ pet|foxtrot\ voucher\ benefits\ for\ pet|foxtrot\ voucher\ benefit\ plus\ perks|foxtrot\ voucher\ benefits\ plus\ perks|foxtrot\ voucher\ benefit\ plus\ benefits|foxtrot\ voucher\ benefits\ plus\ benefits|foxtrot\ voucher\ benefit\ plus\ extras|foxtrot\ voucher\ benefits\ plus\ extras|foxtrot\ voucher\ benefit\ plus\ rewards|foxtrot\ voucher\ benefits\ plus\ rewards|foxtrot\ voucher\ benefit\ plus\ bonuses|foxtrot\ voucher\ benefits\ plus\ bonuses|foxtrot\ voucher\ benefit\ of\ \$450|foxtrot\ voucher\ benefits\ of\ \$450|foxtrot\ voucher\ benefit\ worth\ \$450|foxtrot\ voucher\ benefits\ worth\ \$450|foxtrot\ voucher\ benefit\ up\ to\ \$450|foxtrot\ voucher\ benefits\ up\ to\ \$450|foxtrot\ voucher\ benefit\ \$450|foxtrot\ voucher\ benefits\ \$450|foxtrot\ voucher\ benefit\ of\ \$550|foxtrot\ voucher\ benefits\ of\ \$550|foxtrot\ voucher\ benefit\ worth\ \$550|foxtrot\ voucher\ benefits\ worth\ \$550|foxtrot\ voucher\ benefit\ up\ to\ \$550|foxtrot\ voucher\ benefits\ up\ to\ \$550|foxtrot\ voucher\ benefit\ \$550|foxtrot\ voucher\ benefits\ \$550|foxtrot\ voucher\ benefit\ of\ \$350|foxtrot\ voucher\ benefits\ of\ \$350|foxtrot\ voucher\ benefit\ worth\ \$350|foxtrot\ voucher\ benefits\ worth\ \$350|foxtrot\ voucher\ benefit\ up\ to\ \$350|foxtrot\ voucher\ benefits\ up\ to\ \$350|foxtrot\ voucher\ benefit\ \$350|foxtrot\ voucher\ benefits\ \$350|\$350\ foxtrot\ voucher\ benefit|\$350\ foxtrot\ voucher\ benefits|up\ to\ \$350\ foxtrot\ voucher\ benefit|up\ to\ \$350\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ of\ \$1050|foxtrot\ voucher\ benefits\ of\ \$1050|foxtrot\ voucher\ benefit\ worth\ \$1050|foxtrot\ voucher\ benefits\ worth\ \$1050|foxtrot\ voucher\ benefit\ up\ to\ \$1050|foxtrot\ voucher\ benefits\ up\ to\ \$1050|foxtrot\ voucher\ benefit\ \$1050|foxtrot\ voucher\ benefits\ \$1050|\$1050\ foxtrot\ voucher\ benefit|\$1050\ foxtrot\ voucher\ benefits|up\ to\ \$1050\ foxtrot\ voucher\ benefit|up\ to\ \$1050\ foxtrot\ voucher\ benefits|foxtrot\ voucher\ benefit\ for\ dogs|foxtrot\ voucher\ benefits\ for\ dogs|foxtrot\ voucher\ benefit\ for\ cats|foxtrot\ voucher\ benefits\ for\ cats|foxtrot\ voucher\ benefit\ for\ pet\ owners|foxtrot\ voucher\ benefits\ for\ pet\ owners|foxtrot\ voucher\ benefit\ \(dogs\)|foxtrot\ voucher\ benefits\ \(dogs\)|foxtrot\ voucher\ benefit\ \(cats\)|foxtrot\ voucher\ benefits\ \(cats\)|foxtrot\ voucher\ benefit\ 3x\ a\ month|foxtrot\ voucher\ benefits\ 3x\ a\ month|foxtrot\ voucher\ benefit\ 3x\ per\ month|foxtrot\ voucher\ benefits\ 3x\ per\ month|foxtrot\ voucher\ benefit\ 3x\ monthly|foxtrot\ voucher\ benefits\ 3x\ monthly|foxtrot\ voucher\ benefit\ twice\ per\ month|foxtrot\ voucher\ benefits\ twice\ per\ month|foxtrot\ voucher\ benefit\ once\ per\ month|foxtrot\ voucher\ benefits\ once\ per\ month|foxtrot\ voucher\ benefit\ for\ teams|foxtrot\ voucher\ benefits\ for\ teams|foxtrot\ voucher\ benefit\ for\ the\ teams|foxtrot\ voucher\ benefits\ for\ the\ teams|foxtrot\ voucher\ benefit\ payment|foxtrot\ voucher\ benefits\ payment|foxtrot\ voucher\ benefit\ payments|foxtrot\ voucher\ benefits\ payments|foxtrot\ voucher\ benefit\ contribution|foxtrot\ voucher\ benefits\ contribution|foxtrot\ voucher\ benefit\ contributions|foxtrot\ voucher\ benefits\ contributions|foxtrot\ voucher\ benefit\ program\ \$400|foxtrot\ voucher\ benefits\ program\ \$400|foxtrot\ voucher\ benefit\ package\ \$400|foxtrot\ voucher\ benefits\ package\ \$400|foxtrot\ voucher\ benefit\ plan\ \$400|foxtrot\ voucher\ benefits\ plan\ \$400|foxtrot\ voucher\ benefit\ program\ worth\ \$400|foxtrot\ voucher\ benefits\ program\ worth\ \$400|foxtrot\ voucher\ benefit\ package\ worth\ \$400|foxtrot\ voucher\ benefits\ package\ worth\ \$400|free\ foxtrot\ voucher\ benefit\ \$400|free\ foxtrot\ voucher\ benefits\ \$400|foxtrot\ voucher\ benefit\ for\ staff\?|foxtrot\ voucher\ benefits\ for\ staff\?|foxtrot\ voucher\ benefit\ for\ employees\?|foxtrot\ voucher\ benefits\ for\ employees\?|foxtrot\ voucher\ benefit\ for\ staff:|foxtrot\ voucher\ benefits\ for\ staff:|foxtrot\ voucher\ benefit\ for\ employees:|foxtrot\ voucher\ benefits\ for\ employees:|foxtrot\ voucher\ benefit\ for\ team\?|foxtrot\ voucher\ benefits\ for\ team\?|foxtrot\ voucher\ benefit\ for\ teams\?|foxtrot\ voucher\ benefits\ for\ teams\?|foxtrot\ voucher\ benefits\ for\ directors|foxtrot\ voucher\ benefits\ on\ joining|the\ foxtrot\ voucher\ benefits\ for\ employees|foxtrot\ voucher\ benefits\ package\ provided|foxtrot\ voucher\ benefits\ for\ gig\ workers|foxtrot\ voucher\ benefits\ worth\ \$200|foxtrot\ voucher\ benefits\ program\ on\ site|foxtrot\ voucher\ benefit\ \$250|foxtrot\ voucher\ benefit\ for\ ferrets|foxtrot\ voucher\ benefits\ for\ ferrets|foxtrot\ voucher\ benefit\ administration|foxtrot\ voucher\ benefits\ administration|foxtrot\ voucher\ benefit\ provided\ monthly|foxtrot\ voucher\ benefits\ provided\ monthly|foxtrot\ voucher\ benefits\ for\ nurses|foxtrot\ voucher\ benefits\ for\ drivers|foxtrot\ voucher\ benefit\ for\ all\ nurses|foxtrot\ voucher\ benefits\ for\ all\ nurses|foxtrot\ voucher\ benefit\ of\ \$12345|foxtrot\ voucher\ benefits\ of\ \$12345|foxtrot\ voucher\ benefit\ worth\ \$12345|foxtrot\ voucher\ benefits\ worth\ \$12345|foxtrot\ voucher\ benefit\ up\ to\ \$12345|foxtrot\ voucher\ benefits\ up\ to\ \$12345|foxtrot\ voucher\ benefit\ \$12345|foxtrot\ voucher\ benefits\ \$12345|\$12345\ foxtrot\ voucher\ benefit|\$12345\ foxtrot\ voucher\ benefits|up\ to\ \$12345\ foxtrot\ voucher\ benefit|up\ to\ \$12345\ foxtrot\ voucher\ benefits|a\ foxtrot\-voucher\-benefits|a\ foxtrot\-voucher\-benefit\ program|a\ foxtrot\-voucher\-benefits\ program|a\ foxtrot\-voucher\-benefit\ plan|a\ foxtrot\-voucher\-benefits\ plan|a\ foxtrot\-voucher\-benefit\ package|a\ foxtrot\-voucher\-benefits\ package|the\ foxtrot\-voucher\-benefit\ program|the\ foxtrot\-voucher\-benefits\ program|the\ foxtrot\-voucher\-benefit\ plan|the\ foxtrot\-voucher\-benefits\ plan|the\ foxtrot\-voucher\-benefit\ package|the\ foxtrot\-voucher\-benefits\ package|complimentary\ foxtrot\ voucher\ benefit\ for\ volunteers|complimentary\ foxtrot\ voucher\ benefits\ for\ volunteers|complimentary\ foxtrot\ voucher\ benefit\ for\ dependents|complimentary\ foxtrot\ voucher\ benefits\ for\ dependents|complimentary\ foxtrot\ voucher\ benefit\ for\ staff|complimentary\ foxtrot\ voucher\ benefits\ for\ staff|complimentary\ foxtrot\ voucher\ benefit\ for\ employees|complimentary\ foxtrot\ voucher\ benefits\ for\ employees|complimentary\ foxtrot\-voucher\-benefit|complimentary\ foxtrot\-voucher\-benefits|yearly\ foxtrot\ voucher\ benefit\ for\ volunteers|yearly\ foxtrot\ voucher\ benefits\ for\ volunteers|yearly\ foxtrot\ voucher\ benefit\ for\ dependents|yearly\ foxtrot\ voucher\ benefits\ for\ dependents|yearly\ foxtrot\ voucher\ benefit\ for\ staff|yearly\ foxtrot\ voucher\ benefits\ for\ staff|yearly\ foxtrot\ voucher\ benefit\ for\ employees|yearly\ foxtrot\ voucher\ benefits\ for\ employees|yearly\ foxtrot\-voucher\-benefit|yearly\ foxtrot\-voucher\-benefits|foxtrot\ voucher\ benefit\ for\ all\ volunteers|foxtrot\ voucher\ benefits\ for\ all\ volunteers|foxtrot\ voucher\ benefit\ for\ all\ dependents|foxtrot\ voucher\ benefits\ for\ all\ dependents|foxtrot\ voucher\ benefit\ program\ for\ volunteers|foxtrot\ voucher\ benefits\ program\ for\ volunteers|foxtrot\ voucher\ benefit\ program\ for\ dependents|foxtrot\ voucher\ benefits\ program\ for\ dependents|foxtrot\ voucher\ benefit\ plan\ for\ volunteers|foxtrot\ voucher\ benefits\ plan\ for\ volunteers|foxtrot\ voucher\ benefit\ plan\ for\ dependents|foxtrot\ voucher\ benefits\ plan\ for\ dependents|the\ foxtrot\ voucher\-benefit|free\ foxtrot\-voucher\-benefit|free\ foxtrot\-voucher\-benefits|monthly\ foxtrot\-voucher\-benefit|monthly\ foxtrot\-voucher\-benefits|our\ foxtrot\-voucher\-benefit|our\ foxtrot\-voucher\-benefits|your\ foxtrot\-voucher\-benefit|your\ foxtrot\-voucher\-benefits|with\ foxtrot\-voucher\-benefit|with\ foxtrot\-voucher\-benefits|includes\ foxtrot\-voucher\-benefit|includes\ foxtrot\-voucher\-benefits|includes\ a\ foxtrot\-voucher\-benefit|includes\ a\ foxtrot\-voucher\-benefits|includes\ the\ foxtrot\-voucher\-benefit|includes\ the\ foxtrot\-voucher\-benefits|with\ a\ foxtrot\-voucher\-benefit|with\ a\ foxtrot\-voucher\-benefits|with\ the\ foxtrot\-voucher\-benefit|with\ the\ foxtrot\-voucher\-benefits|free\ foxtrot\ voucher\-benefit|free\ foxtrot\ voucher\-benefits|monthly\ foxtrot\ voucher\-benefit|monthly\ foxtrot\ voucher\-benefits|our\ foxtrot\ voucher\-benefit|our\ foxtrot\ voucher\-benefits|foxtrot\-voucher\-benefit\ program|foxtrot\-voucher\-benefits\ program|free\ foxtrot\-voucher\-benefit\ program|monthly\ foxtrot\-voucher\-benefit\ program|foxtrot\-voucher\-benefit\ plan|foxtrot\-voucher\-benefits\ plan|free\ foxtrot\-voucher\-benefit\ plan|monthly\ foxtrot\-voucher\-benefit\ plan|foxtrot\-voucher\-benefit\ package|foxtrot\-voucher\-benefits\ package|free\ foxtrot\-voucher\-benefit\ package|monthly\ foxtrot\-voucher\-benefit\ package|\(foxtrot\-voucher\-benefit\)|\(foxtrot\-voucher\-benefits\)|\(foxtrot\ voucher\ benefits\)|\(foxtrot\-voucher\ benefit\)|\(foxtrot\-voucher\ benefits\)|foxtrot\-voucher\-benefit\.\.\.|foxtrot\-voucher\-benefits\.\.\.|excellent\ foxtrot\ voucher\ benefit|excellent\ foxtrot\ voucher\ benefits|excellent\ foxtrot\-voucher\-benefit|excellent\ foxtrot\-voucher\-benefits|generous\ foxtrot\-voucher\-benefit|generous\ foxtrot\-voucher\-benefits|a\ generous\ foxtrot\ voucher\ benefit|a\ generous\ foxtrot\ voucher\ benefits|a\ generous\ foxtrot\-voucher\-benefit|a\ generous\ foxtrot\-voucher\-benefits|the\ generous\ foxtrot\ voucher\ benefit|the\ generous\ foxtrot\ voucher\ benefits|the\ generous\ foxtrot\-voucher\-benefit|the\ generous\ foxtrot\-voucher\-benefits|great\ foxtrot\-voucher\-benefit|great\ foxtrot\-voucher\-benefits|fantastic\ foxtrot\ voucher\ benefit|fantastic\ foxtrot\ voucher\ benefits|fantastic\ foxtrot\-voucher\-benefit|fantastic\ foxtrot\-voucher\-benefits|amazing\ foxtrot\-voucher\-benefit|amazing\ foxtrot\-voucher\-benefits|superb\ foxtrot\ voucher\ benefit|superb\ foxtrot\ voucher\ benefits|superb\ foxtrot\-voucher\-benefit|superb\ foxtrot\-voucher\-benefits|outstanding\ foxtrot\-voucher\-benefit|outstanding\ foxtrot\-voucher\-benefits|incredible\ foxtrot\ voucher\ benefit|incredible\ foxtrot\ voucher\ benefits|incredible\ foxtrot\-voucher\-benefit|incredible\ foxtrot\-voucher\-benefits|foxtrot\ voucher\ benefit\ provided\ to\ staff|foxtrot\ voucher\ benefits\ provided\ to\ staff|foxtrot\ voucher\ benefit\ provided\ to\ employees|foxtrot\ voucher\ benefits\ provided\ to\ employees|foxtrot\ voucher\ benefit\ provided\ to\ all\ staff|foxtrot\ voucher\ benefits\ provided\ to\ all\ staff|foxtrot\ voucher\ benefit\ provided\ to\ all\ employees|foxtrot\ voucher\ benefits\ provided\ to\ all\ employees|foxtrot\ voucher\ benefit\ on\ offer|foxtrot\ voucher\ benefits\ on\ offer|foxtrot\ voucher\ benefit\ after\ 30\ days|foxtrot\ voucher\ benefits\ after\ 30\ days|foxtrot\ voucher\ benefit\ after\ 60\ days|foxtrot\ voucher\ benefits\ after\ 60\ days|foxtrot\ voucher\ benefit\ after\ 90\ days|foxtrot\ voucher\ benefits\ after\ 90\ days|foxtrot\ voucher\ benefit\ after\ 3\ months|foxtrot\ voucher\ benefits\ after\ 3\ months|foxtrot\ voucher\ benefit\ after\ six\ months|foxtrot\ voucher\ benefits\ after\ six\ months|foxtrot\ voucher\ benefits\ worth\ \$500|foxtrot\ voucher\ benefits\ worth\ \$100|foxtrot\ voucher\ benefit\ valued\ at\ \$500|foxtrot\ voucher\ benefits\ valued\ at\ \$500|foxtrot\ voucher\ benefit\ worth\ 500|foxtrot\ voucher\ benefits\ worth\ 500|foxtrot\ voucher\ benefit\ worth\ 500\ dollars|foxtrot\ voucher\ benefits\ worth\ 500\ dollars|a\ foxtrot\ voucher\ benefit\ on\ offer|the\ foxtrot\ voucher\ benefit\ on\ offer|foxtrot﻿voucher﻿benefit|foxtrot﻿voucher﻿benefits|foxtrot\ voucher﻿benefit|foxtrot\ voucher﻿benefits|foxtrot﻿voucher\ benefit|plus\ a\ foxtrot\ voucher\ benefit|plus\ a\ foxtrot\ voucher\ benefits|plus\ a\ foxtrot\-voucher\-benefit|plus\ a\ foxtrot\-voucher\-benefits|also\ a\ foxtrot\ voucher\ benefit|also\ a\ foxtrot\ voucher\ benefits|also\ a\ foxtrot\-voucher\-benefit|also\ a\ foxtrot\-voucher\-benefits|plus\ the\ foxtrot\ voucher\ benefit|plus\ the\ foxtrot\ voucher\ benefits|plus\ the\ foxtrot\-voucher\-benefit|plus\ the\ foxtrot\-voucher\-benefits|also\ the\ foxtrot\ voucher\ benefit|also\ the\ foxtrot\ voucher\ benefits|also\ the\ foxtrot\-voucher\-benefit|also\ the\ foxtrot\-voucher\-benefits|plus\ foxtrot\-voucher\-benefit|plus\ foxtrot\-voucher\-benefits|also\ foxtrot\-voucher\-benefit|also\ foxtrot\-voucher\-benefits|foxtrot\ voucher\ benefit\ worth\ up\ to\ \$500|foxtrot\ voucher\ benefits\ worth\ up\ to\ \$500|foxtrot\ voucher\ benefit\ worth\ up\ to\ \$100|foxtrot\ voucher\ benefits\ worth\ up\ to\ \$100|foxtrot\ voucher\ benefit\ worth\ up\ to\ \$250|foxtrot\ voucher\ benefits\ worth\ up\ to\ \$250|foxtrot\ voucher\ benefit\ worth\ up\ to\ \$1000|foxtrot\ voucher\ benefits\ worth\ up\ to\ \$1000|foxtrot\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|foxtrot\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|foxtrot\ voucher\ benefit\ on\ offer\ now|foxtrot\ voucher\ benefits\ on\ offer\ now|foxtrot\ voucher\ benefit\ after\ three\ months|foxtrot\ voucher\ benefits\ after\ three\ months|foxtrot\ voucher\ benefit\ after\ 6\ months|foxtrot\ voucher\ benefits\ after\ 6\ months|foxtrot\ voucher\ benefit\ after\ one\ year|foxtrot\ voucher\ benefits\ after\ one\ year|foxtrot\ voucher\ benefit\ after\ 1\ year|foxtrot\ voucher\ benefits\ after\ 1\ year|foxtrot\ voucher\ benefit\ after\ 12\ months|foxtrot\ voucher\ benefits\ after\ 12\ months|foxtrot\ voucher\ benefit\ from\ day\ 1|foxtrot\ voucher\ benefits\ from\ day\ 1|foxtrot\ voucher\ benefit\ starting\ day\ one|foxtrot\ voucher\ benefits\ starting\ day\ one|foxtrot\ voucher\ benefit\ after\ 90\ days\ of\ employment|foxtrot\ voucher\ benefits\ after\ 90\ days\ of\ employment|foxtrot\ voucher\ benefit\ provided\ to\ all\ team\ members|foxtrot\ voucher\ benefits\ provided\ to\ all\ team\ members|foxtrot\ voucher\ benefits\ for\ all\ team\ members|a\ foxtrot\ voucher\ benefit\ worth\ \$500|the\ foxtrot\ voucher\ benefit\ worth\ \$500|a\ foxtrot\ voucher\ benefits\ on\ offer|the\ foxtrot\ voucher\ benefits\ on\ offer|a\ foxtrot\ voucher\ benefit\ on\ offer\ now|the\ foxtrot\ voucher\ benefit\ on\ offer\ now|plus\ a\ foxtrot\ voucher\ benefit\ program|also\ a\ foxtrot\ voucher\ benefit\ program|foxtrot\ voucher\ benefit\ program\ on\ offer|foxtrot\ voucher\ benefits\ program\ on\ offer|foxtrot\ voucher\ benefit\ perk\ on\ offer|foxtrot\ voucher\ benefits\ perk\ on\ offer|foxtrot\ voucher\ benefit\ etc|foxtrot\ voucher\ benefits\ etc|foxtrot\ voucher\ benefit\ etc\.|foxtrot\ voucher\ benefits\ etc\.|foxtrot\ voucher\ benefit\ provided!|foxtrot\ voucher\ benefits\ provided!|foxtrot\ voucher\ benefit\ as\ standard|foxtrot\ voucher\ benefits\ as\ standard|foxtrot\ voucher\ benefit\ included\ now|foxtrot\ voucher\ benefits\ included\ now|foxtrot\ voucher\ benefit\ included\ daily|foxtrot\ voucher\ benefits\ included\ daily|foxtrot\ voucher\ benefit\ included\ weekly|foxtrot\ voucher\ benefits\ included\ weekly|foxtrot\ voucher\ benefit\ included\ monthly|foxtrot\ voucher\ benefits\ included\ monthly|foxtrot\ voucher\ benefit\ included\ today|foxtrot\ voucher\ benefits\ included\ today|foxtrot\ voucher\ benefit\ provided\ now|foxtrot\ voucher\ benefits\ provided\ now|foxtrot\ voucher\ benefit\ provided\ daily|foxtrot\ voucher\ benefits\ provided\ daily|foxtrot\ voucher\ benefit\ provided\ today|foxtrot\ voucher\ benefits\ provided\ today|a\ foxtrot\ voucher\ benefit!|a\ foxtrot\ voucher\ benefits!|the\ foxtrot\ voucher\ benefit!|a\ foxtrot\ voucher\ benefit\ included\ now|the\ foxtrot\ voucher\ benefit\ included\ now|a\ foxtrot\ voucher\ benefit\ etc|the\ foxtrot\ voucher\ benefit\ etc|foxtrot\-voucher\-benefit\ etc|foxtrot\-voucher\-benefits\ etc|foxtrot\-voucher\-benefit\ included\ now|foxtrot\-voucher\-benefits\ included\ now|foxtrot\ voucher\ benefit\ upon\ hire|foxtrot\ voucher\ benefits\ upon\ hire|foxtrot\ voucher\ benefit\ on\ hire|foxtrot\ voucher\ benefits\ on\ hire|foxtrot\ voucher\ benefit\ at\ hire|foxtrot\ voucher\ benefits\ at\ hire|foxtrot\ voucher\ benefit\ upon\ hiring|foxtrot\ voucher\ benefits\ upon\ hiring|foxtrot\ voucher\ benefit\ when\ hired|foxtrot\ voucher\ benefits\ when\ hired|foxtrot\ voucher\ benefit\ after\ hiring|foxtrot\ voucher\ benefits\ after\ hiring|foxtrot\ voucher\ benefit\ upon\ starting|foxtrot\ voucher\ benefits\ upon\ starting|foxtrot\ voucher\ benefit\ on\ starting|foxtrot\ voucher\ benefits\ on\ starting|foxtrot\ voucher\ benefit\ upon\ joining\ us|foxtrot\ voucher\ benefits\ upon\ joining\ us|foxtrot\ voucher\ benefit\ upon\ employment|foxtrot\ voucher\ benefits\ upon\ employment|foxtrot\ voucher\ benefit\ on\ employment|foxtrot\ voucher\ benefits\ on\ employment|foxtrot\ voucher\ benefit\ from\ hire|foxtrot\ voucher\ benefits\ from\ hire|foxtrot\ voucher\ benefit\ upon\ onboarding|foxtrot\ voucher\ benefits\ upon\ onboarding|foxtrot\ voucher\ benefit\ after\ onboarding|foxtrot\ voucher\ benefits\ after\ onboarding|foxtrot\ voucher\ benefit\ upon\ acceptance|foxtrot\ voucher\ benefits\ upon\ acceptance|foxtrot\ voucher\ benefit\ on\ acceptance|foxtrot\ voucher\ benefits\ on\ acceptance|a\ foxtrot\ voucher\ benefit\ upon\ hire|the\ foxtrot\ voucher\ benefit\ upon\ hire|foxtrot\-voucher\-benefit\ upon\ hire|foxtrot\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
