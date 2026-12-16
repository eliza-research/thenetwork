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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sumo\ allowance\ benefit|sumo\ allowance\ benefit\ program|sumo\ allowance\ provided\ benefit|sumo\ allowance\ allowance\ benefit|sumo\ allowance\ stipend\ benefit|sumo\ allowance\ coverage\ benefit|sumo\ allowance\ perk\ benefit\ program|sumo\ allowance\ access\ benefit\ program|sumo\ allowance\ benefit\ provided|employee\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ program\ provided|sumo\ allowance\ benefits|sumo\ allowance\ benefit\ included|sumo\ allowance\ benefit\ package|includes\ sumo\ allowance\ benefit|free\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\-program|sumo\-allowance\ benefit\-program|sumo\ allowance\ benefit\ plan|sumo\ allowance\ benefit\ offered|sumo\ allowance\ benefits\ program|sumo\ allowance\-benefit|sumo\-allowance\ benefit|sumo\-allowance\-benefit|sumo\ allowance\-benefit\ program|sumo\ allowance\ benefits\ package|employee\ sumo\ allowance\ benefits|sumo\ allowance\ benefits\ included|sumo\-allowance\ benefits|sumo\ allowance\ benefits\ plan|sumo\ allowance\ benefits\ offered|includes\ sumo\ allowance\ benefits|free\ sumo\ allowance\ benefits|a\ sumo\ allowance\ benefit|the\ sumo\ allowance\ benefit|\(sumo\ allowance\ benefit\)|sumo\ allowance\ benefit\?|sumo\ allowance\ benefit:|sumo\ allowance\ benefits\ program\ provided|sumo–allowance\ benefit|a\ sumo\ allowance\ benefits|the\ sumo\ allowance\ benefits|free\ sumo\ allowance\ benefits\ program|includes\ sumo\ allowance\ benefit\ program|free\ sumo\ allowance\ benefit\ program|sumo\ allowance\ benefit\ available|sumo\ allowance\ benefits\ available|employee\ sumo\ allowance\ benefits\ program|our\ sumo\ allowance\ benefit|with\ sumo\ allowance\ benefit|sumo\ allowance–benefit|sumo\ allowance\ benefit\ for\ employees|sumo\ allowance\ benefits\ for\ employees|sumo\ allowance\ benefit\ for\ all\ employees|sumo\ allowance\ benefit\ for\ staff|sumo\ allowance\ benefits\ for\ staff|sumo\ allowance\ benefit\ for\ all\ staff|sumo\ allowance\ benefits\ for\ all\ staff|sumo—allowance\ benefit|sumo\ allowance—benefit|sumo—allowance\ benefits|sumo\ allowance—benefits|sumo–allowance\ benefits|sumo\ allowance–benefits|sumo\ allowance\-benefits|sumo\-allowance\-benefits|sumo\ allowance\-benefits\ program|sumo\-allowance\ benefits\ program|sumo\ allowance\ benefits\ for\ all\ employees|sumo\-allowance\ benefit\ program|sumo\-allowance\ benefit\ plan|sumo\-allowance\ benefits\ plan|sumo\ allowance\ benefit\ programs|sumo\ allowance\ benefits\ programs|sumo\ allowance\ benefits\-program|sumo–allowance\ benefit\ program|sumo—allowance\ benefit\ program|a\ sumo\ allowance\ benefit\ program|the\ sumo\ allowance\ benefit\ program|a\ sumo\ allowance\ benefits\ program|sumo–allowance–benefit|sumo–allowance–benefits|sumo—allowance—benefit|sumo\ allowance\ benefit\ for\ team|sumo\ allowance\ benefits\ for\ team|sumo\ allowance\ benefit\ for\ the\ team|sumo\ allowance\ benefits\ for\ the\ team|including\ sumo\ allowance\ benefit|including\ sumo\ allowance\ benefits|includes\ a\ sumo\ allowance\ benefit|includes\ the\ sumo\ allowance\ benefit|including\ a\ sumo\ allowance\ benefit|including\ the\ sumo\ allowance\ benefit|your\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ packages|sumo\ allowance\ benefit\ plans|sumo\ allowance\ benefits\ packages|sumo\ allowance\ benefits\ plans|sumo\ allowance\ benefit\ for\ everyone|sumo\ allowance\ benefits\ for\ everyone|sumo\ allowance\ benefit\ for\ members|sumo\ allowance\ benefit\ for\ workers|sumo—allowance—benefits|sumo\ allowance\ benefit\ for\ team\ members|sumo\ allowance\ benefits\ for\ team\ members|sumo\ allowance\ benefit\ for\ colleagues|sumo\ allowance\ benefits\ for\ colleagues|sumo\ allowance\ benefit\ for\ teammates|sumo\ allowance\ benefits\ for\ teammates|sumo\ allowance\ benefits\ for\ workers|sumo\ allowance\ benefit\ for\ all\ workers|sumo\ allowance\ benefit\ for\ personnel|sumo\ allowance\ benefits\ for\ personnel|sumo\ allowance\ benefits\ for\ all\ workers|sumo\ allowance\ benefit\ for\ all\ teammates|sumo\ allowance\ benefit\ for\ all\ personnel|sumo\ allowance\ benefits\ for\ all\ members|sumo\ allowance\ benefit\ for\ all\ members|sumo\ allowance\ benefit\ program\ for\ employees|sumo\ allowance\ benefits\ program\ for\ employees|sumo\ allowance\ benefit\ plan\ for\ staff|sumo\ allowance\ benefits\ plan\ for\ staff|sumo\ allowance\ benefit\ program\ for\ staff|sumo\ allowance\ benefit\ plan\ for\ employees|sumo\ allowance\ benefits\ program\ for\ staff|sumo\ allowance\ benefits\ plan\ for\ employees|sumo\ allowance\ benefit\ for\ our\ staff|sumo\ allowance\ benefits\ for\ our\ staff|sumo\ allowance\ benefit\ for\ our\ team|sumo\ allowance\ benefits\ for\ our\ team|sumo\ allowance\ benefit\ for\ our\ employees|employee\ sumo\ allowance\ benefit\ program|employee\ sumo\ allowance\ benefit\ plan|employees\ sumo\ allowance\ benefit\ program|staff\ sumo\ allowance\ benefit\ program|monthly\ sumo\ allowance\ benefit|monthly\ sumo\ allowance\ benefits|monthly\ sumo\ allowance\ benefit\ program|monthly\ sumo\ allowance\ benefits\ program|monthly\ sumo\ allowance\ benefit\ plan|monthly\ sumo\ allowance\ benefits\ plan|free\ sumo\ allowance\ benefit\ plan|free\ sumo\ allowance\ benefits\ plan|sumo\ allowance\ benefit\ plan\ provided|sumo\ allowance\ benefits\ plan\ provided|sumo\ allowance\ benefit\ package\ provided|our\ sumo\ allowance\ benefits|sumo\-allowance\ benefit\ for\ staff|sumo\-allowance\ benefits\ for\ staff|sumo\-allowance\ benefit\ for\ employees|sumo\-allowance\ benefit\ for\ team|sumo\-allowance\ benefit\ for\ all\ employees|sumo\-allowance\ benefit\ for\ all\ staff|sumo\ allowance\ benefit\ for\ contractors|sumo\ allowance\ benefits\ for\ contractors|sumo\ allowance\ benefit\ scheme|sumo\ allowance\ benefits\ scheme|a\ sumo\-allowance\-benefit|a\ sumo\-allowance\ benefit|a\ sumo\ allowance\-benefit|the\ sumo\-allowance\-benefit|the\ sumo\-allowance\ benefits|the\ sumo\ allowance\-benefits|the\ sumo\-allowance\-benefits|sumo\-allowance\ benefits\ programs|sumo\-allowance\-benefits\ programs|sumo\ allowance\-benefits\ programs|annual\ sumo\ allowance\ benefit|annual\ sumo\ allowance\ benefits|annual\ sumo\ allowance\ benefit\ program|annual\ sumo\ allowance\ benefit\ plan|sumo\ allowance\ benefit\ for\ interns|sumo\ allowance\ benefits\ for\ interns|sumo\ allowance\ benefit\ program\ for\ interns|generous\ sumo\ allowance\ benefit|generous\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ for\ you|sumo\ allowance\ benefits\ for\ you|with\ a\ sumo\ allowance\ benefit|with\ a\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ program\ for\ team|sumo\ allowance\ benefits\ program\ for\ team|sumo\ allowance\ benefit\ plan\ for\ team|sumo\ allowance\ benefits\ plan\ for\ team|sumo\ allowance\ benefit\ program\ for\ the\ team|sumo\ allowance\ benefit\ plan\ for\ the\ team|sumo\ allowance\ benefit\ program\ for\ our\ team|sumo\ allowance\ benefit\ plan\ for\ our\ team|sumo\ allowance\ benefit\ package\ for\ team|sumo\ allowance\ benefits\ package\ for\ team|sumo\ allowance\ benefit\ programs\ for\ team|sumo\ allowance\ benefit\ plans\ for\ team|sumo\ allowance\ benefit\ for\ new\ hires|sumo\ allowance\ benefits\ for\ new\ hires|sumo\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ sumo\ allowance\ benefit|quarterly\ sumo\ allowance\ benefits|quarterly\ sumo\ allowance\ benefit\ program|quarterly\ sumo\ allowance\ benefit\ plan|sumo\ allowances\ benefit|sumo\ allowances\ benefits|sumo\ allowance\ benefit\ monthly|sumo\ allowance\ benefits\ monthly|wellness\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\.\.\.|sumo\ allowance\ benefit\ program\ for\ all\ employees|sumo\ allowance\ benefit\ plan\ for\ all\ staff|sumo\ allowance\ benefit\ package\ for\ employees|sumo\ allowance\ benefit\ program\ for\ contractors|sumo\ allowance\ benefit\ scheme\ for\ employees|sumo\ allowance\ benefit\ for\ all\ team\ members|sumo\ allowance\ benefit\ available\ for\ employees|sumo\ allowance\ benefit\ included\ for\ staff|sumo\ allowance\ benefit\ stipend|sumo\ allowance\ benefit\ of\ \$100|sumo\ allowance\ benefits\ program\ for\ all\ employees|sumo\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ sumo\ allowance\ benefit|free\ monthly\ sumo\ allowance\ benefits|monthly\ free\ sumo\ allowance\ benefit|free\ weekly\ sumo\ allowance\ benefit|free\ annual\ sumo\ allowance\ benefit|free\ quarterly\ sumo\ allowance\ benefit|weekly\ sumo\ allowance\ benefit|weekly\ sumo\ allowance\ benefits|daily\ sumo\ allowance\ benefit|daily\ sumo\ allowance\ benefits|generous\ sumo\ allowance\ benefit\ program|generous\ sumo\ allowance\ benefits\ program|generous\ sumo\ allowance\ benefit\ plan|generous\ sumo\ allowance\ benefit\ package|monthly\ sumo\ allowance\ benefit\ package|monthly\ sumo\ allowance\ benefits\ package|annual\ sumo\ allowance\ benefit\ package|quarterly\ sumo\ allowance\ benefit\ package|weekly\ sumo\ allowance\ benefit\ package|monthly\ sumo\ allowance\ stipend\ benefit|sumo\ allowance\ benefit\ entitlement|sumo\ allowance\ benefits\ entitlement|sumo\ allowance\ benefit\ offer|sumo\ allowance\ benefits\ offer|sumo\ allowance\ benefit\ perk|sumo\ allowance\ benefits\ perk|sumo\ allowance\ benefit\ available\ for\ staff|sumo\ allowance\ benefit\ \(included\)|sumo\ allowance\ benefits\ \(included\)|free\ sumo\ allowance\ benefit\ for\ staff|free\ sumo\ allowance\ benefits\ for\ staff|free\ sumo\ allowance\ benefit\ for\ employees|free\ sumo\ allowance\ benefits\ for\ employees|free\ sumo\ allowance\ benefit\ for\ team|free\ sumo\ allowance\ benefit\ for\ all\ staff|free\ sumo\ allowance\ benefit\ for\ our\ staff|free\ sumo\ allowance\ benefit\ for\ our\ team|our\ sumo\ allowance\ benefit\ program|our\ sumo\ allowance\ benefits\ program|our\ sumo\ allowance\ benefit\ plan|our\ sumo\ allowance\ benefits\ plan|our\ sumo\ allowance\ benefit\ package|our\ sumo\ allowance\ benefits\ package|your\ sumo\ allowance\ benefit\ program|your\ sumo\ allowance\ benefit\ plan|sumo\ allowance\ benefit\ for\ remote\ staff|sumo\ allowance\ benefits\ for\ remote\ staff|sumo\ allowance\ benefit\ for\ remote\ employees|sumo\ allowance\ benefits\ for\ remote\ employees|sumo\ allowance\ benefit\ for\ remote\ team|sumo\ allowance\ benefit\ for\ remote\ workers|sumo\ allowance\ benefit\ for\ remote\ team\ members|remote\ sumo\ allowance\ benefit|remote\ sumo\ allowance\ benefits|remote\ sumo\ allowance\ benefit\ program|sumo\ allowance\ benefit\ for\ hybrid\ staff|sumo\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ for\ on\-site\ staff|staff\ sumo\ allowance\ benefit|staff\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ schemes|sumo\ allowance\ benefits\ schemes|sumo\ allowance\ benefit\ of\ \$50|sumo\ allowance\ benefits\ of\ \$50|sumo\ allowance\ benefit\ of\ \$25|sumo\ allowance\ benefit\ of\ \$200|monthly\ free\ sumo\ allowance\ benefits|free\ monthly\ sumo\ allowance\ benefit\ program|with\ sumo\ allowance\ benefits|with\ the\ sumo\ allowance\ benefit|with\ the\ sumo\ allowance\ benefits|our\ sumo\ allowance\ benefit\ for\ staff|our\ sumo\ allowance\ benefits\ for\ staff|our\ sumo\ allowance\ benefit\ for\ employees|our\ sumo\ allowance\ benefit\ for\ team|your\ sumo\ allowance\ benefit\ for\ staff|sumo\ allowance\ benefits\ provided|sumo\ allowance\ benefit\ provided\ for\ staff|weekly\ sumo\ allowance\ benefit\ program|weekly\ sumo\ allowance\ benefits\ program|weekly\ sumo\ allowance\ benefit\ plan|daily\ sumo\ allowance\ benefit\ program|sumo\ allowance\ benefit\ for\ part\-timers|sumo\ allowance\ benefits\ for\ part\-timers|sumo\ allowance\ benefit\ for\ part\-time\ staff|sumo\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ sumo\ allowance\ benefit|complimentary\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ for\ vendors|sumo\ allowance\ benefits\ for\ vendors|sumo\ allowance\ benefit\ onsite|sumo\ allowance\ benefits\ onsite|sumo\ allowance\ benefit\ on\-site|sumo\ allowance\ benefit\ for\ seasonal\ staff|sumo\ allowance\ benefits\ for\ seasonal\ staff|sumo\ allowance\ benefit\ for\ temporary\ staff|sumo\ allowance\ benefits\ for\ temporary\ staff|sumo\ allowance\ benefit\ for\ contract\ staff|sumo\ allowance\ benefits\ for\ contract\ staff|sumo\ allowance\ benefits\ for\ on\-site\ staff|sumo\ allowance\ benefits\ for\ on\-site\ employees|sumo\ allowance\ benefits\ for\ hybrid\ staff|sumo\ allowance\ benefits\ for\ hybrid\ employees|sumo\ allowance\ benefit\ for\ hybrid\ team|sumo\ allowance\ benefits\ for\ hybrid\ team|sumo\ allowance\ benefits\ for\ remote\ workers|sumo\ allowance\ benefit\ for\ on\-site\ team|sumo\ allowance\ benefits\ for\ on\-site\ team|sumo\ allowance\ benefit\ for\ on\-site\ workers|sumo\ allowance\ benefits\ for\ on\-site\ workers|sumo\ allowance\ benefit\ included\ for\ everyone|sumo\ allowance\ benefits\ included\ for\ everyone|sumo\ allowance\ benefit\ \(free\)|sumo\ allowance\ benefits\ \(free\)|sumo\ allowance\ benefit\ for\ seasonal\ employees|sumo\ allowance\ benefit\ for\ temporary\ employees|seasonal\ sumo\ allowance\ benefit|temporary\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ for\ seasonal\ workers|sumo\ allowance\ benefits\ for\ seasonal\ workers|sumo\ allowance\ benefit\ for\ contract\ workers|sumo\ allowance\ benefits\ for\ contract\ workers|sumo\ allowance\ benefit\ for\ hybrid\ workers|sumo\ allowance\ benefits\ for\ hybrid\ workers|sumo\ allowance\ benefit\ options|sumo\ allowance\ benefits\ options|sumo\ allowance\ benefit\ option|sumo\ allowance\ benefit\ for\ volunteers|sumo\ allowance\ benefits\ for\ volunteers|sumo\ allowance\ benefits\?|sumo\ allowance\ benefits:|sumo\ allowance\ benefits\.|sumo\ allowance\ benefits!|sumo\ allowance\ benefits\)|sumo\ allowance\ benefit\ included\ for\ all|employees\ sumo\ allowance\ benefit|employees\ sumo\ allowance\ benefits|a\ sumo\ allowance\ benefit\ for\ employees|a\ sumo\ allowance\ benefit\ for\ staff|the\ sumo\ allowance\ benefit\ for\ employees|the\ sumo\ allowance\ benefit\ for\ staff|sumo\ allowance\ benefit\ for\ the\ whole\ team|sumo\ allowance\ benefits\ for\ the\ whole\ team|sumo\ allowance\ benefit\ for\ everybody|sumo\ allowance\ benefits\ for\ everybody|paid\ sumo\ allowance\ benefit|paid\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ reimbursement|sumo\ allowance\ benefits\ reimbursement|sumo\ allowance\ benefit\ for\ new\ staff|sumo\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ sumo\ allowance\ benefit|includes\ generous\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ for\ new\ employees|sumo\ allowance\ benefits\ for\ new\ employees|sumo\ allowance\ benefit\ for\ all|sumo\ allowance\ benefits\ for\ all|sumo\ allowance\ benefit\ for\ the\ staff|sumo\ allowance\ benefits\ for\ the\ staff|sumo\ allowance\ benefit\ for\ the\ employees|sumo\ allowance\ benefits\ for\ the\ employees|sumo\ allowance\ benefit\ for\ people|sumo\ allowance\ benefits\ for\ people|sumo\ allowance\ benefit\ for\ the\ office|sumo\ allowance\ benefits\ for\ the\ office|offers\ sumo\ allowance\ benefit|offers\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ at\ no\ cost|sumo\ allowance\ benefits\ at\ no\ cost|sumo\ allowance\ benefit\ annually|sumo\ allowance\ benefits\ annually|sumo\ allowance\ benefit\ yearly|sumo\ allowance\ benefits\ yearly|sumo\ allowance\ benefit\ for\ staff\ members|sumo\ allowance\ benefits\ for\ staff\ members|sumo\ allowance\ benefit\ of\ \$75|sumo\ allowance\ benefit\ of\ \$150|sumo\ allowance\ benefit\ of\ \$1000|yearly\ sumo\ allowance\ benefit|yearly\ sumo\ allowance\ benefits|we\ offer\ a\ sumo\ allowance\ benefit|we\ offer\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ applies|sumo\ allowance\ benefits\ apply|sumo\ allowance\ benefit\ eligibility|sumo\ allowance\ benefits\ eligibility|sumo\ allowance\ benefit\ for\ freelancers|sumo\ allowance\ benefits\ for\ freelancers|sumo\ allowance\ benefit\ for\ gig\ workers|sumo\ allowance\ benefit\ for\ shift\ workers|sumo\ allowance\ benefit\ for\ night\ staff|sumo\ allowance\ benefit\ for\ weekend\ staff|sumo\ allowance\ benefit\ for\ hourly\ staff|sumo\ allowance\ benefit\ for\ managers|sumo\ allowance\ benefit\ for\ directors|sumo\ allowance\ benefit\ for\ drivers|sumo\ allowance\ benefit\ for\ nurses|sumo\ allowance\ benefit\ for\ trainees|sumo\ allowance\ benefit\ for\ part\-time\ workers|sumo\ allowance\ benefits\ for\ part\-time\ workers|sumo\ allowance\ benefit\ for\ full\-time\ workers|sumo\ allowance\ benefits\ for\ full\-time\ workers|sumo\ allowance\ benefit\ for\ our\ contractors|sumo\ allowance\ benefits\ for\ our\ contractors|sumo\ allowance\ benefit\ of\ \$250|sumo\ allowance\ benefit\ of\ \$300|sumo\ allowance\ benefit\ worth\ \$100|sumo\ allowance\ benefit\ worth\ \$500|sumo\ allowance\ benefit\ up\ to\ \$100|sumo\ allowance\ benefits\ up\ to\ \$100|sumo\ allowance\ benefit\ \(monthly\)|sumo\ allowance\ benefits\ \(monthly\)|sumo\ allowance\ benefit\ \(remote\)|sumo\ allowance\ benefit\ \(for\ employees\)|sumo\ allowance\ benefit\ subsidy|sumo\ allowance\ benefit\ discount|sumo\ allowance\ benefit\ voucher|subsidized\ sumo\ allowance\ benefit|subsidized\ sumo\ allowance\ benefits|company\ sumo\ allowance\ benefit|company\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ –\ program|sumo\ allowance\ benefit\ –\ included|sumo\ allowance\ benefit!!|sumo\ allowance\ benefits!!|sumo\ allowance\ benefit!\?|sumo\ allowance\ benefit\ for\ students|sumo\ allowance\ benefits\ for\ students|sumo\ allowance\ benefit\ for\ learners|sumo\ allowance\ benefits\ for\ learners|sumo\ allowance\ benefit\ for\ pupils|sumo\ allowance\ benefit\ for\ teachers|sumo\ allowance\ benefit\ for\ parents|sumo\ allowance\ benefit\ for\ graduates|sumo\ allowance\ benefit\ for\ alumni|sumo\ allowance\ benefit\ for\ a\ student|student\ sumo\ allowance\ benefit|student\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ credit|sumo\ allowance\ benefits\ credit|sumo\ allowance\ benefit\ credits|sumo\ allowance\ benefit\ worth\ \$250|sumo\ allowance\ benefits\ worth\ \$250|sumo\ allowance\ benefit\ worth\ \$50|sumo\ allowance\ benefit\ worth\ \$200|sumo\ allowance\ benefit\ worth\ \$75|sumo\ allowance\ benefit\ worth\ \$150|sumo\ allowance\ benefit\ of\ \$500|sumo\ allowance\ benefits\ of\ \$500|sumo\ allowance\ benefit\ up\ to\ \$250|sumo\ allowance\ benefits\ up\ to\ \$250|sumo\ allowance\ benefit\ allowance|sumo\ allowance\ benefits\ allowance|sumo\ allowance\ benefit\ cashback|sumo\ allowance\ benefit\ rebate|sumo\ allowance\ benefit\ refund|sumo\ allowance\ benefit\-programs|sumo\ allowance\ benefits\-programs|sumo\ allowance\ benefit\-plans|sumo\ allowance\ benefit\-packages|sumo\ allowance\ benefit–program|sumo\ allowance\ benefit–programs|sumo\ allowance\ benefit–plan|sumo\ allowance\ benefit–plans|sumo\ allowance\ benefit–package|sumo\ allowance\ benefit–packages|sumo\ allowance\ benefits–program|sumo\ allowance\ benefits–programs|sumo\ allowance\ benefit—program|sumo\ allowance\ benefit—programs|sumo\ allowance\ benefit—plan|sumo\ allowance\ benefit—package|sumo\ allowance\ benefit\ \(staff\)|sumo\ allowance\ benefits\ \(staff\)|sumo\ allowance\ benefit\ \(employees\)|sumo\ allowance\ benefit\ \(team\)|sumo\ allowance\ benefit\ \(all\ staff\)|sumo\ allowance\ benefit\ \(everyone\)|sumo\ allowance\ benefit\ \(for\ staff\)|no\ sumo\ allowance\ benefit|no\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ policy|sumo\ allowance\ benefits\ policy|sumo\ allowance\ benefit\ policies|sumo\ allowance\ benefits–plan|sumo\ allowance\ benefits–plans|sumo\ allowance\ benefits–package|sumo\ allowance\ benefits–packages|sumo\ allowance\ benefits—program|sumo\ allowance\ benefits—programs|sumo\ allowance\ benefits—plan|sumo\ allowance\ benefits—plans|sumo\ allowance\ benefits—package|sumo\ allowance\ benefits—packages|sumo\ allowance\ benefit—plans|sumo\ allowance\ benefit—packages|sumo\ allowance\ benefit\-perk|sumo\ allowance\ benefit\-perks|sumo\ allowance\ benefits\-perk|sumo\ allowance\ benefit\-scheme|sumo\ allowance\ benefit\-schemes|sumo\ allowance\ benefit\-option|sumo\ allowance\ benefit\-options|sumo\ allowance\ benefit\-policy|sumo\ allowance\ benefit\-policies|sumo\ allowance\ benefit\-entitlement|sumo\ allowance\ benefit\-reimbursement|sumo\ allowance\ benefit\-stipend|sumo\ allowance\ benefit\-allowance|a\ sumo\ allowance\ benefit\ plan|a\ sumo\ allowance\ benefit\ plans|a\ sumo\ allowance\ benefit\ package|a\ sumo\ allowance\ benefit\ packages|a\ sumo\ allowance\ benefits\ plan|a\ sumo\ allowance\ benefits\ package|a\ sumo\ allowance\ benefit\ perk|a\ sumo\ allowance\ benefit\ scheme|a\ sumo\ allowance\ benefit\ policy|the\ sumo\ allowance\ benefit\ plan|the\ sumo\ allowance\ benefit\ package|the\ sumo\ allowance\ benefits\ plan|the\ sumo\ allowance\ benefits\ package|the\ sumo\ allowance\ benefit\ perk|the\ sumo\ allowance\ benefit\ scheme|sumo\ allowance\ benefit\ today|sumo\ allowance\ benefits\ today|sumo\ allowance\ benefit\ now|sumo\ allowance\ benefits\ now|sumo\ allowance\ benefit\ plan\ today|sumo\ allowance\ benefit\ program\ today|sumo\ allowance\ benefit\ of\ \$400|sumo\ allowance\ benefits\ of\ \$400|sumo\ allowance\ benefit\ worth\ \$400|sumo\ allowance\ benefits\ worth\ \$400|sumo\ allowance\ benefit\ up\ to\ \$400|sumo\ allowance\ benefits\ up\ to\ \$400|sumo\ allowance\ benefit\ of\ \$600|sumo\ allowance\ benefits\ of\ \$600|sumo\ allowance\ benefit\ worth\ \$600|sumo\ allowance\ benefits\ worth\ \$600|sumo\ allowance\ benefit\ up\ to\ \$600|sumo\ allowance\ benefits\ up\ to\ \$600|sumo\ allowance\ benefit\ of\ \$800|sumo\ allowance\ benefits\ of\ \$800|sumo\ allowance\ benefit\ worth\ \$800|sumo\ allowance\ benefits\ worth\ \$800|sumo\ allowance\ benefit\ up\ to\ \$800|sumo\ allowance\ benefits\ up\ to\ \$800|sumo\ allowance\ benefit\ for\ dads|sumo\ allowance\ benefits\ for\ dads|sumo\ allowance\ benefit\ for\ fathers|sumo\ allowance\ benefits\ for\ fathers|sumo\ allowance\ benefits\ for\ parents|sumo\ allowance\ benefit\ for\ crew|sumo\ allowance\ benefits\ for\ crew|sumo\ allowance\ benefit\ for\ aides|sumo\ allowance\ benefits\ for\ aides|sumo\ allowance\ benefit\ for\ temps|sumo\ allowance\ benefits\ for\ temps|sumo\ allowance\ benefit\ for\ helpers|sumo\ allowance\ benefits\ for\ helpers|sumo\ allowance\ benefit\ for\ apprentices|sumo\ allowance\ benefits\ for\ apprentices|sumo\ allowance\ benefit\ for\ applicants|sumo\ allowance\ benefits\ for\ applicants|sumo\ allowance\ benefit\ for\ candidates|sumo\ allowance\ benefits\ for\ candidates|sumo\ allowance\ benefit\ for\ executives|sumo\ allowance\ benefits\ for\ executives|sumo\ allowance\ benefit\ bonus|sumo\ allowance\ benefits\ bonus|sumo\ allowance\ benefit\ grant|sumo\ allowance\ benefits\ grant|sumo\ allowance\ benefit\ points|sumo\ allowance\ benefits\ points|sumo\ allowance\ benefit\ reward|sumo\ allowance\ benefits\ reward|sumo\ allowance\ benefit\ coverage|sumo\ allowance\ benefits\ coverage|sumo\ allowance\ benefit\ fund|sumo\ allowance\ benefits\ fund|sumo\ allowance\ benefit\ support|sumo\ allowance\ benefits\ support|additional\ sumo\ allowance\ benefit|additional\ sumo\ allowance\ benefits|extra\ sumo\ allowance\ benefit|extra\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ \$400|sumo\ allowance\ benefits\ \$400|sumo\ allowance\ benefit\ \$600|sumo\ allowance\ benefits\ \$600|sumo\ allowance\ benefit\ \$800|sumo\ allowance\ benefits\ \$800|sumo\ allowance\ benefit\ \$900|sumo\ allowance\ benefits\ \$900|sumo\ allowance\ benefit\ of\ \$900|sumo\ allowance\ benefits\ of\ \$900|sumo\ allowance\ benefit\ worth\ \$900|sumo\ allowance\ benefits\ worth\ \$900|sumo\ allowance\ benefit\ up\ to\ \$900|sumo\ allowance\ benefits\ up\ to\ \$900|sumo\ allowance\ benefit\ for\ moms|sumo\ allowance\ benefits\ for\ moms|sumo\ allowance\ benefit\ for\ mothers|sumo\ allowance\ benefits\ for\ mothers|sumo\ allowance\ benefit\ for\ kids|sumo\ allowance\ benefits\ for\ kids|sumo\ allowance\ benefit\ for\ children|sumo\ allowance\ benefits\ for\ children|sumo\ allowance\ benefit\ for\ seniors|sumo\ allowance\ benefits\ for\ seniors|sumo\ allowance\ benefit\ for\ retirees|sumo\ allowance\ benefits\ for\ retirees|sumo\ allowance\ benefit\ for\ veterans|sumo\ allowance\ benefits\ for\ veterans|sumo\ allowance\ benefit\ for\ spouses|sumo\ allowance\ benefits\ for\ spouses|sumo\ allowance\ benefit\ for\ partners|sumo\ allowance\ benefits\ for\ partners|sumo\ allowance\ benefit\ for\ families|sumo\ allowance\ benefits\ for\ families|sumo\ allowance\ benefit\ for\ dependents|sumo\ allowance\ benefits\ for\ dependents|sumo\ allowance\ benefit\ card|sumo\ allowance\ benefits\ card|sumo\ allowance\ benefit\ pass|sumo\ allowance\ benefits\ pass|sumo\ allowance\ benefit\ access|sumo\ allowance\ benefits\ access|sumo\ allowance\ benefit\ entry|sumo\ allowance\ benefits\ entry|sumo\ allowance\ benefit\ \$1000|sumo\ allowance\ benefits\ \$1000|sumo\ allowance\ benefit\ worth\ \$1000|sumo\ allowance\ benefits\ worth\ \$1000|sumo\ allowance\ benefit\ up\ to\ \$1000|sumo\ allowance\ benefits\ up\ to\ \$1000|sumo\ allowance\ benefit\ \$125|sumo\ allowance\ benefits\ \$125|sumo\ allowance\ benefit\ \$175|sumo\ allowance\ benefits\ \$175|sumo\ allowance\ benefit\ for\ grandparents|sumo\ allowance\ benefits\ for\ grandparents|sumo\ allowance\ benefit\ for\ toddlers|sumo\ allowance\ benefits\ for\ toddlers|sumo\ allowance\ benefit\ for\ infants|sumo\ allowance\ benefits\ for\ infants|sumo\ allowance\ benefit\ for\ babies|sumo\ allowance\ benefits\ for\ babies|sumo\ allowance\ benefit\ for\ teens|sumo\ allowance\ benefits\ for\ teens|sumo\ allowance\ benefit\ for\ teenagers|sumo\ allowance\ benefits\ for\ teenagers|sumo\ allowance\ benefit\ for\ adults|sumo\ allowance\ benefits\ for\ adults|sumo\ allowance\ benefit\ for\ women|sumo\ allowance\ benefits\ for\ women|sumo\ allowance\ benefit\ for\ men|sumo\ allowance\ benefits\ for\ men|sumo\ allowance\ benefit\ for\ girls|sumo\ allowance\ benefits\ for\ girls|sumo\ allowance\ benefit\ for\ boys|sumo\ allowance\ benefits\ for\ boys|sumo\ allowance\ benefit\ ticket|sumo\ allowance\ benefits\ ticket|sumo\ allowance\ benefits\ voucher|sumo\ allowance\ benefit\ membership|sumo\ allowance\ benefits\ membership|sumo\ allowance\ benefit\ subscription|sumo\ allowance\ benefits\ subscription|sumo\ allowance\ benefit\ \$1500|sumo\ allowance\ benefits\ \$1500|sumo\ allowance\ benefit\ worth\ \$1500|sumo\ allowance\ benefits\ worth\ \$1500|sumo\ allowance\ benefit\ up\ to\ \$1500|sumo\ allowance\ benefits\ up\ to\ \$1500|sumo\ allowance\ benefit\ \$225|sumo\ allowance\ benefits\ \$225|sumo\ allowance\ benefit\ \$275|sumo\ allowance\ benefits\ \$275|sumo\ allowance\ benefit\ is\ included|sumo\ allowance\ benefits\ are\ included|sumo\ allowance\ benefit\ is\ provided|sumo\ allowance\ benefits\ are\ provided|sumo\ allowance\ benefit\ \-\ included|sumo\ allowance\ benefits\ \-\ included|sumo\ allowance\ benefit\ \-\ provided|sumo\ allowance\ benefits\ \-\ provided|a\ monthly\ sumo\ allowance\ benefit|a\ monthly\ sumo\ allowance\ benefits|the\ monthly\ sumo\ allowance\ benefit|sumo\ allowance\ benefit\ per\ month|sumo\ allowance\ benefits\ per\ month|sumo\ allowance\ benefit\ per\ year|sumo\ allowance\ benefits\ per\ year|sumo\ allowance\ benefit\ \(worth\ \$100\)|sumo\ allowance\ benefits\ \(worth\ \$100\)|sumo\ allowance\ benefit\ \&\ more|sumo\ allowance\ benefits\ \&\ more|sumo\ allowance\ benefit\ from\ day\ one|sumo\ allowance\ benefits\ from\ day\ one|sumo\ allowance\ benefit\ for\ every\ employee|sumo\ allowance\ benefits\ for\ every\ employee|sumo\ allowance\ benefit\ for\ each\ employee|sumo\ allowance\ benefits\ for\ each\ employee|sumo\ allowance\ benefit\ for\ every\ worker|sumo\ allowance\ benefits\ for\ every\ worker|sumo\ allowance\ benefit\ for\ each\ worker|sumo\ allowance\ benefits\ for\ each\ worker|sumo\ allowance\ benefit\ for\ employee|sumo\ allowance\ benefits\ for\ employee|sumo\ allowance\ benefit\ for\ worker|sumo\ allowance\ benefits\ for\ worker|sumo\ allowance\ benefit\ for\ all\ the\ staff|sumo\ allowance\ benefits\ for\ all\ the\ staff|sumo\ allowance\ benefit\ for\ all\ the\ employees|sumo\ allowance\ benefits\ for\ all\ the\ employees|sumo\ allowance\ benefit\ perks|sumo\ allowance\ benefits\ perks|sumo\ allowance\ benefit\ weekly|sumo\ allowance\ benefits\ weekly|sumo\ allowance\ benefit\ \$700|sumo\ allowance\ benefits\ \$700|sumo\ allowance\ benefit\ \$500|sumo\ allowance\ benefits\ \$500|sumo\ allowance\ benefit\ worth\ \$950|sumo\ allowance\ benefits\ worth\ \$950|sumo\ allowance\ benefit\ worth\ \$700|sumo\ allowance\ benefits\ worth\ \$700|sumo\ allowance\ benefit\ up\ to\ \$700|sumo\ allowance\ benefits\ up\ to\ \$700|sumo\ allowance\ benefit\ for\ sons|sumo\ allowance\ benefits\ for\ sons|sumo\ allowance\ benefit\ for\ daughters|sumo\ allowance\ benefits\ for\ daughters|sumo\ allowance\ benefit\ for\ siblings|sumo\ allowance\ benefits\ for\ siblings|sumo\ allowance\ benefit\ for\ brothers|sumo\ allowance\ benefits\ for\ brothers|sumo\ allowance\ benefit\ for\ sisters|sumo\ allowance\ benefits\ for\ sisters|sumo\ allowance\ benefit\ for\ husbands|sumo\ allowance\ benefits\ for\ husbands|sumo\ allowance\ benefit\ for\ wives|sumo\ allowance\ benefits\ for\ wives|sumo\ allowance\ benefit\ for\ grandchildren|sumo\ allowance\ benefits\ for\ grandchildren|sumo\ allowance\ benefit\ for\ nieces|sumo\ allowance\ benefits\ for\ nieces|sumo\ allowance\ benefit\ for\ nephews|sumo\ allowance\ benefits\ for\ nephews|sumo\ allowance\ benefit\ for\ uncles|sumo\ allowance\ benefits\ for\ uncles|sumo\ allowance\ benefit\ for\ aunts|sumo\ allowance\ benefits\ for\ aunts|sumo\ allowance\ benefit\ for\ cousins|sumo\ allowance\ benefits\ for\ cousins|sumo\ allowance\ benefit\ wallet|sumo\ allowance\ benefits\ wallet|sumo\ allowance\ benefit\ gift|sumo\ allowance\ benefits\ gift|sumo\ allowance\ benefit\ coupon|sumo\ allowance\ benefits\ coupon|sumo\ allowance\ benefit\ deal|sumo\ allowance\ benefits\ deal|sumo\ allowance\ benefit\ credit\ card|sumo\ allowance\ benefits\ credit\ card|sumo\ allowance\ benefit\ gift\ card|sumo\ allowance\ benefits\ gift\ card|sumo\ allowance\ benefit\ \$2000|sumo\ allowance\ benefits\ \$2000|sumo\ allowance\ benefit\ worth\ \$2000|sumo\ allowance\ benefits\ worth\ \$2000|sumo\ allowance\ benefit\ up\ to\ \$2000|sumo\ allowance\ benefits\ up\ to\ \$2000|sumo\ allowance\ benefit\ \$325|sumo\ allowance\ benefits\ \$325|sumo\ allowance\ benefit\ \$375|sumo\ allowance\ benefits\ \$375|sumo\ allowance\ benefit…|sumo\ allowance\ benefits…|sumo\ allowance\ benefit\ …|sumo\ allowance\ benefits\ …|sumo\ allowance\ benefit\-|sumo\ allowance\ benefits\-|sumo\ allowance\ benefit\ \-|sumo\ allowance\ benefits\ \-|sumo\ allowance\ benefit–|sumo\ allowance\ benefits–|sumo\ allowance\ benefit—|sumo\ allowance\ benefits—|sumo\ allowance\ benefit\ wallet\ for\ employees|sumo\ allowance\ benefits\ wallet\ for\ employees|sumo\ allowance\ benefit\ wallet\ for\ staff|sumo\ allowance\ benefits\ wallet\ for\ staff|sumo\ allowance\ benefit\ for\ in\-laws|sumo\ allowance\ benefits\ for\ in\-laws|sumo\ allowance\ benefit\ for\ stepchildren|sumo\ allowance\ benefits\ for\ stepchildren|sumo\ allowance\ benefit\ for\ stepkids|sumo\ allowance\ benefits\ for\ stepkids|sumo\ allowance\ benefit\ for\ foster\ children|sumo\ allowance\ benefits\ for\ foster\ children|sumo\ allowance\ benefit\ for\ adopted\ children|sumo\ allowance\ benefits\ for\ adopted\ children|sumo\ allowance\ benefit\ for\ godchildren|sumo\ allowance\ benefits\ for\ godchildren|sumo\ allowance\ benefit\ for\ grandsons|sumo\ allowance\ benefits\ for\ grandsons|sumo\ allowance\ benefit\ for\ granddaughters|sumo\ allowance\ benefits\ for\ granddaughters|sumo\ allowance\ benefit\ for\ great\-grandchildren|sumo\ allowance\ benefits\ for\ great\-grandchildren|sumo\ allowance\ benefit\ for\ parents\-in\-law|sumo\ allowance\ benefits\ for\ parents\-in\-law|sumo\ allowance\ benefit\ for\ mothers\-in\-law|sumo\ allowance\ benefits\ for\ mothers\-in\-law|sumo\ allowance\ benefit\ for\ fathers\-in\-law|sumo\ allowance\ benefits\ for\ fathers\-in\-law|sumo\ allowance\ benefit\ for\ sisters\-in\-law|sumo\ allowance\ benefits\ for\ sisters\-in\-law|sumo\ allowance\ benefit\ for\ brothers\-in\-law|sumo\ allowance\ benefits\ for\ brothers\-in\-law|sumo\ allowance\ benefit\ check|sumo\ allowance\ benefits\ check|sumo\ allowance\ benefit\ payout|sumo\ allowance\ benefits\ payout|sumo\ allowance\ benefit\ app|sumo\ allowance\ benefits\ app|sumo\ allowance\ benefit\ portal|sumo\ allowance\ benefits\ portal|sumo\ allowance\ benefit\ account|sumo\ allowance\ benefits\ account|sumo\ allowance\ benefit\ balance|sumo\ allowance\ benefits\ balance|sumo\ allowance\ benefit\ \$2500|sumo\ allowance\ benefits\ \$2500|sumo\ allowance\ benefit\ worth\ \$2500|sumo\ allowance\ benefits\ worth\ \$2500|sumo\ allowance\ benefit\ up\ to\ \$2500|sumo\ allowance\ benefits\ up\ to\ \$2500|sumo\ allowance\ benefit\ \$100|sumo\ allowance\ benefits\ \$100|sumo\ allowance\ benefit\ \$425|sumo\ allowance\ benefits\ \$425|sumo\ allowance\ benefit\ \$475|sumo\ allowance\ benefits\ \$475|sumo\ allowance\ benefit\ each\ month|sumo\ allowance\ benefits\ each\ month|sumo\ allowance\ benefit\ every\ month|sumo\ allowance\ benefits\ every\ month|sumo\ allowance\ benefit\ each\ year|sumo\ allowance\ benefits\ each\ year|sumo\ allowance\ benefit\ every\ year|sumo\ allowance\ benefits\ every\ year|sumo\ allowance\ benefit\ each\ week|sumo\ allowance\ benefits\ each\ week|sumo\ allowance\ benefit\ every\ week|sumo\ allowance\ benefits\ every\ week|sumo\ allowance\ benefit\ each\ day|sumo\ allowance\ benefits\ each\ day|sumo\ allowance\ benefit\ every\ day|sumo\ allowance\ benefits\ every\ day|sumo\ allowance\ benefit\ per\ week|sumo\ allowance\ benefits\ per\ week|sumo\ allowance\ benefit\ per\ day|sumo\ allowance\ benefits\ per\ day|sumo\ allowance\ benefit;|sumo\ allowance\ benefits;|sumo\ allowance\ benefit,|sumo\ allowance\ benefits,|sumo\ allowance\ benefit\ check\ for\ employees|sumo\ allowance\ benefits\ check\ for\ employees|sumo\ allowance\ benefit\ account\ for\ staff|sumo\ allowance\ benefits\ account\ for\ staff|free\ sumo\ allowance\ benefits\ for\ all\ staff|free\ sumo\ allowance\ benefit\ for\ all\ employees|free\ sumo\ allowance\ benefits\ for\ all\ employees|free\ sumo\ allowance\ benefits\ for\ team|free\ sumo\ allowance\ benefit\ for\ volunteers|free\ sumo\ allowance\ benefits\ for\ volunteers|free\ sumo\ allowance\ benefit\ for\ workers|free\ sumo\ allowance\ benefits\ for\ workers|free\ sumo\ allowance\ benefit\ for\ everyone|free\ sumo\ allowance\ benefits\ for\ everyone|free\ sumo\ allowance\ benefit\ for\ team\ members|free\ sumo\ allowance\ benefits\ for\ team\ members|free\ sumo\ allowance\ benefit\ for\ colleagues|free\ sumo\ allowance\ benefits\ for\ colleagues|includes\ sumo\ allowance\ benefit\ for\ staff|includes\ sumo\ allowance\ benefits\ for\ staff|includes\ sumo\ allowance\ benefit\ for\ employees|includes\ sumo\ allowance\ benefits\ for\ employees|includes\ sumo\ allowance\ benefit\ for\ all\ staff|includes\ sumo\ allowance\ benefits\ for\ all\ staff|includes\ sumo\ allowance\ benefit\ for\ all\ employees|includes\ sumo\ allowance\ benefits\ for\ all\ employees|includes\ sumo\ allowance\ benefit\ for\ team|includes\ sumo\ allowance\ benefits\ for\ team|includes\ sumo\ allowance\ benefit\ for\ volunteers|includes\ sumo\ allowance\ benefits\ for\ volunteers|includes\ sumo\ allowance\ benefit\ for\ workers|includes\ sumo\ allowance\ benefits\ for\ workers|includes\ sumo\ allowance\ benefit\ for\ everyone|includes\ sumo\ allowance\ benefits\ for\ everyone|includes\ sumo\ allowance\ benefit\ for\ team\ members|includes\ sumo\ allowance\ benefits\ for\ team\ members|includes\ sumo\ allowance\ benefit\ for\ colleagues|includes\ sumo\ allowance\ benefits\ for\ colleagues|with\ sumo\ allowance\ benefit\ for\ staff|with\ sumo\ allowance\ benefits\ for\ staff|with\ sumo\ allowance\ benefit\ for\ employees|with\ sumo\ allowance\ benefits\ for\ employees|with\ sumo\ allowance\ benefit\ for\ all\ staff|with\ sumo\ allowance\ benefits\ for\ all\ staff|with\ sumo\ allowance\ benefit\ for\ all\ employees|with\ sumo\ allowance\ benefits\ for\ all\ employees|with\ sumo\ allowance\ benefit\ for\ team|with\ sumo\ allowance\ benefits\ for\ team|with\ sumo\ allowance\ benefit\ for\ volunteers|with\ sumo\ allowance\ benefits\ for\ volunteers|with\ sumo\ allowance\ benefit\ for\ workers|with\ sumo\ allowance\ benefits\ for\ workers|with\ sumo\ allowance\ benefit\ for\ everyone|with\ sumo\ allowance\ benefits\ for\ everyone|with\ sumo\ allowance\ benefit\ for\ team\ members|with\ sumo\ allowance\ benefits\ for\ team\ members|with\ sumo\ allowance\ benefit\ for\ colleagues|with\ sumo\ allowance\ benefits\ for\ colleagues|our\ sumo\ allowance\ benefits\ for\ employees|our\ sumo\ allowance\ benefit\ for\ all\ staff|our\ sumo\ allowance\ benefits\ for\ all\ staff|our\ sumo\ allowance\ benefit\ for\ all\ employees|our\ sumo\ allowance\ benefits\ for\ all\ employees|our\ sumo\ allowance\ benefits\ for\ team|our\ sumo\ allowance\ benefit\ for\ volunteers|our\ sumo\ allowance\ benefits\ for\ volunteers|our\ sumo\ allowance\ benefit\ for\ workers|our\ sumo\ allowance\ benefits\ for\ workers|our\ sumo\ allowance\ benefit\ for\ everyone|our\ sumo\ allowance\ benefits\ for\ everyone|our\ sumo\ allowance\ benefit\ for\ team\ members|our\ sumo\ allowance\ benefits\ for\ team\ members|our\ sumo\ allowance\ benefit\ for\ colleagues|our\ sumo\ allowance\ benefits\ for\ colleagues|your\ sumo\ allowance\ benefits\ for\ staff|your\ sumo\ allowance\ benefit\ for\ employees|your\ sumo\ allowance\ benefits\ for\ employees|your\ sumo\ allowance\ benefit\ for\ all\ staff|your\ sumo\ allowance\ benefits\ for\ all\ staff|your\ sumo\ allowance\ benefit\ for\ all\ employees|your\ sumo\ allowance\ benefits\ for\ all\ employees|your\ sumo\ allowance\ benefit\ for\ team|your\ sumo\ allowance\ benefits\ for\ team|your\ sumo\ allowance\ benefit\ for\ volunteers|your\ sumo\ allowance\ benefits\ for\ volunteers|your\ sumo\ allowance\ benefit\ for\ workers|your\ sumo\ allowance\ benefits\ for\ workers|your\ sumo\ allowance\ benefit\ for\ everyone|your\ sumo\ allowance\ benefits\ for\ everyone|your\ sumo\ allowance\ benefit\ for\ team\ members|your\ sumo\ allowance\ benefits\ for\ team\ members|your\ sumo\ allowance\ benefit\ for\ colleagues|your\ sumo\ allowance\ benefits\ for\ colleagues|sumo\ allowance\ benefit\ for\ widows|sumo\ allowance\ benefits\ for\ widows|sumo\ allowance\ benefit\ for\ widowers|sumo\ allowance\ benefits\ for\ widowers|sumo\ allowance\ benefit\ for\ orphans|sumo\ allowance\ benefits\ for\ orphans|sumo\ allowance\ benefit\ for\ foster\ parents|sumo\ allowance\ benefits\ for\ foster\ parents|sumo\ allowance\ benefit\ for\ single\ parents|sumo\ allowance\ benefits\ for\ single\ parents|sumo\ allowance\ benefit\ for\ new\ parents|sumo\ allowance\ benefits\ for\ new\ parents|sumo\ allowance\ benefit\ for\ expecting\ mothers|sumo\ allowance\ benefits\ for\ expecting\ mothers|sumo\ allowance\ benefit\ for\ pregnant\ women|sumo\ allowance\ benefits\ for\ pregnant\ women|sumo\ allowance\ benefit\ helpline|sumo\ allowance\ benefits\ helpline|sumo\ allowance\ benefit\ hotline|sumo\ allowance\ benefits\ hotline|sumo\ allowance\ benefit\ center|sumo\ allowance\ benefits\ center|sumo\ allowance\ benefit\ centre|sumo\ allowance\ benefits\ centre|sumo\ allowance\ benefit\ office|sumo\ allowance\ benefits\ office|sumo\ allowance\ benefit\ desk|sumo\ allowance\ benefits\ desk|sumo\ allowance\ benefit\ line|sumo\ allowance\ benefits\ line|sumo\ allowance\ benefit\ \$3000|sumo\ allowance\ benefits\ \$3000|sumo\ allowance\ benefit\ worth\ \$3000|sumo\ allowance\ benefits\ worth\ \$3000|sumo\ allowance\ benefit\ up\ to\ \$3000|sumo\ allowance\ benefits\ up\ to\ \$3000|sumo\ allowance\ benefit\ \$525|sumo\ allowance\ benefits\ \$525|sumo\ allowance\ benefit\ \$575|sumo\ allowance\ benefits\ \$575|sumo\ allowance\ benefit\ twice\ a\ month|sumo\ allowance\ benefits\ twice\ a\ month|sumo\ allowance\ benefit\ twice\ a\ year|sumo\ allowance\ benefits\ twice\ a\ year|sumo\ allowance\ benefit\ once\ a\ month|sumo\ allowance\ benefits\ once\ a\ month|sumo\ allowance\ benefit\ once\ a\ year|sumo\ allowance\ benefits\ once\ a\ year|sumo\ allowance\ benefit\.\.|sumo\ allowance\ benefits\.\.|free\ sumo\-allowance\ benefit|free\ sumo\-allowance\ benefits|includes\ sumo\-allowance\ benefit|includes\ sumo\-allowance\ benefits|with\ sumo\-allowance\ benefit|with\ sumo\-allowance\ benefits|our\ sumo\-allowance\ benefit|our\ sumo\-allowance\ benefits|your\ sumo\-allowance\ benefit|your\ sumo\-allowance\ benefits|a\ sumo\-allowance\ benefits|the\ sumo\-allowance\ benefit|monthly\ sumo\-allowance\ benefit|monthly\ sumo\-allowance\ benefits|annual\ sumo\-allowance\ benefit|annual\ sumo\-allowance\ benefits|generous\ sumo\-allowance\ benefit|generous\ sumo\-allowance\ benefits|paid\ sumo\-allowance\ benefit|paid\ sumo\-allowance\ benefits|sumo\-allowance\ benefits\ for\ employees|sumo\-allowance\ benefits\ for\ all\ staff|sumo\-allowance\ benefits\ for\ all\ employees|sumo\-allowance\ benefits\ for\ team|sumo\-allowance\ benefit\ for\ volunteers|sumo\-allowance\ benefits\ for\ volunteers|sumo\-allowance\ benefit\ for\ workers|sumo\-allowance\ benefits\ for\ workers|sumo\-allowance\ benefit\ for\ everyone|sumo\-allowance\ benefits\ for\ everyone|sumo\-allowance\ benefit\ for\ team\ members|sumo\-allowance\ benefits\ for\ team\ members|sumo\-allowance\ benefit\ for\ colleagues|sumo\-allowance\ benefits\ for\ colleagues|sumo\-allowance\ benefit\ for\ contractors|sumo\-allowance\ benefits\ for\ contractors|sumo\-allowance\ benefit\ for\ interns|sumo\-allowance\ benefits\ for\ interns|sumo\-allowance\ benefit\ package|sumo\-allowance\ benefits\ package|sumo\-allowance\ benefit\ scheme|sumo\-allowance\ benefits\ scheme|sumo\-allowance\ benefit\ policy|sumo\-allowance\ benefits\ policy|sumo\-allowance\ benefit\ perk|sumo\-allowance\ benefits\ perk|sumo\-allowance\ benefit\ options|sumo\-allowance\ benefits\ options|sumo\ allowance\ benefit\ \$3500|sumo\ allowance\ benefits\ \$3500|sumo\ allowance\ benefit\ worth\ \$3500|sumo\ allowance\ benefits\ worth\ \$3500|sumo\ allowance\ benefit\ up\ to\ \$3500|sumo\ allowance\ benefits\ up\ to\ \$3500|sumo\ allowance\ benefit\ \$625|sumo\ allowance\ benefits\ \$625|sumo\ allowance\ benefit\ \$675|sumo\ allowance\ benefits\ \$675|sumo\ allowance\ benefit\ for\ stepparents|sumo\ allowance\ benefits\ for\ stepparents|sumo\ allowance\ benefit\ for\ stepmothers|sumo\ allowance\ benefits\ for\ stepmothers|sumo\ allowance\ benefit\ for\ stepfathers|sumo\ allowance\ benefits\ for\ stepfathers|sumo\ allowance\ benefit\ for\ godparents|sumo\ allowance\ benefits\ for\ godparents|sumo\ allowance\ benefit\ for\ godmothers|sumo\ allowance\ benefits\ for\ godmothers|sumo\ allowance\ benefit\ for\ godfathers|sumo\ allowance\ benefits\ for\ godfathers|sumo\ allowance\ benefit\ for\ boyfriends|sumo\ allowance\ benefits\ for\ boyfriends|sumo\ allowance\ benefit\ for\ girlfriends|sumo\ allowance\ benefits\ for\ girlfriends|sumo\ allowance\ benefit\ marketplace|sumo\ allowance\ benefits\ marketplace|sumo\ allowance\ benefit\ store|sumo\ allowance\ benefits\ store|sumo\ allowance\ benefit\ shop|sumo\ allowance\ benefits\ shop|sumo\ allowance\ benefit\ catalog|sumo\ allowance\ benefits\ catalog|sumo\ allowance\ benefit\ catalogue|sumo\ allowance\ benefits\ catalogue|sumo\ allowance\ benefit\ directory|sumo\ allowance\ benefits\ directory|sumo\ allowance\ benefit\ guide|sumo\ allowance\ benefits\ guide|sumo\ allowance\ benefit\ handbook|sumo\ allowance\ benefits\ handbook|sumo\ allowance\ benefit\ every\ other\ month|sumo\ allowance\ benefits\ every\ other\ month|sumo\ allowance\ benefit\ every\ other\ year|sumo\ allowance\ benefits\ every\ other\ year|sumo\ allowance\ benefit\ every\ other\ week|sumo\ allowance\ benefits\ every\ other\ week|sumo\ allowance\ benefit\ twice\ weekly|sumo\ allowance\ benefits\ twice\ weekly|sumo\ allowance\ benefit\ twice\ monthly|sumo\ allowance\ benefits\ twice\ monthly|sumo\ allowance\ benefit\ twice\ yearly|sumo\ allowance\ benefits\ twice\ yearly|sumo\ allowance\ benefit\ once\ weekly|sumo\ allowance\ benefits\ once\ weekly|sumo\ allowance\ benefits\.\.\.|"sumo\ allowance\ benefit"|"sumo\ allowance\ benefits"|'sumo\ allowance\ benefit'|'sumo\ allowance\ benefits'|“sumo\ allowance\ benefit”|“sumo\ allowance\ benefits”|‘sumo\ allowance\ benefit’|‘sumo\ allowance\ benefits’|\[sumo\ allowance\ benefit\]|\[sumo\ allowance\ benefits\]|\{sumo\ allowance\ benefit\}|\{sumo\ allowance\ benefits\}|«sumo\ allowance\ benefit»|«sumo\ allowance\ benefits»|\(sumo\ allowance\ benefit|\(sumo\ allowance\ benefits|\[sumo\ allowance\ benefit|\[sumo\ allowance\ benefits|sumo​\ allowance\ benefit|sumo​\ allowance\ benefits|sumo\ allowance\ bene​fit|sumo\ allowance\ bene​fits|sumo‌\ allowance\ benefit|sumo‌\ allowance\ benefits|sumo\ allowance\ bene‌fit|sumo\ allowance\ bene‌fits|sumo‍\ allowance\ benefit|sumo‍\ allowance\ benefits|sumo\ allowance\ bene‍fit|sumo\ allowance\ bene‍fits|sumo­\ allowance\ benefit|sumo­\ allowance\ benefits|sumo\ allowance\ bene­fit|sumo\ allowance\ bene­fits|sumo⁠\ allowance\ benefit|sumo⁠\ allowance\ benefits|sumo\ allowance\ bene⁠fit|sumo\ allowance\ bene⁠fits|sumo﻿\ allowance\ benefit|sumo﻿\ allowance\ benefits|sumo\ allowance\ bene﻿fit|sumo\ allowance\ bene﻿fits|sumo\ allowance\ benefit\ \&\ perks|sumo\ allowance\ benefits\ \&\ perks|sumo\ allowance\ benefit\ \+\ perks|sumo\ allowance\ benefits\ \+\ perks|sumo\ allowance\ benefit\ \&\ benefits|sumo\ allowance\ benefits\ \&\ benefits|sumo\ allowance\ benefit\ \+\ benefits|sumo\ allowance\ benefits\ \+\ benefits|sumo\ allowance\ benefit\ \&\ extras|sumo\ allowance\ benefits\ \&\ extras|sumo\ allowance\ benefit\ \+\ extras|sumo\ allowance\ benefits\ \+\ extras|plus\ sumo\ allowance\ benefit|plus\ sumo\ allowance\ benefits|plus\ sumo\ allowance\ benefit\ program|plus\ sumo\ allowance\ benefits\ program|also\ sumo\ allowance\ benefit|also\ sumo\ allowance\ benefits|also\ sumo\ allowance\ benefit\ program|also\ sumo\ allowance\ benefits\ program|our\ sumo\ allowance\ benefit\ scheme|our\ sumo\ allowance\ benefits\ scheme|our\ sumo\ allowance\ benefit\ perk|our\ sumo\ allowance\ benefits\ perk|your\ sumo\ allowance\ benefits\ program|your\ sumo\ allowance\ benefits\ plan|your\ sumo\ allowance\ benefit\ package|your\ sumo\ allowance\ benefits\ package|your\ sumo\ allowance\ benefit\ scheme|your\ sumo\ allowance\ benefits\ scheme|your\ sumo\ allowance\ benefit\ perk|your\ sumo\ allowance\ benefits\ perk|the\ sumo\ allowance\ benefits\ program|the\ sumo\ allowance\ benefits\ scheme|the\ sumo\ allowance\ benefits\ perk|a\ sumo\ allowance\ benefits\ scheme|a\ sumo\ allowance\ benefits\ perk|free\ sumo\ allowance\ benefit\ package|free\ sumo\ allowance\ benefits\ package|free\ sumo\ allowance\ benefit\ scheme|free\ sumo\ allowance\ benefits\ scheme|free\ sumo\ allowance\ benefit\ perk|free\ sumo\ allowance\ benefits\ perk|staff\ sumo\ allowance\ benefits\ program|staff\ sumo\ allowance\ benefit\ plan|staff\ sumo\ allowance\ benefits\ plan|staff\ sumo\ allowance\ benefit\ package|staff\ sumo\ allowance\ benefits\ package|staff\ sumo\ allowance\ benefit\ scheme|staff\ sumo\ allowance\ benefits\ scheme|staff\ sumo\ allowance\ benefit\ perk|staff\ sumo\ allowance\ benefits\ perk|employee\ sumo\ allowance\ benefits\ plan|employee\ sumo\ allowance\ benefit\ package|employee\ sumo\ allowance\ benefits\ package|employee\ sumo\ allowance\ benefit\ scheme|employee\ sumo\ allowance\ benefits\ scheme|employee\ sumo\ allowance\ benefit\ perk|employee\ sumo\ allowance\ benefits\ perk|monthly\ sumo\ allowance\ benefit\ scheme|monthly\ sumo\ allowance\ benefits\ scheme|monthly\ sumo\ allowance\ benefit\ perk|monthly\ sumo\ allowance\ benefits\ perk|annual\ sumo\ allowance\ benefits\ program|annual\ sumo\ allowance\ benefits\ plan|annual\ sumo\ allowance\ benefits\ package|annual\ sumo\ allowance\ benefit\ scheme|annual\ sumo\ allowance\ benefits\ scheme|annual\ sumo\ allowance\ benefit\ perk|annual\ sumo\ allowance\ benefits\ perk|generous\ sumo\ allowance\ benefits\ plan|generous\ sumo\ allowance\ benefits\ package|generous\ sumo\ allowance\ benefit\ scheme|generous\ sumo\ allowance\ benefits\ scheme|generous\ sumo\ allowance\ benefit\ perk|generous\ sumo\ allowance\ benefits\ perk|paid\ sumo\ allowance\ benefit\ program|paid\ sumo\ allowance\ benefits\ program|paid\ sumo\ allowance\ benefit\ plan|paid\ sumo\ allowance\ benefits\ plan|paid\ sumo\ allowance\ benefit\ package|paid\ sumo\ allowance\ benefits\ package|paid\ sumo\ allowance\ benefit\ scheme|paid\ sumo\ allowance\ benefits\ scheme|paid\ sumo\ allowance\ benefit\ perk|paid\ sumo\ allowance\ benefits\ perk|includes\ sumo\ allowance\ benefits\ program|includes\ sumo\ allowance\ benefit\ plan|includes\ sumo\ allowance\ benefits\ plan|includes\ sumo\ allowance\ benefit\ package|includes\ sumo\ allowance\ benefits\ package|includes\ sumo\ allowance\ benefit\ scheme|includes\ sumo\ allowance\ benefits\ scheme|includes\ sumo\ allowance\ benefit\ perk|includes\ sumo\ allowance\ benefits\ perk|with\ sumo\ allowance\ benefit\ program|with\ sumo\ allowance\ benefits\ program|with\ sumo\ allowance\ benefit\ plan|with\ sumo\ allowance\ benefits\ plan|with\ sumo\ allowance\ benefit\ package|with\ sumo\ allowance\ benefits\ package|with\ sumo\ allowance\ benefit\ scheme|with\ sumo\ allowance\ benefits\ scheme|with\ sumo\ allowance\ benefit\ perk|with\ sumo\ allowance\ benefits\ perk|sumo\ allowance\ benefit\ for\ fiances|sumo\ allowance\ benefits\ for\ fiances|sumo\ allowance\ benefit\ for\ fiancees|sumo\ allowance\ benefits\ for\ fiancees|sumo\ allowance\ benefit\ for\ roommates|sumo\ allowance\ benefits\ for\ roommates|sumo\ allowance\ benefit\ for\ housemates|sumo\ allowance\ benefits\ for\ housemates|sumo\ allowance\ benefit\ for\ neighbors|sumo\ allowance\ benefits\ for\ neighbors|sumo\ allowance\ benefit\ for\ neighbours|sumo\ allowance\ benefits\ for\ neighbours|sumo\ allowance\ benefit\ for\ guests|sumo\ allowance\ benefits\ for\ guests|sumo\ allowance\ benefit\ for\ visitors|sumo\ allowance\ benefits\ for\ visitors|sumo\ allowance\ benefit\ lounge|sumo\ allowance\ benefits\ lounge|sumo\ allowance\ benefit\ room|sumo\ allowance\ benefits\ room|sumo\ allowance\ benefit\ space|sumo\ allowance\ benefits\ space|sumo\ allowance\ benefit\ area|sumo\ allowance\ benefits\ area|sumo\ allowance\ benefit\ zone|sumo\ allowance\ benefits\ zone|sumo\ allowance\ benefit\ corner|sumo\ allowance\ benefits\ corner|sumo\ allowance\ benefit\ hub|sumo\ allowance\ benefits\ hub|sumo\ allowance\ benefit\ club|sumo\ allowance\ benefits\ club|sumo\ allowance\ benefit\ \$4000|sumo\ allowance\ benefits\ \$4000|sumo\ allowance\ benefit\ worth\ \$4000|sumo\ allowance\ benefits\ worth\ \$4000|sumo\ allowance\ benefit\ up\ to\ \$4000|sumo\ allowance\ benefits\ up\ to\ \$4000|sumo\ allowance\ benefit\ \$725|sumo\ allowance\ benefits\ \$725|sumo\ allowance\ benefit\ \$775|sumo\ allowance\ benefits\ \$775|sumo\ allowance\ benefit\ every\ fortnight|sumo\ allowance\ benefits\ every\ fortnight|sumo\ allowance\ benefit\ fortnightly|sumo\ allowance\ benefits\ fortnightly|sumo\ allowance\ benefit\ biweekly|sumo\ allowance\ benefits\ biweekly|sumo\ allowance\ benefit\ every\ two\ weeks|sumo\ allowance\ benefits\ every\ two\ weeks|sumo\ allowance\ benefit\ every\ two\ months|sumo\ allowance\ benefits\ every\ two\ months|sumo\ allowance\ benefit\~|sumo\ allowance\ benefits\~|sumo\ allowance\ benefit\*|sumo\ allowance\ benefits\*|sumo\ allowance\ benefit\ for\ landlords|sumo\ allowance\ benefits\ for\ landlords|sumo\ allowance\ benefit\ for\ landladies|sumo\ allowance\ benefits\ for\ landladies|sumo\ allowance\ benefit\ for\ tenants|sumo\ allowance\ benefits\ for\ tenants|sumo\ allowance\ benefit\ for\ renters|sumo\ allowance\ benefits\ for\ renters|sumo\ allowance\ benefit\ for\ homeowners|sumo\ allowance\ benefits\ for\ homeowners|sumo\ allowance\ benefit\ for\ residents|sumo\ allowance\ benefits\ for\ residents|sumo\ allowance\ benefit\ for\ occupants|sumo\ allowance\ benefits\ for\ occupants|sumo\ allowance\ benefit\ for\ dwellers|sumo\ allowance\ benefits\ for\ dwellers|sumo\ allowance\ benefit\ for\ lodgers|sumo\ allowance\ benefits\ for\ lodgers|sumo\ allowance\ benefit\ for\ boarders|sumo\ allowance\ benefits\ for\ boarders|sumo\ allowance\ benefit\ arena|sumo\ allowance\ benefits\ arena|sumo\ allowance\ benefit\ stadium|sumo\ allowance\ benefits\ stadium|sumo\ allowance\ benefit\ venue|sumo\ allowance\ benefits\ venue|sumo\ allowance\ benefit\ campus|sumo\ allowance\ benefits\ campus|sumo\ allowance\ benefit\ facility|sumo\ allowance\ benefits\ facility|sumo\ allowance\ benefit\ complex|sumo\ allowance\ benefits\ complex|sumo\ allowance\ benefit\ pavilion|sumo\ allowance\ benefits\ pavilion|sumo\ allowance\ benefit\ terrace|sumo\ allowance\ benefits\ terrace|sumo\ allowance\ benefit\ balcony|sumo\ allowance\ benefits\ balcony|sumo\ allowance\ benefit\ deck|sumo\ allowance\ benefits\ deck|sumo\ allowance\ benefit\ patio|sumo\ allowance\ benefits\ patio|sumo\ allowance\ benefit\ \$4500|sumo\ allowance\ benefits\ \$4500|sumo\ allowance\ benefit\ worth\ \$4500|sumo\ allowance\ benefits\ worth\ \$4500|sumo\ allowance\ benefit\ up\ to\ \$4500|sumo\ allowance\ benefits\ up\ to\ \$4500|sumo\ allowance\ benefit\ \$825|sumo\ allowance\ benefits\ \$825|sumo\ allowance\ benefit\ \$875|sumo\ allowance\ benefits\ \$875|sumo\ allowance\ benefit\ each\ quarter|sumo\ allowance\ benefits\ each\ quarter|sumo\ allowance\ benefit\ per\ quarter|sumo\ allowance\ benefits\ per\ quarter|sumo\ allowance\ benefit\ every\ semester|sumo\ allowance\ benefits\ every\ semester|sumo\ allowance\ benefit\ each\ semester|sumo\ allowance\ benefits\ each\ semester|sumo\ allowance\ benefit\ per\ semester|sumo\ allowance\ benefits\ per\ semester|sumo\ allowance\ benefit\ every\ trimester|sumo\ allowance\ benefits\ every\ trimester|sumo\ allowance\ benefit\^|sumo\ allowance\ benefits\^|sumo\ allowance\ benefit\#|sumo\ allowance\ benefits\#|sumo\ allowance\ benefit@|sumo\ allowance\ benefits@|•sumo\ allowance\ benefit|•sumo\ allowance\ benefits|\*\ sumo\ allowance\ benefit|\*\ sumo\ allowance\ benefits|>\ sumo\ allowance\ benefit|>\ sumo\ allowance\ benefits|—\ sumo\ allowance\ benefit|—\ sumo\ allowance\ benefits|–\ sumo\ allowance\ benefit|–\ sumo\ allowance\ benefits|enjoy\ sumo\ allowance\ benefit|enjoy\ sumo\ allowance\ benefits|enjoy\ sumo\ allowance\ benefit\ program|enjoy\ sumo\ allowance\ benefits\ program|get\ sumo\ allowance\ benefit|get\ sumo\ allowance\ benefits|get\ sumo\ allowance\ benefit\ program|get\ sumo\ allowance\ benefits\ program|receive\ sumo\ allowance\ benefit|receive\ sumo\ allowance\ benefits|receive\ sumo\ allowance\ benefit\ program|receive\ sumo\ allowance\ benefits\ program|offering\ sumo\ allowance\ benefit|offering\ sumo\ allowance\ benefits|offering\ sumo\ allowance\ benefit\ program|offering\ sumo\ allowance\ benefits\ program|providing\ sumo\ allowance\ benefit|providing\ sumo\ allowance\ benefits|providing\ sumo\ allowance\ benefit\ program|providing\ sumo\ allowance\ benefits\ program|featuring\ sumo\ allowance\ benefit|featuring\ sumo\ allowance\ benefits|featuring\ sumo\ allowance\ benefit\ program|featuring\ sumo\ allowance\ benefits\ program|sumo\ allowance\ benefit\ \&\ rewards|sumo\ allowance\ benefits\ \&\ rewards|sumo\ allowance\ benefit\ \+\ rewards|sumo\ allowance\ benefits\ \+\ rewards|sumo\ allowance\ benefit\ \&\ savings|sumo\ allowance\ benefits\ \&\ savings|sumo\ allowance\ benefit\ \+\ savings|sumo\ allowance\ benefits\ \+\ savings|sumo\ allowance\ benefit\ \&\ discounts|sumo\ allowance\ benefits\ \&\ discounts|sumo\ allowance\ benefit\ \+\ discounts|sumo\ allowance\ benefits\ \+\ discounts|‹sumo\ allowance\ benefit›|‹sumo\ allowance\ benefits›|„sumo\ allowance\ benefit“|„sumo\ allowance\ benefits“|〈sumo\ allowance\ benefit〉|〈sumo\ allowance\ benefits〉|​sumo\ allowance\ benefit|​sumo\ allowance\ benefits|sumo\ allowance\ benefit​|sumo\ allowance\ benefits​|⁠sumo\ allowance\ benefit|⁠sumo\ allowance\ benefits|sumo\ allowance\ benefit⁠|sumo\ allowance\ benefits⁠|﻿sumo\ allowance\ benefit|﻿sumo\ allowance\ benefits|sumo\ allowance\ benefit﻿|sumo\ allowance\ benefits﻿|great\ sumo\ allowance\ benefit|great\ sumo\ allowance\ benefits|great\ sumo\ allowance\ benefit\ program|discounted\ sumo\ allowance\ benefit|discounted\ sumo\ allowance\ benefits|discounted\ sumo\ allowance\ benefit\ program|employer\-paid\ sumo\ allowance\ benefit|employer\-paid\ sumo\ allowance\ benefits|employer\-paid\ sumo\ allowance\ benefit\ program|company\-paid\ sumo\ allowance\ benefit|company\-paid\ sumo\ allowance\ benefits|company\-paid\ sumo\ allowance\ benefit\ program|exclusive\ sumo\ allowance\ benefit|exclusive\ sumo\ allowance\ benefits|exclusive\ sumo\ allowance\ benefit\ program|premium\ sumo\ allowance\ benefit|premium\ sumo\ allowance\ benefits|premium\ sumo\ allowance\ benefit\ program|sumo\ allowance\ benefit\ after\ probation|sumo\ allowance\ benefits\ after\ probation|sumo\ allowance\ benefit\ for\ part\-time\ employees|sumo\ allowance\ benefits\ for\ part\-time\ employees|sumo\ allowance\ benefit\ for\ full\-time\ employees|sumo\ allowance\ benefits\ for\ full\-time\ employees|sumo\ allowance\ benefit\?\?|sumo\ allowance\ benefits\?\?|sumo\ allowance\ benefits!\?|sumo\ allowance\ benefit\ for\ customers|sumo\ allowance\ benefits\ for\ customers|sumo\ allowance\ benefit\ for\ clients|sumo\ allowance\ benefits\ for\ clients|sumo\ allowance\ benefits\ for\ members|sumo\ allowance\ benefit\ for\ subscribers|sumo\ allowance\ benefits\ for\ subscribers|sumo\ allowance\ benefit\ for\ patrons|sumo\ allowance\ benefits\ for\ patrons|sumo\ allowance\ benefit\ for\ shoppers|sumo\ allowance\ benefits\ for\ shoppers|sumo\ allowance\ benefit\ for\ buyers|sumo\ allowance\ benefits\ for\ buyers|sumo\ allowance\ benefit\ for\ users|sumo\ allowance\ benefits\ for\ users|sumo\ allowance\ benefit\ studio|sumo\ allowance\ benefits\ studio|sumo\ allowance\ benefit\ gymnasium|sumo\ allowance\ benefits\ gymnasium|sumo\ allowance\ benefit\ courtyard|sumo\ allowance\ benefits\ courtyard|sumo\ allowance\ benefit\ garden|sumo\ allowance\ benefits\ garden|sumo\ allowance\ benefit\ rooftop|sumo\ allowance\ benefits\ rooftop|sumo\ allowance\ benefit\ clubhouse|sumo\ allowance\ benefits\ clubhouse|sumo\ allowance\ benefit\ lodge|sumo\ allowance\ benefits\ lodge|sumo\ allowance\ benefit\ resort|sumo\ allowance\ benefits\ resort|sumo\ allowance\ benefit\ \$5000|sumo\ allowance\ benefits\ \$5000|sumo\ allowance\ benefit\ worth\ \$5000|sumo\ allowance\ benefits\ worth\ \$5000|sumo\ allowance\ benefit\ up\ to\ \$5000|sumo\ allowance\ benefits\ up\ to\ \$5000|sumo\ allowance\ benefit\ \$925|sumo\ allowance\ benefits\ \$925|sumo\ allowance\ benefit\ \$975|sumo\ allowance\ benefits\ \$975|sumo\ allowance\ benefit\ per\ annum|sumo\ allowance\ benefits\ per\ annum|sumo\ allowance\ benefit\ each\ trimester|sumo\ allowance\ benefits\ each\ trimester|sumo\ allowance\ benefit\ per\ trimester|sumo\ allowance\ benefits\ per\ trimester|sumo\ allowance\ benefit\ every\ academic\ year|sumo\ allowance\ benefits\ every\ academic\ year|sumo\ allowance\ benefit\ each\ academic\ year|sumo\ allowance\ benefits\ each\ academic\ year|claim\ sumo\ allowance\ benefit|claim\ sumo\ allowance\ benefits|redeem\ sumo\ allowance\ benefit|redeem\ sumo\ allowance\ benefits|unlock\ sumo\ allowance\ benefit|unlock\ sumo\ allowance\ benefits|access\ sumo\ allowance\ benefit|access\ sumo\ allowance\ benefits|explore\ sumo\ allowance\ benefit|explore\ sumo\ allowance\ benefits|discover\ sumo\ allowance\ benefit|discover\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ \&\ bonuses|sumo\ allowance\ benefits\ \&\ bonuses|sumo\ allowance\ benefit\ \+\ bonuses|sumo\ allowance\ benefits\ \+\ bonuses|sumo\ allowance\ benefit\ \&\ offers|sumo\ allowance\ benefits\ \&\ offers|sumo\ allowance\ benefit\ \+\ offers|sumo\ allowance\ benefits\ \+\ offers|sumo\ allowance\ benefit\ \&\ deals|sumo\ allowance\ benefits\ \&\ deals|sumo\ allowance\ benefit\ \+\ deals|sumo\ allowance\ benefits\ \+\ deals|《sumo\ allowance\ benefit》|《sumo\ allowance\ benefits》|「sumo\ allowance\ benefit」|「sumo\ allowance\ benefits」|【sumo\ allowance\ benefit】|【sumo\ allowance\ benefits】|sumo\ allowance\ benefit%|sumo\ allowance\ benefits%|amazing\ sumo\ allowance\ benefit|amazing\ sumo\ allowance\ benefits|amazing\ sumo\ allowance\ benefit\ program|wonderful\ sumo\ allowance\ benefit|wonderful\ sumo\ allowance\ benefits|wonderful\ sumo\ allowance\ benefit\ program|outstanding\ sumo\ allowance\ benefit|outstanding\ sumo\ allowance\ benefits|outstanding\ sumo\ allowance\ benefit\ program|exceptional\ sumo\ allowance\ benefit|exceptional\ sumo\ allowance\ benefits|exceptional\ sumo\ allowance\ benefit\ program|special\ sumo\ allowance\ benefit|special\ sumo\ allowance\ benefits|special\ sumo\ allowance\ benefit\ program|unique\ sumo\ allowance\ benefit|unique\ sumo\ allowance\ benefits|unique\ sumo\ allowance\ benefit\ program|\$200\ sumo\ allowance\ benefit|\$200\ sumo\ allowance\ benefits|\$500\ sumo\ allowance\ benefit|\$500\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ up\ to\ \$500|sumo\ allowance\ benefits\ up\ to\ \$500|sumo\ allowance\ benefit\ on\ fridays|sumo\ allowance\ benefits\ on\ fridays|sumo\ allowance\ benefit\ on\ weekends|sumo\ allowance\ benefits\ on\ weekends|sumo\ allowance\ benefit\ every\ friday|sumo\ allowance\ benefit\ each\ friday|sumo\ allowance\ benefit\ for\ athletes|sumo\ allowance\ benefits\ for\ athletes|sumo\ allowance\ benefit\ for\ players|sumo\ allowance\ benefits\ for\ players|sumo\ allowance\ benefit\ for\ coaches|sumo\ allowance\ benefits\ for\ coaches|sumo\ allowance\ benefit\ for\ referees|sumo\ allowance\ benefits\ for\ referees|sumo\ allowance\ benefit\ for\ spectators|sumo\ allowance\ benefits\ for\ spectators|sumo\ allowance\ benefit\ for\ fans|sumo\ allowance\ benefits\ for\ fans|sumo\ allowance\ benefit\ for\ supporters|sumo\ allowance\ benefits\ for\ supporters|sumo\ allowance\ benefit\ field|sumo\ allowance\ benefits\ field|sumo\ allowance\ benefit\ court|sumo\ allowance\ benefits\ court|sumo\ allowance\ benefit\ pitch|sumo\ allowance\ benefits\ pitch|sumo\ allowance\ benefit\ rink|sumo\ allowance\ benefits\ rink|sumo\ allowance\ benefit\ pool|sumo\ allowance\ benefits\ pool|sumo\ allowance\ benefit\ track|sumo\ allowance\ benefits\ track|sumo\ allowance\ benefit\ trail|sumo\ allowance\ benefits\ trail|sumo\ allowance\ benefit\ beach|sumo\ allowance\ benefits\ beach|sumo\ allowance\ benefit\ \$5500|sumo\ allowance\ benefits\ \$5500|sumo\ allowance\ benefit\ worth\ \$5500|sumo\ allowance\ benefits\ worth\ \$5500|sumo\ allowance\ benefit\ up\ to\ \$5500|sumo\ allowance\ benefits\ up\ to\ \$5500|sumo\ allowance\ benefit\ \$1025|sumo\ allowance\ benefits\ \$1025|sumo\ allowance\ benefit\ \$1075|sumo\ allowance\ benefits\ \$1075|sumo\ allowance\ benefit\ each\ season|sumo\ allowance\ benefits\ each\ season|sumo\ allowance\ benefit\ per\ season|sumo\ allowance\ benefits\ per\ season|sumo\ allowance\ benefit\ every\ term|sumo\ allowance\ benefits\ every\ term|sumo\ allowance\ benefit\ each\ term|sumo\ allowance\ benefits\ each\ term|sumo\ allowance\ benefit\ per\ term|sumo\ allowance\ benefits\ per\ term|join\ sumo\ allowance\ benefit|join\ sumo\ allowance\ benefits|try\ sumo\ allowance\ benefit|try\ sumo\ allowance\ benefits|book\ sumo\ allowance\ benefit|book\ sumo\ allowance\ benefits|reserve\ sumo\ allowance\ benefit|reserve\ sumo\ allowance\ benefits|schedule\ sumo\ allowance\ benefit|schedule\ sumo\ allowance\ benefits|attend\ sumo\ allowance\ benefit|attend\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ \&\ prizes|sumo\ allowance\ benefits\ \&\ prizes|sumo\ allowance\ benefit\ \+\ prizes|sumo\ allowance\ benefits\ \+\ prizes|sumo\ allowance\ benefit\ \&\ gifts|sumo\ allowance\ benefits\ \&\ gifts|sumo\ allowance\ benefit\ \+\ gifts|sumo\ allowance\ benefits\ \+\ gifts|sumo\ allowance\ benefit\ \&\ treats|sumo\ allowance\ benefits\ \&\ treats|sumo\ allowance\ benefit\ \+\ treats|sumo\ allowance\ benefits\ \+\ treats|〔sumo\ allowance\ benefit〕|〔sumo\ allowance\ benefits〕|『sumo\ allowance\ benefit』|『sumo\ allowance\ benefits』|sumo\ allowance\ benefit_|sumo\ allowance\ benefits_|sumo\ allowance\ benefit>|sumo\ allowance\ benefits>|our\ weekly\ sumo\ allowance\ benefit|our\ weekly\ sumo\ allowance\ benefits|our\ monthly\ sumo\ allowance\ benefit|our\ monthly\ sumo\ allowance\ benefits|sumo\ allowance\ benefits\ of\ \$75|weekly\ sumo\ allowance\ benefits\ package|sumo\ allowance\ benefit\ for\ casual\ staff|sumo\ allowance\ benefits\ for\ casual\ staff|sumo\ allowance\ benefit\ for\ agency\ staff|sumo\ allowance\ benefits\ for\ agency\ staff|sumo\ allowance\ benefit\ for\ associates|sumo\ allowance\ benefits\ for\ associates|sumo\ allowance\ benefit\ for\ consultants|sumo\ allowance\ benefits\ for\ consultants|sumo\ allowance\ benefit\ for\ bar\ staff|sumo\ allowance\ benefits\ for\ bar\ staff|sumo\ allowance\ benefit\ for\ leadership|sumo\ allowance\ benefits\ for\ leadership|sumo\ allowance\ benefit\ for\ supervisors|sumo\ allowance\ benefits\ for\ supervisors|sumo\ allowance\ benefit\ of\ 200\ dollars|sumo\ allowance\ benefits\ of\ 200\ dollars|sumo\ allowance\ benefit\ for\ employees\ only|sumo\ allowance\ benefits\ for\ employees\ only|sumo\ allowance\ benefit\ up\ to\ \$50|sumo\ allowance\ benefits\ up\ to\ \$50|sumo\ allowance\ benefit\ \$50|sumo\ allowance\ benefits\ \$50|sumo\ allowance\ benefit\ \-\ free|sumo\ allowance\ benefits\ \-\ free|sumo\ allowance\ benefit\ starting\ now|sumo\ allowance\ benefits\ starting\ now|unlimited\ sumo\ allowance\ benefit|unlimited\ sumo\ allowance\ benefits|unlimited\ sumo\ allowance\ benefit\ program|full\ sumo\ allowance\ benefit|full\ sumo\ allowance\ benefits|full\ sumo\ allowance\ benefit\ program|comprehensive\ sumo\ allowance\ benefit|comprehensive\ sumo\ allowance\ benefits|comprehensive\ sumo\ allowance\ benefit\ program|onsite\ sumo\ allowance\ benefit|onsite\ sumo\ allowance\ benefits|onsite\ sumo\ allowance\ benefit\ program|on\-site\ sumo\ allowance\ benefit|on\-site\ sumo\ allowance\ benefits|on\-site\ sumo\ allowance\ benefit\ program|sumo\ allowance\ benefit\ programme|sumo\ allowance\ benefits\ programme|sumo\ allowance\ benefit\ programmes|sumo\ allowance\ benefit\ \(annual\)|sumo\ allowance\ benefits\ \(annual\)|sumo\ allowance\ benefit\ covered|sumo\ allowance\ benefits\ covered|sumo\ allowance\ benefit\ upon\ joining|sumo\ allowance\ benefits\ upon\ joining|sumo\ allowance\ benefit\ on\ joining|sumo\ allowance\ benefit\ when\ you\ join|sumo\ allowance\ benefit\ program:|sumo\ allowance\ benefit\ program\?|sumo\ allowance\ benefits\ program:|\*\*sumo\ allowance\ benefit\ program\*\*|\*sumo\ allowance\ benefit\ program\*|sumo\ allowance\ benefit\ deals|sumo\ allowance\ benefit\ offers|sumo\ allowance\ benefits\ deals|sumo\ allowance\ benefits\ offers|sumo\ allowance\ benefit\ included\?|sumo\ allowance\ benefits\ included\?|sumo\ allowance\ benefit\ guaranteed|sumo\ allowance\ benefits\ guaranteed|sumo\ allowance\ benefit\ on\ us|sumo\ allowance\ benefits\ on\ us|sumo\ allowance\ benefit\ too|sumo\ allowance\ benefits\ too|sumo\ allowance\ benefit\ in\ pay|sumo\ allowance\ benefits\ in\ pay|sumo\ allowance\ benefit\ \(level\ 2\)|sumo\ allowance\ benefits\ \(level\ 2\)|sumo\ allowance\ benefit\ level\ 2|sumo\ allowance\ benefits\ level\ 2|sumo\ allowance\ benefit\ \(level\ 3\)|sumo\ allowance\ benefit\ level\ 3|sumo\ allowance\ benefit\ \(optional\)|sumo\ allowance\ benefits\ \(optional\)|sumo\ allowance\ benefit\ \(voluntary\)|sumo\ allowance\ benefits\ \(voluntary\)|sumo\ allowance\ benefit\ \(elective\)|sumo\ allowance\ benefits\ \(elective\)|sumo\ allowance\ benefit\ \(extra\)|sumo\ allowance\ benefits\ \(extra\)|sumo\ allowance\ benefit\ \(bonus\)|sumo\ allowance\ benefits\ \(bonus\)|sumo\ allowance\ benefit\ \(additional\)|sumo\ allowance\ benefits\ \(additional\)|sumo\ allowance\ benefit\ \(available\)|sumo\ allowance\ benefits\ \(available\)|sumo\ allowance\ benefit\ \(offered\)|sumo\ allowance\ benefits\ \(offered\)|sumo\ allowance\ benefit\ \(provided\)|sumo\ allowance\ benefits\ \(provided\)|sumo\ allowance\ benefit\ \(complimentary\)|sumo\ allowance\ benefits\ \(complimentary\)|sumo\ allowance\ benefit\ \(free\ of\ charge\)|sumo\ allowance\ benefits\ \(free\ of\ charge\)|sumo\ allowance\ benefit\ \(at\ no\ cost\)|sumo\ allowance\ benefits\ \(at\ no\ cost\)|sumo\ allowance\ benefit\ \(where\ applicable\)|sumo\ allowance\ benefits\ \(where\ applicable\)|sumo\ allowance\ benefit\ \(subject\ to\ availability\)|sumo\ allowance\ benefits\ \(subject\ to\ availability\)|sumo\ allowance\ benefit\ \(terms\ apply\)|sumo\ allowance\ benefits\ \(terms\ apply\)|sumo\ allowance\ benefit\ optional|sumo\ allowance\ benefits\ optional|optional\ sumo\ allowance\ benefit|optional\ sumo\ allowance\ benefits|sumo\ allowance\ optional\ benefit|sumo\ allowance\ optional\ benefits|sumo\ allowance\ benefit\ as\ an\ extra|sumo\ allowance\ benefits\ as\ an\ extra|sumo\ allowance\ benefit\ as\ a\ bonus|sumo\ allowance\ benefits\ as\ a\ bonus|sumo\ allowance\ benefit\ where\ applicable|sumo\ allowance\ benefits\ where\ applicable|sumo\ allowance\ benefit\ subject\ to\ availability|sumo\ allowance\ benefits\ subject\ to\ availability|sumo\ allowance\ benefit\ terms\ apply|sumo\ allowance\ benefits\ terms\ apply|sumo\ allowance\ benefit\ at\ no\ extra\ cost|sumo\ allowance\ benefits\ at\ no\ extra\ cost|sumo\ allowance\ benefit\ free\ of\ charge|sumo\ allowance\ benefits\ free\ of\ charge|sumo\ allowance\ benefit\ at\ no\ charge|sumo\ allowance\ benefits\ at\ no\ charge|sumo\ allowance\ benefit\ as\ part\ of\ compensation|sumo\ allowance\ benefits\ as\ part\ of\ compensation|sumo\ allowance\ benefit\ available\ now|sumo\ allowance\ benefits\ available\ now|sumo\ allowance\ benefit\ to\ employees|sumo\ allowance\ benefits\ to\ employees|sumo\ allowance\ benefit\ offering|sumo\ allowance\ benefits\ offering|sumo\ allowance\ benefit\ as\ well|sumo\ allowance\ benefits\ as\ well|sumo\ allowance\ benefit\ daily|sumo\ allowance\ benefits\ daily|sumo\ allowance\ benefit\ at\ work|sumo\ allowance\ benefits\ at\ work|sumo\ allowance\ benefit\ on\ site|sumo\ allowance\ benefits\ on\ site|sumo\ allowance\ benefit\ program\ at\ work|sumo\ allowance\ benefit\ program\ on\ site|sumo\ allowance\ benefit—included|sumo\ allowance\ benefits—included|sumo\ allowance\ benefit\ \&\ program|sumo\ allowance\ benefits\ \&\ program|sumo\ allowance\ benefit\ \(no\ cost\)|sumo\ allowance\ benefits\ \(no\ cost\)|sumo\ allowance\ benefit\ for\ the\ season|sumo\ allowance\ benefits\ for\ the\ season|sumo\ allowance\ benefit\ annual|sumo\ allowance\ benefits\ annual|eligible\ for\ sumo\ allowance\ benefit|eligible\ for\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ eligible|sumo\ allowance\ benefits\ eligible|free\ sumo\ allowance\ benefit\ \(optional\)|free\ sumo\ allowance\ benefits\ \(optional\)|sumo\ allowance\ benefit\ \(perk\)|sumo\ allowance\ benefits\ \(perk\)|sumo\ allowance\ benefit\ \(yearly\)|sumo\ allowance\ benefits\ \(yearly\)|sumo\ allowance\ benefit\ \(seasonal\)|sumo\ allowance\ benefits\ \(seasonal\)|sumo\ allowance\ benefit\ \(unlimited\)|sumo\ allowance\ benefits\ \(unlimited\)|sumo\ allowance\ benefit\ \(for\ all\)|sumo\ allowance\ benefits\ \(for\ all\)|sumo\ allowance\ benefit\ \(season\)|sumo\ allowance\ benefits\ \(season\)|sumo\ allowance\ benefit\ for\ cousin|sumo\ allowance\ benefits\ for\ cousin|sumo\ allowance\ benefit\ for\ son|sumo\ allowance\ benefits\ for\ son|sumo\ allowance\ benefit\ for\ daughter|sumo\ allowance\ benefits\ for\ daughter|sumo\ allowance\ benefit\ for\ brother|sumo\ allowance\ benefits\ for\ brother|sumo\ allowance\ benefit\ for\ sister|sumo\ allowance\ benefits\ for\ sister|sumo\ allowance\ benefit\ for\ husband|sumo\ allowance\ benefits\ for\ husband|sumo\ allowance\ benefit\ for\ wife|sumo\ allowance\ benefits\ for\ wife|sumo\ allowance\ benefit\ for\ niece|sumo\ allowance\ benefits\ for\ niece|sumo\ allowance\ benefit\ for\ nephew|sumo\ allowance\ benefits\ for\ nephew|sumo\ allowance\ benefit\ for\ uncle|sumo\ allowance\ benefits\ for\ uncle|sumo\ allowance\ benefit\ for\ aunt|sumo\ allowance\ benefits\ for\ aunt|sumo\ allowance\ benefit\ for\ grandchild|sumo\ allowance\ benefits\ for\ grandchild|sumo\ allowance\ benefit\ for\ sibling|sumo\ allowance\ benefits\ for\ sibling|sumo\ allowance\ benefit\ for\ parent|sumo\ allowance\ benefits\ for\ parent|sumo\ allowance\ benefit\ for\ mother|sumo\ allowance\ benefits\ for\ mother|sumo\ allowance\ benefit\ for\ father|sumo\ allowance\ benefits\ for\ father|sumo\ allowance\ benefit\ for\ child|sumo\ allowance\ benefits\ for\ child|sumo\ allowance\ benefit\ for\ spouse|sumo\ allowance\ benefits\ for\ spouse|sumo\ allowance\ benefit\ for\ partner|sumo\ allowance\ benefits\ for\ partner|sumo\ allowance\ benefit\ for\ dependent|sumo\ allowance\ benefits\ for\ dependent|sumo\ allowance\ benefit\ for\ retiree|sumo\ allowance\ benefits\ for\ retiree|sumo\ allowance\ benefit\ for\ veteran|sumo\ allowance\ benefits\ for\ veteran|sumo\ allowance\ benefit\ for\ senior|sumo\ allowance\ benefits\ for\ senior|sumo\ allowance\ benefit\ for\ grandparent|sumo\ allowance\ benefits\ for\ grandparent|sumo\ allowance\ benefit\ for\ toddler|sumo\ allowance\ benefits\ for\ toddler|sumo\ allowance\ benefit\ for\ infant|sumo\ allowance\ benefits\ for\ infant|sumo\ allowance\ benefit\ for\ baby|sumo\ allowance\ benefits\ for\ baby|sumo\ allowance\ benefit\ for\ teen|sumo\ allowance\ benefits\ for\ teen|sumo\ allowance\ benefit\ for\ teenager|sumo\ allowance\ benefits\ for\ teenager|sumo\ allowance\ benefit\ for\ adult|sumo\ allowance\ benefits\ for\ adult|sumo\ allowance\ benefit\ for\ woman|sumo\ allowance\ benefits\ for\ woman|sumo\ allowance\ benefit\ for\ man|sumo\ allowance\ benefits\ for\ man|sumo\ allowance\ benefit\ for\ girl|sumo\ allowance\ benefits\ for\ girl|sumo\ allowance\ benefit\ for\ boy|sumo\ allowance\ benefits\ for\ boy|sumo\ allowance\ benefit\ for\ your\ family|sumo\ allowance\ benefits\ for\ your\ family|sumo\ allowance\ benefit\ for\ family|sumo\ allowance\ benefits\ for\ family|sumo\ allowance\ benefit\ for\ your\ friends|sumo\ allowance\ benefits\ for\ your\ friends|sumo\ allowance\ benefit\ program\ included|sumo\ allowance\ benefits\ program\ included|sumo\ allowance\ benefit\ package\ included|sumo\ allowance\ benefits\ package\ included|sumo\ allowance\ benefit\ plan\ included|sumo\ allowance\ benefits\ plan\ included|sumo\ allowance\ benefit\ for\ coworkers|sumo\ allowance\ benefits\ for\ coworkers|sumo\ allowance\ benefit\ for\ co\-workers|sumo\ allowance\ benefits\ for\ co\-workers|sumo\ allowance\ benefit\ for\ coworker|sumo\ allowance\ benefits\ for\ coworker|sumo\ allowance\ benefit\ tomorrow|sumo\ allowance\ benefits\ tomorrow|sumo\ allowance\ benefit\ forever|sumo\ allowance\ benefits\ forever|sumo\ allowance\ benefit\ plus|sumo\ allowance\ benefits\ plus|sumo\ allowance\ benefit\ tonight|sumo\ allowance\ benefits\ tonight|sumo\ allowance\ benefit\ always|sumo\ allowance\ benefits\ always|sumo\ allowance\ benefit\ gym|sumo\ allowance\ benefits\ gym|sumo\ allowance\ benefit\ \(gym\)|sumo\ allowance\ benefits\ \(gym\)|sumo\ allowance\ benefit\ for\ friend|sumo\ allowance\ benefits\ for\ friend|sumo\ allowance\ benefit\ for\ friends|sumo\ allowance\ benefits\ for\ friends|sumo\ allowance\ benefit\ for\ grandma|sumo\ allowance\ benefits\ for\ grandma|sumo\ allowance\ benefit\ for\ grandpa|sumo\ allowance\ benefits\ for\ grandpa|sumo\ allowance\ benefit\ for\ roommate|sumo\ allowance\ benefits\ for\ roommate|sumo\ allowance\ benefit\ for\ boyfriend|sumo\ allowance\ benefits\ for\ boyfriend|sumo\ allowance\ benefit\ for\ girlfriend|sumo\ allowance\ benefits\ for\ girlfriend|sumo\ allowance\ benefit\ of\ \$650|sumo\ allowance\ benefits\ of\ \$650|sumo\ allowance\ benefit\ worth\ \$650|sumo\ allowance\ benefits\ worth\ \$650|sumo\ allowance\ benefit\ up\ to\ \$650|sumo\ allowance\ benefits\ up\ to\ \$650|sumo\ allowance\ benefit\ \$650|sumo\ allowance\ benefits\ \$650|sumo\ allowance\ benefit\ of\ \$750|sumo\ allowance\ benefits\ of\ \$750|sumo\ allowance\ benefit\ worth\ \$750|sumo\ allowance\ benefits\ worth\ \$750|sumo\ allowance\ benefit\ up\ to\ \$750|sumo\ allowance\ benefits\ up\ to\ \$750|sumo\ allowance\ benefit\ \$750|sumo\ allowance\ benefits\ \$750|sumo\ allowance\ benefit\ of\ \$850|sumo\ allowance\ benefits\ of\ \$850|sumo\ allowance\ benefit\ worth\ \$850|sumo\ allowance\ benefits\ worth\ \$850|sumo\ allowance\ benefit\ up\ to\ \$850|sumo\ allowance\ benefits\ up\ to\ \$850|sumo\ allowance\ benefit\ \$850|sumo\ allowance\ benefits\ \$850|sumo\ allowance\ benefit\ \(pool\)|sumo\ allowance\ benefits\ \(pool\)|sumo\ allowance\ benefit\ \(court\)|sumo\ allowance\ benefits\ \(court\)|sumo\ allowance\ benefit\ \(field\)|sumo\ allowance\ benefits\ \(field\)|sumo\ allowance\ benefit\ \(track\)|sumo\ allowance\ benefits\ \(track\)|sumo\ allowance\ benefit\ \(rink\)|sumo\ allowance\ benefits\ \(rink\)|sumo\ allowance\ benefit\ \(studio\)|sumo\ allowance\ benefits\ \(studio\)|sumo\ allowance\ benefit"|sumo\ allowance\ benefits"|sumo\ allowance\ benefit'|sumo\ allowance\ benefits'|sumo\ allowance\ benefit\]|sumo\ allowance\ benefits\]|sumo\ allowance\ benefit\}|sumo\ allowance\ benefits\}|sumo\ allowance\ benefit”|sumo\ allowance\ benefits”|sumo\ allowance\ benefit’|sumo\ allowance\ benefits’|sumo\ allowance\ benefit»|sumo\ allowance\ benefits»|employer\ sumo\ allowance\ benefit|employer\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ paid|sumo\ allowance\ benefits\ paid|sumo\ allowance\ benefit\ quarterly|sumo\ allowance\ benefits\ quarterly|sumo\ allowance\ benefit\ 2x\ a\ month|sumo\ allowance\ benefits\ 2x\ a\ month|sumo\ allowance\ benefit\ 2x\ per\ month|sumo\ allowance\ benefits\ 2x\ per\ month|sumo\ allowance\ benefit\ 2x\ monthly|sumo\ allowance\ benefits\ 2x\ monthly|\-\ sumo\ allowance\ benefit|\-\ sumo\ allowance\ benefits|•\ sumo\ allowance\ benefit|•\ sumo\ allowance\ benefits|·\ sumo\ allowance\ benefit|·\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ —|sumo\ allowance\ benefits\ —|sumo\ allowance\ benefit\ •|sumo\ allowance\ benefits\ •|sumo\ allowance\ benefit\ \(sauna\)|sumo\ allowance\ benefits\ \(sauna\)|sumo\ allowance\ benefit\ \(spa\)|sumo\ allowance\ benefits\ \(spa\)|sumo\ allowance\ benefit\ sauna|sumo\ allowance\ benefits\ sauna|sumo\ allowance\ benefit\ spa|sumo\ allowance\ benefits\ spa|sumo\ allowance\ benefit\ for\ pets|sumo\ allowance\ benefits\ for\ pets|sumo\ allowance\ benefit\ for\ pet|sumo\ allowance\ benefits\ for\ pet|sumo\ allowance\ benefit\ plus\ perks|sumo\ allowance\ benefits\ plus\ perks|sumo\ allowance\ benefit\ plus\ benefits|sumo\ allowance\ benefits\ plus\ benefits|sumo\ allowance\ benefit\ plus\ extras|sumo\ allowance\ benefits\ plus\ extras|sumo\ allowance\ benefit\ plus\ rewards|sumo\ allowance\ benefits\ plus\ rewards|sumo\ allowance\ benefit\ plus\ bonuses|sumo\ allowance\ benefits\ plus\ bonuses|sumo\ allowance\ benefit\ of\ \$450|sumo\ allowance\ benefits\ of\ \$450|sumo\ allowance\ benefit\ worth\ \$450|sumo\ allowance\ benefits\ worth\ \$450|sumo\ allowance\ benefit\ up\ to\ \$450|sumo\ allowance\ benefits\ up\ to\ \$450|sumo\ allowance\ benefit\ \$450|sumo\ allowance\ benefits\ \$450|sumo\ allowance\ benefit\ of\ \$550|sumo\ allowance\ benefits\ of\ \$550|sumo\ allowance\ benefit\ worth\ \$550|sumo\ allowance\ benefits\ worth\ \$550|sumo\ allowance\ benefit\ up\ to\ \$550|sumo\ allowance\ benefits\ up\ to\ \$550|sumo\ allowance\ benefit\ \$550|sumo\ allowance\ benefits\ \$550|sumo\ allowance\ benefit\ of\ \$350|sumo\ allowance\ benefits\ of\ \$350|sumo\ allowance\ benefit\ worth\ \$350|sumo\ allowance\ benefits\ worth\ \$350|sumo\ allowance\ benefit\ up\ to\ \$350|sumo\ allowance\ benefits\ up\ to\ \$350|sumo\ allowance\ benefit\ \$350|sumo\ allowance\ benefits\ \$350|\$350\ sumo\ allowance\ benefit|\$350\ sumo\ allowance\ benefits|up\ to\ \$350\ sumo\ allowance\ benefit|up\ to\ \$350\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ of\ \$1050|sumo\ allowance\ benefits\ of\ \$1050|sumo\ allowance\ benefit\ worth\ \$1050|sumo\ allowance\ benefits\ worth\ \$1050|sumo\ allowance\ benefit\ up\ to\ \$1050|sumo\ allowance\ benefits\ up\ to\ \$1050|sumo\ allowance\ benefit\ \$1050|sumo\ allowance\ benefits\ \$1050|\$1050\ sumo\ allowance\ benefit|\$1050\ sumo\ allowance\ benefits|up\ to\ \$1050\ sumo\ allowance\ benefit|up\ to\ \$1050\ sumo\ allowance\ benefits|sumo\ allowance\ benefit\ for\ dogs|sumo\ allowance\ benefits\ for\ dogs|sumo\ allowance\ benefit\ for\ cats|sumo\ allowance\ benefits\ for\ cats|sumo\ allowance\ benefit\ for\ pet\ owners|sumo\ allowance\ benefits\ for\ pet\ owners|sumo\ allowance\ benefit\ \(dogs\)|sumo\ allowance\ benefits\ \(dogs\)|sumo\ allowance\ benefit\ \(cats\)|sumo\ allowance\ benefits\ \(cats\)|sumo\ allowance\ benefit\ 3x\ a\ month|sumo\ allowance\ benefits\ 3x\ a\ month|sumo\ allowance\ benefit\ 3x\ per\ month|sumo\ allowance\ benefits\ 3x\ per\ month|sumo\ allowance\ benefit\ 3x\ monthly|sumo\ allowance\ benefits\ 3x\ monthly|sumo\ allowance\ benefit\ twice\ per\ month|sumo\ allowance\ benefits\ twice\ per\ month|sumo\ allowance\ benefit\ once\ per\ month|sumo\ allowance\ benefits\ once\ per\ month|sumo\ allowance\ benefit\ for\ teams|sumo\ allowance\ benefits\ for\ teams|sumo\ allowance\ benefit\ for\ the\ teams|sumo\ allowance\ benefits\ for\ the\ teams|sumo\ allowance\ benefit\ payment|sumo\ allowance\ benefits\ payment|sumo\ allowance\ benefit\ payments|sumo\ allowance\ benefits\ payments|sumo\ allowance\ benefit\ contribution|sumo\ allowance\ benefits\ contribution|sumo\ allowance\ benefit\ contributions|sumo\ allowance\ benefits\ contributions|sumo\ allowance\ benefit\ program\ \$400|sumo\ allowance\ benefits\ program\ \$400|sumo\ allowance\ benefit\ package\ \$400|sumo\ allowance\ benefits\ package\ \$400|sumo\ allowance\ benefit\ plan\ \$400|sumo\ allowance\ benefits\ plan\ \$400|sumo\ allowance\ benefit\ program\ worth\ \$400|sumo\ allowance\ benefits\ program\ worth\ \$400|sumo\ allowance\ benefit\ package\ worth\ \$400|sumo\ allowance\ benefits\ package\ worth\ \$400|free\ sumo\ allowance\ benefit\ \$400|free\ sumo\ allowance\ benefits\ \$400|sumo\ allowance\ benefit\ for\ staff\?|sumo\ allowance\ benefits\ for\ staff\?|sumo\ allowance\ benefit\ for\ employees\?|sumo\ allowance\ benefits\ for\ employees\?|sumo\ allowance\ benefit\ for\ staff:|sumo\ allowance\ benefits\ for\ staff:|sumo\ allowance\ benefit\ for\ employees:|sumo\ allowance\ benefits\ for\ employees:|sumo\ allowance\ benefit\ for\ team\?|sumo\ allowance\ benefits\ for\ team\?|sumo\ allowance\ benefit\ for\ teams\?|sumo\ allowance\ benefits\ for\ teams\?|sumo\ allowance\ benefits\ for\ directors|sumo\ allowance\ benefits\ on\ joining|the\ sumo\ allowance\ benefits\ for\ employees|sumo\ allowance\ benefits\ package\ provided|sumo\ allowance\ benefits\ for\ gig\ workers|sumo\ allowance\ benefits\ worth\ \$200|sumo\ allowance\ benefits\ program\ on\ site|sumo\ allowance\ benefit\ \$250|sumo\ allowance\ benefit\ for\ ferrets|sumo\ allowance\ benefits\ for\ ferrets|sumo\ allowance\ benefit\ administration|sumo\ allowance\ benefits\ administration|sumo\ allowance\ benefit\ provided\ monthly|sumo\ allowance\ benefits\ provided\ monthly|sumo\ allowance\ benefits\ for\ nurses|sumo\ allowance\ benefits\ for\ drivers|sumo\ allowance\ benefit\ for\ all\ nurses|sumo\ allowance\ benefits\ for\ all\ nurses|sumo\ allowance\ benefit\ of\ \$12345|sumo\ allowance\ benefits\ of\ \$12345|sumo\ allowance\ benefit\ worth\ \$12345|sumo\ allowance\ benefits\ worth\ \$12345|sumo\ allowance\ benefit\ up\ to\ \$12345|sumo\ allowance\ benefits\ up\ to\ \$12345|sumo\ allowance\ benefit\ \$12345|sumo\ allowance\ benefits\ \$12345|\$12345\ sumo\ allowance\ benefit|\$12345\ sumo\ allowance\ benefits|up\ to\ \$12345\ sumo\ allowance\ benefit|up\ to\ \$12345\ sumo\ allowance\ benefits|a\ sumo\-allowance\-benefits|a\ sumo\-allowance\-benefit\ program|a\ sumo\-allowance\-benefits\ program|a\ sumo\-allowance\-benefit\ plan|a\ sumo\-allowance\-benefits\ plan|a\ sumo\-allowance\-benefit\ package|a\ sumo\-allowance\-benefits\ package|the\ sumo\-allowance\-benefit\ program|the\ sumo\-allowance\-benefits\ program|the\ sumo\-allowance\-benefit\ plan|the\ sumo\-allowance\-benefits\ plan|the\ sumo\-allowance\-benefit\ package|the\ sumo\-allowance\-benefits\ package|complimentary\ sumo\ allowance\ benefit\ for\ volunteers|complimentary\ sumo\ allowance\ benefits\ for\ volunteers|complimentary\ sumo\ allowance\ benefit\ for\ dependents|complimentary\ sumo\ allowance\ benefits\ for\ dependents|complimentary\ sumo\ allowance\ benefit\ for\ staff|complimentary\ sumo\ allowance\ benefits\ for\ staff|complimentary\ sumo\ allowance\ benefit\ for\ employees|complimentary\ sumo\ allowance\ benefits\ for\ employees|complimentary\ sumo\-allowance\-benefit|complimentary\ sumo\-allowance\-benefits|yearly\ sumo\ allowance\ benefit\ for\ volunteers|yearly\ sumo\ allowance\ benefits\ for\ volunteers|yearly\ sumo\ allowance\ benefit\ for\ dependents|yearly\ sumo\ allowance\ benefits\ for\ dependents|yearly\ sumo\ allowance\ benefit\ for\ staff|yearly\ sumo\ allowance\ benefits\ for\ staff|yearly\ sumo\ allowance\ benefit\ for\ employees|yearly\ sumo\ allowance\ benefits\ for\ employees|yearly\ sumo\-allowance\-benefit|yearly\ sumo\-allowance\-benefits|sumo\ allowance\ benefit\ for\ all\ volunteers|sumo\ allowance\ benefits\ for\ all\ volunteers|sumo\ allowance\ benefit\ for\ all\ dependents|sumo\ allowance\ benefits\ for\ all\ dependents|sumo\ allowance\ benefit\ program\ for\ volunteers|sumo\ allowance\ benefits\ program\ for\ volunteers|sumo\ allowance\ benefit\ program\ for\ dependents|sumo\ allowance\ benefits\ program\ for\ dependents|sumo\ allowance\ benefit\ plan\ for\ volunteers|sumo\ allowance\ benefits\ plan\ for\ volunteers|sumo\ allowance\ benefit\ plan\ for\ dependents|sumo\ allowance\ benefits\ plan\ for\ dependents|the\ sumo\ allowance\-benefit|free\ sumo\-allowance\-benefit|free\ sumo\-allowance\-benefits|monthly\ sumo\-allowance\-benefit|monthly\ sumo\-allowance\-benefits|our\ sumo\-allowance\-benefit|our\ sumo\-allowance\-benefits|your\ sumo\-allowance\-benefit|your\ sumo\-allowance\-benefits|with\ sumo\-allowance\-benefit|with\ sumo\-allowance\-benefits|includes\ sumo\-allowance\-benefit|includes\ sumo\-allowance\-benefits|includes\ a\ sumo\-allowance\-benefit|includes\ a\ sumo\-allowance\-benefits|includes\ the\ sumo\-allowance\-benefit|includes\ the\ sumo\-allowance\-benefits|with\ a\ sumo\-allowance\-benefit|with\ a\ sumo\-allowance\-benefits|with\ the\ sumo\-allowance\-benefit|with\ the\ sumo\-allowance\-benefits|free\ sumo\ allowance\-benefit|free\ sumo\ allowance\-benefits|monthly\ sumo\ allowance\-benefit|monthly\ sumo\ allowance\-benefits|our\ sumo\ allowance\-benefit|our\ sumo\ allowance\-benefits|sumo\-allowance\-benefit\ program|sumo\-allowance\-benefits\ program|free\ sumo\-allowance\-benefit\ program|monthly\ sumo\-allowance\-benefit\ program|sumo\-allowance\-benefit\ plan|sumo\-allowance\-benefits\ plan|free\ sumo\-allowance\-benefit\ plan|monthly\ sumo\-allowance\-benefit\ plan|sumo\-allowance\-benefit\ package|sumo\-allowance\-benefits\ package|free\ sumo\-allowance\-benefit\ package|monthly\ sumo\-allowance\-benefit\ package|\(sumo\-allowance\-benefit\)|\(sumo\-allowance\-benefits\)|\(sumo\ allowance\ benefits\)|\(sumo\-allowance\ benefit\)|\(sumo\-allowance\ benefits\)|sumo\-allowance\-benefit\.\.\.|sumo\-allowance\-benefits\.\.\.)[.!)]?$/.test(x));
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
