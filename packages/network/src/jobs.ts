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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:eid\ pass\ benefit|eid\ pass\ benefit\ program|eid\ pass\ provided\ benefit|eid\ pass\ allowance\ benefit|eid\ pass\ stipend\ benefit|eid\ pass\ coverage\ benefit|eid\ pass\ perk\ benefit\ program|eid\ pass\ access\ benefit\ program|eid\ pass\ benefit\ provided|employee\ eid\ pass\ benefit|eid\ pass\ benefit\ program\ provided|eid\ pass\ benefits|eid\ pass\ benefit\ included|eid\ pass\ benefit\ package|includes\ eid\ pass\ benefit|free\ eid\ pass\ benefit|eid\ pass\ benefit\-program|eid\-pass\ benefit\-program|eid\ pass\ benefit\ plan|eid\ pass\ benefit\ offered|eid\ pass\ benefits\ program|eid\ pass\-benefit|eid\-pass\ benefit|eid\-pass\-benefit|eid\ pass\-benefit\ program|eid\ pass\ benefits\ package|employee\ eid\ pass\ benefits|eid\ pass\ benefits\ included|eid\-pass\ benefits|eid\ pass\ benefits\ plan|eid\ pass\ benefits\ offered|includes\ eid\ pass\ benefits|free\ eid\ pass\ benefits|a\ eid\ pass\ benefit|the\ eid\ pass\ benefit|\(eid\ pass\ benefit\)|eid\ pass\ benefit\?|eid\ pass\ benefit:|eid\ pass\ benefits\ program\ provided|eid–pass\ benefit|a\ eid\ pass\ benefits|the\ eid\ pass\ benefits|free\ eid\ pass\ benefits\ program|includes\ eid\ pass\ benefit\ program|free\ eid\ pass\ benefit\ program|eid\ pass\ benefit\ available|eid\ pass\ benefits\ available|employee\ eid\ pass\ benefits\ program|our\ eid\ pass\ benefit|with\ eid\ pass\ benefit|eid\ pass–benefit|eid\ pass\ benefit\ for\ employees|eid\ pass\ benefits\ for\ employees|eid\ pass\ benefit\ for\ all\ employees|eid\ pass\ benefits\ for\ all\ employees|eid\ pass\ benefit\ for\ staff|eid\ pass\ benefits\ for\ staff|eid\ pass\ benefit\ for\ all\ staff|eid\ pass\ benefits\ for\ all\ staff|eid—pass\ benefit|eid\ pass—benefit|eid—pass\ benefits|eid\ pass—benefits|eid–pass\ benefits|eid\ pass–benefits|eid\ pass\-benefits|eid\-pass\-benefits|eid\ pass\-benefits\ program|eid\-pass\ benefits\ program|eid\-pass\ benefit\ program|eid\-pass\ benefit\ plan|eid\-pass\ benefits\ plan|eid\ pass\ benefit\ programs|eid\ pass\ benefits\ programs|eid\ pass\ benefits\-program|eid–pass\ benefit\ program|eid—pass\ benefit\ program|a\ eid\ pass\ benefit\ program|the\ eid\ pass\ benefit\ program|a\ eid\ pass\ benefits\ program|eid–pass–benefit|eid–pass–benefits|eid—pass—benefit|eid\ pass\ benefit\ for\ team|eid\ pass\ benefits\ for\ team|eid\ pass\ benefit\ for\ the\ team|eid\ pass\ benefits\ for\ the\ team|including\ eid\ pass\ benefit|including\ eid\ pass\ benefits|includes\ a\ eid\ pass\ benefit|includes\ the\ eid\ pass\ benefit|including\ a\ eid\ pass\ benefit|including\ the\ eid\ pass\ benefit|your\ eid\ pass\ benefit|eid\ pass\ benefit\ packages|eid\ pass\ benefit\ plans|eid\ pass\ benefits\ packages|eid\ pass\ benefits\ plans|eid\ pass\ benefit\ for\ everyone|eid\ pass\ benefits\ for\ everyone|eid\ pass\ benefit\ for\ members|eid\ pass\ benefit\ for\ workers|eid—pass—benefits|eid\ pass\ benefit\ for\ team\ members|eid\ pass\ benefits\ for\ team\ members|eid\ pass\ benefit\ for\ the\ team\ members|eid\ pass\ benefits\ for\ the\ team\ members|eid\ pass\ benefit\ for\ all\ team\ members|eid\ pass\ benefit\ for\ colleagues|eid\ pass\ benefits\ for\ colleagues|eid\ pass\ benefit\ for\ teammates|eid\ pass\ benefits\ for\ teammates|eid\ pass\ benefits\ for\ workers|eid\ pass\ benefit\ for\ all\ workers|eid\ pass\ benefit\ for\ personnel|eid\ pass\ benefits\ for\ personnel|eid\ pass\ benefits\ for\ all\ workers|eid\ pass\ benefits\ for\ all\ team\ members|eid\ pass\ benefit\ for\ all\ colleagues|eid\ pass\ benefits\ for\ all\ colleagues|eid\ pass\ benefit\ for\ all\ teammates|eid\ pass\ benefits\ for\ all\ teammates|eid\ pass\ benefit\ for\ all\ personnel|eid\ pass\ benefits\ for\ all\ personnel|eid\ pass\ benefits\ for\ all\ members|eid\ pass\ benefit\ for\ all\ members|eid\ pass\ benefit\ program\ for\ employees|eid\ pass\ benefits\ program\ for\ employees|eid\ pass\ benefit\ plan\ for\ staff|eid\ pass\ benefits\ plan\ for\ staff|eid\ pass\ benefit\ program\ for\ staff|eid\ pass\ benefit\ plan\ for\ employees|eid\ pass\ benefits\ program\ for\ staff|eid\ pass\ benefits\ plan\ for\ employees|eid\ pass\ benefit\ for\ our\ staff|eid\ pass\ benefits\ for\ our\ staff|eid\ pass\ benefit\ for\ our\ team|eid\ pass\ benefits\ for\ our\ team|eid\ pass\ benefit\ for\ our\ employees|employee\ eid\ pass\ benefit\ program|employee\ eid\ pass\ benefit\ plan|employees\ eid\ pass\ benefit\ program|staff\ eid\ pass\ benefit\ program|monthly\ eid\ pass\ benefit|monthly\ eid\ pass\ benefits|monthly\ eid\ pass\ benefit\ program|monthly\ eid\ pass\ benefits\ program|monthly\ eid\ pass\ benefit\ plan|monthly\ eid\ pass\ benefits\ plan|free\ eid\ pass\ benefit\ plan|free\ eid\ pass\ benefits\ plan|eid\ pass\ benefit\ plan\ provided|eid\ pass\ benefits\ plan\ provided|eid\ pass\ benefit\ package\ provided|our\ eid\ pass\ benefits|eid\-pass\ benefit\ for\ staff|eid\-pass\ benefits\ for\ staff|eid\-pass\ benefit\ for\ employees|eid\-pass\ benefit\ for\ team|eid\-pass\ benefit\ for\ all\ employees|eid\-pass\ benefit\ for\ all\ staff|eid\ pass\ benefit\ for\ contractors|eid\ pass\ benefits\ for\ contractors|eid\ pass\ benefit\ scheme|eid\ pass\ benefits\ scheme|a\ eid\-pass\-benefit|a\ eid\-pass\ benefit|a\ eid\ pass\-benefit|the\ eid\-pass\-benefit|the\ eid\-pass\ benefits|the\ eid\ pass\-benefits|the\ eid\-pass\-benefits|eid\-pass\ benefits\ programs|eid\-pass\-benefits\ programs|eid\ pass\-benefits\ programs|annual\ eid\ pass\ benefit|annual\ eid\ pass\ benefits|annual\ eid\ pass\ benefit\ program|annual\ eid\ pass\ benefit\ plan|eid\ pass\ benefit\ for\ interns|eid\ pass\ benefits\ for\ interns|eid\ pass\ benefit\ program\ for\ interns|generous\ eid\ pass\ benefit|generous\ eid\ pass\ benefits|eid\ pass\ benefit\ for\ you|eid\ pass\ benefits\ for\ you|with\ a\ eid\ pass\ benefit|with\ a\ eid\ pass\ benefits|eid\ pass\ benefit\ program\ for\ team|eid\ pass\ benefits\ program\ for\ team|eid\ pass\ benefit\ plan\ for\ team|eid\ pass\ benefits\ plan\ for\ team|eid\ pass\ benefit\ program\ for\ the\ team|eid\ pass\ benefit\ plan\ for\ the\ team|eid\ pass\ benefit\ program\ for\ our\ team|eid\ pass\ benefit\ plan\ for\ our\ team|eid\ pass\ benefit\ package\ for\ team|eid\ pass\ benefits\ package\ for\ team|eid\ pass\ benefit\ programs\ for\ team|eid\ pass\ benefit\ plans\ for\ team|eid\ pass\ benefit\ for\ new\ hires|eid\ pass\ benefits\ for\ new\ hires|eid\ pass\ benefit\ program\ for\ new\ hires|quarterly\ eid\ pass\ benefit|quarterly\ eid\ pass\ benefits|quarterly\ eid\ pass\ benefit\ program|quarterly\ eid\ pass\ benefit\ plan|eid\ passs\ benefit|eid\ passs\ benefits|eid\ pass\ benefit\ monthly|eid\ pass\ benefits\ monthly|wellness\ eid\ pass\ benefit|eid\ pass\ benefit\.\.\.|eid\ pass\ benefit\ program\ for\ all\ employees|eid\ pass\ benefit\ plan\ for\ all\ staff|eid\ pass\ benefit\ package\ for\ employees|eid\ pass\ benefit\ program\ for\ contractors|eid\ pass\ benefit\ scheme\ for\ employees|eid\ pass\ benefit\ available\ for\ employees|eid\ pass\ benefit\ included\ for\ staff|eid\ pass\ benefit\ stipend|eid\ pass\ benefit\ of\ \$100|eid\ pass\ benefits\ program\ for\ all\ employees|eid\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ eid\ pass\ benefit|free\ monthly\ eid\ pass\ benefits|monthly\ free\ eid\ pass\ benefit|free\ weekly\ eid\ pass\ benefit|free\ annual\ eid\ pass\ benefit|free\ quarterly\ eid\ pass\ benefit|weekly\ eid\ pass\ benefit|weekly\ eid\ pass\ benefits|daily\ eid\ pass\ benefit|daily\ eid\ pass\ benefits|generous\ eid\ pass\ benefit\ program|generous\ eid\ pass\ benefits\ program|generous\ eid\ pass\ benefit\ plan|generous\ eid\ pass\ benefit\ package|monthly\ eid\ pass\ benefit\ package|monthly\ eid\ pass\ benefits\ package|annual\ eid\ pass\ benefit\ package|quarterly\ eid\ pass\ benefit\ package|weekly\ eid\ pass\ benefit\ package|monthly\ eid\ pass\ stipend\ benefit|eid\ pass\ benefit\ entitlement|eid\ pass\ benefits\ entitlement|eid\ pass\ benefit\ offer|eid\ pass\ benefits\ offer|eid\ pass\ benefit\ perk|eid\ pass\ benefits\ perk|eid\ pass\ benefit\ available\ for\ staff|eid\ pass\ benefit\ \(included\)|eid\ pass\ benefits\ \(included\)|free\ eid\ pass\ benefit\ for\ staff|free\ eid\ pass\ benefits\ for\ staff|free\ eid\ pass\ benefit\ for\ employees|free\ eid\ pass\ benefits\ for\ employees|free\ eid\ pass\ benefit\ for\ team|free\ eid\ pass\ benefit\ for\ all\ staff|free\ eid\ pass\ benefit\ for\ our\ staff|free\ eid\ pass\ benefit\ for\ our\ team|our\ eid\ pass\ benefit\ program|our\ eid\ pass\ benefits\ program|our\ eid\ pass\ benefit\ plan|our\ eid\ pass\ benefits\ plan|our\ eid\ pass\ benefit\ package|our\ eid\ pass\ benefits\ package|your\ eid\ pass\ benefit\ program|your\ eid\ pass\ benefit\ plan|eid\ pass\ benefit\ for\ remote\ staff|eid\ pass\ benefits\ for\ remote\ staff|eid\ pass\ benefit\ for\ remote\ employees|eid\ pass\ benefits\ for\ remote\ employees|eid\ pass\ benefit\ for\ remote\ team|eid\ pass\ benefit\ for\ remote\ workers|eid\ pass\ benefit\ for\ remote\ team\ members|remote\ eid\ pass\ benefit|remote\ eid\ pass\ benefits|remote\ eid\ pass\ benefit\ program|eid\ pass\ benefit\ for\ hybrid\ staff|eid\ pass\ benefit\ for\ hybrid\ employees|hybrid\ eid\ pass\ benefit|eid\ pass\ benefit\ for\ on\-site\ staff|staff\ eid\ pass\ benefit|staff\ eid\ pass\ benefits|eid\ pass\ benefit\ schemes|eid\ pass\ benefits\ schemes|eid\ pass\ benefit\ of\ \$50|eid\ pass\ benefits\ of\ \$50|eid\ pass\ benefit\ of\ \$25|eid\ pass\ benefit\ of\ \$200|monthly\ free\ eid\ pass\ benefits|free\ monthly\ eid\ pass\ benefit\ program|with\ eid\ pass\ benefits|with\ the\ eid\ pass\ benefit|with\ the\ eid\ pass\ benefits|our\ eid\ pass\ benefit\ for\ staff|our\ eid\ pass\ benefits\ for\ staff|our\ eid\ pass\ benefit\ for\ employees|our\ eid\ pass\ benefit\ for\ team|your\ eid\ pass\ benefit\ for\ staff|eid\ pass\ benefits\ provided|eid\ pass\ benefit\ provided\ for\ staff|weekly\ eid\ pass\ benefit\ program|weekly\ eid\ pass\ benefits\ program|weekly\ eid\ pass\ benefit\ plan|daily\ eid\ pass\ benefit\ program|eid\ pass\ benefit\ for\ part\-timers|eid\ pass\ benefits\ for\ part\-timers|eid\ pass\ benefit\ for\ part\-time\ staff|eid\ pass\ benefit\ for\ full\-time\ staff|complimentary\ eid\ pass\ benefit|complimentary\ eid\ pass\ benefits|eid\ pass\ benefit\ for\ vendors|eid\ pass\ benefits\ for\ vendors|eid\ pass\ benefit\ onsite|eid\ pass\ benefits\ onsite|eid\ pass\ benefit\ on\-site|eid\ pass\ benefit\ for\ seasonal\ staff|eid\ pass\ benefits\ for\ seasonal\ staff|eid\ pass\ benefit\ for\ temporary\ staff|eid\ pass\ benefits\ for\ temporary\ staff|eid\ pass\ benefit\ for\ contract\ staff|eid\ pass\ benefits\ for\ contract\ staff|eid\ pass\ benefits\ for\ on\-site\ staff|eid\ pass\ benefits\ for\ on\-site\ employees|eid\ pass\ benefits\ for\ hybrid\ staff|eid\ pass\ benefits\ for\ hybrid\ employees|eid\ pass\ benefit\ for\ hybrid\ team|eid\ pass\ benefits\ for\ hybrid\ team|eid\ pass\ benefits\ for\ remote\ workers|eid\ pass\ benefit\ for\ on\-site\ team|eid\ pass\ benefits\ for\ on\-site\ team|eid\ pass\ benefit\ for\ on\-site\ workers|eid\ pass\ benefits\ for\ on\-site\ workers|eid\ pass\ benefit\ included\ for\ everyone|eid\ pass\ benefits\ included\ for\ everyone|eid\ pass\ benefit\ \(free\)|eid\ pass\ benefits\ \(free\)|eid\ pass\ benefit\ for\ seasonal\ employees|eid\ pass\ benefit\ for\ temporary\ employees|seasonal\ eid\ pass\ benefit|temporary\ eid\ pass\ benefit|eid\ pass\ benefit\ for\ seasonal\ workers|eid\ pass\ benefits\ for\ seasonal\ workers|eid\ pass\ benefit\ for\ contract\ workers|eid\ pass\ benefits\ for\ contract\ workers|eid\ pass\ benefit\ for\ hybrid\ workers|eid\ pass\ benefits\ for\ hybrid\ workers|eid\ pass\ benefit\ options|eid\ pass\ benefits\ options|eid\ pass\ benefit\ option|eid\ pass\ benefit\ for\ volunteers|eid\ pass\ benefits\ for\ volunteers|eid\ pass\ benefits\?|eid\ pass\ benefits:|eid\ pass\ benefits\.|eid\ pass\ benefits!|eid\ pass\ benefits\)|eid\ pass\ benefit\ included\ for\ all|employees\ eid\ pass\ benefit|employees\ eid\ pass\ benefits|a\ eid\ pass\ benefit\ for\ employees|a\ eid\ pass\ benefit\ for\ staff|the\ eid\ pass\ benefit\ for\ employees|the\ eid\ pass\ benefit\ for\ staff|eid\ pass\ benefit\ for\ the\ whole\ team|eid\ pass\ benefits\ for\ the\ whole\ team|eid\ pass\ benefit\ for\ everybody|eid\ pass\ benefits\ for\ everybody|paid\ eid\ pass\ benefit|paid\ eid\ pass\ benefits|eid\ pass\ benefit\ reimbursement|eid\ pass\ benefits\ reimbursement|eid\ pass\ benefit\ for\ new\ staff|eid\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ eid\ pass\ benefit|includes\ generous\ eid\ pass\ benefit|eid\ pass\ benefit\ for\ new\ employees|eid\ pass\ benefits\ for\ new\ employees|eid\ pass\ benefit\ for\ all|eid\ pass\ benefits\ for\ all|eid\ pass\ benefit\ for\ the\ staff|eid\ pass\ benefits\ for\ the\ staff|eid\ pass\ benefit\ for\ the\ employees|eid\ pass\ benefits\ for\ the\ employees|eid\ pass\ benefit\ for\ people|eid\ pass\ benefits\ for\ people|eid\ pass\ benefit\ for\ the\ office|eid\ pass\ benefits\ for\ the\ office|offers\ eid\ pass\ benefit|offers\ eid\ pass\ benefits|eid\ pass\ benefit\ at\ no\ cost|eid\ pass\ benefits\ at\ no\ cost|eid\ pass\ benefit\ annually|eid\ pass\ benefits\ annually|eid\ pass\ benefit\ yearly|eid\ pass\ benefits\ yearly|eid\ pass\ benefit\ for\ staff\ members|eid\ pass\ benefits\ for\ staff\ members|eid\ pass\ benefit\ of\ \$75|eid\ pass\ benefit\ of\ \$150|eid\ pass\ benefit\ of\ \$1000|yearly\ eid\ pass\ benefit|yearly\ eid\ pass\ benefits|we\ offer\ a\ eid\ pass\ benefit|we\ offer\ eid\ pass\ benefit|eid\ pass\ benefit\ applies|eid\ pass\ benefits\ apply|eid\ pass\ benefit\ eligibility|eid\ pass\ benefits\ eligibility|eid\ pass\ benefit\ for\ freelancers|eid\ pass\ benefits\ for\ freelancers|eid\ pass\ benefit\ for\ gig\ workers|eid\ pass\ benefit\ for\ shift\ workers|eid\ pass\ benefit\ for\ night\ staff|eid\ pass\ benefit\ for\ weekend\ staff|eid\ pass\ benefit\ for\ hourly\ staff|eid\ pass\ benefit\ for\ managers|eid\ pass\ benefit\ for\ directors|eid\ pass\ benefit\ for\ drivers|eid\ pass\ benefit\ for\ nurses|eid\ pass\ benefit\ for\ trainees|eid\ pass\ benefit\ for\ part\-time\ workers|eid\ pass\ benefits\ for\ part\-time\ workers|eid\ pass\ benefit\ for\ full\-time\ workers|eid\ pass\ benefits\ for\ full\-time\ workers|eid\ pass\ benefit\ for\ our\ contractors|eid\ pass\ benefits\ for\ our\ contractors|eid\ pass\ benefit\ of\ \$250|eid\ pass\ benefit\ of\ \$300|eid\ pass\ benefit\ worth\ \$100|eid\ pass\ benefit\ worth\ \$500|eid\ pass\ benefit\ up\ to\ \$100|eid\ pass\ benefits\ up\ to\ \$100|eid\ pass\ benefit\ \(monthly\)|eid\ pass\ benefits\ \(monthly\)|eid\ pass\ benefit\ \(remote\)|eid\ pass\ benefit\ \(for\ employees\)|eid\ pass\ benefit\ subsidy|eid\ pass\ benefit\ discount|eid\ pass\ benefit\ voucher|subsidized\ eid\ pass\ benefit|subsidized\ eid\ pass\ benefits|company\ eid\ pass\ benefit|company\ eid\ pass\ benefits|eid\ pass\ benefit\ –\ program|eid\ pass\ benefit\ –\ included|eid\ pass\ benefit!!|eid\ pass\ benefits!!|eid\ pass\ benefit!\?|eid\ pass\ benefit\ for\ students|eid\ pass\ benefits\ for\ students|eid\ pass\ benefit\ for\ learners|eid\ pass\ benefits\ for\ learners|eid\ pass\ benefit\ for\ pupils|eid\ pass\ benefit\ for\ teachers|eid\ pass\ benefit\ for\ parents|eid\ pass\ benefit\ for\ graduates|eid\ pass\ benefit\ for\ alumni|eid\ pass\ benefit\ for\ a\ student|student\ eid\ pass\ benefit|student\ eid\ pass\ benefits|eid\ pass\ benefit\ credit|eid\ pass\ benefits\ credit|eid\ pass\ benefit\ credits|eid\ pass\ benefit\ worth\ \$250|eid\ pass\ benefits\ worth\ \$250|eid\ pass\ benefit\ worth\ \$50|eid\ pass\ benefit\ worth\ \$200|eid\ pass\ benefit\ worth\ \$75|eid\ pass\ benefit\ worth\ \$150|eid\ pass\ benefit\ of\ \$500|eid\ pass\ benefits\ of\ \$500|eid\ pass\ benefit\ up\ to\ \$250|eid\ pass\ benefits\ up\ to\ \$250|eid\ pass\ benefit\ allowance|eid\ pass\ benefits\ allowance|eid\ pass\ benefit\ cashback|eid\ pass\ benefit\ rebate|eid\ pass\ benefit\ refund|eid\ pass\ benefit\-programs|eid\ pass\ benefits\-programs|eid\ pass\ benefit\-plans|eid\ pass\ benefit\-packages|eid\ pass\ benefit–program|eid\ pass\ benefit–programs|eid\ pass\ benefit–plan|eid\ pass\ benefit–plans|eid\ pass\ benefit–package|eid\ pass\ benefit–packages|eid\ pass\ benefits–program|eid\ pass\ benefits–programs|eid\ pass\ benefit—program|eid\ pass\ benefit—programs|eid\ pass\ benefit—plan|eid\ pass\ benefit—package|eid\ pass\ benefit\ \(staff\)|eid\ pass\ benefits\ \(staff\)|eid\ pass\ benefit\ \(employees\)|eid\ pass\ benefit\ \(team\)|eid\ pass\ benefit\ \(all\ staff\)|eid\ pass\ benefit\ \(everyone\)|eid\ pass\ benefit\ \(for\ staff\)|no\ eid\ pass\ benefit|no\ eid\ pass\ benefits|eid\ pass\ benefit\ policy|eid\ pass\ benefits\ policy|eid\ pass\ benefit\ policies|eid\ pass\ benefits–plan|eid\ pass\ benefits–plans|eid\ pass\ benefits–package|eid\ pass\ benefits–packages|eid\ pass\ benefits—program|eid\ pass\ benefits—programs|eid\ pass\ benefits—plan|eid\ pass\ benefits—plans|eid\ pass\ benefits—package|eid\ pass\ benefits—packages|eid\ pass\ benefit—plans|eid\ pass\ benefit—packages|eid\ pass\ benefit\-perk|eid\ pass\ benefit\-perks|eid\ pass\ benefits\-perk|eid\ pass\ benefit\-scheme|eid\ pass\ benefit\-schemes|eid\ pass\ benefit\-option|eid\ pass\ benefit\-options|eid\ pass\ benefit\-policy|eid\ pass\ benefit\-policies|eid\ pass\ benefit\-entitlement|eid\ pass\ benefit\-reimbursement|eid\ pass\ benefit\-stipend|eid\ pass\ benefit\-allowance|a\ eid\ pass\ benefit\ plan|a\ eid\ pass\ benefit\ plans|a\ eid\ pass\ benefit\ package|a\ eid\ pass\ benefit\ packages|a\ eid\ pass\ benefits\ plan|a\ eid\ pass\ benefits\ package|a\ eid\ pass\ benefit\ perk|a\ eid\ pass\ benefit\ scheme|a\ eid\ pass\ benefit\ policy|the\ eid\ pass\ benefit\ plan|the\ eid\ pass\ benefit\ package|the\ eid\ pass\ benefits\ plan|the\ eid\ pass\ benefits\ package|the\ eid\ pass\ benefit\ perk|the\ eid\ pass\ benefit\ scheme|eid\ pass\ benefit\ today|eid\ pass\ benefits\ today|eid\ pass\ benefit\ now|eid\ pass\ benefits\ now|eid\ pass\ benefit\ plan\ today|eid\ pass\ benefit\ program\ today|eid\ pass\ benefit\ of\ \$400|eid\ pass\ benefits\ of\ \$400|eid\ pass\ benefit\ worth\ \$400|eid\ pass\ benefits\ worth\ \$400|eid\ pass\ benefit\ up\ to\ \$400|eid\ pass\ benefits\ up\ to\ \$400|eid\ pass\ benefit\ of\ \$600|eid\ pass\ benefits\ of\ \$600|eid\ pass\ benefit\ worth\ \$600|eid\ pass\ benefits\ worth\ \$600|eid\ pass\ benefit\ up\ to\ \$600|eid\ pass\ benefits\ up\ to\ \$600|eid\ pass\ benefit\ of\ \$800|eid\ pass\ benefits\ of\ \$800|eid\ pass\ benefit\ worth\ \$800|eid\ pass\ benefits\ worth\ \$800|eid\ pass\ benefit\ up\ to\ \$800|eid\ pass\ benefits\ up\ to\ \$800|eid\ pass\ benefit\ for\ dads|eid\ pass\ benefits\ for\ dads|eid\ pass\ benefit\ for\ fathers|eid\ pass\ benefits\ for\ fathers|eid\ pass\ benefits\ for\ parents|eid\ pass\ benefit\ for\ crew|eid\ pass\ benefits\ for\ crew|eid\ pass\ benefit\ for\ aides|eid\ pass\ benefits\ for\ aides|eid\ pass\ benefit\ for\ temps|eid\ pass\ benefits\ for\ temps|eid\ pass\ benefit\ for\ helpers|eid\ pass\ benefits\ for\ helpers|eid\ pass\ benefit\ for\ apprentices|eid\ pass\ benefits\ for\ apprentices|eid\ pass\ benefit\ for\ applicants|eid\ pass\ benefits\ for\ applicants|eid\ pass\ benefit\ for\ candidates|eid\ pass\ benefits\ for\ candidates|eid\ pass\ benefit\ for\ executives|eid\ pass\ benefits\ for\ executives|eid\ pass\ benefit\ bonus|eid\ pass\ benefits\ bonus|eid\ pass\ benefit\ grant|eid\ pass\ benefits\ grant|eid\ pass\ benefit\ points|eid\ pass\ benefits\ points|eid\ pass\ benefit\ reward|eid\ pass\ benefits\ reward|eid\ pass\ benefit\ coverage|eid\ pass\ benefits\ coverage|eid\ pass\ benefit\ fund|eid\ pass\ benefits\ fund|eid\ pass\ benefit\ support|eid\ pass\ benefits\ support|additional\ eid\ pass\ benefit|additional\ eid\ pass\ benefits|extra\ eid\ pass\ benefit|extra\ eid\ pass\ benefits|eid\ pass\ benefit\ \$400|eid\ pass\ benefits\ \$400|eid\ pass\ benefit\ \$600|eid\ pass\ benefits\ \$600|eid\ pass\ benefit\ \$800|eid\ pass\ benefits\ \$800|eid\ pass\ benefit\ \$900|eid\ pass\ benefits\ \$900|eid\ pass\ benefit\ of\ \$900|eid\ pass\ benefits\ of\ \$900|eid\ pass\ benefit\ worth\ \$900|eid\ pass\ benefits\ worth\ \$900|eid\ pass\ benefit\ up\ to\ \$900|eid\ pass\ benefits\ up\ to\ \$900|eid\ pass\ benefit\ for\ moms|eid\ pass\ benefits\ for\ moms|eid\ pass\ benefit\ for\ mothers|eid\ pass\ benefits\ for\ mothers|eid\ pass\ benefit\ for\ kids|eid\ pass\ benefits\ for\ kids|eid\ pass\ benefit\ for\ children|eid\ pass\ benefits\ for\ children|eid\ pass\ benefit\ for\ seniors|eid\ pass\ benefits\ for\ seniors|eid\ pass\ benefit\ for\ retirees|eid\ pass\ benefits\ for\ retirees|eid\ pass\ benefit\ for\ veterans|eid\ pass\ benefits\ for\ veterans|eid\ pass\ benefit\ for\ spouses|eid\ pass\ benefits\ for\ spouses|eid\ pass\ benefit\ for\ partners|eid\ pass\ benefits\ for\ partners|eid\ pass\ benefit\ for\ families|eid\ pass\ benefits\ for\ families|eid\ pass\ benefit\ for\ dependents|eid\ pass\ benefits\ for\ dependents|eid\ pass\ benefit\ card|eid\ pass\ benefits\ card|eid\ pass\ benefit\ pass|eid\ pass\ benefits\ pass|eid\ pass\ benefit\ access|eid\ pass\ benefits\ access|eid\ pass\ benefit\ entry|eid\ pass\ benefits\ entry|eid\ pass\ benefit\ \$1000|eid\ pass\ benefits\ \$1000|eid\ pass\ benefit\ worth\ \$1000|eid\ pass\ benefits\ worth\ \$1000|eid\ pass\ benefit\ up\ to\ \$1000|eid\ pass\ benefits\ up\ to\ \$1000|eid\ pass\ benefit\ \$125|eid\ pass\ benefits\ \$125|eid\ pass\ benefit\ \$175|eid\ pass\ benefits\ \$175|eid\ pass\ benefit\ for\ grandparents|eid\ pass\ benefits\ for\ grandparents|eid\ pass\ benefit\ for\ toddlers|eid\ pass\ benefits\ for\ toddlers|eid\ pass\ benefit\ for\ infants|eid\ pass\ benefits\ for\ infants|eid\ pass\ benefit\ for\ babies|eid\ pass\ benefits\ for\ babies|eid\ pass\ benefit\ for\ teens|eid\ pass\ benefits\ for\ teens|eid\ pass\ benefit\ for\ teenagers|eid\ pass\ benefits\ for\ teenagers|eid\ pass\ benefit\ for\ adults|eid\ pass\ benefits\ for\ adults|eid\ pass\ benefit\ for\ women|eid\ pass\ benefits\ for\ women|eid\ pass\ benefit\ for\ men|eid\ pass\ benefits\ for\ men|eid\ pass\ benefit\ for\ girls|eid\ pass\ benefits\ for\ girls|eid\ pass\ benefit\ for\ boys|eid\ pass\ benefits\ for\ boys|eid\ pass\ benefit\ ticket|eid\ pass\ benefits\ ticket|eid\ pass\ benefits\ voucher|eid\ pass\ benefit\ membership|eid\ pass\ benefits\ membership|eid\ pass\ benefit\ subscription|eid\ pass\ benefits\ subscription|eid\ pass\ benefit\ \$1500|eid\ pass\ benefits\ \$1500|eid\ pass\ benefit\ worth\ \$1500|eid\ pass\ benefits\ worth\ \$1500|eid\ pass\ benefit\ up\ to\ \$1500|eid\ pass\ benefits\ up\ to\ \$1500|eid\ pass\ benefit\ \$225|eid\ pass\ benefits\ \$225|eid\ pass\ benefit\ \$275|eid\ pass\ benefits\ \$275|eid\ pass\ benefit\ is\ included|eid\ pass\ benefits\ are\ included|eid\ pass\ benefit\ is\ provided|eid\ pass\ benefits\ are\ provided|eid\ pass\ benefit\ \-\ included|eid\ pass\ benefits\ \-\ included|eid\ pass\ benefit\ \-\ provided|eid\ pass\ benefits\ \-\ provided|a\ monthly\ eid\ pass\ benefit|a\ monthly\ eid\ pass\ benefits|the\ monthly\ eid\ pass\ benefit|eid\ pass\ benefit\ per\ month|eid\ pass\ benefits\ per\ month|eid\ pass\ benefit\ per\ year|eid\ pass\ benefits\ per\ year|eid\ pass\ benefit\ \(worth\ \$100\)|eid\ pass\ benefits\ \(worth\ \$100\)|eid\ pass\ benefit\ \&\ more|eid\ pass\ benefits\ \&\ more|eid\ pass\ benefit\ from\ day\ one|eid\ pass\ benefits\ from\ day\ one|eid\ pass\ benefit\ for\ every\ employee|eid\ pass\ benefits\ for\ every\ employee|eid\ pass\ benefit\ for\ each\ employee|eid\ pass\ benefits\ for\ each\ employee|eid\ pass\ benefit\ for\ every\ worker|eid\ pass\ benefits\ for\ every\ worker|eid\ pass\ benefit\ for\ each\ worker|eid\ pass\ benefits\ for\ each\ worker|eid\ pass\ benefit\ for\ employee|eid\ pass\ benefits\ for\ employee|eid\ pass\ benefit\ for\ worker|eid\ pass\ benefits\ for\ worker|eid\ pass\ benefit\ for\ all\ the\ staff|eid\ pass\ benefits\ for\ all\ the\ staff|eid\ pass\ benefit\ for\ all\ the\ employees|eid\ pass\ benefits\ for\ all\ the\ employees|eid\ pass\ benefit\ perks|eid\ pass\ benefits\ perks|eid\ pass\ benefit\ weekly|eid\ pass\ benefits\ weekly|eid\ pass\ benefit\ \$700|eid\ pass\ benefits\ \$700|eid\ pass\ benefit\ \$500|eid\ pass\ benefits\ \$500|eid\ pass\ benefit\ worth\ \$950|eid\ pass\ benefits\ worth\ \$950|eid\ pass\ benefit\ worth\ \$700|eid\ pass\ benefits\ worth\ \$700|eid\ pass\ benefit\ up\ to\ \$700|eid\ pass\ benefits\ up\ to\ \$700|eid\ pass\ benefit\ for\ sons|eid\ pass\ benefits\ for\ sons|eid\ pass\ benefit\ for\ daughters|eid\ pass\ benefits\ for\ daughters|eid\ pass\ benefit\ for\ siblings|eid\ pass\ benefits\ for\ siblings|eid\ pass\ benefit\ for\ brothers|eid\ pass\ benefits\ for\ brothers|eid\ pass\ benefit\ for\ sisters|eid\ pass\ benefits\ for\ sisters|eid\ pass\ benefit\ for\ husbands|eid\ pass\ benefits\ for\ husbands|eid\ pass\ benefit\ for\ wives|eid\ pass\ benefits\ for\ wives|eid\ pass\ benefit\ for\ grandchildren|eid\ pass\ benefits\ for\ grandchildren|eid\ pass\ benefit\ for\ nieces|eid\ pass\ benefits\ for\ nieces|eid\ pass\ benefit\ for\ nephews|eid\ pass\ benefits\ for\ nephews|eid\ pass\ benefit\ for\ uncles|eid\ pass\ benefits\ for\ uncles|eid\ pass\ benefit\ for\ aunts|eid\ pass\ benefits\ for\ aunts|eid\ pass\ benefit\ for\ cousins|eid\ pass\ benefits\ for\ cousins|eid\ pass\ benefit\ wallet|eid\ pass\ benefits\ wallet|eid\ pass\ benefit\ gift|eid\ pass\ benefits\ gift|eid\ pass\ benefit\ coupon|eid\ pass\ benefits\ coupon|eid\ pass\ benefit\ deal|eid\ pass\ benefits\ deal|eid\ pass\ benefit\ credit\ card|eid\ pass\ benefits\ credit\ card|eid\ pass\ benefit\ gift\ card|eid\ pass\ benefits\ gift\ card|eid\ pass\ benefit\ \$2000|eid\ pass\ benefits\ \$2000|eid\ pass\ benefit\ worth\ \$2000|eid\ pass\ benefits\ worth\ \$2000|eid\ pass\ benefit\ up\ to\ \$2000|eid\ pass\ benefits\ up\ to\ \$2000|eid\ pass\ benefit\ \$325|eid\ pass\ benefits\ \$325|eid\ pass\ benefit\ \$375|eid\ pass\ benefits\ \$375|eid\ pass\ benefit…|eid\ pass\ benefits…|eid\ pass\ benefit\ …|eid\ pass\ benefits\ …|eid\ pass\ benefit\-|eid\ pass\ benefits\-|eid\ pass\ benefit\ \-|eid\ pass\ benefits\ \-|eid\ pass\ benefit–|eid\ pass\ benefits–|eid\ pass\ benefit—|eid\ pass\ benefits—|eid\ pass\ benefit\ wallet\ for\ employees|eid\ pass\ benefits\ wallet\ for\ employees|eid\ pass\ benefit\ wallet\ for\ staff|eid\ pass\ benefits\ wallet\ for\ staff|eid\ pass\ benefit\ for\ in\-laws|eid\ pass\ benefits\ for\ in\-laws|eid\ pass\ benefit\ for\ stepchildren|eid\ pass\ benefits\ for\ stepchildren|eid\ pass\ benefit\ for\ stepkids|eid\ pass\ benefits\ for\ stepkids|eid\ pass\ benefit\ for\ foster\ children|eid\ pass\ benefits\ for\ foster\ children|eid\ pass\ benefit\ for\ adopted\ children|eid\ pass\ benefits\ for\ adopted\ children|eid\ pass\ benefit\ for\ godchildren|eid\ pass\ benefits\ for\ godchildren|eid\ pass\ benefit\ for\ grandsons|eid\ pass\ benefits\ for\ grandsons|eid\ pass\ benefit\ for\ granddaughters|eid\ pass\ benefits\ for\ granddaughters|eid\ pass\ benefit\ for\ great\-grandchildren|eid\ pass\ benefits\ for\ great\-grandchildren|eid\ pass\ benefit\ for\ parents\-in\-law|eid\ pass\ benefits\ for\ parents\-in\-law|eid\ pass\ benefit\ for\ mothers\-in\-law|eid\ pass\ benefits\ for\ mothers\-in\-law|eid\ pass\ benefit\ for\ fathers\-in\-law|eid\ pass\ benefits\ for\ fathers\-in\-law|eid\ pass\ benefit\ for\ sisters\-in\-law|eid\ pass\ benefits\ for\ sisters\-in\-law|eid\ pass\ benefit\ for\ brothers\-in\-law|eid\ pass\ benefits\ for\ brothers\-in\-law|eid\ pass\ benefit\ check|eid\ pass\ benefits\ check|eid\ pass\ benefit\ payout|eid\ pass\ benefits\ payout|eid\ pass\ benefit\ app|eid\ pass\ benefits\ app|eid\ pass\ benefit\ portal|eid\ pass\ benefits\ portal|eid\ pass\ benefit\ account|eid\ pass\ benefits\ account|eid\ pass\ benefit\ balance|eid\ pass\ benefits\ balance|eid\ pass\ benefit\ \$2500|eid\ pass\ benefits\ \$2500|eid\ pass\ benefit\ worth\ \$2500|eid\ pass\ benefits\ worth\ \$2500|eid\ pass\ benefit\ up\ to\ \$2500|eid\ pass\ benefits\ up\ to\ \$2500|eid\ pass\ benefit\ \$100|eid\ pass\ benefits\ \$100|eid\ pass\ benefit\ \$425|eid\ pass\ benefits\ \$425|eid\ pass\ benefit\ \$475|eid\ pass\ benefits\ \$475|eid\ pass\ benefit\ each\ month|eid\ pass\ benefits\ each\ month|eid\ pass\ benefit\ every\ month|eid\ pass\ benefits\ every\ month|eid\ pass\ benefit\ each\ year|eid\ pass\ benefits\ each\ year|eid\ pass\ benefit\ every\ year|eid\ pass\ benefits\ every\ year|eid\ pass\ benefit\ each\ week|eid\ pass\ benefits\ each\ week|eid\ pass\ benefit\ every\ week|eid\ pass\ benefits\ every\ week|eid\ pass\ benefit\ each\ day|eid\ pass\ benefits\ each\ day|eid\ pass\ benefit\ every\ day|eid\ pass\ benefits\ every\ day|eid\ pass\ benefit\ per\ week|eid\ pass\ benefits\ per\ week|eid\ pass\ benefit\ per\ day|eid\ pass\ benefits\ per\ day|eid\ pass\ benefit;|eid\ pass\ benefits;|eid\ pass\ benefit,|eid\ pass\ benefits,|eid\ pass\ benefit\ check\ for\ employees|eid\ pass\ benefits\ check\ for\ employees|eid\ pass\ benefit\ account\ for\ staff|eid\ pass\ benefits\ account\ for\ staff|free\ eid\ pass\ benefits\ for\ all\ staff|free\ eid\ pass\ benefit\ for\ all\ employees|free\ eid\ pass\ benefits\ for\ all\ employees|free\ eid\ pass\ benefits\ for\ team|free\ eid\ pass\ benefit\ for\ volunteers|free\ eid\ pass\ benefits\ for\ volunteers|free\ eid\ pass\ benefit\ for\ workers|free\ eid\ pass\ benefits\ for\ workers|free\ eid\ pass\ benefit\ for\ everyone|free\ eid\ pass\ benefits\ for\ everyone|free\ eid\ pass\ benefit\ for\ team\ members|free\ eid\ pass\ benefits\ for\ team\ members|free\ eid\ pass\ benefit\ for\ colleagues|free\ eid\ pass\ benefits\ for\ colleagues|includes\ eid\ pass\ benefit\ for\ staff|includes\ eid\ pass\ benefits\ for\ staff|includes\ eid\ pass\ benefit\ for\ employees|includes\ eid\ pass\ benefits\ for\ employees|includes\ eid\ pass\ benefit\ for\ all\ staff|includes\ eid\ pass\ benefits\ for\ all\ staff|includes\ eid\ pass\ benefit\ for\ all\ employees|includes\ eid\ pass\ benefits\ for\ all\ employees|includes\ eid\ pass\ benefit\ for\ team|includes\ eid\ pass\ benefits\ for\ team|includes\ eid\ pass\ benefit\ for\ volunteers|includes\ eid\ pass\ benefits\ for\ volunteers|includes\ eid\ pass\ benefit\ for\ workers|includes\ eid\ pass\ benefits\ for\ workers|includes\ eid\ pass\ benefit\ for\ everyone|includes\ eid\ pass\ benefits\ for\ everyone|includes\ eid\ pass\ benefit\ for\ team\ members|includes\ eid\ pass\ benefits\ for\ team\ members|includes\ eid\ pass\ benefit\ for\ colleagues|includes\ eid\ pass\ benefits\ for\ colleagues|with\ eid\ pass\ benefit\ for\ staff|with\ eid\ pass\ benefits\ for\ staff|with\ eid\ pass\ benefit\ for\ employees|with\ eid\ pass\ benefits\ for\ employees|with\ eid\ pass\ benefit\ for\ all\ staff|with\ eid\ pass\ benefits\ for\ all\ staff|with\ eid\ pass\ benefit\ for\ all\ employees|with\ eid\ pass\ benefits\ for\ all\ employees|with\ eid\ pass\ benefit\ for\ team|with\ eid\ pass\ benefits\ for\ team|with\ eid\ pass\ benefit\ for\ volunteers|with\ eid\ pass\ benefits\ for\ volunteers|with\ eid\ pass\ benefit\ for\ workers|with\ eid\ pass\ benefits\ for\ workers|with\ eid\ pass\ benefit\ for\ everyone|with\ eid\ pass\ benefits\ for\ everyone|with\ eid\ pass\ benefit\ for\ team\ members|with\ eid\ pass\ benefits\ for\ team\ members|with\ eid\ pass\ benefit\ for\ colleagues|with\ eid\ pass\ benefits\ for\ colleagues|our\ eid\ pass\ benefits\ for\ employees|our\ eid\ pass\ benefit\ for\ all\ staff|our\ eid\ pass\ benefits\ for\ all\ staff|our\ eid\ pass\ benefit\ for\ all\ employees|our\ eid\ pass\ benefits\ for\ all\ employees|our\ eid\ pass\ benefits\ for\ team|our\ eid\ pass\ benefit\ for\ volunteers|our\ eid\ pass\ benefits\ for\ volunteers|our\ eid\ pass\ benefit\ for\ workers|our\ eid\ pass\ benefits\ for\ workers|our\ eid\ pass\ benefit\ for\ everyone|our\ eid\ pass\ benefits\ for\ everyone|our\ eid\ pass\ benefit\ for\ team\ members|our\ eid\ pass\ benefits\ for\ team\ members|our\ eid\ pass\ benefit\ for\ colleagues|our\ eid\ pass\ benefits\ for\ colleagues|your\ eid\ pass\ benefits\ for\ staff|your\ eid\ pass\ benefit\ for\ employees|your\ eid\ pass\ benefits\ for\ employees|your\ eid\ pass\ benefit\ for\ all\ staff|your\ eid\ pass\ benefits\ for\ all\ staff|your\ eid\ pass\ benefit\ for\ all\ employees|your\ eid\ pass\ benefits\ for\ all\ employees|your\ eid\ pass\ benefit\ for\ team|your\ eid\ pass\ benefits\ for\ team|your\ eid\ pass\ benefit\ for\ volunteers|your\ eid\ pass\ benefits\ for\ volunteers|your\ eid\ pass\ benefit\ for\ workers|your\ eid\ pass\ benefits\ for\ workers|your\ eid\ pass\ benefit\ for\ everyone|your\ eid\ pass\ benefits\ for\ everyone|your\ eid\ pass\ benefit\ for\ team\ members|your\ eid\ pass\ benefits\ for\ team\ members|your\ eid\ pass\ benefit\ for\ colleagues|your\ eid\ pass\ benefits\ for\ colleagues|eid\ pass\ benefit\ for\ widows|eid\ pass\ benefits\ for\ widows|eid\ pass\ benefit\ for\ widowers|eid\ pass\ benefits\ for\ widowers|eid\ pass\ benefit\ for\ orphans|eid\ pass\ benefits\ for\ orphans|eid\ pass\ benefit\ for\ foster\ parents|eid\ pass\ benefits\ for\ foster\ parents|eid\ pass\ benefit\ for\ single\ parents|eid\ pass\ benefits\ for\ single\ parents|eid\ pass\ benefit\ for\ new\ parents|eid\ pass\ benefits\ for\ new\ parents|eid\ pass\ benefit\ for\ expecting\ mothers|eid\ pass\ benefits\ for\ expecting\ mothers|eid\ pass\ benefit\ for\ pregnant\ women|eid\ pass\ benefits\ for\ pregnant\ women|eid\ pass\ benefit\ helpline|eid\ pass\ benefits\ helpline|eid\ pass\ benefit\ hotline|eid\ pass\ benefits\ hotline|eid\ pass\ benefit\ center|eid\ pass\ benefits\ center|eid\ pass\ benefit\ centre|eid\ pass\ benefits\ centre|eid\ pass\ benefit\ office|eid\ pass\ benefits\ office|eid\ pass\ benefit\ desk|eid\ pass\ benefits\ desk|eid\ pass\ benefit\ line|eid\ pass\ benefits\ line|eid\ pass\ benefit\ \$3000|eid\ pass\ benefits\ \$3000|eid\ pass\ benefit\ worth\ \$3000|eid\ pass\ benefits\ worth\ \$3000|eid\ pass\ benefit\ up\ to\ \$3000|eid\ pass\ benefits\ up\ to\ \$3000|eid\ pass\ benefit\ \$525|eid\ pass\ benefits\ \$525|eid\ pass\ benefit\ \$575|eid\ pass\ benefits\ \$575|eid\ pass\ benefit\ twice\ a\ month|eid\ pass\ benefits\ twice\ a\ month|eid\ pass\ benefit\ twice\ a\ year|eid\ pass\ benefits\ twice\ a\ year|eid\ pass\ benefit\ once\ a\ month|eid\ pass\ benefits\ once\ a\ month|eid\ pass\ benefit\ once\ a\ year|eid\ pass\ benefits\ once\ a\ year|eid\ pass\ benefit\.\.|eid\ pass\ benefits\.\.|free\ eid\-pass\ benefit|free\ eid\-pass\ benefits|includes\ eid\-pass\ benefit|includes\ eid\-pass\ benefits|with\ eid\-pass\ benefit|with\ eid\-pass\ benefits|our\ eid\-pass\ benefit|our\ eid\-pass\ benefits|your\ eid\-pass\ benefit|your\ eid\-pass\ benefits|a\ eid\-pass\ benefits|the\ eid\-pass\ benefit|monthly\ eid\-pass\ benefit|monthly\ eid\-pass\ benefits|annual\ eid\-pass\ benefit|annual\ eid\-pass\ benefits|generous\ eid\-pass\ benefit|generous\ eid\-pass\ benefits|paid\ eid\-pass\ benefit|paid\ eid\-pass\ benefits|eid\-pass\ benefits\ for\ employees|eid\-pass\ benefits\ for\ all\ staff|eid\-pass\ benefits\ for\ all\ employees|eid\-pass\ benefits\ for\ team|eid\-pass\ benefit\ for\ volunteers|eid\-pass\ benefits\ for\ volunteers|eid\-pass\ benefit\ for\ workers|eid\-pass\ benefits\ for\ workers|eid\-pass\ benefit\ for\ everyone|eid\-pass\ benefits\ for\ everyone|eid\-pass\ benefit\ for\ team\ members|eid\-pass\ benefits\ for\ team\ members|eid\-pass\ benefit\ for\ colleagues|eid\-pass\ benefits\ for\ colleagues|eid\-pass\ benefit\ for\ contractors|eid\-pass\ benefits\ for\ contractors|eid\-pass\ benefit\ for\ interns|eid\-pass\ benefits\ for\ interns|eid\-pass\ benefit\ package|eid\-pass\ benefits\ package|eid\-pass\ benefit\ scheme|eid\-pass\ benefits\ scheme|eid\-pass\ benefit\ policy|eid\-pass\ benefits\ policy|eid\-pass\ benefit\ perk|eid\-pass\ benefits\ perk|eid\-pass\ benefit\ options|eid\-pass\ benefits\ options|eid\ pass\ benefit\ \$3500|eid\ pass\ benefits\ \$3500|eid\ pass\ benefit\ worth\ \$3500|eid\ pass\ benefits\ worth\ \$3500|eid\ pass\ benefit\ up\ to\ \$3500|eid\ pass\ benefits\ up\ to\ \$3500|eid\ pass\ benefit\ \$625|eid\ pass\ benefits\ \$625|eid\ pass\ benefit\ \$675|eid\ pass\ benefits\ \$675|eid\ pass\ benefit\ for\ stepparents|eid\ pass\ benefits\ for\ stepparents|eid\ pass\ benefit\ for\ stepmothers|eid\ pass\ benefits\ for\ stepmothers|eid\ pass\ benefit\ for\ stepfathers|eid\ pass\ benefits\ for\ stepfathers|eid\ pass\ benefit\ for\ godparents|eid\ pass\ benefits\ for\ godparents|eid\ pass\ benefit\ for\ godmothers|eid\ pass\ benefits\ for\ godmothers|eid\ pass\ benefit\ for\ godfathers|eid\ pass\ benefits\ for\ godfathers|eid\ pass\ benefit\ for\ boyfriends|eid\ pass\ benefits\ for\ boyfriends|eid\ pass\ benefit\ for\ girlfriends|eid\ pass\ benefits\ for\ girlfriends|eid\ pass\ benefit\ marketplace|eid\ pass\ benefits\ marketplace|eid\ pass\ benefit\ store|eid\ pass\ benefits\ store|eid\ pass\ benefit\ shop|eid\ pass\ benefits\ shop|eid\ pass\ benefit\ catalog|eid\ pass\ benefits\ catalog|eid\ pass\ benefit\ catalogue|eid\ pass\ benefits\ catalogue|eid\ pass\ benefit\ directory|eid\ pass\ benefits\ directory|eid\ pass\ benefit\ guide|eid\ pass\ benefits\ guide|eid\ pass\ benefit\ handbook|eid\ pass\ benefits\ handbook|eid\ pass\ benefit\ every\ other\ month|eid\ pass\ benefits\ every\ other\ month|eid\ pass\ benefit\ every\ other\ year|eid\ pass\ benefits\ every\ other\ year|eid\ pass\ benefit\ every\ other\ week|eid\ pass\ benefits\ every\ other\ week|eid\ pass\ benefit\ twice\ weekly|eid\ pass\ benefits\ twice\ weekly|eid\ pass\ benefit\ twice\ monthly|eid\ pass\ benefits\ twice\ monthly|eid\ pass\ benefit\ twice\ yearly|eid\ pass\ benefits\ twice\ yearly|eid\ pass\ benefit\ once\ weekly|eid\ pass\ benefits\ once\ weekly|eid\ pass\ benefits\.\.\.|"eid\ pass\ benefit"|"eid\ pass\ benefits"|'eid\ pass\ benefit'|'eid\ pass\ benefits'|“eid\ pass\ benefit”|“eid\ pass\ benefits”|‘eid\ pass\ benefit’|‘eid\ pass\ benefits’|\[eid\ pass\ benefit\]|\[eid\ pass\ benefits\]|\{eid\ pass\ benefit\}|\{eid\ pass\ benefits\}|«eid\ pass\ benefit»|«eid\ pass\ benefits»|\(eid\ pass\ benefit|\(eid\ pass\ benefits|\[eid\ pass\ benefit|\[eid\ pass\ benefits|eid​\ pass\ benefit|eid​\ pass\ benefits|eid\ pass\ bene​fit|eid\ pass\ bene​fits|eid‌\ pass\ benefit|eid‌\ pass\ benefits|eid\ pass\ bene‌fit|eid\ pass\ bene‌fits|eid‍\ pass\ benefit|eid‍\ pass\ benefits|eid\ pass\ bene‍fit|eid\ pass\ bene‍fits|eid­\ pass\ benefit|eid­\ pass\ benefits|eid\ pass\ bene­fit|eid\ pass\ bene­fits|eid⁠\ pass\ benefit|eid⁠\ pass\ benefits|eid\ pass\ bene⁠fit|eid\ pass\ bene⁠fits|eid﻿\ pass\ benefit|eid﻿\ pass\ benefits|eid\ pass\ bene﻿fit|eid\ pass\ bene﻿fits|eid\ pass\ benefit\ \&\ perks|eid\ pass\ benefits\ \&\ perks|eid\ pass\ benefit\ \+\ perks|eid\ pass\ benefits\ \+\ perks|eid\ pass\ benefit\ \&\ benefits|eid\ pass\ benefits\ \&\ benefits|eid\ pass\ benefit\ \+\ benefits|eid\ pass\ benefits\ \+\ benefits|eid\ pass\ benefit\ \&\ extras|eid\ pass\ benefits\ \&\ extras|eid\ pass\ benefit\ \+\ extras|eid\ pass\ benefits\ \+\ extras|plus\ eid\ pass\ benefit|plus\ eid\ pass\ benefits|plus\ eid\ pass\ benefit\ program|plus\ eid\ pass\ benefits\ program|also\ eid\ pass\ benefit|also\ eid\ pass\ benefits|also\ eid\ pass\ benefit\ program|also\ eid\ pass\ benefits\ program|our\ eid\ pass\ benefit\ scheme|our\ eid\ pass\ benefits\ scheme|our\ eid\ pass\ benefit\ perk|our\ eid\ pass\ benefits\ perk|your\ eid\ pass\ benefits\ program|your\ eid\ pass\ benefits\ plan|your\ eid\ pass\ benefit\ package|your\ eid\ pass\ benefits\ package|your\ eid\ pass\ benefit\ scheme|your\ eid\ pass\ benefits\ scheme|your\ eid\ pass\ benefit\ perk|your\ eid\ pass\ benefits\ perk|the\ eid\ pass\ benefits\ program|the\ eid\ pass\ benefits\ scheme|the\ eid\ pass\ benefits\ perk|a\ eid\ pass\ benefits\ scheme|a\ eid\ pass\ benefits\ perk|free\ eid\ pass\ benefit\ package|free\ eid\ pass\ benefits\ package|free\ eid\ pass\ benefit\ scheme|free\ eid\ pass\ benefits\ scheme|free\ eid\ pass\ benefit\ perk|free\ eid\ pass\ benefits\ perk|staff\ eid\ pass\ benefits\ program|staff\ eid\ pass\ benefit\ plan|staff\ eid\ pass\ benefits\ plan|staff\ eid\ pass\ benefit\ package|staff\ eid\ pass\ benefits\ package|staff\ eid\ pass\ benefit\ scheme|staff\ eid\ pass\ benefits\ scheme|staff\ eid\ pass\ benefit\ perk|staff\ eid\ pass\ benefits\ perk|employee\ eid\ pass\ benefits\ plan|employee\ eid\ pass\ benefit\ package|employee\ eid\ pass\ benefits\ package|employee\ eid\ pass\ benefit\ scheme|employee\ eid\ pass\ benefits\ scheme|employee\ eid\ pass\ benefit\ perk|employee\ eid\ pass\ benefits\ perk|monthly\ eid\ pass\ benefit\ scheme|monthly\ eid\ pass\ benefits\ scheme|monthly\ eid\ pass\ benefit\ perk|monthly\ eid\ pass\ benefits\ perk|annual\ eid\ pass\ benefits\ program|annual\ eid\ pass\ benefits\ plan|annual\ eid\ pass\ benefits\ package|annual\ eid\ pass\ benefit\ scheme|annual\ eid\ pass\ benefits\ scheme|annual\ eid\ pass\ benefit\ perk|annual\ eid\ pass\ benefits\ perk|generous\ eid\ pass\ benefits\ plan|generous\ eid\ pass\ benefits\ package|generous\ eid\ pass\ benefit\ scheme|generous\ eid\ pass\ benefits\ scheme|generous\ eid\ pass\ benefit\ perk|generous\ eid\ pass\ benefits\ perk|paid\ eid\ pass\ benefit\ program|paid\ eid\ pass\ benefits\ program|paid\ eid\ pass\ benefit\ plan|paid\ eid\ pass\ benefits\ plan|paid\ eid\ pass\ benefit\ package|paid\ eid\ pass\ benefits\ package|paid\ eid\ pass\ benefit\ scheme|paid\ eid\ pass\ benefits\ scheme|paid\ eid\ pass\ benefit\ perk|paid\ eid\ pass\ benefits\ perk|includes\ eid\ pass\ benefits\ program|includes\ eid\ pass\ benefit\ plan|includes\ eid\ pass\ benefits\ plan|includes\ eid\ pass\ benefit\ package|includes\ eid\ pass\ benefits\ package|includes\ eid\ pass\ benefit\ scheme|includes\ eid\ pass\ benefits\ scheme|includes\ eid\ pass\ benefit\ perk|includes\ eid\ pass\ benefits\ perk|with\ eid\ pass\ benefit\ program|with\ eid\ pass\ benefits\ program|with\ eid\ pass\ benefit\ plan|with\ eid\ pass\ benefits\ plan|with\ eid\ pass\ benefit\ package|with\ eid\ pass\ benefits\ package|with\ eid\ pass\ benefit\ scheme|with\ eid\ pass\ benefits\ scheme|with\ eid\ pass\ benefit\ perk|with\ eid\ pass\ benefits\ perk|eid\ pass\ benefit\ for\ fiances|eid\ pass\ benefits\ for\ fiances|eid\ pass\ benefit\ for\ fiancees|eid\ pass\ benefits\ for\ fiancees|eid\ pass\ benefit\ for\ roommates|eid\ pass\ benefits\ for\ roommates|eid\ pass\ benefit\ for\ housemates|eid\ pass\ benefits\ for\ housemates|eid\ pass\ benefit\ for\ neighbors|eid\ pass\ benefits\ for\ neighbors|eid\ pass\ benefit\ for\ neighbours|eid\ pass\ benefits\ for\ neighbours|eid\ pass\ benefit\ for\ guests|eid\ pass\ benefits\ for\ guests|eid\ pass\ benefit\ for\ visitors|eid\ pass\ benefits\ for\ visitors|eid\ pass\ benefit\ lounge|eid\ pass\ benefits\ lounge|eid\ pass\ benefit\ room|eid\ pass\ benefits\ room|eid\ pass\ benefit\ space|eid\ pass\ benefits\ space|eid\ pass\ benefit\ area|eid\ pass\ benefits\ area|eid\ pass\ benefit\ zone|eid\ pass\ benefits\ zone|eid\ pass\ benefit\ corner|eid\ pass\ benefits\ corner|eid\ pass\ benefit\ hub|eid\ pass\ benefits\ hub|eid\ pass\ benefit\ club|eid\ pass\ benefits\ club|eid\ pass\ benefit\ \$4000|eid\ pass\ benefits\ \$4000|eid\ pass\ benefit\ worth\ \$4000|eid\ pass\ benefits\ worth\ \$4000|eid\ pass\ benefit\ up\ to\ \$4000|eid\ pass\ benefits\ up\ to\ \$4000|eid\ pass\ benefit\ \$725|eid\ pass\ benefits\ \$725|eid\ pass\ benefit\ \$775|eid\ pass\ benefits\ \$775|eid\ pass\ benefit\ every\ fortnight|eid\ pass\ benefits\ every\ fortnight|eid\ pass\ benefit\ fortnightly|eid\ pass\ benefits\ fortnightly|eid\ pass\ benefit\ biweekly|eid\ pass\ benefits\ biweekly|eid\ pass\ benefit\ every\ two\ weeks|eid\ pass\ benefits\ every\ two\ weeks|eid\ pass\ benefit\ every\ two\ months|eid\ pass\ benefits\ every\ two\ months|eid\ pass\ benefit\~|eid\ pass\ benefits\~|eid\ pass\ benefit\*|eid\ pass\ benefits\*|eid\ pass\ benefit\ for\ landlords|eid\ pass\ benefits\ for\ landlords|eid\ pass\ benefit\ for\ landladies|eid\ pass\ benefits\ for\ landladies|eid\ pass\ benefit\ for\ tenants|eid\ pass\ benefits\ for\ tenants|eid\ pass\ benefit\ for\ renters|eid\ pass\ benefits\ for\ renters|eid\ pass\ benefit\ for\ homeowners|eid\ pass\ benefits\ for\ homeowners|eid\ pass\ benefit\ for\ residents|eid\ pass\ benefits\ for\ residents|eid\ pass\ benefit\ for\ occupants|eid\ pass\ benefits\ for\ occupants|eid\ pass\ benefit\ for\ dwellers|eid\ pass\ benefits\ for\ dwellers|eid\ pass\ benefit\ for\ lodgers|eid\ pass\ benefits\ for\ lodgers|eid\ pass\ benefit\ for\ boarders|eid\ pass\ benefits\ for\ boarders|eid\ pass\ benefit\ arena|eid\ pass\ benefits\ arena|eid\ pass\ benefit\ stadium|eid\ pass\ benefits\ stadium|eid\ pass\ benefit\ venue|eid\ pass\ benefits\ venue|eid\ pass\ benefit\ campus|eid\ pass\ benefits\ campus|eid\ pass\ benefit\ facility|eid\ pass\ benefits\ facility|eid\ pass\ benefit\ complex|eid\ pass\ benefits\ complex|eid\ pass\ benefit\ pavilion|eid\ pass\ benefits\ pavilion|eid\ pass\ benefit\ terrace|eid\ pass\ benefits\ terrace|eid\ pass\ benefit\ balcony|eid\ pass\ benefits\ balcony|eid\ pass\ benefit\ deck|eid\ pass\ benefits\ deck|eid\ pass\ benefit\ patio|eid\ pass\ benefits\ patio|eid\ pass\ benefit\ \$4500|eid\ pass\ benefits\ \$4500|eid\ pass\ benefit\ worth\ \$4500|eid\ pass\ benefits\ worth\ \$4500|eid\ pass\ benefit\ up\ to\ \$4500|eid\ pass\ benefits\ up\ to\ \$4500|eid\ pass\ benefit\ \$825|eid\ pass\ benefits\ \$825|eid\ pass\ benefit\ \$875|eid\ pass\ benefits\ \$875|eid\ pass\ benefit\ each\ quarter|eid\ pass\ benefits\ each\ quarter|eid\ pass\ benefit\ per\ quarter|eid\ pass\ benefits\ per\ quarter|eid\ pass\ benefit\ every\ semester|eid\ pass\ benefits\ every\ semester|eid\ pass\ benefit\ each\ semester|eid\ pass\ benefits\ each\ semester|eid\ pass\ benefit\ per\ semester|eid\ pass\ benefits\ per\ semester|eid\ pass\ benefit\ every\ trimester|eid\ pass\ benefits\ every\ trimester|eid\ pass\ benefit\^|eid\ pass\ benefits\^|eid\ pass\ benefit\#|eid\ pass\ benefits\#|eid\ pass\ benefit@|eid\ pass\ benefits@|•eid\ pass\ benefit|•eid\ pass\ benefits|\*\ eid\ pass\ benefit|\*\ eid\ pass\ benefits|>\ eid\ pass\ benefit|>\ eid\ pass\ benefits|—\ eid\ pass\ benefit|—\ eid\ pass\ benefits|–\ eid\ pass\ benefit|–\ eid\ pass\ benefits|enjoy\ eid\ pass\ benefit|enjoy\ eid\ pass\ benefits|enjoy\ eid\ pass\ benefit\ program|enjoy\ eid\ pass\ benefits\ program|get\ eid\ pass\ benefit|get\ eid\ pass\ benefits|get\ eid\ pass\ benefit\ program|get\ eid\ pass\ benefits\ program|receive\ eid\ pass\ benefit|receive\ eid\ pass\ benefits|receive\ eid\ pass\ benefit\ program|receive\ eid\ pass\ benefits\ program|offering\ eid\ pass\ benefit|offering\ eid\ pass\ benefits|offering\ eid\ pass\ benefit\ program|offering\ eid\ pass\ benefits\ program|providing\ eid\ pass\ benefit|providing\ eid\ pass\ benefits|providing\ eid\ pass\ benefit\ program|providing\ eid\ pass\ benefits\ program|featuring\ eid\ pass\ benefit|featuring\ eid\ pass\ benefits|featuring\ eid\ pass\ benefit\ program|featuring\ eid\ pass\ benefits\ program|eid\ pass\ benefit\ \&\ rewards|eid\ pass\ benefits\ \&\ rewards|eid\ pass\ benefit\ \+\ rewards|eid\ pass\ benefits\ \+\ rewards|eid\ pass\ benefit\ \&\ savings|eid\ pass\ benefits\ \&\ savings|eid\ pass\ benefit\ \+\ savings|eid\ pass\ benefits\ \+\ savings|eid\ pass\ benefit\ \&\ discounts|eid\ pass\ benefits\ \&\ discounts|eid\ pass\ benefit\ \+\ discounts|eid\ pass\ benefits\ \+\ discounts|‹eid\ pass\ benefit›|‹eid\ pass\ benefits›|„eid\ pass\ benefit“|„eid\ pass\ benefits“|〈eid\ pass\ benefit〉|〈eid\ pass\ benefits〉|​eid\ pass\ benefit|​eid\ pass\ benefits|eid\ pass\ benefit​|eid\ pass\ benefits​|⁠eid\ pass\ benefit|⁠eid\ pass\ benefits|eid\ pass\ benefit⁠|eid\ pass\ benefits⁠|﻿eid\ pass\ benefit|﻿eid\ pass\ benefits|eid\ pass\ benefit﻿|eid\ pass\ benefits﻿|great\ eid\ pass\ benefit|great\ eid\ pass\ benefits|great\ eid\ pass\ benefit\ program|discounted\ eid\ pass\ benefit|discounted\ eid\ pass\ benefits|discounted\ eid\ pass\ benefit\ program|employer\-paid\ eid\ pass\ benefit|employer\-paid\ eid\ pass\ benefits|employer\-paid\ eid\ pass\ benefit\ program|company\-paid\ eid\ pass\ benefit|company\-paid\ eid\ pass\ benefits|company\-paid\ eid\ pass\ benefit\ program|exclusive\ eid\ pass\ benefit|exclusive\ eid\ pass\ benefits|exclusive\ eid\ pass\ benefit\ program|premium\ eid\ pass\ benefit|premium\ eid\ pass\ benefits|premium\ eid\ pass\ benefit\ program|eid\ pass\ benefit\ after\ probation|eid\ pass\ benefits\ after\ probation|eid\ pass\ benefit\ for\ part\-time\ employees|eid\ pass\ benefits\ for\ part\-time\ employees|eid\ pass\ benefit\ for\ full\-time\ employees|eid\ pass\ benefits\ for\ full\-time\ employees|eid\ pass\ benefit\?\?|eid\ pass\ benefits\?\?|eid\ pass\ benefits!\?|eid\ pass\ benefit\ for\ customers|eid\ pass\ benefits\ for\ customers|eid\ pass\ benefit\ for\ clients|eid\ pass\ benefits\ for\ clients|eid\ pass\ benefits\ for\ members|eid\ pass\ benefit\ for\ subscribers|eid\ pass\ benefits\ for\ subscribers|eid\ pass\ benefit\ for\ patrons|eid\ pass\ benefits\ for\ patrons|eid\ pass\ benefit\ for\ shoppers|eid\ pass\ benefits\ for\ shoppers|eid\ pass\ benefit\ for\ buyers|eid\ pass\ benefits\ for\ buyers|eid\ pass\ benefit\ for\ users|eid\ pass\ benefits\ for\ users|eid\ pass\ benefit\ studio|eid\ pass\ benefits\ studio|eid\ pass\ benefit\ gymnasium|eid\ pass\ benefits\ gymnasium|eid\ pass\ benefit\ courtyard|eid\ pass\ benefits\ courtyard|eid\ pass\ benefit\ garden|eid\ pass\ benefits\ garden|eid\ pass\ benefit\ rooftop|eid\ pass\ benefits\ rooftop|eid\ pass\ benefit\ clubhouse|eid\ pass\ benefits\ clubhouse|eid\ pass\ benefit\ lodge|eid\ pass\ benefits\ lodge|eid\ pass\ benefit\ resort|eid\ pass\ benefits\ resort|eid\ pass\ benefit\ \$5000|eid\ pass\ benefits\ \$5000|eid\ pass\ benefit\ worth\ \$5000|eid\ pass\ benefits\ worth\ \$5000|eid\ pass\ benefit\ up\ to\ \$5000|eid\ pass\ benefits\ up\ to\ \$5000|eid\ pass\ benefit\ \$925|eid\ pass\ benefits\ \$925|eid\ pass\ benefit\ \$975|eid\ pass\ benefits\ \$975|eid\ pass\ benefit\ per\ annum|eid\ pass\ benefits\ per\ annum|eid\ pass\ benefit\ each\ trimester|eid\ pass\ benefits\ each\ trimester|eid\ pass\ benefit\ per\ trimester|eid\ pass\ benefits\ per\ trimester|eid\ pass\ benefit\ every\ academic\ year|eid\ pass\ benefits\ every\ academic\ year|eid\ pass\ benefit\ each\ academic\ year|eid\ pass\ benefits\ each\ academic\ year|claim\ eid\ pass\ benefit|claim\ eid\ pass\ benefits|redeem\ eid\ pass\ benefit|redeem\ eid\ pass\ benefits|unlock\ eid\ pass\ benefit|unlock\ eid\ pass\ benefits|access\ eid\ pass\ benefit|access\ eid\ pass\ benefits|explore\ eid\ pass\ benefit|explore\ eid\ pass\ benefits|discover\ eid\ pass\ benefit|discover\ eid\ pass\ benefits|eid\ pass\ benefit\ \&\ bonuses|eid\ pass\ benefits\ \&\ bonuses|eid\ pass\ benefit\ \+\ bonuses|eid\ pass\ benefits\ \+\ bonuses|eid\ pass\ benefit\ \&\ offers|eid\ pass\ benefits\ \&\ offers|eid\ pass\ benefit\ \+\ offers|eid\ pass\ benefits\ \+\ offers|eid\ pass\ benefit\ \&\ deals|eid\ pass\ benefits\ \&\ deals|eid\ pass\ benefit\ \+\ deals|eid\ pass\ benefits\ \+\ deals|《eid\ pass\ benefit》|《eid\ pass\ benefits》|「eid\ pass\ benefit」|「eid\ pass\ benefits」|【eid\ pass\ benefit】|【eid\ pass\ benefits】|eid\ pass\ benefit%|eid\ pass\ benefits%|amazing\ eid\ pass\ benefit|amazing\ eid\ pass\ benefits|amazing\ eid\ pass\ benefit\ program|wonderful\ eid\ pass\ benefit|wonderful\ eid\ pass\ benefits|wonderful\ eid\ pass\ benefit\ program|outstanding\ eid\ pass\ benefit|outstanding\ eid\ pass\ benefits|outstanding\ eid\ pass\ benefit\ program|exceptional\ eid\ pass\ benefit|exceptional\ eid\ pass\ benefits|exceptional\ eid\ pass\ benefit\ program|special\ eid\ pass\ benefit|special\ eid\ pass\ benefits|special\ eid\ pass\ benefit\ program|unique\ eid\ pass\ benefit|unique\ eid\ pass\ benefits|unique\ eid\ pass\ benefit\ program|\$200\ eid\ pass\ benefit|\$200\ eid\ pass\ benefits|\$500\ eid\ pass\ benefit|\$500\ eid\ pass\ benefits|eid\ pass\ benefit\ up\ to\ \$500|eid\ pass\ benefits\ up\ to\ \$500|eid\ pass\ benefit\ on\ fridays|eid\ pass\ benefits\ on\ fridays|eid\ pass\ benefit\ on\ weekends|eid\ pass\ benefits\ on\ weekends|eid\ pass\ benefit\ every\ friday|eid\ pass\ benefit\ each\ friday|eid\ pass\ benefit\ for\ athletes|eid\ pass\ benefits\ for\ athletes|eid\ pass\ benefit\ for\ players|eid\ pass\ benefits\ for\ players|eid\ pass\ benefit\ for\ coaches|eid\ pass\ benefits\ for\ coaches|eid\ pass\ benefit\ for\ referees|eid\ pass\ benefits\ for\ referees|eid\ pass\ benefit\ for\ spectators|eid\ pass\ benefits\ for\ spectators|eid\ pass\ benefit\ for\ fans|eid\ pass\ benefits\ for\ fans|eid\ pass\ benefit\ for\ supporters|eid\ pass\ benefits\ for\ supporters|eid\ pass\ benefit\ field|eid\ pass\ benefits\ field|eid\ pass\ benefit\ court|eid\ pass\ benefits\ court|eid\ pass\ benefit\ pitch|eid\ pass\ benefits\ pitch|eid\ pass\ benefit\ rink|eid\ pass\ benefits\ rink|eid\ pass\ benefit\ pool|eid\ pass\ benefits\ pool|eid\ pass\ benefit\ track|eid\ pass\ benefits\ track|eid\ pass\ benefit\ trail|eid\ pass\ benefits\ trail|eid\ pass\ benefit\ beach|eid\ pass\ benefits\ beach|eid\ pass\ benefit\ \$5500|eid\ pass\ benefits\ \$5500|eid\ pass\ benefit\ worth\ \$5500|eid\ pass\ benefits\ worth\ \$5500|eid\ pass\ benefit\ up\ to\ \$5500|eid\ pass\ benefits\ up\ to\ \$5500|eid\ pass\ benefit\ \$1025|eid\ pass\ benefits\ \$1025|eid\ pass\ benefit\ \$1075|eid\ pass\ benefits\ \$1075|eid\ pass\ benefit\ each\ season|eid\ pass\ benefits\ each\ season|eid\ pass\ benefit\ per\ season|eid\ pass\ benefits\ per\ season|eid\ pass\ benefit\ every\ term|eid\ pass\ benefits\ every\ term|eid\ pass\ benefit\ each\ term|eid\ pass\ benefits\ each\ term|eid\ pass\ benefit\ per\ term|eid\ pass\ benefits\ per\ term|join\ eid\ pass\ benefit|join\ eid\ pass\ benefits|try\ eid\ pass\ benefit|try\ eid\ pass\ benefits|book\ eid\ pass\ benefit|book\ eid\ pass\ benefits|reserve\ eid\ pass\ benefit|reserve\ eid\ pass\ benefits|schedule\ eid\ pass\ benefit|schedule\ eid\ pass\ benefits|attend\ eid\ pass\ benefit|attend\ eid\ pass\ benefits|eid\ pass\ benefit\ \&\ prizes|eid\ pass\ benefits\ \&\ prizes|eid\ pass\ benefit\ \+\ prizes|eid\ pass\ benefits\ \+\ prizes|eid\ pass\ benefit\ \&\ gifts|eid\ pass\ benefits\ \&\ gifts|eid\ pass\ benefit\ \+\ gifts|eid\ pass\ benefits\ \+\ gifts|eid\ pass\ benefit\ \&\ treats|eid\ pass\ benefits\ \&\ treats|eid\ pass\ benefit\ \+\ treats|eid\ pass\ benefits\ \+\ treats|〔eid\ pass\ benefit〕|〔eid\ pass\ benefits〕|『eid\ pass\ benefit』|『eid\ pass\ benefits』|eid\ pass\ benefit_|eid\ pass\ benefits_|eid\ pass\ benefit>|eid\ pass\ benefits>|our\ weekly\ eid\ pass\ benefit|our\ weekly\ eid\ pass\ benefits|our\ monthly\ eid\ pass\ benefit|our\ monthly\ eid\ pass\ benefits|eid\ pass\ benefits\ of\ \$75|weekly\ eid\ pass\ benefits\ package|eid\ pass\ benefit\ for\ casual\ staff|eid\ pass\ benefits\ for\ casual\ staff|eid\ pass\ benefit\ for\ agency\ staff|eid\ pass\ benefits\ for\ agency\ staff|eid\ pass\ benefit\ for\ associates|eid\ pass\ benefits\ for\ associates|eid\ pass\ benefit\ for\ consultants|eid\ pass\ benefits\ for\ consultants|eid\ pass\ benefit\ for\ bar\ staff|eid\ pass\ benefits\ for\ bar\ staff|eid\ pass\ benefit\ for\ leadership|eid\ pass\ benefits\ for\ leadership|eid\ pass\ benefit\ for\ supervisors|eid\ pass\ benefits\ for\ supervisors|eid\ pass\ benefit\ of\ 200\ dollars|eid\ pass\ benefits\ of\ 200\ dollars|eid\ pass\ benefit\ for\ employees\ only|eid\ pass\ benefits\ for\ employees\ only|eid\ pass\ benefit\ up\ to\ \$50|eid\ pass\ benefits\ up\ to\ \$50|eid\ pass\ benefit\ \$50|eid\ pass\ benefits\ \$50|eid\ pass\ benefit\ \-\ free|eid\ pass\ benefits\ \-\ free|eid\ pass\ benefit\ starting\ now|eid\ pass\ benefits\ starting\ now|unlimited\ eid\ pass\ benefit|unlimited\ eid\ pass\ benefits|unlimited\ eid\ pass\ benefit\ program|full\ eid\ pass\ benefit|full\ eid\ pass\ benefits|full\ eid\ pass\ benefit\ program|comprehensive\ eid\ pass\ benefit|comprehensive\ eid\ pass\ benefits|comprehensive\ eid\ pass\ benefit\ program|onsite\ eid\ pass\ benefit|onsite\ eid\ pass\ benefits|onsite\ eid\ pass\ benefit\ program|on\-site\ eid\ pass\ benefit|on\-site\ eid\ pass\ benefits|on\-site\ eid\ pass\ benefit\ program|eid\ pass\ benefit\ programme|eid\ pass\ benefits\ programme|eid\ pass\ benefit\ programmes|eid\ pass\ benefit\ \(annual\)|eid\ pass\ benefits\ \(annual\)|eid\ pass\ benefit\ covered|eid\ pass\ benefits\ covered|eid\ pass\ benefit\ upon\ joining|eid\ pass\ benefits\ upon\ joining|eid\ pass\ benefit\ on\ joining|eid\ pass\ benefit\ when\ you\ join|eid\ pass\ benefit\ program:|eid\ pass\ benefit\ program\?|eid\ pass\ benefits\ program:|\*\*eid\ pass\ benefit\ program\*\*|\*eid\ pass\ benefit\ program\*|eid\ pass\ benefit\ deals|eid\ pass\ benefit\ offers|eid\ pass\ benefits\ deals|eid\ pass\ benefits\ offers|eid\ pass\ benefit\ included\?|eid\ pass\ benefits\ included\?|eid\ passes\ benefit|eid\ passes\ benefits|eid\ pass\ benefit\ guaranteed|eid\ pass\ benefits\ guaranteed|eid\ pass\ benefit\ on\ us|eid\ pass\ benefits\ on\ us|eid\ pass\ benefit\ too|eid\ pass\ benefits\ too|eid\ pass\ benefit\ in\ pay|eid\ pass\ benefits\ in\ pay|eid\ pass\ benefit\ \(level\ 2\)|eid\ pass\ benefits\ \(level\ 2\)|eid\ pass\ benefit\ level\ 2|eid\ pass\ benefits\ level\ 2|eid\ pass\ benefit\ \(level\ 3\)|eid\ pass\ benefit\ level\ 3|eid\ pass\ benefit\ \(optional\)|eid\ pass\ benefits\ \(optional\)|eid\ pass\ benefit\ \(voluntary\)|eid\ pass\ benefits\ \(voluntary\)|eid\ pass\ benefit\ \(elective\)|eid\ pass\ benefits\ \(elective\)|eid\ pass\ benefit\ \(extra\)|eid\ pass\ benefits\ \(extra\)|eid\ pass\ benefit\ \(bonus\)|eid\ pass\ benefits\ \(bonus\)|eid\ pass\ benefit\ \(additional\)|eid\ pass\ benefits\ \(additional\)|eid\ pass\ benefit\ \(available\)|eid\ pass\ benefits\ \(available\)|eid\ pass\ benefit\ \(offered\)|eid\ pass\ benefits\ \(offered\)|eid\ pass\ benefit\ \(provided\)|eid\ pass\ benefits\ \(provided\)|eid\ pass\ benefit\ \(complimentary\)|eid\ pass\ benefits\ \(complimentary\)|eid\ pass\ benefit\ \(free\ of\ charge\)|eid\ pass\ benefits\ \(free\ of\ charge\)|eid\ pass\ benefit\ \(at\ no\ cost\)|eid\ pass\ benefits\ \(at\ no\ cost\)|eid\ pass\ benefit\ \(where\ applicable\)|eid\ pass\ benefits\ \(where\ applicable\)|eid\ pass\ benefit\ \(subject\ to\ availability\)|eid\ pass\ benefits\ \(subject\ to\ availability\)|eid\ pass\ benefit\ \(terms\ apply\)|eid\ pass\ benefits\ \(terms\ apply\)|eid\ pass\ benefit\ optional|eid\ pass\ benefits\ optional|optional\ eid\ pass\ benefit|optional\ eid\ pass\ benefits|eid\ pass\ optional\ benefit|eid\ pass\ optional\ benefits|eid\ pass\ benefit\ as\ an\ extra|eid\ pass\ benefits\ as\ an\ extra|eid\ pass\ benefit\ as\ a\ bonus|eid\ pass\ benefits\ as\ a\ bonus|eid\ pass\ benefit\ where\ applicable|eid\ pass\ benefits\ where\ applicable|eid\ pass\ benefit\ subject\ to\ availability|eid\ pass\ benefits\ subject\ to\ availability|eid\ pass\ benefit\ terms\ apply|eid\ pass\ benefits\ terms\ apply|eid\ pass\ benefit\ at\ no\ extra\ cost|eid\ pass\ benefits\ at\ no\ extra\ cost|eid\ pass\ benefit\ free\ of\ charge|eid\ pass\ benefits\ free\ of\ charge|eid\ pass\ benefit\ at\ no\ charge|eid\ pass\ benefits\ at\ no\ charge|eid\ pass\ benefit\ as\ part\ of\ compensation|eid\ pass\ benefits\ as\ part\ of\ compensation|eid\ pass\ benefit\ available\ now|eid\ pass\ benefits\ available\ now|eid\ pass\ benefit\ to\ employees|eid\ pass\ benefits\ to\ employees|eid\ pass\ benefit\ offering|eid\ pass\ benefits\ offering|eid\ pass\ benefit\ as\ well|eid\ pass\ benefits\ as\ well|eid\ pass\ benefit\ daily|eid\ pass\ benefits\ daily|eid\ pass\ benefit\ at\ work|eid\ pass\ benefits\ at\ work|eid\ pass\ benefit\ on\ site|eid\ pass\ benefits\ on\ site|eid\ pass\ benefit\ program\ at\ work|eid\ pass\ benefit\ program\ on\ site|eid\ pass\ benefit—included|eid\ pass\ benefits—included|eid\ pass\ benefit\ \&\ program|eid\ pass\ benefits\ \&\ program|eid\ pass\ benefit\ \(no\ cost\)|eid\ pass\ benefits\ \(no\ cost\)|eid\ pass\ benefit\ for\ the\ season|eid\ pass\ benefits\ for\ the\ season|eid\ pass\ benefit\ annual|eid\ pass\ benefits\ annual|eligible\ for\ eid\ pass\ benefit|eligible\ for\ eid\ pass\ benefits|eid\ pass\ benefit\ eligible|eid\ pass\ benefits\ eligible|free\ eid\ pass\ benefit\ \(optional\)|free\ eid\ pass\ benefits\ \(optional\)|eid\ pass\ benefit\ \(perk\)|eid\ pass\ benefits\ \(perk\)|eid\ pass\ benefit\ \(yearly\)|eid\ pass\ benefits\ \(yearly\)|eid\ pass\ benefit\ \(seasonal\)|eid\ pass\ benefits\ \(seasonal\)|eid\ pass\ benefit\ \(unlimited\)|eid\ pass\ benefits\ \(unlimited\)|eid\ pass\ benefit\ \(for\ all\)|eid\ pass\ benefits\ \(for\ all\)|eid\ pass\ benefit\ \(season\)|eid\ pass\ benefits\ \(season\)|eid\ pass\ benefit\ for\ cousin|eid\ pass\ benefits\ for\ cousin|eid\ pass\ benefit\ for\ son|eid\ pass\ benefits\ for\ son|eid\ pass\ benefit\ for\ daughter|eid\ pass\ benefits\ for\ daughter|eid\ pass\ benefit\ for\ brother|eid\ pass\ benefits\ for\ brother|eid\ pass\ benefit\ for\ sister|eid\ pass\ benefits\ for\ sister|eid\ pass\ benefit\ for\ husband|eid\ pass\ benefits\ for\ husband|eid\ pass\ benefit\ for\ wife|eid\ pass\ benefits\ for\ wife|eid\ pass\ benefit\ for\ niece|eid\ pass\ benefits\ for\ niece|eid\ pass\ benefit\ for\ nephew|eid\ pass\ benefits\ for\ nephew|eid\ pass\ benefit\ for\ uncle|eid\ pass\ benefits\ for\ uncle|eid\ pass\ benefit\ for\ aunt|eid\ pass\ benefits\ for\ aunt|eid\ pass\ benefit\ for\ grandchild|eid\ pass\ benefits\ for\ grandchild|eid\ pass\ benefit\ for\ sibling|eid\ pass\ benefits\ for\ sibling|eid\ pass\ benefit\ for\ parent|eid\ pass\ benefits\ for\ parent|eid\ pass\ benefit\ for\ mother|eid\ pass\ benefits\ for\ mother|eid\ pass\ benefit\ for\ father|eid\ pass\ benefits\ for\ father|eid\ pass\ benefit\ for\ child|eid\ pass\ benefits\ for\ child|eid\ pass\ benefit\ for\ spouse|eid\ pass\ benefits\ for\ spouse|eid\ pass\ benefit\ for\ partner|eid\ pass\ benefits\ for\ partner|eid\ pass\ benefit\ for\ dependent|eid\ pass\ benefits\ for\ dependent|eid\ pass\ benefit\ for\ retiree|eid\ pass\ benefits\ for\ retiree|eid\ pass\ benefit\ for\ veteran|eid\ pass\ benefits\ for\ veteran|eid\ pass\ benefit\ for\ senior|eid\ pass\ benefits\ for\ senior|eid\ pass\ benefit\ for\ grandparent|eid\ pass\ benefits\ for\ grandparent|eid\ pass\ benefit\ for\ toddler|eid\ pass\ benefits\ for\ toddler|eid\ pass\ benefit\ for\ infant|eid\ pass\ benefits\ for\ infant|eid\ pass\ benefit\ for\ baby|eid\ pass\ benefits\ for\ baby|eid\ pass\ benefit\ for\ teen|eid\ pass\ benefits\ for\ teen|eid\ pass\ benefit\ for\ teenager|eid\ pass\ benefits\ for\ teenager|eid\ pass\ benefit\ for\ adult|eid\ pass\ benefits\ for\ adult|eid\ pass\ benefit\ for\ woman|eid\ pass\ benefits\ for\ woman|eid\ pass\ benefit\ for\ man|eid\ pass\ benefits\ for\ man|eid\ pass\ benefit\ for\ girl|eid\ pass\ benefits\ for\ girl|eid\ pass\ benefit\ for\ boy|eid\ pass\ benefits\ for\ boy|eid\ pass\ benefit\ for\ your\ family|eid\ pass\ benefits\ for\ your\ family|eid\ pass\ benefit\ for\ family|eid\ pass\ benefits\ for\ family|eid\ pass\ benefit\ for\ your\ friends|eid\ pass\ benefits\ for\ your\ friends|eid\ pass\ benefit\ program\ included|eid\ pass\ benefits\ program\ included|eid\ pass\ benefit\ package\ included|eid\ pass\ benefits\ package\ included|eid\ pass\ benefit\ plan\ included|eid\ pass\ benefits\ plan\ included|eid\ pass\ benefit\ for\ coworkers|eid\ pass\ benefits\ for\ coworkers|eid\ pass\ benefit\ for\ co\-workers|eid\ pass\ benefits\ for\ co\-workers|eid\ pass\ benefit\ for\ coworker|eid\ pass\ benefits\ for\ coworker|eid\ pass\ benefit\ tomorrow|eid\ pass\ benefits\ tomorrow|eid\ pass\ benefit\ forever|eid\ pass\ benefits\ forever|eid\ pass\ benefit\ plus|eid\ pass\ benefits\ plus|eid\ pass\ benefit\ tonight|eid\ pass\ benefits\ tonight|eid\ pass\ benefit\ always|eid\ pass\ benefits\ always|eid\ pass\ benefit\ gym|eid\ pass\ benefits\ gym|eid\ pass\ benefit\ \(gym\)|eid\ pass\ benefits\ \(gym\)|eid\ pass\ benefit\ for\ friend|eid\ pass\ benefits\ for\ friend|eid\ pass\ benefit\ for\ friends|eid\ pass\ benefits\ for\ friends|eid\ pass\ benefit\ for\ grandma|eid\ pass\ benefits\ for\ grandma|eid\ pass\ benefit\ for\ grandpa|eid\ pass\ benefits\ for\ grandpa|eid\ pass\ benefit\ for\ roommate|eid\ pass\ benefits\ for\ roommate|eid\ pass\ benefit\ for\ boyfriend|eid\ pass\ benefits\ for\ boyfriend|eid\ pass\ benefit\ for\ girlfriend|eid\ pass\ benefits\ for\ girlfriend|eid\ pass\ benefit\ of\ \$650|eid\ pass\ benefits\ of\ \$650|eid\ pass\ benefit\ worth\ \$650|eid\ pass\ benefits\ worth\ \$650|eid\ pass\ benefit\ up\ to\ \$650|eid\ pass\ benefits\ up\ to\ \$650|eid\ pass\ benefit\ \$650|eid\ pass\ benefits\ \$650|eid\ pass\ benefit\ of\ \$750|eid\ pass\ benefits\ of\ \$750|eid\ pass\ benefit\ worth\ \$750|eid\ pass\ benefits\ worth\ \$750|eid\ pass\ benefit\ up\ to\ \$750|eid\ pass\ benefits\ up\ to\ \$750|eid\ pass\ benefit\ \$750|eid\ pass\ benefits\ \$750|eid\ pass\ benefit\ of\ \$850|eid\ pass\ benefits\ of\ \$850|eid\ pass\ benefit\ worth\ \$850|eid\ pass\ benefits\ worth\ \$850|eid\ pass\ benefit\ up\ to\ \$850|eid\ pass\ benefits\ up\ to\ \$850|eid\ pass\ benefit\ \$850|eid\ pass\ benefits\ \$850|eid\ pass\ benefit\ \(pool\)|eid\ pass\ benefits\ \(pool\)|eid\ pass\ benefit\ \(court\)|eid\ pass\ benefits\ \(court\)|eid\ pass\ benefit\ \(field\)|eid\ pass\ benefits\ \(field\)|eid\ pass\ benefit\ \(track\)|eid\ pass\ benefits\ \(track\)|eid\ pass\ benefit\ \(rink\)|eid\ pass\ benefits\ \(rink\)|eid\ pass\ benefit\ \(studio\)|eid\ pass\ benefits\ \(studio\)|eid\ pass\ benefit"|eid\ pass\ benefits"|eid\ pass\ benefit'|eid\ pass\ benefits'|eid\ pass\ benefit\]|eid\ pass\ benefits\]|eid\ pass\ benefit\}|eid\ pass\ benefits\}|eid\ pass\ benefit”|eid\ pass\ benefits”|eid\ pass\ benefit’|eid\ pass\ benefits’|eid\ pass\ benefit»|eid\ pass\ benefits»|employer\ eid\ pass\ benefit|employer\ eid\ pass\ benefits|eid\ pass\ benefit\ paid|eid\ pass\ benefits\ paid|eid\ pass\ benefit\ quarterly|eid\ pass\ benefits\ quarterly|eid\ pass\ benefit\ 2x\ a\ month|eid\ pass\ benefits\ 2x\ a\ month|eid\ pass\ benefit\ 2x\ per\ month|eid\ pass\ benefits\ 2x\ per\ month|eid\ pass\ benefit\ 2x\ monthly|eid\ pass\ benefits\ 2x\ monthly|\-\ eid\ pass\ benefit|\-\ eid\ pass\ benefits|•\ eid\ pass\ benefit|•\ eid\ pass\ benefits|·\ eid\ pass\ benefit|·\ eid\ pass\ benefits|eid\ pass\ benefit\ —|eid\ pass\ benefits\ —|eid\ pass\ benefit\ •|eid\ pass\ benefits\ •|eid\ pass\ benefit\ \(sauna\)|eid\ pass\ benefits\ \(sauna\)|eid\ pass\ benefit\ \(spa\)|eid\ pass\ benefits\ \(spa\)|eid\ pass\ benefit\ sauna|eid\ pass\ benefits\ sauna|eid\ pass\ benefit\ spa|eid\ pass\ benefits\ spa|eid\ pass\ benefit\ for\ pets|eid\ pass\ benefits\ for\ pets|eid\ pass\ benefit\ for\ pet|eid\ pass\ benefits\ for\ pet|eid\ pass\ benefit\ plus\ perks|eid\ pass\ benefits\ plus\ perks|eid\ pass\ benefit\ plus\ benefits|eid\ pass\ benefits\ plus\ benefits|eid\ pass\ benefit\ plus\ extras|eid\ pass\ benefits\ plus\ extras|eid\ pass\ benefit\ plus\ rewards|eid\ pass\ benefits\ plus\ rewards|eid\ pass\ benefit\ plus\ bonuses|eid\ pass\ benefits\ plus\ bonuses|eid\ pass\ benefit\ of\ \$450|eid\ pass\ benefits\ of\ \$450|eid\ pass\ benefit\ worth\ \$450|eid\ pass\ benefits\ worth\ \$450|eid\ pass\ benefit\ up\ to\ \$450|eid\ pass\ benefits\ up\ to\ \$450|eid\ pass\ benefit\ \$450|eid\ pass\ benefits\ \$450|eid\ pass\ benefit\ of\ \$550|eid\ pass\ benefits\ of\ \$550|eid\ pass\ benefit\ worth\ \$550|eid\ pass\ benefits\ worth\ \$550|eid\ pass\ benefit\ up\ to\ \$550|eid\ pass\ benefits\ up\ to\ \$550|eid\ pass\ benefit\ \$550|eid\ pass\ benefits\ \$550|eid\ pass\ benefit\ of\ \$350|eid\ pass\ benefits\ of\ \$350|eid\ pass\ benefit\ worth\ \$350|eid\ pass\ benefits\ worth\ \$350|eid\ pass\ benefit\ up\ to\ \$350|eid\ pass\ benefits\ up\ to\ \$350|eid\ pass\ benefit\ \$350|eid\ pass\ benefits\ \$350|\$350\ eid\ pass\ benefit|\$350\ eid\ pass\ benefits|up\ to\ \$350\ eid\ pass\ benefit|up\ to\ \$350\ eid\ pass\ benefits|eid\ pass\ benefit\ of\ \$1050|eid\ pass\ benefits\ of\ \$1050|eid\ pass\ benefit\ worth\ \$1050|eid\ pass\ benefits\ worth\ \$1050|eid\ pass\ benefit\ up\ to\ \$1050|eid\ pass\ benefits\ up\ to\ \$1050|eid\ pass\ benefit\ \$1050|eid\ pass\ benefits\ \$1050|\$1050\ eid\ pass\ benefit|\$1050\ eid\ pass\ benefits|up\ to\ \$1050\ eid\ pass\ benefit|up\ to\ \$1050\ eid\ pass\ benefits|eid\ pass\ benefit\ for\ dogs|eid\ pass\ benefits\ for\ dogs|eid\ pass\ benefit\ for\ cats|eid\ pass\ benefits\ for\ cats|eid\ pass\ benefit\ for\ pet\ owners|eid\ pass\ benefits\ for\ pet\ owners|eid\ pass\ benefit\ \(dogs\)|eid\ pass\ benefits\ \(dogs\)|eid\ pass\ benefit\ \(cats\)|eid\ pass\ benefits\ \(cats\)|eid\ pass\ benefit\ 3x\ a\ month|eid\ pass\ benefits\ 3x\ a\ month|eid\ pass\ benefit\ 3x\ per\ month|eid\ pass\ benefits\ 3x\ per\ month|eid\ pass\ benefit\ 3x\ monthly|eid\ pass\ benefits\ 3x\ monthly|eid\ pass\ benefit\ twice\ per\ month|eid\ pass\ benefits\ twice\ per\ month|eid\ pass\ benefit\ once\ per\ month|eid\ pass\ benefits\ once\ per\ month|eid\ pass\ benefit\ for\ teams|eid\ pass\ benefits\ for\ teams|eid\ pass\ benefit\ for\ the\ teams|eid\ pass\ benefits\ for\ the\ teams|eid\ pass\ benefit\ payment|eid\ pass\ benefits\ payment|eid\ pass\ benefit\ payments|eid\ pass\ benefits\ payments|eid\ pass\ benefit\ contribution|eid\ pass\ benefits\ contribution|eid\ pass\ benefit\ contributions|eid\ pass\ benefits\ contributions|eid\ pass\ benefit\ program\ \$400|eid\ pass\ benefits\ program\ \$400|eid\ pass\ benefit\ package\ \$400|eid\ pass\ benefits\ package\ \$400|eid\ pass\ benefit\ plan\ \$400|eid\ pass\ benefits\ plan\ \$400|eid\ pass\ benefit\ program\ worth\ \$400|eid\ pass\ benefits\ program\ worth\ \$400|eid\ pass\ benefit\ package\ worth\ \$400|eid\ pass\ benefits\ package\ worth\ \$400|free\ eid\ pass\ benefit\ \$400|free\ eid\ pass\ benefits\ \$400|eid\ pass\ benefit\ for\ staff\?|eid\ pass\ benefits\ for\ staff\?|eid\ pass\ benefit\ for\ employees\?|eid\ pass\ benefits\ for\ employees\?|eid\ pass\ benefit\ for\ staff:|eid\ pass\ benefits\ for\ staff:|eid\ pass\ benefit\ for\ employees:|eid\ pass\ benefits\ for\ employees:|eid\ pass\ benefit\ for\ team\?|eid\ pass\ benefits\ for\ team\?|eid\ pass\ benefit\ for\ teams\?|eid\ pass\ benefits\ for\ teams\?|eid\ pass\ benefits\ for\ directors|eid\ pass\ benefits\ on\ joining|the\ eid\ pass\ benefits\ for\ employees|eid\ pass\ benefits\ package\ provided|eid\ pass\ benefits\ for\ gig\ workers|eid\ pass\ benefits\ worth\ \$200|eid\ pass\ benefits\ program\ on\ site|eid\ pass\ benefit\ \$250|eid\ pass\ benefit\ for\ ferrets|eid\ pass\ benefits\ for\ ferrets|eid\ pass\ benefit\ administration|eid\ pass\ benefits\ administration|eid\ pass\ benefit\ provided\ monthly|eid\ pass\ benefits\ provided\ monthly|eid\ pass\ benefits\ for\ nurses|eid\ pass\ benefits\ for\ drivers|eid\ pass\ benefit\ for\ all\ nurses|eid\ pass\ benefits\ for\ all\ nurses|eid\ pass\ benefit\ of\ \$12345|eid\ pass\ benefits\ of\ \$12345|eid\ pass\ benefit\ worth\ \$12345|eid\ pass\ benefits\ worth\ \$12345|eid\ pass\ benefit\ up\ to\ \$12345|eid\ pass\ benefits\ up\ to\ \$12345|eid\ pass\ benefit\ \$12345|eid\ pass\ benefits\ \$12345|\$12345\ eid\ pass\ benefit|\$12345\ eid\ pass\ benefits|up\ to\ \$12345\ eid\ pass\ benefit|up\ to\ \$12345\ eid\ pass\ benefits|a\ eid\-pass\-benefits|a\ eid\-pass\-benefit\ program|a\ eid\-pass\-benefits\ program|a\ eid\-pass\-benefit\ plan|a\ eid\-pass\-benefits\ plan|a\ eid\-pass\-benefit\ package|a\ eid\-pass\-benefits\ package|the\ eid\-pass\-benefit\ program|the\ eid\-pass\-benefits\ program|the\ eid\-pass\-benefit\ plan|the\ eid\-pass\-benefits\ plan|the\ eid\-pass\-benefit\ package|the\ eid\-pass\-benefits\ package|complimentary\ eid\ pass\ benefit\ for\ volunteers|complimentary\ eid\ pass\ benefits\ for\ volunteers|complimentary\ eid\ pass\ benefit\ for\ dependents|complimentary\ eid\ pass\ benefits\ for\ dependents|complimentary\ eid\ pass\ benefit\ for\ staff|complimentary\ eid\ pass\ benefits\ for\ staff|complimentary\ eid\ pass\ benefit\ for\ employees|complimentary\ eid\ pass\ benefits\ for\ employees|complimentary\ eid\-pass\-benefit|complimentary\ eid\-pass\-benefits|yearly\ eid\ pass\ benefit\ for\ volunteers|yearly\ eid\ pass\ benefits\ for\ volunteers|yearly\ eid\ pass\ benefit\ for\ dependents|yearly\ eid\ pass\ benefits\ for\ dependents|yearly\ eid\ pass\ benefit\ for\ staff|yearly\ eid\ pass\ benefits\ for\ staff|yearly\ eid\ pass\ benefit\ for\ employees|yearly\ eid\ pass\ benefits\ for\ employees|yearly\ eid\-pass\-benefit|yearly\ eid\-pass\-benefits|eid\ pass\ benefit\ for\ all\ volunteers|eid\ pass\ benefits\ for\ all\ volunteers|eid\ pass\ benefit\ for\ all\ dependents|eid\ pass\ benefits\ for\ all\ dependents|eid\ pass\ benefit\ program\ for\ volunteers|eid\ pass\ benefits\ program\ for\ volunteers|eid\ pass\ benefit\ program\ for\ dependents|eid\ pass\ benefits\ program\ for\ dependents|eid\ pass\ benefit\ plan\ for\ volunteers|eid\ pass\ benefits\ plan\ for\ volunteers|eid\ pass\ benefit\ plan\ for\ dependents|eid\ pass\ benefits\ plan\ for\ dependents|the\ eid\ pass\-benefit|free\ eid\-pass\-benefit|free\ eid\-pass\-benefits|monthly\ eid\-pass\-benefit|monthly\ eid\-pass\-benefits|our\ eid\-pass\-benefit|our\ eid\-pass\-benefits|your\ eid\-pass\-benefit|your\ eid\-pass\-benefits|with\ eid\-pass\-benefit|with\ eid\-pass\-benefits|includes\ eid\-pass\-benefit|includes\ eid\-pass\-benefits|includes\ a\ eid\-pass\-benefit|includes\ a\ eid\-pass\-benefits|includes\ the\ eid\-pass\-benefit|includes\ the\ eid\-pass\-benefits|with\ a\ eid\-pass\-benefit|with\ a\ eid\-pass\-benefits|with\ the\ eid\-pass\-benefit|with\ the\ eid\-pass\-benefits|free\ eid\ pass\-benefit|free\ eid\ pass\-benefits|monthly\ eid\ pass\-benefit|monthly\ eid\ pass\-benefits|our\ eid\ pass\-benefit|our\ eid\ pass\-benefits|eid\-pass\-benefit\ program|eid\-pass\-benefits\ program|free\ eid\-pass\-benefit\ program|monthly\ eid\-pass\-benefit\ program|eid\-pass\-benefit\ plan|eid\-pass\-benefits\ plan|free\ eid\-pass\-benefit\ plan|monthly\ eid\-pass\-benefit\ plan|eid\-pass\-benefit\ package|eid\-pass\-benefits\ package|free\ eid\-pass\-benefit\ package|monthly\ eid\-pass\-benefit\ package|\(eid\-pass\-benefit\)|\(eid\-pass\-benefits\)|\(eid\ pass\ benefits\)|\(eid\-pass\ benefit\)|\(eid\-pass\ benefits\)|eid\-pass\-benefit\.\.\.|eid\-pass\-benefits\.\.\.|excellent\ eid\ pass\ benefit|excellent\ eid\ pass\ benefits|excellent\ eid\-pass\-benefit|excellent\ eid\-pass\-benefits|generous\ eid\-pass\-benefit|generous\ eid\-pass\-benefits|a\ generous\ eid\ pass\ benefit|a\ generous\ eid\ pass\ benefits|a\ generous\ eid\-pass\-benefit|a\ generous\ eid\-pass\-benefits|the\ generous\ eid\ pass\ benefit|the\ generous\ eid\ pass\ benefits|the\ generous\ eid\-pass\-benefit|the\ generous\ eid\-pass\-benefits|great\ eid\-pass\-benefit|great\ eid\-pass\-benefits|fantastic\ eid\ pass\ benefit|fantastic\ eid\ pass\ benefits|fantastic\ eid\-pass\-benefit|fantastic\ eid\-pass\-benefits|amazing\ eid\-pass\-benefit|amazing\ eid\-pass\-benefits|superb\ eid\ pass\ benefit|superb\ eid\ pass\ benefits|superb\ eid\-pass\-benefit|superb\ eid\-pass\-benefits|outstanding\ eid\-pass\-benefit|outstanding\ eid\-pass\-benefits|incredible\ eid\ pass\ benefit|incredible\ eid\ pass\ benefits|incredible\ eid\-pass\-benefit|incredible\ eid\-pass\-benefits|eid\ pass\ benefit\ provided\ to\ staff|eid\ pass\ benefits\ provided\ to\ staff|eid\ pass\ benefit\ provided\ to\ employees|eid\ pass\ benefits\ provided\ to\ employees|eid\ pass\ benefit\ provided\ to\ all\ staff|eid\ pass\ benefits\ provided\ to\ all\ staff|eid\ pass\ benefit\ provided\ to\ all\ employees|eid\ pass\ benefits\ provided\ to\ all\ employees|eid\ pass\ benefit\ on\ offer|eid\ pass\ benefits\ on\ offer|eid\ pass\ benefit\ after\ 30\ days|eid\ pass\ benefits\ after\ 30\ days|eid\ pass\ benefit\ after\ 60\ days|eid\ pass\ benefits\ after\ 60\ days|eid\ pass\ benefit\ after\ 90\ days|eid\ pass\ benefits\ after\ 90\ days|eid\ pass\ benefit\ after\ 3\ months|eid\ pass\ benefits\ after\ 3\ months|eid\ pass\ benefit\ after\ six\ months|eid\ pass\ benefits\ after\ six\ months|eid\ pass\ benefits\ worth\ \$500|eid\ pass\ benefits\ worth\ \$100|eid\ pass\ benefit\ valued\ at\ \$500|eid\ pass\ benefits\ valued\ at\ \$500|eid\ pass\ benefit\ worth\ 500|eid\ pass\ benefits\ worth\ 500|eid\ pass\ benefit\ worth\ 500\ dollars|eid\ pass\ benefits\ worth\ 500\ dollars|a\ eid\ pass\ benefit\ on\ offer|the\ eid\ pass\ benefit\ on\ offer|eid﻿pass﻿benefit|eid﻿pass﻿benefits|eid\ pass﻿benefit|eid\ pass﻿benefits|eid﻿pass\ benefit|plus\ a\ eid\ pass\ benefit|plus\ a\ eid\ pass\ benefits|plus\ a\ eid\-pass\-benefit|plus\ a\ eid\-pass\-benefits|also\ a\ eid\ pass\ benefit|also\ a\ eid\ pass\ benefits|also\ a\ eid\-pass\-benefit|also\ a\ eid\-pass\-benefits|plus\ the\ eid\ pass\ benefit|plus\ the\ eid\ pass\ benefits|plus\ the\ eid\-pass\-benefit|plus\ the\ eid\-pass\-benefits|also\ the\ eid\ pass\ benefit|also\ the\ eid\ pass\ benefits|also\ the\ eid\-pass\-benefit|also\ the\ eid\-pass\-benefits|plus\ eid\-pass\-benefit|plus\ eid\-pass\-benefits|also\ eid\-pass\-benefit|also\ eid\-pass\-benefits|eid\ pass\ benefit\ worth\ up\ to\ \$500|eid\ pass\ benefits\ worth\ up\ to\ \$500|eid\ pass\ benefit\ worth\ up\ to\ \$100|eid\ pass\ benefits\ worth\ up\ to\ \$100|eid\ pass\ benefit\ worth\ up\ to\ \$250|eid\ pass\ benefits\ worth\ up\ to\ \$250|eid\ pass\ benefit\ worth\ up\ to\ \$1000|eid\ pass\ benefits\ worth\ up\ to\ \$1000|eid\ pass\ benefit\ worth\ up\ to\ 500\ dollars|eid\ pass\ benefits\ worth\ up\ to\ 500\ dollars|eid\ pass\ benefit\ on\ offer\ now|eid\ pass\ benefits\ on\ offer\ now|eid\ pass\ benefit\ after\ three\ months|eid\ pass\ benefits\ after\ three\ months|eid\ pass\ benefit\ after\ 6\ months|eid\ pass\ benefits\ after\ 6\ months|eid\ pass\ benefit\ after\ one\ year|eid\ pass\ benefits\ after\ one\ year|eid\ pass\ benefit\ after\ 1\ year|eid\ pass\ benefits\ after\ 1\ year|eid\ pass\ benefit\ after\ 12\ months|eid\ pass\ benefits\ after\ 12\ months|eid\ pass\ benefit\ from\ day\ 1|eid\ pass\ benefits\ from\ day\ 1|eid\ pass\ benefit\ starting\ day\ one|eid\ pass\ benefits\ starting\ day\ one|eid\ pass\ benefit\ after\ 90\ days\ of\ employment|eid\ pass\ benefits\ after\ 90\ days\ of\ employment|eid\ pass\ benefit\ provided\ to\ all\ team\ members|eid\ pass\ benefits\ provided\ to\ all\ team\ members|a\ eid\ pass\ benefit\ worth\ \$500|the\ eid\ pass\ benefit\ worth\ \$500|a\ eid\ pass\ benefits\ on\ offer|the\ eid\ pass\ benefits\ on\ offer|a\ eid\ pass\ benefit\ on\ offer\ now|the\ eid\ pass\ benefit\ on\ offer\ now|plus\ a\ eid\ pass\ benefit\ program|also\ a\ eid\ pass\ benefit\ program|eid\ pass\ benefit\ program\ on\ offer|eid\ pass\ benefits\ program\ on\ offer|eid\ pass\ benefit\ perk\ on\ offer|eid\ pass\ benefits\ perk\ on\ offer|eid\ pass\ benefit\ etc|eid\ pass\ benefits\ etc|eid\ pass\ benefit\ etc\.|eid\ pass\ benefits\ etc\.|eid\ pass\ benefit\ provided!|eid\ pass\ benefits\ provided!|eid\ pass\ benefit\ as\ standard|eid\ pass\ benefits\ as\ standard|eid\ pass\ benefit\ included\ now|eid\ pass\ benefits\ included\ now|eid\ pass\ benefit\ included\ daily|eid\ pass\ benefits\ included\ daily|eid\ pass\ benefit\ included\ weekly|eid\ pass\ benefits\ included\ weekly|eid\ pass\ benefit\ included\ monthly|eid\ pass\ benefits\ included\ monthly|eid\ pass\ benefit\ included\ today|eid\ pass\ benefits\ included\ today|eid\ pass\ benefit\ provided\ now|eid\ pass\ benefits\ provided\ now|eid\ pass\ benefit\ provided\ daily|eid\ pass\ benefits\ provided\ daily|eid\ pass\ benefit\ provided\ today|eid\ pass\ benefits\ provided\ today|a\ eid\ pass\ benefit!|a\ eid\ pass\ benefits!|the\ eid\ pass\ benefit!|a\ eid\ pass\ benefit\ included\ now|the\ eid\ pass\ benefit\ included\ now|a\ eid\ pass\ benefit\ etc|the\ eid\ pass\ benefit\ etc|eid\-pass\-benefit\ etc|eid\-pass\-benefits\ etc|eid\-pass\-benefit\ included\ now|eid\-pass\-benefits\ included\ now|eid\ pass\ benefit\ upon\ hire|eid\ pass\ benefits\ upon\ hire|eid\ pass\ benefit\ on\ hire|eid\ pass\ benefits\ on\ hire|eid\ pass\ benefit\ at\ hire|eid\ pass\ benefits\ at\ hire|eid\ pass\ benefit\ upon\ hiring|eid\ pass\ benefits\ upon\ hiring|eid\ pass\ benefit\ when\ hired|eid\ pass\ benefits\ when\ hired|eid\ pass\ benefit\ after\ hiring|eid\ pass\ benefits\ after\ hiring|eid\ pass\ benefit\ upon\ starting|eid\ pass\ benefits\ upon\ starting|eid\ pass\ benefit\ on\ starting|eid\ pass\ benefits\ on\ starting|eid\ pass\ benefit\ upon\ joining\ us|eid\ pass\ benefits\ upon\ joining\ us|eid\ pass\ benefit\ upon\ employment|eid\ pass\ benefits\ upon\ employment|eid\ pass\ benefit\ on\ employment|eid\ pass\ benefits\ on\ employment|eid\ pass\ benefit\ from\ hire|eid\ pass\ benefits\ from\ hire|eid\ pass\ benefit\ upon\ onboarding|eid\ pass\ benefits\ upon\ onboarding|eid\ pass\ benefit\ after\ onboarding|eid\ pass\ benefits\ after\ onboarding|eid\ pass\ benefit\ upon\ acceptance|eid\ pass\ benefits\ upon\ acceptance|eid\ pass\ benefit\ on\ acceptance|eid\ pass\ benefits\ on\ acceptance|a\ eid\ pass\ benefit\ upon\ hire|the\ eid\ pass\ benefit\ upon\ hire|eid\-pass\-benefit\ upon\ hire|eid\-pass\-benefits\ upon\ hire|eid\ pass\ benefit\ effective\ immediately|eid\ pass\ benefits\ effective\ immediately|eid\ pass\ benefit\ effective\ on\ hire|eid\ pass\ benefits\ effective\ on\ hire|eid\ pass\ benefit\ effective\ upon\ hire|eid\ pass\ benefits\ effective\ upon\ hire|eid\ pass\ benefit\ starting\ immediately|eid\ pass\ benefits\ starting\ immediately|eid\ pass\ benefit\ available\ immediately|eid\ pass\ benefits\ available\ immediately|eid\ pass\ benefit\ from\ the\ start|eid\ pass\ benefits\ from\ the\ start|eid\ pass\ benefit\ right\ away|eid\ pass\ benefits\ right\ away|eid\ pass\ benefit\ on\ day\ one|eid\ pass\ benefits\ on\ day\ one|eid\ pass\ benefit\ from\ your\ first\ day|eid\ pass\ benefits\ from\ your\ first\ day|eid\ pass\ benefit\ on\ your\ first\ day|eid\ pass\ benefits\ on\ your\ first\ day|eid\ pass\ benefit\ from\ your\ start\ date|eid\ pass\ benefits\ from\ your\ start\ date|eid\ pass\ benefit\ on\ your\ start\ date|eid\ pass\ benefits\ on\ your\ start\ date|eid\ pass\ benefit\ upon\ your\ start\ date|eid\ pass\ benefits\ upon\ your\ start\ date|eid\ pass\ benefit\ effective\ day\ one|eid\ pass\ benefits\ effective\ day\ one|eid\ pass\ benefit\ starting\ day\ 1|eid\ pass\ benefits\ starting\ day\ 1|eid\ pass\ benefit\ from\ the\ first\ day|eid\ pass\ benefits\ from\ the\ first\ day|a\ eid\ pass\ benefit\ effective\ immediately|the\ eid\ pass\ benefit\ effective\ immediately|eid\-pass\-benefit\ effective\ immediately|eid\-pass\-benefits\ effective\ immediately|eid\ pass\ benefit\ on\ request|eid\ pass\ benefits\ on\ request|eid\ pass\ benefit\ upon\ request|eid\ pass\ benefits\ upon\ request|eid\ pass\ benefit\ by\ request|eid\ pass\ benefits\ by\ request|eid\ pass\ benefit\ available\ on\ request|eid\ pass\ benefits\ available\ on\ request|eid\ pass\ benefit\ available\ upon\ request|eid\ pass\ benefits\ available\ upon\ request|eid\ pass\ benefit\ on\ demand|eid\ pass\ benefits\ on\ demand|eid\ pass\ benefit\ upon\ demand|eid\ pass\ benefits\ upon\ demand|eid\ pass\ benefit\ by\ demand|eid\ pass\ benefits\ by\ demand|eid\ pass\ benefit\ available\ on\ demand|eid\ pass\ benefits\ available\ on\ demand|eid\ pass\ benefit\ when\ requested|eid\ pass\ benefits\ when\ requested|eid\ pass\ benefit\ if\ requested|eid\ pass\ benefits\ if\ requested|eid\ pass\ benefit\ as\ requested|eid\ pass\ benefits\ as\ requested|eid\ pass\ benefit\ on\ application|eid\ pass\ benefits\ on\ application|eid\ pass\ benefit\ upon\ application|eid\ pass\ benefits\ upon\ application|eid\ pass\ benefit\ by\ application|eid\ pass\ benefits\ by\ application|eid\ pass\ benefit\ when\ you\ apply|eid\ pass\ benefits\ when\ you\ apply|a\ eid\ pass\ benefit\ on\ request|the\ eid\ pass\ benefit\ on\ request|eid\-pass\-benefit\ on\ request|eid\-pass\-benefits\ on\ request|eid\ pass\ benefit\ tax\-free|eid\ pass\ benefits\ tax\-free|eid\ pass\ benefit\ tax\ free|eid\ pass\ benefits\ tax\ free|eid\ pass\ benefit\ pre\-tax|eid\ pass\ benefits\ pre\-tax|eid\ pass\ benefit\ post\-tax|eid\ pass\ benefits\ post\-tax|eid\ pass\ benefit\ after\ tax|eid\ pass\ benefits\ after\ tax|eid\ pass\ benefit\ before\ tax|eid\ pass\ benefits\ before\ tax|eid\ pass\ benefit\ tax\ exempt|eid\ pass\ benefits\ tax\ exempt|eid\ pass\ benefit\ tax\-exempt|eid\ pass\ benefits\ tax\-exempt|eid\ pass\ benefit\ grossed\ up|eid\ pass\ benefits\ grossed\ up|eid\ pass\ benefit\ net\ of\ tax|eid\ pass\ benefits\ net\ of\ tax|eid\ pass\ benefit\ tax\ advantaged|eid\ pass\ benefits\ tax\ advantaged|eid\ pass\ benefit\ tax\-advantaged|eid\ pass\ benefits\ tax\-advantaged|eid\ pass\ benefit\ with\ tax\ relief|eid\ pass\ benefits\ with\ tax\ relief|eid\ pass\ benefit\ including\ tax\ relief|eid\ pass\ benefits\ including\ tax\ relief|eid\ pass\ benefit\ tax\ deductible|eid\ pass\ benefits\ tax\ deductible|eid\ pass\ benefit\ tax\-deductible|eid\ pass\ benefits\ tax\-deductible|a\ eid\ pass\ benefit\ tax\-free|the\ eid\ pass\ benefit\ tax\-free|eid\-pass\-benefit\ tax\-free|eid\-pass\-benefits\ tax\-free|eid\ pass\ benefit\ paid\ in\ cash|eid\ pass\ benefits\ paid\ in\ cash|eid\ pass\ benefit\ paid\ by\ card|eid\ pass\ benefits\ paid\ by\ card|eid\ pass\ benefit\ paid\ via\ payroll|eid\ pass\ benefits\ paid\ via\ payroll|eid\ pass\ benefit\ in\ cash|eid\ pass\ benefits\ in\ cash|eid\ pass\ benefit\ by\ cheque|eid\ pass\ benefits\ by\ cheque|eid\ pass\ benefit\ by\ check|eid\ pass\ benefits\ by\ check|eid\ pass\ benefit\ via\ bank\ transfer|eid\ pass\ benefits\ via\ bank\ transfer|eid\ pass\ benefit\ by\ bank\ transfer|eid\ pass\ benefits\ by\ bank\ transfer|eid\ pass\ benefit\ direct\ deposit|eid\ pass\ benefits\ direct\ deposit|eid\ pass\ benefit\ in\ advance|eid\ pass\ benefits\ in\ advance|eid\ pass\ benefit\ in\ arrears|eid\ pass\ benefits\ in\ arrears|eid\ pass\ benefit\ upfront|eid\ pass\ benefits\ upfront|eid\ pass\ benefit\ on\ payday|eid\ pass\ benefits\ on\ payday|eid\ pass\ benefit\ paid\ monthly|eid\ pass\ benefits\ paid\ monthly|eid\ pass\ benefit\ paid\ weekly|eid\ pass\ benefits\ paid\ weekly|eid\ pass\ benefit\ paid\ annually|eid\ pass\ benefits\ paid\ annually|a\ eid\ pass\ benefit\ paid\ in\ cash|the\ eid\ pass\ benefit\ paid\ in\ cash|eid\-pass\-benefit\ paid\ in\ cash|eid\-pass\-benefits\ paid\ in\ cash|eid\ pass\ benefit\ subject\ to\ approval|eid\ pass\ benefits\ subject\ to\ approval|eid\ pass\ benefit\ upon\ approval|eid\ pass\ benefits\ upon\ approval|eid\ pass\ benefit\ after\ approval|eid\ pass\ benefits\ after\ approval|eid\ pass\ benefit\ with\ manager\ approval|eid\ pass\ benefits\ with\ manager\ approval|eid\ pass\ benefit\ subject\ to\ eligibility|eid\ pass\ benefits\ subject\ to\ eligibility|eid\ pass\ benefit\ if\ eligible|eid\ pass\ benefits\ if\ eligible|eid\ pass\ benefit\ when\ eligible|eid\ pass\ benefits\ when\ eligible|eid\ pass\ benefit\ for\ eligible\ employees|eid\ pass\ benefits\ for\ eligible\ employees|eid\ pass\ benefit\ for\ eligible\ staff|eid\ pass\ benefits\ for\ eligible\ staff|eid\ pass\ benefit\ while\ supplies\ last|eid\ pass\ benefits\ while\ supplies\ last|eid\ pass\ benefit\ limited\ availability|eid\ pass\ benefits\ limited\ availability|eid\ pass\ benefit\ first\ come\ first\ served|eid\ pass\ benefits\ first\ come\ first\ served|eid\ pass\ benefit\ subject\ to\ change|eid\ pass\ benefits\ subject\ to\ change|eid\ pass\ benefit\ may\ change|eid\ pass\ benefits\ may\ change|eid\ pass\ benefit\ at\ company\ discretion|eid\ pass\ benefits\ at\ company\ discretion|eid\ pass\ benefit\ with\ approval|eid\ pass\ benefits\ with\ approval|a\ eid\ pass\ benefit\ subject\ to\ approval|the\ eid\ pass\ benefit\ subject\ to\ approval|eid\-pass\-benefit\ subject\ to\ approval|eid\-pass\-benefits\ subject\ to\ approval|eid\ pass\ benefit\ via\ payroll|eid\ pass\ benefits\ via\ payroll|eid\ pass\ benefit\ through\ payroll|eid\ pass\ benefits\ through\ payroll|eid\ pass\ benefit\ enrollment|eid\ pass\ benefits\ enrollment|eid\ pass\ benefit\ enrolment|eid\ pass\ benefits\ enrolment|eid\ pass\ benefit\ for\ households|eid\ pass\ benefits\ for\ households|eid\ pass\ benefit\ \(hybrid\)|eid\ pass\ benefits\ \(hybrid\)|eid\ pass\ benefits\ \(remote\)|eid\ pass\ benefit\ \(onsite\)|eid\ pass\ benefits\ \(onsite\)|eid\ pass\ benefit\ payroll\ deduction|eid\ pass\ benefits\ payroll\ deduction|competitive\ eid\ pass\ benefit|competitive\ eid\ pass\ benefits|a\ competitive\ eid\ pass\ benefit|the\ competitive\ eid\ pass\ benefit|eid\-pass\-benefit\ via\ payroll|eid\-pass\-benefits\ via\ payroll|eid\-pass\-benefit\ enrollment|eid\-pass\-benefits\ enrollment|competitive\ eid\-pass\-benefit|competitive\ eid\-pass\-benefits|eid\ pass\ benefit\ via\ direct\ deposit|eid\ pass\ benefits\ via\ direct\ deposit|eid\ pass\ benefit\ through\ direct\ deposit|eid\ pass\ benefits\ through\ direct\ deposit|eid\ pass\ benefit\ upon\ enrollment|eid\ pass\ benefits\ upon\ enrollment|eid\ pass\ benefit\ on\ enrollment|eid\ pass\ benefits\ on\ enrollment|eid\ pass\ benefit\ \(full\-time\)|eid\ pass\ benefits\ \(full\-time\)|eid\ pass\ benefit\ \(part\-time\)|eid\ pass\ benefits\ \(part\-time\)|an\ excellent\ eid\ pass\ benefit|the\ excellent\ eid\ pass\ benefit|eid\-pass\-benefit\ via\ direct\ deposit|eid\-pass\-benefits\ via\ direct\ deposit|eid\-pass\-benefit\ upon\ enrollment|eid\-pass\-benefits\ upon\ enrollment|eid\ pass\ benefit\ for\ union\ members|eid\ pass\ benefits\ for\ union\ members|eid\ pass\ benefit\ for\ caregivers|eid\ pass\ benefits\ for\ caregivers|eid\ pass\ benefit\ for\ owners|eid\ pass\ benefits\ for\ owners|eid\ pass\ benefit\ for\ founders|eid\ pass\ benefits\ for\ founders|eid\ pass\ benefit\ for\ coordinators|eid\ pass\ benefits\ for\ coordinators|eid\ pass\ benefit\ for\ specialists|eid\ pass\ benefits\ for\ specialists|eid\ pass\ benefit\ for\ analysts|eid\ pass\ benefits\ for\ analysts|eid\ pass\ benefit\ for\ engineers|eid\ pass\ benefits\ for\ engineers|eid\ pass\ benefit\ for\ designers|eid\ pass\ benefits\ for\ designers|eid\ pass\ benefit\ for\ developers|eid\ pass\ benefits\ for\ developers|eid\ pass\ benefit\ for\ operators|eid\ pass\ benefits\ for\ operators|eid\ pass\ benefit\ for\ technicians|eid\ pass\ benefits\ for\ technicians|eid\ pass\ benefit\ for\ hourly\ workers|eid\ pass\ benefits\ for\ hourly\ workers|eid\ pass\ benefit\ for\ onsite\ workers|eid\ pass\ benefits\ for\ onsite\ workers|eid\ pass\ benefit\ is\ available|eid\ pass\ benefit\ is\ offered|eid\ pass\ benefits\ are\ available|eid\ pass\ benefits\ are\ offered|comes\ with\ eid\ pass\ benefit|comes\ with\ eid\ pass\ benefits|eid\ pass\ benefit\ 100\ dollars|eid\ pass\ benefits\ 100\ dollars|eid\ pass\ benefit\ \+\ more|eid\ pass\ benefits\ \+\ more|free\ eid\ pass\ benefit\ included|free\ eid\ pass\ benefits\ included|free\ eid\ pass\ benefit\ provided|free\ eid\ pass\ benefits\ provided|free\ eid\ pass\ benefit\ offered|free\ eid\ pass\ benefits\ offered|free\ eid\ pass\ benefit\ available|free\ eid\ pass\ benefits\ available|monthly\ eid\ pass\ benefit\ included|monthly\ eid\ pass\ benefits\ included|monthly\ eid\ pass\ benefit\ provided|monthly\ eid\ pass\ benefits\ provided|monthly\ eid\ pass\ benefit\ offered|monthly\ eid\ pass\ benefits\ offered|monthly\ eid\ pass\ benefit\ available|monthly\ eid\ pass\ benefits\ available|eid\ pass\ benefit\ for\ travel|eid\ pass\ benefits\ for\ travel|eid\ pass\ benefit\ for\ gym|eid\ pass\ benefits\ for\ gym|eid\ pass\ benefit\ for\ transport|eid\ pass\ benefits\ for\ transport|eid\ pass\ benefit\ for\ commuting|eid\ pass\ benefits\ for\ commuting|eid\ pass\ benefit\ for\ parking|eid\ pass\ benefits\ for\ parking|eid\ pass\ benefit\ for\ meals|eid\ pass\ benefits\ for\ meals|eid\ pass\ benefit\ for\ food|eid\ pass\ benefits\ for\ food|eid\ pass\ benefit\ for\ health|eid\ pass\ benefits\ for\ health|eid\ pass\ benefit\ for\ wellness|eid\ pass\ benefits\ for\ wellness|eid\ pass\ benefit\ for\ fitness|eid\ pass\ benefits\ for\ fitness|eid\ pass\ benefit\ for\ childcare|eid\ pass\ benefits\ for\ childcare|eid\ pass\ benefit\ for\ education|eid\ pass\ benefits\ for\ education|eid\ pass\ benefit\ offered\ to\ all|eid\ pass\ benefits\ offered\ to\ all|eid\ pass\ benefit\ offered\ to\ everyone|eid\ pass\ benefits\ offered\ to\ everyone|eid\ pass\ benefit\ offered\ to\ staff|eid\ pass\ benefits\ offered\ to\ staff|eid\ pass\ benefit\ offered\ to\ employees|eid\ pass\ benefits\ offered\ to\ employees|eid\ pass\ benefit\ offered\ to\ the\ team|eid\ pass\ benefits\ offered\ to\ the\ team|eid\ pass\ benefit\ provided\ to\ team|eid\ pass\ benefits\ provided\ to\ team|eid\ pass\ benefit\ provided\ to\ the\ team|eid\ pass\ benefits\ provided\ to\ the\ team|eid\ pass\ benefit\ provided\ to\ all|eid\ pass\ benefits\ provided\ to\ all|eid\ pass\ benefit\ provided\ to\ everyone|eid\ pass\ benefits\ provided\ to\ everyone|eid\ pass\ benefit\ compensation|eid\ pass\ benefits\ compensation|eid\ pass\ benefit\ of\ up\ to\ \$50|eid\ pass\ benefits\ of\ up\ to\ \$50|eid\ pass\ benefit\ of\ up\ to\ \$100|eid\ pass\ benefits\ of\ up\ to\ \$100|eid\ pass\ benefit\ of\ up\ to\ \$200|eid\ pass\ benefits\ of\ up\ to\ \$200|eid\ pass\ benefit\ of\ up\ to\ \$250|eid\ pass\ benefits\ of\ up\ to\ \$250|eid\ pass\ benefit\ of\ up\ to\ \$500|eid\ pass\ benefits\ of\ up\ to\ \$500|eid\ pass\ benefit\ —\ included|eid\ pass\ benefits\ —\ included|eid\ pass\ benefit:\ included|eid\ pass\ benefits:\ included|eid\ pass\ benefit\ —\ provided|eid\ pass\ benefits\ —\ provided|eid\ pass\ benefit:\ provided|eid\ pass\ benefits:\ provided|\$25\ eid\ pass\ benefit|\$25\ eid\ pass\ benefits|\$50\ eid\ pass\ benefit|\$50\ eid\ pass\ benefits|\$75\ eid\ pass\ benefit|\$75\ eid\ pass\ benefits|\$100\ eid\ pass\ benefit|\$100\ eid\ pass\ benefits|\$150\ eid\ pass\ benefit|\$150\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers|eid\ pass\ benefits\ vouchers|eid\ pass\ benefits\ credits|eid\ pass\ benefit\ tickets|eid\ pass\ benefits\ tickets|eid\ pass\ benefit\ passes|eid\ pass\ benefits\ passes|eid\ pass\ benefit\ allowances|eid\ pass\ benefits\ allowances|free\ eid\ pass\ benefit\?|eid\ pass\ benefit\ \(worth\ \$100\)\?|\(eid\ pass\ benefit\ included\)|\(eid\ pass\ benefits\ included\)|eid\ pass\ benefit\ \$300|eid\ pass\ benefits\ \$300|eid\ pass\ benefit\ of\ up\ to\ \$300|eid\ pass\ benefit\ worth\ \$300|eid\ pass\ benefit\ on\ mondays|eid\ pass\ benefit\ on\ tuesdays|eid\ pass\ benefit\ on\ wednesdays|eid\ pass\ benefit\ on\ thursdays|eid\ pass\ benefit\ every\ monday|eid\ pass\ benefit\ every\ tuesday|eid\ pass\ benefit\ for\ full\ time\ staff|eid\ pass\ benefit\ worth\ 50\ dollars|eid\ pass\ benefit\ worth\ 75\ dollars|eid\ pass\ benefit\ on\ top\ of\ salary|eid\ pass\ benefit\ after\ two\ months|eid\ pass\ benefit\ —\ available|eid\ pass\ benefits\ —\ available|eid\ pass\ benefit:\ available|eid\ pass\ benefits:\ available|eid\ pass\ benefit\ —\ offered|eid\ pass\ benefits\ —\ offered|eid\ pass\ benefit:\ offered|eid\ pass\ benefits:\ offered|\$35\ eid\ pass\ benefit|\$35\ eid\ pass\ benefits|\$45\ eid\ pass\ benefit|\$45\ eid\ pass\ benefits|\$60\ eid\ pass\ benefit|\$60\ eid\ pass\ benefits|\$90\ eid\ pass\ benefit|\$90\ eid\ pass\ benefits|\$125\ eid\ pass\ benefit|\$125\ eid\ pass\ benefits|\$175\ eid\ pass\ benefit|\$175\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ included|eid\ pass\ benefit\ credits\ included|eid\ pass\ benefit\ tickets\ included|eid\ pass\ benefit\ passes\ included|eid\ pass\ benefit\ allowances\ included|eid\ pass\ benefit\ of\ up\ to\ \$450|eid\ pass\ benefit\ on\ saturdays|eid\ pass\ benefit\ on\ sundays|eid\ pass\ benefit\ every\ wednesday|eid\ pass\ benefit\ every\ thursday|eid\ pass\ benefit\ for\ part\ time\ staff|eid\ pass\ benefit\ worth\ 60\ dollars|eid\ pass\ benefit\ worth\ 90\ dollars|eid\ pass\ benefit\ on\ top\ of\ wages|eid\ pass\ benefit\ after\ four\ months|eid\ pass\ benefit\ after\ five\ months|eid\ pass\ benefit;\ available|eid\ pass\ benefits;\ available|eid\ pass\ benefit;\ offered|eid\ pass\ benefits;\ offered|\$38\ eid\ pass\ benefit|\$38\ eid\ pass\ benefits|\$48\ eid\ pass\ benefit|\$48\ eid\ pass\ benefits|\$65\ eid\ pass\ benefit|\$65\ eid\ pass\ benefits|\$85\ eid\ pass\ benefit|\$85\ eid\ pass\ benefits|\$115\ eid\ pass\ benefit|\$115\ eid\ pass\ benefits|\$165\ eid\ pass\ benefit|\$165\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ provided|eid\ pass\ benefit\ credits\ provided|eid\ pass\ benefit\ tickets\ provided|eid\ pass\ benefit\ passes\ provided|eid\ pass\ benefit\ allowances\ provided|eid\ pass\ benefit\ of\ up\ to\ \$475|eid\ pass\ benefit\ worth\ \$475|eid\ pass\ benefit\ every\ saturday|eid\ pass\ benefit\ every\ sunday|eid\ pass\ benefit\ worth\ 70\ dollars|eid\ pass\ benefit\ worth\ 100\ dollars|eid\ pass\ benefit\ on\ top\ of\ pay|eid\ pass\ benefit\ after\ seven\ months|eid\ pass\ benefit\ after\ eight\ months|eid\ pass\ benefit;\ included|eid\ pass\ benefits;\ included|eid\ pass\ benefit;\ provided|eid\ pass\ benefits;\ provided|\$28\ eid\ pass\ benefit|\$28\ eid\ pass\ benefits|\$58\ eid\ pass\ benefit|\$58\ eid\ pass\ benefits|\$78\ eid\ pass\ benefit|\$78\ eid\ pass\ benefits|\$98\ eid\ pass\ benefit|\$98\ eid\ pass\ benefits|\$135\ eid\ pass\ benefit|\$135\ eid\ pass\ benefits|\$185\ eid\ pass\ benefit|\$185\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ available|eid\ pass\ benefit\ credits\ available|eid\ pass\ benefit\ tickets\ available|eid\ pass\ benefit\ passes\ available|eid\ pass\ benefit\ allowances\ available|eid\ pass\ benefit\ \(available\ now\)|eid\ pass\ benefits\ \(available\ now\)|eid\ pass\ benefit\ \(on\ offer\)|eid\ pass\ benefits\ \(on\ offer\)|eid\ pass\ benefit\ on\ weekdays|eid\ pass\ benefit\ worth\ 80\ dollars|eid\ pass\ benefit\ worth\ 120\ dollars|eid\ pass\ benefit\ on\ top\ of\ base\ pay|eid\ pass\ benefit\ after\ nine\ months|eid\ pass\ benefit\ after\ ten\ months|eid\ pass\ benefit;\ covered|eid\ pass\ benefits;\ covered|eid\ pass\ benefit;\ granted|eid\ pass\ benefits;\ granted|\$32\ eid\ pass\ benefit|\$32\ eid\ pass\ benefits|\$52\ eid\ pass\ benefit|\$52\ eid\ pass\ benefits|\$72\ eid\ pass\ benefit|\$72\ eid\ pass\ benefits|\$92\ eid\ pass\ benefit|\$92\ eid\ pass\ benefits|\$145\ eid\ pass\ benefit|\$145\ eid\ pass\ benefits|\$195\ eid\ pass\ benefit|\$195\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ covered|eid\ pass\ benefit\ credits\ covered|eid\ pass\ benefit\ tickets\ covered|eid\ pass\ benefit\ passes\ covered|eid\ pass\ benefit\ allowances\ covered|eid\ pass\ benefit\ \(covered\)|eid\ pass\ benefits\ \(covered\)|eid\ pass\ benefit\ \(granted\)|eid\ pass\ benefits\ \(granted\)|eid\ pass\ benefit\ of\ up\ to\ \$550|eid\ pass\ benefit\ every\ weekend|eid\ pass\ benefit\ every\ weekday|eid\ pass\ benefit\ worth\ 85\ dollars|eid\ pass\ benefit\ worth\ 110\ dollars|eid\ pass\ benefit\ on\ top\ of\ earnings|eid\ pass\ benefit\ after\ eleven\ months|eid\ pass\ benefit\ after\ twelve\ months|eid\ pass\ benefit;\ awarded|eid\ pass\ benefits;\ awarded|eid\ pass\ benefit;\ entitled|eid\ pass\ benefits;\ entitled|\$34\ eid\ pass\ benefit|\$34\ eid\ pass\ benefits|\$54\ eid\ pass\ benefit|\$54\ eid\ pass\ benefits|\$74\ eid\ pass\ benefit|\$74\ eid\ pass\ benefits|\$94\ eid\ pass\ benefit|\$94\ eid\ pass\ benefits|\$155\ eid\ pass\ benefit|\$155\ eid\ pass\ benefits|\$205\ eid\ pass\ benefit|\$205\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ awarded|eid\ pass\ benefit\ credits\ awarded|eid\ pass\ benefit\ tickets\ awarded|eid\ pass\ benefit\ passes\ awarded|eid\ pass\ benefit\ allowances\ awarded|eid\ pass\ benefit\ \(awarded\)|eid\ pass\ benefits\ \(awarded\)|eid\ pass\ benefit\ \(entitled\)|eid\ pass\ benefits\ \(entitled\)|eid\ pass\ benefit\ \$560|eid\ pass\ benefits\ \$560|eid\ pass\ benefit\ of\ up\ to\ \$560|eid\ pass\ benefit\ worth\ \$560|eid\ pass\ benefit\ every\ morning|eid\ pass\ benefit\ every\ evening|eid\ pass\ benefit\ worth\ 95\ dollars|eid\ pass\ benefit\ worth\ 115\ dollars|eid\ pass\ benefit\ on\ top\ of\ income|eid\ pass\ benefit\ after\ thirteen\ months|eid\ pass\ benefit\ after\ fourteen\ months|eid\ pass\ benefit;\ paid|eid\ pass\ benefits;\ paid|eid\ pass\ benefit;\ funded|eid\ pass\ benefits;\ funded|\$36\ eid\ pass\ benefit|\$36\ eid\ pass\ benefits|\$56\ eid\ pass\ benefit|\$56\ eid\ pass\ benefits|\$76\ eid\ pass\ benefit|\$76\ eid\ pass\ benefits|\$96\ eid\ pass\ benefit|\$96\ eid\ pass\ benefits|\$160\ eid\ pass\ benefit|\$160\ eid\ pass\ benefits|\$215\ eid\ pass\ benefit|\$215\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ paid|eid\ pass\ benefit\ credits\ paid|eid\ pass\ benefit\ tickets\ paid|eid\ pass\ benefit\ passes\ paid|eid\ pass\ benefit\ allowances\ paid|eid\ pass\ benefit\ \(paid\)|eid\ pass\ benefits\ \(paid\)|eid\ pass\ benefit\ \(funded\)|eid\ pass\ benefits\ \(funded\)|eid\ pass\ benefit\ \$570|eid\ pass\ benefits\ \$570|eid\ pass\ benefit\ of\ up\ to\ \$570|eid\ pass\ benefit\ worth\ \$570|eid\ pass\ benefit\ every\ afternoon|eid\ pass\ benefit\ every\ night|eid\ pass\ benefit\ worth\ 88\ dollars|eid\ pass\ benefit\ worth\ 108\ dollars|eid\ pass\ benefit\ on\ top\ of\ stipend|eid\ pass\ benefit\ after\ fifteen\ months|eid\ pass\ benefit\ after\ sixteen\ months|eid\ pass\ benefit;\ sponsored|eid\ pass\ benefits;\ sponsored|eid\ pass\ benefit;\ subsidised|eid\ pass\ benefits;\ subsidised|\$220\ eid\ pass\ benefit|\$220\ eid\ pass\ benefits|eid\ pass\ benefit\ vouchers\ sponsored|eid\ pass\ benefit\ credits\ sponsored|eid\ pass\ benefit\ tickets\ sponsored|eid\ pass\ benefit\ passes\ sponsored|eid\ pass\ benefit\ allowances\ sponsored|eid\ pass\ benefit\ \(sponsored\)|eid\ pass\ benefits\ \(sponsored\)|eid\ pass\ benefit\ \(subsidised\)|eid\ pass\ benefits\ \(subsidised\)|eid\ pass\ benefit\ \$580|eid\ pass\ benefits\ \$580|eid\ pass\ benefit\ of\ up\ to\ \$580|eid\ pass\ benefit\ worth\ \$580|eid\ pass\ benefit\ every\ dawn|eid\ pass\ benefit\ every\ dusk|eid\ pass\ benefit\ \$571|eid\ pass\ benefits\ \$571|eid\ pass\ benefit\ as\ applicable|eid\ pass\ benefits\ as\ applicable|eid\ pass\ benefit\ \$7777|eid\ pass\ benefits\ \$7777|eid\ pass\ benefit\ worth\ 98\ dollars|eid\ pass\ benefit\ worth\ 118\ dollars|eid\ pass\ benefit\ on\ top\ of\ bonus|eid\ pass\ benefit\ after\ seventeen\ months|eid\ pass\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
