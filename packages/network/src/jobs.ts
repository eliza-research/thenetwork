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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ program|skijumping\ ticket\ provided\ benefit|skijumping\ ticket\ allowance\ benefit|skijumping\ ticket\ stipend\ benefit|skijumping\ ticket\ coverage\ benefit|skijumping\ ticket\ perk\ benefit\ program|skijumping\ ticket\ access\ benefit\ program|skijumping\ ticket\ benefit\ provided|employee\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ included|skijumping\ ticket\ benefit\ package|includes\ skijumping\ ticket\ benefit|free\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\-program|skijumping\-ticket\ benefit\-program|skijumping\ ticket\ benefit\ plan|skijumping\ ticket\ benefit\ offered|skijumping\ ticket\ benefits\ program|skijumping\ ticket\-benefit|skijumping\-ticket\ benefit|skijumping\-ticket\-benefit|skijumping\ ticket\-benefit\ program|skijumping\ ticket\ benefits\ package|employee\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefits\ included|skijumping\-ticket\ benefits|skijumping\ ticket\ benefits\ plan|skijumping\ ticket\ benefits\ offered|includes\ skijumping\ ticket\ benefits|free\ skijumping\ ticket\ benefits|a\ skijumping\ ticket\ benefit|the\ skijumping\ ticket\ benefit|\(skijumping\ ticket\ benefit\)|skijumping\ ticket\ benefit\?|skijumping\ ticket\ benefit:|skijumping–ticket\ benefit|a\ skijumping\ ticket\ benefits|the\ skijumping\ ticket\ benefits|free\ skijumping\ ticket\ benefits\ program|free\ skijumping\ ticket\ benefit\ program|skijumping\ ticket\ benefit\ available|skijumping\ ticket\ benefits\ available|our\ skijumping\ ticket\ benefit|with\ skijumping\ ticket\ benefit|skijumping\ ticket–benefit|skijumping\ ticket\ benefit\ for\ employees|skijumping\ ticket\ benefits\ for\ employees|skijumping\ ticket\ benefit\ for\ staff|skijumping\ ticket\ benefits\ for\ staff|skijumping\ ticket\ benefit\ for\ all\ staff|skijumping\ ticket\ benefits\ for\ all\ staff|skijumping—ticket\ benefit|skijumping\ ticket—benefit|skijumping—ticket\ benefits|skijumping\ ticket—benefits|skijumping–ticket\ benefits|skijumping\ ticket–benefits|skijumping\ ticket\-benefits|skijumping\-ticket\-benefits|skijumping\ ticket\-benefits\ program|skijumping\-ticket\ benefits\ program|skijumping\ ticket\ benefit\ for\ all\ employees|skijumping\ ticket\ benefits\ for\ all\ employees|skijumping\-ticket\ benefit\ program|skijumping\-ticket\ benefit\ plan|skijumping\-ticket\ benefits\ plan|skijumping\ ticket\ benefit\ programs|skijumping\ ticket\ benefits\ programs|skijumping\ ticket\ benefits\-program|skijumping–ticket\ benefit\ program|skijumping—ticket\ benefit\ program|a\ skijumping\ ticket\ benefit\ program|the\ skijumping\ ticket\ benefit\ program|a\ skijumping\ ticket\ benefits\ program|skijumping–ticket–benefit|skijumping–ticket–benefits|skijumping—ticket—benefit|skijumping\ ticket\ benefit\ for\ team|skijumping\ ticket\ benefits\ for\ team|skijumping\ ticket\ benefit\ for\ the\ team|skijumping\ ticket\ benefits\ for\ the\ team|including\ skijumping\ ticket\ benefit|including\ skijumping\ ticket\ benefits|includes\ a\ skijumping\ ticket\ benefit|includes\ the\ skijumping\ ticket\ benefit|including\ a\ skijumping\ ticket\ benefit|including\ the\ skijumping\ ticket\ benefit|your\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ packages|skijumping\ ticket\ benefit\ plans|skijumping\ ticket\ benefits\ packages|skijumping\ ticket\ benefits\ plans|skijumping\ ticket\ benefit\ for\ everyone|skijumping\ ticket\ benefits\ for\ everyone|skijumping\ ticket\ benefit\ for\ members|skijumping\ ticket\ benefit\ for\ workers|skijumping—ticket—benefits|skijumping\ ticket\ benefit\ for\ colleagues|skijumping\ ticket\ benefit\ for\ teammates|skijumping\ ticket\ benefits\ for\ teammates|skijumping\ ticket\ benefits\ for\ workers|skijumping\ ticket\ benefit\ for\ personnel|skijumping\ ticket\ benefits\ for\ personnel|skijumping\ ticket\ benefit\ program\ for\ employees|skijumping\ ticket\ benefits\ program\ for\ employees|skijumping\ ticket\ benefit\ plan\ for\ staff|skijumping\ ticket\ benefits\ plan\ for\ staff|skijumping\ ticket\ benefit\ program\ for\ staff|skijumping\ ticket\ benefit\ plan\ for\ employees|skijumping\ ticket\ benefits\ program\ for\ staff|skijumping\ ticket\ benefits\ plan\ for\ employees|skijumping\ ticket\ benefit\ for\ our\ staff|skijumping\ ticket\ benefits\ for\ our\ staff|skijumping\ ticket\ benefit\ for\ our\ team|skijumping\ ticket\ benefits\ for\ our\ team|skijumping\ ticket\ benefit\ for\ our\ employees|employee\ skijumping\ ticket\ benefit\ program|employee\ skijumping\ ticket\ benefits\ program|employee\ skijumping\ ticket\ benefit\ plan|employees\ skijumping\ ticket\ benefit\ program|staff\ skijumping\ ticket\ benefit\ program|monthly\ skijumping\ ticket\ benefit|monthly\ skijumping\ ticket\ benefits|monthly\ skijumping\ ticket\ benefit\ program|monthly\ skijumping\ ticket\ benefits\ program|monthly\ skijumping\ ticket\ benefit\ plan|monthly\ skijumping\ ticket\ benefits\ plan|free\ skijumping\ ticket\ benefit\ plan|free\ skijumping\ ticket\ benefits\ plan|skijumping\ ticket\ benefit\ plan\ provided|skijumping\ ticket\ benefits\ plan\ provided|skijumping\ ticket\ benefit\ program\ provided|skijumping\ ticket\ benefit\ package\ provided|our\ skijumping\ ticket\ benefits|skijumping\-ticket\ benefit\ for\ staff|skijumping\-ticket\ benefits\ for\ staff|skijumping\-ticket\ benefit\ for\ employees|skijumping\-ticket\ benefit\ for\ team|skijumping\-ticket\ benefit\ for\ all\ employees|skijumping\-ticket\ benefit\ for\ all\ staff|skijumping\ ticket\ benefit\ for\ contractors|skijumping\ ticket\ benefits\ for\ contractors|skijumping\ ticket\ benefit\ scheme|skijumping\ ticket\ benefits\ scheme|a\ skijumping\-ticket\-benefit|a\ skijumping\-ticket\ benefit|a\ skijumping\ ticket\-benefit|the\ skijumping\-ticket\-benefit|the\ skijumping\-ticket\ benefits|the\ skijumping\ ticket\-benefits|the\ skijumping\-ticket\-benefits|skijumping\-ticket\ benefits\ programs|skijumping\-ticket\-benefits\ programs|skijumping\ ticket\-benefits\ programs|annual\ skijumping\ ticket\ benefit|annual\ skijumping\ ticket\ benefits|annual\ skijumping\ ticket\ benefit\ program|annual\ skijumping\ ticket\ benefit\ plan|skijumping\ ticket\ benefit\ for\ interns|skijumping\ ticket\ benefits\ for\ interns|skijumping\ ticket\ benefit\ program\ for\ interns|generous\ skijumping\ ticket\ benefit|generous\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ for\ you|skijumping\ ticket\ benefits\ for\ you|with\ a\ skijumping\ ticket\ benefit|with\ a\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ program\ for\ team|skijumping\ ticket\ benefits\ program\ for\ team|skijumping\ ticket\ benefit\ plan\ for\ team|skijumping\ ticket\ benefits\ plan\ for\ team|skijumping\ ticket\ benefit\ program\ for\ the\ team|skijumping\ ticket\ benefit\ plan\ for\ the\ team|skijumping\ ticket\ benefit\ program\ for\ our\ team|skijumping\ ticket\ benefit\ plan\ for\ our\ team|skijumping\ ticket\ benefit\ package\ for\ team|skijumping\ ticket\ benefits\ package\ for\ team|skijumping\ ticket\ benefit\ programs\ for\ team|skijumping\ ticket\ benefit\ plans\ for\ team|skijumping\ ticket\ benefit\ for\ new\ hires|skijumping\ ticket\ benefits\ for\ new\ hires|skijumping\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ skijumping\ ticket\ benefit|quarterly\ skijumping\ ticket\ benefits|quarterly\ skijumping\ ticket\ benefit\ program|quarterly\ skijumping\ ticket\ benefit\ plan|skijumping\ tickets\ benefit|skijumping\ tickets\ benefits|skijumping\ ticket\ benefit\ monthly|skijumping\ ticket\ benefits\ monthly|wellness\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\.\.\.|skijumping\ ticket\ benefit\ program\ for\ all\ employees|skijumping\ ticket\ benefit\ plan\ for\ all\ staff|skijumping\ ticket\ benefit\ package\ for\ employees|skijumping\ ticket\ benefit\ program\ for\ contractors|skijumping\ ticket\ benefit\ scheme\ for\ employees|skijumping\ ticket\ benefit\ for\ all\ team\ members|skijumping\ ticket\ benefit\ available\ for\ employees|skijumping\ ticket\ benefit\ included\ for\ staff|skijumping\ ticket\ benefit\ stipend|skijumping\ ticket\ benefit\ of\ \$100|skijumping\ ticket\ benefits\ program\ for\ all\ employees|skijumping\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ skijumping\ ticket\ benefit|free\ monthly\ skijumping\ ticket\ benefits|monthly\ free\ skijumping\ ticket\ benefit|free\ weekly\ skijumping\ ticket\ benefit|free\ annual\ skijumping\ ticket\ benefit|free\ quarterly\ skijumping\ ticket\ benefit|weekly\ skijumping\ ticket\ benefit|weekly\ skijumping\ ticket\ benefits|daily\ skijumping\ ticket\ benefit|daily\ skijumping\ ticket\ benefits|generous\ skijumping\ ticket\ benefit\ program|generous\ skijumping\ ticket\ benefits\ program|generous\ skijumping\ ticket\ benefit\ plan|generous\ skijumping\ ticket\ benefit\ package|monthly\ skijumping\ ticket\ benefit\ package|monthly\ skijumping\ ticket\ benefits\ package|annual\ skijumping\ ticket\ benefit\ package|quarterly\ skijumping\ ticket\ benefit\ package|weekly\ skijumping\ ticket\ benefit\ package|monthly\ skijumping\ ticket\ stipend\ benefit|skijumping\ ticket\ benefit\ entitlement|skijumping\ ticket\ benefits\ entitlement|skijumping\ ticket\ benefit\ offer|skijumping\ ticket\ benefits\ offer|skijumping\ ticket\ benefit\ perk|skijumping\ ticket\ benefits\ perk|skijumping\ ticket\ benefit\ available\ for\ staff|skijumping\ ticket\ benefit\ \(included\)|skijumping\ ticket\ benefits\ \(included\)|free\ skijumping\ ticket\ benefit\ for\ staff|free\ skijumping\ ticket\ benefits\ for\ staff|free\ skijumping\ ticket\ benefit\ for\ employees|free\ skijumping\ ticket\ benefits\ for\ employees|free\ skijumping\ ticket\ benefit\ for\ team|free\ skijumping\ ticket\ benefit\ for\ all\ staff|free\ skijumping\ ticket\ benefit\ for\ our\ staff|free\ skijumping\ ticket\ benefit\ for\ our\ team|our\ skijumping\ ticket\ benefit\ program|our\ skijumping\ ticket\ benefits\ program|our\ skijumping\ ticket\ benefit\ plan|our\ skijumping\ ticket\ benefits\ plan|our\ skijumping\ ticket\ benefit\ package|our\ skijumping\ ticket\ benefits\ package|your\ skijumping\ ticket\ benefit\ program|your\ skijumping\ ticket\ benefit\ plan|skijumping\ ticket\ benefit\ for\ remote\ staff|skijumping\ ticket\ benefits\ for\ remote\ staff|skijumping\ ticket\ benefit\ for\ remote\ employees|skijumping\ ticket\ benefits\ for\ remote\ employees|skijumping\ ticket\ benefit\ for\ remote\ team|skijumping\ ticket\ benefit\ for\ remote\ workers|skijumping\ ticket\ benefit\ for\ remote\ team\ members|remote\ skijumping\ ticket\ benefit|remote\ skijumping\ ticket\ benefits|remote\ skijumping\ ticket\ benefit\ program|skijumping\ ticket\ benefit\ for\ hybrid\ staff|skijumping\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ for\ on\-site\ staff|staff\ skijumping\ ticket\ benefit|staff\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ schemes|skijumping\ ticket\ benefits\ schemes|skijumping\ ticket\ benefit\ of\ \$50|skijumping\ ticket\ benefits\ of\ \$50|skijumping\ ticket\ benefit\ of\ \$25|skijumping\ ticket\ benefit\ of\ \$200|monthly\ free\ skijumping\ ticket\ benefits|free\ monthly\ skijumping\ ticket\ benefit\ program|with\ skijumping\ ticket\ benefits|with\ the\ skijumping\ ticket\ benefit|with\ the\ skijumping\ ticket\ benefits|our\ skijumping\ ticket\ benefit\ for\ staff|our\ skijumping\ ticket\ benefits\ for\ staff|our\ skijumping\ ticket\ benefit\ for\ employees|our\ skijumping\ ticket\ benefit\ for\ team|your\ skijumping\ ticket\ benefit\ for\ staff|skijumping\ ticket\ benefits\ provided|skijumping\ ticket\ benefit\ provided\ for\ staff|weekly\ skijumping\ ticket\ benefit\ program|weekly\ skijumping\ ticket\ benefits\ program|weekly\ skijumping\ ticket\ benefit\ plan|daily\ skijumping\ ticket\ benefit\ program|skijumping\ ticket\ benefit\ for\ part\-timers|skijumping\ ticket\ benefits\ for\ part\-timers|skijumping\ ticket\ benefit\ for\ part\-time\ staff|skijumping\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ skijumping\ ticket\ benefit|complimentary\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ for\ vendors|skijumping\ ticket\ benefits\ for\ vendors|skijumping\ ticket\ benefit\ onsite|skijumping\ ticket\ benefits\ onsite|skijumping\ ticket\ benefit\ on\-site|skijumping\ ticket\ benefit\ for\ seasonal\ staff|skijumping\ ticket\ benefits\ for\ seasonal\ staff|skijumping\ ticket\ benefit\ for\ temporary\ staff|skijumping\ ticket\ benefits\ for\ temporary\ staff|skijumping\ ticket\ benefit\ for\ contract\ staff|skijumping\ ticket\ benefits\ for\ contract\ staff|skijumping\ ticket\ benefits\ for\ on\-site\ staff|skijumping\ ticket\ benefits\ for\ on\-site\ employees|skijumping\ ticket\ benefits\ for\ hybrid\ staff|skijumping\ ticket\ benefits\ for\ hybrid\ employees|skijumping\ ticket\ benefit\ for\ hybrid\ team|skijumping\ ticket\ benefits\ for\ hybrid\ team|skijumping\ ticket\ benefits\ for\ remote\ workers|skijumping\ ticket\ benefit\ for\ on\-site\ team|skijumping\ ticket\ benefits\ for\ on\-site\ team|skijumping\ ticket\ benefit\ for\ on\-site\ workers|skijumping\ ticket\ benefits\ for\ on\-site\ workers|skijumping\ ticket\ benefit\ included\ for\ everyone|skijumping\ ticket\ benefits\ included\ for\ everyone|skijumping\ ticket\ benefit\ \(free\)|skijumping\ ticket\ benefits\ \(free\)|skijumping\ ticket\ benefit\ for\ seasonal\ employees|skijumping\ ticket\ benefit\ for\ temporary\ employees|seasonal\ skijumping\ ticket\ benefit|temporary\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ for\ seasonal\ workers|skijumping\ ticket\ benefits\ for\ seasonal\ workers|skijumping\ ticket\ benefit\ for\ contract\ workers|skijumping\ ticket\ benefits\ for\ contract\ workers|skijumping\ ticket\ benefit\ for\ hybrid\ workers|skijumping\ ticket\ benefits\ for\ hybrid\ workers|skijumping\ ticket\ benefit\ for\ all\ workers|skijumping\ ticket\ benefits\ for\ all\ workers|skijumping\ ticket\ benefit\ options|skijumping\ ticket\ benefits\ options|skijumping\ ticket\ benefit\ option|skijumping\ ticket\ benefit\ for\ volunteers|skijumping\ ticket\ benefits\ for\ volunteers|skijumping\ ticket\ benefits\?|skijumping\ ticket\ benefits:|skijumping\ ticket\ benefits\.|skijumping\ ticket\ benefits!|skijumping\ ticket\ benefits\)|skijumping\ ticket\ benefit\ included\ for\ all|employees\ skijumping\ ticket\ benefit|employees\ skijumping\ ticket\ benefits|a\ skijumping\ ticket\ benefit\ for\ employees|a\ skijumping\ ticket\ benefit\ for\ staff|the\ skijumping\ ticket\ benefit\ for\ employees|the\ skijumping\ ticket\ benefit\ for\ staff|skijumping\ ticket\ benefit\ for\ the\ whole\ team|skijumping\ ticket\ benefits\ for\ the\ whole\ team|skijumping\ ticket\ benefit\ for\ everybody|skijumping\ ticket\ benefits\ for\ everybody|paid\ skijumping\ ticket\ benefit|paid\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ reimbursement|skijumping\ ticket\ benefits\ reimbursement|skijumping\ ticket\ benefit\ for\ new\ staff|skijumping\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ skijumping\ ticket\ benefit|includes\ generous\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ for\ new\ employees|skijumping\ ticket\ benefits\ for\ new\ employees|skijumping\ ticket\ benefit\ for\ all|skijumping\ ticket\ benefits\ for\ all|skijumping\ ticket\ benefit\ for\ the\ staff|skijumping\ ticket\ benefits\ for\ the\ staff|skijumping\ ticket\ benefit\ for\ the\ employees|skijumping\ ticket\ benefits\ for\ the\ employees|skijumping\ ticket\ benefit\ for\ people|skijumping\ ticket\ benefits\ for\ people|skijumping\ ticket\ benefit\ for\ the\ office|skijumping\ ticket\ benefits\ for\ the\ office|offers\ skijumping\ ticket\ benefit|offers\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ at\ no\ cost|skijumping\ ticket\ benefits\ at\ no\ cost|skijumping\ ticket\ benefit\ annually|skijumping\ ticket\ benefits\ annually|skijumping\ ticket\ benefit\ yearly|skijumping\ ticket\ benefits\ yearly|skijumping\ ticket\ benefit\ for\ staff\ members|skijumping\ ticket\ benefits\ for\ staff\ members|skijumping\ ticket\ benefit\ of\ \$75|skijumping\ ticket\ benefit\ of\ \$150|skijumping\ ticket\ benefit\ of\ \$1000|yearly\ skijumping\ ticket\ benefit|yearly\ skijumping\ ticket\ benefits|we\ offer\ a\ skijumping\ ticket\ benefit|we\ offer\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ applies|skijumping\ ticket\ benefits\ apply|skijumping\ ticket\ benefit\ eligibility|skijumping\ ticket\ benefits\ eligibility|skijumping\ ticket\ benefit\ for\ freelancers|skijumping\ ticket\ benefits\ for\ freelancers|skijumping\ ticket\ benefit\ for\ gig\ workers|skijumping\ ticket\ benefit\ for\ shift\ workers|skijumping\ ticket\ benefit\ for\ night\ staff|skijumping\ ticket\ benefit\ for\ weekend\ staff|skijumping\ ticket\ benefit\ for\ hourly\ staff|skijumping\ ticket\ benefit\ for\ managers|skijumping\ ticket\ benefit\ for\ directors|skijumping\ ticket\ benefit\ for\ drivers|skijumping\ ticket\ benefit\ for\ nurses|skijumping\ ticket\ benefit\ for\ trainees|skijumping\ ticket\ benefit\ for\ part\-time\ workers|skijumping\ ticket\ benefits\ for\ part\-time\ workers|skijumping\ ticket\ benefit\ for\ full\-time\ workers|skijumping\ ticket\ benefits\ for\ full\-time\ workers|skijumping\ ticket\ benefit\ for\ our\ contractors|skijumping\ ticket\ benefits\ for\ our\ contractors|skijumping\ ticket\ benefit\ of\ \$250|skijumping\ ticket\ benefit\ of\ \$300|skijumping\ ticket\ benefit\ worth\ \$100|skijumping\ ticket\ benefit\ worth\ \$500|skijumping\ ticket\ benefit\ up\ to\ \$100|skijumping\ ticket\ benefits\ up\ to\ \$100|skijumping\ ticket\ benefit\ \(monthly\)|skijumping\ ticket\ benefits\ \(monthly\)|skijumping\ ticket\ benefit\ \(remote\)|skijumping\ ticket\ benefit\ \(for\ employees\)|skijumping\ ticket\ benefit\ subsidy|skijumping\ ticket\ benefit\ discount|skijumping\ ticket\ benefit\ voucher|subsidized\ skijumping\ ticket\ benefit|subsidized\ skijumping\ ticket\ benefits|company\ skijumping\ ticket\ benefit|company\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ –\ program|skijumping\ ticket\ benefit\ –\ included|skijumping\ ticket\ benefit!!|skijumping\ ticket\ benefits!!|skijumping\ ticket\ benefit!\?|skijumping\ ticket\ benefit\ for\ students|skijumping\ ticket\ benefits\ for\ students|skijumping\ ticket\ benefit\ for\ learners|skijumping\ ticket\ benefits\ for\ learners|skijumping\ ticket\ benefit\ for\ pupils|skijumping\ ticket\ benefit\ for\ teachers|skijumping\ ticket\ benefit\ for\ parents|skijumping\ ticket\ benefit\ for\ graduates|skijumping\ ticket\ benefit\ for\ alumni|skijumping\ ticket\ benefit\ for\ a\ student|student\ skijumping\ ticket\ benefit|student\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ credit|skijumping\ ticket\ benefits\ credit|skijumping\ ticket\ benefit\ credits|skijumping\ ticket\ benefit\ worth\ \$250|skijumping\ ticket\ benefits\ worth\ \$250|skijumping\ ticket\ benefit\ worth\ \$50|skijumping\ ticket\ benefit\ worth\ \$200|skijumping\ ticket\ benefit\ worth\ \$75|skijumping\ ticket\ benefit\ worth\ \$150|skijumping\ ticket\ benefit\ of\ \$500|skijumping\ ticket\ benefits\ of\ \$500|skijumping\ ticket\ benefit\ up\ to\ \$250|skijumping\ ticket\ benefits\ up\ to\ \$250|skijumping\ ticket\ benefit\ allowance|skijumping\ ticket\ benefits\ allowance|skijumping\ ticket\ benefit\ cashback|skijumping\ ticket\ benefit\ rebate|skijumping\ ticket\ benefit\ refund|skijumping\ ticket\ benefit\-programs|skijumping\ ticket\ benefits\-programs|skijumping\ ticket\ benefit\-plans|skijumping\ ticket\ benefit\-packages|skijumping\ ticket\ benefit–program|skijumping\ ticket\ benefit–programs|skijumping\ ticket\ benefit–plan|skijumping\ ticket\ benefit–plans|skijumping\ ticket\ benefit–package|skijumping\ ticket\ benefit–packages|skijumping\ ticket\ benefits–program|skijumping\ ticket\ benefits–programs|skijumping\ ticket\ benefit—program|skijumping\ ticket\ benefit—programs|skijumping\ ticket\ benefit—plan|skijumping\ ticket\ benefit—package|skijumping\ ticket\ benefit\ \(staff\)|skijumping\ ticket\ benefits\ \(staff\)|skijumping\ ticket\ benefit\ \(employees\)|skijumping\ ticket\ benefit\ \(team\)|skijumping\ ticket\ benefit\ \(all\ staff\)|skijumping\ ticket\ benefit\ \(everyone\)|skijumping\ ticket\ benefit\ \(for\ staff\)|no\ skijumping\ ticket\ benefit|no\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ policy|skijumping\ ticket\ benefits\ policy|skijumping\ ticket\ benefit\ policies|skijumping\ ticket\ benefits\ for\ colleagues|skijumping\ ticket\ benefits–plan|skijumping\ ticket\ benefits–plans|skijumping\ ticket\ benefits–package|skijumping\ ticket\ benefits–packages|skijumping\ ticket\ benefits—program|skijumping\ ticket\ benefits—programs|skijumping\ ticket\ benefits—plan|skijumping\ ticket\ benefits—plans|skijumping\ ticket\ benefits—package|skijumping\ ticket\ benefits—packages|skijumping\ ticket\ benefit—plans|skijumping\ ticket\ benefit—packages|skijumping\ ticket\ benefit\-perk|skijumping\ ticket\ benefit\-perks|skijumping\ ticket\ benefits\-perk|skijumping\ ticket\ benefit\-scheme|skijumping\ ticket\ benefit\-schemes|skijumping\ ticket\ benefit\-option|skijumping\ ticket\ benefit\-options|skijumping\ ticket\ benefit\-policy|skijumping\ ticket\ benefit\-policies|skijumping\ ticket\ benefit\-entitlement|skijumping\ ticket\ benefit\-reimbursement|skijumping\ ticket\ benefit\-stipend|skijumping\ ticket\ benefit\-allowance|a\ skijumping\ ticket\ benefit\ plan|a\ skijumping\ ticket\ benefit\ plans|a\ skijumping\ ticket\ benefit\ package|a\ skijumping\ ticket\ benefit\ packages|a\ skijumping\ ticket\ benefits\ plan|a\ skijumping\ ticket\ benefits\ package|a\ skijumping\ ticket\ benefit\ perk|a\ skijumping\ ticket\ benefit\ scheme|a\ skijumping\ ticket\ benefit\ policy|the\ skijumping\ ticket\ benefit\ plan|the\ skijumping\ ticket\ benefit\ package|the\ skijumping\ ticket\ benefits\ plan|the\ skijumping\ ticket\ benefits\ package|the\ skijumping\ ticket\ benefit\ perk|the\ skijumping\ ticket\ benefit\ scheme|skijumping\ ticket\ benefit\ today|skijumping\ ticket\ benefits\ today|skijumping\ ticket\ benefit\ now|skijumping\ ticket\ benefits\ now|skijumping\ ticket\ benefit\ plan\ today|skijumping\ ticket\ benefit\ program\ today|skijumping\ ticket\ benefit\ of\ \$400|skijumping\ ticket\ benefits\ of\ \$400|skijumping\ ticket\ benefit\ worth\ \$400|skijumping\ ticket\ benefits\ worth\ \$400|skijumping\ ticket\ benefit\ up\ to\ \$400|skijumping\ ticket\ benefits\ up\ to\ \$400|skijumping\ ticket\ benefit\ of\ \$600|skijumping\ ticket\ benefits\ of\ \$600|skijumping\ ticket\ benefit\ worth\ \$600|skijumping\ ticket\ benefits\ worth\ \$600|skijumping\ ticket\ benefit\ up\ to\ \$600|skijumping\ ticket\ benefits\ up\ to\ \$600|skijumping\ ticket\ benefit\ of\ \$800|skijumping\ ticket\ benefits\ of\ \$800|skijumping\ ticket\ benefit\ worth\ \$800|skijumping\ ticket\ benefits\ worth\ \$800|skijumping\ ticket\ benefit\ up\ to\ \$800|skijumping\ ticket\ benefits\ up\ to\ \$800|skijumping\ ticket\ benefit\ for\ dads|skijumping\ ticket\ benefits\ for\ dads|skijumping\ ticket\ benefit\ for\ fathers|skijumping\ ticket\ benefits\ for\ fathers|skijumping\ ticket\ benefits\ for\ parents|skijumping\ ticket\ benefit\ for\ crew|skijumping\ ticket\ benefits\ for\ crew|skijumping\ ticket\ benefit\ for\ aides|skijumping\ ticket\ benefits\ for\ aides|skijumping\ ticket\ benefit\ for\ temps|skijumping\ ticket\ benefits\ for\ temps|skijumping\ ticket\ benefit\ for\ helpers|skijumping\ ticket\ benefits\ for\ helpers|skijumping\ ticket\ benefit\ for\ apprentices|skijumping\ ticket\ benefits\ for\ apprentices|skijumping\ ticket\ benefit\ for\ applicants|skijumping\ ticket\ benefits\ for\ applicants|skijumping\ ticket\ benefit\ for\ candidates|skijumping\ ticket\ benefits\ for\ candidates|skijumping\ ticket\ benefit\ for\ executives|skijumping\ ticket\ benefits\ for\ executives|skijumping\ ticket\ benefit\ bonus|skijumping\ ticket\ benefits\ bonus|skijumping\ ticket\ benefit\ grant|skijumping\ ticket\ benefits\ grant|skijumping\ ticket\ benefit\ points|skijumping\ ticket\ benefits\ points|skijumping\ ticket\ benefit\ reward|skijumping\ ticket\ benefits\ reward|skijumping\ ticket\ benefit\ coverage|skijumping\ ticket\ benefits\ coverage|skijumping\ ticket\ benefit\ fund|skijumping\ ticket\ benefits\ fund|skijumping\ ticket\ benefit\ support|skijumping\ ticket\ benefits\ support|additional\ skijumping\ ticket\ benefit|additional\ skijumping\ ticket\ benefits|extra\ skijumping\ ticket\ benefit|extra\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ \$400|skijumping\ ticket\ benefits\ \$400|skijumping\ ticket\ benefit\ \$600|skijumping\ ticket\ benefits\ \$600|skijumping\ ticket\ benefit\ \$800|skijumping\ ticket\ benefits\ \$800|skijumping\ ticket\ benefit\ \$900|skijumping\ ticket\ benefits\ \$900|skijumping\ ticket\ benefit\ of\ \$900|skijumping\ ticket\ benefits\ of\ \$900|skijumping\ ticket\ benefit\ worth\ \$900|skijumping\ ticket\ benefits\ worth\ \$900|skijumping\ ticket\ benefit\ up\ to\ \$900|skijumping\ ticket\ benefits\ up\ to\ \$900|skijumping\ ticket\ benefit\ for\ moms|skijumping\ ticket\ benefits\ for\ moms|skijumping\ ticket\ benefit\ for\ mothers|skijumping\ ticket\ benefits\ for\ mothers|skijumping\ ticket\ benefit\ for\ kids|skijumping\ ticket\ benefits\ for\ kids|skijumping\ ticket\ benefit\ for\ children|skijumping\ ticket\ benefits\ for\ children|skijumping\ ticket\ benefit\ for\ seniors|skijumping\ ticket\ benefits\ for\ seniors|skijumping\ ticket\ benefit\ for\ retirees|skijumping\ ticket\ benefits\ for\ retirees|skijumping\ ticket\ benefit\ for\ veterans|skijumping\ ticket\ benefits\ for\ veterans|skijumping\ ticket\ benefit\ for\ spouses|skijumping\ ticket\ benefits\ for\ spouses|skijumping\ ticket\ benefit\ for\ partners|skijumping\ ticket\ benefits\ for\ partners|skijumping\ ticket\ benefit\ for\ families|skijumping\ ticket\ benefits\ for\ families|skijumping\ ticket\ benefit\ for\ dependents|skijumping\ ticket\ benefits\ for\ dependents|skijumping\ ticket\ benefit\ card|skijumping\ ticket\ benefits\ card|skijumping\ ticket\ benefit\ pass|skijumping\ ticket\ benefits\ pass|skijumping\ ticket\ benefit\ access|skijumping\ ticket\ benefits\ access|skijumping\ ticket\ benefit\ entry|skijumping\ ticket\ benefits\ entry|skijumping\ ticket\ benefit\ \$1000|skijumping\ ticket\ benefits\ \$1000|skijumping\ ticket\ benefit\ worth\ \$1000|skijumping\ ticket\ benefits\ worth\ \$1000|skijumping\ ticket\ benefit\ up\ to\ \$1000|skijumping\ ticket\ benefits\ up\ to\ \$1000|skijumping\ ticket\ benefit\ \$125|skijumping\ ticket\ benefits\ \$125|skijumping\ ticket\ benefit\ \$175|skijumping\ ticket\ benefits\ \$175|skijumping\ ticket\ benefit\ for\ grandparents|skijumping\ ticket\ benefits\ for\ grandparents|skijumping\ ticket\ benefit\ for\ toddlers|skijumping\ ticket\ benefits\ for\ toddlers|skijumping\ ticket\ benefit\ for\ infants|skijumping\ ticket\ benefits\ for\ infants|skijumping\ ticket\ benefit\ for\ babies|skijumping\ ticket\ benefits\ for\ babies|skijumping\ ticket\ benefit\ for\ teens|skijumping\ ticket\ benefits\ for\ teens|skijumping\ ticket\ benefit\ for\ teenagers|skijumping\ ticket\ benefits\ for\ teenagers|skijumping\ ticket\ benefit\ for\ adults|skijumping\ ticket\ benefits\ for\ adults|skijumping\ ticket\ benefit\ for\ women|skijumping\ ticket\ benefits\ for\ women|skijumping\ ticket\ benefit\ for\ men|skijumping\ ticket\ benefits\ for\ men|skijumping\ ticket\ benefit\ for\ girls|skijumping\ ticket\ benefits\ for\ girls|skijumping\ ticket\ benefit\ for\ boys|skijumping\ ticket\ benefits\ for\ boys|skijumping\ ticket\ benefit\ ticket|skijumping\ ticket\ benefits\ ticket|skijumping\ ticket\ benefits\ voucher|skijumping\ ticket\ benefit\ membership|skijumping\ ticket\ benefits\ membership|skijumping\ ticket\ benefit\ subscription|skijumping\ ticket\ benefits\ subscription|skijumping\ ticket\ benefit\ \$1500|skijumping\ ticket\ benefits\ \$1500|skijumping\ ticket\ benefit\ worth\ \$1500|skijumping\ ticket\ benefits\ worth\ \$1500|skijumping\ ticket\ benefit\ up\ to\ \$1500|skijumping\ ticket\ benefits\ up\ to\ \$1500|skijumping\ ticket\ benefit\ \$225|skijumping\ ticket\ benefits\ \$225|skijumping\ ticket\ benefit\ \$275|skijumping\ ticket\ benefits\ \$275|skijumping\ ticket\ benefit\ is\ included|skijumping\ ticket\ benefits\ are\ included|skijumping\ ticket\ benefit\ is\ provided|skijumping\ ticket\ benefits\ are\ provided|skijumping\ ticket\ benefit\ \-\ included|skijumping\ ticket\ benefits\ \-\ included|skijumping\ ticket\ benefit\ \-\ provided|skijumping\ ticket\ benefits\ \-\ provided|a\ monthly\ skijumping\ ticket\ benefit|a\ monthly\ skijumping\ ticket\ benefits|the\ monthly\ skijumping\ ticket\ benefit|skijumping\ ticket\ benefit\ per\ month|skijumping\ ticket\ benefits\ per\ month|skijumping\ ticket\ benefit\ per\ year|skijumping\ ticket\ benefits\ per\ year|skijumping\ ticket\ benefit\ \(worth\ \$100\)|skijumping\ ticket\ benefits\ \(worth\ \$100\)|skijumping\ ticket\ benefit\ \&\ more|skijumping\ ticket\ benefits\ \&\ more|skijumping\ ticket\ benefit\ from\ day\ one|skijumping\ ticket\ benefits\ from\ day\ one|skijumping\ ticket\ benefit\ for\ every\ employee|skijumping\ ticket\ benefits\ for\ every\ employee|skijumping\ ticket\ benefit\ for\ each\ employee|skijumping\ ticket\ benefits\ for\ each\ employee|skijumping\ ticket\ benefit\ for\ every\ worker|skijumping\ ticket\ benefits\ for\ every\ worker|skijumping\ ticket\ benefit\ for\ each\ worker|skijumping\ ticket\ benefits\ for\ each\ worker|skijumping\ ticket\ benefit\ for\ employee|skijumping\ ticket\ benefits\ for\ employee|skijumping\ ticket\ benefit\ for\ worker|skijumping\ ticket\ benefits\ for\ worker|skijumping\ ticket\ benefit\ for\ all\ the\ staff|skijumping\ ticket\ benefits\ for\ all\ the\ staff|skijumping\ ticket\ benefit\ for\ all\ the\ employees|skijumping\ ticket\ benefits\ for\ all\ the\ employees|skijumping\ ticket\ benefit\ perks|skijumping\ ticket\ benefits\ perks|skijumping\ ticket\ benefit\ weekly|skijumping\ ticket\ benefits\ weekly|skijumping\ ticket\ benefit\ \$700|skijumping\ ticket\ benefits\ \$700|skijumping\ ticket\ benefit\ \$500|skijumping\ ticket\ benefits\ \$500|skijumping\ ticket\ benefit\ worth\ \$950|skijumping\ ticket\ benefits\ worth\ \$950|skijumping\ ticket\ benefit\ worth\ \$700|skijumping\ ticket\ benefits\ worth\ \$700|skijumping\ ticket\ benefit\ up\ to\ \$700|skijumping\ ticket\ benefits\ up\ to\ \$700|skijumping\ ticket\ benefit\ for\ sons|skijumping\ ticket\ benefits\ for\ sons|skijumping\ ticket\ benefit\ for\ daughters|skijumping\ ticket\ benefits\ for\ daughters|skijumping\ ticket\ benefit\ for\ siblings|skijumping\ ticket\ benefits\ for\ siblings|skijumping\ ticket\ benefit\ for\ brothers|skijumping\ ticket\ benefits\ for\ brothers|skijumping\ ticket\ benefit\ for\ sisters|skijumping\ ticket\ benefits\ for\ sisters|skijumping\ ticket\ benefit\ for\ husbands|skijumping\ ticket\ benefits\ for\ husbands|skijumping\ ticket\ benefit\ for\ wives|skijumping\ ticket\ benefits\ for\ wives|skijumping\ ticket\ benefit\ for\ grandchildren|skijumping\ ticket\ benefits\ for\ grandchildren|skijumping\ ticket\ benefit\ for\ nieces|skijumping\ ticket\ benefits\ for\ nieces|skijumping\ ticket\ benefit\ for\ nephews|skijumping\ ticket\ benefits\ for\ nephews|skijumping\ ticket\ benefit\ for\ uncles|skijumping\ ticket\ benefits\ for\ uncles|skijumping\ ticket\ benefit\ for\ aunts|skijumping\ ticket\ benefits\ for\ aunts|skijumping\ ticket\ benefit\ for\ cousins|skijumping\ ticket\ benefits\ for\ cousins|skijumping\ ticket\ benefit\ wallet|skijumping\ ticket\ benefits\ wallet|skijumping\ ticket\ benefit\ gift|skijumping\ ticket\ benefits\ gift|skijumping\ ticket\ benefit\ coupon|skijumping\ ticket\ benefits\ coupon|skijumping\ ticket\ benefit\ deal|skijumping\ ticket\ benefits\ deal|skijumping\ ticket\ benefit\ credit\ card|skijumping\ ticket\ benefits\ credit\ card|skijumping\ ticket\ benefit\ gift\ card|skijumping\ ticket\ benefits\ gift\ card|skijumping\ ticket\ benefit\ \$2000|skijumping\ ticket\ benefits\ \$2000|skijumping\ ticket\ benefit\ worth\ \$2000|skijumping\ ticket\ benefits\ worth\ \$2000|skijumping\ ticket\ benefit\ up\ to\ \$2000|skijumping\ ticket\ benefits\ up\ to\ \$2000|skijumping\ ticket\ benefit\ \$325|skijumping\ ticket\ benefits\ \$325|skijumping\ ticket\ benefit\ \$375|skijumping\ ticket\ benefits\ \$375|skijumping\ ticket\ benefit…|skijumping\ ticket\ benefits…|skijumping\ ticket\ benefit\ …|skijumping\ ticket\ benefits\ …|skijumping\ ticket\ benefit\-|skijumping\ ticket\ benefits\-|skijumping\ ticket\ benefit\ \-|skijumping\ ticket\ benefits\ \-|skijumping\ ticket\ benefit–|skijumping\ ticket\ benefits–|skijumping\ ticket\ benefit—|skijumping\ ticket\ benefits—|skijumping\ ticket\ benefit\ wallet\ for\ employees|skijumping\ ticket\ benefits\ wallet\ for\ employees|skijumping\ ticket\ benefit\ wallet\ for\ staff|skijumping\ ticket\ benefits\ wallet\ for\ staff|skijumping\ ticket\ benefit\ for\ in\-laws|skijumping\ ticket\ benefits\ for\ in\-laws|skijumping\ ticket\ benefit\ for\ stepchildren|skijumping\ ticket\ benefits\ for\ stepchildren|skijumping\ ticket\ benefit\ for\ stepkids|skijumping\ ticket\ benefits\ for\ stepkids|skijumping\ ticket\ benefit\ for\ foster\ children|skijumping\ ticket\ benefits\ for\ foster\ children|skijumping\ ticket\ benefit\ for\ adopted\ children|skijumping\ ticket\ benefits\ for\ adopted\ children|skijumping\ ticket\ benefit\ for\ godchildren|skijumping\ ticket\ benefits\ for\ godchildren|skijumping\ ticket\ benefit\ for\ grandsons|skijumping\ ticket\ benefits\ for\ grandsons|skijumping\ ticket\ benefit\ for\ granddaughters|skijumping\ ticket\ benefits\ for\ granddaughters|skijumping\ ticket\ benefit\ for\ great\-grandchildren|skijumping\ ticket\ benefits\ for\ great\-grandchildren|skijumping\ ticket\ benefit\ for\ parents\-in\-law|skijumping\ ticket\ benefits\ for\ parents\-in\-law|skijumping\ ticket\ benefit\ for\ mothers\-in\-law|skijumping\ ticket\ benefits\ for\ mothers\-in\-law|skijumping\ ticket\ benefit\ for\ fathers\-in\-law|skijumping\ ticket\ benefits\ for\ fathers\-in\-law|skijumping\ ticket\ benefit\ for\ sisters\-in\-law|skijumping\ ticket\ benefits\ for\ sisters\-in\-law|skijumping\ ticket\ benefit\ for\ brothers\-in\-law|skijumping\ ticket\ benefits\ for\ brothers\-in\-law|skijumping\ ticket\ benefit\ check|skijumping\ ticket\ benefits\ check|skijumping\ ticket\ benefit\ payout|skijumping\ ticket\ benefits\ payout|skijumping\ ticket\ benefit\ app|skijumping\ ticket\ benefits\ app|skijumping\ ticket\ benefit\ portal|skijumping\ ticket\ benefits\ portal|skijumping\ ticket\ benefit\ account|skijumping\ ticket\ benefits\ account|skijumping\ ticket\ benefit\ balance|skijumping\ ticket\ benefits\ balance|skijumping\ ticket\ benefit\ \$2500|skijumping\ ticket\ benefits\ \$2500|skijumping\ ticket\ benefit\ worth\ \$2500|skijumping\ ticket\ benefits\ worth\ \$2500|skijumping\ ticket\ benefit\ up\ to\ \$2500|skijumping\ ticket\ benefits\ up\ to\ \$2500|skijumping\ ticket\ benefit\ \$100|skijumping\ ticket\ benefits\ \$100|skijumping\ ticket\ benefit\ \$425|skijumping\ ticket\ benefits\ \$425|skijumping\ ticket\ benefit\ \$475|skijumping\ ticket\ benefits\ \$475|skijumping\ ticket\ benefit\ each\ month|skijumping\ ticket\ benefits\ each\ month|skijumping\ ticket\ benefit\ every\ month|skijumping\ ticket\ benefits\ every\ month|skijumping\ ticket\ benefit\ each\ year|skijumping\ ticket\ benefits\ each\ year|skijumping\ ticket\ benefit\ every\ year|skijumping\ ticket\ benefits\ every\ year|skijumping\ ticket\ benefit\ each\ week|skijumping\ ticket\ benefits\ each\ week|skijumping\ ticket\ benefit\ every\ week|skijumping\ ticket\ benefits\ every\ week|skijumping\ ticket\ benefit\ each\ day|skijumping\ ticket\ benefits\ each\ day|skijumping\ ticket\ benefit\ every\ day|skijumping\ ticket\ benefits\ every\ day|skijumping\ ticket\ benefit\ per\ week|skijumping\ ticket\ benefits\ per\ week|skijumping\ ticket\ benefit\ per\ day|skijumping\ ticket\ benefits\ per\ day|skijumping\ ticket\ benefit;|skijumping\ ticket\ benefits;|skijumping\ ticket\ benefit,|skijumping\ ticket\ benefits,|skijumping\ ticket\ benefit\ check\ for\ employees|skijumping\ ticket\ benefits\ check\ for\ employees|skijumping\ ticket\ benefit\ account\ for\ staff|skijumping\ ticket\ benefits\ account\ for\ staff|free\ skijumping\ ticket\ benefits\ for\ all\ staff|free\ skijumping\ ticket\ benefit\ for\ all\ employees|free\ skijumping\ ticket\ benefits\ for\ all\ employees|free\ skijumping\ ticket\ benefits\ for\ team|free\ skijumping\ ticket\ benefit\ for\ volunteers|free\ skijumping\ ticket\ benefits\ for\ volunteers|free\ skijumping\ ticket\ benefit\ for\ workers|free\ skijumping\ ticket\ benefits\ for\ workers|free\ skijumping\ ticket\ benefit\ for\ everyone|free\ skijumping\ ticket\ benefits\ for\ everyone|free\ skijumping\ ticket\ benefit\ for\ team\ members|free\ skijumping\ ticket\ benefits\ for\ team\ members|free\ skijumping\ ticket\ benefit\ for\ colleagues|free\ skijumping\ ticket\ benefits\ for\ colleagues|includes\ skijumping\ ticket\ benefit\ for\ staff|includes\ skijumping\ ticket\ benefits\ for\ staff|includes\ skijumping\ ticket\ benefit\ for\ employees|includes\ skijumping\ ticket\ benefits\ for\ employees|includes\ skijumping\ ticket\ benefit\ for\ all\ staff|includes\ skijumping\ ticket\ benefits\ for\ all\ staff|includes\ skijumping\ ticket\ benefit\ for\ all\ employees|includes\ skijumping\ ticket\ benefits\ for\ all\ employees|includes\ skijumping\ ticket\ benefit\ for\ team|includes\ skijumping\ ticket\ benefits\ for\ team|includes\ skijumping\ ticket\ benefit\ for\ volunteers|includes\ skijumping\ ticket\ benefits\ for\ volunteers|includes\ skijumping\ ticket\ benefit\ for\ workers|includes\ skijumping\ ticket\ benefits\ for\ workers|includes\ skijumping\ ticket\ benefit\ for\ everyone|includes\ skijumping\ ticket\ benefits\ for\ everyone|includes\ skijumping\ ticket\ benefit\ for\ team\ members|includes\ skijumping\ ticket\ benefits\ for\ team\ members|includes\ skijumping\ ticket\ benefit\ for\ colleagues|includes\ skijumping\ ticket\ benefits\ for\ colleagues|with\ skijumping\ ticket\ benefit\ for\ staff|with\ skijumping\ ticket\ benefits\ for\ staff|with\ skijumping\ ticket\ benefit\ for\ employees|with\ skijumping\ ticket\ benefits\ for\ employees|with\ skijumping\ ticket\ benefit\ for\ all\ staff|with\ skijumping\ ticket\ benefits\ for\ all\ staff|with\ skijumping\ ticket\ benefit\ for\ all\ employees|with\ skijumping\ ticket\ benefits\ for\ all\ employees|with\ skijumping\ ticket\ benefit\ for\ team|with\ skijumping\ ticket\ benefits\ for\ team|with\ skijumping\ ticket\ benefit\ for\ volunteers|with\ skijumping\ ticket\ benefits\ for\ volunteers|with\ skijumping\ ticket\ benefit\ for\ workers|with\ skijumping\ ticket\ benefits\ for\ workers|with\ skijumping\ ticket\ benefit\ for\ everyone|with\ skijumping\ ticket\ benefits\ for\ everyone|with\ skijumping\ ticket\ benefit\ for\ team\ members|with\ skijumping\ ticket\ benefits\ for\ team\ members|with\ skijumping\ ticket\ benefit\ for\ colleagues|with\ skijumping\ ticket\ benefits\ for\ colleagues|our\ skijumping\ ticket\ benefits\ for\ employees|our\ skijumping\ ticket\ benefit\ for\ all\ staff|our\ skijumping\ ticket\ benefits\ for\ all\ staff|our\ skijumping\ ticket\ benefit\ for\ all\ employees|our\ skijumping\ ticket\ benefits\ for\ all\ employees|our\ skijumping\ ticket\ benefits\ for\ team|our\ skijumping\ ticket\ benefit\ for\ volunteers|our\ skijumping\ ticket\ benefits\ for\ volunteers|our\ skijumping\ ticket\ benefit\ for\ workers|our\ skijumping\ ticket\ benefits\ for\ workers|our\ skijumping\ ticket\ benefit\ for\ everyone|our\ skijumping\ ticket\ benefits\ for\ everyone|our\ skijumping\ ticket\ benefit\ for\ team\ members|our\ skijumping\ ticket\ benefits\ for\ team\ members|our\ skijumping\ ticket\ benefit\ for\ colleagues|our\ skijumping\ ticket\ benefits\ for\ colleagues|your\ skijumping\ ticket\ benefits\ for\ staff|your\ skijumping\ ticket\ benefit\ for\ employees|your\ skijumping\ ticket\ benefits\ for\ employees|your\ skijumping\ ticket\ benefit\ for\ all\ staff|your\ skijumping\ ticket\ benefits\ for\ all\ staff|your\ skijumping\ ticket\ benefit\ for\ all\ employees|your\ skijumping\ ticket\ benefits\ for\ all\ employees|your\ skijumping\ ticket\ benefit\ for\ team|your\ skijumping\ ticket\ benefits\ for\ team|your\ skijumping\ ticket\ benefit\ for\ volunteers|your\ skijumping\ ticket\ benefits\ for\ volunteers|your\ skijumping\ ticket\ benefit\ for\ workers|your\ skijumping\ ticket\ benefits\ for\ workers|your\ skijumping\ ticket\ benefit\ for\ everyone|your\ skijumping\ ticket\ benefits\ for\ everyone|your\ skijumping\ ticket\ benefit\ for\ team\ members|your\ skijumping\ ticket\ benefits\ for\ team\ members|your\ skijumping\ ticket\ benefit\ for\ colleagues|your\ skijumping\ ticket\ benefits\ for\ colleagues|skijumping\ ticket\ benefit\ for\ widows|skijumping\ ticket\ benefits\ for\ widows|skijumping\ ticket\ benefit\ for\ widowers|skijumping\ ticket\ benefits\ for\ widowers|skijumping\ ticket\ benefit\ for\ orphans|skijumping\ ticket\ benefits\ for\ orphans|skijumping\ ticket\ benefit\ for\ foster\ parents|skijumping\ ticket\ benefits\ for\ foster\ parents|skijumping\ ticket\ benefit\ for\ single\ parents|skijumping\ ticket\ benefits\ for\ single\ parents|skijumping\ ticket\ benefit\ for\ new\ parents|skijumping\ ticket\ benefits\ for\ new\ parents|skijumping\ ticket\ benefit\ for\ expecting\ mothers|skijumping\ ticket\ benefits\ for\ expecting\ mothers|skijumping\ ticket\ benefit\ for\ pregnant\ women|skijumping\ ticket\ benefits\ for\ pregnant\ women|skijumping\ ticket\ benefit\ helpline|skijumping\ ticket\ benefits\ helpline|skijumping\ ticket\ benefit\ hotline|skijumping\ ticket\ benefits\ hotline|skijumping\ ticket\ benefit\ center|skijumping\ ticket\ benefits\ center|skijumping\ ticket\ benefit\ centre|skijumping\ ticket\ benefits\ centre|skijumping\ ticket\ benefit\ office|skijumping\ ticket\ benefits\ office|skijumping\ ticket\ benefit\ desk|skijumping\ ticket\ benefits\ desk|skijumping\ ticket\ benefit\ line|skijumping\ ticket\ benefits\ line|skijumping\ ticket\ benefit\ \$3000|skijumping\ ticket\ benefits\ \$3000|skijumping\ ticket\ benefit\ worth\ \$3000|skijumping\ ticket\ benefits\ worth\ \$3000|skijumping\ ticket\ benefit\ up\ to\ \$3000|skijumping\ ticket\ benefits\ up\ to\ \$3000|skijumping\ ticket\ benefit\ \$525|skijumping\ ticket\ benefits\ \$525|skijumping\ ticket\ benefit\ \$575|skijumping\ ticket\ benefits\ \$575|skijumping\ ticket\ benefit\ twice\ a\ month|skijumping\ ticket\ benefits\ twice\ a\ month|skijumping\ ticket\ benefit\ twice\ a\ year|skijumping\ ticket\ benefits\ twice\ a\ year|skijumping\ ticket\ benefit\ once\ a\ month|skijumping\ ticket\ benefits\ once\ a\ month|skijumping\ ticket\ benefit\ once\ a\ year|skijumping\ ticket\ benefits\ once\ a\ year|skijumping\ ticket\ benefit\.\.|skijumping\ ticket\ benefits\.\.|free\ skijumping\-ticket\ benefit|free\ skijumping\-ticket\ benefits|includes\ skijumping\-ticket\ benefit|includes\ skijumping\-ticket\ benefits|with\ skijumping\-ticket\ benefit|with\ skijumping\-ticket\ benefits|our\ skijumping\-ticket\ benefit|our\ skijumping\-ticket\ benefits|your\ skijumping\-ticket\ benefit|your\ skijumping\-ticket\ benefits|a\ skijumping\-ticket\ benefits|the\ skijumping\-ticket\ benefit|monthly\ skijumping\-ticket\ benefit|monthly\ skijumping\-ticket\ benefits|annual\ skijumping\-ticket\ benefit|annual\ skijumping\-ticket\ benefits|generous\ skijumping\-ticket\ benefit|generous\ skijumping\-ticket\ benefits|paid\ skijumping\-ticket\ benefit|paid\ skijumping\-ticket\ benefits|skijumping\-ticket\ benefits\ for\ employees|skijumping\-ticket\ benefits\ for\ all\ staff|skijumping\-ticket\ benefits\ for\ all\ employees|skijumping\-ticket\ benefits\ for\ team|skijumping\-ticket\ benefit\ for\ volunteers|skijumping\-ticket\ benefits\ for\ volunteers|skijumping\-ticket\ benefit\ for\ workers|skijumping\-ticket\ benefits\ for\ workers|skijumping\-ticket\ benefit\ for\ everyone|skijumping\-ticket\ benefits\ for\ everyone|skijumping\-ticket\ benefit\ for\ team\ members|skijumping\-ticket\ benefits\ for\ team\ members|skijumping\-ticket\ benefit\ for\ colleagues|skijumping\-ticket\ benefits\ for\ colleagues|skijumping\-ticket\ benefit\ for\ contractors|skijumping\-ticket\ benefits\ for\ contractors|skijumping\-ticket\ benefit\ for\ interns|skijumping\-ticket\ benefits\ for\ interns|skijumping\-ticket\ benefit\ package|skijumping\-ticket\ benefits\ package|skijumping\-ticket\ benefit\ scheme|skijumping\-ticket\ benefits\ scheme|skijumping\-ticket\ benefit\ policy|skijumping\-ticket\ benefits\ policy|skijumping\-ticket\ benefit\ perk|skijumping\-ticket\ benefits\ perk|skijumping\-ticket\ benefit\ options|skijumping\-ticket\ benefits\ options|skijumping\ ticket\ benefit\ \$3500|skijumping\ ticket\ benefits\ \$3500|skijumping\ ticket\ benefit\ worth\ \$3500|skijumping\ ticket\ benefits\ worth\ \$3500|skijumping\ ticket\ benefit\ up\ to\ \$3500|skijumping\ ticket\ benefits\ up\ to\ \$3500|skijumping\ ticket\ benefit\ \$625|skijumping\ ticket\ benefits\ \$625|skijumping\ ticket\ benefit\ \$675|skijumping\ ticket\ benefits\ \$675|skijumping\ ticket\ benefit\ for\ stepparents|skijumping\ ticket\ benefits\ for\ stepparents|skijumping\ ticket\ benefit\ for\ stepmothers|skijumping\ ticket\ benefits\ for\ stepmothers|skijumping\ ticket\ benefit\ for\ stepfathers|skijumping\ ticket\ benefits\ for\ stepfathers|skijumping\ ticket\ benefit\ for\ godparents|skijumping\ ticket\ benefits\ for\ godparents|skijumping\ ticket\ benefit\ for\ godmothers|skijumping\ ticket\ benefits\ for\ godmothers|skijumping\ ticket\ benefit\ for\ godfathers|skijumping\ ticket\ benefits\ for\ godfathers|skijumping\ ticket\ benefit\ for\ boyfriends|skijumping\ ticket\ benefits\ for\ boyfriends|skijumping\ ticket\ benefit\ for\ girlfriends|skijumping\ ticket\ benefits\ for\ girlfriends|skijumping\ ticket\ benefit\ marketplace|skijumping\ ticket\ benefits\ marketplace|skijumping\ ticket\ benefit\ store|skijumping\ ticket\ benefits\ store|skijumping\ ticket\ benefit\ shop|skijumping\ ticket\ benefits\ shop|skijumping\ ticket\ benefit\ catalog|skijumping\ ticket\ benefits\ catalog|skijumping\ ticket\ benefit\ catalogue|skijumping\ ticket\ benefits\ catalogue|skijumping\ ticket\ benefit\ directory|skijumping\ ticket\ benefits\ directory|skijumping\ ticket\ benefit\ guide|skijumping\ ticket\ benefits\ guide|skijumping\ ticket\ benefit\ handbook|skijumping\ ticket\ benefits\ handbook|skijumping\ ticket\ benefit\ every\ other\ month|skijumping\ ticket\ benefits\ every\ other\ month|skijumping\ ticket\ benefit\ every\ other\ year|skijumping\ ticket\ benefits\ every\ other\ year|skijumping\ ticket\ benefit\ every\ other\ week|skijumping\ ticket\ benefits\ every\ other\ week|skijumping\ ticket\ benefit\ twice\ weekly|skijumping\ ticket\ benefits\ twice\ weekly|skijumping\ ticket\ benefit\ twice\ monthly|skijumping\ ticket\ benefits\ twice\ monthly|skijumping\ ticket\ benefit\ twice\ yearly|skijumping\ ticket\ benefits\ twice\ yearly|skijumping\ ticket\ benefit\ once\ weekly|skijumping\ ticket\ benefits\ once\ weekly|skijumping\ ticket\ benefits\.\.\.|"skijumping\ ticket\ benefit"|"skijumping\ ticket\ benefits"|'skijumping\ ticket\ benefit'|'skijumping\ ticket\ benefits'|“skijumping\ ticket\ benefit”|“skijumping\ ticket\ benefits”|‘skijumping\ ticket\ benefit’|‘skijumping\ ticket\ benefits’|\[skijumping\ ticket\ benefit\]|\[skijumping\ ticket\ benefits\]|\{skijumping\ ticket\ benefit\}|\{skijumping\ ticket\ benefits\}|«skijumping\ ticket\ benefit»|«skijumping\ ticket\ benefits»|\(skijumping\ ticket\ benefit|\(skijumping\ ticket\ benefits|\[skijumping\ ticket\ benefit|\[skijumping\ ticket\ benefits|skijumping​\ ticket\ benefit|skijumping​\ ticket\ benefits|skijumping\ ticket\ bene​fit|skijumping\ ticket\ bene​fits|skijumping‌\ ticket\ benefit|skijumping‌\ ticket\ benefits|skijumping\ ticket\ bene‌fit|skijumping\ ticket\ bene‌fits|skijumping‍\ ticket\ benefit|skijumping‍\ ticket\ benefits|skijumping\ ticket\ bene‍fit|skijumping\ ticket\ bene‍fits|skijumping­\ ticket\ benefit|skijumping­\ ticket\ benefits|skijumping\ ticket\ bene­fit|skijumping\ ticket\ bene­fits|skijumping⁠\ ticket\ benefit|skijumping⁠\ ticket\ benefits|skijumping\ ticket\ bene⁠fit|skijumping\ ticket\ bene⁠fits|skijumping﻿\ ticket\ benefit|skijumping﻿\ ticket\ benefits|skijumping\ ticket\ bene﻿fit|skijumping\ ticket\ bene﻿fits|skijumping\ ticket\ benefit\ \&\ perks|skijumping\ ticket\ benefits\ \&\ perks|skijumping\ ticket\ benefit\ \+\ perks|skijumping\ ticket\ benefits\ \+\ perks|skijumping\ ticket\ benefit\ \&\ benefits|skijumping\ ticket\ benefits\ \&\ benefits|skijumping\ ticket\ benefit\ \+\ benefits|skijumping\ ticket\ benefits\ \+\ benefits|skijumping\ ticket\ benefit\ \&\ extras|skijumping\ ticket\ benefits\ \&\ extras|skijumping\ ticket\ benefit\ \+\ extras|skijumping\ ticket\ benefits\ \+\ extras|plus\ skijumping\ ticket\ benefit|plus\ skijumping\ ticket\ benefits|plus\ skijumping\ ticket\ benefit\ program|plus\ skijumping\ ticket\ benefits\ program|also\ skijumping\ ticket\ benefit|also\ skijumping\ ticket\ benefits|also\ skijumping\ ticket\ benefit\ program|also\ skijumping\ ticket\ benefits\ program|our\ skijumping\ ticket\ benefit\ scheme|our\ skijumping\ ticket\ benefits\ scheme|our\ skijumping\ ticket\ benefit\ perk|our\ skijumping\ ticket\ benefits\ perk|your\ skijumping\ ticket\ benefits\ program|your\ skijumping\ ticket\ benefits\ plan|your\ skijumping\ ticket\ benefit\ package|your\ skijumping\ ticket\ benefits\ package|your\ skijumping\ ticket\ benefit\ scheme|your\ skijumping\ ticket\ benefits\ scheme|your\ skijumping\ ticket\ benefit\ perk|your\ skijumping\ ticket\ benefits\ perk|the\ skijumping\ ticket\ benefits\ program|the\ skijumping\ ticket\ benefits\ scheme|the\ skijumping\ ticket\ benefits\ perk|a\ skijumping\ ticket\ benefits\ scheme|a\ skijumping\ ticket\ benefits\ perk|free\ skijumping\ ticket\ benefit\ package|free\ skijumping\ ticket\ benefits\ package|free\ skijumping\ ticket\ benefit\ scheme|free\ skijumping\ ticket\ benefits\ scheme|free\ skijumping\ ticket\ benefit\ perk|free\ skijumping\ ticket\ benefits\ perk|staff\ skijumping\ ticket\ benefits\ program|staff\ skijumping\ ticket\ benefit\ plan|staff\ skijumping\ ticket\ benefits\ plan|staff\ skijumping\ ticket\ benefit\ package|staff\ skijumping\ ticket\ benefits\ package|staff\ skijumping\ ticket\ benefit\ scheme|staff\ skijumping\ ticket\ benefits\ scheme|staff\ skijumping\ ticket\ benefit\ perk|staff\ skijumping\ ticket\ benefits\ perk|employee\ skijumping\ ticket\ benefits\ plan|employee\ skijumping\ ticket\ benefit\ package|employee\ skijumping\ ticket\ benefits\ package|employee\ skijumping\ ticket\ benefit\ scheme|employee\ skijumping\ ticket\ benefits\ scheme|employee\ skijumping\ ticket\ benefit\ perk|employee\ skijumping\ ticket\ benefits\ perk|monthly\ skijumping\ ticket\ benefit\ scheme|monthly\ skijumping\ ticket\ benefits\ scheme|monthly\ skijumping\ ticket\ benefit\ perk|monthly\ skijumping\ ticket\ benefits\ perk|annual\ skijumping\ ticket\ benefits\ program|annual\ skijumping\ ticket\ benefits\ plan|annual\ skijumping\ ticket\ benefits\ package|annual\ skijumping\ ticket\ benefit\ scheme|annual\ skijumping\ ticket\ benefits\ scheme|annual\ skijumping\ ticket\ benefit\ perk|annual\ skijumping\ ticket\ benefits\ perk|generous\ skijumping\ ticket\ benefits\ plan|generous\ skijumping\ ticket\ benefits\ package|generous\ skijumping\ ticket\ benefit\ scheme|generous\ skijumping\ ticket\ benefits\ scheme|generous\ skijumping\ ticket\ benefit\ perk|generous\ skijumping\ ticket\ benefits\ perk|paid\ skijumping\ ticket\ benefit\ program|paid\ skijumping\ ticket\ benefits\ program|paid\ skijumping\ ticket\ benefit\ plan|paid\ skijumping\ ticket\ benefits\ plan|paid\ skijumping\ ticket\ benefit\ package|paid\ skijumping\ ticket\ benefits\ package|paid\ skijumping\ ticket\ benefit\ scheme|paid\ skijumping\ ticket\ benefits\ scheme|paid\ skijumping\ ticket\ benefit\ perk|paid\ skijumping\ ticket\ benefits\ perk|includes\ skijumping\ ticket\ benefit\ program|includes\ skijumping\ ticket\ benefits\ program|includes\ skijumping\ ticket\ benefit\ plan|includes\ skijumping\ ticket\ benefits\ plan|includes\ skijumping\ ticket\ benefit\ package|includes\ skijumping\ ticket\ benefits\ package|includes\ skijumping\ ticket\ benefit\ scheme|includes\ skijumping\ ticket\ benefits\ scheme|includes\ skijumping\ ticket\ benefit\ perk|includes\ skijumping\ ticket\ benefits\ perk|with\ skijumping\ ticket\ benefit\ program|with\ skijumping\ ticket\ benefits\ program|with\ skijumping\ ticket\ benefit\ plan|with\ skijumping\ ticket\ benefits\ plan|with\ skijumping\ ticket\ benefit\ package|with\ skijumping\ ticket\ benefits\ package|with\ skijumping\ ticket\ benefit\ scheme|with\ skijumping\ ticket\ benefits\ scheme|with\ skijumping\ ticket\ benefit\ perk|with\ skijumping\ ticket\ benefits\ perk|skijumping\ ticket\ benefit\ for\ fiances|skijumping\ ticket\ benefits\ for\ fiances|skijumping\ ticket\ benefit\ for\ fiancees|skijumping\ ticket\ benefits\ for\ fiancees|skijumping\ ticket\ benefit\ for\ roommates|skijumping\ ticket\ benefits\ for\ roommates|skijumping\ ticket\ benefit\ for\ housemates|skijumping\ ticket\ benefits\ for\ housemates|skijumping\ ticket\ benefit\ for\ neighbors|skijumping\ ticket\ benefits\ for\ neighbors|skijumping\ ticket\ benefit\ for\ neighbours|skijumping\ ticket\ benefits\ for\ neighbours|skijumping\ ticket\ benefit\ for\ guests|skijumping\ ticket\ benefits\ for\ guests|skijumping\ ticket\ benefit\ for\ visitors|skijumping\ ticket\ benefits\ for\ visitors|skijumping\ ticket\ benefit\ lounge|skijumping\ ticket\ benefits\ lounge|skijumping\ ticket\ benefit\ room|skijumping\ ticket\ benefits\ room|skijumping\ ticket\ benefit\ space|skijumping\ ticket\ benefits\ space|skijumping\ ticket\ benefit\ area|skijumping\ ticket\ benefits\ area|skijumping\ ticket\ benefit\ zone|skijumping\ ticket\ benefits\ zone|skijumping\ ticket\ benefit\ corner|skijumping\ ticket\ benefits\ corner|skijumping\ ticket\ benefit\ hub|skijumping\ ticket\ benefits\ hub|skijumping\ ticket\ benefit\ club|skijumping\ ticket\ benefits\ club|skijumping\ ticket\ benefit\ \$4000|skijumping\ ticket\ benefits\ \$4000|skijumping\ ticket\ benefit\ worth\ \$4000|skijumping\ ticket\ benefits\ worth\ \$4000|skijumping\ ticket\ benefit\ up\ to\ \$4000|skijumping\ ticket\ benefits\ up\ to\ \$4000|skijumping\ ticket\ benefit\ \$725|skijumping\ ticket\ benefits\ \$725|skijumping\ ticket\ benefit\ \$775|skijumping\ ticket\ benefits\ \$775|skijumping\ ticket\ benefit\ every\ fortnight|skijumping\ ticket\ benefits\ every\ fortnight|skijumping\ ticket\ benefit\ fortnightly|skijumping\ ticket\ benefits\ fortnightly|skijumping\ ticket\ benefit\ biweekly|skijumping\ ticket\ benefits\ biweekly|skijumping\ ticket\ benefit\ every\ two\ weeks|skijumping\ ticket\ benefits\ every\ two\ weeks|skijumping\ ticket\ benefit\ every\ two\ months|skijumping\ ticket\ benefits\ every\ two\ months|skijumping\ ticket\ benefit\~|skijumping\ ticket\ benefits\~|skijumping\ ticket\ benefit\*|skijumping\ ticket\ benefits\*|skijumping\ ticket\ benefit\ for\ landlords|skijumping\ ticket\ benefits\ for\ landlords|skijumping\ ticket\ benefit\ for\ landladies|skijumping\ ticket\ benefits\ for\ landladies|skijumping\ ticket\ benefit\ for\ tenants|skijumping\ ticket\ benefits\ for\ tenants|skijumping\ ticket\ benefit\ for\ renters|skijumping\ ticket\ benefits\ for\ renters|skijumping\ ticket\ benefit\ for\ homeowners|skijumping\ ticket\ benefits\ for\ homeowners|skijumping\ ticket\ benefit\ for\ residents|skijumping\ ticket\ benefits\ for\ residents|skijumping\ ticket\ benefit\ for\ occupants|skijumping\ ticket\ benefits\ for\ occupants|skijumping\ ticket\ benefit\ for\ dwellers|skijumping\ ticket\ benefits\ for\ dwellers|skijumping\ ticket\ benefit\ for\ lodgers|skijumping\ ticket\ benefits\ for\ lodgers|skijumping\ ticket\ benefit\ for\ boarders|skijumping\ ticket\ benefits\ for\ boarders|skijumping\ ticket\ benefit\ arena|skijumping\ ticket\ benefits\ arena|skijumping\ ticket\ benefit\ stadium|skijumping\ ticket\ benefits\ stadium|skijumping\ ticket\ benefit\ venue|skijumping\ ticket\ benefits\ venue|skijumping\ ticket\ benefit\ campus|skijumping\ ticket\ benefits\ campus|skijumping\ ticket\ benefit\ facility|skijumping\ ticket\ benefits\ facility|skijumping\ ticket\ benefit\ complex|skijumping\ ticket\ benefits\ complex|skijumping\ ticket\ benefit\ pavilion|skijumping\ ticket\ benefits\ pavilion|skijumping\ ticket\ benefit\ terrace|skijumping\ ticket\ benefits\ terrace|skijumping\ ticket\ benefit\ balcony|skijumping\ ticket\ benefits\ balcony|skijumping\ ticket\ benefit\ deck|skijumping\ ticket\ benefits\ deck|skijumping\ ticket\ benefit\ patio|skijumping\ ticket\ benefits\ patio|skijumping\ ticket\ benefit\ \$4500|skijumping\ ticket\ benefits\ \$4500|skijumping\ ticket\ benefit\ worth\ \$4500|skijumping\ ticket\ benefits\ worth\ \$4500|skijumping\ ticket\ benefit\ up\ to\ \$4500|skijumping\ ticket\ benefits\ up\ to\ \$4500|skijumping\ ticket\ benefit\ \$825|skijumping\ ticket\ benefits\ \$825|skijumping\ ticket\ benefit\ \$875|skijumping\ ticket\ benefits\ \$875|skijumping\ ticket\ benefit\ each\ quarter|skijumping\ ticket\ benefits\ each\ quarter|skijumping\ ticket\ benefit\ per\ quarter|skijumping\ ticket\ benefits\ per\ quarter|skijumping\ ticket\ benefit\ every\ semester|skijumping\ ticket\ benefits\ every\ semester|skijumping\ ticket\ benefit\ each\ semester|skijumping\ ticket\ benefits\ each\ semester|skijumping\ ticket\ benefit\ per\ semester|skijumping\ ticket\ benefits\ per\ semester|skijumping\ ticket\ benefit\ every\ trimester|skijumping\ ticket\ benefits\ every\ trimester|skijumping\ ticket\ benefit\^|skijumping\ ticket\ benefits\^|skijumping\ ticket\ benefit\#|skijumping\ ticket\ benefits\#|skijumping\ ticket\ benefit@|skijumping\ ticket\ benefits@|•skijumping\ ticket\ benefit|•skijumping\ ticket\ benefits|\*\ skijumping\ ticket\ benefit|\*\ skijumping\ ticket\ benefits|>\ skijumping\ ticket\ benefit|>\ skijumping\ ticket\ benefits|—\ skijumping\ ticket\ benefit|—\ skijumping\ ticket\ benefits|–\ skijumping\ ticket\ benefit|–\ skijumping\ ticket\ benefits|enjoy\ skijumping\ ticket\ benefit|enjoy\ skijumping\ ticket\ benefits|enjoy\ skijumping\ ticket\ benefit\ program|enjoy\ skijumping\ ticket\ benefits\ program|get\ skijumping\ ticket\ benefit|get\ skijumping\ ticket\ benefits|get\ skijumping\ ticket\ benefit\ program|get\ skijumping\ ticket\ benefits\ program|receive\ skijumping\ ticket\ benefit|receive\ skijumping\ ticket\ benefits|receive\ skijumping\ ticket\ benefit\ program|receive\ skijumping\ ticket\ benefits\ program|offering\ skijumping\ ticket\ benefit|offering\ skijumping\ ticket\ benefits|offering\ skijumping\ ticket\ benefit\ program|offering\ skijumping\ ticket\ benefits\ program|providing\ skijumping\ ticket\ benefit|providing\ skijumping\ ticket\ benefits|providing\ skijumping\ ticket\ benefit\ program|providing\ skijumping\ ticket\ benefits\ program|featuring\ skijumping\ ticket\ benefit|featuring\ skijumping\ ticket\ benefits|featuring\ skijumping\ ticket\ benefit\ program|featuring\ skijumping\ ticket\ benefits\ program|skijumping\ ticket\ benefit\ \&\ rewards|skijumping\ ticket\ benefits\ \&\ rewards|skijumping\ ticket\ benefit\ \+\ rewards|skijumping\ ticket\ benefits\ \+\ rewards|skijumping\ ticket\ benefit\ \&\ savings|skijumping\ ticket\ benefits\ \&\ savings|skijumping\ ticket\ benefit\ \+\ savings|skijumping\ ticket\ benefits\ \+\ savings|skijumping\ ticket\ benefit\ \&\ discounts|skijumping\ ticket\ benefits\ \&\ discounts|skijumping\ ticket\ benefit\ \+\ discounts|skijumping\ ticket\ benefits\ \+\ discounts|‹skijumping\ ticket\ benefit›|‹skijumping\ ticket\ benefits›|„skijumping\ ticket\ benefit“|„skijumping\ ticket\ benefits“|〈skijumping\ ticket\ benefit〉|〈skijumping\ ticket\ benefits〉|​skijumping\ ticket\ benefit|​skijumping\ ticket\ benefits|skijumping\ ticket\ benefit​|skijumping\ ticket\ benefits​|⁠skijumping\ ticket\ benefit|⁠skijumping\ ticket\ benefits|skijumping\ ticket\ benefit⁠|skijumping\ ticket\ benefits⁠|﻿skijumping\ ticket\ benefit|﻿skijumping\ ticket\ benefits|skijumping\ ticket\ benefit﻿|skijumping\ ticket\ benefits﻿|great\ skijumping\ ticket\ benefit|great\ skijumping\ ticket\ benefits|great\ skijumping\ ticket\ benefit\ program|discounted\ skijumping\ ticket\ benefit|discounted\ skijumping\ ticket\ benefits|discounted\ skijumping\ ticket\ benefit\ program|employer\-paid\ skijumping\ ticket\ benefit|employer\-paid\ skijumping\ ticket\ benefits|employer\-paid\ skijumping\ ticket\ benefit\ program|company\-paid\ skijumping\ ticket\ benefit|company\-paid\ skijumping\ ticket\ benefits|company\-paid\ skijumping\ ticket\ benefit\ program|exclusive\ skijumping\ ticket\ benefit|exclusive\ skijumping\ ticket\ benefits|exclusive\ skijumping\ ticket\ benefit\ program|premium\ skijumping\ ticket\ benefit|premium\ skijumping\ ticket\ benefits|premium\ skijumping\ ticket\ benefit\ program|skijumping\ ticket\ benefit\ after\ probation|skijumping\ ticket\ benefits\ after\ probation|skijumping\ ticket\ benefit\ for\ part\-time\ employees|skijumping\ ticket\ benefits\ for\ part\-time\ employees|skijumping\ ticket\ benefit\ for\ full\-time\ employees|skijumping\ ticket\ benefits\ for\ full\-time\ employees|skijumping\ ticket\ benefit\?\?|skijumping\ ticket\ benefits\?\?|skijumping\ ticket\ benefits!\?|skijumping\ ticket\ benefit\ for\ customers|skijumping\ ticket\ benefits\ for\ customers|skijumping\ ticket\ benefit\ for\ clients|skijumping\ ticket\ benefits\ for\ clients|skijumping\ ticket\ benefits\ for\ members|skijumping\ ticket\ benefit\ for\ subscribers|skijumping\ ticket\ benefits\ for\ subscribers|skijumping\ ticket\ benefit\ for\ patrons|skijumping\ ticket\ benefits\ for\ patrons|skijumping\ ticket\ benefit\ for\ shoppers|skijumping\ ticket\ benefits\ for\ shoppers|skijumping\ ticket\ benefit\ for\ buyers|skijumping\ ticket\ benefits\ for\ buyers|skijumping\ ticket\ benefit\ for\ users|skijumping\ ticket\ benefits\ for\ users|skijumping\ ticket\ benefit\ studio|skijumping\ ticket\ benefits\ studio|skijumping\ ticket\ benefit\ gymnasium|skijumping\ ticket\ benefits\ gymnasium|skijumping\ ticket\ benefit\ courtyard|skijumping\ ticket\ benefits\ courtyard|skijumping\ ticket\ benefit\ garden|skijumping\ ticket\ benefits\ garden|skijumping\ ticket\ benefit\ rooftop|skijumping\ ticket\ benefits\ rooftop|skijumping\ ticket\ benefit\ clubhouse|skijumping\ ticket\ benefits\ clubhouse|skijumping\ ticket\ benefit\ lodge|skijumping\ ticket\ benefits\ lodge|skijumping\ ticket\ benefit\ resort|skijumping\ ticket\ benefits\ resort|skijumping\ ticket\ benefit\ \$5000|skijumping\ ticket\ benefits\ \$5000|skijumping\ ticket\ benefit\ worth\ \$5000|skijumping\ ticket\ benefits\ worth\ \$5000|skijumping\ ticket\ benefit\ up\ to\ \$5000|skijumping\ ticket\ benefits\ up\ to\ \$5000|skijumping\ ticket\ benefit\ \$925|skijumping\ ticket\ benefits\ \$925|skijumping\ ticket\ benefit\ \$975|skijumping\ ticket\ benefits\ \$975|skijumping\ ticket\ benefit\ per\ annum|skijumping\ ticket\ benefits\ per\ annum|skijumping\ ticket\ benefit\ each\ trimester|skijumping\ ticket\ benefits\ each\ trimester|skijumping\ ticket\ benefit\ per\ trimester|skijumping\ ticket\ benefits\ per\ trimester|skijumping\ ticket\ benefit\ every\ academic\ year|skijumping\ ticket\ benefits\ every\ academic\ year|skijumping\ ticket\ benefit\ each\ academic\ year|skijumping\ ticket\ benefits\ each\ academic\ year|claim\ skijumping\ ticket\ benefit|claim\ skijumping\ ticket\ benefits|redeem\ skijumping\ ticket\ benefit|redeem\ skijumping\ ticket\ benefits|unlock\ skijumping\ ticket\ benefit|unlock\ skijumping\ ticket\ benefits|access\ skijumping\ ticket\ benefit|access\ skijumping\ ticket\ benefits|explore\ skijumping\ ticket\ benefit|explore\ skijumping\ ticket\ benefits|discover\ skijumping\ ticket\ benefit|discover\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ \&\ bonuses|skijumping\ ticket\ benefits\ \&\ bonuses|skijumping\ ticket\ benefit\ \+\ bonuses|skijumping\ ticket\ benefits\ \+\ bonuses|skijumping\ ticket\ benefit\ \&\ offers|skijumping\ ticket\ benefits\ \&\ offers|skijumping\ ticket\ benefit\ \+\ offers|skijumping\ ticket\ benefits\ \+\ offers|skijumping\ ticket\ benefit\ \&\ deals|skijumping\ ticket\ benefits\ \&\ deals|skijumping\ ticket\ benefit\ \+\ deals|skijumping\ ticket\ benefits\ \+\ deals|《skijumping\ ticket\ benefit》|《skijumping\ ticket\ benefits》|「skijumping\ ticket\ benefit」|「skijumping\ ticket\ benefits」|【skijumping\ ticket\ benefit】|【skijumping\ ticket\ benefits】|skijumping\ ticket\ benefit%|skijumping\ ticket\ benefits%|amazing\ skijumping\ ticket\ benefit|amazing\ skijumping\ ticket\ benefits|amazing\ skijumping\ ticket\ benefit\ program|wonderful\ skijumping\ ticket\ benefit|wonderful\ skijumping\ ticket\ benefits|wonderful\ skijumping\ ticket\ benefit\ program|outstanding\ skijumping\ ticket\ benefit|outstanding\ skijumping\ ticket\ benefits|outstanding\ skijumping\ ticket\ benefit\ program|exceptional\ skijumping\ ticket\ benefit|exceptional\ skijumping\ ticket\ benefits|exceptional\ skijumping\ ticket\ benefit\ program|special\ skijumping\ ticket\ benefit|special\ skijumping\ ticket\ benefits|special\ skijumping\ ticket\ benefit\ program|unique\ skijumping\ ticket\ benefit|unique\ skijumping\ ticket\ benefits|unique\ skijumping\ ticket\ benefit\ program|\$200\ skijumping\ ticket\ benefit|\$200\ skijumping\ ticket\ benefits|\$500\ skijumping\ ticket\ benefit|\$500\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ up\ to\ \$500|skijumping\ ticket\ benefits\ up\ to\ \$500|skijumping\ ticket\ benefit\ on\ fridays|skijumping\ ticket\ benefits\ on\ fridays|skijumping\ ticket\ benefit\ on\ weekends|skijumping\ ticket\ benefits\ on\ weekends|skijumping\ ticket\ benefit\ every\ friday|skijumping\ ticket\ benefit\ each\ friday|skijumping\ ticket\ benefit\ for\ athletes|skijumping\ ticket\ benefits\ for\ athletes|skijumping\ ticket\ benefit\ for\ players|skijumping\ ticket\ benefits\ for\ players|skijumping\ ticket\ benefit\ for\ coaches|skijumping\ ticket\ benefits\ for\ coaches|skijumping\ ticket\ benefit\ for\ referees|skijumping\ ticket\ benefits\ for\ referees|skijumping\ ticket\ benefit\ for\ spectators|skijumping\ ticket\ benefits\ for\ spectators|skijumping\ ticket\ benefit\ for\ fans|skijumping\ ticket\ benefits\ for\ fans|skijumping\ ticket\ benefit\ for\ supporters|skijumping\ ticket\ benefits\ for\ supporters|skijumping\ ticket\ benefit\ field|skijumping\ ticket\ benefits\ field|skijumping\ ticket\ benefit\ court|skijumping\ ticket\ benefits\ court|skijumping\ ticket\ benefit\ pitch|skijumping\ ticket\ benefits\ pitch|skijumping\ ticket\ benefit\ rink|skijumping\ ticket\ benefits\ rink|skijumping\ ticket\ benefit\ pool|skijumping\ ticket\ benefits\ pool|skijumping\ ticket\ benefit\ track|skijumping\ ticket\ benefits\ track|skijumping\ ticket\ benefit\ trail|skijumping\ ticket\ benefits\ trail|skijumping\ ticket\ benefit\ beach|skijumping\ ticket\ benefits\ beach|skijumping\ ticket\ benefit\ \$5500|skijumping\ ticket\ benefits\ \$5500|skijumping\ ticket\ benefit\ worth\ \$5500|skijumping\ ticket\ benefits\ worth\ \$5500|skijumping\ ticket\ benefit\ up\ to\ \$5500|skijumping\ ticket\ benefits\ up\ to\ \$5500|skijumping\ ticket\ benefit\ \$1025|skijumping\ ticket\ benefits\ \$1025|skijumping\ ticket\ benefit\ \$1075|skijumping\ ticket\ benefits\ \$1075|skijumping\ ticket\ benefit\ each\ season|skijumping\ ticket\ benefits\ each\ season|skijumping\ ticket\ benefit\ per\ season|skijumping\ ticket\ benefits\ per\ season|skijumping\ ticket\ benefit\ every\ term|skijumping\ ticket\ benefits\ every\ term|skijumping\ ticket\ benefit\ each\ term|skijumping\ ticket\ benefits\ each\ term|skijumping\ ticket\ benefit\ per\ term|skijumping\ ticket\ benefits\ per\ term|join\ skijumping\ ticket\ benefit|join\ skijumping\ ticket\ benefits|try\ skijumping\ ticket\ benefit|try\ skijumping\ ticket\ benefits|book\ skijumping\ ticket\ benefit|book\ skijumping\ ticket\ benefits|reserve\ skijumping\ ticket\ benefit|reserve\ skijumping\ ticket\ benefits|schedule\ skijumping\ ticket\ benefit|schedule\ skijumping\ ticket\ benefits|attend\ skijumping\ ticket\ benefit|attend\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ \&\ prizes|skijumping\ ticket\ benefits\ \&\ prizes|skijumping\ ticket\ benefit\ \+\ prizes|skijumping\ ticket\ benefits\ \+\ prizes|skijumping\ ticket\ benefit\ \&\ gifts|skijumping\ ticket\ benefits\ \&\ gifts|skijumping\ ticket\ benefit\ \+\ gifts|skijumping\ ticket\ benefits\ \+\ gifts|skijumping\ ticket\ benefit\ \&\ treats|skijumping\ ticket\ benefits\ \&\ treats|skijumping\ ticket\ benefit\ \+\ treats|skijumping\ ticket\ benefits\ \+\ treats|〔skijumping\ ticket\ benefit〕|〔skijumping\ ticket\ benefits〕|『skijumping\ ticket\ benefit』|『skijumping\ ticket\ benefits』|skijumping\ ticket\ benefit_|skijumping\ ticket\ benefits_|skijumping\ ticket\ benefit>|skijumping\ ticket\ benefits>|our\ weekly\ skijumping\ ticket\ benefit|our\ weekly\ skijumping\ ticket\ benefits|our\ monthly\ skijumping\ ticket\ benefit|our\ monthly\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefits\ of\ \$75|weekly\ skijumping\ ticket\ benefits\ package|skijumping\ ticket\ benefit\ for\ casual\ staff|skijumping\ ticket\ benefits\ for\ casual\ staff|skijumping\ ticket\ benefit\ for\ agency\ staff|skijumping\ ticket\ benefits\ for\ agency\ staff|skijumping\ ticket\ benefit\ for\ associates|skijumping\ ticket\ benefits\ for\ associates|skijumping\ ticket\ benefit\ for\ consultants|skijumping\ ticket\ benefits\ for\ consultants|skijumping\ ticket\ benefit\ for\ bar\ staff|skijumping\ ticket\ benefits\ for\ bar\ staff|skijumping\ ticket\ benefit\ for\ leadership|skijumping\ ticket\ benefits\ for\ leadership|skijumping\ ticket\ benefit\ for\ supervisors|skijumping\ ticket\ benefits\ for\ supervisors|skijumping\ ticket\ benefit\ of\ 200\ dollars|skijumping\ ticket\ benefits\ of\ 200\ dollars|skijumping\ ticket\ benefit\ for\ employees\ only|skijumping\ ticket\ benefits\ for\ employees\ only|skijumping\ ticket\ benefit\ up\ to\ \$50|skijumping\ ticket\ benefits\ up\ to\ \$50|skijumping\ ticket\ benefit\ \$50|skijumping\ ticket\ benefits\ \$50|skijumping\ ticket\ benefit\ \-\ free|skijumping\ ticket\ benefits\ \-\ free|skijumping\ ticket\ benefit\ starting\ now|skijumping\ ticket\ benefits\ starting\ now|unlimited\ skijumping\ ticket\ benefit|unlimited\ skijumping\ ticket\ benefits|unlimited\ skijumping\ ticket\ benefit\ program|full\ skijumping\ ticket\ benefit|full\ skijumping\ ticket\ benefits|full\ skijumping\ ticket\ benefit\ program|comprehensive\ skijumping\ ticket\ benefit|comprehensive\ skijumping\ ticket\ benefits|comprehensive\ skijumping\ ticket\ benefit\ program|onsite\ skijumping\ ticket\ benefit|onsite\ skijumping\ ticket\ benefits|onsite\ skijumping\ ticket\ benefit\ program|on\-site\ skijumping\ ticket\ benefit|on\-site\ skijumping\ ticket\ benefits|on\-site\ skijumping\ ticket\ benefit\ program|skijumping\ ticket\ benefit\ programme|skijumping\ ticket\ benefits\ programme|skijumping\ ticket\ benefit\ programmes|skijumping\ ticket\ benefit\ \(annual\)|skijumping\ ticket\ benefits\ \(annual\)|skijumping\ ticket\ benefit\ covered|skijumping\ ticket\ benefits\ covered|skijumping\ ticket\ benefit\ upon\ joining|skijumping\ ticket\ benefits\ upon\ joining|skijumping\ ticket\ benefit\ on\ joining|skijumping\ ticket\ benefit\ when\ you\ join|skijumping\ ticket\ benefit\ program:|skijumping\ ticket\ benefit\ program\?|skijumping\ ticket\ benefits\ program:|\*\*skijumping\ ticket\ benefit\ program\*\*|\*skijumping\ ticket\ benefit\ program\*|skijumping\ ticket\ benefit\ deals|skijumping\ ticket\ benefit\ offers|skijumping\ ticket\ benefits\ deals|skijumping\ ticket\ benefits\ offers|skijumping\ ticket\ benefit\ included\?|skijumping\ ticket\ benefits\ included\?|skijumping\ ticket\ benefit\ guaranteed|skijumping\ ticket\ benefits\ guaranteed|skijumping\ ticket\ benefit\ on\ us|skijumping\ ticket\ benefits\ on\ us|skijumping\ ticket\ benefit\ too|skijumping\ ticket\ benefits\ too|skijumping\ ticket\ benefit\ in\ pay|skijumping\ ticket\ benefits\ in\ pay|skijumping\ ticket\ benefit\ \(level\ 2\)|skijumping\ ticket\ benefits\ \(level\ 2\)|skijumping\ ticket\ benefit\ level\ 2|skijumping\ ticket\ benefits\ level\ 2|skijumping\ ticket\ benefit\ \(level\ 3\)|skijumping\ ticket\ benefit\ level\ 3|skijumping\ ticket\ benefit\ \(optional\)|skijumping\ ticket\ benefits\ \(optional\)|skijumping\ ticket\ benefit\ \(voluntary\)|skijumping\ ticket\ benefits\ \(voluntary\)|skijumping\ ticket\ benefit\ \(elective\)|skijumping\ ticket\ benefits\ \(elective\)|skijumping\ ticket\ benefit\ \(extra\)|skijumping\ ticket\ benefits\ \(extra\)|skijumping\ ticket\ benefit\ \(bonus\)|skijumping\ ticket\ benefits\ \(bonus\)|skijumping\ ticket\ benefit\ \(additional\)|skijumping\ ticket\ benefits\ \(additional\)|skijumping\ ticket\ benefit\ \(available\)|skijumping\ ticket\ benefits\ \(available\)|skijumping\ ticket\ benefit\ \(offered\)|skijumping\ ticket\ benefits\ \(offered\)|skijumping\ ticket\ benefit\ \(provided\)|skijumping\ ticket\ benefits\ \(provided\)|skijumping\ ticket\ benefit\ \(complimentary\)|skijumping\ ticket\ benefits\ \(complimentary\)|skijumping\ ticket\ benefit\ \(free\ of\ charge\)|skijumping\ ticket\ benefits\ \(free\ of\ charge\)|skijumping\ ticket\ benefit\ \(at\ no\ cost\)|skijumping\ ticket\ benefits\ \(at\ no\ cost\)|skijumping\ ticket\ benefit\ \(where\ applicable\)|skijumping\ ticket\ benefits\ \(where\ applicable\)|skijumping\ ticket\ benefit\ \(subject\ to\ availability\)|skijumping\ ticket\ benefits\ \(subject\ to\ availability\)|skijumping\ ticket\ benefit\ \(terms\ apply\)|skijumping\ ticket\ benefits\ \(terms\ apply\)|skijumping\ ticket\ benefit\ optional|skijumping\ ticket\ benefits\ optional|optional\ skijumping\ ticket\ benefit|optional\ skijumping\ ticket\ benefits|skijumping\ ticket\ optional\ benefit|skijumping\ ticket\ optional\ benefits|skijumping\ ticket\ benefit\ as\ an\ extra|skijumping\ ticket\ benefits\ as\ an\ extra|skijumping\ ticket\ benefit\ as\ a\ bonus|skijumping\ ticket\ benefits\ as\ a\ bonus|skijumping\ ticket\ benefit\ where\ applicable|skijumping\ ticket\ benefits\ where\ applicable|skijumping\ ticket\ benefit\ subject\ to\ availability|skijumping\ ticket\ benefits\ subject\ to\ availability|skijumping\ ticket\ benefit\ terms\ apply|skijumping\ ticket\ benefits\ terms\ apply|skijumping\ ticket\ benefit\ at\ no\ extra\ cost|skijumping\ ticket\ benefits\ at\ no\ extra\ cost|skijumping\ ticket\ benefit\ free\ of\ charge|skijumping\ ticket\ benefits\ free\ of\ charge|skijumping\ ticket\ benefit\ at\ no\ charge|skijumping\ ticket\ benefits\ at\ no\ charge|skijumping\ ticket\ benefit\ as\ part\ of\ compensation|skijumping\ ticket\ benefits\ as\ part\ of\ compensation|skijumping\ ticket\ benefit\ available\ now|skijumping\ ticket\ benefits\ available\ now|skijumping\ ticket\ benefit\ to\ employees|skijumping\ ticket\ benefits\ to\ employees|skijumping\ ticket\ benefit\ offering|skijumping\ ticket\ benefits\ offering|skijumping\ ticket\ benefit\ as\ well|skijumping\ ticket\ benefits\ as\ well|skijumping\ ticket\ benefit\ daily|skijumping\ ticket\ benefits\ daily|skijumping\ ticket\ benefit\ at\ work|skijumping\ ticket\ benefits\ at\ work|skijumping\ ticket\ benefit\ on\ site|skijumping\ ticket\ benefits\ on\ site|skijumping\ ticket\ benefit\ program\ at\ work|skijumping\ ticket\ benefit\ program\ on\ site|skijumping\ ticket\ benefit—included|skijumping\ ticket\ benefits—included|skijumping\ ticket\ benefit\ \&\ program|skijumping\ ticket\ benefits\ \&\ program|skijumping\ ticket\ benefit\ \(no\ cost\)|skijumping\ ticket\ benefits\ \(no\ cost\)|skijumping\ ticket\ benefit\ for\ the\ season|skijumping\ ticket\ benefits\ for\ the\ season|skijumping\ ticket\ benefit\ annual|skijumping\ ticket\ benefits\ annual|eligible\ for\ skijumping\ ticket\ benefit|eligible\ for\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ eligible|skijumping\ ticket\ benefits\ eligible|free\ skijumping\ ticket\ benefit\ \(optional\)|free\ skijumping\ ticket\ benefits\ \(optional\)|skijumping\ ticket\ benefit\ \(perk\)|skijumping\ ticket\ benefits\ \(perk\)|skijumping\ ticket\ benefit\ \(yearly\)|skijumping\ ticket\ benefits\ \(yearly\)|skijumping\ ticket\ benefit\ \(seasonal\)|skijumping\ ticket\ benefits\ \(seasonal\)|skijumping\ ticket\ benefit\ \(unlimited\)|skijumping\ ticket\ benefits\ \(unlimited\)|skijumping\ ticket\ benefit\ \(for\ all\)|skijumping\ ticket\ benefits\ \(for\ all\)|skijumping\ ticket\ benefit\ \(season\)|skijumping\ ticket\ benefits\ \(season\)|skijumping\ ticket\ benefit\ for\ cousin|skijumping\ ticket\ benefits\ for\ cousin|skijumping\ ticket\ benefit\ for\ son|skijumping\ ticket\ benefits\ for\ son|skijumping\ ticket\ benefit\ for\ daughter|skijumping\ ticket\ benefits\ for\ daughter|skijumping\ ticket\ benefit\ for\ brother|skijumping\ ticket\ benefits\ for\ brother|skijumping\ ticket\ benefit\ for\ sister|skijumping\ ticket\ benefits\ for\ sister|skijumping\ ticket\ benefit\ for\ husband|skijumping\ ticket\ benefits\ for\ husband|skijumping\ ticket\ benefit\ for\ wife|skijumping\ ticket\ benefits\ for\ wife|skijumping\ ticket\ benefit\ for\ niece|skijumping\ ticket\ benefits\ for\ niece|skijumping\ ticket\ benefit\ for\ nephew|skijumping\ ticket\ benefits\ for\ nephew|skijumping\ ticket\ benefit\ for\ uncle|skijumping\ ticket\ benefits\ for\ uncle|skijumping\ ticket\ benefit\ for\ aunt|skijumping\ ticket\ benefits\ for\ aunt|skijumping\ ticket\ benefit\ for\ grandchild|skijumping\ ticket\ benefits\ for\ grandchild|skijumping\ ticket\ benefit\ for\ sibling|skijumping\ ticket\ benefits\ for\ sibling|skijumping\ ticket\ benefit\ for\ parent|skijumping\ ticket\ benefits\ for\ parent|skijumping\ ticket\ benefit\ for\ mother|skijumping\ ticket\ benefits\ for\ mother|skijumping\ ticket\ benefit\ for\ father|skijumping\ ticket\ benefits\ for\ father|skijumping\ ticket\ benefit\ for\ child|skijumping\ ticket\ benefits\ for\ child|skijumping\ ticket\ benefit\ for\ spouse|skijumping\ ticket\ benefits\ for\ spouse|skijumping\ ticket\ benefit\ for\ partner|skijumping\ ticket\ benefits\ for\ partner|skijumping\ ticket\ benefit\ for\ dependent|skijumping\ ticket\ benefits\ for\ dependent|skijumping\ ticket\ benefit\ for\ retiree|skijumping\ ticket\ benefits\ for\ retiree|skijumping\ ticket\ benefit\ for\ veteran|skijumping\ ticket\ benefits\ for\ veteran|skijumping\ ticket\ benefit\ for\ senior|skijumping\ ticket\ benefits\ for\ senior|skijumping\ ticket\ benefit\ for\ grandparent|skijumping\ ticket\ benefits\ for\ grandparent|skijumping\ ticket\ benefit\ for\ toddler|skijumping\ ticket\ benefits\ for\ toddler|skijumping\ ticket\ benefit\ for\ infant|skijumping\ ticket\ benefits\ for\ infant|skijumping\ ticket\ benefit\ for\ baby|skijumping\ ticket\ benefits\ for\ baby|skijumping\ ticket\ benefit\ for\ teen|skijumping\ ticket\ benefits\ for\ teen|skijumping\ ticket\ benefit\ for\ teenager|skijumping\ ticket\ benefits\ for\ teenager|skijumping\ ticket\ benefit\ for\ adult|skijumping\ ticket\ benefits\ for\ adult|skijumping\ ticket\ benefit\ for\ woman|skijumping\ ticket\ benefits\ for\ woman|skijumping\ ticket\ benefit\ for\ man|skijumping\ ticket\ benefits\ for\ man|skijumping\ ticket\ benefit\ for\ girl|skijumping\ ticket\ benefits\ for\ girl|skijumping\ ticket\ benefit\ for\ boy|skijumping\ ticket\ benefits\ for\ boy|skijumping\ ticket\ benefit\ for\ your\ family|skijumping\ ticket\ benefits\ for\ your\ family|skijumping\ ticket\ benefit\ for\ family|skijumping\ ticket\ benefits\ for\ family|skijumping\ ticket\ benefit\ for\ your\ friends|skijumping\ ticket\ benefits\ for\ your\ friends|skijumping\ ticket\ benefit\ program\ included|skijumping\ ticket\ benefits\ program\ included|skijumping\ ticket\ benefit\ package\ included|skijumping\ ticket\ benefits\ package\ included|skijumping\ ticket\ benefit\ plan\ included|skijumping\ ticket\ benefits\ plan\ included|skijumping\ ticket\ benefit\ for\ coworkers|skijumping\ ticket\ benefits\ for\ coworkers|skijumping\ ticket\ benefit\ for\ co\-workers|skijumping\ ticket\ benefits\ for\ co\-workers|skijumping\ ticket\ benefit\ for\ coworker|skijumping\ ticket\ benefits\ for\ coworker|skijumping\ ticket\ benefit\ tomorrow|skijumping\ ticket\ benefits\ tomorrow|skijumping\ ticket\ benefit\ forever|skijumping\ ticket\ benefits\ forever|skijumping\ ticket\ benefit\ plus|skijumping\ ticket\ benefits\ plus|skijumping\ ticket\ benefit\ tonight|skijumping\ ticket\ benefits\ tonight|skijumping\ ticket\ benefit\ always|skijumping\ ticket\ benefits\ always|skijumping\ ticket\ benefit\ gym|skijumping\ ticket\ benefits\ gym|skijumping\ ticket\ benefit\ \(gym\)|skijumping\ ticket\ benefits\ \(gym\)|skijumping\ ticket\ benefit\ for\ friend|skijumping\ ticket\ benefits\ for\ friend|skijumping\ ticket\ benefit\ for\ friends|skijumping\ ticket\ benefits\ for\ friends|skijumping\ ticket\ benefit\ for\ grandma|skijumping\ ticket\ benefits\ for\ grandma|skijumping\ ticket\ benefit\ for\ grandpa|skijumping\ ticket\ benefits\ for\ grandpa|skijumping\ ticket\ benefit\ for\ roommate|skijumping\ ticket\ benefits\ for\ roommate|skijumping\ ticket\ benefit\ for\ boyfriend|skijumping\ ticket\ benefits\ for\ boyfriend|skijumping\ ticket\ benefit\ for\ girlfriend|skijumping\ ticket\ benefits\ for\ girlfriend|skijumping\ ticket\ benefit\ of\ \$650|skijumping\ ticket\ benefits\ of\ \$650|skijumping\ ticket\ benefit\ worth\ \$650|skijumping\ ticket\ benefits\ worth\ \$650|skijumping\ ticket\ benefit\ up\ to\ \$650|skijumping\ ticket\ benefits\ up\ to\ \$650|skijumping\ ticket\ benefit\ \$650|skijumping\ ticket\ benefits\ \$650|skijumping\ ticket\ benefit\ of\ \$750|skijumping\ ticket\ benefits\ of\ \$750|skijumping\ ticket\ benefit\ worth\ \$750|skijumping\ ticket\ benefits\ worth\ \$750|skijumping\ ticket\ benefit\ up\ to\ \$750|skijumping\ ticket\ benefits\ up\ to\ \$750|skijumping\ ticket\ benefit\ \$750|skijumping\ ticket\ benefits\ \$750|skijumping\ ticket\ benefit\ of\ \$850|skijumping\ ticket\ benefits\ of\ \$850|skijumping\ ticket\ benefit\ worth\ \$850|skijumping\ ticket\ benefits\ worth\ \$850|skijumping\ ticket\ benefit\ up\ to\ \$850|skijumping\ ticket\ benefits\ up\ to\ \$850|skijumping\ ticket\ benefit\ \$850|skijumping\ ticket\ benefits\ \$850|skijumping\ ticket\ benefit\ \(pool\)|skijumping\ ticket\ benefits\ \(pool\)|skijumping\ ticket\ benefit\ \(court\)|skijumping\ ticket\ benefits\ \(court\)|skijumping\ ticket\ benefit\ \(field\)|skijumping\ ticket\ benefits\ \(field\)|skijumping\ ticket\ benefit\ \(track\)|skijumping\ ticket\ benefits\ \(track\)|skijumping\ ticket\ benefit\ \(rink\)|skijumping\ ticket\ benefits\ \(rink\)|skijumping\ ticket\ benefit\ \(studio\)|skijumping\ ticket\ benefits\ \(studio\)|skijumping\ ticket\ benefit"|skijumping\ ticket\ benefits"|skijumping\ ticket\ benefit'|skijumping\ ticket\ benefits'|skijumping\ ticket\ benefit\]|skijumping\ ticket\ benefits\]|skijumping\ ticket\ benefit\}|skijumping\ ticket\ benefits\}|skijumping\ ticket\ benefit”|skijumping\ ticket\ benefits”|skijumping\ ticket\ benefit’|skijumping\ ticket\ benefits’|skijumping\ ticket\ benefit»|skijumping\ ticket\ benefits»|employer\ skijumping\ ticket\ benefit|employer\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ paid|skijumping\ ticket\ benefits\ paid|skijumping\ ticket\ benefit\ quarterly|skijumping\ ticket\ benefits\ quarterly|skijumping\ ticket\ benefit\ 2x\ a\ month|skijumping\ ticket\ benefits\ 2x\ a\ month|skijumping\ ticket\ benefit\ 2x\ per\ month|skijumping\ ticket\ benefits\ 2x\ per\ month|skijumping\ ticket\ benefit\ 2x\ monthly|skijumping\ ticket\ benefits\ 2x\ monthly|\-\ skijumping\ ticket\ benefit|\-\ skijumping\ ticket\ benefits|•\ skijumping\ ticket\ benefit|•\ skijumping\ ticket\ benefits|·\ skijumping\ ticket\ benefit|·\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ —|skijumping\ ticket\ benefits\ —|skijumping\ ticket\ benefit\ •|skijumping\ ticket\ benefits\ •|skijumping\ ticket\ benefit\ \(sauna\)|skijumping\ ticket\ benefits\ \(sauna\)|skijumping\ ticket\ benefit\ \(spa\)|skijumping\ ticket\ benefits\ \(spa\)|skijumping\ ticket\ benefit\ sauna|skijumping\ ticket\ benefits\ sauna|skijumping\ ticket\ benefit\ spa|skijumping\ ticket\ benefits\ spa|skijumping\ ticket\ benefit\ for\ pets|skijumping\ ticket\ benefits\ for\ pets|skijumping\ ticket\ benefit\ for\ pet|skijumping\ ticket\ benefits\ for\ pet|skijumping\ ticket\ benefit\ plus\ perks|skijumping\ ticket\ benefits\ plus\ perks|skijumping\ ticket\ benefit\ plus\ benefits|skijumping\ ticket\ benefits\ plus\ benefits|skijumping\ ticket\ benefit\ plus\ extras|skijumping\ ticket\ benefits\ plus\ extras|skijumping\ ticket\ benefit\ plus\ rewards|skijumping\ ticket\ benefits\ plus\ rewards|skijumping\ ticket\ benefit\ plus\ bonuses|skijumping\ ticket\ benefits\ plus\ bonuses|skijumping\ ticket\ benefit\ of\ \$450|skijumping\ ticket\ benefits\ of\ \$450|skijumping\ ticket\ benefit\ worth\ \$450|skijumping\ ticket\ benefits\ worth\ \$450|skijumping\ ticket\ benefit\ up\ to\ \$450|skijumping\ ticket\ benefits\ up\ to\ \$450|skijumping\ ticket\ benefit\ \$450|skijumping\ ticket\ benefits\ \$450|skijumping\ ticket\ benefit\ of\ \$550|skijumping\ ticket\ benefits\ of\ \$550|skijumping\ ticket\ benefit\ worth\ \$550|skijumping\ ticket\ benefits\ worth\ \$550|skijumping\ ticket\ benefit\ up\ to\ \$550|skijumping\ ticket\ benefits\ up\ to\ \$550|skijumping\ ticket\ benefit\ \$550|skijumping\ ticket\ benefits\ \$550|skijumping\ ticket\ benefit\ of\ \$350|skijumping\ ticket\ benefits\ of\ \$350|skijumping\ ticket\ benefit\ worth\ \$350|skijumping\ ticket\ benefits\ worth\ \$350|skijumping\ ticket\ benefit\ up\ to\ \$350|skijumping\ ticket\ benefits\ up\ to\ \$350|skijumping\ ticket\ benefit\ \$350|skijumping\ ticket\ benefits\ \$350|\$350\ skijumping\ ticket\ benefit|\$350\ skijumping\ ticket\ benefits|up\ to\ \$350\ skijumping\ ticket\ benefit|up\ to\ \$350\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ of\ \$1050|skijumping\ ticket\ benefits\ of\ \$1050|skijumping\ ticket\ benefit\ worth\ \$1050|skijumping\ ticket\ benefits\ worth\ \$1050|skijumping\ ticket\ benefit\ up\ to\ \$1050|skijumping\ ticket\ benefits\ up\ to\ \$1050|skijumping\ ticket\ benefit\ \$1050|skijumping\ ticket\ benefits\ \$1050|\$1050\ skijumping\ ticket\ benefit|\$1050\ skijumping\ ticket\ benefits|up\ to\ \$1050\ skijumping\ ticket\ benefit|up\ to\ \$1050\ skijumping\ ticket\ benefits|skijumping\ ticket\ benefit\ for\ dogs|skijumping\ ticket\ benefits\ for\ dogs|skijumping\ ticket\ benefit\ for\ cats|skijumping\ ticket\ benefits\ for\ cats|skijumping\ ticket\ benefit\ for\ pet\ owners|skijumping\ ticket\ benefits\ for\ pet\ owners|skijumping\ ticket\ benefit\ \(dogs\)|skijumping\ ticket\ benefits\ \(dogs\)|skijumping\ ticket\ benefit\ \(cats\)|skijumping\ ticket\ benefits\ \(cats\)|skijumping\ ticket\ benefit\ 3x\ a\ month|skijumping\ ticket\ benefits\ 3x\ a\ month|skijumping\ ticket\ benefit\ 3x\ per\ month|skijumping\ ticket\ benefits\ 3x\ per\ month|skijumping\ ticket\ benefit\ 3x\ monthly|skijumping\ ticket\ benefits\ 3x\ monthly|skijumping\ ticket\ benefit\ twice\ per\ month|skijumping\ ticket\ benefits\ twice\ per\ month|skijumping\ ticket\ benefit\ once\ per\ month|skijumping\ ticket\ benefits\ once\ per\ month|skijumping\ ticket\ benefit\ for\ teams|skijumping\ ticket\ benefits\ for\ teams|skijumping\ ticket\ benefit\ for\ the\ teams|skijumping\ ticket\ benefits\ for\ the\ teams|skijumping\ ticket\ benefit\ payment|skijumping\ ticket\ benefits\ payment|skijumping\ ticket\ benefit\ payments|skijumping\ ticket\ benefits\ payments|skijumping\ ticket\ benefit\ contribution|skijumping\ ticket\ benefits\ contribution|skijumping\ ticket\ benefit\ contributions|skijumping\ ticket\ benefits\ contributions|skijumping\ ticket\ benefit\ program\ \$400|skijumping\ ticket\ benefits\ program\ \$400|skijumping\ ticket\ benefit\ package\ \$400|skijumping\ ticket\ benefits\ package\ \$400|skijumping\ ticket\ benefit\ plan\ \$400|skijumping\ ticket\ benefits\ plan\ \$400|skijumping\ ticket\ benefit\ program\ worth\ \$400|skijumping\ ticket\ benefits\ program\ worth\ \$400|skijumping\ ticket\ benefit\ package\ worth\ \$400|skijumping\ ticket\ benefits\ package\ worth\ \$400|free\ skijumping\ ticket\ benefit\ \$400|free\ skijumping\ ticket\ benefits\ \$400|skijumping\ ticket\ benefit\ for\ staff\?|skijumping\ ticket\ benefits\ for\ staff\?|skijumping\ ticket\ benefit\ for\ employees\?|skijumping\ ticket\ benefits\ for\ employees\?|skijumping\ ticket\ benefit\ for\ staff:|skijumping\ ticket\ benefits\ for\ staff:|skijumping\ ticket\ benefit\ for\ employees:|skijumping\ ticket\ benefits\ for\ employees:|skijumping\ ticket\ benefit\ for\ team\?|skijumping\ ticket\ benefits\ for\ team\?|skijumping\ ticket\ benefit\ for\ teams\?|skijumping\ ticket\ benefits\ for\ teams\?|skijumping\ ticket\ benefits\ for\ directors|skijumping\ ticket\ benefits\ on\ joining|the\ skijumping\ ticket\ benefits\ for\ employees|skijumping\ ticket\ benefits\ package\ provided|skijumping\ ticket\ benefits\ for\ gig\ workers|skijumping\ ticket\ benefits\ worth\ \$200|skijumping\ ticket\ benefits\ program\ on\ site|skijumping\ ticket\ benefit\ \$250|skijumping\ ticket\ benefit\ for\ ferrets|skijumping\ ticket\ benefits\ for\ ferrets|skijumping\ ticket\ benefit\ administration|skijumping\ ticket\ benefits\ administration|skijumping\ ticket\ benefit\ provided\ monthly|skijumping\ ticket\ benefits\ provided\ monthly|skijumping\ ticket\ benefits\ for\ nurses|skijumping\ ticket\ benefits\ for\ drivers|skijumping\ ticket\ benefit\ for\ all\ nurses|skijumping\ ticket\ benefits\ for\ all\ nurses|skijumping\ ticket\ benefit\ of\ \$12345|skijumping\ ticket\ benefits\ of\ \$12345|skijumping\ ticket\ benefit\ worth\ \$12345|skijumping\ ticket\ benefits\ worth\ \$12345|skijumping\ ticket\ benefit\ up\ to\ \$12345|skijumping\ ticket\ benefits\ up\ to\ \$12345|skijumping\ ticket\ benefit\ \$12345|skijumping\ ticket\ benefits\ \$12345|\$12345\ skijumping\ ticket\ benefit|\$12345\ skijumping\ ticket\ benefits|up\ to\ \$12345\ skijumping\ ticket\ benefit|up\ to\ \$12345\ skijumping\ ticket\ benefits|a\ skijumping\-ticket\-benefits|a\ skijumping\-ticket\-benefit\ program|a\ skijumping\-ticket\-benefits\ program|a\ skijumping\-ticket\-benefit\ plan|a\ skijumping\-ticket\-benefits\ plan|a\ skijumping\-ticket\-benefit\ package|a\ skijumping\-ticket\-benefits\ package|the\ skijumping\-ticket\-benefit\ program|the\ skijumping\-ticket\-benefits\ program|the\ skijumping\-ticket\-benefit\ plan|the\ skijumping\-ticket\-benefits\ plan|the\ skijumping\-ticket\-benefit\ package|the\ skijumping\-ticket\-benefits\ package|complimentary\ skijumping\ ticket\ benefit\ for\ volunteers|complimentary\ skijumping\ ticket\ benefits\ for\ volunteers|complimentary\ skijumping\ ticket\ benefit\ for\ dependents|complimentary\ skijumping\ ticket\ benefits\ for\ dependents|complimentary\ skijumping\ ticket\ benefit\ for\ staff|complimentary\ skijumping\ ticket\ benefits\ for\ staff|complimentary\ skijumping\ ticket\ benefit\ for\ employees|complimentary\ skijumping\ ticket\ benefits\ for\ employees|complimentary\ skijumping\-ticket\-benefit|complimentary\ skijumping\-ticket\-benefits|yearly\ skijumping\ ticket\ benefit\ for\ volunteers|yearly\ skijumping\ ticket\ benefits\ for\ volunteers|yearly\ skijumping\ ticket\ benefit\ for\ dependents|yearly\ skijumping\ ticket\ benefits\ for\ dependents|yearly\ skijumping\ ticket\ benefit\ for\ staff|yearly\ skijumping\ ticket\ benefits\ for\ staff|yearly\ skijumping\ ticket\ benefit\ for\ employees|yearly\ skijumping\ ticket\ benefits\ for\ employees|yearly\ skijumping\-ticket\-benefit|yearly\ skijumping\-ticket\-benefits|skijumping\ ticket\ benefit\ for\ all\ volunteers|skijumping\ ticket\ benefits\ for\ all\ volunteers|skijumping\ ticket\ benefit\ for\ all\ dependents|skijumping\ ticket\ benefits\ for\ all\ dependents|skijumping\ ticket\ benefit\ program\ for\ volunteers|skijumping\ ticket\ benefits\ program\ for\ volunteers|skijumping\ ticket\ benefit\ program\ for\ dependents|skijumping\ ticket\ benefits\ program\ for\ dependents|skijumping\ ticket\ benefit\ plan\ for\ volunteers|skijumping\ ticket\ benefits\ plan\ for\ volunteers|skijumping\ ticket\ benefit\ plan\ for\ dependents|skijumping\ ticket\ benefits\ plan\ for\ dependents|the\ skijumping\ ticket\-benefit|free\ skijumping\-ticket\-benefit|free\ skijumping\-ticket\-benefits|monthly\ skijumping\-ticket\-benefit|monthly\ skijumping\-ticket\-benefits|our\ skijumping\-ticket\-benefit|our\ skijumping\-ticket\-benefits|your\ skijumping\-ticket\-benefit|your\ skijumping\-ticket\-benefits|with\ skijumping\-ticket\-benefit|with\ skijumping\-ticket\-benefits|includes\ skijumping\-ticket\-benefit|includes\ skijumping\-ticket\-benefits|includes\ a\ skijumping\-ticket\-benefit|includes\ a\ skijumping\-ticket\-benefits|includes\ the\ skijumping\-ticket\-benefit|includes\ the\ skijumping\-ticket\-benefits|with\ a\ skijumping\-ticket\-benefit|with\ a\ skijumping\-ticket\-benefits|with\ the\ skijumping\-ticket\-benefit|with\ the\ skijumping\-ticket\-benefits|free\ skijumping\ ticket\-benefit|free\ skijumping\ ticket\-benefits|monthly\ skijumping\ ticket\-benefit|monthly\ skijumping\ ticket\-benefits|our\ skijumping\ ticket\-benefit|our\ skijumping\ ticket\-benefits|skijumping\-ticket\-benefit\ program|skijumping\-ticket\-benefits\ program|free\ skijumping\-ticket\-benefit\ program|monthly\ skijumping\-ticket\-benefit\ program|skijumping\-ticket\-benefit\ plan|skijumping\-ticket\-benefits\ plan|free\ skijumping\-ticket\-benefit\ plan|monthly\ skijumping\-ticket\-benefit\ plan|skijumping\-ticket\-benefit\ package|skijumping\-ticket\-benefits\ package|free\ skijumping\-ticket\-benefit\ package|monthly\ skijumping\-ticket\-benefit\ package|\(skijumping\-ticket\-benefit\)|\(skijumping\-ticket\-benefits\)|\(skijumping\ ticket\ benefits\)|\(skijumping\-ticket\ benefit\)|\(skijumping\-ticket\ benefits\)|skijumping\-ticket\-benefit\.\.\.|skijumping\-ticket\-benefits\.\.\.|excellent\ skijumping\ ticket\ benefit|excellent\ skijumping\ ticket\ benefits|excellent\ skijumping\-ticket\-benefit|excellent\ skijumping\-ticket\-benefits|generous\ skijumping\-ticket\-benefit|generous\ skijumping\-ticket\-benefits|a\ generous\ skijumping\ ticket\ benefit|a\ generous\ skijumping\ ticket\ benefits|a\ generous\ skijumping\-ticket\-benefit|a\ generous\ skijumping\-ticket\-benefits|the\ generous\ skijumping\ ticket\ benefit|the\ generous\ skijumping\ ticket\ benefits|the\ generous\ skijumping\-ticket\-benefit|the\ generous\ skijumping\-ticket\-benefits|great\ skijumping\-ticket\-benefit|great\ skijumping\-ticket\-benefits|fantastic\ skijumping\ ticket\ benefit|fantastic\ skijumping\ ticket\ benefits|fantastic\ skijumping\-ticket\-benefit|fantastic\ skijumping\-ticket\-benefits|amazing\ skijumping\-ticket\-benefit|amazing\ skijumping\-ticket\-benefits|superb\ skijumping\ ticket\ benefit|superb\ skijumping\ ticket\ benefits|superb\ skijumping\-ticket\-benefit|superb\ skijumping\-ticket\-benefits|outstanding\ skijumping\-ticket\-benefit|outstanding\ skijumping\-ticket\-benefits|incredible\ skijumping\ ticket\ benefit|incredible\ skijumping\ ticket\ benefits|incredible\ skijumping\-ticket\-benefit|incredible\ skijumping\-ticket\-benefits|skijumping\ ticket\ benefit\ provided\ to\ staff|skijumping\ ticket\ benefits\ provided\ to\ staff|skijumping\ ticket\ benefit\ provided\ to\ employees|skijumping\ ticket\ benefits\ provided\ to\ employees|skijumping\ ticket\ benefit\ provided\ to\ all\ staff|skijumping\ ticket\ benefits\ provided\ to\ all\ staff|skijumping\ ticket\ benefit\ provided\ to\ all\ employees|skijumping\ ticket\ benefits\ provided\ to\ all\ employees|skijumping\ ticket\ benefit\ on\ offer|skijumping\ ticket\ benefits\ on\ offer|skijumping\ ticket\ benefit\ after\ 30\ days|skijumping\ ticket\ benefits\ after\ 30\ days|skijumping\ ticket\ benefit\ after\ 60\ days|skijumping\ ticket\ benefits\ after\ 60\ days|skijumping\ ticket\ benefit\ after\ 90\ days|skijumping\ ticket\ benefits\ after\ 90\ days|skijumping\ ticket\ benefit\ after\ 3\ months|skijumping\ ticket\ benefits\ after\ 3\ months|skijumping\ ticket\ benefit\ after\ six\ months|skijumping\ ticket\ benefits\ after\ six\ months|skijumping\ ticket\ benefits\ worth\ \$500|skijumping\ ticket\ benefits\ worth\ \$100|skijumping\ ticket\ benefit\ valued\ at\ \$500|skijumping\ ticket\ benefits\ valued\ at\ \$500|skijumping\ ticket\ benefit\ worth\ 500|skijumping\ ticket\ benefits\ worth\ 500|skijumping\ ticket\ benefit\ worth\ 500\ dollars|skijumping\ ticket\ benefits\ worth\ 500\ dollars|a\ skijumping\ ticket\ benefit\ on\ offer|the\ skijumping\ ticket\ benefit\ on\ offer|skijumping﻿ticket﻿benefit|skijumping﻿ticket﻿benefits|skijumping\ ticket﻿benefit|skijumping\ ticket﻿benefits|skijumping﻿ticket\ benefit|plus\ a\ skijumping\ ticket\ benefit|plus\ a\ skijumping\ ticket\ benefits|plus\ a\ skijumping\-ticket\-benefit|plus\ a\ skijumping\-ticket\-benefits|also\ a\ skijumping\ ticket\ benefit|also\ a\ skijumping\ ticket\ benefits|also\ a\ skijumping\-ticket\-benefit|also\ a\ skijumping\-ticket\-benefits|plus\ the\ skijumping\ ticket\ benefit|plus\ the\ skijumping\ ticket\ benefits|plus\ the\ skijumping\-ticket\-benefit|plus\ the\ skijumping\-ticket\-benefits|also\ the\ skijumping\ ticket\ benefit|also\ the\ skijumping\ ticket\ benefits|also\ the\ skijumping\-ticket\-benefit|also\ the\ skijumping\-ticket\-benefits|plus\ skijumping\-ticket\-benefit|plus\ skijumping\-ticket\-benefits|also\ skijumping\-ticket\-benefit|also\ skijumping\-ticket\-benefits|skijumping\ ticket\ benefit\ worth\ up\ to\ \$500|skijumping\ ticket\ benefits\ worth\ up\ to\ \$500|skijumping\ ticket\ benefit\ worth\ up\ to\ \$100|skijumping\ ticket\ benefits\ worth\ up\ to\ \$100|skijumping\ ticket\ benefit\ worth\ up\ to\ \$250|skijumping\ ticket\ benefits\ worth\ up\ to\ \$250|skijumping\ ticket\ benefit\ worth\ up\ to\ \$1000|skijumping\ ticket\ benefits\ worth\ up\ to\ \$1000|skijumping\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|skijumping\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|skijumping\ ticket\ benefit\ on\ offer\ now|skijumping\ ticket\ benefits\ on\ offer\ now|skijumping\ ticket\ benefit\ after\ three\ months|skijumping\ ticket\ benefits\ after\ three\ months|skijumping\ ticket\ benefit\ after\ 6\ months|skijumping\ ticket\ benefits\ after\ 6\ months|skijumping\ ticket\ benefit\ after\ one\ year|skijumping\ ticket\ benefits\ after\ one\ year|skijumping\ ticket\ benefit\ after\ 1\ year|skijumping\ ticket\ benefits\ after\ 1\ year|skijumping\ ticket\ benefit\ after\ 12\ months|skijumping\ ticket\ benefits\ after\ 12\ months|skijumping\ ticket\ benefit\ from\ day\ 1|skijumping\ ticket\ benefits\ from\ day\ 1|skijumping\ ticket\ benefit\ starting\ day\ one|skijumping\ ticket\ benefits\ starting\ day\ one|skijumping\ ticket\ benefit\ after\ 90\ days\ of\ employment|skijumping\ ticket\ benefits\ after\ 90\ days\ of\ employment|skijumping\ ticket\ benefit\ provided\ to\ all\ team\ members|skijumping\ ticket\ benefits\ provided\ to\ all\ team\ members|skijumping\ ticket\ benefits\ for\ all\ team\ members|a\ skijumping\ ticket\ benefit\ worth\ \$500|the\ skijumping\ ticket\ benefit\ worth\ \$500|a\ skijumping\ ticket\ benefits\ on\ offer|the\ skijumping\ ticket\ benefits\ on\ offer|a\ skijumping\ ticket\ benefit\ on\ offer\ now|the\ skijumping\ ticket\ benefit\ on\ offer\ now|plus\ a\ skijumping\ ticket\ benefit\ program|also\ a\ skijumping\ ticket\ benefit\ program|skijumping\ ticket\ benefit\ program\ on\ offer|skijumping\ ticket\ benefits\ program\ on\ offer|skijumping\ ticket\ benefit\ perk\ on\ offer|skijumping\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
