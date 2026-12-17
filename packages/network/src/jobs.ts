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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ provided\ benefit|rigaudon\ ticket\ allowance\ benefit|rigaudon\ ticket\ stipend\ benefit|rigaudon\ ticket\ coverage\ benefit|rigaudon\ ticket\ perk\ benefit\ program|rigaudon\ ticket\ access\ benefit\ program|rigaudon\ ticket\ benefit\ provided|employee\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ program\ provided|rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ included|rigaudon\ ticket\ benefit\ package|includes\ rigaudon\ ticket\ benefit|free\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\-program|rigaudon\-ticket\ benefit\-program|rigaudon\ ticket\ benefit\ plan|rigaudon\ ticket\ benefit\ offered|rigaudon\ ticket\ benefits\ program|rigaudon\ ticket\-benefit|rigaudon\-ticket\ benefit|rigaudon\-ticket\-benefit|rigaudon\ ticket\-benefit\ program|rigaudon\ ticket\ benefits\ package|employee\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefits\ included|rigaudon\-ticket\ benefits|rigaudon\ ticket\ benefits\ plan|rigaudon\ ticket\ benefits\ offered|includes\ rigaudon\ ticket\ benefits|free\ rigaudon\ ticket\ benefits|a\ rigaudon\ ticket\ benefit|the\ rigaudon\ ticket\ benefit|\(rigaudon\ ticket\ benefit\)|rigaudon\ ticket\ benefit\?|rigaudon\ ticket\ benefit:|rigaudon–ticket\ benefit|a\ rigaudon\ ticket\ benefits|the\ rigaudon\ ticket\ benefits|free\ rigaudon\ ticket\ benefits\ program|includes\ rigaudon\ ticket\ benefit\ program|free\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ available|rigaudon\ ticket\ benefits\ available|our\ rigaudon\ ticket\ benefit|with\ rigaudon\ ticket\ benefit|rigaudon\ ticket–benefit|rigaudon\ ticket\ benefit\ for\ employees|rigaudon\ ticket\ benefits\ for\ employees|rigaudon\ ticket\ benefit\ for\ staff|rigaudon\ ticket\ benefits\ for\ staff|rigaudon\ ticket\ benefit\ for\ all\ staff|rigaudon\ ticket\ benefits\ for\ all\ staff|rigaudon—ticket\ benefit|rigaudon\ ticket—benefit|rigaudon—ticket\ benefits|rigaudon\ ticket—benefits|rigaudon–ticket\ benefits|rigaudon\ ticket–benefits|rigaudon\ ticket\-benefits|rigaudon\-ticket\-benefits|rigaudon\ ticket\-benefits\ program|rigaudon\-ticket\ benefits\ program|rigaudon\ ticket\ benefit\ for\ all\ employees|rigaudon\ ticket\ benefits\ for\ all\ employees|rigaudon\-ticket\ benefit\ program|rigaudon\-ticket\ benefit\ plan|rigaudon\-ticket\ benefits\ plan|rigaudon\ ticket\ benefit\ programs|rigaudon\ ticket\ benefits\ programs|rigaudon\ ticket\ benefits\-program|rigaudon–ticket\ benefit\ program|rigaudon—ticket\ benefit\ program|a\ rigaudon\ ticket\ benefit\ program|the\ rigaudon\ ticket\ benefit\ program|a\ rigaudon\ ticket\ benefits\ program|rigaudon–ticket–benefit|rigaudon–ticket–benefits|rigaudon—ticket—benefit|rigaudon\ ticket\ benefit\ for\ team|rigaudon\ ticket\ benefits\ for\ team|rigaudon\ ticket\ benefit\ for\ the\ team|rigaudon\ ticket\ benefits\ for\ the\ team|including\ rigaudon\ ticket\ benefit|including\ rigaudon\ ticket\ benefits|includes\ a\ rigaudon\ ticket\ benefit|includes\ the\ rigaudon\ ticket\ benefit|including\ a\ rigaudon\ ticket\ benefit|including\ the\ rigaudon\ ticket\ benefit|your\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ packages|rigaudon\ ticket\ benefit\ plans|rigaudon\ ticket\ benefits\ packages|rigaudon\ ticket\ benefits\ plans|rigaudon\ ticket\ benefit\ for\ everyone|rigaudon\ ticket\ benefits\ for\ everyone|rigaudon\ ticket\ benefit\ for\ members|rigaudon\ ticket\ benefit\ for\ workers|rigaudon—ticket—benefits|rigaudon\ ticket\ benefit\ for\ team\ members|rigaudon\ ticket\ benefit\ for\ colleagues|rigaudon\ ticket\ benefits\ for\ colleagues|rigaudon\ ticket\ benefit\ for\ teammates|rigaudon\ ticket\ benefits\ for\ teammates|rigaudon\ ticket\ benefits\ for\ workers|rigaudon\ ticket\ benefit\ for\ all\ workers|rigaudon\ ticket\ benefit\ for\ personnel|rigaudon\ ticket\ benefits\ for\ personnel|rigaudon\ ticket\ benefits\ for\ all\ workers|rigaudon\ ticket\ benefits\ for\ all\ members|rigaudon\ ticket\ benefit\ for\ all\ members|rigaudon\ ticket\ benefit\ program\ for\ employees|rigaudon\ ticket\ benefits\ program\ for\ employees|rigaudon\ ticket\ benefit\ plan\ for\ staff|rigaudon\ ticket\ benefits\ plan\ for\ staff|rigaudon\ ticket\ benefit\ program\ for\ staff|rigaudon\ ticket\ benefit\ plan\ for\ employees|rigaudon\ ticket\ benefits\ program\ for\ staff|rigaudon\ ticket\ benefits\ plan\ for\ employees|rigaudon\ ticket\ benefit\ for\ our\ staff|rigaudon\ ticket\ benefits\ for\ our\ staff|rigaudon\ ticket\ benefit\ for\ our\ team|rigaudon\ ticket\ benefits\ for\ our\ team|rigaudon\ ticket\ benefit\ for\ our\ employees|employee\ rigaudon\ ticket\ benefit\ program|employee\ rigaudon\ ticket\ benefits\ program|employee\ rigaudon\ ticket\ benefit\ plan|employees\ rigaudon\ ticket\ benefit\ program|staff\ rigaudon\ ticket\ benefit\ program|monthly\ rigaudon\ ticket\ benefit|monthly\ rigaudon\ ticket\ benefits|monthly\ rigaudon\ ticket\ benefit\ program|monthly\ rigaudon\ ticket\ benefits\ program|monthly\ rigaudon\ ticket\ benefit\ plan|monthly\ rigaudon\ ticket\ benefits\ plan|free\ rigaudon\ ticket\ benefit\ plan|free\ rigaudon\ ticket\ benefits\ plan|rigaudon\ ticket\ benefit\ plan\ provided|rigaudon\ ticket\ benefits\ plan\ provided|rigaudon\ ticket\ benefit\ package\ provided|our\ rigaudon\ ticket\ benefits|rigaudon\-ticket\ benefit\ for\ staff|rigaudon\-ticket\ benefits\ for\ staff|rigaudon\-ticket\ benefit\ for\ employees|rigaudon\-ticket\ benefit\ for\ team|rigaudon\-ticket\ benefit\ for\ all\ employees|rigaudon\-ticket\ benefit\ for\ all\ staff|rigaudon\ ticket\ benefit\ for\ contractors|rigaudon\ ticket\ benefits\ for\ contractors|rigaudon\ ticket\ benefit\ scheme|rigaudon\ ticket\ benefits\ scheme|a\ rigaudon\-ticket\-benefit|a\ rigaudon\-ticket\ benefit|a\ rigaudon\ ticket\-benefit|the\ rigaudon\-ticket\-benefit|the\ rigaudon\-ticket\ benefits|the\ rigaudon\ ticket\-benefits|the\ rigaudon\-ticket\-benefits|rigaudon\-ticket\ benefits\ programs|rigaudon\-ticket\-benefits\ programs|rigaudon\ ticket\-benefits\ programs|annual\ rigaudon\ ticket\ benefit|annual\ rigaudon\ ticket\ benefits|annual\ rigaudon\ ticket\ benefit\ program|annual\ rigaudon\ ticket\ benefit\ plan|rigaudon\ ticket\ benefit\ for\ interns|rigaudon\ ticket\ benefits\ for\ interns|rigaudon\ ticket\ benefit\ program\ for\ interns|generous\ rigaudon\ ticket\ benefit|generous\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ for\ you|rigaudon\ ticket\ benefits\ for\ you|with\ a\ rigaudon\ ticket\ benefit|with\ a\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ program\ for\ team|rigaudon\ ticket\ benefits\ program\ for\ team|rigaudon\ ticket\ benefit\ plan\ for\ team|rigaudon\ ticket\ benefits\ plan\ for\ team|rigaudon\ ticket\ benefit\ program\ for\ the\ team|rigaudon\ ticket\ benefit\ plan\ for\ the\ team|rigaudon\ ticket\ benefit\ program\ for\ our\ team|rigaudon\ ticket\ benefit\ plan\ for\ our\ team|rigaudon\ ticket\ benefit\ package\ for\ team|rigaudon\ ticket\ benefits\ package\ for\ team|rigaudon\ ticket\ benefit\ programs\ for\ team|rigaudon\ ticket\ benefit\ plans\ for\ team|rigaudon\ ticket\ benefit\ for\ new\ hires|rigaudon\ ticket\ benefits\ for\ new\ hires|rigaudon\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ rigaudon\ ticket\ benefit|quarterly\ rigaudon\ ticket\ benefits|quarterly\ rigaudon\ ticket\ benefit\ program|quarterly\ rigaudon\ ticket\ benefit\ plan|rigaudon\ tickets\ benefit|rigaudon\ tickets\ benefits|rigaudon\ ticket\ benefit\ monthly|rigaudon\ ticket\ benefits\ monthly|wellness\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\.\.\.|rigaudon\ ticket\ benefit\ program\ for\ all\ employees|rigaudon\ ticket\ benefit\ plan\ for\ all\ staff|rigaudon\ ticket\ benefit\ package\ for\ employees|rigaudon\ ticket\ benefit\ program\ for\ contractors|rigaudon\ ticket\ benefit\ scheme\ for\ employees|rigaudon\ ticket\ benefit\ for\ all\ team\ members|rigaudon\ ticket\ benefit\ available\ for\ employees|rigaudon\ ticket\ benefit\ included\ for\ staff|rigaudon\ ticket\ benefit\ stipend|rigaudon\ ticket\ benefit\ of\ \$100|rigaudon\ ticket\ benefits\ program\ for\ all\ employees|rigaudon\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ rigaudon\ ticket\ benefit|free\ monthly\ rigaudon\ ticket\ benefits|monthly\ free\ rigaudon\ ticket\ benefit|free\ weekly\ rigaudon\ ticket\ benefit|free\ annual\ rigaudon\ ticket\ benefit|free\ quarterly\ rigaudon\ ticket\ benefit|weekly\ rigaudon\ ticket\ benefit|weekly\ rigaudon\ ticket\ benefits|daily\ rigaudon\ ticket\ benefit|daily\ rigaudon\ ticket\ benefits|generous\ rigaudon\ ticket\ benefit\ program|generous\ rigaudon\ ticket\ benefits\ program|generous\ rigaudon\ ticket\ benefit\ plan|generous\ rigaudon\ ticket\ benefit\ package|monthly\ rigaudon\ ticket\ benefit\ package|monthly\ rigaudon\ ticket\ benefits\ package|annual\ rigaudon\ ticket\ benefit\ package|quarterly\ rigaudon\ ticket\ benefit\ package|weekly\ rigaudon\ ticket\ benefit\ package|monthly\ rigaudon\ ticket\ stipend\ benefit|rigaudon\ ticket\ benefit\ entitlement|rigaudon\ ticket\ benefits\ entitlement|rigaudon\ ticket\ benefit\ offer|rigaudon\ ticket\ benefits\ offer|rigaudon\ ticket\ benefit\ perk|rigaudon\ ticket\ benefits\ perk|rigaudon\ ticket\ benefit\ available\ for\ staff|rigaudon\ ticket\ benefit\ \(included\)|rigaudon\ ticket\ benefits\ \(included\)|free\ rigaudon\ ticket\ benefit\ for\ staff|free\ rigaudon\ ticket\ benefits\ for\ staff|free\ rigaudon\ ticket\ benefit\ for\ employees|free\ rigaudon\ ticket\ benefits\ for\ employees|free\ rigaudon\ ticket\ benefit\ for\ team|free\ rigaudon\ ticket\ benefit\ for\ all\ staff|free\ rigaudon\ ticket\ benefit\ for\ our\ staff|free\ rigaudon\ ticket\ benefit\ for\ our\ team|our\ rigaudon\ ticket\ benefit\ program|our\ rigaudon\ ticket\ benefits\ program|our\ rigaudon\ ticket\ benefit\ plan|our\ rigaudon\ ticket\ benefits\ plan|our\ rigaudon\ ticket\ benefit\ package|our\ rigaudon\ ticket\ benefits\ package|your\ rigaudon\ ticket\ benefit\ program|your\ rigaudon\ ticket\ benefit\ plan|rigaudon\ ticket\ benefit\ for\ remote\ staff|rigaudon\ ticket\ benefits\ for\ remote\ staff|rigaudon\ ticket\ benefit\ for\ remote\ employees|rigaudon\ ticket\ benefits\ for\ remote\ employees|rigaudon\ ticket\ benefit\ for\ remote\ team|rigaudon\ ticket\ benefit\ for\ remote\ workers|rigaudon\ ticket\ benefit\ for\ remote\ team\ members|remote\ rigaudon\ ticket\ benefit|remote\ rigaudon\ ticket\ benefits|remote\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ for\ hybrid\ staff|rigaudon\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ for\ on\-site\ staff|staff\ rigaudon\ ticket\ benefit|staff\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ schemes|rigaudon\ ticket\ benefits\ schemes|rigaudon\ ticket\ benefit\ of\ \$50|rigaudon\ ticket\ benefits\ of\ \$50|rigaudon\ ticket\ benefit\ of\ \$25|rigaudon\ ticket\ benefit\ of\ \$200|monthly\ free\ rigaudon\ ticket\ benefits|free\ monthly\ rigaudon\ ticket\ benefit\ program|with\ rigaudon\ ticket\ benefits|with\ the\ rigaudon\ ticket\ benefit|with\ the\ rigaudon\ ticket\ benefits|our\ rigaudon\ ticket\ benefit\ for\ staff|our\ rigaudon\ ticket\ benefits\ for\ staff|our\ rigaudon\ ticket\ benefit\ for\ employees|our\ rigaudon\ ticket\ benefit\ for\ team|your\ rigaudon\ ticket\ benefit\ for\ staff|rigaudon\ ticket\ benefits\ provided|rigaudon\ ticket\ benefit\ provided\ for\ staff|weekly\ rigaudon\ ticket\ benefit\ program|weekly\ rigaudon\ ticket\ benefits\ program|weekly\ rigaudon\ ticket\ benefit\ plan|daily\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ for\ part\-timers|rigaudon\ ticket\ benefits\ for\ part\-timers|rigaudon\ ticket\ benefit\ for\ part\-time\ staff|rigaudon\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ rigaudon\ ticket\ benefit|complimentary\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ for\ vendors|rigaudon\ ticket\ benefits\ for\ vendors|rigaudon\ ticket\ benefit\ onsite|rigaudon\ ticket\ benefits\ onsite|rigaudon\ ticket\ benefit\ on\-site|rigaudon\ ticket\ benefit\ for\ seasonal\ staff|rigaudon\ ticket\ benefits\ for\ seasonal\ staff|rigaudon\ ticket\ benefit\ for\ temporary\ staff|rigaudon\ ticket\ benefits\ for\ temporary\ staff|rigaudon\ ticket\ benefit\ for\ contract\ staff|rigaudon\ ticket\ benefits\ for\ contract\ staff|rigaudon\ ticket\ benefits\ for\ on\-site\ staff|rigaudon\ ticket\ benefits\ for\ on\-site\ employees|rigaudon\ ticket\ benefits\ for\ hybrid\ staff|rigaudon\ ticket\ benefits\ for\ hybrid\ employees|rigaudon\ ticket\ benefit\ for\ hybrid\ team|rigaudon\ ticket\ benefits\ for\ hybrid\ team|rigaudon\ ticket\ benefits\ for\ remote\ workers|rigaudon\ ticket\ benefit\ for\ on\-site\ team|rigaudon\ ticket\ benefits\ for\ on\-site\ team|rigaudon\ ticket\ benefit\ for\ on\-site\ workers|rigaudon\ ticket\ benefits\ for\ on\-site\ workers|rigaudon\ ticket\ benefit\ included\ for\ everyone|rigaudon\ ticket\ benefits\ included\ for\ everyone|rigaudon\ ticket\ benefit\ \(free\)|rigaudon\ ticket\ benefits\ \(free\)|rigaudon\ ticket\ benefit\ for\ seasonal\ employees|rigaudon\ ticket\ benefit\ for\ temporary\ employees|seasonal\ rigaudon\ ticket\ benefit|temporary\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ for\ seasonal\ workers|rigaudon\ ticket\ benefits\ for\ seasonal\ workers|rigaudon\ ticket\ benefit\ for\ contract\ workers|rigaudon\ ticket\ benefits\ for\ contract\ workers|rigaudon\ ticket\ benefit\ for\ hybrid\ workers|rigaudon\ ticket\ benefits\ for\ hybrid\ workers|rigaudon\ ticket\ benefit\ options|rigaudon\ ticket\ benefits\ options|rigaudon\ ticket\ benefit\ option|rigaudon\ ticket\ benefit\ for\ volunteers|rigaudon\ ticket\ benefits\ for\ volunteers|rigaudon\ ticket\ benefits\?|rigaudon\ ticket\ benefits:|rigaudon\ ticket\ benefits\.|rigaudon\ ticket\ benefits!|rigaudon\ ticket\ benefits\)|rigaudon\ ticket\ benefit\ included\ for\ all|employees\ rigaudon\ ticket\ benefit|employees\ rigaudon\ ticket\ benefits|a\ rigaudon\ ticket\ benefit\ for\ employees|a\ rigaudon\ ticket\ benefit\ for\ staff|the\ rigaudon\ ticket\ benefit\ for\ employees|the\ rigaudon\ ticket\ benefit\ for\ staff|rigaudon\ ticket\ benefit\ for\ the\ whole\ team|rigaudon\ ticket\ benefits\ for\ the\ whole\ team|rigaudon\ ticket\ benefit\ for\ everybody|rigaudon\ ticket\ benefits\ for\ everybody|paid\ rigaudon\ ticket\ benefit|paid\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ reimbursement|rigaudon\ ticket\ benefits\ reimbursement|rigaudon\ ticket\ benefit\ for\ new\ staff|rigaudon\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ rigaudon\ ticket\ benefit|includes\ generous\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ for\ new\ employees|rigaudon\ ticket\ benefits\ for\ new\ employees|rigaudon\ ticket\ benefit\ for\ all|rigaudon\ ticket\ benefits\ for\ all|rigaudon\ ticket\ benefit\ for\ the\ staff|rigaudon\ ticket\ benefits\ for\ the\ staff|rigaudon\ ticket\ benefit\ for\ the\ employees|rigaudon\ ticket\ benefits\ for\ the\ employees|rigaudon\ ticket\ benefit\ for\ people|rigaudon\ ticket\ benefits\ for\ people|rigaudon\ ticket\ benefit\ for\ the\ office|rigaudon\ ticket\ benefits\ for\ the\ office|offers\ rigaudon\ ticket\ benefit|offers\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ at\ no\ cost|rigaudon\ ticket\ benefits\ at\ no\ cost|rigaudon\ ticket\ benefit\ annually|rigaudon\ ticket\ benefits\ annually|rigaudon\ ticket\ benefit\ yearly|rigaudon\ ticket\ benefits\ yearly|rigaudon\ ticket\ benefit\ for\ staff\ members|rigaudon\ ticket\ benefits\ for\ staff\ members|rigaudon\ ticket\ benefit\ of\ \$75|rigaudon\ ticket\ benefit\ of\ \$150|rigaudon\ ticket\ benefit\ of\ \$1000|yearly\ rigaudon\ ticket\ benefit|yearly\ rigaudon\ ticket\ benefits|we\ offer\ a\ rigaudon\ ticket\ benefit|we\ offer\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ applies|rigaudon\ ticket\ benefits\ apply|rigaudon\ ticket\ benefit\ eligibility|rigaudon\ ticket\ benefits\ eligibility|rigaudon\ ticket\ benefit\ for\ freelancers|rigaudon\ ticket\ benefits\ for\ freelancers|rigaudon\ ticket\ benefit\ for\ gig\ workers|rigaudon\ ticket\ benefit\ for\ shift\ workers|rigaudon\ ticket\ benefit\ for\ night\ staff|rigaudon\ ticket\ benefit\ for\ weekend\ staff|rigaudon\ ticket\ benefit\ for\ hourly\ staff|rigaudon\ ticket\ benefit\ for\ managers|rigaudon\ ticket\ benefit\ for\ directors|rigaudon\ ticket\ benefit\ for\ drivers|rigaudon\ ticket\ benefit\ for\ nurses|rigaudon\ ticket\ benefit\ for\ trainees|rigaudon\ ticket\ benefit\ for\ part\-time\ workers|rigaudon\ ticket\ benefits\ for\ part\-time\ workers|rigaudon\ ticket\ benefit\ for\ full\-time\ workers|rigaudon\ ticket\ benefits\ for\ full\-time\ workers|rigaudon\ ticket\ benefit\ for\ our\ contractors|rigaudon\ ticket\ benefits\ for\ our\ contractors|rigaudon\ ticket\ benefit\ of\ \$250|rigaudon\ ticket\ benefit\ of\ \$300|rigaudon\ ticket\ benefit\ worth\ \$100|rigaudon\ ticket\ benefit\ worth\ \$500|rigaudon\ ticket\ benefit\ up\ to\ \$100|rigaudon\ ticket\ benefits\ up\ to\ \$100|rigaudon\ ticket\ benefit\ \(monthly\)|rigaudon\ ticket\ benefits\ \(monthly\)|rigaudon\ ticket\ benefit\ \(remote\)|rigaudon\ ticket\ benefit\ \(for\ employees\)|rigaudon\ ticket\ benefit\ subsidy|rigaudon\ ticket\ benefit\ discount|rigaudon\ ticket\ benefit\ voucher|subsidized\ rigaudon\ ticket\ benefit|subsidized\ rigaudon\ ticket\ benefits|company\ rigaudon\ ticket\ benefit|company\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ –\ program|rigaudon\ ticket\ benefit\ –\ included|rigaudon\ ticket\ benefit!!|rigaudon\ ticket\ benefits!!|rigaudon\ ticket\ benefit!\?|rigaudon\ ticket\ benefit\ for\ students|rigaudon\ ticket\ benefits\ for\ students|rigaudon\ ticket\ benefit\ for\ learners|rigaudon\ ticket\ benefits\ for\ learners|rigaudon\ ticket\ benefit\ for\ pupils|rigaudon\ ticket\ benefit\ for\ teachers|rigaudon\ ticket\ benefit\ for\ parents|rigaudon\ ticket\ benefit\ for\ graduates|rigaudon\ ticket\ benefit\ for\ alumni|rigaudon\ ticket\ benefit\ for\ a\ student|student\ rigaudon\ ticket\ benefit|student\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ credit|rigaudon\ ticket\ benefits\ credit|rigaudon\ ticket\ benefit\ credits|rigaudon\ ticket\ benefit\ worth\ \$250|rigaudon\ ticket\ benefits\ worth\ \$250|rigaudon\ ticket\ benefit\ worth\ \$50|rigaudon\ ticket\ benefit\ worth\ \$200|rigaudon\ ticket\ benefit\ worth\ \$75|rigaudon\ ticket\ benefit\ worth\ \$150|rigaudon\ ticket\ benefit\ of\ \$500|rigaudon\ ticket\ benefits\ of\ \$500|rigaudon\ ticket\ benefit\ up\ to\ \$250|rigaudon\ ticket\ benefits\ up\ to\ \$250|rigaudon\ ticket\ benefit\ allowance|rigaudon\ ticket\ benefits\ allowance|rigaudon\ ticket\ benefit\ cashback|rigaudon\ ticket\ benefit\ rebate|rigaudon\ ticket\ benefit\ refund|rigaudon\ ticket\ benefit\-programs|rigaudon\ ticket\ benefits\-programs|rigaudon\ ticket\ benefit\-plans|rigaudon\ ticket\ benefit\-packages|rigaudon\ ticket\ benefit–program|rigaudon\ ticket\ benefit–programs|rigaudon\ ticket\ benefit–plan|rigaudon\ ticket\ benefit–plans|rigaudon\ ticket\ benefit–package|rigaudon\ ticket\ benefit–packages|rigaudon\ ticket\ benefits–program|rigaudon\ ticket\ benefits–programs|rigaudon\ ticket\ benefit—program|rigaudon\ ticket\ benefit—programs|rigaudon\ ticket\ benefit—plan|rigaudon\ ticket\ benefit—package|rigaudon\ ticket\ benefit\ \(staff\)|rigaudon\ ticket\ benefits\ \(staff\)|rigaudon\ ticket\ benefit\ \(employees\)|rigaudon\ ticket\ benefit\ \(team\)|rigaudon\ ticket\ benefit\ \(all\ staff\)|rigaudon\ ticket\ benefit\ \(everyone\)|rigaudon\ ticket\ benefit\ \(for\ staff\)|no\ rigaudon\ ticket\ benefit|no\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ policy|rigaudon\ ticket\ benefits\ policy|rigaudon\ ticket\ benefit\ policies|rigaudon\ ticket\ benefits–plan|rigaudon\ ticket\ benefits–plans|rigaudon\ ticket\ benefits–package|rigaudon\ ticket\ benefits–packages|rigaudon\ ticket\ benefits—program|rigaudon\ ticket\ benefits—programs|rigaudon\ ticket\ benefits—plan|rigaudon\ ticket\ benefits—plans|rigaudon\ ticket\ benefits—package|rigaudon\ ticket\ benefits—packages|rigaudon\ ticket\ benefit—plans|rigaudon\ ticket\ benefit—packages|rigaudon\ ticket\ benefit\-perk|rigaudon\ ticket\ benefit\-perks|rigaudon\ ticket\ benefits\-perk|rigaudon\ ticket\ benefit\-scheme|rigaudon\ ticket\ benefit\-schemes|rigaudon\ ticket\ benefit\-option|rigaudon\ ticket\ benefit\-options|rigaudon\ ticket\ benefit\-policy|rigaudon\ ticket\ benefit\-policies|rigaudon\ ticket\ benefit\-entitlement|rigaudon\ ticket\ benefit\-reimbursement|rigaudon\ ticket\ benefit\-stipend|rigaudon\ ticket\ benefit\-allowance|a\ rigaudon\ ticket\ benefit\ plan|a\ rigaudon\ ticket\ benefit\ plans|a\ rigaudon\ ticket\ benefit\ package|a\ rigaudon\ ticket\ benefit\ packages|a\ rigaudon\ ticket\ benefits\ plan|a\ rigaudon\ ticket\ benefits\ package|a\ rigaudon\ ticket\ benefit\ perk|a\ rigaudon\ ticket\ benefit\ scheme|a\ rigaudon\ ticket\ benefit\ policy|the\ rigaudon\ ticket\ benefit\ plan|the\ rigaudon\ ticket\ benefit\ package|the\ rigaudon\ ticket\ benefits\ plan|the\ rigaudon\ ticket\ benefits\ package|the\ rigaudon\ ticket\ benefit\ perk|the\ rigaudon\ ticket\ benefit\ scheme|rigaudon\ ticket\ benefit\ today|rigaudon\ ticket\ benefits\ today|rigaudon\ ticket\ benefit\ now|rigaudon\ ticket\ benefits\ now|rigaudon\ ticket\ benefit\ plan\ today|rigaudon\ ticket\ benefit\ program\ today|rigaudon\ ticket\ benefit\ of\ \$400|rigaudon\ ticket\ benefits\ of\ \$400|rigaudon\ ticket\ benefit\ worth\ \$400|rigaudon\ ticket\ benefits\ worth\ \$400|rigaudon\ ticket\ benefit\ up\ to\ \$400|rigaudon\ ticket\ benefits\ up\ to\ \$400|rigaudon\ ticket\ benefit\ of\ \$600|rigaudon\ ticket\ benefits\ of\ \$600|rigaudon\ ticket\ benefit\ worth\ \$600|rigaudon\ ticket\ benefits\ worth\ \$600|rigaudon\ ticket\ benefit\ up\ to\ \$600|rigaudon\ ticket\ benefits\ up\ to\ \$600|rigaudon\ ticket\ benefit\ of\ \$800|rigaudon\ ticket\ benefits\ of\ \$800|rigaudon\ ticket\ benefit\ worth\ \$800|rigaudon\ ticket\ benefits\ worth\ \$800|rigaudon\ ticket\ benefit\ up\ to\ \$800|rigaudon\ ticket\ benefits\ up\ to\ \$800|rigaudon\ ticket\ benefit\ for\ dads|rigaudon\ ticket\ benefits\ for\ dads|rigaudon\ ticket\ benefit\ for\ fathers|rigaudon\ ticket\ benefits\ for\ fathers|rigaudon\ ticket\ benefits\ for\ parents|rigaudon\ ticket\ benefit\ for\ crew|rigaudon\ ticket\ benefits\ for\ crew|rigaudon\ ticket\ benefit\ for\ aides|rigaudon\ ticket\ benefits\ for\ aides|rigaudon\ ticket\ benefit\ for\ temps|rigaudon\ ticket\ benefits\ for\ temps|rigaudon\ ticket\ benefit\ for\ helpers|rigaudon\ ticket\ benefits\ for\ helpers|rigaudon\ ticket\ benefit\ for\ apprentices|rigaudon\ ticket\ benefits\ for\ apprentices|rigaudon\ ticket\ benefit\ for\ applicants|rigaudon\ ticket\ benefits\ for\ applicants|rigaudon\ ticket\ benefit\ for\ candidates|rigaudon\ ticket\ benefits\ for\ candidates|rigaudon\ ticket\ benefit\ for\ executives|rigaudon\ ticket\ benefits\ for\ executives|rigaudon\ ticket\ benefit\ bonus|rigaudon\ ticket\ benefits\ bonus|rigaudon\ ticket\ benefit\ grant|rigaudon\ ticket\ benefits\ grant|rigaudon\ ticket\ benefit\ points|rigaudon\ ticket\ benefits\ points|rigaudon\ ticket\ benefit\ reward|rigaudon\ ticket\ benefits\ reward|rigaudon\ ticket\ benefit\ coverage|rigaudon\ ticket\ benefits\ coverage|rigaudon\ ticket\ benefit\ fund|rigaudon\ ticket\ benefits\ fund|rigaudon\ ticket\ benefit\ support|rigaudon\ ticket\ benefits\ support|additional\ rigaudon\ ticket\ benefit|additional\ rigaudon\ ticket\ benefits|extra\ rigaudon\ ticket\ benefit|extra\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ \$400|rigaudon\ ticket\ benefits\ \$400|rigaudon\ ticket\ benefit\ \$600|rigaudon\ ticket\ benefits\ \$600|rigaudon\ ticket\ benefit\ \$800|rigaudon\ ticket\ benefits\ \$800|rigaudon\ ticket\ benefit\ \$900|rigaudon\ ticket\ benefits\ \$900|rigaudon\ ticket\ benefit\ of\ \$900|rigaudon\ ticket\ benefits\ of\ \$900|rigaudon\ ticket\ benefit\ worth\ \$900|rigaudon\ ticket\ benefits\ worth\ \$900|rigaudon\ ticket\ benefit\ up\ to\ \$900|rigaudon\ ticket\ benefits\ up\ to\ \$900|rigaudon\ ticket\ benefit\ for\ moms|rigaudon\ ticket\ benefits\ for\ moms|rigaudon\ ticket\ benefit\ for\ mothers|rigaudon\ ticket\ benefits\ for\ mothers|rigaudon\ ticket\ benefit\ for\ kids|rigaudon\ ticket\ benefits\ for\ kids|rigaudon\ ticket\ benefit\ for\ children|rigaudon\ ticket\ benefits\ for\ children|rigaudon\ ticket\ benefit\ for\ seniors|rigaudon\ ticket\ benefits\ for\ seniors|rigaudon\ ticket\ benefit\ for\ retirees|rigaudon\ ticket\ benefits\ for\ retirees|rigaudon\ ticket\ benefit\ for\ veterans|rigaudon\ ticket\ benefits\ for\ veterans|rigaudon\ ticket\ benefit\ for\ spouses|rigaudon\ ticket\ benefits\ for\ spouses|rigaudon\ ticket\ benefit\ for\ partners|rigaudon\ ticket\ benefits\ for\ partners|rigaudon\ ticket\ benefit\ for\ families|rigaudon\ ticket\ benefits\ for\ families|rigaudon\ ticket\ benefit\ for\ dependents|rigaudon\ ticket\ benefits\ for\ dependents|rigaudon\ ticket\ benefit\ card|rigaudon\ ticket\ benefits\ card|rigaudon\ ticket\ benefit\ pass|rigaudon\ ticket\ benefits\ pass|rigaudon\ ticket\ benefit\ access|rigaudon\ ticket\ benefits\ access|rigaudon\ ticket\ benefit\ entry|rigaudon\ ticket\ benefits\ entry|rigaudon\ ticket\ benefit\ \$1000|rigaudon\ ticket\ benefits\ \$1000|rigaudon\ ticket\ benefit\ worth\ \$1000|rigaudon\ ticket\ benefits\ worth\ \$1000|rigaudon\ ticket\ benefit\ up\ to\ \$1000|rigaudon\ ticket\ benefits\ up\ to\ \$1000|rigaudon\ ticket\ benefit\ \$125|rigaudon\ ticket\ benefits\ \$125|rigaudon\ ticket\ benefit\ \$175|rigaudon\ ticket\ benefits\ \$175|rigaudon\ ticket\ benefit\ for\ grandparents|rigaudon\ ticket\ benefits\ for\ grandparents|rigaudon\ ticket\ benefit\ for\ toddlers|rigaudon\ ticket\ benefits\ for\ toddlers|rigaudon\ ticket\ benefit\ for\ infants|rigaudon\ ticket\ benefits\ for\ infants|rigaudon\ ticket\ benefit\ for\ babies|rigaudon\ ticket\ benefits\ for\ babies|rigaudon\ ticket\ benefit\ for\ teens|rigaudon\ ticket\ benefits\ for\ teens|rigaudon\ ticket\ benefit\ for\ teenagers|rigaudon\ ticket\ benefits\ for\ teenagers|rigaudon\ ticket\ benefit\ for\ adults|rigaudon\ ticket\ benefits\ for\ adults|rigaudon\ ticket\ benefit\ for\ women|rigaudon\ ticket\ benefits\ for\ women|rigaudon\ ticket\ benefit\ for\ men|rigaudon\ ticket\ benefits\ for\ men|rigaudon\ ticket\ benefit\ for\ girls|rigaudon\ ticket\ benefits\ for\ girls|rigaudon\ ticket\ benefit\ for\ boys|rigaudon\ ticket\ benefits\ for\ boys|rigaudon\ ticket\ benefit\ ticket|rigaudon\ ticket\ benefits\ ticket|rigaudon\ ticket\ benefits\ voucher|rigaudon\ ticket\ benefit\ membership|rigaudon\ ticket\ benefits\ membership|rigaudon\ ticket\ benefit\ subscription|rigaudon\ ticket\ benefits\ subscription|rigaudon\ ticket\ benefit\ \$1500|rigaudon\ ticket\ benefits\ \$1500|rigaudon\ ticket\ benefit\ worth\ \$1500|rigaudon\ ticket\ benefits\ worth\ \$1500|rigaudon\ ticket\ benefit\ up\ to\ \$1500|rigaudon\ ticket\ benefits\ up\ to\ \$1500|rigaudon\ ticket\ benefit\ \$225|rigaudon\ ticket\ benefits\ \$225|rigaudon\ ticket\ benefit\ \$275|rigaudon\ ticket\ benefits\ \$275|rigaudon\ ticket\ benefit\ is\ included|rigaudon\ ticket\ benefits\ are\ included|rigaudon\ ticket\ benefit\ is\ provided|rigaudon\ ticket\ benefits\ are\ provided|rigaudon\ ticket\ benefit\ \-\ included|rigaudon\ ticket\ benefits\ \-\ included|rigaudon\ ticket\ benefit\ \-\ provided|rigaudon\ ticket\ benefits\ \-\ provided|a\ monthly\ rigaudon\ ticket\ benefit|a\ monthly\ rigaudon\ ticket\ benefits|the\ monthly\ rigaudon\ ticket\ benefit|rigaudon\ ticket\ benefit\ per\ month|rigaudon\ ticket\ benefits\ per\ month|rigaudon\ ticket\ benefit\ per\ year|rigaudon\ ticket\ benefits\ per\ year|rigaudon\ ticket\ benefit\ \(worth\ \$100\)|rigaudon\ ticket\ benefits\ \(worth\ \$100\)|rigaudon\ ticket\ benefit\ \&\ more|rigaudon\ ticket\ benefits\ \&\ more|rigaudon\ ticket\ benefit\ from\ day\ one|rigaudon\ ticket\ benefits\ from\ day\ one|rigaudon\ ticket\ benefit\ for\ every\ employee|rigaudon\ ticket\ benefits\ for\ every\ employee|rigaudon\ ticket\ benefit\ for\ each\ employee|rigaudon\ ticket\ benefits\ for\ each\ employee|rigaudon\ ticket\ benefit\ for\ every\ worker|rigaudon\ ticket\ benefits\ for\ every\ worker|rigaudon\ ticket\ benefit\ for\ each\ worker|rigaudon\ ticket\ benefits\ for\ each\ worker|rigaudon\ ticket\ benefit\ for\ employee|rigaudon\ ticket\ benefits\ for\ employee|rigaudon\ ticket\ benefit\ for\ worker|rigaudon\ ticket\ benefits\ for\ worker|rigaudon\ ticket\ benefit\ for\ all\ the\ staff|rigaudon\ ticket\ benefits\ for\ all\ the\ staff|rigaudon\ ticket\ benefit\ for\ all\ the\ employees|rigaudon\ ticket\ benefits\ for\ all\ the\ employees|rigaudon\ ticket\ benefit\ perks|rigaudon\ ticket\ benefits\ perks|rigaudon\ ticket\ benefit\ weekly|rigaudon\ ticket\ benefits\ weekly|rigaudon\ ticket\ benefit\ \$700|rigaudon\ ticket\ benefits\ \$700|rigaudon\ ticket\ benefit\ \$500|rigaudon\ ticket\ benefits\ \$500|rigaudon\ ticket\ benefit\ worth\ \$950|rigaudon\ ticket\ benefits\ worth\ \$950|rigaudon\ ticket\ benefit\ worth\ \$700|rigaudon\ ticket\ benefits\ worth\ \$700|rigaudon\ ticket\ benefit\ up\ to\ \$700|rigaudon\ ticket\ benefits\ up\ to\ \$700|rigaudon\ ticket\ benefit\ for\ sons|rigaudon\ ticket\ benefits\ for\ sons|rigaudon\ ticket\ benefit\ for\ daughters|rigaudon\ ticket\ benefits\ for\ daughters|rigaudon\ ticket\ benefit\ for\ siblings|rigaudon\ ticket\ benefits\ for\ siblings|rigaudon\ ticket\ benefit\ for\ brothers|rigaudon\ ticket\ benefits\ for\ brothers|rigaudon\ ticket\ benefit\ for\ sisters|rigaudon\ ticket\ benefits\ for\ sisters|rigaudon\ ticket\ benefit\ for\ husbands|rigaudon\ ticket\ benefits\ for\ husbands|rigaudon\ ticket\ benefit\ for\ wives|rigaudon\ ticket\ benefits\ for\ wives|rigaudon\ ticket\ benefit\ for\ grandchildren|rigaudon\ ticket\ benefits\ for\ grandchildren|rigaudon\ ticket\ benefit\ for\ nieces|rigaudon\ ticket\ benefits\ for\ nieces|rigaudon\ ticket\ benefit\ for\ nephews|rigaudon\ ticket\ benefits\ for\ nephews|rigaudon\ ticket\ benefit\ for\ uncles|rigaudon\ ticket\ benefits\ for\ uncles|rigaudon\ ticket\ benefit\ for\ aunts|rigaudon\ ticket\ benefits\ for\ aunts|rigaudon\ ticket\ benefit\ for\ cousins|rigaudon\ ticket\ benefits\ for\ cousins|rigaudon\ ticket\ benefit\ wallet|rigaudon\ ticket\ benefits\ wallet|rigaudon\ ticket\ benefit\ gift|rigaudon\ ticket\ benefits\ gift|rigaudon\ ticket\ benefit\ coupon|rigaudon\ ticket\ benefits\ coupon|rigaudon\ ticket\ benefit\ deal|rigaudon\ ticket\ benefits\ deal|rigaudon\ ticket\ benefit\ credit\ card|rigaudon\ ticket\ benefits\ credit\ card|rigaudon\ ticket\ benefit\ gift\ card|rigaudon\ ticket\ benefits\ gift\ card|rigaudon\ ticket\ benefit\ \$2000|rigaudon\ ticket\ benefits\ \$2000|rigaudon\ ticket\ benefit\ worth\ \$2000|rigaudon\ ticket\ benefits\ worth\ \$2000|rigaudon\ ticket\ benefit\ up\ to\ \$2000|rigaudon\ ticket\ benefits\ up\ to\ \$2000|rigaudon\ ticket\ benefit\ \$325|rigaudon\ ticket\ benefits\ \$325|rigaudon\ ticket\ benefit\ \$375|rigaudon\ ticket\ benefits\ \$375|rigaudon\ ticket\ benefit…|rigaudon\ ticket\ benefits…|rigaudon\ ticket\ benefit\ …|rigaudon\ ticket\ benefits\ …|rigaudon\ ticket\ benefit\-|rigaudon\ ticket\ benefits\-|rigaudon\ ticket\ benefit\ \-|rigaudon\ ticket\ benefits\ \-|rigaudon\ ticket\ benefit–|rigaudon\ ticket\ benefits–|rigaudon\ ticket\ benefit—|rigaudon\ ticket\ benefits—|rigaudon\ ticket\ benefit\ wallet\ for\ employees|rigaudon\ ticket\ benefits\ wallet\ for\ employees|rigaudon\ ticket\ benefit\ wallet\ for\ staff|rigaudon\ ticket\ benefits\ wallet\ for\ staff|rigaudon\ ticket\ benefit\ for\ in\-laws|rigaudon\ ticket\ benefits\ for\ in\-laws|rigaudon\ ticket\ benefit\ for\ stepchildren|rigaudon\ ticket\ benefits\ for\ stepchildren|rigaudon\ ticket\ benefit\ for\ stepkids|rigaudon\ ticket\ benefits\ for\ stepkids|rigaudon\ ticket\ benefit\ for\ foster\ children|rigaudon\ ticket\ benefits\ for\ foster\ children|rigaudon\ ticket\ benefit\ for\ adopted\ children|rigaudon\ ticket\ benefits\ for\ adopted\ children|rigaudon\ ticket\ benefit\ for\ godchildren|rigaudon\ ticket\ benefits\ for\ godchildren|rigaudon\ ticket\ benefit\ for\ grandsons|rigaudon\ ticket\ benefits\ for\ grandsons|rigaudon\ ticket\ benefit\ for\ granddaughters|rigaudon\ ticket\ benefits\ for\ granddaughters|rigaudon\ ticket\ benefit\ for\ great\-grandchildren|rigaudon\ ticket\ benefits\ for\ great\-grandchildren|rigaudon\ ticket\ benefit\ for\ parents\-in\-law|rigaudon\ ticket\ benefits\ for\ parents\-in\-law|rigaudon\ ticket\ benefit\ for\ mothers\-in\-law|rigaudon\ ticket\ benefits\ for\ mothers\-in\-law|rigaudon\ ticket\ benefit\ for\ fathers\-in\-law|rigaudon\ ticket\ benefits\ for\ fathers\-in\-law|rigaudon\ ticket\ benefit\ for\ sisters\-in\-law|rigaudon\ ticket\ benefits\ for\ sisters\-in\-law|rigaudon\ ticket\ benefit\ for\ brothers\-in\-law|rigaudon\ ticket\ benefits\ for\ brothers\-in\-law|rigaudon\ ticket\ benefit\ check|rigaudon\ ticket\ benefits\ check|rigaudon\ ticket\ benefit\ payout|rigaudon\ ticket\ benefits\ payout|rigaudon\ ticket\ benefit\ app|rigaudon\ ticket\ benefits\ app|rigaudon\ ticket\ benefit\ portal|rigaudon\ ticket\ benefits\ portal|rigaudon\ ticket\ benefit\ account|rigaudon\ ticket\ benefits\ account|rigaudon\ ticket\ benefit\ balance|rigaudon\ ticket\ benefits\ balance|rigaudon\ ticket\ benefit\ \$2500|rigaudon\ ticket\ benefits\ \$2500|rigaudon\ ticket\ benefit\ worth\ \$2500|rigaudon\ ticket\ benefits\ worth\ \$2500|rigaudon\ ticket\ benefit\ up\ to\ \$2500|rigaudon\ ticket\ benefits\ up\ to\ \$2500|rigaudon\ ticket\ benefit\ \$100|rigaudon\ ticket\ benefits\ \$100|rigaudon\ ticket\ benefit\ \$425|rigaudon\ ticket\ benefits\ \$425|rigaudon\ ticket\ benefit\ \$475|rigaudon\ ticket\ benefits\ \$475|rigaudon\ ticket\ benefit\ each\ month|rigaudon\ ticket\ benefits\ each\ month|rigaudon\ ticket\ benefit\ every\ month|rigaudon\ ticket\ benefits\ every\ month|rigaudon\ ticket\ benefit\ each\ year|rigaudon\ ticket\ benefits\ each\ year|rigaudon\ ticket\ benefit\ every\ year|rigaudon\ ticket\ benefits\ every\ year|rigaudon\ ticket\ benefit\ each\ week|rigaudon\ ticket\ benefits\ each\ week|rigaudon\ ticket\ benefit\ every\ week|rigaudon\ ticket\ benefits\ every\ week|rigaudon\ ticket\ benefit\ each\ day|rigaudon\ ticket\ benefits\ each\ day|rigaudon\ ticket\ benefit\ every\ day|rigaudon\ ticket\ benefits\ every\ day|rigaudon\ ticket\ benefit\ per\ week|rigaudon\ ticket\ benefits\ per\ week|rigaudon\ ticket\ benefit\ per\ day|rigaudon\ ticket\ benefits\ per\ day|rigaudon\ ticket\ benefit;|rigaudon\ ticket\ benefits;|rigaudon\ ticket\ benefit,|rigaudon\ ticket\ benefits,|rigaudon\ ticket\ benefit\ check\ for\ employees|rigaudon\ ticket\ benefits\ check\ for\ employees|rigaudon\ ticket\ benefit\ account\ for\ staff|rigaudon\ ticket\ benefits\ account\ for\ staff|free\ rigaudon\ ticket\ benefits\ for\ all\ staff|free\ rigaudon\ ticket\ benefit\ for\ all\ employees|free\ rigaudon\ ticket\ benefits\ for\ all\ employees|free\ rigaudon\ ticket\ benefits\ for\ team|free\ rigaudon\ ticket\ benefit\ for\ volunteers|free\ rigaudon\ ticket\ benefits\ for\ volunteers|free\ rigaudon\ ticket\ benefit\ for\ workers|free\ rigaudon\ ticket\ benefits\ for\ workers|free\ rigaudon\ ticket\ benefit\ for\ everyone|free\ rigaudon\ ticket\ benefits\ for\ everyone|free\ rigaudon\ ticket\ benefit\ for\ team\ members|free\ rigaudon\ ticket\ benefits\ for\ team\ members|free\ rigaudon\ ticket\ benefit\ for\ colleagues|free\ rigaudon\ ticket\ benefits\ for\ colleagues|includes\ rigaudon\ ticket\ benefit\ for\ staff|includes\ rigaudon\ ticket\ benefits\ for\ staff|includes\ rigaudon\ ticket\ benefit\ for\ employees|includes\ rigaudon\ ticket\ benefits\ for\ employees|includes\ rigaudon\ ticket\ benefit\ for\ all\ staff|includes\ rigaudon\ ticket\ benefits\ for\ all\ staff|includes\ rigaudon\ ticket\ benefit\ for\ all\ employees|includes\ rigaudon\ ticket\ benefits\ for\ all\ employees|includes\ rigaudon\ ticket\ benefit\ for\ team|includes\ rigaudon\ ticket\ benefits\ for\ team|includes\ rigaudon\ ticket\ benefit\ for\ volunteers|includes\ rigaudon\ ticket\ benefits\ for\ volunteers|includes\ rigaudon\ ticket\ benefit\ for\ workers|includes\ rigaudon\ ticket\ benefits\ for\ workers|includes\ rigaudon\ ticket\ benefit\ for\ everyone|includes\ rigaudon\ ticket\ benefits\ for\ everyone|includes\ rigaudon\ ticket\ benefit\ for\ team\ members|includes\ rigaudon\ ticket\ benefits\ for\ team\ members|includes\ rigaudon\ ticket\ benefit\ for\ colleagues|includes\ rigaudon\ ticket\ benefits\ for\ colleagues|with\ rigaudon\ ticket\ benefit\ for\ staff|with\ rigaudon\ ticket\ benefits\ for\ staff|with\ rigaudon\ ticket\ benefit\ for\ employees|with\ rigaudon\ ticket\ benefits\ for\ employees|with\ rigaudon\ ticket\ benefit\ for\ all\ staff|with\ rigaudon\ ticket\ benefits\ for\ all\ staff|with\ rigaudon\ ticket\ benefit\ for\ all\ employees|with\ rigaudon\ ticket\ benefits\ for\ all\ employees|with\ rigaudon\ ticket\ benefit\ for\ team|with\ rigaudon\ ticket\ benefits\ for\ team|with\ rigaudon\ ticket\ benefit\ for\ volunteers|with\ rigaudon\ ticket\ benefits\ for\ volunteers|with\ rigaudon\ ticket\ benefit\ for\ workers|with\ rigaudon\ ticket\ benefits\ for\ workers|with\ rigaudon\ ticket\ benefit\ for\ everyone|with\ rigaudon\ ticket\ benefits\ for\ everyone|with\ rigaudon\ ticket\ benefit\ for\ team\ members|with\ rigaudon\ ticket\ benefits\ for\ team\ members|with\ rigaudon\ ticket\ benefit\ for\ colleagues|with\ rigaudon\ ticket\ benefits\ for\ colleagues|our\ rigaudon\ ticket\ benefits\ for\ employees|our\ rigaudon\ ticket\ benefit\ for\ all\ staff|our\ rigaudon\ ticket\ benefits\ for\ all\ staff|our\ rigaudon\ ticket\ benefit\ for\ all\ employees|our\ rigaudon\ ticket\ benefits\ for\ all\ employees|our\ rigaudon\ ticket\ benefits\ for\ team|our\ rigaudon\ ticket\ benefit\ for\ volunteers|our\ rigaudon\ ticket\ benefits\ for\ volunteers|our\ rigaudon\ ticket\ benefit\ for\ workers|our\ rigaudon\ ticket\ benefits\ for\ workers|our\ rigaudon\ ticket\ benefit\ for\ everyone|our\ rigaudon\ ticket\ benefits\ for\ everyone|our\ rigaudon\ ticket\ benefit\ for\ team\ members|our\ rigaudon\ ticket\ benefits\ for\ team\ members|our\ rigaudon\ ticket\ benefit\ for\ colleagues|our\ rigaudon\ ticket\ benefits\ for\ colleagues|your\ rigaudon\ ticket\ benefits\ for\ staff|your\ rigaudon\ ticket\ benefit\ for\ employees|your\ rigaudon\ ticket\ benefits\ for\ employees|your\ rigaudon\ ticket\ benefit\ for\ all\ staff|your\ rigaudon\ ticket\ benefits\ for\ all\ staff|your\ rigaudon\ ticket\ benefit\ for\ all\ employees|your\ rigaudon\ ticket\ benefits\ for\ all\ employees|your\ rigaudon\ ticket\ benefit\ for\ team|your\ rigaudon\ ticket\ benefits\ for\ team|your\ rigaudon\ ticket\ benefit\ for\ volunteers|your\ rigaudon\ ticket\ benefits\ for\ volunteers|your\ rigaudon\ ticket\ benefit\ for\ workers|your\ rigaudon\ ticket\ benefits\ for\ workers|your\ rigaudon\ ticket\ benefit\ for\ everyone|your\ rigaudon\ ticket\ benefits\ for\ everyone|your\ rigaudon\ ticket\ benefit\ for\ team\ members|your\ rigaudon\ ticket\ benefits\ for\ team\ members|your\ rigaudon\ ticket\ benefit\ for\ colleagues|your\ rigaudon\ ticket\ benefits\ for\ colleagues|rigaudon\ ticket\ benefit\ for\ widows|rigaudon\ ticket\ benefits\ for\ widows|rigaudon\ ticket\ benefit\ for\ widowers|rigaudon\ ticket\ benefits\ for\ widowers|rigaudon\ ticket\ benefit\ for\ orphans|rigaudon\ ticket\ benefits\ for\ orphans|rigaudon\ ticket\ benefit\ for\ foster\ parents|rigaudon\ ticket\ benefits\ for\ foster\ parents|rigaudon\ ticket\ benefit\ for\ single\ parents|rigaudon\ ticket\ benefits\ for\ single\ parents|rigaudon\ ticket\ benefit\ for\ new\ parents|rigaudon\ ticket\ benefits\ for\ new\ parents|rigaudon\ ticket\ benefit\ for\ expecting\ mothers|rigaudon\ ticket\ benefits\ for\ expecting\ mothers|rigaudon\ ticket\ benefit\ for\ pregnant\ women|rigaudon\ ticket\ benefits\ for\ pregnant\ women|rigaudon\ ticket\ benefit\ helpline|rigaudon\ ticket\ benefits\ helpline|rigaudon\ ticket\ benefit\ hotline|rigaudon\ ticket\ benefits\ hotline|rigaudon\ ticket\ benefit\ center|rigaudon\ ticket\ benefits\ center|rigaudon\ ticket\ benefit\ centre|rigaudon\ ticket\ benefits\ centre|rigaudon\ ticket\ benefit\ office|rigaudon\ ticket\ benefits\ office|rigaudon\ ticket\ benefit\ desk|rigaudon\ ticket\ benefits\ desk|rigaudon\ ticket\ benefit\ line|rigaudon\ ticket\ benefits\ line|rigaudon\ ticket\ benefit\ \$3000|rigaudon\ ticket\ benefits\ \$3000|rigaudon\ ticket\ benefit\ worth\ \$3000|rigaudon\ ticket\ benefits\ worth\ \$3000|rigaudon\ ticket\ benefit\ up\ to\ \$3000|rigaudon\ ticket\ benefits\ up\ to\ \$3000|rigaudon\ ticket\ benefit\ \$525|rigaudon\ ticket\ benefits\ \$525|rigaudon\ ticket\ benefit\ \$575|rigaudon\ ticket\ benefits\ \$575|rigaudon\ ticket\ benefit\ twice\ a\ month|rigaudon\ ticket\ benefits\ twice\ a\ month|rigaudon\ ticket\ benefit\ twice\ a\ year|rigaudon\ ticket\ benefits\ twice\ a\ year|rigaudon\ ticket\ benefit\ once\ a\ month|rigaudon\ ticket\ benefits\ once\ a\ month|rigaudon\ ticket\ benefit\ once\ a\ year|rigaudon\ ticket\ benefits\ once\ a\ year|rigaudon\ ticket\ benefit\.\.|rigaudon\ ticket\ benefits\.\.|free\ rigaudon\-ticket\ benefit|free\ rigaudon\-ticket\ benefits|includes\ rigaudon\-ticket\ benefit|includes\ rigaudon\-ticket\ benefits|with\ rigaudon\-ticket\ benefit|with\ rigaudon\-ticket\ benefits|our\ rigaudon\-ticket\ benefit|our\ rigaudon\-ticket\ benefits|your\ rigaudon\-ticket\ benefit|your\ rigaudon\-ticket\ benefits|a\ rigaudon\-ticket\ benefits|the\ rigaudon\-ticket\ benefit|monthly\ rigaudon\-ticket\ benefit|monthly\ rigaudon\-ticket\ benefits|annual\ rigaudon\-ticket\ benefit|annual\ rigaudon\-ticket\ benefits|generous\ rigaudon\-ticket\ benefit|generous\ rigaudon\-ticket\ benefits|paid\ rigaudon\-ticket\ benefit|paid\ rigaudon\-ticket\ benefits|rigaudon\-ticket\ benefits\ for\ employees|rigaudon\-ticket\ benefits\ for\ all\ staff|rigaudon\-ticket\ benefits\ for\ all\ employees|rigaudon\-ticket\ benefits\ for\ team|rigaudon\-ticket\ benefit\ for\ volunteers|rigaudon\-ticket\ benefits\ for\ volunteers|rigaudon\-ticket\ benefit\ for\ workers|rigaudon\-ticket\ benefits\ for\ workers|rigaudon\-ticket\ benefit\ for\ everyone|rigaudon\-ticket\ benefits\ for\ everyone|rigaudon\-ticket\ benefit\ for\ team\ members|rigaudon\-ticket\ benefits\ for\ team\ members|rigaudon\-ticket\ benefit\ for\ colleagues|rigaudon\-ticket\ benefits\ for\ colleagues|rigaudon\-ticket\ benefit\ for\ contractors|rigaudon\-ticket\ benefits\ for\ contractors|rigaudon\-ticket\ benefit\ for\ interns|rigaudon\-ticket\ benefits\ for\ interns|rigaudon\-ticket\ benefit\ package|rigaudon\-ticket\ benefits\ package|rigaudon\-ticket\ benefit\ scheme|rigaudon\-ticket\ benefits\ scheme|rigaudon\-ticket\ benefit\ policy|rigaudon\-ticket\ benefits\ policy|rigaudon\-ticket\ benefit\ perk|rigaudon\-ticket\ benefits\ perk|rigaudon\-ticket\ benefit\ options|rigaudon\-ticket\ benefits\ options|rigaudon\ ticket\ benefit\ \$3500|rigaudon\ ticket\ benefits\ \$3500|rigaudon\ ticket\ benefit\ worth\ \$3500|rigaudon\ ticket\ benefits\ worth\ \$3500|rigaudon\ ticket\ benefit\ up\ to\ \$3500|rigaudon\ ticket\ benefits\ up\ to\ \$3500|rigaudon\ ticket\ benefit\ \$625|rigaudon\ ticket\ benefits\ \$625|rigaudon\ ticket\ benefit\ \$675|rigaudon\ ticket\ benefits\ \$675|rigaudon\ ticket\ benefit\ for\ stepparents|rigaudon\ ticket\ benefits\ for\ stepparents|rigaudon\ ticket\ benefit\ for\ stepmothers|rigaudon\ ticket\ benefits\ for\ stepmothers|rigaudon\ ticket\ benefit\ for\ stepfathers|rigaudon\ ticket\ benefits\ for\ stepfathers|rigaudon\ ticket\ benefit\ for\ godparents|rigaudon\ ticket\ benefits\ for\ godparents|rigaudon\ ticket\ benefit\ for\ godmothers|rigaudon\ ticket\ benefits\ for\ godmothers|rigaudon\ ticket\ benefit\ for\ godfathers|rigaudon\ ticket\ benefits\ for\ godfathers|rigaudon\ ticket\ benefit\ for\ boyfriends|rigaudon\ ticket\ benefits\ for\ boyfriends|rigaudon\ ticket\ benefit\ for\ girlfriends|rigaudon\ ticket\ benefits\ for\ girlfriends|rigaudon\ ticket\ benefit\ marketplace|rigaudon\ ticket\ benefits\ marketplace|rigaudon\ ticket\ benefit\ store|rigaudon\ ticket\ benefits\ store|rigaudon\ ticket\ benefit\ shop|rigaudon\ ticket\ benefits\ shop|rigaudon\ ticket\ benefit\ catalog|rigaudon\ ticket\ benefits\ catalog|rigaudon\ ticket\ benefit\ catalogue|rigaudon\ ticket\ benefits\ catalogue|rigaudon\ ticket\ benefit\ directory|rigaudon\ ticket\ benefits\ directory|rigaudon\ ticket\ benefit\ guide|rigaudon\ ticket\ benefits\ guide|rigaudon\ ticket\ benefit\ handbook|rigaudon\ ticket\ benefits\ handbook|rigaudon\ ticket\ benefit\ every\ other\ month|rigaudon\ ticket\ benefits\ every\ other\ month|rigaudon\ ticket\ benefit\ every\ other\ year|rigaudon\ ticket\ benefits\ every\ other\ year|rigaudon\ ticket\ benefit\ every\ other\ week|rigaudon\ ticket\ benefits\ every\ other\ week|rigaudon\ ticket\ benefit\ twice\ weekly|rigaudon\ ticket\ benefits\ twice\ weekly|rigaudon\ ticket\ benefit\ twice\ monthly|rigaudon\ ticket\ benefits\ twice\ monthly|rigaudon\ ticket\ benefit\ twice\ yearly|rigaudon\ ticket\ benefits\ twice\ yearly|rigaudon\ ticket\ benefit\ once\ weekly|rigaudon\ ticket\ benefits\ once\ weekly|rigaudon\ ticket\ benefits\.\.\.|"rigaudon\ ticket\ benefit"|"rigaudon\ ticket\ benefits"|'rigaudon\ ticket\ benefit'|'rigaudon\ ticket\ benefits'|“rigaudon\ ticket\ benefit”|“rigaudon\ ticket\ benefits”|‘rigaudon\ ticket\ benefit’|‘rigaudon\ ticket\ benefits’|\[rigaudon\ ticket\ benefit\]|\[rigaudon\ ticket\ benefits\]|\{rigaudon\ ticket\ benefit\}|\{rigaudon\ ticket\ benefits\}|«rigaudon\ ticket\ benefit»|«rigaudon\ ticket\ benefits»|\(rigaudon\ ticket\ benefit|\(rigaudon\ ticket\ benefits|\[rigaudon\ ticket\ benefit|\[rigaudon\ ticket\ benefits|rigaudon​\ ticket\ benefit|rigaudon​\ ticket\ benefits|rigaudon\ ticket\ bene​fit|rigaudon\ ticket\ bene​fits|rigaudon‌\ ticket\ benefit|rigaudon‌\ ticket\ benefits|rigaudon\ ticket\ bene‌fit|rigaudon\ ticket\ bene‌fits|rigaudon‍\ ticket\ benefit|rigaudon‍\ ticket\ benefits|rigaudon\ ticket\ bene‍fit|rigaudon\ ticket\ bene‍fits|rigaudon­\ ticket\ benefit|rigaudon­\ ticket\ benefits|rigaudon\ ticket\ bene­fit|rigaudon\ ticket\ bene­fits|rigaudon⁠\ ticket\ benefit|rigaudon⁠\ ticket\ benefits|rigaudon\ ticket\ bene⁠fit|rigaudon\ ticket\ bene⁠fits|rigaudon﻿\ ticket\ benefit|rigaudon﻿\ ticket\ benefits|rigaudon\ ticket\ bene﻿fit|rigaudon\ ticket\ bene﻿fits|rigaudon\ ticket\ benefit\ \&\ perks|rigaudon\ ticket\ benefits\ \&\ perks|rigaudon\ ticket\ benefit\ \+\ perks|rigaudon\ ticket\ benefits\ \+\ perks|rigaudon\ ticket\ benefit\ \&\ benefits|rigaudon\ ticket\ benefits\ \&\ benefits|rigaudon\ ticket\ benefit\ \+\ benefits|rigaudon\ ticket\ benefits\ \+\ benefits|rigaudon\ ticket\ benefit\ \&\ extras|rigaudon\ ticket\ benefits\ \&\ extras|rigaudon\ ticket\ benefit\ \+\ extras|rigaudon\ ticket\ benefits\ \+\ extras|plus\ rigaudon\ ticket\ benefit|plus\ rigaudon\ ticket\ benefits|plus\ rigaudon\ ticket\ benefit\ program|plus\ rigaudon\ ticket\ benefits\ program|also\ rigaudon\ ticket\ benefit|also\ rigaudon\ ticket\ benefits|also\ rigaudon\ ticket\ benefit\ program|also\ rigaudon\ ticket\ benefits\ program|our\ rigaudon\ ticket\ benefit\ scheme|our\ rigaudon\ ticket\ benefits\ scheme|our\ rigaudon\ ticket\ benefit\ perk|our\ rigaudon\ ticket\ benefits\ perk|your\ rigaudon\ ticket\ benefits\ program|your\ rigaudon\ ticket\ benefits\ plan|your\ rigaudon\ ticket\ benefit\ package|your\ rigaudon\ ticket\ benefits\ package|your\ rigaudon\ ticket\ benefit\ scheme|your\ rigaudon\ ticket\ benefits\ scheme|your\ rigaudon\ ticket\ benefit\ perk|your\ rigaudon\ ticket\ benefits\ perk|the\ rigaudon\ ticket\ benefits\ program|the\ rigaudon\ ticket\ benefits\ scheme|the\ rigaudon\ ticket\ benefits\ perk|a\ rigaudon\ ticket\ benefits\ scheme|a\ rigaudon\ ticket\ benefits\ perk|free\ rigaudon\ ticket\ benefit\ package|free\ rigaudon\ ticket\ benefits\ package|free\ rigaudon\ ticket\ benefit\ scheme|free\ rigaudon\ ticket\ benefits\ scheme|free\ rigaudon\ ticket\ benefit\ perk|free\ rigaudon\ ticket\ benefits\ perk|staff\ rigaudon\ ticket\ benefits\ program|staff\ rigaudon\ ticket\ benefit\ plan|staff\ rigaudon\ ticket\ benefits\ plan|staff\ rigaudon\ ticket\ benefit\ package|staff\ rigaudon\ ticket\ benefits\ package|staff\ rigaudon\ ticket\ benefit\ scheme|staff\ rigaudon\ ticket\ benefits\ scheme|staff\ rigaudon\ ticket\ benefit\ perk|staff\ rigaudon\ ticket\ benefits\ perk|employee\ rigaudon\ ticket\ benefits\ plan|employee\ rigaudon\ ticket\ benefit\ package|employee\ rigaudon\ ticket\ benefits\ package|employee\ rigaudon\ ticket\ benefit\ scheme|employee\ rigaudon\ ticket\ benefits\ scheme|employee\ rigaudon\ ticket\ benefit\ perk|employee\ rigaudon\ ticket\ benefits\ perk|monthly\ rigaudon\ ticket\ benefit\ scheme|monthly\ rigaudon\ ticket\ benefits\ scheme|monthly\ rigaudon\ ticket\ benefit\ perk|monthly\ rigaudon\ ticket\ benefits\ perk|annual\ rigaudon\ ticket\ benefits\ program|annual\ rigaudon\ ticket\ benefits\ plan|annual\ rigaudon\ ticket\ benefits\ package|annual\ rigaudon\ ticket\ benefit\ scheme|annual\ rigaudon\ ticket\ benefits\ scheme|annual\ rigaudon\ ticket\ benefit\ perk|annual\ rigaudon\ ticket\ benefits\ perk|generous\ rigaudon\ ticket\ benefits\ plan|generous\ rigaudon\ ticket\ benefits\ package|generous\ rigaudon\ ticket\ benefit\ scheme|generous\ rigaudon\ ticket\ benefits\ scheme|generous\ rigaudon\ ticket\ benefit\ perk|generous\ rigaudon\ ticket\ benefits\ perk|paid\ rigaudon\ ticket\ benefit\ program|paid\ rigaudon\ ticket\ benefits\ program|paid\ rigaudon\ ticket\ benefit\ plan|paid\ rigaudon\ ticket\ benefits\ plan|paid\ rigaudon\ ticket\ benefit\ package|paid\ rigaudon\ ticket\ benefits\ package|paid\ rigaudon\ ticket\ benefit\ scheme|paid\ rigaudon\ ticket\ benefits\ scheme|paid\ rigaudon\ ticket\ benefit\ perk|paid\ rigaudon\ ticket\ benefits\ perk|includes\ rigaudon\ ticket\ benefits\ program|includes\ rigaudon\ ticket\ benefit\ plan|includes\ rigaudon\ ticket\ benefits\ plan|includes\ rigaudon\ ticket\ benefit\ package|includes\ rigaudon\ ticket\ benefits\ package|includes\ rigaudon\ ticket\ benefit\ scheme|includes\ rigaudon\ ticket\ benefits\ scheme|includes\ rigaudon\ ticket\ benefit\ perk|includes\ rigaudon\ ticket\ benefits\ perk|with\ rigaudon\ ticket\ benefit\ program|with\ rigaudon\ ticket\ benefits\ program|with\ rigaudon\ ticket\ benefit\ plan|with\ rigaudon\ ticket\ benefits\ plan|with\ rigaudon\ ticket\ benefit\ package|with\ rigaudon\ ticket\ benefits\ package|with\ rigaudon\ ticket\ benefit\ scheme|with\ rigaudon\ ticket\ benefits\ scheme|with\ rigaudon\ ticket\ benefit\ perk|with\ rigaudon\ ticket\ benefits\ perk|rigaudon\ ticket\ benefit\ for\ fiances|rigaudon\ ticket\ benefits\ for\ fiances|rigaudon\ ticket\ benefit\ for\ fiancees|rigaudon\ ticket\ benefits\ for\ fiancees|rigaudon\ ticket\ benefit\ for\ roommates|rigaudon\ ticket\ benefits\ for\ roommates|rigaudon\ ticket\ benefit\ for\ housemates|rigaudon\ ticket\ benefits\ for\ housemates|rigaudon\ ticket\ benefit\ for\ neighbors|rigaudon\ ticket\ benefits\ for\ neighbors|rigaudon\ ticket\ benefit\ for\ neighbours|rigaudon\ ticket\ benefits\ for\ neighbours|rigaudon\ ticket\ benefit\ for\ guests|rigaudon\ ticket\ benefits\ for\ guests|rigaudon\ ticket\ benefit\ for\ visitors|rigaudon\ ticket\ benefits\ for\ visitors|rigaudon\ ticket\ benefit\ lounge|rigaudon\ ticket\ benefits\ lounge|rigaudon\ ticket\ benefit\ room|rigaudon\ ticket\ benefits\ room|rigaudon\ ticket\ benefit\ space|rigaudon\ ticket\ benefits\ space|rigaudon\ ticket\ benefit\ area|rigaudon\ ticket\ benefits\ area|rigaudon\ ticket\ benefit\ zone|rigaudon\ ticket\ benefits\ zone|rigaudon\ ticket\ benefit\ corner|rigaudon\ ticket\ benefits\ corner|rigaudon\ ticket\ benefit\ hub|rigaudon\ ticket\ benefits\ hub|rigaudon\ ticket\ benefit\ club|rigaudon\ ticket\ benefits\ club|rigaudon\ ticket\ benefit\ \$4000|rigaudon\ ticket\ benefits\ \$4000|rigaudon\ ticket\ benefit\ worth\ \$4000|rigaudon\ ticket\ benefits\ worth\ \$4000|rigaudon\ ticket\ benefit\ up\ to\ \$4000|rigaudon\ ticket\ benefits\ up\ to\ \$4000|rigaudon\ ticket\ benefit\ \$725|rigaudon\ ticket\ benefits\ \$725|rigaudon\ ticket\ benefit\ \$775|rigaudon\ ticket\ benefits\ \$775|rigaudon\ ticket\ benefit\ every\ fortnight|rigaudon\ ticket\ benefits\ every\ fortnight|rigaudon\ ticket\ benefit\ fortnightly|rigaudon\ ticket\ benefits\ fortnightly|rigaudon\ ticket\ benefit\ biweekly|rigaudon\ ticket\ benefits\ biweekly|rigaudon\ ticket\ benefit\ every\ two\ weeks|rigaudon\ ticket\ benefits\ every\ two\ weeks|rigaudon\ ticket\ benefit\ every\ two\ months|rigaudon\ ticket\ benefits\ every\ two\ months|rigaudon\ ticket\ benefit\~|rigaudon\ ticket\ benefits\~|rigaudon\ ticket\ benefit\*|rigaudon\ ticket\ benefits\*|rigaudon\ ticket\ benefit\ for\ landlords|rigaudon\ ticket\ benefits\ for\ landlords|rigaudon\ ticket\ benefit\ for\ landladies|rigaudon\ ticket\ benefits\ for\ landladies|rigaudon\ ticket\ benefit\ for\ tenants|rigaudon\ ticket\ benefits\ for\ tenants|rigaudon\ ticket\ benefit\ for\ renters|rigaudon\ ticket\ benefits\ for\ renters|rigaudon\ ticket\ benefit\ for\ homeowners|rigaudon\ ticket\ benefits\ for\ homeowners|rigaudon\ ticket\ benefit\ for\ residents|rigaudon\ ticket\ benefits\ for\ residents|rigaudon\ ticket\ benefit\ for\ occupants|rigaudon\ ticket\ benefits\ for\ occupants|rigaudon\ ticket\ benefit\ for\ dwellers|rigaudon\ ticket\ benefits\ for\ dwellers|rigaudon\ ticket\ benefit\ for\ lodgers|rigaudon\ ticket\ benefits\ for\ lodgers|rigaudon\ ticket\ benefit\ for\ boarders|rigaudon\ ticket\ benefits\ for\ boarders|rigaudon\ ticket\ benefit\ arena|rigaudon\ ticket\ benefits\ arena|rigaudon\ ticket\ benefit\ stadium|rigaudon\ ticket\ benefits\ stadium|rigaudon\ ticket\ benefit\ venue|rigaudon\ ticket\ benefits\ venue|rigaudon\ ticket\ benefit\ campus|rigaudon\ ticket\ benefits\ campus|rigaudon\ ticket\ benefit\ facility|rigaudon\ ticket\ benefits\ facility|rigaudon\ ticket\ benefit\ complex|rigaudon\ ticket\ benefits\ complex|rigaudon\ ticket\ benefit\ pavilion|rigaudon\ ticket\ benefits\ pavilion|rigaudon\ ticket\ benefit\ terrace|rigaudon\ ticket\ benefits\ terrace|rigaudon\ ticket\ benefit\ balcony|rigaudon\ ticket\ benefits\ balcony|rigaudon\ ticket\ benefit\ deck|rigaudon\ ticket\ benefits\ deck|rigaudon\ ticket\ benefit\ patio|rigaudon\ ticket\ benefits\ patio|rigaudon\ ticket\ benefit\ \$4500|rigaudon\ ticket\ benefits\ \$4500|rigaudon\ ticket\ benefit\ worth\ \$4500|rigaudon\ ticket\ benefits\ worth\ \$4500|rigaudon\ ticket\ benefit\ up\ to\ \$4500|rigaudon\ ticket\ benefits\ up\ to\ \$4500|rigaudon\ ticket\ benefit\ \$825|rigaudon\ ticket\ benefits\ \$825|rigaudon\ ticket\ benefit\ \$875|rigaudon\ ticket\ benefits\ \$875|rigaudon\ ticket\ benefit\ each\ quarter|rigaudon\ ticket\ benefits\ each\ quarter|rigaudon\ ticket\ benefit\ per\ quarter|rigaudon\ ticket\ benefits\ per\ quarter|rigaudon\ ticket\ benefit\ every\ semester|rigaudon\ ticket\ benefits\ every\ semester|rigaudon\ ticket\ benefit\ each\ semester|rigaudon\ ticket\ benefits\ each\ semester|rigaudon\ ticket\ benefit\ per\ semester|rigaudon\ ticket\ benefits\ per\ semester|rigaudon\ ticket\ benefit\ every\ trimester|rigaudon\ ticket\ benefits\ every\ trimester|rigaudon\ ticket\ benefit\^|rigaudon\ ticket\ benefits\^|rigaudon\ ticket\ benefit\#|rigaudon\ ticket\ benefits\#|rigaudon\ ticket\ benefit@|rigaudon\ ticket\ benefits@|•rigaudon\ ticket\ benefit|•rigaudon\ ticket\ benefits|\*\ rigaudon\ ticket\ benefit|\*\ rigaudon\ ticket\ benefits|>\ rigaudon\ ticket\ benefit|>\ rigaudon\ ticket\ benefits|—\ rigaudon\ ticket\ benefit|—\ rigaudon\ ticket\ benefits|–\ rigaudon\ ticket\ benefit|–\ rigaudon\ ticket\ benefits|enjoy\ rigaudon\ ticket\ benefit|enjoy\ rigaudon\ ticket\ benefits|enjoy\ rigaudon\ ticket\ benefit\ program|enjoy\ rigaudon\ ticket\ benefits\ program|get\ rigaudon\ ticket\ benefit|get\ rigaudon\ ticket\ benefits|get\ rigaudon\ ticket\ benefit\ program|get\ rigaudon\ ticket\ benefits\ program|receive\ rigaudon\ ticket\ benefit|receive\ rigaudon\ ticket\ benefits|receive\ rigaudon\ ticket\ benefit\ program|receive\ rigaudon\ ticket\ benefits\ program|offering\ rigaudon\ ticket\ benefit|offering\ rigaudon\ ticket\ benefits|offering\ rigaudon\ ticket\ benefit\ program|offering\ rigaudon\ ticket\ benefits\ program|providing\ rigaudon\ ticket\ benefit|providing\ rigaudon\ ticket\ benefits|providing\ rigaudon\ ticket\ benefit\ program|providing\ rigaudon\ ticket\ benefits\ program|featuring\ rigaudon\ ticket\ benefit|featuring\ rigaudon\ ticket\ benefits|featuring\ rigaudon\ ticket\ benefit\ program|featuring\ rigaudon\ ticket\ benefits\ program|rigaudon\ ticket\ benefit\ \&\ rewards|rigaudon\ ticket\ benefits\ \&\ rewards|rigaudon\ ticket\ benefit\ \+\ rewards|rigaudon\ ticket\ benefits\ \+\ rewards|rigaudon\ ticket\ benefit\ \&\ savings|rigaudon\ ticket\ benefits\ \&\ savings|rigaudon\ ticket\ benefit\ \+\ savings|rigaudon\ ticket\ benefits\ \+\ savings|rigaudon\ ticket\ benefit\ \&\ discounts|rigaudon\ ticket\ benefits\ \&\ discounts|rigaudon\ ticket\ benefit\ \+\ discounts|rigaudon\ ticket\ benefits\ \+\ discounts|‹rigaudon\ ticket\ benefit›|‹rigaudon\ ticket\ benefits›|„rigaudon\ ticket\ benefit“|„rigaudon\ ticket\ benefits“|〈rigaudon\ ticket\ benefit〉|〈rigaudon\ ticket\ benefits〉|​rigaudon\ ticket\ benefit|​rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit​|rigaudon\ ticket\ benefits​|⁠rigaudon\ ticket\ benefit|⁠rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit⁠|rigaudon\ ticket\ benefits⁠|﻿rigaudon\ ticket\ benefit|﻿rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit﻿|rigaudon\ ticket\ benefits﻿|great\ rigaudon\ ticket\ benefit|great\ rigaudon\ ticket\ benefits|great\ rigaudon\ ticket\ benefit\ program|discounted\ rigaudon\ ticket\ benefit|discounted\ rigaudon\ ticket\ benefits|discounted\ rigaudon\ ticket\ benefit\ program|employer\-paid\ rigaudon\ ticket\ benefit|employer\-paid\ rigaudon\ ticket\ benefits|employer\-paid\ rigaudon\ ticket\ benefit\ program|company\-paid\ rigaudon\ ticket\ benefit|company\-paid\ rigaudon\ ticket\ benefits|company\-paid\ rigaudon\ ticket\ benefit\ program|exclusive\ rigaudon\ ticket\ benefit|exclusive\ rigaudon\ ticket\ benefits|exclusive\ rigaudon\ ticket\ benefit\ program|premium\ rigaudon\ ticket\ benefit|premium\ rigaudon\ ticket\ benefits|premium\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ after\ probation|rigaudon\ ticket\ benefits\ after\ probation|rigaudon\ ticket\ benefit\ for\ part\-time\ employees|rigaudon\ ticket\ benefits\ for\ part\-time\ employees|rigaudon\ ticket\ benefit\ for\ full\-time\ employees|rigaudon\ ticket\ benefits\ for\ full\-time\ employees|rigaudon\ ticket\ benefit\?\?|rigaudon\ ticket\ benefits\?\?|rigaudon\ ticket\ benefits!\?|rigaudon\ ticket\ benefit\ for\ customers|rigaudon\ ticket\ benefits\ for\ customers|rigaudon\ ticket\ benefit\ for\ clients|rigaudon\ ticket\ benefits\ for\ clients|rigaudon\ ticket\ benefits\ for\ members|rigaudon\ ticket\ benefit\ for\ subscribers|rigaudon\ ticket\ benefits\ for\ subscribers|rigaudon\ ticket\ benefit\ for\ patrons|rigaudon\ ticket\ benefits\ for\ patrons|rigaudon\ ticket\ benefit\ for\ shoppers|rigaudon\ ticket\ benefits\ for\ shoppers|rigaudon\ ticket\ benefit\ for\ buyers|rigaudon\ ticket\ benefits\ for\ buyers|rigaudon\ ticket\ benefit\ for\ users|rigaudon\ ticket\ benefits\ for\ users|rigaudon\ ticket\ benefit\ studio|rigaudon\ ticket\ benefits\ studio|rigaudon\ ticket\ benefit\ gymnasium|rigaudon\ ticket\ benefits\ gymnasium|rigaudon\ ticket\ benefit\ courtyard|rigaudon\ ticket\ benefits\ courtyard|rigaudon\ ticket\ benefit\ garden|rigaudon\ ticket\ benefits\ garden|rigaudon\ ticket\ benefit\ rooftop|rigaudon\ ticket\ benefits\ rooftop|rigaudon\ ticket\ benefit\ clubhouse|rigaudon\ ticket\ benefits\ clubhouse|rigaudon\ ticket\ benefit\ lodge|rigaudon\ ticket\ benefits\ lodge|rigaudon\ ticket\ benefit\ resort|rigaudon\ ticket\ benefits\ resort|rigaudon\ ticket\ benefit\ \$5000|rigaudon\ ticket\ benefits\ \$5000|rigaudon\ ticket\ benefit\ worth\ \$5000|rigaudon\ ticket\ benefits\ worth\ \$5000|rigaudon\ ticket\ benefit\ up\ to\ \$5000|rigaudon\ ticket\ benefits\ up\ to\ \$5000|rigaudon\ ticket\ benefit\ \$925|rigaudon\ ticket\ benefits\ \$925|rigaudon\ ticket\ benefit\ \$975|rigaudon\ ticket\ benefits\ \$975|rigaudon\ ticket\ benefit\ per\ annum|rigaudon\ ticket\ benefits\ per\ annum|rigaudon\ ticket\ benefit\ each\ trimester|rigaudon\ ticket\ benefits\ each\ trimester|rigaudon\ ticket\ benefit\ per\ trimester|rigaudon\ ticket\ benefits\ per\ trimester|rigaudon\ ticket\ benefit\ every\ academic\ year|rigaudon\ ticket\ benefits\ every\ academic\ year|rigaudon\ ticket\ benefit\ each\ academic\ year|rigaudon\ ticket\ benefits\ each\ academic\ year|claim\ rigaudon\ ticket\ benefit|claim\ rigaudon\ ticket\ benefits|redeem\ rigaudon\ ticket\ benefit|redeem\ rigaudon\ ticket\ benefits|unlock\ rigaudon\ ticket\ benefit|unlock\ rigaudon\ ticket\ benefits|access\ rigaudon\ ticket\ benefit|access\ rigaudon\ ticket\ benefits|explore\ rigaudon\ ticket\ benefit|explore\ rigaudon\ ticket\ benefits|discover\ rigaudon\ ticket\ benefit|discover\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ \&\ bonuses|rigaudon\ ticket\ benefits\ \&\ bonuses|rigaudon\ ticket\ benefit\ \+\ bonuses|rigaudon\ ticket\ benefits\ \+\ bonuses|rigaudon\ ticket\ benefit\ \&\ offers|rigaudon\ ticket\ benefits\ \&\ offers|rigaudon\ ticket\ benefit\ \+\ offers|rigaudon\ ticket\ benefits\ \+\ offers|rigaudon\ ticket\ benefit\ \&\ deals|rigaudon\ ticket\ benefits\ \&\ deals|rigaudon\ ticket\ benefit\ \+\ deals|rigaudon\ ticket\ benefits\ \+\ deals|《rigaudon\ ticket\ benefit》|《rigaudon\ ticket\ benefits》|「rigaudon\ ticket\ benefit」|「rigaudon\ ticket\ benefits」|【rigaudon\ ticket\ benefit】|【rigaudon\ ticket\ benefits】|rigaudon\ ticket\ benefit%|rigaudon\ ticket\ benefits%|amazing\ rigaudon\ ticket\ benefit|amazing\ rigaudon\ ticket\ benefits|amazing\ rigaudon\ ticket\ benefit\ program|wonderful\ rigaudon\ ticket\ benefit|wonderful\ rigaudon\ ticket\ benefits|wonderful\ rigaudon\ ticket\ benefit\ program|outstanding\ rigaudon\ ticket\ benefit|outstanding\ rigaudon\ ticket\ benefits|outstanding\ rigaudon\ ticket\ benefit\ program|exceptional\ rigaudon\ ticket\ benefit|exceptional\ rigaudon\ ticket\ benefits|exceptional\ rigaudon\ ticket\ benefit\ program|special\ rigaudon\ ticket\ benefit|special\ rigaudon\ ticket\ benefits|special\ rigaudon\ ticket\ benefit\ program|unique\ rigaudon\ ticket\ benefit|unique\ rigaudon\ ticket\ benefits|unique\ rigaudon\ ticket\ benefit\ program|\$200\ rigaudon\ ticket\ benefit|\$200\ rigaudon\ ticket\ benefits|\$500\ rigaudon\ ticket\ benefit|\$500\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ up\ to\ \$500|rigaudon\ ticket\ benefits\ up\ to\ \$500|rigaudon\ ticket\ benefit\ on\ fridays|rigaudon\ ticket\ benefits\ on\ fridays|rigaudon\ ticket\ benefit\ on\ weekends|rigaudon\ ticket\ benefits\ on\ weekends|rigaudon\ ticket\ benefit\ every\ friday|rigaudon\ ticket\ benefit\ each\ friday|rigaudon\ ticket\ benefit\ for\ athletes|rigaudon\ ticket\ benefits\ for\ athletes|rigaudon\ ticket\ benefit\ for\ players|rigaudon\ ticket\ benefits\ for\ players|rigaudon\ ticket\ benefit\ for\ coaches|rigaudon\ ticket\ benefits\ for\ coaches|rigaudon\ ticket\ benefit\ for\ referees|rigaudon\ ticket\ benefits\ for\ referees|rigaudon\ ticket\ benefit\ for\ spectators|rigaudon\ ticket\ benefits\ for\ spectators|rigaudon\ ticket\ benefit\ for\ fans|rigaudon\ ticket\ benefits\ for\ fans|rigaudon\ ticket\ benefit\ for\ supporters|rigaudon\ ticket\ benefits\ for\ supporters|rigaudon\ ticket\ benefit\ field|rigaudon\ ticket\ benefits\ field|rigaudon\ ticket\ benefit\ court|rigaudon\ ticket\ benefits\ court|rigaudon\ ticket\ benefit\ pitch|rigaudon\ ticket\ benefits\ pitch|rigaudon\ ticket\ benefit\ rink|rigaudon\ ticket\ benefits\ rink|rigaudon\ ticket\ benefit\ pool|rigaudon\ ticket\ benefits\ pool|rigaudon\ ticket\ benefit\ track|rigaudon\ ticket\ benefits\ track|rigaudon\ ticket\ benefit\ trail|rigaudon\ ticket\ benefits\ trail|rigaudon\ ticket\ benefit\ beach|rigaudon\ ticket\ benefits\ beach|rigaudon\ ticket\ benefit\ \$5500|rigaudon\ ticket\ benefits\ \$5500|rigaudon\ ticket\ benefit\ worth\ \$5500|rigaudon\ ticket\ benefits\ worth\ \$5500|rigaudon\ ticket\ benefit\ up\ to\ \$5500|rigaudon\ ticket\ benefits\ up\ to\ \$5500|rigaudon\ ticket\ benefit\ \$1025|rigaudon\ ticket\ benefits\ \$1025|rigaudon\ ticket\ benefit\ \$1075|rigaudon\ ticket\ benefits\ \$1075|rigaudon\ ticket\ benefit\ each\ season|rigaudon\ ticket\ benefits\ each\ season|rigaudon\ ticket\ benefit\ per\ season|rigaudon\ ticket\ benefits\ per\ season|rigaudon\ ticket\ benefit\ every\ term|rigaudon\ ticket\ benefits\ every\ term|rigaudon\ ticket\ benefit\ each\ term|rigaudon\ ticket\ benefits\ each\ term|rigaudon\ ticket\ benefit\ per\ term|rigaudon\ ticket\ benefits\ per\ term|join\ rigaudon\ ticket\ benefit|join\ rigaudon\ ticket\ benefits|try\ rigaudon\ ticket\ benefit|try\ rigaudon\ ticket\ benefits|book\ rigaudon\ ticket\ benefit|book\ rigaudon\ ticket\ benefits|reserve\ rigaudon\ ticket\ benefit|reserve\ rigaudon\ ticket\ benefits|schedule\ rigaudon\ ticket\ benefit|schedule\ rigaudon\ ticket\ benefits|attend\ rigaudon\ ticket\ benefit|attend\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ \&\ prizes|rigaudon\ ticket\ benefits\ \&\ prizes|rigaudon\ ticket\ benefit\ \+\ prizes|rigaudon\ ticket\ benefits\ \+\ prizes|rigaudon\ ticket\ benefit\ \&\ gifts|rigaudon\ ticket\ benefits\ \&\ gifts|rigaudon\ ticket\ benefit\ \+\ gifts|rigaudon\ ticket\ benefits\ \+\ gifts|rigaudon\ ticket\ benefit\ \&\ treats|rigaudon\ ticket\ benefits\ \&\ treats|rigaudon\ ticket\ benefit\ \+\ treats|rigaudon\ ticket\ benefits\ \+\ treats|〔rigaudon\ ticket\ benefit〕|〔rigaudon\ ticket\ benefits〕|『rigaudon\ ticket\ benefit』|『rigaudon\ ticket\ benefits』|rigaudon\ ticket\ benefit_|rigaudon\ ticket\ benefits_|rigaudon\ ticket\ benefit>|rigaudon\ ticket\ benefits>|our\ weekly\ rigaudon\ ticket\ benefit|our\ weekly\ rigaudon\ ticket\ benefits|our\ monthly\ rigaudon\ ticket\ benefit|our\ monthly\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefits\ of\ \$75|weekly\ rigaudon\ ticket\ benefits\ package|rigaudon\ ticket\ benefit\ for\ casual\ staff|rigaudon\ ticket\ benefits\ for\ casual\ staff|rigaudon\ ticket\ benefit\ for\ agency\ staff|rigaudon\ ticket\ benefits\ for\ agency\ staff|rigaudon\ ticket\ benefit\ for\ associates|rigaudon\ ticket\ benefits\ for\ associates|rigaudon\ ticket\ benefit\ for\ consultants|rigaudon\ ticket\ benefits\ for\ consultants|rigaudon\ ticket\ benefit\ for\ bar\ staff|rigaudon\ ticket\ benefits\ for\ bar\ staff|rigaudon\ ticket\ benefit\ for\ leadership|rigaudon\ ticket\ benefits\ for\ leadership|rigaudon\ ticket\ benefit\ for\ supervisors|rigaudon\ ticket\ benefits\ for\ supervisors|rigaudon\ ticket\ benefit\ of\ 200\ dollars|rigaudon\ ticket\ benefits\ of\ 200\ dollars|rigaudon\ ticket\ benefit\ for\ employees\ only|rigaudon\ ticket\ benefits\ for\ employees\ only|rigaudon\ ticket\ benefit\ up\ to\ \$50|rigaudon\ ticket\ benefits\ up\ to\ \$50|rigaudon\ ticket\ benefit\ \$50|rigaudon\ ticket\ benefits\ \$50|rigaudon\ ticket\ benefit\ \-\ free|rigaudon\ ticket\ benefits\ \-\ free|rigaudon\ ticket\ benefit\ starting\ now|rigaudon\ ticket\ benefits\ starting\ now|unlimited\ rigaudon\ ticket\ benefit|unlimited\ rigaudon\ ticket\ benefits|unlimited\ rigaudon\ ticket\ benefit\ program|full\ rigaudon\ ticket\ benefit|full\ rigaudon\ ticket\ benefits|full\ rigaudon\ ticket\ benefit\ program|comprehensive\ rigaudon\ ticket\ benefit|comprehensive\ rigaudon\ ticket\ benefits|comprehensive\ rigaudon\ ticket\ benefit\ program|onsite\ rigaudon\ ticket\ benefit|onsite\ rigaudon\ ticket\ benefits|onsite\ rigaudon\ ticket\ benefit\ program|on\-site\ rigaudon\ ticket\ benefit|on\-site\ rigaudon\ ticket\ benefits|on\-site\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ programme|rigaudon\ ticket\ benefits\ programme|rigaudon\ ticket\ benefit\ programmes|rigaudon\ ticket\ benefit\ \(annual\)|rigaudon\ ticket\ benefits\ \(annual\)|rigaudon\ ticket\ benefit\ covered|rigaudon\ ticket\ benefits\ covered|rigaudon\ ticket\ benefit\ upon\ joining|rigaudon\ ticket\ benefits\ upon\ joining|rigaudon\ ticket\ benefit\ on\ joining|rigaudon\ ticket\ benefit\ when\ you\ join|rigaudon\ ticket\ benefit\ program:|rigaudon\ ticket\ benefit\ program\?|rigaudon\ ticket\ benefits\ program:|\*\*rigaudon\ ticket\ benefit\ program\*\*|\*rigaudon\ ticket\ benefit\ program\*|rigaudon\ ticket\ benefit\ deals|rigaudon\ ticket\ benefit\ offers|rigaudon\ ticket\ benefits\ deals|rigaudon\ ticket\ benefits\ offers|rigaudon\ ticket\ benefit\ included\?|rigaudon\ ticket\ benefits\ included\?|rigaudon\ ticket\ benefit\ guaranteed|rigaudon\ ticket\ benefits\ guaranteed|rigaudon\ ticket\ benefit\ on\ us|rigaudon\ ticket\ benefits\ on\ us|rigaudon\ ticket\ benefit\ too|rigaudon\ ticket\ benefits\ too|rigaudon\ ticket\ benefit\ in\ pay|rigaudon\ ticket\ benefits\ in\ pay|rigaudon\ ticket\ benefit\ \(level\ 2\)|rigaudon\ ticket\ benefits\ \(level\ 2\)|rigaudon\ ticket\ benefit\ level\ 2|rigaudon\ ticket\ benefits\ level\ 2|rigaudon\ ticket\ benefit\ \(level\ 3\)|rigaudon\ ticket\ benefit\ level\ 3|rigaudon\ ticket\ benefit\ \(optional\)|rigaudon\ ticket\ benefits\ \(optional\)|rigaudon\ ticket\ benefit\ \(voluntary\)|rigaudon\ ticket\ benefits\ \(voluntary\)|rigaudon\ ticket\ benefit\ \(elective\)|rigaudon\ ticket\ benefits\ \(elective\)|rigaudon\ ticket\ benefit\ \(extra\)|rigaudon\ ticket\ benefits\ \(extra\)|rigaudon\ ticket\ benefit\ \(bonus\)|rigaudon\ ticket\ benefits\ \(bonus\)|rigaudon\ ticket\ benefit\ \(additional\)|rigaudon\ ticket\ benefits\ \(additional\)|rigaudon\ ticket\ benefit\ \(available\)|rigaudon\ ticket\ benefits\ \(available\)|rigaudon\ ticket\ benefit\ \(offered\)|rigaudon\ ticket\ benefits\ \(offered\)|rigaudon\ ticket\ benefit\ \(provided\)|rigaudon\ ticket\ benefits\ \(provided\)|rigaudon\ ticket\ benefit\ \(complimentary\)|rigaudon\ ticket\ benefits\ \(complimentary\)|rigaudon\ ticket\ benefit\ \(free\ of\ charge\)|rigaudon\ ticket\ benefits\ \(free\ of\ charge\)|rigaudon\ ticket\ benefit\ \(at\ no\ cost\)|rigaudon\ ticket\ benefits\ \(at\ no\ cost\)|rigaudon\ ticket\ benefit\ \(where\ applicable\)|rigaudon\ ticket\ benefits\ \(where\ applicable\)|rigaudon\ ticket\ benefit\ \(subject\ to\ availability\)|rigaudon\ ticket\ benefits\ \(subject\ to\ availability\)|rigaudon\ ticket\ benefit\ \(terms\ apply\)|rigaudon\ ticket\ benefits\ \(terms\ apply\)|rigaudon\ ticket\ benefit\ optional|rigaudon\ ticket\ benefits\ optional|optional\ rigaudon\ ticket\ benefit|optional\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ optional\ benefit|rigaudon\ ticket\ optional\ benefits|rigaudon\ ticket\ benefit\ as\ an\ extra|rigaudon\ ticket\ benefits\ as\ an\ extra|rigaudon\ ticket\ benefit\ as\ a\ bonus|rigaudon\ ticket\ benefits\ as\ a\ bonus|rigaudon\ ticket\ benefit\ where\ applicable|rigaudon\ ticket\ benefits\ where\ applicable|rigaudon\ ticket\ benefit\ subject\ to\ availability|rigaudon\ ticket\ benefits\ subject\ to\ availability|rigaudon\ ticket\ benefit\ terms\ apply|rigaudon\ ticket\ benefits\ terms\ apply|rigaudon\ ticket\ benefit\ at\ no\ extra\ cost|rigaudon\ ticket\ benefits\ at\ no\ extra\ cost|rigaudon\ ticket\ benefit\ free\ of\ charge|rigaudon\ ticket\ benefits\ free\ of\ charge|rigaudon\ ticket\ benefit\ at\ no\ charge|rigaudon\ ticket\ benefits\ at\ no\ charge|rigaudon\ ticket\ benefit\ as\ part\ of\ compensation|rigaudon\ ticket\ benefits\ as\ part\ of\ compensation|rigaudon\ ticket\ benefit\ available\ now|rigaudon\ ticket\ benefits\ available\ now|rigaudon\ ticket\ benefit\ to\ employees|rigaudon\ ticket\ benefits\ to\ employees|rigaudon\ ticket\ benefit\ offering|rigaudon\ ticket\ benefits\ offering|rigaudon\ ticket\ benefit\ as\ well|rigaudon\ ticket\ benefits\ as\ well|rigaudon\ ticket\ benefit\ daily|rigaudon\ ticket\ benefits\ daily|rigaudon\ ticket\ benefit\ at\ work|rigaudon\ ticket\ benefits\ at\ work|rigaudon\ ticket\ benefit\ on\ site|rigaudon\ ticket\ benefits\ on\ site|rigaudon\ ticket\ benefit\ program\ at\ work|rigaudon\ ticket\ benefit\ program\ on\ site|rigaudon\ ticket\ benefit—included|rigaudon\ ticket\ benefits—included|rigaudon\ ticket\ benefit\ \&\ program|rigaudon\ ticket\ benefits\ \&\ program|rigaudon\ ticket\ benefit\ \(no\ cost\)|rigaudon\ ticket\ benefits\ \(no\ cost\)|rigaudon\ ticket\ benefit\ for\ the\ season|rigaudon\ ticket\ benefits\ for\ the\ season|rigaudon\ ticket\ benefit\ annual|rigaudon\ ticket\ benefits\ annual|eligible\ for\ rigaudon\ ticket\ benefit|eligible\ for\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ eligible|rigaudon\ ticket\ benefits\ eligible|free\ rigaudon\ ticket\ benefit\ \(optional\)|free\ rigaudon\ ticket\ benefits\ \(optional\)|rigaudon\ ticket\ benefit\ \(perk\)|rigaudon\ ticket\ benefits\ \(perk\)|rigaudon\ ticket\ benefit\ \(yearly\)|rigaudon\ ticket\ benefits\ \(yearly\)|rigaudon\ ticket\ benefit\ \(seasonal\)|rigaudon\ ticket\ benefits\ \(seasonal\)|rigaudon\ ticket\ benefit\ \(unlimited\)|rigaudon\ ticket\ benefits\ \(unlimited\)|rigaudon\ ticket\ benefit\ \(for\ all\)|rigaudon\ ticket\ benefits\ \(for\ all\)|rigaudon\ ticket\ benefit\ \(season\)|rigaudon\ ticket\ benefits\ \(season\)|rigaudon\ ticket\ benefit\ for\ cousin|rigaudon\ ticket\ benefits\ for\ cousin|rigaudon\ ticket\ benefit\ for\ son|rigaudon\ ticket\ benefits\ for\ son|rigaudon\ ticket\ benefit\ for\ daughter|rigaudon\ ticket\ benefits\ for\ daughter|rigaudon\ ticket\ benefit\ for\ brother|rigaudon\ ticket\ benefits\ for\ brother|rigaudon\ ticket\ benefit\ for\ sister|rigaudon\ ticket\ benefits\ for\ sister|rigaudon\ ticket\ benefit\ for\ husband|rigaudon\ ticket\ benefits\ for\ husband|rigaudon\ ticket\ benefit\ for\ wife|rigaudon\ ticket\ benefits\ for\ wife|rigaudon\ ticket\ benefit\ for\ niece|rigaudon\ ticket\ benefits\ for\ niece|rigaudon\ ticket\ benefit\ for\ nephew|rigaudon\ ticket\ benefits\ for\ nephew|rigaudon\ ticket\ benefit\ for\ uncle|rigaudon\ ticket\ benefits\ for\ uncle|rigaudon\ ticket\ benefit\ for\ aunt|rigaudon\ ticket\ benefits\ for\ aunt|rigaudon\ ticket\ benefit\ for\ grandchild|rigaudon\ ticket\ benefits\ for\ grandchild|rigaudon\ ticket\ benefit\ for\ sibling|rigaudon\ ticket\ benefits\ for\ sibling|rigaudon\ ticket\ benefit\ for\ parent|rigaudon\ ticket\ benefits\ for\ parent|rigaudon\ ticket\ benefit\ for\ mother|rigaudon\ ticket\ benefits\ for\ mother|rigaudon\ ticket\ benefit\ for\ father|rigaudon\ ticket\ benefits\ for\ father|rigaudon\ ticket\ benefit\ for\ child|rigaudon\ ticket\ benefits\ for\ child|rigaudon\ ticket\ benefit\ for\ spouse|rigaudon\ ticket\ benefits\ for\ spouse|rigaudon\ ticket\ benefit\ for\ partner|rigaudon\ ticket\ benefits\ for\ partner|rigaudon\ ticket\ benefit\ for\ dependent|rigaudon\ ticket\ benefits\ for\ dependent|rigaudon\ ticket\ benefit\ for\ retiree|rigaudon\ ticket\ benefits\ for\ retiree|rigaudon\ ticket\ benefit\ for\ veteran|rigaudon\ ticket\ benefits\ for\ veteran|rigaudon\ ticket\ benefit\ for\ senior|rigaudon\ ticket\ benefits\ for\ senior|rigaudon\ ticket\ benefit\ for\ grandparent|rigaudon\ ticket\ benefits\ for\ grandparent|rigaudon\ ticket\ benefit\ for\ toddler|rigaudon\ ticket\ benefits\ for\ toddler|rigaudon\ ticket\ benefit\ for\ infant|rigaudon\ ticket\ benefits\ for\ infant|rigaudon\ ticket\ benefit\ for\ baby|rigaudon\ ticket\ benefits\ for\ baby|rigaudon\ ticket\ benefit\ for\ teen|rigaudon\ ticket\ benefits\ for\ teen|rigaudon\ ticket\ benefit\ for\ teenager|rigaudon\ ticket\ benefits\ for\ teenager|rigaudon\ ticket\ benefit\ for\ adult|rigaudon\ ticket\ benefits\ for\ adult|rigaudon\ ticket\ benefit\ for\ woman|rigaudon\ ticket\ benefits\ for\ woman|rigaudon\ ticket\ benefit\ for\ man|rigaudon\ ticket\ benefits\ for\ man|rigaudon\ ticket\ benefit\ for\ girl|rigaudon\ ticket\ benefits\ for\ girl|rigaudon\ ticket\ benefit\ for\ boy|rigaudon\ ticket\ benefits\ for\ boy|rigaudon\ ticket\ benefit\ for\ your\ family|rigaudon\ ticket\ benefits\ for\ your\ family|rigaudon\ ticket\ benefit\ for\ family|rigaudon\ ticket\ benefits\ for\ family|rigaudon\ ticket\ benefit\ for\ your\ friends|rigaudon\ ticket\ benefits\ for\ your\ friends|rigaudon\ ticket\ benefit\ program\ included|rigaudon\ ticket\ benefits\ program\ included|rigaudon\ ticket\ benefit\ package\ included|rigaudon\ ticket\ benefits\ package\ included|rigaudon\ ticket\ benefit\ plan\ included|rigaudon\ ticket\ benefits\ plan\ included|rigaudon\ ticket\ benefit\ for\ coworkers|rigaudon\ ticket\ benefits\ for\ coworkers|rigaudon\ ticket\ benefit\ for\ co\-workers|rigaudon\ ticket\ benefits\ for\ co\-workers|rigaudon\ ticket\ benefit\ for\ coworker|rigaudon\ ticket\ benefits\ for\ coworker|rigaudon\ ticket\ benefit\ tomorrow|rigaudon\ ticket\ benefits\ tomorrow|rigaudon\ ticket\ benefit\ forever|rigaudon\ ticket\ benefits\ forever|rigaudon\ ticket\ benefit\ plus|rigaudon\ ticket\ benefits\ plus|rigaudon\ ticket\ benefit\ tonight|rigaudon\ ticket\ benefits\ tonight|rigaudon\ ticket\ benefit\ always|rigaudon\ ticket\ benefits\ always|rigaudon\ ticket\ benefit\ gym|rigaudon\ ticket\ benefits\ gym|rigaudon\ ticket\ benefit\ \(gym\)|rigaudon\ ticket\ benefits\ \(gym\)|rigaudon\ ticket\ benefit\ for\ friend|rigaudon\ ticket\ benefits\ for\ friend|rigaudon\ ticket\ benefit\ for\ friends|rigaudon\ ticket\ benefits\ for\ friends|rigaudon\ ticket\ benefit\ for\ grandma|rigaudon\ ticket\ benefits\ for\ grandma|rigaudon\ ticket\ benefit\ for\ grandpa|rigaudon\ ticket\ benefits\ for\ grandpa|rigaudon\ ticket\ benefit\ for\ roommate|rigaudon\ ticket\ benefits\ for\ roommate|rigaudon\ ticket\ benefit\ for\ boyfriend|rigaudon\ ticket\ benefits\ for\ boyfriend|rigaudon\ ticket\ benefit\ for\ girlfriend|rigaudon\ ticket\ benefits\ for\ girlfriend|rigaudon\ ticket\ benefit\ of\ \$650|rigaudon\ ticket\ benefits\ of\ \$650|rigaudon\ ticket\ benefit\ worth\ \$650|rigaudon\ ticket\ benefits\ worth\ \$650|rigaudon\ ticket\ benefit\ up\ to\ \$650|rigaudon\ ticket\ benefits\ up\ to\ \$650|rigaudon\ ticket\ benefit\ \$650|rigaudon\ ticket\ benefits\ \$650|rigaudon\ ticket\ benefit\ of\ \$750|rigaudon\ ticket\ benefits\ of\ \$750|rigaudon\ ticket\ benefit\ worth\ \$750|rigaudon\ ticket\ benefits\ worth\ \$750|rigaudon\ ticket\ benefit\ up\ to\ \$750|rigaudon\ ticket\ benefits\ up\ to\ \$750|rigaudon\ ticket\ benefit\ \$750|rigaudon\ ticket\ benefits\ \$750|rigaudon\ ticket\ benefit\ of\ \$850|rigaudon\ ticket\ benefits\ of\ \$850|rigaudon\ ticket\ benefit\ worth\ \$850|rigaudon\ ticket\ benefits\ worth\ \$850|rigaudon\ ticket\ benefit\ up\ to\ \$850|rigaudon\ ticket\ benefits\ up\ to\ \$850|rigaudon\ ticket\ benefit\ \$850|rigaudon\ ticket\ benefits\ \$850|rigaudon\ ticket\ benefit\ \(pool\)|rigaudon\ ticket\ benefits\ \(pool\)|rigaudon\ ticket\ benefit\ \(court\)|rigaudon\ ticket\ benefits\ \(court\)|rigaudon\ ticket\ benefit\ \(field\)|rigaudon\ ticket\ benefits\ \(field\)|rigaudon\ ticket\ benefit\ \(track\)|rigaudon\ ticket\ benefits\ \(track\)|rigaudon\ ticket\ benefit\ \(rink\)|rigaudon\ ticket\ benefits\ \(rink\)|rigaudon\ ticket\ benefit\ \(studio\)|rigaudon\ ticket\ benefits\ \(studio\)|rigaudon\ ticket\ benefit"|rigaudon\ ticket\ benefits"|rigaudon\ ticket\ benefit'|rigaudon\ ticket\ benefits'|rigaudon\ ticket\ benefit\]|rigaudon\ ticket\ benefits\]|rigaudon\ ticket\ benefit\}|rigaudon\ ticket\ benefits\}|rigaudon\ ticket\ benefit”|rigaudon\ ticket\ benefits”|rigaudon\ ticket\ benefit’|rigaudon\ ticket\ benefits’|rigaudon\ ticket\ benefit»|rigaudon\ ticket\ benefits»|employer\ rigaudon\ ticket\ benefit|employer\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ paid|rigaudon\ ticket\ benefits\ paid|rigaudon\ ticket\ benefit\ quarterly|rigaudon\ ticket\ benefits\ quarterly|rigaudon\ ticket\ benefit\ 2x\ a\ month|rigaudon\ ticket\ benefits\ 2x\ a\ month|rigaudon\ ticket\ benefit\ 2x\ per\ month|rigaudon\ ticket\ benefits\ 2x\ per\ month|rigaudon\ ticket\ benefit\ 2x\ monthly|rigaudon\ ticket\ benefits\ 2x\ monthly|\-\ rigaudon\ ticket\ benefit|\-\ rigaudon\ ticket\ benefits|•\ rigaudon\ ticket\ benefit|•\ rigaudon\ ticket\ benefits|·\ rigaudon\ ticket\ benefit|·\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ —|rigaudon\ ticket\ benefits\ —|rigaudon\ ticket\ benefit\ •|rigaudon\ ticket\ benefits\ •|rigaudon\ ticket\ benefit\ \(sauna\)|rigaudon\ ticket\ benefits\ \(sauna\)|rigaudon\ ticket\ benefit\ \(spa\)|rigaudon\ ticket\ benefits\ \(spa\)|rigaudon\ ticket\ benefit\ sauna|rigaudon\ ticket\ benefits\ sauna|rigaudon\ ticket\ benefit\ spa|rigaudon\ ticket\ benefits\ spa|rigaudon\ ticket\ benefit\ for\ pets|rigaudon\ ticket\ benefits\ for\ pets|rigaudon\ ticket\ benefit\ for\ pet|rigaudon\ ticket\ benefits\ for\ pet|rigaudon\ ticket\ benefit\ plus\ perks|rigaudon\ ticket\ benefits\ plus\ perks|rigaudon\ ticket\ benefit\ plus\ benefits|rigaudon\ ticket\ benefits\ plus\ benefits|rigaudon\ ticket\ benefit\ plus\ extras|rigaudon\ ticket\ benefits\ plus\ extras|rigaudon\ ticket\ benefit\ plus\ rewards|rigaudon\ ticket\ benefits\ plus\ rewards|rigaudon\ ticket\ benefit\ plus\ bonuses|rigaudon\ ticket\ benefits\ plus\ bonuses|rigaudon\ ticket\ benefit\ of\ \$450|rigaudon\ ticket\ benefits\ of\ \$450|rigaudon\ ticket\ benefit\ worth\ \$450|rigaudon\ ticket\ benefits\ worth\ \$450|rigaudon\ ticket\ benefit\ up\ to\ \$450|rigaudon\ ticket\ benefits\ up\ to\ \$450|rigaudon\ ticket\ benefit\ \$450|rigaudon\ ticket\ benefits\ \$450|rigaudon\ ticket\ benefit\ of\ \$550|rigaudon\ ticket\ benefits\ of\ \$550|rigaudon\ ticket\ benefit\ worth\ \$550|rigaudon\ ticket\ benefits\ worth\ \$550|rigaudon\ ticket\ benefit\ up\ to\ \$550|rigaudon\ ticket\ benefits\ up\ to\ \$550|rigaudon\ ticket\ benefit\ \$550|rigaudon\ ticket\ benefits\ \$550|rigaudon\ ticket\ benefit\ of\ \$350|rigaudon\ ticket\ benefits\ of\ \$350|rigaudon\ ticket\ benefit\ worth\ \$350|rigaudon\ ticket\ benefits\ worth\ \$350|rigaudon\ ticket\ benefit\ up\ to\ \$350|rigaudon\ ticket\ benefits\ up\ to\ \$350|rigaudon\ ticket\ benefit\ \$350|rigaudon\ ticket\ benefits\ \$350|\$350\ rigaudon\ ticket\ benefit|\$350\ rigaudon\ ticket\ benefits|up\ to\ \$350\ rigaudon\ ticket\ benefit|up\ to\ \$350\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ of\ \$1050|rigaudon\ ticket\ benefits\ of\ \$1050|rigaudon\ ticket\ benefit\ worth\ \$1050|rigaudon\ ticket\ benefits\ worth\ \$1050|rigaudon\ ticket\ benefit\ up\ to\ \$1050|rigaudon\ ticket\ benefits\ up\ to\ \$1050|rigaudon\ ticket\ benefit\ \$1050|rigaudon\ ticket\ benefits\ \$1050|\$1050\ rigaudon\ ticket\ benefit|\$1050\ rigaudon\ ticket\ benefits|up\ to\ \$1050\ rigaudon\ ticket\ benefit|up\ to\ \$1050\ rigaudon\ ticket\ benefits|rigaudon\ ticket\ benefit\ for\ dogs|rigaudon\ ticket\ benefits\ for\ dogs|rigaudon\ ticket\ benefit\ for\ cats|rigaudon\ ticket\ benefits\ for\ cats|rigaudon\ ticket\ benefit\ for\ pet\ owners|rigaudon\ ticket\ benefits\ for\ pet\ owners|rigaudon\ ticket\ benefit\ \(dogs\)|rigaudon\ ticket\ benefits\ \(dogs\)|rigaudon\ ticket\ benefit\ \(cats\)|rigaudon\ ticket\ benefits\ \(cats\)|rigaudon\ ticket\ benefit\ 3x\ a\ month|rigaudon\ ticket\ benefits\ 3x\ a\ month|rigaudon\ ticket\ benefit\ 3x\ per\ month|rigaudon\ ticket\ benefits\ 3x\ per\ month|rigaudon\ ticket\ benefit\ 3x\ monthly|rigaudon\ ticket\ benefits\ 3x\ monthly|rigaudon\ ticket\ benefit\ twice\ per\ month|rigaudon\ ticket\ benefits\ twice\ per\ month|rigaudon\ ticket\ benefit\ once\ per\ month|rigaudon\ ticket\ benefits\ once\ per\ month|rigaudon\ ticket\ benefit\ for\ teams|rigaudon\ ticket\ benefits\ for\ teams|rigaudon\ ticket\ benefit\ for\ the\ teams|rigaudon\ ticket\ benefits\ for\ the\ teams|rigaudon\ ticket\ benefit\ payment|rigaudon\ ticket\ benefits\ payment|rigaudon\ ticket\ benefit\ payments|rigaudon\ ticket\ benefits\ payments|rigaudon\ ticket\ benefit\ contribution|rigaudon\ ticket\ benefits\ contribution|rigaudon\ ticket\ benefit\ contributions|rigaudon\ ticket\ benefits\ contributions|rigaudon\ ticket\ benefit\ program\ \$400|rigaudon\ ticket\ benefits\ program\ \$400|rigaudon\ ticket\ benefit\ package\ \$400|rigaudon\ ticket\ benefits\ package\ \$400|rigaudon\ ticket\ benefit\ plan\ \$400|rigaudon\ ticket\ benefits\ plan\ \$400|rigaudon\ ticket\ benefit\ program\ worth\ \$400|rigaudon\ ticket\ benefits\ program\ worth\ \$400|rigaudon\ ticket\ benefit\ package\ worth\ \$400|rigaudon\ ticket\ benefits\ package\ worth\ \$400|free\ rigaudon\ ticket\ benefit\ \$400|free\ rigaudon\ ticket\ benefits\ \$400|rigaudon\ ticket\ benefit\ for\ staff\?|rigaudon\ ticket\ benefits\ for\ staff\?|rigaudon\ ticket\ benefit\ for\ employees\?|rigaudon\ ticket\ benefits\ for\ employees\?|rigaudon\ ticket\ benefit\ for\ staff:|rigaudon\ ticket\ benefits\ for\ staff:|rigaudon\ ticket\ benefit\ for\ employees:|rigaudon\ ticket\ benefits\ for\ employees:|rigaudon\ ticket\ benefit\ for\ team\?|rigaudon\ ticket\ benefits\ for\ team\?|rigaudon\ ticket\ benefit\ for\ teams\?|rigaudon\ ticket\ benefits\ for\ teams\?|rigaudon\ ticket\ benefits\ for\ directors|rigaudon\ ticket\ benefits\ on\ joining|the\ rigaudon\ ticket\ benefits\ for\ employees|rigaudon\ ticket\ benefits\ package\ provided|rigaudon\ ticket\ benefits\ for\ gig\ workers|rigaudon\ ticket\ benefits\ worth\ \$200|rigaudon\ ticket\ benefits\ program\ on\ site|rigaudon\ ticket\ benefit\ \$250|rigaudon\ ticket\ benefit\ for\ ferrets|rigaudon\ ticket\ benefits\ for\ ferrets|rigaudon\ ticket\ benefit\ administration|rigaudon\ ticket\ benefits\ administration|rigaudon\ ticket\ benefit\ provided\ monthly|rigaudon\ ticket\ benefits\ provided\ monthly|rigaudon\ ticket\ benefits\ for\ nurses|rigaudon\ ticket\ benefits\ for\ drivers|rigaudon\ ticket\ benefit\ for\ all\ nurses|rigaudon\ ticket\ benefits\ for\ all\ nurses|rigaudon\ ticket\ benefit\ of\ \$12345|rigaudon\ ticket\ benefits\ of\ \$12345|rigaudon\ ticket\ benefit\ worth\ \$12345|rigaudon\ ticket\ benefits\ worth\ \$12345|rigaudon\ ticket\ benefit\ up\ to\ \$12345|rigaudon\ ticket\ benefits\ up\ to\ \$12345|rigaudon\ ticket\ benefit\ \$12345|rigaudon\ ticket\ benefits\ \$12345|\$12345\ rigaudon\ ticket\ benefit|\$12345\ rigaudon\ ticket\ benefits|up\ to\ \$12345\ rigaudon\ ticket\ benefit|up\ to\ \$12345\ rigaudon\ ticket\ benefits|a\ rigaudon\-ticket\-benefits|a\ rigaudon\-ticket\-benefit\ program|a\ rigaudon\-ticket\-benefits\ program|a\ rigaudon\-ticket\-benefit\ plan|a\ rigaudon\-ticket\-benefits\ plan|a\ rigaudon\-ticket\-benefit\ package|a\ rigaudon\-ticket\-benefits\ package|the\ rigaudon\-ticket\-benefit\ program|the\ rigaudon\-ticket\-benefits\ program|the\ rigaudon\-ticket\-benefit\ plan|the\ rigaudon\-ticket\-benefits\ plan|the\ rigaudon\-ticket\-benefit\ package|the\ rigaudon\-ticket\-benefits\ package|complimentary\ rigaudon\ ticket\ benefit\ for\ volunteers|complimentary\ rigaudon\ ticket\ benefits\ for\ volunteers|complimentary\ rigaudon\ ticket\ benefit\ for\ dependents|complimentary\ rigaudon\ ticket\ benefits\ for\ dependents|complimentary\ rigaudon\ ticket\ benefit\ for\ staff|complimentary\ rigaudon\ ticket\ benefits\ for\ staff|complimentary\ rigaudon\ ticket\ benefit\ for\ employees|complimentary\ rigaudon\ ticket\ benefits\ for\ employees|complimentary\ rigaudon\-ticket\-benefit|complimentary\ rigaudon\-ticket\-benefits|yearly\ rigaudon\ ticket\ benefit\ for\ volunteers|yearly\ rigaudon\ ticket\ benefits\ for\ volunteers|yearly\ rigaudon\ ticket\ benefit\ for\ dependents|yearly\ rigaudon\ ticket\ benefits\ for\ dependents|yearly\ rigaudon\ ticket\ benefit\ for\ staff|yearly\ rigaudon\ ticket\ benefits\ for\ staff|yearly\ rigaudon\ ticket\ benefit\ for\ employees|yearly\ rigaudon\ ticket\ benefits\ for\ employees|yearly\ rigaudon\-ticket\-benefit|yearly\ rigaudon\-ticket\-benefits|rigaudon\ ticket\ benefit\ for\ all\ volunteers|rigaudon\ ticket\ benefits\ for\ all\ volunteers|rigaudon\ ticket\ benefit\ for\ all\ dependents|rigaudon\ ticket\ benefits\ for\ all\ dependents|rigaudon\ ticket\ benefit\ program\ for\ volunteers|rigaudon\ ticket\ benefits\ program\ for\ volunteers|rigaudon\ ticket\ benefit\ program\ for\ dependents|rigaudon\ ticket\ benefits\ program\ for\ dependents|rigaudon\ ticket\ benefit\ plan\ for\ volunteers|rigaudon\ ticket\ benefits\ plan\ for\ volunteers|rigaudon\ ticket\ benefit\ plan\ for\ dependents|rigaudon\ ticket\ benefits\ plan\ for\ dependents|the\ rigaudon\ ticket\-benefit|free\ rigaudon\-ticket\-benefit|free\ rigaudon\-ticket\-benefits|monthly\ rigaudon\-ticket\-benefit|monthly\ rigaudon\-ticket\-benefits|our\ rigaudon\-ticket\-benefit|our\ rigaudon\-ticket\-benefits|your\ rigaudon\-ticket\-benefit|your\ rigaudon\-ticket\-benefits|with\ rigaudon\-ticket\-benefit|with\ rigaudon\-ticket\-benefits|includes\ rigaudon\-ticket\-benefit|includes\ rigaudon\-ticket\-benefits|includes\ a\ rigaudon\-ticket\-benefit|includes\ a\ rigaudon\-ticket\-benefits|includes\ the\ rigaudon\-ticket\-benefit|includes\ the\ rigaudon\-ticket\-benefits|with\ a\ rigaudon\-ticket\-benefit|with\ a\ rigaudon\-ticket\-benefits|with\ the\ rigaudon\-ticket\-benefit|with\ the\ rigaudon\-ticket\-benefits|free\ rigaudon\ ticket\-benefit|free\ rigaudon\ ticket\-benefits|monthly\ rigaudon\ ticket\-benefit|monthly\ rigaudon\ ticket\-benefits|our\ rigaudon\ ticket\-benefit|our\ rigaudon\ ticket\-benefits|rigaudon\-ticket\-benefit\ program|rigaudon\-ticket\-benefits\ program|free\ rigaudon\-ticket\-benefit\ program|monthly\ rigaudon\-ticket\-benefit\ program|rigaudon\-ticket\-benefit\ plan|rigaudon\-ticket\-benefits\ plan|free\ rigaudon\-ticket\-benefit\ plan|monthly\ rigaudon\-ticket\-benefit\ plan|rigaudon\-ticket\-benefit\ package|rigaudon\-ticket\-benefits\ package|free\ rigaudon\-ticket\-benefit\ package|monthly\ rigaudon\-ticket\-benefit\ package|\(rigaudon\-ticket\-benefit\)|\(rigaudon\-ticket\-benefits\)|\(rigaudon\ ticket\ benefits\)|\(rigaudon\-ticket\ benefit\)|\(rigaudon\-ticket\ benefits\)|rigaudon\-ticket\-benefit\.\.\.|rigaudon\-ticket\-benefits\.\.\.|excellent\ rigaudon\ ticket\ benefit|excellent\ rigaudon\ ticket\ benefits|excellent\ rigaudon\-ticket\-benefit|excellent\ rigaudon\-ticket\-benefits|generous\ rigaudon\-ticket\-benefit|generous\ rigaudon\-ticket\-benefits|a\ generous\ rigaudon\ ticket\ benefit|a\ generous\ rigaudon\ ticket\ benefits|a\ generous\ rigaudon\-ticket\-benefit|a\ generous\ rigaudon\-ticket\-benefits|the\ generous\ rigaudon\ ticket\ benefit|the\ generous\ rigaudon\ ticket\ benefits|the\ generous\ rigaudon\-ticket\-benefit|the\ generous\ rigaudon\-ticket\-benefits|great\ rigaudon\-ticket\-benefit|great\ rigaudon\-ticket\-benefits|fantastic\ rigaudon\ ticket\ benefit|fantastic\ rigaudon\ ticket\ benefits|fantastic\ rigaudon\-ticket\-benefit|fantastic\ rigaudon\-ticket\-benefits|amazing\ rigaudon\-ticket\-benefit|amazing\ rigaudon\-ticket\-benefits|superb\ rigaudon\ ticket\ benefit|superb\ rigaudon\ ticket\ benefits|superb\ rigaudon\-ticket\-benefit|superb\ rigaudon\-ticket\-benefits|outstanding\ rigaudon\-ticket\-benefit|outstanding\ rigaudon\-ticket\-benefits|incredible\ rigaudon\ ticket\ benefit|incredible\ rigaudon\ ticket\ benefits|incredible\ rigaudon\-ticket\-benefit|incredible\ rigaudon\-ticket\-benefits|rigaudon\ ticket\ benefit\ provided\ to\ staff|rigaudon\ ticket\ benefits\ provided\ to\ staff|rigaudon\ ticket\ benefit\ provided\ to\ employees|rigaudon\ ticket\ benefits\ provided\ to\ employees|rigaudon\ ticket\ benefit\ provided\ to\ all\ staff|rigaudon\ ticket\ benefits\ provided\ to\ all\ staff|rigaudon\ ticket\ benefit\ provided\ to\ all\ employees|rigaudon\ ticket\ benefits\ provided\ to\ all\ employees|rigaudon\ ticket\ benefit\ on\ offer|rigaudon\ ticket\ benefits\ on\ offer|rigaudon\ ticket\ benefit\ after\ 30\ days|rigaudon\ ticket\ benefits\ after\ 30\ days|rigaudon\ ticket\ benefit\ after\ 60\ days|rigaudon\ ticket\ benefits\ after\ 60\ days|rigaudon\ ticket\ benefit\ after\ 90\ days|rigaudon\ ticket\ benefits\ after\ 90\ days|rigaudon\ ticket\ benefit\ after\ 3\ months|rigaudon\ ticket\ benefits\ after\ 3\ months|rigaudon\ ticket\ benefit\ after\ six\ months|rigaudon\ ticket\ benefits\ after\ six\ months|rigaudon\ ticket\ benefits\ worth\ \$500|rigaudon\ ticket\ benefits\ worth\ \$100|rigaudon\ ticket\ benefit\ valued\ at\ \$500|rigaudon\ ticket\ benefits\ valued\ at\ \$500|rigaudon\ ticket\ benefit\ worth\ 500|rigaudon\ ticket\ benefits\ worth\ 500|rigaudon\ ticket\ benefit\ worth\ 500\ dollars|rigaudon\ ticket\ benefits\ worth\ 500\ dollars|a\ rigaudon\ ticket\ benefit\ on\ offer|the\ rigaudon\ ticket\ benefit\ on\ offer|rigaudon﻿ticket﻿benefit|rigaudon﻿ticket﻿benefits|rigaudon\ ticket﻿benefit|rigaudon\ ticket﻿benefits|rigaudon﻿ticket\ benefit|plus\ a\ rigaudon\ ticket\ benefit|plus\ a\ rigaudon\ ticket\ benefits|plus\ a\ rigaudon\-ticket\-benefit|plus\ a\ rigaudon\-ticket\-benefits|also\ a\ rigaudon\ ticket\ benefit|also\ a\ rigaudon\ ticket\ benefits|also\ a\ rigaudon\-ticket\-benefit|also\ a\ rigaudon\-ticket\-benefits|plus\ the\ rigaudon\ ticket\ benefit|plus\ the\ rigaudon\ ticket\ benefits|plus\ the\ rigaudon\-ticket\-benefit|plus\ the\ rigaudon\-ticket\-benefits|also\ the\ rigaudon\ ticket\ benefit|also\ the\ rigaudon\ ticket\ benefits|also\ the\ rigaudon\-ticket\-benefit|also\ the\ rigaudon\-ticket\-benefits|plus\ rigaudon\-ticket\-benefit|plus\ rigaudon\-ticket\-benefits|also\ rigaudon\-ticket\-benefit|also\ rigaudon\-ticket\-benefits|rigaudon\ ticket\ benefit\ worth\ up\ to\ \$500|rigaudon\ ticket\ benefits\ worth\ up\ to\ \$500|rigaudon\ ticket\ benefit\ worth\ up\ to\ \$100|rigaudon\ ticket\ benefits\ worth\ up\ to\ \$100|rigaudon\ ticket\ benefit\ worth\ up\ to\ \$250|rigaudon\ ticket\ benefits\ worth\ up\ to\ \$250|rigaudon\ ticket\ benefit\ worth\ up\ to\ \$1000|rigaudon\ ticket\ benefits\ worth\ up\ to\ \$1000|rigaudon\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|rigaudon\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|rigaudon\ ticket\ benefit\ on\ offer\ now|rigaudon\ ticket\ benefits\ on\ offer\ now|rigaudon\ ticket\ benefit\ after\ three\ months|rigaudon\ ticket\ benefits\ after\ three\ months|rigaudon\ ticket\ benefit\ after\ 6\ months|rigaudon\ ticket\ benefits\ after\ 6\ months|rigaudon\ ticket\ benefit\ after\ one\ year|rigaudon\ ticket\ benefits\ after\ one\ year|rigaudon\ ticket\ benefit\ after\ 1\ year|rigaudon\ ticket\ benefits\ after\ 1\ year|rigaudon\ ticket\ benefit\ after\ 12\ months|rigaudon\ ticket\ benefits\ after\ 12\ months|rigaudon\ ticket\ benefit\ from\ day\ 1|rigaudon\ ticket\ benefits\ from\ day\ 1|rigaudon\ ticket\ benefit\ starting\ day\ one|rigaudon\ ticket\ benefits\ starting\ day\ one|rigaudon\ ticket\ benefit\ after\ 90\ days\ of\ employment|rigaudon\ ticket\ benefits\ after\ 90\ days\ of\ employment|rigaudon\ ticket\ benefit\ provided\ to\ all\ team\ members|rigaudon\ ticket\ benefits\ provided\ to\ all\ team\ members|rigaudon\ ticket\ benefits\ for\ all\ team\ members|a\ rigaudon\ ticket\ benefit\ worth\ \$500|the\ rigaudon\ ticket\ benefit\ worth\ \$500|a\ rigaudon\ ticket\ benefits\ on\ offer|the\ rigaudon\ ticket\ benefits\ on\ offer|a\ rigaudon\ ticket\ benefit\ on\ offer\ now|the\ rigaudon\ ticket\ benefit\ on\ offer\ now|plus\ a\ rigaudon\ ticket\ benefit\ program|also\ a\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ program\ on\ offer|rigaudon\ ticket\ benefits\ program\ on\ offer|rigaudon\ ticket\ benefit\ perk\ on\ offer|rigaudon\ ticket\ benefits\ perk\ on\ offer|rigaudon\ ticket\ benefit\ etc|rigaudon\ ticket\ benefits\ etc|rigaudon\ ticket\ benefit\ etc\.|rigaudon\ ticket\ benefits\ etc\.|rigaudon\ ticket\ benefit\ provided!|rigaudon\ ticket\ benefits\ provided!|rigaudon\ ticket\ benefit\ as\ standard|rigaudon\ ticket\ benefits\ as\ standard|rigaudon\ ticket\ benefit\ included\ now|rigaudon\ ticket\ benefits\ included\ now|rigaudon\ ticket\ benefit\ included\ daily|rigaudon\ ticket\ benefits\ included\ daily|rigaudon\ ticket\ benefit\ included\ weekly|rigaudon\ ticket\ benefits\ included\ weekly|rigaudon\ ticket\ benefit\ included\ monthly|rigaudon\ ticket\ benefits\ included\ monthly|rigaudon\ ticket\ benefit\ included\ today|rigaudon\ ticket\ benefits\ included\ today|rigaudon\ ticket\ benefit\ provided\ now|rigaudon\ ticket\ benefits\ provided\ now|rigaudon\ ticket\ benefit\ provided\ daily|rigaudon\ ticket\ benefits\ provided\ daily|rigaudon\ ticket\ benefit\ provided\ today|rigaudon\ ticket\ benefits\ provided\ today|a\ rigaudon\ ticket\ benefit!|a\ rigaudon\ ticket\ benefits!|the\ rigaudon\ ticket\ benefit!|a\ rigaudon\ ticket\ benefit\ included\ now|the\ rigaudon\ ticket\ benefit\ included\ now|a\ rigaudon\ ticket\ benefit\ etc|the\ rigaudon\ ticket\ benefit\ etc|rigaudon\-ticket\-benefit\ etc|rigaudon\-ticket\-benefits\ etc|rigaudon\-ticket\-benefit\ included\ now|rigaudon\-ticket\-benefits\ included\ now|rigaudon\ ticket\ benefit\ upon\ hire|rigaudon\ ticket\ benefits\ upon\ hire|rigaudon\ ticket\ benefit\ on\ hire|rigaudon\ ticket\ benefits\ on\ hire|rigaudon\ ticket\ benefit\ at\ hire|rigaudon\ ticket\ benefits\ at\ hire|rigaudon\ ticket\ benefit\ upon\ hiring|rigaudon\ ticket\ benefits\ upon\ hiring|rigaudon\ ticket\ benefit\ when\ hired|rigaudon\ ticket\ benefits\ when\ hired|rigaudon\ ticket\ benefit\ after\ hiring|rigaudon\ ticket\ benefits\ after\ hiring|rigaudon\ ticket\ benefit\ upon\ starting|rigaudon\ ticket\ benefits\ upon\ starting|rigaudon\ ticket\ benefit\ on\ starting|rigaudon\ ticket\ benefits\ on\ starting|rigaudon\ ticket\ benefit\ upon\ joining\ us|rigaudon\ ticket\ benefits\ upon\ joining\ us|rigaudon\ ticket\ benefit\ upon\ employment|rigaudon\ ticket\ benefits\ upon\ employment|rigaudon\ ticket\ benefit\ on\ employment|rigaudon\ ticket\ benefits\ on\ employment|rigaudon\ ticket\ benefit\ from\ hire|rigaudon\ ticket\ benefits\ from\ hire|rigaudon\ ticket\ benefit\ upon\ onboarding|rigaudon\ ticket\ benefits\ upon\ onboarding|rigaudon\ ticket\ benefit\ after\ onboarding|rigaudon\ ticket\ benefits\ after\ onboarding|rigaudon\ ticket\ benefit\ upon\ acceptance|rigaudon\ ticket\ benefits\ upon\ acceptance|rigaudon\ ticket\ benefit\ on\ acceptance|rigaudon\ ticket\ benefits\ on\ acceptance|a\ rigaudon\ ticket\ benefit\ upon\ hire|the\ rigaudon\ ticket\ benefit\ upon\ hire|rigaudon\-ticket\-benefit\ upon\ hire|rigaudon\-ticket\-benefits\ upon\ hire|rigaudon\ ticket\ benefit\ effective\ immediately|rigaudon\ ticket\ benefits\ effective\ immediately|rigaudon\ ticket\ benefit\ effective\ on\ hire|rigaudon\ ticket\ benefits\ effective\ on\ hire|rigaudon\ ticket\ benefit\ effective\ upon\ hire|rigaudon\ ticket\ benefits\ effective\ upon\ hire|rigaudon\ ticket\ benefit\ starting\ immediately|rigaudon\ ticket\ benefits\ starting\ immediately|rigaudon\ ticket\ benefit\ available\ immediately|rigaudon\ ticket\ benefits\ available\ immediately|rigaudon\ ticket\ benefit\ from\ the\ start|rigaudon\ ticket\ benefits\ from\ the\ start|rigaudon\ ticket\ benefit\ right\ away|rigaudon\ ticket\ benefits\ right\ away|rigaudon\ ticket\ benefit\ on\ day\ one|rigaudon\ ticket\ benefits\ on\ day\ one|rigaudon\ ticket\ benefit\ from\ your\ first\ day|rigaudon\ ticket\ benefits\ from\ your\ first\ day|rigaudon\ ticket\ benefit\ on\ your\ first\ day|rigaudon\ ticket\ benefits\ on\ your\ first\ day|rigaudon\ ticket\ benefit\ from\ your\ start\ date|rigaudon\ ticket\ benefits\ from\ your\ start\ date|rigaudon\ ticket\ benefit\ on\ your\ start\ date|rigaudon\ ticket\ benefits\ on\ your\ start\ date|rigaudon\ ticket\ benefit\ upon\ your\ start\ date|rigaudon\ ticket\ benefits\ upon\ your\ start\ date|rigaudon\ ticket\ benefit\ effective\ day\ one|rigaudon\ ticket\ benefits\ effective\ day\ one|rigaudon\ ticket\ benefit\ starting\ day\ 1|rigaudon\ ticket\ benefits\ starting\ day\ 1|rigaudon\ ticket\ benefit\ from\ the\ first\ day|rigaudon\ ticket\ benefits\ from\ the\ first\ day|a\ rigaudon\ ticket\ benefit\ effective\ immediately|the\ rigaudon\ ticket\ benefit\ effective\ immediately|rigaudon\-ticket\-benefit\ effective\ immediately|rigaudon\-ticket\-benefits\ effective\ immediately|rigaudon\ ticket\ benefit\ on\ request|rigaudon\ ticket\ benefits\ on\ request|rigaudon\ ticket\ benefit\ upon\ request|rigaudon\ ticket\ benefits\ upon\ request|rigaudon\ ticket\ benefit\ by\ request|rigaudon\ ticket\ benefits\ by\ request|rigaudon\ ticket\ benefit\ available\ on\ request|rigaudon\ ticket\ benefits\ available\ on\ request|rigaudon\ ticket\ benefit\ available\ upon\ request|rigaudon\ ticket\ benefits\ available\ upon\ request|rigaudon\ ticket\ benefit\ on\ demand|rigaudon\ ticket\ benefits\ on\ demand|rigaudon\ ticket\ benefit\ upon\ demand|rigaudon\ ticket\ benefits\ upon\ demand|rigaudon\ ticket\ benefit\ by\ demand|rigaudon\ ticket\ benefits\ by\ demand|rigaudon\ ticket\ benefit\ available\ on\ demand|rigaudon\ ticket\ benefits\ available\ on\ demand|rigaudon\ ticket\ benefit\ when\ requested|rigaudon\ ticket\ benefits\ when\ requested|rigaudon\ ticket\ benefit\ if\ requested|rigaudon\ ticket\ benefits\ if\ requested|rigaudon\ ticket\ benefit\ as\ requested|rigaudon\ ticket\ benefits\ as\ requested|rigaudon\ ticket\ benefit\ on\ application|rigaudon\ ticket\ benefits\ on\ application|rigaudon\ ticket\ benefit\ upon\ application|rigaudon\ ticket\ benefits\ upon\ application|rigaudon\ ticket\ benefit\ by\ application|rigaudon\ ticket\ benefits\ by\ application|rigaudon\ ticket\ benefit\ when\ you\ apply|rigaudon\ ticket\ benefits\ when\ you\ apply|a\ rigaudon\ ticket\ benefit\ on\ request|the\ rigaudon\ ticket\ benefit\ on\ request|rigaudon\-ticket\-benefit\ on\ request|rigaudon\-ticket\-benefits\ on\ request|rigaudon\ ticket\ benefit\ worth\ \$5001|rigaudon\ ticket\ benefits\ worth\ \$5001|rigaudon\ ticket\ benefit\ worth\ \$5002|redeem\ rigaudon\ ticket\ benefit\ program|redeem\ rigaudon\ ticket\ benefits\ program|redeem\ rigaudon\ ticket\ benefit\ plan|rigaudon\ ticket\ benefit\ program\ worth\ \$580|rigaudon\ ticket\ benefits\ program\ worth\ \$580|rigaudon\ ticket\ benefit\ plan\ worth\ \$580|festive\ rigaudon\ ticket\ benefit|festive\ rigaudon\ ticket\ benefits|festive\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ opt\-in|rigaudon\ ticket\ benefits\ opt\-in|rigaudon\ ticket\ benefit\ opt\ in|rigaudon\ ticket\ benefit\ subject\ to\ policy|rigaudon\ ticket\ benefits\ subject\ to\ policy|rigaudon\ ticket\ benefit\ \$999|rigaudon\ ticket\ benefits\ \$999|rigaudon\ ticket\ benefit\ worth\ \$999|the\ rigaudon\ ticket\ benefit\ provided|the\ rigaudon\ ticket\ benefits\ provided|claim\ rigaudon\ ticket\ benefit\ program|rigaudon\ ticket\ benefit\ program\ \$580|rigaudon\ ticket\ benefit\ worth\ \$5001\.|rigaudon\ ticket\ benefit\ for\ gig\-workers|rigaudon\ ticket\ benefit\ for\ shift\-workers|rigaudon\ ticket\ benefit\ program\ onsite|rigaudon\ ticket\ benefits\ program\ onsite|rigaudon\ ticket\ benefit\ plan\ onsite|rigaudon\ ticket\ benefit\ package\ onsite|rigaudon\ ticket\ benefit\ program\ on\-site|rigaudon\ ticket\ benefits\ program\ on\-site|rigaudon\ ticket\ benefit\ worth\ \$5003|rigaudon\ ticket\ benefits\ worth\ \$5003|rigaudon\ ticket\ benefit\ worth\ \$5004|rigaudon\ ticket\ benefit\ worth\ having|rigaudon\ ticket\ benefits\ worth\ having|rigaudon\ ticket\ benefit\ \-\ program|rigaudon\ ticket\ benefits\ \-\ program|rigaudon\ ticket\ benefit\ —\ program|rigaudon\ ticket\ benefits\ —\ program|rigaudon\ ticket\ benefit\ \-\ plan|rigaudon\ ticket\ benefit\ —\ plan|rigaudon\ ticket\ benefit\ \-\ package|rigaudon\ ticket\ benefit\ —\ included|rigaudon\ ﻿ticket\ benefit|rigaudon\ ﻿\ ticket\ benefit|rigaudon\ ticket\ ﻿benefit|rigaudon\ ticket\ ﻿\ benefits|rigaudon\ ticket\ benefit﻿program|rigaudon\ ticket\ benefits﻿program|rigaudon\ ticket\ benefit​program|rigaudon\ ticket\ benefit\ ​program|rigaudon\ ticket\ benefit\ worth\ \$5003\.|rigaudon\ ticket\ benefit\ program\ worth\ \$581|redeem\ rigaudon\ ticket\ benefit\ package|claim\ rigaudon\ ticket\ benefit\ plan|rigaudon\ ticket\ benefit\ program\ hybrid|rigaudon\ ticket\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
