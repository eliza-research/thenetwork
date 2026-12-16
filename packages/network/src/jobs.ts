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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boboll\ voucher\ benefit|boboll\ voucher\ benefit\ program|boboll\ voucher\ provided\ benefit|boboll\ voucher\ allowance\ benefit|boboll\ voucher\ stipend\ benefit|boboll\ voucher\ coverage\ benefit|boboll\ voucher\ perk\ benefit\ program|boboll\ voucher\ access\ benefit\ program|boboll\ voucher\ benefit\ provided|employee\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ program\ provided|boboll\ voucher\ benefits|boboll\ voucher\ benefit\ included|boboll\ voucher\ benefit\ package|includes\ boboll\ voucher\ benefit|free\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\-program|boboll\-voucher\ benefit\-program|boboll\ voucher\ benefit\ plan|boboll\ voucher\ benefit\ offered|boboll\ voucher\ benefits\ program|boboll\ voucher\-benefit|boboll\-voucher\ benefit|boboll\-voucher\-benefit|boboll\ voucher\-benefit\ program|boboll\ voucher\ benefits\ package|employee\ boboll\ voucher\ benefits|boboll\ voucher\ benefits\ included|boboll\-voucher\ benefits|boboll\ voucher\ benefits\ plan|boboll\ voucher\ benefits\ offered|includes\ boboll\ voucher\ benefits|free\ boboll\ voucher\ benefits|a\ boboll\ voucher\ benefit|the\ boboll\ voucher\ benefit|\(boboll\ voucher\ benefit\)|boboll\ voucher\ benefit\?|boboll\ voucher\ benefit:|boboll\ voucher\ benefits\ program\ provided|boboll–voucher\ benefit|a\ boboll\ voucher\ benefits|the\ boboll\ voucher\ benefits|free\ boboll\ voucher\ benefits\ program|includes\ boboll\ voucher\ benefit\ program|free\ boboll\ voucher\ benefit\ program|boboll\ voucher\ benefit\ available|boboll\ voucher\ benefits\ available|employee\ boboll\ voucher\ benefits\ program|our\ boboll\ voucher\ benefit|with\ boboll\ voucher\ benefit|boboll\ voucher–benefit|boboll\ voucher\ benefit\ for\ employees|boboll\ voucher\ benefits\ for\ employees|boboll\ voucher\ benefit\ for\ all\ employees|boboll\ voucher\ benefit\ for\ staff|boboll\ voucher\ benefits\ for\ staff|boboll\ voucher\ benefit\ for\ all\ staff|boboll\ voucher\ benefits\ for\ all\ staff|boboll—voucher\ benefit|boboll\ voucher—benefit|boboll—voucher\ benefits|boboll\ voucher—benefits|boboll–voucher\ benefits|boboll\ voucher–benefits|boboll\ voucher\-benefits|boboll\-voucher\-benefits|boboll\ voucher\-benefits\ program|boboll\-voucher\ benefits\ program|boboll\ voucher\ benefits\ for\ all\ employees|boboll\-voucher\ benefit\ program|boboll\-voucher\ benefit\ plan|boboll\-voucher\ benefits\ plan|boboll\ voucher\ benefit\ programs|boboll\ voucher\ benefits\ programs|boboll\ voucher\ benefits\-program|boboll–voucher\ benefit\ program|boboll—voucher\ benefit\ program|a\ boboll\ voucher\ benefit\ program|the\ boboll\ voucher\ benefit\ program|a\ boboll\ voucher\ benefits\ program|boboll–voucher–benefit|boboll–voucher–benefits|boboll—voucher—benefit|boboll\ voucher\ benefit\ for\ team|boboll\ voucher\ benefits\ for\ team|boboll\ voucher\ benefit\ for\ the\ team|boboll\ voucher\ benefits\ for\ the\ team|including\ boboll\ voucher\ benefit|including\ boboll\ voucher\ benefits|includes\ a\ boboll\ voucher\ benefit|includes\ the\ boboll\ voucher\ benefit|including\ a\ boboll\ voucher\ benefit|including\ the\ boboll\ voucher\ benefit|your\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ packages|boboll\ voucher\ benefit\ plans|boboll\ voucher\ benefits\ packages|boboll\ voucher\ benefits\ plans|boboll\ voucher\ benefit\ for\ everyone|boboll\ voucher\ benefits\ for\ everyone|boboll\ voucher\ benefit\ for\ members|boboll\ voucher\ benefit\ for\ workers|boboll—voucher—benefits|boboll\ voucher\ benefit\ for\ team\ members|boboll\ voucher\ benefits\ for\ team\ members|boboll\ voucher\ benefit\ for\ colleagues|boboll\ voucher\ benefits\ for\ colleagues|boboll\ voucher\ benefit\ for\ teammates|boboll\ voucher\ benefits\ for\ teammates|boboll\ voucher\ benefits\ for\ workers|boboll\ voucher\ benefit\ for\ all\ workers|boboll\ voucher\ benefit\ for\ personnel|boboll\ voucher\ benefits\ for\ personnel|boboll\ voucher\ benefits\ for\ all\ workers|boboll\ voucher\ benefit\ for\ all\ teammates|boboll\ voucher\ benefit\ for\ all\ personnel|boboll\ voucher\ benefits\ for\ all\ members|boboll\ voucher\ benefit\ for\ all\ members|boboll\ voucher\ benefit\ program\ for\ employees|boboll\ voucher\ benefits\ program\ for\ employees|boboll\ voucher\ benefit\ plan\ for\ staff|boboll\ voucher\ benefits\ plan\ for\ staff|boboll\ voucher\ benefit\ program\ for\ staff|boboll\ voucher\ benefit\ plan\ for\ employees|boboll\ voucher\ benefits\ program\ for\ staff|boboll\ voucher\ benefits\ plan\ for\ employees|boboll\ voucher\ benefit\ for\ our\ staff|boboll\ voucher\ benefits\ for\ our\ staff|boboll\ voucher\ benefit\ for\ our\ team|boboll\ voucher\ benefits\ for\ our\ team|boboll\ voucher\ benefit\ for\ our\ employees|employee\ boboll\ voucher\ benefit\ program|employee\ boboll\ voucher\ benefit\ plan|employees\ boboll\ voucher\ benefit\ program|staff\ boboll\ voucher\ benefit\ program|monthly\ boboll\ voucher\ benefit|monthly\ boboll\ voucher\ benefits|monthly\ boboll\ voucher\ benefit\ program|monthly\ boboll\ voucher\ benefits\ program|monthly\ boboll\ voucher\ benefit\ plan|monthly\ boboll\ voucher\ benefits\ plan|free\ boboll\ voucher\ benefit\ plan|free\ boboll\ voucher\ benefits\ plan|boboll\ voucher\ benefit\ plan\ provided|boboll\ voucher\ benefits\ plan\ provided|boboll\ voucher\ benefit\ package\ provided|our\ boboll\ voucher\ benefits|boboll\-voucher\ benefit\ for\ staff|boboll\-voucher\ benefits\ for\ staff|boboll\-voucher\ benefit\ for\ employees|boboll\-voucher\ benefit\ for\ team|boboll\-voucher\ benefit\ for\ all\ employees|boboll\-voucher\ benefit\ for\ all\ staff|boboll\ voucher\ benefit\ for\ contractors|boboll\ voucher\ benefits\ for\ contractors|boboll\ voucher\ benefit\ scheme|boboll\ voucher\ benefits\ scheme|a\ boboll\-voucher\-benefit|a\ boboll\-voucher\ benefit|a\ boboll\ voucher\-benefit|the\ boboll\-voucher\-benefit|the\ boboll\-voucher\ benefits|the\ boboll\ voucher\-benefits|the\ boboll\-voucher\-benefits|boboll\-voucher\ benefits\ programs|boboll\-voucher\-benefits\ programs|boboll\ voucher\-benefits\ programs|annual\ boboll\ voucher\ benefit|annual\ boboll\ voucher\ benefits|annual\ boboll\ voucher\ benefit\ program|annual\ boboll\ voucher\ benefit\ plan|boboll\ voucher\ benefit\ for\ interns|boboll\ voucher\ benefits\ for\ interns|boboll\ voucher\ benefit\ program\ for\ interns|generous\ boboll\ voucher\ benefit|generous\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ for\ you|boboll\ voucher\ benefits\ for\ you|with\ a\ boboll\ voucher\ benefit|with\ a\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ program\ for\ team|boboll\ voucher\ benefits\ program\ for\ team|boboll\ voucher\ benefit\ plan\ for\ team|boboll\ voucher\ benefits\ plan\ for\ team|boboll\ voucher\ benefit\ program\ for\ the\ team|boboll\ voucher\ benefit\ plan\ for\ the\ team|boboll\ voucher\ benefit\ program\ for\ our\ team|boboll\ voucher\ benefit\ plan\ for\ our\ team|boboll\ voucher\ benefit\ package\ for\ team|boboll\ voucher\ benefits\ package\ for\ team|boboll\ voucher\ benefit\ programs\ for\ team|boboll\ voucher\ benefit\ plans\ for\ team|boboll\ voucher\ benefit\ for\ new\ hires|boboll\ voucher\ benefits\ for\ new\ hires|boboll\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ boboll\ voucher\ benefit|quarterly\ boboll\ voucher\ benefits|quarterly\ boboll\ voucher\ benefit\ program|quarterly\ boboll\ voucher\ benefit\ plan|boboll\ vouchers\ benefit|boboll\ vouchers\ benefits|boboll\ voucher\ benefit\ monthly|boboll\ voucher\ benefits\ monthly|wellness\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\.\.\.|boboll\ voucher\ benefit\ program\ for\ all\ employees|boboll\ voucher\ benefit\ plan\ for\ all\ staff|boboll\ voucher\ benefit\ package\ for\ employees|boboll\ voucher\ benefit\ program\ for\ contractors|boboll\ voucher\ benefit\ scheme\ for\ employees|boboll\ voucher\ benefit\ for\ all\ team\ members|boboll\ voucher\ benefit\ available\ for\ employees|boboll\ voucher\ benefit\ included\ for\ staff|boboll\ voucher\ benefit\ stipend|boboll\ voucher\ benefit\ of\ \$100|boboll\ voucher\ benefits\ program\ for\ all\ employees|boboll\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ boboll\ voucher\ benefit|free\ monthly\ boboll\ voucher\ benefits|monthly\ free\ boboll\ voucher\ benefit|free\ weekly\ boboll\ voucher\ benefit|free\ annual\ boboll\ voucher\ benefit|free\ quarterly\ boboll\ voucher\ benefit|weekly\ boboll\ voucher\ benefit|weekly\ boboll\ voucher\ benefits|daily\ boboll\ voucher\ benefit|daily\ boboll\ voucher\ benefits|generous\ boboll\ voucher\ benefit\ program|generous\ boboll\ voucher\ benefits\ program|generous\ boboll\ voucher\ benefit\ plan|generous\ boboll\ voucher\ benefit\ package|monthly\ boboll\ voucher\ benefit\ package|monthly\ boboll\ voucher\ benefits\ package|annual\ boboll\ voucher\ benefit\ package|quarterly\ boboll\ voucher\ benefit\ package|weekly\ boboll\ voucher\ benefit\ package|monthly\ boboll\ voucher\ stipend\ benefit|boboll\ voucher\ benefit\ entitlement|boboll\ voucher\ benefits\ entitlement|boboll\ voucher\ benefit\ offer|boboll\ voucher\ benefits\ offer|boboll\ voucher\ benefit\ perk|boboll\ voucher\ benefits\ perk|boboll\ voucher\ benefit\ available\ for\ staff|boboll\ voucher\ benefit\ \(included\)|boboll\ voucher\ benefits\ \(included\)|free\ boboll\ voucher\ benefit\ for\ staff|free\ boboll\ voucher\ benefits\ for\ staff|free\ boboll\ voucher\ benefit\ for\ employees|free\ boboll\ voucher\ benefits\ for\ employees|free\ boboll\ voucher\ benefit\ for\ team|free\ boboll\ voucher\ benefit\ for\ all\ staff|free\ boboll\ voucher\ benefit\ for\ our\ staff|free\ boboll\ voucher\ benefit\ for\ our\ team|our\ boboll\ voucher\ benefit\ program|our\ boboll\ voucher\ benefits\ program|our\ boboll\ voucher\ benefit\ plan|our\ boboll\ voucher\ benefits\ plan|our\ boboll\ voucher\ benefit\ package|our\ boboll\ voucher\ benefits\ package|your\ boboll\ voucher\ benefit\ program|your\ boboll\ voucher\ benefit\ plan|boboll\ voucher\ benefit\ for\ remote\ staff|boboll\ voucher\ benefits\ for\ remote\ staff|boboll\ voucher\ benefit\ for\ remote\ employees|boboll\ voucher\ benefits\ for\ remote\ employees|boboll\ voucher\ benefit\ for\ remote\ team|boboll\ voucher\ benefit\ for\ remote\ workers|boboll\ voucher\ benefit\ for\ remote\ team\ members|remote\ boboll\ voucher\ benefit|remote\ boboll\ voucher\ benefits|remote\ boboll\ voucher\ benefit\ program|boboll\ voucher\ benefit\ for\ hybrid\ staff|boboll\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ for\ on\-site\ staff|staff\ boboll\ voucher\ benefit|staff\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ schemes|boboll\ voucher\ benefits\ schemes|boboll\ voucher\ benefit\ of\ \$50|boboll\ voucher\ benefits\ of\ \$50|boboll\ voucher\ benefit\ of\ \$25|boboll\ voucher\ benefit\ of\ \$200|monthly\ free\ boboll\ voucher\ benefits|free\ monthly\ boboll\ voucher\ benefit\ program|with\ boboll\ voucher\ benefits|with\ the\ boboll\ voucher\ benefit|with\ the\ boboll\ voucher\ benefits|our\ boboll\ voucher\ benefit\ for\ staff|our\ boboll\ voucher\ benefits\ for\ staff|our\ boboll\ voucher\ benefit\ for\ employees|our\ boboll\ voucher\ benefit\ for\ team|your\ boboll\ voucher\ benefit\ for\ staff|boboll\ voucher\ benefits\ provided|boboll\ voucher\ benefit\ provided\ for\ staff|weekly\ boboll\ voucher\ benefit\ program|weekly\ boboll\ voucher\ benefits\ program|weekly\ boboll\ voucher\ benefit\ plan|daily\ boboll\ voucher\ benefit\ program|boboll\ voucher\ benefit\ for\ part\-timers|boboll\ voucher\ benefits\ for\ part\-timers|boboll\ voucher\ benefit\ for\ part\-time\ staff|boboll\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ boboll\ voucher\ benefit|complimentary\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ for\ vendors|boboll\ voucher\ benefits\ for\ vendors|boboll\ voucher\ benefit\ onsite|boboll\ voucher\ benefits\ onsite|boboll\ voucher\ benefit\ on\-site|boboll\ voucher\ benefit\ for\ seasonal\ staff|boboll\ voucher\ benefits\ for\ seasonal\ staff|boboll\ voucher\ benefit\ for\ temporary\ staff|boboll\ voucher\ benefits\ for\ temporary\ staff|boboll\ voucher\ benefit\ for\ contract\ staff|boboll\ voucher\ benefits\ for\ contract\ staff|boboll\ voucher\ benefits\ for\ on\-site\ staff|boboll\ voucher\ benefits\ for\ on\-site\ employees|boboll\ voucher\ benefits\ for\ hybrid\ staff|boboll\ voucher\ benefits\ for\ hybrid\ employees|boboll\ voucher\ benefit\ for\ hybrid\ team|boboll\ voucher\ benefits\ for\ hybrid\ team|boboll\ voucher\ benefits\ for\ remote\ workers|boboll\ voucher\ benefit\ for\ on\-site\ team|boboll\ voucher\ benefits\ for\ on\-site\ team|boboll\ voucher\ benefit\ for\ on\-site\ workers|boboll\ voucher\ benefits\ for\ on\-site\ workers|boboll\ voucher\ benefit\ included\ for\ everyone|boboll\ voucher\ benefits\ included\ for\ everyone|boboll\ voucher\ benefit\ \(free\)|boboll\ voucher\ benefits\ \(free\)|boboll\ voucher\ benefit\ for\ seasonal\ employees|boboll\ voucher\ benefit\ for\ temporary\ employees|seasonal\ boboll\ voucher\ benefit|temporary\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ for\ seasonal\ workers|boboll\ voucher\ benefits\ for\ seasonal\ workers|boboll\ voucher\ benefit\ for\ contract\ workers|boboll\ voucher\ benefits\ for\ contract\ workers|boboll\ voucher\ benefit\ for\ hybrid\ workers|boboll\ voucher\ benefits\ for\ hybrid\ workers|boboll\ voucher\ benefit\ options|boboll\ voucher\ benefits\ options|boboll\ voucher\ benefit\ option|boboll\ voucher\ benefit\ for\ volunteers|boboll\ voucher\ benefits\ for\ volunteers|boboll\ voucher\ benefits\?|boboll\ voucher\ benefits:|boboll\ voucher\ benefits\.|boboll\ voucher\ benefits!|boboll\ voucher\ benefits\)|boboll\ voucher\ benefit\ included\ for\ all|employees\ boboll\ voucher\ benefit|employees\ boboll\ voucher\ benefits|a\ boboll\ voucher\ benefit\ for\ employees|a\ boboll\ voucher\ benefit\ for\ staff|the\ boboll\ voucher\ benefit\ for\ employees|the\ boboll\ voucher\ benefit\ for\ staff|boboll\ voucher\ benefit\ for\ the\ whole\ team|boboll\ voucher\ benefits\ for\ the\ whole\ team|boboll\ voucher\ benefit\ for\ everybody|boboll\ voucher\ benefits\ for\ everybody|paid\ boboll\ voucher\ benefit|paid\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ reimbursement|boboll\ voucher\ benefits\ reimbursement|boboll\ voucher\ benefit\ for\ new\ staff|boboll\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ boboll\ voucher\ benefit|includes\ generous\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ for\ new\ employees|boboll\ voucher\ benefits\ for\ new\ employees|boboll\ voucher\ benefit\ for\ all|boboll\ voucher\ benefits\ for\ all|boboll\ voucher\ benefit\ for\ the\ staff|boboll\ voucher\ benefits\ for\ the\ staff|boboll\ voucher\ benefit\ for\ the\ employees|boboll\ voucher\ benefits\ for\ the\ employees|boboll\ voucher\ benefit\ for\ people|boboll\ voucher\ benefits\ for\ people|boboll\ voucher\ benefit\ for\ the\ office|boboll\ voucher\ benefits\ for\ the\ office|offers\ boboll\ voucher\ benefit|offers\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ at\ no\ cost|boboll\ voucher\ benefits\ at\ no\ cost|boboll\ voucher\ benefit\ annually|boboll\ voucher\ benefits\ annually|boboll\ voucher\ benefit\ yearly|boboll\ voucher\ benefits\ yearly|boboll\ voucher\ benefit\ for\ staff\ members|boboll\ voucher\ benefits\ for\ staff\ members|boboll\ voucher\ benefit\ of\ \$75|boboll\ voucher\ benefit\ of\ \$150|boboll\ voucher\ benefit\ of\ \$1000|yearly\ boboll\ voucher\ benefit|yearly\ boboll\ voucher\ benefits|we\ offer\ a\ boboll\ voucher\ benefit|we\ offer\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ applies|boboll\ voucher\ benefits\ apply|boboll\ voucher\ benefit\ eligibility|boboll\ voucher\ benefits\ eligibility|boboll\ voucher\ benefit\ for\ freelancers|boboll\ voucher\ benefits\ for\ freelancers|boboll\ voucher\ benefit\ for\ gig\ workers|boboll\ voucher\ benefit\ for\ shift\ workers|boboll\ voucher\ benefit\ for\ night\ staff|boboll\ voucher\ benefit\ for\ weekend\ staff|boboll\ voucher\ benefit\ for\ hourly\ staff|boboll\ voucher\ benefit\ for\ managers|boboll\ voucher\ benefit\ for\ directors|boboll\ voucher\ benefit\ for\ drivers|boboll\ voucher\ benefit\ for\ nurses|boboll\ voucher\ benefit\ for\ trainees|boboll\ voucher\ benefit\ for\ part\-time\ workers|boboll\ voucher\ benefits\ for\ part\-time\ workers|boboll\ voucher\ benefit\ for\ full\-time\ workers|boboll\ voucher\ benefits\ for\ full\-time\ workers|boboll\ voucher\ benefit\ for\ our\ contractors|boboll\ voucher\ benefits\ for\ our\ contractors|boboll\ voucher\ benefit\ of\ \$250|boboll\ voucher\ benefit\ of\ \$300|boboll\ voucher\ benefit\ worth\ \$100|boboll\ voucher\ benefit\ worth\ \$500|boboll\ voucher\ benefit\ up\ to\ \$100|boboll\ voucher\ benefits\ up\ to\ \$100|boboll\ voucher\ benefit\ \(monthly\)|boboll\ voucher\ benefits\ \(monthly\)|boboll\ voucher\ benefit\ \(remote\)|boboll\ voucher\ benefit\ \(for\ employees\)|boboll\ voucher\ benefit\ subsidy|boboll\ voucher\ benefit\ discount|boboll\ voucher\ benefit\ voucher|subsidized\ boboll\ voucher\ benefit|subsidized\ boboll\ voucher\ benefits|company\ boboll\ voucher\ benefit|company\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ –\ program|boboll\ voucher\ benefit\ –\ included|boboll\ voucher\ benefit!!|boboll\ voucher\ benefits!!|boboll\ voucher\ benefit!\?|boboll\ voucher\ benefit\ for\ students|boboll\ voucher\ benefits\ for\ students|boboll\ voucher\ benefit\ for\ learners|boboll\ voucher\ benefits\ for\ learners|boboll\ voucher\ benefit\ for\ pupils|boboll\ voucher\ benefit\ for\ teachers|boboll\ voucher\ benefit\ for\ parents|boboll\ voucher\ benefit\ for\ graduates|boboll\ voucher\ benefit\ for\ alumni|boboll\ voucher\ benefit\ for\ a\ student|student\ boboll\ voucher\ benefit|student\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ credit|boboll\ voucher\ benefits\ credit|boboll\ voucher\ benefit\ credits|boboll\ voucher\ benefit\ worth\ \$250|boboll\ voucher\ benefits\ worth\ \$250|boboll\ voucher\ benefit\ worth\ \$50|boboll\ voucher\ benefit\ worth\ \$200|boboll\ voucher\ benefit\ worth\ \$75|boboll\ voucher\ benefit\ worth\ \$150|boboll\ voucher\ benefit\ of\ \$500|boboll\ voucher\ benefits\ of\ \$500|boboll\ voucher\ benefit\ up\ to\ \$250|boboll\ voucher\ benefits\ up\ to\ \$250|boboll\ voucher\ benefit\ allowance|boboll\ voucher\ benefits\ allowance|boboll\ voucher\ benefit\ cashback|boboll\ voucher\ benefit\ rebate|boboll\ voucher\ benefit\ refund|boboll\ voucher\ benefit\-programs|boboll\ voucher\ benefits\-programs|boboll\ voucher\ benefit\-plans|boboll\ voucher\ benefit\-packages|boboll\ voucher\ benefit–program|boboll\ voucher\ benefit–programs|boboll\ voucher\ benefit–plan|boboll\ voucher\ benefit–plans|boboll\ voucher\ benefit–package|boboll\ voucher\ benefit–packages|boboll\ voucher\ benefits–program|boboll\ voucher\ benefits–programs|boboll\ voucher\ benefit—program|boboll\ voucher\ benefit—programs|boboll\ voucher\ benefit—plan|boboll\ voucher\ benefit—package|boboll\ voucher\ benefit\ \(staff\)|boboll\ voucher\ benefits\ \(staff\)|boboll\ voucher\ benefit\ \(employees\)|boboll\ voucher\ benefit\ \(team\)|boboll\ voucher\ benefit\ \(all\ staff\)|boboll\ voucher\ benefit\ \(everyone\)|boboll\ voucher\ benefit\ \(for\ staff\)|no\ boboll\ voucher\ benefit|no\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ policy|boboll\ voucher\ benefits\ policy|boboll\ voucher\ benefit\ policies|boboll\ voucher\ benefits–plan|boboll\ voucher\ benefits–plans|boboll\ voucher\ benefits–package|boboll\ voucher\ benefits–packages|boboll\ voucher\ benefits—program|boboll\ voucher\ benefits—programs|boboll\ voucher\ benefits—plan|boboll\ voucher\ benefits—plans|boboll\ voucher\ benefits—package|boboll\ voucher\ benefits—packages|boboll\ voucher\ benefit—plans|boboll\ voucher\ benefit—packages|boboll\ voucher\ benefit\-perk|boboll\ voucher\ benefit\-perks|boboll\ voucher\ benefits\-perk|boboll\ voucher\ benefit\-scheme|boboll\ voucher\ benefit\-schemes|boboll\ voucher\ benefit\-option|boboll\ voucher\ benefit\-options|boboll\ voucher\ benefit\-policy|boboll\ voucher\ benefit\-policies|boboll\ voucher\ benefit\-entitlement|boboll\ voucher\ benefit\-reimbursement|boboll\ voucher\ benefit\-stipend|boboll\ voucher\ benefit\-allowance|a\ boboll\ voucher\ benefit\ plan|a\ boboll\ voucher\ benefit\ plans|a\ boboll\ voucher\ benefit\ package|a\ boboll\ voucher\ benefit\ packages|a\ boboll\ voucher\ benefits\ plan|a\ boboll\ voucher\ benefits\ package|a\ boboll\ voucher\ benefit\ perk|a\ boboll\ voucher\ benefit\ scheme|a\ boboll\ voucher\ benefit\ policy|the\ boboll\ voucher\ benefit\ plan|the\ boboll\ voucher\ benefit\ package|the\ boboll\ voucher\ benefits\ plan|the\ boboll\ voucher\ benefits\ package|the\ boboll\ voucher\ benefit\ perk|the\ boboll\ voucher\ benefit\ scheme|boboll\ voucher\ benefit\ today|boboll\ voucher\ benefits\ today|boboll\ voucher\ benefit\ now|boboll\ voucher\ benefits\ now|boboll\ voucher\ benefit\ plan\ today|boboll\ voucher\ benefit\ program\ today|boboll\ voucher\ benefit\ of\ \$400|boboll\ voucher\ benefits\ of\ \$400|boboll\ voucher\ benefit\ worth\ \$400|boboll\ voucher\ benefits\ worth\ \$400|boboll\ voucher\ benefit\ up\ to\ \$400|boboll\ voucher\ benefits\ up\ to\ \$400|boboll\ voucher\ benefit\ of\ \$600|boboll\ voucher\ benefits\ of\ \$600|boboll\ voucher\ benefit\ worth\ \$600|boboll\ voucher\ benefits\ worth\ \$600|boboll\ voucher\ benefit\ up\ to\ \$600|boboll\ voucher\ benefits\ up\ to\ \$600|boboll\ voucher\ benefit\ of\ \$800|boboll\ voucher\ benefits\ of\ \$800|boboll\ voucher\ benefit\ worth\ \$800|boboll\ voucher\ benefits\ worth\ \$800|boboll\ voucher\ benefit\ up\ to\ \$800|boboll\ voucher\ benefits\ up\ to\ \$800|boboll\ voucher\ benefit\ for\ dads|boboll\ voucher\ benefits\ for\ dads|boboll\ voucher\ benefit\ for\ fathers|boboll\ voucher\ benefits\ for\ fathers|boboll\ voucher\ benefits\ for\ parents|boboll\ voucher\ benefit\ for\ crew|boboll\ voucher\ benefits\ for\ crew|boboll\ voucher\ benefit\ for\ aides|boboll\ voucher\ benefits\ for\ aides|boboll\ voucher\ benefit\ for\ temps|boboll\ voucher\ benefits\ for\ temps|boboll\ voucher\ benefit\ for\ helpers|boboll\ voucher\ benefits\ for\ helpers|boboll\ voucher\ benefit\ for\ apprentices|boboll\ voucher\ benefits\ for\ apprentices|boboll\ voucher\ benefit\ for\ applicants|boboll\ voucher\ benefits\ for\ applicants|boboll\ voucher\ benefit\ for\ candidates|boboll\ voucher\ benefits\ for\ candidates|boboll\ voucher\ benefit\ for\ executives|boboll\ voucher\ benefits\ for\ executives|boboll\ voucher\ benefit\ bonus|boboll\ voucher\ benefits\ bonus|boboll\ voucher\ benefit\ grant|boboll\ voucher\ benefits\ grant|boboll\ voucher\ benefit\ points|boboll\ voucher\ benefits\ points|boboll\ voucher\ benefit\ reward|boboll\ voucher\ benefits\ reward|boboll\ voucher\ benefit\ coverage|boboll\ voucher\ benefits\ coverage|boboll\ voucher\ benefit\ fund|boboll\ voucher\ benefits\ fund|boboll\ voucher\ benefit\ support|boboll\ voucher\ benefits\ support|additional\ boboll\ voucher\ benefit|additional\ boboll\ voucher\ benefits|extra\ boboll\ voucher\ benefit|extra\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ \$400|boboll\ voucher\ benefits\ \$400|boboll\ voucher\ benefit\ \$600|boboll\ voucher\ benefits\ \$600|boboll\ voucher\ benefit\ \$800|boboll\ voucher\ benefits\ \$800|boboll\ voucher\ benefit\ \$900|boboll\ voucher\ benefits\ \$900|boboll\ voucher\ benefit\ of\ \$900|boboll\ voucher\ benefits\ of\ \$900|boboll\ voucher\ benefit\ worth\ \$900|boboll\ voucher\ benefits\ worth\ \$900|boboll\ voucher\ benefit\ up\ to\ \$900|boboll\ voucher\ benefits\ up\ to\ \$900|boboll\ voucher\ benefit\ for\ moms|boboll\ voucher\ benefits\ for\ moms|boboll\ voucher\ benefit\ for\ mothers|boboll\ voucher\ benefits\ for\ mothers|boboll\ voucher\ benefit\ for\ kids|boboll\ voucher\ benefits\ for\ kids|boboll\ voucher\ benefit\ for\ children|boboll\ voucher\ benefits\ for\ children|boboll\ voucher\ benefit\ for\ seniors|boboll\ voucher\ benefits\ for\ seniors|boboll\ voucher\ benefit\ for\ retirees|boboll\ voucher\ benefits\ for\ retirees|boboll\ voucher\ benefit\ for\ veterans|boboll\ voucher\ benefits\ for\ veterans|boboll\ voucher\ benefit\ for\ spouses|boboll\ voucher\ benefits\ for\ spouses|boboll\ voucher\ benefit\ for\ partners|boboll\ voucher\ benefits\ for\ partners|boboll\ voucher\ benefit\ for\ families|boboll\ voucher\ benefits\ for\ families|boboll\ voucher\ benefit\ for\ dependents|boboll\ voucher\ benefits\ for\ dependents|boboll\ voucher\ benefit\ card|boboll\ voucher\ benefits\ card|boboll\ voucher\ benefit\ pass|boboll\ voucher\ benefits\ pass|boboll\ voucher\ benefit\ access|boboll\ voucher\ benefits\ access|boboll\ voucher\ benefit\ entry|boboll\ voucher\ benefits\ entry|boboll\ voucher\ benefit\ \$1000|boboll\ voucher\ benefits\ \$1000|boboll\ voucher\ benefit\ worth\ \$1000|boboll\ voucher\ benefits\ worth\ \$1000|boboll\ voucher\ benefit\ up\ to\ \$1000|boboll\ voucher\ benefits\ up\ to\ \$1000|boboll\ voucher\ benefit\ \$125|boboll\ voucher\ benefits\ \$125|boboll\ voucher\ benefit\ \$175|boboll\ voucher\ benefits\ \$175|boboll\ voucher\ benefit\ for\ grandparents|boboll\ voucher\ benefits\ for\ grandparents|boboll\ voucher\ benefit\ for\ toddlers|boboll\ voucher\ benefits\ for\ toddlers|boboll\ voucher\ benefit\ for\ infants|boboll\ voucher\ benefits\ for\ infants|boboll\ voucher\ benefit\ for\ babies|boboll\ voucher\ benefits\ for\ babies|boboll\ voucher\ benefit\ for\ teens|boboll\ voucher\ benefits\ for\ teens|boboll\ voucher\ benefit\ for\ teenagers|boboll\ voucher\ benefits\ for\ teenagers|boboll\ voucher\ benefit\ for\ adults|boboll\ voucher\ benefits\ for\ adults|boboll\ voucher\ benefit\ for\ women|boboll\ voucher\ benefits\ for\ women|boboll\ voucher\ benefit\ for\ men|boboll\ voucher\ benefits\ for\ men|boboll\ voucher\ benefit\ for\ girls|boboll\ voucher\ benefits\ for\ girls|boboll\ voucher\ benefit\ for\ boys|boboll\ voucher\ benefits\ for\ boys|boboll\ voucher\ benefit\ ticket|boboll\ voucher\ benefits\ ticket|boboll\ voucher\ benefits\ voucher|boboll\ voucher\ benefit\ membership|boboll\ voucher\ benefits\ membership|boboll\ voucher\ benefit\ subscription|boboll\ voucher\ benefits\ subscription|boboll\ voucher\ benefit\ \$1500|boboll\ voucher\ benefits\ \$1500|boboll\ voucher\ benefit\ worth\ \$1500|boboll\ voucher\ benefits\ worth\ \$1500|boboll\ voucher\ benefit\ up\ to\ \$1500|boboll\ voucher\ benefits\ up\ to\ \$1500|boboll\ voucher\ benefit\ \$225|boboll\ voucher\ benefits\ \$225|boboll\ voucher\ benefit\ \$275|boboll\ voucher\ benefits\ \$275|boboll\ voucher\ benefit\ is\ included|boboll\ voucher\ benefits\ are\ included|boboll\ voucher\ benefit\ is\ provided|boboll\ voucher\ benefits\ are\ provided|boboll\ voucher\ benefit\ \-\ included|boboll\ voucher\ benefits\ \-\ included|boboll\ voucher\ benefit\ \-\ provided|boboll\ voucher\ benefits\ \-\ provided|a\ monthly\ boboll\ voucher\ benefit|a\ monthly\ boboll\ voucher\ benefits|the\ monthly\ boboll\ voucher\ benefit|boboll\ voucher\ benefit\ per\ month|boboll\ voucher\ benefits\ per\ month|boboll\ voucher\ benefit\ per\ year|boboll\ voucher\ benefits\ per\ year|boboll\ voucher\ benefit\ \(worth\ \$100\)|boboll\ voucher\ benefits\ \(worth\ \$100\)|boboll\ voucher\ benefit\ \&\ more|boboll\ voucher\ benefits\ \&\ more|boboll\ voucher\ benefit\ from\ day\ one|boboll\ voucher\ benefits\ from\ day\ one|boboll\ voucher\ benefit\ for\ every\ employee|boboll\ voucher\ benefits\ for\ every\ employee|boboll\ voucher\ benefit\ for\ each\ employee|boboll\ voucher\ benefits\ for\ each\ employee|boboll\ voucher\ benefit\ for\ every\ worker|boboll\ voucher\ benefits\ for\ every\ worker|boboll\ voucher\ benefit\ for\ each\ worker|boboll\ voucher\ benefits\ for\ each\ worker|boboll\ voucher\ benefit\ for\ employee|boboll\ voucher\ benefits\ for\ employee|boboll\ voucher\ benefit\ for\ worker|boboll\ voucher\ benefits\ for\ worker|boboll\ voucher\ benefit\ for\ all\ the\ staff|boboll\ voucher\ benefits\ for\ all\ the\ staff|boboll\ voucher\ benefit\ for\ all\ the\ employees|boboll\ voucher\ benefits\ for\ all\ the\ employees|boboll\ voucher\ benefit\ perks|boboll\ voucher\ benefits\ perks|boboll\ voucher\ benefit\ weekly|boboll\ voucher\ benefits\ weekly|boboll\ voucher\ benefit\ \$700|boboll\ voucher\ benefits\ \$700|boboll\ voucher\ benefit\ \$500|boboll\ voucher\ benefits\ \$500|boboll\ voucher\ benefit\ worth\ \$950|boboll\ voucher\ benefits\ worth\ \$950|boboll\ voucher\ benefit\ worth\ \$700|boboll\ voucher\ benefits\ worth\ \$700|boboll\ voucher\ benefit\ up\ to\ \$700|boboll\ voucher\ benefits\ up\ to\ \$700|boboll\ voucher\ benefit\ for\ sons|boboll\ voucher\ benefits\ for\ sons|boboll\ voucher\ benefit\ for\ daughters|boboll\ voucher\ benefits\ for\ daughters|boboll\ voucher\ benefit\ for\ siblings|boboll\ voucher\ benefits\ for\ siblings|boboll\ voucher\ benefit\ for\ brothers|boboll\ voucher\ benefits\ for\ brothers|boboll\ voucher\ benefit\ for\ sisters|boboll\ voucher\ benefits\ for\ sisters|boboll\ voucher\ benefit\ for\ husbands|boboll\ voucher\ benefits\ for\ husbands|boboll\ voucher\ benefit\ for\ wives|boboll\ voucher\ benefits\ for\ wives|boboll\ voucher\ benefit\ for\ grandchildren|boboll\ voucher\ benefits\ for\ grandchildren|boboll\ voucher\ benefit\ for\ nieces|boboll\ voucher\ benefits\ for\ nieces|boboll\ voucher\ benefit\ for\ nephews|boboll\ voucher\ benefits\ for\ nephews|boboll\ voucher\ benefit\ for\ uncles|boboll\ voucher\ benefits\ for\ uncles|boboll\ voucher\ benefit\ for\ aunts|boboll\ voucher\ benefits\ for\ aunts|boboll\ voucher\ benefit\ for\ cousins|boboll\ voucher\ benefits\ for\ cousins|boboll\ voucher\ benefit\ wallet|boboll\ voucher\ benefits\ wallet|boboll\ voucher\ benefit\ gift|boboll\ voucher\ benefits\ gift|boboll\ voucher\ benefit\ coupon|boboll\ voucher\ benefits\ coupon|boboll\ voucher\ benefit\ deal|boboll\ voucher\ benefits\ deal|boboll\ voucher\ benefit\ credit\ card|boboll\ voucher\ benefits\ credit\ card|boboll\ voucher\ benefit\ gift\ card|boboll\ voucher\ benefits\ gift\ card|boboll\ voucher\ benefit\ \$2000|boboll\ voucher\ benefits\ \$2000|boboll\ voucher\ benefit\ worth\ \$2000|boboll\ voucher\ benefits\ worth\ \$2000|boboll\ voucher\ benefit\ up\ to\ \$2000|boboll\ voucher\ benefits\ up\ to\ \$2000|boboll\ voucher\ benefit\ \$325|boboll\ voucher\ benefits\ \$325|boboll\ voucher\ benefit\ \$375|boboll\ voucher\ benefits\ \$375|boboll\ voucher\ benefit…|boboll\ voucher\ benefits…|boboll\ voucher\ benefit\ …|boboll\ voucher\ benefits\ …|boboll\ voucher\ benefit\-|boboll\ voucher\ benefits\-|boboll\ voucher\ benefit\ \-|boboll\ voucher\ benefits\ \-|boboll\ voucher\ benefit–|boboll\ voucher\ benefits–|boboll\ voucher\ benefit—|boboll\ voucher\ benefits—|boboll\ voucher\ benefit\ wallet\ for\ employees|boboll\ voucher\ benefits\ wallet\ for\ employees|boboll\ voucher\ benefit\ wallet\ for\ staff|boboll\ voucher\ benefits\ wallet\ for\ staff|boboll\ voucher\ benefit\ for\ in\-laws|boboll\ voucher\ benefits\ for\ in\-laws|boboll\ voucher\ benefit\ for\ stepchildren|boboll\ voucher\ benefits\ for\ stepchildren|boboll\ voucher\ benefit\ for\ stepkids|boboll\ voucher\ benefits\ for\ stepkids|boboll\ voucher\ benefit\ for\ foster\ children|boboll\ voucher\ benefits\ for\ foster\ children|boboll\ voucher\ benefit\ for\ adopted\ children|boboll\ voucher\ benefits\ for\ adopted\ children|boboll\ voucher\ benefit\ for\ godchildren|boboll\ voucher\ benefits\ for\ godchildren|boboll\ voucher\ benefit\ for\ grandsons|boboll\ voucher\ benefits\ for\ grandsons|boboll\ voucher\ benefit\ for\ granddaughters|boboll\ voucher\ benefits\ for\ granddaughters|boboll\ voucher\ benefit\ for\ great\-grandchildren|boboll\ voucher\ benefits\ for\ great\-grandchildren|boboll\ voucher\ benefit\ for\ parents\-in\-law|boboll\ voucher\ benefits\ for\ parents\-in\-law|boboll\ voucher\ benefit\ for\ mothers\-in\-law|boboll\ voucher\ benefits\ for\ mothers\-in\-law|boboll\ voucher\ benefit\ for\ fathers\-in\-law|boboll\ voucher\ benefits\ for\ fathers\-in\-law|boboll\ voucher\ benefit\ for\ sisters\-in\-law|boboll\ voucher\ benefits\ for\ sisters\-in\-law|boboll\ voucher\ benefit\ for\ brothers\-in\-law|boboll\ voucher\ benefits\ for\ brothers\-in\-law|boboll\ voucher\ benefit\ check|boboll\ voucher\ benefits\ check|boboll\ voucher\ benefit\ payout|boboll\ voucher\ benefits\ payout|boboll\ voucher\ benefit\ app|boboll\ voucher\ benefits\ app|boboll\ voucher\ benefit\ portal|boboll\ voucher\ benefits\ portal|boboll\ voucher\ benefit\ account|boboll\ voucher\ benefits\ account|boboll\ voucher\ benefit\ balance|boboll\ voucher\ benefits\ balance|boboll\ voucher\ benefit\ \$2500|boboll\ voucher\ benefits\ \$2500|boboll\ voucher\ benefit\ worth\ \$2500|boboll\ voucher\ benefits\ worth\ \$2500|boboll\ voucher\ benefit\ up\ to\ \$2500|boboll\ voucher\ benefits\ up\ to\ \$2500|boboll\ voucher\ benefit\ \$100|boboll\ voucher\ benefits\ \$100|boboll\ voucher\ benefit\ \$425|boboll\ voucher\ benefits\ \$425|boboll\ voucher\ benefit\ \$475|boboll\ voucher\ benefits\ \$475|boboll\ voucher\ benefit\ each\ month|boboll\ voucher\ benefits\ each\ month|boboll\ voucher\ benefit\ every\ month|boboll\ voucher\ benefits\ every\ month|boboll\ voucher\ benefit\ each\ year|boboll\ voucher\ benefits\ each\ year|boboll\ voucher\ benefit\ every\ year|boboll\ voucher\ benefits\ every\ year|boboll\ voucher\ benefit\ each\ week|boboll\ voucher\ benefits\ each\ week|boboll\ voucher\ benefit\ every\ week|boboll\ voucher\ benefits\ every\ week|boboll\ voucher\ benefit\ each\ day|boboll\ voucher\ benefits\ each\ day|boboll\ voucher\ benefit\ every\ day|boboll\ voucher\ benefits\ every\ day|boboll\ voucher\ benefit\ per\ week|boboll\ voucher\ benefits\ per\ week|boboll\ voucher\ benefit\ per\ day|boboll\ voucher\ benefits\ per\ day|boboll\ voucher\ benefit;|boboll\ voucher\ benefits;|boboll\ voucher\ benefit,|boboll\ voucher\ benefits,|boboll\ voucher\ benefit\ check\ for\ employees|boboll\ voucher\ benefits\ check\ for\ employees|boboll\ voucher\ benefit\ account\ for\ staff|boboll\ voucher\ benefits\ account\ for\ staff|free\ boboll\ voucher\ benefits\ for\ all\ staff|free\ boboll\ voucher\ benefit\ for\ all\ employees|free\ boboll\ voucher\ benefits\ for\ all\ employees|free\ boboll\ voucher\ benefits\ for\ team|free\ boboll\ voucher\ benefit\ for\ volunteers|free\ boboll\ voucher\ benefits\ for\ volunteers|free\ boboll\ voucher\ benefit\ for\ workers|free\ boboll\ voucher\ benefits\ for\ workers|free\ boboll\ voucher\ benefit\ for\ everyone|free\ boboll\ voucher\ benefits\ for\ everyone|free\ boboll\ voucher\ benefit\ for\ team\ members|free\ boboll\ voucher\ benefits\ for\ team\ members|free\ boboll\ voucher\ benefit\ for\ colleagues|free\ boboll\ voucher\ benefits\ for\ colleagues|includes\ boboll\ voucher\ benefit\ for\ staff|includes\ boboll\ voucher\ benefits\ for\ staff|includes\ boboll\ voucher\ benefit\ for\ employees|includes\ boboll\ voucher\ benefits\ for\ employees|includes\ boboll\ voucher\ benefit\ for\ all\ staff|includes\ boboll\ voucher\ benefits\ for\ all\ staff|includes\ boboll\ voucher\ benefit\ for\ all\ employees|includes\ boboll\ voucher\ benefits\ for\ all\ employees|includes\ boboll\ voucher\ benefit\ for\ team|includes\ boboll\ voucher\ benefits\ for\ team|includes\ boboll\ voucher\ benefit\ for\ volunteers|includes\ boboll\ voucher\ benefits\ for\ volunteers|includes\ boboll\ voucher\ benefit\ for\ workers|includes\ boboll\ voucher\ benefits\ for\ workers|includes\ boboll\ voucher\ benefit\ for\ everyone|includes\ boboll\ voucher\ benefits\ for\ everyone|includes\ boboll\ voucher\ benefit\ for\ team\ members|includes\ boboll\ voucher\ benefits\ for\ team\ members|includes\ boboll\ voucher\ benefit\ for\ colleagues|includes\ boboll\ voucher\ benefits\ for\ colleagues|with\ boboll\ voucher\ benefit\ for\ staff|with\ boboll\ voucher\ benefits\ for\ staff|with\ boboll\ voucher\ benefit\ for\ employees|with\ boboll\ voucher\ benefits\ for\ employees|with\ boboll\ voucher\ benefit\ for\ all\ staff|with\ boboll\ voucher\ benefits\ for\ all\ staff|with\ boboll\ voucher\ benefit\ for\ all\ employees|with\ boboll\ voucher\ benefits\ for\ all\ employees|with\ boboll\ voucher\ benefit\ for\ team|with\ boboll\ voucher\ benefits\ for\ team|with\ boboll\ voucher\ benefit\ for\ volunteers|with\ boboll\ voucher\ benefits\ for\ volunteers|with\ boboll\ voucher\ benefit\ for\ workers|with\ boboll\ voucher\ benefits\ for\ workers|with\ boboll\ voucher\ benefit\ for\ everyone|with\ boboll\ voucher\ benefits\ for\ everyone|with\ boboll\ voucher\ benefit\ for\ team\ members|with\ boboll\ voucher\ benefits\ for\ team\ members|with\ boboll\ voucher\ benefit\ for\ colleagues|with\ boboll\ voucher\ benefits\ for\ colleagues|our\ boboll\ voucher\ benefits\ for\ employees|our\ boboll\ voucher\ benefit\ for\ all\ staff|our\ boboll\ voucher\ benefits\ for\ all\ staff|our\ boboll\ voucher\ benefit\ for\ all\ employees|our\ boboll\ voucher\ benefits\ for\ all\ employees|our\ boboll\ voucher\ benefits\ for\ team|our\ boboll\ voucher\ benefit\ for\ volunteers|our\ boboll\ voucher\ benefits\ for\ volunteers|our\ boboll\ voucher\ benefit\ for\ workers|our\ boboll\ voucher\ benefits\ for\ workers|our\ boboll\ voucher\ benefit\ for\ everyone|our\ boboll\ voucher\ benefits\ for\ everyone|our\ boboll\ voucher\ benefit\ for\ team\ members|our\ boboll\ voucher\ benefits\ for\ team\ members|our\ boboll\ voucher\ benefit\ for\ colleagues|our\ boboll\ voucher\ benefits\ for\ colleagues|your\ boboll\ voucher\ benefits\ for\ staff|your\ boboll\ voucher\ benefit\ for\ employees|your\ boboll\ voucher\ benefits\ for\ employees|your\ boboll\ voucher\ benefit\ for\ all\ staff|your\ boboll\ voucher\ benefits\ for\ all\ staff|your\ boboll\ voucher\ benefit\ for\ all\ employees|your\ boboll\ voucher\ benefits\ for\ all\ employees|your\ boboll\ voucher\ benefit\ for\ team|your\ boboll\ voucher\ benefits\ for\ team|your\ boboll\ voucher\ benefit\ for\ volunteers|your\ boboll\ voucher\ benefits\ for\ volunteers|your\ boboll\ voucher\ benefit\ for\ workers|your\ boboll\ voucher\ benefits\ for\ workers|your\ boboll\ voucher\ benefit\ for\ everyone|your\ boboll\ voucher\ benefits\ for\ everyone|your\ boboll\ voucher\ benefit\ for\ team\ members|your\ boboll\ voucher\ benefits\ for\ team\ members|your\ boboll\ voucher\ benefit\ for\ colleagues|your\ boboll\ voucher\ benefits\ for\ colleagues|boboll\ voucher\ benefit\ for\ widows|boboll\ voucher\ benefits\ for\ widows|boboll\ voucher\ benefit\ for\ widowers|boboll\ voucher\ benefits\ for\ widowers|boboll\ voucher\ benefit\ for\ orphans|boboll\ voucher\ benefits\ for\ orphans|boboll\ voucher\ benefit\ for\ foster\ parents|boboll\ voucher\ benefits\ for\ foster\ parents|boboll\ voucher\ benefit\ for\ single\ parents|boboll\ voucher\ benefits\ for\ single\ parents|boboll\ voucher\ benefit\ for\ new\ parents|boboll\ voucher\ benefits\ for\ new\ parents|boboll\ voucher\ benefit\ for\ expecting\ mothers|boboll\ voucher\ benefits\ for\ expecting\ mothers|boboll\ voucher\ benefit\ for\ pregnant\ women|boboll\ voucher\ benefits\ for\ pregnant\ women|boboll\ voucher\ benefit\ helpline|boboll\ voucher\ benefits\ helpline|boboll\ voucher\ benefit\ hotline|boboll\ voucher\ benefits\ hotline|boboll\ voucher\ benefit\ center|boboll\ voucher\ benefits\ center|boboll\ voucher\ benefit\ centre|boboll\ voucher\ benefits\ centre|boboll\ voucher\ benefit\ office|boboll\ voucher\ benefits\ office|boboll\ voucher\ benefit\ desk|boboll\ voucher\ benefits\ desk|boboll\ voucher\ benefit\ line|boboll\ voucher\ benefits\ line|boboll\ voucher\ benefit\ \$3000|boboll\ voucher\ benefits\ \$3000|boboll\ voucher\ benefit\ worth\ \$3000|boboll\ voucher\ benefits\ worth\ \$3000|boboll\ voucher\ benefit\ up\ to\ \$3000|boboll\ voucher\ benefits\ up\ to\ \$3000|boboll\ voucher\ benefit\ \$525|boboll\ voucher\ benefits\ \$525|boboll\ voucher\ benefit\ \$575|boboll\ voucher\ benefits\ \$575|boboll\ voucher\ benefit\ twice\ a\ month|boboll\ voucher\ benefits\ twice\ a\ month|boboll\ voucher\ benefit\ twice\ a\ year|boboll\ voucher\ benefits\ twice\ a\ year|boboll\ voucher\ benefit\ once\ a\ month|boboll\ voucher\ benefits\ once\ a\ month|boboll\ voucher\ benefit\ once\ a\ year|boboll\ voucher\ benefits\ once\ a\ year|boboll\ voucher\ benefit\.\.|boboll\ voucher\ benefits\.\.|free\ boboll\-voucher\ benefit|free\ boboll\-voucher\ benefits|includes\ boboll\-voucher\ benefit|includes\ boboll\-voucher\ benefits|with\ boboll\-voucher\ benefit|with\ boboll\-voucher\ benefits|our\ boboll\-voucher\ benefit|our\ boboll\-voucher\ benefits|your\ boboll\-voucher\ benefit|your\ boboll\-voucher\ benefits|a\ boboll\-voucher\ benefits|the\ boboll\-voucher\ benefit|monthly\ boboll\-voucher\ benefit|monthly\ boboll\-voucher\ benefits|annual\ boboll\-voucher\ benefit|annual\ boboll\-voucher\ benefits|generous\ boboll\-voucher\ benefit|generous\ boboll\-voucher\ benefits|paid\ boboll\-voucher\ benefit|paid\ boboll\-voucher\ benefits|boboll\-voucher\ benefits\ for\ employees|boboll\-voucher\ benefits\ for\ all\ staff|boboll\-voucher\ benefits\ for\ all\ employees|boboll\-voucher\ benefits\ for\ team|boboll\-voucher\ benefit\ for\ volunteers|boboll\-voucher\ benefits\ for\ volunteers|boboll\-voucher\ benefit\ for\ workers|boboll\-voucher\ benefits\ for\ workers|boboll\-voucher\ benefit\ for\ everyone|boboll\-voucher\ benefits\ for\ everyone|boboll\-voucher\ benefit\ for\ team\ members|boboll\-voucher\ benefits\ for\ team\ members|boboll\-voucher\ benefit\ for\ colleagues|boboll\-voucher\ benefits\ for\ colleagues|boboll\-voucher\ benefit\ for\ contractors|boboll\-voucher\ benefits\ for\ contractors|boboll\-voucher\ benefit\ for\ interns|boboll\-voucher\ benefits\ for\ interns|boboll\-voucher\ benefit\ package|boboll\-voucher\ benefits\ package|boboll\-voucher\ benefit\ scheme|boboll\-voucher\ benefits\ scheme|boboll\-voucher\ benefit\ policy|boboll\-voucher\ benefits\ policy|boboll\-voucher\ benefit\ perk|boboll\-voucher\ benefits\ perk|boboll\-voucher\ benefit\ options|boboll\-voucher\ benefits\ options|boboll\ voucher\ benefit\ \$3500|boboll\ voucher\ benefits\ \$3500|boboll\ voucher\ benefit\ worth\ \$3500|boboll\ voucher\ benefits\ worth\ \$3500|boboll\ voucher\ benefit\ up\ to\ \$3500|boboll\ voucher\ benefits\ up\ to\ \$3500|boboll\ voucher\ benefit\ \$625|boboll\ voucher\ benefits\ \$625|boboll\ voucher\ benefit\ \$675|boboll\ voucher\ benefits\ \$675|boboll\ voucher\ benefit\ for\ stepparents|boboll\ voucher\ benefits\ for\ stepparents|boboll\ voucher\ benefit\ for\ stepmothers|boboll\ voucher\ benefits\ for\ stepmothers|boboll\ voucher\ benefit\ for\ stepfathers|boboll\ voucher\ benefits\ for\ stepfathers|boboll\ voucher\ benefit\ for\ godparents|boboll\ voucher\ benefits\ for\ godparents|boboll\ voucher\ benefit\ for\ godmothers|boboll\ voucher\ benefits\ for\ godmothers|boboll\ voucher\ benefit\ for\ godfathers|boboll\ voucher\ benefits\ for\ godfathers|boboll\ voucher\ benefit\ for\ boyfriends|boboll\ voucher\ benefits\ for\ boyfriends|boboll\ voucher\ benefit\ for\ girlfriends|boboll\ voucher\ benefits\ for\ girlfriends|boboll\ voucher\ benefit\ marketplace|boboll\ voucher\ benefits\ marketplace|boboll\ voucher\ benefit\ store|boboll\ voucher\ benefits\ store|boboll\ voucher\ benefit\ shop|boboll\ voucher\ benefits\ shop|boboll\ voucher\ benefit\ catalog|boboll\ voucher\ benefits\ catalog|boboll\ voucher\ benefit\ catalogue|boboll\ voucher\ benefits\ catalogue|boboll\ voucher\ benefit\ directory|boboll\ voucher\ benefits\ directory|boboll\ voucher\ benefit\ guide|boboll\ voucher\ benefits\ guide|boboll\ voucher\ benefit\ handbook|boboll\ voucher\ benefits\ handbook|boboll\ voucher\ benefit\ every\ other\ month|boboll\ voucher\ benefits\ every\ other\ month|boboll\ voucher\ benefit\ every\ other\ year|boboll\ voucher\ benefits\ every\ other\ year|boboll\ voucher\ benefit\ every\ other\ week|boboll\ voucher\ benefits\ every\ other\ week|boboll\ voucher\ benefit\ twice\ weekly|boboll\ voucher\ benefits\ twice\ weekly|boboll\ voucher\ benefit\ twice\ monthly|boboll\ voucher\ benefits\ twice\ monthly|boboll\ voucher\ benefit\ twice\ yearly|boboll\ voucher\ benefits\ twice\ yearly|boboll\ voucher\ benefit\ once\ weekly|boboll\ voucher\ benefits\ once\ weekly|boboll\ voucher\ benefits\.\.\.|"boboll\ voucher\ benefit"|"boboll\ voucher\ benefits"|'boboll\ voucher\ benefit'|'boboll\ voucher\ benefits'|“boboll\ voucher\ benefit”|“boboll\ voucher\ benefits”|‘boboll\ voucher\ benefit’|‘boboll\ voucher\ benefits’|\[boboll\ voucher\ benefit\]|\[boboll\ voucher\ benefits\]|\{boboll\ voucher\ benefit\}|\{boboll\ voucher\ benefits\}|«boboll\ voucher\ benefit»|«boboll\ voucher\ benefits»|\(boboll\ voucher\ benefit|\(boboll\ voucher\ benefits|\[boboll\ voucher\ benefit|\[boboll\ voucher\ benefits|boboll​\ voucher\ benefit|boboll​\ voucher\ benefits|boboll\ voucher\ bene​fit|boboll\ voucher\ bene​fits|boboll‌\ voucher\ benefit|boboll‌\ voucher\ benefits|boboll\ voucher\ bene‌fit|boboll\ voucher\ bene‌fits|boboll‍\ voucher\ benefit|boboll‍\ voucher\ benefits|boboll\ voucher\ bene‍fit|boboll\ voucher\ bene‍fits|boboll­\ voucher\ benefit|boboll­\ voucher\ benefits|boboll\ voucher\ bene­fit|boboll\ voucher\ bene­fits|boboll⁠\ voucher\ benefit|boboll⁠\ voucher\ benefits|boboll\ voucher\ bene⁠fit|boboll\ voucher\ bene⁠fits|boboll﻿\ voucher\ benefit|boboll﻿\ voucher\ benefits|boboll\ voucher\ bene﻿fit|boboll\ voucher\ bene﻿fits|boboll\ voucher\ benefit\ \&\ perks|boboll\ voucher\ benefits\ \&\ perks|boboll\ voucher\ benefit\ \+\ perks|boboll\ voucher\ benefits\ \+\ perks|boboll\ voucher\ benefit\ \&\ benefits|boboll\ voucher\ benefits\ \&\ benefits|boboll\ voucher\ benefit\ \+\ benefits|boboll\ voucher\ benefits\ \+\ benefits|boboll\ voucher\ benefit\ \&\ extras|boboll\ voucher\ benefits\ \&\ extras|boboll\ voucher\ benefit\ \+\ extras|boboll\ voucher\ benefits\ \+\ extras|plus\ boboll\ voucher\ benefit|plus\ boboll\ voucher\ benefits|plus\ boboll\ voucher\ benefit\ program|plus\ boboll\ voucher\ benefits\ program|also\ boboll\ voucher\ benefit|also\ boboll\ voucher\ benefits|also\ boboll\ voucher\ benefit\ program|also\ boboll\ voucher\ benefits\ program|our\ boboll\ voucher\ benefit\ scheme|our\ boboll\ voucher\ benefits\ scheme|our\ boboll\ voucher\ benefit\ perk|our\ boboll\ voucher\ benefits\ perk|your\ boboll\ voucher\ benefits\ program|your\ boboll\ voucher\ benefits\ plan|your\ boboll\ voucher\ benefit\ package|your\ boboll\ voucher\ benefits\ package|your\ boboll\ voucher\ benefit\ scheme|your\ boboll\ voucher\ benefits\ scheme|your\ boboll\ voucher\ benefit\ perk|your\ boboll\ voucher\ benefits\ perk|the\ boboll\ voucher\ benefits\ program|the\ boboll\ voucher\ benefits\ scheme|the\ boboll\ voucher\ benefits\ perk|a\ boboll\ voucher\ benefits\ scheme|a\ boboll\ voucher\ benefits\ perk|free\ boboll\ voucher\ benefit\ package|free\ boboll\ voucher\ benefits\ package|free\ boboll\ voucher\ benefit\ scheme|free\ boboll\ voucher\ benefits\ scheme|free\ boboll\ voucher\ benefit\ perk|free\ boboll\ voucher\ benefits\ perk|staff\ boboll\ voucher\ benefits\ program|staff\ boboll\ voucher\ benefit\ plan|staff\ boboll\ voucher\ benefits\ plan|staff\ boboll\ voucher\ benefit\ package|staff\ boboll\ voucher\ benefits\ package|staff\ boboll\ voucher\ benefit\ scheme|staff\ boboll\ voucher\ benefits\ scheme|staff\ boboll\ voucher\ benefit\ perk|staff\ boboll\ voucher\ benefits\ perk|employee\ boboll\ voucher\ benefits\ plan|employee\ boboll\ voucher\ benefit\ package|employee\ boboll\ voucher\ benefits\ package|employee\ boboll\ voucher\ benefit\ scheme|employee\ boboll\ voucher\ benefits\ scheme|employee\ boboll\ voucher\ benefit\ perk|employee\ boboll\ voucher\ benefits\ perk|monthly\ boboll\ voucher\ benefit\ scheme|monthly\ boboll\ voucher\ benefits\ scheme|monthly\ boboll\ voucher\ benefit\ perk|monthly\ boboll\ voucher\ benefits\ perk|annual\ boboll\ voucher\ benefits\ program|annual\ boboll\ voucher\ benefits\ plan|annual\ boboll\ voucher\ benefits\ package|annual\ boboll\ voucher\ benefit\ scheme|annual\ boboll\ voucher\ benefits\ scheme|annual\ boboll\ voucher\ benefit\ perk|annual\ boboll\ voucher\ benefits\ perk|generous\ boboll\ voucher\ benefits\ plan|generous\ boboll\ voucher\ benefits\ package|generous\ boboll\ voucher\ benefit\ scheme|generous\ boboll\ voucher\ benefits\ scheme|generous\ boboll\ voucher\ benefit\ perk|generous\ boboll\ voucher\ benefits\ perk|paid\ boboll\ voucher\ benefit\ program|paid\ boboll\ voucher\ benefits\ program|paid\ boboll\ voucher\ benefit\ plan|paid\ boboll\ voucher\ benefits\ plan|paid\ boboll\ voucher\ benefit\ package|paid\ boboll\ voucher\ benefits\ package|paid\ boboll\ voucher\ benefit\ scheme|paid\ boboll\ voucher\ benefits\ scheme|paid\ boboll\ voucher\ benefit\ perk|paid\ boboll\ voucher\ benefits\ perk|includes\ boboll\ voucher\ benefits\ program|includes\ boboll\ voucher\ benefit\ plan|includes\ boboll\ voucher\ benefits\ plan|includes\ boboll\ voucher\ benefit\ package|includes\ boboll\ voucher\ benefits\ package|includes\ boboll\ voucher\ benefit\ scheme|includes\ boboll\ voucher\ benefits\ scheme|includes\ boboll\ voucher\ benefit\ perk|includes\ boboll\ voucher\ benefits\ perk|with\ boboll\ voucher\ benefit\ program|with\ boboll\ voucher\ benefits\ program|with\ boboll\ voucher\ benefit\ plan|with\ boboll\ voucher\ benefits\ plan|with\ boboll\ voucher\ benefit\ package|with\ boboll\ voucher\ benefits\ package|with\ boboll\ voucher\ benefit\ scheme|with\ boboll\ voucher\ benefits\ scheme|with\ boboll\ voucher\ benefit\ perk|with\ boboll\ voucher\ benefits\ perk|boboll\ voucher\ benefit\ for\ fiances|boboll\ voucher\ benefits\ for\ fiances|boboll\ voucher\ benefit\ for\ fiancees|boboll\ voucher\ benefits\ for\ fiancees|boboll\ voucher\ benefit\ for\ roommates|boboll\ voucher\ benefits\ for\ roommates|boboll\ voucher\ benefit\ for\ housemates|boboll\ voucher\ benefits\ for\ housemates|boboll\ voucher\ benefit\ for\ neighbors|boboll\ voucher\ benefits\ for\ neighbors|boboll\ voucher\ benefit\ for\ neighbours|boboll\ voucher\ benefits\ for\ neighbours|boboll\ voucher\ benefit\ for\ guests|boboll\ voucher\ benefits\ for\ guests|boboll\ voucher\ benefit\ for\ visitors|boboll\ voucher\ benefits\ for\ visitors|boboll\ voucher\ benefit\ lounge|boboll\ voucher\ benefits\ lounge|boboll\ voucher\ benefit\ room|boboll\ voucher\ benefits\ room|boboll\ voucher\ benefit\ space|boboll\ voucher\ benefits\ space|boboll\ voucher\ benefit\ area|boboll\ voucher\ benefits\ area|boboll\ voucher\ benefit\ zone|boboll\ voucher\ benefits\ zone|boboll\ voucher\ benefit\ corner|boboll\ voucher\ benefits\ corner|boboll\ voucher\ benefit\ hub|boboll\ voucher\ benefits\ hub|boboll\ voucher\ benefit\ club|boboll\ voucher\ benefits\ club|boboll\ voucher\ benefit\ \$4000|boboll\ voucher\ benefits\ \$4000|boboll\ voucher\ benefit\ worth\ \$4000|boboll\ voucher\ benefits\ worth\ \$4000|boboll\ voucher\ benefit\ up\ to\ \$4000|boboll\ voucher\ benefits\ up\ to\ \$4000|boboll\ voucher\ benefit\ \$725|boboll\ voucher\ benefits\ \$725|boboll\ voucher\ benefit\ \$775|boboll\ voucher\ benefits\ \$775|boboll\ voucher\ benefit\ every\ fortnight|boboll\ voucher\ benefits\ every\ fortnight|boboll\ voucher\ benefit\ fortnightly|boboll\ voucher\ benefits\ fortnightly|boboll\ voucher\ benefit\ biweekly|boboll\ voucher\ benefits\ biweekly|boboll\ voucher\ benefit\ every\ two\ weeks|boboll\ voucher\ benefits\ every\ two\ weeks|boboll\ voucher\ benefit\ every\ two\ months|boboll\ voucher\ benefits\ every\ two\ months|boboll\ voucher\ benefit\~|boboll\ voucher\ benefits\~|boboll\ voucher\ benefit\*|boboll\ voucher\ benefits\*|boboll\ voucher\ benefit\ for\ landlords|boboll\ voucher\ benefits\ for\ landlords|boboll\ voucher\ benefit\ for\ landladies|boboll\ voucher\ benefits\ for\ landladies|boboll\ voucher\ benefit\ for\ tenants|boboll\ voucher\ benefits\ for\ tenants|boboll\ voucher\ benefit\ for\ renters|boboll\ voucher\ benefits\ for\ renters|boboll\ voucher\ benefit\ for\ homeowners|boboll\ voucher\ benefits\ for\ homeowners|boboll\ voucher\ benefit\ for\ residents|boboll\ voucher\ benefits\ for\ residents|boboll\ voucher\ benefit\ for\ occupants|boboll\ voucher\ benefits\ for\ occupants|boboll\ voucher\ benefit\ for\ dwellers|boboll\ voucher\ benefits\ for\ dwellers|boboll\ voucher\ benefit\ for\ lodgers|boboll\ voucher\ benefits\ for\ lodgers|boboll\ voucher\ benefit\ for\ boarders|boboll\ voucher\ benefits\ for\ boarders|boboll\ voucher\ benefit\ arena|boboll\ voucher\ benefits\ arena|boboll\ voucher\ benefit\ stadium|boboll\ voucher\ benefits\ stadium|boboll\ voucher\ benefit\ venue|boboll\ voucher\ benefits\ venue|boboll\ voucher\ benefit\ campus|boboll\ voucher\ benefits\ campus|boboll\ voucher\ benefit\ facility|boboll\ voucher\ benefits\ facility|boboll\ voucher\ benefit\ complex|boboll\ voucher\ benefits\ complex|boboll\ voucher\ benefit\ pavilion|boboll\ voucher\ benefits\ pavilion|boboll\ voucher\ benefit\ terrace|boboll\ voucher\ benefits\ terrace|boboll\ voucher\ benefit\ balcony|boboll\ voucher\ benefits\ balcony|boboll\ voucher\ benefit\ deck|boboll\ voucher\ benefits\ deck|boboll\ voucher\ benefit\ patio|boboll\ voucher\ benefits\ patio|boboll\ voucher\ benefit\ \$4500|boboll\ voucher\ benefits\ \$4500|boboll\ voucher\ benefit\ worth\ \$4500|boboll\ voucher\ benefits\ worth\ \$4500|boboll\ voucher\ benefit\ up\ to\ \$4500|boboll\ voucher\ benefits\ up\ to\ \$4500|boboll\ voucher\ benefit\ \$825|boboll\ voucher\ benefits\ \$825|boboll\ voucher\ benefit\ \$875|boboll\ voucher\ benefits\ \$875|boboll\ voucher\ benefit\ each\ quarter|boboll\ voucher\ benefits\ each\ quarter|boboll\ voucher\ benefit\ per\ quarter|boboll\ voucher\ benefits\ per\ quarter|boboll\ voucher\ benefit\ every\ semester|boboll\ voucher\ benefits\ every\ semester|boboll\ voucher\ benefit\ each\ semester|boboll\ voucher\ benefits\ each\ semester|boboll\ voucher\ benefit\ per\ semester|boboll\ voucher\ benefits\ per\ semester|boboll\ voucher\ benefit\ every\ trimester|boboll\ voucher\ benefits\ every\ trimester|boboll\ voucher\ benefit\^|boboll\ voucher\ benefits\^|boboll\ voucher\ benefit\#|boboll\ voucher\ benefits\#|boboll\ voucher\ benefit@|boboll\ voucher\ benefits@|•boboll\ voucher\ benefit|•boboll\ voucher\ benefits|\*\ boboll\ voucher\ benefit|\*\ boboll\ voucher\ benefits|>\ boboll\ voucher\ benefit|>\ boboll\ voucher\ benefits|—\ boboll\ voucher\ benefit|—\ boboll\ voucher\ benefits|–\ boboll\ voucher\ benefit|–\ boboll\ voucher\ benefits|enjoy\ boboll\ voucher\ benefit|enjoy\ boboll\ voucher\ benefits|enjoy\ boboll\ voucher\ benefit\ program|enjoy\ boboll\ voucher\ benefits\ program|get\ boboll\ voucher\ benefit|get\ boboll\ voucher\ benefits|get\ boboll\ voucher\ benefit\ program|get\ boboll\ voucher\ benefits\ program|receive\ boboll\ voucher\ benefit|receive\ boboll\ voucher\ benefits|receive\ boboll\ voucher\ benefit\ program|receive\ boboll\ voucher\ benefits\ program|offering\ boboll\ voucher\ benefit|offering\ boboll\ voucher\ benefits|offering\ boboll\ voucher\ benefit\ program|offering\ boboll\ voucher\ benefits\ program|providing\ boboll\ voucher\ benefit|providing\ boboll\ voucher\ benefits|providing\ boboll\ voucher\ benefit\ program|providing\ boboll\ voucher\ benefits\ program|featuring\ boboll\ voucher\ benefit|featuring\ boboll\ voucher\ benefits|featuring\ boboll\ voucher\ benefit\ program|featuring\ boboll\ voucher\ benefits\ program|boboll\ voucher\ benefit\ \&\ rewards|boboll\ voucher\ benefits\ \&\ rewards|boboll\ voucher\ benefit\ \+\ rewards|boboll\ voucher\ benefits\ \+\ rewards|boboll\ voucher\ benefit\ \&\ savings|boboll\ voucher\ benefits\ \&\ savings|boboll\ voucher\ benefit\ \+\ savings|boboll\ voucher\ benefits\ \+\ savings|boboll\ voucher\ benefit\ \&\ discounts|boboll\ voucher\ benefits\ \&\ discounts|boboll\ voucher\ benefit\ \+\ discounts|boboll\ voucher\ benefits\ \+\ discounts|‹boboll\ voucher\ benefit›|‹boboll\ voucher\ benefits›|„boboll\ voucher\ benefit“|„boboll\ voucher\ benefits“|〈boboll\ voucher\ benefit〉|〈boboll\ voucher\ benefits〉|​boboll\ voucher\ benefit|​boboll\ voucher\ benefits|boboll\ voucher\ benefit​|boboll\ voucher\ benefits​|⁠boboll\ voucher\ benefit|⁠boboll\ voucher\ benefits|boboll\ voucher\ benefit⁠|boboll\ voucher\ benefits⁠|﻿boboll\ voucher\ benefit|﻿boboll\ voucher\ benefits|boboll\ voucher\ benefit﻿|boboll\ voucher\ benefits﻿|great\ boboll\ voucher\ benefit|great\ boboll\ voucher\ benefits|great\ boboll\ voucher\ benefit\ program|discounted\ boboll\ voucher\ benefit|discounted\ boboll\ voucher\ benefits|discounted\ boboll\ voucher\ benefit\ program|employer\-paid\ boboll\ voucher\ benefit|employer\-paid\ boboll\ voucher\ benefits|employer\-paid\ boboll\ voucher\ benefit\ program|company\-paid\ boboll\ voucher\ benefit|company\-paid\ boboll\ voucher\ benefits|company\-paid\ boboll\ voucher\ benefit\ program|exclusive\ boboll\ voucher\ benefit|exclusive\ boboll\ voucher\ benefits|exclusive\ boboll\ voucher\ benefit\ program|premium\ boboll\ voucher\ benefit|premium\ boboll\ voucher\ benefits|premium\ boboll\ voucher\ benefit\ program|boboll\ voucher\ benefit\ after\ probation|boboll\ voucher\ benefits\ after\ probation|boboll\ voucher\ benefit\ for\ part\-time\ employees|boboll\ voucher\ benefits\ for\ part\-time\ employees|boboll\ voucher\ benefit\ for\ full\-time\ employees|boboll\ voucher\ benefits\ for\ full\-time\ employees|boboll\ voucher\ benefit\?\?|boboll\ voucher\ benefits\?\?|boboll\ voucher\ benefits!\?|boboll\ voucher\ benefit\ for\ customers|boboll\ voucher\ benefits\ for\ customers|boboll\ voucher\ benefit\ for\ clients|boboll\ voucher\ benefits\ for\ clients|boboll\ voucher\ benefits\ for\ members|boboll\ voucher\ benefit\ for\ subscribers|boboll\ voucher\ benefits\ for\ subscribers|boboll\ voucher\ benefit\ for\ patrons|boboll\ voucher\ benefits\ for\ patrons|boboll\ voucher\ benefit\ for\ shoppers|boboll\ voucher\ benefits\ for\ shoppers|boboll\ voucher\ benefit\ for\ buyers|boboll\ voucher\ benefits\ for\ buyers|boboll\ voucher\ benefit\ for\ users|boboll\ voucher\ benefits\ for\ users|boboll\ voucher\ benefit\ studio|boboll\ voucher\ benefits\ studio|boboll\ voucher\ benefit\ gymnasium|boboll\ voucher\ benefits\ gymnasium|boboll\ voucher\ benefit\ courtyard|boboll\ voucher\ benefits\ courtyard|boboll\ voucher\ benefit\ garden|boboll\ voucher\ benefits\ garden|boboll\ voucher\ benefit\ rooftop|boboll\ voucher\ benefits\ rooftop|boboll\ voucher\ benefit\ clubhouse|boboll\ voucher\ benefits\ clubhouse|boboll\ voucher\ benefit\ lodge|boboll\ voucher\ benefits\ lodge|boboll\ voucher\ benefit\ resort|boboll\ voucher\ benefits\ resort|boboll\ voucher\ benefit\ \$5000|boboll\ voucher\ benefits\ \$5000|boboll\ voucher\ benefit\ worth\ \$5000|boboll\ voucher\ benefits\ worth\ \$5000|boboll\ voucher\ benefit\ up\ to\ \$5000|boboll\ voucher\ benefits\ up\ to\ \$5000|boboll\ voucher\ benefit\ \$925|boboll\ voucher\ benefits\ \$925|boboll\ voucher\ benefit\ \$975|boboll\ voucher\ benefits\ \$975|boboll\ voucher\ benefit\ per\ annum|boboll\ voucher\ benefits\ per\ annum|boboll\ voucher\ benefit\ each\ trimester|boboll\ voucher\ benefits\ each\ trimester|boboll\ voucher\ benefit\ per\ trimester|boboll\ voucher\ benefits\ per\ trimester|boboll\ voucher\ benefit\ every\ academic\ year|boboll\ voucher\ benefits\ every\ academic\ year|boboll\ voucher\ benefit\ each\ academic\ year|boboll\ voucher\ benefits\ each\ academic\ year|claim\ boboll\ voucher\ benefit|claim\ boboll\ voucher\ benefits|redeem\ boboll\ voucher\ benefit|redeem\ boboll\ voucher\ benefits|unlock\ boboll\ voucher\ benefit|unlock\ boboll\ voucher\ benefits|access\ boboll\ voucher\ benefit|access\ boboll\ voucher\ benefits|explore\ boboll\ voucher\ benefit|explore\ boboll\ voucher\ benefits|discover\ boboll\ voucher\ benefit|discover\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ \&\ bonuses|boboll\ voucher\ benefits\ \&\ bonuses|boboll\ voucher\ benefit\ \+\ bonuses|boboll\ voucher\ benefits\ \+\ bonuses|boboll\ voucher\ benefit\ \&\ offers|boboll\ voucher\ benefits\ \&\ offers|boboll\ voucher\ benefit\ \+\ offers|boboll\ voucher\ benefits\ \+\ offers|boboll\ voucher\ benefit\ \&\ deals|boboll\ voucher\ benefits\ \&\ deals|boboll\ voucher\ benefit\ \+\ deals|boboll\ voucher\ benefits\ \+\ deals|《boboll\ voucher\ benefit》|《boboll\ voucher\ benefits》|「boboll\ voucher\ benefit」|「boboll\ voucher\ benefits」|【boboll\ voucher\ benefit】|【boboll\ voucher\ benefits】|boboll\ voucher\ benefit%|boboll\ voucher\ benefits%|amazing\ boboll\ voucher\ benefit|amazing\ boboll\ voucher\ benefits|amazing\ boboll\ voucher\ benefit\ program|wonderful\ boboll\ voucher\ benefit|wonderful\ boboll\ voucher\ benefits|wonderful\ boboll\ voucher\ benefit\ program|outstanding\ boboll\ voucher\ benefit|outstanding\ boboll\ voucher\ benefits|outstanding\ boboll\ voucher\ benefit\ program|exceptional\ boboll\ voucher\ benefit|exceptional\ boboll\ voucher\ benefits|exceptional\ boboll\ voucher\ benefit\ program|special\ boboll\ voucher\ benefit|special\ boboll\ voucher\ benefits|special\ boboll\ voucher\ benefit\ program|unique\ boboll\ voucher\ benefit|unique\ boboll\ voucher\ benefits|unique\ boboll\ voucher\ benefit\ program|\$200\ boboll\ voucher\ benefit|\$200\ boboll\ voucher\ benefits|\$500\ boboll\ voucher\ benefit|\$500\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ up\ to\ \$500|boboll\ voucher\ benefits\ up\ to\ \$500|boboll\ voucher\ benefit\ on\ fridays|boboll\ voucher\ benefits\ on\ fridays|boboll\ voucher\ benefit\ on\ weekends|boboll\ voucher\ benefits\ on\ weekends|boboll\ voucher\ benefit\ every\ friday|boboll\ voucher\ benefit\ each\ friday|boboll\ voucher\ benefit\ for\ athletes|boboll\ voucher\ benefits\ for\ athletes|boboll\ voucher\ benefit\ for\ players|boboll\ voucher\ benefits\ for\ players|boboll\ voucher\ benefit\ for\ coaches|boboll\ voucher\ benefits\ for\ coaches|boboll\ voucher\ benefit\ for\ referees|boboll\ voucher\ benefits\ for\ referees|boboll\ voucher\ benefit\ for\ spectators|boboll\ voucher\ benefits\ for\ spectators|boboll\ voucher\ benefit\ for\ fans|boboll\ voucher\ benefits\ for\ fans|boboll\ voucher\ benefit\ for\ supporters|boboll\ voucher\ benefits\ for\ supporters|boboll\ voucher\ benefit\ field|boboll\ voucher\ benefits\ field|boboll\ voucher\ benefit\ court|boboll\ voucher\ benefits\ court|boboll\ voucher\ benefit\ pitch|boboll\ voucher\ benefits\ pitch|boboll\ voucher\ benefit\ rink|boboll\ voucher\ benefits\ rink|boboll\ voucher\ benefit\ pool|boboll\ voucher\ benefits\ pool|boboll\ voucher\ benefit\ track|boboll\ voucher\ benefits\ track|boboll\ voucher\ benefit\ trail|boboll\ voucher\ benefits\ trail|boboll\ voucher\ benefit\ beach|boboll\ voucher\ benefits\ beach|boboll\ voucher\ benefit\ \$5500|boboll\ voucher\ benefits\ \$5500|boboll\ voucher\ benefit\ worth\ \$5500|boboll\ voucher\ benefits\ worth\ \$5500|boboll\ voucher\ benefit\ up\ to\ \$5500|boboll\ voucher\ benefits\ up\ to\ \$5500|boboll\ voucher\ benefit\ \$1025|boboll\ voucher\ benefits\ \$1025|boboll\ voucher\ benefit\ \$1075|boboll\ voucher\ benefits\ \$1075|boboll\ voucher\ benefit\ each\ season|boboll\ voucher\ benefits\ each\ season|boboll\ voucher\ benefit\ per\ season|boboll\ voucher\ benefits\ per\ season|boboll\ voucher\ benefit\ every\ term|boboll\ voucher\ benefits\ every\ term|boboll\ voucher\ benefit\ each\ term|boboll\ voucher\ benefits\ each\ term|boboll\ voucher\ benefit\ per\ term|boboll\ voucher\ benefits\ per\ term|join\ boboll\ voucher\ benefit|join\ boboll\ voucher\ benefits|try\ boboll\ voucher\ benefit|try\ boboll\ voucher\ benefits|book\ boboll\ voucher\ benefit|book\ boboll\ voucher\ benefits|reserve\ boboll\ voucher\ benefit|reserve\ boboll\ voucher\ benefits|schedule\ boboll\ voucher\ benefit|schedule\ boboll\ voucher\ benefits|attend\ boboll\ voucher\ benefit|attend\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ \&\ prizes|boboll\ voucher\ benefits\ \&\ prizes|boboll\ voucher\ benefit\ \+\ prizes|boboll\ voucher\ benefits\ \+\ prizes|boboll\ voucher\ benefit\ \&\ gifts|boboll\ voucher\ benefits\ \&\ gifts|boboll\ voucher\ benefit\ \+\ gifts|boboll\ voucher\ benefits\ \+\ gifts|boboll\ voucher\ benefit\ \&\ treats|boboll\ voucher\ benefits\ \&\ treats|boboll\ voucher\ benefit\ \+\ treats|boboll\ voucher\ benefits\ \+\ treats|〔boboll\ voucher\ benefit〕|〔boboll\ voucher\ benefits〕|『boboll\ voucher\ benefit』|『boboll\ voucher\ benefits』|boboll\ voucher\ benefit_|boboll\ voucher\ benefits_|boboll\ voucher\ benefit>|boboll\ voucher\ benefits>|our\ weekly\ boboll\ voucher\ benefit|our\ weekly\ boboll\ voucher\ benefits|our\ monthly\ boboll\ voucher\ benefit|our\ monthly\ boboll\ voucher\ benefits|boboll\ voucher\ benefits\ of\ \$75|weekly\ boboll\ voucher\ benefits\ package|boboll\ voucher\ benefit\ for\ casual\ staff|boboll\ voucher\ benefits\ for\ casual\ staff|boboll\ voucher\ benefit\ for\ agency\ staff|boboll\ voucher\ benefits\ for\ agency\ staff|boboll\ voucher\ benefit\ for\ associates|boboll\ voucher\ benefits\ for\ associates|boboll\ voucher\ benefit\ for\ consultants|boboll\ voucher\ benefits\ for\ consultants|boboll\ voucher\ benefit\ for\ bar\ staff|boboll\ voucher\ benefits\ for\ bar\ staff|boboll\ voucher\ benefit\ for\ leadership|boboll\ voucher\ benefits\ for\ leadership|boboll\ voucher\ benefit\ for\ supervisors|boboll\ voucher\ benefits\ for\ supervisors|boboll\ voucher\ benefit\ of\ 200\ dollars|boboll\ voucher\ benefits\ of\ 200\ dollars|boboll\ voucher\ benefit\ for\ employees\ only|boboll\ voucher\ benefits\ for\ employees\ only|boboll\ voucher\ benefit\ up\ to\ \$50|boboll\ voucher\ benefits\ up\ to\ \$50|boboll\ voucher\ benefit\ \$50|boboll\ voucher\ benefits\ \$50|boboll\ voucher\ benefit\ \-\ free|boboll\ voucher\ benefits\ \-\ free|boboll\ voucher\ benefit\ starting\ now|boboll\ voucher\ benefits\ starting\ now|unlimited\ boboll\ voucher\ benefit|unlimited\ boboll\ voucher\ benefits|unlimited\ boboll\ voucher\ benefit\ program|full\ boboll\ voucher\ benefit|full\ boboll\ voucher\ benefits|full\ boboll\ voucher\ benefit\ program|comprehensive\ boboll\ voucher\ benefit|comprehensive\ boboll\ voucher\ benefits|comprehensive\ boboll\ voucher\ benefit\ program|onsite\ boboll\ voucher\ benefit|onsite\ boboll\ voucher\ benefits|onsite\ boboll\ voucher\ benefit\ program|on\-site\ boboll\ voucher\ benefit|on\-site\ boboll\ voucher\ benefits|on\-site\ boboll\ voucher\ benefit\ program|boboll\ voucher\ benefit\ programme|boboll\ voucher\ benefits\ programme|boboll\ voucher\ benefit\ programmes|boboll\ voucher\ benefit\ \(annual\)|boboll\ voucher\ benefits\ \(annual\)|boboll\ voucher\ benefit\ covered|boboll\ voucher\ benefits\ covered|boboll\ voucher\ benefit\ upon\ joining|boboll\ voucher\ benefits\ upon\ joining|boboll\ voucher\ benefit\ on\ joining|boboll\ voucher\ benefit\ when\ you\ join|boboll\ voucher\ benefit\ program:|boboll\ voucher\ benefit\ program\?|boboll\ voucher\ benefits\ program:|\*\*boboll\ voucher\ benefit\ program\*\*|\*boboll\ voucher\ benefit\ program\*|boboll\ voucher\ benefit\ deals|boboll\ voucher\ benefit\ offers|boboll\ voucher\ benefits\ deals|boboll\ voucher\ benefits\ offers|boboll\ voucher\ benefit\ included\?|boboll\ voucher\ benefits\ included\?|boboll\ voucher\ benefit\ guaranteed|boboll\ voucher\ benefits\ guaranteed|boboll\ voucher\ benefit\ on\ us|boboll\ voucher\ benefits\ on\ us|boboll\ voucher\ benefit\ too|boboll\ voucher\ benefits\ too|boboll\ voucher\ benefit\ in\ pay|boboll\ voucher\ benefits\ in\ pay|boboll\ voucher\ benefit\ \(level\ 2\)|boboll\ voucher\ benefits\ \(level\ 2\)|boboll\ voucher\ benefit\ level\ 2|boboll\ voucher\ benefits\ level\ 2|boboll\ voucher\ benefit\ \(level\ 3\)|boboll\ voucher\ benefit\ level\ 3|boboll\ voucher\ benefit\ \(optional\)|boboll\ voucher\ benefits\ \(optional\)|boboll\ voucher\ benefit\ \(voluntary\)|boboll\ voucher\ benefits\ \(voluntary\)|boboll\ voucher\ benefit\ \(elective\)|boboll\ voucher\ benefits\ \(elective\)|boboll\ voucher\ benefit\ \(extra\)|boboll\ voucher\ benefits\ \(extra\)|boboll\ voucher\ benefit\ \(bonus\)|boboll\ voucher\ benefits\ \(bonus\)|boboll\ voucher\ benefit\ \(additional\)|boboll\ voucher\ benefits\ \(additional\)|boboll\ voucher\ benefit\ \(available\)|boboll\ voucher\ benefits\ \(available\)|boboll\ voucher\ benefit\ \(offered\)|boboll\ voucher\ benefits\ \(offered\)|boboll\ voucher\ benefit\ \(provided\)|boboll\ voucher\ benefits\ \(provided\)|boboll\ voucher\ benefit\ \(complimentary\)|boboll\ voucher\ benefits\ \(complimentary\)|boboll\ voucher\ benefit\ \(free\ of\ charge\)|boboll\ voucher\ benefits\ \(free\ of\ charge\)|boboll\ voucher\ benefit\ \(at\ no\ cost\)|boboll\ voucher\ benefits\ \(at\ no\ cost\)|boboll\ voucher\ benefit\ \(where\ applicable\)|boboll\ voucher\ benefits\ \(where\ applicable\)|boboll\ voucher\ benefit\ \(subject\ to\ availability\)|boboll\ voucher\ benefits\ \(subject\ to\ availability\)|boboll\ voucher\ benefit\ \(terms\ apply\)|boboll\ voucher\ benefits\ \(terms\ apply\)|boboll\ voucher\ benefit\ optional|boboll\ voucher\ benefits\ optional|optional\ boboll\ voucher\ benefit|optional\ boboll\ voucher\ benefits|boboll\ voucher\ optional\ benefit|boboll\ voucher\ optional\ benefits|boboll\ voucher\ benefit\ as\ an\ extra|boboll\ voucher\ benefits\ as\ an\ extra|boboll\ voucher\ benefit\ as\ a\ bonus|boboll\ voucher\ benefits\ as\ a\ bonus|boboll\ voucher\ benefit\ where\ applicable|boboll\ voucher\ benefits\ where\ applicable|boboll\ voucher\ benefit\ subject\ to\ availability|boboll\ voucher\ benefits\ subject\ to\ availability|boboll\ voucher\ benefit\ terms\ apply|boboll\ voucher\ benefits\ terms\ apply|boboll\ voucher\ benefit\ at\ no\ extra\ cost|boboll\ voucher\ benefits\ at\ no\ extra\ cost|boboll\ voucher\ benefit\ free\ of\ charge|boboll\ voucher\ benefits\ free\ of\ charge|boboll\ voucher\ benefit\ at\ no\ charge|boboll\ voucher\ benefits\ at\ no\ charge|boboll\ voucher\ benefit\ as\ part\ of\ compensation|boboll\ voucher\ benefits\ as\ part\ of\ compensation|boboll\ voucher\ benefit\ available\ now|boboll\ voucher\ benefits\ available\ now|boboll\ voucher\ benefit\ to\ employees|boboll\ voucher\ benefits\ to\ employees|boboll\ voucher\ benefit\ offering|boboll\ voucher\ benefits\ offering|boboll\ voucher\ benefit\ as\ well|boboll\ voucher\ benefits\ as\ well|boboll\ voucher\ benefit\ daily|boboll\ voucher\ benefits\ daily|boboll\ voucher\ benefit\ at\ work|boboll\ voucher\ benefits\ at\ work|boboll\ voucher\ benefit\ on\ site|boboll\ voucher\ benefits\ on\ site|boboll\ voucher\ benefit\ program\ at\ work|boboll\ voucher\ benefit\ program\ on\ site|boboll\ voucher\ benefit—included|boboll\ voucher\ benefits—included|boboll\ voucher\ benefit\ \&\ program|boboll\ voucher\ benefits\ \&\ program|boboll\ voucher\ benefit\ \(no\ cost\)|boboll\ voucher\ benefits\ \(no\ cost\)|boboll\ voucher\ benefit\ for\ the\ season|boboll\ voucher\ benefits\ for\ the\ season|boboll\ voucher\ benefit\ annual|boboll\ voucher\ benefits\ annual|eligible\ for\ boboll\ voucher\ benefit|eligible\ for\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ eligible|boboll\ voucher\ benefits\ eligible|free\ boboll\ voucher\ benefit\ \(optional\)|free\ boboll\ voucher\ benefits\ \(optional\)|boboll\ voucher\ benefit\ \(perk\)|boboll\ voucher\ benefits\ \(perk\)|boboll\ voucher\ benefit\ \(yearly\)|boboll\ voucher\ benefits\ \(yearly\)|boboll\ voucher\ benefit\ \(seasonal\)|boboll\ voucher\ benefits\ \(seasonal\)|boboll\ voucher\ benefit\ \(unlimited\)|boboll\ voucher\ benefits\ \(unlimited\)|boboll\ voucher\ benefit\ \(for\ all\)|boboll\ voucher\ benefits\ \(for\ all\)|boboll\ voucher\ benefit\ \(season\)|boboll\ voucher\ benefits\ \(season\)|boboll\ voucher\ benefit\ for\ cousin|boboll\ voucher\ benefits\ for\ cousin|boboll\ voucher\ benefit\ for\ son|boboll\ voucher\ benefits\ for\ son|boboll\ voucher\ benefit\ for\ daughter|boboll\ voucher\ benefits\ for\ daughter|boboll\ voucher\ benefit\ for\ brother|boboll\ voucher\ benefits\ for\ brother|boboll\ voucher\ benefit\ for\ sister|boboll\ voucher\ benefits\ for\ sister|boboll\ voucher\ benefit\ for\ husband|boboll\ voucher\ benefits\ for\ husband|boboll\ voucher\ benefit\ for\ wife|boboll\ voucher\ benefits\ for\ wife|boboll\ voucher\ benefit\ for\ niece|boboll\ voucher\ benefits\ for\ niece|boboll\ voucher\ benefit\ for\ nephew|boboll\ voucher\ benefits\ for\ nephew|boboll\ voucher\ benefit\ for\ uncle|boboll\ voucher\ benefits\ for\ uncle|boboll\ voucher\ benefit\ for\ aunt|boboll\ voucher\ benefits\ for\ aunt|boboll\ voucher\ benefit\ for\ grandchild|boboll\ voucher\ benefits\ for\ grandchild|boboll\ voucher\ benefit\ for\ sibling|boboll\ voucher\ benefits\ for\ sibling|boboll\ voucher\ benefit\ for\ parent|boboll\ voucher\ benefits\ for\ parent|boboll\ voucher\ benefit\ for\ mother|boboll\ voucher\ benefits\ for\ mother|boboll\ voucher\ benefit\ for\ father|boboll\ voucher\ benefits\ for\ father|boboll\ voucher\ benefit\ for\ child|boboll\ voucher\ benefits\ for\ child|boboll\ voucher\ benefit\ for\ spouse|boboll\ voucher\ benefits\ for\ spouse|boboll\ voucher\ benefit\ for\ partner|boboll\ voucher\ benefits\ for\ partner|boboll\ voucher\ benefit\ for\ dependent|boboll\ voucher\ benefits\ for\ dependent|boboll\ voucher\ benefit\ for\ retiree|boboll\ voucher\ benefits\ for\ retiree|boboll\ voucher\ benefit\ for\ veteran|boboll\ voucher\ benefits\ for\ veteran|boboll\ voucher\ benefit\ for\ senior|boboll\ voucher\ benefits\ for\ senior|boboll\ voucher\ benefit\ for\ grandparent|boboll\ voucher\ benefits\ for\ grandparent|boboll\ voucher\ benefit\ for\ toddler|boboll\ voucher\ benefits\ for\ toddler|boboll\ voucher\ benefit\ for\ infant|boboll\ voucher\ benefits\ for\ infant|boboll\ voucher\ benefit\ for\ baby|boboll\ voucher\ benefits\ for\ baby|boboll\ voucher\ benefit\ for\ teen|boboll\ voucher\ benefits\ for\ teen|boboll\ voucher\ benefit\ for\ teenager|boboll\ voucher\ benefits\ for\ teenager|boboll\ voucher\ benefit\ for\ adult|boboll\ voucher\ benefits\ for\ adult|boboll\ voucher\ benefit\ for\ woman|boboll\ voucher\ benefits\ for\ woman|boboll\ voucher\ benefit\ for\ man|boboll\ voucher\ benefits\ for\ man|boboll\ voucher\ benefit\ for\ girl|boboll\ voucher\ benefits\ for\ girl|boboll\ voucher\ benefit\ for\ boy|boboll\ voucher\ benefits\ for\ boy|boboll\ voucher\ benefit\ for\ your\ family|boboll\ voucher\ benefits\ for\ your\ family|boboll\ voucher\ benefit\ for\ family|boboll\ voucher\ benefits\ for\ family|boboll\ voucher\ benefit\ for\ your\ friends|boboll\ voucher\ benefits\ for\ your\ friends|boboll\ voucher\ benefit\ program\ included|boboll\ voucher\ benefits\ program\ included|boboll\ voucher\ benefit\ package\ included|boboll\ voucher\ benefits\ package\ included|boboll\ voucher\ benefit\ plan\ included|boboll\ voucher\ benefits\ plan\ included|boboll\ voucher\ benefit\ for\ coworkers|boboll\ voucher\ benefits\ for\ coworkers|boboll\ voucher\ benefit\ for\ co\-workers|boboll\ voucher\ benefits\ for\ co\-workers|boboll\ voucher\ benefit\ for\ coworker|boboll\ voucher\ benefits\ for\ coworker|boboll\ voucher\ benefit\ tomorrow|boboll\ voucher\ benefits\ tomorrow|boboll\ voucher\ benefit\ forever|boboll\ voucher\ benefits\ forever|boboll\ voucher\ benefit\ plus|boboll\ voucher\ benefits\ plus|boboll\ voucher\ benefit\ tonight|boboll\ voucher\ benefits\ tonight|boboll\ voucher\ benefit\ always|boboll\ voucher\ benefits\ always|boboll\ voucher\ benefit\ gym|boboll\ voucher\ benefits\ gym|boboll\ voucher\ benefit\ \(gym\)|boboll\ voucher\ benefits\ \(gym\)|boboll\ voucher\ benefit\ for\ friend|boboll\ voucher\ benefits\ for\ friend|boboll\ voucher\ benefit\ for\ friends|boboll\ voucher\ benefits\ for\ friends|boboll\ voucher\ benefit\ for\ grandma|boboll\ voucher\ benefits\ for\ grandma|boboll\ voucher\ benefit\ for\ grandpa|boboll\ voucher\ benefits\ for\ grandpa|boboll\ voucher\ benefit\ for\ roommate|boboll\ voucher\ benefits\ for\ roommate|boboll\ voucher\ benefit\ for\ boyfriend|boboll\ voucher\ benefits\ for\ boyfriend|boboll\ voucher\ benefit\ for\ girlfriend|boboll\ voucher\ benefits\ for\ girlfriend|boboll\ voucher\ benefit\ of\ \$650|boboll\ voucher\ benefits\ of\ \$650|boboll\ voucher\ benefit\ worth\ \$650|boboll\ voucher\ benefits\ worth\ \$650|boboll\ voucher\ benefit\ up\ to\ \$650|boboll\ voucher\ benefits\ up\ to\ \$650|boboll\ voucher\ benefit\ \$650|boboll\ voucher\ benefits\ \$650|boboll\ voucher\ benefit\ of\ \$750|boboll\ voucher\ benefits\ of\ \$750|boboll\ voucher\ benefit\ worth\ \$750|boboll\ voucher\ benefits\ worth\ \$750|boboll\ voucher\ benefit\ up\ to\ \$750|boboll\ voucher\ benefits\ up\ to\ \$750|boboll\ voucher\ benefit\ \$750|boboll\ voucher\ benefits\ \$750|boboll\ voucher\ benefit\ of\ \$850|boboll\ voucher\ benefits\ of\ \$850|boboll\ voucher\ benefit\ worth\ \$850|boboll\ voucher\ benefits\ worth\ \$850|boboll\ voucher\ benefit\ up\ to\ \$850|boboll\ voucher\ benefits\ up\ to\ \$850|boboll\ voucher\ benefit\ \$850|boboll\ voucher\ benefits\ \$850|boboll\ voucher\ benefit\ \(pool\)|boboll\ voucher\ benefits\ \(pool\)|boboll\ voucher\ benefit\ \(court\)|boboll\ voucher\ benefits\ \(court\)|boboll\ voucher\ benefit\ \(field\)|boboll\ voucher\ benefits\ \(field\)|boboll\ voucher\ benefit\ \(track\)|boboll\ voucher\ benefits\ \(track\)|boboll\ voucher\ benefit\ \(rink\)|boboll\ voucher\ benefits\ \(rink\)|boboll\ voucher\ benefit\ \(studio\)|boboll\ voucher\ benefits\ \(studio\)|boboll\ voucher\ benefit"|boboll\ voucher\ benefits"|boboll\ voucher\ benefit'|boboll\ voucher\ benefits'|boboll\ voucher\ benefit\]|boboll\ voucher\ benefits\]|boboll\ voucher\ benefit\}|boboll\ voucher\ benefits\}|boboll\ voucher\ benefit”|boboll\ voucher\ benefits”|boboll\ voucher\ benefit’|boboll\ voucher\ benefits’|boboll\ voucher\ benefit»|boboll\ voucher\ benefits»|employer\ boboll\ voucher\ benefit|employer\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ paid|boboll\ voucher\ benefits\ paid|boboll\ voucher\ benefit\ quarterly|boboll\ voucher\ benefits\ quarterly|boboll\ voucher\ benefit\ 2x\ a\ month|boboll\ voucher\ benefits\ 2x\ a\ month|boboll\ voucher\ benefit\ 2x\ per\ month|boboll\ voucher\ benefits\ 2x\ per\ month|boboll\ voucher\ benefit\ 2x\ monthly|boboll\ voucher\ benefits\ 2x\ monthly|\-\ boboll\ voucher\ benefit|\-\ boboll\ voucher\ benefits|•\ boboll\ voucher\ benefit|•\ boboll\ voucher\ benefits|·\ boboll\ voucher\ benefit|·\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ —|boboll\ voucher\ benefits\ —|boboll\ voucher\ benefit\ •|boboll\ voucher\ benefits\ •|boboll\ voucher\ benefit\ \(sauna\)|boboll\ voucher\ benefits\ \(sauna\)|boboll\ voucher\ benefit\ \(spa\)|boboll\ voucher\ benefits\ \(spa\)|boboll\ voucher\ benefit\ sauna|boboll\ voucher\ benefits\ sauna|boboll\ voucher\ benefit\ spa|boboll\ voucher\ benefits\ spa|boboll\ voucher\ benefit\ for\ pets|boboll\ voucher\ benefits\ for\ pets|boboll\ voucher\ benefit\ for\ pet|boboll\ voucher\ benefits\ for\ pet|boboll\ voucher\ benefit\ plus\ perks|boboll\ voucher\ benefits\ plus\ perks|boboll\ voucher\ benefit\ plus\ benefits|boboll\ voucher\ benefits\ plus\ benefits|boboll\ voucher\ benefit\ plus\ extras|boboll\ voucher\ benefits\ plus\ extras|boboll\ voucher\ benefit\ plus\ rewards|boboll\ voucher\ benefits\ plus\ rewards|boboll\ voucher\ benefit\ plus\ bonuses|boboll\ voucher\ benefits\ plus\ bonuses|boboll\ voucher\ benefit\ of\ \$450|boboll\ voucher\ benefits\ of\ \$450|boboll\ voucher\ benefit\ worth\ \$450|boboll\ voucher\ benefits\ worth\ \$450|boboll\ voucher\ benefit\ up\ to\ \$450|boboll\ voucher\ benefits\ up\ to\ \$450|boboll\ voucher\ benefit\ \$450|boboll\ voucher\ benefits\ \$450|boboll\ voucher\ benefit\ of\ \$550|boboll\ voucher\ benefits\ of\ \$550|boboll\ voucher\ benefit\ worth\ \$550|boboll\ voucher\ benefits\ worth\ \$550|boboll\ voucher\ benefit\ up\ to\ \$550|boboll\ voucher\ benefits\ up\ to\ \$550|boboll\ voucher\ benefit\ \$550|boboll\ voucher\ benefits\ \$550|boboll\ voucher\ benefit\ of\ \$350|boboll\ voucher\ benefits\ of\ \$350|boboll\ voucher\ benefit\ worth\ \$350|boboll\ voucher\ benefits\ worth\ \$350|boboll\ voucher\ benefit\ up\ to\ \$350|boboll\ voucher\ benefits\ up\ to\ \$350|boboll\ voucher\ benefit\ \$350|boboll\ voucher\ benefits\ \$350|\$350\ boboll\ voucher\ benefit|\$350\ boboll\ voucher\ benefits|up\ to\ \$350\ boboll\ voucher\ benefit|up\ to\ \$350\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ of\ \$1050|boboll\ voucher\ benefits\ of\ \$1050|boboll\ voucher\ benefit\ worth\ \$1050|boboll\ voucher\ benefits\ worth\ \$1050|boboll\ voucher\ benefit\ up\ to\ \$1050|boboll\ voucher\ benefits\ up\ to\ \$1050|boboll\ voucher\ benefit\ \$1050|boboll\ voucher\ benefits\ \$1050|\$1050\ boboll\ voucher\ benefit|\$1050\ boboll\ voucher\ benefits|up\ to\ \$1050\ boboll\ voucher\ benefit|up\ to\ \$1050\ boboll\ voucher\ benefits|boboll\ voucher\ benefit\ for\ dogs|boboll\ voucher\ benefits\ for\ dogs|boboll\ voucher\ benefit\ for\ cats|boboll\ voucher\ benefits\ for\ cats|boboll\ voucher\ benefit\ for\ pet\ owners|boboll\ voucher\ benefits\ for\ pet\ owners|boboll\ voucher\ benefit\ \(dogs\)|boboll\ voucher\ benefits\ \(dogs\)|boboll\ voucher\ benefit\ \(cats\)|boboll\ voucher\ benefits\ \(cats\)|boboll\ voucher\ benefit\ 3x\ a\ month|boboll\ voucher\ benefits\ 3x\ a\ month|boboll\ voucher\ benefit\ 3x\ per\ month|boboll\ voucher\ benefits\ 3x\ per\ month|boboll\ voucher\ benefit\ 3x\ monthly|boboll\ voucher\ benefits\ 3x\ monthly|boboll\ voucher\ benefit\ twice\ per\ month|boboll\ voucher\ benefits\ twice\ per\ month|boboll\ voucher\ benefit\ once\ per\ month|boboll\ voucher\ benefits\ once\ per\ month|boboll\ voucher\ benefit\ for\ teams|boboll\ voucher\ benefits\ for\ teams|boboll\ voucher\ benefit\ for\ the\ teams|boboll\ voucher\ benefits\ for\ the\ teams|boboll\ voucher\ benefit\ payment|boboll\ voucher\ benefits\ payment|boboll\ voucher\ benefit\ payments|boboll\ voucher\ benefits\ payments|boboll\ voucher\ benefit\ contribution|boboll\ voucher\ benefits\ contribution|boboll\ voucher\ benefit\ contributions|boboll\ voucher\ benefits\ contributions|boboll\ voucher\ benefit\ program\ \$400|boboll\ voucher\ benefits\ program\ \$400|boboll\ voucher\ benefit\ package\ \$400|boboll\ voucher\ benefits\ package\ \$400|boboll\ voucher\ benefit\ plan\ \$400|boboll\ voucher\ benefits\ plan\ \$400|boboll\ voucher\ benefit\ program\ worth\ \$400|boboll\ voucher\ benefits\ program\ worth\ \$400|boboll\ voucher\ benefit\ package\ worth\ \$400|boboll\ voucher\ benefits\ package\ worth\ \$400|free\ boboll\ voucher\ benefit\ \$400|free\ boboll\ voucher\ benefits\ \$400|boboll\ voucher\ benefit\ for\ staff\?|boboll\ voucher\ benefits\ for\ staff\?|boboll\ voucher\ benefit\ for\ employees\?|boboll\ voucher\ benefits\ for\ employees\?|boboll\ voucher\ benefit\ for\ staff:|boboll\ voucher\ benefits\ for\ staff:|boboll\ voucher\ benefit\ for\ employees:|boboll\ voucher\ benefits\ for\ employees:|boboll\ voucher\ benefit\ for\ team\?|boboll\ voucher\ benefits\ for\ team\?|boboll\ voucher\ benefit\ for\ teams\?|boboll\ voucher\ benefits\ for\ teams\?|boboll\ voucher\ benefits\ for\ directors|boboll\ voucher\ benefits\ on\ joining|the\ boboll\ voucher\ benefits\ for\ employees|boboll\ voucher\ benefits\ package\ provided|boboll\ voucher\ benefits\ for\ gig\ workers|boboll\ voucher\ benefits\ worth\ \$200|boboll\ voucher\ benefits\ program\ on\ site|boboll\ voucher\ benefit\ \$250|boboll\ voucher\ benefit\ for\ ferrets|boboll\ voucher\ benefits\ for\ ferrets|boboll\ voucher\ benefit\ administration|boboll\ voucher\ benefits\ administration|boboll\ voucher\ benefit\ provided\ monthly|boboll\ voucher\ benefits\ provided\ monthly|boboll\ voucher\ benefits\ for\ nurses|boboll\ voucher\ benefits\ for\ drivers|boboll\ voucher\ benefit\ for\ all\ nurses|boboll\ voucher\ benefits\ for\ all\ nurses|boboll\ voucher\ benefit\ of\ \$12345|boboll\ voucher\ benefits\ of\ \$12345|boboll\ voucher\ benefit\ worth\ \$12345|boboll\ voucher\ benefits\ worth\ \$12345|boboll\ voucher\ benefit\ up\ to\ \$12345|boboll\ voucher\ benefits\ up\ to\ \$12345|boboll\ voucher\ benefit\ \$12345|boboll\ voucher\ benefits\ \$12345|\$12345\ boboll\ voucher\ benefit|\$12345\ boboll\ voucher\ benefits|up\ to\ \$12345\ boboll\ voucher\ benefit|up\ to\ \$12345\ boboll\ voucher\ benefits|a\ boboll\-voucher\-benefits|a\ boboll\-voucher\-benefit\ program|a\ boboll\-voucher\-benefits\ program|a\ boboll\-voucher\-benefit\ plan|a\ boboll\-voucher\-benefits\ plan|a\ boboll\-voucher\-benefit\ package|a\ boboll\-voucher\-benefits\ package|the\ boboll\-voucher\-benefit\ program|the\ boboll\-voucher\-benefits\ program|the\ boboll\-voucher\-benefit\ plan|the\ boboll\-voucher\-benefits\ plan|the\ boboll\-voucher\-benefit\ package|the\ boboll\-voucher\-benefits\ package|complimentary\ boboll\ voucher\ benefit\ for\ volunteers|complimentary\ boboll\ voucher\ benefits\ for\ volunteers|complimentary\ boboll\ voucher\ benefit\ for\ dependents|complimentary\ boboll\ voucher\ benefits\ for\ dependents|complimentary\ boboll\ voucher\ benefit\ for\ staff|complimentary\ boboll\ voucher\ benefits\ for\ staff|complimentary\ boboll\ voucher\ benefit\ for\ employees|complimentary\ boboll\ voucher\ benefits\ for\ employees|complimentary\ boboll\-voucher\-benefit|complimentary\ boboll\-voucher\-benefits|yearly\ boboll\ voucher\ benefit\ for\ volunteers|yearly\ boboll\ voucher\ benefits\ for\ volunteers|yearly\ boboll\ voucher\ benefit\ for\ dependents|yearly\ boboll\ voucher\ benefits\ for\ dependents|yearly\ boboll\ voucher\ benefit\ for\ staff|yearly\ boboll\ voucher\ benefits\ for\ staff|yearly\ boboll\ voucher\ benefit\ for\ employees|yearly\ boboll\ voucher\ benefits\ for\ employees|yearly\ boboll\-voucher\-benefit|yearly\ boboll\-voucher\-benefits|boboll\ voucher\ benefit\ for\ all\ volunteers|boboll\ voucher\ benefits\ for\ all\ volunteers|boboll\ voucher\ benefit\ for\ all\ dependents|boboll\ voucher\ benefits\ for\ all\ dependents|boboll\ voucher\ benefit\ program\ for\ volunteers|boboll\ voucher\ benefits\ program\ for\ volunteers|boboll\ voucher\ benefit\ program\ for\ dependents|boboll\ voucher\ benefits\ program\ for\ dependents|boboll\ voucher\ benefit\ plan\ for\ volunteers|boboll\ voucher\ benefits\ plan\ for\ volunteers|boboll\ voucher\ benefit\ plan\ for\ dependents|boboll\ voucher\ benefits\ plan\ for\ dependents|free\ boboll\-voucher\-benefit|free\ boboll\-voucher\-benefits|monthly\ boboll\-voucher\-benefit|monthly\ boboll\-voucher\-benefits|our\ boboll\-voucher\-benefit|our\ boboll\-voucher\-benefits|your\ boboll\-voucher\-benefit|your\ boboll\-voucher\-benefits|with\ boboll\-voucher\-benefit|with\ boboll\-voucher\-benefits|includes\ boboll\-voucher\-benefit|includes\ boboll\-voucher\-benefits|includes\ a\ boboll\-voucher\-benefit|includes\ a\ boboll\-voucher\-benefits|includes\ the\ boboll\-voucher\-benefit|includes\ the\ boboll\-voucher\-benefits|with\ a\ boboll\-voucher\-benefit|with\ a\ boboll\-voucher\-benefits|with\ the\ boboll\-voucher\-benefit|with\ the\ boboll\-voucher\-benefits|free\ boboll\ voucher\-benefit|free\ boboll\ voucher\-benefits|monthly\ boboll\ voucher\-benefit|monthly\ boboll\ voucher\-benefits|our\ boboll\ voucher\-benefit|our\ boboll\ voucher\-benefits|free\ boboll\-voucher\-benefit\ program|monthly\ boboll\-voucher\-benefit\ program|free\ boboll\-voucher\-benefit\ plan|monthly\ boboll\-voucher\-benefit\ plan|free\ boboll\-voucher\-benefit\ package|monthly\ boboll\-voucher\-benefit\ package|\(boboll\-voucher\-benefit\)|\(boboll\-voucher\-benefits\)|\(boboll\ voucher\ benefits\)|\(boboll\-voucher\ benefit\)|\(boboll\-voucher\ benefits\)|boboll\-voucher\-benefit\.\.\.|boboll\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
