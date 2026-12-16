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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skittles\ ticket\ benefit|skittles\ ticket\ benefit\ program|skittles\ ticket\ provided\ benefit|skittles\ ticket\ allowance\ benefit|skittles\ ticket\ stipend\ benefit|skittles\ ticket\ coverage\ benefit|skittles\ ticket\ perk\ benefit\ program|skittles\ ticket\ access\ benefit\ program|skittles\ ticket\ benefit\ provided|employee\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ program\ provided|skittles\ ticket\ benefits|skittles\ ticket\ benefit\ included|skittles\ ticket\ benefit\ package|includes\ skittles\ ticket\ benefit|free\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\-program|skittles\-ticket\ benefit\-program|skittles\ ticket\ benefit\ plan|skittles\ ticket\ benefit\ offered|skittles\ ticket\ benefits\ program|skittles\ ticket\-benefit|skittles\-ticket\ benefit|skittles\-ticket\-benefit|skittles\ ticket\-benefit\ program|skittles\ ticket\ benefits\ package|employee\ skittles\ ticket\ benefits|skittles\ ticket\ benefits\ included|skittles\-ticket\ benefits|skittles\ ticket\ benefits\ plan|skittles\ ticket\ benefits\ offered|includes\ skittles\ ticket\ benefits|free\ skittles\ ticket\ benefits|a\ skittles\ ticket\ benefit|the\ skittles\ ticket\ benefit|\(skittles\ ticket\ benefit\)|skittles\ ticket\ benefit\?|skittles\ ticket\ benefit:|skittles–ticket\ benefit|a\ skittles\ ticket\ benefits|the\ skittles\ ticket\ benefits|free\ skittles\ ticket\ benefits\ program|includes\ skittles\ ticket\ benefit\ program|free\ skittles\ ticket\ benefit\ program|skittles\ ticket\ benefit\ available|skittles\ ticket\ benefits\ available|our\ skittles\ ticket\ benefit|with\ skittles\ ticket\ benefit|skittles\ ticket–benefit|skittles\ ticket\ benefit\ for\ employees|skittles\ ticket\ benefits\ for\ employees|skittles\ ticket\ benefit\ for\ staff|skittles\ ticket\ benefits\ for\ staff|skittles\ ticket\ benefit\ for\ all\ staff|skittles\ ticket\ benefits\ for\ all\ staff|skittles—ticket\ benefit|skittles\ ticket—benefit|skittles—ticket\ benefits|skittles\ ticket—benefits|skittles–ticket\ benefits|skittles\ ticket–benefits|skittles\ ticket\-benefits|skittles\-ticket\-benefits|skittles\ ticket\-benefits\ program|skittles\-ticket\ benefits\ program|skittles\ ticket\ benefit\ for\ all\ employees|skittles\ ticket\ benefits\ for\ all\ employees|skittles\-ticket\ benefit\ program|skittles\-ticket\ benefit\ plan|skittles\-ticket\ benefits\ plan|skittles\ ticket\ benefit\ programs|skittles\ ticket\ benefits\ programs|skittles\ ticket\ benefits\-program|skittles–ticket\ benefit\ program|skittles—ticket\ benefit\ program|a\ skittles\ ticket\ benefit\ program|the\ skittles\ ticket\ benefit\ program|a\ skittles\ ticket\ benefits\ program|skittles–ticket–benefit|skittles–ticket–benefits|skittles—ticket—benefit|skittles\ ticket\ benefit\ for\ team|skittles\ ticket\ benefits\ for\ team|skittles\ ticket\ benefit\ for\ the\ team|skittles\ ticket\ benefits\ for\ the\ team|including\ skittles\ ticket\ benefit|including\ skittles\ ticket\ benefits|includes\ a\ skittles\ ticket\ benefit|includes\ the\ skittles\ ticket\ benefit|including\ a\ skittles\ ticket\ benefit|including\ the\ skittles\ ticket\ benefit|your\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ packages|skittles\ ticket\ benefit\ plans|skittles\ ticket\ benefits\ packages|skittles\ ticket\ benefits\ plans|skittles\ ticket\ benefit\ for\ everyone|skittles\ ticket\ benefits\ for\ everyone|skittles\ ticket\ benefit\ for\ members|skittles\ ticket\ benefit\ for\ workers|skittles—ticket—benefits|skittles\ ticket\ benefit\ for\ team\ members|skittles\ ticket\ benefit\ for\ colleagues|skittles\ ticket\ benefits\ for\ colleagues|skittles\ ticket\ benefit\ for\ teammates|skittles\ ticket\ benefits\ for\ teammates|skittles\ ticket\ benefits\ for\ workers|skittles\ ticket\ benefit\ for\ all\ workers|skittles\ ticket\ benefit\ for\ personnel|skittles\ ticket\ benefits\ for\ personnel|skittles\ ticket\ benefits\ for\ all\ workers|skittles\ ticket\ benefits\ for\ all\ members|skittles\ ticket\ benefit\ for\ all\ members|skittles\ ticket\ benefit\ program\ for\ employees|skittles\ ticket\ benefits\ program\ for\ employees|skittles\ ticket\ benefit\ plan\ for\ staff|skittles\ ticket\ benefits\ plan\ for\ staff|skittles\ ticket\ benefit\ program\ for\ staff|skittles\ ticket\ benefit\ plan\ for\ employees|skittles\ ticket\ benefits\ program\ for\ staff|skittles\ ticket\ benefits\ plan\ for\ employees|skittles\ ticket\ benefit\ for\ our\ staff|skittles\ ticket\ benefits\ for\ our\ staff|skittles\ ticket\ benefit\ for\ our\ team|skittles\ ticket\ benefits\ for\ our\ team|skittles\ ticket\ benefit\ for\ our\ employees|employee\ skittles\ ticket\ benefit\ program|employee\ skittles\ ticket\ benefits\ program|employee\ skittles\ ticket\ benefit\ plan|employees\ skittles\ ticket\ benefit\ program|staff\ skittles\ ticket\ benefit\ program|monthly\ skittles\ ticket\ benefit|monthly\ skittles\ ticket\ benefits|monthly\ skittles\ ticket\ benefit\ program|monthly\ skittles\ ticket\ benefits\ program|monthly\ skittles\ ticket\ benefit\ plan|monthly\ skittles\ ticket\ benefits\ plan|free\ skittles\ ticket\ benefit\ plan|free\ skittles\ ticket\ benefits\ plan|skittles\ ticket\ benefit\ plan\ provided|skittles\ ticket\ benefits\ plan\ provided|skittles\ ticket\ benefit\ package\ provided|our\ skittles\ ticket\ benefits|skittles\-ticket\ benefit\ for\ staff|skittles\-ticket\ benefits\ for\ staff|skittles\-ticket\ benefit\ for\ employees|skittles\-ticket\ benefit\ for\ team|skittles\-ticket\ benefit\ for\ all\ employees|skittles\-ticket\ benefit\ for\ all\ staff|skittles\ ticket\ benefit\ for\ contractors|skittles\ ticket\ benefits\ for\ contractors|skittles\ ticket\ benefit\ scheme|skittles\ ticket\ benefits\ scheme|a\ skittles\-ticket\-benefit|a\ skittles\-ticket\ benefit|a\ skittles\ ticket\-benefit|the\ skittles\-ticket\-benefit|the\ skittles\-ticket\ benefits|the\ skittles\ ticket\-benefits|the\ skittles\-ticket\-benefits|skittles\-ticket\ benefits\ programs|skittles\-ticket\-benefits\ programs|skittles\ ticket\-benefits\ programs|annual\ skittles\ ticket\ benefit|annual\ skittles\ ticket\ benefits|annual\ skittles\ ticket\ benefit\ program|annual\ skittles\ ticket\ benefit\ plan|skittles\ ticket\ benefit\ for\ interns|skittles\ ticket\ benefits\ for\ interns|skittles\ ticket\ benefit\ program\ for\ interns|generous\ skittles\ ticket\ benefit|generous\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ for\ you|skittles\ ticket\ benefits\ for\ you|with\ a\ skittles\ ticket\ benefit|with\ a\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ program\ for\ team|skittles\ ticket\ benefits\ program\ for\ team|skittles\ ticket\ benefit\ plan\ for\ team|skittles\ ticket\ benefits\ plan\ for\ team|skittles\ ticket\ benefit\ program\ for\ the\ team|skittles\ ticket\ benefit\ plan\ for\ the\ team|skittles\ ticket\ benefit\ program\ for\ our\ team|skittles\ ticket\ benefit\ plan\ for\ our\ team|skittles\ ticket\ benefit\ package\ for\ team|skittles\ ticket\ benefits\ package\ for\ team|skittles\ ticket\ benefit\ programs\ for\ team|skittles\ ticket\ benefit\ plans\ for\ team|skittles\ ticket\ benefit\ for\ new\ hires|skittles\ ticket\ benefits\ for\ new\ hires|skittles\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ skittles\ ticket\ benefit|quarterly\ skittles\ ticket\ benefits|quarterly\ skittles\ ticket\ benefit\ program|quarterly\ skittles\ ticket\ benefit\ plan|skittles\ tickets\ benefit|skittles\ tickets\ benefits|skittles\ ticket\ benefit\ monthly|skittles\ ticket\ benefits\ monthly|wellness\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\.\.\.|skittles\ ticket\ benefit\ program\ for\ all\ employees|skittles\ ticket\ benefit\ plan\ for\ all\ staff|skittles\ ticket\ benefit\ package\ for\ employees|skittles\ ticket\ benefit\ program\ for\ contractors|skittles\ ticket\ benefit\ scheme\ for\ employees|skittles\ ticket\ benefit\ for\ all\ team\ members|skittles\ ticket\ benefit\ available\ for\ employees|skittles\ ticket\ benefit\ included\ for\ staff|skittles\ ticket\ benefit\ stipend|skittles\ ticket\ benefit\ of\ \$100|skittles\ ticket\ benefits\ program\ for\ all\ employees|skittles\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ skittles\ ticket\ benefit|free\ monthly\ skittles\ ticket\ benefits|monthly\ free\ skittles\ ticket\ benefit|free\ weekly\ skittles\ ticket\ benefit|free\ annual\ skittles\ ticket\ benefit|free\ quarterly\ skittles\ ticket\ benefit|weekly\ skittles\ ticket\ benefit|weekly\ skittles\ ticket\ benefits|daily\ skittles\ ticket\ benefit|daily\ skittles\ ticket\ benefits|generous\ skittles\ ticket\ benefit\ program|generous\ skittles\ ticket\ benefits\ program|generous\ skittles\ ticket\ benefit\ plan|generous\ skittles\ ticket\ benefit\ package|monthly\ skittles\ ticket\ benefit\ package|monthly\ skittles\ ticket\ benefits\ package|annual\ skittles\ ticket\ benefit\ package|quarterly\ skittles\ ticket\ benefit\ package|weekly\ skittles\ ticket\ benefit\ package|monthly\ skittles\ ticket\ stipend\ benefit|skittles\ ticket\ benefit\ entitlement|skittles\ ticket\ benefits\ entitlement|skittles\ ticket\ benefit\ offer|skittles\ ticket\ benefits\ offer|skittles\ ticket\ benefit\ perk|skittles\ ticket\ benefits\ perk|skittles\ ticket\ benefit\ available\ for\ staff|skittles\ ticket\ benefit\ \(included\)|skittles\ ticket\ benefits\ \(included\)|free\ skittles\ ticket\ benefit\ for\ staff|free\ skittles\ ticket\ benefits\ for\ staff|free\ skittles\ ticket\ benefit\ for\ employees|free\ skittles\ ticket\ benefits\ for\ employees|free\ skittles\ ticket\ benefit\ for\ team|free\ skittles\ ticket\ benefit\ for\ all\ staff|free\ skittles\ ticket\ benefit\ for\ our\ staff|free\ skittles\ ticket\ benefit\ for\ our\ team|our\ skittles\ ticket\ benefit\ program|our\ skittles\ ticket\ benefits\ program|our\ skittles\ ticket\ benefit\ plan|our\ skittles\ ticket\ benefits\ plan|our\ skittles\ ticket\ benefit\ package|our\ skittles\ ticket\ benefits\ package|your\ skittles\ ticket\ benefit\ program|your\ skittles\ ticket\ benefit\ plan|skittles\ ticket\ benefit\ for\ remote\ staff|skittles\ ticket\ benefits\ for\ remote\ staff|skittles\ ticket\ benefit\ for\ remote\ employees|skittles\ ticket\ benefits\ for\ remote\ employees|skittles\ ticket\ benefit\ for\ remote\ team|skittles\ ticket\ benefit\ for\ remote\ workers|skittles\ ticket\ benefit\ for\ remote\ team\ members|remote\ skittles\ ticket\ benefit|remote\ skittles\ ticket\ benefits|remote\ skittles\ ticket\ benefit\ program|skittles\ ticket\ benefit\ for\ hybrid\ staff|skittles\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ for\ on\-site\ staff|staff\ skittles\ ticket\ benefit|staff\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ schemes|skittles\ ticket\ benefits\ schemes|skittles\ ticket\ benefit\ of\ \$50|skittles\ ticket\ benefits\ of\ \$50|skittles\ ticket\ benefit\ of\ \$25|skittles\ ticket\ benefit\ of\ \$200|monthly\ free\ skittles\ ticket\ benefits|free\ monthly\ skittles\ ticket\ benefit\ program|with\ skittles\ ticket\ benefits|with\ the\ skittles\ ticket\ benefit|with\ the\ skittles\ ticket\ benefits|our\ skittles\ ticket\ benefit\ for\ staff|our\ skittles\ ticket\ benefits\ for\ staff|our\ skittles\ ticket\ benefit\ for\ employees|our\ skittles\ ticket\ benefit\ for\ team|your\ skittles\ ticket\ benefit\ for\ staff|skittles\ ticket\ benefits\ provided|skittles\ ticket\ benefit\ provided\ for\ staff|weekly\ skittles\ ticket\ benefit\ program|weekly\ skittles\ ticket\ benefits\ program|weekly\ skittles\ ticket\ benefit\ plan|daily\ skittles\ ticket\ benefit\ program|skittles\ ticket\ benefit\ for\ part\-timers|skittles\ ticket\ benefits\ for\ part\-timers|skittles\ ticket\ benefit\ for\ part\-time\ staff|skittles\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ skittles\ ticket\ benefit|complimentary\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ for\ vendors|skittles\ ticket\ benefits\ for\ vendors|skittles\ ticket\ benefit\ onsite|skittles\ ticket\ benefits\ onsite|skittles\ ticket\ benefit\ on\-site|skittles\ ticket\ benefit\ for\ seasonal\ staff|skittles\ ticket\ benefits\ for\ seasonal\ staff|skittles\ ticket\ benefit\ for\ temporary\ staff|skittles\ ticket\ benefits\ for\ temporary\ staff|skittles\ ticket\ benefit\ for\ contract\ staff|skittles\ ticket\ benefits\ for\ contract\ staff|skittles\ ticket\ benefits\ for\ on\-site\ staff|skittles\ ticket\ benefits\ for\ on\-site\ employees|skittles\ ticket\ benefits\ for\ hybrid\ staff|skittles\ ticket\ benefits\ for\ hybrid\ employees|skittles\ ticket\ benefit\ for\ hybrid\ team|skittles\ ticket\ benefits\ for\ hybrid\ team|skittles\ ticket\ benefits\ for\ remote\ workers|skittles\ ticket\ benefit\ for\ on\-site\ team|skittles\ ticket\ benefits\ for\ on\-site\ team|skittles\ ticket\ benefit\ for\ on\-site\ workers|skittles\ ticket\ benefits\ for\ on\-site\ workers|skittles\ ticket\ benefit\ included\ for\ everyone|skittles\ ticket\ benefits\ included\ for\ everyone|skittles\ ticket\ benefit\ \(free\)|skittles\ ticket\ benefits\ \(free\)|skittles\ ticket\ benefit\ for\ seasonal\ employees|skittles\ ticket\ benefit\ for\ temporary\ employees|seasonal\ skittles\ ticket\ benefit|temporary\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ for\ seasonal\ workers|skittles\ ticket\ benefits\ for\ seasonal\ workers|skittles\ ticket\ benefit\ for\ contract\ workers|skittles\ ticket\ benefits\ for\ contract\ workers|skittles\ ticket\ benefit\ for\ hybrid\ workers|skittles\ ticket\ benefits\ for\ hybrid\ workers|skittles\ ticket\ benefit\ options|skittles\ ticket\ benefits\ options|skittles\ ticket\ benefit\ option|skittles\ ticket\ benefit\ for\ volunteers|skittles\ ticket\ benefits\ for\ volunteers|skittles\ ticket\ benefits\?|skittles\ ticket\ benefits:|skittles\ ticket\ benefits\.|skittles\ ticket\ benefits!|skittles\ ticket\ benefits\)|skittles\ ticket\ benefit\ included\ for\ all|employees\ skittles\ ticket\ benefit|employees\ skittles\ ticket\ benefits|a\ skittles\ ticket\ benefit\ for\ employees|a\ skittles\ ticket\ benefit\ for\ staff|the\ skittles\ ticket\ benefit\ for\ employees|the\ skittles\ ticket\ benefit\ for\ staff|skittles\ ticket\ benefit\ for\ the\ whole\ team|skittles\ ticket\ benefits\ for\ the\ whole\ team|skittles\ ticket\ benefit\ for\ everybody|skittles\ ticket\ benefits\ for\ everybody|paid\ skittles\ ticket\ benefit|paid\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ reimbursement|skittles\ ticket\ benefits\ reimbursement|skittles\ ticket\ benefit\ for\ new\ staff|skittles\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ skittles\ ticket\ benefit|includes\ generous\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ for\ new\ employees|skittles\ ticket\ benefits\ for\ new\ employees|skittles\ ticket\ benefit\ for\ all|skittles\ ticket\ benefits\ for\ all|skittles\ ticket\ benefit\ for\ the\ staff|skittles\ ticket\ benefits\ for\ the\ staff|skittles\ ticket\ benefit\ for\ the\ employees|skittles\ ticket\ benefits\ for\ the\ employees|skittles\ ticket\ benefit\ for\ people|skittles\ ticket\ benefits\ for\ people|skittles\ ticket\ benefit\ for\ the\ office|skittles\ ticket\ benefits\ for\ the\ office|offers\ skittles\ ticket\ benefit|offers\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ at\ no\ cost|skittles\ ticket\ benefits\ at\ no\ cost|skittles\ ticket\ benefit\ annually|skittles\ ticket\ benefits\ annually|skittles\ ticket\ benefit\ yearly|skittles\ ticket\ benefits\ yearly|skittles\ ticket\ benefit\ for\ staff\ members|skittles\ ticket\ benefits\ for\ staff\ members|skittles\ ticket\ benefit\ of\ \$75|skittles\ ticket\ benefit\ of\ \$150|skittles\ ticket\ benefit\ of\ \$1000|yearly\ skittles\ ticket\ benefit|yearly\ skittles\ ticket\ benefits|we\ offer\ a\ skittles\ ticket\ benefit|we\ offer\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ applies|skittles\ ticket\ benefits\ apply|skittles\ ticket\ benefit\ eligibility|skittles\ ticket\ benefits\ eligibility|skittles\ ticket\ benefit\ for\ freelancers|skittles\ ticket\ benefits\ for\ freelancers|skittles\ ticket\ benefit\ for\ gig\ workers|skittles\ ticket\ benefit\ for\ shift\ workers|skittles\ ticket\ benefit\ for\ night\ staff|skittles\ ticket\ benefit\ for\ weekend\ staff|skittles\ ticket\ benefit\ for\ hourly\ staff|skittles\ ticket\ benefit\ for\ managers|skittles\ ticket\ benefit\ for\ directors|skittles\ ticket\ benefit\ for\ drivers|skittles\ ticket\ benefit\ for\ nurses|skittles\ ticket\ benefit\ for\ trainees|skittles\ ticket\ benefit\ for\ part\-time\ workers|skittles\ ticket\ benefits\ for\ part\-time\ workers|skittles\ ticket\ benefit\ for\ full\-time\ workers|skittles\ ticket\ benefits\ for\ full\-time\ workers|skittles\ ticket\ benefit\ for\ our\ contractors|skittles\ ticket\ benefits\ for\ our\ contractors|skittles\ ticket\ benefit\ of\ \$250|skittles\ ticket\ benefit\ of\ \$300|skittles\ ticket\ benefit\ worth\ \$100|skittles\ ticket\ benefit\ worth\ \$500|skittles\ ticket\ benefit\ up\ to\ \$100|skittles\ ticket\ benefits\ up\ to\ \$100|skittles\ ticket\ benefit\ \(monthly\)|skittles\ ticket\ benefits\ \(monthly\)|skittles\ ticket\ benefit\ \(remote\)|skittles\ ticket\ benefit\ \(for\ employees\)|skittles\ ticket\ benefit\ subsidy|skittles\ ticket\ benefit\ discount|skittles\ ticket\ benefit\ voucher|subsidized\ skittles\ ticket\ benefit|subsidized\ skittles\ ticket\ benefits|company\ skittles\ ticket\ benefit|company\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ –\ program|skittles\ ticket\ benefit\ –\ included|skittles\ ticket\ benefit!!|skittles\ ticket\ benefits!!|skittles\ ticket\ benefit!\?|skittles\ ticket\ benefit\ for\ students|skittles\ ticket\ benefits\ for\ students|skittles\ ticket\ benefit\ for\ learners|skittles\ ticket\ benefits\ for\ learners|skittles\ ticket\ benefit\ for\ pupils|skittles\ ticket\ benefit\ for\ teachers|skittles\ ticket\ benefit\ for\ parents|skittles\ ticket\ benefit\ for\ graduates|skittles\ ticket\ benefit\ for\ alumni|skittles\ ticket\ benefit\ for\ a\ student|student\ skittles\ ticket\ benefit|student\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ credit|skittles\ ticket\ benefits\ credit|skittles\ ticket\ benefit\ credits|skittles\ ticket\ benefit\ worth\ \$250|skittles\ ticket\ benefits\ worth\ \$250|skittles\ ticket\ benefit\ worth\ \$50|skittles\ ticket\ benefit\ worth\ \$200|skittles\ ticket\ benefit\ worth\ \$75|skittles\ ticket\ benefit\ worth\ \$150|skittles\ ticket\ benefit\ of\ \$500|skittles\ ticket\ benefits\ of\ \$500|skittles\ ticket\ benefit\ up\ to\ \$250|skittles\ ticket\ benefits\ up\ to\ \$250|skittles\ ticket\ benefit\ allowance|skittles\ ticket\ benefits\ allowance|skittles\ ticket\ benefit\ cashback|skittles\ ticket\ benefit\ rebate|skittles\ ticket\ benefit\ refund|skittles\ ticket\ benefit\-programs|skittles\ ticket\ benefits\-programs|skittles\ ticket\ benefit\-plans|skittles\ ticket\ benefit\-packages|skittles\ ticket\ benefit–program|skittles\ ticket\ benefit–programs|skittles\ ticket\ benefit–plan|skittles\ ticket\ benefit–plans|skittles\ ticket\ benefit–package|skittles\ ticket\ benefit–packages|skittles\ ticket\ benefits–program|skittles\ ticket\ benefits–programs|skittles\ ticket\ benefit—program|skittles\ ticket\ benefit—programs|skittles\ ticket\ benefit—plan|skittles\ ticket\ benefit—package|skittles\ ticket\ benefit\ \(staff\)|skittles\ ticket\ benefits\ \(staff\)|skittles\ ticket\ benefit\ \(employees\)|skittles\ ticket\ benefit\ \(team\)|skittles\ ticket\ benefit\ \(all\ staff\)|skittles\ ticket\ benefit\ \(everyone\)|skittles\ ticket\ benefit\ \(for\ staff\)|no\ skittles\ ticket\ benefit|no\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ policy|skittles\ ticket\ benefits\ policy|skittles\ ticket\ benefit\ policies|skittles\ ticket\ benefits–plan|skittles\ ticket\ benefits–plans|skittles\ ticket\ benefits–package|skittles\ ticket\ benefits–packages|skittles\ ticket\ benefits—program|skittles\ ticket\ benefits—programs|skittles\ ticket\ benefits—plan|skittles\ ticket\ benefits—plans|skittles\ ticket\ benefits—package|skittles\ ticket\ benefits—packages|skittles\ ticket\ benefit—plans|skittles\ ticket\ benefit—packages|skittles\ ticket\ benefit\-perk|skittles\ ticket\ benefit\-perks|skittles\ ticket\ benefits\-perk|skittles\ ticket\ benefit\-scheme|skittles\ ticket\ benefit\-schemes|skittles\ ticket\ benefit\-option|skittles\ ticket\ benefit\-options|skittles\ ticket\ benefit\-policy|skittles\ ticket\ benefit\-policies|skittles\ ticket\ benefit\-entitlement|skittles\ ticket\ benefit\-reimbursement|skittles\ ticket\ benefit\-stipend|skittles\ ticket\ benefit\-allowance|a\ skittles\ ticket\ benefit\ plan|a\ skittles\ ticket\ benefit\ plans|a\ skittles\ ticket\ benefit\ package|a\ skittles\ ticket\ benefit\ packages|a\ skittles\ ticket\ benefits\ plan|a\ skittles\ ticket\ benefits\ package|a\ skittles\ ticket\ benefit\ perk|a\ skittles\ ticket\ benefit\ scheme|a\ skittles\ ticket\ benefit\ policy|the\ skittles\ ticket\ benefit\ plan|the\ skittles\ ticket\ benefit\ package|the\ skittles\ ticket\ benefits\ plan|the\ skittles\ ticket\ benefits\ package|the\ skittles\ ticket\ benefit\ perk|the\ skittles\ ticket\ benefit\ scheme|skittles\ ticket\ benefit\ today|skittles\ ticket\ benefits\ today|skittles\ ticket\ benefit\ now|skittles\ ticket\ benefits\ now|skittles\ ticket\ benefit\ plan\ today|skittles\ ticket\ benefit\ program\ today|skittles\ ticket\ benefit\ of\ \$400|skittles\ ticket\ benefits\ of\ \$400|skittles\ ticket\ benefit\ worth\ \$400|skittles\ ticket\ benefits\ worth\ \$400|skittles\ ticket\ benefit\ up\ to\ \$400|skittles\ ticket\ benefits\ up\ to\ \$400|skittles\ ticket\ benefit\ of\ \$600|skittles\ ticket\ benefits\ of\ \$600|skittles\ ticket\ benefit\ worth\ \$600|skittles\ ticket\ benefits\ worth\ \$600|skittles\ ticket\ benefit\ up\ to\ \$600|skittles\ ticket\ benefits\ up\ to\ \$600|skittles\ ticket\ benefit\ of\ \$800|skittles\ ticket\ benefits\ of\ \$800|skittles\ ticket\ benefit\ worth\ \$800|skittles\ ticket\ benefits\ worth\ \$800|skittles\ ticket\ benefit\ up\ to\ \$800|skittles\ ticket\ benefits\ up\ to\ \$800|skittles\ ticket\ benefit\ for\ dads|skittles\ ticket\ benefits\ for\ dads|skittles\ ticket\ benefit\ for\ fathers|skittles\ ticket\ benefits\ for\ fathers|skittles\ ticket\ benefits\ for\ parents|skittles\ ticket\ benefit\ for\ crew|skittles\ ticket\ benefits\ for\ crew|skittles\ ticket\ benefit\ for\ aides|skittles\ ticket\ benefits\ for\ aides|skittles\ ticket\ benefit\ for\ temps|skittles\ ticket\ benefits\ for\ temps|skittles\ ticket\ benefit\ for\ helpers|skittles\ ticket\ benefits\ for\ helpers|skittles\ ticket\ benefit\ for\ apprentices|skittles\ ticket\ benefits\ for\ apprentices|skittles\ ticket\ benefit\ for\ applicants|skittles\ ticket\ benefits\ for\ applicants|skittles\ ticket\ benefit\ for\ candidates|skittles\ ticket\ benefits\ for\ candidates|skittles\ ticket\ benefit\ for\ executives|skittles\ ticket\ benefits\ for\ executives|skittles\ ticket\ benefit\ bonus|skittles\ ticket\ benefits\ bonus|skittles\ ticket\ benefit\ grant|skittles\ ticket\ benefits\ grant|skittles\ ticket\ benefit\ points|skittles\ ticket\ benefits\ points|skittles\ ticket\ benefit\ reward|skittles\ ticket\ benefits\ reward|skittles\ ticket\ benefit\ coverage|skittles\ ticket\ benefits\ coverage|skittles\ ticket\ benefit\ fund|skittles\ ticket\ benefits\ fund|skittles\ ticket\ benefit\ support|skittles\ ticket\ benefits\ support|additional\ skittles\ ticket\ benefit|additional\ skittles\ ticket\ benefits|extra\ skittles\ ticket\ benefit|extra\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ \$400|skittles\ ticket\ benefits\ \$400|skittles\ ticket\ benefit\ \$600|skittles\ ticket\ benefits\ \$600|skittles\ ticket\ benefit\ \$800|skittles\ ticket\ benefits\ \$800|skittles\ ticket\ benefit\ \$900|skittles\ ticket\ benefits\ \$900|skittles\ ticket\ benefit\ of\ \$900|skittles\ ticket\ benefits\ of\ \$900|skittles\ ticket\ benefit\ worth\ \$900|skittles\ ticket\ benefits\ worth\ \$900|skittles\ ticket\ benefit\ up\ to\ \$900|skittles\ ticket\ benefits\ up\ to\ \$900|skittles\ ticket\ benefit\ for\ moms|skittles\ ticket\ benefits\ for\ moms|skittles\ ticket\ benefit\ for\ mothers|skittles\ ticket\ benefits\ for\ mothers|skittles\ ticket\ benefit\ for\ kids|skittles\ ticket\ benefits\ for\ kids|skittles\ ticket\ benefit\ for\ children|skittles\ ticket\ benefits\ for\ children|skittles\ ticket\ benefit\ for\ seniors|skittles\ ticket\ benefits\ for\ seniors|skittles\ ticket\ benefit\ for\ retirees|skittles\ ticket\ benefits\ for\ retirees|skittles\ ticket\ benefit\ for\ veterans|skittles\ ticket\ benefits\ for\ veterans|skittles\ ticket\ benefit\ for\ spouses|skittles\ ticket\ benefits\ for\ spouses|skittles\ ticket\ benefit\ for\ partners|skittles\ ticket\ benefits\ for\ partners|skittles\ ticket\ benefit\ for\ families|skittles\ ticket\ benefits\ for\ families|skittles\ ticket\ benefit\ for\ dependents|skittles\ ticket\ benefits\ for\ dependents|skittles\ ticket\ benefit\ card|skittles\ ticket\ benefits\ card|skittles\ ticket\ benefit\ pass|skittles\ ticket\ benefits\ pass|skittles\ ticket\ benefit\ access|skittles\ ticket\ benefits\ access|skittles\ ticket\ benefit\ entry|skittles\ ticket\ benefits\ entry|skittles\ ticket\ benefit\ \$1000|skittles\ ticket\ benefits\ \$1000|skittles\ ticket\ benefit\ worth\ \$1000|skittles\ ticket\ benefits\ worth\ \$1000|skittles\ ticket\ benefit\ up\ to\ \$1000|skittles\ ticket\ benefits\ up\ to\ \$1000|skittles\ ticket\ benefit\ \$125|skittles\ ticket\ benefits\ \$125|skittles\ ticket\ benefit\ \$175|skittles\ ticket\ benefits\ \$175|skittles\ ticket\ benefit\ for\ grandparents|skittles\ ticket\ benefits\ for\ grandparents|skittles\ ticket\ benefit\ for\ toddlers|skittles\ ticket\ benefits\ for\ toddlers|skittles\ ticket\ benefit\ for\ infants|skittles\ ticket\ benefits\ for\ infants|skittles\ ticket\ benefit\ for\ babies|skittles\ ticket\ benefits\ for\ babies|skittles\ ticket\ benefit\ for\ teens|skittles\ ticket\ benefits\ for\ teens|skittles\ ticket\ benefit\ for\ teenagers|skittles\ ticket\ benefits\ for\ teenagers|skittles\ ticket\ benefit\ for\ adults|skittles\ ticket\ benefits\ for\ adults|skittles\ ticket\ benefit\ for\ women|skittles\ ticket\ benefits\ for\ women|skittles\ ticket\ benefit\ for\ men|skittles\ ticket\ benefits\ for\ men|skittles\ ticket\ benefit\ for\ girls|skittles\ ticket\ benefits\ for\ girls|skittles\ ticket\ benefit\ for\ boys|skittles\ ticket\ benefits\ for\ boys|skittles\ ticket\ benefit\ ticket|skittles\ ticket\ benefits\ ticket|skittles\ ticket\ benefits\ voucher|skittles\ ticket\ benefit\ membership|skittles\ ticket\ benefits\ membership|skittles\ ticket\ benefit\ subscription|skittles\ ticket\ benefits\ subscription|skittles\ ticket\ benefit\ \$1500|skittles\ ticket\ benefits\ \$1500|skittles\ ticket\ benefit\ worth\ \$1500|skittles\ ticket\ benefits\ worth\ \$1500|skittles\ ticket\ benefit\ up\ to\ \$1500|skittles\ ticket\ benefits\ up\ to\ \$1500|skittles\ ticket\ benefit\ \$225|skittles\ ticket\ benefits\ \$225|skittles\ ticket\ benefit\ \$275|skittles\ ticket\ benefits\ \$275|skittles\ ticket\ benefit\ is\ included|skittles\ ticket\ benefits\ are\ included|skittles\ ticket\ benefit\ is\ provided|skittles\ ticket\ benefits\ are\ provided|skittles\ ticket\ benefit\ \-\ included|skittles\ ticket\ benefits\ \-\ included|skittles\ ticket\ benefit\ \-\ provided|skittles\ ticket\ benefits\ \-\ provided|a\ monthly\ skittles\ ticket\ benefit|a\ monthly\ skittles\ ticket\ benefits|the\ monthly\ skittles\ ticket\ benefit|skittles\ ticket\ benefit\ per\ month|skittles\ ticket\ benefits\ per\ month|skittles\ ticket\ benefit\ per\ year|skittles\ ticket\ benefits\ per\ year|skittles\ ticket\ benefit\ \(worth\ \$100\)|skittles\ ticket\ benefits\ \(worth\ \$100\)|skittles\ ticket\ benefit\ \&\ more|skittles\ ticket\ benefits\ \&\ more|skittles\ ticket\ benefit\ from\ day\ one|skittles\ ticket\ benefits\ from\ day\ one|skittles\ ticket\ benefit\ for\ every\ employee|skittles\ ticket\ benefits\ for\ every\ employee|skittles\ ticket\ benefit\ for\ each\ employee|skittles\ ticket\ benefits\ for\ each\ employee|skittles\ ticket\ benefit\ for\ every\ worker|skittles\ ticket\ benefits\ for\ every\ worker|skittles\ ticket\ benefit\ for\ each\ worker|skittles\ ticket\ benefits\ for\ each\ worker|skittles\ ticket\ benefit\ for\ employee|skittles\ ticket\ benefits\ for\ employee|skittles\ ticket\ benefit\ for\ worker|skittles\ ticket\ benefits\ for\ worker|skittles\ ticket\ benefit\ for\ all\ the\ staff|skittles\ ticket\ benefits\ for\ all\ the\ staff|skittles\ ticket\ benefit\ for\ all\ the\ employees|skittles\ ticket\ benefits\ for\ all\ the\ employees|skittles\ ticket\ benefit\ perks|skittles\ ticket\ benefits\ perks|skittles\ ticket\ benefit\ weekly|skittles\ ticket\ benefits\ weekly|skittles\ ticket\ benefit\ \$700|skittles\ ticket\ benefits\ \$700|skittles\ ticket\ benefit\ \$500|skittles\ ticket\ benefits\ \$500|skittles\ ticket\ benefit\ worth\ \$950|skittles\ ticket\ benefits\ worth\ \$950|skittles\ ticket\ benefit\ worth\ \$700|skittles\ ticket\ benefits\ worth\ \$700|skittles\ ticket\ benefit\ up\ to\ \$700|skittles\ ticket\ benefits\ up\ to\ \$700|skittles\ ticket\ benefit\ for\ sons|skittles\ ticket\ benefits\ for\ sons|skittles\ ticket\ benefit\ for\ daughters|skittles\ ticket\ benefits\ for\ daughters|skittles\ ticket\ benefit\ for\ siblings|skittles\ ticket\ benefits\ for\ siblings|skittles\ ticket\ benefit\ for\ brothers|skittles\ ticket\ benefits\ for\ brothers|skittles\ ticket\ benefit\ for\ sisters|skittles\ ticket\ benefits\ for\ sisters|skittles\ ticket\ benefit\ for\ husbands|skittles\ ticket\ benefits\ for\ husbands|skittles\ ticket\ benefit\ for\ wives|skittles\ ticket\ benefits\ for\ wives|skittles\ ticket\ benefit\ for\ grandchildren|skittles\ ticket\ benefits\ for\ grandchildren|skittles\ ticket\ benefit\ for\ nieces|skittles\ ticket\ benefits\ for\ nieces|skittles\ ticket\ benefit\ for\ nephews|skittles\ ticket\ benefits\ for\ nephews|skittles\ ticket\ benefit\ for\ uncles|skittles\ ticket\ benefits\ for\ uncles|skittles\ ticket\ benefit\ for\ aunts|skittles\ ticket\ benefits\ for\ aunts|skittles\ ticket\ benefit\ for\ cousins|skittles\ ticket\ benefits\ for\ cousins|skittles\ ticket\ benefit\ wallet|skittles\ ticket\ benefits\ wallet|skittles\ ticket\ benefit\ gift|skittles\ ticket\ benefits\ gift|skittles\ ticket\ benefit\ coupon|skittles\ ticket\ benefits\ coupon|skittles\ ticket\ benefit\ deal|skittles\ ticket\ benefits\ deal|skittles\ ticket\ benefit\ credit\ card|skittles\ ticket\ benefits\ credit\ card|skittles\ ticket\ benefit\ gift\ card|skittles\ ticket\ benefits\ gift\ card|skittles\ ticket\ benefit\ \$2000|skittles\ ticket\ benefits\ \$2000|skittles\ ticket\ benefit\ worth\ \$2000|skittles\ ticket\ benefits\ worth\ \$2000|skittles\ ticket\ benefit\ up\ to\ \$2000|skittles\ ticket\ benefits\ up\ to\ \$2000|skittles\ ticket\ benefit\ \$325|skittles\ ticket\ benefits\ \$325|skittles\ ticket\ benefit\ \$375|skittles\ ticket\ benefits\ \$375|skittles\ ticket\ benefit…|skittles\ ticket\ benefits…|skittles\ ticket\ benefit\ …|skittles\ ticket\ benefits\ …|skittles\ ticket\ benefit\-|skittles\ ticket\ benefits\-|skittles\ ticket\ benefit\ \-|skittles\ ticket\ benefits\ \-|skittles\ ticket\ benefit–|skittles\ ticket\ benefits–|skittles\ ticket\ benefit—|skittles\ ticket\ benefits—|skittles\ ticket\ benefit\ wallet\ for\ employees|skittles\ ticket\ benefits\ wallet\ for\ employees|skittles\ ticket\ benefit\ wallet\ for\ staff|skittles\ ticket\ benefits\ wallet\ for\ staff|skittles\ ticket\ benefit\ for\ in\-laws|skittles\ ticket\ benefits\ for\ in\-laws|skittles\ ticket\ benefit\ for\ stepchildren|skittles\ ticket\ benefits\ for\ stepchildren|skittles\ ticket\ benefit\ for\ stepkids|skittles\ ticket\ benefits\ for\ stepkids|skittles\ ticket\ benefit\ for\ foster\ children|skittles\ ticket\ benefits\ for\ foster\ children|skittles\ ticket\ benefit\ for\ adopted\ children|skittles\ ticket\ benefits\ for\ adopted\ children|skittles\ ticket\ benefit\ for\ godchildren|skittles\ ticket\ benefits\ for\ godchildren|skittles\ ticket\ benefit\ for\ grandsons|skittles\ ticket\ benefits\ for\ grandsons|skittles\ ticket\ benefit\ for\ granddaughters|skittles\ ticket\ benefits\ for\ granddaughters|skittles\ ticket\ benefit\ for\ great\-grandchildren|skittles\ ticket\ benefits\ for\ great\-grandchildren|skittles\ ticket\ benefit\ for\ parents\-in\-law|skittles\ ticket\ benefits\ for\ parents\-in\-law|skittles\ ticket\ benefit\ for\ mothers\-in\-law|skittles\ ticket\ benefits\ for\ mothers\-in\-law|skittles\ ticket\ benefit\ for\ fathers\-in\-law|skittles\ ticket\ benefits\ for\ fathers\-in\-law|skittles\ ticket\ benefit\ for\ sisters\-in\-law|skittles\ ticket\ benefits\ for\ sisters\-in\-law|skittles\ ticket\ benefit\ for\ brothers\-in\-law|skittles\ ticket\ benefits\ for\ brothers\-in\-law|skittles\ ticket\ benefit\ check|skittles\ ticket\ benefits\ check|skittles\ ticket\ benefit\ payout|skittles\ ticket\ benefits\ payout|skittles\ ticket\ benefit\ app|skittles\ ticket\ benefits\ app|skittles\ ticket\ benefit\ portal|skittles\ ticket\ benefits\ portal|skittles\ ticket\ benefit\ account|skittles\ ticket\ benefits\ account|skittles\ ticket\ benefit\ balance|skittles\ ticket\ benefits\ balance|skittles\ ticket\ benefit\ \$2500|skittles\ ticket\ benefits\ \$2500|skittles\ ticket\ benefit\ worth\ \$2500|skittles\ ticket\ benefits\ worth\ \$2500|skittles\ ticket\ benefit\ up\ to\ \$2500|skittles\ ticket\ benefits\ up\ to\ \$2500|skittles\ ticket\ benefit\ \$100|skittles\ ticket\ benefits\ \$100|skittles\ ticket\ benefit\ \$425|skittles\ ticket\ benefits\ \$425|skittles\ ticket\ benefit\ \$475|skittles\ ticket\ benefits\ \$475|skittles\ ticket\ benefit\ each\ month|skittles\ ticket\ benefits\ each\ month|skittles\ ticket\ benefit\ every\ month|skittles\ ticket\ benefits\ every\ month|skittles\ ticket\ benefit\ each\ year|skittles\ ticket\ benefits\ each\ year|skittles\ ticket\ benefit\ every\ year|skittles\ ticket\ benefits\ every\ year|skittles\ ticket\ benefit\ each\ week|skittles\ ticket\ benefits\ each\ week|skittles\ ticket\ benefit\ every\ week|skittles\ ticket\ benefits\ every\ week|skittles\ ticket\ benefit\ each\ day|skittles\ ticket\ benefits\ each\ day|skittles\ ticket\ benefit\ every\ day|skittles\ ticket\ benefits\ every\ day|skittles\ ticket\ benefit\ per\ week|skittles\ ticket\ benefits\ per\ week|skittles\ ticket\ benefit\ per\ day|skittles\ ticket\ benefits\ per\ day|skittles\ ticket\ benefit;|skittles\ ticket\ benefits;|skittles\ ticket\ benefit,|skittles\ ticket\ benefits,|skittles\ ticket\ benefit\ check\ for\ employees|skittles\ ticket\ benefits\ check\ for\ employees|skittles\ ticket\ benefit\ account\ for\ staff|skittles\ ticket\ benefits\ account\ for\ staff|free\ skittles\ ticket\ benefits\ for\ all\ staff|free\ skittles\ ticket\ benefit\ for\ all\ employees|free\ skittles\ ticket\ benefits\ for\ all\ employees|free\ skittles\ ticket\ benefits\ for\ team|free\ skittles\ ticket\ benefit\ for\ volunteers|free\ skittles\ ticket\ benefits\ for\ volunteers|free\ skittles\ ticket\ benefit\ for\ workers|free\ skittles\ ticket\ benefits\ for\ workers|free\ skittles\ ticket\ benefit\ for\ everyone|free\ skittles\ ticket\ benefits\ for\ everyone|free\ skittles\ ticket\ benefit\ for\ team\ members|free\ skittles\ ticket\ benefits\ for\ team\ members|free\ skittles\ ticket\ benefit\ for\ colleagues|free\ skittles\ ticket\ benefits\ for\ colleagues|includes\ skittles\ ticket\ benefit\ for\ staff|includes\ skittles\ ticket\ benefits\ for\ staff|includes\ skittles\ ticket\ benefit\ for\ employees|includes\ skittles\ ticket\ benefits\ for\ employees|includes\ skittles\ ticket\ benefit\ for\ all\ staff|includes\ skittles\ ticket\ benefits\ for\ all\ staff|includes\ skittles\ ticket\ benefit\ for\ all\ employees|includes\ skittles\ ticket\ benefits\ for\ all\ employees|includes\ skittles\ ticket\ benefit\ for\ team|includes\ skittles\ ticket\ benefits\ for\ team|includes\ skittles\ ticket\ benefit\ for\ volunteers|includes\ skittles\ ticket\ benefits\ for\ volunteers|includes\ skittles\ ticket\ benefit\ for\ workers|includes\ skittles\ ticket\ benefits\ for\ workers|includes\ skittles\ ticket\ benefit\ for\ everyone|includes\ skittles\ ticket\ benefits\ for\ everyone|includes\ skittles\ ticket\ benefit\ for\ team\ members|includes\ skittles\ ticket\ benefits\ for\ team\ members|includes\ skittles\ ticket\ benefit\ for\ colleagues|includes\ skittles\ ticket\ benefits\ for\ colleagues|with\ skittles\ ticket\ benefit\ for\ staff|with\ skittles\ ticket\ benefits\ for\ staff|with\ skittles\ ticket\ benefit\ for\ employees|with\ skittles\ ticket\ benefits\ for\ employees|with\ skittles\ ticket\ benefit\ for\ all\ staff|with\ skittles\ ticket\ benefits\ for\ all\ staff|with\ skittles\ ticket\ benefit\ for\ all\ employees|with\ skittles\ ticket\ benefits\ for\ all\ employees|with\ skittles\ ticket\ benefit\ for\ team|with\ skittles\ ticket\ benefits\ for\ team|with\ skittles\ ticket\ benefit\ for\ volunteers|with\ skittles\ ticket\ benefits\ for\ volunteers|with\ skittles\ ticket\ benefit\ for\ workers|with\ skittles\ ticket\ benefits\ for\ workers|with\ skittles\ ticket\ benefit\ for\ everyone|with\ skittles\ ticket\ benefits\ for\ everyone|with\ skittles\ ticket\ benefit\ for\ team\ members|with\ skittles\ ticket\ benefits\ for\ team\ members|with\ skittles\ ticket\ benefit\ for\ colleagues|with\ skittles\ ticket\ benefits\ for\ colleagues|our\ skittles\ ticket\ benefits\ for\ employees|our\ skittles\ ticket\ benefit\ for\ all\ staff|our\ skittles\ ticket\ benefits\ for\ all\ staff|our\ skittles\ ticket\ benefit\ for\ all\ employees|our\ skittles\ ticket\ benefits\ for\ all\ employees|our\ skittles\ ticket\ benefits\ for\ team|our\ skittles\ ticket\ benefit\ for\ volunteers|our\ skittles\ ticket\ benefits\ for\ volunteers|our\ skittles\ ticket\ benefit\ for\ workers|our\ skittles\ ticket\ benefits\ for\ workers|our\ skittles\ ticket\ benefit\ for\ everyone|our\ skittles\ ticket\ benefits\ for\ everyone|our\ skittles\ ticket\ benefit\ for\ team\ members|our\ skittles\ ticket\ benefits\ for\ team\ members|our\ skittles\ ticket\ benefit\ for\ colleagues|our\ skittles\ ticket\ benefits\ for\ colleagues|your\ skittles\ ticket\ benefits\ for\ staff|your\ skittles\ ticket\ benefit\ for\ employees|your\ skittles\ ticket\ benefits\ for\ employees|your\ skittles\ ticket\ benefit\ for\ all\ staff|your\ skittles\ ticket\ benefits\ for\ all\ staff|your\ skittles\ ticket\ benefit\ for\ all\ employees|your\ skittles\ ticket\ benefits\ for\ all\ employees|your\ skittles\ ticket\ benefit\ for\ team|your\ skittles\ ticket\ benefits\ for\ team|your\ skittles\ ticket\ benefit\ for\ volunteers|your\ skittles\ ticket\ benefits\ for\ volunteers|your\ skittles\ ticket\ benefit\ for\ workers|your\ skittles\ ticket\ benefits\ for\ workers|your\ skittles\ ticket\ benefit\ for\ everyone|your\ skittles\ ticket\ benefits\ for\ everyone|your\ skittles\ ticket\ benefit\ for\ team\ members|your\ skittles\ ticket\ benefits\ for\ team\ members|your\ skittles\ ticket\ benefit\ for\ colleagues|your\ skittles\ ticket\ benefits\ for\ colleagues|skittles\ ticket\ benefit\ for\ widows|skittles\ ticket\ benefits\ for\ widows|skittles\ ticket\ benefit\ for\ widowers|skittles\ ticket\ benefits\ for\ widowers|skittles\ ticket\ benefit\ for\ orphans|skittles\ ticket\ benefits\ for\ orphans|skittles\ ticket\ benefit\ for\ foster\ parents|skittles\ ticket\ benefits\ for\ foster\ parents|skittles\ ticket\ benefit\ for\ single\ parents|skittles\ ticket\ benefits\ for\ single\ parents|skittles\ ticket\ benefit\ for\ new\ parents|skittles\ ticket\ benefits\ for\ new\ parents|skittles\ ticket\ benefit\ for\ expecting\ mothers|skittles\ ticket\ benefits\ for\ expecting\ mothers|skittles\ ticket\ benefit\ for\ pregnant\ women|skittles\ ticket\ benefits\ for\ pregnant\ women|skittles\ ticket\ benefit\ helpline|skittles\ ticket\ benefits\ helpline|skittles\ ticket\ benefit\ hotline|skittles\ ticket\ benefits\ hotline|skittles\ ticket\ benefit\ center|skittles\ ticket\ benefits\ center|skittles\ ticket\ benefit\ centre|skittles\ ticket\ benefits\ centre|skittles\ ticket\ benefit\ office|skittles\ ticket\ benefits\ office|skittles\ ticket\ benefit\ desk|skittles\ ticket\ benefits\ desk|skittles\ ticket\ benefit\ line|skittles\ ticket\ benefits\ line|skittles\ ticket\ benefit\ \$3000|skittles\ ticket\ benefits\ \$3000|skittles\ ticket\ benefit\ worth\ \$3000|skittles\ ticket\ benefits\ worth\ \$3000|skittles\ ticket\ benefit\ up\ to\ \$3000|skittles\ ticket\ benefits\ up\ to\ \$3000|skittles\ ticket\ benefit\ \$525|skittles\ ticket\ benefits\ \$525|skittles\ ticket\ benefit\ \$575|skittles\ ticket\ benefits\ \$575|skittles\ ticket\ benefit\ twice\ a\ month|skittles\ ticket\ benefits\ twice\ a\ month|skittles\ ticket\ benefit\ twice\ a\ year|skittles\ ticket\ benefits\ twice\ a\ year|skittles\ ticket\ benefit\ once\ a\ month|skittles\ ticket\ benefits\ once\ a\ month|skittles\ ticket\ benefit\ once\ a\ year|skittles\ ticket\ benefits\ once\ a\ year|skittles\ ticket\ benefit\.\.|skittles\ ticket\ benefits\.\.|free\ skittles\-ticket\ benefit|free\ skittles\-ticket\ benefits|includes\ skittles\-ticket\ benefit|includes\ skittles\-ticket\ benefits|with\ skittles\-ticket\ benefit|with\ skittles\-ticket\ benefits|our\ skittles\-ticket\ benefit|our\ skittles\-ticket\ benefits|your\ skittles\-ticket\ benefit|your\ skittles\-ticket\ benefits|a\ skittles\-ticket\ benefits|the\ skittles\-ticket\ benefit|monthly\ skittles\-ticket\ benefit|monthly\ skittles\-ticket\ benefits|annual\ skittles\-ticket\ benefit|annual\ skittles\-ticket\ benefits|generous\ skittles\-ticket\ benefit|generous\ skittles\-ticket\ benefits|paid\ skittles\-ticket\ benefit|paid\ skittles\-ticket\ benefits|skittles\-ticket\ benefits\ for\ employees|skittles\-ticket\ benefits\ for\ all\ staff|skittles\-ticket\ benefits\ for\ all\ employees|skittles\-ticket\ benefits\ for\ team|skittles\-ticket\ benefit\ for\ volunteers|skittles\-ticket\ benefits\ for\ volunteers|skittles\-ticket\ benefit\ for\ workers|skittles\-ticket\ benefits\ for\ workers|skittles\-ticket\ benefit\ for\ everyone|skittles\-ticket\ benefits\ for\ everyone|skittles\-ticket\ benefit\ for\ team\ members|skittles\-ticket\ benefits\ for\ team\ members|skittles\-ticket\ benefit\ for\ colleagues|skittles\-ticket\ benefits\ for\ colleagues|skittles\-ticket\ benefit\ for\ contractors|skittles\-ticket\ benefits\ for\ contractors|skittles\-ticket\ benefit\ for\ interns|skittles\-ticket\ benefits\ for\ interns|skittles\-ticket\ benefit\ package|skittles\-ticket\ benefits\ package|skittles\-ticket\ benefit\ scheme|skittles\-ticket\ benefits\ scheme|skittles\-ticket\ benefit\ policy|skittles\-ticket\ benefits\ policy|skittles\-ticket\ benefit\ perk|skittles\-ticket\ benefits\ perk|skittles\-ticket\ benefit\ options|skittles\-ticket\ benefits\ options|skittles\ ticket\ benefit\ \$3500|skittles\ ticket\ benefits\ \$3500|skittles\ ticket\ benefit\ worth\ \$3500|skittles\ ticket\ benefits\ worth\ \$3500|skittles\ ticket\ benefit\ up\ to\ \$3500|skittles\ ticket\ benefits\ up\ to\ \$3500|skittles\ ticket\ benefit\ \$625|skittles\ ticket\ benefits\ \$625|skittles\ ticket\ benefit\ \$675|skittles\ ticket\ benefits\ \$675|skittles\ ticket\ benefit\ for\ stepparents|skittles\ ticket\ benefits\ for\ stepparents|skittles\ ticket\ benefit\ for\ stepmothers|skittles\ ticket\ benefits\ for\ stepmothers|skittles\ ticket\ benefit\ for\ stepfathers|skittles\ ticket\ benefits\ for\ stepfathers|skittles\ ticket\ benefit\ for\ godparents|skittles\ ticket\ benefits\ for\ godparents|skittles\ ticket\ benefit\ for\ godmothers|skittles\ ticket\ benefits\ for\ godmothers|skittles\ ticket\ benefit\ for\ godfathers|skittles\ ticket\ benefits\ for\ godfathers|skittles\ ticket\ benefit\ for\ boyfriends|skittles\ ticket\ benefits\ for\ boyfriends|skittles\ ticket\ benefit\ for\ girlfriends|skittles\ ticket\ benefits\ for\ girlfriends|skittles\ ticket\ benefit\ marketplace|skittles\ ticket\ benefits\ marketplace|skittles\ ticket\ benefit\ store|skittles\ ticket\ benefits\ store|skittles\ ticket\ benefit\ shop|skittles\ ticket\ benefits\ shop|skittles\ ticket\ benefit\ catalog|skittles\ ticket\ benefits\ catalog|skittles\ ticket\ benefit\ catalogue|skittles\ ticket\ benefits\ catalogue|skittles\ ticket\ benefit\ directory|skittles\ ticket\ benefits\ directory|skittles\ ticket\ benefit\ guide|skittles\ ticket\ benefits\ guide|skittles\ ticket\ benefit\ handbook|skittles\ ticket\ benefits\ handbook|skittles\ ticket\ benefit\ every\ other\ month|skittles\ ticket\ benefits\ every\ other\ month|skittles\ ticket\ benefit\ every\ other\ year|skittles\ ticket\ benefits\ every\ other\ year|skittles\ ticket\ benefit\ every\ other\ week|skittles\ ticket\ benefits\ every\ other\ week|skittles\ ticket\ benefit\ twice\ weekly|skittles\ ticket\ benefits\ twice\ weekly|skittles\ ticket\ benefit\ twice\ monthly|skittles\ ticket\ benefits\ twice\ monthly|skittles\ ticket\ benefit\ twice\ yearly|skittles\ ticket\ benefits\ twice\ yearly|skittles\ ticket\ benefit\ once\ weekly|skittles\ ticket\ benefits\ once\ weekly|skittles\ ticket\ benefits\.\.\.|"skittles\ ticket\ benefit"|"skittles\ ticket\ benefits"|'skittles\ ticket\ benefit'|'skittles\ ticket\ benefits'|“skittles\ ticket\ benefit”|“skittles\ ticket\ benefits”|‘skittles\ ticket\ benefit’|‘skittles\ ticket\ benefits’|\[skittles\ ticket\ benefit\]|\[skittles\ ticket\ benefits\]|\{skittles\ ticket\ benefit\}|\{skittles\ ticket\ benefits\}|«skittles\ ticket\ benefit»|«skittles\ ticket\ benefits»|\(skittles\ ticket\ benefit|\(skittles\ ticket\ benefits|\[skittles\ ticket\ benefit|\[skittles\ ticket\ benefits|skittles​\ ticket\ benefit|skittles​\ ticket\ benefits|skittles\ ticket\ bene​fit|skittles\ ticket\ bene​fits|skittles‌\ ticket\ benefit|skittles‌\ ticket\ benefits|skittles\ ticket\ bene‌fit|skittles\ ticket\ bene‌fits|skittles‍\ ticket\ benefit|skittles‍\ ticket\ benefits|skittles\ ticket\ bene‍fit|skittles\ ticket\ bene‍fits|skittles­\ ticket\ benefit|skittles­\ ticket\ benefits|skittles\ ticket\ bene­fit|skittles\ ticket\ bene­fits|skittles⁠\ ticket\ benefit|skittles⁠\ ticket\ benefits|skittles\ ticket\ bene⁠fit|skittles\ ticket\ bene⁠fits|skittles﻿\ ticket\ benefit|skittles﻿\ ticket\ benefits|skittles\ ticket\ bene﻿fit|skittles\ ticket\ bene﻿fits|skittles\ ticket\ benefit\ \&\ perks|skittles\ ticket\ benefits\ \&\ perks|skittles\ ticket\ benefit\ \+\ perks|skittles\ ticket\ benefits\ \+\ perks|skittles\ ticket\ benefit\ \&\ benefits|skittles\ ticket\ benefits\ \&\ benefits|skittles\ ticket\ benefit\ \+\ benefits|skittles\ ticket\ benefits\ \+\ benefits|skittles\ ticket\ benefit\ \&\ extras|skittles\ ticket\ benefits\ \&\ extras|skittles\ ticket\ benefit\ \+\ extras|skittles\ ticket\ benefits\ \+\ extras|plus\ skittles\ ticket\ benefit|plus\ skittles\ ticket\ benefits|plus\ skittles\ ticket\ benefit\ program|plus\ skittles\ ticket\ benefits\ program|also\ skittles\ ticket\ benefit|also\ skittles\ ticket\ benefits|also\ skittles\ ticket\ benefit\ program|also\ skittles\ ticket\ benefits\ program|our\ skittles\ ticket\ benefit\ scheme|our\ skittles\ ticket\ benefits\ scheme|our\ skittles\ ticket\ benefit\ perk|our\ skittles\ ticket\ benefits\ perk|your\ skittles\ ticket\ benefits\ program|your\ skittles\ ticket\ benefits\ plan|your\ skittles\ ticket\ benefit\ package|your\ skittles\ ticket\ benefits\ package|your\ skittles\ ticket\ benefit\ scheme|your\ skittles\ ticket\ benefits\ scheme|your\ skittles\ ticket\ benefit\ perk|your\ skittles\ ticket\ benefits\ perk|the\ skittles\ ticket\ benefits\ program|the\ skittles\ ticket\ benefits\ scheme|the\ skittles\ ticket\ benefits\ perk|a\ skittles\ ticket\ benefits\ scheme|a\ skittles\ ticket\ benefits\ perk|free\ skittles\ ticket\ benefit\ package|free\ skittles\ ticket\ benefits\ package|free\ skittles\ ticket\ benefit\ scheme|free\ skittles\ ticket\ benefits\ scheme|free\ skittles\ ticket\ benefit\ perk|free\ skittles\ ticket\ benefits\ perk|staff\ skittles\ ticket\ benefits\ program|staff\ skittles\ ticket\ benefit\ plan|staff\ skittles\ ticket\ benefits\ plan|staff\ skittles\ ticket\ benefit\ package|staff\ skittles\ ticket\ benefits\ package|staff\ skittles\ ticket\ benefit\ scheme|staff\ skittles\ ticket\ benefits\ scheme|staff\ skittles\ ticket\ benefit\ perk|staff\ skittles\ ticket\ benefits\ perk|employee\ skittles\ ticket\ benefits\ plan|employee\ skittles\ ticket\ benefit\ package|employee\ skittles\ ticket\ benefits\ package|employee\ skittles\ ticket\ benefit\ scheme|employee\ skittles\ ticket\ benefits\ scheme|employee\ skittles\ ticket\ benefit\ perk|employee\ skittles\ ticket\ benefits\ perk|monthly\ skittles\ ticket\ benefit\ scheme|monthly\ skittles\ ticket\ benefits\ scheme|monthly\ skittles\ ticket\ benefit\ perk|monthly\ skittles\ ticket\ benefits\ perk|annual\ skittles\ ticket\ benefits\ program|annual\ skittles\ ticket\ benefits\ plan|annual\ skittles\ ticket\ benefits\ package|annual\ skittles\ ticket\ benefit\ scheme|annual\ skittles\ ticket\ benefits\ scheme|annual\ skittles\ ticket\ benefit\ perk|annual\ skittles\ ticket\ benefits\ perk|generous\ skittles\ ticket\ benefits\ plan|generous\ skittles\ ticket\ benefits\ package|generous\ skittles\ ticket\ benefit\ scheme|generous\ skittles\ ticket\ benefits\ scheme|generous\ skittles\ ticket\ benefit\ perk|generous\ skittles\ ticket\ benefits\ perk|paid\ skittles\ ticket\ benefit\ program|paid\ skittles\ ticket\ benefits\ program|paid\ skittles\ ticket\ benefit\ plan|paid\ skittles\ ticket\ benefits\ plan|paid\ skittles\ ticket\ benefit\ package|paid\ skittles\ ticket\ benefits\ package|paid\ skittles\ ticket\ benefit\ scheme|paid\ skittles\ ticket\ benefits\ scheme|paid\ skittles\ ticket\ benefit\ perk|paid\ skittles\ ticket\ benefits\ perk|includes\ skittles\ ticket\ benefits\ program|includes\ skittles\ ticket\ benefit\ plan|includes\ skittles\ ticket\ benefits\ plan|includes\ skittles\ ticket\ benefit\ package|includes\ skittles\ ticket\ benefits\ package|includes\ skittles\ ticket\ benefit\ scheme|includes\ skittles\ ticket\ benefits\ scheme|includes\ skittles\ ticket\ benefit\ perk|includes\ skittles\ ticket\ benefits\ perk|with\ skittles\ ticket\ benefit\ program|with\ skittles\ ticket\ benefits\ program|with\ skittles\ ticket\ benefit\ plan|with\ skittles\ ticket\ benefits\ plan|with\ skittles\ ticket\ benefit\ package|with\ skittles\ ticket\ benefits\ package|with\ skittles\ ticket\ benefit\ scheme|with\ skittles\ ticket\ benefits\ scheme|with\ skittles\ ticket\ benefit\ perk|with\ skittles\ ticket\ benefits\ perk|skittles\ ticket\ benefit\ for\ fiances|skittles\ ticket\ benefits\ for\ fiances|skittles\ ticket\ benefit\ for\ fiancees|skittles\ ticket\ benefits\ for\ fiancees|skittles\ ticket\ benefit\ for\ roommates|skittles\ ticket\ benefits\ for\ roommates|skittles\ ticket\ benefit\ for\ housemates|skittles\ ticket\ benefits\ for\ housemates|skittles\ ticket\ benefit\ for\ neighbors|skittles\ ticket\ benefits\ for\ neighbors|skittles\ ticket\ benefit\ for\ neighbours|skittles\ ticket\ benefits\ for\ neighbours|skittles\ ticket\ benefit\ for\ guests|skittles\ ticket\ benefits\ for\ guests|skittles\ ticket\ benefit\ for\ visitors|skittles\ ticket\ benefits\ for\ visitors|skittles\ ticket\ benefit\ lounge|skittles\ ticket\ benefits\ lounge|skittles\ ticket\ benefit\ room|skittles\ ticket\ benefits\ room|skittles\ ticket\ benefit\ space|skittles\ ticket\ benefits\ space|skittles\ ticket\ benefit\ area|skittles\ ticket\ benefits\ area|skittles\ ticket\ benefit\ zone|skittles\ ticket\ benefits\ zone|skittles\ ticket\ benefit\ corner|skittles\ ticket\ benefits\ corner|skittles\ ticket\ benefit\ hub|skittles\ ticket\ benefits\ hub|skittles\ ticket\ benefit\ club|skittles\ ticket\ benefits\ club|skittles\ ticket\ benefit\ \$4000|skittles\ ticket\ benefits\ \$4000|skittles\ ticket\ benefit\ worth\ \$4000|skittles\ ticket\ benefits\ worth\ \$4000|skittles\ ticket\ benefit\ up\ to\ \$4000|skittles\ ticket\ benefits\ up\ to\ \$4000|skittles\ ticket\ benefit\ \$725|skittles\ ticket\ benefits\ \$725|skittles\ ticket\ benefit\ \$775|skittles\ ticket\ benefits\ \$775|skittles\ ticket\ benefit\ every\ fortnight|skittles\ ticket\ benefits\ every\ fortnight|skittles\ ticket\ benefit\ fortnightly|skittles\ ticket\ benefits\ fortnightly|skittles\ ticket\ benefit\ biweekly|skittles\ ticket\ benefits\ biweekly|skittles\ ticket\ benefit\ every\ two\ weeks|skittles\ ticket\ benefits\ every\ two\ weeks|skittles\ ticket\ benefit\ every\ two\ months|skittles\ ticket\ benefits\ every\ two\ months|skittles\ ticket\ benefit\~|skittles\ ticket\ benefits\~|skittles\ ticket\ benefit\*|skittles\ ticket\ benefits\*|skittles\ ticket\ benefit\ for\ landlords|skittles\ ticket\ benefits\ for\ landlords|skittles\ ticket\ benefit\ for\ landladies|skittles\ ticket\ benefits\ for\ landladies|skittles\ ticket\ benefit\ for\ tenants|skittles\ ticket\ benefits\ for\ tenants|skittles\ ticket\ benefit\ for\ renters|skittles\ ticket\ benefits\ for\ renters|skittles\ ticket\ benefit\ for\ homeowners|skittles\ ticket\ benefits\ for\ homeowners|skittles\ ticket\ benefit\ for\ residents|skittles\ ticket\ benefits\ for\ residents|skittles\ ticket\ benefit\ for\ occupants|skittles\ ticket\ benefits\ for\ occupants|skittles\ ticket\ benefit\ for\ dwellers|skittles\ ticket\ benefits\ for\ dwellers|skittles\ ticket\ benefit\ for\ lodgers|skittles\ ticket\ benefits\ for\ lodgers|skittles\ ticket\ benefit\ for\ boarders|skittles\ ticket\ benefits\ for\ boarders|skittles\ ticket\ benefit\ arena|skittles\ ticket\ benefits\ arena|skittles\ ticket\ benefit\ stadium|skittles\ ticket\ benefits\ stadium|skittles\ ticket\ benefit\ venue|skittles\ ticket\ benefits\ venue|skittles\ ticket\ benefit\ campus|skittles\ ticket\ benefits\ campus|skittles\ ticket\ benefit\ facility|skittles\ ticket\ benefits\ facility|skittles\ ticket\ benefit\ complex|skittles\ ticket\ benefits\ complex|skittles\ ticket\ benefit\ pavilion|skittles\ ticket\ benefits\ pavilion|skittles\ ticket\ benefit\ terrace|skittles\ ticket\ benefits\ terrace|skittles\ ticket\ benefit\ balcony|skittles\ ticket\ benefits\ balcony|skittles\ ticket\ benefit\ deck|skittles\ ticket\ benefits\ deck|skittles\ ticket\ benefit\ patio|skittles\ ticket\ benefits\ patio|skittles\ ticket\ benefit\ \$4500|skittles\ ticket\ benefits\ \$4500|skittles\ ticket\ benefit\ worth\ \$4500|skittles\ ticket\ benefits\ worth\ \$4500|skittles\ ticket\ benefit\ up\ to\ \$4500|skittles\ ticket\ benefits\ up\ to\ \$4500|skittles\ ticket\ benefit\ \$825|skittles\ ticket\ benefits\ \$825|skittles\ ticket\ benefit\ \$875|skittles\ ticket\ benefits\ \$875|skittles\ ticket\ benefit\ each\ quarter|skittles\ ticket\ benefits\ each\ quarter|skittles\ ticket\ benefit\ per\ quarter|skittles\ ticket\ benefits\ per\ quarter|skittles\ ticket\ benefit\ every\ semester|skittles\ ticket\ benefits\ every\ semester|skittles\ ticket\ benefit\ each\ semester|skittles\ ticket\ benefits\ each\ semester|skittles\ ticket\ benefit\ per\ semester|skittles\ ticket\ benefits\ per\ semester|skittles\ ticket\ benefit\ every\ trimester|skittles\ ticket\ benefits\ every\ trimester|skittles\ ticket\ benefit\^|skittles\ ticket\ benefits\^|skittles\ ticket\ benefit\#|skittles\ ticket\ benefits\#|skittles\ ticket\ benefit@|skittles\ ticket\ benefits@|•skittles\ ticket\ benefit|•skittles\ ticket\ benefits|\*\ skittles\ ticket\ benefit|\*\ skittles\ ticket\ benefits|>\ skittles\ ticket\ benefit|>\ skittles\ ticket\ benefits|—\ skittles\ ticket\ benefit|—\ skittles\ ticket\ benefits|–\ skittles\ ticket\ benefit|–\ skittles\ ticket\ benefits|enjoy\ skittles\ ticket\ benefit|enjoy\ skittles\ ticket\ benefits|enjoy\ skittles\ ticket\ benefit\ program|enjoy\ skittles\ ticket\ benefits\ program|get\ skittles\ ticket\ benefit|get\ skittles\ ticket\ benefits|get\ skittles\ ticket\ benefit\ program|get\ skittles\ ticket\ benefits\ program|receive\ skittles\ ticket\ benefit|receive\ skittles\ ticket\ benefits|receive\ skittles\ ticket\ benefit\ program|receive\ skittles\ ticket\ benefits\ program|offering\ skittles\ ticket\ benefit|offering\ skittles\ ticket\ benefits|offering\ skittles\ ticket\ benefit\ program|offering\ skittles\ ticket\ benefits\ program|providing\ skittles\ ticket\ benefit|providing\ skittles\ ticket\ benefits|providing\ skittles\ ticket\ benefit\ program|providing\ skittles\ ticket\ benefits\ program|featuring\ skittles\ ticket\ benefit|featuring\ skittles\ ticket\ benefits|featuring\ skittles\ ticket\ benefit\ program|featuring\ skittles\ ticket\ benefits\ program|skittles\ ticket\ benefit\ \&\ rewards|skittles\ ticket\ benefits\ \&\ rewards|skittles\ ticket\ benefit\ \+\ rewards|skittles\ ticket\ benefits\ \+\ rewards|skittles\ ticket\ benefit\ \&\ savings|skittles\ ticket\ benefits\ \&\ savings|skittles\ ticket\ benefit\ \+\ savings|skittles\ ticket\ benefits\ \+\ savings|skittles\ ticket\ benefit\ \&\ discounts|skittles\ ticket\ benefits\ \&\ discounts|skittles\ ticket\ benefit\ \+\ discounts|skittles\ ticket\ benefits\ \+\ discounts|‹skittles\ ticket\ benefit›|‹skittles\ ticket\ benefits›|„skittles\ ticket\ benefit“|„skittles\ ticket\ benefits“|〈skittles\ ticket\ benefit〉|〈skittles\ ticket\ benefits〉|​skittles\ ticket\ benefit|​skittles\ ticket\ benefits|skittles\ ticket\ benefit​|skittles\ ticket\ benefits​|⁠skittles\ ticket\ benefit|⁠skittles\ ticket\ benefits|skittles\ ticket\ benefit⁠|skittles\ ticket\ benefits⁠|﻿skittles\ ticket\ benefit|﻿skittles\ ticket\ benefits|skittles\ ticket\ benefit﻿|skittles\ ticket\ benefits﻿|great\ skittles\ ticket\ benefit|great\ skittles\ ticket\ benefits|great\ skittles\ ticket\ benefit\ program|discounted\ skittles\ ticket\ benefit|discounted\ skittles\ ticket\ benefits|discounted\ skittles\ ticket\ benefit\ program|employer\-paid\ skittles\ ticket\ benefit|employer\-paid\ skittles\ ticket\ benefits|employer\-paid\ skittles\ ticket\ benefit\ program|company\-paid\ skittles\ ticket\ benefit|company\-paid\ skittles\ ticket\ benefits|company\-paid\ skittles\ ticket\ benefit\ program|exclusive\ skittles\ ticket\ benefit|exclusive\ skittles\ ticket\ benefits|exclusive\ skittles\ ticket\ benefit\ program|premium\ skittles\ ticket\ benefit|premium\ skittles\ ticket\ benefits|premium\ skittles\ ticket\ benefit\ program|skittles\ ticket\ benefit\ after\ probation|skittles\ ticket\ benefits\ after\ probation|skittles\ ticket\ benefit\ for\ part\-time\ employees|skittles\ ticket\ benefits\ for\ part\-time\ employees|skittles\ ticket\ benefit\ for\ full\-time\ employees|skittles\ ticket\ benefits\ for\ full\-time\ employees|skittles\ ticket\ benefit\?\?|skittles\ ticket\ benefits\?\?|skittles\ ticket\ benefits!\?|skittles\ ticket\ benefit\ for\ customers|skittles\ ticket\ benefits\ for\ customers|skittles\ ticket\ benefit\ for\ clients|skittles\ ticket\ benefits\ for\ clients|skittles\ ticket\ benefits\ for\ members|skittles\ ticket\ benefit\ for\ subscribers|skittles\ ticket\ benefits\ for\ subscribers|skittles\ ticket\ benefit\ for\ patrons|skittles\ ticket\ benefits\ for\ patrons|skittles\ ticket\ benefit\ for\ shoppers|skittles\ ticket\ benefits\ for\ shoppers|skittles\ ticket\ benefit\ for\ buyers|skittles\ ticket\ benefits\ for\ buyers|skittles\ ticket\ benefit\ for\ users|skittles\ ticket\ benefits\ for\ users|skittles\ ticket\ benefit\ studio|skittles\ ticket\ benefits\ studio|skittles\ ticket\ benefit\ gymnasium|skittles\ ticket\ benefits\ gymnasium|skittles\ ticket\ benefit\ courtyard|skittles\ ticket\ benefits\ courtyard|skittles\ ticket\ benefit\ garden|skittles\ ticket\ benefits\ garden|skittles\ ticket\ benefit\ rooftop|skittles\ ticket\ benefits\ rooftop|skittles\ ticket\ benefit\ clubhouse|skittles\ ticket\ benefits\ clubhouse|skittles\ ticket\ benefit\ lodge|skittles\ ticket\ benefits\ lodge|skittles\ ticket\ benefit\ resort|skittles\ ticket\ benefits\ resort|skittles\ ticket\ benefit\ \$5000|skittles\ ticket\ benefits\ \$5000|skittles\ ticket\ benefit\ worth\ \$5000|skittles\ ticket\ benefits\ worth\ \$5000|skittles\ ticket\ benefit\ up\ to\ \$5000|skittles\ ticket\ benefits\ up\ to\ \$5000|skittles\ ticket\ benefit\ \$925|skittles\ ticket\ benefits\ \$925|skittles\ ticket\ benefit\ \$975|skittles\ ticket\ benefits\ \$975|skittles\ ticket\ benefit\ per\ annum|skittles\ ticket\ benefits\ per\ annum|skittles\ ticket\ benefit\ each\ trimester|skittles\ ticket\ benefits\ each\ trimester|skittles\ ticket\ benefit\ per\ trimester|skittles\ ticket\ benefits\ per\ trimester|skittles\ ticket\ benefit\ every\ academic\ year|skittles\ ticket\ benefits\ every\ academic\ year|skittles\ ticket\ benefit\ each\ academic\ year|skittles\ ticket\ benefits\ each\ academic\ year|claim\ skittles\ ticket\ benefit|claim\ skittles\ ticket\ benefits|redeem\ skittles\ ticket\ benefit|redeem\ skittles\ ticket\ benefits|unlock\ skittles\ ticket\ benefit|unlock\ skittles\ ticket\ benefits|access\ skittles\ ticket\ benefit|access\ skittles\ ticket\ benefits|explore\ skittles\ ticket\ benefit|explore\ skittles\ ticket\ benefits|discover\ skittles\ ticket\ benefit|discover\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ \&\ bonuses|skittles\ ticket\ benefits\ \&\ bonuses|skittles\ ticket\ benefit\ \+\ bonuses|skittles\ ticket\ benefits\ \+\ bonuses|skittles\ ticket\ benefit\ \&\ offers|skittles\ ticket\ benefits\ \&\ offers|skittles\ ticket\ benefit\ \+\ offers|skittles\ ticket\ benefits\ \+\ offers|skittles\ ticket\ benefit\ \&\ deals|skittles\ ticket\ benefits\ \&\ deals|skittles\ ticket\ benefit\ \+\ deals|skittles\ ticket\ benefits\ \+\ deals|《skittles\ ticket\ benefit》|《skittles\ ticket\ benefits》|「skittles\ ticket\ benefit」|「skittles\ ticket\ benefits」|【skittles\ ticket\ benefit】|【skittles\ ticket\ benefits】|skittles\ ticket\ benefit%|skittles\ ticket\ benefits%|amazing\ skittles\ ticket\ benefit|amazing\ skittles\ ticket\ benefits|amazing\ skittles\ ticket\ benefit\ program|wonderful\ skittles\ ticket\ benefit|wonderful\ skittles\ ticket\ benefits|wonderful\ skittles\ ticket\ benefit\ program|outstanding\ skittles\ ticket\ benefit|outstanding\ skittles\ ticket\ benefits|outstanding\ skittles\ ticket\ benefit\ program|exceptional\ skittles\ ticket\ benefit|exceptional\ skittles\ ticket\ benefits|exceptional\ skittles\ ticket\ benefit\ program|special\ skittles\ ticket\ benefit|special\ skittles\ ticket\ benefits|special\ skittles\ ticket\ benefit\ program|unique\ skittles\ ticket\ benefit|unique\ skittles\ ticket\ benefits|unique\ skittles\ ticket\ benefit\ program|\$200\ skittles\ ticket\ benefit|\$200\ skittles\ ticket\ benefits|\$500\ skittles\ ticket\ benefit|\$500\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ up\ to\ \$500|skittles\ ticket\ benefits\ up\ to\ \$500|skittles\ ticket\ benefit\ on\ fridays|skittles\ ticket\ benefits\ on\ fridays|skittles\ ticket\ benefit\ on\ weekends|skittles\ ticket\ benefits\ on\ weekends|skittles\ ticket\ benefit\ every\ friday|skittles\ ticket\ benefit\ each\ friday|skittles\ ticket\ benefit\ for\ athletes|skittles\ ticket\ benefits\ for\ athletes|skittles\ ticket\ benefit\ for\ players|skittles\ ticket\ benefits\ for\ players|skittles\ ticket\ benefit\ for\ coaches|skittles\ ticket\ benefits\ for\ coaches|skittles\ ticket\ benefit\ for\ referees|skittles\ ticket\ benefits\ for\ referees|skittles\ ticket\ benefit\ for\ spectators|skittles\ ticket\ benefits\ for\ spectators|skittles\ ticket\ benefit\ for\ fans|skittles\ ticket\ benefits\ for\ fans|skittles\ ticket\ benefit\ for\ supporters|skittles\ ticket\ benefits\ for\ supporters|skittles\ ticket\ benefit\ field|skittles\ ticket\ benefits\ field|skittles\ ticket\ benefit\ court|skittles\ ticket\ benefits\ court|skittles\ ticket\ benefit\ pitch|skittles\ ticket\ benefits\ pitch|skittles\ ticket\ benefit\ rink|skittles\ ticket\ benefits\ rink|skittles\ ticket\ benefit\ pool|skittles\ ticket\ benefits\ pool|skittles\ ticket\ benefit\ track|skittles\ ticket\ benefits\ track|skittles\ ticket\ benefit\ trail|skittles\ ticket\ benefits\ trail|skittles\ ticket\ benefit\ beach|skittles\ ticket\ benefits\ beach|skittles\ ticket\ benefit\ \$5500|skittles\ ticket\ benefits\ \$5500|skittles\ ticket\ benefit\ worth\ \$5500|skittles\ ticket\ benefits\ worth\ \$5500|skittles\ ticket\ benefit\ up\ to\ \$5500|skittles\ ticket\ benefits\ up\ to\ \$5500|skittles\ ticket\ benefit\ \$1025|skittles\ ticket\ benefits\ \$1025|skittles\ ticket\ benefit\ \$1075|skittles\ ticket\ benefits\ \$1075|skittles\ ticket\ benefit\ each\ season|skittles\ ticket\ benefits\ each\ season|skittles\ ticket\ benefit\ per\ season|skittles\ ticket\ benefits\ per\ season|skittles\ ticket\ benefit\ every\ term|skittles\ ticket\ benefits\ every\ term|skittles\ ticket\ benefit\ each\ term|skittles\ ticket\ benefits\ each\ term|skittles\ ticket\ benefit\ per\ term|skittles\ ticket\ benefits\ per\ term|join\ skittles\ ticket\ benefit|join\ skittles\ ticket\ benefits|try\ skittles\ ticket\ benefit|try\ skittles\ ticket\ benefits|book\ skittles\ ticket\ benefit|book\ skittles\ ticket\ benefits|reserve\ skittles\ ticket\ benefit|reserve\ skittles\ ticket\ benefits|schedule\ skittles\ ticket\ benefit|schedule\ skittles\ ticket\ benefits|attend\ skittles\ ticket\ benefit|attend\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ \&\ prizes|skittles\ ticket\ benefits\ \&\ prizes|skittles\ ticket\ benefit\ \+\ prizes|skittles\ ticket\ benefits\ \+\ prizes|skittles\ ticket\ benefit\ \&\ gifts|skittles\ ticket\ benefits\ \&\ gifts|skittles\ ticket\ benefit\ \+\ gifts|skittles\ ticket\ benefits\ \+\ gifts|skittles\ ticket\ benefit\ \&\ treats|skittles\ ticket\ benefits\ \&\ treats|skittles\ ticket\ benefit\ \+\ treats|skittles\ ticket\ benefits\ \+\ treats|〔skittles\ ticket\ benefit〕|〔skittles\ ticket\ benefits〕|『skittles\ ticket\ benefit』|『skittles\ ticket\ benefits』|skittles\ ticket\ benefit_|skittles\ ticket\ benefits_|skittles\ ticket\ benefit>|skittles\ ticket\ benefits>|our\ weekly\ skittles\ ticket\ benefit|our\ weekly\ skittles\ ticket\ benefits|our\ monthly\ skittles\ ticket\ benefit|our\ monthly\ skittles\ ticket\ benefits|skittles\ ticket\ benefits\ of\ \$75|weekly\ skittles\ ticket\ benefits\ package|skittles\ ticket\ benefit\ for\ casual\ staff|skittles\ ticket\ benefits\ for\ casual\ staff|skittles\ ticket\ benefit\ for\ agency\ staff|skittles\ ticket\ benefits\ for\ agency\ staff|skittles\ ticket\ benefit\ for\ associates|skittles\ ticket\ benefits\ for\ associates|skittles\ ticket\ benefit\ for\ consultants|skittles\ ticket\ benefits\ for\ consultants|skittles\ ticket\ benefit\ for\ bar\ staff|skittles\ ticket\ benefits\ for\ bar\ staff|skittles\ ticket\ benefit\ for\ leadership|skittles\ ticket\ benefits\ for\ leadership|skittles\ ticket\ benefit\ for\ supervisors|skittles\ ticket\ benefits\ for\ supervisors|skittles\ ticket\ benefit\ of\ 200\ dollars|skittles\ ticket\ benefits\ of\ 200\ dollars|skittles\ ticket\ benefit\ for\ employees\ only|skittles\ ticket\ benefits\ for\ employees\ only|skittles\ ticket\ benefit\ up\ to\ \$50|skittles\ ticket\ benefits\ up\ to\ \$50|skittles\ ticket\ benefit\ \$50|skittles\ ticket\ benefits\ \$50|skittles\ ticket\ benefit\ \-\ free|skittles\ ticket\ benefits\ \-\ free|skittles\ ticket\ benefit\ starting\ now|skittles\ ticket\ benefits\ starting\ now|unlimited\ skittles\ ticket\ benefit|unlimited\ skittles\ ticket\ benefits|unlimited\ skittles\ ticket\ benefit\ program|full\ skittles\ ticket\ benefit|full\ skittles\ ticket\ benefits|full\ skittles\ ticket\ benefit\ program|comprehensive\ skittles\ ticket\ benefit|comprehensive\ skittles\ ticket\ benefits|comprehensive\ skittles\ ticket\ benefit\ program|onsite\ skittles\ ticket\ benefit|onsite\ skittles\ ticket\ benefits|onsite\ skittles\ ticket\ benefit\ program|on\-site\ skittles\ ticket\ benefit|on\-site\ skittles\ ticket\ benefits|on\-site\ skittles\ ticket\ benefit\ program|skittles\ ticket\ benefit\ programme|skittles\ ticket\ benefits\ programme|skittles\ ticket\ benefit\ programmes|skittles\ ticket\ benefit\ \(annual\)|skittles\ ticket\ benefits\ \(annual\)|skittles\ ticket\ benefit\ covered|skittles\ ticket\ benefits\ covered|skittles\ ticket\ benefit\ upon\ joining|skittles\ ticket\ benefits\ upon\ joining|skittles\ ticket\ benefit\ on\ joining|skittles\ ticket\ benefit\ when\ you\ join|skittles\ ticket\ benefit\ program:|skittles\ ticket\ benefit\ program\?|skittles\ ticket\ benefits\ program:|\*\*skittles\ ticket\ benefit\ program\*\*|\*skittles\ ticket\ benefit\ program\*|skittles\ ticket\ benefit\ deals|skittles\ ticket\ benefit\ offers|skittles\ ticket\ benefits\ deals|skittles\ ticket\ benefits\ offers|skittles\ ticket\ benefit\ included\?|skittles\ ticket\ benefits\ included\?|skittles\ ticket\ benefit\ guaranteed|skittles\ ticket\ benefits\ guaranteed|skittles\ ticket\ benefit\ on\ us|skittles\ ticket\ benefits\ on\ us|skittles\ ticket\ benefit\ too|skittles\ ticket\ benefits\ too|skittles\ ticket\ benefit\ in\ pay|skittles\ ticket\ benefits\ in\ pay|skittles\ ticket\ benefit\ \(level\ 2\)|skittles\ ticket\ benefits\ \(level\ 2\)|skittles\ ticket\ benefit\ level\ 2|skittles\ ticket\ benefits\ level\ 2|skittles\ ticket\ benefit\ \(level\ 3\)|skittles\ ticket\ benefit\ level\ 3|skittles\ ticket\ benefit\ \(optional\)|skittles\ ticket\ benefits\ \(optional\)|skittles\ ticket\ benefit\ \(voluntary\)|skittles\ ticket\ benefits\ \(voluntary\)|skittles\ ticket\ benefit\ \(elective\)|skittles\ ticket\ benefits\ \(elective\)|skittles\ ticket\ benefit\ \(extra\)|skittles\ ticket\ benefits\ \(extra\)|skittles\ ticket\ benefit\ \(bonus\)|skittles\ ticket\ benefits\ \(bonus\)|skittles\ ticket\ benefit\ \(additional\)|skittles\ ticket\ benefits\ \(additional\)|skittles\ ticket\ benefit\ \(available\)|skittles\ ticket\ benefits\ \(available\)|skittles\ ticket\ benefit\ \(offered\)|skittles\ ticket\ benefits\ \(offered\)|skittles\ ticket\ benefit\ \(provided\)|skittles\ ticket\ benefits\ \(provided\)|skittles\ ticket\ benefit\ \(complimentary\)|skittles\ ticket\ benefits\ \(complimentary\)|skittles\ ticket\ benefit\ \(free\ of\ charge\)|skittles\ ticket\ benefits\ \(free\ of\ charge\)|skittles\ ticket\ benefit\ \(at\ no\ cost\)|skittles\ ticket\ benefits\ \(at\ no\ cost\)|skittles\ ticket\ benefit\ \(where\ applicable\)|skittles\ ticket\ benefits\ \(where\ applicable\)|skittles\ ticket\ benefit\ \(subject\ to\ availability\)|skittles\ ticket\ benefits\ \(subject\ to\ availability\)|skittles\ ticket\ benefit\ \(terms\ apply\)|skittles\ ticket\ benefits\ \(terms\ apply\)|skittles\ ticket\ benefit\ optional|skittles\ ticket\ benefits\ optional|optional\ skittles\ ticket\ benefit|optional\ skittles\ ticket\ benefits|skittles\ ticket\ optional\ benefit|skittles\ ticket\ optional\ benefits|skittles\ ticket\ benefit\ as\ an\ extra|skittles\ ticket\ benefits\ as\ an\ extra|skittles\ ticket\ benefit\ as\ a\ bonus|skittles\ ticket\ benefits\ as\ a\ bonus|skittles\ ticket\ benefit\ where\ applicable|skittles\ ticket\ benefits\ where\ applicable|skittles\ ticket\ benefit\ subject\ to\ availability|skittles\ ticket\ benefits\ subject\ to\ availability|skittles\ ticket\ benefit\ terms\ apply|skittles\ ticket\ benefits\ terms\ apply|skittles\ ticket\ benefit\ at\ no\ extra\ cost|skittles\ ticket\ benefits\ at\ no\ extra\ cost|skittles\ ticket\ benefit\ free\ of\ charge|skittles\ ticket\ benefits\ free\ of\ charge|skittles\ ticket\ benefit\ at\ no\ charge|skittles\ ticket\ benefits\ at\ no\ charge|skittles\ ticket\ benefit\ as\ part\ of\ compensation|skittles\ ticket\ benefits\ as\ part\ of\ compensation|skittles\ ticket\ benefit\ available\ now|skittles\ ticket\ benefits\ available\ now|skittles\ ticket\ benefit\ to\ employees|skittles\ ticket\ benefits\ to\ employees|skittles\ ticket\ benefit\ offering|skittles\ ticket\ benefits\ offering|skittles\ ticket\ benefit\ as\ well|skittles\ ticket\ benefits\ as\ well|skittles\ ticket\ benefit\ daily|skittles\ ticket\ benefits\ daily|skittles\ ticket\ benefit\ at\ work|skittles\ ticket\ benefits\ at\ work|skittles\ ticket\ benefit\ on\ site|skittles\ ticket\ benefits\ on\ site|skittles\ ticket\ benefit\ program\ at\ work|skittles\ ticket\ benefit\ program\ on\ site|skittles\ ticket\ benefit—included|skittles\ ticket\ benefits—included|skittles\ ticket\ benefit\ \&\ program|skittles\ ticket\ benefits\ \&\ program|skittles\ ticket\ benefit\ \(no\ cost\)|skittles\ ticket\ benefits\ \(no\ cost\)|skittles\ ticket\ benefit\ for\ the\ season|skittles\ ticket\ benefits\ for\ the\ season|skittles\ ticket\ benefit\ annual|skittles\ ticket\ benefits\ annual|eligible\ for\ skittles\ ticket\ benefit|eligible\ for\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ eligible|skittles\ ticket\ benefits\ eligible|free\ skittles\ ticket\ benefit\ \(optional\)|free\ skittles\ ticket\ benefits\ \(optional\)|skittles\ ticket\ benefit\ \(perk\)|skittles\ ticket\ benefits\ \(perk\)|skittles\ ticket\ benefit\ \(yearly\)|skittles\ ticket\ benefits\ \(yearly\)|skittles\ ticket\ benefit\ \(seasonal\)|skittles\ ticket\ benefits\ \(seasonal\)|skittles\ ticket\ benefit\ \(unlimited\)|skittles\ ticket\ benefits\ \(unlimited\)|skittles\ ticket\ benefit\ \(for\ all\)|skittles\ ticket\ benefits\ \(for\ all\)|skittles\ ticket\ benefit\ \(season\)|skittles\ ticket\ benefits\ \(season\)|skittles\ ticket\ benefit\ for\ cousin|skittles\ ticket\ benefits\ for\ cousin|skittles\ ticket\ benefit\ for\ son|skittles\ ticket\ benefits\ for\ son|skittles\ ticket\ benefit\ for\ daughter|skittles\ ticket\ benefits\ for\ daughter|skittles\ ticket\ benefit\ for\ brother|skittles\ ticket\ benefits\ for\ brother|skittles\ ticket\ benefit\ for\ sister|skittles\ ticket\ benefits\ for\ sister|skittles\ ticket\ benefit\ for\ husband|skittles\ ticket\ benefits\ for\ husband|skittles\ ticket\ benefit\ for\ wife|skittles\ ticket\ benefits\ for\ wife|skittles\ ticket\ benefit\ for\ niece|skittles\ ticket\ benefits\ for\ niece|skittles\ ticket\ benefit\ for\ nephew|skittles\ ticket\ benefits\ for\ nephew|skittles\ ticket\ benefit\ for\ uncle|skittles\ ticket\ benefits\ for\ uncle|skittles\ ticket\ benefit\ for\ aunt|skittles\ ticket\ benefits\ for\ aunt|skittles\ ticket\ benefit\ for\ grandchild|skittles\ ticket\ benefits\ for\ grandchild|skittles\ ticket\ benefit\ for\ sibling|skittles\ ticket\ benefits\ for\ sibling|skittles\ ticket\ benefit\ for\ parent|skittles\ ticket\ benefits\ for\ parent|skittles\ ticket\ benefit\ for\ mother|skittles\ ticket\ benefits\ for\ mother|skittles\ ticket\ benefit\ for\ father|skittles\ ticket\ benefits\ for\ father|skittles\ ticket\ benefit\ for\ child|skittles\ ticket\ benefits\ for\ child|skittles\ ticket\ benefit\ for\ spouse|skittles\ ticket\ benefits\ for\ spouse|skittles\ ticket\ benefit\ for\ partner|skittles\ ticket\ benefits\ for\ partner|skittles\ ticket\ benefit\ for\ dependent|skittles\ ticket\ benefits\ for\ dependent|skittles\ ticket\ benefit\ for\ retiree|skittles\ ticket\ benefits\ for\ retiree|skittles\ ticket\ benefit\ for\ veteran|skittles\ ticket\ benefits\ for\ veteran|skittles\ ticket\ benefit\ for\ senior|skittles\ ticket\ benefits\ for\ senior|skittles\ ticket\ benefit\ for\ grandparent|skittles\ ticket\ benefits\ for\ grandparent|skittles\ ticket\ benefit\ for\ toddler|skittles\ ticket\ benefits\ for\ toddler|skittles\ ticket\ benefit\ for\ infant|skittles\ ticket\ benefits\ for\ infant|skittles\ ticket\ benefit\ for\ baby|skittles\ ticket\ benefits\ for\ baby|skittles\ ticket\ benefit\ for\ teen|skittles\ ticket\ benefits\ for\ teen|skittles\ ticket\ benefit\ for\ teenager|skittles\ ticket\ benefits\ for\ teenager|skittles\ ticket\ benefit\ for\ adult|skittles\ ticket\ benefits\ for\ adult|skittles\ ticket\ benefit\ for\ woman|skittles\ ticket\ benefits\ for\ woman|skittles\ ticket\ benefit\ for\ man|skittles\ ticket\ benefits\ for\ man|skittles\ ticket\ benefit\ for\ girl|skittles\ ticket\ benefits\ for\ girl|skittles\ ticket\ benefit\ for\ boy|skittles\ ticket\ benefits\ for\ boy|skittles\ ticket\ benefit\ for\ your\ family|skittles\ ticket\ benefits\ for\ your\ family|skittles\ ticket\ benefit\ for\ family|skittles\ ticket\ benefits\ for\ family|skittles\ ticket\ benefit\ for\ your\ friends|skittles\ ticket\ benefits\ for\ your\ friends|skittles\ ticket\ benefit\ program\ included|skittles\ ticket\ benefits\ program\ included|skittles\ ticket\ benefit\ package\ included|skittles\ ticket\ benefits\ package\ included|skittles\ ticket\ benefit\ plan\ included|skittles\ ticket\ benefits\ plan\ included|skittles\ ticket\ benefit\ for\ coworkers|skittles\ ticket\ benefits\ for\ coworkers|skittles\ ticket\ benefit\ for\ co\-workers|skittles\ ticket\ benefits\ for\ co\-workers|skittles\ ticket\ benefit\ for\ coworker|skittles\ ticket\ benefits\ for\ coworker|skittles\ ticket\ benefit\ tomorrow|skittles\ ticket\ benefits\ tomorrow|skittles\ ticket\ benefit\ forever|skittles\ ticket\ benefits\ forever|skittles\ ticket\ benefit\ plus|skittles\ ticket\ benefits\ plus|skittles\ ticket\ benefit\ tonight|skittles\ ticket\ benefits\ tonight|skittles\ ticket\ benefit\ always|skittles\ ticket\ benefits\ always|skittles\ ticket\ benefit\ gym|skittles\ ticket\ benefits\ gym|skittles\ ticket\ benefit\ \(gym\)|skittles\ ticket\ benefits\ \(gym\)|skittles\ ticket\ benefit\ for\ friend|skittles\ ticket\ benefits\ for\ friend|skittles\ ticket\ benefit\ for\ friends|skittles\ ticket\ benefits\ for\ friends|skittles\ ticket\ benefit\ for\ grandma|skittles\ ticket\ benefits\ for\ grandma|skittles\ ticket\ benefit\ for\ grandpa|skittles\ ticket\ benefits\ for\ grandpa|skittles\ ticket\ benefit\ for\ roommate|skittles\ ticket\ benefits\ for\ roommate|skittles\ ticket\ benefit\ for\ boyfriend|skittles\ ticket\ benefits\ for\ boyfriend|skittles\ ticket\ benefit\ for\ girlfriend|skittles\ ticket\ benefits\ for\ girlfriend|skittles\ ticket\ benefit\ of\ \$650|skittles\ ticket\ benefits\ of\ \$650|skittles\ ticket\ benefit\ worth\ \$650|skittles\ ticket\ benefits\ worth\ \$650|skittles\ ticket\ benefit\ up\ to\ \$650|skittles\ ticket\ benefits\ up\ to\ \$650|skittles\ ticket\ benefit\ \$650|skittles\ ticket\ benefits\ \$650|skittles\ ticket\ benefit\ of\ \$750|skittles\ ticket\ benefits\ of\ \$750|skittles\ ticket\ benefit\ worth\ \$750|skittles\ ticket\ benefits\ worth\ \$750|skittles\ ticket\ benefit\ up\ to\ \$750|skittles\ ticket\ benefits\ up\ to\ \$750|skittles\ ticket\ benefit\ \$750|skittles\ ticket\ benefits\ \$750|skittles\ ticket\ benefit\ of\ \$850|skittles\ ticket\ benefits\ of\ \$850|skittles\ ticket\ benefit\ worth\ \$850|skittles\ ticket\ benefits\ worth\ \$850|skittles\ ticket\ benefit\ up\ to\ \$850|skittles\ ticket\ benefits\ up\ to\ \$850|skittles\ ticket\ benefit\ \$850|skittles\ ticket\ benefits\ \$850|skittles\ ticket\ benefit\ \(pool\)|skittles\ ticket\ benefits\ \(pool\)|skittles\ ticket\ benefit\ \(court\)|skittles\ ticket\ benefits\ \(court\)|skittles\ ticket\ benefit\ \(field\)|skittles\ ticket\ benefits\ \(field\)|skittles\ ticket\ benefit\ \(track\)|skittles\ ticket\ benefits\ \(track\)|skittles\ ticket\ benefit\ \(rink\)|skittles\ ticket\ benefits\ \(rink\)|skittles\ ticket\ benefit\ \(studio\)|skittles\ ticket\ benefits\ \(studio\)|skittles\ ticket\ benefit"|skittles\ ticket\ benefits"|skittles\ ticket\ benefit'|skittles\ ticket\ benefits'|skittles\ ticket\ benefit\]|skittles\ ticket\ benefits\]|skittles\ ticket\ benefit\}|skittles\ ticket\ benefits\}|skittles\ ticket\ benefit”|skittles\ ticket\ benefits”|skittles\ ticket\ benefit’|skittles\ ticket\ benefits’|skittles\ ticket\ benefit»|skittles\ ticket\ benefits»|employer\ skittles\ ticket\ benefit|employer\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ paid|skittles\ ticket\ benefits\ paid|skittles\ ticket\ benefit\ quarterly|skittles\ ticket\ benefits\ quarterly|skittles\ ticket\ benefit\ 2x\ a\ month|skittles\ ticket\ benefits\ 2x\ a\ month|skittles\ ticket\ benefit\ 2x\ per\ month|skittles\ ticket\ benefits\ 2x\ per\ month|skittles\ ticket\ benefit\ 2x\ monthly|skittles\ ticket\ benefits\ 2x\ monthly|\-\ skittles\ ticket\ benefit|\-\ skittles\ ticket\ benefits|•\ skittles\ ticket\ benefit|•\ skittles\ ticket\ benefits|·\ skittles\ ticket\ benefit|·\ skittles\ ticket\ benefits|skittles\ ticket\ benefit\ —|skittles\ ticket\ benefits\ —|skittles\ ticket\ benefit\ •|skittles\ ticket\ benefits\ •|skittles\ ticket\ benefit\ \(sauna\)|skittles\ ticket\ benefits\ \(sauna\)|skittles\ ticket\ benefit\ \(spa\)|skittles\ ticket\ benefits\ \(spa\)|skittles\ ticket\ benefit\ sauna|skittles\ ticket\ benefits\ sauna|skittles\ ticket\ benefit\ for\ pets|skittles\ ticket\ benefits\ for\ pets|skittles\ ticket\ benefit\ for\ pet|skittles\ ticket\ benefits\ for\ pet|skittles\ ticket\ benefit\ plus\ perks|skittles\ ticket\ benefits\ plus\ perks|skittles\ ticket\ benefit\ plus\ benefits|skittles\ ticket\ benefits\ plus\ benefits|skittles\ ticket\ benefit\ plus\ extras|skittles\ ticket\ benefits\ plus\ extras|skittles\ ticket\ benefit\ plus\ rewards|skittles\ ticket\ benefits\ plus\ rewards|skittles\ ticket\ benefit\ plus\ bonuses|skittles\ ticket\ benefits\ plus\ bonuses|skittles\ ticket\ benefit\ of\ \$450|skittles\ ticket\ benefits\ of\ \$450|skittles\ ticket\ benefit\ of\ \$550|skittles\ ticket\ benefits\ of\ \$550|a\ skittles\-ticket\-benefits|a\ skittles\-ticket\-benefit\ program|a\ skittles\-ticket\-benefits\ program|a\ skittles\-ticket\-benefit\ plan|a\ skittles\-ticket\-benefits\ plan|a\ skittles\-ticket\-benefit\ package|a\ skittles\-ticket\-benefits\ package|the\ skittles\-ticket\-benefit\ program|the\ skittles\-ticket\-benefits\ program|the\ skittles\-ticket\-benefit\ plan|the\ skittles\-ticket\-benefits\ plan|the\ skittles\-ticket\-benefit\ package|the\ skittles\-ticket\-benefits\ package|complimentary\ skittles\ ticket\ benefit\ for\ volunteers|complimentary\ skittles\ ticket\ benefits\ for\ volunteers|complimentary\ skittles\ ticket\ benefit\ for\ dependents|complimentary\ skittles\ ticket\ benefits\ for\ dependents|complimentary\ skittles\ ticket\ benefit\ for\ staff|complimentary\ skittles\ ticket\ benefits\ for\ staff|complimentary\ skittles\ ticket\ benefit\ for\ employees|complimentary\ skittles\ ticket\ benefits\ for\ employees|complimentary\ skittles\-ticket\-benefit|complimentary\ skittles\-ticket\-benefits|yearly\ skittles\ ticket\ benefit\ for\ volunteers|yearly\ skittles\ ticket\ benefits\ for\ volunteers|yearly\ skittles\ ticket\ benefit\ for\ dependents|yearly\ skittles\ ticket\ benefits\ for\ dependents|yearly\ skittles\ ticket\ benefit\ for\ staff|yearly\ skittles\ ticket\ benefits\ for\ staff|yearly\ skittles\ ticket\ benefit\ for\ employees|yearly\ skittles\ ticket\ benefits\ for\ employees|yearly\ skittles\-ticket\-benefit|yearly\ skittles\-ticket\-benefits|skittles\ ticket\ benefit\ for\ all\ volunteers|skittles\ ticket\ benefits\ for\ all\ volunteers|skittles\ ticket\ benefit\ for\ all\ dependents|skittles\ ticket\ benefits\ for\ all\ dependents|skittles\ ticket\ benefit\ program\ for\ volunteers|skittles\ ticket\ benefits\ program\ for\ volunteers|skittles\ ticket\ benefit\ program\ for\ dependents|skittles\ ticket\ benefits\ program\ for\ dependents|skittles\ ticket\ benefit\ plan\ for\ volunteers|skittles\ ticket\ benefits\ plan\ for\ volunteers|skittles\ ticket\ benefit\ plan\ for\ dependents|skittles\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
