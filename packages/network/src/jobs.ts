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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:czardas\ pass\ benefit|czardas\ pass\ benefit\ program|czardas\ pass\ provided\ benefit|czardas\ pass\ allowance\ benefit|czardas\ pass\ stipend\ benefit|czardas\ pass\ coverage\ benefit|czardas\ pass\ perk\ benefit\ program|czardas\ pass\ access\ benefit\ program|czardas\ pass\ benefit\ provided|employee\ czardas\ pass\ benefit|czardas\ pass\ benefit\ program\ provided|czardas\ pass\ benefits|czardas\ pass\ benefit\ included|czardas\ pass\ benefit\ package|includes\ czardas\ pass\ benefit|free\ czardas\ pass\ benefit|czardas\ pass\ benefit\-program|czardas\-pass\ benefit\-program|czardas\ pass\ benefit\ plan|czardas\ pass\ benefit\ offered|czardas\ pass\ benefits\ program|czardas\ pass\-benefit|czardas\-pass\ benefit|czardas\-pass\-benefit|czardas\ pass\-benefit\ program|czardas\ pass\ benefits\ package|employee\ czardas\ pass\ benefits|czardas\ pass\ benefits\ included|czardas\-pass\ benefits|czardas\ pass\ benefits\ plan|czardas\ pass\ benefits\ offered|includes\ czardas\ pass\ benefits|free\ czardas\ pass\ benefits|a\ czardas\ pass\ benefit|the\ czardas\ pass\ benefit|\(czardas\ pass\ benefit\)|czardas\ pass\ benefit\?|czardas\ pass\ benefit:|czardas\ pass\ benefits\ program\ provided|czardas–pass\ benefit|a\ czardas\ pass\ benefits|the\ czardas\ pass\ benefits|free\ czardas\ pass\ benefits\ program|includes\ czardas\ pass\ benefit\ program|free\ czardas\ pass\ benefit\ program|czardas\ pass\ benefit\ available|czardas\ pass\ benefits\ available|employee\ czardas\ pass\ benefits\ program|our\ czardas\ pass\ benefit|with\ czardas\ pass\ benefit|czardas\ pass–benefit|czardas\ pass\ benefit\ for\ employees|czardas\ pass\ benefits\ for\ employees|czardas\ pass\ benefit\ for\ all\ employees|czardas\ pass\ benefits\ for\ all\ employees|czardas\ pass\ benefit\ for\ staff|czardas\ pass\ benefits\ for\ staff|czardas\ pass\ benefit\ for\ all\ staff|czardas\ pass\ benefits\ for\ all\ staff|czardas—pass\ benefit|czardas\ pass—benefit|czardas—pass\ benefits|czardas\ pass—benefits|czardas–pass\ benefits|czardas\ pass–benefits|czardas\ pass\-benefits|czardas\-pass\-benefits|czardas\ pass\-benefits\ program|czardas\-pass\ benefits\ program|czardas\-pass\ benefit\ program|czardas\-pass\ benefit\ plan|czardas\-pass\ benefits\ plan|czardas\ pass\ benefit\ programs|czardas\ pass\ benefits\ programs|czardas\ pass\ benefits\-program|czardas–pass\ benefit\ program|czardas—pass\ benefit\ program|a\ czardas\ pass\ benefit\ program|the\ czardas\ pass\ benefit\ program|a\ czardas\ pass\ benefits\ program|czardas–pass–benefit|czardas–pass–benefits|czardas—pass—benefit|czardas\ pass\ benefit\ for\ team|czardas\ pass\ benefits\ for\ team|czardas\ pass\ benefit\ for\ the\ team|czardas\ pass\ benefits\ for\ the\ team|including\ czardas\ pass\ benefit|including\ czardas\ pass\ benefits|includes\ a\ czardas\ pass\ benefit|includes\ the\ czardas\ pass\ benefit|including\ a\ czardas\ pass\ benefit|including\ the\ czardas\ pass\ benefit|your\ czardas\ pass\ benefit|czardas\ pass\ benefit\ packages|czardas\ pass\ benefit\ plans|czardas\ pass\ benefits\ packages|czardas\ pass\ benefits\ plans|czardas\ pass\ benefit\ for\ everyone|czardas\ pass\ benefits\ for\ everyone|czardas\ pass\ benefit\ for\ members|czardas\ pass\ benefit\ for\ workers|czardas—pass—benefits|czardas\ pass\ benefit\ for\ team\ members|czardas\ pass\ benefits\ for\ team\ members|czardas\ pass\ benefit\ for\ colleagues|czardas\ pass\ benefits\ for\ colleagues|czardas\ pass\ benefit\ for\ teammates|czardas\ pass\ benefits\ for\ teammates|czardas\ pass\ benefits\ for\ workers|czardas\ pass\ benefit\ for\ all\ workers|czardas\ pass\ benefit\ for\ personnel|czardas\ pass\ benefits\ for\ personnel|czardas\ pass\ benefits\ for\ all\ workers|czardas\ pass\ benefit\ for\ all\ colleagues|czardas\ pass\ benefits\ for\ all\ colleagues|czardas\ pass\ benefit\ for\ all\ teammates|czardas\ pass\ benefits\ for\ all\ teammates|czardas\ pass\ benefit\ for\ all\ personnel|czardas\ pass\ benefits\ for\ all\ personnel|czardas\ pass\ benefits\ for\ all\ members|czardas\ pass\ benefit\ for\ all\ members|czardas\ pass\ benefit\ program\ for\ employees|czardas\ pass\ benefits\ program\ for\ employees|czardas\ pass\ benefit\ plan\ for\ staff|czardas\ pass\ benefits\ plan\ for\ staff|czardas\ pass\ benefit\ program\ for\ staff|czardas\ pass\ benefit\ plan\ for\ employees|czardas\ pass\ benefits\ program\ for\ staff|czardas\ pass\ benefits\ plan\ for\ employees|czardas\ pass\ benefit\ for\ our\ staff|czardas\ pass\ benefits\ for\ our\ staff|czardas\ pass\ benefit\ for\ our\ team|czardas\ pass\ benefits\ for\ our\ team|czardas\ pass\ benefit\ for\ our\ employees|employee\ czardas\ pass\ benefit\ program|employee\ czardas\ pass\ benefit\ plan|employees\ czardas\ pass\ benefit\ program|staff\ czardas\ pass\ benefit\ program|monthly\ czardas\ pass\ benefit|monthly\ czardas\ pass\ benefits|monthly\ czardas\ pass\ benefit\ program|monthly\ czardas\ pass\ benefits\ program|monthly\ czardas\ pass\ benefit\ plan|monthly\ czardas\ pass\ benefits\ plan|free\ czardas\ pass\ benefit\ plan|free\ czardas\ pass\ benefits\ plan|czardas\ pass\ benefit\ plan\ provided|czardas\ pass\ benefits\ plan\ provided|czardas\ pass\ benefit\ package\ provided|our\ czardas\ pass\ benefits|czardas\-pass\ benefit\ for\ staff|czardas\-pass\ benefits\ for\ staff|czardas\-pass\ benefit\ for\ employees|czardas\-pass\ benefit\ for\ team|czardas\-pass\ benefit\ for\ all\ employees|czardas\-pass\ benefit\ for\ all\ staff|czardas\ pass\ benefit\ for\ contractors|czardas\ pass\ benefits\ for\ contractors|czardas\ pass\ benefit\ scheme|czardas\ pass\ benefits\ scheme|a\ czardas\-pass\-benefit|a\ czardas\-pass\ benefit|a\ czardas\ pass\-benefit|the\ czardas\-pass\-benefit|the\ czardas\-pass\ benefits|the\ czardas\ pass\-benefits|the\ czardas\-pass\-benefits|czardas\-pass\ benefits\ programs|czardas\-pass\-benefits\ programs|czardas\ pass\-benefits\ programs|annual\ czardas\ pass\ benefit|annual\ czardas\ pass\ benefits|annual\ czardas\ pass\ benefit\ program|annual\ czardas\ pass\ benefit\ plan|czardas\ pass\ benefit\ for\ interns|czardas\ pass\ benefits\ for\ interns|czardas\ pass\ benefit\ program\ for\ interns|generous\ czardas\ pass\ benefit|generous\ czardas\ pass\ benefits|czardas\ pass\ benefit\ for\ you|czardas\ pass\ benefits\ for\ you|with\ a\ czardas\ pass\ benefit|with\ a\ czardas\ pass\ benefits|czardas\ pass\ benefit\ program\ for\ team|czardas\ pass\ benefits\ program\ for\ team|czardas\ pass\ benefit\ plan\ for\ team|czardas\ pass\ benefits\ plan\ for\ team|czardas\ pass\ benefit\ program\ for\ the\ team|czardas\ pass\ benefit\ plan\ for\ the\ team|czardas\ pass\ benefit\ program\ for\ our\ team|czardas\ pass\ benefit\ plan\ for\ our\ team|czardas\ pass\ benefit\ package\ for\ team|czardas\ pass\ benefits\ package\ for\ team|czardas\ pass\ benefit\ programs\ for\ team|czardas\ pass\ benefit\ plans\ for\ team|czardas\ pass\ benefit\ for\ new\ hires|czardas\ pass\ benefits\ for\ new\ hires|czardas\ pass\ benefit\ program\ for\ new\ hires|quarterly\ czardas\ pass\ benefit|quarterly\ czardas\ pass\ benefits|quarterly\ czardas\ pass\ benefit\ program|quarterly\ czardas\ pass\ benefit\ plan|czardas\ passs\ benefit|czardas\ passs\ benefits|czardas\ pass\ benefit\ monthly|czardas\ pass\ benefits\ monthly|wellness\ czardas\ pass\ benefit|czardas\ pass\ benefit\.\.\.|czardas\ pass\ benefit\ program\ for\ all\ employees|czardas\ pass\ benefit\ plan\ for\ all\ staff|czardas\ pass\ benefit\ package\ for\ employees|czardas\ pass\ benefit\ program\ for\ contractors|czardas\ pass\ benefit\ scheme\ for\ employees|czardas\ pass\ benefit\ for\ all\ team\ members|czardas\ pass\ benefit\ available\ for\ employees|czardas\ pass\ benefit\ included\ for\ staff|czardas\ pass\ benefit\ stipend|czardas\ pass\ benefit\ of\ \$100|czardas\ pass\ benefits\ program\ for\ all\ employees|czardas\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ czardas\ pass\ benefit|free\ monthly\ czardas\ pass\ benefits|monthly\ free\ czardas\ pass\ benefit|free\ weekly\ czardas\ pass\ benefit|free\ annual\ czardas\ pass\ benefit|free\ quarterly\ czardas\ pass\ benefit|weekly\ czardas\ pass\ benefit|weekly\ czardas\ pass\ benefits|daily\ czardas\ pass\ benefit|daily\ czardas\ pass\ benefits|generous\ czardas\ pass\ benefit\ program|generous\ czardas\ pass\ benefits\ program|generous\ czardas\ pass\ benefit\ plan|generous\ czardas\ pass\ benefit\ package|monthly\ czardas\ pass\ benefit\ package|monthly\ czardas\ pass\ benefits\ package|annual\ czardas\ pass\ benefit\ package|quarterly\ czardas\ pass\ benefit\ package|weekly\ czardas\ pass\ benefit\ package|monthly\ czardas\ pass\ stipend\ benefit|czardas\ pass\ benefit\ entitlement|czardas\ pass\ benefits\ entitlement|czardas\ pass\ benefit\ offer|czardas\ pass\ benefits\ offer|czardas\ pass\ benefit\ perk|czardas\ pass\ benefits\ perk|czardas\ pass\ benefit\ available\ for\ staff|czardas\ pass\ benefit\ \(included\)|czardas\ pass\ benefits\ \(included\)|free\ czardas\ pass\ benefit\ for\ staff|free\ czardas\ pass\ benefits\ for\ staff|free\ czardas\ pass\ benefit\ for\ employees|free\ czardas\ pass\ benefits\ for\ employees|free\ czardas\ pass\ benefit\ for\ team|free\ czardas\ pass\ benefit\ for\ all\ staff|free\ czardas\ pass\ benefit\ for\ our\ staff|free\ czardas\ pass\ benefit\ for\ our\ team|our\ czardas\ pass\ benefit\ program|our\ czardas\ pass\ benefits\ program|our\ czardas\ pass\ benefit\ plan|our\ czardas\ pass\ benefits\ plan|our\ czardas\ pass\ benefit\ package|our\ czardas\ pass\ benefits\ package|your\ czardas\ pass\ benefit\ program|your\ czardas\ pass\ benefit\ plan|czardas\ pass\ benefit\ for\ remote\ staff|czardas\ pass\ benefits\ for\ remote\ staff|czardas\ pass\ benefit\ for\ remote\ employees|czardas\ pass\ benefits\ for\ remote\ employees|czardas\ pass\ benefit\ for\ remote\ team|czardas\ pass\ benefit\ for\ remote\ workers|czardas\ pass\ benefit\ for\ remote\ team\ members|remote\ czardas\ pass\ benefit|remote\ czardas\ pass\ benefits|remote\ czardas\ pass\ benefit\ program|czardas\ pass\ benefit\ for\ hybrid\ staff|czardas\ pass\ benefit\ for\ hybrid\ employees|hybrid\ czardas\ pass\ benefit|czardas\ pass\ benefit\ for\ on\-site\ staff|staff\ czardas\ pass\ benefit|staff\ czardas\ pass\ benefits|czardas\ pass\ benefit\ schemes|czardas\ pass\ benefits\ schemes|czardas\ pass\ benefit\ of\ \$50|czardas\ pass\ benefits\ of\ \$50|czardas\ pass\ benefit\ of\ \$25|czardas\ pass\ benefit\ of\ \$200|monthly\ free\ czardas\ pass\ benefits|free\ monthly\ czardas\ pass\ benefit\ program|with\ czardas\ pass\ benefits|with\ the\ czardas\ pass\ benefit|with\ the\ czardas\ pass\ benefits|our\ czardas\ pass\ benefit\ for\ staff|our\ czardas\ pass\ benefits\ for\ staff|our\ czardas\ pass\ benefit\ for\ employees|our\ czardas\ pass\ benefit\ for\ team|your\ czardas\ pass\ benefit\ for\ staff|czardas\ pass\ benefits\ provided|czardas\ pass\ benefit\ provided\ for\ staff|weekly\ czardas\ pass\ benefit\ program|weekly\ czardas\ pass\ benefits\ program|weekly\ czardas\ pass\ benefit\ plan|daily\ czardas\ pass\ benefit\ program|czardas\ pass\ benefit\ for\ part\-timers|czardas\ pass\ benefits\ for\ part\-timers|czardas\ pass\ benefit\ for\ part\-time\ staff|czardas\ pass\ benefit\ for\ full\-time\ staff|complimentary\ czardas\ pass\ benefit|complimentary\ czardas\ pass\ benefits|czardas\ pass\ benefit\ for\ vendors|czardas\ pass\ benefits\ for\ vendors|czardas\ pass\ benefit\ onsite|czardas\ pass\ benefits\ onsite|czardas\ pass\ benefit\ on\-site|czardas\ pass\ benefit\ for\ seasonal\ staff|czardas\ pass\ benefits\ for\ seasonal\ staff|czardas\ pass\ benefit\ for\ temporary\ staff|czardas\ pass\ benefits\ for\ temporary\ staff|czardas\ pass\ benefit\ for\ contract\ staff|czardas\ pass\ benefits\ for\ contract\ staff|czardas\ pass\ benefits\ for\ on\-site\ staff|czardas\ pass\ benefits\ for\ on\-site\ employees|czardas\ pass\ benefits\ for\ hybrid\ staff|czardas\ pass\ benefits\ for\ hybrid\ employees|czardas\ pass\ benefit\ for\ hybrid\ team|czardas\ pass\ benefits\ for\ hybrid\ team|czardas\ pass\ benefits\ for\ remote\ workers|czardas\ pass\ benefit\ for\ on\-site\ team|czardas\ pass\ benefits\ for\ on\-site\ team|czardas\ pass\ benefit\ for\ on\-site\ workers|czardas\ pass\ benefits\ for\ on\-site\ workers|czardas\ pass\ benefit\ included\ for\ everyone|czardas\ pass\ benefits\ included\ for\ everyone|czardas\ pass\ benefit\ \(free\)|czardas\ pass\ benefits\ \(free\)|czardas\ pass\ benefit\ for\ seasonal\ employees|czardas\ pass\ benefit\ for\ temporary\ employees|seasonal\ czardas\ pass\ benefit|temporary\ czardas\ pass\ benefit|czardas\ pass\ benefit\ for\ seasonal\ workers|czardas\ pass\ benefits\ for\ seasonal\ workers|czardas\ pass\ benefit\ for\ contract\ workers|czardas\ pass\ benefits\ for\ contract\ workers|czardas\ pass\ benefit\ for\ hybrid\ workers|czardas\ pass\ benefits\ for\ hybrid\ workers|czardas\ pass\ benefit\ options|czardas\ pass\ benefits\ options|czardas\ pass\ benefit\ option|czardas\ pass\ benefit\ for\ volunteers|czardas\ pass\ benefits\ for\ volunteers|czardas\ pass\ benefits\?|czardas\ pass\ benefits:|czardas\ pass\ benefits\.|czardas\ pass\ benefits!|czardas\ pass\ benefits\)|czardas\ pass\ benefit\ included\ for\ all|employees\ czardas\ pass\ benefit|employees\ czardas\ pass\ benefits|a\ czardas\ pass\ benefit\ for\ employees|a\ czardas\ pass\ benefit\ for\ staff|the\ czardas\ pass\ benefit\ for\ employees|the\ czardas\ pass\ benefit\ for\ staff|czardas\ pass\ benefit\ for\ the\ whole\ team|czardas\ pass\ benefits\ for\ the\ whole\ team|czardas\ pass\ benefit\ for\ everybody|czardas\ pass\ benefits\ for\ everybody|paid\ czardas\ pass\ benefit|paid\ czardas\ pass\ benefits|czardas\ pass\ benefit\ reimbursement|czardas\ pass\ benefits\ reimbursement|czardas\ pass\ benefit\ for\ new\ staff|czardas\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ czardas\ pass\ benefit|includes\ generous\ czardas\ pass\ benefit|czardas\ pass\ benefit\ for\ new\ employees|czardas\ pass\ benefits\ for\ new\ employees|czardas\ pass\ benefit\ for\ all|czardas\ pass\ benefits\ for\ all|czardas\ pass\ benefit\ for\ the\ staff|czardas\ pass\ benefits\ for\ the\ staff|czardas\ pass\ benefit\ for\ the\ employees|czardas\ pass\ benefits\ for\ the\ employees|czardas\ pass\ benefit\ for\ people|czardas\ pass\ benefits\ for\ people|czardas\ pass\ benefit\ for\ the\ office|czardas\ pass\ benefits\ for\ the\ office|offers\ czardas\ pass\ benefit|offers\ czardas\ pass\ benefits|czardas\ pass\ benefit\ at\ no\ cost|czardas\ pass\ benefits\ at\ no\ cost|czardas\ pass\ benefit\ annually|czardas\ pass\ benefits\ annually|czardas\ pass\ benefit\ yearly|czardas\ pass\ benefits\ yearly|czardas\ pass\ benefit\ for\ staff\ members|czardas\ pass\ benefits\ for\ staff\ members|czardas\ pass\ benefit\ of\ \$75|czardas\ pass\ benefit\ of\ \$150|czardas\ pass\ benefit\ of\ \$1000|yearly\ czardas\ pass\ benefit|yearly\ czardas\ pass\ benefits|we\ offer\ a\ czardas\ pass\ benefit|we\ offer\ czardas\ pass\ benefit|czardas\ pass\ benefit\ applies|czardas\ pass\ benefits\ apply|czardas\ pass\ benefit\ eligibility|czardas\ pass\ benefits\ eligibility|czardas\ pass\ benefit\ for\ freelancers|czardas\ pass\ benefits\ for\ freelancers|czardas\ pass\ benefit\ for\ gig\ workers|czardas\ pass\ benefit\ for\ shift\ workers|czardas\ pass\ benefit\ for\ night\ staff|czardas\ pass\ benefit\ for\ weekend\ staff|czardas\ pass\ benefit\ for\ hourly\ staff|czardas\ pass\ benefit\ for\ managers|czardas\ pass\ benefit\ for\ directors|czardas\ pass\ benefit\ for\ drivers|czardas\ pass\ benefit\ for\ nurses|czardas\ pass\ benefit\ for\ trainees|czardas\ pass\ benefit\ for\ part\-time\ workers|czardas\ pass\ benefits\ for\ part\-time\ workers|czardas\ pass\ benefit\ for\ full\-time\ workers|czardas\ pass\ benefits\ for\ full\-time\ workers|czardas\ pass\ benefit\ for\ our\ contractors|czardas\ pass\ benefits\ for\ our\ contractors|czardas\ pass\ benefit\ of\ \$250|czardas\ pass\ benefit\ of\ \$300|czardas\ pass\ benefit\ worth\ \$100|czardas\ pass\ benefit\ worth\ \$500|czardas\ pass\ benefit\ up\ to\ \$100|czardas\ pass\ benefits\ up\ to\ \$100|czardas\ pass\ benefit\ \(monthly\)|czardas\ pass\ benefits\ \(monthly\)|czardas\ pass\ benefit\ \(remote\)|czardas\ pass\ benefit\ \(for\ employees\)|czardas\ pass\ benefit\ subsidy|czardas\ pass\ benefit\ discount|czardas\ pass\ benefit\ voucher|subsidized\ czardas\ pass\ benefit|subsidized\ czardas\ pass\ benefits|company\ czardas\ pass\ benefit|company\ czardas\ pass\ benefits|czardas\ pass\ benefit\ –\ program|czardas\ pass\ benefit\ –\ included|czardas\ pass\ benefit!!|czardas\ pass\ benefits!!|czardas\ pass\ benefit!\?|czardas\ pass\ benefit\ for\ students|czardas\ pass\ benefits\ for\ students|czardas\ pass\ benefit\ for\ learners|czardas\ pass\ benefits\ for\ learners|czardas\ pass\ benefit\ for\ pupils|czardas\ pass\ benefit\ for\ teachers|czardas\ pass\ benefit\ for\ parents|czardas\ pass\ benefit\ for\ graduates|czardas\ pass\ benefit\ for\ alumni|czardas\ pass\ benefit\ for\ a\ student|student\ czardas\ pass\ benefit|student\ czardas\ pass\ benefits|czardas\ pass\ benefit\ credit|czardas\ pass\ benefits\ credit|czardas\ pass\ benefit\ credits|czardas\ pass\ benefit\ worth\ \$250|czardas\ pass\ benefits\ worth\ \$250|czardas\ pass\ benefit\ worth\ \$50|czardas\ pass\ benefit\ worth\ \$200|czardas\ pass\ benefit\ worth\ \$75|czardas\ pass\ benefit\ worth\ \$150|czardas\ pass\ benefit\ of\ \$500|czardas\ pass\ benefits\ of\ \$500|czardas\ pass\ benefit\ up\ to\ \$250|czardas\ pass\ benefits\ up\ to\ \$250|czardas\ pass\ benefit\ allowance|czardas\ pass\ benefits\ allowance|czardas\ pass\ benefit\ cashback|czardas\ pass\ benefit\ rebate|czardas\ pass\ benefit\ refund|czardas\ pass\ benefit\-programs|czardas\ pass\ benefits\-programs|czardas\ pass\ benefit\-plans|czardas\ pass\ benefit\-packages|czardas\ pass\ benefit–program|czardas\ pass\ benefit–programs|czardas\ pass\ benefit–plan|czardas\ pass\ benefit–plans|czardas\ pass\ benefit–package|czardas\ pass\ benefit–packages|czardas\ pass\ benefits–program|czardas\ pass\ benefits–programs|czardas\ pass\ benefit—program|czardas\ pass\ benefit—programs|czardas\ pass\ benefit—plan|czardas\ pass\ benefit—package|czardas\ pass\ benefit\ \(staff\)|czardas\ pass\ benefits\ \(staff\)|czardas\ pass\ benefit\ \(employees\)|czardas\ pass\ benefit\ \(team\)|czardas\ pass\ benefit\ \(all\ staff\)|czardas\ pass\ benefit\ \(everyone\)|czardas\ pass\ benefit\ \(for\ staff\)|no\ czardas\ pass\ benefit|no\ czardas\ pass\ benefits|czardas\ pass\ benefit\ policy|czardas\ pass\ benefits\ policy|czardas\ pass\ benefit\ policies|czardas\ pass\ benefits–plan|czardas\ pass\ benefits–plans|czardas\ pass\ benefits–package|czardas\ pass\ benefits–packages|czardas\ pass\ benefits—program|czardas\ pass\ benefits—programs|czardas\ pass\ benefits—plan|czardas\ pass\ benefits—plans|czardas\ pass\ benefits—package|czardas\ pass\ benefits—packages|czardas\ pass\ benefit—plans|czardas\ pass\ benefit—packages|czardas\ pass\ benefit\-perk|czardas\ pass\ benefit\-perks|czardas\ pass\ benefits\-perk|czardas\ pass\ benefit\-scheme|czardas\ pass\ benefit\-schemes|czardas\ pass\ benefit\-option|czardas\ pass\ benefit\-options|czardas\ pass\ benefit\-policy|czardas\ pass\ benefit\-policies|czardas\ pass\ benefit\-entitlement|czardas\ pass\ benefit\-reimbursement|czardas\ pass\ benefit\-stipend|czardas\ pass\ benefit\-allowance|a\ czardas\ pass\ benefit\ plan|a\ czardas\ pass\ benefit\ plans|a\ czardas\ pass\ benefit\ package|a\ czardas\ pass\ benefit\ packages|a\ czardas\ pass\ benefits\ plan|a\ czardas\ pass\ benefits\ package|a\ czardas\ pass\ benefit\ perk|a\ czardas\ pass\ benefit\ scheme|a\ czardas\ pass\ benefit\ policy|the\ czardas\ pass\ benefit\ plan|the\ czardas\ pass\ benefit\ package|the\ czardas\ pass\ benefits\ plan|the\ czardas\ pass\ benefits\ package|the\ czardas\ pass\ benefit\ perk|the\ czardas\ pass\ benefit\ scheme|czardas\ pass\ benefit\ today|czardas\ pass\ benefits\ today|czardas\ pass\ benefit\ now|czardas\ pass\ benefits\ now|czardas\ pass\ benefit\ plan\ today|czardas\ pass\ benefit\ program\ today|czardas\ pass\ benefit\ of\ \$400|czardas\ pass\ benefits\ of\ \$400|czardas\ pass\ benefit\ worth\ \$400|czardas\ pass\ benefits\ worth\ \$400|czardas\ pass\ benefit\ up\ to\ \$400|czardas\ pass\ benefits\ up\ to\ \$400|czardas\ pass\ benefit\ of\ \$600|czardas\ pass\ benefits\ of\ \$600|czardas\ pass\ benefit\ worth\ \$600|czardas\ pass\ benefits\ worth\ \$600|czardas\ pass\ benefit\ up\ to\ \$600|czardas\ pass\ benefits\ up\ to\ \$600|czardas\ pass\ benefit\ of\ \$800|czardas\ pass\ benefits\ of\ \$800|czardas\ pass\ benefit\ worth\ \$800|czardas\ pass\ benefits\ worth\ \$800|czardas\ pass\ benefit\ up\ to\ \$800|czardas\ pass\ benefits\ up\ to\ \$800|czardas\ pass\ benefit\ for\ dads|czardas\ pass\ benefits\ for\ dads|czardas\ pass\ benefit\ for\ fathers|czardas\ pass\ benefits\ for\ fathers|czardas\ pass\ benefits\ for\ parents|czardas\ pass\ benefit\ for\ crew|czardas\ pass\ benefits\ for\ crew|czardas\ pass\ benefit\ for\ aides|czardas\ pass\ benefits\ for\ aides|czardas\ pass\ benefit\ for\ temps|czardas\ pass\ benefits\ for\ temps|czardas\ pass\ benefit\ for\ helpers|czardas\ pass\ benefits\ for\ helpers|czardas\ pass\ benefit\ for\ apprentices|czardas\ pass\ benefits\ for\ apprentices|czardas\ pass\ benefit\ for\ applicants|czardas\ pass\ benefits\ for\ applicants|czardas\ pass\ benefit\ for\ candidates|czardas\ pass\ benefits\ for\ candidates|czardas\ pass\ benefit\ for\ executives|czardas\ pass\ benefits\ for\ executives|czardas\ pass\ benefit\ bonus|czardas\ pass\ benefits\ bonus|czardas\ pass\ benefit\ grant|czardas\ pass\ benefits\ grant|czardas\ pass\ benefit\ points|czardas\ pass\ benefits\ points|czardas\ pass\ benefit\ reward|czardas\ pass\ benefits\ reward|czardas\ pass\ benefit\ coverage|czardas\ pass\ benefits\ coverage|czardas\ pass\ benefit\ fund|czardas\ pass\ benefits\ fund|czardas\ pass\ benefit\ support|czardas\ pass\ benefits\ support|additional\ czardas\ pass\ benefit|additional\ czardas\ pass\ benefits|extra\ czardas\ pass\ benefit|extra\ czardas\ pass\ benefits|czardas\ pass\ benefit\ \$400|czardas\ pass\ benefits\ \$400|czardas\ pass\ benefit\ \$600|czardas\ pass\ benefits\ \$600|czardas\ pass\ benefit\ \$800|czardas\ pass\ benefits\ \$800|czardas\ pass\ benefit\ \$900|czardas\ pass\ benefits\ \$900|czardas\ pass\ benefit\ of\ \$900|czardas\ pass\ benefits\ of\ \$900|czardas\ pass\ benefit\ worth\ \$900|czardas\ pass\ benefits\ worth\ \$900|czardas\ pass\ benefit\ up\ to\ \$900|czardas\ pass\ benefits\ up\ to\ \$900|czardas\ pass\ benefit\ for\ moms|czardas\ pass\ benefits\ for\ moms|czardas\ pass\ benefit\ for\ mothers|czardas\ pass\ benefits\ for\ mothers|czardas\ pass\ benefit\ for\ kids|czardas\ pass\ benefits\ for\ kids|czardas\ pass\ benefit\ for\ children|czardas\ pass\ benefits\ for\ children|czardas\ pass\ benefit\ for\ seniors|czardas\ pass\ benefits\ for\ seniors|czardas\ pass\ benefit\ for\ retirees|czardas\ pass\ benefits\ for\ retirees|czardas\ pass\ benefit\ for\ veterans|czardas\ pass\ benefits\ for\ veterans|czardas\ pass\ benefit\ for\ spouses|czardas\ pass\ benefits\ for\ spouses|czardas\ pass\ benefit\ for\ partners|czardas\ pass\ benefits\ for\ partners|czardas\ pass\ benefit\ for\ families|czardas\ pass\ benefits\ for\ families|czardas\ pass\ benefit\ for\ dependents|czardas\ pass\ benefits\ for\ dependents|czardas\ pass\ benefit\ card|czardas\ pass\ benefits\ card|czardas\ pass\ benefit\ pass|czardas\ pass\ benefits\ pass|czardas\ pass\ benefit\ access|czardas\ pass\ benefits\ access|czardas\ pass\ benefit\ entry|czardas\ pass\ benefits\ entry|czardas\ pass\ benefit\ \$1000|czardas\ pass\ benefits\ \$1000|czardas\ pass\ benefit\ worth\ \$1000|czardas\ pass\ benefits\ worth\ \$1000|czardas\ pass\ benefit\ up\ to\ \$1000|czardas\ pass\ benefits\ up\ to\ \$1000|czardas\ pass\ benefit\ \$125|czardas\ pass\ benefits\ \$125|czardas\ pass\ benefit\ \$175|czardas\ pass\ benefits\ \$175|czardas\ pass\ benefit\ for\ grandparents|czardas\ pass\ benefits\ for\ grandparents|czardas\ pass\ benefit\ for\ toddlers|czardas\ pass\ benefits\ for\ toddlers|czardas\ pass\ benefit\ for\ infants|czardas\ pass\ benefits\ for\ infants|czardas\ pass\ benefit\ for\ babies|czardas\ pass\ benefits\ for\ babies|czardas\ pass\ benefit\ for\ teens|czardas\ pass\ benefits\ for\ teens|czardas\ pass\ benefit\ for\ teenagers|czardas\ pass\ benefits\ for\ teenagers|czardas\ pass\ benefit\ for\ adults|czardas\ pass\ benefits\ for\ adults|czardas\ pass\ benefit\ for\ women|czardas\ pass\ benefits\ for\ women|czardas\ pass\ benefit\ for\ men|czardas\ pass\ benefits\ for\ men|czardas\ pass\ benefit\ for\ girls|czardas\ pass\ benefits\ for\ girls|czardas\ pass\ benefit\ for\ boys|czardas\ pass\ benefits\ for\ boys|czardas\ pass\ benefit\ ticket|czardas\ pass\ benefits\ ticket|czardas\ pass\ benefits\ voucher|czardas\ pass\ benefit\ membership|czardas\ pass\ benefits\ membership|czardas\ pass\ benefit\ subscription|czardas\ pass\ benefits\ subscription|czardas\ pass\ benefit\ \$1500|czardas\ pass\ benefits\ \$1500|czardas\ pass\ benefit\ worth\ \$1500|czardas\ pass\ benefits\ worth\ \$1500|czardas\ pass\ benefit\ up\ to\ \$1500|czardas\ pass\ benefits\ up\ to\ \$1500|czardas\ pass\ benefit\ \$225|czardas\ pass\ benefits\ \$225|czardas\ pass\ benefit\ \$275|czardas\ pass\ benefits\ \$275|czardas\ pass\ benefit\ is\ included|czardas\ pass\ benefits\ are\ included|czardas\ pass\ benefit\ is\ provided|czardas\ pass\ benefits\ are\ provided|czardas\ pass\ benefit\ \-\ included|czardas\ pass\ benefits\ \-\ included|czardas\ pass\ benefit\ \-\ provided|czardas\ pass\ benefits\ \-\ provided|a\ monthly\ czardas\ pass\ benefit|a\ monthly\ czardas\ pass\ benefits|the\ monthly\ czardas\ pass\ benefit|czardas\ pass\ benefit\ per\ month|czardas\ pass\ benefits\ per\ month|czardas\ pass\ benefit\ per\ year|czardas\ pass\ benefits\ per\ year|czardas\ pass\ benefit\ \(worth\ \$100\)|czardas\ pass\ benefits\ \(worth\ \$100\)|czardas\ pass\ benefit\ \&\ more|czardas\ pass\ benefits\ \&\ more|czardas\ pass\ benefit\ from\ day\ one|czardas\ pass\ benefits\ from\ day\ one|czardas\ pass\ benefit\ for\ every\ employee|czardas\ pass\ benefits\ for\ every\ employee|czardas\ pass\ benefit\ for\ each\ employee|czardas\ pass\ benefits\ for\ each\ employee|czardas\ pass\ benefit\ for\ every\ worker|czardas\ pass\ benefits\ for\ every\ worker|czardas\ pass\ benefit\ for\ each\ worker|czardas\ pass\ benefits\ for\ each\ worker|czardas\ pass\ benefit\ for\ employee|czardas\ pass\ benefits\ for\ employee|czardas\ pass\ benefit\ for\ worker|czardas\ pass\ benefits\ for\ worker|czardas\ pass\ benefit\ for\ all\ the\ staff|czardas\ pass\ benefits\ for\ all\ the\ staff|czardas\ pass\ benefit\ for\ all\ the\ employees|czardas\ pass\ benefits\ for\ all\ the\ employees|czardas\ pass\ benefit\ perks|czardas\ pass\ benefits\ perks|czardas\ pass\ benefit\ weekly|czardas\ pass\ benefits\ weekly|czardas\ pass\ benefit\ \$700|czardas\ pass\ benefits\ \$700|czardas\ pass\ benefit\ \$500|czardas\ pass\ benefits\ \$500|czardas\ pass\ benefit\ worth\ \$950|czardas\ pass\ benefits\ worth\ \$950|czardas\ pass\ benefit\ worth\ \$700|czardas\ pass\ benefits\ worth\ \$700|czardas\ pass\ benefit\ up\ to\ \$700|czardas\ pass\ benefits\ up\ to\ \$700|czardas\ pass\ benefit\ for\ sons|czardas\ pass\ benefits\ for\ sons|czardas\ pass\ benefit\ for\ daughters|czardas\ pass\ benefits\ for\ daughters|czardas\ pass\ benefit\ for\ siblings|czardas\ pass\ benefits\ for\ siblings|czardas\ pass\ benefit\ for\ brothers|czardas\ pass\ benefits\ for\ brothers|czardas\ pass\ benefit\ for\ sisters|czardas\ pass\ benefits\ for\ sisters|czardas\ pass\ benefit\ for\ husbands|czardas\ pass\ benefits\ for\ husbands|czardas\ pass\ benefit\ for\ wives|czardas\ pass\ benefits\ for\ wives|czardas\ pass\ benefit\ for\ grandchildren|czardas\ pass\ benefits\ for\ grandchildren|czardas\ pass\ benefit\ for\ nieces|czardas\ pass\ benefits\ for\ nieces|czardas\ pass\ benefit\ for\ nephews|czardas\ pass\ benefits\ for\ nephews|czardas\ pass\ benefit\ for\ uncles|czardas\ pass\ benefits\ for\ uncles|czardas\ pass\ benefit\ for\ aunts|czardas\ pass\ benefits\ for\ aunts|czardas\ pass\ benefit\ for\ cousins|czardas\ pass\ benefits\ for\ cousins|czardas\ pass\ benefit\ wallet|czardas\ pass\ benefits\ wallet|czardas\ pass\ benefit\ gift|czardas\ pass\ benefits\ gift|czardas\ pass\ benefit\ coupon|czardas\ pass\ benefits\ coupon|czardas\ pass\ benefit\ deal|czardas\ pass\ benefits\ deal|czardas\ pass\ benefit\ credit\ card|czardas\ pass\ benefits\ credit\ card|czardas\ pass\ benefit\ gift\ card|czardas\ pass\ benefits\ gift\ card|czardas\ pass\ benefit\ \$2000|czardas\ pass\ benefits\ \$2000|czardas\ pass\ benefit\ worth\ \$2000|czardas\ pass\ benefits\ worth\ \$2000|czardas\ pass\ benefit\ up\ to\ \$2000|czardas\ pass\ benefits\ up\ to\ \$2000|czardas\ pass\ benefit\ \$325|czardas\ pass\ benefits\ \$325|czardas\ pass\ benefit\ \$375|czardas\ pass\ benefits\ \$375|czardas\ pass\ benefit…|czardas\ pass\ benefits…|czardas\ pass\ benefit\ …|czardas\ pass\ benefits\ …|czardas\ pass\ benefit\-|czardas\ pass\ benefits\-|czardas\ pass\ benefit\ \-|czardas\ pass\ benefits\ \-|czardas\ pass\ benefit–|czardas\ pass\ benefits–|czardas\ pass\ benefit—|czardas\ pass\ benefits—|czardas\ pass\ benefit\ wallet\ for\ employees|czardas\ pass\ benefits\ wallet\ for\ employees|czardas\ pass\ benefit\ wallet\ for\ staff|czardas\ pass\ benefits\ wallet\ for\ staff|czardas\ pass\ benefit\ for\ in\-laws|czardas\ pass\ benefits\ for\ in\-laws|czardas\ pass\ benefit\ for\ stepchildren|czardas\ pass\ benefits\ for\ stepchildren|czardas\ pass\ benefit\ for\ stepkids|czardas\ pass\ benefits\ for\ stepkids|czardas\ pass\ benefit\ for\ foster\ children|czardas\ pass\ benefits\ for\ foster\ children|czardas\ pass\ benefit\ for\ adopted\ children|czardas\ pass\ benefits\ for\ adopted\ children|czardas\ pass\ benefit\ for\ godchildren|czardas\ pass\ benefits\ for\ godchildren|czardas\ pass\ benefit\ for\ grandsons|czardas\ pass\ benefits\ for\ grandsons|czardas\ pass\ benefit\ for\ granddaughters|czardas\ pass\ benefits\ for\ granddaughters|czardas\ pass\ benefit\ for\ great\-grandchildren|czardas\ pass\ benefits\ for\ great\-grandchildren|czardas\ pass\ benefit\ for\ parents\-in\-law|czardas\ pass\ benefits\ for\ parents\-in\-law|czardas\ pass\ benefit\ for\ mothers\-in\-law|czardas\ pass\ benefits\ for\ mothers\-in\-law|czardas\ pass\ benefit\ for\ fathers\-in\-law|czardas\ pass\ benefits\ for\ fathers\-in\-law|czardas\ pass\ benefit\ for\ sisters\-in\-law|czardas\ pass\ benefits\ for\ sisters\-in\-law|czardas\ pass\ benefit\ for\ brothers\-in\-law|czardas\ pass\ benefits\ for\ brothers\-in\-law|czardas\ pass\ benefit\ check|czardas\ pass\ benefits\ check|czardas\ pass\ benefit\ payout|czardas\ pass\ benefits\ payout|czardas\ pass\ benefit\ app|czardas\ pass\ benefits\ app|czardas\ pass\ benefit\ portal|czardas\ pass\ benefits\ portal|czardas\ pass\ benefit\ account|czardas\ pass\ benefits\ account|czardas\ pass\ benefit\ balance|czardas\ pass\ benefits\ balance|czardas\ pass\ benefit\ \$2500|czardas\ pass\ benefits\ \$2500|czardas\ pass\ benefit\ worth\ \$2500|czardas\ pass\ benefits\ worth\ \$2500|czardas\ pass\ benefit\ up\ to\ \$2500|czardas\ pass\ benefits\ up\ to\ \$2500|czardas\ pass\ benefit\ \$100|czardas\ pass\ benefits\ \$100|czardas\ pass\ benefit\ \$425|czardas\ pass\ benefits\ \$425|czardas\ pass\ benefit\ \$475|czardas\ pass\ benefits\ \$475|czardas\ pass\ benefit\ each\ month|czardas\ pass\ benefits\ each\ month|czardas\ pass\ benefit\ every\ month|czardas\ pass\ benefits\ every\ month|czardas\ pass\ benefit\ each\ year|czardas\ pass\ benefits\ each\ year|czardas\ pass\ benefit\ every\ year|czardas\ pass\ benefits\ every\ year|czardas\ pass\ benefit\ each\ week|czardas\ pass\ benefits\ each\ week|czardas\ pass\ benefit\ every\ week|czardas\ pass\ benefits\ every\ week|czardas\ pass\ benefit\ each\ day|czardas\ pass\ benefits\ each\ day|czardas\ pass\ benefit\ every\ day|czardas\ pass\ benefits\ every\ day|czardas\ pass\ benefit\ per\ week|czardas\ pass\ benefits\ per\ week|czardas\ pass\ benefit\ per\ day|czardas\ pass\ benefits\ per\ day|czardas\ pass\ benefit;|czardas\ pass\ benefits;|czardas\ pass\ benefit,|czardas\ pass\ benefits,|czardas\ pass\ benefit\ check\ for\ employees|czardas\ pass\ benefits\ check\ for\ employees|czardas\ pass\ benefit\ account\ for\ staff|czardas\ pass\ benefits\ account\ for\ staff|free\ czardas\ pass\ benefits\ for\ all\ staff|free\ czardas\ pass\ benefit\ for\ all\ employees|free\ czardas\ pass\ benefits\ for\ all\ employees|free\ czardas\ pass\ benefits\ for\ team|free\ czardas\ pass\ benefit\ for\ volunteers|free\ czardas\ pass\ benefits\ for\ volunteers|free\ czardas\ pass\ benefit\ for\ workers|free\ czardas\ pass\ benefits\ for\ workers|free\ czardas\ pass\ benefit\ for\ everyone|free\ czardas\ pass\ benefits\ for\ everyone|free\ czardas\ pass\ benefit\ for\ team\ members|free\ czardas\ pass\ benefits\ for\ team\ members|free\ czardas\ pass\ benefit\ for\ colleagues|free\ czardas\ pass\ benefits\ for\ colleagues|includes\ czardas\ pass\ benefit\ for\ staff|includes\ czardas\ pass\ benefits\ for\ staff|includes\ czardas\ pass\ benefit\ for\ employees|includes\ czardas\ pass\ benefits\ for\ employees|includes\ czardas\ pass\ benefit\ for\ all\ staff|includes\ czardas\ pass\ benefits\ for\ all\ staff|includes\ czardas\ pass\ benefit\ for\ all\ employees|includes\ czardas\ pass\ benefits\ for\ all\ employees|includes\ czardas\ pass\ benefit\ for\ team|includes\ czardas\ pass\ benefits\ for\ team|includes\ czardas\ pass\ benefit\ for\ volunteers|includes\ czardas\ pass\ benefits\ for\ volunteers|includes\ czardas\ pass\ benefit\ for\ workers|includes\ czardas\ pass\ benefits\ for\ workers|includes\ czardas\ pass\ benefit\ for\ everyone|includes\ czardas\ pass\ benefits\ for\ everyone|includes\ czardas\ pass\ benefit\ for\ team\ members|includes\ czardas\ pass\ benefits\ for\ team\ members|includes\ czardas\ pass\ benefit\ for\ colleagues|includes\ czardas\ pass\ benefits\ for\ colleagues|with\ czardas\ pass\ benefit\ for\ staff|with\ czardas\ pass\ benefits\ for\ staff|with\ czardas\ pass\ benefit\ for\ employees|with\ czardas\ pass\ benefits\ for\ employees|with\ czardas\ pass\ benefit\ for\ all\ staff|with\ czardas\ pass\ benefits\ for\ all\ staff|with\ czardas\ pass\ benefit\ for\ all\ employees|with\ czardas\ pass\ benefits\ for\ all\ employees|with\ czardas\ pass\ benefit\ for\ team|with\ czardas\ pass\ benefits\ for\ team|with\ czardas\ pass\ benefit\ for\ volunteers|with\ czardas\ pass\ benefits\ for\ volunteers|with\ czardas\ pass\ benefit\ for\ workers|with\ czardas\ pass\ benefits\ for\ workers|with\ czardas\ pass\ benefit\ for\ everyone|with\ czardas\ pass\ benefits\ for\ everyone|with\ czardas\ pass\ benefit\ for\ team\ members|with\ czardas\ pass\ benefits\ for\ team\ members|with\ czardas\ pass\ benefit\ for\ colleagues|with\ czardas\ pass\ benefits\ for\ colleagues|our\ czardas\ pass\ benefits\ for\ employees|our\ czardas\ pass\ benefit\ for\ all\ staff|our\ czardas\ pass\ benefits\ for\ all\ staff|our\ czardas\ pass\ benefit\ for\ all\ employees|our\ czardas\ pass\ benefits\ for\ all\ employees|our\ czardas\ pass\ benefits\ for\ team|our\ czardas\ pass\ benefit\ for\ volunteers|our\ czardas\ pass\ benefits\ for\ volunteers|our\ czardas\ pass\ benefit\ for\ workers|our\ czardas\ pass\ benefits\ for\ workers|our\ czardas\ pass\ benefit\ for\ everyone|our\ czardas\ pass\ benefits\ for\ everyone|our\ czardas\ pass\ benefit\ for\ team\ members|our\ czardas\ pass\ benefits\ for\ team\ members|our\ czardas\ pass\ benefit\ for\ colleagues|our\ czardas\ pass\ benefits\ for\ colleagues|your\ czardas\ pass\ benefits\ for\ staff|your\ czardas\ pass\ benefit\ for\ employees|your\ czardas\ pass\ benefits\ for\ employees|your\ czardas\ pass\ benefit\ for\ all\ staff|your\ czardas\ pass\ benefits\ for\ all\ staff|your\ czardas\ pass\ benefit\ for\ all\ employees|your\ czardas\ pass\ benefits\ for\ all\ employees|your\ czardas\ pass\ benefit\ for\ team|your\ czardas\ pass\ benefits\ for\ team|your\ czardas\ pass\ benefit\ for\ volunteers|your\ czardas\ pass\ benefits\ for\ volunteers|your\ czardas\ pass\ benefit\ for\ workers|your\ czardas\ pass\ benefits\ for\ workers|your\ czardas\ pass\ benefit\ for\ everyone|your\ czardas\ pass\ benefits\ for\ everyone|your\ czardas\ pass\ benefit\ for\ team\ members|your\ czardas\ pass\ benefits\ for\ team\ members|your\ czardas\ pass\ benefit\ for\ colleagues|your\ czardas\ pass\ benefits\ for\ colleagues|czardas\ pass\ benefit\ for\ widows|czardas\ pass\ benefits\ for\ widows|czardas\ pass\ benefit\ for\ widowers|czardas\ pass\ benefits\ for\ widowers|czardas\ pass\ benefit\ for\ orphans|czardas\ pass\ benefits\ for\ orphans|czardas\ pass\ benefit\ for\ foster\ parents|czardas\ pass\ benefits\ for\ foster\ parents|czardas\ pass\ benefit\ for\ single\ parents|czardas\ pass\ benefits\ for\ single\ parents|czardas\ pass\ benefit\ for\ new\ parents|czardas\ pass\ benefits\ for\ new\ parents|czardas\ pass\ benefit\ for\ expecting\ mothers|czardas\ pass\ benefits\ for\ expecting\ mothers|czardas\ pass\ benefit\ for\ pregnant\ women|czardas\ pass\ benefits\ for\ pregnant\ women|czardas\ pass\ benefit\ helpline|czardas\ pass\ benefits\ helpline|czardas\ pass\ benefit\ hotline|czardas\ pass\ benefits\ hotline|czardas\ pass\ benefit\ center|czardas\ pass\ benefits\ center|czardas\ pass\ benefit\ centre|czardas\ pass\ benefits\ centre|czardas\ pass\ benefit\ office|czardas\ pass\ benefits\ office|czardas\ pass\ benefit\ desk|czardas\ pass\ benefits\ desk|czardas\ pass\ benefit\ line|czardas\ pass\ benefits\ line|czardas\ pass\ benefit\ \$3000|czardas\ pass\ benefits\ \$3000|czardas\ pass\ benefit\ worth\ \$3000|czardas\ pass\ benefits\ worth\ \$3000|czardas\ pass\ benefit\ up\ to\ \$3000|czardas\ pass\ benefits\ up\ to\ \$3000|czardas\ pass\ benefit\ \$525|czardas\ pass\ benefits\ \$525|czardas\ pass\ benefit\ \$575|czardas\ pass\ benefits\ \$575|czardas\ pass\ benefit\ twice\ a\ month|czardas\ pass\ benefits\ twice\ a\ month|czardas\ pass\ benefit\ twice\ a\ year|czardas\ pass\ benefits\ twice\ a\ year|czardas\ pass\ benefit\ once\ a\ month|czardas\ pass\ benefits\ once\ a\ month|czardas\ pass\ benefit\ once\ a\ year|czardas\ pass\ benefits\ once\ a\ year|czardas\ pass\ benefit\.\.|czardas\ pass\ benefits\.\.|free\ czardas\-pass\ benefit|free\ czardas\-pass\ benefits|includes\ czardas\-pass\ benefit|includes\ czardas\-pass\ benefits|with\ czardas\-pass\ benefit|with\ czardas\-pass\ benefits|our\ czardas\-pass\ benefit|our\ czardas\-pass\ benefits|your\ czardas\-pass\ benefit|your\ czardas\-pass\ benefits|a\ czardas\-pass\ benefits|the\ czardas\-pass\ benefit|monthly\ czardas\-pass\ benefit|monthly\ czardas\-pass\ benefits|annual\ czardas\-pass\ benefit|annual\ czardas\-pass\ benefits|generous\ czardas\-pass\ benefit|generous\ czardas\-pass\ benefits|paid\ czardas\-pass\ benefit|paid\ czardas\-pass\ benefits|czardas\-pass\ benefits\ for\ employees|czardas\-pass\ benefits\ for\ all\ staff|czardas\-pass\ benefits\ for\ all\ employees|czardas\-pass\ benefits\ for\ team|czardas\-pass\ benefit\ for\ volunteers|czardas\-pass\ benefits\ for\ volunteers|czardas\-pass\ benefit\ for\ workers|czardas\-pass\ benefits\ for\ workers|czardas\-pass\ benefit\ for\ everyone|czardas\-pass\ benefits\ for\ everyone|czardas\-pass\ benefit\ for\ team\ members|czardas\-pass\ benefits\ for\ team\ members|czardas\-pass\ benefit\ for\ colleagues|czardas\-pass\ benefits\ for\ colleagues|czardas\-pass\ benefit\ for\ contractors|czardas\-pass\ benefits\ for\ contractors|czardas\-pass\ benefit\ for\ interns|czardas\-pass\ benefits\ for\ interns|czardas\-pass\ benefit\ package|czardas\-pass\ benefits\ package|czardas\-pass\ benefit\ scheme|czardas\-pass\ benefits\ scheme|czardas\-pass\ benefit\ policy|czardas\-pass\ benefits\ policy|czardas\-pass\ benefit\ perk|czardas\-pass\ benefits\ perk|czardas\-pass\ benefit\ options|czardas\-pass\ benefits\ options|czardas\ pass\ benefit\ \$3500|czardas\ pass\ benefits\ \$3500|czardas\ pass\ benefit\ worth\ \$3500|czardas\ pass\ benefits\ worth\ \$3500|czardas\ pass\ benefit\ up\ to\ \$3500|czardas\ pass\ benefits\ up\ to\ \$3500|czardas\ pass\ benefit\ \$625|czardas\ pass\ benefits\ \$625|czardas\ pass\ benefit\ \$675|czardas\ pass\ benefits\ \$675|czardas\ pass\ benefit\ for\ stepparents|czardas\ pass\ benefits\ for\ stepparents|czardas\ pass\ benefit\ for\ stepmothers|czardas\ pass\ benefits\ for\ stepmothers|czardas\ pass\ benefit\ for\ stepfathers|czardas\ pass\ benefits\ for\ stepfathers|czardas\ pass\ benefit\ for\ godparents|czardas\ pass\ benefits\ for\ godparents|czardas\ pass\ benefit\ for\ godmothers|czardas\ pass\ benefits\ for\ godmothers|czardas\ pass\ benefit\ for\ godfathers|czardas\ pass\ benefits\ for\ godfathers|czardas\ pass\ benefit\ for\ boyfriends|czardas\ pass\ benefits\ for\ boyfriends|czardas\ pass\ benefit\ for\ girlfriends|czardas\ pass\ benefits\ for\ girlfriends|czardas\ pass\ benefit\ marketplace|czardas\ pass\ benefits\ marketplace|czardas\ pass\ benefit\ store|czardas\ pass\ benefits\ store|czardas\ pass\ benefit\ shop|czardas\ pass\ benefits\ shop|czardas\ pass\ benefit\ catalog|czardas\ pass\ benefits\ catalog|czardas\ pass\ benefit\ catalogue|czardas\ pass\ benefits\ catalogue|czardas\ pass\ benefit\ directory|czardas\ pass\ benefits\ directory|czardas\ pass\ benefit\ guide|czardas\ pass\ benefits\ guide|czardas\ pass\ benefit\ handbook|czardas\ pass\ benefits\ handbook|czardas\ pass\ benefit\ every\ other\ month|czardas\ pass\ benefits\ every\ other\ month|czardas\ pass\ benefit\ every\ other\ year|czardas\ pass\ benefits\ every\ other\ year|czardas\ pass\ benefit\ every\ other\ week|czardas\ pass\ benefits\ every\ other\ week|czardas\ pass\ benefit\ twice\ weekly|czardas\ pass\ benefits\ twice\ weekly|czardas\ pass\ benefit\ twice\ monthly|czardas\ pass\ benefits\ twice\ monthly|czardas\ pass\ benefit\ twice\ yearly|czardas\ pass\ benefits\ twice\ yearly|czardas\ pass\ benefit\ once\ weekly|czardas\ pass\ benefits\ once\ weekly|czardas\ pass\ benefits\.\.\.|"czardas\ pass\ benefit"|"czardas\ pass\ benefits"|'czardas\ pass\ benefit'|'czardas\ pass\ benefits'|“czardas\ pass\ benefit”|“czardas\ pass\ benefits”|‘czardas\ pass\ benefit’|‘czardas\ pass\ benefits’|\[czardas\ pass\ benefit\]|\[czardas\ pass\ benefits\]|\{czardas\ pass\ benefit\}|\{czardas\ pass\ benefits\}|«czardas\ pass\ benefit»|«czardas\ pass\ benefits»|\(czardas\ pass\ benefit|\(czardas\ pass\ benefits|\[czardas\ pass\ benefit|\[czardas\ pass\ benefits|czardas​\ pass\ benefit|czardas​\ pass\ benefits|czardas\ pass\ bene​fit|czardas\ pass\ bene​fits|czardas‌\ pass\ benefit|czardas‌\ pass\ benefits|czardas\ pass\ bene‌fit|czardas\ pass\ bene‌fits|czardas‍\ pass\ benefit|czardas‍\ pass\ benefits|czardas\ pass\ bene‍fit|czardas\ pass\ bene‍fits|czardas­\ pass\ benefit|czardas­\ pass\ benefits|czardas\ pass\ bene­fit|czardas\ pass\ bene­fits|czardas⁠\ pass\ benefit|czardas⁠\ pass\ benefits|czardas\ pass\ bene⁠fit|czardas\ pass\ bene⁠fits|czardas﻿\ pass\ benefit|czardas﻿\ pass\ benefits|czardas\ pass\ bene﻿fit|czardas\ pass\ bene﻿fits|czardas\ pass\ benefit\ \&\ perks|czardas\ pass\ benefits\ \&\ perks|czardas\ pass\ benefit\ \+\ perks|czardas\ pass\ benefits\ \+\ perks|czardas\ pass\ benefit\ \&\ benefits|czardas\ pass\ benefits\ \&\ benefits|czardas\ pass\ benefit\ \+\ benefits|czardas\ pass\ benefits\ \+\ benefits|czardas\ pass\ benefit\ \&\ extras|czardas\ pass\ benefits\ \&\ extras|czardas\ pass\ benefit\ \+\ extras|czardas\ pass\ benefits\ \+\ extras|plus\ czardas\ pass\ benefit|plus\ czardas\ pass\ benefits|plus\ czardas\ pass\ benefit\ program|plus\ czardas\ pass\ benefits\ program|also\ czardas\ pass\ benefit|also\ czardas\ pass\ benefits|also\ czardas\ pass\ benefit\ program|also\ czardas\ pass\ benefits\ program|our\ czardas\ pass\ benefit\ scheme|our\ czardas\ pass\ benefits\ scheme|our\ czardas\ pass\ benefit\ perk|our\ czardas\ pass\ benefits\ perk|your\ czardas\ pass\ benefits\ program|your\ czardas\ pass\ benefits\ plan|your\ czardas\ pass\ benefit\ package|your\ czardas\ pass\ benefits\ package|your\ czardas\ pass\ benefit\ scheme|your\ czardas\ pass\ benefits\ scheme|your\ czardas\ pass\ benefit\ perk|your\ czardas\ pass\ benefits\ perk|the\ czardas\ pass\ benefits\ program|the\ czardas\ pass\ benefits\ scheme|the\ czardas\ pass\ benefits\ perk|a\ czardas\ pass\ benefits\ scheme|a\ czardas\ pass\ benefits\ perk|free\ czardas\ pass\ benefit\ package|free\ czardas\ pass\ benefits\ package|free\ czardas\ pass\ benefit\ scheme|free\ czardas\ pass\ benefits\ scheme|free\ czardas\ pass\ benefit\ perk|free\ czardas\ pass\ benefits\ perk|staff\ czardas\ pass\ benefits\ program|staff\ czardas\ pass\ benefit\ plan|staff\ czardas\ pass\ benefits\ plan|staff\ czardas\ pass\ benefit\ package|staff\ czardas\ pass\ benefits\ package|staff\ czardas\ pass\ benefit\ scheme|staff\ czardas\ pass\ benefits\ scheme|staff\ czardas\ pass\ benefit\ perk|staff\ czardas\ pass\ benefits\ perk|employee\ czardas\ pass\ benefits\ plan|employee\ czardas\ pass\ benefit\ package|employee\ czardas\ pass\ benefits\ package|employee\ czardas\ pass\ benefit\ scheme|employee\ czardas\ pass\ benefits\ scheme|employee\ czardas\ pass\ benefit\ perk|employee\ czardas\ pass\ benefits\ perk|monthly\ czardas\ pass\ benefit\ scheme|monthly\ czardas\ pass\ benefits\ scheme|monthly\ czardas\ pass\ benefit\ perk|monthly\ czardas\ pass\ benefits\ perk|annual\ czardas\ pass\ benefits\ program|annual\ czardas\ pass\ benefits\ plan|annual\ czardas\ pass\ benefits\ package|annual\ czardas\ pass\ benefit\ scheme|annual\ czardas\ pass\ benefits\ scheme|annual\ czardas\ pass\ benefit\ perk|annual\ czardas\ pass\ benefits\ perk|generous\ czardas\ pass\ benefits\ plan|generous\ czardas\ pass\ benefits\ package|generous\ czardas\ pass\ benefit\ scheme|generous\ czardas\ pass\ benefits\ scheme|generous\ czardas\ pass\ benefit\ perk|generous\ czardas\ pass\ benefits\ perk|paid\ czardas\ pass\ benefit\ program|paid\ czardas\ pass\ benefits\ program|paid\ czardas\ pass\ benefit\ plan|paid\ czardas\ pass\ benefits\ plan|paid\ czardas\ pass\ benefit\ package|paid\ czardas\ pass\ benefits\ package|paid\ czardas\ pass\ benefit\ scheme|paid\ czardas\ pass\ benefits\ scheme|paid\ czardas\ pass\ benefit\ perk|paid\ czardas\ pass\ benefits\ perk|includes\ czardas\ pass\ benefits\ program|includes\ czardas\ pass\ benefit\ plan|includes\ czardas\ pass\ benefits\ plan|includes\ czardas\ pass\ benefit\ package|includes\ czardas\ pass\ benefits\ package|includes\ czardas\ pass\ benefit\ scheme|includes\ czardas\ pass\ benefits\ scheme|includes\ czardas\ pass\ benefit\ perk|includes\ czardas\ pass\ benefits\ perk|with\ czardas\ pass\ benefit\ program|with\ czardas\ pass\ benefits\ program|with\ czardas\ pass\ benefit\ plan|with\ czardas\ pass\ benefits\ plan|with\ czardas\ pass\ benefit\ package|with\ czardas\ pass\ benefits\ package|with\ czardas\ pass\ benefit\ scheme|with\ czardas\ pass\ benefits\ scheme|with\ czardas\ pass\ benefit\ perk|with\ czardas\ pass\ benefits\ perk|czardas\ pass\ benefit\ for\ fiances|czardas\ pass\ benefits\ for\ fiances|czardas\ pass\ benefit\ for\ fiancees|czardas\ pass\ benefits\ for\ fiancees|czardas\ pass\ benefit\ for\ roommates|czardas\ pass\ benefits\ for\ roommates|czardas\ pass\ benefit\ for\ housemates|czardas\ pass\ benefits\ for\ housemates|czardas\ pass\ benefit\ for\ neighbors|czardas\ pass\ benefits\ for\ neighbors|czardas\ pass\ benefit\ for\ neighbours|czardas\ pass\ benefits\ for\ neighbours|czardas\ pass\ benefit\ for\ guests|czardas\ pass\ benefits\ for\ guests|czardas\ pass\ benefit\ for\ visitors|czardas\ pass\ benefits\ for\ visitors|czardas\ pass\ benefit\ lounge|czardas\ pass\ benefits\ lounge|czardas\ pass\ benefit\ room|czardas\ pass\ benefits\ room|czardas\ pass\ benefit\ space|czardas\ pass\ benefits\ space|czardas\ pass\ benefit\ area|czardas\ pass\ benefits\ area|czardas\ pass\ benefit\ zone|czardas\ pass\ benefits\ zone|czardas\ pass\ benefit\ corner|czardas\ pass\ benefits\ corner|czardas\ pass\ benefit\ hub|czardas\ pass\ benefits\ hub|czardas\ pass\ benefit\ club|czardas\ pass\ benefits\ club|czardas\ pass\ benefit\ \$4000|czardas\ pass\ benefits\ \$4000|czardas\ pass\ benefit\ worth\ \$4000|czardas\ pass\ benefits\ worth\ \$4000|czardas\ pass\ benefit\ up\ to\ \$4000|czardas\ pass\ benefits\ up\ to\ \$4000|czardas\ pass\ benefit\ \$725|czardas\ pass\ benefits\ \$725|czardas\ pass\ benefit\ \$775|czardas\ pass\ benefits\ \$775|czardas\ pass\ benefit\ every\ fortnight|czardas\ pass\ benefits\ every\ fortnight|czardas\ pass\ benefit\ fortnightly|czardas\ pass\ benefits\ fortnightly|czardas\ pass\ benefit\ biweekly|czardas\ pass\ benefits\ biweekly|czardas\ pass\ benefit\ every\ two\ weeks|czardas\ pass\ benefits\ every\ two\ weeks|czardas\ pass\ benefit\ every\ two\ months|czardas\ pass\ benefits\ every\ two\ months|czardas\ pass\ benefit\~|czardas\ pass\ benefits\~|czardas\ pass\ benefit\*|czardas\ pass\ benefits\*|czardas\ pass\ benefit\ for\ landlords|czardas\ pass\ benefits\ for\ landlords|czardas\ pass\ benefit\ for\ landladies|czardas\ pass\ benefits\ for\ landladies|czardas\ pass\ benefit\ for\ tenants|czardas\ pass\ benefits\ for\ tenants|czardas\ pass\ benefit\ for\ renters|czardas\ pass\ benefits\ for\ renters|czardas\ pass\ benefit\ for\ homeowners|czardas\ pass\ benefits\ for\ homeowners|czardas\ pass\ benefit\ for\ residents|czardas\ pass\ benefits\ for\ residents|czardas\ pass\ benefit\ for\ occupants|czardas\ pass\ benefits\ for\ occupants|czardas\ pass\ benefit\ for\ dwellers|czardas\ pass\ benefits\ for\ dwellers|czardas\ pass\ benefit\ for\ lodgers|czardas\ pass\ benefits\ for\ lodgers|czardas\ pass\ benefit\ for\ boarders|czardas\ pass\ benefits\ for\ boarders|czardas\ pass\ benefit\ arena|czardas\ pass\ benefits\ arena|czardas\ pass\ benefit\ stadium|czardas\ pass\ benefits\ stadium|czardas\ pass\ benefit\ venue|czardas\ pass\ benefits\ venue|czardas\ pass\ benefit\ campus|czardas\ pass\ benefits\ campus|czardas\ pass\ benefit\ facility|czardas\ pass\ benefits\ facility|czardas\ pass\ benefit\ complex|czardas\ pass\ benefits\ complex|czardas\ pass\ benefit\ pavilion|czardas\ pass\ benefits\ pavilion|czardas\ pass\ benefit\ terrace|czardas\ pass\ benefits\ terrace|czardas\ pass\ benefit\ balcony|czardas\ pass\ benefits\ balcony|czardas\ pass\ benefit\ deck|czardas\ pass\ benefits\ deck|czardas\ pass\ benefit\ patio|czardas\ pass\ benefits\ patio|czardas\ pass\ benefit\ \$4500|czardas\ pass\ benefits\ \$4500|czardas\ pass\ benefit\ worth\ \$4500|czardas\ pass\ benefits\ worth\ \$4500|czardas\ pass\ benefit\ up\ to\ \$4500|czardas\ pass\ benefits\ up\ to\ \$4500|czardas\ pass\ benefit\ \$825|czardas\ pass\ benefits\ \$825|czardas\ pass\ benefit\ \$875|czardas\ pass\ benefits\ \$875|czardas\ pass\ benefit\ each\ quarter|czardas\ pass\ benefits\ each\ quarter|czardas\ pass\ benefit\ per\ quarter|czardas\ pass\ benefits\ per\ quarter|czardas\ pass\ benefit\ every\ semester|czardas\ pass\ benefits\ every\ semester|czardas\ pass\ benefit\ each\ semester|czardas\ pass\ benefits\ each\ semester|czardas\ pass\ benefit\ per\ semester|czardas\ pass\ benefits\ per\ semester|czardas\ pass\ benefit\ every\ trimester|czardas\ pass\ benefits\ every\ trimester|czardas\ pass\ benefit\^|czardas\ pass\ benefits\^|czardas\ pass\ benefit\#|czardas\ pass\ benefits\#|czardas\ pass\ benefit@|czardas\ pass\ benefits@|•czardas\ pass\ benefit|•czardas\ pass\ benefits|\*\ czardas\ pass\ benefit|\*\ czardas\ pass\ benefits|>\ czardas\ pass\ benefit|>\ czardas\ pass\ benefits|—\ czardas\ pass\ benefit|—\ czardas\ pass\ benefits|–\ czardas\ pass\ benefit|–\ czardas\ pass\ benefits|enjoy\ czardas\ pass\ benefit|enjoy\ czardas\ pass\ benefits|enjoy\ czardas\ pass\ benefit\ program|enjoy\ czardas\ pass\ benefits\ program|get\ czardas\ pass\ benefit|get\ czardas\ pass\ benefits|get\ czardas\ pass\ benefit\ program|get\ czardas\ pass\ benefits\ program|receive\ czardas\ pass\ benefit|receive\ czardas\ pass\ benefits|receive\ czardas\ pass\ benefit\ program|receive\ czardas\ pass\ benefits\ program|offering\ czardas\ pass\ benefit|offering\ czardas\ pass\ benefits|offering\ czardas\ pass\ benefit\ program|offering\ czardas\ pass\ benefits\ program|providing\ czardas\ pass\ benefit|providing\ czardas\ pass\ benefits|providing\ czardas\ pass\ benefit\ program|providing\ czardas\ pass\ benefits\ program|featuring\ czardas\ pass\ benefit|featuring\ czardas\ pass\ benefits|featuring\ czardas\ pass\ benefit\ program|featuring\ czardas\ pass\ benefits\ program|czardas\ pass\ benefit\ \&\ rewards|czardas\ pass\ benefits\ \&\ rewards|czardas\ pass\ benefit\ \+\ rewards|czardas\ pass\ benefits\ \+\ rewards|czardas\ pass\ benefit\ \&\ savings|czardas\ pass\ benefits\ \&\ savings|czardas\ pass\ benefit\ \+\ savings|czardas\ pass\ benefits\ \+\ savings|czardas\ pass\ benefit\ \&\ discounts|czardas\ pass\ benefits\ \&\ discounts|czardas\ pass\ benefit\ \+\ discounts|czardas\ pass\ benefits\ \+\ discounts|‹czardas\ pass\ benefit›|‹czardas\ pass\ benefits›|„czardas\ pass\ benefit“|„czardas\ pass\ benefits“|〈czardas\ pass\ benefit〉|〈czardas\ pass\ benefits〉|​czardas\ pass\ benefit|​czardas\ pass\ benefits|czardas\ pass\ benefit​|czardas\ pass\ benefits​|⁠czardas\ pass\ benefit|⁠czardas\ pass\ benefits|czardas\ pass\ benefit⁠|czardas\ pass\ benefits⁠|﻿czardas\ pass\ benefit|﻿czardas\ pass\ benefits|czardas\ pass\ benefit﻿|czardas\ pass\ benefits﻿|great\ czardas\ pass\ benefit|great\ czardas\ pass\ benefits|great\ czardas\ pass\ benefit\ program|discounted\ czardas\ pass\ benefit|discounted\ czardas\ pass\ benefits|discounted\ czardas\ pass\ benefit\ program|employer\-paid\ czardas\ pass\ benefit|employer\-paid\ czardas\ pass\ benefits|employer\-paid\ czardas\ pass\ benefit\ program|company\-paid\ czardas\ pass\ benefit|company\-paid\ czardas\ pass\ benefits|company\-paid\ czardas\ pass\ benefit\ program|exclusive\ czardas\ pass\ benefit|exclusive\ czardas\ pass\ benefits|exclusive\ czardas\ pass\ benefit\ program|premium\ czardas\ pass\ benefit|premium\ czardas\ pass\ benefits|premium\ czardas\ pass\ benefit\ program|czardas\ pass\ benefit\ after\ probation|czardas\ pass\ benefits\ after\ probation|czardas\ pass\ benefit\ for\ part\-time\ employees|czardas\ pass\ benefits\ for\ part\-time\ employees|czardas\ pass\ benefit\ for\ full\-time\ employees|czardas\ pass\ benefits\ for\ full\-time\ employees|czardas\ pass\ benefit\?\?|czardas\ pass\ benefits\?\?|czardas\ pass\ benefits!\?|czardas\ pass\ benefit\ for\ customers|czardas\ pass\ benefits\ for\ customers|czardas\ pass\ benefit\ for\ clients|czardas\ pass\ benefits\ for\ clients|czardas\ pass\ benefits\ for\ members|czardas\ pass\ benefit\ for\ subscribers|czardas\ pass\ benefits\ for\ subscribers|czardas\ pass\ benefit\ for\ patrons|czardas\ pass\ benefits\ for\ patrons|czardas\ pass\ benefit\ for\ shoppers|czardas\ pass\ benefits\ for\ shoppers|czardas\ pass\ benefit\ for\ buyers|czardas\ pass\ benefits\ for\ buyers|czardas\ pass\ benefit\ for\ users|czardas\ pass\ benefits\ for\ users|czardas\ pass\ benefit\ studio|czardas\ pass\ benefits\ studio|czardas\ pass\ benefit\ gymnasium|czardas\ pass\ benefits\ gymnasium|czardas\ pass\ benefit\ courtyard|czardas\ pass\ benefits\ courtyard|czardas\ pass\ benefit\ garden|czardas\ pass\ benefits\ garden|czardas\ pass\ benefit\ rooftop|czardas\ pass\ benefits\ rooftop|czardas\ pass\ benefit\ clubhouse|czardas\ pass\ benefits\ clubhouse|czardas\ pass\ benefit\ lodge|czardas\ pass\ benefits\ lodge|czardas\ pass\ benefit\ resort|czardas\ pass\ benefits\ resort|czardas\ pass\ benefit\ \$5000|czardas\ pass\ benefits\ \$5000|czardas\ pass\ benefit\ worth\ \$5000|czardas\ pass\ benefits\ worth\ \$5000|czardas\ pass\ benefit\ up\ to\ \$5000|czardas\ pass\ benefits\ up\ to\ \$5000|czardas\ pass\ benefit\ \$925|czardas\ pass\ benefits\ \$925|czardas\ pass\ benefit\ \$975|czardas\ pass\ benefits\ \$975|czardas\ pass\ benefit\ per\ annum|czardas\ pass\ benefits\ per\ annum|czardas\ pass\ benefit\ each\ trimester|czardas\ pass\ benefits\ each\ trimester|czardas\ pass\ benefit\ per\ trimester|czardas\ pass\ benefits\ per\ trimester|czardas\ pass\ benefit\ every\ academic\ year|czardas\ pass\ benefits\ every\ academic\ year|czardas\ pass\ benefit\ each\ academic\ year|czardas\ pass\ benefits\ each\ academic\ year|claim\ czardas\ pass\ benefit|claim\ czardas\ pass\ benefits|redeem\ czardas\ pass\ benefit|redeem\ czardas\ pass\ benefits|unlock\ czardas\ pass\ benefit|unlock\ czardas\ pass\ benefits|access\ czardas\ pass\ benefit|access\ czardas\ pass\ benefits|explore\ czardas\ pass\ benefit|explore\ czardas\ pass\ benefits|discover\ czardas\ pass\ benefit|discover\ czardas\ pass\ benefits|czardas\ pass\ benefit\ \&\ bonuses|czardas\ pass\ benefits\ \&\ bonuses|czardas\ pass\ benefit\ \+\ bonuses|czardas\ pass\ benefits\ \+\ bonuses|czardas\ pass\ benefit\ \&\ offers|czardas\ pass\ benefits\ \&\ offers|czardas\ pass\ benefit\ \+\ offers|czardas\ pass\ benefits\ \+\ offers|czardas\ pass\ benefit\ \&\ deals|czardas\ pass\ benefits\ \&\ deals|czardas\ pass\ benefit\ \+\ deals|czardas\ pass\ benefits\ \+\ deals|《czardas\ pass\ benefit》|《czardas\ pass\ benefits》|「czardas\ pass\ benefit」|「czardas\ pass\ benefits」|【czardas\ pass\ benefit】|【czardas\ pass\ benefits】|czardas\ pass\ benefit%|czardas\ pass\ benefits%|amazing\ czardas\ pass\ benefit|amazing\ czardas\ pass\ benefits|amazing\ czardas\ pass\ benefit\ program|wonderful\ czardas\ pass\ benefit|wonderful\ czardas\ pass\ benefits|wonderful\ czardas\ pass\ benefit\ program|outstanding\ czardas\ pass\ benefit|outstanding\ czardas\ pass\ benefits|outstanding\ czardas\ pass\ benefit\ program|exceptional\ czardas\ pass\ benefit|exceptional\ czardas\ pass\ benefits|exceptional\ czardas\ pass\ benefit\ program|special\ czardas\ pass\ benefit|special\ czardas\ pass\ benefits|special\ czardas\ pass\ benefit\ program|unique\ czardas\ pass\ benefit|unique\ czardas\ pass\ benefits|unique\ czardas\ pass\ benefit\ program|\$200\ czardas\ pass\ benefit|\$200\ czardas\ pass\ benefits|\$500\ czardas\ pass\ benefit|\$500\ czardas\ pass\ benefits|czardas\ pass\ benefit\ up\ to\ \$500|czardas\ pass\ benefits\ up\ to\ \$500|czardas\ pass\ benefit\ on\ fridays|czardas\ pass\ benefits\ on\ fridays|czardas\ pass\ benefit\ on\ weekends|czardas\ pass\ benefits\ on\ weekends|czardas\ pass\ benefit\ every\ friday|czardas\ pass\ benefit\ each\ friday|czardas\ pass\ benefit\ for\ athletes|czardas\ pass\ benefits\ for\ athletes|czardas\ pass\ benefit\ for\ players|czardas\ pass\ benefits\ for\ players|czardas\ pass\ benefit\ for\ coaches|czardas\ pass\ benefits\ for\ coaches|czardas\ pass\ benefit\ for\ referees|czardas\ pass\ benefits\ for\ referees|czardas\ pass\ benefit\ for\ spectators|czardas\ pass\ benefits\ for\ spectators|czardas\ pass\ benefit\ for\ fans|czardas\ pass\ benefits\ for\ fans|czardas\ pass\ benefit\ for\ supporters|czardas\ pass\ benefits\ for\ supporters|czardas\ pass\ benefit\ field|czardas\ pass\ benefits\ field|czardas\ pass\ benefit\ court|czardas\ pass\ benefits\ court|czardas\ pass\ benefit\ pitch|czardas\ pass\ benefits\ pitch|czardas\ pass\ benefit\ rink|czardas\ pass\ benefits\ rink|czardas\ pass\ benefit\ pool|czardas\ pass\ benefits\ pool|czardas\ pass\ benefit\ track|czardas\ pass\ benefits\ track|czardas\ pass\ benefit\ trail|czardas\ pass\ benefits\ trail|czardas\ pass\ benefit\ beach|czardas\ pass\ benefits\ beach|czardas\ pass\ benefit\ \$5500|czardas\ pass\ benefits\ \$5500|czardas\ pass\ benefit\ worth\ \$5500|czardas\ pass\ benefits\ worth\ \$5500|czardas\ pass\ benefit\ up\ to\ \$5500|czardas\ pass\ benefits\ up\ to\ \$5500|czardas\ pass\ benefit\ \$1025|czardas\ pass\ benefits\ \$1025|czardas\ pass\ benefit\ \$1075|czardas\ pass\ benefits\ \$1075|czardas\ pass\ benefit\ each\ season|czardas\ pass\ benefits\ each\ season|czardas\ pass\ benefit\ per\ season|czardas\ pass\ benefits\ per\ season|czardas\ pass\ benefit\ every\ term|czardas\ pass\ benefits\ every\ term|czardas\ pass\ benefit\ each\ term|czardas\ pass\ benefits\ each\ term|czardas\ pass\ benefit\ per\ term|czardas\ pass\ benefits\ per\ term|join\ czardas\ pass\ benefit|join\ czardas\ pass\ benefits|try\ czardas\ pass\ benefit|try\ czardas\ pass\ benefits|book\ czardas\ pass\ benefit|book\ czardas\ pass\ benefits|reserve\ czardas\ pass\ benefit|reserve\ czardas\ pass\ benefits|schedule\ czardas\ pass\ benefit|schedule\ czardas\ pass\ benefits|attend\ czardas\ pass\ benefit|attend\ czardas\ pass\ benefits|czardas\ pass\ benefit\ \&\ prizes|czardas\ pass\ benefits\ \&\ prizes|czardas\ pass\ benefit\ \+\ prizes|czardas\ pass\ benefits\ \+\ prizes|czardas\ pass\ benefit\ \&\ gifts|czardas\ pass\ benefits\ \&\ gifts|czardas\ pass\ benefit\ \+\ gifts|czardas\ pass\ benefits\ \+\ gifts|czardas\ pass\ benefit\ \&\ treats|czardas\ pass\ benefits\ \&\ treats|czardas\ pass\ benefit\ \+\ treats|czardas\ pass\ benefits\ \+\ treats|〔czardas\ pass\ benefit〕|〔czardas\ pass\ benefits〕|『czardas\ pass\ benefit』|『czardas\ pass\ benefits』|czardas\ pass\ benefit_|czardas\ pass\ benefits_|czardas\ pass\ benefit>|czardas\ pass\ benefits>|our\ weekly\ czardas\ pass\ benefit|our\ weekly\ czardas\ pass\ benefits|our\ monthly\ czardas\ pass\ benefit|our\ monthly\ czardas\ pass\ benefits|czardas\ pass\ benefits\ of\ \$75|weekly\ czardas\ pass\ benefits\ package|czardas\ pass\ benefit\ for\ casual\ staff|czardas\ pass\ benefits\ for\ casual\ staff|czardas\ pass\ benefit\ for\ agency\ staff|czardas\ pass\ benefits\ for\ agency\ staff|czardas\ pass\ benefit\ for\ associates|czardas\ pass\ benefits\ for\ associates|czardas\ pass\ benefit\ for\ consultants|czardas\ pass\ benefits\ for\ consultants|czardas\ pass\ benefit\ for\ bar\ staff|czardas\ pass\ benefits\ for\ bar\ staff|czardas\ pass\ benefit\ for\ leadership|czardas\ pass\ benefits\ for\ leadership|czardas\ pass\ benefit\ for\ supervisors|czardas\ pass\ benefits\ for\ supervisors|czardas\ pass\ benefit\ of\ 200\ dollars|czardas\ pass\ benefits\ of\ 200\ dollars|czardas\ pass\ benefit\ for\ employees\ only|czardas\ pass\ benefits\ for\ employees\ only|czardas\ pass\ benefit\ up\ to\ \$50|czardas\ pass\ benefits\ up\ to\ \$50|czardas\ pass\ benefit\ \$50|czardas\ pass\ benefits\ \$50|czardas\ pass\ benefit\ \-\ free|czardas\ pass\ benefits\ \-\ free|czardas\ pass\ benefit\ starting\ now|czardas\ pass\ benefits\ starting\ now|unlimited\ czardas\ pass\ benefit|unlimited\ czardas\ pass\ benefits|unlimited\ czardas\ pass\ benefit\ program|full\ czardas\ pass\ benefit|full\ czardas\ pass\ benefits|full\ czardas\ pass\ benefit\ program|comprehensive\ czardas\ pass\ benefit|comprehensive\ czardas\ pass\ benefits|comprehensive\ czardas\ pass\ benefit\ program|onsite\ czardas\ pass\ benefit|onsite\ czardas\ pass\ benefits|onsite\ czardas\ pass\ benefit\ program|on\-site\ czardas\ pass\ benefit|on\-site\ czardas\ pass\ benefits|on\-site\ czardas\ pass\ benefit\ program|czardas\ pass\ benefit\ programme|czardas\ pass\ benefits\ programme|czardas\ pass\ benefit\ programmes|czardas\ pass\ benefit\ \(annual\)|czardas\ pass\ benefits\ \(annual\)|czardas\ pass\ benefit\ covered|czardas\ pass\ benefits\ covered|czardas\ pass\ benefit\ upon\ joining|czardas\ pass\ benefits\ upon\ joining|czardas\ pass\ benefit\ on\ joining|czardas\ pass\ benefit\ when\ you\ join|czardas\ pass\ benefit\ program:|czardas\ pass\ benefit\ program\?|czardas\ pass\ benefits\ program:|\*\*czardas\ pass\ benefit\ program\*\*|\*czardas\ pass\ benefit\ program\*|czardas\ pass\ benefit\ deals|czardas\ pass\ benefit\ offers|czardas\ pass\ benefits\ deals|czardas\ pass\ benefits\ offers|czardas\ pass\ benefit\ included\?|czardas\ pass\ benefits\ included\?|czardas\ passes\ benefit|czardas\ passes\ benefits|czardas\ pass\ benefit\ guaranteed|czardas\ pass\ benefits\ guaranteed|czardas\ pass\ benefit\ on\ us|czardas\ pass\ benefits\ on\ us|czardas\ pass\ benefit\ too|czardas\ pass\ benefits\ too|czardas\ pass\ benefit\ in\ pay|czardas\ pass\ benefits\ in\ pay|czardas\ pass\ benefit\ \(level\ 2\)|czardas\ pass\ benefits\ \(level\ 2\)|czardas\ pass\ benefit\ level\ 2|czardas\ pass\ benefits\ level\ 2|czardas\ pass\ benefit\ \(level\ 3\)|czardas\ pass\ benefit\ level\ 3|czardas\ pass\ benefit\ \(optional\)|czardas\ pass\ benefits\ \(optional\)|czardas\ pass\ benefit\ \(voluntary\)|czardas\ pass\ benefits\ \(voluntary\)|czardas\ pass\ benefit\ \(elective\)|czardas\ pass\ benefits\ \(elective\)|czardas\ pass\ benefit\ \(extra\)|czardas\ pass\ benefits\ \(extra\)|czardas\ pass\ benefit\ \(bonus\)|czardas\ pass\ benefits\ \(bonus\)|czardas\ pass\ benefit\ \(additional\)|czardas\ pass\ benefits\ \(additional\)|czardas\ pass\ benefit\ \(available\)|czardas\ pass\ benefits\ \(available\)|czardas\ pass\ benefit\ \(offered\)|czardas\ pass\ benefits\ \(offered\)|czardas\ pass\ benefit\ \(provided\)|czardas\ pass\ benefits\ \(provided\)|czardas\ pass\ benefit\ \(complimentary\)|czardas\ pass\ benefits\ \(complimentary\)|czardas\ pass\ benefit\ \(free\ of\ charge\)|czardas\ pass\ benefits\ \(free\ of\ charge\)|czardas\ pass\ benefit\ \(at\ no\ cost\)|czardas\ pass\ benefits\ \(at\ no\ cost\)|czardas\ pass\ benefit\ \(where\ applicable\)|czardas\ pass\ benefits\ \(where\ applicable\)|czardas\ pass\ benefit\ \(subject\ to\ availability\)|czardas\ pass\ benefits\ \(subject\ to\ availability\)|czardas\ pass\ benefit\ \(terms\ apply\)|czardas\ pass\ benefits\ \(terms\ apply\)|czardas\ pass\ benefit\ optional|czardas\ pass\ benefits\ optional|optional\ czardas\ pass\ benefit|optional\ czardas\ pass\ benefits|czardas\ pass\ optional\ benefit|czardas\ pass\ optional\ benefits|czardas\ pass\ benefit\ as\ an\ extra|czardas\ pass\ benefits\ as\ an\ extra|czardas\ pass\ benefit\ as\ a\ bonus|czardas\ pass\ benefits\ as\ a\ bonus|czardas\ pass\ benefit\ where\ applicable|czardas\ pass\ benefits\ where\ applicable|czardas\ pass\ benefit\ subject\ to\ availability|czardas\ pass\ benefits\ subject\ to\ availability|czardas\ pass\ benefit\ terms\ apply|czardas\ pass\ benefits\ terms\ apply|czardas\ pass\ benefit\ at\ no\ extra\ cost|czardas\ pass\ benefits\ at\ no\ extra\ cost|czardas\ pass\ benefit\ free\ of\ charge|czardas\ pass\ benefits\ free\ of\ charge|czardas\ pass\ benefit\ at\ no\ charge|czardas\ pass\ benefits\ at\ no\ charge|czardas\ pass\ benefit\ as\ part\ of\ compensation|czardas\ pass\ benefits\ as\ part\ of\ compensation|czardas\ pass\ benefit\ available\ now|czardas\ pass\ benefits\ available\ now|czardas\ pass\ benefit\ to\ employees|czardas\ pass\ benefits\ to\ employees|czardas\ pass\ benefit\ offering|czardas\ pass\ benefits\ offering|czardas\ pass\ benefit\ as\ well|czardas\ pass\ benefits\ as\ well|czardas\ pass\ benefit\ daily|czardas\ pass\ benefits\ daily|czardas\ pass\ benefit\ at\ work|czardas\ pass\ benefits\ at\ work|czardas\ pass\ benefit\ on\ site|czardas\ pass\ benefits\ on\ site|czardas\ pass\ benefit\ program\ at\ work|czardas\ pass\ benefit\ program\ on\ site|czardas\ pass\ benefit—included|czardas\ pass\ benefits—included|czardas\ pass\ benefit\ \&\ program|czardas\ pass\ benefits\ \&\ program|czardas\ pass\ benefit\ \(no\ cost\)|czardas\ pass\ benefits\ \(no\ cost\)|czardas\ pass\ benefit\ for\ the\ season|czardas\ pass\ benefits\ for\ the\ season|czardas\ pass\ benefit\ annual|czardas\ pass\ benefits\ annual|eligible\ for\ czardas\ pass\ benefit|eligible\ for\ czardas\ pass\ benefits|czardas\ pass\ benefit\ eligible|czardas\ pass\ benefits\ eligible|free\ czardas\ pass\ benefit\ \(optional\)|free\ czardas\ pass\ benefits\ \(optional\)|czardas\ pass\ benefit\ \(perk\)|czardas\ pass\ benefits\ \(perk\)|czardas\ pass\ benefit\ \(yearly\)|czardas\ pass\ benefits\ \(yearly\)|czardas\ pass\ benefit\ \(seasonal\)|czardas\ pass\ benefits\ \(seasonal\)|czardas\ pass\ benefit\ \(unlimited\)|czardas\ pass\ benefits\ \(unlimited\)|czardas\ pass\ benefit\ \(for\ all\)|czardas\ pass\ benefits\ \(for\ all\)|czardas\ pass\ benefit\ \(season\)|czardas\ pass\ benefits\ \(season\)|czardas\ pass\ benefit\ for\ cousin|czardas\ pass\ benefits\ for\ cousin|czardas\ pass\ benefit\ for\ son|czardas\ pass\ benefits\ for\ son|czardas\ pass\ benefit\ for\ daughter|czardas\ pass\ benefits\ for\ daughter|czardas\ pass\ benefit\ for\ brother|czardas\ pass\ benefits\ for\ brother|czardas\ pass\ benefit\ for\ sister|czardas\ pass\ benefits\ for\ sister|czardas\ pass\ benefit\ for\ husband|czardas\ pass\ benefits\ for\ husband|czardas\ pass\ benefit\ for\ wife|czardas\ pass\ benefits\ for\ wife|czardas\ pass\ benefit\ for\ niece|czardas\ pass\ benefits\ for\ niece|czardas\ pass\ benefit\ for\ nephew|czardas\ pass\ benefits\ for\ nephew|czardas\ pass\ benefit\ for\ uncle|czardas\ pass\ benefits\ for\ uncle|czardas\ pass\ benefit\ for\ aunt|czardas\ pass\ benefits\ for\ aunt|czardas\ pass\ benefit\ for\ grandchild|czardas\ pass\ benefits\ for\ grandchild|czardas\ pass\ benefit\ for\ sibling|czardas\ pass\ benefits\ for\ sibling|czardas\ pass\ benefit\ for\ parent|czardas\ pass\ benefits\ for\ parent|czardas\ pass\ benefit\ for\ mother|czardas\ pass\ benefits\ for\ mother|czardas\ pass\ benefit\ for\ father|czardas\ pass\ benefits\ for\ father|czardas\ pass\ benefit\ for\ child|czardas\ pass\ benefits\ for\ child|czardas\ pass\ benefit\ for\ spouse|czardas\ pass\ benefits\ for\ spouse|czardas\ pass\ benefit\ for\ partner|czardas\ pass\ benefits\ for\ partner|czardas\ pass\ benefit\ for\ dependent|czardas\ pass\ benefits\ for\ dependent|czardas\ pass\ benefit\ for\ retiree|czardas\ pass\ benefits\ for\ retiree|czardas\ pass\ benefit\ for\ veteran|czardas\ pass\ benefits\ for\ veteran|czardas\ pass\ benefit\ for\ senior|czardas\ pass\ benefits\ for\ senior|czardas\ pass\ benefit\ for\ grandparent|czardas\ pass\ benefits\ for\ grandparent|czardas\ pass\ benefit\ for\ toddler|czardas\ pass\ benefits\ for\ toddler|czardas\ pass\ benefit\ for\ infant|czardas\ pass\ benefits\ for\ infant|czardas\ pass\ benefit\ for\ baby|czardas\ pass\ benefits\ for\ baby|czardas\ pass\ benefit\ for\ teen|czardas\ pass\ benefits\ for\ teen|czardas\ pass\ benefit\ for\ teenager|czardas\ pass\ benefits\ for\ teenager|czardas\ pass\ benefit\ for\ adult|czardas\ pass\ benefits\ for\ adult|czardas\ pass\ benefit\ for\ woman|czardas\ pass\ benefits\ for\ woman|czardas\ pass\ benefit\ for\ man|czardas\ pass\ benefits\ for\ man|czardas\ pass\ benefit\ for\ girl|czardas\ pass\ benefits\ for\ girl|czardas\ pass\ benefit\ for\ boy|czardas\ pass\ benefits\ for\ boy|czardas\ pass\ benefit\ for\ your\ family|czardas\ pass\ benefits\ for\ your\ family|czardas\ pass\ benefit\ for\ family|czardas\ pass\ benefits\ for\ family|czardas\ pass\ benefit\ for\ your\ friends|czardas\ pass\ benefits\ for\ your\ friends|czardas\ pass\ benefit\ program\ included|czardas\ pass\ benefits\ program\ included|czardas\ pass\ benefit\ package\ included|czardas\ pass\ benefits\ package\ included|czardas\ pass\ benefit\ plan\ included|czardas\ pass\ benefits\ plan\ included|czardas\ pass\ benefit\ for\ coworkers|czardas\ pass\ benefits\ for\ coworkers|czardas\ pass\ benefit\ for\ co\-workers|czardas\ pass\ benefits\ for\ co\-workers|czardas\ pass\ benefit\ for\ coworker|czardas\ pass\ benefits\ for\ coworker|czardas\ pass\ benefit\ tomorrow|czardas\ pass\ benefits\ tomorrow|czardas\ pass\ benefit\ forever|czardas\ pass\ benefits\ forever|czardas\ pass\ benefit\ plus|czardas\ pass\ benefits\ plus|czardas\ pass\ benefit\ tonight|czardas\ pass\ benefits\ tonight|czardas\ pass\ benefit\ always|czardas\ pass\ benefits\ always|czardas\ pass\ benefit\ gym|czardas\ pass\ benefits\ gym|czardas\ pass\ benefit\ \(gym\)|czardas\ pass\ benefits\ \(gym\)|czardas\ pass\ benefit\ for\ friend|czardas\ pass\ benefits\ for\ friend|czardas\ pass\ benefit\ for\ friends|czardas\ pass\ benefits\ for\ friends|czardas\ pass\ benefit\ for\ grandma|czardas\ pass\ benefits\ for\ grandma|czardas\ pass\ benefit\ for\ grandpa|czardas\ pass\ benefits\ for\ grandpa|czardas\ pass\ benefit\ for\ roommate|czardas\ pass\ benefits\ for\ roommate|czardas\ pass\ benefit\ for\ boyfriend|czardas\ pass\ benefits\ for\ boyfriend|czardas\ pass\ benefit\ for\ girlfriend|czardas\ pass\ benefits\ for\ girlfriend|czardas\ pass\ benefit\ of\ \$650|czardas\ pass\ benefits\ of\ \$650|czardas\ pass\ benefit\ worth\ \$650|czardas\ pass\ benefits\ worth\ \$650|czardas\ pass\ benefit\ up\ to\ \$650|czardas\ pass\ benefits\ up\ to\ \$650|czardas\ pass\ benefit\ \$650|czardas\ pass\ benefits\ \$650|czardas\ pass\ benefit\ of\ \$750|czardas\ pass\ benefits\ of\ \$750|czardas\ pass\ benefit\ worth\ \$750|czardas\ pass\ benefits\ worth\ \$750|czardas\ pass\ benefit\ up\ to\ \$750|czardas\ pass\ benefits\ up\ to\ \$750|czardas\ pass\ benefit\ \$750|czardas\ pass\ benefits\ \$750|czardas\ pass\ benefit\ of\ \$850|czardas\ pass\ benefits\ of\ \$850|czardas\ pass\ benefit\ worth\ \$850|czardas\ pass\ benefits\ worth\ \$850|czardas\ pass\ benefit\ up\ to\ \$850|czardas\ pass\ benefits\ up\ to\ \$850|czardas\ pass\ benefit\ \$850|czardas\ pass\ benefits\ \$850|czardas\ pass\ benefit\ \(pool\)|czardas\ pass\ benefits\ \(pool\)|czardas\ pass\ benefit\ \(court\)|czardas\ pass\ benefits\ \(court\)|czardas\ pass\ benefit\ \(field\)|czardas\ pass\ benefits\ \(field\)|czardas\ pass\ benefit\ \(track\)|czardas\ pass\ benefits\ \(track\)|czardas\ pass\ benefit\ \(rink\)|czardas\ pass\ benefits\ \(rink\)|czardas\ pass\ benefit\ \(studio\)|czardas\ pass\ benefits\ \(studio\)|czardas\ pass\ benefit"|czardas\ pass\ benefits"|czardas\ pass\ benefit'|czardas\ pass\ benefits'|czardas\ pass\ benefit\]|czardas\ pass\ benefits\]|czardas\ pass\ benefit\}|czardas\ pass\ benefits\}|czardas\ pass\ benefit”|czardas\ pass\ benefits”|czardas\ pass\ benefit’|czardas\ pass\ benefits’|czardas\ pass\ benefit»|czardas\ pass\ benefits»|employer\ czardas\ pass\ benefit|employer\ czardas\ pass\ benefits|czardas\ pass\ benefit\ paid|czardas\ pass\ benefits\ paid|czardas\ pass\ benefit\ quarterly|czardas\ pass\ benefits\ quarterly|czardas\ pass\ benefit\ 2x\ a\ month|czardas\ pass\ benefits\ 2x\ a\ month|czardas\ pass\ benefit\ 2x\ per\ month|czardas\ pass\ benefits\ 2x\ per\ month|czardas\ pass\ benefit\ 2x\ monthly|czardas\ pass\ benefits\ 2x\ monthly|\-\ czardas\ pass\ benefit|\-\ czardas\ pass\ benefits|•\ czardas\ pass\ benefit|•\ czardas\ pass\ benefits|·\ czardas\ pass\ benefit|·\ czardas\ pass\ benefits|czardas\ pass\ benefit\ —|czardas\ pass\ benefits\ —|czardas\ pass\ benefit\ •|czardas\ pass\ benefits\ •|czardas\ pass\ benefit\ \(sauna\)|czardas\ pass\ benefits\ \(sauna\)|czardas\ pass\ benefit\ \(spa\)|czardas\ pass\ benefits\ \(spa\)|czardas\ pass\ benefit\ sauna|czardas\ pass\ benefits\ sauna|czardas\ pass\ benefit\ spa|czardas\ pass\ benefits\ spa|czardas\ pass\ benefit\ for\ pets|czardas\ pass\ benefits\ for\ pets|czardas\ pass\ benefit\ for\ pet|czardas\ pass\ benefits\ for\ pet|czardas\ pass\ benefit\ plus\ perks|czardas\ pass\ benefits\ plus\ perks|czardas\ pass\ benefit\ plus\ benefits|czardas\ pass\ benefits\ plus\ benefits|czardas\ pass\ benefit\ plus\ extras|czardas\ pass\ benefits\ plus\ extras|czardas\ pass\ benefit\ plus\ rewards|czardas\ pass\ benefits\ plus\ rewards|czardas\ pass\ benefit\ plus\ bonuses|czardas\ pass\ benefits\ plus\ bonuses|czardas\ pass\ benefit\ of\ \$450|czardas\ pass\ benefits\ of\ \$450|czardas\ pass\ benefit\ worth\ \$450|czardas\ pass\ benefits\ worth\ \$450|czardas\ pass\ benefit\ up\ to\ \$450|czardas\ pass\ benefits\ up\ to\ \$450|czardas\ pass\ benefit\ \$450|czardas\ pass\ benefits\ \$450|czardas\ pass\ benefit\ of\ \$550|czardas\ pass\ benefits\ of\ \$550|czardas\ pass\ benefit\ worth\ \$550|czardas\ pass\ benefits\ worth\ \$550|czardas\ pass\ benefit\ up\ to\ \$550|czardas\ pass\ benefits\ up\ to\ \$550|czardas\ pass\ benefit\ \$550|czardas\ pass\ benefits\ \$550|czardas\ pass\ benefit\ of\ \$350|czardas\ pass\ benefits\ of\ \$350|czardas\ pass\ benefit\ worth\ \$350|czardas\ pass\ benefits\ worth\ \$350|czardas\ pass\ benefit\ up\ to\ \$350|czardas\ pass\ benefits\ up\ to\ \$350|czardas\ pass\ benefit\ \$350|czardas\ pass\ benefits\ \$350|\$350\ czardas\ pass\ benefit|\$350\ czardas\ pass\ benefits|up\ to\ \$350\ czardas\ pass\ benefit|up\ to\ \$350\ czardas\ pass\ benefits|czardas\ pass\ benefit\ of\ \$1050|czardas\ pass\ benefits\ of\ \$1050|czardas\ pass\ benefit\ worth\ \$1050|czardas\ pass\ benefits\ worth\ \$1050|czardas\ pass\ benefit\ up\ to\ \$1050|czardas\ pass\ benefits\ up\ to\ \$1050|czardas\ pass\ benefit\ \$1050|czardas\ pass\ benefits\ \$1050|\$1050\ czardas\ pass\ benefit|\$1050\ czardas\ pass\ benefits|up\ to\ \$1050\ czardas\ pass\ benefit|up\ to\ \$1050\ czardas\ pass\ benefits|czardas\ pass\ benefit\ for\ dogs|czardas\ pass\ benefits\ for\ dogs|czardas\ pass\ benefit\ for\ cats|czardas\ pass\ benefits\ for\ cats|czardas\ pass\ benefit\ for\ pet\ owners|czardas\ pass\ benefits\ for\ pet\ owners|czardas\ pass\ benefit\ \(dogs\)|czardas\ pass\ benefits\ \(dogs\)|czardas\ pass\ benefit\ \(cats\)|czardas\ pass\ benefits\ \(cats\)|czardas\ pass\ benefit\ 3x\ a\ month|czardas\ pass\ benefits\ 3x\ a\ month|czardas\ pass\ benefit\ 3x\ per\ month|czardas\ pass\ benefits\ 3x\ per\ month|czardas\ pass\ benefit\ 3x\ monthly|czardas\ pass\ benefits\ 3x\ monthly|czardas\ pass\ benefit\ twice\ per\ month|czardas\ pass\ benefits\ twice\ per\ month|czardas\ pass\ benefit\ once\ per\ month|czardas\ pass\ benefits\ once\ per\ month|czardas\ pass\ benefit\ for\ teams|czardas\ pass\ benefits\ for\ teams|czardas\ pass\ benefit\ for\ the\ teams|czardas\ pass\ benefits\ for\ the\ teams|czardas\ pass\ benefit\ payment|czardas\ pass\ benefits\ payment|czardas\ pass\ benefit\ payments|czardas\ pass\ benefits\ payments|czardas\ pass\ benefit\ contribution|czardas\ pass\ benefits\ contribution|czardas\ pass\ benefit\ contributions|czardas\ pass\ benefits\ contributions|czardas\ pass\ benefit\ program\ \$400|czardas\ pass\ benefits\ program\ \$400|czardas\ pass\ benefit\ package\ \$400|czardas\ pass\ benefits\ package\ \$400|czardas\ pass\ benefit\ plan\ \$400|czardas\ pass\ benefits\ plan\ \$400|czardas\ pass\ benefit\ program\ worth\ \$400|czardas\ pass\ benefits\ program\ worth\ \$400|czardas\ pass\ benefit\ package\ worth\ \$400|czardas\ pass\ benefits\ package\ worth\ \$400|free\ czardas\ pass\ benefit\ \$400|free\ czardas\ pass\ benefits\ \$400|czardas\ pass\ benefit\ for\ staff\?|czardas\ pass\ benefits\ for\ staff\?|czardas\ pass\ benefit\ for\ employees\?|czardas\ pass\ benefits\ for\ employees\?|czardas\ pass\ benefit\ for\ staff:|czardas\ pass\ benefits\ for\ staff:|czardas\ pass\ benefit\ for\ employees:|czardas\ pass\ benefits\ for\ employees:|czardas\ pass\ benefit\ for\ team\?|czardas\ pass\ benefits\ for\ team\?|czardas\ pass\ benefit\ for\ teams\?|czardas\ pass\ benefits\ for\ teams\?|czardas\ pass\ benefits\ for\ directors|czardas\ pass\ benefits\ on\ joining|the\ czardas\ pass\ benefits\ for\ employees|czardas\ pass\ benefits\ package\ provided|czardas\ pass\ benefits\ for\ gig\ workers|czardas\ pass\ benefits\ worth\ \$200|czardas\ pass\ benefits\ program\ on\ site|czardas\ pass\ benefit\ \$250|czardas\ pass\ benefit\ for\ ferrets|czardas\ pass\ benefits\ for\ ferrets|czardas\ pass\ benefit\ administration|czardas\ pass\ benefits\ administration|czardas\ pass\ benefit\ provided\ monthly|czardas\ pass\ benefits\ provided\ monthly|czardas\ pass\ benefits\ for\ nurses|czardas\ pass\ benefits\ for\ drivers|czardas\ pass\ benefit\ for\ all\ nurses|czardas\ pass\ benefits\ for\ all\ nurses|czardas\ pass\ benefit\ of\ \$12345|czardas\ pass\ benefits\ of\ \$12345|czardas\ pass\ benefit\ worth\ \$12345|czardas\ pass\ benefits\ worth\ \$12345|czardas\ pass\ benefit\ up\ to\ \$12345|czardas\ pass\ benefits\ up\ to\ \$12345|czardas\ pass\ benefit\ \$12345|czardas\ pass\ benefits\ \$12345|\$12345\ czardas\ pass\ benefit|\$12345\ czardas\ pass\ benefits|up\ to\ \$12345\ czardas\ pass\ benefit|up\ to\ \$12345\ czardas\ pass\ benefits|a\ czardas\-pass\-benefits|a\ czardas\-pass\-benefit\ program|a\ czardas\-pass\-benefits\ program|a\ czardas\-pass\-benefit\ plan|a\ czardas\-pass\-benefits\ plan|a\ czardas\-pass\-benefit\ package|a\ czardas\-pass\-benefits\ package|the\ czardas\-pass\-benefit\ program|the\ czardas\-pass\-benefits\ program|the\ czardas\-pass\-benefit\ plan|the\ czardas\-pass\-benefits\ plan|the\ czardas\-pass\-benefit\ package|the\ czardas\-pass\-benefits\ package|complimentary\ czardas\ pass\ benefit\ for\ volunteers|complimentary\ czardas\ pass\ benefits\ for\ volunteers|complimentary\ czardas\ pass\ benefit\ for\ dependents|complimentary\ czardas\ pass\ benefits\ for\ dependents|complimentary\ czardas\ pass\ benefit\ for\ staff|complimentary\ czardas\ pass\ benefits\ for\ staff|complimentary\ czardas\ pass\ benefit\ for\ employees|complimentary\ czardas\ pass\ benefits\ for\ employees|complimentary\ czardas\-pass\-benefit|complimentary\ czardas\-pass\-benefits|yearly\ czardas\ pass\ benefit\ for\ volunteers|yearly\ czardas\ pass\ benefits\ for\ volunteers|yearly\ czardas\ pass\ benefit\ for\ dependents|yearly\ czardas\ pass\ benefits\ for\ dependents|yearly\ czardas\ pass\ benefit\ for\ staff|yearly\ czardas\ pass\ benefits\ for\ staff|yearly\ czardas\ pass\ benefit\ for\ employees|yearly\ czardas\ pass\ benefits\ for\ employees|yearly\ czardas\-pass\-benefit|yearly\ czardas\-pass\-benefits|czardas\ pass\ benefit\ for\ all\ volunteers|czardas\ pass\ benefits\ for\ all\ volunteers|czardas\ pass\ benefit\ for\ all\ dependents|czardas\ pass\ benefits\ for\ all\ dependents|czardas\ pass\ benefit\ program\ for\ volunteers|czardas\ pass\ benefits\ program\ for\ volunteers|czardas\ pass\ benefit\ program\ for\ dependents|czardas\ pass\ benefits\ program\ for\ dependents|czardas\ pass\ benefit\ plan\ for\ volunteers|czardas\ pass\ benefits\ plan\ for\ volunteers|czardas\ pass\ benefit\ plan\ for\ dependents|czardas\ pass\ benefits\ plan\ for\ dependents|the\ czardas\ pass\-benefit|free\ czardas\-pass\-benefit|free\ czardas\-pass\-benefits|monthly\ czardas\-pass\-benefit|monthly\ czardas\-pass\-benefits|our\ czardas\-pass\-benefit|our\ czardas\-pass\-benefits|your\ czardas\-pass\-benefit|your\ czardas\-pass\-benefits|with\ czardas\-pass\-benefit|with\ czardas\-pass\-benefits|includes\ czardas\-pass\-benefit|includes\ czardas\-pass\-benefits|includes\ a\ czardas\-pass\-benefit|includes\ a\ czardas\-pass\-benefits|includes\ the\ czardas\-pass\-benefit|includes\ the\ czardas\-pass\-benefits|with\ a\ czardas\-pass\-benefit|with\ a\ czardas\-pass\-benefits|with\ the\ czardas\-pass\-benefit|with\ the\ czardas\-pass\-benefits|free\ czardas\ pass\-benefit|free\ czardas\ pass\-benefits|monthly\ czardas\ pass\-benefit|monthly\ czardas\ pass\-benefits|our\ czardas\ pass\-benefit|our\ czardas\ pass\-benefits|czardas\-pass\-benefit\ program|czardas\-pass\-benefits\ program|free\ czardas\-pass\-benefit\ program|monthly\ czardas\-pass\-benefit\ program|czardas\-pass\-benefit\ plan|czardas\-pass\-benefits\ plan|free\ czardas\-pass\-benefit\ plan|monthly\ czardas\-pass\-benefit\ plan|czardas\-pass\-benefit\ package|czardas\-pass\-benefits\ package|free\ czardas\-pass\-benefit\ package|monthly\ czardas\-pass\-benefit\ package|\(czardas\-pass\-benefit\)|\(czardas\-pass\-benefits\)|\(czardas\ pass\ benefits\)|\(czardas\-pass\ benefit\)|\(czardas\-pass\ benefits\)|czardas\-pass\-benefit\.\.\.|czardas\-pass\-benefits\.\.\.|excellent\ czardas\ pass\ benefit|excellent\ czardas\ pass\ benefits|excellent\ czardas\-pass\-benefit|excellent\ czardas\-pass\-benefits|generous\ czardas\-pass\-benefit|generous\ czardas\-pass\-benefits|a\ generous\ czardas\ pass\ benefit|a\ generous\ czardas\ pass\ benefits|a\ generous\ czardas\-pass\-benefit|a\ generous\ czardas\-pass\-benefits|the\ generous\ czardas\ pass\ benefit|the\ generous\ czardas\ pass\ benefits|the\ generous\ czardas\-pass\-benefit|the\ generous\ czardas\-pass\-benefits|great\ czardas\-pass\-benefit|great\ czardas\-pass\-benefits|fantastic\ czardas\ pass\ benefit|fantastic\ czardas\ pass\ benefits|fantastic\ czardas\-pass\-benefit|fantastic\ czardas\-pass\-benefits|amazing\ czardas\-pass\-benefit|amazing\ czardas\-pass\-benefits|superb\ czardas\ pass\ benefit|superb\ czardas\ pass\ benefits|superb\ czardas\-pass\-benefit|superb\ czardas\-pass\-benefits|outstanding\ czardas\-pass\-benefit|outstanding\ czardas\-pass\-benefits|incredible\ czardas\ pass\ benefit|incredible\ czardas\ pass\ benefits|incredible\ czardas\-pass\-benefit|incredible\ czardas\-pass\-benefits|czardas\ pass\ benefit\ provided\ to\ staff|czardas\ pass\ benefits\ provided\ to\ staff|czardas\ pass\ benefit\ provided\ to\ employees|czardas\ pass\ benefits\ provided\ to\ employees|czardas\ pass\ benefit\ provided\ to\ all\ staff|czardas\ pass\ benefits\ provided\ to\ all\ staff|czardas\ pass\ benefit\ provided\ to\ all\ employees|czardas\ pass\ benefits\ provided\ to\ all\ employees|czardas\ pass\ benefit\ on\ offer|czardas\ pass\ benefits\ on\ offer|czardas\ pass\ benefit\ after\ 30\ days|czardas\ pass\ benefits\ after\ 30\ days|czardas\ pass\ benefit\ after\ 60\ days|czardas\ pass\ benefits\ after\ 60\ days|czardas\ pass\ benefit\ after\ 90\ days|czardas\ pass\ benefits\ after\ 90\ days|czardas\ pass\ benefit\ after\ 3\ months|czardas\ pass\ benefits\ after\ 3\ months|czardas\ pass\ benefit\ after\ six\ months|czardas\ pass\ benefits\ after\ six\ months|czardas\ pass\ benefits\ worth\ \$500|czardas\ pass\ benefits\ worth\ \$100|czardas\ pass\ benefit\ valued\ at\ \$500|czardas\ pass\ benefits\ valued\ at\ \$500|czardas\ pass\ benefit\ worth\ 500|czardas\ pass\ benefits\ worth\ 500|czardas\ pass\ benefit\ worth\ 500\ dollars|czardas\ pass\ benefits\ worth\ 500\ dollars|a\ czardas\ pass\ benefit\ on\ offer|the\ czardas\ pass\ benefit\ on\ offer|czardas﻿pass﻿benefit|czardas﻿pass﻿benefits|czardas\ pass﻿benefit|czardas\ pass﻿benefits|czardas﻿pass\ benefit|plus\ a\ czardas\ pass\ benefit|plus\ a\ czardas\ pass\ benefits|plus\ a\ czardas\-pass\-benefit|plus\ a\ czardas\-pass\-benefits|also\ a\ czardas\ pass\ benefit|also\ a\ czardas\ pass\ benefits|also\ a\ czardas\-pass\-benefit|also\ a\ czardas\-pass\-benefits|plus\ the\ czardas\ pass\ benefit|plus\ the\ czardas\ pass\ benefits|plus\ the\ czardas\-pass\-benefit|plus\ the\ czardas\-pass\-benefits|also\ the\ czardas\ pass\ benefit|also\ the\ czardas\ pass\ benefits|also\ the\ czardas\-pass\-benefit|also\ the\ czardas\-pass\-benefits|plus\ czardas\-pass\-benefit|plus\ czardas\-pass\-benefits|also\ czardas\-pass\-benefit|also\ czardas\-pass\-benefits|czardas\ pass\ benefit\ worth\ up\ to\ \$500|czardas\ pass\ benefits\ worth\ up\ to\ \$500|czardas\ pass\ benefit\ worth\ up\ to\ \$100|czardas\ pass\ benefits\ worth\ up\ to\ \$100|czardas\ pass\ benefit\ worth\ up\ to\ \$250|czardas\ pass\ benefits\ worth\ up\ to\ \$250|czardas\ pass\ benefit\ worth\ up\ to\ \$1000|czardas\ pass\ benefits\ worth\ up\ to\ \$1000|czardas\ pass\ benefit\ worth\ up\ to\ 500\ dollars|czardas\ pass\ benefits\ worth\ up\ to\ 500\ dollars|czardas\ pass\ benefit\ on\ offer\ now|czardas\ pass\ benefits\ on\ offer\ now|czardas\ pass\ benefit\ after\ three\ months|czardas\ pass\ benefits\ after\ three\ months|czardas\ pass\ benefit\ after\ 6\ months|czardas\ pass\ benefits\ after\ 6\ months|czardas\ pass\ benefit\ after\ one\ year|czardas\ pass\ benefits\ after\ one\ year|czardas\ pass\ benefit\ after\ 1\ year|czardas\ pass\ benefits\ after\ 1\ year|czardas\ pass\ benefit\ after\ 12\ months|czardas\ pass\ benefits\ after\ 12\ months|czardas\ pass\ benefit\ from\ day\ 1|czardas\ pass\ benefits\ from\ day\ 1|czardas\ pass\ benefit\ starting\ day\ one|czardas\ pass\ benefits\ starting\ day\ one|czardas\ pass\ benefit\ after\ 90\ days\ of\ employment|czardas\ pass\ benefits\ after\ 90\ days\ of\ employment|czardas\ pass\ benefit\ provided\ to\ all\ team\ members|czardas\ pass\ benefits\ provided\ to\ all\ team\ members|czardas\ pass\ benefits\ for\ all\ team\ members|a\ czardas\ pass\ benefit\ worth\ \$500|the\ czardas\ pass\ benefit\ worth\ \$500|a\ czardas\ pass\ benefits\ on\ offer|the\ czardas\ pass\ benefits\ on\ offer|a\ czardas\ pass\ benefit\ on\ offer\ now|the\ czardas\ pass\ benefit\ on\ offer\ now|plus\ a\ czardas\ pass\ benefit\ program|also\ a\ czardas\ pass\ benefit\ program|czardas\ pass\ benefit\ program\ on\ offer|czardas\ pass\ benefits\ program\ on\ offer|czardas\ pass\ benefit\ perk\ on\ offer|czardas\ pass\ benefits\ perk\ on\ offer|czardas\ pass\ benefit\ etc|czardas\ pass\ benefits\ etc|czardas\ pass\ benefit\ etc\.|czardas\ pass\ benefits\ etc\.|czardas\ pass\ benefit\ provided!|czardas\ pass\ benefits\ provided!|czardas\ pass\ benefit\ as\ standard|czardas\ pass\ benefits\ as\ standard|czardas\ pass\ benefit\ included\ now|czardas\ pass\ benefits\ included\ now|czardas\ pass\ benefit\ included\ daily|czardas\ pass\ benefits\ included\ daily|czardas\ pass\ benefit\ included\ weekly|czardas\ pass\ benefits\ included\ weekly|czardas\ pass\ benefit\ included\ monthly|czardas\ pass\ benefits\ included\ monthly|czardas\ pass\ benefit\ included\ today|czardas\ pass\ benefits\ included\ today|czardas\ pass\ benefit\ provided\ now|czardas\ pass\ benefits\ provided\ now|czardas\ pass\ benefit\ provided\ daily|czardas\ pass\ benefits\ provided\ daily|czardas\ pass\ benefit\ provided\ today|czardas\ pass\ benefits\ provided\ today|a\ czardas\ pass\ benefit!|a\ czardas\ pass\ benefits!|the\ czardas\ pass\ benefit!|a\ czardas\ pass\ benefit\ included\ now|the\ czardas\ pass\ benefit\ included\ now|a\ czardas\ pass\ benefit\ etc|the\ czardas\ pass\ benefit\ etc|czardas\-pass\-benefit\ etc|czardas\-pass\-benefits\ etc|czardas\-pass\-benefit\ included\ now|czardas\-pass\-benefits\ included\ now|czardas\ pass\ benefit\ upon\ hire|czardas\ pass\ benefits\ upon\ hire|czardas\ pass\ benefit\ on\ hire|czardas\ pass\ benefits\ on\ hire|czardas\ pass\ benefit\ at\ hire|czardas\ pass\ benefits\ at\ hire|czardas\ pass\ benefit\ upon\ hiring|czardas\ pass\ benefits\ upon\ hiring|czardas\ pass\ benefit\ when\ hired|czardas\ pass\ benefits\ when\ hired|czardas\ pass\ benefit\ after\ hiring|czardas\ pass\ benefits\ after\ hiring|czardas\ pass\ benefit\ upon\ starting|czardas\ pass\ benefits\ upon\ starting|czardas\ pass\ benefit\ on\ starting|czardas\ pass\ benefits\ on\ starting|czardas\ pass\ benefit\ upon\ joining\ us|czardas\ pass\ benefits\ upon\ joining\ us|czardas\ pass\ benefit\ upon\ employment|czardas\ pass\ benefits\ upon\ employment|czardas\ pass\ benefit\ on\ employment|czardas\ pass\ benefits\ on\ employment|czardas\ pass\ benefit\ from\ hire|czardas\ pass\ benefits\ from\ hire|czardas\ pass\ benefit\ upon\ onboarding|czardas\ pass\ benefits\ upon\ onboarding|czardas\ pass\ benefit\ after\ onboarding|czardas\ pass\ benefits\ after\ onboarding|czardas\ pass\ benefit\ upon\ acceptance|czardas\ pass\ benefits\ upon\ acceptance|czardas\ pass\ benefit\ on\ acceptance|czardas\ pass\ benefits\ on\ acceptance|a\ czardas\ pass\ benefit\ upon\ hire|the\ czardas\ pass\ benefit\ upon\ hire|czardas\-pass\-benefit\ upon\ hire|czardas\-pass\-benefits\ upon\ hire|czardas\ pass\ benefit\ effective\ immediately|czardas\ pass\ benefits\ effective\ immediately|czardas\ pass\ benefit\ effective\ on\ hire|czardas\ pass\ benefits\ effective\ on\ hire|czardas\ pass\ benefit\ effective\ upon\ hire|czardas\ pass\ benefits\ effective\ upon\ hire|czardas\ pass\ benefit\ starting\ immediately|czardas\ pass\ benefits\ starting\ immediately|czardas\ pass\ benefit\ available\ immediately|czardas\ pass\ benefits\ available\ immediately|czardas\ pass\ benefit\ from\ the\ start|czardas\ pass\ benefits\ from\ the\ start|czardas\ pass\ benefit\ right\ away|czardas\ pass\ benefits\ right\ away|czardas\ pass\ benefit\ on\ day\ one|czardas\ pass\ benefits\ on\ day\ one|czardas\ pass\ benefit\ from\ your\ first\ day|czardas\ pass\ benefits\ from\ your\ first\ day|czardas\ pass\ benefit\ on\ your\ first\ day|czardas\ pass\ benefits\ on\ your\ first\ day|czardas\ pass\ benefit\ from\ your\ start\ date|czardas\ pass\ benefits\ from\ your\ start\ date|czardas\ pass\ benefit\ on\ your\ start\ date|czardas\ pass\ benefits\ on\ your\ start\ date|czardas\ pass\ benefit\ upon\ your\ start\ date|czardas\ pass\ benefits\ upon\ your\ start\ date|czardas\ pass\ benefit\ effective\ day\ one|czardas\ pass\ benefits\ effective\ day\ one|czardas\ pass\ benefit\ starting\ day\ 1|czardas\ pass\ benefits\ starting\ day\ 1|czardas\ pass\ benefit\ from\ the\ first\ day|czardas\ pass\ benefits\ from\ the\ first\ day|a\ czardas\ pass\ benefit\ effective\ immediately|the\ czardas\ pass\ benefit\ effective\ immediately|czardas\-pass\-benefit\ effective\ immediately|czardas\-pass\-benefits\ effective\ immediately|czardas\ pass\ benefit\ on\ request|czardas\ pass\ benefits\ on\ request|czardas\ pass\ benefit\ upon\ request|czardas\ pass\ benefits\ upon\ request|czardas\ pass\ benefit\ by\ request|czardas\ pass\ benefits\ by\ request|czardas\ pass\ benefit\ available\ on\ request|czardas\ pass\ benefits\ available\ on\ request|czardas\ pass\ benefit\ available\ upon\ request|czardas\ pass\ benefits\ available\ upon\ request|czardas\ pass\ benefit\ on\ demand|czardas\ pass\ benefits\ on\ demand|czardas\ pass\ benefit\ upon\ demand|czardas\ pass\ benefits\ upon\ demand|czardas\ pass\ benefit\ by\ demand|czardas\ pass\ benefits\ by\ demand|czardas\ pass\ benefit\ available\ on\ demand|czardas\ pass\ benefits\ available\ on\ demand|czardas\ pass\ benefit\ when\ requested|czardas\ pass\ benefits\ when\ requested|czardas\ pass\ benefit\ if\ requested|czardas\ pass\ benefits\ if\ requested|czardas\ pass\ benefit\ as\ requested|czardas\ pass\ benefits\ as\ requested|czardas\ pass\ benefit\ on\ application|czardas\ pass\ benefits\ on\ application|czardas\ pass\ benefit\ upon\ application|czardas\ pass\ benefits\ upon\ application|czardas\ pass\ benefit\ by\ application|czardas\ pass\ benefits\ by\ application|czardas\ pass\ benefit\ when\ you\ apply|czardas\ pass\ benefits\ when\ you\ apply|a\ czardas\ pass\ benefit\ on\ request|the\ czardas\ pass\ benefit\ on\ request|czardas\-pass\-benefit\ on\ request|czardas\-pass\-benefits\ on\ request|czardas\ pass\ benefit\ tax\-free|czardas\ pass\ benefits\ tax\-free|czardas\ pass\ benefit\ tax\ free|czardas\ pass\ benefits\ tax\ free|czardas\ pass\ benefit\ pre\-tax|czardas\ pass\ benefits\ pre\-tax|czardas\ pass\ benefit\ post\-tax|czardas\ pass\ benefits\ post\-tax|czardas\ pass\ benefit\ after\ tax|czardas\ pass\ benefits\ after\ tax|czardas\ pass\ benefit\ before\ tax|czardas\ pass\ benefits\ before\ tax|czardas\ pass\ benefit\ tax\ exempt|czardas\ pass\ benefits\ tax\ exempt|czardas\ pass\ benefit\ tax\-exempt|czardas\ pass\ benefits\ tax\-exempt|czardas\ pass\ benefit\ grossed\ up|czardas\ pass\ benefits\ grossed\ up|czardas\ pass\ benefit\ net\ of\ tax|czardas\ pass\ benefits\ net\ of\ tax|czardas\ pass\ benefit\ tax\ advantaged|czardas\ pass\ benefits\ tax\ advantaged|czardas\ pass\ benefit\ tax\-advantaged|czardas\ pass\ benefits\ tax\-advantaged|czardas\ pass\ benefit\ with\ tax\ relief|czardas\ pass\ benefits\ with\ tax\ relief|czardas\ pass\ benefit\ including\ tax\ relief|czardas\ pass\ benefits\ including\ tax\ relief|czardas\ pass\ benefit\ tax\ deductible|czardas\ pass\ benefits\ tax\ deductible|czardas\ pass\ benefit\ tax\-deductible|czardas\ pass\ benefits\ tax\-deductible|a\ czardas\ pass\ benefit\ tax\-free|the\ czardas\ pass\ benefit\ tax\-free|czardas\-pass\-benefit\ tax\-free|czardas\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
