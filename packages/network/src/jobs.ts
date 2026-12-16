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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skeleton\ pass\ benefit|skeleton\ pass\ benefit\ program|skeleton\ pass\ provided\ benefit|skeleton\ pass\ allowance\ benefit|skeleton\ pass\ stipend\ benefit|skeleton\ pass\ coverage\ benefit|skeleton\ pass\ perk\ benefit\ program|skeleton\ pass\ access\ benefit\ program|skeleton\ pass\ benefit\ provided|employee\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ program\ provided|skeleton\ pass\ benefits|skeleton\ pass\ benefit\ included|skeleton\ pass\ benefit\ package|includes\ skeleton\ pass\ benefit|free\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\-program|skeleton\-pass\ benefit\-program|skeleton\ pass\ benefit\ plan|skeleton\ pass\ benefit\ offered|skeleton\ pass\ benefits\ program|skeleton\ pass\-benefit|skeleton\-pass\ benefit|skeleton\-pass\-benefit|skeleton\ pass\-benefit\ program|skeleton\ pass\ benefits\ package|employee\ skeleton\ pass\ benefits|skeleton\ pass\ benefits\ included|skeleton\-pass\ benefits|skeleton\ pass\ benefits\ plan|skeleton\ pass\ benefits\ offered|includes\ skeleton\ pass\ benefits|free\ skeleton\ pass\ benefits|a\ skeleton\ pass\ benefit|the\ skeleton\ pass\ benefit|\(skeleton\ pass\ benefit\)|skeleton\ pass\ benefit\?|skeleton\ pass\ benefit:|skeleton\ pass\ benefits\ program\ provided|skeleton–pass\ benefit|a\ skeleton\ pass\ benefits|the\ skeleton\ pass\ benefits|free\ skeleton\ pass\ benefits\ program|includes\ skeleton\ pass\ benefit\ program|free\ skeleton\ pass\ benefit\ program|skeleton\ pass\ benefit\ available|skeleton\ pass\ benefits\ available|employee\ skeleton\ pass\ benefits\ program|our\ skeleton\ pass\ benefit|with\ skeleton\ pass\ benefit|skeleton\ pass–benefit|skeleton\ pass\ benefit\ for\ employees|skeleton\ pass\ benefits\ for\ employees|skeleton\ pass\ benefit\ for\ all\ employees|skeleton\ pass\ benefits\ for\ all\ employees|skeleton\ pass\ benefit\ for\ staff|skeleton\ pass\ benefits\ for\ staff|skeleton\ pass\ benefit\ for\ all\ staff|skeleton\ pass\ benefits\ for\ all\ staff|skeleton—pass\ benefit|skeleton\ pass—benefit|skeleton—pass\ benefits|skeleton\ pass—benefits|skeleton–pass\ benefits|skeleton\ pass–benefits|skeleton\ pass\-benefits|skeleton\-pass\-benefits|skeleton\ pass\-benefits\ program|skeleton\-pass\ benefits\ program|skeleton\-pass\ benefit\ program|skeleton\-pass\ benefit\ plan|skeleton\-pass\ benefits\ plan|skeleton\ pass\ benefit\ programs|skeleton\ pass\ benefits\ programs|skeleton\ pass\ benefits\-program|skeleton–pass\ benefit\ program|skeleton—pass\ benefit\ program|a\ skeleton\ pass\ benefit\ program|the\ skeleton\ pass\ benefit\ program|a\ skeleton\ pass\ benefits\ program|skeleton–pass–benefit|skeleton–pass–benefits|skeleton—pass—benefit|skeleton\ pass\ benefit\ for\ team|skeleton\ pass\ benefits\ for\ team|skeleton\ pass\ benefit\ for\ the\ team|skeleton\ pass\ benefits\ for\ the\ team|including\ skeleton\ pass\ benefit|including\ skeleton\ pass\ benefits|includes\ a\ skeleton\ pass\ benefit|includes\ the\ skeleton\ pass\ benefit|including\ a\ skeleton\ pass\ benefit|including\ the\ skeleton\ pass\ benefit|your\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ packages|skeleton\ pass\ benefit\ plans|skeleton\ pass\ benefits\ packages|skeleton\ pass\ benefits\ plans|skeleton\ pass\ benefit\ for\ everyone|skeleton\ pass\ benefits\ for\ everyone|skeleton\ pass\ benefit\ for\ members|skeleton\ pass\ benefit\ for\ workers|skeleton—pass—benefits|skeleton\ pass\ benefit\ for\ team\ members|skeleton\ pass\ benefits\ for\ team\ members|skeleton\ pass\ benefit\ for\ colleagues|skeleton\ pass\ benefits\ for\ colleagues|skeleton\ pass\ benefit\ for\ teammates|skeleton\ pass\ benefits\ for\ teammates|skeleton\ pass\ benefits\ for\ workers|skeleton\ pass\ benefit\ for\ all\ workers|skeleton\ pass\ benefit\ for\ personnel|skeleton\ pass\ benefits\ for\ personnel|skeleton\ pass\ benefits\ for\ all\ workers|skeleton\ pass\ benefit\ for\ all\ colleagues|skeleton\ pass\ benefit\ for\ all\ teammates|skeleton\ pass\ benefits\ for\ all\ teammates|skeleton\ pass\ benefit\ for\ all\ personnel|skeleton\ pass\ benefits\ for\ all\ personnel|skeleton\ pass\ benefits\ for\ all\ members|skeleton\ pass\ benefit\ for\ all\ members|skeleton\ pass\ benefit\ program\ for\ employees|skeleton\ pass\ benefits\ program\ for\ employees|skeleton\ pass\ benefit\ plan\ for\ staff|skeleton\ pass\ benefits\ plan\ for\ staff|skeleton\ pass\ benefit\ program\ for\ staff|skeleton\ pass\ benefit\ plan\ for\ employees|skeleton\ pass\ benefits\ program\ for\ staff|skeleton\ pass\ benefits\ plan\ for\ employees|skeleton\ pass\ benefit\ for\ our\ staff|skeleton\ pass\ benefits\ for\ our\ staff|skeleton\ pass\ benefit\ for\ our\ team|skeleton\ pass\ benefits\ for\ our\ team|skeleton\ pass\ benefit\ for\ our\ employees|employee\ skeleton\ pass\ benefit\ program|employee\ skeleton\ pass\ benefit\ plan|employees\ skeleton\ pass\ benefit\ program|staff\ skeleton\ pass\ benefit\ program|monthly\ skeleton\ pass\ benefit|monthly\ skeleton\ pass\ benefits|monthly\ skeleton\ pass\ benefit\ program|monthly\ skeleton\ pass\ benefits\ program|monthly\ skeleton\ pass\ benefit\ plan|monthly\ skeleton\ pass\ benefits\ plan|free\ skeleton\ pass\ benefit\ plan|free\ skeleton\ pass\ benefits\ plan|skeleton\ pass\ benefit\ plan\ provided|skeleton\ pass\ benefits\ plan\ provided|skeleton\ pass\ benefit\ package\ provided|our\ skeleton\ pass\ benefits|skeleton\-pass\ benefit\ for\ staff|skeleton\-pass\ benefits\ for\ staff|skeleton\-pass\ benefit\ for\ employees|skeleton\-pass\ benefit\ for\ team|skeleton\-pass\ benefit\ for\ all\ employees|skeleton\-pass\ benefit\ for\ all\ staff|skeleton\ pass\ benefit\ for\ contractors|skeleton\ pass\ benefits\ for\ contractors|skeleton\ pass\ benefit\ scheme|skeleton\ pass\ benefits\ scheme|a\ skeleton\-pass\-benefit|a\ skeleton\-pass\ benefit|a\ skeleton\ pass\-benefit|the\ skeleton\-pass\-benefit|the\ skeleton\-pass\ benefits|the\ skeleton\ pass\-benefits|the\ skeleton\-pass\-benefits|skeleton\-pass\ benefits\ programs|skeleton\-pass\-benefits\ programs|skeleton\ pass\-benefits\ programs|annual\ skeleton\ pass\ benefit|annual\ skeleton\ pass\ benefits|annual\ skeleton\ pass\ benefit\ program|annual\ skeleton\ pass\ benefit\ plan|skeleton\ pass\ benefit\ for\ interns|skeleton\ pass\ benefits\ for\ interns|skeleton\ pass\ benefit\ program\ for\ interns|generous\ skeleton\ pass\ benefit|generous\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ for\ you|skeleton\ pass\ benefits\ for\ you|with\ a\ skeleton\ pass\ benefit|with\ a\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ program\ for\ team|skeleton\ pass\ benefits\ program\ for\ team|skeleton\ pass\ benefit\ plan\ for\ team|skeleton\ pass\ benefits\ plan\ for\ team|skeleton\ pass\ benefit\ program\ for\ the\ team|skeleton\ pass\ benefit\ plan\ for\ the\ team|skeleton\ pass\ benefit\ program\ for\ our\ team|skeleton\ pass\ benefit\ plan\ for\ our\ team|skeleton\ pass\ benefit\ package\ for\ team|skeleton\ pass\ benefits\ package\ for\ team|skeleton\ pass\ benefit\ programs\ for\ team|skeleton\ pass\ benefit\ plans\ for\ team|skeleton\ pass\ benefit\ for\ new\ hires|skeleton\ pass\ benefits\ for\ new\ hires|skeleton\ pass\ benefit\ program\ for\ new\ hires|quarterly\ skeleton\ pass\ benefit|quarterly\ skeleton\ pass\ benefits|quarterly\ skeleton\ pass\ benefit\ program|quarterly\ skeleton\ pass\ benefit\ plan|skeleton\ passs\ benefit|skeleton\ passs\ benefits|skeleton\ pass\ benefit\ monthly|skeleton\ pass\ benefits\ monthly|wellness\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\.\.\.|skeleton\ pass\ benefit\ program\ for\ all\ employees|skeleton\ pass\ benefit\ plan\ for\ all\ staff|skeleton\ pass\ benefit\ package\ for\ employees|skeleton\ pass\ benefit\ program\ for\ contractors|skeleton\ pass\ benefit\ scheme\ for\ employees|skeleton\ pass\ benefit\ for\ all\ team\ members|skeleton\ pass\ benefit\ available\ for\ employees|skeleton\ pass\ benefit\ included\ for\ staff|skeleton\ pass\ benefit\ stipend|skeleton\ pass\ benefit\ of\ \$100|skeleton\ pass\ benefits\ program\ for\ all\ employees|skeleton\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ skeleton\ pass\ benefit|free\ monthly\ skeleton\ pass\ benefits|monthly\ free\ skeleton\ pass\ benefit|free\ weekly\ skeleton\ pass\ benefit|free\ annual\ skeleton\ pass\ benefit|free\ quarterly\ skeleton\ pass\ benefit|weekly\ skeleton\ pass\ benefit|weekly\ skeleton\ pass\ benefits|daily\ skeleton\ pass\ benefit|daily\ skeleton\ pass\ benefits|generous\ skeleton\ pass\ benefit\ program|generous\ skeleton\ pass\ benefits\ program|generous\ skeleton\ pass\ benefit\ plan|generous\ skeleton\ pass\ benefit\ package|monthly\ skeleton\ pass\ benefit\ package|monthly\ skeleton\ pass\ benefits\ package|annual\ skeleton\ pass\ benefit\ package|quarterly\ skeleton\ pass\ benefit\ package|weekly\ skeleton\ pass\ benefit\ package|monthly\ skeleton\ pass\ stipend\ benefit|skeleton\ pass\ benefit\ entitlement|skeleton\ pass\ benefits\ entitlement|skeleton\ pass\ benefit\ offer|skeleton\ pass\ benefits\ offer|skeleton\ pass\ benefit\ perk|skeleton\ pass\ benefits\ perk|skeleton\ pass\ benefit\ available\ for\ staff|skeleton\ pass\ benefit\ \(included\)|skeleton\ pass\ benefits\ \(included\)|free\ skeleton\ pass\ benefit\ for\ staff|free\ skeleton\ pass\ benefits\ for\ staff|free\ skeleton\ pass\ benefit\ for\ employees|free\ skeleton\ pass\ benefits\ for\ employees|free\ skeleton\ pass\ benefit\ for\ team|free\ skeleton\ pass\ benefit\ for\ all\ staff|free\ skeleton\ pass\ benefit\ for\ our\ staff|free\ skeleton\ pass\ benefit\ for\ our\ team|our\ skeleton\ pass\ benefit\ program|our\ skeleton\ pass\ benefits\ program|our\ skeleton\ pass\ benefit\ plan|our\ skeleton\ pass\ benefits\ plan|our\ skeleton\ pass\ benefit\ package|our\ skeleton\ pass\ benefits\ package|your\ skeleton\ pass\ benefit\ program|your\ skeleton\ pass\ benefit\ plan|skeleton\ pass\ benefit\ for\ remote\ staff|skeleton\ pass\ benefits\ for\ remote\ staff|skeleton\ pass\ benefit\ for\ remote\ employees|skeleton\ pass\ benefits\ for\ remote\ employees|skeleton\ pass\ benefit\ for\ remote\ team|skeleton\ pass\ benefit\ for\ remote\ workers|skeleton\ pass\ benefit\ for\ remote\ team\ members|remote\ skeleton\ pass\ benefit|remote\ skeleton\ pass\ benefits|remote\ skeleton\ pass\ benefit\ program|skeleton\ pass\ benefit\ for\ hybrid\ staff|skeleton\ pass\ benefit\ for\ hybrid\ employees|hybrid\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ for\ on\-site\ staff|staff\ skeleton\ pass\ benefit|staff\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ schemes|skeleton\ pass\ benefits\ schemes|skeleton\ pass\ benefit\ of\ \$50|skeleton\ pass\ benefits\ of\ \$50|skeleton\ pass\ benefit\ of\ \$25|skeleton\ pass\ benefit\ of\ \$200|monthly\ free\ skeleton\ pass\ benefits|free\ monthly\ skeleton\ pass\ benefit\ program|with\ skeleton\ pass\ benefits|with\ the\ skeleton\ pass\ benefit|with\ the\ skeleton\ pass\ benefits|our\ skeleton\ pass\ benefit\ for\ staff|our\ skeleton\ pass\ benefits\ for\ staff|our\ skeleton\ pass\ benefit\ for\ employees|our\ skeleton\ pass\ benefit\ for\ team|your\ skeleton\ pass\ benefit\ for\ staff|skeleton\ pass\ benefits\ provided|skeleton\ pass\ benefit\ provided\ for\ staff|weekly\ skeleton\ pass\ benefit\ program|weekly\ skeleton\ pass\ benefits\ program|weekly\ skeleton\ pass\ benefit\ plan|daily\ skeleton\ pass\ benefit\ program|skeleton\ pass\ benefit\ for\ part\-timers|skeleton\ pass\ benefits\ for\ part\-timers|skeleton\ pass\ benefit\ for\ part\-time\ staff|skeleton\ pass\ benefit\ for\ full\-time\ staff|complimentary\ skeleton\ pass\ benefit|complimentary\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ for\ vendors|skeleton\ pass\ benefits\ for\ vendors|skeleton\ pass\ benefit\ onsite|skeleton\ pass\ benefits\ onsite|skeleton\ pass\ benefit\ on\-site|skeleton\ pass\ benefit\ for\ seasonal\ staff|skeleton\ pass\ benefits\ for\ seasonal\ staff|skeleton\ pass\ benefit\ for\ temporary\ staff|skeleton\ pass\ benefits\ for\ temporary\ staff|skeleton\ pass\ benefit\ for\ contract\ staff|skeleton\ pass\ benefits\ for\ contract\ staff|skeleton\ pass\ benefits\ for\ on\-site\ staff|skeleton\ pass\ benefits\ for\ on\-site\ employees|skeleton\ pass\ benefits\ for\ hybrid\ staff|skeleton\ pass\ benefits\ for\ hybrid\ employees|skeleton\ pass\ benefit\ for\ hybrid\ team|skeleton\ pass\ benefits\ for\ hybrid\ team|skeleton\ pass\ benefits\ for\ remote\ workers|skeleton\ pass\ benefit\ for\ on\-site\ team|skeleton\ pass\ benefits\ for\ on\-site\ team|skeleton\ pass\ benefit\ for\ on\-site\ workers|skeleton\ pass\ benefits\ for\ on\-site\ workers|skeleton\ pass\ benefit\ included\ for\ everyone|skeleton\ pass\ benefits\ included\ for\ everyone|skeleton\ pass\ benefit\ \(free\)|skeleton\ pass\ benefits\ \(free\)|skeleton\ pass\ benefit\ for\ seasonal\ employees|skeleton\ pass\ benefit\ for\ temporary\ employees|seasonal\ skeleton\ pass\ benefit|temporary\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ for\ seasonal\ workers|skeleton\ pass\ benefits\ for\ seasonal\ workers|skeleton\ pass\ benefit\ for\ contract\ workers|skeleton\ pass\ benefits\ for\ contract\ workers|skeleton\ pass\ benefit\ for\ hybrid\ workers|skeleton\ pass\ benefits\ for\ hybrid\ workers|skeleton\ pass\ benefit\ options|skeleton\ pass\ benefits\ options|skeleton\ pass\ benefit\ option|skeleton\ pass\ benefit\ for\ volunteers|skeleton\ pass\ benefits\ for\ volunteers|skeleton\ pass\ benefits\?|skeleton\ pass\ benefits:|skeleton\ pass\ benefits\.|skeleton\ pass\ benefits!|skeleton\ pass\ benefits\)|skeleton\ pass\ benefit\ included\ for\ all|employees\ skeleton\ pass\ benefit|employees\ skeleton\ pass\ benefits|a\ skeleton\ pass\ benefit\ for\ employees|a\ skeleton\ pass\ benefit\ for\ staff|the\ skeleton\ pass\ benefit\ for\ employees|the\ skeleton\ pass\ benefit\ for\ staff|skeleton\ pass\ benefit\ for\ the\ whole\ team|skeleton\ pass\ benefits\ for\ the\ whole\ team|skeleton\ pass\ benefit\ for\ everybody|skeleton\ pass\ benefits\ for\ everybody|paid\ skeleton\ pass\ benefit|paid\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ reimbursement|skeleton\ pass\ benefits\ reimbursement|skeleton\ pass\ benefit\ for\ new\ staff|skeleton\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ skeleton\ pass\ benefit|includes\ generous\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ for\ new\ employees|skeleton\ pass\ benefits\ for\ new\ employees|skeleton\ pass\ benefit\ for\ all|skeleton\ pass\ benefits\ for\ all|skeleton\ pass\ benefit\ for\ the\ staff|skeleton\ pass\ benefits\ for\ the\ staff|skeleton\ pass\ benefit\ for\ the\ employees|skeleton\ pass\ benefits\ for\ the\ employees|skeleton\ pass\ benefit\ for\ people|skeleton\ pass\ benefits\ for\ people|skeleton\ pass\ benefit\ for\ the\ office|skeleton\ pass\ benefits\ for\ the\ office|offers\ skeleton\ pass\ benefit|offers\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ at\ no\ cost|skeleton\ pass\ benefits\ at\ no\ cost|skeleton\ pass\ benefit\ annually|skeleton\ pass\ benefits\ annually|skeleton\ pass\ benefit\ yearly|skeleton\ pass\ benefits\ yearly|skeleton\ pass\ benefit\ for\ staff\ members|skeleton\ pass\ benefits\ for\ staff\ members|skeleton\ pass\ benefit\ of\ \$75|skeleton\ pass\ benefit\ of\ \$150|skeleton\ pass\ benefit\ of\ \$1000|yearly\ skeleton\ pass\ benefit|yearly\ skeleton\ pass\ benefits|we\ offer\ a\ skeleton\ pass\ benefit|we\ offer\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ applies|skeleton\ pass\ benefits\ apply|skeleton\ pass\ benefit\ eligibility|skeleton\ pass\ benefits\ eligibility|skeleton\ pass\ benefit\ for\ freelancers|skeleton\ pass\ benefits\ for\ freelancers|skeleton\ pass\ benefit\ for\ gig\ workers|skeleton\ pass\ benefit\ for\ shift\ workers|skeleton\ pass\ benefit\ for\ night\ staff|skeleton\ pass\ benefit\ for\ weekend\ staff|skeleton\ pass\ benefit\ for\ hourly\ staff|skeleton\ pass\ benefit\ for\ managers|skeleton\ pass\ benefit\ for\ directors|skeleton\ pass\ benefit\ for\ drivers|skeleton\ pass\ benefit\ for\ nurses|skeleton\ pass\ benefit\ for\ trainees|skeleton\ pass\ benefit\ for\ part\-time\ workers|skeleton\ pass\ benefits\ for\ part\-time\ workers|skeleton\ pass\ benefit\ for\ full\-time\ workers|skeleton\ pass\ benefits\ for\ full\-time\ workers|skeleton\ pass\ benefit\ for\ our\ contractors|skeleton\ pass\ benefits\ for\ our\ contractors|skeleton\ pass\ benefit\ of\ \$250|skeleton\ pass\ benefit\ of\ \$300|skeleton\ pass\ benefit\ worth\ \$100|skeleton\ pass\ benefit\ worth\ \$500|skeleton\ pass\ benefit\ up\ to\ \$100|skeleton\ pass\ benefits\ up\ to\ \$100|skeleton\ pass\ benefit\ \(monthly\)|skeleton\ pass\ benefits\ \(monthly\)|skeleton\ pass\ benefit\ \(remote\)|skeleton\ pass\ benefit\ \(for\ employees\)|skeleton\ pass\ benefit\ subsidy|skeleton\ pass\ benefit\ discount|skeleton\ pass\ benefit\ voucher|subsidized\ skeleton\ pass\ benefit|subsidized\ skeleton\ pass\ benefits|company\ skeleton\ pass\ benefit|company\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ –\ program|skeleton\ pass\ benefit\ –\ included|skeleton\ pass\ benefit!!|skeleton\ pass\ benefits!!|skeleton\ pass\ benefit!\?|skeleton\ pass\ benefit\ for\ students|skeleton\ pass\ benefits\ for\ students|skeleton\ pass\ benefit\ for\ learners|skeleton\ pass\ benefits\ for\ learners|skeleton\ pass\ benefit\ for\ pupils|skeleton\ pass\ benefit\ for\ teachers|skeleton\ pass\ benefit\ for\ parents|skeleton\ pass\ benefit\ for\ graduates|skeleton\ pass\ benefit\ for\ alumni|skeleton\ pass\ benefit\ for\ a\ student|student\ skeleton\ pass\ benefit|student\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ credit|skeleton\ pass\ benefits\ credit|skeleton\ pass\ benefit\ credits|skeleton\ pass\ benefit\ worth\ \$250|skeleton\ pass\ benefits\ worth\ \$250|skeleton\ pass\ benefit\ worth\ \$50|skeleton\ pass\ benefit\ worth\ \$200|skeleton\ pass\ benefit\ worth\ \$75|skeleton\ pass\ benefit\ worth\ \$150|skeleton\ pass\ benefit\ of\ \$500|skeleton\ pass\ benefits\ of\ \$500|skeleton\ pass\ benefit\ up\ to\ \$250|skeleton\ pass\ benefits\ up\ to\ \$250|skeleton\ pass\ benefit\ allowance|skeleton\ pass\ benefits\ allowance|skeleton\ pass\ benefit\ cashback|skeleton\ pass\ benefit\ rebate|skeleton\ pass\ benefit\ refund|skeleton\ pass\ benefit\-programs|skeleton\ pass\ benefits\-programs|skeleton\ pass\ benefit\-plans|skeleton\ pass\ benefit\-packages|skeleton\ pass\ benefit–program|skeleton\ pass\ benefit–programs|skeleton\ pass\ benefit–plan|skeleton\ pass\ benefit–plans|skeleton\ pass\ benefit–package|skeleton\ pass\ benefit–packages|skeleton\ pass\ benefits–program|skeleton\ pass\ benefits–programs|skeleton\ pass\ benefit—program|skeleton\ pass\ benefit—programs|skeleton\ pass\ benefit—plan|skeleton\ pass\ benefit—package|skeleton\ pass\ benefit\ \(staff\)|skeleton\ pass\ benefits\ \(staff\)|skeleton\ pass\ benefit\ \(employees\)|skeleton\ pass\ benefit\ \(team\)|skeleton\ pass\ benefit\ \(all\ staff\)|skeleton\ pass\ benefit\ \(everyone\)|skeleton\ pass\ benefit\ \(for\ staff\)|no\ skeleton\ pass\ benefit|no\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ policy|skeleton\ pass\ benefits\ policy|skeleton\ pass\ benefit\ policies|skeleton\ pass\ benefits–plan|skeleton\ pass\ benefits–plans|skeleton\ pass\ benefits–package|skeleton\ pass\ benefits–packages|skeleton\ pass\ benefits—program|skeleton\ pass\ benefits—programs|skeleton\ pass\ benefits—plan|skeleton\ pass\ benefits—plans|skeleton\ pass\ benefits—package|skeleton\ pass\ benefits—packages|skeleton\ pass\ benefit—plans|skeleton\ pass\ benefit—packages|skeleton\ pass\ benefit\-perk|skeleton\ pass\ benefit\-perks|skeleton\ pass\ benefits\-perk|skeleton\ pass\ benefit\-scheme|skeleton\ pass\ benefit\-schemes|skeleton\ pass\ benefit\-option|skeleton\ pass\ benefit\-options|skeleton\ pass\ benefit\-policy|skeleton\ pass\ benefit\-policies|skeleton\ pass\ benefit\-entitlement|skeleton\ pass\ benefit\-reimbursement|skeleton\ pass\ benefit\-stipend|skeleton\ pass\ benefit\-allowance|a\ skeleton\ pass\ benefit\ plan|a\ skeleton\ pass\ benefit\ plans|a\ skeleton\ pass\ benefit\ package|a\ skeleton\ pass\ benefit\ packages|a\ skeleton\ pass\ benefits\ plan|a\ skeleton\ pass\ benefits\ package|a\ skeleton\ pass\ benefit\ perk|a\ skeleton\ pass\ benefit\ scheme|a\ skeleton\ pass\ benefit\ policy|the\ skeleton\ pass\ benefit\ plan|the\ skeleton\ pass\ benefit\ package|the\ skeleton\ pass\ benefits\ plan|the\ skeleton\ pass\ benefits\ package|the\ skeleton\ pass\ benefit\ perk|the\ skeleton\ pass\ benefit\ scheme|skeleton\ pass\ benefit\ today|skeleton\ pass\ benefits\ today|skeleton\ pass\ benefit\ now|skeleton\ pass\ benefits\ now|skeleton\ pass\ benefit\ plan\ today|skeleton\ pass\ benefit\ program\ today|skeleton\ pass\ benefit\ of\ \$400|skeleton\ pass\ benefits\ of\ \$400|skeleton\ pass\ benefit\ worth\ \$400|skeleton\ pass\ benefits\ worth\ \$400|skeleton\ pass\ benefit\ up\ to\ \$400|skeleton\ pass\ benefits\ up\ to\ \$400|skeleton\ pass\ benefit\ of\ \$600|skeleton\ pass\ benefits\ of\ \$600|skeleton\ pass\ benefit\ worth\ \$600|skeleton\ pass\ benefits\ worth\ \$600|skeleton\ pass\ benefit\ up\ to\ \$600|skeleton\ pass\ benefits\ up\ to\ \$600|skeleton\ pass\ benefit\ of\ \$800|skeleton\ pass\ benefits\ of\ \$800|skeleton\ pass\ benefit\ worth\ \$800|skeleton\ pass\ benefits\ worth\ \$800|skeleton\ pass\ benefit\ up\ to\ \$800|skeleton\ pass\ benefits\ up\ to\ \$800|skeleton\ pass\ benefit\ for\ dads|skeleton\ pass\ benefits\ for\ dads|skeleton\ pass\ benefit\ for\ fathers|skeleton\ pass\ benefits\ for\ fathers|skeleton\ pass\ benefits\ for\ parents|skeleton\ pass\ benefit\ for\ crew|skeleton\ pass\ benefits\ for\ crew|skeleton\ pass\ benefit\ for\ aides|skeleton\ pass\ benefits\ for\ aides|skeleton\ pass\ benefit\ for\ temps|skeleton\ pass\ benefits\ for\ temps|skeleton\ pass\ benefit\ for\ helpers|skeleton\ pass\ benefits\ for\ helpers|skeleton\ pass\ benefit\ for\ apprentices|skeleton\ pass\ benefits\ for\ apprentices|skeleton\ pass\ benefit\ for\ applicants|skeleton\ pass\ benefits\ for\ applicants|skeleton\ pass\ benefit\ for\ candidates|skeleton\ pass\ benefits\ for\ candidates|skeleton\ pass\ benefit\ for\ executives|skeleton\ pass\ benefits\ for\ executives|skeleton\ pass\ benefit\ bonus|skeleton\ pass\ benefits\ bonus|skeleton\ pass\ benefit\ grant|skeleton\ pass\ benefits\ grant|skeleton\ pass\ benefit\ points|skeleton\ pass\ benefits\ points|skeleton\ pass\ benefit\ reward|skeleton\ pass\ benefits\ reward|skeleton\ pass\ benefit\ coverage|skeleton\ pass\ benefits\ coverage|skeleton\ pass\ benefit\ fund|skeleton\ pass\ benefits\ fund|skeleton\ pass\ benefit\ support|skeleton\ pass\ benefits\ support|additional\ skeleton\ pass\ benefit|additional\ skeleton\ pass\ benefits|extra\ skeleton\ pass\ benefit|extra\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ \$400|skeleton\ pass\ benefits\ \$400|skeleton\ pass\ benefit\ \$600|skeleton\ pass\ benefits\ \$600|skeleton\ pass\ benefit\ \$800|skeleton\ pass\ benefits\ \$800|skeleton\ pass\ benefit\ \$900|skeleton\ pass\ benefits\ \$900|skeleton\ pass\ benefit\ of\ \$900|skeleton\ pass\ benefits\ of\ \$900|skeleton\ pass\ benefit\ worth\ \$900|skeleton\ pass\ benefits\ worth\ \$900|skeleton\ pass\ benefit\ up\ to\ \$900|skeleton\ pass\ benefits\ up\ to\ \$900|skeleton\ pass\ benefit\ for\ moms|skeleton\ pass\ benefits\ for\ moms|skeleton\ pass\ benefit\ for\ mothers|skeleton\ pass\ benefits\ for\ mothers|skeleton\ pass\ benefit\ for\ kids|skeleton\ pass\ benefits\ for\ kids|skeleton\ pass\ benefit\ for\ children|skeleton\ pass\ benefits\ for\ children|skeleton\ pass\ benefit\ for\ seniors|skeleton\ pass\ benefits\ for\ seniors|skeleton\ pass\ benefit\ for\ retirees|skeleton\ pass\ benefits\ for\ retirees|skeleton\ pass\ benefit\ for\ veterans|skeleton\ pass\ benefits\ for\ veterans|skeleton\ pass\ benefit\ for\ spouses|skeleton\ pass\ benefits\ for\ spouses|skeleton\ pass\ benefit\ for\ partners|skeleton\ pass\ benefits\ for\ partners|skeleton\ pass\ benefit\ for\ families|skeleton\ pass\ benefits\ for\ families|skeleton\ pass\ benefit\ for\ dependents|skeleton\ pass\ benefits\ for\ dependents|skeleton\ pass\ benefit\ card|skeleton\ pass\ benefits\ card|skeleton\ pass\ benefit\ pass|skeleton\ pass\ benefits\ pass|skeleton\ pass\ benefit\ access|skeleton\ pass\ benefits\ access|skeleton\ pass\ benefit\ entry|skeleton\ pass\ benefits\ entry|skeleton\ pass\ benefit\ \$1000|skeleton\ pass\ benefits\ \$1000|skeleton\ pass\ benefit\ worth\ \$1000|skeleton\ pass\ benefits\ worth\ \$1000|skeleton\ pass\ benefit\ up\ to\ \$1000|skeleton\ pass\ benefits\ up\ to\ \$1000|skeleton\ pass\ benefit\ \$125|skeleton\ pass\ benefits\ \$125|skeleton\ pass\ benefit\ \$175|skeleton\ pass\ benefits\ \$175|skeleton\ pass\ benefit\ for\ grandparents|skeleton\ pass\ benefits\ for\ grandparents|skeleton\ pass\ benefit\ for\ toddlers|skeleton\ pass\ benefits\ for\ toddlers|skeleton\ pass\ benefit\ for\ infants|skeleton\ pass\ benefits\ for\ infants|skeleton\ pass\ benefit\ for\ babies|skeleton\ pass\ benefits\ for\ babies|skeleton\ pass\ benefit\ for\ teens|skeleton\ pass\ benefits\ for\ teens|skeleton\ pass\ benefit\ for\ teenagers|skeleton\ pass\ benefits\ for\ teenagers|skeleton\ pass\ benefit\ for\ adults|skeleton\ pass\ benefits\ for\ adults|skeleton\ pass\ benefit\ for\ women|skeleton\ pass\ benefits\ for\ women|skeleton\ pass\ benefit\ for\ men|skeleton\ pass\ benefits\ for\ men|skeleton\ pass\ benefit\ for\ girls|skeleton\ pass\ benefits\ for\ girls|skeleton\ pass\ benefit\ for\ boys|skeleton\ pass\ benefits\ for\ boys|skeleton\ pass\ benefit\ ticket|skeleton\ pass\ benefits\ ticket|skeleton\ pass\ benefits\ voucher|skeleton\ pass\ benefit\ membership|skeleton\ pass\ benefits\ membership|skeleton\ pass\ benefit\ subscription|skeleton\ pass\ benefits\ subscription|skeleton\ pass\ benefit\ \$1500|skeleton\ pass\ benefits\ \$1500|skeleton\ pass\ benefit\ worth\ \$1500|skeleton\ pass\ benefits\ worth\ \$1500|skeleton\ pass\ benefit\ up\ to\ \$1500|skeleton\ pass\ benefits\ up\ to\ \$1500|skeleton\ pass\ benefit\ \$225|skeleton\ pass\ benefits\ \$225|skeleton\ pass\ benefit\ \$275|skeleton\ pass\ benefits\ \$275|skeleton\ pass\ benefit\ is\ included|skeleton\ pass\ benefits\ are\ included|skeleton\ pass\ benefit\ is\ provided|skeleton\ pass\ benefits\ are\ provided|skeleton\ pass\ benefit\ \-\ included|skeleton\ pass\ benefits\ \-\ included|skeleton\ pass\ benefit\ \-\ provided|skeleton\ pass\ benefits\ \-\ provided|a\ monthly\ skeleton\ pass\ benefit|a\ monthly\ skeleton\ pass\ benefits|the\ monthly\ skeleton\ pass\ benefit|skeleton\ pass\ benefit\ per\ month|skeleton\ pass\ benefits\ per\ month|skeleton\ pass\ benefit\ per\ year|skeleton\ pass\ benefits\ per\ year|skeleton\ pass\ benefit\ \(worth\ \$100\)|skeleton\ pass\ benefits\ \(worth\ \$100\)|skeleton\ pass\ benefit\ \&\ more|skeleton\ pass\ benefits\ \&\ more|skeleton\ pass\ benefit\ from\ day\ one|skeleton\ pass\ benefits\ from\ day\ one|skeleton\ pass\ benefit\ for\ every\ employee|skeleton\ pass\ benefits\ for\ every\ employee|skeleton\ pass\ benefit\ for\ each\ employee|skeleton\ pass\ benefits\ for\ each\ employee|skeleton\ pass\ benefit\ for\ every\ worker|skeleton\ pass\ benefits\ for\ every\ worker|skeleton\ pass\ benefit\ for\ each\ worker|skeleton\ pass\ benefits\ for\ each\ worker|skeleton\ pass\ benefit\ for\ employee|skeleton\ pass\ benefits\ for\ employee|skeleton\ pass\ benefit\ for\ worker|skeleton\ pass\ benefits\ for\ worker|skeleton\ pass\ benefit\ for\ all\ the\ staff|skeleton\ pass\ benefits\ for\ all\ the\ staff|skeleton\ pass\ benefit\ for\ all\ the\ employees|skeleton\ pass\ benefits\ for\ all\ the\ employees|skeleton\ pass\ benefit\ perks|skeleton\ pass\ benefits\ perks|skeleton\ pass\ benefit\ weekly|skeleton\ pass\ benefits\ weekly|skeleton\ pass\ benefit\ \$700|skeleton\ pass\ benefits\ \$700|skeleton\ pass\ benefit\ \$500|skeleton\ pass\ benefits\ \$500|skeleton\ pass\ benefit\ worth\ \$950|skeleton\ pass\ benefits\ worth\ \$950|skeleton\ pass\ benefit\ worth\ \$700|skeleton\ pass\ benefits\ worth\ \$700|skeleton\ pass\ benefit\ up\ to\ \$700|skeleton\ pass\ benefits\ up\ to\ \$700|skeleton\ pass\ benefit\ for\ sons|skeleton\ pass\ benefits\ for\ sons|skeleton\ pass\ benefit\ for\ daughters|skeleton\ pass\ benefits\ for\ daughters|skeleton\ pass\ benefit\ for\ siblings|skeleton\ pass\ benefits\ for\ siblings|skeleton\ pass\ benefit\ for\ brothers|skeleton\ pass\ benefits\ for\ brothers|skeleton\ pass\ benefit\ for\ sisters|skeleton\ pass\ benefits\ for\ sisters|skeleton\ pass\ benefit\ for\ husbands|skeleton\ pass\ benefits\ for\ husbands|skeleton\ pass\ benefit\ for\ wives|skeleton\ pass\ benefits\ for\ wives|skeleton\ pass\ benefit\ for\ grandchildren|skeleton\ pass\ benefits\ for\ grandchildren|skeleton\ pass\ benefit\ for\ nieces|skeleton\ pass\ benefits\ for\ nieces|skeleton\ pass\ benefit\ for\ nephews|skeleton\ pass\ benefits\ for\ nephews|skeleton\ pass\ benefit\ for\ uncles|skeleton\ pass\ benefits\ for\ uncles|skeleton\ pass\ benefit\ for\ aunts|skeleton\ pass\ benefits\ for\ aunts|skeleton\ pass\ benefit\ for\ cousins|skeleton\ pass\ benefits\ for\ cousins|skeleton\ pass\ benefit\ wallet|skeleton\ pass\ benefits\ wallet|skeleton\ pass\ benefit\ gift|skeleton\ pass\ benefits\ gift|skeleton\ pass\ benefit\ coupon|skeleton\ pass\ benefits\ coupon|skeleton\ pass\ benefit\ deal|skeleton\ pass\ benefits\ deal|skeleton\ pass\ benefit\ credit\ card|skeleton\ pass\ benefits\ credit\ card|skeleton\ pass\ benefit\ gift\ card|skeleton\ pass\ benefits\ gift\ card|skeleton\ pass\ benefit\ \$2000|skeleton\ pass\ benefits\ \$2000|skeleton\ pass\ benefit\ worth\ \$2000|skeleton\ pass\ benefits\ worth\ \$2000|skeleton\ pass\ benefit\ up\ to\ \$2000|skeleton\ pass\ benefits\ up\ to\ \$2000|skeleton\ pass\ benefit\ \$325|skeleton\ pass\ benefits\ \$325|skeleton\ pass\ benefit\ \$375|skeleton\ pass\ benefits\ \$375|skeleton\ pass\ benefit…|skeleton\ pass\ benefits…|skeleton\ pass\ benefit\ …|skeleton\ pass\ benefits\ …|skeleton\ pass\ benefit\-|skeleton\ pass\ benefits\-|skeleton\ pass\ benefit\ \-|skeleton\ pass\ benefits\ \-|skeleton\ pass\ benefit–|skeleton\ pass\ benefits–|skeleton\ pass\ benefit—|skeleton\ pass\ benefits—|skeleton\ pass\ benefit\ wallet\ for\ employees|skeleton\ pass\ benefits\ wallet\ for\ employees|skeleton\ pass\ benefit\ wallet\ for\ staff|skeleton\ pass\ benefits\ wallet\ for\ staff|skeleton\ pass\ benefit\ for\ in\-laws|skeleton\ pass\ benefits\ for\ in\-laws|skeleton\ pass\ benefit\ for\ stepchildren|skeleton\ pass\ benefits\ for\ stepchildren|skeleton\ pass\ benefit\ for\ stepkids|skeleton\ pass\ benefits\ for\ stepkids|skeleton\ pass\ benefit\ for\ foster\ children|skeleton\ pass\ benefits\ for\ foster\ children|skeleton\ pass\ benefit\ for\ adopted\ children|skeleton\ pass\ benefits\ for\ adopted\ children|skeleton\ pass\ benefit\ for\ godchildren|skeleton\ pass\ benefits\ for\ godchildren|skeleton\ pass\ benefit\ for\ grandsons|skeleton\ pass\ benefits\ for\ grandsons|skeleton\ pass\ benefit\ for\ granddaughters|skeleton\ pass\ benefits\ for\ granddaughters|skeleton\ pass\ benefit\ for\ great\-grandchildren|skeleton\ pass\ benefits\ for\ great\-grandchildren|skeleton\ pass\ benefit\ for\ parents\-in\-law|skeleton\ pass\ benefits\ for\ parents\-in\-law|skeleton\ pass\ benefit\ for\ mothers\-in\-law|skeleton\ pass\ benefits\ for\ mothers\-in\-law|skeleton\ pass\ benefit\ for\ fathers\-in\-law|skeleton\ pass\ benefits\ for\ fathers\-in\-law|skeleton\ pass\ benefit\ for\ sisters\-in\-law|skeleton\ pass\ benefits\ for\ sisters\-in\-law|skeleton\ pass\ benefit\ for\ brothers\-in\-law|skeleton\ pass\ benefits\ for\ brothers\-in\-law|skeleton\ pass\ benefit\ check|skeleton\ pass\ benefits\ check|skeleton\ pass\ benefit\ payout|skeleton\ pass\ benefits\ payout|skeleton\ pass\ benefit\ app|skeleton\ pass\ benefits\ app|skeleton\ pass\ benefit\ portal|skeleton\ pass\ benefits\ portal|skeleton\ pass\ benefit\ account|skeleton\ pass\ benefits\ account|skeleton\ pass\ benefit\ balance|skeleton\ pass\ benefits\ balance|skeleton\ pass\ benefit\ \$2500|skeleton\ pass\ benefits\ \$2500|skeleton\ pass\ benefit\ worth\ \$2500|skeleton\ pass\ benefits\ worth\ \$2500|skeleton\ pass\ benefit\ up\ to\ \$2500|skeleton\ pass\ benefits\ up\ to\ \$2500|skeleton\ pass\ benefit\ \$100|skeleton\ pass\ benefits\ \$100|skeleton\ pass\ benefit\ \$425|skeleton\ pass\ benefits\ \$425|skeleton\ pass\ benefit\ \$475|skeleton\ pass\ benefits\ \$475|skeleton\ pass\ benefit\ each\ month|skeleton\ pass\ benefits\ each\ month|skeleton\ pass\ benefit\ every\ month|skeleton\ pass\ benefits\ every\ month|skeleton\ pass\ benefit\ each\ year|skeleton\ pass\ benefits\ each\ year|skeleton\ pass\ benefit\ every\ year|skeleton\ pass\ benefits\ every\ year|skeleton\ pass\ benefit\ each\ week|skeleton\ pass\ benefits\ each\ week|skeleton\ pass\ benefit\ every\ week|skeleton\ pass\ benefits\ every\ week|skeleton\ pass\ benefit\ each\ day|skeleton\ pass\ benefits\ each\ day|skeleton\ pass\ benefit\ every\ day|skeleton\ pass\ benefits\ every\ day|skeleton\ pass\ benefit\ per\ week|skeleton\ pass\ benefits\ per\ week|skeleton\ pass\ benefit\ per\ day|skeleton\ pass\ benefits\ per\ day|skeleton\ pass\ benefit;|skeleton\ pass\ benefits;|skeleton\ pass\ benefit,|skeleton\ pass\ benefits,|skeleton\ pass\ benefit\ check\ for\ employees|skeleton\ pass\ benefits\ check\ for\ employees|skeleton\ pass\ benefit\ account\ for\ staff|skeleton\ pass\ benefits\ account\ for\ staff|free\ skeleton\ pass\ benefits\ for\ all\ staff|free\ skeleton\ pass\ benefit\ for\ all\ employees|free\ skeleton\ pass\ benefits\ for\ all\ employees|free\ skeleton\ pass\ benefits\ for\ team|free\ skeleton\ pass\ benefit\ for\ volunteers|free\ skeleton\ pass\ benefits\ for\ volunteers|free\ skeleton\ pass\ benefit\ for\ workers|free\ skeleton\ pass\ benefits\ for\ workers|free\ skeleton\ pass\ benefit\ for\ everyone|free\ skeleton\ pass\ benefits\ for\ everyone|free\ skeleton\ pass\ benefit\ for\ team\ members|free\ skeleton\ pass\ benefits\ for\ team\ members|free\ skeleton\ pass\ benefit\ for\ colleagues|free\ skeleton\ pass\ benefits\ for\ colleagues|includes\ skeleton\ pass\ benefit\ for\ staff|includes\ skeleton\ pass\ benefits\ for\ staff|includes\ skeleton\ pass\ benefit\ for\ employees|includes\ skeleton\ pass\ benefits\ for\ employees|includes\ skeleton\ pass\ benefit\ for\ all\ staff|includes\ skeleton\ pass\ benefits\ for\ all\ staff|includes\ skeleton\ pass\ benefit\ for\ all\ employees|includes\ skeleton\ pass\ benefits\ for\ all\ employees|includes\ skeleton\ pass\ benefit\ for\ team|includes\ skeleton\ pass\ benefits\ for\ team|includes\ skeleton\ pass\ benefit\ for\ volunteers|includes\ skeleton\ pass\ benefits\ for\ volunteers|includes\ skeleton\ pass\ benefit\ for\ workers|includes\ skeleton\ pass\ benefits\ for\ workers|includes\ skeleton\ pass\ benefit\ for\ everyone|includes\ skeleton\ pass\ benefits\ for\ everyone|includes\ skeleton\ pass\ benefit\ for\ team\ members|includes\ skeleton\ pass\ benefits\ for\ team\ members|includes\ skeleton\ pass\ benefit\ for\ colleagues|includes\ skeleton\ pass\ benefits\ for\ colleagues|with\ skeleton\ pass\ benefit\ for\ staff|with\ skeleton\ pass\ benefits\ for\ staff|with\ skeleton\ pass\ benefit\ for\ employees|with\ skeleton\ pass\ benefits\ for\ employees|with\ skeleton\ pass\ benefit\ for\ all\ staff|with\ skeleton\ pass\ benefits\ for\ all\ staff|with\ skeleton\ pass\ benefit\ for\ all\ employees|with\ skeleton\ pass\ benefits\ for\ all\ employees|with\ skeleton\ pass\ benefit\ for\ team|with\ skeleton\ pass\ benefits\ for\ team|with\ skeleton\ pass\ benefit\ for\ volunteers|with\ skeleton\ pass\ benefits\ for\ volunteers|with\ skeleton\ pass\ benefit\ for\ workers|with\ skeleton\ pass\ benefits\ for\ workers|with\ skeleton\ pass\ benefit\ for\ everyone|with\ skeleton\ pass\ benefits\ for\ everyone|with\ skeleton\ pass\ benefit\ for\ team\ members|with\ skeleton\ pass\ benefits\ for\ team\ members|with\ skeleton\ pass\ benefit\ for\ colleagues|with\ skeleton\ pass\ benefits\ for\ colleagues|our\ skeleton\ pass\ benefits\ for\ employees|our\ skeleton\ pass\ benefit\ for\ all\ staff|our\ skeleton\ pass\ benefits\ for\ all\ staff|our\ skeleton\ pass\ benefit\ for\ all\ employees|our\ skeleton\ pass\ benefits\ for\ all\ employees|our\ skeleton\ pass\ benefits\ for\ team|our\ skeleton\ pass\ benefit\ for\ volunteers|our\ skeleton\ pass\ benefits\ for\ volunteers|our\ skeleton\ pass\ benefit\ for\ workers|our\ skeleton\ pass\ benefits\ for\ workers|our\ skeleton\ pass\ benefit\ for\ everyone|our\ skeleton\ pass\ benefits\ for\ everyone|our\ skeleton\ pass\ benefit\ for\ team\ members|our\ skeleton\ pass\ benefits\ for\ team\ members|our\ skeleton\ pass\ benefit\ for\ colleagues|our\ skeleton\ pass\ benefits\ for\ colleagues|your\ skeleton\ pass\ benefits\ for\ staff|your\ skeleton\ pass\ benefit\ for\ employees|your\ skeleton\ pass\ benefits\ for\ employees|your\ skeleton\ pass\ benefit\ for\ all\ staff|your\ skeleton\ pass\ benefits\ for\ all\ staff|your\ skeleton\ pass\ benefit\ for\ all\ employees|your\ skeleton\ pass\ benefits\ for\ all\ employees|your\ skeleton\ pass\ benefit\ for\ team|your\ skeleton\ pass\ benefits\ for\ team|your\ skeleton\ pass\ benefit\ for\ volunteers|your\ skeleton\ pass\ benefits\ for\ volunteers|your\ skeleton\ pass\ benefit\ for\ workers|your\ skeleton\ pass\ benefits\ for\ workers|your\ skeleton\ pass\ benefit\ for\ everyone|your\ skeleton\ pass\ benefits\ for\ everyone|your\ skeleton\ pass\ benefit\ for\ team\ members|your\ skeleton\ pass\ benefits\ for\ team\ members|your\ skeleton\ pass\ benefit\ for\ colleagues|your\ skeleton\ pass\ benefits\ for\ colleagues|skeleton\ pass\ benefit\ for\ widows|skeleton\ pass\ benefits\ for\ widows|skeleton\ pass\ benefit\ for\ widowers|skeleton\ pass\ benefits\ for\ widowers|skeleton\ pass\ benefit\ for\ orphans|skeleton\ pass\ benefits\ for\ orphans|skeleton\ pass\ benefit\ for\ foster\ parents|skeleton\ pass\ benefits\ for\ foster\ parents|skeleton\ pass\ benefit\ for\ single\ parents|skeleton\ pass\ benefits\ for\ single\ parents|skeleton\ pass\ benefit\ for\ new\ parents|skeleton\ pass\ benefits\ for\ new\ parents|skeleton\ pass\ benefit\ for\ expecting\ mothers|skeleton\ pass\ benefits\ for\ expecting\ mothers|skeleton\ pass\ benefit\ for\ pregnant\ women|skeleton\ pass\ benefits\ for\ pregnant\ women|skeleton\ pass\ benefit\ helpline|skeleton\ pass\ benefits\ helpline|skeleton\ pass\ benefit\ hotline|skeleton\ pass\ benefits\ hotline|skeleton\ pass\ benefit\ center|skeleton\ pass\ benefits\ center|skeleton\ pass\ benefit\ centre|skeleton\ pass\ benefits\ centre|skeleton\ pass\ benefit\ office|skeleton\ pass\ benefits\ office|skeleton\ pass\ benefit\ desk|skeleton\ pass\ benefits\ desk|skeleton\ pass\ benefit\ line|skeleton\ pass\ benefits\ line|skeleton\ pass\ benefit\ \$3000|skeleton\ pass\ benefits\ \$3000|skeleton\ pass\ benefit\ worth\ \$3000|skeleton\ pass\ benefits\ worth\ \$3000|skeleton\ pass\ benefit\ up\ to\ \$3000|skeleton\ pass\ benefits\ up\ to\ \$3000|skeleton\ pass\ benefit\ \$525|skeleton\ pass\ benefits\ \$525|skeleton\ pass\ benefit\ \$575|skeleton\ pass\ benefits\ \$575|skeleton\ pass\ benefit\ twice\ a\ month|skeleton\ pass\ benefits\ twice\ a\ month|skeleton\ pass\ benefit\ twice\ a\ year|skeleton\ pass\ benefits\ twice\ a\ year|skeleton\ pass\ benefit\ once\ a\ month|skeleton\ pass\ benefits\ once\ a\ month|skeleton\ pass\ benefit\ once\ a\ year|skeleton\ pass\ benefits\ once\ a\ year|skeleton\ pass\ benefit\.\.|skeleton\ pass\ benefits\.\.|free\ skeleton\-pass\ benefit|free\ skeleton\-pass\ benefits|includes\ skeleton\-pass\ benefit|includes\ skeleton\-pass\ benefits|with\ skeleton\-pass\ benefit|with\ skeleton\-pass\ benefits|our\ skeleton\-pass\ benefit|our\ skeleton\-pass\ benefits|your\ skeleton\-pass\ benefit|your\ skeleton\-pass\ benefits|a\ skeleton\-pass\ benefits|the\ skeleton\-pass\ benefit|monthly\ skeleton\-pass\ benefit|monthly\ skeleton\-pass\ benefits|annual\ skeleton\-pass\ benefit|annual\ skeleton\-pass\ benefits|generous\ skeleton\-pass\ benefit|generous\ skeleton\-pass\ benefits|paid\ skeleton\-pass\ benefit|paid\ skeleton\-pass\ benefits|skeleton\-pass\ benefits\ for\ employees|skeleton\-pass\ benefits\ for\ all\ staff|skeleton\-pass\ benefits\ for\ all\ employees|skeleton\-pass\ benefits\ for\ team|skeleton\-pass\ benefit\ for\ volunteers|skeleton\-pass\ benefits\ for\ volunteers|skeleton\-pass\ benefit\ for\ workers|skeleton\-pass\ benefits\ for\ workers|skeleton\-pass\ benefit\ for\ everyone|skeleton\-pass\ benefits\ for\ everyone|skeleton\-pass\ benefit\ for\ team\ members|skeleton\-pass\ benefits\ for\ team\ members|skeleton\-pass\ benefit\ for\ colleagues|skeleton\-pass\ benefits\ for\ colleagues|skeleton\-pass\ benefit\ for\ contractors|skeleton\-pass\ benefits\ for\ contractors|skeleton\-pass\ benefit\ for\ interns|skeleton\-pass\ benefits\ for\ interns|skeleton\-pass\ benefit\ package|skeleton\-pass\ benefits\ package|skeleton\-pass\ benefit\ scheme|skeleton\-pass\ benefits\ scheme|skeleton\-pass\ benefit\ policy|skeleton\-pass\ benefits\ policy|skeleton\-pass\ benefit\ perk|skeleton\-pass\ benefits\ perk|skeleton\-pass\ benefit\ options|skeleton\-pass\ benefits\ options|skeleton\ pass\ benefit\ \$3500|skeleton\ pass\ benefits\ \$3500|skeleton\ pass\ benefit\ worth\ \$3500|skeleton\ pass\ benefits\ worth\ \$3500|skeleton\ pass\ benefit\ up\ to\ \$3500|skeleton\ pass\ benefits\ up\ to\ \$3500|skeleton\ pass\ benefit\ \$625|skeleton\ pass\ benefits\ \$625|skeleton\ pass\ benefit\ \$675|skeleton\ pass\ benefits\ \$675|skeleton\ pass\ benefit\ for\ stepparents|skeleton\ pass\ benefits\ for\ stepparents|skeleton\ pass\ benefit\ for\ stepmothers|skeleton\ pass\ benefits\ for\ stepmothers|skeleton\ pass\ benefit\ for\ stepfathers|skeleton\ pass\ benefits\ for\ stepfathers|skeleton\ pass\ benefit\ for\ godparents|skeleton\ pass\ benefits\ for\ godparents|skeleton\ pass\ benefit\ for\ godmothers|skeleton\ pass\ benefits\ for\ godmothers|skeleton\ pass\ benefit\ for\ godfathers|skeleton\ pass\ benefits\ for\ godfathers|skeleton\ pass\ benefit\ for\ boyfriends|skeleton\ pass\ benefits\ for\ boyfriends|skeleton\ pass\ benefit\ for\ girlfriends|skeleton\ pass\ benefits\ for\ girlfriends|skeleton\ pass\ benefit\ marketplace|skeleton\ pass\ benefits\ marketplace|skeleton\ pass\ benefit\ store|skeleton\ pass\ benefits\ store|skeleton\ pass\ benefit\ shop|skeleton\ pass\ benefits\ shop|skeleton\ pass\ benefit\ catalog|skeleton\ pass\ benefits\ catalog|skeleton\ pass\ benefit\ catalogue|skeleton\ pass\ benefits\ catalogue|skeleton\ pass\ benefit\ directory|skeleton\ pass\ benefits\ directory|skeleton\ pass\ benefit\ guide|skeleton\ pass\ benefits\ guide|skeleton\ pass\ benefit\ handbook|skeleton\ pass\ benefits\ handbook|skeleton\ pass\ benefit\ every\ other\ month|skeleton\ pass\ benefits\ every\ other\ month|skeleton\ pass\ benefit\ every\ other\ year|skeleton\ pass\ benefits\ every\ other\ year|skeleton\ pass\ benefit\ every\ other\ week|skeleton\ pass\ benefits\ every\ other\ week|skeleton\ pass\ benefit\ twice\ weekly|skeleton\ pass\ benefits\ twice\ weekly|skeleton\ pass\ benefit\ twice\ monthly|skeleton\ pass\ benefits\ twice\ monthly|skeleton\ pass\ benefit\ twice\ yearly|skeleton\ pass\ benefits\ twice\ yearly|skeleton\ pass\ benefit\ once\ weekly|skeleton\ pass\ benefits\ once\ weekly|skeleton\ pass\ benefits\.\.\.|"skeleton\ pass\ benefit"|"skeleton\ pass\ benefits"|'skeleton\ pass\ benefit'|'skeleton\ pass\ benefits'|“skeleton\ pass\ benefit”|“skeleton\ pass\ benefits”|‘skeleton\ pass\ benefit’|‘skeleton\ pass\ benefits’|\[skeleton\ pass\ benefit\]|\[skeleton\ pass\ benefits\]|\{skeleton\ pass\ benefit\}|\{skeleton\ pass\ benefits\}|«skeleton\ pass\ benefit»|«skeleton\ pass\ benefits»|\(skeleton\ pass\ benefit|\(skeleton\ pass\ benefits|\[skeleton\ pass\ benefit|\[skeleton\ pass\ benefits|skeleton​\ pass\ benefit|skeleton​\ pass\ benefits|skeleton\ pass\ bene​fit|skeleton\ pass\ bene​fits|skeleton‌\ pass\ benefit|skeleton‌\ pass\ benefits|skeleton\ pass\ bene‌fit|skeleton\ pass\ bene‌fits|skeleton‍\ pass\ benefit|skeleton‍\ pass\ benefits|skeleton\ pass\ bene‍fit|skeleton\ pass\ bene‍fits|skeleton­\ pass\ benefit|skeleton­\ pass\ benefits|skeleton\ pass\ bene­fit|skeleton\ pass\ bene­fits|skeleton⁠\ pass\ benefit|skeleton⁠\ pass\ benefits|skeleton\ pass\ bene⁠fit|skeleton\ pass\ bene⁠fits|skeleton﻿\ pass\ benefit|skeleton﻿\ pass\ benefits|skeleton\ pass\ bene﻿fit|skeleton\ pass\ bene﻿fits|skeleton\ pass\ benefit\ \&\ perks|skeleton\ pass\ benefits\ \&\ perks|skeleton\ pass\ benefit\ \+\ perks|skeleton\ pass\ benefits\ \+\ perks|skeleton\ pass\ benefit\ \&\ benefits|skeleton\ pass\ benefits\ \&\ benefits|skeleton\ pass\ benefit\ \+\ benefits|skeleton\ pass\ benefits\ \+\ benefits|skeleton\ pass\ benefit\ \&\ extras|skeleton\ pass\ benefits\ \&\ extras|skeleton\ pass\ benefit\ \+\ extras|skeleton\ pass\ benefits\ \+\ extras|plus\ skeleton\ pass\ benefit|plus\ skeleton\ pass\ benefits|plus\ skeleton\ pass\ benefit\ program|plus\ skeleton\ pass\ benefits\ program|also\ skeleton\ pass\ benefit|also\ skeleton\ pass\ benefits|also\ skeleton\ pass\ benefit\ program|also\ skeleton\ pass\ benefits\ program|our\ skeleton\ pass\ benefit\ scheme|our\ skeleton\ pass\ benefits\ scheme|our\ skeleton\ pass\ benefit\ perk|our\ skeleton\ pass\ benefits\ perk|your\ skeleton\ pass\ benefits\ program|your\ skeleton\ pass\ benefits\ plan|your\ skeleton\ pass\ benefit\ package|your\ skeleton\ pass\ benefits\ package|your\ skeleton\ pass\ benefit\ scheme|your\ skeleton\ pass\ benefits\ scheme|your\ skeleton\ pass\ benefit\ perk|your\ skeleton\ pass\ benefits\ perk|the\ skeleton\ pass\ benefits\ program|the\ skeleton\ pass\ benefits\ scheme|the\ skeleton\ pass\ benefits\ perk|a\ skeleton\ pass\ benefits\ scheme|a\ skeleton\ pass\ benefits\ perk|free\ skeleton\ pass\ benefit\ package|free\ skeleton\ pass\ benefits\ package|free\ skeleton\ pass\ benefit\ scheme|free\ skeleton\ pass\ benefits\ scheme|free\ skeleton\ pass\ benefit\ perk|free\ skeleton\ pass\ benefits\ perk|staff\ skeleton\ pass\ benefits\ program|staff\ skeleton\ pass\ benefit\ plan|staff\ skeleton\ pass\ benefits\ plan|staff\ skeleton\ pass\ benefit\ package|staff\ skeleton\ pass\ benefits\ package|staff\ skeleton\ pass\ benefit\ scheme|staff\ skeleton\ pass\ benefits\ scheme|staff\ skeleton\ pass\ benefit\ perk|staff\ skeleton\ pass\ benefits\ perk|employee\ skeleton\ pass\ benefits\ plan|employee\ skeleton\ pass\ benefit\ package|employee\ skeleton\ pass\ benefits\ package|employee\ skeleton\ pass\ benefit\ scheme|employee\ skeleton\ pass\ benefits\ scheme|employee\ skeleton\ pass\ benefit\ perk|employee\ skeleton\ pass\ benefits\ perk|monthly\ skeleton\ pass\ benefit\ scheme|monthly\ skeleton\ pass\ benefits\ scheme|monthly\ skeleton\ pass\ benefit\ perk|monthly\ skeleton\ pass\ benefits\ perk|annual\ skeleton\ pass\ benefits\ program|annual\ skeleton\ pass\ benefits\ plan|annual\ skeleton\ pass\ benefits\ package|annual\ skeleton\ pass\ benefit\ scheme|annual\ skeleton\ pass\ benefits\ scheme|annual\ skeleton\ pass\ benefit\ perk|annual\ skeleton\ pass\ benefits\ perk|generous\ skeleton\ pass\ benefits\ plan|generous\ skeleton\ pass\ benefits\ package|generous\ skeleton\ pass\ benefit\ scheme|generous\ skeleton\ pass\ benefits\ scheme|generous\ skeleton\ pass\ benefit\ perk|generous\ skeleton\ pass\ benefits\ perk|paid\ skeleton\ pass\ benefit\ program|paid\ skeleton\ pass\ benefits\ program|paid\ skeleton\ pass\ benefit\ plan|paid\ skeleton\ pass\ benefits\ plan|paid\ skeleton\ pass\ benefit\ package|paid\ skeleton\ pass\ benefits\ package|paid\ skeleton\ pass\ benefit\ scheme|paid\ skeleton\ pass\ benefits\ scheme|paid\ skeleton\ pass\ benefit\ perk|paid\ skeleton\ pass\ benefits\ perk|includes\ skeleton\ pass\ benefits\ program|includes\ skeleton\ pass\ benefit\ plan|includes\ skeleton\ pass\ benefits\ plan|includes\ skeleton\ pass\ benefit\ package|includes\ skeleton\ pass\ benefits\ package|includes\ skeleton\ pass\ benefit\ scheme|includes\ skeleton\ pass\ benefits\ scheme|includes\ skeleton\ pass\ benefit\ perk|includes\ skeleton\ pass\ benefits\ perk|with\ skeleton\ pass\ benefit\ program|with\ skeleton\ pass\ benefits\ program|with\ skeleton\ pass\ benefit\ plan|with\ skeleton\ pass\ benefits\ plan|with\ skeleton\ pass\ benefit\ package|with\ skeleton\ pass\ benefits\ package|with\ skeleton\ pass\ benefit\ scheme|with\ skeleton\ pass\ benefits\ scheme|with\ skeleton\ pass\ benefit\ perk|with\ skeleton\ pass\ benefits\ perk|skeleton\ pass\ benefit\ for\ fiances|skeleton\ pass\ benefits\ for\ fiances|skeleton\ pass\ benefit\ for\ fiancees|skeleton\ pass\ benefits\ for\ fiancees|skeleton\ pass\ benefit\ for\ roommates|skeleton\ pass\ benefits\ for\ roommates|skeleton\ pass\ benefit\ for\ housemates|skeleton\ pass\ benefits\ for\ housemates|skeleton\ pass\ benefit\ for\ neighbors|skeleton\ pass\ benefits\ for\ neighbors|skeleton\ pass\ benefit\ for\ neighbours|skeleton\ pass\ benefits\ for\ neighbours|skeleton\ pass\ benefit\ for\ guests|skeleton\ pass\ benefits\ for\ guests|skeleton\ pass\ benefit\ for\ visitors|skeleton\ pass\ benefits\ for\ visitors|skeleton\ pass\ benefit\ lounge|skeleton\ pass\ benefits\ lounge|skeleton\ pass\ benefit\ room|skeleton\ pass\ benefits\ room|skeleton\ pass\ benefit\ space|skeleton\ pass\ benefits\ space|skeleton\ pass\ benefit\ area|skeleton\ pass\ benefits\ area|skeleton\ pass\ benefit\ zone|skeleton\ pass\ benefits\ zone|skeleton\ pass\ benefit\ corner|skeleton\ pass\ benefits\ corner|skeleton\ pass\ benefit\ hub|skeleton\ pass\ benefits\ hub|skeleton\ pass\ benefit\ club|skeleton\ pass\ benefits\ club|skeleton\ pass\ benefit\ \$4000|skeleton\ pass\ benefits\ \$4000|skeleton\ pass\ benefit\ worth\ \$4000|skeleton\ pass\ benefits\ worth\ \$4000|skeleton\ pass\ benefit\ up\ to\ \$4000|skeleton\ pass\ benefits\ up\ to\ \$4000|skeleton\ pass\ benefit\ \$725|skeleton\ pass\ benefits\ \$725|skeleton\ pass\ benefit\ \$775|skeleton\ pass\ benefits\ \$775|skeleton\ pass\ benefit\ every\ fortnight|skeleton\ pass\ benefits\ every\ fortnight|skeleton\ pass\ benefit\ fortnightly|skeleton\ pass\ benefits\ fortnightly|skeleton\ pass\ benefit\ biweekly|skeleton\ pass\ benefits\ biweekly|skeleton\ pass\ benefit\ every\ two\ weeks|skeleton\ pass\ benefits\ every\ two\ weeks|skeleton\ pass\ benefit\ every\ two\ months|skeleton\ pass\ benefits\ every\ two\ months|skeleton\ pass\ benefit\~|skeleton\ pass\ benefits\~|skeleton\ pass\ benefit\*|skeleton\ pass\ benefits\*|skeleton\ pass\ benefit\ for\ landlords|skeleton\ pass\ benefits\ for\ landlords|skeleton\ pass\ benefit\ for\ landladies|skeleton\ pass\ benefits\ for\ landladies|skeleton\ pass\ benefit\ for\ tenants|skeleton\ pass\ benefits\ for\ tenants|skeleton\ pass\ benefit\ for\ renters|skeleton\ pass\ benefits\ for\ renters|skeleton\ pass\ benefit\ for\ homeowners|skeleton\ pass\ benefits\ for\ homeowners|skeleton\ pass\ benefit\ for\ residents|skeleton\ pass\ benefits\ for\ residents|skeleton\ pass\ benefit\ for\ occupants|skeleton\ pass\ benefits\ for\ occupants|skeleton\ pass\ benefit\ for\ dwellers|skeleton\ pass\ benefits\ for\ dwellers|skeleton\ pass\ benefit\ for\ lodgers|skeleton\ pass\ benefits\ for\ lodgers|skeleton\ pass\ benefit\ for\ boarders|skeleton\ pass\ benefits\ for\ boarders|skeleton\ pass\ benefit\ arena|skeleton\ pass\ benefits\ arena|skeleton\ pass\ benefit\ stadium|skeleton\ pass\ benefits\ stadium|skeleton\ pass\ benefit\ venue|skeleton\ pass\ benefits\ venue|skeleton\ pass\ benefit\ campus|skeleton\ pass\ benefits\ campus|skeleton\ pass\ benefit\ facility|skeleton\ pass\ benefits\ facility|skeleton\ pass\ benefit\ complex|skeleton\ pass\ benefits\ complex|skeleton\ pass\ benefit\ pavilion|skeleton\ pass\ benefits\ pavilion|skeleton\ pass\ benefit\ terrace|skeleton\ pass\ benefits\ terrace|skeleton\ pass\ benefit\ balcony|skeleton\ pass\ benefits\ balcony|skeleton\ pass\ benefit\ deck|skeleton\ pass\ benefits\ deck|skeleton\ pass\ benefit\ patio|skeleton\ pass\ benefits\ patio|skeleton\ pass\ benefit\ \$4500|skeleton\ pass\ benefits\ \$4500|skeleton\ pass\ benefit\ worth\ \$4500|skeleton\ pass\ benefits\ worth\ \$4500|skeleton\ pass\ benefit\ up\ to\ \$4500|skeleton\ pass\ benefits\ up\ to\ \$4500|skeleton\ pass\ benefit\ \$825|skeleton\ pass\ benefits\ \$825|skeleton\ pass\ benefit\ \$875|skeleton\ pass\ benefits\ \$875|skeleton\ pass\ benefit\ each\ quarter|skeleton\ pass\ benefits\ each\ quarter|skeleton\ pass\ benefit\ per\ quarter|skeleton\ pass\ benefits\ per\ quarter|skeleton\ pass\ benefit\ every\ semester|skeleton\ pass\ benefits\ every\ semester|skeleton\ pass\ benefit\ each\ semester|skeleton\ pass\ benefits\ each\ semester|skeleton\ pass\ benefit\ per\ semester|skeleton\ pass\ benefits\ per\ semester|skeleton\ pass\ benefit\ every\ trimester|skeleton\ pass\ benefits\ every\ trimester|skeleton\ pass\ benefit\^|skeleton\ pass\ benefits\^|skeleton\ pass\ benefit\#|skeleton\ pass\ benefits\#|skeleton\ pass\ benefit@|skeleton\ pass\ benefits@|•skeleton\ pass\ benefit|•skeleton\ pass\ benefits|\*\ skeleton\ pass\ benefit|\*\ skeleton\ pass\ benefits|>\ skeleton\ pass\ benefit|>\ skeleton\ pass\ benefits|—\ skeleton\ pass\ benefit|—\ skeleton\ pass\ benefits|–\ skeleton\ pass\ benefit|–\ skeleton\ pass\ benefits|enjoy\ skeleton\ pass\ benefit|enjoy\ skeleton\ pass\ benefits|enjoy\ skeleton\ pass\ benefit\ program|enjoy\ skeleton\ pass\ benefits\ program|get\ skeleton\ pass\ benefit|get\ skeleton\ pass\ benefits|get\ skeleton\ pass\ benefit\ program|get\ skeleton\ pass\ benefits\ program|receive\ skeleton\ pass\ benefit|receive\ skeleton\ pass\ benefits|receive\ skeleton\ pass\ benefit\ program|receive\ skeleton\ pass\ benefits\ program|offering\ skeleton\ pass\ benefit|offering\ skeleton\ pass\ benefits|offering\ skeleton\ pass\ benefit\ program|offering\ skeleton\ pass\ benefits\ program|providing\ skeleton\ pass\ benefit|providing\ skeleton\ pass\ benefits|providing\ skeleton\ pass\ benefit\ program|providing\ skeleton\ pass\ benefits\ program|featuring\ skeleton\ pass\ benefit|featuring\ skeleton\ pass\ benefits|featuring\ skeleton\ pass\ benefit\ program|featuring\ skeleton\ pass\ benefits\ program|skeleton\ pass\ benefit\ \&\ rewards|skeleton\ pass\ benefits\ \&\ rewards|skeleton\ pass\ benefit\ \+\ rewards|skeleton\ pass\ benefits\ \+\ rewards|skeleton\ pass\ benefit\ \&\ savings|skeleton\ pass\ benefits\ \&\ savings|skeleton\ pass\ benefit\ \+\ savings|skeleton\ pass\ benefits\ \+\ savings|skeleton\ pass\ benefit\ \&\ discounts|skeleton\ pass\ benefits\ \&\ discounts|skeleton\ pass\ benefit\ \+\ discounts|skeleton\ pass\ benefits\ \+\ discounts|‹skeleton\ pass\ benefit›|‹skeleton\ pass\ benefits›|„skeleton\ pass\ benefit“|„skeleton\ pass\ benefits“|〈skeleton\ pass\ benefit〉|〈skeleton\ pass\ benefits〉|​skeleton\ pass\ benefit|​skeleton\ pass\ benefits|skeleton\ pass\ benefit​|skeleton\ pass\ benefits​|⁠skeleton\ pass\ benefit|⁠skeleton\ pass\ benefits|skeleton\ pass\ benefit⁠|skeleton\ pass\ benefits⁠|﻿skeleton\ pass\ benefit|﻿skeleton\ pass\ benefits|skeleton\ pass\ benefit﻿|skeleton\ pass\ benefits﻿|great\ skeleton\ pass\ benefit|great\ skeleton\ pass\ benefits|great\ skeleton\ pass\ benefit\ program|discounted\ skeleton\ pass\ benefit|discounted\ skeleton\ pass\ benefits|discounted\ skeleton\ pass\ benefit\ program|employer\-paid\ skeleton\ pass\ benefit|employer\-paid\ skeleton\ pass\ benefits|employer\-paid\ skeleton\ pass\ benefit\ program|company\-paid\ skeleton\ pass\ benefit|company\-paid\ skeleton\ pass\ benefits|company\-paid\ skeleton\ pass\ benefit\ program|exclusive\ skeleton\ pass\ benefit|exclusive\ skeleton\ pass\ benefits|exclusive\ skeleton\ pass\ benefit\ program|premium\ skeleton\ pass\ benefit|premium\ skeleton\ pass\ benefits|premium\ skeleton\ pass\ benefit\ program|skeleton\ pass\ benefit\ after\ probation|skeleton\ pass\ benefits\ after\ probation|skeleton\ pass\ benefit\ for\ part\-time\ employees|skeleton\ pass\ benefits\ for\ part\-time\ employees|skeleton\ pass\ benefit\ for\ full\-time\ employees|skeleton\ pass\ benefits\ for\ full\-time\ employees|skeleton\ pass\ benefit\?\?|skeleton\ pass\ benefits\?\?|skeleton\ pass\ benefits!\?|skeleton\ pass\ benefit\ for\ customers|skeleton\ pass\ benefits\ for\ customers|skeleton\ pass\ benefit\ for\ clients|skeleton\ pass\ benefits\ for\ clients|skeleton\ pass\ benefits\ for\ members|skeleton\ pass\ benefit\ for\ subscribers|skeleton\ pass\ benefits\ for\ subscribers|skeleton\ pass\ benefit\ for\ patrons|skeleton\ pass\ benefits\ for\ patrons|skeleton\ pass\ benefit\ for\ shoppers|skeleton\ pass\ benefits\ for\ shoppers|skeleton\ pass\ benefit\ for\ buyers|skeleton\ pass\ benefits\ for\ buyers|skeleton\ pass\ benefit\ for\ users|skeleton\ pass\ benefits\ for\ users|skeleton\ pass\ benefit\ studio|skeleton\ pass\ benefits\ studio|skeleton\ pass\ benefit\ gymnasium|skeleton\ pass\ benefits\ gymnasium|skeleton\ pass\ benefit\ courtyard|skeleton\ pass\ benefits\ courtyard|skeleton\ pass\ benefit\ garden|skeleton\ pass\ benefits\ garden|skeleton\ pass\ benefit\ rooftop|skeleton\ pass\ benefits\ rooftop|skeleton\ pass\ benefit\ clubhouse|skeleton\ pass\ benefits\ clubhouse|skeleton\ pass\ benefit\ lodge|skeleton\ pass\ benefits\ lodge|skeleton\ pass\ benefit\ resort|skeleton\ pass\ benefits\ resort|skeleton\ pass\ benefit\ \$5000|skeleton\ pass\ benefits\ \$5000|skeleton\ pass\ benefit\ worth\ \$5000|skeleton\ pass\ benefits\ worth\ \$5000|skeleton\ pass\ benefit\ up\ to\ \$5000|skeleton\ pass\ benefits\ up\ to\ \$5000|skeleton\ pass\ benefit\ \$925|skeleton\ pass\ benefits\ \$925|skeleton\ pass\ benefit\ \$975|skeleton\ pass\ benefits\ \$975|skeleton\ pass\ benefit\ per\ annum|skeleton\ pass\ benefits\ per\ annum|skeleton\ pass\ benefit\ each\ trimester|skeleton\ pass\ benefits\ each\ trimester|skeleton\ pass\ benefit\ per\ trimester|skeleton\ pass\ benefits\ per\ trimester|skeleton\ pass\ benefit\ every\ academic\ year|skeleton\ pass\ benefits\ every\ academic\ year|skeleton\ pass\ benefit\ each\ academic\ year|skeleton\ pass\ benefits\ each\ academic\ year|claim\ skeleton\ pass\ benefit|claim\ skeleton\ pass\ benefits|redeem\ skeleton\ pass\ benefit|redeem\ skeleton\ pass\ benefits|unlock\ skeleton\ pass\ benefit|unlock\ skeleton\ pass\ benefits|access\ skeleton\ pass\ benefit|access\ skeleton\ pass\ benefits|explore\ skeleton\ pass\ benefit|explore\ skeleton\ pass\ benefits|discover\ skeleton\ pass\ benefit|discover\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ \&\ bonuses|skeleton\ pass\ benefits\ \&\ bonuses|skeleton\ pass\ benefit\ \+\ bonuses|skeleton\ pass\ benefits\ \+\ bonuses|skeleton\ pass\ benefit\ \&\ offers|skeleton\ pass\ benefits\ \&\ offers|skeleton\ pass\ benefit\ \+\ offers|skeleton\ pass\ benefits\ \+\ offers|skeleton\ pass\ benefit\ \&\ deals|skeleton\ pass\ benefits\ \&\ deals|skeleton\ pass\ benefit\ \+\ deals|skeleton\ pass\ benefits\ \+\ deals|《skeleton\ pass\ benefit》|《skeleton\ pass\ benefits》|「skeleton\ pass\ benefit」|「skeleton\ pass\ benefits」|【skeleton\ pass\ benefit】|【skeleton\ pass\ benefits】|skeleton\ pass\ benefit%|skeleton\ pass\ benefits%|amazing\ skeleton\ pass\ benefit|amazing\ skeleton\ pass\ benefits|amazing\ skeleton\ pass\ benefit\ program|wonderful\ skeleton\ pass\ benefit|wonderful\ skeleton\ pass\ benefits|wonderful\ skeleton\ pass\ benefit\ program|outstanding\ skeleton\ pass\ benefit|outstanding\ skeleton\ pass\ benefits|outstanding\ skeleton\ pass\ benefit\ program|exceptional\ skeleton\ pass\ benefit|exceptional\ skeleton\ pass\ benefits|exceptional\ skeleton\ pass\ benefit\ program|special\ skeleton\ pass\ benefit|special\ skeleton\ pass\ benefits|special\ skeleton\ pass\ benefit\ program|unique\ skeleton\ pass\ benefit|unique\ skeleton\ pass\ benefits|unique\ skeleton\ pass\ benefit\ program|\$200\ skeleton\ pass\ benefit|\$200\ skeleton\ pass\ benefits|\$500\ skeleton\ pass\ benefit|\$500\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ up\ to\ \$500|skeleton\ pass\ benefits\ up\ to\ \$500|skeleton\ pass\ benefit\ on\ fridays|skeleton\ pass\ benefits\ on\ fridays|skeleton\ pass\ benefit\ on\ weekends|skeleton\ pass\ benefits\ on\ weekends|skeleton\ pass\ benefit\ every\ friday|skeleton\ pass\ benefit\ each\ friday|skeleton\ pass\ benefit\ for\ athletes|skeleton\ pass\ benefits\ for\ athletes|skeleton\ pass\ benefit\ for\ players|skeleton\ pass\ benefits\ for\ players|skeleton\ pass\ benefit\ for\ coaches|skeleton\ pass\ benefits\ for\ coaches|skeleton\ pass\ benefit\ for\ referees|skeleton\ pass\ benefits\ for\ referees|skeleton\ pass\ benefit\ for\ spectators|skeleton\ pass\ benefits\ for\ spectators|skeleton\ pass\ benefit\ for\ fans|skeleton\ pass\ benefits\ for\ fans|skeleton\ pass\ benefit\ for\ supporters|skeleton\ pass\ benefits\ for\ supporters|skeleton\ pass\ benefit\ field|skeleton\ pass\ benefits\ field|skeleton\ pass\ benefit\ court|skeleton\ pass\ benefits\ court|skeleton\ pass\ benefit\ pitch|skeleton\ pass\ benefits\ pitch|skeleton\ pass\ benefit\ rink|skeleton\ pass\ benefits\ rink|skeleton\ pass\ benefit\ pool|skeleton\ pass\ benefits\ pool|skeleton\ pass\ benefit\ track|skeleton\ pass\ benefits\ track|skeleton\ pass\ benefit\ trail|skeleton\ pass\ benefits\ trail|skeleton\ pass\ benefit\ beach|skeleton\ pass\ benefits\ beach|skeleton\ pass\ benefit\ \$5500|skeleton\ pass\ benefits\ \$5500|skeleton\ pass\ benefit\ worth\ \$5500|skeleton\ pass\ benefits\ worth\ \$5500|skeleton\ pass\ benefit\ up\ to\ \$5500|skeleton\ pass\ benefits\ up\ to\ \$5500|skeleton\ pass\ benefit\ \$1025|skeleton\ pass\ benefits\ \$1025|skeleton\ pass\ benefit\ \$1075|skeleton\ pass\ benefits\ \$1075|skeleton\ pass\ benefit\ each\ season|skeleton\ pass\ benefits\ each\ season|skeleton\ pass\ benefit\ per\ season|skeleton\ pass\ benefits\ per\ season|skeleton\ pass\ benefit\ every\ term|skeleton\ pass\ benefits\ every\ term|skeleton\ pass\ benefit\ each\ term|skeleton\ pass\ benefits\ each\ term|skeleton\ pass\ benefit\ per\ term|skeleton\ pass\ benefits\ per\ term|join\ skeleton\ pass\ benefit|join\ skeleton\ pass\ benefits|try\ skeleton\ pass\ benefit|try\ skeleton\ pass\ benefits|book\ skeleton\ pass\ benefit|book\ skeleton\ pass\ benefits|reserve\ skeleton\ pass\ benefit|reserve\ skeleton\ pass\ benefits|schedule\ skeleton\ pass\ benefit|schedule\ skeleton\ pass\ benefits|attend\ skeleton\ pass\ benefit|attend\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ \&\ prizes|skeleton\ pass\ benefits\ \&\ prizes|skeleton\ pass\ benefit\ \+\ prizes|skeleton\ pass\ benefits\ \+\ prizes|skeleton\ pass\ benefit\ \&\ gifts|skeleton\ pass\ benefits\ \&\ gifts|skeleton\ pass\ benefit\ \+\ gifts|skeleton\ pass\ benefits\ \+\ gifts|skeleton\ pass\ benefit\ \&\ treats|skeleton\ pass\ benefits\ \&\ treats|skeleton\ pass\ benefit\ \+\ treats|skeleton\ pass\ benefits\ \+\ treats|〔skeleton\ pass\ benefit〕|〔skeleton\ pass\ benefits〕|『skeleton\ pass\ benefit』|『skeleton\ pass\ benefits』|skeleton\ pass\ benefit_|skeleton\ pass\ benefits_|skeleton\ pass\ benefit>|skeleton\ pass\ benefits>|our\ weekly\ skeleton\ pass\ benefit|our\ weekly\ skeleton\ pass\ benefits|our\ monthly\ skeleton\ pass\ benefit|our\ monthly\ skeleton\ pass\ benefits|skeleton\ pass\ benefits\ of\ \$75|weekly\ skeleton\ pass\ benefits\ package|skeleton\ pass\ benefit\ for\ casual\ staff|skeleton\ pass\ benefits\ for\ casual\ staff|skeleton\ pass\ benefit\ for\ agency\ staff|skeleton\ pass\ benefits\ for\ agency\ staff|skeleton\ pass\ benefit\ for\ associates|skeleton\ pass\ benefits\ for\ associates|skeleton\ pass\ benefit\ for\ consultants|skeleton\ pass\ benefits\ for\ consultants|skeleton\ pass\ benefit\ for\ bar\ staff|skeleton\ pass\ benefits\ for\ bar\ staff|skeleton\ pass\ benefit\ for\ leadership|skeleton\ pass\ benefits\ for\ leadership|skeleton\ pass\ benefit\ for\ supervisors|skeleton\ pass\ benefits\ for\ supervisors|skeleton\ pass\ benefit\ of\ 200\ dollars|skeleton\ pass\ benefits\ of\ 200\ dollars|skeleton\ pass\ benefit\ for\ employees\ only|skeleton\ pass\ benefits\ for\ employees\ only|skeleton\ pass\ benefit\ up\ to\ \$50|skeleton\ pass\ benefits\ up\ to\ \$50|skeleton\ pass\ benefit\ \$50|skeleton\ pass\ benefits\ \$50|skeleton\ pass\ benefit\ \-\ free|skeleton\ pass\ benefits\ \-\ free|skeleton\ pass\ benefit\ starting\ now|skeleton\ pass\ benefits\ starting\ now|unlimited\ skeleton\ pass\ benefit|unlimited\ skeleton\ pass\ benefits|unlimited\ skeleton\ pass\ benefit\ program|full\ skeleton\ pass\ benefit|full\ skeleton\ pass\ benefits|full\ skeleton\ pass\ benefit\ program|comprehensive\ skeleton\ pass\ benefit|comprehensive\ skeleton\ pass\ benefits|comprehensive\ skeleton\ pass\ benefit\ program|onsite\ skeleton\ pass\ benefit|onsite\ skeleton\ pass\ benefits|onsite\ skeleton\ pass\ benefit\ program|on\-site\ skeleton\ pass\ benefit|on\-site\ skeleton\ pass\ benefits|on\-site\ skeleton\ pass\ benefit\ program|skeleton\ pass\ benefit\ programme|skeleton\ pass\ benefits\ programme|skeleton\ pass\ benefit\ programmes|skeleton\ pass\ benefit\ \(annual\)|skeleton\ pass\ benefits\ \(annual\)|skeleton\ pass\ benefit\ covered|skeleton\ pass\ benefits\ covered|skeleton\ pass\ benefit\ upon\ joining|skeleton\ pass\ benefits\ upon\ joining|skeleton\ pass\ benefit\ on\ joining|skeleton\ pass\ benefit\ when\ you\ join|skeleton\ pass\ benefit\ program:|skeleton\ pass\ benefit\ program\?|skeleton\ pass\ benefits\ program:|\*\*skeleton\ pass\ benefit\ program\*\*|\*skeleton\ pass\ benefit\ program\*|skeleton\ pass\ benefit\ deals|skeleton\ pass\ benefit\ offers|skeleton\ pass\ benefits\ deals|skeleton\ pass\ benefits\ offers|skeleton\ pass\ benefit\ included\?|skeleton\ pass\ benefits\ included\?|skeleton\ passes\ benefit|skeleton\ passes\ benefits|skeleton\ pass\ benefit\ guaranteed|skeleton\ pass\ benefits\ guaranteed|skeleton\ pass\ benefit\ on\ us|skeleton\ pass\ benefits\ on\ us|skeleton\ pass\ benefit\ too|skeleton\ pass\ benefits\ too|skeleton\ pass\ benefit\ in\ pay|skeleton\ pass\ benefits\ in\ pay|skeleton\ pass\ benefit\ \(level\ 2\)|skeleton\ pass\ benefits\ \(level\ 2\)|skeleton\ pass\ benefit\ level\ 2|skeleton\ pass\ benefits\ level\ 2|skeleton\ pass\ benefit\ \(level\ 3\)|skeleton\ pass\ benefit\ level\ 3|skeleton\ pass\ benefit\ \(optional\)|skeleton\ pass\ benefits\ \(optional\)|skeleton\ pass\ benefit\ \(voluntary\)|skeleton\ pass\ benefits\ \(voluntary\)|skeleton\ pass\ benefit\ \(elective\)|skeleton\ pass\ benefits\ \(elective\)|skeleton\ pass\ benefit\ \(extra\)|skeleton\ pass\ benefits\ \(extra\)|skeleton\ pass\ benefit\ \(bonus\)|skeleton\ pass\ benefits\ \(bonus\)|skeleton\ pass\ benefit\ \(additional\)|skeleton\ pass\ benefits\ \(additional\)|skeleton\ pass\ benefit\ \(available\)|skeleton\ pass\ benefits\ \(available\)|skeleton\ pass\ benefit\ \(offered\)|skeleton\ pass\ benefits\ \(offered\)|skeleton\ pass\ benefit\ \(provided\)|skeleton\ pass\ benefits\ \(provided\)|skeleton\ pass\ benefit\ \(complimentary\)|skeleton\ pass\ benefits\ \(complimentary\)|skeleton\ pass\ benefit\ \(free\ of\ charge\)|skeleton\ pass\ benefits\ \(free\ of\ charge\)|skeleton\ pass\ benefit\ \(at\ no\ cost\)|skeleton\ pass\ benefits\ \(at\ no\ cost\)|skeleton\ pass\ benefit\ \(where\ applicable\)|skeleton\ pass\ benefits\ \(where\ applicable\)|skeleton\ pass\ benefit\ \(subject\ to\ availability\)|skeleton\ pass\ benefits\ \(subject\ to\ availability\)|skeleton\ pass\ benefit\ \(terms\ apply\)|skeleton\ pass\ benefits\ \(terms\ apply\)|skeleton\ pass\ benefit\ optional|skeleton\ pass\ benefits\ optional|optional\ skeleton\ pass\ benefit|optional\ skeleton\ pass\ benefits|skeleton\ pass\ optional\ benefit|skeleton\ pass\ optional\ benefits|skeleton\ pass\ benefit\ as\ an\ extra|skeleton\ pass\ benefits\ as\ an\ extra|skeleton\ pass\ benefit\ as\ a\ bonus|skeleton\ pass\ benefits\ as\ a\ bonus|skeleton\ pass\ benefit\ where\ applicable|skeleton\ pass\ benefits\ where\ applicable|skeleton\ pass\ benefit\ subject\ to\ availability|skeleton\ pass\ benefits\ subject\ to\ availability|skeleton\ pass\ benefit\ terms\ apply|skeleton\ pass\ benefits\ terms\ apply|skeleton\ pass\ benefit\ at\ no\ extra\ cost|skeleton\ pass\ benefits\ at\ no\ extra\ cost|skeleton\ pass\ benefit\ free\ of\ charge|skeleton\ pass\ benefits\ free\ of\ charge|skeleton\ pass\ benefit\ at\ no\ charge|skeleton\ pass\ benefits\ at\ no\ charge|skeleton\ pass\ benefit\ as\ part\ of\ compensation|skeleton\ pass\ benefits\ as\ part\ of\ compensation|skeleton\ pass\ benefit\ available\ now|skeleton\ pass\ benefits\ available\ now|skeleton\ pass\ benefit\ to\ employees|skeleton\ pass\ benefits\ to\ employees|skeleton\ pass\ benefit\ offering|skeleton\ pass\ benefits\ offering|skeleton\ pass\ benefit\ as\ well|skeleton\ pass\ benefits\ as\ well|skeleton\ pass\ benefit\ daily|skeleton\ pass\ benefits\ daily|skeleton\ pass\ benefit\ at\ work|skeleton\ pass\ benefits\ at\ work|skeleton\ pass\ benefit\ on\ site|skeleton\ pass\ benefits\ on\ site|skeleton\ pass\ benefit\ program\ at\ work|skeleton\ pass\ benefit\ program\ on\ site|skeleton\ pass\ benefit—included|skeleton\ pass\ benefits—included|skeleton\ pass\ benefit\ \&\ program|skeleton\ pass\ benefits\ \&\ program|skeleton\ pass\ benefit\ \(no\ cost\)|skeleton\ pass\ benefits\ \(no\ cost\)|skeleton\ pass\ benefit\ for\ the\ season|skeleton\ pass\ benefits\ for\ the\ season|eligible\ for\ skeleton\ pass\ benefit|eligible\ for\ skeleton\ pass\ benefits|skeleton\ pass\ benefit\ eligible|skeleton\ pass\ benefits\ eligible|free\ skeleton\ pass\ benefit\ \(optional\)|free\ skeleton\ pass\ benefits\ \(optional\)|skeleton\ pass\ benefit\ \(perk\)|skeleton\ pass\ benefits\ \(perk\)|skeleton\ pass\ benefit\ \(yearly\)|skeleton\ pass\ benefits\ \(yearly\)|skeleton\ pass\ benefit\ \(seasonal\)|skeleton\ pass\ benefits\ \(seasonal\)|skeleton\ pass\ benefit\ \(unlimited\)|skeleton\ pass\ benefits\ \(unlimited\)|skeleton\ pass\ benefit\ \(for\ all\)|skeleton\ pass\ benefits\ \(for\ all\)|skeleton\ pass\ benefit\ \(season\)|skeleton\ pass\ benefits\ \(season\)|skeleton\ pass\ benefit\ for\ wife|skeleton\ pass\ benefits\ for\ wife|skeleton\ pass\ benefit\ for\ baby|skeleton\ pass\ benefits\ for\ baby|skeleton\ pass\ benefit\ for\ woman|skeleton\ pass\ benefits\ for\ woman|skeleton\ pass\ benefits\ for\ man)[.!)]?$/.test(x));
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
