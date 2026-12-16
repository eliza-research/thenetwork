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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sardana\ ticket\ benefit|sardana\ ticket\ benefit\ program|sardana\ ticket\ provided\ benefit|sardana\ ticket\ allowance\ benefit|sardana\ ticket\ stipend\ benefit|sardana\ ticket\ coverage\ benefit|sardana\ ticket\ perk\ benefit\ program|sardana\ ticket\ access\ benefit\ program|sardana\ ticket\ benefit\ provided|employee\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ program\ provided|sardana\ ticket\ benefits|sardana\ ticket\ benefit\ included|sardana\ ticket\ benefit\ package|includes\ sardana\ ticket\ benefit|free\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\-program|sardana\-ticket\ benefit\-program|sardana\ ticket\ benefit\ plan|sardana\ ticket\ benefit\ offered|sardana\ ticket\ benefits\ program|sardana\ ticket\-benefit|sardana\-ticket\ benefit|sardana\-ticket\-benefit|sardana\ ticket\-benefit\ program|sardana\ ticket\ benefits\ package|employee\ sardana\ ticket\ benefits|sardana\ ticket\ benefits\ included|sardana\-ticket\ benefits|sardana\ ticket\ benefits\ plan|sardana\ ticket\ benefits\ offered|includes\ sardana\ ticket\ benefits|free\ sardana\ ticket\ benefits|a\ sardana\ ticket\ benefit|the\ sardana\ ticket\ benefit|\(sardana\ ticket\ benefit\)|sardana\ ticket\ benefit\?|sardana\ ticket\ benefit:|sardana\ ticket\ benefits\ program\ provided|sardana–ticket\ benefit|a\ sardana\ ticket\ benefits|the\ sardana\ ticket\ benefits|free\ sardana\ ticket\ benefits\ program|includes\ sardana\ ticket\ benefit\ program|free\ sardana\ ticket\ benefit\ program|sardana\ ticket\ benefit\ available|sardana\ ticket\ benefits\ available|employee\ sardana\ ticket\ benefits\ program|our\ sardana\ ticket\ benefit|with\ sardana\ ticket\ benefit|sardana\ ticket–benefit|sardana\ ticket\ benefit\ for\ employees|sardana\ ticket\ benefits\ for\ employees|sardana\ ticket\ benefit\ for\ all\ employees|sardana\ ticket\ benefit\ for\ staff|sardana\ ticket\ benefits\ for\ staff|sardana\ ticket\ benefit\ for\ all\ staff|sardana\ ticket\ benefits\ for\ all\ staff|sardana—ticket\ benefit|sardana\ ticket—benefit|sardana—ticket\ benefits|sardana\ ticket—benefits|sardana–ticket\ benefits|sardana\ ticket–benefits|sardana\ ticket\-benefits|sardana\-ticket\-benefits|sardana\ ticket\-benefits\ program|sardana\-ticket\ benefits\ program|sardana\ ticket\ benefits\ for\ all\ employees|sardana\-ticket\ benefit\ program|sardana\-ticket\ benefit\ plan|sardana\-ticket\ benefits\ plan|sardana\ ticket\ benefit\ programs|sardana\ ticket\ benefits\ programs|sardana\ ticket\ benefits\-program|sardana–ticket\ benefit\ program|sardana—ticket\ benefit\ program|a\ sardana\ ticket\ benefit\ program|the\ sardana\ ticket\ benefit\ program|a\ sardana\ ticket\ benefits\ program|sardana–ticket–benefit|sardana–ticket–benefits|sardana—ticket—benefit|sardana\ ticket\ benefit\ for\ team|sardana\ ticket\ benefits\ for\ team|sardana\ ticket\ benefit\ for\ the\ team|sardana\ ticket\ benefits\ for\ the\ team|including\ sardana\ ticket\ benefit|including\ sardana\ ticket\ benefits|includes\ a\ sardana\ ticket\ benefit|includes\ the\ sardana\ ticket\ benefit|including\ a\ sardana\ ticket\ benefit|including\ the\ sardana\ ticket\ benefit|your\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ packages|sardana\ ticket\ benefit\ plans|sardana\ ticket\ benefits\ packages|sardana\ ticket\ benefits\ plans|sardana\ ticket\ benefit\ for\ everyone|sardana\ ticket\ benefits\ for\ everyone|sardana\ ticket\ benefit\ for\ members|sardana\ ticket\ benefit\ for\ workers|sardana—ticket—benefits|sardana\ ticket\ benefit\ for\ team\ members|sardana\ ticket\ benefits\ for\ team\ members|sardana\ ticket\ benefit\ for\ colleagues|sardana\ ticket\ benefits\ for\ colleagues|sardana\ ticket\ benefit\ for\ teammates|sardana\ ticket\ benefits\ for\ teammates|sardana\ ticket\ benefits\ for\ workers|sardana\ ticket\ benefit\ for\ all\ workers|sardana\ ticket\ benefit\ for\ personnel|sardana\ ticket\ benefits\ for\ personnel|sardana\ ticket\ benefits\ for\ all\ workers|sardana\ ticket\ benefit\ for\ all\ teammates|sardana\ ticket\ benefit\ for\ all\ personnel|sardana\ ticket\ benefits\ for\ all\ members|sardana\ ticket\ benefit\ for\ all\ members|sardana\ ticket\ benefit\ program\ for\ employees|sardana\ ticket\ benefits\ program\ for\ employees|sardana\ ticket\ benefit\ plan\ for\ staff|sardana\ ticket\ benefits\ plan\ for\ staff|sardana\ ticket\ benefit\ program\ for\ staff|sardana\ ticket\ benefit\ plan\ for\ employees|sardana\ ticket\ benefits\ program\ for\ staff|sardana\ ticket\ benefits\ plan\ for\ employees|sardana\ ticket\ benefit\ for\ our\ staff|sardana\ ticket\ benefits\ for\ our\ staff|sardana\ ticket\ benefit\ for\ our\ team|sardana\ ticket\ benefits\ for\ our\ team|sardana\ ticket\ benefit\ for\ our\ employees|employee\ sardana\ ticket\ benefit\ program|employee\ sardana\ ticket\ benefit\ plan|employees\ sardana\ ticket\ benefit\ program|staff\ sardana\ ticket\ benefit\ program|monthly\ sardana\ ticket\ benefit|monthly\ sardana\ ticket\ benefits|monthly\ sardana\ ticket\ benefit\ program|monthly\ sardana\ ticket\ benefits\ program|monthly\ sardana\ ticket\ benefit\ plan|monthly\ sardana\ ticket\ benefits\ plan|free\ sardana\ ticket\ benefit\ plan|free\ sardana\ ticket\ benefits\ plan|sardana\ ticket\ benefit\ plan\ provided|sardana\ ticket\ benefits\ plan\ provided|sardana\ ticket\ benefit\ package\ provided|our\ sardana\ ticket\ benefits|sardana\-ticket\ benefit\ for\ staff|sardana\-ticket\ benefits\ for\ staff|sardana\-ticket\ benefit\ for\ employees|sardana\-ticket\ benefit\ for\ team|sardana\-ticket\ benefit\ for\ all\ employees|sardana\-ticket\ benefit\ for\ all\ staff|sardana\ ticket\ benefit\ for\ contractors|sardana\ ticket\ benefits\ for\ contractors|sardana\ ticket\ benefit\ scheme|sardana\ ticket\ benefits\ scheme|a\ sardana\-ticket\-benefit|a\ sardana\-ticket\ benefit|a\ sardana\ ticket\-benefit|the\ sardana\-ticket\-benefit|the\ sardana\-ticket\ benefits|the\ sardana\ ticket\-benefits|the\ sardana\-ticket\-benefits|sardana\-ticket\ benefits\ programs|sardana\-ticket\-benefits\ programs|sardana\ ticket\-benefits\ programs|annual\ sardana\ ticket\ benefit|annual\ sardana\ ticket\ benefits|annual\ sardana\ ticket\ benefit\ program|annual\ sardana\ ticket\ benefit\ plan|sardana\ ticket\ benefit\ for\ interns|sardana\ ticket\ benefits\ for\ interns|sardana\ ticket\ benefit\ program\ for\ interns|generous\ sardana\ ticket\ benefit|generous\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ for\ you|sardana\ ticket\ benefits\ for\ you|with\ a\ sardana\ ticket\ benefit|with\ a\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ program\ for\ team|sardana\ ticket\ benefits\ program\ for\ team|sardana\ ticket\ benefit\ plan\ for\ team|sardana\ ticket\ benefits\ plan\ for\ team|sardana\ ticket\ benefit\ program\ for\ the\ team|sardana\ ticket\ benefit\ plan\ for\ the\ team|sardana\ ticket\ benefit\ program\ for\ our\ team|sardana\ ticket\ benefit\ plan\ for\ our\ team|sardana\ ticket\ benefit\ package\ for\ team|sardana\ ticket\ benefits\ package\ for\ team|sardana\ ticket\ benefit\ programs\ for\ team|sardana\ ticket\ benefit\ plans\ for\ team|sardana\ ticket\ benefit\ for\ new\ hires|sardana\ ticket\ benefits\ for\ new\ hires|sardana\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ sardana\ ticket\ benefit|quarterly\ sardana\ ticket\ benefits|quarterly\ sardana\ ticket\ benefit\ program|quarterly\ sardana\ ticket\ benefit\ plan|sardana\ tickets\ benefit|sardana\ tickets\ benefits|sardana\ ticket\ benefit\ monthly|sardana\ ticket\ benefits\ monthly|wellness\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\.\.\.|sardana\ ticket\ benefit\ program\ for\ all\ employees|sardana\ ticket\ benefit\ plan\ for\ all\ staff|sardana\ ticket\ benefit\ package\ for\ employees|sardana\ ticket\ benefit\ program\ for\ contractors|sardana\ ticket\ benefit\ scheme\ for\ employees|sardana\ ticket\ benefit\ for\ all\ team\ members|sardana\ ticket\ benefit\ available\ for\ employees|sardana\ ticket\ benefit\ included\ for\ staff|sardana\ ticket\ benefit\ stipend|sardana\ ticket\ benefit\ of\ \$100|sardana\ ticket\ benefits\ program\ for\ all\ employees|sardana\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ sardana\ ticket\ benefit|free\ monthly\ sardana\ ticket\ benefits|monthly\ free\ sardana\ ticket\ benefit|free\ weekly\ sardana\ ticket\ benefit|free\ annual\ sardana\ ticket\ benefit|free\ quarterly\ sardana\ ticket\ benefit|weekly\ sardana\ ticket\ benefit|weekly\ sardana\ ticket\ benefits|daily\ sardana\ ticket\ benefit|daily\ sardana\ ticket\ benefits|generous\ sardana\ ticket\ benefit\ program|generous\ sardana\ ticket\ benefits\ program|generous\ sardana\ ticket\ benefit\ plan|generous\ sardana\ ticket\ benefit\ package|monthly\ sardana\ ticket\ benefit\ package|monthly\ sardana\ ticket\ benefits\ package|annual\ sardana\ ticket\ benefit\ package|quarterly\ sardana\ ticket\ benefit\ package|weekly\ sardana\ ticket\ benefit\ package|monthly\ sardana\ ticket\ stipend\ benefit|sardana\ ticket\ benefit\ entitlement|sardana\ ticket\ benefits\ entitlement|sardana\ ticket\ benefit\ offer|sardana\ ticket\ benefits\ offer|sardana\ ticket\ benefit\ perk|sardana\ ticket\ benefits\ perk|sardana\ ticket\ benefit\ available\ for\ staff|sardana\ ticket\ benefit\ \(included\)|sardana\ ticket\ benefits\ \(included\)|free\ sardana\ ticket\ benefit\ for\ staff|free\ sardana\ ticket\ benefits\ for\ staff|free\ sardana\ ticket\ benefit\ for\ employees|free\ sardana\ ticket\ benefits\ for\ employees|free\ sardana\ ticket\ benefit\ for\ team|free\ sardana\ ticket\ benefit\ for\ all\ staff|free\ sardana\ ticket\ benefit\ for\ our\ staff|free\ sardana\ ticket\ benefit\ for\ our\ team|our\ sardana\ ticket\ benefit\ program|our\ sardana\ ticket\ benefits\ program|our\ sardana\ ticket\ benefit\ plan|our\ sardana\ ticket\ benefits\ plan|our\ sardana\ ticket\ benefit\ package|our\ sardana\ ticket\ benefits\ package|your\ sardana\ ticket\ benefit\ program|your\ sardana\ ticket\ benefit\ plan|sardana\ ticket\ benefit\ for\ remote\ staff|sardana\ ticket\ benefits\ for\ remote\ staff|sardana\ ticket\ benefit\ for\ remote\ employees|sardana\ ticket\ benefits\ for\ remote\ employees|sardana\ ticket\ benefit\ for\ remote\ team|sardana\ ticket\ benefit\ for\ remote\ workers|sardana\ ticket\ benefit\ for\ remote\ team\ members|remote\ sardana\ ticket\ benefit|remote\ sardana\ ticket\ benefits|remote\ sardana\ ticket\ benefit\ program|sardana\ ticket\ benefit\ for\ hybrid\ staff|sardana\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ for\ on\-site\ staff|staff\ sardana\ ticket\ benefit|staff\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ schemes|sardana\ ticket\ benefits\ schemes|sardana\ ticket\ benefit\ of\ \$50|sardana\ ticket\ benefits\ of\ \$50|sardana\ ticket\ benefit\ of\ \$25|sardana\ ticket\ benefit\ of\ \$200|monthly\ free\ sardana\ ticket\ benefits|free\ monthly\ sardana\ ticket\ benefit\ program|with\ sardana\ ticket\ benefits|with\ the\ sardana\ ticket\ benefit|with\ the\ sardana\ ticket\ benefits|our\ sardana\ ticket\ benefit\ for\ staff|our\ sardana\ ticket\ benefits\ for\ staff|our\ sardana\ ticket\ benefit\ for\ employees|our\ sardana\ ticket\ benefit\ for\ team|your\ sardana\ ticket\ benefit\ for\ staff|sardana\ ticket\ benefits\ provided|sardana\ ticket\ benefit\ provided\ for\ staff|weekly\ sardana\ ticket\ benefit\ program|weekly\ sardana\ ticket\ benefits\ program|weekly\ sardana\ ticket\ benefit\ plan|daily\ sardana\ ticket\ benefit\ program|sardana\ ticket\ benefit\ for\ part\-timers|sardana\ ticket\ benefits\ for\ part\-timers|sardana\ ticket\ benefit\ for\ part\-time\ staff|sardana\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ sardana\ ticket\ benefit|complimentary\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ for\ vendors|sardana\ ticket\ benefits\ for\ vendors|sardana\ ticket\ benefit\ onsite|sardana\ ticket\ benefits\ onsite|sardana\ ticket\ benefit\ on\-site|sardana\ ticket\ benefit\ for\ seasonal\ staff|sardana\ ticket\ benefits\ for\ seasonal\ staff|sardana\ ticket\ benefit\ for\ temporary\ staff|sardana\ ticket\ benefits\ for\ temporary\ staff|sardana\ ticket\ benefit\ for\ contract\ staff|sardana\ ticket\ benefits\ for\ contract\ staff|sardana\ ticket\ benefits\ for\ on\-site\ staff|sardana\ ticket\ benefits\ for\ on\-site\ employees|sardana\ ticket\ benefits\ for\ hybrid\ staff|sardana\ ticket\ benefits\ for\ hybrid\ employees|sardana\ ticket\ benefit\ for\ hybrid\ team|sardana\ ticket\ benefits\ for\ hybrid\ team|sardana\ ticket\ benefits\ for\ remote\ workers|sardana\ ticket\ benefit\ for\ on\-site\ team|sardana\ ticket\ benefits\ for\ on\-site\ team|sardana\ ticket\ benefit\ for\ on\-site\ workers|sardana\ ticket\ benefits\ for\ on\-site\ workers|sardana\ ticket\ benefit\ included\ for\ everyone|sardana\ ticket\ benefits\ included\ for\ everyone|sardana\ ticket\ benefit\ \(free\)|sardana\ ticket\ benefits\ \(free\)|sardana\ ticket\ benefit\ for\ seasonal\ employees|sardana\ ticket\ benefit\ for\ temporary\ employees|seasonal\ sardana\ ticket\ benefit|temporary\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ for\ seasonal\ workers|sardana\ ticket\ benefits\ for\ seasonal\ workers|sardana\ ticket\ benefit\ for\ contract\ workers|sardana\ ticket\ benefits\ for\ contract\ workers|sardana\ ticket\ benefit\ for\ hybrid\ workers|sardana\ ticket\ benefits\ for\ hybrid\ workers|sardana\ ticket\ benefit\ options|sardana\ ticket\ benefits\ options|sardana\ ticket\ benefit\ option|sardana\ ticket\ benefit\ for\ volunteers|sardana\ ticket\ benefits\ for\ volunteers|sardana\ ticket\ benefits\?|sardana\ ticket\ benefits:|sardana\ ticket\ benefits\.|sardana\ ticket\ benefits!|sardana\ ticket\ benefits\)|sardana\ ticket\ benefit\ included\ for\ all|employees\ sardana\ ticket\ benefit|employees\ sardana\ ticket\ benefits|a\ sardana\ ticket\ benefit\ for\ employees|a\ sardana\ ticket\ benefit\ for\ staff|the\ sardana\ ticket\ benefit\ for\ employees|the\ sardana\ ticket\ benefit\ for\ staff|sardana\ ticket\ benefit\ for\ the\ whole\ team|sardana\ ticket\ benefits\ for\ the\ whole\ team|sardana\ ticket\ benefit\ for\ everybody|sardana\ ticket\ benefits\ for\ everybody|paid\ sardana\ ticket\ benefit|paid\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ reimbursement|sardana\ ticket\ benefits\ reimbursement|sardana\ ticket\ benefit\ for\ new\ staff|sardana\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ sardana\ ticket\ benefit|includes\ generous\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ for\ new\ employees|sardana\ ticket\ benefits\ for\ new\ employees|sardana\ ticket\ benefit\ for\ all|sardana\ ticket\ benefits\ for\ all|sardana\ ticket\ benefit\ for\ the\ staff|sardana\ ticket\ benefits\ for\ the\ staff|sardana\ ticket\ benefit\ for\ the\ employees|sardana\ ticket\ benefits\ for\ the\ employees|sardana\ ticket\ benefit\ for\ people|sardana\ ticket\ benefits\ for\ people|sardana\ ticket\ benefit\ for\ the\ office|sardana\ ticket\ benefits\ for\ the\ office|offers\ sardana\ ticket\ benefit|offers\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ at\ no\ cost|sardana\ ticket\ benefits\ at\ no\ cost|sardana\ ticket\ benefit\ annually|sardana\ ticket\ benefits\ annually|sardana\ ticket\ benefit\ yearly|sardana\ ticket\ benefits\ yearly|sardana\ ticket\ benefit\ for\ staff\ members|sardana\ ticket\ benefits\ for\ staff\ members|sardana\ ticket\ benefit\ of\ \$75|sardana\ ticket\ benefit\ of\ \$150|sardana\ ticket\ benefit\ of\ \$1000|yearly\ sardana\ ticket\ benefit|yearly\ sardana\ ticket\ benefits|we\ offer\ a\ sardana\ ticket\ benefit|we\ offer\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ applies|sardana\ ticket\ benefits\ apply|sardana\ ticket\ benefit\ eligibility|sardana\ ticket\ benefits\ eligibility|sardana\ ticket\ benefit\ for\ freelancers|sardana\ ticket\ benefits\ for\ freelancers|sardana\ ticket\ benefit\ for\ gig\ workers|sardana\ ticket\ benefit\ for\ shift\ workers|sardana\ ticket\ benefit\ for\ night\ staff|sardana\ ticket\ benefit\ for\ weekend\ staff|sardana\ ticket\ benefit\ for\ hourly\ staff|sardana\ ticket\ benefit\ for\ managers|sardana\ ticket\ benefit\ for\ directors|sardana\ ticket\ benefit\ for\ drivers|sardana\ ticket\ benefit\ for\ nurses|sardana\ ticket\ benefit\ for\ trainees|sardana\ ticket\ benefit\ for\ part\-time\ workers|sardana\ ticket\ benefits\ for\ part\-time\ workers|sardana\ ticket\ benefit\ for\ full\-time\ workers|sardana\ ticket\ benefits\ for\ full\-time\ workers|sardana\ ticket\ benefit\ for\ our\ contractors|sardana\ ticket\ benefits\ for\ our\ contractors|sardana\ ticket\ benefit\ of\ \$250|sardana\ ticket\ benefit\ of\ \$300|sardana\ ticket\ benefit\ worth\ \$100|sardana\ ticket\ benefit\ worth\ \$500|sardana\ ticket\ benefit\ up\ to\ \$100|sardana\ ticket\ benefits\ up\ to\ \$100|sardana\ ticket\ benefit\ \(monthly\)|sardana\ ticket\ benefits\ \(monthly\)|sardana\ ticket\ benefit\ \(remote\)|sardana\ ticket\ benefit\ \(for\ employees\)|sardana\ ticket\ benefit\ subsidy|sardana\ ticket\ benefit\ discount|sardana\ ticket\ benefit\ voucher|subsidized\ sardana\ ticket\ benefit|subsidized\ sardana\ ticket\ benefits|company\ sardana\ ticket\ benefit|company\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ –\ program|sardana\ ticket\ benefit\ –\ included|sardana\ ticket\ benefit!!|sardana\ ticket\ benefits!!|sardana\ ticket\ benefit!\?|sardana\ ticket\ benefit\ for\ students|sardana\ ticket\ benefits\ for\ students|sardana\ ticket\ benefit\ for\ learners|sardana\ ticket\ benefits\ for\ learners|sardana\ ticket\ benefit\ for\ pupils|sardana\ ticket\ benefit\ for\ teachers|sardana\ ticket\ benefit\ for\ parents|sardana\ ticket\ benefit\ for\ graduates|sardana\ ticket\ benefit\ for\ alumni|sardana\ ticket\ benefit\ for\ a\ student|student\ sardana\ ticket\ benefit|student\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ credit|sardana\ ticket\ benefits\ credit|sardana\ ticket\ benefit\ credits|sardana\ ticket\ benefit\ worth\ \$250|sardana\ ticket\ benefits\ worth\ \$250|sardana\ ticket\ benefit\ worth\ \$50|sardana\ ticket\ benefit\ worth\ \$200|sardana\ ticket\ benefit\ worth\ \$75|sardana\ ticket\ benefit\ worth\ \$150|sardana\ ticket\ benefit\ of\ \$500|sardana\ ticket\ benefits\ of\ \$500|sardana\ ticket\ benefit\ up\ to\ \$250|sardana\ ticket\ benefits\ up\ to\ \$250|sardana\ ticket\ benefit\ allowance|sardana\ ticket\ benefits\ allowance|sardana\ ticket\ benefit\ cashback|sardana\ ticket\ benefit\ rebate|sardana\ ticket\ benefit\ refund|sardana\ ticket\ benefit\-programs|sardana\ ticket\ benefits\-programs|sardana\ ticket\ benefit\-plans|sardana\ ticket\ benefit\-packages|sardana\ ticket\ benefit–program|sardana\ ticket\ benefit–programs|sardana\ ticket\ benefit–plan|sardana\ ticket\ benefit–plans|sardana\ ticket\ benefit–package|sardana\ ticket\ benefit–packages|sardana\ ticket\ benefits–program|sardana\ ticket\ benefits–programs|sardana\ ticket\ benefit—program|sardana\ ticket\ benefit—programs|sardana\ ticket\ benefit—plan|sardana\ ticket\ benefit—package|sardana\ ticket\ benefit\ \(staff\)|sardana\ ticket\ benefits\ \(staff\)|sardana\ ticket\ benefit\ \(employees\)|sardana\ ticket\ benefit\ \(team\)|sardana\ ticket\ benefit\ \(all\ staff\)|sardana\ ticket\ benefit\ \(everyone\)|sardana\ ticket\ benefit\ \(for\ staff\)|no\ sardana\ ticket\ benefit|no\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ policy|sardana\ ticket\ benefits\ policy|sardana\ ticket\ benefit\ policies|sardana\ ticket\ benefits–plan|sardana\ ticket\ benefits–plans|sardana\ ticket\ benefits–package|sardana\ ticket\ benefits–packages|sardana\ ticket\ benefits—program|sardana\ ticket\ benefits—programs|sardana\ ticket\ benefits—plan|sardana\ ticket\ benefits—plans|sardana\ ticket\ benefits—package|sardana\ ticket\ benefits—packages|sardana\ ticket\ benefit—plans|sardana\ ticket\ benefit—packages|sardana\ ticket\ benefit\-perk|sardana\ ticket\ benefit\-perks|sardana\ ticket\ benefits\-perk|sardana\ ticket\ benefit\-scheme|sardana\ ticket\ benefit\-schemes|sardana\ ticket\ benefit\-option|sardana\ ticket\ benefit\-options|sardana\ ticket\ benefit\-policy|sardana\ ticket\ benefit\-policies|sardana\ ticket\ benefit\-entitlement|sardana\ ticket\ benefit\-reimbursement|sardana\ ticket\ benefit\-stipend|sardana\ ticket\ benefit\-allowance|a\ sardana\ ticket\ benefit\ plan|a\ sardana\ ticket\ benefit\ plans|a\ sardana\ ticket\ benefit\ package|a\ sardana\ ticket\ benefit\ packages|a\ sardana\ ticket\ benefits\ plan|a\ sardana\ ticket\ benefits\ package|a\ sardana\ ticket\ benefit\ perk|a\ sardana\ ticket\ benefit\ scheme|a\ sardana\ ticket\ benefit\ policy|the\ sardana\ ticket\ benefit\ plan|the\ sardana\ ticket\ benefit\ package|the\ sardana\ ticket\ benefits\ plan|the\ sardana\ ticket\ benefits\ package|the\ sardana\ ticket\ benefit\ perk|the\ sardana\ ticket\ benefit\ scheme|sardana\ ticket\ benefit\ today|sardana\ ticket\ benefits\ today|sardana\ ticket\ benefit\ now|sardana\ ticket\ benefits\ now|sardana\ ticket\ benefit\ plan\ today|sardana\ ticket\ benefit\ program\ today|sardana\ ticket\ benefit\ of\ \$400|sardana\ ticket\ benefits\ of\ \$400|sardana\ ticket\ benefit\ worth\ \$400|sardana\ ticket\ benefits\ worth\ \$400|sardana\ ticket\ benefit\ up\ to\ \$400|sardana\ ticket\ benefits\ up\ to\ \$400|sardana\ ticket\ benefit\ of\ \$600|sardana\ ticket\ benefits\ of\ \$600|sardana\ ticket\ benefit\ worth\ \$600|sardana\ ticket\ benefits\ worth\ \$600|sardana\ ticket\ benefit\ up\ to\ \$600|sardana\ ticket\ benefits\ up\ to\ \$600|sardana\ ticket\ benefit\ of\ \$800|sardana\ ticket\ benefits\ of\ \$800|sardana\ ticket\ benefit\ worth\ \$800|sardana\ ticket\ benefits\ worth\ \$800|sardana\ ticket\ benefit\ up\ to\ \$800|sardana\ ticket\ benefits\ up\ to\ \$800|sardana\ ticket\ benefit\ for\ dads|sardana\ ticket\ benefits\ for\ dads|sardana\ ticket\ benefit\ for\ fathers|sardana\ ticket\ benefits\ for\ fathers|sardana\ ticket\ benefits\ for\ parents|sardana\ ticket\ benefit\ for\ crew|sardana\ ticket\ benefits\ for\ crew|sardana\ ticket\ benefit\ for\ aides|sardana\ ticket\ benefits\ for\ aides|sardana\ ticket\ benefit\ for\ temps|sardana\ ticket\ benefits\ for\ temps|sardana\ ticket\ benefit\ for\ helpers|sardana\ ticket\ benefits\ for\ helpers|sardana\ ticket\ benefit\ for\ apprentices|sardana\ ticket\ benefits\ for\ apprentices|sardana\ ticket\ benefit\ for\ applicants|sardana\ ticket\ benefits\ for\ applicants|sardana\ ticket\ benefit\ for\ candidates|sardana\ ticket\ benefits\ for\ candidates|sardana\ ticket\ benefit\ for\ executives|sardana\ ticket\ benefits\ for\ executives|sardana\ ticket\ benefit\ bonus|sardana\ ticket\ benefits\ bonus|sardana\ ticket\ benefit\ grant|sardana\ ticket\ benefits\ grant|sardana\ ticket\ benefit\ points|sardana\ ticket\ benefits\ points|sardana\ ticket\ benefit\ reward|sardana\ ticket\ benefits\ reward|sardana\ ticket\ benefit\ coverage|sardana\ ticket\ benefits\ coverage|sardana\ ticket\ benefit\ fund|sardana\ ticket\ benefits\ fund|sardana\ ticket\ benefit\ support|sardana\ ticket\ benefits\ support|additional\ sardana\ ticket\ benefit|additional\ sardana\ ticket\ benefits|extra\ sardana\ ticket\ benefit|extra\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ \$400|sardana\ ticket\ benefits\ \$400|sardana\ ticket\ benefit\ \$600|sardana\ ticket\ benefits\ \$600|sardana\ ticket\ benefit\ \$800|sardana\ ticket\ benefits\ \$800|sardana\ ticket\ benefit\ \$900|sardana\ ticket\ benefits\ \$900|sardana\ ticket\ benefit\ of\ \$900|sardana\ ticket\ benefits\ of\ \$900|sardana\ ticket\ benefit\ worth\ \$900|sardana\ ticket\ benefits\ worth\ \$900|sardana\ ticket\ benefit\ up\ to\ \$900|sardana\ ticket\ benefits\ up\ to\ \$900|sardana\ ticket\ benefit\ for\ moms|sardana\ ticket\ benefits\ for\ moms|sardana\ ticket\ benefit\ for\ mothers|sardana\ ticket\ benefits\ for\ mothers|sardana\ ticket\ benefit\ for\ kids|sardana\ ticket\ benefits\ for\ kids|sardana\ ticket\ benefit\ for\ children|sardana\ ticket\ benefits\ for\ children|sardana\ ticket\ benefit\ for\ seniors|sardana\ ticket\ benefits\ for\ seniors|sardana\ ticket\ benefit\ for\ retirees|sardana\ ticket\ benefits\ for\ retirees|sardana\ ticket\ benefit\ for\ veterans|sardana\ ticket\ benefits\ for\ veterans|sardana\ ticket\ benefit\ for\ spouses|sardana\ ticket\ benefits\ for\ spouses|sardana\ ticket\ benefit\ for\ partners|sardana\ ticket\ benefits\ for\ partners|sardana\ ticket\ benefit\ for\ families|sardana\ ticket\ benefits\ for\ families|sardana\ ticket\ benefit\ for\ dependents|sardana\ ticket\ benefits\ for\ dependents|sardana\ ticket\ benefit\ card|sardana\ ticket\ benefits\ card|sardana\ ticket\ benefit\ pass|sardana\ ticket\ benefits\ pass|sardana\ ticket\ benefit\ access|sardana\ ticket\ benefits\ access|sardana\ ticket\ benefit\ entry|sardana\ ticket\ benefits\ entry|sardana\ ticket\ benefit\ \$1000|sardana\ ticket\ benefits\ \$1000|sardana\ ticket\ benefit\ worth\ \$1000|sardana\ ticket\ benefits\ worth\ \$1000|sardana\ ticket\ benefit\ up\ to\ \$1000|sardana\ ticket\ benefits\ up\ to\ \$1000|sardana\ ticket\ benefit\ \$125|sardana\ ticket\ benefits\ \$125|sardana\ ticket\ benefit\ \$175|sardana\ ticket\ benefits\ \$175|sardana\ ticket\ benefit\ for\ grandparents|sardana\ ticket\ benefits\ for\ grandparents|sardana\ ticket\ benefit\ for\ toddlers|sardana\ ticket\ benefits\ for\ toddlers|sardana\ ticket\ benefit\ for\ infants|sardana\ ticket\ benefits\ for\ infants|sardana\ ticket\ benefit\ for\ babies|sardana\ ticket\ benefits\ for\ babies|sardana\ ticket\ benefit\ for\ teens|sardana\ ticket\ benefits\ for\ teens|sardana\ ticket\ benefit\ for\ teenagers|sardana\ ticket\ benefits\ for\ teenagers|sardana\ ticket\ benefit\ for\ adults|sardana\ ticket\ benefits\ for\ adults|sardana\ ticket\ benefit\ for\ women|sardana\ ticket\ benefits\ for\ women|sardana\ ticket\ benefit\ for\ men|sardana\ ticket\ benefits\ for\ men|sardana\ ticket\ benefit\ for\ girls|sardana\ ticket\ benefits\ for\ girls|sardana\ ticket\ benefit\ for\ boys|sardana\ ticket\ benefits\ for\ boys|sardana\ ticket\ benefit\ ticket|sardana\ ticket\ benefits\ ticket|sardana\ ticket\ benefits\ voucher|sardana\ ticket\ benefit\ membership|sardana\ ticket\ benefits\ membership|sardana\ ticket\ benefit\ subscription|sardana\ ticket\ benefits\ subscription|sardana\ ticket\ benefit\ \$1500|sardana\ ticket\ benefits\ \$1500|sardana\ ticket\ benefit\ worth\ \$1500|sardana\ ticket\ benefits\ worth\ \$1500|sardana\ ticket\ benefit\ up\ to\ \$1500|sardana\ ticket\ benefits\ up\ to\ \$1500|sardana\ ticket\ benefit\ \$225|sardana\ ticket\ benefits\ \$225|sardana\ ticket\ benefit\ \$275|sardana\ ticket\ benefits\ \$275|sardana\ ticket\ benefit\ is\ included|sardana\ ticket\ benefits\ are\ included|sardana\ ticket\ benefit\ is\ provided|sardana\ ticket\ benefits\ are\ provided|sardana\ ticket\ benefit\ \-\ included|sardana\ ticket\ benefits\ \-\ included|sardana\ ticket\ benefit\ \-\ provided|sardana\ ticket\ benefits\ \-\ provided|a\ monthly\ sardana\ ticket\ benefit|a\ monthly\ sardana\ ticket\ benefits|the\ monthly\ sardana\ ticket\ benefit|sardana\ ticket\ benefit\ per\ month|sardana\ ticket\ benefits\ per\ month|sardana\ ticket\ benefit\ per\ year|sardana\ ticket\ benefits\ per\ year|sardana\ ticket\ benefit\ \(worth\ \$100\)|sardana\ ticket\ benefits\ \(worth\ \$100\)|sardana\ ticket\ benefit\ \&\ more|sardana\ ticket\ benefits\ \&\ more|sardana\ ticket\ benefit\ from\ day\ one|sardana\ ticket\ benefits\ from\ day\ one|sardana\ ticket\ benefit\ for\ every\ employee|sardana\ ticket\ benefits\ for\ every\ employee|sardana\ ticket\ benefit\ for\ each\ employee|sardana\ ticket\ benefits\ for\ each\ employee|sardana\ ticket\ benefit\ for\ every\ worker|sardana\ ticket\ benefits\ for\ every\ worker|sardana\ ticket\ benefit\ for\ each\ worker|sardana\ ticket\ benefits\ for\ each\ worker|sardana\ ticket\ benefit\ for\ employee|sardana\ ticket\ benefits\ for\ employee|sardana\ ticket\ benefit\ for\ worker|sardana\ ticket\ benefits\ for\ worker|sardana\ ticket\ benefit\ for\ all\ the\ staff|sardana\ ticket\ benefits\ for\ all\ the\ staff|sardana\ ticket\ benefit\ for\ all\ the\ employees|sardana\ ticket\ benefits\ for\ all\ the\ employees|sardana\ ticket\ benefit\ perks|sardana\ ticket\ benefits\ perks|sardana\ ticket\ benefit\ weekly|sardana\ ticket\ benefits\ weekly|sardana\ ticket\ benefit\ \$700|sardana\ ticket\ benefits\ \$700|sardana\ ticket\ benefit\ \$500|sardana\ ticket\ benefits\ \$500|sardana\ ticket\ benefit\ worth\ \$950|sardana\ ticket\ benefits\ worth\ \$950|sardana\ ticket\ benefit\ worth\ \$700|sardana\ ticket\ benefits\ worth\ \$700|sardana\ ticket\ benefit\ up\ to\ \$700|sardana\ ticket\ benefits\ up\ to\ \$700|sardana\ ticket\ benefit\ for\ sons|sardana\ ticket\ benefits\ for\ sons|sardana\ ticket\ benefit\ for\ daughters|sardana\ ticket\ benefits\ for\ daughters|sardana\ ticket\ benefit\ for\ siblings|sardana\ ticket\ benefits\ for\ siblings|sardana\ ticket\ benefit\ for\ brothers|sardana\ ticket\ benefits\ for\ brothers|sardana\ ticket\ benefit\ for\ sisters|sardana\ ticket\ benefits\ for\ sisters|sardana\ ticket\ benefit\ for\ husbands|sardana\ ticket\ benefits\ for\ husbands|sardana\ ticket\ benefit\ for\ wives|sardana\ ticket\ benefits\ for\ wives|sardana\ ticket\ benefit\ for\ grandchildren|sardana\ ticket\ benefits\ for\ grandchildren|sardana\ ticket\ benefit\ for\ nieces|sardana\ ticket\ benefits\ for\ nieces|sardana\ ticket\ benefit\ for\ nephews|sardana\ ticket\ benefits\ for\ nephews|sardana\ ticket\ benefit\ for\ uncles|sardana\ ticket\ benefits\ for\ uncles|sardana\ ticket\ benefit\ for\ aunts|sardana\ ticket\ benefits\ for\ aunts|sardana\ ticket\ benefit\ for\ cousins|sardana\ ticket\ benefits\ for\ cousins|sardana\ ticket\ benefit\ wallet|sardana\ ticket\ benefits\ wallet|sardana\ ticket\ benefit\ gift|sardana\ ticket\ benefits\ gift|sardana\ ticket\ benefit\ coupon|sardana\ ticket\ benefits\ coupon|sardana\ ticket\ benefit\ deal|sardana\ ticket\ benefits\ deal|sardana\ ticket\ benefit\ credit\ card|sardana\ ticket\ benefits\ credit\ card|sardana\ ticket\ benefit\ gift\ card|sardana\ ticket\ benefits\ gift\ card|sardana\ ticket\ benefit\ \$2000|sardana\ ticket\ benefits\ \$2000|sardana\ ticket\ benefit\ worth\ \$2000|sardana\ ticket\ benefits\ worth\ \$2000|sardana\ ticket\ benefit\ up\ to\ \$2000|sardana\ ticket\ benefits\ up\ to\ \$2000|sardana\ ticket\ benefit\ \$325|sardana\ ticket\ benefits\ \$325|sardana\ ticket\ benefit\ \$375|sardana\ ticket\ benefits\ \$375|sardana\ ticket\ benefit…|sardana\ ticket\ benefits…|sardana\ ticket\ benefit\ …|sardana\ ticket\ benefits\ …|sardana\ ticket\ benefit\-|sardana\ ticket\ benefits\-|sardana\ ticket\ benefit\ \-|sardana\ ticket\ benefits\ \-|sardana\ ticket\ benefit–|sardana\ ticket\ benefits–|sardana\ ticket\ benefit—|sardana\ ticket\ benefits—|sardana\ ticket\ benefit\ wallet\ for\ employees|sardana\ ticket\ benefits\ wallet\ for\ employees|sardana\ ticket\ benefit\ wallet\ for\ staff|sardana\ ticket\ benefits\ wallet\ for\ staff|sardana\ ticket\ benefit\ for\ in\-laws|sardana\ ticket\ benefits\ for\ in\-laws|sardana\ ticket\ benefit\ for\ stepchildren|sardana\ ticket\ benefits\ for\ stepchildren|sardana\ ticket\ benefit\ for\ stepkids|sardana\ ticket\ benefits\ for\ stepkids|sardana\ ticket\ benefit\ for\ foster\ children|sardana\ ticket\ benefits\ for\ foster\ children|sardana\ ticket\ benefit\ for\ adopted\ children|sardana\ ticket\ benefits\ for\ adopted\ children|sardana\ ticket\ benefit\ for\ godchildren|sardana\ ticket\ benefits\ for\ godchildren|sardana\ ticket\ benefit\ for\ grandsons|sardana\ ticket\ benefits\ for\ grandsons|sardana\ ticket\ benefit\ for\ granddaughters|sardana\ ticket\ benefits\ for\ granddaughters|sardana\ ticket\ benefit\ for\ great\-grandchildren|sardana\ ticket\ benefits\ for\ great\-grandchildren|sardana\ ticket\ benefit\ for\ parents\-in\-law|sardana\ ticket\ benefits\ for\ parents\-in\-law|sardana\ ticket\ benefit\ for\ mothers\-in\-law|sardana\ ticket\ benefits\ for\ mothers\-in\-law|sardana\ ticket\ benefit\ for\ fathers\-in\-law|sardana\ ticket\ benefits\ for\ fathers\-in\-law|sardana\ ticket\ benefit\ for\ sisters\-in\-law|sardana\ ticket\ benefits\ for\ sisters\-in\-law|sardana\ ticket\ benefit\ for\ brothers\-in\-law|sardana\ ticket\ benefits\ for\ brothers\-in\-law|sardana\ ticket\ benefit\ check|sardana\ ticket\ benefits\ check|sardana\ ticket\ benefit\ payout|sardana\ ticket\ benefits\ payout|sardana\ ticket\ benefit\ app|sardana\ ticket\ benefits\ app|sardana\ ticket\ benefit\ portal|sardana\ ticket\ benefits\ portal|sardana\ ticket\ benefit\ account|sardana\ ticket\ benefits\ account|sardana\ ticket\ benefit\ balance|sardana\ ticket\ benefits\ balance|sardana\ ticket\ benefit\ \$2500|sardana\ ticket\ benefits\ \$2500|sardana\ ticket\ benefit\ worth\ \$2500|sardana\ ticket\ benefits\ worth\ \$2500|sardana\ ticket\ benefit\ up\ to\ \$2500|sardana\ ticket\ benefits\ up\ to\ \$2500|sardana\ ticket\ benefit\ \$100|sardana\ ticket\ benefits\ \$100|sardana\ ticket\ benefit\ \$425|sardana\ ticket\ benefits\ \$425|sardana\ ticket\ benefit\ \$475|sardana\ ticket\ benefits\ \$475|sardana\ ticket\ benefit\ each\ month|sardana\ ticket\ benefits\ each\ month|sardana\ ticket\ benefit\ every\ month|sardana\ ticket\ benefits\ every\ month|sardana\ ticket\ benefit\ each\ year|sardana\ ticket\ benefits\ each\ year|sardana\ ticket\ benefit\ every\ year|sardana\ ticket\ benefits\ every\ year|sardana\ ticket\ benefit\ each\ week|sardana\ ticket\ benefits\ each\ week|sardana\ ticket\ benefit\ every\ week|sardana\ ticket\ benefits\ every\ week|sardana\ ticket\ benefit\ each\ day|sardana\ ticket\ benefits\ each\ day|sardana\ ticket\ benefit\ every\ day|sardana\ ticket\ benefits\ every\ day|sardana\ ticket\ benefit\ per\ week|sardana\ ticket\ benefits\ per\ week|sardana\ ticket\ benefit\ per\ day|sardana\ ticket\ benefits\ per\ day|sardana\ ticket\ benefit;|sardana\ ticket\ benefits;|sardana\ ticket\ benefit,|sardana\ ticket\ benefits,|sardana\ ticket\ benefit\ check\ for\ employees|sardana\ ticket\ benefits\ check\ for\ employees|sardana\ ticket\ benefit\ account\ for\ staff|sardana\ ticket\ benefits\ account\ for\ staff|free\ sardana\ ticket\ benefits\ for\ all\ staff|free\ sardana\ ticket\ benefit\ for\ all\ employees|free\ sardana\ ticket\ benefits\ for\ all\ employees|free\ sardana\ ticket\ benefits\ for\ team|free\ sardana\ ticket\ benefit\ for\ volunteers|free\ sardana\ ticket\ benefits\ for\ volunteers|free\ sardana\ ticket\ benefit\ for\ workers|free\ sardana\ ticket\ benefits\ for\ workers|free\ sardana\ ticket\ benefit\ for\ everyone|free\ sardana\ ticket\ benefits\ for\ everyone|free\ sardana\ ticket\ benefit\ for\ team\ members|free\ sardana\ ticket\ benefits\ for\ team\ members|free\ sardana\ ticket\ benefit\ for\ colleagues|free\ sardana\ ticket\ benefits\ for\ colleagues|includes\ sardana\ ticket\ benefit\ for\ staff|includes\ sardana\ ticket\ benefits\ for\ staff|includes\ sardana\ ticket\ benefit\ for\ employees|includes\ sardana\ ticket\ benefits\ for\ employees|includes\ sardana\ ticket\ benefit\ for\ all\ staff|includes\ sardana\ ticket\ benefits\ for\ all\ staff|includes\ sardana\ ticket\ benefit\ for\ all\ employees|includes\ sardana\ ticket\ benefits\ for\ all\ employees|includes\ sardana\ ticket\ benefit\ for\ team|includes\ sardana\ ticket\ benefits\ for\ team|includes\ sardana\ ticket\ benefit\ for\ volunteers|includes\ sardana\ ticket\ benefits\ for\ volunteers|includes\ sardana\ ticket\ benefit\ for\ workers|includes\ sardana\ ticket\ benefits\ for\ workers|includes\ sardana\ ticket\ benefit\ for\ everyone|includes\ sardana\ ticket\ benefits\ for\ everyone|includes\ sardana\ ticket\ benefit\ for\ team\ members|includes\ sardana\ ticket\ benefits\ for\ team\ members|includes\ sardana\ ticket\ benefit\ for\ colleagues|includes\ sardana\ ticket\ benefits\ for\ colleagues|with\ sardana\ ticket\ benefit\ for\ staff|with\ sardana\ ticket\ benefits\ for\ staff|with\ sardana\ ticket\ benefit\ for\ employees|with\ sardana\ ticket\ benefits\ for\ employees|with\ sardana\ ticket\ benefit\ for\ all\ staff|with\ sardana\ ticket\ benefits\ for\ all\ staff|with\ sardana\ ticket\ benefit\ for\ all\ employees|with\ sardana\ ticket\ benefits\ for\ all\ employees|with\ sardana\ ticket\ benefit\ for\ team|with\ sardana\ ticket\ benefits\ for\ team|with\ sardana\ ticket\ benefit\ for\ volunteers|with\ sardana\ ticket\ benefits\ for\ volunteers|with\ sardana\ ticket\ benefit\ for\ workers|with\ sardana\ ticket\ benefits\ for\ workers|with\ sardana\ ticket\ benefit\ for\ everyone|with\ sardana\ ticket\ benefits\ for\ everyone|with\ sardana\ ticket\ benefit\ for\ team\ members|with\ sardana\ ticket\ benefits\ for\ team\ members|with\ sardana\ ticket\ benefit\ for\ colleagues|with\ sardana\ ticket\ benefits\ for\ colleagues|our\ sardana\ ticket\ benefits\ for\ employees|our\ sardana\ ticket\ benefit\ for\ all\ staff|our\ sardana\ ticket\ benefits\ for\ all\ staff|our\ sardana\ ticket\ benefit\ for\ all\ employees|our\ sardana\ ticket\ benefits\ for\ all\ employees|our\ sardana\ ticket\ benefits\ for\ team|our\ sardana\ ticket\ benefit\ for\ volunteers|our\ sardana\ ticket\ benefits\ for\ volunteers|our\ sardana\ ticket\ benefit\ for\ workers|our\ sardana\ ticket\ benefits\ for\ workers|our\ sardana\ ticket\ benefit\ for\ everyone|our\ sardana\ ticket\ benefits\ for\ everyone|our\ sardana\ ticket\ benefit\ for\ team\ members|our\ sardana\ ticket\ benefits\ for\ team\ members|our\ sardana\ ticket\ benefit\ for\ colleagues|our\ sardana\ ticket\ benefits\ for\ colleagues|your\ sardana\ ticket\ benefits\ for\ staff|your\ sardana\ ticket\ benefit\ for\ employees|your\ sardana\ ticket\ benefits\ for\ employees|your\ sardana\ ticket\ benefit\ for\ all\ staff|your\ sardana\ ticket\ benefits\ for\ all\ staff|your\ sardana\ ticket\ benefit\ for\ all\ employees|your\ sardana\ ticket\ benefits\ for\ all\ employees|your\ sardana\ ticket\ benefit\ for\ team|your\ sardana\ ticket\ benefits\ for\ team|your\ sardana\ ticket\ benefit\ for\ volunteers|your\ sardana\ ticket\ benefits\ for\ volunteers|your\ sardana\ ticket\ benefit\ for\ workers|your\ sardana\ ticket\ benefits\ for\ workers|your\ sardana\ ticket\ benefit\ for\ everyone|your\ sardana\ ticket\ benefits\ for\ everyone|your\ sardana\ ticket\ benefit\ for\ team\ members|your\ sardana\ ticket\ benefits\ for\ team\ members|your\ sardana\ ticket\ benefit\ for\ colleagues|your\ sardana\ ticket\ benefits\ for\ colleagues|sardana\ ticket\ benefit\ for\ widows|sardana\ ticket\ benefits\ for\ widows|sardana\ ticket\ benefit\ for\ widowers|sardana\ ticket\ benefits\ for\ widowers|sardana\ ticket\ benefit\ for\ orphans|sardana\ ticket\ benefits\ for\ orphans|sardana\ ticket\ benefit\ for\ foster\ parents|sardana\ ticket\ benefits\ for\ foster\ parents|sardana\ ticket\ benefit\ for\ single\ parents|sardana\ ticket\ benefits\ for\ single\ parents|sardana\ ticket\ benefit\ for\ new\ parents|sardana\ ticket\ benefits\ for\ new\ parents|sardana\ ticket\ benefit\ for\ expecting\ mothers|sardana\ ticket\ benefits\ for\ expecting\ mothers|sardana\ ticket\ benefit\ for\ pregnant\ women|sardana\ ticket\ benefits\ for\ pregnant\ women|sardana\ ticket\ benefit\ helpline|sardana\ ticket\ benefits\ helpline|sardana\ ticket\ benefit\ hotline|sardana\ ticket\ benefits\ hotline|sardana\ ticket\ benefit\ center|sardana\ ticket\ benefits\ center|sardana\ ticket\ benefit\ centre|sardana\ ticket\ benefits\ centre|sardana\ ticket\ benefit\ office|sardana\ ticket\ benefits\ office|sardana\ ticket\ benefit\ desk|sardana\ ticket\ benefits\ desk|sardana\ ticket\ benefit\ line|sardana\ ticket\ benefits\ line|sardana\ ticket\ benefit\ \$3000|sardana\ ticket\ benefits\ \$3000|sardana\ ticket\ benefit\ worth\ \$3000|sardana\ ticket\ benefits\ worth\ \$3000|sardana\ ticket\ benefit\ up\ to\ \$3000|sardana\ ticket\ benefits\ up\ to\ \$3000|sardana\ ticket\ benefit\ \$525|sardana\ ticket\ benefits\ \$525|sardana\ ticket\ benefit\ \$575|sardana\ ticket\ benefits\ \$575|sardana\ ticket\ benefit\ twice\ a\ month|sardana\ ticket\ benefits\ twice\ a\ month|sardana\ ticket\ benefit\ twice\ a\ year|sardana\ ticket\ benefits\ twice\ a\ year|sardana\ ticket\ benefit\ once\ a\ month|sardana\ ticket\ benefits\ once\ a\ month|sardana\ ticket\ benefit\ once\ a\ year|sardana\ ticket\ benefits\ once\ a\ year|sardana\ ticket\ benefit\.\.|sardana\ ticket\ benefits\.\.|free\ sardana\-ticket\ benefit|free\ sardana\-ticket\ benefits|includes\ sardana\-ticket\ benefit|includes\ sardana\-ticket\ benefits|with\ sardana\-ticket\ benefit|with\ sardana\-ticket\ benefits|our\ sardana\-ticket\ benefit|our\ sardana\-ticket\ benefits|your\ sardana\-ticket\ benefit|your\ sardana\-ticket\ benefits|a\ sardana\-ticket\ benefits|the\ sardana\-ticket\ benefit|monthly\ sardana\-ticket\ benefit|monthly\ sardana\-ticket\ benefits|annual\ sardana\-ticket\ benefit|annual\ sardana\-ticket\ benefits|generous\ sardana\-ticket\ benefit|generous\ sardana\-ticket\ benefits|paid\ sardana\-ticket\ benefit|paid\ sardana\-ticket\ benefits|sardana\-ticket\ benefits\ for\ employees|sardana\-ticket\ benefits\ for\ all\ staff|sardana\-ticket\ benefits\ for\ all\ employees|sardana\-ticket\ benefits\ for\ team|sardana\-ticket\ benefit\ for\ volunteers|sardana\-ticket\ benefits\ for\ volunteers|sardana\-ticket\ benefit\ for\ workers|sardana\-ticket\ benefits\ for\ workers|sardana\-ticket\ benefit\ for\ everyone|sardana\-ticket\ benefits\ for\ everyone|sardana\-ticket\ benefit\ for\ team\ members|sardana\-ticket\ benefits\ for\ team\ members|sardana\-ticket\ benefit\ for\ colleagues|sardana\-ticket\ benefits\ for\ colleagues|sardana\-ticket\ benefit\ for\ contractors|sardana\-ticket\ benefits\ for\ contractors|sardana\-ticket\ benefit\ for\ interns|sardana\-ticket\ benefits\ for\ interns|sardana\-ticket\ benefit\ package|sardana\-ticket\ benefits\ package|sardana\-ticket\ benefit\ scheme|sardana\-ticket\ benefits\ scheme|sardana\-ticket\ benefit\ policy|sardana\-ticket\ benefits\ policy|sardana\-ticket\ benefit\ perk|sardana\-ticket\ benefits\ perk|sardana\-ticket\ benefit\ options|sardana\-ticket\ benefits\ options|sardana\ ticket\ benefit\ \$3500|sardana\ ticket\ benefits\ \$3500|sardana\ ticket\ benefit\ worth\ \$3500|sardana\ ticket\ benefits\ worth\ \$3500|sardana\ ticket\ benefit\ up\ to\ \$3500|sardana\ ticket\ benefits\ up\ to\ \$3500|sardana\ ticket\ benefit\ \$625|sardana\ ticket\ benefits\ \$625|sardana\ ticket\ benefit\ \$675|sardana\ ticket\ benefits\ \$675|sardana\ ticket\ benefit\ for\ stepparents|sardana\ ticket\ benefits\ for\ stepparents|sardana\ ticket\ benefit\ for\ stepmothers|sardana\ ticket\ benefits\ for\ stepmothers|sardana\ ticket\ benefit\ for\ stepfathers|sardana\ ticket\ benefits\ for\ stepfathers|sardana\ ticket\ benefit\ for\ godparents|sardana\ ticket\ benefits\ for\ godparents|sardana\ ticket\ benefit\ for\ godmothers|sardana\ ticket\ benefits\ for\ godmothers|sardana\ ticket\ benefit\ for\ godfathers|sardana\ ticket\ benefits\ for\ godfathers|sardana\ ticket\ benefit\ for\ boyfriends|sardana\ ticket\ benefits\ for\ boyfriends|sardana\ ticket\ benefit\ for\ girlfriends|sardana\ ticket\ benefits\ for\ girlfriends|sardana\ ticket\ benefit\ marketplace|sardana\ ticket\ benefits\ marketplace|sardana\ ticket\ benefit\ store|sardana\ ticket\ benefits\ store|sardana\ ticket\ benefit\ shop|sardana\ ticket\ benefits\ shop|sardana\ ticket\ benefit\ catalog|sardana\ ticket\ benefits\ catalog|sardana\ ticket\ benefit\ catalogue|sardana\ ticket\ benefits\ catalogue|sardana\ ticket\ benefit\ directory|sardana\ ticket\ benefits\ directory|sardana\ ticket\ benefit\ guide|sardana\ ticket\ benefits\ guide|sardana\ ticket\ benefit\ handbook|sardana\ ticket\ benefits\ handbook|sardana\ ticket\ benefit\ every\ other\ month|sardana\ ticket\ benefits\ every\ other\ month|sardana\ ticket\ benefit\ every\ other\ year|sardana\ ticket\ benefits\ every\ other\ year|sardana\ ticket\ benefit\ every\ other\ week|sardana\ ticket\ benefits\ every\ other\ week|sardana\ ticket\ benefit\ twice\ weekly|sardana\ ticket\ benefits\ twice\ weekly|sardana\ ticket\ benefit\ twice\ monthly|sardana\ ticket\ benefits\ twice\ monthly|sardana\ ticket\ benefit\ twice\ yearly|sardana\ ticket\ benefits\ twice\ yearly|sardana\ ticket\ benefit\ once\ weekly|sardana\ ticket\ benefits\ once\ weekly|sardana\ ticket\ benefits\.\.\.|"sardana\ ticket\ benefit"|"sardana\ ticket\ benefits"|'sardana\ ticket\ benefit'|'sardana\ ticket\ benefits'|“sardana\ ticket\ benefit”|“sardana\ ticket\ benefits”|‘sardana\ ticket\ benefit’|‘sardana\ ticket\ benefits’|\[sardana\ ticket\ benefit\]|\[sardana\ ticket\ benefits\]|\{sardana\ ticket\ benefit\}|\{sardana\ ticket\ benefits\}|«sardana\ ticket\ benefit»|«sardana\ ticket\ benefits»|\(sardana\ ticket\ benefit|\(sardana\ ticket\ benefits|\[sardana\ ticket\ benefit|\[sardana\ ticket\ benefits|sardana​\ ticket\ benefit|sardana​\ ticket\ benefits|sardana\ ticket\ bene​fit|sardana\ ticket\ bene​fits|sardana‌\ ticket\ benefit|sardana‌\ ticket\ benefits|sardana\ ticket\ bene‌fit|sardana\ ticket\ bene‌fits|sardana‍\ ticket\ benefit|sardana‍\ ticket\ benefits|sardana\ ticket\ bene‍fit|sardana\ ticket\ bene‍fits|sardana­\ ticket\ benefit|sardana­\ ticket\ benefits|sardana\ ticket\ bene­fit|sardana\ ticket\ bene­fits|sardana⁠\ ticket\ benefit|sardana⁠\ ticket\ benefits|sardana\ ticket\ bene⁠fit|sardana\ ticket\ bene⁠fits|sardana﻿\ ticket\ benefit|sardana﻿\ ticket\ benefits|sardana\ ticket\ bene﻿fit|sardana\ ticket\ bene﻿fits|sardana\ ticket\ benefit\ \&\ perks|sardana\ ticket\ benefits\ \&\ perks|sardana\ ticket\ benefit\ \+\ perks|sardana\ ticket\ benefits\ \+\ perks|sardana\ ticket\ benefit\ \&\ benefits|sardana\ ticket\ benefits\ \&\ benefits|sardana\ ticket\ benefit\ \+\ benefits|sardana\ ticket\ benefits\ \+\ benefits|sardana\ ticket\ benefit\ \&\ extras|sardana\ ticket\ benefits\ \&\ extras|sardana\ ticket\ benefit\ \+\ extras|sardana\ ticket\ benefits\ \+\ extras|plus\ sardana\ ticket\ benefit|plus\ sardana\ ticket\ benefits|plus\ sardana\ ticket\ benefit\ program|plus\ sardana\ ticket\ benefits\ program|also\ sardana\ ticket\ benefit|also\ sardana\ ticket\ benefits|also\ sardana\ ticket\ benefit\ program|also\ sardana\ ticket\ benefits\ program|our\ sardana\ ticket\ benefit\ scheme|our\ sardana\ ticket\ benefits\ scheme|our\ sardana\ ticket\ benefit\ perk|our\ sardana\ ticket\ benefits\ perk|your\ sardana\ ticket\ benefits\ program|your\ sardana\ ticket\ benefits\ plan|your\ sardana\ ticket\ benefit\ package|your\ sardana\ ticket\ benefits\ package|your\ sardana\ ticket\ benefit\ scheme|your\ sardana\ ticket\ benefits\ scheme|your\ sardana\ ticket\ benefit\ perk|your\ sardana\ ticket\ benefits\ perk|the\ sardana\ ticket\ benefits\ program|the\ sardana\ ticket\ benefits\ scheme|the\ sardana\ ticket\ benefits\ perk|a\ sardana\ ticket\ benefits\ scheme|a\ sardana\ ticket\ benefits\ perk|free\ sardana\ ticket\ benefit\ package|free\ sardana\ ticket\ benefits\ package|free\ sardana\ ticket\ benefit\ scheme|free\ sardana\ ticket\ benefits\ scheme|free\ sardana\ ticket\ benefit\ perk|free\ sardana\ ticket\ benefits\ perk|staff\ sardana\ ticket\ benefits\ program|staff\ sardana\ ticket\ benefit\ plan|staff\ sardana\ ticket\ benefits\ plan|staff\ sardana\ ticket\ benefit\ package|staff\ sardana\ ticket\ benefits\ package|staff\ sardana\ ticket\ benefit\ scheme|staff\ sardana\ ticket\ benefits\ scheme|staff\ sardana\ ticket\ benefit\ perk|staff\ sardana\ ticket\ benefits\ perk|employee\ sardana\ ticket\ benefits\ plan|employee\ sardana\ ticket\ benefit\ package|employee\ sardana\ ticket\ benefits\ package|employee\ sardana\ ticket\ benefit\ scheme|employee\ sardana\ ticket\ benefits\ scheme|employee\ sardana\ ticket\ benefit\ perk|employee\ sardana\ ticket\ benefits\ perk|monthly\ sardana\ ticket\ benefit\ scheme|monthly\ sardana\ ticket\ benefits\ scheme|monthly\ sardana\ ticket\ benefit\ perk|monthly\ sardana\ ticket\ benefits\ perk|annual\ sardana\ ticket\ benefits\ program|annual\ sardana\ ticket\ benefits\ plan|annual\ sardana\ ticket\ benefits\ package|annual\ sardana\ ticket\ benefit\ scheme|annual\ sardana\ ticket\ benefits\ scheme|annual\ sardana\ ticket\ benefit\ perk|annual\ sardana\ ticket\ benefits\ perk|generous\ sardana\ ticket\ benefits\ plan|generous\ sardana\ ticket\ benefits\ package|generous\ sardana\ ticket\ benefit\ scheme|generous\ sardana\ ticket\ benefits\ scheme|generous\ sardana\ ticket\ benefit\ perk|generous\ sardana\ ticket\ benefits\ perk|paid\ sardana\ ticket\ benefit\ program|paid\ sardana\ ticket\ benefits\ program|paid\ sardana\ ticket\ benefit\ plan|paid\ sardana\ ticket\ benefits\ plan|paid\ sardana\ ticket\ benefit\ package|paid\ sardana\ ticket\ benefits\ package|paid\ sardana\ ticket\ benefit\ scheme|paid\ sardana\ ticket\ benefits\ scheme|paid\ sardana\ ticket\ benefit\ perk|paid\ sardana\ ticket\ benefits\ perk|includes\ sardana\ ticket\ benefits\ program|includes\ sardana\ ticket\ benefit\ plan|includes\ sardana\ ticket\ benefits\ plan|includes\ sardana\ ticket\ benefit\ package|includes\ sardana\ ticket\ benefits\ package|includes\ sardana\ ticket\ benefit\ scheme|includes\ sardana\ ticket\ benefits\ scheme|includes\ sardana\ ticket\ benefit\ perk|includes\ sardana\ ticket\ benefits\ perk|with\ sardana\ ticket\ benefit\ program|with\ sardana\ ticket\ benefits\ program|with\ sardana\ ticket\ benefit\ plan|with\ sardana\ ticket\ benefits\ plan|with\ sardana\ ticket\ benefit\ package|with\ sardana\ ticket\ benefits\ package|with\ sardana\ ticket\ benefit\ scheme|with\ sardana\ ticket\ benefits\ scheme|with\ sardana\ ticket\ benefit\ perk|with\ sardana\ ticket\ benefits\ perk|sardana\ ticket\ benefit\ for\ fiances|sardana\ ticket\ benefits\ for\ fiances|sardana\ ticket\ benefit\ for\ fiancees|sardana\ ticket\ benefits\ for\ fiancees|sardana\ ticket\ benefit\ for\ roommates|sardana\ ticket\ benefits\ for\ roommates|sardana\ ticket\ benefit\ for\ housemates|sardana\ ticket\ benefits\ for\ housemates|sardana\ ticket\ benefit\ for\ neighbors|sardana\ ticket\ benefits\ for\ neighbors|sardana\ ticket\ benefit\ for\ neighbours|sardana\ ticket\ benefits\ for\ neighbours|sardana\ ticket\ benefit\ for\ guests|sardana\ ticket\ benefits\ for\ guests|sardana\ ticket\ benefit\ for\ visitors|sardana\ ticket\ benefits\ for\ visitors|sardana\ ticket\ benefit\ lounge|sardana\ ticket\ benefits\ lounge|sardana\ ticket\ benefit\ room|sardana\ ticket\ benefits\ room|sardana\ ticket\ benefit\ space|sardana\ ticket\ benefits\ space|sardana\ ticket\ benefit\ area|sardana\ ticket\ benefits\ area|sardana\ ticket\ benefit\ zone|sardana\ ticket\ benefits\ zone|sardana\ ticket\ benefit\ corner|sardana\ ticket\ benefits\ corner|sardana\ ticket\ benefit\ hub|sardana\ ticket\ benefits\ hub|sardana\ ticket\ benefit\ club|sardana\ ticket\ benefits\ club|sardana\ ticket\ benefit\ \$4000|sardana\ ticket\ benefits\ \$4000|sardana\ ticket\ benefit\ worth\ \$4000|sardana\ ticket\ benefits\ worth\ \$4000|sardana\ ticket\ benefit\ up\ to\ \$4000|sardana\ ticket\ benefits\ up\ to\ \$4000|sardana\ ticket\ benefit\ \$725|sardana\ ticket\ benefits\ \$725|sardana\ ticket\ benefit\ \$775|sardana\ ticket\ benefits\ \$775|sardana\ ticket\ benefit\ every\ fortnight|sardana\ ticket\ benefits\ every\ fortnight|sardana\ ticket\ benefit\ fortnightly|sardana\ ticket\ benefits\ fortnightly|sardana\ ticket\ benefit\ biweekly|sardana\ ticket\ benefits\ biweekly|sardana\ ticket\ benefit\ every\ two\ weeks|sardana\ ticket\ benefits\ every\ two\ weeks|sardana\ ticket\ benefit\ every\ two\ months|sardana\ ticket\ benefits\ every\ two\ months|sardana\ ticket\ benefit\~|sardana\ ticket\ benefits\~|sardana\ ticket\ benefit\*|sardana\ ticket\ benefits\*|sardana\ ticket\ benefit\ for\ landlords|sardana\ ticket\ benefits\ for\ landlords|sardana\ ticket\ benefit\ for\ landladies|sardana\ ticket\ benefits\ for\ landladies|sardana\ ticket\ benefit\ for\ tenants|sardana\ ticket\ benefits\ for\ tenants|sardana\ ticket\ benefit\ for\ renters|sardana\ ticket\ benefits\ for\ renters|sardana\ ticket\ benefit\ for\ homeowners|sardana\ ticket\ benefits\ for\ homeowners|sardana\ ticket\ benefit\ for\ residents|sardana\ ticket\ benefits\ for\ residents|sardana\ ticket\ benefit\ for\ occupants|sardana\ ticket\ benefits\ for\ occupants|sardana\ ticket\ benefit\ for\ dwellers|sardana\ ticket\ benefits\ for\ dwellers|sardana\ ticket\ benefit\ for\ lodgers|sardana\ ticket\ benefits\ for\ lodgers|sardana\ ticket\ benefit\ for\ boarders|sardana\ ticket\ benefits\ for\ boarders|sardana\ ticket\ benefit\ arena|sardana\ ticket\ benefits\ arena|sardana\ ticket\ benefit\ stadium|sardana\ ticket\ benefits\ stadium|sardana\ ticket\ benefit\ venue|sardana\ ticket\ benefits\ venue|sardana\ ticket\ benefit\ campus|sardana\ ticket\ benefits\ campus|sardana\ ticket\ benefit\ facility|sardana\ ticket\ benefits\ facility|sardana\ ticket\ benefit\ complex|sardana\ ticket\ benefits\ complex|sardana\ ticket\ benefit\ pavilion|sardana\ ticket\ benefits\ pavilion|sardana\ ticket\ benefit\ terrace|sardana\ ticket\ benefits\ terrace|sardana\ ticket\ benefit\ balcony|sardana\ ticket\ benefits\ balcony|sardana\ ticket\ benefit\ deck|sardana\ ticket\ benefits\ deck|sardana\ ticket\ benefit\ patio|sardana\ ticket\ benefits\ patio|sardana\ ticket\ benefit\ \$4500|sardana\ ticket\ benefits\ \$4500|sardana\ ticket\ benefit\ worth\ \$4500|sardana\ ticket\ benefits\ worth\ \$4500|sardana\ ticket\ benefit\ up\ to\ \$4500|sardana\ ticket\ benefits\ up\ to\ \$4500|sardana\ ticket\ benefit\ \$825|sardana\ ticket\ benefits\ \$825|sardana\ ticket\ benefit\ \$875|sardana\ ticket\ benefits\ \$875|sardana\ ticket\ benefit\ each\ quarter|sardana\ ticket\ benefits\ each\ quarter|sardana\ ticket\ benefit\ per\ quarter|sardana\ ticket\ benefits\ per\ quarter|sardana\ ticket\ benefit\ every\ semester|sardana\ ticket\ benefits\ every\ semester|sardana\ ticket\ benefit\ each\ semester|sardana\ ticket\ benefits\ each\ semester|sardana\ ticket\ benefit\ per\ semester|sardana\ ticket\ benefits\ per\ semester|sardana\ ticket\ benefit\ every\ trimester|sardana\ ticket\ benefits\ every\ trimester|sardana\ ticket\ benefit\^|sardana\ ticket\ benefits\^|sardana\ ticket\ benefit\#|sardana\ ticket\ benefits\#|sardana\ ticket\ benefit@|sardana\ ticket\ benefits@|•sardana\ ticket\ benefit|•sardana\ ticket\ benefits|\*\ sardana\ ticket\ benefit|\*\ sardana\ ticket\ benefits|>\ sardana\ ticket\ benefit|>\ sardana\ ticket\ benefits|—\ sardana\ ticket\ benefit|—\ sardana\ ticket\ benefits|–\ sardana\ ticket\ benefit|–\ sardana\ ticket\ benefits|enjoy\ sardana\ ticket\ benefit|enjoy\ sardana\ ticket\ benefits|enjoy\ sardana\ ticket\ benefit\ program|enjoy\ sardana\ ticket\ benefits\ program|get\ sardana\ ticket\ benefit|get\ sardana\ ticket\ benefits|get\ sardana\ ticket\ benefit\ program|get\ sardana\ ticket\ benefits\ program|receive\ sardana\ ticket\ benefit|receive\ sardana\ ticket\ benefits|receive\ sardana\ ticket\ benefit\ program|receive\ sardana\ ticket\ benefits\ program|offering\ sardana\ ticket\ benefit|offering\ sardana\ ticket\ benefits|offering\ sardana\ ticket\ benefit\ program|offering\ sardana\ ticket\ benefits\ program|providing\ sardana\ ticket\ benefit|providing\ sardana\ ticket\ benefits|providing\ sardana\ ticket\ benefit\ program|providing\ sardana\ ticket\ benefits\ program|featuring\ sardana\ ticket\ benefit|featuring\ sardana\ ticket\ benefits|featuring\ sardana\ ticket\ benefit\ program|featuring\ sardana\ ticket\ benefits\ program|sardana\ ticket\ benefit\ \&\ rewards|sardana\ ticket\ benefits\ \&\ rewards|sardana\ ticket\ benefit\ \+\ rewards|sardana\ ticket\ benefits\ \+\ rewards|sardana\ ticket\ benefit\ \&\ savings|sardana\ ticket\ benefits\ \&\ savings|sardana\ ticket\ benefit\ \+\ savings|sardana\ ticket\ benefits\ \+\ savings|sardana\ ticket\ benefit\ \&\ discounts|sardana\ ticket\ benefits\ \&\ discounts|sardana\ ticket\ benefit\ \+\ discounts|sardana\ ticket\ benefits\ \+\ discounts|‹sardana\ ticket\ benefit›|‹sardana\ ticket\ benefits›|„sardana\ ticket\ benefit“|„sardana\ ticket\ benefits“|〈sardana\ ticket\ benefit〉|〈sardana\ ticket\ benefits〉|​sardana\ ticket\ benefit|​sardana\ ticket\ benefits|sardana\ ticket\ benefit​|sardana\ ticket\ benefits​|⁠sardana\ ticket\ benefit|⁠sardana\ ticket\ benefits|sardana\ ticket\ benefit⁠|sardana\ ticket\ benefits⁠|﻿sardana\ ticket\ benefit|﻿sardana\ ticket\ benefits|sardana\ ticket\ benefit﻿|sardana\ ticket\ benefits﻿|great\ sardana\ ticket\ benefit|great\ sardana\ ticket\ benefits|great\ sardana\ ticket\ benefit\ program|discounted\ sardana\ ticket\ benefit|discounted\ sardana\ ticket\ benefits|discounted\ sardana\ ticket\ benefit\ program|employer\-paid\ sardana\ ticket\ benefit|employer\-paid\ sardana\ ticket\ benefits|employer\-paid\ sardana\ ticket\ benefit\ program|company\-paid\ sardana\ ticket\ benefit|company\-paid\ sardana\ ticket\ benefits|company\-paid\ sardana\ ticket\ benefit\ program|exclusive\ sardana\ ticket\ benefit|exclusive\ sardana\ ticket\ benefits|exclusive\ sardana\ ticket\ benefit\ program|premium\ sardana\ ticket\ benefit|premium\ sardana\ ticket\ benefits|premium\ sardana\ ticket\ benefit\ program|sardana\ ticket\ benefit\ after\ probation|sardana\ ticket\ benefits\ after\ probation|sardana\ ticket\ benefit\ for\ part\-time\ employees|sardana\ ticket\ benefits\ for\ part\-time\ employees|sardana\ ticket\ benefit\ for\ full\-time\ employees|sardana\ ticket\ benefits\ for\ full\-time\ employees|sardana\ ticket\ benefit\?\?|sardana\ ticket\ benefits\?\?|sardana\ ticket\ benefits!\?|sardana\ ticket\ benefit\ for\ customers|sardana\ ticket\ benefits\ for\ customers|sardana\ ticket\ benefit\ for\ clients|sardana\ ticket\ benefits\ for\ clients|sardana\ ticket\ benefits\ for\ members|sardana\ ticket\ benefit\ for\ subscribers|sardana\ ticket\ benefits\ for\ subscribers|sardana\ ticket\ benefit\ for\ patrons|sardana\ ticket\ benefits\ for\ patrons|sardana\ ticket\ benefit\ for\ shoppers|sardana\ ticket\ benefits\ for\ shoppers|sardana\ ticket\ benefit\ for\ buyers|sardana\ ticket\ benefits\ for\ buyers|sardana\ ticket\ benefit\ for\ users|sardana\ ticket\ benefits\ for\ users|sardana\ ticket\ benefit\ studio|sardana\ ticket\ benefits\ studio|sardana\ ticket\ benefit\ gymnasium|sardana\ ticket\ benefits\ gymnasium|sardana\ ticket\ benefit\ courtyard|sardana\ ticket\ benefits\ courtyard|sardana\ ticket\ benefit\ garden|sardana\ ticket\ benefits\ garden|sardana\ ticket\ benefit\ rooftop|sardana\ ticket\ benefits\ rooftop|sardana\ ticket\ benefit\ clubhouse|sardana\ ticket\ benefits\ clubhouse|sardana\ ticket\ benefit\ lodge|sardana\ ticket\ benefits\ lodge|sardana\ ticket\ benefit\ resort|sardana\ ticket\ benefits\ resort|sardana\ ticket\ benefit\ \$5000|sardana\ ticket\ benefits\ \$5000|sardana\ ticket\ benefit\ worth\ \$5000|sardana\ ticket\ benefits\ worth\ \$5000|sardana\ ticket\ benefit\ up\ to\ \$5000|sardana\ ticket\ benefits\ up\ to\ \$5000|sardana\ ticket\ benefit\ \$925|sardana\ ticket\ benefits\ \$925|sardana\ ticket\ benefit\ \$975|sardana\ ticket\ benefits\ \$975|sardana\ ticket\ benefit\ per\ annum|sardana\ ticket\ benefits\ per\ annum|sardana\ ticket\ benefit\ each\ trimester|sardana\ ticket\ benefits\ each\ trimester|sardana\ ticket\ benefit\ per\ trimester|sardana\ ticket\ benefits\ per\ trimester|sardana\ ticket\ benefit\ every\ academic\ year|sardana\ ticket\ benefits\ every\ academic\ year|sardana\ ticket\ benefit\ each\ academic\ year|sardana\ ticket\ benefits\ each\ academic\ year|claim\ sardana\ ticket\ benefit|claim\ sardana\ ticket\ benefits|redeem\ sardana\ ticket\ benefit|redeem\ sardana\ ticket\ benefits|unlock\ sardana\ ticket\ benefit|unlock\ sardana\ ticket\ benefits|access\ sardana\ ticket\ benefit|access\ sardana\ ticket\ benefits|explore\ sardana\ ticket\ benefit|explore\ sardana\ ticket\ benefits|discover\ sardana\ ticket\ benefit|discover\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ \&\ bonuses|sardana\ ticket\ benefits\ \&\ bonuses|sardana\ ticket\ benefit\ \+\ bonuses|sardana\ ticket\ benefits\ \+\ bonuses|sardana\ ticket\ benefit\ \&\ offers|sardana\ ticket\ benefits\ \&\ offers|sardana\ ticket\ benefit\ \+\ offers|sardana\ ticket\ benefits\ \+\ offers|sardana\ ticket\ benefit\ \&\ deals|sardana\ ticket\ benefits\ \&\ deals|sardana\ ticket\ benefit\ \+\ deals|sardana\ ticket\ benefits\ \+\ deals|《sardana\ ticket\ benefit》|《sardana\ ticket\ benefits》|「sardana\ ticket\ benefit」|「sardana\ ticket\ benefits」|【sardana\ ticket\ benefit】|【sardana\ ticket\ benefits】|sardana\ ticket\ benefit%|sardana\ ticket\ benefits%|amazing\ sardana\ ticket\ benefit|amazing\ sardana\ ticket\ benefits|amazing\ sardana\ ticket\ benefit\ program|wonderful\ sardana\ ticket\ benefit|wonderful\ sardana\ ticket\ benefits|wonderful\ sardana\ ticket\ benefit\ program|outstanding\ sardana\ ticket\ benefit|outstanding\ sardana\ ticket\ benefits|outstanding\ sardana\ ticket\ benefit\ program|exceptional\ sardana\ ticket\ benefit|exceptional\ sardana\ ticket\ benefits|exceptional\ sardana\ ticket\ benefit\ program|special\ sardana\ ticket\ benefit|special\ sardana\ ticket\ benefits|special\ sardana\ ticket\ benefit\ program|unique\ sardana\ ticket\ benefit|unique\ sardana\ ticket\ benefits|unique\ sardana\ ticket\ benefit\ program|\$200\ sardana\ ticket\ benefit|\$200\ sardana\ ticket\ benefits|\$500\ sardana\ ticket\ benefit|\$500\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ up\ to\ \$500|sardana\ ticket\ benefits\ up\ to\ \$500|sardana\ ticket\ benefit\ on\ fridays|sardana\ ticket\ benefits\ on\ fridays|sardana\ ticket\ benefit\ on\ weekends|sardana\ ticket\ benefits\ on\ weekends|sardana\ ticket\ benefit\ every\ friday|sardana\ ticket\ benefit\ each\ friday|sardana\ ticket\ benefit\ for\ athletes|sardana\ ticket\ benefits\ for\ athletes|sardana\ ticket\ benefit\ for\ players|sardana\ ticket\ benefits\ for\ players|sardana\ ticket\ benefit\ for\ coaches|sardana\ ticket\ benefits\ for\ coaches|sardana\ ticket\ benefit\ for\ referees|sardana\ ticket\ benefits\ for\ referees|sardana\ ticket\ benefit\ for\ spectators|sardana\ ticket\ benefits\ for\ spectators|sardana\ ticket\ benefit\ for\ fans|sardana\ ticket\ benefits\ for\ fans|sardana\ ticket\ benefit\ for\ supporters|sardana\ ticket\ benefits\ for\ supporters|sardana\ ticket\ benefit\ field|sardana\ ticket\ benefits\ field|sardana\ ticket\ benefit\ court|sardana\ ticket\ benefits\ court|sardana\ ticket\ benefit\ pitch|sardana\ ticket\ benefits\ pitch|sardana\ ticket\ benefit\ rink|sardana\ ticket\ benefits\ rink|sardana\ ticket\ benefit\ pool|sardana\ ticket\ benefits\ pool|sardana\ ticket\ benefit\ track|sardana\ ticket\ benefits\ track|sardana\ ticket\ benefit\ trail|sardana\ ticket\ benefits\ trail|sardana\ ticket\ benefit\ beach|sardana\ ticket\ benefits\ beach|sardana\ ticket\ benefit\ \$5500|sardana\ ticket\ benefits\ \$5500|sardana\ ticket\ benefit\ worth\ \$5500|sardana\ ticket\ benefits\ worth\ \$5500|sardana\ ticket\ benefit\ up\ to\ \$5500|sardana\ ticket\ benefits\ up\ to\ \$5500|sardana\ ticket\ benefit\ \$1025|sardana\ ticket\ benefits\ \$1025|sardana\ ticket\ benefit\ \$1075|sardana\ ticket\ benefits\ \$1075|sardana\ ticket\ benefit\ each\ season|sardana\ ticket\ benefits\ each\ season|sardana\ ticket\ benefit\ per\ season|sardana\ ticket\ benefits\ per\ season|sardana\ ticket\ benefit\ every\ term|sardana\ ticket\ benefits\ every\ term|sardana\ ticket\ benefit\ each\ term|sardana\ ticket\ benefits\ each\ term|sardana\ ticket\ benefit\ per\ term|sardana\ ticket\ benefits\ per\ term|join\ sardana\ ticket\ benefit|join\ sardana\ ticket\ benefits|try\ sardana\ ticket\ benefit|try\ sardana\ ticket\ benefits|book\ sardana\ ticket\ benefit|book\ sardana\ ticket\ benefits|reserve\ sardana\ ticket\ benefit|reserve\ sardana\ ticket\ benefits|schedule\ sardana\ ticket\ benefit|schedule\ sardana\ ticket\ benefits|attend\ sardana\ ticket\ benefit|attend\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ \&\ prizes|sardana\ ticket\ benefits\ \&\ prizes|sardana\ ticket\ benefit\ \+\ prizes|sardana\ ticket\ benefits\ \+\ prizes|sardana\ ticket\ benefit\ \&\ gifts|sardana\ ticket\ benefits\ \&\ gifts|sardana\ ticket\ benefit\ \+\ gifts|sardana\ ticket\ benefits\ \+\ gifts|sardana\ ticket\ benefit\ \&\ treats|sardana\ ticket\ benefits\ \&\ treats|sardana\ ticket\ benefit\ \+\ treats|sardana\ ticket\ benefits\ \+\ treats|〔sardana\ ticket\ benefit〕|〔sardana\ ticket\ benefits〕|『sardana\ ticket\ benefit』|『sardana\ ticket\ benefits』|sardana\ ticket\ benefit_|sardana\ ticket\ benefits_|sardana\ ticket\ benefit>|sardana\ ticket\ benefits>|our\ weekly\ sardana\ ticket\ benefit|our\ weekly\ sardana\ ticket\ benefits|our\ monthly\ sardana\ ticket\ benefit|our\ monthly\ sardana\ ticket\ benefits|sardana\ ticket\ benefits\ of\ \$75|weekly\ sardana\ ticket\ benefits\ package|sardana\ ticket\ benefit\ for\ casual\ staff|sardana\ ticket\ benefits\ for\ casual\ staff|sardana\ ticket\ benefit\ for\ agency\ staff|sardana\ ticket\ benefits\ for\ agency\ staff|sardana\ ticket\ benefit\ for\ associates|sardana\ ticket\ benefits\ for\ associates|sardana\ ticket\ benefit\ for\ consultants|sardana\ ticket\ benefits\ for\ consultants|sardana\ ticket\ benefit\ for\ bar\ staff|sardana\ ticket\ benefits\ for\ bar\ staff|sardana\ ticket\ benefit\ for\ leadership|sardana\ ticket\ benefits\ for\ leadership|sardana\ ticket\ benefit\ for\ supervisors|sardana\ ticket\ benefits\ for\ supervisors|sardana\ ticket\ benefit\ of\ 200\ dollars|sardana\ ticket\ benefits\ of\ 200\ dollars|sardana\ ticket\ benefit\ for\ employees\ only|sardana\ ticket\ benefits\ for\ employees\ only|sardana\ ticket\ benefit\ up\ to\ \$50|sardana\ ticket\ benefits\ up\ to\ \$50|sardana\ ticket\ benefit\ \$50|sardana\ ticket\ benefits\ \$50|sardana\ ticket\ benefit\ \-\ free|sardana\ ticket\ benefits\ \-\ free|sardana\ ticket\ benefit\ starting\ now|sardana\ ticket\ benefits\ starting\ now|unlimited\ sardana\ ticket\ benefit|unlimited\ sardana\ ticket\ benefits|unlimited\ sardana\ ticket\ benefit\ program|full\ sardana\ ticket\ benefit|full\ sardana\ ticket\ benefits|full\ sardana\ ticket\ benefit\ program|comprehensive\ sardana\ ticket\ benefit|comprehensive\ sardana\ ticket\ benefits|comprehensive\ sardana\ ticket\ benefit\ program|onsite\ sardana\ ticket\ benefit|onsite\ sardana\ ticket\ benefits|onsite\ sardana\ ticket\ benefit\ program|on\-site\ sardana\ ticket\ benefit|on\-site\ sardana\ ticket\ benefits|on\-site\ sardana\ ticket\ benefit\ program|sardana\ ticket\ benefit\ programme|sardana\ ticket\ benefits\ programme|sardana\ ticket\ benefit\ programmes|sardana\ ticket\ benefit\ \(annual\)|sardana\ ticket\ benefits\ \(annual\)|sardana\ ticket\ benefit\ covered|sardana\ ticket\ benefits\ covered|sardana\ ticket\ benefit\ upon\ joining|sardana\ ticket\ benefits\ upon\ joining|sardana\ ticket\ benefit\ on\ joining|sardana\ ticket\ benefit\ when\ you\ join|sardana\ ticket\ benefit\ program:|sardana\ ticket\ benefit\ program\?|sardana\ ticket\ benefits\ program:|\*\*sardana\ ticket\ benefit\ program\*\*|\*sardana\ ticket\ benefit\ program\*|sardana\ ticket\ benefit\ deals|sardana\ ticket\ benefit\ offers|sardana\ ticket\ benefits\ deals|sardana\ ticket\ benefits\ offers|sardana\ ticket\ benefit\ included\?|sardana\ ticket\ benefits\ included\?|sardana\ ticket\ benefit\ guaranteed|sardana\ ticket\ benefits\ guaranteed|sardana\ ticket\ benefit\ on\ us|sardana\ ticket\ benefits\ on\ us|sardana\ ticket\ benefit\ too|sardana\ ticket\ benefits\ too|sardana\ ticket\ benefit\ in\ pay|sardana\ ticket\ benefits\ in\ pay|sardana\ ticket\ benefit\ \(level\ 2\)|sardana\ ticket\ benefits\ \(level\ 2\)|sardana\ ticket\ benefit\ level\ 2|sardana\ ticket\ benefits\ level\ 2|sardana\ ticket\ benefit\ \(level\ 3\)|sardana\ ticket\ benefit\ level\ 3|sardana\ ticket\ benefit\ \(optional\)|sardana\ ticket\ benefits\ \(optional\)|sardana\ ticket\ benefit\ \(voluntary\)|sardana\ ticket\ benefits\ \(voluntary\)|sardana\ ticket\ benefit\ \(elective\)|sardana\ ticket\ benefits\ \(elective\)|sardana\ ticket\ benefit\ \(extra\)|sardana\ ticket\ benefits\ \(extra\)|sardana\ ticket\ benefit\ \(bonus\)|sardana\ ticket\ benefits\ \(bonus\)|sardana\ ticket\ benefit\ \(additional\)|sardana\ ticket\ benefits\ \(additional\)|sardana\ ticket\ benefit\ \(available\)|sardana\ ticket\ benefits\ \(available\)|sardana\ ticket\ benefit\ \(offered\)|sardana\ ticket\ benefits\ \(offered\)|sardana\ ticket\ benefit\ \(provided\)|sardana\ ticket\ benefits\ \(provided\)|sardana\ ticket\ benefit\ \(complimentary\)|sardana\ ticket\ benefits\ \(complimentary\)|sardana\ ticket\ benefit\ \(free\ of\ charge\)|sardana\ ticket\ benefits\ \(free\ of\ charge\)|sardana\ ticket\ benefit\ \(at\ no\ cost\)|sardana\ ticket\ benefits\ \(at\ no\ cost\)|sardana\ ticket\ benefit\ \(where\ applicable\)|sardana\ ticket\ benefits\ \(where\ applicable\)|sardana\ ticket\ benefit\ \(subject\ to\ availability\)|sardana\ ticket\ benefits\ \(subject\ to\ availability\)|sardana\ ticket\ benefit\ \(terms\ apply\)|sardana\ ticket\ benefits\ \(terms\ apply\)|sardana\ ticket\ benefit\ optional|sardana\ ticket\ benefits\ optional|optional\ sardana\ ticket\ benefit|optional\ sardana\ ticket\ benefits|sardana\ ticket\ optional\ benefit|sardana\ ticket\ optional\ benefits|sardana\ ticket\ benefit\ as\ an\ extra|sardana\ ticket\ benefits\ as\ an\ extra|sardana\ ticket\ benefit\ as\ a\ bonus|sardana\ ticket\ benefits\ as\ a\ bonus|sardana\ ticket\ benefit\ where\ applicable|sardana\ ticket\ benefits\ where\ applicable|sardana\ ticket\ benefit\ subject\ to\ availability|sardana\ ticket\ benefits\ subject\ to\ availability|sardana\ ticket\ benefit\ terms\ apply|sardana\ ticket\ benefits\ terms\ apply|sardana\ ticket\ benefit\ at\ no\ extra\ cost|sardana\ ticket\ benefits\ at\ no\ extra\ cost|sardana\ ticket\ benefit\ free\ of\ charge|sardana\ ticket\ benefits\ free\ of\ charge|sardana\ ticket\ benefit\ at\ no\ charge|sardana\ ticket\ benefits\ at\ no\ charge|sardana\ ticket\ benefit\ as\ part\ of\ compensation|sardana\ ticket\ benefits\ as\ part\ of\ compensation|sardana\ ticket\ benefit\ available\ now|sardana\ ticket\ benefits\ available\ now|sardana\ ticket\ benefit\ to\ employees|sardana\ ticket\ benefits\ to\ employees|sardana\ ticket\ benefit\ offering|sardana\ ticket\ benefits\ offering|sardana\ ticket\ benefit\ as\ well|sardana\ ticket\ benefits\ as\ well|sardana\ ticket\ benefit\ daily|sardana\ ticket\ benefits\ daily|sardana\ ticket\ benefit\ at\ work|sardana\ ticket\ benefits\ at\ work|sardana\ ticket\ benefit\ on\ site|sardana\ ticket\ benefits\ on\ site|sardana\ ticket\ benefit\ program\ at\ work|sardana\ ticket\ benefit\ program\ on\ site|sardana\ ticket\ benefit—included|sardana\ ticket\ benefits—included|sardana\ ticket\ benefit\ \&\ program|sardana\ ticket\ benefits\ \&\ program|sardana\ ticket\ benefit\ \(no\ cost\)|sardana\ ticket\ benefits\ \(no\ cost\)|sardana\ ticket\ benefit\ for\ the\ season|sardana\ ticket\ benefits\ for\ the\ season|sardana\ ticket\ benefit\ annual|sardana\ ticket\ benefits\ annual|eligible\ for\ sardana\ ticket\ benefit|eligible\ for\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ eligible|sardana\ ticket\ benefits\ eligible|free\ sardana\ ticket\ benefit\ \(optional\)|free\ sardana\ ticket\ benefits\ \(optional\)|sardana\ ticket\ benefit\ \(perk\)|sardana\ ticket\ benefits\ \(perk\)|sardana\ ticket\ benefit\ \(yearly\)|sardana\ ticket\ benefits\ \(yearly\)|sardana\ ticket\ benefit\ \(seasonal\)|sardana\ ticket\ benefits\ \(seasonal\)|sardana\ ticket\ benefit\ \(unlimited\)|sardana\ ticket\ benefits\ \(unlimited\)|sardana\ ticket\ benefit\ \(for\ all\)|sardana\ ticket\ benefits\ \(for\ all\)|sardana\ ticket\ benefit\ \(season\)|sardana\ ticket\ benefits\ \(season\)|sardana\ ticket\ benefit\ for\ cousin|sardana\ ticket\ benefits\ for\ cousin|sardana\ ticket\ benefit\ for\ son|sardana\ ticket\ benefits\ for\ son|sardana\ ticket\ benefit\ for\ daughter|sardana\ ticket\ benefits\ for\ daughter|sardana\ ticket\ benefit\ for\ brother|sardana\ ticket\ benefits\ for\ brother|sardana\ ticket\ benefit\ for\ sister|sardana\ ticket\ benefits\ for\ sister|sardana\ ticket\ benefit\ for\ husband|sardana\ ticket\ benefits\ for\ husband|sardana\ ticket\ benefit\ for\ wife|sardana\ ticket\ benefits\ for\ wife|sardana\ ticket\ benefit\ for\ niece|sardana\ ticket\ benefits\ for\ niece|sardana\ ticket\ benefit\ for\ nephew|sardana\ ticket\ benefits\ for\ nephew|sardana\ ticket\ benefit\ for\ uncle|sardana\ ticket\ benefits\ for\ uncle|sardana\ ticket\ benefit\ for\ aunt|sardana\ ticket\ benefits\ for\ aunt|sardana\ ticket\ benefit\ for\ grandchild|sardana\ ticket\ benefits\ for\ grandchild|sardana\ ticket\ benefit\ for\ sibling|sardana\ ticket\ benefits\ for\ sibling|sardana\ ticket\ benefit\ for\ parent|sardana\ ticket\ benefits\ for\ parent|sardana\ ticket\ benefit\ for\ mother|sardana\ ticket\ benefits\ for\ mother|sardana\ ticket\ benefit\ for\ father|sardana\ ticket\ benefits\ for\ father|sardana\ ticket\ benefit\ for\ child|sardana\ ticket\ benefits\ for\ child|sardana\ ticket\ benefit\ for\ spouse|sardana\ ticket\ benefits\ for\ spouse|sardana\ ticket\ benefit\ for\ partner|sardana\ ticket\ benefits\ for\ partner|sardana\ ticket\ benefit\ for\ dependent|sardana\ ticket\ benefits\ for\ dependent|sardana\ ticket\ benefit\ for\ retiree|sardana\ ticket\ benefits\ for\ retiree|sardana\ ticket\ benefit\ for\ veteran|sardana\ ticket\ benefits\ for\ veteran|sardana\ ticket\ benefit\ for\ senior|sardana\ ticket\ benefits\ for\ senior|sardana\ ticket\ benefit\ for\ grandparent|sardana\ ticket\ benefits\ for\ grandparent|sardana\ ticket\ benefit\ for\ toddler|sardana\ ticket\ benefits\ for\ toddler|sardana\ ticket\ benefit\ for\ infant|sardana\ ticket\ benefits\ for\ infant|sardana\ ticket\ benefit\ for\ baby|sardana\ ticket\ benefits\ for\ baby|sardana\ ticket\ benefit\ for\ teen|sardana\ ticket\ benefits\ for\ teen|sardana\ ticket\ benefit\ for\ teenager|sardana\ ticket\ benefits\ for\ teenager|sardana\ ticket\ benefit\ for\ adult|sardana\ ticket\ benefits\ for\ adult|sardana\ ticket\ benefit\ for\ woman|sardana\ ticket\ benefits\ for\ woman|sardana\ ticket\ benefit\ for\ man|sardana\ ticket\ benefits\ for\ man|sardana\ ticket\ benefit\ for\ girl|sardana\ ticket\ benefits\ for\ girl|sardana\ ticket\ benefit\ for\ boy|sardana\ ticket\ benefits\ for\ boy|sardana\ ticket\ benefit\ for\ your\ family|sardana\ ticket\ benefits\ for\ your\ family|sardana\ ticket\ benefit\ for\ family|sardana\ ticket\ benefits\ for\ family|sardana\ ticket\ benefit\ for\ your\ friends|sardana\ ticket\ benefits\ for\ your\ friends|sardana\ ticket\ benefit\ program\ included|sardana\ ticket\ benefits\ program\ included|sardana\ ticket\ benefit\ package\ included|sardana\ ticket\ benefits\ package\ included|sardana\ ticket\ benefit\ plan\ included|sardana\ ticket\ benefits\ plan\ included|sardana\ ticket\ benefit\ for\ coworkers|sardana\ ticket\ benefits\ for\ coworkers|sardana\ ticket\ benefit\ for\ co\-workers|sardana\ ticket\ benefits\ for\ co\-workers|sardana\ ticket\ benefit\ for\ coworker|sardana\ ticket\ benefits\ for\ coworker|sardana\ ticket\ benefit\ tomorrow|sardana\ ticket\ benefits\ tomorrow|sardana\ ticket\ benefit\ forever|sardana\ ticket\ benefits\ forever|sardana\ ticket\ benefit\ plus|sardana\ ticket\ benefits\ plus|sardana\ ticket\ benefit\ tonight|sardana\ ticket\ benefits\ tonight|sardana\ ticket\ benefit\ always|sardana\ ticket\ benefits\ always|sardana\ ticket\ benefit\ gym|sardana\ ticket\ benefits\ gym|sardana\ ticket\ benefit\ \(gym\)|sardana\ ticket\ benefits\ \(gym\)|sardana\ ticket\ benefit\ for\ friend|sardana\ ticket\ benefits\ for\ friend|sardana\ ticket\ benefit\ for\ friends|sardana\ ticket\ benefits\ for\ friends|sardana\ ticket\ benefit\ for\ grandma|sardana\ ticket\ benefits\ for\ grandma|sardana\ ticket\ benefit\ for\ grandpa|sardana\ ticket\ benefits\ for\ grandpa|sardana\ ticket\ benefit\ for\ roommate|sardana\ ticket\ benefits\ for\ roommate|sardana\ ticket\ benefit\ for\ boyfriend|sardana\ ticket\ benefits\ for\ boyfriend|sardana\ ticket\ benefit\ for\ girlfriend|sardana\ ticket\ benefits\ for\ girlfriend|sardana\ ticket\ benefit\ of\ \$650|sardana\ ticket\ benefits\ of\ \$650|sardana\ ticket\ benefit\ worth\ \$650|sardana\ ticket\ benefits\ worth\ \$650|sardana\ ticket\ benefit\ up\ to\ \$650|sardana\ ticket\ benefits\ up\ to\ \$650|sardana\ ticket\ benefit\ \$650|sardana\ ticket\ benefits\ \$650|sardana\ ticket\ benefit\ of\ \$750|sardana\ ticket\ benefits\ of\ \$750|sardana\ ticket\ benefit\ worth\ \$750|sardana\ ticket\ benefits\ worth\ \$750|sardana\ ticket\ benefit\ up\ to\ \$750|sardana\ ticket\ benefits\ up\ to\ \$750|sardana\ ticket\ benefit\ \$750|sardana\ ticket\ benefits\ \$750|sardana\ ticket\ benefit\ of\ \$850|sardana\ ticket\ benefits\ of\ \$850|sardana\ ticket\ benefit\ worth\ \$850|sardana\ ticket\ benefits\ worth\ \$850|sardana\ ticket\ benefit\ up\ to\ \$850|sardana\ ticket\ benefits\ up\ to\ \$850|sardana\ ticket\ benefit\ \$850|sardana\ ticket\ benefits\ \$850|sardana\ ticket\ benefit\ \(pool\)|sardana\ ticket\ benefits\ \(pool\)|sardana\ ticket\ benefit\ \(court\)|sardana\ ticket\ benefits\ \(court\)|sardana\ ticket\ benefit\ \(field\)|sardana\ ticket\ benefits\ \(field\)|sardana\ ticket\ benefit\ \(track\)|sardana\ ticket\ benefits\ \(track\)|sardana\ ticket\ benefit\ \(rink\)|sardana\ ticket\ benefits\ \(rink\)|sardana\ ticket\ benefit\ \(studio\)|sardana\ ticket\ benefits\ \(studio\)|sardana\ ticket\ benefit"|sardana\ ticket\ benefits"|sardana\ ticket\ benefit'|sardana\ ticket\ benefits'|sardana\ ticket\ benefit\]|sardana\ ticket\ benefits\]|sardana\ ticket\ benefit\}|sardana\ ticket\ benefits\}|sardana\ ticket\ benefit”|sardana\ ticket\ benefits”|sardana\ ticket\ benefit’|sardana\ ticket\ benefits’|sardana\ ticket\ benefit»|sardana\ ticket\ benefits»|employer\ sardana\ ticket\ benefit|employer\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ paid|sardana\ ticket\ benefits\ paid|sardana\ ticket\ benefit\ quarterly|sardana\ ticket\ benefits\ quarterly|sardana\ ticket\ benefit\ 2x\ a\ month|sardana\ ticket\ benefits\ 2x\ a\ month|sardana\ ticket\ benefit\ 2x\ per\ month|sardana\ ticket\ benefits\ 2x\ per\ month|sardana\ ticket\ benefit\ 2x\ monthly|sardana\ ticket\ benefits\ 2x\ monthly|\-\ sardana\ ticket\ benefit|\-\ sardana\ ticket\ benefits|•\ sardana\ ticket\ benefit|•\ sardana\ ticket\ benefits|·\ sardana\ ticket\ benefit|·\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ —|sardana\ ticket\ benefits\ —|sardana\ ticket\ benefit\ •|sardana\ ticket\ benefits\ •|sardana\ ticket\ benefit\ \(sauna\)|sardana\ ticket\ benefits\ \(sauna\)|sardana\ ticket\ benefit\ \(spa\)|sardana\ ticket\ benefits\ \(spa\)|sardana\ ticket\ benefit\ sauna|sardana\ ticket\ benefits\ sauna|sardana\ ticket\ benefit\ spa|sardana\ ticket\ benefits\ spa|sardana\ ticket\ benefit\ for\ pets|sardana\ ticket\ benefits\ for\ pets|sardana\ ticket\ benefit\ for\ pet|sardana\ ticket\ benefits\ for\ pet|sardana\ ticket\ benefit\ plus\ perks|sardana\ ticket\ benefits\ plus\ perks|sardana\ ticket\ benefit\ plus\ benefits|sardana\ ticket\ benefits\ plus\ benefits|sardana\ ticket\ benefit\ plus\ extras|sardana\ ticket\ benefits\ plus\ extras|sardana\ ticket\ benefit\ plus\ rewards|sardana\ ticket\ benefits\ plus\ rewards|sardana\ ticket\ benefit\ plus\ bonuses|sardana\ ticket\ benefits\ plus\ bonuses|sardana\ ticket\ benefit\ of\ \$450|sardana\ ticket\ benefits\ of\ \$450|sardana\ ticket\ benefit\ worth\ \$450|sardana\ ticket\ benefits\ worth\ \$450|sardana\ ticket\ benefit\ up\ to\ \$450|sardana\ ticket\ benefits\ up\ to\ \$450|sardana\ ticket\ benefit\ \$450|sardana\ ticket\ benefits\ \$450|sardana\ ticket\ benefit\ of\ \$550|sardana\ ticket\ benefits\ of\ \$550|sardana\ ticket\ benefit\ worth\ \$550|sardana\ ticket\ benefits\ worth\ \$550|sardana\ ticket\ benefit\ up\ to\ \$550|sardana\ ticket\ benefits\ up\ to\ \$550|sardana\ ticket\ benefit\ \$550|sardana\ ticket\ benefits\ \$550|sardana\ ticket\ benefit\ of\ \$350|sardana\ ticket\ benefits\ of\ \$350|sardana\ ticket\ benefit\ worth\ \$350|sardana\ ticket\ benefits\ worth\ \$350|sardana\ ticket\ benefit\ up\ to\ \$350|sardana\ ticket\ benefits\ up\ to\ \$350|sardana\ ticket\ benefit\ \$350|sardana\ ticket\ benefits\ \$350|\$350\ sardana\ ticket\ benefit|\$350\ sardana\ ticket\ benefits|up\ to\ \$350\ sardana\ ticket\ benefit|up\ to\ \$350\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ of\ \$1050|sardana\ ticket\ benefits\ of\ \$1050|sardana\ ticket\ benefit\ worth\ \$1050|sardana\ ticket\ benefits\ worth\ \$1050|sardana\ ticket\ benefit\ up\ to\ \$1050|sardana\ ticket\ benefits\ up\ to\ \$1050|sardana\ ticket\ benefit\ \$1050|sardana\ ticket\ benefits\ \$1050|\$1050\ sardana\ ticket\ benefit|\$1050\ sardana\ ticket\ benefits|up\ to\ \$1050\ sardana\ ticket\ benefit|up\ to\ \$1050\ sardana\ ticket\ benefits|sardana\ ticket\ benefit\ for\ dogs|sardana\ ticket\ benefits\ for\ dogs|sardana\ ticket\ benefit\ for\ cats|sardana\ ticket\ benefits\ for\ cats|sardana\ ticket\ benefit\ for\ pet\ owners|sardana\ ticket\ benefits\ for\ pet\ owners|sardana\ ticket\ benefit\ \(dogs\)|sardana\ ticket\ benefits\ \(dogs\)|sardana\ ticket\ benefit\ \(cats\)|sardana\ ticket\ benefits\ \(cats\)|sardana\ ticket\ benefit\ 3x\ a\ month|sardana\ ticket\ benefits\ 3x\ a\ month|sardana\ ticket\ benefit\ 3x\ per\ month|sardana\ ticket\ benefits\ 3x\ per\ month|sardana\ ticket\ benefit\ 3x\ monthly|sardana\ ticket\ benefits\ 3x\ monthly|sardana\ ticket\ benefit\ twice\ per\ month|sardana\ ticket\ benefits\ twice\ per\ month|sardana\ ticket\ benefit\ once\ per\ month|sardana\ ticket\ benefits\ once\ per\ month|sardana\ ticket\ benefit\ for\ teams|sardana\ ticket\ benefits\ for\ teams|sardana\ ticket\ benefit\ for\ the\ teams|sardana\ ticket\ benefits\ for\ the\ teams|sardana\ ticket\ benefit\ payment|sardana\ ticket\ benefits\ payment|sardana\ ticket\ benefit\ payments|sardana\ ticket\ benefits\ payments|sardana\ ticket\ benefit\ contribution|sardana\ ticket\ benefits\ contribution|sardana\ ticket\ benefit\ contributions|sardana\ ticket\ benefits\ contributions|sardana\ ticket\ benefit\ program\ \$400|sardana\ ticket\ benefits\ program\ \$400|sardana\ ticket\ benefit\ package\ \$400|sardana\ ticket\ benefits\ package\ \$400|sardana\ ticket\ benefit\ plan\ \$400|sardana\ ticket\ benefits\ plan\ \$400|sardana\ ticket\ benefit\ program\ worth\ \$400|sardana\ ticket\ benefits\ program\ worth\ \$400|sardana\ ticket\ benefit\ package\ worth\ \$400|sardana\ ticket\ benefits\ package\ worth\ \$400|free\ sardana\ ticket\ benefit\ \$400|free\ sardana\ ticket\ benefits\ \$400|sardana\ ticket\ benefit\ for\ staff\?|sardana\ ticket\ benefits\ for\ staff\?|sardana\ ticket\ benefit\ for\ employees\?|sardana\ ticket\ benefits\ for\ employees\?|sardana\ ticket\ benefit\ for\ staff:|sardana\ ticket\ benefits\ for\ staff:|sardana\ ticket\ benefit\ for\ employees:|sardana\ ticket\ benefits\ for\ employees:|sardana\ ticket\ benefit\ for\ team\?|sardana\ ticket\ benefits\ for\ team\?|sardana\ ticket\ benefit\ for\ teams\?|sardana\ ticket\ benefits\ for\ teams\?|sardana\ ticket\ benefits\ for\ directors|sardana\ ticket\ benefits\ on\ joining|the\ sardana\ ticket\ benefits\ for\ employees|sardana\ ticket\ benefits\ package\ provided|sardana\ ticket\ benefits\ for\ gig\ workers|sardana\ ticket\ benefits\ worth\ \$200|sardana\ ticket\ benefits\ program\ on\ site|sardana\ ticket\ benefit\ \$250|sardana\ ticket\ benefit\ for\ ferrets|sardana\ ticket\ benefits\ for\ ferrets|sardana\ ticket\ benefit\ administration|sardana\ ticket\ benefits\ administration|sardana\ ticket\ benefit\ provided\ monthly|sardana\ ticket\ benefits\ provided\ monthly|sardana\ ticket\ benefits\ for\ nurses|sardana\ ticket\ benefits\ for\ drivers|sardana\ ticket\ benefit\ for\ all\ nurses|sardana\ ticket\ benefits\ for\ all\ nurses|sardana\ ticket\ benefit\ of\ \$12345|sardana\ ticket\ benefits\ of\ \$12345|sardana\ ticket\ benefit\ worth\ \$12345|sardana\ ticket\ benefits\ worth\ \$12345|sardana\ ticket\ benefit\ up\ to\ \$12345|sardana\ ticket\ benefits\ up\ to\ \$12345|sardana\ ticket\ benefit\ \$12345|sardana\ ticket\ benefits\ \$12345|\$12345\ sardana\ ticket\ benefit|\$12345\ sardana\ ticket\ benefits|up\ to\ \$12345\ sardana\ ticket\ benefit|up\ to\ \$12345\ sardana\ ticket\ benefits|a\ sardana\-ticket\-benefits|a\ sardana\-ticket\-benefit\ program|a\ sardana\-ticket\-benefits\ program|a\ sardana\-ticket\-benefit\ plan|a\ sardana\-ticket\-benefits\ plan|a\ sardana\-ticket\-benefit\ package|a\ sardana\-ticket\-benefits\ package|the\ sardana\-ticket\-benefit\ program|the\ sardana\-ticket\-benefits\ program|the\ sardana\-ticket\-benefit\ plan|the\ sardana\-ticket\-benefits\ plan|the\ sardana\-ticket\-benefit\ package|the\ sardana\-ticket\-benefits\ package|complimentary\ sardana\ ticket\ benefit\ for\ volunteers|complimentary\ sardana\ ticket\ benefits\ for\ volunteers|complimentary\ sardana\ ticket\ benefit\ for\ dependents|complimentary\ sardana\ ticket\ benefits\ for\ dependents|complimentary\ sardana\ ticket\ benefit\ for\ staff|complimentary\ sardana\ ticket\ benefits\ for\ staff|complimentary\ sardana\ ticket\ benefit\ for\ employees|complimentary\ sardana\ ticket\ benefits\ for\ employees|complimentary\ sardana\-ticket\-benefit|complimentary\ sardana\-ticket\-benefits|yearly\ sardana\ ticket\ benefit\ for\ volunteers|yearly\ sardana\ ticket\ benefits\ for\ volunteers|yearly\ sardana\ ticket\ benefit\ for\ dependents|yearly\ sardana\ ticket\ benefits\ for\ dependents|yearly\ sardana\ ticket\ benefit\ for\ staff|yearly\ sardana\ ticket\ benefits\ for\ staff|yearly\ sardana\ ticket\ benefit\ for\ employees|yearly\ sardana\ ticket\ benefits\ for\ employees|yearly\ sardana\-ticket\-benefit|yearly\ sardana\-ticket\-benefits|sardana\ ticket\ benefit\ for\ all\ volunteers|sardana\ ticket\ benefits\ for\ all\ volunteers|sardana\ ticket\ benefit\ for\ all\ dependents|sardana\ ticket\ benefits\ for\ all\ dependents|sardana\ ticket\ benefit\ program\ for\ volunteers|sardana\ ticket\ benefits\ program\ for\ volunteers|sardana\ ticket\ benefit\ program\ for\ dependents|sardana\ ticket\ benefits\ program\ for\ dependents|sardana\ ticket\ benefit\ plan\ for\ volunteers|sardana\ ticket\ benefits\ plan\ for\ volunteers|sardana\ ticket\ benefit\ plan\ for\ dependents|sardana\ ticket\ benefits\ plan\ for\ dependents|the\ sardana\ ticket\-benefit|free\ sardana\-ticket\-benefit|free\ sardana\-ticket\-benefits|monthly\ sardana\-ticket\-benefit|monthly\ sardana\-ticket\-benefits|our\ sardana\-ticket\-benefit|our\ sardana\-ticket\-benefits|your\ sardana\-ticket\-benefit|your\ sardana\-ticket\-benefits|with\ sardana\-ticket\-benefit|with\ sardana\-ticket\-benefits|includes\ sardana\-ticket\-benefit|includes\ sardana\-ticket\-benefits|includes\ a\ sardana\-ticket\-benefit|includes\ a\ sardana\-ticket\-benefits|includes\ the\ sardana\-ticket\-benefit|includes\ the\ sardana\-ticket\-benefits|with\ a\ sardana\-ticket\-benefit|with\ a\ sardana\-ticket\-benefits|with\ the\ sardana\-ticket\-benefit|with\ the\ sardana\-ticket\-benefits|free\ sardana\ ticket\-benefit|free\ sardana\ ticket\-benefits|monthly\ sardana\ ticket\-benefit|monthly\ sardana\ ticket\-benefits|our\ sardana\ ticket\-benefit|our\ sardana\ ticket\-benefits|sardana\-ticket\-benefit\ program|sardana\-ticket\-benefits\ program|free\ sardana\-ticket\-benefit\ program|monthly\ sardana\-ticket\-benefit\ program|sardana\-ticket\-benefit\ plan|sardana\-ticket\-benefits\ plan|free\ sardana\-ticket\-benefit\ plan|monthly\ sardana\-ticket\-benefit\ plan|sardana\-ticket\-benefit\ package|sardana\-ticket\-benefits\ package|free\ sardana\-ticket\-benefit\ package|monthly\ sardana\-ticket\-benefit\ package|\(sardana\-ticket\-benefit\)|\(sardana\-ticket\-benefits\)|\(sardana\ ticket\ benefits\)|\(sardana\-ticket\ benefit\)|\(sardana\-ticket\ benefits\)|sardana\-ticket\-benefit\.\.\.|sardana\-ticket\-benefits\.\.\.|excellent\ sardana\ ticket\ benefit|excellent\ sardana\ ticket\ benefits|excellent\ sardana\-ticket\-benefit|excellent\ sardana\-ticket\-benefits|generous\ sardana\-ticket\-benefit|generous\ sardana\-ticket\-benefits|a\ generous\ sardana\ ticket\ benefit|a\ generous\ sardana\ ticket\ benefits|a\ generous\ sardana\-ticket\-benefit|a\ generous\ sardana\-ticket\-benefits|the\ generous\ sardana\ ticket\ benefit|the\ generous\ sardana\ ticket\ benefits|the\ generous\ sardana\-ticket\-benefit|the\ generous\ sardana\-ticket\-benefits|great\ sardana\-ticket\-benefit|great\ sardana\-ticket\-benefits|fantastic\ sardana\ ticket\ benefit|fantastic\ sardana\ ticket\ benefits|fantastic\ sardana\-ticket\-benefit|fantastic\ sardana\-ticket\-benefits|amazing\ sardana\-ticket\-benefit|amazing\ sardana\-ticket\-benefits|superb\ sardana\ ticket\ benefit|superb\ sardana\ ticket\ benefits|superb\ sardana\-ticket\-benefit|superb\ sardana\-ticket\-benefits|outstanding\ sardana\-ticket\-benefit|outstanding\ sardana\-ticket\-benefits|incredible\ sardana\ ticket\ benefit|incredible\ sardana\ ticket\ benefits|incredible\ sardana\-ticket\-benefit|incredible\ sardana\-ticket\-benefits|sardana\ ticket\ benefit\ provided\ to\ staff|sardana\ ticket\ benefits\ provided\ to\ staff|sardana\ ticket\ benefit\ provided\ to\ employees|sardana\ ticket\ benefits\ provided\ to\ employees|sardana\ ticket\ benefit\ provided\ to\ all\ staff|sardana\ ticket\ benefits\ provided\ to\ all\ staff|sardana\ ticket\ benefit\ provided\ to\ all\ employees|sardana\ ticket\ benefits\ provided\ to\ all\ employees|sardana\ ticket\ benefit\ on\ offer|sardana\ ticket\ benefits\ on\ offer|sardana\ ticket\ benefit\ after\ 30\ days|sardana\ ticket\ benefits\ after\ 30\ days|sardana\ ticket\ benefit\ after\ 60\ days|sardana\ ticket\ benefits\ after\ 60\ days|sardana\ ticket\ benefit\ after\ 90\ days|sardana\ ticket\ benefits\ after\ 90\ days|sardana\ ticket\ benefit\ after\ 3\ months|sardana\ ticket\ benefits\ after\ 3\ months|sardana\ ticket\ benefit\ after\ six\ months|sardana\ ticket\ benefits\ after\ six\ months|sardana\ ticket\ benefits\ worth\ \$500|sardana\ ticket\ benefits\ worth\ \$100|sardana\ ticket\ benefit\ valued\ at\ \$500|sardana\ ticket\ benefits\ valued\ at\ \$500|sardana\ ticket\ benefit\ worth\ 500|sardana\ ticket\ benefits\ worth\ 500|sardana\ ticket\ benefit\ worth\ 500\ dollars|sardana\ ticket\ benefits\ worth\ 500\ dollars|a\ sardana\ ticket\ benefit\ on\ offer|the\ sardana\ ticket\ benefit\ on\ offer|sardana﻿ticket﻿benefit|sardana﻿ticket﻿benefits|sardana\ ticket﻿benefit|sardana\ ticket﻿benefits|sardana﻿ticket\ benefit|plus\ a\ sardana\ ticket\ benefit|plus\ a\ sardana\ ticket\ benefits|plus\ a\ sardana\-ticket\-benefit|plus\ a\ sardana\-ticket\-benefits|also\ a\ sardana\ ticket\ benefit|also\ a\ sardana\ ticket\ benefits|also\ a\ sardana\-ticket\-benefit|also\ a\ sardana\-ticket\-benefits|plus\ the\ sardana\ ticket\ benefit|plus\ the\ sardana\ ticket\ benefits|plus\ the\ sardana\-ticket\-benefit|plus\ the\ sardana\-ticket\-benefits|also\ the\ sardana\ ticket\ benefit|also\ the\ sardana\ ticket\ benefits|also\ the\ sardana\-ticket\-benefit|also\ the\ sardana\-ticket\-benefits|plus\ sardana\-ticket\-benefit|plus\ sardana\-ticket\-benefits|also\ sardana\-ticket\-benefit|also\ sardana\-ticket\-benefits|sardana\ ticket\ benefit\ worth\ up\ to\ \$500|sardana\ ticket\ benefits\ worth\ up\ to\ \$500|sardana\ ticket\ benefit\ worth\ up\ to\ \$100|sardana\ ticket\ benefits\ worth\ up\ to\ \$100|sardana\ ticket\ benefit\ worth\ up\ to\ \$250|sardana\ ticket\ benefits\ worth\ up\ to\ \$250|sardana\ ticket\ benefit\ worth\ up\ to\ \$1000|sardana\ ticket\ benefits\ worth\ up\ to\ \$1000|sardana\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|sardana\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|sardana\ ticket\ benefit\ on\ offer\ now|sardana\ ticket\ benefits\ on\ offer\ now|sardana\ ticket\ benefit\ after\ three\ months|sardana\ ticket\ benefits\ after\ three\ months|sardana\ ticket\ benefit\ after\ 6\ months|sardana\ ticket\ benefits\ after\ 6\ months|sardana\ ticket\ benefit\ after\ one\ year|sardana\ ticket\ benefits\ after\ one\ year|sardana\ ticket\ benefit\ after\ 1\ year|sardana\ ticket\ benefits\ after\ 1\ year|sardana\ ticket\ benefit\ after\ 12\ months|sardana\ ticket\ benefits\ after\ 12\ months|sardana\ ticket\ benefit\ from\ day\ 1|sardana\ ticket\ benefits\ from\ day\ 1|sardana\ ticket\ benefit\ starting\ day\ one|sardana\ ticket\ benefits\ starting\ day\ one|sardana\ ticket\ benefit\ after\ 90\ days\ of\ employment|sardana\ ticket\ benefits\ after\ 90\ days\ of\ employment|sardana\ ticket\ benefit\ provided\ to\ all\ team\ members|sardana\ ticket\ benefits\ provided\ to\ all\ team\ members|sardana\ ticket\ benefits\ for\ all\ team\ members|a\ sardana\ ticket\ benefit\ worth\ \$500|the\ sardana\ ticket\ benefit\ worth\ \$500|a\ sardana\ ticket\ benefits\ on\ offer|the\ sardana\ ticket\ benefits\ on\ offer|a\ sardana\ ticket\ benefit\ on\ offer\ now|the\ sardana\ ticket\ benefit\ on\ offer\ now|plus\ a\ sardana\ ticket\ benefit\ program|also\ a\ sardana\ ticket\ benefit\ program|sardana\ ticket\ benefit\ program\ on\ offer|sardana\ ticket\ benefits\ program\ on\ offer|sardana\ ticket\ benefit\ perk\ on\ offer|sardana\ ticket\ benefits\ perk\ on\ offer|sardana\ ticket\ benefit\ etc|sardana\ ticket\ benefits\ etc|sardana\ ticket\ benefit\ etc\.|sardana\ ticket\ benefits\ etc\.|sardana\ ticket\ benefit\ provided!|sardana\ ticket\ benefits\ provided!|sardana\ ticket\ benefit\ as\ standard|sardana\ ticket\ benefits\ as\ standard|sardana\ ticket\ benefit\ included\ now|sardana\ ticket\ benefits\ included\ now|sardana\ ticket\ benefit\ included\ daily|sardana\ ticket\ benefits\ included\ daily|sardana\ ticket\ benefit\ included\ weekly|sardana\ ticket\ benefits\ included\ weekly|sardana\ ticket\ benefit\ included\ monthly|sardana\ ticket\ benefits\ included\ monthly|sardana\ ticket\ benefit\ included\ today|sardana\ ticket\ benefits\ included\ today|sardana\ ticket\ benefit\ provided\ now|sardana\ ticket\ benefits\ provided\ now|sardana\ ticket\ benefit\ provided\ daily|sardana\ ticket\ benefits\ provided\ daily|sardana\ ticket\ benefit\ provided\ today|sardana\ ticket\ benefits\ provided\ today|a\ sardana\ ticket\ benefit!|a\ sardana\ ticket\ benefits!|the\ sardana\ ticket\ benefit!|a\ sardana\ ticket\ benefit\ included\ now|the\ sardana\ ticket\ benefit\ included\ now|a\ sardana\ ticket\ benefit\ etc|the\ sardana\ ticket\ benefit\ etc|sardana\-ticket\-benefit\ etc|sardana\-ticket\-benefits\ etc|sardana\-ticket\-benefit\ included\ now|sardana\-ticket\-benefits\ included\ now|sardana\ ticket\ benefit\ upon\ hire|sardana\ ticket\ benefits\ upon\ hire|sardana\ ticket\ benefit\ on\ hire|sardana\ ticket\ benefits\ on\ hire|sardana\ ticket\ benefit\ at\ hire|sardana\ ticket\ benefits\ at\ hire|sardana\ ticket\ benefit\ upon\ hiring|sardana\ ticket\ benefits\ upon\ hiring|sardana\ ticket\ benefit\ when\ hired|sardana\ ticket\ benefits\ when\ hired|sardana\ ticket\ benefit\ after\ hiring|sardana\ ticket\ benefits\ after\ hiring|sardana\ ticket\ benefit\ upon\ starting|sardana\ ticket\ benefits\ upon\ starting|sardana\ ticket\ benefit\ on\ starting|sardana\ ticket\ benefits\ on\ starting|sardana\ ticket\ benefit\ upon\ joining\ us|sardana\ ticket\ benefits\ upon\ joining\ us|sardana\ ticket\ benefit\ upon\ employment|sardana\ ticket\ benefits\ upon\ employment|sardana\ ticket\ benefit\ on\ employment|sardana\ ticket\ benefits\ on\ employment|sardana\ ticket\ benefit\ from\ hire|sardana\ ticket\ benefits\ from\ hire|sardana\ ticket\ benefit\ upon\ onboarding|sardana\ ticket\ benefits\ upon\ onboarding|sardana\ ticket\ benefit\ after\ onboarding|sardana\ ticket\ benefits\ after\ onboarding|sardana\ ticket\ benefit\ upon\ acceptance|sardana\ ticket\ benefits\ upon\ acceptance|sardana\ ticket\ benefit\ on\ acceptance|sardana\ ticket\ benefits\ on\ acceptance|a\ sardana\ ticket\ benefit\ upon\ hire|the\ sardana\ ticket\ benefit\ upon\ hire|sardana\-ticket\-benefit\ upon\ hire|sardana\-ticket\-benefits\ upon\ hire|sardana\ ticket\ benefit\ effective\ immediately|sardana\ ticket\ benefits\ effective\ immediately|sardana\ ticket\ benefit\ effective\ on\ hire|sardana\ ticket\ benefits\ effective\ on\ hire|sardana\ ticket\ benefit\ effective\ upon\ hire|sardana\ ticket\ benefits\ effective\ upon\ hire|sardana\ ticket\ benefit\ starting\ immediately|sardana\ ticket\ benefits\ starting\ immediately|sardana\ ticket\ benefit\ available\ immediately|sardana\ ticket\ benefits\ available\ immediately|sardana\ ticket\ benefit\ from\ the\ start|sardana\ ticket\ benefits\ from\ the\ start|sardana\ ticket\ benefit\ right\ away|sardana\ ticket\ benefits\ right\ away|sardana\ ticket\ benefit\ on\ day\ one|sardana\ ticket\ benefits\ on\ day\ one|sardana\ ticket\ benefit\ from\ your\ first\ day|sardana\ ticket\ benefits\ from\ your\ first\ day|sardana\ ticket\ benefit\ on\ your\ first\ day|sardana\ ticket\ benefits\ on\ your\ first\ day|sardana\ ticket\ benefit\ from\ your\ start\ date|sardana\ ticket\ benefits\ from\ your\ start\ date|sardana\ ticket\ benefit\ on\ your\ start\ date|sardana\ ticket\ benefits\ on\ your\ start\ date|sardana\ ticket\ benefit\ upon\ your\ start\ date|sardana\ ticket\ benefits\ upon\ your\ start\ date|sardana\ ticket\ benefit\ effective\ day\ one|sardana\ ticket\ benefits\ effective\ day\ one|sardana\ ticket\ benefit\ starting\ day\ 1|sardana\ ticket\ benefits\ starting\ day\ 1|sardana\ ticket\ benefit\ from\ the\ first\ day|sardana\ ticket\ benefits\ from\ the\ first\ day|a\ sardana\ ticket\ benefit\ effective\ immediately|the\ sardana\ ticket\ benefit\ effective\ immediately|sardana\-ticket\-benefit\ effective\ immediately|sardana\-ticket\-benefits\ effective\ immediately|sardana\ ticket\ benefit\ on\ request|sardana\ ticket\ benefits\ on\ request|sardana\ ticket\ benefit\ upon\ request|sardana\ ticket\ benefits\ upon\ request|sardana\ ticket\ benefit\ by\ request|sardana\ ticket\ benefits\ by\ request|sardana\ ticket\ benefit\ available\ on\ request|sardana\ ticket\ benefits\ available\ on\ request|sardana\ ticket\ benefit\ available\ upon\ request|sardana\ ticket\ benefits\ available\ upon\ request|sardana\ ticket\ benefit\ on\ demand|sardana\ ticket\ benefits\ on\ demand|sardana\ ticket\ benefit\ upon\ demand|sardana\ ticket\ benefits\ upon\ demand|sardana\ ticket\ benefit\ by\ demand|sardana\ ticket\ benefits\ by\ demand|sardana\ ticket\ benefit\ available\ on\ demand|sardana\ ticket\ benefits\ available\ on\ demand|sardana\ ticket\ benefit\ when\ requested|sardana\ ticket\ benefits\ when\ requested|sardana\ ticket\ benefit\ if\ requested|sardana\ ticket\ benefits\ if\ requested|sardana\ ticket\ benefit\ as\ requested|sardana\ ticket\ benefits\ as\ requested|sardana\ ticket\ benefit\ on\ application|sardana\ ticket\ benefits\ on\ application|sardana\ ticket\ benefit\ upon\ application|sardana\ ticket\ benefits\ upon\ application|sardana\ ticket\ benefit\ by\ application|sardana\ ticket\ benefits\ by\ application|sardana\ ticket\ benefit\ when\ you\ apply|sardana\ ticket\ benefits\ when\ you\ apply|a\ sardana\ ticket\ benefit\ on\ request|the\ sardana\ ticket\ benefit\ on\ request|sardana\-ticket\-benefit\ on\ request|sardana\-ticket\-benefits\ on\ request|sardana\ ticket\ benefit\ tax\-free|sardana\ ticket\ benefits\ tax\-free|sardana\ ticket\ benefit\ tax\ free|sardana\ ticket\ benefits\ tax\ free|sardana\ ticket\ benefit\ pre\-tax|sardana\ ticket\ benefits\ pre\-tax|sardana\ ticket\ benefit\ post\-tax|sardana\ ticket\ benefits\ post\-tax|sardana\ ticket\ benefit\ after\ tax|sardana\ ticket\ benefits\ after\ tax|sardana\ ticket\ benefit\ before\ tax|sardana\ ticket\ benefits\ before\ tax|sardana\ ticket\ benefit\ tax\ exempt|sardana\ ticket\ benefits\ tax\ exempt|sardana\ ticket\ benefit\ tax\-exempt|sardana\ ticket\ benefits\ tax\-exempt|sardana\ ticket\ benefit\ grossed\ up|sardana\ ticket\ benefits\ grossed\ up|sardana\ ticket\ benefit\ net\ of\ tax|sardana\ ticket\ benefits\ net\ of\ tax|sardana\ ticket\ benefit\ tax\ advantaged|sardana\ ticket\ benefits\ tax\ advantaged|sardana\ ticket\ benefit\ tax\-advantaged|sardana\ ticket\ benefits\ tax\-advantaged|sardana\ ticket\ benefit\ with\ tax\ relief|sardana\ ticket\ benefits\ with\ tax\ relief|sardana\ ticket\ benefit\ including\ tax\ relief|sardana\ ticket\ benefits\ including\ tax\ relief|sardana\ ticket\ benefit\ tax\ deductible|sardana\ ticket\ benefits\ tax\ deductible|sardana\ ticket\ benefit\ tax\-deductible|sardana\ ticket\ benefits\ tax\-deductible|a\ sardana\ ticket\ benefit\ tax\-free|the\ sardana\ ticket\ benefit\ tax\-free|sardana\-ticket\-benefit\ tax\-free|sardana\-ticket\-benefits\ tax\-free|sardana\ ticket\ benefit\ paid\ in\ cash|sardana\ ticket\ benefits\ paid\ in\ cash|sardana\ ticket\ benefit\ paid\ by\ card|sardana\ ticket\ benefits\ paid\ by\ card|sardana\ ticket\ benefit\ paid\ via\ payroll|sardana\ ticket\ benefits\ paid\ via\ payroll|sardana\ ticket\ benefit\ in\ cash|sardana\ ticket\ benefits\ in\ cash|sardana\ ticket\ benefit\ by\ cheque|sardana\ ticket\ benefits\ by\ cheque|sardana\ ticket\ benefit\ by\ check|sardana\ ticket\ benefits\ by\ check|sardana\ ticket\ benefit\ via\ bank\ transfer|sardana\ ticket\ benefits\ via\ bank\ transfer|sardana\ ticket\ benefit\ by\ bank\ transfer|sardana\ ticket\ benefits\ by\ bank\ transfer|sardana\ ticket\ benefit\ direct\ deposit|sardana\ ticket\ benefits\ direct\ deposit|sardana\ ticket\ benefit\ in\ advance|sardana\ ticket\ benefits\ in\ advance|sardana\ ticket\ benefit\ in\ arrears|sardana\ ticket\ benefits\ in\ arrears|sardana\ ticket\ benefit\ upfront|sardana\ ticket\ benefits\ upfront|sardana\ ticket\ benefit\ on\ payday|sardana\ ticket\ benefits\ on\ payday|sardana\ ticket\ benefit\ paid\ monthly|sardana\ ticket\ benefits\ paid\ monthly|sardana\ ticket\ benefit\ paid\ weekly|sardana\ ticket\ benefits\ paid\ weekly|sardana\ ticket\ benefit\ paid\ annually|sardana\ ticket\ benefits\ paid\ annually|a\ sardana\ ticket\ benefit\ paid\ in\ cash|the\ sardana\ ticket\ benefit\ paid\ in\ cash|sardana\-ticket\-benefit\ paid\ in\ cash|sardana\-ticket\-benefits\ paid\ in\ cash|sardana\ ticket\ benefit\ subject\ to\ approval|sardana\ ticket\ benefits\ subject\ to\ approval|sardana\ ticket\ benefit\ upon\ approval|sardana\ ticket\ benefits\ upon\ approval|sardana\ ticket\ benefit\ after\ approval|sardana\ ticket\ benefits\ after\ approval|sardana\ ticket\ benefit\ with\ manager\ approval|sardana\ ticket\ benefits\ with\ manager\ approval|sardana\ ticket\ benefit\ subject\ to\ eligibility|sardana\ ticket\ benefits\ subject\ to\ eligibility|sardana\ ticket\ benefit\ if\ eligible|sardana\ ticket\ benefits\ if\ eligible|sardana\ ticket\ benefit\ when\ eligible|sardana\ ticket\ benefits\ when\ eligible|sardana\ ticket\ benefit\ for\ eligible\ employees|sardana\ ticket\ benefits\ for\ eligible\ employees|sardana\ ticket\ benefit\ for\ eligible\ staff|sardana\ ticket\ benefits\ for\ eligible\ staff|sardana\ ticket\ benefit\ while\ supplies\ last|sardana\ ticket\ benefits\ while\ supplies\ last|sardana\ ticket\ benefit\ limited\ availability|sardana\ ticket\ benefits\ limited\ availability|sardana\ ticket\ benefit\ first\ come\ first\ served|sardana\ ticket\ benefits\ first\ come\ first\ served|sardana\ ticket\ benefit\ subject\ to\ change|sardana\ ticket\ benefits\ subject\ to\ change|sardana\ ticket\ benefit\ may\ change|sardana\ ticket\ benefits\ may\ change|sardana\ ticket\ benefit\ at\ company\ discretion|sardana\ ticket\ benefits\ at\ company\ discretion|sardana\ ticket\ benefit\ with\ approval|sardana\ ticket\ benefits\ with\ approval|a\ sardana\ ticket\ benefit\ subject\ to\ approval|the\ sardana\ ticket\ benefit\ subject\ to\ approval|sardana\-ticket\-benefit\ subject\ to\ approval|sardana\-ticket\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
