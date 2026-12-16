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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trugo\ allowance\ benefit|trugo\ allowance\ benefit\ program|trugo\ allowance\ provided\ benefit|trugo\ allowance\ allowance\ benefit|trugo\ allowance\ stipend\ benefit|trugo\ allowance\ coverage\ benefit|trugo\ allowance\ perk\ benefit\ program|trugo\ allowance\ access\ benefit\ program|trugo\ allowance\ benefit\ provided|employee\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ program\ provided|trugo\ allowance\ benefits|trugo\ allowance\ benefit\ included|trugo\ allowance\ benefit\ package|includes\ trugo\ allowance\ benefit|free\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\-program|trugo\-allowance\ benefit\-program|trugo\ allowance\ benefit\ plan|trugo\ allowance\ benefit\ offered|trugo\ allowance\ benefits\ program|trugo\ allowance\-benefit|trugo\-allowance\ benefit|trugo\-allowance\-benefit|trugo\ allowance\-benefit\ program|trugo\ allowance\ benefits\ package|employee\ trugo\ allowance\ benefits|trugo\ allowance\ benefits\ included|trugo\-allowance\ benefits|trugo\ allowance\ benefits\ plan|trugo\ allowance\ benefits\ offered|includes\ trugo\ allowance\ benefits|free\ trugo\ allowance\ benefits|a\ trugo\ allowance\ benefit|the\ trugo\ allowance\ benefit|\(trugo\ allowance\ benefit\)|trugo\ allowance\ benefit\?|trugo\ allowance\ benefit:|trugo–allowance\ benefit|a\ trugo\ allowance\ benefits|the\ trugo\ allowance\ benefits|free\ trugo\ allowance\ benefits\ program|includes\ trugo\ allowance\ benefit\ program|free\ trugo\ allowance\ benefit\ program|trugo\ allowance\ benefit\ available|trugo\ allowance\ benefits\ available|our\ trugo\ allowance\ benefit|with\ trugo\ allowance\ benefit|trugo\ allowance–benefit|trugo\ allowance\ benefit\ for\ employees|trugo\ allowance\ benefits\ for\ employees|trugo\ allowance\ benefit\ for\ staff|trugo\ allowance\ benefits\ for\ staff|trugo\ allowance\ benefit\ for\ all\ staff|trugo\ allowance\ benefits\ for\ all\ staff|trugo—allowance\ benefit|trugo\ allowance—benefit|trugo—allowance\ benefits|trugo\ allowance—benefits|trugo–allowance\ benefits|trugo\ allowance–benefits|trugo\ allowance\-benefits|trugo\-allowance\-benefits|trugo\ allowance\-benefits\ program|trugo\-allowance\ benefits\ program|trugo\ allowance\ benefit\ for\ all\ employees|trugo\ allowance\ benefits\ for\ all\ employees|trugo\-allowance\ benefit\ program|trugo\-allowance\ benefit\ plan|trugo\-allowance\ benefits\ plan|trugo\ allowance\ benefit\ programs|trugo\ allowance\ benefits\ programs|trugo\ allowance\ benefits\-program|trugo–allowance\ benefit\ program|trugo—allowance\ benefit\ program|a\ trugo\ allowance\ benefit\ program|the\ trugo\ allowance\ benefit\ program|a\ trugo\ allowance\ benefits\ program|trugo–allowance–benefit|trugo–allowance–benefits|trugo—allowance—benefit|trugo\ allowance\ benefit\ for\ team|trugo\ allowance\ benefits\ for\ team|trugo\ allowance\ benefit\ for\ the\ team|trugo\ allowance\ benefits\ for\ the\ team|including\ trugo\ allowance\ benefit|including\ trugo\ allowance\ benefits|includes\ a\ trugo\ allowance\ benefit|includes\ the\ trugo\ allowance\ benefit|including\ a\ trugo\ allowance\ benefit|including\ the\ trugo\ allowance\ benefit|your\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ packages|trugo\ allowance\ benefit\ plans|trugo\ allowance\ benefits\ packages|trugo\ allowance\ benefits\ plans|trugo\ allowance\ benefit\ for\ everyone|trugo\ allowance\ benefits\ for\ everyone|trugo\ allowance\ benefit\ for\ members|trugo\ allowance\ benefit\ for\ workers|trugo—allowance—benefits|trugo\ allowance\ benefit\ for\ team\ members|trugo\ allowance\ benefit\ for\ colleagues|trugo\ allowance\ benefits\ for\ colleagues|trugo\ allowance\ benefit\ for\ teammates|trugo\ allowance\ benefits\ for\ teammates|trugo\ allowance\ benefits\ for\ workers|trugo\ allowance\ benefit\ for\ all\ workers|trugo\ allowance\ benefit\ for\ personnel|trugo\ allowance\ benefits\ for\ personnel|trugo\ allowance\ benefits\ for\ all\ workers|trugo\ allowance\ benefits\ for\ all\ members|trugo\ allowance\ benefit\ for\ all\ members|trugo\ allowance\ benefit\ program\ for\ employees|trugo\ allowance\ benefits\ program\ for\ employees|trugo\ allowance\ benefit\ plan\ for\ staff|trugo\ allowance\ benefits\ plan\ for\ staff|trugo\ allowance\ benefit\ program\ for\ staff|trugo\ allowance\ benefit\ plan\ for\ employees|trugo\ allowance\ benefits\ program\ for\ staff|trugo\ allowance\ benefits\ plan\ for\ employees|trugo\ allowance\ benefit\ for\ our\ staff|trugo\ allowance\ benefits\ for\ our\ staff|trugo\ allowance\ benefit\ for\ our\ team|trugo\ allowance\ benefits\ for\ our\ team|trugo\ allowance\ benefit\ for\ our\ employees|employee\ trugo\ allowance\ benefit\ program|employee\ trugo\ allowance\ benefits\ program|employee\ trugo\ allowance\ benefit\ plan|employees\ trugo\ allowance\ benefit\ program|staff\ trugo\ allowance\ benefit\ program|monthly\ trugo\ allowance\ benefit|monthly\ trugo\ allowance\ benefits|monthly\ trugo\ allowance\ benefit\ program|monthly\ trugo\ allowance\ benefits\ program|monthly\ trugo\ allowance\ benefit\ plan|monthly\ trugo\ allowance\ benefits\ plan|free\ trugo\ allowance\ benefit\ plan|free\ trugo\ allowance\ benefits\ plan|trugo\ allowance\ benefit\ plan\ provided|trugo\ allowance\ benefits\ plan\ provided|trugo\ allowance\ benefit\ package\ provided|our\ trugo\ allowance\ benefits|trugo\-allowance\ benefit\ for\ staff|trugo\-allowance\ benefits\ for\ staff|trugo\-allowance\ benefit\ for\ employees|trugo\-allowance\ benefit\ for\ team|trugo\-allowance\ benefit\ for\ all\ employees|trugo\-allowance\ benefit\ for\ all\ staff|trugo\ allowance\ benefit\ for\ contractors|trugo\ allowance\ benefits\ for\ contractors|trugo\ allowance\ benefit\ scheme|trugo\ allowance\ benefits\ scheme|a\ trugo\-allowance\-benefit|a\ trugo\-allowance\ benefit|a\ trugo\ allowance\-benefit|the\ trugo\-allowance\-benefit|the\ trugo\-allowance\ benefits|the\ trugo\ allowance\-benefits|the\ trugo\-allowance\-benefits|trugo\-allowance\ benefits\ programs|trugo\-allowance\-benefits\ programs|trugo\ allowance\-benefits\ programs|annual\ trugo\ allowance\ benefit|annual\ trugo\ allowance\ benefits|annual\ trugo\ allowance\ benefit\ program|annual\ trugo\ allowance\ benefit\ plan|trugo\ allowance\ benefit\ for\ interns|trugo\ allowance\ benefits\ for\ interns|trugo\ allowance\ benefit\ program\ for\ interns|generous\ trugo\ allowance\ benefit|generous\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ for\ you|trugo\ allowance\ benefits\ for\ you|with\ a\ trugo\ allowance\ benefit|with\ a\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ program\ for\ team|trugo\ allowance\ benefits\ program\ for\ team|trugo\ allowance\ benefit\ plan\ for\ team|trugo\ allowance\ benefits\ plan\ for\ team|trugo\ allowance\ benefit\ program\ for\ the\ team|trugo\ allowance\ benefit\ plan\ for\ the\ team|trugo\ allowance\ benefit\ program\ for\ our\ team|trugo\ allowance\ benefit\ plan\ for\ our\ team|trugo\ allowance\ benefit\ package\ for\ team|trugo\ allowance\ benefits\ package\ for\ team|trugo\ allowance\ benefit\ programs\ for\ team|trugo\ allowance\ benefit\ plans\ for\ team|trugo\ allowance\ benefit\ for\ new\ hires|trugo\ allowance\ benefits\ for\ new\ hires|trugo\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ trugo\ allowance\ benefit|quarterly\ trugo\ allowance\ benefits|quarterly\ trugo\ allowance\ benefit\ program|quarterly\ trugo\ allowance\ benefit\ plan|trugo\ allowances\ benefit|trugo\ allowances\ benefits|trugo\ allowance\ benefit\ monthly|trugo\ allowance\ benefits\ monthly|wellness\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\.\.\.|trugo\ allowance\ benefit\ program\ for\ all\ employees|trugo\ allowance\ benefit\ plan\ for\ all\ staff|trugo\ allowance\ benefit\ package\ for\ employees|trugo\ allowance\ benefit\ program\ for\ contractors|trugo\ allowance\ benefit\ scheme\ for\ employees|trugo\ allowance\ benefit\ for\ all\ team\ members|trugo\ allowance\ benefit\ available\ for\ employees|trugo\ allowance\ benefit\ included\ for\ staff|trugo\ allowance\ benefit\ stipend|trugo\ allowance\ benefit\ of\ \$100|trugo\ allowance\ benefits\ program\ for\ all\ employees|trugo\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ trugo\ allowance\ benefit|free\ monthly\ trugo\ allowance\ benefits|monthly\ free\ trugo\ allowance\ benefit|free\ weekly\ trugo\ allowance\ benefit|free\ annual\ trugo\ allowance\ benefit|free\ quarterly\ trugo\ allowance\ benefit|weekly\ trugo\ allowance\ benefit|weekly\ trugo\ allowance\ benefits|daily\ trugo\ allowance\ benefit|daily\ trugo\ allowance\ benefits|generous\ trugo\ allowance\ benefit\ program|generous\ trugo\ allowance\ benefits\ program|generous\ trugo\ allowance\ benefit\ plan|generous\ trugo\ allowance\ benefit\ package|monthly\ trugo\ allowance\ benefit\ package|monthly\ trugo\ allowance\ benefits\ package|annual\ trugo\ allowance\ benefit\ package|quarterly\ trugo\ allowance\ benefit\ package|weekly\ trugo\ allowance\ benefit\ package|monthly\ trugo\ allowance\ stipend\ benefit|trugo\ allowance\ benefit\ entitlement|trugo\ allowance\ benefits\ entitlement|trugo\ allowance\ benefit\ offer|trugo\ allowance\ benefits\ offer|trugo\ allowance\ benefit\ perk|trugo\ allowance\ benefits\ perk|trugo\ allowance\ benefit\ available\ for\ staff|trugo\ allowance\ benefit\ \(included\)|trugo\ allowance\ benefits\ \(included\)|free\ trugo\ allowance\ benefit\ for\ staff|free\ trugo\ allowance\ benefits\ for\ staff|free\ trugo\ allowance\ benefit\ for\ employees|free\ trugo\ allowance\ benefits\ for\ employees|free\ trugo\ allowance\ benefit\ for\ team|free\ trugo\ allowance\ benefit\ for\ all\ staff|free\ trugo\ allowance\ benefit\ for\ our\ staff|free\ trugo\ allowance\ benefit\ for\ our\ team|our\ trugo\ allowance\ benefit\ program|our\ trugo\ allowance\ benefits\ program|our\ trugo\ allowance\ benefit\ plan|our\ trugo\ allowance\ benefits\ plan|our\ trugo\ allowance\ benefit\ package|our\ trugo\ allowance\ benefits\ package|your\ trugo\ allowance\ benefit\ program|your\ trugo\ allowance\ benefit\ plan|trugo\ allowance\ benefit\ for\ remote\ staff|trugo\ allowance\ benefits\ for\ remote\ staff|trugo\ allowance\ benefit\ for\ remote\ employees|trugo\ allowance\ benefits\ for\ remote\ employees|trugo\ allowance\ benefit\ for\ remote\ team|trugo\ allowance\ benefit\ for\ remote\ workers|trugo\ allowance\ benefit\ for\ remote\ team\ members|remote\ trugo\ allowance\ benefit|remote\ trugo\ allowance\ benefits|remote\ trugo\ allowance\ benefit\ program|trugo\ allowance\ benefit\ for\ hybrid\ staff|trugo\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ for\ on\-site\ staff|staff\ trugo\ allowance\ benefit|staff\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ schemes|trugo\ allowance\ benefits\ schemes|trugo\ allowance\ benefit\ of\ \$50|trugo\ allowance\ benefits\ of\ \$50|trugo\ allowance\ benefit\ of\ \$25|trugo\ allowance\ benefit\ of\ \$200|monthly\ free\ trugo\ allowance\ benefits|free\ monthly\ trugo\ allowance\ benefit\ program|with\ trugo\ allowance\ benefits|with\ the\ trugo\ allowance\ benefit|with\ the\ trugo\ allowance\ benefits|our\ trugo\ allowance\ benefit\ for\ staff|our\ trugo\ allowance\ benefits\ for\ staff|our\ trugo\ allowance\ benefit\ for\ employees|our\ trugo\ allowance\ benefit\ for\ team|your\ trugo\ allowance\ benefit\ for\ staff|trugo\ allowance\ benefits\ provided|trugo\ allowance\ benefit\ provided\ for\ staff|weekly\ trugo\ allowance\ benefit\ program|weekly\ trugo\ allowance\ benefits\ program|weekly\ trugo\ allowance\ benefit\ plan|daily\ trugo\ allowance\ benefit\ program|trugo\ allowance\ benefit\ for\ part\-timers|trugo\ allowance\ benefits\ for\ part\-timers|trugo\ allowance\ benefit\ for\ part\-time\ staff|trugo\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ trugo\ allowance\ benefit|complimentary\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ for\ vendors|trugo\ allowance\ benefits\ for\ vendors|trugo\ allowance\ benefit\ onsite|trugo\ allowance\ benefits\ onsite|trugo\ allowance\ benefit\ on\-site|trugo\ allowance\ benefit\ for\ seasonal\ staff|trugo\ allowance\ benefits\ for\ seasonal\ staff|trugo\ allowance\ benefit\ for\ temporary\ staff|trugo\ allowance\ benefits\ for\ temporary\ staff|trugo\ allowance\ benefit\ for\ contract\ staff|trugo\ allowance\ benefits\ for\ contract\ staff|trugo\ allowance\ benefits\ for\ on\-site\ staff|trugo\ allowance\ benefits\ for\ on\-site\ employees|trugo\ allowance\ benefits\ for\ hybrid\ staff|trugo\ allowance\ benefits\ for\ hybrid\ employees|trugo\ allowance\ benefit\ for\ hybrid\ team|trugo\ allowance\ benefits\ for\ hybrid\ team|trugo\ allowance\ benefits\ for\ remote\ workers|trugo\ allowance\ benefit\ for\ on\-site\ team|trugo\ allowance\ benefits\ for\ on\-site\ team|trugo\ allowance\ benefit\ for\ on\-site\ workers|trugo\ allowance\ benefits\ for\ on\-site\ workers|trugo\ allowance\ benefit\ included\ for\ everyone|trugo\ allowance\ benefits\ included\ for\ everyone|trugo\ allowance\ benefit\ \(free\)|trugo\ allowance\ benefits\ \(free\)|trugo\ allowance\ benefit\ for\ seasonal\ employees|trugo\ allowance\ benefit\ for\ temporary\ employees|seasonal\ trugo\ allowance\ benefit|temporary\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ for\ seasonal\ workers|trugo\ allowance\ benefits\ for\ seasonal\ workers|trugo\ allowance\ benefit\ for\ contract\ workers|trugo\ allowance\ benefits\ for\ contract\ workers|trugo\ allowance\ benefit\ for\ hybrid\ workers|trugo\ allowance\ benefits\ for\ hybrid\ workers|trugo\ allowance\ benefit\ options|trugo\ allowance\ benefits\ options|trugo\ allowance\ benefit\ option|trugo\ allowance\ benefit\ for\ volunteers|trugo\ allowance\ benefits\ for\ volunteers|trugo\ allowance\ benefits\?|trugo\ allowance\ benefits:|trugo\ allowance\ benefits\.|trugo\ allowance\ benefits!|trugo\ allowance\ benefits\)|trugo\ allowance\ benefit\ included\ for\ all|employees\ trugo\ allowance\ benefit|employees\ trugo\ allowance\ benefits|a\ trugo\ allowance\ benefit\ for\ employees|a\ trugo\ allowance\ benefit\ for\ staff|the\ trugo\ allowance\ benefit\ for\ employees|the\ trugo\ allowance\ benefit\ for\ staff|trugo\ allowance\ benefit\ for\ the\ whole\ team|trugo\ allowance\ benefits\ for\ the\ whole\ team|trugo\ allowance\ benefit\ for\ everybody|trugo\ allowance\ benefits\ for\ everybody|paid\ trugo\ allowance\ benefit|paid\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ reimbursement|trugo\ allowance\ benefits\ reimbursement|trugo\ allowance\ benefit\ for\ new\ staff|trugo\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ trugo\ allowance\ benefit|includes\ generous\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ for\ new\ employees|trugo\ allowance\ benefits\ for\ new\ employees|trugo\ allowance\ benefit\ for\ all|trugo\ allowance\ benefits\ for\ all|trugo\ allowance\ benefit\ for\ the\ staff|trugo\ allowance\ benefits\ for\ the\ staff|trugo\ allowance\ benefit\ for\ the\ employees|trugo\ allowance\ benefits\ for\ the\ employees|trugo\ allowance\ benefit\ for\ people|trugo\ allowance\ benefits\ for\ people|trugo\ allowance\ benefit\ for\ the\ office|trugo\ allowance\ benefits\ for\ the\ office|offers\ trugo\ allowance\ benefit|offers\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ at\ no\ cost|trugo\ allowance\ benefits\ at\ no\ cost|trugo\ allowance\ benefit\ annually|trugo\ allowance\ benefits\ annually|trugo\ allowance\ benefit\ yearly|trugo\ allowance\ benefits\ yearly|trugo\ allowance\ benefit\ for\ staff\ members|trugo\ allowance\ benefits\ for\ staff\ members|trugo\ allowance\ benefit\ of\ \$75|trugo\ allowance\ benefit\ of\ \$150|trugo\ allowance\ benefit\ of\ \$1000|yearly\ trugo\ allowance\ benefit|yearly\ trugo\ allowance\ benefits|we\ offer\ a\ trugo\ allowance\ benefit|we\ offer\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ applies|trugo\ allowance\ benefits\ apply|trugo\ allowance\ benefit\ eligibility|trugo\ allowance\ benefits\ eligibility|trugo\ allowance\ benefit\ for\ freelancers|trugo\ allowance\ benefits\ for\ freelancers|trugo\ allowance\ benefit\ for\ gig\ workers|trugo\ allowance\ benefit\ for\ shift\ workers|trugo\ allowance\ benefit\ for\ night\ staff|trugo\ allowance\ benefit\ for\ weekend\ staff|trugo\ allowance\ benefit\ for\ hourly\ staff|trugo\ allowance\ benefit\ for\ managers|trugo\ allowance\ benefit\ for\ directors|trugo\ allowance\ benefit\ for\ drivers|trugo\ allowance\ benefit\ for\ nurses|trugo\ allowance\ benefit\ for\ trainees|trugo\ allowance\ benefit\ for\ part\-time\ workers|trugo\ allowance\ benefits\ for\ part\-time\ workers|trugo\ allowance\ benefit\ for\ full\-time\ workers|trugo\ allowance\ benefits\ for\ full\-time\ workers|trugo\ allowance\ benefit\ for\ our\ contractors|trugo\ allowance\ benefits\ for\ our\ contractors|trugo\ allowance\ benefit\ of\ \$250|trugo\ allowance\ benefit\ of\ \$300|trugo\ allowance\ benefit\ worth\ \$100|trugo\ allowance\ benefit\ worth\ \$500|trugo\ allowance\ benefit\ up\ to\ \$100|trugo\ allowance\ benefits\ up\ to\ \$100|trugo\ allowance\ benefit\ \(monthly\)|trugo\ allowance\ benefits\ \(monthly\)|trugo\ allowance\ benefit\ \(remote\)|trugo\ allowance\ benefit\ \(for\ employees\)|trugo\ allowance\ benefit\ subsidy|trugo\ allowance\ benefit\ discount|trugo\ allowance\ benefit\ voucher|subsidized\ trugo\ allowance\ benefit|subsidized\ trugo\ allowance\ benefits|company\ trugo\ allowance\ benefit|company\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ –\ program|trugo\ allowance\ benefit\ –\ included|trugo\ allowance\ benefit!!|trugo\ allowance\ benefits!!|trugo\ allowance\ benefit!\?|trugo\ allowance\ benefit\ for\ students|trugo\ allowance\ benefits\ for\ students|trugo\ allowance\ benefit\ for\ learners|trugo\ allowance\ benefits\ for\ learners|trugo\ allowance\ benefit\ for\ pupils|trugo\ allowance\ benefit\ for\ teachers|trugo\ allowance\ benefit\ for\ parents|trugo\ allowance\ benefit\ for\ graduates|trugo\ allowance\ benefit\ for\ alumni|trugo\ allowance\ benefit\ for\ a\ student|student\ trugo\ allowance\ benefit|student\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ credit|trugo\ allowance\ benefits\ credit|trugo\ allowance\ benefit\ credits|trugo\ allowance\ benefit\ worth\ \$250|trugo\ allowance\ benefits\ worth\ \$250|trugo\ allowance\ benefit\ worth\ \$50|trugo\ allowance\ benefit\ worth\ \$200|trugo\ allowance\ benefit\ worth\ \$75|trugo\ allowance\ benefit\ worth\ \$150|trugo\ allowance\ benefit\ of\ \$500|trugo\ allowance\ benefits\ of\ \$500|trugo\ allowance\ benefit\ up\ to\ \$250|trugo\ allowance\ benefits\ up\ to\ \$250|trugo\ allowance\ benefit\ allowance|trugo\ allowance\ benefits\ allowance|trugo\ allowance\ benefit\ cashback|trugo\ allowance\ benefit\ rebate|trugo\ allowance\ benefit\ refund|trugo\ allowance\ benefit\-programs|trugo\ allowance\ benefits\-programs|trugo\ allowance\ benefit\-plans|trugo\ allowance\ benefit\-packages|trugo\ allowance\ benefit–program|trugo\ allowance\ benefit–programs|trugo\ allowance\ benefit–plan|trugo\ allowance\ benefit–plans|trugo\ allowance\ benefit–package|trugo\ allowance\ benefit–packages|trugo\ allowance\ benefits–program|trugo\ allowance\ benefits–programs|trugo\ allowance\ benefit—program|trugo\ allowance\ benefit—programs|trugo\ allowance\ benefit—plan|trugo\ allowance\ benefit—package|trugo\ allowance\ benefit\ \(staff\)|trugo\ allowance\ benefits\ \(staff\)|trugo\ allowance\ benefit\ \(employees\)|trugo\ allowance\ benefit\ \(team\)|trugo\ allowance\ benefit\ \(all\ staff\)|trugo\ allowance\ benefit\ \(everyone\)|trugo\ allowance\ benefit\ \(for\ staff\)|no\ trugo\ allowance\ benefit|no\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ policy|trugo\ allowance\ benefits\ policy|trugo\ allowance\ benefit\ policies|trugo\ allowance\ benefits–plan|trugo\ allowance\ benefits–plans|trugo\ allowance\ benefits–package|trugo\ allowance\ benefits–packages|trugo\ allowance\ benefits—program|trugo\ allowance\ benefits—programs|trugo\ allowance\ benefits—plan|trugo\ allowance\ benefits—plans|trugo\ allowance\ benefits—package|trugo\ allowance\ benefits—packages|trugo\ allowance\ benefit—plans|trugo\ allowance\ benefit—packages|trugo\ allowance\ benefit\-perk|trugo\ allowance\ benefit\-perks|trugo\ allowance\ benefits\-perk|trugo\ allowance\ benefit\-scheme|trugo\ allowance\ benefit\-schemes|trugo\ allowance\ benefit\-option|trugo\ allowance\ benefit\-options|trugo\ allowance\ benefit\-policy|trugo\ allowance\ benefit\-policies|trugo\ allowance\ benefit\-entitlement|trugo\ allowance\ benefit\-reimbursement|trugo\ allowance\ benefit\-stipend|trugo\ allowance\ benefit\-allowance|a\ trugo\ allowance\ benefit\ plan|a\ trugo\ allowance\ benefit\ plans|a\ trugo\ allowance\ benefit\ package|a\ trugo\ allowance\ benefit\ packages|a\ trugo\ allowance\ benefits\ plan|a\ trugo\ allowance\ benefits\ package|a\ trugo\ allowance\ benefit\ perk|a\ trugo\ allowance\ benefit\ scheme|a\ trugo\ allowance\ benefit\ policy|the\ trugo\ allowance\ benefit\ plan|the\ trugo\ allowance\ benefit\ package|the\ trugo\ allowance\ benefits\ plan|the\ trugo\ allowance\ benefits\ package|the\ trugo\ allowance\ benefit\ perk|the\ trugo\ allowance\ benefit\ scheme|trugo\ allowance\ benefit\ today|trugo\ allowance\ benefits\ today|trugo\ allowance\ benefit\ now|trugo\ allowance\ benefits\ now|trugo\ allowance\ benefit\ plan\ today|trugo\ allowance\ benefit\ program\ today|trugo\ allowance\ benefit\ of\ \$400|trugo\ allowance\ benefits\ of\ \$400|trugo\ allowance\ benefit\ worth\ \$400|trugo\ allowance\ benefits\ worth\ \$400|trugo\ allowance\ benefit\ up\ to\ \$400|trugo\ allowance\ benefits\ up\ to\ \$400|trugo\ allowance\ benefit\ of\ \$600|trugo\ allowance\ benefits\ of\ \$600|trugo\ allowance\ benefit\ worth\ \$600|trugo\ allowance\ benefits\ worth\ \$600|trugo\ allowance\ benefit\ up\ to\ \$600|trugo\ allowance\ benefits\ up\ to\ \$600|trugo\ allowance\ benefit\ of\ \$800|trugo\ allowance\ benefits\ of\ \$800|trugo\ allowance\ benefit\ worth\ \$800|trugo\ allowance\ benefits\ worth\ \$800|trugo\ allowance\ benefit\ up\ to\ \$800|trugo\ allowance\ benefits\ up\ to\ \$800|trugo\ allowance\ benefit\ for\ dads|trugo\ allowance\ benefits\ for\ dads|trugo\ allowance\ benefit\ for\ fathers|trugo\ allowance\ benefits\ for\ fathers|trugo\ allowance\ benefits\ for\ parents|trugo\ allowance\ benefit\ for\ crew|trugo\ allowance\ benefits\ for\ crew|trugo\ allowance\ benefit\ for\ aides|trugo\ allowance\ benefits\ for\ aides|trugo\ allowance\ benefit\ for\ temps|trugo\ allowance\ benefits\ for\ temps|trugo\ allowance\ benefit\ for\ helpers|trugo\ allowance\ benefits\ for\ helpers|trugo\ allowance\ benefit\ for\ apprentices|trugo\ allowance\ benefits\ for\ apprentices|trugo\ allowance\ benefit\ for\ applicants|trugo\ allowance\ benefits\ for\ applicants|trugo\ allowance\ benefit\ for\ candidates|trugo\ allowance\ benefits\ for\ candidates|trugo\ allowance\ benefit\ for\ executives|trugo\ allowance\ benefits\ for\ executives|trugo\ allowance\ benefit\ bonus|trugo\ allowance\ benefits\ bonus|trugo\ allowance\ benefit\ grant|trugo\ allowance\ benefits\ grant|trugo\ allowance\ benefit\ points|trugo\ allowance\ benefits\ points|trugo\ allowance\ benefit\ reward|trugo\ allowance\ benefits\ reward|trugo\ allowance\ benefit\ coverage|trugo\ allowance\ benefits\ coverage|trugo\ allowance\ benefit\ fund|trugo\ allowance\ benefits\ fund|trugo\ allowance\ benefit\ support|trugo\ allowance\ benefits\ support|additional\ trugo\ allowance\ benefit|additional\ trugo\ allowance\ benefits|extra\ trugo\ allowance\ benefit|extra\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ \$400|trugo\ allowance\ benefits\ \$400|trugo\ allowance\ benefit\ \$600|trugo\ allowance\ benefits\ \$600|trugo\ allowance\ benefit\ \$800|trugo\ allowance\ benefits\ \$800|trugo\ allowance\ benefit\ \$900|trugo\ allowance\ benefits\ \$900|trugo\ allowance\ benefit\ of\ \$900|trugo\ allowance\ benefits\ of\ \$900|trugo\ allowance\ benefit\ worth\ \$900|trugo\ allowance\ benefits\ worth\ \$900|trugo\ allowance\ benefit\ up\ to\ \$900|trugo\ allowance\ benefits\ up\ to\ \$900|trugo\ allowance\ benefit\ for\ moms|trugo\ allowance\ benefits\ for\ moms|trugo\ allowance\ benefit\ for\ mothers|trugo\ allowance\ benefits\ for\ mothers|trugo\ allowance\ benefit\ for\ kids|trugo\ allowance\ benefits\ for\ kids|trugo\ allowance\ benefit\ for\ children|trugo\ allowance\ benefits\ for\ children|trugo\ allowance\ benefit\ for\ seniors|trugo\ allowance\ benefits\ for\ seniors|trugo\ allowance\ benefit\ for\ retirees|trugo\ allowance\ benefits\ for\ retirees|trugo\ allowance\ benefit\ for\ veterans|trugo\ allowance\ benefits\ for\ veterans|trugo\ allowance\ benefit\ for\ spouses|trugo\ allowance\ benefits\ for\ spouses|trugo\ allowance\ benefit\ for\ partners|trugo\ allowance\ benefits\ for\ partners|trugo\ allowance\ benefit\ for\ families|trugo\ allowance\ benefits\ for\ families|trugo\ allowance\ benefit\ for\ dependents|trugo\ allowance\ benefits\ for\ dependents|trugo\ allowance\ benefit\ card|trugo\ allowance\ benefits\ card|trugo\ allowance\ benefit\ pass|trugo\ allowance\ benefits\ pass|trugo\ allowance\ benefit\ access|trugo\ allowance\ benefits\ access|trugo\ allowance\ benefit\ entry|trugo\ allowance\ benefits\ entry|trugo\ allowance\ benefit\ \$1000|trugo\ allowance\ benefits\ \$1000|trugo\ allowance\ benefit\ worth\ \$1000|trugo\ allowance\ benefits\ worth\ \$1000|trugo\ allowance\ benefit\ up\ to\ \$1000|trugo\ allowance\ benefits\ up\ to\ \$1000|trugo\ allowance\ benefit\ \$125|trugo\ allowance\ benefits\ \$125|trugo\ allowance\ benefit\ \$175|trugo\ allowance\ benefits\ \$175|trugo\ allowance\ benefit\ for\ grandparents|trugo\ allowance\ benefits\ for\ grandparents|trugo\ allowance\ benefit\ for\ toddlers|trugo\ allowance\ benefits\ for\ toddlers|trugo\ allowance\ benefit\ for\ infants|trugo\ allowance\ benefits\ for\ infants|trugo\ allowance\ benefit\ for\ babies|trugo\ allowance\ benefits\ for\ babies|trugo\ allowance\ benefit\ for\ teens|trugo\ allowance\ benefits\ for\ teens|trugo\ allowance\ benefit\ for\ teenagers|trugo\ allowance\ benefits\ for\ teenagers|trugo\ allowance\ benefit\ for\ adults|trugo\ allowance\ benefits\ for\ adults|trugo\ allowance\ benefit\ for\ women|trugo\ allowance\ benefits\ for\ women|trugo\ allowance\ benefit\ for\ men|trugo\ allowance\ benefits\ for\ men|trugo\ allowance\ benefit\ for\ girls|trugo\ allowance\ benefits\ for\ girls|trugo\ allowance\ benefit\ for\ boys|trugo\ allowance\ benefits\ for\ boys|trugo\ allowance\ benefit\ ticket|trugo\ allowance\ benefits\ ticket|trugo\ allowance\ benefits\ voucher|trugo\ allowance\ benefit\ membership|trugo\ allowance\ benefits\ membership|trugo\ allowance\ benefit\ subscription|trugo\ allowance\ benefits\ subscription|trugo\ allowance\ benefit\ \$1500|trugo\ allowance\ benefits\ \$1500|trugo\ allowance\ benefit\ worth\ \$1500|trugo\ allowance\ benefits\ worth\ \$1500|trugo\ allowance\ benefit\ up\ to\ \$1500|trugo\ allowance\ benefits\ up\ to\ \$1500|trugo\ allowance\ benefit\ \$225|trugo\ allowance\ benefits\ \$225|trugo\ allowance\ benefit\ \$275|trugo\ allowance\ benefits\ \$275|trugo\ allowance\ benefit\ is\ included|trugo\ allowance\ benefits\ are\ included|trugo\ allowance\ benefit\ is\ provided|trugo\ allowance\ benefits\ are\ provided|trugo\ allowance\ benefit\ \-\ included|trugo\ allowance\ benefits\ \-\ included|trugo\ allowance\ benefit\ \-\ provided|trugo\ allowance\ benefits\ \-\ provided|a\ monthly\ trugo\ allowance\ benefit|a\ monthly\ trugo\ allowance\ benefits|the\ monthly\ trugo\ allowance\ benefit|trugo\ allowance\ benefit\ per\ month|trugo\ allowance\ benefits\ per\ month|trugo\ allowance\ benefit\ per\ year|trugo\ allowance\ benefits\ per\ year|trugo\ allowance\ benefit\ \(worth\ \$100\)|trugo\ allowance\ benefits\ \(worth\ \$100\)|trugo\ allowance\ benefit\ \&\ more|trugo\ allowance\ benefits\ \&\ more|trugo\ allowance\ benefit\ from\ day\ one|trugo\ allowance\ benefits\ from\ day\ one|trugo\ allowance\ benefit\ for\ every\ employee|trugo\ allowance\ benefits\ for\ every\ employee|trugo\ allowance\ benefit\ for\ each\ employee|trugo\ allowance\ benefits\ for\ each\ employee|trugo\ allowance\ benefit\ for\ every\ worker|trugo\ allowance\ benefits\ for\ every\ worker|trugo\ allowance\ benefit\ for\ each\ worker|trugo\ allowance\ benefits\ for\ each\ worker|trugo\ allowance\ benefit\ for\ employee|trugo\ allowance\ benefits\ for\ employee|trugo\ allowance\ benefit\ for\ worker|trugo\ allowance\ benefits\ for\ worker|trugo\ allowance\ benefit\ for\ all\ the\ staff|trugo\ allowance\ benefits\ for\ all\ the\ staff|trugo\ allowance\ benefit\ for\ all\ the\ employees|trugo\ allowance\ benefits\ for\ all\ the\ employees|trugo\ allowance\ benefit\ perks|trugo\ allowance\ benefits\ perks|trugo\ allowance\ benefit\ weekly|trugo\ allowance\ benefits\ weekly|trugo\ allowance\ benefit\ \$700|trugo\ allowance\ benefits\ \$700|trugo\ allowance\ benefit\ \$500|trugo\ allowance\ benefits\ \$500|trugo\ allowance\ benefit\ worth\ \$950|trugo\ allowance\ benefits\ worth\ \$950|trugo\ allowance\ benefit\ worth\ \$700|trugo\ allowance\ benefits\ worth\ \$700|trugo\ allowance\ benefit\ up\ to\ \$700|trugo\ allowance\ benefits\ up\ to\ \$700|trugo\ allowance\ benefit\ for\ sons|trugo\ allowance\ benefits\ for\ sons|trugo\ allowance\ benefit\ for\ daughters|trugo\ allowance\ benefits\ for\ daughters|trugo\ allowance\ benefit\ for\ siblings|trugo\ allowance\ benefits\ for\ siblings|trugo\ allowance\ benefit\ for\ brothers|trugo\ allowance\ benefits\ for\ brothers|trugo\ allowance\ benefit\ for\ sisters|trugo\ allowance\ benefits\ for\ sisters|trugo\ allowance\ benefit\ for\ husbands|trugo\ allowance\ benefits\ for\ husbands|trugo\ allowance\ benefit\ for\ wives|trugo\ allowance\ benefits\ for\ wives|trugo\ allowance\ benefit\ for\ grandchildren|trugo\ allowance\ benefits\ for\ grandchildren|trugo\ allowance\ benefit\ for\ nieces|trugo\ allowance\ benefits\ for\ nieces|trugo\ allowance\ benefit\ for\ nephews|trugo\ allowance\ benefits\ for\ nephews|trugo\ allowance\ benefit\ for\ uncles|trugo\ allowance\ benefits\ for\ uncles|trugo\ allowance\ benefit\ for\ aunts|trugo\ allowance\ benefits\ for\ aunts|trugo\ allowance\ benefit\ for\ cousins|trugo\ allowance\ benefits\ for\ cousins|trugo\ allowance\ benefit\ wallet|trugo\ allowance\ benefits\ wallet|trugo\ allowance\ benefit\ gift|trugo\ allowance\ benefits\ gift|trugo\ allowance\ benefit\ coupon|trugo\ allowance\ benefits\ coupon|trugo\ allowance\ benefit\ deal|trugo\ allowance\ benefits\ deal|trugo\ allowance\ benefit\ credit\ card|trugo\ allowance\ benefits\ credit\ card|trugo\ allowance\ benefit\ gift\ card|trugo\ allowance\ benefits\ gift\ card|trugo\ allowance\ benefit\ \$2000|trugo\ allowance\ benefits\ \$2000|trugo\ allowance\ benefit\ worth\ \$2000|trugo\ allowance\ benefits\ worth\ \$2000|trugo\ allowance\ benefit\ up\ to\ \$2000|trugo\ allowance\ benefits\ up\ to\ \$2000|trugo\ allowance\ benefit\ \$325|trugo\ allowance\ benefits\ \$325|trugo\ allowance\ benefit\ \$375|trugo\ allowance\ benefits\ \$375|trugo\ allowance\ benefit…|trugo\ allowance\ benefits…|trugo\ allowance\ benefit\ …|trugo\ allowance\ benefits\ …|trugo\ allowance\ benefit\-|trugo\ allowance\ benefits\-|trugo\ allowance\ benefit\ \-|trugo\ allowance\ benefits\ \-|trugo\ allowance\ benefit–|trugo\ allowance\ benefits–|trugo\ allowance\ benefit—|trugo\ allowance\ benefits—|trugo\ allowance\ benefit\ wallet\ for\ employees|trugo\ allowance\ benefits\ wallet\ for\ employees|trugo\ allowance\ benefit\ wallet\ for\ staff|trugo\ allowance\ benefits\ wallet\ for\ staff|trugo\ allowance\ benefit\ for\ in\-laws|trugo\ allowance\ benefits\ for\ in\-laws|trugo\ allowance\ benefit\ for\ stepchildren|trugo\ allowance\ benefits\ for\ stepchildren|trugo\ allowance\ benefit\ for\ stepkids|trugo\ allowance\ benefits\ for\ stepkids|trugo\ allowance\ benefit\ for\ foster\ children|trugo\ allowance\ benefits\ for\ foster\ children|trugo\ allowance\ benefit\ for\ adopted\ children|trugo\ allowance\ benefits\ for\ adopted\ children|trugo\ allowance\ benefit\ for\ godchildren|trugo\ allowance\ benefits\ for\ godchildren|trugo\ allowance\ benefit\ for\ grandsons|trugo\ allowance\ benefits\ for\ grandsons|trugo\ allowance\ benefit\ for\ granddaughters|trugo\ allowance\ benefits\ for\ granddaughters|trugo\ allowance\ benefit\ for\ great\-grandchildren|trugo\ allowance\ benefits\ for\ great\-grandchildren|trugo\ allowance\ benefit\ for\ parents\-in\-law|trugo\ allowance\ benefits\ for\ parents\-in\-law|trugo\ allowance\ benefit\ for\ mothers\-in\-law|trugo\ allowance\ benefits\ for\ mothers\-in\-law|trugo\ allowance\ benefit\ for\ fathers\-in\-law|trugo\ allowance\ benefits\ for\ fathers\-in\-law|trugo\ allowance\ benefit\ for\ sisters\-in\-law|trugo\ allowance\ benefits\ for\ sisters\-in\-law|trugo\ allowance\ benefit\ for\ brothers\-in\-law|trugo\ allowance\ benefits\ for\ brothers\-in\-law|trugo\ allowance\ benefit\ check|trugo\ allowance\ benefits\ check|trugo\ allowance\ benefit\ payout|trugo\ allowance\ benefits\ payout|trugo\ allowance\ benefit\ app|trugo\ allowance\ benefits\ app|trugo\ allowance\ benefit\ portal|trugo\ allowance\ benefits\ portal|trugo\ allowance\ benefit\ account|trugo\ allowance\ benefits\ account|trugo\ allowance\ benefit\ balance|trugo\ allowance\ benefits\ balance|trugo\ allowance\ benefit\ \$2500|trugo\ allowance\ benefits\ \$2500|trugo\ allowance\ benefit\ worth\ \$2500|trugo\ allowance\ benefits\ worth\ \$2500|trugo\ allowance\ benefit\ up\ to\ \$2500|trugo\ allowance\ benefits\ up\ to\ \$2500|trugo\ allowance\ benefit\ \$100|trugo\ allowance\ benefits\ \$100|trugo\ allowance\ benefit\ \$425|trugo\ allowance\ benefits\ \$425|trugo\ allowance\ benefit\ \$475|trugo\ allowance\ benefits\ \$475|trugo\ allowance\ benefit\ each\ month|trugo\ allowance\ benefits\ each\ month|trugo\ allowance\ benefit\ every\ month|trugo\ allowance\ benefits\ every\ month|trugo\ allowance\ benefit\ each\ year|trugo\ allowance\ benefits\ each\ year|trugo\ allowance\ benefit\ every\ year|trugo\ allowance\ benefits\ every\ year|trugo\ allowance\ benefit\ each\ week|trugo\ allowance\ benefits\ each\ week|trugo\ allowance\ benefit\ every\ week|trugo\ allowance\ benefits\ every\ week|trugo\ allowance\ benefit\ each\ day|trugo\ allowance\ benefits\ each\ day|trugo\ allowance\ benefit\ every\ day|trugo\ allowance\ benefits\ every\ day|trugo\ allowance\ benefit\ per\ week|trugo\ allowance\ benefits\ per\ week|trugo\ allowance\ benefit\ per\ day|trugo\ allowance\ benefits\ per\ day|trugo\ allowance\ benefit;|trugo\ allowance\ benefits;|trugo\ allowance\ benefit,|trugo\ allowance\ benefits,|trugo\ allowance\ benefit\ check\ for\ employees|trugo\ allowance\ benefits\ check\ for\ employees|trugo\ allowance\ benefit\ account\ for\ staff|trugo\ allowance\ benefits\ account\ for\ staff|free\ trugo\ allowance\ benefits\ for\ all\ staff|free\ trugo\ allowance\ benefit\ for\ all\ employees|free\ trugo\ allowance\ benefits\ for\ all\ employees|free\ trugo\ allowance\ benefits\ for\ team|free\ trugo\ allowance\ benefit\ for\ volunteers|free\ trugo\ allowance\ benefits\ for\ volunteers|free\ trugo\ allowance\ benefit\ for\ workers|free\ trugo\ allowance\ benefits\ for\ workers|free\ trugo\ allowance\ benefit\ for\ everyone|free\ trugo\ allowance\ benefits\ for\ everyone|free\ trugo\ allowance\ benefit\ for\ team\ members|free\ trugo\ allowance\ benefits\ for\ team\ members|free\ trugo\ allowance\ benefit\ for\ colleagues|free\ trugo\ allowance\ benefits\ for\ colleagues|includes\ trugo\ allowance\ benefit\ for\ staff|includes\ trugo\ allowance\ benefits\ for\ staff|includes\ trugo\ allowance\ benefit\ for\ employees|includes\ trugo\ allowance\ benefits\ for\ employees|includes\ trugo\ allowance\ benefit\ for\ all\ staff|includes\ trugo\ allowance\ benefits\ for\ all\ staff|includes\ trugo\ allowance\ benefit\ for\ all\ employees|includes\ trugo\ allowance\ benefits\ for\ all\ employees|includes\ trugo\ allowance\ benefit\ for\ team|includes\ trugo\ allowance\ benefits\ for\ team|includes\ trugo\ allowance\ benefit\ for\ volunteers|includes\ trugo\ allowance\ benefits\ for\ volunteers|includes\ trugo\ allowance\ benefit\ for\ workers|includes\ trugo\ allowance\ benefits\ for\ workers|includes\ trugo\ allowance\ benefit\ for\ everyone|includes\ trugo\ allowance\ benefits\ for\ everyone|includes\ trugo\ allowance\ benefit\ for\ team\ members|includes\ trugo\ allowance\ benefits\ for\ team\ members|includes\ trugo\ allowance\ benefit\ for\ colleagues|includes\ trugo\ allowance\ benefits\ for\ colleagues|with\ trugo\ allowance\ benefit\ for\ staff|with\ trugo\ allowance\ benefits\ for\ staff|with\ trugo\ allowance\ benefit\ for\ employees|with\ trugo\ allowance\ benefits\ for\ employees|with\ trugo\ allowance\ benefit\ for\ all\ staff|with\ trugo\ allowance\ benefits\ for\ all\ staff|with\ trugo\ allowance\ benefit\ for\ all\ employees|with\ trugo\ allowance\ benefits\ for\ all\ employees|with\ trugo\ allowance\ benefit\ for\ team|with\ trugo\ allowance\ benefits\ for\ team|with\ trugo\ allowance\ benefit\ for\ volunteers|with\ trugo\ allowance\ benefits\ for\ volunteers|with\ trugo\ allowance\ benefit\ for\ workers|with\ trugo\ allowance\ benefits\ for\ workers|with\ trugo\ allowance\ benefit\ for\ everyone|with\ trugo\ allowance\ benefits\ for\ everyone|with\ trugo\ allowance\ benefit\ for\ team\ members|with\ trugo\ allowance\ benefits\ for\ team\ members|with\ trugo\ allowance\ benefit\ for\ colleagues|with\ trugo\ allowance\ benefits\ for\ colleagues|our\ trugo\ allowance\ benefits\ for\ employees|our\ trugo\ allowance\ benefit\ for\ all\ staff|our\ trugo\ allowance\ benefits\ for\ all\ staff|our\ trugo\ allowance\ benefit\ for\ all\ employees|our\ trugo\ allowance\ benefits\ for\ all\ employees|our\ trugo\ allowance\ benefits\ for\ team|our\ trugo\ allowance\ benefit\ for\ volunteers|our\ trugo\ allowance\ benefits\ for\ volunteers|our\ trugo\ allowance\ benefit\ for\ workers|our\ trugo\ allowance\ benefits\ for\ workers|our\ trugo\ allowance\ benefit\ for\ everyone|our\ trugo\ allowance\ benefits\ for\ everyone|our\ trugo\ allowance\ benefit\ for\ team\ members|our\ trugo\ allowance\ benefits\ for\ team\ members|our\ trugo\ allowance\ benefit\ for\ colleagues|our\ trugo\ allowance\ benefits\ for\ colleagues|your\ trugo\ allowance\ benefits\ for\ staff|your\ trugo\ allowance\ benefit\ for\ employees|your\ trugo\ allowance\ benefits\ for\ employees|your\ trugo\ allowance\ benefit\ for\ all\ staff|your\ trugo\ allowance\ benefits\ for\ all\ staff|your\ trugo\ allowance\ benefit\ for\ all\ employees|your\ trugo\ allowance\ benefits\ for\ all\ employees|your\ trugo\ allowance\ benefit\ for\ team|your\ trugo\ allowance\ benefits\ for\ team|your\ trugo\ allowance\ benefit\ for\ volunteers|your\ trugo\ allowance\ benefits\ for\ volunteers|your\ trugo\ allowance\ benefit\ for\ workers|your\ trugo\ allowance\ benefits\ for\ workers|your\ trugo\ allowance\ benefit\ for\ everyone|your\ trugo\ allowance\ benefits\ for\ everyone|your\ trugo\ allowance\ benefit\ for\ team\ members|your\ trugo\ allowance\ benefits\ for\ team\ members|your\ trugo\ allowance\ benefit\ for\ colleagues|your\ trugo\ allowance\ benefits\ for\ colleagues|trugo\ allowance\ benefit\ for\ widows|trugo\ allowance\ benefits\ for\ widows|trugo\ allowance\ benefit\ for\ widowers|trugo\ allowance\ benefits\ for\ widowers|trugo\ allowance\ benefit\ for\ orphans|trugo\ allowance\ benefits\ for\ orphans|trugo\ allowance\ benefit\ for\ foster\ parents|trugo\ allowance\ benefits\ for\ foster\ parents|trugo\ allowance\ benefit\ for\ single\ parents|trugo\ allowance\ benefits\ for\ single\ parents|trugo\ allowance\ benefit\ for\ new\ parents|trugo\ allowance\ benefits\ for\ new\ parents|trugo\ allowance\ benefit\ for\ expecting\ mothers|trugo\ allowance\ benefits\ for\ expecting\ mothers|trugo\ allowance\ benefit\ for\ pregnant\ women|trugo\ allowance\ benefits\ for\ pregnant\ women|trugo\ allowance\ benefit\ helpline|trugo\ allowance\ benefits\ helpline|trugo\ allowance\ benefit\ hotline|trugo\ allowance\ benefits\ hotline|trugo\ allowance\ benefit\ center|trugo\ allowance\ benefits\ center|trugo\ allowance\ benefit\ centre|trugo\ allowance\ benefits\ centre|trugo\ allowance\ benefit\ office|trugo\ allowance\ benefits\ office|trugo\ allowance\ benefit\ desk|trugo\ allowance\ benefits\ desk|trugo\ allowance\ benefit\ line|trugo\ allowance\ benefits\ line|trugo\ allowance\ benefit\ \$3000|trugo\ allowance\ benefits\ \$3000|trugo\ allowance\ benefit\ worth\ \$3000|trugo\ allowance\ benefits\ worth\ \$3000|trugo\ allowance\ benefit\ up\ to\ \$3000|trugo\ allowance\ benefits\ up\ to\ \$3000|trugo\ allowance\ benefit\ \$525|trugo\ allowance\ benefits\ \$525|trugo\ allowance\ benefit\ \$575|trugo\ allowance\ benefits\ \$575|trugo\ allowance\ benefit\ twice\ a\ month|trugo\ allowance\ benefits\ twice\ a\ month|trugo\ allowance\ benefit\ twice\ a\ year|trugo\ allowance\ benefits\ twice\ a\ year|trugo\ allowance\ benefit\ once\ a\ month|trugo\ allowance\ benefits\ once\ a\ month|trugo\ allowance\ benefit\ once\ a\ year|trugo\ allowance\ benefits\ once\ a\ year|trugo\ allowance\ benefit\.\.|trugo\ allowance\ benefits\.\.|free\ trugo\-allowance\ benefit|free\ trugo\-allowance\ benefits|includes\ trugo\-allowance\ benefit|includes\ trugo\-allowance\ benefits|with\ trugo\-allowance\ benefit|with\ trugo\-allowance\ benefits|our\ trugo\-allowance\ benefit|our\ trugo\-allowance\ benefits|your\ trugo\-allowance\ benefit|your\ trugo\-allowance\ benefits|a\ trugo\-allowance\ benefits|the\ trugo\-allowance\ benefit|monthly\ trugo\-allowance\ benefit|monthly\ trugo\-allowance\ benefits|annual\ trugo\-allowance\ benefit|annual\ trugo\-allowance\ benefits|generous\ trugo\-allowance\ benefit|generous\ trugo\-allowance\ benefits|paid\ trugo\-allowance\ benefit|paid\ trugo\-allowance\ benefits|trugo\-allowance\ benefits\ for\ employees|trugo\-allowance\ benefits\ for\ all\ staff|trugo\-allowance\ benefits\ for\ all\ employees|trugo\-allowance\ benefits\ for\ team|trugo\-allowance\ benefit\ for\ volunteers|trugo\-allowance\ benefits\ for\ volunteers|trugo\-allowance\ benefit\ for\ workers|trugo\-allowance\ benefits\ for\ workers|trugo\-allowance\ benefit\ for\ everyone|trugo\-allowance\ benefits\ for\ everyone|trugo\-allowance\ benefit\ for\ team\ members|trugo\-allowance\ benefits\ for\ team\ members|trugo\-allowance\ benefit\ for\ colleagues|trugo\-allowance\ benefits\ for\ colleagues|trugo\-allowance\ benefit\ for\ contractors|trugo\-allowance\ benefits\ for\ contractors|trugo\-allowance\ benefit\ for\ interns|trugo\-allowance\ benefits\ for\ interns|trugo\-allowance\ benefit\ package|trugo\-allowance\ benefits\ package|trugo\-allowance\ benefit\ scheme|trugo\-allowance\ benefits\ scheme|trugo\-allowance\ benefit\ policy|trugo\-allowance\ benefits\ policy|trugo\-allowance\ benefit\ perk|trugo\-allowance\ benefits\ perk|trugo\-allowance\ benefit\ options|trugo\-allowance\ benefits\ options|trugo\ allowance\ benefit\ \$3500|trugo\ allowance\ benefits\ \$3500|trugo\ allowance\ benefit\ worth\ \$3500|trugo\ allowance\ benefits\ worth\ \$3500|trugo\ allowance\ benefit\ up\ to\ \$3500|trugo\ allowance\ benefits\ up\ to\ \$3500|trugo\ allowance\ benefit\ \$625|trugo\ allowance\ benefits\ \$625|trugo\ allowance\ benefit\ \$675|trugo\ allowance\ benefits\ \$675|trugo\ allowance\ benefit\ for\ stepparents|trugo\ allowance\ benefits\ for\ stepparents|trugo\ allowance\ benefit\ for\ stepmothers|trugo\ allowance\ benefits\ for\ stepmothers|trugo\ allowance\ benefit\ for\ stepfathers|trugo\ allowance\ benefits\ for\ stepfathers|trugo\ allowance\ benefit\ for\ godparents|trugo\ allowance\ benefits\ for\ godparents|trugo\ allowance\ benefit\ for\ godmothers|trugo\ allowance\ benefits\ for\ godmothers|trugo\ allowance\ benefit\ for\ godfathers|trugo\ allowance\ benefits\ for\ godfathers|trugo\ allowance\ benefit\ for\ boyfriends|trugo\ allowance\ benefits\ for\ boyfriends|trugo\ allowance\ benefit\ for\ girlfriends|trugo\ allowance\ benefits\ for\ girlfriends|trugo\ allowance\ benefit\ marketplace|trugo\ allowance\ benefits\ marketplace|trugo\ allowance\ benefit\ store|trugo\ allowance\ benefits\ store|trugo\ allowance\ benefit\ shop|trugo\ allowance\ benefits\ shop|trugo\ allowance\ benefit\ catalog|trugo\ allowance\ benefits\ catalog|trugo\ allowance\ benefit\ catalogue|trugo\ allowance\ benefits\ catalogue|trugo\ allowance\ benefit\ directory|trugo\ allowance\ benefits\ directory|trugo\ allowance\ benefit\ guide|trugo\ allowance\ benefits\ guide|trugo\ allowance\ benefit\ handbook|trugo\ allowance\ benefits\ handbook|trugo\ allowance\ benefit\ every\ other\ month|trugo\ allowance\ benefits\ every\ other\ month|trugo\ allowance\ benefit\ every\ other\ year|trugo\ allowance\ benefits\ every\ other\ year|trugo\ allowance\ benefit\ every\ other\ week|trugo\ allowance\ benefits\ every\ other\ week|trugo\ allowance\ benefit\ twice\ weekly|trugo\ allowance\ benefits\ twice\ weekly|trugo\ allowance\ benefit\ twice\ monthly|trugo\ allowance\ benefits\ twice\ monthly|trugo\ allowance\ benefit\ twice\ yearly|trugo\ allowance\ benefits\ twice\ yearly|trugo\ allowance\ benefit\ once\ weekly|trugo\ allowance\ benefits\ once\ weekly|trugo\ allowance\ benefits\.\.\.|"trugo\ allowance\ benefit"|"trugo\ allowance\ benefits"|'trugo\ allowance\ benefit'|'trugo\ allowance\ benefits'|“trugo\ allowance\ benefit”|“trugo\ allowance\ benefits”|‘trugo\ allowance\ benefit’|‘trugo\ allowance\ benefits’|\[trugo\ allowance\ benefit\]|\[trugo\ allowance\ benefits\]|\{trugo\ allowance\ benefit\}|\{trugo\ allowance\ benefits\}|«trugo\ allowance\ benefit»|«trugo\ allowance\ benefits»|\(trugo\ allowance\ benefit|\(trugo\ allowance\ benefits|\[trugo\ allowance\ benefit|\[trugo\ allowance\ benefits|trugo​\ allowance\ benefit|trugo​\ allowance\ benefits|trugo\ allowance\ bene​fit|trugo\ allowance\ bene​fits|trugo‌\ allowance\ benefit|trugo‌\ allowance\ benefits|trugo\ allowance\ bene‌fit|trugo\ allowance\ bene‌fits|trugo‍\ allowance\ benefit|trugo‍\ allowance\ benefits|trugo\ allowance\ bene‍fit|trugo\ allowance\ bene‍fits|trugo­\ allowance\ benefit|trugo­\ allowance\ benefits|trugo\ allowance\ bene­fit|trugo\ allowance\ bene­fits|trugo⁠\ allowance\ benefit|trugo⁠\ allowance\ benefits|trugo\ allowance\ bene⁠fit|trugo\ allowance\ bene⁠fits|trugo﻿\ allowance\ benefit|trugo﻿\ allowance\ benefits|trugo\ allowance\ bene﻿fit|trugo\ allowance\ bene﻿fits|trugo\ allowance\ benefit\ \&\ perks|trugo\ allowance\ benefits\ \&\ perks|trugo\ allowance\ benefit\ \+\ perks|trugo\ allowance\ benefits\ \+\ perks|trugo\ allowance\ benefit\ \&\ benefits|trugo\ allowance\ benefits\ \&\ benefits|trugo\ allowance\ benefit\ \+\ benefits|trugo\ allowance\ benefits\ \+\ benefits|trugo\ allowance\ benefit\ \&\ extras|trugo\ allowance\ benefits\ \&\ extras|trugo\ allowance\ benefit\ \+\ extras|trugo\ allowance\ benefits\ \+\ extras|plus\ trugo\ allowance\ benefit|plus\ trugo\ allowance\ benefits|plus\ trugo\ allowance\ benefit\ program|plus\ trugo\ allowance\ benefits\ program|also\ trugo\ allowance\ benefit|also\ trugo\ allowance\ benefits|also\ trugo\ allowance\ benefit\ program|also\ trugo\ allowance\ benefits\ program|our\ trugo\ allowance\ benefit\ scheme|our\ trugo\ allowance\ benefits\ scheme|our\ trugo\ allowance\ benefit\ perk|our\ trugo\ allowance\ benefits\ perk|your\ trugo\ allowance\ benefits\ program|your\ trugo\ allowance\ benefits\ plan|your\ trugo\ allowance\ benefit\ package|your\ trugo\ allowance\ benefits\ package|your\ trugo\ allowance\ benefit\ scheme|your\ trugo\ allowance\ benefits\ scheme|your\ trugo\ allowance\ benefit\ perk|your\ trugo\ allowance\ benefits\ perk|the\ trugo\ allowance\ benefits\ program|the\ trugo\ allowance\ benefits\ scheme|the\ trugo\ allowance\ benefits\ perk|a\ trugo\ allowance\ benefits\ scheme|a\ trugo\ allowance\ benefits\ perk|free\ trugo\ allowance\ benefit\ package|free\ trugo\ allowance\ benefits\ package|free\ trugo\ allowance\ benefit\ scheme|free\ trugo\ allowance\ benefits\ scheme|free\ trugo\ allowance\ benefit\ perk|free\ trugo\ allowance\ benefits\ perk|staff\ trugo\ allowance\ benefits\ program|staff\ trugo\ allowance\ benefit\ plan|staff\ trugo\ allowance\ benefits\ plan|staff\ trugo\ allowance\ benefit\ package|staff\ trugo\ allowance\ benefits\ package|staff\ trugo\ allowance\ benefit\ scheme|staff\ trugo\ allowance\ benefits\ scheme|staff\ trugo\ allowance\ benefit\ perk|staff\ trugo\ allowance\ benefits\ perk|employee\ trugo\ allowance\ benefits\ plan|employee\ trugo\ allowance\ benefit\ package|employee\ trugo\ allowance\ benefits\ package|employee\ trugo\ allowance\ benefit\ scheme|employee\ trugo\ allowance\ benefits\ scheme|employee\ trugo\ allowance\ benefit\ perk|employee\ trugo\ allowance\ benefits\ perk|monthly\ trugo\ allowance\ benefit\ scheme|monthly\ trugo\ allowance\ benefits\ scheme|monthly\ trugo\ allowance\ benefit\ perk|monthly\ trugo\ allowance\ benefits\ perk|annual\ trugo\ allowance\ benefits\ program|annual\ trugo\ allowance\ benefits\ plan|annual\ trugo\ allowance\ benefits\ package|annual\ trugo\ allowance\ benefit\ scheme|annual\ trugo\ allowance\ benefits\ scheme|annual\ trugo\ allowance\ benefit\ perk|annual\ trugo\ allowance\ benefits\ perk|generous\ trugo\ allowance\ benefits\ plan|generous\ trugo\ allowance\ benefits\ package|generous\ trugo\ allowance\ benefit\ scheme|generous\ trugo\ allowance\ benefits\ scheme|generous\ trugo\ allowance\ benefit\ perk|generous\ trugo\ allowance\ benefits\ perk|paid\ trugo\ allowance\ benefit\ program|paid\ trugo\ allowance\ benefits\ program|paid\ trugo\ allowance\ benefit\ plan|paid\ trugo\ allowance\ benefits\ plan|paid\ trugo\ allowance\ benefit\ package|paid\ trugo\ allowance\ benefits\ package|paid\ trugo\ allowance\ benefit\ scheme|paid\ trugo\ allowance\ benefits\ scheme|paid\ trugo\ allowance\ benefit\ perk|paid\ trugo\ allowance\ benefits\ perk|includes\ trugo\ allowance\ benefits\ program|includes\ trugo\ allowance\ benefit\ plan|includes\ trugo\ allowance\ benefits\ plan|includes\ trugo\ allowance\ benefit\ package|includes\ trugo\ allowance\ benefits\ package|includes\ trugo\ allowance\ benefit\ scheme|includes\ trugo\ allowance\ benefits\ scheme|includes\ trugo\ allowance\ benefit\ perk|includes\ trugo\ allowance\ benefits\ perk|with\ trugo\ allowance\ benefit\ program|with\ trugo\ allowance\ benefits\ program|with\ trugo\ allowance\ benefit\ plan|with\ trugo\ allowance\ benefits\ plan|with\ trugo\ allowance\ benefit\ package|with\ trugo\ allowance\ benefits\ package|with\ trugo\ allowance\ benefit\ scheme|with\ trugo\ allowance\ benefits\ scheme|with\ trugo\ allowance\ benefit\ perk|with\ trugo\ allowance\ benefits\ perk|trugo\ allowance\ benefit\ for\ fiances|trugo\ allowance\ benefits\ for\ fiances|trugo\ allowance\ benefit\ for\ fiancees|trugo\ allowance\ benefits\ for\ fiancees|trugo\ allowance\ benefit\ for\ roommates|trugo\ allowance\ benefits\ for\ roommates|trugo\ allowance\ benefit\ for\ housemates|trugo\ allowance\ benefits\ for\ housemates|trugo\ allowance\ benefit\ for\ neighbors|trugo\ allowance\ benefits\ for\ neighbors|trugo\ allowance\ benefit\ for\ neighbours|trugo\ allowance\ benefits\ for\ neighbours|trugo\ allowance\ benefit\ for\ guests|trugo\ allowance\ benefits\ for\ guests|trugo\ allowance\ benefit\ for\ visitors|trugo\ allowance\ benefits\ for\ visitors|trugo\ allowance\ benefit\ lounge|trugo\ allowance\ benefits\ lounge|trugo\ allowance\ benefit\ room|trugo\ allowance\ benefits\ room|trugo\ allowance\ benefit\ space|trugo\ allowance\ benefits\ space|trugo\ allowance\ benefit\ area|trugo\ allowance\ benefits\ area|trugo\ allowance\ benefit\ zone|trugo\ allowance\ benefits\ zone|trugo\ allowance\ benefit\ corner|trugo\ allowance\ benefits\ corner|trugo\ allowance\ benefit\ hub|trugo\ allowance\ benefits\ hub|trugo\ allowance\ benefit\ club|trugo\ allowance\ benefits\ club|trugo\ allowance\ benefit\ \$4000|trugo\ allowance\ benefits\ \$4000|trugo\ allowance\ benefit\ worth\ \$4000|trugo\ allowance\ benefits\ worth\ \$4000|trugo\ allowance\ benefit\ up\ to\ \$4000|trugo\ allowance\ benefits\ up\ to\ \$4000|trugo\ allowance\ benefit\ \$725|trugo\ allowance\ benefits\ \$725|trugo\ allowance\ benefit\ \$775|trugo\ allowance\ benefits\ \$775|trugo\ allowance\ benefit\ every\ fortnight|trugo\ allowance\ benefits\ every\ fortnight|trugo\ allowance\ benefit\ fortnightly|trugo\ allowance\ benefits\ fortnightly|trugo\ allowance\ benefit\ biweekly|trugo\ allowance\ benefits\ biweekly|trugo\ allowance\ benefit\ every\ two\ weeks|trugo\ allowance\ benefits\ every\ two\ weeks|trugo\ allowance\ benefit\ every\ two\ months|trugo\ allowance\ benefits\ every\ two\ months|trugo\ allowance\ benefit\~|trugo\ allowance\ benefits\~|trugo\ allowance\ benefit\*|trugo\ allowance\ benefits\*|trugo\ allowance\ benefit\ for\ landlords|trugo\ allowance\ benefits\ for\ landlords|trugo\ allowance\ benefit\ for\ landladies|trugo\ allowance\ benefits\ for\ landladies|trugo\ allowance\ benefit\ for\ tenants|trugo\ allowance\ benefits\ for\ tenants|trugo\ allowance\ benefit\ for\ renters|trugo\ allowance\ benefits\ for\ renters|trugo\ allowance\ benefit\ for\ homeowners|trugo\ allowance\ benefits\ for\ homeowners|trugo\ allowance\ benefit\ for\ residents|trugo\ allowance\ benefits\ for\ residents|trugo\ allowance\ benefit\ for\ occupants|trugo\ allowance\ benefits\ for\ occupants|trugo\ allowance\ benefit\ for\ dwellers|trugo\ allowance\ benefits\ for\ dwellers|trugo\ allowance\ benefit\ for\ lodgers|trugo\ allowance\ benefits\ for\ lodgers|trugo\ allowance\ benefit\ for\ boarders|trugo\ allowance\ benefits\ for\ boarders|trugo\ allowance\ benefit\ arena|trugo\ allowance\ benefits\ arena|trugo\ allowance\ benefit\ stadium|trugo\ allowance\ benefits\ stadium|trugo\ allowance\ benefit\ venue|trugo\ allowance\ benefits\ venue|trugo\ allowance\ benefit\ campus|trugo\ allowance\ benefits\ campus|trugo\ allowance\ benefit\ facility|trugo\ allowance\ benefits\ facility|trugo\ allowance\ benefit\ complex|trugo\ allowance\ benefits\ complex|trugo\ allowance\ benefit\ pavilion|trugo\ allowance\ benefits\ pavilion|trugo\ allowance\ benefit\ terrace|trugo\ allowance\ benefits\ terrace|trugo\ allowance\ benefit\ balcony|trugo\ allowance\ benefits\ balcony|trugo\ allowance\ benefit\ deck|trugo\ allowance\ benefits\ deck|trugo\ allowance\ benefit\ patio|trugo\ allowance\ benefits\ patio|trugo\ allowance\ benefit\ \$4500|trugo\ allowance\ benefits\ \$4500|trugo\ allowance\ benefit\ worth\ \$4500|trugo\ allowance\ benefits\ worth\ \$4500|trugo\ allowance\ benefit\ up\ to\ \$4500|trugo\ allowance\ benefits\ up\ to\ \$4500|trugo\ allowance\ benefit\ \$825|trugo\ allowance\ benefits\ \$825|trugo\ allowance\ benefit\ \$875|trugo\ allowance\ benefits\ \$875|trugo\ allowance\ benefit\ each\ quarter|trugo\ allowance\ benefits\ each\ quarter|trugo\ allowance\ benefit\ per\ quarter|trugo\ allowance\ benefits\ per\ quarter|trugo\ allowance\ benefit\ every\ semester|trugo\ allowance\ benefits\ every\ semester|trugo\ allowance\ benefit\ each\ semester|trugo\ allowance\ benefits\ each\ semester|trugo\ allowance\ benefit\ per\ semester|trugo\ allowance\ benefits\ per\ semester|trugo\ allowance\ benefit\ every\ trimester|trugo\ allowance\ benefits\ every\ trimester|trugo\ allowance\ benefit\^|trugo\ allowance\ benefits\^|trugo\ allowance\ benefit\#|trugo\ allowance\ benefits\#|trugo\ allowance\ benefit@|trugo\ allowance\ benefits@|•trugo\ allowance\ benefit|•trugo\ allowance\ benefits|\*\ trugo\ allowance\ benefit|\*\ trugo\ allowance\ benefits|>\ trugo\ allowance\ benefit|>\ trugo\ allowance\ benefits|—\ trugo\ allowance\ benefit|—\ trugo\ allowance\ benefits|–\ trugo\ allowance\ benefit|–\ trugo\ allowance\ benefits|enjoy\ trugo\ allowance\ benefit|enjoy\ trugo\ allowance\ benefits|enjoy\ trugo\ allowance\ benefit\ program|enjoy\ trugo\ allowance\ benefits\ program|get\ trugo\ allowance\ benefit|get\ trugo\ allowance\ benefits|get\ trugo\ allowance\ benefit\ program|get\ trugo\ allowance\ benefits\ program|receive\ trugo\ allowance\ benefit|receive\ trugo\ allowance\ benefits|receive\ trugo\ allowance\ benefit\ program|receive\ trugo\ allowance\ benefits\ program|offering\ trugo\ allowance\ benefit|offering\ trugo\ allowance\ benefits|offering\ trugo\ allowance\ benefit\ program|offering\ trugo\ allowance\ benefits\ program|providing\ trugo\ allowance\ benefit|providing\ trugo\ allowance\ benefits|providing\ trugo\ allowance\ benefit\ program|providing\ trugo\ allowance\ benefits\ program|featuring\ trugo\ allowance\ benefit|featuring\ trugo\ allowance\ benefits|featuring\ trugo\ allowance\ benefit\ program|featuring\ trugo\ allowance\ benefits\ program|trugo\ allowance\ benefit\ \&\ rewards|trugo\ allowance\ benefits\ \&\ rewards|trugo\ allowance\ benefit\ \+\ rewards|trugo\ allowance\ benefits\ \+\ rewards|trugo\ allowance\ benefit\ \&\ savings|trugo\ allowance\ benefits\ \&\ savings|trugo\ allowance\ benefit\ \+\ savings|trugo\ allowance\ benefits\ \+\ savings|trugo\ allowance\ benefit\ \&\ discounts|trugo\ allowance\ benefits\ \&\ discounts|trugo\ allowance\ benefit\ \+\ discounts|trugo\ allowance\ benefits\ \+\ discounts|‹trugo\ allowance\ benefit›|‹trugo\ allowance\ benefits›|„trugo\ allowance\ benefit“|„trugo\ allowance\ benefits“|〈trugo\ allowance\ benefit〉|〈trugo\ allowance\ benefits〉|​trugo\ allowance\ benefit|​trugo\ allowance\ benefits|trugo\ allowance\ benefit​|trugo\ allowance\ benefits​|⁠trugo\ allowance\ benefit|⁠trugo\ allowance\ benefits|trugo\ allowance\ benefit⁠|trugo\ allowance\ benefits⁠|﻿trugo\ allowance\ benefit|﻿trugo\ allowance\ benefits|trugo\ allowance\ benefit﻿|trugo\ allowance\ benefits﻿|great\ trugo\ allowance\ benefit|great\ trugo\ allowance\ benefits|great\ trugo\ allowance\ benefit\ program|discounted\ trugo\ allowance\ benefit|discounted\ trugo\ allowance\ benefits|discounted\ trugo\ allowance\ benefit\ program|employer\-paid\ trugo\ allowance\ benefit|employer\-paid\ trugo\ allowance\ benefits|employer\-paid\ trugo\ allowance\ benefit\ program|company\-paid\ trugo\ allowance\ benefit|company\-paid\ trugo\ allowance\ benefits|company\-paid\ trugo\ allowance\ benefit\ program|exclusive\ trugo\ allowance\ benefit|exclusive\ trugo\ allowance\ benefits|exclusive\ trugo\ allowance\ benefit\ program|premium\ trugo\ allowance\ benefit|premium\ trugo\ allowance\ benefits|premium\ trugo\ allowance\ benefit\ program|trugo\ allowance\ benefit\ after\ probation|trugo\ allowance\ benefits\ after\ probation|trugo\ allowance\ benefit\ for\ part\-time\ employees|trugo\ allowance\ benefits\ for\ part\-time\ employees|trugo\ allowance\ benefit\ for\ full\-time\ employees|trugo\ allowance\ benefits\ for\ full\-time\ employees|trugo\ allowance\ benefit\?\?|trugo\ allowance\ benefits\?\?|trugo\ allowance\ benefits!\?|trugo\ allowance\ benefit\ for\ customers|trugo\ allowance\ benefits\ for\ customers|trugo\ allowance\ benefit\ for\ clients|trugo\ allowance\ benefits\ for\ clients|trugo\ allowance\ benefits\ for\ members|trugo\ allowance\ benefit\ for\ subscribers|trugo\ allowance\ benefits\ for\ subscribers|trugo\ allowance\ benefit\ for\ patrons|trugo\ allowance\ benefits\ for\ patrons|trugo\ allowance\ benefit\ for\ shoppers|trugo\ allowance\ benefits\ for\ shoppers|trugo\ allowance\ benefit\ for\ buyers|trugo\ allowance\ benefits\ for\ buyers|trugo\ allowance\ benefit\ for\ users|trugo\ allowance\ benefits\ for\ users|trugo\ allowance\ benefit\ studio|trugo\ allowance\ benefits\ studio|trugo\ allowance\ benefit\ gymnasium|trugo\ allowance\ benefits\ gymnasium|trugo\ allowance\ benefit\ courtyard|trugo\ allowance\ benefits\ courtyard|trugo\ allowance\ benefit\ garden|trugo\ allowance\ benefits\ garden|trugo\ allowance\ benefit\ rooftop|trugo\ allowance\ benefits\ rooftop|trugo\ allowance\ benefit\ clubhouse|trugo\ allowance\ benefits\ clubhouse|trugo\ allowance\ benefit\ lodge|trugo\ allowance\ benefits\ lodge|trugo\ allowance\ benefit\ resort|trugo\ allowance\ benefits\ resort|trugo\ allowance\ benefit\ \$5000|trugo\ allowance\ benefits\ \$5000|trugo\ allowance\ benefit\ worth\ \$5000|trugo\ allowance\ benefits\ worth\ \$5000|trugo\ allowance\ benefit\ up\ to\ \$5000|trugo\ allowance\ benefits\ up\ to\ \$5000|trugo\ allowance\ benefit\ \$925|trugo\ allowance\ benefits\ \$925|trugo\ allowance\ benefit\ \$975|trugo\ allowance\ benefits\ \$975|trugo\ allowance\ benefit\ per\ annum|trugo\ allowance\ benefits\ per\ annum|trugo\ allowance\ benefit\ each\ trimester|trugo\ allowance\ benefits\ each\ trimester|trugo\ allowance\ benefit\ per\ trimester|trugo\ allowance\ benefits\ per\ trimester|trugo\ allowance\ benefit\ every\ academic\ year|trugo\ allowance\ benefits\ every\ academic\ year|trugo\ allowance\ benefit\ each\ academic\ year|trugo\ allowance\ benefits\ each\ academic\ year|claim\ trugo\ allowance\ benefit|claim\ trugo\ allowance\ benefits|redeem\ trugo\ allowance\ benefit|redeem\ trugo\ allowance\ benefits|unlock\ trugo\ allowance\ benefit|unlock\ trugo\ allowance\ benefits|access\ trugo\ allowance\ benefit|access\ trugo\ allowance\ benefits|explore\ trugo\ allowance\ benefit|explore\ trugo\ allowance\ benefits|discover\ trugo\ allowance\ benefit|discover\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ \&\ bonuses|trugo\ allowance\ benefits\ \&\ bonuses|trugo\ allowance\ benefit\ \+\ bonuses|trugo\ allowance\ benefits\ \+\ bonuses|trugo\ allowance\ benefit\ \&\ offers|trugo\ allowance\ benefits\ \&\ offers|trugo\ allowance\ benefit\ \+\ offers|trugo\ allowance\ benefits\ \+\ offers|trugo\ allowance\ benefit\ \&\ deals|trugo\ allowance\ benefits\ \&\ deals|trugo\ allowance\ benefit\ \+\ deals|trugo\ allowance\ benefits\ \+\ deals|《trugo\ allowance\ benefit》|《trugo\ allowance\ benefits》|「trugo\ allowance\ benefit」|「trugo\ allowance\ benefits」|【trugo\ allowance\ benefit】|【trugo\ allowance\ benefits】|trugo\ allowance\ benefit%|trugo\ allowance\ benefits%|amazing\ trugo\ allowance\ benefit|amazing\ trugo\ allowance\ benefits|amazing\ trugo\ allowance\ benefit\ program|wonderful\ trugo\ allowance\ benefit|wonderful\ trugo\ allowance\ benefits|wonderful\ trugo\ allowance\ benefit\ program|outstanding\ trugo\ allowance\ benefit|outstanding\ trugo\ allowance\ benefits|outstanding\ trugo\ allowance\ benefit\ program|exceptional\ trugo\ allowance\ benefit|exceptional\ trugo\ allowance\ benefits|exceptional\ trugo\ allowance\ benefit\ program|special\ trugo\ allowance\ benefit|special\ trugo\ allowance\ benefits|special\ trugo\ allowance\ benefit\ program|unique\ trugo\ allowance\ benefit|unique\ trugo\ allowance\ benefits|unique\ trugo\ allowance\ benefit\ program|\$200\ trugo\ allowance\ benefit|\$200\ trugo\ allowance\ benefits|\$500\ trugo\ allowance\ benefit|\$500\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ up\ to\ \$500|trugo\ allowance\ benefits\ up\ to\ \$500|trugo\ allowance\ benefit\ on\ fridays|trugo\ allowance\ benefits\ on\ fridays|trugo\ allowance\ benefit\ on\ weekends|trugo\ allowance\ benefits\ on\ weekends|trugo\ allowance\ benefit\ every\ friday|trugo\ allowance\ benefit\ each\ friday|trugo\ allowance\ benefit\ for\ athletes|trugo\ allowance\ benefits\ for\ athletes|trugo\ allowance\ benefit\ for\ players|trugo\ allowance\ benefits\ for\ players|trugo\ allowance\ benefit\ for\ coaches|trugo\ allowance\ benefits\ for\ coaches|trugo\ allowance\ benefit\ for\ referees|trugo\ allowance\ benefits\ for\ referees|trugo\ allowance\ benefit\ for\ spectators|trugo\ allowance\ benefits\ for\ spectators|trugo\ allowance\ benefit\ for\ fans|trugo\ allowance\ benefits\ for\ fans|trugo\ allowance\ benefit\ for\ supporters|trugo\ allowance\ benefits\ for\ supporters|trugo\ allowance\ benefit\ field|trugo\ allowance\ benefits\ field|trugo\ allowance\ benefit\ court|trugo\ allowance\ benefits\ court|trugo\ allowance\ benefit\ pitch|trugo\ allowance\ benefits\ pitch|trugo\ allowance\ benefit\ rink|trugo\ allowance\ benefits\ rink|trugo\ allowance\ benefit\ pool|trugo\ allowance\ benefits\ pool|trugo\ allowance\ benefit\ track|trugo\ allowance\ benefits\ track|trugo\ allowance\ benefit\ trail|trugo\ allowance\ benefits\ trail|trugo\ allowance\ benefit\ beach|trugo\ allowance\ benefits\ beach|trugo\ allowance\ benefit\ \$5500|trugo\ allowance\ benefits\ \$5500|trugo\ allowance\ benefit\ worth\ \$5500|trugo\ allowance\ benefits\ worth\ \$5500|trugo\ allowance\ benefit\ up\ to\ \$5500|trugo\ allowance\ benefits\ up\ to\ \$5500|trugo\ allowance\ benefit\ \$1025|trugo\ allowance\ benefits\ \$1025|trugo\ allowance\ benefit\ \$1075|trugo\ allowance\ benefits\ \$1075|trugo\ allowance\ benefit\ each\ season|trugo\ allowance\ benefits\ each\ season|trugo\ allowance\ benefit\ per\ season|trugo\ allowance\ benefits\ per\ season|trugo\ allowance\ benefit\ every\ term|trugo\ allowance\ benefits\ every\ term|trugo\ allowance\ benefit\ each\ term|trugo\ allowance\ benefits\ each\ term|trugo\ allowance\ benefit\ per\ term|trugo\ allowance\ benefits\ per\ term|join\ trugo\ allowance\ benefit|join\ trugo\ allowance\ benefits|try\ trugo\ allowance\ benefit|try\ trugo\ allowance\ benefits|book\ trugo\ allowance\ benefit|book\ trugo\ allowance\ benefits|reserve\ trugo\ allowance\ benefit|reserve\ trugo\ allowance\ benefits|schedule\ trugo\ allowance\ benefit|schedule\ trugo\ allowance\ benefits|attend\ trugo\ allowance\ benefit|attend\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ \&\ prizes|trugo\ allowance\ benefits\ \&\ prizes|trugo\ allowance\ benefit\ \+\ prizes|trugo\ allowance\ benefits\ \+\ prizes|trugo\ allowance\ benefit\ \&\ gifts|trugo\ allowance\ benefits\ \&\ gifts|trugo\ allowance\ benefit\ \+\ gifts|trugo\ allowance\ benefits\ \+\ gifts|trugo\ allowance\ benefit\ \&\ treats|trugo\ allowance\ benefits\ \&\ treats|trugo\ allowance\ benefit\ \+\ treats|trugo\ allowance\ benefits\ \+\ treats|〔trugo\ allowance\ benefit〕|〔trugo\ allowance\ benefits〕|『trugo\ allowance\ benefit』|『trugo\ allowance\ benefits』|trugo\ allowance\ benefit_|trugo\ allowance\ benefits_|trugo\ allowance\ benefit>|trugo\ allowance\ benefits>|our\ weekly\ trugo\ allowance\ benefit|our\ weekly\ trugo\ allowance\ benefits|our\ monthly\ trugo\ allowance\ benefit|our\ monthly\ trugo\ allowance\ benefits|trugo\ allowance\ benefits\ of\ \$75|weekly\ trugo\ allowance\ benefits\ package|trugo\ allowance\ benefit\ for\ casual\ staff|trugo\ allowance\ benefits\ for\ casual\ staff|trugo\ allowance\ benefit\ for\ agency\ staff|trugo\ allowance\ benefits\ for\ agency\ staff|trugo\ allowance\ benefit\ for\ associates|trugo\ allowance\ benefits\ for\ associates|trugo\ allowance\ benefit\ for\ consultants|trugo\ allowance\ benefits\ for\ consultants|trugo\ allowance\ benefit\ for\ bar\ staff|trugo\ allowance\ benefits\ for\ bar\ staff|trugo\ allowance\ benefit\ for\ leadership|trugo\ allowance\ benefits\ for\ leadership|trugo\ allowance\ benefit\ for\ supervisors|trugo\ allowance\ benefits\ for\ supervisors|trugo\ allowance\ benefit\ of\ 200\ dollars|trugo\ allowance\ benefits\ of\ 200\ dollars|trugo\ allowance\ benefit\ for\ employees\ only|trugo\ allowance\ benefits\ for\ employees\ only|trugo\ allowance\ benefit\ up\ to\ \$50|trugo\ allowance\ benefits\ up\ to\ \$50|trugo\ allowance\ benefit\ \$50|trugo\ allowance\ benefits\ \$50|trugo\ allowance\ benefit\ \-\ free|trugo\ allowance\ benefits\ \-\ free|trugo\ allowance\ benefit\ starting\ now|trugo\ allowance\ benefits\ starting\ now|unlimited\ trugo\ allowance\ benefit|unlimited\ trugo\ allowance\ benefits|unlimited\ trugo\ allowance\ benefit\ program|full\ trugo\ allowance\ benefit|full\ trugo\ allowance\ benefits|full\ trugo\ allowance\ benefit\ program|comprehensive\ trugo\ allowance\ benefit|comprehensive\ trugo\ allowance\ benefits|comprehensive\ trugo\ allowance\ benefit\ program|onsite\ trugo\ allowance\ benefit|onsite\ trugo\ allowance\ benefits|onsite\ trugo\ allowance\ benefit\ program|on\-site\ trugo\ allowance\ benefit|on\-site\ trugo\ allowance\ benefits|on\-site\ trugo\ allowance\ benefit\ program|trugo\ allowance\ benefit\ programme|trugo\ allowance\ benefits\ programme|trugo\ allowance\ benefit\ programmes|trugo\ allowance\ benefit\ \(annual\)|trugo\ allowance\ benefits\ \(annual\)|trugo\ allowance\ benefit\ covered|trugo\ allowance\ benefits\ covered|trugo\ allowance\ benefit\ upon\ joining|trugo\ allowance\ benefits\ upon\ joining|trugo\ allowance\ benefit\ on\ joining|trugo\ allowance\ benefit\ when\ you\ join|trugo\ allowance\ benefit\ program:|trugo\ allowance\ benefit\ program\?|trugo\ allowance\ benefits\ program:|\*\*trugo\ allowance\ benefit\ program\*\*|\*trugo\ allowance\ benefit\ program\*|trugo\ allowance\ benefit\ deals|trugo\ allowance\ benefit\ offers|trugo\ allowance\ benefits\ deals|trugo\ allowance\ benefits\ offers|trugo\ allowance\ benefit\ included\?|trugo\ allowance\ benefits\ included\?|trugo\ allowance\ benefit\ guaranteed|trugo\ allowance\ benefits\ guaranteed|trugo\ allowance\ benefit\ on\ us|trugo\ allowance\ benefits\ on\ us|trugo\ allowance\ benefit\ too|trugo\ allowance\ benefits\ too|trugo\ allowance\ benefit\ in\ pay|trugo\ allowance\ benefits\ in\ pay|trugo\ allowance\ benefit\ \(level\ 2\)|trugo\ allowance\ benefits\ \(level\ 2\)|trugo\ allowance\ benefit\ level\ 2|trugo\ allowance\ benefits\ level\ 2|trugo\ allowance\ benefit\ \(level\ 3\)|trugo\ allowance\ benefit\ level\ 3|trugo\ allowance\ benefit\ \(optional\)|trugo\ allowance\ benefits\ \(optional\)|trugo\ allowance\ benefit\ \(voluntary\)|trugo\ allowance\ benefits\ \(voluntary\)|trugo\ allowance\ benefit\ \(elective\)|trugo\ allowance\ benefits\ \(elective\)|trugo\ allowance\ benefit\ \(extra\)|trugo\ allowance\ benefits\ \(extra\)|trugo\ allowance\ benefit\ \(bonus\)|trugo\ allowance\ benefits\ \(bonus\)|trugo\ allowance\ benefit\ \(additional\)|trugo\ allowance\ benefits\ \(additional\)|trugo\ allowance\ benefit\ \(available\)|trugo\ allowance\ benefits\ \(available\)|trugo\ allowance\ benefit\ \(offered\)|trugo\ allowance\ benefits\ \(offered\)|trugo\ allowance\ benefit\ \(provided\)|trugo\ allowance\ benefits\ \(provided\)|trugo\ allowance\ benefit\ \(complimentary\)|trugo\ allowance\ benefits\ \(complimentary\)|trugo\ allowance\ benefit\ \(free\ of\ charge\)|trugo\ allowance\ benefits\ \(free\ of\ charge\)|trugo\ allowance\ benefit\ \(at\ no\ cost\)|trugo\ allowance\ benefits\ \(at\ no\ cost\)|trugo\ allowance\ benefit\ \(where\ applicable\)|trugo\ allowance\ benefits\ \(where\ applicable\)|trugo\ allowance\ benefit\ \(subject\ to\ availability\)|trugo\ allowance\ benefits\ \(subject\ to\ availability\)|trugo\ allowance\ benefit\ \(terms\ apply\)|trugo\ allowance\ benefits\ \(terms\ apply\)|trugo\ allowance\ benefit\ optional|trugo\ allowance\ benefits\ optional|optional\ trugo\ allowance\ benefit|optional\ trugo\ allowance\ benefits|trugo\ allowance\ optional\ benefit|trugo\ allowance\ optional\ benefits|trugo\ allowance\ benefit\ as\ an\ extra|trugo\ allowance\ benefits\ as\ an\ extra|trugo\ allowance\ benefit\ as\ a\ bonus|trugo\ allowance\ benefits\ as\ a\ bonus|trugo\ allowance\ benefit\ where\ applicable|trugo\ allowance\ benefits\ where\ applicable|trugo\ allowance\ benefit\ subject\ to\ availability|trugo\ allowance\ benefits\ subject\ to\ availability|trugo\ allowance\ benefit\ terms\ apply|trugo\ allowance\ benefits\ terms\ apply|trugo\ allowance\ benefit\ at\ no\ extra\ cost|trugo\ allowance\ benefits\ at\ no\ extra\ cost|trugo\ allowance\ benefit\ free\ of\ charge|trugo\ allowance\ benefits\ free\ of\ charge|trugo\ allowance\ benefit\ at\ no\ charge|trugo\ allowance\ benefits\ at\ no\ charge|trugo\ allowance\ benefit\ as\ part\ of\ compensation|trugo\ allowance\ benefits\ as\ part\ of\ compensation|trugo\ allowance\ benefit\ available\ now|trugo\ allowance\ benefits\ available\ now|trugo\ allowance\ benefit\ to\ employees|trugo\ allowance\ benefits\ to\ employees|trugo\ allowance\ benefit\ offering|trugo\ allowance\ benefits\ offering|trugo\ allowance\ benefit\ as\ well|trugo\ allowance\ benefits\ as\ well|trugo\ allowance\ benefit\ daily|trugo\ allowance\ benefits\ daily|trugo\ allowance\ benefit\ at\ work|trugo\ allowance\ benefits\ at\ work|trugo\ allowance\ benefit\ on\ site|trugo\ allowance\ benefits\ on\ site|trugo\ allowance\ benefit\ program\ at\ work|trugo\ allowance\ benefit\ program\ on\ site|trugo\ allowance\ benefit—included|trugo\ allowance\ benefits—included|trugo\ allowance\ benefit\ \&\ program|trugo\ allowance\ benefits\ \&\ program|trugo\ allowance\ benefit\ \(no\ cost\)|trugo\ allowance\ benefits\ \(no\ cost\)|trugo\ allowance\ benefit\ for\ the\ season|trugo\ allowance\ benefits\ for\ the\ season|trugo\ allowance\ benefit\ annual|trugo\ allowance\ benefits\ annual|eligible\ for\ trugo\ allowance\ benefit|eligible\ for\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ eligible|trugo\ allowance\ benefits\ eligible|free\ trugo\ allowance\ benefit\ \(optional\)|free\ trugo\ allowance\ benefits\ \(optional\)|trugo\ allowance\ benefit\ \(perk\)|trugo\ allowance\ benefits\ \(perk\)|trugo\ allowance\ benefit\ \(yearly\)|trugo\ allowance\ benefits\ \(yearly\)|trugo\ allowance\ benefit\ \(seasonal\)|trugo\ allowance\ benefits\ \(seasonal\)|trugo\ allowance\ benefit\ \(unlimited\)|trugo\ allowance\ benefits\ \(unlimited\)|trugo\ allowance\ benefit\ \(for\ all\)|trugo\ allowance\ benefits\ \(for\ all\)|trugo\ allowance\ benefit\ \(season\)|trugo\ allowance\ benefits\ \(season\)|trugo\ allowance\ benefit\ for\ cousin|trugo\ allowance\ benefits\ for\ cousin|trugo\ allowance\ benefit\ for\ son|trugo\ allowance\ benefits\ for\ son|trugo\ allowance\ benefit\ for\ daughter|trugo\ allowance\ benefits\ for\ daughter|trugo\ allowance\ benefit\ for\ brother|trugo\ allowance\ benefits\ for\ brother|trugo\ allowance\ benefit\ for\ sister|trugo\ allowance\ benefits\ for\ sister|trugo\ allowance\ benefit\ for\ husband|trugo\ allowance\ benefits\ for\ husband|trugo\ allowance\ benefit\ for\ wife|trugo\ allowance\ benefits\ for\ wife|trugo\ allowance\ benefit\ for\ niece|trugo\ allowance\ benefits\ for\ niece|trugo\ allowance\ benefit\ for\ nephew|trugo\ allowance\ benefits\ for\ nephew|trugo\ allowance\ benefit\ for\ uncle|trugo\ allowance\ benefits\ for\ uncle|trugo\ allowance\ benefit\ for\ aunt|trugo\ allowance\ benefits\ for\ aunt|trugo\ allowance\ benefit\ for\ grandchild|trugo\ allowance\ benefits\ for\ grandchild|trugo\ allowance\ benefit\ for\ sibling|trugo\ allowance\ benefits\ for\ sibling|trugo\ allowance\ benefit\ for\ parent|trugo\ allowance\ benefits\ for\ parent|trugo\ allowance\ benefit\ for\ mother|trugo\ allowance\ benefits\ for\ mother|trugo\ allowance\ benefit\ for\ father|trugo\ allowance\ benefits\ for\ father|trugo\ allowance\ benefit\ for\ child|trugo\ allowance\ benefits\ for\ child|trugo\ allowance\ benefit\ for\ spouse|trugo\ allowance\ benefits\ for\ spouse|trugo\ allowance\ benefit\ for\ partner|trugo\ allowance\ benefits\ for\ partner|trugo\ allowance\ benefit\ for\ dependent|trugo\ allowance\ benefits\ for\ dependent|trugo\ allowance\ benefit\ for\ retiree|trugo\ allowance\ benefits\ for\ retiree|trugo\ allowance\ benefit\ for\ veteran|trugo\ allowance\ benefits\ for\ veteran|trugo\ allowance\ benefit\ for\ senior|trugo\ allowance\ benefits\ for\ senior|trugo\ allowance\ benefit\ for\ grandparent|trugo\ allowance\ benefits\ for\ grandparent|trugo\ allowance\ benefit\ for\ toddler|trugo\ allowance\ benefits\ for\ toddler|trugo\ allowance\ benefit\ for\ infant|trugo\ allowance\ benefits\ for\ infant|trugo\ allowance\ benefit\ for\ baby|trugo\ allowance\ benefits\ for\ baby|trugo\ allowance\ benefit\ for\ teen|trugo\ allowance\ benefits\ for\ teen|trugo\ allowance\ benefit\ for\ teenager|trugo\ allowance\ benefits\ for\ teenager|trugo\ allowance\ benefit\ for\ adult|trugo\ allowance\ benefits\ for\ adult|trugo\ allowance\ benefit\ for\ woman|trugo\ allowance\ benefits\ for\ woman|trugo\ allowance\ benefit\ for\ man|trugo\ allowance\ benefits\ for\ man|trugo\ allowance\ benefit\ for\ girl|trugo\ allowance\ benefits\ for\ girl|trugo\ allowance\ benefit\ for\ boy|trugo\ allowance\ benefits\ for\ boy|trugo\ allowance\ benefit\ for\ your\ family|trugo\ allowance\ benefits\ for\ your\ family|trugo\ allowance\ benefit\ for\ family|trugo\ allowance\ benefits\ for\ family|trugo\ allowance\ benefit\ for\ your\ friends|trugo\ allowance\ benefits\ for\ your\ friends|trugo\ allowance\ benefit\ program\ included|trugo\ allowance\ benefits\ program\ included|trugo\ allowance\ benefit\ package\ included|trugo\ allowance\ benefits\ package\ included|trugo\ allowance\ benefit\ plan\ included|trugo\ allowance\ benefits\ plan\ included|trugo\ allowance\ benefit\ for\ coworkers|trugo\ allowance\ benefits\ for\ coworkers|trugo\ allowance\ benefit\ for\ co\-workers|trugo\ allowance\ benefits\ for\ co\-workers|trugo\ allowance\ benefit\ for\ coworker|trugo\ allowance\ benefits\ for\ coworker|trugo\ allowance\ benefit\ tomorrow|trugo\ allowance\ benefits\ tomorrow|trugo\ allowance\ benefit\ forever|trugo\ allowance\ benefits\ forever|trugo\ allowance\ benefit\ plus|trugo\ allowance\ benefits\ plus|trugo\ allowance\ benefit\ tonight|trugo\ allowance\ benefits\ tonight|trugo\ allowance\ benefit\ always|trugo\ allowance\ benefits\ always|trugo\ allowance\ benefit\ gym|trugo\ allowance\ benefits\ gym|trugo\ allowance\ benefit\ \(gym\)|trugo\ allowance\ benefits\ \(gym\)|trugo\ allowance\ benefit\ for\ friend|trugo\ allowance\ benefits\ for\ friend|trugo\ allowance\ benefit\ for\ friends|trugo\ allowance\ benefits\ for\ friends|trugo\ allowance\ benefit\ for\ grandma|trugo\ allowance\ benefits\ for\ grandma|trugo\ allowance\ benefit\ for\ grandpa|trugo\ allowance\ benefits\ for\ grandpa|trugo\ allowance\ benefit\ for\ roommate|trugo\ allowance\ benefits\ for\ roommate|trugo\ allowance\ benefit\ for\ boyfriend|trugo\ allowance\ benefits\ for\ boyfriend|trugo\ allowance\ benefit\ for\ girlfriend|trugo\ allowance\ benefits\ for\ girlfriend|trugo\ allowance\ benefit\ of\ \$650|trugo\ allowance\ benefits\ of\ \$650|trugo\ allowance\ benefit\ worth\ \$650|trugo\ allowance\ benefits\ worth\ \$650|trugo\ allowance\ benefit\ up\ to\ \$650|trugo\ allowance\ benefits\ up\ to\ \$650|trugo\ allowance\ benefit\ \$650|trugo\ allowance\ benefits\ \$650|trugo\ allowance\ benefit\ of\ \$750|trugo\ allowance\ benefits\ of\ \$750|trugo\ allowance\ benefit\ worth\ \$750|trugo\ allowance\ benefits\ worth\ \$750|trugo\ allowance\ benefit\ up\ to\ \$750|trugo\ allowance\ benefits\ up\ to\ \$750|trugo\ allowance\ benefit\ \$750|trugo\ allowance\ benefits\ \$750|trugo\ allowance\ benefit\ of\ \$850|trugo\ allowance\ benefits\ of\ \$850|trugo\ allowance\ benefit\ worth\ \$850|trugo\ allowance\ benefits\ worth\ \$850|trugo\ allowance\ benefit\ up\ to\ \$850|trugo\ allowance\ benefits\ up\ to\ \$850|trugo\ allowance\ benefit\ \$850|trugo\ allowance\ benefits\ \$850|trugo\ allowance\ benefit\ \(pool\)|trugo\ allowance\ benefits\ \(pool\)|trugo\ allowance\ benefit\ \(court\)|trugo\ allowance\ benefits\ \(court\)|trugo\ allowance\ benefit\ \(field\)|trugo\ allowance\ benefits\ \(field\)|trugo\ allowance\ benefit\ \(track\)|trugo\ allowance\ benefits\ \(track\)|trugo\ allowance\ benefit\ \(rink\)|trugo\ allowance\ benefits\ \(rink\)|trugo\ allowance\ benefit\ \(studio\)|trugo\ allowance\ benefits\ \(studio\)|trugo\ allowance\ benefit"|trugo\ allowance\ benefits"|trugo\ allowance\ benefit'|trugo\ allowance\ benefits'|trugo\ allowance\ benefit\]|trugo\ allowance\ benefits\]|trugo\ allowance\ benefit\}|trugo\ allowance\ benefits\}|trugo\ allowance\ benefit”|trugo\ allowance\ benefits”|trugo\ allowance\ benefit’|trugo\ allowance\ benefits’|trugo\ allowance\ benefit»|trugo\ allowance\ benefits»|employer\ trugo\ allowance\ benefit|employer\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ paid|trugo\ allowance\ benefits\ paid|trugo\ allowance\ benefit\ quarterly|trugo\ allowance\ benefits\ quarterly|trugo\ allowance\ benefit\ 2x\ a\ month|trugo\ allowance\ benefits\ 2x\ a\ month|trugo\ allowance\ benefit\ 2x\ per\ month|trugo\ allowance\ benefits\ 2x\ per\ month|trugo\ allowance\ benefit\ 2x\ monthly|trugo\ allowance\ benefits\ 2x\ monthly|\-\ trugo\ allowance\ benefit|\-\ trugo\ allowance\ benefits|•\ trugo\ allowance\ benefit|•\ trugo\ allowance\ benefits|·\ trugo\ allowance\ benefit|·\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ —|trugo\ allowance\ benefits\ —|trugo\ allowance\ benefit\ •|trugo\ allowance\ benefits\ •|trugo\ allowance\ benefit\ \(sauna\)|trugo\ allowance\ benefits\ \(sauna\)|trugo\ allowance\ benefit\ \(spa\)|trugo\ allowance\ benefits\ \(spa\)|trugo\ allowance\ benefit\ sauna|trugo\ allowance\ benefits\ sauna|trugo\ allowance\ benefit\ spa|trugo\ allowance\ benefits\ spa|trugo\ allowance\ benefit\ for\ pets|trugo\ allowance\ benefits\ for\ pets|trugo\ allowance\ benefit\ for\ pet|trugo\ allowance\ benefits\ for\ pet|trugo\ allowance\ benefit\ plus\ perks|trugo\ allowance\ benefits\ plus\ perks|trugo\ allowance\ benefit\ plus\ benefits|trugo\ allowance\ benefits\ plus\ benefits|trugo\ allowance\ benefit\ plus\ extras|trugo\ allowance\ benefits\ plus\ extras|trugo\ allowance\ benefit\ plus\ rewards|trugo\ allowance\ benefits\ plus\ rewards|trugo\ allowance\ benefit\ plus\ bonuses|trugo\ allowance\ benefits\ plus\ bonuses|trugo\ allowance\ benefit\ of\ \$450|trugo\ allowance\ benefits\ of\ \$450|trugo\ allowance\ benefit\ worth\ \$450|trugo\ allowance\ benefits\ worth\ \$450|trugo\ allowance\ benefit\ up\ to\ \$450|trugo\ allowance\ benefits\ up\ to\ \$450|trugo\ allowance\ benefit\ \$450|trugo\ allowance\ benefits\ \$450|trugo\ allowance\ benefit\ of\ \$550|trugo\ allowance\ benefits\ of\ \$550|trugo\ allowance\ benefit\ worth\ \$550|trugo\ allowance\ benefits\ worth\ \$550|trugo\ allowance\ benefit\ up\ to\ \$550|trugo\ allowance\ benefits\ up\ to\ \$550|trugo\ allowance\ benefit\ \$550|trugo\ allowance\ benefits\ \$550|trugo\ allowance\ benefit\ of\ \$350|trugo\ allowance\ benefits\ of\ \$350|\$350\ trugo\ allowance\ benefit|\$350\ trugo\ allowance\ benefits|up\ to\ \$350\ trugo\ allowance\ benefit|up\ to\ \$350\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ of\ \$1050|trugo\ allowance\ benefits\ of\ \$1050|trugo\ allowance\ benefit\ worth\ \$1050|trugo\ allowance\ benefits\ worth\ \$1050|trugo\ allowance\ benefit\ up\ to\ \$1050|trugo\ allowance\ benefits\ up\ to\ \$1050|trugo\ allowance\ benefit\ \$1050|trugo\ allowance\ benefits\ \$1050|\$1050\ trugo\ allowance\ benefit|\$1050\ trugo\ allowance\ benefits|up\ to\ \$1050\ trugo\ allowance\ benefit|up\ to\ \$1050\ trugo\ allowance\ benefits|trugo\ allowance\ benefit\ for\ dogs|trugo\ allowance\ benefits\ for\ dogs|trugo\ allowance\ benefit\ for\ cats|trugo\ allowance\ benefits\ for\ cats|trugo\ allowance\ benefit\ for\ pet\ owners|trugo\ allowance\ benefits\ for\ pet\ owners|trugo\ allowance\ benefit\ \(dogs\)|trugo\ allowance\ benefits\ \(dogs\)|trugo\ allowance\ benefit\ \(cats\)|trugo\ allowance\ benefits\ \(cats\)|trugo\ allowance\ benefit\ 3x\ a\ month|trugo\ allowance\ benefits\ 3x\ a\ month|trugo\ allowance\ benefit\ 3x\ per\ month|trugo\ allowance\ benefits\ 3x\ per\ month|trugo\ allowance\ benefit\ 3x\ monthly|trugo\ allowance\ benefits\ 3x\ monthly|trugo\ allowance\ benefit\ twice\ per\ month|trugo\ allowance\ benefits\ twice\ per\ month|trugo\ allowance\ benefit\ once\ per\ month|trugo\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
