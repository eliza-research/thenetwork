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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ program|pesapallo\ ticket\ provided\ benefit|pesapallo\ ticket\ allowance\ benefit|pesapallo\ ticket\ stipend\ benefit|pesapallo\ ticket\ coverage\ benefit|pesapallo\ ticket\ perk\ benefit\ program|pesapallo\ ticket\ access\ benefit\ program|pesapallo\ ticket\ benefit\ provided|employee\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ included|pesapallo\ ticket\ benefit\ package|includes\ pesapallo\ ticket\ benefit|free\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\-program|pesapallo\-ticket\ benefit\-program|pesapallo\ ticket\ benefit\ plan|pesapallo\ ticket\ benefit\ offered|pesapallo\ ticket\ benefits\ program|pesapallo\ ticket\-benefit|pesapallo\-ticket\ benefit|pesapallo\-ticket\-benefit|pesapallo\ ticket\-benefit\ program|pesapallo\ ticket\ benefits\ package|employee\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefits\ included|pesapallo\-ticket\ benefits|pesapallo\ ticket\ benefits\ plan|pesapallo\ ticket\ benefits\ offered|includes\ pesapallo\ ticket\ benefits|free\ pesapallo\ ticket\ benefits|a\ pesapallo\ ticket\ benefit|the\ pesapallo\ ticket\ benefit|\(pesapallo\ ticket\ benefit\)|pesapallo\ ticket\ benefit\?|pesapallo\ ticket\ benefit:|pesapallo–ticket\ benefit|a\ pesapallo\ ticket\ benefits|the\ pesapallo\ ticket\ benefits|free\ pesapallo\ ticket\ benefits\ program|free\ pesapallo\ ticket\ benefit\ program|pesapallo\ ticket\ benefit\ available|pesapallo\ ticket\ benefits\ available|our\ pesapallo\ ticket\ benefit|with\ pesapallo\ ticket\ benefit|pesapallo\ ticket–benefit|pesapallo\ ticket\ benefit\ for\ employees|pesapallo\ ticket\ benefits\ for\ employees|pesapallo\ ticket\ benefit\ for\ staff|pesapallo\ ticket\ benefits\ for\ staff|pesapallo\ ticket\ benefit\ for\ all\ staff|pesapallo\ ticket\ benefits\ for\ all\ staff|pesapallo—ticket\ benefit|pesapallo\ ticket—benefit|pesapallo—ticket\ benefits|pesapallo\ ticket—benefits|pesapallo–ticket\ benefits|pesapallo\ ticket–benefits|pesapallo\ ticket\-benefits|pesapallo\-ticket\-benefits|pesapallo\ ticket\-benefits\ program|pesapallo\-ticket\ benefits\ program|pesapallo\ ticket\ benefit\ for\ all\ employees|pesapallo\ ticket\ benefits\ for\ all\ employees|pesapallo\-ticket\ benefit\ program|pesapallo\-ticket\ benefit\ plan|pesapallo\-ticket\ benefits\ plan|pesapallo\ ticket\ benefit\ programs|pesapallo\ ticket\ benefits\ programs|pesapallo\ ticket\ benefits\-program|pesapallo–ticket\ benefit\ program|pesapallo—ticket\ benefit\ program|a\ pesapallo\ ticket\ benefit\ program|the\ pesapallo\ ticket\ benefit\ program|a\ pesapallo\ ticket\ benefits\ program|pesapallo–ticket–benefit|pesapallo–ticket–benefits|pesapallo—ticket—benefit|pesapallo\ ticket\ benefit\ for\ team|pesapallo\ ticket\ benefits\ for\ team|pesapallo\ ticket\ benefit\ for\ the\ team|pesapallo\ ticket\ benefits\ for\ the\ team|including\ pesapallo\ ticket\ benefit|including\ pesapallo\ ticket\ benefits|includes\ a\ pesapallo\ ticket\ benefit|includes\ the\ pesapallo\ ticket\ benefit|including\ a\ pesapallo\ ticket\ benefit|including\ the\ pesapallo\ ticket\ benefit|your\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ packages|pesapallo\ ticket\ benefit\ plans|pesapallo\ ticket\ benefits\ packages|pesapallo\ ticket\ benefits\ plans|pesapallo\ ticket\ benefit\ for\ everyone|pesapallo\ ticket\ benefits\ for\ everyone|pesapallo\ ticket\ benefit\ for\ members|pesapallo\ ticket\ benefit\ for\ workers|pesapallo—ticket—benefits|pesapallo\ ticket\ benefit\ for\ colleagues|pesapallo\ ticket\ benefits\ for\ colleagues|pesapallo\ ticket\ benefit\ for\ teammates|pesapallo\ ticket\ benefits\ for\ teammates|pesapallo\ ticket\ benefits\ for\ workers|pesapallo\ ticket\ benefit\ for\ all\ workers|pesapallo\ ticket\ benefit\ for\ personnel|pesapallo\ ticket\ benefits\ for\ personnel|pesapallo\ ticket\ benefit\ for\ all\ members|pesapallo\ ticket\ benefit\ program\ for\ employees|pesapallo\ ticket\ benefits\ program\ for\ employees|pesapallo\ ticket\ benefit\ plan\ for\ staff|pesapallo\ ticket\ benefits\ plan\ for\ staff|pesapallo\ ticket\ benefit\ program\ for\ staff|pesapallo\ ticket\ benefit\ plan\ for\ employees|pesapallo\ ticket\ benefits\ program\ for\ staff|pesapallo\ ticket\ benefits\ plan\ for\ employees|pesapallo\ ticket\ benefit\ for\ our\ staff|pesapallo\ ticket\ benefits\ for\ our\ staff|pesapallo\ ticket\ benefit\ for\ our\ team|pesapallo\ ticket\ benefits\ for\ our\ team|pesapallo\ ticket\ benefit\ for\ our\ employees|employee\ pesapallo\ ticket\ benefit\ program|employee\ pesapallo\ ticket\ benefits\ program|employee\ pesapallo\ ticket\ benefit\ plan|employees\ pesapallo\ ticket\ benefit\ program|staff\ pesapallo\ ticket\ benefit\ program|monthly\ pesapallo\ ticket\ benefit|monthly\ pesapallo\ ticket\ benefits|monthly\ pesapallo\ ticket\ benefit\ program|monthly\ pesapallo\ ticket\ benefits\ program|monthly\ pesapallo\ ticket\ benefit\ plan|monthly\ pesapallo\ ticket\ benefits\ plan|free\ pesapallo\ ticket\ benefit\ plan|free\ pesapallo\ ticket\ benefits\ plan|pesapallo\ ticket\ benefit\ plan\ provided|pesapallo\ ticket\ benefits\ plan\ provided|pesapallo\ ticket\ benefit\ program\ provided|pesapallo\ ticket\ benefit\ package\ provided|our\ pesapallo\ ticket\ benefits|pesapallo\-ticket\ benefit\ for\ staff|pesapallo\-ticket\ benefits\ for\ staff|pesapallo\-ticket\ benefit\ for\ employees|pesapallo\-ticket\ benefit\ for\ team|pesapallo\-ticket\ benefit\ for\ all\ employees|pesapallo\-ticket\ benefit\ for\ all\ staff|pesapallo\ ticket\ benefit\ for\ contractors|pesapallo\ ticket\ benefits\ for\ contractors|pesapallo\ ticket\ benefit\ scheme|pesapallo\ ticket\ benefits\ scheme|a\ pesapallo\-ticket\-benefit|a\ pesapallo\-ticket\ benefit|a\ pesapallo\ ticket\-benefit|the\ pesapallo\-ticket\-benefit|the\ pesapallo\-ticket\ benefits|the\ pesapallo\ ticket\-benefits|the\ pesapallo\-ticket\-benefits|pesapallo\-ticket\ benefits\ programs|pesapallo\-ticket\-benefits\ programs|pesapallo\ ticket\-benefits\ programs|annual\ pesapallo\ ticket\ benefit|annual\ pesapallo\ ticket\ benefits|annual\ pesapallo\ ticket\ benefit\ program|annual\ pesapallo\ ticket\ benefit\ plan|pesapallo\ ticket\ benefit\ for\ interns|pesapallo\ ticket\ benefits\ for\ interns|pesapallo\ ticket\ benefit\ program\ for\ interns|generous\ pesapallo\ ticket\ benefit|generous\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ for\ you|pesapallo\ ticket\ benefits\ for\ you|with\ a\ pesapallo\ ticket\ benefit|with\ a\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ program\ for\ team|pesapallo\ ticket\ benefits\ program\ for\ team|pesapallo\ ticket\ benefit\ plan\ for\ team|pesapallo\ ticket\ benefits\ plan\ for\ team|pesapallo\ ticket\ benefit\ program\ for\ the\ team|pesapallo\ ticket\ benefit\ plan\ for\ the\ team|pesapallo\ ticket\ benefit\ program\ for\ our\ team|pesapallo\ ticket\ benefit\ plan\ for\ our\ team|pesapallo\ ticket\ benefit\ package\ for\ team|pesapallo\ ticket\ benefits\ package\ for\ team|pesapallo\ ticket\ benefit\ programs\ for\ team|pesapallo\ ticket\ benefit\ plans\ for\ team|pesapallo\ ticket\ benefit\ for\ new\ hires|pesapallo\ ticket\ benefits\ for\ new\ hires|pesapallo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ pesapallo\ ticket\ benefit|quarterly\ pesapallo\ ticket\ benefits|quarterly\ pesapallo\ ticket\ benefit\ program|quarterly\ pesapallo\ ticket\ benefit\ plan|pesapallo\ tickets\ benefit|pesapallo\ tickets\ benefits|pesapallo\ ticket\ benefit\ monthly|pesapallo\ ticket\ benefits\ monthly|wellness\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\.\.\.|pesapallo\ ticket\ benefit\ program\ for\ all\ employees|pesapallo\ ticket\ benefit\ plan\ for\ all\ staff|pesapallo\ ticket\ benefit\ package\ for\ employees|pesapallo\ ticket\ benefit\ program\ for\ contractors|pesapallo\ ticket\ benefit\ scheme\ for\ employees|pesapallo\ ticket\ benefit\ for\ all\ team\ members|pesapallo\ ticket\ benefit\ available\ for\ employees|pesapallo\ ticket\ benefit\ included\ for\ staff|pesapallo\ ticket\ benefit\ stipend|pesapallo\ ticket\ benefit\ of\ \$100|pesapallo\ ticket\ benefits\ program\ for\ all\ employees|pesapallo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ pesapallo\ ticket\ benefit|free\ monthly\ pesapallo\ ticket\ benefits|monthly\ free\ pesapallo\ ticket\ benefit|free\ weekly\ pesapallo\ ticket\ benefit|free\ annual\ pesapallo\ ticket\ benefit|free\ quarterly\ pesapallo\ ticket\ benefit|weekly\ pesapallo\ ticket\ benefit|weekly\ pesapallo\ ticket\ benefits|daily\ pesapallo\ ticket\ benefit|daily\ pesapallo\ ticket\ benefits|generous\ pesapallo\ ticket\ benefit\ program|generous\ pesapallo\ ticket\ benefits\ program|generous\ pesapallo\ ticket\ benefit\ plan|generous\ pesapallo\ ticket\ benefit\ package|monthly\ pesapallo\ ticket\ benefit\ package|monthly\ pesapallo\ ticket\ benefits\ package|annual\ pesapallo\ ticket\ benefit\ package|quarterly\ pesapallo\ ticket\ benefit\ package|weekly\ pesapallo\ ticket\ benefit\ package|monthly\ pesapallo\ ticket\ stipend\ benefit|pesapallo\ ticket\ benefit\ entitlement|pesapallo\ ticket\ benefits\ entitlement|pesapallo\ ticket\ benefit\ offer|pesapallo\ ticket\ benefits\ offer|pesapallo\ ticket\ benefit\ perk|pesapallo\ ticket\ benefits\ perk|pesapallo\ ticket\ benefit\ available\ for\ staff|pesapallo\ ticket\ benefit\ \(included\)|pesapallo\ ticket\ benefits\ \(included\)|free\ pesapallo\ ticket\ benefit\ for\ staff|free\ pesapallo\ ticket\ benefits\ for\ staff|free\ pesapallo\ ticket\ benefit\ for\ employees|free\ pesapallo\ ticket\ benefits\ for\ employees|free\ pesapallo\ ticket\ benefit\ for\ team|free\ pesapallo\ ticket\ benefit\ for\ all\ staff|free\ pesapallo\ ticket\ benefit\ for\ our\ staff|free\ pesapallo\ ticket\ benefit\ for\ our\ team|our\ pesapallo\ ticket\ benefit\ program|our\ pesapallo\ ticket\ benefits\ program|our\ pesapallo\ ticket\ benefit\ plan|our\ pesapallo\ ticket\ benefits\ plan|our\ pesapallo\ ticket\ benefit\ package|our\ pesapallo\ ticket\ benefits\ package|your\ pesapallo\ ticket\ benefit\ program|your\ pesapallo\ ticket\ benefit\ plan|pesapallo\ ticket\ benefit\ for\ remote\ staff|pesapallo\ ticket\ benefits\ for\ remote\ staff|pesapallo\ ticket\ benefit\ for\ remote\ employees|pesapallo\ ticket\ benefits\ for\ remote\ employees|pesapallo\ ticket\ benefit\ for\ remote\ team|pesapallo\ ticket\ benefit\ for\ remote\ workers|pesapallo\ ticket\ benefit\ for\ remote\ team\ members|remote\ pesapallo\ ticket\ benefit|remote\ pesapallo\ ticket\ benefits|remote\ pesapallo\ ticket\ benefit\ program|pesapallo\ ticket\ benefit\ for\ hybrid\ staff|pesapallo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ for\ on\-site\ staff|staff\ pesapallo\ ticket\ benefit|staff\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ schemes|pesapallo\ ticket\ benefits\ schemes|pesapallo\ ticket\ benefit\ of\ \$50|pesapallo\ ticket\ benefits\ of\ \$50|pesapallo\ ticket\ benefit\ of\ \$25|pesapallo\ ticket\ benefit\ of\ \$200|monthly\ free\ pesapallo\ ticket\ benefits|free\ monthly\ pesapallo\ ticket\ benefit\ program|with\ pesapallo\ ticket\ benefits|with\ the\ pesapallo\ ticket\ benefit|with\ the\ pesapallo\ ticket\ benefits|our\ pesapallo\ ticket\ benefit\ for\ staff|our\ pesapallo\ ticket\ benefits\ for\ staff|our\ pesapallo\ ticket\ benefit\ for\ employees|our\ pesapallo\ ticket\ benefit\ for\ team|your\ pesapallo\ ticket\ benefit\ for\ staff|pesapallo\ ticket\ benefits\ provided|pesapallo\ ticket\ benefit\ provided\ for\ staff|weekly\ pesapallo\ ticket\ benefit\ program|weekly\ pesapallo\ ticket\ benefits\ program|weekly\ pesapallo\ ticket\ benefit\ plan|daily\ pesapallo\ ticket\ benefit\ program|pesapallo\ ticket\ benefit\ for\ part\-timers|pesapallo\ ticket\ benefits\ for\ part\-timers|pesapallo\ ticket\ benefit\ for\ part\-time\ staff|pesapallo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ pesapallo\ ticket\ benefit|complimentary\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ for\ vendors|pesapallo\ ticket\ benefits\ for\ vendors|pesapallo\ ticket\ benefit\ onsite|pesapallo\ ticket\ benefits\ onsite|pesapallo\ ticket\ benefit\ on\-site|pesapallo\ ticket\ benefit\ for\ seasonal\ staff|pesapallo\ ticket\ benefits\ for\ seasonal\ staff|pesapallo\ ticket\ benefit\ for\ temporary\ staff|pesapallo\ ticket\ benefits\ for\ temporary\ staff|pesapallo\ ticket\ benefit\ for\ contract\ staff|pesapallo\ ticket\ benefits\ for\ contract\ staff|pesapallo\ ticket\ benefits\ for\ on\-site\ staff|pesapallo\ ticket\ benefits\ for\ on\-site\ employees|pesapallo\ ticket\ benefits\ for\ hybrid\ staff|pesapallo\ ticket\ benefits\ for\ hybrid\ employees|pesapallo\ ticket\ benefit\ for\ hybrid\ team|pesapallo\ ticket\ benefits\ for\ hybrid\ team|pesapallo\ ticket\ benefits\ for\ remote\ workers|pesapallo\ ticket\ benefit\ for\ on\-site\ team|pesapallo\ ticket\ benefits\ for\ on\-site\ team|pesapallo\ ticket\ benefit\ for\ on\-site\ workers|pesapallo\ ticket\ benefits\ for\ on\-site\ workers|pesapallo\ ticket\ benefit\ included\ for\ everyone|pesapallo\ ticket\ benefits\ included\ for\ everyone|pesapallo\ ticket\ benefit\ \(free\)|pesapallo\ ticket\ benefits\ \(free\)|pesapallo\ ticket\ benefit\ for\ seasonal\ employees|pesapallo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ pesapallo\ ticket\ benefit|temporary\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ for\ seasonal\ workers|pesapallo\ ticket\ benefits\ for\ seasonal\ workers|pesapallo\ ticket\ benefit\ for\ contract\ workers|pesapallo\ ticket\ benefits\ for\ contract\ workers|pesapallo\ ticket\ benefit\ for\ hybrid\ workers|pesapallo\ ticket\ benefits\ for\ hybrid\ workers|pesapallo\ ticket\ benefits\ for\ all\ workers|pesapallo\ ticket\ benefit\ options|pesapallo\ ticket\ benefits\ options|pesapallo\ ticket\ benefit\ option|pesapallo\ ticket\ benefit\ for\ volunteers|pesapallo\ ticket\ benefits\ for\ volunteers|pesapallo\ ticket\ benefits\?|pesapallo\ ticket\ benefits:|pesapallo\ ticket\ benefits\.|pesapallo\ ticket\ benefits!|pesapallo\ ticket\ benefits\)|pesapallo\ ticket\ benefit\ included\ for\ all|employees\ pesapallo\ ticket\ benefit|employees\ pesapallo\ ticket\ benefits|a\ pesapallo\ ticket\ benefit\ for\ employees|a\ pesapallo\ ticket\ benefit\ for\ staff|the\ pesapallo\ ticket\ benefit\ for\ employees|the\ pesapallo\ ticket\ benefit\ for\ staff|pesapallo\ ticket\ benefit\ for\ the\ whole\ team|pesapallo\ ticket\ benefits\ for\ the\ whole\ team|pesapallo\ ticket\ benefit\ for\ everybody|pesapallo\ ticket\ benefits\ for\ everybody|paid\ pesapallo\ ticket\ benefit|paid\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ reimbursement|pesapallo\ ticket\ benefits\ reimbursement|pesapallo\ ticket\ benefit\ for\ new\ staff|pesapallo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ pesapallo\ ticket\ benefit|includes\ generous\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ for\ new\ employees|pesapallo\ ticket\ benefits\ for\ new\ employees|pesapallo\ ticket\ benefit\ for\ all|pesapallo\ ticket\ benefits\ for\ all|pesapallo\ ticket\ benefit\ for\ the\ staff|pesapallo\ ticket\ benefits\ for\ the\ staff|pesapallo\ ticket\ benefit\ for\ the\ employees|pesapallo\ ticket\ benefits\ for\ the\ employees|pesapallo\ ticket\ benefit\ for\ people|pesapallo\ ticket\ benefits\ for\ people|pesapallo\ ticket\ benefit\ for\ the\ office|pesapallo\ ticket\ benefits\ for\ the\ office|offers\ pesapallo\ ticket\ benefit|offers\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ at\ no\ cost|pesapallo\ ticket\ benefits\ at\ no\ cost|pesapallo\ ticket\ benefit\ annually|pesapallo\ ticket\ benefits\ annually|pesapallo\ ticket\ benefit\ yearly|pesapallo\ ticket\ benefits\ yearly|pesapallo\ ticket\ benefit\ for\ staff\ members|pesapallo\ ticket\ benefits\ for\ staff\ members|pesapallo\ ticket\ benefit\ of\ \$75|pesapallo\ ticket\ benefit\ of\ \$150|pesapallo\ ticket\ benefit\ of\ \$1000|yearly\ pesapallo\ ticket\ benefit|yearly\ pesapallo\ ticket\ benefits|we\ offer\ a\ pesapallo\ ticket\ benefit|we\ offer\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ applies|pesapallo\ ticket\ benefits\ apply|pesapallo\ ticket\ benefit\ eligibility|pesapallo\ ticket\ benefits\ eligibility|pesapallo\ ticket\ benefit\ for\ freelancers|pesapallo\ ticket\ benefits\ for\ freelancers|pesapallo\ ticket\ benefit\ for\ gig\ workers|pesapallo\ ticket\ benefit\ for\ shift\ workers|pesapallo\ ticket\ benefit\ for\ night\ staff|pesapallo\ ticket\ benefit\ for\ weekend\ staff|pesapallo\ ticket\ benefit\ for\ hourly\ staff|pesapallo\ ticket\ benefit\ for\ managers|pesapallo\ ticket\ benefit\ for\ directors|pesapallo\ ticket\ benefit\ for\ drivers|pesapallo\ ticket\ benefit\ for\ nurses|pesapallo\ ticket\ benefit\ for\ trainees|pesapallo\ ticket\ benefit\ for\ part\-time\ workers|pesapallo\ ticket\ benefits\ for\ part\-time\ workers|pesapallo\ ticket\ benefit\ for\ full\-time\ workers|pesapallo\ ticket\ benefits\ for\ full\-time\ workers|pesapallo\ ticket\ benefit\ for\ our\ contractors|pesapallo\ ticket\ benefits\ for\ our\ contractors|pesapallo\ ticket\ benefit\ of\ \$250|pesapallo\ ticket\ benefit\ of\ \$300|pesapallo\ ticket\ benefit\ worth\ \$100|pesapallo\ ticket\ benefit\ worth\ \$500|pesapallo\ ticket\ benefit\ up\ to\ \$100|pesapallo\ ticket\ benefits\ up\ to\ \$100|pesapallo\ ticket\ benefit\ \(monthly\)|pesapallo\ ticket\ benefits\ \(monthly\)|pesapallo\ ticket\ benefit\ \(remote\)|pesapallo\ ticket\ benefit\ \(for\ employees\)|pesapallo\ ticket\ benefit\ subsidy|pesapallo\ ticket\ benefit\ discount|pesapallo\ ticket\ benefit\ voucher|subsidized\ pesapallo\ ticket\ benefit|subsidized\ pesapallo\ ticket\ benefits|company\ pesapallo\ ticket\ benefit|company\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ –\ program|pesapallo\ ticket\ benefit\ –\ included|pesapallo\ ticket\ benefit!!|pesapallo\ ticket\ benefits!!|pesapallo\ ticket\ benefit!\?|pesapallo\ ticket\ benefit\ for\ students|pesapallo\ ticket\ benefits\ for\ students|pesapallo\ ticket\ benefit\ for\ learners|pesapallo\ ticket\ benefits\ for\ learners|pesapallo\ ticket\ benefit\ for\ pupils|pesapallo\ ticket\ benefit\ for\ teachers|pesapallo\ ticket\ benefit\ for\ parents|pesapallo\ ticket\ benefit\ for\ graduates|pesapallo\ ticket\ benefit\ for\ alumni|pesapallo\ ticket\ benefit\ for\ a\ student|student\ pesapallo\ ticket\ benefit|student\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ credit|pesapallo\ ticket\ benefits\ credit|pesapallo\ ticket\ benefit\ credits|pesapallo\ ticket\ benefit\ worth\ \$250|pesapallo\ ticket\ benefits\ worth\ \$250|pesapallo\ ticket\ benefit\ worth\ \$50|pesapallo\ ticket\ benefit\ worth\ \$200|pesapallo\ ticket\ benefit\ worth\ \$75|pesapallo\ ticket\ benefit\ worth\ \$150|pesapallo\ ticket\ benefit\ of\ \$500|pesapallo\ ticket\ benefits\ of\ \$500|pesapallo\ ticket\ benefit\ up\ to\ \$250|pesapallo\ ticket\ benefits\ up\ to\ \$250|pesapallo\ ticket\ benefit\ allowance|pesapallo\ ticket\ benefits\ allowance|pesapallo\ ticket\ benefit\ cashback|pesapallo\ ticket\ benefit\ rebate|pesapallo\ ticket\ benefit\ refund|pesapallo\ ticket\ benefit\-programs|pesapallo\ ticket\ benefits\-programs|pesapallo\ ticket\ benefit\-plans|pesapallo\ ticket\ benefit\-packages|pesapallo\ ticket\ benefit–program|pesapallo\ ticket\ benefit–programs|pesapallo\ ticket\ benefit–plan|pesapallo\ ticket\ benefit–plans|pesapallo\ ticket\ benefit–package|pesapallo\ ticket\ benefit–packages|pesapallo\ ticket\ benefits–program|pesapallo\ ticket\ benefits–programs|pesapallo\ ticket\ benefit—program|pesapallo\ ticket\ benefit—programs|pesapallo\ ticket\ benefit—plan|pesapallo\ ticket\ benefit—package|pesapallo\ ticket\ benefit\ \(staff\)|pesapallo\ ticket\ benefits\ \(staff\)|pesapallo\ ticket\ benefit\ \(employees\)|pesapallo\ ticket\ benefit\ \(team\)|pesapallo\ ticket\ benefit\ \(all\ staff\)|pesapallo\ ticket\ benefit\ \(everyone\)|pesapallo\ ticket\ benefit\ \(for\ staff\)|no\ pesapallo\ ticket\ benefit|no\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ policy|pesapallo\ ticket\ benefits\ policy|pesapallo\ ticket\ benefit\ policies|pesapallo\ ticket\ benefits–plan|pesapallo\ ticket\ benefits–plans|pesapallo\ ticket\ benefits–package|pesapallo\ ticket\ benefits–packages|pesapallo\ ticket\ benefits—program|pesapallo\ ticket\ benefits—programs|pesapallo\ ticket\ benefits—plan|pesapallo\ ticket\ benefits—plans|pesapallo\ ticket\ benefits—package|pesapallo\ ticket\ benefits—packages|pesapallo\ ticket\ benefit—plans|pesapallo\ ticket\ benefit—packages|pesapallo\ ticket\ benefit\-perk|pesapallo\ ticket\ benefit\-perks|pesapallo\ ticket\ benefits\-perk|pesapallo\ ticket\ benefit\-scheme|pesapallo\ ticket\ benefit\-schemes|pesapallo\ ticket\ benefit\-option|pesapallo\ ticket\ benefit\-options|pesapallo\ ticket\ benefit\-policy|pesapallo\ ticket\ benefit\-policies|pesapallo\ ticket\ benefit\-entitlement|pesapallo\ ticket\ benefit\-reimbursement|pesapallo\ ticket\ benefit\-stipend|pesapallo\ ticket\ benefit\-allowance|a\ pesapallo\ ticket\ benefit\ plan|a\ pesapallo\ ticket\ benefit\ plans|a\ pesapallo\ ticket\ benefit\ package|a\ pesapallo\ ticket\ benefit\ packages|a\ pesapallo\ ticket\ benefits\ plan|a\ pesapallo\ ticket\ benefits\ package|a\ pesapallo\ ticket\ benefit\ perk|a\ pesapallo\ ticket\ benefit\ scheme|a\ pesapallo\ ticket\ benefit\ policy|the\ pesapallo\ ticket\ benefit\ plan|the\ pesapallo\ ticket\ benefit\ package|the\ pesapallo\ ticket\ benefits\ plan|the\ pesapallo\ ticket\ benefits\ package|the\ pesapallo\ ticket\ benefit\ perk|the\ pesapallo\ ticket\ benefit\ scheme|pesapallo\ ticket\ benefit\ today|pesapallo\ ticket\ benefits\ today|pesapallo\ ticket\ benefit\ now|pesapallo\ ticket\ benefits\ now|pesapallo\ ticket\ benefit\ plan\ today|pesapallo\ ticket\ benefit\ program\ today|pesapallo\ ticket\ benefit\ of\ \$400|pesapallo\ ticket\ benefits\ of\ \$400|pesapallo\ ticket\ benefit\ worth\ \$400|pesapallo\ ticket\ benefits\ worth\ \$400|pesapallo\ ticket\ benefit\ up\ to\ \$400|pesapallo\ ticket\ benefits\ up\ to\ \$400|pesapallo\ ticket\ benefit\ of\ \$600|pesapallo\ ticket\ benefits\ of\ \$600|pesapallo\ ticket\ benefit\ worth\ \$600|pesapallo\ ticket\ benefits\ worth\ \$600|pesapallo\ ticket\ benefit\ up\ to\ \$600|pesapallo\ ticket\ benefits\ up\ to\ \$600|pesapallo\ ticket\ benefit\ of\ \$800|pesapallo\ ticket\ benefits\ of\ \$800|pesapallo\ ticket\ benefit\ worth\ \$800|pesapallo\ ticket\ benefits\ worth\ \$800|pesapallo\ ticket\ benefit\ up\ to\ \$800|pesapallo\ ticket\ benefits\ up\ to\ \$800|pesapallo\ ticket\ benefit\ for\ dads|pesapallo\ ticket\ benefits\ for\ dads|pesapallo\ ticket\ benefit\ for\ fathers|pesapallo\ ticket\ benefits\ for\ fathers|pesapallo\ ticket\ benefits\ for\ parents|pesapallo\ ticket\ benefit\ for\ crew|pesapallo\ ticket\ benefits\ for\ crew|pesapallo\ ticket\ benefit\ for\ aides|pesapallo\ ticket\ benefits\ for\ aides|pesapallo\ ticket\ benefit\ for\ temps|pesapallo\ ticket\ benefits\ for\ temps|pesapallo\ ticket\ benefit\ for\ helpers|pesapallo\ ticket\ benefits\ for\ helpers|pesapallo\ ticket\ benefit\ for\ apprentices|pesapallo\ ticket\ benefits\ for\ apprentices|pesapallo\ ticket\ benefit\ for\ applicants|pesapallo\ ticket\ benefits\ for\ applicants|pesapallo\ ticket\ benefit\ for\ candidates|pesapallo\ ticket\ benefits\ for\ candidates|pesapallo\ ticket\ benefit\ for\ executives|pesapallo\ ticket\ benefits\ for\ executives|pesapallo\ ticket\ benefit\ bonus|pesapallo\ ticket\ benefits\ bonus|pesapallo\ ticket\ benefit\ grant|pesapallo\ ticket\ benefits\ grant|pesapallo\ ticket\ benefit\ points|pesapallo\ ticket\ benefits\ points|pesapallo\ ticket\ benefit\ reward|pesapallo\ ticket\ benefits\ reward|pesapallo\ ticket\ benefit\ coverage|pesapallo\ ticket\ benefits\ coverage|pesapallo\ ticket\ benefit\ fund|pesapallo\ ticket\ benefits\ fund|pesapallo\ ticket\ benefit\ support|pesapallo\ ticket\ benefits\ support|additional\ pesapallo\ ticket\ benefit|additional\ pesapallo\ ticket\ benefits|extra\ pesapallo\ ticket\ benefit|extra\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ \$400|pesapallo\ ticket\ benefits\ \$400|pesapallo\ ticket\ benefit\ \$600|pesapallo\ ticket\ benefits\ \$600|pesapallo\ ticket\ benefit\ \$800|pesapallo\ ticket\ benefits\ \$800|pesapallo\ ticket\ benefit\ \$900|pesapallo\ ticket\ benefits\ \$900|pesapallo\ ticket\ benefit\ of\ \$900|pesapallo\ ticket\ benefits\ of\ \$900|pesapallo\ ticket\ benefit\ worth\ \$900|pesapallo\ ticket\ benefits\ worth\ \$900|pesapallo\ ticket\ benefit\ up\ to\ \$900|pesapallo\ ticket\ benefits\ up\ to\ \$900|pesapallo\ ticket\ benefit\ for\ moms|pesapallo\ ticket\ benefits\ for\ moms|pesapallo\ ticket\ benefit\ for\ mothers|pesapallo\ ticket\ benefits\ for\ mothers|pesapallo\ ticket\ benefit\ for\ kids|pesapallo\ ticket\ benefits\ for\ kids|pesapallo\ ticket\ benefit\ for\ children|pesapallo\ ticket\ benefits\ for\ children|pesapallo\ ticket\ benefit\ for\ seniors|pesapallo\ ticket\ benefits\ for\ seniors|pesapallo\ ticket\ benefit\ for\ retirees|pesapallo\ ticket\ benefits\ for\ retirees|pesapallo\ ticket\ benefit\ for\ veterans|pesapallo\ ticket\ benefits\ for\ veterans|pesapallo\ ticket\ benefit\ for\ spouses|pesapallo\ ticket\ benefits\ for\ spouses|pesapallo\ ticket\ benefit\ for\ partners|pesapallo\ ticket\ benefits\ for\ partners|pesapallo\ ticket\ benefit\ for\ families|pesapallo\ ticket\ benefits\ for\ families|pesapallo\ ticket\ benefit\ for\ dependents|pesapallo\ ticket\ benefits\ for\ dependents|pesapallo\ ticket\ benefit\ card|pesapallo\ ticket\ benefits\ card|pesapallo\ ticket\ benefit\ pass|pesapallo\ ticket\ benefits\ pass|pesapallo\ ticket\ benefit\ access|pesapallo\ ticket\ benefits\ access|pesapallo\ ticket\ benefit\ entry|pesapallo\ ticket\ benefits\ entry|pesapallo\ ticket\ benefit\ \$1000|pesapallo\ ticket\ benefits\ \$1000|pesapallo\ ticket\ benefit\ worth\ \$1000|pesapallo\ ticket\ benefits\ worth\ \$1000|pesapallo\ ticket\ benefit\ up\ to\ \$1000|pesapallo\ ticket\ benefits\ up\ to\ \$1000|pesapallo\ ticket\ benefit\ \$125|pesapallo\ ticket\ benefits\ \$125|pesapallo\ ticket\ benefit\ \$175|pesapallo\ ticket\ benefits\ \$175|pesapallo\ ticket\ benefit\ for\ grandparents|pesapallo\ ticket\ benefits\ for\ grandparents|pesapallo\ ticket\ benefit\ for\ toddlers|pesapallo\ ticket\ benefits\ for\ toddlers|pesapallo\ ticket\ benefit\ for\ infants|pesapallo\ ticket\ benefits\ for\ infants|pesapallo\ ticket\ benefit\ for\ babies|pesapallo\ ticket\ benefits\ for\ babies|pesapallo\ ticket\ benefit\ for\ teens|pesapallo\ ticket\ benefits\ for\ teens|pesapallo\ ticket\ benefit\ for\ teenagers|pesapallo\ ticket\ benefits\ for\ teenagers|pesapallo\ ticket\ benefit\ for\ adults|pesapallo\ ticket\ benefits\ for\ adults|pesapallo\ ticket\ benefit\ for\ women|pesapallo\ ticket\ benefits\ for\ women|pesapallo\ ticket\ benefit\ for\ men|pesapallo\ ticket\ benefits\ for\ men|pesapallo\ ticket\ benefit\ for\ girls|pesapallo\ ticket\ benefits\ for\ girls|pesapallo\ ticket\ benefit\ for\ boys|pesapallo\ ticket\ benefits\ for\ boys|pesapallo\ ticket\ benefit\ ticket|pesapallo\ ticket\ benefits\ ticket|pesapallo\ ticket\ benefits\ voucher|pesapallo\ ticket\ benefit\ membership|pesapallo\ ticket\ benefits\ membership|pesapallo\ ticket\ benefit\ subscription|pesapallo\ ticket\ benefits\ subscription|pesapallo\ ticket\ benefit\ \$1500|pesapallo\ ticket\ benefits\ \$1500|pesapallo\ ticket\ benefit\ worth\ \$1500|pesapallo\ ticket\ benefits\ worth\ \$1500|pesapallo\ ticket\ benefit\ up\ to\ \$1500|pesapallo\ ticket\ benefits\ up\ to\ \$1500|pesapallo\ ticket\ benefit\ \$225|pesapallo\ ticket\ benefits\ \$225|pesapallo\ ticket\ benefit\ \$275|pesapallo\ ticket\ benefits\ \$275|pesapallo\ ticket\ benefit\ is\ included|pesapallo\ ticket\ benefits\ are\ included|pesapallo\ ticket\ benefit\ is\ provided|pesapallo\ ticket\ benefits\ are\ provided|pesapallo\ ticket\ benefit\ \-\ included|pesapallo\ ticket\ benefits\ \-\ included|pesapallo\ ticket\ benefit\ \-\ provided|pesapallo\ ticket\ benefits\ \-\ provided|a\ monthly\ pesapallo\ ticket\ benefit|a\ monthly\ pesapallo\ ticket\ benefits|the\ monthly\ pesapallo\ ticket\ benefit|pesapallo\ ticket\ benefit\ per\ month|pesapallo\ ticket\ benefits\ per\ month|pesapallo\ ticket\ benefit\ per\ year|pesapallo\ ticket\ benefits\ per\ year|pesapallo\ ticket\ benefit\ \(worth\ \$100\)|pesapallo\ ticket\ benefits\ \(worth\ \$100\)|pesapallo\ ticket\ benefit\ \&\ more|pesapallo\ ticket\ benefits\ \&\ more|pesapallo\ ticket\ benefit\ from\ day\ one|pesapallo\ ticket\ benefits\ from\ day\ one|pesapallo\ ticket\ benefit\ for\ every\ employee|pesapallo\ ticket\ benefits\ for\ every\ employee|pesapallo\ ticket\ benefit\ for\ each\ employee|pesapallo\ ticket\ benefits\ for\ each\ employee|pesapallo\ ticket\ benefit\ for\ every\ worker|pesapallo\ ticket\ benefits\ for\ every\ worker|pesapallo\ ticket\ benefit\ for\ each\ worker|pesapallo\ ticket\ benefits\ for\ each\ worker|pesapallo\ ticket\ benefit\ for\ employee|pesapallo\ ticket\ benefits\ for\ employee|pesapallo\ ticket\ benefit\ for\ worker|pesapallo\ ticket\ benefits\ for\ worker|pesapallo\ ticket\ benefit\ for\ all\ the\ staff|pesapallo\ ticket\ benefits\ for\ all\ the\ staff|pesapallo\ ticket\ benefit\ for\ all\ the\ employees|pesapallo\ ticket\ benefits\ for\ all\ the\ employees|pesapallo\ ticket\ benefit\ perks|pesapallo\ ticket\ benefits\ perks|pesapallo\ ticket\ benefit\ weekly|pesapallo\ ticket\ benefits\ weekly|pesapallo\ ticket\ benefit\ \$700|pesapallo\ ticket\ benefits\ \$700|pesapallo\ ticket\ benefit\ \$500|pesapallo\ ticket\ benefits\ \$500|pesapallo\ ticket\ benefit\ worth\ \$950|pesapallo\ ticket\ benefits\ worth\ \$950|pesapallo\ ticket\ benefit\ worth\ \$700|pesapallo\ ticket\ benefits\ worth\ \$700|pesapallo\ ticket\ benefit\ up\ to\ \$700|pesapallo\ ticket\ benefits\ up\ to\ \$700|pesapallo\ ticket\ benefit\ for\ sons|pesapallo\ ticket\ benefits\ for\ sons|pesapallo\ ticket\ benefit\ for\ daughters|pesapallo\ ticket\ benefits\ for\ daughters|pesapallo\ ticket\ benefit\ for\ siblings|pesapallo\ ticket\ benefits\ for\ siblings|pesapallo\ ticket\ benefit\ for\ brothers|pesapallo\ ticket\ benefits\ for\ brothers|pesapallo\ ticket\ benefit\ for\ sisters|pesapallo\ ticket\ benefits\ for\ sisters|pesapallo\ ticket\ benefit\ for\ husbands|pesapallo\ ticket\ benefits\ for\ husbands|pesapallo\ ticket\ benefit\ for\ wives|pesapallo\ ticket\ benefits\ for\ wives|pesapallo\ ticket\ benefit\ for\ grandchildren|pesapallo\ ticket\ benefits\ for\ grandchildren|pesapallo\ ticket\ benefit\ for\ nieces|pesapallo\ ticket\ benefits\ for\ nieces|pesapallo\ ticket\ benefit\ for\ nephews|pesapallo\ ticket\ benefits\ for\ nephews|pesapallo\ ticket\ benefit\ for\ uncles|pesapallo\ ticket\ benefits\ for\ uncles|pesapallo\ ticket\ benefit\ for\ aunts|pesapallo\ ticket\ benefits\ for\ aunts|pesapallo\ ticket\ benefit\ for\ cousins|pesapallo\ ticket\ benefits\ for\ cousins|pesapallo\ ticket\ benefit\ wallet|pesapallo\ ticket\ benefits\ wallet|pesapallo\ ticket\ benefit\ gift|pesapallo\ ticket\ benefits\ gift|pesapallo\ ticket\ benefit\ coupon|pesapallo\ ticket\ benefits\ coupon|pesapallo\ ticket\ benefit\ deal|pesapallo\ ticket\ benefits\ deal|pesapallo\ ticket\ benefit\ credit\ card|pesapallo\ ticket\ benefits\ credit\ card|pesapallo\ ticket\ benefit\ gift\ card|pesapallo\ ticket\ benefits\ gift\ card|pesapallo\ ticket\ benefit\ \$2000|pesapallo\ ticket\ benefits\ \$2000|pesapallo\ ticket\ benefit\ worth\ \$2000|pesapallo\ ticket\ benefits\ worth\ \$2000|pesapallo\ ticket\ benefit\ up\ to\ \$2000|pesapallo\ ticket\ benefits\ up\ to\ \$2000|pesapallo\ ticket\ benefit\ \$325|pesapallo\ ticket\ benefits\ \$325|pesapallo\ ticket\ benefit\ \$375|pesapallo\ ticket\ benefits\ \$375|pesapallo\ ticket\ benefit…|pesapallo\ ticket\ benefits…|pesapallo\ ticket\ benefit\ …|pesapallo\ ticket\ benefits\ …|pesapallo\ ticket\ benefit\-|pesapallo\ ticket\ benefits\-|pesapallo\ ticket\ benefit\ \-|pesapallo\ ticket\ benefits\ \-|pesapallo\ ticket\ benefit–|pesapallo\ ticket\ benefits–|pesapallo\ ticket\ benefit—|pesapallo\ ticket\ benefits—|pesapallo\ ticket\ benefit\ wallet\ for\ employees|pesapallo\ ticket\ benefits\ wallet\ for\ employees|pesapallo\ ticket\ benefit\ wallet\ for\ staff|pesapallo\ ticket\ benefits\ wallet\ for\ staff|pesapallo\ ticket\ benefit\ for\ in\-laws|pesapallo\ ticket\ benefits\ for\ in\-laws|pesapallo\ ticket\ benefit\ for\ stepchildren|pesapallo\ ticket\ benefits\ for\ stepchildren|pesapallo\ ticket\ benefit\ for\ stepkids|pesapallo\ ticket\ benefits\ for\ stepkids|pesapallo\ ticket\ benefit\ for\ foster\ children|pesapallo\ ticket\ benefits\ for\ foster\ children|pesapallo\ ticket\ benefit\ for\ adopted\ children|pesapallo\ ticket\ benefits\ for\ adopted\ children|pesapallo\ ticket\ benefit\ for\ godchildren|pesapallo\ ticket\ benefits\ for\ godchildren|pesapallo\ ticket\ benefit\ for\ grandsons|pesapallo\ ticket\ benefits\ for\ grandsons|pesapallo\ ticket\ benefit\ for\ granddaughters|pesapallo\ ticket\ benefits\ for\ granddaughters|pesapallo\ ticket\ benefit\ for\ great\-grandchildren|pesapallo\ ticket\ benefits\ for\ great\-grandchildren|pesapallo\ ticket\ benefit\ for\ parents\-in\-law|pesapallo\ ticket\ benefits\ for\ parents\-in\-law|pesapallo\ ticket\ benefit\ for\ mothers\-in\-law|pesapallo\ ticket\ benefits\ for\ mothers\-in\-law|pesapallo\ ticket\ benefit\ for\ fathers\-in\-law|pesapallo\ ticket\ benefits\ for\ fathers\-in\-law|pesapallo\ ticket\ benefit\ for\ sisters\-in\-law|pesapallo\ ticket\ benefits\ for\ sisters\-in\-law|pesapallo\ ticket\ benefit\ for\ brothers\-in\-law|pesapallo\ ticket\ benefits\ for\ brothers\-in\-law|pesapallo\ ticket\ benefit\ check|pesapallo\ ticket\ benefits\ check|pesapallo\ ticket\ benefit\ payout|pesapallo\ ticket\ benefits\ payout|pesapallo\ ticket\ benefit\ app|pesapallo\ ticket\ benefits\ app|pesapallo\ ticket\ benefit\ portal|pesapallo\ ticket\ benefits\ portal|pesapallo\ ticket\ benefit\ account|pesapallo\ ticket\ benefits\ account|pesapallo\ ticket\ benefit\ balance|pesapallo\ ticket\ benefits\ balance|pesapallo\ ticket\ benefit\ \$2500|pesapallo\ ticket\ benefits\ \$2500|pesapallo\ ticket\ benefit\ worth\ \$2500|pesapallo\ ticket\ benefits\ worth\ \$2500|pesapallo\ ticket\ benefit\ up\ to\ \$2500|pesapallo\ ticket\ benefits\ up\ to\ \$2500|pesapallo\ ticket\ benefit\ \$100|pesapallo\ ticket\ benefits\ \$100|pesapallo\ ticket\ benefit\ \$425|pesapallo\ ticket\ benefits\ \$425|pesapallo\ ticket\ benefit\ \$475|pesapallo\ ticket\ benefits\ \$475|pesapallo\ ticket\ benefit\ each\ month|pesapallo\ ticket\ benefits\ each\ month|pesapallo\ ticket\ benefit\ every\ month|pesapallo\ ticket\ benefits\ every\ month|pesapallo\ ticket\ benefit\ each\ year|pesapallo\ ticket\ benefits\ each\ year|pesapallo\ ticket\ benefit\ every\ year|pesapallo\ ticket\ benefits\ every\ year|pesapallo\ ticket\ benefit\ each\ week|pesapallo\ ticket\ benefits\ each\ week|pesapallo\ ticket\ benefit\ every\ week|pesapallo\ ticket\ benefits\ every\ week|pesapallo\ ticket\ benefit\ each\ day|pesapallo\ ticket\ benefits\ each\ day|pesapallo\ ticket\ benefit\ every\ day|pesapallo\ ticket\ benefits\ every\ day|pesapallo\ ticket\ benefit\ per\ week|pesapallo\ ticket\ benefits\ per\ week|pesapallo\ ticket\ benefit\ per\ day|pesapallo\ ticket\ benefits\ per\ day|pesapallo\ ticket\ benefit;|pesapallo\ ticket\ benefits;|pesapallo\ ticket\ benefit,|pesapallo\ ticket\ benefits,|pesapallo\ ticket\ benefit\ check\ for\ employees|pesapallo\ ticket\ benefits\ check\ for\ employees|pesapallo\ ticket\ benefit\ account\ for\ staff|pesapallo\ ticket\ benefits\ account\ for\ staff|free\ pesapallo\ ticket\ benefits\ for\ all\ staff|free\ pesapallo\ ticket\ benefit\ for\ all\ employees|free\ pesapallo\ ticket\ benefits\ for\ all\ employees|free\ pesapallo\ ticket\ benefits\ for\ team|free\ pesapallo\ ticket\ benefit\ for\ volunteers|free\ pesapallo\ ticket\ benefits\ for\ volunteers|free\ pesapallo\ ticket\ benefit\ for\ workers|free\ pesapallo\ ticket\ benefits\ for\ workers|free\ pesapallo\ ticket\ benefit\ for\ everyone|free\ pesapallo\ ticket\ benefits\ for\ everyone|free\ pesapallo\ ticket\ benefit\ for\ team\ members|free\ pesapallo\ ticket\ benefits\ for\ team\ members|free\ pesapallo\ ticket\ benefit\ for\ colleagues|free\ pesapallo\ ticket\ benefits\ for\ colleagues|includes\ pesapallo\ ticket\ benefit\ for\ staff|includes\ pesapallo\ ticket\ benefits\ for\ staff|includes\ pesapallo\ ticket\ benefit\ for\ employees|includes\ pesapallo\ ticket\ benefits\ for\ employees|includes\ pesapallo\ ticket\ benefit\ for\ all\ staff|includes\ pesapallo\ ticket\ benefits\ for\ all\ staff|includes\ pesapallo\ ticket\ benefit\ for\ all\ employees|includes\ pesapallo\ ticket\ benefits\ for\ all\ employees|includes\ pesapallo\ ticket\ benefit\ for\ team|includes\ pesapallo\ ticket\ benefits\ for\ team|includes\ pesapallo\ ticket\ benefit\ for\ volunteers|includes\ pesapallo\ ticket\ benefits\ for\ volunteers|includes\ pesapallo\ ticket\ benefit\ for\ workers|includes\ pesapallo\ ticket\ benefits\ for\ workers|includes\ pesapallo\ ticket\ benefit\ for\ everyone|includes\ pesapallo\ ticket\ benefits\ for\ everyone|includes\ pesapallo\ ticket\ benefit\ for\ team\ members|includes\ pesapallo\ ticket\ benefits\ for\ team\ members|includes\ pesapallo\ ticket\ benefit\ for\ colleagues|includes\ pesapallo\ ticket\ benefits\ for\ colleagues|with\ pesapallo\ ticket\ benefit\ for\ staff|with\ pesapallo\ ticket\ benefits\ for\ staff|with\ pesapallo\ ticket\ benefit\ for\ employees|with\ pesapallo\ ticket\ benefits\ for\ employees|with\ pesapallo\ ticket\ benefit\ for\ all\ staff|with\ pesapallo\ ticket\ benefits\ for\ all\ staff|with\ pesapallo\ ticket\ benefit\ for\ all\ employees|with\ pesapallo\ ticket\ benefits\ for\ all\ employees|with\ pesapallo\ ticket\ benefit\ for\ team|with\ pesapallo\ ticket\ benefits\ for\ team|with\ pesapallo\ ticket\ benefit\ for\ volunteers|with\ pesapallo\ ticket\ benefits\ for\ volunteers|with\ pesapallo\ ticket\ benefit\ for\ workers|with\ pesapallo\ ticket\ benefits\ for\ workers|with\ pesapallo\ ticket\ benefit\ for\ everyone|with\ pesapallo\ ticket\ benefits\ for\ everyone|with\ pesapallo\ ticket\ benefit\ for\ team\ members|with\ pesapallo\ ticket\ benefits\ for\ team\ members|with\ pesapallo\ ticket\ benefit\ for\ colleagues|with\ pesapallo\ ticket\ benefits\ for\ colleagues|our\ pesapallo\ ticket\ benefits\ for\ employees|our\ pesapallo\ ticket\ benefit\ for\ all\ staff|our\ pesapallo\ ticket\ benefits\ for\ all\ staff|our\ pesapallo\ ticket\ benefit\ for\ all\ employees|our\ pesapallo\ ticket\ benefits\ for\ all\ employees|our\ pesapallo\ ticket\ benefits\ for\ team|our\ pesapallo\ ticket\ benefit\ for\ volunteers|our\ pesapallo\ ticket\ benefits\ for\ volunteers|our\ pesapallo\ ticket\ benefit\ for\ workers|our\ pesapallo\ ticket\ benefits\ for\ workers|our\ pesapallo\ ticket\ benefit\ for\ everyone|our\ pesapallo\ ticket\ benefits\ for\ everyone|our\ pesapallo\ ticket\ benefit\ for\ team\ members|our\ pesapallo\ ticket\ benefits\ for\ team\ members|our\ pesapallo\ ticket\ benefit\ for\ colleagues|our\ pesapallo\ ticket\ benefits\ for\ colleagues|your\ pesapallo\ ticket\ benefits\ for\ staff|your\ pesapallo\ ticket\ benefit\ for\ employees|your\ pesapallo\ ticket\ benefits\ for\ employees|your\ pesapallo\ ticket\ benefit\ for\ all\ staff|your\ pesapallo\ ticket\ benefits\ for\ all\ staff|your\ pesapallo\ ticket\ benefit\ for\ all\ employees|your\ pesapallo\ ticket\ benefits\ for\ all\ employees|your\ pesapallo\ ticket\ benefit\ for\ team|your\ pesapallo\ ticket\ benefits\ for\ team|your\ pesapallo\ ticket\ benefit\ for\ volunteers|your\ pesapallo\ ticket\ benefits\ for\ volunteers|your\ pesapallo\ ticket\ benefit\ for\ workers|your\ pesapallo\ ticket\ benefits\ for\ workers|your\ pesapallo\ ticket\ benefit\ for\ everyone|your\ pesapallo\ ticket\ benefits\ for\ everyone|your\ pesapallo\ ticket\ benefit\ for\ team\ members|your\ pesapallo\ ticket\ benefits\ for\ team\ members|your\ pesapallo\ ticket\ benefit\ for\ colleagues|your\ pesapallo\ ticket\ benefits\ for\ colleagues|pesapallo\ ticket\ benefit\ for\ widows|pesapallo\ ticket\ benefits\ for\ widows|pesapallo\ ticket\ benefit\ for\ widowers|pesapallo\ ticket\ benefits\ for\ widowers|pesapallo\ ticket\ benefit\ for\ orphans|pesapallo\ ticket\ benefits\ for\ orphans|pesapallo\ ticket\ benefit\ for\ foster\ parents|pesapallo\ ticket\ benefits\ for\ foster\ parents|pesapallo\ ticket\ benefit\ for\ single\ parents|pesapallo\ ticket\ benefits\ for\ single\ parents|pesapallo\ ticket\ benefit\ for\ new\ parents|pesapallo\ ticket\ benefits\ for\ new\ parents|pesapallo\ ticket\ benefit\ for\ expecting\ mothers|pesapallo\ ticket\ benefits\ for\ expecting\ mothers|pesapallo\ ticket\ benefit\ for\ pregnant\ women|pesapallo\ ticket\ benefits\ for\ pregnant\ women|pesapallo\ ticket\ benefit\ helpline|pesapallo\ ticket\ benefits\ helpline|pesapallo\ ticket\ benefit\ hotline|pesapallo\ ticket\ benefits\ hotline|pesapallo\ ticket\ benefit\ center|pesapallo\ ticket\ benefits\ center|pesapallo\ ticket\ benefit\ centre|pesapallo\ ticket\ benefits\ centre|pesapallo\ ticket\ benefit\ office|pesapallo\ ticket\ benefits\ office|pesapallo\ ticket\ benefit\ desk|pesapallo\ ticket\ benefits\ desk|pesapallo\ ticket\ benefit\ line|pesapallo\ ticket\ benefits\ line|pesapallo\ ticket\ benefit\ \$3000|pesapallo\ ticket\ benefits\ \$3000|pesapallo\ ticket\ benefit\ worth\ \$3000|pesapallo\ ticket\ benefits\ worth\ \$3000|pesapallo\ ticket\ benefit\ up\ to\ \$3000|pesapallo\ ticket\ benefits\ up\ to\ \$3000|pesapallo\ ticket\ benefit\ \$525|pesapallo\ ticket\ benefits\ \$525|pesapallo\ ticket\ benefit\ \$575|pesapallo\ ticket\ benefits\ \$575|pesapallo\ ticket\ benefit\ twice\ a\ month|pesapallo\ ticket\ benefits\ twice\ a\ month|pesapallo\ ticket\ benefit\ twice\ a\ year|pesapallo\ ticket\ benefits\ twice\ a\ year|pesapallo\ ticket\ benefit\ once\ a\ month|pesapallo\ ticket\ benefits\ once\ a\ month|pesapallo\ ticket\ benefit\ once\ a\ year|pesapallo\ ticket\ benefits\ once\ a\ year|pesapallo\ ticket\ benefit\.\.|pesapallo\ ticket\ benefits\.\.|free\ pesapallo\-ticket\ benefit|free\ pesapallo\-ticket\ benefits|includes\ pesapallo\-ticket\ benefit|includes\ pesapallo\-ticket\ benefits|with\ pesapallo\-ticket\ benefit|with\ pesapallo\-ticket\ benefits|our\ pesapallo\-ticket\ benefit|our\ pesapallo\-ticket\ benefits|your\ pesapallo\-ticket\ benefit|your\ pesapallo\-ticket\ benefits|a\ pesapallo\-ticket\ benefits|the\ pesapallo\-ticket\ benefit|monthly\ pesapallo\-ticket\ benefit|monthly\ pesapallo\-ticket\ benefits|annual\ pesapallo\-ticket\ benefit|annual\ pesapallo\-ticket\ benefits|generous\ pesapallo\-ticket\ benefit|generous\ pesapallo\-ticket\ benefits|paid\ pesapallo\-ticket\ benefit|paid\ pesapallo\-ticket\ benefits|pesapallo\-ticket\ benefits\ for\ employees|pesapallo\-ticket\ benefits\ for\ all\ staff|pesapallo\-ticket\ benefits\ for\ all\ employees|pesapallo\-ticket\ benefits\ for\ team|pesapallo\-ticket\ benefit\ for\ volunteers|pesapallo\-ticket\ benefits\ for\ volunteers|pesapallo\-ticket\ benefit\ for\ workers|pesapallo\-ticket\ benefits\ for\ workers|pesapallo\-ticket\ benefit\ for\ everyone|pesapallo\-ticket\ benefits\ for\ everyone|pesapallo\-ticket\ benefit\ for\ team\ members|pesapallo\-ticket\ benefits\ for\ team\ members|pesapallo\-ticket\ benefit\ for\ colleagues|pesapallo\-ticket\ benefits\ for\ colleagues|pesapallo\-ticket\ benefit\ for\ contractors|pesapallo\-ticket\ benefits\ for\ contractors|pesapallo\-ticket\ benefit\ for\ interns|pesapallo\-ticket\ benefits\ for\ interns|pesapallo\-ticket\ benefit\ package|pesapallo\-ticket\ benefits\ package|pesapallo\-ticket\ benefit\ scheme|pesapallo\-ticket\ benefits\ scheme|pesapallo\-ticket\ benefit\ policy|pesapallo\-ticket\ benefits\ policy|pesapallo\-ticket\ benefit\ perk|pesapallo\-ticket\ benefits\ perk|pesapallo\-ticket\ benefit\ options|pesapallo\-ticket\ benefits\ options|pesapallo\ ticket\ benefit\ \$3500|pesapallo\ ticket\ benefits\ \$3500|pesapallo\ ticket\ benefit\ worth\ \$3500|pesapallo\ ticket\ benefits\ worth\ \$3500|pesapallo\ ticket\ benefit\ up\ to\ \$3500|pesapallo\ ticket\ benefits\ up\ to\ \$3500|pesapallo\ ticket\ benefit\ \$625|pesapallo\ ticket\ benefits\ \$625|pesapallo\ ticket\ benefit\ \$675|pesapallo\ ticket\ benefits\ \$675|pesapallo\ ticket\ benefit\ for\ stepparents|pesapallo\ ticket\ benefits\ for\ stepparents|pesapallo\ ticket\ benefit\ for\ stepmothers|pesapallo\ ticket\ benefits\ for\ stepmothers|pesapallo\ ticket\ benefit\ for\ stepfathers|pesapallo\ ticket\ benefits\ for\ stepfathers|pesapallo\ ticket\ benefit\ for\ godparents|pesapallo\ ticket\ benefits\ for\ godparents|pesapallo\ ticket\ benefit\ for\ godmothers|pesapallo\ ticket\ benefits\ for\ godmothers|pesapallo\ ticket\ benefit\ for\ godfathers|pesapallo\ ticket\ benefits\ for\ godfathers|pesapallo\ ticket\ benefit\ for\ boyfriends|pesapallo\ ticket\ benefits\ for\ boyfriends|pesapallo\ ticket\ benefit\ for\ girlfriends|pesapallo\ ticket\ benefits\ for\ girlfriends|pesapallo\ ticket\ benefit\ marketplace|pesapallo\ ticket\ benefits\ marketplace|pesapallo\ ticket\ benefit\ store|pesapallo\ ticket\ benefits\ store|pesapallo\ ticket\ benefit\ shop|pesapallo\ ticket\ benefits\ shop|pesapallo\ ticket\ benefit\ catalog|pesapallo\ ticket\ benefits\ catalog|pesapallo\ ticket\ benefit\ catalogue|pesapallo\ ticket\ benefits\ catalogue|pesapallo\ ticket\ benefit\ directory|pesapallo\ ticket\ benefits\ directory|pesapallo\ ticket\ benefit\ guide|pesapallo\ ticket\ benefits\ guide|pesapallo\ ticket\ benefit\ handbook|pesapallo\ ticket\ benefits\ handbook|pesapallo\ ticket\ benefit\ every\ other\ month|pesapallo\ ticket\ benefits\ every\ other\ month|pesapallo\ ticket\ benefit\ every\ other\ year|pesapallo\ ticket\ benefits\ every\ other\ year|pesapallo\ ticket\ benefit\ every\ other\ week|pesapallo\ ticket\ benefits\ every\ other\ week|pesapallo\ ticket\ benefit\ twice\ weekly|pesapallo\ ticket\ benefits\ twice\ weekly|pesapallo\ ticket\ benefit\ twice\ monthly|pesapallo\ ticket\ benefits\ twice\ monthly|pesapallo\ ticket\ benefit\ twice\ yearly|pesapallo\ ticket\ benefits\ twice\ yearly|pesapallo\ ticket\ benefit\ once\ weekly|pesapallo\ ticket\ benefits\ once\ weekly|pesapallo\ ticket\ benefits\.\.\.|"pesapallo\ ticket\ benefit"|"pesapallo\ ticket\ benefits"|'pesapallo\ ticket\ benefit'|'pesapallo\ ticket\ benefits'|“pesapallo\ ticket\ benefit”|“pesapallo\ ticket\ benefits”|‘pesapallo\ ticket\ benefit’|‘pesapallo\ ticket\ benefits’|\[pesapallo\ ticket\ benefit\]|\[pesapallo\ ticket\ benefits\]|\{pesapallo\ ticket\ benefit\}|\{pesapallo\ ticket\ benefits\}|«pesapallo\ ticket\ benefit»|«pesapallo\ ticket\ benefits»|\(pesapallo\ ticket\ benefit|\(pesapallo\ ticket\ benefits|\[pesapallo\ ticket\ benefit|\[pesapallo\ ticket\ benefits|pesapallo​\ ticket\ benefit|pesapallo​\ ticket\ benefits|pesapallo\ ticket\ bene​fit|pesapallo\ ticket\ bene​fits|pesapallo‌\ ticket\ benefit|pesapallo‌\ ticket\ benefits|pesapallo\ ticket\ bene‌fit|pesapallo\ ticket\ bene‌fits|pesapallo‍\ ticket\ benefit|pesapallo‍\ ticket\ benefits|pesapallo\ ticket\ bene‍fit|pesapallo\ ticket\ bene‍fits|pesapallo­\ ticket\ benefit|pesapallo­\ ticket\ benefits|pesapallo\ ticket\ bene­fit|pesapallo\ ticket\ bene­fits|pesapallo⁠\ ticket\ benefit|pesapallo⁠\ ticket\ benefits|pesapallo\ ticket\ bene⁠fit|pesapallo\ ticket\ bene⁠fits|pesapallo﻿\ ticket\ benefit|pesapallo﻿\ ticket\ benefits|pesapallo\ ticket\ bene﻿fit|pesapallo\ ticket\ bene﻿fits|pesapallo\ ticket\ benefit\ \&\ perks|pesapallo\ ticket\ benefits\ \&\ perks|pesapallo\ ticket\ benefit\ \+\ perks|pesapallo\ ticket\ benefits\ \+\ perks|pesapallo\ ticket\ benefit\ \&\ benefits|pesapallo\ ticket\ benefits\ \&\ benefits|pesapallo\ ticket\ benefit\ \+\ benefits|pesapallo\ ticket\ benefits\ \+\ benefits|pesapallo\ ticket\ benefit\ \&\ extras|pesapallo\ ticket\ benefits\ \&\ extras|pesapallo\ ticket\ benefit\ \+\ extras|pesapallo\ ticket\ benefits\ \+\ extras|plus\ pesapallo\ ticket\ benefit|plus\ pesapallo\ ticket\ benefits|plus\ pesapallo\ ticket\ benefit\ program|plus\ pesapallo\ ticket\ benefits\ program|also\ pesapallo\ ticket\ benefit|also\ pesapallo\ ticket\ benefits|also\ pesapallo\ ticket\ benefit\ program|also\ pesapallo\ ticket\ benefits\ program|our\ pesapallo\ ticket\ benefit\ scheme|our\ pesapallo\ ticket\ benefits\ scheme|our\ pesapallo\ ticket\ benefit\ perk|our\ pesapallo\ ticket\ benefits\ perk|your\ pesapallo\ ticket\ benefits\ program|your\ pesapallo\ ticket\ benefits\ plan|your\ pesapallo\ ticket\ benefit\ package|your\ pesapallo\ ticket\ benefits\ package|your\ pesapallo\ ticket\ benefit\ scheme|your\ pesapallo\ ticket\ benefits\ scheme|your\ pesapallo\ ticket\ benefit\ perk|your\ pesapallo\ ticket\ benefits\ perk|the\ pesapallo\ ticket\ benefits\ program|the\ pesapallo\ ticket\ benefits\ scheme|the\ pesapallo\ ticket\ benefits\ perk|a\ pesapallo\ ticket\ benefits\ scheme|a\ pesapallo\ ticket\ benefits\ perk|free\ pesapallo\ ticket\ benefit\ package|free\ pesapallo\ ticket\ benefits\ package|free\ pesapallo\ ticket\ benefit\ scheme|free\ pesapallo\ ticket\ benefits\ scheme|free\ pesapallo\ ticket\ benefit\ perk|free\ pesapallo\ ticket\ benefits\ perk|staff\ pesapallo\ ticket\ benefits\ program|staff\ pesapallo\ ticket\ benefit\ plan|staff\ pesapallo\ ticket\ benefits\ plan|staff\ pesapallo\ ticket\ benefit\ package|staff\ pesapallo\ ticket\ benefits\ package|staff\ pesapallo\ ticket\ benefit\ scheme|staff\ pesapallo\ ticket\ benefits\ scheme|staff\ pesapallo\ ticket\ benefit\ perk|staff\ pesapallo\ ticket\ benefits\ perk|employee\ pesapallo\ ticket\ benefits\ plan|employee\ pesapallo\ ticket\ benefit\ package|employee\ pesapallo\ ticket\ benefits\ package|employee\ pesapallo\ ticket\ benefit\ scheme|employee\ pesapallo\ ticket\ benefits\ scheme|employee\ pesapallo\ ticket\ benefit\ perk|employee\ pesapallo\ ticket\ benefits\ perk|monthly\ pesapallo\ ticket\ benefit\ scheme|monthly\ pesapallo\ ticket\ benefits\ scheme|monthly\ pesapallo\ ticket\ benefit\ perk|monthly\ pesapallo\ ticket\ benefits\ perk|annual\ pesapallo\ ticket\ benefits\ program|annual\ pesapallo\ ticket\ benefits\ plan|annual\ pesapallo\ ticket\ benefits\ package|annual\ pesapallo\ ticket\ benefit\ scheme|annual\ pesapallo\ ticket\ benefits\ scheme|annual\ pesapallo\ ticket\ benefit\ perk|annual\ pesapallo\ ticket\ benefits\ perk|generous\ pesapallo\ ticket\ benefits\ plan|generous\ pesapallo\ ticket\ benefits\ package|generous\ pesapallo\ ticket\ benefit\ scheme|generous\ pesapallo\ ticket\ benefits\ scheme|generous\ pesapallo\ ticket\ benefit\ perk|generous\ pesapallo\ ticket\ benefits\ perk|paid\ pesapallo\ ticket\ benefit\ program|paid\ pesapallo\ ticket\ benefits\ program|paid\ pesapallo\ ticket\ benefit\ plan|paid\ pesapallo\ ticket\ benefits\ plan|paid\ pesapallo\ ticket\ benefit\ package|paid\ pesapallo\ ticket\ benefits\ package|paid\ pesapallo\ ticket\ benefit\ scheme|paid\ pesapallo\ ticket\ benefits\ scheme|paid\ pesapallo\ ticket\ benefit\ perk|paid\ pesapallo\ ticket\ benefits\ perk|includes\ pesapallo\ ticket\ benefit\ program|includes\ pesapallo\ ticket\ benefits\ program|includes\ pesapallo\ ticket\ benefit\ plan|includes\ pesapallo\ ticket\ benefits\ plan|includes\ pesapallo\ ticket\ benefit\ package|includes\ pesapallo\ ticket\ benefits\ package|includes\ pesapallo\ ticket\ benefit\ scheme|includes\ pesapallo\ ticket\ benefits\ scheme|includes\ pesapallo\ ticket\ benefit\ perk|includes\ pesapallo\ ticket\ benefits\ perk|with\ pesapallo\ ticket\ benefit\ program|with\ pesapallo\ ticket\ benefits\ program|with\ pesapallo\ ticket\ benefit\ plan|with\ pesapallo\ ticket\ benefits\ plan|with\ pesapallo\ ticket\ benefit\ package|with\ pesapallo\ ticket\ benefits\ package|with\ pesapallo\ ticket\ benefit\ scheme|with\ pesapallo\ ticket\ benefits\ scheme|with\ pesapallo\ ticket\ benefit\ perk|with\ pesapallo\ ticket\ benefits\ perk|pesapallo\ ticket\ benefit\ for\ fiances|pesapallo\ ticket\ benefits\ for\ fiances|pesapallo\ ticket\ benefit\ for\ fiancees|pesapallo\ ticket\ benefits\ for\ fiancees|pesapallo\ ticket\ benefit\ for\ roommates|pesapallo\ ticket\ benefits\ for\ roommates|pesapallo\ ticket\ benefit\ for\ housemates|pesapallo\ ticket\ benefits\ for\ housemates|pesapallo\ ticket\ benefit\ for\ neighbors|pesapallo\ ticket\ benefits\ for\ neighbors|pesapallo\ ticket\ benefit\ for\ neighbours|pesapallo\ ticket\ benefits\ for\ neighbours|pesapallo\ ticket\ benefit\ for\ guests|pesapallo\ ticket\ benefits\ for\ guests|pesapallo\ ticket\ benefit\ for\ visitors|pesapallo\ ticket\ benefits\ for\ visitors|pesapallo\ ticket\ benefit\ lounge|pesapallo\ ticket\ benefits\ lounge|pesapallo\ ticket\ benefit\ room|pesapallo\ ticket\ benefits\ room|pesapallo\ ticket\ benefit\ space|pesapallo\ ticket\ benefits\ space|pesapallo\ ticket\ benefit\ area|pesapallo\ ticket\ benefits\ area|pesapallo\ ticket\ benefit\ zone|pesapallo\ ticket\ benefits\ zone|pesapallo\ ticket\ benefit\ corner|pesapallo\ ticket\ benefits\ corner|pesapallo\ ticket\ benefit\ hub|pesapallo\ ticket\ benefits\ hub|pesapallo\ ticket\ benefit\ club|pesapallo\ ticket\ benefits\ club|pesapallo\ ticket\ benefit\ \$4000|pesapallo\ ticket\ benefits\ \$4000|pesapallo\ ticket\ benefit\ worth\ \$4000|pesapallo\ ticket\ benefits\ worth\ \$4000|pesapallo\ ticket\ benefit\ up\ to\ \$4000|pesapallo\ ticket\ benefits\ up\ to\ \$4000|pesapallo\ ticket\ benefit\ \$725|pesapallo\ ticket\ benefits\ \$725|pesapallo\ ticket\ benefit\ \$775|pesapallo\ ticket\ benefits\ \$775|pesapallo\ ticket\ benefit\ every\ fortnight|pesapallo\ ticket\ benefits\ every\ fortnight|pesapallo\ ticket\ benefit\ fortnightly|pesapallo\ ticket\ benefits\ fortnightly|pesapallo\ ticket\ benefit\ biweekly|pesapallo\ ticket\ benefits\ biweekly|pesapallo\ ticket\ benefit\ every\ two\ weeks|pesapallo\ ticket\ benefits\ every\ two\ weeks|pesapallo\ ticket\ benefit\ every\ two\ months|pesapallo\ ticket\ benefits\ every\ two\ months|pesapallo\ ticket\ benefit\~|pesapallo\ ticket\ benefits\~|pesapallo\ ticket\ benefit\*|pesapallo\ ticket\ benefits\*|pesapallo\ ticket\ benefit\ for\ landlords|pesapallo\ ticket\ benefits\ for\ landlords|pesapallo\ ticket\ benefit\ for\ landladies|pesapallo\ ticket\ benefits\ for\ landladies|pesapallo\ ticket\ benefit\ for\ tenants|pesapallo\ ticket\ benefits\ for\ tenants|pesapallo\ ticket\ benefit\ for\ renters|pesapallo\ ticket\ benefits\ for\ renters|pesapallo\ ticket\ benefit\ for\ homeowners|pesapallo\ ticket\ benefits\ for\ homeowners|pesapallo\ ticket\ benefit\ for\ residents|pesapallo\ ticket\ benefits\ for\ residents|pesapallo\ ticket\ benefit\ for\ occupants|pesapallo\ ticket\ benefits\ for\ occupants|pesapallo\ ticket\ benefit\ for\ dwellers|pesapallo\ ticket\ benefits\ for\ dwellers|pesapallo\ ticket\ benefit\ for\ lodgers|pesapallo\ ticket\ benefits\ for\ lodgers|pesapallo\ ticket\ benefit\ for\ boarders|pesapallo\ ticket\ benefits\ for\ boarders|pesapallo\ ticket\ benefit\ arena|pesapallo\ ticket\ benefits\ arena|pesapallo\ ticket\ benefit\ stadium|pesapallo\ ticket\ benefits\ stadium|pesapallo\ ticket\ benefit\ venue|pesapallo\ ticket\ benefits\ venue|pesapallo\ ticket\ benefit\ campus|pesapallo\ ticket\ benefits\ campus|pesapallo\ ticket\ benefit\ facility|pesapallo\ ticket\ benefits\ facility|pesapallo\ ticket\ benefit\ complex|pesapallo\ ticket\ benefits\ complex|pesapallo\ ticket\ benefit\ pavilion|pesapallo\ ticket\ benefits\ pavilion|pesapallo\ ticket\ benefit\ terrace|pesapallo\ ticket\ benefits\ terrace|pesapallo\ ticket\ benefit\ balcony|pesapallo\ ticket\ benefits\ balcony|pesapallo\ ticket\ benefit\ deck|pesapallo\ ticket\ benefits\ deck|pesapallo\ ticket\ benefit\ patio|pesapallo\ ticket\ benefits\ patio|pesapallo\ ticket\ benefit\ \$4500|pesapallo\ ticket\ benefits\ \$4500|pesapallo\ ticket\ benefit\ worth\ \$4500|pesapallo\ ticket\ benefits\ worth\ \$4500|pesapallo\ ticket\ benefit\ up\ to\ \$4500|pesapallo\ ticket\ benefits\ up\ to\ \$4500|pesapallo\ ticket\ benefit\ \$825|pesapallo\ ticket\ benefits\ \$825|pesapallo\ ticket\ benefit\ \$875|pesapallo\ ticket\ benefits\ \$875|pesapallo\ ticket\ benefit\ each\ quarter|pesapallo\ ticket\ benefits\ each\ quarter|pesapallo\ ticket\ benefit\ per\ quarter|pesapallo\ ticket\ benefits\ per\ quarter|pesapallo\ ticket\ benefit\ every\ semester|pesapallo\ ticket\ benefits\ every\ semester|pesapallo\ ticket\ benefit\ each\ semester|pesapallo\ ticket\ benefits\ each\ semester|pesapallo\ ticket\ benefit\ per\ semester|pesapallo\ ticket\ benefits\ per\ semester|pesapallo\ ticket\ benefit\ every\ trimester|pesapallo\ ticket\ benefits\ every\ trimester|pesapallo\ ticket\ benefit\^|pesapallo\ ticket\ benefits\^|pesapallo\ ticket\ benefit\#|pesapallo\ ticket\ benefits\#|pesapallo\ ticket\ benefit@|pesapallo\ ticket\ benefits@|•pesapallo\ ticket\ benefit|•pesapallo\ ticket\ benefits|\*\ pesapallo\ ticket\ benefit|\*\ pesapallo\ ticket\ benefits|>\ pesapallo\ ticket\ benefit|>\ pesapallo\ ticket\ benefits|—\ pesapallo\ ticket\ benefit|—\ pesapallo\ ticket\ benefits|–\ pesapallo\ ticket\ benefit|–\ pesapallo\ ticket\ benefits|enjoy\ pesapallo\ ticket\ benefit|enjoy\ pesapallo\ ticket\ benefits|enjoy\ pesapallo\ ticket\ benefit\ program|enjoy\ pesapallo\ ticket\ benefits\ program|get\ pesapallo\ ticket\ benefit|get\ pesapallo\ ticket\ benefits|get\ pesapallo\ ticket\ benefit\ program|get\ pesapallo\ ticket\ benefits\ program|receive\ pesapallo\ ticket\ benefit|receive\ pesapallo\ ticket\ benefits|receive\ pesapallo\ ticket\ benefit\ program|receive\ pesapallo\ ticket\ benefits\ program|offering\ pesapallo\ ticket\ benefit|offering\ pesapallo\ ticket\ benefits|offering\ pesapallo\ ticket\ benefit\ program|offering\ pesapallo\ ticket\ benefits\ program|providing\ pesapallo\ ticket\ benefit|providing\ pesapallo\ ticket\ benefits|providing\ pesapallo\ ticket\ benefit\ program|providing\ pesapallo\ ticket\ benefits\ program|featuring\ pesapallo\ ticket\ benefit|featuring\ pesapallo\ ticket\ benefits|featuring\ pesapallo\ ticket\ benefit\ program|featuring\ pesapallo\ ticket\ benefits\ program|pesapallo\ ticket\ benefit\ \&\ rewards|pesapallo\ ticket\ benefits\ \&\ rewards|pesapallo\ ticket\ benefit\ \+\ rewards|pesapallo\ ticket\ benefits\ \+\ rewards|pesapallo\ ticket\ benefit\ \&\ savings|pesapallo\ ticket\ benefits\ \&\ savings|pesapallo\ ticket\ benefit\ \+\ savings|pesapallo\ ticket\ benefits\ \+\ savings|pesapallo\ ticket\ benefit\ \&\ discounts|pesapallo\ ticket\ benefits\ \&\ discounts|pesapallo\ ticket\ benefit\ \+\ discounts|pesapallo\ ticket\ benefits\ \+\ discounts|‹pesapallo\ ticket\ benefit›|‹pesapallo\ ticket\ benefits›|„pesapallo\ ticket\ benefit“|„pesapallo\ ticket\ benefits“|〈pesapallo\ ticket\ benefit〉|〈pesapallo\ ticket\ benefits〉|​pesapallo\ ticket\ benefit|​pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit​|pesapallo\ ticket\ benefits​|⁠pesapallo\ ticket\ benefit|⁠pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit⁠|pesapallo\ ticket\ benefits⁠|﻿pesapallo\ ticket\ benefit|﻿pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit﻿|pesapallo\ ticket\ benefits﻿|great\ pesapallo\ ticket\ benefit|great\ pesapallo\ ticket\ benefits|great\ pesapallo\ ticket\ benefit\ program|discounted\ pesapallo\ ticket\ benefit|discounted\ pesapallo\ ticket\ benefits|discounted\ pesapallo\ ticket\ benefit\ program|employer\-paid\ pesapallo\ ticket\ benefit|employer\-paid\ pesapallo\ ticket\ benefits|employer\-paid\ pesapallo\ ticket\ benefit\ program|company\-paid\ pesapallo\ ticket\ benefit|company\-paid\ pesapallo\ ticket\ benefits|company\-paid\ pesapallo\ ticket\ benefit\ program|exclusive\ pesapallo\ ticket\ benefit|exclusive\ pesapallo\ ticket\ benefits|exclusive\ pesapallo\ ticket\ benefit\ program|premium\ pesapallo\ ticket\ benefit|premium\ pesapallo\ ticket\ benefits|premium\ pesapallo\ ticket\ benefit\ program|pesapallo\ ticket\ benefit\ after\ probation|pesapallo\ ticket\ benefits\ after\ probation|pesapallo\ ticket\ benefit\ for\ part\-time\ employees|pesapallo\ ticket\ benefits\ for\ part\-time\ employees|pesapallo\ ticket\ benefit\ for\ full\-time\ employees|pesapallo\ ticket\ benefits\ for\ full\-time\ employees|pesapallo\ ticket\ benefit\?\?|pesapallo\ ticket\ benefits\?\?|pesapallo\ ticket\ benefits!\?|pesapallo\ ticket\ benefit\ for\ customers|pesapallo\ ticket\ benefits\ for\ customers|pesapallo\ ticket\ benefit\ for\ clients|pesapallo\ ticket\ benefits\ for\ clients|pesapallo\ ticket\ benefits\ for\ members|pesapallo\ ticket\ benefit\ for\ subscribers|pesapallo\ ticket\ benefits\ for\ subscribers|pesapallo\ ticket\ benefit\ for\ patrons|pesapallo\ ticket\ benefits\ for\ patrons|pesapallo\ ticket\ benefit\ for\ shoppers|pesapallo\ ticket\ benefits\ for\ shoppers|pesapallo\ ticket\ benefit\ for\ buyers|pesapallo\ ticket\ benefits\ for\ buyers|pesapallo\ ticket\ benefit\ for\ users|pesapallo\ ticket\ benefits\ for\ users|pesapallo\ ticket\ benefit\ studio|pesapallo\ ticket\ benefits\ studio|pesapallo\ ticket\ benefit\ gymnasium|pesapallo\ ticket\ benefits\ gymnasium|pesapallo\ ticket\ benefit\ courtyard|pesapallo\ ticket\ benefits\ courtyard|pesapallo\ ticket\ benefit\ garden|pesapallo\ ticket\ benefits\ garden|pesapallo\ ticket\ benefit\ rooftop|pesapallo\ ticket\ benefits\ rooftop|pesapallo\ ticket\ benefit\ clubhouse|pesapallo\ ticket\ benefits\ clubhouse|pesapallo\ ticket\ benefit\ lodge|pesapallo\ ticket\ benefits\ lodge|pesapallo\ ticket\ benefit\ resort|pesapallo\ ticket\ benefits\ resort|pesapallo\ ticket\ benefit\ \$5000|pesapallo\ ticket\ benefits\ \$5000|pesapallo\ ticket\ benefit\ worth\ \$5000|pesapallo\ ticket\ benefits\ worth\ \$5000|pesapallo\ ticket\ benefit\ up\ to\ \$5000|pesapallo\ ticket\ benefits\ up\ to\ \$5000|pesapallo\ ticket\ benefit\ \$925|pesapallo\ ticket\ benefits\ \$925|pesapallo\ ticket\ benefit\ \$975|pesapallo\ ticket\ benefits\ \$975|pesapallo\ ticket\ benefit\ per\ annum|pesapallo\ ticket\ benefits\ per\ annum|pesapallo\ ticket\ benefit\ each\ trimester|pesapallo\ ticket\ benefits\ each\ trimester|pesapallo\ ticket\ benefit\ per\ trimester|pesapallo\ ticket\ benefits\ per\ trimester|pesapallo\ ticket\ benefit\ every\ academic\ year|pesapallo\ ticket\ benefits\ every\ academic\ year|pesapallo\ ticket\ benefit\ each\ academic\ year|pesapallo\ ticket\ benefits\ each\ academic\ year|claim\ pesapallo\ ticket\ benefit|claim\ pesapallo\ ticket\ benefits|redeem\ pesapallo\ ticket\ benefit|redeem\ pesapallo\ ticket\ benefits|unlock\ pesapallo\ ticket\ benefit|unlock\ pesapallo\ ticket\ benefits|access\ pesapallo\ ticket\ benefit|access\ pesapallo\ ticket\ benefits|explore\ pesapallo\ ticket\ benefit|explore\ pesapallo\ ticket\ benefits|discover\ pesapallo\ ticket\ benefit|discover\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ \&\ bonuses|pesapallo\ ticket\ benefits\ \&\ bonuses|pesapallo\ ticket\ benefit\ \+\ bonuses|pesapallo\ ticket\ benefits\ \+\ bonuses|pesapallo\ ticket\ benefit\ \&\ offers|pesapallo\ ticket\ benefits\ \&\ offers|pesapallo\ ticket\ benefit\ \+\ offers|pesapallo\ ticket\ benefits\ \+\ offers|pesapallo\ ticket\ benefit\ \&\ deals|pesapallo\ ticket\ benefits\ \&\ deals|pesapallo\ ticket\ benefit\ \+\ deals|pesapallo\ ticket\ benefits\ \+\ deals|《pesapallo\ ticket\ benefit》|《pesapallo\ ticket\ benefits》|「pesapallo\ ticket\ benefit」|「pesapallo\ ticket\ benefits」|【pesapallo\ ticket\ benefit】|【pesapallo\ ticket\ benefits】|pesapallo\ ticket\ benefit%|pesapallo\ ticket\ benefits%|amazing\ pesapallo\ ticket\ benefit|amazing\ pesapallo\ ticket\ benefits|amazing\ pesapallo\ ticket\ benefit\ program|wonderful\ pesapallo\ ticket\ benefit|wonderful\ pesapallo\ ticket\ benefits|wonderful\ pesapallo\ ticket\ benefit\ program|outstanding\ pesapallo\ ticket\ benefit|outstanding\ pesapallo\ ticket\ benefits|outstanding\ pesapallo\ ticket\ benefit\ program|exceptional\ pesapallo\ ticket\ benefit|exceptional\ pesapallo\ ticket\ benefits|exceptional\ pesapallo\ ticket\ benefit\ program|special\ pesapallo\ ticket\ benefit|special\ pesapallo\ ticket\ benefits|special\ pesapallo\ ticket\ benefit\ program|unique\ pesapallo\ ticket\ benefit|unique\ pesapallo\ ticket\ benefits|unique\ pesapallo\ ticket\ benefit\ program|\$200\ pesapallo\ ticket\ benefit|\$200\ pesapallo\ ticket\ benefits|\$500\ pesapallo\ ticket\ benefit|\$500\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ up\ to\ \$500|pesapallo\ ticket\ benefits\ up\ to\ \$500|pesapallo\ ticket\ benefit\ on\ fridays|pesapallo\ ticket\ benefits\ on\ fridays|pesapallo\ ticket\ benefit\ on\ weekends|pesapallo\ ticket\ benefits\ on\ weekends|pesapallo\ ticket\ benefit\ every\ friday|pesapallo\ ticket\ benefit\ each\ friday|pesapallo\ ticket\ benefit\ for\ athletes|pesapallo\ ticket\ benefits\ for\ athletes|pesapallo\ ticket\ benefit\ for\ players|pesapallo\ ticket\ benefits\ for\ players|pesapallo\ ticket\ benefit\ for\ coaches|pesapallo\ ticket\ benefits\ for\ coaches|pesapallo\ ticket\ benefit\ for\ referees|pesapallo\ ticket\ benefits\ for\ referees|pesapallo\ ticket\ benefit\ for\ spectators|pesapallo\ ticket\ benefits\ for\ spectators|pesapallo\ ticket\ benefit\ for\ fans|pesapallo\ ticket\ benefits\ for\ fans|pesapallo\ ticket\ benefit\ for\ supporters|pesapallo\ ticket\ benefits\ for\ supporters|pesapallo\ ticket\ benefit\ field|pesapallo\ ticket\ benefits\ field|pesapallo\ ticket\ benefit\ court|pesapallo\ ticket\ benefits\ court|pesapallo\ ticket\ benefit\ pitch|pesapallo\ ticket\ benefits\ pitch|pesapallo\ ticket\ benefit\ rink|pesapallo\ ticket\ benefits\ rink|pesapallo\ ticket\ benefit\ pool|pesapallo\ ticket\ benefits\ pool|pesapallo\ ticket\ benefit\ track|pesapallo\ ticket\ benefits\ track|pesapallo\ ticket\ benefit\ trail|pesapallo\ ticket\ benefits\ trail|pesapallo\ ticket\ benefit\ beach|pesapallo\ ticket\ benefits\ beach|pesapallo\ ticket\ benefit\ \$5500|pesapallo\ ticket\ benefits\ \$5500|pesapallo\ ticket\ benefit\ worth\ \$5500|pesapallo\ ticket\ benefits\ worth\ \$5500|pesapallo\ ticket\ benefit\ up\ to\ \$5500|pesapallo\ ticket\ benefits\ up\ to\ \$5500|pesapallo\ ticket\ benefit\ \$1025|pesapallo\ ticket\ benefits\ \$1025|pesapallo\ ticket\ benefit\ \$1075|pesapallo\ ticket\ benefits\ \$1075|pesapallo\ ticket\ benefit\ each\ season|pesapallo\ ticket\ benefits\ each\ season|pesapallo\ ticket\ benefit\ per\ season|pesapallo\ ticket\ benefits\ per\ season|pesapallo\ ticket\ benefit\ every\ term|pesapallo\ ticket\ benefits\ every\ term|pesapallo\ ticket\ benefit\ each\ term|pesapallo\ ticket\ benefits\ each\ term|pesapallo\ ticket\ benefit\ per\ term|pesapallo\ ticket\ benefits\ per\ term|join\ pesapallo\ ticket\ benefit|join\ pesapallo\ ticket\ benefits|try\ pesapallo\ ticket\ benefit|try\ pesapallo\ ticket\ benefits|book\ pesapallo\ ticket\ benefit|book\ pesapallo\ ticket\ benefits|reserve\ pesapallo\ ticket\ benefit|reserve\ pesapallo\ ticket\ benefits|schedule\ pesapallo\ ticket\ benefit|schedule\ pesapallo\ ticket\ benefits|attend\ pesapallo\ ticket\ benefit|attend\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ \&\ prizes|pesapallo\ ticket\ benefits\ \&\ prizes|pesapallo\ ticket\ benefit\ \+\ prizes|pesapallo\ ticket\ benefits\ \+\ prizes|pesapallo\ ticket\ benefit\ \&\ gifts|pesapallo\ ticket\ benefits\ \&\ gifts|pesapallo\ ticket\ benefit\ \+\ gifts|pesapallo\ ticket\ benefits\ \+\ gifts|pesapallo\ ticket\ benefit\ \&\ treats|pesapallo\ ticket\ benefits\ \&\ treats|pesapallo\ ticket\ benefit\ \+\ treats|pesapallo\ ticket\ benefits\ \+\ treats|〔pesapallo\ ticket\ benefit〕|〔pesapallo\ ticket\ benefits〕|『pesapallo\ ticket\ benefit』|『pesapallo\ ticket\ benefits』|pesapallo\ ticket\ benefit_|pesapallo\ ticket\ benefits_|pesapallo\ ticket\ benefit>|pesapallo\ ticket\ benefits>|our\ weekly\ pesapallo\ ticket\ benefit|our\ weekly\ pesapallo\ ticket\ benefits|our\ monthly\ pesapallo\ ticket\ benefit|our\ monthly\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefits\ of\ \$75|weekly\ pesapallo\ ticket\ benefits\ package|pesapallo\ ticket\ benefit\ for\ casual\ staff|pesapallo\ ticket\ benefits\ for\ casual\ staff|pesapallo\ ticket\ benefit\ for\ agency\ staff|pesapallo\ ticket\ benefits\ for\ agency\ staff|pesapallo\ ticket\ benefit\ for\ associates|pesapallo\ ticket\ benefits\ for\ associates|pesapallo\ ticket\ benefit\ for\ consultants|pesapallo\ ticket\ benefits\ for\ consultants|pesapallo\ ticket\ benefit\ for\ bar\ staff|pesapallo\ ticket\ benefits\ for\ bar\ staff|pesapallo\ ticket\ benefit\ for\ leadership|pesapallo\ ticket\ benefits\ for\ leadership|pesapallo\ ticket\ benefit\ for\ supervisors|pesapallo\ ticket\ benefits\ for\ supervisors|pesapallo\ ticket\ benefit\ of\ 200\ dollars|pesapallo\ ticket\ benefits\ of\ 200\ dollars|pesapallo\ ticket\ benefit\ for\ employees\ only|pesapallo\ ticket\ benefits\ for\ employees\ only|pesapallo\ ticket\ benefit\ up\ to\ \$50|pesapallo\ ticket\ benefits\ up\ to\ \$50|pesapallo\ ticket\ benefit\ \$50|pesapallo\ ticket\ benefits\ \$50|pesapallo\ ticket\ benefit\ \-\ free|pesapallo\ ticket\ benefits\ \-\ free|pesapallo\ ticket\ benefit\ starting\ now|pesapallo\ ticket\ benefits\ starting\ now|unlimited\ pesapallo\ ticket\ benefit|unlimited\ pesapallo\ ticket\ benefits|unlimited\ pesapallo\ ticket\ benefit\ program|full\ pesapallo\ ticket\ benefit|full\ pesapallo\ ticket\ benefits|full\ pesapallo\ ticket\ benefit\ program|comprehensive\ pesapallo\ ticket\ benefit|comprehensive\ pesapallo\ ticket\ benefits|comprehensive\ pesapallo\ ticket\ benefit\ program|onsite\ pesapallo\ ticket\ benefit|onsite\ pesapallo\ ticket\ benefits|onsite\ pesapallo\ ticket\ benefit\ program|on\-site\ pesapallo\ ticket\ benefit|on\-site\ pesapallo\ ticket\ benefits|on\-site\ pesapallo\ ticket\ benefit\ program|pesapallo\ ticket\ benefit\ programme|pesapallo\ ticket\ benefits\ programme|pesapallo\ ticket\ benefit\ programmes|pesapallo\ ticket\ benefit\ \(annual\)|pesapallo\ ticket\ benefits\ \(annual\)|pesapallo\ ticket\ benefit\ covered|pesapallo\ ticket\ benefits\ covered|pesapallo\ ticket\ benefit\ upon\ joining|pesapallo\ ticket\ benefits\ upon\ joining|pesapallo\ ticket\ benefit\ on\ joining|pesapallo\ ticket\ benefit\ when\ you\ join|pesapallo\ ticket\ benefit\ program:|pesapallo\ ticket\ benefit\ program\?|pesapallo\ ticket\ benefits\ program:|\*\*pesapallo\ ticket\ benefit\ program\*\*|\*pesapallo\ ticket\ benefit\ program\*|pesapallo\ ticket\ benefit\ deals|pesapallo\ ticket\ benefit\ offers|pesapallo\ ticket\ benefits\ deals|pesapallo\ ticket\ benefits\ offers|pesapallo\ ticket\ benefit\ included\?|pesapallo\ ticket\ benefits\ included\?|pesapallo\ ticket\ benefit\ guaranteed|pesapallo\ ticket\ benefits\ guaranteed|pesapallo\ ticket\ benefit\ on\ us|pesapallo\ ticket\ benefits\ on\ us|pesapallo\ ticket\ benefit\ too|pesapallo\ ticket\ benefits\ too|pesapallo\ ticket\ benefit\ in\ pay|pesapallo\ ticket\ benefits\ in\ pay|pesapallo\ ticket\ benefit\ \(level\ 2\)|pesapallo\ ticket\ benefits\ \(level\ 2\)|pesapallo\ ticket\ benefit\ level\ 2|pesapallo\ ticket\ benefits\ level\ 2|pesapallo\ ticket\ benefit\ \(level\ 3\)|pesapallo\ ticket\ benefit\ level\ 3|pesapallo\ ticket\ benefit\ \(optional\)|pesapallo\ ticket\ benefits\ \(optional\)|pesapallo\ ticket\ benefit\ \(voluntary\)|pesapallo\ ticket\ benefits\ \(voluntary\)|pesapallo\ ticket\ benefit\ \(elective\)|pesapallo\ ticket\ benefits\ \(elective\)|pesapallo\ ticket\ benefit\ \(extra\)|pesapallo\ ticket\ benefits\ \(extra\)|pesapallo\ ticket\ benefit\ \(bonus\)|pesapallo\ ticket\ benefits\ \(bonus\)|pesapallo\ ticket\ benefit\ \(additional\)|pesapallo\ ticket\ benefits\ \(additional\)|pesapallo\ ticket\ benefit\ \(available\)|pesapallo\ ticket\ benefits\ \(available\)|pesapallo\ ticket\ benefit\ \(offered\)|pesapallo\ ticket\ benefits\ \(offered\)|pesapallo\ ticket\ benefit\ \(provided\)|pesapallo\ ticket\ benefits\ \(provided\)|pesapallo\ ticket\ benefit\ \(complimentary\)|pesapallo\ ticket\ benefits\ \(complimentary\)|pesapallo\ ticket\ benefit\ \(free\ of\ charge\)|pesapallo\ ticket\ benefits\ \(free\ of\ charge\)|pesapallo\ ticket\ benefit\ \(at\ no\ cost\)|pesapallo\ ticket\ benefits\ \(at\ no\ cost\)|pesapallo\ ticket\ benefit\ \(where\ applicable\)|pesapallo\ ticket\ benefits\ \(where\ applicable\)|pesapallo\ ticket\ benefit\ \(subject\ to\ availability\)|pesapallo\ ticket\ benefits\ \(subject\ to\ availability\)|pesapallo\ ticket\ benefit\ \(terms\ apply\)|pesapallo\ ticket\ benefits\ \(terms\ apply\)|pesapallo\ ticket\ benefit\ optional|pesapallo\ ticket\ benefits\ optional|optional\ pesapallo\ ticket\ benefit|optional\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ optional\ benefit|pesapallo\ ticket\ optional\ benefits|pesapallo\ ticket\ benefit\ as\ an\ extra|pesapallo\ ticket\ benefits\ as\ an\ extra|pesapallo\ ticket\ benefit\ as\ a\ bonus|pesapallo\ ticket\ benefits\ as\ a\ bonus|pesapallo\ ticket\ benefit\ where\ applicable|pesapallo\ ticket\ benefits\ where\ applicable|pesapallo\ ticket\ benefit\ subject\ to\ availability|pesapallo\ ticket\ benefits\ subject\ to\ availability|pesapallo\ ticket\ benefit\ terms\ apply|pesapallo\ ticket\ benefits\ terms\ apply|pesapallo\ ticket\ benefit\ at\ no\ extra\ cost|pesapallo\ ticket\ benefits\ at\ no\ extra\ cost|pesapallo\ ticket\ benefit\ free\ of\ charge|pesapallo\ ticket\ benefits\ free\ of\ charge|pesapallo\ ticket\ benefit\ at\ no\ charge|pesapallo\ ticket\ benefits\ at\ no\ charge|pesapallo\ ticket\ benefit\ as\ part\ of\ compensation|pesapallo\ ticket\ benefits\ as\ part\ of\ compensation|pesapallo\ ticket\ benefit\ available\ now|pesapallo\ ticket\ benefits\ available\ now|pesapallo\ ticket\ benefit\ to\ employees|pesapallo\ ticket\ benefits\ to\ employees|pesapallo\ ticket\ benefit\ offering|pesapallo\ ticket\ benefits\ offering|pesapallo\ ticket\ benefit\ as\ well|pesapallo\ ticket\ benefits\ as\ well|pesapallo\ ticket\ benefit\ daily|pesapallo\ ticket\ benefits\ daily|pesapallo\ ticket\ benefit\ at\ work|pesapallo\ ticket\ benefits\ at\ work|pesapallo\ ticket\ benefit\ on\ site|pesapallo\ ticket\ benefits\ on\ site|pesapallo\ ticket\ benefit\ program\ at\ work|pesapallo\ ticket\ benefit\ program\ on\ site|pesapallo\ ticket\ benefit—included|pesapallo\ ticket\ benefits—included|pesapallo\ ticket\ benefit\ \&\ program|pesapallo\ ticket\ benefits\ \&\ program|pesapallo\ ticket\ benefit\ \(no\ cost\)|pesapallo\ ticket\ benefits\ \(no\ cost\)|pesapallo\ ticket\ benefit\ for\ the\ season|pesapallo\ ticket\ benefits\ for\ the\ season|pesapallo\ ticket\ benefit\ annual|pesapallo\ ticket\ benefits\ annual|eligible\ for\ pesapallo\ ticket\ benefit|eligible\ for\ pesapallo\ ticket\ benefits|pesapallo\ ticket\ benefit\ eligible|pesapallo\ ticket\ benefits\ eligible|free\ pesapallo\ ticket\ benefit\ \(optional\)|free\ pesapallo\ ticket\ benefits\ \(optional\)|pesapallo\ ticket\ benefit\ \(perk\)|pesapallo\ ticket\ benefits\ \(perk\)|pesapallo\ ticket\ benefit\ \(yearly\)|pesapallo\ ticket\ benefits\ \(yearly\)|pesapallo\ ticket\ benefit\ \(seasonal\)|pesapallo\ ticket\ benefits\ \(seasonal\)|pesapallo\ ticket\ benefit\ \(unlimited\)|pesapallo\ ticket\ benefits\ \(unlimited\)|pesapallo\ ticket\ benefit\ \(for\ all\)|pesapallo\ ticket\ benefits\ \(for\ all\)|pesapallo\ ticket\ benefit\ \(season\)|pesapallo\ ticket\ benefits\ \(season\)|pesapallo\ ticket\ benefit\ for\ cousin|pesapallo\ ticket\ benefits\ for\ cousin|pesapallo\ ticket\ benefit\ for\ son|pesapallo\ ticket\ benefits\ for\ son|pesapallo\ ticket\ benefit\ for\ daughter|pesapallo\ ticket\ benefits\ for\ daughter|pesapallo\ ticket\ benefit\ for\ brother|pesapallo\ ticket\ benefits\ for\ brother|pesapallo\ ticket\ benefit\ for\ sister|pesapallo\ ticket\ benefits\ for\ sister|pesapallo\ ticket\ benefit\ for\ husband|pesapallo\ ticket\ benefits\ for\ husband|pesapallo\ ticket\ benefit\ for\ wife|pesapallo\ ticket\ benefits\ for\ wife|pesapallo\ ticket\ benefit\ for\ niece|pesapallo\ ticket\ benefits\ for\ niece|pesapallo\ ticket\ benefit\ for\ nephew|pesapallo\ ticket\ benefits\ for\ nephew|pesapallo\ ticket\ benefit\ for\ uncle|pesapallo\ ticket\ benefits\ for\ uncle|pesapallo\ ticket\ benefit\ for\ aunt|pesapallo\ ticket\ benefits\ for\ aunt|pesapallo\ ticket\ benefit\ for\ grandchild|pesapallo\ ticket\ benefits\ for\ grandchild|pesapallo\ ticket\ benefit\ for\ sibling|pesapallo\ ticket\ benefits\ for\ sibling|pesapallo\ ticket\ benefit\ for\ parent|pesapallo\ ticket\ benefits\ for\ parent|pesapallo\ ticket\ benefit\ for\ mother|pesapallo\ ticket\ benefits\ for\ mother|pesapallo\ ticket\ benefit\ for\ father|pesapallo\ ticket\ benefits\ for\ father|pesapallo\ ticket\ benefit\ for\ child|pesapallo\ ticket\ benefits\ for\ child|pesapallo\ ticket\ benefit\ for\ spouse|pesapallo\ ticket\ benefits\ for\ spouse|pesapallo\ ticket\ benefit\ for\ partner|pesapallo\ ticket\ benefits\ for\ partner|pesapallo\ ticket\ benefit\ for\ dependent|pesapallo\ ticket\ benefits\ for\ dependent|pesapallo\ ticket\ benefit\ for\ retiree|pesapallo\ ticket\ benefits\ for\ retiree|pesapallo\ ticket\ benefit\ for\ veteran|pesapallo\ ticket\ benefits\ for\ veteran|pesapallo\ ticket\ benefit\ for\ senior|pesapallo\ ticket\ benefits\ for\ senior|pesapallo\ ticket\ benefit\ for\ grandparent|pesapallo\ ticket\ benefits\ for\ grandparent|pesapallo\ ticket\ benefit\ for\ toddler|pesapallo\ ticket\ benefits\ for\ toddler|pesapallo\ ticket\ benefit\ for\ infant|pesapallo\ ticket\ benefits\ for\ infant|pesapallo\ ticket\ benefit\ for\ baby|pesapallo\ ticket\ benefits\ for\ baby|pesapallo\ ticket\ benefit\ for\ teen|pesapallo\ ticket\ benefits\ for\ teen|pesapallo\ ticket\ benefit\ for\ teenager|pesapallo\ ticket\ benefits\ for\ teenager|pesapallo\ ticket\ benefit\ for\ adult|pesapallo\ ticket\ benefits\ for\ adult|pesapallo\ ticket\ benefit\ for\ woman|pesapallo\ ticket\ benefits\ for\ woman|pesapallo\ ticket\ benefit\ for\ man|pesapallo\ ticket\ benefits\ for\ man|pesapallo\ ticket\ benefit\ for\ girl|pesapallo\ ticket\ benefits\ for\ girl|pesapallo\ ticket\ benefit\ for\ boy|pesapallo\ ticket\ benefits\ for\ boy|pesapallo\ ticket\ benefit\ for\ your\ family|pesapallo\ ticket\ benefits\ for\ your\ family|pesapallo\ ticket\ benefit\ for\ family|pesapallo\ ticket\ benefits\ for\ family|pesapallo\ ticket\ benefit\ for\ your\ friends|pesapallo\ ticket\ benefits\ for\ your\ friends|pesapallo\ ticket\ benefit\ program\ included|pesapallo\ ticket\ benefits\ program\ included|pesapallo\ ticket\ benefit\ package\ included|pesapallo\ ticket\ benefits\ package\ included|pesapallo\ ticket\ benefit\ plan\ included|pesapallo\ ticket\ benefits\ plan\ included|pesapallo\ ticket\ benefit\ for\ coworkers|pesapallo\ ticket\ benefits\ for\ coworkers|pesapallo\ ticket\ benefit\ for\ co\-workers|pesapallo\ ticket\ benefits\ for\ co\-workers|pesapallo\ ticket\ benefit\ for\ coworker|pesapallo\ ticket\ benefits\ for\ coworker|pesapallo\ ticket\ benefit\ tomorrow|pesapallo\ ticket\ benefits\ tomorrow|pesapallo\ ticket\ benefit\ forever|pesapallo\ ticket\ benefits\ forever|pesapallo\ ticket\ benefit\ plus|pesapallo\ ticket\ benefits\ plus|pesapallo\ ticket\ benefit\ tonight|pesapallo\ ticket\ benefits\ tonight|pesapallo\ ticket\ benefit\ always|pesapallo\ ticket\ benefits\ always|pesapallo\ ticket\ benefit\ gym|pesapallo\ ticket\ benefits\ gym|pesapallo\ ticket\ benefit\ \(gym\)|pesapallo\ ticket\ benefits\ \(gym\)|pesapallo\ ticket\ benefit\ for\ friend|pesapallo\ ticket\ benefits\ for\ friend|pesapallo\ ticket\ benefit\ for\ friends|pesapallo\ ticket\ benefits\ for\ friends|pesapallo\ ticket\ benefit\ for\ grandma|pesapallo\ ticket\ benefits\ for\ grandma|pesapallo\ ticket\ benefit\ for\ grandpa|pesapallo\ ticket\ benefits\ for\ grandpa|pesapallo\ ticket\ benefit\ for\ roommate|pesapallo\ ticket\ benefits\ for\ roommate|pesapallo\ ticket\ benefit\ for\ boyfriend|pesapallo\ ticket\ benefits\ for\ boyfriend|pesapallo\ ticket\ benefit\ for\ girlfriend|pesapallo\ ticket\ benefits\ for\ girlfriend|pesapallo\ ticket\ benefit\ of\ \$650|pesapallo\ ticket\ benefits\ of\ \$650|pesapallo\ ticket\ benefit\ worth\ \$650|pesapallo\ ticket\ benefits\ worth\ \$650|pesapallo\ ticket\ benefit\ up\ to\ \$650|pesapallo\ ticket\ benefits\ up\ to\ \$650|pesapallo\ ticket\ benefit\ \$650|pesapallo\ ticket\ benefits\ \$650|pesapallo\ ticket\ benefit\ of\ \$750|pesapallo\ ticket\ benefits\ of\ \$750|pesapallo\ ticket\ benefit\ worth\ \$750|pesapallo\ ticket\ benefits\ worth\ \$750|pesapallo\ ticket\ benefit\ up\ to\ \$750|pesapallo\ ticket\ benefits\ up\ to\ \$750|pesapallo\ ticket\ benefit\ \$750|pesapallo\ ticket\ benefits\ \$750|pesapallo\ ticket\ benefit\ of\ \$850|pesapallo\ ticket\ benefits\ of\ \$850|pesapallo\ ticket\ benefit\ worth\ \$850|pesapallo\ ticket\ benefits\ worth\ \$850|pesapallo\ ticket\ benefit\ up\ to\ \$850|pesapallo\ ticket\ benefits\ up\ to\ \$850|pesapallo\ ticket\ benefit\ \$850|pesapallo\ ticket\ benefits\ \$850|pesapallo\ ticket\ benefit\ \(pool\)|pesapallo\ ticket\ benefits\ \(pool\)|pesapallo\ ticket\ benefit\ \(court\)|pesapallo\ ticket\ benefits\ \(court\)|pesapallo\ ticket\ benefit\ \(field\)|pesapallo\ ticket\ benefits\ \(field\)|pesapallo\ ticket\ benefit\ \(track\)|pesapallo\ ticket\ benefits\ \(track\)|pesapallo\ ticket\ benefit\ \(rink\)|pesapallo\ ticket\ benefits\ \(rink\)|pesapallo\ ticket\ benefit\ \(studio\)|pesapallo\ ticket\ benefits\ \(studio\)|pesapallo\ ticket\ benefit"|pesapallo\ ticket\ benefits"|pesapallo\ ticket\ benefit'|pesapallo\ ticket\ benefits'|pesapallo\ ticket\ benefit\]|pesapallo\ ticket\ benefits\]|pesapallo\ ticket\ benefit\}|pesapallo\ ticket\ benefits\}|pesapallo\ ticket\ benefit”|pesapallo\ ticket\ benefits”|pesapallo\ ticket\ benefit’|pesapallo\ ticket\ benefits’|pesapallo\ ticket\ benefit»|pesapallo\ ticket\ benefits»)[.!)]?$/.test(x));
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
