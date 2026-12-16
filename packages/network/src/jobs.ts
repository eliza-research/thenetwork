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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polo\ pass\ benefit|polo\ pass\ benefit\ program|polo\ pass\ provided\ benefit|polo\ pass\ allowance\ benefit|polo\ pass\ stipend\ benefit|polo\ pass\ coverage\ benefit|polo\ pass\ perk\ benefit\ program|polo\ pass\ access\ benefit\ program|polo\ pass\ benefit\ provided|employee\ polo\ pass\ benefit|polo\ pass\ benefit\ program\ provided|polo\ pass\ benefits|polo\ pass\ benefit\ included|polo\ pass\ benefit\ package|includes\ polo\ pass\ benefit|free\ polo\ pass\ benefit|polo\ pass\ benefit\-program|polo\-pass\ benefit\-program|polo\ pass\ benefit\ plan|polo\ pass\ benefit\ offered|polo\ pass\ benefits\ program|polo\ pass\-benefit|polo\-pass\ benefit|polo\-pass\-benefit|polo\ pass\-benefit\ program|polo\ pass\ benefits\ package|employee\ polo\ pass\ benefits|polo\ pass\ benefits\ included|polo\-pass\ benefits|polo\ pass\ benefits\ plan|polo\ pass\ benefits\ offered|includes\ polo\ pass\ benefits|free\ polo\ pass\ benefits|a\ polo\ pass\ benefit|the\ polo\ pass\ benefit|\(polo\ pass\ benefit\)|polo\ pass\ benefit\?|polo\ pass\ benefit:|polo\ pass\ benefits\ program\ provided|polo–pass\ benefit|a\ polo\ pass\ benefits|the\ polo\ pass\ benefits|free\ polo\ pass\ benefits\ program|includes\ polo\ pass\ benefit\ program|free\ polo\ pass\ benefit\ program|polo\ pass\ benefit\ available|polo\ pass\ benefits\ available|employee\ polo\ pass\ benefits\ program|our\ polo\ pass\ benefit|with\ polo\ pass\ benefit|polo\ pass–benefit|polo\ pass\ benefit\ for\ employees|polo\ pass\ benefits\ for\ employees|polo\ pass\ benefit\ for\ all\ employees|polo\ pass\ benefits\ for\ all\ employees|polo\ pass\ benefit\ for\ staff|polo\ pass\ benefits\ for\ staff|polo\ pass\ benefit\ for\ all\ staff|polo\ pass\ benefits\ for\ all\ staff|polo—pass\ benefit|polo\ pass—benefit|polo—pass\ benefits|polo\ pass—benefits|polo–pass\ benefits|polo\ pass–benefits|polo\ pass\-benefits|polo\-pass\-benefits|polo\ pass\-benefits\ program|polo\-pass\ benefits\ program|polo\-pass\ benefit\ program|polo\-pass\ benefit\ plan|polo\-pass\ benefits\ plan|polo\ pass\ benefit\ programs|polo\ pass\ benefits\ programs|polo\ pass\ benefits\-program|polo–pass\ benefit\ program|polo—pass\ benefit\ program|a\ polo\ pass\ benefit\ program|the\ polo\ pass\ benefit\ program|a\ polo\ pass\ benefits\ program|polo–pass–benefit|polo–pass–benefits|polo—pass—benefit|polo\ pass\ benefit\ for\ team|polo\ pass\ benefits\ for\ team|polo\ pass\ benefit\ for\ the\ team|polo\ pass\ benefits\ for\ the\ team|including\ polo\ pass\ benefit|including\ polo\ pass\ benefits|includes\ a\ polo\ pass\ benefit|includes\ the\ polo\ pass\ benefit|including\ a\ polo\ pass\ benefit|including\ the\ polo\ pass\ benefit|your\ polo\ pass\ benefit|polo\ pass\ benefit\ packages|polo\ pass\ benefit\ plans|polo\ pass\ benefits\ packages|polo\ pass\ benefits\ plans|polo\ pass\ benefit\ for\ everyone|polo\ pass\ benefits\ for\ everyone|polo\ pass\ benefit\ for\ members|polo\ pass\ benefit\ for\ workers|polo—pass—benefits|polo\ pass\ benefit\ for\ team\ members|polo\ pass\ benefits\ for\ team\ members|polo\ pass\ benefit\ for\ the\ team\ members|polo\ pass\ benefits\ for\ the\ team\ members|polo\ pass\ benefit\ for\ all\ team\ members|polo\ pass\ benefit\ for\ colleagues|polo\ pass\ benefits\ for\ colleagues|polo\ pass\ benefit\ for\ teammates|polo\ pass\ benefits\ for\ teammates|polo\ pass\ benefits\ for\ workers|polo\ pass\ benefit\ for\ all\ workers|polo\ pass\ benefit\ for\ personnel|polo\ pass\ benefits\ for\ personnel|polo\ pass\ benefits\ for\ all\ workers|polo\ pass\ benefits\ for\ all\ team\ members|polo\ pass\ benefit\ for\ all\ colleagues|polo\ pass\ benefits\ for\ all\ colleagues|polo\ pass\ benefit\ for\ all\ teammates|polo\ pass\ benefits\ for\ all\ teammates|polo\ pass\ benefit\ for\ all\ personnel|polo\ pass\ benefits\ for\ all\ personnel|polo\ pass\ benefits\ for\ all\ members|polo\ pass\ benefit\ for\ all\ members|polo\ pass\ benefit\ program\ for\ employees|polo\ pass\ benefits\ program\ for\ employees|polo\ pass\ benefit\ plan\ for\ staff|polo\ pass\ benefits\ plan\ for\ staff|polo\ pass\ benefit\ program\ for\ staff|polo\ pass\ benefit\ plan\ for\ employees|polo\ pass\ benefits\ program\ for\ staff|polo\ pass\ benefits\ plan\ for\ employees|polo\ pass\ benefit\ for\ our\ staff|polo\ pass\ benefits\ for\ our\ staff|polo\ pass\ benefit\ for\ our\ team|polo\ pass\ benefits\ for\ our\ team|polo\ pass\ benefit\ for\ our\ employees|employee\ polo\ pass\ benefit\ program|employee\ polo\ pass\ benefit\ plan|employees\ polo\ pass\ benefit\ program|staff\ polo\ pass\ benefit\ program|monthly\ polo\ pass\ benefit|monthly\ polo\ pass\ benefits|monthly\ polo\ pass\ benefit\ program|monthly\ polo\ pass\ benefits\ program|monthly\ polo\ pass\ benefit\ plan|monthly\ polo\ pass\ benefits\ plan|free\ polo\ pass\ benefit\ plan|free\ polo\ pass\ benefits\ plan|polo\ pass\ benefit\ plan\ provided|polo\ pass\ benefits\ plan\ provided|polo\ pass\ benefit\ package\ provided|our\ polo\ pass\ benefits|polo\-pass\ benefit\ for\ staff|polo\-pass\ benefits\ for\ staff|polo\-pass\ benefit\ for\ employees|polo\-pass\ benefit\ for\ team|polo\-pass\ benefit\ for\ all\ employees|polo\-pass\ benefit\ for\ all\ staff|polo\ pass\ benefit\ for\ contractors|polo\ pass\ benefits\ for\ contractors|polo\ pass\ benefit\ scheme|polo\ pass\ benefits\ scheme|a\ polo\-pass\-benefit|a\ polo\-pass\ benefit|a\ polo\ pass\-benefit|the\ polo\-pass\-benefit|the\ polo\-pass\ benefits|the\ polo\ pass\-benefits|the\ polo\-pass\-benefits|polo\-pass\ benefits\ programs|polo\-pass\-benefits\ programs|polo\ pass\-benefits\ programs|annual\ polo\ pass\ benefit|annual\ polo\ pass\ benefits|annual\ polo\ pass\ benefit\ program|annual\ polo\ pass\ benefit\ plan|polo\ pass\ benefit\ for\ interns|polo\ pass\ benefits\ for\ interns|polo\ pass\ benefit\ program\ for\ interns|generous\ polo\ pass\ benefit|generous\ polo\ pass\ benefits|polo\ pass\ benefit\ for\ you|polo\ pass\ benefits\ for\ you|with\ a\ polo\ pass\ benefit|with\ a\ polo\ pass\ benefits|polo\ pass\ benefit\ program\ for\ team|polo\ pass\ benefits\ program\ for\ team|polo\ pass\ benefit\ plan\ for\ team|polo\ pass\ benefits\ plan\ for\ team|polo\ pass\ benefit\ program\ for\ the\ team|polo\ pass\ benefit\ plan\ for\ the\ team|polo\ pass\ benefit\ program\ for\ our\ team|polo\ pass\ benefit\ plan\ for\ our\ team|polo\ pass\ benefit\ package\ for\ team|polo\ pass\ benefits\ package\ for\ team|polo\ pass\ benefit\ programs\ for\ team|polo\ pass\ benefit\ plans\ for\ team|polo\ pass\ benefit\ for\ new\ hires|polo\ pass\ benefits\ for\ new\ hires|polo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ polo\ pass\ benefit|quarterly\ polo\ pass\ benefits|quarterly\ polo\ pass\ benefit\ program|quarterly\ polo\ pass\ benefit\ plan|polo\ passs\ benefit|polo\ passs\ benefits|polo\ pass\ benefit\ monthly|polo\ pass\ benefits\ monthly|wellness\ polo\ pass\ benefit|polo\ pass\ benefit\.\.\.|polo\ pass\ benefit\ program\ for\ all\ employees|polo\ pass\ benefit\ plan\ for\ all\ staff|polo\ pass\ benefit\ package\ for\ employees|polo\ pass\ benefit\ program\ for\ contractors|polo\ pass\ benefit\ scheme\ for\ employees|polo\ pass\ benefit\ available\ for\ employees|polo\ pass\ benefit\ included\ for\ staff|polo\ pass\ benefit\ stipend|polo\ pass\ benefit\ of\ \$100|polo\ pass\ benefits\ program\ for\ all\ employees|polo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ polo\ pass\ benefit|free\ monthly\ polo\ pass\ benefits|monthly\ free\ polo\ pass\ benefit|free\ weekly\ polo\ pass\ benefit|free\ annual\ polo\ pass\ benefit|free\ quarterly\ polo\ pass\ benefit|weekly\ polo\ pass\ benefit|weekly\ polo\ pass\ benefits|daily\ polo\ pass\ benefit|daily\ polo\ pass\ benefits|generous\ polo\ pass\ benefit\ program|generous\ polo\ pass\ benefits\ program|generous\ polo\ pass\ benefit\ plan|generous\ polo\ pass\ benefit\ package|monthly\ polo\ pass\ benefit\ package|monthly\ polo\ pass\ benefits\ package|annual\ polo\ pass\ benefit\ package|quarterly\ polo\ pass\ benefit\ package|weekly\ polo\ pass\ benefit\ package|monthly\ polo\ pass\ stipend\ benefit|polo\ pass\ benefit\ entitlement|polo\ pass\ benefits\ entitlement|polo\ pass\ benefit\ offer|polo\ pass\ benefits\ offer|polo\ pass\ benefit\ perk|polo\ pass\ benefits\ perk|polo\ pass\ benefit\ available\ for\ staff|polo\ pass\ benefit\ \(included\)|polo\ pass\ benefits\ \(included\)|free\ polo\ pass\ benefit\ for\ staff|free\ polo\ pass\ benefits\ for\ staff|free\ polo\ pass\ benefit\ for\ employees|free\ polo\ pass\ benefits\ for\ employees|free\ polo\ pass\ benefit\ for\ team|free\ polo\ pass\ benefit\ for\ all\ staff|free\ polo\ pass\ benefit\ for\ our\ staff|free\ polo\ pass\ benefit\ for\ our\ team|our\ polo\ pass\ benefit\ program|our\ polo\ pass\ benefits\ program|our\ polo\ pass\ benefit\ plan|our\ polo\ pass\ benefits\ plan|our\ polo\ pass\ benefit\ package|our\ polo\ pass\ benefits\ package|your\ polo\ pass\ benefit\ program|your\ polo\ pass\ benefit\ plan|polo\ pass\ benefit\ for\ remote\ staff|polo\ pass\ benefits\ for\ remote\ staff|polo\ pass\ benefit\ for\ remote\ employees|polo\ pass\ benefits\ for\ remote\ employees|polo\ pass\ benefit\ for\ remote\ team|polo\ pass\ benefit\ for\ remote\ workers|polo\ pass\ benefit\ for\ remote\ team\ members|remote\ polo\ pass\ benefit|remote\ polo\ pass\ benefits|remote\ polo\ pass\ benefit\ program|polo\ pass\ benefit\ for\ hybrid\ staff|polo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ polo\ pass\ benefit|polo\ pass\ benefit\ for\ on\-site\ staff|staff\ polo\ pass\ benefit|staff\ polo\ pass\ benefits|polo\ pass\ benefit\ schemes|polo\ pass\ benefits\ schemes|polo\ pass\ benefit\ of\ \$50|polo\ pass\ benefits\ of\ \$50|polo\ pass\ benefit\ of\ \$25|polo\ pass\ benefit\ of\ \$200|monthly\ free\ polo\ pass\ benefits|free\ monthly\ polo\ pass\ benefit\ program|with\ polo\ pass\ benefits|with\ the\ polo\ pass\ benefit|with\ the\ polo\ pass\ benefits|our\ polo\ pass\ benefit\ for\ staff|our\ polo\ pass\ benefits\ for\ staff|our\ polo\ pass\ benefit\ for\ employees|our\ polo\ pass\ benefit\ for\ team|your\ polo\ pass\ benefit\ for\ staff|polo\ pass\ benefits\ provided|polo\ pass\ benefit\ provided\ for\ staff|weekly\ polo\ pass\ benefit\ program|weekly\ polo\ pass\ benefits\ program|weekly\ polo\ pass\ benefit\ plan|daily\ polo\ pass\ benefit\ program|polo\ pass\ benefit\ for\ part\-timers|polo\ pass\ benefits\ for\ part\-timers|polo\ pass\ benefit\ for\ part\-time\ staff|polo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ polo\ pass\ benefit|complimentary\ polo\ pass\ benefits|polo\ pass\ benefit\ for\ vendors|polo\ pass\ benefits\ for\ vendors|polo\ pass\ benefit\ onsite|polo\ pass\ benefits\ onsite|polo\ pass\ benefit\ on\-site|polo\ pass\ benefit\ for\ seasonal\ staff|polo\ pass\ benefits\ for\ seasonal\ staff|polo\ pass\ benefit\ for\ temporary\ staff|polo\ pass\ benefits\ for\ temporary\ staff|polo\ pass\ benefit\ for\ contract\ staff|polo\ pass\ benefits\ for\ contract\ staff|polo\ pass\ benefits\ for\ on\-site\ staff|polo\ pass\ benefits\ for\ on\-site\ employees|polo\ pass\ benefits\ for\ hybrid\ staff|polo\ pass\ benefits\ for\ hybrid\ employees|polo\ pass\ benefit\ for\ hybrid\ team|polo\ pass\ benefits\ for\ hybrid\ team|polo\ pass\ benefits\ for\ remote\ workers|polo\ pass\ benefit\ for\ on\-site\ team|polo\ pass\ benefits\ for\ on\-site\ team|polo\ pass\ benefit\ for\ on\-site\ workers|polo\ pass\ benefits\ for\ on\-site\ workers|polo\ pass\ benefit\ included\ for\ everyone|polo\ pass\ benefits\ included\ for\ everyone|polo\ pass\ benefit\ \(free\)|polo\ pass\ benefits\ \(free\)|polo\ pass\ benefit\ for\ seasonal\ employees|polo\ pass\ benefit\ for\ temporary\ employees|seasonal\ polo\ pass\ benefit|temporary\ polo\ pass\ benefit|polo\ pass\ benefit\ for\ seasonal\ workers|polo\ pass\ benefits\ for\ seasonal\ workers|polo\ pass\ benefit\ for\ contract\ workers|polo\ pass\ benefits\ for\ contract\ workers|polo\ pass\ benefit\ for\ hybrid\ workers|polo\ pass\ benefits\ for\ hybrid\ workers|polo\ pass\ benefit\ options|polo\ pass\ benefits\ options|polo\ pass\ benefit\ option|polo\ pass\ benefit\ for\ volunteers|polo\ pass\ benefits\ for\ volunteers|polo\ pass\ benefits\?|polo\ pass\ benefits:|polo\ pass\ benefits\.|polo\ pass\ benefits!|polo\ pass\ benefits\)|polo\ pass\ benefit\ included\ for\ all|employees\ polo\ pass\ benefit|employees\ polo\ pass\ benefits|a\ polo\ pass\ benefit\ for\ employees|a\ polo\ pass\ benefit\ for\ staff|the\ polo\ pass\ benefit\ for\ employees|the\ polo\ pass\ benefit\ for\ staff|polo\ pass\ benefit\ for\ the\ whole\ team|polo\ pass\ benefits\ for\ the\ whole\ team|polo\ pass\ benefit\ for\ everybody|polo\ pass\ benefits\ for\ everybody|paid\ polo\ pass\ benefit|paid\ polo\ pass\ benefits|polo\ pass\ benefit\ reimbursement|polo\ pass\ benefits\ reimbursement|polo\ pass\ benefit\ for\ new\ staff|polo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ polo\ pass\ benefit|includes\ generous\ polo\ pass\ benefit|polo\ pass\ benefit\ for\ new\ employees|polo\ pass\ benefits\ for\ new\ employees|polo\ pass\ benefit\ for\ all|polo\ pass\ benefits\ for\ all|polo\ pass\ benefit\ for\ the\ staff|polo\ pass\ benefits\ for\ the\ staff|polo\ pass\ benefit\ for\ the\ employees|polo\ pass\ benefits\ for\ the\ employees|polo\ pass\ benefit\ for\ people|polo\ pass\ benefits\ for\ people|polo\ pass\ benefit\ for\ the\ office|polo\ pass\ benefits\ for\ the\ office|offers\ polo\ pass\ benefit|offers\ polo\ pass\ benefits|polo\ pass\ benefit\ at\ no\ cost|polo\ pass\ benefits\ at\ no\ cost|polo\ pass\ benefit\ annually|polo\ pass\ benefits\ annually|polo\ pass\ benefit\ yearly|polo\ pass\ benefits\ yearly|polo\ pass\ benefit\ for\ staff\ members|polo\ pass\ benefits\ for\ staff\ members|polo\ pass\ benefit\ of\ \$75|polo\ pass\ benefit\ of\ \$150|polo\ pass\ benefit\ of\ \$1000|yearly\ polo\ pass\ benefit|yearly\ polo\ pass\ benefits|we\ offer\ a\ polo\ pass\ benefit|we\ offer\ polo\ pass\ benefit|polo\ pass\ benefit\ applies|polo\ pass\ benefits\ apply|polo\ pass\ benefit\ eligibility|polo\ pass\ benefits\ eligibility|polo\ pass\ benefit\ for\ freelancers|polo\ pass\ benefits\ for\ freelancers|polo\ pass\ benefit\ for\ gig\ workers|polo\ pass\ benefit\ for\ shift\ workers|polo\ pass\ benefit\ for\ night\ staff|polo\ pass\ benefit\ for\ weekend\ staff|polo\ pass\ benefit\ for\ hourly\ staff|polo\ pass\ benefit\ for\ managers|polo\ pass\ benefit\ for\ directors|polo\ pass\ benefit\ for\ drivers|polo\ pass\ benefit\ for\ nurses|polo\ pass\ benefit\ for\ trainees|polo\ pass\ benefit\ for\ part\-time\ workers|polo\ pass\ benefits\ for\ part\-time\ workers|polo\ pass\ benefit\ for\ full\-time\ workers|polo\ pass\ benefits\ for\ full\-time\ workers|polo\ pass\ benefit\ for\ our\ contractors|polo\ pass\ benefits\ for\ our\ contractors|polo\ pass\ benefit\ of\ \$250|polo\ pass\ benefit\ of\ \$300|polo\ pass\ benefit\ worth\ \$100|polo\ pass\ benefit\ worth\ \$500|polo\ pass\ benefit\ up\ to\ \$100|polo\ pass\ benefits\ up\ to\ \$100|polo\ pass\ benefit\ \(monthly\)|polo\ pass\ benefits\ \(monthly\)|polo\ pass\ benefit\ \(remote\)|polo\ pass\ benefit\ \(for\ employees\)|polo\ pass\ benefit\ subsidy|polo\ pass\ benefit\ discount|polo\ pass\ benefit\ voucher|subsidized\ polo\ pass\ benefit|subsidized\ polo\ pass\ benefits|company\ polo\ pass\ benefit|company\ polo\ pass\ benefits|polo\ pass\ benefit\ –\ program|polo\ pass\ benefit\ –\ included|polo\ pass\ benefit!!|polo\ pass\ benefits!!|polo\ pass\ benefit!\?|polo\ pass\ benefit\ for\ students|polo\ pass\ benefits\ for\ students|polo\ pass\ benefit\ for\ learners|polo\ pass\ benefits\ for\ learners|polo\ pass\ benefit\ for\ pupils|polo\ pass\ benefit\ for\ teachers|polo\ pass\ benefit\ for\ parents|polo\ pass\ benefit\ for\ graduates|polo\ pass\ benefit\ for\ alumni|polo\ pass\ benefit\ for\ a\ student|student\ polo\ pass\ benefit|student\ polo\ pass\ benefits|polo\ pass\ benefit\ credit|polo\ pass\ benefits\ credit|polo\ pass\ benefit\ credits|polo\ pass\ benefit\ worth\ \$250|polo\ pass\ benefits\ worth\ \$250|polo\ pass\ benefit\ worth\ \$50|polo\ pass\ benefit\ worth\ \$200|polo\ pass\ benefit\ worth\ \$75|polo\ pass\ benefit\ worth\ \$150|polo\ pass\ benefit\ of\ \$500|polo\ pass\ benefits\ of\ \$500|polo\ pass\ benefit\ up\ to\ \$250|polo\ pass\ benefits\ up\ to\ \$250|polo\ pass\ benefit\ allowance|polo\ pass\ benefits\ allowance|polo\ pass\ benefit\ cashback|polo\ pass\ benefit\ rebate|polo\ pass\ benefit\ refund|polo\ pass\ benefit\-programs|polo\ pass\ benefits\-programs|polo\ pass\ benefit\-plans|polo\ pass\ benefit\-packages|polo\ pass\ benefit–program|polo\ pass\ benefit–programs|polo\ pass\ benefit–plan|polo\ pass\ benefit–plans|polo\ pass\ benefit–package|polo\ pass\ benefit–packages|polo\ pass\ benefits–program|polo\ pass\ benefits–programs|polo\ pass\ benefit—program|polo\ pass\ benefit—programs|polo\ pass\ benefit—plan|polo\ pass\ benefit—package|polo\ pass\ benefit\ \(staff\)|polo\ pass\ benefits\ \(staff\)|polo\ pass\ benefit\ \(employees\)|polo\ pass\ benefit\ \(team\)|polo\ pass\ benefit\ \(all\ staff\)|polo\ pass\ benefit\ \(everyone\)|polo\ pass\ benefit\ \(for\ staff\)|no\ polo\ pass\ benefit|no\ polo\ pass\ benefits|polo\ pass\ benefit\ policy|polo\ pass\ benefits\ policy|polo\ pass\ benefit\ policies|polo\ pass\ benefits–plan|polo\ pass\ benefits–plans|polo\ pass\ benefits–package|polo\ pass\ benefits–packages|polo\ pass\ benefits—program|polo\ pass\ benefits—programs|polo\ pass\ benefits—plan|polo\ pass\ benefits—plans|polo\ pass\ benefits—package|polo\ pass\ benefits—packages|polo\ pass\ benefit—plans|polo\ pass\ benefit—packages|polo\ pass\ benefit\-perk|polo\ pass\ benefit\-perks|polo\ pass\ benefits\-perk|polo\ pass\ benefit\-scheme|polo\ pass\ benefit\-schemes|polo\ pass\ benefit\-option|polo\ pass\ benefit\-options|polo\ pass\ benefit\-policy|polo\ pass\ benefit\-policies|polo\ pass\ benefit\-entitlement|polo\ pass\ benefit\-reimbursement|polo\ pass\ benefit\-stipend|polo\ pass\ benefit\-allowance|a\ polo\ pass\ benefit\ plan|a\ polo\ pass\ benefit\ plans|a\ polo\ pass\ benefit\ package|a\ polo\ pass\ benefit\ packages|a\ polo\ pass\ benefits\ plan|a\ polo\ pass\ benefits\ package|a\ polo\ pass\ benefit\ perk|a\ polo\ pass\ benefit\ scheme|a\ polo\ pass\ benefit\ policy|the\ polo\ pass\ benefit\ plan|the\ polo\ pass\ benefit\ package|the\ polo\ pass\ benefits\ plan|the\ polo\ pass\ benefits\ package|the\ polo\ pass\ benefit\ perk|the\ polo\ pass\ benefit\ scheme|polo\ pass\ benefit\ today|polo\ pass\ benefits\ today|polo\ pass\ benefit\ now|polo\ pass\ benefits\ now|polo\ pass\ benefit\ plan\ today|polo\ pass\ benefit\ program\ today|polo\ pass\ benefit\ of\ \$400|polo\ pass\ benefits\ of\ \$400|polo\ pass\ benefit\ worth\ \$400|polo\ pass\ benefits\ worth\ \$400|polo\ pass\ benefit\ up\ to\ \$400|polo\ pass\ benefits\ up\ to\ \$400|polo\ pass\ benefit\ of\ \$600|polo\ pass\ benefits\ of\ \$600|polo\ pass\ benefit\ worth\ \$600|polo\ pass\ benefits\ worth\ \$600|polo\ pass\ benefit\ up\ to\ \$600|polo\ pass\ benefits\ up\ to\ \$600|polo\ pass\ benefit\ of\ \$800|polo\ pass\ benefits\ of\ \$800|polo\ pass\ benefit\ worth\ \$800|polo\ pass\ benefits\ worth\ \$800|polo\ pass\ benefit\ up\ to\ \$800|polo\ pass\ benefits\ up\ to\ \$800|polo\ pass\ benefit\ for\ dads|polo\ pass\ benefits\ for\ dads|polo\ pass\ benefit\ for\ fathers|polo\ pass\ benefits\ for\ fathers|polo\ pass\ benefits\ for\ parents|polo\ pass\ benefit\ for\ crew|polo\ pass\ benefits\ for\ crew|polo\ pass\ benefit\ for\ aides|polo\ pass\ benefits\ for\ aides|polo\ pass\ benefit\ for\ temps|polo\ pass\ benefits\ for\ temps|polo\ pass\ benefit\ for\ helpers|polo\ pass\ benefits\ for\ helpers|polo\ pass\ benefit\ for\ apprentices|polo\ pass\ benefits\ for\ apprentices|polo\ pass\ benefit\ for\ applicants|polo\ pass\ benefits\ for\ applicants|polo\ pass\ benefit\ for\ candidates|polo\ pass\ benefits\ for\ candidates|polo\ pass\ benefit\ for\ executives|polo\ pass\ benefits\ for\ executives|polo\ pass\ benefit\ bonus|polo\ pass\ benefits\ bonus|polo\ pass\ benefit\ grant|polo\ pass\ benefits\ grant|polo\ pass\ benefit\ points|polo\ pass\ benefits\ points|polo\ pass\ benefit\ reward|polo\ pass\ benefits\ reward|polo\ pass\ benefit\ coverage|polo\ pass\ benefits\ coverage|polo\ pass\ benefit\ fund|polo\ pass\ benefits\ fund|polo\ pass\ benefit\ support|polo\ pass\ benefits\ support|additional\ polo\ pass\ benefit|additional\ polo\ pass\ benefits|extra\ polo\ pass\ benefit|extra\ polo\ pass\ benefits|polo\ pass\ benefit\ \$400|polo\ pass\ benefits\ \$400|polo\ pass\ benefit\ \$600|polo\ pass\ benefits\ \$600|polo\ pass\ benefit\ \$800|polo\ pass\ benefits\ \$800|polo\ pass\ benefit\ \$900|polo\ pass\ benefits\ \$900|polo\ pass\ benefit\ of\ \$900|polo\ pass\ benefits\ of\ \$900|polo\ pass\ benefit\ worth\ \$900|polo\ pass\ benefits\ worth\ \$900|polo\ pass\ benefit\ up\ to\ \$900|polo\ pass\ benefits\ up\ to\ \$900|polo\ pass\ benefit\ for\ moms|polo\ pass\ benefits\ for\ moms|polo\ pass\ benefit\ for\ mothers|polo\ pass\ benefits\ for\ mothers|polo\ pass\ benefit\ for\ kids|polo\ pass\ benefits\ for\ kids|polo\ pass\ benefit\ for\ children|polo\ pass\ benefits\ for\ children|polo\ pass\ benefit\ for\ seniors|polo\ pass\ benefits\ for\ seniors|polo\ pass\ benefit\ for\ retirees|polo\ pass\ benefits\ for\ retirees|polo\ pass\ benefit\ for\ veterans|polo\ pass\ benefits\ for\ veterans|polo\ pass\ benefit\ for\ spouses|polo\ pass\ benefits\ for\ spouses|polo\ pass\ benefit\ for\ partners|polo\ pass\ benefits\ for\ partners|polo\ pass\ benefit\ for\ families|polo\ pass\ benefits\ for\ families|polo\ pass\ benefit\ for\ dependents|polo\ pass\ benefits\ for\ dependents|polo\ pass\ benefit\ card|polo\ pass\ benefits\ card|polo\ pass\ benefit\ pass|polo\ pass\ benefits\ pass|polo\ pass\ benefit\ access|polo\ pass\ benefits\ access|polo\ pass\ benefit\ entry|polo\ pass\ benefits\ entry|polo\ pass\ benefit\ \$1000|polo\ pass\ benefits\ \$1000|polo\ pass\ benefit\ worth\ \$1000|polo\ pass\ benefits\ worth\ \$1000|polo\ pass\ benefit\ up\ to\ \$1000|polo\ pass\ benefits\ up\ to\ \$1000|polo\ pass\ benefit\ \$125|polo\ pass\ benefits\ \$125|polo\ pass\ benefit\ \$175|polo\ pass\ benefits\ \$175|polo\ pass\ benefit\ for\ grandparents|polo\ pass\ benefits\ for\ grandparents|polo\ pass\ benefit\ for\ toddlers|polo\ pass\ benefits\ for\ toddlers|polo\ pass\ benefit\ for\ infants|polo\ pass\ benefits\ for\ infants|polo\ pass\ benefit\ for\ babies|polo\ pass\ benefits\ for\ babies|polo\ pass\ benefit\ for\ teens|polo\ pass\ benefits\ for\ teens|polo\ pass\ benefit\ for\ teenagers|polo\ pass\ benefits\ for\ teenagers|polo\ pass\ benefit\ for\ adults|polo\ pass\ benefits\ for\ adults|polo\ pass\ benefit\ for\ women|polo\ pass\ benefits\ for\ women|polo\ pass\ benefit\ for\ men|polo\ pass\ benefits\ for\ men|polo\ pass\ benefit\ for\ girls|polo\ pass\ benefits\ for\ girls|polo\ pass\ benefit\ for\ boys|polo\ pass\ benefits\ for\ boys|polo\ pass\ benefit\ ticket|polo\ pass\ benefits\ ticket|polo\ pass\ benefits\ voucher|polo\ pass\ benefit\ membership|polo\ pass\ benefits\ membership|polo\ pass\ benefit\ subscription|polo\ pass\ benefits\ subscription|polo\ pass\ benefit\ \$1500|polo\ pass\ benefits\ \$1500|polo\ pass\ benefit\ worth\ \$1500|polo\ pass\ benefits\ worth\ \$1500|polo\ pass\ benefit\ up\ to\ \$1500|polo\ pass\ benefits\ up\ to\ \$1500|polo\ pass\ benefit\ \$225|polo\ pass\ benefits\ \$225|polo\ pass\ benefit\ \$275|polo\ pass\ benefits\ \$275|polo\ pass\ benefit\ is\ included|polo\ pass\ benefits\ are\ included|polo\ pass\ benefit\ is\ provided|polo\ pass\ benefits\ are\ provided|polo\ pass\ benefit\ \-\ included|polo\ pass\ benefits\ \-\ included|polo\ pass\ benefit\ \-\ provided|polo\ pass\ benefits\ \-\ provided|a\ monthly\ polo\ pass\ benefit|a\ monthly\ polo\ pass\ benefits|the\ monthly\ polo\ pass\ benefit|polo\ pass\ benefit\ per\ month|polo\ pass\ benefits\ per\ month|polo\ pass\ benefit\ per\ year|polo\ pass\ benefits\ per\ year|polo\ pass\ benefit\ \(worth\ \$100\)|polo\ pass\ benefits\ \(worth\ \$100\)|polo\ pass\ benefit\ \&\ more|polo\ pass\ benefits\ \&\ more|polo\ pass\ benefit\ from\ day\ one|polo\ pass\ benefits\ from\ day\ one|polo\ pass\ benefit\ for\ every\ employee|polo\ pass\ benefits\ for\ every\ employee|polo\ pass\ benefit\ for\ each\ employee|polo\ pass\ benefits\ for\ each\ employee|polo\ pass\ benefit\ for\ every\ worker|polo\ pass\ benefits\ for\ every\ worker|polo\ pass\ benefit\ for\ each\ worker|polo\ pass\ benefits\ for\ each\ worker|polo\ pass\ benefit\ for\ employee|polo\ pass\ benefits\ for\ employee|polo\ pass\ benefit\ for\ worker|polo\ pass\ benefits\ for\ worker|polo\ pass\ benefit\ for\ all\ the\ staff|polo\ pass\ benefits\ for\ all\ the\ staff|polo\ pass\ benefit\ for\ all\ the\ employees|polo\ pass\ benefits\ for\ all\ the\ employees|polo\ pass\ benefit\ perks|polo\ pass\ benefits\ perks|polo\ pass\ benefit\ weekly|polo\ pass\ benefits\ weekly|polo\ pass\ benefit\ \$700|polo\ pass\ benefits\ \$700|polo\ pass\ benefit\ \$500|polo\ pass\ benefits\ \$500|polo\ pass\ benefit\ worth\ \$950|polo\ pass\ benefits\ worth\ \$950|polo\ pass\ benefit\ worth\ \$700|polo\ pass\ benefits\ worth\ \$700|polo\ pass\ benefit\ up\ to\ \$700|polo\ pass\ benefits\ up\ to\ \$700|polo\ pass\ benefit\ for\ sons|polo\ pass\ benefits\ for\ sons|polo\ pass\ benefit\ for\ daughters|polo\ pass\ benefits\ for\ daughters|polo\ pass\ benefit\ for\ siblings|polo\ pass\ benefits\ for\ siblings|polo\ pass\ benefit\ for\ brothers|polo\ pass\ benefits\ for\ brothers|polo\ pass\ benefit\ for\ sisters|polo\ pass\ benefits\ for\ sisters|polo\ pass\ benefit\ for\ husbands|polo\ pass\ benefits\ for\ husbands|polo\ pass\ benefit\ for\ wives|polo\ pass\ benefits\ for\ wives|polo\ pass\ benefit\ for\ grandchildren|polo\ pass\ benefits\ for\ grandchildren|polo\ pass\ benefit\ for\ nieces|polo\ pass\ benefits\ for\ nieces|polo\ pass\ benefit\ for\ nephews|polo\ pass\ benefits\ for\ nephews|polo\ pass\ benefit\ for\ uncles|polo\ pass\ benefits\ for\ uncles|polo\ pass\ benefit\ for\ aunts|polo\ pass\ benefits\ for\ aunts|polo\ pass\ benefit\ for\ cousins|polo\ pass\ benefits\ for\ cousins|polo\ pass\ benefit\ wallet|polo\ pass\ benefits\ wallet|polo\ pass\ benefit\ gift|polo\ pass\ benefits\ gift|polo\ pass\ benefit\ coupon|polo\ pass\ benefits\ coupon|polo\ pass\ benefit\ deal|polo\ pass\ benefits\ deal|polo\ pass\ benefit\ credit\ card|polo\ pass\ benefits\ credit\ card|polo\ pass\ benefit\ gift\ card|polo\ pass\ benefits\ gift\ card|polo\ pass\ benefit\ \$2000|polo\ pass\ benefits\ \$2000|polo\ pass\ benefit\ worth\ \$2000|polo\ pass\ benefits\ worth\ \$2000|polo\ pass\ benefit\ up\ to\ \$2000|polo\ pass\ benefits\ up\ to\ \$2000|polo\ pass\ benefit\ \$325|polo\ pass\ benefits\ \$325|polo\ pass\ benefit\ \$375|polo\ pass\ benefits\ \$375|polo\ pass\ benefit…|polo\ pass\ benefits…|polo\ pass\ benefit\ …|polo\ pass\ benefits\ …|polo\ pass\ benefit\-|polo\ pass\ benefits\-|polo\ pass\ benefit\ \-|polo\ pass\ benefits\ \-|polo\ pass\ benefit–|polo\ pass\ benefits–|polo\ pass\ benefit—|polo\ pass\ benefits—|polo\ pass\ benefit\ wallet\ for\ employees|polo\ pass\ benefits\ wallet\ for\ employees|polo\ pass\ benefit\ wallet\ for\ staff|polo\ pass\ benefits\ wallet\ for\ staff|polo\ pass\ benefit\ for\ in\-laws|polo\ pass\ benefits\ for\ in\-laws|polo\ pass\ benefit\ for\ stepchildren|polo\ pass\ benefits\ for\ stepchildren|polo\ pass\ benefit\ for\ stepkids|polo\ pass\ benefits\ for\ stepkids|polo\ pass\ benefit\ for\ foster\ children|polo\ pass\ benefits\ for\ foster\ children|polo\ pass\ benefit\ for\ adopted\ children|polo\ pass\ benefits\ for\ adopted\ children|polo\ pass\ benefit\ for\ godchildren|polo\ pass\ benefits\ for\ godchildren|polo\ pass\ benefit\ for\ grandsons|polo\ pass\ benefits\ for\ grandsons|polo\ pass\ benefit\ for\ granddaughters|polo\ pass\ benefits\ for\ granddaughters|polo\ pass\ benefit\ for\ great\-grandchildren|polo\ pass\ benefits\ for\ great\-grandchildren|polo\ pass\ benefit\ for\ parents\-in\-law|polo\ pass\ benefits\ for\ parents\-in\-law|polo\ pass\ benefit\ for\ mothers\-in\-law|polo\ pass\ benefits\ for\ mothers\-in\-law|polo\ pass\ benefit\ for\ fathers\-in\-law|polo\ pass\ benefits\ for\ fathers\-in\-law|polo\ pass\ benefit\ for\ sisters\-in\-law|polo\ pass\ benefits\ for\ sisters\-in\-law|polo\ pass\ benefit\ for\ brothers\-in\-law|polo\ pass\ benefits\ for\ brothers\-in\-law|polo\ pass\ benefit\ check|polo\ pass\ benefits\ check|polo\ pass\ benefit\ payout|polo\ pass\ benefits\ payout|polo\ pass\ benefit\ app|polo\ pass\ benefits\ app|polo\ pass\ benefit\ portal|polo\ pass\ benefits\ portal|polo\ pass\ benefit\ account|polo\ pass\ benefits\ account|polo\ pass\ benefit\ balance|polo\ pass\ benefits\ balance|polo\ pass\ benefit\ \$2500|polo\ pass\ benefits\ \$2500|polo\ pass\ benefit\ worth\ \$2500|polo\ pass\ benefits\ worth\ \$2500|polo\ pass\ benefit\ up\ to\ \$2500|polo\ pass\ benefits\ up\ to\ \$2500|polo\ pass\ benefit\ \$100|polo\ pass\ benefits\ \$100|polo\ pass\ benefit\ \$425|polo\ pass\ benefits\ \$425|polo\ pass\ benefit\ \$475|polo\ pass\ benefits\ \$475|polo\ pass\ benefit\ each\ month|polo\ pass\ benefits\ each\ month|polo\ pass\ benefit\ every\ month|polo\ pass\ benefits\ every\ month|polo\ pass\ benefit\ each\ year|polo\ pass\ benefits\ each\ year|polo\ pass\ benefit\ every\ year|polo\ pass\ benefits\ every\ year|polo\ pass\ benefit\ each\ week|polo\ pass\ benefits\ each\ week|polo\ pass\ benefit\ every\ week|polo\ pass\ benefits\ every\ week|polo\ pass\ benefit\ each\ day|polo\ pass\ benefits\ each\ day|polo\ pass\ benefit\ every\ day|polo\ pass\ benefits\ every\ day|polo\ pass\ benefit\ per\ week|polo\ pass\ benefits\ per\ week|polo\ pass\ benefit\ per\ day|polo\ pass\ benefits\ per\ day|polo\ pass\ benefit;|polo\ pass\ benefits;|polo\ pass\ benefit,|polo\ pass\ benefits,|polo\ pass\ benefit\ check\ for\ employees|polo\ pass\ benefits\ check\ for\ employees|polo\ pass\ benefit\ account\ for\ staff|polo\ pass\ benefits\ account\ for\ staff|free\ polo\ pass\ benefits\ for\ all\ staff|free\ polo\ pass\ benefit\ for\ all\ employees|free\ polo\ pass\ benefits\ for\ all\ employees|free\ polo\ pass\ benefits\ for\ team|free\ polo\ pass\ benefit\ for\ volunteers|free\ polo\ pass\ benefits\ for\ volunteers|free\ polo\ pass\ benefit\ for\ workers|free\ polo\ pass\ benefits\ for\ workers|free\ polo\ pass\ benefit\ for\ everyone|free\ polo\ pass\ benefits\ for\ everyone|free\ polo\ pass\ benefit\ for\ team\ members|free\ polo\ pass\ benefits\ for\ team\ members|free\ polo\ pass\ benefit\ for\ colleagues|free\ polo\ pass\ benefits\ for\ colleagues|includes\ polo\ pass\ benefit\ for\ staff|includes\ polo\ pass\ benefits\ for\ staff|includes\ polo\ pass\ benefit\ for\ employees|includes\ polo\ pass\ benefits\ for\ employees|includes\ polo\ pass\ benefit\ for\ all\ staff|includes\ polo\ pass\ benefits\ for\ all\ staff|includes\ polo\ pass\ benefit\ for\ all\ employees|includes\ polo\ pass\ benefits\ for\ all\ employees|includes\ polo\ pass\ benefit\ for\ team|includes\ polo\ pass\ benefits\ for\ team|includes\ polo\ pass\ benefit\ for\ volunteers|includes\ polo\ pass\ benefits\ for\ volunteers|includes\ polo\ pass\ benefit\ for\ workers|includes\ polo\ pass\ benefits\ for\ workers|includes\ polo\ pass\ benefit\ for\ everyone|includes\ polo\ pass\ benefits\ for\ everyone|includes\ polo\ pass\ benefit\ for\ team\ members|includes\ polo\ pass\ benefits\ for\ team\ members|includes\ polo\ pass\ benefit\ for\ colleagues|includes\ polo\ pass\ benefits\ for\ colleagues|with\ polo\ pass\ benefit\ for\ staff|with\ polo\ pass\ benefits\ for\ staff|with\ polo\ pass\ benefit\ for\ employees|with\ polo\ pass\ benefits\ for\ employees|with\ polo\ pass\ benefit\ for\ all\ staff|with\ polo\ pass\ benefits\ for\ all\ staff|with\ polo\ pass\ benefit\ for\ all\ employees|with\ polo\ pass\ benefits\ for\ all\ employees|with\ polo\ pass\ benefit\ for\ team|with\ polo\ pass\ benefits\ for\ team|with\ polo\ pass\ benefit\ for\ volunteers|with\ polo\ pass\ benefits\ for\ volunteers|with\ polo\ pass\ benefit\ for\ workers|with\ polo\ pass\ benefits\ for\ workers|with\ polo\ pass\ benefit\ for\ everyone|with\ polo\ pass\ benefits\ for\ everyone|with\ polo\ pass\ benefit\ for\ team\ members|with\ polo\ pass\ benefits\ for\ team\ members|with\ polo\ pass\ benefit\ for\ colleagues|with\ polo\ pass\ benefits\ for\ colleagues|our\ polo\ pass\ benefits\ for\ employees|our\ polo\ pass\ benefit\ for\ all\ staff|our\ polo\ pass\ benefits\ for\ all\ staff|our\ polo\ pass\ benefit\ for\ all\ employees|our\ polo\ pass\ benefits\ for\ all\ employees|our\ polo\ pass\ benefits\ for\ team|our\ polo\ pass\ benefit\ for\ volunteers|our\ polo\ pass\ benefits\ for\ volunteers|our\ polo\ pass\ benefit\ for\ workers|our\ polo\ pass\ benefits\ for\ workers|our\ polo\ pass\ benefit\ for\ everyone|our\ polo\ pass\ benefits\ for\ everyone|our\ polo\ pass\ benefit\ for\ team\ members|our\ polo\ pass\ benefits\ for\ team\ members|our\ polo\ pass\ benefit\ for\ colleagues|our\ polo\ pass\ benefits\ for\ colleagues|your\ polo\ pass\ benefits\ for\ staff|your\ polo\ pass\ benefit\ for\ employees|your\ polo\ pass\ benefits\ for\ employees|your\ polo\ pass\ benefit\ for\ all\ staff|your\ polo\ pass\ benefits\ for\ all\ staff|your\ polo\ pass\ benefit\ for\ all\ employees|your\ polo\ pass\ benefits\ for\ all\ employees|your\ polo\ pass\ benefit\ for\ team|your\ polo\ pass\ benefits\ for\ team|your\ polo\ pass\ benefit\ for\ volunteers|your\ polo\ pass\ benefits\ for\ volunteers|your\ polo\ pass\ benefit\ for\ workers|your\ polo\ pass\ benefits\ for\ workers|your\ polo\ pass\ benefit\ for\ everyone|your\ polo\ pass\ benefits\ for\ everyone|your\ polo\ pass\ benefit\ for\ team\ members|your\ polo\ pass\ benefits\ for\ team\ members|your\ polo\ pass\ benefit\ for\ colleagues|your\ polo\ pass\ benefits\ for\ colleagues|polo\ pass\ benefit\ for\ widows|polo\ pass\ benefits\ for\ widows|polo\ pass\ benefit\ for\ widowers|polo\ pass\ benefits\ for\ widowers|polo\ pass\ benefit\ for\ orphans|polo\ pass\ benefits\ for\ orphans|polo\ pass\ benefit\ for\ foster\ parents|polo\ pass\ benefits\ for\ foster\ parents|polo\ pass\ benefit\ for\ single\ parents|polo\ pass\ benefits\ for\ single\ parents|polo\ pass\ benefit\ for\ new\ parents|polo\ pass\ benefits\ for\ new\ parents|polo\ pass\ benefit\ for\ expecting\ mothers|polo\ pass\ benefits\ for\ expecting\ mothers|polo\ pass\ benefit\ for\ pregnant\ women|polo\ pass\ benefits\ for\ pregnant\ women|polo\ pass\ benefit\ helpline|polo\ pass\ benefits\ helpline|polo\ pass\ benefit\ hotline|polo\ pass\ benefits\ hotline|polo\ pass\ benefit\ center|polo\ pass\ benefits\ center|polo\ pass\ benefit\ centre|polo\ pass\ benefits\ centre|polo\ pass\ benefit\ office|polo\ pass\ benefits\ office|polo\ pass\ benefit\ desk|polo\ pass\ benefits\ desk|polo\ pass\ benefit\ line|polo\ pass\ benefits\ line|polo\ pass\ benefit\ \$3000|polo\ pass\ benefits\ \$3000|polo\ pass\ benefit\ worth\ \$3000|polo\ pass\ benefits\ worth\ \$3000|polo\ pass\ benefit\ up\ to\ \$3000|polo\ pass\ benefits\ up\ to\ \$3000|polo\ pass\ benefit\ \$525|polo\ pass\ benefits\ \$525|polo\ pass\ benefit\ \$575|polo\ pass\ benefits\ \$575|polo\ pass\ benefit\ twice\ a\ month|polo\ pass\ benefits\ twice\ a\ month|polo\ pass\ benefit\ twice\ a\ year|polo\ pass\ benefits\ twice\ a\ year|polo\ pass\ benefit\ once\ a\ month|polo\ pass\ benefits\ once\ a\ month|polo\ pass\ benefit\ once\ a\ year|polo\ pass\ benefits\ once\ a\ year|polo\ pass\ benefit\.\.|polo\ pass\ benefits\.\.|free\ polo\-pass\ benefit|free\ polo\-pass\ benefits|includes\ polo\-pass\ benefit|includes\ polo\-pass\ benefits|with\ polo\-pass\ benefit|with\ polo\-pass\ benefits|our\ polo\-pass\ benefit|our\ polo\-pass\ benefits|your\ polo\-pass\ benefit|your\ polo\-pass\ benefits|a\ polo\-pass\ benefits|the\ polo\-pass\ benefit|monthly\ polo\-pass\ benefit|monthly\ polo\-pass\ benefits|annual\ polo\-pass\ benefit|annual\ polo\-pass\ benefits|generous\ polo\-pass\ benefit|generous\ polo\-pass\ benefits|paid\ polo\-pass\ benefit|paid\ polo\-pass\ benefits|polo\-pass\ benefits\ for\ employees|polo\-pass\ benefits\ for\ all\ staff|polo\-pass\ benefits\ for\ all\ employees|polo\-pass\ benefits\ for\ team|polo\-pass\ benefit\ for\ volunteers|polo\-pass\ benefits\ for\ volunteers|polo\-pass\ benefit\ for\ workers|polo\-pass\ benefits\ for\ workers|polo\-pass\ benefit\ for\ everyone|polo\-pass\ benefits\ for\ everyone|polo\-pass\ benefit\ for\ team\ members|polo\-pass\ benefits\ for\ team\ members|polo\-pass\ benefit\ for\ colleagues|polo\-pass\ benefits\ for\ colleagues|polo\-pass\ benefit\ for\ contractors|polo\-pass\ benefits\ for\ contractors|polo\-pass\ benefit\ for\ interns|polo\-pass\ benefits\ for\ interns|polo\-pass\ benefit\ package|polo\-pass\ benefits\ package|polo\-pass\ benefit\ scheme|polo\-pass\ benefits\ scheme|polo\-pass\ benefit\ policy|polo\-pass\ benefits\ policy|polo\-pass\ benefit\ perk|polo\-pass\ benefits\ perk|polo\-pass\ benefit\ options|polo\-pass\ benefits\ options|polo\ pass\ benefit\ \$3500|polo\ pass\ benefits\ \$3500|polo\ pass\ benefit\ worth\ \$3500|polo\ pass\ benefits\ worth\ \$3500|polo\ pass\ benefit\ up\ to\ \$3500|polo\ pass\ benefits\ up\ to\ \$3500|polo\ pass\ benefit\ \$625|polo\ pass\ benefits\ \$625|polo\ pass\ benefit\ \$675|polo\ pass\ benefits\ \$675|polo\ pass\ benefit\ for\ stepparents|polo\ pass\ benefits\ for\ stepparents|polo\ pass\ benefit\ for\ stepmothers|polo\ pass\ benefits\ for\ stepmothers|polo\ pass\ benefit\ for\ stepfathers|polo\ pass\ benefits\ for\ stepfathers|polo\ pass\ benefit\ for\ godparents|polo\ pass\ benefits\ for\ godparents|polo\ pass\ benefit\ for\ godmothers|polo\ pass\ benefits\ for\ godmothers|polo\ pass\ benefit\ for\ godfathers|polo\ pass\ benefits\ for\ godfathers|polo\ pass\ benefit\ for\ boyfriends|polo\ pass\ benefits\ for\ boyfriends|polo\ pass\ benefit\ for\ girlfriends|polo\ pass\ benefits\ for\ girlfriends|polo\ pass\ benefit\ marketplace|polo\ pass\ benefits\ marketplace|polo\ pass\ benefit\ store|polo\ pass\ benefits\ store|polo\ pass\ benefit\ shop|polo\ pass\ benefits\ shop|polo\ pass\ benefit\ catalog|polo\ pass\ benefits\ catalog|polo\ pass\ benefit\ catalogue|polo\ pass\ benefits\ catalogue|polo\ pass\ benefit\ directory|polo\ pass\ benefits\ directory|polo\ pass\ benefit\ guide|polo\ pass\ benefits\ guide|polo\ pass\ benefit\ handbook|polo\ pass\ benefits\ handbook|polo\ pass\ benefit\ every\ other\ month|polo\ pass\ benefits\ every\ other\ month|polo\ pass\ benefit\ every\ other\ year|polo\ pass\ benefits\ every\ other\ year|polo\ pass\ benefit\ every\ other\ week|polo\ pass\ benefits\ every\ other\ week|polo\ pass\ benefit\ twice\ weekly|polo\ pass\ benefits\ twice\ weekly|polo\ pass\ benefit\ twice\ monthly|polo\ pass\ benefits\ twice\ monthly|polo\ pass\ benefit\ twice\ yearly|polo\ pass\ benefits\ twice\ yearly|polo\ pass\ benefit\ once\ weekly|polo\ pass\ benefits\ once\ weekly|polo\ pass\ benefits\.\.\.|"polo\ pass\ benefit"|"polo\ pass\ benefits"|'polo\ pass\ benefit'|'polo\ pass\ benefits'|“polo\ pass\ benefit”|“polo\ pass\ benefits”|‘polo\ pass\ benefit’|‘polo\ pass\ benefits’|\[polo\ pass\ benefit\]|\[polo\ pass\ benefits\]|\{polo\ pass\ benefit\}|\{polo\ pass\ benefits\}|«polo\ pass\ benefit»|«polo\ pass\ benefits»|\(polo\ pass\ benefit|\(polo\ pass\ benefits|\[polo\ pass\ benefit|\[polo\ pass\ benefits|polo​\ pass\ benefit|polo​\ pass\ benefits|polo\ pass\ bene​fit|polo\ pass\ bene​fits|polo‌\ pass\ benefit|polo‌\ pass\ benefits|polo\ pass\ bene‌fit|polo\ pass\ bene‌fits|polo‍\ pass\ benefit|polo‍\ pass\ benefits|polo\ pass\ bene‍fit|polo\ pass\ bene‍fits|polo­\ pass\ benefit|polo­\ pass\ benefits|polo\ pass\ bene­fit|polo\ pass\ bene­fits|polo⁠\ pass\ benefit|polo⁠\ pass\ benefits|polo\ pass\ bene⁠fit|polo\ pass\ bene⁠fits|polo﻿\ pass\ benefit|polo﻿\ pass\ benefits|polo\ pass\ bene﻿fit|polo\ pass\ bene﻿fits|polo\ pass\ benefit\ \&\ perks|polo\ pass\ benefits\ \&\ perks|polo\ pass\ benefit\ \+\ perks|polo\ pass\ benefits\ \+\ perks|polo\ pass\ benefit\ \&\ benefits|polo\ pass\ benefits\ \&\ benefits|polo\ pass\ benefit\ \+\ benefits|polo\ pass\ benefits\ \+\ benefits|polo\ pass\ benefit\ \&\ extras|polo\ pass\ benefits\ \&\ extras|polo\ pass\ benefit\ \+\ extras|polo\ pass\ benefits\ \+\ extras|plus\ polo\ pass\ benefit|plus\ polo\ pass\ benefits|plus\ polo\ pass\ benefit\ program|plus\ polo\ pass\ benefits\ program|also\ polo\ pass\ benefit|also\ polo\ pass\ benefits|also\ polo\ pass\ benefit\ program|also\ polo\ pass\ benefits\ program|our\ polo\ pass\ benefit\ scheme|our\ polo\ pass\ benefits\ scheme|our\ polo\ pass\ benefit\ perk|our\ polo\ pass\ benefits\ perk|your\ polo\ pass\ benefits\ program|your\ polo\ pass\ benefits\ plan|your\ polo\ pass\ benefit\ package|your\ polo\ pass\ benefits\ package|your\ polo\ pass\ benefit\ scheme|your\ polo\ pass\ benefits\ scheme|your\ polo\ pass\ benefit\ perk|your\ polo\ pass\ benefits\ perk|the\ polo\ pass\ benefits\ program|the\ polo\ pass\ benefits\ scheme|the\ polo\ pass\ benefits\ perk|a\ polo\ pass\ benefits\ scheme|a\ polo\ pass\ benefits\ perk|free\ polo\ pass\ benefit\ package|free\ polo\ pass\ benefits\ package|free\ polo\ pass\ benefit\ scheme|free\ polo\ pass\ benefits\ scheme|free\ polo\ pass\ benefit\ perk|free\ polo\ pass\ benefits\ perk|staff\ polo\ pass\ benefits\ program|staff\ polo\ pass\ benefit\ plan|staff\ polo\ pass\ benefits\ plan|staff\ polo\ pass\ benefit\ package|staff\ polo\ pass\ benefits\ package|staff\ polo\ pass\ benefit\ scheme|staff\ polo\ pass\ benefits\ scheme|staff\ polo\ pass\ benefit\ perk|staff\ polo\ pass\ benefits\ perk|employee\ polo\ pass\ benefits\ plan|employee\ polo\ pass\ benefit\ package|employee\ polo\ pass\ benefits\ package|employee\ polo\ pass\ benefit\ scheme|employee\ polo\ pass\ benefits\ scheme|employee\ polo\ pass\ benefit\ perk|employee\ polo\ pass\ benefits\ perk|monthly\ polo\ pass\ benefit\ scheme|monthly\ polo\ pass\ benefits\ scheme|monthly\ polo\ pass\ benefit\ perk|monthly\ polo\ pass\ benefits\ perk|annual\ polo\ pass\ benefits\ program|annual\ polo\ pass\ benefits\ plan|annual\ polo\ pass\ benefits\ package|annual\ polo\ pass\ benefit\ scheme|annual\ polo\ pass\ benefits\ scheme|annual\ polo\ pass\ benefit\ perk|annual\ polo\ pass\ benefits\ perk|generous\ polo\ pass\ benefits\ plan|generous\ polo\ pass\ benefits\ package|generous\ polo\ pass\ benefit\ scheme|generous\ polo\ pass\ benefits\ scheme|generous\ polo\ pass\ benefit\ perk|generous\ polo\ pass\ benefits\ perk|paid\ polo\ pass\ benefit\ program|paid\ polo\ pass\ benefits\ program|paid\ polo\ pass\ benefit\ plan|paid\ polo\ pass\ benefits\ plan|paid\ polo\ pass\ benefit\ package|paid\ polo\ pass\ benefits\ package|paid\ polo\ pass\ benefit\ scheme|paid\ polo\ pass\ benefits\ scheme|paid\ polo\ pass\ benefit\ perk|paid\ polo\ pass\ benefits\ perk|includes\ polo\ pass\ benefits\ program|includes\ polo\ pass\ benefit\ plan|includes\ polo\ pass\ benefits\ plan|includes\ polo\ pass\ benefit\ package|includes\ polo\ pass\ benefits\ package|includes\ polo\ pass\ benefit\ scheme|includes\ polo\ pass\ benefits\ scheme|includes\ polo\ pass\ benefit\ perk|includes\ polo\ pass\ benefits\ perk|with\ polo\ pass\ benefit\ program|with\ polo\ pass\ benefits\ program|with\ polo\ pass\ benefit\ plan|with\ polo\ pass\ benefits\ plan|with\ polo\ pass\ benefit\ package|with\ polo\ pass\ benefits\ package|with\ polo\ pass\ benefit\ scheme|with\ polo\ pass\ benefits\ scheme|with\ polo\ pass\ benefit\ perk|with\ polo\ pass\ benefits\ perk|polo\ pass\ benefit\ for\ fiances|polo\ pass\ benefits\ for\ fiances|polo\ pass\ benefit\ for\ fiancees|polo\ pass\ benefits\ for\ fiancees|polo\ pass\ benefit\ for\ roommates|polo\ pass\ benefits\ for\ roommates|polo\ pass\ benefit\ for\ housemates|polo\ pass\ benefits\ for\ housemates|polo\ pass\ benefit\ for\ neighbors|polo\ pass\ benefits\ for\ neighbors|polo\ pass\ benefit\ for\ neighbours|polo\ pass\ benefits\ for\ neighbours|polo\ pass\ benefit\ for\ guests|polo\ pass\ benefits\ for\ guests|polo\ pass\ benefit\ for\ visitors|polo\ pass\ benefits\ for\ visitors|polo\ pass\ benefit\ lounge|polo\ pass\ benefits\ lounge|polo\ pass\ benefit\ room|polo\ pass\ benefits\ room|polo\ pass\ benefit\ space|polo\ pass\ benefits\ space|polo\ pass\ benefit\ area|polo\ pass\ benefits\ area|polo\ pass\ benefit\ zone|polo\ pass\ benefits\ zone|polo\ pass\ benefit\ corner|polo\ pass\ benefits\ corner|polo\ pass\ benefit\ hub|polo\ pass\ benefits\ hub|polo\ pass\ benefit\ club|polo\ pass\ benefits\ club|polo\ pass\ benefit\ \$4000|polo\ pass\ benefits\ \$4000|polo\ pass\ benefit\ worth\ \$4000|polo\ pass\ benefits\ worth\ \$4000|polo\ pass\ benefit\ up\ to\ \$4000|polo\ pass\ benefits\ up\ to\ \$4000|polo\ pass\ benefit\ \$725|polo\ pass\ benefits\ \$725|polo\ pass\ benefit\ \$775|polo\ pass\ benefits\ \$775|polo\ pass\ benefit\ every\ fortnight|polo\ pass\ benefits\ every\ fortnight|polo\ pass\ benefit\ fortnightly|polo\ pass\ benefits\ fortnightly|polo\ pass\ benefit\ biweekly|polo\ pass\ benefits\ biweekly|polo\ pass\ benefit\ every\ two\ weeks|polo\ pass\ benefits\ every\ two\ weeks|polo\ pass\ benefit\ every\ two\ months|polo\ pass\ benefits\ every\ two\ months|polo\ pass\ benefit\~|polo\ pass\ benefits\~|polo\ pass\ benefit\*|polo\ pass\ benefits\*|polo\ pass\ benefit\ for\ landlords|polo\ pass\ benefits\ for\ landlords|polo\ pass\ benefit\ for\ landladies|polo\ pass\ benefits\ for\ landladies|polo\ pass\ benefit\ for\ tenants|polo\ pass\ benefits\ for\ tenants|polo\ pass\ benefit\ for\ renters|polo\ pass\ benefits\ for\ renters|polo\ pass\ benefit\ for\ homeowners|polo\ pass\ benefits\ for\ homeowners|polo\ pass\ benefit\ for\ residents|polo\ pass\ benefits\ for\ residents|polo\ pass\ benefit\ for\ occupants|polo\ pass\ benefits\ for\ occupants|polo\ pass\ benefit\ for\ dwellers|polo\ pass\ benefits\ for\ dwellers|polo\ pass\ benefit\ for\ lodgers|polo\ pass\ benefits\ for\ lodgers|polo\ pass\ benefit\ for\ boarders|polo\ pass\ benefits\ for\ boarders|polo\ pass\ benefit\ arena|polo\ pass\ benefits\ arena|polo\ pass\ benefit\ stadium|polo\ pass\ benefits\ stadium|polo\ pass\ benefit\ venue|polo\ pass\ benefits\ venue|polo\ pass\ benefit\ campus|polo\ pass\ benefits\ campus|polo\ pass\ benefit\ facility|polo\ pass\ benefits\ facility|polo\ pass\ benefit\ complex|polo\ pass\ benefits\ complex|polo\ pass\ benefit\ pavilion|polo\ pass\ benefits\ pavilion|polo\ pass\ benefit\ terrace|polo\ pass\ benefits\ terrace|polo\ pass\ benefit\ balcony|polo\ pass\ benefits\ balcony|polo\ pass\ benefit\ deck|polo\ pass\ benefits\ deck|polo\ pass\ benefit\ patio|polo\ pass\ benefits\ patio|polo\ pass\ benefit\ \$4500|polo\ pass\ benefits\ \$4500|polo\ pass\ benefit\ worth\ \$4500|polo\ pass\ benefits\ worth\ \$4500|polo\ pass\ benefit\ up\ to\ \$4500|polo\ pass\ benefits\ up\ to\ \$4500|polo\ pass\ benefit\ \$825|polo\ pass\ benefits\ \$825|polo\ pass\ benefit\ \$875|polo\ pass\ benefits\ \$875|polo\ pass\ benefit\ each\ quarter|polo\ pass\ benefits\ each\ quarter|polo\ pass\ benefit\ per\ quarter|polo\ pass\ benefits\ per\ quarter|polo\ pass\ benefit\ every\ semester|polo\ pass\ benefits\ every\ semester|polo\ pass\ benefit\ each\ semester|polo\ pass\ benefits\ each\ semester|polo\ pass\ benefit\ per\ semester|polo\ pass\ benefits\ per\ semester|polo\ pass\ benefit\ every\ trimester|polo\ pass\ benefits\ every\ trimester|polo\ pass\ benefit\^|polo\ pass\ benefits\^|polo\ pass\ benefit\#|polo\ pass\ benefits\#|polo\ pass\ benefit@|polo\ pass\ benefits@|•polo\ pass\ benefit|•polo\ pass\ benefits|\*\ polo\ pass\ benefit|\*\ polo\ pass\ benefits|>\ polo\ pass\ benefit|>\ polo\ pass\ benefits|—\ polo\ pass\ benefit|—\ polo\ pass\ benefits|–\ polo\ pass\ benefit|–\ polo\ pass\ benefits|enjoy\ polo\ pass\ benefit|enjoy\ polo\ pass\ benefits|enjoy\ polo\ pass\ benefit\ program|enjoy\ polo\ pass\ benefits\ program|get\ polo\ pass\ benefit|get\ polo\ pass\ benefits|get\ polo\ pass\ benefit\ program|get\ polo\ pass\ benefits\ program|receive\ polo\ pass\ benefit|receive\ polo\ pass\ benefits|receive\ polo\ pass\ benefit\ program|receive\ polo\ pass\ benefits\ program|offering\ polo\ pass\ benefit|offering\ polo\ pass\ benefits|offering\ polo\ pass\ benefit\ program|offering\ polo\ pass\ benefits\ program|providing\ polo\ pass\ benefit|providing\ polo\ pass\ benefits|providing\ polo\ pass\ benefit\ program|providing\ polo\ pass\ benefits\ program|featuring\ polo\ pass\ benefit|featuring\ polo\ pass\ benefits|featuring\ polo\ pass\ benefit\ program|featuring\ polo\ pass\ benefits\ program|polo\ pass\ benefit\ \&\ rewards|polo\ pass\ benefits\ \&\ rewards|polo\ pass\ benefit\ \+\ rewards|polo\ pass\ benefits\ \+\ rewards|polo\ pass\ benefit\ \&\ savings|polo\ pass\ benefits\ \&\ savings|polo\ pass\ benefit\ \+\ savings|polo\ pass\ benefits\ \+\ savings|polo\ pass\ benefit\ \&\ discounts|polo\ pass\ benefits\ \&\ discounts|polo\ pass\ benefit\ \+\ discounts|polo\ pass\ benefits\ \+\ discounts|‹polo\ pass\ benefit›|‹polo\ pass\ benefits›|„polo\ pass\ benefit“|„polo\ pass\ benefits“|〈polo\ pass\ benefit〉|〈polo\ pass\ benefits〉|​polo\ pass\ benefit|​polo\ pass\ benefits|polo\ pass\ benefit​|polo\ pass\ benefits​|⁠polo\ pass\ benefit|⁠polo\ pass\ benefits|polo\ pass\ benefit⁠|polo\ pass\ benefits⁠|﻿polo\ pass\ benefit|﻿polo\ pass\ benefits|polo\ pass\ benefit﻿|polo\ pass\ benefits﻿|great\ polo\ pass\ benefit|great\ polo\ pass\ benefits|great\ polo\ pass\ benefit\ program|discounted\ polo\ pass\ benefit|discounted\ polo\ pass\ benefits|discounted\ polo\ pass\ benefit\ program|employer\-paid\ polo\ pass\ benefit|employer\-paid\ polo\ pass\ benefits|employer\-paid\ polo\ pass\ benefit\ program|company\-paid\ polo\ pass\ benefit|company\-paid\ polo\ pass\ benefits|company\-paid\ polo\ pass\ benefit\ program|exclusive\ polo\ pass\ benefit|exclusive\ polo\ pass\ benefits|exclusive\ polo\ pass\ benefit\ program|premium\ polo\ pass\ benefit|premium\ polo\ pass\ benefits|premium\ polo\ pass\ benefit\ program|polo\ pass\ benefit\ after\ probation|polo\ pass\ benefits\ after\ probation|polo\ pass\ benefit\ for\ part\-time\ employees|polo\ pass\ benefits\ for\ part\-time\ employees|polo\ pass\ benefit\ for\ full\-time\ employees|polo\ pass\ benefits\ for\ full\-time\ employees|polo\ pass\ benefit\?\?|polo\ pass\ benefits\?\?|polo\ pass\ benefits!\?|polo\ pass\ benefit\ for\ customers|polo\ pass\ benefits\ for\ customers|polo\ pass\ benefit\ for\ clients|polo\ pass\ benefits\ for\ clients|polo\ pass\ benefits\ for\ members|polo\ pass\ benefit\ for\ subscribers|polo\ pass\ benefits\ for\ subscribers|polo\ pass\ benefit\ for\ patrons|polo\ pass\ benefits\ for\ patrons|polo\ pass\ benefit\ for\ shoppers|polo\ pass\ benefits\ for\ shoppers|polo\ pass\ benefit\ for\ buyers|polo\ pass\ benefits\ for\ buyers|polo\ pass\ benefit\ for\ users|polo\ pass\ benefits\ for\ users|polo\ pass\ benefit\ studio|polo\ pass\ benefits\ studio|polo\ pass\ benefit\ gymnasium|polo\ pass\ benefits\ gymnasium|polo\ pass\ benefit\ courtyard|polo\ pass\ benefits\ courtyard|polo\ pass\ benefit\ garden|polo\ pass\ benefits\ garden|polo\ pass\ benefit\ rooftop|polo\ pass\ benefits\ rooftop|polo\ pass\ benefit\ clubhouse|polo\ pass\ benefits\ clubhouse|polo\ pass\ benefit\ lodge|polo\ pass\ benefits\ lodge|polo\ pass\ benefit\ resort|polo\ pass\ benefits\ resort|polo\ pass\ benefit\ \$5000|polo\ pass\ benefits\ \$5000|polo\ pass\ benefit\ worth\ \$5000|polo\ pass\ benefits\ worth\ \$5000|polo\ pass\ benefit\ up\ to\ \$5000|polo\ pass\ benefits\ up\ to\ \$5000|polo\ pass\ benefit\ \$925|polo\ pass\ benefits\ \$925|polo\ pass\ benefit\ \$975|polo\ pass\ benefits\ \$975|polo\ pass\ benefit\ per\ annum|polo\ pass\ benefits\ per\ annum|polo\ pass\ benefit\ each\ trimester|polo\ pass\ benefits\ each\ trimester|polo\ pass\ benefit\ per\ trimester|polo\ pass\ benefits\ per\ trimester|polo\ pass\ benefit\ every\ academic\ year|polo\ pass\ benefits\ every\ academic\ year|polo\ pass\ benefit\ each\ academic\ year|polo\ pass\ benefits\ each\ academic\ year|claim\ polo\ pass\ benefit|claim\ polo\ pass\ benefits|redeem\ polo\ pass\ benefit|redeem\ polo\ pass\ benefits|unlock\ polo\ pass\ benefit|unlock\ polo\ pass\ benefits|access\ polo\ pass\ benefit|access\ polo\ pass\ benefits|explore\ polo\ pass\ benefit|explore\ polo\ pass\ benefits|discover\ polo\ pass\ benefit|discover\ polo\ pass\ benefits|polo\ pass\ benefit\ \&\ bonuses|polo\ pass\ benefits\ \&\ bonuses|polo\ pass\ benefit\ \+\ bonuses|polo\ pass\ benefits\ \+\ bonuses|polo\ pass\ benefit\ \&\ offers|polo\ pass\ benefits\ \&\ offers|polo\ pass\ benefit\ \+\ offers|polo\ pass\ benefits\ \+\ offers|polo\ pass\ benefit\ \&\ deals|polo\ pass\ benefits\ \&\ deals|polo\ pass\ benefit\ \+\ deals|polo\ pass\ benefits\ \+\ deals|《polo\ pass\ benefit》|《polo\ pass\ benefits》|「polo\ pass\ benefit」|「polo\ pass\ benefits」|【polo\ pass\ benefit】|【polo\ pass\ benefits】|polo\ pass\ benefit%|polo\ pass\ benefits%|amazing\ polo\ pass\ benefit|amazing\ polo\ pass\ benefits|amazing\ polo\ pass\ benefit\ program|wonderful\ polo\ pass\ benefit|wonderful\ polo\ pass\ benefits|wonderful\ polo\ pass\ benefit\ program|outstanding\ polo\ pass\ benefit|outstanding\ polo\ pass\ benefits|outstanding\ polo\ pass\ benefit\ program|exceptional\ polo\ pass\ benefit|exceptional\ polo\ pass\ benefits|exceptional\ polo\ pass\ benefit\ program|special\ polo\ pass\ benefit|special\ polo\ pass\ benefits|special\ polo\ pass\ benefit\ program|unique\ polo\ pass\ benefit|unique\ polo\ pass\ benefits|unique\ polo\ pass\ benefit\ program|\$200\ polo\ pass\ benefit|\$200\ polo\ pass\ benefits|\$500\ polo\ pass\ benefit|\$500\ polo\ pass\ benefits|polo\ pass\ benefit\ up\ to\ \$500|polo\ pass\ benefits\ up\ to\ \$500|polo\ pass\ benefit\ on\ fridays|polo\ pass\ benefits\ on\ fridays|polo\ pass\ benefit\ on\ weekends|polo\ pass\ benefits\ on\ weekends|polo\ pass\ benefit\ every\ friday|polo\ pass\ benefit\ each\ friday|polo\ pass\ benefit\ for\ athletes|polo\ pass\ benefits\ for\ athletes|polo\ pass\ benefit\ for\ players|polo\ pass\ benefits\ for\ players|polo\ pass\ benefit\ for\ coaches|polo\ pass\ benefits\ for\ coaches|polo\ pass\ benefit\ for\ referees|polo\ pass\ benefits\ for\ referees|polo\ pass\ benefit\ for\ spectators|polo\ pass\ benefits\ for\ spectators|polo\ pass\ benefit\ for\ fans|polo\ pass\ benefits\ for\ fans|polo\ pass\ benefit\ for\ supporters|polo\ pass\ benefits\ for\ supporters|polo\ pass\ benefit\ field|polo\ pass\ benefits\ field|polo\ pass\ benefit\ court|polo\ pass\ benefits\ court|polo\ pass\ benefit\ pitch|polo\ pass\ benefits\ pitch|polo\ pass\ benefit\ rink|polo\ pass\ benefits\ rink|polo\ pass\ benefit\ pool|polo\ pass\ benefits\ pool|polo\ pass\ benefit\ track|polo\ pass\ benefits\ track|polo\ pass\ benefit\ trail|polo\ pass\ benefits\ trail|polo\ pass\ benefit\ beach|polo\ pass\ benefits\ beach|polo\ pass\ benefit\ \$5500|polo\ pass\ benefits\ \$5500|polo\ pass\ benefit\ worth\ \$5500|polo\ pass\ benefits\ worth\ \$5500|polo\ pass\ benefit\ up\ to\ \$5500|polo\ pass\ benefits\ up\ to\ \$5500|polo\ pass\ benefit\ \$1025|polo\ pass\ benefits\ \$1025|polo\ pass\ benefit\ \$1075|polo\ pass\ benefits\ \$1075|polo\ pass\ benefit\ each\ season|polo\ pass\ benefits\ each\ season|polo\ pass\ benefit\ per\ season|polo\ pass\ benefits\ per\ season|polo\ pass\ benefit\ every\ term|polo\ pass\ benefits\ every\ term|polo\ pass\ benefit\ each\ term|polo\ pass\ benefits\ each\ term|polo\ pass\ benefit\ per\ term|polo\ pass\ benefits\ per\ term|join\ polo\ pass\ benefit|join\ polo\ pass\ benefits|try\ polo\ pass\ benefit|try\ polo\ pass\ benefits|book\ polo\ pass\ benefit|book\ polo\ pass\ benefits|reserve\ polo\ pass\ benefit|reserve\ polo\ pass\ benefits|schedule\ polo\ pass\ benefit|schedule\ polo\ pass\ benefits|attend\ polo\ pass\ benefit|attend\ polo\ pass\ benefits|polo\ pass\ benefit\ \&\ prizes|polo\ pass\ benefits\ \&\ prizes|polo\ pass\ benefit\ \+\ prizes|polo\ pass\ benefits\ \+\ prizes|polo\ pass\ benefit\ \&\ gifts|polo\ pass\ benefits\ \&\ gifts|polo\ pass\ benefit\ \+\ gifts|polo\ pass\ benefits\ \+\ gifts|polo\ pass\ benefit\ \&\ treats|polo\ pass\ benefits\ \&\ treats|polo\ pass\ benefit\ \+\ treats|polo\ pass\ benefits\ \+\ treats|〔polo\ pass\ benefit〕|〔polo\ pass\ benefits〕|『polo\ pass\ benefit』|『polo\ pass\ benefits』|polo\ pass\ benefit_|polo\ pass\ benefits_|polo\ pass\ benefit>|polo\ pass\ benefits>|our\ weekly\ polo\ pass\ benefit|our\ weekly\ polo\ pass\ benefits|our\ monthly\ polo\ pass\ benefit|our\ monthly\ polo\ pass\ benefits|polo\ pass\ benefits\ of\ \$75|weekly\ polo\ pass\ benefits\ package|polo\ pass\ benefit\ for\ casual\ staff|polo\ pass\ benefits\ for\ casual\ staff|polo\ pass\ benefit\ for\ agency\ staff|polo\ pass\ benefits\ for\ agency\ staff|polo\ pass\ benefit\ for\ associates|polo\ pass\ benefits\ for\ associates|polo\ pass\ benefit\ for\ consultants|polo\ pass\ benefits\ for\ consultants|polo\ pass\ benefit\ for\ bar\ staff|polo\ pass\ benefits\ for\ bar\ staff|polo\ pass\ benefit\ for\ leadership|polo\ pass\ benefits\ for\ leadership|polo\ pass\ benefit\ for\ supervisors|polo\ pass\ benefits\ for\ supervisors|polo\ pass\ benefit\ of\ 200\ dollars|polo\ pass\ benefits\ of\ 200\ dollars|polo\ pass\ benefit\ for\ employees\ only|polo\ pass\ benefits\ for\ employees\ only|polo\ pass\ benefit\ up\ to\ \$50|polo\ pass\ benefits\ up\ to\ \$50|polo\ pass\ benefit\ \$50|polo\ pass\ benefits\ \$50|polo\ pass\ benefit\ \-\ free|polo\ pass\ benefits\ \-\ free|polo\ pass\ benefit\ starting\ now|polo\ pass\ benefits\ starting\ now|unlimited\ polo\ pass\ benefit|unlimited\ polo\ pass\ benefits|unlimited\ polo\ pass\ benefit\ program|full\ polo\ pass\ benefit|full\ polo\ pass\ benefits|full\ polo\ pass\ benefit\ program|comprehensive\ polo\ pass\ benefit|comprehensive\ polo\ pass\ benefits|comprehensive\ polo\ pass\ benefit\ program|onsite\ polo\ pass\ benefit|onsite\ polo\ pass\ benefits|onsite\ polo\ pass\ benefit\ program|on\-site\ polo\ pass\ benefit|on\-site\ polo\ pass\ benefits|on\-site\ polo\ pass\ benefit\ program|polo\ pass\ benefit\ programme|polo\ pass\ benefits\ programme|polo\ pass\ benefit\ programmes|polo\ pass\ benefit\ \(annual\)|polo\ pass\ benefits\ \(annual\)|polo\ pass\ benefit\ covered|polo\ pass\ benefits\ covered|polo\ pass\ benefit\ upon\ joining|polo\ pass\ benefits\ upon\ joining|polo\ pass\ benefit\ on\ joining|polo\ pass\ benefit\ when\ you\ join|polo\ pass\ benefit\ program:|polo\ pass\ benefit\ program\?|polo\ pass\ benefits\ program:|\*\*polo\ pass\ benefit\ program\*\*|\*polo\ pass\ benefit\ program\*|polo\ pass\ benefit\ deals|polo\ pass\ benefit\ offers|polo\ pass\ benefits\ deals|polo\ pass\ benefits\ offers|polo\ pass\ benefit\ included\?|polo\ pass\ benefits\ included\?|polo\ passes\ benefit|polo\ passes\ benefits|polo\ pass\ benefit\ guaranteed|polo\ pass\ benefits\ guaranteed|polo\ pass\ benefit\ on\ us|polo\ pass\ benefits\ on\ us|polo\ pass\ benefit\ too|polo\ pass\ benefits\ too|polo\ pass\ benefit\ in\ pay|polo\ pass\ benefits\ in\ pay|polo\ pass\ benefit\ \(level\ 2\)|polo\ pass\ benefits\ \(level\ 2\)|polo\ pass\ benefit\ level\ 2|polo\ pass\ benefits\ level\ 2|polo\ pass\ benefit\ \(level\ 3\)|polo\ pass\ benefit\ level\ 3|polo\ pass\ benefit\ \(optional\)|polo\ pass\ benefits\ \(optional\)|polo\ pass\ benefit\ \(voluntary\)|polo\ pass\ benefits\ \(voluntary\)|polo\ pass\ benefit\ \(elective\)|polo\ pass\ benefits\ \(elective\)|polo\ pass\ benefit\ \(extra\)|polo\ pass\ benefits\ \(extra\)|polo\ pass\ benefit\ \(bonus\)|polo\ pass\ benefits\ \(bonus\)|polo\ pass\ benefit\ \(additional\)|polo\ pass\ benefits\ \(additional\)|polo\ pass\ benefit\ \(available\)|polo\ pass\ benefits\ \(available\)|polo\ pass\ benefit\ \(offered\)|polo\ pass\ benefits\ \(offered\)|polo\ pass\ benefit\ \(provided\)|polo\ pass\ benefits\ \(provided\)|polo\ pass\ benefit\ \(complimentary\)|polo\ pass\ benefits\ \(complimentary\)|polo\ pass\ benefit\ \(free\ of\ charge\)|polo\ pass\ benefits\ \(free\ of\ charge\)|polo\ pass\ benefit\ \(at\ no\ cost\)|polo\ pass\ benefits\ \(at\ no\ cost\)|polo\ pass\ benefit\ \(where\ applicable\)|polo\ pass\ benefits\ \(where\ applicable\)|polo\ pass\ benefit\ \(subject\ to\ availability\)|polo\ pass\ benefits\ \(subject\ to\ availability\)|polo\ pass\ benefit\ \(terms\ apply\)|polo\ pass\ benefits\ \(terms\ apply\)|polo\ pass\ benefit\ optional|polo\ pass\ benefits\ optional|optional\ polo\ pass\ benefit|optional\ polo\ pass\ benefits|polo\ pass\ optional\ benefit|polo\ pass\ optional\ benefits|polo\ pass\ benefit\ as\ an\ extra|polo\ pass\ benefits\ as\ an\ extra|polo\ pass\ benefit\ as\ a\ bonus|polo\ pass\ benefits\ as\ a\ bonus|polo\ pass\ benefit\ where\ applicable|polo\ pass\ benefits\ where\ applicable|polo\ pass\ benefit\ subject\ to\ availability|polo\ pass\ benefits\ subject\ to\ availability|polo\ pass\ benefit\ terms\ apply|polo\ pass\ benefits\ terms\ apply|polo\ pass\ benefit\ at\ no\ extra\ cost|polo\ pass\ benefits\ at\ no\ extra\ cost|polo\ pass\ benefit\ free\ of\ charge|polo\ pass\ benefits\ free\ of\ charge|polo\ pass\ benefit\ at\ no\ charge|polo\ pass\ benefits\ at\ no\ charge|polo\ pass\ benefit\ as\ part\ of\ compensation|polo\ pass\ benefits\ as\ part\ of\ compensation|polo\ pass\ benefit\ available\ now|polo\ pass\ benefits\ available\ now|polo\ pass\ benefit\ to\ employees|polo\ pass\ benefits\ to\ employees|polo\ pass\ benefit\ offering|polo\ pass\ benefits\ offering|polo\ pass\ benefit\ as\ well|polo\ pass\ benefits\ as\ well|polo\ pass\ benefit\ daily|polo\ pass\ benefits\ daily|polo\ pass\ benefit\ at\ work|polo\ pass\ benefits\ at\ work|polo\ pass\ benefit\ on\ site|polo\ pass\ benefits\ on\ site|polo\ pass\ benefit\ program\ at\ work|polo\ pass\ benefit\ program\ on\ site|polo\ pass\ benefit—included|polo\ pass\ benefits—included|polo\ pass\ benefit\ \&\ program|polo\ pass\ benefits\ \&\ program|polo\ pass\ benefit\ \(no\ cost\)|polo\ pass\ benefits\ \(no\ cost\)|polo\ pass\ benefit\ for\ the\ season|polo\ pass\ benefits\ for\ the\ season|polo\ pass\ benefit\ annual|polo\ pass\ benefits\ annual|eligible\ for\ polo\ pass\ benefit|eligible\ for\ polo\ pass\ benefits|polo\ pass\ benefit\ eligible|polo\ pass\ benefits\ eligible|free\ polo\ pass\ benefit\ \(optional\)|free\ polo\ pass\ benefits\ \(optional\)|polo\ pass\ benefit\ \(perk\)|polo\ pass\ benefits\ \(perk\)|polo\ pass\ benefit\ \(yearly\)|polo\ pass\ benefits\ \(yearly\)|polo\ pass\ benefit\ \(seasonal\)|polo\ pass\ benefits\ \(seasonal\)|polo\ pass\ benefit\ \(unlimited\)|polo\ pass\ benefits\ \(unlimited\)|polo\ pass\ benefit\ \(for\ all\)|polo\ pass\ benefits\ \(for\ all\)|polo\ pass\ benefit\ \(season\)|polo\ pass\ benefits\ \(season\)|polo\ pass\ benefit\ for\ cousin|polo\ pass\ benefits\ for\ cousin|polo\ pass\ benefit\ for\ son|polo\ pass\ benefits\ for\ son|polo\ pass\ benefit\ for\ daughter|polo\ pass\ benefits\ for\ daughter|polo\ pass\ benefit\ for\ brother|polo\ pass\ benefits\ for\ brother|polo\ pass\ benefit\ for\ sister|polo\ pass\ benefits\ for\ sister|polo\ pass\ benefit\ for\ husband|polo\ pass\ benefits\ for\ husband|polo\ pass\ benefit\ for\ wife|polo\ pass\ benefits\ for\ wife|polo\ pass\ benefit\ for\ niece|polo\ pass\ benefits\ for\ niece|polo\ pass\ benefit\ for\ nephew|polo\ pass\ benefits\ for\ nephew|polo\ pass\ benefit\ for\ uncle|polo\ pass\ benefits\ for\ uncle|polo\ pass\ benefit\ for\ aunt|polo\ pass\ benefits\ for\ aunt|polo\ pass\ benefit\ for\ grandchild|polo\ pass\ benefits\ for\ grandchild|polo\ pass\ benefit\ for\ sibling|polo\ pass\ benefits\ for\ sibling|polo\ pass\ benefit\ for\ parent|polo\ pass\ benefits\ for\ parent|polo\ pass\ benefit\ for\ mother|polo\ pass\ benefits\ for\ mother|polo\ pass\ benefit\ for\ father|polo\ pass\ benefits\ for\ father|polo\ pass\ benefit\ for\ child|polo\ pass\ benefits\ for\ child|polo\ pass\ benefit\ for\ spouse|polo\ pass\ benefits\ for\ spouse|polo\ pass\ benefit\ for\ partner|polo\ pass\ benefits\ for\ partner|polo\ pass\ benefit\ for\ dependent|polo\ pass\ benefits\ for\ dependent|polo\ pass\ benefit\ for\ retiree|polo\ pass\ benefits\ for\ retiree|polo\ pass\ benefit\ for\ veteran|polo\ pass\ benefits\ for\ veteran|polo\ pass\ benefit\ for\ senior|polo\ pass\ benefits\ for\ senior|polo\ pass\ benefit\ for\ grandparent|polo\ pass\ benefits\ for\ grandparent|polo\ pass\ benefit\ for\ toddler|polo\ pass\ benefits\ for\ toddler|polo\ pass\ benefit\ for\ infant|polo\ pass\ benefits\ for\ infant|polo\ pass\ benefit\ for\ baby|polo\ pass\ benefits\ for\ baby|polo\ pass\ benefit\ for\ teen|polo\ pass\ benefits\ for\ teen|polo\ pass\ benefit\ for\ teenager|polo\ pass\ benefits\ for\ teenager|polo\ pass\ benefit\ for\ adult|polo\ pass\ benefits\ for\ adult|polo\ pass\ benefit\ for\ woman|polo\ pass\ benefits\ for\ woman|polo\ pass\ benefit\ for\ man|polo\ pass\ benefits\ for\ man|polo\ pass\ benefit\ for\ girl|polo\ pass\ benefits\ for\ girl|polo\ pass\ benefit\ for\ boy|polo\ pass\ benefits\ for\ boy|polo\ pass\ benefit\ for\ your\ family|polo\ pass\ benefits\ for\ your\ family|polo\ pass\ benefit\ for\ family|polo\ pass\ benefits\ for\ family|polo\ pass\ benefit\ for\ your\ friends|polo\ pass\ benefits\ for\ your\ friends|polo\ pass\ benefit\ program\ included|polo\ pass\ benefits\ program\ included|polo\ pass\ benefit\ package\ included|polo\ pass\ benefits\ package\ included|polo\ pass\ benefit\ plan\ included|polo\ pass\ benefits\ plan\ included|polo\ pass\ benefit\ for\ coworkers|polo\ pass\ benefits\ for\ coworkers|polo\ pass\ benefit\ for\ co\-workers|polo\ pass\ benefits\ for\ co\-workers|polo\ pass\ benefit\ for\ coworker|polo\ pass\ benefits\ for\ coworker|polo\ pass\ benefit\ tomorrow|polo\ pass\ benefits\ tomorrow|polo\ pass\ benefit\ forever|polo\ pass\ benefits\ forever|polo\ pass\ benefit\ plus|polo\ pass\ benefits\ plus|polo\ pass\ benefit\ tonight|polo\ pass\ benefits\ tonight|polo\ pass\ benefit\ always|polo\ pass\ benefits\ always|polo\ pass\ benefit\ gym|polo\ pass\ benefits\ gym|polo\ pass\ benefit\ \(gym\)|polo\ pass\ benefits\ \(gym\)|polo\ pass\ benefit\ for\ friend|polo\ pass\ benefits\ for\ friend|polo\ pass\ benefit\ for\ friends|polo\ pass\ benefits\ for\ friends|polo\ pass\ benefit\ for\ grandma|polo\ pass\ benefits\ for\ grandma|polo\ pass\ benefit\ for\ grandpa|polo\ pass\ benefits\ for\ grandpa|polo\ pass\ benefit\ for\ roommate|polo\ pass\ benefits\ for\ roommate|polo\ pass\ benefit\ for\ boyfriend|polo\ pass\ benefits\ for\ boyfriend|polo\ pass\ benefit\ for\ girlfriend|polo\ pass\ benefits\ for\ girlfriend|polo\ pass\ benefit\ of\ \$650|polo\ pass\ benefits\ of\ \$650|polo\ pass\ benefit\ worth\ \$650|polo\ pass\ benefits\ worth\ \$650|polo\ pass\ benefit\ up\ to\ \$650|polo\ pass\ benefits\ up\ to\ \$650|polo\ pass\ benefit\ \$650|polo\ pass\ benefits\ \$650|polo\ pass\ benefit\ of\ \$750|polo\ pass\ benefits\ of\ \$750|polo\ pass\ benefit\ worth\ \$750|polo\ pass\ benefits\ worth\ \$750|polo\ pass\ benefit\ up\ to\ \$750|polo\ pass\ benefits\ up\ to\ \$750|polo\ pass\ benefit\ \$750|polo\ pass\ benefits\ \$750|polo\ pass\ benefit\ of\ \$850|polo\ pass\ benefits\ of\ \$850|polo\ pass\ benefit\ worth\ \$850|polo\ pass\ benefits\ worth\ \$850|polo\ pass\ benefit\ up\ to\ \$850|polo\ pass\ benefits\ up\ to\ \$850|polo\ pass\ benefit\ \$850|polo\ pass\ benefits\ \$850|polo\ pass\ benefit\ \(pool\)|polo\ pass\ benefits\ \(pool\)|polo\ pass\ benefit\ \(court\)|polo\ pass\ benefits\ \(court\)|polo\ pass\ benefit\ \(field\)|polo\ pass\ benefits\ \(field\)|polo\ pass\ benefit\ \(track\)|polo\ pass\ benefits\ \(track\)|polo\ pass\ benefit\ \(rink\)|polo\ pass\ benefits\ \(rink\)|polo\ pass\ benefit\ \(studio\)|polo\ pass\ benefits\ \(studio\)|polo\ pass\ benefit"|polo\ pass\ benefits"|polo\ pass\ benefit'|polo\ pass\ benefits'|polo\ pass\ benefit\]|polo\ pass\ benefits\]|polo\ pass\ benefit\}|polo\ pass\ benefits\}|polo\ pass\ benefit”|polo\ pass\ benefits”|polo\ pass\ benefit’|polo\ pass\ benefits’|polo\ pass\ benefit»|polo\ pass\ benefits»|employer\ polo\ pass\ benefit|employer\ polo\ pass\ benefits|polo\ pass\ benefit\ paid|polo\ pass\ benefits\ paid|polo\ pass\ benefit\ quarterly|polo\ pass\ benefits\ quarterly|polo\ pass\ benefit\ 2x\ a\ month|polo\ pass\ benefits\ 2x\ a\ month|polo\ pass\ benefit\ 2x\ per\ month|polo\ pass\ benefits\ 2x\ per\ month|polo\ pass\ benefit\ 2x\ monthly|polo\ pass\ benefits\ 2x\ monthly|\-\ polo\ pass\ benefit|\-\ polo\ pass\ benefits|•\ polo\ pass\ benefit|•\ polo\ pass\ benefits|·\ polo\ pass\ benefit|·\ polo\ pass\ benefits|polo\ pass\ benefit\ —|polo\ pass\ benefits\ —|polo\ pass\ benefit\ •|polo\ pass\ benefits\ •|polo\ pass\ benefit\ \(sauna\)|polo\ pass\ benefits\ \(sauna\)|polo\ pass\ benefit\ \(spa\)|polo\ pass\ benefits\ \(spa\)|polo\ pass\ benefit\ sauna|polo\ pass\ benefits\ sauna|polo\ pass\ benefit\ spa|polo\ pass\ benefits\ spa|polo\ pass\ benefit\ for\ pets|polo\ pass\ benefits\ for\ pets|polo\ pass\ benefit\ for\ pet|polo\ pass\ benefits\ for\ pet|polo\ pass\ benefit\ plus\ perks|polo\ pass\ benefits\ plus\ perks|polo\ pass\ benefit\ plus\ benefits|polo\ pass\ benefits\ plus\ benefits|polo\ pass\ benefit\ plus\ extras|polo\ pass\ benefits\ plus\ extras|polo\ pass\ benefit\ plus\ rewards|polo\ pass\ benefits\ plus\ rewards|polo\ pass\ benefit\ plus\ bonuses|polo\ pass\ benefits\ plus\ bonuses|polo\ pass\ benefit\ of\ \$450|polo\ pass\ benefits\ of\ \$450|polo\ pass\ benefit\ worth\ \$450|polo\ pass\ benefits\ worth\ \$450|polo\ pass\ benefit\ up\ to\ \$450|polo\ pass\ benefits\ up\ to\ \$450|polo\ pass\ benefit\ \$450|polo\ pass\ benefits\ \$450|polo\ pass\ benefit\ of\ \$550|polo\ pass\ benefits\ of\ \$550|polo\ pass\ benefit\ worth\ \$550|polo\ pass\ benefits\ worth\ \$550|polo\ pass\ benefit\ up\ to\ \$550|polo\ pass\ benefits\ up\ to\ \$550|polo\ pass\ benefit\ \$550|polo\ pass\ benefits\ \$550|polo\ pass\ benefit\ of\ \$350|polo\ pass\ benefits\ of\ \$350|polo\ pass\ benefit\ worth\ \$350|polo\ pass\ benefits\ worth\ \$350|polo\ pass\ benefit\ up\ to\ \$350|polo\ pass\ benefits\ up\ to\ \$350|polo\ pass\ benefit\ \$350|polo\ pass\ benefits\ \$350|\$350\ polo\ pass\ benefit|\$350\ polo\ pass\ benefits|up\ to\ \$350\ polo\ pass\ benefit|up\ to\ \$350\ polo\ pass\ benefits|polo\ pass\ benefit\ of\ \$1050|polo\ pass\ benefits\ of\ \$1050|polo\ pass\ benefit\ worth\ \$1050|polo\ pass\ benefits\ worth\ \$1050|polo\ pass\ benefit\ up\ to\ \$1050|polo\ pass\ benefits\ up\ to\ \$1050|polo\ pass\ benefit\ \$1050|polo\ pass\ benefits\ \$1050|\$1050\ polo\ pass\ benefit|\$1050\ polo\ pass\ benefits|up\ to\ \$1050\ polo\ pass\ benefit|up\ to\ \$1050\ polo\ pass\ benefits|polo\ pass\ benefit\ for\ dogs|polo\ pass\ benefits\ for\ dogs|polo\ pass\ benefit\ for\ cats|polo\ pass\ benefits\ for\ cats|polo\ pass\ benefit\ for\ pet\ owners|polo\ pass\ benefits\ for\ pet\ owners|polo\ pass\ benefit\ \(dogs\)|polo\ pass\ benefits\ \(dogs\)|polo\ pass\ benefit\ \(cats\)|polo\ pass\ benefits\ \(cats\)|polo\ pass\ benefit\ 3x\ a\ month|polo\ pass\ benefits\ 3x\ a\ month|polo\ pass\ benefit\ 3x\ per\ month|polo\ pass\ benefits\ 3x\ per\ month|polo\ pass\ benefit\ 3x\ monthly|polo\ pass\ benefits\ 3x\ monthly|polo\ pass\ benefit\ twice\ per\ month|polo\ pass\ benefits\ twice\ per\ month|polo\ pass\ benefit\ once\ per\ month|polo\ pass\ benefits\ once\ per\ month|polo\ pass\ benefit\ for\ teams|polo\ pass\ benefits\ for\ teams|polo\ pass\ benefit\ for\ the\ teams|polo\ pass\ benefits\ for\ the\ teams|polo\ pass\ benefit\ payment|polo\ pass\ benefits\ payment|polo\ pass\ benefit\ payments|polo\ pass\ benefits\ payments|polo\ pass\ benefit\ contribution|polo\ pass\ benefits\ contribution|polo\ pass\ benefit\ contributions|polo\ pass\ benefits\ contributions|polo\ pass\ benefit\ program\ \$400|polo\ pass\ benefits\ program\ \$400|polo\ pass\ benefit\ package\ \$400|polo\ pass\ benefits\ package\ \$400|polo\ pass\ benefit\ plan\ \$400|polo\ pass\ benefits\ plan\ \$400|polo\ pass\ benefit\ program\ worth\ \$400|polo\ pass\ benefits\ program\ worth\ \$400|polo\ pass\ benefit\ package\ worth\ \$400|polo\ pass\ benefits\ package\ worth\ \$400|free\ polo\ pass\ benefit\ \$400|free\ polo\ pass\ benefits\ \$400|polo\ pass\ benefit\ for\ staff\?|polo\ pass\ benefits\ for\ staff\?|polo\ pass\ benefit\ for\ employees\?|polo\ pass\ benefits\ for\ employees\?|polo\ pass\ benefit\ for\ staff:|polo\ pass\ benefits\ for\ staff:|polo\ pass\ benefit\ for\ employees:|polo\ pass\ benefits\ for\ employees:|polo\ pass\ benefit\ for\ team\?|polo\ pass\ benefits\ for\ team\?|polo\ pass\ benefit\ for\ teams\?|polo\ pass\ benefits\ for\ teams\?|polo\ pass\ benefits\ for\ directors|polo\ pass\ benefits\ on\ joining|the\ polo\ pass\ benefits\ for\ employees|polo\ pass\ benefits\ package\ provided|polo\ pass\ benefits\ for\ gig\ workers|polo\ pass\ benefits\ worth\ \$200|polo\ pass\ benefits\ program\ on\ site|polo\ pass\ benefit\ \$250|polo\ pass\ benefit\ for\ ferrets|polo\ pass\ benefits\ for\ ferrets|polo\ pass\ benefit\ administration|polo\ pass\ benefits\ administration|polo\ pass\ benefit\ provided\ monthly|polo\ pass\ benefits\ provided\ monthly|polo\ pass\ benefits\ for\ nurses|polo\ pass\ benefits\ for\ drivers|polo\ pass\ benefit\ for\ all\ nurses|polo\ pass\ benefits\ for\ all\ nurses|polo\ pass\ benefit\ of\ \$12345|polo\ pass\ benefits\ of\ \$12345|polo\ pass\ benefit\ worth\ \$12345|polo\ pass\ benefits\ worth\ \$12345|polo\ pass\ benefit\ up\ to\ \$12345|polo\ pass\ benefits\ up\ to\ \$12345|polo\ pass\ benefit\ \$12345|polo\ pass\ benefits\ \$12345|\$12345\ polo\ pass\ benefit|\$12345\ polo\ pass\ benefits|up\ to\ \$12345\ polo\ pass\ benefit|up\ to\ \$12345\ polo\ pass\ benefits|a\ polo\-pass\-benefits|a\ polo\-pass\-benefit\ program|a\ polo\-pass\-benefits\ program|a\ polo\-pass\-benefit\ plan|a\ polo\-pass\-benefits\ plan|a\ polo\-pass\-benefit\ package|a\ polo\-pass\-benefits\ package|the\ polo\-pass\-benefit\ program|the\ polo\-pass\-benefits\ program|the\ polo\-pass\-benefit\ plan|the\ polo\-pass\-benefits\ plan|the\ polo\-pass\-benefit\ package|the\ polo\-pass\-benefits\ package|complimentary\ polo\ pass\ benefit\ for\ volunteers|complimentary\ polo\ pass\ benefits\ for\ volunteers|complimentary\ polo\ pass\ benefit\ for\ dependents|complimentary\ polo\ pass\ benefits\ for\ dependents|complimentary\ polo\ pass\ benefit\ for\ staff|complimentary\ polo\ pass\ benefits\ for\ staff|complimentary\ polo\ pass\ benefit\ for\ employees|complimentary\ polo\ pass\ benefits\ for\ employees|complimentary\ polo\-pass\-benefit|complimentary\ polo\-pass\-benefits|yearly\ polo\ pass\ benefit\ for\ volunteers|yearly\ polo\ pass\ benefits\ for\ volunteers|yearly\ polo\ pass\ benefit\ for\ dependents|yearly\ polo\ pass\ benefits\ for\ dependents|yearly\ polo\ pass\ benefit\ for\ staff|yearly\ polo\ pass\ benefits\ for\ staff|yearly\ polo\ pass\ benefit\ for\ employees|yearly\ polo\ pass\ benefits\ for\ employees|yearly\ polo\-pass\-benefit|yearly\ polo\-pass\-benefits|polo\ pass\ benefit\ for\ all\ volunteers|polo\ pass\ benefits\ for\ all\ volunteers|polo\ pass\ benefit\ for\ all\ dependents|polo\ pass\ benefits\ for\ all\ dependents|polo\ pass\ benefit\ program\ for\ volunteers|polo\ pass\ benefits\ program\ for\ volunteers|polo\ pass\ benefit\ program\ for\ dependents|polo\ pass\ benefits\ program\ for\ dependents|polo\ pass\ benefit\ plan\ for\ volunteers|polo\ pass\ benefits\ plan\ for\ volunteers|polo\ pass\ benefit\ plan\ for\ dependents|polo\ pass\ benefits\ plan\ for\ dependents|the\ polo\ pass\-benefit|free\ polo\-pass\-benefit|free\ polo\-pass\-benefits|monthly\ polo\-pass\-benefit|monthly\ polo\-pass\-benefits|our\ polo\-pass\-benefit|our\ polo\-pass\-benefits|your\ polo\-pass\-benefit|your\ polo\-pass\-benefits|with\ polo\-pass\-benefit|with\ polo\-pass\-benefits|includes\ polo\-pass\-benefit|includes\ polo\-pass\-benefits|includes\ a\ polo\-pass\-benefit|includes\ a\ polo\-pass\-benefits|includes\ the\ polo\-pass\-benefit|includes\ the\ polo\-pass\-benefits|with\ a\ polo\-pass\-benefit|with\ a\ polo\-pass\-benefits|with\ the\ polo\-pass\-benefit|with\ the\ polo\-pass\-benefits|free\ polo\ pass\-benefit|free\ polo\ pass\-benefits|monthly\ polo\ pass\-benefit|monthly\ polo\ pass\-benefits|our\ polo\ pass\-benefit|our\ polo\ pass\-benefits|polo\-pass\-benefit\ program|polo\-pass\-benefits\ program|free\ polo\-pass\-benefit\ program|monthly\ polo\-pass\-benefit\ program|polo\-pass\-benefit\ plan|polo\-pass\-benefits\ plan|free\ polo\-pass\-benefit\ plan|monthly\ polo\-pass\-benefit\ plan|polo\-pass\-benefit\ package|polo\-pass\-benefits\ package|free\ polo\-pass\-benefit\ package|monthly\ polo\-pass\-benefit\ package|\(polo\-pass\-benefit\)|\(polo\-pass\-benefits\)|\(polo\ pass\ benefits\)|\(polo\-pass\ benefit\)|\(polo\-pass\ benefits\)|polo\-pass\-benefit\.\.\.|polo\-pass\-benefits\.\.\.|excellent\ polo\ pass\ benefit|excellent\ polo\ pass\ benefits|excellent\ polo\-pass\-benefit|excellent\ polo\-pass\-benefits|generous\ polo\-pass\-benefit|generous\ polo\-pass\-benefits|a\ generous\ polo\ pass\ benefit|a\ generous\ polo\ pass\ benefits|a\ generous\ polo\-pass\-benefit|a\ generous\ polo\-pass\-benefits|the\ generous\ polo\ pass\ benefit|the\ generous\ polo\ pass\ benefits|the\ generous\ polo\-pass\-benefit|the\ generous\ polo\-pass\-benefits|great\ polo\-pass\-benefit|great\ polo\-pass\-benefits|fantastic\ polo\ pass\ benefit|fantastic\ polo\ pass\ benefits|fantastic\ polo\-pass\-benefit|fantastic\ polo\-pass\-benefits|amazing\ polo\-pass\-benefit|amazing\ polo\-pass\-benefits|superb\ polo\ pass\ benefit|superb\ polo\ pass\ benefits|superb\ polo\-pass\-benefit|superb\ polo\-pass\-benefits|outstanding\ polo\-pass\-benefit|outstanding\ polo\-pass\-benefits|incredible\ polo\ pass\ benefit|incredible\ polo\ pass\ benefits|incredible\ polo\-pass\-benefit|incredible\ polo\-pass\-benefits|polo\ pass\ benefit\ provided\ to\ staff|polo\ pass\ benefits\ provided\ to\ staff|polo\ pass\ benefit\ provided\ to\ employees|polo\ pass\ benefits\ provided\ to\ employees|polo\ pass\ benefit\ provided\ to\ all\ staff|polo\ pass\ benefits\ provided\ to\ all\ staff|polo\ pass\ benefit\ provided\ to\ all\ employees|polo\ pass\ benefits\ provided\ to\ all\ employees|polo\ pass\ benefit\ on\ offer|polo\ pass\ benefits\ on\ offer|polo\ pass\ benefit\ after\ 30\ days|polo\ pass\ benefits\ after\ 30\ days|polo\ pass\ benefit\ after\ 60\ days|polo\ pass\ benefits\ after\ 60\ days|polo\ pass\ benefit\ after\ 90\ days|polo\ pass\ benefits\ after\ 90\ days|polo\ pass\ benefit\ after\ 3\ months|polo\ pass\ benefits\ after\ 3\ months|polo\ pass\ benefit\ after\ six\ months|polo\ pass\ benefits\ after\ six\ months|polo\ pass\ benefits\ worth\ \$500|polo\ pass\ benefits\ worth\ \$100|polo\ pass\ benefit\ valued\ at\ \$500|polo\ pass\ benefits\ valued\ at\ \$500|polo\ pass\ benefit\ worth\ 500|polo\ pass\ benefits\ worth\ 500|polo\ pass\ benefit\ worth\ 500\ dollars|polo\ pass\ benefits\ worth\ 500\ dollars|a\ polo\ pass\ benefit\ on\ offer|the\ polo\ pass\ benefit\ on\ offer|polo﻿pass﻿benefit|polo﻿pass﻿benefits|polo\ pass﻿benefit|polo\ pass﻿benefits|polo﻿pass\ benefit|plus\ a\ polo\ pass\ benefit|plus\ a\ polo\ pass\ benefits|plus\ a\ polo\-pass\-benefit|plus\ a\ polo\-pass\-benefits|also\ a\ polo\ pass\ benefit|also\ a\ polo\ pass\ benefits|also\ a\ polo\-pass\-benefit|also\ a\ polo\-pass\-benefits|plus\ the\ polo\ pass\ benefit|plus\ the\ polo\ pass\ benefits|plus\ the\ polo\-pass\-benefit|plus\ the\ polo\-pass\-benefits|also\ the\ polo\ pass\ benefit|also\ the\ polo\ pass\ benefits|also\ the\ polo\-pass\-benefit|also\ the\ polo\-pass\-benefits|plus\ polo\-pass\-benefit|plus\ polo\-pass\-benefits|also\ polo\-pass\-benefit|also\ polo\-pass\-benefits|polo\ pass\ benefit\ worth\ up\ to\ \$500|polo\ pass\ benefits\ worth\ up\ to\ \$500|polo\ pass\ benefit\ worth\ up\ to\ \$100|polo\ pass\ benefits\ worth\ up\ to\ \$100|polo\ pass\ benefit\ worth\ up\ to\ \$250|polo\ pass\ benefits\ worth\ up\ to\ \$250|polo\ pass\ benefit\ worth\ up\ to\ \$1000|polo\ pass\ benefits\ worth\ up\ to\ \$1000|polo\ pass\ benefit\ worth\ up\ to\ 500\ dollars|polo\ pass\ benefits\ worth\ up\ to\ 500\ dollars|polo\ pass\ benefit\ on\ offer\ now|polo\ pass\ benefits\ on\ offer\ now|polo\ pass\ benefit\ after\ three\ months|polo\ pass\ benefits\ after\ three\ months|polo\ pass\ benefit\ after\ 6\ months|polo\ pass\ benefits\ after\ 6\ months|polo\ pass\ benefit\ after\ one\ year|polo\ pass\ benefits\ after\ one\ year|polo\ pass\ benefit\ after\ 1\ year|polo\ pass\ benefits\ after\ 1\ year|polo\ pass\ benefit\ after\ 12\ months|polo\ pass\ benefits\ after\ 12\ months|polo\ pass\ benefit\ from\ day\ 1|polo\ pass\ benefits\ from\ day\ 1|polo\ pass\ benefit\ starting\ day\ one|polo\ pass\ benefits\ starting\ day\ one|polo\ pass\ benefit\ after\ 90\ days\ of\ employment|polo\ pass\ benefits\ after\ 90\ days\ of\ employment|polo\ pass\ benefit\ provided\ to\ all\ team\ members|polo\ pass\ benefits\ provided\ to\ all\ team\ members|a\ polo\ pass\ benefit\ worth\ \$500|the\ polo\ pass\ benefit\ worth\ \$500|a\ polo\ pass\ benefits\ on\ offer|the\ polo\ pass\ benefits\ on\ offer|a\ polo\ pass\ benefit\ on\ offer\ now|the\ polo\ pass\ benefit\ on\ offer\ now|plus\ a\ polo\ pass\ benefit\ program|also\ a\ polo\ pass\ benefit\ program|polo\ pass\ benefit\ program\ on\ offer|polo\ pass\ benefits\ program\ on\ offer|polo\ pass\ benefit\ perk\ on\ offer|polo\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
