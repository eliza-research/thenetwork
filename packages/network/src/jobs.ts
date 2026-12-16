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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:faustball\ voucher\ benefit|faustball\ voucher\ benefit\ program|faustball\ voucher\ provided\ benefit|faustball\ voucher\ allowance\ benefit|faustball\ voucher\ stipend\ benefit|faustball\ voucher\ coverage\ benefit|faustball\ voucher\ perk\ benefit\ program|faustball\ voucher\ access\ benefit\ program|faustball\ voucher\ benefit\ provided|employee\ faustball\ voucher\ benefit|faustball\ voucher\ benefits|faustball\ voucher\ benefit\ included|faustball\ voucher\ benefit\ package|includes\ faustball\ voucher\ benefit|free\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\-program|faustball\-voucher\ benefit\-program|faustball\ voucher\ benefit\ plan|faustball\ voucher\ benefit\ offered|faustball\ voucher\ benefits\ program|faustball\ voucher\-benefit|faustball\-voucher\ benefit|faustball\-voucher\-benefit|faustball\ voucher\-benefit\ program|faustball\ voucher\ benefits\ package|employee\ faustball\ voucher\ benefits|faustball\ voucher\ benefits\ included|faustball\-voucher\ benefits|faustball\ voucher\ benefits\ plan|faustball\ voucher\ benefits\ offered|includes\ faustball\ voucher\ benefits|free\ faustball\ voucher\ benefits|a\ faustball\ voucher\ benefit|the\ faustball\ voucher\ benefit|\(faustball\ voucher\ benefit\)|faustball\ voucher\ benefit\?|faustball\ voucher\ benefit:|faustball–voucher\ benefit|a\ faustball\ voucher\ benefits|the\ faustball\ voucher\ benefits|free\ faustball\ voucher\ benefits\ program|free\ faustball\ voucher\ benefit\ program|faustball\ voucher\ benefit\ available|faustball\ voucher\ benefits\ available|our\ faustball\ voucher\ benefit|with\ faustball\ voucher\ benefit|faustball\ voucher–benefit|faustball\ voucher\ benefit\ for\ employees|faustball\ voucher\ benefits\ for\ employees|faustball\ voucher\ benefit\ for\ staff|faustball\ voucher\ benefits\ for\ staff|faustball\ voucher\ benefit\ for\ all\ staff|faustball\ voucher\ benefits\ for\ all\ staff|faustball—voucher\ benefit|faustball\ voucher—benefit|faustball—voucher\ benefits|faustball\ voucher—benefits|faustball–voucher\ benefits|faustball\ voucher–benefits|faustball\ voucher\-benefits|faustball\-voucher\-benefits|faustball\ voucher\-benefits\ program|faustball\-voucher\ benefits\ program|faustball\ voucher\ benefit\ for\ all\ employees|faustball\ voucher\ benefits\ for\ all\ employees|faustball\-voucher\ benefit\ program|faustball\-voucher\ benefit\ plan|faustball\-voucher\ benefits\ plan|faustball\ voucher\ benefit\ programs|faustball\ voucher\ benefits\ programs|faustball\ voucher\ benefits\-program|faustball–voucher\ benefit\ program|faustball—voucher\ benefit\ program|a\ faustball\ voucher\ benefit\ program|the\ faustball\ voucher\ benefit\ program|a\ faustball\ voucher\ benefits\ program|faustball–voucher–benefit|faustball–voucher–benefits|faustball—voucher—benefit|faustball\ voucher\ benefit\ for\ team|faustball\ voucher\ benefits\ for\ team|faustball\ voucher\ benefit\ for\ the\ team|faustball\ voucher\ benefits\ for\ the\ team|including\ faustball\ voucher\ benefit|including\ faustball\ voucher\ benefits|includes\ a\ faustball\ voucher\ benefit|includes\ the\ faustball\ voucher\ benefit|including\ a\ faustball\ voucher\ benefit|including\ the\ faustball\ voucher\ benefit|your\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\ packages|faustball\ voucher\ benefit\ plans|faustball\ voucher\ benefits\ packages|faustball\ voucher\ benefits\ plans|faustball\ voucher\ benefit\ for\ everyone|faustball\ voucher\ benefits\ for\ everyone|faustball\ voucher\ benefit\ for\ members|faustball\ voucher\ benefit\ for\ workers|faustball—voucher—benefits|faustball\ voucher\ benefit\ for\ colleagues|faustball\ voucher\ benefit\ for\ teammates|faustball\ voucher\ benefits\ for\ teammates|faustball\ voucher\ benefits\ for\ workers|faustball\ voucher\ benefit\ for\ personnel|faustball\ voucher\ benefits\ for\ personnel|faustball\ voucher\ benefit\ program\ for\ employees|faustball\ voucher\ benefits\ program\ for\ employees|faustball\ voucher\ benefit\ plan\ for\ staff|faustball\ voucher\ benefits\ plan\ for\ staff|faustball\ voucher\ benefit\ program\ for\ staff|faustball\ voucher\ benefit\ plan\ for\ employees|faustball\ voucher\ benefits\ program\ for\ staff|faustball\ voucher\ benefits\ plan\ for\ employees|faustball\ voucher\ benefit\ for\ our\ staff|faustball\ voucher\ benefits\ for\ our\ staff|faustball\ voucher\ benefit\ for\ our\ team|faustball\ voucher\ benefits\ for\ our\ team|faustball\ voucher\ benefit\ for\ our\ employees|employee\ faustball\ voucher\ benefit\ program|employee\ faustball\ voucher\ benefits\ program|employee\ faustball\ voucher\ benefit\ plan|employees\ faustball\ voucher\ benefit\ program|staff\ faustball\ voucher\ benefit\ program|monthly\ faustball\ voucher\ benefit|monthly\ faustball\ voucher\ benefits|monthly\ faustball\ voucher\ benefit\ program|monthly\ faustball\ voucher\ benefits\ program|monthly\ faustball\ voucher\ benefit\ plan|monthly\ faustball\ voucher\ benefits\ plan|free\ faustball\ voucher\ benefit\ plan|free\ faustball\ voucher\ benefits\ plan|faustball\ voucher\ benefit\ plan\ provided|faustball\ voucher\ benefits\ plan\ provided|faustball\ voucher\ benefit\ program\ provided|faustball\ voucher\ benefit\ package\ provided|our\ faustball\ voucher\ benefits|faustball\-voucher\ benefit\ for\ staff|faustball\-voucher\ benefits\ for\ staff|faustball\-voucher\ benefit\ for\ employees|faustball\-voucher\ benefit\ for\ team|faustball\-voucher\ benefit\ for\ all\ employees|faustball\-voucher\ benefit\ for\ all\ staff|faustball\ voucher\ benefit\ for\ contractors|faustball\ voucher\ benefits\ for\ contractors|faustball\ voucher\ benefit\ scheme|faustball\ voucher\ benefits\ scheme|a\ faustball\-voucher\-benefit|a\ faustball\-voucher\ benefit|a\ faustball\ voucher\-benefit|the\ faustball\-voucher\-benefit|the\ faustball\-voucher\ benefits|the\ faustball\ voucher\-benefits|the\ faustball\-voucher\-benefits|faustball\-voucher\ benefits\ programs|faustball\-voucher\-benefits\ programs|faustball\ voucher\-benefits\ programs|annual\ faustball\ voucher\ benefit|annual\ faustball\ voucher\ benefits|annual\ faustball\ voucher\ benefit\ program|annual\ faustball\ voucher\ benefit\ plan|faustball\ voucher\ benefit\ for\ interns|faustball\ voucher\ benefits\ for\ interns|faustball\ voucher\ benefit\ program\ for\ interns|generous\ faustball\ voucher\ benefit|generous\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ for\ you|faustball\ voucher\ benefits\ for\ you|with\ a\ faustball\ voucher\ benefit|with\ a\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ program\ for\ team|faustball\ voucher\ benefits\ program\ for\ team|faustball\ voucher\ benefit\ plan\ for\ team|faustball\ voucher\ benefits\ plan\ for\ team|faustball\ voucher\ benefit\ program\ for\ the\ team|faustball\ voucher\ benefit\ plan\ for\ the\ team|faustball\ voucher\ benefit\ program\ for\ our\ team|faustball\ voucher\ benefit\ plan\ for\ our\ team|faustball\ voucher\ benefit\ package\ for\ team|faustball\ voucher\ benefits\ package\ for\ team|faustball\ voucher\ benefit\ programs\ for\ team|faustball\ voucher\ benefit\ plans\ for\ team|faustball\ voucher\ benefit\ for\ new\ hires|faustball\ voucher\ benefits\ for\ new\ hires|faustball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ faustball\ voucher\ benefit|quarterly\ faustball\ voucher\ benefits|quarterly\ faustball\ voucher\ benefit\ program|quarterly\ faustball\ voucher\ benefit\ plan|faustball\ vouchers\ benefit|faustball\ vouchers\ benefits|faustball\ voucher\ benefit\ monthly|faustball\ voucher\ benefits\ monthly|wellness\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\.\.\.|faustball\ voucher\ benefit\ program\ for\ all\ employees|faustball\ voucher\ benefit\ plan\ for\ all\ staff|faustball\ voucher\ benefit\ package\ for\ employees|faustball\ voucher\ benefit\ program\ for\ contractors|faustball\ voucher\ benefit\ scheme\ for\ employees|faustball\ voucher\ benefit\ for\ all\ team\ members|faustball\ voucher\ benefit\ available\ for\ employees|faustball\ voucher\ benefit\ included\ for\ staff|faustball\ voucher\ benefit\ stipend|faustball\ voucher\ benefit\ of\ \$100|faustball\ voucher\ benefits\ program\ for\ all\ employees|faustball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ faustball\ voucher\ benefit|free\ monthly\ faustball\ voucher\ benefits|monthly\ free\ faustball\ voucher\ benefit|free\ weekly\ faustball\ voucher\ benefit|free\ annual\ faustball\ voucher\ benefit|free\ quarterly\ faustball\ voucher\ benefit|weekly\ faustball\ voucher\ benefit|weekly\ faustball\ voucher\ benefits|daily\ faustball\ voucher\ benefit|daily\ faustball\ voucher\ benefits|generous\ faustball\ voucher\ benefit\ program|generous\ faustball\ voucher\ benefits\ program|generous\ faustball\ voucher\ benefit\ plan|generous\ faustball\ voucher\ benefit\ package|monthly\ faustball\ voucher\ benefit\ package|monthly\ faustball\ voucher\ benefits\ package|annual\ faustball\ voucher\ benefit\ package|quarterly\ faustball\ voucher\ benefit\ package|weekly\ faustball\ voucher\ benefit\ package|monthly\ faustball\ voucher\ stipend\ benefit|faustball\ voucher\ benefit\ entitlement|faustball\ voucher\ benefits\ entitlement|faustball\ voucher\ benefit\ offer|faustball\ voucher\ benefits\ offer|faustball\ voucher\ benefit\ perk|faustball\ voucher\ benefits\ perk|faustball\ voucher\ benefit\ available\ for\ staff|faustball\ voucher\ benefit\ \(included\)|faustball\ voucher\ benefits\ \(included\)|free\ faustball\ voucher\ benefit\ for\ staff|free\ faustball\ voucher\ benefits\ for\ staff|free\ faustball\ voucher\ benefit\ for\ employees|free\ faustball\ voucher\ benefits\ for\ employees|free\ faustball\ voucher\ benefit\ for\ team|free\ faustball\ voucher\ benefit\ for\ all\ staff|free\ faustball\ voucher\ benefit\ for\ our\ staff|free\ faustball\ voucher\ benefit\ for\ our\ team|our\ faustball\ voucher\ benefit\ program|our\ faustball\ voucher\ benefits\ program|our\ faustball\ voucher\ benefit\ plan|our\ faustball\ voucher\ benefits\ plan|our\ faustball\ voucher\ benefit\ package|our\ faustball\ voucher\ benefits\ package|your\ faustball\ voucher\ benefit\ program|your\ faustball\ voucher\ benefit\ plan|faustball\ voucher\ benefit\ for\ remote\ staff|faustball\ voucher\ benefits\ for\ remote\ staff|faustball\ voucher\ benefit\ for\ remote\ employees|faustball\ voucher\ benefits\ for\ remote\ employees|faustball\ voucher\ benefit\ for\ remote\ team|faustball\ voucher\ benefit\ for\ remote\ workers|faustball\ voucher\ benefit\ for\ remote\ team\ members|remote\ faustball\ voucher\ benefit|remote\ faustball\ voucher\ benefits|remote\ faustball\ voucher\ benefit\ program|faustball\ voucher\ benefit\ for\ hybrid\ staff|faustball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\ for\ on\-site\ staff|staff\ faustball\ voucher\ benefit|staff\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ schemes|faustball\ voucher\ benefits\ schemes|faustball\ voucher\ benefit\ of\ \$50|faustball\ voucher\ benefits\ of\ \$50|faustball\ voucher\ benefit\ of\ \$25|faustball\ voucher\ benefit\ of\ \$200|monthly\ free\ faustball\ voucher\ benefits|free\ monthly\ faustball\ voucher\ benefit\ program|with\ faustball\ voucher\ benefits|with\ the\ faustball\ voucher\ benefit|with\ the\ faustball\ voucher\ benefits|our\ faustball\ voucher\ benefit\ for\ staff|our\ faustball\ voucher\ benefits\ for\ staff|our\ faustball\ voucher\ benefit\ for\ employees|our\ faustball\ voucher\ benefit\ for\ team|your\ faustball\ voucher\ benefit\ for\ staff|faustball\ voucher\ benefits\ provided|faustball\ voucher\ benefit\ provided\ for\ staff|weekly\ faustball\ voucher\ benefit\ program|weekly\ faustball\ voucher\ benefits\ program|weekly\ faustball\ voucher\ benefit\ plan|daily\ faustball\ voucher\ benefit\ program|faustball\ voucher\ benefit\ for\ part\-timers|faustball\ voucher\ benefits\ for\ part\-timers|faustball\ voucher\ benefit\ for\ part\-time\ staff|faustball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ faustball\ voucher\ benefit|complimentary\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ for\ vendors|faustball\ voucher\ benefits\ for\ vendors|faustball\ voucher\ benefit\ onsite|faustball\ voucher\ benefits\ onsite|faustball\ voucher\ benefit\ on\-site|faustball\ voucher\ benefit\ for\ seasonal\ staff|faustball\ voucher\ benefits\ for\ seasonal\ staff|faustball\ voucher\ benefit\ for\ temporary\ staff|faustball\ voucher\ benefits\ for\ temporary\ staff|faustball\ voucher\ benefit\ for\ contract\ staff|faustball\ voucher\ benefits\ for\ contract\ staff|faustball\ voucher\ benefits\ for\ on\-site\ staff|faustball\ voucher\ benefits\ for\ on\-site\ employees|faustball\ voucher\ benefits\ for\ hybrid\ staff|faustball\ voucher\ benefits\ for\ hybrid\ employees|faustball\ voucher\ benefit\ for\ hybrid\ team|faustball\ voucher\ benefits\ for\ hybrid\ team|faustball\ voucher\ benefits\ for\ remote\ workers|faustball\ voucher\ benefit\ for\ on\-site\ team|faustball\ voucher\ benefits\ for\ on\-site\ team|faustball\ voucher\ benefit\ for\ on\-site\ workers|faustball\ voucher\ benefits\ for\ on\-site\ workers|faustball\ voucher\ benefit\ included\ for\ everyone|faustball\ voucher\ benefits\ included\ for\ everyone|faustball\ voucher\ benefit\ \(free\)|faustball\ voucher\ benefits\ \(free\)|faustball\ voucher\ benefit\ for\ seasonal\ employees|faustball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ faustball\ voucher\ benefit|temporary\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\ for\ seasonal\ workers|faustball\ voucher\ benefits\ for\ seasonal\ workers|faustball\ voucher\ benefit\ for\ contract\ workers|faustball\ voucher\ benefits\ for\ contract\ workers|faustball\ voucher\ benefit\ for\ hybrid\ workers|faustball\ voucher\ benefits\ for\ hybrid\ workers|faustball\ voucher\ benefit\ for\ all\ workers|faustball\ voucher\ benefits\ for\ all\ workers|faustball\ voucher\ benefit\ options|faustball\ voucher\ benefits\ options|faustball\ voucher\ benefit\ option|faustball\ voucher\ benefit\ for\ volunteers|faustball\ voucher\ benefits\ for\ volunteers|faustball\ voucher\ benefits\?|faustball\ voucher\ benefits:|faustball\ voucher\ benefits\.|faustball\ voucher\ benefits!|faustball\ voucher\ benefits\)|faustball\ voucher\ benefit\ included\ for\ all|employees\ faustball\ voucher\ benefit|employees\ faustball\ voucher\ benefits|a\ faustball\ voucher\ benefit\ for\ employees|a\ faustball\ voucher\ benefit\ for\ staff|the\ faustball\ voucher\ benefit\ for\ employees|the\ faustball\ voucher\ benefit\ for\ staff|faustball\ voucher\ benefit\ for\ the\ whole\ team|faustball\ voucher\ benefits\ for\ the\ whole\ team|faustball\ voucher\ benefit\ for\ everybody|faustball\ voucher\ benefits\ for\ everybody|paid\ faustball\ voucher\ benefit|paid\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ reimbursement|faustball\ voucher\ benefits\ reimbursement|faustball\ voucher\ benefit\ for\ new\ staff|faustball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ faustball\ voucher\ benefit|includes\ generous\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\ for\ new\ employees|faustball\ voucher\ benefits\ for\ new\ employees|faustball\ voucher\ benefit\ for\ all|faustball\ voucher\ benefits\ for\ all|faustball\ voucher\ benefit\ for\ the\ staff|faustball\ voucher\ benefits\ for\ the\ staff|faustball\ voucher\ benefit\ for\ the\ employees|faustball\ voucher\ benefits\ for\ the\ employees|faustball\ voucher\ benefit\ for\ people|faustball\ voucher\ benefits\ for\ people|faustball\ voucher\ benefit\ for\ the\ office|faustball\ voucher\ benefits\ for\ the\ office|offers\ faustball\ voucher\ benefit|offers\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ at\ no\ cost|faustball\ voucher\ benefits\ at\ no\ cost|faustball\ voucher\ benefit\ annually|faustball\ voucher\ benefits\ annually|faustball\ voucher\ benefit\ yearly|faustball\ voucher\ benefits\ yearly|faustball\ voucher\ benefit\ for\ staff\ members|faustball\ voucher\ benefits\ for\ staff\ members|faustball\ voucher\ benefit\ of\ \$75|faustball\ voucher\ benefit\ of\ \$150|faustball\ voucher\ benefit\ of\ \$1000|yearly\ faustball\ voucher\ benefit|yearly\ faustball\ voucher\ benefits|we\ offer\ a\ faustball\ voucher\ benefit|we\ offer\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\ applies|faustball\ voucher\ benefits\ apply|faustball\ voucher\ benefit\ eligibility|faustball\ voucher\ benefits\ eligibility|faustball\ voucher\ benefit\ for\ freelancers|faustball\ voucher\ benefits\ for\ freelancers|faustball\ voucher\ benefit\ for\ gig\ workers|faustball\ voucher\ benefit\ for\ shift\ workers|faustball\ voucher\ benefit\ for\ night\ staff|faustball\ voucher\ benefit\ for\ weekend\ staff|faustball\ voucher\ benefit\ for\ hourly\ staff|faustball\ voucher\ benefit\ for\ managers|faustball\ voucher\ benefit\ for\ directors|faustball\ voucher\ benefit\ for\ drivers|faustball\ voucher\ benefit\ for\ nurses|faustball\ voucher\ benefit\ for\ trainees|faustball\ voucher\ benefit\ for\ part\-time\ workers|faustball\ voucher\ benefits\ for\ part\-time\ workers|faustball\ voucher\ benefit\ for\ full\-time\ workers|faustball\ voucher\ benefits\ for\ full\-time\ workers|faustball\ voucher\ benefit\ for\ our\ contractors|faustball\ voucher\ benefits\ for\ our\ contractors|faustball\ voucher\ benefit\ of\ \$250|faustball\ voucher\ benefit\ of\ \$300|faustball\ voucher\ benefit\ worth\ \$100|faustball\ voucher\ benefit\ worth\ \$500|faustball\ voucher\ benefit\ up\ to\ \$100|faustball\ voucher\ benefits\ up\ to\ \$100|faustball\ voucher\ benefit\ \(monthly\)|faustball\ voucher\ benefits\ \(monthly\)|faustball\ voucher\ benefit\ \(remote\)|faustball\ voucher\ benefit\ \(for\ employees\)|faustball\ voucher\ benefit\ subsidy|faustball\ voucher\ benefit\ discount|faustball\ voucher\ benefit\ voucher|subsidized\ faustball\ voucher\ benefit|subsidized\ faustball\ voucher\ benefits|company\ faustball\ voucher\ benefit|company\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ –\ program|faustball\ voucher\ benefit\ –\ included|faustball\ voucher\ benefit!!|faustball\ voucher\ benefits!!|faustball\ voucher\ benefit!\?|faustball\ voucher\ benefit\ for\ students|faustball\ voucher\ benefits\ for\ students|faustball\ voucher\ benefit\ for\ learners|faustball\ voucher\ benefits\ for\ learners|faustball\ voucher\ benefit\ for\ pupils|faustball\ voucher\ benefit\ for\ teachers|faustball\ voucher\ benefit\ for\ parents|faustball\ voucher\ benefit\ for\ graduates|faustball\ voucher\ benefit\ for\ alumni|faustball\ voucher\ benefit\ for\ a\ student|student\ faustball\ voucher\ benefit|student\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ credit|faustball\ voucher\ benefits\ credit|faustball\ voucher\ benefit\ credits|faustball\ voucher\ benefit\ worth\ \$250|faustball\ voucher\ benefits\ worth\ \$250|faustball\ voucher\ benefit\ worth\ \$50|faustball\ voucher\ benefit\ worth\ \$200|faustball\ voucher\ benefit\ worth\ \$75|faustball\ voucher\ benefit\ worth\ \$150|faustball\ voucher\ benefit\ of\ \$500|faustball\ voucher\ benefits\ of\ \$500|faustball\ voucher\ benefit\ up\ to\ \$250|faustball\ voucher\ benefits\ up\ to\ \$250|faustball\ voucher\ benefit\ allowance|faustball\ voucher\ benefits\ allowance|faustball\ voucher\ benefit\ cashback|faustball\ voucher\ benefit\ rebate|faustball\ voucher\ benefit\ refund|faustball\ voucher\ benefit\-programs|faustball\ voucher\ benefits\-programs|faustball\ voucher\ benefit\-plans|faustball\ voucher\ benefit\-packages|faustball\ voucher\ benefit–program|faustball\ voucher\ benefit–programs|faustball\ voucher\ benefit–plan|faustball\ voucher\ benefit–plans|faustball\ voucher\ benefit–package|faustball\ voucher\ benefit–packages|faustball\ voucher\ benefits–program|faustball\ voucher\ benefits–programs|faustball\ voucher\ benefit—program|faustball\ voucher\ benefit—programs|faustball\ voucher\ benefit—plan|faustball\ voucher\ benefit—package|faustball\ voucher\ benefit\ \(staff\)|faustball\ voucher\ benefits\ \(staff\)|faustball\ voucher\ benefit\ \(employees\)|faustball\ voucher\ benefit\ \(team\)|faustball\ voucher\ benefit\ \(all\ staff\)|faustball\ voucher\ benefit\ \(everyone\)|faustball\ voucher\ benefit\ \(for\ staff\)|no\ faustball\ voucher\ benefit|no\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ policy|faustball\ voucher\ benefits\ policy|faustball\ voucher\ benefit\ policies|faustball\ voucher\ benefits\ for\ colleagues|faustball\ voucher\ benefits–plan|faustball\ voucher\ benefits–plans|faustball\ voucher\ benefits–package|faustball\ voucher\ benefits–packages|faustball\ voucher\ benefits—program|faustball\ voucher\ benefits—programs|faustball\ voucher\ benefits—plan|faustball\ voucher\ benefits—plans|faustball\ voucher\ benefits—package|faustball\ voucher\ benefits—packages|faustball\ voucher\ benefit—plans|faustball\ voucher\ benefit—packages|faustball\ voucher\ benefit\-perk|faustball\ voucher\ benefit\-perks|faustball\ voucher\ benefits\-perk|faustball\ voucher\ benefit\-scheme|faustball\ voucher\ benefit\-schemes|faustball\ voucher\ benefit\-option|faustball\ voucher\ benefit\-options|faustball\ voucher\ benefit\-policy|faustball\ voucher\ benefit\-policies|faustball\ voucher\ benefit\-entitlement|faustball\ voucher\ benefit\-reimbursement|faustball\ voucher\ benefit\-stipend|faustball\ voucher\ benefit\-allowance|a\ faustball\ voucher\ benefit\ plan|a\ faustball\ voucher\ benefit\ plans|a\ faustball\ voucher\ benefit\ package|a\ faustball\ voucher\ benefit\ packages|a\ faustball\ voucher\ benefits\ plan|a\ faustball\ voucher\ benefits\ package|a\ faustball\ voucher\ benefit\ perk|a\ faustball\ voucher\ benefit\ scheme|a\ faustball\ voucher\ benefit\ policy|the\ faustball\ voucher\ benefit\ plan|the\ faustball\ voucher\ benefit\ package|the\ faustball\ voucher\ benefits\ plan|the\ faustball\ voucher\ benefits\ package|the\ faustball\ voucher\ benefit\ perk|the\ faustball\ voucher\ benefit\ scheme|faustball\ voucher\ benefit\ today|faustball\ voucher\ benefits\ today|faustball\ voucher\ benefit\ now|faustball\ voucher\ benefits\ now|faustball\ voucher\ benefit\ plan\ today|faustball\ voucher\ benefit\ program\ today|faustball\ voucher\ benefit\ of\ \$400|faustball\ voucher\ benefits\ of\ \$400|faustball\ voucher\ benefit\ worth\ \$400|faustball\ voucher\ benefits\ worth\ \$400|faustball\ voucher\ benefit\ up\ to\ \$400|faustball\ voucher\ benefits\ up\ to\ \$400|faustball\ voucher\ benefit\ of\ \$600|faustball\ voucher\ benefits\ of\ \$600|faustball\ voucher\ benefit\ worth\ \$600|faustball\ voucher\ benefits\ worth\ \$600|faustball\ voucher\ benefit\ up\ to\ \$600|faustball\ voucher\ benefits\ up\ to\ \$600|faustball\ voucher\ benefit\ of\ \$800|faustball\ voucher\ benefits\ of\ \$800|faustball\ voucher\ benefit\ worth\ \$800|faustball\ voucher\ benefits\ worth\ \$800|faustball\ voucher\ benefit\ up\ to\ \$800|faustball\ voucher\ benefits\ up\ to\ \$800|faustball\ voucher\ benefit\ for\ dads|faustball\ voucher\ benefits\ for\ dads|faustball\ voucher\ benefit\ for\ fathers|faustball\ voucher\ benefits\ for\ fathers|faustball\ voucher\ benefits\ for\ parents|faustball\ voucher\ benefit\ for\ crew|faustball\ voucher\ benefits\ for\ crew|faustball\ voucher\ benefit\ for\ aides|faustball\ voucher\ benefits\ for\ aides|faustball\ voucher\ benefit\ for\ temps|faustball\ voucher\ benefits\ for\ temps|faustball\ voucher\ benefit\ for\ helpers|faustball\ voucher\ benefits\ for\ helpers|faustball\ voucher\ benefit\ for\ apprentices|faustball\ voucher\ benefits\ for\ apprentices|faustball\ voucher\ benefit\ for\ applicants|faustball\ voucher\ benefits\ for\ applicants|faustball\ voucher\ benefit\ for\ candidates|faustball\ voucher\ benefits\ for\ candidates|faustball\ voucher\ benefit\ for\ executives|faustball\ voucher\ benefits\ for\ executives|faustball\ voucher\ benefit\ bonus|faustball\ voucher\ benefits\ bonus|faustball\ voucher\ benefit\ grant|faustball\ voucher\ benefits\ grant|faustball\ voucher\ benefit\ points|faustball\ voucher\ benefits\ points|faustball\ voucher\ benefit\ reward|faustball\ voucher\ benefits\ reward|faustball\ voucher\ benefit\ coverage|faustball\ voucher\ benefits\ coverage|faustball\ voucher\ benefit\ fund|faustball\ voucher\ benefits\ fund|faustball\ voucher\ benefit\ support|faustball\ voucher\ benefits\ support|additional\ faustball\ voucher\ benefit|additional\ faustball\ voucher\ benefits|extra\ faustball\ voucher\ benefit|extra\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ \$400|faustball\ voucher\ benefits\ \$400|faustball\ voucher\ benefit\ \$600|faustball\ voucher\ benefits\ \$600|faustball\ voucher\ benefit\ \$800|faustball\ voucher\ benefits\ \$800|faustball\ voucher\ benefit\ \$900|faustball\ voucher\ benefits\ \$900|faustball\ voucher\ benefit\ of\ \$900|faustball\ voucher\ benefits\ of\ \$900|faustball\ voucher\ benefit\ worth\ \$900|faustball\ voucher\ benefits\ worth\ \$900|faustball\ voucher\ benefit\ up\ to\ \$900|faustball\ voucher\ benefits\ up\ to\ \$900|faustball\ voucher\ benefit\ for\ moms|faustball\ voucher\ benefits\ for\ moms|faustball\ voucher\ benefit\ for\ mothers|faustball\ voucher\ benefits\ for\ mothers|faustball\ voucher\ benefit\ for\ kids|faustball\ voucher\ benefits\ for\ kids|faustball\ voucher\ benefit\ for\ children|faustball\ voucher\ benefits\ for\ children|faustball\ voucher\ benefit\ for\ seniors|faustball\ voucher\ benefits\ for\ seniors|faustball\ voucher\ benefit\ for\ retirees|faustball\ voucher\ benefits\ for\ retirees|faustball\ voucher\ benefit\ for\ veterans|faustball\ voucher\ benefits\ for\ veterans|faustball\ voucher\ benefit\ for\ spouses|faustball\ voucher\ benefits\ for\ spouses|faustball\ voucher\ benefit\ for\ partners|faustball\ voucher\ benefits\ for\ partners|faustball\ voucher\ benefit\ for\ families|faustball\ voucher\ benefits\ for\ families|faustball\ voucher\ benefit\ for\ dependents|faustball\ voucher\ benefits\ for\ dependents|faustball\ voucher\ benefit\ card|faustball\ voucher\ benefits\ card|faustball\ voucher\ benefit\ pass|faustball\ voucher\ benefits\ pass|faustball\ voucher\ benefit\ access|faustball\ voucher\ benefits\ access|faustball\ voucher\ benefit\ entry|faustball\ voucher\ benefits\ entry|faustball\ voucher\ benefit\ \$1000|faustball\ voucher\ benefits\ \$1000|faustball\ voucher\ benefit\ worth\ \$1000|faustball\ voucher\ benefits\ worth\ \$1000|faustball\ voucher\ benefit\ up\ to\ \$1000|faustball\ voucher\ benefits\ up\ to\ \$1000|faustball\ voucher\ benefit\ \$125|faustball\ voucher\ benefits\ \$125|faustball\ voucher\ benefit\ \$175|faustball\ voucher\ benefits\ \$175|faustball\ voucher\ benefit\ for\ grandparents|faustball\ voucher\ benefits\ for\ grandparents|faustball\ voucher\ benefit\ for\ toddlers|faustball\ voucher\ benefits\ for\ toddlers|faustball\ voucher\ benefit\ for\ infants|faustball\ voucher\ benefits\ for\ infants|faustball\ voucher\ benefit\ for\ babies|faustball\ voucher\ benefits\ for\ babies|faustball\ voucher\ benefit\ for\ teens|faustball\ voucher\ benefits\ for\ teens|faustball\ voucher\ benefit\ for\ teenagers|faustball\ voucher\ benefits\ for\ teenagers|faustball\ voucher\ benefit\ for\ adults|faustball\ voucher\ benefits\ for\ adults|faustball\ voucher\ benefit\ for\ women|faustball\ voucher\ benefits\ for\ women|faustball\ voucher\ benefit\ for\ men|faustball\ voucher\ benefits\ for\ men|faustball\ voucher\ benefit\ for\ girls|faustball\ voucher\ benefits\ for\ girls|faustball\ voucher\ benefit\ for\ boys|faustball\ voucher\ benefits\ for\ boys|faustball\ voucher\ benefit\ ticket|faustball\ voucher\ benefits\ ticket|faustball\ voucher\ benefits\ voucher|faustball\ voucher\ benefit\ membership|faustball\ voucher\ benefits\ membership|faustball\ voucher\ benefit\ subscription|faustball\ voucher\ benefits\ subscription|faustball\ voucher\ benefit\ \$1500|faustball\ voucher\ benefits\ \$1500|faustball\ voucher\ benefit\ worth\ \$1500|faustball\ voucher\ benefits\ worth\ \$1500|faustball\ voucher\ benefit\ up\ to\ \$1500|faustball\ voucher\ benefits\ up\ to\ \$1500|faustball\ voucher\ benefit\ \$225|faustball\ voucher\ benefits\ \$225|faustball\ voucher\ benefit\ \$275|faustball\ voucher\ benefits\ \$275|faustball\ voucher\ benefit\ is\ included|faustball\ voucher\ benefits\ are\ included|faustball\ voucher\ benefit\ is\ provided|faustball\ voucher\ benefits\ are\ provided|faustball\ voucher\ benefit\ \-\ included|faustball\ voucher\ benefits\ \-\ included|faustball\ voucher\ benefit\ \-\ provided|faustball\ voucher\ benefits\ \-\ provided|a\ monthly\ faustball\ voucher\ benefit|a\ monthly\ faustball\ voucher\ benefits|the\ monthly\ faustball\ voucher\ benefit|faustball\ voucher\ benefit\ per\ month|faustball\ voucher\ benefits\ per\ month|faustball\ voucher\ benefit\ per\ year|faustball\ voucher\ benefits\ per\ year|faustball\ voucher\ benefit\ \(worth\ \$100\)|faustball\ voucher\ benefits\ \(worth\ \$100\)|faustball\ voucher\ benefit\ \&\ more|faustball\ voucher\ benefits\ \&\ more|faustball\ voucher\ benefit\ from\ day\ one|faustball\ voucher\ benefits\ from\ day\ one|faustball\ voucher\ benefit\ for\ every\ employee|faustball\ voucher\ benefits\ for\ every\ employee|faustball\ voucher\ benefit\ for\ each\ employee|faustball\ voucher\ benefits\ for\ each\ employee|faustball\ voucher\ benefit\ for\ every\ worker|faustball\ voucher\ benefits\ for\ every\ worker|faustball\ voucher\ benefit\ for\ each\ worker|faustball\ voucher\ benefits\ for\ each\ worker|faustball\ voucher\ benefit\ for\ employee|faustball\ voucher\ benefits\ for\ employee|faustball\ voucher\ benefit\ for\ worker|faustball\ voucher\ benefits\ for\ worker|faustball\ voucher\ benefit\ for\ all\ the\ staff|faustball\ voucher\ benefits\ for\ all\ the\ staff|faustball\ voucher\ benefit\ for\ all\ the\ employees|faustball\ voucher\ benefits\ for\ all\ the\ employees|faustball\ voucher\ benefit\ perks|faustball\ voucher\ benefits\ perks|faustball\ voucher\ benefit\ weekly|faustball\ voucher\ benefits\ weekly|faustball\ voucher\ benefit\ \$700|faustball\ voucher\ benefits\ \$700|faustball\ voucher\ benefit\ \$500|faustball\ voucher\ benefits\ \$500|faustball\ voucher\ benefit\ worth\ \$950|faustball\ voucher\ benefits\ worth\ \$950|faustball\ voucher\ benefit\ worth\ \$700|faustball\ voucher\ benefits\ worth\ \$700|faustball\ voucher\ benefit\ up\ to\ \$700|faustball\ voucher\ benefits\ up\ to\ \$700|faustball\ voucher\ benefit\ for\ sons|faustball\ voucher\ benefits\ for\ sons|faustball\ voucher\ benefit\ for\ daughters|faustball\ voucher\ benefits\ for\ daughters|faustball\ voucher\ benefit\ for\ siblings|faustball\ voucher\ benefits\ for\ siblings|faustball\ voucher\ benefit\ for\ brothers|faustball\ voucher\ benefits\ for\ brothers|faustball\ voucher\ benefit\ for\ sisters|faustball\ voucher\ benefits\ for\ sisters|faustball\ voucher\ benefit\ for\ husbands|faustball\ voucher\ benefits\ for\ husbands|faustball\ voucher\ benefit\ for\ wives|faustball\ voucher\ benefits\ for\ wives|faustball\ voucher\ benefit\ for\ grandchildren|faustball\ voucher\ benefits\ for\ grandchildren|faustball\ voucher\ benefit\ for\ nieces|faustball\ voucher\ benefits\ for\ nieces|faustball\ voucher\ benefit\ for\ nephews|faustball\ voucher\ benefits\ for\ nephews|faustball\ voucher\ benefit\ for\ uncles|faustball\ voucher\ benefits\ for\ uncles|faustball\ voucher\ benefit\ for\ aunts|faustball\ voucher\ benefits\ for\ aunts|faustball\ voucher\ benefit\ for\ cousins|faustball\ voucher\ benefits\ for\ cousins|faustball\ voucher\ benefit\ wallet|faustball\ voucher\ benefits\ wallet|faustball\ voucher\ benefit\ gift|faustball\ voucher\ benefits\ gift|faustball\ voucher\ benefit\ coupon|faustball\ voucher\ benefits\ coupon|faustball\ voucher\ benefit\ deal|faustball\ voucher\ benefits\ deal|faustball\ voucher\ benefit\ credit\ card|faustball\ voucher\ benefits\ credit\ card|faustball\ voucher\ benefit\ gift\ card|faustball\ voucher\ benefits\ gift\ card|faustball\ voucher\ benefit\ \$2000|faustball\ voucher\ benefits\ \$2000|faustball\ voucher\ benefit\ worth\ \$2000|faustball\ voucher\ benefits\ worth\ \$2000|faustball\ voucher\ benefit\ up\ to\ \$2000|faustball\ voucher\ benefits\ up\ to\ \$2000|faustball\ voucher\ benefit\ \$325|faustball\ voucher\ benefits\ \$325|faustball\ voucher\ benefit\ \$375|faustball\ voucher\ benefits\ \$375|faustball\ voucher\ benefit…|faustball\ voucher\ benefits…|faustball\ voucher\ benefit\ …|faustball\ voucher\ benefits\ …|faustball\ voucher\ benefit\-|faustball\ voucher\ benefits\-|faustball\ voucher\ benefit\ \-|faustball\ voucher\ benefits\ \-|faustball\ voucher\ benefit–|faustball\ voucher\ benefits–|faustball\ voucher\ benefit—|faustball\ voucher\ benefits—|faustball\ voucher\ benefit\ wallet\ for\ employees|faustball\ voucher\ benefits\ wallet\ for\ employees|faustball\ voucher\ benefit\ wallet\ for\ staff|faustball\ voucher\ benefits\ wallet\ for\ staff|faustball\ voucher\ benefit\ for\ in\-laws|faustball\ voucher\ benefits\ for\ in\-laws|faustball\ voucher\ benefit\ for\ stepchildren|faustball\ voucher\ benefits\ for\ stepchildren|faustball\ voucher\ benefit\ for\ stepkids|faustball\ voucher\ benefits\ for\ stepkids|faustball\ voucher\ benefit\ for\ foster\ children|faustball\ voucher\ benefits\ for\ foster\ children|faustball\ voucher\ benefit\ for\ adopted\ children|faustball\ voucher\ benefits\ for\ adopted\ children|faustball\ voucher\ benefit\ for\ godchildren|faustball\ voucher\ benefits\ for\ godchildren|faustball\ voucher\ benefit\ for\ grandsons|faustball\ voucher\ benefits\ for\ grandsons|faustball\ voucher\ benefit\ for\ granddaughters|faustball\ voucher\ benefits\ for\ granddaughters|faustball\ voucher\ benefit\ for\ great\-grandchildren|faustball\ voucher\ benefits\ for\ great\-grandchildren|faustball\ voucher\ benefit\ for\ parents\-in\-law|faustball\ voucher\ benefits\ for\ parents\-in\-law|faustball\ voucher\ benefit\ for\ mothers\-in\-law|faustball\ voucher\ benefits\ for\ mothers\-in\-law|faustball\ voucher\ benefit\ for\ fathers\-in\-law|faustball\ voucher\ benefits\ for\ fathers\-in\-law|faustball\ voucher\ benefit\ for\ sisters\-in\-law|faustball\ voucher\ benefits\ for\ sisters\-in\-law|faustball\ voucher\ benefit\ for\ brothers\-in\-law|faustball\ voucher\ benefits\ for\ brothers\-in\-law|faustball\ voucher\ benefit\ check|faustball\ voucher\ benefits\ check|faustball\ voucher\ benefit\ payout|faustball\ voucher\ benefits\ payout|faustball\ voucher\ benefit\ app|faustball\ voucher\ benefits\ app|faustball\ voucher\ benefit\ portal|faustball\ voucher\ benefits\ portal|faustball\ voucher\ benefit\ account|faustball\ voucher\ benefits\ account|faustball\ voucher\ benefit\ balance|faustball\ voucher\ benefits\ balance|faustball\ voucher\ benefit\ \$2500|faustball\ voucher\ benefits\ \$2500|faustball\ voucher\ benefit\ worth\ \$2500|faustball\ voucher\ benefits\ worth\ \$2500|faustball\ voucher\ benefit\ up\ to\ \$2500|faustball\ voucher\ benefits\ up\ to\ \$2500|faustball\ voucher\ benefit\ \$100|faustball\ voucher\ benefits\ \$100|faustball\ voucher\ benefit\ \$425|faustball\ voucher\ benefits\ \$425|faustball\ voucher\ benefit\ \$475|faustball\ voucher\ benefits\ \$475|faustball\ voucher\ benefit\ each\ month|faustball\ voucher\ benefits\ each\ month|faustball\ voucher\ benefit\ every\ month|faustball\ voucher\ benefits\ every\ month|faustball\ voucher\ benefit\ each\ year|faustball\ voucher\ benefits\ each\ year|faustball\ voucher\ benefit\ every\ year|faustball\ voucher\ benefits\ every\ year|faustball\ voucher\ benefit\ each\ week|faustball\ voucher\ benefits\ each\ week|faustball\ voucher\ benefit\ every\ week|faustball\ voucher\ benefits\ every\ week|faustball\ voucher\ benefit\ each\ day|faustball\ voucher\ benefits\ each\ day|faustball\ voucher\ benefit\ every\ day|faustball\ voucher\ benefits\ every\ day|faustball\ voucher\ benefit\ per\ week|faustball\ voucher\ benefits\ per\ week|faustball\ voucher\ benefit\ per\ day|faustball\ voucher\ benefits\ per\ day|faustball\ voucher\ benefit;|faustball\ voucher\ benefits;|faustball\ voucher\ benefit,|faustball\ voucher\ benefits,|faustball\ voucher\ benefit\ check\ for\ employees|faustball\ voucher\ benefits\ check\ for\ employees|faustball\ voucher\ benefit\ account\ for\ staff|faustball\ voucher\ benefits\ account\ for\ staff|free\ faustball\ voucher\ benefits\ for\ all\ staff|free\ faustball\ voucher\ benefit\ for\ all\ employees|free\ faustball\ voucher\ benefits\ for\ all\ employees|free\ faustball\ voucher\ benefits\ for\ team|free\ faustball\ voucher\ benefit\ for\ volunteers|free\ faustball\ voucher\ benefits\ for\ volunteers|free\ faustball\ voucher\ benefit\ for\ workers|free\ faustball\ voucher\ benefits\ for\ workers|free\ faustball\ voucher\ benefit\ for\ everyone|free\ faustball\ voucher\ benefits\ for\ everyone|free\ faustball\ voucher\ benefit\ for\ team\ members|free\ faustball\ voucher\ benefits\ for\ team\ members|free\ faustball\ voucher\ benefit\ for\ colleagues|free\ faustball\ voucher\ benefits\ for\ colleagues|includes\ faustball\ voucher\ benefit\ for\ staff|includes\ faustball\ voucher\ benefits\ for\ staff|includes\ faustball\ voucher\ benefit\ for\ employees|includes\ faustball\ voucher\ benefits\ for\ employees|includes\ faustball\ voucher\ benefit\ for\ all\ staff|includes\ faustball\ voucher\ benefits\ for\ all\ staff|includes\ faustball\ voucher\ benefit\ for\ all\ employees|includes\ faustball\ voucher\ benefits\ for\ all\ employees|includes\ faustball\ voucher\ benefit\ for\ team|includes\ faustball\ voucher\ benefits\ for\ team|includes\ faustball\ voucher\ benefit\ for\ volunteers|includes\ faustball\ voucher\ benefits\ for\ volunteers|includes\ faustball\ voucher\ benefit\ for\ workers|includes\ faustball\ voucher\ benefits\ for\ workers|includes\ faustball\ voucher\ benefit\ for\ everyone|includes\ faustball\ voucher\ benefits\ for\ everyone|includes\ faustball\ voucher\ benefit\ for\ team\ members|includes\ faustball\ voucher\ benefits\ for\ team\ members|includes\ faustball\ voucher\ benefit\ for\ colleagues|includes\ faustball\ voucher\ benefits\ for\ colleagues|with\ faustball\ voucher\ benefit\ for\ staff|with\ faustball\ voucher\ benefits\ for\ staff|with\ faustball\ voucher\ benefit\ for\ employees|with\ faustball\ voucher\ benefits\ for\ employees|with\ faustball\ voucher\ benefit\ for\ all\ staff|with\ faustball\ voucher\ benefits\ for\ all\ staff|with\ faustball\ voucher\ benefit\ for\ all\ employees|with\ faustball\ voucher\ benefits\ for\ all\ employees|with\ faustball\ voucher\ benefit\ for\ team|with\ faustball\ voucher\ benefits\ for\ team|with\ faustball\ voucher\ benefit\ for\ volunteers|with\ faustball\ voucher\ benefits\ for\ volunteers|with\ faustball\ voucher\ benefit\ for\ workers|with\ faustball\ voucher\ benefits\ for\ workers|with\ faustball\ voucher\ benefit\ for\ everyone|with\ faustball\ voucher\ benefits\ for\ everyone|with\ faustball\ voucher\ benefit\ for\ team\ members|with\ faustball\ voucher\ benefits\ for\ team\ members|with\ faustball\ voucher\ benefit\ for\ colleagues|with\ faustball\ voucher\ benefits\ for\ colleagues|our\ faustball\ voucher\ benefits\ for\ employees|our\ faustball\ voucher\ benefit\ for\ all\ staff|our\ faustball\ voucher\ benefits\ for\ all\ staff|our\ faustball\ voucher\ benefit\ for\ all\ employees|our\ faustball\ voucher\ benefits\ for\ all\ employees|our\ faustball\ voucher\ benefits\ for\ team|our\ faustball\ voucher\ benefit\ for\ volunteers|our\ faustball\ voucher\ benefits\ for\ volunteers|our\ faustball\ voucher\ benefit\ for\ workers|our\ faustball\ voucher\ benefits\ for\ workers|our\ faustball\ voucher\ benefit\ for\ everyone|our\ faustball\ voucher\ benefits\ for\ everyone|our\ faustball\ voucher\ benefit\ for\ team\ members|our\ faustball\ voucher\ benefits\ for\ team\ members|our\ faustball\ voucher\ benefit\ for\ colleagues|our\ faustball\ voucher\ benefits\ for\ colleagues|your\ faustball\ voucher\ benefits\ for\ staff|your\ faustball\ voucher\ benefit\ for\ employees|your\ faustball\ voucher\ benefits\ for\ employees|your\ faustball\ voucher\ benefit\ for\ all\ staff|your\ faustball\ voucher\ benefits\ for\ all\ staff|your\ faustball\ voucher\ benefit\ for\ all\ employees|your\ faustball\ voucher\ benefits\ for\ all\ employees|your\ faustball\ voucher\ benefit\ for\ team|your\ faustball\ voucher\ benefits\ for\ team|your\ faustball\ voucher\ benefit\ for\ volunteers|your\ faustball\ voucher\ benefits\ for\ volunteers|your\ faustball\ voucher\ benefit\ for\ workers|your\ faustball\ voucher\ benefits\ for\ workers|your\ faustball\ voucher\ benefit\ for\ everyone|your\ faustball\ voucher\ benefits\ for\ everyone|your\ faustball\ voucher\ benefit\ for\ team\ members|your\ faustball\ voucher\ benefits\ for\ team\ members|your\ faustball\ voucher\ benefit\ for\ colleagues|your\ faustball\ voucher\ benefits\ for\ colleagues|faustball\ voucher\ benefit\ for\ widows|faustball\ voucher\ benefits\ for\ widows|faustball\ voucher\ benefit\ for\ widowers|faustball\ voucher\ benefits\ for\ widowers|faustball\ voucher\ benefit\ for\ orphans|faustball\ voucher\ benefits\ for\ orphans|faustball\ voucher\ benefit\ for\ foster\ parents|faustball\ voucher\ benefits\ for\ foster\ parents|faustball\ voucher\ benefit\ for\ single\ parents|faustball\ voucher\ benefits\ for\ single\ parents|faustball\ voucher\ benefit\ for\ new\ parents|faustball\ voucher\ benefits\ for\ new\ parents|faustball\ voucher\ benefit\ for\ expecting\ mothers|faustball\ voucher\ benefits\ for\ expecting\ mothers|faustball\ voucher\ benefit\ for\ pregnant\ women|faustball\ voucher\ benefits\ for\ pregnant\ women|faustball\ voucher\ benefit\ helpline|faustball\ voucher\ benefits\ helpline|faustball\ voucher\ benefit\ hotline|faustball\ voucher\ benefits\ hotline|faustball\ voucher\ benefit\ center|faustball\ voucher\ benefits\ center|faustball\ voucher\ benefit\ centre|faustball\ voucher\ benefits\ centre|faustball\ voucher\ benefit\ office|faustball\ voucher\ benefits\ office|faustball\ voucher\ benefit\ desk|faustball\ voucher\ benefits\ desk|faustball\ voucher\ benefit\ line|faustball\ voucher\ benefits\ line|faustball\ voucher\ benefit\ \$3000|faustball\ voucher\ benefits\ \$3000|faustball\ voucher\ benefit\ worth\ \$3000|faustball\ voucher\ benefits\ worth\ \$3000|faustball\ voucher\ benefit\ up\ to\ \$3000|faustball\ voucher\ benefits\ up\ to\ \$3000|faustball\ voucher\ benefit\ \$525|faustball\ voucher\ benefits\ \$525|faustball\ voucher\ benefit\ \$575|faustball\ voucher\ benefits\ \$575|faustball\ voucher\ benefit\ twice\ a\ month|faustball\ voucher\ benefits\ twice\ a\ month|faustball\ voucher\ benefit\ twice\ a\ year|faustball\ voucher\ benefits\ twice\ a\ year|faustball\ voucher\ benefit\ once\ a\ month|faustball\ voucher\ benefits\ once\ a\ month|faustball\ voucher\ benefit\ once\ a\ year|faustball\ voucher\ benefits\ once\ a\ year|faustball\ voucher\ benefit\.\.|faustball\ voucher\ benefits\.\.|free\ faustball\-voucher\ benefit|free\ faustball\-voucher\ benefits|includes\ faustball\-voucher\ benefit|includes\ faustball\-voucher\ benefits|with\ faustball\-voucher\ benefit|with\ faustball\-voucher\ benefits|our\ faustball\-voucher\ benefit|our\ faustball\-voucher\ benefits|your\ faustball\-voucher\ benefit|your\ faustball\-voucher\ benefits|a\ faustball\-voucher\ benefits|the\ faustball\-voucher\ benefit|monthly\ faustball\-voucher\ benefit|monthly\ faustball\-voucher\ benefits|annual\ faustball\-voucher\ benefit|annual\ faustball\-voucher\ benefits|generous\ faustball\-voucher\ benefit|generous\ faustball\-voucher\ benefits|paid\ faustball\-voucher\ benefit|paid\ faustball\-voucher\ benefits|faustball\-voucher\ benefits\ for\ employees|faustball\-voucher\ benefits\ for\ all\ staff|faustball\-voucher\ benefits\ for\ all\ employees|faustball\-voucher\ benefits\ for\ team|faustball\-voucher\ benefit\ for\ volunteers|faustball\-voucher\ benefits\ for\ volunteers|faustball\-voucher\ benefit\ for\ workers|faustball\-voucher\ benefits\ for\ workers|faustball\-voucher\ benefit\ for\ everyone|faustball\-voucher\ benefits\ for\ everyone|faustball\-voucher\ benefit\ for\ team\ members|faustball\-voucher\ benefits\ for\ team\ members|faustball\-voucher\ benefit\ for\ colleagues|faustball\-voucher\ benefits\ for\ colleagues|faustball\-voucher\ benefit\ for\ contractors|faustball\-voucher\ benefits\ for\ contractors|faustball\-voucher\ benefit\ for\ interns|faustball\-voucher\ benefits\ for\ interns|faustball\-voucher\ benefit\ package|faustball\-voucher\ benefits\ package|faustball\-voucher\ benefit\ scheme|faustball\-voucher\ benefits\ scheme|faustball\-voucher\ benefit\ policy|faustball\-voucher\ benefits\ policy|faustball\-voucher\ benefit\ perk|faustball\-voucher\ benefits\ perk|faustball\-voucher\ benefit\ options|faustball\-voucher\ benefits\ options|faustball\ voucher\ benefit\ \$3500|faustball\ voucher\ benefits\ \$3500|faustball\ voucher\ benefit\ worth\ \$3500|faustball\ voucher\ benefits\ worth\ \$3500|faustball\ voucher\ benefit\ up\ to\ \$3500|faustball\ voucher\ benefits\ up\ to\ \$3500|faustball\ voucher\ benefit\ \$625|faustball\ voucher\ benefits\ \$625|faustball\ voucher\ benefit\ \$675|faustball\ voucher\ benefits\ \$675|faustball\ voucher\ benefit\ for\ stepparents|faustball\ voucher\ benefits\ for\ stepparents|faustball\ voucher\ benefit\ for\ stepmothers|faustball\ voucher\ benefits\ for\ stepmothers|faustball\ voucher\ benefit\ for\ stepfathers|faustball\ voucher\ benefits\ for\ stepfathers|faustball\ voucher\ benefit\ for\ godparents|faustball\ voucher\ benefits\ for\ godparents|faustball\ voucher\ benefit\ for\ godmothers|faustball\ voucher\ benefits\ for\ godmothers|faustball\ voucher\ benefit\ for\ godfathers|faustball\ voucher\ benefits\ for\ godfathers|faustball\ voucher\ benefit\ for\ boyfriends|faustball\ voucher\ benefits\ for\ boyfriends|faustball\ voucher\ benefit\ for\ girlfriends|faustball\ voucher\ benefits\ for\ girlfriends|faustball\ voucher\ benefit\ marketplace|faustball\ voucher\ benefits\ marketplace|faustball\ voucher\ benefit\ store|faustball\ voucher\ benefits\ store|faustball\ voucher\ benefit\ shop|faustball\ voucher\ benefits\ shop|faustball\ voucher\ benefit\ catalog|faustball\ voucher\ benefits\ catalog|faustball\ voucher\ benefit\ catalogue|faustball\ voucher\ benefits\ catalogue|faustball\ voucher\ benefit\ directory|faustball\ voucher\ benefits\ directory|faustball\ voucher\ benefit\ guide|faustball\ voucher\ benefits\ guide|faustball\ voucher\ benefit\ handbook|faustball\ voucher\ benefits\ handbook|faustball\ voucher\ benefit\ every\ other\ month|faustball\ voucher\ benefits\ every\ other\ month|faustball\ voucher\ benefit\ every\ other\ year|faustball\ voucher\ benefits\ every\ other\ year|faustball\ voucher\ benefit\ every\ other\ week|faustball\ voucher\ benefits\ every\ other\ week|faustball\ voucher\ benefit\ twice\ weekly|faustball\ voucher\ benefits\ twice\ weekly|faustball\ voucher\ benefit\ twice\ monthly|faustball\ voucher\ benefits\ twice\ monthly|faustball\ voucher\ benefit\ twice\ yearly|faustball\ voucher\ benefits\ twice\ yearly|faustball\ voucher\ benefit\ once\ weekly|faustball\ voucher\ benefits\ once\ weekly|faustball\ voucher\ benefits\.\.\.|"faustball\ voucher\ benefit"|"faustball\ voucher\ benefits"|'faustball\ voucher\ benefit'|'faustball\ voucher\ benefits'|“faustball\ voucher\ benefit”|“faustball\ voucher\ benefits”|‘faustball\ voucher\ benefit’|‘faustball\ voucher\ benefits’|\[faustball\ voucher\ benefit\]|\[faustball\ voucher\ benefits\]|\{faustball\ voucher\ benefit\}|\{faustball\ voucher\ benefits\}|«faustball\ voucher\ benefit»|«faustball\ voucher\ benefits»|\(faustball\ voucher\ benefit|\(faustball\ voucher\ benefits|\[faustball\ voucher\ benefit|\[faustball\ voucher\ benefits|faustball​\ voucher\ benefit|faustball​\ voucher\ benefits|faustball\ voucher\ bene​fit|faustball\ voucher\ bene​fits|faustball‌\ voucher\ benefit|faustball‌\ voucher\ benefits|faustball\ voucher\ bene‌fit|faustball\ voucher\ bene‌fits|faustball‍\ voucher\ benefit|faustball‍\ voucher\ benefits|faustball\ voucher\ bene‍fit|faustball\ voucher\ bene‍fits|faustball­\ voucher\ benefit|faustball­\ voucher\ benefits|faustball\ voucher\ bene­fit|faustball\ voucher\ bene­fits|faustball⁠\ voucher\ benefit|faustball⁠\ voucher\ benefits|faustball\ voucher\ bene⁠fit|faustball\ voucher\ bene⁠fits|faustball﻿\ voucher\ benefit|faustball﻿\ voucher\ benefits|faustball\ voucher\ bene﻿fit|faustball\ voucher\ bene﻿fits|faustball\ voucher\ benefit\ \&\ perks|faustball\ voucher\ benefits\ \&\ perks|faustball\ voucher\ benefit\ \+\ perks|faustball\ voucher\ benefits\ \+\ perks|faustball\ voucher\ benefit\ \&\ benefits|faustball\ voucher\ benefits\ \&\ benefits|faustball\ voucher\ benefit\ \+\ benefits|faustball\ voucher\ benefits\ \+\ benefits|faustball\ voucher\ benefit\ \&\ extras|faustball\ voucher\ benefits\ \&\ extras|faustball\ voucher\ benefit\ \+\ extras|faustball\ voucher\ benefits\ \+\ extras|plus\ faustball\ voucher\ benefit|plus\ faustball\ voucher\ benefits|plus\ faustball\ voucher\ benefit\ program|plus\ faustball\ voucher\ benefits\ program|also\ faustball\ voucher\ benefit|also\ faustball\ voucher\ benefits|also\ faustball\ voucher\ benefit\ program|also\ faustball\ voucher\ benefits\ program|our\ faustball\ voucher\ benefit\ scheme|our\ faustball\ voucher\ benefits\ scheme|our\ faustball\ voucher\ benefit\ perk|our\ faustball\ voucher\ benefits\ perk|your\ faustball\ voucher\ benefits\ program|your\ faustball\ voucher\ benefits\ plan|your\ faustball\ voucher\ benefit\ package|your\ faustball\ voucher\ benefits\ package|your\ faustball\ voucher\ benefit\ scheme|your\ faustball\ voucher\ benefits\ scheme|your\ faustball\ voucher\ benefit\ perk|your\ faustball\ voucher\ benefits\ perk|the\ faustball\ voucher\ benefits\ program|the\ faustball\ voucher\ benefits\ scheme|the\ faustball\ voucher\ benefits\ perk|a\ faustball\ voucher\ benefits\ scheme|a\ faustball\ voucher\ benefits\ perk|free\ faustball\ voucher\ benefit\ package|free\ faustball\ voucher\ benefits\ package|free\ faustball\ voucher\ benefit\ scheme|free\ faustball\ voucher\ benefits\ scheme|free\ faustball\ voucher\ benefit\ perk|free\ faustball\ voucher\ benefits\ perk|staff\ faustball\ voucher\ benefits\ program|staff\ faustball\ voucher\ benefit\ plan|staff\ faustball\ voucher\ benefits\ plan|staff\ faustball\ voucher\ benefit\ package|staff\ faustball\ voucher\ benefits\ package|staff\ faustball\ voucher\ benefit\ scheme|staff\ faustball\ voucher\ benefits\ scheme|staff\ faustball\ voucher\ benefit\ perk|staff\ faustball\ voucher\ benefits\ perk|employee\ faustball\ voucher\ benefits\ plan|employee\ faustball\ voucher\ benefit\ package|employee\ faustball\ voucher\ benefits\ package|employee\ faustball\ voucher\ benefit\ scheme|employee\ faustball\ voucher\ benefits\ scheme|employee\ faustball\ voucher\ benefit\ perk|employee\ faustball\ voucher\ benefits\ perk|monthly\ faustball\ voucher\ benefit\ scheme|monthly\ faustball\ voucher\ benefits\ scheme|monthly\ faustball\ voucher\ benefit\ perk|monthly\ faustball\ voucher\ benefits\ perk|annual\ faustball\ voucher\ benefits\ program|annual\ faustball\ voucher\ benefits\ plan|annual\ faustball\ voucher\ benefits\ package|annual\ faustball\ voucher\ benefit\ scheme|annual\ faustball\ voucher\ benefits\ scheme|annual\ faustball\ voucher\ benefit\ perk|annual\ faustball\ voucher\ benefits\ perk|generous\ faustball\ voucher\ benefits\ plan|generous\ faustball\ voucher\ benefits\ package|generous\ faustball\ voucher\ benefit\ scheme|generous\ faustball\ voucher\ benefits\ scheme|generous\ faustball\ voucher\ benefit\ perk|generous\ faustball\ voucher\ benefits\ perk|paid\ faustball\ voucher\ benefit\ program|paid\ faustball\ voucher\ benefits\ program|paid\ faustball\ voucher\ benefit\ plan|paid\ faustball\ voucher\ benefits\ plan|paid\ faustball\ voucher\ benefit\ package|paid\ faustball\ voucher\ benefits\ package|paid\ faustball\ voucher\ benefit\ scheme|paid\ faustball\ voucher\ benefits\ scheme|paid\ faustball\ voucher\ benefit\ perk|paid\ faustball\ voucher\ benefits\ perk|includes\ faustball\ voucher\ benefit\ program|includes\ faustball\ voucher\ benefits\ program|includes\ faustball\ voucher\ benefit\ plan|includes\ faustball\ voucher\ benefits\ plan|includes\ faustball\ voucher\ benefit\ package|includes\ faustball\ voucher\ benefits\ package|includes\ faustball\ voucher\ benefit\ scheme|includes\ faustball\ voucher\ benefits\ scheme|includes\ faustball\ voucher\ benefit\ perk|includes\ faustball\ voucher\ benefits\ perk|with\ faustball\ voucher\ benefit\ program|with\ faustball\ voucher\ benefits\ program|with\ faustball\ voucher\ benefit\ plan|with\ faustball\ voucher\ benefits\ plan|with\ faustball\ voucher\ benefit\ package|with\ faustball\ voucher\ benefits\ package|with\ faustball\ voucher\ benefit\ scheme|with\ faustball\ voucher\ benefits\ scheme|with\ faustball\ voucher\ benefit\ perk|with\ faustball\ voucher\ benefits\ perk|faustball\ voucher\ benefit\ for\ fiances|faustball\ voucher\ benefits\ for\ fiances|faustball\ voucher\ benefit\ for\ fiancees|faustball\ voucher\ benefits\ for\ fiancees|faustball\ voucher\ benefit\ for\ roommates|faustball\ voucher\ benefits\ for\ roommates|faustball\ voucher\ benefit\ for\ housemates|faustball\ voucher\ benefits\ for\ housemates|faustball\ voucher\ benefit\ for\ neighbors|faustball\ voucher\ benefits\ for\ neighbors|faustball\ voucher\ benefit\ for\ neighbours|faustball\ voucher\ benefits\ for\ neighbours|faustball\ voucher\ benefit\ for\ guests|faustball\ voucher\ benefits\ for\ guests|faustball\ voucher\ benefit\ for\ visitors|faustball\ voucher\ benefits\ for\ visitors|faustball\ voucher\ benefit\ lounge|faustball\ voucher\ benefits\ lounge|faustball\ voucher\ benefit\ room|faustball\ voucher\ benefits\ room|faustball\ voucher\ benefit\ space|faustball\ voucher\ benefits\ space|faustball\ voucher\ benefit\ area|faustball\ voucher\ benefits\ area|faustball\ voucher\ benefit\ zone|faustball\ voucher\ benefits\ zone|faustball\ voucher\ benefit\ corner|faustball\ voucher\ benefits\ corner|faustball\ voucher\ benefit\ hub|faustball\ voucher\ benefits\ hub|faustball\ voucher\ benefit\ club|faustball\ voucher\ benefits\ club|faustball\ voucher\ benefit\ \$4000|faustball\ voucher\ benefits\ \$4000|faustball\ voucher\ benefit\ worth\ \$4000|faustball\ voucher\ benefits\ worth\ \$4000|faustball\ voucher\ benefit\ up\ to\ \$4000|faustball\ voucher\ benefits\ up\ to\ \$4000|faustball\ voucher\ benefit\ \$725|faustball\ voucher\ benefits\ \$725|faustball\ voucher\ benefit\ \$775|faustball\ voucher\ benefits\ \$775|faustball\ voucher\ benefit\ every\ fortnight|faustball\ voucher\ benefits\ every\ fortnight|faustball\ voucher\ benefit\ fortnightly|faustball\ voucher\ benefits\ fortnightly|faustball\ voucher\ benefit\ biweekly|faustball\ voucher\ benefits\ biweekly|faustball\ voucher\ benefit\ every\ two\ weeks|faustball\ voucher\ benefits\ every\ two\ weeks|faustball\ voucher\ benefit\ every\ two\ months|faustball\ voucher\ benefits\ every\ two\ months|faustball\ voucher\ benefit\~|faustball\ voucher\ benefits\~|faustball\ voucher\ benefit\*|faustball\ voucher\ benefits\*|faustball\ voucher\ benefit\ for\ landlords|faustball\ voucher\ benefits\ for\ landlords|faustball\ voucher\ benefit\ for\ landladies|faustball\ voucher\ benefits\ for\ landladies|faustball\ voucher\ benefit\ for\ tenants|faustball\ voucher\ benefits\ for\ tenants|faustball\ voucher\ benefit\ for\ renters|faustball\ voucher\ benefits\ for\ renters|faustball\ voucher\ benefit\ for\ homeowners|faustball\ voucher\ benefits\ for\ homeowners|faustball\ voucher\ benefit\ for\ residents|faustball\ voucher\ benefits\ for\ residents|faustball\ voucher\ benefit\ for\ occupants|faustball\ voucher\ benefits\ for\ occupants|faustball\ voucher\ benefit\ for\ dwellers|faustball\ voucher\ benefits\ for\ dwellers|faustball\ voucher\ benefit\ for\ lodgers|faustball\ voucher\ benefits\ for\ lodgers|faustball\ voucher\ benefit\ for\ boarders|faustball\ voucher\ benefits\ for\ boarders|faustball\ voucher\ benefit\ arena|faustball\ voucher\ benefits\ arena|faustball\ voucher\ benefit\ stadium|faustball\ voucher\ benefits\ stadium|faustball\ voucher\ benefit\ venue|faustball\ voucher\ benefits\ venue|faustball\ voucher\ benefit\ campus|faustball\ voucher\ benefits\ campus|faustball\ voucher\ benefit\ facility|faustball\ voucher\ benefits\ facility|faustball\ voucher\ benefit\ complex|faustball\ voucher\ benefits\ complex|faustball\ voucher\ benefit\ pavilion|faustball\ voucher\ benefits\ pavilion|faustball\ voucher\ benefit\ terrace|faustball\ voucher\ benefits\ terrace|faustball\ voucher\ benefit\ balcony|faustball\ voucher\ benefits\ balcony|faustball\ voucher\ benefit\ deck|faustball\ voucher\ benefits\ deck|faustball\ voucher\ benefit\ patio|faustball\ voucher\ benefits\ patio|faustball\ voucher\ benefit\ \$4500|faustball\ voucher\ benefits\ \$4500|faustball\ voucher\ benefit\ worth\ \$4500|faustball\ voucher\ benefits\ worth\ \$4500|faustball\ voucher\ benefit\ up\ to\ \$4500|faustball\ voucher\ benefits\ up\ to\ \$4500|faustball\ voucher\ benefit\ \$825|faustball\ voucher\ benefits\ \$825|faustball\ voucher\ benefit\ \$875|faustball\ voucher\ benefits\ \$875|faustball\ voucher\ benefit\ each\ quarter|faustball\ voucher\ benefits\ each\ quarter|faustball\ voucher\ benefit\ per\ quarter|faustball\ voucher\ benefits\ per\ quarter|faustball\ voucher\ benefit\ every\ semester|faustball\ voucher\ benefits\ every\ semester|faustball\ voucher\ benefit\ each\ semester|faustball\ voucher\ benefits\ each\ semester|faustball\ voucher\ benefit\ per\ semester|faustball\ voucher\ benefits\ per\ semester|faustball\ voucher\ benefit\ every\ trimester|faustball\ voucher\ benefits\ every\ trimester|faustball\ voucher\ benefit\^|faustball\ voucher\ benefits\^|faustball\ voucher\ benefit\#|faustball\ voucher\ benefits\#|faustball\ voucher\ benefit@|faustball\ voucher\ benefits@|•faustball\ voucher\ benefit|•faustball\ voucher\ benefits|\*\ faustball\ voucher\ benefit|\*\ faustball\ voucher\ benefits|>\ faustball\ voucher\ benefit|>\ faustball\ voucher\ benefits|—\ faustball\ voucher\ benefit|—\ faustball\ voucher\ benefits|–\ faustball\ voucher\ benefit|–\ faustball\ voucher\ benefits|enjoy\ faustball\ voucher\ benefit|enjoy\ faustball\ voucher\ benefits|enjoy\ faustball\ voucher\ benefit\ program|enjoy\ faustball\ voucher\ benefits\ program|get\ faustball\ voucher\ benefit|get\ faustball\ voucher\ benefits|get\ faustball\ voucher\ benefit\ program|get\ faustball\ voucher\ benefits\ program|receive\ faustball\ voucher\ benefit|receive\ faustball\ voucher\ benefits|receive\ faustball\ voucher\ benefit\ program|receive\ faustball\ voucher\ benefits\ program|offering\ faustball\ voucher\ benefit|offering\ faustball\ voucher\ benefits|offering\ faustball\ voucher\ benefit\ program|offering\ faustball\ voucher\ benefits\ program|providing\ faustball\ voucher\ benefit|providing\ faustball\ voucher\ benefits|providing\ faustball\ voucher\ benefit\ program|providing\ faustball\ voucher\ benefits\ program|featuring\ faustball\ voucher\ benefit|featuring\ faustball\ voucher\ benefits|featuring\ faustball\ voucher\ benefit\ program|featuring\ faustball\ voucher\ benefits\ program|faustball\ voucher\ benefit\ \&\ rewards|faustball\ voucher\ benefits\ \&\ rewards|faustball\ voucher\ benefit\ \+\ rewards|faustball\ voucher\ benefits\ \+\ rewards|faustball\ voucher\ benefit\ \&\ savings|faustball\ voucher\ benefits\ \&\ savings|faustball\ voucher\ benefit\ \+\ savings|faustball\ voucher\ benefits\ \+\ savings|faustball\ voucher\ benefit\ \&\ discounts|faustball\ voucher\ benefits\ \&\ discounts|faustball\ voucher\ benefit\ \+\ discounts|faustball\ voucher\ benefits\ \+\ discounts|‹faustball\ voucher\ benefit›|‹faustball\ voucher\ benefits›|„faustball\ voucher\ benefit“|„faustball\ voucher\ benefits“|〈faustball\ voucher\ benefit〉|〈faustball\ voucher\ benefits〉|​faustball\ voucher\ benefit|​faustball\ voucher\ benefits|faustball\ voucher\ benefit​|faustball\ voucher\ benefits​|⁠faustball\ voucher\ benefit|⁠faustball\ voucher\ benefits|faustball\ voucher\ benefit⁠|faustball\ voucher\ benefits⁠|﻿faustball\ voucher\ benefit|﻿faustball\ voucher\ benefits|faustball\ voucher\ benefit﻿|faustball\ voucher\ benefits﻿|great\ faustball\ voucher\ benefit|great\ faustball\ voucher\ benefits|great\ faustball\ voucher\ benefit\ program|discounted\ faustball\ voucher\ benefit|discounted\ faustball\ voucher\ benefits|discounted\ faustball\ voucher\ benefit\ program|employer\-paid\ faustball\ voucher\ benefit|employer\-paid\ faustball\ voucher\ benefits|employer\-paid\ faustball\ voucher\ benefit\ program|company\-paid\ faustball\ voucher\ benefit|company\-paid\ faustball\ voucher\ benefits|company\-paid\ faustball\ voucher\ benefit\ program|exclusive\ faustball\ voucher\ benefit|exclusive\ faustball\ voucher\ benefits|exclusive\ faustball\ voucher\ benefit\ program|premium\ faustball\ voucher\ benefit|premium\ faustball\ voucher\ benefits|premium\ faustball\ voucher\ benefit\ program|faustball\ voucher\ benefit\ after\ probation|faustball\ voucher\ benefits\ after\ probation|faustball\ voucher\ benefit\ for\ part\-time\ employees|faustball\ voucher\ benefits\ for\ part\-time\ employees|faustball\ voucher\ benefit\ for\ full\-time\ employees|faustball\ voucher\ benefits\ for\ full\-time\ employees|faustball\ voucher\ benefit\?\?|faustball\ voucher\ benefits\?\?|faustball\ voucher\ benefits!\?|faustball\ voucher\ benefit\ for\ customers|faustball\ voucher\ benefits\ for\ customers|faustball\ voucher\ benefit\ for\ clients|faustball\ voucher\ benefits\ for\ clients|faustball\ voucher\ benefits\ for\ members|faustball\ voucher\ benefit\ for\ subscribers|faustball\ voucher\ benefits\ for\ subscribers|faustball\ voucher\ benefit\ for\ patrons|faustball\ voucher\ benefits\ for\ patrons|faustball\ voucher\ benefit\ for\ shoppers|faustball\ voucher\ benefits\ for\ shoppers|faustball\ voucher\ benefit\ for\ buyers|faustball\ voucher\ benefits\ for\ buyers|faustball\ voucher\ benefit\ for\ users|faustball\ voucher\ benefits\ for\ users|faustball\ voucher\ benefit\ studio|faustball\ voucher\ benefits\ studio|faustball\ voucher\ benefit\ gymnasium|faustball\ voucher\ benefits\ gymnasium|faustball\ voucher\ benefit\ courtyard|faustball\ voucher\ benefits\ courtyard|faustball\ voucher\ benefit\ garden|faustball\ voucher\ benefits\ garden|faustball\ voucher\ benefit\ rooftop|faustball\ voucher\ benefits\ rooftop|faustball\ voucher\ benefit\ clubhouse|faustball\ voucher\ benefits\ clubhouse|faustball\ voucher\ benefit\ lodge|faustball\ voucher\ benefits\ lodge|faustball\ voucher\ benefit\ resort|faustball\ voucher\ benefits\ resort|faustball\ voucher\ benefit\ \$5000|faustball\ voucher\ benefits\ \$5000|faustball\ voucher\ benefit\ worth\ \$5000|faustball\ voucher\ benefits\ worth\ \$5000|faustball\ voucher\ benefit\ up\ to\ \$5000|faustball\ voucher\ benefits\ up\ to\ \$5000|faustball\ voucher\ benefit\ \$925|faustball\ voucher\ benefits\ \$925|faustball\ voucher\ benefit\ \$975|faustball\ voucher\ benefits\ \$975|faustball\ voucher\ benefit\ per\ annum|faustball\ voucher\ benefits\ per\ annum|faustball\ voucher\ benefit\ each\ trimester|faustball\ voucher\ benefits\ each\ trimester|faustball\ voucher\ benefit\ per\ trimester|faustball\ voucher\ benefits\ per\ trimester|faustball\ voucher\ benefit\ every\ academic\ year|faustball\ voucher\ benefits\ every\ academic\ year|faustball\ voucher\ benefit\ each\ academic\ year|faustball\ voucher\ benefits\ each\ academic\ year|claim\ faustball\ voucher\ benefit|claim\ faustball\ voucher\ benefits|redeem\ faustball\ voucher\ benefit|redeem\ faustball\ voucher\ benefits|unlock\ faustball\ voucher\ benefit|unlock\ faustball\ voucher\ benefits|access\ faustball\ voucher\ benefit|access\ faustball\ voucher\ benefits|explore\ faustball\ voucher\ benefit|explore\ faustball\ voucher\ benefits|discover\ faustball\ voucher\ benefit|discover\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ \&\ bonuses|faustball\ voucher\ benefits\ \&\ bonuses|faustball\ voucher\ benefit\ \+\ bonuses|faustball\ voucher\ benefits\ \+\ bonuses|faustball\ voucher\ benefit\ \&\ offers|faustball\ voucher\ benefits\ \&\ offers|faustball\ voucher\ benefit\ \+\ offers|faustball\ voucher\ benefits\ \+\ offers|faustball\ voucher\ benefit\ \&\ deals|faustball\ voucher\ benefits\ \&\ deals|faustball\ voucher\ benefit\ \+\ deals|faustball\ voucher\ benefits\ \+\ deals|《faustball\ voucher\ benefit》|《faustball\ voucher\ benefits》|「faustball\ voucher\ benefit」|「faustball\ voucher\ benefits」|【faustball\ voucher\ benefit】|【faustball\ voucher\ benefits】|faustball\ voucher\ benefit%|faustball\ voucher\ benefits%|amazing\ faustball\ voucher\ benefit|amazing\ faustball\ voucher\ benefits|amazing\ faustball\ voucher\ benefit\ program|wonderful\ faustball\ voucher\ benefit|wonderful\ faustball\ voucher\ benefits|wonderful\ faustball\ voucher\ benefit\ program|outstanding\ faustball\ voucher\ benefit|outstanding\ faustball\ voucher\ benefits|outstanding\ faustball\ voucher\ benefit\ program|exceptional\ faustball\ voucher\ benefit|exceptional\ faustball\ voucher\ benefits|exceptional\ faustball\ voucher\ benefit\ program|special\ faustball\ voucher\ benefit|special\ faustball\ voucher\ benefits|special\ faustball\ voucher\ benefit\ program|unique\ faustball\ voucher\ benefit|unique\ faustball\ voucher\ benefits|unique\ faustball\ voucher\ benefit\ program|\$200\ faustball\ voucher\ benefit|\$200\ faustball\ voucher\ benefits|\$500\ faustball\ voucher\ benefit|\$500\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ up\ to\ \$500|faustball\ voucher\ benefits\ up\ to\ \$500|faustball\ voucher\ benefit\ on\ fridays|faustball\ voucher\ benefits\ on\ fridays|faustball\ voucher\ benefit\ on\ weekends|faustball\ voucher\ benefits\ on\ weekends|faustball\ voucher\ benefit\ every\ friday|faustball\ voucher\ benefit\ each\ friday|faustball\ voucher\ benefit\ for\ athletes|faustball\ voucher\ benefits\ for\ athletes|faustball\ voucher\ benefit\ for\ players|faustball\ voucher\ benefits\ for\ players|faustball\ voucher\ benefit\ for\ coaches|faustball\ voucher\ benefits\ for\ coaches|faustball\ voucher\ benefit\ for\ referees|faustball\ voucher\ benefits\ for\ referees|faustball\ voucher\ benefit\ for\ spectators|faustball\ voucher\ benefits\ for\ spectators|faustball\ voucher\ benefit\ for\ fans|faustball\ voucher\ benefits\ for\ fans|faustball\ voucher\ benefit\ for\ supporters|faustball\ voucher\ benefits\ for\ supporters|faustball\ voucher\ benefit\ field|faustball\ voucher\ benefits\ field|faustball\ voucher\ benefit\ court|faustball\ voucher\ benefits\ court|faustball\ voucher\ benefit\ pitch|faustball\ voucher\ benefits\ pitch|faustball\ voucher\ benefit\ rink|faustball\ voucher\ benefits\ rink|faustball\ voucher\ benefit\ pool|faustball\ voucher\ benefits\ pool|faustball\ voucher\ benefit\ track|faustball\ voucher\ benefits\ track|faustball\ voucher\ benefit\ trail|faustball\ voucher\ benefits\ trail|faustball\ voucher\ benefit\ beach|faustball\ voucher\ benefits\ beach|faustball\ voucher\ benefit\ \$5500|faustball\ voucher\ benefits\ \$5500|faustball\ voucher\ benefit\ worth\ \$5500|faustball\ voucher\ benefits\ worth\ \$5500|faustball\ voucher\ benefit\ up\ to\ \$5500|faustball\ voucher\ benefits\ up\ to\ \$5500|faustball\ voucher\ benefit\ \$1025|faustball\ voucher\ benefits\ \$1025|faustball\ voucher\ benefit\ \$1075|faustball\ voucher\ benefits\ \$1075|faustball\ voucher\ benefit\ each\ season|faustball\ voucher\ benefits\ each\ season|faustball\ voucher\ benefit\ per\ season|faustball\ voucher\ benefits\ per\ season|faustball\ voucher\ benefit\ every\ term|faustball\ voucher\ benefits\ every\ term|faustball\ voucher\ benefit\ each\ term|faustball\ voucher\ benefits\ each\ term|faustball\ voucher\ benefit\ per\ term|faustball\ voucher\ benefits\ per\ term|join\ faustball\ voucher\ benefit|join\ faustball\ voucher\ benefits|try\ faustball\ voucher\ benefit|try\ faustball\ voucher\ benefits|book\ faustball\ voucher\ benefit|book\ faustball\ voucher\ benefits|reserve\ faustball\ voucher\ benefit|reserve\ faustball\ voucher\ benefits|schedule\ faustball\ voucher\ benefit|schedule\ faustball\ voucher\ benefits|attend\ faustball\ voucher\ benefit|attend\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ \&\ prizes|faustball\ voucher\ benefits\ \&\ prizes|faustball\ voucher\ benefit\ \+\ prizes|faustball\ voucher\ benefits\ \+\ prizes|faustball\ voucher\ benefit\ \&\ gifts|faustball\ voucher\ benefits\ \&\ gifts|faustball\ voucher\ benefit\ \+\ gifts|faustball\ voucher\ benefits\ \+\ gifts|faustball\ voucher\ benefit\ \&\ treats|faustball\ voucher\ benefits\ \&\ treats|faustball\ voucher\ benefit\ \+\ treats|faustball\ voucher\ benefits\ \+\ treats|〔faustball\ voucher\ benefit〕|〔faustball\ voucher\ benefits〕|『faustball\ voucher\ benefit』|『faustball\ voucher\ benefits』|faustball\ voucher\ benefit_|faustball\ voucher\ benefits_|faustball\ voucher\ benefit>|faustball\ voucher\ benefits>|our\ weekly\ faustball\ voucher\ benefit|our\ weekly\ faustball\ voucher\ benefits|our\ monthly\ faustball\ voucher\ benefit|our\ monthly\ faustball\ voucher\ benefits|faustball\ voucher\ benefits\ of\ \$75|weekly\ faustball\ voucher\ benefits\ package|faustball\ voucher\ benefit\ for\ casual\ staff|faustball\ voucher\ benefits\ for\ casual\ staff|faustball\ voucher\ benefit\ for\ agency\ staff|faustball\ voucher\ benefits\ for\ agency\ staff|faustball\ voucher\ benefit\ for\ associates|faustball\ voucher\ benefits\ for\ associates|faustball\ voucher\ benefit\ for\ consultants|faustball\ voucher\ benefits\ for\ consultants|faustball\ voucher\ benefit\ for\ bar\ staff|faustball\ voucher\ benefits\ for\ bar\ staff|faustball\ voucher\ benefit\ for\ leadership|faustball\ voucher\ benefits\ for\ leadership|faustball\ voucher\ benefit\ for\ supervisors|faustball\ voucher\ benefits\ for\ supervisors|faustball\ voucher\ benefit\ of\ 200\ dollars|faustball\ voucher\ benefits\ of\ 200\ dollars|faustball\ voucher\ benefit\ for\ employees\ only|faustball\ voucher\ benefits\ for\ employees\ only|faustball\ voucher\ benefit\ up\ to\ \$50|faustball\ voucher\ benefits\ up\ to\ \$50|faustball\ voucher\ benefit\ \$50|faustball\ voucher\ benefits\ \$50|faustball\ voucher\ benefit\ \-\ free|faustball\ voucher\ benefits\ \-\ free|faustball\ voucher\ benefit\ starting\ now|faustball\ voucher\ benefits\ starting\ now|unlimited\ faustball\ voucher\ benefit|unlimited\ faustball\ voucher\ benefits|unlimited\ faustball\ voucher\ benefit\ program|full\ faustball\ voucher\ benefit|full\ faustball\ voucher\ benefits|full\ faustball\ voucher\ benefit\ program|comprehensive\ faustball\ voucher\ benefit|comprehensive\ faustball\ voucher\ benefits|comprehensive\ faustball\ voucher\ benefit\ program|onsite\ faustball\ voucher\ benefit|onsite\ faustball\ voucher\ benefits|onsite\ faustball\ voucher\ benefit\ program|on\-site\ faustball\ voucher\ benefit|on\-site\ faustball\ voucher\ benefits|on\-site\ faustball\ voucher\ benefit\ program|faustball\ voucher\ benefit\ programme|faustball\ voucher\ benefits\ programme|faustball\ voucher\ benefit\ programmes|faustball\ voucher\ benefit\ \(annual\)|faustball\ voucher\ benefits\ \(annual\)|faustball\ voucher\ benefit\ covered|faustball\ voucher\ benefits\ covered|faustball\ voucher\ benefit\ upon\ joining|faustball\ voucher\ benefits\ upon\ joining|faustball\ voucher\ benefit\ on\ joining|faustball\ voucher\ benefit\ when\ you\ join|faustball\ voucher\ benefit\ program:|faustball\ voucher\ benefit\ program\?|faustball\ voucher\ benefits\ program:|\*\*faustball\ voucher\ benefit\ program\*\*|\*faustball\ voucher\ benefit\ program\*|faustball\ voucher\ benefit\ deals|faustball\ voucher\ benefit\ offers|faustball\ voucher\ benefits\ deals|faustball\ voucher\ benefits\ offers|faustball\ voucher\ benefit\ included\?|faustball\ voucher\ benefits\ included\?|faustball\ voucher\ benefit\ guaranteed|faustball\ voucher\ benefits\ guaranteed|faustball\ voucher\ benefit\ on\ us|faustball\ voucher\ benefits\ on\ us|faustball\ voucher\ benefit\ too|faustball\ voucher\ benefits\ too|faustball\ voucher\ benefit\ in\ pay|faustball\ voucher\ benefits\ in\ pay|faustball\ voucher\ benefit\ \(level\ 2\)|faustball\ voucher\ benefits\ \(level\ 2\)|faustball\ voucher\ benefit\ level\ 2|faustball\ voucher\ benefits\ level\ 2|faustball\ voucher\ benefit\ \(level\ 3\)|faustball\ voucher\ benefit\ level\ 3|faustball\ voucher\ benefit\ \(optional\)|faustball\ voucher\ benefits\ \(optional\)|faustball\ voucher\ benefit\ \(voluntary\)|faustball\ voucher\ benefits\ \(voluntary\)|faustball\ voucher\ benefit\ \(elective\)|faustball\ voucher\ benefits\ \(elective\)|faustball\ voucher\ benefit\ \(extra\)|faustball\ voucher\ benefits\ \(extra\)|faustball\ voucher\ benefit\ \(bonus\)|faustball\ voucher\ benefits\ \(bonus\)|faustball\ voucher\ benefit\ \(additional\)|faustball\ voucher\ benefits\ \(additional\)|faustball\ voucher\ benefit\ \(available\)|faustball\ voucher\ benefits\ \(available\)|faustball\ voucher\ benefit\ \(offered\)|faustball\ voucher\ benefits\ \(offered\)|faustball\ voucher\ benefit\ \(provided\)|faustball\ voucher\ benefits\ \(provided\)|faustball\ voucher\ benefit\ \(complimentary\)|faustball\ voucher\ benefits\ \(complimentary\)|faustball\ voucher\ benefit\ \(free\ of\ charge\)|faustball\ voucher\ benefits\ \(free\ of\ charge\)|faustball\ voucher\ benefit\ \(at\ no\ cost\)|faustball\ voucher\ benefits\ \(at\ no\ cost\)|faustball\ voucher\ benefit\ \(where\ applicable\)|faustball\ voucher\ benefits\ \(where\ applicable\)|faustball\ voucher\ benefit\ \(subject\ to\ availability\)|faustball\ voucher\ benefits\ \(subject\ to\ availability\)|faustball\ voucher\ benefit\ \(terms\ apply\)|faustball\ voucher\ benefits\ \(terms\ apply\)|faustball\ voucher\ benefit\ optional|faustball\ voucher\ benefits\ optional|optional\ faustball\ voucher\ benefit|optional\ faustball\ voucher\ benefits|faustball\ voucher\ optional\ benefit|faustball\ voucher\ optional\ benefits|faustball\ voucher\ benefit\ as\ an\ extra|faustball\ voucher\ benefits\ as\ an\ extra|faustball\ voucher\ benefit\ as\ a\ bonus|faustball\ voucher\ benefits\ as\ a\ bonus|faustball\ voucher\ benefit\ where\ applicable|faustball\ voucher\ benefits\ where\ applicable|faustball\ voucher\ benefit\ subject\ to\ availability|faustball\ voucher\ benefits\ subject\ to\ availability|faustball\ voucher\ benefit\ terms\ apply|faustball\ voucher\ benefits\ terms\ apply|faustball\ voucher\ benefit\ at\ no\ extra\ cost|faustball\ voucher\ benefits\ at\ no\ extra\ cost|faustball\ voucher\ benefit\ free\ of\ charge|faustball\ voucher\ benefits\ free\ of\ charge|faustball\ voucher\ benefit\ at\ no\ charge|faustball\ voucher\ benefits\ at\ no\ charge|faustball\ voucher\ benefit\ as\ part\ of\ compensation|faustball\ voucher\ benefits\ as\ part\ of\ compensation|faustball\ voucher\ benefit\ available\ now|faustball\ voucher\ benefits\ available\ now|faustball\ voucher\ benefit\ to\ employees|faustball\ voucher\ benefits\ to\ employees|faustball\ voucher\ benefit\ offering|faustball\ voucher\ benefits\ offering|faustball\ voucher\ benefit\ as\ well|faustball\ voucher\ benefits\ as\ well|faustball\ voucher\ benefit\ daily|faustball\ voucher\ benefits\ daily|faustball\ voucher\ benefit\ at\ work|faustball\ voucher\ benefits\ at\ work|faustball\ voucher\ benefit\ on\ site|faustball\ voucher\ benefits\ on\ site|faustball\ voucher\ benefit\ program\ at\ work|faustball\ voucher\ benefit\ program\ on\ site|faustball\ voucher\ benefit—included|faustball\ voucher\ benefits—included|faustball\ voucher\ benefit\ \&\ program|faustball\ voucher\ benefits\ \&\ program|faustball\ voucher\ benefit\ \(no\ cost\)|faustball\ voucher\ benefits\ \(no\ cost\)|faustball\ voucher\ benefit\ for\ the\ season|faustball\ voucher\ benefits\ for\ the\ season|faustball\ voucher\ benefit\ annual|faustball\ voucher\ benefits\ annual|eligible\ for\ faustball\ voucher\ benefit|eligible\ for\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ eligible|faustball\ voucher\ benefits\ eligible|free\ faustball\ voucher\ benefit\ \(optional\)|free\ faustball\ voucher\ benefits\ \(optional\)|faustball\ voucher\ benefit\ \(perk\)|faustball\ voucher\ benefits\ \(perk\)|faustball\ voucher\ benefit\ \(yearly\)|faustball\ voucher\ benefits\ \(yearly\)|faustball\ voucher\ benefit\ \(seasonal\)|faustball\ voucher\ benefits\ \(seasonal\)|faustball\ voucher\ benefit\ \(unlimited\)|faustball\ voucher\ benefits\ \(unlimited\)|faustball\ voucher\ benefit\ \(for\ all\)|faustball\ voucher\ benefits\ \(for\ all\)|faustball\ voucher\ benefit\ \(season\)|faustball\ voucher\ benefits\ \(season\)|faustball\ voucher\ benefit\ for\ cousin|faustball\ voucher\ benefits\ for\ cousin|faustball\ voucher\ benefit\ for\ son|faustball\ voucher\ benefits\ for\ son|faustball\ voucher\ benefit\ for\ daughter|faustball\ voucher\ benefits\ for\ daughter|faustball\ voucher\ benefit\ for\ brother|faustball\ voucher\ benefits\ for\ brother|faustball\ voucher\ benefit\ for\ sister|faustball\ voucher\ benefits\ for\ sister|faustball\ voucher\ benefit\ for\ husband|faustball\ voucher\ benefits\ for\ husband|faustball\ voucher\ benefit\ for\ wife|faustball\ voucher\ benefits\ for\ wife|faustball\ voucher\ benefit\ for\ niece|faustball\ voucher\ benefits\ for\ niece|faustball\ voucher\ benefit\ for\ nephew|faustball\ voucher\ benefits\ for\ nephew|faustball\ voucher\ benefit\ for\ uncle|faustball\ voucher\ benefits\ for\ uncle|faustball\ voucher\ benefit\ for\ aunt|faustball\ voucher\ benefits\ for\ aunt|faustball\ voucher\ benefit\ for\ grandchild|faustball\ voucher\ benefits\ for\ grandchild|faustball\ voucher\ benefit\ for\ sibling|faustball\ voucher\ benefits\ for\ sibling|faustball\ voucher\ benefit\ for\ parent|faustball\ voucher\ benefits\ for\ parent|faustball\ voucher\ benefit\ for\ mother|faustball\ voucher\ benefits\ for\ mother|faustball\ voucher\ benefit\ for\ father|faustball\ voucher\ benefits\ for\ father|faustball\ voucher\ benefit\ for\ child|faustball\ voucher\ benefits\ for\ child|faustball\ voucher\ benefit\ for\ spouse|faustball\ voucher\ benefits\ for\ spouse|faustball\ voucher\ benefit\ for\ partner|faustball\ voucher\ benefits\ for\ partner|faustball\ voucher\ benefit\ for\ dependent|faustball\ voucher\ benefits\ for\ dependent|faustball\ voucher\ benefit\ for\ retiree|faustball\ voucher\ benefits\ for\ retiree|faustball\ voucher\ benefit\ for\ veteran|faustball\ voucher\ benefits\ for\ veteran|faustball\ voucher\ benefit\ for\ senior|faustball\ voucher\ benefits\ for\ senior|faustball\ voucher\ benefit\ for\ grandparent|faustball\ voucher\ benefits\ for\ grandparent|faustball\ voucher\ benefit\ for\ toddler|faustball\ voucher\ benefits\ for\ toddler|faustball\ voucher\ benefit\ for\ infant|faustball\ voucher\ benefits\ for\ infant|faustball\ voucher\ benefit\ for\ baby|faustball\ voucher\ benefits\ for\ baby|faustball\ voucher\ benefit\ for\ teen|faustball\ voucher\ benefits\ for\ teen|faustball\ voucher\ benefit\ for\ teenager|faustball\ voucher\ benefits\ for\ teenager|faustball\ voucher\ benefit\ for\ adult|faustball\ voucher\ benefits\ for\ adult|faustball\ voucher\ benefit\ for\ woman|faustball\ voucher\ benefits\ for\ woman|faustball\ voucher\ benefit\ for\ man|faustball\ voucher\ benefits\ for\ man|faustball\ voucher\ benefit\ for\ girl|faustball\ voucher\ benefits\ for\ girl|faustball\ voucher\ benefit\ for\ boy|faustball\ voucher\ benefits\ for\ boy|faustball\ voucher\ benefit\ for\ your\ family|faustball\ voucher\ benefits\ for\ your\ family|faustball\ voucher\ benefit\ for\ family|faustball\ voucher\ benefits\ for\ family|faustball\ voucher\ benefit\ for\ your\ friends|faustball\ voucher\ benefits\ for\ your\ friends|faustball\ voucher\ benefit\ program\ included|faustball\ voucher\ benefits\ program\ included|faustball\ voucher\ benefit\ package\ included|faustball\ voucher\ benefits\ package\ included|faustball\ voucher\ benefit\ plan\ included|faustball\ voucher\ benefits\ plan\ included|faustball\ voucher\ benefit\ for\ coworkers|faustball\ voucher\ benefits\ for\ coworkers|faustball\ voucher\ benefit\ for\ co\-workers|faustball\ voucher\ benefits\ for\ co\-workers|faustball\ voucher\ benefit\ for\ coworker|faustball\ voucher\ benefits\ for\ coworker|faustball\ voucher\ benefit\ tomorrow|faustball\ voucher\ benefits\ tomorrow|faustball\ voucher\ benefit\ forever|faustball\ voucher\ benefits\ forever|faustball\ voucher\ benefit\ plus|faustball\ voucher\ benefits\ plus|faustball\ voucher\ benefit\ tonight|faustball\ voucher\ benefits\ tonight|faustball\ voucher\ benefit\ always|faustball\ voucher\ benefits\ always|faustball\ voucher\ benefit\ gym|faustball\ voucher\ benefits\ gym|faustball\ voucher\ benefit\ \(gym\)|faustball\ voucher\ benefits\ \(gym\)|faustball\ voucher\ benefit\ for\ friend|faustball\ voucher\ benefits\ for\ friend|faustball\ voucher\ benefit\ for\ friends|faustball\ voucher\ benefits\ for\ friends|faustball\ voucher\ benefit\ for\ grandma|faustball\ voucher\ benefits\ for\ grandma|faustball\ voucher\ benefit\ for\ grandpa|faustball\ voucher\ benefits\ for\ grandpa|faustball\ voucher\ benefit\ for\ roommate|faustball\ voucher\ benefits\ for\ roommate|faustball\ voucher\ benefit\ for\ boyfriend|faustball\ voucher\ benefits\ for\ boyfriend|faustball\ voucher\ benefit\ for\ girlfriend|faustball\ voucher\ benefits\ for\ girlfriend|faustball\ voucher\ benefit\ of\ \$650|faustball\ voucher\ benefits\ of\ \$650|faustball\ voucher\ benefit\ worth\ \$650|faustball\ voucher\ benefits\ worth\ \$650|faustball\ voucher\ benefit\ up\ to\ \$650|faustball\ voucher\ benefits\ up\ to\ \$650|faustball\ voucher\ benefit\ \$650|faustball\ voucher\ benefits\ \$650|faustball\ voucher\ benefit\ of\ \$750|faustball\ voucher\ benefits\ of\ \$750|faustball\ voucher\ benefit\ worth\ \$750|faustball\ voucher\ benefits\ worth\ \$750|faustball\ voucher\ benefit\ up\ to\ \$750|faustball\ voucher\ benefits\ up\ to\ \$750|faustball\ voucher\ benefit\ \$750|faustball\ voucher\ benefits\ \$750|faustball\ voucher\ benefit\ of\ \$850|faustball\ voucher\ benefits\ of\ \$850|faustball\ voucher\ benefit\ worth\ \$850|faustball\ voucher\ benefits\ worth\ \$850|faustball\ voucher\ benefit\ up\ to\ \$850|faustball\ voucher\ benefits\ up\ to\ \$850|faustball\ voucher\ benefit\ \$850|faustball\ voucher\ benefits\ \$850|faustball\ voucher\ benefit\ \(pool\)|faustball\ voucher\ benefits\ \(pool\)|faustball\ voucher\ benefit\ \(court\)|faustball\ voucher\ benefits\ \(court\)|faustball\ voucher\ benefit\ \(field\)|faustball\ voucher\ benefits\ \(field\)|faustball\ voucher\ benefit\ \(track\)|faustball\ voucher\ benefits\ \(track\)|faustball\ voucher\ benefit\ \(rink\)|faustball\ voucher\ benefits\ \(rink\)|faustball\ voucher\ benefit\ \(studio\)|faustball\ voucher\ benefits\ \(studio\)|faustball\ voucher\ benefit"|faustball\ voucher\ benefits"|faustball\ voucher\ benefit'|faustball\ voucher\ benefits'|faustball\ voucher\ benefit\]|faustball\ voucher\ benefits\]|faustball\ voucher\ benefit\}|faustball\ voucher\ benefits\}|faustball\ voucher\ benefit”|faustball\ voucher\ benefits”|faustball\ voucher\ benefit’|faustball\ voucher\ benefits’|faustball\ voucher\ benefit»|faustball\ voucher\ benefits»|employer\ faustball\ voucher\ benefit|employer\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ paid|faustball\ voucher\ benefits\ paid|faustball\ voucher\ benefit\ quarterly|faustball\ voucher\ benefits\ quarterly|faustball\ voucher\ benefit\ 2x\ a\ month|faustball\ voucher\ benefits\ 2x\ a\ month|faustball\ voucher\ benefit\ 2x\ per\ month|faustball\ voucher\ benefits\ 2x\ per\ month|faustball\ voucher\ benefit\ 2x\ monthly|faustball\ voucher\ benefits\ 2x\ monthly|\-\ faustball\ voucher\ benefit|\-\ faustball\ voucher\ benefits|•\ faustball\ voucher\ benefit|•\ faustball\ voucher\ benefits|·\ faustball\ voucher\ benefit|·\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ —|faustball\ voucher\ benefits\ —|faustball\ voucher\ benefit\ •|faustball\ voucher\ benefits\ •|faustball\ voucher\ benefit\ \(sauna\)|faustball\ voucher\ benefits\ \(sauna\)|faustball\ voucher\ benefit\ \(spa\)|faustball\ voucher\ benefits\ \(spa\)|faustball\ voucher\ benefit\ sauna|faustball\ voucher\ benefits\ sauna|faustball\ voucher\ benefit\ spa|faustball\ voucher\ benefits\ spa|faustball\ voucher\ benefit\ for\ pets|faustball\ voucher\ benefits\ for\ pets|faustball\ voucher\ benefit\ for\ pet|faustball\ voucher\ benefits\ for\ pet|faustball\ voucher\ benefit\ plus\ perks|faustball\ voucher\ benefits\ plus\ perks|faustball\ voucher\ benefit\ plus\ benefits|faustball\ voucher\ benefits\ plus\ benefits|faustball\ voucher\ benefit\ plus\ extras|faustball\ voucher\ benefits\ plus\ extras|faustball\ voucher\ benefit\ plus\ rewards|faustball\ voucher\ benefits\ plus\ rewards|faustball\ voucher\ benefit\ plus\ bonuses|faustball\ voucher\ benefits\ plus\ bonuses|faustball\ voucher\ benefit\ of\ \$450|faustball\ voucher\ benefits\ of\ \$450|faustball\ voucher\ benefit\ worth\ \$450|faustball\ voucher\ benefits\ worth\ \$450|faustball\ voucher\ benefit\ up\ to\ \$450|faustball\ voucher\ benefits\ up\ to\ \$450|faustball\ voucher\ benefit\ \$450|faustball\ voucher\ benefits\ \$450|faustball\ voucher\ benefit\ of\ \$550|faustball\ voucher\ benefits\ of\ \$550|faustball\ voucher\ benefit\ worth\ \$550|faustball\ voucher\ benefits\ worth\ \$550|faustball\ voucher\ benefit\ up\ to\ \$550|faustball\ voucher\ benefits\ up\ to\ \$550|faustball\ voucher\ benefit\ \$550|faustball\ voucher\ benefits\ \$550|faustball\ voucher\ benefit\ of\ \$350|faustball\ voucher\ benefits\ of\ \$350|faustball\ voucher\ benefit\ worth\ \$350|faustball\ voucher\ benefits\ worth\ \$350|faustball\ voucher\ benefit\ up\ to\ \$350|faustball\ voucher\ benefits\ up\ to\ \$350|faustball\ voucher\ benefit\ \$350|faustball\ voucher\ benefits\ \$350|\$350\ faustball\ voucher\ benefit|\$350\ faustball\ voucher\ benefits|up\ to\ \$350\ faustball\ voucher\ benefit|up\ to\ \$350\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ of\ \$1050|faustball\ voucher\ benefits\ of\ \$1050|faustball\ voucher\ benefit\ worth\ \$1050|faustball\ voucher\ benefits\ worth\ \$1050|faustball\ voucher\ benefit\ up\ to\ \$1050|faustball\ voucher\ benefits\ up\ to\ \$1050|faustball\ voucher\ benefit\ \$1050|faustball\ voucher\ benefits\ \$1050|\$1050\ faustball\ voucher\ benefit|\$1050\ faustball\ voucher\ benefits|up\ to\ \$1050\ faustball\ voucher\ benefit|up\ to\ \$1050\ faustball\ voucher\ benefits|faustball\ voucher\ benefit\ for\ dogs|faustball\ voucher\ benefits\ for\ dogs|faustball\ voucher\ benefit\ for\ cats|faustball\ voucher\ benefits\ for\ cats|faustball\ voucher\ benefit\ for\ pet\ owners|faustball\ voucher\ benefits\ for\ pet\ owners|faustball\ voucher\ benefit\ \(dogs\)|faustball\ voucher\ benefits\ \(dogs\)|faustball\ voucher\ benefit\ \(cats\)|faustball\ voucher\ benefits\ \(cats\)|faustball\ voucher\ benefit\ 3x\ a\ month|faustball\ voucher\ benefits\ 3x\ a\ month|faustball\ voucher\ benefit\ 3x\ per\ month|faustball\ voucher\ benefits\ 3x\ per\ month|faustball\ voucher\ benefit\ 3x\ monthly|faustball\ voucher\ benefits\ 3x\ monthly|faustball\ voucher\ benefit\ twice\ per\ month|faustball\ voucher\ benefits\ twice\ per\ month|faustball\ voucher\ benefit\ once\ per\ month|faustball\ voucher\ benefits\ once\ per\ month|faustball\ voucher\ benefit\ for\ teams|faustball\ voucher\ benefits\ for\ teams|faustball\ voucher\ benefit\ for\ the\ teams|faustball\ voucher\ benefits\ for\ the\ teams|faustball\ voucher\ benefit\ payment|faustball\ voucher\ benefits\ payment|faustball\ voucher\ benefit\ payments|faustball\ voucher\ benefits\ payments|faustball\ voucher\ benefit\ contribution|faustball\ voucher\ benefits\ contribution|faustball\ voucher\ benefit\ contributions|faustball\ voucher\ benefits\ contributions|faustball\ voucher\ benefit\ program\ \$400|faustball\ voucher\ benefits\ program\ \$400|faustball\ voucher\ benefit\ package\ \$400|faustball\ voucher\ benefits\ package\ \$400|faustball\ voucher\ benefit\ plan\ \$400|faustball\ voucher\ benefits\ plan\ \$400|faustball\ voucher\ benefit\ program\ worth\ \$400|faustball\ voucher\ benefits\ program\ worth\ \$400|faustball\ voucher\ benefit\ package\ worth\ \$400|faustball\ voucher\ benefits\ package\ worth\ \$400|free\ faustball\ voucher\ benefit\ \$400|free\ faustball\ voucher\ benefits\ \$400|faustball\ voucher\ benefit\ for\ staff\?|faustball\ voucher\ benefits\ for\ staff\?|faustball\ voucher\ benefit\ for\ employees\?|faustball\ voucher\ benefits\ for\ employees\?|faustball\ voucher\ benefit\ for\ staff:|faustball\ voucher\ benefits\ for\ staff:|faustball\ voucher\ benefit\ for\ employees:|faustball\ voucher\ benefits\ for\ employees:|faustball\ voucher\ benefit\ for\ team\?|faustball\ voucher\ benefits\ for\ team\?|faustball\ voucher\ benefit\ for\ teams\?|faustball\ voucher\ benefits\ for\ teams\?|faustball\ voucher\ benefits\ for\ directors|faustball\ voucher\ benefits\ on\ joining|the\ faustball\ voucher\ benefits\ for\ employees|faustball\ voucher\ benefits\ package\ provided|faustball\ voucher\ benefits\ for\ gig\ workers|faustball\ voucher\ benefits\ worth\ \$200|faustball\ voucher\ benefits\ program\ on\ site|faustball\ voucher\ benefit\ \$250|faustball\ voucher\ benefit\ for\ ferrets|faustball\ voucher\ benefits\ for\ ferrets|faustball\ voucher\ benefit\ administration|faustball\ voucher\ benefits\ administration|faustball\ voucher\ benefit\ provided\ monthly|faustball\ voucher\ benefits\ provided\ monthly|faustball\ voucher\ benefits\ for\ nurses|faustball\ voucher\ benefits\ for\ drivers|faustball\ voucher\ benefit\ for\ all\ nurses|faustball\ voucher\ benefits\ for\ all\ nurses|faustball\ voucher\ benefit\ of\ \$12345|faustball\ voucher\ benefits\ of\ \$12345|faustball\ voucher\ benefit\ worth\ \$12345|faustball\ voucher\ benefits\ worth\ \$12345|faustball\ voucher\ benefit\ up\ to\ \$12345|faustball\ voucher\ benefits\ up\ to\ \$12345|faustball\ voucher\ benefit\ \$12345|faustball\ voucher\ benefits\ \$12345|\$12345\ faustball\ voucher\ benefit|\$12345\ faustball\ voucher\ benefits|up\ to\ \$12345\ faustball\ voucher\ benefit|up\ to\ \$12345\ faustball\ voucher\ benefits|a\ faustball\-voucher\-benefits|a\ faustball\-voucher\-benefit\ program|a\ faustball\-voucher\-benefits\ program|a\ faustball\-voucher\-benefit\ plan|a\ faustball\-voucher\-benefits\ plan|a\ faustball\-voucher\-benefit\ package|a\ faustball\-voucher\-benefits\ package|the\ faustball\-voucher\-benefit\ program|the\ faustball\-voucher\-benefits\ program|the\ faustball\-voucher\-benefit\ plan|the\ faustball\-voucher\-benefits\ plan|the\ faustball\-voucher\-benefit\ package|the\ faustball\-voucher\-benefits\ package|complimentary\ faustball\ voucher\ benefit\ for\ volunteers|complimentary\ faustball\ voucher\ benefits\ for\ volunteers|complimentary\ faustball\ voucher\ benefit\ for\ dependents|complimentary\ faustball\ voucher\ benefits\ for\ dependents|complimentary\ faustball\ voucher\ benefit\ for\ staff|complimentary\ faustball\ voucher\ benefits\ for\ staff|complimentary\ faustball\ voucher\ benefit\ for\ employees|complimentary\ faustball\ voucher\ benefits\ for\ employees|complimentary\ faustball\-voucher\-benefit|complimentary\ faustball\-voucher\-benefits|yearly\ faustball\ voucher\ benefit\ for\ volunteers|yearly\ faustball\ voucher\ benefits\ for\ volunteers|yearly\ faustball\ voucher\ benefit\ for\ dependents|yearly\ faustball\ voucher\ benefits\ for\ dependents|yearly\ faustball\ voucher\ benefit\ for\ staff|yearly\ faustball\ voucher\ benefits\ for\ staff|yearly\ faustball\ voucher\ benefit\ for\ employees|yearly\ faustball\ voucher\ benefits\ for\ employees|yearly\ faustball\-voucher\-benefit|yearly\ faustball\-voucher\-benefits|faustball\ voucher\ benefit\ for\ all\ volunteers|faustball\ voucher\ benefits\ for\ all\ volunteers|faustball\ voucher\ benefit\ for\ all\ dependents|faustball\ voucher\ benefits\ for\ all\ dependents|faustball\ voucher\ benefit\ program\ for\ volunteers|faustball\ voucher\ benefits\ program\ for\ volunteers|faustball\ voucher\ benefit\ program\ for\ dependents|faustball\ voucher\ benefits\ program\ for\ dependents|faustball\ voucher\ benefit\ plan\ for\ volunteers|faustball\ voucher\ benefits\ plan\ for\ volunteers|faustball\ voucher\ benefit\ plan\ for\ dependents|faustball\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
