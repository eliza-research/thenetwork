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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:juju\ credit\ benefit|juju\ credit\ benefit\ program|juju\ credit\ provided\ benefit|juju\ credit\ allowance\ benefit|juju\ credit\ stipend\ benefit|juju\ credit\ coverage\ benefit|juju\ credit\ perk\ benefit\ program|juju\ credit\ access\ benefit\ program|juju\ credit\ benefit\ provided|employee\ juju\ credit\ benefit|juju\ credit\ benefit\ program\ provided|juju\ credit\ benefits|juju\ credit\ benefit\ included|juju\ credit\ benefit\ package|includes\ juju\ credit\ benefit|free\ juju\ credit\ benefit|juju\ credit\ benefit\-program|juju\-credit\ benefit\-program|juju\ credit\ benefit\ plan|juju\ credit\ benefit\ offered|juju\ credit\ benefits\ program|juju\ credit\-benefit|juju\-credit\ benefit|juju\-credit\-benefit|juju\ credit\-benefit\ program|juju\ credit\ benefits\ package|employee\ juju\ credit\ benefits|juju\ credit\ benefits\ included|juju\-credit\ benefits|juju\ credit\ benefits\ plan|juju\ credit\ benefits\ offered|includes\ juju\ credit\ benefits|free\ juju\ credit\ benefits|a\ juju\ credit\ benefit|the\ juju\ credit\ benefit|\(juju\ credit\ benefit\)|juju\ credit\ benefit\?|juju\ credit\ benefit:|juju\ credit\ benefits\ program\ provided|juju–credit\ benefit|a\ juju\ credit\ benefits|the\ juju\ credit\ benefits|free\ juju\ credit\ benefits\ program|includes\ juju\ credit\ benefit\ program|free\ juju\ credit\ benefit\ program|juju\ credit\ benefit\ available|juju\ credit\ benefits\ available|employee\ juju\ credit\ benefits\ program|our\ juju\ credit\ benefit|with\ juju\ credit\ benefit|juju\ credit–benefit|juju\ credit\ benefit\ for\ employees|juju\ credit\ benefits\ for\ employees|juju\ credit\ benefit\ for\ all\ employees|juju\ credit\ benefits\ for\ all\ employees|juju\ credit\ benefit\ for\ staff|juju\ credit\ benefits\ for\ staff|juju\ credit\ benefit\ for\ all\ staff|juju\ credit\ benefits\ for\ all\ staff|juju—credit\ benefit|juju\ credit—benefit|juju—credit\ benefits|juju\ credit—benefits|juju–credit\ benefits|juju\ credit–benefits|juju\ credit\-benefits|juju\-credit\-benefits|juju\ credit\-benefits\ program|juju\-credit\ benefits\ program|juju\-credit\ benefit\ program|juju\-credit\ benefit\ plan|juju\-credit\ benefits\ plan|juju\ credit\ benefit\ programs|juju\ credit\ benefits\ programs|juju\ credit\ benefits\-program|juju–credit\ benefit\ program|juju—credit\ benefit\ program|a\ juju\ credit\ benefit\ program|the\ juju\ credit\ benefit\ program|a\ juju\ credit\ benefits\ program|juju–credit–benefit|juju–credit–benefits|juju—credit—benefit|juju\ credit\ benefit\ for\ team|juju\ credit\ benefits\ for\ team|juju\ credit\ benefit\ for\ the\ team|juju\ credit\ benefits\ for\ the\ team|including\ juju\ credit\ benefit|including\ juju\ credit\ benefits|includes\ a\ juju\ credit\ benefit|includes\ the\ juju\ credit\ benefit|including\ a\ juju\ credit\ benefit|including\ the\ juju\ credit\ benefit|your\ juju\ credit\ benefit|juju\ credit\ benefit\ packages|juju\ credit\ benefit\ plans|juju\ credit\ benefits\ packages|juju\ credit\ benefits\ plans|juju\ credit\ benefit\ for\ everyone|juju\ credit\ benefits\ for\ everyone|juju\ credit\ benefit\ for\ members|juju\ credit\ benefit\ for\ workers|juju—credit—benefits|juju\ credit\ benefit\ for\ team\ members|juju\ credit\ benefits\ for\ team\ members|juju\ credit\ benefit\ for\ the\ team\ members|juju\ credit\ benefit\ for\ all\ team\ members|juju\ credit\ benefit\ for\ colleagues|juju\ credit\ benefits\ for\ colleagues|juju\ credit\ benefit\ for\ teammates|juju\ credit\ benefits\ for\ teammates|juju\ credit\ benefits\ for\ workers|juju\ credit\ benefit\ for\ all\ workers|juju\ credit\ benefit\ for\ personnel|juju\ credit\ benefits\ for\ personnel|juju\ credit\ benefits\ for\ all\ workers|juju\ credit\ benefit\ for\ all\ colleagues|juju\ credit\ benefits\ for\ all\ colleagues|juju\ credit\ benefit\ for\ all\ teammates|juju\ credit\ benefits\ for\ all\ teammates|juju\ credit\ benefit\ for\ all\ personnel|juju\ credit\ benefits\ for\ all\ personnel|juju\ credit\ benefits\ for\ all\ members|juju\ credit\ benefit\ for\ all\ members|juju\ credit\ benefit\ program\ for\ employees|juju\ credit\ benefits\ program\ for\ employees|juju\ credit\ benefit\ plan\ for\ staff|juju\ credit\ benefits\ plan\ for\ staff|juju\ credit\ benefit\ program\ for\ staff|juju\ credit\ benefit\ plan\ for\ employees|juju\ credit\ benefits\ program\ for\ staff|juju\ credit\ benefits\ plan\ for\ employees|juju\ credit\ benefit\ for\ our\ staff|juju\ credit\ benefits\ for\ our\ staff|juju\ credit\ benefit\ for\ our\ team|juju\ credit\ benefits\ for\ our\ team|juju\ credit\ benefit\ for\ our\ employees|employee\ juju\ credit\ benefit\ program|employee\ juju\ credit\ benefit\ plan|employees\ juju\ credit\ benefit\ program|staff\ juju\ credit\ benefit\ program|monthly\ juju\ credit\ benefit|monthly\ juju\ credit\ benefits|monthly\ juju\ credit\ benefit\ program|monthly\ juju\ credit\ benefits\ program|monthly\ juju\ credit\ benefit\ plan|monthly\ juju\ credit\ benefits\ plan|free\ juju\ credit\ benefit\ plan|free\ juju\ credit\ benefits\ plan|juju\ credit\ benefit\ plan\ provided|juju\ credit\ benefits\ plan\ provided|juju\ credit\ benefit\ package\ provided|our\ juju\ credit\ benefits|juju\-credit\ benefit\ for\ staff|juju\-credit\ benefits\ for\ staff|juju\-credit\ benefit\ for\ employees|juju\-credit\ benefit\ for\ team|juju\-credit\ benefit\ for\ all\ employees|juju\-credit\ benefit\ for\ all\ staff|juju\ credit\ benefit\ for\ contractors|juju\ credit\ benefits\ for\ contractors|juju\ credit\ benefit\ scheme|juju\ credit\ benefits\ scheme|a\ juju\-credit\-benefit|a\ juju\-credit\ benefit|a\ juju\ credit\-benefit|the\ juju\-credit\-benefit|the\ juju\-credit\ benefits|the\ juju\ credit\-benefits|the\ juju\-credit\-benefits|juju\-credit\ benefits\ programs|juju\-credit\-benefits\ programs|juju\ credit\-benefits\ programs|annual\ juju\ credit\ benefit|annual\ juju\ credit\ benefits|annual\ juju\ credit\ benefit\ program|annual\ juju\ credit\ benefit\ plan|juju\ credit\ benefit\ for\ interns|juju\ credit\ benefits\ for\ interns|juju\ credit\ benefit\ program\ for\ interns|generous\ juju\ credit\ benefit|generous\ juju\ credit\ benefits|juju\ credit\ benefit\ for\ you|juju\ credit\ benefits\ for\ you|with\ a\ juju\ credit\ benefit|with\ a\ juju\ credit\ benefits|juju\ credit\ benefit\ program\ for\ team|juju\ credit\ benefits\ program\ for\ team|juju\ credit\ benefit\ plan\ for\ team|juju\ credit\ benefits\ plan\ for\ team|juju\ credit\ benefit\ program\ for\ the\ team|juju\ credit\ benefit\ plan\ for\ the\ team|juju\ credit\ benefit\ program\ for\ our\ team|juju\ credit\ benefit\ plan\ for\ our\ team|juju\ credit\ benefit\ package\ for\ team|juju\ credit\ benefits\ package\ for\ team|juju\ credit\ benefit\ programs\ for\ team|juju\ credit\ benefit\ plans\ for\ team|juju\ credit\ benefit\ for\ new\ hires|juju\ credit\ benefits\ for\ new\ hires|juju\ credit\ benefit\ program\ for\ new\ hires|quarterly\ juju\ credit\ benefit|quarterly\ juju\ credit\ benefits|quarterly\ juju\ credit\ benefit\ program|quarterly\ juju\ credit\ benefit\ plan|juju\ credits\ benefit|juju\ credits\ benefits|juju\ credit\ benefit\ monthly|juju\ credit\ benefits\ monthly|wellness\ juju\ credit\ benefit|juju\ credit\ benefit\.\.\.|juju\ credit\ benefit\ program\ for\ all\ employees|juju\ credit\ benefit\ plan\ for\ all\ staff|juju\ credit\ benefit\ package\ for\ employees|juju\ credit\ benefit\ program\ for\ contractors|juju\ credit\ benefit\ scheme\ for\ employees|juju\ credit\ benefit\ available\ for\ employees|juju\ credit\ benefit\ included\ for\ staff|juju\ credit\ benefit\ stipend|juju\ credit\ benefit\ of\ \$100|juju\ credit\ benefits\ program\ for\ all\ employees|juju\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ juju\ credit\ benefit|free\ monthly\ juju\ credit\ benefits|monthly\ free\ juju\ credit\ benefit|free\ weekly\ juju\ credit\ benefit|free\ annual\ juju\ credit\ benefit|free\ quarterly\ juju\ credit\ benefit|weekly\ juju\ credit\ benefit|weekly\ juju\ credit\ benefits|daily\ juju\ credit\ benefit|daily\ juju\ credit\ benefits|generous\ juju\ credit\ benefit\ program|generous\ juju\ credit\ benefits\ program|generous\ juju\ credit\ benefit\ plan|generous\ juju\ credit\ benefit\ package|monthly\ juju\ credit\ benefit\ package|monthly\ juju\ credit\ benefits\ package|annual\ juju\ credit\ benefit\ package|quarterly\ juju\ credit\ benefit\ package|weekly\ juju\ credit\ benefit\ package|monthly\ juju\ credit\ stipend\ benefit|juju\ credit\ benefit\ entitlement|juju\ credit\ benefits\ entitlement|juju\ credit\ benefit\ offer|juju\ credit\ benefits\ offer|juju\ credit\ benefit\ perk|juju\ credit\ benefits\ perk|juju\ credit\ benefit\ available\ for\ staff|juju\ credit\ benefit\ \(included\)|juju\ credit\ benefits\ \(included\)|free\ juju\ credit\ benefit\ for\ staff|free\ juju\ credit\ benefits\ for\ staff|free\ juju\ credit\ benefit\ for\ employees|free\ juju\ credit\ benefits\ for\ employees|free\ juju\ credit\ benefit\ for\ team|free\ juju\ credit\ benefit\ for\ all\ staff|free\ juju\ credit\ benefit\ for\ our\ staff|free\ juju\ credit\ benefit\ for\ our\ team|our\ juju\ credit\ benefit\ program|our\ juju\ credit\ benefits\ program|our\ juju\ credit\ benefit\ plan|our\ juju\ credit\ benefits\ plan|our\ juju\ credit\ benefit\ package|our\ juju\ credit\ benefits\ package|your\ juju\ credit\ benefit\ program|your\ juju\ credit\ benefit\ plan|juju\ credit\ benefit\ for\ remote\ staff|juju\ credit\ benefits\ for\ remote\ staff|juju\ credit\ benefit\ for\ remote\ employees|juju\ credit\ benefits\ for\ remote\ employees|juju\ credit\ benefit\ for\ remote\ team|juju\ credit\ benefit\ for\ remote\ workers|juju\ credit\ benefit\ for\ remote\ team\ members|remote\ juju\ credit\ benefit|remote\ juju\ credit\ benefits|remote\ juju\ credit\ benefit\ program|juju\ credit\ benefit\ for\ hybrid\ staff|juju\ credit\ benefit\ for\ hybrid\ employees|hybrid\ juju\ credit\ benefit|juju\ credit\ benefit\ for\ on\-site\ staff|staff\ juju\ credit\ benefit|staff\ juju\ credit\ benefits|juju\ credit\ benefit\ schemes|juju\ credit\ benefits\ schemes|juju\ credit\ benefit\ of\ \$50|juju\ credit\ benefits\ of\ \$50|juju\ credit\ benefit\ of\ \$25|juju\ credit\ benefit\ of\ \$200|monthly\ free\ juju\ credit\ benefits|free\ monthly\ juju\ credit\ benefit\ program|with\ juju\ credit\ benefits|with\ the\ juju\ credit\ benefit|with\ the\ juju\ credit\ benefits|our\ juju\ credit\ benefit\ for\ staff|our\ juju\ credit\ benefits\ for\ staff|our\ juju\ credit\ benefit\ for\ employees|our\ juju\ credit\ benefit\ for\ team|your\ juju\ credit\ benefit\ for\ staff|juju\ credit\ benefits\ provided|juju\ credit\ benefit\ provided\ for\ staff|weekly\ juju\ credit\ benefit\ program|weekly\ juju\ credit\ benefits\ program|weekly\ juju\ credit\ benefit\ plan|daily\ juju\ credit\ benefit\ program|juju\ credit\ benefit\ for\ part\-timers|juju\ credit\ benefits\ for\ part\-timers|juju\ credit\ benefit\ for\ part\-time\ staff|juju\ credit\ benefit\ for\ full\-time\ staff|complimentary\ juju\ credit\ benefit|complimentary\ juju\ credit\ benefits|juju\ credit\ benefit\ for\ vendors|juju\ credit\ benefits\ for\ vendors|juju\ credit\ benefit\ onsite|juju\ credit\ benefits\ onsite|juju\ credit\ benefit\ on\-site|juju\ credit\ benefit\ for\ seasonal\ staff|juju\ credit\ benefits\ for\ seasonal\ staff|juju\ credit\ benefit\ for\ temporary\ staff|juju\ credit\ benefits\ for\ temporary\ staff|juju\ credit\ benefit\ for\ contract\ staff|juju\ credit\ benefits\ for\ contract\ staff|juju\ credit\ benefits\ for\ on\-site\ staff|juju\ credit\ benefits\ for\ on\-site\ employees|juju\ credit\ benefits\ for\ hybrid\ staff|juju\ credit\ benefits\ for\ hybrid\ employees|juju\ credit\ benefit\ for\ hybrid\ team|juju\ credit\ benefits\ for\ hybrid\ team|juju\ credit\ benefits\ for\ remote\ workers|juju\ credit\ benefit\ for\ on\-site\ team|juju\ credit\ benefits\ for\ on\-site\ team|juju\ credit\ benefit\ for\ on\-site\ workers|juju\ credit\ benefits\ for\ on\-site\ workers|juju\ credit\ benefit\ included\ for\ everyone|juju\ credit\ benefits\ included\ for\ everyone|juju\ credit\ benefit\ \(free\)|juju\ credit\ benefits\ \(free\)|juju\ credit\ benefit\ for\ seasonal\ employees|juju\ credit\ benefit\ for\ temporary\ employees|seasonal\ juju\ credit\ benefit|temporary\ juju\ credit\ benefit|juju\ credit\ benefit\ for\ seasonal\ workers|juju\ credit\ benefits\ for\ seasonal\ workers|juju\ credit\ benefit\ for\ contract\ workers|juju\ credit\ benefits\ for\ contract\ workers|juju\ credit\ benefit\ for\ hybrid\ workers|juju\ credit\ benefits\ for\ hybrid\ workers|juju\ credit\ benefit\ options|juju\ credit\ benefits\ options|juju\ credit\ benefit\ option|juju\ credit\ benefit\ for\ volunteers|juju\ credit\ benefits\ for\ volunteers|juju\ credit\ benefits\?|juju\ credit\ benefits:|juju\ credit\ benefits\.|juju\ credit\ benefits!|juju\ credit\ benefits\)|juju\ credit\ benefit\ included\ for\ all|employees\ juju\ credit\ benefit|employees\ juju\ credit\ benefits|a\ juju\ credit\ benefit\ for\ employees|a\ juju\ credit\ benefit\ for\ staff|the\ juju\ credit\ benefit\ for\ employees|the\ juju\ credit\ benefit\ for\ staff|juju\ credit\ benefit\ for\ the\ whole\ team|juju\ credit\ benefits\ for\ the\ whole\ team|juju\ credit\ benefit\ for\ everybody|juju\ credit\ benefits\ for\ everybody|paid\ juju\ credit\ benefit|paid\ juju\ credit\ benefits|juju\ credit\ benefit\ reimbursement|juju\ credit\ benefits\ reimbursement|juju\ credit\ benefit\ for\ new\ staff|juju\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ juju\ credit\ benefit|includes\ generous\ juju\ credit\ benefit|juju\ credit\ benefit\ for\ new\ employees|juju\ credit\ benefits\ for\ new\ employees|juju\ credit\ benefit\ for\ all|juju\ credit\ benefits\ for\ all|juju\ credit\ benefit\ for\ the\ staff|juju\ credit\ benefits\ for\ the\ staff|juju\ credit\ benefit\ for\ the\ employees|juju\ credit\ benefits\ for\ the\ employees|juju\ credit\ benefit\ for\ people|juju\ credit\ benefits\ for\ people|juju\ credit\ benefit\ for\ the\ office|juju\ credit\ benefits\ for\ the\ office|offers\ juju\ credit\ benefit|offers\ juju\ credit\ benefits|juju\ credit\ benefit\ at\ no\ cost|juju\ credit\ benefits\ at\ no\ cost|juju\ credit\ benefit\ annually|juju\ credit\ benefits\ annually|juju\ credit\ benefit\ yearly|juju\ credit\ benefits\ yearly|juju\ credit\ benefit\ for\ staff\ members|juju\ credit\ benefits\ for\ staff\ members|juju\ credit\ benefit\ of\ \$75|juju\ credit\ benefit\ of\ \$150|juju\ credit\ benefit\ of\ \$1000|yearly\ juju\ credit\ benefit|yearly\ juju\ credit\ benefits|we\ offer\ a\ juju\ credit\ benefit|we\ offer\ juju\ credit\ benefit|juju\ credit\ benefit\ applies|juju\ credit\ benefits\ apply|juju\ credit\ benefit\ eligibility|juju\ credit\ benefits\ eligibility|juju\ credit\ benefit\ for\ freelancers|juju\ credit\ benefits\ for\ freelancers|juju\ credit\ benefit\ for\ gig\ workers|juju\ credit\ benefit\ for\ shift\ workers|juju\ credit\ benefit\ for\ night\ staff|juju\ credit\ benefit\ for\ weekend\ staff|juju\ credit\ benefit\ for\ hourly\ staff|juju\ credit\ benefit\ for\ managers|juju\ credit\ benefit\ for\ directors|juju\ credit\ benefit\ for\ drivers|juju\ credit\ benefit\ for\ nurses|juju\ credit\ benefit\ for\ trainees|juju\ credit\ benefit\ for\ part\-time\ workers|juju\ credit\ benefits\ for\ part\-time\ workers|juju\ credit\ benefit\ for\ full\-time\ workers|juju\ credit\ benefits\ for\ full\-time\ workers|juju\ credit\ benefit\ for\ our\ contractors|juju\ credit\ benefits\ for\ our\ contractors|juju\ credit\ benefit\ of\ \$250|juju\ credit\ benefit\ of\ \$300|juju\ credit\ benefit\ worth\ \$100|juju\ credit\ benefit\ worth\ \$500|juju\ credit\ benefit\ up\ to\ \$100|juju\ credit\ benefits\ up\ to\ \$100|juju\ credit\ benefit\ \(monthly\)|juju\ credit\ benefits\ \(monthly\)|juju\ credit\ benefit\ \(remote\)|juju\ credit\ benefit\ \(for\ employees\)|juju\ credit\ benefit\ subsidy|juju\ credit\ benefit\ discount|juju\ credit\ benefit\ voucher|subsidized\ juju\ credit\ benefit|subsidized\ juju\ credit\ benefits|company\ juju\ credit\ benefit|company\ juju\ credit\ benefits|juju\ credit\ benefit\ –\ program|juju\ credit\ benefit\ –\ included|juju\ credit\ benefit!!|juju\ credit\ benefits!!|juju\ credit\ benefit!\?|juju\ credit\ benefit\ for\ students|juju\ credit\ benefits\ for\ students|juju\ credit\ benefit\ for\ learners|juju\ credit\ benefits\ for\ learners|juju\ credit\ benefit\ for\ pupils|juju\ credit\ benefit\ for\ teachers|juju\ credit\ benefit\ for\ parents|juju\ credit\ benefit\ for\ graduates|juju\ credit\ benefit\ for\ alumni|juju\ credit\ benefit\ for\ a\ student|student\ juju\ credit\ benefit|student\ juju\ credit\ benefits|juju\ credit\ benefit\ credit|juju\ credit\ benefits\ credit|juju\ credit\ benefit\ credits|juju\ credit\ benefit\ worth\ \$250|juju\ credit\ benefits\ worth\ \$250|juju\ credit\ benefit\ worth\ \$50|juju\ credit\ benefit\ worth\ \$200|juju\ credit\ benefit\ worth\ \$75|juju\ credit\ benefit\ worth\ \$150|juju\ credit\ benefit\ of\ \$500|juju\ credit\ benefits\ of\ \$500|juju\ credit\ benefit\ up\ to\ \$250|juju\ credit\ benefits\ up\ to\ \$250|juju\ credit\ benefit\ allowance|juju\ credit\ benefits\ allowance|juju\ credit\ benefit\ cashback|juju\ credit\ benefit\ rebate|juju\ credit\ benefit\ refund|juju\ credit\ benefit\-programs|juju\ credit\ benefits\-programs|juju\ credit\ benefit\-plans|juju\ credit\ benefit\-packages|juju\ credit\ benefit–program|juju\ credit\ benefit–programs|juju\ credit\ benefit–plan|juju\ credit\ benefit–plans|juju\ credit\ benefit–package|juju\ credit\ benefit–packages|juju\ credit\ benefits–program|juju\ credit\ benefits–programs|juju\ credit\ benefit—program|juju\ credit\ benefit—programs|juju\ credit\ benefit—plan|juju\ credit\ benefit—package|juju\ credit\ benefit\ \(staff\)|juju\ credit\ benefits\ \(staff\)|juju\ credit\ benefit\ \(employees\)|juju\ credit\ benefit\ \(team\)|juju\ credit\ benefit\ \(all\ staff\)|juju\ credit\ benefit\ \(everyone\)|juju\ credit\ benefit\ \(for\ staff\)|no\ juju\ credit\ benefit|no\ juju\ credit\ benefits|juju\ credit\ benefit\ policy|juju\ credit\ benefits\ policy|juju\ credit\ benefit\ policies|juju\ credit\ benefits–plan|juju\ credit\ benefits–plans|juju\ credit\ benefits–package|juju\ credit\ benefits–packages|juju\ credit\ benefits—program|juju\ credit\ benefits—programs|juju\ credit\ benefits—plan|juju\ credit\ benefits—plans|juju\ credit\ benefits—package|juju\ credit\ benefits—packages|juju\ credit\ benefit—plans|juju\ credit\ benefit—packages|juju\ credit\ benefit\-perk|juju\ credit\ benefit\-perks|juju\ credit\ benefits\-perk|juju\ credit\ benefit\-scheme|juju\ credit\ benefit\-schemes|juju\ credit\ benefit\-option|juju\ credit\ benefit\-options|juju\ credit\ benefit\-policy|juju\ credit\ benefit\-policies|juju\ credit\ benefit\-entitlement|juju\ credit\ benefit\-reimbursement|juju\ credit\ benefit\-stipend|juju\ credit\ benefit\-allowance|a\ juju\ credit\ benefit\ plan|a\ juju\ credit\ benefit\ plans|a\ juju\ credit\ benefit\ package|a\ juju\ credit\ benefit\ packages|a\ juju\ credit\ benefits\ plan|a\ juju\ credit\ benefits\ package|a\ juju\ credit\ benefit\ perk|a\ juju\ credit\ benefit\ scheme|a\ juju\ credit\ benefit\ policy|the\ juju\ credit\ benefit\ plan|the\ juju\ credit\ benefit\ package|the\ juju\ credit\ benefits\ plan|the\ juju\ credit\ benefits\ package|the\ juju\ credit\ benefit\ perk|the\ juju\ credit\ benefit\ scheme|juju\ credit\ benefit\ today|juju\ credit\ benefits\ today|juju\ credit\ benefit\ now|juju\ credit\ benefits\ now|juju\ credit\ benefit\ plan\ today|juju\ credit\ benefit\ program\ today|juju\ credit\ benefit\ of\ \$400|juju\ credit\ benefits\ of\ \$400|juju\ credit\ benefit\ worth\ \$400|juju\ credit\ benefits\ worth\ \$400|juju\ credit\ benefit\ up\ to\ \$400|juju\ credit\ benefits\ up\ to\ \$400|juju\ credit\ benefit\ of\ \$600|juju\ credit\ benefits\ of\ \$600|juju\ credit\ benefit\ worth\ \$600|juju\ credit\ benefits\ worth\ \$600|juju\ credit\ benefit\ up\ to\ \$600|juju\ credit\ benefits\ up\ to\ \$600|juju\ credit\ benefit\ of\ \$800|juju\ credit\ benefits\ of\ \$800|juju\ credit\ benefit\ worth\ \$800|juju\ credit\ benefits\ worth\ \$800|juju\ credit\ benefit\ up\ to\ \$800|juju\ credit\ benefits\ up\ to\ \$800|juju\ credit\ benefit\ for\ dads|juju\ credit\ benefits\ for\ dads|juju\ credit\ benefit\ for\ fathers|juju\ credit\ benefits\ for\ fathers|juju\ credit\ benefits\ for\ parents|juju\ credit\ benefit\ for\ crew|juju\ credit\ benefits\ for\ crew|juju\ credit\ benefit\ for\ aides|juju\ credit\ benefits\ for\ aides|juju\ credit\ benefit\ for\ temps|juju\ credit\ benefits\ for\ temps|juju\ credit\ benefit\ for\ helpers|juju\ credit\ benefits\ for\ helpers|juju\ credit\ benefit\ for\ apprentices|juju\ credit\ benefits\ for\ apprentices|juju\ credit\ benefit\ for\ applicants|juju\ credit\ benefits\ for\ applicants|juju\ credit\ benefit\ for\ candidates|juju\ credit\ benefits\ for\ candidates|juju\ credit\ benefit\ for\ executives|juju\ credit\ benefits\ for\ executives|juju\ credit\ benefit\ bonus|juju\ credit\ benefits\ bonus|juju\ credit\ benefit\ grant|juju\ credit\ benefits\ grant|juju\ credit\ benefit\ points|juju\ credit\ benefits\ points|juju\ credit\ benefit\ reward|juju\ credit\ benefits\ reward|juju\ credit\ benefit\ coverage|juju\ credit\ benefits\ coverage|juju\ credit\ benefit\ fund|juju\ credit\ benefits\ fund|juju\ credit\ benefit\ support|juju\ credit\ benefits\ support|additional\ juju\ credit\ benefit|additional\ juju\ credit\ benefits|extra\ juju\ credit\ benefit|extra\ juju\ credit\ benefits|juju\ credit\ benefit\ \$400|juju\ credit\ benefits\ \$400|juju\ credit\ benefit\ \$600|juju\ credit\ benefits\ \$600|juju\ credit\ benefit\ \$800|juju\ credit\ benefits\ \$800|juju\ credit\ benefit\ \$900|juju\ credit\ benefits\ \$900|juju\ credit\ benefit\ of\ \$900|juju\ credit\ benefits\ of\ \$900|juju\ credit\ benefit\ worth\ \$900|juju\ credit\ benefits\ worth\ \$900|juju\ credit\ benefit\ up\ to\ \$900|juju\ credit\ benefits\ up\ to\ \$900|juju\ credit\ benefit\ for\ moms|juju\ credit\ benefits\ for\ moms|juju\ credit\ benefit\ for\ mothers|juju\ credit\ benefits\ for\ mothers|juju\ credit\ benefit\ for\ kids|juju\ credit\ benefits\ for\ kids|juju\ credit\ benefit\ for\ children|juju\ credit\ benefits\ for\ children|juju\ credit\ benefit\ for\ seniors|juju\ credit\ benefits\ for\ seniors|juju\ credit\ benefit\ for\ retirees|juju\ credit\ benefits\ for\ retirees|juju\ credit\ benefit\ for\ veterans|juju\ credit\ benefits\ for\ veterans|juju\ credit\ benefit\ for\ spouses|juju\ credit\ benefits\ for\ spouses|juju\ credit\ benefit\ for\ partners|juju\ credit\ benefits\ for\ partners|juju\ credit\ benefit\ for\ families|juju\ credit\ benefits\ for\ families|juju\ credit\ benefit\ for\ dependents|juju\ credit\ benefits\ for\ dependents|juju\ credit\ benefit\ card|juju\ credit\ benefits\ card|juju\ credit\ benefit\ pass|juju\ credit\ benefits\ pass|juju\ credit\ benefit\ access|juju\ credit\ benefits\ access|juju\ credit\ benefit\ entry|juju\ credit\ benefits\ entry|juju\ credit\ benefit\ \$1000|juju\ credit\ benefits\ \$1000|juju\ credit\ benefit\ worth\ \$1000|juju\ credit\ benefits\ worth\ \$1000|juju\ credit\ benefit\ up\ to\ \$1000|juju\ credit\ benefits\ up\ to\ \$1000|juju\ credit\ benefit\ \$125|juju\ credit\ benefits\ \$125|juju\ credit\ benefit\ \$175|juju\ credit\ benefits\ \$175|juju\ credit\ benefit\ for\ grandparents|juju\ credit\ benefits\ for\ grandparents|juju\ credit\ benefit\ for\ toddlers|juju\ credit\ benefits\ for\ toddlers|juju\ credit\ benefit\ for\ infants|juju\ credit\ benefits\ for\ infants|juju\ credit\ benefit\ for\ babies|juju\ credit\ benefits\ for\ babies|juju\ credit\ benefit\ for\ teens|juju\ credit\ benefits\ for\ teens|juju\ credit\ benefit\ for\ teenagers|juju\ credit\ benefits\ for\ teenagers|juju\ credit\ benefit\ for\ adults|juju\ credit\ benefits\ for\ adults|juju\ credit\ benefit\ for\ women|juju\ credit\ benefits\ for\ women|juju\ credit\ benefit\ for\ men|juju\ credit\ benefits\ for\ men|juju\ credit\ benefit\ for\ girls|juju\ credit\ benefits\ for\ girls|juju\ credit\ benefit\ for\ boys|juju\ credit\ benefits\ for\ boys|juju\ credit\ benefit\ ticket|juju\ credit\ benefits\ ticket|juju\ credit\ benefits\ voucher|juju\ credit\ benefit\ membership|juju\ credit\ benefits\ membership|juju\ credit\ benefit\ subscription|juju\ credit\ benefits\ subscription|juju\ credit\ benefit\ \$1500|juju\ credit\ benefits\ \$1500|juju\ credit\ benefit\ worth\ \$1500|juju\ credit\ benefits\ worth\ \$1500|juju\ credit\ benefit\ up\ to\ \$1500|juju\ credit\ benefits\ up\ to\ \$1500|juju\ credit\ benefit\ \$225|juju\ credit\ benefits\ \$225|juju\ credit\ benefit\ \$275|juju\ credit\ benefits\ \$275|juju\ credit\ benefit\ is\ included|juju\ credit\ benefits\ are\ included|juju\ credit\ benefit\ is\ provided|juju\ credit\ benefits\ are\ provided|juju\ credit\ benefit\ \-\ included|juju\ credit\ benefits\ \-\ included|juju\ credit\ benefit\ \-\ provided|juju\ credit\ benefits\ \-\ provided|a\ monthly\ juju\ credit\ benefit|a\ monthly\ juju\ credit\ benefits|the\ monthly\ juju\ credit\ benefit|juju\ credit\ benefit\ per\ month|juju\ credit\ benefits\ per\ month|juju\ credit\ benefit\ per\ year|juju\ credit\ benefits\ per\ year|juju\ credit\ benefit\ \(worth\ \$100\)|juju\ credit\ benefits\ \(worth\ \$100\)|juju\ credit\ benefit\ \&\ more|juju\ credit\ benefits\ \&\ more|juju\ credit\ benefit\ from\ day\ one|juju\ credit\ benefits\ from\ day\ one|juju\ credit\ benefit\ for\ every\ employee|juju\ credit\ benefits\ for\ every\ employee|juju\ credit\ benefit\ for\ each\ employee|juju\ credit\ benefits\ for\ each\ employee|juju\ credit\ benefit\ for\ every\ worker|juju\ credit\ benefits\ for\ every\ worker|juju\ credit\ benefit\ for\ each\ worker|juju\ credit\ benefits\ for\ each\ worker|juju\ credit\ benefit\ for\ employee|juju\ credit\ benefits\ for\ employee|juju\ credit\ benefit\ for\ worker|juju\ credit\ benefits\ for\ worker|juju\ credit\ benefit\ for\ all\ the\ staff|juju\ credit\ benefits\ for\ all\ the\ staff|juju\ credit\ benefit\ for\ all\ the\ employees|juju\ credit\ benefits\ for\ all\ the\ employees|juju\ credit\ benefit\ perks|juju\ credit\ benefits\ perks|juju\ credit\ benefit\ weekly|juju\ credit\ benefits\ weekly|juju\ credit\ benefit\ \$700|juju\ credit\ benefits\ \$700|juju\ credit\ benefit\ \$500|juju\ credit\ benefits\ \$500|juju\ credit\ benefit\ worth\ \$950|juju\ credit\ benefits\ worth\ \$950|juju\ credit\ benefit\ worth\ \$700|juju\ credit\ benefits\ worth\ \$700|juju\ credit\ benefit\ up\ to\ \$700|juju\ credit\ benefits\ up\ to\ \$700|juju\ credit\ benefit\ for\ sons|juju\ credit\ benefits\ for\ sons|juju\ credit\ benefit\ for\ daughters|juju\ credit\ benefits\ for\ daughters|juju\ credit\ benefit\ for\ siblings|juju\ credit\ benefits\ for\ siblings|juju\ credit\ benefit\ for\ brothers|juju\ credit\ benefits\ for\ brothers|juju\ credit\ benefit\ for\ sisters|juju\ credit\ benefits\ for\ sisters|juju\ credit\ benefit\ for\ husbands|juju\ credit\ benefits\ for\ husbands|juju\ credit\ benefit\ for\ wives|juju\ credit\ benefits\ for\ wives|juju\ credit\ benefit\ for\ grandchildren|juju\ credit\ benefits\ for\ grandchildren|juju\ credit\ benefit\ for\ nieces|juju\ credit\ benefits\ for\ nieces|juju\ credit\ benefit\ for\ nephews|juju\ credit\ benefits\ for\ nephews|juju\ credit\ benefit\ for\ uncles|juju\ credit\ benefits\ for\ uncles|juju\ credit\ benefit\ for\ aunts|juju\ credit\ benefits\ for\ aunts|juju\ credit\ benefit\ for\ cousins|juju\ credit\ benefits\ for\ cousins|juju\ credit\ benefit\ wallet|juju\ credit\ benefits\ wallet|juju\ credit\ benefit\ gift|juju\ credit\ benefits\ gift|juju\ credit\ benefit\ coupon|juju\ credit\ benefits\ coupon|juju\ credit\ benefit\ deal|juju\ credit\ benefits\ deal|juju\ credit\ benefit\ credit\ card|juju\ credit\ benefits\ credit\ card|juju\ credit\ benefit\ gift\ card|juju\ credit\ benefits\ gift\ card|juju\ credit\ benefit\ \$2000|juju\ credit\ benefits\ \$2000|juju\ credit\ benefit\ worth\ \$2000|juju\ credit\ benefits\ worth\ \$2000|juju\ credit\ benefit\ up\ to\ \$2000|juju\ credit\ benefits\ up\ to\ \$2000|juju\ credit\ benefit\ \$325|juju\ credit\ benefits\ \$325|juju\ credit\ benefit\ \$375|juju\ credit\ benefits\ \$375|juju\ credit\ benefit…|juju\ credit\ benefits…|juju\ credit\ benefit\ …|juju\ credit\ benefits\ …|juju\ credit\ benefit\-|juju\ credit\ benefits\-|juju\ credit\ benefit\ \-|juju\ credit\ benefits\ \-|juju\ credit\ benefit–|juju\ credit\ benefits–|juju\ credit\ benefit—|juju\ credit\ benefits—|juju\ credit\ benefit\ wallet\ for\ employees|juju\ credit\ benefits\ wallet\ for\ employees|juju\ credit\ benefit\ wallet\ for\ staff|juju\ credit\ benefits\ wallet\ for\ staff|juju\ credit\ benefit\ for\ in\-laws|juju\ credit\ benefits\ for\ in\-laws|juju\ credit\ benefit\ for\ stepchildren|juju\ credit\ benefits\ for\ stepchildren|juju\ credit\ benefit\ for\ stepkids|juju\ credit\ benefits\ for\ stepkids|juju\ credit\ benefit\ for\ foster\ children|juju\ credit\ benefits\ for\ foster\ children|juju\ credit\ benefit\ for\ adopted\ children|juju\ credit\ benefits\ for\ adopted\ children|juju\ credit\ benefit\ for\ godchildren|juju\ credit\ benefits\ for\ godchildren|juju\ credit\ benefit\ for\ grandsons|juju\ credit\ benefits\ for\ grandsons|juju\ credit\ benefit\ for\ granddaughters|juju\ credit\ benefits\ for\ granddaughters|juju\ credit\ benefit\ for\ great\-grandchildren|juju\ credit\ benefits\ for\ great\-grandchildren|juju\ credit\ benefit\ for\ parents\-in\-law|juju\ credit\ benefits\ for\ parents\-in\-law|juju\ credit\ benefit\ for\ mothers\-in\-law|juju\ credit\ benefits\ for\ mothers\-in\-law|juju\ credit\ benefit\ for\ fathers\-in\-law|juju\ credit\ benefits\ for\ fathers\-in\-law|juju\ credit\ benefit\ for\ sisters\-in\-law|juju\ credit\ benefits\ for\ sisters\-in\-law|juju\ credit\ benefit\ for\ brothers\-in\-law|juju\ credit\ benefits\ for\ brothers\-in\-law|juju\ credit\ benefit\ check|juju\ credit\ benefits\ check|juju\ credit\ benefit\ payout|juju\ credit\ benefits\ payout|juju\ credit\ benefit\ app|juju\ credit\ benefits\ app|juju\ credit\ benefit\ portal|juju\ credit\ benefits\ portal|juju\ credit\ benefit\ account|juju\ credit\ benefits\ account|juju\ credit\ benefit\ balance|juju\ credit\ benefits\ balance|juju\ credit\ benefit\ \$2500|juju\ credit\ benefits\ \$2500|juju\ credit\ benefit\ worth\ \$2500|juju\ credit\ benefits\ worth\ \$2500|juju\ credit\ benefit\ up\ to\ \$2500|juju\ credit\ benefits\ up\ to\ \$2500|juju\ credit\ benefit\ \$100|juju\ credit\ benefits\ \$100|juju\ credit\ benefit\ \$425|juju\ credit\ benefits\ \$425|juju\ credit\ benefit\ \$475|juju\ credit\ benefits\ \$475|juju\ credit\ benefit\ each\ month|juju\ credit\ benefits\ each\ month|juju\ credit\ benefit\ every\ month|juju\ credit\ benefits\ every\ month|juju\ credit\ benefit\ each\ year|juju\ credit\ benefits\ each\ year|juju\ credit\ benefit\ every\ year|juju\ credit\ benefits\ every\ year|juju\ credit\ benefit\ each\ week|juju\ credit\ benefits\ each\ week|juju\ credit\ benefit\ every\ week|juju\ credit\ benefits\ every\ week|juju\ credit\ benefit\ each\ day|juju\ credit\ benefits\ each\ day|juju\ credit\ benefit\ every\ day|juju\ credit\ benefits\ every\ day|juju\ credit\ benefit\ per\ week|juju\ credit\ benefits\ per\ week|juju\ credit\ benefit\ per\ day|juju\ credit\ benefits\ per\ day|juju\ credit\ benefit;|juju\ credit\ benefits;|juju\ credit\ benefit,|juju\ credit\ benefits,|juju\ credit\ benefit\ check\ for\ employees|juju\ credit\ benefits\ check\ for\ employees|juju\ credit\ benefit\ account\ for\ staff|juju\ credit\ benefits\ account\ for\ staff|free\ juju\ credit\ benefits\ for\ all\ staff|free\ juju\ credit\ benefit\ for\ all\ employees|free\ juju\ credit\ benefits\ for\ all\ employees|free\ juju\ credit\ benefits\ for\ team|free\ juju\ credit\ benefit\ for\ volunteers|free\ juju\ credit\ benefits\ for\ volunteers|free\ juju\ credit\ benefit\ for\ workers|free\ juju\ credit\ benefits\ for\ workers|free\ juju\ credit\ benefit\ for\ everyone|free\ juju\ credit\ benefits\ for\ everyone|free\ juju\ credit\ benefit\ for\ team\ members|free\ juju\ credit\ benefits\ for\ team\ members|free\ juju\ credit\ benefit\ for\ colleagues|free\ juju\ credit\ benefits\ for\ colleagues|includes\ juju\ credit\ benefit\ for\ staff|includes\ juju\ credit\ benefits\ for\ staff|includes\ juju\ credit\ benefit\ for\ employees|includes\ juju\ credit\ benefits\ for\ employees|includes\ juju\ credit\ benefit\ for\ all\ staff|includes\ juju\ credit\ benefits\ for\ all\ staff|includes\ juju\ credit\ benefit\ for\ all\ employees|includes\ juju\ credit\ benefits\ for\ all\ employees|includes\ juju\ credit\ benefit\ for\ team|includes\ juju\ credit\ benefits\ for\ team|includes\ juju\ credit\ benefit\ for\ volunteers|includes\ juju\ credit\ benefits\ for\ volunteers|includes\ juju\ credit\ benefit\ for\ workers|includes\ juju\ credit\ benefits\ for\ workers|includes\ juju\ credit\ benefit\ for\ everyone|includes\ juju\ credit\ benefits\ for\ everyone|includes\ juju\ credit\ benefit\ for\ team\ members|includes\ juju\ credit\ benefits\ for\ team\ members|includes\ juju\ credit\ benefit\ for\ colleagues|includes\ juju\ credit\ benefits\ for\ colleagues|with\ juju\ credit\ benefit\ for\ staff|with\ juju\ credit\ benefits\ for\ staff|with\ juju\ credit\ benefit\ for\ employees|with\ juju\ credit\ benefits\ for\ employees|with\ juju\ credit\ benefit\ for\ all\ staff|with\ juju\ credit\ benefits\ for\ all\ staff|with\ juju\ credit\ benefit\ for\ all\ employees|with\ juju\ credit\ benefits\ for\ all\ employees|with\ juju\ credit\ benefit\ for\ team|with\ juju\ credit\ benefits\ for\ team|with\ juju\ credit\ benefit\ for\ volunteers|with\ juju\ credit\ benefits\ for\ volunteers|with\ juju\ credit\ benefit\ for\ workers|with\ juju\ credit\ benefits\ for\ workers|with\ juju\ credit\ benefit\ for\ everyone|with\ juju\ credit\ benefits\ for\ everyone|with\ juju\ credit\ benefit\ for\ team\ members|with\ juju\ credit\ benefits\ for\ team\ members|with\ juju\ credit\ benefit\ for\ colleagues|with\ juju\ credit\ benefits\ for\ colleagues|our\ juju\ credit\ benefits\ for\ employees|our\ juju\ credit\ benefit\ for\ all\ staff|our\ juju\ credit\ benefits\ for\ all\ staff|our\ juju\ credit\ benefit\ for\ all\ employees|our\ juju\ credit\ benefits\ for\ all\ employees|our\ juju\ credit\ benefits\ for\ team|our\ juju\ credit\ benefit\ for\ volunteers|our\ juju\ credit\ benefits\ for\ volunteers|our\ juju\ credit\ benefit\ for\ workers|our\ juju\ credit\ benefits\ for\ workers|our\ juju\ credit\ benefit\ for\ everyone|our\ juju\ credit\ benefits\ for\ everyone|our\ juju\ credit\ benefit\ for\ team\ members|our\ juju\ credit\ benefits\ for\ team\ members|our\ juju\ credit\ benefit\ for\ colleagues|our\ juju\ credit\ benefits\ for\ colleagues|your\ juju\ credit\ benefits\ for\ staff|your\ juju\ credit\ benefit\ for\ employees|your\ juju\ credit\ benefits\ for\ employees|your\ juju\ credit\ benefit\ for\ all\ staff|your\ juju\ credit\ benefits\ for\ all\ staff|your\ juju\ credit\ benefit\ for\ all\ employees|your\ juju\ credit\ benefits\ for\ all\ employees|your\ juju\ credit\ benefit\ for\ team|your\ juju\ credit\ benefits\ for\ team|your\ juju\ credit\ benefit\ for\ volunteers|your\ juju\ credit\ benefits\ for\ volunteers|your\ juju\ credit\ benefit\ for\ workers|your\ juju\ credit\ benefits\ for\ workers|your\ juju\ credit\ benefit\ for\ everyone|your\ juju\ credit\ benefits\ for\ everyone|your\ juju\ credit\ benefit\ for\ team\ members|your\ juju\ credit\ benefits\ for\ team\ members|your\ juju\ credit\ benefit\ for\ colleagues|your\ juju\ credit\ benefits\ for\ colleagues|juju\ credit\ benefit\ for\ widows|juju\ credit\ benefits\ for\ widows|juju\ credit\ benefit\ for\ widowers|juju\ credit\ benefits\ for\ widowers|juju\ credit\ benefit\ for\ orphans|juju\ credit\ benefits\ for\ orphans|juju\ credit\ benefit\ for\ foster\ parents|juju\ credit\ benefits\ for\ foster\ parents|juju\ credit\ benefit\ for\ single\ parents|juju\ credit\ benefits\ for\ single\ parents|juju\ credit\ benefit\ for\ new\ parents|juju\ credit\ benefits\ for\ new\ parents|juju\ credit\ benefit\ for\ expecting\ mothers|juju\ credit\ benefits\ for\ expecting\ mothers|juju\ credit\ benefit\ for\ pregnant\ women|juju\ credit\ benefits\ for\ pregnant\ women|juju\ credit\ benefit\ helpline|juju\ credit\ benefits\ helpline|juju\ credit\ benefit\ hotline|juju\ credit\ benefits\ hotline|juju\ credit\ benefit\ center|juju\ credit\ benefits\ center|juju\ credit\ benefit\ centre|juju\ credit\ benefits\ centre|juju\ credit\ benefit\ office|juju\ credit\ benefits\ office|juju\ credit\ benefit\ desk|juju\ credit\ benefits\ desk|juju\ credit\ benefit\ line|juju\ credit\ benefits\ line|juju\ credit\ benefit\ \$3000|juju\ credit\ benefits\ \$3000|juju\ credit\ benefit\ worth\ \$3000|juju\ credit\ benefits\ worth\ \$3000|juju\ credit\ benefit\ up\ to\ \$3000|juju\ credit\ benefits\ up\ to\ \$3000|juju\ credit\ benefit\ \$525|juju\ credit\ benefits\ \$525|juju\ credit\ benefit\ \$575|juju\ credit\ benefits\ \$575|juju\ credit\ benefit\ twice\ a\ month|juju\ credit\ benefits\ twice\ a\ month|juju\ credit\ benefit\ twice\ a\ year|juju\ credit\ benefits\ twice\ a\ year|juju\ credit\ benefit\ once\ a\ month|juju\ credit\ benefits\ once\ a\ month|juju\ credit\ benefit\ once\ a\ year|juju\ credit\ benefits\ once\ a\ year|juju\ credit\ benefit\.\.|juju\ credit\ benefits\.\.|free\ juju\-credit\ benefit|free\ juju\-credit\ benefits|includes\ juju\-credit\ benefit|includes\ juju\-credit\ benefits|with\ juju\-credit\ benefit|with\ juju\-credit\ benefits|our\ juju\-credit\ benefit|our\ juju\-credit\ benefits|your\ juju\-credit\ benefit|your\ juju\-credit\ benefits|a\ juju\-credit\ benefits|the\ juju\-credit\ benefit|monthly\ juju\-credit\ benefit|monthly\ juju\-credit\ benefits|annual\ juju\-credit\ benefit|annual\ juju\-credit\ benefits|generous\ juju\-credit\ benefit|generous\ juju\-credit\ benefits|paid\ juju\-credit\ benefit|paid\ juju\-credit\ benefits|juju\-credit\ benefits\ for\ employees|juju\-credit\ benefits\ for\ all\ staff|juju\-credit\ benefits\ for\ all\ employees|juju\-credit\ benefits\ for\ team|juju\-credit\ benefit\ for\ volunteers|juju\-credit\ benefits\ for\ volunteers|juju\-credit\ benefit\ for\ workers|juju\-credit\ benefits\ for\ workers|juju\-credit\ benefit\ for\ everyone|juju\-credit\ benefits\ for\ everyone|juju\-credit\ benefit\ for\ team\ members|juju\-credit\ benefits\ for\ team\ members|juju\-credit\ benefit\ for\ colleagues|juju\-credit\ benefits\ for\ colleagues|juju\-credit\ benefit\ for\ contractors|juju\-credit\ benefits\ for\ contractors|juju\-credit\ benefit\ for\ interns|juju\-credit\ benefits\ for\ interns|juju\-credit\ benefit\ package|juju\-credit\ benefits\ package|juju\-credit\ benefit\ scheme|juju\-credit\ benefits\ scheme|juju\-credit\ benefit\ policy|juju\-credit\ benefits\ policy|juju\-credit\ benefit\ perk|juju\-credit\ benefits\ perk|juju\-credit\ benefit\ options|juju\-credit\ benefits\ options|juju\ credit\ benefit\ \$3500|juju\ credit\ benefits\ \$3500|juju\ credit\ benefit\ worth\ \$3500|juju\ credit\ benefits\ worth\ \$3500|juju\ credit\ benefit\ up\ to\ \$3500|juju\ credit\ benefits\ up\ to\ \$3500|juju\ credit\ benefit\ \$625|juju\ credit\ benefits\ \$625|juju\ credit\ benefit\ \$675|juju\ credit\ benefits\ \$675|juju\ credit\ benefit\ for\ stepparents|juju\ credit\ benefits\ for\ stepparents|juju\ credit\ benefit\ for\ stepmothers|juju\ credit\ benefits\ for\ stepmothers|juju\ credit\ benefit\ for\ stepfathers|juju\ credit\ benefits\ for\ stepfathers|juju\ credit\ benefit\ for\ godparents|juju\ credit\ benefits\ for\ godparents|juju\ credit\ benefit\ for\ godmothers|juju\ credit\ benefits\ for\ godmothers|juju\ credit\ benefit\ for\ godfathers|juju\ credit\ benefits\ for\ godfathers|juju\ credit\ benefit\ for\ boyfriends|juju\ credit\ benefits\ for\ boyfriends|juju\ credit\ benefit\ for\ girlfriends|juju\ credit\ benefits\ for\ girlfriends|juju\ credit\ benefit\ marketplace|juju\ credit\ benefits\ marketplace|juju\ credit\ benefit\ store|juju\ credit\ benefits\ store|juju\ credit\ benefit\ shop|juju\ credit\ benefits\ shop|juju\ credit\ benefit\ catalog|juju\ credit\ benefits\ catalog|juju\ credit\ benefit\ catalogue|juju\ credit\ benefits\ catalogue|juju\ credit\ benefit\ directory|juju\ credit\ benefits\ directory|juju\ credit\ benefit\ guide|juju\ credit\ benefits\ guide|juju\ credit\ benefit\ handbook|juju\ credit\ benefits\ handbook|juju\ credit\ benefit\ every\ other\ month|juju\ credit\ benefits\ every\ other\ month|juju\ credit\ benefit\ every\ other\ year|juju\ credit\ benefits\ every\ other\ year|juju\ credit\ benefit\ every\ other\ week|juju\ credit\ benefits\ every\ other\ week|juju\ credit\ benefit\ twice\ weekly|juju\ credit\ benefits\ twice\ weekly|juju\ credit\ benefit\ twice\ monthly|juju\ credit\ benefits\ twice\ monthly|juju\ credit\ benefit\ twice\ yearly|juju\ credit\ benefits\ twice\ yearly|juju\ credit\ benefit\ once\ weekly|juju\ credit\ benefits\ once\ weekly|juju\ credit\ benefits\.\.\.|"juju\ credit\ benefit"|"juju\ credit\ benefits"|'juju\ credit\ benefit'|'juju\ credit\ benefits'|“juju\ credit\ benefit”|“juju\ credit\ benefits”|‘juju\ credit\ benefit’|‘juju\ credit\ benefits’|\[juju\ credit\ benefit\]|\[juju\ credit\ benefits\]|\{juju\ credit\ benefit\}|\{juju\ credit\ benefits\}|«juju\ credit\ benefit»|«juju\ credit\ benefits»|\(juju\ credit\ benefit|\(juju\ credit\ benefits|\[juju\ credit\ benefit|\[juju\ credit\ benefits|juju​\ credit\ benefit|juju​\ credit\ benefits|juju\ credit\ bene​fit|juju\ credit\ bene​fits|juju‌\ credit\ benefit|juju‌\ credit\ benefits|juju\ credit\ bene‌fit|juju\ credit\ bene‌fits|juju‍\ credit\ benefit|juju‍\ credit\ benefits|juju\ credit\ bene‍fit|juju\ credit\ bene‍fits|juju­\ credit\ benefit|juju­\ credit\ benefits|juju\ credit\ bene­fit|juju\ credit\ bene­fits|juju⁠\ credit\ benefit|juju⁠\ credit\ benefits|juju\ credit\ bene⁠fit|juju\ credit\ bene⁠fits|juju﻿\ credit\ benefit|juju﻿\ credit\ benefits|juju\ credit\ bene﻿fit|juju\ credit\ bene﻿fits|juju\ credit\ benefit\ \&\ perks|juju\ credit\ benefits\ \&\ perks|juju\ credit\ benefit\ \+\ perks|juju\ credit\ benefits\ \+\ perks|juju\ credit\ benefit\ \&\ benefits|juju\ credit\ benefits\ \&\ benefits|juju\ credit\ benefit\ \+\ benefits|juju\ credit\ benefits\ \+\ benefits|juju\ credit\ benefit\ \&\ extras|juju\ credit\ benefits\ \&\ extras|juju\ credit\ benefit\ \+\ extras|juju\ credit\ benefits\ \+\ extras|plus\ juju\ credit\ benefit|plus\ juju\ credit\ benefits|plus\ juju\ credit\ benefit\ program|plus\ juju\ credit\ benefits\ program|also\ juju\ credit\ benefit|also\ juju\ credit\ benefits|also\ juju\ credit\ benefit\ program|also\ juju\ credit\ benefits\ program|our\ juju\ credit\ benefit\ scheme|our\ juju\ credit\ benefits\ scheme|our\ juju\ credit\ benefit\ perk|our\ juju\ credit\ benefits\ perk|your\ juju\ credit\ benefits\ program|your\ juju\ credit\ benefits\ plan|your\ juju\ credit\ benefit\ package|your\ juju\ credit\ benefits\ package|your\ juju\ credit\ benefit\ scheme|your\ juju\ credit\ benefits\ scheme|your\ juju\ credit\ benefit\ perk|your\ juju\ credit\ benefits\ perk|the\ juju\ credit\ benefits\ program|the\ juju\ credit\ benefits\ scheme|the\ juju\ credit\ benefits\ perk|a\ juju\ credit\ benefits\ scheme|a\ juju\ credit\ benefits\ perk|free\ juju\ credit\ benefit\ package|free\ juju\ credit\ benefits\ package|free\ juju\ credit\ benefit\ scheme|free\ juju\ credit\ benefits\ scheme|free\ juju\ credit\ benefit\ perk|free\ juju\ credit\ benefits\ perk|staff\ juju\ credit\ benefits\ program|staff\ juju\ credit\ benefit\ plan|staff\ juju\ credit\ benefits\ plan|staff\ juju\ credit\ benefit\ package|staff\ juju\ credit\ benefits\ package|staff\ juju\ credit\ benefit\ scheme|staff\ juju\ credit\ benefits\ scheme|staff\ juju\ credit\ benefit\ perk|staff\ juju\ credit\ benefits\ perk|employee\ juju\ credit\ benefits\ plan|employee\ juju\ credit\ benefit\ package|employee\ juju\ credit\ benefits\ package|employee\ juju\ credit\ benefit\ scheme|employee\ juju\ credit\ benefits\ scheme|employee\ juju\ credit\ benefit\ perk|employee\ juju\ credit\ benefits\ perk|monthly\ juju\ credit\ benefit\ scheme|monthly\ juju\ credit\ benefits\ scheme|monthly\ juju\ credit\ benefit\ perk|monthly\ juju\ credit\ benefits\ perk|annual\ juju\ credit\ benefits\ program|annual\ juju\ credit\ benefits\ plan|annual\ juju\ credit\ benefits\ package|annual\ juju\ credit\ benefit\ scheme|annual\ juju\ credit\ benefits\ scheme|annual\ juju\ credit\ benefit\ perk|annual\ juju\ credit\ benefits\ perk|generous\ juju\ credit\ benefits\ plan|generous\ juju\ credit\ benefits\ package|generous\ juju\ credit\ benefit\ scheme|generous\ juju\ credit\ benefits\ scheme|generous\ juju\ credit\ benefit\ perk|generous\ juju\ credit\ benefits\ perk|paid\ juju\ credit\ benefit\ program|paid\ juju\ credit\ benefits\ program|paid\ juju\ credit\ benefit\ plan|paid\ juju\ credit\ benefits\ plan|paid\ juju\ credit\ benefit\ package|paid\ juju\ credit\ benefits\ package|paid\ juju\ credit\ benefit\ scheme|paid\ juju\ credit\ benefits\ scheme|paid\ juju\ credit\ benefit\ perk|paid\ juju\ credit\ benefits\ perk|includes\ juju\ credit\ benefits\ program|includes\ juju\ credit\ benefit\ plan|includes\ juju\ credit\ benefits\ plan|includes\ juju\ credit\ benefit\ package|includes\ juju\ credit\ benefits\ package|includes\ juju\ credit\ benefit\ scheme|includes\ juju\ credit\ benefits\ scheme|includes\ juju\ credit\ benefit\ perk|includes\ juju\ credit\ benefits\ perk|with\ juju\ credit\ benefit\ program|with\ juju\ credit\ benefits\ program|with\ juju\ credit\ benefit\ plan|with\ juju\ credit\ benefits\ plan|with\ juju\ credit\ benefit\ package|with\ juju\ credit\ benefits\ package|with\ juju\ credit\ benefit\ scheme|with\ juju\ credit\ benefits\ scheme|with\ juju\ credit\ benefit\ perk|with\ juju\ credit\ benefits\ perk|juju\ credit\ benefit\ for\ fiances|juju\ credit\ benefits\ for\ fiances|juju\ credit\ benefit\ for\ fiancees|juju\ credit\ benefits\ for\ fiancees|juju\ credit\ benefit\ for\ roommates|juju\ credit\ benefits\ for\ roommates|juju\ credit\ benefit\ for\ housemates|juju\ credit\ benefits\ for\ housemates|juju\ credit\ benefit\ for\ neighbors|juju\ credit\ benefits\ for\ neighbors|juju\ credit\ benefit\ for\ neighbours|juju\ credit\ benefits\ for\ neighbours|juju\ credit\ benefit\ for\ guests|juju\ credit\ benefits\ for\ guests|juju\ credit\ benefit\ for\ visitors|juju\ credit\ benefits\ for\ visitors|juju\ credit\ benefit\ lounge|juju\ credit\ benefits\ lounge|juju\ credit\ benefit\ room|juju\ credit\ benefits\ room|juju\ credit\ benefit\ space|juju\ credit\ benefits\ space|juju\ credit\ benefit\ area|juju\ credit\ benefits\ area|juju\ credit\ benefit\ zone|juju\ credit\ benefits\ zone|juju\ credit\ benefit\ corner|juju\ credit\ benefits\ corner|juju\ credit\ benefit\ hub|juju\ credit\ benefits\ hub|juju\ credit\ benefit\ club|juju\ credit\ benefits\ club|juju\ credit\ benefit\ \$4000|juju\ credit\ benefits\ \$4000|juju\ credit\ benefit\ worth\ \$4000|juju\ credit\ benefits\ worth\ \$4000|juju\ credit\ benefit\ up\ to\ \$4000|juju\ credit\ benefits\ up\ to\ \$4000|juju\ credit\ benefit\ \$725|juju\ credit\ benefits\ \$725|juju\ credit\ benefit\ \$775|juju\ credit\ benefits\ \$775|juju\ credit\ benefit\ every\ fortnight|juju\ credit\ benefits\ every\ fortnight|juju\ credit\ benefit\ fortnightly|juju\ credit\ benefits\ fortnightly|juju\ credit\ benefit\ biweekly|juju\ credit\ benefits\ biweekly|juju\ credit\ benefit\ every\ two\ weeks|juju\ credit\ benefits\ every\ two\ weeks|juju\ credit\ benefit\ every\ two\ months|juju\ credit\ benefits\ every\ two\ months|juju\ credit\ benefit\~|juju\ credit\ benefits\~|juju\ credit\ benefit\*|juju\ credit\ benefits\*|juju\ credit\ benefit\ for\ landlords|juju\ credit\ benefits\ for\ landlords|juju\ credit\ benefit\ for\ landladies|juju\ credit\ benefits\ for\ landladies|juju\ credit\ benefit\ for\ tenants|juju\ credit\ benefits\ for\ tenants|juju\ credit\ benefit\ for\ renters|juju\ credit\ benefits\ for\ renters|juju\ credit\ benefit\ for\ homeowners|juju\ credit\ benefits\ for\ homeowners|juju\ credit\ benefit\ for\ residents|juju\ credit\ benefits\ for\ residents|juju\ credit\ benefit\ for\ occupants|juju\ credit\ benefits\ for\ occupants|juju\ credit\ benefit\ for\ dwellers|juju\ credit\ benefits\ for\ dwellers|juju\ credit\ benefit\ for\ lodgers|juju\ credit\ benefits\ for\ lodgers|juju\ credit\ benefit\ for\ boarders|juju\ credit\ benefits\ for\ boarders|juju\ credit\ benefit\ arena|juju\ credit\ benefits\ arena|juju\ credit\ benefit\ stadium|juju\ credit\ benefits\ stadium|juju\ credit\ benefit\ venue|juju\ credit\ benefits\ venue|juju\ credit\ benefit\ campus|juju\ credit\ benefits\ campus|juju\ credit\ benefit\ facility|juju\ credit\ benefits\ facility|juju\ credit\ benefit\ complex|juju\ credit\ benefits\ complex|juju\ credit\ benefit\ pavilion|juju\ credit\ benefits\ pavilion|juju\ credit\ benefit\ terrace|juju\ credit\ benefits\ terrace|juju\ credit\ benefit\ balcony|juju\ credit\ benefits\ balcony|juju\ credit\ benefit\ deck|juju\ credit\ benefits\ deck|juju\ credit\ benefit\ patio|juju\ credit\ benefits\ patio|juju\ credit\ benefit\ \$4500|juju\ credit\ benefits\ \$4500|juju\ credit\ benefit\ worth\ \$4500|juju\ credit\ benefits\ worth\ \$4500|juju\ credit\ benefit\ up\ to\ \$4500|juju\ credit\ benefits\ up\ to\ \$4500|juju\ credit\ benefit\ \$825|juju\ credit\ benefits\ \$825|juju\ credit\ benefit\ \$875|juju\ credit\ benefits\ \$875|juju\ credit\ benefit\ each\ quarter|juju\ credit\ benefits\ each\ quarter|juju\ credit\ benefit\ per\ quarter|juju\ credit\ benefits\ per\ quarter|juju\ credit\ benefit\ every\ semester|juju\ credit\ benefits\ every\ semester|juju\ credit\ benefit\ each\ semester|juju\ credit\ benefits\ each\ semester|juju\ credit\ benefit\ per\ semester|juju\ credit\ benefits\ per\ semester|juju\ credit\ benefit\ every\ trimester|juju\ credit\ benefits\ every\ trimester|juju\ credit\ benefit\^|juju\ credit\ benefits\^|juju\ credit\ benefit\#|juju\ credit\ benefits\#|juju\ credit\ benefit@|juju\ credit\ benefits@|•juju\ credit\ benefit|•juju\ credit\ benefits|\*\ juju\ credit\ benefit|\*\ juju\ credit\ benefits|>\ juju\ credit\ benefit|>\ juju\ credit\ benefits|—\ juju\ credit\ benefit|—\ juju\ credit\ benefits|–\ juju\ credit\ benefit|–\ juju\ credit\ benefits|enjoy\ juju\ credit\ benefit|enjoy\ juju\ credit\ benefits|enjoy\ juju\ credit\ benefit\ program|enjoy\ juju\ credit\ benefits\ program|get\ juju\ credit\ benefit|get\ juju\ credit\ benefits|get\ juju\ credit\ benefit\ program|get\ juju\ credit\ benefits\ program|receive\ juju\ credit\ benefit|receive\ juju\ credit\ benefits|receive\ juju\ credit\ benefit\ program|receive\ juju\ credit\ benefits\ program|offering\ juju\ credit\ benefit|offering\ juju\ credit\ benefits|offering\ juju\ credit\ benefit\ program|offering\ juju\ credit\ benefits\ program|providing\ juju\ credit\ benefit|providing\ juju\ credit\ benefits|providing\ juju\ credit\ benefit\ program|providing\ juju\ credit\ benefits\ program|featuring\ juju\ credit\ benefit|featuring\ juju\ credit\ benefits|featuring\ juju\ credit\ benefit\ program|featuring\ juju\ credit\ benefits\ program|juju\ credit\ benefit\ \&\ rewards|juju\ credit\ benefits\ \&\ rewards|juju\ credit\ benefit\ \+\ rewards|juju\ credit\ benefits\ \+\ rewards|juju\ credit\ benefit\ \&\ savings|juju\ credit\ benefits\ \&\ savings|juju\ credit\ benefit\ \+\ savings|juju\ credit\ benefits\ \+\ savings|juju\ credit\ benefit\ \&\ discounts|juju\ credit\ benefits\ \&\ discounts|juju\ credit\ benefit\ \+\ discounts|juju\ credit\ benefits\ \+\ discounts|‹juju\ credit\ benefit›|‹juju\ credit\ benefits›|„juju\ credit\ benefit“|„juju\ credit\ benefits“|〈juju\ credit\ benefit〉|〈juju\ credit\ benefits〉|​juju\ credit\ benefit|​juju\ credit\ benefits|juju\ credit\ benefit​|juju\ credit\ benefits​|⁠juju\ credit\ benefit|⁠juju\ credit\ benefits|juju\ credit\ benefit⁠|juju\ credit\ benefits⁠|﻿juju\ credit\ benefit|﻿juju\ credit\ benefits|juju\ credit\ benefit﻿|juju\ credit\ benefits﻿|great\ juju\ credit\ benefit|great\ juju\ credit\ benefits|great\ juju\ credit\ benefit\ program|discounted\ juju\ credit\ benefit|discounted\ juju\ credit\ benefits|discounted\ juju\ credit\ benefit\ program|employer\-paid\ juju\ credit\ benefit|employer\-paid\ juju\ credit\ benefits|employer\-paid\ juju\ credit\ benefit\ program|company\-paid\ juju\ credit\ benefit|company\-paid\ juju\ credit\ benefits|company\-paid\ juju\ credit\ benefit\ program|exclusive\ juju\ credit\ benefit|exclusive\ juju\ credit\ benefits|exclusive\ juju\ credit\ benefit\ program|premium\ juju\ credit\ benefit|premium\ juju\ credit\ benefits|premium\ juju\ credit\ benefit\ program|juju\ credit\ benefit\ after\ probation|juju\ credit\ benefits\ after\ probation|juju\ credit\ benefit\ for\ part\-time\ employees|juju\ credit\ benefits\ for\ part\-time\ employees|juju\ credit\ benefit\ for\ full\-time\ employees|juju\ credit\ benefits\ for\ full\-time\ employees|juju\ credit\ benefit\?\?|juju\ credit\ benefits\?\?|juju\ credit\ benefits!\?|juju\ credit\ benefit\ for\ customers|juju\ credit\ benefits\ for\ customers|juju\ credit\ benefit\ for\ clients|juju\ credit\ benefits\ for\ clients|juju\ credit\ benefits\ for\ members|juju\ credit\ benefit\ for\ subscribers|juju\ credit\ benefits\ for\ subscribers|juju\ credit\ benefit\ for\ patrons|juju\ credit\ benefits\ for\ patrons|juju\ credit\ benefit\ for\ shoppers|juju\ credit\ benefits\ for\ shoppers|juju\ credit\ benefit\ for\ buyers|juju\ credit\ benefits\ for\ buyers|juju\ credit\ benefit\ for\ users|juju\ credit\ benefits\ for\ users|juju\ credit\ benefit\ studio|juju\ credit\ benefits\ studio|juju\ credit\ benefit\ gymnasium|juju\ credit\ benefits\ gymnasium|juju\ credit\ benefit\ courtyard|juju\ credit\ benefits\ courtyard|juju\ credit\ benefit\ garden|juju\ credit\ benefits\ garden|juju\ credit\ benefit\ rooftop|juju\ credit\ benefits\ rooftop|juju\ credit\ benefit\ clubhouse|juju\ credit\ benefits\ clubhouse|juju\ credit\ benefit\ lodge|juju\ credit\ benefits\ lodge|juju\ credit\ benefit\ resort|juju\ credit\ benefits\ resort|juju\ credit\ benefit\ \$5000|juju\ credit\ benefits\ \$5000|juju\ credit\ benefit\ worth\ \$5000|juju\ credit\ benefits\ worth\ \$5000|juju\ credit\ benefit\ up\ to\ \$5000|juju\ credit\ benefits\ up\ to\ \$5000|juju\ credit\ benefit\ \$925|juju\ credit\ benefits\ \$925|juju\ credit\ benefit\ \$975|juju\ credit\ benefits\ \$975|juju\ credit\ benefit\ per\ annum|juju\ credit\ benefits\ per\ annum|juju\ credit\ benefit\ each\ trimester|juju\ credit\ benefits\ each\ trimester|juju\ credit\ benefit\ per\ trimester|juju\ credit\ benefits\ per\ trimester|juju\ credit\ benefit\ every\ academic\ year|juju\ credit\ benefits\ every\ academic\ year|juju\ credit\ benefit\ each\ academic\ year|juju\ credit\ benefits\ each\ academic\ year|claim\ juju\ credit\ benefit|claim\ juju\ credit\ benefits|redeem\ juju\ credit\ benefit|redeem\ juju\ credit\ benefits|unlock\ juju\ credit\ benefit|unlock\ juju\ credit\ benefits|access\ juju\ credit\ benefit|access\ juju\ credit\ benefits|explore\ juju\ credit\ benefit|explore\ juju\ credit\ benefits|discover\ juju\ credit\ benefit|discover\ juju\ credit\ benefits|juju\ credit\ benefit\ \&\ bonuses|juju\ credit\ benefits\ \&\ bonuses|juju\ credit\ benefit\ \+\ bonuses|juju\ credit\ benefits\ \+\ bonuses|juju\ credit\ benefit\ \&\ offers|juju\ credit\ benefits\ \&\ offers|juju\ credit\ benefit\ \+\ offers|juju\ credit\ benefits\ \+\ offers|juju\ credit\ benefit\ \&\ deals|juju\ credit\ benefits\ \&\ deals|juju\ credit\ benefit\ \+\ deals|juju\ credit\ benefits\ \+\ deals|《juju\ credit\ benefit》|《juju\ credit\ benefits》|「juju\ credit\ benefit」|「juju\ credit\ benefits」|【juju\ credit\ benefit】|【juju\ credit\ benefits】|juju\ credit\ benefit%|juju\ credit\ benefits%|amazing\ juju\ credit\ benefit|amazing\ juju\ credit\ benefits|amazing\ juju\ credit\ benefit\ program|wonderful\ juju\ credit\ benefit|wonderful\ juju\ credit\ benefits|wonderful\ juju\ credit\ benefit\ program|outstanding\ juju\ credit\ benefit|outstanding\ juju\ credit\ benefits|outstanding\ juju\ credit\ benefit\ program|exceptional\ juju\ credit\ benefit|exceptional\ juju\ credit\ benefits|exceptional\ juju\ credit\ benefit\ program|special\ juju\ credit\ benefit|special\ juju\ credit\ benefits|special\ juju\ credit\ benefit\ program|unique\ juju\ credit\ benefit|unique\ juju\ credit\ benefits|unique\ juju\ credit\ benefit\ program|\$200\ juju\ credit\ benefit|\$200\ juju\ credit\ benefits|\$500\ juju\ credit\ benefit|\$500\ juju\ credit\ benefits|juju\ credit\ benefit\ up\ to\ \$500|juju\ credit\ benefits\ up\ to\ \$500|juju\ credit\ benefit\ on\ fridays|juju\ credit\ benefits\ on\ fridays|juju\ credit\ benefit\ on\ weekends|juju\ credit\ benefits\ on\ weekends|juju\ credit\ benefit\ every\ friday|juju\ credit\ benefit\ each\ friday|juju\ credit\ benefit\ for\ athletes|juju\ credit\ benefits\ for\ athletes|juju\ credit\ benefit\ for\ players|juju\ credit\ benefits\ for\ players|juju\ credit\ benefit\ for\ coaches|juju\ credit\ benefits\ for\ coaches|juju\ credit\ benefit\ for\ referees|juju\ credit\ benefits\ for\ referees|juju\ credit\ benefit\ for\ spectators|juju\ credit\ benefits\ for\ spectators|juju\ credit\ benefit\ for\ fans|juju\ credit\ benefits\ for\ fans|juju\ credit\ benefit\ for\ supporters|juju\ credit\ benefits\ for\ supporters|juju\ credit\ benefit\ field|juju\ credit\ benefits\ field|juju\ credit\ benefit\ court|juju\ credit\ benefits\ court|juju\ credit\ benefit\ pitch|juju\ credit\ benefits\ pitch|juju\ credit\ benefit\ rink|juju\ credit\ benefits\ rink|juju\ credit\ benefit\ pool|juju\ credit\ benefits\ pool|juju\ credit\ benefit\ track|juju\ credit\ benefits\ track|juju\ credit\ benefit\ trail|juju\ credit\ benefits\ trail|juju\ credit\ benefit\ beach|juju\ credit\ benefits\ beach|juju\ credit\ benefit\ \$5500|juju\ credit\ benefits\ \$5500|juju\ credit\ benefit\ worth\ \$5500|juju\ credit\ benefits\ worth\ \$5500|juju\ credit\ benefit\ up\ to\ \$5500|juju\ credit\ benefits\ up\ to\ \$5500|juju\ credit\ benefit\ \$1025|juju\ credit\ benefits\ \$1025|juju\ credit\ benefit\ \$1075|juju\ credit\ benefits\ \$1075|juju\ credit\ benefit\ each\ season|juju\ credit\ benefits\ each\ season|juju\ credit\ benefit\ per\ season|juju\ credit\ benefits\ per\ season|juju\ credit\ benefit\ every\ term|juju\ credit\ benefits\ every\ term|juju\ credit\ benefit\ each\ term|juju\ credit\ benefits\ each\ term|juju\ credit\ benefit\ per\ term|juju\ credit\ benefits\ per\ term|join\ juju\ credit\ benefit|join\ juju\ credit\ benefits|try\ juju\ credit\ benefit|try\ juju\ credit\ benefits|book\ juju\ credit\ benefit|book\ juju\ credit\ benefits|reserve\ juju\ credit\ benefit|reserve\ juju\ credit\ benefits|schedule\ juju\ credit\ benefit|schedule\ juju\ credit\ benefits|attend\ juju\ credit\ benefit|attend\ juju\ credit\ benefits|juju\ credit\ benefit\ \&\ prizes|juju\ credit\ benefits\ \&\ prizes|juju\ credit\ benefit\ \+\ prizes|juju\ credit\ benefits\ \+\ prizes|juju\ credit\ benefit\ \&\ gifts|juju\ credit\ benefits\ \&\ gifts|juju\ credit\ benefit\ \+\ gifts|juju\ credit\ benefits\ \+\ gifts|juju\ credit\ benefit\ \&\ treats|juju\ credit\ benefits\ \&\ treats|juju\ credit\ benefit\ \+\ treats|juju\ credit\ benefits\ \+\ treats|〔juju\ credit\ benefit〕|〔juju\ credit\ benefits〕|『juju\ credit\ benefit』|『juju\ credit\ benefits』|juju\ credit\ benefit_|juju\ credit\ benefits_|juju\ credit\ benefit>|juju\ credit\ benefits>|our\ weekly\ juju\ credit\ benefit|our\ weekly\ juju\ credit\ benefits|our\ monthly\ juju\ credit\ benefit|our\ monthly\ juju\ credit\ benefits|juju\ credit\ benefits\ of\ \$75|weekly\ juju\ credit\ benefits\ package|juju\ credit\ benefit\ for\ casual\ staff|juju\ credit\ benefits\ for\ casual\ staff|juju\ credit\ benefit\ for\ agency\ staff|juju\ credit\ benefits\ for\ agency\ staff|juju\ credit\ benefit\ for\ associates|juju\ credit\ benefits\ for\ associates|juju\ credit\ benefit\ for\ consultants|juju\ credit\ benefits\ for\ consultants|juju\ credit\ benefit\ for\ bar\ staff|juju\ credit\ benefits\ for\ bar\ staff|juju\ credit\ benefit\ for\ leadership|juju\ credit\ benefits\ for\ leadership|juju\ credit\ benefit\ for\ supervisors|juju\ credit\ benefits\ for\ supervisors|juju\ credit\ benefit\ of\ 200\ dollars|juju\ credit\ benefits\ of\ 200\ dollars|juju\ credit\ benefit\ for\ employees\ only|juju\ credit\ benefits\ for\ employees\ only|juju\ credit\ benefit\ up\ to\ \$50|juju\ credit\ benefits\ up\ to\ \$50|juju\ credit\ benefit\ \$50|juju\ credit\ benefits\ \$50|juju\ credit\ benefit\ \-\ free|juju\ credit\ benefits\ \-\ free|juju\ credit\ benefit\ starting\ now|juju\ credit\ benefits\ starting\ now|unlimited\ juju\ credit\ benefit|unlimited\ juju\ credit\ benefits|unlimited\ juju\ credit\ benefit\ program|full\ juju\ credit\ benefit|full\ juju\ credit\ benefits|full\ juju\ credit\ benefit\ program|comprehensive\ juju\ credit\ benefit|comprehensive\ juju\ credit\ benefits|comprehensive\ juju\ credit\ benefit\ program|onsite\ juju\ credit\ benefit|onsite\ juju\ credit\ benefits|onsite\ juju\ credit\ benefit\ program|on\-site\ juju\ credit\ benefit|on\-site\ juju\ credit\ benefits|on\-site\ juju\ credit\ benefit\ program|juju\ credit\ benefit\ programme|juju\ credit\ benefits\ programme|juju\ credit\ benefit\ programmes|juju\ credit\ benefit\ \(annual\)|juju\ credit\ benefits\ \(annual\)|juju\ credit\ benefit\ covered|juju\ credit\ benefits\ covered|juju\ credit\ benefit\ upon\ joining|juju\ credit\ benefits\ upon\ joining|juju\ credit\ benefit\ on\ joining|juju\ credit\ benefit\ when\ you\ join|juju\ credit\ benefit\ program:|juju\ credit\ benefit\ program\?|juju\ credit\ benefits\ program:|\*\*juju\ credit\ benefit\ program\*\*|\*juju\ credit\ benefit\ program\*|juju\ credit\ benefit\ deals|juju\ credit\ benefit\ offers|juju\ credit\ benefits\ deals|juju\ credit\ benefits\ offers|juju\ credit\ benefit\ included\?|juju\ credit\ benefits\ included\?|juju\ credit\ benefit\ guaranteed|juju\ credit\ benefits\ guaranteed|juju\ credit\ benefit\ on\ us|juju\ credit\ benefits\ on\ us|juju\ credit\ benefit\ too|juju\ credit\ benefits\ too|juju\ credit\ benefit\ in\ pay|juju\ credit\ benefits\ in\ pay|juju\ credit\ benefit\ \(level\ 2\)|juju\ credit\ benefits\ \(level\ 2\)|juju\ credit\ benefit\ level\ 2|juju\ credit\ benefits\ level\ 2|juju\ credit\ benefit\ \(level\ 3\)|juju\ credit\ benefit\ level\ 3|juju\ credit\ benefit\ \(optional\)|juju\ credit\ benefits\ \(optional\)|juju\ credit\ benefit\ \(voluntary\)|juju\ credit\ benefits\ \(voluntary\)|juju\ credit\ benefit\ \(elective\)|juju\ credit\ benefits\ \(elective\)|juju\ credit\ benefit\ \(extra\)|juju\ credit\ benefits\ \(extra\)|juju\ credit\ benefit\ \(bonus\)|juju\ credit\ benefits\ \(bonus\)|juju\ credit\ benefit\ \(additional\)|juju\ credit\ benefits\ \(additional\)|juju\ credit\ benefit\ \(available\)|juju\ credit\ benefits\ \(available\)|juju\ credit\ benefit\ \(offered\)|juju\ credit\ benefits\ \(offered\)|juju\ credit\ benefit\ \(provided\)|juju\ credit\ benefits\ \(provided\)|juju\ credit\ benefit\ \(complimentary\)|juju\ credit\ benefits\ \(complimentary\)|juju\ credit\ benefit\ \(free\ of\ charge\)|juju\ credit\ benefits\ \(free\ of\ charge\)|juju\ credit\ benefit\ \(at\ no\ cost\)|juju\ credit\ benefits\ \(at\ no\ cost\)|juju\ credit\ benefit\ \(where\ applicable\)|juju\ credit\ benefits\ \(where\ applicable\)|juju\ credit\ benefit\ \(subject\ to\ availability\)|juju\ credit\ benefits\ \(subject\ to\ availability\)|juju\ credit\ benefit\ \(terms\ apply\)|juju\ credit\ benefits\ \(terms\ apply\)|juju\ credit\ benefit\ optional|juju\ credit\ benefits\ optional|optional\ juju\ credit\ benefit|optional\ juju\ credit\ benefits|juju\ credit\ optional\ benefit|juju\ credit\ optional\ benefits|juju\ credit\ benefit\ as\ an\ extra|juju\ credit\ benefits\ as\ an\ extra|juju\ credit\ benefit\ as\ a\ bonus|juju\ credit\ benefits\ as\ a\ bonus|juju\ credit\ benefit\ where\ applicable|juju\ credit\ benefits\ where\ applicable|juju\ credit\ benefit\ subject\ to\ availability|juju\ credit\ benefits\ subject\ to\ availability|juju\ credit\ benefit\ terms\ apply|juju\ credit\ benefits\ terms\ apply|juju\ credit\ benefit\ at\ no\ extra\ cost|juju\ credit\ benefits\ at\ no\ extra\ cost|juju\ credit\ benefit\ free\ of\ charge|juju\ credit\ benefits\ free\ of\ charge|juju\ credit\ benefit\ at\ no\ charge|juju\ credit\ benefits\ at\ no\ charge|juju\ credit\ benefit\ as\ part\ of\ compensation|juju\ credit\ benefits\ as\ part\ of\ compensation|juju\ credit\ benefit\ available\ now|juju\ credit\ benefits\ available\ now|juju\ credit\ benefit\ to\ employees|juju\ credit\ benefits\ to\ employees|juju\ credit\ benefit\ offering|juju\ credit\ benefits\ offering|juju\ credit\ benefit\ as\ well|juju\ credit\ benefits\ as\ well|juju\ credit\ benefit\ daily|juju\ credit\ benefits\ daily|juju\ credit\ benefit\ at\ work|juju\ credit\ benefits\ at\ work|juju\ credit\ benefit\ on\ site|juju\ credit\ benefits\ on\ site|juju\ credit\ benefit\ program\ at\ work|juju\ credit\ benefit\ program\ on\ site|juju\ credit\ benefit—included|juju\ credit\ benefits—included|juju\ credit\ benefit\ \&\ program|juju\ credit\ benefits\ \&\ program|juju\ credit\ benefit\ \(no\ cost\)|juju\ credit\ benefits\ \(no\ cost\)|juju\ credit\ benefit\ for\ the\ season|juju\ credit\ benefits\ for\ the\ season|juju\ credit\ benefit\ annual|juju\ credit\ benefits\ annual|eligible\ for\ juju\ credit\ benefit|eligible\ for\ juju\ credit\ benefits|juju\ credit\ benefit\ eligible|juju\ credit\ benefits\ eligible|free\ juju\ credit\ benefit\ \(optional\)|free\ juju\ credit\ benefits\ \(optional\)|juju\ credit\ benefit\ \(perk\)|juju\ credit\ benefits\ \(perk\)|juju\ credit\ benefit\ \(yearly\)|juju\ credit\ benefits\ \(yearly\)|juju\ credit\ benefit\ \(seasonal\)|juju\ credit\ benefits\ \(seasonal\)|juju\ credit\ benefit\ \(unlimited\)|juju\ credit\ benefits\ \(unlimited\)|juju\ credit\ benefit\ \(for\ all\)|juju\ credit\ benefits\ \(for\ all\)|juju\ credit\ benefit\ \(season\)|juju\ credit\ benefits\ \(season\)|juju\ credit\ benefit\ for\ cousin|juju\ credit\ benefits\ for\ cousin|juju\ credit\ benefit\ for\ son|juju\ credit\ benefits\ for\ son|juju\ credit\ benefit\ for\ daughter|juju\ credit\ benefits\ for\ daughter|juju\ credit\ benefit\ for\ brother|juju\ credit\ benefits\ for\ brother|juju\ credit\ benefit\ for\ sister|juju\ credit\ benefits\ for\ sister|juju\ credit\ benefit\ for\ husband|juju\ credit\ benefits\ for\ husband|juju\ credit\ benefit\ for\ wife|juju\ credit\ benefits\ for\ wife|juju\ credit\ benefit\ for\ niece|juju\ credit\ benefits\ for\ niece|juju\ credit\ benefit\ for\ nephew|juju\ credit\ benefits\ for\ nephew|juju\ credit\ benefit\ for\ uncle|juju\ credit\ benefits\ for\ uncle|juju\ credit\ benefit\ for\ aunt|juju\ credit\ benefits\ for\ aunt|juju\ credit\ benefit\ for\ grandchild|juju\ credit\ benefits\ for\ grandchild|juju\ credit\ benefit\ for\ sibling|juju\ credit\ benefits\ for\ sibling|juju\ credit\ benefit\ for\ parent|juju\ credit\ benefits\ for\ parent|juju\ credit\ benefit\ for\ mother|juju\ credit\ benefits\ for\ mother|juju\ credit\ benefit\ for\ father|juju\ credit\ benefits\ for\ father|juju\ credit\ benefit\ for\ child|juju\ credit\ benefits\ for\ child|juju\ credit\ benefit\ for\ spouse|juju\ credit\ benefits\ for\ spouse|juju\ credit\ benefit\ for\ partner|juju\ credit\ benefits\ for\ partner|juju\ credit\ benefit\ for\ dependent|juju\ credit\ benefits\ for\ dependent|juju\ credit\ benefit\ for\ retiree|juju\ credit\ benefits\ for\ retiree|juju\ credit\ benefit\ for\ veteran|juju\ credit\ benefits\ for\ veteran|juju\ credit\ benefit\ for\ senior|juju\ credit\ benefits\ for\ senior|juju\ credit\ benefit\ for\ grandparent|juju\ credit\ benefits\ for\ grandparent|juju\ credit\ benefit\ for\ toddler|juju\ credit\ benefits\ for\ toddler|juju\ credit\ benefit\ for\ infant|juju\ credit\ benefits\ for\ infant|juju\ credit\ benefit\ for\ baby|juju\ credit\ benefits\ for\ baby|juju\ credit\ benefit\ for\ teen|juju\ credit\ benefits\ for\ teen|juju\ credit\ benefit\ for\ teenager|juju\ credit\ benefits\ for\ teenager|juju\ credit\ benefit\ for\ adult|juju\ credit\ benefits\ for\ adult|juju\ credit\ benefit\ for\ woman|juju\ credit\ benefits\ for\ woman|juju\ credit\ benefit\ for\ man|juju\ credit\ benefits\ for\ man|juju\ credit\ benefit\ for\ girl|juju\ credit\ benefits\ for\ girl|juju\ credit\ benefit\ for\ boy|juju\ credit\ benefits\ for\ boy|juju\ credit\ benefit\ for\ your\ family|juju\ credit\ benefits\ for\ your\ family|juju\ credit\ benefit\ for\ family|juju\ credit\ benefits\ for\ family|juju\ credit\ benefit\ for\ your\ friends|juju\ credit\ benefits\ for\ your\ friends|juju\ credit\ benefit\ program\ included|juju\ credit\ benefits\ program\ included|juju\ credit\ benefit\ package\ included|juju\ credit\ benefits\ package\ included|juju\ credit\ benefit\ plan\ included|juju\ credit\ benefits\ plan\ included|juju\ credit\ benefit\ for\ coworkers|juju\ credit\ benefits\ for\ coworkers|juju\ credit\ benefit\ for\ co\-workers|juju\ credit\ benefits\ for\ co\-workers|juju\ credit\ benefit\ for\ coworker|juju\ credit\ benefits\ for\ coworker|juju\ credit\ benefit\ tomorrow|juju\ credit\ benefits\ tomorrow|juju\ credit\ benefit\ forever|juju\ credit\ benefits\ forever|juju\ credit\ benefit\ plus|juju\ credit\ benefits\ plus|juju\ credit\ benefit\ tonight|juju\ credit\ benefits\ tonight|juju\ credit\ benefit\ always|juju\ credit\ benefits\ always|juju\ credit\ benefit\ gym|juju\ credit\ benefits\ gym|juju\ credit\ benefit\ \(gym\)|juju\ credit\ benefits\ \(gym\)|juju\ credit\ benefit\ for\ friend|juju\ credit\ benefits\ for\ friend|juju\ credit\ benefit\ for\ friends|juju\ credit\ benefits\ for\ friends|juju\ credit\ benefit\ for\ grandma|juju\ credit\ benefits\ for\ grandma|juju\ credit\ benefit\ for\ grandpa|juju\ credit\ benefits\ for\ grandpa|juju\ credit\ benefit\ for\ roommate|juju\ credit\ benefits\ for\ roommate|juju\ credit\ benefit\ for\ boyfriend|juju\ credit\ benefits\ for\ boyfriend|juju\ credit\ benefit\ for\ girlfriend|juju\ credit\ benefits\ for\ girlfriend|juju\ credit\ benefit\ of\ \$650|juju\ credit\ benefits\ of\ \$650|juju\ credit\ benefit\ worth\ \$650|juju\ credit\ benefits\ worth\ \$650|juju\ credit\ benefit\ up\ to\ \$650|juju\ credit\ benefits\ up\ to\ \$650|juju\ credit\ benefit\ \$650|juju\ credit\ benefits\ \$650|juju\ credit\ benefit\ of\ \$750|juju\ credit\ benefits\ of\ \$750|juju\ credit\ benefit\ worth\ \$750|juju\ credit\ benefits\ worth\ \$750|juju\ credit\ benefit\ up\ to\ \$750|juju\ credit\ benefits\ up\ to\ \$750|juju\ credit\ benefit\ \$750|juju\ credit\ benefits\ \$750|juju\ credit\ benefit\ of\ \$850|juju\ credit\ benefits\ of\ \$850|juju\ credit\ benefit\ worth\ \$850|juju\ credit\ benefits\ worth\ \$850|juju\ credit\ benefit\ up\ to\ \$850|juju\ credit\ benefits\ up\ to\ \$850|juju\ credit\ benefit\ \$850|juju\ credit\ benefits\ \$850|juju\ credit\ benefit\ \(pool\)|juju\ credit\ benefits\ \(pool\)|juju\ credit\ benefit\ \(court\)|juju\ credit\ benefits\ \(court\)|juju\ credit\ benefit\ \(field\)|juju\ credit\ benefits\ \(field\)|juju\ credit\ benefit\ \(track\)|juju\ credit\ benefits\ \(track\)|juju\ credit\ benefit\ \(rink\)|juju\ credit\ benefits\ \(rink\)|juju\ credit\ benefit\ \(studio\)|juju\ credit\ benefits\ \(studio\)|juju\ credit\ benefit"|juju\ credit\ benefits"|juju\ credit\ benefit'|juju\ credit\ benefits'|juju\ credit\ benefit\]|juju\ credit\ benefits\]|juju\ credit\ benefit\}|juju\ credit\ benefits\}|juju\ credit\ benefit”|juju\ credit\ benefits”|juju\ credit\ benefit’|juju\ credit\ benefits’|juju\ credit\ benefit»|juju\ credit\ benefits»|employer\ juju\ credit\ benefit|employer\ juju\ credit\ benefits|juju\ credit\ benefit\ paid|juju\ credit\ benefits\ paid|juju\ credit\ benefit\ quarterly|juju\ credit\ benefits\ quarterly|juju\ credit\ benefit\ 2x\ a\ month|juju\ credit\ benefits\ 2x\ a\ month|juju\ credit\ benefit\ 2x\ per\ month|juju\ credit\ benefits\ 2x\ per\ month|juju\ credit\ benefit\ 2x\ monthly|juju\ credit\ benefits\ 2x\ monthly|\-\ juju\ credit\ benefit|\-\ juju\ credit\ benefits|•\ juju\ credit\ benefit|•\ juju\ credit\ benefits|·\ juju\ credit\ benefit|·\ juju\ credit\ benefits|juju\ credit\ benefit\ —|juju\ credit\ benefits\ —|juju\ credit\ benefit\ •|juju\ credit\ benefits\ •|juju\ credit\ benefit\ \(sauna\)|juju\ credit\ benefits\ \(sauna\)|juju\ credit\ benefit\ \(spa\)|juju\ credit\ benefits\ \(spa\)|juju\ credit\ benefit\ sauna|juju\ credit\ benefits\ sauna|juju\ credit\ benefit\ spa|juju\ credit\ benefits\ spa|juju\ credit\ benefit\ for\ pets|juju\ credit\ benefits\ for\ pets|juju\ credit\ benefit\ for\ pet|juju\ credit\ benefits\ for\ pet|juju\ credit\ benefit\ plus\ perks|juju\ credit\ benefits\ plus\ perks|juju\ credit\ benefit\ plus\ benefits|juju\ credit\ benefits\ plus\ benefits|juju\ credit\ benefit\ plus\ extras|juju\ credit\ benefits\ plus\ extras|juju\ credit\ benefit\ plus\ rewards|juju\ credit\ benefits\ plus\ rewards|juju\ credit\ benefit\ plus\ bonuses|juju\ credit\ benefits\ plus\ bonuses|juju\ credit\ benefit\ of\ \$450|juju\ credit\ benefits\ of\ \$450|juju\ credit\ benefit\ worth\ \$450|juju\ credit\ benefits\ worth\ \$450|juju\ credit\ benefit\ up\ to\ \$450|juju\ credit\ benefits\ up\ to\ \$450|juju\ credit\ benefit\ \$450|juju\ credit\ benefits\ \$450|juju\ credit\ benefit\ of\ \$550|juju\ credit\ benefits\ of\ \$550|juju\ credit\ benefit\ worth\ \$550|juju\ credit\ benefits\ worth\ \$550|juju\ credit\ benefit\ up\ to\ \$550|juju\ credit\ benefits\ up\ to\ \$550|juju\ credit\ benefit\ \$550|juju\ credit\ benefits\ \$550|juju\ credit\ benefit\ of\ \$350|juju\ credit\ benefits\ of\ \$350|juju\ credit\ benefit\ worth\ \$350|juju\ credit\ benefits\ worth\ \$350|juju\ credit\ benefit\ up\ to\ \$350|juju\ credit\ benefits\ up\ to\ \$350|juju\ credit\ benefit\ \$350|juju\ credit\ benefits\ \$350|\$350\ juju\ credit\ benefit|\$350\ juju\ credit\ benefits|up\ to\ \$350\ juju\ credit\ benefit|up\ to\ \$350\ juju\ credit\ benefits|juju\ credit\ benefit\ of\ \$1050|juju\ credit\ benefits\ of\ \$1050|juju\ credit\ benefit\ worth\ \$1050|juju\ credit\ benefits\ worth\ \$1050|juju\ credit\ benefit\ up\ to\ \$1050|juju\ credit\ benefits\ up\ to\ \$1050|juju\ credit\ benefit\ \$1050|juju\ credit\ benefits\ \$1050|\$1050\ juju\ credit\ benefit|\$1050\ juju\ credit\ benefits|up\ to\ \$1050\ juju\ credit\ benefit|up\ to\ \$1050\ juju\ credit\ benefits|juju\ credit\ benefit\ for\ dogs|juju\ credit\ benefits\ for\ dogs|juju\ credit\ benefit\ for\ cats|juju\ credit\ benefits\ for\ cats|juju\ credit\ benefit\ for\ pet\ owners|juju\ credit\ benefits\ for\ pet\ owners|juju\ credit\ benefit\ \(dogs\)|juju\ credit\ benefits\ \(dogs\)|juju\ credit\ benefit\ \(cats\)|juju\ credit\ benefits\ \(cats\)|juju\ credit\ benefit\ 3x\ a\ month|juju\ credit\ benefits\ 3x\ a\ month|juju\ credit\ benefit\ 3x\ per\ month|juju\ credit\ benefits\ 3x\ per\ month|juju\ credit\ benefit\ 3x\ monthly|juju\ credit\ benefits\ 3x\ monthly|juju\ credit\ benefit\ twice\ per\ month|juju\ credit\ benefits\ twice\ per\ month|juju\ credit\ benefit\ once\ per\ month|juju\ credit\ benefits\ once\ per\ month|juju\ credit\ benefit\ for\ teams|juju\ credit\ benefits\ for\ teams|juju\ credit\ benefit\ for\ the\ teams|juju\ credit\ benefits\ for\ the\ teams|juju\ credit\ benefit\ payment|juju\ credit\ benefits\ payment|juju\ credit\ benefit\ payments|juju\ credit\ benefits\ payments|juju\ credit\ benefit\ contribution|juju\ credit\ benefits\ contribution|juju\ credit\ benefit\ contributions|juju\ credit\ benefits\ contributions|juju\ credit\ benefit\ program\ \$400|juju\ credit\ benefits\ program\ \$400|juju\ credit\ benefit\ package\ \$400|juju\ credit\ benefits\ package\ \$400|juju\ credit\ benefit\ plan\ \$400|juju\ credit\ benefits\ plan\ \$400|juju\ credit\ benefit\ program\ worth\ \$400|juju\ credit\ benefits\ program\ worth\ \$400|juju\ credit\ benefit\ package\ worth\ \$400|juju\ credit\ benefits\ package\ worth\ \$400|free\ juju\ credit\ benefit\ \$400|free\ juju\ credit\ benefits\ \$400|juju\ credit\ benefit\ for\ staff\?|juju\ credit\ benefits\ for\ staff\?|juju\ credit\ benefit\ for\ employees\?|juju\ credit\ benefits\ for\ employees\?|juju\ credit\ benefit\ for\ staff:|juju\ credit\ benefits\ for\ staff:|juju\ credit\ benefit\ for\ employees:|juju\ credit\ benefits\ for\ employees:|juju\ credit\ benefit\ for\ team\?|juju\ credit\ benefits\ for\ team\?|juju\ credit\ benefit\ for\ teams\?|juju\ credit\ benefits\ for\ teams\?|juju\ credit\ benefits\ for\ directors|juju\ credit\ benefits\ on\ joining|the\ juju\ credit\ benefits\ for\ employees|juju\ credit\ benefits\ package\ provided|juju\ credit\ benefits\ for\ gig\ workers|juju\ credit\ benefits\ worth\ \$200|juju\ credit\ benefits\ program\ on\ site|juju\ credit\ benefit\ \$250|juju\ credit\ benefit\ for\ ferrets|juju\ credit\ benefits\ for\ ferrets|juju\ credit\ benefit\ administration|juju\ credit\ benefits\ administration|juju\ credit\ benefit\ provided\ monthly|juju\ credit\ benefits\ provided\ monthly|juju\ credit\ benefits\ for\ nurses|juju\ credit\ benefits\ for\ drivers|juju\ credit\ benefit\ for\ all\ nurses|juju\ credit\ benefits\ for\ all\ nurses|juju\ credit\ benefit\ of\ \$12345|juju\ credit\ benefits\ of\ \$12345|juju\ credit\ benefit\ worth\ \$12345|juju\ credit\ benefits\ worth\ \$12345|juju\ credit\ benefit\ up\ to\ \$12345|juju\ credit\ benefits\ up\ to\ \$12345|juju\ credit\ benefit\ \$12345|juju\ credit\ benefits\ \$12345|\$12345\ juju\ credit\ benefit|\$12345\ juju\ credit\ benefits|up\ to\ \$12345\ juju\ credit\ benefit|up\ to\ \$12345\ juju\ credit\ benefits|a\ juju\-credit\-benefits|a\ juju\-credit\-benefit\ program|a\ juju\-credit\-benefits\ program|a\ juju\-credit\-benefit\ plan|a\ juju\-credit\-benefits\ plan|a\ juju\-credit\-benefit\ package|a\ juju\-credit\-benefits\ package|the\ juju\-credit\-benefit\ program|the\ juju\-credit\-benefits\ program|the\ juju\-credit\-benefit\ plan|the\ juju\-credit\-benefits\ plan|the\ juju\-credit\-benefit\ package|the\ juju\-credit\-benefits\ package|complimentary\ juju\ credit\ benefit\ for\ volunteers|complimentary\ juju\ credit\ benefits\ for\ volunteers|complimentary\ juju\ credit\ benefit\ for\ dependents|complimentary\ juju\ credit\ benefits\ for\ dependents|complimentary\ juju\ credit\ benefit\ for\ staff|complimentary\ juju\ credit\ benefits\ for\ staff|complimentary\ juju\ credit\ benefit\ for\ employees|complimentary\ juju\ credit\ benefits\ for\ employees|complimentary\ juju\-credit\-benefit|complimentary\ juju\-credit\-benefits|yearly\ juju\ credit\ benefit\ for\ volunteers|yearly\ juju\ credit\ benefits\ for\ volunteers|yearly\ juju\ credit\ benefit\ for\ dependents|yearly\ juju\ credit\ benefits\ for\ dependents|yearly\ juju\ credit\ benefit\ for\ staff|yearly\ juju\ credit\ benefits\ for\ staff|yearly\ juju\ credit\ benefit\ for\ employees|yearly\ juju\ credit\ benefits\ for\ employees|yearly\ juju\-credit\-benefit|yearly\ juju\-credit\-benefits|juju\ credit\ benefit\ for\ all\ volunteers|juju\ credit\ benefits\ for\ all\ volunteers|juju\ credit\ benefit\ for\ all\ dependents|juju\ credit\ benefits\ for\ all\ dependents|juju\ credit\ benefit\ program\ for\ volunteers|juju\ credit\ benefits\ program\ for\ volunteers|juju\ credit\ benefit\ program\ for\ dependents|juju\ credit\ benefits\ program\ for\ dependents|juju\ credit\ benefit\ plan\ for\ volunteers|juju\ credit\ benefits\ plan\ for\ volunteers|juju\ credit\ benefit\ plan\ for\ dependents|juju\ credit\ benefits\ plan\ for\ dependents|the\ juju\ credit\-benefit|free\ juju\-credit\-benefit|free\ juju\-credit\-benefits|monthly\ juju\-credit\-benefit|monthly\ juju\-credit\-benefits|our\ juju\-credit\-benefit|our\ juju\-credit\-benefits|your\ juju\-credit\-benefit|your\ juju\-credit\-benefits|with\ juju\-credit\-benefit|with\ juju\-credit\-benefits|includes\ juju\-credit\-benefit|includes\ juju\-credit\-benefits|includes\ a\ juju\-credit\-benefit|includes\ a\ juju\-credit\-benefits|includes\ the\ juju\-credit\-benefit|includes\ the\ juju\-credit\-benefits|with\ a\ juju\-credit\-benefit|with\ a\ juju\-credit\-benefits|with\ the\ juju\-credit\-benefit|with\ the\ juju\-credit\-benefits|free\ juju\ credit\-benefit|free\ juju\ credit\-benefits|monthly\ juju\ credit\-benefit|monthly\ juju\ credit\-benefits|our\ juju\ credit\-benefit|our\ juju\ credit\-benefits|juju\-credit\-benefit\ program|juju\-credit\-benefits\ program|free\ juju\-credit\-benefit\ program|monthly\ juju\-credit\-benefit\ program|juju\-credit\-benefit\ plan|juju\-credit\-benefits\ plan|free\ juju\-credit\-benefit\ plan|monthly\ juju\-credit\-benefit\ plan|juju\-credit\-benefit\ package|juju\-credit\-benefits\ package|free\ juju\-credit\-benefit\ package|monthly\ juju\-credit\-benefit\ package|\(juju\-credit\-benefit\)|\(juju\-credit\-benefits\)|\(juju\ credit\ benefits\)|\(juju\-credit\ benefit\)|\(juju\-credit\ benefits\)|juju\-credit\-benefit\.\.\.|juju\-credit\-benefits\.\.\.|excellent\ juju\ credit\ benefit|excellent\ juju\ credit\ benefits|excellent\ juju\-credit\-benefit|excellent\ juju\-credit\-benefits|generous\ juju\-credit\-benefit|generous\ juju\-credit\-benefits|a\ generous\ juju\ credit\ benefit|a\ generous\ juju\ credit\ benefits|a\ generous\ juju\-credit\-benefit|a\ generous\ juju\-credit\-benefits|the\ generous\ juju\ credit\ benefit|the\ generous\ juju\ credit\ benefits|the\ generous\ juju\-credit\-benefit|the\ generous\ juju\-credit\-benefits|great\ juju\-credit\-benefit|great\ juju\-credit\-benefits|fantastic\ juju\ credit\ benefit|fantastic\ juju\ credit\ benefits|fantastic\ juju\-credit\-benefit|fantastic\ juju\-credit\-benefits|amazing\ juju\-credit\-benefit|amazing\ juju\-credit\-benefits|superb\ juju\ credit\ benefit|superb\ juju\ credit\ benefits|superb\ juju\-credit\-benefit|superb\ juju\-credit\-benefits|outstanding\ juju\-credit\-benefit|outstanding\ juju\-credit\-benefits|incredible\ juju\ credit\ benefit|incredible\ juju\ credit\ benefits|incredible\ juju\-credit\-benefit|incredible\ juju\-credit\-benefits|juju\ credit\ benefit\ provided\ to\ staff|juju\ credit\ benefits\ provided\ to\ staff|juju\ credit\ benefit\ provided\ to\ employees|juju\ credit\ benefits\ provided\ to\ employees|juju\ credit\ benefit\ provided\ to\ all\ staff|juju\ credit\ benefits\ provided\ to\ all\ staff|juju\ credit\ benefit\ provided\ to\ all\ employees|juju\ credit\ benefits\ provided\ to\ all\ employees|juju\ credit\ benefit\ on\ offer|juju\ credit\ benefits\ on\ offer|juju\ credit\ benefit\ after\ 30\ days|juju\ credit\ benefits\ after\ 30\ days|juju\ credit\ benefit\ after\ 60\ days|juju\ credit\ benefits\ after\ 60\ days|juju\ credit\ benefit\ after\ 90\ days|juju\ credit\ benefits\ after\ 90\ days|juju\ credit\ benefit\ after\ 3\ months|juju\ credit\ benefits\ after\ 3\ months|juju\ credit\ benefit\ after\ six\ months|juju\ credit\ benefits\ after\ six\ months|juju\ credit\ benefits\ worth\ \$500|juju\ credit\ benefits\ worth\ \$100|juju\ credit\ benefit\ valued\ at\ \$500|juju\ credit\ benefits\ valued\ at\ \$500|juju\ credit\ benefit\ worth\ 500|juju\ credit\ benefits\ worth\ 500|juju\ credit\ benefit\ worth\ 500\ dollars|juju\ credit\ benefits\ worth\ 500\ dollars|a\ juju\ credit\ benefit\ on\ offer|the\ juju\ credit\ benefit\ on\ offer|juju﻿credit﻿benefit|juju﻿credit﻿benefits|juju\ credit﻿benefit|juju\ credit﻿benefits|juju﻿credit\ benefit|plus\ a\ juju\ credit\ benefit|plus\ a\ juju\ credit\ benefits|plus\ a\ juju\-credit\-benefit|plus\ a\ juju\-credit\-benefits|also\ a\ juju\ credit\ benefit|also\ a\ juju\ credit\ benefits|also\ a\ juju\-credit\-benefit|also\ a\ juju\-credit\-benefits|plus\ the\ juju\ credit\ benefit|plus\ the\ juju\ credit\ benefits|plus\ the\ juju\-credit\-benefit|plus\ the\ juju\-credit\-benefits|also\ the\ juju\ credit\ benefit|also\ the\ juju\ credit\ benefits|also\ the\ juju\-credit\-benefit|also\ the\ juju\-credit\-benefits|plus\ juju\-credit\-benefit|plus\ juju\-credit\-benefits|also\ juju\-credit\-benefit|also\ juju\-credit\-benefits|juju\ credit\ benefit\ worth\ up\ to\ \$500|juju\ credit\ benefits\ worth\ up\ to\ \$500|juju\ credit\ benefit\ worth\ up\ to\ \$100|juju\ credit\ benefits\ worth\ up\ to\ \$100|juju\ credit\ benefit\ worth\ up\ to\ \$250|juju\ credit\ benefits\ worth\ up\ to\ \$250|juju\ credit\ benefit\ worth\ up\ to\ \$1000|juju\ credit\ benefits\ worth\ up\ to\ \$1000|juju\ credit\ benefit\ worth\ up\ to\ 500\ dollars|juju\ credit\ benefits\ worth\ up\ to\ 500\ dollars|juju\ credit\ benefit\ on\ offer\ now|juju\ credit\ benefits\ on\ offer\ now|juju\ credit\ benefit\ after\ three\ months|juju\ credit\ benefits\ after\ three\ months|juju\ credit\ benefit\ after\ 6\ months|juju\ credit\ benefits\ after\ 6\ months|juju\ credit\ benefit\ after\ one\ year|juju\ credit\ benefits\ after\ one\ year|juju\ credit\ benefit\ after\ 1\ year|juju\ credit\ benefits\ after\ 1\ year|juju\ credit\ benefit\ after\ 12\ months|juju\ credit\ benefits\ after\ 12\ months|juju\ credit\ benefit\ from\ day\ 1|juju\ credit\ benefits\ from\ day\ 1|juju\ credit\ benefit\ starting\ day\ one|juju\ credit\ benefits\ starting\ day\ one|juju\ credit\ benefit\ after\ 90\ days\ of\ employment|juju\ credit\ benefits\ after\ 90\ days\ of\ employment|juju\ credit\ benefit\ provided\ to\ all\ team\ members|juju\ credit\ benefits\ provided\ to\ all\ team\ members|juju\ credit\ benefits\ for\ all\ team\ members|a\ juju\ credit\ benefit\ worth\ \$500|the\ juju\ credit\ benefit\ worth\ \$500|a\ juju\ credit\ benefits\ on\ offer|the\ juju\ credit\ benefits\ on\ offer|a\ juju\ credit\ benefit\ on\ offer\ now|the\ juju\ credit\ benefit\ on\ offer\ now|plus\ a\ juju\ credit\ benefit\ program|also\ a\ juju\ credit\ benefit\ program|juju\ credit\ benefit\ program\ on\ offer|juju\ credit\ benefits\ program\ on\ offer|juju\ credit\ benefit\ perk\ on\ offer|juju\ credit\ benefits\ perk\ on\ offer|juju\ credit\ benefit\ etc|juju\ credit\ benefits\ etc|juju\ credit\ benefit\ etc\.|juju\ credit\ benefits\ etc\.|juju\ credit\ benefit\ provided!|juju\ credit\ benefits\ provided!|juju\ credit\ benefit\ as\ standard|juju\ credit\ benefits\ as\ standard|juju\ credit\ benefit\ included\ now|juju\ credit\ benefits\ included\ now|juju\ credit\ benefit\ included\ daily|juju\ credit\ benefits\ included\ daily|juju\ credit\ benefit\ included\ weekly|juju\ credit\ benefits\ included\ weekly|juju\ credit\ benefit\ included\ monthly|juju\ credit\ benefits\ included\ monthly|juju\ credit\ benefit\ included\ today|juju\ credit\ benefits\ included\ today|juju\ credit\ benefit\ provided\ now|juju\ credit\ benefits\ provided\ now|juju\ credit\ benefit\ provided\ daily|juju\ credit\ benefits\ provided\ daily|juju\ credit\ benefit\ provided\ today|juju\ credit\ benefits\ provided\ today|a\ juju\ credit\ benefit!|a\ juju\ credit\ benefits!|the\ juju\ credit\ benefit!|a\ juju\ credit\ benefit\ included\ now|the\ juju\ credit\ benefit\ included\ now|a\ juju\ credit\ benefit\ etc|the\ juju\ credit\ benefit\ etc|juju\-credit\-benefit\ etc|juju\-credit\-benefits\ etc|juju\-credit\-benefit\ included\ now|juju\-credit\-benefits\ included\ now|juju\ credit\ benefit\ upon\ hire|juju\ credit\ benefits\ upon\ hire|juju\ credit\ benefit\ on\ hire|juju\ credit\ benefits\ on\ hire|juju\ credit\ benefit\ at\ hire|juju\ credit\ benefits\ at\ hire|juju\ credit\ benefit\ upon\ hiring|juju\ credit\ benefits\ upon\ hiring|juju\ credit\ benefit\ when\ hired|juju\ credit\ benefits\ when\ hired|juju\ credit\ benefit\ after\ hiring|juju\ credit\ benefits\ after\ hiring|juju\ credit\ benefit\ upon\ starting|juju\ credit\ benefits\ upon\ starting|juju\ credit\ benefit\ on\ starting|juju\ credit\ benefits\ on\ starting|juju\ credit\ benefit\ upon\ joining\ us|juju\ credit\ benefits\ upon\ joining\ us|juju\ credit\ benefit\ upon\ employment|juju\ credit\ benefits\ upon\ employment|juju\ credit\ benefit\ on\ employment|juju\ credit\ benefits\ on\ employment|juju\ credit\ benefit\ from\ hire|juju\ credit\ benefits\ from\ hire|juju\ credit\ benefit\ upon\ onboarding|juju\ credit\ benefits\ upon\ onboarding|juju\ credit\ benefit\ after\ onboarding|juju\ credit\ benefits\ after\ onboarding|juju\ credit\ benefit\ upon\ acceptance|juju\ credit\ benefits\ upon\ acceptance|juju\ credit\ benefit\ on\ acceptance|juju\ credit\ benefits\ on\ acceptance|a\ juju\ credit\ benefit\ upon\ hire|the\ juju\ credit\ benefit\ upon\ hire|juju\-credit\-benefit\ upon\ hire|juju\-credit\-benefits\ upon\ hire|juju\ credit\ benefit\ effective\ immediately|juju\ credit\ benefits\ effective\ immediately|juju\ credit\ benefit\ effective\ on\ hire|juju\ credit\ benefits\ effective\ on\ hire|juju\ credit\ benefit\ effective\ upon\ hire|juju\ credit\ benefits\ effective\ upon\ hire|juju\ credit\ benefit\ starting\ immediately|juju\ credit\ benefits\ starting\ immediately|juju\ credit\ benefit\ available\ immediately|juju\ credit\ benefits\ available\ immediately|juju\ credit\ benefit\ from\ the\ start|juju\ credit\ benefits\ from\ the\ start|juju\ credit\ benefit\ right\ away|juju\ credit\ benefits\ right\ away|juju\ credit\ benefit\ on\ day\ one|juju\ credit\ benefits\ on\ day\ one|juju\ credit\ benefit\ from\ your\ first\ day|juju\ credit\ benefits\ from\ your\ first\ day|juju\ credit\ benefit\ on\ your\ first\ day|juju\ credit\ benefits\ on\ your\ first\ day|juju\ credit\ benefit\ from\ your\ start\ date|juju\ credit\ benefits\ from\ your\ start\ date|juju\ credit\ benefit\ on\ your\ start\ date|juju\ credit\ benefits\ on\ your\ start\ date|juju\ credit\ benefit\ upon\ your\ start\ date|juju\ credit\ benefits\ upon\ your\ start\ date|juju\ credit\ benefit\ effective\ day\ one|juju\ credit\ benefits\ effective\ day\ one|juju\ credit\ benefit\ starting\ day\ 1|juju\ credit\ benefits\ starting\ day\ 1|juju\ credit\ benefit\ from\ the\ first\ day|juju\ credit\ benefits\ from\ the\ first\ day|a\ juju\ credit\ benefit\ effective\ immediately|the\ juju\ credit\ benefit\ effective\ immediately|juju\-credit\-benefit\ effective\ immediately|juju\-credit\-benefits\ effective\ immediately|juju\ credit\ benefit\ on\ request|juju\ credit\ benefits\ on\ request|juju\ credit\ benefit\ upon\ request|juju\ credit\ benefits\ upon\ request|juju\ credit\ benefit\ by\ request|juju\ credit\ benefits\ by\ request|juju\ credit\ benefit\ available\ on\ request|juju\ credit\ benefits\ available\ on\ request|juju\ credit\ benefit\ available\ upon\ request|juju\ credit\ benefits\ available\ upon\ request|juju\ credit\ benefit\ on\ demand|juju\ credit\ benefits\ on\ demand|juju\ credit\ benefit\ upon\ demand|juju\ credit\ benefits\ upon\ demand|juju\ credit\ benefit\ by\ demand|juju\ credit\ benefits\ by\ demand|juju\ credit\ benefit\ available\ on\ demand|juju\ credit\ benefits\ available\ on\ demand|juju\ credit\ benefit\ when\ requested|juju\ credit\ benefits\ when\ requested|juju\ credit\ benefit\ if\ requested|juju\ credit\ benefits\ if\ requested|juju\ credit\ benefit\ as\ requested|juju\ credit\ benefits\ as\ requested|juju\ credit\ benefit\ on\ application|juju\ credit\ benefits\ on\ application|juju\ credit\ benefit\ upon\ application|juju\ credit\ benefits\ upon\ application|juju\ credit\ benefit\ by\ application|juju\ credit\ benefits\ by\ application|juju\ credit\ benefit\ when\ you\ apply|juju\ credit\ benefits\ when\ you\ apply|a\ juju\ credit\ benefit\ on\ request|the\ juju\ credit\ benefit\ on\ request|juju\-credit\-benefit\ on\ request|juju\-credit\-benefits\ on\ request|juju\ credit\ benefit\ tax\-free|juju\ credit\ benefits\ tax\-free|juju\ credit\ benefit\ tax\ free|juju\ credit\ benefits\ tax\ free|juju\ credit\ benefit\ pre\-tax|juju\ credit\ benefits\ pre\-tax|juju\ credit\ benefit\ post\-tax|juju\ credit\ benefits\ post\-tax|juju\ credit\ benefit\ after\ tax|juju\ credit\ benefits\ after\ tax|juju\ credit\ benefit\ before\ tax|juju\ credit\ benefits\ before\ tax|juju\ credit\ benefit\ tax\ exempt|juju\ credit\ benefits\ tax\ exempt|juju\ credit\ benefit\ tax\-exempt|juju\ credit\ benefits\ tax\-exempt|juju\ credit\ benefit\ grossed\ up|juju\ credit\ benefits\ grossed\ up|juju\ credit\ benefit\ net\ of\ tax|juju\ credit\ benefits\ net\ of\ tax|juju\ credit\ benefit\ tax\ advantaged|juju\ credit\ benefits\ tax\ advantaged|juju\ credit\ benefit\ tax\-advantaged|juju\ credit\ benefits\ tax\-advantaged|juju\ credit\ benefit\ with\ tax\ relief|juju\ credit\ benefits\ with\ tax\ relief|juju\ credit\ benefit\ including\ tax\ relief|juju\ credit\ benefits\ including\ tax\ relief|juju\ credit\ benefit\ tax\ deductible|juju\ credit\ benefits\ tax\ deductible|juju\ credit\ benefit\ tax\-deductible|juju\ credit\ benefits\ tax\-deductible|a\ juju\ credit\ benefit\ tax\-free|the\ juju\ credit\ benefit\ tax\-free|juju\-credit\-benefit\ tax\-free|juju\-credit\-benefits\ tax\-free|juju\ credit\ benefit\ paid\ in\ cash|juju\ credit\ benefits\ paid\ in\ cash|juju\ credit\ benefit\ paid\ by\ card|juju\ credit\ benefits\ paid\ by\ card|juju\ credit\ benefit\ paid\ via\ payroll|juju\ credit\ benefits\ paid\ via\ payroll|juju\ credit\ benefit\ in\ cash|juju\ credit\ benefits\ in\ cash|juju\ credit\ benefit\ by\ cheque|juju\ credit\ benefits\ by\ cheque|juju\ credit\ benefit\ by\ check|juju\ credit\ benefits\ by\ check|juju\ credit\ benefit\ via\ bank\ transfer|juju\ credit\ benefits\ via\ bank\ transfer|juju\ credit\ benefit\ by\ bank\ transfer|juju\ credit\ benefits\ by\ bank\ transfer|juju\ credit\ benefit\ direct\ deposit|juju\ credit\ benefits\ direct\ deposit|juju\ credit\ benefit\ in\ advance|juju\ credit\ benefits\ in\ advance|juju\ credit\ benefit\ in\ arrears|juju\ credit\ benefits\ in\ arrears|juju\ credit\ benefit\ upfront|juju\ credit\ benefits\ upfront|juju\ credit\ benefit\ on\ payday|juju\ credit\ benefits\ on\ payday|juju\ credit\ benefit\ paid\ monthly|juju\ credit\ benefits\ paid\ monthly|juju\ credit\ benefit\ paid\ weekly|juju\ credit\ benefits\ paid\ weekly|juju\ credit\ benefit\ paid\ annually|juju\ credit\ benefits\ paid\ annually|a\ juju\ credit\ benefit\ paid\ in\ cash|the\ juju\ credit\ benefit\ paid\ in\ cash|juju\-credit\-benefit\ paid\ in\ cash|juju\-credit\-benefits\ paid\ in\ cash|juju\ credit\ benefit\ subject\ to\ approval|juju\ credit\ benefits\ subject\ to\ approval|juju\ credit\ benefit\ upon\ approval|juju\ credit\ benefits\ upon\ approval|juju\ credit\ benefit\ after\ approval|juju\ credit\ benefits\ after\ approval|juju\ credit\ benefit\ with\ manager\ approval|juju\ credit\ benefits\ with\ manager\ approval|juju\ credit\ benefit\ subject\ to\ eligibility|juju\ credit\ benefits\ subject\ to\ eligibility|juju\ credit\ benefit\ if\ eligible|juju\ credit\ benefits\ if\ eligible|juju\ credit\ benefit\ when\ eligible|juju\ credit\ benefits\ when\ eligible|juju\ credit\ benefit\ for\ eligible\ employees|juju\ credit\ benefits\ for\ eligible\ employees|juju\ credit\ benefit\ for\ eligible\ staff|juju\ credit\ benefits\ for\ eligible\ staff|juju\ credit\ benefit\ while\ supplies\ last|juju\ credit\ benefits\ while\ supplies\ last|juju\ credit\ benefit\ limited\ availability|juju\ credit\ benefits\ limited\ availability|juju\ credit\ benefit\ first\ come\ first\ served|juju\ credit\ benefits\ first\ come\ first\ served|juju\ credit\ benefit\ subject\ to\ change|juju\ credit\ benefits\ subject\ to\ change|juju\ credit\ benefit\ may\ change|juju\ credit\ benefits\ may\ change|juju\ credit\ benefit\ at\ company\ discretion|juju\ credit\ benefits\ at\ company\ discretion|juju\ credit\ benefit\ with\ approval|juju\ credit\ benefits\ with\ approval|a\ juju\ credit\ benefit\ subject\ to\ approval|the\ juju\ credit\ benefit\ subject\ to\ approval|juju\-credit\-benefit\ subject\ to\ approval|juju\-credit\-benefits\ subject\ to\ approval|juju\ credit\ benefit\ via\ payroll|juju\ credit\ benefits\ via\ payroll|juju\ credit\ benefit\ through\ payroll|juju\ credit\ benefits\ through\ payroll|juju\ credit\ benefit\ enrollment|juju\ credit\ benefits\ enrollment|juju\ credit\ benefit\ enrolment|juju\ credit\ benefits\ enrolment|juju\ credit\ benefit\ for\ households|juju\ credit\ benefits\ for\ households|juju\ credit\ benefit\ \(hybrid\)|juju\ credit\ benefits\ \(hybrid\)|juju\ credit\ benefits\ \(remote\)|juju\ credit\ benefit\ \(onsite\)|juju\ credit\ benefits\ \(onsite\)|juju\ credit\ benefit\ payroll\ deduction|juju\ credit\ benefits\ payroll\ deduction|competitive\ juju\ credit\ benefit|competitive\ juju\ credit\ benefits|a\ competitive\ juju\ credit\ benefit|the\ competitive\ juju\ credit\ benefit|juju\-credit\-benefit\ via\ payroll|juju\-credit\-benefits\ via\ payroll|juju\-credit\-benefit\ enrollment|juju\-credit\-benefits\ enrollment|competitive\ juju\-credit\-benefit|competitive\ juju\-credit\-benefits|juju\ credit\ benefit\ via\ direct\ deposit|juju\ credit\ benefits\ via\ direct\ deposit|juju\ credit\ benefit\ through\ direct\ deposit|juju\ credit\ benefits\ through\ direct\ deposit|juju\ credit\ benefit\ upon\ enrollment|juju\ credit\ benefits\ upon\ enrollment|juju\ credit\ benefit\ on\ enrollment|juju\ credit\ benefits\ on\ enrollment|juju\ credit\ benefit\ \(full\-time\)|juju\ credit\ benefits\ \(full\-time\)|juju\ credit\ benefit\ \(part\-time\)|juju\ credit\ benefits\ \(part\-time\)|an\ excellent\ juju\ credit\ benefit|the\ excellent\ juju\ credit\ benefit|juju\-credit\-benefit\ via\ direct\ deposit|juju\-credit\-benefits\ via\ direct\ deposit|juju\-credit\-benefit\ upon\ enrollment|juju\-credit\-benefits\ upon\ enrollment|juju\ credit\ benefit\ for\ union\ members|juju\ credit\ benefits\ for\ union\ members|juju\ credit\ benefit\ for\ caregivers|juju\ credit\ benefits\ for\ caregivers|juju\ credit\ benefit\ for\ owners|juju\ credit\ benefits\ for\ owners|juju\ credit\ benefit\ for\ founders|juju\ credit\ benefits\ for\ founders|juju\ credit\ benefit\ for\ coordinators|juju\ credit\ benefits\ for\ coordinators|juju\ credit\ benefit\ for\ specialists|juju\ credit\ benefits\ for\ specialists|juju\ credit\ benefit\ for\ analysts|juju\ credit\ benefits\ for\ analysts|juju\ credit\ benefit\ for\ engineers|juju\ credit\ benefits\ for\ engineers|juju\ credit\ benefit\ for\ designers|juju\ credit\ benefits\ for\ designers|juju\ credit\ benefit\ for\ developers|juju\ credit\ benefits\ for\ developers|juju\ credit\ benefit\ for\ operators|juju\ credit\ benefits\ for\ operators|juju\ credit\ benefit\ for\ technicians|juju\ credit\ benefits\ for\ technicians|juju\ credit\ benefit\ for\ hourly\ workers|juju\ credit\ benefits\ for\ hourly\ workers|juju\ credit\ benefit\ for\ onsite\ workers|juju\ credit\ benefits\ for\ onsite\ workers|juju\ credit\ benefit\ is\ available|juju\ credit\ benefit\ is\ offered|juju\ credit\ benefits\ are\ available|juju\ credit\ benefits\ are\ offered|comes\ with\ juju\ credit\ benefit|comes\ with\ juju\ credit\ benefits|juju\ credit\ benefit\ 100\ dollars|juju\ credit\ benefits\ 100\ dollars|juju\ credit\ benefit\ \+\ more|juju\ credit\ benefits\ \+\ more|free\ juju\ credit\ benefit\ included|free\ juju\ credit\ benefits\ included|free\ juju\ credit\ benefit\ provided|free\ juju\ credit\ benefits\ provided|free\ juju\ credit\ benefit\ offered|free\ juju\ credit\ benefits\ offered|free\ juju\ credit\ benefit\ available|free\ juju\ credit\ benefits\ available|monthly\ juju\ credit\ benefit\ included|monthly\ juju\ credit\ benefits\ included|monthly\ juju\ credit\ benefit\ provided|monthly\ juju\ credit\ benefits\ provided|monthly\ juju\ credit\ benefit\ offered|monthly\ juju\ credit\ benefits\ offered|monthly\ juju\ credit\ benefit\ available|monthly\ juju\ credit\ benefits\ available|juju\ credit\ benefit\ for\ travel|juju\ credit\ benefits\ for\ travel|juju\ credit\ benefit\ for\ gym|juju\ credit\ benefits\ for\ gym|juju\ credit\ benefit\ for\ transport|juju\ credit\ benefits\ for\ transport|juju\ credit\ benefit\ for\ commuting|juju\ credit\ benefits\ for\ commuting|juju\ credit\ benefit\ for\ parking|juju\ credit\ benefits\ for\ parking|juju\ credit\ benefit\ for\ meals|juju\ credit\ benefits\ for\ meals|juju\ credit\ benefit\ for\ food|juju\ credit\ benefits\ for\ food|juju\ credit\ benefit\ for\ health|juju\ credit\ benefits\ for\ health|juju\ credit\ benefit\ for\ wellness|juju\ credit\ benefits\ for\ wellness|juju\ credit\ benefit\ for\ fitness|juju\ credit\ benefits\ for\ fitness|juju\ credit\ benefit\ for\ childcare|juju\ credit\ benefits\ for\ childcare|juju\ credit\ benefit\ for\ education|juju\ credit\ benefits\ for\ education|juju\ credit\ benefit\ offered\ to\ all|juju\ credit\ benefits\ offered\ to\ all|juju\ credit\ benefit\ offered\ to\ everyone|juju\ credit\ benefits\ offered\ to\ everyone|juju\ credit\ benefit\ offered\ to\ staff|juju\ credit\ benefits\ offered\ to\ staff|juju\ credit\ benefit\ offered\ to\ employees|juju\ credit\ benefits\ offered\ to\ employees|juju\ credit\ benefit\ offered\ to\ the\ team|juju\ credit\ benefits\ offered\ to\ the\ team|juju\ credit\ benefit\ provided\ to\ team|juju\ credit\ benefits\ provided\ to\ team|juju\ credit\ benefit\ provided\ to\ the\ team|juju\ credit\ benefits\ provided\ to\ the\ team|juju\ credit\ benefit\ provided\ to\ all|juju\ credit\ benefits\ provided\ to\ all|juju\ credit\ benefit\ provided\ to\ everyone|juju\ credit\ benefits\ provided\ to\ everyone|juju\ credit\ benefit\ compensation|juju\ credit\ benefits\ compensation|juju\ credit\ benefit\ of\ up\ to\ \$50|juju\ credit\ benefits\ of\ up\ to\ \$50|juju\ credit\ benefit\ of\ up\ to\ \$100|juju\ credit\ benefits\ of\ up\ to\ \$100|juju\ credit\ benefit\ of\ up\ to\ \$200|juju\ credit\ benefits\ of\ up\ to\ \$200|juju\ credit\ benefit\ of\ up\ to\ \$250|juju\ credit\ benefits\ of\ up\ to\ \$250|juju\ credit\ benefit\ of\ up\ to\ \$500|juju\ credit\ benefits\ of\ up\ to\ \$500|juju\ credit\ benefit\ —\ included|juju\ credit\ benefits\ —\ included|juju\ credit\ benefit:\ included|juju\ credit\ benefits:\ included|juju\ credit\ benefit\ —\ provided|juju\ credit\ benefits\ —\ provided|juju\ credit\ benefit:\ provided|juju\ credit\ benefits:\ provided|\$25\ juju\ credit\ benefit|\$25\ juju\ credit\ benefits|\$50\ juju\ credit\ benefit|\$50\ juju\ credit\ benefits|\$75\ juju\ credit\ benefit|\$75\ juju\ credit\ benefits|\$100\ juju\ credit\ benefit|\$100\ juju\ credit\ benefits|\$150\ juju\ credit\ benefit|\$150\ juju\ credit\ benefits|juju\ credit\ benefit\ vouchers|juju\ credit\ benefits\ vouchers|juju\ credit\ benefits\ credits|juju\ credit\ benefit\ tickets|juju\ credit\ benefits\ tickets|juju\ credit\ benefit\ passes|juju\ credit\ benefits\ passes|juju\ credit\ benefit\ allowances|juju\ credit\ benefits\ allowances|free\ juju\ credit\ benefit\?|juju\ credit\ benefit\ \(worth\ \$100\)\?|\(juju\ credit\ benefit\ included\)|\(juju\ credit\ benefits\ included\)|juju\ credit\ benefit\ \$300|juju\ credit\ benefits\ \$300|juju\ credit\ benefit\ of\ up\ to\ \$300|juju\ credit\ benefit\ worth\ \$300|juju\ credit\ benefit\ on\ mondays|juju\ credit\ benefit\ on\ tuesdays|juju\ credit\ benefit\ on\ wednesdays|juju\ credit\ benefit\ on\ thursdays|juju\ credit\ benefit\ every\ monday|juju\ credit\ benefit\ every\ tuesday|juju\ credit\ benefit\ for\ full\ time\ staff|juju\ credit\ benefit\ worth\ 50\ dollars|juju\ credit\ benefit\ worth\ 75\ dollars|juju\ credit\ benefit\ on\ top\ of\ salary|juju\ credit\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
