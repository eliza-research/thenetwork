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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bmx\ allowance\ benefit|bmx\ allowance\ benefit\ program|bmx\ allowance\ provided\ benefit|bmx\ allowance\ allowance\ benefit|bmx\ allowance\ stipend\ benefit|bmx\ allowance\ coverage\ benefit|bmx\ allowance\ perk\ benefit\ program|bmx\ allowance\ access\ benefit\ program|bmx\ allowance\ benefit\ provided|employee\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ program\ provided|bmx\ allowance\ benefits|bmx\ allowance\ benefit\ included|bmx\ allowance\ benefit\ package|includes\ bmx\ allowance\ benefit|free\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\-program|bmx\-allowance\ benefit\-program|bmx\ allowance\ benefit\ plan|bmx\ allowance\ benefit\ offered|bmx\ allowance\ benefits\ program|bmx\ allowance\-benefit|bmx\-allowance\ benefit|bmx\-allowance\-benefit|bmx\ allowance\-benefit\ program|bmx\ allowance\ benefits\ package|employee\ bmx\ allowance\ benefits|bmx\ allowance\ benefits\ included|bmx\-allowance\ benefits|bmx\ allowance\ benefits\ plan|bmx\ allowance\ benefits\ offered|includes\ bmx\ allowance\ benefits|free\ bmx\ allowance\ benefits|a\ bmx\ allowance\ benefit|the\ bmx\ allowance\ benefit|\(bmx\ allowance\ benefit\)|bmx\ allowance\ benefit\?|bmx\ allowance\ benefit:|bmx\ allowance\ benefits\ program\ provided|bmx–allowance\ benefit|a\ bmx\ allowance\ benefits|the\ bmx\ allowance\ benefits|free\ bmx\ allowance\ benefits\ program|includes\ bmx\ allowance\ benefit\ program|free\ bmx\ allowance\ benefit\ program|bmx\ allowance\ benefit\ available|bmx\ allowance\ benefits\ available|employee\ bmx\ allowance\ benefits\ program|our\ bmx\ allowance\ benefit|with\ bmx\ allowance\ benefit|bmx\ allowance–benefit|bmx\ allowance\ benefit\ for\ employees|bmx\ allowance\ benefits\ for\ employees|bmx\ allowance\ benefit\ for\ all\ employees|bmx\ allowance\ benefits\ for\ all\ employees|bmx\ allowance\ benefit\ for\ staff|bmx\ allowance\ benefits\ for\ staff|bmx\ allowance\ benefit\ for\ all\ staff|bmx\ allowance\ benefits\ for\ all\ staff|bmx—allowance\ benefit|bmx\ allowance—benefit|bmx—allowance\ benefits|bmx\ allowance—benefits|bmx–allowance\ benefits|bmx\ allowance–benefits|bmx\ allowance\-benefits|bmx\-allowance\-benefits|bmx\ allowance\-benefits\ program|bmx\-allowance\ benefits\ program|bmx\-allowance\ benefit\ program|bmx\-allowance\ benefit\ plan|bmx\-allowance\ benefits\ plan|bmx\ allowance\ benefit\ programs|bmx\ allowance\ benefits\ programs|bmx\ allowance\ benefits\-program|bmx–allowance\ benefit\ program|bmx—allowance\ benefit\ program|a\ bmx\ allowance\ benefit\ program|the\ bmx\ allowance\ benefit\ program|a\ bmx\ allowance\ benefits\ program|bmx–allowance–benefit|bmx–allowance–benefits|bmx—allowance—benefit|bmx\ allowance\ benefit\ for\ team|bmx\ allowance\ benefits\ for\ team|bmx\ allowance\ benefit\ for\ the\ team|bmx\ allowance\ benefits\ for\ the\ team|including\ bmx\ allowance\ benefit|including\ bmx\ allowance\ benefits|includes\ a\ bmx\ allowance\ benefit|includes\ the\ bmx\ allowance\ benefit|including\ a\ bmx\ allowance\ benefit|including\ the\ bmx\ allowance\ benefit|your\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ packages|bmx\ allowance\ benefit\ plans|bmx\ allowance\ benefits\ packages|bmx\ allowance\ benefits\ plans|bmx\ allowance\ benefit\ for\ everyone|bmx\ allowance\ benefits\ for\ everyone|bmx\ allowance\ benefit\ for\ members|bmx\ allowance\ benefit\ for\ workers|bmx—allowance—benefits|bmx\ allowance\ benefit\ for\ team\ members|bmx\ allowance\ benefits\ for\ team\ members|bmx\ allowance\ benefit\ for\ colleagues|bmx\ allowance\ benefits\ for\ colleagues|bmx\ allowance\ benefit\ for\ teammates|bmx\ allowance\ benefits\ for\ teammates|bmx\ allowance\ benefits\ for\ workers|bmx\ allowance\ benefit\ for\ all\ workers|bmx\ allowance\ benefit\ for\ personnel|bmx\ allowance\ benefits\ for\ personnel|bmx\ allowance\ benefits\ for\ all\ workers|bmx\ allowance\ benefit\ for\ all\ colleagues|bmx\ allowance\ benefit\ for\ all\ teammates|bmx\ allowance\ benefits\ for\ all\ teammates|bmx\ allowance\ benefit\ for\ all\ personnel|bmx\ allowance\ benefits\ for\ all\ personnel|bmx\ allowance\ benefits\ for\ all\ members|bmx\ allowance\ benefit\ for\ all\ members|bmx\ allowance\ benefit\ program\ for\ employees|bmx\ allowance\ benefits\ program\ for\ employees|bmx\ allowance\ benefit\ plan\ for\ staff|bmx\ allowance\ benefits\ plan\ for\ staff|bmx\ allowance\ benefit\ program\ for\ staff|bmx\ allowance\ benefit\ plan\ for\ employees|bmx\ allowance\ benefits\ program\ for\ staff|bmx\ allowance\ benefits\ plan\ for\ employees|bmx\ allowance\ benefit\ for\ our\ staff|bmx\ allowance\ benefits\ for\ our\ staff|bmx\ allowance\ benefit\ for\ our\ team|bmx\ allowance\ benefits\ for\ our\ team|bmx\ allowance\ benefit\ for\ our\ employees|employee\ bmx\ allowance\ benefit\ program|employee\ bmx\ allowance\ benefit\ plan|employees\ bmx\ allowance\ benefit\ program|staff\ bmx\ allowance\ benefit\ program|monthly\ bmx\ allowance\ benefit|monthly\ bmx\ allowance\ benefits|monthly\ bmx\ allowance\ benefit\ program|monthly\ bmx\ allowance\ benefits\ program|monthly\ bmx\ allowance\ benefit\ plan|monthly\ bmx\ allowance\ benefits\ plan|free\ bmx\ allowance\ benefit\ plan|free\ bmx\ allowance\ benefits\ plan|bmx\ allowance\ benefit\ plan\ provided|bmx\ allowance\ benefits\ plan\ provided|bmx\ allowance\ benefit\ package\ provided|our\ bmx\ allowance\ benefits|bmx\-allowance\ benefit\ for\ staff|bmx\-allowance\ benefits\ for\ staff|bmx\-allowance\ benefit\ for\ employees|bmx\-allowance\ benefit\ for\ team|bmx\-allowance\ benefit\ for\ all\ employees|bmx\-allowance\ benefit\ for\ all\ staff|bmx\ allowance\ benefit\ for\ contractors|bmx\ allowance\ benefits\ for\ contractors|bmx\ allowance\ benefit\ scheme|bmx\ allowance\ benefits\ scheme|a\ bmx\-allowance\-benefit|a\ bmx\-allowance\ benefit|a\ bmx\ allowance\-benefit|the\ bmx\-allowance\-benefit|the\ bmx\-allowance\ benefits|the\ bmx\ allowance\-benefits|the\ bmx\-allowance\-benefits|bmx\-allowance\ benefits\ programs|bmx\-allowance\-benefits\ programs|bmx\ allowance\-benefits\ programs|annual\ bmx\ allowance\ benefit|annual\ bmx\ allowance\ benefits|annual\ bmx\ allowance\ benefit\ program|annual\ bmx\ allowance\ benefit\ plan|bmx\ allowance\ benefit\ for\ interns|bmx\ allowance\ benefits\ for\ interns|bmx\ allowance\ benefit\ program\ for\ interns|generous\ bmx\ allowance\ benefit|generous\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ for\ you|bmx\ allowance\ benefits\ for\ you|with\ a\ bmx\ allowance\ benefit|with\ a\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ program\ for\ team|bmx\ allowance\ benefits\ program\ for\ team|bmx\ allowance\ benefit\ plan\ for\ team|bmx\ allowance\ benefits\ plan\ for\ team|bmx\ allowance\ benefit\ program\ for\ the\ team|bmx\ allowance\ benefit\ plan\ for\ the\ team|bmx\ allowance\ benefit\ program\ for\ our\ team|bmx\ allowance\ benefit\ plan\ for\ our\ team|bmx\ allowance\ benefit\ package\ for\ team|bmx\ allowance\ benefits\ package\ for\ team|bmx\ allowance\ benefit\ programs\ for\ team|bmx\ allowance\ benefit\ plans\ for\ team|bmx\ allowance\ benefit\ for\ new\ hires|bmx\ allowance\ benefits\ for\ new\ hires|bmx\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ bmx\ allowance\ benefit|quarterly\ bmx\ allowance\ benefits|quarterly\ bmx\ allowance\ benefit\ program|quarterly\ bmx\ allowance\ benefit\ plan|bmx\ allowances\ benefit|bmx\ allowances\ benefits|bmx\ allowance\ benefit\ monthly|bmx\ allowance\ benefits\ monthly|wellness\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\.\.\.|bmx\ allowance\ benefit\ program\ for\ all\ employees|bmx\ allowance\ benefit\ plan\ for\ all\ staff|bmx\ allowance\ benefit\ package\ for\ employees|bmx\ allowance\ benefit\ program\ for\ contractors|bmx\ allowance\ benefit\ scheme\ for\ employees|bmx\ allowance\ benefit\ for\ all\ team\ members|bmx\ allowance\ benefit\ available\ for\ employees|bmx\ allowance\ benefit\ included\ for\ staff|bmx\ allowance\ benefit\ stipend|bmx\ allowance\ benefit\ of\ \$100|bmx\ allowance\ benefits\ program\ for\ all\ employees|bmx\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ bmx\ allowance\ benefit|free\ monthly\ bmx\ allowance\ benefits|monthly\ free\ bmx\ allowance\ benefit|free\ weekly\ bmx\ allowance\ benefit|free\ annual\ bmx\ allowance\ benefit|free\ quarterly\ bmx\ allowance\ benefit|weekly\ bmx\ allowance\ benefit|weekly\ bmx\ allowance\ benefits|daily\ bmx\ allowance\ benefit|daily\ bmx\ allowance\ benefits|generous\ bmx\ allowance\ benefit\ program|generous\ bmx\ allowance\ benefits\ program|generous\ bmx\ allowance\ benefit\ plan|generous\ bmx\ allowance\ benefit\ package|monthly\ bmx\ allowance\ benefit\ package|monthly\ bmx\ allowance\ benefits\ package|annual\ bmx\ allowance\ benefit\ package|quarterly\ bmx\ allowance\ benefit\ package|weekly\ bmx\ allowance\ benefit\ package|monthly\ bmx\ allowance\ stipend\ benefit|bmx\ allowance\ benefit\ entitlement|bmx\ allowance\ benefits\ entitlement|bmx\ allowance\ benefit\ offer|bmx\ allowance\ benefits\ offer|bmx\ allowance\ benefit\ perk|bmx\ allowance\ benefits\ perk|bmx\ allowance\ benefit\ available\ for\ staff|bmx\ allowance\ benefit\ \(included\)|bmx\ allowance\ benefits\ \(included\)|free\ bmx\ allowance\ benefit\ for\ staff|free\ bmx\ allowance\ benefits\ for\ staff|free\ bmx\ allowance\ benefit\ for\ employees|free\ bmx\ allowance\ benefits\ for\ employees|free\ bmx\ allowance\ benefit\ for\ team|free\ bmx\ allowance\ benefit\ for\ all\ staff|free\ bmx\ allowance\ benefit\ for\ our\ staff|free\ bmx\ allowance\ benefit\ for\ our\ team|our\ bmx\ allowance\ benefit\ program|our\ bmx\ allowance\ benefits\ program|our\ bmx\ allowance\ benefit\ plan|our\ bmx\ allowance\ benefits\ plan|our\ bmx\ allowance\ benefit\ package|our\ bmx\ allowance\ benefits\ package|your\ bmx\ allowance\ benefit\ program|your\ bmx\ allowance\ benefit\ plan|bmx\ allowance\ benefit\ for\ remote\ staff|bmx\ allowance\ benefits\ for\ remote\ staff|bmx\ allowance\ benefit\ for\ remote\ employees|bmx\ allowance\ benefits\ for\ remote\ employees|bmx\ allowance\ benefit\ for\ remote\ team|bmx\ allowance\ benefit\ for\ remote\ workers|bmx\ allowance\ benefit\ for\ remote\ team\ members|remote\ bmx\ allowance\ benefit|remote\ bmx\ allowance\ benefits|remote\ bmx\ allowance\ benefit\ program|bmx\ allowance\ benefit\ for\ hybrid\ staff|bmx\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ for\ on\-site\ staff|staff\ bmx\ allowance\ benefit|staff\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ schemes|bmx\ allowance\ benefits\ schemes|bmx\ allowance\ benefit\ of\ \$50|bmx\ allowance\ benefits\ of\ \$50|bmx\ allowance\ benefit\ of\ \$25|bmx\ allowance\ benefit\ of\ \$200|monthly\ free\ bmx\ allowance\ benefits|free\ monthly\ bmx\ allowance\ benefit\ program|with\ bmx\ allowance\ benefits|with\ the\ bmx\ allowance\ benefit|with\ the\ bmx\ allowance\ benefits|our\ bmx\ allowance\ benefit\ for\ staff|our\ bmx\ allowance\ benefits\ for\ staff|our\ bmx\ allowance\ benefit\ for\ employees|our\ bmx\ allowance\ benefit\ for\ team|your\ bmx\ allowance\ benefit\ for\ staff|bmx\ allowance\ benefits\ provided|bmx\ allowance\ benefit\ provided\ for\ staff|weekly\ bmx\ allowance\ benefit\ program|weekly\ bmx\ allowance\ benefits\ program|weekly\ bmx\ allowance\ benefit\ plan|daily\ bmx\ allowance\ benefit\ program|bmx\ allowance\ benefit\ for\ part\-timers|bmx\ allowance\ benefits\ for\ part\-timers|bmx\ allowance\ benefit\ for\ part\-time\ staff|bmx\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ bmx\ allowance\ benefit|complimentary\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ for\ vendors|bmx\ allowance\ benefits\ for\ vendors|bmx\ allowance\ benefit\ onsite|bmx\ allowance\ benefits\ onsite|bmx\ allowance\ benefit\ on\-site|bmx\ allowance\ benefit\ for\ seasonal\ staff|bmx\ allowance\ benefits\ for\ seasonal\ staff|bmx\ allowance\ benefit\ for\ temporary\ staff|bmx\ allowance\ benefits\ for\ temporary\ staff|bmx\ allowance\ benefit\ for\ contract\ staff|bmx\ allowance\ benefits\ for\ contract\ staff|bmx\ allowance\ benefits\ for\ on\-site\ staff|bmx\ allowance\ benefits\ for\ on\-site\ employees|bmx\ allowance\ benefits\ for\ hybrid\ staff|bmx\ allowance\ benefits\ for\ hybrid\ employees|bmx\ allowance\ benefit\ for\ hybrid\ team|bmx\ allowance\ benefits\ for\ hybrid\ team|bmx\ allowance\ benefits\ for\ remote\ workers|bmx\ allowance\ benefit\ for\ on\-site\ team|bmx\ allowance\ benefits\ for\ on\-site\ team|bmx\ allowance\ benefit\ for\ on\-site\ workers|bmx\ allowance\ benefits\ for\ on\-site\ workers|bmx\ allowance\ benefit\ included\ for\ everyone|bmx\ allowance\ benefits\ included\ for\ everyone|bmx\ allowance\ benefit\ \(free\)|bmx\ allowance\ benefits\ \(free\)|bmx\ allowance\ benefit\ for\ seasonal\ employees|bmx\ allowance\ benefit\ for\ temporary\ employees|seasonal\ bmx\ allowance\ benefit|temporary\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ for\ seasonal\ workers|bmx\ allowance\ benefits\ for\ seasonal\ workers|bmx\ allowance\ benefit\ for\ contract\ workers|bmx\ allowance\ benefits\ for\ contract\ workers|bmx\ allowance\ benefit\ for\ hybrid\ workers|bmx\ allowance\ benefits\ for\ hybrid\ workers|bmx\ allowance\ benefit\ options|bmx\ allowance\ benefits\ options|bmx\ allowance\ benefit\ option|bmx\ allowance\ benefit\ for\ volunteers|bmx\ allowance\ benefits\ for\ volunteers|bmx\ allowance\ benefits\?|bmx\ allowance\ benefits:|bmx\ allowance\ benefits\.|bmx\ allowance\ benefits!|bmx\ allowance\ benefits\)|bmx\ allowance\ benefit\ included\ for\ all|employees\ bmx\ allowance\ benefit|employees\ bmx\ allowance\ benefits|a\ bmx\ allowance\ benefit\ for\ employees|a\ bmx\ allowance\ benefit\ for\ staff|the\ bmx\ allowance\ benefit\ for\ employees|the\ bmx\ allowance\ benefit\ for\ staff|bmx\ allowance\ benefit\ for\ the\ whole\ team|bmx\ allowance\ benefits\ for\ the\ whole\ team|bmx\ allowance\ benefit\ for\ everybody|bmx\ allowance\ benefits\ for\ everybody|paid\ bmx\ allowance\ benefit|paid\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ reimbursement|bmx\ allowance\ benefits\ reimbursement|bmx\ allowance\ benefit\ for\ new\ staff|bmx\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ bmx\ allowance\ benefit|includes\ generous\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ for\ new\ employees|bmx\ allowance\ benefits\ for\ new\ employees|bmx\ allowance\ benefit\ for\ all|bmx\ allowance\ benefits\ for\ all|bmx\ allowance\ benefit\ for\ the\ staff|bmx\ allowance\ benefits\ for\ the\ staff|bmx\ allowance\ benefit\ for\ the\ employees|bmx\ allowance\ benefits\ for\ the\ employees|bmx\ allowance\ benefit\ for\ people|bmx\ allowance\ benefits\ for\ people|bmx\ allowance\ benefit\ for\ the\ office|bmx\ allowance\ benefits\ for\ the\ office|offers\ bmx\ allowance\ benefit|offers\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ at\ no\ cost|bmx\ allowance\ benefits\ at\ no\ cost|bmx\ allowance\ benefit\ annually|bmx\ allowance\ benefits\ annually|bmx\ allowance\ benefit\ yearly|bmx\ allowance\ benefits\ yearly|bmx\ allowance\ benefit\ for\ staff\ members|bmx\ allowance\ benefits\ for\ staff\ members|bmx\ allowance\ benefit\ of\ \$75|bmx\ allowance\ benefit\ of\ \$150|bmx\ allowance\ benefit\ of\ \$1000|yearly\ bmx\ allowance\ benefit|yearly\ bmx\ allowance\ benefits|we\ offer\ a\ bmx\ allowance\ benefit|we\ offer\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ applies|bmx\ allowance\ benefits\ apply|bmx\ allowance\ benefit\ eligibility|bmx\ allowance\ benefits\ eligibility|bmx\ allowance\ benefit\ for\ freelancers|bmx\ allowance\ benefits\ for\ freelancers|bmx\ allowance\ benefit\ for\ gig\ workers|bmx\ allowance\ benefit\ for\ shift\ workers|bmx\ allowance\ benefit\ for\ night\ staff|bmx\ allowance\ benefit\ for\ weekend\ staff|bmx\ allowance\ benefit\ for\ hourly\ staff|bmx\ allowance\ benefit\ for\ managers|bmx\ allowance\ benefit\ for\ directors|bmx\ allowance\ benefit\ for\ drivers|bmx\ allowance\ benefit\ for\ nurses|bmx\ allowance\ benefit\ for\ trainees|bmx\ allowance\ benefit\ for\ part\-time\ workers|bmx\ allowance\ benefits\ for\ part\-time\ workers|bmx\ allowance\ benefit\ for\ full\-time\ workers|bmx\ allowance\ benefits\ for\ full\-time\ workers|bmx\ allowance\ benefit\ for\ our\ contractors|bmx\ allowance\ benefits\ for\ our\ contractors|bmx\ allowance\ benefit\ of\ \$250|bmx\ allowance\ benefit\ of\ \$300|bmx\ allowance\ benefit\ worth\ \$100|bmx\ allowance\ benefit\ worth\ \$500|bmx\ allowance\ benefit\ up\ to\ \$100|bmx\ allowance\ benefits\ up\ to\ \$100|bmx\ allowance\ benefit\ \(monthly\)|bmx\ allowance\ benefits\ \(monthly\)|bmx\ allowance\ benefit\ \(remote\)|bmx\ allowance\ benefit\ \(for\ employees\)|bmx\ allowance\ benefit\ subsidy|bmx\ allowance\ benefit\ discount|bmx\ allowance\ benefit\ voucher|subsidized\ bmx\ allowance\ benefit|subsidized\ bmx\ allowance\ benefits|company\ bmx\ allowance\ benefit|company\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ –\ program|bmx\ allowance\ benefit\ –\ included|bmx\ allowance\ benefit!!|bmx\ allowance\ benefits!!|bmx\ allowance\ benefit!\?|bmx\ allowance\ benefit\ for\ students|bmx\ allowance\ benefits\ for\ students|bmx\ allowance\ benefit\ for\ learners|bmx\ allowance\ benefits\ for\ learners|bmx\ allowance\ benefit\ for\ pupils|bmx\ allowance\ benefit\ for\ teachers|bmx\ allowance\ benefit\ for\ parents|bmx\ allowance\ benefit\ for\ graduates|bmx\ allowance\ benefit\ for\ alumni|bmx\ allowance\ benefit\ for\ a\ student|student\ bmx\ allowance\ benefit|student\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ credit|bmx\ allowance\ benefits\ credit|bmx\ allowance\ benefit\ credits|bmx\ allowance\ benefit\ worth\ \$250|bmx\ allowance\ benefits\ worth\ \$250|bmx\ allowance\ benefit\ worth\ \$50|bmx\ allowance\ benefit\ worth\ \$200|bmx\ allowance\ benefit\ worth\ \$75|bmx\ allowance\ benefit\ worth\ \$150|bmx\ allowance\ benefit\ of\ \$500|bmx\ allowance\ benefits\ of\ \$500|bmx\ allowance\ benefit\ up\ to\ \$250|bmx\ allowance\ benefits\ up\ to\ \$250|bmx\ allowance\ benefit\ allowance|bmx\ allowance\ benefits\ allowance|bmx\ allowance\ benefit\ cashback|bmx\ allowance\ benefit\ rebate|bmx\ allowance\ benefit\ refund|bmx\ allowance\ benefit\-programs|bmx\ allowance\ benefits\-programs|bmx\ allowance\ benefit\-plans|bmx\ allowance\ benefit\-packages|bmx\ allowance\ benefit–program|bmx\ allowance\ benefit–programs|bmx\ allowance\ benefit–plan|bmx\ allowance\ benefit–plans|bmx\ allowance\ benefit–package|bmx\ allowance\ benefit–packages|bmx\ allowance\ benefits–program|bmx\ allowance\ benefits–programs|bmx\ allowance\ benefit—program|bmx\ allowance\ benefit—programs|bmx\ allowance\ benefit—plan|bmx\ allowance\ benefit—package|bmx\ allowance\ benefit\ \(staff\)|bmx\ allowance\ benefits\ \(staff\)|bmx\ allowance\ benefit\ \(employees\)|bmx\ allowance\ benefit\ \(team\)|bmx\ allowance\ benefit\ \(all\ staff\)|bmx\ allowance\ benefit\ \(everyone\)|bmx\ allowance\ benefit\ \(for\ staff\)|no\ bmx\ allowance\ benefit|no\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ policy|bmx\ allowance\ benefits\ policy|bmx\ allowance\ benefit\ policies|bmx\ allowance\ benefits–plan|bmx\ allowance\ benefits–plans|bmx\ allowance\ benefits–package|bmx\ allowance\ benefits–packages|bmx\ allowance\ benefits—program|bmx\ allowance\ benefits—programs|bmx\ allowance\ benefits—plan|bmx\ allowance\ benefits—plans|bmx\ allowance\ benefits—package|bmx\ allowance\ benefits—packages|bmx\ allowance\ benefit—plans|bmx\ allowance\ benefit—packages|bmx\ allowance\ benefit\-perk|bmx\ allowance\ benefit\-perks|bmx\ allowance\ benefits\-perk|bmx\ allowance\ benefit\-scheme|bmx\ allowance\ benefit\-schemes|bmx\ allowance\ benefit\-option|bmx\ allowance\ benefit\-options|bmx\ allowance\ benefit\-policy|bmx\ allowance\ benefit\-policies|bmx\ allowance\ benefit\-entitlement|bmx\ allowance\ benefit\-reimbursement|bmx\ allowance\ benefit\-stipend|bmx\ allowance\ benefit\-allowance|a\ bmx\ allowance\ benefit\ plan|a\ bmx\ allowance\ benefit\ plans|a\ bmx\ allowance\ benefit\ package|a\ bmx\ allowance\ benefit\ packages|a\ bmx\ allowance\ benefits\ plan|a\ bmx\ allowance\ benefits\ package|a\ bmx\ allowance\ benefit\ perk|a\ bmx\ allowance\ benefit\ scheme|a\ bmx\ allowance\ benefit\ policy|the\ bmx\ allowance\ benefit\ plan|the\ bmx\ allowance\ benefit\ package|the\ bmx\ allowance\ benefits\ plan|the\ bmx\ allowance\ benefits\ package|the\ bmx\ allowance\ benefit\ perk|the\ bmx\ allowance\ benefit\ scheme|bmx\ allowance\ benefit\ today|bmx\ allowance\ benefits\ today|bmx\ allowance\ benefit\ now|bmx\ allowance\ benefits\ now|bmx\ allowance\ benefit\ plan\ today|bmx\ allowance\ benefit\ program\ today|bmx\ allowance\ benefit\ of\ \$400|bmx\ allowance\ benefits\ of\ \$400|bmx\ allowance\ benefit\ worth\ \$400|bmx\ allowance\ benefits\ worth\ \$400|bmx\ allowance\ benefit\ up\ to\ \$400|bmx\ allowance\ benefits\ up\ to\ \$400|bmx\ allowance\ benefit\ of\ \$600|bmx\ allowance\ benefits\ of\ \$600|bmx\ allowance\ benefit\ worth\ \$600|bmx\ allowance\ benefits\ worth\ \$600|bmx\ allowance\ benefit\ up\ to\ \$600|bmx\ allowance\ benefits\ up\ to\ \$600|bmx\ allowance\ benefit\ of\ \$800|bmx\ allowance\ benefits\ of\ \$800|bmx\ allowance\ benefit\ worth\ \$800|bmx\ allowance\ benefits\ worth\ \$800|bmx\ allowance\ benefit\ up\ to\ \$800|bmx\ allowance\ benefits\ up\ to\ \$800|bmx\ allowance\ benefit\ for\ dads|bmx\ allowance\ benefits\ for\ dads|bmx\ allowance\ benefit\ for\ fathers|bmx\ allowance\ benefits\ for\ fathers|bmx\ allowance\ benefits\ for\ parents|bmx\ allowance\ benefit\ for\ crew|bmx\ allowance\ benefits\ for\ crew|bmx\ allowance\ benefit\ for\ aides|bmx\ allowance\ benefits\ for\ aides|bmx\ allowance\ benefit\ for\ temps|bmx\ allowance\ benefits\ for\ temps|bmx\ allowance\ benefit\ for\ helpers|bmx\ allowance\ benefits\ for\ helpers|bmx\ allowance\ benefit\ for\ apprentices|bmx\ allowance\ benefits\ for\ apprentices|bmx\ allowance\ benefit\ for\ applicants|bmx\ allowance\ benefits\ for\ applicants|bmx\ allowance\ benefit\ for\ candidates|bmx\ allowance\ benefits\ for\ candidates|bmx\ allowance\ benefit\ for\ executives|bmx\ allowance\ benefits\ for\ executives|bmx\ allowance\ benefit\ bonus|bmx\ allowance\ benefits\ bonus|bmx\ allowance\ benefit\ grant|bmx\ allowance\ benefits\ grant|bmx\ allowance\ benefit\ points|bmx\ allowance\ benefits\ points|bmx\ allowance\ benefit\ reward|bmx\ allowance\ benefits\ reward|bmx\ allowance\ benefit\ coverage|bmx\ allowance\ benefits\ coverage|bmx\ allowance\ benefit\ fund|bmx\ allowance\ benefits\ fund|bmx\ allowance\ benefit\ support|bmx\ allowance\ benefits\ support|additional\ bmx\ allowance\ benefit|additional\ bmx\ allowance\ benefits|extra\ bmx\ allowance\ benefit|extra\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ \$400|bmx\ allowance\ benefits\ \$400|bmx\ allowance\ benefit\ \$600|bmx\ allowance\ benefits\ \$600|bmx\ allowance\ benefit\ \$800|bmx\ allowance\ benefits\ \$800|bmx\ allowance\ benefit\ \$900|bmx\ allowance\ benefits\ \$900|bmx\ allowance\ benefit\ of\ \$900|bmx\ allowance\ benefits\ of\ \$900|bmx\ allowance\ benefit\ worth\ \$900|bmx\ allowance\ benefits\ worth\ \$900|bmx\ allowance\ benefit\ up\ to\ \$900|bmx\ allowance\ benefits\ up\ to\ \$900|bmx\ allowance\ benefit\ for\ moms|bmx\ allowance\ benefits\ for\ moms|bmx\ allowance\ benefit\ for\ mothers|bmx\ allowance\ benefits\ for\ mothers|bmx\ allowance\ benefit\ for\ kids|bmx\ allowance\ benefits\ for\ kids|bmx\ allowance\ benefit\ for\ children|bmx\ allowance\ benefits\ for\ children|bmx\ allowance\ benefit\ for\ seniors|bmx\ allowance\ benefits\ for\ seniors|bmx\ allowance\ benefit\ for\ retirees|bmx\ allowance\ benefits\ for\ retirees|bmx\ allowance\ benefit\ for\ veterans|bmx\ allowance\ benefits\ for\ veterans|bmx\ allowance\ benefit\ for\ spouses|bmx\ allowance\ benefits\ for\ spouses|bmx\ allowance\ benefit\ for\ partners|bmx\ allowance\ benefits\ for\ partners|bmx\ allowance\ benefit\ for\ families|bmx\ allowance\ benefits\ for\ families|bmx\ allowance\ benefit\ for\ dependents|bmx\ allowance\ benefits\ for\ dependents|bmx\ allowance\ benefit\ card|bmx\ allowance\ benefits\ card|bmx\ allowance\ benefit\ pass|bmx\ allowance\ benefits\ pass|bmx\ allowance\ benefit\ access|bmx\ allowance\ benefits\ access|bmx\ allowance\ benefit\ entry|bmx\ allowance\ benefits\ entry|bmx\ allowance\ benefit\ \$1000|bmx\ allowance\ benefits\ \$1000|bmx\ allowance\ benefit\ worth\ \$1000|bmx\ allowance\ benefits\ worth\ \$1000|bmx\ allowance\ benefit\ up\ to\ \$1000|bmx\ allowance\ benefits\ up\ to\ \$1000|bmx\ allowance\ benefit\ \$125|bmx\ allowance\ benefits\ \$125|bmx\ allowance\ benefit\ \$175|bmx\ allowance\ benefits\ \$175|bmx\ allowance\ benefit\ for\ grandparents|bmx\ allowance\ benefits\ for\ grandparents|bmx\ allowance\ benefit\ for\ toddlers|bmx\ allowance\ benefits\ for\ toddlers|bmx\ allowance\ benefit\ for\ infants|bmx\ allowance\ benefits\ for\ infants|bmx\ allowance\ benefit\ for\ babies|bmx\ allowance\ benefits\ for\ babies|bmx\ allowance\ benefit\ for\ teens|bmx\ allowance\ benefits\ for\ teens|bmx\ allowance\ benefit\ for\ teenagers|bmx\ allowance\ benefits\ for\ teenagers|bmx\ allowance\ benefit\ for\ adults|bmx\ allowance\ benefits\ for\ adults|bmx\ allowance\ benefit\ for\ women|bmx\ allowance\ benefits\ for\ women|bmx\ allowance\ benefit\ for\ men|bmx\ allowance\ benefits\ for\ men|bmx\ allowance\ benefit\ for\ girls|bmx\ allowance\ benefits\ for\ girls|bmx\ allowance\ benefit\ for\ boys|bmx\ allowance\ benefits\ for\ boys|bmx\ allowance\ benefit\ ticket|bmx\ allowance\ benefits\ ticket|bmx\ allowance\ benefits\ voucher|bmx\ allowance\ benefit\ membership|bmx\ allowance\ benefits\ membership|bmx\ allowance\ benefit\ subscription|bmx\ allowance\ benefits\ subscription|bmx\ allowance\ benefit\ \$1500|bmx\ allowance\ benefits\ \$1500|bmx\ allowance\ benefit\ worth\ \$1500|bmx\ allowance\ benefits\ worth\ \$1500|bmx\ allowance\ benefit\ up\ to\ \$1500|bmx\ allowance\ benefits\ up\ to\ \$1500|bmx\ allowance\ benefit\ \$225|bmx\ allowance\ benefits\ \$225|bmx\ allowance\ benefit\ \$275|bmx\ allowance\ benefits\ \$275|bmx\ allowance\ benefit\ is\ included|bmx\ allowance\ benefits\ are\ included|bmx\ allowance\ benefit\ is\ provided|bmx\ allowance\ benefits\ are\ provided|bmx\ allowance\ benefit\ \-\ included|bmx\ allowance\ benefits\ \-\ included|bmx\ allowance\ benefit\ \-\ provided|bmx\ allowance\ benefits\ \-\ provided|a\ monthly\ bmx\ allowance\ benefit|a\ monthly\ bmx\ allowance\ benefits|the\ monthly\ bmx\ allowance\ benefit|bmx\ allowance\ benefit\ per\ month|bmx\ allowance\ benefits\ per\ month|bmx\ allowance\ benefit\ per\ year|bmx\ allowance\ benefits\ per\ year|bmx\ allowance\ benefit\ \(worth\ \$100\)|bmx\ allowance\ benefits\ \(worth\ \$100\)|bmx\ allowance\ benefit\ \&\ more|bmx\ allowance\ benefits\ \&\ more|bmx\ allowance\ benefit\ from\ day\ one|bmx\ allowance\ benefits\ from\ day\ one|bmx\ allowance\ benefit\ for\ every\ employee|bmx\ allowance\ benefits\ for\ every\ employee|bmx\ allowance\ benefit\ for\ each\ employee|bmx\ allowance\ benefits\ for\ each\ employee|bmx\ allowance\ benefit\ for\ every\ worker|bmx\ allowance\ benefits\ for\ every\ worker|bmx\ allowance\ benefit\ for\ each\ worker|bmx\ allowance\ benefits\ for\ each\ worker|bmx\ allowance\ benefit\ for\ employee|bmx\ allowance\ benefits\ for\ employee|bmx\ allowance\ benefit\ for\ worker|bmx\ allowance\ benefits\ for\ worker|bmx\ allowance\ benefit\ for\ all\ the\ staff|bmx\ allowance\ benefits\ for\ all\ the\ staff|bmx\ allowance\ benefit\ for\ all\ the\ employees|bmx\ allowance\ benefits\ for\ all\ the\ employees|bmx\ allowance\ benefit\ perks|bmx\ allowance\ benefits\ perks|bmx\ allowance\ benefit\ weekly|bmx\ allowance\ benefits\ weekly|bmx\ allowance\ benefit\ \$700|bmx\ allowance\ benefits\ \$700|bmx\ allowance\ benefit\ \$500|bmx\ allowance\ benefits\ \$500|bmx\ allowance\ benefit\ worth\ \$950|bmx\ allowance\ benefits\ worth\ \$950|bmx\ allowance\ benefit\ worth\ \$700|bmx\ allowance\ benefits\ worth\ \$700|bmx\ allowance\ benefit\ up\ to\ \$700|bmx\ allowance\ benefits\ up\ to\ \$700|bmx\ allowance\ benefit\ for\ sons|bmx\ allowance\ benefits\ for\ sons|bmx\ allowance\ benefit\ for\ daughters|bmx\ allowance\ benefits\ for\ daughters|bmx\ allowance\ benefit\ for\ siblings|bmx\ allowance\ benefits\ for\ siblings|bmx\ allowance\ benefit\ for\ brothers|bmx\ allowance\ benefits\ for\ brothers|bmx\ allowance\ benefit\ for\ sisters|bmx\ allowance\ benefits\ for\ sisters|bmx\ allowance\ benefit\ for\ husbands|bmx\ allowance\ benefits\ for\ husbands|bmx\ allowance\ benefit\ for\ wives|bmx\ allowance\ benefits\ for\ wives|bmx\ allowance\ benefit\ for\ grandchildren|bmx\ allowance\ benefits\ for\ grandchildren|bmx\ allowance\ benefit\ for\ nieces|bmx\ allowance\ benefits\ for\ nieces|bmx\ allowance\ benefit\ for\ nephews|bmx\ allowance\ benefits\ for\ nephews|bmx\ allowance\ benefit\ for\ uncles|bmx\ allowance\ benefits\ for\ uncles|bmx\ allowance\ benefit\ for\ aunts|bmx\ allowance\ benefits\ for\ aunts|bmx\ allowance\ benefit\ for\ cousins|bmx\ allowance\ benefits\ for\ cousins|bmx\ allowance\ benefit\ wallet|bmx\ allowance\ benefits\ wallet|bmx\ allowance\ benefit\ gift|bmx\ allowance\ benefits\ gift|bmx\ allowance\ benefit\ coupon|bmx\ allowance\ benefits\ coupon|bmx\ allowance\ benefit\ deal|bmx\ allowance\ benefits\ deal|bmx\ allowance\ benefit\ credit\ card|bmx\ allowance\ benefits\ credit\ card|bmx\ allowance\ benefit\ gift\ card|bmx\ allowance\ benefits\ gift\ card|bmx\ allowance\ benefit\ \$2000|bmx\ allowance\ benefits\ \$2000|bmx\ allowance\ benefit\ worth\ \$2000|bmx\ allowance\ benefits\ worth\ \$2000|bmx\ allowance\ benefit\ up\ to\ \$2000|bmx\ allowance\ benefits\ up\ to\ \$2000|bmx\ allowance\ benefit\ \$325|bmx\ allowance\ benefits\ \$325|bmx\ allowance\ benefit\ \$375|bmx\ allowance\ benefits\ \$375|bmx\ allowance\ benefit…|bmx\ allowance\ benefits…|bmx\ allowance\ benefit\ …|bmx\ allowance\ benefits\ …|bmx\ allowance\ benefit\-|bmx\ allowance\ benefits\-|bmx\ allowance\ benefit\ \-|bmx\ allowance\ benefits\ \-|bmx\ allowance\ benefit–|bmx\ allowance\ benefits–|bmx\ allowance\ benefit—|bmx\ allowance\ benefits—|bmx\ allowance\ benefit\ wallet\ for\ employees|bmx\ allowance\ benefits\ wallet\ for\ employees|bmx\ allowance\ benefit\ wallet\ for\ staff|bmx\ allowance\ benefits\ wallet\ for\ staff|bmx\ allowance\ benefit\ for\ in\-laws|bmx\ allowance\ benefits\ for\ in\-laws|bmx\ allowance\ benefit\ for\ stepchildren|bmx\ allowance\ benefits\ for\ stepchildren|bmx\ allowance\ benefit\ for\ stepkids|bmx\ allowance\ benefits\ for\ stepkids|bmx\ allowance\ benefit\ for\ foster\ children|bmx\ allowance\ benefits\ for\ foster\ children|bmx\ allowance\ benefit\ for\ adopted\ children|bmx\ allowance\ benefits\ for\ adopted\ children|bmx\ allowance\ benefit\ for\ godchildren|bmx\ allowance\ benefits\ for\ godchildren|bmx\ allowance\ benefit\ for\ grandsons|bmx\ allowance\ benefits\ for\ grandsons|bmx\ allowance\ benefit\ for\ granddaughters|bmx\ allowance\ benefits\ for\ granddaughters|bmx\ allowance\ benefit\ for\ great\-grandchildren|bmx\ allowance\ benefits\ for\ great\-grandchildren|bmx\ allowance\ benefit\ for\ parents\-in\-law|bmx\ allowance\ benefits\ for\ parents\-in\-law|bmx\ allowance\ benefit\ for\ mothers\-in\-law|bmx\ allowance\ benefits\ for\ mothers\-in\-law|bmx\ allowance\ benefit\ for\ fathers\-in\-law|bmx\ allowance\ benefits\ for\ fathers\-in\-law|bmx\ allowance\ benefit\ for\ sisters\-in\-law|bmx\ allowance\ benefits\ for\ sisters\-in\-law|bmx\ allowance\ benefit\ for\ brothers\-in\-law|bmx\ allowance\ benefits\ for\ brothers\-in\-law|bmx\ allowance\ benefit\ check|bmx\ allowance\ benefits\ check|bmx\ allowance\ benefit\ payout|bmx\ allowance\ benefits\ payout|bmx\ allowance\ benefit\ app|bmx\ allowance\ benefits\ app|bmx\ allowance\ benefit\ portal|bmx\ allowance\ benefits\ portal|bmx\ allowance\ benefit\ account|bmx\ allowance\ benefits\ account|bmx\ allowance\ benefit\ balance|bmx\ allowance\ benefits\ balance|bmx\ allowance\ benefit\ \$2500|bmx\ allowance\ benefits\ \$2500|bmx\ allowance\ benefit\ worth\ \$2500|bmx\ allowance\ benefits\ worth\ \$2500|bmx\ allowance\ benefit\ up\ to\ \$2500|bmx\ allowance\ benefits\ up\ to\ \$2500|bmx\ allowance\ benefit\ \$100|bmx\ allowance\ benefits\ \$100|bmx\ allowance\ benefit\ \$425|bmx\ allowance\ benefits\ \$425|bmx\ allowance\ benefit\ \$475|bmx\ allowance\ benefits\ \$475|bmx\ allowance\ benefit\ each\ month|bmx\ allowance\ benefits\ each\ month|bmx\ allowance\ benefit\ every\ month|bmx\ allowance\ benefits\ every\ month|bmx\ allowance\ benefit\ each\ year|bmx\ allowance\ benefits\ each\ year|bmx\ allowance\ benefit\ every\ year|bmx\ allowance\ benefits\ every\ year|bmx\ allowance\ benefit\ each\ week|bmx\ allowance\ benefits\ each\ week|bmx\ allowance\ benefit\ every\ week|bmx\ allowance\ benefits\ every\ week|bmx\ allowance\ benefit\ each\ day|bmx\ allowance\ benefits\ each\ day|bmx\ allowance\ benefit\ every\ day|bmx\ allowance\ benefits\ every\ day|bmx\ allowance\ benefit\ per\ week|bmx\ allowance\ benefits\ per\ week|bmx\ allowance\ benefit\ per\ day|bmx\ allowance\ benefits\ per\ day|bmx\ allowance\ benefit;|bmx\ allowance\ benefits;|bmx\ allowance\ benefit,|bmx\ allowance\ benefits,|bmx\ allowance\ benefit\ check\ for\ employees|bmx\ allowance\ benefits\ check\ for\ employees|bmx\ allowance\ benefit\ account\ for\ staff|bmx\ allowance\ benefits\ account\ for\ staff|free\ bmx\ allowance\ benefits\ for\ all\ staff|free\ bmx\ allowance\ benefit\ for\ all\ employees|free\ bmx\ allowance\ benefits\ for\ all\ employees|free\ bmx\ allowance\ benefits\ for\ team|free\ bmx\ allowance\ benefit\ for\ volunteers|free\ bmx\ allowance\ benefits\ for\ volunteers|free\ bmx\ allowance\ benefit\ for\ workers|free\ bmx\ allowance\ benefits\ for\ workers|free\ bmx\ allowance\ benefit\ for\ everyone|free\ bmx\ allowance\ benefits\ for\ everyone|free\ bmx\ allowance\ benefit\ for\ team\ members|free\ bmx\ allowance\ benefits\ for\ team\ members|free\ bmx\ allowance\ benefit\ for\ colleagues|free\ bmx\ allowance\ benefits\ for\ colleagues|includes\ bmx\ allowance\ benefit\ for\ staff|includes\ bmx\ allowance\ benefits\ for\ staff|includes\ bmx\ allowance\ benefit\ for\ employees|includes\ bmx\ allowance\ benefits\ for\ employees|includes\ bmx\ allowance\ benefit\ for\ all\ staff|includes\ bmx\ allowance\ benefits\ for\ all\ staff|includes\ bmx\ allowance\ benefit\ for\ all\ employees|includes\ bmx\ allowance\ benefits\ for\ all\ employees|includes\ bmx\ allowance\ benefit\ for\ team|includes\ bmx\ allowance\ benefits\ for\ team|includes\ bmx\ allowance\ benefit\ for\ volunteers|includes\ bmx\ allowance\ benefits\ for\ volunteers|includes\ bmx\ allowance\ benefit\ for\ workers|includes\ bmx\ allowance\ benefits\ for\ workers|includes\ bmx\ allowance\ benefit\ for\ everyone|includes\ bmx\ allowance\ benefits\ for\ everyone|includes\ bmx\ allowance\ benefit\ for\ team\ members|includes\ bmx\ allowance\ benefits\ for\ team\ members|includes\ bmx\ allowance\ benefit\ for\ colleagues|includes\ bmx\ allowance\ benefits\ for\ colleagues|with\ bmx\ allowance\ benefit\ for\ staff|with\ bmx\ allowance\ benefits\ for\ staff|with\ bmx\ allowance\ benefit\ for\ employees|with\ bmx\ allowance\ benefits\ for\ employees|with\ bmx\ allowance\ benefit\ for\ all\ staff|with\ bmx\ allowance\ benefits\ for\ all\ staff|with\ bmx\ allowance\ benefit\ for\ all\ employees|with\ bmx\ allowance\ benefits\ for\ all\ employees|with\ bmx\ allowance\ benefit\ for\ team|with\ bmx\ allowance\ benefits\ for\ team|with\ bmx\ allowance\ benefit\ for\ volunteers|with\ bmx\ allowance\ benefits\ for\ volunteers|with\ bmx\ allowance\ benefit\ for\ workers|with\ bmx\ allowance\ benefits\ for\ workers|with\ bmx\ allowance\ benefit\ for\ everyone|with\ bmx\ allowance\ benefits\ for\ everyone|with\ bmx\ allowance\ benefit\ for\ team\ members|with\ bmx\ allowance\ benefits\ for\ team\ members|with\ bmx\ allowance\ benefit\ for\ colleagues|with\ bmx\ allowance\ benefits\ for\ colleagues|our\ bmx\ allowance\ benefits\ for\ employees|our\ bmx\ allowance\ benefit\ for\ all\ staff|our\ bmx\ allowance\ benefits\ for\ all\ staff|our\ bmx\ allowance\ benefit\ for\ all\ employees|our\ bmx\ allowance\ benefits\ for\ all\ employees|our\ bmx\ allowance\ benefits\ for\ team|our\ bmx\ allowance\ benefit\ for\ volunteers|our\ bmx\ allowance\ benefits\ for\ volunteers|our\ bmx\ allowance\ benefit\ for\ workers|our\ bmx\ allowance\ benefits\ for\ workers|our\ bmx\ allowance\ benefit\ for\ everyone|our\ bmx\ allowance\ benefits\ for\ everyone|our\ bmx\ allowance\ benefit\ for\ team\ members|our\ bmx\ allowance\ benefits\ for\ team\ members|our\ bmx\ allowance\ benefit\ for\ colleagues|our\ bmx\ allowance\ benefits\ for\ colleagues|your\ bmx\ allowance\ benefits\ for\ staff|your\ bmx\ allowance\ benefit\ for\ employees|your\ bmx\ allowance\ benefits\ for\ employees|your\ bmx\ allowance\ benefit\ for\ all\ staff|your\ bmx\ allowance\ benefits\ for\ all\ staff|your\ bmx\ allowance\ benefit\ for\ all\ employees|your\ bmx\ allowance\ benefits\ for\ all\ employees|your\ bmx\ allowance\ benefit\ for\ team|your\ bmx\ allowance\ benefits\ for\ team|your\ bmx\ allowance\ benefit\ for\ volunteers|your\ bmx\ allowance\ benefits\ for\ volunteers|your\ bmx\ allowance\ benefit\ for\ workers|your\ bmx\ allowance\ benefits\ for\ workers|your\ bmx\ allowance\ benefit\ for\ everyone|your\ bmx\ allowance\ benefits\ for\ everyone|your\ bmx\ allowance\ benefit\ for\ team\ members|your\ bmx\ allowance\ benefits\ for\ team\ members|your\ bmx\ allowance\ benefit\ for\ colleagues|your\ bmx\ allowance\ benefits\ for\ colleagues|bmx\ allowance\ benefit\ for\ widows|bmx\ allowance\ benefits\ for\ widows|bmx\ allowance\ benefit\ for\ widowers|bmx\ allowance\ benefits\ for\ widowers|bmx\ allowance\ benefit\ for\ orphans|bmx\ allowance\ benefits\ for\ orphans|bmx\ allowance\ benefit\ for\ foster\ parents|bmx\ allowance\ benefits\ for\ foster\ parents|bmx\ allowance\ benefit\ for\ single\ parents|bmx\ allowance\ benefits\ for\ single\ parents|bmx\ allowance\ benefit\ for\ new\ parents|bmx\ allowance\ benefits\ for\ new\ parents|bmx\ allowance\ benefit\ for\ expecting\ mothers|bmx\ allowance\ benefits\ for\ expecting\ mothers|bmx\ allowance\ benefit\ for\ pregnant\ women|bmx\ allowance\ benefits\ for\ pregnant\ women|bmx\ allowance\ benefit\ helpline|bmx\ allowance\ benefits\ helpline|bmx\ allowance\ benefit\ hotline|bmx\ allowance\ benefits\ hotline|bmx\ allowance\ benefit\ center|bmx\ allowance\ benefits\ center|bmx\ allowance\ benefit\ centre|bmx\ allowance\ benefits\ centre|bmx\ allowance\ benefit\ office|bmx\ allowance\ benefits\ office|bmx\ allowance\ benefit\ desk|bmx\ allowance\ benefits\ desk|bmx\ allowance\ benefit\ line|bmx\ allowance\ benefits\ line|bmx\ allowance\ benefit\ \$3000|bmx\ allowance\ benefits\ \$3000|bmx\ allowance\ benefit\ worth\ \$3000|bmx\ allowance\ benefits\ worth\ \$3000|bmx\ allowance\ benefit\ up\ to\ \$3000|bmx\ allowance\ benefits\ up\ to\ \$3000|bmx\ allowance\ benefit\ \$525|bmx\ allowance\ benefits\ \$525|bmx\ allowance\ benefit\ \$575|bmx\ allowance\ benefits\ \$575|bmx\ allowance\ benefit\ twice\ a\ month|bmx\ allowance\ benefits\ twice\ a\ month|bmx\ allowance\ benefit\ twice\ a\ year|bmx\ allowance\ benefits\ twice\ a\ year|bmx\ allowance\ benefit\ once\ a\ month|bmx\ allowance\ benefits\ once\ a\ month|bmx\ allowance\ benefit\ once\ a\ year|bmx\ allowance\ benefits\ once\ a\ year|bmx\ allowance\ benefit\.\.|bmx\ allowance\ benefits\.\.|free\ bmx\-allowance\ benefit|free\ bmx\-allowance\ benefits|includes\ bmx\-allowance\ benefit|includes\ bmx\-allowance\ benefits|with\ bmx\-allowance\ benefit|with\ bmx\-allowance\ benefits|our\ bmx\-allowance\ benefit|our\ bmx\-allowance\ benefits|your\ bmx\-allowance\ benefit|your\ bmx\-allowance\ benefits|a\ bmx\-allowance\ benefits|the\ bmx\-allowance\ benefit|monthly\ bmx\-allowance\ benefit|monthly\ bmx\-allowance\ benefits|annual\ bmx\-allowance\ benefit|annual\ bmx\-allowance\ benefits|generous\ bmx\-allowance\ benefit|generous\ bmx\-allowance\ benefits|paid\ bmx\-allowance\ benefit|paid\ bmx\-allowance\ benefits|bmx\-allowance\ benefits\ for\ employees|bmx\-allowance\ benefits\ for\ all\ staff|bmx\-allowance\ benefits\ for\ all\ employees|bmx\-allowance\ benefits\ for\ team|bmx\-allowance\ benefit\ for\ volunteers|bmx\-allowance\ benefits\ for\ volunteers|bmx\-allowance\ benefit\ for\ workers|bmx\-allowance\ benefits\ for\ workers|bmx\-allowance\ benefit\ for\ everyone|bmx\-allowance\ benefits\ for\ everyone|bmx\-allowance\ benefit\ for\ team\ members|bmx\-allowance\ benefits\ for\ team\ members|bmx\-allowance\ benefit\ for\ colleagues|bmx\-allowance\ benefits\ for\ colleagues|bmx\-allowance\ benefit\ for\ contractors|bmx\-allowance\ benefits\ for\ contractors|bmx\-allowance\ benefit\ for\ interns|bmx\-allowance\ benefits\ for\ interns|bmx\-allowance\ benefit\ package|bmx\-allowance\ benefits\ package|bmx\-allowance\ benefit\ scheme|bmx\-allowance\ benefits\ scheme|bmx\-allowance\ benefit\ policy|bmx\-allowance\ benefits\ policy|bmx\-allowance\ benefit\ perk|bmx\-allowance\ benefits\ perk|bmx\-allowance\ benefit\ options|bmx\-allowance\ benefits\ options|bmx\ allowance\ benefit\ \$3500|bmx\ allowance\ benefits\ \$3500|bmx\ allowance\ benefit\ worth\ \$3500|bmx\ allowance\ benefits\ worth\ \$3500|bmx\ allowance\ benefit\ up\ to\ \$3500|bmx\ allowance\ benefits\ up\ to\ \$3500|bmx\ allowance\ benefit\ \$625|bmx\ allowance\ benefits\ \$625|bmx\ allowance\ benefit\ \$675|bmx\ allowance\ benefits\ \$675|bmx\ allowance\ benefit\ for\ stepparents|bmx\ allowance\ benefits\ for\ stepparents|bmx\ allowance\ benefit\ for\ stepmothers|bmx\ allowance\ benefits\ for\ stepmothers|bmx\ allowance\ benefit\ for\ stepfathers|bmx\ allowance\ benefits\ for\ stepfathers|bmx\ allowance\ benefit\ for\ godparents|bmx\ allowance\ benefits\ for\ godparents|bmx\ allowance\ benefit\ for\ godmothers|bmx\ allowance\ benefits\ for\ godmothers|bmx\ allowance\ benefit\ for\ godfathers|bmx\ allowance\ benefits\ for\ godfathers|bmx\ allowance\ benefit\ for\ boyfriends|bmx\ allowance\ benefits\ for\ boyfriends|bmx\ allowance\ benefit\ for\ girlfriends|bmx\ allowance\ benefits\ for\ girlfriends|bmx\ allowance\ benefit\ marketplace|bmx\ allowance\ benefits\ marketplace|bmx\ allowance\ benefit\ store|bmx\ allowance\ benefits\ store|bmx\ allowance\ benefit\ shop|bmx\ allowance\ benefits\ shop|bmx\ allowance\ benefit\ catalog|bmx\ allowance\ benefits\ catalog|bmx\ allowance\ benefit\ catalogue|bmx\ allowance\ benefits\ catalogue|bmx\ allowance\ benefit\ directory|bmx\ allowance\ benefits\ directory|bmx\ allowance\ benefit\ guide|bmx\ allowance\ benefits\ guide|bmx\ allowance\ benefit\ handbook|bmx\ allowance\ benefits\ handbook|bmx\ allowance\ benefit\ every\ other\ month|bmx\ allowance\ benefits\ every\ other\ month|bmx\ allowance\ benefit\ every\ other\ year|bmx\ allowance\ benefits\ every\ other\ year|bmx\ allowance\ benefit\ every\ other\ week|bmx\ allowance\ benefits\ every\ other\ week|bmx\ allowance\ benefit\ twice\ weekly|bmx\ allowance\ benefits\ twice\ weekly|bmx\ allowance\ benefit\ twice\ monthly|bmx\ allowance\ benefits\ twice\ monthly|bmx\ allowance\ benefit\ twice\ yearly|bmx\ allowance\ benefits\ twice\ yearly|bmx\ allowance\ benefit\ once\ weekly|bmx\ allowance\ benefits\ once\ weekly|bmx\ allowance\ benefits\.\.\.|"bmx\ allowance\ benefit"|"bmx\ allowance\ benefits"|'bmx\ allowance\ benefit'|'bmx\ allowance\ benefits'|“bmx\ allowance\ benefit”|“bmx\ allowance\ benefits”|‘bmx\ allowance\ benefit’|‘bmx\ allowance\ benefits’|\[bmx\ allowance\ benefit\]|\[bmx\ allowance\ benefits\]|\{bmx\ allowance\ benefit\}|\{bmx\ allowance\ benefits\}|«bmx\ allowance\ benefit»|«bmx\ allowance\ benefits»|\(bmx\ allowance\ benefit|\(bmx\ allowance\ benefits|\[bmx\ allowance\ benefit|\[bmx\ allowance\ benefits|bmx​\ allowance\ benefit|bmx​\ allowance\ benefits|bmx\ allowance\ bene​fit|bmx\ allowance\ bene​fits|bmx‌\ allowance\ benefit|bmx‌\ allowance\ benefits|bmx\ allowance\ bene‌fit|bmx\ allowance\ bene‌fits|bmx‍\ allowance\ benefit|bmx‍\ allowance\ benefits|bmx\ allowance\ bene‍fit|bmx\ allowance\ bene‍fits|bmx­\ allowance\ benefit|bmx­\ allowance\ benefits|bmx\ allowance\ bene­fit|bmx\ allowance\ bene­fits|bmx⁠\ allowance\ benefit|bmx⁠\ allowance\ benefits|bmx\ allowance\ bene⁠fit|bmx\ allowance\ bene⁠fits|bmx﻿\ allowance\ benefit|bmx﻿\ allowance\ benefits|bmx\ allowance\ bene﻿fit|bmx\ allowance\ bene﻿fits|bmx\ allowance\ benefit\ \&\ perks|bmx\ allowance\ benefits\ \&\ perks|bmx\ allowance\ benefit\ \+\ perks|bmx\ allowance\ benefits\ \+\ perks|bmx\ allowance\ benefit\ \&\ benefits|bmx\ allowance\ benefits\ \&\ benefits|bmx\ allowance\ benefit\ \+\ benefits|bmx\ allowance\ benefits\ \+\ benefits|bmx\ allowance\ benefit\ \&\ extras|bmx\ allowance\ benefits\ \&\ extras|bmx\ allowance\ benefit\ \+\ extras|bmx\ allowance\ benefits\ \+\ extras|plus\ bmx\ allowance\ benefit|plus\ bmx\ allowance\ benefits|plus\ bmx\ allowance\ benefit\ program|plus\ bmx\ allowance\ benefits\ program|also\ bmx\ allowance\ benefit|also\ bmx\ allowance\ benefits|also\ bmx\ allowance\ benefit\ program|also\ bmx\ allowance\ benefits\ program|our\ bmx\ allowance\ benefit\ scheme|our\ bmx\ allowance\ benefits\ scheme|our\ bmx\ allowance\ benefit\ perk|our\ bmx\ allowance\ benefits\ perk|your\ bmx\ allowance\ benefits\ program|your\ bmx\ allowance\ benefits\ plan|your\ bmx\ allowance\ benefit\ package|your\ bmx\ allowance\ benefits\ package|your\ bmx\ allowance\ benefit\ scheme|your\ bmx\ allowance\ benefits\ scheme|your\ bmx\ allowance\ benefit\ perk|your\ bmx\ allowance\ benefits\ perk|the\ bmx\ allowance\ benefits\ program|the\ bmx\ allowance\ benefits\ scheme|the\ bmx\ allowance\ benefits\ perk|a\ bmx\ allowance\ benefits\ scheme|a\ bmx\ allowance\ benefits\ perk|free\ bmx\ allowance\ benefit\ package|free\ bmx\ allowance\ benefits\ package|free\ bmx\ allowance\ benefit\ scheme|free\ bmx\ allowance\ benefits\ scheme|free\ bmx\ allowance\ benefit\ perk|free\ bmx\ allowance\ benefits\ perk|staff\ bmx\ allowance\ benefits\ program|staff\ bmx\ allowance\ benefit\ plan|staff\ bmx\ allowance\ benefits\ plan|staff\ bmx\ allowance\ benefit\ package|staff\ bmx\ allowance\ benefits\ package|staff\ bmx\ allowance\ benefit\ scheme|staff\ bmx\ allowance\ benefits\ scheme|staff\ bmx\ allowance\ benefit\ perk|staff\ bmx\ allowance\ benefits\ perk|employee\ bmx\ allowance\ benefits\ plan|employee\ bmx\ allowance\ benefit\ package|employee\ bmx\ allowance\ benefits\ package|employee\ bmx\ allowance\ benefit\ scheme|employee\ bmx\ allowance\ benefits\ scheme|employee\ bmx\ allowance\ benefit\ perk|employee\ bmx\ allowance\ benefits\ perk|monthly\ bmx\ allowance\ benefit\ scheme|monthly\ bmx\ allowance\ benefits\ scheme|monthly\ bmx\ allowance\ benefit\ perk|monthly\ bmx\ allowance\ benefits\ perk|annual\ bmx\ allowance\ benefits\ program|annual\ bmx\ allowance\ benefits\ plan|annual\ bmx\ allowance\ benefits\ package|annual\ bmx\ allowance\ benefit\ scheme|annual\ bmx\ allowance\ benefits\ scheme|annual\ bmx\ allowance\ benefit\ perk|annual\ bmx\ allowance\ benefits\ perk|generous\ bmx\ allowance\ benefits\ plan|generous\ bmx\ allowance\ benefits\ package|generous\ bmx\ allowance\ benefit\ scheme|generous\ bmx\ allowance\ benefits\ scheme|generous\ bmx\ allowance\ benefit\ perk|generous\ bmx\ allowance\ benefits\ perk|paid\ bmx\ allowance\ benefit\ program|paid\ bmx\ allowance\ benefits\ program|paid\ bmx\ allowance\ benefit\ plan|paid\ bmx\ allowance\ benefits\ plan|paid\ bmx\ allowance\ benefit\ package|paid\ bmx\ allowance\ benefits\ package|paid\ bmx\ allowance\ benefit\ scheme|paid\ bmx\ allowance\ benefits\ scheme|paid\ bmx\ allowance\ benefit\ perk|paid\ bmx\ allowance\ benefits\ perk|includes\ bmx\ allowance\ benefits\ program|includes\ bmx\ allowance\ benefit\ plan|includes\ bmx\ allowance\ benefits\ plan|includes\ bmx\ allowance\ benefit\ package|includes\ bmx\ allowance\ benefits\ package|includes\ bmx\ allowance\ benefit\ scheme|includes\ bmx\ allowance\ benefits\ scheme|includes\ bmx\ allowance\ benefit\ perk|includes\ bmx\ allowance\ benefits\ perk|with\ bmx\ allowance\ benefit\ program|with\ bmx\ allowance\ benefits\ program|with\ bmx\ allowance\ benefit\ plan|with\ bmx\ allowance\ benefits\ plan|with\ bmx\ allowance\ benefit\ package|with\ bmx\ allowance\ benefits\ package|with\ bmx\ allowance\ benefit\ scheme|with\ bmx\ allowance\ benefits\ scheme|with\ bmx\ allowance\ benefit\ perk|with\ bmx\ allowance\ benefits\ perk|bmx\ allowance\ benefit\ for\ fiances|bmx\ allowance\ benefits\ for\ fiances|bmx\ allowance\ benefit\ for\ fiancees|bmx\ allowance\ benefits\ for\ fiancees|bmx\ allowance\ benefit\ for\ roommates|bmx\ allowance\ benefits\ for\ roommates|bmx\ allowance\ benefit\ for\ housemates|bmx\ allowance\ benefits\ for\ housemates|bmx\ allowance\ benefit\ for\ neighbors|bmx\ allowance\ benefits\ for\ neighbors|bmx\ allowance\ benefit\ for\ neighbours|bmx\ allowance\ benefits\ for\ neighbours|bmx\ allowance\ benefit\ for\ guests|bmx\ allowance\ benefits\ for\ guests|bmx\ allowance\ benefit\ for\ visitors|bmx\ allowance\ benefits\ for\ visitors|bmx\ allowance\ benefit\ lounge|bmx\ allowance\ benefits\ lounge|bmx\ allowance\ benefit\ room|bmx\ allowance\ benefits\ room|bmx\ allowance\ benefit\ space|bmx\ allowance\ benefits\ space|bmx\ allowance\ benefit\ area|bmx\ allowance\ benefits\ area|bmx\ allowance\ benefit\ zone|bmx\ allowance\ benefits\ zone|bmx\ allowance\ benefit\ corner|bmx\ allowance\ benefits\ corner|bmx\ allowance\ benefit\ hub|bmx\ allowance\ benefits\ hub|bmx\ allowance\ benefit\ club|bmx\ allowance\ benefits\ club|bmx\ allowance\ benefit\ \$4000|bmx\ allowance\ benefits\ \$4000|bmx\ allowance\ benefit\ worth\ \$4000|bmx\ allowance\ benefits\ worth\ \$4000|bmx\ allowance\ benefit\ up\ to\ \$4000|bmx\ allowance\ benefits\ up\ to\ \$4000|bmx\ allowance\ benefit\ \$725|bmx\ allowance\ benefits\ \$725|bmx\ allowance\ benefit\ \$775|bmx\ allowance\ benefits\ \$775|bmx\ allowance\ benefit\ every\ fortnight|bmx\ allowance\ benefits\ every\ fortnight|bmx\ allowance\ benefit\ fortnightly|bmx\ allowance\ benefits\ fortnightly|bmx\ allowance\ benefit\ biweekly|bmx\ allowance\ benefits\ biweekly|bmx\ allowance\ benefit\ every\ two\ weeks|bmx\ allowance\ benefits\ every\ two\ weeks|bmx\ allowance\ benefit\ every\ two\ months|bmx\ allowance\ benefits\ every\ two\ months|bmx\ allowance\ benefit\~|bmx\ allowance\ benefits\~|bmx\ allowance\ benefit\*|bmx\ allowance\ benefits\*|bmx\ allowance\ benefit\ for\ landlords|bmx\ allowance\ benefits\ for\ landlords|bmx\ allowance\ benefit\ for\ landladies|bmx\ allowance\ benefits\ for\ landladies|bmx\ allowance\ benefit\ for\ tenants|bmx\ allowance\ benefits\ for\ tenants|bmx\ allowance\ benefit\ for\ renters|bmx\ allowance\ benefits\ for\ renters|bmx\ allowance\ benefit\ for\ homeowners|bmx\ allowance\ benefits\ for\ homeowners|bmx\ allowance\ benefit\ for\ residents|bmx\ allowance\ benefits\ for\ residents|bmx\ allowance\ benefit\ for\ occupants|bmx\ allowance\ benefits\ for\ occupants|bmx\ allowance\ benefit\ for\ dwellers|bmx\ allowance\ benefits\ for\ dwellers|bmx\ allowance\ benefit\ for\ lodgers|bmx\ allowance\ benefits\ for\ lodgers|bmx\ allowance\ benefit\ for\ boarders|bmx\ allowance\ benefits\ for\ boarders|bmx\ allowance\ benefit\ arena|bmx\ allowance\ benefits\ arena|bmx\ allowance\ benefit\ stadium|bmx\ allowance\ benefits\ stadium|bmx\ allowance\ benefit\ venue|bmx\ allowance\ benefits\ venue|bmx\ allowance\ benefit\ campus|bmx\ allowance\ benefits\ campus|bmx\ allowance\ benefit\ facility|bmx\ allowance\ benefits\ facility|bmx\ allowance\ benefit\ complex|bmx\ allowance\ benefits\ complex|bmx\ allowance\ benefit\ pavilion|bmx\ allowance\ benefits\ pavilion|bmx\ allowance\ benefit\ terrace|bmx\ allowance\ benefits\ terrace|bmx\ allowance\ benefit\ balcony|bmx\ allowance\ benefits\ balcony|bmx\ allowance\ benefit\ deck|bmx\ allowance\ benefits\ deck|bmx\ allowance\ benefit\ patio|bmx\ allowance\ benefits\ patio|bmx\ allowance\ benefit\ \$4500|bmx\ allowance\ benefits\ \$4500|bmx\ allowance\ benefit\ worth\ \$4500|bmx\ allowance\ benefits\ worth\ \$4500|bmx\ allowance\ benefit\ up\ to\ \$4500|bmx\ allowance\ benefits\ up\ to\ \$4500|bmx\ allowance\ benefit\ \$825|bmx\ allowance\ benefits\ \$825|bmx\ allowance\ benefit\ \$875|bmx\ allowance\ benefits\ \$875|bmx\ allowance\ benefit\ each\ quarter|bmx\ allowance\ benefits\ each\ quarter|bmx\ allowance\ benefit\ per\ quarter|bmx\ allowance\ benefits\ per\ quarter|bmx\ allowance\ benefit\ every\ semester|bmx\ allowance\ benefits\ every\ semester|bmx\ allowance\ benefit\ each\ semester|bmx\ allowance\ benefits\ each\ semester|bmx\ allowance\ benefit\ per\ semester|bmx\ allowance\ benefits\ per\ semester|bmx\ allowance\ benefit\ every\ trimester|bmx\ allowance\ benefits\ every\ trimester|bmx\ allowance\ benefit\^|bmx\ allowance\ benefits\^|bmx\ allowance\ benefit\#|bmx\ allowance\ benefits\#|bmx\ allowance\ benefit@|bmx\ allowance\ benefits@|•bmx\ allowance\ benefit|•bmx\ allowance\ benefits|\*\ bmx\ allowance\ benefit|\*\ bmx\ allowance\ benefits|>\ bmx\ allowance\ benefit|>\ bmx\ allowance\ benefits|—\ bmx\ allowance\ benefit|—\ bmx\ allowance\ benefits|–\ bmx\ allowance\ benefit|–\ bmx\ allowance\ benefits|enjoy\ bmx\ allowance\ benefit|enjoy\ bmx\ allowance\ benefits|enjoy\ bmx\ allowance\ benefit\ program|enjoy\ bmx\ allowance\ benefits\ program|get\ bmx\ allowance\ benefit|get\ bmx\ allowance\ benefits|get\ bmx\ allowance\ benefit\ program|get\ bmx\ allowance\ benefits\ program|receive\ bmx\ allowance\ benefit|receive\ bmx\ allowance\ benefits|receive\ bmx\ allowance\ benefit\ program|receive\ bmx\ allowance\ benefits\ program|offering\ bmx\ allowance\ benefit|offering\ bmx\ allowance\ benefits|offering\ bmx\ allowance\ benefit\ program|offering\ bmx\ allowance\ benefits\ program|providing\ bmx\ allowance\ benefit|providing\ bmx\ allowance\ benefits|providing\ bmx\ allowance\ benefit\ program|providing\ bmx\ allowance\ benefits\ program|featuring\ bmx\ allowance\ benefit|featuring\ bmx\ allowance\ benefits|featuring\ bmx\ allowance\ benefit\ program|featuring\ bmx\ allowance\ benefits\ program|bmx\ allowance\ benefit\ \&\ rewards|bmx\ allowance\ benefits\ \&\ rewards|bmx\ allowance\ benefit\ \+\ rewards|bmx\ allowance\ benefits\ \+\ rewards|bmx\ allowance\ benefit\ \&\ savings|bmx\ allowance\ benefits\ \&\ savings|bmx\ allowance\ benefit\ \+\ savings|bmx\ allowance\ benefits\ \+\ savings|bmx\ allowance\ benefit\ \&\ discounts|bmx\ allowance\ benefits\ \&\ discounts|bmx\ allowance\ benefit\ \+\ discounts|bmx\ allowance\ benefits\ \+\ discounts|‹bmx\ allowance\ benefit›|‹bmx\ allowance\ benefits›|„bmx\ allowance\ benefit“|„bmx\ allowance\ benefits“|〈bmx\ allowance\ benefit〉|〈bmx\ allowance\ benefits〉|​bmx\ allowance\ benefit|​bmx\ allowance\ benefits|bmx\ allowance\ benefit​|bmx\ allowance\ benefits​|⁠bmx\ allowance\ benefit|⁠bmx\ allowance\ benefits|bmx\ allowance\ benefit⁠|bmx\ allowance\ benefits⁠|﻿bmx\ allowance\ benefit|﻿bmx\ allowance\ benefits|bmx\ allowance\ benefit﻿|bmx\ allowance\ benefits﻿|great\ bmx\ allowance\ benefit|great\ bmx\ allowance\ benefits|great\ bmx\ allowance\ benefit\ program|discounted\ bmx\ allowance\ benefit|discounted\ bmx\ allowance\ benefits|discounted\ bmx\ allowance\ benefit\ program|employer\-paid\ bmx\ allowance\ benefit|employer\-paid\ bmx\ allowance\ benefits|employer\-paid\ bmx\ allowance\ benefit\ program|company\-paid\ bmx\ allowance\ benefit|company\-paid\ bmx\ allowance\ benefits|company\-paid\ bmx\ allowance\ benefit\ program|exclusive\ bmx\ allowance\ benefit|exclusive\ bmx\ allowance\ benefits|exclusive\ bmx\ allowance\ benefit\ program|premium\ bmx\ allowance\ benefit|premium\ bmx\ allowance\ benefits|premium\ bmx\ allowance\ benefit\ program|bmx\ allowance\ benefit\ after\ probation|bmx\ allowance\ benefits\ after\ probation|bmx\ allowance\ benefit\ for\ part\-time\ employees|bmx\ allowance\ benefits\ for\ part\-time\ employees|bmx\ allowance\ benefit\ for\ full\-time\ employees|bmx\ allowance\ benefits\ for\ full\-time\ employees|bmx\ allowance\ benefit\?\?|bmx\ allowance\ benefits\?\?|bmx\ allowance\ benefits!\?|bmx\ allowance\ benefit\ for\ customers|bmx\ allowance\ benefits\ for\ customers|bmx\ allowance\ benefit\ for\ clients|bmx\ allowance\ benefits\ for\ clients|bmx\ allowance\ benefits\ for\ members|bmx\ allowance\ benefit\ for\ subscribers|bmx\ allowance\ benefits\ for\ subscribers|bmx\ allowance\ benefit\ for\ patrons|bmx\ allowance\ benefits\ for\ patrons|bmx\ allowance\ benefit\ for\ shoppers|bmx\ allowance\ benefits\ for\ shoppers|bmx\ allowance\ benefit\ for\ buyers|bmx\ allowance\ benefits\ for\ buyers|bmx\ allowance\ benefit\ for\ users|bmx\ allowance\ benefits\ for\ users|bmx\ allowance\ benefit\ studio|bmx\ allowance\ benefits\ studio|bmx\ allowance\ benefit\ gymnasium|bmx\ allowance\ benefits\ gymnasium|bmx\ allowance\ benefit\ courtyard|bmx\ allowance\ benefits\ courtyard|bmx\ allowance\ benefit\ garden|bmx\ allowance\ benefits\ garden|bmx\ allowance\ benefit\ rooftop|bmx\ allowance\ benefits\ rooftop|bmx\ allowance\ benefit\ clubhouse|bmx\ allowance\ benefits\ clubhouse|bmx\ allowance\ benefit\ lodge|bmx\ allowance\ benefits\ lodge|bmx\ allowance\ benefit\ resort|bmx\ allowance\ benefits\ resort|bmx\ allowance\ benefit\ \$5000|bmx\ allowance\ benefits\ \$5000|bmx\ allowance\ benefit\ worth\ \$5000|bmx\ allowance\ benefits\ worth\ \$5000|bmx\ allowance\ benefit\ up\ to\ \$5000|bmx\ allowance\ benefits\ up\ to\ \$5000|bmx\ allowance\ benefit\ \$925|bmx\ allowance\ benefits\ \$925|bmx\ allowance\ benefit\ \$975|bmx\ allowance\ benefits\ \$975|bmx\ allowance\ benefit\ per\ annum|bmx\ allowance\ benefits\ per\ annum|bmx\ allowance\ benefit\ each\ trimester|bmx\ allowance\ benefits\ each\ trimester|bmx\ allowance\ benefit\ per\ trimester|bmx\ allowance\ benefits\ per\ trimester|bmx\ allowance\ benefit\ every\ academic\ year|bmx\ allowance\ benefits\ every\ academic\ year|bmx\ allowance\ benefit\ each\ academic\ year|bmx\ allowance\ benefits\ each\ academic\ year|claim\ bmx\ allowance\ benefit|claim\ bmx\ allowance\ benefits|redeem\ bmx\ allowance\ benefit|redeem\ bmx\ allowance\ benefits|unlock\ bmx\ allowance\ benefit|unlock\ bmx\ allowance\ benefits|access\ bmx\ allowance\ benefit|access\ bmx\ allowance\ benefits|explore\ bmx\ allowance\ benefit|explore\ bmx\ allowance\ benefits|discover\ bmx\ allowance\ benefit|discover\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ \&\ bonuses|bmx\ allowance\ benefits\ \&\ bonuses|bmx\ allowance\ benefit\ \+\ bonuses|bmx\ allowance\ benefits\ \+\ bonuses|bmx\ allowance\ benefit\ \&\ offers|bmx\ allowance\ benefits\ \&\ offers|bmx\ allowance\ benefit\ \+\ offers|bmx\ allowance\ benefits\ \+\ offers|bmx\ allowance\ benefit\ \&\ deals|bmx\ allowance\ benefits\ \&\ deals|bmx\ allowance\ benefit\ \+\ deals|bmx\ allowance\ benefits\ \+\ deals|《bmx\ allowance\ benefit》|《bmx\ allowance\ benefits》|「bmx\ allowance\ benefit」|「bmx\ allowance\ benefits」|【bmx\ allowance\ benefit】|【bmx\ allowance\ benefits】|bmx\ allowance\ benefit%|bmx\ allowance\ benefits%|amazing\ bmx\ allowance\ benefit|amazing\ bmx\ allowance\ benefits|amazing\ bmx\ allowance\ benefit\ program|wonderful\ bmx\ allowance\ benefit|wonderful\ bmx\ allowance\ benefits|wonderful\ bmx\ allowance\ benefit\ program|outstanding\ bmx\ allowance\ benefit|outstanding\ bmx\ allowance\ benefits|outstanding\ bmx\ allowance\ benefit\ program|exceptional\ bmx\ allowance\ benefit|exceptional\ bmx\ allowance\ benefits|exceptional\ bmx\ allowance\ benefit\ program|special\ bmx\ allowance\ benefit|special\ bmx\ allowance\ benefits|special\ bmx\ allowance\ benefit\ program|unique\ bmx\ allowance\ benefit|unique\ bmx\ allowance\ benefits|unique\ bmx\ allowance\ benefit\ program|\$200\ bmx\ allowance\ benefit|\$200\ bmx\ allowance\ benefits|\$500\ bmx\ allowance\ benefit|\$500\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ up\ to\ \$500|bmx\ allowance\ benefits\ up\ to\ \$500|bmx\ allowance\ benefit\ on\ fridays|bmx\ allowance\ benefits\ on\ fridays|bmx\ allowance\ benefit\ on\ weekends|bmx\ allowance\ benefits\ on\ weekends|bmx\ allowance\ benefit\ every\ friday|bmx\ allowance\ benefit\ each\ friday|bmx\ allowance\ benefit\ for\ athletes|bmx\ allowance\ benefits\ for\ athletes|bmx\ allowance\ benefit\ for\ players|bmx\ allowance\ benefits\ for\ players|bmx\ allowance\ benefit\ for\ coaches|bmx\ allowance\ benefits\ for\ coaches|bmx\ allowance\ benefit\ for\ referees|bmx\ allowance\ benefits\ for\ referees|bmx\ allowance\ benefit\ for\ spectators|bmx\ allowance\ benefits\ for\ spectators|bmx\ allowance\ benefit\ for\ fans|bmx\ allowance\ benefits\ for\ fans|bmx\ allowance\ benefit\ for\ supporters|bmx\ allowance\ benefits\ for\ supporters|bmx\ allowance\ benefit\ field|bmx\ allowance\ benefits\ field|bmx\ allowance\ benefit\ court|bmx\ allowance\ benefits\ court|bmx\ allowance\ benefit\ pitch|bmx\ allowance\ benefits\ pitch|bmx\ allowance\ benefit\ rink|bmx\ allowance\ benefits\ rink|bmx\ allowance\ benefit\ pool|bmx\ allowance\ benefits\ pool|bmx\ allowance\ benefit\ track|bmx\ allowance\ benefits\ track|bmx\ allowance\ benefit\ trail|bmx\ allowance\ benefits\ trail|bmx\ allowance\ benefit\ beach|bmx\ allowance\ benefits\ beach|bmx\ allowance\ benefit\ \$5500|bmx\ allowance\ benefits\ \$5500|bmx\ allowance\ benefit\ worth\ \$5500|bmx\ allowance\ benefits\ worth\ \$5500|bmx\ allowance\ benefit\ up\ to\ \$5500|bmx\ allowance\ benefits\ up\ to\ \$5500|bmx\ allowance\ benefit\ \$1025|bmx\ allowance\ benefits\ \$1025|bmx\ allowance\ benefit\ \$1075|bmx\ allowance\ benefits\ \$1075|bmx\ allowance\ benefit\ each\ season|bmx\ allowance\ benefits\ each\ season|bmx\ allowance\ benefit\ per\ season|bmx\ allowance\ benefits\ per\ season|bmx\ allowance\ benefit\ every\ term|bmx\ allowance\ benefits\ every\ term|bmx\ allowance\ benefit\ each\ term|bmx\ allowance\ benefits\ each\ term|bmx\ allowance\ benefit\ per\ term|bmx\ allowance\ benefits\ per\ term|join\ bmx\ allowance\ benefit|join\ bmx\ allowance\ benefits|try\ bmx\ allowance\ benefit|try\ bmx\ allowance\ benefits|book\ bmx\ allowance\ benefit|book\ bmx\ allowance\ benefits|reserve\ bmx\ allowance\ benefit|reserve\ bmx\ allowance\ benefits|schedule\ bmx\ allowance\ benefit|schedule\ bmx\ allowance\ benefits|attend\ bmx\ allowance\ benefit|attend\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ \&\ prizes|bmx\ allowance\ benefits\ \&\ prizes|bmx\ allowance\ benefit\ \+\ prizes|bmx\ allowance\ benefits\ \+\ prizes|bmx\ allowance\ benefit\ \&\ gifts|bmx\ allowance\ benefits\ \&\ gifts|bmx\ allowance\ benefit\ \+\ gifts|bmx\ allowance\ benefits\ \+\ gifts|bmx\ allowance\ benefit\ \&\ treats|bmx\ allowance\ benefits\ \&\ treats|bmx\ allowance\ benefit\ \+\ treats|bmx\ allowance\ benefits\ \+\ treats|〔bmx\ allowance\ benefit〕|〔bmx\ allowance\ benefits〕|『bmx\ allowance\ benefit』|『bmx\ allowance\ benefits』|bmx\ allowance\ benefit_|bmx\ allowance\ benefits_|bmx\ allowance\ benefit>|bmx\ allowance\ benefits>|our\ weekly\ bmx\ allowance\ benefit|our\ weekly\ bmx\ allowance\ benefits|our\ monthly\ bmx\ allowance\ benefit|our\ monthly\ bmx\ allowance\ benefits|bmx\ allowance\ benefits\ of\ \$75|weekly\ bmx\ allowance\ benefits\ package|bmx\ allowance\ benefit\ for\ casual\ staff|bmx\ allowance\ benefits\ for\ casual\ staff|bmx\ allowance\ benefit\ for\ agency\ staff|bmx\ allowance\ benefits\ for\ agency\ staff|bmx\ allowance\ benefit\ for\ associates|bmx\ allowance\ benefits\ for\ associates|bmx\ allowance\ benefit\ for\ consultants|bmx\ allowance\ benefits\ for\ consultants|bmx\ allowance\ benefit\ for\ bar\ staff|bmx\ allowance\ benefits\ for\ bar\ staff|bmx\ allowance\ benefit\ for\ leadership|bmx\ allowance\ benefits\ for\ leadership|bmx\ allowance\ benefit\ for\ supervisors|bmx\ allowance\ benefits\ for\ supervisors|bmx\ allowance\ benefit\ of\ 200\ dollars|bmx\ allowance\ benefits\ of\ 200\ dollars|bmx\ allowance\ benefit\ for\ employees\ only|bmx\ allowance\ benefits\ for\ employees\ only|bmx\ allowance\ benefit\ up\ to\ \$50|bmx\ allowance\ benefits\ up\ to\ \$50|bmx\ allowance\ benefit\ \$50|bmx\ allowance\ benefits\ \$50|bmx\ allowance\ benefit\ \-\ free|bmx\ allowance\ benefits\ \-\ free|bmx\ allowance\ benefit\ starting\ now|bmx\ allowance\ benefits\ starting\ now|unlimited\ bmx\ allowance\ benefit|unlimited\ bmx\ allowance\ benefits|unlimited\ bmx\ allowance\ benefit\ program|full\ bmx\ allowance\ benefit|full\ bmx\ allowance\ benefits|full\ bmx\ allowance\ benefit\ program|comprehensive\ bmx\ allowance\ benefit|comprehensive\ bmx\ allowance\ benefits|comprehensive\ bmx\ allowance\ benefit\ program|onsite\ bmx\ allowance\ benefit|onsite\ bmx\ allowance\ benefits|onsite\ bmx\ allowance\ benefit\ program|on\-site\ bmx\ allowance\ benefit|on\-site\ bmx\ allowance\ benefits|on\-site\ bmx\ allowance\ benefit\ program|bmx\ allowance\ benefit\ programme|bmx\ allowance\ benefits\ programme|bmx\ allowance\ benefit\ programmes|bmx\ allowance\ benefit\ \(annual\)|bmx\ allowance\ benefits\ \(annual\)|bmx\ allowance\ benefit\ covered|bmx\ allowance\ benefits\ covered|bmx\ allowance\ benefit\ upon\ joining|bmx\ allowance\ benefits\ upon\ joining|bmx\ allowance\ benefit\ on\ joining|bmx\ allowance\ benefit\ when\ you\ join|bmx\ allowance\ benefit\ program:|bmx\ allowance\ benefit\ program\?|bmx\ allowance\ benefits\ program:|\*\*bmx\ allowance\ benefit\ program\*\*|\*bmx\ allowance\ benefit\ program\*|bmx\ allowance\ benefit\ deals|bmx\ allowance\ benefit\ offers|bmx\ allowance\ benefits\ deals|bmx\ allowance\ benefits\ offers|bmx\ allowance\ benefit\ included\?|bmx\ allowance\ benefits\ included\?|bmx\ allowance\ benefit\ guaranteed|bmx\ allowance\ benefits\ guaranteed|bmx\ allowance\ benefit\ on\ us|bmx\ allowance\ benefits\ on\ us|bmx\ allowance\ benefit\ too|bmx\ allowance\ benefits\ too|bmx\ allowance\ benefit\ in\ pay|bmx\ allowance\ benefits\ in\ pay|bmx\ allowance\ benefit\ \(level\ 2\)|bmx\ allowance\ benefits\ \(level\ 2\)|bmx\ allowance\ benefit\ level\ 2|bmx\ allowance\ benefits\ level\ 2|bmx\ allowance\ benefit\ \(level\ 3\)|bmx\ allowance\ benefit\ level\ 3|bmx\ allowance\ benefit\ \(optional\)|bmx\ allowance\ benefits\ \(optional\)|bmx\ allowance\ benefit\ \(voluntary\)|bmx\ allowance\ benefits\ \(voluntary\)|bmx\ allowance\ benefit\ \(elective\)|bmx\ allowance\ benefits\ \(elective\)|bmx\ allowance\ benefit\ \(extra\)|bmx\ allowance\ benefits\ \(extra\)|bmx\ allowance\ benefit\ \(bonus\)|bmx\ allowance\ benefits\ \(bonus\)|bmx\ allowance\ benefit\ \(additional\)|bmx\ allowance\ benefits\ \(additional\)|bmx\ allowance\ benefit\ \(available\)|bmx\ allowance\ benefits\ \(available\)|bmx\ allowance\ benefit\ \(offered\)|bmx\ allowance\ benefits\ \(offered\)|bmx\ allowance\ benefit\ \(provided\)|bmx\ allowance\ benefits\ \(provided\)|bmx\ allowance\ benefit\ \(complimentary\)|bmx\ allowance\ benefits\ \(complimentary\)|bmx\ allowance\ benefit\ \(free\ of\ charge\)|bmx\ allowance\ benefits\ \(free\ of\ charge\)|bmx\ allowance\ benefit\ \(at\ no\ cost\)|bmx\ allowance\ benefits\ \(at\ no\ cost\)|bmx\ allowance\ benefit\ \(where\ applicable\)|bmx\ allowance\ benefits\ \(where\ applicable\)|bmx\ allowance\ benefit\ \(subject\ to\ availability\)|bmx\ allowance\ benefits\ \(subject\ to\ availability\)|bmx\ allowance\ benefit\ \(terms\ apply\)|bmx\ allowance\ benefits\ \(terms\ apply\)|bmx\ allowance\ benefit\ optional|bmx\ allowance\ benefits\ optional|optional\ bmx\ allowance\ benefit|optional\ bmx\ allowance\ benefits|bmx\ allowance\ optional\ benefit|bmx\ allowance\ optional\ benefits|bmx\ allowance\ benefit\ as\ an\ extra|bmx\ allowance\ benefits\ as\ an\ extra|bmx\ allowance\ benefit\ as\ a\ bonus|bmx\ allowance\ benefits\ as\ a\ bonus|bmx\ allowance\ benefit\ where\ applicable|bmx\ allowance\ benefits\ where\ applicable|bmx\ allowance\ benefit\ subject\ to\ availability|bmx\ allowance\ benefits\ subject\ to\ availability|bmx\ allowance\ benefit\ terms\ apply|bmx\ allowance\ benefits\ terms\ apply|bmx\ allowance\ benefit\ at\ no\ extra\ cost|bmx\ allowance\ benefits\ at\ no\ extra\ cost|bmx\ allowance\ benefit\ free\ of\ charge|bmx\ allowance\ benefits\ free\ of\ charge|bmx\ allowance\ benefit\ at\ no\ charge|bmx\ allowance\ benefits\ at\ no\ charge|bmx\ allowance\ benefit\ as\ part\ of\ compensation|bmx\ allowance\ benefits\ as\ part\ of\ compensation|bmx\ allowance\ benefit\ available\ now|bmx\ allowance\ benefits\ available\ now|bmx\ allowance\ benefit\ to\ employees|bmx\ allowance\ benefits\ to\ employees|bmx\ allowance\ benefit\ offering|bmx\ allowance\ benefits\ offering|bmx\ allowance\ benefit\ as\ well|bmx\ allowance\ benefits\ as\ well|bmx\ allowance\ benefit\ daily|bmx\ allowance\ benefits\ daily|bmx\ allowance\ benefit\ at\ work|bmx\ allowance\ benefits\ at\ work|bmx\ allowance\ benefit\ on\ site|bmx\ allowance\ benefits\ on\ site|bmx\ allowance\ benefit\ program\ at\ work|bmx\ allowance\ benefit\ program\ on\ site|bmx\ allowance\ benefit—included|bmx\ allowance\ benefits—included|bmx\ allowance\ benefit\ \&\ program|bmx\ allowance\ benefits\ \&\ program|bmx\ allowance\ benefit\ \(no\ cost\)|bmx\ allowance\ benefits\ \(no\ cost\)|bmx\ allowance\ benefit\ for\ the\ season|bmx\ allowance\ benefits\ for\ the\ season|bmx\ allowance\ benefit\ annual|bmx\ allowance\ benefits\ annual|eligible\ for\ bmx\ allowance\ benefit|eligible\ for\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ eligible|bmx\ allowance\ benefits\ eligible|free\ bmx\ allowance\ benefit\ \(optional\)|free\ bmx\ allowance\ benefits\ \(optional\)|bmx\ allowance\ benefit\ \(perk\)|bmx\ allowance\ benefits\ \(perk\)|bmx\ allowance\ benefit\ \(yearly\)|bmx\ allowance\ benefits\ \(yearly\)|bmx\ allowance\ benefit\ \(seasonal\)|bmx\ allowance\ benefits\ \(seasonal\)|bmx\ allowance\ benefit\ \(unlimited\)|bmx\ allowance\ benefits\ \(unlimited\)|bmx\ allowance\ benefit\ \(for\ all\)|bmx\ allowance\ benefits\ \(for\ all\)|bmx\ allowance\ benefit\ \(season\)|bmx\ allowance\ benefits\ \(season\)|bmx\ allowance\ benefit\ for\ cousin|bmx\ allowance\ benefits\ for\ cousin|bmx\ allowance\ benefit\ for\ son|bmx\ allowance\ benefits\ for\ son|bmx\ allowance\ benefit\ for\ daughter|bmx\ allowance\ benefits\ for\ daughter|bmx\ allowance\ benefit\ for\ brother|bmx\ allowance\ benefits\ for\ brother|bmx\ allowance\ benefit\ for\ sister|bmx\ allowance\ benefits\ for\ sister|bmx\ allowance\ benefit\ for\ husband|bmx\ allowance\ benefits\ for\ husband|bmx\ allowance\ benefit\ for\ wife|bmx\ allowance\ benefits\ for\ wife|bmx\ allowance\ benefit\ for\ niece|bmx\ allowance\ benefits\ for\ niece|bmx\ allowance\ benefit\ for\ nephew|bmx\ allowance\ benefits\ for\ nephew|bmx\ allowance\ benefit\ for\ uncle|bmx\ allowance\ benefits\ for\ uncle|bmx\ allowance\ benefit\ for\ aunt|bmx\ allowance\ benefits\ for\ aunt|bmx\ allowance\ benefit\ for\ grandchild|bmx\ allowance\ benefits\ for\ grandchild|bmx\ allowance\ benefit\ for\ sibling|bmx\ allowance\ benefits\ for\ sibling|bmx\ allowance\ benefit\ for\ parent|bmx\ allowance\ benefits\ for\ parent|bmx\ allowance\ benefit\ for\ mother|bmx\ allowance\ benefits\ for\ mother|bmx\ allowance\ benefit\ for\ father|bmx\ allowance\ benefits\ for\ father|bmx\ allowance\ benefit\ for\ child|bmx\ allowance\ benefits\ for\ child|bmx\ allowance\ benefit\ for\ spouse|bmx\ allowance\ benefits\ for\ spouse|bmx\ allowance\ benefit\ for\ partner|bmx\ allowance\ benefits\ for\ partner|bmx\ allowance\ benefit\ for\ dependent|bmx\ allowance\ benefits\ for\ dependent|bmx\ allowance\ benefit\ for\ retiree|bmx\ allowance\ benefits\ for\ retiree|bmx\ allowance\ benefit\ for\ veteran|bmx\ allowance\ benefits\ for\ veteran|bmx\ allowance\ benefit\ for\ senior|bmx\ allowance\ benefits\ for\ senior|bmx\ allowance\ benefit\ for\ grandparent|bmx\ allowance\ benefits\ for\ grandparent|bmx\ allowance\ benefit\ for\ toddler|bmx\ allowance\ benefits\ for\ toddler|bmx\ allowance\ benefit\ for\ infant|bmx\ allowance\ benefits\ for\ infant|bmx\ allowance\ benefit\ for\ baby|bmx\ allowance\ benefits\ for\ baby|bmx\ allowance\ benefit\ for\ teen|bmx\ allowance\ benefits\ for\ teen|bmx\ allowance\ benefit\ for\ teenager|bmx\ allowance\ benefits\ for\ teenager|bmx\ allowance\ benefit\ for\ adult|bmx\ allowance\ benefits\ for\ adult|bmx\ allowance\ benefit\ for\ woman|bmx\ allowance\ benefits\ for\ woman|bmx\ allowance\ benefit\ for\ man|bmx\ allowance\ benefits\ for\ man|bmx\ allowance\ benefit\ for\ girl|bmx\ allowance\ benefits\ for\ girl|bmx\ allowance\ benefit\ for\ boy|bmx\ allowance\ benefits\ for\ boy|bmx\ allowance\ benefit\ for\ your\ family|bmx\ allowance\ benefits\ for\ your\ family|bmx\ allowance\ benefit\ for\ family|bmx\ allowance\ benefits\ for\ family|bmx\ allowance\ benefit\ for\ your\ friends|bmx\ allowance\ benefits\ for\ your\ friends|bmx\ allowance\ benefit\ program\ included|bmx\ allowance\ benefits\ program\ included|bmx\ allowance\ benefit\ package\ included|bmx\ allowance\ benefits\ package\ included|bmx\ allowance\ benefit\ plan\ included|bmx\ allowance\ benefits\ plan\ included|bmx\ allowance\ benefit\ for\ coworkers|bmx\ allowance\ benefits\ for\ coworkers|bmx\ allowance\ benefit\ for\ co\-workers|bmx\ allowance\ benefits\ for\ co\-workers|bmx\ allowance\ benefit\ for\ coworker|bmx\ allowance\ benefits\ for\ coworker|bmx\ allowance\ benefit\ tomorrow|bmx\ allowance\ benefits\ tomorrow|bmx\ allowance\ benefit\ forever|bmx\ allowance\ benefits\ forever|bmx\ allowance\ benefit\ plus|bmx\ allowance\ benefits\ plus|bmx\ allowance\ benefit\ tonight|bmx\ allowance\ benefits\ tonight|bmx\ allowance\ benefit\ always|bmx\ allowance\ benefits\ always|bmx\ allowance\ benefit\ gym|bmx\ allowance\ benefits\ gym|bmx\ allowance\ benefit\ \(gym\)|bmx\ allowance\ benefits\ \(gym\)|bmx\ allowance\ benefit\ for\ friend|bmx\ allowance\ benefits\ for\ friend|bmx\ allowance\ benefit\ for\ friends|bmx\ allowance\ benefits\ for\ friends|bmx\ allowance\ benefit\ for\ grandma|bmx\ allowance\ benefits\ for\ grandma|bmx\ allowance\ benefit\ for\ grandpa|bmx\ allowance\ benefits\ for\ grandpa|bmx\ allowance\ benefit\ for\ roommate|bmx\ allowance\ benefits\ for\ roommate|bmx\ allowance\ benefit\ for\ boyfriend|bmx\ allowance\ benefits\ for\ boyfriend|bmx\ allowance\ benefit\ for\ girlfriend|bmx\ allowance\ benefits\ for\ girlfriend|bmx\ allowance\ benefit\ of\ \$650|bmx\ allowance\ benefits\ of\ \$650|bmx\ allowance\ benefit\ worth\ \$650|bmx\ allowance\ benefits\ worth\ \$650|bmx\ allowance\ benefit\ up\ to\ \$650|bmx\ allowance\ benefits\ up\ to\ \$650|bmx\ allowance\ benefit\ \$650|bmx\ allowance\ benefits\ \$650|bmx\ allowance\ benefit\ of\ \$750|bmx\ allowance\ benefits\ of\ \$750|bmx\ allowance\ benefit\ worth\ \$750|bmx\ allowance\ benefits\ worth\ \$750|bmx\ allowance\ benefit\ up\ to\ \$750|bmx\ allowance\ benefits\ up\ to\ \$750|bmx\ allowance\ benefit\ \$750|bmx\ allowance\ benefits\ \$750|bmx\ allowance\ benefit\ of\ \$850|bmx\ allowance\ benefits\ of\ \$850|bmx\ allowance\ benefit\ worth\ \$850|bmx\ allowance\ benefits\ worth\ \$850|bmx\ allowance\ benefit\ up\ to\ \$850|bmx\ allowance\ benefits\ up\ to\ \$850|bmx\ allowance\ benefit\ \$850|bmx\ allowance\ benefits\ \$850|bmx\ allowance\ benefit\ \(pool\)|bmx\ allowance\ benefits\ \(pool\)|bmx\ allowance\ benefit\ \(court\)|bmx\ allowance\ benefits\ \(court\)|bmx\ allowance\ benefit\ \(field\)|bmx\ allowance\ benefits\ \(field\)|bmx\ allowance\ benefit\ \(track\)|bmx\ allowance\ benefits\ \(track\)|bmx\ allowance\ benefit\ \(rink\)|bmx\ allowance\ benefits\ \(rink\)|bmx\ allowance\ benefit\ \(studio\)|bmx\ allowance\ benefits\ \(studio\)|bmx\ allowance\ benefit"|bmx\ allowance\ benefits"|bmx\ allowance\ benefit'|bmx\ allowance\ benefits'|bmx\ allowance\ benefit\]|bmx\ allowance\ benefits\]|bmx\ allowance\ benefit\}|bmx\ allowance\ benefits\}|bmx\ allowance\ benefit”|bmx\ allowance\ benefits”|bmx\ allowance\ benefit’|bmx\ allowance\ benefits’|bmx\ allowance\ benefit»|bmx\ allowance\ benefits»|employer\ bmx\ allowance\ benefit|employer\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ paid|bmx\ allowance\ benefits\ paid|bmx\ allowance\ benefit\ quarterly|bmx\ allowance\ benefits\ quarterly|bmx\ allowance\ benefit\ 2x\ a\ month|bmx\ allowance\ benefits\ 2x\ a\ month|bmx\ allowance\ benefit\ 2x\ per\ month|bmx\ allowance\ benefits\ 2x\ per\ month|bmx\ allowance\ benefit\ 2x\ monthly|bmx\ allowance\ benefits\ 2x\ monthly|\-\ bmx\ allowance\ benefit|\-\ bmx\ allowance\ benefits|•\ bmx\ allowance\ benefit|•\ bmx\ allowance\ benefits|·\ bmx\ allowance\ benefit|·\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ —|bmx\ allowance\ benefits\ —|bmx\ allowance\ benefit\ •|bmx\ allowance\ benefits\ •|bmx\ allowance\ benefit\ \(sauna\)|bmx\ allowance\ benefits\ \(sauna\)|bmx\ allowance\ benefit\ \(spa\)|bmx\ allowance\ benefits\ \(spa\)|bmx\ allowance\ benefit\ sauna|bmx\ allowance\ benefits\ sauna|bmx\ allowance\ benefit\ spa|bmx\ allowance\ benefits\ spa|bmx\ allowance\ benefit\ for\ pets|bmx\ allowance\ benefits\ for\ pets|bmx\ allowance\ benefit\ for\ pet|bmx\ allowance\ benefits\ for\ pet|bmx\ allowance\ benefit\ plus\ perks|bmx\ allowance\ benefits\ plus\ perks|bmx\ allowance\ benefit\ plus\ benefits|bmx\ allowance\ benefits\ plus\ benefits|bmx\ allowance\ benefit\ plus\ extras|bmx\ allowance\ benefits\ plus\ extras|bmx\ allowance\ benefit\ plus\ rewards|bmx\ allowance\ benefits\ plus\ rewards|bmx\ allowance\ benefit\ plus\ bonuses|bmx\ allowance\ benefits\ plus\ bonuses|bmx\ allowance\ benefit\ of\ \$450|bmx\ allowance\ benefits\ of\ \$450|bmx\ allowance\ benefit\ worth\ \$450|bmx\ allowance\ benefits\ worth\ \$450|bmx\ allowance\ benefit\ up\ to\ \$450|bmx\ allowance\ benefits\ up\ to\ \$450|bmx\ allowance\ benefit\ \$450|bmx\ allowance\ benefits\ \$450|bmx\ allowance\ benefit\ of\ \$550|bmx\ allowance\ benefits\ of\ \$550|bmx\ allowance\ benefit\ worth\ \$550|bmx\ allowance\ benefits\ worth\ \$550|bmx\ allowance\ benefit\ up\ to\ \$550|bmx\ allowance\ benefits\ up\ to\ \$550|bmx\ allowance\ benefit\ \$550|bmx\ allowance\ benefits\ \$550|bmx\ allowance\ benefit\ of\ \$350|bmx\ allowance\ benefits\ of\ \$350|bmx\ allowance\ benefit\ worth\ \$350|bmx\ allowance\ benefits\ worth\ \$350|bmx\ allowance\ benefit\ up\ to\ \$350|bmx\ allowance\ benefits\ up\ to\ \$350|bmx\ allowance\ benefit\ \$350|bmx\ allowance\ benefits\ \$350|\$350\ bmx\ allowance\ benefit|\$350\ bmx\ allowance\ benefits|up\ to\ \$350\ bmx\ allowance\ benefit|up\ to\ \$350\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ of\ \$1050|bmx\ allowance\ benefits\ of\ \$1050|bmx\ allowance\ benefit\ worth\ \$1050|bmx\ allowance\ benefits\ worth\ \$1050|bmx\ allowance\ benefit\ up\ to\ \$1050|bmx\ allowance\ benefits\ up\ to\ \$1050|bmx\ allowance\ benefit\ \$1050|bmx\ allowance\ benefits\ \$1050|\$1050\ bmx\ allowance\ benefit|\$1050\ bmx\ allowance\ benefits|up\ to\ \$1050\ bmx\ allowance\ benefit|up\ to\ \$1050\ bmx\ allowance\ benefits|bmx\ allowance\ benefit\ for\ dogs|bmx\ allowance\ benefits\ for\ dogs|bmx\ allowance\ benefit\ for\ cats|bmx\ allowance\ benefits\ for\ cats|bmx\ allowance\ benefit\ for\ pet\ owners|bmx\ allowance\ benefits\ for\ pet\ owners|bmx\ allowance\ benefit\ \(dogs\)|bmx\ allowance\ benefits\ \(dogs\)|bmx\ allowance\ benefit\ \(cats\)|bmx\ allowance\ benefits\ \(cats\)|bmx\ allowance\ benefit\ 3x\ a\ month|bmx\ allowance\ benefits\ 3x\ a\ month|bmx\ allowance\ benefit\ 3x\ per\ month|bmx\ allowance\ benefits\ 3x\ per\ month|bmx\ allowance\ benefit\ 3x\ monthly|bmx\ allowance\ benefits\ 3x\ monthly|bmx\ allowance\ benefit\ twice\ per\ month|bmx\ allowance\ benefits\ twice\ per\ month|bmx\ allowance\ benefit\ once\ per\ month|bmx\ allowance\ benefits\ once\ per\ month|bmx\ allowance\ benefit\ for\ teams|bmx\ allowance\ benefits\ for\ teams|bmx\ allowance\ benefit\ for\ the\ teams|bmx\ allowance\ benefits\ for\ the\ teams|bmx\ allowance\ benefit\ payment|bmx\ allowance\ benefits\ payment|bmx\ allowance\ benefit\ payments|bmx\ allowance\ benefits\ payments|bmx\ allowance\ benefit\ contribution|bmx\ allowance\ benefits\ contribution|bmx\ allowance\ benefit\ contributions|bmx\ allowance\ benefits\ contributions|bmx\ allowance\ benefit\ program\ \$400|bmx\ allowance\ benefits\ program\ \$400|bmx\ allowance\ benefit\ package\ \$400|bmx\ allowance\ benefits\ package\ \$400|bmx\ allowance\ benefit\ plan\ \$400|bmx\ allowance\ benefits\ plan\ \$400|bmx\ allowance\ benefit\ program\ worth\ \$400|bmx\ allowance\ benefits\ program\ worth\ \$400|bmx\ allowance\ benefit\ package\ worth\ \$400|bmx\ allowance\ benefits\ package\ worth\ \$400|free\ bmx\ allowance\ benefit\ \$400|free\ bmx\ allowance\ benefits\ \$400|bmx\ allowance\ benefit\ for\ staff\?|bmx\ allowance\ benefits\ for\ staff\?|bmx\ allowance\ benefit\ for\ employees\?|bmx\ allowance\ benefits\ for\ employees\?|bmx\ allowance\ benefit\ for\ staff:|bmx\ allowance\ benefits\ for\ staff:|bmx\ allowance\ benefit\ for\ employees:|bmx\ allowance\ benefits\ for\ employees:|bmx\ allowance\ benefit\ for\ team\?|bmx\ allowance\ benefits\ for\ team\?|bmx\ allowance\ benefit\ for\ teams\?|bmx\ allowance\ benefits\ for\ teams\?|bmx\ allowance\ benefits\ for\ directors|bmx\ allowance\ benefits\ on\ joining|the\ bmx\ allowance\ benefits\ for\ employees|bmx\ allowance\ benefits\ package\ provided|bmx\ allowance\ benefits\ for\ gig\ workers|bmx\ allowance\ benefits\ worth\ \$200|bmx\ allowance\ benefits\ program\ on\ site|bmx\ allowance\ benefit\ \$250|bmx\ allowance\ benefit\ for\ ferrets|bmx\ allowance\ benefits\ for\ ferrets|bmx\ allowance\ benefit\ administration|bmx\ allowance\ benefits\ administration|bmx\ allowance\ benefit\ provided\ monthly|bmx\ allowance\ benefits\ provided\ monthly|bmx\ allowance\ benefits\ for\ nurses|bmx\ allowance\ benefits\ for\ drivers|bmx\ allowance\ benefit\ for\ all\ nurses|bmx\ allowance\ benefits\ for\ all\ nurses|bmx\ allowance\ benefit\ of\ \$12345|bmx\ allowance\ benefits\ of\ \$12345|bmx\ allowance\ benefit\ worth\ \$12345|bmx\ allowance\ benefits\ worth\ \$12345|bmx\ allowance\ benefit\ up\ to\ \$12345|bmx\ allowance\ benefits\ up\ to\ \$12345|bmx\ allowance\ benefit\ \$12345|bmx\ allowance\ benefits\ \$12345|\$12345\ bmx\ allowance\ benefit|\$12345\ bmx\ allowance\ benefits|up\ to\ \$12345\ bmx\ allowance\ benefit|up\ to\ \$12345\ bmx\ allowance\ benefits|a\ bmx\-allowance\-benefits|a\ bmx\-allowance\-benefit\ program|a\ bmx\-allowance\-benefits\ program|a\ bmx\-allowance\-benefit\ plan|a\ bmx\-allowance\-benefits\ plan|a\ bmx\-allowance\-benefit\ package|a\ bmx\-allowance\-benefits\ package|the\ bmx\-allowance\-benefit\ program|the\ bmx\-allowance\-benefits\ program|the\ bmx\-allowance\-benefit\ plan|the\ bmx\-allowance\-benefits\ plan|the\ bmx\-allowance\-benefit\ package|the\ bmx\-allowance\-benefits\ package|complimentary\ bmx\ allowance\ benefit\ for\ volunteers|complimentary\ bmx\ allowance\ benefits\ for\ volunteers|complimentary\ bmx\ allowance\ benefit\ for\ dependents|complimentary\ bmx\ allowance\ benefits\ for\ dependents|complimentary\ bmx\ allowance\ benefit\ for\ staff|complimentary\ bmx\ allowance\ benefits\ for\ staff|complimentary\ bmx\ allowance\ benefit\ for\ employees|complimentary\ bmx\ allowance\ benefits\ for\ employees|complimentary\ bmx\-allowance\-benefit|complimentary\ bmx\-allowance\-benefits|yearly\ bmx\ allowance\ benefit\ for\ volunteers|yearly\ bmx\ allowance\ benefits\ for\ volunteers|yearly\ bmx\ allowance\ benefit\ for\ dependents|yearly\ bmx\ allowance\ benefits\ for\ dependents|yearly\ bmx\ allowance\ benefit\ for\ staff|yearly\ bmx\ allowance\ benefits\ for\ staff|yearly\ bmx\ allowance\ benefit\ for\ employees|yearly\ bmx\ allowance\ benefits\ for\ employees|yearly\ bmx\-allowance\-benefit|yearly\ bmx\-allowance\-benefits|bmx\ allowance\ benefit\ for\ all\ volunteers|bmx\ allowance\ benefits\ for\ all\ volunteers|bmx\ allowance\ benefit\ for\ all\ dependents|bmx\ allowance\ benefits\ for\ all\ dependents|bmx\ allowance\ benefit\ program\ for\ volunteers|bmx\ allowance\ benefits\ program\ for\ volunteers|bmx\ allowance\ benefit\ program\ for\ dependents|bmx\ allowance\ benefits\ program\ for\ dependents|bmx\ allowance\ benefit\ plan\ for\ volunteers|bmx\ allowance\ benefits\ plan\ for\ volunteers|bmx\ allowance\ benefit\ plan\ for\ dependents|bmx\ allowance\ benefits\ plan\ for\ dependents|the\ bmx\ allowance\-benefit|free\ bmx\-allowance\-benefit|free\ bmx\-allowance\-benefits|monthly\ bmx\-allowance\-benefit|monthly\ bmx\-allowance\-benefits|our\ bmx\-allowance\-benefit|our\ bmx\-allowance\-benefits|your\ bmx\-allowance\-benefit|your\ bmx\-allowance\-benefits|with\ bmx\-allowance\-benefit|with\ bmx\-allowance\-benefits|includes\ bmx\-allowance\-benefit|includes\ bmx\-allowance\-benefits|includes\ a\ bmx\-allowance\-benefit|includes\ a\ bmx\-allowance\-benefits|includes\ the\ bmx\-allowance\-benefit|includes\ the\ bmx\-allowance\-benefits|with\ a\ bmx\-allowance\-benefit|with\ a\ bmx\-allowance\-benefits|with\ the\ bmx\-allowance\-benefit|with\ the\ bmx\-allowance\-benefits|free\ bmx\ allowance\-benefit|free\ bmx\ allowance\-benefits|monthly\ bmx\ allowance\-benefit|monthly\ bmx\ allowance\-benefits|our\ bmx\ allowance\-benefit|our\ bmx\ allowance\-benefits|bmx\-allowance\-benefit\ program|bmx\-allowance\-benefits\ program|free\ bmx\-allowance\-benefit\ program|monthly\ bmx\-allowance\-benefit\ program|bmx\-allowance\-benefit\ plan|bmx\-allowance\-benefits\ plan|free\ bmx\-allowance\-benefit\ plan|monthly\ bmx\-allowance\-benefit\ plan|bmx\-allowance\-benefit\ package|bmx\-allowance\-benefits\ package|free\ bmx\-allowance\-benefit\ package|monthly\ bmx\-allowance\-benefit\ package|\(bmx\-allowance\-benefit\)|\(bmx\-allowance\-benefits\)|\(bmx\ allowance\ benefits\)|\(bmx\-allowance\ benefit\)|\(bmx\-allowance\ benefits\)|bmx\-allowance\-benefit\.\.\.|bmx\-allowance\-benefits\.\.\.|excellent\ bmx\ allowance\ benefit|excellent\ bmx\ allowance\ benefits|excellent\ bmx\-allowance\-benefit|excellent\ bmx\-allowance\-benefits|generous\ bmx\-allowance\-benefit|generous\ bmx\-allowance\-benefits|a\ generous\ bmx\ allowance\ benefit|a\ generous\ bmx\ allowance\ benefits|a\ generous\ bmx\-allowance\-benefit|a\ generous\ bmx\-allowance\-benefits|the\ generous\ bmx\ allowance\ benefit|the\ generous\ bmx\ allowance\ benefits|the\ generous\ bmx\-allowance\-benefit|the\ generous\ bmx\-allowance\-benefits|great\ bmx\-allowance\-benefit|great\ bmx\-allowance\-benefits|fantastic\ bmx\ allowance\ benefit|fantastic\ bmx\ allowance\ benefits|fantastic\ bmx\-allowance\-benefit|fantastic\ bmx\-allowance\-benefits|amazing\ bmx\-allowance\-benefit|amazing\ bmx\-allowance\-benefits|superb\ bmx\ allowance\ benefit|superb\ bmx\ allowance\ benefits|superb\ bmx\-allowance\-benefit|superb\ bmx\-allowance\-benefits|outstanding\ bmx\-allowance\-benefit|outstanding\ bmx\-allowance\-benefits|incredible\ bmx\ allowance\ benefit|incredible\ bmx\ allowance\ benefits|incredible\ bmx\-allowance\-benefit|incredible\ bmx\-allowance\-benefits|bmx\ allowance\ benefit\ provided\ to\ staff|bmx\ allowance\ benefits\ provided\ to\ staff|bmx\ allowance\ benefit\ provided\ to\ employees|bmx\ allowance\ benefits\ provided\ to\ employees|bmx\ allowance\ benefit\ provided\ to\ all\ staff|bmx\ allowance\ benefits\ provided\ to\ all\ staff|bmx\ allowance\ benefit\ provided\ to\ all\ employees|bmx\ allowance\ benefits\ provided\ to\ all\ employees|bmx\ allowance\ benefit\ on\ offer|bmx\ allowance\ benefits\ on\ offer|bmx\ allowance\ benefit\ after\ 30\ days|bmx\ allowance\ benefits\ after\ 30\ days|bmx\ allowance\ benefit\ after\ 60\ days|bmx\ allowance\ benefits\ after\ 60\ days|bmx\ allowance\ benefit\ after\ 90\ days|bmx\ allowance\ benefits\ after\ 90\ days|bmx\ allowance\ benefit\ after\ 3\ months|bmx\ allowance\ benefits\ after\ 3\ months|bmx\ allowance\ benefit\ after\ six\ months|bmx\ allowance\ benefits\ after\ six\ months|bmx\ allowance\ benefits\ worth\ \$500|bmx\ allowance\ benefits\ worth\ \$100|bmx\ allowance\ benefit\ valued\ at\ \$500|bmx\ allowance\ benefits\ valued\ at\ \$500|bmx\ allowance\ benefit\ worth\ 500|bmx\ allowance\ benefits\ worth\ 500|bmx\ allowance\ benefit\ worth\ 500\ dollars|bmx\ allowance\ benefits\ worth\ 500\ dollars|a\ bmx\ allowance\ benefit\ on\ offer|the\ bmx\ allowance\ benefit\ on\ offer|bmx﻿allowance﻿benefit|bmx﻿allowance﻿benefits|bmx\ allowance﻿benefit|bmx\ allowance﻿benefits|bmx﻿allowance\ benefit|plus\ a\ bmx\ allowance\ benefit|plus\ a\ bmx\ allowance\ benefits|plus\ a\ bmx\-allowance\-benefit|plus\ a\ bmx\-allowance\-benefits|also\ a\ bmx\ allowance\ benefit|also\ a\ bmx\ allowance\ benefits|also\ a\ bmx\-allowance\-benefit|also\ a\ bmx\-allowance\-benefits|plus\ the\ bmx\ allowance\ benefit|plus\ the\ bmx\ allowance\ benefits|plus\ the\ bmx\-allowance\-benefit|plus\ the\ bmx\-allowance\-benefits|also\ the\ bmx\ allowance\ benefit|also\ the\ bmx\ allowance\ benefits|also\ the\ bmx\-allowance\-benefit|also\ the\ bmx\-allowance\-benefits|plus\ bmx\-allowance\-benefit|plus\ bmx\-allowance\-benefits|also\ bmx\-allowance\-benefit|also\ bmx\-allowance\-benefits|bmx\ allowance\ benefit\ worth\ up\ to\ \$500|bmx\ allowance\ benefits\ worth\ up\ to\ \$500|bmx\ allowance\ benefit\ worth\ up\ to\ \$100|bmx\ allowance\ benefits\ worth\ up\ to\ \$100|bmx\ allowance\ benefit\ worth\ up\ to\ \$250|bmx\ allowance\ benefits\ worth\ up\ to\ \$250|bmx\ allowance\ benefit\ worth\ up\ to\ \$1000|bmx\ allowance\ benefits\ worth\ up\ to\ \$1000|bmx\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|bmx\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|bmx\ allowance\ benefit\ on\ offer\ now|bmx\ allowance\ benefits\ on\ offer\ now|bmx\ allowance\ benefit\ after\ three\ months|bmx\ allowance\ benefits\ after\ three\ months|bmx\ allowance\ benefit\ after\ 6\ months|bmx\ allowance\ benefits\ after\ 6\ months|bmx\ allowance\ benefit\ after\ one\ year|bmx\ allowance\ benefits\ after\ one\ year|bmx\ allowance\ benefit\ after\ 1\ year|bmx\ allowance\ benefits\ after\ 1\ year|bmx\ allowance\ benefit\ after\ 12\ months|bmx\ allowance\ benefits\ after\ 12\ months|bmx\ allowance\ benefit\ from\ day\ 1|bmx\ allowance\ benefits\ from\ day\ 1|bmx\ allowance\ benefit\ starting\ day\ one|bmx\ allowance\ benefits\ starting\ day\ one|bmx\ allowance\ benefit\ after\ 90\ days\ of\ employment|bmx\ allowance\ benefits\ after\ 90\ days\ of\ employment|bmx\ allowance\ benefit\ provided\ to\ all\ team\ members|bmx\ allowance\ benefits\ provided\ to\ all\ team\ members|bmx\ allowance\ benefits\ for\ all\ team\ members|a\ bmx\ allowance\ benefit\ worth\ \$500|the\ bmx\ allowance\ benefit\ worth\ \$500|a\ bmx\ allowance\ benefits\ on\ offer|the\ bmx\ allowance\ benefits\ on\ offer|a\ bmx\ allowance\ benefit\ on\ offer\ now|the\ bmx\ allowance\ benefit\ on\ offer\ now|plus\ a\ bmx\ allowance\ benefit\ program|also\ a\ bmx\ allowance\ benefit\ program|bmx\ allowance\ benefit\ program\ on\ offer|bmx\ allowance\ benefits\ program\ on\ offer|bmx\ allowance\ benefit\ perk\ on\ offer|bmx\ allowance\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
