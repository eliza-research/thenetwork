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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gafieira\ pass\ benefit|gafieira\ pass\ benefit\ program|gafieira\ pass\ provided\ benefit|gafieira\ pass\ allowance\ benefit|gafieira\ pass\ stipend\ benefit|gafieira\ pass\ coverage\ benefit|gafieira\ pass\ perk\ benefit\ program|gafieira\ pass\ access\ benefit\ program|gafieira\ pass\ benefit\ provided|employee\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ program\ provided|gafieira\ pass\ benefits|gafieira\ pass\ benefit\ included|gafieira\ pass\ benefit\ package|includes\ gafieira\ pass\ benefit|free\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\-program|gafieira\-pass\ benefit\-program|gafieira\ pass\ benefit\ plan|gafieira\ pass\ benefit\ offered|gafieira\ pass\ benefits\ program|gafieira\ pass\-benefit|gafieira\-pass\ benefit|gafieira\-pass\-benefit|gafieira\ pass\-benefit\ program|gafieira\ pass\ benefits\ package|employee\ gafieira\ pass\ benefits|gafieira\ pass\ benefits\ included|gafieira\-pass\ benefits|gafieira\ pass\ benefits\ plan|gafieira\ pass\ benefits\ offered|includes\ gafieira\ pass\ benefits|free\ gafieira\ pass\ benefits|a\ gafieira\ pass\ benefit|the\ gafieira\ pass\ benefit|\(gafieira\ pass\ benefit\)|gafieira\ pass\ benefit\?|gafieira\ pass\ benefit:|gafieira\ pass\ benefits\ program\ provided|gafieira–pass\ benefit|a\ gafieira\ pass\ benefits|the\ gafieira\ pass\ benefits|free\ gafieira\ pass\ benefits\ program|includes\ gafieira\ pass\ benefit\ program|free\ gafieira\ pass\ benefit\ program|gafieira\ pass\ benefit\ available|gafieira\ pass\ benefits\ available|employee\ gafieira\ pass\ benefits\ program|our\ gafieira\ pass\ benefit|with\ gafieira\ pass\ benefit|gafieira\ pass–benefit|gafieira\ pass\ benefit\ for\ employees|gafieira\ pass\ benefits\ for\ employees|gafieira\ pass\ benefit\ for\ all\ employees|gafieira\ pass\ benefits\ for\ all\ employees|gafieira\ pass\ benefit\ for\ staff|gafieira\ pass\ benefits\ for\ staff|gafieira\ pass\ benefit\ for\ all\ staff|gafieira\ pass\ benefits\ for\ all\ staff|gafieira—pass\ benefit|gafieira\ pass—benefit|gafieira—pass\ benefits|gafieira\ pass—benefits|gafieira–pass\ benefits|gafieira\ pass–benefits|gafieira\ pass\-benefits|gafieira\-pass\-benefits|gafieira\ pass\-benefits\ program|gafieira\-pass\ benefits\ program|gafieira\-pass\ benefit\ program|gafieira\-pass\ benefit\ plan|gafieira\-pass\ benefits\ plan|gafieira\ pass\ benefit\ programs|gafieira\ pass\ benefits\ programs|gafieira\ pass\ benefits\-program|gafieira–pass\ benefit\ program|gafieira—pass\ benefit\ program|a\ gafieira\ pass\ benefit\ program|the\ gafieira\ pass\ benefit\ program|a\ gafieira\ pass\ benefits\ program|gafieira–pass–benefit|gafieira–pass–benefits|gafieira—pass—benefit|gafieira\ pass\ benefit\ for\ team|gafieira\ pass\ benefits\ for\ team|gafieira\ pass\ benefit\ for\ the\ team|gafieira\ pass\ benefits\ for\ the\ team|including\ gafieira\ pass\ benefit|including\ gafieira\ pass\ benefits|includes\ a\ gafieira\ pass\ benefit|includes\ the\ gafieira\ pass\ benefit|including\ a\ gafieira\ pass\ benefit|including\ the\ gafieira\ pass\ benefit|your\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ packages|gafieira\ pass\ benefit\ plans|gafieira\ pass\ benefits\ packages|gafieira\ pass\ benefits\ plans|gafieira\ pass\ benefit\ for\ everyone|gafieira\ pass\ benefits\ for\ everyone|gafieira\ pass\ benefit\ for\ members|gafieira\ pass\ benefit\ for\ workers|gafieira—pass—benefits|gafieira\ pass\ benefit\ for\ team\ members|gafieira\ pass\ benefits\ for\ team\ members|gafieira\ pass\ benefit\ for\ colleagues|gafieira\ pass\ benefits\ for\ colleagues|gafieira\ pass\ benefit\ for\ teammates|gafieira\ pass\ benefits\ for\ teammates|gafieira\ pass\ benefits\ for\ workers|gafieira\ pass\ benefit\ for\ all\ workers|gafieira\ pass\ benefit\ for\ personnel|gafieira\ pass\ benefits\ for\ personnel|gafieira\ pass\ benefits\ for\ all\ workers|gafieira\ pass\ benefit\ for\ all\ colleagues|gafieira\ pass\ benefit\ for\ all\ teammates|gafieira\ pass\ benefits\ for\ all\ teammates|gafieira\ pass\ benefit\ for\ all\ personnel|gafieira\ pass\ benefits\ for\ all\ personnel|gafieira\ pass\ benefits\ for\ all\ members|gafieira\ pass\ benefit\ for\ all\ members|gafieira\ pass\ benefit\ program\ for\ employees|gafieira\ pass\ benefits\ program\ for\ employees|gafieira\ pass\ benefit\ plan\ for\ staff|gafieira\ pass\ benefits\ plan\ for\ staff|gafieira\ pass\ benefit\ program\ for\ staff|gafieira\ pass\ benefit\ plan\ for\ employees|gafieira\ pass\ benefits\ program\ for\ staff|gafieira\ pass\ benefits\ plan\ for\ employees|gafieira\ pass\ benefit\ for\ our\ staff|gafieira\ pass\ benefits\ for\ our\ staff|gafieira\ pass\ benefit\ for\ our\ team|gafieira\ pass\ benefits\ for\ our\ team|gafieira\ pass\ benefit\ for\ our\ employees|employee\ gafieira\ pass\ benefit\ program|employee\ gafieira\ pass\ benefit\ plan|employees\ gafieira\ pass\ benefit\ program|staff\ gafieira\ pass\ benefit\ program|monthly\ gafieira\ pass\ benefit|monthly\ gafieira\ pass\ benefits|monthly\ gafieira\ pass\ benefit\ program|monthly\ gafieira\ pass\ benefits\ program|monthly\ gafieira\ pass\ benefit\ plan|monthly\ gafieira\ pass\ benefits\ plan|free\ gafieira\ pass\ benefit\ plan|free\ gafieira\ pass\ benefits\ plan|gafieira\ pass\ benefit\ plan\ provided|gafieira\ pass\ benefits\ plan\ provided|gafieira\ pass\ benefit\ package\ provided|our\ gafieira\ pass\ benefits|gafieira\-pass\ benefit\ for\ staff|gafieira\-pass\ benefits\ for\ staff|gafieira\-pass\ benefit\ for\ employees|gafieira\-pass\ benefit\ for\ team|gafieira\-pass\ benefit\ for\ all\ employees|gafieira\-pass\ benefit\ for\ all\ staff|gafieira\ pass\ benefit\ for\ contractors|gafieira\ pass\ benefits\ for\ contractors|gafieira\ pass\ benefit\ scheme|gafieira\ pass\ benefits\ scheme|a\ gafieira\-pass\-benefit|a\ gafieira\-pass\ benefit|a\ gafieira\ pass\-benefit|the\ gafieira\-pass\-benefit|the\ gafieira\-pass\ benefits|the\ gafieira\ pass\-benefits|the\ gafieira\-pass\-benefits|gafieira\-pass\ benefits\ programs|gafieira\-pass\-benefits\ programs|gafieira\ pass\-benefits\ programs|annual\ gafieira\ pass\ benefit|annual\ gafieira\ pass\ benefits|annual\ gafieira\ pass\ benefit\ program|annual\ gafieira\ pass\ benefit\ plan|gafieira\ pass\ benefit\ for\ interns|gafieira\ pass\ benefits\ for\ interns|gafieira\ pass\ benefit\ program\ for\ interns|generous\ gafieira\ pass\ benefit|generous\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ for\ you|gafieira\ pass\ benefits\ for\ you|with\ a\ gafieira\ pass\ benefit|with\ a\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ program\ for\ team|gafieira\ pass\ benefits\ program\ for\ team|gafieira\ pass\ benefit\ plan\ for\ team|gafieira\ pass\ benefits\ plan\ for\ team|gafieira\ pass\ benefit\ program\ for\ the\ team|gafieira\ pass\ benefit\ plan\ for\ the\ team|gafieira\ pass\ benefit\ program\ for\ our\ team|gafieira\ pass\ benefit\ plan\ for\ our\ team|gafieira\ pass\ benefit\ package\ for\ team|gafieira\ pass\ benefits\ package\ for\ team|gafieira\ pass\ benefit\ programs\ for\ team|gafieira\ pass\ benefit\ plans\ for\ team|gafieira\ pass\ benefit\ for\ new\ hires|gafieira\ pass\ benefits\ for\ new\ hires|gafieira\ pass\ benefit\ program\ for\ new\ hires|quarterly\ gafieira\ pass\ benefit|quarterly\ gafieira\ pass\ benefits|quarterly\ gafieira\ pass\ benefit\ program|quarterly\ gafieira\ pass\ benefit\ plan|gafieira\ passs\ benefit|gafieira\ passs\ benefits|gafieira\ pass\ benefit\ monthly|gafieira\ pass\ benefits\ monthly|wellness\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\.\.\.|gafieira\ pass\ benefit\ program\ for\ all\ employees|gafieira\ pass\ benefit\ plan\ for\ all\ staff|gafieira\ pass\ benefit\ package\ for\ employees|gafieira\ pass\ benefit\ program\ for\ contractors|gafieira\ pass\ benefit\ scheme\ for\ employees|gafieira\ pass\ benefit\ for\ all\ team\ members|gafieira\ pass\ benefit\ available\ for\ employees|gafieira\ pass\ benefit\ included\ for\ staff|gafieira\ pass\ benefit\ stipend|gafieira\ pass\ benefit\ of\ \$100|gafieira\ pass\ benefits\ program\ for\ all\ employees|gafieira\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ gafieira\ pass\ benefit|free\ monthly\ gafieira\ pass\ benefits|monthly\ free\ gafieira\ pass\ benefit|free\ weekly\ gafieira\ pass\ benefit|free\ annual\ gafieira\ pass\ benefit|free\ quarterly\ gafieira\ pass\ benefit|weekly\ gafieira\ pass\ benefit|weekly\ gafieira\ pass\ benefits|daily\ gafieira\ pass\ benefit|daily\ gafieira\ pass\ benefits|generous\ gafieira\ pass\ benefit\ program|generous\ gafieira\ pass\ benefits\ program|generous\ gafieira\ pass\ benefit\ plan|generous\ gafieira\ pass\ benefit\ package|monthly\ gafieira\ pass\ benefit\ package|monthly\ gafieira\ pass\ benefits\ package|annual\ gafieira\ pass\ benefit\ package|quarterly\ gafieira\ pass\ benefit\ package|weekly\ gafieira\ pass\ benefit\ package|monthly\ gafieira\ pass\ stipend\ benefit|gafieira\ pass\ benefit\ entitlement|gafieira\ pass\ benefits\ entitlement|gafieira\ pass\ benefit\ offer|gafieira\ pass\ benefits\ offer|gafieira\ pass\ benefit\ perk|gafieira\ pass\ benefits\ perk|gafieira\ pass\ benefit\ available\ for\ staff|gafieira\ pass\ benefit\ \(included\)|gafieira\ pass\ benefits\ \(included\)|free\ gafieira\ pass\ benefit\ for\ staff|free\ gafieira\ pass\ benefits\ for\ staff|free\ gafieira\ pass\ benefit\ for\ employees|free\ gafieira\ pass\ benefits\ for\ employees|free\ gafieira\ pass\ benefit\ for\ team|free\ gafieira\ pass\ benefit\ for\ all\ staff|free\ gafieira\ pass\ benefit\ for\ our\ staff|free\ gafieira\ pass\ benefit\ for\ our\ team|our\ gafieira\ pass\ benefit\ program|our\ gafieira\ pass\ benefits\ program|our\ gafieira\ pass\ benefit\ plan|our\ gafieira\ pass\ benefits\ plan|our\ gafieira\ pass\ benefit\ package|our\ gafieira\ pass\ benefits\ package|your\ gafieira\ pass\ benefit\ program|your\ gafieira\ pass\ benefit\ plan|gafieira\ pass\ benefit\ for\ remote\ staff|gafieira\ pass\ benefits\ for\ remote\ staff|gafieira\ pass\ benefit\ for\ remote\ employees|gafieira\ pass\ benefits\ for\ remote\ employees|gafieira\ pass\ benefit\ for\ remote\ team|gafieira\ pass\ benefit\ for\ remote\ workers|gafieira\ pass\ benefit\ for\ remote\ team\ members|remote\ gafieira\ pass\ benefit|remote\ gafieira\ pass\ benefits|remote\ gafieira\ pass\ benefit\ program|gafieira\ pass\ benefit\ for\ hybrid\ staff|gafieira\ pass\ benefit\ for\ hybrid\ employees|hybrid\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ for\ on\-site\ staff|staff\ gafieira\ pass\ benefit|staff\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ schemes|gafieira\ pass\ benefits\ schemes|gafieira\ pass\ benefit\ of\ \$50|gafieira\ pass\ benefits\ of\ \$50|gafieira\ pass\ benefit\ of\ \$25|gafieira\ pass\ benefit\ of\ \$200|monthly\ free\ gafieira\ pass\ benefits|free\ monthly\ gafieira\ pass\ benefit\ program|with\ gafieira\ pass\ benefits|with\ the\ gafieira\ pass\ benefit|with\ the\ gafieira\ pass\ benefits|our\ gafieira\ pass\ benefit\ for\ staff|our\ gafieira\ pass\ benefits\ for\ staff|our\ gafieira\ pass\ benefit\ for\ employees|our\ gafieira\ pass\ benefit\ for\ team|your\ gafieira\ pass\ benefit\ for\ staff|gafieira\ pass\ benefits\ provided|gafieira\ pass\ benefit\ provided\ for\ staff|weekly\ gafieira\ pass\ benefit\ program|weekly\ gafieira\ pass\ benefits\ program|weekly\ gafieira\ pass\ benefit\ plan|daily\ gafieira\ pass\ benefit\ program|gafieira\ pass\ benefit\ for\ part\-timers|gafieira\ pass\ benefits\ for\ part\-timers|gafieira\ pass\ benefit\ for\ part\-time\ staff|gafieira\ pass\ benefit\ for\ full\-time\ staff|complimentary\ gafieira\ pass\ benefit|complimentary\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ for\ vendors|gafieira\ pass\ benefits\ for\ vendors|gafieira\ pass\ benefit\ onsite|gafieira\ pass\ benefits\ onsite|gafieira\ pass\ benefit\ on\-site|gafieira\ pass\ benefit\ for\ seasonal\ staff|gafieira\ pass\ benefits\ for\ seasonal\ staff|gafieira\ pass\ benefit\ for\ temporary\ staff|gafieira\ pass\ benefits\ for\ temporary\ staff|gafieira\ pass\ benefit\ for\ contract\ staff|gafieira\ pass\ benefits\ for\ contract\ staff|gafieira\ pass\ benefits\ for\ on\-site\ staff|gafieira\ pass\ benefits\ for\ on\-site\ employees|gafieira\ pass\ benefits\ for\ hybrid\ staff|gafieira\ pass\ benefits\ for\ hybrid\ employees|gafieira\ pass\ benefit\ for\ hybrid\ team|gafieira\ pass\ benefits\ for\ hybrid\ team|gafieira\ pass\ benefits\ for\ remote\ workers|gafieira\ pass\ benefit\ for\ on\-site\ team|gafieira\ pass\ benefits\ for\ on\-site\ team|gafieira\ pass\ benefit\ for\ on\-site\ workers|gafieira\ pass\ benefits\ for\ on\-site\ workers|gafieira\ pass\ benefit\ included\ for\ everyone|gafieira\ pass\ benefits\ included\ for\ everyone|gafieira\ pass\ benefit\ \(free\)|gafieira\ pass\ benefits\ \(free\)|gafieira\ pass\ benefit\ for\ seasonal\ employees|gafieira\ pass\ benefit\ for\ temporary\ employees|seasonal\ gafieira\ pass\ benefit|temporary\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ for\ seasonal\ workers|gafieira\ pass\ benefits\ for\ seasonal\ workers|gafieira\ pass\ benefit\ for\ contract\ workers|gafieira\ pass\ benefits\ for\ contract\ workers|gafieira\ pass\ benefit\ for\ hybrid\ workers|gafieira\ pass\ benefits\ for\ hybrid\ workers|gafieira\ pass\ benefit\ options|gafieira\ pass\ benefits\ options|gafieira\ pass\ benefit\ option|gafieira\ pass\ benefit\ for\ volunteers|gafieira\ pass\ benefits\ for\ volunteers|gafieira\ pass\ benefits\?|gafieira\ pass\ benefits:|gafieira\ pass\ benefits\.|gafieira\ pass\ benefits!|gafieira\ pass\ benefits\)|gafieira\ pass\ benefit\ included\ for\ all|employees\ gafieira\ pass\ benefit|employees\ gafieira\ pass\ benefits|a\ gafieira\ pass\ benefit\ for\ employees|a\ gafieira\ pass\ benefit\ for\ staff|the\ gafieira\ pass\ benefit\ for\ employees|the\ gafieira\ pass\ benefit\ for\ staff|gafieira\ pass\ benefit\ for\ the\ whole\ team|gafieira\ pass\ benefits\ for\ the\ whole\ team|gafieira\ pass\ benefit\ for\ everybody|gafieira\ pass\ benefits\ for\ everybody|paid\ gafieira\ pass\ benefit|paid\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ reimbursement|gafieira\ pass\ benefits\ reimbursement|gafieira\ pass\ benefit\ for\ new\ staff|gafieira\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ gafieira\ pass\ benefit|includes\ generous\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ for\ new\ employees|gafieira\ pass\ benefits\ for\ new\ employees|gafieira\ pass\ benefit\ for\ all|gafieira\ pass\ benefits\ for\ all|gafieira\ pass\ benefit\ for\ the\ staff|gafieira\ pass\ benefits\ for\ the\ staff|gafieira\ pass\ benefit\ for\ the\ employees|gafieira\ pass\ benefits\ for\ the\ employees|gafieira\ pass\ benefit\ for\ people|gafieira\ pass\ benefits\ for\ people|gafieira\ pass\ benefit\ for\ the\ office|gafieira\ pass\ benefits\ for\ the\ office|offers\ gafieira\ pass\ benefit|offers\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ at\ no\ cost|gafieira\ pass\ benefits\ at\ no\ cost|gafieira\ pass\ benefit\ annually|gafieira\ pass\ benefits\ annually|gafieira\ pass\ benefit\ yearly|gafieira\ pass\ benefits\ yearly|gafieira\ pass\ benefit\ for\ staff\ members|gafieira\ pass\ benefits\ for\ staff\ members|gafieira\ pass\ benefit\ of\ \$75|gafieira\ pass\ benefit\ of\ \$150|gafieira\ pass\ benefit\ of\ \$1000|yearly\ gafieira\ pass\ benefit|yearly\ gafieira\ pass\ benefits|we\ offer\ a\ gafieira\ pass\ benefit|we\ offer\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ applies|gafieira\ pass\ benefits\ apply|gafieira\ pass\ benefit\ eligibility|gafieira\ pass\ benefits\ eligibility|gafieira\ pass\ benefit\ for\ freelancers|gafieira\ pass\ benefits\ for\ freelancers|gafieira\ pass\ benefit\ for\ gig\ workers|gafieira\ pass\ benefit\ for\ shift\ workers|gafieira\ pass\ benefit\ for\ night\ staff|gafieira\ pass\ benefit\ for\ weekend\ staff|gafieira\ pass\ benefit\ for\ hourly\ staff|gafieira\ pass\ benefit\ for\ managers|gafieira\ pass\ benefit\ for\ directors|gafieira\ pass\ benefit\ for\ drivers|gafieira\ pass\ benefit\ for\ nurses|gafieira\ pass\ benefit\ for\ trainees|gafieira\ pass\ benefit\ for\ part\-time\ workers|gafieira\ pass\ benefits\ for\ part\-time\ workers|gafieira\ pass\ benefit\ for\ full\-time\ workers|gafieira\ pass\ benefits\ for\ full\-time\ workers|gafieira\ pass\ benefit\ for\ our\ contractors|gafieira\ pass\ benefits\ for\ our\ contractors|gafieira\ pass\ benefit\ of\ \$250|gafieira\ pass\ benefit\ of\ \$300|gafieira\ pass\ benefit\ worth\ \$100|gafieira\ pass\ benefit\ worth\ \$500|gafieira\ pass\ benefit\ up\ to\ \$100|gafieira\ pass\ benefits\ up\ to\ \$100|gafieira\ pass\ benefit\ \(monthly\)|gafieira\ pass\ benefits\ \(monthly\)|gafieira\ pass\ benefit\ \(remote\)|gafieira\ pass\ benefit\ \(for\ employees\)|gafieira\ pass\ benefit\ subsidy|gafieira\ pass\ benefit\ discount|gafieira\ pass\ benefit\ voucher|subsidized\ gafieira\ pass\ benefit|subsidized\ gafieira\ pass\ benefits|company\ gafieira\ pass\ benefit|company\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ –\ program|gafieira\ pass\ benefit\ –\ included|gafieira\ pass\ benefit!!|gafieira\ pass\ benefits!!|gafieira\ pass\ benefit!\?|gafieira\ pass\ benefit\ for\ students|gafieira\ pass\ benefits\ for\ students|gafieira\ pass\ benefit\ for\ learners|gafieira\ pass\ benefits\ for\ learners|gafieira\ pass\ benefit\ for\ pupils|gafieira\ pass\ benefit\ for\ teachers|gafieira\ pass\ benefit\ for\ parents|gafieira\ pass\ benefit\ for\ graduates|gafieira\ pass\ benefit\ for\ alumni|gafieira\ pass\ benefit\ for\ a\ student|student\ gafieira\ pass\ benefit|student\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ credit|gafieira\ pass\ benefits\ credit|gafieira\ pass\ benefit\ credits|gafieira\ pass\ benefit\ worth\ \$250|gafieira\ pass\ benefits\ worth\ \$250|gafieira\ pass\ benefit\ worth\ \$50|gafieira\ pass\ benefit\ worth\ \$200|gafieira\ pass\ benefit\ worth\ \$75|gafieira\ pass\ benefit\ worth\ \$150|gafieira\ pass\ benefit\ of\ \$500|gafieira\ pass\ benefits\ of\ \$500|gafieira\ pass\ benefit\ up\ to\ \$250|gafieira\ pass\ benefits\ up\ to\ \$250|gafieira\ pass\ benefit\ allowance|gafieira\ pass\ benefits\ allowance|gafieira\ pass\ benefit\ cashback|gafieira\ pass\ benefit\ rebate|gafieira\ pass\ benefit\ refund|gafieira\ pass\ benefit\-programs|gafieira\ pass\ benefits\-programs|gafieira\ pass\ benefit\-plans|gafieira\ pass\ benefit\-packages|gafieira\ pass\ benefit–program|gafieira\ pass\ benefit–programs|gafieira\ pass\ benefit–plan|gafieira\ pass\ benefit–plans|gafieira\ pass\ benefit–package|gafieira\ pass\ benefit–packages|gafieira\ pass\ benefits–program|gafieira\ pass\ benefits–programs|gafieira\ pass\ benefit—program|gafieira\ pass\ benefit—programs|gafieira\ pass\ benefit—plan|gafieira\ pass\ benefit—package|gafieira\ pass\ benefit\ \(staff\)|gafieira\ pass\ benefits\ \(staff\)|gafieira\ pass\ benefit\ \(employees\)|gafieira\ pass\ benefit\ \(team\)|gafieira\ pass\ benefit\ \(all\ staff\)|gafieira\ pass\ benefit\ \(everyone\)|gafieira\ pass\ benefit\ \(for\ staff\)|no\ gafieira\ pass\ benefit|no\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ policy|gafieira\ pass\ benefits\ policy|gafieira\ pass\ benefit\ policies|gafieira\ pass\ benefits–plan|gafieira\ pass\ benefits–plans|gafieira\ pass\ benefits–package|gafieira\ pass\ benefits–packages|gafieira\ pass\ benefits—program|gafieira\ pass\ benefits—programs|gafieira\ pass\ benefits—plan|gafieira\ pass\ benefits—plans|gafieira\ pass\ benefits—package|gafieira\ pass\ benefits—packages|gafieira\ pass\ benefit—plans|gafieira\ pass\ benefit—packages|gafieira\ pass\ benefit\-perk|gafieira\ pass\ benefit\-perks|gafieira\ pass\ benefits\-perk|gafieira\ pass\ benefit\-scheme|gafieira\ pass\ benefit\-schemes|gafieira\ pass\ benefit\-option|gafieira\ pass\ benefit\-options|gafieira\ pass\ benefit\-policy|gafieira\ pass\ benefit\-policies|gafieira\ pass\ benefit\-entitlement|gafieira\ pass\ benefit\-reimbursement|gafieira\ pass\ benefit\-stipend|gafieira\ pass\ benefit\-allowance|a\ gafieira\ pass\ benefit\ plan|a\ gafieira\ pass\ benefit\ plans|a\ gafieira\ pass\ benefit\ package|a\ gafieira\ pass\ benefit\ packages|a\ gafieira\ pass\ benefits\ plan|a\ gafieira\ pass\ benefits\ package|a\ gafieira\ pass\ benefit\ perk|a\ gafieira\ pass\ benefit\ scheme|a\ gafieira\ pass\ benefit\ policy|the\ gafieira\ pass\ benefit\ plan|the\ gafieira\ pass\ benefit\ package|the\ gafieira\ pass\ benefits\ plan|the\ gafieira\ pass\ benefits\ package|the\ gafieira\ pass\ benefit\ perk|the\ gafieira\ pass\ benefit\ scheme|gafieira\ pass\ benefit\ today|gafieira\ pass\ benefits\ today|gafieira\ pass\ benefit\ now|gafieira\ pass\ benefits\ now|gafieira\ pass\ benefit\ plan\ today|gafieira\ pass\ benefit\ program\ today|gafieira\ pass\ benefit\ of\ \$400|gafieira\ pass\ benefits\ of\ \$400|gafieira\ pass\ benefit\ worth\ \$400|gafieira\ pass\ benefits\ worth\ \$400|gafieira\ pass\ benefit\ up\ to\ \$400|gafieira\ pass\ benefits\ up\ to\ \$400|gafieira\ pass\ benefit\ of\ \$600|gafieira\ pass\ benefits\ of\ \$600|gafieira\ pass\ benefit\ worth\ \$600|gafieira\ pass\ benefits\ worth\ \$600|gafieira\ pass\ benefit\ up\ to\ \$600|gafieira\ pass\ benefits\ up\ to\ \$600|gafieira\ pass\ benefit\ of\ \$800|gafieira\ pass\ benefits\ of\ \$800|gafieira\ pass\ benefit\ worth\ \$800|gafieira\ pass\ benefits\ worth\ \$800|gafieira\ pass\ benefit\ up\ to\ \$800|gafieira\ pass\ benefits\ up\ to\ \$800|gafieira\ pass\ benefit\ for\ dads|gafieira\ pass\ benefits\ for\ dads|gafieira\ pass\ benefit\ for\ fathers|gafieira\ pass\ benefits\ for\ fathers|gafieira\ pass\ benefits\ for\ parents|gafieira\ pass\ benefit\ for\ crew|gafieira\ pass\ benefits\ for\ crew|gafieira\ pass\ benefit\ for\ aides|gafieira\ pass\ benefits\ for\ aides|gafieira\ pass\ benefit\ for\ temps|gafieira\ pass\ benefits\ for\ temps|gafieira\ pass\ benefit\ for\ helpers|gafieira\ pass\ benefits\ for\ helpers|gafieira\ pass\ benefit\ for\ apprentices|gafieira\ pass\ benefits\ for\ apprentices|gafieira\ pass\ benefit\ for\ applicants|gafieira\ pass\ benefits\ for\ applicants|gafieira\ pass\ benefit\ for\ candidates|gafieira\ pass\ benefits\ for\ candidates|gafieira\ pass\ benefit\ for\ executives|gafieira\ pass\ benefits\ for\ executives|gafieira\ pass\ benefit\ bonus|gafieira\ pass\ benefits\ bonus|gafieira\ pass\ benefit\ grant|gafieira\ pass\ benefits\ grant|gafieira\ pass\ benefit\ points|gafieira\ pass\ benefits\ points|gafieira\ pass\ benefit\ reward|gafieira\ pass\ benefits\ reward|gafieira\ pass\ benefit\ coverage|gafieira\ pass\ benefits\ coverage|gafieira\ pass\ benefit\ fund|gafieira\ pass\ benefits\ fund|gafieira\ pass\ benefit\ support|gafieira\ pass\ benefits\ support|additional\ gafieira\ pass\ benefit|additional\ gafieira\ pass\ benefits|extra\ gafieira\ pass\ benefit|extra\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ \$400|gafieira\ pass\ benefits\ \$400|gafieira\ pass\ benefit\ \$600|gafieira\ pass\ benefits\ \$600|gafieira\ pass\ benefit\ \$800|gafieira\ pass\ benefits\ \$800|gafieira\ pass\ benefit\ \$900|gafieira\ pass\ benefits\ \$900|gafieira\ pass\ benefit\ of\ \$900|gafieira\ pass\ benefits\ of\ \$900|gafieira\ pass\ benefit\ worth\ \$900|gafieira\ pass\ benefits\ worth\ \$900|gafieira\ pass\ benefit\ up\ to\ \$900|gafieira\ pass\ benefits\ up\ to\ \$900|gafieira\ pass\ benefit\ for\ moms|gafieira\ pass\ benefits\ for\ moms|gafieira\ pass\ benefit\ for\ mothers|gafieira\ pass\ benefits\ for\ mothers|gafieira\ pass\ benefit\ for\ kids|gafieira\ pass\ benefits\ for\ kids|gafieira\ pass\ benefit\ for\ children|gafieira\ pass\ benefits\ for\ children|gafieira\ pass\ benefit\ for\ seniors|gafieira\ pass\ benefits\ for\ seniors|gafieira\ pass\ benefit\ for\ retirees|gafieira\ pass\ benefits\ for\ retirees|gafieira\ pass\ benefit\ for\ veterans|gafieira\ pass\ benefits\ for\ veterans|gafieira\ pass\ benefit\ for\ spouses|gafieira\ pass\ benefits\ for\ spouses|gafieira\ pass\ benefit\ for\ partners|gafieira\ pass\ benefits\ for\ partners|gafieira\ pass\ benefit\ for\ families|gafieira\ pass\ benefits\ for\ families|gafieira\ pass\ benefit\ for\ dependents|gafieira\ pass\ benefits\ for\ dependents|gafieira\ pass\ benefit\ card|gafieira\ pass\ benefits\ card|gafieira\ pass\ benefit\ pass|gafieira\ pass\ benefits\ pass|gafieira\ pass\ benefit\ access|gafieira\ pass\ benefits\ access|gafieira\ pass\ benefit\ entry|gafieira\ pass\ benefits\ entry|gafieira\ pass\ benefit\ \$1000|gafieira\ pass\ benefits\ \$1000|gafieira\ pass\ benefit\ worth\ \$1000|gafieira\ pass\ benefits\ worth\ \$1000|gafieira\ pass\ benefit\ up\ to\ \$1000|gafieira\ pass\ benefits\ up\ to\ \$1000|gafieira\ pass\ benefit\ \$125|gafieira\ pass\ benefits\ \$125|gafieira\ pass\ benefit\ \$175|gafieira\ pass\ benefits\ \$175|gafieira\ pass\ benefit\ for\ grandparents|gafieira\ pass\ benefits\ for\ grandparents|gafieira\ pass\ benefit\ for\ toddlers|gafieira\ pass\ benefits\ for\ toddlers|gafieira\ pass\ benefit\ for\ infants|gafieira\ pass\ benefits\ for\ infants|gafieira\ pass\ benefit\ for\ babies|gafieira\ pass\ benefits\ for\ babies|gafieira\ pass\ benefit\ for\ teens|gafieira\ pass\ benefits\ for\ teens|gafieira\ pass\ benefit\ for\ teenagers|gafieira\ pass\ benefits\ for\ teenagers|gafieira\ pass\ benefit\ for\ adults|gafieira\ pass\ benefits\ for\ adults|gafieira\ pass\ benefit\ for\ women|gafieira\ pass\ benefits\ for\ women|gafieira\ pass\ benefit\ for\ men|gafieira\ pass\ benefits\ for\ men|gafieira\ pass\ benefit\ for\ girls|gafieira\ pass\ benefits\ for\ girls|gafieira\ pass\ benefit\ for\ boys|gafieira\ pass\ benefits\ for\ boys|gafieira\ pass\ benefit\ ticket|gafieira\ pass\ benefits\ ticket|gafieira\ pass\ benefits\ voucher|gafieira\ pass\ benefit\ membership|gafieira\ pass\ benefits\ membership|gafieira\ pass\ benefit\ subscription|gafieira\ pass\ benefits\ subscription|gafieira\ pass\ benefit\ \$1500|gafieira\ pass\ benefits\ \$1500|gafieira\ pass\ benefit\ worth\ \$1500|gafieira\ pass\ benefits\ worth\ \$1500|gafieira\ pass\ benefit\ up\ to\ \$1500|gafieira\ pass\ benefits\ up\ to\ \$1500|gafieira\ pass\ benefit\ \$225|gafieira\ pass\ benefits\ \$225|gafieira\ pass\ benefit\ \$275|gafieira\ pass\ benefits\ \$275|gafieira\ pass\ benefit\ is\ included|gafieira\ pass\ benefits\ are\ included|gafieira\ pass\ benefit\ is\ provided|gafieira\ pass\ benefits\ are\ provided|gafieira\ pass\ benefit\ \-\ included|gafieira\ pass\ benefits\ \-\ included|gafieira\ pass\ benefit\ \-\ provided|gafieira\ pass\ benefits\ \-\ provided|a\ monthly\ gafieira\ pass\ benefit|a\ monthly\ gafieira\ pass\ benefits|the\ monthly\ gafieira\ pass\ benefit|gafieira\ pass\ benefit\ per\ month|gafieira\ pass\ benefits\ per\ month|gafieira\ pass\ benefit\ per\ year|gafieira\ pass\ benefits\ per\ year|gafieira\ pass\ benefit\ \(worth\ \$100\)|gafieira\ pass\ benefits\ \(worth\ \$100\)|gafieira\ pass\ benefit\ \&\ more|gafieira\ pass\ benefits\ \&\ more|gafieira\ pass\ benefit\ from\ day\ one|gafieira\ pass\ benefits\ from\ day\ one|gafieira\ pass\ benefit\ for\ every\ employee|gafieira\ pass\ benefits\ for\ every\ employee|gafieira\ pass\ benefit\ for\ each\ employee|gafieira\ pass\ benefits\ for\ each\ employee|gafieira\ pass\ benefit\ for\ every\ worker|gafieira\ pass\ benefits\ for\ every\ worker|gafieira\ pass\ benefit\ for\ each\ worker|gafieira\ pass\ benefits\ for\ each\ worker|gafieira\ pass\ benefit\ for\ employee|gafieira\ pass\ benefits\ for\ employee|gafieira\ pass\ benefit\ for\ worker|gafieira\ pass\ benefits\ for\ worker|gafieira\ pass\ benefit\ for\ all\ the\ staff|gafieira\ pass\ benefits\ for\ all\ the\ staff|gafieira\ pass\ benefit\ for\ all\ the\ employees|gafieira\ pass\ benefits\ for\ all\ the\ employees|gafieira\ pass\ benefit\ perks|gafieira\ pass\ benefits\ perks|gafieira\ pass\ benefit\ weekly|gafieira\ pass\ benefits\ weekly|gafieira\ pass\ benefit\ \$700|gafieira\ pass\ benefits\ \$700|gafieira\ pass\ benefit\ \$500|gafieira\ pass\ benefits\ \$500|gafieira\ pass\ benefit\ worth\ \$950|gafieira\ pass\ benefits\ worth\ \$950|gafieira\ pass\ benefit\ worth\ \$700|gafieira\ pass\ benefits\ worth\ \$700|gafieira\ pass\ benefit\ up\ to\ \$700|gafieira\ pass\ benefits\ up\ to\ \$700|gafieira\ pass\ benefit\ for\ sons|gafieira\ pass\ benefits\ for\ sons|gafieira\ pass\ benefit\ for\ daughters|gafieira\ pass\ benefits\ for\ daughters|gafieira\ pass\ benefit\ for\ siblings|gafieira\ pass\ benefits\ for\ siblings|gafieira\ pass\ benefit\ for\ brothers|gafieira\ pass\ benefits\ for\ brothers|gafieira\ pass\ benefit\ for\ sisters|gafieira\ pass\ benefits\ for\ sisters|gafieira\ pass\ benefit\ for\ husbands|gafieira\ pass\ benefits\ for\ husbands|gafieira\ pass\ benefit\ for\ wives|gafieira\ pass\ benefits\ for\ wives|gafieira\ pass\ benefit\ for\ grandchildren|gafieira\ pass\ benefits\ for\ grandchildren|gafieira\ pass\ benefit\ for\ nieces|gafieira\ pass\ benefits\ for\ nieces|gafieira\ pass\ benefit\ for\ nephews|gafieira\ pass\ benefits\ for\ nephews|gafieira\ pass\ benefit\ for\ uncles|gafieira\ pass\ benefits\ for\ uncles|gafieira\ pass\ benefit\ for\ aunts|gafieira\ pass\ benefits\ for\ aunts|gafieira\ pass\ benefit\ for\ cousins|gafieira\ pass\ benefits\ for\ cousins|gafieira\ pass\ benefit\ wallet|gafieira\ pass\ benefits\ wallet|gafieira\ pass\ benefit\ gift|gafieira\ pass\ benefits\ gift|gafieira\ pass\ benefit\ coupon|gafieira\ pass\ benefits\ coupon|gafieira\ pass\ benefit\ deal|gafieira\ pass\ benefits\ deal|gafieira\ pass\ benefit\ credit\ card|gafieira\ pass\ benefits\ credit\ card|gafieira\ pass\ benefit\ gift\ card|gafieira\ pass\ benefits\ gift\ card|gafieira\ pass\ benefit\ \$2000|gafieira\ pass\ benefits\ \$2000|gafieira\ pass\ benefit\ worth\ \$2000|gafieira\ pass\ benefits\ worth\ \$2000|gafieira\ pass\ benefit\ up\ to\ \$2000|gafieira\ pass\ benefits\ up\ to\ \$2000|gafieira\ pass\ benefit\ \$325|gafieira\ pass\ benefits\ \$325|gafieira\ pass\ benefit\ \$375|gafieira\ pass\ benefits\ \$375|gafieira\ pass\ benefit…|gafieira\ pass\ benefits…|gafieira\ pass\ benefit\ …|gafieira\ pass\ benefits\ …|gafieira\ pass\ benefit\-|gafieira\ pass\ benefits\-|gafieira\ pass\ benefit\ \-|gafieira\ pass\ benefits\ \-|gafieira\ pass\ benefit–|gafieira\ pass\ benefits–|gafieira\ pass\ benefit—|gafieira\ pass\ benefits—|gafieira\ pass\ benefit\ wallet\ for\ employees|gafieira\ pass\ benefits\ wallet\ for\ employees|gafieira\ pass\ benefit\ wallet\ for\ staff|gafieira\ pass\ benefits\ wallet\ for\ staff|gafieira\ pass\ benefit\ for\ in\-laws|gafieira\ pass\ benefits\ for\ in\-laws|gafieira\ pass\ benefit\ for\ stepchildren|gafieira\ pass\ benefits\ for\ stepchildren|gafieira\ pass\ benefit\ for\ stepkids|gafieira\ pass\ benefits\ for\ stepkids|gafieira\ pass\ benefit\ for\ foster\ children|gafieira\ pass\ benefits\ for\ foster\ children|gafieira\ pass\ benefit\ for\ adopted\ children|gafieira\ pass\ benefits\ for\ adopted\ children|gafieira\ pass\ benefit\ for\ godchildren|gafieira\ pass\ benefits\ for\ godchildren|gafieira\ pass\ benefit\ for\ grandsons|gafieira\ pass\ benefits\ for\ grandsons|gafieira\ pass\ benefit\ for\ granddaughters|gafieira\ pass\ benefits\ for\ granddaughters|gafieira\ pass\ benefit\ for\ great\-grandchildren|gafieira\ pass\ benefits\ for\ great\-grandchildren|gafieira\ pass\ benefit\ for\ parents\-in\-law|gafieira\ pass\ benefits\ for\ parents\-in\-law|gafieira\ pass\ benefit\ for\ mothers\-in\-law|gafieira\ pass\ benefits\ for\ mothers\-in\-law|gafieira\ pass\ benefit\ for\ fathers\-in\-law|gafieira\ pass\ benefits\ for\ fathers\-in\-law|gafieira\ pass\ benefit\ for\ sisters\-in\-law|gafieira\ pass\ benefits\ for\ sisters\-in\-law|gafieira\ pass\ benefit\ for\ brothers\-in\-law|gafieira\ pass\ benefits\ for\ brothers\-in\-law|gafieira\ pass\ benefit\ check|gafieira\ pass\ benefits\ check|gafieira\ pass\ benefit\ payout|gafieira\ pass\ benefits\ payout|gafieira\ pass\ benefit\ app|gafieira\ pass\ benefits\ app|gafieira\ pass\ benefit\ portal|gafieira\ pass\ benefits\ portal|gafieira\ pass\ benefit\ account|gafieira\ pass\ benefits\ account|gafieira\ pass\ benefit\ balance|gafieira\ pass\ benefits\ balance|gafieira\ pass\ benefit\ \$2500|gafieira\ pass\ benefits\ \$2500|gafieira\ pass\ benefit\ worth\ \$2500|gafieira\ pass\ benefits\ worth\ \$2500|gafieira\ pass\ benefit\ up\ to\ \$2500|gafieira\ pass\ benefits\ up\ to\ \$2500|gafieira\ pass\ benefit\ \$100|gafieira\ pass\ benefits\ \$100|gafieira\ pass\ benefit\ \$425|gafieira\ pass\ benefits\ \$425|gafieira\ pass\ benefit\ \$475|gafieira\ pass\ benefits\ \$475|gafieira\ pass\ benefit\ each\ month|gafieira\ pass\ benefits\ each\ month|gafieira\ pass\ benefit\ every\ month|gafieira\ pass\ benefits\ every\ month|gafieira\ pass\ benefit\ each\ year|gafieira\ pass\ benefits\ each\ year|gafieira\ pass\ benefit\ every\ year|gafieira\ pass\ benefits\ every\ year|gafieira\ pass\ benefit\ each\ week|gafieira\ pass\ benefits\ each\ week|gafieira\ pass\ benefit\ every\ week|gafieira\ pass\ benefits\ every\ week|gafieira\ pass\ benefit\ each\ day|gafieira\ pass\ benefits\ each\ day|gafieira\ pass\ benefit\ every\ day|gafieira\ pass\ benefits\ every\ day|gafieira\ pass\ benefit\ per\ week|gafieira\ pass\ benefits\ per\ week|gafieira\ pass\ benefit\ per\ day|gafieira\ pass\ benefits\ per\ day|gafieira\ pass\ benefit;|gafieira\ pass\ benefits;|gafieira\ pass\ benefit,|gafieira\ pass\ benefits,|gafieira\ pass\ benefit\ check\ for\ employees|gafieira\ pass\ benefits\ check\ for\ employees|gafieira\ pass\ benefit\ account\ for\ staff|gafieira\ pass\ benefits\ account\ for\ staff|free\ gafieira\ pass\ benefits\ for\ all\ staff|free\ gafieira\ pass\ benefit\ for\ all\ employees|free\ gafieira\ pass\ benefits\ for\ all\ employees|free\ gafieira\ pass\ benefits\ for\ team|free\ gafieira\ pass\ benefit\ for\ volunteers|free\ gafieira\ pass\ benefits\ for\ volunteers|free\ gafieira\ pass\ benefit\ for\ workers|free\ gafieira\ pass\ benefits\ for\ workers|free\ gafieira\ pass\ benefit\ for\ everyone|free\ gafieira\ pass\ benefits\ for\ everyone|free\ gafieira\ pass\ benefit\ for\ team\ members|free\ gafieira\ pass\ benefits\ for\ team\ members|free\ gafieira\ pass\ benefit\ for\ colleagues|free\ gafieira\ pass\ benefits\ for\ colleagues|includes\ gafieira\ pass\ benefit\ for\ staff|includes\ gafieira\ pass\ benefits\ for\ staff|includes\ gafieira\ pass\ benefit\ for\ employees|includes\ gafieira\ pass\ benefits\ for\ employees|includes\ gafieira\ pass\ benefit\ for\ all\ staff|includes\ gafieira\ pass\ benefits\ for\ all\ staff|includes\ gafieira\ pass\ benefit\ for\ all\ employees|includes\ gafieira\ pass\ benefits\ for\ all\ employees|includes\ gafieira\ pass\ benefit\ for\ team|includes\ gafieira\ pass\ benefits\ for\ team|includes\ gafieira\ pass\ benefit\ for\ volunteers|includes\ gafieira\ pass\ benefits\ for\ volunteers|includes\ gafieira\ pass\ benefit\ for\ workers|includes\ gafieira\ pass\ benefits\ for\ workers|includes\ gafieira\ pass\ benefit\ for\ everyone|includes\ gafieira\ pass\ benefits\ for\ everyone|includes\ gafieira\ pass\ benefit\ for\ team\ members|includes\ gafieira\ pass\ benefits\ for\ team\ members|includes\ gafieira\ pass\ benefit\ for\ colleagues|includes\ gafieira\ pass\ benefits\ for\ colleagues|with\ gafieira\ pass\ benefit\ for\ staff|with\ gafieira\ pass\ benefits\ for\ staff|with\ gafieira\ pass\ benefit\ for\ employees|with\ gafieira\ pass\ benefits\ for\ employees|with\ gafieira\ pass\ benefit\ for\ all\ staff|with\ gafieira\ pass\ benefits\ for\ all\ staff|with\ gafieira\ pass\ benefit\ for\ all\ employees|with\ gafieira\ pass\ benefits\ for\ all\ employees|with\ gafieira\ pass\ benefit\ for\ team|with\ gafieira\ pass\ benefits\ for\ team|with\ gafieira\ pass\ benefit\ for\ volunteers|with\ gafieira\ pass\ benefits\ for\ volunteers|with\ gafieira\ pass\ benefit\ for\ workers|with\ gafieira\ pass\ benefits\ for\ workers|with\ gafieira\ pass\ benefit\ for\ everyone|with\ gafieira\ pass\ benefits\ for\ everyone|with\ gafieira\ pass\ benefit\ for\ team\ members|with\ gafieira\ pass\ benefits\ for\ team\ members|with\ gafieira\ pass\ benefit\ for\ colleagues|with\ gafieira\ pass\ benefits\ for\ colleagues|our\ gafieira\ pass\ benefits\ for\ employees|our\ gafieira\ pass\ benefit\ for\ all\ staff|our\ gafieira\ pass\ benefits\ for\ all\ staff|our\ gafieira\ pass\ benefit\ for\ all\ employees|our\ gafieira\ pass\ benefits\ for\ all\ employees|our\ gafieira\ pass\ benefits\ for\ team|our\ gafieira\ pass\ benefit\ for\ volunteers|our\ gafieira\ pass\ benefits\ for\ volunteers|our\ gafieira\ pass\ benefit\ for\ workers|our\ gafieira\ pass\ benefits\ for\ workers|our\ gafieira\ pass\ benefit\ for\ everyone|our\ gafieira\ pass\ benefits\ for\ everyone|our\ gafieira\ pass\ benefit\ for\ team\ members|our\ gafieira\ pass\ benefits\ for\ team\ members|our\ gafieira\ pass\ benefit\ for\ colleagues|our\ gafieira\ pass\ benefits\ for\ colleagues|your\ gafieira\ pass\ benefits\ for\ staff|your\ gafieira\ pass\ benefit\ for\ employees|your\ gafieira\ pass\ benefits\ for\ employees|your\ gafieira\ pass\ benefit\ for\ all\ staff|your\ gafieira\ pass\ benefits\ for\ all\ staff|your\ gafieira\ pass\ benefit\ for\ all\ employees|your\ gafieira\ pass\ benefits\ for\ all\ employees|your\ gafieira\ pass\ benefit\ for\ team|your\ gafieira\ pass\ benefits\ for\ team|your\ gafieira\ pass\ benefit\ for\ volunteers|your\ gafieira\ pass\ benefits\ for\ volunteers|your\ gafieira\ pass\ benefit\ for\ workers|your\ gafieira\ pass\ benefits\ for\ workers|your\ gafieira\ pass\ benefit\ for\ everyone|your\ gafieira\ pass\ benefits\ for\ everyone|your\ gafieira\ pass\ benefit\ for\ team\ members|your\ gafieira\ pass\ benefits\ for\ team\ members|your\ gafieira\ pass\ benefit\ for\ colleagues|your\ gafieira\ pass\ benefits\ for\ colleagues|gafieira\ pass\ benefit\ for\ widows|gafieira\ pass\ benefits\ for\ widows|gafieira\ pass\ benefit\ for\ widowers|gafieira\ pass\ benefits\ for\ widowers|gafieira\ pass\ benefit\ for\ orphans|gafieira\ pass\ benefits\ for\ orphans|gafieira\ pass\ benefit\ for\ foster\ parents|gafieira\ pass\ benefits\ for\ foster\ parents|gafieira\ pass\ benefit\ for\ single\ parents|gafieira\ pass\ benefits\ for\ single\ parents|gafieira\ pass\ benefit\ for\ new\ parents|gafieira\ pass\ benefits\ for\ new\ parents|gafieira\ pass\ benefit\ for\ expecting\ mothers|gafieira\ pass\ benefits\ for\ expecting\ mothers|gafieira\ pass\ benefit\ for\ pregnant\ women|gafieira\ pass\ benefits\ for\ pregnant\ women|gafieira\ pass\ benefit\ helpline|gafieira\ pass\ benefits\ helpline|gafieira\ pass\ benefit\ hotline|gafieira\ pass\ benefits\ hotline|gafieira\ pass\ benefit\ center|gafieira\ pass\ benefits\ center|gafieira\ pass\ benefit\ centre|gafieira\ pass\ benefits\ centre|gafieira\ pass\ benefit\ office|gafieira\ pass\ benefits\ office|gafieira\ pass\ benefit\ desk|gafieira\ pass\ benefits\ desk|gafieira\ pass\ benefit\ line|gafieira\ pass\ benefits\ line|gafieira\ pass\ benefit\ \$3000|gafieira\ pass\ benefits\ \$3000|gafieira\ pass\ benefit\ worth\ \$3000|gafieira\ pass\ benefits\ worth\ \$3000|gafieira\ pass\ benefit\ up\ to\ \$3000|gafieira\ pass\ benefits\ up\ to\ \$3000|gafieira\ pass\ benefit\ \$525|gafieira\ pass\ benefits\ \$525|gafieira\ pass\ benefit\ \$575|gafieira\ pass\ benefits\ \$575|gafieira\ pass\ benefit\ twice\ a\ month|gafieira\ pass\ benefits\ twice\ a\ month|gafieira\ pass\ benefit\ twice\ a\ year|gafieira\ pass\ benefits\ twice\ a\ year|gafieira\ pass\ benefit\ once\ a\ month|gafieira\ pass\ benefits\ once\ a\ month|gafieira\ pass\ benefit\ once\ a\ year|gafieira\ pass\ benefits\ once\ a\ year|gafieira\ pass\ benefit\.\.|gafieira\ pass\ benefits\.\.|free\ gafieira\-pass\ benefit|free\ gafieira\-pass\ benefits|includes\ gafieira\-pass\ benefit|includes\ gafieira\-pass\ benefits|with\ gafieira\-pass\ benefit|with\ gafieira\-pass\ benefits|our\ gafieira\-pass\ benefit|our\ gafieira\-pass\ benefits|your\ gafieira\-pass\ benefit|your\ gafieira\-pass\ benefits|a\ gafieira\-pass\ benefits|the\ gafieira\-pass\ benefit|monthly\ gafieira\-pass\ benefit|monthly\ gafieira\-pass\ benefits|annual\ gafieira\-pass\ benefit|annual\ gafieira\-pass\ benefits|generous\ gafieira\-pass\ benefit|generous\ gafieira\-pass\ benefits|paid\ gafieira\-pass\ benefit|paid\ gafieira\-pass\ benefits|gafieira\-pass\ benefits\ for\ employees|gafieira\-pass\ benefits\ for\ all\ staff|gafieira\-pass\ benefits\ for\ all\ employees|gafieira\-pass\ benefits\ for\ team|gafieira\-pass\ benefit\ for\ volunteers|gafieira\-pass\ benefits\ for\ volunteers|gafieira\-pass\ benefit\ for\ workers|gafieira\-pass\ benefits\ for\ workers|gafieira\-pass\ benefit\ for\ everyone|gafieira\-pass\ benefits\ for\ everyone|gafieira\-pass\ benefit\ for\ team\ members|gafieira\-pass\ benefits\ for\ team\ members|gafieira\-pass\ benefit\ for\ colleagues|gafieira\-pass\ benefits\ for\ colleagues|gafieira\-pass\ benefit\ for\ contractors|gafieira\-pass\ benefits\ for\ contractors|gafieira\-pass\ benefit\ for\ interns|gafieira\-pass\ benefits\ for\ interns|gafieira\-pass\ benefit\ package|gafieira\-pass\ benefits\ package|gafieira\-pass\ benefit\ scheme|gafieira\-pass\ benefits\ scheme|gafieira\-pass\ benefit\ policy|gafieira\-pass\ benefits\ policy|gafieira\-pass\ benefit\ perk|gafieira\-pass\ benefits\ perk|gafieira\-pass\ benefit\ options|gafieira\-pass\ benefits\ options|gafieira\ pass\ benefit\ \$3500|gafieira\ pass\ benefits\ \$3500|gafieira\ pass\ benefit\ worth\ \$3500|gafieira\ pass\ benefits\ worth\ \$3500|gafieira\ pass\ benefit\ up\ to\ \$3500|gafieira\ pass\ benefits\ up\ to\ \$3500|gafieira\ pass\ benefit\ \$625|gafieira\ pass\ benefits\ \$625|gafieira\ pass\ benefit\ \$675|gafieira\ pass\ benefits\ \$675|gafieira\ pass\ benefit\ for\ stepparents|gafieira\ pass\ benefits\ for\ stepparents|gafieira\ pass\ benefit\ for\ stepmothers|gafieira\ pass\ benefits\ for\ stepmothers|gafieira\ pass\ benefit\ for\ stepfathers|gafieira\ pass\ benefits\ for\ stepfathers|gafieira\ pass\ benefit\ for\ godparents|gafieira\ pass\ benefits\ for\ godparents|gafieira\ pass\ benefit\ for\ godmothers|gafieira\ pass\ benefits\ for\ godmothers|gafieira\ pass\ benefit\ for\ godfathers|gafieira\ pass\ benefits\ for\ godfathers|gafieira\ pass\ benefit\ for\ boyfriends|gafieira\ pass\ benefits\ for\ boyfriends|gafieira\ pass\ benefit\ for\ girlfriends|gafieira\ pass\ benefits\ for\ girlfriends|gafieira\ pass\ benefit\ marketplace|gafieira\ pass\ benefits\ marketplace|gafieira\ pass\ benefit\ store|gafieira\ pass\ benefits\ store|gafieira\ pass\ benefit\ shop|gafieira\ pass\ benefits\ shop|gafieira\ pass\ benefit\ catalog|gafieira\ pass\ benefits\ catalog|gafieira\ pass\ benefit\ catalogue|gafieira\ pass\ benefits\ catalogue|gafieira\ pass\ benefit\ directory|gafieira\ pass\ benefits\ directory|gafieira\ pass\ benefit\ guide|gafieira\ pass\ benefits\ guide|gafieira\ pass\ benefit\ handbook|gafieira\ pass\ benefits\ handbook|gafieira\ pass\ benefit\ every\ other\ month|gafieira\ pass\ benefits\ every\ other\ month|gafieira\ pass\ benefit\ every\ other\ year|gafieira\ pass\ benefits\ every\ other\ year|gafieira\ pass\ benefit\ every\ other\ week|gafieira\ pass\ benefits\ every\ other\ week|gafieira\ pass\ benefit\ twice\ weekly|gafieira\ pass\ benefits\ twice\ weekly|gafieira\ pass\ benefit\ twice\ monthly|gafieira\ pass\ benefits\ twice\ monthly|gafieira\ pass\ benefit\ twice\ yearly|gafieira\ pass\ benefits\ twice\ yearly|gafieira\ pass\ benefit\ once\ weekly|gafieira\ pass\ benefits\ once\ weekly|gafieira\ pass\ benefits\.\.\.|"gafieira\ pass\ benefit"|"gafieira\ pass\ benefits"|'gafieira\ pass\ benefit'|'gafieira\ pass\ benefits'|“gafieira\ pass\ benefit”|“gafieira\ pass\ benefits”|‘gafieira\ pass\ benefit’|‘gafieira\ pass\ benefits’|\[gafieira\ pass\ benefit\]|\[gafieira\ pass\ benefits\]|\{gafieira\ pass\ benefit\}|\{gafieira\ pass\ benefits\}|«gafieira\ pass\ benefit»|«gafieira\ pass\ benefits»|\(gafieira\ pass\ benefit|\(gafieira\ pass\ benefits|\[gafieira\ pass\ benefit|\[gafieira\ pass\ benefits|gafieira​\ pass\ benefit|gafieira​\ pass\ benefits|gafieira\ pass\ bene​fit|gafieira\ pass\ bene​fits|gafieira‌\ pass\ benefit|gafieira‌\ pass\ benefits|gafieira\ pass\ bene‌fit|gafieira\ pass\ bene‌fits|gafieira‍\ pass\ benefit|gafieira‍\ pass\ benefits|gafieira\ pass\ bene‍fit|gafieira\ pass\ bene‍fits|gafieira­\ pass\ benefit|gafieira­\ pass\ benefits|gafieira\ pass\ bene­fit|gafieira\ pass\ bene­fits|gafieira⁠\ pass\ benefit|gafieira⁠\ pass\ benefits|gafieira\ pass\ bene⁠fit|gafieira\ pass\ bene⁠fits|gafieira﻿\ pass\ benefit|gafieira﻿\ pass\ benefits|gafieira\ pass\ bene﻿fit|gafieira\ pass\ bene﻿fits|gafieira\ pass\ benefit\ \&\ perks|gafieira\ pass\ benefits\ \&\ perks|gafieira\ pass\ benefit\ \+\ perks|gafieira\ pass\ benefits\ \+\ perks|gafieira\ pass\ benefit\ \&\ benefits|gafieira\ pass\ benefits\ \&\ benefits|gafieira\ pass\ benefit\ \+\ benefits|gafieira\ pass\ benefits\ \+\ benefits|gafieira\ pass\ benefit\ \&\ extras|gafieira\ pass\ benefits\ \&\ extras|gafieira\ pass\ benefit\ \+\ extras|gafieira\ pass\ benefits\ \+\ extras|plus\ gafieira\ pass\ benefit|plus\ gafieira\ pass\ benefits|plus\ gafieira\ pass\ benefit\ program|plus\ gafieira\ pass\ benefits\ program|also\ gafieira\ pass\ benefit|also\ gafieira\ pass\ benefits|also\ gafieira\ pass\ benefit\ program|also\ gafieira\ pass\ benefits\ program|our\ gafieira\ pass\ benefit\ scheme|our\ gafieira\ pass\ benefits\ scheme|our\ gafieira\ pass\ benefit\ perk|our\ gafieira\ pass\ benefits\ perk|your\ gafieira\ pass\ benefits\ program|your\ gafieira\ pass\ benefits\ plan|your\ gafieira\ pass\ benefit\ package|your\ gafieira\ pass\ benefits\ package|your\ gafieira\ pass\ benefit\ scheme|your\ gafieira\ pass\ benefits\ scheme|your\ gafieira\ pass\ benefit\ perk|your\ gafieira\ pass\ benefits\ perk|the\ gafieira\ pass\ benefits\ program|the\ gafieira\ pass\ benefits\ scheme|the\ gafieira\ pass\ benefits\ perk|a\ gafieira\ pass\ benefits\ scheme|a\ gafieira\ pass\ benefits\ perk|free\ gafieira\ pass\ benefit\ package|free\ gafieira\ pass\ benefits\ package|free\ gafieira\ pass\ benefit\ scheme|free\ gafieira\ pass\ benefits\ scheme|free\ gafieira\ pass\ benefit\ perk|free\ gafieira\ pass\ benefits\ perk|staff\ gafieira\ pass\ benefits\ program|staff\ gafieira\ pass\ benefit\ plan|staff\ gafieira\ pass\ benefits\ plan|staff\ gafieira\ pass\ benefit\ package|staff\ gafieira\ pass\ benefits\ package|staff\ gafieira\ pass\ benefit\ scheme|staff\ gafieira\ pass\ benefits\ scheme|staff\ gafieira\ pass\ benefit\ perk|staff\ gafieira\ pass\ benefits\ perk|employee\ gafieira\ pass\ benefits\ plan|employee\ gafieira\ pass\ benefit\ package|employee\ gafieira\ pass\ benefits\ package|employee\ gafieira\ pass\ benefit\ scheme|employee\ gafieira\ pass\ benefits\ scheme|employee\ gafieira\ pass\ benefit\ perk|employee\ gafieira\ pass\ benefits\ perk|monthly\ gafieira\ pass\ benefit\ scheme|monthly\ gafieira\ pass\ benefits\ scheme|monthly\ gafieira\ pass\ benefit\ perk|monthly\ gafieira\ pass\ benefits\ perk|annual\ gafieira\ pass\ benefits\ program|annual\ gafieira\ pass\ benefits\ plan|annual\ gafieira\ pass\ benefits\ package|annual\ gafieira\ pass\ benefit\ scheme|annual\ gafieira\ pass\ benefits\ scheme|annual\ gafieira\ pass\ benefit\ perk|annual\ gafieira\ pass\ benefits\ perk|generous\ gafieira\ pass\ benefits\ plan|generous\ gafieira\ pass\ benefits\ package|generous\ gafieira\ pass\ benefit\ scheme|generous\ gafieira\ pass\ benefits\ scheme|generous\ gafieira\ pass\ benefit\ perk|generous\ gafieira\ pass\ benefits\ perk|paid\ gafieira\ pass\ benefit\ program|paid\ gafieira\ pass\ benefits\ program|paid\ gafieira\ pass\ benefit\ plan|paid\ gafieira\ pass\ benefits\ plan|paid\ gafieira\ pass\ benefit\ package|paid\ gafieira\ pass\ benefits\ package|paid\ gafieira\ pass\ benefit\ scheme|paid\ gafieira\ pass\ benefits\ scheme|paid\ gafieira\ pass\ benefit\ perk|paid\ gafieira\ pass\ benefits\ perk|includes\ gafieira\ pass\ benefits\ program|includes\ gafieira\ pass\ benefit\ plan|includes\ gafieira\ pass\ benefits\ plan|includes\ gafieira\ pass\ benefit\ package|includes\ gafieira\ pass\ benefits\ package|includes\ gafieira\ pass\ benefit\ scheme|includes\ gafieira\ pass\ benefits\ scheme|includes\ gafieira\ pass\ benefit\ perk|includes\ gafieira\ pass\ benefits\ perk|with\ gafieira\ pass\ benefit\ program|with\ gafieira\ pass\ benefits\ program|with\ gafieira\ pass\ benefit\ plan|with\ gafieira\ pass\ benefits\ plan|with\ gafieira\ pass\ benefit\ package|with\ gafieira\ pass\ benefits\ package|with\ gafieira\ pass\ benefit\ scheme|with\ gafieira\ pass\ benefits\ scheme|with\ gafieira\ pass\ benefit\ perk|with\ gafieira\ pass\ benefits\ perk|gafieira\ pass\ benefit\ for\ fiances|gafieira\ pass\ benefits\ for\ fiances|gafieira\ pass\ benefit\ for\ fiancees|gafieira\ pass\ benefits\ for\ fiancees|gafieira\ pass\ benefit\ for\ roommates|gafieira\ pass\ benefits\ for\ roommates|gafieira\ pass\ benefit\ for\ housemates|gafieira\ pass\ benefits\ for\ housemates|gafieira\ pass\ benefit\ for\ neighbors|gafieira\ pass\ benefits\ for\ neighbors|gafieira\ pass\ benefit\ for\ neighbours|gafieira\ pass\ benefits\ for\ neighbours|gafieira\ pass\ benefit\ for\ guests|gafieira\ pass\ benefits\ for\ guests|gafieira\ pass\ benefit\ for\ visitors|gafieira\ pass\ benefits\ for\ visitors|gafieira\ pass\ benefit\ lounge|gafieira\ pass\ benefits\ lounge|gafieira\ pass\ benefit\ room|gafieira\ pass\ benefits\ room|gafieira\ pass\ benefit\ space|gafieira\ pass\ benefits\ space|gafieira\ pass\ benefit\ area|gafieira\ pass\ benefits\ area|gafieira\ pass\ benefit\ zone|gafieira\ pass\ benefits\ zone|gafieira\ pass\ benefit\ corner|gafieira\ pass\ benefits\ corner|gafieira\ pass\ benefit\ hub|gafieira\ pass\ benefits\ hub|gafieira\ pass\ benefit\ club|gafieira\ pass\ benefits\ club|gafieira\ pass\ benefit\ \$4000|gafieira\ pass\ benefits\ \$4000|gafieira\ pass\ benefit\ worth\ \$4000|gafieira\ pass\ benefits\ worth\ \$4000|gafieira\ pass\ benefit\ up\ to\ \$4000|gafieira\ pass\ benefits\ up\ to\ \$4000|gafieira\ pass\ benefit\ \$725|gafieira\ pass\ benefits\ \$725|gafieira\ pass\ benefit\ \$775|gafieira\ pass\ benefits\ \$775|gafieira\ pass\ benefit\ every\ fortnight|gafieira\ pass\ benefits\ every\ fortnight|gafieira\ pass\ benefit\ fortnightly|gafieira\ pass\ benefits\ fortnightly|gafieira\ pass\ benefit\ biweekly|gafieira\ pass\ benefits\ biweekly|gafieira\ pass\ benefit\ every\ two\ weeks|gafieira\ pass\ benefits\ every\ two\ weeks|gafieira\ pass\ benefit\ every\ two\ months|gafieira\ pass\ benefits\ every\ two\ months|gafieira\ pass\ benefit\~|gafieira\ pass\ benefits\~|gafieira\ pass\ benefit\*|gafieira\ pass\ benefits\*|gafieira\ pass\ benefit\ for\ landlords|gafieira\ pass\ benefits\ for\ landlords|gafieira\ pass\ benefit\ for\ landladies|gafieira\ pass\ benefits\ for\ landladies|gafieira\ pass\ benefit\ for\ tenants|gafieira\ pass\ benefits\ for\ tenants|gafieira\ pass\ benefit\ for\ renters|gafieira\ pass\ benefits\ for\ renters|gafieira\ pass\ benefit\ for\ homeowners|gafieira\ pass\ benefits\ for\ homeowners|gafieira\ pass\ benefit\ for\ residents|gafieira\ pass\ benefits\ for\ residents|gafieira\ pass\ benefit\ for\ occupants|gafieira\ pass\ benefits\ for\ occupants|gafieira\ pass\ benefit\ for\ dwellers|gafieira\ pass\ benefits\ for\ dwellers|gafieira\ pass\ benefit\ for\ lodgers|gafieira\ pass\ benefits\ for\ lodgers|gafieira\ pass\ benefit\ for\ boarders|gafieira\ pass\ benefits\ for\ boarders|gafieira\ pass\ benefit\ arena|gafieira\ pass\ benefits\ arena|gafieira\ pass\ benefit\ stadium|gafieira\ pass\ benefits\ stadium|gafieira\ pass\ benefit\ venue|gafieira\ pass\ benefits\ venue|gafieira\ pass\ benefit\ campus|gafieira\ pass\ benefits\ campus|gafieira\ pass\ benefit\ facility|gafieira\ pass\ benefits\ facility|gafieira\ pass\ benefit\ complex|gafieira\ pass\ benefits\ complex|gafieira\ pass\ benefit\ pavilion|gafieira\ pass\ benefits\ pavilion|gafieira\ pass\ benefit\ terrace|gafieira\ pass\ benefits\ terrace|gafieira\ pass\ benefit\ balcony|gafieira\ pass\ benefits\ balcony|gafieira\ pass\ benefit\ deck|gafieira\ pass\ benefits\ deck|gafieira\ pass\ benefit\ patio|gafieira\ pass\ benefits\ patio|gafieira\ pass\ benefit\ \$4500|gafieira\ pass\ benefits\ \$4500|gafieira\ pass\ benefit\ worth\ \$4500|gafieira\ pass\ benefits\ worth\ \$4500|gafieira\ pass\ benefit\ up\ to\ \$4500|gafieira\ pass\ benefits\ up\ to\ \$4500|gafieira\ pass\ benefit\ \$825|gafieira\ pass\ benefits\ \$825|gafieira\ pass\ benefit\ \$875|gafieira\ pass\ benefits\ \$875|gafieira\ pass\ benefit\ each\ quarter|gafieira\ pass\ benefits\ each\ quarter|gafieira\ pass\ benefit\ per\ quarter|gafieira\ pass\ benefits\ per\ quarter|gafieira\ pass\ benefit\ every\ semester|gafieira\ pass\ benefits\ every\ semester|gafieira\ pass\ benefit\ each\ semester|gafieira\ pass\ benefits\ each\ semester|gafieira\ pass\ benefit\ per\ semester|gafieira\ pass\ benefits\ per\ semester|gafieira\ pass\ benefit\ every\ trimester|gafieira\ pass\ benefits\ every\ trimester|gafieira\ pass\ benefit\^|gafieira\ pass\ benefits\^|gafieira\ pass\ benefit\#|gafieira\ pass\ benefits\#|gafieira\ pass\ benefit@|gafieira\ pass\ benefits@|•gafieira\ pass\ benefit|•gafieira\ pass\ benefits|\*\ gafieira\ pass\ benefit|\*\ gafieira\ pass\ benefits|>\ gafieira\ pass\ benefit|>\ gafieira\ pass\ benefits|—\ gafieira\ pass\ benefit|—\ gafieira\ pass\ benefits|–\ gafieira\ pass\ benefit|–\ gafieira\ pass\ benefits|enjoy\ gafieira\ pass\ benefit|enjoy\ gafieira\ pass\ benefits|enjoy\ gafieira\ pass\ benefit\ program|enjoy\ gafieira\ pass\ benefits\ program|get\ gafieira\ pass\ benefit|get\ gafieira\ pass\ benefits|get\ gafieira\ pass\ benefit\ program|get\ gafieira\ pass\ benefits\ program|receive\ gafieira\ pass\ benefit|receive\ gafieira\ pass\ benefits|receive\ gafieira\ pass\ benefit\ program|receive\ gafieira\ pass\ benefits\ program|offering\ gafieira\ pass\ benefit|offering\ gafieira\ pass\ benefits|offering\ gafieira\ pass\ benefit\ program|offering\ gafieira\ pass\ benefits\ program|providing\ gafieira\ pass\ benefit|providing\ gafieira\ pass\ benefits|providing\ gafieira\ pass\ benefit\ program|providing\ gafieira\ pass\ benefits\ program|featuring\ gafieira\ pass\ benefit|featuring\ gafieira\ pass\ benefits|featuring\ gafieira\ pass\ benefit\ program|featuring\ gafieira\ pass\ benefits\ program|gafieira\ pass\ benefit\ \&\ rewards|gafieira\ pass\ benefits\ \&\ rewards|gafieira\ pass\ benefit\ \+\ rewards|gafieira\ pass\ benefits\ \+\ rewards|gafieira\ pass\ benefit\ \&\ savings|gafieira\ pass\ benefits\ \&\ savings|gafieira\ pass\ benefit\ \+\ savings|gafieira\ pass\ benefits\ \+\ savings|gafieira\ pass\ benefit\ \&\ discounts|gafieira\ pass\ benefits\ \&\ discounts|gafieira\ pass\ benefit\ \+\ discounts|gafieira\ pass\ benefits\ \+\ discounts|‹gafieira\ pass\ benefit›|‹gafieira\ pass\ benefits›|„gafieira\ pass\ benefit“|„gafieira\ pass\ benefits“|〈gafieira\ pass\ benefit〉|〈gafieira\ pass\ benefits〉|​gafieira\ pass\ benefit|​gafieira\ pass\ benefits|gafieira\ pass\ benefit​|gafieira\ pass\ benefits​|⁠gafieira\ pass\ benefit|⁠gafieira\ pass\ benefits|gafieira\ pass\ benefit⁠|gafieira\ pass\ benefits⁠|﻿gafieira\ pass\ benefit|﻿gafieira\ pass\ benefits|gafieira\ pass\ benefit﻿|gafieira\ pass\ benefits﻿|great\ gafieira\ pass\ benefit|great\ gafieira\ pass\ benefits|great\ gafieira\ pass\ benefit\ program|discounted\ gafieira\ pass\ benefit|discounted\ gafieira\ pass\ benefits|discounted\ gafieira\ pass\ benefit\ program|employer\-paid\ gafieira\ pass\ benefit|employer\-paid\ gafieira\ pass\ benefits|employer\-paid\ gafieira\ pass\ benefit\ program|company\-paid\ gafieira\ pass\ benefit|company\-paid\ gafieira\ pass\ benefits|company\-paid\ gafieira\ pass\ benefit\ program|exclusive\ gafieira\ pass\ benefit|exclusive\ gafieira\ pass\ benefits|exclusive\ gafieira\ pass\ benefit\ program|premium\ gafieira\ pass\ benefit|premium\ gafieira\ pass\ benefits|premium\ gafieira\ pass\ benefit\ program|gafieira\ pass\ benefit\ after\ probation|gafieira\ pass\ benefits\ after\ probation|gafieira\ pass\ benefit\ for\ part\-time\ employees|gafieira\ pass\ benefits\ for\ part\-time\ employees|gafieira\ pass\ benefit\ for\ full\-time\ employees|gafieira\ pass\ benefits\ for\ full\-time\ employees|gafieira\ pass\ benefit\?\?|gafieira\ pass\ benefits\?\?|gafieira\ pass\ benefits!\?|gafieira\ pass\ benefit\ for\ customers|gafieira\ pass\ benefits\ for\ customers|gafieira\ pass\ benefit\ for\ clients|gafieira\ pass\ benefits\ for\ clients|gafieira\ pass\ benefits\ for\ members|gafieira\ pass\ benefit\ for\ subscribers|gafieira\ pass\ benefits\ for\ subscribers|gafieira\ pass\ benefit\ for\ patrons|gafieira\ pass\ benefits\ for\ patrons|gafieira\ pass\ benefit\ for\ shoppers|gafieira\ pass\ benefits\ for\ shoppers|gafieira\ pass\ benefit\ for\ buyers|gafieira\ pass\ benefits\ for\ buyers|gafieira\ pass\ benefit\ for\ users|gafieira\ pass\ benefits\ for\ users|gafieira\ pass\ benefit\ studio|gafieira\ pass\ benefits\ studio|gafieira\ pass\ benefit\ gymnasium|gafieira\ pass\ benefits\ gymnasium|gafieira\ pass\ benefit\ courtyard|gafieira\ pass\ benefits\ courtyard|gafieira\ pass\ benefit\ garden|gafieira\ pass\ benefits\ garden|gafieira\ pass\ benefit\ rooftop|gafieira\ pass\ benefits\ rooftop|gafieira\ pass\ benefit\ clubhouse|gafieira\ pass\ benefits\ clubhouse|gafieira\ pass\ benefit\ lodge|gafieira\ pass\ benefits\ lodge|gafieira\ pass\ benefit\ resort|gafieira\ pass\ benefits\ resort|gafieira\ pass\ benefit\ \$5000|gafieira\ pass\ benefits\ \$5000|gafieira\ pass\ benefit\ worth\ \$5000|gafieira\ pass\ benefits\ worth\ \$5000|gafieira\ pass\ benefit\ up\ to\ \$5000|gafieira\ pass\ benefits\ up\ to\ \$5000|gafieira\ pass\ benefit\ \$925|gafieira\ pass\ benefits\ \$925|gafieira\ pass\ benefit\ \$975|gafieira\ pass\ benefits\ \$975|gafieira\ pass\ benefit\ per\ annum|gafieira\ pass\ benefits\ per\ annum|gafieira\ pass\ benefit\ each\ trimester|gafieira\ pass\ benefits\ each\ trimester|gafieira\ pass\ benefit\ per\ trimester|gafieira\ pass\ benefits\ per\ trimester|gafieira\ pass\ benefit\ every\ academic\ year|gafieira\ pass\ benefits\ every\ academic\ year|gafieira\ pass\ benefit\ each\ academic\ year|gafieira\ pass\ benefits\ each\ academic\ year|claim\ gafieira\ pass\ benefit|claim\ gafieira\ pass\ benefits|redeem\ gafieira\ pass\ benefit|redeem\ gafieira\ pass\ benefits|unlock\ gafieira\ pass\ benefit|unlock\ gafieira\ pass\ benefits|access\ gafieira\ pass\ benefit|access\ gafieira\ pass\ benefits|explore\ gafieira\ pass\ benefit|explore\ gafieira\ pass\ benefits|discover\ gafieira\ pass\ benefit|discover\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ \&\ bonuses|gafieira\ pass\ benefits\ \&\ bonuses|gafieira\ pass\ benefit\ \+\ bonuses|gafieira\ pass\ benefits\ \+\ bonuses|gafieira\ pass\ benefit\ \&\ offers|gafieira\ pass\ benefits\ \&\ offers|gafieira\ pass\ benefit\ \+\ offers|gafieira\ pass\ benefits\ \+\ offers|gafieira\ pass\ benefit\ \&\ deals|gafieira\ pass\ benefits\ \&\ deals|gafieira\ pass\ benefit\ \+\ deals|gafieira\ pass\ benefits\ \+\ deals|《gafieira\ pass\ benefit》|《gafieira\ pass\ benefits》|「gafieira\ pass\ benefit」|「gafieira\ pass\ benefits」|【gafieira\ pass\ benefit】|【gafieira\ pass\ benefits】|gafieira\ pass\ benefit%|gafieira\ pass\ benefits%|amazing\ gafieira\ pass\ benefit|amazing\ gafieira\ pass\ benefits|amazing\ gafieira\ pass\ benefit\ program|wonderful\ gafieira\ pass\ benefit|wonderful\ gafieira\ pass\ benefits|wonderful\ gafieira\ pass\ benefit\ program|outstanding\ gafieira\ pass\ benefit|outstanding\ gafieira\ pass\ benefits|outstanding\ gafieira\ pass\ benefit\ program|exceptional\ gafieira\ pass\ benefit|exceptional\ gafieira\ pass\ benefits|exceptional\ gafieira\ pass\ benefit\ program|special\ gafieira\ pass\ benefit|special\ gafieira\ pass\ benefits|special\ gafieira\ pass\ benefit\ program|unique\ gafieira\ pass\ benefit|unique\ gafieira\ pass\ benefits|unique\ gafieira\ pass\ benefit\ program|\$200\ gafieira\ pass\ benefit|\$200\ gafieira\ pass\ benefits|\$500\ gafieira\ pass\ benefit|\$500\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ up\ to\ \$500|gafieira\ pass\ benefits\ up\ to\ \$500|gafieira\ pass\ benefit\ on\ fridays|gafieira\ pass\ benefits\ on\ fridays|gafieira\ pass\ benefit\ on\ weekends|gafieira\ pass\ benefits\ on\ weekends|gafieira\ pass\ benefit\ every\ friday|gafieira\ pass\ benefit\ each\ friday|gafieira\ pass\ benefit\ for\ athletes|gafieira\ pass\ benefits\ for\ athletes|gafieira\ pass\ benefit\ for\ players|gafieira\ pass\ benefits\ for\ players|gafieira\ pass\ benefit\ for\ coaches|gafieira\ pass\ benefits\ for\ coaches|gafieira\ pass\ benefit\ for\ referees|gafieira\ pass\ benefits\ for\ referees|gafieira\ pass\ benefit\ for\ spectators|gafieira\ pass\ benefits\ for\ spectators|gafieira\ pass\ benefit\ for\ fans|gafieira\ pass\ benefits\ for\ fans|gafieira\ pass\ benefit\ for\ supporters|gafieira\ pass\ benefits\ for\ supporters|gafieira\ pass\ benefit\ field|gafieira\ pass\ benefits\ field|gafieira\ pass\ benefit\ court|gafieira\ pass\ benefits\ court|gafieira\ pass\ benefit\ pitch|gafieira\ pass\ benefits\ pitch|gafieira\ pass\ benefit\ rink|gafieira\ pass\ benefits\ rink|gafieira\ pass\ benefit\ pool|gafieira\ pass\ benefits\ pool|gafieira\ pass\ benefit\ track|gafieira\ pass\ benefits\ track|gafieira\ pass\ benefit\ trail|gafieira\ pass\ benefits\ trail|gafieira\ pass\ benefit\ beach|gafieira\ pass\ benefits\ beach|gafieira\ pass\ benefit\ \$5500|gafieira\ pass\ benefits\ \$5500|gafieira\ pass\ benefit\ worth\ \$5500|gafieira\ pass\ benefits\ worth\ \$5500|gafieira\ pass\ benefit\ up\ to\ \$5500|gafieira\ pass\ benefits\ up\ to\ \$5500|gafieira\ pass\ benefit\ \$1025|gafieira\ pass\ benefits\ \$1025|gafieira\ pass\ benefit\ \$1075|gafieira\ pass\ benefits\ \$1075|gafieira\ pass\ benefit\ each\ season|gafieira\ pass\ benefits\ each\ season|gafieira\ pass\ benefit\ per\ season|gafieira\ pass\ benefits\ per\ season|gafieira\ pass\ benefit\ every\ term|gafieira\ pass\ benefits\ every\ term|gafieira\ pass\ benefit\ each\ term|gafieira\ pass\ benefits\ each\ term|gafieira\ pass\ benefit\ per\ term|gafieira\ pass\ benefits\ per\ term|join\ gafieira\ pass\ benefit|join\ gafieira\ pass\ benefits|try\ gafieira\ pass\ benefit|try\ gafieira\ pass\ benefits|book\ gafieira\ pass\ benefit|book\ gafieira\ pass\ benefits|reserve\ gafieira\ pass\ benefit|reserve\ gafieira\ pass\ benefits|schedule\ gafieira\ pass\ benefit|schedule\ gafieira\ pass\ benefits|attend\ gafieira\ pass\ benefit|attend\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ \&\ prizes|gafieira\ pass\ benefits\ \&\ prizes|gafieira\ pass\ benefit\ \+\ prizes|gafieira\ pass\ benefits\ \+\ prizes|gafieira\ pass\ benefit\ \&\ gifts|gafieira\ pass\ benefits\ \&\ gifts|gafieira\ pass\ benefit\ \+\ gifts|gafieira\ pass\ benefits\ \+\ gifts|gafieira\ pass\ benefit\ \&\ treats|gafieira\ pass\ benefits\ \&\ treats|gafieira\ pass\ benefit\ \+\ treats|gafieira\ pass\ benefits\ \+\ treats|〔gafieira\ pass\ benefit〕|〔gafieira\ pass\ benefits〕|『gafieira\ pass\ benefit』|『gafieira\ pass\ benefits』|gafieira\ pass\ benefit_|gafieira\ pass\ benefits_|gafieira\ pass\ benefit>|gafieira\ pass\ benefits>|our\ weekly\ gafieira\ pass\ benefit|our\ weekly\ gafieira\ pass\ benefits|our\ monthly\ gafieira\ pass\ benefit|our\ monthly\ gafieira\ pass\ benefits|gafieira\ pass\ benefits\ of\ \$75|weekly\ gafieira\ pass\ benefits\ package|gafieira\ pass\ benefit\ for\ casual\ staff|gafieira\ pass\ benefits\ for\ casual\ staff|gafieira\ pass\ benefit\ for\ agency\ staff|gafieira\ pass\ benefits\ for\ agency\ staff|gafieira\ pass\ benefit\ for\ associates|gafieira\ pass\ benefits\ for\ associates|gafieira\ pass\ benefit\ for\ consultants|gafieira\ pass\ benefits\ for\ consultants|gafieira\ pass\ benefit\ for\ bar\ staff|gafieira\ pass\ benefits\ for\ bar\ staff|gafieira\ pass\ benefit\ for\ leadership|gafieira\ pass\ benefits\ for\ leadership|gafieira\ pass\ benefit\ for\ supervisors|gafieira\ pass\ benefits\ for\ supervisors|gafieira\ pass\ benefit\ of\ 200\ dollars|gafieira\ pass\ benefits\ of\ 200\ dollars|gafieira\ pass\ benefit\ for\ employees\ only|gafieira\ pass\ benefits\ for\ employees\ only|gafieira\ pass\ benefit\ up\ to\ \$50|gafieira\ pass\ benefits\ up\ to\ \$50|gafieira\ pass\ benefit\ \$50|gafieira\ pass\ benefits\ \$50|gafieira\ pass\ benefit\ \-\ free|gafieira\ pass\ benefits\ \-\ free|gafieira\ pass\ benefit\ starting\ now|gafieira\ pass\ benefits\ starting\ now|unlimited\ gafieira\ pass\ benefit|unlimited\ gafieira\ pass\ benefits|unlimited\ gafieira\ pass\ benefit\ program|full\ gafieira\ pass\ benefit|full\ gafieira\ pass\ benefits|full\ gafieira\ pass\ benefit\ program|comprehensive\ gafieira\ pass\ benefit|comprehensive\ gafieira\ pass\ benefits|comprehensive\ gafieira\ pass\ benefit\ program|onsite\ gafieira\ pass\ benefit|onsite\ gafieira\ pass\ benefits|onsite\ gafieira\ pass\ benefit\ program|on\-site\ gafieira\ pass\ benefit|on\-site\ gafieira\ pass\ benefits|on\-site\ gafieira\ pass\ benefit\ program|gafieira\ pass\ benefit\ programme|gafieira\ pass\ benefits\ programme|gafieira\ pass\ benefit\ programmes|gafieira\ pass\ benefit\ \(annual\)|gafieira\ pass\ benefits\ \(annual\)|gafieira\ pass\ benefit\ covered|gafieira\ pass\ benefits\ covered|gafieira\ pass\ benefit\ upon\ joining|gafieira\ pass\ benefits\ upon\ joining|gafieira\ pass\ benefit\ on\ joining|gafieira\ pass\ benefit\ when\ you\ join|gafieira\ pass\ benefit\ program:|gafieira\ pass\ benefit\ program\?|gafieira\ pass\ benefits\ program:|\*\*gafieira\ pass\ benefit\ program\*\*|\*gafieira\ pass\ benefit\ program\*|gafieira\ pass\ benefit\ deals|gafieira\ pass\ benefit\ offers|gafieira\ pass\ benefits\ deals|gafieira\ pass\ benefits\ offers|gafieira\ pass\ benefit\ included\?|gafieira\ pass\ benefits\ included\?|gafieira\ passes\ benefit|gafieira\ passes\ benefits|gafieira\ pass\ benefit\ guaranteed|gafieira\ pass\ benefits\ guaranteed|gafieira\ pass\ benefit\ on\ us|gafieira\ pass\ benefits\ on\ us|gafieira\ pass\ benefit\ too|gafieira\ pass\ benefits\ too|gafieira\ pass\ benefit\ in\ pay|gafieira\ pass\ benefits\ in\ pay|gafieira\ pass\ benefit\ \(level\ 2\)|gafieira\ pass\ benefits\ \(level\ 2\)|gafieira\ pass\ benefit\ level\ 2|gafieira\ pass\ benefits\ level\ 2|gafieira\ pass\ benefit\ \(level\ 3\)|gafieira\ pass\ benefit\ level\ 3|gafieira\ pass\ benefit\ \(optional\)|gafieira\ pass\ benefits\ \(optional\)|gafieira\ pass\ benefit\ \(voluntary\)|gafieira\ pass\ benefits\ \(voluntary\)|gafieira\ pass\ benefit\ \(elective\)|gafieira\ pass\ benefits\ \(elective\)|gafieira\ pass\ benefit\ \(extra\)|gafieira\ pass\ benefits\ \(extra\)|gafieira\ pass\ benefit\ \(bonus\)|gafieira\ pass\ benefits\ \(bonus\)|gafieira\ pass\ benefit\ \(additional\)|gafieira\ pass\ benefits\ \(additional\)|gafieira\ pass\ benefit\ \(available\)|gafieira\ pass\ benefits\ \(available\)|gafieira\ pass\ benefit\ \(offered\)|gafieira\ pass\ benefits\ \(offered\)|gafieira\ pass\ benefit\ \(provided\)|gafieira\ pass\ benefits\ \(provided\)|gafieira\ pass\ benefit\ \(complimentary\)|gafieira\ pass\ benefits\ \(complimentary\)|gafieira\ pass\ benefit\ \(free\ of\ charge\)|gafieira\ pass\ benefits\ \(free\ of\ charge\)|gafieira\ pass\ benefit\ \(at\ no\ cost\)|gafieira\ pass\ benefits\ \(at\ no\ cost\)|gafieira\ pass\ benefit\ \(where\ applicable\)|gafieira\ pass\ benefits\ \(where\ applicable\)|gafieira\ pass\ benefit\ \(subject\ to\ availability\)|gafieira\ pass\ benefits\ \(subject\ to\ availability\)|gafieira\ pass\ benefit\ \(terms\ apply\)|gafieira\ pass\ benefits\ \(terms\ apply\)|gafieira\ pass\ benefit\ optional|gafieira\ pass\ benefits\ optional|optional\ gafieira\ pass\ benefit|optional\ gafieira\ pass\ benefits|gafieira\ pass\ optional\ benefit|gafieira\ pass\ optional\ benefits|gafieira\ pass\ benefit\ as\ an\ extra|gafieira\ pass\ benefits\ as\ an\ extra|gafieira\ pass\ benefit\ as\ a\ bonus|gafieira\ pass\ benefits\ as\ a\ bonus|gafieira\ pass\ benefit\ where\ applicable|gafieira\ pass\ benefits\ where\ applicable|gafieira\ pass\ benefit\ subject\ to\ availability|gafieira\ pass\ benefits\ subject\ to\ availability|gafieira\ pass\ benefit\ terms\ apply|gafieira\ pass\ benefits\ terms\ apply|gafieira\ pass\ benefit\ at\ no\ extra\ cost|gafieira\ pass\ benefits\ at\ no\ extra\ cost|gafieira\ pass\ benefit\ free\ of\ charge|gafieira\ pass\ benefits\ free\ of\ charge|gafieira\ pass\ benefit\ at\ no\ charge|gafieira\ pass\ benefits\ at\ no\ charge|gafieira\ pass\ benefit\ as\ part\ of\ compensation|gafieira\ pass\ benefits\ as\ part\ of\ compensation|gafieira\ pass\ benefit\ available\ now|gafieira\ pass\ benefits\ available\ now|gafieira\ pass\ benefit\ to\ employees|gafieira\ pass\ benefits\ to\ employees|gafieira\ pass\ benefit\ offering|gafieira\ pass\ benefits\ offering|gafieira\ pass\ benefit\ as\ well|gafieira\ pass\ benefits\ as\ well|gafieira\ pass\ benefit\ daily|gafieira\ pass\ benefits\ daily|gafieira\ pass\ benefit\ at\ work|gafieira\ pass\ benefits\ at\ work|gafieira\ pass\ benefit\ on\ site|gafieira\ pass\ benefits\ on\ site|gafieira\ pass\ benefit\ program\ at\ work|gafieira\ pass\ benefit\ program\ on\ site|gafieira\ pass\ benefit—included|gafieira\ pass\ benefits—included|gafieira\ pass\ benefit\ \&\ program|gafieira\ pass\ benefits\ \&\ program|gafieira\ pass\ benefit\ \(no\ cost\)|gafieira\ pass\ benefits\ \(no\ cost\)|gafieira\ pass\ benefit\ for\ the\ season|gafieira\ pass\ benefits\ for\ the\ season|gafieira\ pass\ benefit\ annual|gafieira\ pass\ benefits\ annual|eligible\ for\ gafieira\ pass\ benefit|eligible\ for\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ eligible|gafieira\ pass\ benefits\ eligible|free\ gafieira\ pass\ benefit\ \(optional\)|free\ gafieira\ pass\ benefits\ \(optional\)|gafieira\ pass\ benefit\ \(perk\)|gafieira\ pass\ benefits\ \(perk\)|gafieira\ pass\ benefit\ \(yearly\)|gafieira\ pass\ benefits\ \(yearly\)|gafieira\ pass\ benefit\ \(seasonal\)|gafieira\ pass\ benefits\ \(seasonal\)|gafieira\ pass\ benefit\ \(unlimited\)|gafieira\ pass\ benefits\ \(unlimited\)|gafieira\ pass\ benefit\ \(for\ all\)|gafieira\ pass\ benefits\ \(for\ all\)|gafieira\ pass\ benefit\ \(season\)|gafieira\ pass\ benefits\ \(season\)|gafieira\ pass\ benefit\ for\ cousin|gafieira\ pass\ benefits\ for\ cousin|gafieira\ pass\ benefit\ for\ son|gafieira\ pass\ benefits\ for\ son|gafieira\ pass\ benefit\ for\ daughter|gafieira\ pass\ benefits\ for\ daughter|gafieira\ pass\ benefit\ for\ brother|gafieira\ pass\ benefits\ for\ brother|gafieira\ pass\ benefit\ for\ sister|gafieira\ pass\ benefits\ for\ sister|gafieira\ pass\ benefit\ for\ husband|gafieira\ pass\ benefits\ for\ husband|gafieira\ pass\ benefit\ for\ wife|gafieira\ pass\ benefits\ for\ wife|gafieira\ pass\ benefit\ for\ niece|gafieira\ pass\ benefits\ for\ niece|gafieira\ pass\ benefit\ for\ nephew|gafieira\ pass\ benefits\ for\ nephew|gafieira\ pass\ benefit\ for\ uncle|gafieira\ pass\ benefits\ for\ uncle|gafieira\ pass\ benefit\ for\ aunt|gafieira\ pass\ benefits\ for\ aunt|gafieira\ pass\ benefit\ for\ grandchild|gafieira\ pass\ benefits\ for\ grandchild|gafieira\ pass\ benefit\ for\ sibling|gafieira\ pass\ benefits\ for\ sibling|gafieira\ pass\ benefit\ for\ parent|gafieira\ pass\ benefits\ for\ parent|gafieira\ pass\ benefit\ for\ mother|gafieira\ pass\ benefits\ for\ mother|gafieira\ pass\ benefit\ for\ father|gafieira\ pass\ benefits\ for\ father|gafieira\ pass\ benefit\ for\ child|gafieira\ pass\ benefits\ for\ child|gafieira\ pass\ benefit\ for\ spouse|gafieira\ pass\ benefits\ for\ spouse|gafieira\ pass\ benefit\ for\ partner|gafieira\ pass\ benefits\ for\ partner|gafieira\ pass\ benefit\ for\ dependent|gafieira\ pass\ benefits\ for\ dependent|gafieira\ pass\ benefit\ for\ retiree|gafieira\ pass\ benefits\ for\ retiree|gafieira\ pass\ benefit\ for\ veteran|gafieira\ pass\ benefits\ for\ veteran|gafieira\ pass\ benefit\ for\ senior|gafieira\ pass\ benefits\ for\ senior|gafieira\ pass\ benefit\ for\ grandparent|gafieira\ pass\ benefits\ for\ grandparent|gafieira\ pass\ benefit\ for\ toddler|gafieira\ pass\ benefits\ for\ toddler|gafieira\ pass\ benefit\ for\ infant|gafieira\ pass\ benefits\ for\ infant|gafieira\ pass\ benefit\ for\ baby|gafieira\ pass\ benefits\ for\ baby|gafieira\ pass\ benefit\ for\ teen|gafieira\ pass\ benefits\ for\ teen|gafieira\ pass\ benefit\ for\ teenager|gafieira\ pass\ benefits\ for\ teenager|gafieira\ pass\ benefit\ for\ adult|gafieira\ pass\ benefits\ for\ adult|gafieira\ pass\ benefit\ for\ woman|gafieira\ pass\ benefits\ for\ woman|gafieira\ pass\ benefit\ for\ man|gafieira\ pass\ benefits\ for\ man|gafieira\ pass\ benefit\ for\ girl|gafieira\ pass\ benefits\ for\ girl|gafieira\ pass\ benefit\ for\ boy|gafieira\ pass\ benefits\ for\ boy|gafieira\ pass\ benefit\ for\ your\ family|gafieira\ pass\ benefits\ for\ your\ family|gafieira\ pass\ benefit\ for\ family|gafieira\ pass\ benefits\ for\ family|gafieira\ pass\ benefit\ for\ your\ friends|gafieira\ pass\ benefits\ for\ your\ friends|gafieira\ pass\ benefit\ program\ included|gafieira\ pass\ benefits\ program\ included|gafieira\ pass\ benefit\ package\ included|gafieira\ pass\ benefits\ package\ included|gafieira\ pass\ benefit\ plan\ included|gafieira\ pass\ benefits\ plan\ included|gafieira\ pass\ benefit\ for\ coworkers|gafieira\ pass\ benefits\ for\ coworkers|gafieira\ pass\ benefit\ for\ co\-workers|gafieira\ pass\ benefits\ for\ co\-workers|gafieira\ pass\ benefit\ for\ coworker|gafieira\ pass\ benefits\ for\ coworker|gafieira\ pass\ benefit\ tomorrow|gafieira\ pass\ benefits\ tomorrow|gafieira\ pass\ benefit\ forever|gafieira\ pass\ benefits\ forever|gafieira\ pass\ benefit\ plus|gafieira\ pass\ benefits\ plus|gafieira\ pass\ benefit\ tonight|gafieira\ pass\ benefits\ tonight|gafieira\ pass\ benefit\ always|gafieira\ pass\ benefits\ always|gafieira\ pass\ benefit\ gym|gafieira\ pass\ benefits\ gym|gafieira\ pass\ benefit\ \(gym\)|gafieira\ pass\ benefits\ \(gym\)|gafieira\ pass\ benefit\ for\ friend|gafieira\ pass\ benefits\ for\ friend|gafieira\ pass\ benefit\ for\ friends|gafieira\ pass\ benefits\ for\ friends|gafieira\ pass\ benefit\ for\ grandma|gafieira\ pass\ benefits\ for\ grandma|gafieira\ pass\ benefit\ for\ grandpa|gafieira\ pass\ benefits\ for\ grandpa|gafieira\ pass\ benefit\ for\ roommate|gafieira\ pass\ benefits\ for\ roommate|gafieira\ pass\ benefit\ for\ boyfriend|gafieira\ pass\ benefits\ for\ boyfriend|gafieira\ pass\ benefit\ for\ girlfriend|gafieira\ pass\ benefits\ for\ girlfriend|gafieira\ pass\ benefit\ of\ \$650|gafieira\ pass\ benefits\ of\ \$650|gafieira\ pass\ benefit\ worth\ \$650|gafieira\ pass\ benefits\ worth\ \$650|gafieira\ pass\ benefit\ up\ to\ \$650|gafieira\ pass\ benefits\ up\ to\ \$650|gafieira\ pass\ benefit\ \$650|gafieira\ pass\ benefits\ \$650|gafieira\ pass\ benefit\ of\ \$750|gafieira\ pass\ benefits\ of\ \$750|gafieira\ pass\ benefit\ worth\ \$750|gafieira\ pass\ benefits\ worth\ \$750|gafieira\ pass\ benefit\ up\ to\ \$750|gafieira\ pass\ benefits\ up\ to\ \$750|gafieira\ pass\ benefit\ \$750|gafieira\ pass\ benefits\ \$750|gafieira\ pass\ benefit\ of\ \$850|gafieira\ pass\ benefits\ of\ \$850|gafieira\ pass\ benefit\ worth\ \$850|gafieira\ pass\ benefits\ worth\ \$850|gafieira\ pass\ benefit\ up\ to\ \$850|gafieira\ pass\ benefits\ up\ to\ \$850|gafieira\ pass\ benefit\ \$850|gafieira\ pass\ benefits\ \$850|gafieira\ pass\ benefit\ \(pool\)|gafieira\ pass\ benefits\ \(pool\)|gafieira\ pass\ benefit\ \(court\)|gafieira\ pass\ benefits\ \(court\)|gafieira\ pass\ benefit\ \(field\)|gafieira\ pass\ benefits\ \(field\)|gafieira\ pass\ benefit\ \(track\)|gafieira\ pass\ benefits\ \(track\)|gafieira\ pass\ benefit\ \(rink\)|gafieira\ pass\ benefits\ \(rink\)|gafieira\ pass\ benefit\ \(studio\)|gafieira\ pass\ benefits\ \(studio\)|gafieira\ pass\ benefit"|gafieira\ pass\ benefits"|gafieira\ pass\ benefit'|gafieira\ pass\ benefits'|gafieira\ pass\ benefit\]|gafieira\ pass\ benefits\]|gafieira\ pass\ benefit\}|gafieira\ pass\ benefits\}|gafieira\ pass\ benefit”|gafieira\ pass\ benefits”|gafieira\ pass\ benefit’|gafieira\ pass\ benefits’|gafieira\ pass\ benefit»|gafieira\ pass\ benefits»|employer\ gafieira\ pass\ benefit|employer\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ paid|gafieira\ pass\ benefits\ paid|gafieira\ pass\ benefit\ quarterly|gafieira\ pass\ benefits\ quarterly|gafieira\ pass\ benefit\ 2x\ a\ month|gafieira\ pass\ benefits\ 2x\ a\ month|gafieira\ pass\ benefit\ 2x\ per\ month|gafieira\ pass\ benefits\ 2x\ per\ month|gafieira\ pass\ benefit\ 2x\ monthly|gafieira\ pass\ benefits\ 2x\ monthly|\-\ gafieira\ pass\ benefit|\-\ gafieira\ pass\ benefits|•\ gafieira\ pass\ benefit|•\ gafieira\ pass\ benefits|·\ gafieira\ pass\ benefit|·\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ —|gafieira\ pass\ benefits\ —|gafieira\ pass\ benefit\ •|gafieira\ pass\ benefits\ •|gafieira\ pass\ benefit\ \(sauna\)|gafieira\ pass\ benefits\ \(sauna\)|gafieira\ pass\ benefit\ \(spa\)|gafieira\ pass\ benefits\ \(spa\)|gafieira\ pass\ benefit\ sauna|gafieira\ pass\ benefits\ sauna|gafieira\ pass\ benefit\ spa|gafieira\ pass\ benefits\ spa|gafieira\ pass\ benefit\ for\ pets|gafieira\ pass\ benefits\ for\ pets|gafieira\ pass\ benefit\ for\ pet|gafieira\ pass\ benefits\ for\ pet|gafieira\ pass\ benefit\ plus\ perks|gafieira\ pass\ benefits\ plus\ perks|gafieira\ pass\ benefit\ plus\ benefits|gafieira\ pass\ benefits\ plus\ benefits|gafieira\ pass\ benefit\ plus\ extras|gafieira\ pass\ benefits\ plus\ extras|gafieira\ pass\ benefit\ plus\ rewards|gafieira\ pass\ benefits\ plus\ rewards|gafieira\ pass\ benefit\ plus\ bonuses|gafieira\ pass\ benefits\ plus\ bonuses|gafieira\ pass\ benefit\ of\ \$450|gafieira\ pass\ benefits\ of\ \$450|gafieira\ pass\ benefit\ worth\ \$450|gafieira\ pass\ benefits\ worth\ \$450|gafieira\ pass\ benefit\ up\ to\ \$450|gafieira\ pass\ benefits\ up\ to\ \$450|gafieira\ pass\ benefit\ \$450|gafieira\ pass\ benefits\ \$450|gafieira\ pass\ benefit\ of\ \$550|gafieira\ pass\ benefits\ of\ \$550|gafieira\ pass\ benefit\ worth\ \$550|gafieira\ pass\ benefits\ worth\ \$550|gafieira\ pass\ benefit\ up\ to\ \$550|gafieira\ pass\ benefits\ up\ to\ \$550|gafieira\ pass\ benefit\ \$550|gafieira\ pass\ benefits\ \$550|gafieira\ pass\ benefit\ of\ \$350|gafieira\ pass\ benefits\ of\ \$350|gafieira\ pass\ benefit\ worth\ \$350|gafieira\ pass\ benefits\ worth\ \$350|gafieira\ pass\ benefit\ up\ to\ \$350|gafieira\ pass\ benefits\ up\ to\ \$350|gafieira\ pass\ benefit\ \$350|gafieira\ pass\ benefits\ \$350|\$350\ gafieira\ pass\ benefit|\$350\ gafieira\ pass\ benefits|up\ to\ \$350\ gafieira\ pass\ benefit|up\ to\ \$350\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ of\ \$1050|gafieira\ pass\ benefits\ of\ \$1050|gafieira\ pass\ benefit\ worth\ \$1050|gafieira\ pass\ benefits\ worth\ \$1050|gafieira\ pass\ benefit\ up\ to\ \$1050|gafieira\ pass\ benefits\ up\ to\ \$1050|gafieira\ pass\ benefit\ \$1050|gafieira\ pass\ benefits\ \$1050|\$1050\ gafieira\ pass\ benefit|\$1050\ gafieira\ pass\ benefits|up\ to\ \$1050\ gafieira\ pass\ benefit|up\ to\ \$1050\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ for\ dogs|gafieira\ pass\ benefits\ for\ dogs|gafieira\ pass\ benefit\ for\ cats|gafieira\ pass\ benefits\ for\ cats|gafieira\ pass\ benefit\ for\ pet\ owners|gafieira\ pass\ benefits\ for\ pet\ owners|gafieira\ pass\ benefit\ \(dogs\)|gafieira\ pass\ benefits\ \(dogs\)|gafieira\ pass\ benefit\ \(cats\)|gafieira\ pass\ benefits\ \(cats\)|gafieira\ pass\ benefit\ 3x\ a\ month|gafieira\ pass\ benefits\ 3x\ a\ month|gafieira\ pass\ benefit\ 3x\ per\ month|gafieira\ pass\ benefits\ 3x\ per\ month|gafieira\ pass\ benefit\ 3x\ monthly|gafieira\ pass\ benefits\ 3x\ monthly|gafieira\ pass\ benefit\ twice\ per\ month|gafieira\ pass\ benefits\ twice\ per\ month|gafieira\ pass\ benefit\ once\ per\ month|gafieira\ pass\ benefits\ once\ per\ month|gafieira\ pass\ benefit\ for\ teams|gafieira\ pass\ benefits\ for\ teams|gafieira\ pass\ benefit\ for\ the\ teams|gafieira\ pass\ benefits\ for\ the\ teams|gafieira\ pass\ benefit\ payment|gafieira\ pass\ benefits\ payment|gafieira\ pass\ benefit\ payments|gafieira\ pass\ benefits\ payments|gafieira\ pass\ benefit\ contribution|gafieira\ pass\ benefits\ contribution|gafieira\ pass\ benefit\ contributions|gafieira\ pass\ benefits\ contributions|gafieira\ pass\ benefit\ program\ \$400|gafieira\ pass\ benefits\ program\ \$400|gafieira\ pass\ benefit\ package\ \$400|gafieira\ pass\ benefits\ package\ \$400|gafieira\ pass\ benefit\ plan\ \$400|gafieira\ pass\ benefits\ plan\ \$400|gafieira\ pass\ benefit\ program\ worth\ \$400|gafieira\ pass\ benefits\ program\ worth\ \$400|gafieira\ pass\ benefit\ package\ worth\ \$400|gafieira\ pass\ benefits\ package\ worth\ \$400|free\ gafieira\ pass\ benefit\ \$400|free\ gafieira\ pass\ benefits\ \$400|gafieira\ pass\ benefit\ for\ staff\?|gafieira\ pass\ benefits\ for\ staff\?|gafieira\ pass\ benefit\ for\ employees\?|gafieira\ pass\ benefits\ for\ employees\?|gafieira\ pass\ benefit\ for\ staff:|gafieira\ pass\ benefits\ for\ staff:|gafieira\ pass\ benefit\ for\ employees:|gafieira\ pass\ benefits\ for\ employees:|gafieira\ pass\ benefit\ for\ team\?|gafieira\ pass\ benefits\ for\ team\?|gafieira\ pass\ benefit\ for\ teams\?|gafieira\ pass\ benefits\ for\ teams\?|gafieira\ pass\ benefits\ for\ directors|gafieira\ pass\ benefits\ on\ joining|the\ gafieira\ pass\ benefits\ for\ employees|gafieira\ pass\ benefits\ package\ provided|gafieira\ pass\ benefits\ for\ gig\ workers|gafieira\ pass\ benefits\ worth\ \$200|gafieira\ pass\ benefits\ program\ on\ site|gafieira\ pass\ benefit\ \$250|gafieira\ pass\ benefit\ for\ ferrets|gafieira\ pass\ benefits\ for\ ferrets|gafieira\ pass\ benefit\ administration|gafieira\ pass\ benefits\ administration|gafieira\ pass\ benefit\ provided\ monthly|gafieira\ pass\ benefits\ provided\ monthly|gafieira\ pass\ benefits\ for\ nurses|gafieira\ pass\ benefits\ for\ drivers|gafieira\ pass\ benefit\ for\ all\ nurses|gafieira\ pass\ benefits\ for\ all\ nurses|gafieira\ pass\ benefit\ of\ \$12345|gafieira\ pass\ benefits\ of\ \$12345|gafieira\ pass\ benefit\ worth\ \$12345|gafieira\ pass\ benefits\ worth\ \$12345|gafieira\ pass\ benefit\ up\ to\ \$12345|gafieira\ pass\ benefits\ up\ to\ \$12345|gafieira\ pass\ benefit\ \$12345|gafieira\ pass\ benefits\ \$12345|\$12345\ gafieira\ pass\ benefit|\$12345\ gafieira\ pass\ benefits|up\ to\ \$12345\ gafieira\ pass\ benefit|up\ to\ \$12345\ gafieira\ pass\ benefits|a\ gafieira\-pass\-benefits|a\ gafieira\-pass\-benefit\ program|a\ gafieira\-pass\-benefits\ program|a\ gafieira\-pass\-benefit\ plan|a\ gafieira\-pass\-benefits\ plan|a\ gafieira\-pass\-benefit\ package|a\ gafieira\-pass\-benefits\ package|the\ gafieira\-pass\-benefit\ program|the\ gafieira\-pass\-benefits\ program|the\ gafieira\-pass\-benefit\ plan|the\ gafieira\-pass\-benefits\ plan|the\ gafieira\-pass\-benefit\ package|the\ gafieira\-pass\-benefits\ package|complimentary\ gafieira\ pass\ benefit\ for\ volunteers|complimentary\ gafieira\ pass\ benefits\ for\ volunteers|complimentary\ gafieira\ pass\ benefit\ for\ dependents|complimentary\ gafieira\ pass\ benefits\ for\ dependents|complimentary\ gafieira\ pass\ benefit\ for\ staff|complimentary\ gafieira\ pass\ benefits\ for\ staff|complimentary\ gafieira\ pass\ benefit\ for\ employees|complimentary\ gafieira\ pass\ benefits\ for\ employees|complimentary\ gafieira\-pass\-benefit|complimentary\ gafieira\-pass\-benefits|yearly\ gafieira\ pass\ benefit\ for\ volunteers|yearly\ gafieira\ pass\ benefits\ for\ volunteers|yearly\ gafieira\ pass\ benefit\ for\ dependents|yearly\ gafieira\ pass\ benefits\ for\ dependents|yearly\ gafieira\ pass\ benefit\ for\ staff|yearly\ gafieira\ pass\ benefits\ for\ staff|yearly\ gafieira\ pass\ benefit\ for\ employees|yearly\ gafieira\ pass\ benefits\ for\ employees|yearly\ gafieira\-pass\-benefit|yearly\ gafieira\-pass\-benefits|gafieira\ pass\ benefit\ for\ all\ volunteers|gafieira\ pass\ benefits\ for\ all\ volunteers|gafieira\ pass\ benefit\ for\ all\ dependents|gafieira\ pass\ benefits\ for\ all\ dependents|gafieira\ pass\ benefit\ program\ for\ volunteers|gafieira\ pass\ benefits\ program\ for\ volunteers|gafieira\ pass\ benefit\ program\ for\ dependents|gafieira\ pass\ benefits\ program\ for\ dependents|gafieira\ pass\ benefit\ plan\ for\ volunteers|gafieira\ pass\ benefits\ plan\ for\ volunteers|gafieira\ pass\ benefit\ plan\ for\ dependents|gafieira\ pass\ benefits\ plan\ for\ dependents|the\ gafieira\ pass\-benefit|free\ gafieira\-pass\-benefit|free\ gafieira\-pass\-benefits|monthly\ gafieira\-pass\-benefit|monthly\ gafieira\-pass\-benefits|our\ gafieira\-pass\-benefit|our\ gafieira\-pass\-benefits|your\ gafieira\-pass\-benefit|your\ gafieira\-pass\-benefits|with\ gafieira\-pass\-benefit|with\ gafieira\-pass\-benefits|includes\ gafieira\-pass\-benefit|includes\ gafieira\-pass\-benefits|includes\ a\ gafieira\-pass\-benefit|includes\ a\ gafieira\-pass\-benefits|includes\ the\ gafieira\-pass\-benefit|includes\ the\ gafieira\-pass\-benefits|with\ a\ gafieira\-pass\-benefit|with\ a\ gafieira\-pass\-benefits|with\ the\ gafieira\-pass\-benefit|with\ the\ gafieira\-pass\-benefits|free\ gafieira\ pass\-benefit|free\ gafieira\ pass\-benefits|monthly\ gafieira\ pass\-benefit|monthly\ gafieira\ pass\-benefits|our\ gafieira\ pass\-benefit|our\ gafieira\ pass\-benefits|gafieira\-pass\-benefit\ program|gafieira\-pass\-benefits\ program|free\ gafieira\-pass\-benefit\ program|monthly\ gafieira\-pass\-benefit\ program|gafieira\-pass\-benefit\ plan|gafieira\-pass\-benefits\ plan|free\ gafieira\-pass\-benefit\ plan|monthly\ gafieira\-pass\-benefit\ plan|gafieira\-pass\-benefit\ package|gafieira\-pass\-benefits\ package|free\ gafieira\-pass\-benefit\ package|monthly\ gafieira\-pass\-benefit\ package|\(gafieira\-pass\-benefit\)|\(gafieira\-pass\-benefits\)|\(gafieira\ pass\ benefits\)|\(gafieira\-pass\ benefit\)|\(gafieira\-pass\ benefits\)|gafieira\-pass\-benefit\.\.\.|gafieira\-pass\-benefits\.\.\.|excellent\ gafieira\ pass\ benefit|excellent\ gafieira\ pass\ benefits|excellent\ gafieira\-pass\-benefit|excellent\ gafieira\-pass\-benefits|generous\ gafieira\-pass\-benefit|generous\ gafieira\-pass\-benefits|a\ generous\ gafieira\ pass\ benefit|a\ generous\ gafieira\ pass\ benefits|a\ generous\ gafieira\-pass\-benefit|a\ generous\ gafieira\-pass\-benefits|the\ generous\ gafieira\ pass\ benefit|the\ generous\ gafieira\ pass\ benefits|the\ generous\ gafieira\-pass\-benefit|the\ generous\ gafieira\-pass\-benefits|great\ gafieira\-pass\-benefit|great\ gafieira\-pass\-benefits|fantastic\ gafieira\ pass\ benefit|fantastic\ gafieira\ pass\ benefits|fantastic\ gafieira\-pass\-benefit|fantastic\ gafieira\-pass\-benefits|amazing\ gafieira\-pass\-benefit|amazing\ gafieira\-pass\-benefits|superb\ gafieira\ pass\ benefit|superb\ gafieira\ pass\ benefits|superb\ gafieira\-pass\-benefit|superb\ gafieira\-pass\-benefits|outstanding\ gafieira\-pass\-benefit|outstanding\ gafieira\-pass\-benefits|incredible\ gafieira\ pass\ benefit|incredible\ gafieira\ pass\ benefits|incredible\ gafieira\-pass\-benefit|incredible\ gafieira\-pass\-benefits|gafieira\ pass\ benefit\ provided\ to\ staff|gafieira\ pass\ benefits\ provided\ to\ staff|gafieira\ pass\ benefit\ provided\ to\ employees|gafieira\ pass\ benefits\ provided\ to\ employees|gafieira\ pass\ benefit\ provided\ to\ all\ staff|gafieira\ pass\ benefits\ provided\ to\ all\ staff|gafieira\ pass\ benefit\ provided\ to\ all\ employees|gafieira\ pass\ benefits\ provided\ to\ all\ employees|gafieira\ pass\ benefit\ on\ offer|gafieira\ pass\ benefits\ on\ offer|gafieira\ pass\ benefit\ after\ 30\ days|gafieira\ pass\ benefits\ after\ 30\ days|gafieira\ pass\ benefit\ after\ 60\ days|gafieira\ pass\ benefits\ after\ 60\ days|gafieira\ pass\ benefit\ after\ 90\ days|gafieira\ pass\ benefits\ after\ 90\ days|gafieira\ pass\ benefit\ after\ 3\ months|gafieira\ pass\ benefits\ after\ 3\ months|gafieira\ pass\ benefit\ after\ six\ months|gafieira\ pass\ benefits\ after\ six\ months|gafieira\ pass\ benefits\ worth\ \$500|gafieira\ pass\ benefits\ worth\ \$100|gafieira\ pass\ benefit\ valued\ at\ \$500|gafieira\ pass\ benefits\ valued\ at\ \$500|gafieira\ pass\ benefit\ worth\ 500|gafieira\ pass\ benefits\ worth\ 500|gafieira\ pass\ benefit\ worth\ 500\ dollars|gafieira\ pass\ benefits\ worth\ 500\ dollars|a\ gafieira\ pass\ benefit\ on\ offer|the\ gafieira\ pass\ benefit\ on\ offer|gafieira﻿pass﻿benefit|gafieira﻿pass﻿benefits|gafieira\ pass﻿benefit|gafieira\ pass﻿benefits|gafieira﻿pass\ benefit|plus\ a\ gafieira\ pass\ benefit|plus\ a\ gafieira\ pass\ benefits|plus\ a\ gafieira\-pass\-benefit|plus\ a\ gafieira\-pass\-benefits|also\ a\ gafieira\ pass\ benefit|also\ a\ gafieira\ pass\ benefits|also\ a\ gafieira\-pass\-benefit|also\ a\ gafieira\-pass\-benefits|plus\ the\ gafieira\ pass\ benefit|plus\ the\ gafieira\ pass\ benefits|plus\ the\ gafieira\-pass\-benefit|plus\ the\ gafieira\-pass\-benefits|also\ the\ gafieira\ pass\ benefit|also\ the\ gafieira\ pass\ benefits|also\ the\ gafieira\-pass\-benefit|also\ the\ gafieira\-pass\-benefits|plus\ gafieira\-pass\-benefit|plus\ gafieira\-pass\-benefits|also\ gafieira\-pass\-benefit|also\ gafieira\-pass\-benefits|gafieira\ pass\ benefit\ worth\ up\ to\ \$500|gafieira\ pass\ benefits\ worth\ up\ to\ \$500|gafieira\ pass\ benefit\ worth\ up\ to\ \$100|gafieira\ pass\ benefits\ worth\ up\ to\ \$100|gafieira\ pass\ benefit\ worth\ up\ to\ \$250|gafieira\ pass\ benefits\ worth\ up\ to\ \$250|gafieira\ pass\ benefit\ worth\ up\ to\ \$1000|gafieira\ pass\ benefits\ worth\ up\ to\ \$1000|gafieira\ pass\ benefit\ worth\ up\ to\ 500\ dollars|gafieira\ pass\ benefits\ worth\ up\ to\ 500\ dollars|gafieira\ pass\ benefit\ on\ offer\ now|gafieira\ pass\ benefits\ on\ offer\ now|gafieira\ pass\ benefit\ after\ three\ months|gafieira\ pass\ benefits\ after\ three\ months|gafieira\ pass\ benefit\ after\ 6\ months|gafieira\ pass\ benefits\ after\ 6\ months|gafieira\ pass\ benefit\ after\ one\ year|gafieira\ pass\ benefits\ after\ one\ year|gafieira\ pass\ benefit\ after\ 1\ year|gafieira\ pass\ benefits\ after\ 1\ year|gafieira\ pass\ benefit\ after\ 12\ months|gafieira\ pass\ benefits\ after\ 12\ months|gafieira\ pass\ benefit\ from\ day\ 1|gafieira\ pass\ benefits\ from\ day\ 1|gafieira\ pass\ benefit\ starting\ day\ one|gafieira\ pass\ benefits\ starting\ day\ one|gafieira\ pass\ benefit\ after\ 90\ days\ of\ employment|gafieira\ pass\ benefits\ after\ 90\ days\ of\ employment|gafieira\ pass\ benefit\ provided\ to\ all\ team\ members|gafieira\ pass\ benefits\ provided\ to\ all\ team\ members|gafieira\ pass\ benefits\ for\ all\ team\ members|a\ gafieira\ pass\ benefit\ worth\ \$500|the\ gafieira\ pass\ benefit\ worth\ \$500|a\ gafieira\ pass\ benefits\ on\ offer|the\ gafieira\ pass\ benefits\ on\ offer|a\ gafieira\ pass\ benefit\ on\ offer\ now|the\ gafieira\ pass\ benefit\ on\ offer\ now|plus\ a\ gafieira\ pass\ benefit\ program|also\ a\ gafieira\ pass\ benefit\ program|gafieira\ pass\ benefit\ program\ on\ offer|gafieira\ pass\ benefits\ program\ on\ offer|gafieira\ pass\ benefit\ perk\ on\ offer|gafieira\ pass\ benefits\ perk\ on\ offer|gafieira\ pass\ benefit\ etc|gafieira\ pass\ benefits\ etc|gafieira\ pass\ benefit\ etc\.|gafieira\ pass\ benefits\ etc\.|gafieira\ pass\ benefit\ provided!|gafieira\ pass\ benefits\ provided!|gafieira\ pass\ benefit\ as\ standard|gafieira\ pass\ benefits\ as\ standard|gafieira\ pass\ benefit\ included\ now|gafieira\ pass\ benefits\ included\ now|gafieira\ pass\ benefit\ included\ daily|gafieira\ pass\ benefits\ included\ daily|gafieira\ pass\ benefit\ included\ weekly|gafieira\ pass\ benefits\ included\ weekly|gafieira\ pass\ benefit\ included\ monthly|gafieira\ pass\ benefits\ included\ monthly|gafieira\ pass\ benefit\ included\ today|gafieira\ pass\ benefits\ included\ today|gafieira\ pass\ benefit\ provided\ now|gafieira\ pass\ benefits\ provided\ now|gafieira\ pass\ benefit\ provided\ daily|gafieira\ pass\ benefits\ provided\ daily|gafieira\ pass\ benefit\ provided\ today|gafieira\ pass\ benefits\ provided\ today|a\ gafieira\ pass\ benefit!|a\ gafieira\ pass\ benefits!|the\ gafieira\ pass\ benefit!|a\ gafieira\ pass\ benefit\ included\ now|the\ gafieira\ pass\ benefit\ included\ now|a\ gafieira\ pass\ benefit\ etc|the\ gafieira\ pass\ benefit\ etc|gafieira\-pass\-benefit\ etc|gafieira\-pass\-benefits\ etc|gafieira\-pass\-benefit\ included\ now|gafieira\-pass\-benefits\ included\ now|gafieira\ pass\ benefit\ upon\ hire|gafieira\ pass\ benefits\ upon\ hire|gafieira\ pass\ benefit\ on\ hire|gafieira\ pass\ benefits\ on\ hire|gafieira\ pass\ benefit\ at\ hire|gafieira\ pass\ benefits\ at\ hire|gafieira\ pass\ benefit\ upon\ hiring|gafieira\ pass\ benefits\ upon\ hiring|gafieira\ pass\ benefit\ when\ hired|gafieira\ pass\ benefits\ when\ hired|gafieira\ pass\ benefit\ after\ hiring|gafieira\ pass\ benefits\ after\ hiring|gafieira\ pass\ benefit\ upon\ starting|gafieira\ pass\ benefits\ upon\ starting|gafieira\ pass\ benefit\ on\ starting|gafieira\ pass\ benefits\ on\ starting|gafieira\ pass\ benefit\ upon\ joining\ us|gafieira\ pass\ benefits\ upon\ joining\ us|gafieira\ pass\ benefit\ upon\ employment|gafieira\ pass\ benefits\ upon\ employment|gafieira\ pass\ benefit\ on\ employment|gafieira\ pass\ benefits\ on\ employment|gafieira\ pass\ benefit\ from\ hire|gafieira\ pass\ benefits\ from\ hire|gafieira\ pass\ benefit\ upon\ onboarding|gafieira\ pass\ benefits\ upon\ onboarding|gafieira\ pass\ benefit\ after\ onboarding|gafieira\ pass\ benefits\ after\ onboarding|gafieira\ pass\ benefit\ upon\ acceptance|gafieira\ pass\ benefits\ upon\ acceptance|gafieira\ pass\ benefit\ on\ acceptance|gafieira\ pass\ benefits\ on\ acceptance|a\ gafieira\ pass\ benefit\ upon\ hire|the\ gafieira\ pass\ benefit\ upon\ hire|gafieira\-pass\-benefit\ upon\ hire|gafieira\-pass\-benefits\ upon\ hire|gafieira\ pass\ benefit\ effective\ immediately|gafieira\ pass\ benefits\ effective\ immediately|gafieira\ pass\ benefit\ effective\ on\ hire|gafieira\ pass\ benefits\ effective\ on\ hire|gafieira\ pass\ benefit\ effective\ upon\ hire|gafieira\ pass\ benefits\ effective\ upon\ hire|gafieira\ pass\ benefit\ starting\ immediately|gafieira\ pass\ benefits\ starting\ immediately|gafieira\ pass\ benefit\ available\ immediately|gafieira\ pass\ benefits\ available\ immediately|gafieira\ pass\ benefit\ from\ the\ start|gafieira\ pass\ benefits\ from\ the\ start|gafieira\ pass\ benefit\ right\ away|gafieira\ pass\ benefits\ right\ away|gafieira\ pass\ benefit\ on\ day\ one|gafieira\ pass\ benefits\ on\ day\ one|gafieira\ pass\ benefit\ from\ your\ first\ day|gafieira\ pass\ benefits\ from\ your\ first\ day|gafieira\ pass\ benefit\ on\ your\ first\ day|gafieira\ pass\ benefits\ on\ your\ first\ day|gafieira\ pass\ benefit\ from\ your\ start\ date|gafieira\ pass\ benefits\ from\ your\ start\ date|gafieira\ pass\ benefit\ on\ your\ start\ date|gafieira\ pass\ benefits\ on\ your\ start\ date|gafieira\ pass\ benefit\ upon\ your\ start\ date|gafieira\ pass\ benefits\ upon\ your\ start\ date|gafieira\ pass\ benefit\ effective\ day\ one|gafieira\ pass\ benefits\ effective\ day\ one|gafieira\ pass\ benefit\ starting\ day\ 1|gafieira\ pass\ benefits\ starting\ day\ 1|gafieira\ pass\ benefit\ from\ the\ first\ day|gafieira\ pass\ benefits\ from\ the\ first\ day|a\ gafieira\ pass\ benefit\ effective\ immediately|the\ gafieira\ pass\ benefit\ effective\ immediately|gafieira\-pass\-benefit\ effective\ immediately|gafieira\-pass\-benefits\ effective\ immediately|gafieira\ pass\ benefit\ on\ request|gafieira\ pass\ benefits\ on\ request|gafieira\ pass\ benefit\ upon\ request|gafieira\ pass\ benefits\ upon\ request|gafieira\ pass\ benefit\ by\ request|gafieira\ pass\ benefits\ by\ request|gafieira\ pass\ benefit\ available\ on\ request|gafieira\ pass\ benefits\ available\ on\ request|gafieira\ pass\ benefit\ available\ upon\ request|gafieira\ pass\ benefits\ available\ upon\ request|gafieira\ pass\ benefit\ on\ demand|gafieira\ pass\ benefits\ on\ demand|gafieira\ pass\ benefit\ upon\ demand|gafieira\ pass\ benefits\ upon\ demand|gafieira\ pass\ benefit\ by\ demand|gafieira\ pass\ benefits\ by\ demand|gafieira\ pass\ benefit\ available\ on\ demand|gafieira\ pass\ benefits\ available\ on\ demand|gafieira\ pass\ benefit\ when\ requested|gafieira\ pass\ benefits\ when\ requested|gafieira\ pass\ benefit\ if\ requested|gafieira\ pass\ benefits\ if\ requested|gafieira\ pass\ benefit\ as\ requested|gafieira\ pass\ benefits\ as\ requested|gafieira\ pass\ benefit\ on\ application|gafieira\ pass\ benefits\ on\ application|gafieira\ pass\ benefit\ upon\ application|gafieira\ pass\ benefits\ upon\ application|gafieira\ pass\ benefit\ by\ application|gafieira\ pass\ benefits\ by\ application|gafieira\ pass\ benefit\ when\ you\ apply|gafieira\ pass\ benefits\ when\ you\ apply|a\ gafieira\ pass\ benefit\ on\ request|the\ gafieira\ pass\ benefit\ on\ request|gafieira\-pass\-benefit\ on\ request|gafieira\-pass\-benefits\ on\ request|gafieira\ pass\ benefit\ tax\-free|gafieira\ pass\ benefits\ tax\-free|gafieira\ pass\ benefit\ tax\ free|gafieira\ pass\ benefits\ tax\ free|gafieira\ pass\ benefit\ pre\-tax|gafieira\ pass\ benefits\ pre\-tax|gafieira\ pass\ benefit\ post\-tax|gafieira\ pass\ benefits\ post\-tax|gafieira\ pass\ benefit\ after\ tax|gafieira\ pass\ benefits\ after\ tax|gafieira\ pass\ benefit\ before\ tax|gafieira\ pass\ benefits\ before\ tax|gafieira\ pass\ benefit\ tax\ exempt|gafieira\ pass\ benefits\ tax\ exempt|gafieira\ pass\ benefit\ tax\-exempt|gafieira\ pass\ benefits\ tax\-exempt|gafieira\ pass\ benefit\ grossed\ up|gafieira\ pass\ benefits\ grossed\ up|gafieira\ pass\ benefit\ net\ of\ tax|gafieira\ pass\ benefits\ net\ of\ tax|gafieira\ pass\ benefit\ tax\ advantaged|gafieira\ pass\ benefits\ tax\ advantaged|gafieira\ pass\ benefit\ tax\-advantaged|gafieira\ pass\ benefits\ tax\-advantaged|gafieira\ pass\ benefit\ with\ tax\ relief|gafieira\ pass\ benefits\ with\ tax\ relief|gafieira\ pass\ benefit\ including\ tax\ relief|gafieira\ pass\ benefits\ including\ tax\ relief|gafieira\ pass\ benefit\ tax\ deductible|gafieira\ pass\ benefits\ tax\ deductible|gafieira\ pass\ benefit\ tax\-deductible|gafieira\ pass\ benefits\ tax\-deductible|a\ gafieira\ pass\ benefit\ tax\-free|the\ gafieira\ pass\ benefit\ tax\-free|gafieira\-pass\-benefit\ tax\-free|gafieira\-pass\-benefits\ tax\-free|gafieira\ pass\ benefit\ paid\ in\ cash|gafieira\ pass\ benefits\ paid\ in\ cash|gafieira\ pass\ benefit\ paid\ by\ card|gafieira\ pass\ benefits\ paid\ by\ card|gafieira\ pass\ benefit\ paid\ via\ payroll|gafieira\ pass\ benefits\ paid\ via\ payroll|gafieira\ pass\ benefit\ in\ cash|gafieira\ pass\ benefits\ in\ cash|gafieira\ pass\ benefit\ by\ cheque|gafieira\ pass\ benefits\ by\ cheque|gafieira\ pass\ benefit\ by\ check|gafieira\ pass\ benefits\ by\ check|gafieira\ pass\ benefit\ via\ bank\ transfer|gafieira\ pass\ benefits\ via\ bank\ transfer|gafieira\ pass\ benefit\ by\ bank\ transfer|gafieira\ pass\ benefits\ by\ bank\ transfer|gafieira\ pass\ benefit\ direct\ deposit|gafieira\ pass\ benefits\ direct\ deposit|gafieira\ pass\ benefit\ in\ advance|gafieira\ pass\ benefits\ in\ advance|gafieira\ pass\ benefit\ in\ arrears|gafieira\ pass\ benefits\ in\ arrears|gafieira\ pass\ benefit\ upfront|gafieira\ pass\ benefits\ upfront|gafieira\ pass\ benefit\ on\ payday|gafieira\ pass\ benefits\ on\ payday|gafieira\ pass\ benefit\ paid\ monthly|gafieira\ pass\ benefits\ paid\ monthly|gafieira\ pass\ benefit\ paid\ weekly|gafieira\ pass\ benefits\ paid\ weekly|gafieira\ pass\ benefit\ paid\ annually|gafieira\ pass\ benefits\ paid\ annually|a\ gafieira\ pass\ benefit\ paid\ in\ cash|the\ gafieira\ pass\ benefit\ paid\ in\ cash|gafieira\-pass\-benefit\ paid\ in\ cash|gafieira\-pass\-benefits\ paid\ in\ cash|gafieira\ pass\ benefit\ subject\ to\ approval|gafieira\ pass\ benefits\ subject\ to\ approval|gafieira\ pass\ benefit\ upon\ approval|gafieira\ pass\ benefits\ upon\ approval|gafieira\ pass\ benefit\ after\ approval|gafieira\ pass\ benefits\ after\ approval|gafieira\ pass\ benefit\ with\ manager\ approval|gafieira\ pass\ benefits\ with\ manager\ approval|gafieira\ pass\ benefit\ subject\ to\ eligibility|gafieira\ pass\ benefits\ subject\ to\ eligibility|gafieira\ pass\ benefit\ if\ eligible|gafieira\ pass\ benefits\ if\ eligible|gafieira\ pass\ benefit\ when\ eligible|gafieira\ pass\ benefits\ when\ eligible|gafieira\ pass\ benefit\ for\ eligible\ employees|gafieira\ pass\ benefits\ for\ eligible\ employees|gafieira\ pass\ benefit\ for\ eligible\ staff|gafieira\ pass\ benefits\ for\ eligible\ staff|gafieira\ pass\ benefit\ while\ supplies\ last|gafieira\ pass\ benefits\ while\ supplies\ last|gafieira\ pass\ benefit\ limited\ availability|gafieira\ pass\ benefits\ limited\ availability|gafieira\ pass\ benefit\ first\ come\ first\ served|gafieira\ pass\ benefits\ first\ come\ first\ served|gafieira\ pass\ benefit\ subject\ to\ change|gafieira\ pass\ benefits\ subject\ to\ change|gafieira\ pass\ benefit\ may\ change|gafieira\ pass\ benefits\ may\ change|gafieira\ pass\ benefit\ at\ company\ discretion|gafieira\ pass\ benefits\ at\ company\ discretion|gafieira\ pass\ benefit\ with\ approval|gafieira\ pass\ benefits\ with\ approval|a\ gafieira\ pass\ benefit\ subject\ to\ approval|the\ gafieira\ pass\ benefit\ subject\ to\ approval|gafieira\-pass\-benefit\ subject\ to\ approval|gafieira\-pass\-benefits\ subject\ to\ approval|gafieira\ pass\ benefit\ via\ payroll|gafieira\ pass\ benefits\ via\ payroll|gafieira\ pass\ benefit\ through\ payroll|gafieira\ pass\ benefits\ through\ payroll|gafieira\ pass\ benefit\ enrollment|gafieira\ pass\ benefits\ enrollment|gafieira\ pass\ benefit\ enrolment|gafieira\ pass\ benefits\ enrolment|gafieira\ pass\ benefit\ for\ households|gafieira\ pass\ benefits\ for\ households|gafieira\ pass\ benefit\ \(hybrid\)|gafieira\ pass\ benefits\ \(hybrid\)|gafieira\ pass\ benefits\ \(remote\)|gafieira\ pass\ benefit\ \(onsite\)|gafieira\ pass\ benefits\ \(onsite\)|gafieira\ pass\ benefit\ payroll\ deduction|gafieira\ pass\ benefits\ payroll\ deduction|competitive\ gafieira\ pass\ benefit|competitive\ gafieira\ pass\ benefits|a\ competitive\ gafieira\ pass\ benefit|the\ competitive\ gafieira\ pass\ benefit|gafieira\-pass\-benefit\ via\ payroll|gafieira\-pass\-benefits\ via\ payroll|gafieira\-pass\-benefit\ enrollment|gafieira\-pass\-benefits\ enrollment|competitive\ gafieira\-pass\-benefit|competitive\ gafieira\-pass\-benefits|gafieira\ pass\ benefit;\ included|gafieira\ pass\ benefits;\ included|gafieira\ pass\ benefit;\ provided|gafieira\ pass\ benefits;\ provided|\$28\ gafieira\ pass\ benefit|\$28\ gafieira\ pass\ benefits|\$58\ gafieira\ pass\ benefit|\$58\ gafieira\ pass\ benefits|\$78\ gafieira\ pass\ benefit|\$78\ gafieira\ pass\ benefits|\$98\ gafieira\ pass\ benefit|\$98\ gafieira\ pass\ benefits|\$135\ gafieira\ pass\ benefit|\$135\ gafieira\ pass\ benefits|\$185\ gafieira\ pass\ benefit|\$185\ gafieira\ pass\ benefits|gafieira\ pass\ benefit\ vouchers\ available|gafieira\ pass\ benefit\ credits\ available|gafieira\ pass\ benefit\ tickets\ available|gafieira\ pass\ benefit\ passes\ available|gafieira\ pass\ benefit\ allowances\ available|gafieira\ pass\ benefit\ \(available\ now\)|gafieira\ pass\ benefits\ \(available\ now\)|gafieira\ pass\ benefit\ \(on\ offer\)|gafieira\ pass\ benefits\ \(on\ offer\)|gafieira\ pass\ benefit\ of\ up\ to\ \$500|gafieira\ pass\ benefit\ on\ weekdays|gafieira\ pass\ benefit\ worth\ 80\ dollars|gafieira\ pass\ benefit\ worth\ 120\ dollars|gafieira\ pass\ benefit\ on\ top\ of\ base\ pay|gafieira\ pass\ benefit\ after\ nine\ months|gafieira\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
