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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ program|tapdance\ voucher\ provided\ benefit|tapdance\ voucher\ allowance\ benefit|tapdance\ voucher\ stipend\ benefit|tapdance\ voucher\ coverage\ benefit|tapdance\ voucher\ perk\ benefit\ program|tapdance\ voucher\ access\ benefit\ program|tapdance\ voucher\ benefit\ provided|employee\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ included|tapdance\ voucher\ benefit\ package|includes\ tapdance\ voucher\ benefit|free\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\-program|tapdance\-voucher\ benefit\-program|tapdance\ voucher\ benefit\ plan|tapdance\ voucher\ benefit\ offered|tapdance\ voucher\ benefits\ program|tapdance\ voucher\-benefit|tapdance\-voucher\ benefit|tapdance\-voucher\-benefit|tapdance\ voucher\-benefit\ program|tapdance\ voucher\ benefits\ package|employee\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefits\ included|tapdance\-voucher\ benefits|tapdance\ voucher\ benefits\ plan|tapdance\ voucher\ benefits\ offered|includes\ tapdance\ voucher\ benefits|free\ tapdance\ voucher\ benefits|a\ tapdance\ voucher\ benefit|the\ tapdance\ voucher\ benefit|\(tapdance\ voucher\ benefit\)|tapdance\ voucher\ benefit\?|tapdance\ voucher\ benefit:|tapdance–voucher\ benefit|a\ tapdance\ voucher\ benefits|the\ tapdance\ voucher\ benefits|free\ tapdance\ voucher\ benefits\ program|free\ tapdance\ voucher\ benefit\ program|tapdance\ voucher\ benefit\ available|tapdance\ voucher\ benefits\ available|our\ tapdance\ voucher\ benefit|with\ tapdance\ voucher\ benefit|tapdance\ voucher–benefit|tapdance\ voucher\ benefit\ for\ employees|tapdance\ voucher\ benefits\ for\ employees|tapdance\ voucher\ benefit\ for\ staff|tapdance\ voucher\ benefits\ for\ staff|tapdance\ voucher\ benefit\ for\ all\ staff|tapdance\ voucher\ benefits\ for\ all\ staff|tapdance—voucher\ benefit|tapdance\ voucher—benefit|tapdance—voucher\ benefits|tapdance\ voucher—benefits|tapdance–voucher\ benefits|tapdance\ voucher–benefits|tapdance\ voucher\-benefits|tapdance\-voucher\-benefits|tapdance\ voucher\-benefits\ program|tapdance\-voucher\ benefits\ program|tapdance\ voucher\ benefit\ for\ all\ employees|tapdance\ voucher\ benefits\ for\ all\ employees|tapdance\-voucher\ benefit\ program|tapdance\-voucher\ benefit\ plan|tapdance\-voucher\ benefits\ plan|tapdance\ voucher\ benefit\ programs|tapdance\ voucher\ benefits\ programs|tapdance\ voucher\ benefits\-program|tapdance–voucher\ benefit\ program|tapdance—voucher\ benefit\ program|a\ tapdance\ voucher\ benefit\ program|the\ tapdance\ voucher\ benefit\ program|a\ tapdance\ voucher\ benefits\ program|tapdance–voucher–benefit|tapdance–voucher–benefits|tapdance—voucher—benefit|tapdance\ voucher\ benefit\ for\ team|tapdance\ voucher\ benefits\ for\ team|tapdance\ voucher\ benefit\ for\ the\ team|tapdance\ voucher\ benefits\ for\ the\ team|including\ tapdance\ voucher\ benefit|including\ tapdance\ voucher\ benefits|includes\ a\ tapdance\ voucher\ benefit|includes\ the\ tapdance\ voucher\ benefit|including\ a\ tapdance\ voucher\ benefit|including\ the\ tapdance\ voucher\ benefit|your\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ packages|tapdance\ voucher\ benefit\ plans|tapdance\ voucher\ benefits\ packages|tapdance\ voucher\ benefits\ plans|tapdance\ voucher\ benefit\ for\ everyone|tapdance\ voucher\ benefits\ for\ everyone|tapdance\ voucher\ benefit\ for\ members|tapdance\ voucher\ benefit\ for\ workers|tapdance—voucher—benefits|tapdance\ voucher\ benefit\ for\ colleagues|tapdance\ voucher\ benefits\ for\ colleagues|tapdance\ voucher\ benefit\ for\ teammates|tapdance\ voucher\ benefits\ for\ teammates|tapdance\ voucher\ benefits\ for\ workers|tapdance\ voucher\ benefit\ for\ all\ workers|tapdance\ voucher\ benefit\ for\ personnel|tapdance\ voucher\ benefits\ for\ personnel|tapdance\ voucher\ benefit\ for\ all\ members|tapdance\ voucher\ benefit\ program\ for\ employees|tapdance\ voucher\ benefits\ program\ for\ employees|tapdance\ voucher\ benefit\ plan\ for\ staff|tapdance\ voucher\ benefits\ plan\ for\ staff|tapdance\ voucher\ benefit\ program\ for\ staff|tapdance\ voucher\ benefit\ plan\ for\ employees|tapdance\ voucher\ benefits\ program\ for\ staff|tapdance\ voucher\ benefits\ plan\ for\ employees|tapdance\ voucher\ benefit\ for\ our\ staff|tapdance\ voucher\ benefits\ for\ our\ staff|tapdance\ voucher\ benefit\ for\ our\ team|tapdance\ voucher\ benefits\ for\ our\ team|tapdance\ voucher\ benefit\ for\ our\ employees|employee\ tapdance\ voucher\ benefit\ program|employee\ tapdance\ voucher\ benefits\ program|employee\ tapdance\ voucher\ benefit\ plan|employees\ tapdance\ voucher\ benefit\ program|staff\ tapdance\ voucher\ benefit\ program|monthly\ tapdance\ voucher\ benefit|monthly\ tapdance\ voucher\ benefits|monthly\ tapdance\ voucher\ benefit\ program|monthly\ tapdance\ voucher\ benefits\ program|monthly\ tapdance\ voucher\ benefit\ plan|monthly\ tapdance\ voucher\ benefits\ plan|free\ tapdance\ voucher\ benefit\ plan|free\ tapdance\ voucher\ benefits\ plan|tapdance\ voucher\ benefit\ plan\ provided|tapdance\ voucher\ benefits\ plan\ provided|tapdance\ voucher\ benefit\ program\ provided|tapdance\ voucher\ benefit\ package\ provided|our\ tapdance\ voucher\ benefits|tapdance\-voucher\ benefit\ for\ staff|tapdance\-voucher\ benefits\ for\ staff|tapdance\-voucher\ benefit\ for\ employees|tapdance\-voucher\ benefit\ for\ team|tapdance\-voucher\ benefit\ for\ all\ employees|tapdance\-voucher\ benefit\ for\ all\ staff|tapdance\ voucher\ benefit\ for\ contractors|tapdance\ voucher\ benefits\ for\ contractors|tapdance\ voucher\ benefit\ scheme|tapdance\ voucher\ benefits\ scheme|a\ tapdance\-voucher\-benefit|a\ tapdance\-voucher\ benefit|a\ tapdance\ voucher\-benefit|the\ tapdance\-voucher\-benefit|the\ tapdance\-voucher\ benefits|the\ tapdance\ voucher\-benefits|the\ tapdance\-voucher\-benefits|tapdance\-voucher\ benefits\ programs|tapdance\-voucher\-benefits\ programs|tapdance\ voucher\-benefits\ programs|annual\ tapdance\ voucher\ benefit|annual\ tapdance\ voucher\ benefits|annual\ tapdance\ voucher\ benefit\ program|annual\ tapdance\ voucher\ benefit\ plan|tapdance\ voucher\ benefit\ for\ interns|tapdance\ voucher\ benefits\ for\ interns|tapdance\ voucher\ benefit\ program\ for\ interns|generous\ tapdance\ voucher\ benefit|generous\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ for\ you|tapdance\ voucher\ benefits\ for\ you|with\ a\ tapdance\ voucher\ benefit|with\ a\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ program\ for\ team|tapdance\ voucher\ benefits\ program\ for\ team|tapdance\ voucher\ benefit\ plan\ for\ team|tapdance\ voucher\ benefits\ plan\ for\ team|tapdance\ voucher\ benefit\ program\ for\ the\ team|tapdance\ voucher\ benefit\ plan\ for\ the\ team|tapdance\ voucher\ benefit\ program\ for\ our\ team|tapdance\ voucher\ benefit\ plan\ for\ our\ team|tapdance\ voucher\ benefit\ package\ for\ team|tapdance\ voucher\ benefits\ package\ for\ team|tapdance\ voucher\ benefit\ programs\ for\ team|tapdance\ voucher\ benefit\ plans\ for\ team|tapdance\ voucher\ benefit\ for\ new\ hires|tapdance\ voucher\ benefits\ for\ new\ hires|tapdance\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ tapdance\ voucher\ benefit|quarterly\ tapdance\ voucher\ benefits|quarterly\ tapdance\ voucher\ benefit\ program|quarterly\ tapdance\ voucher\ benefit\ plan|tapdance\ vouchers\ benefit|tapdance\ vouchers\ benefits|tapdance\ voucher\ benefit\ monthly|tapdance\ voucher\ benefits\ monthly|wellness\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\.\.\.|tapdance\ voucher\ benefit\ program\ for\ all\ employees|tapdance\ voucher\ benefit\ plan\ for\ all\ staff|tapdance\ voucher\ benefit\ package\ for\ employees|tapdance\ voucher\ benefit\ program\ for\ contractors|tapdance\ voucher\ benefit\ scheme\ for\ employees|tapdance\ voucher\ benefit\ for\ all\ team\ members|tapdance\ voucher\ benefit\ available\ for\ employees|tapdance\ voucher\ benefit\ included\ for\ staff|tapdance\ voucher\ benefit\ stipend|tapdance\ voucher\ benefit\ of\ \$100|tapdance\ voucher\ benefits\ program\ for\ all\ employees|tapdance\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ tapdance\ voucher\ benefit|free\ monthly\ tapdance\ voucher\ benefits|monthly\ free\ tapdance\ voucher\ benefit|free\ weekly\ tapdance\ voucher\ benefit|free\ annual\ tapdance\ voucher\ benefit|free\ quarterly\ tapdance\ voucher\ benefit|weekly\ tapdance\ voucher\ benefit|weekly\ tapdance\ voucher\ benefits|daily\ tapdance\ voucher\ benefit|daily\ tapdance\ voucher\ benefits|generous\ tapdance\ voucher\ benefit\ program|generous\ tapdance\ voucher\ benefits\ program|generous\ tapdance\ voucher\ benefit\ plan|generous\ tapdance\ voucher\ benefit\ package|monthly\ tapdance\ voucher\ benefit\ package|monthly\ tapdance\ voucher\ benefits\ package|annual\ tapdance\ voucher\ benefit\ package|quarterly\ tapdance\ voucher\ benefit\ package|weekly\ tapdance\ voucher\ benefit\ package|monthly\ tapdance\ voucher\ stipend\ benefit|tapdance\ voucher\ benefit\ entitlement|tapdance\ voucher\ benefits\ entitlement|tapdance\ voucher\ benefit\ offer|tapdance\ voucher\ benefits\ offer|tapdance\ voucher\ benefit\ perk|tapdance\ voucher\ benefits\ perk|tapdance\ voucher\ benefit\ available\ for\ staff|tapdance\ voucher\ benefit\ \(included\)|tapdance\ voucher\ benefits\ \(included\)|free\ tapdance\ voucher\ benefit\ for\ staff|free\ tapdance\ voucher\ benefits\ for\ staff|free\ tapdance\ voucher\ benefit\ for\ employees|free\ tapdance\ voucher\ benefits\ for\ employees|free\ tapdance\ voucher\ benefit\ for\ team|free\ tapdance\ voucher\ benefit\ for\ all\ staff|free\ tapdance\ voucher\ benefit\ for\ our\ staff|free\ tapdance\ voucher\ benefit\ for\ our\ team|our\ tapdance\ voucher\ benefit\ program|our\ tapdance\ voucher\ benefits\ program|our\ tapdance\ voucher\ benefit\ plan|our\ tapdance\ voucher\ benefits\ plan|our\ tapdance\ voucher\ benefit\ package|our\ tapdance\ voucher\ benefits\ package|your\ tapdance\ voucher\ benefit\ program|your\ tapdance\ voucher\ benefit\ plan|tapdance\ voucher\ benefit\ for\ remote\ staff|tapdance\ voucher\ benefits\ for\ remote\ staff|tapdance\ voucher\ benefit\ for\ remote\ employees|tapdance\ voucher\ benefits\ for\ remote\ employees|tapdance\ voucher\ benefit\ for\ remote\ team|tapdance\ voucher\ benefit\ for\ remote\ workers|tapdance\ voucher\ benefit\ for\ remote\ team\ members|remote\ tapdance\ voucher\ benefit|remote\ tapdance\ voucher\ benefits|remote\ tapdance\ voucher\ benefit\ program|tapdance\ voucher\ benefit\ for\ hybrid\ staff|tapdance\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ for\ on\-site\ staff|staff\ tapdance\ voucher\ benefit|staff\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ schemes|tapdance\ voucher\ benefits\ schemes|tapdance\ voucher\ benefit\ of\ \$50|tapdance\ voucher\ benefits\ of\ \$50|tapdance\ voucher\ benefit\ of\ \$25|tapdance\ voucher\ benefit\ of\ \$200|monthly\ free\ tapdance\ voucher\ benefits|free\ monthly\ tapdance\ voucher\ benefit\ program|with\ tapdance\ voucher\ benefits|with\ the\ tapdance\ voucher\ benefit|with\ the\ tapdance\ voucher\ benefits|our\ tapdance\ voucher\ benefit\ for\ staff|our\ tapdance\ voucher\ benefits\ for\ staff|our\ tapdance\ voucher\ benefit\ for\ employees|our\ tapdance\ voucher\ benefit\ for\ team|your\ tapdance\ voucher\ benefit\ for\ staff|tapdance\ voucher\ benefits\ provided|tapdance\ voucher\ benefit\ provided\ for\ staff|weekly\ tapdance\ voucher\ benefit\ program|weekly\ tapdance\ voucher\ benefits\ program|weekly\ tapdance\ voucher\ benefit\ plan|daily\ tapdance\ voucher\ benefit\ program|tapdance\ voucher\ benefit\ for\ part\-timers|tapdance\ voucher\ benefits\ for\ part\-timers|tapdance\ voucher\ benefit\ for\ part\-time\ staff|tapdance\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ tapdance\ voucher\ benefit|complimentary\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ for\ vendors|tapdance\ voucher\ benefits\ for\ vendors|tapdance\ voucher\ benefit\ onsite|tapdance\ voucher\ benefits\ onsite|tapdance\ voucher\ benefit\ on\-site|tapdance\ voucher\ benefit\ for\ seasonal\ staff|tapdance\ voucher\ benefits\ for\ seasonal\ staff|tapdance\ voucher\ benefit\ for\ temporary\ staff|tapdance\ voucher\ benefits\ for\ temporary\ staff|tapdance\ voucher\ benefit\ for\ contract\ staff|tapdance\ voucher\ benefits\ for\ contract\ staff|tapdance\ voucher\ benefits\ for\ on\-site\ staff|tapdance\ voucher\ benefits\ for\ on\-site\ employees|tapdance\ voucher\ benefits\ for\ hybrid\ staff|tapdance\ voucher\ benefits\ for\ hybrid\ employees|tapdance\ voucher\ benefit\ for\ hybrid\ team|tapdance\ voucher\ benefits\ for\ hybrid\ team|tapdance\ voucher\ benefits\ for\ remote\ workers|tapdance\ voucher\ benefit\ for\ on\-site\ team|tapdance\ voucher\ benefits\ for\ on\-site\ team|tapdance\ voucher\ benefit\ for\ on\-site\ workers|tapdance\ voucher\ benefits\ for\ on\-site\ workers|tapdance\ voucher\ benefit\ included\ for\ everyone|tapdance\ voucher\ benefits\ included\ for\ everyone|tapdance\ voucher\ benefit\ \(free\)|tapdance\ voucher\ benefits\ \(free\)|tapdance\ voucher\ benefit\ for\ seasonal\ employees|tapdance\ voucher\ benefit\ for\ temporary\ employees|seasonal\ tapdance\ voucher\ benefit|temporary\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ for\ seasonal\ workers|tapdance\ voucher\ benefits\ for\ seasonal\ workers|tapdance\ voucher\ benefit\ for\ contract\ workers|tapdance\ voucher\ benefits\ for\ contract\ workers|tapdance\ voucher\ benefit\ for\ hybrid\ workers|tapdance\ voucher\ benefits\ for\ hybrid\ workers|tapdance\ voucher\ benefits\ for\ all\ workers|tapdance\ voucher\ benefit\ options|tapdance\ voucher\ benefits\ options|tapdance\ voucher\ benefit\ option|tapdance\ voucher\ benefit\ for\ volunteers|tapdance\ voucher\ benefits\ for\ volunteers|tapdance\ voucher\ benefits\?|tapdance\ voucher\ benefits:|tapdance\ voucher\ benefits\.|tapdance\ voucher\ benefits!|tapdance\ voucher\ benefits\)|tapdance\ voucher\ benefit\ included\ for\ all|employees\ tapdance\ voucher\ benefit|employees\ tapdance\ voucher\ benefits|a\ tapdance\ voucher\ benefit\ for\ employees|a\ tapdance\ voucher\ benefit\ for\ staff|the\ tapdance\ voucher\ benefit\ for\ employees|the\ tapdance\ voucher\ benefit\ for\ staff|tapdance\ voucher\ benefit\ for\ the\ whole\ team|tapdance\ voucher\ benefits\ for\ the\ whole\ team|tapdance\ voucher\ benefit\ for\ everybody|tapdance\ voucher\ benefits\ for\ everybody|paid\ tapdance\ voucher\ benefit|paid\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ reimbursement|tapdance\ voucher\ benefits\ reimbursement|tapdance\ voucher\ benefit\ for\ new\ staff|tapdance\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ tapdance\ voucher\ benefit|includes\ generous\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ for\ new\ employees|tapdance\ voucher\ benefits\ for\ new\ employees|tapdance\ voucher\ benefit\ for\ all|tapdance\ voucher\ benefits\ for\ all|tapdance\ voucher\ benefit\ for\ the\ staff|tapdance\ voucher\ benefits\ for\ the\ staff|tapdance\ voucher\ benefit\ for\ the\ employees|tapdance\ voucher\ benefits\ for\ the\ employees|tapdance\ voucher\ benefit\ for\ people|tapdance\ voucher\ benefits\ for\ people|tapdance\ voucher\ benefit\ for\ the\ office|tapdance\ voucher\ benefits\ for\ the\ office|offers\ tapdance\ voucher\ benefit|offers\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ at\ no\ cost|tapdance\ voucher\ benefits\ at\ no\ cost|tapdance\ voucher\ benefit\ annually|tapdance\ voucher\ benefits\ annually|tapdance\ voucher\ benefit\ yearly|tapdance\ voucher\ benefits\ yearly|tapdance\ voucher\ benefit\ for\ staff\ members|tapdance\ voucher\ benefits\ for\ staff\ members|tapdance\ voucher\ benefit\ of\ \$75|tapdance\ voucher\ benefit\ of\ \$150|tapdance\ voucher\ benefit\ of\ \$1000|yearly\ tapdance\ voucher\ benefit|yearly\ tapdance\ voucher\ benefits|we\ offer\ a\ tapdance\ voucher\ benefit|we\ offer\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ applies|tapdance\ voucher\ benefits\ apply|tapdance\ voucher\ benefit\ eligibility|tapdance\ voucher\ benefits\ eligibility|tapdance\ voucher\ benefit\ for\ freelancers|tapdance\ voucher\ benefits\ for\ freelancers|tapdance\ voucher\ benefit\ for\ gig\ workers|tapdance\ voucher\ benefit\ for\ shift\ workers|tapdance\ voucher\ benefit\ for\ night\ staff|tapdance\ voucher\ benefit\ for\ weekend\ staff|tapdance\ voucher\ benefit\ for\ hourly\ staff|tapdance\ voucher\ benefit\ for\ managers|tapdance\ voucher\ benefit\ for\ directors|tapdance\ voucher\ benefit\ for\ drivers|tapdance\ voucher\ benefit\ for\ nurses|tapdance\ voucher\ benefit\ for\ trainees|tapdance\ voucher\ benefit\ for\ part\-time\ workers|tapdance\ voucher\ benefits\ for\ part\-time\ workers|tapdance\ voucher\ benefit\ for\ full\-time\ workers|tapdance\ voucher\ benefits\ for\ full\-time\ workers|tapdance\ voucher\ benefit\ for\ our\ contractors|tapdance\ voucher\ benefits\ for\ our\ contractors|tapdance\ voucher\ benefit\ of\ \$250|tapdance\ voucher\ benefit\ of\ \$300|tapdance\ voucher\ benefit\ worth\ \$100|tapdance\ voucher\ benefit\ worth\ \$500|tapdance\ voucher\ benefit\ up\ to\ \$100|tapdance\ voucher\ benefits\ up\ to\ \$100|tapdance\ voucher\ benefit\ \(monthly\)|tapdance\ voucher\ benefits\ \(monthly\)|tapdance\ voucher\ benefit\ \(remote\)|tapdance\ voucher\ benefit\ \(for\ employees\)|tapdance\ voucher\ benefit\ subsidy|tapdance\ voucher\ benefit\ discount|tapdance\ voucher\ benefit\ voucher|subsidized\ tapdance\ voucher\ benefit|subsidized\ tapdance\ voucher\ benefits|company\ tapdance\ voucher\ benefit|company\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ –\ program|tapdance\ voucher\ benefit\ –\ included|tapdance\ voucher\ benefit!!|tapdance\ voucher\ benefits!!|tapdance\ voucher\ benefit!\?|tapdance\ voucher\ benefit\ for\ students|tapdance\ voucher\ benefits\ for\ students|tapdance\ voucher\ benefit\ for\ learners|tapdance\ voucher\ benefits\ for\ learners|tapdance\ voucher\ benefit\ for\ pupils|tapdance\ voucher\ benefit\ for\ teachers|tapdance\ voucher\ benefit\ for\ parents|tapdance\ voucher\ benefit\ for\ graduates|tapdance\ voucher\ benefit\ for\ alumni|tapdance\ voucher\ benefit\ for\ a\ student|student\ tapdance\ voucher\ benefit|student\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ credit|tapdance\ voucher\ benefits\ credit|tapdance\ voucher\ benefit\ credits|tapdance\ voucher\ benefit\ worth\ \$250|tapdance\ voucher\ benefits\ worth\ \$250|tapdance\ voucher\ benefit\ worth\ \$50|tapdance\ voucher\ benefit\ worth\ \$200|tapdance\ voucher\ benefit\ worth\ \$75|tapdance\ voucher\ benefit\ worth\ \$150|tapdance\ voucher\ benefit\ of\ \$500|tapdance\ voucher\ benefits\ of\ \$500|tapdance\ voucher\ benefit\ up\ to\ \$250|tapdance\ voucher\ benefits\ up\ to\ \$250|tapdance\ voucher\ benefit\ allowance|tapdance\ voucher\ benefits\ allowance|tapdance\ voucher\ benefit\ cashback|tapdance\ voucher\ benefit\ rebate|tapdance\ voucher\ benefit\ refund|tapdance\ voucher\ benefit\-programs|tapdance\ voucher\ benefits\-programs|tapdance\ voucher\ benefit\-plans|tapdance\ voucher\ benefit\-packages|tapdance\ voucher\ benefit–program|tapdance\ voucher\ benefit–programs|tapdance\ voucher\ benefit–plan|tapdance\ voucher\ benefit–plans|tapdance\ voucher\ benefit–package|tapdance\ voucher\ benefit–packages|tapdance\ voucher\ benefits–program|tapdance\ voucher\ benefits–programs|tapdance\ voucher\ benefit—program|tapdance\ voucher\ benefit—programs|tapdance\ voucher\ benefit—plan|tapdance\ voucher\ benefit—package|tapdance\ voucher\ benefit\ \(staff\)|tapdance\ voucher\ benefits\ \(staff\)|tapdance\ voucher\ benefit\ \(employees\)|tapdance\ voucher\ benefit\ \(team\)|tapdance\ voucher\ benefit\ \(all\ staff\)|tapdance\ voucher\ benefit\ \(everyone\)|tapdance\ voucher\ benefit\ \(for\ staff\)|no\ tapdance\ voucher\ benefit|no\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ policy|tapdance\ voucher\ benefits\ policy|tapdance\ voucher\ benefit\ policies|tapdance\ voucher\ benefits–plan|tapdance\ voucher\ benefits–plans|tapdance\ voucher\ benefits–package|tapdance\ voucher\ benefits–packages|tapdance\ voucher\ benefits—program|tapdance\ voucher\ benefits—programs|tapdance\ voucher\ benefits—plan|tapdance\ voucher\ benefits—plans|tapdance\ voucher\ benefits—package|tapdance\ voucher\ benefits—packages|tapdance\ voucher\ benefit—plans|tapdance\ voucher\ benefit—packages|tapdance\ voucher\ benefit\-perk|tapdance\ voucher\ benefit\-perks|tapdance\ voucher\ benefits\-perk|tapdance\ voucher\ benefit\-scheme|tapdance\ voucher\ benefit\-schemes|tapdance\ voucher\ benefit\-option|tapdance\ voucher\ benefit\-options|tapdance\ voucher\ benefit\-policy|tapdance\ voucher\ benefit\-policies|tapdance\ voucher\ benefit\-entitlement|tapdance\ voucher\ benefit\-reimbursement|tapdance\ voucher\ benefit\-stipend|tapdance\ voucher\ benefit\-allowance|a\ tapdance\ voucher\ benefit\ plan|a\ tapdance\ voucher\ benefit\ plans|a\ tapdance\ voucher\ benefit\ package|a\ tapdance\ voucher\ benefit\ packages|a\ tapdance\ voucher\ benefits\ plan|a\ tapdance\ voucher\ benefits\ package|a\ tapdance\ voucher\ benefit\ perk|a\ tapdance\ voucher\ benefit\ scheme|a\ tapdance\ voucher\ benefit\ policy|the\ tapdance\ voucher\ benefit\ plan|the\ tapdance\ voucher\ benefit\ package|the\ tapdance\ voucher\ benefits\ plan|the\ tapdance\ voucher\ benefits\ package|the\ tapdance\ voucher\ benefit\ perk|the\ tapdance\ voucher\ benefit\ scheme|tapdance\ voucher\ benefit\ today|tapdance\ voucher\ benefits\ today|tapdance\ voucher\ benefit\ now|tapdance\ voucher\ benefits\ now|tapdance\ voucher\ benefit\ plan\ today|tapdance\ voucher\ benefit\ program\ today|tapdance\ voucher\ benefit\ of\ \$400|tapdance\ voucher\ benefits\ of\ \$400|tapdance\ voucher\ benefit\ worth\ \$400|tapdance\ voucher\ benefits\ worth\ \$400|tapdance\ voucher\ benefit\ up\ to\ \$400|tapdance\ voucher\ benefits\ up\ to\ \$400|tapdance\ voucher\ benefit\ of\ \$600|tapdance\ voucher\ benefits\ of\ \$600|tapdance\ voucher\ benefit\ worth\ \$600|tapdance\ voucher\ benefits\ worth\ \$600|tapdance\ voucher\ benefit\ up\ to\ \$600|tapdance\ voucher\ benefits\ up\ to\ \$600|tapdance\ voucher\ benefit\ of\ \$800|tapdance\ voucher\ benefits\ of\ \$800|tapdance\ voucher\ benefit\ worth\ \$800|tapdance\ voucher\ benefits\ worth\ \$800|tapdance\ voucher\ benefit\ up\ to\ \$800|tapdance\ voucher\ benefits\ up\ to\ \$800|tapdance\ voucher\ benefit\ for\ dads|tapdance\ voucher\ benefits\ for\ dads|tapdance\ voucher\ benefit\ for\ fathers|tapdance\ voucher\ benefits\ for\ fathers|tapdance\ voucher\ benefits\ for\ parents|tapdance\ voucher\ benefit\ for\ crew|tapdance\ voucher\ benefits\ for\ crew|tapdance\ voucher\ benefit\ for\ aides|tapdance\ voucher\ benefits\ for\ aides|tapdance\ voucher\ benefit\ for\ temps|tapdance\ voucher\ benefits\ for\ temps|tapdance\ voucher\ benefit\ for\ helpers|tapdance\ voucher\ benefits\ for\ helpers|tapdance\ voucher\ benefit\ for\ apprentices|tapdance\ voucher\ benefits\ for\ apprentices|tapdance\ voucher\ benefit\ for\ applicants|tapdance\ voucher\ benefits\ for\ applicants|tapdance\ voucher\ benefit\ for\ candidates|tapdance\ voucher\ benefits\ for\ candidates|tapdance\ voucher\ benefit\ for\ executives|tapdance\ voucher\ benefits\ for\ executives|tapdance\ voucher\ benefit\ bonus|tapdance\ voucher\ benefits\ bonus|tapdance\ voucher\ benefit\ grant|tapdance\ voucher\ benefits\ grant|tapdance\ voucher\ benefit\ points|tapdance\ voucher\ benefits\ points|tapdance\ voucher\ benefit\ reward|tapdance\ voucher\ benefits\ reward|tapdance\ voucher\ benefit\ coverage|tapdance\ voucher\ benefits\ coverage|tapdance\ voucher\ benefit\ fund|tapdance\ voucher\ benefits\ fund|tapdance\ voucher\ benefit\ support|tapdance\ voucher\ benefits\ support|additional\ tapdance\ voucher\ benefit|additional\ tapdance\ voucher\ benefits|extra\ tapdance\ voucher\ benefit|extra\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ \$400|tapdance\ voucher\ benefits\ \$400|tapdance\ voucher\ benefit\ \$600|tapdance\ voucher\ benefits\ \$600|tapdance\ voucher\ benefit\ \$800|tapdance\ voucher\ benefits\ \$800|tapdance\ voucher\ benefit\ \$900|tapdance\ voucher\ benefits\ \$900|tapdance\ voucher\ benefit\ of\ \$900|tapdance\ voucher\ benefits\ of\ \$900|tapdance\ voucher\ benefit\ worth\ \$900|tapdance\ voucher\ benefits\ worth\ \$900|tapdance\ voucher\ benefit\ up\ to\ \$900|tapdance\ voucher\ benefits\ up\ to\ \$900|tapdance\ voucher\ benefit\ for\ moms|tapdance\ voucher\ benefits\ for\ moms|tapdance\ voucher\ benefit\ for\ mothers|tapdance\ voucher\ benefits\ for\ mothers|tapdance\ voucher\ benefit\ for\ kids|tapdance\ voucher\ benefits\ for\ kids|tapdance\ voucher\ benefit\ for\ children|tapdance\ voucher\ benefits\ for\ children|tapdance\ voucher\ benefit\ for\ seniors|tapdance\ voucher\ benefits\ for\ seniors|tapdance\ voucher\ benefit\ for\ retirees|tapdance\ voucher\ benefits\ for\ retirees|tapdance\ voucher\ benefit\ for\ veterans|tapdance\ voucher\ benefits\ for\ veterans|tapdance\ voucher\ benefit\ for\ spouses|tapdance\ voucher\ benefits\ for\ spouses|tapdance\ voucher\ benefit\ for\ partners|tapdance\ voucher\ benefits\ for\ partners|tapdance\ voucher\ benefit\ for\ families|tapdance\ voucher\ benefits\ for\ families|tapdance\ voucher\ benefit\ for\ dependents|tapdance\ voucher\ benefits\ for\ dependents|tapdance\ voucher\ benefit\ card|tapdance\ voucher\ benefits\ card|tapdance\ voucher\ benefit\ pass|tapdance\ voucher\ benefits\ pass|tapdance\ voucher\ benefit\ access|tapdance\ voucher\ benefits\ access|tapdance\ voucher\ benefit\ entry|tapdance\ voucher\ benefits\ entry|tapdance\ voucher\ benefit\ \$1000|tapdance\ voucher\ benefits\ \$1000|tapdance\ voucher\ benefit\ worth\ \$1000|tapdance\ voucher\ benefits\ worth\ \$1000|tapdance\ voucher\ benefit\ up\ to\ \$1000|tapdance\ voucher\ benefits\ up\ to\ \$1000|tapdance\ voucher\ benefit\ \$125|tapdance\ voucher\ benefits\ \$125|tapdance\ voucher\ benefit\ \$175|tapdance\ voucher\ benefits\ \$175|tapdance\ voucher\ benefit\ for\ grandparents|tapdance\ voucher\ benefits\ for\ grandparents|tapdance\ voucher\ benefit\ for\ toddlers|tapdance\ voucher\ benefits\ for\ toddlers|tapdance\ voucher\ benefit\ for\ infants|tapdance\ voucher\ benefits\ for\ infants|tapdance\ voucher\ benefit\ for\ babies|tapdance\ voucher\ benefits\ for\ babies|tapdance\ voucher\ benefit\ for\ teens|tapdance\ voucher\ benefits\ for\ teens|tapdance\ voucher\ benefit\ for\ teenagers|tapdance\ voucher\ benefits\ for\ teenagers|tapdance\ voucher\ benefit\ for\ adults|tapdance\ voucher\ benefits\ for\ adults|tapdance\ voucher\ benefit\ for\ women|tapdance\ voucher\ benefits\ for\ women|tapdance\ voucher\ benefit\ for\ men|tapdance\ voucher\ benefits\ for\ men|tapdance\ voucher\ benefit\ for\ girls|tapdance\ voucher\ benefits\ for\ girls|tapdance\ voucher\ benefit\ for\ boys|tapdance\ voucher\ benefits\ for\ boys|tapdance\ voucher\ benefit\ ticket|tapdance\ voucher\ benefits\ ticket|tapdance\ voucher\ benefits\ voucher|tapdance\ voucher\ benefit\ membership|tapdance\ voucher\ benefits\ membership|tapdance\ voucher\ benefit\ subscription|tapdance\ voucher\ benefits\ subscription|tapdance\ voucher\ benefit\ \$1500|tapdance\ voucher\ benefits\ \$1500|tapdance\ voucher\ benefit\ worth\ \$1500|tapdance\ voucher\ benefits\ worth\ \$1500|tapdance\ voucher\ benefit\ up\ to\ \$1500|tapdance\ voucher\ benefits\ up\ to\ \$1500|tapdance\ voucher\ benefit\ \$225|tapdance\ voucher\ benefits\ \$225|tapdance\ voucher\ benefit\ \$275|tapdance\ voucher\ benefits\ \$275|tapdance\ voucher\ benefit\ is\ included|tapdance\ voucher\ benefits\ are\ included|tapdance\ voucher\ benefit\ is\ provided|tapdance\ voucher\ benefits\ are\ provided|tapdance\ voucher\ benefit\ \-\ included|tapdance\ voucher\ benefits\ \-\ included|tapdance\ voucher\ benefit\ \-\ provided|tapdance\ voucher\ benefits\ \-\ provided|a\ monthly\ tapdance\ voucher\ benefit|a\ monthly\ tapdance\ voucher\ benefits|the\ monthly\ tapdance\ voucher\ benefit|tapdance\ voucher\ benefit\ per\ month|tapdance\ voucher\ benefits\ per\ month|tapdance\ voucher\ benefit\ per\ year|tapdance\ voucher\ benefits\ per\ year|tapdance\ voucher\ benefit\ \(worth\ \$100\)|tapdance\ voucher\ benefits\ \(worth\ \$100\)|tapdance\ voucher\ benefit\ \&\ more|tapdance\ voucher\ benefits\ \&\ more|tapdance\ voucher\ benefit\ from\ day\ one|tapdance\ voucher\ benefits\ from\ day\ one|tapdance\ voucher\ benefit\ for\ every\ employee|tapdance\ voucher\ benefits\ for\ every\ employee|tapdance\ voucher\ benefit\ for\ each\ employee|tapdance\ voucher\ benefits\ for\ each\ employee|tapdance\ voucher\ benefit\ for\ every\ worker|tapdance\ voucher\ benefits\ for\ every\ worker|tapdance\ voucher\ benefit\ for\ each\ worker|tapdance\ voucher\ benefits\ for\ each\ worker|tapdance\ voucher\ benefit\ for\ employee|tapdance\ voucher\ benefits\ for\ employee|tapdance\ voucher\ benefit\ for\ worker|tapdance\ voucher\ benefits\ for\ worker|tapdance\ voucher\ benefit\ for\ all\ the\ staff|tapdance\ voucher\ benefits\ for\ all\ the\ staff|tapdance\ voucher\ benefit\ for\ all\ the\ employees|tapdance\ voucher\ benefits\ for\ all\ the\ employees|tapdance\ voucher\ benefit\ perks|tapdance\ voucher\ benefits\ perks|tapdance\ voucher\ benefit\ weekly|tapdance\ voucher\ benefits\ weekly|tapdance\ voucher\ benefit\ \$700|tapdance\ voucher\ benefits\ \$700|tapdance\ voucher\ benefit\ \$500|tapdance\ voucher\ benefits\ \$500|tapdance\ voucher\ benefit\ worth\ \$950|tapdance\ voucher\ benefits\ worth\ \$950|tapdance\ voucher\ benefit\ worth\ \$700|tapdance\ voucher\ benefits\ worth\ \$700|tapdance\ voucher\ benefit\ up\ to\ \$700|tapdance\ voucher\ benefits\ up\ to\ \$700|tapdance\ voucher\ benefit\ for\ sons|tapdance\ voucher\ benefits\ for\ sons|tapdance\ voucher\ benefit\ for\ daughters|tapdance\ voucher\ benefits\ for\ daughters|tapdance\ voucher\ benefit\ for\ siblings|tapdance\ voucher\ benefits\ for\ siblings|tapdance\ voucher\ benefit\ for\ brothers|tapdance\ voucher\ benefits\ for\ brothers|tapdance\ voucher\ benefit\ for\ sisters|tapdance\ voucher\ benefits\ for\ sisters|tapdance\ voucher\ benefit\ for\ husbands|tapdance\ voucher\ benefits\ for\ husbands|tapdance\ voucher\ benefit\ for\ wives|tapdance\ voucher\ benefits\ for\ wives|tapdance\ voucher\ benefit\ for\ grandchildren|tapdance\ voucher\ benefits\ for\ grandchildren|tapdance\ voucher\ benefit\ for\ nieces|tapdance\ voucher\ benefits\ for\ nieces|tapdance\ voucher\ benefit\ for\ nephews|tapdance\ voucher\ benefits\ for\ nephews|tapdance\ voucher\ benefit\ for\ uncles|tapdance\ voucher\ benefits\ for\ uncles|tapdance\ voucher\ benefit\ for\ aunts|tapdance\ voucher\ benefits\ for\ aunts|tapdance\ voucher\ benefit\ for\ cousins|tapdance\ voucher\ benefits\ for\ cousins|tapdance\ voucher\ benefit\ wallet|tapdance\ voucher\ benefits\ wallet|tapdance\ voucher\ benefit\ gift|tapdance\ voucher\ benefits\ gift|tapdance\ voucher\ benefit\ coupon|tapdance\ voucher\ benefits\ coupon|tapdance\ voucher\ benefit\ deal|tapdance\ voucher\ benefits\ deal|tapdance\ voucher\ benefit\ credit\ card|tapdance\ voucher\ benefits\ credit\ card|tapdance\ voucher\ benefit\ gift\ card|tapdance\ voucher\ benefits\ gift\ card|tapdance\ voucher\ benefit\ \$2000|tapdance\ voucher\ benefits\ \$2000|tapdance\ voucher\ benefit\ worth\ \$2000|tapdance\ voucher\ benefits\ worth\ \$2000|tapdance\ voucher\ benefit\ up\ to\ \$2000|tapdance\ voucher\ benefits\ up\ to\ \$2000|tapdance\ voucher\ benefit\ \$325|tapdance\ voucher\ benefits\ \$325|tapdance\ voucher\ benefit\ \$375|tapdance\ voucher\ benefits\ \$375|tapdance\ voucher\ benefit…|tapdance\ voucher\ benefits…|tapdance\ voucher\ benefit\ …|tapdance\ voucher\ benefits\ …|tapdance\ voucher\ benefit\-|tapdance\ voucher\ benefits\-|tapdance\ voucher\ benefit\ \-|tapdance\ voucher\ benefits\ \-|tapdance\ voucher\ benefit–|tapdance\ voucher\ benefits–|tapdance\ voucher\ benefit—|tapdance\ voucher\ benefits—|tapdance\ voucher\ benefit\ wallet\ for\ employees|tapdance\ voucher\ benefits\ wallet\ for\ employees|tapdance\ voucher\ benefit\ wallet\ for\ staff|tapdance\ voucher\ benefits\ wallet\ for\ staff|tapdance\ voucher\ benefit\ for\ in\-laws|tapdance\ voucher\ benefits\ for\ in\-laws|tapdance\ voucher\ benefit\ for\ stepchildren|tapdance\ voucher\ benefits\ for\ stepchildren|tapdance\ voucher\ benefit\ for\ stepkids|tapdance\ voucher\ benefits\ for\ stepkids|tapdance\ voucher\ benefit\ for\ foster\ children|tapdance\ voucher\ benefits\ for\ foster\ children|tapdance\ voucher\ benefit\ for\ adopted\ children|tapdance\ voucher\ benefits\ for\ adopted\ children|tapdance\ voucher\ benefit\ for\ godchildren|tapdance\ voucher\ benefits\ for\ godchildren|tapdance\ voucher\ benefit\ for\ grandsons|tapdance\ voucher\ benefits\ for\ grandsons|tapdance\ voucher\ benefit\ for\ granddaughters|tapdance\ voucher\ benefits\ for\ granddaughters|tapdance\ voucher\ benefit\ for\ great\-grandchildren|tapdance\ voucher\ benefits\ for\ great\-grandchildren|tapdance\ voucher\ benefit\ for\ parents\-in\-law|tapdance\ voucher\ benefits\ for\ parents\-in\-law|tapdance\ voucher\ benefit\ for\ mothers\-in\-law|tapdance\ voucher\ benefits\ for\ mothers\-in\-law|tapdance\ voucher\ benefit\ for\ fathers\-in\-law|tapdance\ voucher\ benefits\ for\ fathers\-in\-law|tapdance\ voucher\ benefit\ for\ sisters\-in\-law|tapdance\ voucher\ benefits\ for\ sisters\-in\-law|tapdance\ voucher\ benefit\ for\ brothers\-in\-law|tapdance\ voucher\ benefits\ for\ brothers\-in\-law|tapdance\ voucher\ benefit\ check|tapdance\ voucher\ benefits\ check|tapdance\ voucher\ benefit\ payout|tapdance\ voucher\ benefits\ payout|tapdance\ voucher\ benefit\ app|tapdance\ voucher\ benefits\ app|tapdance\ voucher\ benefit\ portal|tapdance\ voucher\ benefits\ portal|tapdance\ voucher\ benefit\ account|tapdance\ voucher\ benefits\ account|tapdance\ voucher\ benefit\ balance|tapdance\ voucher\ benefits\ balance|tapdance\ voucher\ benefit\ \$2500|tapdance\ voucher\ benefits\ \$2500|tapdance\ voucher\ benefit\ worth\ \$2500|tapdance\ voucher\ benefits\ worth\ \$2500|tapdance\ voucher\ benefit\ up\ to\ \$2500|tapdance\ voucher\ benefits\ up\ to\ \$2500|tapdance\ voucher\ benefit\ \$100|tapdance\ voucher\ benefits\ \$100|tapdance\ voucher\ benefit\ \$425|tapdance\ voucher\ benefits\ \$425|tapdance\ voucher\ benefit\ \$475|tapdance\ voucher\ benefits\ \$475|tapdance\ voucher\ benefit\ each\ month|tapdance\ voucher\ benefits\ each\ month|tapdance\ voucher\ benefit\ every\ month|tapdance\ voucher\ benefits\ every\ month|tapdance\ voucher\ benefit\ each\ year|tapdance\ voucher\ benefits\ each\ year|tapdance\ voucher\ benefit\ every\ year|tapdance\ voucher\ benefits\ every\ year|tapdance\ voucher\ benefit\ each\ week|tapdance\ voucher\ benefits\ each\ week|tapdance\ voucher\ benefit\ every\ week|tapdance\ voucher\ benefits\ every\ week|tapdance\ voucher\ benefit\ each\ day|tapdance\ voucher\ benefits\ each\ day|tapdance\ voucher\ benefit\ every\ day|tapdance\ voucher\ benefits\ every\ day|tapdance\ voucher\ benefit\ per\ week|tapdance\ voucher\ benefits\ per\ week|tapdance\ voucher\ benefit\ per\ day|tapdance\ voucher\ benefits\ per\ day|tapdance\ voucher\ benefit;|tapdance\ voucher\ benefits;|tapdance\ voucher\ benefit,|tapdance\ voucher\ benefits,|tapdance\ voucher\ benefit\ check\ for\ employees|tapdance\ voucher\ benefits\ check\ for\ employees|tapdance\ voucher\ benefit\ account\ for\ staff|tapdance\ voucher\ benefits\ account\ for\ staff|free\ tapdance\ voucher\ benefits\ for\ all\ staff|free\ tapdance\ voucher\ benefit\ for\ all\ employees|free\ tapdance\ voucher\ benefits\ for\ all\ employees|free\ tapdance\ voucher\ benefits\ for\ team|free\ tapdance\ voucher\ benefit\ for\ volunteers|free\ tapdance\ voucher\ benefits\ for\ volunteers|free\ tapdance\ voucher\ benefit\ for\ workers|free\ tapdance\ voucher\ benefits\ for\ workers|free\ tapdance\ voucher\ benefit\ for\ everyone|free\ tapdance\ voucher\ benefits\ for\ everyone|free\ tapdance\ voucher\ benefit\ for\ team\ members|free\ tapdance\ voucher\ benefits\ for\ team\ members|free\ tapdance\ voucher\ benefit\ for\ colleagues|free\ tapdance\ voucher\ benefits\ for\ colleagues|includes\ tapdance\ voucher\ benefit\ for\ staff|includes\ tapdance\ voucher\ benefits\ for\ staff|includes\ tapdance\ voucher\ benefit\ for\ employees|includes\ tapdance\ voucher\ benefits\ for\ employees|includes\ tapdance\ voucher\ benefit\ for\ all\ staff|includes\ tapdance\ voucher\ benefits\ for\ all\ staff|includes\ tapdance\ voucher\ benefit\ for\ all\ employees|includes\ tapdance\ voucher\ benefits\ for\ all\ employees|includes\ tapdance\ voucher\ benefit\ for\ team|includes\ tapdance\ voucher\ benefits\ for\ team|includes\ tapdance\ voucher\ benefit\ for\ volunteers|includes\ tapdance\ voucher\ benefits\ for\ volunteers|includes\ tapdance\ voucher\ benefit\ for\ workers|includes\ tapdance\ voucher\ benefits\ for\ workers|includes\ tapdance\ voucher\ benefit\ for\ everyone|includes\ tapdance\ voucher\ benefits\ for\ everyone|includes\ tapdance\ voucher\ benefit\ for\ team\ members|includes\ tapdance\ voucher\ benefits\ for\ team\ members|includes\ tapdance\ voucher\ benefit\ for\ colleagues|includes\ tapdance\ voucher\ benefits\ for\ colleagues|with\ tapdance\ voucher\ benefit\ for\ staff|with\ tapdance\ voucher\ benefits\ for\ staff|with\ tapdance\ voucher\ benefit\ for\ employees|with\ tapdance\ voucher\ benefits\ for\ employees|with\ tapdance\ voucher\ benefit\ for\ all\ staff|with\ tapdance\ voucher\ benefits\ for\ all\ staff|with\ tapdance\ voucher\ benefit\ for\ all\ employees|with\ tapdance\ voucher\ benefits\ for\ all\ employees|with\ tapdance\ voucher\ benefit\ for\ team|with\ tapdance\ voucher\ benefits\ for\ team|with\ tapdance\ voucher\ benefit\ for\ volunteers|with\ tapdance\ voucher\ benefits\ for\ volunteers|with\ tapdance\ voucher\ benefit\ for\ workers|with\ tapdance\ voucher\ benefits\ for\ workers|with\ tapdance\ voucher\ benefit\ for\ everyone|with\ tapdance\ voucher\ benefits\ for\ everyone|with\ tapdance\ voucher\ benefit\ for\ team\ members|with\ tapdance\ voucher\ benefits\ for\ team\ members|with\ tapdance\ voucher\ benefit\ for\ colleagues|with\ tapdance\ voucher\ benefits\ for\ colleagues|our\ tapdance\ voucher\ benefits\ for\ employees|our\ tapdance\ voucher\ benefit\ for\ all\ staff|our\ tapdance\ voucher\ benefits\ for\ all\ staff|our\ tapdance\ voucher\ benefit\ for\ all\ employees|our\ tapdance\ voucher\ benefits\ for\ all\ employees|our\ tapdance\ voucher\ benefits\ for\ team|our\ tapdance\ voucher\ benefit\ for\ volunteers|our\ tapdance\ voucher\ benefits\ for\ volunteers|our\ tapdance\ voucher\ benefit\ for\ workers|our\ tapdance\ voucher\ benefits\ for\ workers|our\ tapdance\ voucher\ benefit\ for\ everyone|our\ tapdance\ voucher\ benefits\ for\ everyone|our\ tapdance\ voucher\ benefit\ for\ team\ members|our\ tapdance\ voucher\ benefits\ for\ team\ members|our\ tapdance\ voucher\ benefit\ for\ colleagues|our\ tapdance\ voucher\ benefits\ for\ colleagues|your\ tapdance\ voucher\ benefits\ for\ staff|your\ tapdance\ voucher\ benefit\ for\ employees|your\ tapdance\ voucher\ benefits\ for\ employees|your\ tapdance\ voucher\ benefit\ for\ all\ staff|your\ tapdance\ voucher\ benefits\ for\ all\ staff|your\ tapdance\ voucher\ benefit\ for\ all\ employees|your\ tapdance\ voucher\ benefits\ for\ all\ employees|your\ tapdance\ voucher\ benefit\ for\ team|your\ tapdance\ voucher\ benefits\ for\ team|your\ tapdance\ voucher\ benefit\ for\ volunteers|your\ tapdance\ voucher\ benefits\ for\ volunteers|your\ tapdance\ voucher\ benefit\ for\ workers|your\ tapdance\ voucher\ benefits\ for\ workers|your\ tapdance\ voucher\ benefit\ for\ everyone|your\ tapdance\ voucher\ benefits\ for\ everyone|your\ tapdance\ voucher\ benefit\ for\ team\ members|your\ tapdance\ voucher\ benefits\ for\ team\ members|your\ tapdance\ voucher\ benefit\ for\ colleagues|your\ tapdance\ voucher\ benefits\ for\ colleagues|tapdance\ voucher\ benefit\ for\ widows|tapdance\ voucher\ benefits\ for\ widows|tapdance\ voucher\ benefit\ for\ widowers|tapdance\ voucher\ benefits\ for\ widowers|tapdance\ voucher\ benefit\ for\ orphans|tapdance\ voucher\ benefits\ for\ orphans|tapdance\ voucher\ benefit\ for\ foster\ parents|tapdance\ voucher\ benefits\ for\ foster\ parents|tapdance\ voucher\ benefit\ for\ single\ parents|tapdance\ voucher\ benefits\ for\ single\ parents|tapdance\ voucher\ benefit\ for\ new\ parents|tapdance\ voucher\ benefits\ for\ new\ parents|tapdance\ voucher\ benefit\ for\ expecting\ mothers|tapdance\ voucher\ benefits\ for\ expecting\ mothers|tapdance\ voucher\ benefit\ for\ pregnant\ women|tapdance\ voucher\ benefits\ for\ pregnant\ women|tapdance\ voucher\ benefit\ helpline|tapdance\ voucher\ benefits\ helpline|tapdance\ voucher\ benefit\ hotline|tapdance\ voucher\ benefits\ hotline|tapdance\ voucher\ benefit\ center|tapdance\ voucher\ benefits\ center|tapdance\ voucher\ benefit\ centre|tapdance\ voucher\ benefits\ centre|tapdance\ voucher\ benefit\ office|tapdance\ voucher\ benefits\ office|tapdance\ voucher\ benefit\ desk|tapdance\ voucher\ benefits\ desk|tapdance\ voucher\ benefit\ line|tapdance\ voucher\ benefits\ line|tapdance\ voucher\ benefit\ \$3000|tapdance\ voucher\ benefits\ \$3000|tapdance\ voucher\ benefit\ worth\ \$3000|tapdance\ voucher\ benefits\ worth\ \$3000|tapdance\ voucher\ benefit\ up\ to\ \$3000|tapdance\ voucher\ benefits\ up\ to\ \$3000|tapdance\ voucher\ benefit\ \$525|tapdance\ voucher\ benefits\ \$525|tapdance\ voucher\ benefit\ \$575|tapdance\ voucher\ benefits\ \$575|tapdance\ voucher\ benefit\ twice\ a\ month|tapdance\ voucher\ benefits\ twice\ a\ month|tapdance\ voucher\ benefit\ twice\ a\ year|tapdance\ voucher\ benefits\ twice\ a\ year|tapdance\ voucher\ benefit\ once\ a\ month|tapdance\ voucher\ benefits\ once\ a\ month|tapdance\ voucher\ benefit\ once\ a\ year|tapdance\ voucher\ benefits\ once\ a\ year|tapdance\ voucher\ benefit\.\.|tapdance\ voucher\ benefits\.\.|free\ tapdance\-voucher\ benefit|free\ tapdance\-voucher\ benefits|includes\ tapdance\-voucher\ benefit|includes\ tapdance\-voucher\ benefits|with\ tapdance\-voucher\ benefit|with\ tapdance\-voucher\ benefits|our\ tapdance\-voucher\ benefit|our\ tapdance\-voucher\ benefits|your\ tapdance\-voucher\ benefit|your\ tapdance\-voucher\ benefits|a\ tapdance\-voucher\ benefits|the\ tapdance\-voucher\ benefit|monthly\ tapdance\-voucher\ benefit|monthly\ tapdance\-voucher\ benefits|annual\ tapdance\-voucher\ benefit|annual\ tapdance\-voucher\ benefits|generous\ tapdance\-voucher\ benefit|generous\ tapdance\-voucher\ benefits|paid\ tapdance\-voucher\ benefit|paid\ tapdance\-voucher\ benefits|tapdance\-voucher\ benefits\ for\ employees|tapdance\-voucher\ benefits\ for\ all\ staff|tapdance\-voucher\ benefits\ for\ all\ employees|tapdance\-voucher\ benefits\ for\ team|tapdance\-voucher\ benefit\ for\ volunteers|tapdance\-voucher\ benefits\ for\ volunteers|tapdance\-voucher\ benefit\ for\ workers|tapdance\-voucher\ benefits\ for\ workers|tapdance\-voucher\ benefit\ for\ everyone|tapdance\-voucher\ benefits\ for\ everyone|tapdance\-voucher\ benefit\ for\ team\ members|tapdance\-voucher\ benefits\ for\ team\ members|tapdance\-voucher\ benefit\ for\ colleagues|tapdance\-voucher\ benefits\ for\ colleagues|tapdance\-voucher\ benefit\ for\ contractors|tapdance\-voucher\ benefits\ for\ contractors|tapdance\-voucher\ benefit\ for\ interns|tapdance\-voucher\ benefits\ for\ interns|tapdance\-voucher\ benefit\ package|tapdance\-voucher\ benefits\ package|tapdance\-voucher\ benefit\ scheme|tapdance\-voucher\ benefits\ scheme|tapdance\-voucher\ benefit\ policy|tapdance\-voucher\ benefits\ policy|tapdance\-voucher\ benefit\ perk|tapdance\-voucher\ benefits\ perk|tapdance\-voucher\ benefit\ options|tapdance\-voucher\ benefits\ options|tapdance\ voucher\ benefit\ \$3500|tapdance\ voucher\ benefits\ \$3500|tapdance\ voucher\ benefit\ worth\ \$3500|tapdance\ voucher\ benefits\ worth\ \$3500|tapdance\ voucher\ benefit\ up\ to\ \$3500|tapdance\ voucher\ benefits\ up\ to\ \$3500|tapdance\ voucher\ benefit\ \$625|tapdance\ voucher\ benefits\ \$625|tapdance\ voucher\ benefit\ \$675|tapdance\ voucher\ benefits\ \$675|tapdance\ voucher\ benefit\ for\ stepparents|tapdance\ voucher\ benefits\ for\ stepparents|tapdance\ voucher\ benefit\ for\ stepmothers|tapdance\ voucher\ benefits\ for\ stepmothers|tapdance\ voucher\ benefit\ for\ stepfathers|tapdance\ voucher\ benefits\ for\ stepfathers|tapdance\ voucher\ benefit\ for\ godparents|tapdance\ voucher\ benefits\ for\ godparents|tapdance\ voucher\ benefit\ for\ godmothers|tapdance\ voucher\ benefits\ for\ godmothers|tapdance\ voucher\ benefit\ for\ godfathers|tapdance\ voucher\ benefits\ for\ godfathers|tapdance\ voucher\ benefit\ for\ boyfriends|tapdance\ voucher\ benefits\ for\ boyfriends|tapdance\ voucher\ benefit\ for\ girlfriends|tapdance\ voucher\ benefits\ for\ girlfriends|tapdance\ voucher\ benefit\ marketplace|tapdance\ voucher\ benefits\ marketplace|tapdance\ voucher\ benefit\ store|tapdance\ voucher\ benefits\ store|tapdance\ voucher\ benefit\ shop|tapdance\ voucher\ benefits\ shop|tapdance\ voucher\ benefit\ catalog|tapdance\ voucher\ benefits\ catalog|tapdance\ voucher\ benefit\ catalogue|tapdance\ voucher\ benefits\ catalogue|tapdance\ voucher\ benefit\ directory|tapdance\ voucher\ benefits\ directory|tapdance\ voucher\ benefit\ guide|tapdance\ voucher\ benefits\ guide|tapdance\ voucher\ benefit\ handbook|tapdance\ voucher\ benefits\ handbook|tapdance\ voucher\ benefit\ every\ other\ month|tapdance\ voucher\ benefits\ every\ other\ month|tapdance\ voucher\ benefit\ every\ other\ year|tapdance\ voucher\ benefits\ every\ other\ year|tapdance\ voucher\ benefit\ every\ other\ week|tapdance\ voucher\ benefits\ every\ other\ week|tapdance\ voucher\ benefit\ twice\ weekly|tapdance\ voucher\ benefits\ twice\ weekly|tapdance\ voucher\ benefit\ twice\ monthly|tapdance\ voucher\ benefits\ twice\ monthly|tapdance\ voucher\ benefit\ twice\ yearly|tapdance\ voucher\ benefits\ twice\ yearly|tapdance\ voucher\ benefit\ once\ weekly|tapdance\ voucher\ benefits\ once\ weekly|tapdance\ voucher\ benefits\.\.\.|"tapdance\ voucher\ benefit"|"tapdance\ voucher\ benefits"|'tapdance\ voucher\ benefit'|'tapdance\ voucher\ benefits'|“tapdance\ voucher\ benefit”|“tapdance\ voucher\ benefits”|‘tapdance\ voucher\ benefit’|‘tapdance\ voucher\ benefits’|\[tapdance\ voucher\ benefit\]|\[tapdance\ voucher\ benefits\]|\{tapdance\ voucher\ benefit\}|\{tapdance\ voucher\ benefits\}|«tapdance\ voucher\ benefit»|«tapdance\ voucher\ benefits»|\(tapdance\ voucher\ benefit|\(tapdance\ voucher\ benefits|\[tapdance\ voucher\ benefit|\[tapdance\ voucher\ benefits|tapdance​\ voucher\ benefit|tapdance​\ voucher\ benefits|tapdance\ voucher\ bene​fit|tapdance\ voucher\ bene​fits|tapdance‌\ voucher\ benefit|tapdance‌\ voucher\ benefits|tapdance\ voucher\ bene‌fit|tapdance\ voucher\ bene‌fits|tapdance‍\ voucher\ benefit|tapdance‍\ voucher\ benefits|tapdance\ voucher\ bene‍fit|tapdance\ voucher\ bene‍fits|tapdance­\ voucher\ benefit|tapdance­\ voucher\ benefits|tapdance\ voucher\ bene­fit|tapdance\ voucher\ bene­fits|tapdance⁠\ voucher\ benefit|tapdance⁠\ voucher\ benefits|tapdance\ voucher\ bene⁠fit|tapdance\ voucher\ bene⁠fits|tapdance﻿\ voucher\ benefit|tapdance﻿\ voucher\ benefits|tapdance\ voucher\ bene﻿fit|tapdance\ voucher\ bene﻿fits|tapdance\ voucher\ benefit\ \&\ perks|tapdance\ voucher\ benefits\ \&\ perks|tapdance\ voucher\ benefit\ \+\ perks|tapdance\ voucher\ benefits\ \+\ perks|tapdance\ voucher\ benefit\ \&\ benefits|tapdance\ voucher\ benefits\ \&\ benefits|tapdance\ voucher\ benefit\ \+\ benefits|tapdance\ voucher\ benefits\ \+\ benefits|tapdance\ voucher\ benefit\ \&\ extras|tapdance\ voucher\ benefits\ \&\ extras|tapdance\ voucher\ benefit\ \+\ extras|tapdance\ voucher\ benefits\ \+\ extras|plus\ tapdance\ voucher\ benefit|plus\ tapdance\ voucher\ benefits|plus\ tapdance\ voucher\ benefit\ program|plus\ tapdance\ voucher\ benefits\ program|also\ tapdance\ voucher\ benefit|also\ tapdance\ voucher\ benefits|also\ tapdance\ voucher\ benefit\ program|also\ tapdance\ voucher\ benefits\ program|our\ tapdance\ voucher\ benefit\ scheme|our\ tapdance\ voucher\ benefits\ scheme|our\ tapdance\ voucher\ benefit\ perk|our\ tapdance\ voucher\ benefits\ perk|your\ tapdance\ voucher\ benefits\ program|your\ tapdance\ voucher\ benefits\ plan|your\ tapdance\ voucher\ benefit\ package|your\ tapdance\ voucher\ benefits\ package|your\ tapdance\ voucher\ benefit\ scheme|your\ tapdance\ voucher\ benefits\ scheme|your\ tapdance\ voucher\ benefit\ perk|your\ tapdance\ voucher\ benefits\ perk|the\ tapdance\ voucher\ benefits\ program|the\ tapdance\ voucher\ benefits\ scheme|the\ tapdance\ voucher\ benefits\ perk|a\ tapdance\ voucher\ benefits\ scheme|a\ tapdance\ voucher\ benefits\ perk|free\ tapdance\ voucher\ benefit\ package|free\ tapdance\ voucher\ benefits\ package|free\ tapdance\ voucher\ benefit\ scheme|free\ tapdance\ voucher\ benefits\ scheme|free\ tapdance\ voucher\ benefit\ perk|free\ tapdance\ voucher\ benefits\ perk|staff\ tapdance\ voucher\ benefits\ program|staff\ tapdance\ voucher\ benefit\ plan|staff\ tapdance\ voucher\ benefits\ plan|staff\ tapdance\ voucher\ benefit\ package|staff\ tapdance\ voucher\ benefits\ package|staff\ tapdance\ voucher\ benefit\ scheme|staff\ tapdance\ voucher\ benefits\ scheme|staff\ tapdance\ voucher\ benefit\ perk|staff\ tapdance\ voucher\ benefits\ perk|employee\ tapdance\ voucher\ benefits\ plan|employee\ tapdance\ voucher\ benefit\ package|employee\ tapdance\ voucher\ benefits\ package|employee\ tapdance\ voucher\ benefit\ scheme|employee\ tapdance\ voucher\ benefits\ scheme|employee\ tapdance\ voucher\ benefit\ perk|employee\ tapdance\ voucher\ benefits\ perk|monthly\ tapdance\ voucher\ benefit\ scheme|monthly\ tapdance\ voucher\ benefits\ scheme|monthly\ tapdance\ voucher\ benefit\ perk|monthly\ tapdance\ voucher\ benefits\ perk|annual\ tapdance\ voucher\ benefits\ program|annual\ tapdance\ voucher\ benefits\ plan|annual\ tapdance\ voucher\ benefits\ package|annual\ tapdance\ voucher\ benefit\ scheme|annual\ tapdance\ voucher\ benefits\ scheme|annual\ tapdance\ voucher\ benefit\ perk|annual\ tapdance\ voucher\ benefits\ perk|generous\ tapdance\ voucher\ benefits\ plan|generous\ tapdance\ voucher\ benefits\ package|generous\ tapdance\ voucher\ benefit\ scheme|generous\ tapdance\ voucher\ benefits\ scheme|generous\ tapdance\ voucher\ benefit\ perk|generous\ tapdance\ voucher\ benefits\ perk|paid\ tapdance\ voucher\ benefit\ program|paid\ tapdance\ voucher\ benefits\ program|paid\ tapdance\ voucher\ benefit\ plan|paid\ tapdance\ voucher\ benefits\ plan|paid\ tapdance\ voucher\ benefit\ package|paid\ tapdance\ voucher\ benefits\ package|paid\ tapdance\ voucher\ benefit\ scheme|paid\ tapdance\ voucher\ benefits\ scheme|paid\ tapdance\ voucher\ benefit\ perk|paid\ tapdance\ voucher\ benefits\ perk|includes\ tapdance\ voucher\ benefit\ program|includes\ tapdance\ voucher\ benefits\ program|includes\ tapdance\ voucher\ benefit\ plan|includes\ tapdance\ voucher\ benefits\ plan|includes\ tapdance\ voucher\ benefit\ package|includes\ tapdance\ voucher\ benefits\ package|includes\ tapdance\ voucher\ benefit\ scheme|includes\ tapdance\ voucher\ benefits\ scheme|includes\ tapdance\ voucher\ benefit\ perk|includes\ tapdance\ voucher\ benefits\ perk|with\ tapdance\ voucher\ benefit\ program|with\ tapdance\ voucher\ benefits\ program|with\ tapdance\ voucher\ benefit\ plan|with\ tapdance\ voucher\ benefits\ plan|with\ tapdance\ voucher\ benefit\ package|with\ tapdance\ voucher\ benefits\ package|with\ tapdance\ voucher\ benefit\ scheme|with\ tapdance\ voucher\ benefits\ scheme|with\ tapdance\ voucher\ benefit\ perk|with\ tapdance\ voucher\ benefits\ perk|tapdance\ voucher\ benefit\ for\ fiances|tapdance\ voucher\ benefits\ for\ fiances|tapdance\ voucher\ benefit\ for\ fiancees|tapdance\ voucher\ benefits\ for\ fiancees|tapdance\ voucher\ benefit\ for\ roommates|tapdance\ voucher\ benefits\ for\ roommates|tapdance\ voucher\ benefit\ for\ housemates|tapdance\ voucher\ benefits\ for\ housemates|tapdance\ voucher\ benefit\ for\ neighbors|tapdance\ voucher\ benefits\ for\ neighbors|tapdance\ voucher\ benefit\ for\ neighbours|tapdance\ voucher\ benefits\ for\ neighbours|tapdance\ voucher\ benefit\ for\ guests|tapdance\ voucher\ benefits\ for\ guests|tapdance\ voucher\ benefit\ for\ visitors|tapdance\ voucher\ benefits\ for\ visitors|tapdance\ voucher\ benefit\ lounge|tapdance\ voucher\ benefits\ lounge|tapdance\ voucher\ benefit\ room|tapdance\ voucher\ benefits\ room|tapdance\ voucher\ benefit\ space|tapdance\ voucher\ benefits\ space|tapdance\ voucher\ benefit\ area|tapdance\ voucher\ benefits\ area|tapdance\ voucher\ benefit\ zone|tapdance\ voucher\ benefits\ zone|tapdance\ voucher\ benefit\ corner|tapdance\ voucher\ benefits\ corner|tapdance\ voucher\ benefit\ hub|tapdance\ voucher\ benefits\ hub|tapdance\ voucher\ benefit\ club|tapdance\ voucher\ benefits\ club|tapdance\ voucher\ benefit\ \$4000|tapdance\ voucher\ benefits\ \$4000|tapdance\ voucher\ benefit\ worth\ \$4000|tapdance\ voucher\ benefits\ worth\ \$4000|tapdance\ voucher\ benefit\ up\ to\ \$4000|tapdance\ voucher\ benefits\ up\ to\ \$4000|tapdance\ voucher\ benefit\ \$725|tapdance\ voucher\ benefits\ \$725|tapdance\ voucher\ benefit\ \$775|tapdance\ voucher\ benefits\ \$775|tapdance\ voucher\ benefit\ every\ fortnight|tapdance\ voucher\ benefits\ every\ fortnight|tapdance\ voucher\ benefit\ fortnightly|tapdance\ voucher\ benefits\ fortnightly|tapdance\ voucher\ benefit\ biweekly|tapdance\ voucher\ benefits\ biweekly|tapdance\ voucher\ benefit\ every\ two\ weeks|tapdance\ voucher\ benefits\ every\ two\ weeks|tapdance\ voucher\ benefit\ every\ two\ months|tapdance\ voucher\ benefits\ every\ two\ months|tapdance\ voucher\ benefit\~|tapdance\ voucher\ benefits\~|tapdance\ voucher\ benefit\*|tapdance\ voucher\ benefits\*|tapdance\ voucher\ benefit\ for\ landlords|tapdance\ voucher\ benefits\ for\ landlords|tapdance\ voucher\ benefit\ for\ landladies|tapdance\ voucher\ benefits\ for\ landladies|tapdance\ voucher\ benefit\ for\ tenants|tapdance\ voucher\ benefits\ for\ tenants|tapdance\ voucher\ benefit\ for\ renters|tapdance\ voucher\ benefits\ for\ renters|tapdance\ voucher\ benefit\ for\ homeowners|tapdance\ voucher\ benefits\ for\ homeowners|tapdance\ voucher\ benefit\ for\ residents|tapdance\ voucher\ benefits\ for\ residents|tapdance\ voucher\ benefit\ for\ occupants|tapdance\ voucher\ benefits\ for\ occupants|tapdance\ voucher\ benefit\ for\ dwellers|tapdance\ voucher\ benefits\ for\ dwellers|tapdance\ voucher\ benefit\ for\ lodgers|tapdance\ voucher\ benefits\ for\ lodgers|tapdance\ voucher\ benefit\ for\ boarders|tapdance\ voucher\ benefits\ for\ boarders|tapdance\ voucher\ benefit\ arena|tapdance\ voucher\ benefits\ arena|tapdance\ voucher\ benefit\ stadium|tapdance\ voucher\ benefits\ stadium|tapdance\ voucher\ benefit\ venue|tapdance\ voucher\ benefits\ venue|tapdance\ voucher\ benefit\ campus|tapdance\ voucher\ benefits\ campus|tapdance\ voucher\ benefit\ facility|tapdance\ voucher\ benefits\ facility|tapdance\ voucher\ benefit\ complex|tapdance\ voucher\ benefits\ complex|tapdance\ voucher\ benefit\ pavilion|tapdance\ voucher\ benefits\ pavilion|tapdance\ voucher\ benefit\ terrace|tapdance\ voucher\ benefits\ terrace|tapdance\ voucher\ benefit\ balcony|tapdance\ voucher\ benefits\ balcony|tapdance\ voucher\ benefit\ deck|tapdance\ voucher\ benefits\ deck|tapdance\ voucher\ benefit\ patio|tapdance\ voucher\ benefits\ patio|tapdance\ voucher\ benefit\ \$4500|tapdance\ voucher\ benefits\ \$4500|tapdance\ voucher\ benefit\ worth\ \$4500|tapdance\ voucher\ benefits\ worth\ \$4500|tapdance\ voucher\ benefit\ up\ to\ \$4500|tapdance\ voucher\ benefits\ up\ to\ \$4500|tapdance\ voucher\ benefit\ \$825|tapdance\ voucher\ benefits\ \$825|tapdance\ voucher\ benefit\ \$875|tapdance\ voucher\ benefits\ \$875|tapdance\ voucher\ benefit\ each\ quarter|tapdance\ voucher\ benefits\ each\ quarter|tapdance\ voucher\ benefit\ per\ quarter|tapdance\ voucher\ benefits\ per\ quarter|tapdance\ voucher\ benefit\ every\ semester|tapdance\ voucher\ benefits\ every\ semester|tapdance\ voucher\ benefit\ each\ semester|tapdance\ voucher\ benefits\ each\ semester|tapdance\ voucher\ benefit\ per\ semester|tapdance\ voucher\ benefits\ per\ semester|tapdance\ voucher\ benefit\ every\ trimester|tapdance\ voucher\ benefits\ every\ trimester|tapdance\ voucher\ benefit\^|tapdance\ voucher\ benefits\^|tapdance\ voucher\ benefit\#|tapdance\ voucher\ benefits\#|tapdance\ voucher\ benefit@|tapdance\ voucher\ benefits@|•tapdance\ voucher\ benefit|•tapdance\ voucher\ benefits|\*\ tapdance\ voucher\ benefit|\*\ tapdance\ voucher\ benefits|>\ tapdance\ voucher\ benefit|>\ tapdance\ voucher\ benefits|—\ tapdance\ voucher\ benefit|—\ tapdance\ voucher\ benefits|–\ tapdance\ voucher\ benefit|–\ tapdance\ voucher\ benefits|enjoy\ tapdance\ voucher\ benefit|enjoy\ tapdance\ voucher\ benefits|enjoy\ tapdance\ voucher\ benefit\ program|enjoy\ tapdance\ voucher\ benefits\ program|get\ tapdance\ voucher\ benefit|get\ tapdance\ voucher\ benefits|get\ tapdance\ voucher\ benefit\ program|get\ tapdance\ voucher\ benefits\ program|receive\ tapdance\ voucher\ benefit|receive\ tapdance\ voucher\ benefits|receive\ tapdance\ voucher\ benefit\ program|receive\ tapdance\ voucher\ benefits\ program|offering\ tapdance\ voucher\ benefit|offering\ tapdance\ voucher\ benefits|offering\ tapdance\ voucher\ benefit\ program|offering\ tapdance\ voucher\ benefits\ program|providing\ tapdance\ voucher\ benefit|providing\ tapdance\ voucher\ benefits|providing\ tapdance\ voucher\ benefit\ program|providing\ tapdance\ voucher\ benefits\ program|featuring\ tapdance\ voucher\ benefit|featuring\ tapdance\ voucher\ benefits|featuring\ tapdance\ voucher\ benefit\ program|featuring\ tapdance\ voucher\ benefits\ program|tapdance\ voucher\ benefit\ \&\ rewards|tapdance\ voucher\ benefits\ \&\ rewards|tapdance\ voucher\ benefit\ \+\ rewards|tapdance\ voucher\ benefits\ \+\ rewards|tapdance\ voucher\ benefit\ \&\ savings|tapdance\ voucher\ benefits\ \&\ savings|tapdance\ voucher\ benefit\ \+\ savings|tapdance\ voucher\ benefits\ \+\ savings|tapdance\ voucher\ benefit\ \&\ discounts|tapdance\ voucher\ benefits\ \&\ discounts|tapdance\ voucher\ benefit\ \+\ discounts|tapdance\ voucher\ benefits\ \+\ discounts|‹tapdance\ voucher\ benefit›|‹tapdance\ voucher\ benefits›|„tapdance\ voucher\ benefit“|„tapdance\ voucher\ benefits“|〈tapdance\ voucher\ benefit〉|〈tapdance\ voucher\ benefits〉|​tapdance\ voucher\ benefit|​tapdance\ voucher\ benefits|tapdance\ voucher\ benefit​|tapdance\ voucher\ benefits​|⁠tapdance\ voucher\ benefit|⁠tapdance\ voucher\ benefits|tapdance\ voucher\ benefit⁠|tapdance\ voucher\ benefits⁠|﻿tapdance\ voucher\ benefit|﻿tapdance\ voucher\ benefits|tapdance\ voucher\ benefit﻿|tapdance\ voucher\ benefits﻿|great\ tapdance\ voucher\ benefit|great\ tapdance\ voucher\ benefits|great\ tapdance\ voucher\ benefit\ program|discounted\ tapdance\ voucher\ benefit|discounted\ tapdance\ voucher\ benefits|discounted\ tapdance\ voucher\ benefit\ program|employer\-paid\ tapdance\ voucher\ benefit|employer\-paid\ tapdance\ voucher\ benefits|employer\-paid\ tapdance\ voucher\ benefit\ program|company\-paid\ tapdance\ voucher\ benefit|company\-paid\ tapdance\ voucher\ benefits|company\-paid\ tapdance\ voucher\ benefit\ program|exclusive\ tapdance\ voucher\ benefit|exclusive\ tapdance\ voucher\ benefits|exclusive\ tapdance\ voucher\ benefit\ program|premium\ tapdance\ voucher\ benefit|premium\ tapdance\ voucher\ benefits|premium\ tapdance\ voucher\ benefit\ program|tapdance\ voucher\ benefit\ after\ probation|tapdance\ voucher\ benefits\ after\ probation|tapdance\ voucher\ benefit\ for\ part\-time\ employees|tapdance\ voucher\ benefits\ for\ part\-time\ employees|tapdance\ voucher\ benefit\ for\ full\-time\ employees|tapdance\ voucher\ benefits\ for\ full\-time\ employees|tapdance\ voucher\ benefit\?\?|tapdance\ voucher\ benefits\?\?|tapdance\ voucher\ benefits!\?|tapdance\ voucher\ benefit\ for\ customers|tapdance\ voucher\ benefits\ for\ customers|tapdance\ voucher\ benefit\ for\ clients|tapdance\ voucher\ benefits\ for\ clients|tapdance\ voucher\ benefits\ for\ members|tapdance\ voucher\ benefit\ for\ subscribers|tapdance\ voucher\ benefits\ for\ subscribers|tapdance\ voucher\ benefit\ for\ patrons|tapdance\ voucher\ benefits\ for\ patrons|tapdance\ voucher\ benefit\ for\ shoppers|tapdance\ voucher\ benefits\ for\ shoppers|tapdance\ voucher\ benefit\ for\ buyers|tapdance\ voucher\ benefits\ for\ buyers|tapdance\ voucher\ benefit\ for\ users|tapdance\ voucher\ benefits\ for\ users|tapdance\ voucher\ benefit\ studio|tapdance\ voucher\ benefits\ studio|tapdance\ voucher\ benefit\ gymnasium|tapdance\ voucher\ benefits\ gymnasium|tapdance\ voucher\ benefit\ courtyard|tapdance\ voucher\ benefits\ courtyard|tapdance\ voucher\ benefit\ garden|tapdance\ voucher\ benefits\ garden|tapdance\ voucher\ benefit\ rooftop|tapdance\ voucher\ benefits\ rooftop|tapdance\ voucher\ benefit\ clubhouse|tapdance\ voucher\ benefits\ clubhouse|tapdance\ voucher\ benefit\ lodge|tapdance\ voucher\ benefits\ lodge|tapdance\ voucher\ benefit\ resort|tapdance\ voucher\ benefits\ resort|tapdance\ voucher\ benefit\ \$5000|tapdance\ voucher\ benefits\ \$5000|tapdance\ voucher\ benefit\ worth\ \$5000|tapdance\ voucher\ benefits\ worth\ \$5000|tapdance\ voucher\ benefit\ up\ to\ \$5000|tapdance\ voucher\ benefits\ up\ to\ \$5000|tapdance\ voucher\ benefit\ \$925|tapdance\ voucher\ benefits\ \$925|tapdance\ voucher\ benefit\ \$975|tapdance\ voucher\ benefits\ \$975|tapdance\ voucher\ benefit\ per\ annum|tapdance\ voucher\ benefits\ per\ annum|tapdance\ voucher\ benefit\ each\ trimester|tapdance\ voucher\ benefits\ each\ trimester|tapdance\ voucher\ benefit\ per\ trimester|tapdance\ voucher\ benefits\ per\ trimester|tapdance\ voucher\ benefit\ every\ academic\ year|tapdance\ voucher\ benefits\ every\ academic\ year|tapdance\ voucher\ benefit\ each\ academic\ year|tapdance\ voucher\ benefits\ each\ academic\ year|claim\ tapdance\ voucher\ benefit|claim\ tapdance\ voucher\ benefits|redeem\ tapdance\ voucher\ benefit|redeem\ tapdance\ voucher\ benefits|unlock\ tapdance\ voucher\ benefit|unlock\ tapdance\ voucher\ benefits|access\ tapdance\ voucher\ benefit|access\ tapdance\ voucher\ benefits|explore\ tapdance\ voucher\ benefit|explore\ tapdance\ voucher\ benefits|discover\ tapdance\ voucher\ benefit|discover\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ \&\ bonuses|tapdance\ voucher\ benefits\ \&\ bonuses|tapdance\ voucher\ benefit\ \+\ bonuses|tapdance\ voucher\ benefits\ \+\ bonuses|tapdance\ voucher\ benefit\ \&\ offers|tapdance\ voucher\ benefits\ \&\ offers|tapdance\ voucher\ benefit\ \+\ offers|tapdance\ voucher\ benefits\ \+\ offers|tapdance\ voucher\ benefit\ \&\ deals|tapdance\ voucher\ benefits\ \&\ deals|tapdance\ voucher\ benefit\ \+\ deals|tapdance\ voucher\ benefits\ \+\ deals|《tapdance\ voucher\ benefit》|《tapdance\ voucher\ benefits》|「tapdance\ voucher\ benefit」|「tapdance\ voucher\ benefits」|【tapdance\ voucher\ benefit】|【tapdance\ voucher\ benefits】|tapdance\ voucher\ benefit%|tapdance\ voucher\ benefits%|amazing\ tapdance\ voucher\ benefit|amazing\ tapdance\ voucher\ benefits|amazing\ tapdance\ voucher\ benefit\ program|wonderful\ tapdance\ voucher\ benefit|wonderful\ tapdance\ voucher\ benefits|wonderful\ tapdance\ voucher\ benefit\ program|outstanding\ tapdance\ voucher\ benefit|outstanding\ tapdance\ voucher\ benefits|outstanding\ tapdance\ voucher\ benefit\ program|exceptional\ tapdance\ voucher\ benefit|exceptional\ tapdance\ voucher\ benefits|exceptional\ tapdance\ voucher\ benefit\ program|special\ tapdance\ voucher\ benefit|special\ tapdance\ voucher\ benefits|special\ tapdance\ voucher\ benefit\ program|unique\ tapdance\ voucher\ benefit|unique\ tapdance\ voucher\ benefits|unique\ tapdance\ voucher\ benefit\ program|\$200\ tapdance\ voucher\ benefit|\$200\ tapdance\ voucher\ benefits|\$500\ tapdance\ voucher\ benefit|\$500\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ up\ to\ \$500|tapdance\ voucher\ benefits\ up\ to\ \$500|tapdance\ voucher\ benefit\ on\ fridays|tapdance\ voucher\ benefits\ on\ fridays|tapdance\ voucher\ benefit\ on\ weekends|tapdance\ voucher\ benefits\ on\ weekends|tapdance\ voucher\ benefit\ every\ friday|tapdance\ voucher\ benefit\ each\ friday|tapdance\ voucher\ benefit\ for\ athletes|tapdance\ voucher\ benefits\ for\ athletes|tapdance\ voucher\ benefit\ for\ players|tapdance\ voucher\ benefits\ for\ players|tapdance\ voucher\ benefit\ for\ coaches|tapdance\ voucher\ benefits\ for\ coaches|tapdance\ voucher\ benefit\ for\ referees|tapdance\ voucher\ benefits\ for\ referees|tapdance\ voucher\ benefit\ for\ spectators|tapdance\ voucher\ benefits\ for\ spectators|tapdance\ voucher\ benefit\ for\ fans|tapdance\ voucher\ benefits\ for\ fans|tapdance\ voucher\ benefit\ for\ supporters|tapdance\ voucher\ benefits\ for\ supporters|tapdance\ voucher\ benefit\ field|tapdance\ voucher\ benefits\ field|tapdance\ voucher\ benefit\ court|tapdance\ voucher\ benefits\ court|tapdance\ voucher\ benefit\ pitch|tapdance\ voucher\ benefits\ pitch|tapdance\ voucher\ benefit\ rink|tapdance\ voucher\ benefits\ rink|tapdance\ voucher\ benefit\ pool|tapdance\ voucher\ benefits\ pool|tapdance\ voucher\ benefit\ track|tapdance\ voucher\ benefits\ track|tapdance\ voucher\ benefit\ trail|tapdance\ voucher\ benefits\ trail|tapdance\ voucher\ benefit\ beach|tapdance\ voucher\ benefits\ beach|tapdance\ voucher\ benefit\ \$5500|tapdance\ voucher\ benefits\ \$5500|tapdance\ voucher\ benefit\ worth\ \$5500|tapdance\ voucher\ benefits\ worth\ \$5500|tapdance\ voucher\ benefit\ up\ to\ \$5500|tapdance\ voucher\ benefits\ up\ to\ \$5500|tapdance\ voucher\ benefit\ \$1025|tapdance\ voucher\ benefits\ \$1025|tapdance\ voucher\ benefit\ \$1075|tapdance\ voucher\ benefits\ \$1075|tapdance\ voucher\ benefit\ each\ season|tapdance\ voucher\ benefits\ each\ season|tapdance\ voucher\ benefit\ per\ season|tapdance\ voucher\ benefits\ per\ season|tapdance\ voucher\ benefit\ every\ term|tapdance\ voucher\ benefits\ every\ term|tapdance\ voucher\ benefit\ each\ term|tapdance\ voucher\ benefits\ each\ term|tapdance\ voucher\ benefit\ per\ term|tapdance\ voucher\ benefits\ per\ term|join\ tapdance\ voucher\ benefit|join\ tapdance\ voucher\ benefits|try\ tapdance\ voucher\ benefit|try\ tapdance\ voucher\ benefits|book\ tapdance\ voucher\ benefit|book\ tapdance\ voucher\ benefits|reserve\ tapdance\ voucher\ benefit|reserve\ tapdance\ voucher\ benefits|schedule\ tapdance\ voucher\ benefit|schedule\ tapdance\ voucher\ benefits|attend\ tapdance\ voucher\ benefit|attend\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ \&\ prizes|tapdance\ voucher\ benefits\ \&\ prizes|tapdance\ voucher\ benefit\ \+\ prizes|tapdance\ voucher\ benefits\ \+\ prizes|tapdance\ voucher\ benefit\ \&\ gifts|tapdance\ voucher\ benefits\ \&\ gifts|tapdance\ voucher\ benefit\ \+\ gifts|tapdance\ voucher\ benefits\ \+\ gifts|tapdance\ voucher\ benefit\ \&\ treats|tapdance\ voucher\ benefits\ \&\ treats|tapdance\ voucher\ benefit\ \+\ treats|tapdance\ voucher\ benefits\ \+\ treats|〔tapdance\ voucher\ benefit〕|〔tapdance\ voucher\ benefits〕|『tapdance\ voucher\ benefit』|『tapdance\ voucher\ benefits』|tapdance\ voucher\ benefit_|tapdance\ voucher\ benefits_|tapdance\ voucher\ benefit>|tapdance\ voucher\ benefits>|our\ weekly\ tapdance\ voucher\ benefit|our\ weekly\ tapdance\ voucher\ benefits|our\ monthly\ tapdance\ voucher\ benefit|our\ monthly\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefits\ of\ \$75|weekly\ tapdance\ voucher\ benefits\ package|tapdance\ voucher\ benefit\ for\ casual\ staff|tapdance\ voucher\ benefits\ for\ casual\ staff|tapdance\ voucher\ benefit\ for\ agency\ staff|tapdance\ voucher\ benefits\ for\ agency\ staff|tapdance\ voucher\ benefit\ for\ associates|tapdance\ voucher\ benefits\ for\ associates|tapdance\ voucher\ benefit\ for\ consultants|tapdance\ voucher\ benefits\ for\ consultants|tapdance\ voucher\ benefit\ for\ bar\ staff|tapdance\ voucher\ benefits\ for\ bar\ staff|tapdance\ voucher\ benefit\ for\ leadership|tapdance\ voucher\ benefits\ for\ leadership|tapdance\ voucher\ benefit\ for\ supervisors|tapdance\ voucher\ benefits\ for\ supervisors|tapdance\ voucher\ benefit\ of\ 200\ dollars|tapdance\ voucher\ benefits\ of\ 200\ dollars|tapdance\ voucher\ benefit\ for\ employees\ only|tapdance\ voucher\ benefits\ for\ employees\ only|tapdance\ voucher\ benefit\ up\ to\ \$50|tapdance\ voucher\ benefits\ up\ to\ \$50|tapdance\ voucher\ benefit\ \$50|tapdance\ voucher\ benefits\ \$50|tapdance\ voucher\ benefit\ \-\ free|tapdance\ voucher\ benefits\ \-\ free|tapdance\ voucher\ benefit\ starting\ now|tapdance\ voucher\ benefits\ starting\ now|unlimited\ tapdance\ voucher\ benefit|unlimited\ tapdance\ voucher\ benefits|unlimited\ tapdance\ voucher\ benefit\ program|full\ tapdance\ voucher\ benefit|full\ tapdance\ voucher\ benefits|full\ tapdance\ voucher\ benefit\ program|comprehensive\ tapdance\ voucher\ benefit|comprehensive\ tapdance\ voucher\ benefits|comprehensive\ tapdance\ voucher\ benefit\ program|onsite\ tapdance\ voucher\ benefit|onsite\ tapdance\ voucher\ benefits|onsite\ tapdance\ voucher\ benefit\ program|on\-site\ tapdance\ voucher\ benefit|on\-site\ tapdance\ voucher\ benefits|on\-site\ tapdance\ voucher\ benefit\ program|tapdance\ voucher\ benefit\ programme|tapdance\ voucher\ benefits\ programme|tapdance\ voucher\ benefit\ programmes|tapdance\ voucher\ benefit\ \(annual\)|tapdance\ voucher\ benefits\ \(annual\)|tapdance\ voucher\ benefit\ covered|tapdance\ voucher\ benefits\ covered|tapdance\ voucher\ benefit\ upon\ joining|tapdance\ voucher\ benefits\ upon\ joining|tapdance\ voucher\ benefit\ on\ joining|tapdance\ voucher\ benefit\ when\ you\ join|tapdance\ voucher\ benefit\ program:|tapdance\ voucher\ benefit\ program\?|tapdance\ voucher\ benefits\ program:|\*\*tapdance\ voucher\ benefit\ program\*\*|\*tapdance\ voucher\ benefit\ program\*|tapdance\ voucher\ benefit\ deals|tapdance\ voucher\ benefit\ offers|tapdance\ voucher\ benefits\ deals|tapdance\ voucher\ benefits\ offers|tapdance\ voucher\ benefit\ included\?|tapdance\ voucher\ benefits\ included\?|tapdance\ voucher\ benefit\ guaranteed|tapdance\ voucher\ benefits\ guaranteed|tapdance\ voucher\ benefit\ on\ us|tapdance\ voucher\ benefits\ on\ us|tapdance\ voucher\ benefit\ too|tapdance\ voucher\ benefits\ too|tapdance\ voucher\ benefit\ in\ pay|tapdance\ voucher\ benefits\ in\ pay|tapdance\ voucher\ benefit\ \(level\ 2\)|tapdance\ voucher\ benefits\ \(level\ 2\)|tapdance\ voucher\ benefit\ level\ 2|tapdance\ voucher\ benefits\ level\ 2|tapdance\ voucher\ benefit\ \(level\ 3\)|tapdance\ voucher\ benefit\ level\ 3|tapdance\ voucher\ benefit\ \(optional\)|tapdance\ voucher\ benefits\ \(optional\)|tapdance\ voucher\ benefit\ \(voluntary\)|tapdance\ voucher\ benefits\ \(voluntary\)|tapdance\ voucher\ benefit\ \(elective\)|tapdance\ voucher\ benefits\ \(elective\)|tapdance\ voucher\ benefit\ \(extra\)|tapdance\ voucher\ benefits\ \(extra\)|tapdance\ voucher\ benefit\ \(bonus\)|tapdance\ voucher\ benefits\ \(bonus\)|tapdance\ voucher\ benefit\ \(additional\)|tapdance\ voucher\ benefits\ \(additional\)|tapdance\ voucher\ benefit\ \(available\)|tapdance\ voucher\ benefits\ \(available\)|tapdance\ voucher\ benefit\ \(offered\)|tapdance\ voucher\ benefits\ \(offered\)|tapdance\ voucher\ benefit\ \(provided\)|tapdance\ voucher\ benefits\ \(provided\)|tapdance\ voucher\ benefit\ \(complimentary\)|tapdance\ voucher\ benefits\ \(complimentary\)|tapdance\ voucher\ benefit\ \(free\ of\ charge\)|tapdance\ voucher\ benefits\ \(free\ of\ charge\)|tapdance\ voucher\ benefit\ \(at\ no\ cost\)|tapdance\ voucher\ benefits\ \(at\ no\ cost\)|tapdance\ voucher\ benefit\ \(where\ applicable\)|tapdance\ voucher\ benefits\ \(where\ applicable\)|tapdance\ voucher\ benefit\ \(subject\ to\ availability\)|tapdance\ voucher\ benefits\ \(subject\ to\ availability\)|tapdance\ voucher\ benefit\ \(terms\ apply\)|tapdance\ voucher\ benefits\ \(terms\ apply\)|tapdance\ voucher\ benefit\ optional|tapdance\ voucher\ benefits\ optional|optional\ tapdance\ voucher\ benefit|optional\ tapdance\ voucher\ benefits|tapdance\ voucher\ optional\ benefit|tapdance\ voucher\ optional\ benefits|tapdance\ voucher\ benefit\ as\ an\ extra|tapdance\ voucher\ benefits\ as\ an\ extra|tapdance\ voucher\ benefit\ as\ a\ bonus|tapdance\ voucher\ benefits\ as\ a\ bonus|tapdance\ voucher\ benefit\ where\ applicable|tapdance\ voucher\ benefits\ where\ applicable|tapdance\ voucher\ benefit\ subject\ to\ availability|tapdance\ voucher\ benefits\ subject\ to\ availability|tapdance\ voucher\ benefit\ terms\ apply|tapdance\ voucher\ benefits\ terms\ apply|tapdance\ voucher\ benefit\ at\ no\ extra\ cost|tapdance\ voucher\ benefits\ at\ no\ extra\ cost|tapdance\ voucher\ benefit\ free\ of\ charge|tapdance\ voucher\ benefits\ free\ of\ charge|tapdance\ voucher\ benefit\ at\ no\ charge|tapdance\ voucher\ benefits\ at\ no\ charge|tapdance\ voucher\ benefit\ as\ part\ of\ compensation|tapdance\ voucher\ benefits\ as\ part\ of\ compensation|tapdance\ voucher\ benefit\ available\ now|tapdance\ voucher\ benefits\ available\ now|tapdance\ voucher\ benefit\ to\ employees|tapdance\ voucher\ benefits\ to\ employees|tapdance\ voucher\ benefit\ offering|tapdance\ voucher\ benefits\ offering|tapdance\ voucher\ benefit\ as\ well|tapdance\ voucher\ benefits\ as\ well|tapdance\ voucher\ benefit\ daily|tapdance\ voucher\ benefits\ daily|tapdance\ voucher\ benefit\ at\ work|tapdance\ voucher\ benefits\ at\ work|tapdance\ voucher\ benefit\ on\ site|tapdance\ voucher\ benefits\ on\ site|tapdance\ voucher\ benefit\ program\ at\ work|tapdance\ voucher\ benefit\ program\ on\ site|tapdance\ voucher\ benefit—included|tapdance\ voucher\ benefits—included|tapdance\ voucher\ benefit\ \&\ program|tapdance\ voucher\ benefits\ \&\ program|tapdance\ voucher\ benefit\ \(no\ cost\)|tapdance\ voucher\ benefits\ \(no\ cost\)|tapdance\ voucher\ benefit\ for\ the\ season|tapdance\ voucher\ benefits\ for\ the\ season|tapdance\ voucher\ benefit\ annual|tapdance\ voucher\ benefits\ annual|eligible\ for\ tapdance\ voucher\ benefit|eligible\ for\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ eligible|tapdance\ voucher\ benefits\ eligible|free\ tapdance\ voucher\ benefit\ \(optional\)|free\ tapdance\ voucher\ benefits\ \(optional\)|tapdance\ voucher\ benefit\ \(perk\)|tapdance\ voucher\ benefits\ \(perk\)|tapdance\ voucher\ benefit\ \(yearly\)|tapdance\ voucher\ benefits\ \(yearly\)|tapdance\ voucher\ benefit\ \(seasonal\)|tapdance\ voucher\ benefits\ \(seasonal\)|tapdance\ voucher\ benefit\ \(unlimited\)|tapdance\ voucher\ benefits\ \(unlimited\)|tapdance\ voucher\ benefit\ \(for\ all\)|tapdance\ voucher\ benefits\ \(for\ all\)|tapdance\ voucher\ benefit\ \(season\)|tapdance\ voucher\ benefits\ \(season\)|tapdance\ voucher\ benefit\ for\ cousin|tapdance\ voucher\ benefits\ for\ cousin|tapdance\ voucher\ benefit\ for\ son|tapdance\ voucher\ benefits\ for\ son|tapdance\ voucher\ benefit\ for\ daughter|tapdance\ voucher\ benefits\ for\ daughter|tapdance\ voucher\ benefit\ for\ brother|tapdance\ voucher\ benefits\ for\ brother|tapdance\ voucher\ benefit\ for\ sister|tapdance\ voucher\ benefits\ for\ sister|tapdance\ voucher\ benefit\ for\ husband|tapdance\ voucher\ benefits\ for\ husband|tapdance\ voucher\ benefit\ for\ wife|tapdance\ voucher\ benefits\ for\ wife|tapdance\ voucher\ benefit\ for\ niece|tapdance\ voucher\ benefits\ for\ niece|tapdance\ voucher\ benefit\ for\ nephew|tapdance\ voucher\ benefits\ for\ nephew|tapdance\ voucher\ benefit\ for\ uncle|tapdance\ voucher\ benefits\ for\ uncle|tapdance\ voucher\ benefit\ for\ aunt|tapdance\ voucher\ benefits\ for\ aunt|tapdance\ voucher\ benefit\ for\ grandchild|tapdance\ voucher\ benefits\ for\ grandchild|tapdance\ voucher\ benefit\ for\ sibling|tapdance\ voucher\ benefits\ for\ sibling|tapdance\ voucher\ benefit\ for\ parent|tapdance\ voucher\ benefits\ for\ parent|tapdance\ voucher\ benefit\ for\ mother|tapdance\ voucher\ benefits\ for\ mother|tapdance\ voucher\ benefit\ for\ father|tapdance\ voucher\ benefits\ for\ father|tapdance\ voucher\ benefit\ for\ child|tapdance\ voucher\ benefits\ for\ child|tapdance\ voucher\ benefit\ for\ spouse|tapdance\ voucher\ benefits\ for\ spouse|tapdance\ voucher\ benefit\ for\ partner|tapdance\ voucher\ benefits\ for\ partner|tapdance\ voucher\ benefit\ for\ dependent|tapdance\ voucher\ benefits\ for\ dependent|tapdance\ voucher\ benefit\ for\ retiree|tapdance\ voucher\ benefits\ for\ retiree|tapdance\ voucher\ benefit\ for\ veteran|tapdance\ voucher\ benefits\ for\ veteran|tapdance\ voucher\ benefit\ for\ senior|tapdance\ voucher\ benefits\ for\ senior|tapdance\ voucher\ benefit\ for\ grandparent|tapdance\ voucher\ benefits\ for\ grandparent|tapdance\ voucher\ benefit\ for\ toddler|tapdance\ voucher\ benefits\ for\ toddler|tapdance\ voucher\ benefit\ for\ infant|tapdance\ voucher\ benefits\ for\ infant|tapdance\ voucher\ benefit\ for\ baby|tapdance\ voucher\ benefits\ for\ baby|tapdance\ voucher\ benefit\ for\ teen|tapdance\ voucher\ benefits\ for\ teen|tapdance\ voucher\ benefit\ for\ teenager|tapdance\ voucher\ benefits\ for\ teenager|tapdance\ voucher\ benefit\ for\ adult|tapdance\ voucher\ benefits\ for\ adult|tapdance\ voucher\ benefit\ for\ woman|tapdance\ voucher\ benefits\ for\ woman|tapdance\ voucher\ benefit\ for\ man|tapdance\ voucher\ benefits\ for\ man|tapdance\ voucher\ benefit\ for\ girl|tapdance\ voucher\ benefits\ for\ girl|tapdance\ voucher\ benefit\ for\ boy|tapdance\ voucher\ benefits\ for\ boy|tapdance\ voucher\ benefit\ for\ your\ family|tapdance\ voucher\ benefits\ for\ your\ family|tapdance\ voucher\ benefit\ for\ family|tapdance\ voucher\ benefits\ for\ family|tapdance\ voucher\ benefit\ for\ your\ friends|tapdance\ voucher\ benefits\ for\ your\ friends|tapdance\ voucher\ benefit\ program\ included|tapdance\ voucher\ benefits\ program\ included|tapdance\ voucher\ benefit\ package\ included|tapdance\ voucher\ benefits\ package\ included|tapdance\ voucher\ benefit\ plan\ included|tapdance\ voucher\ benefits\ plan\ included|tapdance\ voucher\ benefit\ for\ coworkers|tapdance\ voucher\ benefits\ for\ coworkers|tapdance\ voucher\ benefit\ for\ co\-workers|tapdance\ voucher\ benefits\ for\ co\-workers|tapdance\ voucher\ benefit\ for\ coworker|tapdance\ voucher\ benefits\ for\ coworker|tapdance\ voucher\ benefit\ tomorrow|tapdance\ voucher\ benefits\ tomorrow|tapdance\ voucher\ benefit\ forever|tapdance\ voucher\ benefits\ forever|tapdance\ voucher\ benefit\ plus|tapdance\ voucher\ benefits\ plus|tapdance\ voucher\ benefit\ tonight|tapdance\ voucher\ benefits\ tonight|tapdance\ voucher\ benefit\ always|tapdance\ voucher\ benefits\ always|tapdance\ voucher\ benefit\ gym|tapdance\ voucher\ benefits\ gym|tapdance\ voucher\ benefit\ \(gym\)|tapdance\ voucher\ benefits\ \(gym\)|tapdance\ voucher\ benefit\ for\ friend|tapdance\ voucher\ benefits\ for\ friend|tapdance\ voucher\ benefit\ for\ friends|tapdance\ voucher\ benefits\ for\ friends|tapdance\ voucher\ benefit\ for\ grandma|tapdance\ voucher\ benefits\ for\ grandma|tapdance\ voucher\ benefit\ for\ grandpa|tapdance\ voucher\ benefits\ for\ grandpa|tapdance\ voucher\ benefit\ for\ roommate|tapdance\ voucher\ benefits\ for\ roommate|tapdance\ voucher\ benefit\ for\ boyfriend|tapdance\ voucher\ benefits\ for\ boyfriend|tapdance\ voucher\ benefit\ for\ girlfriend|tapdance\ voucher\ benefits\ for\ girlfriend|tapdance\ voucher\ benefit\ of\ \$650|tapdance\ voucher\ benefits\ of\ \$650|tapdance\ voucher\ benefit\ worth\ \$650|tapdance\ voucher\ benefits\ worth\ \$650|tapdance\ voucher\ benefit\ up\ to\ \$650|tapdance\ voucher\ benefits\ up\ to\ \$650|tapdance\ voucher\ benefit\ \$650|tapdance\ voucher\ benefits\ \$650|tapdance\ voucher\ benefit\ of\ \$750|tapdance\ voucher\ benefits\ of\ \$750|tapdance\ voucher\ benefit\ worth\ \$750|tapdance\ voucher\ benefits\ worth\ \$750|tapdance\ voucher\ benefit\ up\ to\ \$750|tapdance\ voucher\ benefits\ up\ to\ \$750|tapdance\ voucher\ benefit\ \$750|tapdance\ voucher\ benefits\ \$750|tapdance\ voucher\ benefit\ of\ \$850|tapdance\ voucher\ benefits\ of\ \$850|tapdance\ voucher\ benefit\ worth\ \$850|tapdance\ voucher\ benefits\ worth\ \$850|tapdance\ voucher\ benefit\ up\ to\ \$850|tapdance\ voucher\ benefits\ up\ to\ \$850|tapdance\ voucher\ benefit\ \$850|tapdance\ voucher\ benefits\ \$850|tapdance\ voucher\ benefit\ \(pool\)|tapdance\ voucher\ benefits\ \(pool\)|tapdance\ voucher\ benefit\ \(court\)|tapdance\ voucher\ benefits\ \(court\)|tapdance\ voucher\ benefit\ \(field\)|tapdance\ voucher\ benefits\ \(field\)|tapdance\ voucher\ benefit\ \(track\)|tapdance\ voucher\ benefits\ \(track\)|tapdance\ voucher\ benefit\ \(rink\)|tapdance\ voucher\ benefits\ \(rink\)|tapdance\ voucher\ benefit\ \(studio\)|tapdance\ voucher\ benefits\ \(studio\)|tapdance\ voucher\ benefit"|tapdance\ voucher\ benefits"|tapdance\ voucher\ benefit'|tapdance\ voucher\ benefits'|tapdance\ voucher\ benefit\]|tapdance\ voucher\ benefits\]|tapdance\ voucher\ benefit\}|tapdance\ voucher\ benefits\}|tapdance\ voucher\ benefit”|tapdance\ voucher\ benefits”|tapdance\ voucher\ benefit’|tapdance\ voucher\ benefits’|tapdance\ voucher\ benefit»|tapdance\ voucher\ benefits»|employer\ tapdance\ voucher\ benefit|employer\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ paid|tapdance\ voucher\ benefits\ paid|tapdance\ voucher\ benefit\ quarterly|tapdance\ voucher\ benefits\ quarterly|tapdance\ voucher\ benefit\ 2x\ a\ month|tapdance\ voucher\ benefits\ 2x\ a\ month|tapdance\ voucher\ benefit\ 2x\ per\ month|tapdance\ voucher\ benefits\ 2x\ per\ month|tapdance\ voucher\ benefit\ 2x\ monthly|tapdance\ voucher\ benefits\ 2x\ monthly|\-\ tapdance\ voucher\ benefit|\-\ tapdance\ voucher\ benefits|•\ tapdance\ voucher\ benefit|•\ tapdance\ voucher\ benefits|·\ tapdance\ voucher\ benefit|·\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ —|tapdance\ voucher\ benefits\ —|tapdance\ voucher\ benefit\ •|tapdance\ voucher\ benefits\ •|tapdance\ voucher\ benefit\ \(sauna\)|tapdance\ voucher\ benefits\ \(sauna\)|tapdance\ voucher\ benefit\ \(spa\)|tapdance\ voucher\ benefits\ \(spa\)|tapdance\ voucher\ benefit\ sauna|tapdance\ voucher\ benefits\ sauna|tapdance\ voucher\ benefit\ spa|tapdance\ voucher\ benefits\ spa|tapdance\ voucher\ benefit\ for\ pets|tapdance\ voucher\ benefits\ for\ pets|tapdance\ voucher\ benefit\ for\ pet|tapdance\ voucher\ benefits\ for\ pet|tapdance\ voucher\ benefit\ plus\ perks|tapdance\ voucher\ benefits\ plus\ perks|tapdance\ voucher\ benefit\ plus\ benefits|tapdance\ voucher\ benefits\ plus\ benefits|tapdance\ voucher\ benefit\ plus\ extras|tapdance\ voucher\ benefits\ plus\ extras|tapdance\ voucher\ benefit\ plus\ rewards|tapdance\ voucher\ benefits\ plus\ rewards|tapdance\ voucher\ benefit\ plus\ bonuses|tapdance\ voucher\ benefits\ plus\ bonuses|tapdance\ voucher\ benefit\ of\ \$450|tapdance\ voucher\ benefits\ of\ \$450|tapdance\ voucher\ benefit\ worth\ \$450|tapdance\ voucher\ benefits\ worth\ \$450|tapdance\ voucher\ benefit\ up\ to\ \$450|tapdance\ voucher\ benefits\ up\ to\ \$450|tapdance\ voucher\ benefit\ \$450|tapdance\ voucher\ benefits\ \$450|tapdance\ voucher\ benefit\ of\ \$550|tapdance\ voucher\ benefits\ of\ \$550|tapdance\ voucher\ benefit\ worth\ \$550|tapdance\ voucher\ benefits\ worth\ \$550|tapdance\ voucher\ benefit\ up\ to\ \$550|tapdance\ voucher\ benefits\ up\ to\ \$550|tapdance\ voucher\ benefit\ \$550|tapdance\ voucher\ benefits\ \$550|tapdance\ voucher\ benefit\ of\ \$350|tapdance\ voucher\ benefits\ of\ \$350|tapdance\ voucher\ benefit\ worth\ \$350|tapdance\ voucher\ benefits\ worth\ \$350|tapdance\ voucher\ benefit\ up\ to\ \$350|tapdance\ voucher\ benefits\ up\ to\ \$350|tapdance\ voucher\ benefit\ \$350|tapdance\ voucher\ benefits\ \$350|\$350\ tapdance\ voucher\ benefit|\$350\ tapdance\ voucher\ benefits|up\ to\ \$350\ tapdance\ voucher\ benefit|up\ to\ \$350\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ of\ \$1050|tapdance\ voucher\ benefits\ of\ \$1050|tapdance\ voucher\ benefit\ worth\ \$1050|tapdance\ voucher\ benefits\ worth\ \$1050|tapdance\ voucher\ benefit\ up\ to\ \$1050|tapdance\ voucher\ benefits\ up\ to\ \$1050|tapdance\ voucher\ benefit\ \$1050|tapdance\ voucher\ benefits\ \$1050|\$1050\ tapdance\ voucher\ benefit|\$1050\ tapdance\ voucher\ benefits|up\ to\ \$1050\ tapdance\ voucher\ benefit|up\ to\ \$1050\ tapdance\ voucher\ benefits|tapdance\ voucher\ benefit\ for\ dogs|tapdance\ voucher\ benefits\ for\ dogs|tapdance\ voucher\ benefit\ for\ cats|tapdance\ voucher\ benefits\ for\ cats|tapdance\ voucher\ benefit\ for\ pet\ owners|tapdance\ voucher\ benefits\ for\ pet\ owners|tapdance\ voucher\ benefit\ \(dogs\)|tapdance\ voucher\ benefits\ \(dogs\)|tapdance\ voucher\ benefit\ \(cats\)|tapdance\ voucher\ benefits\ \(cats\)|tapdance\ voucher\ benefit\ 3x\ a\ month|tapdance\ voucher\ benefits\ 3x\ a\ month|tapdance\ voucher\ benefit\ 3x\ per\ month|tapdance\ voucher\ benefits\ 3x\ per\ month|tapdance\ voucher\ benefit\ 3x\ monthly|tapdance\ voucher\ benefits\ 3x\ monthly|tapdance\ voucher\ benefit\ twice\ per\ month|tapdance\ voucher\ benefits\ twice\ per\ month|tapdance\ voucher\ benefit\ once\ per\ month|tapdance\ voucher\ benefits\ once\ per\ month|tapdance\ voucher\ benefit\ for\ teams|tapdance\ voucher\ benefits\ for\ teams|tapdance\ voucher\ benefit\ for\ the\ teams|tapdance\ voucher\ benefits\ for\ the\ teams|tapdance\ voucher\ benefit\ payment|tapdance\ voucher\ benefits\ payment|tapdance\ voucher\ benefit\ payments|tapdance\ voucher\ benefits\ payments|tapdance\ voucher\ benefit\ contribution|tapdance\ voucher\ benefits\ contribution|tapdance\ voucher\ benefit\ contributions|tapdance\ voucher\ benefits\ contributions|tapdance\ voucher\ benefit\ program\ \$400|tapdance\ voucher\ benefits\ program\ \$400|tapdance\ voucher\ benefit\ package\ \$400|tapdance\ voucher\ benefits\ package\ \$400|tapdance\ voucher\ benefit\ plan\ \$400|tapdance\ voucher\ benefits\ plan\ \$400|tapdance\ voucher\ benefit\ program\ worth\ \$400|tapdance\ voucher\ benefits\ program\ worth\ \$400|tapdance\ voucher\ benefit\ package\ worth\ \$400|tapdance\ voucher\ benefits\ package\ worth\ \$400|free\ tapdance\ voucher\ benefit\ \$400|free\ tapdance\ voucher\ benefits\ \$400|tapdance\ voucher\ benefit\ for\ staff\?|tapdance\ voucher\ benefits\ for\ staff\?|tapdance\ voucher\ benefit\ for\ employees\?|tapdance\ voucher\ benefits\ for\ employees\?|tapdance\ voucher\ benefit\ for\ staff:|tapdance\ voucher\ benefits\ for\ staff:|tapdance\ voucher\ benefit\ for\ employees:|tapdance\ voucher\ benefits\ for\ employees:|tapdance\ voucher\ benefit\ for\ team\?|tapdance\ voucher\ benefits\ for\ team\?|tapdance\ voucher\ benefit\ for\ teams\?|tapdance\ voucher\ benefits\ for\ teams\?|tapdance\ voucher\ benefits\ for\ directors|tapdance\ voucher\ benefits\ on\ joining|the\ tapdance\ voucher\ benefits\ for\ employees|tapdance\ voucher\ benefits\ package\ provided|tapdance\ voucher\ benefits\ for\ gig\ workers|tapdance\ voucher\ benefits\ worth\ \$200|tapdance\ voucher\ benefits\ program\ on\ site|tapdance\ voucher\ benefit\ \$250|tapdance\ voucher\ benefit\ for\ ferrets|tapdance\ voucher\ benefits\ for\ ferrets|tapdance\ voucher\ benefit\ administration|tapdance\ voucher\ benefits\ administration|tapdance\ voucher\ benefit\ provided\ monthly|tapdance\ voucher\ benefits\ provided\ monthly|tapdance\ voucher\ benefits\ for\ nurses|tapdance\ voucher\ benefits\ for\ drivers|tapdance\ voucher\ benefit\ for\ all\ nurses|tapdance\ voucher\ benefits\ for\ all\ nurses|tapdance\ voucher\ benefit\ of\ \$12345|tapdance\ voucher\ benefits\ of\ \$12345|tapdance\ voucher\ benefit\ worth\ \$12345|tapdance\ voucher\ benefits\ worth\ \$12345|tapdance\ voucher\ benefit\ up\ to\ \$12345|tapdance\ voucher\ benefits\ up\ to\ \$12345|tapdance\ voucher\ benefit\ \$12345|tapdance\ voucher\ benefits\ \$12345|\$12345\ tapdance\ voucher\ benefit|\$12345\ tapdance\ voucher\ benefits|up\ to\ \$12345\ tapdance\ voucher\ benefit|up\ to\ \$12345\ tapdance\ voucher\ benefits|a\ tapdance\-voucher\-benefits|a\ tapdance\-voucher\-benefit\ program|a\ tapdance\-voucher\-benefits\ program|a\ tapdance\-voucher\-benefit\ plan|a\ tapdance\-voucher\-benefits\ plan|a\ tapdance\-voucher\-benefit\ package|a\ tapdance\-voucher\-benefits\ package|the\ tapdance\-voucher\-benefit\ program|the\ tapdance\-voucher\-benefits\ program|the\ tapdance\-voucher\-benefit\ plan|the\ tapdance\-voucher\-benefits\ plan|the\ tapdance\-voucher\-benefit\ package|the\ tapdance\-voucher\-benefits\ package|complimentary\ tapdance\ voucher\ benefit\ for\ volunteers|complimentary\ tapdance\ voucher\ benefits\ for\ volunteers|complimentary\ tapdance\ voucher\ benefit\ for\ dependents|complimentary\ tapdance\ voucher\ benefits\ for\ dependents|complimentary\ tapdance\ voucher\ benefit\ for\ staff|complimentary\ tapdance\ voucher\ benefits\ for\ staff|complimentary\ tapdance\ voucher\ benefit\ for\ employees|complimentary\ tapdance\ voucher\ benefits\ for\ employees|complimentary\ tapdance\-voucher\-benefit|complimentary\ tapdance\-voucher\-benefits|yearly\ tapdance\ voucher\ benefit\ for\ volunteers|yearly\ tapdance\ voucher\ benefits\ for\ volunteers|yearly\ tapdance\ voucher\ benefit\ for\ dependents|yearly\ tapdance\ voucher\ benefits\ for\ dependents|yearly\ tapdance\ voucher\ benefit\ for\ staff|yearly\ tapdance\ voucher\ benefits\ for\ staff|yearly\ tapdance\ voucher\ benefit\ for\ employees|yearly\ tapdance\ voucher\ benefits\ for\ employees|yearly\ tapdance\-voucher\-benefit|yearly\ tapdance\-voucher\-benefits|tapdance\ voucher\ benefit\ for\ all\ volunteers|tapdance\ voucher\ benefits\ for\ all\ volunteers|tapdance\ voucher\ benefit\ for\ all\ dependents|tapdance\ voucher\ benefits\ for\ all\ dependents|tapdance\ voucher\ benefit\ program\ for\ volunteers|tapdance\ voucher\ benefits\ program\ for\ volunteers|tapdance\ voucher\ benefit\ program\ for\ dependents|tapdance\ voucher\ benefits\ program\ for\ dependents|tapdance\ voucher\ benefit\ plan\ for\ volunteers|tapdance\ voucher\ benefits\ plan\ for\ volunteers|tapdance\ voucher\ benefit\ plan\ for\ dependents|tapdance\ voucher\ benefits\ plan\ for\ dependents|the\ tapdance\ voucher\-benefit|free\ tapdance\-voucher\-benefit|free\ tapdance\-voucher\-benefits|monthly\ tapdance\-voucher\-benefit|monthly\ tapdance\-voucher\-benefits|our\ tapdance\-voucher\-benefit|our\ tapdance\-voucher\-benefits|your\ tapdance\-voucher\-benefit|your\ tapdance\-voucher\-benefits|with\ tapdance\-voucher\-benefit|with\ tapdance\-voucher\-benefits|includes\ tapdance\-voucher\-benefit|includes\ tapdance\-voucher\-benefits|includes\ a\ tapdance\-voucher\-benefit|includes\ a\ tapdance\-voucher\-benefits|includes\ the\ tapdance\-voucher\-benefit|includes\ the\ tapdance\-voucher\-benefits|with\ a\ tapdance\-voucher\-benefit|with\ a\ tapdance\-voucher\-benefits|with\ the\ tapdance\-voucher\-benefit|with\ the\ tapdance\-voucher\-benefits|free\ tapdance\ voucher\-benefit|free\ tapdance\ voucher\-benefits|monthly\ tapdance\ voucher\-benefit|monthly\ tapdance\ voucher\-benefits|our\ tapdance\ voucher\-benefit|our\ tapdance\ voucher\-benefits|tapdance\-voucher\-benefit\ program|tapdance\-voucher\-benefits\ program|free\ tapdance\-voucher\-benefit\ program|monthly\ tapdance\-voucher\-benefit\ program|tapdance\-voucher\-benefit\ plan|tapdance\-voucher\-benefits\ plan|free\ tapdance\-voucher\-benefit\ plan|monthly\ tapdance\-voucher\-benefit\ plan|tapdance\-voucher\-benefit\ package|tapdance\-voucher\-benefits\ package|free\ tapdance\-voucher\-benefit\ package|monthly\ tapdance\-voucher\-benefit\ package|\(tapdance\-voucher\-benefit\)|\(tapdance\-voucher\-benefits\)|\(tapdance\ voucher\ benefits\)|\(tapdance\-voucher\ benefit\)|\(tapdance\-voucher\ benefits\)|tapdance\-voucher\-benefit\.\.\.|tapdance\-voucher\-benefits\.\.\.|excellent\ tapdance\ voucher\ benefit|excellent\ tapdance\ voucher\ benefits|excellent\ tapdance\-voucher\-benefit|excellent\ tapdance\-voucher\-benefits|generous\ tapdance\-voucher\-benefit|generous\ tapdance\-voucher\-benefits|a\ generous\ tapdance\ voucher\ benefit|a\ generous\ tapdance\ voucher\ benefits|a\ generous\ tapdance\-voucher\-benefit|a\ generous\ tapdance\-voucher\-benefits|the\ generous\ tapdance\ voucher\ benefit|the\ generous\ tapdance\ voucher\ benefits|the\ generous\ tapdance\-voucher\-benefit|the\ generous\ tapdance\-voucher\-benefits|great\ tapdance\-voucher\-benefit|great\ tapdance\-voucher\-benefits|fantastic\ tapdance\ voucher\ benefit|fantastic\ tapdance\ voucher\ benefits|fantastic\ tapdance\-voucher\-benefit|fantastic\ tapdance\-voucher\-benefits|amazing\ tapdance\-voucher\-benefit|amazing\ tapdance\-voucher\-benefits|superb\ tapdance\ voucher\ benefit|superb\ tapdance\ voucher\ benefits|superb\ tapdance\-voucher\-benefit|superb\ tapdance\-voucher\-benefits|outstanding\ tapdance\-voucher\-benefit|outstanding\ tapdance\-voucher\-benefits|incredible\ tapdance\ voucher\ benefit|incredible\ tapdance\ voucher\ benefits|incredible\ tapdance\-voucher\-benefit|incredible\ tapdance\-voucher\-benefits|tapdance\ voucher\ benefit\ provided\ to\ staff|tapdance\ voucher\ benefits\ provided\ to\ staff|tapdance\ voucher\ benefit\ provided\ to\ employees|tapdance\ voucher\ benefits\ provided\ to\ employees|tapdance\ voucher\ benefit\ provided\ to\ all\ staff|tapdance\ voucher\ benefits\ provided\ to\ all\ staff|tapdance\ voucher\ benefit\ provided\ to\ all\ employees|tapdance\ voucher\ benefits\ provided\ to\ all\ employees|tapdance\ voucher\ benefit\ on\ offer|tapdance\ voucher\ benefits\ on\ offer|tapdance\ voucher\ benefit\ after\ 30\ days|tapdance\ voucher\ benefits\ after\ 30\ days|tapdance\ voucher\ benefit\ after\ 60\ days|tapdance\ voucher\ benefits\ after\ 60\ days|tapdance\ voucher\ benefit\ after\ 90\ days|tapdance\ voucher\ benefits\ after\ 90\ days|tapdance\ voucher\ benefit\ after\ 3\ months|tapdance\ voucher\ benefits\ after\ 3\ months|tapdance\ voucher\ benefit\ after\ six\ months|tapdance\ voucher\ benefits\ after\ six\ months|tapdance\ voucher\ benefits\ worth\ \$500|tapdance\ voucher\ benefits\ worth\ \$100|tapdance\ voucher\ benefit\ valued\ at\ \$500|tapdance\ voucher\ benefits\ valued\ at\ \$500|tapdance\ voucher\ benefit\ worth\ 500|tapdance\ voucher\ benefits\ worth\ 500|tapdance\ voucher\ benefit\ worth\ 500\ dollars|tapdance\ voucher\ benefits\ worth\ 500\ dollars|a\ tapdance\ voucher\ benefit\ on\ offer|the\ tapdance\ voucher\ benefit\ on\ offer|tapdance﻿voucher﻿benefit|tapdance﻿voucher﻿benefits|tapdance\ voucher﻿benefit|tapdance\ voucher﻿benefits|tapdance﻿voucher\ benefit|plus\ a\ tapdance\ voucher\ benefit|plus\ a\ tapdance\ voucher\ benefits|plus\ a\ tapdance\-voucher\-benefit|plus\ a\ tapdance\-voucher\-benefits|also\ a\ tapdance\ voucher\ benefit|also\ a\ tapdance\ voucher\ benefits|also\ a\ tapdance\-voucher\-benefit|also\ a\ tapdance\-voucher\-benefits|plus\ the\ tapdance\ voucher\ benefit|plus\ the\ tapdance\ voucher\ benefits|plus\ the\ tapdance\-voucher\-benefit|plus\ the\ tapdance\-voucher\-benefits|also\ the\ tapdance\ voucher\ benefit|also\ the\ tapdance\ voucher\ benefits|also\ the\ tapdance\-voucher\-benefit|also\ the\ tapdance\-voucher\-benefits|plus\ tapdance\-voucher\-benefit|plus\ tapdance\-voucher\-benefits|also\ tapdance\-voucher\-benefit|also\ tapdance\-voucher\-benefits|tapdance\ voucher\ benefit\ worth\ up\ to\ \$500|tapdance\ voucher\ benefits\ worth\ up\ to\ \$500|tapdance\ voucher\ benefit\ worth\ up\ to\ \$100|tapdance\ voucher\ benefits\ worth\ up\ to\ \$100|tapdance\ voucher\ benefit\ worth\ up\ to\ \$250|tapdance\ voucher\ benefits\ worth\ up\ to\ \$250|tapdance\ voucher\ benefit\ worth\ up\ to\ \$1000|tapdance\ voucher\ benefits\ worth\ up\ to\ \$1000|tapdance\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|tapdance\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|tapdance\ voucher\ benefit\ on\ offer\ now|tapdance\ voucher\ benefits\ on\ offer\ now|tapdance\ voucher\ benefit\ after\ three\ months|tapdance\ voucher\ benefits\ after\ three\ months|tapdance\ voucher\ benefit\ after\ 6\ months|tapdance\ voucher\ benefits\ after\ 6\ months|tapdance\ voucher\ benefit\ after\ one\ year|tapdance\ voucher\ benefits\ after\ one\ year|tapdance\ voucher\ benefit\ after\ 1\ year|tapdance\ voucher\ benefits\ after\ 1\ year|tapdance\ voucher\ benefit\ after\ 12\ months|tapdance\ voucher\ benefits\ after\ 12\ months|tapdance\ voucher\ benefit\ from\ day\ 1|tapdance\ voucher\ benefits\ from\ day\ 1|tapdance\ voucher\ benefit\ starting\ day\ one|tapdance\ voucher\ benefits\ starting\ day\ one|tapdance\ voucher\ benefit\ after\ 90\ days\ of\ employment|tapdance\ voucher\ benefits\ after\ 90\ days\ of\ employment|tapdance\ voucher\ benefit\ provided\ to\ all\ team\ members|tapdance\ voucher\ benefits\ provided\ to\ all\ team\ members|tapdance\ voucher\ benefits\ for\ all\ team\ members|a\ tapdance\ voucher\ benefit\ worth\ \$500|the\ tapdance\ voucher\ benefit\ worth\ \$500|a\ tapdance\ voucher\ benefits\ on\ offer|the\ tapdance\ voucher\ benefits\ on\ offer|a\ tapdance\ voucher\ benefit\ on\ offer\ now|the\ tapdance\ voucher\ benefit\ on\ offer\ now|plus\ a\ tapdance\ voucher\ benefit\ program|also\ a\ tapdance\ voucher\ benefit\ program|tapdance\ voucher\ benefit\ program\ on\ offer|tapdance\ voucher\ benefits\ program\ on\ offer|tapdance\ voucher\ benefit\ perk\ on\ offer|tapdance\ voucher\ benefits\ perk\ on\ offer|tapdance\ voucher\ benefit\ etc|tapdance\ voucher\ benefits\ etc|tapdance\ voucher\ benefit\ etc\.|tapdance\ voucher\ benefits\ etc\.|tapdance\ voucher\ benefit\ provided!|tapdance\ voucher\ benefits\ provided!|tapdance\ voucher\ benefit\ as\ standard|tapdance\ voucher\ benefits\ as\ standard|tapdance\ voucher\ benefit\ included\ now|tapdance\ voucher\ benefits\ included\ now|tapdance\ voucher\ benefit\ included\ daily|tapdance\ voucher\ benefits\ included\ daily|tapdance\ voucher\ benefit\ included\ weekly|tapdance\ voucher\ benefits\ included\ weekly|tapdance\ voucher\ benefit\ included\ monthly|tapdance\ voucher\ benefits\ included\ monthly|tapdance\ voucher\ benefit\ included\ today|tapdance\ voucher\ benefits\ included\ today|tapdance\ voucher\ benefit\ provided\ now|tapdance\ voucher\ benefits\ provided\ now|tapdance\ voucher\ benefit\ provided\ daily|tapdance\ voucher\ benefits\ provided\ daily|tapdance\ voucher\ benefit\ provided\ today|tapdance\ voucher\ benefits\ provided\ today|a\ tapdance\ voucher\ benefit!|a\ tapdance\ voucher\ benefits!|the\ tapdance\ voucher\ benefit!|a\ tapdance\ voucher\ benefit\ included\ now|the\ tapdance\ voucher\ benefit\ included\ now|a\ tapdance\ voucher\ benefit\ etc|the\ tapdance\ voucher\ benefit\ etc|tapdance\-voucher\-benefit\ etc|tapdance\-voucher\-benefits\ etc|tapdance\-voucher\-benefit\ included\ now|tapdance\-voucher\-benefits\ included\ now|tapdance\ voucher\ benefit\ upon\ hire|tapdance\ voucher\ benefits\ upon\ hire|tapdance\ voucher\ benefit\ on\ hire|tapdance\ voucher\ benefits\ on\ hire|tapdance\ voucher\ benefit\ at\ hire|tapdance\ voucher\ benefits\ at\ hire|tapdance\ voucher\ benefit\ upon\ hiring|tapdance\ voucher\ benefits\ upon\ hiring|tapdance\ voucher\ benefit\ when\ hired|tapdance\ voucher\ benefits\ when\ hired|tapdance\ voucher\ benefit\ after\ hiring|tapdance\ voucher\ benefits\ after\ hiring|tapdance\ voucher\ benefit\ upon\ starting|tapdance\ voucher\ benefits\ upon\ starting|tapdance\ voucher\ benefit\ on\ starting|tapdance\ voucher\ benefits\ on\ starting|tapdance\ voucher\ benefit\ upon\ joining\ us|tapdance\ voucher\ benefits\ upon\ joining\ us|tapdance\ voucher\ benefit\ upon\ employment|tapdance\ voucher\ benefits\ upon\ employment|tapdance\ voucher\ benefit\ on\ employment|tapdance\ voucher\ benefits\ on\ employment|tapdance\ voucher\ benefit\ from\ hire|tapdance\ voucher\ benefits\ from\ hire|tapdance\ voucher\ benefit\ upon\ onboarding|tapdance\ voucher\ benefits\ upon\ onboarding|tapdance\ voucher\ benefit\ after\ onboarding|tapdance\ voucher\ benefits\ after\ onboarding|tapdance\ voucher\ benefit\ upon\ acceptance|tapdance\ voucher\ benefits\ upon\ acceptance|tapdance\ voucher\ benefit\ on\ acceptance|tapdance\ voucher\ benefits\ on\ acceptance|a\ tapdance\ voucher\ benefit\ upon\ hire|the\ tapdance\ voucher\ benefit\ upon\ hire|tapdance\-voucher\-benefit\ upon\ hire|tapdance\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
