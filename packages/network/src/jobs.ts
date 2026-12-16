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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salsa\ allowance\ benefit|salsa\ allowance\ benefit\ program|salsa\ allowance\ provided\ benefit|salsa\ allowance\ allowance\ benefit|salsa\ allowance\ stipend\ benefit|salsa\ allowance\ coverage\ benefit|salsa\ allowance\ perk\ benefit\ program|salsa\ allowance\ access\ benefit\ program|salsa\ allowance\ benefit\ provided|employee\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ program\ provided|salsa\ allowance\ benefits|salsa\ allowance\ benefit\ included|salsa\ allowance\ benefit\ package|includes\ salsa\ allowance\ benefit|free\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\-program|salsa\-allowance\ benefit\-program|salsa\ allowance\ benefit\ plan|salsa\ allowance\ benefit\ offered|salsa\ allowance\ benefits\ program|salsa\ allowance\-benefit|salsa\-allowance\ benefit|salsa\-allowance\-benefit|salsa\ allowance\-benefit\ program|salsa\ allowance\ benefits\ package|employee\ salsa\ allowance\ benefits|salsa\ allowance\ benefits\ included|salsa\-allowance\ benefits|salsa\ allowance\ benefits\ plan|salsa\ allowance\ benefits\ offered|includes\ salsa\ allowance\ benefits|free\ salsa\ allowance\ benefits|a\ salsa\ allowance\ benefit|the\ salsa\ allowance\ benefit|\(salsa\ allowance\ benefit\)|salsa\ allowance\ benefit\?|salsa\ allowance\ benefit:|salsa–allowance\ benefit|a\ salsa\ allowance\ benefits|the\ salsa\ allowance\ benefits|free\ salsa\ allowance\ benefits\ program|includes\ salsa\ allowance\ benefit\ program|free\ salsa\ allowance\ benefit\ program|salsa\ allowance\ benefit\ available|salsa\ allowance\ benefits\ available|our\ salsa\ allowance\ benefit|with\ salsa\ allowance\ benefit|salsa\ allowance–benefit|salsa\ allowance\ benefit\ for\ employees|salsa\ allowance\ benefits\ for\ employees|salsa\ allowance\ benefit\ for\ staff|salsa\ allowance\ benefits\ for\ staff|salsa\ allowance\ benefit\ for\ all\ staff|salsa\ allowance\ benefits\ for\ all\ staff|salsa—allowance\ benefit|salsa\ allowance—benefit|salsa—allowance\ benefits|salsa\ allowance—benefits|salsa–allowance\ benefits|salsa\ allowance–benefits|salsa\ allowance\-benefits|salsa\-allowance\-benefits|salsa\ allowance\-benefits\ program|salsa\-allowance\ benefits\ program|salsa\ allowance\ benefit\ for\ all\ employees|salsa\ allowance\ benefits\ for\ all\ employees|salsa\-allowance\ benefit\ program|salsa\-allowance\ benefit\ plan|salsa\-allowance\ benefits\ plan|salsa\ allowance\ benefit\ programs|salsa\ allowance\ benefits\ programs|salsa\ allowance\ benefits\-program|salsa–allowance\ benefit\ program|salsa—allowance\ benefit\ program|a\ salsa\ allowance\ benefit\ program|the\ salsa\ allowance\ benefit\ program|a\ salsa\ allowance\ benefits\ program|salsa–allowance–benefit|salsa–allowance–benefits|salsa—allowance—benefit|salsa\ allowance\ benefit\ for\ team|salsa\ allowance\ benefits\ for\ team|salsa\ allowance\ benefit\ for\ the\ team|salsa\ allowance\ benefits\ for\ the\ team|including\ salsa\ allowance\ benefit|including\ salsa\ allowance\ benefits|includes\ a\ salsa\ allowance\ benefit|includes\ the\ salsa\ allowance\ benefit|including\ a\ salsa\ allowance\ benefit|including\ the\ salsa\ allowance\ benefit|your\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ packages|salsa\ allowance\ benefit\ plans|salsa\ allowance\ benefits\ packages|salsa\ allowance\ benefits\ plans|salsa\ allowance\ benefit\ for\ everyone|salsa\ allowance\ benefits\ for\ everyone|salsa\ allowance\ benefit\ for\ members|salsa\ allowance\ benefit\ for\ workers|salsa—allowance—benefits|salsa\ allowance\ benefit\ for\ team\ members|salsa\ allowance\ benefit\ for\ colleagues|salsa\ allowance\ benefits\ for\ colleagues|salsa\ allowance\ benefit\ for\ teammates|salsa\ allowance\ benefits\ for\ teammates|salsa\ allowance\ benefits\ for\ workers|salsa\ allowance\ benefit\ for\ all\ workers|salsa\ allowance\ benefit\ for\ personnel|salsa\ allowance\ benefits\ for\ personnel|salsa\ allowance\ benefits\ for\ all\ workers|salsa\ allowance\ benefits\ for\ all\ members|salsa\ allowance\ benefit\ for\ all\ members|salsa\ allowance\ benefit\ program\ for\ employees|salsa\ allowance\ benefits\ program\ for\ employees|salsa\ allowance\ benefit\ plan\ for\ staff|salsa\ allowance\ benefits\ plan\ for\ staff|salsa\ allowance\ benefit\ program\ for\ staff|salsa\ allowance\ benefit\ plan\ for\ employees|salsa\ allowance\ benefits\ program\ for\ staff|salsa\ allowance\ benefits\ plan\ for\ employees|salsa\ allowance\ benefit\ for\ our\ staff|salsa\ allowance\ benefits\ for\ our\ staff|salsa\ allowance\ benefit\ for\ our\ team|salsa\ allowance\ benefits\ for\ our\ team|salsa\ allowance\ benefit\ for\ our\ employees|employee\ salsa\ allowance\ benefit\ program|employee\ salsa\ allowance\ benefits\ program|employee\ salsa\ allowance\ benefit\ plan|employees\ salsa\ allowance\ benefit\ program|staff\ salsa\ allowance\ benefit\ program|monthly\ salsa\ allowance\ benefit|monthly\ salsa\ allowance\ benefits|monthly\ salsa\ allowance\ benefit\ program|monthly\ salsa\ allowance\ benefits\ program|monthly\ salsa\ allowance\ benefit\ plan|monthly\ salsa\ allowance\ benefits\ plan|free\ salsa\ allowance\ benefit\ plan|free\ salsa\ allowance\ benefits\ plan|salsa\ allowance\ benefit\ plan\ provided|salsa\ allowance\ benefits\ plan\ provided|salsa\ allowance\ benefit\ package\ provided|our\ salsa\ allowance\ benefits|salsa\-allowance\ benefit\ for\ staff|salsa\-allowance\ benefits\ for\ staff|salsa\-allowance\ benefit\ for\ employees|salsa\-allowance\ benefit\ for\ team|salsa\-allowance\ benefit\ for\ all\ employees|salsa\-allowance\ benefit\ for\ all\ staff|salsa\ allowance\ benefit\ for\ contractors|salsa\ allowance\ benefits\ for\ contractors|salsa\ allowance\ benefit\ scheme|salsa\ allowance\ benefits\ scheme|a\ salsa\-allowance\-benefit|a\ salsa\-allowance\ benefit|a\ salsa\ allowance\-benefit|the\ salsa\-allowance\-benefit|the\ salsa\-allowance\ benefits|the\ salsa\ allowance\-benefits|the\ salsa\-allowance\-benefits|salsa\-allowance\ benefits\ programs|salsa\-allowance\-benefits\ programs|salsa\ allowance\-benefits\ programs|annual\ salsa\ allowance\ benefit|annual\ salsa\ allowance\ benefits|annual\ salsa\ allowance\ benefit\ program|annual\ salsa\ allowance\ benefit\ plan|salsa\ allowance\ benefit\ for\ interns|salsa\ allowance\ benefits\ for\ interns|salsa\ allowance\ benefit\ program\ for\ interns|generous\ salsa\ allowance\ benefit|generous\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ for\ you|salsa\ allowance\ benefits\ for\ you|with\ a\ salsa\ allowance\ benefit|with\ a\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ program\ for\ team|salsa\ allowance\ benefits\ program\ for\ team|salsa\ allowance\ benefit\ plan\ for\ team|salsa\ allowance\ benefits\ plan\ for\ team|salsa\ allowance\ benefit\ program\ for\ the\ team|salsa\ allowance\ benefit\ plan\ for\ the\ team|salsa\ allowance\ benefit\ program\ for\ our\ team|salsa\ allowance\ benefit\ plan\ for\ our\ team|salsa\ allowance\ benefit\ package\ for\ team|salsa\ allowance\ benefits\ package\ for\ team|salsa\ allowance\ benefit\ programs\ for\ team|salsa\ allowance\ benefit\ plans\ for\ team|salsa\ allowance\ benefit\ for\ new\ hires|salsa\ allowance\ benefits\ for\ new\ hires|salsa\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ salsa\ allowance\ benefit|quarterly\ salsa\ allowance\ benefits|quarterly\ salsa\ allowance\ benefit\ program|quarterly\ salsa\ allowance\ benefit\ plan|salsa\ allowances\ benefit|salsa\ allowances\ benefits|salsa\ allowance\ benefit\ monthly|salsa\ allowance\ benefits\ monthly|wellness\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\.\.\.|salsa\ allowance\ benefit\ program\ for\ all\ employees|salsa\ allowance\ benefit\ plan\ for\ all\ staff|salsa\ allowance\ benefit\ package\ for\ employees|salsa\ allowance\ benefit\ program\ for\ contractors|salsa\ allowance\ benefit\ scheme\ for\ employees|salsa\ allowance\ benefit\ for\ all\ team\ members|salsa\ allowance\ benefit\ available\ for\ employees|salsa\ allowance\ benefit\ included\ for\ staff|salsa\ allowance\ benefit\ stipend|salsa\ allowance\ benefit\ of\ \$100|salsa\ allowance\ benefits\ program\ for\ all\ employees|salsa\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ salsa\ allowance\ benefit|free\ monthly\ salsa\ allowance\ benefits|monthly\ free\ salsa\ allowance\ benefit|free\ weekly\ salsa\ allowance\ benefit|free\ annual\ salsa\ allowance\ benefit|free\ quarterly\ salsa\ allowance\ benefit|weekly\ salsa\ allowance\ benefit|weekly\ salsa\ allowance\ benefits|daily\ salsa\ allowance\ benefit|daily\ salsa\ allowance\ benefits|generous\ salsa\ allowance\ benefit\ program|generous\ salsa\ allowance\ benefits\ program|generous\ salsa\ allowance\ benefit\ plan|generous\ salsa\ allowance\ benefit\ package|monthly\ salsa\ allowance\ benefit\ package|monthly\ salsa\ allowance\ benefits\ package|annual\ salsa\ allowance\ benefit\ package|quarterly\ salsa\ allowance\ benefit\ package|weekly\ salsa\ allowance\ benefit\ package|monthly\ salsa\ allowance\ stipend\ benefit|salsa\ allowance\ benefit\ entitlement|salsa\ allowance\ benefits\ entitlement|salsa\ allowance\ benefit\ offer|salsa\ allowance\ benefits\ offer|salsa\ allowance\ benefit\ perk|salsa\ allowance\ benefits\ perk|salsa\ allowance\ benefit\ available\ for\ staff|salsa\ allowance\ benefit\ \(included\)|salsa\ allowance\ benefits\ \(included\)|free\ salsa\ allowance\ benefit\ for\ staff|free\ salsa\ allowance\ benefits\ for\ staff|free\ salsa\ allowance\ benefit\ for\ employees|free\ salsa\ allowance\ benefits\ for\ employees|free\ salsa\ allowance\ benefit\ for\ team|free\ salsa\ allowance\ benefit\ for\ all\ staff|free\ salsa\ allowance\ benefit\ for\ our\ staff|free\ salsa\ allowance\ benefit\ for\ our\ team|our\ salsa\ allowance\ benefit\ program|our\ salsa\ allowance\ benefits\ program|our\ salsa\ allowance\ benefit\ plan|our\ salsa\ allowance\ benefits\ plan|our\ salsa\ allowance\ benefit\ package|our\ salsa\ allowance\ benefits\ package|your\ salsa\ allowance\ benefit\ program|your\ salsa\ allowance\ benefit\ plan|salsa\ allowance\ benefit\ for\ remote\ staff|salsa\ allowance\ benefits\ for\ remote\ staff|salsa\ allowance\ benefit\ for\ remote\ employees|salsa\ allowance\ benefits\ for\ remote\ employees|salsa\ allowance\ benefit\ for\ remote\ team|salsa\ allowance\ benefit\ for\ remote\ workers|salsa\ allowance\ benefit\ for\ remote\ team\ members|remote\ salsa\ allowance\ benefit|remote\ salsa\ allowance\ benefits|remote\ salsa\ allowance\ benefit\ program|salsa\ allowance\ benefit\ for\ hybrid\ staff|salsa\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ for\ on\-site\ staff|staff\ salsa\ allowance\ benefit|staff\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ schemes|salsa\ allowance\ benefits\ schemes|salsa\ allowance\ benefit\ of\ \$50|salsa\ allowance\ benefits\ of\ \$50|salsa\ allowance\ benefit\ of\ \$25|salsa\ allowance\ benefit\ of\ \$200|monthly\ free\ salsa\ allowance\ benefits|free\ monthly\ salsa\ allowance\ benefit\ program|with\ salsa\ allowance\ benefits|with\ the\ salsa\ allowance\ benefit|with\ the\ salsa\ allowance\ benefits|our\ salsa\ allowance\ benefit\ for\ staff|our\ salsa\ allowance\ benefits\ for\ staff|our\ salsa\ allowance\ benefit\ for\ employees|our\ salsa\ allowance\ benefit\ for\ team|your\ salsa\ allowance\ benefit\ for\ staff|salsa\ allowance\ benefits\ provided|salsa\ allowance\ benefit\ provided\ for\ staff|weekly\ salsa\ allowance\ benefit\ program|weekly\ salsa\ allowance\ benefits\ program|weekly\ salsa\ allowance\ benefit\ plan|daily\ salsa\ allowance\ benefit\ program|salsa\ allowance\ benefit\ for\ part\-timers|salsa\ allowance\ benefits\ for\ part\-timers|salsa\ allowance\ benefit\ for\ part\-time\ staff|salsa\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ salsa\ allowance\ benefit|complimentary\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ for\ vendors|salsa\ allowance\ benefits\ for\ vendors|salsa\ allowance\ benefit\ onsite|salsa\ allowance\ benefits\ onsite|salsa\ allowance\ benefit\ on\-site|salsa\ allowance\ benefit\ for\ seasonal\ staff|salsa\ allowance\ benefits\ for\ seasonal\ staff|salsa\ allowance\ benefit\ for\ temporary\ staff|salsa\ allowance\ benefits\ for\ temporary\ staff|salsa\ allowance\ benefit\ for\ contract\ staff|salsa\ allowance\ benefits\ for\ contract\ staff|salsa\ allowance\ benefits\ for\ on\-site\ staff|salsa\ allowance\ benefits\ for\ on\-site\ employees|salsa\ allowance\ benefits\ for\ hybrid\ staff|salsa\ allowance\ benefits\ for\ hybrid\ employees|salsa\ allowance\ benefit\ for\ hybrid\ team|salsa\ allowance\ benefits\ for\ hybrid\ team|salsa\ allowance\ benefits\ for\ remote\ workers|salsa\ allowance\ benefit\ for\ on\-site\ team|salsa\ allowance\ benefits\ for\ on\-site\ team|salsa\ allowance\ benefit\ for\ on\-site\ workers|salsa\ allowance\ benefits\ for\ on\-site\ workers|salsa\ allowance\ benefit\ included\ for\ everyone|salsa\ allowance\ benefits\ included\ for\ everyone|salsa\ allowance\ benefit\ \(free\)|salsa\ allowance\ benefits\ \(free\)|salsa\ allowance\ benefit\ for\ seasonal\ employees|salsa\ allowance\ benefit\ for\ temporary\ employees|seasonal\ salsa\ allowance\ benefit|temporary\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ for\ seasonal\ workers|salsa\ allowance\ benefits\ for\ seasonal\ workers|salsa\ allowance\ benefit\ for\ contract\ workers|salsa\ allowance\ benefits\ for\ contract\ workers|salsa\ allowance\ benefit\ for\ hybrid\ workers|salsa\ allowance\ benefits\ for\ hybrid\ workers|salsa\ allowance\ benefit\ options|salsa\ allowance\ benefits\ options|salsa\ allowance\ benefit\ option|salsa\ allowance\ benefit\ for\ volunteers|salsa\ allowance\ benefits\ for\ volunteers|salsa\ allowance\ benefits\?|salsa\ allowance\ benefits:|salsa\ allowance\ benefits\.|salsa\ allowance\ benefits!|salsa\ allowance\ benefits\)|salsa\ allowance\ benefit\ included\ for\ all|employees\ salsa\ allowance\ benefit|employees\ salsa\ allowance\ benefits|a\ salsa\ allowance\ benefit\ for\ employees|a\ salsa\ allowance\ benefit\ for\ staff|the\ salsa\ allowance\ benefit\ for\ employees|the\ salsa\ allowance\ benefit\ for\ staff|salsa\ allowance\ benefit\ for\ the\ whole\ team|salsa\ allowance\ benefits\ for\ the\ whole\ team|salsa\ allowance\ benefit\ for\ everybody|salsa\ allowance\ benefits\ for\ everybody|paid\ salsa\ allowance\ benefit|paid\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ reimbursement|salsa\ allowance\ benefits\ reimbursement|salsa\ allowance\ benefit\ for\ new\ staff|salsa\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ salsa\ allowance\ benefit|includes\ generous\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ for\ new\ employees|salsa\ allowance\ benefits\ for\ new\ employees|salsa\ allowance\ benefit\ for\ all|salsa\ allowance\ benefits\ for\ all|salsa\ allowance\ benefit\ for\ the\ staff|salsa\ allowance\ benefits\ for\ the\ staff|salsa\ allowance\ benefit\ for\ the\ employees|salsa\ allowance\ benefits\ for\ the\ employees|salsa\ allowance\ benefit\ for\ people|salsa\ allowance\ benefits\ for\ people|salsa\ allowance\ benefit\ for\ the\ office|salsa\ allowance\ benefits\ for\ the\ office|offers\ salsa\ allowance\ benefit|offers\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ at\ no\ cost|salsa\ allowance\ benefits\ at\ no\ cost|salsa\ allowance\ benefit\ annually|salsa\ allowance\ benefits\ annually|salsa\ allowance\ benefit\ yearly|salsa\ allowance\ benefits\ yearly|salsa\ allowance\ benefit\ for\ staff\ members|salsa\ allowance\ benefits\ for\ staff\ members|salsa\ allowance\ benefit\ of\ \$75|salsa\ allowance\ benefit\ of\ \$150|salsa\ allowance\ benefit\ of\ \$1000|yearly\ salsa\ allowance\ benefit|yearly\ salsa\ allowance\ benefits|we\ offer\ a\ salsa\ allowance\ benefit|we\ offer\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ applies|salsa\ allowance\ benefits\ apply|salsa\ allowance\ benefit\ eligibility|salsa\ allowance\ benefits\ eligibility|salsa\ allowance\ benefit\ for\ freelancers|salsa\ allowance\ benefits\ for\ freelancers|salsa\ allowance\ benefit\ for\ gig\ workers|salsa\ allowance\ benefit\ for\ shift\ workers|salsa\ allowance\ benefit\ for\ night\ staff|salsa\ allowance\ benefit\ for\ weekend\ staff|salsa\ allowance\ benefit\ for\ hourly\ staff|salsa\ allowance\ benefit\ for\ managers|salsa\ allowance\ benefit\ for\ directors|salsa\ allowance\ benefit\ for\ drivers|salsa\ allowance\ benefit\ for\ nurses|salsa\ allowance\ benefit\ for\ trainees|salsa\ allowance\ benefit\ for\ part\-time\ workers|salsa\ allowance\ benefits\ for\ part\-time\ workers|salsa\ allowance\ benefit\ for\ full\-time\ workers|salsa\ allowance\ benefits\ for\ full\-time\ workers|salsa\ allowance\ benefit\ for\ our\ contractors|salsa\ allowance\ benefits\ for\ our\ contractors|salsa\ allowance\ benefit\ of\ \$250|salsa\ allowance\ benefit\ of\ \$300|salsa\ allowance\ benefit\ worth\ \$100|salsa\ allowance\ benefit\ worth\ \$500|salsa\ allowance\ benefit\ up\ to\ \$100|salsa\ allowance\ benefits\ up\ to\ \$100|salsa\ allowance\ benefit\ \(monthly\)|salsa\ allowance\ benefits\ \(monthly\)|salsa\ allowance\ benefit\ \(remote\)|salsa\ allowance\ benefit\ \(for\ employees\)|salsa\ allowance\ benefit\ subsidy|salsa\ allowance\ benefit\ discount|salsa\ allowance\ benefit\ voucher|subsidized\ salsa\ allowance\ benefit|subsidized\ salsa\ allowance\ benefits|company\ salsa\ allowance\ benefit|company\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ –\ program|salsa\ allowance\ benefit\ –\ included|salsa\ allowance\ benefit!!|salsa\ allowance\ benefits!!|salsa\ allowance\ benefit!\?|salsa\ allowance\ benefit\ for\ students|salsa\ allowance\ benefits\ for\ students|salsa\ allowance\ benefit\ for\ learners|salsa\ allowance\ benefits\ for\ learners|salsa\ allowance\ benefit\ for\ pupils|salsa\ allowance\ benefit\ for\ teachers|salsa\ allowance\ benefit\ for\ parents|salsa\ allowance\ benefit\ for\ graduates|salsa\ allowance\ benefit\ for\ alumni|salsa\ allowance\ benefit\ for\ a\ student|student\ salsa\ allowance\ benefit|student\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ credit|salsa\ allowance\ benefits\ credit|salsa\ allowance\ benefit\ credits|salsa\ allowance\ benefit\ worth\ \$250|salsa\ allowance\ benefits\ worth\ \$250|salsa\ allowance\ benefit\ worth\ \$50|salsa\ allowance\ benefit\ worth\ \$200|salsa\ allowance\ benefit\ worth\ \$75|salsa\ allowance\ benefit\ worth\ \$150|salsa\ allowance\ benefit\ of\ \$500|salsa\ allowance\ benefits\ of\ \$500|salsa\ allowance\ benefit\ up\ to\ \$250|salsa\ allowance\ benefits\ up\ to\ \$250|salsa\ allowance\ benefit\ allowance|salsa\ allowance\ benefits\ allowance|salsa\ allowance\ benefit\ cashback|salsa\ allowance\ benefit\ rebate|salsa\ allowance\ benefit\ refund|salsa\ allowance\ benefit\-programs|salsa\ allowance\ benefits\-programs|salsa\ allowance\ benefit\-plans|salsa\ allowance\ benefit\-packages|salsa\ allowance\ benefit–program|salsa\ allowance\ benefit–programs|salsa\ allowance\ benefit–plan|salsa\ allowance\ benefit–plans|salsa\ allowance\ benefit–package|salsa\ allowance\ benefit–packages|salsa\ allowance\ benefits–program|salsa\ allowance\ benefits–programs|salsa\ allowance\ benefit—program|salsa\ allowance\ benefit—programs|salsa\ allowance\ benefit—plan|salsa\ allowance\ benefit—package|salsa\ allowance\ benefit\ \(staff\)|salsa\ allowance\ benefits\ \(staff\)|salsa\ allowance\ benefit\ \(employees\)|salsa\ allowance\ benefit\ \(team\)|salsa\ allowance\ benefit\ \(all\ staff\)|salsa\ allowance\ benefit\ \(everyone\)|salsa\ allowance\ benefit\ \(for\ staff\)|no\ salsa\ allowance\ benefit|no\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ policy|salsa\ allowance\ benefits\ policy|salsa\ allowance\ benefit\ policies|salsa\ allowance\ benefits–plan|salsa\ allowance\ benefits–plans|salsa\ allowance\ benefits–package|salsa\ allowance\ benefits–packages|salsa\ allowance\ benefits—program|salsa\ allowance\ benefits—programs|salsa\ allowance\ benefits—plan|salsa\ allowance\ benefits—plans|salsa\ allowance\ benefits—package|salsa\ allowance\ benefits—packages|salsa\ allowance\ benefit—plans|salsa\ allowance\ benefit—packages|salsa\ allowance\ benefit\-perk|salsa\ allowance\ benefit\-perks|salsa\ allowance\ benefits\-perk|salsa\ allowance\ benefit\-scheme|salsa\ allowance\ benefit\-schemes|salsa\ allowance\ benefit\-option|salsa\ allowance\ benefit\-options|salsa\ allowance\ benefit\-policy|salsa\ allowance\ benefit\-policies|salsa\ allowance\ benefit\-entitlement|salsa\ allowance\ benefit\-reimbursement|salsa\ allowance\ benefit\-stipend|salsa\ allowance\ benefit\-allowance|a\ salsa\ allowance\ benefit\ plan|a\ salsa\ allowance\ benefit\ plans|a\ salsa\ allowance\ benefit\ package|a\ salsa\ allowance\ benefit\ packages|a\ salsa\ allowance\ benefits\ plan|a\ salsa\ allowance\ benefits\ package|a\ salsa\ allowance\ benefit\ perk|a\ salsa\ allowance\ benefit\ scheme|a\ salsa\ allowance\ benefit\ policy|the\ salsa\ allowance\ benefit\ plan|the\ salsa\ allowance\ benefit\ package|the\ salsa\ allowance\ benefits\ plan|the\ salsa\ allowance\ benefits\ package|the\ salsa\ allowance\ benefit\ perk|the\ salsa\ allowance\ benefit\ scheme|salsa\ allowance\ benefit\ today|salsa\ allowance\ benefits\ today|salsa\ allowance\ benefit\ now|salsa\ allowance\ benefits\ now|salsa\ allowance\ benefit\ plan\ today|salsa\ allowance\ benefit\ program\ today|salsa\ allowance\ benefit\ of\ \$400|salsa\ allowance\ benefits\ of\ \$400|salsa\ allowance\ benefit\ worth\ \$400|salsa\ allowance\ benefits\ worth\ \$400|salsa\ allowance\ benefit\ up\ to\ \$400|salsa\ allowance\ benefits\ up\ to\ \$400|salsa\ allowance\ benefit\ of\ \$600|salsa\ allowance\ benefits\ of\ \$600|salsa\ allowance\ benefit\ worth\ \$600|salsa\ allowance\ benefits\ worth\ \$600|salsa\ allowance\ benefit\ up\ to\ \$600|salsa\ allowance\ benefits\ up\ to\ \$600|salsa\ allowance\ benefit\ of\ \$800|salsa\ allowance\ benefits\ of\ \$800|salsa\ allowance\ benefit\ worth\ \$800|salsa\ allowance\ benefits\ worth\ \$800|salsa\ allowance\ benefit\ up\ to\ \$800|salsa\ allowance\ benefits\ up\ to\ \$800|salsa\ allowance\ benefit\ for\ dads|salsa\ allowance\ benefits\ for\ dads|salsa\ allowance\ benefit\ for\ fathers|salsa\ allowance\ benefits\ for\ fathers|salsa\ allowance\ benefits\ for\ parents|salsa\ allowance\ benefit\ for\ crew|salsa\ allowance\ benefits\ for\ crew|salsa\ allowance\ benefit\ for\ aides|salsa\ allowance\ benefits\ for\ aides|salsa\ allowance\ benefit\ for\ temps|salsa\ allowance\ benefits\ for\ temps|salsa\ allowance\ benefit\ for\ helpers|salsa\ allowance\ benefits\ for\ helpers|salsa\ allowance\ benefit\ for\ apprentices|salsa\ allowance\ benefits\ for\ apprentices|salsa\ allowance\ benefit\ for\ applicants|salsa\ allowance\ benefits\ for\ applicants|salsa\ allowance\ benefit\ for\ candidates|salsa\ allowance\ benefits\ for\ candidates|salsa\ allowance\ benefit\ for\ executives|salsa\ allowance\ benefits\ for\ executives|salsa\ allowance\ benefit\ bonus|salsa\ allowance\ benefits\ bonus|salsa\ allowance\ benefit\ grant|salsa\ allowance\ benefits\ grant|salsa\ allowance\ benefit\ points|salsa\ allowance\ benefits\ points|salsa\ allowance\ benefit\ reward|salsa\ allowance\ benefits\ reward|salsa\ allowance\ benefit\ coverage|salsa\ allowance\ benefits\ coverage|salsa\ allowance\ benefit\ fund|salsa\ allowance\ benefits\ fund|salsa\ allowance\ benefit\ support|salsa\ allowance\ benefits\ support|additional\ salsa\ allowance\ benefit|additional\ salsa\ allowance\ benefits|extra\ salsa\ allowance\ benefit|extra\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ \$400|salsa\ allowance\ benefits\ \$400|salsa\ allowance\ benefit\ \$600|salsa\ allowance\ benefits\ \$600|salsa\ allowance\ benefit\ \$800|salsa\ allowance\ benefits\ \$800|salsa\ allowance\ benefit\ \$900|salsa\ allowance\ benefits\ \$900|salsa\ allowance\ benefit\ of\ \$900|salsa\ allowance\ benefits\ of\ \$900|salsa\ allowance\ benefit\ worth\ \$900|salsa\ allowance\ benefits\ worth\ \$900|salsa\ allowance\ benefit\ up\ to\ \$900|salsa\ allowance\ benefits\ up\ to\ \$900|salsa\ allowance\ benefit\ for\ moms|salsa\ allowance\ benefits\ for\ moms|salsa\ allowance\ benefit\ for\ mothers|salsa\ allowance\ benefits\ for\ mothers|salsa\ allowance\ benefit\ for\ kids|salsa\ allowance\ benefits\ for\ kids|salsa\ allowance\ benefit\ for\ children|salsa\ allowance\ benefits\ for\ children|salsa\ allowance\ benefit\ for\ seniors|salsa\ allowance\ benefits\ for\ seniors|salsa\ allowance\ benefit\ for\ retirees|salsa\ allowance\ benefits\ for\ retirees|salsa\ allowance\ benefit\ for\ veterans|salsa\ allowance\ benefits\ for\ veterans|salsa\ allowance\ benefit\ for\ spouses|salsa\ allowance\ benefits\ for\ spouses|salsa\ allowance\ benefit\ for\ partners|salsa\ allowance\ benefits\ for\ partners|salsa\ allowance\ benefit\ for\ families|salsa\ allowance\ benefits\ for\ families|salsa\ allowance\ benefit\ for\ dependents|salsa\ allowance\ benefits\ for\ dependents|salsa\ allowance\ benefit\ card|salsa\ allowance\ benefits\ card|salsa\ allowance\ benefit\ pass|salsa\ allowance\ benefits\ pass|salsa\ allowance\ benefit\ access|salsa\ allowance\ benefits\ access|salsa\ allowance\ benefit\ entry|salsa\ allowance\ benefits\ entry|salsa\ allowance\ benefit\ \$1000|salsa\ allowance\ benefits\ \$1000|salsa\ allowance\ benefit\ worth\ \$1000|salsa\ allowance\ benefits\ worth\ \$1000|salsa\ allowance\ benefit\ up\ to\ \$1000|salsa\ allowance\ benefits\ up\ to\ \$1000|salsa\ allowance\ benefit\ \$125|salsa\ allowance\ benefits\ \$125|salsa\ allowance\ benefit\ \$175|salsa\ allowance\ benefits\ \$175|salsa\ allowance\ benefit\ for\ grandparents|salsa\ allowance\ benefits\ for\ grandparents|salsa\ allowance\ benefit\ for\ toddlers|salsa\ allowance\ benefits\ for\ toddlers|salsa\ allowance\ benefit\ for\ infants|salsa\ allowance\ benefits\ for\ infants|salsa\ allowance\ benefit\ for\ babies|salsa\ allowance\ benefits\ for\ babies|salsa\ allowance\ benefit\ for\ teens|salsa\ allowance\ benefits\ for\ teens|salsa\ allowance\ benefit\ for\ teenagers|salsa\ allowance\ benefits\ for\ teenagers|salsa\ allowance\ benefit\ for\ adults|salsa\ allowance\ benefits\ for\ adults|salsa\ allowance\ benefit\ for\ women|salsa\ allowance\ benefits\ for\ women|salsa\ allowance\ benefit\ for\ men|salsa\ allowance\ benefits\ for\ men|salsa\ allowance\ benefit\ for\ girls|salsa\ allowance\ benefits\ for\ girls|salsa\ allowance\ benefit\ for\ boys|salsa\ allowance\ benefits\ for\ boys|salsa\ allowance\ benefit\ ticket|salsa\ allowance\ benefits\ ticket|salsa\ allowance\ benefits\ voucher|salsa\ allowance\ benefit\ membership|salsa\ allowance\ benefits\ membership|salsa\ allowance\ benefit\ subscription|salsa\ allowance\ benefits\ subscription|salsa\ allowance\ benefit\ \$1500|salsa\ allowance\ benefits\ \$1500|salsa\ allowance\ benefit\ worth\ \$1500|salsa\ allowance\ benefits\ worth\ \$1500|salsa\ allowance\ benefit\ up\ to\ \$1500|salsa\ allowance\ benefits\ up\ to\ \$1500|salsa\ allowance\ benefit\ \$225|salsa\ allowance\ benefits\ \$225|salsa\ allowance\ benefit\ \$275|salsa\ allowance\ benefits\ \$275|salsa\ allowance\ benefit\ is\ included|salsa\ allowance\ benefits\ are\ included|salsa\ allowance\ benefit\ is\ provided|salsa\ allowance\ benefits\ are\ provided|salsa\ allowance\ benefit\ \-\ included|salsa\ allowance\ benefits\ \-\ included|salsa\ allowance\ benefit\ \-\ provided|salsa\ allowance\ benefits\ \-\ provided|a\ monthly\ salsa\ allowance\ benefit|a\ monthly\ salsa\ allowance\ benefits|the\ monthly\ salsa\ allowance\ benefit|salsa\ allowance\ benefit\ per\ month|salsa\ allowance\ benefits\ per\ month|salsa\ allowance\ benefit\ per\ year|salsa\ allowance\ benefits\ per\ year|salsa\ allowance\ benefit\ \(worth\ \$100\)|salsa\ allowance\ benefits\ \(worth\ \$100\)|salsa\ allowance\ benefit\ \&\ more|salsa\ allowance\ benefits\ \&\ more|salsa\ allowance\ benefit\ from\ day\ one|salsa\ allowance\ benefits\ from\ day\ one|salsa\ allowance\ benefit\ for\ every\ employee|salsa\ allowance\ benefits\ for\ every\ employee|salsa\ allowance\ benefit\ for\ each\ employee|salsa\ allowance\ benefits\ for\ each\ employee|salsa\ allowance\ benefit\ for\ every\ worker|salsa\ allowance\ benefits\ for\ every\ worker|salsa\ allowance\ benefit\ for\ each\ worker|salsa\ allowance\ benefits\ for\ each\ worker|salsa\ allowance\ benefit\ for\ employee|salsa\ allowance\ benefits\ for\ employee|salsa\ allowance\ benefit\ for\ worker|salsa\ allowance\ benefits\ for\ worker|salsa\ allowance\ benefit\ for\ all\ the\ staff|salsa\ allowance\ benefits\ for\ all\ the\ staff|salsa\ allowance\ benefit\ for\ all\ the\ employees|salsa\ allowance\ benefits\ for\ all\ the\ employees|salsa\ allowance\ benefit\ perks|salsa\ allowance\ benefits\ perks|salsa\ allowance\ benefit\ weekly|salsa\ allowance\ benefits\ weekly|salsa\ allowance\ benefit\ \$700|salsa\ allowance\ benefits\ \$700|salsa\ allowance\ benefit\ \$500|salsa\ allowance\ benefits\ \$500|salsa\ allowance\ benefit\ worth\ \$950|salsa\ allowance\ benefits\ worth\ \$950|salsa\ allowance\ benefit\ worth\ \$700|salsa\ allowance\ benefits\ worth\ \$700|salsa\ allowance\ benefit\ up\ to\ \$700|salsa\ allowance\ benefits\ up\ to\ \$700|salsa\ allowance\ benefit\ for\ sons|salsa\ allowance\ benefits\ for\ sons|salsa\ allowance\ benefit\ for\ daughters|salsa\ allowance\ benefits\ for\ daughters|salsa\ allowance\ benefit\ for\ siblings|salsa\ allowance\ benefits\ for\ siblings|salsa\ allowance\ benefit\ for\ brothers|salsa\ allowance\ benefits\ for\ brothers|salsa\ allowance\ benefit\ for\ sisters|salsa\ allowance\ benefits\ for\ sisters|salsa\ allowance\ benefit\ for\ husbands|salsa\ allowance\ benefits\ for\ husbands|salsa\ allowance\ benefit\ for\ wives|salsa\ allowance\ benefits\ for\ wives|salsa\ allowance\ benefit\ for\ grandchildren|salsa\ allowance\ benefits\ for\ grandchildren|salsa\ allowance\ benefit\ for\ nieces|salsa\ allowance\ benefits\ for\ nieces|salsa\ allowance\ benefit\ for\ nephews|salsa\ allowance\ benefits\ for\ nephews|salsa\ allowance\ benefit\ for\ uncles|salsa\ allowance\ benefits\ for\ uncles|salsa\ allowance\ benefit\ for\ aunts|salsa\ allowance\ benefits\ for\ aunts|salsa\ allowance\ benefit\ for\ cousins|salsa\ allowance\ benefits\ for\ cousins|salsa\ allowance\ benefit\ wallet|salsa\ allowance\ benefits\ wallet|salsa\ allowance\ benefit\ gift|salsa\ allowance\ benefits\ gift|salsa\ allowance\ benefit\ coupon|salsa\ allowance\ benefits\ coupon|salsa\ allowance\ benefit\ deal|salsa\ allowance\ benefits\ deal|salsa\ allowance\ benefit\ credit\ card|salsa\ allowance\ benefits\ credit\ card|salsa\ allowance\ benefit\ gift\ card|salsa\ allowance\ benefits\ gift\ card|salsa\ allowance\ benefit\ \$2000|salsa\ allowance\ benefits\ \$2000|salsa\ allowance\ benefit\ worth\ \$2000|salsa\ allowance\ benefits\ worth\ \$2000|salsa\ allowance\ benefit\ up\ to\ \$2000|salsa\ allowance\ benefits\ up\ to\ \$2000|salsa\ allowance\ benefit\ \$325|salsa\ allowance\ benefits\ \$325|salsa\ allowance\ benefit\ \$375|salsa\ allowance\ benefits\ \$375|salsa\ allowance\ benefit…|salsa\ allowance\ benefits…|salsa\ allowance\ benefit\ …|salsa\ allowance\ benefits\ …|salsa\ allowance\ benefit\-|salsa\ allowance\ benefits\-|salsa\ allowance\ benefit\ \-|salsa\ allowance\ benefits\ \-|salsa\ allowance\ benefit–|salsa\ allowance\ benefits–|salsa\ allowance\ benefit—|salsa\ allowance\ benefits—|salsa\ allowance\ benefit\ wallet\ for\ employees|salsa\ allowance\ benefits\ wallet\ for\ employees|salsa\ allowance\ benefit\ wallet\ for\ staff|salsa\ allowance\ benefits\ wallet\ for\ staff|salsa\ allowance\ benefit\ for\ in\-laws|salsa\ allowance\ benefits\ for\ in\-laws|salsa\ allowance\ benefit\ for\ stepchildren|salsa\ allowance\ benefits\ for\ stepchildren|salsa\ allowance\ benefit\ for\ stepkids|salsa\ allowance\ benefits\ for\ stepkids|salsa\ allowance\ benefit\ for\ foster\ children|salsa\ allowance\ benefits\ for\ foster\ children|salsa\ allowance\ benefit\ for\ adopted\ children|salsa\ allowance\ benefits\ for\ adopted\ children|salsa\ allowance\ benefit\ for\ godchildren|salsa\ allowance\ benefits\ for\ godchildren|salsa\ allowance\ benefit\ for\ grandsons|salsa\ allowance\ benefits\ for\ grandsons|salsa\ allowance\ benefit\ for\ granddaughters|salsa\ allowance\ benefits\ for\ granddaughters|salsa\ allowance\ benefit\ for\ great\-grandchildren|salsa\ allowance\ benefits\ for\ great\-grandchildren|salsa\ allowance\ benefit\ for\ parents\-in\-law|salsa\ allowance\ benefits\ for\ parents\-in\-law|salsa\ allowance\ benefit\ for\ mothers\-in\-law|salsa\ allowance\ benefits\ for\ mothers\-in\-law|salsa\ allowance\ benefit\ for\ fathers\-in\-law|salsa\ allowance\ benefits\ for\ fathers\-in\-law|salsa\ allowance\ benefit\ for\ sisters\-in\-law|salsa\ allowance\ benefits\ for\ sisters\-in\-law|salsa\ allowance\ benefit\ for\ brothers\-in\-law|salsa\ allowance\ benefits\ for\ brothers\-in\-law|salsa\ allowance\ benefit\ check|salsa\ allowance\ benefits\ check|salsa\ allowance\ benefit\ payout|salsa\ allowance\ benefits\ payout|salsa\ allowance\ benefit\ app|salsa\ allowance\ benefits\ app|salsa\ allowance\ benefit\ portal|salsa\ allowance\ benefits\ portal|salsa\ allowance\ benefit\ account|salsa\ allowance\ benefits\ account|salsa\ allowance\ benefit\ balance|salsa\ allowance\ benefits\ balance|salsa\ allowance\ benefit\ \$2500|salsa\ allowance\ benefits\ \$2500|salsa\ allowance\ benefit\ worth\ \$2500|salsa\ allowance\ benefits\ worth\ \$2500|salsa\ allowance\ benefit\ up\ to\ \$2500|salsa\ allowance\ benefits\ up\ to\ \$2500|salsa\ allowance\ benefit\ \$100|salsa\ allowance\ benefits\ \$100|salsa\ allowance\ benefit\ \$425|salsa\ allowance\ benefits\ \$425|salsa\ allowance\ benefit\ \$475|salsa\ allowance\ benefits\ \$475|salsa\ allowance\ benefit\ each\ month|salsa\ allowance\ benefits\ each\ month|salsa\ allowance\ benefit\ every\ month|salsa\ allowance\ benefits\ every\ month|salsa\ allowance\ benefit\ each\ year|salsa\ allowance\ benefits\ each\ year|salsa\ allowance\ benefit\ every\ year|salsa\ allowance\ benefits\ every\ year|salsa\ allowance\ benefit\ each\ week|salsa\ allowance\ benefits\ each\ week|salsa\ allowance\ benefit\ every\ week|salsa\ allowance\ benefits\ every\ week|salsa\ allowance\ benefit\ each\ day|salsa\ allowance\ benefits\ each\ day|salsa\ allowance\ benefit\ every\ day|salsa\ allowance\ benefits\ every\ day|salsa\ allowance\ benefit\ per\ week|salsa\ allowance\ benefits\ per\ week|salsa\ allowance\ benefit\ per\ day|salsa\ allowance\ benefits\ per\ day|salsa\ allowance\ benefit;|salsa\ allowance\ benefits;|salsa\ allowance\ benefit,|salsa\ allowance\ benefits,|salsa\ allowance\ benefit\ check\ for\ employees|salsa\ allowance\ benefits\ check\ for\ employees|salsa\ allowance\ benefit\ account\ for\ staff|salsa\ allowance\ benefits\ account\ for\ staff|free\ salsa\ allowance\ benefits\ for\ all\ staff|free\ salsa\ allowance\ benefit\ for\ all\ employees|free\ salsa\ allowance\ benefits\ for\ all\ employees|free\ salsa\ allowance\ benefits\ for\ team|free\ salsa\ allowance\ benefit\ for\ volunteers|free\ salsa\ allowance\ benefits\ for\ volunteers|free\ salsa\ allowance\ benefit\ for\ workers|free\ salsa\ allowance\ benefits\ for\ workers|free\ salsa\ allowance\ benefit\ for\ everyone|free\ salsa\ allowance\ benefits\ for\ everyone|free\ salsa\ allowance\ benefit\ for\ team\ members|free\ salsa\ allowance\ benefits\ for\ team\ members|free\ salsa\ allowance\ benefit\ for\ colleagues|free\ salsa\ allowance\ benefits\ for\ colleagues|includes\ salsa\ allowance\ benefit\ for\ staff|includes\ salsa\ allowance\ benefits\ for\ staff|includes\ salsa\ allowance\ benefit\ for\ employees|includes\ salsa\ allowance\ benefits\ for\ employees|includes\ salsa\ allowance\ benefit\ for\ all\ staff|includes\ salsa\ allowance\ benefits\ for\ all\ staff|includes\ salsa\ allowance\ benefit\ for\ all\ employees|includes\ salsa\ allowance\ benefits\ for\ all\ employees|includes\ salsa\ allowance\ benefit\ for\ team|includes\ salsa\ allowance\ benefits\ for\ team|includes\ salsa\ allowance\ benefit\ for\ volunteers|includes\ salsa\ allowance\ benefits\ for\ volunteers|includes\ salsa\ allowance\ benefit\ for\ workers|includes\ salsa\ allowance\ benefits\ for\ workers|includes\ salsa\ allowance\ benefit\ for\ everyone|includes\ salsa\ allowance\ benefits\ for\ everyone|includes\ salsa\ allowance\ benefit\ for\ team\ members|includes\ salsa\ allowance\ benefits\ for\ team\ members|includes\ salsa\ allowance\ benefit\ for\ colleagues|includes\ salsa\ allowance\ benefits\ for\ colleagues|with\ salsa\ allowance\ benefit\ for\ staff|with\ salsa\ allowance\ benefits\ for\ staff|with\ salsa\ allowance\ benefit\ for\ employees|with\ salsa\ allowance\ benefits\ for\ employees|with\ salsa\ allowance\ benefit\ for\ all\ staff|with\ salsa\ allowance\ benefits\ for\ all\ staff|with\ salsa\ allowance\ benefit\ for\ all\ employees|with\ salsa\ allowance\ benefits\ for\ all\ employees|with\ salsa\ allowance\ benefit\ for\ team|with\ salsa\ allowance\ benefits\ for\ team|with\ salsa\ allowance\ benefit\ for\ volunteers|with\ salsa\ allowance\ benefits\ for\ volunteers|with\ salsa\ allowance\ benefit\ for\ workers|with\ salsa\ allowance\ benefits\ for\ workers|with\ salsa\ allowance\ benefit\ for\ everyone|with\ salsa\ allowance\ benefits\ for\ everyone|with\ salsa\ allowance\ benefit\ for\ team\ members|with\ salsa\ allowance\ benefits\ for\ team\ members|with\ salsa\ allowance\ benefit\ for\ colleagues|with\ salsa\ allowance\ benefits\ for\ colleagues|our\ salsa\ allowance\ benefits\ for\ employees|our\ salsa\ allowance\ benefit\ for\ all\ staff|our\ salsa\ allowance\ benefits\ for\ all\ staff|our\ salsa\ allowance\ benefit\ for\ all\ employees|our\ salsa\ allowance\ benefits\ for\ all\ employees|our\ salsa\ allowance\ benefits\ for\ team|our\ salsa\ allowance\ benefit\ for\ volunteers|our\ salsa\ allowance\ benefits\ for\ volunteers|our\ salsa\ allowance\ benefit\ for\ workers|our\ salsa\ allowance\ benefits\ for\ workers|our\ salsa\ allowance\ benefit\ for\ everyone|our\ salsa\ allowance\ benefits\ for\ everyone|our\ salsa\ allowance\ benefit\ for\ team\ members|our\ salsa\ allowance\ benefits\ for\ team\ members|our\ salsa\ allowance\ benefit\ for\ colleagues|our\ salsa\ allowance\ benefits\ for\ colleagues|your\ salsa\ allowance\ benefits\ for\ staff|your\ salsa\ allowance\ benefit\ for\ employees|your\ salsa\ allowance\ benefits\ for\ employees|your\ salsa\ allowance\ benefit\ for\ all\ staff|your\ salsa\ allowance\ benefits\ for\ all\ staff|your\ salsa\ allowance\ benefit\ for\ all\ employees|your\ salsa\ allowance\ benefits\ for\ all\ employees|your\ salsa\ allowance\ benefit\ for\ team|your\ salsa\ allowance\ benefits\ for\ team|your\ salsa\ allowance\ benefit\ for\ volunteers|your\ salsa\ allowance\ benefits\ for\ volunteers|your\ salsa\ allowance\ benefit\ for\ workers|your\ salsa\ allowance\ benefits\ for\ workers|your\ salsa\ allowance\ benefit\ for\ everyone|your\ salsa\ allowance\ benefits\ for\ everyone|your\ salsa\ allowance\ benefit\ for\ team\ members|your\ salsa\ allowance\ benefits\ for\ team\ members|your\ salsa\ allowance\ benefit\ for\ colleagues|your\ salsa\ allowance\ benefits\ for\ colleagues|salsa\ allowance\ benefit\ for\ widows|salsa\ allowance\ benefits\ for\ widows|salsa\ allowance\ benefit\ for\ widowers|salsa\ allowance\ benefits\ for\ widowers|salsa\ allowance\ benefit\ for\ orphans|salsa\ allowance\ benefits\ for\ orphans|salsa\ allowance\ benefit\ for\ foster\ parents|salsa\ allowance\ benefits\ for\ foster\ parents|salsa\ allowance\ benefit\ for\ single\ parents|salsa\ allowance\ benefits\ for\ single\ parents|salsa\ allowance\ benefit\ for\ new\ parents|salsa\ allowance\ benefits\ for\ new\ parents|salsa\ allowance\ benefit\ for\ expecting\ mothers|salsa\ allowance\ benefits\ for\ expecting\ mothers|salsa\ allowance\ benefit\ for\ pregnant\ women|salsa\ allowance\ benefits\ for\ pregnant\ women|salsa\ allowance\ benefit\ helpline|salsa\ allowance\ benefits\ helpline|salsa\ allowance\ benefit\ hotline|salsa\ allowance\ benefits\ hotline|salsa\ allowance\ benefit\ center|salsa\ allowance\ benefits\ center|salsa\ allowance\ benefit\ centre|salsa\ allowance\ benefits\ centre|salsa\ allowance\ benefit\ office|salsa\ allowance\ benefits\ office|salsa\ allowance\ benefit\ desk|salsa\ allowance\ benefits\ desk|salsa\ allowance\ benefit\ line|salsa\ allowance\ benefits\ line|salsa\ allowance\ benefit\ \$3000|salsa\ allowance\ benefits\ \$3000|salsa\ allowance\ benefit\ worth\ \$3000|salsa\ allowance\ benefits\ worth\ \$3000|salsa\ allowance\ benefit\ up\ to\ \$3000|salsa\ allowance\ benefits\ up\ to\ \$3000|salsa\ allowance\ benefit\ \$525|salsa\ allowance\ benefits\ \$525|salsa\ allowance\ benefit\ \$575|salsa\ allowance\ benefits\ \$575|salsa\ allowance\ benefit\ twice\ a\ month|salsa\ allowance\ benefits\ twice\ a\ month|salsa\ allowance\ benefit\ twice\ a\ year|salsa\ allowance\ benefits\ twice\ a\ year|salsa\ allowance\ benefit\ once\ a\ month|salsa\ allowance\ benefits\ once\ a\ month|salsa\ allowance\ benefit\ once\ a\ year|salsa\ allowance\ benefits\ once\ a\ year|salsa\ allowance\ benefit\.\.|salsa\ allowance\ benefits\.\.|free\ salsa\-allowance\ benefit|free\ salsa\-allowance\ benefits|includes\ salsa\-allowance\ benefit|includes\ salsa\-allowance\ benefits|with\ salsa\-allowance\ benefit|with\ salsa\-allowance\ benefits|our\ salsa\-allowance\ benefit|our\ salsa\-allowance\ benefits|your\ salsa\-allowance\ benefit|your\ salsa\-allowance\ benefits|a\ salsa\-allowance\ benefits|the\ salsa\-allowance\ benefit|monthly\ salsa\-allowance\ benefit|monthly\ salsa\-allowance\ benefits|annual\ salsa\-allowance\ benefit|annual\ salsa\-allowance\ benefits|generous\ salsa\-allowance\ benefit|generous\ salsa\-allowance\ benefits|paid\ salsa\-allowance\ benefit|paid\ salsa\-allowance\ benefits|salsa\-allowance\ benefits\ for\ employees|salsa\-allowance\ benefits\ for\ all\ staff|salsa\-allowance\ benefits\ for\ all\ employees|salsa\-allowance\ benefits\ for\ team|salsa\-allowance\ benefit\ for\ volunteers|salsa\-allowance\ benefits\ for\ volunteers|salsa\-allowance\ benefit\ for\ workers|salsa\-allowance\ benefits\ for\ workers|salsa\-allowance\ benefit\ for\ everyone|salsa\-allowance\ benefits\ for\ everyone|salsa\-allowance\ benefit\ for\ team\ members|salsa\-allowance\ benefits\ for\ team\ members|salsa\-allowance\ benefit\ for\ colleagues|salsa\-allowance\ benefits\ for\ colleagues|salsa\-allowance\ benefit\ for\ contractors|salsa\-allowance\ benefits\ for\ contractors|salsa\-allowance\ benefit\ for\ interns|salsa\-allowance\ benefits\ for\ interns|salsa\-allowance\ benefit\ package|salsa\-allowance\ benefits\ package|salsa\-allowance\ benefit\ scheme|salsa\-allowance\ benefits\ scheme|salsa\-allowance\ benefit\ policy|salsa\-allowance\ benefits\ policy|salsa\-allowance\ benefit\ perk|salsa\-allowance\ benefits\ perk|salsa\-allowance\ benefit\ options|salsa\-allowance\ benefits\ options|salsa\ allowance\ benefit\ \$3500|salsa\ allowance\ benefits\ \$3500|salsa\ allowance\ benefit\ worth\ \$3500|salsa\ allowance\ benefits\ worth\ \$3500|salsa\ allowance\ benefit\ up\ to\ \$3500|salsa\ allowance\ benefits\ up\ to\ \$3500|salsa\ allowance\ benefit\ \$625|salsa\ allowance\ benefits\ \$625|salsa\ allowance\ benefit\ \$675|salsa\ allowance\ benefits\ \$675|salsa\ allowance\ benefit\ for\ stepparents|salsa\ allowance\ benefits\ for\ stepparents|salsa\ allowance\ benefit\ for\ stepmothers|salsa\ allowance\ benefits\ for\ stepmothers|salsa\ allowance\ benefit\ for\ stepfathers|salsa\ allowance\ benefits\ for\ stepfathers|salsa\ allowance\ benefit\ for\ godparents|salsa\ allowance\ benefits\ for\ godparents|salsa\ allowance\ benefit\ for\ godmothers|salsa\ allowance\ benefits\ for\ godmothers|salsa\ allowance\ benefit\ for\ godfathers|salsa\ allowance\ benefits\ for\ godfathers|salsa\ allowance\ benefit\ for\ boyfriends|salsa\ allowance\ benefits\ for\ boyfriends|salsa\ allowance\ benefit\ for\ girlfriends|salsa\ allowance\ benefits\ for\ girlfriends|salsa\ allowance\ benefit\ marketplace|salsa\ allowance\ benefits\ marketplace|salsa\ allowance\ benefit\ store|salsa\ allowance\ benefits\ store|salsa\ allowance\ benefit\ shop|salsa\ allowance\ benefits\ shop|salsa\ allowance\ benefit\ catalog|salsa\ allowance\ benefits\ catalog|salsa\ allowance\ benefit\ catalogue|salsa\ allowance\ benefits\ catalogue|salsa\ allowance\ benefit\ directory|salsa\ allowance\ benefits\ directory|salsa\ allowance\ benefit\ guide|salsa\ allowance\ benefits\ guide|salsa\ allowance\ benefit\ handbook|salsa\ allowance\ benefits\ handbook|salsa\ allowance\ benefit\ every\ other\ month|salsa\ allowance\ benefits\ every\ other\ month|salsa\ allowance\ benefit\ every\ other\ year|salsa\ allowance\ benefits\ every\ other\ year|salsa\ allowance\ benefit\ every\ other\ week|salsa\ allowance\ benefits\ every\ other\ week|salsa\ allowance\ benefit\ twice\ weekly|salsa\ allowance\ benefits\ twice\ weekly|salsa\ allowance\ benefit\ twice\ monthly|salsa\ allowance\ benefits\ twice\ monthly|salsa\ allowance\ benefit\ twice\ yearly|salsa\ allowance\ benefits\ twice\ yearly|salsa\ allowance\ benefit\ once\ weekly|salsa\ allowance\ benefits\ once\ weekly|salsa\ allowance\ benefits\.\.\.|"salsa\ allowance\ benefit"|"salsa\ allowance\ benefits"|'salsa\ allowance\ benefit'|'salsa\ allowance\ benefits'|“salsa\ allowance\ benefit”|“salsa\ allowance\ benefits”|‘salsa\ allowance\ benefit’|‘salsa\ allowance\ benefits’|\[salsa\ allowance\ benefit\]|\[salsa\ allowance\ benefits\]|\{salsa\ allowance\ benefit\}|\{salsa\ allowance\ benefits\}|«salsa\ allowance\ benefit»|«salsa\ allowance\ benefits»|\(salsa\ allowance\ benefit|\(salsa\ allowance\ benefits|\[salsa\ allowance\ benefit|\[salsa\ allowance\ benefits|salsa​\ allowance\ benefit|salsa​\ allowance\ benefits|salsa\ allowance\ bene​fit|salsa\ allowance\ bene​fits|salsa‌\ allowance\ benefit|salsa‌\ allowance\ benefits|salsa\ allowance\ bene‌fit|salsa\ allowance\ bene‌fits|salsa‍\ allowance\ benefit|salsa‍\ allowance\ benefits|salsa\ allowance\ bene‍fit|salsa\ allowance\ bene‍fits|salsa­\ allowance\ benefit|salsa­\ allowance\ benefits|salsa\ allowance\ bene­fit|salsa\ allowance\ bene­fits|salsa⁠\ allowance\ benefit|salsa⁠\ allowance\ benefits|salsa\ allowance\ bene⁠fit|salsa\ allowance\ bene⁠fits|salsa﻿\ allowance\ benefit|salsa﻿\ allowance\ benefits|salsa\ allowance\ bene﻿fit|salsa\ allowance\ bene﻿fits|salsa\ allowance\ benefit\ \&\ perks|salsa\ allowance\ benefits\ \&\ perks|salsa\ allowance\ benefit\ \+\ perks|salsa\ allowance\ benefits\ \+\ perks|salsa\ allowance\ benefit\ \&\ benefits|salsa\ allowance\ benefits\ \&\ benefits|salsa\ allowance\ benefit\ \+\ benefits|salsa\ allowance\ benefits\ \+\ benefits|salsa\ allowance\ benefit\ \&\ extras|salsa\ allowance\ benefits\ \&\ extras|salsa\ allowance\ benefit\ \+\ extras|salsa\ allowance\ benefits\ \+\ extras|plus\ salsa\ allowance\ benefit|plus\ salsa\ allowance\ benefits|plus\ salsa\ allowance\ benefit\ program|plus\ salsa\ allowance\ benefits\ program|also\ salsa\ allowance\ benefit|also\ salsa\ allowance\ benefits|also\ salsa\ allowance\ benefit\ program|also\ salsa\ allowance\ benefits\ program|our\ salsa\ allowance\ benefit\ scheme|our\ salsa\ allowance\ benefits\ scheme|our\ salsa\ allowance\ benefit\ perk|our\ salsa\ allowance\ benefits\ perk|your\ salsa\ allowance\ benefits\ program|your\ salsa\ allowance\ benefits\ plan|your\ salsa\ allowance\ benefit\ package|your\ salsa\ allowance\ benefits\ package|your\ salsa\ allowance\ benefit\ scheme|your\ salsa\ allowance\ benefits\ scheme|your\ salsa\ allowance\ benefit\ perk|your\ salsa\ allowance\ benefits\ perk|the\ salsa\ allowance\ benefits\ program|the\ salsa\ allowance\ benefits\ scheme|the\ salsa\ allowance\ benefits\ perk|a\ salsa\ allowance\ benefits\ scheme|a\ salsa\ allowance\ benefits\ perk|free\ salsa\ allowance\ benefit\ package|free\ salsa\ allowance\ benefits\ package|free\ salsa\ allowance\ benefit\ scheme|free\ salsa\ allowance\ benefits\ scheme|free\ salsa\ allowance\ benefit\ perk|free\ salsa\ allowance\ benefits\ perk|staff\ salsa\ allowance\ benefits\ program|staff\ salsa\ allowance\ benefit\ plan|staff\ salsa\ allowance\ benefits\ plan|staff\ salsa\ allowance\ benefit\ package|staff\ salsa\ allowance\ benefits\ package|staff\ salsa\ allowance\ benefit\ scheme|staff\ salsa\ allowance\ benefits\ scheme|staff\ salsa\ allowance\ benefit\ perk|staff\ salsa\ allowance\ benefits\ perk|employee\ salsa\ allowance\ benefits\ plan|employee\ salsa\ allowance\ benefit\ package|employee\ salsa\ allowance\ benefits\ package|employee\ salsa\ allowance\ benefit\ scheme|employee\ salsa\ allowance\ benefits\ scheme|employee\ salsa\ allowance\ benefit\ perk|employee\ salsa\ allowance\ benefits\ perk|monthly\ salsa\ allowance\ benefit\ scheme|monthly\ salsa\ allowance\ benefits\ scheme|monthly\ salsa\ allowance\ benefit\ perk|monthly\ salsa\ allowance\ benefits\ perk|annual\ salsa\ allowance\ benefits\ program|annual\ salsa\ allowance\ benefits\ plan|annual\ salsa\ allowance\ benefits\ package|annual\ salsa\ allowance\ benefit\ scheme|annual\ salsa\ allowance\ benefits\ scheme|annual\ salsa\ allowance\ benefit\ perk|annual\ salsa\ allowance\ benefits\ perk|generous\ salsa\ allowance\ benefits\ plan|generous\ salsa\ allowance\ benefits\ package|generous\ salsa\ allowance\ benefit\ scheme|generous\ salsa\ allowance\ benefits\ scheme|generous\ salsa\ allowance\ benefit\ perk|generous\ salsa\ allowance\ benefits\ perk|paid\ salsa\ allowance\ benefit\ program|paid\ salsa\ allowance\ benefits\ program|paid\ salsa\ allowance\ benefit\ plan|paid\ salsa\ allowance\ benefits\ plan|paid\ salsa\ allowance\ benefit\ package|paid\ salsa\ allowance\ benefits\ package|paid\ salsa\ allowance\ benefit\ scheme|paid\ salsa\ allowance\ benefits\ scheme|paid\ salsa\ allowance\ benefit\ perk|paid\ salsa\ allowance\ benefits\ perk|includes\ salsa\ allowance\ benefits\ program|includes\ salsa\ allowance\ benefit\ plan|includes\ salsa\ allowance\ benefits\ plan|includes\ salsa\ allowance\ benefit\ package|includes\ salsa\ allowance\ benefits\ package|includes\ salsa\ allowance\ benefit\ scheme|includes\ salsa\ allowance\ benefits\ scheme|includes\ salsa\ allowance\ benefit\ perk|includes\ salsa\ allowance\ benefits\ perk|with\ salsa\ allowance\ benefit\ program|with\ salsa\ allowance\ benefits\ program|with\ salsa\ allowance\ benefit\ plan|with\ salsa\ allowance\ benefits\ plan|with\ salsa\ allowance\ benefit\ package|with\ salsa\ allowance\ benefits\ package|with\ salsa\ allowance\ benefit\ scheme|with\ salsa\ allowance\ benefits\ scheme|with\ salsa\ allowance\ benefit\ perk|with\ salsa\ allowance\ benefits\ perk|salsa\ allowance\ benefit\ for\ fiances|salsa\ allowance\ benefits\ for\ fiances|salsa\ allowance\ benefit\ for\ fiancees|salsa\ allowance\ benefits\ for\ fiancees|salsa\ allowance\ benefit\ for\ roommates|salsa\ allowance\ benefits\ for\ roommates|salsa\ allowance\ benefit\ for\ housemates|salsa\ allowance\ benefits\ for\ housemates|salsa\ allowance\ benefit\ for\ neighbors|salsa\ allowance\ benefits\ for\ neighbors|salsa\ allowance\ benefit\ for\ neighbours|salsa\ allowance\ benefits\ for\ neighbours|salsa\ allowance\ benefit\ for\ guests|salsa\ allowance\ benefits\ for\ guests|salsa\ allowance\ benefit\ for\ visitors|salsa\ allowance\ benefits\ for\ visitors|salsa\ allowance\ benefit\ lounge|salsa\ allowance\ benefits\ lounge|salsa\ allowance\ benefit\ room|salsa\ allowance\ benefits\ room|salsa\ allowance\ benefit\ space|salsa\ allowance\ benefits\ space|salsa\ allowance\ benefit\ area|salsa\ allowance\ benefits\ area|salsa\ allowance\ benefit\ zone|salsa\ allowance\ benefits\ zone|salsa\ allowance\ benefit\ corner|salsa\ allowance\ benefits\ corner|salsa\ allowance\ benefit\ hub|salsa\ allowance\ benefits\ hub|salsa\ allowance\ benefit\ club|salsa\ allowance\ benefits\ club|salsa\ allowance\ benefit\ \$4000|salsa\ allowance\ benefits\ \$4000|salsa\ allowance\ benefit\ worth\ \$4000|salsa\ allowance\ benefits\ worth\ \$4000|salsa\ allowance\ benefit\ up\ to\ \$4000|salsa\ allowance\ benefits\ up\ to\ \$4000|salsa\ allowance\ benefit\ \$725|salsa\ allowance\ benefits\ \$725|salsa\ allowance\ benefit\ \$775|salsa\ allowance\ benefits\ \$775|salsa\ allowance\ benefit\ every\ fortnight|salsa\ allowance\ benefits\ every\ fortnight|salsa\ allowance\ benefit\ fortnightly|salsa\ allowance\ benefits\ fortnightly|salsa\ allowance\ benefit\ biweekly|salsa\ allowance\ benefits\ biweekly|salsa\ allowance\ benefit\ every\ two\ weeks|salsa\ allowance\ benefits\ every\ two\ weeks|salsa\ allowance\ benefit\ every\ two\ months|salsa\ allowance\ benefits\ every\ two\ months|salsa\ allowance\ benefit\~|salsa\ allowance\ benefits\~|salsa\ allowance\ benefit\*|salsa\ allowance\ benefits\*|salsa\ allowance\ benefit\ for\ landlords|salsa\ allowance\ benefits\ for\ landlords|salsa\ allowance\ benefit\ for\ landladies|salsa\ allowance\ benefits\ for\ landladies|salsa\ allowance\ benefit\ for\ tenants|salsa\ allowance\ benefits\ for\ tenants|salsa\ allowance\ benefit\ for\ renters|salsa\ allowance\ benefits\ for\ renters|salsa\ allowance\ benefit\ for\ homeowners|salsa\ allowance\ benefits\ for\ homeowners|salsa\ allowance\ benefit\ for\ residents|salsa\ allowance\ benefits\ for\ residents|salsa\ allowance\ benefit\ for\ occupants|salsa\ allowance\ benefits\ for\ occupants|salsa\ allowance\ benefit\ for\ dwellers|salsa\ allowance\ benefits\ for\ dwellers|salsa\ allowance\ benefit\ for\ lodgers|salsa\ allowance\ benefits\ for\ lodgers|salsa\ allowance\ benefit\ for\ boarders|salsa\ allowance\ benefits\ for\ boarders|salsa\ allowance\ benefit\ arena|salsa\ allowance\ benefits\ arena|salsa\ allowance\ benefit\ stadium|salsa\ allowance\ benefits\ stadium|salsa\ allowance\ benefit\ venue|salsa\ allowance\ benefits\ venue|salsa\ allowance\ benefit\ campus|salsa\ allowance\ benefits\ campus|salsa\ allowance\ benefit\ facility|salsa\ allowance\ benefits\ facility|salsa\ allowance\ benefit\ complex|salsa\ allowance\ benefits\ complex|salsa\ allowance\ benefit\ pavilion|salsa\ allowance\ benefits\ pavilion|salsa\ allowance\ benefit\ terrace|salsa\ allowance\ benefits\ terrace|salsa\ allowance\ benefit\ balcony|salsa\ allowance\ benefits\ balcony|salsa\ allowance\ benefit\ deck|salsa\ allowance\ benefits\ deck|salsa\ allowance\ benefit\ patio|salsa\ allowance\ benefits\ patio|salsa\ allowance\ benefit\ \$4500|salsa\ allowance\ benefits\ \$4500|salsa\ allowance\ benefit\ worth\ \$4500|salsa\ allowance\ benefits\ worth\ \$4500|salsa\ allowance\ benefit\ up\ to\ \$4500|salsa\ allowance\ benefits\ up\ to\ \$4500|salsa\ allowance\ benefit\ \$825|salsa\ allowance\ benefits\ \$825|salsa\ allowance\ benefit\ \$875|salsa\ allowance\ benefits\ \$875|salsa\ allowance\ benefit\ each\ quarter|salsa\ allowance\ benefits\ each\ quarter|salsa\ allowance\ benefit\ per\ quarter|salsa\ allowance\ benefits\ per\ quarter|salsa\ allowance\ benefit\ every\ semester|salsa\ allowance\ benefits\ every\ semester|salsa\ allowance\ benefit\ each\ semester|salsa\ allowance\ benefits\ each\ semester|salsa\ allowance\ benefit\ per\ semester|salsa\ allowance\ benefits\ per\ semester|salsa\ allowance\ benefit\ every\ trimester|salsa\ allowance\ benefits\ every\ trimester|salsa\ allowance\ benefit\^|salsa\ allowance\ benefits\^|salsa\ allowance\ benefit\#|salsa\ allowance\ benefits\#|salsa\ allowance\ benefit@|salsa\ allowance\ benefits@|•salsa\ allowance\ benefit|•salsa\ allowance\ benefits|\*\ salsa\ allowance\ benefit|\*\ salsa\ allowance\ benefits|>\ salsa\ allowance\ benefit|>\ salsa\ allowance\ benefits|—\ salsa\ allowance\ benefit|—\ salsa\ allowance\ benefits|–\ salsa\ allowance\ benefit|–\ salsa\ allowance\ benefits|enjoy\ salsa\ allowance\ benefit|enjoy\ salsa\ allowance\ benefits|enjoy\ salsa\ allowance\ benefit\ program|enjoy\ salsa\ allowance\ benefits\ program|get\ salsa\ allowance\ benefit|get\ salsa\ allowance\ benefits|get\ salsa\ allowance\ benefit\ program|get\ salsa\ allowance\ benefits\ program|receive\ salsa\ allowance\ benefit|receive\ salsa\ allowance\ benefits|receive\ salsa\ allowance\ benefit\ program|receive\ salsa\ allowance\ benefits\ program|offering\ salsa\ allowance\ benefit|offering\ salsa\ allowance\ benefits|offering\ salsa\ allowance\ benefit\ program|offering\ salsa\ allowance\ benefits\ program|providing\ salsa\ allowance\ benefit|providing\ salsa\ allowance\ benefits|providing\ salsa\ allowance\ benefit\ program|providing\ salsa\ allowance\ benefits\ program|featuring\ salsa\ allowance\ benefit|featuring\ salsa\ allowance\ benefits|featuring\ salsa\ allowance\ benefit\ program|featuring\ salsa\ allowance\ benefits\ program|salsa\ allowance\ benefit\ \&\ rewards|salsa\ allowance\ benefits\ \&\ rewards|salsa\ allowance\ benefit\ \+\ rewards|salsa\ allowance\ benefits\ \+\ rewards|salsa\ allowance\ benefit\ \&\ savings|salsa\ allowance\ benefits\ \&\ savings|salsa\ allowance\ benefit\ \+\ savings|salsa\ allowance\ benefits\ \+\ savings|salsa\ allowance\ benefit\ \&\ discounts|salsa\ allowance\ benefits\ \&\ discounts|salsa\ allowance\ benefit\ \+\ discounts|salsa\ allowance\ benefits\ \+\ discounts|‹salsa\ allowance\ benefit›|‹salsa\ allowance\ benefits›|„salsa\ allowance\ benefit“|„salsa\ allowance\ benefits“|〈salsa\ allowance\ benefit〉|〈salsa\ allowance\ benefits〉|​salsa\ allowance\ benefit|​salsa\ allowance\ benefits|salsa\ allowance\ benefit​|salsa\ allowance\ benefits​|⁠salsa\ allowance\ benefit|⁠salsa\ allowance\ benefits|salsa\ allowance\ benefit⁠|salsa\ allowance\ benefits⁠|﻿salsa\ allowance\ benefit|﻿salsa\ allowance\ benefits|salsa\ allowance\ benefit﻿|salsa\ allowance\ benefits﻿|great\ salsa\ allowance\ benefit|great\ salsa\ allowance\ benefits|great\ salsa\ allowance\ benefit\ program|discounted\ salsa\ allowance\ benefit|discounted\ salsa\ allowance\ benefits|discounted\ salsa\ allowance\ benefit\ program|employer\-paid\ salsa\ allowance\ benefit|employer\-paid\ salsa\ allowance\ benefits|employer\-paid\ salsa\ allowance\ benefit\ program|company\-paid\ salsa\ allowance\ benefit|company\-paid\ salsa\ allowance\ benefits|company\-paid\ salsa\ allowance\ benefit\ program|exclusive\ salsa\ allowance\ benefit|exclusive\ salsa\ allowance\ benefits|exclusive\ salsa\ allowance\ benefit\ program|premium\ salsa\ allowance\ benefit|premium\ salsa\ allowance\ benefits|premium\ salsa\ allowance\ benefit\ program|salsa\ allowance\ benefit\ after\ probation|salsa\ allowance\ benefits\ after\ probation|salsa\ allowance\ benefit\ for\ part\-time\ employees|salsa\ allowance\ benefits\ for\ part\-time\ employees|salsa\ allowance\ benefit\ for\ full\-time\ employees|salsa\ allowance\ benefits\ for\ full\-time\ employees|salsa\ allowance\ benefit\?\?|salsa\ allowance\ benefits\?\?|salsa\ allowance\ benefits!\?|salsa\ allowance\ benefit\ for\ customers|salsa\ allowance\ benefits\ for\ customers|salsa\ allowance\ benefit\ for\ clients|salsa\ allowance\ benefits\ for\ clients|salsa\ allowance\ benefits\ for\ members|salsa\ allowance\ benefit\ for\ subscribers|salsa\ allowance\ benefits\ for\ subscribers|salsa\ allowance\ benefit\ for\ patrons|salsa\ allowance\ benefits\ for\ patrons|salsa\ allowance\ benefit\ for\ shoppers|salsa\ allowance\ benefits\ for\ shoppers|salsa\ allowance\ benefit\ for\ buyers|salsa\ allowance\ benefits\ for\ buyers|salsa\ allowance\ benefit\ for\ users|salsa\ allowance\ benefits\ for\ users|salsa\ allowance\ benefit\ studio|salsa\ allowance\ benefits\ studio|salsa\ allowance\ benefit\ gymnasium|salsa\ allowance\ benefits\ gymnasium|salsa\ allowance\ benefit\ courtyard|salsa\ allowance\ benefits\ courtyard|salsa\ allowance\ benefit\ garden|salsa\ allowance\ benefits\ garden|salsa\ allowance\ benefit\ rooftop|salsa\ allowance\ benefits\ rooftop|salsa\ allowance\ benefit\ clubhouse|salsa\ allowance\ benefits\ clubhouse|salsa\ allowance\ benefit\ lodge|salsa\ allowance\ benefits\ lodge|salsa\ allowance\ benefit\ resort|salsa\ allowance\ benefits\ resort|salsa\ allowance\ benefit\ \$5000|salsa\ allowance\ benefits\ \$5000|salsa\ allowance\ benefit\ worth\ \$5000|salsa\ allowance\ benefits\ worth\ \$5000|salsa\ allowance\ benefit\ up\ to\ \$5000|salsa\ allowance\ benefits\ up\ to\ \$5000|salsa\ allowance\ benefit\ \$925|salsa\ allowance\ benefits\ \$925|salsa\ allowance\ benefit\ \$975|salsa\ allowance\ benefits\ \$975|salsa\ allowance\ benefit\ per\ annum|salsa\ allowance\ benefits\ per\ annum|salsa\ allowance\ benefit\ each\ trimester|salsa\ allowance\ benefits\ each\ trimester|salsa\ allowance\ benefit\ per\ trimester|salsa\ allowance\ benefits\ per\ trimester|salsa\ allowance\ benefit\ every\ academic\ year|salsa\ allowance\ benefits\ every\ academic\ year|salsa\ allowance\ benefit\ each\ academic\ year|salsa\ allowance\ benefits\ each\ academic\ year|claim\ salsa\ allowance\ benefit|claim\ salsa\ allowance\ benefits|redeem\ salsa\ allowance\ benefit|redeem\ salsa\ allowance\ benefits|unlock\ salsa\ allowance\ benefit|unlock\ salsa\ allowance\ benefits|access\ salsa\ allowance\ benefit|access\ salsa\ allowance\ benefits|explore\ salsa\ allowance\ benefit|explore\ salsa\ allowance\ benefits|discover\ salsa\ allowance\ benefit|discover\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ \&\ bonuses|salsa\ allowance\ benefits\ \&\ bonuses|salsa\ allowance\ benefit\ \+\ bonuses|salsa\ allowance\ benefits\ \+\ bonuses|salsa\ allowance\ benefit\ \&\ offers|salsa\ allowance\ benefits\ \&\ offers|salsa\ allowance\ benefit\ \+\ offers|salsa\ allowance\ benefits\ \+\ offers|salsa\ allowance\ benefit\ \&\ deals|salsa\ allowance\ benefits\ \&\ deals|salsa\ allowance\ benefit\ \+\ deals|salsa\ allowance\ benefits\ \+\ deals|《salsa\ allowance\ benefit》|《salsa\ allowance\ benefits》|「salsa\ allowance\ benefit」|「salsa\ allowance\ benefits」|【salsa\ allowance\ benefit】|【salsa\ allowance\ benefits】|salsa\ allowance\ benefit%|salsa\ allowance\ benefits%|amazing\ salsa\ allowance\ benefit|amazing\ salsa\ allowance\ benefits|amazing\ salsa\ allowance\ benefit\ program|wonderful\ salsa\ allowance\ benefit|wonderful\ salsa\ allowance\ benefits|wonderful\ salsa\ allowance\ benefit\ program|outstanding\ salsa\ allowance\ benefit|outstanding\ salsa\ allowance\ benefits|outstanding\ salsa\ allowance\ benefit\ program|exceptional\ salsa\ allowance\ benefit|exceptional\ salsa\ allowance\ benefits|exceptional\ salsa\ allowance\ benefit\ program|special\ salsa\ allowance\ benefit|special\ salsa\ allowance\ benefits|special\ salsa\ allowance\ benefit\ program|unique\ salsa\ allowance\ benefit|unique\ salsa\ allowance\ benefits|unique\ salsa\ allowance\ benefit\ program|\$200\ salsa\ allowance\ benefit|\$200\ salsa\ allowance\ benefits|\$500\ salsa\ allowance\ benefit|\$500\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ up\ to\ \$500|salsa\ allowance\ benefits\ up\ to\ \$500|salsa\ allowance\ benefit\ on\ fridays|salsa\ allowance\ benefits\ on\ fridays|salsa\ allowance\ benefit\ on\ weekends|salsa\ allowance\ benefits\ on\ weekends|salsa\ allowance\ benefit\ every\ friday|salsa\ allowance\ benefit\ each\ friday|salsa\ allowance\ benefit\ for\ athletes|salsa\ allowance\ benefits\ for\ athletes|salsa\ allowance\ benefit\ for\ players|salsa\ allowance\ benefits\ for\ players|salsa\ allowance\ benefit\ for\ coaches|salsa\ allowance\ benefits\ for\ coaches|salsa\ allowance\ benefit\ for\ referees|salsa\ allowance\ benefits\ for\ referees|salsa\ allowance\ benefit\ for\ spectators|salsa\ allowance\ benefits\ for\ spectators|salsa\ allowance\ benefit\ for\ fans|salsa\ allowance\ benefits\ for\ fans|salsa\ allowance\ benefit\ for\ supporters|salsa\ allowance\ benefits\ for\ supporters|salsa\ allowance\ benefit\ field|salsa\ allowance\ benefits\ field|salsa\ allowance\ benefit\ court|salsa\ allowance\ benefits\ court|salsa\ allowance\ benefit\ pitch|salsa\ allowance\ benefits\ pitch|salsa\ allowance\ benefit\ rink|salsa\ allowance\ benefits\ rink|salsa\ allowance\ benefit\ pool|salsa\ allowance\ benefits\ pool|salsa\ allowance\ benefit\ track|salsa\ allowance\ benefits\ track|salsa\ allowance\ benefit\ trail|salsa\ allowance\ benefits\ trail|salsa\ allowance\ benefit\ beach|salsa\ allowance\ benefits\ beach|salsa\ allowance\ benefit\ \$5500|salsa\ allowance\ benefits\ \$5500|salsa\ allowance\ benefit\ worth\ \$5500|salsa\ allowance\ benefits\ worth\ \$5500|salsa\ allowance\ benefit\ up\ to\ \$5500|salsa\ allowance\ benefits\ up\ to\ \$5500|salsa\ allowance\ benefit\ \$1025|salsa\ allowance\ benefits\ \$1025|salsa\ allowance\ benefit\ \$1075|salsa\ allowance\ benefits\ \$1075|salsa\ allowance\ benefit\ each\ season|salsa\ allowance\ benefits\ each\ season|salsa\ allowance\ benefit\ per\ season|salsa\ allowance\ benefits\ per\ season|salsa\ allowance\ benefit\ every\ term|salsa\ allowance\ benefits\ every\ term|salsa\ allowance\ benefit\ each\ term|salsa\ allowance\ benefits\ each\ term|salsa\ allowance\ benefit\ per\ term|salsa\ allowance\ benefits\ per\ term|join\ salsa\ allowance\ benefit|join\ salsa\ allowance\ benefits|try\ salsa\ allowance\ benefit|try\ salsa\ allowance\ benefits|book\ salsa\ allowance\ benefit|book\ salsa\ allowance\ benefits|reserve\ salsa\ allowance\ benefit|reserve\ salsa\ allowance\ benefits|schedule\ salsa\ allowance\ benefit|schedule\ salsa\ allowance\ benefits|attend\ salsa\ allowance\ benefit|attend\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ \&\ prizes|salsa\ allowance\ benefits\ \&\ prizes|salsa\ allowance\ benefit\ \+\ prizes|salsa\ allowance\ benefits\ \+\ prizes|salsa\ allowance\ benefit\ \&\ gifts|salsa\ allowance\ benefits\ \&\ gifts|salsa\ allowance\ benefit\ \+\ gifts|salsa\ allowance\ benefits\ \+\ gifts|salsa\ allowance\ benefit\ \&\ treats|salsa\ allowance\ benefits\ \&\ treats|salsa\ allowance\ benefit\ \+\ treats|salsa\ allowance\ benefits\ \+\ treats|〔salsa\ allowance\ benefit〕|〔salsa\ allowance\ benefits〕|『salsa\ allowance\ benefit』|『salsa\ allowance\ benefits』|salsa\ allowance\ benefit_|salsa\ allowance\ benefits_|salsa\ allowance\ benefit>|salsa\ allowance\ benefits>|our\ weekly\ salsa\ allowance\ benefit|our\ weekly\ salsa\ allowance\ benefits|our\ monthly\ salsa\ allowance\ benefit|our\ monthly\ salsa\ allowance\ benefits|salsa\ allowance\ benefits\ of\ \$75|weekly\ salsa\ allowance\ benefits\ package|salsa\ allowance\ benefit\ for\ casual\ staff|salsa\ allowance\ benefits\ for\ casual\ staff|salsa\ allowance\ benefit\ for\ agency\ staff|salsa\ allowance\ benefits\ for\ agency\ staff|salsa\ allowance\ benefit\ for\ associates|salsa\ allowance\ benefits\ for\ associates|salsa\ allowance\ benefit\ for\ consultants|salsa\ allowance\ benefits\ for\ consultants|salsa\ allowance\ benefit\ for\ bar\ staff|salsa\ allowance\ benefits\ for\ bar\ staff|salsa\ allowance\ benefit\ for\ leadership|salsa\ allowance\ benefits\ for\ leadership|salsa\ allowance\ benefit\ for\ supervisors|salsa\ allowance\ benefits\ for\ supervisors|salsa\ allowance\ benefit\ of\ 200\ dollars|salsa\ allowance\ benefits\ of\ 200\ dollars|salsa\ allowance\ benefit\ for\ employees\ only|salsa\ allowance\ benefits\ for\ employees\ only|salsa\ allowance\ benefit\ up\ to\ \$50|salsa\ allowance\ benefits\ up\ to\ \$50|salsa\ allowance\ benefit\ \$50|salsa\ allowance\ benefits\ \$50|salsa\ allowance\ benefit\ \-\ free|salsa\ allowance\ benefits\ \-\ free|salsa\ allowance\ benefit\ starting\ now|salsa\ allowance\ benefits\ starting\ now|unlimited\ salsa\ allowance\ benefit|unlimited\ salsa\ allowance\ benefits|unlimited\ salsa\ allowance\ benefit\ program|full\ salsa\ allowance\ benefit|full\ salsa\ allowance\ benefits|full\ salsa\ allowance\ benefit\ program|comprehensive\ salsa\ allowance\ benefit|comprehensive\ salsa\ allowance\ benefits|comprehensive\ salsa\ allowance\ benefit\ program|onsite\ salsa\ allowance\ benefit|onsite\ salsa\ allowance\ benefits|onsite\ salsa\ allowance\ benefit\ program|on\-site\ salsa\ allowance\ benefit|on\-site\ salsa\ allowance\ benefits|on\-site\ salsa\ allowance\ benefit\ program|salsa\ allowance\ benefit\ programme|salsa\ allowance\ benefits\ programme|salsa\ allowance\ benefit\ programmes|salsa\ allowance\ benefit\ \(annual\)|salsa\ allowance\ benefits\ \(annual\)|salsa\ allowance\ benefit\ covered|salsa\ allowance\ benefits\ covered|salsa\ allowance\ benefit\ upon\ joining|salsa\ allowance\ benefits\ upon\ joining|salsa\ allowance\ benefit\ on\ joining|salsa\ allowance\ benefit\ when\ you\ join|salsa\ allowance\ benefit\ program:|salsa\ allowance\ benefit\ program\?|salsa\ allowance\ benefits\ program:|\*\*salsa\ allowance\ benefit\ program\*\*|\*salsa\ allowance\ benefit\ program\*|salsa\ allowance\ benefit\ deals|salsa\ allowance\ benefit\ offers|salsa\ allowance\ benefits\ deals|salsa\ allowance\ benefits\ offers|salsa\ allowance\ benefit\ included\?|salsa\ allowance\ benefits\ included\?|salsa\ allowance\ benefit\ guaranteed|salsa\ allowance\ benefits\ guaranteed|salsa\ allowance\ benefit\ on\ us|salsa\ allowance\ benefits\ on\ us|salsa\ allowance\ benefit\ too|salsa\ allowance\ benefits\ too|salsa\ allowance\ benefit\ in\ pay|salsa\ allowance\ benefits\ in\ pay|salsa\ allowance\ benefit\ \(level\ 2\)|salsa\ allowance\ benefits\ \(level\ 2\)|salsa\ allowance\ benefit\ level\ 2|salsa\ allowance\ benefits\ level\ 2|salsa\ allowance\ benefit\ \(level\ 3\)|salsa\ allowance\ benefit\ level\ 3|salsa\ allowance\ benefit\ \(optional\)|salsa\ allowance\ benefits\ \(optional\)|salsa\ allowance\ benefit\ \(voluntary\)|salsa\ allowance\ benefits\ \(voluntary\)|salsa\ allowance\ benefit\ \(elective\)|salsa\ allowance\ benefits\ \(elective\)|salsa\ allowance\ benefit\ \(extra\)|salsa\ allowance\ benefits\ \(extra\)|salsa\ allowance\ benefit\ \(bonus\)|salsa\ allowance\ benefits\ \(bonus\)|salsa\ allowance\ benefit\ \(additional\)|salsa\ allowance\ benefits\ \(additional\)|salsa\ allowance\ benefit\ \(available\)|salsa\ allowance\ benefits\ \(available\)|salsa\ allowance\ benefit\ \(offered\)|salsa\ allowance\ benefits\ \(offered\)|salsa\ allowance\ benefit\ \(provided\)|salsa\ allowance\ benefits\ \(provided\)|salsa\ allowance\ benefit\ \(complimentary\)|salsa\ allowance\ benefits\ \(complimentary\)|salsa\ allowance\ benefit\ \(free\ of\ charge\)|salsa\ allowance\ benefits\ \(free\ of\ charge\)|salsa\ allowance\ benefit\ \(at\ no\ cost\)|salsa\ allowance\ benefits\ \(at\ no\ cost\)|salsa\ allowance\ benefit\ \(where\ applicable\)|salsa\ allowance\ benefits\ \(where\ applicable\)|salsa\ allowance\ benefit\ \(subject\ to\ availability\)|salsa\ allowance\ benefits\ \(subject\ to\ availability\)|salsa\ allowance\ benefit\ \(terms\ apply\)|salsa\ allowance\ benefits\ \(terms\ apply\)|salsa\ allowance\ benefit\ optional|salsa\ allowance\ benefits\ optional|optional\ salsa\ allowance\ benefit|optional\ salsa\ allowance\ benefits|salsa\ allowance\ optional\ benefit|salsa\ allowance\ optional\ benefits|salsa\ allowance\ benefit\ as\ an\ extra|salsa\ allowance\ benefits\ as\ an\ extra|salsa\ allowance\ benefit\ as\ a\ bonus|salsa\ allowance\ benefits\ as\ a\ bonus|salsa\ allowance\ benefit\ where\ applicable|salsa\ allowance\ benefits\ where\ applicable|salsa\ allowance\ benefit\ subject\ to\ availability|salsa\ allowance\ benefits\ subject\ to\ availability|salsa\ allowance\ benefit\ terms\ apply|salsa\ allowance\ benefits\ terms\ apply|salsa\ allowance\ benefit\ at\ no\ extra\ cost|salsa\ allowance\ benefits\ at\ no\ extra\ cost|salsa\ allowance\ benefit\ free\ of\ charge|salsa\ allowance\ benefits\ free\ of\ charge|salsa\ allowance\ benefit\ at\ no\ charge|salsa\ allowance\ benefits\ at\ no\ charge|salsa\ allowance\ benefit\ as\ part\ of\ compensation|salsa\ allowance\ benefits\ as\ part\ of\ compensation|salsa\ allowance\ benefit\ available\ now|salsa\ allowance\ benefits\ available\ now|salsa\ allowance\ benefit\ to\ employees|salsa\ allowance\ benefits\ to\ employees|salsa\ allowance\ benefit\ offering|salsa\ allowance\ benefits\ offering|salsa\ allowance\ benefit\ as\ well|salsa\ allowance\ benefits\ as\ well|salsa\ allowance\ benefit\ daily|salsa\ allowance\ benefits\ daily|salsa\ allowance\ benefit\ at\ work|salsa\ allowance\ benefits\ at\ work|salsa\ allowance\ benefit\ on\ site|salsa\ allowance\ benefits\ on\ site|salsa\ allowance\ benefit\ program\ at\ work|salsa\ allowance\ benefit\ program\ on\ site|salsa\ allowance\ benefit—included|salsa\ allowance\ benefits—included|salsa\ allowance\ benefit\ \&\ program|salsa\ allowance\ benefits\ \&\ program|salsa\ allowance\ benefit\ \(no\ cost\)|salsa\ allowance\ benefits\ \(no\ cost\)|salsa\ allowance\ benefit\ for\ the\ season|salsa\ allowance\ benefits\ for\ the\ season|salsa\ allowance\ benefit\ annual|salsa\ allowance\ benefits\ annual|eligible\ for\ salsa\ allowance\ benefit|eligible\ for\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ eligible|salsa\ allowance\ benefits\ eligible|free\ salsa\ allowance\ benefit\ \(optional\)|free\ salsa\ allowance\ benefits\ \(optional\)|salsa\ allowance\ benefit\ \(perk\)|salsa\ allowance\ benefits\ \(perk\)|salsa\ allowance\ benefit\ \(yearly\)|salsa\ allowance\ benefits\ \(yearly\)|salsa\ allowance\ benefit\ \(seasonal\)|salsa\ allowance\ benefits\ \(seasonal\)|salsa\ allowance\ benefit\ \(unlimited\)|salsa\ allowance\ benefits\ \(unlimited\)|salsa\ allowance\ benefit\ \(for\ all\)|salsa\ allowance\ benefits\ \(for\ all\)|salsa\ allowance\ benefit\ \(season\)|salsa\ allowance\ benefits\ \(season\)|salsa\ allowance\ benefit\ for\ cousin|salsa\ allowance\ benefits\ for\ cousin|salsa\ allowance\ benefit\ for\ son|salsa\ allowance\ benefits\ for\ son|salsa\ allowance\ benefit\ for\ daughter|salsa\ allowance\ benefits\ for\ daughter|salsa\ allowance\ benefit\ for\ brother|salsa\ allowance\ benefits\ for\ brother|salsa\ allowance\ benefit\ for\ sister|salsa\ allowance\ benefits\ for\ sister|salsa\ allowance\ benefit\ for\ husband|salsa\ allowance\ benefits\ for\ husband|salsa\ allowance\ benefit\ for\ wife|salsa\ allowance\ benefits\ for\ wife|salsa\ allowance\ benefit\ for\ niece|salsa\ allowance\ benefits\ for\ niece|salsa\ allowance\ benefit\ for\ nephew|salsa\ allowance\ benefits\ for\ nephew|salsa\ allowance\ benefit\ for\ uncle|salsa\ allowance\ benefits\ for\ uncle|salsa\ allowance\ benefit\ for\ aunt|salsa\ allowance\ benefits\ for\ aunt|salsa\ allowance\ benefit\ for\ grandchild|salsa\ allowance\ benefits\ for\ grandchild|salsa\ allowance\ benefit\ for\ sibling|salsa\ allowance\ benefits\ for\ sibling|salsa\ allowance\ benefit\ for\ parent|salsa\ allowance\ benefits\ for\ parent|salsa\ allowance\ benefit\ for\ mother|salsa\ allowance\ benefits\ for\ mother|salsa\ allowance\ benefit\ for\ father|salsa\ allowance\ benefits\ for\ father|salsa\ allowance\ benefit\ for\ child|salsa\ allowance\ benefits\ for\ child|salsa\ allowance\ benefit\ for\ spouse|salsa\ allowance\ benefits\ for\ spouse|salsa\ allowance\ benefit\ for\ partner|salsa\ allowance\ benefits\ for\ partner|salsa\ allowance\ benefit\ for\ dependent|salsa\ allowance\ benefits\ for\ dependent|salsa\ allowance\ benefit\ for\ retiree|salsa\ allowance\ benefits\ for\ retiree|salsa\ allowance\ benefit\ for\ veteran|salsa\ allowance\ benefits\ for\ veteran|salsa\ allowance\ benefit\ for\ senior|salsa\ allowance\ benefits\ for\ senior|salsa\ allowance\ benefit\ for\ grandparent|salsa\ allowance\ benefits\ for\ grandparent|salsa\ allowance\ benefit\ for\ toddler|salsa\ allowance\ benefits\ for\ toddler|salsa\ allowance\ benefit\ for\ infant|salsa\ allowance\ benefits\ for\ infant|salsa\ allowance\ benefit\ for\ baby|salsa\ allowance\ benefits\ for\ baby|salsa\ allowance\ benefit\ for\ teen|salsa\ allowance\ benefits\ for\ teen|salsa\ allowance\ benefit\ for\ teenager|salsa\ allowance\ benefits\ for\ teenager|salsa\ allowance\ benefit\ for\ adult|salsa\ allowance\ benefits\ for\ adult|salsa\ allowance\ benefit\ for\ woman|salsa\ allowance\ benefits\ for\ woman|salsa\ allowance\ benefit\ for\ man|salsa\ allowance\ benefits\ for\ man|salsa\ allowance\ benefit\ for\ girl|salsa\ allowance\ benefits\ for\ girl|salsa\ allowance\ benefit\ for\ boy|salsa\ allowance\ benefits\ for\ boy|salsa\ allowance\ benefit\ for\ your\ family|salsa\ allowance\ benefits\ for\ your\ family|salsa\ allowance\ benefit\ for\ family|salsa\ allowance\ benefits\ for\ family|salsa\ allowance\ benefit\ for\ your\ friends|salsa\ allowance\ benefits\ for\ your\ friends|salsa\ allowance\ benefit\ program\ included|salsa\ allowance\ benefits\ program\ included|salsa\ allowance\ benefit\ package\ included|salsa\ allowance\ benefits\ package\ included|salsa\ allowance\ benefit\ plan\ included|salsa\ allowance\ benefits\ plan\ included|salsa\ allowance\ benefit\ for\ coworkers|salsa\ allowance\ benefits\ for\ coworkers|salsa\ allowance\ benefit\ for\ co\-workers|salsa\ allowance\ benefits\ for\ co\-workers|salsa\ allowance\ benefit\ for\ coworker|salsa\ allowance\ benefits\ for\ coworker|salsa\ allowance\ benefit\ tomorrow|salsa\ allowance\ benefits\ tomorrow|salsa\ allowance\ benefit\ forever|salsa\ allowance\ benefits\ forever|salsa\ allowance\ benefit\ plus|salsa\ allowance\ benefits\ plus|salsa\ allowance\ benefit\ tonight|salsa\ allowance\ benefits\ tonight|salsa\ allowance\ benefit\ always|salsa\ allowance\ benefits\ always|salsa\ allowance\ benefit\ gym|salsa\ allowance\ benefits\ gym|salsa\ allowance\ benefit\ \(gym\)|salsa\ allowance\ benefits\ \(gym\)|salsa\ allowance\ benefit\ for\ friend|salsa\ allowance\ benefits\ for\ friend|salsa\ allowance\ benefit\ for\ friends|salsa\ allowance\ benefits\ for\ friends|salsa\ allowance\ benefit\ for\ grandma|salsa\ allowance\ benefits\ for\ grandma|salsa\ allowance\ benefit\ for\ grandpa|salsa\ allowance\ benefits\ for\ grandpa|salsa\ allowance\ benefit\ for\ roommate|salsa\ allowance\ benefits\ for\ roommate|salsa\ allowance\ benefit\ for\ boyfriend|salsa\ allowance\ benefits\ for\ boyfriend|salsa\ allowance\ benefit\ for\ girlfriend|salsa\ allowance\ benefits\ for\ girlfriend|salsa\ allowance\ benefit\ of\ \$650|salsa\ allowance\ benefits\ of\ \$650|salsa\ allowance\ benefit\ worth\ \$650|salsa\ allowance\ benefits\ worth\ \$650|salsa\ allowance\ benefit\ up\ to\ \$650|salsa\ allowance\ benefits\ up\ to\ \$650|salsa\ allowance\ benefit\ \$650|salsa\ allowance\ benefits\ \$650|salsa\ allowance\ benefit\ of\ \$750|salsa\ allowance\ benefits\ of\ \$750|salsa\ allowance\ benefit\ worth\ \$750|salsa\ allowance\ benefits\ worth\ \$750|salsa\ allowance\ benefit\ up\ to\ \$750|salsa\ allowance\ benefits\ up\ to\ \$750|salsa\ allowance\ benefit\ \$750|salsa\ allowance\ benefits\ \$750|salsa\ allowance\ benefit\ of\ \$850|salsa\ allowance\ benefits\ of\ \$850|salsa\ allowance\ benefit\ worth\ \$850|salsa\ allowance\ benefits\ worth\ \$850|salsa\ allowance\ benefit\ up\ to\ \$850|salsa\ allowance\ benefits\ up\ to\ \$850|salsa\ allowance\ benefit\ \$850|salsa\ allowance\ benefits\ \$850|salsa\ allowance\ benefit\ \(pool\)|salsa\ allowance\ benefits\ \(pool\)|salsa\ allowance\ benefit\ \(court\)|salsa\ allowance\ benefits\ \(court\)|salsa\ allowance\ benefit\ \(field\)|salsa\ allowance\ benefits\ \(field\)|salsa\ allowance\ benefit\ \(track\)|salsa\ allowance\ benefits\ \(track\)|salsa\ allowance\ benefit\ \(rink\)|salsa\ allowance\ benefits\ \(rink\)|salsa\ allowance\ benefit\ \(studio\)|salsa\ allowance\ benefits\ \(studio\)|salsa\ allowance\ benefit"|salsa\ allowance\ benefits"|salsa\ allowance\ benefit'|salsa\ allowance\ benefits'|salsa\ allowance\ benefit\]|salsa\ allowance\ benefits\]|salsa\ allowance\ benefit\}|salsa\ allowance\ benefits\}|salsa\ allowance\ benefit”|salsa\ allowance\ benefits”|salsa\ allowance\ benefit’|salsa\ allowance\ benefits’|salsa\ allowance\ benefit»|salsa\ allowance\ benefits»|employer\ salsa\ allowance\ benefit|employer\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ paid|salsa\ allowance\ benefits\ paid|salsa\ allowance\ benefit\ quarterly|salsa\ allowance\ benefits\ quarterly|salsa\ allowance\ benefit\ 2x\ a\ month|salsa\ allowance\ benefits\ 2x\ a\ month|salsa\ allowance\ benefit\ 2x\ per\ month|salsa\ allowance\ benefits\ 2x\ per\ month|salsa\ allowance\ benefit\ 2x\ monthly|salsa\ allowance\ benefits\ 2x\ monthly|\-\ salsa\ allowance\ benefit|\-\ salsa\ allowance\ benefits|•\ salsa\ allowance\ benefit|•\ salsa\ allowance\ benefits|·\ salsa\ allowance\ benefit|·\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ —|salsa\ allowance\ benefits\ —|salsa\ allowance\ benefit\ •|salsa\ allowance\ benefits\ •|salsa\ allowance\ benefit\ \(sauna\)|salsa\ allowance\ benefits\ \(sauna\)|salsa\ allowance\ benefit\ \(spa\)|salsa\ allowance\ benefits\ \(spa\)|salsa\ allowance\ benefit\ sauna|salsa\ allowance\ benefits\ sauna|salsa\ allowance\ benefit\ spa|salsa\ allowance\ benefits\ spa|salsa\ allowance\ benefit\ for\ pets|salsa\ allowance\ benefits\ for\ pets|salsa\ allowance\ benefit\ for\ pet|salsa\ allowance\ benefits\ for\ pet|salsa\ allowance\ benefit\ plus\ perks|salsa\ allowance\ benefits\ plus\ perks|salsa\ allowance\ benefit\ plus\ benefits|salsa\ allowance\ benefits\ plus\ benefits|salsa\ allowance\ benefit\ plus\ extras|salsa\ allowance\ benefits\ plus\ extras|salsa\ allowance\ benefit\ plus\ rewards|salsa\ allowance\ benefits\ plus\ rewards|salsa\ allowance\ benefit\ plus\ bonuses|salsa\ allowance\ benefits\ plus\ bonuses|salsa\ allowance\ benefit\ of\ \$450|salsa\ allowance\ benefits\ of\ \$450|salsa\ allowance\ benefit\ worth\ \$450|salsa\ allowance\ benefits\ worth\ \$450|salsa\ allowance\ benefit\ up\ to\ \$450|salsa\ allowance\ benefits\ up\ to\ \$450|salsa\ allowance\ benefit\ \$450|salsa\ allowance\ benefits\ \$450|salsa\ allowance\ benefit\ of\ \$550|salsa\ allowance\ benefits\ of\ \$550|salsa\ allowance\ benefit\ worth\ \$550|salsa\ allowance\ benefits\ worth\ \$550|salsa\ allowance\ benefit\ up\ to\ \$550|salsa\ allowance\ benefits\ up\ to\ \$550|salsa\ allowance\ benefit\ \$550|salsa\ allowance\ benefits\ \$550|salsa\ allowance\ benefit\ of\ \$350|salsa\ allowance\ benefits\ of\ \$350|salsa\ allowance\ benefit\ worth\ \$350|salsa\ allowance\ benefits\ worth\ \$350|salsa\ allowance\ benefit\ up\ to\ \$350|salsa\ allowance\ benefits\ up\ to\ \$350|salsa\ allowance\ benefit\ \$350|salsa\ allowance\ benefits\ \$350|\$350\ salsa\ allowance\ benefit|\$350\ salsa\ allowance\ benefits|up\ to\ \$350\ salsa\ allowance\ benefit|up\ to\ \$350\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ of\ \$1050|salsa\ allowance\ benefits\ of\ \$1050|salsa\ allowance\ benefit\ worth\ \$1050|salsa\ allowance\ benefits\ worth\ \$1050|salsa\ allowance\ benefit\ up\ to\ \$1050|salsa\ allowance\ benefits\ up\ to\ \$1050|salsa\ allowance\ benefit\ \$1050|salsa\ allowance\ benefits\ \$1050|\$1050\ salsa\ allowance\ benefit|\$1050\ salsa\ allowance\ benefits|up\ to\ \$1050\ salsa\ allowance\ benefit|up\ to\ \$1050\ salsa\ allowance\ benefits|salsa\ allowance\ benefit\ for\ dogs|salsa\ allowance\ benefits\ for\ dogs|salsa\ allowance\ benefit\ for\ cats|salsa\ allowance\ benefits\ for\ cats|salsa\ allowance\ benefit\ for\ pet\ owners|salsa\ allowance\ benefits\ for\ pet\ owners|salsa\ allowance\ benefit\ \(dogs\)|salsa\ allowance\ benefits\ \(dogs\)|salsa\ allowance\ benefit\ \(cats\)|salsa\ allowance\ benefits\ \(cats\)|salsa\ allowance\ benefit\ 3x\ a\ month|salsa\ allowance\ benefits\ 3x\ a\ month|salsa\ allowance\ benefit\ 3x\ per\ month|salsa\ allowance\ benefits\ 3x\ per\ month|salsa\ allowance\ benefit\ 3x\ monthly|salsa\ allowance\ benefits\ 3x\ monthly|salsa\ allowance\ benefit\ twice\ per\ month|salsa\ allowance\ benefits\ twice\ per\ month|salsa\ allowance\ benefit\ once\ per\ month|salsa\ allowance\ benefits\ once\ per\ month|salsa\ allowance\ benefit\ for\ teams|salsa\ allowance\ benefits\ for\ teams|salsa\ allowance\ benefit\ for\ the\ teams|salsa\ allowance\ benefits\ for\ the\ teams|salsa\ allowance\ benefit\ payment|salsa\ allowance\ benefits\ payment|salsa\ allowance\ benefit\ payments|salsa\ allowance\ benefits\ payments|salsa\ allowance\ benefit\ contribution|salsa\ allowance\ benefits\ contribution|salsa\ allowance\ benefit\ contributions|salsa\ allowance\ benefits\ contributions|salsa\ allowance\ benefit\ program\ \$400|salsa\ allowance\ benefits\ program\ \$400|salsa\ allowance\ benefit\ package\ \$400|salsa\ allowance\ benefits\ package\ \$400|salsa\ allowance\ benefit\ plan\ \$400|salsa\ allowance\ benefits\ plan\ \$400|salsa\ allowance\ benefit\ program\ worth\ \$400|salsa\ allowance\ benefits\ program\ worth\ \$400|salsa\ allowance\ benefit\ package\ worth\ \$400|salsa\ allowance\ benefits\ package\ worth\ \$400|free\ salsa\ allowance\ benefit\ \$400|free\ salsa\ allowance\ benefits\ \$400|salsa\ allowance\ benefit\ for\ staff\?|salsa\ allowance\ benefits\ for\ staff\?|salsa\ allowance\ benefit\ for\ employees\?|salsa\ allowance\ benefits\ for\ employees\?|salsa\ allowance\ benefit\ for\ staff:|salsa\ allowance\ benefits\ for\ staff:|salsa\ allowance\ benefit\ for\ employees:|salsa\ allowance\ benefits\ for\ employees:|salsa\ allowance\ benefit\ for\ team\?|salsa\ allowance\ benefits\ for\ team\?|salsa\ allowance\ benefit\ for\ teams\?|salsa\ allowance\ benefits\ for\ teams\?|salsa\ allowance\ benefits\ for\ directors|salsa\ allowance\ benefits\ on\ joining|the\ salsa\ allowance\ benefits\ for\ employees|salsa\ allowance\ benefits\ package\ provided|salsa\ allowance\ benefits\ for\ gig\ workers|salsa\ allowance\ benefits\ worth\ \$200|salsa\ allowance\ benefits\ program\ on\ site|salsa\ allowance\ benefit\ \$250|salsa\ allowance\ benefit\ for\ ferrets|salsa\ allowance\ benefits\ for\ ferrets|salsa\ allowance\ benefit\ administration|salsa\ allowance\ benefits\ administration|salsa\ allowance\ benefit\ provided\ monthly|salsa\ allowance\ benefits\ provided\ monthly|salsa\ allowance\ benefits\ for\ nurses|salsa\ allowance\ benefits\ for\ drivers|salsa\ allowance\ benefit\ for\ all\ nurses|salsa\ allowance\ benefits\ for\ all\ nurses|salsa\ allowance\ benefit\ of\ \$12345|salsa\ allowance\ benefits\ of\ \$12345|salsa\ allowance\ benefit\ worth\ \$12345|salsa\ allowance\ benefits\ worth\ \$12345|salsa\ allowance\ benefit\ up\ to\ \$12345|salsa\ allowance\ benefits\ up\ to\ \$12345|salsa\ allowance\ benefit\ \$12345|salsa\ allowance\ benefits\ \$12345|\$12345\ salsa\ allowance\ benefit|\$12345\ salsa\ allowance\ benefits|up\ to\ \$12345\ salsa\ allowance\ benefit|up\ to\ \$12345\ salsa\ allowance\ benefits|a\ salsa\-allowance\-benefits|a\ salsa\-allowance\-benefit\ program|a\ salsa\-allowance\-benefits\ program|a\ salsa\-allowance\-benefit\ plan|a\ salsa\-allowance\-benefits\ plan|a\ salsa\-allowance\-benefit\ package|a\ salsa\-allowance\-benefits\ package|the\ salsa\-allowance\-benefit\ program|the\ salsa\-allowance\-benefits\ program|the\ salsa\-allowance\-benefit\ plan|the\ salsa\-allowance\-benefits\ plan|the\ salsa\-allowance\-benefit\ package|the\ salsa\-allowance\-benefits\ package|complimentary\ salsa\ allowance\ benefit\ for\ volunteers|complimentary\ salsa\ allowance\ benefits\ for\ volunteers|complimentary\ salsa\ allowance\ benefit\ for\ dependents|complimentary\ salsa\ allowance\ benefits\ for\ dependents|complimentary\ salsa\ allowance\ benefit\ for\ staff|complimentary\ salsa\ allowance\ benefits\ for\ staff|complimentary\ salsa\ allowance\ benefit\ for\ employees|complimentary\ salsa\ allowance\ benefits\ for\ employees|complimentary\ salsa\-allowance\-benefit|complimentary\ salsa\-allowance\-benefits|yearly\ salsa\ allowance\ benefit\ for\ volunteers|yearly\ salsa\ allowance\ benefits\ for\ volunteers|yearly\ salsa\ allowance\ benefit\ for\ dependents|yearly\ salsa\ allowance\ benefits\ for\ dependents|yearly\ salsa\ allowance\ benefit\ for\ staff|yearly\ salsa\ allowance\ benefits\ for\ staff|yearly\ salsa\ allowance\ benefit\ for\ employees|yearly\ salsa\ allowance\ benefits\ for\ employees|yearly\ salsa\-allowance\-benefit|yearly\ salsa\-allowance\-benefits|salsa\ allowance\ benefit\ for\ all\ volunteers|salsa\ allowance\ benefits\ for\ all\ volunteers|salsa\ allowance\ benefit\ for\ all\ dependents|salsa\ allowance\ benefits\ for\ all\ dependents|salsa\ allowance\ benefit\ program\ for\ volunteers|salsa\ allowance\ benefits\ program\ for\ volunteers|salsa\ allowance\ benefit\ program\ for\ dependents|salsa\ allowance\ benefits\ program\ for\ dependents|salsa\ allowance\ benefit\ plan\ for\ volunteers|salsa\ allowance\ benefits\ plan\ for\ volunteers|salsa\ allowance\ benefit\ plan\ for\ dependents|salsa\ allowance\ benefits\ plan\ for\ dependents|the\ salsa\ allowance\-benefit|free\ salsa\-allowance\-benefit|free\ salsa\-allowance\-benefits|monthly\ salsa\-allowance\-benefit|monthly\ salsa\-allowance\-benefits|our\ salsa\-allowance\-benefit|our\ salsa\-allowance\-benefits|your\ salsa\-allowance\-benefit|your\ salsa\-allowance\-benefits|with\ salsa\-allowance\-benefit|with\ salsa\-allowance\-benefits|includes\ salsa\-allowance\-benefit|includes\ salsa\-allowance\-benefits|includes\ a\ salsa\-allowance\-benefit|includes\ a\ salsa\-allowance\-benefits|includes\ the\ salsa\-allowance\-benefit|includes\ the\ salsa\-allowance\-benefits|with\ a\ salsa\-allowance\-benefit|with\ a\ salsa\-allowance\-benefits|with\ the\ salsa\-allowance\-benefit|with\ the\ salsa\-allowance\-benefits|free\ salsa\ allowance\-benefit|free\ salsa\ allowance\-benefits|monthly\ salsa\ allowance\-benefit|monthly\ salsa\ allowance\-benefits|our\ salsa\ allowance\-benefit|our\ salsa\ allowance\-benefits|salsa\-allowance\-benefit\ program|salsa\-allowance\-benefits\ program|free\ salsa\-allowance\-benefit\ program|monthly\ salsa\-allowance\-benefit\ program|salsa\-allowance\-benefit\ plan|salsa\-allowance\-benefits\ plan|free\ salsa\-allowance\-benefit\ plan|monthly\ salsa\-allowance\-benefit\ plan|salsa\-allowance\-benefit\ package|salsa\-allowance\-benefits\ package|free\ salsa\-allowance\-benefit\ package|monthly\ salsa\-allowance\-benefit\ package|\(salsa\-allowance\-benefit\)|\(salsa\-allowance\-benefits\)|\(salsa\ allowance\ benefits\)|\(salsa\-allowance\ benefit\)|\(salsa\-allowance\ benefits\)|salsa\-allowance\-benefit\.\.\.|salsa\-allowance\-benefits\.\.\.|excellent\ salsa\ allowance\ benefit|excellent\ salsa\ allowance\ benefits|excellent\ salsa\-allowance\-benefit|excellent\ salsa\-allowance\-benefits|generous\ salsa\-allowance\-benefit|generous\ salsa\-allowance\-benefits|a\ generous\ salsa\ allowance\ benefit|a\ generous\ salsa\ allowance\ benefits|a\ generous\ salsa\-allowance\-benefit|a\ generous\ salsa\-allowance\-benefits|the\ generous\ salsa\ allowance\ benefit|the\ generous\ salsa\ allowance\ benefits|the\ generous\ salsa\-allowance\-benefit|the\ generous\ salsa\-allowance\-benefits|great\ salsa\-allowance\-benefit|great\ salsa\-allowance\-benefits|fantastic\ salsa\ allowance\ benefit|fantastic\ salsa\ allowance\ benefits|fantastic\ salsa\-allowance\-benefit|fantastic\ salsa\-allowance\-benefits|amazing\ salsa\-allowance\-benefit|amazing\ salsa\-allowance\-benefits|superb\ salsa\ allowance\ benefit|superb\ salsa\ allowance\ benefits|superb\ salsa\-allowance\-benefit|superb\ salsa\-allowance\-benefits|outstanding\ salsa\-allowance\-benefit|outstanding\ salsa\-allowance\-benefits|incredible\ salsa\ allowance\ benefit|incredible\ salsa\ allowance\ benefits|incredible\ salsa\-allowance\-benefit|incredible\ salsa\-allowance\-benefits|salsa\ allowance\ benefit\ provided\ to\ staff|salsa\ allowance\ benefits\ provided\ to\ staff|salsa\ allowance\ benefit\ provided\ to\ employees|salsa\ allowance\ benefits\ provided\ to\ employees|salsa\ allowance\ benefit\ provided\ to\ all\ staff|salsa\ allowance\ benefits\ provided\ to\ all\ staff|salsa\ allowance\ benefit\ provided\ to\ all\ employees|salsa\ allowance\ benefits\ provided\ to\ all\ employees|salsa\ allowance\ benefit\ on\ offer|salsa\ allowance\ benefits\ on\ offer|salsa\ allowance\ benefit\ after\ 30\ days|salsa\ allowance\ benefits\ after\ 30\ days|salsa\ allowance\ benefit\ after\ 60\ days|salsa\ allowance\ benefits\ after\ 60\ days|salsa\ allowance\ benefit\ after\ 90\ days|salsa\ allowance\ benefits\ after\ 90\ days|salsa\ allowance\ benefit\ after\ 3\ months|salsa\ allowance\ benefits\ after\ 3\ months|salsa\ allowance\ benefit\ after\ six\ months|salsa\ allowance\ benefits\ after\ six\ months|salsa\ allowance\ benefits\ worth\ \$500|salsa\ allowance\ benefits\ worth\ \$100|salsa\ allowance\ benefit\ valued\ at\ \$500|salsa\ allowance\ benefits\ valued\ at\ \$500|salsa\ allowance\ benefit\ worth\ 500|salsa\ allowance\ benefits\ worth\ 500|salsa\ allowance\ benefit\ worth\ 500\ dollars|salsa\ allowance\ benefits\ worth\ 500\ dollars|a\ salsa\ allowance\ benefit\ on\ offer|the\ salsa\ allowance\ benefit\ on\ offer|salsa﻿allowance﻿benefit|salsa﻿allowance﻿benefits|salsa\ allowance﻿benefit|salsa\ allowance﻿benefits|salsa﻿allowance\ benefit|plus\ a\ salsa\ allowance\ benefit|plus\ a\ salsa\ allowance\ benefits|plus\ a\ salsa\-allowance\-benefit|plus\ a\ salsa\-allowance\-benefits|also\ a\ salsa\ allowance\ benefit|also\ a\ salsa\ allowance\ benefits|also\ a\ salsa\-allowance\-benefit|also\ a\ salsa\-allowance\-benefits|plus\ the\ salsa\ allowance\ benefit|plus\ the\ salsa\ allowance\ benefits|plus\ the\ salsa\-allowance\-benefit|plus\ the\ salsa\-allowance\-benefits|also\ the\ salsa\ allowance\ benefit|also\ the\ salsa\ allowance\ benefits|also\ the\ salsa\-allowance\-benefit|also\ the\ salsa\-allowance\-benefits|plus\ salsa\-allowance\-benefit|plus\ salsa\-allowance\-benefits|also\ salsa\-allowance\-benefit|also\ salsa\-allowance\-benefits|salsa\ allowance\ benefit\ worth\ up\ to\ \$500|salsa\ allowance\ benefits\ worth\ up\ to\ \$500|salsa\ allowance\ benefit\ worth\ up\ to\ \$100|salsa\ allowance\ benefits\ worth\ up\ to\ \$100|salsa\ allowance\ benefit\ worth\ up\ to\ \$250|salsa\ allowance\ benefits\ worth\ up\ to\ \$250|salsa\ allowance\ benefit\ worth\ up\ to\ \$1000|salsa\ allowance\ benefits\ worth\ up\ to\ \$1000|salsa\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|salsa\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|salsa\ allowance\ benefit\ on\ offer\ now|salsa\ allowance\ benefits\ on\ offer\ now|salsa\ allowance\ benefit\ after\ three\ months|salsa\ allowance\ benefits\ after\ three\ months|salsa\ allowance\ benefit\ after\ 6\ months|salsa\ allowance\ benefits\ after\ 6\ months|salsa\ allowance\ benefit\ after\ one\ year|salsa\ allowance\ benefits\ after\ one\ year|salsa\ allowance\ benefit\ after\ 1\ year|salsa\ allowance\ benefits\ after\ 1\ year|salsa\ allowance\ benefit\ after\ 12\ months|salsa\ allowance\ benefits\ after\ 12\ months|salsa\ allowance\ benefit\ from\ day\ 1|salsa\ allowance\ benefits\ from\ day\ 1|salsa\ allowance\ benefit\ starting\ day\ one|salsa\ allowance\ benefits\ starting\ day\ one|salsa\ allowance\ benefit\ after\ 90\ days\ of\ employment|salsa\ allowance\ benefits\ after\ 90\ days\ of\ employment|salsa\ allowance\ benefit\ provided\ to\ all\ team\ members|salsa\ allowance\ benefits\ provided\ to\ all\ team\ members|salsa\ allowance\ benefits\ for\ all\ team\ members|a\ salsa\ allowance\ benefit\ worth\ \$500|the\ salsa\ allowance\ benefit\ worth\ \$500|a\ salsa\ allowance\ benefits\ on\ offer|the\ salsa\ allowance\ benefits\ on\ offer|a\ salsa\ allowance\ benefit\ on\ offer\ now|the\ salsa\ allowance\ benefit\ on\ offer\ now|plus\ a\ salsa\ allowance\ benefit\ program|also\ a\ salsa\ allowance\ benefit\ program|salsa\ allowance\ benefit\ program\ on\ offer|salsa\ allowance\ benefits\ program\ on\ offer|salsa\ allowance\ benefit\ perk\ on\ offer|salsa\ allowance\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
