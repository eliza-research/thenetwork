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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ program|kaatsen\ credit\ provided\ benefit|kaatsen\ credit\ allowance\ benefit|kaatsen\ credit\ stipend\ benefit|kaatsen\ credit\ coverage\ benefit|kaatsen\ credit\ perk\ benefit\ program|kaatsen\ credit\ access\ benefit\ program|kaatsen\ credit\ benefit\ provided|employee\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ program\ provided|kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ included|kaatsen\ credit\ benefit\ package|includes\ kaatsen\ credit\ benefit|free\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\-program|kaatsen\-credit\ benefit\-program|kaatsen\ credit\ benefit\ plan|kaatsen\ credit\ benefit\ offered|kaatsen\ credit\ benefits\ program|kaatsen\ credit\-benefit|kaatsen\-credit\ benefit|kaatsen\-credit\-benefit|kaatsen\ credit\-benefit\ program|kaatsen\ credit\ benefits\ package|employee\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefits\ included|kaatsen\-credit\ benefits|kaatsen\ credit\ benefits\ plan|kaatsen\ credit\ benefits\ offered|includes\ kaatsen\ credit\ benefits|free\ kaatsen\ credit\ benefits|a\ kaatsen\ credit\ benefit|the\ kaatsen\ credit\ benefit|\(kaatsen\ credit\ benefit\)|kaatsen\ credit\ benefit\?|kaatsen\ credit\ benefit:|kaatsen\ credit\ benefits\ program\ provided|kaatsen–credit\ benefit|a\ kaatsen\ credit\ benefits|the\ kaatsen\ credit\ benefits|free\ kaatsen\ credit\ benefits\ program|includes\ kaatsen\ credit\ benefit\ program|free\ kaatsen\ credit\ benefit\ program|kaatsen\ credit\ benefit\ available|kaatsen\ credit\ benefits\ available|employee\ kaatsen\ credit\ benefits\ program|our\ kaatsen\ credit\ benefit|with\ kaatsen\ credit\ benefit|kaatsen\ credit–benefit|kaatsen\ credit\ benefit\ for\ employees|kaatsen\ credit\ benefits\ for\ employees|kaatsen\ credit\ benefit\ for\ all\ employees|kaatsen\ credit\ benefit\ for\ staff|kaatsen\ credit\ benefits\ for\ staff|kaatsen\ credit\ benefit\ for\ all\ staff|kaatsen\ credit\ benefits\ for\ all\ staff|kaatsen—credit\ benefit|kaatsen\ credit—benefit|kaatsen—credit\ benefits|kaatsen\ credit—benefits|kaatsen–credit\ benefits|kaatsen\ credit–benefits|kaatsen\ credit\-benefits|kaatsen\-credit\-benefits|kaatsen\ credit\-benefits\ program|kaatsen\-credit\ benefits\ program|kaatsen\ credit\ benefits\ for\ all\ employees|kaatsen\-credit\ benefit\ program|kaatsen\-credit\ benefit\ plan|kaatsen\-credit\ benefits\ plan|kaatsen\ credit\ benefit\ programs|kaatsen\ credit\ benefits\ programs|kaatsen\ credit\ benefits\-program|kaatsen–credit\ benefit\ program|kaatsen—credit\ benefit\ program|a\ kaatsen\ credit\ benefit\ program|the\ kaatsen\ credit\ benefit\ program|a\ kaatsen\ credit\ benefits\ program|kaatsen–credit–benefit|kaatsen–credit–benefits|kaatsen—credit—benefit|kaatsen\ credit\ benefit\ for\ team|kaatsen\ credit\ benefits\ for\ team|kaatsen\ credit\ benefit\ for\ the\ team|kaatsen\ credit\ benefits\ for\ the\ team|including\ kaatsen\ credit\ benefit|including\ kaatsen\ credit\ benefits|includes\ a\ kaatsen\ credit\ benefit|includes\ the\ kaatsen\ credit\ benefit|including\ a\ kaatsen\ credit\ benefit|including\ the\ kaatsen\ credit\ benefit|your\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ packages|kaatsen\ credit\ benefit\ plans|kaatsen\ credit\ benefits\ packages|kaatsen\ credit\ benefits\ plans|kaatsen\ credit\ benefit\ for\ everyone|kaatsen\ credit\ benefits\ for\ everyone|kaatsen\ credit\ benefit\ for\ members|kaatsen\ credit\ benefit\ for\ workers|kaatsen—credit—benefits|kaatsen\ credit\ benefit\ for\ team\ members|kaatsen\ credit\ benefits\ for\ team\ members|kaatsen\ credit\ benefit\ for\ colleagues|kaatsen\ credit\ benefits\ for\ colleagues|kaatsen\ credit\ benefit\ for\ teammates|kaatsen\ credit\ benefits\ for\ teammates|kaatsen\ credit\ benefits\ for\ workers|kaatsen\ credit\ benefit\ for\ all\ workers|kaatsen\ credit\ benefit\ for\ personnel|kaatsen\ credit\ benefits\ for\ personnel|kaatsen\ credit\ benefits\ for\ all\ workers|kaatsen\ credit\ benefit\ for\ all\ teammates|kaatsen\ credit\ benefit\ for\ all\ personnel|kaatsen\ credit\ benefits\ for\ all\ members|kaatsen\ credit\ benefit\ for\ all\ members|kaatsen\ credit\ benefit\ program\ for\ employees|kaatsen\ credit\ benefits\ program\ for\ employees|kaatsen\ credit\ benefit\ plan\ for\ staff|kaatsen\ credit\ benefits\ plan\ for\ staff|kaatsen\ credit\ benefit\ program\ for\ staff|kaatsen\ credit\ benefit\ plan\ for\ employees|kaatsen\ credit\ benefits\ program\ for\ staff|kaatsen\ credit\ benefits\ plan\ for\ employees|kaatsen\ credit\ benefit\ for\ our\ staff|kaatsen\ credit\ benefits\ for\ our\ staff|kaatsen\ credit\ benefit\ for\ our\ team|kaatsen\ credit\ benefits\ for\ our\ team|kaatsen\ credit\ benefit\ for\ our\ employees|employee\ kaatsen\ credit\ benefit\ program|employee\ kaatsen\ credit\ benefit\ plan|employees\ kaatsen\ credit\ benefit\ program|staff\ kaatsen\ credit\ benefit\ program|monthly\ kaatsen\ credit\ benefit|monthly\ kaatsen\ credit\ benefits|monthly\ kaatsen\ credit\ benefit\ program|monthly\ kaatsen\ credit\ benefits\ program|monthly\ kaatsen\ credit\ benefit\ plan|monthly\ kaatsen\ credit\ benefits\ plan|free\ kaatsen\ credit\ benefit\ plan|free\ kaatsen\ credit\ benefits\ plan|kaatsen\ credit\ benefit\ plan\ provided|kaatsen\ credit\ benefits\ plan\ provided|kaatsen\ credit\ benefit\ package\ provided|our\ kaatsen\ credit\ benefits|kaatsen\-credit\ benefit\ for\ staff|kaatsen\-credit\ benefits\ for\ staff|kaatsen\-credit\ benefit\ for\ employees|kaatsen\-credit\ benefit\ for\ team|kaatsen\-credit\ benefit\ for\ all\ employees|kaatsen\-credit\ benefit\ for\ all\ staff|kaatsen\ credit\ benefit\ for\ contractors|kaatsen\ credit\ benefits\ for\ contractors|kaatsen\ credit\ benefit\ scheme|kaatsen\ credit\ benefits\ scheme|a\ kaatsen\-credit\-benefit|a\ kaatsen\-credit\ benefit|a\ kaatsen\ credit\-benefit|the\ kaatsen\-credit\-benefit|the\ kaatsen\-credit\ benefits|the\ kaatsen\ credit\-benefits|the\ kaatsen\-credit\-benefits|kaatsen\-credit\ benefits\ programs|kaatsen\-credit\-benefits\ programs|kaatsen\ credit\-benefits\ programs|annual\ kaatsen\ credit\ benefit|annual\ kaatsen\ credit\ benefits|annual\ kaatsen\ credit\ benefit\ program|annual\ kaatsen\ credit\ benefit\ plan|kaatsen\ credit\ benefit\ for\ interns|kaatsen\ credit\ benefits\ for\ interns|kaatsen\ credit\ benefit\ program\ for\ interns|generous\ kaatsen\ credit\ benefit|generous\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ for\ you|kaatsen\ credit\ benefits\ for\ you|with\ a\ kaatsen\ credit\ benefit|with\ a\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ program\ for\ team|kaatsen\ credit\ benefits\ program\ for\ team|kaatsen\ credit\ benefit\ plan\ for\ team|kaatsen\ credit\ benefits\ plan\ for\ team|kaatsen\ credit\ benefit\ program\ for\ the\ team|kaatsen\ credit\ benefit\ plan\ for\ the\ team|kaatsen\ credit\ benefit\ program\ for\ our\ team|kaatsen\ credit\ benefit\ plan\ for\ our\ team|kaatsen\ credit\ benefit\ package\ for\ team|kaatsen\ credit\ benefits\ package\ for\ team|kaatsen\ credit\ benefit\ programs\ for\ team|kaatsen\ credit\ benefit\ plans\ for\ team|kaatsen\ credit\ benefit\ for\ new\ hires|kaatsen\ credit\ benefits\ for\ new\ hires|kaatsen\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kaatsen\ credit\ benefit|quarterly\ kaatsen\ credit\ benefits|quarterly\ kaatsen\ credit\ benefit\ program|quarterly\ kaatsen\ credit\ benefit\ plan|kaatsen\ credits\ benefit|kaatsen\ credits\ benefits|kaatsen\ credit\ benefit\ monthly|kaatsen\ credit\ benefits\ monthly|wellness\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\.\.\.|kaatsen\ credit\ benefit\ program\ for\ all\ employees|kaatsen\ credit\ benefit\ plan\ for\ all\ staff|kaatsen\ credit\ benefit\ package\ for\ employees|kaatsen\ credit\ benefit\ program\ for\ contractors|kaatsen\ credit\ benefit\ scheme\ for\ employees|kaatsen\ credit\ benefit\ for\ all\ team\ members|kaatsen\ credit\ benefit\ available\ for\ employees|kaatsen\ credit\ benefit\ included\ for\ staff|kaatsen\ credit\ benefit\ stipend|kaatsen\ credit\ benefit\ of\ \$100|kaatsen\ credit\ benefits\ program\ for\ all\ employees|kaatsen\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kaatsen\ credit\ benefit|free\ monthly\ kaatsen\ credit\ benefits|monthly\ free\ kaatsen\ credit\ benefit|free\ weekly\ kaatsen\ credit\ benefit|free\ annual\ kaatsen\ credit\ benefit|free\ quarterly\ kaatsen\ credit\ benefit|weekly\ kaatsen\ credit\ benefit|weekly\ kaatsen\ credit\ benefits|daily\ kaatsen\ credit\ benefit|daily\ kaatsen\ credit\ benefits|generous\ kaatsen\ credit\ benefit\ program|generous\ kaatsen\ credit\ benefits\ program|generous\ kaatsen\ credit\ benefit\ plan|generous\ kaatsen\ credit\ benefit\ package|monthly\ kaatsen\ credit\ benefit\ package|monthly\ kaatsen\ credit\ benefits\ package|annual\ kaatsen\ credit\ benefit\ package|quarterly\ kaatsen\ credit\ benefit\ package|weekly\ kaatsen\ credit\ benefit\ package|monthly\ kaatsen\ credit\ stipend\ benefit|kaatsen\ credit\ benefit\ entitlement|kaatsen\ credit\ benefits\ entitlement|kaatsen\ credit\ benefit\ offer|kaatsen\ credit\ benefits\ offer|kaatsen\ credit\ benefit\ perk|kaatsen\ credit\ benefits\ perk|kaatsen\ credit\ benefit\ available\ for\ staff|kaatsen\ credit\ benefit\ \(included\)|kaatsen\ credit\ benefits\ \(included\)|free\ kaatsen\ credit\ benefit\ for\ staff|free\ kaatsen\ credit\ benefits\ for\ staff|free\ kaatsen\ credit\ benefit\ for\ employees|free\ kaatsen\ credit\ benefits\ for\ employees|free\ kaatsen\ credit\ benefit\ for\ team|free\ kaatsen\ credit\ benefit\ for\ all\ staff|free\ kaatsen\ credit\ benefit\ for\ our\ staff|free\ kaatsen\ credit\ benefit\ for\ our\ team|our\ kaatsen\ credit\ benefit\ program|our\ kaatsen\ credit\ benefits\ program|our\ kaatsen\ credit\ benefit\ plan|our\ kaatsen\ credit\ benefits\ plan|our\ kaatsen\ credit\ benefit\ package|our\ kaatsen\ credit\ benefits\ package|your\ kaatsen\ credit\ benefit\ program|your\ kaatsen\ credit\ benefit\ plan|kaatsen\ credit\ benefit\ for\ remote\ staff|kaatsen\ credit\ benefits\ for\ remote\ staff|kaatsen\ credit\ benefit\ for\ remote\ employees|kaatsen\ credit\ benefits\ for\ remote\ employees|kaatsen\ credit\ benefit\ for\ remote\ team|kaatsen\ credit\ benefit\ for\ remote\ workers|kaatsen\ credit\ benefit\ for\ remote\ team\ members|remote\ kaatsen\ credit\ benefit|remote\ kaatsen\ credit\ benefits|remote\ kaatsen\ credit\ benefit\ program|kaatsen\ credit\ benefit\ for\ hybrid\ staff|kaatsen\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ for\ on\-site\ staff|staff\ kaatsen\ credit\ benefit|staff\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ schemes|kaatsen\ credit\ benefits\ schemes|kaatsen\ credit\ benefit\ of\ \$50|kaatsen\ credit\ benefits\ of\ \$50|kaatsen\ credit\ benefit\ of\ \$25|kaatsen\ credit\ benefit\ of\ \$200|monthly\ free\ kaatsen\ credit\ benefits|free\ monthly\ kaatsen\ credit\ benefit\ program|with\ kaatsen\ credit\ benefits|with\ the\ kaatsen\ credit\ benefit|with\ the\ kaatsen\ credit\ benefits|our\ kaatsen\ credit\ benefit\ for\ staff|our\ kaatsen\ credit\ benefits\ for\ staff|our\ kaatsen\ credit\ benefit\ for\ employees|our\ kaatsen\ credit\ benefit\ for\ team|your\ kaatsen\ credit\ benefit\ for\ staff|kaatsen\ credit\ benefits\ provided|kaatsen\ credit\ benefit\ provided\ for\ staff|weekly\ kaatsen\ credit\ benefit\ program|weekly\ kaatsen\ credit\ benefits\ program|weekly\ kaatsen\ credit\ benefit\ plan|daily\ kaatsen\ credit\ benefit\ program|kaatsen\ credit\ benefit\ for\ part\-timers|kaatsen\ credit\ benefits\ for\ part\-timers|kaatsen\ credit\ benefit\ for\ part\-time\ staff|kaatsen\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kaatsen\ credit\ benefit|complimentary\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ for\ vendors|kaatsen\ credit\ benefits\ for\ vendors|kaatsen\ credit\ benefit\ onsite|kaatsen\ credit\ benefits\ onsite|kaatsen\ credit\ benefit\ on\-site|kaatsen\ credit\ benefit\ for\ seasonal\ staff|kaatsen\ credit\ benefits\ for\ seasonal\ staff|kaatsen\ credit\ benefit\ for\ temporary\ staff|kaatsen\ credit\ benefits\ for\ temporary\ staff|kaatsen\ credit\ benefit\ for\ contract\ staff|kaatsen\ credit\ benefits\ for\ contract\ staff|kaatsen\ credit\ benefits\ for\ on\-site\ staff|kaatsen\ credit\ benefits\ for\ on\-site\ employees|kaatsen\ credit\ benefits\ for\ hybrid\ staff|kaatsen\ credit\ benefits\ for\ hybrid\ employees|kaatsen\ credit\ benefit\ for\ hybrid\ team|kaatsen\ credit\ benefits\ for\ hybrid\ team|kaatsen\ credit\ benefits\ for\ remote\ workers|kaatsen\ credit\ benefit\ for\ on\-site\ team|kaatsen\ credit\ benefits\ for\ on\-site\ team|kaatsen\ credit\ benefit\ for\ on\-site\ workers|kaatsen\ credit\ benefits\ for\ on\-site\ workers|kaatsen\ credit\ benefit\ included\ for\ everyone|kaatsen\ credit\ benefits\ included\ for\ everyone|kaatsen\ credit\ benefit\ \(free\)|kaatsen\ credit\ benefits\ \(free\)|kaatsen\ credit\ benefit\ for\ seasonal\ employees|kaatsen\ credit\ benefit\ for\ temporary\ employees|seasonal\ kaatsen\ credit\ benefit|temporary\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ for\ seasonal\ workers|kaatsen\ credit\ benefits\ for\ seasonal\ workers|kaatsen\ credit\ benefit\ for\ contract\ workers|kaatsen\ credit\ benefits\ for\ contract\ workers|kaatsen\ credit\ benefit\ for\ hybrid\ workers|kaatsen\ credit\ benefits\ for\ hybrid\ workers|kaatsen\ credit\ benefit\ options|kaatsen\ credit\ benefits\ options|kaatsen\ credit\ benefit\ option|kaatsen\ credit\ benefit\ for\ volunteers|kaatsen\ credit\ benefits\ for\ volunteers|kaatsen\ credit\ benefits\?|kaatsen\ credit\ benefits:|kaatsen\ credit\ benefits\.|kaatsen\ credit\ benefits!|kaatsen\ credit\ benefits\)|kaatsen\ credit\ benefit\ included\ for\ all|employees\ kaatsen\ credit\ benefit|employees\ kaatsen\ credit\ benefits|a\ kaatsen\ credit\ benefit\ for\ employees|a\ kaatsen\ credit\ benefit\ for\ staff|the\ kaatsen\ credit\ benefit\ for\ employees|the\ kaatsen\ credit\ benefit\ for\ staff|kaatsen\ credit\ benefit\ for\ the\ whole\ team|kaatsen\ credit\ benefits\ for\ the\ whole\ team|kaatsen\ credit\ benefit\ for\ everybody|kaatsen\ credit\ benefits\ for\ everybody|paid\ kaatsen\ credit\ benefit|paid\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ reimbursement|kaatsen\ credit\ benefits\ reimbursement|kaatsen\ credit\ benefit\ for\ new\ staff|kaatsen\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kaatsen\ credit\ benefit|includes\ generous\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ for\ new\ employees|kaatsen\ credit\ benefits\ for\ new\ employees|kaatsen\ credit\ benefit\ for\ all|kaatsen\ credit\ benefits\ for\ all|kaatsen\ credit\ benefit\ for\ the\ staff|kaatsen\ credit\ benefits\ for\ the\ staff|kaatsen\ credit\ benefit\ for\ the\ employees|kaatsen\ credit\ benefits\ for\ the\ employees|kaatsen\ credit\ benefit\ for\ people|kaatsen\ credit\ benefits\ for\ people|kaatsen\ credit\ benefit\ for\ the\ office|kaatsen\ credit\ benefits\ for\ the\ office|offers\ kaatsen\ credit\ benefit|offers\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ at\ no\ cost|kaatsen\ credit\ benefits\ at\ no\ cost|kaatsen\ credit\ benefit\ annually|kaatsen\ credit\ benefits\ annually|kaatsen\ credit\ benefit\ yearly|kaatsen\ credit\ benefits\ yearly|kaatsen\ credit\ benefit\ for\ staff\ members|kaatsen\ credit\ benefits\ for\ staff\ members|kaatsen\ credit\ benefit\ of\ \$75|kaatsen\ credit\ benefit\ of\ \$150|kaatsen\ credit\ benefit\ of\ \$1000|yearly\ kaatsen\ credit\ benefit|yearly\ kaatsen\ credit\ benefits|we\ offer\ a\ kaatsen\ credit\ benefit|we\ offer\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ applies|kaatsen\ credit\ benefits\ apply|kaatsen\ credit\ benefit\ eligibility|kaatsen\ credit\ benefits\ eligibility|kaatsen\ credit\ benefit\ for\ freelancers|kaatsen\ credit\ benefits\ for\ freelancers|kaatsen\ credit\ benefit\ for\ gig\ workers|kaatsen\ credit\ benefit\ for\ shift\ workers|kaatsen\ credit\ benefit\ for\ night\ staff|kaatsen\ credit\ benefit\ for\ weekend\ staff|kaatsen\ credit\ benefit\ for\ hourly\ staff|kaatsen\ credit\ benefit\ for\ managers|kaatsen\ credit\ benefit\ for\ directors|kaatsen\ credit\ benefit\ for\ drivers|kaatsen\ credit\ benefit\ for\ nurses|kaatsen\ credit\ benefit\ for\ trainees|kaatsen\ credit\ benefit\ for\ part\-time\ workers|kaatsen\ credit\ benefits\ for\ part\-time\ workers|kaatsen\ credit\ benefit\ for\ full\-time\ workers|kaatsen\ credit\ benefits\ for\ full\-time\ workers|kaatsen\ credit\ benefit\ for\ our\ contractors|kaatsen\ credit\ benefits\ for\ our\ contractors|kaatsen\ credit\ benefit\ of\ \$250|kaatsen\ credit\ benefit\ of\ \$300|kaatsen\ credit\ benefit\ worth\ \$100|kaatsen\ credit\ benefit\ worth\ \$500|kaatsen\ credit\ benefit\ up\ to\ \$100|kaatsen\ credit\ benefits\ up\ to\ \$100|kaatsen\ credit\ benefit\ \(monthly\)|kaatsen\ credit\ benefits\ \(monthly\)|kaatsen\ credit\ benefit\ \(remote\)|kaatsen\ credit\ benefit\ \(for\ employees\)|kaatsen\ credit\ benefit\ subsidy|kaatsen\ credit\ benefit\ discount|kaatsen\ credit\ benefit\ voucher|subsidized\ kaatsen\ credit\ benefit|subsidized\ kaatsen\ credit\ benefits|company\ kaatsen\ credit\ benefit|company\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ –\ program|kaatsen\ credit\ benefit\ –\ included|kaatsen\ credit\ benefit!!|kaatsen\ credit\ benefits!!|kaatsen\ credit\ benefit!\?|kaatsen\ credit\ benefit\ for\ students|kaatsen\ credit\ benefits\ for\ students|kaatsen\ credit\ benefit\ for\ learners|kaatsen\ credit\ benefits\ for\ learners|kaatsen\ credit\ benefit\ for\ pupils|kaatsen\ credit\ benefit\ for\ teachers|kaatsen\ credit\ benefit\ for\ parents|kaatsen\ credit\ benefit\ for\ graduates|kaatsen\ credit\ benefit\ for\ alumni|kaatsen\ credit\ benefit\ for\ a\ student|student\ kaatsen\ credit\ benefit|student\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ credit|kaatsen\ credit\ benefits\ credit|kaatsen\ credit\ benefit\ credits|kaatsen\ credit\ benefit\ worth\ \$250|kaatsen\ credit\ benefits\ worth\ \$250|kaatsen\ credit\ benefit\ worth\ \$50|kaatsen\ credit\ benefit\ worth\ \$200|kaatsen\ credit\ benefit\ worth\ \$75|kaatsen\ credit\ benefit\ worth\ \$150|kaatsen\ credit\ benefit\ of\ \$500|kaatsen\ credit\ benefits\ of\ \$500|kaatsen\ credit\ benefit\ up\ to\ \$250|kaatsen\ credit\ benefits\ up\ to\ \$250|kaatsen\ credit\ benefit\ allowance|kaatsen\ credit\ benefits\ allowance|kaatsen\ credit\ benefit\ cashback|kaatsen\ credit\ benefit\ rebate|kaatsen\ credit\ benefit\ refund|kaatsen\ credit\ benefit\-programs|kaatsen\ credit\ benefits\-programs|kaatsen\ credit\ benefit\-plans|kaatsen\ credit\ benefit\-packages|kaatsen\ credit\ benefit–program|kaatsen\ credit\ benefit–programs|kaatsen\ credit\ benefit–plan|kaatsen\ credit\ benefit–plans|kaatsen\ credit\ benefit–package|kaatsen\ credit\ benefit–packages|kaatsen\ credit\ benefits–program|kaatsen\ credit\ benefits–programs|kaatsen\ credit\ benefit—program|kaatsen\ credit\ benefit—programs|kaatsen\ credit\ benefit—plan|kaatsen\ credit\ benefit—package|kaatsen\ credit\ benefit\ \(staff\)|kaatsen\ credit\ benefits\ \(staff\)|kaatsen\ credit\ benefit\ \(employees\)|kaatsen\ credit\ benefit\ \(team\)|kaatsen\ credit\ benefit\ \(all\ staff\)|kaatsen\ credit\ benefit\ \(everyone\)|kaatsen\ credit\ benefit\ \(for\ staff\)|no\ kaatsen\ credit\ benefit|no\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ policy|kaatsen\ credit\ benefits\ policy|kaatsen\ credit\ benefit\ policies|kaatsen\ credit\ benefits–plan|kaatsen\ credit\ benefits–plans|kaatsen\ credit\ benefits–package|kaatsen\ credit\ benefits–packages|kaatsen\ credit\ benefits—program|kaatsen\ credit\ benefits—programs|kaatsen\ credit\ benefits—plan|kaatsen\ credit\ benefits—plans|kaatsen\ credit\ benefits—package|kaatsen\ credit\ benefits—packages|kaatsen\ credit\ benefit—plans|kaatsen\ credit\ benefit—packages|kaatsen\ credit\ benefit\-perk|kaatsen\ credit\ benefit\-perks|kaatsen\ credit\ benefits\-perk|kaatsen\ credit\ benefit\-scheme|kaatsen\ credit\ benefit\-schemes|kaatsen\ credit\ benefit\-option|kaatsen\ credit\ benefit\-options|kaatsen\ credit\ benefit\-policy|kaatsen\ credit\ benefit\-policies|kaatsen\ credit\ benefit\-entitlement|kaatsen\ credit\ benefit\-reimbursement|kaatsen\ credit\ benefit\-stipend|kaatsen\ credit\ benefit\-allowance|a\ kaatsen\ credit\ benefit\ plan|a\ kaatsen\ credit\ benefit\ plans|a\ kaatsen\ credit\ benefit\ package|a\ kaatsen\ credit\ benefit\ packages|a\ kaatsen\ credit\ benefits\ plan|a\ kaatsen\ credit\ benefits\ package|a\ kaatsen\ credit\ benefit\ perk|a\ kaatsen\ credit\ benefit\ scheme|a\ kaatsen\ credit\ benefit\ policy|the\ kaatsen\ credit\ benefit\ plan|the\ kaatsen\ credit\ benefit\ package|the\ kaatsen\ credit\ benefits\ plan|the\ kaatsen\ credit\ benefits\ package|the\ kaatsen\ credit\ benefit\ perk|the\ kaatsen\ credit\ benefit\ scheme|kaatsen\ credit\ benefit\ today|kaatsen\ credit\ benefits\ today|kaatsen\ credit\ benefit\ now|kaatsen\ credit\ benefits\ now|kaatsen\ credit\ benefit\ plan\ today|kaatsen\ credit\ benefit\ program\ today|kaatsen\ credit\ benefit\ of\ \$400|kaatsen\ credit\ benefits\ of\ \$400|kaatsen\ credit\ benefit\ worth\ \$400|kaatsen\ credit\ benefits\ worth\ \$400|kaatsen\ credit\ benefit\ up\ to\ \$400|kaatsen\ credit\ benefits\ up\ to\ \$400|kaatsen\ credit\ benefit\ of\ \$600|kaatsen\ credit\ benefits\ of\ \$600|kaatsen\ credit\ benefit\ worth\ \$600|kaatsen\ credit\ benefits\ worth\ \$600|kaatsen\ credit\ benefit\ up\ to\ \$600|kaatsen\ credit\ benefits\ up\ to\ \$600|kaatsen\ credit\ benefit\ of\ \$800|kaatsen\ credit\ benefits\ of\ \$800|kaatsen\ credit\ benefit\ worth\ \$800|kaatsen\ credit\ benefits\ worth\ \$800|kaatsen\ credit\ benefit\ up\ to\ \$800|kaatsen\ credit\ benefits\ up\ to\ \$800|kaatsen\ credit\ benefit\ for\ dads|kaatsen\ credit\ benefits\ for\ dads|kaatsen\ credit\ benefit\ for\ fathers|kaatsen\ credit\ benefits\ for\ fathers|kaatsen\ credit\ benefits\ for\ parents|kaatsen\ credit\ benefit\ for\ crew|kaatsen\ credit\ benefits\ for\ crew|kaatsen\ credit\ benefit\ for\ aides|kaatsen\ credit\ benefits\ for\ aides|kaatsen\ credit\ benefit\ for\ temps|kaatsen\ credit\ benefits\ for\ temps|kaatsen\ credit\ benefit\ for\ helpers|kaatsen\ credit\ benefits\ for\ helpers|kaatsen\ credit\ benefit\ for\ apprentices|kaatsen\ credit\ benefits\ for\ apprentices|kaatsen\ credit\ benefit\ for\ applicants|kaatsen\ credit\ benefits\ for\ applicants|kaatsen\ credit\ benefit\ for\ candidates|kaatsen\ credit\ benefits\ for\ candidates|kaatsen\ credit\ benefit\ for\ executives|kaatsen\ credit\ benefits\ for\ executives|kaatsen\ credit\ benefit\ bonus|kaatsen\ credit\ benefits\ bonus|kaatsen\ credit\ benefit\ grant|kaatsen\ credit\ benefits\ grant|kaatsen\ credit\ benefit\ points|kaatsen\ credit\ benefits\ points|kaatsen\ credit\ benefit\ reward|kaatsen\ credit\ benefits\ reward|kaatsen\ credit\ benefit\ coverage|kaatsen\ credit\ benefits\ coverage|kaatsen\ credit\ benefit\ fund|kaatsen\ credit\ benefits\ fund|kaatsen\ credit\ benefit\ support|kaatsen\ credit\ benefits\ support|additional\ kaatsen\ credit\ benefit|additional\ kaatsen\ credit\ benefits|extra\ kaatsen\ credit\ benefit|extra\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ \$400|kaatsen\ credit\ benefits\ \$400|kaatsen\ credit\ benefit\ \$600|kaatsen\ credit\ benefits\ \$600|kaatsen\ credit\ benefit\ \$800|kaatsen\ credit\ benefits\ \$800|kaatsen\ credit\ benefit\ \$900|kaatsen\ credit\ benefits\ \$900|kaatsen\ credit\ benefit\ of\ \$900|kaatsen\ credit\ benefits\ of\ \$900|kaatsen\ credit\ benefit\ worth\ \$900|kaatsen\ credit\ benefits\ worth\ \$900|kaatsen\ credit\ benefit\ up\ to\ \$900|kaatsen\ credit\ benefits\ up\ to\ \$900|kaatsen\ credit\ benefit\ for\ moms|kaatsen\ credit\ benefits\ for\ moms|kaatsen\ credit\ benefit\ for\ mothers|kaatsen\ credit\ benefits\ for\ mothers|kaatsen\ credit\ benefit\ for\ kids|kaatsen\ credit\ benefits\ for\ kids|kaatsen\ credit\ benefit\ for\ children|kaatsen\ credit\ benefits\ for\ children|kaatsen\ credit\ benefit\ for\ seniors|kaatsen\ credit\ benefits\ for\ seniors|kaatsen\ credit\ benefit\ for\ retirees|kaatsen\ credit\ benefits\ for\ retirees|kaatsen\ credit\ benefit\ for\ veterans|kaatsen\ credit\ benefits\ for\ veterans|kaatsen\ credit\ benefit\ for\ spouses|kaatsen\ credit\ benefits\ for\ spouses|kaatsen\ credit\ benefit\ for\ partners|kaatsen\ credit\ benefits\ for\ partners|kaatsen\ credit\ benefit\ for\ families|kaatsen\ credit\ benefits\ for\ families|kaatsen\ credit\ benefit\ for\ dependents|kaatsen\ credit\ benefits\ for\ dependents|kaatsen\ credit\ benefit\ card|kaatsen\ credit\ benefits\ card|kaatsen\ credit\ benefit\ pass|kaatsen\ credit\ benefits\ pass|kaatsen\ credit\ benefit\ access|kaatsen\ credit\ benefits\ access|kaatsen\ credit\ benefit\ entry|kaatsen\ credit\ benefits\ entry|kaatsen\ credit\ benefit\ \$1000|kaatsen\ credit\ benefits\ \$1000|kaatsen\ credit\ benefit\ worth\ \$1000|kaatsen\ credit\ benefits\ worth\ \$1000|kaatsen\ credit\ benefit\ up\ to\ \$1000|kaatsen\ credit\ benefits\ up\ to\ \$1000|kaatsen\ credit\ benefit\ \$125|kaatsen\ credit\ benefits\ \$125|kaatsen\ credit\ benefit\ \$175|kaatsen\ credit\ benefits\ \$175|kaatsen\ credit\ benefit\ for\ grandparents|kaatsen\ credit\ benefits\ for\ grandparents|kaatsen\ credit\ benefit\ for\ toddlers|kaatsen\ credit\ benefits\ for\ toddlers|kaatsen\ credit\ benefit\ for\ infants|kaatsen\ credit\ benefits\ for\ infants|kaatsen\ credit\ benefit\ for\ babies|kaatsen\ credit\ benefits\ for\ babies|kaatsen\ credit\ benefit\ for\ teens|kaatsen\ credit\ benefits\ for\ teens|kaatsen\ credit\ benefit\ for\ teenagers|kaatsen\ credit\ benefits\ for\ teenagers|kaatsen\ credit\ benefit\ for\ adults|kaatsen\ credit\ benefits\ for\ adults|kaatsen\ credit\ benefit\ for\ women|kaatsen\ credit\ benefits\ for\ women|kaatsen\ credit\ benefit\ for\ men|kaatsen\ credit\ benefits\ for\ men|kaatsen\ credit\ benefit\ for\ girls|kaatsen\ credit\ benefits\ for\ girls|kaatsen\ credit\ benefit\ for\ boys|kaatsen\ credit\ benefits\ for\ boys|kaatsen\ credit\ benefit\ ticket|kaatsen\ credit\ benefits\ ticket|kaatsen\ credit\ benefits\ voucher|kaatsen\ credit\ benefit\ membership|kaatsen\ credit\ benefits\ membership|kaatsen\ credit\ benefit\ subscription|kaatsen\ credit\ benefits\ subscription|kaatsen\ credit\ benefit\ \$1500|kaatsen\ credit\ benefits\ \$1500|kaatsen\ credit\ benefit\ worth\ \$1500|kaatsen\ credit\ benefits\ worth\ \$1500|kaatsen\ credit\ benefit\ up\ to\ \$1500|kaatsen\ credit\ benefits\ up\ to\ \$1500|kaatsen\ credit\ benefit\ \$225|kaatsen\ credit\ benefits\ \$225|kaatsen\ credit\ benefit\ \$275|kaatsen\ credit\ benefits\ \$275|kaatsen\ credit\ benefit\ is\ included|kaatsen\ credit\ benefits\ are\ included|kaatsen\ credit\ benefit\ is\ provided|kaatsen\ credit\ benefits\ are\ provided|kaatsen\ credit\ benefit\ \-\ included|kaatsen\ credit\ benefits\ \-\ included|kaatsen\ credit\ benefit\ \-\ provided|kaatsen\ credit\ benefits\ \-\ provided|a\ monthly\ kaatsen\ credit\ benefit|a\ monthly\ kaatsen\ credit\ benefits|the\ monthly\ kaatsen\ credit\ benefit|kaatsen\ credit\ benefit\ per\ month|kaatsen\ credit\ benefits\ per\ month|kaatsen\ credit\ benefit\ per\ year|kaatsen\ credit\ benefits\ per\ year|kaatsen\ credit\ benefit\ \(worth\ \$100\)|kaatsen\ credit\ benefits\ \(worth\ \$100\)|kaatsen\ credit\ benefit\ \&\ more|kaatsen\ credit\ benefits\ \&\ more|kaatsen\ credit\ benefit\ from\ day\ one|kaatsen\ credit\ benefits\ from\ day\ one|kaatsen\ credit\ benefit\ for\ every\ employee|kaatsen\ credit\ benefits\ for\ every\ employee|kaatsen\ credit\ benefit\ for\ each\ employee|kaatsen\ credit\ benefits\ for\ each\ employee|kaatsen\ credit\ benefit\ for\ every\ worker|kaatsen\ credit\ benefits\ for\ every\ worker|kaatsen\ credit\ benefit\ for\ each\ worker|kaatsen\ credit\ benefits\ for\ each\ worker|kaatsen\ credit\ benefit\ for\ employee|kaatsen\ credit\ benefits\ for\ employee|kaatsen\ credit\ benefit\ for\ worker|kaatsen\ credit\ benefits\ for\ worker|kaatsen\ credit\ benefit\ for\ all\ the\ staff|kaatsen\ credit\ benefits\ for\ all\ the\ staff|kaatsen\ credit\ benefit\ for\ all\ the\ employees|kaatsen\ credit\ benefits\ for\ all\ the\ employees|kaatsen\ credit\ benefit\ perks|kaatsen\ credit\ benefits\ perks|kaatsen\ credit\ benefit\ weekly|kaatsen\ credit\ benefits\ weekly|kaatsen\ credit\ benefit\ \$700|kaatsen\ credit\ benefits\ \$700|kaatsen\ credit\ benefit\ \$500|kaatsen\ credit\ benefits\ \$500|kaatsen\ credit\ benefit\ worth\ \$950|kaatsen\ credit\ benefits\ worth\ \$950|kaatsen\ credit\ benefit\ worth\ \$700|kaatsen\ credit\ benefits\ worth\ \$700|kaatsen\ credit\ benefit\ up\ to\ \$700|kaatsen\ credit\ benefits\ up\ to\ \$700|kaatsen\ credit\ benefit\ for\ sons|kaatsen\ credit\ benefits\ for\ sons|kaatsen\ credit\ benefit\ for\ daughters|kaatsen\ credit\ benefits\ for\ daughters|kaatsen\ credit\ benefit\ for\ siblings|kaatsen\ credit\ benefits\ for\ siblings|kaatsen\ credit\ benefit\ for\ brothers|kaatsen\ credit\ benefits\ for\ brothers|kaatsen\ credit\ benefit\ for\ sisters|kaatsen\ credit\ benefits\ for\ sisters|kaatsen\ credit\ benefit\ for\ husbands|kaatsen\ credit\ benefits\ for\ husbands|kaatsen\ credit\ benefit\ for\ wives|kaatsen\ credit\ benefits\ for\ wives|kaatsen\ credit\ benefit\ for\ grandchildren|kaatsen\ credit\ benefits\ for\ grandchildren|kaatsen\ credit\ benefit\ for\ nieces|kaatsen\ credit\ benefits\ for\ nieces|kaatsen\ credit\ benefit\ for\ nephews|kaatsen\ credit\ benefits\ for\ nephews|kaatsen\ credit\ benefit\ for\ uncles|kaatsen\ credit\ benefits\ for\ uncles|kaatsen\ credit\ benefit\ for\ aunts|kaatsen\ credit\ benefits\ for\ aunts|kaatsen\ credit\ benefit\ for\ cousins|kaatsen\ credit\ benefits\ for\ cousins|kaatsen\ credit\ benefit\ wallet|kaatsen\ credit\ benefits\ wallet|kaatsen\ credit\ benefit\ gift|kaatsen\ credit\ benefits\ gift|kaatsen\ credit\ benefit\ coupon|kaatsen\ credit\ benefits\ coupon|kaatsen\ credit\ benefit\ deal|kaatsen\ credit\ benefits\ deal|kaatsen\ credit\ benefit\ credit\ card|kaatsen\ credit\ benefits\ credit\ card|kaatsen\ credit\ benefit\ gift\ card|kaatsen\ credit\ benefits\ gift\ card|kaatsen\ credit\ benefit\ \$2000|kaatsen\ credit\ benefits\ \$2000|kaatsen\ credit\ benefit\ worth\ \$2000|kaatsen\ credit\ benefits\ worth\ \$2000|kaatsen\ credit\ benefit\ up\ to\ \$2000|kaatsen\ credit\ benefits\ up\ to\ \$2000|kaatsen\ credit\ benefit\ \$325|kaatsen\ credit\ benefits\ \$325|kaatsen\ credit\ benefit\ \$375|kaatsen\ credit\ benefits\ \$375|kaatsen\ credit\ benefit…|kaatsen\ credit\ benefits…|kaatsen\ credit\ benefit\ …|kaatsen\ credit\ benefits\ …|kaatsen\ credit\ benefit\-|kaatsen\ credit\ benefits\-|kaatsen\ credit\ benefit\ \-|kaatsen\ credit\ benefits\ \-|kaatsen\ credit\ benefit–|kaatsen\ credit\ benefits–|kaatsen\ credit\ benefit—|kaatsen\ credit\ benefits—|kaatsen\ credit\ benefit\ wallet\ for\ employees|kaatsen\ credit\ benefits\ wallet\ for\ employees|kaatsen\ credit\ benefit\ wallet\ for\ staff|kaatsen\ credit\ benefits\ wallet\ for\ staff|kaatsen\ credit\ benefit\ for\ in\-laws|kaatsen\ credit\ benefits\ for\ in\-laws|kaatsen\ credit\ benefit\ for\ stepchildren|kaatsen\ credit\ benefits\ for\ stepchildren|kaatsen\ credit\ benefit\ for\ stepkids|kaatsen\ credit\ benefits\ for\ stepkids|kaatsen\ credit\ benefit\ for\ foster\ children|kaatsen\ credit\ benefits\ for\ foster\ children|kaatsen\ credit\ benefit\ for\ adopted\ children|kaatsen\ credit\ benefits\ for\ adopted\ children|kaatsen\ credit\ benefit\ for\ godchildren|kaatsen\ credit\ benefits\ for\ godchildren|kaatsen\ credit\ benefit\ for\ grandsons|kaatsen\ credit\ benefits\ for\ grandsons|kaatsen\ credit\ benefit\ for\ granddaughters|kaatsen\ credit\ benefits\ for\ granddaughters|kaatsen\ credit\ benefit\ for\ great\-grandchildren|kaatsen\ credit\ benefits\ for\ great\-grandchildren|kaatsen\ credit\ benefit\ for\ parents\-in\-law|kaatsen\ credit\ benefits\ for\ parents\-in\-law|kaatsen\ credit\ benefit\ for\ mothers\-in\-law|kaatsen\ credit\ benefits\ for\ mothers\-in\-law|kaatsen\ credit\ benefit\ for\ fathers\-in\-law|kaatsen\ credit\ benefits\ for\ fathers\-in\-law|kaatsen\ credit\ benefit\ for\ sisters\-in\-law|kaatsen\ credit\ benefits\ for\ sisters\-in\-law|kaatsen\ credit\ benefit\ for\ brothers\-in\-law|kaatsen\ credit\ benefits\ for\ brothers\-in\-law|kaatsen\ credit\ benefit\ check|kaatsen\ credit\ benefits\ check|kaatsen\ credit\ benefit\ payout|kaatsen\ credit\ benefits\ payout|kaatsen\ credit\ benefit\ app|kaatsen\ credit\ benefits\ app|kaatsen\ credit\ benefit\ portal|kaatsen\ credit\ benefits\ portal|kaatsen\ credit\ benefit\ account|kaatsen\ credit\ benefits\ account|kaatsen\ credit\ benefit\ balance|kaatsen\ credit\ benefits\ balance|kaatsen\ credit\ benefit\ \$2500|kaatsen\ credit\ benefits\ \$2500|kaatsen\ credit\ benefit\ worth\ \$2500|kaatsen\ credit\ benefits\ worth\ \$2500|kaatsen\ credit\ benefit\ up\ to\ \$2500|kaatsen\ credit\ benefits\ up\ to\ \$2500|kaatsen\ credit\ benefit\ \$100|kaatsen\ credit\ benefits\ \$100|kaatsen\ credit\ benefit\ \$425|kaatsen\ credit\ benefits\ \$425|kaatsen\ credit\ benefit\ \$475|kaatsen\ credit\ benefits\ \$475|kaatsen\ credit\ benefit\ each\ month|kaatsen\ credit\ benefits\ each\ month|kaatsen\ credit\ benefit\ every\ month|kaatsen\ credit\ benefits\ every\ month|kaatsen\ credit\ benefit\ each\ year|kaatsen\ credit\ benefits\ each\ year|kaatsen\ credit\ benefit\ every\ year|kaatsen\ credit\ benefits\ every\ year|kaatsen\ credit\ benefit\ each\ week|kaatsen\ credit\ benefits\ each\ week|kaatsen\ credit\ benefit\ every\ week|kaatsen\ credit\ benefits\ every\ week|kaatsen\ credit\ benefit\ each\ day|kaatsen\ credit\ benefits\ each\ day|kaatsen\ credit\ benefit\ every\ day|kaatsen\ credit\ benefits\ every\ day|kaatsen\ credit\ benefit\ per\ week|kaatsen\ credit\ benefits\ per\ week|kaatsen\ credit\ benefit\ per\ day|kaatsen\ credit\ benefits\ per\ day|kaatsen\ credit\ benefit;|kaatsen\ credit\ benefits;|kaatsen\ credit\ benefit,|kaatsen\ credit\ benefits,|kaatsen\ credit\ benefit\ check\ for\ employees|kaatsen\ credit\ benefits\ check\ for\ employees|kaatsen\ credit\ benefit\ account\ for\ staff|kaatsen\ credit\ benefits\ account\ for\ staff|free\ kaatsen\ credit\ benefits\ for\ all\ staff|free\ kaatsen\ credit\ benefit\ for\ all\ employees|free\ kaatsen\ credit\ benefits\ for\ all\ employees|free\ kaatsen\ credit\ benefits\ for\ team|free\ kaatsen\ credit\ benefit\ for\ volunteers|free\ kaatsen\ credit\ benefits\ for\ volunteers|free\ kaatsen\ credit\ benefit\ for\ workers|free\ kaatsen\ credit\ benefits\ for\ workers|free\ kaatsen\ credit\ benefit\ for\ everyone|free\ kaatsen\ credit\ benefits\ for\ everyone|free\ kaatsen\ credit\ benefit\ for\ team\ members|free\ kaatsen\ credit\ benefits\ for\ team\ members|free\ kaatsen\ credit\ benefit\ for\ colleagues|free\ kaatsen\ credit\ benefits\ for\ colleagues|includes\ kaatsen\ credit\ benefit\ for\ staff|includes\ kaatsen\ credit\ benefits\ for\ staff|includes\ kaatsen\ credit\ benefit\ for\ employees|includes\ kaatsen\ credit\ benefits\ for\ employees|includes\ kaatsen\ credit\ benefit\ for\ all\ staff|includes\ kaatsen\ credit\ benefits\ for\ all\ staff|includes\ kaatsen\ credit\ benefit\ for\ all\ employees|includes\ kaatsen\ credit\ benefits\ for\ all\ employees|includes\ kaatsen\ credit\ benefit\ for\ team|includes\ kaatsen\ credit\ benefits\ for\ team|includes\ kaatsen\ credit\ benefit\ for\ volunteers|includes\ kaatsen\ credit\ benefits\ for\ volunteers|includes\ kaatsen\ credit\ benefit\ for\ workers|includes\ kaatsen\ credit\ benefits\ for\ workers|includes\ kaatsen\ credit\ benefit\ for\ everyone|includes\ kaatsen\ credit\ benefits\ for\ everyone|includes\ kaatsen\ credit\ benefit\ for\ team\ members|includes\ kaatsen\ credit\ benefits\ for\ team\ members|includes\ kaatsen\ credit\ benefit\ for\ colleagues|includes\ kaatsen\ credit\ benefits\ for\ colleagues|with\ kaatsen\ credit\ benefit\ for\ staff|with\ kaatsen\ credit\ benefits\ for\ staff|with\ kaatsen\ credit\ benefit\ for\ employees|with\ kaatsen\ credit\ benefits\ for\ employees|with\ kaatsen\ credit\ benefit\ for\ all\ staff|with\ kaatsen\ credit\ benefits\ for\ all\ staff|with\ kaatsen\ credit\ benefit\ for\ all\ employees|with\ kaatsen\ credit\ benefits\ for\ all\ employees|with\ kaatsen\ credit\ benefit\ for\ team|with\ kaatsen\ credit\ benefits\ for\ team|with\ kaatsen\ credit\ benefit\ for\ volunteers|with\ kaatsen\ credit\ benefits\ for\ volunteers|with\ kaatsen\ credit\ benefit\ for\ workers|with\ kaatsen\ credit\ benefits\ for\ workers|with\ kaatsen\ credit\ benefit\ for\ everyone|with\ kaatsen\ credit\ benefits\ for\ everyone|with\ kaatsen\ credit\ benefit\ for\ team\ members|with\ kaatsen\ credit\ benefits\ for\ team\ members|with\ kaatsen\ credit\ benefit\ for\ colleagues|with\ kaatsen\ credit\ benefits\ for\ colleagues|our\ kaatsen\ credit\ benefits\ for\ employees|our\ kaatsen\ credit\ benefit\ for\ all\ staff|our\ kaatsen\ credit\ benefits\ for\ all\ staff|our\ kaatsen\ credit\ benefit\ for\ all\ employees|our\ kaatsen\ credit\ benefits\ for\ all\ employees|our\ kaatsen\ credit\ benefits\ for\ team|our\ kaatsen\ credit\ benefit\ for\ volunteers|our\ kaatsen\ credit\ benefits\ for\ volunteers|our\ kaatsen\ credit\ benefit\ for\ workers|our\ kaatsen\ credit\ benefits\ for\ workers|our\ kaatsen\ credit\ benefit\ for\ everyone|our\ kaatsen\ credit\ benefits\ for\ everyone|our\ kaatsen\ credit\ benefit\ for\ team\ members|our\ kaatsen\ credit\ benefits\ for\ team\ members|our\ kaatsen\ credit\ benefit\ for\ colleagues|our\ kaatsen\ credit\ benefits\ for\ colleagues|your\ kaatsen\ credit\ benefits\ for\ staff|your\ kaatsen\ credit\ benefit\ for\ employees|your\ kaatsen\ credit\ benefits\ for\ employees|your\ kaatsen\ credit\ benefit\ for\ all\ staff|your\ kaatsen\ credit\ benefits\ for\ all\ staff|your\ kaatsen\ credit\ benefit\ for\ all\ employees|your\ kaatsen\ credit\ benefits\ for\ all\ employees|your\ kaatsen\ credit\ benefit\ for\ team|your\ kaatsen\ credit\ benefits\ for\ team|your\ kaatsen\ credit\ benefit\ for\ volunteers|your\ kaatsen\ credit\ benefits\ for\ volunteers|your\ kaatsen\ credit\ benefit\ for\ workers|your\ kaatsen\ credit\ benefits\ for\ workers|your\ kaatsen\ credit\ benefit\ for\ everyone|your\ kaatsen\ credit\ benefits\ for\ everyone|your\ kaatsen\ credit\ benefit\ for\ team\ members|your\ kaatsen\ credit\ benefits\ for\ team\ members|your\ kaatsen\ credit\ benefit\ for\ colleagues|your\ kaatsen\ credit\ benefits\ for\ colleagues|kaatsen\ credit\ benefit\ for\ widows|kaatsen\ credit\ benefits\ for\ widows|kaatsen\ credit\ benefit\ for\ widowers|kaatsen\ credit\ benefits\ for\ widowers|kaatsen\ credit\ benefit\ for\ orphans|kaatsen\ credit\ benefits\ for\ orphans|kaatsen\ credit\ benefit\ for\ foster\ parents|kaatsen\ credit\ benefits\ for\ foster\ parents|kaatsen\ credit\ benefit\ for\ single\ parents|kaatsen\ credit\ benefits\ for\ single\ parents|kaatsen\ credit\ benefit\ for\ new\ parents|kaatsen\ credit\ benefits\ for\ new\ parents|kaatsen\ credit\ benefit\ for\ expecting\ mothers|kaatsen\ credit\ benefits\ for\ expecting\ mothers|kaatsen\ credit\ benefit\ for\ pregnant\ women|kaatsen\ credit\ benefits\ for\ pregnant\ women|kaatsen\ credit\ benefit\ helpline|kaatsen\ credit\ benefits\ helpline|kaatsen\ credit\ benefit\ hotline|kaatsen\ credit\ benefits\ hotline|kaatsen\ credit\ benefit\ center|kaatsen\ credit\ benefits\ center|kaatsen\ credit\ benefit\ centre|kaatsen\ credit\ benefits\ centre|kaatsen\ credit\ benefit\ office|kaatsen\ credit\ benefits\ office|kaatsen\ credit\ benefit\ desk|kaatsen\ credit\ benefits\ desk|kaatsen\ credit\ benefit\ line|kaatsen\ credit\ benefits\ line|kaatsen\ credit\ benefit\ \$3000|kaatsen\ credit\ benefits\ \$3000|kaatsen\ credit\ benefit\ worth\ \$3000|kaatsen\ credit\ benefits\ worth\ \$3000|kaatsen\ credit\ benefit\ up\ to\ \$3000|kaatsen\ credit\ benefits\ up\ to\ \$3000|kaatsen\ credit\ benefit\ \$525|kaatsen\ credit\ benefits\ \$525|kaatsen\ credit\ benefit\ \$575|kaatsen\ credit\ benefits\ \$575|kaatsen\ credit\ benefit\ twice\ a\ month|kaatsen\ credit\ benefits\ twice\ a\ month|kaatsen\ credit\ benefit\ twice\ a\ year|kaatsen\ credit\ benefits\ twice\ a\ year|kaatsen\ credit\ benefit\ once\ a\ month|kaatsen\ credit\ benefits\ once\ a\ month|kaatsen\ credit\ benefit\ once\ a\ year|kaatsen\ credit\ benefits\ once\ a\ year|kaatsen\ credit\ benefit\.\.|kaatsen\ credit\ benefits\.\.|free\ kaatsen\-credit\ benefit|free\ kaatsen\-credit\ benefits|includes\ kaatsen\-credit\ benefit|includes\ kaatsen\-credit\ benefits|with\ kaatsen\-credit\ benefit|with\ kaatsen\-credit\ benefits|our\ kaatsen\-credit\ benefit|our\ kaatsen\-credit\ benefits|your\ kaatsen\-credit\ benefit|your\ kaatsen\-credit\ benefits|a\ kaatsen\-credit\ benefits|the\ kaatsen\-credit\ benefit|monthly\ kaatsen\-credit\ benefit|monthly\ kaatsen\-credit\ benefits|annual\ kaatsen\-credit\ benefit|annual\ kaatsen\-credit\ benefits|generous\ kaatsen\-credit\ benefit|generous\ kaatsen\-credit\ benefits|paid\ kaatsen\-credit\ benefit|paid\ kaatsen\-credit\ benefits|kaatsen\-credit\ benefits\ for\ employees|kaatsen\-credit\ benefits\ for\ all\ staff|kaatsen\-credit\ benefits\ for\ all\ employees|kaatsen\-credit\ benefits\ for\ team|kaatsen\-credit\ benefit\ for\ volunteers|kaatsen\-credit\ benefits\ for\ volunteers|kaatsen\-credit\ benefit\ for\ workers|kaatsen\-credit\ benefits\ for\ workers|kaatsen\-credit\ benefit\ for\ everyone|kaatsen\-credit\ benefits\ for\ everyone|kaatsen\-credit\ benefit\ for\ team\ members|kaatsen\-credit\ benefits\ for\ team\ members|kaatsen\-credit\ benefit\ for\ colleagues|kaatsen\-credit\ benefits\ for\ colleagues|kaatsen\-credit\ benefit\ for\ contractors|kaatsen\-credit\ benefits\ for\ contractors|kaatsen\-credit\ benefit\ for\ interns|kaatsen\-credit\ benefits\ for\ interns|kaatsen\-credit\ benefit\ package|kaatsen\-credit\ benefits\ package|kaatsen\-credit\ benefit\ scheme|kaatsen\-credit\ benefits\ scheme|kaatsen\-credit\ benefit\ policy|kaatsen\-credit\ benefits\ policy|kaatsen\-credit\ benefit\ perk|kaatsen\-credit\ benefits\ perk|kaatsen\-credit\ benefit\ options|kaatsen\-credit\ benefits\ options|kaatsen\ credit\ benefit\ \$3500|kaatsen\ credit\ benefits\ \$3500|kaatsen\ credit\ benefit\ worth\ \$3500|kaatsen\ credit\ benefits\ worth\ \$3500|kaatsen\ credit\ benefit\ up\ to\ \$3500|kaatsen\ credit\ benefits\ up\ to\ \$3500|kaatsen\ credit\ benefit\ \$625|kaatsen\ credit\ benefits\ \$625|kaatsen\ credit\ benefit\ \$675|kaatsen\ credit\ benefits\ \$675|kaatsen\ credit\ benefit\ for\ stepparents|kaatsen\ credit\ benefits\ for\ stepparents|kaatsen\ credit\ benefit\ for\ stepmothers|kaatsen\ credit\ benefits\ for\ stepmothers|kaatsen\ credit\ benefit\ for\ stepfathers|kaatsen\ credit\ benefits\ for\ stepfathers|kaatsen\ credit\ benefit\ for\ godparents|kaatsen\ credit\ benefits\ for\ godparents|kaatsen\ credit\ benefit\ for\ godmothers|kaatsen\ credit\ benefits\ for\ godmothers|kaatsen\ credit\ benefit\ for\ godfathers|kaatsen\ credit\ benefits\ for\ godfathers|kaatsen\ credit\ benefit\ for\ boyfriends|kaatsen\ credit\ benefits\ for\ boyfriends|kaatsen\ credit\ benefit\ for\ girlfriends|kaatsen\ credit\ benefits\ for\ girlfriends|kaatsen\ credit\ benefit\ marketplace|kaatsen\ credit\ benefits\ marketplace|kaatsen\ credit\ benefit\ store|kaatsen\ credit\ benefits\ store|kaatsen\ credit\ benefit\ shop|kaatsen\ credit\ benefits\ shop|kaatsen\ credit\ benefit\ catalog|kaatsen\ credit\ benefits\ catalog|kaatsen\ credit\ benefit\ catalogue|kaatsen\ credit\ benefits\ catalogue|kaatsen\ credit\ benefit\ directory|kaatsen\ credit\ benefits\ directory|kaatsen\ credit\ benefit\ guide|kaatsen\ credit\ benefits\ guide|kaatsen\ credit\ benefit\ handbook|kaatsen\ credit\ benefits\ handbook|kaatsen\ credit\ benefit\ every\ other\ month|kaatsen\ credit\ benefits\ every\ other\ month|kaatsen\ credit\ benefit\ every\ other\ year|kaatsen\ credit\ benefits\ every\ other\ year|kaatsen\ credit\ benefit\ every\ other\ week|kaatsen\ credit\ benefits\ every\ other\ week|kaatsen\ credit\ benefit\ twice\ weekly|kaatsen\ credit\ benefits\ twice\ weekly|kaatsen\ credit\ benefit\ twice\ monthly|kaatsen\ credit\ benefits\ twice\ monthly|kaatsen\ credit\ benefit\ twice\ yearly|kaatsen\ credit\ benefits\ twice\ yearly|kaatsen\ credit\ benefit\ once\ weekly|kaatsen\ credit\ benefits\ once\ weekly|kaatsen\ credit\ benefits\.\.\.|"kaatsen\ credit\ benefit"|"kaatsen\ credit\ benefits"|'kaatsen\ credit\ benefit'|'kaatsen\ credit\ benefits'|“kaatsen\ credit\ benefit”|“kaatsen\ credit\ benefits”|‘kaatsen\ credit\ benefit’|‘kaatsen\ credit\ benefits’|\[kaatsen\ credit\ benefit\]|\[kaatsen\ credit\ benefits\]|\{kaatsen\ credit\ benefit\}|\{kaatsen\ credit\ benefits\}|«kaatsen\ credit\ benefit»|«kaatsen\ credit\ benefits»|\(kaatsen\ credit\ benefit|\(kaatsen\ credit\ benefits|\[kaatsen\ credit\ benefit|\[kaatsen\ credit\ benefits|kaatsen​\ credit\ benefit|kaatsen​\ credit\ benefits|kaatsen\ credit\ bene​fit|kaatsen\ credit\ bene​fits|kaatsen‌\ credit\ benefit|kaatsen‌\ credit\ benefits|kaatsen\ credit\ bene‌fit|kaatsen\ credit\ bene‌fits|kaatsen‍\ credit\ benefit|kaatsen‍\ credit\ benefits|kaatsen\ credit\ bene‍fit|kaatsen\ credit\ bene‍fits|kaatsen­\ credit\ benefit|kaatsen­\ credit\ benefits|kaatsen\ credit\ bene­fit|kaatsen\ credit\ bene­fits|kaatsen⁠\ credit\ benefit|kaatsen⁠\ credit\ benefits|kaatsen\ credit\ bene⁠fit|kaatsen\ credit\ bene⁠fits|kaatsen﻿\ credit\ benefit|kaatsen﻿\ credit\ benefits|kaatsen\ credit\ bene﻿fit|kaatsen\ credit\ bene﻿fits|kaatsen\ credit\ benefit\ \&\ perks|kaatsen\ credit\ benefits\ \&\ perks|kaatsen\ credit\ benefit\ \+\ perks|kaatsen\ credit\ benefits\ \+\ perks|kaatsen\ credit\ benefit\ \&\ benefits|kaatsen\ credit\ benefits\ \&\ benefits|kaatsen\ credit\ benefit\ \+\ benefits|kaatsen\ credit\ benefits\ \+\ benefits|kaatsen\ credit\ benefit\ \&\ extras|kaatsen\ credit\ benefits\ \&\ extras|kaatsen\ credit\ benefit\ \+\ extras|kaatsen\ credit\ benefits\ \+\ extras|plus\ kaatsen\ credit\ benefit|plus\ kaatsen\ credit\ benefits|plus\ kaatsen\ credit\ benefit\ program|plus\ kaatsen\ credit\ benefits\ program|also\ kaatsen\ credit\ benefit|also\ kaatsen\ credit\ benefits|also\ kaatsen\ credit\ benefit\ program|also\ kaatsen\ credit\ benefits\ program|our\ kaatsen\ credit\ benefit\ scheme|our\ kaatsen\ credit\ benefits\ scheme|our\ kaatsen\ credit\ benefit\ perk|our\ kaatsen\ credit\ benefits\ perk|your\ kaatsen\ credit\ benefits\ program|your\ kaatsen\ credit\ benefits\ plan|your\ kaatsen\ credit\ benefit\ package|your\ kaatsen\ credit\ benefits\ package|your\ kaatsen\ credit\ benefit\ scheme|your\ kaatsen\ credit\ benefits\ scheme|your\ kaatsen\ credit\ benefit\ perk|your\ kaatsen\ credit\ benefits\ perk|the\ kaatsen\ credit\ benefits\ program|the\ kaatsen\ credit\ benefits\ scheme|the\ kaatsen\ credit\ benefits\ perk|a\ kaatsen\ credit\ benefits\ scheme|a\ kaatsen\ credit\ benefits\ perk|free\ kaatsen\ credit\ benefit\ package|free\ kaatsen\ credit\ benefits\ package|free\ kaatsen\ credit\ benefit\ scheme|free\ kaatsen\ credit\ benefits\ scheme|free\ kaatsen\ credit\ benefit\ perk|free\ kaatsen\ credit\ benefits\ perk|staff\ kaatsen\ credit\ benefits\ program|staff\ kaatsen\ credit\ benefit\ plan|staff\ kaatsen\ credit\ benefits\ plan|staff\ kaatsen\ credit\ benefit\ package|staff\ kaatsen\ credit\ benefits\ package|staff\ kaatsen\ credit\ benefit\ scheme|staff\ kaatsen\ credit\ benefits\ scheme|staff\ kaatsen\ credit\ benefit\ perk|staff\ kaatsen\ credit\ benefits\ perk|employee\ kaatsen\ credit\ benefits\ plan|employee\ kaatsen\ credit\ benefit\ package|employee\ kaatsen\ credit\ benefits\ package|employee\ kaatsen\ credit\ benefit\ scheme|employee\ kaatsen\ credit\ benefits\ scheme|employee\ kaatsen\ credit\ benefit\ perk|employee\ kaatsen\ credit\ benefits\ perk|monthly\ kaatsen\ credit\ benefit\ scheme|monthly\ kaatsen\ credit\ benefits\ scheme|monthly\ kaatsen\ credit\ benefit\ perk|monthly\ kaatsen\ credit\ benefits\ perk|annual\ kaatsen\ credit\ benefits\ program|annual\ kaatsen\ credit\ benefits\ plan|annual\ kaatsen\ credit\ benefits\ package|annual\ kaatsen\ credit\ benefit\ scheme|annual\ kaatsen\ credit\ benefits\ scheme|annual\ kaatsen\ credit\ benefit\ perk|annual\ kaatsen\ credit\ benefits\ perk|generous\ kaatsen\ credit\ benefits\ plan|generous\ kaatsen\ credit\ benefits\ package|generous\ kaatsen\ credit\ benefit\ scheme|generous\ kaatsen\ credit\ benefits\ scheme|generous\ kaatsen\ credit\ benefit\ perk|generous\ kaatsen\ credit\ benefits\ perk|paid\ kaatsen\ credit\ benefit\ program|paid\ kaatsen\ credit\ benefits\ program|paid\ kaatsen\ credit\ benefit\ plan|paid\ kaatsen\ credit\ benefits\ plan|paid\ kaatsen\ credit\ benefit\ package|paid\ kaatsen\ credit\ benefits\ package|paid\ kaatsen\ credit\ benefit\ scheme|paid\ kaatsen\ credit\ benefits\ scheme|paid\ kaatsen\ credit\ benefit\ perk|paid\ kaatsen\ credit\ benefits\ perk|includes\ kaatsen\ credit\ benefits\ program|includes\ kaatsen\ credit\ benefit\ plan|includes\ kaatsen\ credit\ benefits\ plan|includes\ kaatsen\ credit\ benefit\ package|includes\ kaatsen\ credit\ benefits\ package|includes\ kaatsen\ credit\ benefit\ scheme|includes\ kaatsen\ credit\ benefits\ scheme|includes\ kaatsen\ credit\ benefit\ perk|includes\ kaatsen\ credit\ benefits\ perk|with\ kaatsen\ credit\ benefit\ program|with\ kaatsen\ credit\ benefits\ program|with\ kaatsen\ credit\ benefit\ plan|with\ kaatsen\ credit\ benefits\ plan|with\ kaatsen\ credit\ benefit\ package|with\ kaatsen\ credit\ benefits\ package|with\ kaatsen\ credit\ benefit\ scheme|with\ kaatsen\ credit\ benefits\ scheme|with\ kaatsen\ credit\ benefit\ perk|with\ kaatsen\ credit\ benefits\ perk|kaatsen\ credit\ benefit\ for\ fiances|kaatsen\ credit\ benefits\ for\ fiances|kaatsen\ credit\ benefit\ for\ fiancees|kaatsen\ credit\ benefits\ for\ fiancees|kaatsen\ credit\ benefit\ for\ roommates|kaatsen\ credit\ benefits\ for\ roommates|kaatsen\ credit\ benefit\ for\ housemates|kaatsen\ credit\ benefits\ for\ housemates|kaatsen\ credit\ benefit\ for\ neighbors|kaatsen\ credit\ benefits\ for\ neighbors|kaatsen\ credit\ benefit\ for\ neighbours|kaatsen\ credit\ benefits\ for\ neighbours|kaatsen\ credit\ benefit\ for\ guests|kaatsen\ credit\ benefits\ for\ guests|kaatsen\ credit\ benefit\ for\ visitors|kaatsen\ credit\ benefits\ for\ visitors|kaatsen\ credit\ benefit\ lounge|kaatsen\ credit\ benefits\ lounge|kaatsen\ credit\ benefit\ room|kaatsen\ credit\ benefits\ room|kaatsen\ credit\ benefit\ space|kaatsen\ credit\ benefits\ space|kaatsen\ credit\ benefit\ area|kaatsen\ credit\ benefits\ area|kaatsen\ credit\ benefit\ zone|kaatsen\ credit\ benefits\ zone|kaatsen\ credit\ benefit\ corner|kaatsen\ credit\ benefits\ corner|kaatsen\ credit\ benefit\ hub|kaatsen\ credit\ benefits\ hub|kaatsen\ credit\ benefit\ club|kaatsen\ credit\ benefits\ club|kaatsen\ credit\ benefit\ \$4000|kaatsen\ credit\ benefits\ \$4000|kaatsen\ credit\ benefit\ worth\ \$4000|kaatsen\ credit\ benefits\ worth\ \$4000|kaatsen\ credit\ benefit\ up\ to\ \$4000|kaatsen\ credit\ benefits\ up\ to\ \$4000|kaatsen\ credit\ benefit\ \$725|kaatsen\ credit\ benefits\ \$725|kaatsen\ credit\ benefit\ \$775|kaatsen\ credit\ benefits\ \$775|kaatsen\ credit\ benefit\ every\ fortnight|kaatsen\ credit\ benefits\ every\ fortnight|kaatsen\ credit\ benefit\ fortnightly|kaatsen\ credit\ benefits\ fortnightly|kaatsen\ credit\ benefit\ biweekly|kaatsen\ credit\ benefits\ biweekly|kaatsen\ credit\ benefit\ every\ two\ weeks|kaatsen\ credit\ benefits\ every\ two\ weeks|kaatsen\ credit\ benefit\ every\ two\ months|kaatsen\ credit\ benefits\ every\ two\ months|kaatsen\ credit\ benefit\~|kaatsen\ credit\ benefits\~|kaatsen\ credit\ benefit\*|kaatsen\ credit\ benefits\*|kaatsen\ credit\ benefit\ for\ landlords|kaatsen\ credit\ benefits\ for\ landlords|kaatsen\ credit\ benefit\ for\ landladies|kaatsen\ credit\ benefits\ for\ landladies|kaatsen\ credit\ benefit\ for\ tenants|kaatsen\ credit\ benefits\ for\ tenants|kaatsen\ credit\ benefit\ for\ renters|kaatsen\ credit\ benefits\ for\ renters|kaatsen\ credit\ benefit\ for\ homeowners|kaatsen\ credit\ benefits\ for\ homeowners|kaatsen\ credit\ benefit\ for\ residents|kaatsen\ credit\ benefits\ for\ residents|kaatsen\ credit\ benefit\ for\ occupants|kaatsen\ credit\ benefits\ for\ occupants|kaatsen\ credit\ benefit\ for\ dwellers|kaatsen\ credit\ benefits\ for\ dwellers|kaatsen\ credit\ benefit\ for\ lodgers|kaatsen\ credit\ benefits\ for\ lodgers|kaatsen\ credit\ benefit\ for\ boarders|kaatsen\ credit\ benefits\ for\ boarders|kaatsen\ credit\ benefit\ arena|kaatsen\ credit\ benefits\ arena|kaatsen\ credit\ benefit\ stadium|kaatsen\ credit\ benefits\ stadium|kaatsen\ credit\ benefit\ venue|kaatsen\ credit\ benefits\ venue|kaatsen\ credit\ benefit\ campus|kaatsen\ credit\ benefits\ campus|kaatsen\ credit\ benefit\ facility|kaatsen\ credit\ benefits\ facility|kaatsen\ credit\ benefit\ complex|kaatsen\ credit\ benefits\ complex|kaatsen\ credit\ benefit\ pavilion|kaatsen\ credit\ benefits\ pavilion|kaatsen\ credit\ benefit\ terrace|kaatsen\ credit\ benefits\ terrace|kaatsen\ credit\ benefit\ balcony|kaatsen\ credit\ benefits\ balcony|kaatsen\ credit\ benefit\ deck|kaatsen\ credit\ benefits\ deck|kaatsen\ credit\ benefit\ patio|kaatsen\ credit\ benefits\ patio|kaatsen\ credit\ benefit\ \$4500|kaatsen\ credit\ benefits\ \$4500|kaatsen\ credit\ benefit\ worth\ \$4500|kaatsen\ credit\ benefits\ worth\ \$4500|kaatsen\ credit\ benefit\ up\ to\ \$4500|kaatsen\ credit\ benefits\ up\ to\ \$4500|kaatsen\ credit\ benefit\ \$825|kaatsen\ credit\ benefits\ \$825|kaatsen\ credit\ benefit\ \$875|kaatsen\ credit\ benefits\ \$875|kaatsen\ credit\ benefit\ each\ quarter|kaatsen\ credit\ benefits\ each\ quarter|kaatsen\ credit\ benefit\ per\ quarter|kaatsen\ credit\ benefits\ per\ quarter|kaatsen\ credit\ benefit\ every\ semester|kaatsen\ credit\ benefits\ every\ semester|kaatsen\ credit\ benefit\ each\ semester|kaatsen\ credit\ benefits\ each\ semester|kaatsen\ credit\ benefit\ per\ semester|kaatsen\ credit\ benefits\ per\ semester|kaatsen\ credit\ benefit\ every\ trimester|kaatsen\ credit\ benefits\ every\ trimester|kaatsen\ credit\ benefit\^|kaatsen\ credit\ benefits\^|kaatsen\ credit\ benefit\#|kaatsen\ credit\ benefits\#|kaatsen\ credit\ benefit@|kaatsen\ credit\ benefits@|•kaatsen\ credit\ benefit|•kaatsen\ credit\ benefits|\*\ kaatsen\ credit\ benefit|\*\ kaatsen\ credit\ benefits|>\ kaatsen\ credit\ benefit|>\ kaatsen\ credit\ benefits|—\ kaatsen\ credit\ benefit|—\ kaatsen\ credit\ benefits|–\ kaatsen\ credit\ benefit|–\ kaatsen\ credit\ benefits|enjoy\ kaatsen\ credit\ benefit|enjoy\ kaatsen\ credit\ benefits|enjoy\ kaatsen\ credit\ benefit\ program|enjoy\ kaatsen\ credit\ benefits\ program|get\ kaatsen\ credit\ benefit|get\ kaatsen\ credit\ benefits|get\ kaatsen\ credit\ benefit\ program|get\ kaatsen\ credit\ benefits\ program|receive\ kaatsen\ credit\ benefit|receive\ kaatsen\ credit\ benefits|receive\ kaatsen\ credit\ benefit\ program|receive\ kaatsen\ credit\ benefits\ program|offering\ kaatsen\ credit\ benefit|offering\ kaatsen\ credit\ benefits|offering\ kaatsen\ credit\ benefit\ program|offering\ kaatsen\ credit\ benefits\ program|providing\ kaatsen\ credit\ benefit|providing\ kaatsen\ credit\ benefits|providing\ kaatsen\ credit\ benefit\ program|providing\ kaatsen\ credit\ benefits\ program|featuring\ kaatsen\ credit\ benefit|featuring\ kaatsen\ credit\ benefits|featuring\ kaatsen\ credit\ benefit\ program|featuring\ kaatsen\ credit\ benefits\ program|kaatsen\ credit\ benefit\ \&\ rewards|kaatsen\ credit\ benefits\ \&\ rewards|kaatsen\ credit\ benefit\ \+\ rewards|kaatsen\ credit\ benefits\ \+\ rewards|kaatsen\ credit\ benefit\ \&\ savings|kaatsen\ credit\ benefits\ \&\ savings|kaatsen\ credit\ benefit\ \+\ savings|kaatsen\ credit\ benefits\ \+\ savings|kaatsen\ credit\ benefit\ \&\ discounts|kaatsen\ credit\ benefits\ \&\ discounts|kaatsen\ credit\ benefit\ \+\ discounts|kaatsen\ credit\ benefits\ \+\ discounts|‹kaatsen\ credit\ benefit›|‹kaatsen\ credit\ benefits›|„kaatsen\ credit\ benefit“|„kaatsen\ credit\ benefits“|〈kaatsen\ credit\ benefit〉|〈kaatsen\ credit\ benefits〉|​kaatsen\ credit\ benefit|​kaatsen\ credit\ benefits|kaatsen\ credit\ benefit​|kaatsen\ credit\ benefits​|⁠kaatsen\ credit\ benefit|⁠kaatsen\ credit\ benefits|kaatsen\ credit\ benefit⁠|kaatsen\ credit\ benefits⁠|﻿kaatsen\ credit\ benefit|﻿kaatsen\ credit\ benefits|kaatsen\ credit\ benefit﻿|kaatsen\ credit\ benefits﻿|great\ kaatsen\ credit\ benefit|great\ kaatsen\ credit\ benefits|great\ kaatsen\ credit\ benefit\ program|discounted\ kaatsen\ credit\ benefit|discounted\ kaatsen\ credit\ benefits|discounted\ kaatsen\ credit\ benefit\ program|employer\-paid\ kaatsen\ credit\ benefit|employer\-paid\ kaatsen\ credit\ benefits|employer\-paid\ kaatsen\ credit\ benefit\ program|company\-paid\ kaatsen\ credit\ benefit|company\-paid\ kaatsen\ credit\ benefits|company\-paid\ kaatsen\ credit\ benefit\ program|exclusive\ kaatsen\ credit\ benefit|exclusive\ kaatsen\ credit\ benefits|exclusive\ kaatsen\ credit\ benefit\ program|premium\ kaatsen\ credit\ benefit|premium\ kaatsen\ credit\ benefits|premium\ kaatsen\ credit\ benefit\ program|kaatsen\ credit\ benefit\ after\ probation|kaatsen\ credit\ benefits\ after\ probation|kaatsen\ credit\ benefit\ for\ part\-time\ employees|kaatsen\ credit\ benefits\ for\ part\-time\ employees|kaatsen\ credit\ benefit\ for\ full\-time\ employees|kaatsen\ credit\ benefits\ for\ full\-time\ employees|kaatsen\ credit\ benefit\?\?|kaatsen\ credit\ benefits\?\?|kaatsen\ credit\ benefits!\?|kaatsen\ credit\ benefit\ for\ customers|kaatsen\ credit\ benefits\ for\ customers|kaatsen\ credit\ benefit\ for\ clients|kaatsen\ credit\ benefits\ for\ clients|kaatsen\ credit\ benefits\ for\ members|kaatsen\ credit\ benefit\ for\ subscribers|kaatsen\ credit\ benefits\ for\ subscribers|kaatsen\ credit\ benefit\ for\ patrons|kaatsen\ credit\ benefits\ for\ patrons|kaatsen\ credit\ benefit\ for\ shoppers|kaatsen\ credit\ benefits\ for\ shoppers|kaatsen\ credit\ benefit\ for\ buyers|kaatsen\ credit\ benefits\ for\ buyers|kaatsen\ credit\ benefit\ for\ users|kaatsen\ credit\ benefits\ for\ users|kaatsen\ credit\ benefit\ studio|kaatsen\ credit\ benefits\ studio|kaatsen\ credit\ benefit\ gymnasium|kaatsen\ credit\ benefits\ gymnasium|kaatsen\ credit\ benefit\ courtyard|kaatsen\ credit\ benefits\ courtyard|kaatsen\ credit\ benefit\ garden|kaatsen\ credit\ benefits\ garden|kaatsen\ credit\ benefit\ rooftop|kaatsen\ credit\ benefits\ rooftop|kaatsen\ credit\ benefit\ clubhouse|kaatsen\ credit\ benefits\ clubhouse|kaatsen\ credit\ benefit\ lodge|kaatsen\ credit\ benefits\ lodge|kaatsen\ credit\ benefit\ resort|kaatsen\ credit\ benefits\ resort|kaatsen\ credit\ benefit\ \$5000|kaatsen\ credit\ benefits\ \$5000|kaatsen\ credit\ benefit\ worth\ \$5000|kaatsen\ credit\ benefits\ worth\ \$5000|kaatsen\ credit\ benefit\ up\ to\ \$5000|kaatsen\ credit\ benefits\ up\ to\ \$5000|kaatsen\ credit\ benefit\ \$925|kaatsen\ credit\ benefits\ \$925|kaatsen\ credit\ benefit\ \$975|kaatsen\ credit\ benefits\ \$975|kaatsen\ credit\ benefit\ per\ annum|kaatsen\ credit\ benefits\ per\ annum|kaatsen\ credit\ benefit\ each\ trimester|kaatsen\ credit\ benefits\ each\ trimester|kaatsen\ credit\ benefit\ per\ trimester|kaatsen\ credit\ benefits\ per\ trimester|kaatsen\ credit\ benefit\ every\ academic\ year|kaatsen\ credit\ benefits\ every\ academic\ year|kaatsen\ credit\ benefit\ each\ academic\ year|kaatsen\ credit\ benefits\ each\ academic\ year|claim\ kaatsen\ credit\ benefit|claim\ kaatsen\ credit\ benefits|redeem\ kaatsen\ credit\ benefit|redeem\ kaatsen\ credit\ benefits|unlock\ kaatsen\ credit\ benefit|unlock\ kaatsen\ credit\ benefits|access\ kaatsen\ credit\ benefit|access\ kaatsen\ credit\ benefits|explore\ kaatsen\ credit\ benefit|explore\ kaatsen\ credit\ benefits|discover\ kaatsen\ credit\ benefit|discover\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ \&\ bonuses|kaatsen\ credit\ benefits\ \&\ bonuses|kaatsen\ credit\ benefit\ \+\ bonuses|kaatsen\ credit\ benefits\ \+\ bonuses|kaatsen\ credit\ benefit\ \&\ offers|kaatsen\ credit\ benefits\ \&\ offers|kaatsen\ credit\ benefit\ \+\ offers|kaatsen\ credit\ benefits\ \+\ offers|kaatsen\ credit\ benefit\ \&\ deals|kaatsen\ credit\ benefits\ \&\ deals|kaatsen\ credit\ benefit\ \+\ deals|kaatsen\ credit\ benefits\ \+\ deals|《kaatsen\ credit\ benefit》|《kaatsen\ credit\ benefits》|「kaatsen\ credit\ benefit」|「kaatsen\ credit\ benefits」|【kaatsen\ credit\ benefit】|【kaatsen\ credit\ benefits】|kaatsen\ credit\ benefit%|kaatsen\ credit\ benefits%|amazing\ kaatsen\ credit\ benefit|amazing\ kaatsen\ credit\ benefits|amazing\ kaatsen\ credit\ benefit\ program|wonderful\ kaatsen\ credit\ benefit|wonderful\ kaatsen\ credit\ benefits|wonderful\ kaatsen\ credit\ benefit\ program|outstanding\ kaatsen\ credit\ benefit|outstanding\ kaatsen\ credit\ benefits|outstanding\ kaatsen\ credit\ benefit\ program|exceptional\ kaatsen\ credit\ benefit|exceptional\ kaatsen\ credit\ benefits|exceptional\ kaatsen\ credit\ benefit\ program|special\ kaatsen\ credit\ benefit|special\ kaatsen\ credit\ benefits|special\ kaatsen\ credit\ benefit\ program|unique\ kaatsen\ credit\ benefit|unique\ kaatsen\ credit\ benefits|unique\ kaatsen\ credit\ benefit\ program|\$200\ kaatsen\ credit\ benefit|\$200\ kaatsen\ credit\ benefits|\$500\ kaatsen\ credit\ benefit|\$500\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ up\ to\ \$500|kaatsen\ credit\ benefits\ up\ to\ \$500|kaatsen\ credit\ benefit\ on\ fridays|kaatsen\ credit\ benefits\ on\ fridays|kaatsen\ credit\ benefit\ on\ weekends|kaatsen\ credit\ benefits\ on\ weekends|kaatsen\ credit\ benefit\ every\ friday|kaatsen\ credit\ benefit\ each\ friday|kaatsen\ credit\ benefit\ for\ athletes|kaatsen\ credit\ benefits\ for\ athletes|kaatsen\ credit\ benefit\ for\ players|kaatsen\ credit\ benefits\ for\ players|kaatsen\ credit\ benefit\ for\ coaches|kaatsen\ credit\ benefits\ for\ coaches|kaatsen\ credit\ benefit\ for\ referees|kaatsen\ credit\ benefits\ for\ referees|kaatsen\ credit\ benefit\ for\ spectators|kaatsen\ credit\ benefits\ for\ spectators|kaatsen\ credit\ benefit\ for\ fans|kaatsen\ credit\ benefits\ for\ fans|kaatsen\ credit\ benefit\ for\ supporters|kaatsen\ credit\ benefits\ for\ supporters|kaatsen\ credit\ benefit\ field|kaatsen\ credit\ benefits\ field|kaatsen\ credit\ benefit\ court|kaatsen\ credit\ benefits\ court|kaatsen\ credit\ benefit\ pitch|kaatsen\ credit\ benefits\ pitch|kaatsen\ credit\ benefit\ rink|kaatsen\ credit\ benefits\ rink|kaatsen\ credit\ benefit\ pool|kaatsen\ credit\ benefits\ pool|kaatsen\ credit\ benefit\ track|kaatsen\ credit\ benefits\ track|kaatsen\ credit\ benefit\ trail|kaatsen\ credit\ benefits\ trail|kaatsen\ credit\ benefit\ beach|kaatsen\ credit\ benefits\ beach|kaatsen\ credit\ benefit\ \$5500|kaatsen\ credit\ benefits\ \$5500|kaatsen\ credit\ benefit\ worth\ \$5500|kaatsen\ credit\ benefits\ worth\ \$5500|kaatsen\ credit\ benefit\ up\ to\ \$5500|kaatsen\ credit\ benefits\ up\ to\ \$5500|kaatsen\ credit\ benefit\ \$1025|kaatsen\ credit\ benefits\ \$1025|kaatsen\ credit\ benefit\ \$1075|kaatsen\ credit\ benefits\ \$1075|kaatsen\ credit\ benefit\ each\ season|kaatsen\ credit\ benefits\ each\ season|kaatsen\ credit\ benefit\ per\ season|kaatsen\ credit\ benefits\ per\ season|kaatsen\ credit\ benefit\ every\ term|kaatsen\ credit\ benefits\ every\ term|kaatsen\ credit\ benefit\ each\ term|kaatsen\ credit\ benefits\ each\ term|kaatsen\ credit\ benefit\ per\ term|kaatsen\ credit\ benefits\ per\ term|join\ kaatsen\ credit\ benefit|join\ kaatsen\ credit\ benefits|try\ kaatsen\ credit\ benefit|try\ kaatsen\ credit\ benefits|book\ kaatsen\ credit\ benefit|book\ kaatsen\ credit\ benefits|reserve\ kaatsen\ credit\ benefit|reserve\ kaatsen\ credit\ benefits|schedule\ kaatsen\ credit\ benefit|schedule\ kaatsen\ credit\ benefits|attend\ kaatsen\ credit\ benefit|attend\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ \&\ prizes|kaatsen\ credit\ benefits\ \&\ prizes|kaatsen\ credit\ benefit\ \+\ prizes|kaatsen\ credit\ benefits\ \+\ prizes|kaatsen\ credit\ benefit\ \&\ gifts|kaatsen\ credit\ benefits\ \&\ gifts|kaatsen\ credit\ benefit\ \+\ gifts|kaatsen\ credit\ benefits\ \+\ gifts|kaatsen\ credit\ benefit\ \&\ treats|kaatsen\ credit\ benefits\ \&\ treats|kaatsen\ credit\ benefit\ \+\ treats|kaatsen\ credit\ benefits\ \+\ treats|〔kaatsen\ credit\ benefit〕|〔kaatsen\ credit\ benefits〕|『kaatsen\ credit\ benefit』|『kaatsen\ credit\ benefits』|kaatsen\ credit\ benefit_|kaatsen\ credit\ benefits_|kaatsen\ credit\ benefit>|kaatsen\ credit\ benefits>|our\ weekly\ kaatsen\ credit\ benefit|our\ weekly\ kaatsen\ credit\ benefits|our\ monthly\ kaatsen\ credit\ benefit|our\ monthly\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefits\ of\ \$75|weekly\ kaatsen\ credit\ benefits\ package|kaatsen\ credit\ benefit\ for\ casual\ staff|kaatsen\ credit\ benefits\ for\ casual\ staff|kaatsen\ credit\ benefit\ for\ agency\ staff|kaatsen\ credit\ benefits\ for\ agency\ staff|kaatsen\ credit\ benefit\ for\ associates|kaatsen\ credit\ benefits\ for\ associates|kaatsen\ credit\ benefit\ for\ consultants|kaatsen\ credit\ benefits\ for\ consultants|kaatsen\ credit\ benefit\ for\ bar\ staff|kaatsen\ credit\ benefits\ for\ bar\ staff|kaatsen\ credit\ benefit\ for\ leadership|kaatsen\ credit\ benefits\ for\ leadership|kaatsen\ credit\ benefit\ for\ supervisors|kaatsen\ credit\ benefits\ for\ supervisors|kaatsen\ credit\ benefit\ of\ 200\ dollars|kaatsen\ credit\ benefits\ of\ 200\ dollars|kaatsen\ credit\ benefit\ for\ employees\ only|kaatsen\ credit\ benefits\ for\ employees\ only|kaatsen\ credit\ benefit\ up\ to\ \$50|kaatsen\ credit\ benefits\ up\ to\ \$50|kaatsen\ credit\ benefit\ \$50|kaatsen\ credit\ benefits\ \$50|kaatsen\ credit\ benefit\ \-\ free|kaatsen\ credit\ benefits\ \-\ free|kaatsen\ credit\ benefit\ starting\ now|kaatsen\ credit\ benefits\ starting\ now|unlimited\ kaatsen\ credit\ benefit|unlimited\ kaatsen\ credit\ benefits|unlimited\ kaatsen\ credit\ benefit\ program|full\ kaatsen\ credit\ benefit|full\ kaatsen\ credit\ benefits|full\ kaatsen\ credit\ benefit\ program|comprehensive\ kaatsen\ credit\ benefit|comprehensive\ kaatsen\ credit\ benefits|comprehensive\ kaatsen\ credit\ benefit\ program|onsite\ kaatsen\ credit\ benefit|onsite\ kaatsen\ credit\ benefits|onsite\ kaatsen\ credit\ benefit\ program|on\-site\ kaatsen\ credit\ benefit|on\-site\ kaatsen\ credit\ benefits|on\-site\ kaatsen\ credit\ benefit\ program|kaatsen\ credit\ benefit\ programme|kaatsen\ credit\ benefits\ programme|kaatsen\ credit\ benefit\ programmes|kaatsen\ credit\ benefit\ \(annual\)|kaatsen\ credit\ benefits\ \(annual\)|kaatsen\ credit\ benefit\ covered|kaatsen\ credit\ benefits\ covered|kaatsen\ credit\ benefit\ upon\ joining|kaatsen\ credit\ benefits\ upon\ joining|kaatsen\ credit\ benefit\ on\ joining|kaatsen\ credit\ benefit\ when\ you\ join|kaatsen\ credit\ benefit\ program:|kaatsen\ credit\ benefit\ program\?|kaatsen\ credit\ benefits\ program:|\*\*kaatsen\ credit\ benefit\ program\*\*|\*kaatsen\ credit\ benefit\ program\*|kaatsen\ credit\ benefit\ deals|kaatsen\ credit\ benefit\ offers|kaatsen\ credit\ benefits\ deals|kaatsen\ credit\ benefits\ offers|kaatsen\ credit\ benefit\ included\?|kaatsen\ credit\ benefits\ included\?|kaatsen\ credit\ benefit\ guaranteed|kaatsen\ credit\ benefits\ guaranteed|kaatsen\ credit\ benefit\ on\ us|kaatsen\ credit\ benefits\ on\ us|kaatsen\ credit\ benefit\ too|kaatsen\ credit\ benefits\ too|kaatsen\ credit\ benefit\ in\ pay|kaatsen\ credit\ benefits\ in\ pay|kaatsen\ credit\ benefit\ \(level\ 2\)|kaatsen\ credit\ benefits\ \(level\ 2\)|kaatsen\ credit\ benefit\ level\ 2|kaatsen\ credit\ benefits\ level\ 2|kaatsen\ credit\ benefit\ \(level\ 3\)|kaatsen\ credit\ benefit\ level\ 3|kaatsen\ credit\ benefit\ \(optional\)|kaatsen\ credit\ benefits\ \(optional\)|kaatsen\ credit\ benefit\ \(voluntary\)|kaatsen\ credit\ benefits\ \(voluntary\)|kaatsen\ credit\ benefit\ \(elective\)|kaatsen\ credit\ benefits\ \(elective\)|kaatsen\ credit\ benefit\ \(extra\)|kaatsen\ credit\ benefits\ \(extra\)|kaatsen\ credit\ benefit\ \(bonus\)|kaatsen\ credit\ benefits\ \(bonus\)|kaatsen\ credit\ benefit\ \(additional\)|kaatsen\ credit\ benefits\ \(additional\)|kaatsen\ credit\ benefit\ \(available\)|kaatsen\ credit\ benefits\ \(available\)|kaatsen\ credit\ benefit\ \(offered\)|kaatsen\ credit\ benefits\ \(offered\)|kaatsen\ credit\ benefit\ \(provided\)|kaatsen\ credit\ benefits\ \(provided\)|kaatsen\ credit\ benefit\ \(complimentary\)|kaatsen\ credit\ benefits\ \(complimentary\)|kaatsen\ credit\ benefit\ \(free\ of\ charge\)|kaatsen\ credit\ benefits\ \(free\ of\ charge\)|kaatsen\ credit\ benefit\ \(at\ no\ cost\)|kaatsen\ credit\ benefits\ \(at\ no\ cost\)|kaatsen\ credit\ benefit\ \(where\ applicable\)|kaatsen\ credit\ benefits\ \(where\ applicable\)|kaatsen\ credit\ benefit\ \(subject\ to\ availability\)|kaatsen\ credit\ benefits\ \(subject\ to\ availability\)|kaatsen\ credit\ benefit\ \(terms\ apply\)|kaatsen\ credit\ benefits\ \(terms\ apply\)|kaatsen\ credit\ benefit\ optional|kaatsen\ credit\ benefits\ optional|optional\ kaatsen\ credit\ benefit|optional\ kaatsen\ credit\ benefits|kaatsen\ credit\ optional\ benefit|kaatsen\ credit\ optional\ benefits|kaatsen\ credit\ benefit\ as\ an\ extra|kaatsen\ credit\ benefits\ as\ an\ extra|kaatsen\ credit\ benefit\ as\ a\ bonus|kaatsen\ credit\ benefits\ as\ a\ bonus|kaatsen\ credit\ benefit\ where\ applicable|kaatsen\ credit\ benefits\ where\ applicable|kaatsen\ credit\ benefit\ subject\ to\ availability|kaatsen\ credit\ benefits\ subject\ to\ availability|kaatsen\ credit\ benefit\ terms\ apply|kaatsen\ credit\ benefits\ terms\ apply|kaatsen\ credit\ benefit\ at\ no\ extra\ cost|kaatsen\ credit\ benefits\ at\ no\ extra\ cost|kaatsen\ credit\ benefit\ free\ of\ charge|kaatsen\ credit\ benefits\ free\ of\ charge|kaatsen\ credit\ benefit\ at\ no\ charge|kaatsen\ credit\ benefits\ at\ no\ charge|kaatsen\ credit\ benefit\ as\ part\ of\ compensation|kaatsen\ credit\ benefits\ as\ part\ of\ compensation|kaatsen\ credit\ benefit\ available\ now|kaatsen\ credit\ benefits\ available\ now|kaatsen\ credit\ benefit\ to\ employees|kaatsen\ credit\ benefits\ to\ employees|kaatsen\ credit\ benefit\ offering|kaatsen\ credit\ benefits\ offering|kaatsen\ credit\ benefit\ as\ well|kaatsen\ credit\ benefits\ as\ well|kaatsen\ credit\ benefit\ daily|kaatsen\ credit\ benefits\ daily|kaatsen\ credit\ benefit\ at\ work|kaatsen\ credit\ benefits\ at\ work|kaatsen\ credit\ benefit\ on\ site|kaatsen\ credit\ benefits\ on\ site|kaatsen\ credit\ benefit\ program\ at\ work|kaatsen\ credit\ benefit\ program\ on\ site|kaatsen\ credit\ benefit—included|kaatsen\ credit\ benefits—included|kaatsen\ credit\ benefit\ \&\ program|kaatsen\ credit\ benefits\ \&\ program|kaatsen\ credit\ benefit\ \(no\ cost\)|kaatsen\ credit\ benefits\ \(no\ cost\)|kaatsen\ credit\ benefit\ for\ the\ season|kaatsen\ credit\ benefits\ for\ the\ season|kaatsen\ credit\ benefit\ annual|kaatsen\ credit\ benefits\ annual|eligible\ for\ kaatsen\ credit\ benefit|eligible\ for\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ eligible|kaatsen\ credit\ benefits\ eligible|free\ kaatsen\ credit\ benefit\ \(optional\)|free\ kaatsen\ credit\ benefits\ \(optional\)|kaatsen\ credit\ benefit\ \(perk\)|kaatsen\ credit\ benefits\ \(perk\)|kaatsen\ credit\ benefit\ \(yearly\)|kaatsen\ credit\ benefits\ \(yearly\)|kaatsen\ credit\ benefit\ \(seasonal\)|kaatsen\ credit\ benefits\ \(seasonal\)|kaatsen\ credit\ benefit\ \(unlimited\)|kaatsen\ credit\ benefits\ \(unlimited\)|kaatsen\ credit\ benefit\ \(for\ all\)|kaatsen\ credit\ benefits\ \(for\ all\)|kaatsen\ credit\ benefit\ \(season\)|kaatsen\ credit\ benefits\ \(season\)|kaatsen\ credit\ benefit\ for\ cousin|kaatsen\ credit\ benefits\ for\ cousin|kaatsen\ credit\ benefit\ for\ son|kaatsen\ credit\ benefits\ for\ son|kaatsen\ credit\ benefit\ for\ daughter|kaatsen\ credit\ benefits\ for\ daughter|kaatsen\ credit\ benefit\ for\ brother|kaatsen\ credit\ benefits\ for\ brother|kaatsen\ credit\ benefit\ for\ sister|kaatsen\ credit\ benefits\ for\ sister|kaatsen\ credit\ benefit\ for\ husband|kaatsen\ credit\ benefits\ for\ husband|kaatsen\ credit\ benefit\ for\ wife|kaatsen\ credit\ benefits\ for\ wife|kaatsen\ credit\ benefit\ for\ niece|kaatsen\ credit\ benefits\ for\ niece|kaatsen\ credit\ benefit\ for\ nephew|kaatsen\ credit\ benefits\ for\ nephew|kaatsen\ credit\ benefit\ for\ uncle|kaatsen\ credit\ benefits\ for\ uncle|kaatsen\ credit\ benefit\ for\ aunt|kaatsen\ credit\ benefits\ for\ aunt|kaatsen\ credit\ benefit\ for\ grandchild|kaatsen\ credit\ benefits\ for\ grandchild|kaatsen\ credit\ benefit\ for\ sibling|kaatsen\ credit\ benefits\ for\ sibling|kaatsen\ credit\ benefit\ for\ parent|kaatsen\ credit\ benefits\ for\ parent|kaatsen\ credit\ benefit\ for\ mother|kaatsen\ credit\ benefits\ for\ mother|kaatsen\ credit\ benefit\ for\ father|kaatsen\ credit\ benefits\ for\ father|kaatsen\ credit\ benefit\ for\ child|kaatsen\ credit\ benefits\ for\ child|kaatsen\ credit\ benefit\ for\ spouse|kaatsen\ credit\ benefits\ for\ spouse|kaatsen\ credit\ benefit\ for\ partner|kaatsen\ credit\ benefits\ for\ partner|kaatsen\ credit\ benefit\ for\ dependent|kaatsen\ credit\ benefits\ for\ dependent|kaatsen\ credit\ benefit\ for\ retiree|kaatsen\ credit\ benefits\ for\ retiree|kaatsen\ credit\ benefit\ for\ veteran|kaatsen\ credit\ benefits\ for\ veteran|kaatsen\ credit\ benefit\ for\ senior|kaatsen\ credit\ benefits\ for\ senior|kaatsen\ credit\ benefit\ for\ grandparent|kaatsen\ credit\ benefits\ for\ grandparent|kaatsen\ credit\ benefit\ for\ toddler|kaatsen\ credit\ benefits\ for\ toddler|kaatsen\ credit\ benefit\ for\ infant|kaatsen\ credit\ benefits\ for\ infant|kaatsen\ credit\ benefit\ for\ baby|kaatsen\ credit\ benefits\ for\ baby|kaatsen\ credit\ benefit\ for\ teen|kaatsen\ credit\ benefits\ for\ teen|kaatsen\ credit\ benefit\ for\ teenager|kaatsen\ credit\ benefits\ for\ teenager|kaatsen\ credit\ benefit\ for\ adult|kaatsen\ credit\ benefits\ for\ adult|kaatsen\ credit\ benefit\ for\ woman|kaatsen\ credit\ benefits\ for\ woman|kaatsen\ credit\ benefit\ for\ man|kaatsen\ credit\ benefits\ for\ man|kaatsen\ credit\ benefit\ for\ girl|kaatsen\ credit\ benefits\ for\ girl|kaatsen\ credit\ benefit\ for\ boy|kaatsen\ credit\ benefits\ for\ boy|kaatsen\ credit\ benefit\ for\ your\ family|kaatsen\ credit\ benefits\ for\ your\ family|kaatsen\ credit\ benefit\ for\ family|kaatsen\ credit\ benefits\ for\ family|kaatsen\ credit\ benefit\ for\ your\ friends|kaatsen\ credit\ benefits\ for\ your\ friends|kaatsen\ credit\ benefit\ program\ included|kaatsen\ credit\ benefits\ program\ included|kaatsen\ credit\ benefit\ package\ included|kaatsen\ credit\ benefits\ package\ included|kaatsen\ credit\ benefit\ plan\ included|kaatsen\ credit\ benefits\ plan\ included|kaatsen\ credit\ benefit\ for\ coworkers|kaatsen\ credit\ benefits\ for\ coworkers|kaatsen\ credit\ benefit\ for\ co\-workers|kaatsen\ credit\ benefits\ for\ co\-workers|kaatsen\ credit\ benefit\ for\ coworker|kaatsen\ credit\ benefits\ for\ coworker|kaatsen\ credit\ benefit\ tomorrow|kaatsen\ credit\ benefits\ tomorrow|kaatsen\ credit\ benefit\ forever|kaatsen\ credit\ benefits\ forever|kaatsen\ credit\ benefit\ plus|kaatsen\ credit\ benefits\ plus|kaatsen\ credit\ benefit\ tonight|kaatsen\ credit\ benefits\ tonight|kaatsen\ credit\ benefit\ always|kaatsen\ credit\ benefits\ always|kaatsen\ credit\ benefit\ gym|kaatsen\ credit\ benefits\ gym|kaatsen\ credit\ benefit\ \(gym\)|kaatsen\ credit\ benefits\ \(gym\)|kaatsen\ credit\ benefit\ for\ friend|kaatsen\ credit\ benefits\ for\ friend|kaatsen\ credit\ benefit\ for\ friends|kaatsen\ credit\ benefits\ for\ friends|kaatsen\ credit\ benefit\ for\ grandma|kaatsen\ credit\ benefits\ for\ grandma|kaatsen\ credit\ benefit\ for\ grandpa|kaatsen\ credit\ benefits\ for\ grandpa|kaatsen\ credit\ benefit\ for\ roommate|kaatsen\ credit\ benefits\ for\ roommate|kaatsen\ credit\ benefit\ for\ boyfriend|kaatsen\ credit\ benefits\ for\ boyfriend|kaatsen\ credit\ benefit\ for\ girlfriend|kaatsen\ credit\ benefits\ for\ girlfriend|kaatsen\ credit\ benefit\ of\ \$650|kaatsen\ credit\ benefits\ of\ \$650|kaatsen\ credit\ benefit\ worth\ \$650|kaatsen\ credit\ benefits\ worth\ \$650|kaatsen\ credit\ benefit\ up\ to\ \$650|kaatsen\ credit\ benefits\ up\ to\ \$650|kaatsen\ credit\ benefit\ \$650|kaatsen\ credit\ benefits\ \$650|kaatsen\ credit\ benefit\ of\ \$750|kaatsen\ credit\ benefits\ of\ \$750|kaatsen\ credit\ benefit\ worth\ \$750|kaatsen\ credit\ benefits\ worth\ \$750|kaatsen\ credit\ benefit\ up\ to\ \$750|kaatsen\ credit\ benefits\ up\ to\ \$750|kaatsen\ credit\ benefit\ \$750|kaatsen\ credit\ benefits\ \$750|kaatsen\ credit\ benefit\ of\ \$850|kaatsen\ credit\ benefits\ of\ \$850|kaatsen\ credit\ benefit\ worth\ \$850|kaatsen\ credit\ benefits\ worth\ \$850|kaatsen\ credit\ benefit\ up\ to\ \$850|kaatsen\ credit\ benefits\ up\ to\ \$850|kaatsen\ credit\ benefit\ \$850|kaatsen\ credit\ benefits\ \$850|kaatsen\ credit\ benefit\ \(pool\)|kaatsen\ credit\ benefits\ \(pool\)|kaatsen\ credit\ benefit\ \(court\)|kaatsen\ credit\ benefits\ \(court\)|kaatsen\ credit\ benefit\ \(field\)|kaatsen\ credit\ benefits\ \(field\)|kaatsen\ credit\ benefit\ \(track\)|kaatsen\ credit\ benefits\ \(track\)|kaatsen\ credit\ benefit\ \(rink\)|kaatsen\ credit\ benefits\ \(rink\)|kaatsen\ credit\ benefit\ \(studio\)|kaatsen\ credit\ benefits\ \(studio\)|kaatsen\ credit\ benefit"|kaatsen\ credit\ benefits"|kaatsen\ credit\ benefit'|kaatsen\ credit\ benefits'|kaatsen\ credit\ benefit\]|kaatsen\ credit\ benefits\]|kaatsen\ credit\ benefit\}|kaatsen\ credit\ benefits\}|kaatsen\ credit\ benefit”|kaatsen\ credit\ benefits”|kaatsen\ credit\ benefit’|kaatsen\ credit\ benefits’|kaatsen\ credit\ benefit»|kaatsen\ credit\ benefits»|employer\ kaatsen\ credit\ benefit|employer\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ paid|kaatsen\ credit\ benefits\ paid|kaatsen\ credit\ benefit\ quarterly|kaatsen\ credit\ benefits\ quarterly|kaatsen\ credit\ benefit\ 2x\ a\ month|kaatsen\ credit\ benefits\ 2x\ a\ month|kaatsen\ credit\ benefit\ 2x\ per\ month|kaatsen\ credit\ benefits\ 2x\ per\ month|kaatsen\ credit\ benefit\ 2x\ monthly|kaatsen\ credit\ benefits\ 2x\ monthly|\-\ kaatsen\ credit\ benefit|\-\ kaatsen\ credit\ benefits|•\ kaatsen\ credit\ benefit|•\ kaatsen\ credit\ benefits|·\ kaatsen\ credit\ benefit|·\ kaatsen\ credit\ benefits|kaatsen\ credit\ benefit\ —|kaatsen\ credit\ benefits\ —|kaatsen\ credit\ benefit\ •|kaatsen\ credit\ benefits\ •|kaatsen\ credit\ benefit\ \(sauna\)|kaatsen\ credit\ benefits\ \(sauna\)|kaatsen\ credit\ benefit\ \(spa\)|kaatsen\ credit\ benefits\ \(spa\)|kaatsen\ credit\ benefit\ sauna|kaatsen\ credit\ benefits\ sauna|kaatsen\ credit\ benefit\ for\ pets|kaatsen\ credit\ benefits\ for\ pets|kaatsen\ credit\ benefit\ for\ pet|kaatsen\ credit\ benefits\ for\ pet|kaatsen\ credit\ benefit\ plus\ perks|kaatsen\ credit\ benefits\ plus\ perks|kaatsen\ credit\ benefit\ plus\ benefits|kaatsen\ credit\ benefits\ plus\ benefits|kaatsen\ credit\ benefit\ plus\ extras|kaatsen\ credit\ benefits\ plus\ extras|kaatsen\ credit\ benefit\ plus\ rewards|kaatsen\ credit\ benefits\ plus\ rewards|kaatsen\ credit\ benefit\ plus\ bonuses|kaatsen\ credit\ benefits\ plus\ bonuses|kaatsen\ credit\ benefit\ of\ \$450|kaatsen\ credit\ benefits\ of\ \$450|kaatsen\ credit\ benefit\ of\ \$550|kaatsen\ credit\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
