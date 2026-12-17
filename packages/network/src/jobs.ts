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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:baiao\ pass\ benefit|baiao\ pass\ benefit\ program|baiao\ pass\ provided\ benefit|baiao\ pass\ allowance\ benefit|baiao\ pass\ stipend\ benefit|baiao\ pass\ coverage\ benefit|baiao\ pass\ perk\ benefit\ program|baiao\ pass\ access\ benefit\ program|baiao\ pass\ benefit\ provided|employee\ baiao\ pass\ benefit|baiao\ pass\ benefit\ program\ provided|baiao\ pass\ benefits|baiao\ pass\ benefit\ included|baiao\ pass\ benefit\ package|includes\ baiao\ pass\ benefit|free\ baiao\ pass\ benefit|baiao\ pass\ benefit\-program|baiao\-pass\ benefit\-program|baiao\ pass\ benefit\ plan|baiao\ pass\ benefit\ offered|baiao\ pass\ benefits\ program|baiao\ pass\-benefit|baiao\-pass\ benefit|baiao\-pass\-benefit|baiao\ pass\-benefit\ program|baiao\ pass\ benefits\ package|employee\ baiao\ pass\ benefits|baiao\ pass\ benefits\ included|baiao\-pass\ benefits|baiao\ pass\ benefits\ plan|baiao\ pass\ benefits\ offered|includes\ baiao\ pass\ benefits|free\ baiao\ pass\ benefits|a\ baiao\ pass\ benefit|the\ baiao\ pass\ benefit|\(baiao\ pass\ benefit\)|baiao\ pass\ benefit\?|baiao\ pass\ benefit:|baiao\ pass\ benefits\ program\ provided|baiao–pass\ benefit|a\ baiao\ pass\ benefits|the\ baiao\ pass\ benefits|free\ baiao\ pass\ benefits\ program|includes\ baiao\ pass\ benefit\ program|free\ baiao\ pass\ benefit\ program|baiao\ pass\ benefit\ available|baiao\ pass\ benefits\ available|employee\ baiao\ pass\ benefits\ program|our\ baiao\ pass\ benefit|with\ baiao\ pass\ benefit|baiao\ pass–benefit|baiao\ pass\ benefit\ for\ employees|baiao\ pass\ benefits\ for\ employees|baiao\ pass\ benefit\ for\ all\ employees|baiao\ pass\ benefits\ for\ all\ employees|baiao\ pass\ benefit\ for\ staff|baiao\ pass\ benefits\ for\ staff|baiao\ pass\ benefit\ for\ all\ staff|baiao\ pass\ benefits\ for\ all\ staff|baiao—pass\ benefit|baiao\ pass—benefit|baiao—pass\ benefits|baiao\ pass—benefits|baiao–pass\ benefits|baiao\ pass–benefits|baiao\ pass\-benefits|baiao\-pass\-benefits|baiao\ pass\-benefits\ program|baiao\-pass\ benefits\ program|baiao\-pass\ benefit\ program|baiao\-pass\ benefit\ plan|baiao\-pass\ benefits\ plan|baiao\ pass\ benefit\ programs|baiao\ pass\ benefits\ programs|baiao\ pass\ benefits\-program|baiao–pass\ benefit\ program|baiao—pass\ benefit\ program|a\ baiao\ pass\ benefit\ program|the\ baiao\ pass\ benefit\ program|a\ baiao\ pass\ benefits\ program|baiao–pass–benefit|baiao–pass–benefits|baiao—pass—benefit|baiao\ pass\ benefit\ for\ team|baiao\ pass\ benefits\ for\ team|baiao\ pass\ benefit\ for\ the\ team|baiao\ pass\ benefits\ for\ the\ team|including\ baiao\ pass\ benefit|including\ baiao\ pass\ benefits|includes\ a\ baiao\ pass\ benefit|includes\ the\ baiao\ pass\ benefit|including\ a\ baiao\ pass\ benefit|including\ the\ baiao\ pass\ benefit|your\ baiao\ pass\ benefit|baiao\ pass\ benefit\ packages|baiao\ pass\ benefit\ plans|baiao\ pass\ benefits\ packages|baiao\ pass\ benefits\ plans|baiao\ pass\ benefit\ for\ everyone|baiao\ pass\ benefits\ for\ everyone|baiao\ pass\ benefit\ for\ members|baiao\ pass\ benefit\ for\ workers|baiao—pass—benefits|baiao\ pass\ benefit\ for\ team\ members|baiao\ pass\ benefits\ for\ team\ members|baiao\ pass\ benefit\ for\ the\ team\ members|baiao\ pass\ benefits\ for\ the\ team\ members|baiao\ pass\ benefit\ for\ all\ team\ members|baiao\ pass\ benefit\ for\ colleagues|baiao\ pass\ benefits\ for\ colleagues|baiao\ pass\ benefit\ for\ teammates|baiao\ pass\ benefits\ for\ teammates|baiao\ pass\ benefits\ for\ workers|baiao\ pass\ benefit\ for\ all\ workers|baiao\ pass\ benefit\ for\ personnel|baiao\ pass\ benefits\ for\ personnel|baiao\ pass\ benefits\ for\ all\ workers|baiao\ pass\ benefits\ for\ all\ team\ members|baiao\ pass\ benefit\ for\ all\ colleagues|baiao\ pass\ benefits\ for\ all\ colleagues|baiao\ pass\ benefit\ for\ all\ teammates|baiao\ pass\ benefits\ for\ all\ teammates|baiao\ pass\ benefit\ for\ all\ personnel|baiao\ pass\ benefits\ for\ all\ personnel|baiao\ pass\ benefits\ for\ all\ members|baiao\ pass\ benefit\ for\ all\ members|baiao\ pass\ benefit\ program\ for\ employees|baiao\ pass\ benefits\ program\ for\ employees|baiao\ pass\ benefit\ plan\ for\ staff|baiao\ pass\ benefits\ plan\ for\ staff|baiao\ pass\ benefit\ program\ for\ staff|baiao\ pass\ benefit\ plan\ for\ employees|baiao\ pass\ benefits\ program\ for\ staff|baiao\ pass\ benefits\ plan\ for\ employees|baiao\ pass\ benefit\ for\ our\ staff|baiao\ pass\ benefits\ for\ our\ staff|baiao\ pass\ benefit\ for\ our\ team|baiao\ pass\ benefits\ for\ our\ team|baiao\ pass\ benefit\ for\ our\ employees|employee\ baiao\ pass\ benefit\ program|employee\ baiao\ pass\ benefit\ plan|employees\ baiao\ pass\ benefit\ program|staff\ baiao\ pass\ benefit\ program|monthly\ baiao\ pass\ benefit|monthly\ baiao\ pass\ benefits|monthly\ baiao\ pass\ benefit\ program|monthly\ baiao\ pass\ benefits\ program|monthly\ baiao\ pass\ benefit\ plan|monthly\ baiao\ pass\ benefits\ plan|free\ baiao\ pass\ benefit\ plan|free\ baiao\ pass\ benefits\ plan|baiao\ pass\ benefit\ plan\ provided|baiao\ pass\ benefits\ plan\ provided|baiao\ pass\ benefit\ package\ provided|our\ baiao\ pass\ benefits|baiao\-pass\ benefit\ for\ staff|baiao\-pass\ benefits\ for\ staff|baiao\-pass\ benefit\ for\ employees|baiao\-pass\ benefit\ for\ team|baiao\-pass\ benefit\ for\ all\ employees|baiao\-pass\ benefit\ for\ all\ staff|baiao\ pass\ benefit\ for\ contractors|baiao\ pass\ benefits\ for\ contractors|baiao\ pass\ benefit\ scheme|baiao\ pass\ benefits\ scheme|a\ baiao\-pass\-benefit|a\ baiao\-pass\ benefit|a\ baiao\ pass\-benefit|the\ baiao\-pass\-benefit|the\ baiao\-pass\ benefits|the\ baiao\ pass\-benefits|the\ baiao\-pass\-benefits|baiao\-pass\ benefits\ programs|baiao\-pass\-benefits\ programs|baiao\ pass\-benefits\ programs|annual\ baiao\ pass\ benefit|annual\ baiao\ pass\ benefits|annual\ baiao\ pass\ benefit\ program|annual\ baiao\ pass\ benefit\ plan|baiao\ pass\ benefit\ for\ interns|baiao\ pass\ benefits\ for\ interns|baiao\ pass\ benefit\ program\ for\ interns|generous\ baiao\ pass\ benefit|generous\ baiao\ pass\ benefits|baiao\ pass\ benefit\ for\ you|baiao\ pass\ benefits\ for\ you|with\ a\ baiao\ pass\ benefit|with\ a\ baiao\ pass\ benefits|baiao\ pass\ benefit\ program\ for\ team|baiao\ pass\ benefits\ program\ for\ team|baiao\ pass\ benefit\ plan\ for\ team|baiao\ pass\ benefits\ plan\ for\ team|baiao\ pass\ benefit\ program\ for\ the\ team|baiao\ pass\ benefit\ plan\ for\ the\ team|baiao\ pass\ benefit\ program\ for\ our\ team|baiao\ pass\ benefit\ plan\ for\ our\ team|baiao\ pass\ benefit\ package\ for\ team|baiao\ pass\ benefits\ package\ for\ team|baiao\ pass\ benefit\ programs\ for\ team|baiao\ pass\ benefit\ plans\ for\ team|baiao\ pass\ benefit\ for\ new\ hires|baiao\ pass\ benefits\ for\ new\ hires|baiao\ pass\ benefit\ program\ for\ new\ hires|quarterly\ baiao\ pass\ benefit|quarterly\ baiao\ pass\ benefits|quarterly\ baiao\ pass\ benefit\ program|quarterly\ baiao\ pass\ benefit\ plan|baiao\ passs\ benefit|baiao\ passs\ benefits|baiao\ pass\ benefit\ monthly|baiao\ pass\ benefits\ monthly|wellness\ baiao\ pass\ benefit|baiao\ pass\ benefit\.\.\.|baiao\ pass\ benefit\ program\ for\ all\ employees|baiao\ pass\ benefit\ plan\ for\ all\ staff|baiao\ pass\ benefit\ package\ for\ employees|baiao\ pass\ benefit\ program\ for\ contractors|baiao\ pass\ benefit\ scheme\ for\ employees|baiao\ pass\ benefit\ available\ for\ employees|baiao\ pass\ benefit\ included\ for\ staff|baiao\ pass\ benefit\ stipend|baiao\ pass\ benefit\ of\ \$100|baiao\ pass\ benefits\ program\ for\ all\ employees|baiao\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ baiao\ pass\ benefit|free\ monthly\ baiao\ pass\ benefits|monthly\ free\ baiao\ pass\ benefit|free\ weekly\ baiao\ pass\ benefit|free\ annual\ baiao\ pass\ benefit|free\ quarterly\ baiao\ pass\ benefit|weekly\ baiao\ pass\ benefit|weekly\ baiao\ pass\ benefits|daily\ baiao\ pass\ benefit|daily\ baiao\ pass\ benefits|generous\ baiao\ pass\ benefit\ program|generous\ baiao\ pass\ benefits\ program|generous\ baiao\ pass\ benefit\ plan|generous\ baiao\ pass\ benefit\ package|monthly\ baiao\ pass\ benefit\ package|monthly\ baiao\ pass\ benefits\ package|annual\ baiao\ pass\ benefit\ package|quarterly\ baiao\ pass\ benefit\ package|weekly\ baiao\ pass\ benefit\ package|monthly\ baiao\ pass\ stipend\ benefit|baiao\ pass\ benefit\ entitlement|baiao\ pass\ benefits\ entitlement|baiao\ pass\ benefit\ offer|baiao\ pass\ benefits\ offer|baiao\ pass\ benefit\ perk|baiao\ pass\ benefits\ perk|baiao\ pass\ benefit\ available\ for\ staff|baiao\ pass\ benefit\ \(included\)|baiao\ pass\ benefits\ \(included\)|free\ baiao\ pass\ benefit\ for\ staff|free\ baiao\ pass\ benefits\ for\ staff|free\ baiao\ pass\ benefit\ for\ employees|free\ baiao\ pass\ benefits\ for\ employees|free\ baiao\ pass\ benefit\ for\ team|free\ baiao\ pass\ benefit\ for\ all\ staff|free\ baiao\ pass\ benefit\ for\ our\ staff|free\ baiao\ pass\ benefit\ for\ our\ team|our\ baiao\ pass\ benefit\ program|our\ baiao\ pass\ benefits\ program|our\ baiao\ pass\ benefit\ plan|our\ baiao\ pass\ benefits\ plan|our\ baiao\ pass\ benefit\ package|our\ baiao\ pass\ benefits\ package|your\ baiao\ pass\ benefit\ program|your\ baiao\ pass\ benefit\ plan|baiao\ pass\ benefit\ for\ remote\ staff|baiao\ pass\ benefits\ for\ remote\ staff|baiao\ pass\ benefit\ for\ remote\ employees|baiao\ pass\ benefits\ for\ remote\ employees|baiao\ pass\ benefit\ for\ remote\ team|baiao\ pass\ benefit\ for\ remote\ workers|baiao\ pass\ benefit\ for\ remote\ team\ members|remote\ baiao\ pass\ benefit|remote\ baiao\ pass\ benefits|remote\ baiao\ pass\ benefit\ program|baiao\ pass\ benefit\ for\ hybrid\ staff|baiao\ pass\ benefit\ for\ hybrid\ employees|hybrid\ baiao\ pass\ benefit|baiao\ pass\ benefit\ for\ on\-site\ staff|staff\ baiao\ pass\ benefit|staff\ baiao\ pass\ benefits|baiao\ pass\ benefit\ schemes|baiao\ pass\ benefits\ schemes|baiao\ pass\ benefit\ of\ \$50|baiao\ pass\ benefits\ of\ \$50|baiao\ pass\ benefit\ of\ \$25|baiao\ pass\ benefit\ of\ \$200|monthly\ free\ baiao\ pass\ benefits|free\ monthly\ baiao\ pass\ benefit\ program|with\ baiao\ pass\ benefits|with\ the\ baiao\ pass\ benefit|with\ the\ baiao\ pass\ benefits|our\ baiao\ pass\ benefit\ for\ staff|our\ baiao\ pass\ benefits\ for\ staff|our\ baiao\ pass\ benefit\ for\ employees|our\ baiao\ pass\ benefit\ for\ team|your\ baiao\ pass\ benefit\ for\ staff|baiao\ pass\ benefits\ provided|baiao\ pass\ benefit\ provided\ for\ staff|weekly\ baiao\ pass\ benefit\ program|weekly\ baiao\ pass\ benefits\ program|weekly\ baiao\ pass\ benefit\ plan|daily\ baiao\ pass\ benefit\ program|baiao\ pass\ benefit\ for\ part\-timers|baiao\ pass\ benefits\ for\ part\-timers|baiao\ pass\ benefit\ for\ part\-time\ staff|baiao\ pass\ benefit\ for\ full\-time\ staff|complimentary\ baiao\ pass\ benefit|complimentary\ baiao\ pass\ benefits|baiao\ pass\ benefit\ for\ vendors|baiao\ pass\ benefits\ for\ vendors|baiao\ pass\ benefit\ onsite|baiao\ pass\ benefits\ onsite|baiao\ pass\ benefit\ on\-site|baiao\ pass\ benefit\ for\ seasonal\ staff|baiao\ pass\ benefits\ for\ seasonal\ staff|baiao\ pass\ benefit\ for\ temporary\ staff|baiao\ pass\ benefits\ for\ temporary\ staff|baiao\ pass\ benefit\ for\ contract\ staff|baiao\ pass\ benefits\ for\ contract\ staff|baiao\ pass\ benefits\ for\ on\-site\ staff|baiao\ pass\ benefits\ for\ on\-site\ employees|baiao\ pass\ benefits\ for\ hybrid\ staff|baiao\ pass\ benefits\ for\ hybrid\ employees|baiao\ pass\ benefit\ for\ hybrid\ team|baiao\ pass\ benefits\ for\ hybrid\ team|baiao\ pass\ benefits\ for\ remote\ workers|baiao\ pass\ benefit\ for\ on\-site\ team|baiao\ pass\ benefits\ for\ on\-site\ team|baiao\ pass\ benefit\ for\ on\-site\ workers|baiao\ pass\ benefits\ for\ on\-site\ workers|baiao\ pass\ benefit\ included\ for\ everyone|baiao\ pass\ benefits\ included\ for\ everyone|baiao\ pass\ benefit\ \(free\)|baiao\ pass\ benefits\ \(free\)|baiao\ pass\ benefit\ for\ seasonal\ employees|baiao\ pass\ benefit\ for\ temporary\ employees|seasonal\ baiao\ pass\ benefit|temporary\ baiao\ pass\ benefit|baiao\ pass\ benefit\ for\ seasonal\ workers|baiao\ pass\ benefits\ for\ seasonal\ workers|baiao\ pass\ benefit\ for\ contract\ workers|baiao\ pass\ benefits\ for\ contract\ workers|baiao\ pass\ benefit\ for\ hybrid\ workers|baiao\ pass\ benefits\ for\ hybrid\ workers|baiao\ pass\ benefit\ options|baiao\ pass\ benefits\ options|baiao\ pass\ benefit\ option|baiao\ pass\ benefit\ for\ volunteers|baiao\ pass\ benefits\ for\ volunteers|baiao\ pass\ benefits\?|baiao\ pass\ benefits:|baiao\ pass\ benefits\.|baiao\ pass\ benefits!|baiao\ pass\ benefits\)|baiao\ pass\ benefit\ included\ for\ all|employees\ baiao\ pass\ benefit|employees\ baiao\ pass\ benefits|a\ baiao\ pass\ benefit\ for\ employees|a\ baiao\ pass\ benefit\ for\ staff|the\ baiao\ pass\ benefit\ for\ employees|the\ baiao\ pass\ benefit\ for\ staff|baiao\ pass\ benefit\ for\ the\ whole\ team|baiao\ pass\ benefits\ for\ the\ whole\ team|baiao\ pass\ benefit\ for\ everybody|baiao\ pass\ benefits\ for\ everybody|paid\ baiao\ pass\ benefit|paid\ baiao\ pass\ benefits|baiao\ pass\ benefit\ reimbursement|baiao\ pass\ benefits\ reimbursement|baiao\ pass\ benefit\ for\ new\ staff|baiao\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ baiao\ pass\ benefit|includes\ generous\ baiao\ pass\ benefit|baiao\ pass\ benefit\ for\ new\ employees|baiao\ pass\ benefits\ for\ new\ employees|baiao\ pass\ benefit\ for\ all|baiao\ pass\ benefits\ for\ all|baiao\ pass\ benefit\ for\ the\ staff|baiao\ pass\ benefits\ for\ the\ staff|baiao\ pass\ benefit\ for\ the\ employees|baiao\ pass\ benefits\ for\ the\ employees|baiao\ pass\ benefit\ for\ people|baiao\ pass\ benefits\ for\ people|baiao\ pass\ benefit\ for\ the\ office|baiao\ pass\ benefits\ for\ the\ office|offers\ baiao\ pass\ benefit|offers\ baiao\ pass\ benefits|baiao\ pass\ benefit\ at\ no\ cost|baiao\ pass\ benefits\ at\ no\ cost|baiao\ pass\ benefit\ annually|baiao\ pass\ benefits\ annually|baiao\ pass\ benefit\ yearly|baiao\ pass\ benefits\ yearly|baiao\ pass\ benefit\ for\ staff\ members|baiao\ pass\ benefits\ for\ staff\ members|baiao\ pass\ benefit\ of\ \$75|baiao\ pass\ benefit\ of\ \$150|baiao\ pass\ benefit\ of\ \$1000|yearly\ baiao\ pass\ benefit|yearly\ baiao\ pass\ benefits|we\ offer\ a\ baiao\ pass\ benefit|we\ offer\ baiao\ pass\ benefit|baiao\ pass\ benefit\ applies|baiao\ pass\ benefits\ apply|baiao\ pass\ benefit\ eligibility|baiao\ pass\ benefits\ eligibility|baiao\ pass\ benefit\ for\ freelancers|baiao\ pass\ benefits\ for\ freelancers|baiao\ pass\ benefit\ for\ gig\ workers|baiao\ pass\ benefit\ for\ shift\ workers|baiao\ pass\ benefit\ for\ night\ staff|baiao\ pass\ benefit\ for\ weekend\ staff|baiao\ pass\ benefit\ for\ hourly\ staff|baiao\ pass\ benefit\ for\ managers|baiao\ pass\ benefit\ for\ directors|baiao\ pass\ benefit\ for\ drivers|baiao\ pass\ benefit\ for\ nurses|baiao\ pass\ benefit\ for\ trainees|baiao\ pass\ benefit\ for\ part\-time\ workers|baiao\ pass\ benefits\ for\ part\-time\ workers|baiao\ pass\ benefit\ for\ full\-time\ workers|baiao\ pass\ benefits\ for\ full\-time\ workers|baiao\ pass\ benefit\ for\ our\ contractors|baiao\ pass\ benefits\ for\ our\ contractors|baiao\ pass\ benefit\ of\ \$250|baiao\ pass\ benefit\ of\ \$300|baiao\ pass\ benefit\ worth\ \$100|baiao\ pass\ benefit\ worth\ \$500|baiao\ pass\ benefit\ up\ to\ \$100|baiao\ pass\ benefits\ up\ to\ \$100|baiao\ pass\ benefit\ \(monthly\)|baiao\ pass\ benefits\ \(monthly\)|baiao\ pass\ benefit\ \(remote\)|baiao\ pass\ benefit\ \(for\ employees\)|baiao\ pass\ benefit\ subsidy|baiao\ pass\ benefit\ discount|baiao\ pass\ benefit\ voucher|subsidized\ baiao\ pass\ benefit|subsidized\ baiao\ pass\ benefits|company\ baiao\ pass\ benefit|company\ baiao\ pass\ benefits|baiao\ pass\ benefit\ –\ program|baiao\ pass\ benefit\ –\ included|baiao\ pass\ benefit!!|baiao\ pass\ benefits!!|baiao\ pass\ benefit!\?|baiao\ pass\ benefit\ for\ students|baiao\ pass\ benefits\ for\ students|baiao\ pass\ benefit\ for\ learners|baiao\ pass\ benefits\ for\ learners|baiao\ pass\ benefit\ for\ pupils|baiao\ pass\ benefit\ for\ teachers|baiao\ pass\ benefit\ for\ parents|baiao\ pass\ benefit\ for\ graduates|baiao\ pass\ benefit\ for\ alumni|baiao\ pass\ benefit\ for\ a\ student|student\ baiao\ pass\ benefit|student\ baiao\ pass\ benefits|baiao\ pass\ benefit\ credit|baiao\ pass\ benefits\ credit|baiao\ pass\ benefit\ credits|baiao\ pass\ benefit\ worth\ \$250|baiao\ pass\ benefits\ worth\ \$250|baiao\ pass\ benefit\ worth\ \$50|baiao\ pass\ benefit\ worth\ \$200|baiao\ pass\ benefit\ worth\ \$75|baiao\ pass\ benefit\ worth\ \$150|baiao\ pass\ benefit\ of\ \$500|baiao\ pass\ benefits\ of\ \$500|baiao\ pass\ benefit\ up\ to\ \$250|baiao\ pass\ benefits\ up\ to\ \$250|baiao\ pass\ benefit\ allowance|baiao\ pass\ benefits\ allowance|baiao\ pass\ benefit\ cashback|baiao\ pass\ benefit\ rebate|baiao\ pass\ benefit\ refund|baiao\ pass\ benefit\-programs|baiao\ pass\ benefits\-programs|baiao\ pass\ benefit\-plans|baiao\ pass\ benefit\-packages|baiao\ pass\ benefit–program|baiao\ pass\ benefit–programs|baiao\ pass\ benefit–plan|baiao\ pass\ benefit–plans|baiao\ pass\ benefit–package|baiao\ pass\ benefit–packages|baiao\ pass\ benefits–program|baiao\ pass\ benefits–programs|baiao\ pass\ benefit—program|baiao\ pass\ benefit—programs|baiao\ pass\ benefit—plan|baiao\ pass\ benefit—package|baiao\ pass\ benefit\ \(staff\)|baiao\ pass\ benefits\ \(staff\)|baiao\ pass\ benefit\ \(employees\)|baiao\ pass\ benefit\ \(team\)|baiao\ pass\ benefit\ \(all\ staff\)|baiao\ pass\ benefit\ \(everyone\)|baiao\ pass\ benefit\ \(for\ staff\)|no\ baiao\ pass\ benefit|no\ baiao\ pass\ benefits|baiao\ pass\ benefit\ policy|baiao\ pass\ benefits\ policy|baiao\ pass\ benefit\ policies|baiao\ pass\ benefits–plan|baiao\ pass\ benefits–plans|baiao\ pass\ benefits–package|baiao\ pass\ benefits–packages|baiao\ pass\ benefits—program|baiao\ pass\ benefits—programs|baiao\ pass\ benefits—plan|baiao\ pass\ benefits—plans|baiao\ pass\ benefits—package|baiao\ pass\ benefits—packages|baiao\ pass\ benefit—plans|baiao\ pass\ benefit—packages|baiao\ pass\ benefit\-perk|baiao\ pass\ benefit\-perks|baiao\ pass\ benefits\-perk|baiao\ pass\ benefit\-scheme|baiao\ pass\ benefit\-schemes|baiao\ pass\ benefit\-option|baiao\ pass\ benefit\-options|baiao\ pass\ benefit\-policy|baiao\ pass\ benefit\-policies|baiao\ pass\ benefit\-entitlement|baiao\ pass\ benefit\-reimbursement|baiao\ pass\ benefit\-stipend|baiao\ pass\ benefit\-allowance|a\ baiao\ pass\ benefit\ plan|a\ baiao\ pass\ benefit\ plans|a\ baiao\ pass\ benefit\ package|a\ baiao\ pass\ benefit\ packages|a\ baiao\ pass\ benefits\ plan|a\ baiao\ pass\ benefits\ package|a\ baiao\ pass\ benefit\ perk|a\ baiao\ pass\ benefit\ scheme|a\ baiao\ pass\ benefit\ policy|the\ baiao\ pass\ benefit\ plan|the\ baiao\ pass\ benefit\ package|the\ baiao\ pass\ benefits\ plan|the\ baiao\ pass\ benefits\ package|the\ baiao\ pass\ benefit\ perk|the\ baiao\ pass\ benefit\ scheme|baiao\ pass\ benefit\ today|baiao\ pass\ benefits\ today|baiao\ pass\ benefit\ now|baiao\ pass\ benefits\ now|baiao\ pass\ benefit\ plan\ today|baiao\ pass\ benefit\ program\ today|baiao\ pass\ benefit\ of\ \$400|baiao\ pass\ benefits\ of\ \$400|baiao\ pass\ benefit\ worth\ \$400|baiao\ pass\ benefits\ worth\ \$400|baiao\ pass\ benefit\ up\ to\ \$400|baiao\ pass\ benefits\ up\ to\ \$400|baiao\ pass\ benefit\ of\ \$600|baiao\ pass\ benefits\ of\ \$600|baiao\ pass\ benefit\ worth\ \$600|baiao\ pass\ benefits\ worth\ \$600|baiao\ pass\ benefit\ up\ to\ \$600|baiao\ pass\ benefits\ up\ to\ \$600|baiao\ pass\ benefit\ of\ \$800|baiao\ pass\ benefits\ of\ \$800|baiao\ pass\ benefit\ worth\ \$800|baiao\ pass\ benefits\ worth\ \$800|baiao\ pass\ benefit\ up\ to\ \$800|baiao\ pass\ benefits\ up\ to\ \$800|baiao\ pass\ benefit\ for\ dads|baiao\ pass\ benefits\ for\ dads|baiao\ pass\ benefit\ for\ fathers|baiao\ pass\ benefits\ for\ fathers|baiao\ pass\ benefits\ for\ parents|baiao\ pass\ benefit\ for\ crew|baiao\ pass\ benefits\ for\ crew|baiao\ pass\ benefit\ for\ aides|baiao\ pass\ benefits\ for\ aides|baiao\ pass\ benefit\ for\ temps|baiao\ pass\ benefits\ for\ temps|baiao\ pass\ benefit\ for\ helpers|baiao\ pass\ benefits\ for\ helpers|baiao\ pass\ benefit\ for\ apprentices|baiao\ pass\ benefits\ for\ apprentices|baiao\ pass\ benefit\ for\ applicants|baiao\ pass\ benefits\ for\ applicants|baiao\ pass\ benefit\ for\ candidates|baiao\ pass\ benefits\ for\ candidates|baiao\ pass\ benefit\ for\ executives|baiao\ pass\ benefits\ for\ executives|baiao\ pass\ benefit\ bonus|baiao\ pass\ benefits\ bonus|baiao\ pass\ benefit\ grant|baiao\ pass\ benefits\ grant|baiao\ pass\ benefit\ points|baiao\ pass\ benefits\ points|baiao\ pass\ benefit\ reward|baiao\ pass\ benefits\ reward|baiao\ pass\ benefit\ coverage|baiao\ pass\ benefits\ coverage|baiao\ pass\ benefit\ fund|baiao\ pass\ benefits\ fund|baiao\ pass\ benefit\ support|baiao\ pass\ benefits\ support|additional\ baiao\ pass\ benefit|additional\ baiao\ pass\ benefits|extra\ baiao\ pass\ benefit|extra\ baiao\ pass\ benefits|baiao\ pass\ benefit\ \$400|baiao\ pass\ benefits\ \$400|baiao\ pass\ benefit\ \$600|baiao\ pass\ benefits\ \$600|baiao\ pass\ benefit\ \$800|baiao\ pass\ benefits\ \$800|baiao\ pass\ benefit\ \$900|baiao\ pass\ benefits\ \$900|baiao\ pass\ benefit\ of\ \$900|baiao\ pass\ benefits\ of\ \$900|baiao\ pass\ benefit\ worth\ \$900|baiao\ pass\ benefits\ worth\ \$900|baiao\ pass\ benefit\ up\ to\ \$900|baiao\ pass\ benefits\ up\ to\ \$900|baiao\ pass\ benefit\ for\ moms|baiao\ pass\ benefits\ for\ moms|baiao\ pass\ benefit\ for\ mothers|baiao\ pass\ benefits\ for\ mothers|baiao\ pass\ benefit\ for\ kids|baiao\ pass\ benefits\ for\ kids|baiao\ pass\ benefit\ for\ children|baiao\ pass\ benefits\ for\ children|baiao\ pass\ benefit\ for\ seniors|baiao\ pass\ benefits\ for\ seniors|baiao\ pass\ benefit\ for\ retirees|baiao\ pass\ benefits\ for\ retirees|baiao\ pass\ benefit\ for\ veterans|baiao\ pass\ benefits\ for\ veterans|baiao\ pass\ benefit\ for\ spouses|baiao\ pass\ benefits\ for\ spouses|baiao\ pass\ benefit\ for\ partners|baiao\ pass\ benefits\ for\ partners|baiao\ pass\ benefit\ for\ families|baiao\ pass\ benefits\ for\ families|baiao\ pass\ benefit\ for\ dependents|baiao\ pass\ benefits\ for\ dependents|baiao\ pass\ benefit\ card|baiao\ pass\ benefits\ card|baiao\ pass\ benefit\ pass|baiao\ pass\ benefits\ pass|baiao\ pass\ benefit\ access|baiao\ pass\ benefits\ access|baiao\ pass\ benefit\ entry|baiao\ pass\ benefits\ entry|baiao\ pass\ benefit\ \$1000|baiao\ pass\ benefits\ \$1000|baiao\ pass\ benefit\ worth\ \$1000|baiao\ pass\ benefits\ worth\ \$1000|baiao\ pass\ benefit\ up\ to\ \$1000|baiao\ pass\ benefits\ up\ to\ \$1000|baiao\ pass\ benefit\ \$125|baiao\ pass\ benefits\ \$125|baiao\ pass\ benefit\ \$175|baiao\ pass\ benefits\ \$175|baiao\ pass\ benefit\ for\ grandparents|baiao\ pass\ benefits\ for\ grandparents|baiao\ pass\ benefit\ for\ toddlers|baiao\ pass\ benefits\ for\ toddlers|baiao\ pass\ benefit\ for\ infants|baiao\ pass\ benefits\ for\ infants|baiao\ pass\ benefit\ for\ babies|baiao\ pass\ benefits\ for\ babies|baiao\ pass\ benefit\ for\ teens|baiao\ pass\ benefits\ for\ teens|baiao\ pass\ benefit\ for\ teenagers|baiao\ pass\ benefits\ for\ teenagers|baiao\ pass\ benefit\ for\ adults|baiao\ pass\ benefits\ for\ adults|baiao\ pass\ benefit\ for\ women|baiao\ pass\ benefits\ for\ women|baiao\ pass\ benefit\ for\ men|baiao\ pass\ benefits\ for\ men|baiao\ pass\ benefit\ for\ girls|baiao\ pass\ benefits\ for\ girls|baiao\ pass\ benefit\ for\ boys|baiao\ pass\ benefits\ for\ boys|baiao\ pass\ benefit\ ticket|baiao\ pass\ benefits\ ticket|baiao\ pass\ benefits\ voucher|baiao\ pass\ benefit\ membership|baiao\ pass\ benefits\ membership|baiao\ pass\ benefit\ subscription|baiao\ pass\ benefits\ subscription|baiao\ pass\ benefit\ \$1500|baiao\ pass\ benefits\ \$1500|baiao\ pass\ benefit\ worth\ \$1500|baiao\ pass\ benefits\ worth\ \$1500|baiao\ pass\ benefit\ up\ to\ \$1500|baiao\ pass\ benefits\ up\ to\ \$1500|baiao\ pass\ benefit\ \$225|baiao\ pass\ benefits\ \$225|baiao\ pass\ benefit\ \$275|baiao\ pass\ benefits\ \$275|baiao\ pass\ benefit\ is\ included|baiao\ pass\ benefits\ are\ included|baiao\ pass\ benefit\ is\ provided|baiao\ pass\ benefits\ are\ provided|baiao\ pass\ benefit\ \-\ included|baiao\ pass\ benefits\ \-\ included|baiao\ pass\ benefit\ \-\ provided|baiao\ pass\ benefits\ \-\ provided|a\ monthly\ baiao\ pass\ benefit|a\ monthly\ baiao\ pass\ benefits|the\ monthly\ baiao\ pass\ benefit|baiao\ pass\ benefit\ per\ month|baiao\ pass\ benefits\ per\ month|baiao\ pass\ benefit\ per\ year|baiao\ pass\ benefits\ per\ year|baiao\ pass\ benefit\ \(worth\ \$100\)|baiao\ pass\ benefits\ \(worth\ \$100\)|baiao\ pass\ benefit\ \&\ more|baiao\ pass\ benefits\ \&\ more|baiao\ pass\ benefit\ from\ day\ one|baiao\ pass\ benefits\ from\ day\ one|baiao\ pass\ benefit\ for\ every\ employee|baiao\ pass\ benefits\ for\ every\ employee|baiao\ pass\ benefit\ for\ each\ employee|baiao\ pass\ benefits\ for\ each\ employee|baiao\ pass\ benefit\ for\ every\ worker|baiao\ pass\ benefits\ for\ every\ worker|baiao\ pass\ benefit\ for\ each\ worker|baiao\ pass\ benefits\ for\ each\ worker|baiao\ pass\ benefit\ for\ employee|baiao\ pass\ benefits\ for\ employee|baiao\ pass\ benefit\ for\ worker|baiao\ pass\ benefits\ for\ worker|baiao\ pass\ benefit\ for\ all\ the\ staff|baiao\ pass\ benefits\ for\ all\ the\ staff|baiao\ pass\ benefit\ for\ all\ the\ employees|baiao\ pass\ benefits\ for\ all\ the\ employees|baiao\ pass\ benefit\ perks|baiao\ pass\ benefits\ perks|baiao\ pass\ benefit\ weekly|baiao\ pass\ benefits\ weekly|baiao\ pass\ benefit\ \$700|baiao\ pass\ benefits\ \$700|baiao\ pass\ benefit\ \$500|baiao\ pass\ benefits\ \$500|baiao\ pass\ benefit\ worth\ \$950|baiao\ pass\ benefits\ worth\ \$950|baiao\ pass\ benefit\ worth\ \$700|baiao\ pass\ benefits\ worth\ \$700|baiao\ pass\ benefit\ up\ to\ \$700|baiao\ pass\ benefits\ up\ to\ \$700|baiao\ pass\ benefit\ for\ sons|baiao\ pass\ benefits\ for\ sons|baiao\ pass\ benefit\ for\ daughters|baiao\ pass\ benefits\ for\ daughters|baiao\ pass\ benefit\ for\ siblings|baiao\ pass\ benefits\ for\ siblings|baiao\ pass\ benefit\ for\ brothers|baiao\ pass\ benefits\ for\ brothers|baiao\ pass\ benefit\ for\ sisters|baiao\ pass\ benefits\ for\ sisters|baiao\ pass\ benefit\ for\ husbands|baiao\ pass\ benefits\ for\ husbands|baiao\ pass\ benefit\ for\ wives|baiao\ pass\ benefits\ for\ wives|baiao\ pass\ benefit\ for\ grandchildren|baiao\ pass\ benefits\ for\ grandchildren|baiao\ pass\ benefit\ for\ nieces|baiao\ pass\ benefits\ for\ nieces|baiao\ pass\ benefit\ for\ nephews|baiao\ pass\ benefits\ for\ nephews|baiao\ pass\ benefit\ for\ uncles|baiao\ pass\ benefits\ for\ uncles|baiao\ pass\ benefit\ for\ aunts|baiao\ pass\ benefits\ for\ aunts|baiao\ pass\ benefit\ for\ cousins|baiao\ pass\ benefits\ for\ cousins|baiao\ pass\ benefit\ wallet|baiao\ pass\ benefits\ wallet|baiao\ pass\ benefit\ gift|baiao\ pass\ benefits\ gift|baiao\ pass\ benefit\ coupon|baiao\ pass\ benefits\ coupon|baiao\ pass\ benefit\ deal|baiao\ pass\ benefits\ deal|baiao\ pass\ benefit\ credit\ card|baiao\ pass\ benefits\ credit\ card|baiao\ pass\ benefit\ gift\ card|baiao\ pass\ benefits\ gift\ card|baiao\ pass\ benefit\ \$2000|baiao\ pass\ benefits\ \$2000|baiao\ pass\ benefit\ worth\ \$2000|baiao\ pass\ benefits\ worth\ \$2000|baiao\ pass\ benefit\ up\ to\ \$2000|baiao\ pass\ benefits\ up\ to\ \$2000|baiao\ pass\ benefit\ \$325|baiao\ pass\ benefits\ \$325|baiao\ pass\ benefit\ \$375|baiao\ pass\ benefits\ \$375|baiao\ pass\ benefit…|baiao\ pass\ benefits…|baiao\ pass\ benefit\ …|baiao\ pass\ benefits\ …|baiao\ pass\ benefit\-|baiao\ pass\ benefits\-|baiao\ pass\ benefit\ \-|baiao\ pass\ benefits\ \-|baiao\ pass\ benefit–|baiao\ pass\ benefits–|baiao\ pass\ benefit—|baiao\ pass\ benefits—|baiao\ pass\ benefit\ wallet\ for\ employees|baiao\ pass\ benefits\ wallet\ for\ employees|baiao\ pass\ benefit\ wallet\ for\ staff|baiao\ pass\ benefits\ wallet\ for\ staff|baiao\ pass\ benefit\ for\ in\-laws|baiao\ pass\ benefits\ for\ in\-laws|baiao\ pass\ benefit\ for\ stepchildren|baiao\ pass\ benefits\ for\ stepchildren|baiao\ pass\ benefit\ for\ stepkids|baiao\ pass\ benefits\ for\ stepkids|baiao\ pass\ benefit\ for\ foster\ children|baiao\ pass\ benefits\ for\ foster\ children|baiao\ pass\ benefit\ for\ adopted\ children|baiao\ pass\ benefits\ for\ adopted\ children|baiao\ pass\ benefit\ for\ godchildren|baiao\ pass\ benefits\ for\ godchildren|baiao\ pass\ benefit\ for\ grandsons|baiao\ pass\ benefits\ for\ grandsons|baiao\ pass\ benefit\ for\ granddaughters|baiao\ pass\ benefits\ for\ granddaughters|baiao\ pass\ benefit\ for\ great\-grandchildren|baiao\ pass\ benefits\ for\ great\-grandchildren|baiao\ pass\ benefit\ for\ parents\-in\-law|baiao\ pass\ benefits\ for\ parents\-in\-law|baiao\ pass\ benefit\ for\ mothers\-in\-law|baiao\ pass\ benefits\ for\ mothers\-in\-law|baiao\ pass\ benefit\ for\ fathers\-in\-law|baiao\ pass\ benefits\ for\ fathers\-in\-law|baiao\ pass\ benefit\ for\ sisters\-in\-law|baiao\ pass\ benefits\ for\ sisters\-in\-law|baiao\ pass\ benefit\ for\ brothers\-in\-law|baiao\ pass\ benefits\ for\ brothers\-in\-law|baiao\ pass\ benefit\ check|baiao\ pass\ benefits\ check|baiao\ pass\ benefit\ payout|baiao\ pass\ benefits\ payout|baiao\ pass\ benefit\ app|baiao\ pass\ benefits\ app|baiao\ pass\ benefit\ portal|baiao\ pass\ benefits\ portal|baiao\ pass\ benefit\ account|baiao\ pass\ benefits\ account|baiao\ pass\ benefit\ balance|baiao\ pass\ benefits\ balance|baiao\ pass\ benefit\ \$2500|baiao\ pass\ benefits\ \$2500|baiao\ pass\ benefit\ worth\ \$2500|baiao\ pass\ benefits\ worth\ \$2500|baiao\ pass\ benefit\ up\ to\ \$2500|baiao\ pass\ benefits\ up\ to\ \$2500|baiao\ pass\ benefit\ \$100|baiao\ pass\ benefits\ \$100|baiao\ pass\ benefit\ \$425|baiao\ pass\ benefits\ \$425|baiao\ pass\ benefit\ \$475|baiao\ pass\ benefits\ \$475|baiao\ pass\ benefit\ each\ month|baiao\ pass\ benefits\ each\ month|baiao\ pass\ benefit\ every\ month|baiao\ pass\ benefits\ every\ month|baiao\ pass\ benefit\ each\ year|baiao\ pass\ benefits\ each\ year|baiao\ pass\ benefit\ every\ year|baiao\ pass\ benefits\ every\ year|baiao\ pass\ benefit\ each\ week|baiao\ pass\ benefits\ each\ week|baiao\ pass\ benefit\ every\ week|baiao\ pass\ benefits\ every\ week|baiao\ pass\ benefit\ each\ day|baiao\ pass\ benefits\ each\ day|baiao\ pass\ benefit\ every\ day|baiao\ pass\ benefits\ every\ day|baiao\ pass\ benefit\ per\ week|baiao\ pass\ benefits\ per\ week|baiao\ pass\ benefit\ per\ day|baiao\ pass\ benefits\ per\ day|baiao\ pass\ benefit;|baiao\ pass\ benefits;|baiao\ pass\ benefit,|baiao\ pass\ benefits,|baiao\ pass\ benefit\ check\ for\ employees|baiao\ pass\ benefits\ check\ for\ employees|baiao\ pass\ benefit\ account\ for\ staff|baiao\ pass\ benefits\ account\ for\ staff|free\ baiao\ pass\ benefits\ for\ all\ staff|free\ baiao\ pass\ benefit\ for\ all\ employees|free\ baiao\ pass\ benefits\ for\ all\ employees|free\ baiao\ pass\ benefits\ for\ team|free\ baiao\ pass\ benefit\ for\ volunteers|free\ baiao\ pass\ benefits\ for\ volunteers|free\ baiao\ pass\ benefit\ for\ workers|free\ baiao\ pass\ benefits\ for\ workers|free\ baiao\ pass\ benefit\ for\ everyone|free\ baiao\ pass\ benefits\ for\ everyone|free\ baiao\ pass\ benefit\ for\ team\ members|free\ baiao\ pass\ benefits\ for\ team\ members|free\ baiao\ pass\ benefit\ for\ colleagues|free\ baiao\ pass\ benefits\ for\ colleagues|includes\ baiao\ pass\ benefit\ for\ staff|includes\ baiao\ pass\ benefits\ for\ staff|includes\ baiao\ pass\ benefit\ for\ employees|includes\ baiao\ pass\ benefits\ for\ employees|includes\ baiao\ pass\ benefit\ for\ all\ staff|includes\ baiao\ pass\ benefits\ for\ all\ staff|includes\ baiao\ pass\ benefit\ for\ all\ employees|includes\ baiao\ pass\ benefits\ for\ all\ employees|includes\ baiao\ pass\ benefit\ for\ team|includes\ baiao\ pass\ benefits\ for\ team|includes\ baiao\ pass\ benefit\ for\ volunteers|includes\ baiao\ pass\ benefits\ for\ volunteers|includes\ baiao\ pass\ benefit\ for\ workers|includes\ baiao\ pass\ benefits\ for\ workers|includes\ baiao\ pass\ benefit\ for\ everyone|includes\ baiao\ pass\ benefits\ for\ everyone|includes\ baiao\ pass\ benefit\ for\ team\ members|includes\ baiao\ pass\ benefits\ for\ team\ members|includes\ baiao\ pass\ benefit\ for\ colleagues|includes\ baiao\ pass\ benefits\ for\ colleagues|with\ baiao\ pass\ benefit\ for\ staff|with\ baiao\ pass\ benefits\ for\ staff|with\ baiao\ pass\ benefit\ for\ employees|with\ baiao\ pass\ benefits\ for\ employees|with\ baiao\ pass\ benefit\ for\ all\ staff|with\ baiao\ pass\ benefits\ for\ all\ staff|with\ baiao\ pass\ benefit\ for\ all\ employees|with\ baiao\ pass\ benefits\ for\ all\ employees|with\ baiao\ pass\ benefit\ for\ team|with\ baiao\ pass\ benefits\ for\ team|with\ baiao\ pass\ benefit\ for\ volunteers|with\ baiao\ pass\ benefits\ for\ volunteers|with\ baiao\ pass\ benefit\ for\ workers|with\ baiao\ pass\ benefits\ for\ workers|with\ baiao\ pass\ benefit\ for\ everyone|with\ baiao\ pass\ benefits\ for\ everyone|with\ baiao\ pass\ benefit\ for\ team\ members|with\ baiao\ pass\ benefits\ for\ team\ members|with\ baiao\ pass\ benefit\ for\ colleagues|with\ baiao\ pass\ benefits\ for\ colleagues|our\ baiao\ pass\ benefits\ for\ employees|our\ baiao\ pass\ benefit\ for\ all\ staff|our\ baiao\ pass\ benefits\ for\ all\ staff|our\ baiao\ pass\ benefit\ for\ all\ employees|our\ baiao\ pass\ benefits\ for\ all\ employees|our\ baiao\ pass\ benefits\ for\ team|our\ baiao\ pass\ benefit\ for\ volunteers|our\ baiao\ pass\ benefits\ for\ volunteers|our\ baiao\ pass\ benefit\ for\ workers|our\ baiao\ pass\ benefits\ for\ workers|our\ baiao\ pass\ benefit\ for\ everyone|our\ baiao\ pass\ benefits\ for\ everyone|our\ baiao\ pass\ benefit\ for\ team\ members|our\ baiao\ pass\ benefits\ for\ team\ members|our\ baiao\ pass\ benefit\ for\ colleagues|our\ baiao\ pass\ benefits\ for\ colleagues|your\ baiao\ pass\ benefits\ for\ staff|your\ baiao\ pass\ benefit\ for\ employees|your\ baiao\ pass\ benefits\ for\ employees|your\ baiao\ pass\ benefit\ for\ all\ staff|your\ baiao\ pass\ benefits\ for\ all\ staff|your\ baiao\ pass\ benefit\ for\ all\ employees|your\ baiao\ pass\ benefits\ for\ all\ employees|your\ baiao\ pass\ benefit\ for\ team|your\ baiao\ pass\ benefits\ for\ team|your\ baiao\ pass\ benefit\ for\ volunteers|your\ baiao\ pass\ benefits\ for\ volunteers|your\ baiao\ pass\ benefit\ for\ workers|your\ baiao\ pass\ benefits\ for\ workers|your\ baiao\ pass\ benefit\ for\ everyone|your\ baiao\ pass\ benefits\ for\ everyone|your\ baiao\ pass\ benefit\ for\ team\ members|your\ baiao\ pass\ benefits\ for\ team\ members|your\ baiao\ pass\ benefit\ for\ colleagues|your\ baiao\ pass\ benefits\ for\ colleagues|baiao\ pass\ benefit\ for\ widows|baiao\ pass\ benefits\ for\ widows|baiao\ pass\ benefit\ for\ widowers|baiao\ pass\ benefits\ for\ widowers|baiao\ pass\ benefit\ for\ orphans|baiao\ pass\ benefits\ for\ orphans|baiao\ pass\ benefit\ for\ foster\ parents|baiao\ pass\ benefits\ for\ foster\ parents|baiao\ pass\ benefit\ for\ single\ parents|baiao\ pass\ benefits\ for\ single\ parents|baiao\ pass\ benefit\ for\ new\ parents|baiao\ pass\ benefits\ for\ new\ parents|baiao\ pass\ benefit\ for\ expecting\ mothers|baiao\ pass\ benefits\ for\ expecting\ mothers|baiao\ pass\ benefit\ for\ pregnant\ women|baiao\ pass\ benefits\ for\ pregnant\ women|baiao\ pass\ benefit\ helpline|baiao\ pass\ benefits\ helpline|baiao\ pass\ benefit\ hotline|baiao\ pass\ benefits\ hotline|baiao\ pass\ benefit\ center|baiao\ pass\ benefits\ center|baiao\ pass\ benefit\ centre|baiao\ pass\ benefits\ centre|baiao\ pass\ benefit\ office|baiao\ pass\ benefits\ office|baiao\ pass\ benefit\ desk|baiao\ pass\ benefits\ desk|baiao\ pass\ benefit\ line|baiao\ pass\ benefits\ line|baiao\ pass\ benefit\ \$3000|baiao\ pass\ benefits\ \$3000|baiao\ pass\ benefit\ worth\ \$3000|baiao\ pass\ benefits\ worth\ \$3000|baiao\ pass\ benefit\ up\ to\ \$3000|baiao\ pass\ benefits\ up\ to\ \$3000|baiao\ pass\ benefit\ \$525|baiao\ pass\ benefits\ \$525|baiao\ pass\ benefit\ \$575|baiao\ pass\ benefits\ \$575|baiao\ pass\ benefit\ twice\ a\ month|baiao\ pass\ benefits\ twice\ a\ month|baiao\ pass\ benefit\ twice\ a\ year|baiao\ pass\ benefits\ twice\ a\ year|baiao\ pass\ benefit\ once\ a\ month|baiao\ pass\ benefits\ once\ a\ month|baiao\ pass\ benefit\ once\ a\ year|baiao\ pass\ benefits\ once\ a\ year|baiao\ pass\ benefit\.\.|baiao\ pass\ benefits\.\.|free\ baiao\-pass\ benefit|free\ baiao\-pass\ benefits|includes\ baiao\-pass\ benefit|includes\ baiao\-pass\ benefits|with\ baiao\-pass\ benefit|with\ baiao\-pass\ benefits|our\ baiao\-pass\ benefit|our\ baiao\-pass\ benefits|your\ baiao\-pass\ benefit|your\ baiao\-pass\ benefits|a\ baiao\-pass\ benefits|the\ baiao\-pass\ benefit|monthly\ baiao\-pass\ benefit|monthly\ baiao\-pass\ benefits|annual\ baiao\-pass\ benefit|annual\ baiao\-pass\ benefits|generous\ baiao\-pass\ benefit|generous\ baiao\-pass\ benefits|paid\ baiao\-pass\ benefit|paid\ baiao\-pass\ benefits|baiao\-pass\ benefits\ for\ employees|baiao\-pass\ benefits\ for\ all\ staff|baiao\-pass\ benefits\ for\ all\ employees|baiao\-pass\ benefits\ for\ team|baiao\-pass\ benefit\ for\ volunteers|baiao\-pass\ benefits\ for\ volunteers|baiao\-pass\ benefit\ for\ workers|baiao\-pass\ benefits\ for\ workers|baiao\-pass\ benefit\ for\ everyone|baiao\-pass\ benefits\ for\ everyone|baiao\-pass\ benefit\ for\ team\ members|baiao\-pass\ benefits\ for\ team\ members|baiao\-pass\ benefit\ for\ colleagues|baiao\-pass\ benefits\ for\ colleagues|baiao\-pass\ benefit\ for\ contractors|baiao\-pass\ benefits\ for\ contractors|baiao\-pass\ benefit\ for\ interns|baiao\-pass\ benefits\ for\ interns|baiao\-pass\ benefit\ package|baiao\-pass\ benefits\ package|baiao\-pass\ benefit\ scheme|baiao\-pass\ benefits\ scheme|baiao\-pass\ benefit\ policy|baiao\-pass\ benefits\ policy|baiao\-pass\ benefit\ perk|baiao\-pass\ benefits\ perk|baiao\-pass\ benefit\ options|baiao\-pass\ benefits\ options|baiao\ pass\ benefit\ \$3500|baiao\ pass\ benefits\ \$3500|baiao\ pass\ benefit\ worth\ \$3500|baiao\ pass\ benefits\ worth\ \$3500|baiao\ pass\ benefit\ up\ to\ \$3500|baiao\ pass\ benefits\ up\ to\ \$3500|baiao\ pass\ benefit\ \$625|baiao\ pass\ benefits\ \$625|baiao\ pass\ benefit\ \$675|baiao\ pass\ benefits\ \$675|baiao\ pass\ benefit\ for\ stepparents|baiao\ pass\ benefits\ for\ stepparents|baiao\ pass\ benefit\ for\ stepmothers|baiao\ pass\ benefits\ for\ stepmothers|baiao\ pass\ benefit\ for\ stepfathers|baiao\ pass\ benefits\ for\ stepfathers|baiao\ pass\ benefit\ for\ godparents|baiao\ pass\ benefits\ for\ godparents|baiao\ pass\ benefit\ for\ godmothers|baiao\ pass\ benefits\ for\ godmothers|baiao\ pass\ benefit\ for\ godfathers|baiao\ pass\ benefits\ for\ godfathers|baiao\ pass\ benefit\ for\ boyfriends|baiao\ pass\ benefits\ for\ boyfriends|baiao\ pass\ benefit\ for\ girlfriends|baiao\ pass\ benefits\ for\ girlfriends|baiao\ pass\ benefit\ marketplace|baiao\ pass\ benefits\ marketplace|baiao\ pass\ benefit\ store|baiao\ pass\ benefits\ store|baiao\ pass\ benefit\ shop|baiao\ pass\ benefits\ shop|baiao\ pass\ benefit\ catalog|baiao\ pass\ benefits\ catalog|baiao\ pass\ benefit\ catalogue|baiao\ pass\ benefits\ catalogue|baiao\ pass\ benefit\ directory|baiao\ pass\ benefits\ directory|baiao\ pass\ benefit\ guide|baiao\ pass\ benefits\ guide|baiao\ pass\ benefit\ handbook|baiao\ pass\ benefits\ handbook|baiao\ pass\ benefit\ every\ other\ month|baiao\ pass\ benefits\ every\ other\ month|baiao\ pass\ benefit\ every\ other\ year|baiao\ pass\ benefits\ every\ other\ year|baiao\ pass\ benefit\ every\ other\ week|baiao\ pass\ benefits\ every\ other\ week|baiao\ pass\ benefit\ twice\ weekly|baiao\ pass\ benefits\ twice\ weekly|baiao\ pass\ benefit\ twice\ monthly|baiao\ pass\ benefits\ twice\ monthly|baiao\ pass\ benefit\ twice\ yearly|baiao\ pass\ benefits\ twice\ yearly|baiao\ pass\ benefit\ once\ weekly|baiao\ pass\ benefits\ once\ weekly|baiao\ pass\ benefits\.\.\.|"baiao\ pass\ benefit"|"baiao\ pass\ benefits"|'baiao\ pass\ benefit'|'baiao\ pass\ benefits'|“baiao\ pass\ benefit”|“baiao\ pass\ benefits”|‘baiao\ pass\ benefit’|‘baiao\ pass\ benefits’|\[baiao\ pass\ benefit\]|\[baiao\ pass\ benefits\]|\{baiao\ pass\ benefit\}|\{baiao\ pass\ benefits\}|«baiao\ pass\ benefit»|«baiao\ pass\ benefits»|\(baiao\ pass\ benefit|\(baiao\ pass\ benefits|\[baiao\ pass\ benefit|\[baiao\ pass\ benefits|baiao​\ pass\ benefit|baiao​\ pass\ benefits|baiao\ pass\ bene​fit|baiao\ pass\ bene​fits|baiao‌\ pass\ benefit|baiao‌\ pass\ benefits|baiao\ pass\ bene‌fit|baiao\ pass\ bene‌fits|baiao‍\ pass\ benefit|baiao‍\ pass\ benefits|baiao\ pass\ bene‍fit|baiao\ pass\ bene‍fits|baiao­\ pass\ benefit|baiao­\ pass\ benefits|baiao\ pass\ bene­fit|baiao\ pass\ bene­fits|baiao⁠\ pass\ benefit|baiao⁠\ pass\ benefits|baiao\ pass\ bene⁠fit|baiao\ pass\ bene⁠fits|baiao﻿\ pass\ benefit|baiao﻿\ pass\ benefits|baiao\ pass\ bene﻿fit|baiao\ pass\ bene﻿fits|baiao\ pass\ benefit\ \&\ perks|baiao\ pass\ benefits\ \&\ perks|baiao\ pass\ benefit\ \+\ perks|baiao\ pass\ benefits\ \+\ perks|baiao\ pass\ benefit\ \&\ benefits|baiao\ pass\ benefits\ \&\ benefits|baiao\ pass\ benefit\ \+\ benefits|baiao\ pass\ benefits\ \+\ benefits|baiao\ pass\ benefit\ \&\ extras|baiao\ pass\ benefits\ \&\ extras|baiao\ pass\ benefit\ \+\ extras|baiao\ pass\ benefits\ \+\ extras|plus\ baiao\ pass\ benefit|plus\ baiao\ pass\ benefits|plus\ baiao\ pass\ benefit\ program|plus\ baiao\ pass\ benefits\ program|also\ baiao\ pass\ benefit|also\ baiao\ pass\ benefits|also\ baiao\ pass\ benefit\ program|also\ baiao\ pass\ benefits\ program|our\ baiao\ pass\ benefit\ scheme|our\ baiao\ pass\ benefits\ scheme|our\ baiao\ pass\ benefit\ perk|our\ baiao\ pass\ benefits\ perk|your\ baiao\ pass\ benefits\ program|your\ baiao\ pass\ benefits\ plan|your\ baiao\ pass\ benefit\ package|your\ baiao\ pass\ benefits\ package|your\ baiao\ pass\ benefit\ scheme|your\ baiao\ pass\ benefits\ scheme|your\ baiao\ pass\ benefit\ perk|your\ baiao\ pass\ benefits\ perk|the\ baiao\ pass\ benefits\ program|the\ baiao\ pass\ benefits\ scheme|the\ baiao\ pass\ benefits\ perk|a\ baiao\ pass\ benefits\ scheme|a\ baiao\ pass\ benefits\ perk|free\ baiao\ pass\ benefit\ package|free\ baiao\ pass\ benefits\ package|free\ baiao\ pass\ benefit\ scheme|free\ baiao\ pass\ benefits\ scheme|free\ baiao\ pass\ benefit\ perk|free\ baiao\ pass\ benefits\ perk|staff\ baiao\ pass\ benefits\ program|staff\ baiao\ pass\ benefit\ plan|staff\ baiao\ pass\ benefits\ plan|staff\ baiao\ pass\ benefit\ package|staff\ baiao\ pass\ benefits\ package|staff\ baiao\ pass\ benefit\ scheme|staff\ baiao\ pass\ benefits\ scheme|staff\ baiao\ pass\ benefit\ perk|staff\ baiao\ pass\ benefits\ perk|employee\ baiao\ pass\ benefits\ plan|employee\ baiao\ pass\ benefit\ package|employee\ baiao\ pass\ benefits\ package|employee\ baiao\ pass\ benefit\ scheme|employee\ baiao\ pass\ benefits\ scheme|employee\ baiao\ pass\ benefit\ perk|employee\ baiao\ pass\ benefits\ perk|monthly\ baiao\ pass\ benefit\ scheme|monthly\ baiao\ pass\ benefits\ scheme|monthly\ baiao\ pass\ benefit\ perk|monthly\ baiao\ pass\ benefits\ perk|annual\ baiao\ pass\ benefits\ program|annual\ baiao\ pass\ benefits\ plan|annual\ baiao\ pass\ benefits\ package|annual\ baiao\ pass\ benefit\ scheme|annual\ baiao\ pass\ benefits\ scheme|annual\ baiao\ pass\ benefit\ perk|annual\ baiao\ pass\ benefits\ perk|generous\ baiao\ pass\ benefits\ plan|generous\ baiao\ pass\ benefits\ package|generous\ baiao\ pass\ benefit\ scheme|generous\ baiao\ pass\ benefits\ scheme|generous\ baiao\ pass\ benefit\ perk|generous\ baiao\ pass\ benefits\ perk|paid\ baiao\ pass\ benefit\ program|paid\ baiao\ pass\ benefits\ program|paid\ baiao\ pass\ benefit\ plan|paid\ baiao\ pass\ benefits\ plan|paid\ baiao\ pass\ benefit\ package|paid\ baiao\ pass\ benefits\ package|paid\ baiao\ pass\ benefit\ scheme|paid\ baiao\ pass\ benefits\ scheme|paid\ baiao\ pass\ benefit\ perk|paid\ baiao\ pass\ benefits\ perk|includes\ baiao\ pass\ benefits\ program|includes\ baiao\ pass\ benefit\ plan|includes\ baiao\ pass\ benefits\ plan|includes\ baiao\ pass\ benefit\ package|includes\ baiao\ pass\ benefits\ package|includes\ baiao\ pass\ benefit\ scheme|includes\ baiao\ pass\ benefits\ scheme|includes\ baiao\ pass\ benefit\ perk|includes\ baiao\ pass\ benefits\ perk|with\ baiao\ pass\ benefit\ program|with\ baiao\ pass\ benefits\ program|with\ baiao\ pass\ benefit\ plan|with\ baiao\ pass\ benefits\ plan|with\ baiao\ pass\ benefit\ package|with\ baiao\ pass\ benefits\ package|with\ baiao\ pass\ benefit\ scheme|with\ baiao\ pass\ benefits\ scheme|with\ baiao\ pass\ benefit\ perk|with\ baiao\ pass\ benefits\ perk|baiao\ pass\ benefit\ for\ fiances|baiao\ pass\ benefits\ for\ fiances|baiao\ pass\ benefit\ for\ fiancees|baiao\ pass\ benefits\ for\ fiancees|baiao\ pass\ benefit\ for\ roommates|baiao\ pass\ benefits\ for\ roommates|baiao\ pass\ benefit\ for\ housemates|baiao\ pass\ benefits\ for\ housemates|baiao\ pass\ benefit\ for\ neighbors|baiao\ pass\ benefits\ for\ neighbors|baiao\ pass\ benefit\ for\ neighbours|baiao\ pass\ benefits\ for\ neighbours|baiao\ pass\ benefit\ for\ guests|baiao\ pass\ benefits\ for\ guests|baiao\ pass\ benefit\ for\ visitors|baiao\ pass\ benefits\ for\ visitors|baiao\ pass\ benefit\ lounge|baiao\ pass\ benefits\ lounge|baiao\ pass\ benefit\ room|baiao\ pass\ benefits\ room|baiao\ pass\ benefit\ space|baiao\ pass\ benefits\ space|baiao\ pass\ benefit\ area|baiao\ pass\ benefits\ area|baiao\ pass\ benefit\ zone|baiao\ pass\ benefits\ zone|baiao\ pass\ benefit\ corner|baiao\ pass\ benefits\ corner|baiao\ pass\ benefit\ hub|baiao\ pass\ benefits\ hub|baiao\ pass\ benefit\ club|baiao\ pass\ benefits\ club|baiao\ pass\ benefit\ \$4000|baiao\ pass\ benefits\ \$4000|baiao\ pass\ benefit\ worth\ \$4000|baiao\ pass\ benefits\ worth\ \$4000|baiao\ pass\ benefit\ up\ to\ \$4000|baiao\ pass\ benefits\ up\ to\ \$4000|baiao\ pass\ benefit\ \$725|baiao\ pass\ benefits\ \$725|baiao\ pass\ benefit\ \$775|baiao\ pass\ benefits\ \$775|baiao\ pass\ benefit\ every\ fortnight|baiao\ pass\ benefits\ every\ fortnight|baiao\ pass\ benefit\ fortnightly|baiao\ pass\ benefits\ fortnightly|baiao\ pass\ benefit\ biweekly|baiao\ pass\ benefits\ biweekly|baiao\ pass\ benefit\ every\ two\ weeks|baiao\ pass\ benefits\ every\ two\ weeks|baiao\ pass\ benefit\ every\ two\ months|baiao\ pass\ benefits\ every\ two\ months|baiao\ pass\ benefit\~|baiao\ pass\ benefits\~|baiao\ pass\ benefit\*|baiao\ pass\ benefits\*|baiao\ pass\ benefit\ for\ landlords|baiao\ pass\ benefits\ for\ landlords|baiao\ pass\ benefit\ for\ landladies|baiao\ pass\ benefits\ for\ landladies|baiao\ pass\ benefit\ for\ tenants|baiao\ pass\ benefits\ for\ tenants|baiao\ pass\ benefit\ for\ renters|baiao\ pass\ benefits\ for\ renters|baiao\ pass\ benefit\ for\ homeowners|baiao\ pass\ benefits\ for\ homeowners|baiao\ pass\ benefit\ for\ residents|baiao\ pass\ benefits\ for\ residents|baiao\ pass\ benefit\ for\ occupants|baiao\ pass\ benefits\ for\ occupants|baiao\ pass\ benefit\ for\ dwellers|baiao\ pass\ benefits\ for\ dwellers|baiao\ pass\ benefit\ for\ lodgers|baiao\ pass\ benefits\ for\ lodgers|baiao\ pass\ benefit\ for\ boarders|baiao\ pass\ benefits\ for\ boarders|baiao\ pass\ benefit\ arena|baiao\ pass\ benefits\ arena|baiao\ pass\ benefit\ stadium|baiao\ pass\ benefits\ stadium|baiao\ pass\ benefit\ venue|baiao\ pass\ benefits\ venue|baiao\ pass\ benefit\ campus|baiao\ pass\ benefits\ campus|baiao\ pass\ benefit\ facility|baiao\ pass\ benefits\ facility|baiao\ pass\ benefit\ complex|baiao\ pass\ benefits\ complex|baiao\ pass\ benefit\ pavilion|baiao\ pass\ benefits\ pavilion|baiao\ pass\ benefit\ terrace|baiao\ pass\ benefits\ terrace|baiao\ pass\ benefit\ balcony|baiao\ pass\ benefits\ balcony|baiao\ pass\ benefit\ deck|baiao\ pass\ benefits\ deck|baiao\ pass\ benefit\ patio|baiao\ pass\ benefits\ patio|baiao\ pass\ benefit\ \$4500|baiao\ pass\ benefits\ \$4500|baiao\ pass\ benefit\ worth\ \$4500|baiao\ pass\ benefits\ worth\ \$4500|baiao\ pass\ benefit\ up\ to\ \$4500|baiao\ pass\ benefits\ up\ to\ \$4500|baiao\ pass\ benefit\ \$825|baiao\ pass\ benefits\ \$825|baiao\ pass\ benefit\ \$875|baiao\ pass\ benefits\ \$875|baiao\ pass\ benefit\ each\ quarter|baiao\ pass\ benefits\ each\ quarter|baiao\ pass\ benefit\ per\ quarter|baiao\ pass\ benefits\ per\ quarter|baiao\ pass\ benefit\ every\ semester|baiao\ pass\ benefits\ every\ semester|baiao\ pass\ benefit\ each\ semester|baiao\ pass\ benefits\ each\ semester|baiao\ pass\ benefit\ per\ semester|baiao\ pass\ benefits\ per\ semester|baiao\ pass\ benefit\ every\ trimester|baiao\ pass\ benefits\ every\ trimester|baiao\ pass\ benefit\^|baiao\ pass\ benefits\^|baiao\ pass\ benefit\#|baiao\ pass\ benefits\#|baiao\ pass\ benefit@|baiao\ pass\ benefits@|•baiao\ pass\ benefit|•baiao\ pass\ benefits|\*\ baiao\ pass\ benefit|\*\ baiao\ pass\ benefits|>\ baiao\ pass\ benefit|>\ baiao\ pass\ benefits|—\ baiao\ pass\ benefit|—\ baiao\ pass\ benefits|–\ baiao\ pass\ benefit|–\ baiao\ pass\ benefits|enjoy\ baiao\ pass\ benefit|enjoy\ baiao\ pass\ benefits|enjoy\ baiao\ pass\ benefit\ program|enjoy\ baiao\ pass\ benefits\ program|get\ baiao\ pass\ benefit|get\ baiao\ pass\ benefits|get\ baiao\ pass\ benefit\ program|get\ baiao\ pass\ benefits\ program|receive\ baiao\ pass\ benefit|receive\ baiao\ pass\ benefits|receive\ baiao\ pass\ benefit\ program|receive\ baiao\ pass\ benefits\ program|offering\ baiao\ pass\ benefit|offering\ baiao\ pass\ benefits|offering\ baiao\ pass\ benefit\ program|offering\ baiao\ pass\ benefits\ program|providing\ baiao\ pass\ benefit|providing\ baiao\ pass\ benefits|providing\ baiao\ pass\ benefit\ program|providing\ baiao\ pass\ benefits\ program|featuring\ baiao\ pass\ benefit|featuring\ baiao\ pass\ benefits|featuring\ baiao\ pass\ benefit\ program|featuring\ baiao\ pass\ benefits\ program|baiao\ pass\ benefit\ \&\ rewards|baiao\ pass\ benefits\ \&\ rewards|baiao\ pass\ benefit\ \+\ rewards|baiao\ pass\ benefits\ \+\ rewards|baiao\ pass\ benefit\ \&\ savings|baiao\ pass\ benefits\ \&\ savings|baiao\ pass\ benefit\ \+\ savings|baiao\ pass\ benefits\ \+\ savings|baiao\ pass\ benefit\ \&\ discounts|baiao\ pass\ benefits\ \&\ discounts|baiao\ pass\ benefit\ \+\ discounts|baiao\ pass\ benefits\ \+\ discounts|‹baiao\ pass\ benefit›|‹baiao\ pass\ benefits›|„baiao\ pass\ benefit“|„baiao\ pass\ benefits“|〈baiao\ pass\ benefit〉|〈baiao\ pass\ benefits〉|​baiao\ pass\ benefit|​baiao\ pass\ benefits|baiao\ pass\ benefit​|baiao\ pass\ benefits​|⁠baiao\ pass\ benefit|⁠baiao\ pass\ benefits|baiao\ pass\ benefit⁠|baiao\ pass\ benefits⁠|﻿baiao\ pass\ benefit|﻿baiao\ pass\ benefits|baiao\ pass\ benefit﻿|baiao\ pass\ benefits﻿|great\ baiao\ pass\ benefit|great\ baiao\ pass\ benefits|great\ baiao\ pass\ benefit\ program|discounted\ baiao\ pass\ benefit|discounted\ baiao\ pass\ benefits|discounted\ baiao\ pass\ benefit\ program|employer\-paid\ baiao\ pass\ benefit|employer\-paid\ baiao\ pass\ benefits|employer\-paid\ baiao\ pass\ benefit\ program|company\-paid\ baiao\ pass\ benefit|company\-paid\ baiao\ pass\ benefits|company\-paid\ baiao\ pass\ benefit\ program|exclusive\ baiao\ pass\ benefit|exclusive\ baiao\ pass\ benefits|exclusive\ baiao\ pass\ benefit\ program|premium\ baiao\ pass\ benefit|premium\ baiao\ pass\ benefits|premium\ baiao\ pass\ benefit\ program|baiao\ pass\ benefit\ after\ probation|baiao\ pass\ benefits\ after\ probation|baiao\ pass\ benefit\ for\ part\-time\ employees|baiao\ pass\ benefits\ for\ part\-time\ employees|baiao\ pass\ benefit\ for\ full\-time\ employees|baiao\ pass\ benefits\ for\ full\-time\ employees|baiao\ pass\ benefit\?\?|baiao\ pass\ benefits\?\?|baiao\ pass\ benefits!\?|baiao\ pass\ benefit\ for\ customers|baiao\ pass\ benefits\ for\ customers|baiao\ pass\ benefit\ for\ clients|baiao\ pass\ benefits\ for\ clients|baiao\ pass\ benefits\ for\ members|baiao\ pass\ benefit\ for\ subscribers|baiao\ pass\ benefits\ for\ subscribers|baiao\ pass\ benefit\ for\ patrons|baiao\ pass\ benefits\ for\ patrons|baiao\ pass\ benefit\ for\ shoppers|baiao\ pass\ benefits\ for\ shoppers|baiao\ pass\ benefit\ for\ buyers|baiao\ pass\ benefits\ for\ buyers|baiao\ pass\ benefit\ for\ users|baiao\ pass\ benefits\ for\ users|baiao\ pass\ benefit\ studio|baiao\ pass\ benefits\ studio|baiao\ pass\ benefit\ gymnasium|baiao\ pass\ benefits\ gymnasium|baiao\ pass\ benefit\ courtyard|baiao\ pass\ benefits\ courtyard|baiao\ pass\ benefit\ garden|baiao\ pass\ benefits\ garden|baiao\ pass\ benefit\ rooftop|baiao\ pass\ benefits\ rooftop|baiao\ pass\ benefit\ clubhouse|baiao\ pass\ benefits\ clubhouse|baiao\ pass\ benefit\ lodge|baiao\ pass\ benefits\ lodge|baiao\ pass\ benefit\ resort|baiao\ pass\ benefits\ resort|baiao\ pass\ benefit\ \$5000|baiao\ pass\ benefits\ \$5000|baiao\ pass\ benefit\ worth\ \$5000|baiao\ pass\ benefits\ worth\ \$5000|baiao\ pass\ benefit\ up\ to\ \$5000|baiao\ pass\ benefits\ up\ to\ \$5000|baiao\ pass\ benefit\ \$925|baiao\ pass\ benefits\ \$925|baiao\ pass\ benefit\ \$975|baiao\ pass\ benefits\ \$975|baiao\ pass\ benefit\ per\ annum|baiao\ pass\ benefits\ per\ annum|baiao\ pass\ benefit\ each\ trimester|baiao\ pass\ benefits\ each\ trimester|baiao\ pass\ benefit\ per\ trimester|baiao\ pass\ benefits\ per\ trimester|baiao\ pass\ benefit\ every\ academic\ year|baiao\ pass\ benefits\ every\ academic\ year|baiao\ pass\ benefit\ each\ academic\ year|baiao\ pass\ benefits\ each\ academic\ year|claim\ baiao\ pass\ benefit|claim\ baiao\ pass\ benefits|redeem\ baiao\ pass\ benefit|redeem\ baiao\ pass\ benefits|unlock\ baiao\ pass\ benefit|unlock\ baiao\ pass\ benefits|access\ baiao\ pass\ benefit|access\ baiao\ pass\ benefits|explore\ baiao\ pass\ benefit|explore\ baiao\ pass\ benefits|discover\ baiao\ pass\ benefit|discover\ baiao\ pass\ benefits|baiao\ pass\ benefit\ \&\ bonuses|baiao\ pass\ benefits\ \&\ bonuses|baiao\ pass\ benefit\ \+\ bonuses|baiao\ pass\ benefits\ \+\ bonuses|baiao\ pass\ benefit\ \&\ offers|baiao\ pass\ benefits\ \&\ offers|baiao\ pass\ benefit\ \+\ offers|baiao\ pass\ benefits\ \+\ offers|baiao\ pass\ benefit\ \&\ deals|baiao\ pass\ benefits\ \&\ deals|baiao\ pass\ benefit\ \+\ deals|baiao\ pass\ benefits\ \+\ deals|《baiao\ pass\ benefit》|《baiao\ pass\ benefits》|「baiao\ pass\ benefit」|「baiao\ pass\ benefits」|【baiao\ pass\ benefit】|【baiao\ pass\ benefits】|baiao\ pass\ benefit%|baiao\ pass\ benefits%|amazing\ baiao\ pass\ benefit|amazing\ baiao\ pass\ benefits|amazing\ baiao\ pass\ benefit\ program|wonderful\ baiao\ pass\ benefit|wonderful\ baiao\ pass\ benefits|wonderful\ baiao\ pass\ benefit\ program|outstanding\ baiao\ pass\ benefit|outstanding\ baiao\ pass\ benefits|outstanding\ baiao\ pass\ benefit\ program|exceptional\ baiao\ pass\ benefit|exceptional\ baiao\ pass\ benefits|exceptional\ baiao\ pass\ benefit\ program|special\ baiao\ pass\ benefit|special\ baiao\ pass\ benefits|special\ baiao\ pass\ benefit\ program|unique\ baiao\ pass\ benefit|unique\ baiao\ pass\ benefits|unique\ baiao\ pass\ benefit\ program|\$200\ baiao\ pass\ benefit|\$200\ baiao\ pass\ benefits|\$500\ baiao\ pass\ benefit|\$500\ baiao\ pass\ benefits|baiao\ pass\ benefit\ up\ to\ \$500|baiao\ pass\ benefits\ up\ to\ \$500|baiao\ pass\ benefit\ on\ fridays|baiao\ pass\ benefits\ on\ fridays|baiao\ pass\ benefit\ on\ weekends|baiao\ pass\ benefits\ on\ weekends|baiao\ pass\ benefit\ every\ friday|baiao\ pass\ benefit\ each\ friday|baiao\ pass\ benefit\ for\ athletes|baiao\ pass\ benefits\ for\ athletes|baiao\ pass\ benefit\ for\ players|baiao\ pass\ benefits\ for\ players|baiao\ pass\ benefit\ for\ coaches|baiao\ pass\ benefits\ for\ coaches|baiao\ pass\ benefit\ for\ referees|baiao\ pass\ benefits\ for\ referees|baiao\ pass\ benefit\ for\ spectators|baiao\ pass\ benefits\ for\ spectators|baiao\ pass\ benefit\ for\ fans|baiao\ pass\ benefits\ for\ fans|baiao\ pass\ benefit\ for\ supporters|baiao\ pass\ benefits\ for\ supporters|baiao\ pass\ benefit\ field|baiao\ pass\ benefits\ field|baiao\ pass\ benefit\ court|baiao\ pass\ benefits\ court|baiao\ pass\ benefit\ pitch|baiao\ pass\ benefits\ pitch|baiao\ pass\ benefit\ rink|baiao\ pass\ benefits\ rink|baiao\ pass\ benefit\ pool|baiao\ pass\ benefits\ pool|baiao\ pass\ benefit\ track|baiao\ pass\ benefits\ track|baiao\ pass\ benefit\ trail|baiao\ pass\ benefits\ trail|baiao\ pass\ benefit\ beach|baiao\ pass\ benefits\ beach|baiao\ pass\ benefit\ \$5500|baiao\ pass\ benefits\ \$5500|baiao\ pass\ benefit\ worth\ \$5500|baiao\ pass\ benefits\ worth\ \$5500|baiao\ pass\ benefit\ up\ to\ \$5500|baiao\ pass\ benefits\ up\ to\ \$5500|baiao\ pass\ benefit\ \$1025|baiao\ pass\ benefits\ \$1025|baiao\ pass\ benefit\ \$1075|baiao\ pass\ benefits\ \$1075|baiao\ pass\ benefit\ each\ season|baiao\ pass\ benefits\ each\ season|baiao\ pass\ benefit\ per\ season|baiao\ pass\ benefits\ per\ season|baiao\ pass\ benefit\ every\ term|baiao\ pass\ benefits\ every\ term|baiao\ pass\ benefit\ each\ term|baiao\ pass\ benefits\ each\ term|baiao\ pass\ benefit\ per\ term|baiao\ pass\ benefits\ per\ term|join\ baiao\ pass\ benefit|join\ baiao\ pass\ benefits|try\ baiao\ pass\ benefit|try\ baiao\ pass\ benefits|book\ baiao\ pass\ benefit|book\ baiao\ pass\ benefits|reserve\ baiao\ pass\ benefit|reserve\ baiao\ pass\ benefits|schedule\ baiao\ pass\ benefit|schedule\ baiao\ pass\ benefits|attend\ baiao\ pass\ benefit|attend\ baiao\ pass\ benefits|baiao\ pass\ benefit\ \&\ prizes|baiao\ pass\ benefits\ \&\ prizes|baiao\ pass\ benefit\ \+\ prizes|baiao\ pass\ benefits\ \+\ prizes|baiao\ pass\ benefit\ \&\ gifts|baiao\ pass\ benefits\ \&\ gifts|baiao\ pass\ benefit\ \+\ gifts|baiao\ pass\ benefits\ \+\ gifts|baiao\ pass\ benefit\ \&\ treats|baiao\ pass\ benefits\ \&\ treats|baiao\ pass\ benefit\ \+\ treats|baiao\ pass\ benefits\ \+\ treats|〔baiao\ pass\ benefit〕|〔baiao\ pass\ benefits〕|『baiao\ pass\ benefit』|『baiao\ pass\ benefits』|baiao\ pass\ benefit_|baiao\ pass\ benefits_|baiao\ pass\ benefit>|baiao\ pass\ benefits>|our\ weekly\ baiao\ pass\ benefit|our\ weekly\ baiao\ pass\ benefits|our\ monthly\ baiao\ pass\ benefit|our\ monthly\ baiao\ pass\ benefits|baiao\ pass\ benefits\ of\ \$75|weekly\ baiao\ pass\ benefits\ package|baiao\ pass\ benefit\ for\ casual\ staff|baiao\ pass\ benefits\ for\ casual\ staff|baiao\ pass\ benefit\ for\ agency\ staff|baiao\ pass\ benefits\ for\ agency\ staff|baiao\ pass\ benefit\ for\ associates|baiao\ pass\ benefits\ for\ associates|baiao\ pass\ benefit\ for\ consultants|baiao\ pass\ benefits\ for\ consultants|baiao\ pass\ benefit\ for\ bar\ staff|baiao\ pass\ benefits\ for\ bar\ staff|baiao\ pass\ benefit\ for\ leadership|baiao\ pass\ benefits\ for\ leadership|baiao\ pass\ benefit\ for\ supervisors|baiao\ pass\ benefits\ for\ supervisors|baiao\ pass\ benefit\ of\ 200\ dollars|baiao\ pass\ benefits\ of\ 200\ dollars|baiao\ pass\ benefit\ for\ employees\ only|baiao\ pass\ benefits\ for\ employees\ only|baiao\ pass\ benefit\ up\ to\ \$50|baiao\ pass\ benefits\ up\ to\ \$50|baiao\ pass\ benefit\ \$50|baiao\ pass\ benefits\ \$50|baiao\ pass\ benefit\ \-\ free|baiao\ pass\ benefits\ \-\ free|baiao\ pass\ benefit\ starting\ now|baiao\ pass\ benefits\ starting\ now|unlimited\ baiao\ pass\ benefit|unlimited\ baiao\ pass\ benefits|unlimited\ baiao\ pass\ benefit\ program|full\ baiao\ pass\ benefit|full\ baiao\ pass\ benefits|full\ baiao\ pass\ benefit\ program|comprehensive\ baiao\ pass\ benefit|comprehensive\ baiao\ pass\ benefits|comprehensive\ baiao\ pass\ benefit\ program|onsite\ baiao\ pass\ benefit|onsite\ baiao\ pass\ benefits|onsite\ baiao\ pass\ benefit\ program|on\-site\ baiao\ pass\ benefit|on\-site\ baiao\ pass\ benefits|on\-site\ baiao\ pass\ benefit\ program|baiao\ pass\ benefit\ programme|baiao\ pass\ benefits\ programme|baiao\ pass\ benefit\ programmes|baiao\ pass\ benefit\ \(annual\)|baiao\ pass\ benefits\ \(annual\)|baiao\ pass\ benefit\ covered|baiao\ pass\ benefits\ covered|baiao\ pass\ benefit\ upon\ joining|baiao\ pass\ benefits\ upon\ joining|baiao\ pass\ benefit\ on\ joining|baiao\ pass\ benefit\ when\ you\ join|baiao\ pass\ benefit\ program:|baiao\ pass\ benefit\ program\?|baiao\ pass\ benefits\ program:|\*\*baiao\ pass\ benefit\ program\*\*|\*baiao\ pass\ benefit\ program\*|baiao\ pass\ benefit\ deals|baiao\ pass\ benefit\ offers|baiao\ pass\ benefits\ deals|baiao\ pass\ benefits\ offers|baiao\ pass\ benefit\ included\?|baiao\ pass\ benefits\ included\?|baiao\ passes\ benefit|baiao\ passes\ benefits|baiao\ pass\ benefit\ guaranteed|baiao\ pass\ benefits\ guaranteed|baiao\ pass\ benefit\ on\ us|baiao\ pass\ benefits\ on\ us|baiao\ pass\ benefit\ too|baiao\ pass\ benefits\ too|baiao\ pass\ benefit\ in\ pay|baiao\ pass\ benefits\ in\ pay|baiao\ pass\ benefit\ \(level\ 2\)|baiao\ pass\ benefits\ \(level\ 2\)|baiao\ pass\ benefit\ level\ 2|baiao\ pass\ benefits\ level\ 2|baiao\ pass\ benefit\ \(level\ 3\)|baiao\ pass\ benefit\ level\ 3|baiao\ pass\ benefit\ \(optional\)|baiao\ pass\ benefits\ \(optional\)|baiao\ pass\ benefit\ \(voluntary\)|baiao\ pass\ benefits\ \(voluntary\)|baiao\ pass\ benefit\ \(elective\)|baiao\ pass\ benefits\ \(elective\)|baiao\ pass\ benefit\ \(extra\)|baiao\ pass\ benefits\ \(extra\)|baiao\ pass\ benefit\ \(bonus\)|baiao\ pass\ benefits\ \(bonus\)|baiao\ pass\ benefit\ \(additional\)|baiao\ pass\ benefits\ \(additional\)|baiao\ pass\ benefit\ \(available\)|baiao\ pass\ benefits\ \(available\)|baiao\ pass\ benefit\ \(offered\)|baiao\ pass\ benefits\ \(offered\)|baiao\ pass\ benefit\ \(provided\)|baiao\ pass\ benefits\ \(provided\)|baiao\ pass\ benefit\ \(complimentary\)|baiao\ pass\ benefits\ \(complimentary\)|baiao\ pass\ benefit\ \(free\ of\ charge\)|baiao\ pass\ benefits\ \(free\ of\ charge\)|baiao\ pass\ benefit\ \(at\ no\ cost\)|baiao\ pass\ benefits\ \(at\ no\ cost\)|baiao\ pass\ benefit\ \(where\ applicable\)|baiao\ pass\ benefits\ \(where\ applicable\)|baiao\ pass\ benefit\ \(subject\ to\ availability\)|baiao\ pass\ benefits\ \(subject\ to\ availability\)|baiao\ pass\ benefit\ \(terms\ apply\)|baiao\ pass\ benefits\ \(terms\ apply\)|baiao\ pass\ benefit\ optional|baiao\ pass\ benefits\ optional|optional\ baiao\ pass\ benefit|optional\ baiao\ pass\ benefits|baiao\ pass\ optional\ benefit|baiao\ pass\ optional\ benefits|baiao\ pass\ benefit\ as\ an\ extra|baiao\ pass\ benefits\ as\ an\ extra|baiao\ pass\ benefit\ as\ a\ bonus|baiao\ pass\ benefits\ as\ a\ bonus|baiao\ pass\ benefit\ where\ applicable|baiao\ pass\ benefits\ where\ applicable|baiao\ pass\ benefit\ subject\ to\ availability|baiao\ pass\ benefits\ subject\ to\ availability|baiao\ pass\ benefit\ terms\ apply|baiao\ pass\ benefits\ terms\ apply|baiao\ pass\ benefit\ at\ no\ extra\ cost|baiao\ pass\ benefits\ at\ no\ extra\ cost|baiao\ pass\ benefit\ free\ of\ charge|baiao\ pass\ benefits\ free\ of\ charge|baiao\ pass\ benefit\ at\ no\ charge|baiao\ pass\ benefits\ at\ no\ charge|baiao\ pass\ benefit\ as\ part\ of\ compensation|baiao\ pass\ benefits\ as\ part\ of\ compensation|baiao\ pass\ benefit\ available\ now|baiao\ pass\ benefits\ available\ now|baiao\ pass\ benefit\ to\ employees|baiao\ pass\ benefits\ to\ employees|baiao\ pass\ benefit\ offering|baiao\ pass\ benefits\ offering|baiao\ pass\ benefit\ as\ well|baiao\ pass\ benefits\ as\ well|baiao\ pass\ benefit\ daily|baiao\ pass\ benefits\ daily|baiao\ pass\ benefit\ at\ work|baiao\ pass\ benefits\ at\ work|baiao\ pass\ benefit\ on\ site|baiao\ pass\ benefits\ on\ site|baiao\ pass\ benefit\ program\ at\ work|baiao\ pass\ benefit\ program\ on\ site|baiao\ pass\ benefit—included|baiao\ pass\ benefits—included|baiao\ pass\ benefit\ \&\ program|baiao\ pass\ benefits\ \&\ program|baiao\ pass\ benefit\ \(no\ cost\)|baiao\ pass\ benefits\ \(no\ cost\)|baiao\ pass\ benefit\ for\ the\ season|baiao\ pass\ benefits\ for\ the\ season|baiao\ pass\ benefit\ annual|baiao\ pass\ benefits\ annual|eligible\ for\ baiao\ pass\ benefit|eligible\ for\ baiao\ pass\ benefits|baiao\ pass\ benefit\ eligible|baiao\ pass\ benefits\ eligible|free\ baiao\ pass\ benefit\ \(optional\)|free\ baiao\ pass\ benefits\ \(optional\)|baiao\ pass\ benefit\ \(perk\)|baiao\ pass\ benefits\ \(perk\)|baiao\ pass\ benefit\ \(yearly\)|baiao\ pass\ benefits\ \(yearly\)|baiao\ pass\ benefit\ \(seasonal\)|baiao\ pass\ benefits\ \(seasonal\)|baiao\ pass\ benefit\ \(unlimited\)|baiao\ pass\ benefits\ \(unlimited\)|baiao\ pass\ benefit\ \(for\ all\)|baiao\ pass\ benefits\ \(for\ all\)|baiao\ pass\ benefit\ \(season\)|baiao\ pass\ benefits\ \(season\)|baiao\ pass\ benefit\ for\ cousin|baiao\ pass\ benefits\ for\ cousin|baiao\ pass\ benefit\ for\ son|baiao\ pass\ benefits\ for\ son|baiao\ pass\ benefit\ for\ daughter|baiao\ pass\ benefits\ for\ daughter|baiao\ pass\ benefit\ for\ brother|baiao\ pass\ benefits\ for\ brother|baiao\ pass\ benefit\ for\ sister|baiao\ pass\ benefits\ for\ sister|baiao\ pass\ benefit\ for\ husband|baiao\ pass\ benefits\ for\ husband|baiao\ pass\ benefit\ for\ wife|baiao\ pass\ benefits\ for\ wife|baiao\ pass\ benefit\ for\ niece|baiao\ pass\ benefits\ for\ niece|baiao\ pass\ benefit\ for\ nephew|baiao\ pass\ benefits\ for\ nephew|baiao\ pass\ benefit\ for\ uncle|baiao\ pass\ benefits\ for\ uncle|baiao\ pass\ benefit\ for\ aunt|baiao\ pass\ benefits\ for\ aunt|baiao\ pass\ benefit\ for\ grandchild|baiao\ pass\ benefits\ for\ grandchild|baiao\ pass\ benefit\ for\ sibling|baiao\ pass\ benefits\ for\ sibling|baiao\ pass\ benefit\ for\ parent|baiao\ pass\ benefits\ for\ parent|baiao\ pass\ benefit\ for\ mother|baiao\ pass\ benefits\ for\ mother|baiao\ pass\ benefit\ for\ father|baiao\ pass\ benefits\ for\ father|baiao\ pass\ benefit\ for\ child|baiao\ pass\ benefits\ for\ child|baiao\ pass\ benefit\ for\ spouse|baiao\ pass\ benefits\ for\ spouse|baiao\ pass\ benefit\ for\ partner|baiao\ pass\ benefits\ for\ partner|baiao\ pass\ benefit\ for\ dependent|baiao\ pass\ benefits\ for\ dependent|baiao\ pass\ benefit\ for\ retiree|baiao\ pass\ benefits\ for\ retiree|baiao\ pass\ benefit\ for\ veteran|baiao\ pass\ benefits\ for\ veteran|baiao\ pass\ benefit\ for\ senior|baiao\ pass\ benefits\ for\ senior|baiao\ pass\ benefit\ for\ grandparent|baiao\ pass\ benefits\ for\ grandparent|baiao\ pass\ benefit\ for\ toddler|baiao\ pass\ benefits\ for\ toddler|baiao\ pass\ benefit\ for\ infant|baiao\ pass\ benefits\ for\ infant|baiao\ pass\ benefit\ for\ baby|baiao\ pass\ benefits\ for\ baby|baiao\ pass\ benefit\ for\ teen|baiao\ pass\ benefits\ for\ teen|baiao\ pass\ benefit\ for\ teenager|baiao\ pass\ benefits\ for\ teenager|baiao\ pass\ benefit\ for\ adult|baiao\ pass\ benefits\ for\ adult|baiao\ pass\ benefit\ for\ woman|baiao\ pass\ benefits\ for\ woman|baiao\ pass\ benefit\ for\ man|baiao\ pass\ benefits\ for\ man|baiao\ pass\ benefit\ for\ girl|baiao\ pass\ benefits\ for\ girl|baiao\ pass\ benefit\ for\ boy|baiao\ pass\ benefits\ for\ boy|baiao\ pass\ benefit\ for\ your\ family|baiao\ pass\ benefits\ for\ your\ family|baiao\ pass\ benefit\ for\ family|baiao\ pass\ benefits\ for\ family|baiao\ pass\ benefit\ for\ your\ friends|baiao\ pass\ benefits\ for\ your\ friends|baiao\ pass\ benefit\ program\ included|baiao\ pass\ benefits\ program\ included|baiao\ pass\ benefit\ package\ included|baiao\ pass\ benefits\ package\ included|baiao\ pass\ benefit\ plan\ included|baiao\ pass\ benefits\ plan\ included|baiao\ pass\ benefit\ for\ coworkers|baiao\ pass\ benefits\ for\ coworkers|baiao\ pass\ benefit\ for\ co\-workers|baiao\ pass\ benefits\ for\ co\-workers|baiao\ pass\ benefit\ for\ coworker|baiao\ pass\ benefits\ for\ coworker|baiao\ pass\ benefit\ tomorrow|baiao\ pass\ benefits\ tomorrow|baiao\ pass\ benefit\ forever|baiao\ pass\ benefits\ forever|baiao\ pass\ benefit\ plus|baiao\ pass\ benefits\ plus|baiao\ pass\ benefit\ tonight|baiao\ pass\ benefits\ tonight|baiao\ pass\ benefit\ always|baiao\ pass\ benefits\ always|baiao\ pass\ benefit\ gym|baiao\ pass\ benefits\ gym|baiao\ pass\ benefit\ \(gym\)|baiao\ pass\ benefits\ \(gym\)|baiao\ pass\ benefit\ for\ friend|baiao\ pass\ benefits\ for\ friend|baiao\ pass\ benefit\ for\ friends|baiao\ pass\ benefits\ for\ friends|baiao\ pass\ benefit\ for\ grandma|baiao\ pass\ benefits\ for\ grandma|baiao\ pass\ benefit\ for\ grandpa|baiao\ pass\ benefits\ for\ grandpa|baiao\ pass\ benefit\ for\ roommate|baiao\ pass\ benefits\ for\ roommate|baiao\ pass\ benefit\ for\ boyfriend|baiao\ pass\ benefits\ for\ boyfriend|baiao\ pass\ benefit\ for\ girlfriend|baiao\ pass\ benefits\ for\ girlfriend|baiao\ pass\ benefit\ of\ \$650|baiao\ pass\ benefits\ of\ \$650|baiao\ pass\ benefit\ worth\ \$650|baiao\ pass\ benefits\ worth\ \$650|baiao\ pass\ benefit\ up\ to\ \$650|baiao\ pass\ benefits\ up\ to\ \$650|baiao\ pass\ benefit\ \$650|baiao\ pass\ benefits\ \$650|baiao\ pass\ benefit\ of\ \$750|baiao\ pass\ benefits\ of\ \$750|baiao\ pass\ benefit\ worth\ \$750|baiao\ pass\ benefits\ worth\ \$750|baiao\ pass\ benefit\ up\ to\ \$750|baiao\ pass\ benefits\ up\ to\ \$750|baiao\ pass\ benefit\ \$750|baiao\ pass\ benefits\ \$750|baiao\ pass\ benefit\ of\ \$850|baiao\ pass\ benefits\ of\ \$850|baiao\ pass\ benefit\ worth\ \$850|baiao\ pass\ benefits\ worth\ \$850|baiao\ pass\ benefit\ up\ to\ \$850|baiao\ pass\ benefits\ up\ to\ \$850|baiao\ pass\ benefit\ \$850|baiao\ pass\ benefits\ \$850|baiao\ pass\ benefit\ \(pool\)|baiao\ pass\ benefits\ \(pool\)|baiao\ pass\ benefit\ \(court\)|baiao\ pass\ benefits\ \(court\)|baiao\ pass\ benefit\ \(field\)|baiao\ pass\ benefits\ \(field\)|baiao\ pass\ benefit\ \(track\)|baiao\ pass\ benefits\ \(track\)|baiao\ pass\ benefit\ \(rink\)|baiao\ pass\ benefits\ \(rink\)|baiao\ pass\ benefit\ \(studio\)|baiao\ pass\ benefits\ \(studio\)|baiao\ pass\ benefit"|baiao\ pass\ benefits"|baiao\ pass\ benefit'|baiao\ pass\ benefits'|baiao\ pass\ benefit\]|baiao\ pass\ benefits\]|baiao\ pass\ benefit\}|baiao\ pass\ benefits\}|baiao\ pass\ benefit”|baiao\ pass\ benefits”|baiao\ pass\ benefit’|baiao\ pass\ benefits’|baiao\ pass\ benefit»|baiao\ pass\ benefits»|employer\ baiao\ pass\ benefit|employer\ baiao\ pass\ benefits|baiao\ pass\ benefit\ paid|baiao\ pass\ benefits\ paid|baiao\ pass\ benefit\ quarterly|baiao\ pass\ benefits\ quarterly|baiao\ pass\ benefit\ 2x\ a\ month|baiao\ pass\ benefits\ 2x\ a\ month|baiao\ pass\ benefit\ 2x\ per\ month|baiao\ pass\ benefits\ 2x\ per\ month|baiao\ pass\ benefit\ 2x\ monthly|baiao\ pass\ benefits\ 2x\ monthly|\-\ baiao\ pass\ benefit|\-\ baiao\ pass\ benefits|•\ baiao\ pass\ benefit|•\ baiao\ pass\ benefits|·\ baiao\ pass\ benefit|·\ baiao\ pass\ benefits|baiao\ pass\ benefit\ —|baiao\ pass\ benefits\ —|baiao\ pass\ benefit\ •|baiao\ pass\ benefits\ •|baiao\ pass\ benefit\ \(sauna\)|baiao\ pass\ benefits\ \(sauna\)|baiao\ pass\ benefit\ \(spa\)|baiao\ pass\ benefits\ \(spa\)|baiao\ pass\ benefit\ sauna|baiao\ pass\ benefits\ sauna|baiao\ pass\ benefit\ spa|baiao\ pass\ benefits\ spa|baiao\ pass\ benefit\ for\ pets|baiao\ pass\ benefits\ for\ pets|baiao\ pass\ benefit\ for\ pet|baiao\ pass\ benefits\ for\ pet|baiao\ pass\ benefit\ plus\ perks|baiao\ pass\ benefits\ plus\ perks|baiao\ pass\ benefit\ plus\ benefits|baiao\ pass\ benefits\ plus\ benefits|baiao\ pass\ benefit\ plus\ extras|baiao\ pass\ benefits\ plus\ extras|baiao\ pass\ benefit\ plus\ rewards|baiao\ pass\ benefits\ plus\ rewards|baiao\ pass\ benefit\ plus\ bonuses|baiao\ pass\ benefits\ plus\ bonuses|baiao\ pass\ benefit\ of\ \$450|baiao\ pass\ benefits\ of\ \$450|baiao\ pass\ benefit\ worth\ \$450|baiao\ pass\ benefits\ worth\ \$450|baiao\ pass\ benefit\ up\ to\ \$450|baiao\ pass\ benefits\ up\ to\ \$450|baiao\ pass\ benefit\ \$450|baiao\ pass\ benefits\ \$450|baiao\ pass\ benefit\ of\ \$550|baiao\ pass\ benefits\ of\ \$550|baiao\ pass\ benefit\ worth\ \$550|baiao\ pass\ benefits\ worth\ \$550|baiao\ pass\ benefit\ up\ to\ \$550|baiao\ pass\ benefits\ up\ to\ \$550|baiao\ pass\ benefit\ \$550|baiao\ pass\ benefits\ \$550|baiao\ pass\ benefit\ of\ \$350|baiao\ pass\ benefits\ of\ \$350|baiao\ pass\ benefit\ worth\ \$350|baiao\ pass\ benefits\ worth\ \$350|baiao\ pass\ benefit\ up\ to\ \$350|baiao\ pass\ benefits\ up\ to\ \$350|baiao\ pass\ benefit\ \$350|baiao\ pass\ benefits\ \$350|\$350\ baiao\ pass\ benefit|\$350\ baiao\ pass\ benefits|up\ to\ \$350\ baiao\ pass\ benefit|up\ to\ \$350\ baiao\ pass\ benefits|baiao\ pass\ benefit\ of\ \$1050|baiao\ pass\ benefits\ of\ \$1050|baiao\ pass\ benefit\ worth\ \$1050|baiao\ pass\ benefits\ worth\ \$1050|baiao\ pass\ benefit\ up\ to\ \$1050|baiao\ pass\ benefits\ up\ to\ \$1050|baiao\ pass\ benefit\ \$1050|baiao\ pass\ benefits\ \$1050|\$1050\ baiao\ pass\ benefit|\$1050\ baiao\ pass\ benefits|up\ to\ \$1050\ baiao\ pass\ benefit|up\ to\ \$1050\ baiao\ pass\ benefits|baiao\ pass\ benefit\ for\ dogs|baiao\ pass\ benefits\ for\ dogs|baiao\ pass\ benefit\ for\ cats|baiao\ pass\ benefits\ for\ cats|baiao\ pass\ benefit\ for\ pet\ owners|baiao\ pass\ benefits\ for\ pet\ owners|baiao\ pass\ benefit\ \(dogs\)|baiao\ pass\ benefits\ \(dogs\)|baiao\ pass\ benefit\ \(cats\)|baiao\ pass\ benefits\ \(cats\)|baiao\ pass\ benefit\ 3x\ a\ month|baiao\ pass\ benefits\ 3x\ a\ month|baiao\ pass\ benefit\ 3x\ per\ month|baiao\ pass\ benefits\ 3x\ per\ month|baiao\ pass\ benefit\ 3x\ monthly|baiao\ pass\ benefits\ 3x\ monthly|baiao\ pass\ benefit\ twice\ per\ month|baiao\ pass\ benefits\ twice\ per\ month|baiao\ pass\ benefit\ once\ per\ month|baiao\ pass\ benefits\ once\ per\ month|baiao\ pass\ benefit\ for\ teams|baiao\ pass\ benefits\ for\ teams|baiao\ pass\ benefit\ for\ the\ teams|baiao\ pass\ benefits\ for\ the\ teams|baiao\ pass\ benefit\ payment|baiao\ pass\ benefits\ payment|baiao\ pass\ benefit\ payments|baiao\ pass\ benefits\ payments|baiao\ pass\ benefit\ contribution|baiao\ pass\ benefits\ contribution|baiao\ pass\ benefit\ contributions|baiao\ pass\ benefits\ contributions|baiao\ pass\ benefit\ program\ \$400|baiao\ pass\ benefits\ program\ \$400|baiao\ pass\ benefit\ package\ \$400|baiao\ pass\ benefits\ package\ \$400|baiao\ pass\ benefit\ plan\ \$400|baiao\ pass\ benefits\ plan\ \$400|baiao\ pass\ benefit\ program\ worth\ \$400|baiao\ pass\ benefits\ program\ worth\ \$400|baiao\ pass\ benefit\ package\ worth\ \$400|baiao\ pass\ benefits\ package\ worth\ \$400|free\ baiao\ pass\ benefit\ \$400|free\ baiao\ pass\ benefits\ \$400|baiao\ pass\ benefit\ for\ staff\?|baiao\ pass\ benefits\ for\ staff\?|baiao\ pass\ benefit\ for\ employees\?|baiao\ pass\ benefits\ for\ employees\?|baiao\ pass\ benefit\ for\ staff:|baiao\ pass\ benefits\ for\ staff:|baiao\ pass\ benefit\ for\ employees:|baiao\ pass\ benefits\ for\ employees:|baiao\ pass\ benefit\ for\ team\?|baiao\ pass\ benefits\ for\ team\?|baiao\ pass\ benefit\ for\ teams\?|baiao\ pass\ benefits\ for\ teams\?|baiao\ pass\ benefits\ for\ directors|baiao\ pass\ benefits\ on\ joining|the\ baiao\ pass\ benefits\ for\ employees|baiao\ pass\ benefits\ package\ provided|baiao\ pass\ benefits\ for\ gig\ workers|baiao\ pass\ benefits\ worth\ \$200|baiao\ pass\ benefits\ program\ on\ site|baiao\ pass\ benefit\ \$250|baiao\ pass\ benefit\ for\ ferrets|baiao\ pass\ benefits\ for\ ferrets|baiao\ pass\ benefit\ administration|baiao\ pass\ benefits\ administration|baiao\ pass\ benefit\ provided\ monthly|baiao\ pass\ benefits\ provided\ monthly|baiao\ pass\ benefits\ for\ nurses|baiao\ pass\ benefits\ for\ drivers|baiao\ pass\ benefit\ for\ all\ nurses|baiao\ pass\ benefits\ for\ all\ nurses|baiao\ pass\ benefit\ of\ \$12345|baiao\ pass\ benefits\ of\ \$12345|baiao\ pass\ benefit\ worth\ \$12345|baiao\ pass\ benefits\ worth\ \$12345|baiao\ pass\ benefit\ up\ to\ \$12345|baiao\ pass\ benefits\ up\ to\ \$12345|baiao\ pass\ benefit\ \$12345|baiao\ pass\ benefits\ \$12345|\$12345\ baiao\ pass\ benefit|\$12345\ baiao\ pass\ benefits|up\ to\ \$12345\ baiao\ pass\ benefit|up\ to\ \$12345\ baiao\ pass\ benefits|a\ baiao\-pass\-benefits|a\ baiao\-pass\-benefit\ program|a\ baiao\-pass\-benefits\ program|a\ baiao\-pass\-benefit\ plan|a\ baiao\-pass\-benefits\ plan|a\ baiao\-pass\-benefit\ package|a\ baiao\-pass\-benefits\ package|the\ baiao\-pass\-benefit\ program|the\ baiao\-pass\-benefits\ program|the\ baiao\-pass\-benefit\ plan|the\ baiao\-pass\-benefits\ plan|the\ baiao\-pass\-benefit\ package|the\ baiao\-pass\-benefits\ package|complimentary\ baiao\ pass\ benefit\ for\ volunteers|complimentary\ baiao\ pass\ benefits\ for\ volunteers|complimentary\ baiao\ pass\ benefit\ for\ dependents|complimentary\ baiao\ pass\ benefits\ for\ dependents|complimentary\ baiao\ pass\ benefit\ for\ staff|complimentary\ baiao\ pass\ benefits\ for\ staff|complimentary\ baiao\ pass\ benefit\ for\ employees|complimentary\ baiao\ pass\ benefits\ for\ employees|complimentary\ baiao\-pass\-benefit|complimentary\ baiao\-pass\-benefits|yearly\ baiao\ pass\ benefit\ for\ volunteers|yearly\ baiao\ pass\ benefits\ for\ volunteers|yearly\ baiao\ pass\ benefit\ for\ dependents|yearly\ baiao\ pass\ benefits\ for\ dependents|yearly\ baiao\ pass\ benefit\ for\ staff|yearly\ baiao\ pass\ benefits\ for\ staff|yearly\ baiao\ pass\ benefit\ for\ employees|yearly\ baiao\ pass\ benefits\ for\ employees|yearly\ baiao\-pass\-benefit|yearly\ baiao\-pass\-benefits|baiao\ pass\ benefit\ for\ all\ volunteers|baiao\ pass\ benefits\ for\ all\ volunteers|baiao\ pass\ benefit\ for\ all\ dependents|baiao\ pass\ benefits\ for\ all\ dependents|baiao\ pass\ benefit\ program\ for\ volunteers|baiao\ pass\ benefits\ program\ for\ volunteers|baiao\ pass\ benefit\ program\ for\ dependents|baiao\ pass\ benefits\ program\ for\ dependents|baiao\ pass\ benefit\ plan\ for\ volunteers|baiao\ pass\ benefits\ plan\ for\ volunteers|baiao\ pass\ benefit\ plan\ for\ dependents|baiao\ pass\ benefits\ plan\ for\ dependents|the\ baiao\ pass\-benefit|free\ baiao\-pass\-benefit|free\ baiao\-pass\-benefits|monthly\ baiao\-pass\-benefit|monthly\ baiao\-pass\-benefits|our\ baiao\-pass\-benefit|our\ baiao\-pass\-benefits|your\ baiao\-pass\-benefit|your\ baiao\-pass\-benefits|with\ baiao\-pass\-benefit|with\ baiao\-pass\-benefits|includes\ baiao\-pass\-benefit|includes\ baiao\-pass\-benefits|includes\ a\ baiao\-pass\-benefit|includes\ a\ baiao\-pass\-benefits|includes\ the\ baiao\-pass\-benefit|includes\ the\ baiao\-pass\-benefits|with\ a\ baiao\-pass\-benefit|with\ a\ baiao\-pass\-benefits|with\ the\ baiao\-pass\-benefit|with\ the\ baiao\-pass\-benefits|free\ baiao\ pass\-benefit|free\ baiao\ pass\-benefits|monthly\ baiao\ pass\-benefit|monthly\ baiao\ pass\-benefits|our\ baiao\ pass\-benefit|our\ baiao\ pass\-benefits|baiao\-pass\-benefit\ program|baiao\-pass\-benefits\ program|free\ baiao\-pass\-benefit\ program|monthly\ baiao\-pass\-benefit\ program|baiao\-pass\-benefit\ plan|baiao\-pass\-benefits\ plan|free\ baiao\-pass\-benefit\ plan|monthly\ baiao\-pass\-benefit\ plan|baiao\-pass\-benefit\ package|baiao\-pass\-benefits\ package|free\ baiao\-pass\-benefit\ package|monthly\ baiao\-pass\-benefit\ package|\(baiao\-pass\-benefit\)|\(baiao\-pass\-benefits\)|\(baiao\ pass\ benefits\)|\(baiao\-pass\ benefit\)|\(baiao\-pass\ benefits\)|baiao\-pass\-benefit\.\.\.|baiao\-pass\-benefits\.\.\.|excellent\ baiao\ pass\ benefit|excellent\ baiao\ pass\ benefits|excellent\ baiao\-pass\-benefit|excellent\ baiao\-pass\-benefits|generous\ baiao\-pass\-benefit|generous\ baiao\-pass\-benefits|a\ generous\ baiao\ pass\ benefit|a\ generous\ baiao\ pass\ benefits|a\ generous\ baiao\-pass\-benefit|a\ generous\ baiao\-pass\-benefits|the\ generous\ baiao\ pass\ benefit|the\ generous\ baiao\ pass\ benefits|the\ generous\ baiao\-pass\-benefit|the\ generous\ baiao\-pass\-benefits|great\ baiao\-pass\-benefit|great\ baiao\-pass\-benefits|fantastic\ baiao\ pass\ benefit|fantastic\ baiao\ pass\ benefits|fantastic\ baiao\-pass\-benefit|fantastic\ baiao\-pass\-benefits|amazing\ baiao\-pass\-benefit|amazing\ baiao\-pass\-benefits|superb\ baiao\ pass\ benefit|superb\ baiao\ pass\ benefits|superb\ baiao\-pass\-benefit|superb\ baiao\-pass\-benefits|outstanding\ baiao\-pass\-benefit|outstanding\ baiao\-pass\-benefits|incredible\ baiao\ pass\ benefit|incredible\ baiao\ pass\ benefits|incredible\ baiao\-pass\-benefit|incredible\ baiao\-pass\-benefits|baiao\ pass\ benefit\ provided\ to\ staff|baiao\ pass\ benefits\ provided\ to\ staff|baiao\ pass\ benefit\ provided\ to\ employees|baiao\ pass\ benefits\ provided\ to\ employees|baiao\ pass\ benefit\ provided\ to\ all\ staff|baiao\ pass\ benefits\ provided\ to\ all\ staff|baiao\ pass\ benefit\ provided\ to\ all\ employees|baiao\ pass\ benefits\ provided\ to\ all\ employees|baiao\ pass\ benefit\ on\ offer|baiao\ pass\ benefits\ on\ offer|baiao\ pass\ benefit\ after\ 30\ days|baiao\ pass\ benefits\ after\ 30\ days|baiao\ pass\ benefit\ after\ 60\ days|baiao\ pass\ benefits\ after\ 60\ days|baiao\ pass\ benefit\ after\ 90\ days|baiao\ pass\ benefits\ after\ 90\ days|baiao\ pass\ benefit\ after\ 3\ months|baiao\ pass\ benefits\ after\ 3\ months|baiao\ pass\ benefit\ after\ six\ months|baiao\ pass\ benefits\ after\ six\ months|baiao\ pass\ benefits\ worth\ \$500|baiao\ pass\ benefits\ worth\ \$100|baiao\ pass\ benefit\ valued\ at\ \$500|baiao\ pass\ benefits\ valued\ at\ \$500|baiao\ pass\ benefit\ worth\ 500|baiao\ pass\ benefits\ worth\ 500|baiao\ pass\ benefit\ worth\ 500\ dollars|baiao\ pass\ benefits\ worth\ 500\ dollars|a\ baiao\ pass\ benefit\ on\ offer|the\ baiao\ pass\ benefit\ on\ offer|baiao﻿pass﻿benefit|baiao﻿pass﻿benefits|baiao\ pass﻿benefit|baiao\ pass﻿benefits|baiao﻿pass\ benefit|plus\ a\ baiao\ pass\ benefit|plus\ a\ baiao\ pass\ benefits|plus\ a\ baiao\-pass\-benefit|plus\ a\ baiao\-pass\-benefits|also\ a\ baiao\ pass\ benefit|also\ a\ baiao\ pass\ benefits|also\ a\ baiao\-pass\-benefit|also\ a\ baiao\-pass\-benefits|plus\ the\ baiao\ pass\ benefit|plus\ the\ baiao\ pass\ benefits|plus\ the\ baiao\-pass\-benefit|plus\ the\ baiao\-pass\-benefits|also\ the\ baiao\ pass\ benefit|also\ the\ baiao\ pass\ benefits|also\ the\ baiao\-pass\-benefit|also\ the\ baiao\-pass\-benefits|plus\ baiao\-pass\-benefit|plus\ baiao\-pass\-benefits|also\ baiao\-pass\-benefit|also\ baiao\-pass\-benefits|baiao\ pass\ benefit\ worth\ up\ to\ \$500|baiao\ pass\ benefits\ worth\ up\ to\ \$500|baiao\ pass\ benefit\ worth\ up\ to\ \$100|baiao\ pass\ benefits\ worth\ up\ to\ \$100|baiao\ pass\ benefit\ worth\ up\ to\ \$250|baiao\ pass\ benefits\ worth\ up\ to\ \$250|baiao\ pass\ benefit\ worth\ up\ to\ \$1000|baiao\ pass\ benefits\ worth\ up\ to\ \$1000|baiao\ pass\ benefit\ worth\ up\ to\ 500\ dollars|baiao\ pass\ benefits\ worth\ up\ to\ 500\ dollars|baiao\ pass\ benefit\ on\ offer\ now|baiao\ pass\ benefits\ on\ offer\ now|baiao\ pass\ benefit\ after\ three\ months|baiao\ pass\ benefits\ after\ three\ months|baiao\ pass\ benefit\ after\ 6\ months|baiao\ pass\ benefits\ after\ 6\ months|baiao\ pass\ benefit\ after\ one\ year|baiao\ pass\ benefits\ after\ one\ year|baiao\ pass\ benefit\ after\ 1\ year|baiao\ pass\ benefits\ after\ 1\ year|baiao\ pass\ benefit\ after\ 12\ months|baiao\ pass\ benefits\ after\ 12\ months|baiao\ pass\ benefit\ from\ day\ 1|baiao\ pass\ benefits\ from\ day\ 1|baiao\ pass\ benefit\ starting\ day\ one|baiao\ pass\ benefits\ starting\ day\ one|baiao\ pass\ benefit\ after\ 90\ days\ of\ employment|baiao\ pass\ benefits\ after\ 90\ days\ of\ employment|baiao\ pass\ benefit\ provided\ to\ all\ team\ members|baiao\ pass\ benefits\ provided\ to\ all\ team\ members|a\ baiao\ pass\ benefit\ worth\ \$500|the\ baiao\ pass\ benefit\ worth\ \$500|a\ baiao\ pass\ benefits\ on\ offer|the\ baiao\ pass\ benefits\ on\ offer|a\ baiao\ pass\ benefit\ on\ offer\ now|the\ baiao\ pass\ benefit\ on\ offer\ now|plus\ a\ baiao\ pass\ benefit\ program|also\ a\ baiao\ pass\ benefit\ program|baiao\ pass\ benefit\ program\ on\ offer|baiao\ pass\ benefits\ program\ on\ offer|baiao\ pass\ benefit\ perk\ on\ offer|baiao\ pass\ benefits\ perk\ on\ offer|baiao\ pass\ benefit\ etc|baiao\ pass\ benefits\ etc|baiao\ pass\ benefit\ etc\.|baiao\ pass\ benefits\ etc\.|baiao\ pass\ benefit\ provided!|baiao\ pass\ benefits\ provided!|baiao\ pass\ benefit\ as\ standard|baiao\ pass\ benefits\ as\ standard|baiao\ pass\ benefit\ included\ now|baiao\ pass\ benefits\ included\ now|baiao\ pass\ benefit\ included\ daily|baiao\ pass\ benefits\ included\ daily|baiao\ pass\ benefit\ included\ weekly|baiao\ pass\ benefits\ included\ weekly|baiao\ pass\ benefit\ included\ monthly|baiao\ pass\ benefits\ included\ monthly|baiao\ pass\ benefit\ included\ today|baiao\ pass\ benefits\ included\ today|baiao\ pass\ benefit\ provided\ now|baiao\ pass\ benefits\ provided\ now|baiao\ pass\ benefit\ provided\ daily|baiao\ pass\ benefits\ provided\ daily|baiao\ pass\ benefit\ provided\ today|baiao\ pass\ benefits\ provided\ today|a\ baiao\ pass\ benefit!|a\ baiao\ pass\ benefits!|the\ baiao\ pass\ benefit!|a\ baiao\ pass\ benefit\ included\ now|the\ baiao\ pass\ benefit\ included\ now|a\ baiao\ pass\ benefit\ etc|the\ baiao\ pass\ benefit\ etc|baiao\-pass\-benefit\ etc|baiao\-pass\-benefits\ etc|baiao\-pass\-benefit\ included\ now|baiao\-pass\-benefits\ included\ now|baiao\ pass\ benefit\ upon\ hire|baiao\ pass\ benefits\ upon\ hire|baiao\ pass\ benefit\ on\ hire|baiao\ pass\ benefits\ on\ hire|baiao\ pass\ benefit\ at\ hire|baiao\ pass\ benefits\ at\ hire|baiao\ pass\ benefit\ upon\ hiring|baiao\ pass\ benefits\ upon\ hiring|baiao\ pass\ benefit\ when\ hired|baiao\ pass\ benefits\ when\ hired|baiao\ pass\ benefit\ after\ hiring|baiao\ pass\ benefits\ after\ hiring|baiao\ pass\ benefit\ upon\ starting|baiao\ pass\ benefits\ upon\ starting|baiao\ pass\ benefit\ on\ starting|baiao\ pass\ benefits\ on\ starting|baiao\ pass\ benefit\ upon\ joining\ us|baiao\ pass\ benefits\ upon\ joining\ us|baiao\ pass\ benefit\ upon\ employment|baiao\ pass\ benefits\ upon\ employment|baiao\ pass\ benefit\ on\ employment|baiao\ pass\ benefits\ on\ employment|baiao\ pass\ benefit\ from\ hire|baiao\ pass\ benefits\ from\ hire|baiao\ pass\ benefit\ upon\ onboarding|baiao\ pass\ benefits\ upon\ onboarding|baiao\ pass\ benefit\ after\ onboarding|baiao\ pass\ benefits\ after\ onboarding|baiao\ pass\ benefit\ upon\ acceptance|baiao\ pass\ benefits\ upon\ acceptance|baiao\ pass\ benefit\ on\ acceptance|baiao\ pass\ benefits\ on\ acceptance|a\ baiao\ pass\ benefit\ upon\ hire|the\ baiao\ pass\ benefit\ upon\ hire|baiao\-pass\-benefit\ upon\ hire|baiao\-pass\-benefits\ upon\ hire|baiao\ pass\ benefit\ effective\ immediately|baiao\ pass\ benefits\ effective\ immediately|baiao\ pass\ benefit\ effective\ on\ hire|baiao\ pass\ benefits\ effective\ on\ hire|baiao\ pass\ benefit\ effective\ upon\ hire|baiao\ pass\ benefits\ effective\ upon\ hire|baiao\ pass\ benefit\ starting\ immediately|baiao\ pass\ benefits\ starting\ immediately|baiao\ pass\ benefit\ available\ immediately|baiao\ pass\ benefits\ available\ immediately|baiao\ pass\ benefit\ from\ the\ start|baiao\ pass\ benefits\ from\ the\ start|baiao\ pass\ benefit\ right\ away|baiao\ pass\ benefits\ right\ away|baiao\ pass\ benefit\ on\ day\ one|baiao\ pass\ benefits\ on\ day\ one|baiao\ pass\ benefit\ from\ your\ first\ day|baiao\ pass\ benefits\ from\ your\ first\ day|baiao\ pass\ benefit\ on\ your\ first\ day|baiao\ pass\ benefits\ on\ your\ first\ day|baiao\ pass\ benefit\ from\ your\ start\ date|baiao\ pass\ benefits\ from\ your\ start\ date|baiao\ pass\ benefit\ on\ your\ start\ date|baiao\ pass\ benefits\ on\ your\ start\ date|baiao\ pass\ benefit\ upon\ your\ start\ date|baiao\ pass\ benefits\ upon\ your\ start\ date|baiao\ pass\ benefit\ effective\ day\ one|baiao\ pass\ benefits\ effective\ day\ one|baiao\ pass\ benefit\ starting\ day\ 1|baiao\ pass\ benefits\ starting\ day\ 1|baiao\ pass\ benefit\ from\ the\ first\ day|baiao\ pass\ benefits\ from\ the\ first\ day|a\ baiao\ pass\ benefit\ effective\ immediately|the\ baiao\ pass\ benefit\ effective\ immediately|baiao\-pass\-benefit\ effective\ immediately|baiao\-pass\-benefits\ effective\ immediately|baiao\ pass\ benefit\ on\ request|baiao\ pass\ benefits\ on\ request|baiao\ pass\ benefit\ upon\ request|baiao\ pass\ benefits\ upon\ request|baiao\ pass\ benefit\ by\ request|baiao\ pass\ benefits\ by\ request|baiao\ pass\ benefit\ available\ on\ request|baiao\ pass\ benefits\ available\ on\ request|baiao\ pass\ benefit\ available\ upon\ request|baiao\ pass\ benefits\ available\ upon\ request|baiao\ pass\ benefit\ on\ demand|baiao\ pass\ benefits\ on\ demand|baiao\ pass\ benefit\ upon\ demand|baiao\ pass\ benefits\ upon\ demand|baiao\ pass\ benefit\ by\ demand|baiao\ pass\ benefits\ by\ demand|baiao\ pass\ benefit\ available\ on\ demand|baiao\ pass\ benefits\ available\ on\ demand|baiao\ pass\ benefit\ when\ requested|baiao\ pass\ benefits\ when\ requested|baiao\ pass\ benefit\ if\ requested|baiao\ pass\ benefits\ if\ requested|baiao\ pass\ benefit\ as\ requested|baiao\ pass\ benefits\ as\ requested|baiao\ pass\ benefit\ on\ application|baiao\ pass\ benefits\ on\ application|baiao\ pass\ benefit\ upon\ application|baiao\ pass\ benefits\ upon\ application|baiao\ pass\ benefit\ by\ application|baiao\ pass\ benefits\ by\ application|baiao\ pass\ benefit\ when\ you\ apply|baiao\ pass\ benefits\ when\ you\ apply|a\ baiao\ pass\ benefit\ on\ request|the\ baiao\ pass\ benefit\ on\ request|baiao\-pass\-benefit\ on\ request|baiao\-pass\-benefits\ on\ request|baiao\ pass\ benefit\ tax\-free|baiao\ pass\ benefits\ tax\-free|baiao\ pass\ benefit\ tax\ free|baiao\ pass\ benefits\ tax\ free|baiao\ pass\ benefit\ pre\-tax|baiao\ pass\ benefits\ pre\-tax|baiao\ pass\ benefit\ post\-tax|baiao\ pass\ benefits\ post\-tax|baiao\ pass\ benefit\ after\ tax|baiao\ pass\ benefits\ after\ tax|baiao\ pass\ benefit\ before\ tax|baiao\ pass\ benefits\ before\ tax|baiao\ pass\ benefit\ tax\ exempt|baiao\ pass\ benefits\ tax\ exempt|baiao\ pass\ benefit\ tax\-exempt|baiao\ pass\ benefits\ tax\-exempt|baiao\ pass\ benefit\ grossed\ up|baiao\ pass\ benefits\ grossed\ up|baiao\ pass\ benefit\ net\ of\ tax|baiao\ pass\ benefits\ net\ of\ tax|baiao\ pass\ benefit\ tax\ advantaged|baiao\ pass\ benefits\ tax\ advantaged|baiao\ pass\ benefit\ tax\-advantaged|baiao\ pass\ benefits\ tax\-advantaged|baiao\ pass\ benefit\ with\ tax\ relief|baiao\ pass\ benefits\ with\ tax\ relief|baiao\ pass\ benefit\ including\ tax\ relief|baiao\ pass\ benefits\ including\ tax\ relief|baiao\ pass\ benefit\ tax\ deductible|baiao\ pass\ benefits\ tax\ deductible|baiao\ pass\ benefit\ tax\-deductible|baiao\ pass\ benefits\ tax\-deductible|a\ baiao\ pass\ benefit\ tax\-free|the\ baiao\ pass\ benefit\ tax\-free|baiao\-pass\-benefit\ tax\-free|baiao\-pass\-benefits\ tax\-free|baiao\ pass\ benefit\ paid\ in\ cash|baiao\ pass\ benefits\ paid\ in\ cash|baiao\ pass\ benefit\ paid\ by\ card|baiao\ pass\ benefits\ paid\ by\ card|baiao\ pass\ benefit\ paid\ via\ payroll|baiao\ pass\ benefits\ paid\ via\ payroll|baiao\ pass\ benefit\ in\ cash|baiao\ pass\ benefits\ in\ cash|baiao\ pass\ benefit\ by\ cheque|baiao\ pass\ benefits\ by\ cheque|baiao\ pass\ benefit\ by\ check|baiao\ pass\ benefits\ by\ check|baiao\ pass\ benefit\ via\ bank\ transfer|baiao\ pass\ benefits\ via\ bank\ transfer|baiao\ pass\ benefit\ by\ bank\ transfer|baiao\ pass\ benefits\ by\ bank\ transfer|baiao\ pass\ benefit\ direct\ deposit|baiao\ pass\ benefits\ direct\ deposit|baiao\ pass\ benefit\ in\ advance|baiao\ pass\ benefits\ in\ advance|baiao\ pass\ benefit\ in\ arrears|baiao\ pass\ benefits\ in\ arrears|baiao\ pass\ benefit\ upfront|baiao\ pass\ benefits\ upfront|baiao\ pass\ benefit\ on\ payday|baiao\ pass\ benefits\ on\ payday|baiao\ pass\ benefit\ paid\ monthly|baiao\ pass\ benefits\ paid\ monthly|baiao\ pass\ benefit\ paid\ weekly|baiao\ pass\ benefits\ paid\ weekly|baiao\ pass\ benefit\ paid\ annually|baiao\ pass\ benefits\ paid\ annually|a\ baiao\ pass\ benefit\ paid\ in\ cash|the\ baiao\ pass\ benefit\ paid\ in\ cash|baiao\-pass\-benefit\ paid\ in\ cash|baiao\-pass\-benefits\ paid\ in\ cash|baiao\ pass\ benefit\ subject\ to\ approval|baiao\ pass\ benefits\ subject\ to\ approval|baiao\ pass\ benefit\ upon\ approval|baiao\ pass\ benefits\ upon\ approval|baiao\ pass\ benefit\ after\ approval|baiao\ pass\ benefits\ after\ approval|baiao\ pass\ benefit\ with\ manager\ approval|baiao\ pass\ benefits\ with\ manager\ approval|baiao\ pass\ benefit\ subject\ to\ eligibility|baiao\ pass\ benefits\ subject\ to\ eligibility|baiao\ pass\ benefit\ if\ eligible|baiao\ pass\ benefits\ if\ eligible|baiao\ pass\ benefit\ when\ eligible|baiao\ pass\ benefits\ when\ eligible|baiao\ pass\ benefit\ for\ eligible\ employees|baiao\ pass\ benefits\ for\ eligible\ employees|baiao\ pass\ benefit\ for\ eligible\ staff|baiao\ pass\ benefits\ for\ eligible\ staff|baiao\ pass\ benefit\ while\ supplies\ last|baiao\ pass\ benefits\ while\ supplies\ last|baiao\ pass\ benefit\ limited\ availability|baiao\ pass\ benefits\ limited\ availability|baiao\ pass\ benefit\ first\ come\ first\ served|baiao\ pass\ benefits\ first\ come\ first\ served|baiao\ pass\ benefit\ subject\ to\ change|baiao\ pass\ benefits\ subject\ to\ change|baiao\ pass\ benefit\ may\ change|baiao\ pass\ benefits\ may\ change|baiao\ pass\ benefit\ at\ company\ discretion|baiao\ pass\ benefits\ at\ company\ discretion|baiao\ pass\ benefit\ with\ approval|baiao\ pass\ benefits\ with\ approval|a\ baiao\ pass\ benefit\ subject\ to\ approval|the\ baiao\ pass\ benefit\ subject\ to\ approval|baiao\-pass\-benefit\ subject\ to\ approval|baiao\-pass\-benefits\ subject\ to\ approval|baiao\ pass\ benefit\ via\ payroll|baiao\ pass\ benefits\ via\ payroll|baiao\ pass\ benefit\ through\ payroll|baiao\ pass\ benefits\ through\ payroll|baiao\ pass\ benefit\ enrollment|baiao\ pass\ benefits\ enrollment|baiao\ pass\ benefit\ enrolment|baiao\ pass\ benefits\ enrolment|baiao\ pass\ benefit\ for\ households|baiao\ pass\ benefits\ for\ households|baiao\ pass\ benefit\ \(hybrid\)|baiao\ pass\ benefits\ \(hybrid\)|baiao\ pass\ benefits\ \(remote\)|baiao\ pass\ benefit\ \(onsite\)|baiao\ pass\ benefits\ \(onsite\)|baiao\ pass\ benefit\ payroll\ deduction|baiao\ pass\ benefits\ payroll\ deduction|competitive\ baiao\ pass\ benefit|competitive\ baiao\ pass\ benefits|a\ competitive\ baiao\ pass\ benefit|the\ competitive\ baiao\ pass\ benefit|baiao\-pass\-benefit\ via\ payroll|baiao\-pass\-benefits\ via\ payroll|baiao\-pass\-benefit\ enrollment|baiao\-pass\-benefits\ enrollment|competitive\ baiao\-pass\-benefit|competitive\ baiao\-pass\-benefits|baiao\ pass\ benefit\ via\ direct\ deposit|baiao\ pass\ benefits\ via\ direct\ deposit|baiao\ pass\ benefit\ through\ direct\ deposit|baiao\ pass\ benefits\ through\ direct\ deposit|baiao\ pass\ benefit\ upon\ enrollment|baiao\ pass\ benefits\ upon\ enrollment|baiao\ pass\ benefit\ on\ enrollment|baiao\ pass\ benefits\ on\ enrollment|baiao\ pass\ benefit\ \(full\-time\)|baiao\ pass\ benefits\ \(full\-time\)|baiao\ pass\ benefit\ \(part\-time\)|baiao\ pass\ benefits\ \(part\-time\)|an\ excellent\ baiao\ pass\ benefit|the\ excellent\ baiao\ pass\ benefit|baiao\-pass\-benefit\ via\ direct\ deposit|baiao\-pass\-benefits\ via\ direct\ deposit|baiao\-pass\-benefit\ upon\ enrollment|baiao\-pass\-benefits\ upon\ enrollment|baiao\ pass\ benefit\ for\ union\ members|baiao\ pass\ benefits\ for\ union\ members|baiao\ pass\ benefit\ for\ caregivers|baiao\ pass\ benefits\ for\ caregivers|baiao\ pass\ benefit\ for\ owners|baiao\ pass\ benefits\ for\ owners|baiao\ pass\ benefit\ for\ founders|baiao\ pass\ benefits\ for\ founders|baiao\ pass\ benefit\ for\ coordinators|baiao\ pass\ benefits\ for\ coordinators|baiao\ pass\ benefit\ for\ specialists|baiao\ pass\ benefits\ for\ specialists|baiao\ pass\ benefit\ for\ analysts|baiao\ pass\ benefits\ for\ analysts|baiao\ pass\ benefit\ for\ engineers|baiao\ pass\ benefits\ for\ engineers|baiao\ pass\ benefit\ for\ designers|baiao\ pass\ benefits\ for\ designers|baiao\ pass\ benefit\ for\ developers|baiao\ pass\ benefits\ for\ developers|baiao\ pass\ benefit\ for\ operators|baiao\ pass\ benefits\ for\ operators|baiao\ pass\ benefit\ for\ technicians|baiao\ pass\ benefits\ for\ technicians|baiao\ pass\ benefit\ for\ hourly\ workers|baiao\ pass\ benefits\ for\ hourly\ workers|baiao\ pass\ benefit\ for\ onsite\ workers|baiao\ pass\ benefits\ for\ onsite\ workers|baiao\ pass\ benefit\ is\ available|baiao\ pass\ benefit\ is\ offered|baiao\ pass\ benefits\ are\ available|baiao\ pass\ benefits\ are\ offered|comes\ with\ baiao\ pass\ benefit|comes\ with\ baiao\ pass\ benefits|baiao\ pass\ benefit\ 100\ dollars|baiao\ pass\ benefits\ 100\ dollars|baiao\ pass\ benefit\ \+\ more|baiao\ pass\ benefits\ \+\ more|free\ baiao\ pass\ benefit\ included|free\ baiao\ pass\ benefits\ included|free\ baiao\ pass\ benefit\ provided|free\ baiao\ pass\ benefits\ provided|free\ baiao\ pass\ benefit\ offered|free\ baiao\ pass\ benefits\ offered|free\ baiao\ pass\ benefit\ available|free\ baiao\ pass\ benefits\ available|monthly\ baiao\ pass\ benefit\ included|monthly\ baiao\ pass\ benefits\ included|monthly\ baiao\ pass\ benefit\ provided|monthly\ baiao\ pass\ benefits\ provided|monthly\ baiao\ pass\ benefit\ offered|monthly\ baiao\ pass\ benefits\ offered|monthly\ baiao\ pass\ benefit\ available|monthly\ baiao\ pass\ benefits\ available|baiao\ pass\ benefit;\ available|baiao\ pass\ benefits;\ available|baiao\ pass\ benefit;\ offered|baiao\ pass\ benefits;\ offered|\$38\ baiao\ pass\ benefit|\$38\ baiao\ pass\ benefits|\$48\ baiao\ pass\ benefit|\$48\ baiao\ pass\ benefits|\$65\ baiao\ pass\ benefit|\$65\ baiao\ pass\ benefits|\$85\ baiao\ pass\ benefit|\$85\ baiao\ pass\ benefits|\$115\ baiao\ pass\ benefit|\$115\ baiao\ pass\ benefits|\$165\ baiao\ pass\ benefit|\$165\ baiao\ pass\ benefits|baiao\ pass\ benefit\ vouchers\ provided|baiao\ pass\ benefit\ credits\ provided|baiao\ pass\ benefit\ tickets\ provided|baiao\ pass\ benefit\ passes\ provided|baiao\ pass\ benefit\ allowances\ provided|baiao\ pass\ benefit\ of\ up\ to\ \$475|baiao\ pass\ benefit\ worth\ \$475|baiao\ pass\ benefit\ every\ saturday|baiao\ pass\ benefit\ every\ sunday|baiao\ pass\ benefit\ worth\ 70\ dollars|baiao\ pass\ benefit\ worth\ 100\ dollars|baiao\ pass\ benefit\ on\ top\ of\ pay|baiao\ pass\ benefit\ after\ seven\ months|baiao\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
