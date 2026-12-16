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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ program|dodgeball\ pass\ provided\ benefit|dodgeball\ pass\ allowance\ benefit|dodgeball\ pass\ stipend\ benefit|dodgeball\ pass\ coverage\ benefit|dodgeball\ pass\ perk\ benefit\ program|dodgeball\ pass\ access\ benefit\ program|dodgeball\ pass\ benefit\ provided|employee\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ program\ provided|dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ included|dodgeball\ pass\ benefit\ package|includes\ dodgeball\ pass\ benefit|free\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\-program|dodgeball\-pass\ benefit\-program|dodgeball\ pass\ benefit\ plan|dodgeball\ pass\ benefit\ offered|dodgeball\ pass\ benefits\ program|dodgeball\ pass\-benefit|dodgeball\-pass\ benefit|dodgeball\-pass\-benefit|dodgeball\ pass\-benefit\ program|dodgeball\ pass\ benefits\ package|employee\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefits\ included|dodgeball\-pass\ benefits|dodgeball\ pass\ benefits\ plan|dodgeball\ pass\ benefits\ offered|includes\ dodgeball\ pass\ benefits|free\ dodgeball\ pass\ benefits|a\ dodgeball\ pass\ benefit|the\ dodgeball\ pass\ benefit|\(dodgeball\ pass\ benefit\)|dodgeball\ pass\ benefit\?|dodgeball\ pass\ benefit:|dodgeball\ pass\ benefits\ program\ provided|dodgeball–pass\ benefit|a\ dodgeball\ pass\ benefits|the\ dodgeball\ pass\ benefits|free\ dodgeball\ pass\ benefits\ program|includes\ dodgeball\ pass\ benefit\ program|free\ dodgeball\ pass\ benefit\ program|dodgeball\ pass\ benefit\ available|dodgeball\ pass\ benefits\ available|employee\ dodgeball\ pass\ benefits\ program|our\ dodgeball\ pass\ benefit|with\ dodgeball\ pass\ benefit|dodgeball\ pass–benefit|dodgeball\ pass\ benefit\ for\ employees|dodgeball\ pass\ benefits\ for\ employees|dodgeball\ pass\ benefit\ for\ all\ employees|dodgeball\ pass\ benefit\ for\ staff|dodgeball\ pass\ benefits\ for\ staff|dodgeball\ pass\ benefit\ for\ all\ staff|dodgeball\ pass\ benefits\ for\ all\ staff|dodgeball—pass\ benefit|dodgeball\ pass—benefit|dodgeball—pass\ benefits|dodgeball\ pass—benefits|dodgeball–pass\ benefits|dodgeball\ pass–benefits|dodgeball\ pass\-benefits|dodgeball\-pass\-benefits|dodgeball\ pass\-benefits\ program|dodgeball\-pass\ benefits\ program|dodgeball\ pass\ benefits\ for\ all\ employees|dodgeball\-pass\ benefit\ program|dodgeball\-pass\ benefit\ plan|dodgeball\-pass\ benefits\ plan|dodgeball\ pass\ benefit\ programs|dodgeball\ pass\ benefits\ programs|dodgeball\ pass\ benefits\-program|dodgeball–pass\ benefit\ program|dodgeball—pass\ benefit\ program|a\ dodgeball\ pass\ benefit\ program|the\ dodgeball\ pass\ benefit\ program|a\ dodgeball\ pass\ benefits\ program|dodgeball–pass–benefit|dodgeball–pass–benefits|dodgeball—pass—benefit|dodgeball\ pass\ benefit\ for\ team|dodgeball\ pass\ benefits\ for\ team|dodgeball\ pass\ benefit\ for\ the\ team|dodgeball\ pass\ benefits\ for\ the\ team|including\ dodgeball\ pass\ benefit|including\ dodgeball\ pass\ benefits|includes\ a\ dodgeball\ pass\ benefit|includes\ the\ dodgeball\ pass\ benefit|including\ a\ dodgeball\ pass\ benefit|including\ the\ dodgeball\ pass\ benefit|your\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ packages|dodgeball\ pass\ benefit\ plans|dodgeball\ pass\ benefits\ packages|dodgeball\ pass\ benefits\ plans|dodgeball\ pass\ benefit\ for\ everyone|dodgeball\ pass\ benefits\ for\ everyone|dodgeball\ pass\ benefit\ for\ members|dodgeball\ pass\ benefit\ for\ workers|dodgeball—pass—benefits|dodgeball\ pass\ benefit\ for\ team\ members|dodgeball\ pass\ benefits\ for\ team\ members|dodgeball\ pass\ benefit\ for\ colleagues|dodgeball\ pass\ benefits\ for\ colleagues|dodgeball\ pass\ benefit\ for\ teammates|dodgeball\ pass\ benefits\ for\ teammates|dodgeball\ pass\ benefits\ for\ workers|dodgeball\ pass\ benefit\ for\ all\ workers|dodgeball\ pass\ benefit\ for\ personnel|dodgeball\ pass\ benefits\ for\ personnel|dodgeball\ pass\ benefits\ for\ all\ workers|dodgeball\ pass\ benefit\ for\ all\ teammates|dodgeball\ pass\ benefit\ for\ all\ personnel|dodgeball\ pass\ benefits\ for\ all\ members|dodgeball\ pass\ benefit\ for\ all\ members|dodgeball\ pass\ benefit\ program\ for\ employees|dodgeball\ pass\ benefits\ program\ for\ employees|dodgeball\ pass\ benefit\ plan\ for\ staff|dodgeball\ pass\ benefits\ plan\ for\ staff|dodgeball\ pass\ benefit\ program\ for\ staff|dodgeball\ pass\ benefit\ plan\ for\ employees|dodgeball\ pass\ benefits\ program\ for\ staff|dodgeball\ pass\ benefits\ plan\ for\ employees|dodgeball\ pass\ benefit\ for\ our\ staff|dodgeball\ pass\ benefits\ for\ our\ staff|dodgeball\ pass\ benefit\ for\ our\ team|dodgeball\ pass\ benefits\ for\ our\ team|dodgeball\ pass\ benefit\ for\ our\ employees|employee\ dodgeball\ pass\ benefit\ program|employee\ dodgeball\ pass\ benefit\ plan|employees\ dodgeball\ pass\ benefit\ program|staff\ dodgeball\ pass\ benefit\ program|monthly\ dodgeball\ pass\ benefit|monthly\ dodgeball\ pass\ benefits|monthly\ dodgeball\ pass\ benefit\ program|monthly\ dodgeball\ pass\ benefits\ program|monthly\ dodgeball\ pass\ benefit\ plan|monthly\ dodgeball\ pass\ benefits\ plan|free\ dodgeball\ pass\ benefit\ plan|free\ dodgeball\ pass\ benefits\ plan|dodgeball\ pass\ benefit\ plan\ provided|dodgeball\ pass\ benefits\ plan\ provided|dodgeball\ pass\ benefit\ package\ provided|our\ dodgeball\ pass\ benefits|dodgeball\-pass\ benefit\ for\ staff|dodgeball\-pass\ benefits\ for\ staff|dodgeball\-pass\ benefit\ for\ employees|dodgeball\-pass\ benefit\ for\ team|dodgeball\-pass\ benefit\ for\ all\ employees|dodgeball\-pass\ benefit\ for\ all\ staff|dodgeball\ pass\ benefit\ for\ contractors|dodgeball\ pass\ benefits\ for\ contractors|dodgeball\ pass\ benefit\ scheme|dodgeball\ pass\ benefits\ scheme|a\ dodgeball\-pass\-benefit|a\ dodgeball\-pass\ benefit|a\ dodgeball\ pass\-benefit|the\ dodgeball\-pass\-benefit|the\ dodgeball\-pass\ benefits|the\ dodgeball\ pass\-benefits|the\ dodgeball\-pass\-benefits|dodgeball\-pass\ benefits\ programs|dodgeball\-pass\-benefits\ programs|dodgeball\ pass\-benefits\ programs|annual\ dodgeball\ pass\ benefit|annual\ dodgeball\ pass\ benefits|annual\ dodgeball\ pass\ benefit\ program|annual\ dodgeball\ pass\ benefit\ plan|dodgeball\ pass\ benefit\ for\ interns|dodgeball\ pass\ benefits\ for\ interns|dodgeball\ pass\ benefit\ program\ for\ interns|generous\ dodgeball\ pass\ benefit|generous\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ for\ you|dodgeball\ pass\ benefits\ for\ you|with\ a\ dodgeball\ pass\ benefit|with\ a\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ program\ for\ team|dodgeball\ pass\ benefits\ program\ for\ team|dodgeball\ pass\ benefit\ plan\ for\ team|dodgeball\ pass\ benefits\ plan\ for\ team|dodgeball\ pass\ benefit\ program\ for\ the\ team|dodgeball\ pass\ benefit\ plan\ for\ the\ team|dodgeball\ pass\ benefit\ program\ for\ our\ team|dodgeball\ pass\ benefit\ plan\ for\ our\ team|dodgeball\ pass\ benefit\ package\ for\ team|dodgeball\ pass\ benefits\ package\ for\ team|dodgeball\ pass\ benefit\ programs\ for\ team|dodgeball\ pass\ benefit\ plans\ for\ team|dodgeball\ pass\ benefit\ for\ new\ hires|dodgeball\ pass\ benefits\ for\ new\ hires|dodgeball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ dodgeball\ pass\ benefit|quarterly\ dodgeball\ pass\ benefits|quarterly\ dodgeball\ pass\ benefit\ program|quarterly\ dodgeball\ pass\ benefit\ plan|dodgeball\ passs\ benefit|dodgeball\ passs\ benefits|dodgeball\ pass\ benefit\ monthly|dodgeball\ pass\ benefits\ monthly|wellness\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\.\.\.|dodgeball\ pass\ benefit\ program\ for\ all\ employees|dodgeball\ pass\ benefit\ plan\ for\ all\ staff|dodgeball\ pass\ benefit\ package\ for\ employees|dodgeball\ pass\ benefit\ program\ for\ contractors|dodgeball\ pass\ benefit\ scheme\ for\ employees|dodgeball\ pass\ benefit\ for\ all\ team\ members|dodgeball\ pass\ benefit\ available\ for\ employees|dodgeball\ pass\ benefit\ included\ for\ staff|dodgeball\ pass\ benefit\ stipend|dodgeball\ pass\ benefit\ of\ \$100|dodgeball\ pass\ benefits\ program\ for\ all\ employees|dodgeball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ dodgeball\ pass\ benefit|free\ monthly\ dodgeball\ pass\ benefits|monthly\ free\ dodgeball\ pass\ benefit|free\ weekly\ dodgeball\ pass\ benefit|free\ annual\ dodgeball\ pass\ benefit|free\ quarterly\ dodgeball\ pass\ benefit|weekly\ dodgeball\ pass\ benefit|weekly\ dodgeball\ pass\ benefits|daily\ dodgeball\ pass\ benefit|daily\ dodgeball\ pass\ benefits|generous\ dodgeball\ pass\ benefit\ program|generous\ dodgeball\ pass\ benefits\ program|generous\ dodgeball\ pass\ benefit\ plan|generous\ dodgeball\ pass\ benefit\ package|monthly\ dodgeball\ pass\ benefit\ package|monthly\ dodgeball\ pass\ benefits\ package|annual\ dodgeball\ pass\ benefit\ package|quarterly\ dodgeball\ pass\ benefit\ package|weekly\ dodgeball\ pass\ benefit\ package|monthly\ dodgeball\ pass\ stipend\ benefit|dodgeball\ pass\ benefit\ entitlement|dodgeball\ pass\ benefits\ entitlement|dodgeball\ pass\ benefit\ offer|dodgeball\ pass\ benefits\ offer|dodgeball\ pass\ benefit\ perk|dodgeball\ pass\ benefits\ perk|dodgeball\ pass\ benefit\ available\ for\ staff|dodgeball\ pass\ benefit\ \(included\)|dodgeball\ pass\ benefits\ \(included\)|free\ dodgeball\ pass\ benefit\ for\ staff|free\ dodgeball\ pass\ benefits\ for\ staff|free\ dodgeball\ pass\ benefit\ for\ employees|free\ dodgeball\ pass\ benefits\ for\ employees|free\ dodgeball\ pass\ benefit\ for\ team|free\ dodgeball\ pass\ benefit\ for\ all\ staff|free\ dodgeball\ pass\ benefit\ for\ our\ staff|free\ dodgeball\ pass\ benefit\ for\ our\ team|our\ dodgeball\ pass\ benefit\ program|our\ dodgeball\ pass\ benefits\ program|our\ dodgeball\ pass\ benefit\ plan|our\ dodgeball\ pass\ benefits\ plan|our\ dodgeball\ pass\ benefit\ package|our\ dodgeball\ pass\ benefits\ package|your\ dodgeball\ pass\ benefit\ program|your\ dodgeball\ pass\ benefit\ plan|dodgeball\ pass\ benefit\ for\ remote\ staff|dodgeball\ pass\ benefits\ for\ remote\ staff|dodgeball\ pass\ benefit\ for\ remote\ employees|dodgeball\ pass\ benefits\ for\ remote\ employees|dodgeball\ pass\ benefit\ for\ remote\ team|dodgeball\ pass\ benefit\ for\ remote\ workers|dodgeball\ pass\ benefit\ for\ remote\ team\ members|remote\ dodgeball\ pass\ benefit|remote\ dodgeball\ pass\ benefits|remote\ dodgeball\ pass\ benefit\ program|dodgeball\ pass\ benefit\ for\ hybrid\ staff|dodgeball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ for\ on\-site\ staff|staff\ dodgeball\ pass\ benefit|staff\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ schemes|dodgeball\ pass\ benefits\ schemes|dodgeball\ pass\ benefit\ of\ \$50|dodgeball\ pass\ benefits\ of\ \$50|dodgeball\ pass\ benefit\ of\ \$25|dodgeball\ pass\ benefit\ of\ \$200|monthly\ free\ dodgeball\ pass\ benefits|free\ monthly\ dodgeball\ pass\ benefit\ program|with\ dodgeball\ pass\ benefits|with\ the\ dodgeball\ pass\ benefit|with\ the\ dodgeball\ pass\ benefits|our\ dodgeball\ pass\ benefit\ for\ staff|our\ dodgeball\ pass\ benefits\ for\ staff|our\ dodgeball\ pass\ benefit\ for\ employees|our\ dodgeball\ pass\ benefit\ for\ team|your\ dodgeball\ pass\ benefit\ for\ staff|dodgeball\ pass\ benefits\ provided|dodgeball\ pass\ benefit\ provided\ for\ staff|weekly\ dodgeball\ pass\ benefit\ program|weekly\ dodgeball\ pass\ benefits\ program|weekly\ dodgeball\ pass\ benefit\ plan|daily\ dodgeball\ pass\ benefit\ program|dodgeball\ pass\ benefit\ for\ part\-timers|dodgeball\ pass\ benefits\ for\ part\-timers|dodgeball\ pass\ benefit\ for\ part\-time\ staff|dodgeball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ dodgeball\ pass\ benefit|complimentary\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ for\ vendors|dodgeball\ pass\ benefits\ for\ vendors|dodgeball\ pass\ benefit\ onsite|dodgeball\ pass\ benefits\ onsite|dodgeball\ pass\ benefit\ on\-site|dodgeball\ pass\ benefit\ for\ seasonal\ staff|dodgeball\ pass\ benefits\ for\ seasonal\ staff|dodgeball\ pass\ benefit\ for\ temporary\ staff|dodgeball\ pass\ benefits\ for\ temporary\ staff|dodgeball\ pass\ benefit\ for\ contract\ staff|dodgeball\ pass\ benefits\ for\ contract\ staff|dodgeball\ pass\ benefits\ for\ on\-site\ staff|dodgeball\ pass\ benefits\ for\ on\-site\ employees|dodgeball\ pass\ benefits\ for\ hybrid\ staff|dodgeball\ pass\ benefits\ for\ hybrid\ employees|dodgeball\ pass\ benefit\ for\ hybrid\ team|dodgeball\ pass\ benefits\ for\ hybrid\ team|dodgeball\ pass\ benefits\ for\ remote\ workers|dodgeball\ pass\ benefit\ for\ on\-site\ team|dodgeball\ pass\ benefits\ for\ on\-site\ team|dodgeball\ pass\ benefit\ for\ on\-site\ workers|dodgeball\ pass\ benefits\ for\ on\-site\ workers|dodgeball\ pass\ benefit\ included\ for\ everyone|dodgeball\ pass\ benefits\ included\ for\ everyone|dodgeball\ pass\ benefit\ \(free\)|dodgeball\ pass\ benefits\ \(free\)|dodgeball\ pass\ benefit\ for\ seasonal\ employees|dodgeball\ pass\ benefit\ for\ temporary\ employees|seasonal\ dodgeball\ pass\ benefit|temporary\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ for\ seasonal\ workers|dodgeball\ pass\ benefits\ for\ seasonal\ workers|dodgeball\ pass\ benefit\ for\ contract\ workers|dodgeball\ pass\ benefits\ for\ contract\ workers|dodgeball\ pass\ benefit\ for\ hybrid\ workers|dodgeball\ pass\ benefits\ for\ hybrid\ workers|dodgeball\ pass\ benefit\ options|dodgeball\ pass\ benefits\ options|dodgeball\ pass\ benefit\ option|dodgeball\ pass\ benefit\ for\ volunteers|dodgeball\ pass\ benefits\ for\ volunteers|dodgeball\ pass\ benefits\?|dodgeball\ pass\ benefits:|dodgeball\ pass\ benefits\.|dodgeball\ pass\ benefits!|dodgeball\ pass\ benefits\)|dodgeball\ pass\ benefit\ included\ for\ all|employees\ dodgeball\ pass\ benefit|employees\ dodgeball\ pass\ benefits|a\ dodgeball\ pass\ benefit\ for\ employees|a\ dodgeball\ pass\ benefit\ for\ staff|the\ dodgeball\ pass\ benefit\ for\ employees|the\ dodgeball\ pass\ benefit\ for\ staff|dodgeball\ pass\ benefit\ for\ the\ whole\ team|dodgeball\ pass\ benefits\ for\ the\ whole\ team|dodgeball\ pass\ benefit\ for\ everybody|dodgeball\ pass\ benefits\ for\ everybody|paid\ dodgeball\ pass\ benefit|paid\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ reimbursement|dodgeball\ pass\ benefits\ reimbursement|dodgeball\ pass\ benefit\ for\ new\ staff|dodgeball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ dodgeball\ pass\ benefit|includes\ generous\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ for\ new\ employees|dodgeball\ pass\ benefits\ for\ new\ employees|dodgeball\ pass\ benefit\ for\ all|dodgeball\ pass\ benefits\ for\ all|dodgeball\ pass\ benefit\ for\ the\ staff|dodgeball\ pass\ benefits\ for\ the\ staff|dodgeball\ pass\ benefit\ for\ the\ employees|dodgeball\ pass\ benefits\ for\ the\ employees|dodgeball\ pass\ benefit\ for\ people|dodgeball\ pass\ benefits\ for\ people|dodgeball\ pass\ benefit\ for\ the\ office|dodgeball\ pass\ benefits\ for\ the\ office|offers\ dodgeball\ pass\ benefit|offers\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ at\ no\ cost|dodgeball\ pass\ benefits\ at\ no\ cost|dodgeball\ pass\ benefit\ annually|dodgeball\ pass\ benefits\ annually|dodgeball\ pass\ benefit\ yearly|dodgeball\ pass\ benefits\ yearly|dodgeball\ pass\ benefit\ for\ staff\ members|dodgeball\ pass\ benefits\ for\ staff\ members|dodgeball\ pass\ benefit\ of\ \$75|dodgeball\ pass\ benefit\ of\ \$150|dodgeball\ pass\ benefit\ of\ \$1000|yearly\ dodgeball\ pass\ benefit|yearly\ dodgeball\ pass\ benefits|we\ offer\ a\ dodgeball\ pass\ benefit|we\ offer\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ applies|dodgeball\ pass\ benefits\ apply|dodgeball\ pass\ benefit\ eligibility|dodgeball\ pass\ benefits\ eligibility|dodgeball\ pass\ benefit\ for\ freelancers|dodgeball\ pass\ benefits\ for\ freelancers|dodgeball\ pass\ benefit\ for\ gig\ workers|dodgeball\ pass\ benefit\ for\ shift\ workers|dodgeball\ pass\ benefit\ for\ night\ staff|dodgeball\ pass\ benefit\ for\ weekend\ staff|dodgeball\ pass\ benefit\ for\ hourly\ staff|dodgeball\ pass\ benefit\ for\ managers|dodgeball\ pass\ benefit\ for\ directors|dodgeball\ pass\ benefit\ for\ drivers|dodgeball\ pass\ benefit\ for\ nurses|dodgeball\ pass\ benefit\ for\ trainees|dodgeball\ pass\ benefit\ for\ part\-time\ workers|dodgeball\ pass\ benefits\ for\ part\-time\ workers|dodgeball\ pass\ benefit\ for\ full\-time\ workers|dodgeball\ pass\ benefits\ for\ full\-time\ workers|dodgeball\ pass\ benefit\ for\ our\ contractors|dodgeball\ pass\ benefits\ for\ our\ contractors|dodgeball\ pass\ benefit\ of\ \$250|dodgeball\ pass\ benefit\ of\ \$300|dodgeball\ pass\ benefit\ worth\ \$100|dodgeball\ pass\ benefit\ worth\ \$500|dodgeball\ pass\ benefit\ up\ to\ \$100|dodgeball\ pass\ benefits\ up\ to\ \$100|dodgeball\ pass\ benefit\ \(monthly\)|dodgeball\ pass\ benefits\ \(monthly\)|dodgeball\ pass\ benefit\ \(remote\)|dodgeball\ pass\ benefit\ \(for\ employees\)|dodgeball\ pass\ benefit\ subsidy|dodgeball\ pass\ benefit\ discount|dodgeball\ pass\ benefit\ voucher|subsidized\ dodgeball\ pass\ benefit|subsidized\ dodgeball\ pass\ benefits|company\ dodgeball\ pass\ benefit|company\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ –\ program|dodgeball\ pass\ benefit\ –\ included|dodgeball\ pass\ benefit!!|dodgeball\ pass\ benefits!!|dodgeball\ pass\ benefit!\?|dodgeball\ pass\ benefit\ for\ students|dodgeball\ pass\ benefits\ for\ students|dodgeball\ pass\ benefit\ for\ learners|dodgeball\ pass\ benefits\ for\ learners|dodgeball\ pass\ benefit\ for\ pupils|dodgeball\ pass\ benefit\ for\ teachers|dodgeball\ pass\ benefit\ for\ parents|dodgeball\ pass\ benefit\ for\ graduates|dodgeball\ pass\ benefit\ for\ alumni|dodgeball\ pass\ benefit\ for\ a\ student|student\ dodgeball\ pass\ benefit|student\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ credit|dodgeball\ pass\ benefits\ credit|dodgeball\ pass\ benefit\ credits|dodgeball\ pass\ benefit\ worth\ \$250|dodgeball\ pass\ benefits\ worth\ \$250|dodgeball\ pass\ benefit\ worth\ \$50|dodgeball\ pass\ benefit\ worth\ \$200|dodgeball\ pass\ benefit\ worth\ \$75|dodgeball\ pass\ benefit\ worth\ \$150|dodgeball\ pass\ benefit\ of\ \$500|dodgeball\ pass\ benefits\ of\ \$500|dodgeball\ pass\ benefit\ up\ to\ \$250|dodgeball\ pass\ benefits\ up\ to\ \$250|dodgeball\ pass\ benefit\ allowance|dodgeball\ pass\ benefits\ allowance|dodgeball\ pass\ benefit\ cashback|dodgeball\ pass\ benefit\ rebate|dodgeball\ pass\ benefit\ refund|dodgeball\ pass\ benefit\-programs|dodgeball\ pass\ benefits\-programs|dodgeball\ pass\ benefit\-plans|dodgeball\ pass\ benefit\-packages|dodgeball\ pass\ benefit–program|dodgeball\ pass\ benefit–programs|dodgeball\ pass\ benefit–plan|dodgeball\ pass\ benefit–plans|dodgeball\ pass\ benefit–package|dodgeball\ pass\ benefit–packages|dodgeball\ pass\ benefits–program|dodgeball\ pass\ benefits–programs|dodgeball\ pass\ benefit—program|dodgeball\ pass\ benefit—programs|dodgeball\ pass\ benefit—plan|dodgeball\ pass\ benefit—package|dodgeball\ pass\ benefit\ \(staff\)|dodgeball\ pass\ benefits\ \(staff\)|dodgeball\ pass\ benefit\ \(employees\)|dodgeball\ pass\ benefit\ \(team\)|dodgeball\ pass\ benefit\ \(all\ staff\)|dodgeball\ pass\ benefit\ \(everyone\)|dodgeball\ pass\ benefit\ \(for\ staff\)|no\ dodgeball\ pass\ benefit|no\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ policy|dodgeball\ pass\ benefits\ policy|dodgeball\ pass\ benefit\ policies|dodgeball\ pass\ benefits–plan|dodgeball\ pass\ benefits–plans|dodgeball\ pass\ benefits–package|dodgeball\ pass\ benefits–packages|dodgeball\ pass\ benefits—program|dodgeball\ pass\ benefits—programs|dodgeball\ pass\ benefits—plan|dodgeball\ pass\ benefits—plans|dodgeball\ pass\ benefits—package|dodgeball\ pass\ benefits—packages|dodgeball\ pass\ benefit—plans|dodgeball\ pass\ benefit—packages|dodgeball\ pass\ benefit\-perk|dodgeball\ pass\ benefit\-perks|dodgeball\ pass\ benefits\-perk|dodgeball\ pass\ benefit\-scheme|dodgeball\ pass\ benefit\-schemes|dodgeball\ pass\ benefit\-option|dodgeball\ pass\ benefit\-options|dodgeball\ pass\ benefit\-policy|dodgeball\ pass\ benefit\-policies|dodgeball\ pass\ benefit\-entitlement|dodgeball\ pass\ benefit\-reimbursement|dodgeball\ pass\ benefit\-stipend|dodgeball\ pass\ benefit\-allowance|a\ dodgeball\ pass\ benefit\ plan|a\ dodgeball\ pass\ benefit\ plans|a\ dodgeball\ pass\ benefit\ package|a\ dodgeball\ pass\ benefit\ packages|a\ dodgeball\ pass\ benefits\ plan|a\ dodgeball\ pass\ benefits\ package|a\ dodgeball\ pass\ benefit\ perk|a\ dodgeball\ pass\ benefit\ scheme|a\ dodgeball\ pass\ benefit\ policy|the\ dodgeball\ pass\ benefit\ plan|the\ dodgeball\ pass\ benefit\ package|the\ dodgeball\ pass\ benefits\ plan|the\ dodgeball\ pass\ benefits\ package|the\ dodgeball\ pass\ benefit\ perk|the\ dodgeball\ pass\ benefit\ scheme|dodgeball\ pass\ benefit\ today|dodgeball\ pass\ benefits\ today|dodgeball\ pass\ benefit\ now|dodgeball\ pass\ benefits\ now|dodgeball\ pass\ benefit\ plan\ today|dodgeball\ pass\ benefit\ program\ today|dodgeball\ pass\ benefit\ of\ \$400|dodgeball\ pass\ benefits\ of\ \$400|dodgeball\ pass\ benefit\ worth\ \$400|dodgeball\ pass\ benefits\ worth\ \$400|dodgeball\ pass\ benefit\ up\ to\ \$400|dodgeball\ pass\ benefits\ up\ to\ \$400|dodgeball\ pass\ benefit\ of\ \$600|dodgeball\ pass\ benefits\ of\ \$600|dodgeball\ pass\ benefit\ worth\ \$600|dodgeball\ pass\ benefits\ worth\ \$600|dodgeball\ pass\ benefit\ up\ to\ \$600|dodgeball\ pass\ benefits\ up\ to\ \$600|dodgeball\ pass\ benefit\ of\ \$800|dodgeball\ pass\ benefits\ of\ \$800|dodgeball\ pass\ benefit\ worth\ \$800|dodgeball\ pass\ benefits\ worth\ \$800|dodgeball\ pass\ benefit\ up\ to\ \$800|dodgeball\ pass\ benefits\ up\ to\ \$800|dodgeball\ pass\ benefit\ for\ dads|dodgeball\ pass\ benefits\ for\ dads|dodgeball\ pass\ benefit\ for\ fathers|dodgeball\ pass\ benefits\ for\ fathers|dodgeball\ pass\ benefits\ for\ parents|dodgeball\ pass\ benefit\ for\ crew|dodgeball\ pass\ benefits\ for\ crew|dodgeball\ pass\ benefit\ for\ aides|dodgeball\ pass\ benefits\ for\ aides|dodgeball\ pass\ benefit\ for\ temps|dodgeball\ pass\ benefits\ for\ temps|dodgeball\ pass\ benefit\ for\ helpers|dodgeball\ pass\ benefits\ for\ helpers|dodgeball\ pass\ benefit\ for\ apprentices|dodgeball\ pass\ benefits\ for\ apprentices|dodgeball\ pass\ benefit\ for\ applicants|dodgeball\ pass\ benefits\ for\ applicants|dodgeball\ pass\ benefit\ for\ candidates|dodgeball\ pass\ benefits\ for\ candidates|dodgeball\ pass\ benefit\ for\ executives|dodgeball\ pass\ benefits\ for\ executives|dodgeball\ pass\ benefit\ bonus|dodgeball\ pass\ benefits\ bonus|dodgeball\ pass\ benefit\ grant|dodgeball\ pass\ benefits\ grant|dodgeball\ pass\ benefit\ points|dodgeball\ pass\ benefits\ points|dodgeball\ pass\ benefit\ reward|dodgeball\ pass\ benefits\ reward|dodgeball\ pass\ benefit\ coverage|dodgeball\ pass\ benefits\ coverage|dodgeball\ pass\ benefit\ fund|dodgeball\ pass\ benefits\ fund|dodgeball\ pass\ benefit\ support|dodgeball\ pass\ benefits\ support|additional\ dodgeball\ pass\ benefit|additional\ dodgeball\ pass\ benefits|extra\ dodgeball\ pass\ benefit|extra\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ \$400|dodgeball\ pass\ benefits\ \$400|dodgeball\ pass\ benefit\ \$600|dodgeball\ pass\ benefits\ \$600|dodgeball\ pass\ benefit\ \$800|dodgeball\ pass\ benefits\ \$800|dodgeball\ pass\ benefit\ \$900|dodgeball\ pass\ benefits\ \$900|dodgeball\ pass\ benefit\ of\ \$900|dodgeball\ pass\ benefits\ of\ \$900|dodgeball\ pass\ benefit\ worth\ \$900|dodgeball\ pass\ benefits\ worth\ \$900|dodgeball\ pass\ benefit\ up\ to\ \$900|dodgeball\ pass\ benefits\ up\ to\ \$900|dodgeball\ pass\ benefit\ for\ moms|dodgeball\ pass\ benefits\ for\ moms|dodgeball\ pass\ benefit\ for\ mothers|dodgeball\ pass\ benefits\ for\ mothers|dodgeball\ pass\ benefit\ for\ kids|dodgeball\ pass\ benefits\ for\ kids|dodgeball\ pass\ benefit\ for\ children|dodgeball\ pass\ benefits\ for\ children|dodgeball\ pass\ benefit\ for\ seniors|dodgeball\ pass\ benefits\ for\ seniors|dodgeball\ pass\ benefit\ for\ retirees|dodgeball\ pass\ benefits\ for\ retirees|dodgeball\ pass\ benefit\ for\ veterans|dodgeball\ pass\ benefits\ for\ veterans|dodgeball\ pass\ benefit\ for\ spouses|dodgeball\ pass\ benefits\ for\ spouses|dodgeball\ pass\ benefit\ for\ partners|dodgeball\ pass\ benefits\ for\ partners|dodgeball\ pass\ benefit\ for\ families|dodgeball\ pass\ benefits\ for\ families|dodgeball\ pass\ benefit\ for\ dependents|dodgeball\ pass\ benefits\ for\ dependents|dodgeball\ pass\ benefit\ card|dodgeball\ pass\ benefits\ card|dodgeball\ pass\ benefit\ pass|dodgeball\ pass\ benefits\ pass|dodgeball\ pass\ benefit\ access|dodgeball\ pass\ benefits\ access|dodgeball\ pass\ benefit\ entry|dodgeball\ pass\ benefits\ entry|dodgeball\ pass\ benefit\ \$1000|dodgeball\ pass\ benefits\ \$1000|dodgeball\ pass\ benefit\ worth\ \$1000|dodgeball\ pass\ benefits\ worth\ \$1000|dodgeball\ pass\ benefit\ up\ to\ \$1000|dodgeball\ pass\ benefits\ up\ to\ \$1000|dodgeball\ pass\ benefit\ \$125|dodgeball\ pass\ benefits\ \$125|dodgeball\ pass\ benefit\ \$175|dodgeball\ pass\ benefits\ \$175|dodgeball\ pass\ benefit\ for\ grandparents|dodgeball\ pass\ benefits\ for\ grandparents|dodgeball\ pass\ benefit\ for\ toddlers|dodgeball\ pass\ benefits\ for\ toddlers|dodgeball\ pass\ benefit\ for\ infants|dodgeball\ pass\ benefits\ for\ infants|dodgeball\ pass\ benefit\ for\ babies|dodgeball\ pass\ benefits\ for\ babies|dodgeball\ pass\ benefit\ for\ teens|dodgeball\ pass\ benefits\ for\ teens|dodgeball\ pass\ benefit\ for\ teenagers|dodgeball\ pass\ benefits\ for\ teenagers|dodgeball\ pass\ benefit\ for\ adults|dodgeball\ pass\ benefits\ for\ adults|dodgeball\ pass\ benefit\ for\ women|dodgeball\ pass\ benefits\ for\ women|dodgeball\ pass\ benefit\ for\ men|dodgeball\ pass\ benefits\ for\ men|dodgeball\ pass\ benefit\ for\ girls|dodgeball\ pass\ benefits\ for\ girls|dodgeball\ pass\ benefit\ for\ boys|dodgeball\ pass\ benefits\ for\ boys|dodgeball\ pass\ benefit\ ticket|dodgeball\ pass\ benefits\ ticket|dodgeball\ pass\ benefits\ voucher|dodgeball\ pass\ benefit\ membership|dodgeball\ pass\ benefits\ membership|dodgeball\ pass\ benefit\ subscription|dodgeball\ pass\ benefits\ subscription|dodgeball\ pass\ benefit\ \$1500|dodgeball\ pass\ benefits\ \$1500|dodgeball\ pass\ benefit\ worth\ \$1500|dodgeball\ pass\ benefits\ worth\ \$1500|dodgeball\ pass\ benefit\ up\ to\ \$1500|dodgeball\ pass\ benefits\ up\ to\ \$1500|dodgeball\ pass\ benefit\ \$225|dodgeball\ pass\ benefits\ \$225|dodgeball\ pass\ benefit\ \$275|dodgeball\ pass\ benefits\ \$275|dodgeball\ pass\ benefit\ is\ included|dodgeball\ pass\ benefits\ are\ included|dodgeball\ pass\ benefit\ is\ provided|dodgeball\ pass\ benefits\ are\ provided|dodgeball\ pass\ benefit\ \-\ included|dodgeball\ pass\ benefits\ \-\ included|dodgeball\ pass\ benefit\ \-\ provided|dodgeball\ pass\ benefits\ \-\ provided|a\ monthly\ dodgeball\ pass\ benefit|a\ monthly\ dodgeball\ pass\ benefits|the\ monthly\ dodgeball\ pass\ benefit|dodgeball\ pass\ benefit\ per\ month|dodgeball\ pass\ benefits\ per\ month|dodgeball\ pass\ benefit\ per\ year|dodgeball\ pass\ benefits\ per\ year|dodgeball\ pass\ benefit\ \(worth\ \$100\)|dodgeball\ pass\ benefits\ \(worth\ \$100\)|dodgeball\ pass\ benefit\ \&\ more|dodgeball\ pass\ benefits\ \&\ more|dodgeball\ pass\ benefit\ from\ day\ one|dodgeball\ pass\ benefits\ from\ day\ one|dodgeball\ pass\ benefit\ for\ every\ employee|dodgeball\ pass\ benefits\ for\ every\ employee|dodgeball\ pass\ benefit\ for\ each\ employee|dodgeball\ pass\ benefits\ for\ each\ employee|dodgeball\ pass\ benefit\ for\ every\ worker|dodgeball\ pass\ benefits\ for\ every\ worker|dodgeball\ pass\ benefit\ for\ each\ worker|dodgeball\ pass\ benefits\ for\ each\ worker|dodgeball\ pass\ benefit\ for\ employee|dodgeball\ pass\ benefits\ for\ employee|dodgeball\ pass\ benefit\ for\ worker|dodgeball\ pass\ benefits\ for\ worker|dodgeball\ pass\ benefit\ for\ all\ the\ staff|dodgeball\ pass\ benefits\ for\ all\ the\ staff|dodgeball\ pass\ benefit\ for\ all\ the\ employees|dodgeball\ pass\ benefits\ for\ all\ the\ employees|dodgeball\ pass\ benefit\ perks|dodgeball\ pass\ benefits\ perks|dodgeball\ pass\ benefit\ weekly|dodgeball\ pass\ benefits\ weekly|dodgeball\ pass\ benefit\ \$700|dodgeball\ pass\ benefits\ \$700|dodgeball\ pass\ benefit\ \$500|dodgeball\ pass\ benefits\ \$500|dodgeball\ pass\ benefit\ worth\ \$950|dodgeball\ pass\ benefits\ worth\ \$950|dodgeball\ pass\ benefit\ worth\ \$700|dodgeball\ pass\ benefits\ worth\ \$700|dodgeball\ pass\ benefit\ up\ to\ \$700|dodgeball\ pass\ benefits\ up\ to\ \$700|dodgeball\ pass\ benefit\ for\ sons|dodgeball\ pass\ benefits\ for\ sons|dodgeball\ pass\ benefit\ for\ daughters|dodgeball\ pass\ benefits\ for\ daughters|dodgeball\ pass\ benefit\ for\ siblings|dodgeball\ pass\ benefits\ for\ siblings|dodgeball\ pass\ benefit\ for\ brothers|dodgeball\ pass\ benefits\ for\ brothers|dodgeball\ pass\ benefit\ for\ sisters|dodgeball\ pass\ benefits\ for\ sisters|dodgeball\ pass\ benefit\ for\ husbands|dodgeball\ pass\ benefits\ for\ husbands|dodgeball\ pass\ benefit\ for\ wives|dodgeball\ pass\ benefits\ for\ wives|dodgeball\ pass\ benefit\ for\ grandchildren|dodgeball\ pass\ benefits\ for\ grandchildren|dodgeball\ pass\ benefit\ for\ nieces|dodgeball\ pass\ benefits\ for\ nieces|dodgeball\ pass\ benefit\ for\ nephews|dodgeball\ pass\ benefits\ for\ nephews|dodgeball\ pass\ benefit\ for\ uncles|dodgeball\ pass\ benefits\ for\ uncles|dodgeball\ pass\ benefit\ for\ aunts|dodgeball\ pass\ benefits\ for\ aunts|dodgeball\ pass\ benefit\ for\ cousins|dodgeball\ pass\ benefits\ for\ cousins|dodgeball\ pass\ benefit\ wallet|dodgeball\ pass\ benefits\ wallet|dodgeball\ pass\ benefit\ gift|dodgeball\ pass\ benefits\ gift|dodgeball\ pass\ benefit\ coupon|dodgeball\ pass\ benefits\ coupon|dodgeball\ pass\ benefit\ deal|dodgeball\ pass\ benefits\ deal|dodgeball\ pass\ benefit\ credit\ card|dodgeball\ pass\ benefits\ credit\ card|dodgeball\ pass\ benefit\ gift\ card|dodgeball\ pass\ benefits\ gift\ card|dodgeball\ pass\ benefit\ \$2000|dodgeball\ pass\ benefits\ \$2000|dodgeball\ pass\ benefit\ worth\ \$2000|dodgeball\ pass\ benefits\ worth\ \$2000|dodgeball\ pass\ benefit\ up\ to\ \$2000|dodgeball\ pass\ benefits\ up\ to\ \$2000|dodgeball\ pass\ benefit\ \$325|dodgeball\ pass\ benefits\ \$325|dodgeball\ pass\ benefit\ \$375|dodgeball\ pass\ benefits\ \$375|dodgeball\ pass\ benefit…|dodgeball\ pass\ benefits…|dodgeball\ pass\ benefit\ …|dodgeball\ pass\ benefits\ …|dodgeball\ pass\ benefit\-|dodgeball\ pass\ benefits\-|dodgeball\ pass\ benefit\ \-|dodgeball\ pass\ benefits\ \-|dodgeball\ pass\ benefit–|dodgeball\ pass\ benefits–|dodgeball\ pass\ benefit—|dodgeball\ pass\ benefits—|dodgeball\ pass\ benefit\ wallet\ for\ employees|dodgeball\ pass\ benefits\ wallet\ for\ employees|dodgeball\ pass\ benefit\ wallet\ for\ staff|dodgeball\ pass\ benefits\ wallet\ for\ staff|dodgeball\ pass\ benefit\ for\ in\-laws|dodgeball\ pass\ benefits\ for\ in\-laws|dodgeball\ pass\ benefit\ for\ stepchildren|dodgeball\ pass\ benefits\ for\ stepchildren|dodgeball\ pass\ benefit\ for\ stepkids|dodgeball\ pass\ benefits\ for\ stepkids|dodgeball\ pass\ benefit\ for\ foster\ children|dodgeball\ pass\ benefits\ for\ foster\ children|dodgeball\ pass\ benefit\ for\ adopted\ children|dodgeball\ pass\ benefits\ for\ adopted\ children|dodgeball\ pass\ benefit\ for\ godchildren|dodgeball\ pass\ benefits\ for\ godchildren|dodgeball\ pass\ benefit\ for\ grandsons|dodgeball\ pass\ benefits\ for\ grandsons|dodgeball\ pass\ benefit\ for\ granddaughters|dodgeball\ pass\ benefits\ for\ granddaughters|dodgeball\ pass\ benefit\ for\ great\-grandchildren|dodgeball\ pass\ benefits\ for\ great\-grandchildren|dodgeball\ pass\ benefit\ for\ parents\-in\-law|dodgeball\ pass\ benefits\ for\ parents\-in\-law|dodgeball\ pass\ benefit\ for\ mothers\-in\-law|dodgeball\ pass\ benefits\ for\ mothers\-in\-law|dodgeball\ pass\ benefit\ for\ fathers\-in\-law|dodgeball\ pass\ benefits\ for\ fathers\-in\-law|dodgeball\ pass\ benefit\ for\ sisters\-in\-law|dodgeball\ pass\ benefits\ for\ sisters\-in\-law|dodgeball\ pass\ benefit\ for\ brothers\-in\-law|dodgeball\ pass\ benefits\ for\ brothers\-in\-law|dodgeball\ pass\ benefit\ check|dodgeball\ pass\ benefits\ check|dodgeball\ pass\ benefit\ payout|dodgeball\ pass\ benefits\ payout|dodgeball\ pass\ benefit\ app|dodgeball\ pass\ benefits\ app|dodgeball\ pass\ benefit\ portal|dodgeball\ pass\ benefits\ portal|dodgeball\ pass\ benefit\ account|dodgeball\ pass\ benefits\ account|dodgeball\ pass\ benefit\ balance|dodgeball\ pass\ benefits\ balance|dodgeball\ pass\ benefit\ \$2500|dodgeball\ pass\ benefits\ \$2500|dodgeball\ pass\ benefit\ worth\ \$2500|dodgeball\ pass\ benefits\ worth\ \$2500|dodgeball\ pass\ benefit\ up\ to\ \$2500|dodgeball\ pass\ benefits\ up\ to\ \$2500|dodgeball\ pass\ benefit\ \$100|dodgeball\ pass\ benefits\ \$100|dodgeball\ pass\ benefit\ \$425|dodgeball\ pass\ benefits\ \$425|dodgeball\ pass\ benefit\ \$475|dodgeball\ pass\ benefits\ \$475|dodgeball\ pass\ benefit\ each\ month|dodgeball\ pass\ benefits\ each\ month|dodgeball\ pass\ benefit\ every\ month|dodgeball\ pass\ benefits\ every\ month|dodgeball\ pass\ benefit\ each\ year|dodgeball\ pass\ benefits\ each\ year|dodgeball\ pass\ benefit\ every\ year|dodgeball\ pass\ benefits\ every\ year|dodgeball\ pass\ benefit\ each\ week|dodgeball\ pass\ benefits\ each\ week|dodgeball\ pass\ benefit\ every\ week|dodgeball\ pass\ benefits\ every\ week|dodgeball\ pass\ benefit\ each\ day|dodgeball\ pass\ benefits\ each\ day|dodgeball\ pass\ benefit\ every\ day|dodgeball\ pass\ benefits\ every\ day|dodgeball\ pass\ benefit\ per\ week|dodgeball\ pass\ benefits\ per\ week|dodgeball\ pass\ benefit\ per\ day|dodgeball\ pass\ benefits\ per\ day|dodgeball\ pass\ benefit;|dodgeball\ pass\ benefits;|dodgeball\ pass\ benefit,|dodgeball\ pass\ benefits,|dodgeball\ pass\ benefit\ check\ for\ employees|dodgeball\ pass\ benefits\ check\ for\ employees|dodgeball\ pass\ benefit\ account\ for\ staff|dodgeball\ pass\ benefits\ account\ for\ staff|free\ dodgeball\ pass\ benefits\ for\ all\ staff|free\ dodgeball\ pass\ benefit\ for\ all\ employees|free\ dodgeball\ pass\ benefits\ for\ all\ employees|free\ dodgeball\ pass\ benefits\ for\ team|free\ dodgeball\ pass\ benefit\ for\ volunteers|free\ dodgeball\ pass\ benefits\ for\ volunteers|free\ dodgeball\ pass\ benefit\ for\ workers|free\ dodgeball\ pass\ benefits\ for\ workers|free\ dodgeball\ pass\ benefit\ for\ everyone|free\ dodgeball\ pass\ benefits\ for\ everyone|free\ dodgeball\ pass\ benefit\ for\ team\ members|free\ dodgeball\ pass\ benefits\ for\ team\ members|free\ dodgeball\ pass\ benefit\ for\ colleagues|free\ dodgeball\ pass\ benefits\ for\ colleagues|includes\ dodgeball\ pass\ benefit\ for\ staff|includes\ dodgeball\ pass\ benefits\ for\ staff|includes\ dodgeball\ pass\ benefit\ for\ employees|includes\ dodgeball\ pass\ benefits\ for\ employees|includes\ dodgeball\ pass\ benefit\ for\ all\ staff|includes\ dodgeball\ pass\ benefits\ for\ all\ staff|includes\ dodgeball\ pass\ benefit\ for\ all\ employees|includes\ dodgeball\ pass\ benefits\ for\ all\ employees|includes\ dodgeball\ pass\ benefit\ for\ team|includes\ dodgeball\ pass\ benefits\ for\ team|includes\ dodgeball\ pass\ benefit\ for\ volunteers|includes\ dodgeball\ pass\ benefits\ for\ volunteers|includes\ dodgeball\ pass\ benefit\ for\ workers|includes\ dodgeball\ pass\ benefits\ for\ workers|includes\ dodgeball\ pass\ benefit\ for\ everyone|includes\ dodgeball\ pass\ benefits\ for\ everyone|includes\ dodgeball\ pass\ benefit\ for\ team\ members|includes\ dodgeball\ pass\ benefits\ for\ team\ members|includes\ dodgeball\ pass\ benefit\ for\ colleagues|includes\ dodgeball\ pass\ benefits\ for\ colleagues|with\ dodgeball\ pass\ benefit\ for\ staff|with\ dodgeball\ pass\ benefits\ for\ staff|with\ dodgeball\ pass\ benefit\ for\ employees|with\ dodgeball\ pass\ benefits\ for\ employees|with\ dodgeball\ pass\ benefit\ for\ all\ staff|with\ dodgeball\ pass\ benefits\ for\ all\ staff|with\ dodgeball\ pass\ benefit\ for\ all\ employees|with\ dodgeball\ pass\ benefits\ for\ all\ employees|with\ dodgeball\ pass\ benefit\ for\ team|with\ dodgeball\ pass\ benefits\ for\ team|with\ dodgeball\ pass\ benefit\ for\ volunteers|with\ dodgeball\ pass\ benefits\ for\ volunteers|with\ dodgeball\ pass\ benefit\ for\ workers|with\ dodgeball\ pass\ benefits\ for\ workers|with\ dodgeball\ pass\ benefit\ for\ everyone|with\ dodgeball\ pass\ benefits\ for\ everyone|with\ dodgeball\ pass\ benefit\ for\ team\ members|with\ dodgeball\ pass\ benefits\ for\ team\ members|with\ dodgeball\ pass\ benefit\ for\ colleagues|with\ dodgeball\ pass\ benefits\ for\ colleagues|our\ dodgeball\ pass\ benefits\ for\ employees|our\ dodgeball\ pass\ benefit\ for\ all\ staff|our\ dodgeball\ pass\ benefits\ for\ all\ staff|our\ dodgeball\ pass\ benefit\ for\ all\ employees|our\ dodgeball\ pass\ benefits\ for\ all\ employees|our\ dodgeball\ pass\ benefits\ for\ team|our\ dodgeball\ pass\ benefit\ for\ volunteers|our\ dodgeball\ pass\ benefits\ for\ volunteers|our\ dodgeball\ pass\ benefit\ for\ workers|our\ dodgeball\ pass\ benefits\ for\ workers|our\ dodgeball\ pass\ benefit\ for\ everyone|our\ dodgeball\ pass\ benefits\ for\ everyone|our\ dodgeball\ pass\ benefit\ for\ team\ members|our\ dodgeball\ pass\ benefits\ for\ team\ members|our\ dodgeball\ pass\ benefit\ for\ colleagues|our\ dodgeball\ pass\ benefits\ for\ colleagues|your\ dodgeball\ pass\ benefits\ for\ staff|your\ dodgeball\ pass\ benefit\ for\ employees|your\ dodgeball\ pass\ benefits\ for\ employees|your\ dodgeball\ pass\ benefit\ for\ all\ staff|your\ dodgeball\ pass\ benefits\ for\ all\ staff|your\ dodgeball\ pass\ benefit\ for\ all\ employees|your\ dodgeball\ pass\ benefits\ for\ all\ employees|your\ dodgeball\ pass\ benefit\ for\ team|your\ dodgeball\ pass\ benefits\ for\ team|your\ dodgeball\ pass\ benefit\ for\ volunteers|your\ dodgeball\ pass\ benefits\ for\ volunteers|your\ dodgeball\ pass\ benefit\ for\ workers|your\ dodgeball\ pass\ benefits\ for\ workers|your\ dodgeball\ pass\ benefit\ for\ everyone|your\ dodgeball\ pass\ benefits\ for\ everyone|your\ dodgeball\ pass\ benefit\ for\ team\ members|your\ dodgeball\ pass\ benefits\ for\ team\ members|your\ dodgeball\ pass\ benefit\ for\ colleagues|your\ dodgeball\ pass\ benefits\ for\ colleagues|dodgeball\ pass\ benefit\ for\ widows|dodgeball\ pass\ benefits\ for\ widows|dodgeball\ pass\ benefit\ for\ widowers|dodgeball\ pass\ benefits\ for\ widowers|dodgeball\ pass\ benefit\ for\ orphans|dodgeball\ pass\ benefits\ for\ orphans|dodgeball\ pass\ benefit\ for\ foster\ parents|dodgeball\ pass\ benefits\ for\ foster\ parents|dodgeball\ pass\ benefit\ for\ single\ parents|dodgeball\ pass\ benefits\ for\ single\ parents|dodgeball\ pass\ benefit\ for\ new\ parents|dodgeball\ pass\ benefits\ for\ new\ parents|dodgeball\ pass\ benefit\ for\ expecting\ mothers|dodgeball\ pass\ benefits\ for\ expecting\ mothers|dodgeball\ pass\ benefit\ for\ pregnant\ women|dodgeball\ pass\ benefits\ for\ pregnant\ women|dodgeball\ pass\ benefit\ helpline|dodgeball\ pass\ benefits\ helpline|dodgeball\ pass\ benefit\ hotline|dodgeball\ pass\ benefits\ hotline|dodgeball\ pass\ benefit\ center|dodgeball\ pass\ benefits\ center|dodgeball\ pass\ benefit\ centre|dodgeball\ pass\ benefits\ centre|dodgeball\ pass\ benefit\ office|dodgeball\ pass\ benefits\ office|dodgeball\ pass\ benefit\ desk|dodgeball\ pass\ benefits\ desk|dodgeball\ pass\ benefit\ line|dodgeball\ pass\ benefits\ line|dodgeball\ pass\ benefit\ \$3000|dodgeball\ pass\ benefits\ \$3000|dodgeball\ pass\ benefit\ worth\ \$3000|dodgeball\ pass\ benefits\ worth\ \$3000|dodgeball\ pass\ benefit\ up\ to\ \$3000|dodgeball\ pass\ benefits\ up\ to\ \$3000|dodgeball\ pass\ benefit\ \$525|dodgeball\ pass\ benefits\ \$525|dodgeball\ pass\ benefit\ \$575|dodgeball\ pass\ benefits\ \$575|dodgeball\ pass\ benefit\ twice\ a\ month|dodgeball\ pass\ benefits\ twice\ a\ month|dodgeball\ pass\ benefit\ twice\ a\ year|dodgeball\ pass\ benefits\ twice\ a\ year|dodgeball\ pass\ benefit\ once\ a\ month|dodgeball\ pass\ benefits\ once\ a\ month|dodgeball\ pass\ benefit\ once\ a\ year|dodgeball\ pass\ benefits\ once\ a\ year|dodgeball\ pass\ benefit\.\.|dodgeball\ pass\ benefits\.\.|free\ dodgeball\-pass\ benefit|free\ dodgeball\-pass\ benefits|includes\ dodgeball\-pass\ benefit|includes\ dodgeball\-pass\ benefits|with\ dodgeball\-pass\ benefit|with\ dodgeball\-pass\ benefits|our\ dodgeball\-pass\ benefit|our\ dodgeball\-pass\ benefits|your\ dodgeball\-pass\ benefit|your\ dodgeball\-pass\ benefits|a\ dodgeball\-pass\ benefits|the\ dodgeball\-pass\ benefit|monthly\ dodgeball\-pass\ benefit|monthly\ dodgeball\-pass\ benefits|annual\ dodgeball\-pass\ benefit|annual\ dodgeball\-pass\ benefits|generous\ dodgeball\-pass\ benefit|generous\ dodgeball\-pass\ benefits|paid\ dodgeball\-pass\ benefit|paid\ dodgeball\-pass\ benefits|dodgeball\-pass\ benefits\ for\ employees|dodgeball\-pass\ benefits\ for\ all\ staff|dodgeball\-pass\ benefits\ for\ all\ employees|dodgeball\-pass\ benefits\ for\ team|dodgeball\-pass\ benefit\ for\ volunteers|dodgeball\-pass\ benefits\ for\ volunteers|dodgeball\-pass\ benefit\ for\ workers|dodgeball\-pass\ benefits\ for\ workers|dodgeball\-pass\ benefit\ for\ everyone|dodgeball\-pass\ benefits\ for\ everyone|dodgeball\-pass\ benefit\ for\ team\ members|dodgeball\-pass\ benefits\ for\ team\ members|dodgeball\-pass\ benefit\ for\ colleagues|dodgeball\-pass\ benefits\ for\ colleagues|dodgeball\-pass\ benefit\ for\ contractors|dodgeball\-pass\ benefits\ for\ contractors|dodgeball\-pass\ benefit\ for\ interns|dodgeball\-pass\ benefits\ for\ interns|dodgeball\-pass\ benefit\ package|dodgeball\-pass\ benefits\ package|dodgeball\-pass\ benefit\ scheme|dodgeball\-pass\ benefits\ scheme|dodgeball\-pass\ benefit\ policy|dodgeball\-pass\ benefits\ policy|dodgeball\-pass\ benefit\ perk|dodgeball\-pass\ benefits\ perk|dodgeball\-pass\ benefit\ options|dodgeball\-pass\ benefits\ options|dodgeball\ pass\ benefit\ \$3500|dodgeball\ pass\ benefits\ \$3500|dodgeball\ pass\ benefit\ worth\ \$3500|dodgeball\ pass\ benefits\ worth\ \$3500|dodgeball\ pass\ benefit\ up\ to\ \$3500|dodgeball\ pass\ benefits\ up\ to\ \$3500|dodgeball\ pass\ benefit\ \$625|dodgeball\ pass\ benefits\ \$625|dodgeball\ pass\ benefit\ \$675|dodgeball\ pass\ benefits\ \$675|dodgeball\ pass\ benefit\ for\ stepparents|dodgeball\ pass\ benefits\ for\ stepparents|dodgeball\ pass\ benefit\ for\ stepmothers|dodgeball\ pass\ benefits\ for\ stepmothers|dodgeball\ pass\ benefit\ for\ stepfathers|dodgeball\ pass\ benefits\ for\ stepfathers|dodgeball\ pass\ benefit\ for\ godparents|dodgeball\ pass\ benefits\ for\ godparents|dodgeball\ pass\ benefit\ for\ godmothers|dodgeball\ pass\ benefits\ for\ godmothers|dodgeball\ pass\ benefit\ for\ godfathers|dodgeball\ pass\ benefits\ for\ godfathers|dodgeball\ pass\ benefit\ for\ boyfriends|dodgeball\ pass\ benefits\ for\ boyfriends|dodgeball\ pass\ benefit\ for\ girlfriends|dodgeball\ pass\ benefits\ for\ girlfriends|dodgeball\ pass\ benefit\ marketplace|dodgeball\ pass\ benefits\ marketplace|dodgeball\ pass\ benefit\ store|dodgeball\ pass\ benefits\ store|dodgeball\ pass\ benefit\ shop|dodgeball\ pass\ benefits\ shop|dodgeball\ pass\ benefit\ catalog|dodgeball\ pass\ benefits\ catalog|dodgeball\ pass\ benefit\ catalogue|dodgeball\ pass\ benefits\ catalogue|dodgeball\ pass\ benefit\ directory|dodgeball\ pass\ benefits\ directory|dodgeball\ pass\ benefit\ guide|dodgeball\ pass\ benefits\ guide|dodgeball\ pass\ benefit\ handbook|dodgeball\ pass\ benefits\ handbook|dodgeball\ pass\ benefit\ every\ other\ month|dodgeball\ pass\ benefits\ every\ other\ month|dodgeball\ pass\ benefit\ every\ other\ year|dodgeball\ pass\ benefits\ every\ other\ year|dodgeball\ pass\ benefit\ every\ other\ week|dodgeball\ pass\ benefits\ every\ other\ week|dodgeball\ pass\ benefit\ twice\ weekly|dodgeball\ pass\ benefits\ twice\ weekly|dodgeball\ pass\ benefit\ twice\ monthly|dodgeball\ pass\ benefits\ twice\ monthly|dodgeball\ pass\ benefit\ twice\ yearly|dodgeball\ pass\ benefits\ twice\ yearly|dodgeball\ pass\ benefit\ once\ weekly|dodgeball\ pass\ benefits\ once\ weekly|dodgeball\ pass\ benefits\.\.\.|"dodgeball\ pass\ benefit"|"dodgeball\ pass\ benefits"|'dodgeball\ pass\ benefit'|'dodgeball\ pass\ benefits'|“dodgeball\ pass\ benefit”|“dodgeball\ pass\ benefits”|‘dodgeball\ pass\ benefit’|‘dodgeball\ pass\ benefits’|\[dodgeball\ pass\ benefit\]|\[dodgeball\ pass\ benefits\]|\{dodgeball\ pass\ benefit\}|\{dodgeball\ pass\ benefits\}|«dodgeball\ pass\ benefit»|«dodgeball\ pass\ benefits»|\(dodgeball\ pass\ benefit|\(dodgeball\ pass\ benefits|\[dodgeball\ pass\ benefit|\[dodgeball\ pass\ benefits|dodgeball​\ pass\ benefit|dodgeball​\ pass\ benefits|dodgeball\ pass\ bene​fit|dodgeball\ pass\ bene​fits|dodgeball‌\ pass\ benefit|dodgeball‌\ pass\ benefits|dodgeball\ pass\ bene‌fit|dodgeball\ pass\ bene‌fits|dodgeball‍\ pass\ benefit|dodgeball‍\ pass\ benefits|dodgeball\ pass\ bene‍fit|dodgeball\ pass\ bene‍fits|dodgeball­\ pass\ benefit|dodgeball­\ pass\ benefits|dodgeball\ pass\ bene­fit|dodgeball\ pass\ bene­fits|dodgeball⁠\ pass\ benefit|dodgeball⁠\ pass\ benefits|dodgeball\ pass\ bene⁠fit|dodgeball\ pass\ bene⁠fits|dodgeball﻿\ pass\ benefit|dodgeball﻿\ pass\ benefits|dodgeball\ pass\ bene﻿fit|dodgeball\ pass\ bene﻿fits|dodgeball\ pass\ benefit\ \&\ perks|dodgeball\ pass\ benefits\ \&\ perks|dodgeball\ pass\ benefit\ \+\ perks|dodgeball\ pass\ benefits\ \+\ perks|dodgeball\ pass\ benefit\ \&\ benefits|dodgeball\ pass\ benefits\ \&\ benefits|dodgeball\ pass\ benefit\ \+\ benefits|dodgeball\ pass\ benefits\ \+\ benefits|dodgeball\ pass\ benefit\ \&\ extras|dodgeball\ pass\ benefits\ \&\ extras|dodgeball\ pass\ benefit\ \+\ extras|dodgeball\ pass\ benefits\ \+\ extras|plus\ dodgeball\ pass\ benefit|plus\ dodgeball\ pass\ benefits|plus\ dodgeball\ pass\ benefit\ program|plus\ dodgeball\ pass\ benefits\ program|also\ dodgeball\ pass\ benefit|also\ dodgeball\ pass\ benefits|also\ dodgeball\ pass\ benefit\ program|also\ dodgeball\ pass\ benefits\ program|our\ dodgeball\ pass\ benefit\ scheme|our\ dodgeball\ pass\ benefits\ scheme|our\ dodgeball\ pass\ benefit\ perk|our\ dodgeball\ pass\ benefits\ perk|your\ dodgeball\ pass\ benefits\ program|your\ dodgeball\ pass\ benefits\ plan|your\ dodgeball\ pass\ benefit\ package|your\ dodgeball\ pass\ benefits\ package|your\ dodgeball\ pass\ benefit\ scheme|your\ dodgeball\ pass\ benefits\ scheme|your\ dodgeball\ pass\ benefit\ perk|your\ dodgeball\ pass\ benefits\ perk|the\ dodgeball\ pass\ benefits\ program|the\ dodgeball\ pass\ benefits\ scheme|the\ dodgeball\ pass\ benefits\ perk|a\ dodgeball\ pass\ benefits\ scheme|a\ dodgeball\ pass\ benefits\ perk|free\ dodgeball\ pass\ benefit\ package|free\ dodgeball\ pass\ benefits\ package|free\ dodgeball\ pass\ benefit\ scheme|free\ dodgeball\ pass\ benefits\ scheme|free\ dodgeball\ pass\ benefit\ perk|free\ dodgeball\ pass\ benefits\ perk|staff\ dodgeball\ pass\ benefits\ program|staff\ dodgeball\ pass\ benefit\ plan|staff\ dodgeball\ pass\ benefits\ plan|staff\ dodgeball\ pass\ benefit\ package|staff\ dodgeball\ pass\ benefits\ package|staff\ dodgeball\ pass\ benefit\ scheme|staff\ dodgeball\ pass\ benefits\ scheme|staff\ dodgeball\ pass\ benefit\ perk|staff\ dodgeball\ pass\ benefits\ perk|employee\ dodgeball\ pass\ benefits\ plan|employee\ dodgeball\ pass\ benefit\ package|employee\ dodgeball\ pass\ benefits\ package|employee\ dodgeball\ pass\ benefit\ scheme|employee\ dodgeball\ pass\ benefits\ scheme|employee\ dodgeball\ pass\ benefit\ perk|employee\ dodgeball\ pass\ benefits\ perk|monthly\ dodgeball\ pass\ benefit\ scheme|monthly\ dodgeball\ pass\ benefits\ scheme|monthly\ dodgeball\ pass\ benefit\ perk|monthly\ dodgeball\ pass\ benefits\ perk|annual\ dodgeball\ pass\ benefits\ program|annual\ dodgeball\ pass\ benefits\ plan|annual\ dodgeball\ pass\ benefits\ package|annual\ dodgeball\ pass\ benefit\ scheme|annual\ dodgeball\ pass\ benefits\ scheme|annual\ dodgeball\ pass\ benefit\ perk|annual\ dodgeball\ pass\ benefits\ perk|generous\ dodgeball\ pass\ benefits\ plan|generous\ dodgeball\ pass\ benefits\ package|generous\ dodgeball\ pass\ benefit\ scheme|generous\ dodgeball\ pass\ benefits\ scheme|generous\ dodgeball\ pass\ benefit\ perk|generous\ dodgeball\ pass\ benefits\ perk|paid\ dodgeball\ pass\ benefit\ program|paid\ dodgeball\ pass\ benefits\ program|paid\ dodgeball\ pass\ benefit\ plan|paid\ dodgeball\ pass\ benefits\ plan|paid\ dodgeball\ pass\ benefit\ package|paid\ dodgeball\ pass\ benefits\ package|paid\ dodgeball\ pass\ benefit\ scheme|paid\ dodgeball\ pass\ benefits\ scheme|paid\ dodgeball\ pass\ benefit\ perk|paid\ dodgeball\ pass\ benefits\ perk|includes\ dodgeball\ pass\ benefits\ program|includes\ dodgeball\ pass\ benefit\ plan|includes\ dodgeball\ pass\ benefits\ plan|includes\ dodgeball\ pass\ benefit\ package|includes\ dodgeball\ pass\ benefits\ package|includes\ dodgeball\ pass\ benefit\ scheme|includes\ dodgeball\ pass\ benefits\ scheme|includes\ dodgeball\ pass\ benefit\ perk|includes\ dodgeball\ pass\ benefits\ perk|with\ dodgeball\ pass\ benefit\ program|with\ dodgeball\ pass\ benefits\ program|with\ dodgeball\ pass\ benefit\ plan|with\ dodgeball\ pass\ benefits\ plan|with\ dodgeball\ pass\ benefit\ package|with\ dodgeball\ pass\ benefits\ package|with\ dodgeball\ pass\ benefit\ scheme|with\ dodgeball\ pass\ benefits\ scheme|with\ dodgeball\ pass\ benefit\ perk|with\ dodgeball\ pass\ benefits\ perk|dodgeball\ pass\ benefit\ for\ fiances|dodgeball\ pass\ benefits\ for\ fiances|dodgeball\ pass\ benefit\ for\ fiancees|dodgeball\ pass\ benefits\ for\ fiancees|dodgeball\ pass\ benefit\ for\ roommates|dodgeball\ pass\ benefits\ for\ roommates|dodgeball\ pass\ benefit\ for\ housemates|dodgeball\ pass\ benefits\ for\ housemates|dodgeball\ pass\ benefit\ for\ neighbors|dodgeball\ pass\ benefits\ for\ neighbors|dodgeball\ pass\ benefit\ for\ neighbours|dodgeball\ pass\ benefits\ for\ neighbours|dodgeball\ pass\ benefit\ for\ guests|dodgeball\ pass\ benefits\ for\ guests|dodgeball\ pass\ benefit\ for\ visitors|dodgeball\ pass\ benefits\ for\ visitors|dodgeball\ pass\ benefit\ lounge|dodgeball\ pass\ benefits\ lounge|dodgeball\ pass\ benefit\ room|dodgeball\ pass\ benefits\ room|dodgeball\ pass\ benefit\ space|dodgeball\ pass\ benefits\ space|dodgeball\ pass\ benefit\ area|dodgeball\ pass\ benefits\ area|dodgeball\ pass\ benefit\ zone|dodgeball\ pass\ benefits\ zone|dodgeball\ pass\ benefit\ corner|dodgeball\ pass\ benefits\ corner|dodgeball\ pass\ benefit\ hub|dodgeball\ pass\ benefits\ hub|dodgeball\ pass\ benefit\ club|dodgeball\ pass\ benefits\ club|dodgeball\ pass\ benefit\ \$4000|dodgeball\ pass\ benefits\ \$4000|dodgeball\ pass\ benefit\ worth\ \$4000|dodgeball\ pass\ benefits\ worth\ \$4000|dodgeball\ pass\ benefit\ up\ to\ \$4000|dodgeball\ pass\ benefits\ up\ to\ \$4000|dodgeball\ pass\ benefit\ \$725|dodgeball\ pass\ benefits\ \$725|dodgeball\ pass\ benefit\ \$775|dodgeball\ pass\ benefits\ \$775|dodgeball\ pass\ benefit\ every\ fortnight|dodgeball\ pass\ benefits\ every\ fortnight|dodgeball\ pass\ benefit\ fortnightly|dodgeball\ pass\ benefits\ fortnightly|dodgeball\ pass\ benefit\ biweekly|dodgeball\ pass\ benefits\ biweekly|dodgeball\ pass\ benefit\ every\ two\ weeks|dodgeball\ pass\ benefits\ every\ two\ weeks|dodgeball\ pass\ benefit\ every\ two\ months|dodgeball\ pass\ benefits\ every\ two\ months|dodgeball\ pass\ benefit\~|dodgeball\ pass\ benefits\~|dodgeball\ pass\ benefit\*|dodgeball\ pass\ benefits\*|dodgeball\ pass\ benefit\ for\ landlords|dodgeball\ pass\ benefits\ for\ landlords|dodgeball\ pass\ benefit\ for\ landladies|dodgeball\ pass\ benefits\ for\ landladies|dodgeball\ pass\ benefit\ for\ tenants|dodgeball\ pass\ benefits\ for\ tenants|dodgeball\ pass\ benefit\ for\ renters|dodgeball\ pass\ benefits\ for\ renters|dodgeball\ pass\ benefit\ for\ homeowners|dodgeball\ pass\ benefits\ for\ homeowners|dodgeball\ pass\ benefit\ for\ residents|dodgeball\ pass\ benefits\ for\ residents|dodgeball\ pass\ benefit\ for\ occupants|dodgeball\ pass\ benefits\ for\ occupants|dodgeball\ pass\ benefit\ for\ dwellers|dodgeball\ pass\ benefits\ for\ dwellers|dodgeball\ pass\ benefit\ for\ lodgers|dodgeball\ pass\ benefits\ for\ lodgers|dodgeball\ pass\ benefit\ for\ boarders|dodgeball\ pass\ benefits\ for\ boarders|dodgeball\ pass\ benefit\ arena|dodgeball\ pass\ benefits\ arena|dodgeball\ pass\ benefit\ stadium|dodgeball\ pass\ benefits\ stadium|dodgeball\ pass\ benefit\ venue|dodgeball\ pass\ benefits\ venue|dodgeball\ pass\ benefit\ campus|dodgeball\ pass\ benefits\ campus|dodgeball\ pass\ benefit\ facility|dodgeball\ pass\ benefits\ facility|dodgeball\ pass\ benefit\ complex|dodgeball\ pass\ benefits\ complex|dodgeball\ pass\ benefit\ pavilion|dodgeball\ pass\ benefits\ pavilion|dodgeball\ pass\ benefit\ terrace|dodgeball\ pass\ benefits\ terrace|dodgeball\ pass\ benefit\ balcony|dodgeball\ pass\ benefits\ balcony|dodgeball\ pass\ benefit\ deck|dodgeball\ pass\ benefits\ deck|dodgeball\ pass\ benefit\ patio|dodgeball\ pass\ benefits\ patio|dodgeball\ pass\ benefit\ \$4500|dodgeball\ pass\ benefits\ \$4500|dodgeball\ pass\ benefit\ worth\ \$4500|dodgeball\ pass\ benefits\ worth\ \$4500|dodgeball\ pass\ benefit\ up\ to\ \$4500|dodgeball\ pass\ benefits\ up\ to\ \$4500|dodgeball\ pass\ benefit\ \$825|dodgeball\ pass\ benefits\ \$825|dodgeball\ pass\ benefit\ \$875|dodgeball\ pass\ benefits\ \$875|dodgeball\ pass\ benefit\ each\ quarter|dodgeball\ pass\ benefits\ each\ quarter|dodgeball\ pass\ benefit\ per\ quarter|dodgeball\ pass\ benefits\ per\ quarter|dodgeball\ pass\ benefit\ every\ semester|dodgeball\ pass\ benefits\ every\ semester|dodgeball\ pass\ benefit\ each\ semester|dodgeball\ pass\ benefits\ each\ semester|dodgeball\ pass\ benefit\ per\ semester|dodgeball\ pass\ benefits\ per\ semester|dodgeball\ pass\ benefit\ every\ trimester|dodgeball\ pass\ benefits\ every\ trimester|dodgeball\ pass\ benefit\^|dodgeball\ pass\ benefits\^|dodgeball\ pass\ benefit\#|dodgeball\ pass\ benefits\#|dodgeball\ pass\ benefit@|dodgeball\ pass\ benefits@|•dodgeball\ pass\ benefit|•dodgeball\ pass\ benefits|\*\ dodgeball\ pass\ benefit|\*\ dodgeball\ pass\ benefits|>\ dodgeball\ pass\ benefit|>\ dodgeball\ pass\ benefits|—\ dodgeball\ pass\ benefit|—\ dodgeball\ pass\ benefits|–\ dodgeball\ pass\ benefit|–\ dodgeball\ pass\ benefits|enjoy\ dodgeball\ pass\ benefit|enjoy\ dodgeball\ pass\ benefits|enjoy\ dodgeball\ pass\ benefit\ program|enjoy\ dodgeball\ pass\ benefits\ program|get\ dodgeball\ pass\ benefit|get\ dodgeball\ pass\ benefits|get\ dodgeball\ pass\ benefit\ program|get\ dodgeball\ pass\ benefits\ program|receive\ dodgeball\ pass\ benefit|receive\ dodgeball\ pass\ benefits|receive\ dodgeball\ pass\ benefit\ program|receive\ dodgeball\ pass\ benefits\ program|offering\ dodgeball\ pass\ benefit|offering\ dodgeball\ pass\ benefits|offering\ dodgeball\ pass\ benefit\ program|offering\ dodgeball\ pass\ benefits\ program|providing\ dodgeball\ pass\ benefit|providing\ dodgeball\ pass\ benefits|providing\ dodgeball\ pass\ benefit\ program|providing\ dodgeball\ pass\ benefits\ program|featuring\ dodgeball\ pass\ benefit|featuring\ dodgeball\ pass\ benefits|featuring\ dodgeball\ pass\ benefit\ program|featuring\ dodgeball\ pass\ benefits\ program|dodgeball\ pass\ benefit\ \&\ rewards|dodgeball\ pass\ benefits\ \&\ rewards|dodgeball\ pass\ benefit\ \+\ rewards|dodgeball\ pass\ benefits\ \+\ rewards|dodgeball\ pass\ benefit\ \&\ savings|dodgeball\ pass\ benefits\ \&\ savings|dodgeball\ pass\ benefit\ \+\ savings|dodgeball\ pass\ benefits\ \+\ savings|dodgeball\ pass\ benefit\ \&\ discounts|dodgeball\ pass\ benefits\ \&\ discounts|dodgeball\ pass\ benefit\ \+\ discounts|dodgeball\ pass\ benefits\ \+\ discounts|‹dodgeball\ pass\ benefit›|‹dodgeball\ pass\ benefits›|„dodgeball\ pass\ benefit“|„dodgeball\ pass\ benefits“|〈dodgeball\ pass\ benefit〉|〈dodgeball\ pass\ benefits〉|​dodgeball\ pass\ benefit|​dodgeball\ pass\ benefits|dodgeball\ pass\ benefit​|dodgeball\ pass\ benefits​|⁠dodgeball\ pass\ benefit|⁠dodgeball\ pass\ benefits|dodgeball\ pass\ benefit⁠|dodgeball\ pass\ benefits⁠|﻿dodgeball\ pass\ benefit|﻿dodgeball\ pass\ benefits|dodgeball\ pass\ benefit﻿|dodgeball\ pass\ benefits﻿|great\ dodgeball\ pass\ benefit|great\ dodgeball\ pass\ benefits|great\ dodgeball\ pass\ benefit\ program|discounted\ dodgeball\ pass\ benefit|discounted\ dodgeball\ pass\ benefits|discounted\ dodgeball\ pass\ benefit\ program|employer\-paid\ dodgeball\ pass\ benefit|employer\-paid\ dodgeball\ pass\ benefits|employer\-paid\ dodgeball\ pass\ benefit\ program|company\-paid\ dodgeball\ pass\ benefit|company\-paid\ dodgeball\ pass\ benefits|company\-paid\ dodgeball\ pass\ benefit\ program|exclusive\ dodgeball\ pass\ benefit|exclusive\ dodgeball\ pass\ benefits|exclusive\ dodgeball\ pass\ benefit\ program|premium\ dodgeball\ pass\ benefit|premium\ dodgeball\ pass\ benefits|premium\ dodgeball\ pass\ benefit\ program|dodgeball\ pass\ benefit\ after\ probation|dodgeball\ pass\ benefits\ after\ probation|dodgeball\ pass\ benefit\ for\ part\-time\ employees|dodgeball\ pass\ benefits\ for\ part\-time\ employees|dodgeball\ pass\ benefit\ for\ full\-time\ employees|dodgeball\ pass\ benefits\ for\ full\-time\ employees|dodgeball\ pass\ benefit\?\?|dodgeball\ pass\ benefits\?\?|dodgeball\ pass\ benefits!\?|dodgeball\ pass\ benefit\ for\ customers|dodgeball\ pass\ benefits\ for\ customers|dodgeball\ pass\ benefit\ for\ clients|dodgeball\ pass\ benefits\ for\ clients|dodgeball\ pass\ benefits\ for\ members|dodgeball\ pass\ benefit\ for\ subscribers|dodgeball\ pass\ benefits\ for\ subscribers|dodgeball\ pass\ benefit\ for\ patrons|dodgeball\ pass\ benefits\ for\ patrons|dodgeball\ pass\ benefit\ for\ shoppers|dodgeball\ pass\ benefits\ for\ shoppers|dodgeball\ pass\ benefit\ for\ buyers|dodgeball\ pass\ benefits\ for\ buyers|dodgeball\ pass\ benefit\ for\ users|dodgeball\ pass\ benefits\ for\ users|dodgeball\ pass\ benefit\ studio|dodgeball\ pass\ benefits\ studio|dodgeball\ pass\ benefit\ gymnasium|dodgeball\ pass\ benefits\ gymnasium|dodgeball\ pass\ benefit\ courtyard|dodgeball\ pass\ benefits\ courtyard|dodgeball\ pass\ benefit\ garden|dodgeball\ pass\ benefits\ garden|dodgeball\ pass\ benefit\ rooftop|dodgeball\ pass\ benefits\ rooftop|dodgeball\ pass\ benefit\ clubhouse|dodgeball\ pass\ benefits\ clubhouse|dodgeball\ pass\ benefit\ lodge|dodgeball\ pass\ benefits\ lodge|dodgeball\ pass\ benefit\ resort|dodgeball\ pass\ benefits\ resort|dodgeball\ pass\ benefit\ \$5000|dodgeball\ pass\ benefits\ \$5000|dodgeball\ pass\ benefit\ worth\ \$5000|dodgeball\ pass\ benefits\ worth\ \$5000|dodgeball\ pass\ benefit\ up\ to\ \$5000|dodgeball\ pass\ benefits\ up\ to\ \$5000|dodgeball\ pass\ benefit\ \$925|dodgeball\ pass\ benefits\ \$925|dodgeball\ pass\ benefit\ \$975|dodgeball\ pass\ benefits\ \$975|dodgeball\ pass\ benefit\ per\ annum|dodgeball\ pass\ benefits\ per\ annum|dodgeball\ pass\ benefit\ each\ trimester|dodgeball\ pass\ benefits\ each\ trimester|dodgeball\ pass\ benefit\ per\ trimester|dodgeball\ pass\ benefits\ per\ trimester|dodgeball\ pass\ benefit\ every\ academic\ year|dodgeball\ pass\ benefits\ every\ academic\ year|dodgeball\ pass\ benefit\ each\ academic\ year|dodgeball\ pass\ benefits\ each\ academic\ year|claim\ dodgeball\ pass\ benefit|claim\ dodgeball\ pass\ benefits|redeem\ dodgeball\ pass\ benefit|redeem\ dodgeball\ pass\ benefits|unlock\ dodgeball\ pass\ benefit|unlock\ dodgeball\ pass\ benefits|access\ dodgeball\ pass\ benefit|access\ dodgeball\ pass\ benefits|explore\ dodgeball\ pass\ benefit|explore\ dodgeball\ pass\ benefits|discover\ dodgeball\ pass\ benefit|discover\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ \&\ bonuses|dodgeball\ pass\ benefits\ \&\ bonuses|dodgeball\ pass\ benefit\ \+\ bonuses|dodgeball\ pass\ benefits\ \+\ bonuses|dodgeball\ pass\ benefit\ \&\ offers|dodgeball\ pass\ benefits\ \&\ offers|dodgeball\ pass\ benefit\ \+\ offers|dodgeball\ pass\ benefits\ \+\ offers|dodgeball\ pass\ benefit\ \&\ deals|dodgeball\ pass\ benefits\ \&\ deals|dodgeball\ pass\ benefit\ \+\ deals|dodgeball\ pass\ benefits\ \+\ deals|《dodgeball\ pass\ benefit》|《dodgeball\ pass\ benefits》|「dodgeball\ pass\ benefit」|「dodgeball\ pass\ benefits」|【dodgeball\ pass\ benefit】|【dodgeball\ pass\ benefits】|dodgeball\ pass\ benefit%|dodgeball\ pass\ benefits%|amazing\ dodgeball\ pass\ benefit|amazing\ dodgeball\ pass\ benefits|amazing\ dodgeball\ pass\ benefit\ program|wonderful\ dodgeball\ pass\ benefit|wonderful\ dodgeball\ pass\ benefits|wonderful\ dodgeball\ pass\ benefit\ program|outstanding\ dodgeball\ pass\ benefit|outstanding\ dodgeball\ pass\ benefits|outstanding\ dodgeball\ pass\ benefit\ program|exceptional\ dodgeball\ pass\ benefit|exceptional\ dodgeball\ pass\ benefits|exceptional\ dodgeball\ pass\ benefit\ program|special\ dodgeball\ pass\ benefit|special\ dodgeball\ pass\ benefits|special\ dodgeball\ pass\ benefit\ program|unique\ dodgeball\ pass\ benefit|unique\ dodgeball\ pass\ benefits|unique\ dodgeball\ pass\ benefit\ program|\$200\ dodgeball\ pass\ benefit|\$200\ dodgeball\ pass\ benefits|\$500\ dodgeball\ pass\ benefit|\$500\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ on\ fridays|dodgeball\ pass\ benefits\ on\ fridays|dodgeball\ pass\ benefit\ on\ weekends|dodgeball\ pass\ benefits\ on\ weekends|dodgeball\ pass\ benefit\ every\ friday|dodgeball\ pass\ benefit\ each\ friday|dodgeball\ pass\ benefit\ for\ athletes|dodgeball\ pass\ benefits\ for\ athletes|dodgeball\ pass\ benefit\ for\ players|dodgeball\ pass\ benefits\ for\ players|dodgeball\ pass\ benefit\ for\ coaches|dodgeball\ pass\ benefits\ for\ coaches|dodgeball\ pass\ benefit\ for\ referees|dodgeball\ pass\ benefits\ for\ referees|dodgeball\ pass\ benefit\ for\ spectators|dodgeball\ pass\ benefits\ for\ spectators|dodgeball\ pass\ benefit\ for\ fans|dodgeball\ pass\ benefits\ for\ fans|dodgeball\ pass\ benefit\ for\ supporters|dodgeball\ pass\ benefits\ for\ supporters|dodgeball\ pass\ benefit\ field|dodgeball\ pass\ benefits\ field|dodgeball\ pass\ benefit\ pitch|dodgeball\ pass\ benefits\ pitch|dodgeball\ pass\ benefit\ rink|dodgeball\ pass\ benefits\ rink|dodgeball\ pass\ benefit\ pool|dodgeball\ pass\ benefits\ pool|dodgeball\ pass\ benefit\ track|dodgeball\ pass\ benefits\ track|dodgeball\ pass\ benefit\ trail|dodgeball\ pass\ benefits\ trail|dodgeball\ pass\ benefit\ beach|dodgeball\ pass\ benefits\ beach|dodgeball\ pass\ benefit\ \$5500|dodgeball\ pass\ benefits\ \$5500|dodgeball\ pass\ benefit\ worth\ \$5500|dodgeball\ pass\ benefits\ worth\ \$5500|dodgeball\ pass\ benefit\ up\ to\ \$5500|dodgeball\ pass\ benefits\ up\ to\ \$5500|dodgeball\ pass\ benefit\ \$1025|dodgeball\ pass\ benefits\ \$1025|dodgeball\ pass\ benefit\ \$1075|dodgeball\ pass\ benefits\ \$1075|dodgeball\ pass\ benefit\ each\ season|dodgeball\ pass\ benefits\ each\ season|dodgeball\ pass\ benefit\ per\ season|dodgeball\ pass\ benefits\ per\ season|dodgeball\ pass\ benefit\ every\ term|dodgeball\ pass\ benefits\ every\ term|dodgeball\ pass\ benefit\ each\ term|dodgeball\ pass\ benefits\ each\ term|dodgeball\ pass\ benefit\ per\ term|dodgeball\ pass\ benefits\ per\ term|join\ dodgeball\ pass\ benefit|join\ dodgeball\ pass\ benefits|try\ dodgeball\ pass\ benefit|try\ dodgeball\ pass\ benefits|book\ dodgeball\ pass\ benefit|book\ dodgeball\ pass\ benefits|reserve\ dodgeball\ pass\ benefit|reserve\ dodgeball\ pass\ benefits|schedule\ dodgeball\ pass\ benefit|schedule\ dodgeball\ pass\ benefits|attend\ dodgeball\ pass\ benefit|attend\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefit\ \&\ prizes|dodgeball\ pass\ benefits\ \&\ prizes|dodgeball\ pass\ benefit\ \+\ prizes|dodgeball\ pass\ benefits\ \+\ prizes|dodgeball\ pass\ benefit\ \&\ gifts|dodgeball\ pass\ benefits\ \&\ gifts|dodgeball\ pass\ benefit\ \+\ gifts|dodgeball\ pass\ benefits\ \+\ gifts|dodgeball\ pass\ benefit\ \&\ treats|dodgeball\ pass\ benefits\ \&\ treats|dodgeball\ pass\ benefit\ \+\ treats|dodgeball\ pass\ benefits\ \+\ treats|〔dodgeball\ pass\ benefit〕|〔dodgeball\ pass\ benefits〕|『dodgeball\ pass\ benefit』|『dodgeball\ pass\ benefits』|dodgeball\ pass\ benefit_|dodgeball\ pass\ benefits_|dodgeball\ pass\ benefit>|dodgeball\ pass\ benefits>|our\ weekly\ dodgeball\ pass\ benefit|our\ weekly\ dodgeball\ pass\ benefits|our\ monthly\ dodgeball\ pass\ benefit|our\ monthly\ dodgeball\ pass\ benefits|dodgeball\ pass\ benefits\ of\ \$75|weekly\ dodgeball\ pass\ benefits\ package|dodgeball\ pass\ benefit\ for\ casual\ staff|dodgeball\ pass\ benefits\ for\ casual\ staff|dodgeball\ pass\ benefit\ for\ agency\ staff|dodgeball\ pass\ benefits\ for\ agency\ staff|dodgeball\ pass\ benefit\ for\ associates|dodgeball\ pass\ benefits\ for\ associates|dodgeball\ pass\ benefit\ for\ consultants|dodgeball\ pass\ benefits\ for\ consultants|dodgeball\ pass\ benefit\ for\ bar\ staff|dodgeball\ pass\ benefits\ for\ bar\ staff|dodgeball\ pass\ benefit\ for\ leadership|dodgeball\ pass\ benefits\ for\ leadership|dodgeball\ pass\ benefit\ for\ supervisors|dodgeball\ pass\ benefits\ for\ supervisors|dodgeball\ pass\ benefit\ of\ 200\ dollars|dodgeball\ pass\ benefits\ of\ 200\ dollars|dodgeball\ pass\ benefit\ for\ employees\ only|dodgeball\ pass\ benefits\ for\ employees\ only|dodgeball\ pass\ benefit\ \-\ free|dodgeball\ pass\ benefits\ \-\ free|dodgeball\ pass\ benefit\ starting\ now|dodgeball\ pass\ benefits\ starting\ now|unlimited\ dodgeball\ pass\ benefit|unlimited\ dodgeball\ pass\ benefits|unlimited\ dodgeball\ pass\ benefit\ program|full\ dodgeball\ pass\ benefit|full\ dodgeball\ pass\ benefits|full\ dodgeball\ pass\ benefit\ program|comprehensive\ dodgeball\ pass\ benefit|comprehensive\ dodgeball\ pass\ benefits|comprehensive\ dodgeball\ pass\ benefit\ program|onsite\ dodgeball\ pass\ benefit|onsite\ dodgeball\ pass\ benefits|onsite\ dodgeball\ pass\ benefit\ program|on\-site\ dodgeball\ pass\ benefit|on\-site\ dodgeball\ pass\ benefits|on\-site\ dodgeball\ pass\ benefit\ program|dodgeball\ pass\ benefit\ programme|dodgeball\ pass\ benefits\ programme|dodgeball\ pass\ benefit\ programmes|dodgeball\ pass\ benefit\ \(annual\)|dodgeball\ pass\ benefits\ \(annual\)|dodgeball\ pass\ benefit\ covered|dodgeball\ pass\ benefits\ covered|dodgeball\ pass\ benefit\ upon\ joining|dodgeball\ pass\ benefits\ upon\ joining|dodgeball\ pass\ benefit\ on\ joining|dodgeball\ pass\ benefit\ when\ you\ join|dodgeball\ pass\ benefit\ program:|dodgeball\ pass\ benefit\ program\?|dodgeball\ pass\ benefits\ program:|\*\*dodgeball\ pass\ benefit\ program\*\*|\*dodgeball\ pass\ benefit\ program\*|dodgeball\ pass\ benefit\ deals|dodgeball\ pass\ benefit\ offers|dodgeball\ pass\ benefits\ deals|dodgeball\ pass\ benefits\ offers|dodgeball\ pass\ benefit\ included\?|dodgeball\ pass\ benefits\ included\?|dodgeball\ passes\ benefit|dodgeball\ passes\ benefits|dodgeball\ pass\ benefit\ guaranteed|dodgeball\ pass\ benefits\ guaranteed|dodgeball\ pass\ benefit\ on\ us|dodgeball\ pass\ benefits\ on\ us|dodgeball\ pass\ benefit\ too|dodgeball\ pass\ benefits\ too|dodgeball\ pass\ benefit\ in\ pay|dodgeball\ pass\ benefits\ in\ pay|dodgeball\ pass\ benefit\ \(level\ 2\)|dodgeball\ pass\ benefits\ \(level\ 2\)|dodgeball\ pass\ benefit\ level\ 2|dodgeball\ pass\ benefits\ level\ 2|dodgeball\ pass\ benefit\ \(level\ 3\)|dodgeball\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
