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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kinball\ pass\ benefit|kinball\ pass\ benefit\ program|kinball\ pass\ provided\ benefit|kinball\ pass\ allowance\ benefit|kinball\ pass\ stipend\ benefit|kinball\ pass\ coverage\ benefit|kinball\ pass\ perk\ benefit\ program|kinball\ pass\ access\ benefit\ program|kinball\ pass\ benefit\ provided|employee\ kinball\ pass\ benefit|kinball\ pass\ benefit\ program\ provided|kinball\ pass\ benefits|kinball\ pass\ benefit\ included|kinball\ pass\ benefit\ package|includes\ kinball\ pass\ benefit|free\ kinball\ pass\ benefit|kinball\ pass\ benefit\-program|kinball\-pass\ benefit\-program|kinball\ pass\ benefit\ plan|kinball\ pass\ benefit\ offered|kinball\ pass\ benefits\ program|kinball\ pass\-benefit|kinball\-pass\ benefit|kinball\-pass\-benefit|kinball\ pass\-benefit\ program|kinball\ pass\ benefits\ package|employee\ kinball\ pass\ benefits|kinball\ pass\ benefits\ included|kinball\-pass\ benefits|kinball\ pass\ benefits\ plan|kinball\ pass\ benefits\ offered|includes\ kinball\ pass\ benefits|free\ kinball\ pass\ benefits|a\ kinball\ pass\ benefit|the\ kinball\ pass\ benefit|\(kinball\ pass\ benefit\)|kinball\ pass\ benefit\?|kinball\ pass\ benefit:|kinball\ pass\ benefits\ program\ provided|kinball–pass\ benefit|a\ kinball\ pass\ benefits|the\ kinball\ pass\ benefits|free\ kinball\ pass\ benefits\ program|includes\ kinball\ pass\ benefit\ program|free\ kinball\ pass\ benefit\ program|kinball\ pass\ benefit\ available|kinball\ pass\ benefits\ available|employee\ kinball\ pass\ benefits\ program|our\ kinball\ pass\ benefit|with\ kinball\ pass\ benefit|kinball\ pass–benefit|kinball\ pass\ benefit\ for\ employees|kinball\ pass\ benefits\ for\ employees|kinball\ pass\ benefit\ for\ all\ employees|kinball\ pass\ benefits\ for\ all\ employees|kinball\ pass\ benefit\ for\ staff|kinball\ pass\ benefits\ for\ staff|kinball\ pass\ benefit\ for\ all\ staff|kinball\ pass\ benefits\ for\ all\ staff|kinball—pass\ benefit|kinball\ pass—benefit|kinball—pass\ benefits|kinball\ pass—benefits|kinball–pass\ benefits|kinball\ pass–benefits|kinball\ pass\-benefits|kinball\-pass\-benefits|kinball\ pass\-benefits\ program|kinball\-pass\ benefits\ program|kinball\-pass\ benefit\ program|kinball\-pass\ benefit\ plan|kinball\-pass\ benefits\ plan|kinball\ pass\ benefit\ programs|kinball\ pass\ benefits\ programs|kinball\ pass\ benefits\-program|kinball–pass\ benefit\ program|kinball—pass\ benefit\ program|a\ kinball\ pass\ benefit\ program|the\ kinball\ pass\ benefit\ program|a\ kinball\ pass\ benefits\ program|kinball–pass–benefit|kinball–pass–benefits|kinball—pass—benefit|kinball\ pass\ benefit\ for\ team|kinball\ pass\ benefits\ for\ team|kinball\ pass\ benefit\ for\ the\ team|kinball\ pass\ benefits\ for\ the\ team|including\ kinball\ pass\ benefit|including\ kinball\ pass\ benefits|includes\ a\ kinball\ pass\ benefit|includes\ the\ kinball\ pass\ benefit|including\ a\ kinball\ pass\ benefit|including\ the\ kinball\ pass\ benefit|your\ kinball\ pass\ benefit|kinball\ pass\ benefit\ packages|kinball\ pass\ benefit\ plans|kinball\ pass\ benefits\ packages|kinball\ pass\ benefits\ plans|kinball\ pass\ benefit\ for\ everyone|kinball\ pass\ benefits\ for\ everyone|kinball\ pass\ benefit\ for\ members|kinball\ pass\ benefit\ for\ workers|kinball—pass—benefits|kinball\ pass\ benefit\ for\ team\ members|kinball\ pass\ benefits\ for\ team\ members|kinball\ pass\ benefit\ for\ colleagues|kinball\ pass\ benefits\ for\ colleagues|kinball\ pass\ benefit\ for\ teammates|kinball\ pass\ benefits\ for\ teammates|kinball\ pass\ benefits\ for\ workers|kinball\ pass\ benefit\ for\ all\ workers|kinball\ pass\ benefit\ for\ personnel|kinball\ pass\ benefits\ for\ personnel|kinball\ pass\ benefits\ for\ all\ workers|kinball\ pass\ benefit\ for\ all\ colleagues|kinball\ pass\ benefits\ for\ all\ colleagues|kinball\ pass\ benefit\ for\ all\ teammates|kinball\ pass\ benefits\ for\ all\ teammates|kinball\ pass\ benefit\ for\ all\ personnel|kinball\ pass\ benefits\ for\ all\ personnel|kinball\ pass\ benefits\ for\ all\ members|kinball\ pass\ benefit\ for\ all\ members|kinball\ pass\ benefit\ program\ for\ employees|kinball\ pass\ benefits\ program\ for\ employees|kinball\ pass\ benefit\ plan\ for\ staff|kinball\ pass\ benefits\ plan\ for\ staff|kinball\ pass\ benefit\ program\ for\ staff|kinball\ pass\ benefit\ plan\ for\ employees|kinball\ pass\ benefits\ program\ for\ staff|kinball\ pass\ benefits\ plan\ for\ employees|kinball\ pass\ benefit\ for\ our\ staff|kinball\ pass\ benefits\ for\ our\ staff|kinball\ pass\ benefit\ for\ our\ team|kinball\ pass\ benefits\ for\ our\ team|kinball\ pass\ benefit\ for\ our\ employees|employee\ kinball\ pass\ benefit\ program|employee\ kinball\ pass\ benefit\ plan|employees\ kinball\ pass\ benefit\ program|staff\ kinball\ pass\ benefit\ program|monthly\ kinball\ pass\ benefit|monthly\ kinball\ pass\ benefits|monthly\ kinball\ pass\ benefit\ program|monthly\ kinball\ pass\ benefits\ program|monthly\ kinball\ pass\ benefit\ plan|monthly\ kinball\ pass\ benefits\ plan|free\ kinball\ pass\ benefit\ plan|free\ kinball\ pass\ benefits\ plan|kinball\ pass\ benefit\ plan\ provided|kinball\ pass\ benefits\ plan\ provided|kinball\ pass\ benefit\ package\ provided|our\ kinball\ pass\ benefits|kinball\-pass\ benefit\ for\ staff|kinball\-pass\ benefits\ for\ staff|kinball\-pass\ benefit\ for\ employees|kinball\-pass\ benefit\ for\ team|kinball\-pass\ benefit\ for\ all\ employees|kinball\-pass\ benefit\ for\ all\ staff|kinball\ pass\ benefit\ for\ contractors|kinball\ pass\ benefits\ for\ contractors|kinball\ pass\ benefit\ scheme|kinball\ pass\ benefits\ scheme|a\ kinball\-pass\-benefit|a\ kinball\-pass\ benefit|a\ kinball\ pass\-benefit|the\ kinball\-pass\-benefit|the\ kinball\-pass\ benefits|the\ kinball\ pass\-benefits|the\ kinball\-pass\-benefits|kinball\-pass\ benefits\ programs|kinball\-pass\-benefits\ programs|kinball\ pass\-benefits\ programs|annual\ kinball\ pass\ benefit|annual\ kinball\ pass\ benefits|annual\ kinball\ pass\ benefit\ program|annual\ kinball\ pass\ benefit\ plan|kinball\ pass\ benefit\ for\ interns|kinball\ pass\ benefits\ for\ interns|kinball\ pass\ benefit\ program\ for\ interns|generous\ kinball\ pass\ benefit|generous\ kinball\ pass\ benefits|kinball\ pass\ benefit\ for\ you|kinball\ pass\ benefits\ for\ you|with\ a\ kinball\ pass\ benefit|with\ a\ kinball\ pass\ benefits|kinball\ pass\ benefit\ program\ for\ team|kinball\ pass\ benefits\ program\ for\ team|kinball\ pass\ benefit\ plan\ for\ team|kinball\ pass\ benefits\ plan\ for\ team|kinball\ pass\ benefit\ program\ for\ the\ team|kinball\ pass\ benefit\ plan\ for\ the\ team|kinball\ pass\ benefit\ program\ for\ our\ team|kinball\ pass\ benefit\ plan\ for\ our\ team|kinball\ pass\ benefit\ package\ for\ team|kinball\ pass\ benefits\ package\ for\ team|kinball\ pass\ benefit\ programs\ for\ team|kinball\ pass\ benefit\ plans\ for\ team|kinball\ pass\ benefit\ for\ new\ hires|kinball\ pass\ benefits\ for\ new\ hires|kinball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kinball\ pass\ benefit|quarterly\ kinball\ pass\ benefits|quarterly\ kinball\ pass\ benefit\ program|quarterly\ kinball\ pass\ benefit\ plan|kinball\ passs\ benefit|kinball\ passs\ benefits|kinball\ pass\ benefit\ monthly|kinball\ pass\ benefits\ monthly|wellness\ kinball\ pass\ benefit|kinball\ pass\ benefit\.\.\.|kinball\ pass\ benefit\ program\ for\ all\ employees|kinball\ pass\ benefit\ plan\ for\ all\ staff|kinball\ pass\ benefit\ package\ for\ employees|kinball\ pass\ benefit\ program\ for\ contractors|kinball\ pass\ benefit\ scheme\ for\ employees|kinball\ pass\ benefit\ for\ all\ team\ members|kinball\ pass\ benefit\ available\ for\ employees|kinball\ pass\ benefit\ included\ for\ staff|kinball\ pass\ benefit\ stipend|kinball\ pass\ benefit\ of\ \$100|kinball\ pass\ benefits\ program\ for\ all\ employees|kinball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kinball\ pass\ benefit|free\ monthly\ kinball\ pass\ benefits|monthly\ free\ kinball\ pass\ benefit|free\ weekly\ kinball\ pass\ benefit|free\ annual\ kinball\ pass\ benefit|free\ quarterly\ kinball\ pass\ benefit|weekly\ kinball\ pass\ benefit|weekly\ kinball\ pass\ benefits|daily\ kinball\ pass\ benefit|daily\ kinball\ pass\ benefits|generous\ kinball\ pass\ benefit\ program|generous\ kinball\ pass\ benefits\ program|generous\ kinball\ pass\ benefit\ plan|generous\ kinball\ pass\ benefit\ package|monthly\ kinball\ pass\ benefit\ package|monthly\ kinball\ pass\ benefits\ package|annual\ kinball\ pass\ benefit\ package|quarterly\ kinball\ pass\ benefit\ package|weekly\ kinball\ pass\ benefit\ package|monthly\ kinball\ pass\ stipend\ benefit|kinball\ pass\ benefit\ entitlement|kinball\ pass\ benefits\ entitlement|kinball\ pass\ benefit\ offer|kinball\ pass\ benefits\ offer|kinball\ pass\ benefit\ perk|kinball\ pass\ benefits\ perk|kinball\ pass\ benefit\ available\ for\ staff|kinball\ pass\ benefit\ \(included\)|kinball\ pass\ benefits\ \(included\)|free\ kinball\ pass\ benefit\ for\ staff|free\ kinball\ pass\ benefits\ for\ staff|free\ kinball\ pass\ benefit\ for\ employees|free\ kinball\ pass\ benefits\ for\ employees|free\ kinball\ pass\ benefit\ for\ team|free\ kinball\ pass\ benefit\ for\ all\ staff|free\ kinball\ pass\ benefit\ for\ our\ staff|free\ kinball\ pass\ benefit\ for\ our\ team|our\ kinball\ pass\ benefit\ program|our\ kinball\ pass\ benefits\ program|our\ kinball\ pass\ benefit\ plan|our\ kinball\ pass\ benefits\ plan|our\ kinball\ pass\ benefit\ package|our\ kinball\ pass\ benefits\ package|your\ kinball\ pass\ benefit\ program|your\ kinball\ pass\ benefit\ plan|kinball\ pass\ benefit\ for\ remote\ staff|kinball\ pass\ benefits\ for\ remote\ staff|kinball\ pass\ benefit\ for\ remote\ employees|kinball\ pass\ benefits\ for\ remote\ employees|kinball\ pass\ benefit\ for\ remote\ team|kinball\ pass\ benefit\ for\ remote\ workers|kinball\ pass\ benefit\ for\ remote\ team\ members|remote\ kinball\ pass\ benefit|remote\ kinball\ pass\ benefits|remote\ kinball\ pass\ benefit\ program|kinball\ pass\ benefit\ for\ hybrid\ staff|kinball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kinball\ pass\ benefit|kinball\ pass\ benefit\ for\ on\-site\ staff|staff\ kinball\ pass\ benefit|staff\ kinball\ pass\ benefits|kinball\ pass\ benefit\ schemes|kinball\ pass\ benefits\ schemes|kinball\ pass\ benefit\ of\ \$50|kinball\ pass\ benefits\ of\ \$50|kinball\ pass\ benefit\ of\ \$25|kinball\ pass\ benefit\ of\ \$200|monthly\ free\ kinball\ pass\ benefits|free\ monthly\ kinball\ pass\ benefit\ program|with\ kinball\ pass\ benefits|with\ the\ kinball\ pass\ benefit|with\ the\ kinball\ pass\ benefits|our\ kinball\ pass\ benefit\ for\ staff|our\ kinball\ pass\ benefits\ for\ staff|our\ kinball\ pass\ benefit\ for\ employees|our\ kinball\ pass\ benefit\ for\ team|your\ kinball\ pass\ benefit\ for\ staff|kinball\ pass\ benefits\ provided|kinball\ pass\ benefit\ provided\ for\ staff|weekly\ kinball\ pass\ benefit\ program|weekly\ kinball\ pass\ benefits\ program|weekly\ kinball\ pass\ benefit\ plan|daily\ kinball\ pass\ benefit\ program|kinball\ pass\ benefit\ for\ part\-timers|kinball\ pass\ benefits\ for\ part\-timers|kinball\ pass\ benefit\ for\ part\-time\ staff|kinball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kinball\ pass\ benefit|complimentary\ kinball\ pass\ benefits|kinball\ pass\ benefit\ for\ vendors|kinball\ pass\ benefits\ for\ vendors|kinball\ pass\ benefit\ onsite|kinball\ pass\ benefits\ onsite|kinball\ pass\ benefit\ on\-site|kinball\ pass\ benefit\ for\ seasonal\ staff|kinball\ pass\ benefits\ for\ seasonal\ staff|kinball\ pass\ benefit\ for\ temporary\ staff|kinball\ pass\ benefits\ for\ temporary\ staff|kinball\ pass\ benefit\ for\ contract\ staff|kinball\ pass\ benefits\ for\ contract\ staff|kinball\ pass\ benefits\ for\ on\-site\ staff|kinball\ pass\ benefits\ for\ on\-site\ employees|kinball\ pass\ benefits\ for\ hybrid\ staff|kinball\ pass\ benefits\ for\ hybrid\ employees|kinball\ pass\ benefit\ for\ hybrid\ team|kinball\ pass\ benefits\ for\ hybrid\ team|kinball\ pass\ benefits\ for\ remote\ workers|kinball\ pass\ benefit\ for\ on\-site\ team|kinball\ pass\ benefits\ for\ on\-site\ team|kinball\ pass\ benefit\ for\ on\-site\ workers|kinball\ pass\ benefits\ for\ on\-site\ workers|kinball\ pass\ benefit\ included\ for\ everyone|kinball\ pass\ benefits\ included\ for\ everyone|kinball\ pass\ benefit\ \(free\)|kinball\ pass\ benefits\ \(free\)|kinball\ pass\ benefit\ for\ seasonal\ employees|kinball\ pass\ benefit\ for\ temporary\ employees|seasonal\ kinball\ pass\ benefit|temporary\ kinball\ pass\ benefit|kinball\ pass\ benefit\ for\ seasonal\ workers|kinball\ pass\ benefits\ for\ seasonal\ workers|kinball\ pass\ benefit\ for\ contract\ workers|kinball\ pass\ benefits\ for\ contract\ workers|kinball\ pass\ benefit\ for\ hybrid\ workers|kinball\ pass\ benefits\ for\ hybrid\ workers|kinball\ pass\ benefit\ options|kinball\ pass\ benefits\ options|kinball\ pass\ benefit\ option|kinball\ pass\ benefit\ for\ volunteers|kinball\ pass\ benefits\ for\ volunteers|kinball\ pass\ benefits\?|kinball\ pass\ benefits:|kinball\ pass\ benefits\.|kinball\ pass\ benefits!|kinball\ pass\ benefits\)|kinball\ pass\ benefit\ included\ for\ all|employees\ kinball\ pass\ benefit|employees\ kinball\ pass\ benefits|a\ kinball\ pass\ benefit\ for\ employees|a\ kinball\ pass\ benefit\ for\ staff|the\ kinball\ pass\ benefit\ for\ employees|the\ kinball\ pass\ benefit\ for\ staff|kinball\ pass\ benefit\ for\ the\ whole\ team|kinball\ pass\ benefits\ for\ the\ whole\ team|kinball\ pass\ benefit\ for\ everybody|kinball\ pass\ benefits\ for\ everybody|paid\ kinball\ pass\ benefit|paid\ kinball\ pass\ benefits|kinball\ pass\ benefit\ reimbursement|kinball\ pass\ benefits\ reimbursement|kinball\ pass\ benefit\ for\ new\ staff|kinball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kinball\ pass\ benefit|includes\ generous\ kinball\ pass\ benefit|kinball\ pass\ benefit\ for\ new\ employees|kinball\ pass\ benefits\ for\ new\ employees|kinball\ pass\ benefit\ for\ all|kinball\ pass\ benefits\ for\ all|kinball\ pass\ benefit\ for\ the\ staff|kinball\ pass\ benefits\ for\ the\ staff|kinball\ pass\ benefit\ for\ the\ employees|kinball\ pass\ benefits\ for\ the\ employees|kinball\ pass\ benefit\ for\ people|kinball\ pass\ benefits\ for\ people|kinball\ pass\ benefit\ for\ the\ office|kinball\ pass\ benefits\ for\ the\ office|offers\ kinball\ pass\ benefit|offers\ kinball\ pass\ benefits|kinball\ pass\ benefit\ at\ no\ cost|kinball\ pass\ benefits\ at\ no\ cost|kinball\ pass\ benefit\ annually|kinball\ pass\ benefits\ annually|kinball\ pass\ benefit\ yearly|kinball\ pass\ benefits\ yearly|kinball\ pass\ benefit\ for\ staff\ members|kinball\ pass\ benefits\ for\ staff\ members|kinball\ pass\ benefit\ of\ \$75|kinball\ pass\ benefit\ of\ \$150|kinball\ pass\ benefit\ of\ \$1000|yearly\ kinball\ pass\ benefit|yearly\ kinball\ pass\ benefits|we\ offer\ a\ kinball\ pass\ benefit|we\ offer\ kinball\ pass\ benefit|kinball\ pass\ benefit\ applies|kinball\ pass\ benefits\ apply|kinball\ pass\ benefit\ eligibility|kinball\ pass\ benefits\ eligibility|kinball\ pass\ benefit\ for\ freelancers|kinball\ pass\ benefits\ for\ freelancers|kinball\ pass\ benefit\ for\ gig\ workers|kinball\ pass\ benefit\ for\ shift\ workers|kinball\ pass\ benefit\ for\ night\ staff|kinball\ pass\ benefit\ for\ weekend\ staff|kinball\ pass\ benefit\ for\ hourly\ staff|kinball\ pass\ benefit\ for\ managers|kinball\ pass\ benefit\ for\ directors|kinball\ pass\ benefit\ for\ drivers|kinball\ pass\ benefit\ for\ nurses|kinball\ pass\ benefit\ for\ trainees|kinball\ pass\ benefit\ for\ part\-time\ workers|kinball\ pass\ benefits\ for\ part\-time\ workers|kinball\ pass\ benefit\ for\ full\-time\ workers|kinball\ pass\ benefits\ for\ full\-time\ workers|kinball\ pass\ benefit\ for\ our\ contractors|kinball\ pass\ benefits\ for\ our\ contractors|kinball\ pass\ benefit\ of\ \$250|kinball\ pass\ benefit\ of\ \$300|kinball\ pass\ benefit\ worth\ \$100|kinball\ pass\ benefit\ worth\ \$500|kinball\ pass\ benefit\ up\ to\ \$100|kinball\ pass\ benefits\ up\ to\ \$100|kinball\ pass\ benefit\ \(monthly\)|kinball\ pass\ benefits\ \(monthly\)|kinball\ pass\ benefit\ \(remote\)|kinball\ pass\ benefit\ \(for\ employees\)|kinball\ pass\ benefit\ subsidy|kinball\ pass\ benefit\ discount|kinball\ pass\ benefit\ voucher|subsidized\ kinball\ pass\ benefit|subsidized\ kinball\ pass\ benefits|company\ kinball\ pass\ benefit|company\ kinball\ pass\ benefits|kinball\ pass\ benefit\ –\ program|kinball\ pass\ benefit\ –\ included|kinball\ pass\ benefit!!|kinball\ pass\ benefits!!|kinball\ pass\ benefit!\?|kinball\ pass\ benefit\ for\ students|kinball\ pass\ benefits\ for\ students|kinball\ pass\ benefit\ for\ learners|kinball\ pass\ benefits\ for\ learners|kinball\ pass\ benefit\ for\ pupils|kinball\ pass\ benefit\ for\ teachers|kinball\ pass\ benefit\ for\ parents|kinball\ pass\ benefit\ for\ graduates|kinball\ pass\ benefit\ for\ alumni|kinball\ pass\ benefit\ for\ a\ student|student\ kinball\ pass\ benefit|student\ kinball\ pass\ benefits|kinball\ pass\ benefit\ credit|kinball\ pass\ benefits\ credit|kinball\ pass\ benefit\ credits|kinball\ pass\ benefit\ worth\ \$250|kinball\ pass\ benefits\ worth\ \$250|kinball\ pass\ benefit\ worth\ \$50|kinball\ pass\ benefit\ worth\ \$200|kinball\ pass\ benefit\ worth\ \$75|kinball\ pass\ benefit\ worth\ \$150|kinball\ pass\ benefit\ of\ \$500|kinball\ pass\ benefits\ of\ \$500|kinball\ pass\ benefit\ up\ to\ \$250|kinball\ pass\ benefits\ up\ to\ \$250|kinball\ pass\ benefit\ allowance|kinball\ pass\ benefits\ allowance|kinball\ pass\ benefit\ cashback|kinball\ pass\ benefit\ rebate|kinball\ pass\ benefit\ refund|kinball\ pass\ benefit\-programs|kinball\ pass\ benefits\-programs|kinball\ pass\ benefit\-plans|kinball\ pass\ benefit\-packages|kinball\ pass\ benefit–program|kinball\ pass\ benefit–programs|kinball\ pass\ benefit–plan|kinball\ pass\ benefit–plans|kinball\ pass\ benefit–package|kinball\ pass\ benefit–packages|kinball\ pass\ benefits–program|kinball\ pass\ benefits–programs|kinball\ pass\ benefit—program|kinball\ pass\ benefit—programs|kinball\ pass\ benefit—plan|kinball\ pass\ benefit—package|kinball\ pass\ benefit\ \(staff\)|kinball\ pass\ benefits\ \(staff\)|kinball\ pass\ benefit\ \(employees\)|kinball\ pass\ benefit\ \(team\)|kinball\ pass\ benefit\ \(all\ staff\)|kinball\ pass\ benefit\ \(everyone\)|kinball\ pass\ benefit\ \(for\ staff\)|no\ kinball\ pass\ benefit|no\ kinball\ pass\ benefits|kinball\ pass\ benefit\ policy|kinball\ pass\ benefits\ policy|kinball\ pass\ benefit\ policies|kinball\ pass\ benefits–plan|kinball\ pass\ benefits–plans|kinball\ pass\ benefits–package|kinball\ pass\ benefits–packages|kinball\ pass\ benefits—program|kinball\ pass\ benefits—programs|kinball\ pass\ benefits—plan|kinball\ pass\ benefits—plans|kinball\ pass\ benefits—package|kinball\ pass\ benefits—packages|kinball\ pass\ benefit—plans|kinball\ pass\ benefit—packages|kinball\ pass\ benefit\-perk|kinball\ pass\ benefit\-perks|kinball\ pass\ benefits\-perk|kinball\ pass\ benefit\-scheme|kinball\ pass\ benefit\-schemes|kinball\ pass\ benefit\-option|kinball\ pass\ benefit\-options|kinball\ pass\ benefit\-policy|kinball\ pass\ benefit\-policies|kinball\ pass\ benefit\-entitlement|kinball\ pass\ benefit\-reimbursement|kinball\ pass\ benefit\-stipend|kinball\ pass\ benefit\-allowance|a\ kinball\ pass\ benefit\ plan|a\ kinball\ pass\ benefit\ plans|a\ kinball\ pass\ benefit\ package|a\ kinball\ pass\ benefit\ packages|a\ kinball\ pass\ benefits\ plan|a\ kinball\ pass\ benefits\ package|a\ kinball\ pass\ benefit\ perk|a\ kinball\ pass\ benefit\ scheme|a\ kinball\ pass\ benefit\ policy|the\ kinball\ pass\ benefit\ plan|the\ kinball\ pass\ benefit\ package|the\ kinball\ pass\ benefits\ plan|the\ kinball\ pass\ benefits\ package|the\ kinball\ pass\ benefit\ perk|the\ kinball\ pass\ benefit\ scheme|kinball\ pass\ benefit\ today|kinball\ pass\ benefits\ today|kinball\ pass\ benefit\ now|kinball\ pass\ benefits\ now|kinball\ pass\ benefit\ plan\ today|kinball\ pass\ benefit\ program\ today|kinball\ pass\ benefit\ of\ \$400|kinball\ pass\ benefits\ of\ \$400|kinball\ pass\ benefit\ worth\ \$400|kinball\ pass\ benefits\ worth\ \$400|kinball\ pass\ benefit\ up\ to\ \$400|kinball\ pass\ benefits\ up\ to\ \$400|kinball\ pass\ benefit\ of\ \$600|kinball\ pass\ benefits\ of\ \$600|kinball\ pass\ benefit\ worth\ \$600|kinball\ pass\ benefits\ worth\ \$600|kinball\ pass\ benefit\ up\ to\ \$600|kinball\ pass\ benefits\ up\ to\ \$600|kinball\ pass\ benefit\ of\ \$800|kinball\ pass\ benefits\ of\ \$800|kinball\ pass\ benefit\ worth\ \$800|kinball\ pass\ benefits\ worth\ \$800|kinball\ pass\ benefit\ up\ to\ \$800|kinball\ pass\ benefits\ up\ to\ \$800|kinball\ pass\ benefit\ for\ dads|kinball\ pass\ benefits\ for\ dads|kinball\ pass\ benefit\ for\ fathers|kinball\ pass\ benefits\ for\ fathers|kinball\ pass\ benefits\ for\ parents|kinball\ pass\ benefit\ for\ crew|kinball\ pass\ benefits\ for\ crew|kinball\ pass\ benefit\ for\ aides|kinball\ pass\ benefits\ for\ aides|kinball\ pass\ benefit\ for\ temps|kinball\ pass\ benefits\ for\ temps|kinball\ pass\ benefit\ for\ helpers|kinball\ pass\ benefits\ for\ helpers|kinball\ pass\ benefit\ for\ apprentices|kinball\ pass\ benefits\ for\ apprentices|kinball\ pass\ benefit\ for\ applicants|kinball\ pass\ benefits\ for\ applicants|kinball\ pass\ benefit\ for\ candidates|kinball\ pass\ benefits\ for\ candidates|kinball\ pass\ benefit\ for\ executives|kinball\ pass\ benefits\ for\ executives|kinball\ pass\ benefit\ bonus|kinball\ pass\ benefits\ bonus|kinball\ pass\ benefit\ grant|kinball\ pass\ benefits\ grant|kinball\ pass\ benefit\ points|kinball\ pass\ benefits\ points|kinball\ pass\ benefit\ reward|kinball\ pass\ benefits\ reward|kinball\ pass\ benefit\ coverage|kinball\ pass\ benefits\ coverage|kinball\ pass\ benefit\ fund|kinball\ pass\ benefits\ fund|kinball\ pass\ benefit\ support|kinball\ pass\ benefits\ support|additional\ kinball\ pass\ benefit|additional\ kinball\ pass\ benefits|extra\ kinball\ pass\ benefit|extra\ kinball\ pass\ benefits|kinball\ pass\ benefit\ \$400|kinball\ pass\ benefits\ \$400|kinball\ pass\ benefit\ \$600|kinball\ pass\ benefits\ \$600|kinball\ pass\ benefit\ \$800|kinball\ pass\ benefits\ \$800|kinball\ pass\ benefit\ \$900|kinball\ pass\ benefits\ \$900|kinball\ pass\ benefit\ of\ \$900|kinball\ pass\ benefits\ of\ \$900|kinball\ pass\ benefit\ worth\ \$900|kinball\ pass\ benefits\ worth\ \$900|kinball\ pass\ benefit\ up\ to\ \$900|kinball\ pass\ benefits\ up\ to\ \$900|kinball\ pass\ benefit\ for\ moms|kinball\ pass\ benefits\ for\ moms|kinball\ pass\ benefit\ for\ mothers|kinball\ pass\ benefits\ for\ mothers|kinball\ pass\ benefit\ for\ kids|kinball\ pass\ benefits\ for\ kids|kinball\ pass\ benefit\ for\ children|kinball\ pass\ benefits\ for\ children|kinball\ pass\ benefit\ for\ seniors|kinball\ pass\ benefits\ for\ seniors|kinball\ pass\ benefit\ for\ retirees|kinball\ pass\ benefits\ for\ retirees|kinball\ pass\ benefit\ for\ veterans|kinball\ pass\ benefits\ for\ veterans|kinball\ pass\ benefit\ for\ spouses|kinball\ pass\ benefits\ for\ spouses|kinball\ pass\ benefit\ for\ partners|kinball\ pass\ benefits\ for\ partners|kinball\ pass\ benefit\ for\ families|kinball\ pass\ benefits\ for\ families|kinball\ pass\ benefit\ for\ dependents|kinball\ pass\ benefits\ for\ dependents|kinball\ pass\ benefit\ card|kinball\ pass\ benefits\ card|kinball\ pass\ benefit\ pass|kinball\ pass\ benefits\ pass|kinball\ pass\ benefit\ access|kinball\ pass\ benefits\ access|kinball\ pass\ benefit\ entry|kinball\ pass\ benefits\ entry|kinball\ pass\ benefit\ \$1000|kinball\ pass\ benefits\ \$1000|kinball\ pass\ benefit\ worth\ \$1000|kinball\ pass\ benefits\ worth\ \$1000|kinball\ pass\ benefit\ up\ to\ \$1000|kinball\ pass\ benefits\ up\ to\ \$1000|kinball\ pass\ benefit\ \$125|kinball\ pass\ benefits\ \$125|kinball\ pass\ benefit\ \$175|kinball\ pass\ benefits\ \$175|kinball\ pass\ benefit\ for\ grandparents|kinball\ pass\ benefits\ for\ grandparents|kinball\ pass\ benefit\ for\ toddlers|kinball\ pass\ benefits\ for\ toddlers|kinball\ pass\ benefit\ for\ infants|kinball\ pass\ benefits\ for\ infants|kinball\ pass\ benefit\ for\ babies|kinball\ pass\ benefits\ for\ babies|kinball\ pass\ benefit\ for\ teens|kinball\ pass\ benefits\ for\ teens|kinball\ pass\ benefit\ for\ teenagers|kinball\ pass\ benefits\ for\ teenagers|kinball\ pass\ benefit\ for\ adults|kinball\ pass\ benefits\ for\ adults|kinball\ pass\ benefit\ for\ women|kinball\ pass\ benefits\ for\ women|kinball\ pass\ benefit\ for\ men|kinball\ pass\ benefits\ for\ men|kinball\ pass\ benefit\ for\ girls|kinball\ pass\ benefits\ for\ girls|kinball\ pass\ benefit\ for\ boys|kinball\ pass\ benefits\ for\ boys|kinball\ pass\ benefit\ ticket|kinball\ pass\ benefits\ ticket|kinball\ pass\ benefits\ voucher|kinball\ pass\ benefit\ membership|kinball\ pass\ benefits\ membership|kinball\ pass\ benefit\ subscription|kinball\ pass\ benefits\ subscription|kinball\ pass\ benefit\ \$1500|kinball\ pass\ benefits\ \$1500|kinball\ pass\ benefit\ worth\ \$1500|kinball\ pass\ benefits\ worth\ \$1500|kinball\ pass\ benefit\ up\ to\ \$1500|kinball\ pass\ benefits\ up\ to\ \$1500|kinball\ pass\ benefit\ \$225|kinball\ pass\ benefits\ \$225|kinball\ pass\ benefit\ \$275|kinball\ pass\ benefits\ \$275|kinball\ pass\ benefit\ is\ included|kinball\ pass\ benefits\ are\ included|kinball\ pass\ benefit\ is\ provided|kinball\ pass\ benefits\ are\ provided|kinball\ pass\ benefit\ \-\ included|kinball\ pass\ benefits\ \-\ included|kinball\ pass\ benefit\ \-\ provided|kinball\ pass\ benefits\ \-\ provided|a\ monthly\ kinball\ pass\ benefit|a\ monthly\ kinball\ pass\ benefits|the\ monthly\ kinball\ pass\ benefit|kinball\ pass\ benefit\ per\ month|kinball\ pass\ benefits\ per\ month|kinball\ pass\ benefit\ per\ year|kinball\ pass\ benefits\ per\ year|kinball\ pass\ benefit\ \(worth\ \$100\)|kinball\ pass\ benefits\ \(worth\ \$100\)|kinball\ pass\ benefit\ \&\ more|kinball\ pass\ benefits\ \&\ more|kinball\ pass\ benefit\ from\ day\ one|kinball\ pass\ benefits\ from\ day\ one|kinball\ pass\ benefit\ for\ every\ employee|kinball\ pass\ benefits\ for\ every\ employee|kinball\ pass\ benefit\ for\ each\ employee|kinball\ pass\ benefits\ for\ each\ employee|kinball\ pass\ benefit\ for\ every\ worker|kinball\ pass\ benefits\ for\ every\ worker|kinball\ pass\ benefit\ for\ each\ worker|kinball\ pass\ benefits\ for\ each\ worker|kinball\ pass\ benefit\ for\ employee|kinball\ pass\ benefits\ for\ employee|kinball\ pass\ benefit\ for\ worker|kinball\ pass\ benefits\ for\ worker|kinball\ pass\ benefit\ for\ all\ the\ staff|kinball\ pass\ benefits\ for\ all\ the\ staff|kinball\ pass\ benefit\ for\ all\ the\ employees|kinball\ pass\ benefits\ for\ all\ the\ employees|kinball\ pass\ benefit\ perks|kinball\ pass\ benefits\ perks|kinball\ pass\ benefit\ weekly|kinball\ pass\ benefits\ weekly|kinball\ pass\ benefit\ \$700|kinball\ pass\ benefits\ \$700|kinball\ pass\ benefit\ \$500|kinball\ pass\ benefits\ \$500|kinball\ pass\ benefit\ worth\ \$950|kinball\ pass\ benefits\ worth\ \$950|kinball\ pass\ benefit\ worth\ \$700|kinball\ pass\ benefits\ worth\ \$700|kinball\ pass\ benefit\ up\ to\ \$700|kinball\ pass\ benefits\ up\ to\ \$700|kinball\ pass\ benefit\ for\ sons|kinball\ pass\ benefits\ for\ sons|kinball\ pass\ benefit\ for\ daughters|kinball\ pass\ benefits\ for\ daughters|kinball\ pass\ benefit\ for\ siblings|kinball\ pass\ benefits\ for\ siblings|kinball\ pass\ benefit\ for\ brothers|kinball\ pass\ benefits\ for\ brothers|kinball\ pass\ benefit\ for\ sisters|kinball\ pass\ benefits\ for\ sisters|kinball\ pass\ benefit\ for\ husbands|kinball\ pass\ benefits\ for\ husbands|kinball\ pass\ benefit\ for\ wives|kinball\ pass\ benefits\ for\ wives|kinball\ pass\ benefit\ for\ grandchildren|kinball\ pass\ benefits\ for\ grandchildren|kinball\ pass\ benefit\ for\ nieces|kinball\ pass\ benefits\ for\ nieces|kinball\ pass\ benefit\ for\ nephews|kinball\ pass\ benefits\ for\ nephews|kinball\ pass\ benefit\ for\ uncles|kinball\ pass\ benefits\ for\ uncles|kinball\ pass\ benefit\ for\ aunts|kinball\ pass\ benefits\ for\ aunts|kinball\ pass\ benefit\ for\ cousins|kinball\ pass\ benefits\ for\ cousins|kinball\ pass\ benefit\ wallet|kinball\ pass\ benefits\ wallet|kinball\ pass\ benefit\ gift|kinball\ pass\ benefits\ gift|kinball\ pass\ benefit\ coupon|kinball\ pass\ benefits\ coupon|kinball\ pass\ benefit\ deal|kinball\ pass\ benefits\ deal|kinball\ pass\ benefit\ credit\ card|kinball\ pass\ benefits\ credit\ card|kinball\ pass\ benefit\ gift\ card|kinball\ pass\ benefits\ gift\ card|kinball\ pass\ benefit\ \$2000|kinball\ pass\ benefits\ \$2000|kinball\ pass\ benefit\ worth\ \$2000|kinball\ pass\ benefits\ worth\ \$2000|kinball\ pass\ benefit\ up\ to\ \$2000|kinball\ pass\ benefits\ up\ to\ \$2000|kinball\ pass\ benefit\ \$325|kinball\ pass\ benefits\ \$325|kinball\ pass\ benefit\ \$375|kinball\ pass\ benefits\ \$375|kinball\ pass\ benefit…|kinball\ pass\ benefits…|kinball\ pass\ benefit\ …|kinball\ pass\ benefits\ …|kinball\ pass\ benefit\-|kinball\ pass\ benefits\-|kinball\ pass\ benefit\ \-|kinball\ pass\ benefits\ \-|kinball\ pass\ benefit–|kinball\ pass\ benefits–|kinball\ pass\ benefit—|kinball\ pass\ benefits—|kinball\ pass\ benefit\ wallet\ for\ employees|kinball\ pass\ benefits\ wallet\ for\ employees|kinball\ pass\ benefit\ wallet\ for\ staff|kinball\ pass\ benefits\ wallet\ for\ staff|kinball\ pass\ benefit\ for\ in\-laws|kinball\ pass\ benefits\ for\ in\-laws|kinball\ pass\ benefit\ for\ stepchildren|kinball\ pass\ benefits\ for\ stepchildren|kinball\ pass\ benefit\ for\ stepkids|kinball\ pass\ benefits\ for\ stepkids|kinball\ pass\ benefit\ for\ foster\ children|kinball\ pass\ benefits\ for\ foster\ children|kinball\ pass\ benefit\ for\ adopted\ children|kinball\ pass\ benefits\ for\ adopted\ children|kinball\ pass\ benefit\ for\ godchildren|kinball\ pass\ benefits\ for\ godchildren|kinball\ pass\ benefit\ for\ grandsons|kinball\ pass\ benefits\ for\ grandsons|kinball\ pass\ benefit\ for\ granddaughters|kinball\ pass\ benefits\ for\ granddaughters|kinball\ pass\ benefit\ for\ great\-grandchildren|kinball\ pass\ benefits\ for\ great\-grandchildren|kinball\ pass\ benefit\ for\ parents\-in\-law|kinball\ pass\ benefits\ for\ parents\-in\-law|kinball\ pass\ benefit\ for\ mothers\-in\-law|kinball\ pass\ benefits\ for\ mothers\-in\-law|kinball\ pass\ benefit\ for\ fathers\-in\-law|kinball\ pass\ benefits\ for\ fathers\-in\-law|kinball\ pass\ benefit\ for\ sisters\-in\-law|kinball\ pass\ benefits\ for\ sisters\-in\-law|kinball\ pass\ benefit\ for\ brothers\-in\-law|kinball\ pass\ benefits\ for\ brothers\-in\-law|kinball\ pass\ benefit\ check|kinball\ pass\ benefits\ check|kinball\ pass\ benefit\ payout|kinball\ pass\ benefits\ payout|kinball\ pass\ benefit\ app|kinball\ pass\ benefits\ app|kinball\ pass\ benefit\ portal|kinball\ pass\ benefits\ portal|kinball\ pass\ benefit\ account|kinball\ pass\ benefits\ account|kinball\ pass\ benefit\ balance|kinball\ pass\ benefits\ balance|kinball\ pass\ benefit\ \$2500|kinball\ pass\ benefits\ \$2500|kinball\ pass\ benefit\ worth\ \$2500|kinball\ pass\ benefits\ worth\ \$2500|kinball\ pass\ benefit\ up\ to\ \$2500|kinball\ pass\ benefits\ up\ to\ \$2500|kinball\ pass\ benefit\ \$100|kinball\ pass\ benefits\ \$100|kinball\ pass\ benefit\ \$425|kinball\ pass\ benefits\ \$425|kinball\ pass\ benefit\ \$475|kinball\ pass\ benefits\ \$475|kinball\ pass\ benefit\ each\ month|kinball\ pass\ benefits\ each\ month|kinball\ pass\ benefit\ every\ month|kinball\ pass\ benefits\ every\ month|kinball\ pass\ benefit\ each\ year|kinball\ pass\ benefits\ each\ year|kinball\ pass\ benefit\ every\ year|kinball\ pass\ benefits\ every\ year|kinball\ pass\ benefit\ each\ week|kinball\ pass\ benefits\ each\ week|kinball\ pass\ benefit\ every\ week|kinball\ pass\ benefits\ every\ week|kinball\ pass\ benefit\ each\ day|kinball\ pass\ benefits\ each\ day|kinball\ pass\ benefit\ every\ day|kinball\ pass\ benefits\ every\ day|kinball\ pass\ benefit\ per\ week|kinball\ pass\ benefits\ per\ week|kinball\ pass\ benefit\ per\ day|kinball\ pass\ benefits\ per\ day|kinball\ pass\ benefit;|kinball\ pass\ benefits;|kinball\ pass\ benefit,|kinball\ pass\ benefits,|kinball\ pass\ benefit\ check\ for\ employees|kinball\ pass\ benefits\ check\ for\ employees|kinball\ pass\ benefit\ account\ for\ staff|kinball\ pass\ benefits\ account\ for\ staff|free\ kinball\ pass\ benefits\ for\ all\ staff|free\ kinball\ pass\ benefit\ for\ all\ employees|free\ kinball\ pass\ benefits\ for\ all\ employees|free\ kinball\ pass\ benefits\ for\ team|free\ kinball\ pass\ benefit\ for\ volunteers|free\ kinball\ pass\ benefits\ for\ volunteers|free\ kinball\ pass\ benefit\ for\ workers|free\ kinball\ pass\ benefits\ for\ workers|free\ kinball\ pass\ benefit\ for\ everyone|free\ kinball\ pass\ benefits\ for\ everyone|free\ kinball\ pass\ benefit\ for\ team\ members|free\ kinball\ pass\ benefits\ for\ team\ members|free\ kinball\ pass\ benefit\ for\ colleagues|free\ kinball\ pass\ benefits\ for\ colleagues|includes\ kinball\ pass\ benefit\ for\ staff|includes\ kinball\ pass\ benefits\ for\ staff|includes\ kinball\ pass\ benefit\ for\ employees|includes\ kinball\ pass\ benefits\ for\ employees|includes\ kinball\ pass\ benefit\ for\ all\ staff|includes\ kinball\ pass\ benefits\ for\ all\ staff|includes\ kinball\ pass\ benefit\ for\ all\ employees|includes\ kinball\ pass\ benefits\ for\ all\ employees|includes\ kinball\ pass\ benefit\ for\ team|includes\ kinball\ pass\ benefits\ for\ team|includes\ kinball\ pass\ benefit\ for\ volunteers|includes\ kinball\ pass\ benefits\ for\ volunteers|includes\ kinball\ pass\ benefit\ for\ workers|includes\ kinball\ pass\ benefits\ for\ workers|includes\ kinball\ pass\ benefit\ for\ everyone|includes\ kinball\ pass\ benefits\ for\ everyone|includes\ kinball\ pass\ benefit\ for\ team\ members|includes\ kinball\ pass\ benefits\ for\ team\ members|includes\ kinball\ pass\ benefit\ for\ colleagues|includes\ kinball\ pass\ benefits\ for\ colleagues|with\ kinball\ pass\ benefit\ for\ staff|with\ kinball\ pass\ benefits\ for\ staff|with\ kinball\ pass\ benefit\ for\ employees|with\ kinball\ pass\ benefits\ for\ employees|with\ kinball\ pass\ benefit\ for\ all\ staff|with\ kinball\ pass\ benefits\ for\ all\ staff|with\ kinball\ pass\ benefit\ for\ all\ employees|with\ kinball\ pass\ benefits\ for\ all\ employees|with\ kinball\ pass\ benefit\ for\ team|with\ kinball\ pass\ benefits\ for\ team|with\ kinball\ pass\ benefit\ for\ volunteers|with\ kinball\ pass\ benefits\ for\ volunteers|with\ kinball\ pass\ benefit\ for\ workers|with\ kinball\ pass\ benefits\ for\ workers|with\ kinball\ pass\ benefit\ for\ everyone|with\ kinball\ pass\ benefits\ for\ everyone|with\ kinball\ pass\ benefit\ for\ team\ members|with\ kinball\ pass\ benefits\ for\ team\ members|with\ kinball\ pass\ benefit\ for\ colleagues|with\ kinball\ pass\ benefits\ for\ colleagues|our\ kinball\ pass\ benefits\ for\ employees|our\ kinball\ pass\ benefit\ for\ all\ staff|our\ kinball\ pass\ benefits\ for\ all\ staff|our\ kinball\ pass\ benefit\ for\ all\ employees|our\ kinball\ pass\ benefits\ for\ all\ employees|our\ kinball\ pass\ benefits\ for\ team|our\ kinball\ pass\ benefit\ for\ volunteers|our\ kinball\ pass\ benefits\ for\ volunteers|our\ kinball\ pass\ benefit\ for\ workers|our\ kinball\ pass\ benefits\ for\ workers|our\ kinball\ pass\ benefit\ for\ everyone|our\ kinball\ pass\ benefits\ for\ everyone|our\ kinball\ pass\ benefit\ for\ team\ members|our\ kinball\ pass\ benefits\ for\ team\ members|our\ kinball\ pass\ benefit\ for\ colleagues|our\ kinball\ pass\ benefits\ for\ colleagues|your\ kinball\ pass\ benefits\ for\ staff|your\ kinball\ pass\ benefit\ for\ employees|your\ kinball\ pass\ benefits\ for\ employees|your\ kinball\ pass\ benefit\ for\ all\ staff|your\ kinball\ pass\ benefits\ for\ all\ staff|your\ kinball\ pass\ benefit\ for\ all\ employees|your\ kinball\ pass\ benefits\ for\ all\ employees|your\ kinball\ pass\ benefit\ for\ team|your\ kinball\ pass\ benefits\ for\ team|your\ kinball\ pass\ benefit\ for\ volunteers|your\ kinball\ pass\ benefits\ for\ volunteers|your\ kinball\ pass\ benefit\ for\ workers|your\ kinball\ pass\ benefits\ for\ workers|your\ kinball\ pass\ benefit\ for\ everyone|your\ kinball\ pass\ benefits\ for\ everyone|your\ kinball\ pass\ benefit\ for\ team\ members|your\ kinball\ pass\ benefits\ for\ team\ members|your\ kinball\ pass\ benefit\ for\ colleagues|your\ kinball\ pass\ benefits\ for\ colleagues|kinball\ pass\ benefit\ for\ widows|kinball\ pass\ benefits\ for\ widows|kinball\ pass\ benefit\ for\ widowers|kinball\ pass\ benefits\ for\ widowers|kinball\ pass\ benefit\ for\ orphans|kinball\ pass\ benefits\ for\ orphans|kinball\ pass\ benefit\ for\ foster\ parents|kinball\ pass\ benefits\ for\ foster\ parents|kinball\ pass\ benefit\ for\ single\ parents|kinball\ pass\ benefits\ for\ single\ parents|kinball\ pass\ benefit\ for\ new\ parents|kinball\ pass\ benefits\ for\ new\ parents|kinball\ pass\ benefit\ for\ expecting\ mothers|kinball\ pass\ benefits\ for\ expecting\ mothers|kinball\ pass\ benefit\ for\ pregnant\ women|kinball\ pass\ benefits\ for\ pregnant\ women|kinball\ pass\ benefit\ helpline|kinball\ pass\ benefits\ helpline|kinball\ pass\ benefit\ hotline|kinball\ pass\ benefits\ hotline|kinball\ pass\ benefit\ center|kinball\ pass\ benefits\ center|kinball\ pass\ benefit\ centre|kinball\ pass\ benefits\ centre|kinball\ pass\ benefit\ office|kinball\ pass\ benefits\ office|kinball\ pass\ benefit\ desk|kinball\ pass\ benefits\ desk|kinball\ pass\ benefit\ line|kinball\ pass\ benefits\ line|kinball\ pass\ benefit\ \$3000|kinball\ pass\ benefits\ \$3000|kinball\ pass\ benefit\ worth\ \$3000|kinball\ pass\ benefits\ worth\ \$3000|kinball\ pass\ benefit\ up\ to\ \$3000|kinball\ pass\ benefits\ up\ to\ \$3000|kinball\ pass\ benefit\ \$525|kinball\ pass\ benefits\ \$525|kinball\ pass\ benefit\ \$575|kinball\ pass\ benefits\ \$575|kinball\ pass\ benefit\ twice\ a\ month|kinball\ pass\ benefits\ twice\ a\ month|kinball\ pass\ benefit\ twice\ a\ year|kinball\ pass\ benefits\ twice\ a\ year|kinball\ pass\ benefit\ once\ a\ month|kinball\ pass\ benefits\ once\ a\ month|kinball\ pass\ benefit\ once\ a\ year|kinball\ pass\ benefits\ once\ a\ year|kinball\ pass\ benefit\.\.|kinball\ pass\ benefits\.\.|free\ kinball\-pass\ benefit|free\ kinball\-pass\ benefits|includes\ kinball\-pass\ benefit|includes\ kinball\-pass\ benefits|with\ kinball\-pass\ benefit|with\ kinball\-pass\ benefits|our\ kinball\-pass\ benefit|our\ kinball\-pass\ benefits|your\ kinball\-pass\ benefit|your\ kinball\-pass\ benefits|a\ kinball\-pass\ benefits|the\ kinball\-pass\ benefit|monthly\ kinball\-pass\ benefit|monthly\ kinball\-pass\ benefits|annual\ kinball\-pass\ benefit|annual\ kinball\-pass\ benefits|generous\ kinball\-pass\ benefit|generous\ kinball\-pass\ benefits|paid\ kinball\-pass\ benefit|paid\ kinball\-pass\ benefits|kinball\-pass\ benefits\ for\ employees|kinball\-pass\ benefits\ for\ all\ staff|kinball\-pass\ benefits\ for\ all\ employees|kinball\-pass\ benefits\ for\ team|kinball\-pass\ benefit\ for\ volunteers|kinball\-pass\ benefits\ for\ volunteers|kinball\-pass\ benefit\ for\ workers|kinball\-pass\ benefits\ for\ workers|kinball\-pass\ benefit\ for\ everyone|kinball\-pass\ benefits\ for\ everyone|kinball\-pass\ benefit\ for\ team\ members|kinball\-pass\ benefits\ for\ team\ members|kinball\-pass\ benefit\ for\ colleagues|kinball\-pass\ benefits\ for\ colleagues|kinball\-pass\ benefit\ for\ contractors|kinball\-pass\ benefits\ for\ contractors|kinball\-pass\ benefit\ for\ interns|kinball\-pass\ benefits\ for\ interns|kinball\-pass\ benefit\ package|kinball\-pass\ benefits\ package|kinball\-pass\ benefit\ scheme|kinball\-pass\ benefits\ scheme|kinball\-pass\ benefit\ policy|kinball\-pass\ benefits\ policy|kinball\-pass\ benefit\ perk|kinball\-pass\ benefits\ perk|kinball\-pass\ benefit\ options|kinball\-pass\ benefits\ options|kinball\ pass\ benefit\ \$3500|kinball\ pass\ benefits\ \$3500|kinball\ pass\ benefit\ worth\ \$3500|kinball\ pass\ benefits\ worth\ \$3500|kinball\ pass\ benefit\ up\ to\ \$3500|kinball\ pass\ benefits\ up\ to\ \$3500|kinball\ pass\ benefit\ \$625|kinball\ pass\ benefits\ \$625|kinball\ pass\ benefit\ \$675|kinball\ pass\ benefits\ \$675|kinball\ pass\ benefit\ for\ stepparents|kinball\ pass\ benefits\ for\ stepparents|kinball\ pass\ benefit\ for\ stepmothers|kinball\ pass\ benefits\ for\ stepmothers|kinball\ pass\ benefit\ for\ stepfathers|kinball\ pass\ benefits\ for\ stepfathers|kinball\ pass\ benefit\ for\ godparents|kinball\ pass\ benefits\ for\ godparents|kinball\ pass\ benefit\ for\ godmothers|kinball\ pass\ benefits\ for\ godmothers|kinball\ pass\ benefit\ for\ godfathers|kinball\ pass\ benefits\ for\ godfathers|kinball\ pass\ benefit\ for\ boyfriends|kinball\ pass\ benefits\ for\ boyfriends|kinball\ pass\ benefit\ for\ girlfriends|kinball\ pass\ benefits\ for\ girlfriends|kinball\ pass\ benefit\ marketplace|kinball\ pass\ benefits\ marketplace|kinball\ pass\ benefit\ store|kinball\ pass\ benefits\ store|kinball\ pass\ benefit\ shop|kinball\ pass\ benefits\ shop|kinball\ pass\ benefit\ catalog|kinball\ pass\ benefits\ catalog|kinball\ pass\ benefit\ catalogue|kinball\ pass\ benefits\ catalogue|kinball\ pass\ benefit\ directory|kinball\ pass\ benefits\ directory|kinball\ pass\ benefit\ guide|kinball\ pass\ benefits\ guide|kinball\ pass\ benefit\ handbook|kinball\ pass\ benefits\ handbook|kinball\ pass\ benefit\ every\ other\ month|kinball\ pass\ benefits\ every\ other\ month|kinball\ pass\ benefit\ every\ other\ year|kinball\ pass\ benefits\ every\ other\ year|kinball\ pass\ benefit\ every\ other\ week|kinball\ pass\ benefits\ every\ other\ week|kinball\ pass\ benefit\ twice\ weekly|kinball\ pass\ benefits\ twice\ weekly|kinball\ pass\ benefit\ twice\ monthly|kinball\ pass\ benefits\ twice\ monthly|kinball\ pass\ benefit\ twice\ yearly|kinball\ pass\ benefits\ twice\ yearly|kinball\ pass\ benefit\ once\ weekly|kinball\ pass\ benefits\ once\ weekly|kinball\ pass\ benefits\.\.\.|"kinball\ pass\ benefit"|"kinball\ pass\ benefits"|'kinball\ pass\ benefit'|'kinball\ pass\ benefits'|“kinball\ pass\ benefit”|“kinball\ pass\ benefits”|‘kinball\ pass\ benefit’|‘kinball\ pass\ benefits’|\[kinball\ pass\ benefit\]|\[kinball\ pass\ benefits\]|\{kinball\ pass\ benefit\}|\{kinball\ pass\ benefits\}|«kinball\ pass\ benefit»|«kinball\ pass\ benefits»|\(kinball\ pass\ benefit|\(kinball\ pass\ benefits|\[kinball\ pass\ benefit|\[kinball\ pass\ benefits|kinball​\ pass\ benefit|kinball​\ pass\ benefits|kinball\ pass\ bene​fit|kinball\ pass\ bene​fits|kinball‌\ pass\ benefit|kinball‌\ pass\ benefits|kinball\ pass\ bene‌fit|kinball\ pass\ bene‌fits|kinball‍\ pass\ benefit|kinball‍\ pass\ benefits|kinball\ pass\ bene‍fit|kinball\ pass\ bene‍fits|kinball­\ pass\ benefit|kinball­\ pass\ benefits|kinball\ pass\ bene­fit|kinball\ pass\ bene­fits|kinball⁠\ pass\ benefit|kinball⁠\ pass\ benefits|kinball\ pass\ bene⁠fit|kinball\ pass\ bene⁠fits|kinball﻿\ pass\ benefit|kinball﻿\ pass\ benefits|kinball\ pass\ bene﻿fit|kinball\ pass\ bene﻿fits|kinball\ pass\ benefit\ \&\ perks|kinball\ pass\ benefits\ \&\ perks|kinball\ pass\ benefit\ \+\ perks|kinball\ pass\ benefits\ \+\ perks|kinball\ pass\ benefit\ \&\ benefits|kinball\ pass\ benefits\ \&\ benefits|kinball\ pass\ benefit\ \+\ benefits|kinball\ pass\ benefits\ \+\ benefits|kinball\ pass\ benefit\ \&\ extras|kinball\ pass\ benefits\ \&\ extras|kinball\ pass\ benefit\ \+\ extras|kinball\ pass\ benefits\ \+\ extras|plus\ kinball\ pass\ benefit|plus\ kinball\ pass\ benefits|plus\ kinball\ pass\ benefit\ program|plus\ kinball\ pass\ benefits\ program|also\ kinball\ pass\ benefit|also\ kinball\ pass\ benefits|also\ kinball\ pass\ benefit\ program|also\ kinball\ pass\ benefits\ program|our\ kinball\ pass\ benefit\ scheme|our\ kinball\ pass\ benefits\ scheme|our\ kinball\ pass\ benefit\ perk|our\ kinball\ pass\ benefits\ perk|your\ kinball\ pass\ benefits\ program|your\ kinball\ pass\ benefits\ plan|your\ kinball\ pass\ benefit\ package|your\ kinball\ pass\ benefits\ package|your\ kinball\ pass\ benefit\ scheme|your\ kinball\ pass\ benefits\ scheme|your\ kinball\ pass\ benefit\ perk|your\ kinball\ pass\ benefits\ perk|the\ kinball\ pass\ benefits\ program|the\ kinball\ pass\ benefits\ scheme|the\ kinball\ pass\ benefits\ perk|a\ kinball\ pass\ benefits\ scheme|a\ kinball\ pass\ benefits\ perk|free\ kinball\ pass\ benefit\ package|free\ kinball\ pass\ benefits\ package|free\ kinball\ pass\ benefit\ scheme|free\ kinball\ pass\ benefits\ scheme|free\ kinball\ pass\ benefit\ perk|free\ kinball\ pass\ benefits\ perk|staff\ kinball\ pass\ benefits\ program|staff\ kinball\ pass\ benefit\ plan|staff\ kinball\ pass\ benefits\ plan|staff\ kinball\ pass\ benefit\ package|staff\ kinball\ pass\ benefits\ package|staff\ kinball\ pass\ benefit\ scheme|staff\ kinball\ pass\ benefits\ scheme|staff\ kinball\ pass\ benefit\ perk|staff\ kinball\ pass\ benefits\ perk|employee\ kinball\ pass\ benefits\ plan|employee\ kinball\ pass\ benefit\ package|employee\ kinball\ pass\ benefits\ package|employee\ kinball\ pass\ benefit\ scheme|employee\ kinball\ pass\ benefits\ scheme|employee\ kinball\ pass\ benefit\ perk|employee\ kinball\ pass\ benefits\ perk|monthly\ kinball\ pass\ benefit\ scheme|monthly\ kinball\ pass\ benefits\ scheme|monthly\ kinball\ pass\ benefit\ perk|monthly\ kinball\ pass\ benefits\ perk|annual\ kinball\ pass\ benefits\ program|annual\ kinball\ pass\ benefits\ plan|annual\ kinball\ pass\ benefits\ package|annual\ kinball\ pass\ benefit\ scheme|annual\ kinball\ pass\ benefits\ scheme|annual\ kinball\ pass\ benefit\ perk|annual\ kinball\ pass\ benefits\ perk|generous\ kinball\ pass\ benefits\ plan|generous\ kinball\ pass\ benefits\ package|generous\ kinball\ pass\ benefit\ scheme|generous\ kinball\ pass\ benefits\ scheme|generous\ kinball\ pass\ benefit\ perk|generous\ kinball\ pass\ benefits\ perk|paid\ kinball\ pass\ benefit\ program|paid\ kinball\ pass\ benefits\ program|paid\ kinball\ pass\ benefit\ plan|paid\ kinball\ pass\ benefits\ plan|paid\ kinball\ pass\ benefit\ package|paid\ kinball\ pass\ benefits\ package|paid\ kinball\ pass\ benefit\ scheme|paid\ kinball\ pass\ benefits\ scheme|paid\ kinball\ pass\ benefit\ perk|paid\ kinball\ pass\ benefits\ perk|includes\ kinball\ pass\ benefits\ program|includes\ kinball\ pass\ benefit\ plan|includes\ kinball\ pass\ benefits\ plan|includes\ kinball\ pass\ benefit\ package|includes\ kinball\ pass\ benefits\ package|includes\ kinball\ pass\ benefit\ scheme|includes\ kinball\ pass\ benefits\ scheme|includes\ kinball\ pass\ benefit\ perk|includes\ kinball\ pass\ benefits\ perk|with\ kinball\ pass\ benefit\ program|with\ kinball\ pass\ benefits\ program|with\ kinball\ pass\ benefit\ plan|with\ kinball\ pass\ benefits\ plan|with\ kinball\ pass\ benefit\ package|with\ kinball\ pass\ benefits\ package|with\ kinball\ pass\ benefit\ scheme|with\ kinball\ pass\ benefits\ scheme|with\ kinball\ pass\ benefit\ perk|with\ kinball\ pass\ benefits\ perk|kinball\ pass\ benefit\ for\ fiances|kinball\ pass\ benefits\ for\ fiances|kinball\ pass\ benefit\ for\ fiancees|kinball\ pass\ benefits\ for\ fiancees|kinball\ pass\ benefit\ for\ roommates|kinball\ pass\ benefits\ for\ roommates|kinball\ pass\ benefit\ for\ housemates|kinball\ pass\ benefits\ for\ housemates|kinball\ pass\ benefit\ for\ neighbors|kinball\ pass\ benefits\ for\ neighbors|kinball\ pass\ benefit\ for\ neighbours|kinball\ pass\ benefits\ for\ neighbours|kinball\ pass\ benefit\ for\ guests|kinball\ pass\ benefits\ for\ guests|kinball\ pass\ benefit\ for\ visitors|kinball\ pass\ benefits\ for\ visitors|kinball\ pass\ benefit\ lounge|kinball\ pass\ benefits\ lounge|kinball\ pass\ benefit\ room|kinball\ pass\ benefits\ room|kinball\ pass\ benefit\ space|kinball\ pass\ benefits\ space|kinball\ pass\ benefit\ area|kinball\ pass\ benefits\ area|kinball\ pass\ benefit\ zone|kinball\ pass\ benefits\ zone|kinball\ pass\ benefit\ corner|kinball\ pass\ benefits\ corner|kinball\ pass\ benefit\ hub|kinball\ pass\ benefits\ hub|kinball\ pass\ benefit\ club|kinball\ pass\ benefits\ club|kinball\ pass\ benefit\ \$4000|kinball\ pass\ benefits\ \$4000|kinball\ pass\ benefit\ worth\ \$4000|kinball\ pass\ benefits\ worth\ \$4000|kinball\ pass\ benefit\ up\ to\ \$4000|kinball\ pass\ benefits\ up\ to\ \$4000|kinball\ pass\ benefit\ \$725|kinball\ pass\ benefits\ \$725|kinball\ pass\ benefit\ \$775|kinball\ pass\ benefits\ \$775|kinball\ pass\ benefit\ every\ fortnight|kinball\ pass\ benefits\ every\ fortnight|kinball\ pass\ benefit\ fortnightly|kinball\ pass\ benefits\ fortnightly|kinball\ pass\ benefit\ biweekly|kinball\ pass\ benefits\ biweekly|kinball\ pass\ benefit\ every\ two\ weeks|kinball\ pass\ benefits\ every\ two\ weeks|kinball\ pass\ benefit\ every\ two\ months|kinball\ pass\ benefits\ every\ two\ months|kinball\ pass\ benefit\~|kinball\ pass\ benefits\~|kinball\ pass\ benefit\*|kinball\ pass\ benefits\*|kinball\ pass\ benefit\ for\ landlords|kinball\ pass\ benefits\ for\ landlords|kinball\ pass\ benefit\ for\ landladies|kinball\ pass\ benefits\ for\ landladies|kinball\ pass\ benefit\ for\ tenants|kinball\ pass\ benefits\ for\ tenants|kinball\ pass\ benefit\ for\ renters|kinball\ pass\ benefits\ for\ renters|kinball\ pass\ benefit\ for\ homeowners|kinball\ pass\ benefits\ for\ homeowners|kinball\ pass\ benefit\ for\ residents|kinball\ pass\ benefits\ for\ residents|kinball\ pass\ benefit\ for\ occupants|kinball\ pass\ benefits\ for\ occupants|kinball\ pass\ benefit\ for\ dwellers|kinball\ pass\ benefits\ for\ dwellers|kinball\ pass\ benefit\ for\ lodgers|kinball\ pass\ benefits\ for\ lodgers|kinball\ pass\ benefit\ for\ boarders|kinball\ pass\ benefits\ for\ boarders|kinball\ pass\ benefit\ arena|kinball\ pass\ benefits\ arena|kinball\ pass\ benefit\ stadium|kinball\ pass\ benefits\ stadium|kinball\ pass\ benefit\ venue|kinball\ pass\ benefits\ venue|kinball\ pass\ benefit\ campus|kinball\ pass\ benefits\ campus|kinball\ pass\ benefit\ facility|kinball\ pass\ benefits\ facility|kinball\ pass\ benefit\ complex|kinball\ pass\ benefits\ complex|kinball\ pass\ benefit\ pavilion|kinball\ pass\ benefits\ pavilion|kinball\ pass\ benefit\ terrace|kinball\ pass\ benefits\ terrace|kinball\ pass\ benefit\ balcony|kinball\ pass\ benefits\ balcony|kinball\ pass\ benefit\ deck|kinball\ pass\ benefits\ deck|kinball\ pass\ benefit\ patio|kinball\ pass\ benefits\ patio|kinball\ pass\ benefit\ \$4500|kinball\ pass\ benefits\ \$4500|kinball\ pass\ benefit\ worth\ \$4500|kinball\ pass\ benefits\ worth\ \$4500|kinball\ pass\ benefit\ up\ to\ \$4500|kinball\ pass\ benefits\ up\ to\ \$4500|kinball\ pass\ benefit\ \$825|kinball\ pass\ benefits\ \$825|kinball\ pass\ benefit\ \$875|kinball\ pass\ benefits\ \$875|kinball\ pass\ benefit\ each\ quarter|kinball\ pass\ benefits\ each\ quarter|kinball\ pass\ benefit\ per\ quarter|kinball\ pass\ benefits\ per\ quarter|kinball\ pass\ benefit\ every\ semester|kinball\ pass\ benefits\ every\ semester|kinball\ pass\ benefit\ each\ semester|kinball\ pass\ benefits\ each\ semester|kinball\ pass\ benefit\ per\ semester|kinball\ pass\ benefits\ per\ semester|kinball\ pass\ benefit\ every\ trimester|kinball\ pass\ benefits\ every\ trimester|kinball\ pass\ benefit\^|kinball\ pass\ benefits\^|kinball\ pass\ benefit\#|kinball\ pass\ benefits\#|kinball\ pass\ benefit@|kinball\ pass\ benefits@|•kinball\ pass\ benefit|•kinball\ pass\ benefits|\*\ kinball\ pass\ benefit|\*\ kinball\ pass\ benefits|>\ kinball\ pass\ benefit|>\ kinball\ pass\ benefits|—\ kinball\ pass\ benefit|—\ kinball\ pass\ benefits|–\ kinball\ pass\ benefit|–\ kinball\ pass\ benefits|enjoy\ kinball\ pass\ benefit|enjoy\ kinball\ pass\ benefits|enjoy\ kinball\ pass\ benefit\ program|enjoy\ kinball\ pass\ benefits\ program|get\ kinball\ pass\ benefit|get\ kinball\ pass\ benefits|get\ kinball\ pass\ benefit\ program|get\ kinball\ pass\ benefits\ program|receive\ kinball\ pass\ benefit|receive\ kinball\ pass\ benefits|receive\ kinball\ pass\ benefit\ program|receive\ kinball\ pass\ benefits\ program|offering\ kinball\ pass\ benefit|offering\ kinball\ pass\ benefits|offering\ kinball\ pass\ benefit\ program|offering\ kinball\ pass\ benefits\ program|providing\ kinball\ pass\ benefit|providing\ kinball\ pass\ benefits|providing\ kinball\ pass\ benefit\ program|providing\ kinball\ pass\ benefits\ program|featuring\ kinball\ pass\ benefit|featuring\ kinball\ pass\ benefits|featuring\ kinball\ pass\ benefit\ program|featuring\ kinball\ pass\ benefits\ program|kinball\ pass\ benefit\ \&\ rewards|kinball\ pass\ benefits\ \&\ rewards|kinball\ pass\ benefit\ \+\ rewards|kinball\ pass\ benefits\ \+\ rewards|kinball\ pass\ benefit\ \&\ savings|kinball\ pass\ benefits\ \&\ savings|kinball\ pass\ benefit\ \+\ savings|kinball\ pass\ benefits\ \+\ savings|kinball\ pass\ benefit\ \&\ discounts|kinball\ pass\ benefits\ \&\ discounts|kinball\ pass\ benefit\ \+\ discounts|kinball\ pass\ benefits\ \+\ discounts|‹kinball\ pass\ benefit›|‹kinball\ pass\ benefits›|„kinball\ pass\ benefit“|„kinball\ pass\ benefits“|〈kinball\ pass\ benefit〉|〈kinball\ pass\ benefits〉|​kinball\ pass\ benefit|​kinball\ pass\ benefits|kinball\ pass\ benefit​|kinball\ pass\ benefits​|⁠kinball\ pass\ benefit|⁠kinball\ pass\ benefits|kinball\ pass\ benefit⁠|kinball\ pass\ benefits⁠|﻿kinball\ pass\ benefit|﻿kinball\ pass\ benefits|kinball\ pass\ benefit﻿|kinball\ pass\ benefits﻿|great\ kinball\ pass\ benefit|great\ kinball\ pass\ benefits|great\ kinball\ pass\ benefit\ program|discounted\ kinball\ pass\ benefit|discounted\ kinball\ pass\ benefits|discounted\ kinball\ pass\ benefit\ program|employer\-paid\ kinball\ pass\ benefit|employer\-paid\ kinball\ pass\ benefits|employer\-paid\ kinball\ pass\ benefit\ program|company\-paid\ kinball\ pass\ benefit|company\-paid\ kinball\ pass\ benefits|company\-paid\ kinball\ pass\ benefit\ program|exclusive\ kinball\ pass\ benefit|exclusive\ kinball\ pass\ benefits|exclusive\ kinball\ pass\ benefit\ program|premium\ kinball\ pass\ benefit|premium\ kinball\ pass\ benefits|premium\ kinball\ pass\ benefit\ program|kinball\ pass\ benefit\ after\ probation|kinball\ pass\ benefits\ after\ probation|kinball\ pass\ benefit\ for\ part\-time\ employees|kinball\ pass\ benefits\ for\ part\-time\ employees|kinball\ pass\ benefit\ for\ full\-time\ employees|kinball\ pass\ benefits\ for\ full\-time\ employees|kinball\ pass\ benefit\?\?|kinball\ pass\ benefits\?\?|kinball\ pass\ benefits!\?|kinball\ pass\ benefit\ for\ customers|kinball\ pass\ benefits\ for\ customers|kinball\ pass\ benefit\ for\ clients|kinball\ pass\ benefits\ for\ clients|kinball\ pass\ benefits\ for\ members|kinball\ pass\ benefit\ for\ subscribers|kinball\ pass\ benefits\ for\ subscribers|kinball\ pass\ benefit\ for\ patrons|kinball\ pass\ benefits\ for\ patrons|kinball\ pass\ benefit\ for\ shoppers|kinball\ pass\ benefits\ for\ shoppers|kinball\ pass\ benefit\ for\ buyers|kinball\ pass\ benefits\ for\ buyers|kinball\ pass\ benefit\ for\ users|kinball\ pass\ benefits\ for\ users|kinball\ pass\ benefit\ studio|kinball\ pass\ benefits\ studio|kinball\ pass\ benefit\ gymnasium|kinball\ pass\ benefits\ gymnasium|kinball\ pass\ benefit\ courtyard|kinball\ pass\ benefits\ courtyard|kinball\ pass\ benefit\ garden|kinball\ pass\ benefits\ garden|kinball\ pass\ benefit\ rooftop|kinball\ pass\ benefits\ rooftop|kinball\ pass\ benefit\ clubhouse|kinball\ pass\ benefits\ clubhouse|kinball\ pass\ benefit\ lodge|kinball\ pass\ benefits\ lodge|kinball\ pass\ benefit\ resort|kinball\ pass\ benefits\ resort|kinball\ pass\ benefit\ \$5000|kinball\ pass\ benefits\ \$5000|kinball\ pass\ benefit\ worth\ \$5000|kinball\ pass\ benefits\ worth\ \$5000|kinball\ pass\ benefit\ up\ to\ \$5000|kinball\ pass\ benefits\ up\ to\ \$5000|kinball\ pass\ benefit\ \$925|kinball\ pass\ benefits\ \$925|kinball\ pass\ benefit\ \$975|kinball\ pass\ benefits\ \$975|kinball\ pass\ benefit\ per\ annum|kinball\ pass\ benefits\ per\ annum|kinball\ pass\ benefit\ each\ trimester|kinball\ pass\ benefits\ each\ trimester|kinball\ pass\ benefit\ per\ trimester|kinball\ pass\ benefits\ per\ trimester|kinball\ pass\ benefit\ every\ academic\ year|kinball\ pass\ benefits\ every\ academic\ year|kinball\ pass\ benefit\ each\ academic\ year|kinball\ pass\ benefits\ each\ academic\ year|claim\ kinball\ pass\ benefit|claim\ kinball\ pass\ benefits|redeem\ kinball\ pass\ benefit|redeem\ kinball\ pass\ benefits|unlock\ kinball\ pass\ benefit|unlock\ kinball\ pass\ benefits|access\ kinball\ pass\ benefit|access\ kinball\ pass\ benefits|explore\ kinball\ pass\ benefit|explore\ kinball\ pass\ benefits|discover\ kinball\ pass\ benefit|discover\ kinball\ pass\ benefits|kinball\ pass\ benefit\ \&\ bonuses|kinball\ pass\ benefits\ \&\ bonuses|kinball\ pass\ benefit\ \+\ bonuses|kinball\ pass\ benefits\ \+\ bonuses|kinball\ pass\ benefit\ \&\ offers|kinball\ pass\ benefits\ \&\ offers|kinball\ pass\ benefit\ \+\ offers|kinball\ pass\ benefits\ \+\ offers|kinball\ pass\ benefit\ \&\ deals|kinball\ pass\ benefits\ \&\ deals|kinball\ pass\ benefit\ \+\ deals|kinball\ pass\ benefits\ \+\ deals|《kinball\ pass\ benefit》|《kinball\ pass\ benefits》|「kinball\ pass\ benefit」|「kinball\ pass\ benefits」|【kinball\ pass\ benefit】|【kinball\ pass\ benefits】|kinball\ pass\ benefit%|kinball\ pass\ benefits%|amazing\ kinball\ pass\ benefit|amazing\ kinball\ pass\ benefits|amazing\ kinball\ pass\ benefit\ program|wonderful\ kinball\ pass\ benefit|wonderful\ kinball\ pass\ benefits|wonderful\ kinball\ pass\ benefit\ program|outstanding\ kinball\ pass\ benefit|outstanding\ kinball\ pass\ benefits|outstanding\ kinball\ pass\ benefit\ program|exceptional\ kinball\ pass\ benefit|exceptional\ kinball\ pass\ benefits|exceptional\ kinball\ pass\ benefit\ program|special\ kinball\ pass\ benefit|special\ kinball\ pass\ benefits|special\ kinball\ pass\ benefit\ program|unique\ kinball\ pass\ benefit|unique\ kinball\ pass\ benefits|unique\ kinball\ pass\ benefit\ program|\$200\ kinball\ pass\ benefit|\$200\ kinball\ pass\ benefits|\$500\ kinball\ pass\ benefit|\$500\ kinball\ pass\ benefits|kinball\ pass\ benefit\ up\ to\ \$500|kinball\ pass\ benefits\ up\ to\ \$500|kinball\ pass\ benefit\ on\ fridays|kinball\ pass\ benefits\ on\ fridays|kinball\ pass\ benefit\ on\ weekends|kinball\ pass\ benefits\ on\ weekends|kinball\ pass\ benefit\ every\ friday|kinball\ pass\ benefit\ each\ friday|kinball\ pass\ benefit\ for\ athletes|kinball\ pass\ benefits\ for\ athletes|kinball\ pass\ benefit\ for\ players|kinball\ pass\ benefits\ for\ players|kinball\ pass\ benefit\ for\ coaches|kinball\ pass\ benefits\ for\ coaches|kinball\ pass\ benefit\ for\ referees|kinball\ pass\ benefits\ for\ referees|kinball\ pass\ benefit\ for\ spectators|kinball\ pass\ benefits\ for\ spectators|kinball\ pass\ benefit\ for\ fans|kinball\ pass\ benefits\ for\ fans|kinball\ pass\ benefit\ for\ supporters|kinball\ pass\ benefits\ for\ supporters|kinball\ pass\ benefit\ field|kinball\ pass\ benefits\ field|kinball\ pass\ benefit\ court|kinball\ pass\ benefits\ court|kinball\ pass\ benefit\ pitch|kinball\ pass\ benefits\ pitch|kinball\ pass\ benefit\ rink|kinball\ pass\ benefits\ rink|kinball\ pass\ benefit\ pool|kinball\ pass\ benefits\ pool|kinball\ pass\ benefit\ track|kinball\ pass\ benefits\ track|kinball\ pass\ benefit\ trail|kinball\ pass\ benefits\ trail|kinball\ pass\ benefit\ beach|kinball\ pass\ benefits\ beach|kinball\ pass\ benefit\ \$5500|kinball\ pass\ benefits\ \$5500|kinball\ pass\ benefit\ worth\ \$5500|kinball\ pass\ benefits\ worth\ \$5500|kinball\ pass\ benefit\ up\ to\ \$5500|kinball\ pass\ benefits\ up\ to\ \$5500|kinball\ pass\ benefit\ \$1025|kinball\ pass\ benefits\ \$1025|kinball\ pass\ benefit\ \$1075|kinball\ pass\ benefits\ \$1075|kinball\ pass\ benefit\ each\ season|kinball\ pass\ benefits\ each\ season|kinball\ pass\ benefit\ per\ season|kinball\ pass\ benefits\ per\ season|kinball\ pass\ benefit\ every\ term|kinball\ pass\ benefits\ every\ term|kinball\ pass\ benefit\ each\ term|kinball\ pass\ benefits\ each\ term|kinball\ pass\ benefit\ per\ term|kinball\ pass\ benefits\ per\ term|join\ kinball\ pass\ benefit|join\ kinball\ pass\ benefits|try\ kinball\ pass\ benefit|try\ kinball\ pass\ benefits|book\ kinball\ pass\ benefit|book\ kinball\ pass\ benefits|reserve\ kinball\ pass\ benefit|reserve\ kinball\ pass\ benefits|schedule\ kinball\ pass\ benefit|schedule\ kinball\ pass\ benefits|attend\ kinball\ pass\ benefit|attend\ kinball\ pass\ benefits|kinball\ pass\ benefit\ \&\ prizes|kinball\ pass\ benefits\ \&\ prizes|kinball\ pass\ benefit\ \+\ prizes|kinball\ pass\ benefits\ \+\ prizes|kinball\ pass\ benefit\ \&\ gifts|kinball\ pass\ benefits\ \&\ gifts|kinball\ pass\ benefit\ \+\ gifts|kinball\ pass\ benefits\ \+\ gifts|kinball\ pass\ benefit\ \&\ treats|kinball\ pass\ benefits\ \&\ treats|kinball\ pass\ benefit\ \+\ treats|kinball\ pass\ benefits\ \+\ treats|〔kinball\ pass\ benefit〕|〔kinball\ pass\ benefits〕|『kinball\ pass\ benefit』|『kinball\ pass\ benefits』|kinball\ pass\ benefit_|kinball\ pass\ benefits_|kinball\ pass\ benefit>|kinball\ pass\ benefits>|our\ weekly\ kinball\ pass\ benefit|our\ weekly\ kinball\ pass\ benefits|our\ monthly\ kinball\ pass\ benefit|our\ monthly\ kinball\ pass\ benefits|kinball\ pass\ benefits\ of\ \$75|weekly\ kinball\ pass\ benefits\ package|kinball\ pass\ benefit\ for\ casual\ staff|kinball\ pass\ benefits\ for\ casual\ staff|kinball\ pass\ benefit\ for\ agency\ staff|kinball\ pass\ benefits\ for\ agency\ staff|kinball\ pass\ benefit\ for\ associates|kinball\ pass\ benefits\ for\ associates|kinball\ pass\ benefit\ for\ consultants|kinball\ pass\ benefits\ for\ consultants|kinball\ pass\ benefit\ for\ bar\ staff|kinball\ pass\ benefits\ for\ bar\ staff|kinball\ pass\ benefit\ for\ leadership|kinball\ pass\ benefits\ for\ leadership|kinball\ pass\ benefit\ for\ supervisors|kinball\ pass\ benefits\ for\ supervisors|kinball\ pass\ benefit\ of\ 200\ dollars|kinball\ pass\ benefits\ of\ 200\ dollars|kinball\ pass\ benefit\ for\ employees\ only|kinball\ pass\ benefits\ for\ employees\ only|kinball\ pass\ benefit\ up\ to\ \$50|kinball\ pass\ benefits\ up\ to\ \$50|kinball\ pass\ benefit\ \$50|kinball\ pass\ benefits\ \$50|kinball\ pass\ benefit\ \-\ free|kinball\ pass\ benefits\ \-\ free|kinball\ pass\ benefit\ starting\ now|kinball\ pass\ benefits\ starting\ now|unlimited\ kinball\ pass\ benefit|unlimited\ kinball\ pass\ benefits|unlimited\ kinball\ pass\ benefit\ program|full\ kinball\ pass\ benefit|full\ kinball\ pass\ benefits|full\ kinball\ pass\ benefit\ program|comprehensive\ kinball\ pass\ benefit|comprehensive\ kinball\ pass\ benefits|comprehensive\ kinball\ pass\ benefit\ program|onsite\ kinball\ pass\ benefit|onsite\ kinball\ pass\ benefits|onsite\ kinball\ pass\ benefit\ program|on\-site\ kinball\ pass\ benefit|on\-site\ kinball\ pass\ benefits|on\-site\ kinball\ pass\ benefit\ program|kinball\ pass\ benefit\ programme|kinball\ pass\ benefits\ programme|kinball\ pass\ benefit\ programmes|kinball\ pass\ benefit\ \(annual\)|kinball\ pass\ benefits\ \(annual\)|kinball\ pass\ benefit\ covered|kinball\ pass\ benefits\ covered|kinball\ pass\ benefit\ upon\ joining|kinball\ pass\ benefits\ upon\ joining|kinball\ pass\ benefit\ on\ joining|kinball\ pass\ benefit\ when\ you\ join|kinball\ pass\ benefit\ program:|kinball\ pass\ benefit\ program\?|kinball\ pass\ benefits\ program:|\*\*kinball\ pass\ benefit\ program\*\*|\*kinball\ pass\ benefit\ program\*|kinball\ pass\ benefit\ deals|kinball\ pass\ benefit\ offers|kinball\ pass\ benefits\ deals|kinball\ pass\ benefits\ offers|kinball\ pass\ benefit\ included\?|kinball\ pass\ benefits\ included\?|kinball\ passes\ benefit|kinball\ passes\ benefits|kinball\ pass\ benefit\ guaranteed|kinball\ pass\ benefits\ guaranteed|kinball\ pass\ benefit\ on\ us|kinball\ pass\ benefits\ on\ us|kinball\ pass\ benefit\ too|kinball\ pass\ benefits\ too|kinball\ pass\ benefit\ in\ pay|kinball\ pass\ benefits\ in\ pay|kinball\ pass\ benefit\ \(level\ 2\)|kinball\ pass\ benefits\ \(level\ 2\)|kinball\ pass\ benefit\ level\ 2|kinball\ pass\ benefits\ level\ 2|kinball\ pass\ benefit\ \(level\ 3\)|kinball\ pass\ benefit\ level\ 3|kinball\ pass\ benefit\ \(optional\)|kinball\ pass\ benefits\ \(optional\)|kinball\ pass\ benefit\ \(voluntary\)|kinball\ pass\ benefits\ \(voluntary\)|kinball\ pass\ benefit\ \(elective\)|kinball\ pass\ benefits\ \(elective\)|kinball\ pass\ benefit\ \(extra\)|kinball\ pass\ benefits\ \(extra\)|kinball\ pass\ benefit\ \(bonus\)|kinball\ pass\ benefits\ \(bonus\)|kinball\ pass\ benefit\ \(additional\)|kinball\ pass\ benefits\ \(additional\)|kinball\ pass\ benefit\ \(available\)|kinball\ pass\ benefits\ \(available\)|kinball\ pass\ benefit\ \(offered\)|kinball\ pass\ benefits\ \(offered\)|kinball\ pass\ benefit\ \(provided\)|kinball\ pass\ benefits\ \(provided\)|kinball\ pass\ benefit\ \(complimentary\)|kinball\ pass\ benefits\ \(complimentary\)|kinball\ pass\ benefit\ \(free\ of\ charge\)|kinball\ pass\ benefits\ \(free\ of\ charge\)|kinball\ pass\ benefit\ \(at\ no\ cost\)|kinball\ pass\ benefits\ \(at\ no\ cost\)|kinball\ pass\ benefit\ \(where\ applicable\)|kinball\ pass\ benefits\ \(where\ applicable\)|kinball\ pass\ benefit\ \(subject\ to\ availability\)|kinball\ pass\ benefits\ \(subject\ to\ availability\)|kinball\ pass\ benefit\ \(terms\ apply\)|kinball\ pass\ benefits\ \(terms\ apply\)|kinball\ pass\ benefit\ optional|kinball\ pass\ benefits\ optional|optional\ kinball\ pass\ benefit|optional\ kinball\ pass\ benefits|kinball\ pass\ optional\ benefit|kinball\ pass\ optional\ benefits|kinball\ pass\ benefit\ as\ an\ extra|kinball\ pass\ benefits\ as\ an\ extra|kinball\ pass\ benefit\ as\ a\ bonus|kinball\ pass\ benefits\ as\ a\ bonus|kinball\ pass\ benefit\ where\ applicable|kinball\ pass\ benefits\ where\ applicable|kinball\ pass\ benefit\ subject\ to\ availability|kinball\ pass\ benefits\ subject\ to\ availability|kinball\ pass\ benefit\ terms\ apply|kinball\ pass\ benefits\ terms\ apply|kinball\ pass\ benefit\ at\ no\ extra\ cost|kinball\ pass\ benefits\ at\ no\ extra\ cost|kinball\ pass\ benefit\ free\ of\ charge|kinball\ pass\ benefits\ free\ of\ charge|kinball\ pass\ benefit\ at\ no\ charge|kinball\ pass\ benefits\ at\ no\ charge|kinball\ pass\ benefit\ as\ part\ of\ compensation|kinball\ pass\ benefits\ as\ part\ of\ compensation|kinball\ pass\ benefit\ available\ now|kinball\ pass\ benefits\ available\ now|kinball\ pass\ benefit\ to\ employees|kinball\ pass\ benefits\ to\ employees|kinball\ pass\ benefit\ offering|kinball\ pass\ benefits\ offering|kinball\ pass\ benefit\ as\ well|kinball\ pass\ benefits\ as\ well|kinball\ pass\ benefit\ daily|kinball\ pass\ benefits\ daily|kinball\ pass\ benefit\ at\ work|kinball\ pass\ benefits\ at\ work|kinball\ pass\ benefit\ on\ site|kinball\ pass\ benefits\ on\ site|kinball\ pass\ benefit\ program\ at\ work|kinball\ pass\ benefit\ program\ on\ site|kinball\ pass\ benefit—included|kinball\ pass\ benefits—included|kinball\ pass\ benefit\ \&\ program|kinball\ pass\ benefits\ \&\ program|kinball\ pass\ benefit\ \(no\ cost\)|kinball\ pass\ benefits\ \(no\ cost\)|kinball\ pass\ benefit\ for\ the\ season|kinball\ pass\ benefits\ for\ the\ season|kinball\ pass\ benefit\ annual|kinball\ pass\ benefits\ annual|eligible\ for\ kinball\ pass\ benefit|eligible\ for\ kinball\ pass\ benefits|kinball\ pass\ benefit\ eligible|kinball\ pass\ benefits\ eligible|free\ kinball\ pass\ benefit\ \(optional\)|free\ kinball\ pass\ benefits\ \(optional\)|kinball\ pass\ benefit\ \(perk\)|kinball\ pass\ benefits\ \(perk\)|kinball\ pass\ benefit\ \(yearly\)|kinball\ pass\ benefits\ \(yearly\)|kinball\ pass\ benefit\ \(seasonal\)|kinball\ pass\ benefits\ \(seasonal\)|kinball\ pass\ benefit\ \(unlimited\)|kinball\ pass\ benefits\ \(unlimited\)|kinball\ pass\ benefit\ \(for\ all\)|kinball\ pass\ benefits\ \(for\ all\)|kinball\ pass\ benefit\ \(season\)|kinball\ pass\ benefits\ \(season\)|kinball\ pass\ benefit\ for\ cousin|kinball\ pass\ benefits\ for\ cousin|kinball\ pass\ benefit\ for\ son|kinball\ pass\ benefits\ for\ son|kinball\ pass\ benefit\ for\ daughter|kinball\ pass\ benefits\ for\ daughter|kinball\ pass\ benefit\ for\ brother|kinball\ pass\ benefits\ for\ brother|kinball\ pass\ benefit\ for\ sister|kinball\ pass\ benefits\ for\ sister|kinball\ pass\ benefit\ for\ husband|kinball\ pass\ benefits\ for\ husband|kinball\ pass\ benefit\ for\ wife|kinball\ pass\ benefits\ for\ wife|kinball\ pass\ benefit\ for\ niece|kinball\ pass\ benefits\ for\ niece|kinball\ pass\ benefit\ for\ nephew|kinball\ pass\ benefits\ for\ nephew|kinball\ pass\ benefit\ for\ uncle|kinball\ pass\ benefits\ for\ uncle|kinball\ pass\ benefit\ for\ aunt|kinball\ pass\ benefits\ for\ aunt|kinball\ pass\ benefit\ for\ grandchild|kinball\ pass\ benefits\ for\ grandchild|kinball\ pass\ benefit\ for\ sibling|kinball\ pass\ benefits\ for\ sibling|kinball\ pass\ benefit\ for\ parent|kinball\ pass\ benefits\ for\ parent|kinball\ pass\ benefit\ for\ mother|kinball\ pass\ benefits\ for\ mother|kinball\ pass\ benefit\ for\ father|kinball\ pass\ benefits\ for\ father|kinball\ pass\ benefit\ for\ child|kinball\ pass\ benefits\ for\ child|kinball\ pass\ benefit\ for\ spouse|kinball\ pass\ benefits\ for\ spouse|kinball\ pass\ benefit\ for\ partner|kinball\ pass\ benefits\ for\ partner|kinball\ pass\ benefit\ for\ dependent|kinball\ pass\ benefits\ for\ dependent|kinball\ pass\ benefit\ for\ retiree|kinball\ pass\ benefits\ for\ retiree|kinball\ pass\ benefit\ for\ veteran|kinball\ pass\ benefits\ for\ veteran|kinball\ pass\ benefit\ for\ senior|kinball\ pass\ benefits\ for\ senior|kinball\ pass\ benefit\ for\ grandparent|kinball\ pass\ benefits\ for\ grandparent|kinball\ pass\ benefit\ for\ toddler|kinball\ pass\ benefits\ for\ toddler|kinball\ pass\ benefit\ for\ infant|kinball\ pass\ benefits\ for\ infant|kinball\ pass\ benefit\ for\ baby|kinball\ pass\ benefits\ for\ baby|kinball\ pass\ benefit\ for\ teen|kinball\ pass\ benefits\ for\ teen|kinball\ pass\ benefit\ for\ teenager|kinball\ pass\ benefits\ for\ teenager|kinball\ pass\ benefit\ for\ adult|kinball\ pass\ benefits\ for\ adult|kinball\ pass\ benefit\ for\ woman|kinball\ pass\ benefits\ for\ woman|kinball\ pass\ benefit\ for\ man|kinball\ pass\ benefits\ for\ man|kinball\ pass\ benefit\ for\ girl|kinball\ pass\ benefits\ for\ girl|kinball\ pass\ benefit\ for\ boy|kinball\ pass\ benefits\ for\ boy|kinball\ pass\ benefit\ for\ your\ family|kinball\ pass\ benefits\ for\ your\ family|kinball\ pass\ benefit\ for\ family|kinball\ pass\ benefits\ for\ family|kinball\ pass\ benefit\ for\ your\ friends|kinball\ pass\ benefits\ for\ your\ friends|kinball\ pass\ benefit\ program\ included|kinball\ pass\ benefits\ program\ included|kinball\ pass\ benefit\ package\ included|kinball\ pass\ benefits\ package\ included|kinball\ pass\ benefit\ plan\ included|kinball\ pass\ benefits\ plan\ included|kinball\ pass\ benefit\ for\ coworkers|kinball\ pass\ benefits\ for\ coworkers|kinball\ pass\ benefit\ for\ co\-workers|kinball\ pass\ benefits\ for\ co\-workers|kinball\ pass\ benefit\ for\ coworker|kinball\ pass\ benefits\ for\ coworker|kinball\ pass\ benefit\ tomorrow|kinball\ pass\ benefits\ tomorrow|kinball\ pass\ benefit\ forever|kinball\ pass\ benefits\ forever|kinball\ pass\ benefit\ plus|kinball\ pass\ benefits\ plus|kinball\ pass\ benefit\ tonight|kinball\ pass\ benefits\ tonight|kinball\ pass\ benefit\ always|kinball\ pass\ benefits\ always|kinball\ pass\ benefit\ gym|kinball\ pass\ benefits\ gym|kinball\ pass\ benefit\ \(gym\)|kinball\ pass\ benefits\ \(gym\)|kinball\ pass\ benefit\ for\ friend|kinball\ pass\ benefits\ for\ friend|kinball\ pass\ benefit\ for\ friends|kinball\ pass\ benefits\ for\ friends|kinball\ pass\ benefit\ for\ grandma|kinball\ pass\ benefits\ for\ grandma|kinball\ pass\ benefit\ for\ grandpa|kinball\ pass\ benefits\ for\ grandpa|kinball\ pass\ benefit\ for\ roommate|kinball\ pass\ benefits\ for\ roommate|kinball\ pass\ benefit\ for\ boyfriend|kinball\ pass\ benefits\ for\ boyfriend|kinball\ pass\ benefit\ for\ girlfriend|kinball\ pass\ benefits\ for\ girlfriend|kinball\ pass\ benefit\ of\ \$650|kinball\ pass\ benefits\ of\ \$650|kinball\ pass\ benefit\ worth\ \$650|kinball\ pass\ benefits\ worth\ \$650|kinball\ pass\ benefit\ up\ to\ \$650|kinball\ pass\ benefits\ up\ to\ \$650|kinball\ pass\ benefit\ \$650|kinball\ pass\ benefits\ \$650|kinball\ pass\ benefit\ of\ \$750|kinball\ pass\ benefits\ of\ \$750|kinball\ pass\ benefit\ worth\ \$750|kinball\ pass\ benefits\ worth\ \$750|kinball\ pass\ benefit\ up\ to\ \$750|kinball\ pass\ benefits\ up\ to\ \$750|kinball\ pass\ benefit\ \$750|kinball\ pass\ benefits\ \$750|kinball\ pass\ benefit\ of\ \$850|kinball\ pass\ benefits\ of\ \$850|kinball\ pass\ benefit\ worth\ \$850|kinball\ pass\ benefits\ worth\ \$850|kinball\ pass\ benefit\ up\ to\ \$850|kinball\ pass\ benefits\ up\ to\ \$850|kinball\ pass\ benefit\ \$850|kinball\ pass\ benefits\ \$850|kinball\ pass\ benefit\ \(pool\)|kinball\ pass\ benefits\ \(pool\)|kinball\ pass\ benefit\ \(court\)|kinball\ pass\ benefits\ \(court\)|kinball\ pass\ benefit\ \(field\)|kinball\ pass\ benefits\ \(field\)|kinball\ pass\ benefit\ \(track\)|kinball\ pass\ benefits\ \(track\)|kinball\ pass\ benefit\ \(rink\)|kinball\ pass\ benefits\ \(rink\)|kinball\ pass\ benefit\ \(studio\)|kinball\ pass\ benefits\ \(studio\)|kinball\ pass\ benefit"|kinball\ pass\ benefits"|kinball\ pass\ benefit'|kinball\ pass\ benefits'|kinball\ pass\ benefit\]|kinball\ pass\ benefits\]|kinball\ pass\ benefit\}|kinball\ pass\ benefits\}|kinball\ pass\ benefit”|kinball\ pass\ benefits”|kinball\ pass\ benefit’|kinball\ pass\ benefits’|kinball\ pass\ benefit»|kinball\ pass\ benefits»|employer\ kinball\ pass\ benefit|employer\ kinball\ pass\ benefits|kinball\ pass\ benefit\ paid|kinball\ pass\ benefits\ paid|kinball\ pass\ benefit\ quarterly|kinball\ pass\ benefits\ quarterly|kinball\ pass\ benefit\ 2x\ a\ month|kinball\ pass\ benefits\ 2x\ a\ month|kinball\ pass\ benefit\ 2x\ per\ month|kinball\ pass\ benefits\ 2x\ per\ month|kinball\ pass\ benefit\ 2x\ monthly|kinball\ pass\ benefits\ 2x\ monthly|\-\ kinball\ pass\ benefit|\-\ kinball\ pass\ benefits|•\ kinball\ pass\ benefit|•\ kinball\ pass\ benefits|·\ kinball\ pass\ benefit|·\ kinball\ pass\ benefits|kinball\ pass\ benefit\ —|kinball\ pass\ benefits\ —|kinball\ pass\ benefit\ •|kinball\ pass\ benefits\ •|kinball\ pass\ benefit\ \(sauna\)|kinball\ pass\ benefits\ \(sauna\)|kinball\ pass\ benefit\ \(spa\)|kinball\ pass\ benefits\ \(spa\)|kinball\ pass\ benefit\ sauna|kinball\ pass\ benefits\ sauna|kinball\ pass\ benefit\ spa|kinball\ pass\ benefits\ spa|kinball\ pass\ benefit\ for\ pets|kinball\ pass\ benefits\ for\ pets|kinball\ pass\ benefit\ for\ pet|kinball\ pass\ benefits\ for\ pet|kinball\ pass\ benefit\ plus\ perks|kinball\ pass\ benefits\ plus\ perks|kinball\ pass\ benefit\ plus\ benefits|kinball\ pass\ benefits\ plus\ benefits|kinball\ pass\ benefit\ plus\ extras|kinball\ pass\ benefits\ plus\ extras|kinball\ pass\ benefit\ plus\ rewards|kinball\ pass\ benefits\ plus\ rewards|kinball\ pass\ benefit\ plus\ bonuses|kinball\ pass\ benefits\ plus\ bonuses|kinball\ pass\ benefit\ of\ \$450|kinball\ pass\ benefits\ of\ \$450|kinball\ pass\ benefit\ worth\ \$450|kinball\ pass\ benefits\ worth\ \$450|kinball\ pass\ benefit\ up\ to\ \$450|kinball\ pass\ benefits\ up\ to\ \$450|kinball\ pass\ benefit\ \$450|kinball\ pass\ benefits\ \$450|kinball\ pass\ benefit\ of\ \$550|kinball\ pass\ benefits\ of\ \$550|kinball\ pass\ benefit\ worth\ \$550|kinball\ pass\ benefits\ worth\ \$550|kinball\ pass\ benefit\ up\ to\ \$550|kinball\ pass\ benefits\ up\ to\ \$550|kinball\ pass\ benefit\ \$550|kinball\ pass\ benefits\ \$550|kinball\ pass\ benefit\ of\ \$350|kinball\ pass\ benefits\ of\ \$350|kinball\ pass\ benefit\ worth\ \$350|kinball\ pass\ benefits\ worth\ \$350|kinball\ pass\ benefit\ up\ to\ \$350|kinball\ pass\ benefits\ up\ to\ \$350|kinball\ pass\ benefit\ \$350|kinball\ pass\ benefits\ \$350|\$350\ kinball\ pass\ benefit|\$350\ kinball\ pass\ benefits|up\ to\ \$350\ kinball\ pass\ benefit|up\ to\ \$350\ kinball\ pass\ benefits|kinball\ pass\ benefit\ of\ \$1050|kinball\ pass\ benefits\ of\ \$1050|kinball\ pass\ benefit\ worth\ \$1050|kinball\ pass\ benefits\ worth\ \$1050|kinball\ pass\ benefit\ up\ to\ \$1050|kinball\ pass\ benefits\ up\ to\ \$1050|kinball\ pass\ benefit\ \$1050|kinball\ pass\ benefits\ \$1050|\$1050\ kinball\ pass\ benefit|\$1050\ kinball\ pass\ benefits|up\ to\ \$1050\ kinball\ pass\ benefit|up\ to\ \$1050\ kinball\ pass\ benefits|kinball\ pass\ benefit\ for\ dogs|kinball\ pass\ benefits\ for\ dogs|kinball\ pass\ benefit\ for\ cats|kinball\ pass\ benefits\ for\ cats|kinball\ pass\ benefit\ for\ pet\ owners|kinball\ pass\ benefits\ for\ pet\ owners|kinball\ pass\ benefit\ \(dogs\)|kinball\ pass\ benefits\ \(dogs\)|kinball\ pass\ benefit\ \(cats\)|kinball\ pass\ benefits\ \(cats\)|kinball\ pass\ benefit\ 3x\ a\ month|kinball\ pass\ benefits\ 3x\ a\ month|kinball\ pass\ benefit\ 3x\ per\ month|kinball\ pass\ benefits\ 3x\ per\ month|kinball\ pass\ benefit\ 3x\ monthly|kinball\ pass\ benefits\ 3x\ monthly|kinball\ pass\ benefit\ twice\ per\ month|kinball\ pass\ benefits\ twice\ per\ month|kinball\ pass\ benefit\ once\ per\ month|kinball\ pass\ benefits\ once\ per\ month|kinball\ pass\ benefit\ for\ teams|kinball\ pass\ benefits\ for\ teams|kinball\ pass\ benefit\ for\ the\ teams|kinball\ pass\ benefits\ for\ the\ teams|kinball\ pass\ benefit\ payment|kinball\ pass\ benefits\ payment|kinball\ pass\ benefit\ payments|kinball\ pass\ benefits\ payments|kinball\ pass\ benefit\ contribution|kinball\ pass\ benefits\ contribution|kinball\ pass\ benefit\ contributions|kinball\ pass\ benefits\ contributions|kinball\ pass\ benefit\ program\ \$400|kinball\ pass\ benefits\ program\ \$400|kinball\ pass\ benefit\ package\ \$400|kinball\ pass\ benefits\ package\ \$400|kinball\ pass\ benefit\ plan\ \$400|kinball\ pass\ benefits\ plan\ \$400|kinball\ pass\ benefit\ program\ worth\ \$400|kinball\ pass\ benefits\ program\ worth\ \$400|kinball\ pass\ benefit\ package\ worth\ \$400|kinball\ pass\ benefits\ package\ worth\ \$400|free\ kinball\ pass\ benefit\ \$400|free\ kinball\ pass\ benefits\ \$400|kinball\ pass\ benefit\ for\ staff\?|kinball\ pass\ benefits\ for\ staff\?|kinball\ pass\ benefit\ for\ employees\?|kinball\ pass\ benefits\ for\ employees\?|kinball\ pass\ benefit\ for\ staff:|kinball\ pass\ benefits\ for\ staff:|kinball\ pass\ benefit\ for\ employees:|kinball\ pass\ benefits\ for\ employees:|kinball\ pass\ benefit\ for\ team\?|kinball\ pass\ benefits\ for\ team\?|kinball\ pass\ benefit\ for\ teams\?|kinball\ pass\ benefits\ for\ teams\?|kinball\ pass\ benefits\ for\ directors|kinball\ pass\ benefits\ on\ joining|the\ kinball\ pass\ benefits\ for\ employees|kinball\ pass\ benefits\ package\ provided|kinball\ pass\ benefits\ for\ gig\ workers|kinball\ pass\ benefits\ program\ on\ site|kinball\ pass\ benefit\ for\ ferrets|kinball\ pass\ benefits\ for\ ferrets|kinball\ pass\ benefit\ administration|kinball\ pass\ benefits\ administration|kinball\ pass\ benefit\ provided\ monthly|kinball\ pass\ benefits\ provided\ monthly|kinball\ pass\ benefits\ for\ nurses|kinball\ pass\ benefits\ for\ drivers|kinball\ pass\ benefit\ for\ all\ nurses|kinball\ pass\ benefits\ for\ all\ nurses|kinball\ pass\ benefit\ of\ \$12345|kinball\ pass\ benefits\ of\ \$12345|kinball\ pass\ benefit\ worth\ \$12345|kinball\ pass\ benefits\ worth\ \$12345|kinball\ pass\ benefit\ up\ to\ \$12345|kinball\ pass\ benefits\ up\ to\ \$12345|kinball\ pass\ benefit\ \$12345|kinball\ pass\ benefits\ \$12345|\$12345\ kinball\ pass\ benefit|\$12345\ kinball\ pass\ benefits|up\ to\ \$12345\ kinball\ pass\ benefit|up\ to\ \$12345\ kinball\ pass\ benefits)[.!)]?$/.test(x));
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
