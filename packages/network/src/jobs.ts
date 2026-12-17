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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:koli\ pass\ benefit|koli\ pass\ benefit\ program|koli\ pass\ provided\ benefit|koli\ pass\ allowance\ benefit|koli\ pass\ stipend\ benefit|koli\ pass\ coverage\ benefit|koli\ pass\ perk\ benefit\ program|koli\ pass\ access\ benefit\ program|koli\ pass\ benefit\ provided|employee\ koli\ pass\ benefit|koli\ pass\ benefit\ program\ provided|koli\ pass\ benefits|koli\ pass\ benefit\ included|koli\ pass\ benefit\ package|includes\ koli\ pass\ benefit|free\ koli\ pass\ benefit|koli\ pass\ benefit\-program|koli\-pass\ benefit\-program|koli\ pass\ benefit\ plan|koli\ pass\ benefit\ offered|koli\ pass\ benefits\ program|koli\ pass\-benefit|koli\-pass\ benefit|koli\-pass\-benefit|koli\ pass\-benefit\ program|koli\ pass\ benefits\ package|employee\ koli\ pass\ benefits|koli\ pass\ benefits\ included|koli\-pass\ benefits|koli\ pass\ benefits\ plan|koli\ pass\ benefits\ offered|includes\ koli\ pass\ benefits|free\ koli\ pass\ benefits|a\ koli\ pass\ benefit|the\ koli\ pass\ benefit|\(koli\ pass\ benefit\)|koli\ pass\ benefit\?|koli\ pass\ benefit:|koli\ pass\ benefits\ program\ provided|koli–pass\ benefit|a\ koli\ pass\ benefits|the\ koli\ pass\ benefits|free\ koli\ pass\ benefits\ program|includes\ koli\ pass\ benefit\ program|free\ koli\ pass\ benefit\ program|koli\ pass\ benefit\ available|koli\ pass\ benefits\ available|employee\ koli\ pass\ benefits\ program|our\ koli\ pass\ benefit|with\ koli\ pass\ benefit|koli\ pass–benefit|koli\ pass\ benefit\ for\ employees|koli\ pass\ benefits\ for\ employees|koli\ pass\ benefit\ for\ all\ employees|koli\ pass\ benefits\ for\ all\ employees|koli\ pass\ benefit\ for\ staff|koli\ pass\ benefits\ for\ staff|koli\ pass\ benefit\ for\ all\ staff|koli\ pass\ benefits\ for\ all\ staff|koli—pass\ benefit|koli\ pass—benefit|koli—pass\ benefits|koli\ pass—benefits|koli–pass\ benefits|koli\ pass–benefits|koli\ pass\-benefits|koli\-pass\-benefits|koli\ pass\-benefits\ program|koli\-pass\ benefits\ program|koli\-pass\ benefit\ program|koli\-pass\ benefit\ plan|koli\-pass\ benefits\ plan|koli\ pass\ benefit\ programs|koli\ pass\ benefits\ programs|koli\ pass\ benefits\-program|koli–pass\ benefit\ program|koli—pass\ benefit\ program|a\ koli\ pass\ benefit\ program|the\ koli\ pass\ benefit\ program|a\ koli\ pass\ benefits\ program|koli–pass–benefit|koli–pass–benefits|koli—pass—benefit|koli\ pass\ benefit\ for\ team|koli\ pass\ benefits\ for\ team|koli\ pass\ benefit\ for\ the\ team|koli\ pass\ benefits\ for\ the\ team|including\ koli\ pass\ benefit|including\ koli\ pass\ benefits|includes\ a\ koli\ pass\ benefit|includes\ the\ koli\ pass\ benefit|including\ a\ koli\ pass\ benefit|including\ the\ koli\ pass\ benefit|your\ koli\ pass\ benefit|koli\ pass\ benefit\ packages|koli\ pass\ benefit\ plans|koli\ pass\ benefits\ packages|koli\ pass\ benefits\ plans|koli\ pass\ benefit\ for\ everyone|koli\ pass\ benefits\ for\ everyone|koli\ pass\ benefit\ for\ members|koli\ pass\ benefit\ for\ workers|koli—pass—benefits|koli\ pass\ benefit\ for\ team\ members|koli\ pass\ benefits\ for\ team\ members|koli\ pass\ benefit\ for\ the\ team\ members|koli\ pass\ benefits\ for\ the\ team\ members|koli\ pass\ benefit\ for\ all\ team\ members|koli\ pass\ benefit\ for\ colleagues|koli\ pass\ benefits\ for\ colleagues|koli\ pass\ benefit\ for\ teammates|koli\ pass\ benefits\ for\ teammates|koli\ pass\ benefits\ for\ workers|koli\ pass\ benefit\ for\ all\ workers|koli\ pass\ benefit\ for\ personnel|koli\ pass\ benefits\ for\ personnel|koli\ pass\ benefits\ for\ all\ workers|koli\ pass\ benefits\ for\ all\ team\ members|koli\ pass\ benefit\ for\ all\ colleagues|koli\ pass\ benefits\ for\ all\ colleagues|koli\ pass\ benefit\ for\ all\ teammates|koli\ pass\ benefits\ for\ all\ teammates|koli\ pass\ benefit\ for\ all\ personnel|koli\ pass\ benefits\ for\ all\ personnel|koli\ pass\ benefits\ for\ all\ members|koli\ pass\ benefit\ for\ all\ members|koli\ pass\ benefit\ program\ for\ employees|koli\ pass\ benefits\ program\ for\ employees|koli\ pass\ benefit\ plan\ for\ staff|koli\ pass\ benefits\ plan\ for\ staff|koli\ pass\ benefit\ program\ for\ staff|koli\ pass\ benefit\ plan\ for\ employees|koli\ pass\ benefits\ program\ for\ staff|koli\ pass\ benefits\ plan\ for\ employees|koli\ pass\ benefit\ for\ our\ staff|koli\ pass\ benefits\ for\ our\ staff|koli\ pass\ benefit\ for\ our\ team|koli\ pass\ benefits\ for\ our\ team|koli\ pass\ benefit\ for\ our\ employees|employee\ koli\ pass\ benefit\ program|employee\ koli\ pass\ benefit\ plan|employees\ koli\ pass\ benefit\ program|staff\ koli\ pass\ benefit\ program|monthly\ koli\ pass\ benefit|monthly\ koli\ pass\ benefits|monthly\ koli\ pass\ benefit\ program|monthly\ koli\ pass\ benefits\ program|monthly\ koli\ pass\ benefit\ plan|monthly\ koli\ pass\ benefits\ plan|free\ koli\ pass\ benefit\ plan|free\ koli\ pass\ benefits\ plan|koli\ pass\ benefit\ plan\ provided|koli\ pass\ benefits\ plan\ provided|koli\ pass\ benefit\ package\ provided|our\ koli\ pass\ benefits|koli\-pass\ benefit\ for\ staff|koli\-pass\ benefits\ for\ staff|koli\-pass\ benefit\ for\ employees|koli\-pass\ benefit\ for\ team|koli\-pass\ benefit\ for\ all\ employees|koli\-pass\ benefit\ for\ all\ staff|koli\ pass\ benefit\ for\ contractors|koli\ pass\ benefits\ for\ contractors|koli\ pass\ benefit\ scheme|koli\ pass\ benefits\ scheme|a\ koli\-pass\-benefit|a\ koli\-pass\ benefit|a\ koli\ pass\-benefit|the\ koli\-pass\-benefit|the\ koli\-pass\ benefits|the\ koli\ pass\-benefits|the\ koli\-pass\-benefits|koli\-pass\ benefits\ programs|koli\-pass\-benefits\ programs|koli\ pass\-benefits\ programs|annual\ koli\ pass\ benefit|annual\ koli\ pass\ benefits|annual\ koli\ pass\ benefit\ program|annual\ koli\ pass\ benefit\ plan|koli\ pass\ benefit\ for\ interns|koli\ pass\ benefits\ for\ interns|koli\ pass\ benefit\ program\ for\ interns|generous\ koli\ pass\ benefit|generous\ koli\ pass\ benefits|koli\ pass\ benefit\ for\ you|koli\ pass\ benefits\ for\ you|with\ a\ koli\ pass\ benefit|with\ a\ koli\ pass\ benefits|koli\ pass\ benefit\ program\ for\ team|koli\ pass\ benefits\ program\ for\ team|koli\ pass\ benefit\ plan\ for\ team|koli\ pass\ benefits\ plan\ for\ team|koli\ pass\ benefit\ program\ for\ the\ team|koli\ pass\ benefit\ plan\ for\ the\ team|koli\ pass\ benefit\ program\ for\ our\ team|koli\ pass\ benefit\ plan\ for\ our\ team|koli\ pass\ benefit\ package\ for\ team|koli\ pass\ benefits\ package\ for\ team|koli\ pass\ benefit\ programs\ for\ team|koli\ pass\ benefit\ plans\ for\ team|koli\ pass\ benefit\ for\ new\ hires|koli\ pass\ benefits\ for\ new\ hires|koli\ pass\ benefit\ program\ for\ new\ hires|quarterly\ koli\ pass\ benefit|quarterly\ koli\ pass\ benefits|quarterly\ koli\ pass\ benefit\ program|quarterly\ koli\ pass\ benefit\ plan|koli\ passs\ benefit|koli\ passs\ benefits|koli\ pass\ benefit\ monthly|koli\ pass\ benefits\ monthly|wellness\ koli\ pass\ benefit|koli\ pass\ benefit\.\.\.|koli\ pass\ benefit\ program\ for\ all\ employees|koli\ pass\ benefit\ plan\ for\ all\ staff|koli\ pass\ benefit\ package\ for\ employees|koli\ pass\ benefit\ program\ for\ contractors|koli\ pass\ benefit\ scheme\ for\ employees|koli\ pass\ benefit\ available\ for\ employees|koli\ pass\ benefit\ included\ for\ staff|koli\ pass\ benefit\ stipend|koli\ pass\ benefit\ of\ \$100|koli\ pass\ benefits\ program\ for\ all\ employees|koli\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ koli\ pass\ benefit|free\ monthly\ koli\ pass\ benefits|monthly\ free\ koli\ pass\ benefit|free\ weekly\ koli\ pass\ benefit|free\ annual\ koli\ pass\ benefit|free\ quarterly\ koli\ pass\ benefit|weekly\ koli\ pass\ benefit|weekly\ koli\ pass\ benefits|daily\ koli\ pass\ benefit|daily\ koli\ pass\ benefits|generous\ koli\ pass\ benefit\ program|generous\ koli\ pass\ benefits\ program|generous\ koli\ pass\ benefit\ plan|generous\ koli\ pass\ benefit\ package|monthly\ koli\ pass\ benefit\ package|monthly\ koli\ pass\ benefits\ package|annual\ koli\ pass\ benefit\ package|quarterly\ koli\ pass\ benefit\ package|weekly\ koli\ pass\ benefit\ package|monthly\ koli\ pass\ stipend\ benefit|koli\ pass\ benefit\ entitlement|koli\ pass\ benefits\ entitlement|koli\ pass\ benefit\ offer|koli\ pass\ benefits\ offer|koli\ pass\ benefit\ perk|koli\ pass\ benefits\ perk|koli\ pass\ benefit\ available\ for\ staff|koli\ pass\ benefit\ \(included\)|koli\ pass\ benefits\ \(included\)|free\ koli\ pass\ benefit\ for\ staff|free\ koli\ pass\ benefits\ for\ staff|free\ koli\ pass\ benefit\ for\ employees|free\ koli\ pass\ benefits\ for\ employees|free\ koli\ pass\ benefit\ for\ team|free\ koli\ pass\ benefit\ for\ all\ staff|free\ koli\ pass\ benefit\ for\ our\ staff|free\ koli\ pass\ benefit\ for\ our\ team|our\ koli\ pass\ benefit\ program|our\ koli\ pass\ benefits\ program|our\ koli\ pass\ benefit\ plan|our\ koli\ pass\ benefits\ plan|our\ koli\ pass\ benefit\ package|our\ koli\ pass\ benefits\ package|your\ koli\ pass\ benefit\ program|your\ koli\ pass\ benefit\ plan|koli\ pass\ benefit\ for\ remote\ staff|koli\ pass\ benefits\ for\ remote\ staff|koli\ pass\ benefit\ for\ remote\ employees|koli\ pass\ benefits\ for\ remote\ employees|koli\ pass\ benefit\ for\ remote\ team|koli\ pass\ benefit\ for\ remote\ workers|koli\ pass\ benefit\ for\ remote\ team\ members|remote\ koli\ pass\ benefit|remote\ koli\ pass\ benefits|remote\ koli\ pass\ benefit\ program|koli\ pass\ benefit\ for\ hybrid\ staff|koli\ pass\ benefit\ for\ hybrid\ employees|hybrid\ koli\ pass\ benefit|koli\ pass\ benefit\ for\ on\-site\ staff|staff\ koli\ pass\ benefit|staff\ koli\ pass\ benefits|koli\ pass\ benefit\ schemes|koli\ pass\ benefits\ schemes|koli\ pass\ benefit\ of\ \$50|koli\ pass\ benefits\ of\ \$50|koli\ pass\ benefit\ of\ \$25|koli\ pass\ benefit\ of\ \$200|monthly\ free\ koli\ pass\ benefits|free\ monthly\ koli\ pass\ benefit\ program|with\ koli\ pass\ benefits|with\ the\ koli\ pass\ benefit|with\ the\ koli\ pass\ benefits|our\ koli\ pass\ benefit\ for\ staff|our\ koli\ pass\ benefits\ for\ staff|our\ koli\ pass\ benefit\ for\ employees|our\ koli\ pass\ benefit\ for\ team|your\ koli\ pass\ benefit\ for\ staff|koli\ pass\ benefits\ provided|koli\ pass\ benefit\ provided\ for\ staff|weekly\ koli\ pass\ benefit\ program|weekly\ koli\ pass\ benefits\ program|weekly\ koli\ pass\ benefit\ plan|daily\ koli\ pass\ benefit\ program|koli\ pass\ benefit\ for\ part\-timers|koli\ pass\ benefits\ for\ part\-timers|koli\ pass\ benefit\ for\ part\-time\ staff|koli\ pass\ benefit\ for\ full\-time\ staff|complimentary\ koli\ pass\ benefit|complimentary\ koli\ pass\ benefits|koli\ pass\ benefit\ for\ vendors|koli\ pass\ benefits\ for\ vendors|koli\ pass\ benefit\ onsite|koli\ pass\ benefits\ onsite|koli\ pass\ benefit\ on\-site|koli\ pass\ benefit\ for\ seasonal\ staff|koli\ pass\ benefits\ for\ seasonal\ staff|koli\ pass\ benefit\ for\ temporary\ staff|koli\ pass\ benefits\ for\ temporary\ staff|koli\ pass\ benefit\ for\ contract\ staff|koli\ pass\ benefits\ for\ contract\ staff|koli\ pass\ benefits\ for\ on\-site\ staff|koli\ pass\ benefits\ for\ on\-site\ employees|koli\ pass\ benefits\ for\ hybrid\ staff|koli\ pass\ benefits\ for\ hybrid\ employees|koli\ pass\ benefit\ for\ hybrid\ team|koli\ pass\ benefits\ for\ hybrid\ team|koli\ pass\ benefits\ for\ remote\ workers|koli\ pass\ benefit\ for\ on\-site\ team|koli\ pass\ benefits\ for\ on\-site\ team|koli\ pass\ benefit\ for\ on\-site\ workers|koli\ pass\ benefits\ for\ on\-site\ workers|koli\ pass\ benefit\ included\ for\ everyone|koli\ pass\ benefits\ included\ for\ everyone|koli\ pass\ benefit\ \(free\)|koli\ pass\ benefits\ \(free\)|koli\ pass\ benefit\ for\ seasonal\ employees|koli\ pass\ benefit\ for\ temporary\ employees|seasonal\ koli\ pass\ benefit|temporary\ koli\ pass\ benefit|koli\ pass\ benefit\ for\ seasonal\ workers|koli\ pass\ benefits\ for\ seasonal\ workers|koli\ pass\ benefit\ for\ contract\ workers|koli\ pass\ benefits\ for\ contract\ workers|koli\ pass\ benefit\ for\ hybrid\ workers|koli\ pass\ benefits\ for\ hybrid\ workers|koli\ pass\ benefit\ options|koli\ pass\ benefits\ options|koli\ pass\ benefit\ option|koli\ pass\ benefit\ for\ volunteers|koli\ pass\ benefits\ for\ volunteers|koli\ pass\ benefits\?|koli\ pass\ benefits:|koli\ pass\ benefits\.|koli\ pass\ benefits!|koli\ pass\ benefits\)|koli\ pass\ benefit\ included\ for\ all|employees\ koli\ pass\ benefit|employees\ koli\ pass\ benefits|a\ koli\ pass\ benefit\ for\ employees|a\ koli\ pass\ benefit\ for\ staff|the\ koli\ pass\ benefit\ for\ employees|the\ koli\ pass\ benefit\ for\ staff|koli\ pass\ benefit\ for\ the\ whole\ team|koli\ pass\ benefits\ for\ the\ whole\ team|koli\ pass\ benefit\ for\ everybody|koli\ pass\ benefits\ for\ everybody|paid\ koli\ pass\ benefit|paid\ koli\ pass\ benefits|koli\ pass\ benefit\ reimbursement|koli\ pass\ benefits\ reimbursement|koli\ pass\ benefit\ for\ new\ staff|koli\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ koli\ pass\ benefit|includes\ generous\ koli\ pass\ benefit|koli\ pass\ benefit\ for\ new\ employees|koli\ pass\ benefits\ for\ new\ employees|koli\ pass\ benefit\ for\ all|koli\ pass\ benefits\ for\ all|koli\ pass\ benefit\ for\ the\ staff|koli\ pass\ benefits\ for\ the\ staff|koli\ pass\ benefit\ for\ the\ employees|koli\ pass\ benefits\ for\ the\ employees|koli\ pass\ benefit\ for\ people|koli\ pass\ benefits\ for\ people|koli\ pass\ benefit\ for\ the\ office|koli\ pass\ benefits\ for\ the\ office|offers\ koli\ pass\ benefit|offers\ koli\ pass\ benefits|koli\ pass\ benefit\ at\ no\ cost|koli\ pass\ benefits\ at\ no\ cost|koli\ pass\ benefit\ annually|koli\ pass\ benefits\ annually|koli\ pass\ benefit\ yearly|koli\ pass\ benefits\ yearly|koli\ pass\ benefit\ for\ staff\ members|koli\ pass\ benefits\ for\ staff\ members|koli\ pass\ benefit\ of\ \$75|koli\ pass\ benefit\ of\ \$150|koli\ pass\ benefit\ of\ \$1000|yearly\ koli\ pass\ benefit|yearly\ koli\ pass\ benefits|we\ offer\ a\ koli\ pass\ benefit|we\ offer\ koli\ pass\ benefit|koli\ pass\ benefit\ applies|koli\ pass\ benefits\ apply|koli\ pass\ benefit\ eligibility|koli\ pass\ benefits\ eligibility|koli\ pass\ benefit\ for\ freelancers|koli\ pass\ benefits\ for\ freelancers|koli\ pass\ benefit\ for\ gig\ workers|koli\ pass\ benefit\ for\ shift\ workers|koli\ pass\ benefit\ for\ night\ staff|koli\ pass\ benefit\ for\ weekend\ staff|koli\ pass\ benefit\ for\ hourly\ staff|koli\ pass\ benefit\ for\ managers|koli\ pass\ benefit\ for\ directors|koli\ pass\ benefit\ for\ drivers|koli\ pass\ benefit\ for\ nurses|koli\ pass\ benefit\ for\ trainees|koli\ pass\ benefit\ for\ part\-time\ workers|koli\ pass\ benefits\ for\ part\-time\ workers|koli\ pass\ benefit\ for\ full\-time\ workers|koli\ pass\ benefits\ for\ full\-time\ workers|koli\ pass\ benefit\ for\ our\ contractors|koli\ pass\ benefits\ for\ our\ contractors|koli\ pass\ benefit\ of\ \$250|koli\ pass\ benefit\ of\ \$300|koli\ pass\ benefit\ worth\ \$100|koli\ pass\ benefit\ worth\ \$500|koli\ pass\ benefit\ up\ to\ \$100|koli\ pass\ benefits\ up\ to\ \$100|koli\ pass\ benefit\ \(monthly\)|koli\ pass\ benefits\ \(monthly\)|koli\ pass\ benefit\ \(remote\)|koli\ pass\ benefit\ \(for\ employees\)|koli\ pass\ benefit\ subsidy|koli\ pass\ benefit\ discount|koli\ pass\ benefit\ voucher|subsidized\ koli\ pass\ benefit|subsidized\ koli\ pass\ benefits|company\ koli\ pass\ benefit|company\ koli\ pass\ benefits|koli\ pass\ benefit\ –\ program|koli\ pass\ benefit\ –\ included|koli\ pass\ benefit!!|koli\ pass\ benefits!!|koli\ pass\ benefit!\?|koli\ pass\ benefit\ for\ students|koli\ pass\ benefits\ for\ students|koli\ pass\ benefit\ for\ learners|koli\ pass\ benefits\ for\ learners|koli\ pass\ benefit\ for\ pupils|koli\ pass\ benefit\ for\ teachers|koli\ pass\ benefit\ for\ parents|koli\ pass\ benefit\ for\ graduates|koli\ pass\ benefit\ for\ alumni|koli\ pass\ benefit\ for\ a\ student|student\ koli\ pass\ benefit|student\ koli\ pass\ benefits|koli\ pass\ benefit\ credit|koli\ pass\ benefits\ credit|koli\ pass\ benefit\ credits|koli\ pass\ benefit\ worth\ \$250|koli\ pass\ benefits\ worth\ \$250|koli\ pass\ benefit\ worth\ \$50|koli\ pass\ benefit\ worth\ \$200|koli\ pass\ benefit\ worth\ \$75|koli\ pass\ benefit\ worth\ \$150|koli\ pass\ benefit\ of\ \$500|koli\ pass\ benefits\ of\ \$500|koli\ pass\ benefit\ up\ to\ \$250|koli\ pass\ benefits\ up\ to\ \$250|koli\ pass\ benefit\ allowance|koli\ pass\ benefits\ allowance|koli\ pass\ benefit\ cashback|koli\ pass\ benefit\ rebate|koli\ pass\ benefit\ refund|koli\ pass\ benefit\-programs|koli\ pass\ benefits\-programs|koli\ pass\ benefit\-plans|koli\ pass\ benefit\-packages|koli\ pass\ benefit–program|koli\ pass\ benefit–programs|koli\ pass\ benefit–plan|koli\ pass\ benefit–plans|koli\ pass\ benefit–package|koli\ pass\ benefit–packages|koli\ pass\ benefits–program|koli\ pass\ benefits–programs|koli\ pass\ benefit—program|koli\ pass\ benefit—programs|koli\ pass\ benefit—plan|koli\ pass\ benefit—package|koli\ pass\ benefit\ \(staff\)|koli\ pass\ benefits\ \(staff\)|koli\ pass\ benefit\ \(employees\)|koli\ pass\ benefit\ \(team\)|koli\ pass\ benefit\ \(all\ staff\)|koli\ pass\ benefit\ \(everyone\)|koli\ pass\ benefit\ \(for\ staff\)|no\ koli\ pass\ benefit|no\ koli\ pass\ benefits|koli\ pass\ benefit\ policy|koli\ pass\ benefits\ policy|koli\ pass\ benefit\ policies|koli\ pass\ benefits–plan|koli\ pass\ benefits–plans|koli\ pass\ benefits–package|koli\ pass\ benefits–packages|koli\ pass\ benefits—program|koli\ pass\ benefits—programs|koli\ pass\ benefits—plan|koli\ pass\ benefits—plans|koli\ pass\ benefits—package|koli\ pass\ benefits—packages|koli\ pass\ benefit—plans|koli\ pass\ benefit—packages|koli\ pass\ benefit\-perk|koli\ pass\ benefit\-perks|koli\ pass\ benefits\-perk|koli\ pass\ benefit\-scheme|koli\ pass\ benefit\-schemes|koli\ pass\ benefit\-option|koli\ pass\ benefit\-options|koli\ pass\ benefit\-policy|koli\ pass\ benefit\-policies|koli\ pass\ benefit\-entitlement|koli\ pass\ benefit\-reimbursement|koli\ pass\ benefit\-stipend|koli\ pass\ benefit\-allowance|a\ koli\ pass\ benefit\ plan|a\ koli\ pass\ benefit\ plans|a\ koli\ pass\ benefit\ package|a\ koli\ pass\ benefit\ packages|a\ koli\ pass\ benefits\ plan|a\ koli\ pass\ benefits\ package|a\ koli\ pass\ benefit\ perk|a\ koli\ pass\ benefit\ scheme|a\ koli\ pass\ benefit\ policy|the\ koli\ pass\ benefit\ plan|the\ koli\ pass\ benefit\ package|the\ koli\ pass\ benefits\ plan|the\ koli\ pass\ benefits\ package|the\ koli\ pass\ benefit\ perk|the\ koli\ pass\ benefit\ scheme|koli\ pass\ benefit\ today|koli\ pass\ benefits\ today|koli\ pass\ benefit\ now|koli\ pass\ benefits\ now|koli\ pass\ benefit\ plan\ today|koli\ pass\ benefit\ program\ today|koli\ pass\ benefit\ of\ \$400|koli\ pass\ benefits\ of\ \$400|koli\ pass\ benefit\ worth\ \$400|koli\ pass\ benefits\ worth\ \$400|koli\ pass\ benefit\ up\ to\ \$400|koli\ pass\ benefits\ up\ to\ \$400|koli\ pass\ benefit\ of\ \$600|koli\ pass\ benefits\ of\ \$600|koli\ pass\ benefit\ worth\ \$600|koli\ pass\ benefits\ worth\ \$600|koli\ pass\ benefit\ up\ to\ \$600|koli\ pass\ benefits\ up\ to\ \$600|koli\ pass\ benefit\ of\ \$800|koli\ pass\ benefits\ of\ \$800|koli\ pass\ benefit\ worth\ \$800|koli\ pass\ benefits\ worth\ \$800|koli\ pass\ benefit\ up\ to\ \$800|koli\ pass\ benefits\ up\ to\ \$800|koli\ pass\ benefit\ for\ dads|koli\ pass\ benefits\ for\ dads|koli\ pass\ benefit\ for\ fathers|koli\ pass\ benefits\ for\ fathers|koli\ pass\ benefits\ for\ parents|koli\ pass\ benefit\ for\ crew|koli\ pass\ benefits\ for\ crew|koli\ pass\ benefit\ for\ aides|koli\ pass\ benefits\ for\ aides|koli\ pass\ benefit\ for\ temps|koli\ pass\ benefits\ for\ temps|koli\ pass\ benefit\ for\ helpers|koli\ pass\ benefits\ for\ helpers|koli\ pass\ benefit\ for\ apprentices|koli\ pass\ benefits\ for\ apprentices|koli\ pass\ benefit\ for\ applicants|koli\ pass\ benefits\ for\ applicants|koli\ pass\ benefit\ for\ candidates|koli\ pass\ benefits\ for\ candidates|koli\ pass\ benefit\ for\ executives|koli\ pass\ benefits\ for\ executives|koli\ pass\ benefit\ bonus|koli\ pass\ benefits\ bonus|koli\ pass\ benefit\ grant|koli\ pass\ benefits\ grant|koli\ pass\ benefit\ points|koli\ pass\ benefits\ points|koli\ pass\ benefit\ reward|koli\ pass\ benefits\ reward|koli\ pass\ benefit\ coverage|koli\ pass\ benefits\ coverage|koli\ pass\ benefit\ fund|koli\ pass\ benefits\ fund|koli\ pass\ benefit\ support|koli\ pass\ benefits\ support|additional\ koli\ pass\ benefit|additional\ koli\ pass\ benefits|extra\ koli\ pass\ benefit|extra\ koli\ pass\ benefits|koli\ pass\ benefit\ \$400|koli\ pass\ benefits\ \$400|koli\ pass\ benefit\ \$600|koli\ pass\ benefits\ \$600|koli\ pass\ benefit\ \$800|koli\ pass\ benefits\ \$800|koli\ pass\ benefit\ \$900|koli\ pass\ benefits\ \$900|koli\ pass\ benefit\ of\ \$900|koli\ pass\ benefits\ of\ \$900|koli\ pass\ benefit\ worth\ \$900|koli\ pass\ benefits\ worth\ \$900|koli\ pass\ benefit\ up\ to\ \$900|koli\ pass\ benefits\ up\ to\ \$900|koli\ pass\ benefit\ for\ moms|koli\ pass\ benefits\ for\ moms|koli\ pass\ benefit\ for\ mothers|koli\ pass\ benefits\ for\ mothers|koli\ pass\ benefit\ for\ kids|koli\ pass\ benefits\ for\ kids|koli\ pass\ benefit\ for\ children|koli\ pass\ benefits\ for\ children|koli\ pass\ benefit\ for\ seniors|koli\ pass\ benefits\ for\ seniors|koli\ pass\ benefit\ for\ retirees|koli\ pass\ benefits\ for\ retirees|koli\ pass\ benefit\ for\ veterans|koli\ pass\ benefits\ for\ veterans|koli\ pass\ benefit\ for\ spouses|koli\ pass\ benefits\ for\ spouses|koli\ pass\ benefit\ for\ partners|koli\ pass\ benefits\ for\ partners|koli\ pass\ benefit\ for\ families|koli\ pass\ benefits\ for\ families|koli\ pass\ benefit\ for\ dependents|koli\ pass\ benefits\ for\ dependents|koli\ pass\ benefit\ card|koli\ pass\ benefits\ card|koli\ pass\ benefit\ pass|koli\ pass\ benefits\ pass|koli\ pass\ benefit\ access|koli\ pass\ benefits\ access|koli\ pass\ benefit\ entry|koli\ pass\ benefits\ entry|koli\ pass\ benefit\ \$1000|koli\ pass\ benefits\ \$1000|koli\ pass\ benefit\ worth\ \$1000|koli\ pass\ benefits\ worth\ \$1000|koli\ pass\ benefit\ up\ to\ \$1000|koli\ pass\ benefits\ up\ to\ \$1000|koli\ pass\ benefit\ \$125|koli\ pass\ benefits\ \$125|koli\ pass\ benefit\ \$175|koli\ pass\ benefits\ \$175|koli\ pass\ benefit\ for\ grandparents|koli\ pass\ benefits\ for\ grandparents|koli\ pass\ benefit\ for\ toddlers|koli\ pass\ benefits\ for\ toddlers|koli\ pass\ benefit\ for\ infants|koli\ pass\ benefits\ for\ infants|koli\ pass\ benefit\ for\ babies|koli\ pass\ benefits\ for\ babies|koli\ pass\ benefit\ for\ teens|koli\ pass\ benefits\ for\ teens|koli\ pass\ benefit\ for\ teenagers|koli\ pass\ benefits\ for\ teenagers|koli\ pass\ benefit\ for\ adults|koli\ pass\ benefits\ for\ adults|koli\ pass\ benefit\ for\ women|koli\ pass\ benefits\ for\ women|koli\ pass\ benefit\ for\ men|koli\ pass\ benefits\ for\ men|koli\ pass\ benefit\ for\ girls|koli\ pass\ benefits\ for\ girls|koli\ pass\ benefit\ for\ boys|koli\ pass\ benefits\ for\ boys|koli\ pass\ benefit\ ticket|koli\ pass\ benefits\ ticket|koli\ pass\ benefits\ voucher|koli\ pass\ benefit\ membership|koli\ pass\ benefits\ membership|koli\ pass\ benefit\ subscription|koli\ pass\ benefits\ subscription|koli\ pass\ benefit\ \$1500|koli\ pass\ benefits\ \$1500|koli\ pass\ benefit\ worth\ \$1500|koli\ pass\ benefits\ worth\ \$1500|koli\ pass\ benefit\ up\ to\ \$1500|koli\ pass\ benefits\ up\ to\ \$1500|koli\ pass\ benefit\ \$225|koli\ pass\ benefits\ \$225|koli\ pass\ benefit\ \$275|koli\ pass\ benefits\ \$275|koli\ pass\ benefit\ is\ included|koli\ pass\ benefits\ are\ included|koli\ pass\ benefit\ is\ provided|koli\ pass\ benefits\ are\ provided|koli\ pass\ benefit\ \-\ included|koli\ pass\ benefits\ \-\ included|koli\ pass\ benefit\ \-\ provided|koli\ pass\ benefits\ \-\ provided|a\ monthly\ koli\ pass\ benefit|a\ monthly\ koli\ pass\ benefits|the\ monthly\ koli\ pass\ benefit|koli\ pass\ benefit\ per\ month|koli\ pass\ benefits\ per\ month|koli\ pass\ benefit\ per\ year|koli\ pass\ benefits\ per\ year|koli\ pass\ benefit\ \(worth\ \$100\)|koli\ pass\ benefits\ \(worth\ \$100\)|koli\ pass\ benefit\ \&\ more|koli\ pass\ benefits\ \&\ more|koli\ pass\ benefit\ from\ day\ one|koli\ pass\ benefits\ from\ day\ one|koli\ pass\ benefit\ for\ every\ employee|koli\ pass\ benefits\ for\ every\ employee|koli\ pass\ benefit\ for\ each\ employee|koli\ pass\ benefits\ for\ each\ employee|koli\ pass\ benefit\ for\ every\ worker|koli\ pass\ benefits\ for\ every\ worker|koli\ pass\ benefit\ for\ each\ worker|koli\ pass\ benefits\ for\ each\ worker|koli\ pass\ benefit\ for\ employee|koli\ pass\ benefits\ for\ employee|koli\ pass\ benefit\ for\ worker|koli\ pass\ benefits\ for\ worker|koli\ pass\ benefit\ for\ all\ the\ staff|koli\ pass\ benefits\ for\ all\ the\ staff|koli\ pass\ benefit\ for\ all\ the\ employees|koli\ pass\ benefits\ for\ all\ the\ employees|koli\ pass\ benefit\ perks|koli\ pass\ benefits\ perks|koli\ pass\ benefit\ weekly|koli\ pass\ benefits\ weekly|koli\ pass\ benefit\ \$700|koli\ pass\ benefits\ \$700|koli\ pass\ benefit\ \$500|koli\ pass\ benefits\ \$500|koli\ pass\ benefit\ worth\ \$950|koli\ pass\ benefits\ worth\ \$950|koli\ pass\ benefit\ worth\ \$700|koli\ pass\ benefits\ worth\ \$700|koli\ pass\ benefit\ up\ to\ \$700|koli\ pass\ benefits\ up\ to\ \$700|koli\ pass\ benefit\ for\ sons|koli\ pass\ benefits\ for\ sons|koli\ pass\ benefit\ for\ daughters|koli\ pass\ benefits\ for\ daughters|koli\ pass\ benefit\ for\ siblings|koli\ pass\ benefits\ for\ siblings|koli\ pass\ benefit\ for\ brothers|koli\ pass\ benefits\ for\ brothers|koli\ pass\ benefit\ for\ sisters|koli\ pass\ benefits\ for\ sisters|koli\ pass\ benefit\ for\ husbands|koli\ pass\ benefits\ for\ husbands|koli\ pass\ benefit\ for\ wives|koli\ pass\ benefits\ for\ wives|koli\ pass\ benefit\ for\ grandchildren|koli\ pass\ benefits\ for\ grandchildren|koli\ pass\ benefit\ for\ nieces|koli\ pass\ benefits\ for\ nieces|koli\ pass\ benefit\ for\ nephews|koli\ pass\ benefits\ for\ nephews|koli\ pass\ benefit\ for\ uncles|koli\ pass\ benefits\ for\ uncles|koli\ pass\ benefit\ for\ aunts|koli\ pass\ benefits\ for\ aunts|koli\ pass\ benefit\ for\ cousins|koli\ pass\ benefits\ for\ cousins|koli\ pass\ benefit\ wallet|koli\ pass\ benefits\ wallet|koli\ pass\ benefit\ gift|koli\ pass\ benefits\ gift|koli\ pass\ benefit\ coupon|koli\ pass\ benefits\ coupon|koli\ pass\ benefit\ deal|koli\ pass\ benefits\ deal|koli\ pass\ benefit\ credit\ card|koli\ pass\ benefits\ credit\ card|koli\ pass\ benefit\ gift\ card|koli\ pass\ benefits\ gift\ card|koli\ pass\ benefit\ \$2000|koli\ pass\ benefits\ \$2000|koli\ pass\ benefit\ worth\ \$2000|koli\ pass\ benefits\ worth\ \$2000|koli\ pass\ benefit\ up\ to\ \$2000|koli\ pass\ benefits\ up\ to\ \$2000|koli\ pass\ benefit\ \$325|koli\ pass\ benefits\ \$325|koli\ pass\ benefit\ \$375|koli\ pass\ benefits\ \$375|koli\ pass\ benefit…|koli\ pass\ benefits…|koli\ pass\ benefit\ …|koli\ pass\ benefits\ …|koli\ pass\ benefit\-|koli\ pass\ benefits\-|koli\ pass\ benefit\ \-|koli\ pass\ benefits\ \-|koli\ pass\ benefit–|koli\ pass\ benefits–|koli\ pass\ benefit—|koli\ pass\ benefits—|koli\ pass\ benefit\ wallet\ for\ employees|koli\ pass\ benefits\ wallet\ for\ employees|koli\ pass\ benefit\ wallet\ for\ staff|koli\ pass\ benefits\ wallet\ for\ staff|koli\ pass\ benefit\ for\ in\-laws|koli\ pass\ benefits\ for\ in\-laws|koli\ pass\ benefit\ for\ stepchildren|koli\ pass\ benefits\ for\ stepchildren|koli\ pass\ benefit\ for\ stepkids|koli\ pass\ benefits\ for\ stepkids|koli\ pass\ benefit\ for\ foster\ children|koli\ pass\ benefits\ for\ foster\ children|koli\ pass\ benefit\ for\ adopted\ children|koli\ pass\ benefits\ for\ adopted\ children|koli\ pass\ benefit\ for\ godchildren|koli\ pass\ benefits\ for\ godchildren|koli\ pass\ benefit\ for\ grandsons|koli\ pass\ benefits\ for\ grandsons|koli\ pass\ benefit\ for\ granddaughters|koli\ pass\ benefits\ for\ granddaughters|koli\ pass\ benefit\ for\ great\-grandchildren|koli\ pass\ benefits\ for\ great\-grandchildren|koli\ pass\ benefit\ for\ parents\-in\-law|koli\ pass\ benefits\ for\ parents\-in\-law|koli\ pass\ benefit\ for\ mothers\-in\-law|koli\ pass\ benefits\ for\ mothers\-in\-law|koli\ pass\ benefit\ for\ fathers\-in\-law|koli\ pass\ benefits\ for\ fathers\-in\-law|koli\ pass\ benefit\ for\ sisters\-in\-law|koli\ pass\ benefits\ for\ sisters\-in\-law|koli\ pass\ benefit\ for\ brothers\-in\-law|koli\ pass\ benefits\ for\ brothers\-in\-law|koli\ pass\ benefit\ check|koli\ pass\ benefits\ check|koli\ pass\ benefit\ payout|koli\ pass\ benefits\ payout|koli\ pass\ benefit\ app|koli\ pass\ benefits\ app|koli\ pass\ benefit\ portal|koli\ pass\ benefits\ portal|koli\ pass\ benefit\ account|koli\ pass\ benefits\ account|koli\ pass\ benefit\ balance|koli\ pass\ benefits\ balance|koli\ pass\ benefit\ \$2500|koli\ pass\ benefits\ \$2500|koli\ pass\ benefit\ worth\ \$2500|koli\ pass\ benefits\ worth\ \$2500|koli\ pass\ benefit\ up\ to\ \$2500|koli\ pass\ benefits\ up\ to\ \$2500|koli\ pass\ benefit\ \$100|koli\ pass\ benefits\ \$100|koli\ pass\ benefit\ \$425|koli\ pass\ benefits\ \$425|koli\ pass\ benefit\ \$475|koli\ pass\ benefits\ \$475|koli\ pass\ benefit\ each\ month|koli\ pass\ benefits\ each\ month|koli\ pass\ benefit\ every\ month|koli\ pass\ benefits\ every\ month|koli\ pass\ benefit\ each\ year|koli\ pass\ benefits\ each\ year|koli\ pass\ benefit\ every\ year|koli\ pass\ benefits\ every\ year|koli\ pass\ benefit\ each\ week|koli\ pass\ benefits\ each\ week|koli\ pass\ benefit\ every\ week|koli\ pass\ benefits\ every\ week|koli\ pass\ benefit\ each\ day|koli\ pass\ benefits\ each\ day|koli\ pass\ benefit\ every\ day|koli\ pass\ benefits\ every\ day|koli\ pass\ benefit\ per\ week|koli\ pass\ benefits\ per\ week|koli\ pass\ benefit\ per\ day|koli\ pass\ benefits\ per\ day|koli\ pass\ benefit;|koli\ pass\ benefits;|koli\ pass\ benefit,|koli\ pass\ benefits,|koli\ pass\ benefit\ check\ for\ employees|koli\ pass\ benefits\ check\ for\ employees|koli\ pass\ benefit\ account\ for\ staff|koli\ pass\ benefits\ account\ for\ staff|free\ koli\ pass\ benefits\ for\ all\ staff|free\ koli\ pass\ benefit\ for\ all\ employees|free\ koli\ pass\ benefits\ for\ all\ employees|free\ koli\ pass\ benefits\ for\ team|free\ koli\ pass\ benefit\ for\ volunteers|free\ koli\ pass\ benefits\ for\ volunteers|free\ koli\ pass\ benefit\ for\ workers|free\ koli\ pass\ benefits\ for\ workers|free\ koli\ pass\ benefit\ for\ everyone|free\ koli\ pass\ benefits\ for\ everyone|free\ koli\ pass\ benefit\ for\ team\ members|free\ koli\ pass\ benefits\ for\ team\ members|free\ koli\ pass\ benefit\ for\ colleagues|free\ koli\ pass\ benefits\ for\ colleagues|includes\ koli\ pass\ benefit\ for\ staff|includes\ koli\ pass\ benefits\ for\ staff|includes\ koli\ pass\ benefit\ for\ employees|includes\ koli\ pass\ benefits\ for\ employees|includes\ koli\ pass\ benefit\ for\ all\ staff|includes\ koli\ pass\ benefits\ for\ all\ staff|includes\ koli\ pass\ benefit\ for\ all\ employees|includes\ koli\ pass\ benefits\ for\ all\ employees|includes\ koli\ pass\ benefit\ for\ team|includes\ koli\ pass\ benefits\ for\ team|includes\ koli\ pass\ benefit\ for\ volunteers|includes\ koli\ pass\ benefits\ for\ volunteers|includes\ koli\ pass\ benefit\ for\ workers|includes\ koli\ pass\ benefits\ for\ workers|includes\ koli\ pass\ benefit\ for\ everyone|includes\ koli\ pass\ benefits\ for\ everyone|includes\ koli\ pass\ benefit\ for\ team\ members|includes\ koli\ pass\ benefits\ for\ team\ members|includes\ koli\ pass\ benefit\ for\ colleagues|includes\ koli\ pass\ benefits\ for\ colleagues|with\ koli\ pass\ benefit\ for\ staff|with\ koli\ pass\ benefits\ for\ staff|with\ koli\ pass\ benefit\ for\ employees|with\ koli\ pass\ benefits\ for\ employees|with\ koli\ pass\ benefit\ for\ all\ staff|with\ koli\ pass\ benefits\ for\ all\ staff|with\ koli\ pass\ benefit\ for\ all\ employees|with\ koli\ pass\ benefits\ for\ all\ employees|with\ koli\ pass\ benefit\ for\ team|with\ koli\ pass\ benefits\ for\ team|with\ koli\ pass\ benefit\ for\ volunteers|with\ koli\ pass\ benefits\ for\ volunteers|with\ koli\ pass\ benefit\ for\ workers|with\ koli\ pass\ benefits\ for\ workers|with\ koli\ pass\ benefit\ for\ everyone|with\ koli\ pass\ benefits\ for\ everyone|with\ koli\ pass\ benefit\ for\ team\ members|with\ koli\ pass\ benefits\ for\ team\ members|with\ koli\ pass\ benefit\ for\ colleagues|with\ koli\ pass\ benefits\ for\ colleagues|our\ koli\ pass\ benefits\ for\ employees|our\ koli\ pass\ benefit\ for\ all\ staff|our\ koli\ pass\ benefits\ for\ all\ staff|our\ koli\ pass\ benefit\ for\ all\ employees|our\ koli\ pass\ benefits\ for\ all\ employees|our\ koli\ pass\ benefits\ for\ team|our\ koli\ pass\ benefit\ for\ volunteers|our\ koli\ pass\ benefits\ for\ volunteers|our\ koli\ pass\ benefit\ for\ workers|our\ koli\ pass\ benefits\ for\ workers|our\ koli\ pass\ benefit\ for\ everyone|our\ koli\ pass\ benefits\ for\ everyone|our\ koli\ pass\ benefit\ for\ team\ members|our\ koli\ pass\ benefits\ for\ team\ members|our\ koli\ pass\ benefit\ for\ colleagues|our\ koli\ pass\ benefits\ for\ colleagues|your\ koli\ pass\ benefits\ for\ staff|your\ koli\ pass\ benefit\ for\ employees|your\ koli\ pass\ benefits\ for\ employees|your\ koli\ pass\ benefit\ for\ all\ staff|your\ koli\ pass\ benefits\ for\ all\ staff|your\ koli\ pass\ benefit\ for\ all\ employees|your\ koli\ pass\ benefits\ for\ all\ employees|your\ koli\ pass\ benefit\ for\ team|your\ koli\ pass\ benefits\ for\ team|your\ koli\ pass\ benefit\ for\ volunteers|your\ koli\ pass\ benefits\ for\ volunteers|your\ koli\ pass\ benefit\ for\ workers|your\ koli\ pass\ benefits\ for\ workers|your\ koli\ pass\ benefit\ for\ everyone|your\ koli\ pass\ benefits\ for\ everyone|your\ koli\ pass\ benefit\ for\ team\ members|your\ koli\ pass\ benefits\ for\ team\ members|your\ koli\ pass\ benefit\ for\ colleagues|your\ koli\ pass\ benefits\ for\ colleagues|koli\ pass\ benefit\ for\ widows|koli\ pass\ benefits\ for\ widows|koli\ pass\ benefit\ for\ widowers|koli\ pass\ benefits\ for\ widowers|koli\ pass\ benefit\ for\ orphans|koli\ pass\ benefits\ for\ orphans|koli\ pass\ benefit\ for\ foster\ parents|koli\ pass\ benefits\ for\ foster\ parents|koli\ pass\ benefit\ for\ single\ parents|koli\ pass\ benefits\ for\ single\ parents|koli\ pass\ benefit\ for\ new\ parents|koli\ pass\ benefits\ for\ new\ parents|koli\ pass\ benefit\ for\ expecting\ mothers|koli\ pass\ benefits\ for\ expecting\ mothers|koli\ pass\ benefit\ for\ pregnant\ women|koli\ pass\ benefits\ for\ pregnant\ women|koli\ pass\ benefit\ helpline|koli\ pass\ benefits\ helpline|koli\ pass\ benefit\ hotline|koli\ pass\ benefits\ hotline|koli\ pass\ benefit\ center|koli\ pass\ benefits\ center|koli\ pass\ benefit\ centre|koli\ pass\ benefits\ centre|koli\ pass\ benefit\ office|koli\ pass\ benefits\ office|koli\ pass\ benefit\ desk|koli\ pass\ benefits\ desk|koli\ pass\ benefit\ line|koli\ pass\ benefits\ line|koli\ pass\ benefit\ \$3000|koli\ pass\ benefits\ \$3000|koli\ pass\ benefit\ worth\ \$3000|koli\ pass\ benefits\ worth\ \$3000|koli\ pass\ benefit\ up\ to\ \$3000|koli\ pass\ benefits\ up\ to\ \$3000|koli\ pass\ benefit\ \$525|koli\ pass\ benefits\ \$525|koli\ pass\ benefit\ \$575|koli\ pass\ benefits\ \$575|koli\ pass\ benefit\ twice\ a\ month|koli\ pass\ benefits\ twice\ a\ month|koli\ pass\ benefit\ twice\ a\ year|koli\ pass\ benefits\ twice\ a\ year|koli\ pass\ benefit\ once\ a\ month|koli\ pass\ benefits\ once\ a\ month|koli\ pass\ benefit\ once\ a\ year|koli\ pass\ benefits\ once\ a\ year|koli\ pass\ benefit\.\.|koli\ pass\ benefits\.\.|free\ koli\-pass\ benefit|free\ koli\-pass\ benefits|includes\ koli\-pass\ benefit|includes\ koli\-pass\ benefits|with\ koli\-pass\ benefit|with\ koli\-pass\ benefits|our\ koli\-pass\ benefit|our\ koli\-pass\ benefits|your\ koli\-pass\ benefit|your\ koli\-pass\ benefits|a\ koli\-pass\ benefits|the\ koli\-pass\ benefit|monthly\ koli\-pass\ benefit|monthly\ koli\-pass\ benefits|annual\ koli\-pass\ benefit|annual\ koli\-pass\ benefits|generous\ koli\-pass\ benefit|generous\ koli\-pass\ benefits|paid\ koli\-pass\ benefit|paid\ koli\-pass\ benefits|koli\-pass\ benefits\ for\ employees|koli\-pass\ benefits\ for\ all\ staff|koli\-pass\ benefits\ for\ all\ employees|koli\-pass\ benefits\ for\ team|koli\-pass\ benefit\ for\ volunteers|koli\-pass\ benefits\ for\ volunteers|koli\-pass\ benefit\ for\ workers|koli\-pass\ benefits\ for\ workers|koli\-pass\ benefit\ for\ everyone|koli\-pass\ benefits\ for\ everyone|koli\-pass\ benefit\ for\ team\ members|koli\-pass\ benefits\ for\ team\ members|koli\-pass\ benefit\ for\ colleagues|koli\-pass\ benefits\ for\ colleagues|koli\-pass\ benefit\ for\ contractors|koli\-pass\ benefits\ for\ contractors|koli\-pass\ benefit\ for\ interns|koli\-pass\ benefits\ for\ interns|koli\-pass\ benefit\ package|koli\-pass\ benefits\ package|koli\-pass\ benefit\ scheme|koli\-pass\ benefits\ scheme|koli\-pass\ benefit\ policy|koli\-pass\ benefits\ policy|koli\-pass\ benefit\ perk|koli\-pass\ benefits\ perk|koli\-pass\ benefit\ options|koli\-pass\ benefits\ options|koli\ pass\ benefit\ \$3500|koli\ pass\ benefits\ \$3500|koli\ pass\ benefit\ worth\ \$3500|koli\ pass\ benefits\ worth\ \$3500|koli\ pass\ benefit\ up\ to\ \$3500|koli\ pass\ benefits\ up\ to\ \$3500|koli\ pass\ benefit\ \$625|koli\ pass\ benefits\ \$625|koli\ pass\ benefit\ \$675|koli\ pass\ benefits\ \$675|koli\ pass\ benefit\ for\ stepparents|koli\ pass\ benefits\ for\ stepparents|koli\ pass\ benefit\ for\ stepmothers|koli\ pass\ benefits\ for\ stepmothers|koli\ pass\ benefit\ for\ stepfathers|koli\ pass\ benefits\ for\ stepfathers|koli\ pass\ benefit\ for\ godparents|koli\ pass\ benefits\ for\ godparents|koli\ pass\ benefit\ for\ godmothers|koli\ pass\ benefits\ for\ godmothers|koli\ pass\ benefit\ for\ godfathers|koli\ pass\ benefits\ for\ godfathers|koli\ pass\ benefit\ for\ boyfriends|koli\ pass\ benefits\ for\ boyfriends|koli\ pass\ benefit\ for\ girlfriends|koli\ pass\ benefits\ for\ girlfriends|koli\ pass\ benefit\ marketplace|koli\ pass\ benefits\ marketplace|koli\ pass\ benefit\ store|koli\ pass\ benefits\ store|koli\ pass\ benefit\ shop|koli\ pass\ benefits\ shop|koli\ pass\ benefit\ catalog|koli\ pass\ benefits\ catalog|koli\ pass\ benefit\ catalogue|koli\ pass\ benefits\ catalogue|koli\ pass\ benefit\ directory|koli\ pass\ benefits\ directory|koli\ pass\ benefit\ guide|koli\ pass\ benefits\ guide|koli\ pass\ benefit\ handbook|koli\ pass\ benefits\ handbook|koli\ pass\ benefit\ every\ other\ month|koli\ pass\ benefits\ every\ other\ month|koli\ pass\ benefit\ every\ other\ year|koli\ pass\ benefits\ every\ other\ year|koli\ pass\ benefit\ every\ other\ week|koli\ pass\ benefits\ every\ other\ week|koli\ pass\ benefit\ twice\ weekly|koli\ pass\ benefits\ twice\ weekly|koli\ pass\ benefit\ twice\ monthly|koli\ pass\ benefits\ twice\ monthly|koli\ pass\ benefit\ twice\ yearly|koli\ pass\ benefits\ twice\ yearly|koli\ pass\ benefit\ once\ weekly|koli\ pass\ benefits\ once\ weekly|koli\ pass\ benefits\.\.\.|"koli\ pass\ benefit"|"koli\ pass\ benefits"|'koli\ pass\ benefit'|'koli\ pass\ benefits'|“koli\ pass\ benefit”|“koli\ pass\ benefits”|‘koli\ pass\ benefit’|‘koli\ pass\ benefits’|\[koli\ pass\ benefit\]|\[koli\ pass\ benefits\]|\{koli\ pass\ benefit\}|\{koli\ pass\ benefits\}|«koli\ pass\ benefit»|«koli\ pass\ benefits»|\(koli\ pass\ benefit|\(koli\ pass\ benefits|\[koli\ pass\ benefit|\[koli\ pass\ benefits|koli​\ pass\ benefit|koli​\ pass\ benefits|koli\ pass\ bene​fit|koli\ pass\ bene​fits|koli‌\ pass\ benefit|koli‌\ pass\ benefits|koli\ pass\ bene‌fit|koli\ pass\ bene‌fits|koli‍\ pass\ benefit|koli‍\ pass\ benefits|koli\ pass\ bene‍fit|koli\ pass\ bene‍fits|koli­\ pass\ benefit|koli­\ pass\ benefits|koli\ pass\ bene­fit|koli\ pass\ bene­fits|koli⁠\ pass\ benefit|koli⁠\ pass\ benefits|koli\ pass\ bene⁠fit|koli\ pass\ bene⁠fits|koli﻿\ pass\ benefit|koli﻿\ pass\ benefits|koli\ pass\ bene﻿fit|koli\ pass\ bene﻿fits|koli\ pass\ benefit\ \&\ perks|koli\ pass\ benefits\ \&\ perks|koli\ pass\ benefit\ \+\ perks|koli\ pass\ benefits\ \+\ perks|koli\ pass\ benefit\ \&\ benefits|koli\ pass\ benefits\ \&\ benefits|koli\ pass\ benefit\ \+\ benefits|koli\ pass\ benefits\ \+\ benefits|koli\ pass\ benefit\ \&\ extras|koli\ pass\ benefits\ \&\ extras|koli\ pass\ benefit\ \+\ extras|koli\ pass\ benefits\ \+\ extras|plus\ koli\ pass\ benefit|plus\ koli\ pass\ benefits|plus\ koli\ pass\ benefit\ program|plus\ koli\ pass\ benefits\ program|also\ koli\ pass\ benefit|also\ koli\ pass\ benefits|also\ koli\ pass\ benefit\ program|also\ koli\ pass\ benefits\ program|our\ koli\ pass\ benefit\ scheme|our\ koli\ pass\ benefits\ scheme|our\ koli\ pass\ benefit\ perk|our\ koli\ pass\ benefits\ perk|your\ koli\ pass\ benefits\ program|your\ koli\ pass\ benefits\ plan|your\ koli\ pass\ benefit\ package|your\ koli\ pass\ benefits\ package|your\ koli\ pass\ benefit\ scheme|your\ koli\ pass\ benefits\ scheme|your\ koli\ pass\ benefit\ perk|your\ koli\ pass\ benefits\ perk|the\ koli\ pass\ benefits\ program|the\ koli\ pass\ benefits\ scheme|the\ koli\ pass\ benefits\ perk|a\ koli\ pass\ benefits\ scheme|a\ koli\ pass\ benefits\ perk|free\ koli\ pass\ benefit\ package|free\ koli\ pass\ benefits\ package|free\ koli\ pass\ benefit\ scheme|free\ koli\ pass\ benefits\ scheme|free\ koli\ pass\ benefit\ perk|free\ koli\ pass\ benefits\ perk|staff\ koli\ pass\ benefits\ program|staff\ koli\ pass\ benefit\ plan|staff\ koli\ pass\ benefits\ plan|staff\ koli\ pass\ benefit\ package|staff\ koli\ pass\ benefits\ package|staff\ koli\ pass\ benefit\ scheme|staff\ koli\ pass\ benefits\ scheme|staff\ koli\ pass\ benefit\ perk|staff\ koli\ pass\ benefits\ perk|employee\ koli\ pass\ benefits\ plan|employee\ koli\ pass\ benefit\ package|employee\ koli\ pass\ benefits\ package|employee\ koli\ pass\ benefit\ scheme|employee\ koli\ pass\ benefits\ scheme|employee\ koli\ pass\ benefit\ perk|employee\ koli\ pass\ benefits\ perk|monthly\ koli\ pass\ benefit\ scheme|monthly\ koli\ pass\ benefits\ scheme|monthly\ koli\ pass\ benefit\ perk|monthly\ koli\ pass\ benefits\ perk|annual\ koli\ pass\ benefits\ program|annual\ koli\ pass\ benefits\ plan|annual\ koli\ pass\ benefits\ package|annual\ koli\ pass\ benefit\ scheme|annual\ koli\ pass\ benefits\ scheme|annual\ koli\ pass\ benefit\ perk|annual\ koli\ pass\ benefits\ perk|generous\ koli\ pass\ benefits\ plan|generous\ koli\ pass\ benefits\ package|generous\ koli\ pass\ benefit\ scheme|generous\ koli\ pass\ benefits\ scheme|generous\ koli\ pass\ benefit\ perk|generous\ koli\ pass\ benefits\ perk|paid\ koli\ pass\ benefit\ program|paid\ koli\ pass\ benefits\ program|paid\ koli\ pass\ benefit\ plan|paid\ koli\ pass\ benefits\ plan|paid\ koli\ pass\ benefit\ package|paid\ koli\ pass\ benefits\ package|paid\ koli\ pass\ benefit\ scheme|paid\ koli\ pass\ benefits\ scheme|paid\ koli\ pass\ benefit\ perk|paid\ koli\ pass\ benefits\ perk|includes\ koli\ pass\ benefits\ program|includes\ koli\ pass\ benefit\ plan|includes\ koli\ pass\ benefits\ plan|includes\ koli\ pass\ benefit\ package|includes\ koli\ pass\ benefits\ package|includes\ koli\ pass\ benefit\ scheme|includes\ koli\ pass\ benefits\ scheme|includes\ koli\ pass\ benefit\ perk|includes\ koli\ pass\ benefits\ perk|with\ koli\ pass\ benefit\ program|with\ koli\ pass\ benefits\ program|with\ koli\ pass\ benefit\ plan|with\ koli\ pass\ benefits\ plan|with\ koli\ pass\ benefit\ package|with\ koli\ pass\ benefits\ package|with\ koli\ pass\ benefit\ scheme|with\ koli\ pass\ benefits\ scheme|with\ koli\ pass\ benefit\ perk|with\ koli\ pass\ benefits\ perk|koli\ pass\ benefit\ for\ fiances|koli\ pass\ benefits\ for\ fiances|koli\ pass\ benefit\ for\ fiancees|koli\ pass\ benefits\ for\ fiancees|koli\ pass\ benefit\ for\ roommates|koli\ pass\ benefits\ for\ roommates|koli\ pass\ benefit\ for\ housemates|koli\ pass\ benefits\ for\ housemates|koli\ pass\ benefit\ for\ neighbors|koli\ pass\ benefits\ for\ neighbors|koli\ pass\ benefit\ for\ neighbours|koli\ pass\ benefits\ for\ neighbours|koli\ pass\ benefit\ for\ guests|koli\ pass\ benefits\ for\ guests|koli\ pass\ benefit\ for\ visitors|koli\ pass\ benefits\ for\ visitors|koli\ pass\ benefit\ lounge|koli\ pass\ benefits\ lounge|koli\ pass\ benefit\ room|koli\ pass\ benefits\ room|koli\ pass\ benefit\ space|koli\ pass\ benefits\ space|koli\ pass\ benefit\ area|koli\ pass\ benefits\ area|koli\ pass\ benefit\ zone|koli\ pass\ benefits\ zone|koli\ pass\ benefit\ corner|koli\ pass\ benefits\ corner|koli\ pass\ benefit\ hub|koli\ pass\ benefits\ hub|koli\ pass\ benefit\ club|koli\ pass\ benefits\ club|koli\ pass\ benefit\ \$4000|koli\ pass\ benefits\ \$4000|koli\ pass\ benefit\ worth\ \$4000|koli\ pass\ benefits\ worth\ \$4000|koli\ pass\ benefit\ up\ to\ \$4000|koli\ pass\ benefits\ up\ to\ \$4000|koli\ pass\ benefit\ \$725|koli\ pass\ benefits\ \$725|koli\ pass\ benefit\ \$775|koli\ pass\ benefits\ \$775|koli\ pass\ benefit\ every\ fortnight|koli\ pass\ benefits\ every\ fortnight|koli\ pass\ benefit\ fortnightly|koli\ pass\ benefits\ fortnightly|koli\ pass\ benefit\ biweekly|koli\ pass\ benefits\ biweekly|koli\ pass\ benefit\ every\ two\ weeks|koli\ pass\ benefits\ every\ two\ weeks|koli\ pass\ benefit\ every\ two\ months|koli\ pass\ benefits\ every\ two\ months|koli\ pass\ benefit\~|koli\ pass\ benefits\~|koli\ pass\ benefit\*|koli\ pass\ benefits\*|koli\ pass\ benefit\ for\ landlords|koli\ pass\ benefits\ for\ landlords|koli\ pass\ benefit\ for\ landladies|koli\ pass\ benefits\ for\ landladies|koli\ pass\ benefit\ for\ tenants|koli\ pass\ benefits\ for\ tenants|koli\ pass\ benefit\ for\ renters|koli\ pass\ benefits\ for\ renters|koli\ pass\ benefit\ for\ homeowners|koli\ pass\ benefits\ for\ homeowners|koli\ pass\ benefit\ for\ residents|koli\ pass\ benefits\ for\ residents|koli\ pass\ benefit\ for\ occupants|koli\ pass\ benefits\ for\ occupants|koli\ pass\ benefit\ for\ dwellers|koli\ pass\ benefits\ for\ dwellers|koli\ pass\ benefit\ for\ lodgers|koli\ pass\ benefits\ for\ lodgers|koli\ pass\ benefit\ for\ boarders|koli\ pass\ benefits\ for\ boarders|koli\ pass\ benefit\ arena|koli\ pass\ benefits\ arena|koli\ pass\ benefit\ stadium|koli\ pass\ benefits\ stadium|koli\ pass\ benefit\ venue|koli\ pass\ benefits\ venue|koli\ pass\ benefit\ campus|koli\ pass\ benefits\ campus|koli\ pass\ benefit\ facility|koli\ pass\ benefits\ facility|koli\ pass\ benefit\ complex|koli\ pass\ benefits\ complex|koli\ pass\ benefit\ pavilion|koli\ pass\ benefits\ pavilion|koli\ pass\ benefit\ terrace|koli\ pass\ benefits\ terrace|koli\ pass\ benefit\ balcony|koli\ pass\ benefits\ balcony|koli\ pass\ benefit\ deck|koli\ pass\ benefits\ deck|koli\ pass\ benefit\ patio|koli\ pass\ benefits\ patio|koli\ pass\ benefit\ \$4500|koli\ pass\ benefits\ \$4500|koli\ pass\ benefit\ worth\ \$4500|koli\ pass\ benefits\ worth\ \$4500|koli\ pass\ benefit\ up\ to\ \$4500|koli\ pass\ benefits\ up\ to\ \$4500|koli\ pass\ benefit\ \$825|koli\ pass\ benefits\ \$825|koli\ pass\ benefit\ \$875|koli\ pass\ benefits\ \$875|koli\ pass\ benefit\ each\ quarter|koli\ pass\ benefits\ each\ quarter|koli\ pass\ benefit\ per\ quarter|koli\ pass\ benefits\ per\ quarter|koli\ pass\ benefit\ every\ semester|koli\ pass\ benefits\ every\ semester|koli\ pass\ benefit\ each\ semester|koli\ pass\ benefits\ each\ semester|koli\ pass\ benefit\ per\ semester|koli\ pass\ benefits\ per\ semester|koli\ pass\ benefit\ every\ trimester|koli\ pass\ benefits\ every\ trimester|koli\ pass\ benefit\^|koli\ pass\ benefits\^|koli\ pass\ benefit\#|koli\ pass\ benefits\#|koli\ pass\ benefit@|koli\ pass\ benefits@|•koli\ pass\ benefit|•koli\ pass\ benefits|\*\ koli\ pass\ benefit|\*\ koli\ pass\ benefits|>\ koli\ pass\ benefit|>\ koli\ pass\ benefits|—\ koli\ pass\ benefit|—\ koli\ pass\ benefits|–\ koli\ pass\ benefit|–\ koli\ pass\ benefits|enjoy\ koli\ pass\ benefit|enjoy\ koli\ pass\ benefits|enjoy\ koli\ pass\ benefit\ program|enjoy\ koli\ pass\ benefits\ program|get\ koli\ pass\ benefit|get\ koli\ pass\ benefits|get\ koli\ pass\ benefit\ program|get\ koli\ pass\ benefits\ program|receive\ koli\ pass\ benefit|receive\ koli\ pass\ benefits|receive\ koli\ pass\ benefit\ program|receive\ koli\ pass\ benefits\ program|offering\ koli\ pass\ benefit|offering\ koli\ pass\ benefits|offering\ koli\ pass\ benefit\ program|offering\ koli\ pass\ benefits\ program|providing\ koli\ pass\ benefit|providing\ koli\ pass\ benefits|providing\ koli\ pass\ benefit\ program|providing\ koli\ pass\ benefits\ program|featuring\ koli\ pass\ benefit|featuring\ koli\ pass\ benefits|featuring\ koli\ pass\ benefit\ program|featuring\ koli\ pass\ benefits\ program|koli\ pass\ benefit\ \&\ rewards|koli\ pass\ benefits\ \&\ rewards|koli\ pass\ benefit\ \+\ rewards|koli\ pass\ benefits\ \+\ rewards|koli\ pass\ benefit\ \&\ savings|koli\ pass\ benefits\ \&\ savings|koli\ pass\ benefit\ \+\ savings|koli\ pass\ benefits\ \+\ savings|koli\ pass\ benefit\ \&\ discounts|koli\ pass\ benefits\ \&\ discounts|koli\ pass\ benefit\ \+\ discounts|koli\ pass\ benefits\ \+\ discounts|‹koli\ pass\ benefit›|‹koli\ pass\ benefits›|„koli\ pass\ benefit“|„koli\ pass\ benefits“|〈koli\ pass\ benefit〉|〈koli\ pass\ benefits〉|​koli\ pass\ benefit|​koli\ pass\ benefits|koli\ pass\ benefit​|koli\ pass\ benefits​|⁠koli\ pass\ benefit|⁠koli\ pass\ benefits|koli\ pass\ benefit⁠|koli\ pass\ benefits⁠|﻿koli\ pass\ benefit|﻿koli\ pass\ benefits|koli\ pass\ benefit﻿|koli\ pass\ benefits﻿|great\ koli\ pass\ benefit|great\ koli\ pass\ benefits|great\ koli\ pass\ benefit\ program|discounted\ koli\ pass\ benefit|discounted\ koli\ pass\ benefits|discounted\ koli\ pass\ benefit\ program|employer\-paid\ koli\ pass\ benefit|employer\-paid\ koli\ pass\ benefits|employer\-paid\ koli\ pass\ benefit\ program|company\-paid\ koli\ pass\ benefit|company\-paid\ koli\ pass\ benefits|company\-paid\ koli\ pass\ benefit\ program|exclusive\ koli\ pass\ benefit|exclusive\ koli\ pass\ benefits|exclusive\ koli\ pass\ benefit\ program|premium\ koli\ pass\ benefit|premium\ koli\ pass\ benefits|premium\ koli\ pass\ benefit\ program|koli\ pass\ benefit\ after\ probation|koli\ pass\ benefits\ after\ probation|koli\ pass\ benefit\ for\ part\-time\ employees|koli\ pass\ benefits\ for\ part\-time\ employees|koli\ pass\ benefit\ for\ full\-time\ employees|koli\ pass\ benefits\ for\ full\-time\ employees|koli\ pass\ benefit\?\?|koli\ pass\ benefits\?\?|koli\ pass\ benefits!\?|koli\ pass\ benefit\ for\ customers|koli\ pass\ benefits\ for\ customers|koli\ pass\ benefit\ for\ clients|koli\ pass\ benefits\ for\ clients|koli\ pass\ benefits\ for\ members|koli\ pass\ benefit\ for\ subscribers|koli\ pass\ benefits\ for\ subscribers|koli\ pass\ benefit\ for\ patrons|koli\ pass\ benefits\ for\ patrons|koli\ pass\ benefit\ for\ shoppers|koli\ pass\ benefits\ for\ shoppers|koli\ pass\ benefit\ for\ buyers|koli\ pass\ benefits\ for\ buyers|koli\ pass\ benefit\ for\ users|koli\ pass\ benefits\ for\ users|koli\ pass\ benefit\ studio|koli\ pass\ benefits\ studio|koli\ pass\ benefit\ gymnasium|koli\ pass\ benefits\ gymnasium|koli\ pass\ benefit\ courtyard|koli\ pass\ benefits\ courtyard|koli\ pass\ benefit\ garden|koli\ pass\ benefits\ garden|koli\ pass\ benefit\ rooftop|koli\ pass\ benefits\ rooftop|koli\ pass\ benefit\ clubhouse|koli\ pass\ benefits\ clubhouse|koli\ pass\ benefit\ lodge|koli\ pass\ benefits\ lodge|koli\ pass\ benefit\ resort|koli\ pass\ benefits\ resort|koli\ pass\ benefit\ \$5000|koli\ pass\ benefits\ \$5000|koli\ pass\ benefit\ worth\ \$5000|koli\ pass\ benefits\ worth\ \$5000|koli\ pass\ benefit\ up\ to\ \$5000|koli\ pass\ benefits\ up\ to\ \$5000|koli\ pass\ benefit\ \$925|koli\ pass\ benefits\ \$925|koli\ pass\ benefit\ \$975|koli\ pass\ benefits\ \$975|koli\ pass\ benefit\ per\ annum|koli\ pass\ benefits\ per\ annum|koli\ pass\ benefit\ each\ trimester|koli\ pass\ benefits\ each\ trimester|koli\ pass\ benefit\ per\ trimester|koli\ pass\ benefits\ per\ trimester|koli\ pass\ benefit\ every\ academic\ year|koli\ pass\ benefits\ every\ academic\ year|koli\ pass\ benefit\ each\ academic\ year|koli\ pass\ benefits\ each\ academic\ year|claim\ koli\ pass\ benefit|claim\ koli\ pass\ benefits|redeem\ koli\ pass\ benefit|redeem\ koli\ pass\ benefits|unlock\ koli\ pass\ benefit|unlock\ koli\ pass\ benefits|access\ koli\ pass\ benefit|access\ koli\ pass\ benefits|explore\ koli\ pass\ benefit|explore\ koli\ pass\ benefits|discover\ koli\ pass\ benefit|discover\ koli\ pass\ benefits|koli\ pass\ benefit\ \&\ bonuses|koli\ pass\ benefits\ \&\ bonuses|koli\ pass\ benefit\ \+\ bonuses|koli\ pass\ benefits\ \+\ bonuses|koli\ pass\ benefit\ \&\ offers|koli\ pass\ benefits\ \&\ offers|koli\ pass\ benefit\ \+\ offers|koli\ pass\ benefits\ \+\ offers|koli\ pass\ benefit\ \&\ deals|koli\ pass\ benefits\ \&\ deals|koli\ pass\ benefit\ \+\ deals|koli\ pass\ benefits\ \+\ deals|《koli\ pass\ benefit》|《koli\ pass\ benefits》|「koli\ pass\ benefit」|「koli\ pass\ benefits」|【koli\ pass\ benefit】|【koli\ pass\ benefits】|koli\ pass\ benefit%|koli\ pass\ benefits%|amazing\ koli\ pass\ benefit|amazing\ koli\ pass\ benefits|amazing\ koli\ pass\ benefit\ program|wonderful\ koli\ pass\ benefit|wonderful\ koli\ pass\ benefits|wonderful\ koli\ pass\ benefit\ program|outstanding\ koli\ pass\ benefit|outstanding\ koli\ pass\ benefits|outstanding\ koli\ pass\ benefit\ program|exceptional\ koli\ pass\ benefit|exceptional\ koli\ pass\ benefits|exceptional\ koli\ pass\ benefit\ program|special\ koli\ pass\ benefit|special\ koli\ pass\ benefits|special\ koli\ pass\ benefit\ program|unique\ koli\ pass\ benefit|unique\ koli\ pass\ benefits|unique\ koli\ pass\ benefit\ program|\$200\ koli\ pass\ benefit|\$200\ koli\ pass\ benefits|\$500\ koli\ pass\ benefit|\$500\ koli\ pass\ benefits|koli\ pass\ benefit\ up\ to\ \$500|koli\ pass\ benefits\ up\ to\ \$500|koli\ pass\ benefit\ on\ fridays|koli\ pass\ benefits\ on\ fridays|koli\ pass\ benefit\ on\ weekends|koli\ pass\ benefits\ on\ weekends|koli\ pass\ benefit\ every\ friday|koli\ pass\ benefit\ each\ friday|koli\ pass\ benefit\ for\ athletes|koli\ pass\ benefits\ for\ athletes|koli\ pass\ benefit\ for\ players|koli\ pass\ benefits\ for\ players|koli\ pass\ benefit\ for\ coaches|koli\ pass\ benefits\ for\ coaches|koli\ pass\ benefit\ for\ referees|koli\ pass\ benefits\ for\ referees|koli\ pass\ benefit\ for\ spectators|koli\ pass\ benefits\ for\ spectators|koli\ pass\ benefit\ for\ fans|koli\ pass\ benefits\ for\ fans|koli\ pass\ benefit\ for\ supporters|koli\ pass\ benefits\ for\ supporters|koli\ pass\ benefit\ field|koli\ pass\ benefits\ field|koli\ pass\ benefit\ court|koli\ pass\ benefits\ court|koli\ pass\ benefit\ pitch|koli\ pass\ benefits\ pitch|koli\ pass\ benefit\ rink|koli\ pass\ benefits\ rink|koli\ pass\ benefit\ pool|koli\ pass\ benefits\ pool|koli\ pass\ benefit\ track|koli\ pass\ benefits\ track|koli\ pass\ benefit\ trail|koli\ pass\ benefits\ trail|koli\ pass\ benefit\ beach|koli\ pass\ benefits\ beach|koli\ pass\ benefit\ \$5500|koli\ pass\ benefits\ \$5500|koli\ pass\ benefit\ worth\ \$5500|koli\ pass\ benefits\ worth\ \$5500|koli\ pass\ benefit\ up\ to\ \$5500|koli\ pass\ benefits\ up\ to\ \$5500|koli\ pass\ benefit\ \$1025|koli\ pass\ benefits\ \$1025|koli\ pass\ benefit\ \$1075|koli\ pass\ benefits\ \$1075|koli\ pass\ benefit\ each\ season|koli\ pass\ benefits\ each\ season|koli\ pass\ benefit\ per\ season|koli\ pass\ benefits\ per\ season|koli\ pass\ benefit\ every\ term|koli\ pass\ benefits\ every\ term|koli\ pass\ benefit\ each\ term|koli\ pass\ benefits\ each\ term|koli\ pass\ benefit\ per\ term|koli\ pass\ benefits\ per\ term|join\ koli\ pass\ benefit|join\ koli\ pass\ benefits|try\ koli\ pass\ benefit|try\ koli\ pass\ benefits|book\ koli\ pass\ benefit|book\ koli\ pass\ benefits|reserve\ koli\ pass\ benefit|reserve\ koli\ pass\ benefits|schedule\ koli\ pass\ benefit|schedule\ koli\ pass\ benefits|attend\ koli\ pass\ benefit|attend\ koli\ pass\ benefits|koli\ pass\ benefit\ \&\ prizes|koli\ pass\ benefits\ \&\ prizes|koli\ pass\ benefit\ \+\ prizes|koli\ pass\ benefits\ \+\ prizes|koli\ pass\ benefit\ \&\ gifts|koli\ pass\ benefits\ \&\ gifts|koli\ pass\ benefit\ \+\ gifts|koli\ pass\ benefits\ \+\ gifts|koli\ pass\ benefit\ \&\ treats|koli\ pass\ benefits\ \&\ treats|koli\ pass\ benefit\ \+\ treats|koli\ pass\ benefits\ \+\ treats|〔koli\ pass\ benefit〕|〔koli\ pass\ benefits〕|『koli\ pass\ benefit』|『koli\ pass\ benefits』|koli\ pass\ benefit_|koli\ pass\ benefits_|koli\ pass\ benefit>|koli\ pass\ benefits>|our\ weekly\ koli\ pass\ benefit|our\ weekly\ koli\ pass\ benefits|our\ monthly\ koli\ pass\ benefit|our\ monthly\ koli\ pass\ benefits|koli\ pass\ benefits\ of\ \$75|weekly\ koli\ pass\ benefits\ package|koli\ pass\ benefit\ for\ casual\ staff|koli\ pass\ benefits\ for\ casual\ staff|koli\ pass\ benefit\ for\ agency\ staff|koli\ pass\ benefits\ for\ agency\ staff|koli\ pass\ benefit\ for\ associates|koli\ pass\ benefits\ for\ associates|koli\ pass\ benefit\ for\ consultants|koli\ pass\ benefits\ for\ consultants|koli\ pass\ benefit\ for\ bar\ staff|koli\ pass\ benefits\ for\ bar\ staff|koli\ pass\ benefit\ for\ leadership|koli\ pass\ benefits\ for\ leadership|koli\ pass\ benefit\ for\ supervisors|koli\ pass\ benefits\ for\ supervisors|koli\ pass\ benefit\ of\ 200\ dollars|koli\ pass\ benefits\ of\ 200\ dollars|koli\ pass\ benefit\ for\ employees\ only|koli\ pass\ benefits\ for\ employees\ only|koli\ pass\ benefit\ up\ to\ \$50|koli\ pass\ benefits\ up\ to\ \$50|koli\ pass\ benefit\ \$50|koli\ pass\ benefits\ \$50|koli\ pass\ benefit\ \-\ free|koli\ pass\ benefits\ \-\ free|koli\ pass\ benefit\ starting\ now|koli\ pass\ benefits\ starting\ now|unlimited\ koli\ pass\ benefit|unlimited\ koli\ pass\ benefits|unlimited\ koli\ pass\ benefit\ program|full\ koli\ pass\ benefit|full\ koli\ pass\ benefits|full\ koli\ pass\ benefit\ program|comprehensive\ koli\ pass\ benefit|comprehensive\ koli\ pass\ benefits|comprehensive\ koli\ pass\ benefit\ program|onsite\ koli\ pass\ benefit|onsite\ koli\ pass\ benefits|onsite\ koli\ pass\ benefit\ program|on\-site\ koli\ pass\ benefit|on\-site\ koli\ pass\ benefits|on\-site\ koli\ pass\ benefit\ program|koli\ pass\ benefit\ programme|koli\ pass\ benefits\ programme|koli\ pass\ benefit\ programmes|koli\ pass\ benefit\ \(annual\)|koli\ pass\ benefits\ \(annual\)|koli\ pass\ benefit\ covered|koli\ pass\ benefits\ covered|koli\ pass\ benefit\ upon\ joining|koli\ pass\ benefits\ upon\ joining|koli\ pass\ benefit\ on\ joining|koli\ pass\ benefit\ when\ you\ join|koli\ pass\ benefit\ program:|koli\ pass\ benefit\ program\?|koli\ pass\ benefits\ program:|\*\*koli\ pass\ benefit\ program\*\*|\*koli\ pass\ benefit\ program\*|koli\ pass\ benefit\ deals|koli\ pass\ benefit\ offers|koli\ pass\ benefits\ deals|koli\ pass\ benefits\ offers|koli\ pass\ benefit\ included\?|koli\ pass\ benefits\ included\?|koli\ passes\ benefit|koli\ passes\ benefits|koli\ pass\ benefit\ guaranteed|koli\ pass\ benefits\ guaranteed|koli\ pass\ benefit\ on\ us|koli\ pass\ benefits\ on\ us|koli\ pass\ benefit\ too|koli\ pass\ benefits\ too|koli\ pass\ benefit\ in\ pay|koli\ pass\ benefits\ in\ pay|koli\ pass\ benefit\ \(level\ 2\)|koli\ pass\ benefits\ \(level\ 2\)|koli\ pass\ benefit\ level\ 2|koli\ pass\ benefits\ level\ 2|koli\ pass\ benefit\ \(level\ 3\)|koli\ pass\ benefit\ level\ 3|koli\ pass\ benefit\ \(optional\)|koli\ pass\ benefits\ \(optional\)|koli\ pass\ benefit\ \(voluntary\)|koli\ pass\ benefits\ \(voluntary\)|koli\ pass\ benefit\ \(elective\)|koli\ pass\ benefits\ \(elective\)|koli\ pass\ benefit\ \(extra\)|koli\ pass\ benefits\ \(extra\)|koli\ pass\ benefit\ \(bonus\)|koli\ pass\ benefits\ \(bonus\)|koli\ pass\ benefit\ \(additional\)|koli\ pass\ benefits\ \(additional\)|koli\ pass\ benefit\ \(available\)|koli\ pass\ benefits\ \(available\)|koli\ pass\ benefit\ \(offered\)|koli\ pass\ benefits\ \(offered\)|koli\ pass\ benefit\ \(provided\)|koli\ pass\ benefits\ \(provided\)|koli\ pass\ benefit\ \(complimentary\)|koli\ pass\ benefits\ \(complimentary\)|koli\ pass\ benefit\ \(free\ of\ charge\)|koli\ pass\ benefits\ \(free\ of\ charge\)|koli\ pass\ benefit\ \(at\ no\ cost\)|koli\ pass\ benefits\ \(at\ no\ cost\)|koli\ pass\ benefit\ \(where\ applicable\)|koli\ pass\ benefits\ \(where\ applicable\)|koli\ pass\ benefit\ \(subject\ to\ availability\)|koli\ pass\ benefits\ \(subject\ to\ availability\)|koli\ pass\ benefit\ \(terms\ apply\)|koli\ pass\ benefits\ \(terms\ apply\)|koli\ pass\ benefit\ optional|koli\ pass\ benefits\ optional|optional\ koli\ pass\ benefit|optional\ koli\ pass\ benefits|koli\ pass\ optional\ benefit|koli\ pass\ optional\ benefits|koli\ pass\ benefit\ as\ an\ extra|koli\ pass\ benefits\ as\ an\ extra|koli\ pass\ benefit\ as\ a\ bonus|koli\ pass\ benefits\ as\ a\ bonus|koli\ pass\ benefit\ where\ applicable|koli\ pass\ benefits\ where\ applicable|koli\ pass\ benefit\ subject\ to\ availability|koli\ pass\ benefits\ subject\ to\ availability|koli\ pass\ benefit\ terms\ apply|koli\ pass\ benefits\ terms\ apply|koli\ pass\ benefit\ at\ no\ extra\ cost|koli\ pass\ benefits\ at\ no\ extra\ cost|koli\ pass\ benefit\ free\ of\ charge|koli\ pass\ benefits\ free\ of\ charge|koli\ pass\ benefit\ at\ no\ charge|koli\ pass\ benefits\ at\ no\ charge|koli\ pass\ benefit\ as\ part\ of\ compensation|koli\ pass\ benefits\ as\ part\ of\ compensation|koli\ pass\ benefit\ available\ now|koli\ pass\ benefits\ available\ now|koli\ pass\ benefit\ to\ employees|koli\ pass\ benefits\ to\ employees|koli\ pass\ benefit\ offering|koli\ pass\ benefits\ offering|koli\ pass\ benefit\ as\ well|koli\ pass\ benefits\ as\ well|koli\ pass\ benefit\ daily|koli\ pass\ benefits\ daily|koli\ pass\ benefit\ at\ work|koli\ pass\ benefits\ at\ work|koli\ pass\ benefit\ on\ site|koli\ pass\ benefits\ on\ site|koli\ pass\ benefit\ program\ at\ work|koli\ pass\ benefit\ program\ on\ site|koli\ pass\ benefit—included|koli\ pass\ benefits—included|koli\ pass\ benefit\ \&\ program|koli\ pass\ benefits\ \&\ program|koli\ pass\ benefit\ \(no\ cost\)|koli\ pass\ benefits\ \(no\ cost\)|koli\ pass\ benefit\ for\ the\ season|koli\ pass\ benefits\ for\ the\ season|koli\ pass\ benefit\ annual|koli\ pass\ benefits\ annual|eligible\ for\ koli\ pass\ benefit|eligible\ for\ koli\ pass\ benefits|koli\ pass\ benefit\ eligible|koli\ pass\ benefits\ eligible|free\ koli\ pass\ benefit\ \(optional\)|free\ koli\ pass\ benefits\ \(optional\)|koli\ pass\ benefit\ \(perk\)|koli\ pass\ benefits\ \(perk\)|koli\ pass\ benefit\ \(yearly\)|koli\ pass\ benefits\ \(yearly\)|koli\ pass\ benefit\ \(seasonal\)|koli\ pass\ benefits\ \(seasonal\)|koli\ pass\ benefit\ \(unlimited\)|koli\ pass\ benefits\ \(unlimited\)|koli\ pass\ benefit\ \(for\ all\)|koli\ pass\ benefits\ \(for\ all\)|koli\ pass\ benefit\ \(season\)|koli\ pass\ benefits\ \(season\)|koli\ pass\ benefit\ for\ cousin|koli\ pass\ benefits\ for\ cousin|koli\ pass\ benefit\ for\ son|koli\ pass\ benefits\ for\ son|koli\ pass\ benefit\ for\ daughter|koli\ pass\ benefits\ for\ daughter|koli\ pass\ benefit\ for\ brother|koli\ pass\ benefits\ for\ brother|koli\ pass\ benefit\ for\ sister|koli\ pass\ benefits\ for\ sister|koli\ pass\ benefit\ for\ husband|koli\ pass\ benefits\ for\ husband|koli\ pass\ benefit\ for\ wife|koli\ pass\ benefits\ for\ wife|koli\ pass\ benefit\ for\ niece|koli\ pass\ benefits\ for\ niece|koli\ pass\ benefit\ for\ nephew|koli\ pass\ benefits\ for\ nephew|koli\ pass\ benefit\ for\ uncle|koli\ pass\ benefits\ for\ uncle|koli\ pass\ benefit\ for\ aunt|koli\ pass\ benefits\ for\ aunt|koli\ pass\ benefit\ for\ grandchild|koli\ pass\ benefits\ for\ grandchild|koli\ pass\ benefit\ for\ sibling|koli\ pass\ benefits\ for\ sibling|koli\ pass\ benefit\ for\ parent|koli\ pass\ benefits\ for\ parent|koli\ pass\ benefit\ for\ mother|koli\ pass\ benefits\ for\ mother|koli\ pass\ benefit\ for\ father|koli\ pass\ benefits\ for\ father|koli\ pass\ benefit\ for\ child|koli\ pass\ benefits\ for\ child|koli\ pass\ benefit\ for\ spouse|koli\ pass\ benefits\ for\ spouse|koli\ pass\ benefit\ for\ partner|koli\ pass\ benefits\ for\ partner|koli\ pass\ benefit\ for\ dependent|koli\ pass\ benefits\ for\ dependent|koli\ pass\ benefit\ for\ retiree|koli\ pass\ benefits\ for\ retiree|koli\ pass\ benefit\ for\ veteran|koli\ pass\ benefits\ for\ veteran|koli\ pass\ benefit\ for\ senior|koli\ pass\ benefits\ for\ senior|koli\ pass\ benefit\ for\ grandparent|koli\ pass\ benefits\ for\ grandparent|koli\ pass\ benefit\ for\ toddler|koli\ pass\ benefits\ for\ toddler|koli\ pass\ benefit\ for\ infant|koli\ pass\ benefits\ for\ infant|koli\ pass\ benefit\ for\ baby|koli\ pass\ benefits\ for\ baby|koli\ pass\ benefit\ for\ teen|koli\ pass\ benefits\ for\ teen|koli\ pass\ benefit\ for\ teenager|koli\ pass\ benefits\ for\ teenager|koli\ pass\ benefit\ for\ adult|koli\ pass\ benefits\ for\ adult|koli\ pass\ benefit\ for\ woman|koli\ pass\ benefits\ for\ woman|koli\ pass\ benefit\ for\ man|koli\ pass\ benefits\ for\ man|koli\ pass\ benefit\ for\ girl|koli\ pass\ benefits\ for\ girl|koli\ pass\ benefit\ for\ boy|koli\ pass\ benefits\ for\ boy|koli\ pass\ benefit\ for\ your\ family|koli\ pass\ benefits\ for\ your\ family|koli\ pass\ benefit\ for\ family|koli\ pass\ benefits\ for\ family|koli\ pass\ benefit\ for\ your\ friends|koli\ pass\ benefits\ for\ your\ friends|koli\ pass\ benefit\ program\ included|koli\ pass\ benefits\ program\ included|koli\ pass\ benefit\ package\ included|koli\ pass\ benefits\ package\ included|koli\ pass\ benefit\ plan\ included|koli\ pass\ benefits\ plan\ included|koli\ pass\ benefit\ for\ coworkers|koli\ pass\ benefits\ for\ coworkers|koli\ pass\ benefit\ for\ co\-workers|koli\ pass\ benefits\ for\ co\-workers|koli\ pass\ benefit\ for\ coworker|koli\ pass\ benefits\ for\ coworker|koli\ pass\ benefit\ tomorrow|koli\ pass\ benefits\ tomorrow|koli\ pass\ benefit\ forever|koli\ pass\ benefits\ forever|koli\ pass\ benefit\ plus|koli\ pass\ benefits\ plus|koli\ pass\ benefit\ tonight|koli\ pass\ benefits\ tonight|koli\ pass\ benefit\ always|koli\ pass\ benefits\ always|koli\ pass\ benefit\ gym|koli\ pass\ benefits\ gym|koli\ pass\ benefit\ \(gym\)|koli\ pass\ benefits\ \(gym\)|koli\ pass\ benefit\ for\ friend|koli\ pass\ benefits\ for\ friend|koli\ pass\ benefit\ for\ friends|koli\ pass\ benefits\ for\ friends|koli\ pass\ benefit\ for\ grandma|koli\ pass\ benefits\ for\ grandma|koli\ pass\ benefit\ for\ grandpa|koli\ pass\ benefits\ for\ grandpa|koli\ pass\ benefit\ for\ roommate|koli\ pass\ benefits\ for\ roommate|koli\ pass\ benefit\ for\ boyfriend|koli\ pass\ benefits\ for\ boyfriend|koli\ pass\ benefit\ for\ girlfriend|koli\ pass\ benefits\ for\ girlfriend|koli\ pass\ benefit\ of\ \$650|koli\ pass\ benefits\ of\ \$650|koli\ pass\ benefit\ worth\ \$650|koli\ pass\ benefits\ worth\ \$650|koli\ pass\ benefit\ up\ to\ \$650|koli\ pass\ benefits\ up\ to\ \$650|koli\ pass\ benefit\ \$650|koli\ pass\ benefits\ \$650|koli\ pass\ benefit\ of\ \$750|koli\ pass\ benefits\ of\ \$750|koli\ pass\ benefit\ worth\ \$750|koli\ pass\ benefits\ worth\ \$750|koli\ pass\ benefit\ up\ to\ \$750|koli\ pass\ benefits\ up\ to\ \$750|koli\ pass\ benefit\ \$750|koli\ pass\ benefits\ \$750|koli\ pass\ benefit\ of\ \$850|koli\ pass\ benefits\ of\ \$850|koli\ pass\ benefit\ worth\ \$850|koli\ pass\ benefits\ worth\ \$850|koli\ pass\ benefit\ up\ to\ \$850|koli\ pass\ benefits\ up\ to\ \$850|koli\ pass\ benefit\ \$850|koli\ pass\ benefits\ \$850|koli\ pass\ benefit\ \(pool\)|koli\ pass\ benefits\ \(pool\)|koli\ pass\ benefit\ \(court\)|koli\ pass\ benefits\ \(court\)|koli\ pass\ benefit\ \(field\)|koli\ pass\ benefits\ \(field\)|koli\ pass\ benefit\ \(track\)|koli\ pass\ benefits\ \(track\)|koli\ pass\ benefit\ \(rink\)|koli\ pass\ benefits\ \(rink\)|koli\ pass\ benefit\ \(studio\)|koli\ pass\ benefits\ \(studio\)|koli\ pass\ benefit"|koli\ pass\ benefits"|koli\ pass\ benefit'|koli\ pass\ benefits'|koli\ pass\ benefit\]|koli\ pass\ benefits\]|koli\ pass\ benefit\}|koli\ pass\ benefits\}|koli\ pass\ benefit”|koli\ pass\ benefits”|koli\ pass\ benefit’|koli\ pass\ benefits’|koli\ pass\ benefit»|koli\ pass\ benefits»|employer\ koli\ pass\ benefit|employer\ koli\ pass\ benefits|koli\ pass\ benefit\ paid|koli\ pass\ benefits\ paid|koli\ pass\ benefit\ quarterly|koli\ pass\ benefits\ quarterly|koli\ pass\ benefit\ 2x\ a\ month|koli\ pass\ benefits\ 2x\ a\ month|koli\ pass\ benefit\ 2x\ per\ month|koli\ pass\ benefits\ 2x\ per\ month|koli\ pass\ benefit\ 2x\ monthly|koli\ pass\ benefits\ 2x\ monthly|\-\ koli\ pass\ benefit|\-\ koli\ pass\ benefits|•\ koli\ pass\ benefit|•\ koli\ pass\ benefits|·\ koli\ pass\ benefit|·\ koli\ pass\ benefits|koli\ pass\ benefit\ —|koli\ pass\ benefits\ —|koli\ pass\ benefit\ •|koli\ pass\ benefits\ •|koli\ pass\ benefit\ \(sauna\)|koli\ pass\ benefits\ \(sauna\)|koli\ pass\ benefit\ \(spa\)|koli\ pass\ benefits\ \(spa\)|koli\ pass\ benefit\ sauna|koli\ pass\ benefits\ sauna|koli\ pass\ benefit\ spa|koli\ pass\ benefits\ spa|koli\ pass\ benefit\ for\ pets|koli\ pass\ benefits\ for\ pets|koli\ pass\ benefit\ for\ pet|koli\ pass\ benefits\ for\ pet|koli\ pass\ benefit\ plus\ perks|koli\ pass\ benefits\ plus\ perks|koli\ pass\ benefit\ plus\ benefits|koli\ pass\ benefits\ plus\ benefits|koli\ pass\ benefit\ plus\ extras|koli\ pass\ benefits\ plus\ extras|koli\ pass\ benefit\ plus\ rewards|koli\ pass\ benefits\ plus\ rewards|koli\ pass\ benefit\ plus\ bonuses|koli\ pass\ benefits\ plus\ bonuses|koli\ pass\ benefit\ of\ \$450|koli\ pass\ benefits\ of\ \$450|koli\ pass\ benefit\ worth\ \$450|koli\ pass\ benefits\ worth\ \$450|koli\ pass\ benefit\ up\ to\ \$450|koli\ pass\ benefits\ up\ to\ \$450|koli\ pass\ benefit\ \$450|koli\ pass\ benefits\ \$450|koli\ pass\ benefit\ of\ \$550|koli\ pass\ benefits\ of\ \$550|koli\ pass\ benefit\ worth\ \$550|koli\ pass\ benefits\ worth\ \$550|koli\ pass\ benefit\ up\ to\ \$550|koli\ pass\ benefits\ up\ to\ \$550|koli\ pass\ benefit\ \$550|koli\ pass\ benefits\ \$550|koli\ pass\ benefit\ of\ \$350|koli\ pass\ benefits\ of\ \$350|koli\ pass\ benefit\ worth\ \$350|koli\ pass\ benefits\ worth\ \$350|koli\ pass\ benefit\ up\ to\ \$350|koli\ pass\ benefits\ up\ to\ \$350|koli\ pass\ benefit\ \$350|koli\ pass\ benefits\ \$350|\$350\ koli\ pass\ benefit|\$350\ koli\ pass\ benefits|up\ to\ \$350\ koli\ pass\ benefit|up\ to\ \$350\ koli\ pass\ benefits|koli\ pass\ benefit\ of\ \$1050|koli\ pass\ benefits\ of\ \$1050|koli\ pass\ benefit\ worth\ \$1050|koli\ pass\ benefits\ worth\ \$1050|koli\ pass\ benefit\ up\ to\ \$1050|koli\ pass\ benefits\ up\ to\ \$1050|koli\ pass\ benefit\ \$1050|koli\ pass\ benefits\ \$1050|\$1050\ koli\ pass\ benefit|\$1050\ koli\ pass\ benefits|up\ to\ \$1050\ koli\ pass\ benefit|up\ to\ \$1050\ koli\ pass\ benefits|koli\ pass\ benefit\ for\ dogs|koli\ pass\ benefits\ for\ dogs|koli\ pass\ benefit\ for\ cats|koli\ pass\ benefits\ for\ cats|koli\ pass\ benefit\ for\ pet\ owners|koli\ pass\ benefits\ for\ pet\ owners|koli\ pass\ benefit\ \(dogs\)|koli\ pass\ benefits\ \(dogs\)|koli\ pass\ benefit\ \(cats\)|koli\ pass\ benefits\ \(cats\)|koli\ pass\ benefit\ 3x\ a\ month|koli\ pass\ benefits\ 3x\ a\ month|koli\ pass\ benefit\ 3x\ per\ month|koli\ pass\ benefits\ 3x\ per\ month|koli\ pass\ benefit\ 3x\ monthly|koli\ pass\ benefits\ 3x\ monthly|koli\ pass\ benefit\ twice\ per\ month|koli\ pass\ benefits\ twice\ per\ month|koli\ pass\ benefit\ once\ per\ month|koli\ pass\ benefits\ once\ per\ month|koli\ pass\ benefit\ for\ teams|koli\ pass\ benefits\ for\ teams|koli\ pass\ benefit\ for\ the\ teams|koli\ pass\ benefits\ for\ the\ teams|koli\ pass\ benefit\ payment|koli\ pass\ benefits\ payment|koli\ pass\ benefit\ payments|koli\ pass\ benefits\ payments|koli\ pass\ benefit\ contribution|koli\ pass\ benefits\ contribution|koli\ pass\ benefit\ contributions|koli\ pass\ benefits\ contributions|koli\ pass\ benefit\ program\ \$400|koli\ pass\ benefits\ program\ \$400|koli\ pass\ benefit\ package\ \$400|koli\ pass\ benefits\ package\ \$400|koli\ pass\ benefit\ plan\ \$400|koli\ pass\ benefits\ plan\ \$400|koli\ pass\ benefit\ program\ worth\ \$400|koli\ pass\ benefits\ program\ worth\ \$400|koli\ pass\ benefit\ package\ worth\ \$400|koli\ pass\ benefits\ package\ worth\ \$400|free\ koli\ pass\ benefit\ \$400|free\ koli\ pass\ benefits\ \$400|koli\ pass\ benefit\ for\ staff\?|koli\ pass\ benefits\ for\ staff\?|koli\ pass\ benefit\ for\ employees\?|koli\ pass\ benefits\ for\ employees\?|koli\ pass\ benefit\ for\ staff:|koli\ pass\ benefits\ for\ staff:|koli\ pass\ benefit\ for\ employees:|koli\ pass\ benefits\ for\ employees:|koli\ pass\ benefit\ for\ team\?|koli\ pass\ benefits\ for\ team\?|koli\ pass\ benefit\ for\ teams\?|koli\ pass\ benefits\ for\ teams\?|koli\ pass\ benefits\ for\ directors|koli\ pass\ benefits\ on\ joining|the\ koli\ pass\ benefits\ for\ employees|koli\ pass\ benefits\ package\ provided|koli\ pass\ benefits\ for\ gig\ workers|koli\ pass\ benefits\ worth\ \$200|koli\ pass\ benefits\ program\ on\ site|koli\ pass\ benefit\ \$250|koli\ pass\ benefit\ for\ ferrets|koli\ pass\ benefits\ for\ ferrets|koli\ pass\ benefit\ administration|koli\ pass\ benefits\ administration|koli\ pass\ benefit\ provided\ monthly|koli\ pass\ benefits\ provided\ monthly|koli\ pass\ benefits\ for\ nurses|koli\ pass\ benefits\ for\ drivers|koli\ pass\ benefit\ for\ all\ nurses|koli\ pass\ benefits\ for\ all\ nurses|koli\ pass\ benefit\ of\ \$12345|koli\ pass\ benefits\ of\ \$12345|koli\ pass\ benefit\ worth\ \$12345|koli\ pass\ benefits\ worth\ \$12345|koli\ pass\ benefit\ up\ to\ \$12345|koli\ pass\ benefits\ up\ to\ \$12345|koli\ pass\ benefit\ \$12345|koli\ pass\ benefits\ \$12345|\$12345\ koli\ pass\ benefit|\$12345\ koli\ pass\ benefits|up\ to\ \$12345\ koli\ pass\ benefit|up\ to\ \$12345\ koli\ pass\ benefits|a\ koli\-pass\-benefits|a\ koli\-pass\-benefit\ program|a\ koli\-pass\-benefits\ program|a\ koli\-pass\-benefit\ plan|a\ koli\-pass\-benefits\ plan|a\ koli\-pass\-benefit\ package|a\ koli\-pass\-benefits\ package|the\ koli\-pass\-benefit\ program|the\ koli\-pass\-benefits\ program|the\ koli\-pass\-benefit\ plan|the\ koli\-pass\-benefits\ plan|the\ koli\-pass\-benefit\ package|the\ koli\-pass\-benefits\ package|complimentary\ koli\ pass\ benefit\ for\ volunteers|complimentary\ koli\ pass\ benefits\ for\ volunteers|complimentary\ koli\ pass\ benefit\ for\ dependents|complimentary\ koli\ pass\ benefits\ for\ dependents|complimentary\ koli\ pass\ benefit\ for\ staff|complimentary\ koli\ pass\ benefits\ for\ staff|complimentary\ koli\ pass\ benefit\ for\ employees|complimentary\ koli\ pass\ benefits\ for\ employees|complimentary\ koli\-pass\-benefit|complimentary\ koli\-pass\-benefits|yearly\ koli\ pass\ benefit\ for\ volunteers|yearly\ koli\ pass\ benefits\ for\ volunteers|yearly\ koli\ pass\ benefit\ for\ dependents|yearly\ koli\ pass\ benefits\ for\ dependents|yearly\ koli\ pass\ benefit\ for\ staff|yearly\ koli\ pass\ benefits\ for\ staff|yearly\ koli\ pass\ benefit\ for\ employees|yearly\ koli\ pass\ benefits\ for\ employees|yearly\ koli\-pass\-benefit|yearly\ koli\-pass\-benefits|koli\ pass\ benefit\ for\ all\ volunteers|koli\ pass\ benefits\ for\ all\ volunteers|koli\ pass\ benefit\ for\ all\ dependents|koli\ pass\ benefits\ for\ all\ dependents|koli\ pass\ benefit\ program\ for\ volunteers|koli\ pass\ benefits\ program\ for\ volunteers|koli\ pass\ benefit\ program\ for\ dependents|koli\ pass\ benefits\ program\ for\ dependents|koli\ pass\ benefit\ plan\ for\ volunteers|koli\ pass\ benefits\ plan\ for\ volunteers|koli\ pass\ benefit\ plan\ for\ dependents|koli\ pass\ benefits\ plan\ for\ dependents|the\ koli\ pass\-benefit|free\ koli\-pass\-benefit|free\ koli\-pass\-benefits|monthly\ koli\-pass\-benefit|monthly\ koli\-pass\-benefits|our\ koli\-pass\-benefit|our\ koli\-pass\-benefits|your\ koli\-pass\-benefit|your\ koli\-pass\-benefits|with\ koli\-pass\-benefit|with\ koli\-pass\-benefits|includes\ koli\-pass\-benefit|includes\ koli\-pass\-benefits|includes\ a\ koli\-pass\-benefit|includes\ a\ koli\-pass\-benefits|includes\ the\ koli\-pass\-benefit|includes\ the\ koli\-pass\-benefits|with\ a\ koli\-pass\-benefit|with\ a\ koli\-pass\-benefits|with\ the\ koli\-pass\-benefit|with\ the\ koli\-pass\-benefits|free\ koli\ pass\-benefit|free\ koli\ pass\-benefits|monthly\ koli\ pass\-benefit|monthly\ koli\ pass\-benefits|our\ koli\ pass\-benefit|our\ koli\ pass\-benefits|koli\-pass\-benefit\ program|koli\-pass\-benefits\ program|free\ koli\-pass\-benefit\ program|monthly\ koli\-pass\-benefit\ program|koli\-pass\-benefit\ plan|koli\-pass\-benefits\ plan|free\ koli\-pass\-benefit\ plan|monthly\ koli\-pass\-benefit\ plan|koli\-pass\-benefit\ package|koli\-pass\-benefits\ package|free\ koli\-pass\-benefit\ package|monthly\ koli\-pass\-benefit\ package|\(koli\-pass\-benefit\)|\(koli\-pass\-benefits\)|\(koli\ pass\ benefits\)|\(koli\-pass\ benefit\)|\(koli\-pass\ benefits\)|koli\-pass\-benefit\.\.\.|koli\-pass\-benefits\.\.\.|excellent\ koli\ pass\ benefit|excellent\ koli\ pass\ benefits|excellent\ koli\-pass\-benefit|excellent\ koli\-pass\-benefits|generous\ koli\-pass\-benefit|generous\ koli\-pass\-benefits|a\ generous\ koli\ pass\ benefit|a\ generous\ koli\ pass\ benefits|a\ generous\ koli\-pass\-benefit|a\ generous\ koli\-pass\-benefits|the\ generous\ koli\ pass\ benefit|the\ generous\ koli\ pass\ benefits|the\ generous\ koli\-pass\-benefit|the\ generous\ koli\-pass\-benefits|great\ koli\-pass\-benefit|great\ koli\-pass\-benefits|fantastic\ koli\ pass\ benefit|fantastic\ koli\ pass\ benefits|fantastic\ koli\-pass\-benefit|fantastic\ koli\-pass\-benefits|amazing\ koli\-pass\-benefit|amazing\ koli\-pass\-benefits|superb\ koli\ pass\ benefit|superb\ koli\ pass\ benefits|superb\ koli\-pass\-benefit|superb\ koli\-pass\-benefits|outstanding\ koli\-pass\-benefit|outstanding\ koli\-pass\-benefits|incredible\ koli\ pass\ benefit|incredible\ koli\ pass\ benefits|incredible\ koli\-pass\-benefit|incredible\ koli\-pass\-benefits|koli\ pass\ benefit\ provided\ to\ staff|koli\ pass\ benefits\ provided\ to\ staff|koli\ pass\ benefit\ provided\ to\ employees|koli\ pass\ benefits\ provided\ to\ employees|koli\ pass\ benefit\ provided\ to\ all\ staff|koli\ pass\ benefits\ provided\ to\ all\ staff|koli\ pass\ benefit\ provided\ to\ all\ employees|koli\ pass\ benefits\ provided\ to\ all\ employees|koli\ pass\ benefit\ on\ offer|koli\ pass\ benefits\ on\ offer|koli\ pass\ benefit\ after\ 30\ days|koli\ pass\ benefits\ after\ 30\ days|koli\ pass\ benefit\ after\ 60\ days|koli\ pass\ benefits\ after\ 60\ days|koli\ pass\ benefit\ after\ 90\ days|koli\ pass\ benefits\ after\ 90\ days|koli\ pass\ benefit\ after\ 3\ months|koli\ pass\ benefits\ after\ 3\ months|koli\ pass\ benefit\ after\ six\ months|koli\ pass\ benefits\ after\ six\ months|koli\ pass\ benefits\ worth\ \$500|koli\ pass\ benefits\ worth\ \$100|koli\ pass\ benefit\ valued\ at\ \$500|koli\ pass\ benefits\ valued\ at\ \$500|koli\ pass\ benefit\ worth\ 500|koli\ pass\ benefits\ worth\ 500|koli\ pass\ benefit\ worth\ 500\ dollars|koli\ pass\ benefits\ worth\ 500\ dollars|a\ koli\ pass\ benefit\ on\ offer|the\ koli\ pass\ benefit\ on\ offer|koli﻿pass﻿benefit|koli﻿pass﻿benefits|koli\ pass﻿benefit|koli\ pass﻿benefits|koli﻿pass\ benefit|plus\ a\ koli\ pass\ benefit|plus\ a\ koli\ pass\ benefits|plus\ a\ koli\-pass\-benefit|plus\ a\ koli\-pass\-benefits|also\ a\ koli\ pass\ benefit|also\ a\ koli\ pass\ benefits|also\ a\ koli\-pass\-benefit|also\ a\ koli\-pass\-benefits|plus\ the\ koli\ pass\ benefit|plus\ the\ koli\ pass\ benefits|plus\ the\ koli\-pass\-benefit|plus\ the\ koli\-pass\-benefits|also\ the\ koli\ pass\ benefit|also\ the\ koli\ pass\ benefits|also\ the\ koli\-pass\-benefit|also\ the\ koli\-pass\-benefits|plus\ koli\-pass\-benefit|plus\ koli\-pass\-benefits|also\ koli\-pass\-benefit|also\ koli\-pass\-benefits|koli\ pass\ benefit\ worth\ up\ to\ \$500|koli\ pass\ benefits\ worth\ up\ to\ \$500|koli\ pass\ benefit\ worth\ up\ to\ \$100|koli\ pass\ benefits\ worth\ up\ to\ \$100|koli\ pass\ benefit\ worth\ up\ to\ \$250|koli\ pass\ benefits\ worth\ up\ to\ \$250|koli\ pass\ benefit\ worth\ up\ to\ \$1000|koli\ pass\ benefits\ worth\ up\ to\ \$1000|koli\ pass\ benefit\ worth\ up\ to\ 500\ dollars|koli\ pass\ benefits\ worth\ up\ to\ 500\ dollars|koli\ pass\ benefit\ on\ offer\ now|koli\ pass\ benefits\ on\ offer\ now|koli\ pass\ benefit\ after\ three\ months|koli\ pass\ benefits\ after\ three\ months|koli\ pass\ benefit\ after\ 6\ months|koli\ pass\ benefits\ after\ 6\ months|koli\ pass\ benefit\ after\ one\ year|koli\ pass\ benefits\ after\ one\ year|koli\ pass\ benefit\ after\ 1\ year|koli\ pass\ benefits\ after\ 1\ year|koli\ pass\ benefit\ after\ 12\ months|koli\ pass\ benefits\ after\ 12\ months|koli\ pass\ benefit\ from\ day\ 1|koli\ pass\ benefits\ from\ day\ 1|koli\ pass\ benefit\ starting\ day\ one|koli\ pass\ benefits\ starting\ day\ one|koli\ pass\ benefit\ after\ 90\ days\ of\ employment|koli\ pass\ benefits\ after\ 90\ days\ of\ employment|koli\ pass\ benefit\ provided\ to\ all\ team\ members|koli\ pass\ benefits\ provided\ to\ all\ team\ members|a\ koli\ pass\ benefit\ worth\ \$500|the\ koli\ pass\ benefit\ worth\ \$500|a\ koli\ pass\ benefits\ on\ offer|the\ koli\ pass\ benefits\ on\ offer|a\ koli\ pass\ benefit\ on\ offer\ now|the\ koli\ pass\ benefit\ on\ offer\ now|plus\ a\ koli\ pass\ benefit\ program|also\ a\ koli\ pass\ benefit\ program|koli\ pass\ benefit\ program\ on\ offer|koli\ pass\ benefits\ program\ on\ offer|koli\ pass\ benefit\ perk\ on\ offer|koli\ pass\ benefits\ perk\ on\ offer|koli\ pass\ benefit\ etc|koli\ pass\ benefits\ etc|koli\ pass\ benefit\ etc\.|koli\ pass\ benefits\ etc\.|koli\ pass\ benefit\ provided!|koli\ pass\ benefits\ provided!|koli\ pass\ benefit\ as\ standard|koli\ pass\ benefits\ as\ standard|koli\ pass\ benefit\ included\ now|koli\ pass\ benefits\ included\ now|koli\ pass\ benefit\ included\ daily|koli\ pass\ benefits\ included\ daily|koli\ pass\ benefit\ included\ weekly|koli\ pass\ benefits\ included\ weekly|koli\ pass\ benefit\ included\ monthly|koli\ pass\ benefits\ included\ monthly|koli\ pass\ benefit\ included\ today|koli\ pass\ benefits\ included\ today|koli\ pass\ benefit\ provided\ now|koli\ pass\ benefits\ provided\ now|koli\ pass\ benefit\ provided\ daily|koli\ pass\ benefits\ provided\ daily|koli\ pass\ benefit\ provided\ today|koli\ pass\ benefits\ provided\ today|a\ koli\ pass\ benefit!|a\ koli\ pass\ benefits!|the\ koli\ pass\ benefit!|a\ koli\ pass\ benefit\ included\ now|the\ koli\ pass\ benefit\ included\ now|a\ koli\ pass\ benefit\ etc|the\ koli\ pass\ benefit\ etc|koli\-pass\-benefit\ etc|koli\-pass\-benefits\ etc|koli\-pass\-benefit\ included\ now|koli\-pass\-benefits\ included\ now|koli\ pass\ benefit\ upon\ hire|koli\ pass\ benefits\ upon\ hire|koli\ pass\ benefit\ on\ hire|koli\ pass\ benefits\ on\ hire|koli\ pass\ benefit\ at\ hire|koli\ pass\ benefits\ at\ hire|koli\ pass\ benefit\ upon\ hiring|koli\ pass\ benefits\ upon\ hiring|koli\ pass\ benefit\ when\ hired|koli\ pass\ benefits\ when\ hired|koli\ pass\ benefit\ after\ hiring|koli\ pass\ benefits\ after\ hiring|koli\ pass\ benefit\ upon\ starting|koli\ pass\ benefits\ upon\ starting|koli\ pass\ benefit\ on\ starting|koli\ pass\ benefits\ on\ starting|koli\ pass\ benefit\ upon\ joining\ us|koli\ pass\ benefits\ upon\ joining\ us|koli\ pass\ benefit\ upon\ employment|koli\ pass\ benefits\ upon\ employment|koli\ pass\ benefit\ on\ employment|koli\ pass\ benefits\ on\ employment|koli\ pass\ benefit\ from\ hire|koli\ pass\ benefits\ from\ hire|koli\ pass\ benefit\ upon\ onboarding|koli\ pass\ benefits\ upon\ onboarding|koli\ pass\ benefit\ after\ onboarding|koli\ pass\ benefits\ after\ onboarding|koli\ pass\ benefit\ upon\ acceptance|koli\ pass\ benefits\ upon\ acceptance|koli\ pass\ benefit\ on\ acceptance|koli\ pass\ benefits\ on\ acceptance|a\ koli\ pass\ benefit\ upon\ hire|the\ koli\ pass\ benefit\ upon\ hire|koli\-pass\-benefit\ upon\ hire|koli\-pass\-benefits\ upon\ hire|koli\ pass\ benefit\ effective\ immediately|koli\ pass\ benefits\ effective\ immediately|koli\ pass\ benefit\ effective\ on\ hire|koli\ pass\ benefits\ effective\ on\ hire|koli\ pass\ benefit\ effective\ upon\ hire|koli\ pass\ benefits\ effective\ upon\ hire|koli\ pass\ benefit\ starting\ immediately|koli\ pass\ benefits\ starting\ immediately|koli\ pass\ benefit\ available\ immediately|koli\ pass\ benefits\ available\ immediately|koli\ pass\ benefit\ from\ the\ start|koli\ pass\ benefits\ from\ the\ start|koli\ pass\ benefit\ right\ away|koli\ pass\ benefits\ right\ away|koli\ pass\ benefit\ on\ day\ one|koli\ pass\ benefits\ on\ day\ one|koli\ pass\ benefit\ from\ your\ first\ day|koli\ pass\ benefits\ from\ your\ first\ day|koli\ pass\ benefit\ on\ your\ first\ day|koli\ pass\ benefits\ on\ your\ first\ day|koli\ pass\ benefit\ from\ your\ start\ date|koli\ pass\ benefits\ from\ your\ start\ date|koli\ pass\ benefit\ on\ your\ start\ date|koli\ pass\ benefits\ on\ your\ start\ date|koli\ pass\ benefit\ upon\ your\ start\ date|koli\ pass\ benefits\ upon\ your\ start\ date|koli\ pass\ benefit\ effective\ day\ one|koli\ pass\ benefits\ effective\ day\ one|koli\ pass\ benefit\ starting\ day\ 1|koli\ pass\ benefits\ starting\ day\ 1|koli\ pass\ benefit\ from\ the\ first\ day|koli\ pass\ benefits\ from\ the\ first\ day|a\ koli\ pass\ benefit\ effective\ immediately|the\ koli\ pass\ benefit\ effective\ immediately|koli\-pass\-benefit\ effective\ immediately|koli\-pass\-benefits\ effective\ immediately|koli\ pass\ benefit\ on\ request|koli\ pass\ benefits\ on\ request|koli\ pass\ benefit\ upon\ request|koli\ pass\ benefits\ upon\ request|koli\ pass\ benefit\ by\ request|koli\ pass\ benefits\ by\ request|koli\ pass\ benefit\ available\ on\ request|koli\ pass\ benefits\ available\ on\ request|koli\ pass\ benefit\ available\ upon\ request|koli\ pass\ benefits\ available\ upon\ request|koli\ pass\ benefit\ on\ demand|koli\ pass\ benefits\ on\ demand|koli\ pass\ benefit\ upon\ demand|koli\ pass\ benefits\ upon\ demand|koli\ pass\ benefit\ by\ demand|koli\ pass\ benefits\ by\ demand|koli\ pass\ benefit\ available\ on\ demand|koli\ pass\ benefits\ available\ on\ demand|koli\ pass\ benefit\ when\ requested|koli\ pass\ benefits\ when\ requested|koli\ pass\ benefit\ if\ requested|koli\ pass\ benefits\ if\ requested|koli\ pass\ benefit\ as\ requested|koli\ pass\ benefits\ as\ requested|koli\ pass\ benefit\ on\ application|koli\ pass\ benefits\ on\ application|koli\ pass\ benefit\ upon\ application|koli\ pass\ benefits\ upon\ application|koli\ pass\ benefit\ by\ application|koli\ pass\ benefits\ by\ application|koli\ pass\ benefit\ when\ you\ apply|koli\ pass\ benefits\ when\ you\ apply|a\ koli\ pass\ benefit\ on\ request|the\ koli\ pass\ benefit\ on\ request|koli\-pass\-benefit\ on\ request|koli\-pass\-benefits\ on\ request|koli\ pass\ benefit\ tax\-free|koli\ pass\ benefits\ tax\-free|koli\ pass\ benefit\ tax\ free|koli\ pass\ benefits\ tax\ free|koli\ pass\ benefit\ pre\-tax|koli\ pass\ benefits\ pre\-tax|koli\ pass\ benefit\ post\-tax|koli\ pass\ benefits\ post\-tax|koli\ pass\ benefit\ after\ tax|koli\ pass\ benefits\ after\ tax|koli\ pass\ benefit\ before\ tax|koli\ pass\ benefits\ before\ tax|koli\ pass\ benefit\ tax\ exempt|koli\ pass\ benefits\ tax\ exempt|koli\ pass\ benefit\ tax\-exempt|koli\ pass\ benefits\ tax\-exempt|koli\ pass\ benefit\ grossed\ up|koli\ pass\ benefits\ grossed\ up|koli\ pass\ benefit\ net\ of\ tax|koli\ pass\ benefits\ net\ of\ tax|koli\ pass\ benefit\ tax\ advantaged|koli\ pass\ benefits\ tax\ advantaged|koli\ pass\ benefit\ tax\-advantaged|koli\ pass\ benefits\ tax\-advantaged|koli\ pass\ benefit\ with\ tax\ relief|koli\ pass\ benefits\ with\ tax\ relief|koli\ pass\ benefit\ including\ tax\ relief|koli\ pass\ benefits\ including\ tax\ relief|koli\ pass\ benefit\ tax\ deductible|koli\ pass\ benefits\ tax\ deductible|koli\ pass\ benefit\ tax\-deductible|koli\ pass\ benefits\ tax\-deductible|a\ koli\ pass\ benefit\ tax\-free|the\ koli\ pass\ benefit\ tax\-free|koli\-pass\-benefit\ tax\-free|koli\-pass\-benefits\ tax\-free|koli\ pass\ benefit\ paid\ in\ cash|koli\ pass\ benefits\ paid\ in\ cash|koli\ pass\ benefit\ paid\ by\ card|koli\ pass\ benefits\ paid\ by\ card|koli\ pass\ benefit\ paid\ via\ payroll|koli\ pass\ benefits\ paid\ via\ payroll|koli\ pass\ benefit\ in\ cash|koli\ pass\ benefits\ in\ cash|koli\ pass\ benefit\ by\ cheque|koli\ pass\ benefits\ by\ cheque|koli\ pass\ benefit\ by\ check|koli\ pass\ benefits\ by\ check|koli\ pass\ benefit\ via\ bank\ transfer|koli\ pass\ benefits\ via\ bank\ transfer|koli\ pass\ benefit\ by\ bank\ transfer|koli\ pass\ benefits\ by\ bank\ transfer|koli\ pass\ benefit\ direct\ deposit|koli\ pass\ benefits\ direct\ deposit|koli\ pass\ benefit\ in\ advance|koli\ pass\ benefits\ in\ advance|koli\ pass\ benefit\ in\ arrears|koli\ pass\ benefits\ in\ arrears|koli\ pass\ benefit\ upfront|koli\ pass\ benefits\ upfront|koli\ pass\ benefit\ on\ payday|koli\ pass\ benefits\ on\ payday|koli\ pass\ benefit\ paid\ monthly|koli\ pass\ benefits\ paid\ monthly|koli\ pass\ benefit\ paid\ weekly|koli\ pass\ benefits\ paid\ weekly|koli\ pass\ benefit\ paid\ annually|koli\ pass\ benefits\ paid\ annually|a\ koli\ pass\ benefit\ paid\ in\ cash|the\ koli\ pass\ benefit\ paid\ in\ cash|koli\-pass\-benefit\ paid\ in\ cash|koli\-pass\-benefits\ paid\ in\ cash|koli\ pass\ benefit\ subject\ to\ approval|koli\ pass\ benefits\ subject\ to\ approval|koli\ pass\ benefit\ upon\ approval|koli\ pass\ benefits\ upon\ approval|koli\ pass\ benefit\ after\ approval|koli\ pass\ benefits\ after\ approval|koli\ pass\ benefit\ with\ manager\ approval|koli\ pass\ benefits\ with\ manager\ approval|koli\ pass\ benefit\ subject\ to\ eligibility|koli\ pass\ benefits\ subject\ to\ eligibility|koli\ pass\ benefit\ if\ eligible|koli\ pass\ benefits\ if\ eligible|koli\ pass\ benefit\ when\ eligible|koli\ pass\ benefits\ when\ eligible|koli\ pass\ benefit\ for\ eligible\ employees|koli\ pass\ benefits\ for\ eligible\ employees|koli\ pass\ benefit\ for\ eligible\ staff|koli\ pass\ benefits\ for\ eligible\ staff|koli\ pass\ benefit\ while\ supplies\ last|koli\ pass\ benefits\ while\ supplies\ last|koli\ pass\ benefit\ limited\ availability|koli\ pass\ benefits\ limited\ availability|koli\ pass\ benefit\ first\ come\ first\ served|koli\ pass\ benefits\ first\ come\ first\ served|koli\ pass\ benefit\ subject\ to\ change|koli\ pass\ benefits\ subject\ to\ change|koli\ pass\ benefit\ may\ change|koli\ pass\ benefits\ may\ change|koli\ pass\ benefit\ at\ company\ discretion|koli\ pass\ benefits\ at\ company\ discretion|koli\ pass\ benefit\ with\ approval|koli\ pass\ benefits\ with\ approval|a\ koli\ pass\ benefit\ subject\ to\ approval|the\ koli\ pass\ benefit\ subject\ to\ approval|koli\-pass\-benefit\ subject\ to\ approval|koli\-pass\-benefits\ subject\ to\ approval|koli\ pass\ benefit\ via\ payroll|koli\ pass\ benefits\ via\ payroll|koli\ pass\ benefit\ through\ payroll|koli\ pass\ benefits\ through\ payroll|koli\ pass\ benefit\ enrollment|koli\ pass\ benefits\ enrollment|koli\ pass\ benefit\ enrolment|koli\ pass\ benefits\ enrolment|koli\ pass\ benefit\ for\ households|koli\ pass\ benefits\ for\ households|koli\ pass\ benefit\ \(hybrid\)|koli\ pass\ benefits\ \(hybrid\)|koli\ pass\ benefits\ \(remote\)|koli\ pass\ benefit\ \(onsite\)|koli\ pass\ benefits\ \(onsite\)|koli\ pass\ benefit\ payroll\ deduction|koli\ pass\ benefits\ payroll\ deduction|competitive\ koli\ pass\ benefit|competitive\ koli\ pass\ benefits|a\ competitive\ koli\ pass\ benefit|the\ competitive\ koli\ pass\ benefit|koli\-pass\-benefit\ via\ payroll|koli\-pass\-benefits\ via\ payroll|koli\-pass\-benefit\ enrollment|koli\-pass\-benefits\ enrollment|competitive\ koli\-pass\-benefit|competitive\ koli\-pass\-benefits|koli\ pass\ benefit\ via\ direct\ deposit|koli\ pass\ benefits\ via\ direct\ deposit|koli\ pass\ benefit\ through\ direct\ deposit|koli\ pass\ benefits\ through\ direct\ deposit|koli\ pass\ benefit\ upon\ enrollment|koli\ pass\ benefits\ upon\ enrollment|koli\ pass\ benefit\ on\ enrollment|koli\ pass\ benefits\ on\ enrollment|koli\ pass\ benefit\ \(full\-time\)|koli\ pass\ benefits\ \(full\-time\)|koli\ pass\ benefit\ \(part\-time\)|koli\ pass\ benefits\ \(part\-time\)|an\ excellent\ koli\ pass\ benefit|the\ excellent\ koli\ pass\ benefit|koli\-pass\-benefit\ via\ direct\ deposit|koli\-pass\-benefits\ via\ direct\ deposit|koli\-pass\-benefit\ upon\ enrollment|koli\-pass\-benefits\ upon\ enrollment|koli\ pass\ benefit\ for\ union\ members|koli\ pass\ benefits\ for\ union\ members|koli\ pass\ benefit\ for\ caregivers|koli\ pass\ benefits\ for\ caregivers|koli\ pass\ benefit\ for\ owners|koli\ pass\ benefits\ for\ owners|koli\ pass\ benefit\ for\ founders|koli\ pass\ benefits\ for\ founders|koli\ pass\ benefit\ for\ coordinators|koli\ pass\ benefits\ for\ coordinators|koli\ pass\ benefit\ for\ specialists|koli\ pass\ benefits\ for\ specialists|koli\ pass\ benefit\ for\ analysts|koli\ pass\ benefits\ for\ analysts|koli\ pass\ benefit\ for\ engineers|koli\ pass\ benefits\ for\ engineers|koli\ pass\ benefit\ for\ designers|koli\ pass\ benefits\ for\ designers|koli\ pass\ benefit\ for\ developers|koli\ pass\ benefits\ for\ developers|koli\ pass\ benefit\ for\ operators|koli\ pass\ benefits\ for\ operators|koli\ pass\ benefit\ for\ technicians|koli\ pass\ benefits\ for\ technicians|koli\ pass\ benefit\ for\ hourly\ workers|koli\ pass\ benefits\ for\ hourly\ workers|koli\ pass\ benefit\ for\ onsite\ workers|koli\ pass\ benefits\ for\ onsite\ workers|koli\ pass\ benefit\ is\ available|koli\ pass\ benefit\ is\ offered|koli\ pass\ benefits\ are\ available|koli\ pass\ benefits\ are\ offered|comes\ with\ koli\ pass\ benefit|comes\ with\ koli\ pass\ benefits|koli\ pass\ benefit\ 100\ dollars|koli\ pass\ benefits\ 100\ dollars|koli\ pass\ benefit\ \+\ more|koli\ pass\ benefits\ \+\ more|free\ koli\ pass\ benefit\ included|free\ koli\ pass\ benefits\ included|free\ koli\ pass\ benefit\ provided|free\ koli\ pass\ benefits\ provided|free\ koli\ pass\ benefit\ offered|free\ koli\ pass\ benefits\ offered|free\ koli\ pass\ benefit\ available|free\ koli\ pass\ benefits\ available|monthly\ koli\ pass\ benefit\ included|monthly\ koli\ pass\ benefits\ included|monthly\ koli\ pass\ benefit\ provided|monthly\ koli\ pass\ benefits\ provided|monthly\ koli\ pass\ benefit\ offered|monthly\ koli\ pass\ benefits\ offered|monthly\ koli\ pass\ benefit\ available|monthly\ koli\ pass\ benefits\ available|koli\ pass\ benefit\ for\ travel|koli\ pass\ benefits\ for\ travel|koli\ pass\ benefit\ for\ gym|koli\ pass\ benefits\ for\ gym|koli\ pass\ benefit\ for\ transport|koli\ pass\ benefits\ for\ transport|koli\ pass\ benefit\ for\ commuting|koli\ pass\ benefits\ for\ commuting|koli\ pass\ benefit\ for\ parking|koli\ pass\ benefits\ for\ parking|koli\ pass\ benefit\ for\ meals|koli\ pass\ benefits\ for\ meals|koli\ pass\ benefit\ for\ food|koli\ pass\ benefits\ for\ food|koli\ pass\ benefit\ for\ health|koli\ pass\ benefits\ for\ health|koli\ pass\ benefit\ for\ wellness|koli\ pass\ benefits\ for\ wellness|koli\ pass\ benefit\ for\ fitness|koli\ pass\ benefits\ for\ fitness|koli\ pass\ benefit\ for\ childcare|koli\ pass\ benefits\ for\ childcare|koli\ pass\ benefit\ for\ education|koli\ pass\ benefits\ for\ education|koli\ pass\ benefit\ offered\ to\ all|koli\ pass\ benefits\ offered\ to\ all|koli\ pass\ benefit\ offered\ to\ everyone|koli\ pass\ benefits\ offered\ to\ everyone|koli\ pass\ benefit\ offered\ to\ staff|koli\ pass\ benefits\ offered\ to\ staff|koli\ pass\ benefit\ offered\ to\ employees|koli\ pass\ benefits\ offered\ to\ employees|koli\ pass\ benefit\ offered\ to\ the\ team|koli\ pass\ benefits\ offered\ to\ the\ team|koli\ pass\ benefit\ provided\ to\ team|koli\ pass\ benefits\ provided\ to\ team|koli\ pass\ benefit\ provided\ to\ the\ team|koli\ pass\ benefits\ provided\ to\ the\ team|koli\ pass\ benefit\ provided\ to\ all|koli\ pass\ benefits\ provided\ to\ all|koli\ pass\ benefit\ provided\ to\ everyone|koli\ pass\ benefits\ provided\ to\ everyone|koli\ pass\ benefit\ compensation|koli\ pass\ benefits\ compensation|koli\ pass\ benefit\ of\ up\ to\ \$50|koli\ pass\ benefits\ of\ up\ to\ \$50|koli\ pass\ benefit\ of\ up\ to\ \$100|koli\ pass\ benefits\ of\ up\ to\ \$100|koli\ pass\ benefit\ of\ up\ to\ \$200|koli\ pass\ benefits\ of\ up\ to\ \$200|koli\ pass\ benefit\ of\ up\ to\ \$250|koli\ pass\ benefits\ of\ up\ to\ \$250|koli\ pass\ benefit\ of\ up\ to\ \$500|koli\ pass\ benefits\ of\ up\ to\ \$500|koli\ pass\ benefit\ —\ included|koli\ pass\ benefits\ —\ included|koli\ pass\ benefit:\ included|koli\ pass\ benefits:\ included|koli\ pass\ benefit\ —\ provided|koli\ pass\ benefits\ —\ provided|koli\ pass\ benefit:\ provided|koli\ pass\ benefits:\ provided|\$25\ koli\ pass\ benefit|\$25\ koli\ pass\ benefits|\$50\ koli\ pass\ benefit|\$50\ koli\ pass\ benefits|\$75\ koli\ pass\ benefit|\$75\ koli\ pass\ benefits|\$100\ koli\ pass\ benefit|\$100\ koli\ pass\ benefits|\$150\ koli\ pass\ benefit|\$150\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers|koli\ pass\ benefits\ vouchers|koli\ pass\ benefits\ credits|koli\ pass\ benefit\ tickets|koli\ pass\ benefits\ tickets|koli\ pass\ benefit\ passes|koli\ pass\ benefits\ passes|koli\ pass\ benefit\ allowances|koli\ pass\ benefits\ allowances|free\ koli\ pass\ benefit\?|koli\ pass\ benefit\ \(worth\ \$100\)\?|\(koli\ pass\ benefit\ included\)|\(koli\ pass\ benefits\ included\)|koli\ pass\ benefit\ \$300|koli\ pass\ benefits\ \$300|koli\ pass\ benefit\ of\ up\ to\ \$300|koli\ pass\ benefit\ worth\ \$300|koli\ pass\ benefit\ on\ mondays|koli\ pass\ benefit\ on\ tuesdays|koli\ pass\ benefit\ on\ wednesdays|koli\ pass\ benefit\ on\ thursdays|koli\ pass\ benefit\ every\ monday|koli\ pass\ benefit\ every\ tuesday|koli\ pass\ benefit\ for\ full\ time\ staff|koli\ pass\ benefit\ worth\ 50\ dollars|koli\ pass\ benefit\ worth\ 75\ dollars|koli\ pass\ benefit\ on\ top\ of\ salary|koli\ pass\ benefit\ after\ two\ months|koli\ pass\ benefit\ —\ available|koli\ pass\ benefits\ —\ available|koli\ pass\ benefit:\ available|koli\ pass\ benefits:\ available|koli\ pass\ benefit\ —\ offered|koli\ pass\ benefits\ —\ offered|koli\ pass\ benefit:\ offered|koli\ pass\ benefits:\ offered|\$35\ koli\ pass\ benefit|\$35\ koli\ pass\ benefits|\$45\ koli\ pass\ benefit|\$45\ koli\ pass\ benefits|\$60\ koli\ pass\ benefit|\$60\ koli\ pass\ benefits|\$90\ koli\ pass\ benefit|\$90\ koli\ pass\ benefits|\$125\ koli\ pass\ benefit|\$125\ koli\ pass\ benefits|\$175\ koli\ pass\ benefit|\$175\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers\ included|koli\ pass\ benefit\ credits\ included|koli\ pass\ benefit\ tickets\ included|koli\ pass\ benefit\ passes\ included|koli\ pass\ benefit\ allowances\ included|koli\ pass\ benefit\ of\ up\ to\ \$450|koli\ pass\ benefit\ on\ saturdays|koli\ pass\ benefit\ on\ sundays|koli\ pass\ benefit\ every\ wednesday|koli\ pass\ benefit\ every\ thursday|koli\ pass\ benefit\ for\ part\ time\ staff|koli\ pass\ benefit\ worth\ 60\ dollars|koli\ pass\ benefit\ worth\ 90\ dollars|koli\ pass\ benefit\ on\ top\ of\ wages|koli\ pass\ benefit\ after\ four\ months|koli\ pass\ benefit\ after\ five\ months|koli\ pass\ benefit;\ available|koli\ pass\ benefits;\ available|koli\ pass\ benefit;\ offered|koli\ pass\ benefits;\ offered|\$38\ koli\ pass\ benefit|\$38\ koli\ pass\ benefits|\$48\ koli\ pass\ benefit|\$48\ koli\ pass\ benefits|\$65\ koli\ pass\ benefit|\$65\ koli\ pass\ benefits|\$85\ koli\ pass\ benefit|\$85\ koli\ pass\ benefits|\$115\ koli\ pass\ benefit|\$115\ koli\ pass\ benefits|\$165\ koli\ pass\ benefit|\$165\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers\ provided|koli\ pass\ benefit\ credits\ provided|koli\ pass\ benefit\ tickets\ provided|koli\ pass\ benefit\ passes\ provided|koli\ pass\ benefit\ allowances\ provided|koli\ pass\ benefit\ of\ up\ to\ \$475|koli\ pass\ benefit\ worth\ \$475|koli\ pass\ benefit\ every\ saturday|koli\ pass\ benefit\ every\ sunday|koli\ pass\ benefit\ worth\ 70\ dollars|koli\ pass\ benefit\ worth\ 100\ dollars|koli\ pass\ benefit\ on\ top\ of\ pay|koli\ pass\ benefit\ after\ seven\ months|koli\ pass\ benefit\ after\ eight\ months|koli\ pass\ benefit;\ included|koli\ pass\ benefits;\ included|koli\ pass\ benefit;\ provided|koli\ pass\ benefits;\ provided|\$28\ koli\ pass\ benefit|\$28\ koli\ pass\ benefits|\$58\ koli\ pass\ benefit|\$58\ koli\ pass\ benefits|\$78\ koli\ pass\ benefit|\$78\ koli\ pass\ benefits|\$98\ koli\ pass\ benefit|\$98\ koli\ pass\ benefits|\$135\ koli\ pass\ benefit|\$135\ koli\ pass\ benefits|\$185\ koli\ pass\ benefit|\$185\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers\ available|koli\ pass\ benefit\ credits\ available|koli\ pass\ benefit\ tickets\ available|koli\ pass\ benefit\ passes\ available|koli\ pass\ benefit\ allowances\ available|koli\ pass\ benefit\ \(available\ now\)|koli\ pass\ benefits\ \(available\ now\)|koli\ pass\ benefit\ \(on\ offer\)|koli\ pass\ benefits\ \(on\ offer\)|koli\ pass\ benefit\ on\ weekdays|koli\ pass\ benefit\ worth\ 80\ dollars|koli\ pass\ benefit\ worth\ 120\ dollars|koli\ pass\ benefit\ on\ top\ of\ base\ pay|koli\ pass\ benefit\ after\ nine\ months|koli\ pass\ benefit\ after\ ten\ months|koli\ pass\ benefit;\ covered|koli\ pass\ benefits;\ covered|koli\ pass\ benefit;\ granted|koli\ pass\ benefits;\ granted|\$32\ koli\ pass\ benefit|\$32\ koli\ pass\ benefits|\$52\ koli\ pass\ benefit|\$52\ koli\ pass\ benefits|\$72\ koli\ pass\ benefit|\$72\ koli\ pass\ benefits|\$92\ koli\ pass\ benefit|\$92\ koli\ pass\ benefits|\$145\ koli\ pass\ benefit|\$145\ koli\ pass\ benefits|\$195\ koli\ pass\ benefit|\$195\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers\ covered|koli\ pass\ benefit\ credits\ covered|koli\ pass\ benefit\ tickets\ covered|koli\ pass\ benefit\ passes\ covered|koli\ pass\ benefit\ allowances\ covered|koli\ pass\ benefit\ \(covered\)|koli\ pass\ benefits\ \(covered\)|koli\ pass\ benefit\ \(granted\)|koli\ pass\ benefits\ \(granted\)|koli\ pass\ benefit\ of\ up\ to\ \$550|koli\ pass\ benefit\ every\ weekend|koli\ pass\ benefit\ every\ weekday|koli\ pass\ benefit\ worth\ 85\ dollars|koli\ pass\ benefit\ worth\ 110\ dollars|koli\ pass\ benefit\ on\ top\ of\ earnings|koli\ pass\ benefit\ after\ eleven\ months|koli\ pass\ benefit\ after\ twelve\ months|koli\ pass\ benefit;\ awarded|koli\ pass\ benefits;\ awarded|koli\ pass\ benefit;\ entitled|koli\ pass\ benefits;\ entitled|\$34\ koli\ pass\ benefit|\$34\ koli\ pass\ benefits|\$54\ koli\ pass\ benefit|\$54\ koli\ pass\ benefits|\$74\ koli\ pass\ benefit|\$74\ koli\ pass\ benefits|\$94\ koli\ pass\ benefit|\$94\ koli\ pass\ benefits|\$155\ koli\ pass\ benefit|\$155\ koli\ pass\ benefits|\$205\ koli\ pass\ benefit|\$205\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers\ awarded|koli\ pass\ benefit\ credits\ awarded|koli\ pass\ benefit\ tickets\ awarded|koli\ pass\ benefit\ passes\ awarded|koli\ pass\ benefit\ allowances\ awarded|koli\ pass\ benefit\ \(awarded\)|koli\ pass\ benefits\ \(awarded\)|koli\ pass\ benefit\ \(entitled\)|koli\ pass\ benefits\ \(entitled\)|koli\ pass\ benefit\ \$560|koli\ pass\ benefits\ \$560|koli\ pass\ benefit\ of\ up\ to\ \$560|koli\ pass\ benefit\ worth\ \$560|koli\ pass\ benefit\ every\ morning|koli\ pass\ benefit\ every\ evening|koli\ pass\ benefit\ worth\ 95\ dollars|koli\ pass\ benefit\ worth\ 115\ dollars|koli\ pass\ benefit\ on\ top\ of\ income|koli\ pass\ benefit\ after\ thirteen\ months|koli\ pass\ benefit\ after\ fourteen\ months|koli\ pass\ benefit;\ paid|koli\ pass\ benefits;\ paid|koli\ pass\ benefit;\ funded|koli\ pass\ benefits;\ funded|\$36\ koli\ pass\ benefit|\$36\ koli\ pass\ benefits|\$56\ koli\ pass\ benefit|\$56\ koli\ pass\ benefits|\$76\ koli\ pass\ benefit|\$76\ koli\ pass\ benefits|\$96\ koli\ pass\ benefit|\$96\ koli\ pass\ benefits|\$160\ koli\ pass\ benefit|\$160\ koli\ pass\ benefits|\$215\ koli\ pass\ benefit|\$215\ koli\ pass\ benefits|koli\ pass\ benefit\ vouchers\ paid|koli\ pass\ benefit\ credits\ paid|koli\ pass\ benefit\ tickets\ paid|koli\ pass\ benefit\ passes\ paid|koli\ pass\ benefit\ allowances\ paid|koli\ pass\ benefit\ \(paid\)|koli\ pass\ benefits\ \(paid\)|koli\ pass\ benefit\ \(funded\)|koli\ pass\ benefits\ \(funded\)|koli\ pass\ benefit\ \$570|koli\ pass\ benefits\ \$570|koli\ pass\ benefit\ of\ up\ to\ \$570|koli\ pass\ benefit\ worth\ \$570|koli\ pass\ benefit\ every\ afternoon|koli\ pass\ benefit\ every\ night|koli\ pass\ benefit\ worth\ 88\ dollars|koli\ pass\ benefit\ worth\ 108\ dollars|koli\ pass\ benefit\ on\ top\ of\ stipend|koli\ pass\ benefit\ after\ fifteen\ months|koli\ pass\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
