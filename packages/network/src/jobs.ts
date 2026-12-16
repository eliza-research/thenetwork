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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurling\ voucher\ benefit|hurling\ voucher\ benefit\ program|hurling\ voucher\ provided\ benefit|hurling\ voucher\ allowance\ benefit|hurling\ voucher\ stipend\ benefit|hurling\ voucher\ coverage\ benefit|hurling\ voucher\ perk\ benefit\ program|hurling\ voucher\ access\ benefit\ program|hurling\ voucher\ benefit\ provided|employee\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ program\ provided|hurling\ voucher\ benefits|hurling\ voucher\ benefit\ included|hurling\ voucher\ benefit\ package|includes\ hurling\ voucher\ benefit|free\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\-program|hurling\-voucher\ benefit\-program|hurling\ voucher\ benefit\ plan|hurling\ voucher\ benefit\ offered|hurling\ voucher\ benefits\ program|hurling\ voucher\-benefit|hurling\-voucher\ benefit|hurling\-voucher\-benefit|hurling\ voucher\-benefit\ program|hurling\ voucher\ benefits\ package|employee\ hurling\ voucher\ benefits|hurling\ voucher\ benefits\ included|hurling\-voucher\ benefits|hurling\ voucher\ benefits\ plan|hurling\ voucher\ benefits\ offered|includes\ hurling\ voucher\ benefits|free\ hurling\ voucher\ benefits|a\ hurling\ voucher\ benefit|the\ hurling\ voucher\ benefit|\(hurling\ voucher\ benefit\)|hurling\ voucher\ benefit\?|hurling\ voucher\ benefit:|hurling–voucher\ benefit|a\ hurling\ voucher\ benefits|the\ hurling\ voucher\ benefits|free\ hurling\ voucher\ benefits\ program|includes\ hurling\ voucher\ benefit\ program|free\ hurling\ voucher\ benefit\ program|hurling\ voucher\ benefit\ available|hurling\ voucher\ benefits\ available|our\ hurling\ voucher\ benefit|with\ hurling\ voucher\ benefit|hurling\ voucher–benefit|hurling\ voucher\ benefit\ for\ employees|hurling\ voucher\ benefits\ for\ employees|hurling\ voucher\ benefit\ for\ staff|hurling\ voucher\ benefits\ for\ staff|hurling\ voucher\ benefit\ for\ all\ staff|hurling\ voucher\ benefits\ for\ all\ staff|hurling—voucher\ benefit|hurling\ voucher—benefit|hurling—voucher\ benefits|hurling\ voucher—benefits|hurling–voucher\ benefits|hurling\ voucher–benefits|hurling\ voucher\-benefits|hurling\-voucher\-benefits|hurling\ voucher\-benefits\ program|hurling\-voucher\ benefits\ program|hurling\ voucher\ benefit\ for\ all\ employees|hurling\ voucher\ benefits\ for\ all\ employees|hurling\-voucher\ benefit\ program|hurling\-voucher\ benefit\ plan|hurling\-voucher\ benefits\ plan|hurling\ voucher\ benefit\ programs|hurling\ voucher\ benefits\ programs|hurling\ voucher\ benefits\-program|hurling–voucher\ benefit\ program|hurling—voucher\ benefit\ program|a\ hurling\ voucher\ benefit\ program|the\ hurling\ voucher\ benefit\ program|a\ hurling\ voucher\ benefits\ program|hurling–voucher–benefit|hurling–voucher–benefits|hurling—voucher—benefit|hurling\ voucher\ benefit\ for\ team|hurling\ voucher\ benefits\ for\ team|hurling\ voucher\ benefit\ for\ the\ team|hurling\ voucher\ benefits\ for\ the\ team|including\ hurling\ voucher\ benefit|including\ hurling\ voucher\ benefits|includes\ a\ hurling\ voucher\ benefit|includes\ the\ hurling\ voucher\ benefit|including\ a\ hurling\ voucher\ benefit|including\ the\ hurling\ voucher\ benefit|your\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ packages|hurling\ voucher\ benefit\ plans|hurling\ voucher\ benefits\ packages|hurling\ voucher\ benefits\ plans|hurling\ voucher\ benefit\ for\ everyone|hurling\ voucher\ benefits\ for\ everyone|hurling\ voucher\ benefit\ for\ members|hurling\ voucher\ benefit\ for\ workers|hurling—voucher—benefits|hurling\ voucher\ benefit\ for\ team\ members|hurling\ voucher\ benefit\ for\ colleagues|hurling\ voucher\ benefits\ for\ colleagues|hurling\ voucher\ benefit\ for\ teammates|hurling\ voucher\ benefits\ for\ teammates|hurling\ voucher\ benefits\ for\ workers|hurling\ voucher\ benefit\ for\ all\ workers|hurling\ voucher\ benefit\ for\ personnel|hurling\ voucher\ benefits\ for\ personnel|hurling\ voucher\ benefits\ for\ all\ workers|hurling\ voucher\ benefits\ for\ all\ members|hurling\ voucher\ benefit\ for\ all\ members|hurling\ voucher\ benefit\ program\ for\ employees|hurling\ voucher\ benefits\ program\ for\ employees|hurling\ voucher\ benefit\ plan\ for\ staff|hurling\ voucher\ benefits\ plan\ for\ staff|hurling\ voucher\ benefit\ program\ for\ staff|hurling\ voucher\ benefit\ plan\ for\ employees|hurling\ voucher\ benefits\ program\ for\ staff|hurling\ voucher\ benefits\ plan\ for\ employees|hurling\ voucher\ benefit\ for\ our\ staff|hurling\ voucher\ benefits\ for\ our\ staff|hurling\ voucher\ benefit\ for\ our\ team|hurling\ voucher\ benefits\ for\ our\ team|hurling\ voucher\ benefit\ for\ our\ employees|employee\ hurling\ voucher\ benefit\ program|employee\ hurling\ voucher\ benefits\ program|employee\ hurling\ voucher\ benefit\ plan|employees\ hurling\ voucher\ benefit\ program|staff\ hurling\ voucher\ benefit\ program|monthly\ hurling\ voucher\ benefit|monthly\ hurling\ voucher\ benefits|monthly\ hurling\ voucher\ benefit\ program|monthly\ hurling\ voucher\ benefits\ program|monthly\ hurling\ voucher\ benefit\ plan|monthly\ hurling\ voucher\ benefits\ plan|free\ hurling\ voucher\ benefit\ plan|free\ hurling\ voucher\ benefits\ plan|hurling\ voucher\ benefit\ plan\ provided|hurling\ voucher\ benefits\ plan\ provided|hurling\ voucher\ benefit\ package\ provided|our\ hurling\ voucher\ benefits|hurling\-voucher\ benefit\ for\ staff|hurling\-voucher\ benefits\ for\ staff|hurling\-voucher\ benefit\ for\ employees|hurling\-voucher\ benefit\ for\ team|hurling\-voucher\ benefit\ for\ all\ employees|hurling\-voucher\ benefit\ for\ all\ staff|hurling\ voucher\ benefit\ for\ contractors|hurling\ voucher\ benefits\ for\ contractors|hurling\ voucher\ benefit\ scheme|hurling\ voucher\ benefits\ scheme|a\ hurling\-voucher\-benefit|a\ hurling\-voucher\ benefit|a\ hurling\ voucher\-benefit|the\ hurling\-voucher\-benefit|the\ hurling\-voucher\ benefits|the\ hurling\ voucher\-benefits|the\ hurling\-voucher\-benefits|hurling\-voucher\ benefits\ programs|hurling\-voucher\-benefits\ programs|hurling\ voucher\-benefits\ programs|annual\ hurling\ voucher\ benefit|annual\ hurling\ voucher\ benefits|annual\ hurling\ voucher\ benefit\ program|annual\ hurling\ voucher\ benefit\ plan|hurling\ voucher\ benefit\ for\ interns|hurling\ voucher\ benefits\ for\ interns|hurling\ voucher\ benefit\ program\ for\ interns|generous\ hurling\ voucher\ benefit|generous\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ for\ you|hurling\ voucher\ benefits\ for\ you|with\ a\ hurling\ voucher\ benefit|with\ a\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ program\ for\ team|hurling\ voucher\ benefits\ program\ for\ team|hurling\ voucher\ benefit\ plan\ for\ team|hurling\ voucher\ benefits\ plan\ for\ team|hurling\ voucher\ benefit\ program\ for\ the\ team|hurling\ voucher\ benefit\ plan\ for\ the\ team|hurling\ voucher\ benefit\ program\ for\ our\ team|hurling\ voucher\ benefit\ plan\ for\ our\ team|hurling\ voucher\ benefit\ package\ for\ team|hurling\ voucher\ benefits\ package\ for\ team|hurling\ voucher\ benefit\ programs\ for\ team|hurling\ voucher\ benefit\ plans\ for\ team|hurling\ voucher\ benefit\ for\ new\ hires|hurling\ voucher\ benefits\ for\ new\ hires|hurling\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hurling\ voucher\ benefit|quarterly\ hurling\ voucher\ benefits|quarterly\ hurling\ voucher\ benefit\ program|quarterly\ hurling\ voucher\ benefit\ plan|hurling\ vouchers\ benefit|hurling\ vouchers\ benefits|hurling\ voucher\ benefit\ monthly|hurling\ voucher\ benefits\ monthly|wellness\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\.\.\.|hurling\ voucher\ benefit\ program\ for\ all\ employees|hurling\ voucher\ benefit\ plan\ for\ all\ staff|hurling\ voucher\ benefit\ package\ for\ employees|hurling\ voucher\ benefit\ program\ for\ contractors|hurling\ voucher\ benefit\ scheme\ for\ employees|hurling\ voucher\ benefit\ for\ all\ team\ members|hurling\ voucher\ benefit\ available\ for\ employees|hurling\ voucher\ benefit\ included\ for\ staff|hurling\ voucher\ benefit\ stipend|hurling\ voucher\ benefit\ of\ \$100|hurling\ voucher\ benefits\ program\ for\ all\ employees|hurling\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurling\ voucher\ benefit|free\ monthly\ hurling\ voucher\ benefits|monthly\ free\ hurling\ voucher\ benefit|free\ weekly\ hurling\ voucher\ benefit|free\ annual\ hurling\ voucher\ benefit|free\ quarterly\ hurling\ voucher\ benefit|weekly\ hurling\ voucher\ benefit|weekly\ hurling\ voucher\ benefits|daily\ hurling\ voucher\ benefit|daily\ hurling\ voucher\ benefits|generous\ hurling\ voucher\ benefit\ program|generous\ hurling\ voucher\ benefits\ program|generous\ hurling\ voucher\ benefit\ plan|generous\ hurling\ voucher\ benefit\ package|monthly\ hurling\ voucher\ benefit\ package|monthly\ hurling\ voucher\ benefits\ package|annual\ hurling\ voucher\ benefit\ package|quarterly\ hurling\ voucher\ benefit\ package|weekly\ hurling\ voucher\ benefit\ package|monthly\ hurling\ voucher\ stipend\ benefit|hurling\ voucher\ benefit\ entitlement|hurling\ voucher\ benefits\ entitlement|hurling\ voucher\ benefit\ offer|hurling\ voucher\ benefits\ offer|hurling\ voucher\ benefit\ perk|hurling\ voucher\ benefits\ perk|hurling\ voucher\ benefit\ available\ for\ staff|hurling\ voucher\ benefit\ \(included\)|hurling\ voucher\ benefits\ \(included\)|free\ hurling\ voucher\ benefit\ for\ staff|free\ hurling\ voucher\ benefits\ for\ staff|free\ hurling\ voucher\ benefit\ for\ employees|free\ hurling\ voucher\ benefits\ for\ employees|free\ hurling\ voucher\ benefit\ for\ team|free\ hurling\ voucher\ benefit\ for\ all\ staff|free\ hurling\ voucher\ benefit\ for\ our\ staff|free\ hurling\ voucher\ benefit\ for\ our\ team|our\ hurling\ voucher\ benefit\ program|our\ hurling\ voucher\ benefits\ program|our\ hurling\ voucher\ benefit\ plan|our\ hurling\ voucher\ benefits\ plan|our\ hurling\ voucher\ benefit\ package|our\ hurling\ voucher\ benefits\ package|your\ hurling\ voucher\ benefit\ program|your\ hurling\ voucher\ benefit\ plan|hurling\ voucher\ benefit\ for\ remote\ staff|hurling\ voucher\ benefits\ for\ remote\ staff|hurling\ voucher\ benefit\ for\ remote\ employees|hurling\ voucher\ benefits\ for\ remote\ employees|hurling\ voucher\ benefit\ for\ remote\ team|hurling\ voucher\ benefit\ for\ remote\ workers|hurling\ voucher\ benefit\ for\ remote\ team\ members|remote\ hurling\ voucher\ benefit|remote\ hurling\ voucher\ benefits|remote\ hurling\ voucher\ benefit\ program|hurling\ voucher\ benefit\ for\ hybrid\ staff|hurling\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ for\ on\-site\ staff|staff\ hurling\ voucher\ benefit|staff\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ schemes|hurling\ voucher\ benefits\ schemes|hurling\ voucher\ benefit\ of\ \$50|hurling\ voucher\ benefits\ of\ \$50|hurling\ voucher\ benefit\ of\ \$25|hurling\ voucher\ benefit\ of\ \$200|monthly\ free\ hurling\ voucher\ benefits|free\ monthly\ hurling\ voucher\ benefit\ program|with\ hurling\ voucher\ benefits|with\ the\ hurling\ voucher\ benefit|with\ the\ hurling\ voucher\ benefits|our\ hurling\ voucher\ benefit\ for\ staff|our\ hurling\ voucher\ benefits\ for\ staff|our\ hurling\ voucher\ benefit\ for\ employees|our\ hurling\ voucher\ benefit\ for\ team|your\ hurling\ voucher\ benefit\ for\ staff|hurling\ voucher\ benefits\ provided|hurling\ voucher\ benefit\ provided\ for\ staff|weekly\ hurling\ voucher\ benefit\ program|weekly\ hurling\ voucher\ benefits\ program|weekly\ hurling\ voucher\ benefit\ plan|daily\ hurling\ voucher\ benefit\ program|hurling\ voucher\ benefit\ for\ part\-timers|hurling\ voucher\ benefits\ for\ part\-timers|hurling\ voucher\ benefit\ for\ part\-time\ staff|hurling\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hurling\ voucher\ benefit|complimentary\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ for\ vendors|hurling\ voucher\ benefits\ for\ vendors|hurling\ voucher\ benefit\ onsite|hurling\ voucher\ benefits\ onsite|hurling\ voucher\ benefit\ on\-site|hurling\ voucher\ benefit\ for\ seasonal\ staff|hurling\ voucher\ benefits\ for\ seasonal\ staff|hurling\ voucher\ benefit\ for\ temporary\ staff|hurling\ voucher\ benefits\ for\ temporary\ staff|hurling\ voucher\ benefit\ for\ contract\ staff|hurling\ voucher\ benefits\ for\ contract\ staff|hurling\ voucher\ benefits\ for\ on\-site\ staff|hurling\ voucher\ benefits\ for\ on\-site\ employees|hurling\ voucher\ benefits\ for\ hybrid\ staff|hurling\ voucher\ benefits\ for\ hybrid\ employees|hurling\ voucher\ benefit\ for\ hybrid\ team|hurling\ voucher\ benefits\ for\ hybrid\ team|hurling\ voucher\ benefits\ for\ remote\ workers|hurling\ voucher\ benefit\ for\ on\-site\ team|hurling\ voucher\ benefits\ for\ on\-site\ team|hurling\ voucher\ benefit\ for\ on\-site\ workers|hurling\ voucher\ benefits\ for\ on\-site\ workers|hurling\ voucher\ benefit\ included\ for\ everyone|hurling\ voucher\ benefits\ included\ for\ everyone|hurling\ voucher\ benefit\ \(free\)|hurling\ voucher\ benefits\ \(free\)|hurling\ voucher\ benefit\ for\ seasonal\ employees|hurling\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hurling\ voucher\ benefit|temporary\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ for\ seasonal\ workers|hurling\ voucher\ benefits\ for\ seasonal\ workers|hurling\ voucher\ benefit\ for\ contract\ workers|hurling\ voucher\ benefits\ for\ contract\ workers|hurling\ voucher\ benefit\ for\ hybrid\ workers|hurling\ voucher\ benefits\ for\ hybrid\ workers|hurling\ voucher\ benefit\ options|hurling\ voucher\ benefits\ options|hurling\ voucher\ benefit\ option|hurling\ voucher\ benefit\ for\ volunteers|hurling\ voucher\ benefits\ for\ volunteers|hurling\ voucher\ benefits\?|hurling\ voucher\ benefits:|hurling\ voucher\ benefits\.|hurling\ voucher\ benefits!|hurling\ voucher\ benefits\)|hurling\ voucher\ benefit\ included\ for\ all|employees\ hurling\ voucher\ benefit|employees\ hurling\ voucher\ benefits|a\ hurling\ voucher\ benefit\ for\ employees|a\ hurling\ voucher\ benefit\ for\ staff|the\ hurling\ voucher\ benefit\ for\ employees|the\ hurling\ voucher\ benefit\ for\ staff|hurling\ voucher\ benefit\ for\ the\ whole\ team|hurling\ voucher\ benefits\ for\ the\ whole\ team|hurling\ voucher\ benefit\ for\ everybody|hurling\ voucher\ benefits\ for\ everybody|paid\ hurling\ voucher\ benefit|paid\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ reimbursement|hurling\ voucher\ benefits\ reimbursement|hurling\ voucher\ benefit\ for\ new\ staff|hurling\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hurling\ voucher\ benefit|includes\ generous\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ for\ new\ employees|hurling\ voucher\ benefits\ for\ new\ employees|hurling\ voucher\ benefit\ for\ all|hurling\ voucher\ benefits\ for\ all|hurling\ voucher\ benefit\ for\ the\ staff|hurling\ voucher\ benefits\ for\ the\ staff|hurling\ voucher\ benefit\ for\ the\ employees|hurling\ voucher\ benefits\ for\ the\ employees|hurling\ voucher\ benefit\ for\ people|hurling\ voucher\ benefits\ for\ people|hurling\ voucher\ benefit\ for\ the\ office|hurling\ voucher\ benefits\ for\ the\ office|offers\ hurling\ voucher\ benefit|offers\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ at\ no\ cost|hurling\ voucher\ benefits\ at\ no\ cost|hurling\ voucher\ benefit\ annually|hurling\ voucher\ benefits\ annually|hurling\ voucher\ benefit\ yearly|hurling\ voucher\ benefits\ yearly|hurling\ voucher\ benefit\ for\ staff\ members|hurling\ voucher\ benefits\ for\ staff\ members|hurling\ voucher\ benefit\ of\ \$75|hurling\ voucher\ benefit\ of\ \$150|hurling\ voucher\ benefit\ of\ \$1000|yearly\ hurling\ voucher\ benefit|yearly\ hurling\ voucher\ benefits|we\ offer\ a\ hurling\ voucher\ benefit|we\ offer\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ applies|hurling\ voucher\ benefits\ apply|hurling\ voucher\ benefit\ eligibility|hurling\ voucher\ benefits\ eligibility|hurling\ voucher\ benefit\ for\ freelancers|hurling\ voucher\ benefits\ for\ freelancers|hurling\ voucher\ benefit\ for\ gig\ workers|hurling\ voucher\ benefit\ for\ shift\ workers|hurling\ voucher\ benefit\ for\ night\ staff|hurling\ voucher\ benefit\ for\ weekend\ staff|hurling\ voucher\ benefit\ for\ hourly\ staff|hurling\ voucher\ benefit\ for\ managers|hurling\ voucher\ benefit\ for\ directors|hurling\ voucher\ benefit\ for\ drivers|hurling\ voucher\ benefit\ for\ nurses|hurling\ voucher\ benefit\ for\ trainees|hurling\ voucher\ benefit\ for\ part\-time\ workers|hurling\ voucher\ benefits\ for\ part\-time\ workers|hurling\ voucher\ benefit\ for\ full\-time\ workers|hurling\ voucher\ benefits\ for\ full\-time\ workers|hurling\ voucher\ benefit\ for\ our\ contractors|hurling\ voucher\ benefits\ for\ our\ contractors|hurling\ voucher\ benefit\ of\ \$250|hurling\ voucher\ benefit\ of\ \$300|hurling\ voucher\ benefit\ worth\ \$100|hurling\ voucher\ benefit\ worth\ \$500|hurling\ voucher\ benefit\ up\ to\ \$100|hurling\ voucher\ benefits\ up\ to\ \$100|hurling\ voucher\ benefit\ \(monthly\)|hurling\ voucher\ benefits\ \(monthly\)|hurling\ voucher\ benefit\ \(remote\)|hurling\ voucher\ benefit\ \(for\ employees\)|hurling\ voucher\ benefit\ subsidy|hurling\ voucher\ benefit\ discount|hurling\ voucher\ benefit\ voucher|subsidized\ hurling\ voucher\ benefit|subsidized\ hurling\ voucher\ benefits|company\ hurling\ voucher\ benefit|company\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ –\ program|hurling\ voucher\ benefit\ –\ included|hurling\ voucher\ benefit!!|hurling\ voucher\ benefits!!|hurling\ voucher\ benefit!\?|hurling\ voucher\ benefit\ for\ students|hurling\ voucher\ benefits\ for\ students|hurling\ voucher\ benefit\ for\ learners|hurling\ voucher\ benefits\ for\ learners|hurling\ voucher\ benefit\ for\ pupils|hurling\ voucher\ benefit\ for\ teachers|hurling\ voucher\ benefit\ for\ parents|hurling\ voucher\ benefit\ for\ graduates|hurling\ voucher\ benefit\ for\ alumni|hurling\ voucher\ benefit\ for\ a\ student|student\ hurling\ voucher\ benefit|student\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ credit|hurling\ voucher\ benefits\ credit|hurling\ voucher\ benefit\ credits|hurling\ voucher\ benefit\ worth\ \$250|hurling\ voucher\ benefits\ worth\ \$250|hurling\ voucher\ benefit\ worth\ \$50|hurling\ voucher\ benefit\ worth\ \$200|hurling\ voucher\ benefit\ worth\ \$75|hurling\ voucher\ benefit\ worth\ \$150|hurling\ voucher\ benefit\ of\ \$500|hurling\ voucher\ benefits\ of\ \$500|hurling\ voucher\ benefit\ up\ to\ \$250|hurling\ voucher\ benefits\ up\ to\ \$250|hurling\ voucher\ benefit\ allowance|hurling\ voucher\ benefits\ allowance|hurling\ voucher\ benefit\ cashback|hurling\ voucher\ benefit\ rebate|hurling\ voucher\ benefit\ refund|hurling\ voucher\ benefit\-programs|hurling\ voucher\ benefits\-programs|hurling\ voucher\ benefit\-plans|hurling\ voucher\ benefit\-packages|hurling\ voucher\ benefit–program|hurling\ voucher\ benefit–programs|hurling\ voucher\ benefit–plan|hurling\ voucher\ benefit–plans|hurling\ voucher\ benefit–package|hurling\ voucher\ benefit–packages|hurling\ voucher\ benefits–program|hurling\ voucher\ benefits–programs|hurling\ voucher\ benefit—program|hurling\ voucher\ benefit—programs|hurling\ voucher\ benefit—plan|hurling\ voucher\ benefit—package|hurling\ voucher\ benefit\ \(staff\)|hurling\ voucher\ benefits\ \(staff\)|hurling\ voucher\ benefit\ \(employees\)|hurling\ voucher\ benefit\ \(team\)|hurling\ voucher\ benefit\ \(all\ staff\)|hurling\ voucher\ benefit\ \(everyone\)|hurling\ voucher\ benefit\ \(for\ staff\)|no\ hurling\ voucher\ benefit|no\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ policy|hurling\ voucher\ benefits\ policy|hurling\ voucher\ benefit\ policies|hurling\ voucher\ benefits–plan|hurling\ voucher\ benefits–plans|hurling\ voucher\ benefits–package|hurling\ voucher\ benefits–packages|hurling\ voucher\ benefits—program|hurling\ voucher\ benefits—programs|hurling\ voucher\ benefits—plan|hurling\ voucher\ benefits—plans|hurling\ voucher\ benefits—package|hurling\ voucher\ benefits—packages|hurling\ voucher\ benefit—plans|hurling\ voucher\ benefit—packages|hurling\ voucher\ benefit\-perk|hurling\ voucher\ benefit\-perks|hurling\ voucher\ benefits\-perk|hurling\ voucher\ benefit\-scheme|hurling\ voucher\ benefit\-schemes|hurling\ voucher\ benefit\-option|hurling\ voucher\ benefit\-options|hurling\ voucher\ benefit\-policy|hurling\ voucher\ benefit\-policies|hurling\ voucher\ benefit\-entitlement|hurling\ voucher\ benefit\-reimbursement|hurling\ voucher\ benefit\-stipend|hurling\ voucher\ benefit\-allowance|a\ hurling\ voucher\ benefit\ plan|a\ hurling\ voucher\ benefit\ plans|a\ hurling\ voucher\ benefit\ package|a\ hurling\ voucher\ benefit\ packages|a\ hurling\ voucher\ benefits\ plan|a\ hurling\ voucher\ benefits\ package|a\ hurling\ voucher\ benefit\ perk|a\ hurling\ voucher\ benefit\ scheme|a\ hurling\ voucher\ benefit\ policy|the\ hurling\ voucher\ benefit\ plan|the\ hurling\ voucher\ benefit\ package|the\ hurling\ voucher\ benefits\ plan|the\ hurling\ voucher\ benefits\ package|the\ hurling\ voucher\ benefit\ perk|the\ hurling\ voucher\ benefit\ scheme|hurling\ voucher\ benefit\ today|hurling\ voucher\ benefits\ today|hurling\ voucher\ benefit\ now|hurling\ voucher\ benefits\ now|hurling\ voucher\ benefit\ plan\ today|hurling\ voucher\ benefit\ program\ today|hurling\ voucher\ benefit\ of\ \$400|hurling\ voucher\ benefits\ of\ \$400|hurling\ voucher\ benefit\ worth\ \$400|hurling\ voucher\ benefits\ worth\ \$400|hurling\ voucher\ benefit\ up\ to\ \$400|hurling\ voucher\ benefits\ up\ to\ \$400|hurling\ voucher\ benefit\ of\ \$600|hurling\ voucher\ benefits\ of\ \$600|hurling\ voucher\ benefit\ worth\ \$600|hurling\ voucher\ benefits\ worth\ \$600|hurling\ voucher\ benefit\ up\ to\ \$600|hurling\ voucher\ benefits\ up\ to\ \$600|hurling\ voucher\ benefit\ of\ \$800|hurling\ voucher\ benefits\ of\ \$800|hurling\ voucher\ benefit\ worth\ \$800|hurling\ voucher\ benefits\ worth\ \$800|hurling\ voucher\ benefit\ up\ to\ \$800|hurling\ voucher\ benefits\ up\ to\ \$800|hurling\ voucher\ benefit\ for\ dads|hurling\ voucher\ benefits\ for\ dads|hurling\ voucher\ benefit\ for\ fathers|hurling\ voucher\ benefits\ for\ fathers|hurling\ voucher\ benefits\ for\ parents|hurling\ voucher\ benefit\ for\ crew|hurling\ voucher\ benefits\ for\ crew|hurling\ voucher\ benefit\ for\ aides|hurling\ voucher\ benefits\ for\ aides|hurling\ voucher\ benefit\ for\ temps|hurling\ voucher\ benefits\ for\ temps|hurling\ voucher\ benefit\ for\ helpers|hurling\ voucher\ benefits\ for\ helpers|hurling\ voucher\ benefit\ for\ apprentices|hurling\ voucher\ benefits\ for\ apprentices|hurling\ voucher\ benefit\ for\ applicants|hurling\ voucher\ benefits\ for\ applicants|hurling\ voucher\ benefit\ for\ candidates|hurling\ voucher\ benefits\ for\ candidates|hurling\ voucher\ benefit\ for\ executives|hurling\ voucher\ benefits\ for\ executives|hurling\ voucher\ benefit\ bonus|hurling\ voucher\ benefits\ bonus|hurling\ voucher\ benefit\ grant|hurling\ voucher\ benefits\ grant|hurling\ voucher\ benefit\ points|hurling\ voucher\ benefits\ points|hurling\ voucher\ benefit\ reward|hurling\ voucher\ benefits\ reward|hurling\ voucher\ benefit\ coverage|hurling\ voucher\ benefits\ coverage|hurling\ voucher\ benefit\ fund|hurling\ voucher\ benefits\ fund|hurling\ voucher\ benefit\ support|hurling\ voucher\ benefits\ support|additional\ hurling\ voucher\ benefit|additional\ hurling\ voucher\ benefits|extra\ hurling\ voucher\ benefit|extra\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ \$400|hurling\ voucher\ benefits\ \$400|hurling\ voucher\ benefit\ \$600|hurling\ voucher\ benefits\ \$600|hurling\ voucher\ benefit\ \$800|hurling\ voucher\ benefits\ \$800|hurling\ voucher\ benefit\ \$900|hurling\ voucher\ benefits\ \$900|hurling\ voucher\ benefit\ of\ \$900|hurling\ voucher\ benefits\ of\ \$900|hurling\ voucher\ benefit\ worth\ \$900|hurling\ voucher\ benefits\ worth\ \$900|hurling\ voucher\ benefit\ up\ to\ \$900|hurling\ voucher\ benefits\ up\ to\ \$900|hurling\ voucher\ benefit\ for\ moms|hurling\ voucher\ benefits\ for\ moms|hurling\ voucher\ benefit\ for\ mothers|hurling\ voucher\ benefits\ for\ mothers|hurling\ voucher\ benefit\ for\ kids|hurling\ voucher\ benefits\ for\ kids|hurling\ voucher\ benefit\ for\ children|hurling\ voucher\ benefits\ for\ children|hurling\ voucher\ benefit\ for\ seniors|hurling\ voucher\ benefits\ for\ seniors|hurling\ voucher\ benefit\ for\ retirees|hurling\ voucher\ benefits\ for\ retirees|hurling\ voucher\ benefit\ for\ veterans|hurling\ voucher\ benefits\ for\ veterans|hurling\ voucher\ benefit\ for\ spouses|hurling\ voucher\ benefits\ for\ spouses|hurling\ voucher\ benefit\ for\ partners|hurling\ voucher\ benefits\ for\ partners|hurling\ voucher\ benefit\ for\ families|hurling\ voucher\ benefits\ for\ families|hurling\ voucher\ benefit\ for\ dependents|hurling\ voucher\ benefits\ for\ dependents|hurling\ voucher\ benefit\ card|hurling\ voucher\ benefits\ card|hurling\ voucher\ benefit\ pass|hurling\ voucher\ benefits\ pass|hurling\ voucher\ benefit\ access|hurling\ voucher\ benefits\ access|hurling\ voucher\ benefit\ entry|hurling\ voucher\ benefits\ entry|hurling\ voucher\ benefit\ \$1000|hurling\ voucher\ benefits\ \$1000|hurling\ voucher\ benefit\ worth\ \$1000|hurling\ voucher\ benefits\ worth\ \$1000|hurling\ voucher\ benefit\ up\ to\ \$1000|hurling\ voucher\ benefits\ up\ to\ \$1000|hurling\ voucher\ benefit\ \$125|hurling\ voucher\ benefits\ \$125|hurling\ voucher\ benefit\ \$175|hurling\ voucher\ benefits\ \$175|hurling\ voucher\ benefit\ for\ grandparents|hurling\ voucher\ benefits\ for\ grandparents|hurling\ voucher\ benefit\ for\ toddlers|hurling\ voucher\ benefits\ for\ toddlers|hurling\ voucher\ benefit\ for\ infants|hurling\ voucher\ benefits\ for\ infants|hurling\ voucher\ benefit\ for\ babies|hurling\ voucher\ benefits\ for\ babies|hurling\ voucher\ benefit\ for\ teens|hurling\ voucher\ benefits\ for\ teens|hurling\ voucher\ benefit\ for\ teenagers|hurling\ voucher\ benefits\ for\ teenagers|hurling\ voucher\ benefit\ for\ adults|hurling\ voucher\ benefits\ for\ adults|hurling\ voucher\ benefit\ for\ women|hurling\ voucher\ benefits\ for\ women|hurling\ voucher\ benefit\ for\ men|hurling\ voucher\ benefits\ for\ men|hurling\ voucher\ benefit\ for\ girls|hurling\ voucher\ benefits\ for\ girls|hurling\ voucher\ benefit\ for\ boys|hurling\ voucher\ benefits\ for\ boys|hurling\ voucher\ benefit\ ticket|hurling\ voucher\ benefits\ ticket|hurling\ voucher\ benefits\ voucher|hurling\ voucher\ benefit\ membership|hurling\ voucher\ benefits\ membership|hurling\ voucher\ benefit\ subscription|hurling\ voucher\ benefits\ subscription|hurling\ voucher\ benefit\ \$1500|hurling\ voucher\ benefits\ \$1500|hurling\ voucher\ benefit\ worth\ \$1500|hurling\ voucher\ benefits\ worth\ \$1500|hurling\ voucher\ benefit\ up\ to\ \$1500|hurling\ voucher\ benefits\ up\ to\ \$1500|hurling\ voucher\ benefit\ \$225|hurling\ voucher\ benefits\ \$225|hurling\ voucher\ benefit\ \$275|hurling\ voucher\ benefits\ \$275|hurling\ voucher\ benefit\ is\ included|hurling\ voucher\ benefits\ are\ included|hurling\ voucher\ benefit\ is\ provided|hurling\ voucher\ benefits\ are\ provided|hurling\ voucher\ benefit\ \-\ included|hurling\ voucher\ benefits\ \-\ included|hurling\ voucher\ benefit\ \-\ provided|hurling\ voucher\ benefits\ \-\ provided|a\ monthly\ hurling\ voucher\ benefit|a\ monthly\ hurling\ voucher\ benefits|the\ monthly\ hurling\ voucher\ benefit|hurling\ voucher\ benefit\ per\ month|hurling\ voucher\ benefits\ per\ month|hurling\ voucher\ benefit\ per\ year|hurling\ voucher\ benefits\ per\ year|hurling\ voucher\ benefit\ \(worth\ \$100\)|hurling\ voucher\ benefits\ \(worth\ \$100\)|hurling\ voucher\ benefit\ \&\ more|hurling\ voucher\ benefits\ \&\ more|hurling\ voucher\ benefit\ from\ day\ one|hurling\ voucher\ benefits\ from\ day\ one|hurling\ voucher\ benefit\ for\ every\ employee|hurling\ voucher\ benefits\ for\ every\ employee|hurling\ voucher\ benefit\ for\ each\ employee|hurling\ voucher\ benefits\ for\ each\ employee|hurling\ voucher\ benefit\ for\ every\ worker|hurling\ voucher\ benefits\ for\ every\ worker|hurling\ voucher\ benefit\ for\ each\ worker|hurling\ voucher\ benefits\ for\ each\ worker|hurling\ voucher\ benefit\ for\ employee|hurling\ voucher\ benefits\ for\ employee|hurling\ voucher\ benefit\ for\ worker|hurling\ voucher\ benefits\ for\ worker|hurling\ voucher\ benefit\ for\ all\ the\ staff|hurling\ voucher\ benefits\ for\ all\ the\ staff|hurling\ voucher\ benefit\ for\ all\ the\ employees|hurling\ voucher\ benefits\ for\ all\ the\ employees|hurling\ voucher\ benefit\ perks|hurling\ voucher\ benefits\ perks|hurling\ voucher\ benefit\ weekly|hurling\ voucher\ benefits\ weekly|hurling\ voucher\ benefit\ \$700|hurling\ voucher\ benefits\ \$700|hurling\ voucher\ benefit\ \$500|hurling\ voucher\ benefits\ \$500|hurling\ voucher\ benefit\ worth\ \$950|hurling\ voucher\ benefits\ worth\ \$950|hurling\ voucher\ benefit\ worth\ \$700|hurling\ voucher\ benefits\ worth\ \$700|hurling\ voucher\ benefit\ up\ to\ \$700|hurling\ voucher\ benefits\ up\ to\ \$700|hurling\ voucher\ benefit\ for\ sons|hurling\ voucher\ benefits\ for\ sons|hurling\ voucher\ benefit\ for\ daughters|hurling\ voucher\ benefits\ for\ daughters|hurling\ voucher\ benefit\ for\ siblings|hurling\ voucher\ benefits\ for\ siblings|hurling\ voucher\ benefit\ for\ brothers|hurling\ voucher\ benefits\ for\ brothers|hurling\ voucher\ benefit\ for\ sisters|hurling\ voucher\ benefits\ for\ sisters|hurling\ voucher\ benefit\ for\ husbands|hurling\ voucher\ benefits\ for\ husbands|hurling\ voucher\ benefit\ for\ wives|hurling\ voucher\ benefits\ for\ wives|hurling\ voucher\ benefit\ for\ grandchildren|hurling\ voucher\ benefits\ for\ grandchildren|hurling\ voucher\ benefit\ for\ nieces|hurling\ voucher\ benefits\ for\ nieces|hurling\ voucher\ benefit\ for\ nephews|hurling\ voucher\ benefits\ for\ nephews|hurling\ voucher\ benefit\ for\ uncles|hurling\ voucher\ benefits\ for\ uncles|hurling\ voucher\ benefit\ for\ aunts|hurling\ voucher\ benefits\ for\ aunts|hurling\ voucher\ benefit\ for\ cousins|hurling\ voucher\ benefits\ for\ cousins|hurling\ voucher\ benefit\ wallet|hurling\ voucher\ benefits\ wallet|hurling\ voucher\ benefit\ gift|hurling\ voucher\ benefits\ gift|hurling\ voucher\ benefit\ coupon|hurling\ voucher\ benefits\ coupon|hurling\ voucher\ benefit\ deal|hurling\ voucher\ benefits\ deal|hurling\ voucher\ benefit\ credit\ card|hurling\ voucher\ benefits\ credit\ card|hurling\ voucher\ benefit\ gift\ card|hurling\ voucher\ benefits\ gift\ card|hurling\ voucher\ benefit\ \$2000|hurling\ voucher\ benefits\ \$2000|hurling\ voucher\ benefit\ worth\ \$2000|hurling\ voucher\ benefits\ worth\ \$2000|hurling\ voucher\ benefit\ up\ to\ \$2000|hurling\ voucher\ benefits\ up\ to\ \$2000|hurling\ voucher\ benefit\ \$325|hurling\ voucher\ benefits\ \$325|hurling\ voucher\ benefit\ \$375|hurling\ voucher\ benefits\ \$375|hurling\ voucher\ benefit…|hurling\ voucher\ benefits…|hurling\ voucher\ benefit\ …|hurling\ voucher\ benefits\ …|hurling\ voucher\ benefit\-|hurling\ voucher\ benefits\-|hurling\ voucher\ benefit\ \-|hurling\ voucher\ benefits\ \-|hurling\ voucher\ benefit–|hurling\ voucher\ benefits–|hurling\ voucher\ benefit—|hurling\ voucher\ benefits—|hurling\ voucher\ benefit\ wallet\ for\ employees|hurling\ voucher\ benefits\ wallet\ for\ employees|hurling\ voucher\ benefit\ wallet\ for\ staff|hurling\ voucher\ benefits\ wallet\ for\ staff|hurling\ voucher\ benefit\ for\ in\-laws|hurling\ voucher\ benefits\ for\ in\-laws|hurling\ voucher\ benefit\ for\ stepchildren|hurling\ voucher\ benefits\ for\ stepchildren|hurling\ voucher\ benefit\ for\ stepkids|hurling\ voucher\ benefits\ for\ stepkids|hurling\ voucher\ benefit\ for\ foster\ children|hurling\ voucher\ benefits\ for\ foster\ children|hurling\ voucher\ benefit\ for\ adopted\ children|hurling\ voucher\ benefits\ for\ adopted\ children|hurling\ voucher\ benefit\ for\ godchildren|hurling\ voucher\ benefits\ for\ godchildren|hurling\ voucher\ benefit\ for\ grandsons|hurling\ voucher\ benefits\ for\ grandsons|hurling\ voucher\ benefit\ for\ granddaughters|hurling\ voucher\ benefits\ for\ granddaughters|hurling\ voucher\ benefit\ for\ great\-grandchildren|hurling\ voucher\ benefits\ for\ great\-grandchildren|hurling\ voucher\ benefit\ for\ parents\-in\-law|hurling\ voucher\ benefits\ for\ parents\-in\-law|hurling\ voucher\ benefit\ for\ mothers\-in\-law|hurling\ voucher\ benefits\ for\ mothers\-in\-law|hurling\ voucher\ benefit\ for\ fathers\-in\-law|hurling\ voucher\ benefits\ for\ fathers\-in\-law|hurling\ voucher\ benefit\ for\ sisters\-in\-law|hurling\ voucher\ benefits\ for\ sisters\-in\-law|hurling\ voucher\ benefit\ for\ brothers\-in\-law|hurling\ voucher\ benefits\ for\ brothers\-in\-law|hurling\ voucher\ benefit\ check|hurling\ voucher\ benefits\ check|hurling\ voucher\ benefit\ payout|hurling\ voucher\ benefits\ payout|hurling\ voucher\ benefit\ app|hurling\ voucher\ benefits\ app|hurling\ voucher\ benefit\ portal|hurling\ voucher\ benefits\ portal|hurling\ voucher\ benefit\ account|hurling\ voucher\ benefits\ account|hurling\ voucher\ benefit\ balance|hurling\ voucher\ benefits\ balance|hurling\ voucher\ benefit\ \$2500|hurling\ voucher\ benefits\ \$2500|hurling\ voucher\ benefit\ worth\ \$2500|hurling\ voucher\ benefits\ worth\ \$2500|hurling\ voucher\ benefit\ up\ to\ \$2500|hurling\ voucher\ benefits\ up\ to\ \$2500|hurling\ voucher\ benefit\ \$100|hurling\ voucher\ benefits\ \$100|hurling\ voucher\ benefit\ \$425|hurling\ voucher\ benefits\ \$425|hurling\ voucher\ benefit\ \$475|hurling\ voucher\ benefits\ \$475|hurling\ voucher\ benefit\ each\ month|hurling\ voucher\ benefits\ each\ month|hurling\ voucher\ benefit\ every\ month|hurling\ voucher\ benefits\ every\ month|hurling\ voucher\ benefit\ each\ year|hurling\ voucher\ benefits\ each\ year|hurling\ voucher\ benefit\ every\ year|hurling\ voucher\ benefits\ every\ year|hurling\ voucher\ benefit\ each\ week|hurling\ voucher\ benefits\ each\ week|hurling\ voucher\ benefit\ every\ week|hurling\ voucher\ benefits\ every\ week|hurling\ voucher\ benefit\ each\ day|hurling\ voucher\ benefits\ each\ day|hurling\ voucher\ benefit\ every\ day|hurling\ voucher\ benefits\ every\ day|hurling\ voucher\ benefit\ per\ week|hurling\ voucher\ benefits\ per\ week|hurling\ voucher\ benefit\ per\ day|hurling\ voucher\ benefits\ per\ day|hurling\ voucher\ benefit;|hurling\ voucher\ benefits;|hurling\ voucher\ benefit,|hurling\ voucher\ benefits,|hurling\ voucher\ benefit\ check\ for\ employees|hurling\ voucher\ benefits\ check\ for\ employees|hurling\ voucher\ benefit\ account\ for\ staff|hurling\ voucher\ benefits\ account\ for\ staff|free\ hurling\ voucher\ benefits\ for\ all\ staff|free\ hurling\ voucher\ benefit\ for\ all\ employees|free\ hurling\ voucher\ benefits\ for\ all\ employees|free\ hurling\ voucher\ benefits\ for\ team|free\ hurling\ voucher\ benefit\ for\ volunteers|free\ hurling\ voucher\ benefits\ for\ volunteers|free\ hurling\ voucher\ benefit\ for\ workers|free\ hurling\ voucher\ benefits\ for\ workers|free\ hurling\ voucher\ benefit\ for\ everyone|free\ hurling\ voucher\ benefits\ for\ everyone|free\ hurling\ voucher\ benefit\ for\ team\ members|free\ hurling\ voucher\ benefits\ for\ team\ members|free\ hurling\ voucher\ benefit\ for\ colleagues|free\ hurling\ voucher\ benefits\ for\ colleagues|includes\ hurling\ voucher\ benefit\ for\ staff|includes\ hurling\ voucher\ benefits\ for\ staff|includes\ hurling\ voucher\ benefit\ for\ employees|includes\ hurling\ voucher\ benefits\ for\ employees|includes\ hurling\ voucher\ benefit\ for\ all\ staff|includes\ hurling\ voucher\ benefits\ for\ all\ staff|includes\ hurling\ voucher\ benefit\ for\ all\ employees|includes\ hurling\ voucher\ benefits\ for\ all\ employees|includes\ hurling\ voucher\ benefit\ for\ team|includes\ hurling\ voucher\ benefits\ for\ team|includes\ hurling\ voucher\ benefit\ for\ volunteers|includes\ hurling\ voucher\ benefits\ for\ volunteers|includes\ hurling\ voucher\ benefit\ for\ workers|includes\ hurling\ voucher\ benefits\ for\ workers|includes\ hurling\ voucher\ benefit\ for\ everyone|includes\ hurling\ voucher\ benefits\ for\ everyone|includes\ hurling\ voucher\ benefit\ for\ team\ members|includes\ hurling\ voucher\ benefits\ for\ team\ members|includes\ hurling\ voucher\ benefit\ for\ colleagues|includes\ hurling\ voucher\ benefits\ for\ colleagues|with\ hurling\ voucher\ benefit\ for\ staff|with\ hurling\ voucher\ benefits\ for\ staff|with\ hurling\ voucher\ benefit\ for\ employees|with\ hurling\ voucher\ benefits\ for\ employees|with\ hurling\ voucher\ benefit\ for\ all\ staff|with\ hurling\ voucher\ benefits\ for\ all\ staff|with\ hurling\ voucher\ benefit\ for\ all\ employees|with\ hurling\ voucher\ benefits\ for\ all\ employees|with\ hurling\ voucher\ benefit\ for\ team|with\ hurling\ voucher\ benefits\ for\ team|with\ hurling\ voucher\ benefit\ for\ volunteers|with\ hurling\ voucher\ benefits\ for\ volunteers|with\ hurling\ voucher\ benefit\ for\ workers|with\ hurling\ voucher\ benefits\ for\ workers|with\ hurling\ voucher\ benefit\ for\ everyone|with\ hurling\ voucher\ benefits\ for\ everyone|with\ hurling\ voucher\ benefit\ for\ team\ members|with\ hurling\ voucher\ benefits\ for\ team\ members|with\ hurling\ voucher\ benefit\ for\ colleagues|with\ hurling\ voucher\ benefits\ for\ colleagues|our\ hurling\ voucher\ benefits\ for\ employees|our\ hurling\ voucher\ benefit\ for\ all\ staff|our\ hurling\ voucher\ benefits\ for\ all\ staff|our\ hurling\ voucher\ benefit\ for\ all\ employees|our\ hurling\ voucher\ benefits\ for\ all\ employees|our\ hurling\ voucher\ benefits\ for\ team|our\ hurling\ voucher\ benefit\ for\ volunteers|our\ hurling\ voucher\ benefits\ for\ volunteers|our\ hurling\ voucher\ benefit\ for\ workers|our\ hurling\ voucher\ benefits\ for\ workers|our\ hurling\ voucher\ benefit\ for\ everyone|our\ hurling\ voucher\ benefits\ for\ everyone|our\ hurling\ voucher\ benefit\ for\ team\ members|our\ hurling\ voucher\ benefits\ for\ team\ members|our\ hurling\ voucher\ benefit\ for\ colleagues|our\ hurling\ voucher\ benefits\ for\ colleagues|your\ hurling\ voucher\ benefits\ for\ staff|your\ hurling\ voucher\ benefit\ for\ employees|your\ hurling\ voucher\ benefits\ for\ employees|your\ hurling\ voucher\ benefit\ for\ all\ staff|your\ hurling\ voucher\ benefits\ for\ all\ staff|your\ hurling\ voucher\ benefit\ for\ all\ employees|your\ hurling\ voucher\ benefits\ for\ all\ employees|your\ hurling\ voucher\ benefit\ for\ team|your\ hurling\ voucher\ benefits\ for\ team|your\ hurling\ voucher\ benefit\ for\ volunteers|your\ hurling\ voucher\ benefits\ for\ volunteers|your\ hurling\ voucher\ benefit\ for\ workers|your\ hurling\ voucher\ benefits\ for\ workers|your\ hurling\ voucher\ benefit\ for\ everyone|your\ hurling\ voucher\ benefits\ for\ everyone|your\ hurling\ voucher\ benefit\ for\ team\ members|your\ hurling\ voucher\ benefits\ for\ team\ members|your\ hurling\ voucher\ benefit\ for\ colleagues|your\ hurling\ voucher\ benefits\ for\ colleagues|hurling\ voucher\ benefit\ for\ widows|hurling\ voucher\ benefits\ for\ widows|hurling\ voucher\ benefit\ for\ widowers|hurling\ voucher\ benefits\ for\ widowers|hurling\ voucher\ benefit\ for\ orphans|hurling\ voucher\ benefits\ for\ orphans|hurling\ voucher\ benefit\ for\ foster\ parents|hurling\ voucher\ benefits\ for\ foster\ parents|hurling\ voucher\ benefit\ for\ single\ parents|hurling\ voucher\ benefits\ for\ single\ parents|hurling\ voucher\ benefit\ for\ new\ parents|hurling\ voucher\ benefits\ for\ new\ parents|hurling\ voucher\ benefit\ for\ expecting\ mothers|hurling\ voucher\ benefits\ for\ expecting\ mothers|hurling\ voucher\ benefit\ for\ pregnant\ women|hurling\ voucher\ benefits\ for\ pregnant\ women|hurling\ voucher\ benefit\ helpline|hurling\ voucher\ benefits\ helpline|hurling\ voucher\ benefit\ hotline|hurling\ voucher\ benefits\ hotline|hurling\ voucher\ benefit\ center|hurling\ voucher\ benefits\ center|hurling\ voucher\ benefit\ centre|hurling\ voucher\ benefits\ centre|hurling\ voucher\ benefit\ office|hurling\ voucher\ benefits\ office|hurling\ voucher\ benefit\ desk|hurling\ voucher\ benefits\ desk|hurling\ voucher\ benefit\ line|hurling\ voucher\ benefits\ line|hurling\ voucher\ benefit\ \$3000|hurling\ voucher\ benefits\ \$3000|hurling\ voucher\ benefit\ worth\ \$3000|hurling\ voucher\ benefits\ worth\ \$3000|hurling\ voucher\ benefit\ up\ to\ \$3000|hurling\ voucher\ benefits\ up\ to\ \$3000|hurling\ voucher\ benefit\ \$525|hurling\ voucher\ benefits\ \$525|hurling\ voucher\ benefit\ \$575|hurling\ voucher\ benefits\ \$575|hurling\ voucher\ benefit\ twice\ a\ month|hurling\ voucher\ benefits\ twice\ a\ month|hurling\ voucher\ benefit\ twice\ a\ year|hurling\ voucher\ benefits\ twice\ a\ year|hurling\ voucher\ benefit\ once\ a\ month|hurling\ voucher\ benefits\ once\ a\ month|hurling\ voucher\ benefit\ once\ a\ year|hurling\ voucher\ benefits\ once\ a\ year|hurling\ voucher\ benefit\.\.|hurling\ voucher\ benefits\.\.|free\ hurling\-voucher\ benefit|free\ hurling\-voucher\ benefits|includes\ hurling\-voucher\ benefit|includes\ hurling\-voucher\ benefits|with\ hurling\-voucher\ benefit|with\ hurling\-voucher\ benefits|our\ hurling\-voucher\ benefit|our\ hurling\-voucher\ benefits|your\ hurling\-voucher\ benefit|your\ hurling\-voucher\ benefits|a\ hurling\-voucher\ benefits|the\ hurling\-voucher\ benefit|monthly\ hurling\-voucher\ benefit|monthly\ hurling\-voucher\ benefits|annual\ hurling\-voucher\ benefit|annual\ hurling\-voucher\ benefits|generous\ hurling\-voucher\ benefit|generous\ hurling\-voucher\ benefits|paid\ hurling\-voucher\ benefit|paid\ hurling\-voucher\ benefits|hurling\-voucher\ benefits\ for\ employees|hurling\-voucher\ benefits\ for\ all\ staff|hurling\-voucher\ benefits\ for\ all\ employees|hurling\-voucher\ benefits\ for\ team|hurling\-voucher\ benefit\ for\ volunteers|hurling\-voucher\ benefits\ for\ volunteers|hurling\-voucher\ benefit\ for\ workers|hurling\-voucher\ benefits\ for\ workers|hurling\-voucher\ benefit\ for\ everyone|hurling\-voucher\ benefits\ for\ everyone|hurling\-voucher\ benefit\ for\ team\ members|hurling\-voucher\ benefits\ for\ team\ members|hurling\-voucher\ benefit\ for\ colleagues|hurling\-voucher\ benefits\ for\ colleagues|hurling\-voucher\ benefit\ for\ contractors|hurling\-voucher\ benefits\ for\ contractors|hurling\-voucher\ benefit\ for\ interns|hurling\-voucher\ benefits\ for\ interns|hurling\-voucher\ benefit\ package|hurling\-voucher\ benefits\ package|hurling\-voucher\ benefit\ scheme|hurling\-voucher\ benefits\ scheme|hurling\-voucher\ benefit\ policy|hurling\-voucher\ benefits\ policy|hurling\-voucher\ benefit\ perk|hurling\-voucher\ benefits\ perk|hurling\-voucher\ benefit\ options|hurling\-voucher\ benefits\ options|hurling\ voucher\ benefit\ \$3500|hurling\ voucher\ benefits\ \$3500|hurling\ voucher\ benefit\ worth\ \$3500|hurling\ voucher\ benefits\ worth\ \$3500|hurling\ voucher\ benefit\ up\ to\ \$3500|hurling\ voucher\ benefits\ up\ to\ \$3500|hurling\ voucher\ benefit\ \$625|hurling\ voucher\ benefits\ \$625|hurling\ voucher\ benefit\ \$675|hurling\ voucher\ benefits\ \$675|hurling\ voucher\ benefit\ for\ stepparents|hurling\ voucher\ benefits\ for\ stepparents|hurling\ voucher\ benefit\ for\ stepmothers|hurling\ voucher\ benefits\ for\ stepmothers|hurling\ voucher\ benefit\ for\ stepfathers|hurling\ voucher\ benefits\ for\ stepfathers|hurling\ voucher\ benefit\ for\ godparents|hurling\ voucher\ benefits\ for\ godparents|hurling\ voucher\ benefit\ for\ godmothers|hurling\ voucher\ benefits\ for\ godmothers|hurling\ voucher\ benefit\ for\ godfathers|hurling\ voucher\ benefits\ for\ godfathers|hurling\ voucher\ benefit\ for\ boyfriends|hurling\ voucher\ benefits\ for\ boyfriends|hurling\ voucher\ benefit\ for\ girlfriends|hurling\ voucher\ benefits\ for\ girlfriends|hurling\ voucher\ benefit\ marketplace|hurling\ voucher\ benefits\ marketplace|hurling\ voucher\ benefit\ store|hurling\ voucher\ benefits\ store|hurling\ voucher\ benefit\ shop|hurling\ voucher\ benefits\ shop|hurling\ voucher\ benefit\ catalog|hurling\ voucher\ benefits\ catalog|hurling\ voucher\ benefit\ catalogue|hurling\ voucher\ benefits\ catalogue|hurling\ voucher\ benefit\ directory|hurling\ voucher\ benefits\ directory|hurling\ voucher\ benefit\ guide|hurling\ voucher\ benefits\ guide|hurling\ voucher\ benefit\ handbook|hurling\ voucher\ benefits\ handbook|hurling\ voucher\ benefit\ every\ other\ month|hurling\ voucher\ benefits\ every\ other\ month|hurling\ voucher\ benefit\ every\ other\ year|hurling\ voucher\ benefits\ every\ other\ year|hurling\ voucher\ benefit\ every\ other\ week|hurling\ voucher\ benefits\ every\ other\ week|hurling\ voucher\ benefit\ twice\ weekly|hurling\ voucher\ benefits\ twice\ weekly|hurling\ voucher\ benefit\ twice\ monthly|hurling\ voucher\ benefits\ twice\ monthly|hurling\ voucher\ benefit\ twice\ yearly|hurling\ voucher\ benefits\ twice\ yearly|hurling\ voucher\ benefit\ once\ weekly|hurling\ voucher\ benefits\ once\ weekly|hurling\ voucher\ benefits\.\.\.|"hurling\ voucher\ benefit"|"hurling\ voucher\ benefits"|'hurling\ voucher\ benefit'|'hurling\ voucher\ benefits'|“hurling\ voucher\ benefit”|“hurling\ voucher\ benefits”|‘hurling\ voucher\ benefit’|‘hurling\ voucher\ benefits’|\[hurling\ voucher\ benefit\]|\[hurling\ voucher\ benefits\]|\{hurling\ voucher\ benefit\}|\{hurling\ voucher\ benefits\}|«hurling\ voucher\ benefit»|«hurling\ voucher\ benefits»|\(hurling\ voucher\ benefit|\(hurling\ voucher\ benefits|\[hurling\ voucher\ benefit|\[hurling\ voucher\ benefits|hurling​\ voucher\ benefit|hurling​\ voucher\ benefits|hurling\ voucher\ bene​fit|hurling\ voucher\ bene​fits|hurling‌\ voucher\ benefit|hurling‌\ voucher\ benefits|hurling\ voucher\ bene‌fit|hurling\ voucher\ bene‌fits|hurling‍\ voucher\ benefit|hurling‍\ voucher\ benefits|hurling\ voucher\ bene‍fit|hurling\ voucher\ bene‍fits|hurling­\ voucher\ benefit|hurling­\ voucher\ benefits|hurling\ voucher\ bene­fit|hurling\ voucher\ bene­fits|hurling⁠\ voucher\ benefit|hurling⁠\ voucher\ benefits|hurling\ voucher\ bene⁠fit|hurling\ voucher\ bene⁠fits|hurling﻿\ voucher\ benefit|hurling﻿\ voucher\ benefits|hurling\ voucher\ bene﻿fit|hurling\ voucher\ bene﻿fits|hurling\ voucher\ benefit\ \&\ perks|hurling\ voucher\ benefits\ \&\ perks|hurling\ voucher\ benefit\ \+\ perks|hurling\ voucher\ benefits\ \+\ perks|hurling\ voucher\ benefit\ \&\ benefits|hurling\ voucher\ benefits\ \&\ benefits|hurling\ voucher\ benefit\ \+\ benefits|hurling\ voucher\ benefits\ \+\ benefits|hurling\ voucher\ benefit\ \&\ extras|hurling\ voucher\ benefits\ \&\ extras|hurling\ voucher\ benefit\ \+\ extras|hurling\ voucher\ benefits\ \+\ extras|plus\ hurling\ voucher\ benefit|plus\ hurling\ voucher\ benefits|plus\ hurling\ voucher\ benefit\ program|plus\ hurling\ voucher\ benefits\ program|also\ hurling\ voucher\ benefit|also\ hurling\ voucher\ benefits|also\ hurling\ voucher\ benefit\ program|also\ hurling\ voucher\ benefits\ program|our\ hurling\ voucher\ benefit\ scheme|our\ hurling\ voucher\ benefits\ scheme|our\ hurling\ voucher\ benefit\ perk|our\ hurling\ voucher\ benefits\ perk|your\ hurling\ voucher\ benefits\ program|your\ hurling\ voucher\ benefits\ plan|your\ hurling\ voucher\ benefit\ package|your\ hurling\ voucher\ benefits\ package|your\ hurling\ voucher\ benefit\ scheme|your\ hurling\ voucher\ benefits\ scheme|your\ hurling\ voucher\ benefit\ perk|your\ hurling\ voucher\ benefits\ perk|the\ hurling\ voucher\ benefits\ program|the\ hurling\ voucher\ benefits\ scheme|the\ hurling\ voucher\ benefits\ perk|a\ hurling\ voucher\ benefits\ scheme|a\ hurling\ voucher\ benefits\ perk|free\ hurling\ voucher\ benefit\ package|free\ hurling\ voucher\ benefits\ package|free\ hurling\ voucher\ benefit\ scheme|free\ hurling\ voucher\ benefits\ scheme|free\ hurling\ voucher\ benefit\ perk|free\ hurling\ voucher\ benefits\ perk|staff\ hurling\ voucher\ benefits\ program|staff\ hurling\ voucher\ benefit\ plan|staff\ hurling\ voucher\ benefits\ plan|staff\ hurling\ voucher\ benefit\ package|staff\ hurling\ voucher\ benefits\ package|staff\ hurling\ voucher\ benefit\ scheme|staff\ hurling\ voucher\ benefits\ scheme|staff\ hurling\ voucher\ benefit\ perk|staff\ hurling\ voucher\ benefits\ perk|employee\ hurling\ voucher\ benefits\ plan|employee\ hurling\ voucher\ benefit\ package|employee\ hurling\ voucher\ benefits\ package|employee\ hurling\ voucher\ benefit\ scheme|employee\ hurling\ voucher\ benefits\ scheme|employee\ hurling\ voucher\ benefit\ perk|employee\ hurling\ voucher\ benefits\ perk|monthly\ hurling\ voucher\ benefit\ scheme|monthly\ hurling\ voucher\ benefits\ scheme|monthly\ hurling\ voucher\ benefit\ perk|monthly\ hurling\ voucher\ benefits\ perk|annual\ hurling\ voucher\ benefits\ program|annual\ hurling\ voucher\ benefits\ plan|annual\ hurling\ voucher\ benefits\ package|annual\ hurling\ voucher\ benefit\ scheme|annual\ hurling\ voucher\ benefits\ scheme|annual\ hurling\ voucher\ benefit\ perk|annual\ hurling\ voucher\ benefits\ perk|generous\ hurling\ voucher\ benefits\ plan|generous\ hurling\ voucher\ benefits\ package|generous\ hurling\ voucher\ benefit\ scheme|generous\ hurling\ voucher\ benefits\ scheme|generous\ hurling\ voucher\ benefit\ perk|generous\ hurling\ voucher\ benefits\ perk|paid\ hurling\ voucher\ benefit\ program|paid\ hurling\ voucher\ benefits\ program|paid\ hurling\ voucher\ benefit\ plan|paid\ hurling\ voucher\ benefits\ plan|paid\ hurling\ voucher\ benefit\ package|paid\ hurling\ voucher\ benefits\ package|paid\ hurling\ voucher\ benefit\ scheme|paid\ hurling\ voucher\ benefits\ scheme|paid\ hurling\ voucher\ benefit\ perk|paid\ hurling\ voucher\ benefits\ perk|includes\ hurling\ voucher\ benefits\ program|includes\ hurling\ voucher\ benefit\ plan|includes\ hurling\ voucher\ benefits\ plan|includes\ hurling\ voucher\ benefit\ package|includes\ hurling\ voucher\ benefits\ package|includes\ hurling\ voucher\ benefit\ scheme|includes\ hurling\ voucher\ benefits\ scheme|includes\ hurling\ voucher\ benefit\ perk|includes\ hurling\ voucher\ benefits\ perk|with\ hurling\ voucher\ benefit\ program|with\ hurling\ voucher\ benefits\ program|with\ hurling\ voucher\ benefit\ plan|with\ hurling\ voucher\ benefits\ plan|with\ hurling\ voucher\ benefit\ package|with\ hurling\ voucher\ benefits\ package|with\ hurling\ voucher\ benefit\ scheme|with\ hurling\ voucher\ benefits\ scheme|with\ hurling\ voucher\ benefit\ perk|with\ hurling\ voucher\ benefits\ perk|hurling\ voucher\ benefit\ for\ fiances|hurling\ voucher\ benefits\ for\ fiances|hurling\ voucher\ benefit\ for\ fiancees|hurling\ voucher\ benefits\ for\ fiancees|hurling\ voucher\ benefit\ for\ roommates|hurling\ voucher\ benefits\ for\ roommates|hurling\ voucher\ benefit\ for\ housemates|hurling\ voucher\ benefits\ for\ housemates|hurling\ voucher\ benefit\ for\ neighbors|hurling\ voucher\ benefits\ for\ neighbors|hurling\ voucher\ benefit\ for\ neighbours|hurling\ voucher\ benefits\ for\ neighbours|hurling\ voucher\ benefit\ for\ guests|hurling\ voucher\ benefits\ for\ guests|hurling\ voucher\ benefit\ for\ visitors|hurling\ voucher\ benefits\ for\ visitors|hurling\ voucher\ benefit\ lounge|hurling\ voucher\ benefits\ lounge|hurling\ voucher\ benefit\ room|hurling\ voucher\ benefits\ room|hurling\ voucher\ benefit\ space|hurling\ voucher\ benefits\ space|hurling\ voucher\ benefit\ area|hurling\ voucher\ benefits\ area|hurling\ voucher\ benefit\ zone|hurling\ voucher\ benefits\ zone|hurling\ voucher\ benefit\ corner|hurling\ voucher\ benefits\ corner|hurling\ voucher\ benefit\ hub|hurling\ voucher\ benefits\ hub|hurling\ voucher\ benefit\ club|hurling\ voucher\ benefits\ club|hurling\ voucher\ benefit\ \$4000|hurling\ voucher\ benefits\ \$4000|hurling\ voucher\ benefit\ worth\ \$4000|hurling\ voucher\ benefits\ worth\ \$4000|hurling\ voucher\ benefit\ up\ to\ \$4000|hurling\ voucher\ benefits\ up\ to\ \$4000|hurling\ voucher\ benefit\ \$725|hurling\ voucher\ benefits\ \$725|hurling\ voucher\ benefit\ \$775|hurling\ voucher\ benefits\ \$775|hurling\ voucher\ benefit\ every\ fortnight|hurling\ voucher\ benefits\ every\ fortnight|hurling\ voucher\ benefit\ fortnightly|hurling\ voucher\ benefits\ fortnightly|hurling\ voucher\ benefit\ biweekly|hurling\ voucher\ benefits\ biweekly|hurling\ voucher\ benefit\ every\ two\ weeks|hurling\ voucher\ benefits\ every\ two\ weeks|hurling\ voucher\ benefit\ every\ two\ months|hurling\ voucher\ benefits\ every\ two\ months|hurling\ voucher\ benefit\~|hurling\ voucher\ benefits\~|hurling\ voucher\ benefit\*|hurling\ voucher\ benefits\*|hurling\ voucher\ benefit\ for\ landlords|hurling\ voucher\ benefits\ for\ landlords|hurling\ voucher\ benefit\ for\ landladies|hurling\ voucher\ benefits\ for\ landladies|hurling\ voucher\ benefit\ for\ tenants|hurling\ voucher\ benefits\ for\ tenants|hurling\ voucher\ benefit\ for\ renters|hurling\ voucher\ benefits\ for\ renters|hurling\ voucher\ benefit\ for\ homeowners|hurling\ voucher\ benefits\ for\ homeowners|hurling\ voucher\ benefit\ for\ residents|hurling\ voucher\ benefits\ for\ residents|hurling\ voucher\ benefit\ for\ occupants|hurling\ voucher\ benefits\ for\ occupants|hurling\ voucher\ benefit\ for\ dwellers|hurling\ voucher\ benefits\ for\ dwellers|hurling\ voucher\ benefit\ for\ lodgers|hurling\ voucher\ benefits\ for\ lodgers|hurling\ voucher\ benefit\ for\ boarders|hurling\ voucher\ benefits\ for\ boarders|hurling\ voucher\ benefit\ arena|hurling\ voucher\ benefits\ arena|hurling\ voucher\ benefit\ stadium|hurling\ voucher\ benefits\ stadium|hurling\ voucher\ benefit\ venue|hurling\ voucher\ benefits\ venue|hurling\ voucher\ benefit\ campus|hurling\ voucher\ benefits\ campus|hurling\ voucher\ benefit\ facility|hurling\ voucher\ benefits\ facility|hurling\ voucher\ benefit\ complex|hurling\ voucher\ benefits\ complex|hurling\ voucher\ benefit\ pavilion|hurling\ voucher\ benefits\ pavilion|hurling\ voucher\ benefit\ terrace|hurling\ voucher\ benefits\ terrace|hurling\ voucher\ benefit\ balcony|hurling\ voucher\ benefits\ balcony|hurling\ voucher\ benefit\ deck|hurling\ voucher\ benefits\ deck|hurling\ voucher\ benefit\ patio|hurling\ voucher\ benefits\ patio|hurling\ voucher\ benefit\ \$4500|hurling\ voucher\ benefits\ \$4500|hurling\ voucher\ benefit\ worth\ \$4500|hurling\ voucher\ benefits\ worth\ \$4500|hurling\ voucher\ benefit\ up\ to\ \$4500|hurling\ voucher\ benefits\ up\ to\ \$4500|hurling\ voucher\ benefit\ \$825|hurling\ voucher\ benefits\ \$825|hurling\ voucher\ benefit\ \$875|hurling\ voucher\ benefits\ \$875|hurling\ voucher\ benefit\ each\ quarter|hurling\ voucher\ benefits\ each\ quarter|hurling\ voucher\ benefit\ per\ quarter|hurling\ voucher\ benefits\ per\ quarter|hurling\ voucher\ benefit\ every\ semester|hurling\ voucher\ benefits\ every\ semester|hurling\ voucher\ benefit\ each\ semester|hurling\ voucher\ benefits\ each\ semester|hurling\ voucher\ benefit\ per\ semester|hurling\ voucher\ benefits\ per\ semester|hurling\ voucher\ benefit\ every\ trimester|hurling\ voucher\ benefits\ every\ trimester|hurling\ voucher\ benefit\^|hurling\ voucher\ benefits\^|hurling\ voucher\ benefit\#|hurling\ voucher\ benefits\#|hurling\ voucher\ benefit@|hurling\ voucher\ benefits@|•hurling\ voucher\ benefit|•hurling\ voucher\ benefits|\*\ hurling\ voucher\ benefit|\*\ hurling\ voucher\ benefits|>\ hurling\ voucher\ benefit|>\ hurling\ voucher\ benefits|—\ hurling\ voucher\ benefit|—\ hurling\ voucher\ benefits|–\ hurling\ voucher\ benefit|–\ hurling\ voucher\ benefits|enjoy\ hurling\ voucher\ benefit|enjoy\ hurling\ voucher\ benefits|enjoy\ hurling\ voucher\ benefit\ program|enjoy\ hurling\ voucher\ benefits\ program|get\ hurling\ voucher\ benefit|get\ hurling\ voucher\ benefits|get\ hurling\ voucher\ benefit\ program|get\ hurling\ voucher\ benefits\ program|receive\ hurling\ voucher\ benefit|receive\ hurling\ voucher\ benefits|receive\ hurling\ voucher\ benefit\ program|receive\ hurling\ voucher\ benefits\ program|offering\ hurling\ voucher\ benefit|offering\ hurling\ voucher\ benefits|offering\ hurling\ voucher\ benefit\ program|offering\ hurling\ voucher\ benefits\ program|providing\ hurling\ voucher\ benefit|providing\ hurling\ voucher\ benefits|providing\ hurling\ voucher\ benefit\ program|providing\ hurling\ voucher\ benefits\ program|featuring\ hurling\ voucher\ benefit|featuring\ hurling\ voucher\ benefits|featuring\ hurling\ voucher\ benefit\ program|featuring\ hurling\ voucher\ benefits\ program|hurling\ voucher\ benefit\ \&\ rewards|hurling\ voucher\ benefits\ \&\ rewards|hurling\ voucher\ benefit\ \+\ rewards|hurling\ voucher\ benefits\ \+\ rewards|hurling\ voucher\ benefit\ \&\ savings|hurling\ voucher\ benefits\ \&\ savings|hurling\ voucher\ benefit\ \+\ savings|hurling\ voucher\ benefits\ \+\ savings|hurling\ voucher\ benefit\ \&\ discounts|hurling\ voucher\ benefits\ \&\ discounts|hurling\ voucher\ benefit\ \+\ discounts|hurling\ voucher\ benefits\ \+\ discounts|‹hurling\ voucher\ benefit›|‹hurling\ voucher\ benefits›|„hurling\ voucher\ benefit“|„hurling\ voucher\ benefits“|〈hurling\ voucher\ benefit〉|〈hurling\ voucher\ benefits〉|​hurling\ voucher\ benefit|​hurling\ voucher\ benefits|hurling\ voucher\ benefit​|hurling\ voucher\ benefits​|⁠hurling\ voucher\ benefit|⁠hurling\ voucher\ benefits|hurling\ voucher\ benefit⁠|hurling\ voucher\ benefits⁠|﻿hurling\ voucher\ benefit|﻿hurling\ voucher\ benefits|hurling\ voucher\ benefit﻿|hurling\ voucher\ benefits﻿|great\ hurling\ voucher\ benefit|great\ hurling\ voucher\ benefits|great\ hurling\ voucher\ benefit\ program|discounted\ hurling\ voucher\ benefit|discounted\ hurling\ voucher\ benefits|discounted\ hurling\ voucher\ benefit\ program|employer\-paid\ hurling\ voucher\ benefit|employer\-paid\ hurling\ voucher\ benefits|employer\-paid\ hurling\ voucher\ benefit\ program|company\-paid\ hurling\ voucher\ benefit|company\-paid\ hurling\ voucher\ benefits|company\-paid\ hurling\ voucher\ benefit\ program|exclusive\ hurling\ voucher\ benefit|exclusive\ hurling\ voucher\ benefits|exclusive\ hurling\ voucher\ benefit\ program|premium\ hurling\ voucher\ benefit|premium\ hurling\ voucher\ benefits|premium\ hurling\ voucher\ benefit\ program|hurling\ voucher\ benefit\ after\ probation|hurling\ voucher\ benefits\ after\ probation|hurling\ voucher\ benefit\ for\ part\-time\ employees|hurling\ voucher\ benefits\ for\ part\-time\ employees|hurling\ voucher\ benefit\ for\ full\-time\ employees|hurling\ voucher\ benefits\ for\ full\-time\ employees|hurling\ voucher\ benefit\?\?|hurling\ voucher\ benefits\?\?|hurling\ voucher\ benefits!\?|hurling\ voucher\ benefit\ for\ customers|hurling\ voucher\ benefits\ for\ customers|hurling\ voucher\ benefit\ for\ clients|hurling\ voucher\ benefits\ for\ clients|hurling\ voucher\ benefits\ for\ members|hurling\ voucher\ benefit\ for\ subscribers|hurling\ voucher\ benefits\ for\ subscribers|hurling\ voucher\ benefit\ for\ patrons|hurling\ voucher\ benefits\ for\ patrons|hurling\ voucher\ benefit\ for\ shoppers|hurling\ voucher\ benefits\ for\ shoppers|hurling\ voucher\ benefit\ for\ buyers|hurling\ voucher\ benefits\ for\ buyers|hurling\ voucher\ benefit\ for\ users|hurling\ voucher\ benefits\ for\ users|hurling\ voucher\ benefit\ studio|hurling\ voucher\ benefits\ studio|hurling\ voucher\ benefit\ gymnasium|hurling\ voucher\ benefits\ gymnasium|hurling\ voucher\ benefit\ courtyard|hurling\ voucher\ benefits\ courtyard|hurling\ voucher\ benefit\ garden|hurling\ voucher\ benefits\ garden|hurling\ voucher\ benefit\ rooftop|hurling\ voucher\ benefits\ rooftop|hurling\ voucher\ benefit\ clubhouse|hurling\ voucher\ benefits\ clubhouse|hurling\ voucher\ benefit\ lodge|hurling\ voucher\ benefits\ lodge|hurling\ voucher\ benefit\ resort|hurling\ voucher\ benefits\ resort|hurling\ voucher\ benefit\ \$5000|hurling\ voucher\ benefits\ \$5000|hurling\ voucher\ benefit\ worth\ \$5000|hurling\ voucher\ benefits\ worth\ \$5000|hurling\ voucher\ benefit\ up\ to\ \$5000|hurling\ voucher\ benefits\ up\ to\ \$5000|hurling\ voucher\ benefit\ \$925|hurling\ voucher\ benefits\ \$925|hurling\ voucher\ benefit\ \$975|hurling\ voucher\ benefits\ \$975|hurling\ voucher\ benefit\ per\ annum|hurling\ voucher\ benefits\ per\ annum|hurling\ voucher\ benefit\ each\ trimester|hurling\ voucher\ benefits\ each\ trimester|hurling\ voucher\ benefit\ per\ trimester|hurling\ voucher\ benefits\ per\ trimester|hurling\ voucher\ benefit\ every\ academic\ year|hurling\ voucher\ benefits\ every\ academic\ year|hurling\ voucher\ benefit\ each\ academic\ year|hurling\ voucher\ benefits\ each\ academic\ year|claim\ hurling\ voucher\ benefit|claim\ hurling\ voucher\ benefits|redeem\ hurling\ voucher\ benefit|redeem\ hurling\ voucher\ benefits|unlock\ hurling\ voucher\ benefit|unlock\ hurling\ voucher\ benefits|access\ hurling\ voucher\ benefit|access\ hurling\ voucher\ benefits|explore\ hurling\ voucher\ benefit|explore\ hurling\ voucher\ benefits|discover\ hurling\ voucher\ benefit|discover\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ \&\ bonuses|hurling\ voucher\ benefits\ \&\ bonuses|hurling\ voucher\ benefit\ \+\ bonuses|hurling\ voucher\ benefits\ \+\ bonuses|hurling\ voucher\ benefit\ \&\ offers|hurling\ voucher\ benefits\ \&\ offers|hurling\ voucher\ benefit\ \+\ offers|hurling\ voucher\ benefits\ \+\ offers|hurling\ voucher\ benefit\ \&\ deals|hurling\ voucher\ benefits\ \&\ deals|hurling\ voucher\ benefit\ \+\ deals|hurling\ voucher\ benefits\ \+\ deals|《hurling\ voucher\ benefit》|《hurling\ voucher\ benefits》|「hurling\ voucher\ benefit」|「hurling\ voucher\ benefits」|【hurling\ voucher\ benefit】|【hurling\ voucher\ benefits】|hurling\ voucher\ benefit%|hurling\ voucher\ benefits%|amazing\ hurling\ voucher\ benefit|amazing\ hurling\ voucher\ benefits|amazing\ hurling\ voucher\ benefit\ program|wonderful\ hurling\ voucher\ benefit|wonderful\ hurling\ voucher\ benefits|wonderful\ hurling\ voucher\ benefit\ program|outstanding\ hurling\ voucher\ benefit|outstanding\ hurling\ voucher\ benefits|outstanding\ hurling\ voucher\ benefit\ program|exceptional\ hurling\ voucher\ benefit|exceptional\ hurling\ voucher\ benefits|exceptional\ hurling\ voucher\ benefit\ program|special\ hurling\ voucher\ benefit|special\ hurling\ voucher\ benefits|special\ hurling\ voucher\ benefit\ program|unique\ hurling\ voucher\ benefit|unique\ hurling\ voucher\ benefits|unique\ hurling\ voucher\ benefit\ program|\$200\ hurling\ voucher\ benefit|\$200\ hurling\ voucher\ benefits|\$500\ hurling\ voucher\ benefit|\$500\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ up\ to\ \$500|hurling\ voucher\ benefits\ up\ to\ \$500|hurling\ voucher\ benefit\ on\ fridays|hurling\ voucher\ benefits\ on\ fridays|hurling\ voucher\ benefit\ on\ weekends|hurling\ voucher\ benefits\ on\ weekends|hurling\ voucher\ benefit\ every\ friday|hurling\ voucher\ benefit\ each\ friday|hurling\ voucher\ benefit\ for\ athletes|hurling\ voucher\ benefits\ for\ athletes|hurling\ voucher\ benefit\ for\ players|hurling\ voucher\ benefits\ for\ players|hurling\ voucher\ benefit\ for\ coaches|hurling\ voucher\ benefits\ for\ coaches|hurling\ voucher\ benefit\ for\ referees|hurling\ voucher\ benefits\ for\ referees|hurling\ voucher\ benefit\ for\ spectators|hurling\ voucher\ benefits\ for\ spectators|hurling\ voucher\ benefit\ for\ fans|hurling\ voucher\ benefits\ for\ fans|hurling\ voucher\ benefit\ for\ supporters|hurling\ voucher\ benefits\ for\ supporters|hurling\ voucher\ benefit\ field|hurling\ voucher\ benefits\ field|hurling\ voucher\ benefit\ court|hurling\ voucher\ benefits\ court|hurling\ voucher\ benefit\ pitch|hurling\ voucher\ benefits\ pitch|hurling\ voucher\ benefit\ rink|hurling\ voucher\ benefits\ rink|hurling\ voucher\ benefit\ pool|hurling\ voucher\ benefits\ pool|hurling\ voucher\ benefit\ track|hurling\ voucher\ benefits\ track|hurling\ voucher\ benefit\ trail|hurling\ voucher\ benefits\ trail|hurling\ voucher\ benefit\ beach|hurling\ voucher\ benefits\ beach|hurling\ voucher\ benefit\ \$5500|hurling\ voucher\ benefits\ \$5500|hurling\ voucher\ benefit\ worth\ \$5500|hurling\ voucher\ benefits\ worth\ \$5500|hurling\ voucher\ benefit\ up\ to\ \$5500|hurling\ voucher\ benefits\ up\ to\ \$5500|hurling\ voucher\ benefit\ \$1025|hurling\ voucher\ benefits\ \$1025|hurling\ voucher\ benefit\ \$1075|hurling\ voucher\ benefits\ \$1075|hurling\ voucher\ benefit\ each\ season|hurling\ voucher\ benefits\ each\ season|hurling\ voucher\ benefit\ per\ season|hurling\ voucher\ benefits\ per\ season|hurling\ voucher\ benefit\ every\ term|hurling\ voucher\ benefits\ every\ term|hurling\ voucher\ benefit\ each\ term|hurling\ voucher\ benefits\ each\ term|hurling\ voucher\ benefit\ per\ term|hurling\ voucher\ benefits\ per\ term|join\ hurling\ voucher\ benefit|join\ hurling\ voucher\ benefits|try\ hurling\ voucher\ benefit|try\ hurling\ voucher\ benefits|book\ hurling\ voucher\ benefit|book\ hurling\ voucher\ benefits|reserve\ hurling\ voucher\ benefit|reserve\ hurling\ voucher\ benefits|schedule\ hurling\ voucher\ benefit|schedule\ hurling\ voucher\ benefits|attend\ hurling\ voucher\ benefit|attend\ hurling\ voucher\ benefits|hurling\ voucher\ benefit\ \&\ prizes|hurling\ voucher\ benefits\ \&\ prizes|hurling\ voucher\ benefit\ \+\ prizes|hurling\ voucher\ benefits\ \+\ prizes|hurling\ voucher\ benefit\ \&\ gifts|hurling\ voucher\ benefits\ \&\ gifts|hurling\ voucher\ benefit\ \+\ gifts|hurling\ voucher\ benefits\ \+\ gifts|hurling\ voucher\ benefit\ \&\ treats|hurling\ voucher\ benefits\ \&\ treats|hurling\ voucher\ benefit\ \+\ treats|hurling\ voucher\ benefits\ \+\ treats|〔hurling\ voucher\ benefit〕|〔hurling\ voucher\ benefits〕|『hurling\ voucher\ benefit』|『hurling\ voucher\ benefits』|hurling\ voucher\ benefit_|hurling\ voucher\ benefits_|hurling\ voucher\ benefit>|hurling\ voucher\ benefits>|our\ weekly\ hurling\ voucher\ benefit|our\ weekly\ hurling\ voucher\ benefits|our\ monthly\ hurling\ voucher\ benefit|our\ monthly\ hurling\ voucher\ benefits|hurling\ voucher\ benefits\ of\ \$75|weekly\ hurling\ voucher\ benefits\ package|hurling\ voucher\ benefit\ for\ casual\ staff|hurling\ voucher\ benefits\ for\ casual\ staff|hurling\ voucher\ benefit\ for\ agency\ staff|hurling\ voucher\ benefits\ for\ agency\ staff|hurling\ voucher\ benefit\ for\ associates|hurling\ voucher\ benefits\ for\ associates|hurling\ voucher\ benefit\ for\ consultants|hurling\ voucher\ benefits\ for\ consultants|hurling\ voucher\ benefit\ for\ bar\ staff|hurling\ voucher\ benefits\ for\ bar\ staff|hurling\ voucher\ benefit\ for\ leadership|hurling\ voucher\ benefits\ for\ leadership|hurling\ voucher\ benefit\ for\ supervisors|hurling\ voucher\ benefits\ for\ supervisors|hurling\ voucher\ benefit\ of\ 200\ dollars|hurling\ voucher\ benefits\ of\ 200\ dollars|hurling\ voucher\ benefit\ for\ employees\ only|hurling\ voucher\ benefits\ for\ employees\ only|hurling\ voucher\ benefit\ up\ to\ \$50|hurling\ voucher\ benefits\ up\ to\ \$50|hurling\ voucher\ benefit\ \$50|hurling\ voucher\ benefits\ \$50|hurling\ voucher\ benefit\ \-\ free|hurling\ voucher\ benefits\ \-\ free|hurling\ voucher\ benefit\ starting\ now|hurling\ voucher\ benefits\ starting\ now|unlimited\ hurling\ voucher\ benefit|unlimited\ hurling\ voucher\ benefits|unlimited\ hurling\ voucher\ benefit\ program|full\ hurling\ voucher\ benefit|full\ hurling\ voucher\ benefits|full\ hurling\ voucher\ benefit\ program|comprehensive\ hurling\ voucher\ benefit|comprehensive\ hurling\ voucher\ benefits|comprehensive\ hurling\ voucher\ benefit\ program|onsite\ hurling\ voucher\ benefit|onsite\ hurling\ voucher\ benefits|onsite\ hurling\ voucher\ benefit\ program|on\-site\ hurling\ voucher\ benefit|on\-site\ hurling\ voucher\ benefits|on\-site\ hurling\ voucher\ benefit\ program|hurling\ voucher\ benefit\ programme|hurling\ voucher\ benefits\ programme|hurling\ voucher\ benefit\ programmes|hurling\ voucher\ benefit\ \(annual\)|hurling\ voucher\ benefits\ \(annual\)|hurling\ voucher\ benefit\ covered|hurling\ voucher\ benefits\ covered|hurling\ voucher\ benefit\ upon\ joining|hurling\ voucher\ benefits\ upon\ joining|hurling\ voucher\ benefit\ on\ joining|hurling\ voucher\ benefit\ when\ you\ join|hurling\ voucher\ benefit\ program:|hurling\ voucher\ benefit\ program\?|hurling\ voucher\ benefits\ program:|\*\*hurling\ voucher\ benefit\ program\*\*|\*hurling\ voucher\ benefit\ program\*|hurling\ voucher\ benefit\ deals|hurling\ voucher\ benefit\ offers|hurling\ voucher\ benefits\ deals|hurling\ voucher\ benefits\ offers|hurling\ voucher\ benefit\ included\?|hurling\ voucher\ benefits\ included\?|hurling\ voucher\ benefit\ guaranteed|hurling\ voucher\ benefits\ guaranteed|hurling\ voucher\ benefit\ on\ us|hurling\ voucher\ benefits\ on\ us|hurling\ voucher\ benefit\ too|hurling\ voucher\ benefits\ too|hurling\ voucher\ benefit\ in\ pay|hurling\ voucher\ benefits\ in\ pay|hurling\ voucher\ benefit\ \(level\ 2\)|hurling\ voucher\ benefits\ \(level\ 2\)|hurling\ voucher\ benefit\ level\ 2|hurling\ voucher\ benefits\ level\ 2|hurling\ voucher\ benefit\ \(level\ 3\)|hurling\ voucher\ benefit\ level\ 3|hurling\ voucher\ benefit\ \(optional\)|hurling\ voucher\ benefits\ \(optional\)|hurling\ voucher\ benefit\ \(voluntary\)|hurling\ voucher\ benefits\ \(voluntary\)|hurling\ voucher\ benefit\ \(elective\)|hurling\ voucher\ benefits\ \(elective\)|hurling\ voucher\ benefit\ \(extra\)|hurling\ voucher\ benefits\ \(extra\)|hurling\ voucher\ benefit\ \(bonus\)|hurling\ voucher\ benefits\ \(bonus\)|hurling\ voucher\ benefit\ \(additional\)|hurling\ voucher\ benefits\ \(additional\)|hurling\ voucher\ benefit\ \(available\)|hurling\ voucher\ benefits\ \(available\)|hurling\ voucher\ benefit\ \(offered\)|hurling\ voucher\ benefits\ \(offered\)|hurling\ voucher\ benefit\ \(provided\)|hurling\ voucher\ benefits\ \(provided\)|hurling\ voucher\ benefit\ \(complimentary\)|hurling\ voucher\ benefits\ \(complimentary\)|hurling\ voucher\ benefit\ \(free\ of\ charge\)|hurling\ voucher\ benefits\ \(free\ of\ charge\)|hurling\ voucher\ benefit\ \(at\ no\ cost\)|hurling\ voucher\ benefits\ \(at\ no\ cost\)|hurling\ voucher\ benefit\ \(where\ applicable\)|hurling\ voucher\ benefits\ \(where\ applicable\)|hurling\ voucher\ benefit\ \(subject\ to\ availability\)|hurling\ voucher\ benefits\ \(subject\ to\ availability\)|hurling\ voucher\ benefit\ \(terms\ apply\)|hurling\ voucher\ benefits\ \(terms\ apply\)|hurling\ voucher\ benefit\ optional|hurling\ voucher\ benefits\ optional|optional\ hurling\ voucher\ benefit|optional\ hurling\ voucher\ benefits|hurling\ voucher\ optional\ benefit|hurling\ voucher\ optional\ benefits|hurling\ voucher\ benefit\ as\ an\ extra|hurling\ voucher\ benefits\ as\ an\ extra|hurling\ voucher\ benefit\ as\ a\ bonus|hurling\ voucher\ benefits\ as\ a\ bonus|hurling\ voucher\ benefit\ where\ applicable|hurling\ voucher\ benefits\ where\ applicable|hurling\ voucher\ benefit\ subject\ to\ availability|hurling\ voucher\ benefits\ subject\ to\ availability|hurling\ voucher\ benefit\ terms\ apply|hurling\ voucher\ benefits\ terms\ apply|hurling\ voucher\ benefit\ at\ no\ extra\ cost|hurling\ voucher\ benefits\ at\ no\ extra\ cost|hurling\ voucher\ benefit\ free\ of\ charge|hurling\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
