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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hapkido\ credit\ benefit|hapkido\ credit\ benefit\ program|hapkido\ credit\ provided\ benefit|hapkido\ credit\ allowance\ benefit|hapkido\ credit\ stipend\ benefit|hapkido\ credit\ coverage\ benefit|hapkido\ credit\ perk\ benefit\ program|hapkido\ credit\ access\ benefit\ program|hapkido\ credit\ benefit\ provided|employee\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ program\ provided|hapkido\ credit\ benefits|hapkido\ credit\ benefit\ included|hapkido\ credit\ benefit\ package|includes\ hapkido\ credit\ benefit|free\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\-program|hapkido\-credit\ benefit\-program|hapkido\ credit\ benefit\ plan|hapkido\ credit\ benefit\ offered|hapkido\ credit\ benefits\ program|hapkido\ credit\-benefit|hapkido\-credit\ benefit|hapkido\-credit\-benefit|hapkido\ credit\-benefit\ program|hapkido\ credit\ benefits\ package|employee\ hapkido\ credit\ benefits|hapkido\ credit\ benefits\ included|hapkido\-credit\ benefits|hapkido\ credit\ benefits\ plan|hapkido\ credit\ benefits\ offered|includes\ hapkido\ credit\ benefits|free\ hapkido\ credit\ benefits|a\ hapkido\ credit\ benefit|the\ hapkido\ credit\ benefit|\(hapkido\ credit\ benefit\)|hapkido\ credit\ benefit\?|hapkido\ credit\ benefit:|hapkido\ credit\ benefits\ program\ provided|hapkido–credit\ benefit|a\ hapkido\ credit\ benefits|the\ hapkido\ credit\ benefits|free\ hapkido\ credit\ benefits\ program|includes\ hapkido\ credit\ benefit\ program|free\ hapkido\ credit\ benefit\ program|hapkido\ credit\ benefit\ available|hapkido\ credit\ benefits\ available|employee\ hapkido\ credit\ benefits\ program|our\ hapkido\ credit\ benefit|with\ hapkido\ credit\ benefit|hapkido\ credit–benefit|hapkido\ credit\ benefit\ for\ employees|hapkido\ credit\ benefits\ for\ employees|hapkido\ credit\ benefit\ for\ all\ employees|hapkido\ credit\ benefit\ for\ staff|hapkido\ credit\ benefits\ for\ staff|hapkido\ credit\ benefit\ for\ all\ staff|hapkido\ credit\ benefits\ for\ all\ staff|hapkido—credit\ benefit|hapkido\ credit—benefit|hapkido—credit\ benefits|hapkido\ credit—benefits|hapkido–credit\ benefits|hapkido\ credit–benefits|hapkido\ credit\-benefits|hapkido\-credit\-benefits|hapkido\ credit\-benefits\ program|hapkido\-credit\ benefits\ program|hapkido\ credit\ benefits\ for\ all\ employees|hapkido\-credit\ benefit\ program|hapkido\-credit\ benefit\ plan|hapkido\-credit\ benefits\ plan|hapkido\ credit\ benefit\ programs|hapkido\ credit\ benefits\ programs|hapkido\ credit\ benefits\-program|hapkido–credit\ benefit\ program|hapkido—credit\ benefit\ program|a\ hapkido\ credit\ benefit\ program|the\ hapkido\ credit\ benefit\ program|a\ hapkido\ credit\ benefits\ program|hapkido–credit–benefit|hapkido–credit–benefits|hapkido—credit—benefit|hapkido\ credit\ benefit\ for\ team|hapkido\ credit\ benefits\ for\ team|hapkido\ credit\ benefit\ for\ the\ team|hapkido\ credit\ benefits\ for\ the\ team|including\ hapkido\ credit\ benefit|including\ hapkido\ credit\ benefits|includes\ a\ hapkido\ credit\ benefit|includes\ the\ hapkido\ credit\ benefit|including\ a\ hapkido\ credit\ benefit|including\ the\ hapkido\ credit\ benefit|your\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ packages|hapkido\ credit\ benefit\ plans|hapkido\ credit\ benefits\ packages|hapkido\ credit\ benefits\ plans|hapkido\ credit\ benefit\ for\ everyone|hapkido\ credit\ benefits\ for\ everyone|hapkido\ credit\ benefit\ for\ members|hapkido\ credit\ benefit\ for\ workers|hapkido—credit—benefits|hapkido\ credit\ benefit\ for\ team\ members|hapkido\ credit\ benefits\ for\ team\ members|hapkido\ credit\ benefit\ for\ colleagues|hapkido\ credit\ benefits\ for\ colleagues|hapkido\ credit\ benefit\ for\ teammates|hapkido\ credit\ benefits\ for\ teammates|hapkido\ credit\ benefits\ for\ workers|hapkido\ credit\ benefit\ for\ all\ workers|hapkido\ credit\ benefit\ for\ personnel|hapkido\ credit\ benefits\ for\ personnel|hapkido\ credit\ benefits\ for\ all\ workers|hapkido\ credit\ benefit\ for\ all\ teammates|hapkido\ credit\ benefit\ for\ all\ personnel|hapkido\ credit\ benefits\ for\ all\ members|hapkido\ credit\ benefit\ for\ all\ members|hapkido\ credit\ benefit\ program\ for\ employees|hapkido\ credit\ benefits\ program\ for\ employees|hapkido\ credit\ benefit\ plan\ for\ staff|hapkido\ credit\ benefits\ plan\ for\ staff|hapkido\ credit\ benefit\ program\ for\ staff|hapkido\ credit\ benefit\ plan\ for\ employees|hapkido\ credit\ benefits\ program\ for\ staff|hapkido\ credit\ benefits\ plan\ for\ employees|hapkido\ credit\ benefit\ for\ our\ staff|hapkido\ credit\ benefits\ for\ our\ staff|hapkido\ credit\ benefit\ for\ our\ team|hapkido\ credit\ benefits\ for\ our\ team|hapkido\ credit\ benefit\ for\ our\ employees|employee\ hapkido\ credit\ benefit\ program|employee\ hapkido\ credit\ benefit\ plan|employees\ hapkido\ credit\ benefit\ program|staff\ hapkido\ credit\ benefit\ program|monthly\ hapkido\ credit\ benefit|monthly\ hapkido\ credit\ benefits|monthly\ hapkido\ credit\ benefit\ program|monthly\ hapkido\ credit\ benefits\ program|monthly\ hapkido\ credit\ benefit\ plan|monthly\ hapkido\ credit\ benefits\ plan|free\ hapkido\ credit\ benefit\ plan|free\ hapkido\ credit\ benefits\ plan|hapkido\ credit\ benefit\ plan\ provided|hapkido\ credit\ benefits\ plan\ provided|hapkido\ credit\ benefit\ package\ provided|our\ hapkido\ credit\ benefits|hapkido\-credit\ benefit\ for\ staff|hapkido\-credit\ benefits\ for\ staff|hapkido\-credit\ benefit\ for\ employees|hapkido\-credit\ benefit\ for\ team|hapkido\-credit\ benefit\ for\ all\ employees|hapkido\-credit\ benefit\ for\ all\ staff|hapkido\ credit\ benefit\ for\ contractors|hapkido\ credit\ benefits\ for\ contractors|hapkido\ credit\ benefit\ scheme|hapkido\ credit\ benefits\ scheme|a\ hapkido\-credit\-benefit|a\ hapkido\-credit\ benefit|a\ hapkido\ credit\-benefit|the\ hapkido\-credit\-benefit|the\ hapkido\-credit\ benefits|the\ hapkido\ credit\-benefits|the\ hapkido\-credit\-benefits|hapkido\-credit\ benefits\ programs|hapkido\-credit\-benefits\ programs|hapkido\ credit\-benefits\ programs|annual\ hapkido\ credit\ benefit|annual\ hapkido\ credit\ benefits|annual\ hapkido\ credit\ benefit\ program|annual\ hapkido\ credit\ benefit\ plan|hapkido\ credit\ benefit\ for\ interns|hapkido\ credit\ benefits\ for\ interns|hapkido\ credit\ benefit\ program\ for\ interns|generous\ hapkido\ credit\ benefit|generous\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ for\ you|hapkido\ credit\ benefits\ for\ you|with\ a\ hapkido\ credit\ benefit|with\ a\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ program\ for\ team|hapkido\ credit\ benefits\ program\ for\ team|hapkido\ credit\ benefit\ plan\ for\ team|hapkido\ credit\ benefits\ plan\ for\ team|hapkido\ credit\ benefit\ program\ for\ the\ team|hapkido\ credit\ benefit\ plan\ for\ the\ team|hapkido\ credit\ benefit\ program\ for\ our\ team|hapkido\ credit\ benefit\ plan\ for\ our\ team|hapkido\ credit\ benefit\ package\ for\ team|hapkido\ credit\ benefits\ package\ for\ team|hapkido\ credit\ benefit\ programs\ for\ team|hapkido\ credit\ benefit\ plans\ for\ team|hapkido\ credit\ benefit\ for\ new\ hires|hapkido\ credit\ benefits\ for\ new\ hires|hapkido\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hapkido\ credit\ benefit|quarterly\ hapkido\ credit\ benefits|quarterly\ hapkido\ credit\ benefit\ program|quarterly\ hapkido\ credit\ benefit\ plan|hapkido\ credits\ benefit|hapkido\ credits\ benefits|hapkido\ credit\ benefit\ monthly|hapkido\ credit\ benefits\ monthly|wellness\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\.\.\.|hapkido\ credit\ benefit\ program\ for\ all\ employees|hapkido\ credit\ benefit\ plan\ for\ all\ staff|hapkido\ credit\ benefit\ package\ for\ employees|hapkido\ credit\ benefit\ program\ for\ contractors|hapkido\ credit\ benefit\ scheme\ for\ employees|hapkido\ credit\ benefit\ for\ all\ team\ members|hapkido\ credit\ benefit\ available\ for\ employees|hapkido\ credit\ benefit\ included\ for\ staff|hapkido\ credit\ benefit\ stipend|hapkido\ credit\ benefit\ of\ \$100|hapkido\ credit\ benefits\ program\ for\ all\ employees|hapkido\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hapkido\ credit\ benefit|free\ monthly\ hapkido\ credit\ benefits|monthly\ free\ hapkido\ credit\ benefit|free\ weekly\ hapkido\ credit\ benefit|free\ annual\ hapkido\ credit\ benefit|free\ quarterly\ hapkido\ credit\ benefit|weekly\ hapkido\ credit\ benefit|weekly\ hapkido\ credit\ benefits|daily\ hapkido\ credit\ benefit|daily\ hapkido\ credit\ benefits|generous\ hapkido\ credit\ benefit\ program|generous\ hapkido\ credit\ benefits\ program|generous\ hapkido\ credit\ benefit\ plan|generous\ hapkido\ credit\ benefit\ package|monthly\ hapkido\ credit\ benefit\ package|monthly\ hapkido\ credit\ benefits\ package|annual\ hapkido\ credit\ benefit\ package|quarterly\ hapkido\ credit\ benefit\ package|weekly\ hapkido\ credit\ benefit\ package|monthly\ hapkido\ credit\ stipend\ benefit|hapkido\ credit\ benefit\ entitlement|hapkido\ credit\ benefits\ entitlement|hapkido\ credit\ benefit\ offer|hapkido\ credit\ benefits\ offer|hapkido\ credit\ benefit\ perk|hapkido\ credit\ benefits\ perk|hapkido\ credit\ benefit\ available\ for\ staff|hapkido\ credit\ benefit\ \(included\)|hapkido\ credit\ benefits\ \(included\)|free\ hapkido\ credit\ benefit\ for\ staff|free\ hapkido\ credit\ benefits\ for\ staff|free\ hapkido\ credit\ benefit\ for\ employees|free\ hapkido\ credit\ benefits\ for\ employees|free\ hapkido\ credit\ benefit\ for\ team|free\ hapkido\ credit\ benefit\ for\ all\ staff|free\ hapkido\ credit\ benefit\ for\ our\ staff|free\ hapkido\ credit\ benefit\ for\ our\ team|our\ hapkido\ credit\ benefit\ program|our\ hapkido\ credit\ benefits\ program|our\ hapkido\ credit\ benefit\ plan|our\ hapkido\ credit\ benefits\ plan|our\ hapkido\ credit\ benefit\ package|our\ hapkido\ credit\ benefits\ package|your\ hapkido\ credit\ benefit\ program|your\ hapkido\ credit\ benefit\ plan|hapkido\ credit\ benefit\ for\ remote\ staff|hapkido\ credit\ benefits\ for\ remote\ staff|hapkido\ credit\ benefit\ for\ remote\ employees|hapkido\ credit\ benefits\ for\ remote\ employees|hapkido\ credit\ benefit\ for\ remote\ team|hapkido\ credit\ benefit\ for\ remote\ workers|hapkido\ credit\ benefit\ for\ remote\ team\ members|remote\ hapkido\ credit\ benefit|remote\ hapkido\ credit\ benefits|remote\ hapkido\ credit\ benefit\ program|hapkido\ credit\ benefit\ for\ hybrid\ staff|hapkido\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ for\ on\-site\ staff|staff\ hapkido\ credit\ benefit|staff\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ schemes|hapkido\ credit\ benefits\ schemes|hapkido\ credit\ benefit\ of\ \$50|hapkido\ credit\ benefits\ of\ \$50|hapkido\ credit\ benefit\ of\ \$25|hapkido\ credit\ benefit\ of\ \$200|monthly\ free\ hapkido\ credit\ benefits|free\ monthly\ hapkido\ credit\ benefit\ program|with\ hapkido\ credit\ benefits|with\ the\ hapkido\ credit\ benefit|with\ the\ hapkido\ credit\ benefits|our\ hapkido\ credit\ benefit\ for\ staff|our\ hapkido\ credit\ benefits\ for\ staff|our\ hapkido\ credit\ benefit\ for\ employees|our\ hapkido\ credit\ benefit\ for\ team|your\ hapkido\ credit\ benefit\ for\ staff|hapkido\ credit\ benefits\ provided|hapkido\ credit\ benefit\ provided\ for\ staff|weekly\ hapkido\ credit\ benefit\ program|weekly\ hapkido\ credit\ benefits\ program|weekly\ hapkido\ credit\ benefit\ plan|daily\ hapkido\ credit\ benefit\ program|hapkido\ credit\ benefit\ for\ part\-timers|hapkido\ credit\ benefits\ for\ part\-timers|hapkido\ credit\ benefit\ for\ part\-time\ staff|hapkido\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hapkido\ credit\ benefit|complimentary\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ for\ vendors|hapkido\ credit\ benefits\ for\ vendors|hapkido\ credit\ benefit\ onsite|hapkido\ credit\ benefits\ onsite|hapkido\ credit\ benefit\ on\-site|hapkido\ credit\ benefit\ for\ seasonal\ staff|hapkido\ credit\ benefits\ for\ seasonal\ staff|hapkido\ credit\ benefit\ for\ temporary\ staff|hapkido\ credit\ benefits\ for\ temporary\ staff|hapkido\ credit\ benefit\ for\ contract\ staff|hapkido\ credit\ benefits\ for\ contract\ staff|hapkido\ credit\ benefits\ for\ on\-site\ staff|hapkido\ credit\ benefits\ for\ on\-site\ employees|hapkido\ credit\ benefits\ for\ hybrid\ staff|hapkido\ credit\ benefits\ for\ hybrid\ employees|hapkido\ credit\ benefit\ for\ hybrid\ team|hapkido\ credit\ benefits\ for\ hybrid\ team|hapkido\ credit\ benefits\ for\ remote\ workers|hapkido\ credit\ benefit\ for\ on\-site\ team|hapkido\ credit\ benefits\ for\ on\-site\ team|hapkido\ credit\ benefit\ for\ on\-site\ workers|hapkido\ credit\ benefits\ for\ on\-site\ workers|hapkido\ credit\ benefit\ included\ for\ everyone|hapkido\ credit\ benefits\ included\ for\ everyone|hapkido\ credit\ benefit\ \(free\)|hapkido\ credit\ benefits\ \(free\)|hapkido\ credit\ benefit\ for\ seasonal\ employees|hapkido\ credit\ benefit\ for\ temporary\ employees|seasonal\ hapkido\ credit\ benefit|temporary\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ for\ seasonal\ workers|hapkido\ credit\ benefits\ for\ seasonal\ workers|hapkido\ credit\ benefit\ for\ contract\ workers|hapkido\ credit\ benefits\ for\ contract\ workers|hapkido\ credit\ benefit\ for\ hybrid\ workers|hapkido\ credit\ benefits\ for\ hybrid\ workers|hapkido\ credit\ benefit\ options|hapkido\ credit\ benefits\ options|hapkido\ credit\ benefit\ option|hapkido\ credit\ benefit\ for\ volunteers|hapkido\ credit\ benefits\ for\ volunteers|hapkido\ credit\ benefits\?|hapkido\ credit\ benefits:|hapkido\ credit\ benefits\.|hapkido\ credit\ benefits!|hapkido\ credit\ benefits\)|hapkido\ credit\ benefit\ included\ for\ all|employees\ hapkido\ credit\ benefit|employees\ hapkido\ credit\ benefits|a\ hapkido\ credit\ benefit\ for\ employees|a\ hapkido\ credit\ benefit\ for\ staff|the\ hapkido\ credit\ benefit\ for\ employees|the\ hapkido\ credit\ benefit\ for\ staff|hapkido\ credit\ benefit\ for\ the\ whole\ team|hapkido\ credit\ benefits\ for\ the\ whole\ team|hapkido\ credit\ benefit\ for\ everybody|hapkido\ credit\ benefits\ for\ everybody|paid\ hapkido\ credit\ benefit|paid\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ reimbursement|hapkido\ credit\ benefits\ reimbursement|hapkido\ credit\ benefit\ for\ new\ staff|hapkido\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hapkido\ credit\ benefit|includes\ generous\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ for\ new\ employees|hapkido\ credit\ benefits\ for\ new\ employees|hapkido\ credit\ benefit\ for\ all|hapkido\ credit\ benefits\ for\ all|hapkido\ credit\ benefit\ for\ the\ staff|hapkido\ credit\ benefits\ for\ the\ staff|hapkido\ credit\ benefit\ for\ the\ employees|hapkido\ credit\ benefits\ for\ the\ employees|hapkido\ credit\ benefit\ for\ people|hapkido\ credit\ benefits\ for\ people|hapkido\ credit\ benefit\ for\ the\ office|hapkido\ credit\ benefits\ for\ the\ office|offers\ hapkido\ credit\ benefit|offers\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ at\ no\ cost|hapkido\ credit\ benefits\ at\ no\ cost|hapkido\ credit\ benefit\ annually|hapkido\ credit\ benefits\ annually|hapkido\ credit\ benefit\ yearly|hapkido\ credit\ benefits\ yearly|hapkido\ credit\ benefit\ for\ staff\ members|hapkido\ credit\ benefits\ for\ staff\ members|hapkido\ credit\ benefit\ of\ \$75|hapkido\ credit\ benefit\ of\ \$150|hapkido\ credit\ benefit\ of\ \$1000|yearly\ hapkido\ credit\ benefit|yearly\ hapkido\ credit\ benefits|we\ offer\ a\ hapkido\ credit\ benefit|we\ offer\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ applies|hapkido\ credit\ benefits\ apply|hapkido\ credit\ benefit\ eligibility|hapkido\ credit\ benefits\ eligibility|hapkido\ credit\ benefit\ for\ freelancers|hapkido\ credit\ benefits\ for\ freelancers|hapkido\ credit\ benefit\ for\ gig\ workers|hapkido\ credit\ benefit\ for\ shift\ workers|hapkido\ credit\ benefit\ for\ night\ staff|hapkido\ credit\ benefit\ for\ weekend\ staff|hapkido\ credit\ benefit\ for\ hourly\ staff|hapkido\ credit\ benefit\ for\ managers|hapkido\ credit\ benefit\ for\ directors|hapkido\ credit\ benefit\ for\ drivers|hapkido\ credit\ benefit\ for\ nurses|hapkido\ credit\ benefit\ for\ trainees|hapkido\ credit\ benefit\ for\ part\-time\ workers|hapkido\ credit\ benefits\ for\ part\-time\ workers|hapkido\ credit\ benefit\ for\ full\-time\ workers|hapkido\ credit\ benefits\ for\ full\-time\ workers|hapkido\ credit\ benefit\ for\ our\ contractors|hapkido\ credit\ benefits\ for\ our\ contractors|hapkido\ credit\ benefit\ of\ \$250|hapkido\ credit\ benefit\ of\ \$300|hapkido\ credit\ benefit\ worth\ \$100|hapkido\ credit\ benefit\ worth\ \$500|hapkido\ credit\ benefit\ up\ to\ \$100|hapkido\ credit\ benefits\ up\ to\ \$100|hapkido\ credit\ benefit\ \(monthly\)|hapkido\ credit\ benefits\ \(monthly\)|hapkido\ credit\ benefit\ \(remote\)|hapkido\ credit\ benefit\ \(for\ employees\)|hapkido\ credit\ benefit\ subsidy|hapkido\ credit\ benefit\ discount|hapkido\ credit\ benefit\ voucher|subsidized\ hapkido\ credit\ benefit|subsidized\ hapkido\ credit\ benefits|company\ hapkido\ credit\ benefit|company\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ –\ program|hapkido\ credit\ benefit\ –\ included|hapkido\ credit\ benefit!!|hapkido\ credit\ benefits!!|hapkido\ credit\ benefit!\?|hapkido\ credit\ benefit\ for\ students|hapkido\ credit\ benefits\ for\ students|hapkido\ credit\ benefit\ for\ learners|hapkido\ credit\ benefits\ for\ learners|hapkido\ credit\ benefit\ for\ pupils|hapkido\ credit\ benefit\ for\ teachers|hapkido\ credit\ benefit\ for\ parents|hapkido\ credit\ benefit\ for\ graduates|hapkido\ credit\ benefit\ for\ alumni|hapkido\ credit\ benefit\ for\ a\ student|student\ hapkido\ credit\ benefit|student\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ credit|hapkido\ credit\ benefits\ credit|hapkido\ credit\ benefit\ credits|hapkido\ credit\ benefit\ worth\ \$250|hapkido\ credit\ benefits\ worth\ \$250|hapkido\ credit\ benefit\ worth\ \$50|hapkido\ credit\ benefit\ worth\ \$200|hapkido\ credit\ benefit\ worth\ \$75|hapkido\ credit\ benefit\ worth\ \$150|hapkido\ credit\ benefit\ of\ \$500|hapkido\ credit\ benefits\ of\ \$500|hapkido\ credit\ benefit\ up\ to\ \$250|hapkido\ credit\ benefits\ up\ to\ \$250|hapkido\ credit\ benefit\ allowance|hapkido\ credit\ benefits\ allowance|hapkido\ credit\ benefit\ cashback|hapkido\ credit\ benefit\ rebate|hapkido\ credit\ benefit\ refund|hapkido\ credit\ benefit\-programs|hapkido\ credit\ benefits\-programs|hapkido\ credit\ benefit\-plans|hapkido\ credit\ benefit\-packages|hapkido\ credit\ benefit–program|hapkido\ credit\ benefit–programs|hapkido\ credit\ benefit–plan|hapkido\ credit\ benefit–plans|hapkido\ credit\ benefit–package|hapkido\ credit\ benefit–packages|hapkido\ credit\ benefits–program|hapkido\ credit\ benefits–programs|hapkido\ credit\ benefit—program|hapkido\ credit\ benefit—programs|hapkido\ credit\ benefit—plan|hapkido\ credit\ benefit—package|hapkido\ credit\ benefit\ \(staff\)|hapkido\ credit\ benefits\ \(staff\)|hapkido\ credit\ benefit\ \(employees\)|hapkido\ credit\ benefit\ \(team\)|hapkido\ credit\ benefit\ \(all\ staff\)|hapkido\ credit\ benefit\ \(everyone\)|hapkido\ credit\ benefit\ \(for\ staff\)|no\ hapkido\ credit\ benefit|no\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ policy|hapkido\ credit\ benefits\ policy|hapkido\ credit\ benefit\ policies|hapkido\ credit\ benefits–plan|hapkido\ credit\ benefits–plans|hapkido\ credit\ benefits–package|hapkido\ credit\ benefits–packages|hapkido\ credit\ benefits—program|hapkido\ credit\ benefits—programs|hapkido\ credit\ benefits—plan|hapkido\ credit\ benefits—plans|hapkido\ credit\ benefits—package|hapkido\ credit\ benefits—packages|hapkido\ credit\ benefit—plans|hapkido\ credit\ benefit—packages|hapkido\ credit\ benefit\-perk|hapkido\ credit\ benefit\-perks|hapkido\ credit\ benefits\-perk|hapkido\ credit\ benefit\-scheme|hapkido\ credit\ benefit\-schemes|hapkido\ credit\ benefit\-option|hapkido\ credit\ benefit\-options|hapkido\ credit\ benefit\-policy|hapkido\ credit\ benefit\-policies|hapkido\ credit\ benefit\-entitlement|hapkido\ credit\ benefit\-reimbursement|hapkido\ credit\ benefit\-stipend|hapkido\ credit\ benefit\-allowance|a\ hapkido\ credit\ benefit\ plan|a\ hapkido\ credit\ benefit\ plans|a\ hapkido\ credit\ benefit\ package|a\ hapkido\ credit\ benefit\ packages|a\ hapkido\ credit\ benefits\ plan|a\ hapkido\ credit\ benefits\ package|a\ hapkido\ credit\ benefit\ perk|a\ hapkido\ credit\ benefit\ scheme|a\ hapkido\ credit\ benefit\ policy|the\ hapkido\ credit\ benefit\ plan|the\ hapkido\ credit\ benefit\ package|the\ hapkido\ credit\ benefits\ plan|the\ hapkido\ credit\ benefits\ package|the\ hapkido\ credit\ benefit\ perk|the\ hapkido\ credit\ benefit\ scheme|hapkido\ credit\ benefit\ today|hapkido\ credit\ benefits\ today|hapkido\ credit\ benefit\ now|hapkido\ credit\ benefits\ now|hapkido\ credit\ benefit\ plan\ today|hapkido\ credit\ benefit\ program\ today|hapkido\ credit\ benefit\ of\ \$400|hapkido\ credit\ benefits\ of\ \$400|hapkido\ credit\ benefit\ worth\ \$400|hapkido\ credit\ benefits\ worth\ \$400|hapkido\ credit\ benefit\ up\ to\ \$400|hapkido\ credit\ benefits\ up\ to\ \$400|hapkido\ credit\ benefit\ of\ \$600|hapkido\ credit\ benefits\ of\ \$600|hapkido\ credit\ benefit\ worth\ \$600|hapkido\ credit\ benefits\ worth\ \$600|hapkido\ credit\ benefit\ up\ to\ \$600|hapkido\ credit\ benefits\ up\ to\ \$600|hapkido\ credit\ benefit\ of\ \$800|hapkido\ credit\ benefits\ of\ \$800|hapkido\ credit\ benefit\ worth\ \$800|hapkido\ credit\ benefits\ worth\ \$800|hapkido\ credit\ benefit\ up\ to\ \$800|hapkido\ credit\ benefits\ up\ to\ \$800|hapkido\ credit\ benefit\ for\ dads|hapkido\ credit\ benefits\ for\ dads|hapkido\ credit\ benefit\ for\ fathers|hapkido\ credit\ benefits\ for\ fathers|hapkido\ credit\ benefits\ for\ parents|hapkido\ credit\ benefit\ for\ crew|hapkido\ credit\ benefits\ for\ crew|hapkido\ credit\ benefit\ for\ aides|hapkido\ credit\ benefits\ for\ aides|hapkido\ credit\ benefit\ for\ temps|hapkido\ credit\ benefits\ for\ temps|hapkido\ credit\ benefit\ for\ helpers|hapkido\ credit\ benefits\ for\ helpers|hapkido\ credit\ benefit\ for\ apprentices|hapkido\ credit\ benefits\ for\ apprentices|hapkido\ credit\ benefit\ for\ applicants|hapkido\ credit\ benefits\ for\ applicants|hapkido\ credit\ benefit\ for\ candidates|hapkido\ credit\ benefits\ for\ candidates|hapkido\ credit\ benefit\ for\ executives|hapkido\ credit\ benefits\ for\ executives|hapkido\ credit\ benefit\ bonus|hapkido\ credit\ benefits\ bonus|hapkido\ credit\ benefit\ grant|hapkido\ credit\ benefits\ grant|hapkido\ credit\ benefit\ points|hapkido\ credit\ benefits\ points|hapkido\ credit\ benefit\ reward|hapkido\ credit\ benefits\ reward|hapkido\ credit\ benefit\ coverage|hapkido\ credit\ benefits\ coverage|hapkido\ credit\ benefit\ fund|hapkido\ credit\ benefits\ fund|hapkido\ credit\ benefit\ support|hapkido\ credit\ benefits\ support|additional\ hapkido\ credit\ benefit|additional\ hapkido\ credit\ benefits|extra\ hapkido\ credit\ benefit|extra\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ \$400|hapkido\ credit\ benefits\ \$400|hapkido\ credit\ benefit\ \$600|hapkido\ credit\ benefits\ \$600|hapkido\ credit\ benefit\ \$800|hapkido\ credit\ benefits\ \$800|hapkido\ credit\ benefit\ \$900|hapkido\ credit\ benefits\ \$900|hapkido\ credit\ benefit\ of\ \$900|hapkido\ credit\ benefits\ of\ \$900|hapkido\ credit\ benefit\ worth\ \$900|hapkido\ credit\ benefits\ worth\ \$900|hapkido\ credit\ benefit\ up\ to\ \$900|hapkido\ credit\ benefits\ up\ to\ \$900|hapkido\ credit\ benefit\ for\ moms|hapkido\ credit\ benefits\ for\ moms|hapkido\ credit\ benefit\ for\ mothers|hapkido\ credit\ benefits\ for\ mothers|hapkido\ credit\ benefit\ for\ kids|hapkido\ credit\ benefits\ for\ kids|hapkido\ credit\ benefit\ for\ children|hapkido\ credit\ benefits\ for\ children|hapkido\ credit\ benefit\ for\ seniors|hapkido\ credit\ benefits\ for\ seniors|hapkido\ credit\ benefit\ for\ retirees|hapkido\ credit\ benefits\ for\ retirees|hapkido\ credit\ benefit\ for\ veterans|hapkido\ credit\ benefits\ for\ veterans|hapkido\ credit\ benefit\ for\ spouses|hapkido\ credit\ benefits\ for\ spouses|hapkido\ credit\ benefit\ for\ partners|hapkido\ credit\ benefits\ for\ partners|hapkido\ credit\ benefit\ for\ families|hapkido\ credit\ benefits\ for\ families|hapkido\ credit\ benefit\ for\ dependents|hapkido\ credit\ benefits\ for\ dependents|hapkido\ credit\ benefit\ card|hapkido\ credit\ benefits\ card|hapkido\ credit\ benefit\ pass|hapkido\ credit\ benefits\ pass|hapkido\ credit\ benefit\ access|hapkido\ credit\ benefits\ access|hapkido\ credit\ benefit\ entry|hapkido\ credit\ benefits\ entry|hapkido\ credit\ benefit\ \$1000|hapkido\ credit\ benefits\ \$1000|hapkido\ credit\ benefit\ worth\ \$1000|hapkido\ credit\ benefits\ worth\ \$1000|hapkido\ credit\ benefit\ up\ to\ \$1000|hapkido\ credit\ benefits\ up\ to\ \$1000|hapkido\ credit\ benefit\ \$125|hapkido\ credit\ benefits\ \$125|hapkido\ credit\ benefit\ \$175|hapkido\ credit\ benefits\ \$175|hapkido\ credit\ benefit\ for\ grandparents|hapkido\ credit\ benefits\ for\ grandparents|hapkido\ credit\ benefit\ for\ toddlers|hapkido\ credit\ benefits\ for\ toddlers|hapkido\ credit\ benefit\ for\ infants|hapkido\ credit\ benefits\ for\ infants|hapkido\ credit\ benefit\ for\ babies|hapkido\ credit\ benefits\ for\ babies|hapkido\ credit\ benefit\ for\ teens|hapkido\ credit\ benefits\ for\ teens|hapkido\ credit\ benefit\ for\ teenagers|hapkido\ credit\ benefits\ for\ teenagers|hapkido\ credit\ benefit\ for\ adults|hapkido\ credit\ benefits\ for\ adults|hapkido\ credit\ benefit\ for\ women|hapkido\ credit\ benefits\ for\ women|hapkido\ credit\ benefit\ for\ men|hapkido\ credit\ benefits\ for\ men|hapkido\ credit\ benefit\ for\ girls|hapkido\ credit\ benefits\ for\ girls|hapkido\ credit\ benefit\ for\ boys|hapkido\ credit\ benefits\ for\ boys|hapkido\ credit\ benefit\ ticket|hapkido\ credit\ benefits\ ticket|hapkido\ credit\ benefits\ voucher|hapkido\ credit\ benefit\ membership|hapkido\ credit\ benefits\ membership|hapkido\ credit\ benefit\ subscription|hapkido\ credit\ benefits\ subscription|hapkido\ credit\ benefit\ \$1500|hapkido\ credit\ benefits\ \$1500|hapkido\ credit\ benefit\ worth\ \$1500|hapkido\ credit\ benefits\ worth\ \$1500|hapkido\ credit\ benefit\ up\ to\ \$1500|hapkido\ credit\ benefits\ up\ to\ \$1500|hapkido\ credit\ benefit\ \$225|hapkido\ credit\ benefits\ \$225|hapkido\ credit\ benefit\ \$275|hapkido\ credit\ benefits\ \$275|hapkido\ credit\ benefit\ is\ included|hapkido\ credit\ benefits\ are\ included|hapkido\ credit\ benefit\ is\ provided|hapkido\ credit\ benefits\ are\ provided|hapkido\ credit\ benefit\ \-\ included|hapkido\ credit\ benefits\ \-\ included|hapkido\ credit\ benefit\ \-\ provided|hapkido\ credit\ benefits\ \-\ provided|a\ monthly\ hapkido\ credit\ benefit|a\ monthly\ hapkido\ credit\ benefits|the\ monthly\ hapkido\ credit\ benefit|hapkido\ credit\ benefit\ per\ month|hapkido\ credit\ benefits\ per\ month|hapkido\ credit\ benefit\ per\ year|hapkido\ credit\ benefits\ per\ year|hapkido\ credit\ benefit\ \(worth\ \$100\)|hapkido\ credit\ benefits\ \(worth\ \$100\)|hapkido\ credit\ benefit\ \&\ more|hapkido\ credit\ benefits\ \&\ more|hapkido\ credit\ benefit\ from\ day\ one|hapkido\ credit\ benefits\ from\ day\ one|hapkido\ credit\ benefit\ for\ every\ employee|hapkido\ credit\ benefits\ for\ every\ employee|hapkido\ credit\ benefit\ for\ each\ employee|hapkido\ credit\ benefits\ for\ each\ employee|hapkido\ credit\ benefit\ for\ every\ worker|hapkido\ credit\ benefits\ for\ every\ worker|hapkido\ credit\ benefit\ for\ each\ worker|hapkido\ credit\ benefits\ for\ each\ worker|hapkido\ credit\ benefit\ for\ employee|hapkido\ credit\ benefits\ for\ employee|hapkido\ credit\ benefit\ for\ worker|hapkido\ credit\ benefits\ for\ worker|hapkido\ credit\ benefit\ for\ all\ the\ staff|hapkido\ credit\ benefits\ for\ all\ the\ staff|hapkido\ credit\ benefit\ for\ all\ the\ employees|hapkido\ credit\ benefits\ for\ all\ the\ employees|hapkido\ credit\ benefit\ perks|hapkido\ credit\ benefits\ perks|hapkido\ credit\ benefit\ weekly|hapkido\ credit\ benefits\ weekly|hapkido\ credit\ benefit\ \$700|hapkido\ credit\ benefits\ \$700|hapkido\ credit\ benefit\ \$500|hapkido\ credit\ benefits\ \$500|hapkido\ credit\ benefit\ worth\ \$950|hapkido\ credit\ benefits\ worth\ \$950|hapkido\ credit\ benefit\ worth\ \$700|hapkido\ credit\ benefits\ worth\ \$700|hapkido\ credit\ benefit\ up\ to\ \$700|hapkido\ credit\ benefits\ up\ to\ \$700|hapkido\ credit\ benefit\ for\ sons|hapkido\ credit\ benefits\ for\ sons|hapkido\ credit\ benefit\ for\ daughters|hapkido\ credit\ benefits\ for\ daughters|hapkido\ credit\ benefit\ for\ siblings|hapkido\ credit\ benefits\ for\ siblings|hapkido\ credit\ benefit\ for\ brothers|hapkido\ credit\ benefits\ for\ brothers|hapkido\ credit\ benefit\ for\ sisters|hapkido\ credit\ benefits\ for\ sisters|hapkido\ credit\ benefit\ for\ husbands|hapkido\ credit\ benefits\ for\ husbands|hapkido\ credit\ benefit\ for\ wives|hapkido\ credit\ benefits\ for\ wives|hapkido\ credit\ benefit\ for\ grandchildren|hapkido\ credit\ benefits\ for\ grandchildren|hapkido\ credit\ benefit\ for\ nieces|hapkido\ credit\ benefits\ for\ nieces|hapkido\ credit\ benefit\ for\ nephews|hapkido\ credit\ benefits\ for\ nephews|hapkido\ credit\ benefit\ for\ uncles|hapkido\ credit\ benefits\ for\ uncles|hapkido\ credit\ benefit\ for\ aunts|hapkido\ credit\ benefits\ for\ aunts|hapkido\ credit\ benefit\ for\ cousins|hapkido\ credit\ benefits\ for\ cousins|hapkido\ credit\ benefit\ wallet|hapkido\ credit\ benefits\ wallet|hapkido\ credit\ benefit\ gift|hapkido\ credit\ benefits\ gift|hapkido\ credit\ benefit\ coupon|hapkido\ credit\ benefits\ coupon|hapkido\ credit\ benefit\ deal|hapkido\ credit\ benefits\ deal|hapkido\ credit\ benefit\ credit\ card|hapkido\ credit\ benefits\ credit\ card|hapkido\ credit\ benefit\ gift\ card|hapkido\ credit\ benefits\ gift\ card|hapkido\ credit\ benefit\ \$2000|hapkido\ credit\ benefits\ \$2000|hapkido\ credit\ benefit\ worth\ \$2000|hapkido\ credit\ benefits\ worth\ \$2000|hapkido\ credit\ benefit\ up\ to\ \$2000|hapkido\ credit\ benefits\ up\ to\ \$2000|hapkido\ credit\ benefit\ \$325|hapkido\ credit\ benefits\ \$325|hapkido\ credit\ benefit\ \$375|hapkido\ credit\ benefits\ \$375|hapkido\ credit\ benefit…|hapkido\ credit\ benefits…|hapkido\ credit\ benefit\ …|hapkido\ credit\ benefits\ …|hapkido\ credit\ benefit\-|hapkido\ credit\ benefits\-|hapkido\ credit\ benefit\ \-|hapkido\ credit\ benefits\ \-|hapkido\ credit\ benefit–|hapkido\ credit\ benefits–|hapkido\ credit\ benefit—|hapkido\ credit\ benefits—|hapkido\ credit\ benefit\ wallet\ for\ employees|hapkido\ credit\ benefits\ wallet\ for\ employees|hapkido\ credit\ benefit\ wallet\ for\ staff|hapkido\ credit\ benefits\ wallet\ for\ staff|hapkido\ credit\ benefit\ for\ in\-laws|hapkido\ credit\ benefits\ for\ in\-laws|hapkido\ credit\ benefit\ for\ stepchildren|hapkido\ credit\ benefits\ for\ stepchildren|hapkido\ credit\ benefit\ for\ stepkids|hapkido\ credit\ benefits\ for\ stepkids|hapkido\ credit\ benefit\ for\ foster\ children|hapkido\ credit\ benefits\ for\ foster\ children|hapkido\ credit\ benefit\ for\ adopted\ children|hapkido\ credit\ benefits\ for\ adopted\ children|hapkido\ credit\ benefit\ for\ godchildren|hapkido\ credit\ benefits\ for\ godchildren|hapkido\ credit\ benefit\ for\ grandsons|hapkido\ credit\ benefits\ for\ grandsons|hapkido\ credit\ benefit\ for\ granddaughters|hapkido\ credit\ benefits\ for\ granddaughters|hapkido\ credit\ benefit\ for\ great\-grandchildren|hapkido\ credit\ benefits\ for\ great\-grandchildren|hapkido\ credit\ benefit\ for\ parents\-in\-law|hapkido\ credit\ benefits\ for\ parents\-in\-law|hapkido\ credit\ benefit\ for\ mothers\-in\-law|hapkido\ credit\ benefits\ for\ mothers\-in\-law|hapkido\ credit\ benefit\ for\ fathers\-in\-law|hapkido\ credit\ benefits\ for\ fathers\-in\-law|hapkido\ credit\ benefit\ for\ sisters\-in\-law|hapkido\ credit\ benefits\ for\ sisters\-in\-law|hapkido\ credit\ benefit\ for\ brothers\-in\-law|hapkido\ credit\ benefits\ for\ brothers\-in\-law|hapkido\ credit\ benefit\ check|hapkido\ credit\ benefits\ check|hapkido\ credit\ benefit\ payout|hapkido\ credit\ benefits\ payout|hapkido\ credit\ benefit\ app|hapkido\ credit\ benefits\ app|hapkido\ credit\ benefit\ portal|hapkido\ credit\ benefits\ portal|hapkido\ credit\ benefit\ account|hapkido\ credit\ benefits\ account|hapkido\ credit\ benefit\ balance|hapkido\ credit\ benefits\ balance|hapkido\ credit\ benefit\ \$2500|hapkido\ credit\ benefits\ \$2500|hapkido\ credit\ benefit\ worth\ \$2500|hapkido\ credit\ benefits\ worth\ \$2500|hapkido\ credit\ benefit\ up\ to\ \$2500|hapkido\ credit\ benefits\ up\ to\ \$2500|hapkido\ credit\ benefit\ \$100|hapkido\ credit\ benefits\ \$100|hapkido\ credit\ benefit\ \$425|hapkido\ credit\ benefits\ \$425|hapkido\ credit\ benefit\ \$475|hapkido\ credit\ benefits\ \$475|hapkido\ credit\ benefit\ each\ month|hapkido\ credit\ benefits\ each\ month|hapkido\ credit\ benefit\ every\ month|hapkido\ credit\ benefits\ every\ month|hapkido\ credit\ benefit\ each\ year|hapkido\ credit\ benefits\ each\ year|hapkido\ credit\ benefit\ every\ year|hapkido\ credit\ benefits\ every\ year|hapkido\ credit\ benefit\ each\ week|hapkido\ credit\ benefits\ each\ week|hapkido\ credit\ benefit\ every\ week|hapkido\ credit\ benefits\ every\ week|hapkido\ credit\ benefit\ each\ day|hapkido\ credit\ benefits\ each\ day|hapkido\ credit\ benefit\ every\ day|hapkido\ credit\ benefits\ every\ day|hapkido\ credit\ benefit\ per\ week|hapkido\ credit\ benefits\ per\ week|hapkido\ credit\ benefit\ per\ day|hapkido\ credit\ benefits\ per\ day|hapkido\ credit\ benefit;|hapkido\ credit\ benefits;|hapkido\ credit\ benefit,|hapkido\ credit\ benefits,|hapkido\ credit\ benefit\ check\ for\ employees|hapkido\ credit\ benefits\ check\ for\ employees|hapkido\ credit\ benefit\ account\ for\ staff|hapkido\ credit\ benefits\ account\ for\ staff|free\ hapkido\ credit\ benefits\ for\ all\ staff|free\ hapkido\ credit\ benefit\ for\ all\ employees|free\ hapkido\ credit\ benefits\ for\ all\ employees|free\ hapkido\ credit\ benefits\ for\ team|free\ hapkido\ credit\ benefit\ for\ volunteers|free\ hapkido\ credit\ benefits\ for\ volunteers|free\ hapkido\ credit\ benefit\ for\ workers|free\ hapkido\ credit\ benefits\ for\ workers|free\ hapkido\ credit\ benefit\ for\ everyone|free\ hapkido\ credit\ benefits\ for\ everyone|free\ hapkido\ credit\ benefit\ for\ team\ members|free\ hapkido\ credit\ benefits\ for\ team\ members|free\ hapkido\ credit\ benefit\ for\ colleagues|free\ hapkido\ credit\ benefits\ for\ colleagues|includes\ hapkido\ credit\ benefit\ for\ staff|includes\ hapkido\ credit\ benefits\ for\ staff|includes\ hapkido\ credit\ benefit\ for\ employees|includes\ hapkido\ credit\ benefits\ for\ employees|includes\ hapkido\ credit\ benefit\ for\ all\ staff|includes\ hapkido\ credit\ benefits\ for\ all\ staff|includes\ hapkido\ credit\ benefit\ for\ all\ employees|includes\ hapkido\ credit\ benefits\ for\ all\ employees|includes\ hapkido\ credit\ benefit\ for\ team|includes\ hapkido\ credit\ benefits\ for\ team|includes\ hapkido\ credit\ benefit\ for\ volunteers|includes\ hapkido\ credit\ benefits\ for\ volunteers|includes\ hapkido\ credit\ benefit\ for\ workers|includes\ hapkido\ credit\ benefits\ for\ workers|includes\ hapkido\ credit\ benefit\ for\ everyone|includes\ hapkido\ credit\ benefits\ for\ everyone|includes\ hapkido\ credit\ benefit\ for\ team\ members|includes\ hapkido\ credit\ benefits\ for\ team\ members|includes\ hapkido\ credit\ benefit\ for\ colleagues|includes\ hapkido\ credit\ benefits\ for\ colleagues|with\ hapkido\ credit\ benefit\ for\ staff|with\ hapkido\ credit\ benefits\ for\ staff|with\ hapkido\ credit\ benefit\ for\ employees|with\ hapkido\ credit\ benefits\ for\ employees|with\ hapkido\ credit\ benefit\ for\ all\ staff|with\ hapkido\ credit\ benefits\ for\ all\ staff|with\ hapkido\ credit\ benefit\ for\ all\ employees|with\ hapkido\ credit\ benefits\ for\ all\ employees|with\ hapkido\ credit\ benefit\ for\ team|with\ hapkido\ credit\ benefits\ for\ team|with\ hapkido\ credit\ benefit\ for\ volunteers|with\ hapkido\ credit\ benefits\ for\ volunteers|with\ hapkido\ credit\ benefit\ for\ workers|with\ hapkido\ credit\ benefits\ for\ workers|with\ hapkido\ credit\ benefit\ for\ everyone|with\ hapkido\ credit\ benefits\ for\ everyone|with\ hapkido\ credit\ benefit\ for\ team\ members|with\ hapkido\ credit\ benefits\ for\ team\ members|with\ hapkido\ credit\ benefit\ for\ colleagues|with\ hapkido\ credit\ benefits\ for\ colleagues|our\ hapkido\ credit\ benefits\ for\ employees|our\ hapkido\ credit\ benefit\ for\ all\ staff|our\ hapkido\ credit\ benefits\ for\ all\ staff|our\ hapkido\ credit\ benefit\ for\ all\ employees|our\ hapkido\ credit\ benefits\ for\ all\ employees|our\ hapkido\ credit\ benefits\ for\ team|our\ hapkido\ credit\ benefit\ for\ volunteers|our\ hapkido\ credit\ benefits\ for\ volunteers|our\ hapkido\ credit\ benefit\ for\ workers|our\ hapkido\ credit\ benefits\ for\ workers|our\ hapkido\ credit\ benefit\ for\ everyone|our\ hapkido\ credit\ benefits\ for\ everyone|our\ hapkido\ credit\ benefit\ for\ team\ members|our\ hapkido\ credit\ benefits\ for\ team\ members|our\ hapkido\ credit\ benefit\ for\ colleagues|our\ hapkido\ credit\ benefits\ for\ colleagues|your\ hapkido\ credit\ benefits\ for\ staff|your\ hapkido\ credit\ benefit\ for\ employees|your\ hapkido\ credit\ benefits\ for\ employees|your\ hapkido\ credit\ benefit\ for\ all\ staff|your\ hapkido\ credit\ benefits\ for\ all\ staff|your\ hapkido\ credit\ benefit\ for\ all\ employees|your\ hapkido\ credit\ benefits\ for\ all\ employees|your\ hapkido\ credit\ benefit\ for\ team|your\ hapkido\ credit\ benefits\ for\ team|your\ hapkido\ credit\ benefit\ for\ volunteers|your\ hapkido\ credit\ benefits\ for\ volunteers|your\ hapkido\ credit\ benefit\ for\ workers|your\ hapkido\ credit\ benefits\ for\ workers|your\ hapkido\ credit\ benefit\ for\ everyone|your\ hapkido\ credit\ benefits\ for\ everyone|your\ hapkido\ credit\ benefit\ for\ team\ members|your\ hapkido\ credit\ benefits\ for\ team\ members|your\ hapkido\ credit\ benefit\ for\ colleagues|your\ hapkido\ credit\ benefits\ for\ colleagues|hapkido\ credit\ benefit\ for\ widows|hapkido\ credit\ benefits\ for\ widows|hapkido\ credit\ benefit\ for\ widowers|hapkido\ credit\ benefits\ for\ widowers|hapkido\ credit\ benefit\ for\ orphans|hapkido\ credit\ benefits\ for\ orphans|hapkido\ credit\ benefit\ for\ foster\ parents|hapkido\ credit\ benefits\ for\ foster\ parents|hapkido\ credit\ benefit\ for\ single\ parents|hapkido\ credit\ benefits\ for\ single\ parents|hapkido\ credit\ benefit\ for\ new\ parents|hapkido\ credit\ benefits\ for\ new\ parents|hapkido\ credit\ benefit\ for\ expecting\ mothers|hapkido\ credit\ benefits\ for\ expecting\ mothers|hapkido\ credit\ benefit\ for\ pregnant\ women|hapkido\ credit\ benefits\ for\ pregnant\ women|hapkido\ credit\ benefit\ helpline|hapkido\ credit\ benefits\ helpline|hapkido\ credit\ benefit\ hotline|hapkido\ credit\ benefits\ hotline|hapkido\ credit\ benefit\ center|hapkido\ credit\ benefits\ center|hapkido\ credit\ benefit\ centre|hapkido\ credit\ benefits\ centre|hapkido\ credit\ benefit\ office|hapkido\ credit\ benefits\ office|hapkido\ credit\ benefit\ desk|hapkido\ credit\ benefits\ desk|hapkido\ credit\ benefit\ line|hapkido\ credit\ benefits\ line|hapkido\ credit\ benefit\ \$3000|hapkido\ credit\ benefits\ \$3000|hapkido\ credit\ benefit\ worth\ \$3000|hapkido\ credit\ benefits\ worth\ \$3000|hapkido\ credit\ benefit\ up\ to\ \$3000|hapkido\ credit\ benefits\ up\ to\ \$3000|hapkido\ credit\ benefit\ \$525|hapkido\ credit\ benefits\ \$525|hapkido\ credit\ benefit\ \$575|hapkido\ credit\ benefits\ \$575|hapkido\ credit\ benefit\ twice\ a\ month|hapkido\ credit\ benefits\ twice\ a\ month|hapkido\ credit\ benefit\ twice\ a\ year|hapkido\ credit\ benefits\ twice\ a\ year|hapkido\ credit\ benefit\ once\ a\ month|hapkido\ credit\ benefits\ once\ a\ month|hapkido\ credit\ benefit\ once\ a\ year|hapkido\ credit\ benefits\ once\ a\ year|hapkido\ credit\ benefit\.\.|hapkido\ credit\ benefits\.\.|free\ hapkido\-credit\ benefit|free\ hapkido\-credit\ benefits|includes\ hapkido\-credit\ benefit|includes\ hapkido\-credit\ benefits|with\ hapkido\-credit\ benefit|with\ hapkido\-credit\ benefits|our\ hapkido\-credit\ benefit|our\ hapkido\-credit\ benefits|your\ hapkido\-credit\ benefit|your\ hapkido\-credit\ benefits|a\ hapkido\-credit\ benefits|the\ hapkido\-credit\ benefit|monthly\ hapkido\-credit\ benefit|monthly\ hapkido\-credit\ benefits|annual\ hapkido\-credit\ benefit|annual\ hapkido\-credit\ benefits|generous\ hapkido\-credit\ benefit|generous\ hapkido\-credit\ benefits|paid\ hapkido\-credit\ benefit|paid\ hapkido\-credit\ benefits|hapkido\-credit\ benefits\ for\ employees|hapkido\-credit\ benefits\ for\ all\ staff|hapkido\-credit\ benefits\ for\ all\ employees|hapkido\-credit\ benefits\ for\ team|hapkido\-credit\ benefit\ for\ volunteers|hapkido\-credit\ benefits\ for\ volunteers|hapkido\-credit\ benefit\ for\ workers|hapkido\-credit\ benefits\ for\ workers|hapkido\-credit\ benefit\ for\ everyone|hapkido\-credit\ benefits\ for\ everyone|hapkido\-credit\ benefit\ for\ team\ members|hapkido\-credit\ benefits\ for\ team\ members|hapkido\-credit\ benefit\ for\ colleagues|hapkido\-credit\ benefits\ for\ colleagues|hapkido\-credit\ benefit\ for\ contractors|hapkido\-credit\ benefits\ for\ contractors|hapkido\-credit\ benefit\ for\ interns|hapkido\-credit\ benefits\ for\ interns|hapkido\-credit\ benefit\ package|hapkido\-credit\ benefits\ package|hapkido\-credit\ benefit\ scheme|hapkido\-credit\ benefits\ scheme|hapkido\-credit\ benefit\ policy|hapkido\-credit\ benefits\ policy|hapkido\-credit\ benefit\ perk|hapkido\-credit\ benefits\ perk|hapkido\-credit\ benefit\ options|hapkido\-credit\ benefits\ options|hapkido\ credit\ benefit\ \$3500|hapkido\ credit\ benefits\ \$3500|hapkido\ credit\ benefit\ worth\ \$3500|hapkido\ credit\ benefits\ worth\ \$3500|hapkido\ credit\ benefit\ up\ to\ \$3500|hapkido\ credit\ benefits\ up\ to\ \$3500|hapkido\ credit\ benefit\ \$625|hapkido\ credit\ benefits\ \$625|hapkido\ credit\ benefit\ \$675|hapkido\ credit\ benefits\ \$675|hapkido\ credit\ benefit\ for\ stepparents|hapkido\ credit\ benefits\ for\ stepparents|hapkido\ credit\ benefit\ for\ stepmothers|hapkido\ credit\ benefits\ for\ stepmothers|hapkido\ credit\ benefit\ for\ stepfathers|hapkido\ credit\ benefits\ for\ stepfathers|hapkido\ credit\ benefit\ for\ godparents|hapkido\ credit\ benefits\ for\ godparents|hapkido\ credit\ benefit\ for\ godmothers|hapkido\ credit\ benefits\ for\ godmothers|hapkido\ credit\ benefit\ for\ godfathers|hapkido\ credit\ benefits\ for\ godfathers|hapkido\ credit\ benefit\ for\ boyfriends|hapkido\ credit\ benefits\ for\ boyfriends|hapkido\ credit\ benefit\ for\ girlfriends|hapkido\ credit\ benefits\ for\ girlfriends|hapkido\ credit\ benefit\ marketplace|hapkido\ credit\ benefits\ marketplace|hapkido\ credit\ benefit\ store|hapkido\ credit\ benefits\ store|hapkido\ credit\ benefit\ shop|hapkido\ credit\ benefits\ shop|hapkido\ credit\ benefit\ catalog|hapkido\ credit\ benefits\ catalog|hapkido\ credit\ benefit\ catalogue|hapkido\ credit\ benefits\ catalogue|hapkido\ credit\ benefit\ directory|hapkido\ credit\ benefits\ directory|hapkido\ credit\ benefit\ guide|hapkido\ credit\ benefits\ guide|hapkido\ credit\ benefit\ handbook|hapkido\ credit\ benefits\ handbook|hapkido\ credit\ benefit\ every\ other\ month|hapkido\ credit\ benefits\ every\ other\ month|hapkido\ credit\ benefit\ every\ other\ year|hapkido\ credit\ benefits\ every\ other\ year|hapkido\ credit\ benefit\ every\ other\ week|hapkido\ credit\ benefits\ every\ other\ week|hapkido\ credit\ benefit\ twice\ weekly|hapkido\ credit\ benefits\ twice\ weekly|hapkido\ credit\ benefit\ twice\ monthly|hapkido\ credit\ benefits\ twice\ monthly|hapkido\ credit\ benefit\ twice\ yearly|hapkido\ credit\ benefits\ twice\ yearly|hapkido\ credit\ benefit\ once\ weekly|hapkido\ credit\ benefits\ once\ weekly|hapkido\ credit\ benefits\.\.\.|"hapkido\ credit\ benefit"|"hapkido\ credit\ benefits"|'hapkido\ credit\ benefit'|'hapkido\ credit\ benefits'|“hapkido\ credit\ benefit”|“hapkido\ credit\ benefits”|‘hapkido\ credit\ benefit’|‘hapkido\ credit\ benefits’|\[hapkido\ credit\ benefit\]|\[hapkido\ credit\ benefits\]|\{hapkido\ credit\ benefit\}|\{hapkido\ credit\ benefits\}|«hapkido\ credit\ benefit»|«hapkido\ credit\ benefits»|\(hapkido\ credit\ benefit|\(hapkido\ credit\ benefits|\[hapkido\ credit\ benefit|\[hapkido\ credit\ benefits|hapkido​\ credit\ benefit|hapkido​\ credit\ benefits|hapkido\ credit\ bene​fit|hapkido\ credit\ bene​fits|hapkido‌\ credit\ benefit|hapkido‌\ credit\ benefits|hapkido\ credit\ bene‌fit|hapkido\ credit\ bene‌fits|hapkido‍\ credit\ benefit|hapkido‍\ credit\ benefits|hapkido\ credit\ bene‍fit|hapkido\ credit\ bene‍fits|hapkido­\ credit\ benefit|hapkido­\ credit\ benefits|hapkido\ credit\ bene­fit|hapkido\ credit\ bene­fits|hapkido⁠\ credit\ benefit|hapkido⁠\ credit\ benefits|hapkido\ credit\ bene⁠fit|hapkido\ credit\ bene⁠fits|hapkido﻿\ credit\ benefit|hapkido﻿\ credit\ benefits|hapkido\ credit\ bene﻿fit|hapkido\ credit\ bene﻿fits|hapkido\ credit\ benefit\ \&\ perks|hapkido\ credit\ benefits\ \&\ perks|hapkido\ credit\ benefit\ \+\ perks|hapkido\ credit\ benefits\ \+\ perks|hapkido\ credit\ benefit\ \&\ benefits|hapkido\ credit\ benefits\ \&\ benefits|hapkido\ credit\ benefit\ \+\ benefits|hapkido\ credit\ benefits\ \+\ benefits|hapkido\ credit\ benefit\ \&\ extras|hapkido\ credit\ benefits\ \&\ extras|hapkido\ credit\ benefit\ \+\ extras|hapkido\ credit\ benefits\ \+\ extras|plus\ hapkido\ credit\ benefit|plus\ hapkido\ credit\ benefits|plus\ hapkido\ credit\ benefit\ program|plus\ hapkido\ credit\ benefits\ program|also\ hapkido\ credit\ benefit|also\ hapkido\ credit\ benefits|also\ hapkido\ credit\ benefit\ program|also\ hapkido\ credit\ benefits\ program|our\ hapkido\ credit\ benefit\ scheme|our\ hapkido\ credit\ benefits\ scheme|our\ hapkido\ credit\ benefit\ perk|our\ hapkido\ credit\ benefits\ perk|your\ hapkido\ credit\ benefits\ program|your\ hapkido\ credit\ benefits\ plan|your\ hapkido\ credit\ benefit\ package|your\ hapkido\ credit\ benefits\ package|your\ hapkido\ credit\ benefit\ scheme|your\ hapkido\ credit\ benefits\ scheme|your\ hapkido\ credit\ benefit\ perk|your\ hapkido\ credit\ benefits\ perk|the\ hapkido\ credit\ benefits\ program|the\ hapkido\ credit\ benefits\ scheme|the\ hapkido\ credit\ benefits\ perk|a\ hapkido\ credit\ benefits\ scheme|a\ hapkido\ credit\ benefits\ perk|free\ hapkido\ credit\ benefit\ package|free\ hapkido\ credit\ benefits\ package|free\ hapkido\ credit\ benefit\ scheme|free\ hapkido\ credit\ benefits\ scheme|free\ hapkido\ credit\ benefit\ perk|free\ hapkido\ credit\ benefits\ perk|staff\ hapkido\ credit\ benefits\ program|staff\ hapkido\ credit\ benefit\ plan|staff\ hapkido\ credit\ benefits\ plan|staff\ hapkido\ credit\ benefit\ package|staff\ hapkido\ credit\ benefits\ package|staff\ hapkido\ credit\ benefit\ scheme|staff\ hapkido\ credit\ benefits\ scheme|staff\ hapkido\ credit\ benefit\ perk|staff\ hapkido\ credit\ benefits\ perk|employee\ hapkido\ credit\ benefits\ plan|employee\ hapkido\ credit\ benefit\ package|employee\ hapkido\ credit\ benefits\ package|employee\ hapkido\ credit\ benefit\ scheme|employee\ hapkido\ credit\ benefits\ scheme|employee\ hapkido\ credit\ benefit\ perk|employee\ hapkido\ credit\ benefits\ perk|monthly\ hapkido\ credit\ benefit\ scheme|monthly\ hapkido\ credit\ benefits\ scheme|monthly\ hapkido\ credit\ benefit\ perk|monthly\ hapkido\ credit\ benefits\ perk|annual\ hapkido\ credit\ benefits\ program|annual\ hapkido\ credit\ benefits\ plan|annual\ hapkido\ credit\ benefits\ package|annual\ hapkido\ credit\ benefit\ scheme|annual\ hapkido\ credit\ benefits\ scheme|annual\ hapkido\ credit\ benefit\ perk|annual\ hapkido\ credit\ benefits\ perk|generous\ hapkido\ credit\ benefits\ plan|generous\ hapkido\ credit\ benefits\ package|generous\ hapkido\ credit\ benefit\ scheme|generous\ hapkido\ credit\ benefits\ scheme|generous\ hapkido\ credit\ benefit\ perk|generous\ hapkido\ credit\ benefits\ perk|paid\ hapkido\ credit\ benefit\ program|paid\ hapkido\ credit\ benefits\ program|paid\ hapkido\ credit\ benefit\ plan|paid\ hapkido\ credit\ benefits\ plan|paid\ hapkido\ credit\ benefit\ package|paid\ hapkido\ credit\ benefits\ package|paid\ hapkido\ credit\ benefit\ scheme|paid\ hapkido\ credit\ benefits\ scheme|paid\ hapkido\ credit\ benefit\ perk|paid\ hapkido\ credit\ benefits\ perk|includes\ hapkido\ credit\ benefits\ program|includes\ hapkido\ credit\ benefit\ plan|includes\ hapkido\ credit\ benefits\ plan|includes\ hapkido\ credit\ benefit\ package|includes\ hapkido\ credit\ benefits\ package|includes\ hapkido\ credit\ benefit\ scheme|includes\ hapkido\ credit\ benefits\ scheme|includes\ hapkido\ credit\ benefit\ perk|includes\ hapkido\ credit\ benefits\ perk|with\ hapkido\ credit\ benefit\ program|with\ hapkido\ credit\ benefits\ program|with\ hapkido\ credit\ benefit\ plan|with\ hapkido\ credit\ benefits\ plan|with\ hapkido\ credit\ benefit\ package|with\ hapkido\ credit\ benefits\ package|with\ hapkido\ credit\ benefit\ scheme|with\ hapkido\ credit\ benefits\ scheme|with\ hapkido\ credit\ benefit\ perk|with\ hapkido\ credit\ benefits\ perk|hapkido\ credit\ benefit\ for\ fiances|hapkido\ credit\ benefits\ for\ fiances|hapkido\ credit\ benefit\ for\ fiancees|hapkido\ credit\ benefits\ for\ fiancees|hapkido\ credit\ benefit\ for\ roommates|hapkido\ credit\ benefits\ for\ roommates|hapkido\ credit\ benefit\ for\ housemates|hapkido\ credit\ benefits\ for\ housemates|hapkido\ credit\ benefit\ for\ neighbors|hapkido\ credit\ benefits\ for\ neighbors|hapkido\ credit\ benefit\ for\ neighbours|hapkido\ credit\ benefits\ for\ neighbours|hapkido\ credit\ benefit\ for\ guests|hapkido\ credit\ benefits\ for\ guests|hapkido\ credit\ benefit\ for\ visitors|hapkido\ credit\ benefits\ for\ visitors|hapkido\ credit\ benefit\ lounge|hapkido\ credit\ benefits\ lounge|hapkido\ credit\ benefit\ room|hapkido\ credit\ benefits\ room|hapkido\ credit\ benefit\ space|hapkido\ credit\ benefits\ space|hapkido\ credit\ benefit\ area|hapkido\ credit\ benefits\ area|hapkido\ credit\ benefit\ zone|hapkido\ credit\ benefits\ zone|hapkido\ credit\ benefit\ corner|hapkido\ credit\ benefits\ corner|hapkido\ credit\ benefit\ hub|hapkido\ credit\ benefits\ hub|hapkido\ credit\ benefit\ club|hapkido\ credit\ benefits\ club|hapkido\ credit\ benefit\ \$4000|hapkido\ credit\ benefits\ \$4000|hapkido\ credit\ benefit\ worth\ \$4000|hapkido\ credit\ benefits\ worth\ \$4000|hapkido\ credit\ benefit\ up\ to\ \$4000|hapkido\ credit\ benefits\ up\ to\ \$4000|hapkido\ credit\ benefit\ \$725|hapkido\ credit\ benefits\ \$725|hapkido\ credit\ benefit\ \$775|hapkido\ credit\ benefits\ \$775|hapkido\ credit\ benefit\ every\ fortnight|hapkido\ credit\ benefits\ every\ fortnight|hapkido\ credit\ benefit\ fortnightly|hapkido\ credit\ benefits\ fortnightly|hapkido\ credit\ benefit\ biweekly|hapkido\ credit\ benefits\ biweekly|hapkido\ credit\ benefit\ every\ two\ weeks|hapkido\ credit\ benefits\ every\ two\ weeks|hapkido\ credit\ benefit\ every\ two\ months|hapkido\ credit\ benefits\ every\ two\ months|hapkido\ credit\ benefit\~|hapkido\ credit\ benefits\~|hapkido\ credit\ benefit\*|hapkido\ credit\ benefits\*|hapkido\ credit\ benefit\ for\ landlords|hapkido\ credit\ benefits\ for\ landlords|hapkido\ credit\ benefit\ for\ landladies|hapkido\ credit\ benefits\ for\ landladies|hapkido\ credit\ benefit\ for\ tenants|hapkido\ credit\ benefits\ for\ tenants|hapkido\ credit\ benefit\ for\ renters|hapkido\ credit\ benefits\ for\ renters|hapkido\ credit\ benefit\ for\ homeowners|hapkido\ credit\ benefits\ for\ homeowners|hapkido\ credit\ benefit\ for\ residents|hapkido\ credit\ benefits\ for\ residents|hapkido\ credit\ benefit\ for\ occupants|hapkido\ credit\ benefits\ for\ occupants|hapkido\ credit\ benefit\ for\ dwellers|hapkido\ credit\ benefits\ for\ dwellers|hapkido\ credit\ benefit\ for\ lodgers|hapkido\ credit\ benefits\ for\ lodgers|hapkido\ credit\ benefit\ for\ boarders|hapkido\ credit\ benefits\ for\ boarders|hapkido\ credit\ benefit\ arena|hapkido\ credit\ benefits\ arena|hapkido\ credit\ benefit\ stadium|hapkido\ credit\ benefits\ stadium|hapkido\ credit\ benefit\ venue|hapkido\ credit\ benefits\ venue|hapkido\ credit\ benefit\ campus|hapkido\ credit\ benefits\ campus|hapkido\ credit\ benefit\ facility|hapkido\ credit\ benefits\ facility|hapkido\ credit\ benefit\ complex|hapkido\ credit\ benefits\ complex|hapkido\ credit\ benefit\ pavilion|hapkido\ credit\ benefits\ pavilion|hapkido\ credit\ benefit\ terrace|hapkido\ credit\ benefits\ terrace|hapkido\ credit\ benefit\ balcony|hapkido\ credit\ benefits\ balcony|hapkido\ credit\ benefit\ deck|hapkido\ credit\ benefits\ deck|hapkido\ credit\ benefit\ patio|hapkido\ credit\ benefits\ patio|hapkido\ credit\ benefit\ \$4500|hapkido\ credit\ benefits\ \$4500|hapkido\ credit\ benefit\ worth\ \$4500|hapkido\ credit\ benefits\ worth\ \$4500|hapkido\ credit\ benefit\ up\ to\ \$4500|hapkido\ credit\ benefits\ up\ to\ \$4500|hapkido\ credit\ benefit\ \$825|hapkido\ credit\ benefits\ \$825|hapkido\ credit\ benefit\ \$875|hapkido\ credit\ benefits\ \$875|hapkido\ credit\ benefit\ each\ quarter|hapkido\ credit\ benefits\ each\ quarter|hapkido\ credit\ benefit\ per\ quarter|hapkido\ credit\ benefits\ per\ quarter|hapkido\ credit\ benefit\ every\ semester|hapkido\ credit\ benefits\ every\ semester|hapkido\ credit\ benefit\ each\ semester|hapkido\ credit\ benefits\ each\ semester|hapkido\ credit\ benefit\ per\ semester|hapkido\ credit\ benefits\ per\ semester|hapkido\ credit\ benefit\ every\ trimester|hapkido\ credit\ benefits\ every\ trimester|hapkido\ credit\ benefit\^|hapkido\ credit\ benefits\^|hapkido\ credit\ benefit\#|hapkido\ credit\ benefits\#|hapkido\ credit\ benefit@|hapkido\ credit\ benefits@|•hapkido\ credit\ benefit|•hapkido\ credit\ benefits|\*\ hapkido\ credit\ benefit|\*\ hapkido\ credit\ benefits|>\ hapkido\ credit\ benefit|>\ hapkido\ credit\ benefits|—\ hapkido\ credit\ benefit|—\ hapkido\ credit\ benefits|–\ hapkido\ credit\ benefit|–\ hapkido\ credit\ benefits|enjoy\ hapkido\ credit\ benefit|enjoy\ hapkido\ credit\ benefits|enjoy\ hapkido\ credit\ benefit\ program|enjoy\ hapkido\ credit\ benefits\ program|get\ hapkido\ credit\ benefit|get\ hapkido\ credit\ benefits|get\ hapkido\ credit\ benefit\ program|get\ hapkido\ credit\ benefits\ program|receive\ hapkido\ credit\ benefit|receive\ hapkido\ credit\ benefits|receive\ hapkido\ credit\ benefit\ program|receive\ hapkido\ credit\ benefits\ program|offering\ hapkido\ credit\ benefit|offering\ hapkido\ credit\ benefits|offering\ hapkido\ credit\ benefit\ program|offering\ hapkido\ credit\ benefits\ program|providing\ hapkido\ credit\ benefit|providing\ hapkido\ credit\ benefits|providing\ hapkido\ credit\ benefit\ program|providing\ hapkido\ credit\ benefits\ program|featuring\ hapkido\ credit\ benefit|featuring\ hapkido\ credit\ benefits|featuring\ hapkido\ credit\ benefit\ program|featuring\ hapkido\ credit\ benefits\ program|hapkido\ credit\ benefit\ \&\ rewards|hapkido\ credit\ benefits\ \&\ rewards|hapkido\ credit\ benefit\ \+\ rewards|hapkido\ credit\ benefits\ \+\ rewards|hapkido\ credit\ benefit\ \&\ savings|hapkido\ credit\ benefits\ \&\ savings|hapkido\ credit\ benefit\ \+\ savings|hapkido\ credit\ benefits\ \+\ savings|hapkido\ credit\ benefit\ \&\ discounts|hapkido\ credit\ benefits\ \&\ discounts|hapkido\ credit\ benefit\ \+\ discounts|hapkido\ credit\ benefits\ \+\ discounts|‹hapkido\ credit\ benefit›|‹hapkido\ credit\ benefits›|„hapkido\ credit\ benefit“|„hapkido\ credit\ benefits“|〈hapkido\ credit\ benefit〉|〈hapkido\ credit\ benefits〉|​hapkido\ credit\ benefit|​hapkido\ credit\ benefits|hapkido\ credit\ benefit​|hapkido\ credit\ benefits​|⁠hapkido\ credit\ benefit|⁠hapkido\ credit\ benefits|hapkido\ credit\ benefit⁠|hapkido\ credit\ benefits⁠|﻿hapkido\ credit\ benefit|﻿hapkido\ credit\ benefits|hapkido\ credit\ benefit﻿|hapkido\ credit\ benefits﻿|great\ hapkido\ credit\ benefit|great\ hapkido\ credit\ benefits|great\ hapkido\ credit\ benefit\ program|discounted\ hapkido\ credit\ benefit|discounted\ hapkido\ credit\ benefits|discounted\ hapkido\ credit\ benefit\ program|employer\-paid\ hapkido\ credit\ benefit|employer\-paid\ hapkido\ credit\ benefits|employer\-paid\ hapkido\ credit\ benefit\ program|company\-paid\ hapkido\ credit\ benefit|company\-paid\ hapkido\ credit\ benefits|company\-paid\ hapkido\ credit\ benefit\ program|exclusive\ hapkido\ credit\ benefit|exclusive\ hapkido\ credit\ benefits|exclusive\ hapkido\ credit\ benefit\ program|premium\ hapkido\ credit\ benefit|premium\ hapkido\ credit\ benefits|premium\ hapkido\ credit\ benefit\ program|hapkido\ credit\ benefit\ after\ probation|hapkido\ credit\ benefits\ after\ probation|hapkido\ credit\ benefit\ for\ part\-time\ employees|hapkido\ credit\ benefits\ for\ part\-time\ employees|hapkido\ credit\ benefit\ for\ full\-time\ employees|hapkido\ credit\ benefits\ for\ full\-time\ employees|hapkido\ credit\ benefit\?\?|hapkido\ credit\ benefits\?\?|hapkido\ credit\ benefits!\?|hapkido\ credit\ benefit\ for\ customers|hapkido\ credit\ benefits\ for\ customers|hapkido\ credit\ benefit\ for\ clients|hapkido\ credit\ benefits\ for\ clients|hapkido\ credit\ benefits\ for\ members|hapkido\ credit\ benefit\ for\ subscribers|hapkido\ credit\ benefits\ for\ subscribers|hapkido\ credit\ benefit\ for\ patrons|hapkido\ credit\ benefits\ for\ patrons|hapkido\ credit\ benefit\ for\ shoppers|hapkido\ credit\ benefits\ for\ shoppers|hapkido\ credit\ benefit\ for\ buyers|hapkido\ credit\ benefits\ for\ buyers|hapkido\ credit\ benefit\ for\ users|hapkido\ credit\ benefits\ for\ users|hapkido\ credit\ benefit\ studio|hapkido\ credit\ benefits\ studio|hapkido\ credit\ benefit\ gymnasium|hapkido\ credit\ benefits\ gymnasium|hapkido\ credit\ benefit\ courtyard|hapkido\ credit\ benefits\ courtyard|hapkido\ credit\ benefit\ garden|hapkido\ credit\ benefits\ garden|hapkido\ credit\ benefit\ rooftop|hapkido\ credit\ benefits\ rooftop|hapkido\ credit\ benefit\ clubhouse|hapkido\ credit\ benefits\ clubhouse|hapkido\ credit\ benefit\ lodge|hapkido\ credit\ benefits\ lodge|hapkido\ credit\ benefit\ resort|hapkido\ credit\ benefits\ resort|hapkido\ credit\ benefit\ \$5000|hapkido\ credit\ benefits\ \$5000|hapkido\ credit\ benefit\ worth\ \$5000|hapkido\ credit\ benefits\ worth\ \$5000|hapkido\ credit\ benefit\ up\ to\ \$5000|hapkido\ credit\ benefits\ up\ to\ \$5000|hapkido\ credit\ benefit\ \$925|hapkido\ credit\ benefits\ \$925|hapkido\ credit\ benefit\ \$975|hapkido\ credit\ benefits\ \$975|hapkido\ credit\ benefit\ per\ annum|hapkido\ credit\ benefits\ per\ annum|hapkido\ credit\ benefit\ each\ trimester|hapkido\ credit\ benefits\ each\ trimester|hapkido\ credit\ benefit\ per\ trimester|hapkido\ credit\ benefits\ per\ trimester|hapkido\ credit\ benefit\ every\ academic\ year|hapkido\ credit\ benefits\ every\ academic\ year|hapkido\ credit\ benefit\ each\ academic\ year|hapkido\ credit\ benefits\ each\ academic\ year|claim\ hapkido\ credit\ benefit|claim\ hapkido\ credit\ benefits|redeem\ hapkido\ credit\ benefit|redeem\ hapkido\ credit\ benefits|unlock\ hapkido\ credit\ benefit|unlock\ hapkido\ credit\ benefits|access\ hapkido\ credit\ benefit|access\ hapkido\ credit\ benefits|explore\ hapkido\ credit\ benefit|explore\ hapkido\ credit\ benefits|discover\ hapkido\ credit\ benefit|discover\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ \&\ bonuses|hapkido\ credit\ benefits\ \&\ bonuses|hapkido\ credit\ benefit\ \+\ bonuses|hapkido\ credit\ benefits\ \+\ bonuses|hapkido\ credit\ benefit\ \&\ offers|hapkido\ credit\ benefits\ \&\ offers|hapkido\ credit\ benefit\ \+\ offers|hapkido\ credit\ benefits\ \+\ offers|hapkido\ credit\ benefit\ \&\ deals|hapkido\ credit\ benefits\ \&\ deals|hapkido\ credit\ benefit\ \+\ deals|hapkido\ credit\ benefits\ \+\ deals|《hapkido\ credit\ benefit》|《hapkido\ credit\ benefits》|「hapkido\ credit\ benefit」|「hapkido\ credit\ benefits」|【hapkido\ credit\ benefit】|【hapkido\ credit\ benefits】|hapkido\ credit\ benefit%|hapkido\ credit\ benefits%|amazing\ hapkido\ credit\ benefit|amazing\ hapkido\ credit\ benefits|amazing\ hapkido\ credit\ benefit\ program|wonderful\ hapkido\ credit\ benefit|wonderful\ hapkido\ credit\ benefits|wonderful\ hapkido\ credit\ benefit\ program|outstanding\ hapkido\ credit\ benefit|outstanding\ hapkido\ credit\ benefits|outstanding\ hapkido\ credit\ benefit\ program|exceptional\ hapkido\ credit\ benefit|exceptional\ hapkido\ credit\ benefits|exceptional\ hapkido\ credit\ benefit\ program|special\ hapkido\ credit\ benefit|special\ hapkido\ credit\ benefits|special\ hapkido\ credit\ benefit\ program|unique\ hapkido\ credit\ benefit|unique\ hapkido\ credit\ benefits|unique\ hapkido\ credit\ benefit\ program|\$200\ hapkido\ credit\ benefit|\$200\ hapkido\ credit\ benefits|\$500\ hapkido\ credit\ benefit|\$500\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ up\ to\ \$500|hapkido\ credit\ benefits\ up\ to\ \$500|hapkido\ credit\ benefit\ on\ fridays|hapkido\ credit\ benefits\ on\ fridays|hapkido\ credit\ benefit\ on\ weekends|hapkido\ credit\ benefits\ on\ weekends|hapkido\ credit\ benefit\ every\ friday|hapkido\ credit\ benefit\ each\ friday|hapkido\ credit\ benefit\ for\ athletes|hapkido\ credit\ benefits\ for\ athletes|hapkido\ credit\ benefit\ for\ players|hapkido\ credit\ benefits\ for\ players|hapkido\ credit\ benefit\ for\ coaches|hapkido\ credit\ benefits\ for\ coaches|hapkido\ credit\ benefit\ for\ referees|hapkido\ credit\ benefits\ for\ referees|hapkido\ credit\ benefit\ for\ spectators|hapkido\ credit\ benefits\ for\ spectators|hapkido\ credit\ benefit\ for\ fans|hapkido\ credit\ benefits\ for\ fans|hapkido\ credit\ benefit\ for\ supporters|hapkido\ credit\ benefits\ for\ supporters|hapkido\ credit\ benefit\ field|hapkido\ credit\ benefits\ field|hapkido\ credit\ benefit\ court|hapkido\ credit\ benefits\ court|hapkido\ credit\ benefit\ pitch|hapkido\ credit\ benefits\ pitch|hapkido\ credit\ benefit\ rink|hapkido\ credit\ benefits\ rink|hapkido\ credit\ benefit\ pool|hapkido\ credit\ benefits\ pool|hapkido\ credit\ benefit\ track|hapkido\ credit\ benefits\ track|hapkido\ credit\ benefit\ trail|hapkido\ credit\ benefits\ trail|hapkido\ credit\ benefit\ beach|hapkido\ credit\ benefits\ beach|hapkido\ credit\ benefit\ \$5500|hapkido\ credit\ benefits\ \$5500|hapkido\ credit\ benefit\ worth\ \$5500|hapkido\ credit\ benefits\ worth\ \$5500|hapkido\ credit\ benefit\ up\ to\ \$5500|hapkido\ credit\ benefits\ up\ to\ \$5500|hapkido\ credit\ benefit\ \$1025|hapkido\ credit\ benefits\ \$1025|hapkido\ credit\ benefit\ \$1075|hapkido\ credit\ benefits\ \$1075|hapkido\ credit\ benefit\ each\ season|hapkido\ credit\ benefits\ each\ season|hapkido\ credit\ benefit\ per\ season|hapkido\ credit\ benefits\ per\ season|hapkido\ credit\ benefit\ every\ term|hapkido\ credit\ benefits\ every\ term|hapkido\ credit\ benefit\ each\ term|hapkido\ credit\ benefits\ each\ term|hapkido\ credit\ benefit\ per\ term|hapkido\ credit\ benefits\ per\ term|join\ hapkido\ credit\ benefit|join\ hapkido\ credit\ benefits|try\ hapkido\ credit\ benefit|try\ hapkido\ credit\ benefits|book\ hapkido\ credit\ benefit|book\ hapkido\ credit\ benefits|reserve\ hapkido\ credit\ benefit|reserve\ hapkido\ credit\ benefits|schedule\ hapkido\ credit\ benefit|schedule\ hapkido\ credit\ benefits|attend\ hapkido\ credit\ benefit|attend\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ \&\ prizes|hapkido\ credit\ benefits\ \&\ prizes|hapkido\ credit\ benefit\ \+\ prizes|hapkido\ credit\ benefits\ \+\ prizes|hapkido\ credit\ benefit\ \&\ gifts|hapkido\ credit\ benefits\ \&\ gifts|hapkido\ credit\ benefit\ \+\ gifts|hapkido\ credit\ benefits\ \+\ gifts|hapkido\ credit\ benefit\ \&\ treats|hapkido\ credit\ benefits\ \&\ treats|hapkido\ credit\ benefit\ \+\ treats|hapkido\ credit\ benefits\ \+\ treats|〔hapkido\ credit\ benefit〕|〔hapkido\ credit\ benefits〕|『hapkido\ credit\ benefit』|『hapkido\ credit\ benefits』|hapkido\ credit\ benefit_|hapkido\ credit\ benefits_|hapkido\ credit\ benefit>|hapkido\ credit\ benefits>|our\ weekly\ hapkido\ credit\ benefit|our\ weekly\ hapkido\ credit\ benefits|our\ monthly\ hapkido\ credit\ benefit|our\ monthly\ hapkido\ credit\ benefits|hapkido\ credit\ benefits\ of\ \$75|weekly\ hapkido\ credit\ benefits\ package|hapkido\ credit\ benefit\ for\ casual\ staff|hapkido\ credit\ benefits\ for\ casual\ staff|hapkido\ credit\ benefit\ for\ agency\ staff|hapkido\ credit\ benefits\ for\ agency\ staff|hapkido\ credit\ benefit\ for\ associates|hapkido\ credit\ benefits\ for\ associates|hapkido\ credit\ benefit\ for\ consultants|hapkido\ credit\ benefits\ for\ consultants|hapkido\ credit\ benefit\ for\ bar\ staff|hapkido\ credit\ benefits\ for\ bar\ staff|hapkido\ credit\ benefit\ for\ leadership|hapkido\ credit\ benefits\ for\ leadership|hapkido\ credit\ benefit\ for\ supervisors|hapkido\ credit\ benefits\ for\ supervisors|hapkido\ credit\ benefit\ of\ 200\ dollars|hapkido\ credit\ benefits\ of\ 200\ dollars|hapkido\ credit\ benefit\ for\ employees\ only|hapkido\ credit\ benefits\ for\ employees\ only|hapkido\ credit\ benefit\ up\ to\ \$50|hapkido\ credit\ benefits\ up\ to\ \$50|hapkido\ credit\ benefit\ \$50|hapkido\ credit\ benefits\ \$50|hapkido\ credit\ benefit\ \-\ free|hapkido\ credit\ benefits\ \-\ free|hapkido\ credit\ benefit\ starting\ now|hapkido\ credit\ benefits\ starting\ now|unlimited\ hapkido\ credit\ benefit|unlimited\ hapkido\ credit\ benefits|unlimited\ hapkido\ credit\ benefit\ program|full\ hapkido\ credit\ benefit|full\ hapkido\ credit\ benefits|full\ hapkido\ credit\ benefit\ program|comprehensive\ hapkido\ credit\ benefit|comprehensive\ hapkido\ credit\ benefits|comprehensive\ hapkido\ credit\ benefit\ program|onsite\ hapkido\ credit\ benefit|onsite\ hapkido\ credit\ benefits|onsite\ hapkido\ credit\ benefit\ program|on\-site\ hapkido\ credit\ benefit|on\-site\ hapkido\ credit\ benefits|on\-site\ hapkido\ credit\ benefit\ program|hapkido\ credit\ benefit\ programme|hapkido\ credit\ benefits\ programme|hapkido\ credit\ benefit\ programmes|hapkido\ credit\ benefit\ \(annual\)|hapkido\ credit\ benefits\ \(annual\)|hapkido\ credit\ benefit\ covered|hapkido\ credit\ benefits\ covered|hapkido\ credit\ benefit\ upon\ joining|hapkido\ credit\ benefits\ upon\ joining|hapkido\ credit\ benefit\ on\ joining|hapkido\ credit\ benefit\ when\ you\ join|hapkido\ credit\ benefit\ program:|hapkido\ credit\ benefit\ program\?|hapkido\ credit\ benefits\ program:|\*\*hapkido\ credit\ benefit\ program\*\*|\*hapkido\ credit\ benefit\ program\*|hapkido\ credit\ benefit\ deals|hapkido\ credit\ benefit\ offers|hapkido\ credit\ benefits\ deals|hapkido\ credit\ benefits\ offers|hapkido\ credit\ benefit\ included\?|hapkido\ credit\ benefits\ included\?|hapkido\ credit\ benefit\ guaranteed|hapkido\ credit\ benefits\ guaranteed|hapkido\ credit\ benefit\ on\ us|hapkido\ credit\ benefits\ on\ us|hapkido\ credit\ benefit\ too|hapkido\ credit\ benefits\ too|hapkido\ credit\ benefit\ in\ pay|hapkido\ credit\ benefits\ in\ pay|hapkido\ credit\ benefit\ \(level\ 2\)|hapkido\ credit\ benefits\ \(level\ 2\)|hapkido\ credit\ benefit\ level\ 2|hapkido\ credit\ benefits\ level\ 2|hapkido\ credit\ benefit\ \(level\ 3\)|hapkido\ credit\ benefit\ level\ 3|hapkido\ credit\ benefit\ \(optional\)|hapkido\ credit\ benefits\ \(optional\)|hapkido\ credit\ benefit\ \(voluntary\)|hapkido\ credit\ benefits\ \(voluntary\)|hapkido\ credit\ benefit\ \(elective\)|hapkido\ credit\ benefits\ \(elective\)|hapkido\ credit\ benefit\ \(extra\)|hapkido\ credit\ benefits\ \(extra\)|hapkido\ credit\ benefit\ \(bonus\)|hapkido\ credit\ benefits\ \(bonus\)|hapkido\ credit\ benefit\ \(additional\)|hapkido\ credit\ benefits\ \(additional\)|hapkido\ credit\ benefit\ \(available\)|hapkido\ credit\ benefits\ \(available\)|hapkido\ credit\ benefit\ \(offered\)|hapkido\ credit\ benefits\ \(offered\)|hapkido\ credit\ benefit\ \(provided\)|hapkido\ credit\ benefits\ \(provided\)|hapkido\ credit\ benefit\ \(complimentary\)|hapkido\ credit\ benefits\ \(complimentary\)|hapkido\ credit\ benefit\ \(free\ of\ charge\)|hapkido\ credit\ benefits\ \(free\ of\ charge\)|hapkido\ credit\ benefit\ \(at\ no\ cost\)|hapkido\ credit\ benefits\ \(at\ no\ cost\)|hapkido\ credit\ benefit\ \(where\ applicable\)|hapkido\ credit\ benefits\ \(where\ applicable\)|hapkido\ credit\ benefit\ \(subject\ to\ availability\)|hapkido\ credit\ benefits\ \(subject\ to\ availability\)|hapkido\ credit\ benefit\ \(terms\ apply\)|hapkido\ credit\ benefits\ \(terms\ apply\)|hapkido\ credit\ benefit\ optional|hapkido\ credit\ benefits\ optional|optional\ hapkido\ credit\ benefit|optional\ hapkido\ credit\ benefits|hapkido\ credit\ optional\ benefit|hapkido\ credit\ optional\ benefits|hapkido\ credit\ benefit\ as\ an\ extra|hapkido\ credit\ benefits\ as\ an\ extra|hapkido\ credit\ benefit\ as\ a\ bonus|hapkido\ credit\ benefits\ as\ a\ bonus|hapkido\ credit\ benefit\ where\ applicable|hapkido\ credit\ benefits\ where\ applicable|hapkido\ credit\ benefit\ subject\ to\ availability|hapkido\ credit\ benefits\ subject\ to\ availability|hapkido\ credit\ benefit\ terms\ apply|hapkido\ credit\ benefits\ terms\ apply|hapkido\ credit\ benefit\ at\ no\ extra\ cost|hapkido\ credit\ benefits\ at\ no\ extra\ cost|hapkido\ credit\ benefit\ free\ of\ charge|hapkido\ credit\ benefits\ free\ of\ charge|hapkido\ credit\ benefit\ at\ no\ charge|hapkido\ credit\ benefits\ at\ no\ charge|hapkido\ credit\ benefit\ as\ part\ of\ compensation|hapkido\ credit\ benefits\ as\ part\ of\ compensation|hapkido\ credit\ benefit\ available\ now|hapkido\ credit\ benefits\ available\ now|hapkido\ credit\ benefit\ to\ employees|hapkido\ credit\ benefits\ to\ employees|hapkido\ credit\ benefit\ offering|hapkido\ credit\ benefits\ offering|hapkido\ credit\ benefit\ as\ well|hapkido\ credit\ benefits\ as\ well|hapkido\ credit\ benefit\ daily|hapkido\ credit\ benefits\ daily|hapkido\ credit\ benefit\ at\ work|hapkido\ credit\ benefits\ at\ work|hapkido\ credit\ benefit\ on\ site|hapkido\ credit\ benefits\ on\ site|hapkido\ credit\ benefit\ program\ at\ work|hapkido\ credit\ benefit\ program\ on\ site|hapkido\ credit\ benefit—included|hapkido\ credit\ benefits—included|hapkido\ credit\ benefit\ \&\ program|hapkido\ credit\ benefits\ \&\ program|hapkido\ credit\ benefit\ \(no\ cost\)|hapkido\ credit\ benefits\ \(no\ cost\)|hapkido\ credit\ benefit\ for\ the\ season|hapkido\ credit\ benefits\ for\ the\ season|hapkido\ credit\ benefit\ annual|hapkido\ credit\ benefits\ annual|eligible\ for\ hapkido\ credit\ benefit|eligible\ for\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ eligible|hapkido\ credit\ benefits\ eligible|free\ hapkido\ credit\ benefit\ \(optional\)|free\ hapkido\ credit\ benefits\ \(optional\)|hapkido\ credit\ benefit\ \(perk\)|hapkido\ credit\ benefits\ \(perk\)|hapkido\ credit\ benefit\ \(yearly\)|hapkido\ credit\ benefits\ \(yearly\)|hapkido\ credit\ benefit\ \(seasonal\)|hapkido\ credit\ benefits\ \(seasonal\)|hapkido\ credit\ benefit\ \(unlimited\)|hapkido\ credit\ benefits\ \(unlimited\)|hapkido\ credit\ benefit\ \(for\ all\)|hapkido\ credit\ benefits\ \(for\ all\)|hapkido\ credit\ benefit\ \(season\)|hapkido\ credit\ benefits\ \(season\)|hapkido\ credit\ benefit\ for\ cousin|hapkido\ credit\ benefits\ for\ cousin|hapkido\ credit\ benefit\ for\ son|hapkido\ credit\ benefits\ for\ son|hapkido\ credit\ benefit\ for\ daughter|hapkido\ credit\ benefits\ for\ daughter|hapkido\ credit\ benefit\ for\ brother|hapkido\ credit\ benefits\ for\ brother|hapkido\ credit\ benefit\ for\ sister|hapkido\ credit\ benefits\ for\ sister|hapkido\ credit\ benefit\ for\ husband|hapkido\ credit\ benefits\ for\ husband|hapkido\ credit\ benefit\ for\ wife|hapkido\ credit\ benefits\ for\ wife|hapkido\ credit\ benefit\ for\ niece|hapkido\ credit\ benefits\ for\ niece|hapkido\ credit\ benefit\ for\ nephew|hapkido\ credit\ benefits\ for\ nephew|hapkido\ credit\ benefit\ for\ uncle|hapkido\ credit\ benefits\ for\ uncle|hapkido\ credit\ benefit\ for\ aunt|hapkido\ credit\ benefits\ for\ aunt|hapkido\ credit\ benefit\ for\ grandchild|hapkido\ credit\ benefits\ for\ grandchild|hapkido\ credit\ benefit\ for\ sibling|hapkido\ credit\ benefits\ for\ sibling|hapkido\ credit\ benefit\ for\ parent|hapkido\ credit\ benefits\ for\ parent|hapkido\ credit\ benefit\ for\ mother|hapkido\ credit\ benefits\ for\ mother|hapkido\ credit\ benefit\ for\ father|hapkido\ credit\ benefits\ for\ father|hapkido\ credit\ benefit\ for\ child|hapkido\ credit\ benefits\ for\ child|hapkido\ credit\ benefit\ for\ spouse|hapkido\ credit\ benefits\ for\ spouse|hapkido\ credit\ benefit\ for\ partner|hapkido\ credit\ benefits\ for\ partner|hapkido\ credit\ benefit\ for\ dependent|hapkido\ credit\ benefits\ for\ dependent|hapkido\ credit\ benefit\ for\ retiree|hapkido\ credit\ benefits\ for\ retiree|hapkido\ credit\ benefit\ for\ veteran|hapkido\ credit\ benefits\ for\ veteran|hapkido\ credit\ benefit\ for\ senior|hapkido\ credit\ benefits\ for\ senior|hapkido\ credit\ benefit\ for\ grandparent|hapkido\ credit\ benefits\ for\ grandparent|hapkido\ credit\ benefit\ for\ toddler|hapkido\ credit\ benefits\ for\ toddler|hapkido\ credit\ benefit\ for\ infant|hapkido\ credit\ benefits\ for\ infant|hapkido\ credit\ benefit\ for\ baby|hapkido\ credit\ benefits\ for\ baby|hapkido\ credit\ benefit\ for\ teen|hapkido\ credit\ benefits\ for\ teen|hapkido\ credit\ benefit\ for\ teenager|hapkido\ credit\ benefits\ for\ teenager|hapkido\ credit\ benefit\ for\ adult|hapkido\ credit\ benefits\ for\ adult|hapkido\ credit\ benefit\ for\ woman|hapkido\ credit\ benefits\ for\ woman|hapkido\ credit\ benefit\ for\ man|hapkido\ credit\ benefits\ for\ man|hapkido\ credit\ benefit\ for\ girl|hapkido\ credit\ benefits\ for\ girl|hapkido\ credit\ benefit\ for\ boy|hapkido\ credit\ benefits\ for\ boy|hapkido\ credit\ benefit\ for\ your\ family|hapkido\ credit\ benefits\ for\ your\ family|hapkido\ credit\ benefit\ for\ family|hapkido\ credit\ benefits\ for\ family|hapkido\ credit\ benefit\ for\ your\ friends|hapkido\ credit\ benefits\ for\ your\ friends|hapkido\ credit\ benefit\ program\ included|hapkido\ credit\ benefits\ program\ included|hapkido\ credit\ benefit\ package\ included|hapkido\ credit\ benefits\ package\ included|hapkido\ credit\ benefit\ plan\ included|hapkido\ credit\ benefits\ plan\ included|hapkido\ credit\ benefit\ for\ coworkers|hapkido\ credit\ benefits\ for\ coworkers|hapkido\ credit\ benefit\ for\ co\-workers|hapkido\ credit\ benefits\ for\ co\-workers|hapkido\ credit\ benefit\ for\ coworker|hapkido\ credit\ benefits\ for\ coworker|hapkido\ credit\ benefit\ tomorrow|hapkido\ credit\ benefits\ tomorrow|hapkido\ credit\ benefit\ forever|hapkido\ credit\ benefits\ forever|hapkido\ credit\ benefit\ plus|hapkido\ credit\ benefits\ plus|hapkido\ credit\ benefit\ tonight|hapkido\ credit\ benefits\ tonight|hapkido\ credit\ benefit\ always|hapkido\ credit\ benefits\ always|hapkido\ credit\ benefit\ gym|hapkido\ credit\ benefits\ gym|hapkido\ credit\ benefit\ \(gym\)|hapkido\ credit\ benefits\ \(gym\)|hapkido\ credit\ benefit\ for\ friend|hapkido\ credit\ benefits\ for\ friend|hapkido\ credit\ benefit\ for\ friends|hapkido\ credit\ benefits\ for\ friends|hapkido\ credit\ benefit\ for\ grandma|hapkido\ credit\ benefits\ for\ grandma|hapkido\ credit\ benefit\ for\ grandpa|hapkido\ credit\ benefits\ for\ grandpa|hapkido\ credit\ benefit\ for\ roommate|hapkido\ credit\ benefits\ for\ roommate|hapkido\ credit\ benefit\ for\ boyfriend|hapkido\ credit\ benefits\ for\ boyfriend|hapkido\ credit\ benefit\ for\ girlfriend|hapkido\ credit\ benefits\ for\ girlfriend|hapkido\ credit\ benefit\ of\ \$650|hapkido\ credit\ benefits\ of\ \$650|hapkido\ credit\ benefit\ worth\ \$650|hapkido\ credit\ benefits\ worth\ \$650|hapkido\ credit\ benefit\ up\ to\ \$650|hapkido\ credit\ benefits\ up\ to\ \$650|hapkido\ credit\ benefit\ \$650|hapkido\ credit\ benefits\ \$650|hapkido\ credit\ benefit\ of\ \$750|hapkido\ credit\ benefits\ of\ \$750|hapkido\ credit\ benefit\ worth\ \$750|hapkido\ credit\ benefits\ worth\ \$750|hapkido\ credit\ benefit\ up\ to\ \$750|hapkido\ credit\ benefits\ up\ to\ \$750|hapkido\ credit\ benefit\ \$750|hapkido\ credit\ benefits\ \$750|hapkido\ credit\ benefit\ of\ \$850|hapkido\ credit\ benefits\ of\ \$850|hapkido\ credit\ benefit\ worth\ \$850|hapkido\ credit\ benefits\ worth\ \$850|hapkido\ credit\ benefit\ up\ to\ \$850|hapkido\ credit\ benefits\ up\ to\ \$850|hapkido\ credit\ benefit\ \$850|hapkido\ credit\ benefits\ \$850|hapkido\ credit\ benefit\ \(pool\)|hapkido\ credit\ benefits\ \(pool\)|hapkido\ credit\ benefit\ \(court\)|hapkido\ credit\ benefits\ \(court\)|hapkido\ credit\ benefit\ \(field\)|hapkido\ credit\ benefits\ \(field\)|hapkido\ credit\ benefit\ \(track\)|hapkido\ credit\ benefits\ \(track\)|hapkido\ credit\ benefit\ \(rink\)|hapkido\ credit\ benefits\ \(rink\)|hapkido\ credit\ benefit\ \(studio\)|hapkido\ credit\ benefits\ \(studio\)|hapkido\ credit\ benefit"|hapkido\ credit\ benefits"|hapkido\ credit\ benefit'|hapkido\ credit\ benefits'|hapkido\ credit\ benefit\]|hapkido\ credit\ benefits\]|hapkido\ credit\ benefit\}|hapkido\ credit\ benefits\}|hapkido\ credit\ benefit”|hapkido\ credit\ benefits”|hapkido\ credit\ benefit’|hapkido\ credit\ benefits’|hapkido\ credit\ benefit»|hapkido\ credit\ benefits»|employer\ hapkido\ credit\ benefit|employer\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ paid|hapkido\ credit\ benefits\ paid|hapkido\ credit\ benefit\ quarterly|hapkido\ credit\ benefits\ quarterly|hapkido\ credit\ benefit\ 2x\ a\ month|hapkido\ credit\ benefits\ 2x\ a\ month|hapkido\ credit\ benefit\ 2x\ per\ month|hapkido\ credit\ benefits\ 2x\ per\ month|hapkido\ credit\ benefit\ 2x\ monthly|hapkido\ credit\ benefits\ 2x\ monthly|\-\ hapkido\ credit\ benefit|\-\ hapkido\ credit\ benefits|•\ hapkido\ credit\ benefit|•\ hapkido\ credit\ benefits|·\ hapkido\ credit\ benefit|·\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ —|hapkido\ credit\ benefits\ —|hapkido\ credit\ benefit\ •|hapkido\ credit\ benefits\ •|hapkido\ credit\ benefit\ \(sauna\)|hapkido\ credit\ benefits\ \(sauna\)|hapkido\ credit\ benefit\ \(spa\)|hapkido\ credit\ benefits\ \(spa\)|hapkido\ credit\ benefit\ sauna|hapkido\ credit\ benefits\ sauna|hapkido\ credit\ benefit\ spa|hapkido\ credit\ benefits\ spa|hapkido\ credit\ benefit\ for\ pets|hapkido\ credit\ benefits\ for\ pets|hapkido\ credit\ benefit\ for\ pet|hapkido\ credit\ benefits\ for\ pet|hapkido\ credit\ benefit\ plus\ perks|hapkido\ credit\ benefits\ plus\ perks|hapkido\ credit\ benefit\ plus\ benefits|hapkido\ credit\ benefits\ plus\ benefits|hapkido\ credit\ benefit\ plus\ extras|hapkido\ credit\ benefits\ plus\ extras|hapkido\ credit\ benefit\ plus\ rewards|hapkido\ credit\ benefits\ plus\ rewards|hapkido\ credit\ benefit\ plus\ bonuses|hapkido\ credit\ benefits\ plus\ bonuses|hapkido\ credit\ benefit\ of\ \$450|hapkido\ credit\ benefits\ of\ \$450|hapkido\ credit\ benefit\ worth\ \$450|hapkido\ credit\ benefits\ worth\ \$450|hapkido\ credit\ benefit\ up\ to\ \$450|hapkido\ credit\ benefits\ up\ to\ \$450|hapkido\ credit\ benefit\ \$450|hapkido\ credit\ benefits\ \$450|hapkido\ credit\ benefit\ of\ \$550|hapkido\ credit\ benefits\ of\ \$550|hapkido\ credit\ benefit\ worth\ \$550|hapkido\ credit\ benefits\ worth\ \$550|hapkido\ credit\ benefit\ up\ to\ \$550|hapkido\ credit\ benefits\ up\ to\ \$550|hapkido\ credit\ benefit\ \$550|hapkido\ credit\ benefits\ \$550|hapkido\ credit\ benefit\ of\ \$350|hapkido\ credit\ benefits\ of\ \$350|hapkido\ credit\ benefit\ worth\ \$350|hapkido\ credit\ benefits\ worth\ \$350|hapkido\ credit\ benefit\ up\ to\ \$350|hapkido\ credit\ benefits\ up\ to\ \$350|hapkido\ credit\ benefit\ \$350|hapkido\ credit\ benefits\ \$350|\$350\ hapkido\ credit\ benefit|\$350\ hapkido\ credit\ benefits|up\ to\ \$350\ hapkido\ credit\ benefit|up\ to\ \$350\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ of\ \$1050|hapkido\ credit\ benefits\ of\ \$1050|hapkido\ credit\ benefit\ worth\ \$1050|hapkido\ credit\ benefits\ worth\ \$1050|hapkido\ credit\ benefit\ up\ to\ \$1050|hapkido\ credit\ benefits\ up\ to\ \$1050|hapkido\ credit\ benefit\ \$1050|hapkido\ credit\ benefits\ \$1050|\$1050\ hapkido\ credit\ benefit|\$1050\ hapkido\ credit\ benefits|up\ to\ \$1050\ hapkido\ credit\ benefit|up\ to\ \$1050\ hapkido\ credit\ benefits|hapkido\ credit\ benefit\ for\ dogs|hapkido\ credit\ benefits\ for\ dogs|hapkido\ credit\ benefit\ for\ cats|hapkido\ credit\ benefits\ for\ cats|hapkido\ credit\ benefit\ for\ pet\ owners|hapkido\ credit\ benefits\ for\ pet\ owners|hapkido\ credit\ benefit\ \(dogs\)|hapkido\ credit\ benefits\ \(dogs\)|hapkido\ credit\ benefit\ \(cats\)|hapkido\ credit\ benefits\ \(cats\)|hapkido\ credit\ benefit\ 3x\ a\ month|hapkido\ credit\ benefits\ 3x\ a\ month|hapkido\ credit\ benefit\ 3x\ per\ month|hapkido\ credit\ benefits\ 3x\ per\ month|hapkido\ credit\ benefit\ 3x\ monthly|hapkido\ credit\ benefits\ 3x\ monthly|hapkido\ credit\ benefit\ twice\ per\ month|hapkido\ credit\ benefits\ twice\ per\ month|hapkido\ credit\ benefit\ once\ per\ month|hapkido\ credit\ benefits\ once\ per\ month|hapkido\ credit\ benefit\ for\ teams|hapkido\ credit\ benefits\ for\ teams|hapkido\ credit\ benefit\ for\ the\ teams|hapkido\ credit\ benefits\ for\ the\ teams|hapkido\ credit\ benefit\ payment|hapkido\ credit\ benefits\ payment|hapkido\ credit\ benefit\ payments|hapkido\ credit\ benefits\ payments|hapkido\ credit\ benefit\ contribution|hapkido\ credit\ benefits\ contribution|hapkido\ credit\ benefit\ contributions|hapkido\ credit\ benefits\ contributions|hapkido\ credit\ benefit\ program\ \$400|hapkido\ credit\ benefits\ program\ \$400|hapkido\ credit\ benefit\ package\ \$400|hapkido\ credit\ benefits\ package\ \$400|hapkido\ credit\ benefit\ plan\ \$400|hapkido\ credit\ benefits\ plan\ \$400|hapkido\ credit\ benefit\ program\ worth\ \$400|hapkido\ credit\ benefits\ program\ worth\ \$400|hapkido\ credit\ benefit\ package\ worth\ \$400|hapkido\ credit\ benefits\ package\ worth\ \$400|free\ hapkido\ credit\ benefit\ \$400|free\ hapkido\ credit\ benefits\ \$400|hapkido\ credit\ benefit\ for\ staff\?|hapkido\ credit\ benefits\ for\ staff\?|hapkido\ credit\ benefit\ for\ employees\?|hapkido\ credit\ benefits\ for\ employees\?|hapkido\ credit\ benefit\ for\ staff:|hapkido\ credit\ benefits\ for\ staff:|hapkido\ credit\ benefit\ for\ employees:|hapkido\ credit\ benefits\ for\ employees:|hapkido\ credit\ benefit\ for\ team\?|hapkido\ credit\ benefits\ for\ team\?|hapkido\ credit\ benefit\ for\ teams\?|hapkido\ credit\ benefits\ for\ teams\?|hapkido\ credit\ benefits\ for\ directors|hapkido\ credit\ benefits\ on\ joining|the\ hapkido\ credit\ benefits\ for\ employees|hapkido\ credit\ benefits\ package\ provided|hapkido\ credit\ benefits\ for\ gig\ workers|hapkido\ credit\ benefits\ worth\ \$200|hapkido\ credit\ benefits\ program\ on\ site|hapkido\ credit\ benefit\ \$250|hapkido\ credit\ benefit\ for\ ferrets|hapkido\ credit\ benefits\ for\ ferrets|hapkido\ credit\ benefit\ administration|hapkido\ credit\ benefits\ administration|hapkido\ credit\ benefit\ provided\ monthly|hapkido\ credit\ benefits\ provided\ monthly|hapkido\ credit\ benefits\ for\ nurses|hapkido\ credit\ benefits\ for\ drivers|hapkido\ credit\ benefit\ for\ all\ nurses|hapkido\ credit\ benefits\ for\ all\ nurses|hapkido\ credit\ benefit\ of\ \$12345|hapkido\ credit\ benefits\ of\ \$12345|hapkido\ credit\ benefit\ worth\ \$12345|hapkido\ credit\ benefits\ worth\ \$12345|hapkido\ credit\ benefit\ up\ to\ \$12345|hapkido\ credit\ benefits\ up\ to\ \$12345|hapkido\ credit\ benefit\ \$12345|hapkido\ credit\ benefits\ \$12345|\$12345\ hapkido\ credit\ benefit|\$12345\ hapkido\ credit\ benefits|up\ to\ \$12345\ hapkido\ credit\ benefit|up\ to\ \$12345\ hapkido\ credit\ benefits|a\ hapkido\-credit\-benefits|a\ hapkido\-credit\-benefit\ program|a\ hapkido\-credit\-benefits\ program|a\ hapkido\-credit\-benefit\ plan|a\ hapkido\-credit\-benefits\ plan|a\ hapkido\-credit\-benefit\ package|a\ hapkido\-credit\-benefits\ package|the\ hapkido\-credit\-benefit\ program|the\ hapkido\-credit\-benefits\ program|the\ hapkido\-credit\-benefit\ plan|the\ hapkido\-credit\-benefits\ plan|the\ hapkido\-credit\-benefit\ package|the\ hapkido\-credit\-benefits\ package|complimentary\ hapkido\ credit\ benefit\ for\ volunteers|complimentary\ hapkido\ credit\ benefits\ for\ volunteers|complimentary\ hapkido\ credit\ benefit\ for\ dependents|complimentary\ hapkido\ credit\ benefits\ for\ dependents|complimentary\ hapkido\ credit\ benefit\ for\ staff|complimentary\ hapkido\ credit\ benefits\ for\ staff|complimentary\ hapkido\ credit\ benefit\ for\ employees|complimentary\ hapkido\ credit\ benefits\ for\ employees|complimentary\ hapkido\-credit\-benefit|complimentary\ hapkido\-credit\-benefits|yearly\ hapkido\ credit\ benefit\ for\ volunteers|yearly\ hapkido\ credit\ benefits\ for\ volunteers|yearly\ hapkido\ credit\ benefit\ for\ dependents|yearly\ hapkido\ credit\ benefits\ for\ dependents|yearly\ hapkido\ credit\ benefit\ for\ staff|yearly\ hapkido\ credit\ benefits\ for\ staff|yearly\ hapkido\ credit\ benefit\ for\ employees|yearly\ hapkido\ credit\ benefits\ for\ employees|yearly\ hapkido\-credit\-benefit|yearly\ hapkido\-credit\-benefits|hapkido\ credit\ benefit\ for\ all\ volunteers|hapkido\ credit\ benefits\ for\ all\ volunteers|hapkido\ credit\ benefit\ for\ all\ dependents|hapkido\ credit\ benefits\ for\ all\ dependents|hapkido\ credit\ benefit\ program\ for\ volunteers|hapkido\ credit\ benefits\ program\ for\ volunteers|hapkido\ credit\ benefit\ program\ for\ dependents|hapkido\ credit\ benefits\ program\ for\ dependents|hapkido\ credit\ benefit\ plan\ for\ volunteers|hapkido\ credit\ benefits\ plan\ for\ volunteers|hapkido\ credit\ benefit\ plan\ for\ dependents|hapkido\ credit\ benefits\ plan\ for\ dependents|the\ hapkido\ credit\-benefit|free\ hapkido\-credit\-benefit|free\ hapkido\-credit\-benefits|monthly\ hapkido\-credit\-benefit|monthly\ hapkido\-credit\-benefits|our\ hapkido\-credit\-benefit|our\ hapkido\-credit\-benefits|your\ hapkido\-credit\-benefit|your\ hapkido\-credit\-benefits|with\ hapkido\-credit\-benefit|with\ hapkido\-credit\-benefits|includes\ hapkido\-credit\-benefit|includes\ hapkido\-credit\-benefits|includes\ a\ hapkido\-credit\-benefit|includes\ a\ hapkido\-credit\-benefits|includes\ the\ hapkido\-credit\-benefit|includes\ the\ hapkido\-credit\-benefits|with\ a\ hapkido\-credit\-benefit|with\ a\ hapkido\-credit\-benefits|with\ the\ hapkido\-credit\-benefit|with\ the\ hapkido\-credit\-benefits|free\ hapkido\ credit\-benefit|free\ hapkido\ credit\-benefits|monthly\ hapkido\ credit\-benefit|monthly\ hapkido\ credit\-benefits|our\ hapkido\ credit\-benefit|our\ hapkido\ credit\-benefits|hapkido\-credit\-benefit\ program|hapkido\-credit\-benefits\ program|free\ hapkido\-credit\-benefit\ program|monthly\ hapkido\-credit\-benefit\ program|hapkido\-credit\-benefit\ plan|hapkido\-credit\-benefits\ plan|free\ hapkido\-credit\-benefit\ plan|monthly\ hapkido\-credit\-benefit\ plan|hapkido\-credit\-benefit\ package|hapkido\-credit\-benefits\ package|free\ hapkido\-credit\-benefit\ package|monthly\ hapkido\-credit\-benefit\ package|\(hapkido\-credit\-benefit\)|\(hapkido\-credit\-benefits\)|\(hapkido\ credit\ benefits\)|\(hapkido\-credit\ benefit\)|\(hapkido\-credit\ benefits\)|hapkido\-credit\-benefit\.\.\.|hapkido\-credit\-benefits\.\.\.|excellent\ hapkido\ credit\ benefit|excellent\ hapkido\ credit\ benefits|excellent\ hapkido\-credit\-benefit|excellent\ hapkido\-credit\-benefits|generous\ hapkido\-credit\-benefit|generous\ hapkido\-credit\-benefits|a\ generous\ hapkido\ credit\ benefit|a\ generous\ hapkido\ credit\ benefits|a\ generous\ hapkido\-credit\-benefit|a\ generous\ hapkido\-credit\-benefits|the\ generous\ hapkido\ credit\ benefit|the\ generous\ hapkido\ credit\ benefits|the\ generous\ hapkido\-credit\-benefit|the\ generous\ hapkido\-credit\-benefits|great\ hapkido\-credit\-benefit|great\ hapkido\-credit\-benefits|fantastic\ hapkido\ credit\ benefit|fantastic\ hapkido\ credit\ benefits|fantastic\ hapkido\-credit\-benefit|fantastic\ hapkido\-credit\-benefits|amazing\ hapkido\-credit\-benefit|amazing\ hapkido\-credit\-benefits|superb\ hapkido\ credit\ benefit|superb\ hapkido\ credit\ benefits|superb\ hapkido\-credit\-benefit|superb\ hapkido\-credit\-benefits|outstanding\ hapkido\-credit\-benefit|outstanding\ hapkido\-credit\-benefits|incredible\ hapkido\ credit\ benefit|incredible\ hapkido\ credit\ benefits|incredible\ hapkido\-credit\-benefit|incredible\ hapkido\-credit\-benefits|hapkido\ credit\ benefit\ provided\ to\ staff|hapkido\ credit\ benefits\ provided\ to\ staff|hapkido\ credit\ benefit\ provided\ to\ employees|hapkido\ credit\ benefits\ provided\ to\ employees|hapkido\ credit\ benefit\ provided\ to\ all\ staff|hapkido\ credit\ benefits\ provided\ to\ all\ staff|hapkido\ credit\ benefit\ provided\ to\ all\ employees|hapkido\ credit\ benefits\ provided\ to\ all\ employees|hapkido\ credit\ benefit\ on\ offer|hapkido\ credit\ benefits\ on\ offer|hapkido\ credit\ benefit\ after\ 30\ days|hapkido\ credit\ benefits\ after\ 30\ days|hapkido\ credit\ benefit\ after\ 60\ days|hapkido\ credit\ benefits\ after\ 60\ days|hapkido\ credit\ benefit\ after\ 90\ days|hapkido\ credit\ benefits\ after\ 90\ days|hapkido\ credit\ benefit\ after\ 3\ months|hapkido\ credit\ benefits\ after\ 3\ months|hapkido\ credit\ benefit\ after\ six\ months|hapkido\ credit\ benefits\ after\ six\ months|hapkido\ credit\ benefits\ worth\ \$500|hapkido\ credit\ benefits\ worth\ \$100|hapkido\ credit\ benefit\ valued\ at\ \$500|hapkido\ credit\ benefits\ valued\ at\ \$500|hapkido\ credit\ benefit\ worth\ 500|hapkido\ credit\ benefits\ worth\ 500|hapkido\ credit\ benefit\ worth\ 500\ dollars|hapkido\ credit\ benefits\ worth\ 500\ dollars|a\ hapkido\ credit\ benefit\ on\ offer|the\ hapkido\ credit\ benefit\ on\ offer|hapkido﻿credit﻿benefit|hapkido﻿credit﻿benefits|hapkido\ credit﻿benefit|hapkido\ credit﻿benefits|hapkido﻿credit\ benefit|plus\ a\ hapkido\ credit\ benefit|plus\ a\ hapkido\ credit\ benefits|plus\ a\ hapkido\-credit\-benefit|plus\ a\ hapkido\-credit\-benefits|also\ a\ hapkido\ credit\ benefit|also\ a\ hapkido\ credit\ benefits|also\ a\ hapkido\-credit\-benefit|also\ a\ hapkido\-credit\-benefits|plus\ the\ hapkido\ credit\ benefit|plus\ the\ hapkido\ credit\ benefits|plus\ the\ hapkido\-credit\-benefit|plus\ the\ hapkido\-credit\-benefits|also\ the\ hapkido\ credit\ benefit|also\ the\ hapkido\ credit\ benefits|also\ the\ hapkido\-credit\-benefit|also\ the\ hapkido\-credit\-benefits|plus\ hapkido\-credit\-benefit|plus\ hapkido\-credit\-benefits|also\ hapkido\-credit\-benefit|also\ hapkido\-credit\-benefits|hapkido\ credit\ benefit\ worth\ up\ to\ \$500|hapkido\ credit\ benefits\ worth\ up\ to\ \$500|hapkido\ credit\ benefit\ worth\ up\ to\ \$100|hapkido\ credit\ benefits\ worth\ up\ to\ \$100|hapkido\ credit\ benefit\ worth\ up\ to\ \$250|hapkido\ credit\ benefits\ worth\ up\ to\ \$250|hapkido\ credit\ benefit\ worth\ up\ to\ \$1000|hapkido\ credit\ benefits\ worth\ up\ to\ \$1000|hapkido\ credit\ benefit\ worth\ up\ to\ 500\ dollars|hapkido\ credit\ benefits\ worth\ up\ to\ 500\ dollars|hapkido\ credit\ benefit\ on\ offer\ now|hapkido\ credit\ benefits\ on\ offer\ now|hapkido\ credit\ benefit\ after\ three\ months|hapkido\ credit\ benefits\ after\ three\ months|hapkido\ credit\ benefit\ after\ 6\ months|hapkido\ credit\ benefits\ after\ 6\ months|hapkido\ credit\ benefit\ after\ one\ year|hapkido\ credit\ benefits\ after\ one\ year|hapkido\ credit\ benefit\ after\ 1\ year|hapkido\ credit\ benefits\ after\ 1\ year|hapkido\ credit\ benefit\ after\ 12\ months|hapkido\ credit\ benefits\ after\ 12\ months|hapkido\ credit\ benefit\ from\ day\ 1|hapkido\ credit\ benefits\ from\ day\ 1|hapkido\ credit\ benefit\ starting\ day\ one|hapkido\ credit\ benefits\ starting\ day\ one|hapkido\ credit\ benefit\ after\ 90\ days\ of\ employment|hapkido\ credit\ benefits\ after\ 90\ days\ of\ employment|hapkido\ credit\ benefit\ provided\ to\ all\ team\ members|hapkido\ credit\ benefits\ provided\ to\ all\ team\ members|hapkido\ credit\ benefits\ for\ all\ team\ members|a\ hapkido\ credit\ benefit\ worth\ \$500|the\ hapkido\ credit\ benefit\ worth\ \$500|a\ hapkido\ credit\ benefits\ on\ offer|the\ hapkido\ credit\ benefits\ on\ offer|a\ hapkido\ credit\ benefit\ on\ offer\ now|the\ hapkido\ credit\ benefit\ on\ offer\ now|plus\ a\ hapkido\ credit\ benefit\ program|also\ a\ hapkido\ credit\ benefit\ program|hapkido\ credit\ benefit\ program\ on\ offer|hapkido\ credit\ benefits\ program\ on\ offer|hapkido\ credit\ benefit\ perk\ on\ offer|hapkido\ credit\ benefits\ perk\ on\ offer|hapkido\ credit\ benefit\ etc|hapkido\ credit\ benefits\ etc|hapkido\ credit\ benefit\ etc\.|hapkido\ credit\ benefits\ etc\.|hapkido\ credit\ benefit\ provided!|hapkido\ credit\ benefits\ provided!|hapkido\ credit\ benefit\ as\ standard|hapkido\ credit\ benefits\ as\ standard|hapkido\ credit\ benefit\ included\ now|hapkido\ credit\ benefits\ included\ now|hapkido\ credit\ benefit\ included\ daily|hapkido\ credit\ benefits\ included\ daily|hapkido\ credit\ benefit\ included\ weekly|hapkido\ credit\ benefits\ included\ weekly|hapkido\ credit\ benefit\ included\ monthly|hapkido\ credit\ benefits\ included\ monthly|hapkido\ credit\ benefit\ included\ today|hapkido\ credit\ benefits\ included\ today|hapkido\ credit\ benefit\ provided\ now|hapkido\ credit\ benefits\ provided\ now|hapkido\ credit\ benefit\ provided\ daily|hapkido\ credit\ benefits\ provided\ daily|hapkido\ credit\ benefit\ provided\ today|hapkido\ credit\ benefits\ provided\ today|a\ hapkido\ credit\ benefit!|a\ hapkido\ credit\ benefits!|the\ hapkido\ credit\ benefit!|a\ hapkido\ credit\ benefit\ included\ now|the\ hapkido\ credit\ benefit\ included\ now|a\ hapkido\ credit\ benefit\ etc|the\ hapkido\ credit\ benefit\ etc|hapkido\-credit\-benefit\ etc|hapkido\-credit\-benefits\ etc|hapkido\-credit\-benefit\ included\ now|hapkido\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
