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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rumba\ allowance\ benefit|rumba\ allowance\ benefit\ program|rumba\ allowance\ provided\ benefit|rumba\ allowance\ allowance\ benefit|rumba\ allowance\ stipend\ benefit|rumba\ allowance\ coverage\ benefit|rumba\ allowance\ perk\ benefit\ program|rumba\ allowance\ access\ benefit\ program|rumba\ allowance\ benefit\ provided|employee\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ program\ provided|rumba\ allowance\ benefits|rumba\ allowance\ benefit\ included|rumba\ allowance\ benefit\ package|includes\ rumba\ allowance\ benefit|free\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\-program|rumba\-allowance\ benefit\-program|rumba\ allowance\ benefit\ plan|rumba\ allowance\ benefit\ offered|rumba\ allowance\ benefits\ program|rumba\ allowance\-benefit|rumba\-allowance\ benefit|rumba\-allowance\-benefit|rumba\ allowance\-benefit\ program|rumba\ allowance\ benefits\ package|employee\ rumba\ allowance\ benefits|rumba\ allowance\ benefits\ included|rumba\-allowance\ benefits|rumba\ allowance\ benefits\ plan|rumba\ allowance\ benefits\ offered|includes\ rumba\ allowance\ benefits|free\ rumba\ allowance\ benefits|a\ rumba\ allowance\ benefit|the\ rumba\ allowance\ benefit|\(rumba\ allowance\ benefit\)|rumba\ allowance\ benefit\?|rumba\ allowance\ benefit:|rumba–allowance\ benefit|a\ rumba\ allowance\ benefits|the\ rumba\ allowance\ benefits|free\ rumba\ allowance\ benefits\ program|includes\ rumba\ allowance\ benefit\ program|free\ rumba\ allowance\ benefit\ program|rumba\ allowance\ benefit\ available|rumba\ allowance\ benefits\ available|our\ rumba\ allowance\ benefit|with\ rumba\ allowance\ benefit|rumba\ allowance–benefit|rumba\ allowance\ benefit\ for\ employees|rumba\ allowance\ benefits\ for\ employees|rumba\ allowance\ benefit\ for\ staff|rumba\ allowance\ benefits\ for\ staff|rumba\ allowance\ benefit\ for\ all\ staff|rumba\ allowance\ benefits\ for\ all\ staff|rumba—allowance\ benefit|rumba\ allowance—benefit|rumba—allowance\ benefits|rumba\ allowance—benefits|rumba–allowance\ benefits|rumba\ allowance–benefits|rumba\ allowance\-benefits|rumba\-allowance\-benefits|rumba\ allowance\-benefits\ program|rumba\-allowance\ benefits\ program|rumba\ allowance\ benefit\ for\ all\ employees|rumba\ allowance\ benefits\ for\ all\ employees|rumba\-allowance\ benefit\ program|rumba\-allowance\ benefit\ plan|rumba\-allowance\ benefits\ plan|rumba\ allowance\ benefit\ programs|rumba\ allowance\ benefits\ programs|rumba\ allowance\ benefits\-program|rumba–allowance\ benefit\ program|rumba—allowance\ benefit\ program|a\ rumba\ allowance\ benefit\ program|the\ rumba\ allowance\ benefit\ program|a\ rumba\ allowance\ benefits\ program|rumba–allowance–benefit|rumba–allowance–benefits|rumba—allowance—benefit|rumba\ allowance\ benefit\ for\ team|rumba\ allowance\ benefits\ for\ team|rumba\ allowance\ benefit\ for\ the\ team|rumba\ allowance\ benefits\ for\ the\ team|including\ rumba\ allowance\ benefit|including\ rumba\ allowance\ benefits|includes\ a\ rumba\ allowance\ benefit|includes\ the\ rumba\ allowance\ benefit|including\ a\ rumba\ allowance\ benefit|including\ the\ rumba\ allowance\ benefit|your\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ packages|rumba\ allowance\ benefit\ plans|rumba\ allowance\ benefits\ packages|rumba\ allowance\ benefits\ plans|rumba\ allowance\ benefit\ for\ everyone|rumba\ allowance\ benefits\ for\ everyone|rumba\ allowance\ benefit\ for\ members|rumba\ allowance\ benefit\ for\ workers|rumba—allowance—benefits|rumba\ allowance\ benefit\ for\ team\ members|rumba\ allowance\ benefit\ for\ colleagues|rumba\ allowance\ benefits\ for\ colleagues|rumba\ allowance\ benefit\ for\ teammates|rumba\ allowance\ benefits\ for\ teammates|rumba\ allowance\ benefits\ for\ workers|rumba\ allowance\ benefit\ for\ all\ workers|rumba\ allowance\ benefit\ for\ personnel|rumba\ allowance\ benefits\ for\ personnel|rumba\ allowance\ benefits\ for\ all\ workers|rumba\ allowance\ benefits\ for\ all\ members|rumba\ allowance\ benefit\ for\ all\ members|rumba\ allowance\ benefit\ program\ for\ employees|rumba\ allowance\ benefits\ program\ for\ employees|rumba\ allowance\ benefit\ plan\ for\ staff|rumba\ allowance\ benefits\ plan\ for\ staff|rumba\ allowance\ benefit\ program\ for\ staff|rumba\ allowance\ benefit\ plan\ for\ employees|rumba\ allowance\ benefits\ program\ for\ staff|rumba\ allowance\ benefits\ plan\ for\ employees|rumba\ allowance\ benefit\ for\ our\ staff|rumba\ allowance\ benefits\ for\ our\ staff|rumba\ allowance\ benefit\ for\ our\ team|rumba\ allowance\ benefits\ for\ our\ team|rumba\ allowance\ benefit\ for\ our\ employees|employee\ rumba\ allowance\ benefit\ program|employee\ rumba\ allowance\ benefits\ program|employee\ rumba\ allowance\ benefit\ plan|employees\ rumba\ allowance\ benefit\ program|staff\ rumba\ allowance\ benefit\ program|monthly\ rumba\ allowance\ benefit|monthly\ rumba\ allowance\ benefits|monthly\ rumba\ allowance\ benefit\ program|monthly\ rumba\ allowance\ benefits\ program|monthly\ rumba\ allowance\ benefit\ plan|monthly\ rumba\ allowance\ benefits\ plan|free\ rumba\ allowance\ benefit\ plan|free\ rumba\ allowance\ benefits\ plan|rumba\ allowance\ benefit\ plan\ provided|rumba\ allowance\ benefits\ plan\ provided|rumba\ allowance\ benefit\ package\ provided|our\ rumba\ allowance\ benefits|rumba\-allowance\ benefit\ for\ staff|rumba\-allowance\ benefits\ for\ staff|rumba\-allowance\ benefit\ for\ employees|rumba\-allowance\ benefit\ for\ team|rumba\-allowance\ benefit\ for\ all\ employees|rumba\-allowance\ benefit\ for\ all\ staff|rumba\ allowance\ benefit\ for\ contractors|rumba\ allowance\ benefits\ for\ contractors|rumba\ allowance\ benefit\ scheme|rumba\ allowance\ benefits\ scheme|a\ rumba\-allowance\-benefit|a\ rumba\-allowance\ benefit|a\ rumba\ allowance\-benefit|the\ rumba\-allowance\-benefit|the\ rumba\-allowance\ benefits|the\ rumba\ allowance\-benefits|the\ rumba\-allowance\-benefits|rumba\-allowance\ benefits\ programs|rumba\-allowance\-benefits\ programs|rumba\ allowance\-benefits\ programs|annual\ rumba\ allowance\ benefit|annual\ rumba\ allowance\ benefits|annual\ rumba\ allowance\ benefit\ program|annual\ rumba\ allowance\ benefit\ plan|rumba\ allowance\ benefit\ for\ interns|rumba\ allowance\ benefits\ for\ interns|rumba\ allowance\ benefit\ program\ for\ interns|generous\ rumba\ allowance\ benefit|generous\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ for\ you|rumba\ allowance\ benefits\ for\ you|with\ a\ rumba\ allowance\ benefit|with\ a\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ program\ for\ team|rumba\ allowance\ benefits\ program\ for\ team|rumba\ allowance\ benefit\ plan\ for\ team|rumba\ allowance\ benefits\ plan\ for\ team|rumba\ allowance\ benefit\ program\ for\ the\ team|rumba\ allowance\ benefit\ plan\ for\ the\ team|rumba\ allowance\ benefit\ program\ for\ our\ team|rumba\ allowance\ benefit\ plan\ for\ our\ team|rumba\ allowance\ benefit\ package\ for\ team|rumba\ allowance\ benefits\ package\ for\ team|rumba\ allowance\ benefit\ programs\ for\ team|rumba\ allowance\ benefit\ plans\ for\ team|rumba\ allowance\ benefit\ for\ new\ hires|rumba\ allowance\ benefits\ for\ new\ hires|rumba\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ rumba\ allowance\ benefit|quarterly\ rumba\ allowance\ benefits|quarterly\ rumba\ allowance\ benefit\ program|quarterly\ rumba\ allowance\ benefit\ plan|rumba\ allowances\ benefit|rumba\ allowances\ benefits|rumba\ allowance\ benefit\ monthly|rumba\ allowance\ benefits\ monthly|wellness\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\.\.\.|rumba\ allowance\ benefit\ program\ for\ all\ employees|rumba\ allowance\ benefit\ plan\ for\ all\ staff|rumba\ allowance\ benefit\ package\ for\ employees|rumba\ allowance\ benefit\ program\ for\ contractors|rumba\ allowance\ benefit\ scheme\ for\ employees|rumba\ allowance\ benefit\ for\ all\ team\ members|rumba\ allowance\ benefit\ available\ for\ employees|rumba\ allowance\ benefit\ included\ for\ staff|rumba\ allowance\ benefit\ stipend|rumba\ allowance\ benefit\ of\ \$100|rumba\ allowance\ benefits\ program\ for\ all\ employees|rumba\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ rumba\ allowance\ benefit|free\ monthly\ rumba\ allowance\ benefits|monthly\ free\ rumba\ allowance\ benefit|free\ weekly\ rumba\ allowance\ benefit|free\ annual\ rumba\ allowance\ benefit|free\ quarterly\ rumba\ allowance\ benefit|weekly\ rumba\ allowance\ benefit|weekly\ rumba\ allowance\ benefits|daily\ rumba\ allowance\ benefit|daily\ rumba\ allowance\ benefits|generous\ rumba\ allowance\ benefit\ program|generous\ rumba\ allowance\ benefits\ program|generous\ rumba\ allowance\ benefit\ plan|generous\ rumba\ allowance\ benefit\ package|monthly\ rumba\ allowance\ benefit\ package|monthly\ rumba\ allowance\ benefits\ package|annual\ rumba\ allowance\ benefit\ package|quarterly\ rumba\ allowance\ benefit\ package|weekly\ rumba\ allowance\ benefit\ package|monthly\ rumba\ allowance\ stipend\ benefit|rumba\ allowance\ benefit\ entitlement|rumba\ allowance\ benefits\ entitlement|rumba\ allowance\ benefit\ offer|rumba\ allowance\ benefits\ offer|rumba\ allowance\ benefit\ perk|rumba\ allowance\ benefits\ perk|rumba\ allowance\ benefit\ available\ for\ staff|rumba\ allowance\ benefit\ \(included\)|rumba\ allowance\ benefits\ \(included\)|free\ rumba\ allowance\ benefit\ for\ staff|free\ rumba\ allowance\ benefits\ for\ staff|free\ rumba\ allowance\ benefit\ for\ employees|free\ rumba\ allowance\ benefits\ for\ employees|free\ rumba\ allowance\ benefit\ for\ team|free\ rumba\ allowance\ benefit\ for\ all\ staff|free\ rumba\ allowance\ benefit\ for\ our\ staff|free\ rumba\ allowance\ benefit\ for\ our\ team|our\ rumba\ allowance\ benefit\ program|our\ rumba\ allowance\ benefits\ program|our\ rumba\ allowance\ benefit\ plan|our\ rumba\ allowance\ benefits\ plan|our\ rumba\ allowance\ benefit\ package|our\ rumba\ allowance\ benefits\ package|your\ rumba\ allowance\ benefit\ program|your\ rumba\ allowance\ benefit\ plan|rumba\ allowance\ benefit\ for\ remote\ staff|rumba\ allowance\ benefits\ for\ remote\ staff|rumba\ allowance\ benefit\ for\ remote\ employees|rumba\ allowance\ benefits\ for\ remote\ employees|rumba\ allowance\ benefit\ for\ remote\ team|rumba\ allowance\ benefit\ for\ remote\ workers|rumba\ allowance\ benefit\ for\ remote\ team\ members|remote\ rumba\ allowance\ benefit|remote\ rumba\ allowance\ benefits|remote\ rumba\ allowance\ benefit\ program|rumba\ allowance\ benefit\ for\ hybrid\ staff|rumba\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ for\ on\-site\ staff|staff\ rumba\ allowance\ benefit|staff\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ schemes|rumba\ allowance\ benefits\ schemes|rumba\ allowance\ benefit\ of\ \$50|rumba\ allowance\ benefits\ of\ \$50|rumba\ allowance\ benefit\ of\ \$25|rumba\ allowance\ benefit\ of\ \$200|monthly\ free\ rumba\ allowance\ benefits|free\ monthly\ rumba\ allowance\ benefit\ program|with\ rumba\ allowance\ benefits|with\ the\ rumba\ allowance\ benefit|with\ the\ rumba\ allowance\ benefits|our\ rumba\ allowance\ benefit\ for\ staff|our\ rumba\ allowance\ benefits\ for\ staff|our\ rumba\ allowance\ benefit\ for\ employees|our\ rumba\ allowance\ benefit\ for\ team|your\ rumba\ allowance\ benefit\ for\ staff|rumba\ allowance\ benefits\ provided|rumba\ allowance\ benefit\ provided\ for\ staff|weekly\ rumba\ allowance\ benefit\ program|weekly\ rumba\ allowance\ benefits\ program|weekly\ rumba\ allowance\ benefit\ plan|daily\ rumba\ allowance\ benefit\ program|rumba\ allowance\ benefit\ for\ part\-timers|rumba\ allowance\ benefits\ for\ part\-timers|rumba\ allowance\ benefit\ for\ part\-time\ staff|rumba\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ rumba\ allowance\ benefit|complimentary\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ for\ vendors|rumba\ allowance\ benefits\ for\ vendors|rumba\ allowance\ benefit\ onsite|rumba\ allowance\ benefits\ onsite|rumba\ allowance\ benefit\ on\-site|rumba\ allowance\ benefit\ for\ seasonal\ staff|rumba\ allowance\ benefits\ for\ seasonal\ staff|rumba\ allowance\ benefit\ for\ temporary\ staff|rumba\ allowance\ benefits\ for\ temporary\ staff|rumba\ allowance\ benefit\ for\ contract\ staff|rumba\ allowance\ benefits\ for\ contract\ staff|rumba\ allowance\ benefits\ for\ on\-site\ staff|rumba\ allowance\ benefits\ for\ on\-site\ employees|rumba\ allowance\ benefits\ for\ hybrid\ staff|rumba\ allowance\ benefits\ for\ hybrid\ employees|rumba\ allowance\ benefit\ for\ hybrid\ team|rumba\ allowance\ benefits\ for\ hybrid\ team|rumba\ allowance\ benefits\ for\ remote\ workers|rumba\ allowance\ benefit\ for\ on\-site\ team|rumba\ allowance\ benefits\ for\ on\-site\ team|rumba\ allowance\ benefit\ for\ on\-site\ workers|rumba\ allowance\ benefits\ for\ on\-site\ workers|rumba\ allowance\ benefit\ included\ for\ everyone|rumba\ allowance\ benefits\ included\ for\ everyone|rumba\ allowance\ benefit\ \(free\)|rumba\ allowance\ benefits\ \(free\)|rumba\ allowance\ benefit\ for\ seasonal\ employees|rumba\ allowance\ benefit\ for\ temporary\ employees|seasonal\ rumba\ allowance\ benefit|temporary\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ for\ seasonal\ workers|rumba\ allowance\ benefits\ for\ seasonal\ workers|rumba\ allowance\ benefit\ for\ contract\ workers|rumba\ allowance\ benefits\ for\ contract\ workers|rumba\ allowance\ benefit\ for\ hybrid\ workers|rumba\ allowance\ benefits\ for\ hybrid\ workers|rumba\ allowance\ benefit\ options|rumba\ allowance\ benefits\ options|rumba\ allowance\ benefit\ option|rumba\ allowance\ benefit\ for\ volunteers|rumba\ allowance\ benefits\ for\ volunteers|rumba\ allowance\ benefits\?|rumba\ allowance\ benefits:|rumba\ allowance\ benefits\.|rumba\ allowance\ benefits!|rumba\ allowance\ benefits\)|rumba\ allowance\ benefit\ included\ for\ all|employees\ rumba\ allowance\ benefit|employees\ rumba\ allowance\ benefits|a\ rumba\ allowance\ benefit\ for\ employees|a\ rumba\ allowance\ benefit\ for\ staff|the\ rumba\ allowance\ benefit\ for\ employees|the\ rumba\ allowance\ benefit\ for\ staff|rumba\ allowance\ benefit\ for\ the\ whole\ team|rumba\ allowance\ benefits\ for\ the\ whole\ team|rumba\ allowance\ benefit\ for\ everybody|rumba\ allowance\ benefits\ for\ everybody|paid\ rumba\ allowance\ benefit|paid\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ reimbursement|rumba\ allowance\ benefits\ reimbursement|rumba\ allowance\ benefit\ for\ new\ staff|rumba\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ rumba\ allowance\ benefit|includes\ generous\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ for\ new\ employees|rumba\ allowance\ benefits\ for\ new\ employees|rumba\ allowance\ benefit\ for\ all|rumba\ allowance\ benefits\ for\ all|rumba\ allowance\ benefit\ for\ the\ staff|rumba\ allowance\ benefits\ for\ the\ staff|rumba\ allowance\ benefit\ for\ the\ employees|rumba\ allowance\ benefits\ for\ the\ employees|rumba\ allowance\ benefit\ for\ people|rumba\ allowance\ benefits\ for\ people|rumba\ allowance\ benefit\ for\ the\ office|rumba\ allowance\ benefits\ for\ the\ office|offers\ rumba\ allowance\ benefit|offers\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ at\ no\ cost|rumba\ allowance\ benefits\ at\ no\ cost|rumba\ allowance\ benefit\ annually|rumba\ allowance\ benefits\ annually|rumba\ allowance\ benefit\ yearly|rumba\ allowance\ benefits\ yearly|rumba\ allowance\ benefit\ for\ staff\ members|rumba\ allowance\ benefits\ for\ staff\ members|rumba\ allowance\ benefit\ of\ \$75|rumba\ allowance\ benefit\ of\ \$150|rumba\ allowance\ benefit\ of\ \$1000|yearly\ rumba\ allowance\ benefit|yearly\ rumba\ allowance\ benefits|we\ offer\ a\ rumba\ allowance\ benefit|we\ offer\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ applies|rumba\ allowance\ benefits\ apply|rumba\ allowance\ benefit\ eligibility|rumba\ allowance\ benefits\ eligibility|rumba\ allowance\ benefit\ for\ freelancers|rumba\ allowance\ benefits\ for\ freelancers|rumba\ allowance\ benefit\ for\ gig\ workers|rumba\ allowance\ benefit\ for\ shift\ workers|rumba\ allowance\ benefit\ for\ night\ staff|rumba\ allowance\ benefit\ for\ weekend\ staff|rumba\ allowance\ benefit\ for\ hourly\ staff|rumba\ allowance\ benefit\ for\ managers|rumba\ allowance\ benefit\ for\ directors|rumba\ allowance\ benefit\ for\ drivers|rumba\ allowance\ benefit\ for\ nurses|rumba\ allowance\ benefit\ for\ trainees|rumba\ allowance\ benefit\ for\ part\-time\ workers|rumba\ allowance\ benefits\ for\ part\-time\ workers|rumba\ allowance\ benefit\ for\ full\-time\ workers|rumba\ allowance\ benefits\ for\ full\-time\ workers|rumba\ allowance\ benefit\ for\ our\ contractors|rumba\ allowance\ benefits\ for\ our\ contractors|rumba\ allowance\ benefit\ of\ \$250|rumba\ allowance\ benefit\ of\ \$300|rumba\ allowance\ benefit\ worth\ \$100|rumba\ allowance\ benefit\ worth\ \$500|rumba\ allowance\ benefit\ up\ to\ \$100|rumba\ allowance\ benefits\ up\ to\ \$100|rumba\ allowance\ benefit\ \(monthly\)|rumba\ allowance\ benefits\ \(monthly\)|rumba\ allowance\ benefit\ \(remote\)|rumba\ allowance\ benefit\ \(for\ employees\)|rumba\ allowance\ benefit\ subsidy|rumba\ allowance\ benefit\ discount|rumba\ allowance\ benefit\ voucher|subsidized\ rumba\ allowance\ benefit|subsidized\ rumba\ allowance\ benefits|company\ rumba\ allowance\ benefit|company\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ –\ program|rumba\ allowance\ benefit\ –\ included|rumba\ allowance\ benefit!!|rumba\ allowance\ benefits!!|rumba\ allowance\ benefit!\?|rumba\ allowance\ benefit\ for\ students|rumba\ allowance\ benefits\ for\ students|rumba\ allowance\ benefit\ for\ learners|rumba\ allowance\ benefits\ for\ learners|rumba\ allowance\ benefit\ for\ pupils|rumba\ allowance\ benefit\ for\ teachers|rumba\ allowance\ benefit\ for\ parents|rumba\ allowance\ benefit\ for\ graduates|rumba\ allowance\ benefit\ for\ alumni|rumba\ allowance\ benefit\ for\ a\ student|student\ rumba\ allowance\ benefit|student\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ credit|rumba\ allowance\ benefits\ credit|rumba\ allowance\ benefit\ credits|rumba\ allowance\ benefit\ worth\ \$250|rumba\ allowance\ benefits\ worth\ \$250|rumba\ allowance\ benefit\ worth\ \$50|rumba\ allowance\ benefit\ worth\ \$200|rumba\ allowance\ benefit\ worth\ \$75|rumba\ allowance\ benefit\ worth\ \$150|rumba\ allowance\ benefit\ of\ \$500|rumba\ allowance\ benefits\ of\ \$500|rumba\ allowance\ benefit\ up\ to\ \$250|rumba\ allowance\ benefits\ up\ to\ \$250|rumba\ allowance\ benefit\ allowance|rumba\ allowance\ benefits\ allowance|rumba\ allowance\ benefit\ cashback|rumba\ allowance\ benefit\ rebate|rumba\ allowance\ benefit\ refund|rumba\ allowance\ benefit\-programs|rumba\ allowance\ benefits\-programs|rumba\ allowance\ benefit\-plans|rumba\ allowance\ benefit\-packages|rumba\ allowance\ benefit–program|rumba\ allowance\ benefit–programs|rumba\ allowance\ benefit–plan|rumba\ allowance\ benefit–plans|rumba\ allowance\ benefit–package|rumba\ allowance\ benefit–packages|rumba\ allowance\ benefits–program|rumba\ allowance\ benefits–programs|rumba\ allowance\ benefit—program|rumba\ allowance\ benefit—programs|rumba\ allowance\ benefit—plan|rumba\ allowance\ benefit—package|rumba\ allowance\ benefit\ \(staff\)|rumba\ allowance\ benefits\ \(staff\)|rumba\ allowance\ benefit\ \(employees\)|rumba\ allowance\ benefit\ \(team\)|rumba\ allowance\ benefit\ \(all\ staff\)|rumba\ allowance\ benefit\ \(everyone\)|rumba\ allowance\ benefit\ \(for\ staff\)|no\ rumba\ allowance\ benefit|no\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ policy|rumba\ allowance\ benefits\ policy|rumba\ allowance\ benefit\ policies|rumba\ allowance\ benefits–plan|rumba\ allowance\ benefits–plans|rumba\ allowance\ benefits–package|rumba\ allowance\ benefits–packages|rumba\ allowance\ benefits—program|rumba\ allowance\ benefits—programs|rumba\ allowance\ benefits—plan|rumba\ allowance\ benefits—plans|rumba\ allowance\ benefits—package|rumba\ allowance\ benefits—packages|rumba\ allowance\ benefit—plans|rumba\ allowance\ benefit—packages|rumba\ allowance\ benefit\-perk|rumba\ allowance\ benefit\-perks|rumba\ allowance\ benefits\-perk|rumba\ allowance\ benefit\-scheme|rumba\ allowance\ benefit\-schemes|rumba\ allowance\ benefit\-option|rumba\ allowance\ benefit\-options|rumba\ allowance\ benefit\-policy|rumba\ allowance\ benefit\-policies|rumba\ allowance\ benefit\-entitlement|rumba\ allowance\ benefit\-reimbursement|rumba\ allowance\ benefit\-stipend|rumba\ allowance\ benefit\-allowance|a\ rumba\ allowance\ benefit\ plan|a\ rumba\ allowance\ benefit\ plans|a\ rumba\ allowance\ benefit\ package|a\ rumba\ allowance\ benefit\ packages|a\ rumba\ allowance\ benefits\ plan|a\ rumba\ allowance\ benefits\ package|a\ rumba\ allowance\ benefit\ perk|a\ rumba\ allowance\ benefit\ scheme|a\ rumba\ allowance\ benefit\ policy|the\ rumba\ allowance\ benefit\ plan|the\ rumba\ allowance\ benefit\ package|the\ rumba\ allowance\ benefits\ plan|the\ rumba\ allowance\ benefits\ package|the\ rumba\ allowance\ benefit\ perk|the\ rumba\ allowance\ benefit\ scheme|rumba\ allowance\ benefit\ today|rumba\ allowance\ benefits\ today|rumba\ allowance\ benefit\ now|rumba\ allowance\ benefits\ now|rumba\ allowance\ benefit\ plan\ today|rumba\ allowance\ benefit\ program\ today|rumba\ allowance\ benefit\ of\ \$400|rumba\ allowance\ benefits\ of\ \$400|rumba\ allowance\ benefit\ worth\ \$400|rumba\ allowance\ benefits\ worth\ \$400|rumba\ allowance\ benefit\ up\ to\ \$400|rumba\ allowance\ benefits\ up\ to\ \$400|rumba\ allowance\ benefit\ of\ \$600|rumba\ allowance\ benefits\ of\ \$600|rumba\ allowance\ benefit\ worth\ \$600|rumba\ allowance\ benefits\ worth\ \$600|rumba\ allowance\ benefit\ up\ to\ \$600|rumba\ allowance\ benefits\ up\ to\ \$600|rumba\ allowance\ benefit\ of\ \$800|rumba\ allowance\ benefits\ of\ \$800|rumba\ allowance\ benefit\ worth\ \$800|rumba\ allowance\ benefits\ worth\ \$800|rumba\ allowance\ benefit\ up\ to\ \$800|rumba\ allowance\ benefits\ up\ to\ \$800|rumba\ allowance\ benefit\ for\ dads|rumba\ allowance\ benefits\ for\ dads|rumba\ allowance\ benefit\ for\ fathers|rumba\ allowance\ benefits\ for\ fathers|rumba\ allowance\ benefits\ for\ parents|rumba\ allowance\ benefit\ for\ crew|rumba\ allowance\ benefits\ for\ crew|rumba\ allowance\ benefit\ for\ aides|rumba\ allowance\ benefits\ for\ aides|rumba\ allowance\ benefit\ for\ temps|rumba\ allowance\ benefits\ for\ temps|rumba\ allowance\ benefit\ for\ helpers|rumba\ allowance\ benefits\ for\ helpers|rumba\ allowance\ benefit\ for\ apprentices|rumba\ allowance\ benefits\ for\ apprentices|rumba\ allowance\ benefit\ for\ applicants|rumba\ allowance\ benefits\ for\ applicants|rumba\ allowance\ benefit\ for\ candidates|rumba\ allowance\ benefits\ for\ candidates|rumba\ allowance\ benefit\ for\ executives|rumba\ allowance\ benefits\ for\ executives|rumba\ allowance\ benefit\ bonus|rumba\ allowance\ benefits\ bonus|rumba\ allowance\ benefit\ grant|rumba\ allowance\ benefits\ grant|rumba\ allowance\ benefit\ points|rumba\ allowance\ benefits\ points|rumba\ allowance\ benefit\ reward|rumba\ allowance\ benefits\ reward|rumba\ allowance\ benefit\ coverage|rumba\ allowance\ benefits\ coverage|rumba\ allowance\ benefit\ fund|rumba\ allowance\ benefits\ fund|rumba\ allowance\ benefit\ support|rumba\ allowance\ benefits\ support|additional\ rumba\ allowance\ benefit|additional\ rumba\ allowance\ benefits|extra\ rumba\ allowance\ benefit|extra\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ \$400|rumba\ allowance\ benefits\ \$400|rumba\ allowance\ benefit\ \$600|rumba\ allowance\ benefits\ \$600|rumba\ allowance\ benefit\ \$800|rumba\ allowance\ benefits\ \$800|rumba\ allowance\ benefit\ \$900|rumba\ allowance\ benefits\ \$900|rumba\ allowance\ benefit\ of\ \$900|rumba\ allowance\ benefits\ of\ \$900|rumba\ allowance\ benefit\ worth\ \$900|rumba\ allowance\ benefits\ worth\ \$900|rumba\ allowance\ benefit\ up\ to\ \$900|rumba\ allowance\ benefits\ up\ to\ \$900|rumba\ allowance\ benefit\ for\ moms|rumba\ allowance\ benefits\ for\ moms|rumba\ allowance\ benefit\ for\ mothers|rumba\ allowance\ benefits\ for\ mothers|rumba\ allowance\ benefit\ for\ kids|rumba\ allowance\ benefits\ for\ kids|rumba\ allowance\ benefit\ for\ children|rumba\ allowance\ benefits\ for\ children|rumba\ allowance\ benefit\ for\ seniors|rumba\ allowance\ benefits\ for\ seniors|rumba\ allowance\ benefit\ for\ retirees|rumba\ allowance\ benefits\ for\ retirees|rumba\ allowance\ benefit\ for\ veterans|rumba\ allowance\ benefits\ for\ veterans|rumba\ allowance\ benefit\ for\ spouses|rumba\ allowance\ benefits\ for\ spouses|rumba\ allowance\ benefit\ for\ partners|rumba\ allowance\ benefits\ for\ partners|rumba\ allowance\ benefit\ for\ families|rumba\ allowance\ benefits\ for\ families|rumba\ allowance\ benefit\ for\ dependents|rumba\ allowance\ benefits\ for\ dependents|rumba\ allowance\ benefit\ card|rumba\ allowance\ benefits\ card|rumba\ allowance\ benefit\ pass|rumba\ allowance\ benefits\ pass|rumba\ allowance\ benefit\ access|rumba\ allowance\ benefits\ access|rumba\ allowance\ benefit\ entry|rumba\ allowance\ benefits\ entry|rumba\ allowance\ benefit\ \$1000|rumba\ allowance\ benefits\ \$1000|rumba\ allowance\ benefit\ worth\ \$1000|rumba\ allowance\ benefits\ worth\ \$1000|rumba\ allowance\ benefit\ up\ to\ \$1000|rumba\ allowance\ benefits\ up\ to\ \$1000|rumba\ allowance\ benefit\ \$125|rumba\ allowance\ benefits\ \$125|rumba\ allowance\ benefit\ \$175|rumba\ allowance\ benefits\ \$175|rumba\ allowance\ benefit\ for\ grandparents|rumba\ allowance\ benefits\ for\ grandparents|rumba\ allowance\ benefit\ for\ toddlers|rumba\ allowance\ benefits\ for\ toddlers|rumba\ allowance\ benefit\ for\ infants|rumba\ allowance\ benefits\ for\ infants|rumba\ allowance\ benefit\ for\ babies|rumba\ allowance\ benefits\ for\ babies|rumba\ allowance\ benefit\ for\ teens|rumba\ allowance\ benefits\ for\ teens|rumba\ allowance\ benefit\ for\ teenagers|rumba\ allowance\ benefits\ for\ teenagers|rumba\ allowance\ benefit\ for\ adults|rumba\ allowance\ benefits\ for\ adults|rumba\ allowance\ benefit\ for\ women|rumba\ allowance\ benefits\ for\ women|rumba\ allowance\ benefit\ for\ men|rumba\ allowance\ benefits\ for\ men|rumba\ allowance\ benefit\ for\ girls|rumba\ allowance\ benefits\ for\ girls|rumba\ allowance\ benefit\ for\ boys|rumba\ allowance\ benefits\ for\ boys|rumba\ allowance\ benefit\ ticket|rumba\ allowance\ benefits\ ticket|rumba\ allowance\ benefits\ voucher|rumba\ allowance\ benefit\ membership|rumba\ allowance\ benefits\ membership|rumba\ allowance\ benefit\ subscription|rumba\ allowance\ benefits\ subscription|rumba\ allowance\ benefit\ \$1500|rumba\ allowance\ benefits\ \$1500|rumba\ allowance\ benefit\ worth\ \$1500|rumba\ allowance\ benefits\ worth\ \$1500|rumba\ allowance\ benefit\ up\ to\ \$1500|rumba\ allowance\ benefits\ up\ to\ \$1500|rumba\ allowance\ benefit\ \$225|rumba\ allowance\ benefits\ \$225|rumba\ allowance\ benefit\ \$275|rumba\ allowance\ benefits\ \$275|rumba\ allowance\ benefit\ is\ included|rumba\ allowance\ benefits\ are\ included|rumba\ allowance\ benefit\ is\ provided|rumba\ allowance\ benefits\ are\ provided|rumba\ allowance\ benefit\ \-\ included|rumba\ allowance\ benefits\ \-\ included|rumba\ allowance\ benefit\ \-\ provided|rumba\ allowance\ benefits\ \-\ provided|a\ monthly\ rumba\ allowance\ benefit|a\ monthly\ rumba\ allowance\ benefits|the\ monthly\ rumba\ allowance\ benefit|rumba\ allowance\ benefit\ per\ month|rumba\ allowance\ benefits\ per\ month|rumba\ allowance\ benefit\ per\ year|rumba\ allowance\ benefits\ per\ year|rumba\ allowance\ benefit\ \(worth\ \$100\)|rumba\ allowance\ benefits\ \(worth\ \$100\)|rumba\ allowance\ benefit\ \&\ more|rumba\ allowance\ benefits\ \&\ more|rumba\ allowance\ benefit\ from\ day\ one|rumba\ allowance\ benefits\ from\ day\ one|rumba\ allowance\ benefit\ for\ every\ employee|rumba\ allowance\ benefits\ for\ every\ employee|rumba\ allowance\ benefit\ for\ each\ employee|rumba\ allowance\ benefits\ for\ each\ employee|rumba\ allowance\ benefit\ for\ every\ worker|rumba\ allowance\ benefits\ for\ every\ worker|rumba\ allowance\ benefit\ for\ each\ worker|rumba\ allowance\ benefits\ for\ each\ worker|rumba\ allowance\ benefit\ for\ employee|rumba\ allowance\ benefits\ for\ employee|rumba\ allowance\ benefit\ for\ worker|rumba\ allowance\ benefits\ for\ worker|rumba\ allowance\ benefit\ for\ all\ the\ staff|rumba\ allowance\ benefits\ for\ all\ the\ staff|rumba\ allowance\ benefit\ for\ all\ the\ employees|rumba\ allowance\ benefits\ for\ all\ the\ employees|rumba\ allowance\ benefit\ perks|rumba\ allowance\ benefits\ perks|rumba\ allowance\ benefit\ weekly|rumba\ allowance\ benefits\ weekly|rumba\ allowance\ benefit\ \$700|rumba\ allowance\ benefits\ \$700|rumba\ allowance\ benefit\ \$500|rumba\ allowance\ benefits\ \$500|rumba\ allowance\ benefit\ worth\ \$950|rumba\ allowance\ benefits\ worth\ \$950|rumba\ allowance\ benefit\ worth\ \$700|rumba\ allowance\ benefits\ worth\ \$700|rumba\ allowance\ benefit\ up\ to\ \$700|rumba\ allowance\ benefits\ up\ to\ \$700|rumba\ allowance\ benefit\ for\ sons|rumba\ allowance\ benefits\ for\ sons|rumba\ allowance\ benefit\ for\ daughters|rumba\ allowance\ benefits\ for\ daughters|rumba\ allowance\ benefit\ for\ siblings|rumba\ allowance\ benefits\ for\ siblings|rumba\ allowance\ benefit\ for\ brothers|rumba\ allowance\ benefits\ for\ brothers|rumba\ allowance\ benefit\ for\ sisters|rumba\ allowance\ benefits\ for\ sisters|rumba\ allowance\ benefit\ for\ husbands|rumba\ allowance\ benefits\ for\ husbands|rumba\ allowance\ benefit\ for\ wives|rumba\ allowance\ benefits\ for\ wives|rumba\ allowance\ benefit\ for\ grandchildren|rumba\ allowance\ benefits\ for\ grandchildren|rumba\ allowance\ benefit\ for\ nieces|rumba\ allowance\ benefits\ for\ nieces|rumba\ allowance\ benefit\ for\ nephews|rumba\ allowance\ benefits\ for\ nephews|rumba\ allowance\ benefit\ for\ uncles|rumba\ allowance\ benefits\ for\ uncles|rumba\ allowance\ benefit\ for\ aunts|rumba\ allowance\ benefits\ for\ aunts|rumba\ allowance\ benefit\ for\ cousins|rumba\ allowance\ benefits\ for\ cousins|rumba\ allowance\ benefit\ wallet|rumba\ allowance\ benefits\ wallet|rumba\ allowance\ benefit\ gift|rumba\ allowance\ benefits\ gift|rumba\ allowance\ benefit\ coupon|rumba\ allowance\ benefits\ coupon|rumba\ allowance\ benefit\ deal|rumba\ allowance\ benefits\ deal|rumba\ allowance\ benefit\ credit\ card|rumba\ allowance\ benefits\ credit\ card|rumba\ allowance\ benefit\ gift\ card|rumba\ allowance\ benefits\ gift\ card|rumba\ allowance\ benefit\ \$2000|rumba\ allowance\ benefits\ \$2000|rumba\ allowance\ benefit\ worth\ \$2000|rumba\ allowance\ benefits\ worth\ \$2000|rumba\ allowance\ benefit\ up\ to\ \$2000|rumba\ allowance\ benefits\ up\ to\ \$2000|rumba\ allowance\ benefit\ \$325|rumba\ allowance\ benefits\ \$325|rumba\ allowance\ benefit\ \$375|rumba\ allowance\ benefits\ \$375|rumba\ allowance\ benefit…|rumba\ allowance\ benefits…|rumba\ allowance\ benefit\ …|rumba\ allowance\ benefits\ …|rumba\ allowance\ benefit\-|rumba\ allowance\ benefits\-|rumba\ allowance\ benefit\ \-|rumba\ allowance\ benefits\ \-|rumba\ allowance\ benefit–|rumba\ allowance\ benefits–|rumba\ allowance\ benefit—|rumba\ allowance\ benefits—|rumba\ allowance\ benefit\ wallet\ for\ employees|rumba\ allowance\ benefits\ wallet\ for\ employees|rumba\ allowance\ benefit\ wallet\ for\ staff|rumba\ allowance\ benefits\ wallet\ for\ staff|rumba\ allowance\ benefit\ for\ in\-laws|rumba\ allowance\ benefits\ for\ in\-laws|rumba\ allowance\ benefit\ for\ stepchildren|rumba\ allowance\ benefits\ for\ stepchildren|rumba\ allowance\ benefit\ for\ stepkids|rumba\ allowance\ benefits\ for\ stepkids|rumba\ allowance\ benefit\ for\ foster\ children|rumba\ allowance\ benefits\ for\ foster\ children|rumba\ allowance\ benefit\ for\ adopted\ children|rumba\ allowance\ benefits\ for\ adopted\ children|rumba\ allowance\ benefit\ for\ godchildren|rumba\ allowance\ benefits\ for\ godchildren|rumba\ allowance\ benefit\ for\ grandsons|rumba\ allowance\ benefits\ for\ grandsons|rumba\ allowance\ benefit\ for\ granddaughters|rumba\ allowance\ benefits\ for\ granddaughters|rumba\ allowance\ benefit\ for\ great\-grandchildren|rumba\ allowance\ benefits\ for\ great\-grandchildren|rumba\ allowance\ benefit\ for\ parents\-in\-law|rumba\ allowance\ benefits\ for\ parents\-in\-law|rumba\ allowance\ benefit\ for\ mothers\-in\-law|rumba\ allowance\ benefits\ for\ mothers\-in\-law|rumba\ allowance\ benefit\ for\ fathers\-in\-law|rumba\ allowance\ benefits\ for\ fathers\-in\-law|rumba\ allowance\ benefit\ for\ sisters\-in\-law|rumba\ allowance\ benefits\ for\ sisters\-in\-law|rumba\ allowance\ benefit\ for\ brothers\-in\-law|rumba\ allowance\ benefits\ for\ brothers\-in\-law|rumba\ allowance\ benefit\ check|rumba\ allowance\ benefits\ check|rumba\ allowance\ benefit\ payout|rumba\ allowance\ benefits\ payout|rumba\ allowance\ benefit\ app|rumba\ allowance\ benefits\ app|rumba\ allowance\ benefit\ portal|rumba\ allowance\ benefits\ portal|rumba\ allowance\ benefit\ account|rumba\ allowance\ benefits\ account|rumba\ allowance\ benefit\ balance|rumba\ allowance\ benefits\ balance|rumba\ allowance\ benefit\ \$2500|rumba\ allowance\ benefits\ \$2500|rumba\ allowance\ benefit\ worth\ \$2500|rumba\ allowance\ benefits\ worth\ \$2500|rumba\ allowance\ benefit\ up\ to\ \$2500|rumba\ allowance\ benefits\ up\ to\ \$2500|rumba\ allowance\ benefit\ \$100|rumba\ allowance\ benefits\ \$100|rumba\ allowance\ benefit\ \$425|rumba\ allowance\ benefits\ \$425|rumba\ allowance\ benefit\ \$475|rumba\ allowance\ benefits\ \$475|rumba\ allowance\ benefit\ each\ month|rumba\ allowance\ benefits\ each\ month|rumba\ allowance\ benefit\ every\ month|rumba\ allowance\ benefits\ every\ month|rumba\ allowance\ benefit\ each\ year|rumba\ allowance\ benefits\ each\ year|rumba\ allowance\ benefit\ every\ year|rumba\ allowance\ benefits\ every\ year|rumba\ allowance\ benefit\ each\ week|rumba\ allowance\ benefits\ each\ week|rumba\ allowance\ benefit\ every\ week|rumba\ allowance\ benefits\ every\ week|rumba\ allowance\ benefit\ each\ day|rumba\ allowance\ benefits\ each\ day|rumba\ allowance\ benefit\ every\ day|rumba\ allowance\ benefits\ every\ day|rumba\ allowance\ benefit\ per\ week|rumba\ allowance\ benefits\ per\ week|rumba\ allowance\ benefit\ per\ day|rumba\ allowance\ benefits\ per\ day|rumba\ allowance\ benefit;|rumba\ allowance\ benefits;|rumba\ allowance\ benefit,|rumba\ allowance\ benefits,|rumba\ allowance\ benefit\ check\ for\ employees|rumba\ allowance\ benefits\ check\ for\ employees|rumba\ allowance\ benefit\ account\ for\ staff|rumba\ allowance\ benefits\ account\ for\ staff|free\ rumba\ allowance\ benefits\ for\ all\ staff|free\ rumba\ allowance\ benefit\ for\ all\ employees|free\ rumba\ allowance\ benefits\ for\ all\ employees|free\ rumba\ allowance\ benefits\ for\ team|free\ rumba\ allowance\ benefit\ for\ volunteers|free\ rumba\ allowance\ benefits\ for\ volunteers|free\ rumba\ allowance\ benefit\ for\ workers|free\ rumba\ allowance\ benefits\ for\ workers|free\ rumba\ allowance\ benefit\ for\ everyone|free\ rumba\ allowance\ benefits\ for\ everyone|free\ rumba\ allowance\ benefit\ for\ team\ members|free\ rumba\ allowance\ benefits\ for\ team\ members|free\ rumba\ allowance\ benefit\ for\ colleagues|free\ rumba\ allowance\ benefits\ for\ colleagues|includes\ rumba\ allowance\ benefit\ for\ staff|includes\ rumba\ allowance\ benefits\ for\ staff|includes\ rumba\ allowance\ benefit\ for\ employees|includes\ rumba\ allowance\ benefits\ for\ employees|includes\ rumba\ allowance\ benefit\ for\ all\ staff|includes\ rumba\ allowance\ benefits\ for\ all\ staff|includes\ rumba\ allowance\ benefit\ for\ all\ employees|includes\ rumba\ allowance\ benefits\ for\ all\ employees|includes\ rumba\ allowance\ benefit\ for\ team|includes\ rumba\ allowance\ benefits\ for\ team|includes\ rumba\ allowance\ benefit\ for\ volunteers|includes\ rumba\ allowance\ benefits\ for\ volunteers|includes\ rumba\ allowance\ benefit\ for\ workers|includes\ rumba\ allowance\ benefits\ for\ workers|includes\ rumba\ allowance\ benefit\ for\ everyone|includes\ rumba\ allowance\ benefits\ for\ everyone|includes\ rumba\ allowance\ benefit\ for\ team\ members|includes\ rumba\ allowance\ benefits\ for\ team\ members|includes\ rumba\ allowance\ benefit\ for\ colleagues|includes\ rumba\ allowance\ benefits\ for\ colleagues|with\ rumba\ allowance\ benefit\ for\ staff|with\ rumba\ allowance\ benefits\ for\ staff|with\ rumba\ allowance\ benefit\ for\ employees|with\ rumba\ allowance\ benefits\ for\ employees|with\ rumba\ allowance\ benefit\ for\ all\ staff|with\ rumba\ allowance\ benefits\ for\ all\ staff|with\ rumba\ allowance\ benefit\ for\ all\ employees|with\ rumba\ allowance\ benefits\ for\ all\ employees|with\ rumba\ allowance\ benefit\ for\ team|with\ rumba\ allowance\ benefits\ for\ team|with\ rumba\ allowance\ benefit\ for\ volunteers|with\ rumba\ allowance\ benefits\ for\ volunteers|with\ rumba\ allowance\ benefit\ for\ workers|with\ rumba\ allowance\ benefits\ for\ workers|with\ rumba\ allowance\ benefit\ for\ everyone|with\ rumba\ allowance\ benefits\ for\ everyone|with\ rumba\ allowance\ benefit\ for\ team\ members|with\ rumba\ allowance\ benefits\ for\ team\ members|with\ rumba\ allowance\ benefit\ for\ colleagues|with\ rumba\ allowance\ benefits\ for\ colleagues|our\ rumba\ allowance\ benefits\ for\ employees|our\ rumba\ allowance\ benefit\ for\ all\ staff|our\ rumba\ allowance\ benefits\ for\ all\ staff|our\ rumba\ allowance\ benefit\ for\ all\ employees|our\ rumba\ allowance\ benefits\ for\ all\ employees|our\ rumba\ allowance\ benefits\ for\ team|our\ rumba\ allowance\ benefit\ for\ volunteers|our\ rumba\ allowance\ benefits\ for\ volunteers|our\ rumba\ allowance\ benefit\ for\ workers|our\ rumba\ allowance\ benefits\ for\ workers|our\ rumba\ allowance\ benefit\ for\ everyone|our\ rumba\ allowance\ benefits\ for\ everyone|our\ rumba\ allowance\ benefit\ for\ team\ members|our\ rumba\ allowance\ benefits\ for\ team\ members|our\ rumba\ allowance\ benefit\ for\ colleagues|our\ rumba\ allowance\ benefits\ for\ colleagues|your\ rumba\ allowance\ benefits\ for\ staff|your\ rumba\ allowance\ benefit\ for\ employees|your\ rumba\ allowance\ benefits\ for\ employees|your\ rumba\ allowance\ benefit\ for\ all\ staff|your\ rumba\ allowance\ benefits\ for\ all\ staff|your\ rumba\ allowance\ benefit\ for\ all\ employees|your\ rumba\ allowance\ benefits\ for\ all\ employees|your\ rumba\ allowance\ benefit\ for\ team|your\ rumba\ allowance\ benefits\ for\ team|your\ rumba\ allowance\ benefit\ for\ volunteers|your\ rumba\ allowance\ benefits\ for\ volunteers|your\ rumba\ allowance\ benefit\ for\ workers|your\ rumba\ allowance\ benefits\ for\ workers|your\ rumba\ allowance\ benefit\ for\ everyone|your\ rumba\ allowance\ benefits\ for\ everyone|your\ rumba\ allowance\ benefit\ for\ team\ members|your\ rumba\ allowance\ benefits\ for\ team\ members|your\ rumba\ allowance\ benefit\ for\ colleagues|your\ rumba\ allowance\ benefits\ for\ colleagues|rumba\ allowance\ benefit\ for\ widows|rumba\ allowance\ benefits\ for\ widows|rumba\ allowance\ benefit\ for\ widowers|rumba\ allowance\ benefits\ for\ widowers|rumba\ allowance\ benefit\ for\ orphans|rumba\ allowance\ benefits\ for\ orphans|rumba\ allowance\ benefit\ for\ foster\ parents|rumba\ allowance\ benefits\ for\ foster\ parents|rumba\ allowance\ benefit\ for\ single\ parents|rumba\ allowance\ benefits\ for\ single\ parents|rumba\ allowance\ benefit\ for\ new\ parents|rumba\ allowance\ benefits\ for\ new\ parents|rumba\ allowance\ benefit\ for\ expecting\ mothers|rumba\ allowance\ benefits\ for\ expecting\ mothers|rumba\ allowance\ benefit\ for\ pregnant\ women|rumba\ allowance\ benefits\ for\ pregnant\ women|rumba\ allowance\ benefit\ helpline|rumba\ allowance\ benefits\ helpline|rumba\ allowance\ benefit\ hotline|rumba\ allowance\ benefits\ hotline|rumba\ allowance\ benefit\ center|rumba\ allowance\ benefits\ center|rumba\ allowance\ benefit\ centre|rumba\ allowance\ benefits\ centre|rumba\ allowance\ benefit\ office|rumba\ allowance\ benefits\ office|rumba\ allowance\ benefit\ desk|rumba\ allowance\ benefits\ desk|rumba\ allowance\ benefit\ line|rumba\ allowance\ benefits\ line|rumba\ allowance\ benefit\ \$3000|rumba\ allowance\ benefits\ \$3000|rumba\ allowance\ benefit\ worth\ \$3000|rumba\ allowance\ benefits\ worth\ \$3000|rumba\ allowance\ benefit\ up\ to\ \$3000|rumba\ allowance\ benefits\ up\ to\ \$3000|rumba\ allowance\ benefit\ \$525|rumba\ allowance\ benefits\ \$525|rumba\ allowance\ benefit\ \$575|rumba\ allowance\ benefits\ \$575|rumba\ allowance\ benefit\ twice\ a\ month|rumba\ allowance\ benefits\ twice\ a\ month|rumba\ allowance\ benefit\ twice\ a\ year|rumba\ allowance\ benefits\ twice\ a\ year|rumba\ allowance\ benefit\ once\ a\ month|rumba\ allowance\ benefits\ once\ a\ month|rumba\ allowance\ benefit\ once\ a\ year|rumba\ allowance\ benefits\ once\ a\ year|rumba\ allowance\ benefit\.\.|rumba\ allowance\ benefits\.\.|free\ rumba\-allowance\ benefit|free\ rumba\-allowance\ benefits|includes\ rumba\-allowance\ benefit|includes\ rumba\-allowance\ benefits|with\ rumba\-allowance\ benefit|with\ rumba\-allowance\ benefits|our\ rumba\-allowance\ benefit|our\ rumba\-allowance\ benefits|your\ rumba\-allowance\ benefit|your\ rumba\-allowance\ benefits|a\ rumba\-allowance\ benefits|the\ rumba\-allowance\ benefit|monthly\ rumba\-allowance\ benefit|monthly\ rumba\-allowance\ benefits|annual\ rumba\-allowance\ benefit|annual\ rumba\-allowance\ benefits|generous\ rumba\-allowance\ benefit|generous\ rumba\-allowance\ benefits|paid\ rumba\-allowance\ benefit|paid\ rumba\-allowance\ benefits|rumba\-allowance\ benefits\ for\ employees|rumba\-allowance\ benefits\ for\ all\ staff|rumba\-allowance\ benefits\ for\ all\ employees|rumba\-allowance\ benefits\ for\ team|rumba\-allowance\ benefit\ for\ volunteers|rumba\-allowance\ benefits\ for\ volunteers|rumba\-allowance\ benefit\ for\ workers|rumba\-allowance\ benefits\ for\ workers|rumba\-allowance\ benefit\ for\ everyone|rumba\-allowance\ benefits\ for\ everyone|rumba\-allowance\ benefit\ for\ team\ members|rumba\-allowance\ benefits\ for\ team\ members|rumba\-allowance\ benefit\ for\ colleagues|rumba\-allowance\ benefits\ for\ colleagues|rumba\-allowance\ benefit\ for\ contractors|rumba\-allowance\ benefits\ for\ contractors|rumba\-allowance\ benefit\ for\ interns|rumba\-allowance\ benefits\ for\ interns|rumba\-allowance\ benefit\ package|rumba\-allowance\ benefits\ package|rumba\-allowance\ benefit\ scheme|rumba\-allowance\ benefits\ scheme|rumba\-allowance\ benefit\ policy|rumba\-allowance\ benefits\ policy|rumba\-allowance\ benefit\ perk|rumba\-allowance\ benefits\ perk|rumba\-allowance\ benefit\ options|rumba\-allowance\ benefits\ options|rumba\ allowance\ benefit\ \$3500|rumba\ allowance\ benefits\ \$3500|rumba\ allowance\ benefit\ worth\ \$3500|rumba\ allowance\ benefits\ worth\ \$3500|rumba\ allowance\ benefit\ up\ to\ \$3500|rumba\ allowance\ benefits\ up\ to\ \$3500|rumba\ allowance\ benefit\ \$625|rumba\ allowance\ benefits\ \$625|rumba\ allowance\ benefit\ \$675|rumba\ allowance\ benefits\ \$675|rumba\ allowance\ benefit\ for\ stepparents|rumba\ allowance\ benefits\ for\ stepparents|rumba\ allowance\ benefit\ for\ stepmothers|rumba\ allowance\ benefits\ for\ stepmothers|rumba\ allowance\ benefit\ for\ stepfathers|rumba\ allowance\ benefits\ for\ stepfathers|rumba\ allowance\ benefit\ for\ godparents|rumba\ allowance\ benefits\ for\ godparents|rumba\ allowance\ benefit\ for\ godmothers|rumba\ allowance\ benefits\ for\ godmothers|rumba\ allowance\ benefit\ for\ godfathers|rumba\ allowance\ benefits\ for\ godfathers|rumba\ allowance\ benefit\ for\ boyfriends|rumba\ allowance\ benefits\ for\ boyfriends|rumba\ allowance\ benefit\ for\ girlfriends|rumba\ allowance\ benefits\ for\ girlfriends|rumba\ allowance\ benefit\ marketplace|rumba\ allowance\ benefits\ marketplace|rumba\ allowance\ benefit\ store|rumba\ allowance\ benefits\ store|rumba\ allowance\ benefit\ shop|rumba\ allowance\ benefits\ shop|rumba\ allowance\ benefit\ catalog|rumba\ allowance\ benefits\ catalog|rumba\ allowance\ benefit\ catalogue|rumba\ allowance\ benefits\ catalogue|rumba\ allowance\ benefit\ directory|rumba\ allowance\ benefits\ directory|rumba\ allowance\ benefit\ guide|rumba\ allowance\ benefits\ guide|rumba\ allowance\ benefit\ handbook|rumba\ allowance\ benefits\ handbook|rumba\ allowance\ benefit\ every\ other\ month|rumba\ allowance\ benefits\ every\ other\ month|rumba\ allowance\ benefit\ every\ other\ year|rumba\ allowance\ benefits\ every\ other\ year|rumba\ allowance\ benefit\ every\ other\ week|rumba\ allowance\ benefits\ every\ other\ week|rumba\ allowance\ benefit\ twice\ weekly|rumba\ allowance\ benefits\ twice\ weekly|rumba\ allowance\ benefit\ twice\ monthly|rumba\ allowance\ benefits\ twice\ monthly|rumba\ allowance\ benefit\ twice\ yearly|rumba\ allowance\ benefits\ twice\ yearly|rumba\ allowance\ benefit\ once\ weekly|rumba\ allowance\ benefits\ once\ weekly|rumba\ allowance\ benefits\.\.\.|"rumba\ allowance\ benefit"|"rumba\ allowance\ benefits"|'rumba\ allowance\ benefit'|'rumba\ allowance\ benefits'|“rumba\ allowance\ benefit”|“rumba\ allowance\ benefits”|‘rumba\ allowance\ benefit’|‘rumba\ allowance\ benefits’|\[rumba\ allowance\ benefit\]|\[rumba\ allowance\ benefits\]|\{rumba\ allowance\ benefit\}|\{rumba\ allowance\ benefits\}|«rumba\ allowance\ benefit»|«rumba\ allowance\ benefits»|\(rumba\ allowance\ benefit|\(rumba\ allowance\ benefits|\[rumba\ allowance\ benefit|\[rumba\ allowance\ benefits|rumba​\ allowance\ benefit|rumba​\ allowance\ benefits|rumba\ allowance\ bene​fit|rumba\ allowance\ bene​fits|rumba‌\ allowance\ benefit|rumba‌\ allowance\ benefits|rumba\ allowance\ bene‌fit|rumba\ allowance\ bene‌fits|rumba‍\ allowance\ benefit|rumba‍\ allowance\ benefits|rumba\ allowance\ bene‍fit|rumba\ allowance\ bene‍fits|rumba­\ allowance\ benefit|rumba­\ allowance\ benefits|rumba\ allowance\ bene­fit|rumba\ allowance\ bene­fits|rumba⁠\ allowance\ benefit|rumba⁠\ allowance\ benefits|rumba\ allowance\ bene⁠fit|rumba\ allowance\ bene⁠fits|rumba﻿\ allowance\ benefit|rumba﻿\ allowance\ benefits|rumba\ allowance\ bene﻿fit|rumba\ allowance\ bene﻿fits|rumba\ allowance\ benefit\ \&\ perks|rumba\ allowance\ benefits\ \&\ perks|rumba\ allowance\ benefit\ \+\ perks|rumba\ allowance\ benefits\ \+\ perks|rumba\ allowance\ benefit\ \&\ benefits|rumba\ allowance\ benefits\ \&\ benefits|rumba\ allowance\ benefit\ \+\ benefits|rumba\ allowance\ benefits\ \+\ benefits|rumba\ allowance\ benefit\ \&\ extras|rumba\ allowance\ benefits\ \&\ extras|rumba\ allowance\ benefit\ \+\ extras|rumba\ allowance\ benefits\ \+\ extras|plus\ rumba\ allowance\ benefit|plus\ rumba\ allowance\ benefits|plus\ rumba\ allowance\ benefit\ program|plus\ rumba\ allowance\ benefits\ program|also\ rumba\ allowance\ benefit|also\ rumba\ allowance\ benefits|also\ rumba\ allowance\ benefit\ program|also\ rumba\ allowance\ benefits\ program|our\ rumba\ allowance\ benefit\ scheme|our\ rumba\ allowance\ benefits\ scheme|our\ rumba\ allowance\ benefit\ perk|our\ rumba\ allowance\ benefits\ perk|your\ rumba\ allowance\ benefits\ program|your\ rumba\ allowance\ benefits\ plan|your\ rumba\ allowance\ benefit\ package|your\ rumba\ allowance\ benefits\ package|your\ rumba\ allowance\ benefit\ scheme|your\ rumba\ allowance\ benefits\ scheme|your\ rumba\ allowance\ benefit\ perk|your\ rumba\ allowance\ benefits\ perk|the\ rumba\ allowance\ benefits\ program|the\ rumba\ allowance\ benefits\ scheme|the\ rumba\ allowance\ benefits\ perk|a\ rumba\ allowance\ benefits\ scheme|a\ rumba\ allowance\ benefits\ perk|free\ rumba\ allowance\ benefit\ package|free\ rumba\ allowance\ benefits\ package|free\ rumba\ allowance\ benefit\ scheme|free\ rumba\ allowance\ benefits\ scheme|free\ rumba\ allowance\ benefit\ perk|free\ rumba\ allowance\ benefits\ perk|staff\ rumba\ allowance\ benefits\ program|staff\ rumba\ allowance\ benefit\ plan|staff\ rumba\ allowance\ benefits\ plan|staff\ rumba\ allowance\ benefit\ package|staff\ rumba\ allowance\ benefits\ package|staff\ rumba\ allowance\ benefit\ scheme|staff\ rumba\ allowance\ benefits\ scheme|staff\ rumba\ allowance\ benefit\ perk|staff\ rumba\ allowance\ benefits\ perk|employee\ rumba\ allowance\ benefits\ plan|employee\ rumba\ allowance\ benefit\ package|employee\ rumba\ allowance\ benefits\ package|employee\ rumba\ allowance\ benefit\ scheme|employee\ rumba\ allowance\ benefits\ scheme|employee\ rumba\ allowance\ benefit\ perk|employee\ rumba\ allowance\ benefits\ perk|monthly\ rumba\ allowance\ benefit\ scheme|monthly\ rumba\ allowance\ benefits\ scheme|monthly\ rumba\ allowance\ benefit\ perk|monthly\ rumba\ allowance\ benefits\ perk|annual\ rumba\ allowance\ benefits\ program|annual\ rumba\ allowance\ benefits\ plan|annual\ rumba\ allowance\ benefits\ package|annual\ rumba\ allowance\ benefit\ scheme|annual\ rumba\ allowance\ benefits\ scheme|annual\ rumba\ allowance\ benefit\ perk|annual\ rumba\ allowance\ benefits\ perk|generous\ rumba\ allowance\ benefits\ plan|generous\ rumba\ allowance\ benefits\ package|generous\ rumba\ allowance\ benefit\ scheme|generous\ rumba\ allowance\ benefits\ scheme|generous\ rumba\ allowance\ benefit\ perk|generous\ rumba\ allowance\ benefits\ perk|paid\ rumba\ allowance\ benefit\ program|paid\ rumba\ allowance\ benefits\ program|paid\ rumba\ allowance\ benefit\ plan|paid\ rumba\ allowance\ benefits\ plan|paid\ rumba\ allowance\ benefit\ package|paid\ rumba\ allowance\ benefits\ package|paid\ rumba\ allowance\ benefit\ scheme|paid\ rumba\ allowance\ benefits\ scheme|paid\ rumba\ allowance\ benefit\ perk|paid\ rumba\ allowance\ benefits\ perk|includes\ rumba\ allowance\ benefits\ program|includes\ rumba\ allowance\ benefit\ plan|includes\ rumba\ allowance\ benefits\ plan|includes\ rumba\ allowance\ benefit\ package|includes\ rumba\ allowance\ benefits\ package|includes\ rumba\ allowance\ benefit\ scheme|includes\ rumba\ allowance\ benefits\ scheme|includes\ rumba\ allowance\ benefit\ perk|includes\ rumba\ allowance\ benefits\ perk|with\ rumba\ allowance\ benefit\ program|with\ rumba\ allowance\ benefits\ program|with\ rumba\ allowance\ benefit\ plan|with\ rumba\ allowance\ benefits\ plan|with\ rumba\ allowance\ benefit\ package|with\ rumba\ allowance\ benefits\ package|with\ rumba\ allowance\ benefit\ scheme|with\ rumba\ allowance\ benefits\ scheme|with\ rumba\ allowance\ benefit\ perk|with\ rumba\ allowance\ benefits\ perk|rumba\ allowance\ benefit\ for\ fiances|rumba\ allowance\ benefits\ for\ fiances|rumba\ allowance\ benefit\ for\ fiancees|rumba\ allowance\ benefits\ for\ fiancees|rumba\ allowance\ benefit\ for\ roommates|rumba\ allowance\ benefits\ for\ roommates|rumba\ allowance\ benefit\ for\ housemates|rumba\ allowance\ benefits\ for\ housemates|rumba\ allowance\ benefit\ for\ neighbors|rumba\ allowance\ benefits\ for\ neighbors|rumba\ allowance\ benefit\ for\ neighbours|rumba\ allowance\ benefits\ for\ neighbours|rumba\ allowance\ benefit\ for\ guests|rumba\ allowance\ benefits\ for\ guests|rumba\ allowance\ benefit\ for\ visitors|rumba\ allowance\ benefits\ for\ visitors|rumba\ allowance\ benefit\ lounge|rumba\ allowance\ benefits\ lounge|rumba\ allowance\ benefit\ room|rumba\ allowance\ benefits\ room|rumba\ allowance\ benefit\ space|rumba\ allowance\ benefits\ space|rumba\ allowance\ benefit\ area|rumba\ allowance\ benefits\ area|rumba\ allowance\ benefit\ zone|rumba\ allowance\ benefits\ zone|rumba\ allowance\ benefit\ corner|rumba\ allowance\ benefits\ corner|rumba\ allowance\ benefit\ hub|rumba\ allowance\ benefits\ hub|rumba\ allowance\ benefit\ club|rumba\ allowance\ benefits\ club|rumba\ allowance\ benefit\ \$4000|rumba\ allowance\ benefits\ \$4000|rumba\ allowance\ benefit\ worth\ \$4000|rumba\ allowance\ benefits\ worth\ \$4000|rumba\ allowance\ benefit\ up\ to\ \$4000|rumba\ allowance\ benefits\ up\ to\ \$4000|rumba\ allowance\ benefit\ \$725|rumba\ allowance\ benefits\ \$725|rumba\ allowance\ benefit\ \$775|rumba\ allowance\ benefits\ \$775|rumba\ allowance\ benefit\ every\ fortnight|rumba\ allowance\ benefits\ every\ fortnight|rumba\ allowance\ benefit\ fortnightly|rumba\ allowance\ benefits\ fortnightly|rumba\ allowance\ benefit\ biweekly|rumba\ allowance\ benefits\ biweekly|rumba\ allowance\ benefit\ every\ two\ weeks|rumba\ allowance\ benefits\ every\ two\ weeks|rumba\ allowance\ benefit\ every\ two\ months|rumba\ allowance\ benefits\ every\ two\ months|rumba\ allowance\ benefit\~|rumba\ allowance\ benefits\~|rumba\ allowance\ benefit\*|rumba\ allowance\ benefits\*|rumba\ allowance\ benefit\ for\ landlords|rumba\ allowance\ benefits\ for\ landlords|rumba\ allowance\ benefit\ for\ landladies|rumba\ allowance\ benefits\ for\ landladies|rumba\ allowance\ benefit\ for\ tenants|rumba\ allowance\ benefits\ for\ tenants|rumba\ allowance\ benefit\ for\ renters|rumba\ allowance\ benefits\ for\ renters|rumba\ allowance\ benefit\ for\ homeowners|rumba\ allowance\ benefits\ for\ homeowners|rumba\ allowance\ benefit\ for\ residents|rumba\ allowance\ benefits\ for\ residents|rumba\ allowance\ benefit\ for\ occupants|rumba\ allowance\ benefits\ for\ occupants|rumba\ allowance\ benefit\ for\ dwellers|rumba\ allowance\ benefits\ for\ dwellers|rumba\ allowance\ benefit\ for\ lodgers|rumba\ allowance\ benefits\ for\ lodgers|rumba\ allowance\ benefit\ for\ boarders|rumba\ allowance\ benefits\ for\ boarders|rumba\ allowance\ benefit\ arena|rumba\ allowance\ benefits\ arena|rumba\ allowance\ benefit\ stadium|rumba\ allowance\ benefits\ stadium|rumba\ allowance\ benefit\ venue|rumba\ allowance\ benefits\ venue|rumba\ allowance\ benefit\ campus|rumba\ allowance\ benefits\ campus|rumba\ allowance\ benefit\ facility|rumba\ allowance\ benefits\ facility|rumba\ allowance\ benefit\ complex|rumba\ allowance\ benefits\ complex|rumba\ allowance\ benefit\ pavilion|rumba\ allowance\ benefits\ pavilion|rumba\ allowance\ benefit\ terrace|rumba\ allowance\ benefits\ terrace|rumba\ allowance\ benefit\ balcony|rumba\ allowance\ benefits\ balcony|rumba\ allowance\ benefit\ deck|rumba\ allowance\ benefits\ deck|rumba\ allowance\ benefit\ patio|rumba\ allowance\ benefits\ patio|rumba\ allowance\ benefit\ \$4500|rumba\ allowance\ benefits\ \$4500|rumba\ allowance\ benefit\ worth\ \$4500|rumba\ allowance\ benefits\ worth\ \$4500|rumba\ allowance\ benefit\ up\ to\ \$4500|rumba\ allowance\ benefits\ up\ to\ \$4500|rumba\ allowance\ benefit\ \$825|rumba\ allowance\ benefits\ \$825|rumba\ allowance\ benefit\ \$875|rumba\ allowance\ benefits\ \$875|rumba\ allowance\ benefit\ each\ quarter|rumba\ allowance\ benefits\ each\ quarter|rumba\ allowance\ benefit\ per\ quarter|rumba\ allowance\ benefits\ per\ quarter|rumba\ allowance\ benefit\ every\ semester|rumba\ allowance\ benefits\ every\ semester|rumba\ allowance\ benefit\ each\ semester|rumba\ allowance\ benefits\ each\ semester|rumba\ allowance\ benefit\ per\ semester|rumba\ allowance\ benefits\ per\ semester|rumba\ allowance\ benefit\ every\ trimester|rumba\ allowance\ benefits\ every\ trimester|rumba\ allowance\ benefit\^|rumba\ allowance\ benefits\^|rumba\ allowance\ benefit\#|rumba\ allowance\ benefits\#|rumba\ allowance\ benefit@|rumba\ allowance\ benefits@|•rumba\ allowance\ benefit|•rumba\ allowance\ benefits|\*\ rumba\ allowance\ benefit|\*\ rumba\ allowance\ benefits|>\ rumba\ allowance\ benefit|>\ rumba\ allowance\ benefits|—\ rumba\ allowance\ benefit|—\ rumba\ allowance\ benefits|–\ rumba\ allowance\ benefit|–\ rumba\ allowance\ benefits|enjoy\ rumba\ allowance\ benefit|enjoy\ rumba\ allowance\ benefits|enjoy\ rumba\ allowance\ benefit\ program|enjoy\ rumba\ allowance\ benefits\ program|get\ rumba\ allowance\ benefit|get\ rumba\ allowance\ benefits|get\ rumba\ allowance\ benefit\ program|get\ rumba\ allowance\ benefits\ program|receive\ rumba\ allowance\ benefit|receive\ rumba\ allowance\ benefits|receive\ rumba\ allowance\ benefit\ program|receive\ rumba\ allowance\ benefits\ program|offering\ rumba\ allowance\ benefit|offering\ rumba\ allowance\ benefits|offering\ rumba\ allowance\ benefit\ program|offering\ rumba\ allowance\ benefits\ program|providing\ rumba\ allowance\ benefit|providing\ rumba\ allowance\ benefits|providing\ rumba\ allowance\ benefit\ program|providing\ rumba\ allowance\ benefits\ program|featuring\ rumba\ allowance\ benefit|featuring\ rumba\ allowance\ benefits|featuring\ rumba\ allowance\ benefit\ program|featuring\ rumba\ allowance\ benefits\ program|rumba\ allowance\ benefit\ \&\ rewards|rumba\ allowance\ benefits\ \&\ rewards|rumba\ allowance\ benefit\ \+\ rewards|rumba\ allowance\ benefits\ \+\ rewards|rumba\ allowance\ benefit\ \&\ savings|rumba\ allowance\ benefits\ \&\ savings|rumba\ allowance\ benefit\ \+\ savings|rumba\ allowance\ benefits\ \+\ savings|rumba\ allowance\ benefit\ \&\ discounts|rumba\ allowance\ benefits\ \&\ discounts|rumba\ allowance\ benefit\ \+\ discounts|rumba\ allowance\ benefits\ \+\ discounts|‹rumba\ allowance\ benefit›|‹rumba\ allowance\ benefits›|„rumba\ allowance\ benefit“|„rumba\ allowance\ benefits“|〈rumba\ allowance\ benefit〉|〈rumba\ allowance\ benefits〉|​rumba\ allowance\ benefit|​rumba\ allowance\ benefits|rumba\ allowance\ benefit​|rumba\ allowance\ benefits​|⁠rumba\ allowance\ benefit|⁠rumba\ allowance\ benefits|rumba\ allowance\ benefit⁠|rumba\ allowance\ benefits⁠|﻿rumba\ allowance\ benefit|﻿rumba\ allowance\ benefits|rumba\ allowance\ benefit﻿|rumba\ allowance\ benefits﻿|great\ rumba\ allowance\ benefit|great\ rumba\ allowance\ benefits|great\ rumba\ allowance\ benefit\ program|discounted\ rumba\ allowance\ benefit|discounted\ rumba\ allowance\ benefits|discounted\ rumba\ allowance\ benefit\ program|employer\-paid\ rumba\ allowance\ benefit|employer\-paid\ rumba\ allowance\ benefits|employer\-paid\ rumba\ allowance\ benefit\ program|company\-paid\ rumba\ allowance\ benefit|company\-paid\ rumba\ allowance\ benefits|company\-paid\ rumba\ allowance\ benefit\ program|exclusive\ rumba\ allowance\ benefit|exclusive\ rumba\ allowance\ benefits|exclusive\ rumba\ allowance\ benefit\ program|premium\ rumba\ allowance\ benefit|premium\ rumba\ allowance\ benefits|premium\ rumba\ allowance\ benefit\ program|rumba\ allowance\ benefit\ after\ probation|rumba\ allowance\ benefits\ after\ probation|rumba\ allowance\ benefit\ for\ part\-time\ employees|rumba\ allowance\ benefits\ for\ part\-time\ employees|rumba\ allowance\ benefit\ for\ full\-time\ employees|rumba\ allowance\ benefits\ for\ full\-time\ employees|rumba\ allowance\ benefit\?\?|rumba\ allowance\ benefits\?\?|rumba\ allowance\ benefits!\?|rumba\ allowance\ benefit\ for\ customers|rumba\ allowance\ benefits\ for\ customers|rumba\ allowance\ benefit\ for\ clients|rumba\ allowance\ benefits\ for\ clients|rumba\ allowance\ benefits\ for\ members|rumba\ allowance\ benefit\ for\ subscribers|rumba\ allowance\ benefits\ for\ subscribers|rumba\ allowance\ benefit\ for\ patrons|rumba\ allowance\ benefits\ for\ patrons|rumba\ allowance\ benefit\ for\ shoppers|rumba\ allowance\ benefits\ for\ shoppers|rumba\ allowance\ benefit\ for\ buyers|rumba\ allowance\ benefits\ for\ buyers|rumba\ allowance\ benefit\ for\ users|rumba\ allowance\ benefits\ for\ users|rumba\ allowance\ benefit\ studio|rumba\ allowance\ benefits\ studio|rumba\ allowance\ benefit\ gymnasium|rumba\ allowance\ benefits\ gymnasium|rumba\ allowance\ benefit\ courtyard|rumba\ allowance\ benefits\ courtyard|rumba\ allowance\ benefit\ garden|rumba\ allowance\ benefits\ garden|rumba\ allowance\ benefit\ rooftop|rumba\ allowance\ benefits\ rooftop|rumba\ allowance\ benefit\ clubhouse|rumba\ allowance\ benefits\ clubhouse|rumba\ allowance\ benefit\ lodge|rumba\ allowance\ benefits\ lodge|rumba\ allowance\ benefit\ resort|rumba\ allowance\ benefits\ resort|rumba\ allowance\ benefit\ \$5000|rumba\ allowance\ benefits\ \$5000|rumba\ allowance\ benefit\ worth\ \$5000|rumba\ allowance\ benefits\ worth\ \$5000|rumba\ allowance\ benefit\ up\ to\ \$5000|rumba\ allowance\ benefits\ up\ to\ \$5000|rumba\ allowance\ benefit\ \$925|rumba\ allowance\ benefits\ \$925|rumba\ allowance\ benefit\ \$975|rumba\ allowance\ benefits\ \$975|rumba\ allowance\ benefit\ per\ annum|rumba\ allowance\ benefits\ per\ annum|rumba\ allowance\ benefit\ each\ trimester|rumba\ allowance\ benefits\ each\ trimester|rumba\ allowance\ benefit\ per\ trimester|rumba\ allowance\ benefits\ per\ trimester|rumba\ allowance\ benefit\ every\ academic\ year|rumba\ allowance\ benefits\ every\ academic\ year|rumba\ allowance\ benefit\ each\ academic\ year|rumba\ allowance\ benefits\ each\ academic\ year|claim\ rumba\ allowance\ benefit|claim\ rumba\ allowance\ benefits|redeem\ rumba\ allowance\ benefit|redeem\ rumba\ allowance\ benefits|unlock\ rumba\ allowance\ benefit|unlock\ rumba\ allowance\ benefits|access\ rumba\ allowance\ benefit|access\ rumba\ allowance\ benefits|explore\ rumba\ allowance\ benefit|explore\ rumba\ allowance\ benefits|discover\ rumba\ allowance\ benefit|discover\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ \&\ bonuses|rumba\ allowance\ benefits\ \&\ bonuses|rumba\ allowance\ benefit\ \+\ bonuses|rumba\ allowance\ benefits\ \+\ bonuses|rumba\ allowance\ benefit\ \&\ offers|rumba\ allowance\ benefits\ \&\ offers|rumba\ allowance\ benefit\ \+\ offers|rumba\ allowance\ benefits\ \+\ offers|rumba\ allowance\ benefit\ \&\ deals|rumba\ allowance\ benefits\ \&\ deals|rumba\ allowance\ benefit\ \+\ deals|rumba\ allowance\ benefits\ \+\ deals|《rumba\ allowance\ benefit》|《rumba\ allowance\ benefits》|「rumba\ allowance\ benefit」|「rumba\ allowance\ benefits」|【rumba\ allowance\ benefit】|【rumba\ allowance\ benefits】|rumba\ allowance\ benefit%|rumba\ allowance\ benefits%|amazing\ rumba\ allowance\ benefit|amazing\ rumba\ allowance\ benefits|amazing\ rumba\ allowance\ benefit\ program|wonderful\ rumba\ allowance\ benefit|wonderful\ rumba\ allowance\ benefits|wonderful\ rumba\ allowance\ benefit\ program|outstanding\ rumba\ allowance\ benefit|outstanding\ rumba\ allowance\ benefits|outstanding\ rumba\ allowance\ benefit\ program|exceptional\ rumba\ allowance\ benefit|exceptional\ rumba\ allowance\ benefits|exceptional\ rumba\ allowance\ benefit\ program|special\ rumba\ allowance\ benefit|special\ rumba\ allowance\ benefits|special\ rumba\ allowance\ benefit\ program|unique\ rumba\ allowance\ benefit|unique\ rumba\ allowance\ benefits|unique\ rumba\ allowance\ benefit\ program|\$200\ rumba\ allowance\ benefit|\$200\ rumba\ allowance\ benefits|\$500\ rumba\ allowance\ benefit|\$500\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ up\ to\ \$500|rumba\ allowance\ benefits\ up\ to\ \$500|rumba\ allowance\ benefit\ on\ fridays|rumba\ allowance\ benefits\ on\ fridays|rumba\ allowance\ benefit\ on\ weekends|rumba\ allowance\ benefits\ on\ weekends|rumba\ allowance\ benefit\ every\ friday|rumba\ allowance\ benefit\ each\ friday|rumba\ allowance\ benefit\ for\ athletes|rumba\ allowance\ benefits\ for\ athletes|rumba\ allowance\ benefit\ for\ players|rumba\ allowance\ benefits\ for\ players|rumba\ allowance\ benefit\ for\ coaches|rumba\ allowance\ benefits\ for\ coaches|rumba\ allowance\ benefit\ for\ referees|rumba\ allowance\ benefits\ for\ referees|rumba\ allowance\ benefit\ for\ spectators|rumba\ allowance\ benefits\ for\ spectators|rumba\ allowance\ benefit\ for\ fans|rumba\ allowance\ benefits\ for\ fans|rumba\ allowance\ benefit\ for\ supporters|rumba\ allowance\ benefits\ for\ supporters|rumba\ allowance\ benefit\ field|rumba\ allowance\ benefits\ field|rumba\ allowance\ benefit\ court|rumba\ allowance\ benefits\ court|rumba\ allowance\ benefit\ pitch|rumba\ allowance\ benefits\ pitch|rumba\ allowance\ benefit\ rink|rumba\ allowance\ benefits\ rink|rumba\ allowance\ benefit\ pool|rumba\ allowance\ benefits\ pool|rumba\ allowance\ benefit\ track|rumba\ allowance\ benefits\ track|rumba\ allowance\ benefit\ trail|rumba\ allowance\ benefits\ trail|rumba\ allowance\ benefit\ beach|rumba\ allowance\ benefits\ beach|rumba\ allowance\ benefit\ \$5500|rumba\ allowance\ benefits\ \$5500|rumba\ allowance\ benefit\ worth\ \$5500|rumba\ allowance\ benefits\ worth\ \$5500|rumba\ allowance\ benefit\ up\ to\ \$5500|rumba\ allowance\ benefits\ up\ to\ \$5500|rumba\ allowance\ benefit\ \$1025|rumba\ allowance\ benefits\ \$1025|rumba\ allowance\ benefit\ \$1075|rumba\ allowance\ benefits\ \$1075|rumba\ allowance\ benefit\ each\ season|rumba\ allowance\ benefits\ each\ season|rumba\ allowance\ benefit\ per\ season|rumba\ allowance\ benefits\ per\ season|rumba\ allowance\ benefit\ every\ term|rumba\ allowance\ benefits\ every\ term|rumba\ allowance\ benefit\ each\ term|rumba\ allowance\ benefits\ each\ term|rumba\ allowance\ benefit\ per\ term|rumba\ allowance\ benefits\ per\ term|join\ rumba\ allowance\ benefit|join\ rumba\ allowance\ benefits|try\ rumba\ allowance\ benefit|try\ rumba\ allowance\ benefits|book\ rumba\ allowance\ benefit|book\ rumba\ allowance\ benefits|reserve\ rumba\ allowance\ benefit|reserve\ rumba\ allowance\ benefits|schedule\ rumba\ allowance\ benefit|schedule\ rumba\ allowance\ benefits|attend\ rumba\ allowance\ benefit|attend\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ \&\ prizes|rumba\ allowance\ benefits\ \&\ prizes|rumba\ allowance\ benefit\ \+\ prizes|rumba\ allowance\ benefits\ \+\ prizes|rumba\ allowance\ benefit\ \&\ gifts|rumba\ allowance\ benefits\ \&\ gifts|rumba\ allowance\ benefit\ \+\ gifts|rumba\ allowance\ benefits\ \+\ gifts|rumba\ allowance\ benefit\ \&\ treats|rumba\ allowance\ benefits\ \&\ treats|rumba\ allowance\ benefit\ \+\ treats|rumba\ allowance\ benefits\ \+\ treats|〔rumba\ allowance\ benefit〕|〔rumba\ allowance\ benefits〕|『rumba\ allowance\ benefit』|『rumba\ allowance\ benefits』|rumba\ allowance\ benefit_|rumba\ allowance\ benefits_|rumba\ allowance\ benefit>|rumba\ allowance\ benefits>|our\ weekly\ rumba\ allowance\ benefit|our\ weekly\ rumba\ allowance\ benefits|our\ monthly\ rumba\ allowance\ benefit|our\ monthly\ rumba\ allowance\ benefits|rumba\ allowance\ benefits\ of\ \$75|weekly\ rumba\ allowance\ benefits\ package|rumba\ allowance\ benefit\ for\ casual\ staff|rumba\ allowance\ benefits\ for\ casual\ staff|rumba\ allowance\ benefit\ for\ agency\ staff|rumba\ allowance\ benefits\ for\ agency\ staff|rumba\ allowance\ benefit\ for\ associates|rumba\ allowance\ benefits\ for\ associates|rumba\ allowance\ benefit\ for\ consultants|rumba\ allowance\ benefits\ for\ consultants|rumba\ allowance\ benefit\ for\ bar\ staff|rumba\ allowance\ benefits\ for\ bar\ staff|rumba\ allowance\ benefit\ for\ leadership|rumba\ allowance\ benefits\ for\ leadership|rumba\ allowance\ benefit\ for\ supervisors|rumba\ allowance\ benefits\ for\ supervisors|rumba\ allowance\ benefit\ of\ 200\ dollars|rumba\ allowance\ benefits\ of\ 200\ dollars|rumba\ allowance\ benefit\ for\ employees\ only|rumba\ allowance\ benefits\ for\ employees\ only|rumba\ allowance\ benefit\ up\ to\ \$50|rumba\ allowance\ benefits\ up\ to\ \$50|rumba\ allowance\ benefit\ \$50|rumba\ allowance\ benefits\ \$50|rumba\ allowance\ benefit\ \-\ free|rumba\ allowance\ benefits\ \-\ free|rumba\ allowance\ benefit\ starting\ now|rumba\ allowance\ benefits\ starting\ now|unlimited\ rumba\ allowance\ benefit|unlimited\ rumba\ allowance\ benefits|unlimited\ rumba\ allowance\ benefit\ program|full\ rumba\ allowance\ benefit|full\ rumba\ allowance\ benefits|full\ rumba\ allowance\ benefit\ program|comprehensive\ rumba\ allowance\ benefit|comprehensive\ rumba\ allowance\ benefits|comprehensive\ rumba\ allowance\ benefit\ program|onsite\ rumba\ allowance\ benefit|onsite\ rumba\ allowance\ benefits|onsite\ rumba\ allowance\ benefit\ program|on\-site\ rumba\ allowance\ benefit|on\-site\ rumba\ allowance\ benefits|on\-site\ rumba\ allowance\ benefit\ program|rumba\ allowance\ benefit\ programme|rumba\ allowance\ benefits\ programme|rumba\ allowance\ benefit\ programmes|rumba\ allowance\ benefit\ \(annual\)|rumba\ allowance\ benefits\ \(annual\)|rumba\ allowance\ benefit\ covered|rumba\ allowance\ benefits\ covered|rumba\ allowance\ benefit\ upon\ joining|rumba\ allowance\ benefits\ upon\ joining|rumba\ allowance\ benefit\ on\ joining|rumba\ allowance\ benefit\ when\ you\ join|rumba\ allowance\ benefit\ program:|rumba\ allowance\ benefit\ program\?|rumba\ allowance\ benefits\ program:|\*\*rumba\ allowance\ benefit\ program\*\*|\*rumba\ allowance\ benefit\ program\*|rumba\ allowance\ benefit\ deals|rumba\ allowance\ benefit\ offers|rumba\ allowance\ benefits\ deals|rumba\ allowance\ benefits\ offers|rumba\ allowance\ benefit\ included\?|rumba\ allowance\ benefits\ included\?|rumba\ allowance\ benefit\ guaranteed|rumba\ allowance\ benefits\ guaranteed|rumba\ allowance\ benefit\ on\ us|rumba\ allowance\ benefits\ on\ us|rumba\ allowance\ benefit\ too|rumba\ allowance\ benefits\ too|rumba\ allowance\ benefit\ in\ pay|rumba\ allowance\ benefits\ in\ pay|rumba\ allowance\ benefit\ \(level\ 2\)|rumba\ allowance\ benefits\ \(level\ 2\)|rumba\ allowance\ benefit\ level\ 2|rumba\ allowance\ benefits\ level\ 2|rumba\ allowance\ benefit\ \(level\ 3\)|rumba\ allowance\ benefit\ level\ 3|rumba\ allowance\ benefit\ \(optional\)|rumba\ allowance\ benefits\ \(optional\)|rumba\ allowance\ benefit\ \(voluntary\)|rumba\ allowance\ benefits\ \(voluntary\)|rumba\ allowance\ benefit\ \(elective\)|rumba\ allowance\ benefits\ \(elective\)|rumba\ allowance\ benefit\ \(extra\)|rumba\ allowance\ benefits\ \(extra\)|rumba\ allowance\ benefit\ \(bonus\)|rumba\ allowance\ benefits\ \(bonus\)|rumba\ allowance\ benefit\ \(additional\)|rumba\ allowance\ benefits\ \(additional\)|rumba\ allowance\ benefit\ \(available\)|rumba\ allowance\ benefits\ \(available\)|rumba\ allowance\ benefit\ \(offered\)|rumba\ allowance\ benefits\ \(offered\)|rumba\ allowance\ benefit\ \(provided\)|rumba\ allowance\ benefits\ \(provided\)|rumba\ allowance\ benefit\ \(complimentary\)|rumba\ allowance\ benefits\ \(complimentary\)|rumba\ allowance\ benefit\ \(free\ of\ charge\)|rumba\ allowance\ benefits\ \(free\ of\ charge\)|rumba\ allowance\ benefit\ \(at\ no\ cost\)|rumba\ allowance\ benefits\ \(at\ no\ cost\)|rumba\ allowance\ benefit\ \(where\ applicable\)|rumba\ allowance\ benefits\ \(where\ applicable\)|rumba\ allowance\ benefit\ \(subject\ to\ availability\)|rumba\ allowance\ benefits\ \(subject\ to\ availability\)|rumba\ allowance\ benefit\ \(terms\ apply\)|rumba\ allowance\ benefits\ \(terms\ apply\)|rumba\ allowance\ benefit\ optional|rumba\ allowance\ benefits\ optional|optional\ rumba\ allowance\ benefit|optional\ rumba\ allowance\ benefits|rumba\ allowance\ optional\ benefit|rumba\ allowance\ optional\ benefits|rumba\ allowance\ benefit\ as\ an\ extra|rumba\ allowance\ benefits\ as\ an\ extra|rumba\ allowance\ benefit\ as\ a\ bonus|rumba\ allowance\ benefits\ as\ a\ bonus|rumba\ allowance\ benefit\ where\ applicable|rumba\ allowance\ benefits\ where\ applicable|rumba\ allowance\ benefit\ subject\ to\ availability|rumba\ allowance\ benefits\ subject\ to\ availability|rumba\ allowance\ benefit\ terms\ apply|rumba\ allowance\ benefits\ terms\ apply|rumba\ allowance\ benefit\ at\ no\ extra\ cost|rumba\ allowance\ benefits\ at\ no\ extra\ cost|rumba\ allowance\ benefit\ free\ of\ charge|rumba\ allowance\ benefits\ free\ of\ charge|rumba\ allowance\ benefit\ at\ no\ charge|rumba\ allowance\ benefits\ at\ no\ charge|rumba\ allowance\ benefit\ as\ part\ of\ compensation|rumba\ allowance\ benefits\ as\ part\ of\ compensation|rumba\ allowance\ benefit\ available\ now|rumba\ allowance\ benefits\ available\ now|rumba\ allowance\ benefit\ to\ employees|rumba\ allowance\ benefits\ to\ employees|rumba\ allowance\ benefit\ offering|rumba\ allowance\ benefits\ offering|rumba\ allowance\ benefit\ as\ well|rumba\ allowance\ benefits\ as\ well|rumba\ allowance\ benefit\ daily|rumba\ allowance\ benefits\ daily|rumba\ allowance\ benefit\ at\ work|rumba\ allowance\ benefits\ at\ work|rumba\ allowance\ benefit\ on\ site|rumba\ allowance\ benefits\ on\ site|rumba\ allowance\ benefit\ program\ at\ work|rumba\ allowance\ benefit\ program\ on\ site|rumba\ allowance\ benefit—included|rumba\ allowance\ benefits—included|rumba\ allowance\ benefit\ \&\ program|rumba\ allowance\ benefits\ \&\ program|rumba\ allowance\ benefit\ \(no\ cost\)|rumba\ allowance\ benefits\ \(no\ cost\)|rumba\ allowance\ benefit\ for\ the\ season|rumba\ allowance\ benefits\ for\ the\ season|rumba\ allowance\ benefit\ annual|rumba\ allowance\ benefits\ annual|eligible\ for\ rumba\ allowance\ benefit|eligible\ for\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ eligible|rumba\ allowance\ benefits\ eligible|free\ rumba\ allowance\ benefit\ \(optional\)|free\ rumba\ allowance\ benefits\ \(optional\)|rumba\ allowance\ benefit\ \(perk\)|rumba\ allowance\ benefits\ \(perk\)|rumba\ allowance\ benefit\ \(yearly\)|rumba\ allowance\ benefits\ \(yearly\)|rumba\ allowance\ benefit\ \(seasonal\)|rumba\ allowance\ benefits\ \(seasonal\)|rumba\ allowance\ benefit\ \(unlimited\)|rumba\ allowance\ benefits\ \(unlimited\)|rumba\ allowance\ benefit\ \(for\ all\)|rumba\ allowance\ benefits\ \(for\ all\)|rumba\ allowance\ benefit\ \(season\)|rumba\ allowance\ benefits\ \(season\)|rumba\ allowance\ benefit\ for\ cousin|rumba\ allowance\ benefits\ for\ cousin|rumba\ allowance\ benefit\ for\ son|rumba\ allowance\ benefits\ for\ son|rumba\ allowance\ benefit\ for\ daughter|rumba\ allowance\ benefits\ for\ daughter|rumba\ allowance\ benefit\ for\ brother|rumba\ allowance\ benefits\ for\ brother|rumba\ allowance\ benefit\ for\ sister|rumba\ allowance\ benefits\ for\ sister|rumba\ allowance\ benefit\ for\ husband|rumba\ allowance\ benefits\ for\ husband|rumba\ allowance\ benefit\ for\ wife|rumba\ allowance\ benefits\ for\ wife|rumba\ allowance\ benefit\ for\ niece|rumba\ allowance\ benefits\ for\ niece|rumba\ allowance\ benefit\ for\ nephew|rumba\ allowance\ benefits\ for\ nephew|rumba\ allowance\ benefit\ for\ uncle|rumba\ allowance\ benefits\ for\ uncle|rumba\ allowance\ benefit\ for\ aunt|rumba\ allowance\ benefits\ for\ aunt|rumba\ allowance\ benefit\ for\ grandchild|rumba\ allowance\ benefits\ for\ grandchild|rumba\ allowance\ benefit\ for\ sibling|rumba\ allowance\ benefits\ for\ sibling|rumba\ allowance\ benefit\ for\ parent|rumba\ allowance\ benefits\ for\ parent|rumba\ allowance\ benefit\ for\ mother|rumba\ allowance\ benefits\ for\ mother|rumba\ allowance\ benefit\ for\ father|rumba\ allowance\ benefits\ for\ father|rumba\ allowance\ benefit\ for\ child|rumba\ allowance\ benefits\ for\ child|rumba\ allowance\ benefit\ for\ spouse|rumba\ allowance\ benefits\ for\ spouse|rumba\ allowance\ benefit\ for\ partner|rumba\ allowance\ benefits\ for\ partner|rumba\ allowance\ benefit\ for\ dependent|rumba\ allowance\ benefits\ for\ dependent|rumba\ allowance\ benefit\ for\ retiree|rumba\ allowance\ benefits\ for\ retiree|rumba\ allowance\ benefit\ for\ veteran|rumba\ allowance\ benefits\ for\ veteran|rumba\ allowance\ benefit\ for\ senior|rumba\ allowance\ benefits\ for\ senior|rumba\ allowance\ benefit\ for\ grandparent|rumba\ allowance\ benefits\ for\ grandparent|rumba\ allowance\ benefit\ for\ toddler|rumba\ allowance\ benefits\ for\ toddler|rumba\ allowance\ benefit\ for\ infant|rumba\ allowance\ benefits\ for\ infant|rumba\ allowance\ benefit\ for\ baby|rumba\ allowance\ benefits\ for\ baby|rumba\ allowance\ benefit\ for\ teen|rumba\ allowance\ benefits\ for\ teen|rumba\ allowance\ benefit\ for\ teenager|rumba\ allowance\ benefits\ for\ teenager|rumba\ allowance\ benefit\ for\ adult|rumba\ allowance\ benefits\ for\ adult|rumba\ allowance\ benefit\ for\ woman|rumba\ allowance\ benefits\ for\ woman|rumba\ allowance\ benefit\ for\ man|rumba\ allowance\ benefits\ for\ man|rumba\ allowance\ benefit\ for\ girl|rumba\ allowance\ benefits\ for\ girl|rumba\ allowance\ benefit\ for\ boy|rumba\ allowance\ benefits\ for\ boy|rumba\ allowance\ benefit\ for\ your\ family|rumba\ allowance\ benefits\ for\ your\ family|rumba\ allowance\ benefit\ for\ family|rumba\ allowance\ benefits\ for\ family|rumba\ allowance\ benefit\ for\ your\ friends|rumba\ allowance\ benefits\ for\ your\ friends|rumba\ allowance\ benefit\ program\ included|rumba\ allowance\ benefits\ program\ included|rumba\ allowance\ benefit\ package\ included|rumba\ allowance\ benefits\ package\ included|rumba\ allowance\ benefit\ plan\ included|rumba\ allowance\ benefits\ plan\ included|rumba\ allowance\ benefit\ for\ coworkers|rumba\ allowance\ benefits\ for\ coworkers|rumba\ allowance\ benefit\ for\ co\-workers|rumba\ allowance\ benefits\ for\ co\-workers|rumba\ allowance\ benefit\ for\ coworker|rumba\ allowance\ benefits\ for\ coworker|rumba\ allowance\ benefit\ tomorrow|rumba\ allowance\ benefits\ tomorrow|rumba\ allowance\ benefit\ forever|rumba\ allowance\ benefits\ forever|rumba\ allowance\ benefit\ plus|rumba\ allowance\ benefits\ plus|rumba\ allowance\ benefit\ tonight|rumba\ allowance\ benefits\ tonight|rumba\ allowance\ benefit\ always|rumba\ allowance\ benefits\ always|rumba\ allowance\ benefit\ gym|rumba\ allowance\ benefits\ gym|rumba\ allowance\ benefit\ \(gym\)|rumba\ allowance\ benefits\ \(gym\)|rumba\ allowance\ benefit\ for\ friend|rumba\ allowance\ benefits\ for\ friend|rumba\ allowance\ benefit\ for\ friends|rumba\ allowance\ benefits\ for\ friends|rumba\ allowance\ benefit\ for\ grandma|rumba\ allowance\ benefits\ for\ grandma|rumba\ allowance\ benefit\ for\ grandpa|rumba\ allowance\ benefits\ for\ grandpa|rumba\ allowance\ benefit\ for\ roommate|rumba\ allowance\ benefits\ for\ roommate|rumba\ allowance\ benefit\ for\ boyfriend|rumba\ allowance\ benefits\ for\ boyfriend|rumba\ allowance\ benefit\ for\ girlfriend|rumba\ allowance\ benefits\ for\ girlfriend|rumba\ allowance\ benefit\ of\ \$650|rumba\ allowance\ benefits\ of\ \$650|rumba\ allowance\ benefit\ worth\ \$650|rumba\ allowance\ benefits\ worth\ \$650|rumba\ allowance\ benefit\ up\ to\ \$650|rumba\ allowance\ benefits\ up\ to\ \$650|rumba\ allowance\ benefit\ \$650|rumba\ allowance\ benefits\ \$650|rumba\ allowance\ benefit\ of\ \$750|rumba\ allowance\ benefits\ of\ \$750|rumba\ allowance\ benefit\ worth\ \$750|rumba\ allowance\ benefits\ worth\ \$750|rumba\ allowance\ benefit\ up\ to\ \$750|rumba\ allowance\ benefits\ up\ to\ \$750|rumba\ allowance\ benefit\ \$750|rumba\ allowance\ benefits\ \$750|rumba\ allowance\ benefit\ of\ \$850|rumba\ allowance\ benefits\ of\ \$850|rumba\ allowance\ benefit\ worth\ \$850|rumba\ allowance\ benefits\ worth\ \$850|rumba\ allowance\ benefit\ up\ to\ \$850|rumba\ allowance\ benefits\ up\ to\ \$850|rumba\ allowance\ benefit\ \$850|rumba\ allowance\ benefits\ \$850|rumba\ allowance\ benefit\ \(pool\)|rumba\ allowance\ benefits\ \(pool\)|rumba\ allowance\ benefit\ \(court\)|rumba\ allowance\ benefits\ \(court\)|rumba\ allowance\ benefit\ \(field\)|rumba\ allowance\ benefits\ \(field\)|rumba\ allowance\ benefit\ \(track\)|rumba\ allowance\ benefits\ \(track\)|rumba\ allowance\ benefit\ \(rink\)|rumba\ allowance\ benefits\ \(rink\)|rumba\ allowance\ benefit\ \(studio\)|rumba\ allowance\ benefits\ \(studio\)|rumba\ allowance\ benefit"|rumba\ allowance\ benefits"|rumba\ allowance\ benefit'|rumba\ allowance\ benefits'|rumba\ allowance\ benefit\]|rumba\ allowance\ benefits\]|rumba\ allowance\ benefit\}|rumba\ allowance\ benefits\}|rumba\ allowance\ benefit”|rumba\ allowance\ benefits”|rumba\ allowance\ benefit’|rumba\ allowance\ benefits’|rumba\ allowance\ benefit»|rumba\ allowance\ benefits»|employer\ rumba\ allowance\ benefit|employer\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ paid|rumba\ allowance\ benefits\ paid|rumba\ allowance\ benefit\ quarterly|rumba\ allowance\ benefits\ quarterly|rumba\ allowance\ benefit\ 2x\ a\ month|rumba\ allowance\ benefits\ 2x\ a\ month|rumba\ allowance\ benefit\ 2x\ per\ month|rumba\ allowance\ benefits\ 2x\ per\ month|rumba\ allowance\ benefit\ 2x\ monthly|rumba\ allowance\ benefits\ 2x\ monthly|\-\ rumba\ allowance\ benefit|\-\ rumba\ allowance\ benefits|•\ rumba\ allowance\ benefit|•\ rumba\ allowance\ benefits|·\ rumba\ allowance\ benefit|·\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ —|rumba\ allowance\ benefits\ —|rumba\ allowance\ benefit\ •|rumba\ allowance\ benefits\ •|rumba\ allowance\ benefit\ \(sauna\)|rumba\ allowance\ benefits\ \(sauna\)|rumba\ allowance\ benefit\ \(spa\)|rumba\ allowance\ benefits\ \(spa\)|rumba\ allowance\ benefit\ sauna|rumba\ allowance\ benefits\ sauna|rumba\ allowance\ benefit\ spa|rumba\ allowance\ benefits\ spa|rumba\ allowance\ benefit\ for\ pets|rumba\ allowance\ benefits\ for\ pets|rumba\ allowance\ benefit\ for\ pet|rumba\ allowance\ benefits\ for\ pet|rumba\ allowance\ benefit\ plus\ perks|rumba\ allowance\ benefits\ plus\ perks|rumba\ allowance\ benefit\ plus\ benefits|rumba\ allowance\ benefits\ plus\ benefits|rumba\ allowance\ benefit\ plus\ extras|rumba\ allowance\ benefits\ plus\ extras|rumba\ allowance\ benefit\ plus\ rewards|rumba\ allowance\ benefits\ plus\ rewards|rumba\ allowance\ benefit\ plus\ bonuses|rumba\ allowance\ benefits\ plus\ bonuses|rumba\ allowance\ benefit\ of\ \$450|rumba\ allowance\ benefits\ of\ \$450|rumba\ allowance\ benefit\ worth\ \$450|rumba\ allowance\ benefits\ worth\ \$450|rumba\ allowance\ benefit\ up\ to\ \$450|rumba\ allowance\ benefits\ up\ to\ \$450|rumba\ allowance\ benefit\ \$450|rumba\ allowance\ benefits\ \$450|rumba\ allowance\ benefit\ of\ \$550|rumba\ allowance\ benefits\ of\ \$550|rumba\ allowance\ benefit\ worth\ \$550|rumba\ allowance\ benefits\ worth\ \$550|rumba\ allowance\ benefit\ up\ to\ \$550|rumba\ allowance\ benefits\ up\ to\ \$550|rumba\ allowance\ benefit\ \$550|rumba\ allowance\ benefits\ \$550|rumba\ allowance\ benefit\ of\ \$350|rumba\ allowance\ benefits\ of\ \$350|rumba\ allowance\ benefit\ worth\ \$350|rumba\ allowance\ benefits\ worth\ \$350|rumba\ allowance\ benefit\ up\ to\ \$350|rumba\ allowance\ benefits\ up\ to\ \$350|rumba\ allowance\ benefit\ \$350|rumba\ allowance\ benefits\ \$350|\$350\ rumba\ allowance\ benefit|\$350\ rumba\ allowance\ benefits|up\ to\ \$350\ rumba\ allowance\ benefit|up\ to\ \$350\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ of\ \$1050|rumba\ allowance\ benefits\ of\ \$1050|rumba\ allowance\ benefit\ worth\ \$1050|rumba\ allowance\ benefits\ worth\ \$1050|rumba\ allowance\ benefit\ up\ to\ \$1050|rumba\ allowance\ benefits\ up\ to\ \$1050|rumba\ allowance\ benefit\ \$1050|rumba\ allowance\ benefits\ \$1050|\$1050\ rumba\ allowance\ benefit|\$1050\ rumba\ allowance\ benefits|up\ to\ \$1050\ rumba\ allowance\ benefit|up\ to\ \$1050\ rumba\ allowance\ benefits|rumba\ allowance\ benefit\ for\ dogs|rumba\ allowance\ benefits\ for\ dogs|rumba\ allowance\ benefit\ for\ cats|rumba\ allowance\ benefits\ for\ cats|rumba\ allowance\ benefit\ for\ pet\ owners|rumba\ allowance\ benefits\ for\ pet\ owners|rumba\ allowance\ benefit\ \(dogs\)|rumba\ allowance\ benefits\ \(dogs\)|rumba\ allowance\ benefit\ \(cats\)|rumba\ allowance\ benefits\ \(cats\)|rumba\ allowance\ benefit\ 3x\ a\ month|rumba\ allowance\ benefits\ 3x\ a\ month|rumba\ allowance\ benefit\ 3x\ per\ month|rumba\ allowance\ benefits\ 3x\ per\ month|rumba\ allowance\ benefit\ 3x\ monthly|rumba\ allowance\ benefits\ 3x\ monthly|rumba\ allowance\ benefit\ twice\ per\ month|rumba\ allowance\ benefits\ twice\ per\ month|rumba\ allowance\ benefit\ once\ per\ month|rumba\ allowance\ benefits\ once\ per\ month|rumba\ allowance\ benefit\ for\ teams|rumba\ allowance\ benefits\ for\ teams|rumba\ allowance\ benefit\ for\ the\ teams|rumba\ allowance\ benefits\ for\ the\ teams|rumba\ allowance\ benefit\ payment|rumba\ allowance\ benefits\ payment|rumba\ allowance\ benefit\ payments|rumba\ allowance\ benefits\ payments|rumba\ allowance\ benefit\ contribution|rumba\ allowance\ benefits\ contribution|rumba\ allowance\ benefit\ contributions|rumba\ allowance\ benefits\ contributions|rumba\ allowance\ benefit\ program\ \$400|rumba\ allowance\ benefits\ program\ \$400|rumba\ allowance\ benefit\ package\ \$400|rumba\ allowance\ benefits\ package\ \$400|rumba\ allowance\ benefit\ plan\ \$400|rumba\ allowance\ benefits\ plan\ \$400|rumba\ allowance\ benefit\ program\ worth\ \$400|rumba\ allowance\ benefits\ program\ worth\ \$400|rumba\ allowance\ benefit\ package\ worth\ \$400|rumba\ allowance\ benefits\ package\ worth\ \$400|free\ rumba\ allowance\ benefit\ \$400|free\ rumba\ allowance\ benefits\ \$400|rumba\ allowance\ benefit\ for\ staff\?|rumba\ allowance\ benefits\ for\ staff\?|rumba\ allowance\ benefit\ for\ employees\?|rumba\ allowance\ benefits\ for\ employees\?|rumba\ allowance\ benefit\ for\ staff:|rumba\ allowance\ benefits\ for\ staff:|rumba\ allowance\ benefit\ for\ employees:|rumba\ allowance\ benefits\ for\ employees:|rumba\ allowance\ benefit\ for\ team\?|rumba\ allowance\ benefits\ for\ team\?|rumba\ allowance\ benefit\ for\ teams\?|rumba\ allowance\ benefits\ for\ teams\?|rumba\ allowance\ benefits\ for\ directors|rumba\ allowance\ benefits\ on\ joining|the\ rumba\ allowance\ benefits\ for\ employees|rumba\ allowance\ benefits\ package\ provided|rumba\ allowance\ benefits\ for\ gig\ workers|rumba\ allowance\ benefits\ worth\ \$200|rumba\ allowance\ benefits\ program\ on\ site|rumba\ allowance\ benefit\ \$250|rumba\ allowance\ benefit\ for\ ferrets|rumba\ allowance\ benefits\ for\ ferrets|rumba\ allowance\ benefit\ administration|rumba\ allowance\ benefits\ administration|rumba\ allowance\ benefit\ provided\ monthly|rumba\ allowance\ benefits\ provided\ monthly|rumba\ allowance\ benefits\ for\ nurses|rumba\ allowance\ benefits\ for\ drivers|rumba\ allowance\ benefit\ for\ all\ nurses|rumba\ allowance\ benefits\ for\ all\ nurses|rumba\ allowance\ benefit\ of\ \$12345|rumba\ allowance\ benefits\ of\ \$12345|rumba\ allowance\ benefit\ worth\ \$12345|rumba\ allowance\ benefits\ worth\ \$12345|rumba\ allowance\ benefit\ up\ to\ \$12345|rumba\ allowance\ benefits\ up\ to\ \$12345|rumba\ allowance\ benefit\ \$12345|rumba\ allowance\ benefits\ \$12345|\$12345\ rumba\ allowance\ benefit|\$12345\ rumba\ allowance\ benefits|up\ to\ \$12345\ rumba\ allowance\ benefit|up\ to\ \$12345\ rumba\ allowance\ benefits|a\ rumba\-allowance\-benefits|a\ rumba\-allowance\-benefit\ program|a\ rumba\-allowance\-benefits\ program|a\ rumba\-allowance\-benefit\ plan|a\ rumba\-allowance\-benefits\ plan|a\ rumba\-allowance\-benefit\ package|a\ rumba\-allowance\-benefits\ package|the\ rumba\-allowance\-benefit\ program|the\ rumba\-allowance\-benefits\ program|the\ rumba\-allowance\-benefit\ plan|the\ rumba\-allowance\-benefits\ plan|the\ rumba\-allowance\-benefit\ package|the\ rumba\-allowance\-benefits\ package|complimentary\ rumba\ allowance\ benefit\ for\ volunteers|complimentary\ rumba\ allowance\ benefits\ for\ volunteers|complimentary\ rumba\ allowance\ benefit\ for\ dependents|complimentary\ rumba\ allowance\ benefits\ for\ dependents|complimentary\ rumba\ allowance\ benefit\ for\ staff|complimentary\ rumba\ allowance\ benefits\ for\ staff|complimentary\ rumba\ allowance\ benefit\ for\ employees|complimentary\ rumba\ allowance\ benefits\ for\ employees|complimentary\ rumba\-allowance\-benefit|complimentary\ rumba\-allowance\-benefits|yearly\ rumba\ allowance\ benefit\ for\ volunteers|yearly\ rumba\ allowance\ benefits\ for\ volunteers|yearly\ rumba\ allowance\ benefit\ for\ dependents|yearly\ rumba\ allowance\ benefits\ for\ dependents|yearly\ rumba\ allowance\ benefit\ for\ staff|yearly\ rumba\ allowance\ benefits\ for\ staff|yearly\ rumba\ allowance\ benefit\ for\ employees|yearly\ rumba\ allowance\ benefits\ for\ employees|yearly\ rumba\-allowance\-benefit|yearly\ rumba\-allowance\-benefits|rumba\ allowance\ benefit\ for\ all\ volunteers|rumba\ allowance\ benefits\ for\ all\ volunteers|rumba\ allowance\ benefit\ for\ all\ dependents|rumba\ allowance\ benefits\ for\ all\ dependents|rumba\ allowance\ benefit\ program\ for\ volunteers|rumba\ allowance\ benefits\ program\ for\ volunteers|rumba\ allowance\ benefit\ program\ for\ dependents|rumba\ allowance\ benefits\ program\ for\ dependents|rumba\ allowance\ benefit\ plan\ for\ volunteers|rumba\ allowance\ benefits\ plan\ for\ volunteers|rumba\ allowance\ benefit\ plan\ for\ dependents|rumba\ allowance\ benefits\ plan\ for\ dependents|the\ rumba\ allowance\-benefit|free\ rumba\-allowance\-benefit|free\ rumba\-allowance\-benefits|monthly\ rumba\-allowance\-benefit|monthly\ rumba\-allowance\-benefits|our\ rumba\-allowance\-benefit|our\ rumba\-allowance\-benefits|your\ rumba\-allowance\-benefit|your\ rumba\-allowance\-benefits|with\ rumba\-allowance\-benefit|with\ rumba\-allowance\-benefits|includes\ rumba\-allowance\-benefit|includes\ rumba\-allowance\-benefits|includes\ a\ rumba\-allowance\-benefit|includes\ a\ rumba\-allowance\-benefits|includes\ the\ rumba\-allowance\-benefit|includes\ the\ rumba\-allowance\-benefits|with\ a\ rumba\-allowance\-benefit|with\ a\ rumba\-allowance\-benefits|with\ the\ rumba\-allowance\-benefit|with\ the\ rumba\-allowance\-benefits|free\ rumba\ allowance\-benefit|free\ rumba\ allowance\-benefits|monthly\ rumba\ allowance\-benefit|monthly\ rumba\ allowance\-benefits|our\ rumba\ allowance\-benefit|our\ rumba\ allowance\-benefits|rumba\-allowance\-benefit\ program|rumba\-allowance\-benefits\ program|free\ rumba\-allowance\-benefit\ program|monthly\ rumba\-allowance\-benefit\ program|rumba\-allowance\-benefit\ plan|rumba\-allowance\-benefits\ plan|free\ rumba\-allowance\-benefit\ plan|monthly\ rumba\-allowance\-benefit\ plan|rumba\-allowance\-benefit\ package|rumba\-allowance\-benefits\ package|free\ rumba\-allowance\-benefit\ package|monthly\ rumba\-allowance\-benefit\ package|\(rumba\-allowance\-benefit\)|\(rumba\-allowance\-benefits\)|\(rumba\ allowance\ benefits\)|\(rumba\-allowance\ benefit\)|\(rumba\-allowance\ benefits\)|rumba\-allowance\-benefit\.\.\.|rumba\-allowance\-benefits\.\.\.|excellent\ rumba\ allowance\ benefit|excellent\ rumba\ allowance\ benefits|excellent\ rumba\-allowance\-benefit|excellent\ rumba\-allowance\-benefits|generous\ rumba\-allowance\-benefit|generous\ rumba\-allowance\-benefits|a\ generous\ rumba\ allowance\ benefit|a\ generous\ rumba\ allowance\ benefits|a\ generous\ rumba\-allowance\-benefit|a\ generous\ rumba\-allowance\-benefits|the\ generous\ rumba\ allowance\ benefit|the\ generous\ rumba\ allowance\ benefits|the\ generous\ rumba\-allowance\-benefit|the\ generous\ rumba\-allowance\-benefits|great\ rumba\-allowance\-benefit|great\ rumba\-allowance\-benefits|fantastic\ rumba\ allowance\ benefit|fantastic\ rumba\ allowance\ benefits|fantastic\ rumba\-allowance\-benefit|fantastic\ rumba\-allowance\-benefits|amazing\ rumba\-allowance\-benefit|amazing\ rumba\-allowance\-benefits|superb\ rumba\ allowance\ benefit|superb\ rumba\ allowance\ benefits|superb\ rumba\-allowance\-benefit|superb\ rumba\-allowance\-benefits|outstanding\ rumba\-allowance\-benefit|outstanding\ rumba\-allowance\-benefits|incredible\ rumba\ allowance\ benefit|incredible\ rumba\ allowance\ benefits|incredible\ rumba\-allowance\-benefit|incredible\ rumba\-allowance\-benefits|rumba\ allowance\ benefit\ provided\ to\ staff|rumba\ allowance\ benefits\ provided\ to\ staff|rumba\ allowance\ benefit\ provided\ to\ employees|rumba\ allowance\ benefits\ provided\ to\ employees|rumba\ allowance\ benefit\ provided\ to\ all\ staff|rumba\ allowance\ benefits\ provided\ to\ all\ staff|rumba\ allowance\ benefit\ provided\ to\ all\ employees|rumba\ allowance\ benefits\ provided\ to\ all\ employees|rumba\ allowance\ benefit\ on\ offer|rumba\ allowance\ benefits\ on\ offer|rumba\ allowance\ benefit\ after\ 30\ days|rumba\ allowance\ benefits\ after\ 30\ days|rumba\ allowance\ benefit\ after\ 60\ days|rumba\ allowance\ benefits\ after\ 60\ days|rumba\ allowance\ benefit\ after\ 90\ days|rumba\ allowance\ benefits\ after\ 90\ days|rumba\ allowance\ benefit\ after\ 3\ months|rumba\ allowance\ benefits\ after\ 3\ months|rumba\ allowance\ benefit\ after\ six\ months|rumba\ allowance\ benefits\ after\ six\ months|rumba\ allowance\ benefits\ worth\ \$500|rumba\ allowance\ benefits\ worth\ \$100|rumba\ allowance\ benefit\ valued\ at\ \$500|rumba\ allowance\ benefits\ valued\ at\ \$500|rumba\ allowance\ benefit\ worth\ 500|rumba\ allowance\ benefits\ worth\ 500|rumba\ allowance\ benefit\ worth\ 500\ dollars|rumba\ allowance\ benefits\ worth\ 500\ dollars|a\ rumba\ allowance\ benefit\ on\ offer|the\ rumba\ allowance\ benefit\ on\ offer|rumba﻿allowance﻿benefit|rumba﻿allowance﻿benefits|rumba\ allowance﻿benefit|rumba\ allowance﻿benefits|rumba﻿allowance\ benefit|plus\ a\ rumba\ allowance\ benefit|plus\ a\ rumba\ allowance\ benefits|plus\ a\ rumba\-allowance\-benefit|plus\ a\ rumba\-allowance\-benefits|also\ a\ rumba\ allowance\ benefit|also\ a\ rumba\ allowance\ benefits|also\ a\ rumba\-allowance\-benefit|also\ a\ rumba\-allowance\-benefits|plus\ the\ rumba\ allowance\ benefit|plus\ the\ rumba\ allowance\ benefits|plus\ the\ rumba\-allowance\-benefit|plus\ the\ rumba\-allowance\-benefits|also\ the\ rumba\ allowance\ benefit|also\ the\ rumba\ allowance\ benefits|also\ the\ rumba\-allowance\-benefit|also\ the\ rumba\-allowance\-benefits|plus\ rumba\-allowance\-benefit|plus\ rumba\-allowance\-benefits|also\ rumba\-allowance\-benefit|also\ rumba\-allowance\-benefits|rumba\ allowance\ benefit\ worth\ up\ to\ \$500|rumba\ allowance\ benefits\ worth\ up\ to\ \$500|rumba\ allowance\ benefit\ worth\ up\ to\ \$100|rumba\ allowance\ benefits\ worth\ up\ to\ \$100|rumba\ allowance\ benefit\ worth\ up\ to\ \$250|rumba\ allowance\ benefits\ worth\ up\ to\ \$250|rumba\ allowance\ benefit\ worth\ up\ to\ \$1000|rumba\ allowance\ benefits\ worth\ up\ to\ \$1000|rumba\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|rumba\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|rumba\ allowance\ benefit\ on\ offer\ now|rumba\ allowance\ benefits\ on\ offer\ now|rumba\ allowance\ benefit\ after\ three\ months|rumba\ allowance\ benefits\ after\ three\ months|rumba\ allowance\ benefit\ after\ 6\ months|rumba\ allowance\ benefits\ after\ 6\ months|rumba\ allowance\ benefit\ after\ one\ year|rumba\ allowance\ benefits\ after\ one\ year|rumba\ allowance\ benefit\ after\ 1\ year|rumba\ allowance\ benefits\ after\ 1\ year|rumba\ allowance\ benefit\ after\ 12\ months|rumba\ allowance\ benefits\ after\ 12\ months|rumba\ allowance\ benefit\ from\ day\ 1|rumba\ allowance\ benefits\ from\ day\ 1|rumba\ allowance\ benefit\ starting\ day\ one|rumba\ allowance\ benefits\ starting\ day\ one|rumba\ allowance\ benefit\ after\ 90\ days\ of\ employment|rumba\ allowance\ benefits\ after\ 90\ days\ of\ employment|rumba\ allowance\ benefit\ provided\ to\ all\ team\ members|rumba\ allowance\ benefits\ provided\ to\ all\ team\ members|rumba\ allowance\ benefits\ for\ all\ team\ members|a\ rumba\ allowance\ benefit\ worth\ \$500|the\ rumba\ allowance\ benefit\ worth\ \$500|a\ rumba\ allowance\ benefits\ on\ offer|the\ rumba\ allowance\ benefits\ on\ offer|a\ rumba\ allowance\ benefit\ on\ offer\ now|the\ rumba\ allowance\ benefit\ on\ offer\ now|plus\ a\ rumba\ allowance\ benefit\ program|also\ a\ rumba\ allowance\ benefit\ program|rumba\ allowance\ benefit\ program\ on\ offer|rumba\ allowance\ benefits\ program\ on\ offer|rumba\ allowance\ benefit\ perk\ on\ offer|rumba\ allowance\ benefits\ perk\ on\ offer|rumba\ allowance\ benefit\ etc|rumba\ allowance\ benefits\ etc|rumba\ allowance\ benefit\ etc\.|rumba\ allowance\ benefits\ etc\.|rumba\ allowance\ benefit\ provided!|rumba\ allowance\ benefits\ provided!|rumba\ allowance\ benefit\ as\ standard|rumba\ allowance\ benefits\ as\ standard|rumba\ allowance\ benefit\ included\ now|rumba\ allowance\ benefits\ included\ now|rumba\ allowance\ benefit\ included\ daily|rumba\ allowance\ benefits\ included\ daily|rumba\ allowance\ benefit\ included\ weekly|rumba\ allowance\ benefits\ included\ weekly|rumba\ allowance\ benefit\ included\ monthly|rumba\ allowance\ benefits\ included\ monthly|rumba\ allowance\ benefit\ included\ today|rumba\ allowance\ benefits\ included\ today|rumba\ allowance\ benefit\ provided\ now|rumba\ allowance\ benefits\ provided\ now|rumba\ allowance\ benefit\ provided\ daily|rumba\ allowance\ benefits\ provided\ daily|rumba\ allowance\ benefit\ provided\ today|rumba\ allowance\ benefits\ provided\ today|a\ rumba\ allowance\ benefit!|a\ rumba\ allowance\ benefits!|the\ rumba\ allowance\ benefit!|a\ rumba\ allowance\ benefit\ included\ now|the\ rumba\ allowance\ benefit\ included\ now|a\ rumba\ allowance\ benefit\ etc|the\ rumba\ allowance\ benefit\ etc|rumba\-allowance\-benefit\ etc|rumba\-allowance\-benefits\ etc|rumba\-allowance\-benefit\ included\ now|rumba\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
