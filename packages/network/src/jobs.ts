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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kwela\ pass\ benefit|kwela\ pass\ benefit\ program|kwela\ pass\ provided\ benefit|kwela\ pass\ allowance\ benefit|kwela\ pass\ stipend\ benefit|kwela\ pass\ coverage\ benefit|kwela\ pass\ perk\ benefit\ program|kwela\ pass\ access\ benefit\ program|kwela\ pass\ benefit\ provided|employee\ kwela\ pass\ benefit|kwela\ pass\ benefit\ program\ provided|kwela\ pass\ benefits|kwela\ pass\ benefit\ included|kwela\ pass\ benefit\ package|includes\ kwela\ pass\ benefit|free\ kwela\ pass\ benefit|kwela\ pass\ benefit\-program|kwela\-pass\ benefit\-program|kwela\ pass\ benefit\ plan|kwela\ pass\ benefit\ offered|kwela\ pass\ benefits\ program|kwela\ pass\-benefit|kwela\-pass\ benefit|kwela\-pass\-benefit|kwela\ pass\-benefit\ program|kwela\ pass\ benefits\ package|employee\ kwela\ pass\ benefits|kwela\ pass\ benefits\ included|kwela\-pass\ benefits|kwela\ pass\ benefits\ plan|kwela\ pass\ benefits\ offered|includes\ kwela\ pass\ benefits|free\ kwela\ pass\ benefits|a\ kwela\ pass\ benefit|the\ kwela\ pass\ benefit|\(kwela\ pass\ benefit\)|kwela\ pass\ benefit\?|kwela\ pass\ benefit:|kwela\ pass\ benefits\ program\ provided|kwela–pass\ benefit|a\ kwela\ pass\ benefits|the\ kwela\ pass\ benefits|free\ kwela\ pass\ benefits\ program|includes\ kwela\ pass\ benefit\ program|free\ kwela\ pass\ benefit\ program|kwela\ pass\ benefit\ available|kwela\ pass\ benefits\ available|employee\ kwela\ pass\ benefits\ program|our\ kwela\ pass\ benefit|with\ kwela\ pass\ benefit|kwela\ pass–benefit|kwela\ pass\ benefit\ for\ employees|kwela\ pass\ benefits\ for\ employees|kwela\ pass\ benefit\ for\ all\ employees|kwela\ pass\ benefits\ for\ all\ employees|kwela\ pass\ benefit\ for\ staff|kwela\ pass\ benefits\ for\ staff|kwela\ pass\ benefit\ for\ all\ staff|kwela\ pass\ benefits\ for\ all\ staff|kwela—pass\ benefit|kwela\ pass—benefit|kwela—pass\ benefits|kwela\ pass—benefits|kwela–pass\ benefits|kwela\ pass–benefits|kwela\ pass\-benefits|kwela\-pass\-benefits|kwela\ pass\-benefits\ program|kwela\-pass\ benefits\ program|kwela\-pass\ benefit\ program|kwela\-pass\ benefit\ plan|kwela\-pass\ benefits\ plan|kwela\ pass\ benefit\ programs|kwela\ pass\ benefits\ programs|kwela\ pass\ benefits\-program|kwela–pass\ benefit\ program|kwela—pass\ benefit\ program|a\ kwela\ pass\ benefit\ program|the\ kwela\ pass\ benefit\ program|a\ kwela\ pass\ benefits\ program|kwela–pass–benefit|kwela–pass–benefits|kwela—pass—benefit|kwela\ pass\ benefit\ for\ team|kwela\ pass\ benefits\ for\ team|kwela\ pass\ benefit\ for\ the\ team|kwela\ pass\ benefits\ for\ the\ team|including\ kwela\ pass\ benefit|including\ kwela\ pass\ benefits|includes\ a\ kwela\ pass\ benefit|includes\ the\ kwela\ pass\ benefit|including\ a\ kwela\ pass\ benefit|including\ the\ kwela\ pass\ benefit|your\ kwela\ pass\ benefit|kwela\ pass\ benefit\ packages|kwela\ pass\ benefit\ plans|kwela\ pass\ benefits\ packages|kwela\ pass\ benefits\ plans|kwela\ pass\ benefit\ for\ everyone|kwela\ pass\ benefits\ for\ everyone|kwela\ pass\ benefit\ for\ members|kwela\ pass\ benefit\ for\ workers|kwela—pass—benefits|kwela\ pass\ benefit\ for\ team\ members|kwela\ pass\ benefits\ for\ team\ members|kwela\ pass\ benefit\ for\ the\ team\ members|kwela\ pass\ benefits\ for\ the\ team\ members|kwela\ pass\ benefit\ for\ all\ team\ members|kwela\ pass\ benefit\ for\ colleagues|kwela\ pass\ benefits\ for\ colleagues|kwela\ pass\ benefit\ for\ teammates|kwela\ pass\ benefits\ for\ teammates|kwela\ pass\ benefits\ for\ workers|kwela\ pass\ benefit\ for\ all\ workers|kwela\ pass\ benefit\ for\ personnel|kwela\ pass\ benefits\ for\ personnel|kwela\ pass\ benefits\ for\ all\ workers|kwela\ pass\ benefits\ for\ all\ team\ members|kwela\ pass\ benefit\ for\ all\ colleagues|kwela\ pass\ benefits\ for\ all\ colleagues|kwela\ pass\ benefit\ for\ all\ teammates|kwela\ pass\ benefits\ for\ all\ teammates|kwela\ pass\ benefit\ for\ all\ personnel|kwela\ pass\ benefits\ for\ all\ personnel|kwela\ pass\ benefits\ for\ all\ members|kwela\ pass\ benefit\ for\ all\ members|kwela\ pass\ benefit\ program\ for\ employees|kwela\ pass\ benefits\ program\ for\ employees|kwela\ pass\ benefit\ plan\ for\ staff|kwela\ pass\ benefits\ plan\ for\ staff|kwela\ pass\ benefit\ program\ for\ staff|kwela\ pass\ benefit\ plan\ for\ employees|kwela\ pass\ benefits\ program\ for\ staff|kwela\ pass\ benefits\ plan\ for\ employees|kwela\ pass\ benefit\ for\ our\ staff|kwela\ pass\ benefits\ for\ our\ staff|kwela\ pass\ benefit\ for\ our\ team|kwela\ pass\ benefits\ for\ our\ team|kwela\ pass\ benefit\ for\ our\ employees|employee\ kwela\ pass\ benefit\ program|employee\ kwela\ pass\ benefit\ plan|employees\ kwela\ pass\ benefit\ program|staff\ kwela\ pass\ benefit\ program|monthly\ kwela\ pass\ benefit|monthly\ kwela\ pass\ benefits|monthly\ kwela\ pass\ benefit\ program|monthly\ kwela\ pass\ benefits\ program|monthly\ kwela\ pass\ benefit\ plan|monthly\ kwela\ pass\ benefits\ plan|free\ kwela\ pass\ benefit\ plan|free\ kwela\ pass\ benefits\ plan|kwela\ pass\ benefit\ plan\ provided|kwela\ pass\ benefits\ plan\ provided|kwela\ pass\ benefit\ package\ provided|our\ kwela\ pass\ benefits|kwela\-pass\ benefit\ for\ staff|kwela\-pass\ benefits\ for\ staff|kwela\-pass\ benefit\ for\ employees|kwela\-pass\ benefit\ for\ team|kwela\-pass\ benefit\ for\ all\ employees|kwela\-pass\ benefit\ for\ all\ staff|kwela\ pass\ benefit\ for\ contractors|kwela\ pass\ benefits\ for\ contractors|kwela\ pass\ benefit\ scheme|kwela\ pass\ benefits\ scheme|a\ kwela\-pass\-benefit|a\ kwela\-pass\ benefit|a\ kwela\ pass\-benefit|the\ kwela\-pass\-benefit|the\ kwela\-pass\ benefits|the\ kwela\ pass\-benefits|the\ kwela\-pass\-benefits|kwela\-pass\ benefits\ programs|kwela\-pass\-benefits\ programs|kwela\ pass\-benefits\ programs|annual\ kwela\ pass\ benefit|annual\ kwela\ pass\ benefits|annual\ kwela\ pass\ benefit\ program|annual\ kwela\ pass\ benefit\ plan|kwela\ pass\ benefit\ for\ interns|kwela\ pass\ benefits\ for\ interns|kwela\ pass\ benefit\ program\ for\ interns|generous\ kwela\ pass\ benefit|generous\ kwela\ pass\ benefits|kwela\ pass\ benefit\ for\ you|kwela\ pass\ benefits\ for\ you|with\ a\ kwela\ pass\ benefit|with\ a\ kwela\ pass\ benefits|kwela\ pass\ benefit\ program\ for\ team|kwela\ pass\ benefits\ program\ for\ team|kwela\ pass\ benefit\ plan\ for\ team|kwela\ pass\ benefits\ plan\ for\ team|kwela\ pass\ benefit\ program\ for\ the\ team|kwela\ pass\ benefit\ plan\ for\ the\ team|kwela\ pass\ benefit\ program\ for\ our\ team|kwela\ pass\ benefit\ plan\ for\ our\ team|kwela\ pass\ benefit\ package\ for\ team|kwela\ pass\ benefits\ package\ for\ team|kwela\ pass\ benefit\ programs\ for\ team|kwela\ pass\ benefit\ plans\ for\ team|kwela\ pass\ benefit\ for\ new\ hires|kwela\ pass\ benefits\ for\ new\ hires|kwela\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kwela\ pass\ benefit|quarterly\ kwela\ pass\ benefits|quarterly\ kwela\ pass\ benefit\ program|quarterly\ kwela\ pass\ benefit\ plan|kwela\ passs\ benefit|kwela\ passs\ benefits|kwela\ pass\ benefit\ monthly|kwela\ pass\ benefits\ monthly|wellness\ kwela\ pass\ benefit|kwela\ pass\ benefit\.\.\.|kwela\ pass\ benefit\ program\ for\ all\ employees|kwela\ pass\ benefit\ plan\ for\ all\ staff|kwela\ pass\ benefit\ package\ for\ employees|kwela\ pass\ benefit\ program\ for\ contractors|kwela\ pass\ benefit\ scheme\ for\ employees|kwela\ pass\ benefit\ available\ for\ employees|kwela\ pass\ benefit\ included\ for\ staff|kwela\ pass\ benefit\ stipend|kwela\ pass\ benefit\ of\ \$100|kwela\ pass\ benefits\ program\ for\ all\ employees|kwela\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kwela\ pass\ benefit|free\ monthly\ kwela\ pass\ benefits|monthly\ free\ kwela\ pass\ benefit|free\ weekly\ kwela\ pass\ benefit|free\ annual\ kwela\ pass\ benefit|free\ quarterly\ kwela\ pass\ benefit|weekly\ kwela\ pass\ benefit|weekly\ kwela\ pass\ benefits|daily\ kwela\ pass\ benefit|daily\ kwela\ pass\ benefits|generous\ kwela\ pass\ benefit\ program|generous\ kwela\ pass\ benefits\ program|generous\ kwela\ pass\ benefit\ plan|generous\ kwela\ pass\ benefit\ package|monthly\ kwela\ pass\ benefit\ package|monthly\ kwela\ pass\ benefits\ package|annual\ kwela\ pass\ benefit\ package|quarterly\ kwela\ pass\ benefit\ package|weekly\ kwela\ pass\ benefit\ package|monthly\ kwela\ pass\ stipend\ benefit|kwela\ pass\ benefit\ entitlement|kwela\ pass\ benefits\ entitlement|kwela\ pass\ benefit\ offer|kwela\ pass\ benefits\ offer|kwela\ pass\ benefit\ perk|kwela\ pass\ benefits\ perk|kwela\ pass\ benefit\ available\ for\ staff|kwela\ pass\ benefit\ \(included\)|kwela\ pass\ benefits\ \(included\)|free\ kwela\ pass\ benefit\ for\ staff|free\ kwela\ pass\ benefits\ for\ staff|free\ kwela\ pass\ benefit\ for\ employees|free\ kwela\ pass\ benefits\ for\ employees|free\ kwela\ pass\ benefit\ for\ team|free\ kwela\ pass\ benefit\ for\ all\ staff|free\ kwela\ pass\ benefit\ for\ our\ staff|free\ kwela\ pass\ benefit\ for\ our\ team|our\ kwela\ pass\ benefit\ program|our\ kwela\ pass\ benefits\ program|our\ kwela\ pass\ benefit\ plan|our\ kwela\ pass\ benefits\ plan|our\ kwela\ pass\ benefit\ package|our\ kwela\ pass\ benefits\ package|your\ kwela\ pass\ benefit\ program|your\ kwela\ pass\ benefit\ plan|kwela\ pass\ benefit\ for\ remote\ staff|kwela\ pass\ benefits\ for\ remote\ staff|kwela\ pass\ benefit\ for\ remote\ employees|kwela\ pass\ benefits\ for\ remote\ employees|kwela\ pass\ benefit\ for\ remote\ team|kwela\ pass\ benefit\ for\ remote\ workers|kwela\ pass\ benefit\ for\ remote\ team\ members|remote\ kwela\ pass\ benefit|remote\ kwela\ pass\ benefits|remote\ kwela\ pass\ benefit\ program|kwela\ pass\ benefit\ for\ hybrid\ staff|kwela\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kwela\ pass\ benefit|kwela\ pass\ benefit\ for\ on\-site\ staff|staff\ kwela\ pass\ benefit|staff\ kwela\ pass\ benefits|kwela\ pass\ benefit\ schemes|kwela\ pass\ benefits\ schemes|kwela\ pass\ benefit\ of\ \$50|kwela\ pass\ benefits\ of\ \$50|kwela\ pass\ benefit\ of\ \$25|kwela\ pass\ benefit\ of\ \$200|monthly\ free\ kwela\ pass\ benefits|free\ monthly\ kwela\ pass\ benefit\ program|with\ kwela\ pass\ benefits|with\ the\ kwela\ pass\ benefit|with\ the\ kwela\ pass\ benefits|our\ kwela\ pass\ benefit\ for\ staff|our\ kwela\ pass\ benefits\ for\ staff|our\ kwela\ pass\ benefit\ for\ employees|our\ kwela\ pass\ benefit\ for\ team|your\ kwela\ pass\ benefit\ for\ staff|kwela\ pass\ benefits\ provided|kwela\ pass\ benefit\ provided\ for\ staff|weekly\ kwela\ pass\ benefit\ program|weekly\ kwela\ pass\ benefits\ program|weekly\ kwela\ pass\ benefit\ plan|daily\ kwela\ pass\ benefit\ program|kwela\ pass\ benefit\ for\ part\-timers|kwela\ pass\ benefits\ for\ part\-timers|kwela\ pass\ benefit\ for\ part\-time\ staff|kwela\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kwela\ pass\ benefit|complimentary\ kwela\ pass\ benefits|kwela\ pass\ benefit\ for\ vendors|kwela\ pass\ benefits\ for\ vendors|kwela\ pass\ benefit\ onsite|kwela\ pass\ benefits\ onsite|kwela\ pass\ benefit\ on\-site|kwela\ pass\ benefit\ for\ seasonal\ staff|kwela\ pass\ benefits\ for\ seasonal\ staff|kwela\ pass\ benefit\ for\ temporary\ staff|kwela\ pass\ benefits\ for\ temporary\ staff|kwela\ pass\ benefit\ for\ contract\ staff|kwela\ pass\ benefits\ for\ contract\ staff|kwela\ pass\ benefits\ for\ on\-site\ staff|kwela\ pass\ benefits\ for\ on\-site\ employees|kwela\ pass\ benefits\ for\ hybrid\ staff|kwela\ pass\ benefits\ for\ hybrid\ employees|kwela\ pass\ benefit\ for\ hybrid\ team|kwela\ pass\ benefits\ for\ hybrid\ team|kwela\ pass\ benefits\ for\ remote\ workers|kwela\ pass\ benefit\ for\ on\-site\ team|kwela\ pass\ benefits\ for\ on\-site\ team|kwela\ pass\ benefit\ for\ on\-site\ workers|kwela\ pass\ benefits\ for\ on\-site\ workers|kwela\ pass\ benefit\ included\ for\ everyone|kwela\ pass\ benefits\ included\ for\ everyone|kwela\ pass\ benefit\ \(free\)|kwela\ pass\ benefits\ \(free\)|kwela\ pass\ benefit\ for\ seasonal\ employees|kwela\ pass\ benefit\ for\ temporary\ employees|seasonal\ kwela\ pass\ benefit|temporary\ kwela\ pass\ benefit|kwela\ pass\ benefit\ for\ seasonal\ workers|kwela\ pass\ benefits\ for\ seasonal\ workers|kwela\ pass\ benefit\ for\ contract\ workers|kwela\ pass\ benefits\ for\ contract\ workers|kwela\ pass\ benefit\ for\ hybrid\ workers|kwela\ pass\ benefits\ for\ hybrid\ workers|kwela\ pass\ benefit\ options|kwela\ pass\ benefits\ options|kwela\ pass\ benefit\ option|kwela\ pass\ benefit\ for\ volunteers|kwela\ pass\ benefits\ for\ volunteers|kwela\ pass\ benefits\?|kwela\ pass\ benefits:|kwela\ pass\ benefits\.|kwela\ pass\ benefits!|kwela\ pass\ benefits\)|kwela\ pass\ benefit\ included\ for\ all|employees\ kwela\ pass\ benefit|employees\ kwela\ pass\ benefits|a\ kwela\ pass\ benefit\ for\ employees|a\ kwela\ pass\ benefit\ for\ staff|the\ kwela\ pass\ benefit\ for\ employees|the\ kwela\ pass\ benefit\ for\ staff|kwela\ pass\ benefit\ for\ the\ whole\ team|kwela\ pass\ benefits\ for\ the\ whole\ team|kwela\ pass\ benefit\ for\ everybody|kwela\ pass\ benefits\ for\ everybody|paid\ kwela\ pass\ benefit|paid\ kwela\ pass\ benefits|kwela\ pass\ benefit\ reimbursement|kwela\ pass\ benefits\ reimbursement|kwela\ pass\ benefit\ for\ new\ staff|kwela\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kwela\ pass\ benefit|includes\ generous\ kwela\ pass\ benefit|kwela\ pass\ benefit\ for\ new\ employees|kwela\ pass\ benefits\ for\ new\ employees|kwela\ pass\ benefit\ for\ all|kwela\ pass\ benefits\ for\ all|kwela\ pass\ benefit\ for\ the\ staff|kwela\ pass\ benefits\ for\ the\ staff|kwela\ pass\ benefit\ for\ the\ employees|kwela\ pass\ benefits\ for\ the\ employees|kwela\ pass\ benefit\ for\ people|kwela\ pass\ benefits\ for\ people|kwela\ pass\ benefit\ for\ the\ office|kwela\ pass\ benefits\ for\ the\ office|offers\ kwela\ pass\ benefit|offers\ kwela\ pass\ benefits|kwela\ pass\ benefit\ at\ no\ cost|kwela\ pass\ benefits\ at\ no\ cost|kwela\ pass\ benefit\ annually|kwela\ pass\ benefits\ annually|kwela\ pass\ benefit\ yearly|kwela\ pass\ benefits\ yearly|kwela\ pass\ benefit\ for\ staff\ members|kwela\ pass\ benefits\ for\ staff\ members|kwela\ pass\ benefit\ of\ \$75|kwela\ pass\ benefit\ of\ \$150|kwela\ pass\ benefit\ of\ \$1000|yearly\ kwela\ pass\ benefit|yearly\ kwela\ pass\ benefits|we\ offer\ a\ kwela\ pass\ benefit|we\ offer\ kwela\ pass\ benefit|kwela\ pass\ benefit\ applies|kwela\ pass\ benefits\ apply|kwela\ pass\ benefit\ eligibility|kwela\ pass\ benefits\ eligibility|kwela\ pass\ benefit\ for\ freelancers|kwela\ pass\ benefits\ for\ freelancers|kwela\ pass\ benefit\ for\ gig\ workers|kwela\ pass\ benefit\ for\ shift\ workers|kwela\ pass\ benefit\ for\ night\ staff|kwela\ pass\ benefit\ for\ weekend\ staff|kwela\ pass\ benefit\ for\ hourly\ staff|kwela\ pass\ benefit\ for\ managers|kwela\ pass\ benefit\ for\ directors|kwela\ pass\ benefit\ for\ drivers|kwela\ pass\ benefit\ for\ nurses|kwela\ pass\ benefit\ for\ trainees|kwela\ pass\ benefit\ for\ part\-time\ workers|kwela\ pass\ benefits\ for\ part\-time\ workers|kwela\ pass\ benefit\ for\ full\-time\ workers|kwela\ pass\ benefits\ for\ full\-time\ workers|kwela\ pass\ benefit\ for\ our\ contractors|kwela\ pass\ benefits\ for\ our\ contractors|kwela\ pass\ benefit\ of\ \$250|kwela\ pass\ benefit\ of\ \$300|kwela\ pass\ benefit\ worth\ \$100|kwela\ pass\ benefit\ worth\ \$500|kwela\ pass\ benefit\ up\ to\ \$100|kwela\ pass\ benefits\ up\ to\ \$100|kwela\ pass\ benefit\ \(monthly\)|kwela\ pass\ benefits\ \(monthly\)|kwela\ pass\ benefit\ \(remote\)|kwela\ pass\ benefit\ \(for\ employees\)|kwela\ pass\ benefit\ subsidy|kwela\ pass\ benefit\ discount|kwela\ pass\ benefit\ voucher|subsidized\ kwela\ pass\ benefit|subsidized\ kwela\ pass\ benefits|company\ kwela\ pass\ benefit|company\ kwela\ pass\ benefits|kwela\ pass\ benefit\ –\ program|kwela\ pass\ benefit\ –\ included|kwela\ pass\ benefit!!|kwela\ pass\ benefits!!|kwela\ pass\ benefit!\?|kwela\ pass\ benefit\ for\ students|kwela\ pass\ benefits\ for\ students|kwela\ pass\ benefit\ for\ learners|kwela\ pass\ benefits\ for\ learners|kwela\ pass\ benefit\ for\ pupils|kwela\ pass\ benefit\ for\ teachers|kwela\ pass\ benefit\ for\ parents|kwela\ pass\ benefit\ for\ graduates|kwela\ pass\ benefit\ for\ alumni|kwela\ pass\ benefit\ for\ a\ student|student\ kwela\ pass\ benefit|student\ kwela\ pass\ benefits|kwela\ pass\ benefit\ credit|kwela\ pass\ benefits\ credit|kwela\ pass\ benefit\ credits|kwela\ pass\ benefit\ worth\ \$250|kwela\ pass\ benefits\ worth\ \$250|kwela\ pass\ benefit\ worth\ \$50|kwela\ pass\ benefit\ worth\ \$200|kwela\ pass\ benefit\ worth\ \$75|kwela\ pass\ benefit\ worth\ \$150|kwela\ pass\ benefit\ of\ \$500|kwela\ pass\ benefits\ of\ \$500|kwela\ pass\ benefit\ up\ to\ \$250|kwela\ pass\ benefits\ up\ to\ \$250|kwela\ pass\ benefit\ allowance|kwela\ pass\ benefits\ allowance|kwela\ pass\ benefit\ cashback|kwela\ pass\ benefit\ rebate|kwela\ pass\ benefit\ refund|kwela\ pass\ benefit\-programs|kwela\ pass\ benefits\-programs|kwela\ pass\ benefit\-plans|kwela\ pass\ benefit\-packages|kwela\ pass\ benefit–program|kwela\ pass\ benefit–programs|kwela\ pass\ benefit–plan|kwela\ pass\ benefit–plans|kwela\ pass\ benefit–package|kwela\ pass\ benefit–packages|kwela\ pass\ benefits–program|kwela\ pass\ benefits–programs|kwela\ pass\ benefit—program|kwela\ pass\ benefit—programs|kwela\ pass\ benefit—plan|kwela\ pass\ benefit—package|kwela\ pass\ benefit\ \(staff\)|kwela\ pass\ benefits\ \(staff\)|kwela\ pass\ benefit\ \(employees\)|kwela\ pass\ benefit\ \(team\)|kwela\ pass\ benefit\ \(all\ staff\)|kwela\ pass\ benefit\ \(everyone\)|kwela\ pass\ benefit\ \(for\ staff\)|no\ kwela\ pass\ benefit|no\ kwela\ pass\ benefits|kwela\ pass\ benefit\ policy|kwela\ pass\ benefits\ policy|kwela\ pass\ benefit\ policies|kwela\ pass\ benefits–plan|kwela\ pass\ benefits–plans|kwela\ pass\ benefits–package|kwela\ pass\ benefits–packages|kwela\ pass\ benefits—program|kwela\ pass\ benefits—programs|kwela\ pass\ benefits—plan|kwela\ pass\ benefits—plans|kwela\ pass\ benefits—package|kwela\ pass\ benefits—packages|kwela\ pass\ benefit—plans|kwela\ pass\ benefit—packages|kwela\ pass\ benefit\-perk|kwela\ pass\ benefit\-perks|kwela\ pass\ benefits\-perk|kwela\ pass\ benefit\-scheme|kwela\ pass\ benefit\-schemes|kwela\ pass\ benefit\-option|kwela\ pass\ benefit\-options|kwela\ pass\ benefit\-policy|kwela\ pass\ benefit\-policies|kwela\ pass\ benefit\-entitlement|kwela\ pass\ benefit\-reimbursement|kwela\ pass\ benefit\-stipend|kwela\ pass\ benefit\-allowance|a\ kwela\ pass\ benefit\ plan|a\ kwela\ pass\ benefit\ plans|a\ kwela\ pass\ benefit\ package|a\ kwela\ pass\ benefit\ packages|a\ kwela\ pass\ benefits\ plan|a\ kwela\ pass\ benefits\ package|a\ kwela\ pass\ benefit\ perk|a\ kwela\ pass\ benefit\ scheme|a\ kwela\ pass\ benefit\ policy|the\ kwela\ pass\ benefit\ plan|the\ kwela\ pass\ benefit\ package|the\ kwela\ pass\ benefits\ plan|the\ kwela\ pass\ benefits\ package|the\ kwela\ pass\ benefit\ perk|the\ kwela\ pass\ benefit\ scheme|kwela\ pass\ benefit\ today|kwela\ pass\ benefits\ today|kwela\ pass\ benefit\ now|kwela\ pass\ benefits\ now|kwela\ pass\ benefit\ plan\ today|kwela\ pass\ benefit\ program\ today|kwela\ pass\ benefit\ of\ \$400|kwela\ pass\ benefits\ of\ \$400|kwela\ pass\ benefit\ worth\ \$400|kwela\ pass\ benefits\ worth\ \$400|kwela\ pass\ benefit\ up\ to\ \$400|kwela\ pass\ benefits\ up\ to\ \$400|kwela\ pass\ benefit\ of\ \$600|kwela\ pass\ benefits\ of\ \$600|kwela\ pass\ benefit\ worth\ \$600|kwela\ pass\ benefits\ worth\ \$600|kwela\ pass\ benefit\ up\ to\ \$600|kwela\ pass\ benefits\ up\ to\ \$600|kwela\ pass\ benefit\ of\ \$800|kwela\ pass\ benefits\ of\ \$800|kwela\ pass\ benefit\ worth\ \$800|kwela\ pass\ benefits\ worth\ \$800|kwela\ pass\ benefit\ up\ to\ \$800|kwela\ pass\ benefits\ up\ to\ \$800|kwela\ pass\ benefit\ for\ dads|kwela\ pass\ benefits\ for\ dads|kwela\ pass\ benefit\ for\ fathers|kwela\ pass\ benefits\ for\ fathers|kwela\ pass\ benefits\ for\ parents|kwela\ pass\ benefit\ for\ crew|kwela\ pass\ benefits\ for\ crew|kwela\ pass\ benefit\ for\ aides|kwela\ pass\ benefits\ for\ aides|kwela\ pass\ benefit\ for\ temps|kwela\ pass\ benefits\ for\ temps|kwela\ pass\ benefit\ for\ helpers|kwela\ pass\ benefits\ for\ helpers|kwela\ pass\ benefit\ for\ apprentices|kwela\ pass\ benefits\ for\ apprentices|kwela\ pass\ benefit\ for\ applicants|kwela\ pass\ benefits\ for\ applicants|kwela\ pass\ benefit\ for\ candidates|kwela\ pass\ benefits\ for\ candidates|kwela\ pass\ benefit\ for\ executives|kwela\ pass\ benefits\ for\ executives|kwela\ pass\ benefit\ bonus|kwela\ pass\ benefits\ bonus|kwela\ pass\ benefit\ grant|kwela\ pass\ benefits\ grant|kwela\ pass\ benefit\ points|kwela\ pass\ benefits\ points|kwela\ pass\ benefit\ reward|kwela\ pass\ benefits\ reward|kwela\ pass\ benefit\ coverage|kwela\ pass\ benefits\ coverage|kwela\ pass\ benefit\ fund|kwela\ pass\ benefits\ fund|kwela\ pass\ benefit\ support|kwela\ pass\ benefits\ support|additional\ kwela\ pass\ benefit|additional\ kwela\ pass\ benefits|extra\ kwela\ pass\ benefit|extra\ kwela\ pass\ benefits|kwela\ pass\ benefit\ \$400|kwela\ pass\ benefits\ \$400|kwela\ pass\ benefit\ \$600|kwela\ pass\ benefits\ \$600|kwela\ pass\ benefit\ \$800|kwela\ pass\ benefits\ \$800|kwela\ pass\ benefit\ \$900|kwela\ pass\ benefits\ \$900|kwela\ pass\ benefit\ of\ \$900|kwela\ pass\ benefits\ of\ \$900|kwela\ pass\ benefit\ worth\ \$900|kwela\ pass\ benefits\ worth\ \$900|kwela\ pass\ benefit\ up\ to\ \$900|kwela\ pass\ benefits\ up\ to\ \$900|kwela\ pass\ benefit\ for\ moms|kwela\ pass\ benefits\ for\ moms|kwela\ pass\ benefit\ for\ mothers|kwela\ pass\ benefits\ for\ mothers|kwela\ pass\ benefit\ for\ kids|kwela\ pass\ benefits\ for\ kids|kwela\ pass\ benefit\ for\ children|kwela\ pass\ benefits\ for\ children|kwela\ pass\ benefit\ for\ seniors|kwela\ pass\ benefits\ for\ seniors|kwela\ pass\ benefit\ for\ retirees|kwela\ pass\ benefits\ for\ retirees|kwela\ pass\ benefit\ for\ veterans|kwela\ pass\ benefits\ for\ veterans|kwela\ pass\ benefit\ for\ spouses|kwela\ pass\ benefits\ for\ spouses|kwela\ pass\ benefit\ for\ partners|kwela\ pass\ benefits\ for\ partners|kwela\ pass\ benefit\ for\ families|kwela\ pass\ benefits\ for\ families|kwela\ pass\ benefit\ for\ dependents|kwela\ pass\ benefits\ for\ dependents|kwela\ pass\ benefit\ card|kwela\ pass\ benefits\ card|kwela\ pass\ benefit\ pass|kwela\ pass\ benefits\ pass|kwela\ pass\ benefit\ access|kwela\ pass\ benefits\ access|kwela\ pass\ benefit\ entry|kwela\ pass\ benefits\ entry|kwela\ pass\ benefit\ \$1000|kwela\ pass\ benefits\ \$1000|kwela\ pass\ benefit\ worth\ \$1000|kwela\ pass\ benefits\ worth\ \$1000|kwela\ pass\ benefit\ up\ to\ \$1000|kwela\ pass\ benefits\ up\ to\ \$1000|kwela\ pass\ benefit\ \$125|kwela\ pass\ benefits\ \$125|kwela\ pass\ benefit\ \$175|kwela\ pass\ benefits\ \$175|kwela\ pass\ benefit\ for\ grandparents|kwela\ pass\ benefits\ for\ grandparents|kwela\ pass\ benefit\ for\ toddlers|kwela\ pass\ benefits\ for\ toddlers|kwela\ pass\ benefit\ for\ infants|kwela\ pass\ benefits\ for\ infants|kwela\ pass\ benefit\ for\ babies|kwela\ pass\ benefits\ for\ babies|kwela\ pass\ benefit\ for\ teens|kwela\ pass\ benefits\ for\ teens|kwela\ pass\ benefit\ for\ teenagers|kwela\ pass\ benefits\ for\ teenagers|kwela\ pass\ benefit\ for\ adults|kwela\ pass\ benefits\ for\ adults|kwela\ pass\ benefit\ for\ women|kwela\ pass\ benefits\ for\ women|kwela\ pass\ benefit\ for\ men|kwela\ pass\ benefits\ for\ men|kwela\ pass\ benefit\ for\ girls|kwela\ pass\ benefits\ for\ girls|kwela\ pass\ benefit\ for\ boys|kwela\ pass\ benefits\ for\ boys|kwela\ pass\ benefit\ ticket|kwela\ pass\ benefits\ ticket|kwela\ pass\ benefits\ voucher|kwela\ pass\ benefit\ membership|kwela\ pass\ benefits\ membership|kwela\ pass\ benefit\ subscription|kwela\ pass\ benefits\ subscription|kwela\ pass\ benefit\ \$1500|kwela\ pass\ benefits\ \$1500|kwela\ pass\ benefit\ worth\ \$1500|kwela\ pass\ benefits\ worth\ \$1500|kwela\ pass\ benefit\ up\ to\ \$1500|kwela\ pass\ benefits\ up\ to\ \$1500|kwela\ pass\ benefit\ \$225|kwela\ pass\ benefits\ \$225|kwela\ pass\ benefit\ \$275|kwela\ pass\ benefits\ \$275|kwela\ pass\ benefit\ is\ included|kwela\ pass\ benefits\ are\ included|kwela\ pass\ benefit\ is\ provided|kwela\ pass\ benefits\ are\ provided|kwela\ pass\ benefit\ \-\ included|kwela\ pass\ benefits\ \-\ included|kwela\ pass\ benefit\ \-\ provided|kwela\ pass\ benefits\ \-\ provided|a\ monthly\ kwela\ pass\ benefit|a\ monthly\ kwela\ pass\ benefits|the\ monthly\ kwela\ pass\ benefit|kwela\ pass\ benefit\ per\ month|kwela\ pass\ benefits\ per\ month|kwela\ pass\ benefit\ per\ year|kwela\ pass\ benefits\ per\ year|kwela\ pass\ benefit\ \(worth\ \$100\)|kwela\ pass\ benefits\ \(worth\ \$100\)|kwela\ pass\ benefit\ \&\ more|kwela\ pass\ benefits\ \&\ more|kwela\ pass\ benefit\ from\ day\ one|kwela\ pass\ benefits\ from\ day\ one|kwela\ pass\ benefit\ for\ every\ employee|kwela\ pass\ benefits\ for\ every\ employee|kwela\ pass\ benefit\ for\ each\ employee|kwela\ pass\ benefits\ for\ each\ employee|kwela\ pass\ benefit\ for\ every\ worker|kwela\ pass\ benefits\ for\ every\ worker|kwela\ pass\ benefit\ for\ each\ worker|kwela\ pass\ benefits\ for\ each\ worker|kwela\ pass\ benefit\ for\ employee|kwela\ pass\ benefits\ for\ employee|kwela\ pass\ benefit\ for\ worker|kwela\ pass\ benefits\ for\ worker|kwela\ pass\ benefit\ for\ all\ the\ staff|kwela\ pass\ benefits\ for\ all\ the\ staff|kwela\ pass\ benefit\ for\ all\ the\ employees|kwela\ pass\ benefits\ for\ all\ the\ employees|kwela\ pass\ benefit\ perks|kwela\ pass\ benefits\ perks|kwela\ pass\ benefit\ weekly|kwela\ pass\ benefits\ weekly|kwela\ pass\ benefit\ \$700|kwela\ pass\ benefits\ \$700|kwela\ pass\ benefit\ \$500|kwela\ pass\ benefits\ \$500|kwela\ pass\ benefit\ worth\ \$950|kwela\ pass\ benefits\ worth\ \$950|kwela\ pass\ benefit\ worth\ \$700|kwela\ pass\ benefits\ worth\ \$700|kwela\ pass\ benefit\ up\ to\ \$700|kwela\ pass\ benefits\ up\ to\ \$700|kwela\ pass\ benefit\ for\ sons|kwela\ pass\ benefits\ for\ sons|kwela\ pass\ benefit\ for\ daughters|kwela\ pass\ benefits\ for\ daughters|kwela\ pass\ benefit\ for\ siblings|kwela\ pass\ benefits\ for\ siblings|kwela\ pass\ benefit\ for\ brothers|kwela\ pass\ benefits\ for\ brothers|kwela\ pass\ benefit\ for\ sisters|kwela\ pass\ benefits\ for\ sisters|kwela\ pass\ benefit\ for\ husbands|kwela\ pass\ benefits\ for\ husbands|kwela\ pass\ benefit\ for\ wives|kwela\ pass\ benefits\ for\ wives|kwela\ pass\ benefit\ for\ grandchildren|kwela\ pass\ benefits\ for\ grandchildren|kwela\ pass\ benefit\ for\ nieces|kwela\ pass\ benefits\ for\ nieces|kwela\ pass\ benefit\ for\ nephews|kwela\ pass\ benefits\ for\ nephews|kwela\ pass\ benefit\ for\ uncles|kwela\ pass\ benefits\ for\ uncles|kwela\ pass\ benefit\ for\ aunts|kwela\ pass\ benefits\ for\ aunts|kwela\ pass\ benefit\ for\ cousins|kwela\ pass\ benefits\ for\ cousins|kwela\ pass\ benefit\ wallet|kwela\ pass\ benefits\ wallet|kwela\ pass\ benefit\ gift|kwela\ pass\ benefits\ gift|kwela\ pass\ benefit\ coupon|kwela\ pass\ benefits\ coupon|kwela\ pass\ benefit\ deal|kwela\ pass\ benefits\ deal|kwela\ pass\ benefit\ credit\ card|kwela\ pass\ benefits\ credit\ card|kwela\ pass\ benefit\ gift\ card|kwela\ pass\ benefits\ gift\ card|kwela\ pass\ benefit\ \$2000|kwela\ pass\ benefits\ \$2000|kwela\ pass\ benefit\ worth\ \$2000|kwela\ pass\ benefits\ worth\ \$2000|kwela\ pass\ benefit\ up\ to\ \$2000|kwela\ pass\ benefits\ up\ to\ \$2000|kwela\ pass\ benefit\ \$325|kwela\ pass\ benefits\ \$325|kwela\ pass\ benefit\ \$375|kwela\ pass\ benefits\ \$375|kwela\ pass\ benefit…|kwela\ pass\ benefits…|kwela\ pass\ benefit\ …|kwela\ pass\ benefits\ …|kwela\ pass\ benefit\-|kwela\ pass\ benefits\-|kwela\ pass\ benefit\ \-|kwela\ pass\ benefits\ \-|kwela\ pass\ benefit–|kwela\ pass\ benefits–|kwela\ pass\ benefit—|kwela\ pass\ benefits—|kwela\ pass\ benefit\ wallet\ for\ employees|kwela\ pass\ benefits\ wallet\ for\ employees|kwela\ pass\ benefit\ wallet\ for\ staff|kwela\ pass\ benefits\ wallet\ for\ staff|kwela\ pass\ benefit\ for\ in\-laws|kwela\ pass\ benefits\ for\ in\-laws|kwela\ pass\ benefit\ for\ stepchildren|kwela\ pass\ benefits\ for\ stepchildren|kwela\ pass\ benefit\ for\ stepkids|kwela\ pass\ benefits\ for\ stepkids|kwela\ pass\ benefit\ for\ foster\ children|kwela\ pass\ benefits\ for\ foster\ children|kwela\ pass\ benefit\ for\ adopted\ children|kwela\ pass\ benefits\ for\ adopted\ children|kwela\ pass\ benefit\ for\ godchildren|kwela\ pass\ benefits\ for\ godchildren|kwela\ pass\ benefit\ for\ grandsons|kwela\ pass\ benefits\ for\ grandsons|kwela\ pass\ benefit\ for\ granddaughters|kwela\ pass\ benefits\ for\ granddaughters|kwela\ pass\ benefit\ for\ great\-grandchildren|kwela\ pass\ benefits\ for\ great\-grandchildren|kwela\ pass\ benefit\ for\ parents\-in\-law|kwela\ pass\ benefits\ for\ parents\-in\-law|kwela\ pass\ benefit\ for\ mothers\-in\-law|kwela\ pass\ benefits\ for\ mothers\-in\-law|kwela\ pass\ benefit\ for\ fathers\-in\-law|kwela\ pass\ benefits\ for\ fathers\-in\-law|kwela\ pass\ benefit\ for\ sisters\-in\-law|kwela\ pass\ benefits\ for\ sisters\-in\-law|kwela\ pass\ benefit\ for\ brothers\-in\-law|kwela\ pass\ benefits\ for\ brothers\-in\-law|kwela\ pass\ benefit\ check|kwela\ pass\ benefits\ check|kwela\ pass\ benefit\ payout|kwela\ pass\ benefits\ payout|kwela\ pass\ benefit\ app|kwela\ pass\ benefits\ app|kwela\ pass\ benefit\ portal|kwela\ pass\ benefits\ portal|kwela\ pass\ benefit\ account|kwela\ pass\ benefits\ account|kwela\ pass\ benefit\ balance|kwela\ pass\ benefits\ balance|kwela\ pass\ benefit\ \$2500|kwela\ pass\ benefits\ \$2500|kwela\ pass\ benefit\ worth\ \$2500|kwela\ pass\ benefits\ worth\ \$2500|kwela\ pass\ benefit\ up\ to\ \$2500|kwela\ pass\ benefits\ up\ to\ \$2500|kwela\ pass\ benefit\ \$100|kwela\ pass\ benefits\ \$100|kwela\ pass\ benefit\ \$425|kwela\ pass\ benefits\ \$425|kwela\ pass\ benefit\ \$475|kwela\ pass\ benefits\ \$475|kwela\ pass\ benefit\ each\ month|kwela\ pass\ benefits\ each\ month|kwela\ pass\ benefit\ every\ month|kwela\ pass\ benefits\ every\ month|kwela\ pass\ benefit\ each\ year|kwela\ pass\ benefits\ each\ year|kwela\ pass\ benefit\ every\ year|kwela\ pass\ benefits\ every\ year|kwela\ pass\ benefit\ each\ week|kwela\ pass\ benefits\ each\ week|kwela\ pass\ benefit\ every\ week|kwela\ pass\ benefits\ every\ week|kwela\ pass\ benefit\ each\ day|kwela\ pass\ benefits\ each\ day|kwela\ pass\ benefit\ every\ day|kwela\ pass\ benefits\ every\ day|kwela\ pass\ benefit\ per\ week|kwela\ pass\ benefits\ per\ week|kwela\ pass\ benefit\ per\ day|kwela\ pass\ benefits\ per\ day|kwela\ pass\ benefit;|kwela\ pass\ benefits;|kwela\ pass\ benefit,|kwela\ pass\ benefits,|kwela\ pass\ benefit\ check\ for\ employees|kwela\ pass\ benefits\ check\ for\ employees|kwela\ pass\ benefit\ account\ for\ staff|kwela\ pass\ benefits\ account\ for\ staff|free\ kwela\ pass\ benefits\ for\ all\ staff|free\ kwela\ pass\ benefit\ for\ all\ employees|free\ kwela\ pass\ benefits\ for\ all\ employees|free\ kwela\ pass\ benefits\ for\ team|free\ kwela\ pass\ benefit\ for\ volunteers|free\ kwela\ pass\ benefits\ for\ volunteers|free\ kwela\ pass\ benefit\ for\ workers|free\ kwela\ pass\ benefits\ for\ workers|free\ kwela\ pass\ benefit\ for\ everyone|free\ kwela\ pass\ benefits\ for\ everyone|free\ kwela\ pass\ benefit\ for\ team\ members|free\ kwela\ pass\ benefits\ for\ team\ members|free\ kwela\ pass\ benefit\ for\ colleagues|free\ kwela\ pass\ benefits\ for\ colleagues|includes\ kwela\ pass\ benefit\ for\ staff|includes\ kwela\ pass\ benefits\ for\ staff|includes\ kwela\ pass\ benefit\ for\ employees|includes\ kwela\ pass\ benefits\ for\ employees|includes\ kwela\ pass\ benefit\ for\ all\ staff|includes\ kwela\ pass\ benefits\ for\ all\ staff|includes\ kwela\ pass\ benefit\ for\ all\ employees|includes\ kwela\ pass\ benefits\ for\ all\ employees|includes\ kwela\ pass\ benefit\ for\ team|includes\ kwela\ pass\ benefits\ for\ team|includes\ kwela\ pass\ benefit\ for\ volunteers|includes\ kwela\ pass\ benefits\ for\ volunteers|includes\ kwela\ pass\ benefit\ for\ workers|includes\ kwela\ pass\ benefits\ for\ workers|includes\ kwela\ pass\ benefit\ for\ everyone|includes\ kwela\ pass\ benefits\ for\ everyone|includes\ kwela\ pass\ benefit\ for\ team\ members|includes\ kwela\ pass\ benefits\ for\ team\ members|includes\ kwela\ pass\ benefit\ for\ colleagues|includes\ kwela\ pass\ benefits\ for\ colleagues|with\ kwela\ pass\ benefit\ for\ staff|with\ kwela\ pass\ benefits\ for\ staff|with\ kwela\ pass\ benefit\ for\ employees|with\ kwela\ pass\ benefits\ for\ employees|with\ kwela\ pass\ benefit\ for\ all\ staff|with\ kwela\ pass\ benefits\ for\ all\ staff|with\ kwela\ pass\ benefit\ for\ all\ employees|with\ kwela\ pass\ benefits\ for\ all\ employees|with\ kwela\ pass\ benefit\ for\ team|with\ kwela\ pass\ benefits\ for\ team|with\ kwela\ pass\ benefit\ for\ volunteers|with\ kwela\ pass\ benefits\ for\ volunteers|with\ kwela\ pass\ benefit\ for\ workers|with\ kwela\ pass\ benefits\ for\ workers|with\ kwela\ pass\ benefit\ for\ everyone|with\ kwela\ pass\ benefits\ for\ everyone|with\ kwela\ pass\ benefit\ for\ team\ members|with\ kwela\ pass\ benefits\ for\ team\ members|with\ kwela\ pass\ benefit\ for\ colleagues|with\ kwela\ pass\ benefits\ for\ colleagues|our\ kwela\ pass\ benefits\ for\ employees|our\ kwela\ pass\ benefit\ for\ all\ staff|our\ kwela\ pass\ benefits\ for\ all\ staff|our\ kwela\ pass\ benefit\ for\ all\ employees|our\ kwela\ pass\ benefits\ for\ all\ employees|our\ kwela\ pass\ benefits\ for\ team|our\ kwela\ pass\ benefit\ for\ volunteers|our\ kwela\ pass\ benefits\ for\ volunteers|our\ kwela\ pass\ benefit\ for\ workers|our\ kwela\ pass\ benefits\ for\ workers|our\ kwela\ pass\ benefit\ for\ everyone|our\ kwela\ pass\ benefits\ for\ everyone|our\ kwela\ pass\ benefit\ for\ team\ members|our\ kwela\ pass\ benefits\ for\ team\ members|our\ kwela\ pass\ benefit\ for\ colleagues|our\ kwela\ pass\ benefits\ for\ colleagues|your\ kwela\ pass\ benefits\ for\ staff|your\ kwela\ pass\ benefit\ for\ employees|your\ kwela\ pass\ benefits\ for\ employees|your\ kwela\ pass\ benefit\ for\ all\ staff|your\ kwela\ pass\ benefits\ for\ all\ staff|your\ kwela\ pass\ benefit\ for\ all\ employees|your\ kwela\ pass\ benefits\ for\ all\ employees|your\ kwela\ pass\ benefit\ for\ team|your\ kwela\ pass\ benefits\ for\ team|your\ kwela\ pass\ benefit\ for\ volunteers|your\ kwela\ pass\ benefits\ for\ volunteers|your\ kwela\ pass\ benefit\ for\ workers|your\ kwela\ pass\ benefits\ for\ workers|your\ kwela\ pass\ benefit\ for\ everyone|your\ kwela\ pass\ benefits\ for\ everyone|your\ kwela\ pass\ benefit\ for\ team\ members|your\ kwela\ pass\ benefits\ for\ team\ members|your\ kwela\ pass\ benefit\ for\ colleagues|your\ kwela\ pass\ benefits\ for\ colleagues|kwela\ pass\ benefit\ for\ widows|kwela\ pass\ benefits\ for\ widows|kwela\ pass\ benefit\ for\ widowers|kwela\ pass\ benefits\ for\ widowers|kwela\ pass\ benefit\ for\ orphans|kwela\ pass\ benefits\ for\ orphans|kwela\ pass\ benefit\ for\ foster\ parents|kwela\ pass\ benefits\ for\ foster\ parents|kwela\ pass\ benefit\ for\ single\ parents|kwela\ pass\ benefits\ for\ single\ parents|kwela\ pass\ benefit\ for\ new\ parents|kwela\ pass\ benefits\ for\ new\ parents|kwela\ pass\ benefit\ for\ expecting\ mothers|kwela\ pass\ benefits\ for\ expecting\ mothers|kwela\ pass\ benefit\ for\ pregnant\ women|kwela\ pass\ benefits\ for\ pregnant\ women|kwela\ pass\ benefit\ helpline|kwela\ pass\ benefits\ helpline|kwela\ pass\ benefit\ hotline|kwela\ pass\ benefits\ hotline|kwela\ pass\ benefit\ center|kwela\ pass\ benefits\ center|kwela\ pass\ benefit\ centre|kwela\ pass\ benefits\ centre|kwela\ pass\ benefit\ office|kwela\ pass\ benefits\ office|kwela\ pass\ benefit\ desk|kwela\ pass\ benefits\ desk|kwela\ pass\ benefit\ line|kwela\ pass\ benefits\ line|kwela\ pass\ benefit\ \$3000|kwela\ pass\ benefits\ \$3000|kwela\ pass\ benefit\ worth\ \$3000|kwela\ pass\ benefits\ worth\ \$3000|kwela\ pass\ benefit\ up\ to\ \$3000|kwela\ pass\ benefits\ up\ to\ \$3000|kwela\ pass\ benefit\ \$525|kwela\ pass\ benefits\ \$525|kwela\ pass\ benefit\ \$575|kwela\ pass\ benefits\ \$575|kwela\ pass\ benefit\ twice\ a\ month|kwela\ pass\ benefits\ twice\ a\ month|kwela\ pass\ benefit\ twice\ a\ year|kwela\ pass\ benefits\ twice\ a\ year|kwela\ pass\ benefit\ once\ a\ month|kwela\ pass\ benefits\ once\ a\ month|kwela\ pass\ benefit\ once\ a\ year|kwela\ pass\ benefits\ once\ a\ year|kwela\ pass\ benefit\.\.|kwela\ pass\ benefits\.\.|free\ kwela\-pass\ benefit|free\ kwela\-pass\ benefits|includes\ kwela\-pass\ benefit|includes\ kwela\-pass\ benefits|with\ kwela\-pass\ benefit|with\ kwela\-pass\ benefits|our\ kwela\-pass\ benefit|our\ kwela\-pass\ benefits|your\ kwela\-pass\ benefit|your\ kwela\-pass\ benefits|a\ kwela\-pass\ benefits|the\ kwela\-pass\ benefit|monthly\ kwela\-pass\ benefit|monthly\ kwela\-pass\ benefits|annual\ kwela\-pass\ benefit|annual\ kwela\-pass\ benefits|generous\ kwela\-pass\ benefit|generous\ kwela\-pass\ benefits|paid\ kwela\-pass\ benefit|paid\ kwela\-pass\ benefits|kwela\-pass\ benefits\ for\ employees|kwela\-pass\ benefits\ for\ all\ staff|kwela\-pass\ benefits\ for\ all\ employees|kwela\-pass\ benefits\ for\ team|kwela\-pass\ benefit\ for\ volunteers|kwela\-pass\ benefits\ for\ volunteers|kwela\-pass\ benefit\ for\ workers|kwela\-pass\ benefits\ for\ workers|kwela\-pass\ benefit\ for\ everyone|kwela\-pass\ benefits\ for\ everyone|kwela\-pass\ benefit\ for\ team\ members|kwela\-pass\ benefits\ for\ team\ members|kwela\-pass\ benefit\ for\ colleagues|kwela\-pass\ benefits\ for\ colleagues|kwela\-pass\ benefit\ for\ contractors|kwela\-pass\ benefits\ for\ contractors|kwela\-pass\ benefit\ for\ interns|kwela\-pass\ benefits\ for\ interns|kwela\-pass\ benefit\ package|kwela\-pass\ benefits\ package|kwela\-pass\ benefit\ scheme|kwela\-pass\ benefits\ scheme|kwela\-pass\ benefit\ policy|kwela\-pass\ benefits\ policy|kwela\-pass\ benefit\ perk|kwela\-pass\ benefits\ perk|kwela\-pass\ benefit\ options|kwela\-pass\ benefits\ options|kwela\ pass\ benefit\ \$3500|kwela\ pass\ benefits\ \$3500|kwela\ pass\ benefit\ worth\ \$3500|kwela\ pass\ benefits\ worth\ \$3500|kwela\ pass\ benefit\ up\ to\ \$3500|kwela\ pass\ benefits\ up\ to\ \$3500|kwela\ pass\ benefit\ \$625|kwela\ pass\ benefits\ \$625|kwela\ pass\ benefit\ \$675|kwela\ pass\ benefits\ \$675|kwela\ pass\ benefit\ for\ stepparents|kwela\ pass\ benefits\ for\ stepparents|kwela\ pass\ benefit\ for\ stepmothers|kwela\ pass\ benefits\ for\ stepmothers|kwela\ pass\ benefit\ for\ stepfathers|kwela\ pass\ benefits\ for\ stepfathers|kwela\ pass\ benefit\ for\ godparents|kwela\ pass\ benefits\ for\ godparents|kwela\ pass\ benefit\ for\ godmothers|kwela\ pass\ benefits\ for\ godmothers|kwela\ pass\ benefit\ for\ godfathers|kwela\ pass\ benefits\ for\ godfathers|kwela\ pass\ benefit\ for\ boyfriends|kwela\ pass\ benefits\ for\ boyfriends|kwela\ pass\ benefit\ for\ girlfriends|kwela\ pass\ benefits\ for\ girlfriends|kwela\ pass\ benefit\ marketplace|kwela\ pass\ benefits\ marketplace|kwela\ pass\ benefit\ store|kwela\ pass\ benefits\ store|kwela\ pass\ benefit\ shop|kwela\ pass\ benefits\ shop|kwela\ pass\ benefit\ catalog|kwela\ pass\ benefits\ catalog|kwela\ pass\ benefit\ catalogue|kwela\ pass\ benefits\ catalogue|kwela\ pass\ benefit\ directory|kwela\ pass\ benefits\ directory|kwela\ pass\ benefit\ guide|kwela\ pass\ benefits\ guide|kwela\ pass\ benefit\ handbook|kwela\ pass\ benefits\ handbook|kwela\ pass\ benefit\ every\ other\ month|kwela\ pass\ benefits\ every\ other\ month|kwela\ pass\ benefit\ every\ other\ year|kwela\ pass\ benefits\ every\ other\ year|kwela\ pass\ benefit\ every\ other\ week|kwela\ pass\ benefits\ every\ other\ week|kwela\ pass\ benefit\ twice\ weekly|kwela\ pass\ benefits\ twice\ weekly|kwela\ pass\ benefit\ twice\ monthly|kwela\ pass\ benefits\ twice\ monthly|kwela\ pass\ benefit\ twice\ yearly|kwela\ pass\ benefits\ twice\ yearly|kwela\ pass\ benefit\ once\ weekly|kwela\ pass\ benefits\ once\ weekly|kwela\ pass\ benefits\.\.\.|"kwela\ pass\ benefit"|"kwela\ pass\ benefits"|'kwela\ pass\ benefit'|'kwela\ pass\ benefits'|“kwela\ pass\ benefit”|“kwela\ pass\ benefits”|‘kwela\ pass\ benefit’|‘kwela\ pass\ benefits’|\[kwela\ pass\ benefit\]|\[kwela\ pass\ benefits\]|\{kwela\ pass\ benefit\}|\{kwela\ pass\ benefits\}|«kwela\ pass\ benefit»|«kwela\ pass\ benefits»|\(kwela\ pass\ benefit|\(kwela\ pass\ benefits|\[kwela\ pass\ benefit|\[kwela\ pass\ benefits|kwela​\ pass\ benefit|kwela​\ pass\ benefits|kwela\ pass\ bene​fit|kwela\ pass\ bene​fits|kwela‌\ pass\ benefit|kwela‌\ pass\ benefits|kwela\ pass\ bene‌fit|kwela\ pass\ bene‌fits|kwela‍\ pass\ benefit|kwela‍\ pass\ benefits|kwela\ pass\ bene‍fit|kwela\ pass\ bene‍fits|kwela­\ pass\ benefit|kwela­\ pass\ benefits|kwela\ pass\ bene­fit|kwela\ pass\ bene­fits|kwela⁠\ pass\ benefit|kwela⁠\ pass\ benefits|kwela\ pass\ bene⁠fit|kwela\ pass\ bene⁠fits|kwela﻿\ pass\ benefit|kwela﻿\ pass\ benefits|kwela\ pass\ bene﻿fit|kwela\ pass\ bene﻿fits|kwela\ pass\ benefit\ \&\ perks|kwela\ pass\ benefits\ \&\ perks|kwela\ pass\ benefit\ \+\ perks|kwela\ pass\ benefits\ \+\ perks|kwela\ pass\ benefit\ \&\ benefits|kwela\ pass\ benefits\ \&\ benefits|kwela\ pass\ benefit\ \+\ benefits|kwela\ pass\ benefits\ \+\ benefits|kwela\ pass\ benefit\ \&\ extras|kwela\ pass\ benefits\ \&\ extras|kwela\ pass\ benefit\ \+\ extras|kwela\ pass\ benefits\ \+\ extras|plus\ kwela\ pass\ benefit|plus\ kwela\ pass\ benefits|plus\ kwela\ pass\ benefit\ program|plus\ kwela\ pass\ benefits\ program|also\ kwela\ pass\ benefit|also\ kwela\ pass\ benefits|also\ kwela\ pass\ benefit\ program|also\ kwela\ pass\ benefits\ program|our\ kwela\ pass\ benefit\ scheme|our\ kwela\ pass\ benefits\ scheme|our\ kwela\ pass\ benefit\ perk|our\ kwela\ pass\ benefits\ perk|your\ kwela\ pass\ benefits\ program|your\ kwela\ pass\ benefits\ plan|your\ kwela\ pass\ benefit\ package|your\ kwela\ pass\ benefits\ package|your\ kwela\ pass\ benefit\ scheme|your\ kwela\ pass\ benefits\ scheme|your\ kwela\ pass\ benefit\ perk|your\ kwela\ pass\ benefits\ perk|the\ kwela\ pass\ benefits\ program|the\ kwela\ pass\ benefits\ scheme|the\ kwela\ pass\ benefits\ perk|a\ kwela\ pass\ benefits\ scheme|a\ kwela\ pass\ benefits\ perk|free\ kwela\ pass\ benefit\ package|free\ kwela\ pass\ benefits\ package|free\ kwela\ pass\ benefit\ scheme|free\ kwela\ pass\ benefits\ scheme|free\ kwela\ pass\ benefit\ perk|free\ kwela\ pass\ benefits\ perk|staff\ kwela\ pass\ benefits\ program|staff\ kwela\ pass\ benefit\ plan|staff\ kwela\ pass\ benefits\ plan|staff\ kwela\ pass\ benefit\ package|staff\ kwela\ pass\ benefits\ package|staff\ kwela\ pass\ benefit\ scheme|staff\ kwela\ pass\ benefits\ scheme|staff\ kwela\ pass\ benefit\ perk|staff\ kwela\ pass\ benefits\ perk|employee\ kwela\ pass\ benefits\ plan|employee\ kwela\ pass\ benefit\ package|employee\ kwela\ pass\ benefits\ package|employee\ kwela\ pass\ benefit\ scheme|employee\ kwela\ pass\ benefits\ scheme|employee\ kwela\ pass\ benefit\ perk|employee\ kwela\ pass\ benefits\ perk|monthly\ kwela\ pass\ benefit\ scheme|monthly\ kwela\ pass\ benefits\ scheme|monthly\ kwela\ pass\ benefit\ perk|monthly\ kwela\ pass\ benefits\ perk|annual\ kwela\ pass\ benefits\ program|annual\ kwela\ pass\ benefits\ plan|annual\ kwela\ pass\ benefits\ package|annual\ kwela\ pass\ benefit\ scheme|annual\ kwela\ pass\ benefits\ scheme|annual\ kwela\ pass\ benefit\ perk|annual\ kwela\ pass\ benefits\ perk|generous\ kwela\ pass\ benefits\ plan|generous\ kwela\ pass\ benefits\ package|generous\ kwela\ pass\ benefit\ scheme|generous\ kwela\ pass\ benefits\ scheme|generous\ kwela\ pass\ benefit\ perk|generous\ kwela\ pass\ benefits\ perk|paid\ kwela\ pass\ benefit\ program|paid\ kwela\ pass\ benefits\ program|paid\ kwela\ pass\ benefit\ plan|paid\ kwela\ pass\ benefits\ plan|paid\ kwela\ pass\ benefit\ package|paid\ kwela\ pass\ benefits\ package|paid\ kwela\ pass\ benefit\ scheme|paid\ kwela\ pass\ benefits\ scheme|paid\ kwela\ pass\ benefit\ perk|paid\ kwela\ pass\ benefits\ perk|includes\ kwela\ pass\ benefits\ program|includes\ kwela\ pass\ benefit\ plan|includes\ kwela\ pass\ benefits\ plan|includes\ kwela\ pass\ benefit\ package|includes\ kwela\ pass\ benefits\ package|includes\ kwela\ pass\ benefit\ scheme|includes\ kwela\ pass\ benefits\ scheme|includes\ kwela\ pass\ benefit\ perk|includes\ kwela\ pass\ benefits\ perk|with\ kwela\ pass\ benefit\ program|with\ kwela\ pass\ benefits\ program|with\ kwela\ pass\ benefit\ plan|with\ kwela\ pass\ benefits\ plan|with\ kwela\ pass\ benefit\ package|with\ kwela\ pass\ benefits\ package|with\ kwela\ pass\ benefit\ scheme|with\ kwela\ pass\ benefits\ scheme|with\ kwela\ pass\ benefit\ perk|with\ kwela\ pass\ benefits\ perk|kwela\ pass\ benefit\ for\ fiances|kwela\ pass\ benefits\ for\ fiances|kwela\ pass\ benefit\ for\ fiancees|kwela\ pass\ benefits\ for\ fiancees|kwela\ pass\ benefit\ for\ roommates|kwela\ pass\ benefits\ for\ roommates|kwela\ pass\ benefit\ for\ housemates|kwela\ pass\ benefits\ for\ housemates|kwela\ pass\ benefit\ for\ neighbors|kwela\ pass\ benefits\ for\ neighbors|kwela\ pass\ benefit\ for\ neighbours|kwela\ pass\ benefits\ for\ neighbours|kwela\ pass\ benefit\ for\ guests|kwela\ pass\ benefits\ for\ guests|kwela\ pass\ benefit\ for\ visitors|kwela\ pass\ benefits\ for\ visitors|kwela\ pass\ benefit\ lounge|kwela\ pass\ benefits\ lounge|kwela\ pass\ benefit\ room|kwela\ pass\ benefits\ room|kwela\ pass\ benefit\ space|kwela\ pass\ benefits\ space|kwela\ pass\ benefit\ area|kwela\ pass\ benefits\ area|kwela\ pass\ benefit\ zone|kwela\ pass\ benefits\ zone|kwela\ pass\ benefit\ corner|kwela\ pass\ benefits\ corner|kwela\ pass\ benefit\ hub|kwela\ pass\ benefits\ hub|kwela\ pass\ benefit\ club|kwela\ pass\ benefits\ club|kwela\ pass\ benefit\ \$4000|kwela\ pass\ benefits\ \$4000|kwela\ pass\ benefit\ worth\ \$4000|kwela\ pass\ benefits\ worth\ \$4000|kwela\ pass\ benefit\ up\ to\ \$4000|kwela\ pass\ benefits\ up\ to\ \$4000|kwela\ pass\ benefit\ \$725|kwela\ pass\ benefits\ \$725|kwela\ pass\ benefit\ \$775|kwela\ pass\ benefits\ \$775|kwela\ pass\ benefit\ every\ fortnight|kwela\ pass\ benefits\ every\ fortnight|kwela\ pass\ benefit\ fortnightly|kwela\ pass\ benefits\ fortnightly|kwela\ pass\ benefit\ biweekly|kwela\ pass\ benefits\ biweekly|kwela\ pass\ benefit\ every\ two\ weeks|kwela\ pass\ benefits\ every\ two\ weeks|kwela\ pass\ benefit\ every\ two\ months|kwela\ pass\ benefits\ every\ two\ months|kwela\ pass\ benefit\~|kwela\ pass\ benefits\~|kwela\ pass\ benefit\*|kwela\ pass\ benefits\*|kwela\ pass\ benefit\ for\ landlords|kwela\ pass\ benefits\ for\ landlords|kwela\ pass\ benefit\ for\ landladies|kwela\ pass\ benefits\ for\ landladies|kwela\ pass\ benefit\ for\ tenants|kwela\ pass\ benefits\ for\ tenants|kwela\ pass\ benefit\ for\ renters|kwela\ pass\ benefits\ for\ renters|kwela\ pass\ benefit\ for\ homeowners|kwela\ pass\ benefits\ for\ homeowners|kwela\ pass\ benefit\ for\ residents|kwela\ pass\ benefits\ for\ residents|kwela\ pass\ benefit\ for\ occupants|kwela\ pass\ benefits\ for\ occupants|kwela\ pass\ benefit\ for\ dwellers|kwela\ pass\ benefits\ for\ dwellers|kwela\ pass\ benefit\ for\ lodgers|kwela\ pass\ benefits\ for\ lodgers|kwela\ pass\ benefit\ for\ boarders|kwela\ pass\ benefits\ for\ boarders|kwela\ pass\ benefit\ arena|kwela\ pass\ benefits\ arena|kwela\ pass\ benefit\ stadium|kwela\ pass\ benefits\ stadium|kwela\ pass\ benefit\ venue|kwela\ pass\ benefits\ venue|kwela\ pass\ benefit\ campus|kwela\ pass\ benefits\ campus|kwela\ pass\ benefit\ facility|kwela\ pass\ benefits\ facility|kwela\ pass\ benefit\ complex|kwela\ pass\ benefits\ complex|kwela\ pass\ benefit\ pavilion|kwela\ pass\ benefits\ pavilion|kwela\ pass\ benefit\ terrace|kwela\ pass\ benefits\ terrace|kwela\ pass\ benefit\ balcony|kwela\ pass\ benefits\ balcony|kwela\ pass\ benefit\ deck|kwela\ pass\ benefits\ deck|kwela\ pass\ benefit\ patio|kwela\ pass\ benefits\ patio|kwela\ pass\ benefit\ \$4500|kwela\ pass\ benefits\ \$4500|kwela\ pass\ benefit\ worth\ \$4500|kwela\ pass\ benefits\ worth\ \$4500|kwela\ pass\ benefit\ up\ to\ \$4500|kwela\ pass\ benefits\ up\ to\ \$4500|kwela\ pass\ benefit\ \$825|kwela\ pass\ benefits\ \$825|kwela\ pass\ benefit\ \$875|kwela\ pass\ benefits\ \$875|kwela\ pass\ benefit\ each\ quarter|kwela\ pass\ benefits\ each\ quarter|kwela\ pass\ benefit\ per\ quarter|kwela\ pass\ benefits\ per\ quarter|kwela\ pass\ benefit\ every\ semester|kwela\ pass\ benefits\ every\ semester|kwela\ pass\ benefit\ each\ semester|kwela\ pass\ benefits\ each\ semester|kwela\ pass\ benefit\ per\ semester|kwela\ pass\ benefits\ per\ semester|kwela\ pass\ benefit\ every\ trimester|kwela\ pass\ benefits\ every\ trimester|kwela\ pass\ benefit\^|kwela\ pass\ benefits\^|kwela\ pass\ benefit\#|kwela\ pass\ benefits\#|kwela\ pass\ benefit@|kwela\ pass\ benefits@|•kwela\ pass\ benefit|•kwela\ pass\ benefits|\*\ kwela\ pass\ benefit|\*\ kwela\ pass\ benefits|>\ kwela\ pass\ benefit|>\ kwela\ pass\ benefits|—\ kwela\ pass\ benefit|—\ kwela\ pass\ benefits|–\ kwela\ pass\ benefit|–\ kwela\ pass\ benefits|enjoy\ kwela\ pass\ benefit|enjoy\ kwela\ pass\ benefits|enjoy\ kwela\ pass\ benefit\ program|enjoy\ kwela\ pass\ benefits\ program|get\ kwela\ pass\ benefit|get\ kwela\ pass\ benefits|get\ kwela\ pass\ benefit\ program|get\ kwela\ pass\ benefits\ program|receive\ kwela\ pass\ benefit|receive\ kwela\ pass\ benefits|receive\ kwela\ pass\ benefit\ program|receive\ kwela\ pass\ benefits\ program|offering\ kwela\ pass\ benefit|offering\ kwela\ pass\ benefits|offering\ kwela\ pass\ benefit\ program|offering\ kwela\ pass\ benefits\ program|providing\ kwela\ pass\ benefit|providing\ kwela\ pass\ benefits|providing\ kwela\ pass\ benefit\ program|providing\ kwela\ pass\ benefits\ program|featuring\ kwela\ pass\ benefit|featuring\ kwela\ pass\ benefits|featuring\ kwela\ pass\ benefit\ program|featuring\ kwela\ pass\ benefits\ program|kwela\ pass\ benefit\ \&\ rewards|kwela\ pass\ benefits\ \&\ rewards|kwela\ pass\ benefit\ \+\ rewards|kwela\ pass\ benefits\ \+\ rewards|kwela\ pass\ benefit\ \&\ savings|kwela\ pass\ benefits\ \&\ savings|kwela\ pass\ benefit\ \+\ savings|kwela\ pass\ benefits\ \+\ savings|kwela\ pass\ benefit\ \&\ discounts|kwela\ pass\ benefits\ \&\ discounts|kwela\ pass\ benefit\ \+\ discounts|kwela\ pass\ benefits\ \+\ discounts|‹kwela\ pass\ benefit›|‹kwela\ pass\ benefits›|„kwela\ pass\ benefit“|„kwela\ pass\ benefits“|〈kwela\ pass\ benefit〉|〈kwela\ pass\ benefits〉|​kwela\ pass\ benefit|​kwela\ pass\ benefits|kwela\ pass\ benefit​|kwela\ pass\ benefits​|⁠kwela\ pass\ benefit|⁠kwela\ pass\ benefits|kwela\ pass\ benefit⁠|kwela\ pass\ benefits⁠|﻿kwela\ pass\ benefit|﻿kwela\ pass\ benefits|kwela\ pass\ benefit﻿|kwela\ pass\ benefits﻿|great\ kwela\ pass\ benefit|great\ kwela\ pass\ benefits|great\ kwela\ pass\ benefit\ program|discounted\ kwela\ pass\ benefit|discounted\ kwela\ pass\ benefits|discounted\ kwela\ pass\ benefit\ program|employer\-paid\ kwela\ pass\ benefit|employer\-paid\ kwela\ pass\ benefits|employer\-paid\ kwela\ pass\ benefit\ program|company\-paid\ kwela\ pass\ benefit|company\-paid\ kwela\ pass\ benefits|company\-paid\ kwela\ pass\ benefit\ program|exclusive\ kwela\ pass\ benefit|exclusive\ kwela\ pass\ benefits|exclusive\ kwela\ pass\ benefit\ program|premium\ kwela\ pass\ benefit|premium\ kwela\ pass\ benefits|premium\ kwela\ pass\ benefit\ program|kwela\ pass\ benefit\ after\ probation|kwela\ pass\ benefits\ after\ probation|kwela\ pass\ benefit\ for\ part\-time\ employees|kwela\ pass\ benefits\ for\ part\-time\ employees|kwela\ pass\ benefit\ for\ full\-time\ employees|kwela\ pass\ benefits\ for\ full\-time\ employees|kwela\ pass\ benefit\?\?|kwela\ pass\ benefits\?\?|kwela\ pass\ benefits!\?|kwela\ pass\ benefit\ for\ customers|kwela\ pass\ benefits\ for\ customers|kwela\ pass\ benefit\ for\ clients|kwela\ pass\ benefits\ for\ clients|kwela\ pass\ benefits\ for\ members|kwela\ pass\ benefit\ for\ subscribers|kwela\ pass\ benefits\ for\ subscribers|kwela\ pass\ benefit\ for\ patrons|kwela\ pass\ benefits\ for\ patrons|kwela\ pass\ benefit\ for\ shoppers|kwela\ pass\ benefits\ for\ shoppers|kwela\ pass\ benefit\ for\ buyers|kwela\ pass\ benefits\ for\ buyers|kwela\ pass\ benefit\ for\ users|kwela\ pass\ benefits\ for\ users|kwela\ pass\ benefit\ studio|kwela\ pass\ benefits\ studio|kwela\ pass\ benefit\ gymnasium|kwela\ pass\ benefits\ gymnasium|kwela\ pass\ benefit\ courtyard|kwela\ pass\ benefits\ courtyard|kwela\ pass\ benefit\ garden|kwela\ pass\ benefits\ garden|kwela\ pass\ benefit\ rooftop|kwela\ pass\ benefits\ rooftop|kwela\ pass\ benefit\ clubhouse|kwela\ pass\ benefits\ clubhouse|kwela\ pass\ benefit\ lodge|kwela\ pass\ benefits\ lodge|kwela\ pass\ benefit\ resort|kwela\ pass\ benefits\ resort|kwela\ pass\ benefit\ \$5000|kwela\ pass\ benefits\ \$5000|kwela\ pass\ benefit\ worth\ \$5000|kwela\ pass\ benefits\ worth\ \$5000|kwela\ pass\ benefit\ up\ to\ \$5000|kwela\ pass\ benefits\ up\ to\ \$5000|kwela\ pass\ benefit\ \$925|kwela\ pass\ benefits\ \$925|kwela\ pass\ benefit\ \$975|kwela\ pass\ benefits\ \$975|kwela\ pass\ benefit\ per\ annum|kwela\ pass\ benefits\ per\ annum|kwela\ pass\ benefit\ each\ trimester|kwela\ pass\ benefits\ each\ trimester|kwela\ pass\ benefit\ per\ trimester|kwela\ pass\ benefits\ per\ trimester|kwela\ pass\ benefit\ every\ academic\ year|kwela\ pass\ benefits\ every\ academic\ year|kwela\ pass\ benefit\ each\ academic\ year|kwela\ pass\ benefits\ each\ academic\ year|claim\ kwela\ pass\ benefit|claim\ kwela\ pass\ benefits|redeem\ kwela\ pass\ benefit|redeem\ kwela\ pass\ benefits|unlock\ kwela\ pass\ benefit|unlock\ kwela\ pass\ benefits|access\ kwela\ pass\ benefit|access\ kwela\ pass\ benefits|explore\ kwela\ pass\ benefit|explore\ kwela\ pass\ benefits|discover\ kwela\ pass\ benefit|discover\ kwela\ pass\ benefits|kwela\ pass\ benefit\ \&\ bonuses|kwela\ pass\ benefits\ \&\ bonuses|kwela\ pass\ benefit\ \+\ bonuses|kwela\ pass\ benefits\ \+\ bonuses|kwela\ pass\ benefit\ \&\ offers|kwela\ pass\ benefits\ \&\ offers|kwela\ pass\ benefit\ \+\ offers|kwela\ pass\ benefits\ \+\ offers|kwela\ pass\ benefit\ \&\ deals|kwela\ pass\ benefits\ \&\ deals|kwela\ pass\ benefit\ \+\ deals|kwela\ pass\ benefits\ \+\ deals|《kwela\ pass\ benefit》|《kwela\ pass\ benefits》|「kwela\ pass\ benefit」|「kwela\ pass\ benefits」|【kwela\ pass\ benefit】|【kwela\ pass\ benefits】|kwela\ pass\ benefit%|kwela\ pass\ benefits%|amazing\ kwela\ pass\ benefit|amazing\ kwela\ pass\ benefits|amazing\ kwela\ pass\ benefit\ program|wonderful\ kwela\ pass\ benefit|wonderful\ kwela\ pass\ benefits|wonderful\ kwela\ pass\ benefit\ program|outstanding\ kwela\ pass\ benefit|outstanding\ kwela\ pass\ benefits|outstanding\ kwela\ pass\ benefit\ program|exceptional\ kwela\ pass\ benefit|exceptional\ kwela\ pass\ benefits|exceptional\ kwela\ pass\ benefit\ program|special\ kwela\ pass\ benefit|special\ kwela\ pass\ benefits|special\ kwela\ pass\ benefit\ program|unique\ kwela\ pass\ benefit|unique\ kwela\ pass\ benefits|unique\ kwela\ pass\ benefit\ program|\$200\ kwela\ pass\ benefit|\$200\ kwela\ pass\ benefits|\$500\ kwela\ pass\ benefit|\$500\ kwela\ pass\ benefits|kwela\ pass\ benefit\ up\ to\ \$500|kwela\ pass\ benefits\ up\ to\ \$500|kwela\ pass\ benefit\ on\ fridays|kwela\ pass\ benefits\ on\ fridays|kwela\ pass\ benefit\ on\ weekends|kwela\ pass\ benefits\ on\ weekends|kwela\ pass\ benefit\ every\ friday|kwela\ pass\ benefit\ each\ friday|kwela\ pass\ benefit\ for\ athletes|kwela\ pass\ benefits\ for\ athletes|kwela\ pass\ benefit\ for\ players|kwela\ pass\ benefits\ for\ players|kwela\ pass\ benefit\ for\ coaches|kwela\ pass\ benefits\ for\ coaches|kwela\ pass\ benefit\ for\ referees|kwela\ pass\ benefits\ for\ referees|kwela\ pass\ benefit\ for\ spectators|kwela\ pass\ benefits\ for\ spectators|kwela\ pass\ benefit\ for\ fans|kwela\ pass\ benefits\ for\ fans|kwela\ pass\ benefit\ for\ supporters|kwela\ pass\ benefits\ for\ supporters|kwela\ pass\ benefit\ field|kwela\ pass\ benefits\ field|kwela\ pass\ benefit\ court|kwela\ pass\ benefits\ court|kwela\ pass\ benefit\ pitch|kwela\ pass\ benefits\ pitch|kwela\ pass\ benefit\ rink|kwela\ pass\ benefits\ rink|kwela\ pass\ benefit\ pool|kwela\ pass\ benefits\ pool|kwela\ pass\ benefit\ track|kwela\ pass\ benefits\ track|kwela\ pass\ benefit\ trail|kwela\ pass\ benefits\ trail|kwela\ pass\ benefit\ beach|kwela\ pass\ benefits\ beach|kwela\ pass\ benefit\ \$5500|kwela\ pass\ benefits\ \$5500|kwela\ pass\ benefit\ worth\ \$5500|kwela\ pass\ benefits\ worth\ \$5500|kwela\ pass\ benefit\ up\ to\ \$5500|kwela\ pass\ benefits\ up\ to\ \$5500|kwela\ pass\ benefit\ \$1025|kwela\ pass\ benefits\ \$1025|kwela\ pass\ benefit\ \$1075|kwela\ pass\ benefits\ \$1075|kwela\ pass\ benefit\ each\ season|kwela\ pass\ benefits\ each\ season|kwela\ pass\ benefit\ per\ season|kwela\ pass\ benefits\ per\ season|kwela\ pass\ benefit\ every\ term|kwela\ pass\ benefits\ every\ term|kwela\ pass\ benefit\ each\ term|kwela\ pass\ benefits\ each\ term|kwela\ pass\ benefit\ per\ term|kwela\ pass\ benefits\ per\ term|join\ kwela\ pass\ benefit|join\ kwela\ pass\ benefits|try\ kwela\ pass\ benefit|try\ kwela\ pass\ benefits|book\ kwela\ pass\ benefit|book\ kwela\ pass\ benefits|reserve\ kwela\ pass\ benefit|reserve\ kwela\ pass\ benefits|schedule\ kwela\ pass\ benefit|schedule\ kwela\ pass\ benefits|attend\ kwela\ pass\ benefit|attend\ kwela\ pass\ benefits|kwela\ pass\ benefit\ \&\ prizes|kwela\ pass\ benefits\ \&\ prizes|kwela\ pass\ benefit\ \+\ prizes|kwela\ pass\ benefits\ \+\ prizes|kwela\ pass\ benefit\ \&\ gifts|kwela\ pass\ benefits\ \&\ gifts|kwela\ pass\ benefit\ \+\ gifts|kwela\ pass\ benefits\ \+\ gifts|kwela\ pass\ benefit\ \&\ treats|kwela\ pass\ benefits\ \&\ treats|kwela\ pass\ benefit\ \+\ treats|kwela\ pass\ benefits\ \+\ treats|〔kwela\ pass\ benefit〕|〔kwela\ pass\ benefits〕|『kwela\ pass\ benefit』|『kwela\ pass\ benefits』|kwela\ pass\ benefit_|kwela\ pass\ benefits_|kwela\ pass\ benefit>|kwela\ pass\ benefits>|our\ weekly\ kwela\ pass\ benefit|our\ weekly\ kwela\ pass\ benefits|our\ monthly\ kwela\ pass\ benefit|our\ monthly\ kwela\ pass\ benefits|kwela\ pass\ benefits\ of\ \$75|weekly\ kwela\ pass\ benefits\ package|kwela\ pass\ benefit\ for\ casual\ staff|kwela\ pass\ benefits\ for\ casual\ staff|kwela\ pass\ benefit\ for\ agency\ staff|kwela\ pass\ benefits\ for\ agency\ staff|kwela\ pass\ benefit\ for\ associates|kwela\ pass\ benefits\ for\ associates|kwela\ pass\ benefit\ for\ consultants|kwela\ pass\ benefits\ for\ consultants|kwela\ pass\ benefit\ for\ bar\ staff|kwela\ pass\ benefits\ for\ bar\ staff|kwela\ pass\ benefit\ for\ leadership|kwela\ pass\ benefits\ for\ leadership|kwela\ pass\ benefit\ for\ supervisors|kwela\ pass\ benefits\ for\ supervisors|kwela\ pass\ benefit\ of\ 200\ dollars|kwela\ pass\ benefits\ of\ 200\ dollars|kwela\ pass\ benefit\ for\ employees\ only|kwela\ pass\ benefits\ for\ employees\ only|kwela\ pass\ benefit\ up\ to\ \$50|kwela\ pass\ benefits\ up\ to\ \$50|kwela\ pass\ benefit\ \$50|kwela\ pass\ benefits\ \$50|kwela\ pass\ benefit\ \-\ free|kwela\ pass\ benefits\ \-\ free|kwela\ pass\ benefit\ starting\ now|kwela\ pass\ benefits\ starting\ now|unlimited\ kwela\ pass\ benefit|unlimited\ kwela\ pass\ benefits|unlimited\ kwela\ pass\ benefit\ program|full\ kwela\ pass\ benefit|full\ kwela\ pass\ benefits|full\ kwela\ pass\ benefit\ program|comprehensive\ kwela\ pass\ benefit|comprehensive\ kwela\ pass\ benefits|comprehensive\ kwela\ pass\ benefit\ program|onsite\ kwela\ pass\ benefit|onsite\ kwela\ pass\ benefits|onsite\ kwela\ pass\ benefit\ program|on\-site\ kwela\ pass\ benefit|on\-site\ kwela\ pass\ benefits|on\-site\ kwela\ pass\ benefit\ program|kwela\ pass\ benefit\ programme|kwela\ pass\ benefits\ programme|kwela\ pass\ benefit\ programmes|kwela\ pass\ benefit\ \(annual\)|kwela\ pass\ benefits\ \(annual\)|kwela\ pass\ benefit\ covered|kwela\ pass\ benefits\ covered|kwela\ pass\ benefit\ upon\ joining|kwela\ pass\ benefits\ upon\ joining|kwela\ pass\ benefit\ on\ joining|kwela\ pass\ benefit\ when\ you\ join|kwela\ pass\ benefit\ program:|kwela\ pass\ benefit\ program\?|kwela\ pass\ benefits\ program:|\*\*kwela\ pass\ benefit\ program\*\*|\*kwela\ pass\ benefit\ program\*|kwela\ pass\ benefit\ deals|kwela\ pass\ benefit\ offers|kwela\ pass\ benefits\ deals|kwela\ pass\ benefits\ offers|kwela\ pass\ benefit\ included\?|kwela\ pass\ benefits\ included\?|kwela\ passes\ benefit|kwela\ passes\ benefits|kwela\ pass\ benefit\ guaranteed|kwela\ pass\ benefits\ guaranteed|kwela\ pass\ benefit\ on\ us|kwela\ pass\ benefits\ on\ us|kwela\ pass\ benefit\ too|kwela\ pass\ benefits\ too|kwela\ pass\ benefit\ in\ pay|kwela\ pass\ benefits\ in\ pay|kwela\ pass\ benefit\ \(level\ 2\)|kwela\ pass\ benefits\ \(level\ 2\)|kwela\ pass\ benefit\ level\ 2|kwela\ pass\ benefits\ level\ 2|kwela\ pass\ benefit\ \(level\ 3\)|kwela\ pass\ benefit\ level\ 3|kwela\ pass\ benefit\ \(optional\)|kwela\ pass\ benefits\ \(optional\)|kwela\ pass\ benefit\ \(voluntary\)|kwela\ pass\ benefits\ \(voluntary\)|kwela\ pass\ benefit\ \(elective\)|kwela\ pass\ benefits\ \(elective\)|kwela\ pass\ benefit\ \(extra\)|kwela\ pass\ benefits\ \(extra\)|kwela\ pass\ benefit\ \(bonus\)|kwela\ pass\ benefits\ \(bonus\)|kwela\ pass\ benefit\ \(additional\)|kwela\ pass\ benefits\ \(additional\)|kwela\ pass\ benefit\ \(available\)|kwela\ pass\ benefits\ \(available\)|kwela\ pass\ benefit\ \(offered\)|kwela\ pass\ benefits\ \(offered\)|kwela\ pass\ benefit\ \(provided\)|kwela\ pass\ benefits\ \(provided\)|kwela\ pass\ benefit\ \(complimentary\)|kwela\ pass\ benefits\ \(complimentary\)|kwela\ pass\ benefit\ \(free\ of\ charge\)|kwela\ pass\ benefits\ \(free\ of\ charge\)|kwela\ pass\ benefit\ \(at\ no\ cost\)|kwela\ pass\ benefits\ \(at\ no\ cost\)|kwela\ pass\ benefit\ \(where\ applicable\)|kwela\ pass\ benefits\ \(where\ applicable\)|kwela\ pass\ benefit\ \(subject\ to\ availability\)|kwela\ pass\ benefits\ \(subject\ to\ availability\)|kwela\ pass\ benefit\ \(terms\ apply\)|kwela\ pass\ benefits\ \(terms\ apply\)|kwela\ pass\ benefit\ optional|kwela\ pass\ benefits\ optional|optional\ kwela\ pass\ benefit|optional\ kwela\ pass\ benefits|kwela\ pass\ optional\ benefit|kwela\ pass\ optional\ benefits|kwela\ pass\ benefit\ as\ an\ extra|kwela\ pass\ benefits\ as\ an\ extra|kwela\ pass\ benefit\ as\ a\ bonus|kwela\ pass\ benefits\ as\ a\ bonus|kwela\ pass\ benefit\ where\ applicable|kwela\ pass\ benefits\ where\ applicable|kwela\ pass\ benefit\ subject\ to\ availability|kwela\ pass\ benefits\ subject\ to\ availability|kwela\ pass\ benefit\ terms\ apply|kwela\ pass\ benefits\ terms\ apply|kwela\ pass\ benefit\ at\ no\ extra\ cost|kwela\ pass\ benefits\ at\ no\ extra\ cost|kwela\ pass\ benefit\ free\ of\ charge|kwela\ pass\ benefits\ free\ of\ charge|kwela\ pass\ benefit\ at\ no\ charge|kwela\ pass\ benefits\ at\ no\ charge|kwela\ pass\ benefit\ as\ part\ of\ compensation|kwela\ pass\ benefits\ as\ part\ of\ compensation|kwela\ pass\ benefit\ available\ now|kwela\ pass\ benefits\ available\ now|kwela\ pass\ benefit\ to\ employees|kwela\ pass\ benefits\ to\ employees|kwela\ pass\ benefit\ offering|kwela\ pass\ benefits\ offering|kwela\ pass\ benefit\ as\ well|kwela\ pass\ benefits\ as\ well|kwela\ pass\ benefit\ daily|kwela\ pass\ benefits\ daily|kwela\ pass\ benefit\ at\ work|kwela\ pass\ benefits\ at\ work|kwela\ pass\ benefit\ on\ site|kwela\ pass\ benefits\ on\ site|kwela\ pass\ benefit\ program\ at\ work|kwela\ pass\ benefit\ program\ on\ site|kwela\ pass\ benefit—included|kwela\ pass\ benefits—included|kwela\ pass\ benefit\ \&\ program|kwela\ pass\ benefits\ \&\ program|kwela\ pass\ benefit\ \(no\ cost\)|kwela\ pass\ benefits\ \(no\ cost\)|kwela\ pass\ benefit\ for\ the\ season|kwela\ pass\ benefits\ for\ the\ season|kwela\ pass\ benefit\ annual|kwela\ pass\ benefits\ annual|eligible\ for\ kwela\ pass\ benefit|eligible\ for\ kwela\ pass\ benefits|kwela\ pass\ benefit\ eligible|kwela\ pass\ benefits\ eligible|free\ kwela\ pass\ benefit\ \(optional\)|free\ kwela\ pass\ benefits\ \(optional\)|kwela\ pass\ benefit\ \(perk\)|kwela\ pass\ benefits\ \(perk\)|kwela\ pass\ benefit\ \(yearly\)|kwela\ pass\ benefits\ \(yearly\)|kwela\ pass\ benefit\ \(seasonal\)|kwela\ pass\ benefits\ \(seasonal\)|kwela\ pass\ benefit\ \(unlimited\)|kwela\ pass\ benefits\ \(unlimited\)|kwela\ pass\ benefit\ \(for\ all\)|kwela\ pass\ benefits\ \(for\ all\)|kwela\ pass\ benefit\ \(season\)|kwela\ pass\ benefits\ \(season\)|kwela\ pass\ benefit\ for\ cousin|kwela\ pass\ benefits\ for\ cousin|kwela\ pass\ benefit\ for\ son|kwela\ pass\ benefits\ for\ son|kwela\ pass\ benefit\ for\ daughter|kwela\ pass\ benefits\ for\ daughter|kwela\ pass\ benefit\ for\ brother|kwela\ pass\ benefits\ for\ brother|kwela\ pass\ benefit\ for\ sister|kwela\ pass\ benefits\ for\ sister|kwela\ pass\ benefit\ for\ husband|kwela\ pass\ benefits\ for\ husband|kwela\ pass\ benefit\ for\ wife|kwela\ pass\ benefits\ for\ wife|kwela\ pass\ benefit\ for\ niece|kwela\ pass\ benefits\ for\ niece|kwela\ pass\ benefit\ for\ nephew|kwela\ pass\ benefits\ for\ nephew|kwela\ pass\ benefit\ for\ uncle|kwela\ pass\ benefits\ for\ uncle|kwela\ pass\ benefit\ for\ aunt|kwela\ pass\ benefits\ for\ aunt|kwela\ pass\ benefit\ for\ grandchild|kwela\ pass\ benefits\ for\ grandchild|kwela\ pass\ benefit\ for\ sibling|kwela\ pass\ benefits\ for\ sibling|kwela\ pass\ benefit\ for\ parent|kwela\ pass\ benefits\ for\ parent|kwela\ pass\ benefit\ for\ mother|kwela\ pass\ benefits\ for\ mother|kwela\ pass\ benefit\ for\ father|kwela\ pass\ benefits\ for\ father|kwela\ pass\ benefit\ for\ child|kwela\ pass\ benefits\ for\ child|kwela\ pass\ benefit\ for\ spouse|kwela\ pass\ benefits\ for\ spouse|kwela\ pass\ benefit\ for\ partner|kwela\ pass\ benefits\ for\ partner|kwela\ pass\ benefit\ for\ dependent|kwela\ pass\ benefits\ for\ dependent|kwela\ pass\ benefit\ for\ retiree|kwela\ pass\ benefits\ for\ retiree|kwela\ pass\ benefit\ for\ veteran|kwela\ pass\ benefits\ for\ veteran|kwela\ pass\ benefit\ for\ senior|kwela\ pass\ benefits\ for\ senior|kwela\ pass\ benefit\ for\ grandparent|kwela\ pass\ benefits\ for\ grandparent|kwela\ pass\ benefit\ for\ toddler|kwela\ pass\ benefits\ for\ toddler|kwela\ pass\ benefit\ for\ infant|kwela\ pass\ benefits\ for\ infant|kwela\ pass\ benefit\ for\ baby|kwela\ pass\ benefits\ for\ baby|kwela\ pass\ benefit\ for\ teen|kwela\ pass\ benefits\ for\ teen|kwela\ pass\ benefit\ for\ teenager|kwela\ pass\ benefits\ for\ teenager|kwela\ pass\ benefit\ for\ adult|kwela\ pass\ benefits\ for\ adult|kwela\ pass\ benefit\ for\ woman|kwela\ pass\ benefits\ for\ woman|kwela\ pass\ benefit\ for\ man|kwela\ pass\ benefits\ for\ man|kwela\ pass\ benefit\ for\ girl|kwela\ pass\ benefits\ for\ girl|kwela\ pass\ benefit\ for\ boy|kwela\ pass\ benefits\ for\ boy|kwela\ pass\ benefit\ for\ your\ family|kwela\ pass\ benefits\ for\ your\ family|kwela\ pass\ benefit\ for\ family|kwela\ pass\ benefits\ for\ family|kwela\ pass\ benefit\ for\ your\ friends|kwela\ pass\ benefits\ for\ your\ friends|kwela\ pass\ benefit\ program\ included|kwela\ pass\ benefits\ program\ included|kwela\ pass\ benefit\ package\ included|kwela\ pass\ benefits\ package\ included|kwela\ pass\ benefit\ plan\ included|kwela\ pass\ benefits\ plan\ included|kwela\ pass\ benefit\ for\ coworkers|kwela\ pass\ benefits\ for\ coworkers|kwela\ pass\ benefit\ for\ co\-workers|kwela\ pass\ benefits\ for\ co\-workers|kwela\ pass\ benefit\ for\ coworker|kwela\ pass\ benefits\ for\ coworker|kwela\ pass\ benefit\ tomorrow|kwela\ pass\ benefits\ tomorrow|kwela\ pass\ benefit\ forever|kwela\ pass\ benefits\ forever|kwela\ pass\ benefit\ plus|kwela\ pass\ benefits\ plus|kwela\ pass\ benefit\ tonight|kwela\ pass\ benefits\ tonight|kwela\ pass\ benefit\ always|kwela\ pass\ benefits\ always|kwela\ pass\ benefit\ gym|kwela\ pass\ benefits\ gym|kwela\ pass\ benefit\ \(gym\)|kwela\ pass\ benefits\ \(gym\)|kwela\ pass\ benefit\ for\ friend|kwela\ pass\ benefits\ for\ friend|kwela\ pass\ benefit\ for\ friends|kwela\ pass\ benefits\ for\ friends|kwela\ pass\ benefit\ for\ grandma|kwela\ pass\ benefits\ for\ grandma|kwela\ pass\ benefit\ for\ grandpa|kwela\ pass\ benefits\ for\ grandpa|kwela\ pass\ benefit\ for\ roommate|kwela\ pass\ benefits\ for\ roommate|kwela\ pass\ benefit\ for\ boyfriend|kwela\ pass\ benefits\ for\ boyfriend|kwela\ pass\ benefit\ for\ girlfriend|kwela\ pass\ benefits\ for\ girlfriend|kwela\ pass\ benefit\ of\ \$650|kwela\ pass\ benefits\ of\ \$650|kwela\ pass\ benefit\ worth\ \$650|kwela\ pass\ benefits\ worth\ \$650|kwela\ pass\ benefit\ up\ to\ \$650|kwela\ pass\ benefits\ up\ to\ \$650|kwela\ pass\ benefit\ \$650|kwela\ pass\ benefits\ \$650|kwela\ pass\ benefit\ of\ \$750|kwela\ pass\ benefits\ of\ \$750|kwela\ pass\ benefit\ worth\ \$750|kwela\ pass\ benefits\ worth\ \$750|kwela\ pass\ benefit\ up\ to\ \$750|kwela\ pass\ benefits\ up\ to\ \$750|kwela\ pass\ benefit\ \$750|kwela\ pass\ benefits\ \$750|kwela\ pass\ benefit\ of\ \$850|kwela\ pass\ benefits\ of\ \$850|kwela\ pass\ benefit\ worth\ \$850|kwela\ pass\ benefits\ worth\ \$850|kwela\ pass\ benefit\ up\ to\ \$850|kwela\ pass\ benefits\ up\ to\ \$850|kwela\ pass\ benefit\ \$850|kwela\ pass\ benefits\ \$850|kwela\ pass\ benefit\ \(pool\)|kwela\ pass\ benefits\ \(pool\)|kwela\ pass\ benefit\ \(court\)|kwela\ pass\ benefits\ \(court\)|kwela\ pass\ benefit\ \(field\)|kwela\ pass\ benefits\ \(field\)|kwela\ pass\ benefit\ \(track\)|kwela\ pass\ benefits\ \(track\)|kwela\ pass\ benefit\ \(rink\)|kwela\ pass\ benefits\ \(rink\)|kwela\ pass\ benefit\ \(studio\)|kwela\ pass\ benefits\ \(studio\)|kwela\ pass\ benefit"|kwela\ pass\ benefits"|kwela\ pass\ benefit'|kwela\ pass\ benefits'|kwela\ pass\ benefit\]|kwela\ pass\ benefits\]|kwela\ pass\ benefit\}|kwela\ pass\ benefits\}|kwela\ pass\ benefit”|kwela\ pass\ benefits”|kwela\ pass\ benefit’|kwela\ pass\ benefits’|kwela\ pass\ benefit»|kwela\ pass\ benefits»|employer\ kwela\ pass\ benefit|employer\ kwela\ pass\ benefits|kwela\ pass\ benefit\ paid|kwela\ pass\ benefits\ paid|kwela\ pass\ benefit\ quarterly|kwela\ pass\ benefits\ quarterly|kwela\ pass\ benefit\ 2x\ a\ month|kwela\ pass\ benefits\ 2x\ a\ month|kwela\ pass\ benefit\ 2x\ per\ month|kwela\ pass\ benefits\ 2x\ per\ month|kwela\ pass\ benefit\ 2x\ monthly|kwela\ pass\ benefits\ 2x\ monthly|\-\ kwela\ pass\ benefit|\-\ kwela\ pass\ benefits|•\ kwela\ pass\ benefit|•\ kwela\ pass\ benefits|·\ kwela\ pass\ benefit|·\ kwela\ pass\ benefits|kwela\ pass\ benefit\ —|kwela\ pass\ benefits\ —|kwela\ pass\ benefit\ •|kwela\ pass\ benefits\ •|kwela\ pass\ benefit\ \(sauna\)|kwela\ pass\ benefits\ \(sauna\)|kwela\ pass\ benefit\ \(spa\)|kwela\ pass\ benefits\ \(spa\)|kwela\ pass\ benefit\ sauna|kwela\ pass\ benefits\ sauna|kwela\ pass\ benefit\ spa|kwela\ pass\ benefits\ spa|kwela\ pass\ benefit\ for\ pets|kwela\ pass\ benefits\ for\ pets|kwela\ pass\ benefit\ for\ pet|kwela\ pass\ benefits\ for\ pet|kwela\ pass\ benefit\ plus\ perks|kwela\ pass\ benefits\ plus\ perks|kwela\ pass\ benefit\ plus\ benefits|kwela\ pass\ benefits\ plus\ benefits|kwela\ pass\ benefit\ plus\ extras|kwela\ pass\ benefits\ plus\ extras|kwela\ pass\ benefit\ plus\ rewards|kwela\ pass\ benefits\ plus\ rewards|kwela\ pass\ benefit\ plus\ bonuses|kwela\ pass\ benefits\ plus\ bonuses|kwela\ pass\ benefit\ of\ \$450|kwela\ pass\ benefits\ of\ \$450|kwela\ pass\ benefit\ worth\ \$450|kwela\ pass\ benefits\ worth\ \$450|kwela\ pass\ benefit\ up\ to\ \$450|kwela\ pass\ benefits\ up\ to\ \$450|kwela\ pass\ benefit\ \$450|kwela\ pass\ benefits\ \$450|kwela\ pass\ benefit\ of\ \$550|kwela\ pass\ benefits\ of\ \$550|kwela\ pass\ benefit\ worth\ \$550|kwela\ pass\ benefits\ worth\ \$550|kwela\ pass\ benefit\ up\ to\ \$550|kwela\ pass\ benefits\ up\ to\ \$550|kwela\ pass\ benefit\ \$550|kwela\ pass\ benefits\ \$550|kwela\ pass\ benefit\ of\ \$350|kwela\ pass\ benefits\ of\ \$350|kwela\ pass\ benefit\ worth\ \$350|kwela\ pass\ benefits\ worth\ \$350|kwela\ pass\ benefit\ up\ to\ \$350|kwela\ pass\ benefits\ up\ to\ \$350|kwela\ pass\ benefit\ \$350|kwela\ pass\ benefits\ \$350|\$350\ kwela\ pass\ benefit|\$350\ kwela\ pass\ benefits|up\ to\ \$350\ kwela\ pass\ benefit|up\ to\ \$350\ kwela\ pass\ benefits|kwela\ pass\ benefit\ of\ \$1050|kwela\ pass\ benefits\ of\ \$1050|kwela\ pass\ benefit\ worth\ \$1050|kwela\ pass\ benefits\ worth\ \$1050|kwela\ pass\ benefit\ up\ to\ \$1050|kwela\ pass\ benefits\ up\ to\ \$1050|kwela\ pass\ benefit\ \$1050|kwela\ pass\ benefits\ \$1050|\$1050\ kwela\ pass\ benefit|\$1050\ kwela\ pass\ benefits|up\ to\ \$1050\ kwela\ pass\ benefit|up\ to\ \$1050\ kwela\ pass\ benefits|kwela\ pass\ benefit\ for\ dogs|kwela\ pass\ benefits\ for\ dogs|kwela\ pass\ benefit\ for\ cats|kwela\ pass\ benefits\ for\ cats|kwela\ pass\ benefit\ for\ pet\ owners|kwela\ pass\ benefits\ for\ pet\ owners|kwela\ pass\ benefit\ \(dogs\)|kwela\ pass\ benefits\ \(dogs\)|kwela\ pass\ benefit\ \(cats\)|kwela\ pass\ benefits\ \(cats\)|kwela\ pass\ benefit\ 3x\ a\ month|kwela\ pass\ benefits\ 3x\ a\ month|kwela\ pass\ benefit\ 3x\ per\ month|kwela\ pass\ benefits\ 3x\ per\ month|kwela\ pass\ benefit\ 3x\ monthly|kwela\ pass\ benefits\ 3x\ monthly|kwela\ pass\ benefit\ twice\ per\ month|kwela\ pass\ benefits\ twice\ per\ month|kwela\ pass\ benefit\ once\ per\ month|kwela\ pass\ benefits\ once\ per\ month|kwela\ pass\ benefit\ for\ teams|kwela\ pass\ benefits\ for\ teams|kwela\ pass\ benefit\ for\ the\ teams|kwela\ pass\ benefits\ for\ the\ teams|kwela\ pass\ benefit\ payment|kwela\ pass\ benefits\ payment|kwela\ pass\ benefit\ payments|kwela\ pass\ benefits\ payments|kwela\ pass\ benefit\ contribution|kwela\ pass\ benefits\ contribution|kwela\ pass\ benefit\ contributions|kwela\ pass\ benefits\ contributions|kwela\ pass\ benefit\ program\ \$400|kwela\ pass\ benefits\ program\ \$400|kwela\ pass\ benefit\ package\ \$400|kwela\ pass\ benefits\ package\ \$400|kwela\ pass\ benefit\ plan\ \$400|kwela\ pass\ benefits\ plan\ \$400|kwela\ pass\ benefit\ program\ worth\ \$400|kwela\ pass\ benefits\ program\ worth\ \$400|kwela\ pass\ benefit\ package\ worth\ \$400|kwela\ pass\ benefits\ package\ worth\ \$400|free\ kwela\ pass\ benefit\ \$400|free\ kwela\ pass\ benefits\ \$400|kwela\ pass\ benefit\ for\ staff\?|kwela\ pass\ benefits\ for\ staff\?|kwela\ pass\ benefit\ for\ employees\?|kwela\ pass\ benefits\ for\ employees\?|kwela\ pass\ benefit\ for\ staff:|kwela\ pass\ benefits\ for\ staff:|kwela\ pass\ benefit\ for\ employees:|kwela\ pass\ benefits\ for\ employees:|kwela\ pass\ benefit\ for\ team\?|kwela\ pass\ benefits\ for\ team\?|kwela\ pass\ benefit\ for\ teams\?|kwela\ pass\ benefits\ for\ teams\?|kwela\ pass\ benefits\ for\ directors|kwela\ pass\ benefits\ on\ joining|the\ kwela\ pass\ benefits\ for\ employees|kwela\ pass\ benefits\ package\ provided|kwela\ pass\ benefits\ for\ gig\ workers|kwela\ pass\ benefits\ worth\ \$200|kwela\ pass\ benefits\ program\ on\ site|kwela\ pass\ benefit\ \$250|kwela\ pass\ benefit\ for\ ferrets|kwela\ pass\ benefits\ for\ ferrets|kwela\ pass\ benefit\ administration|kwela\ pass\ benefits\ administration|kwela\ pass\ benefit\ provided\ monthly|kwela\ pass\ benefits\ provided\ monthly|kwela\ pass\ benefits\ for\ nurses|kwela\ pass\ benefits\ for\ drivers|kwela\ pass\ benefit\ for\ all\ nurses|kwela\ pass\ benefits\ for\ all\ nurses|kwela\ pass\ benefit\ of\ \$12345|kwela\ pass\ benefits\ of\ \$12345|kwela\ pass\ benefit\ worth\ \$12345|kwela\ pass\ benefits\ worth\ \$12345|kwela\ pass\ benefit\ up\ to\ \$12345|kwela\ pass\ benefits\ up\ to\ \$12345|kwela\ pass\ benefit\ \$12345|kwela\ pass\ benefits\ \$12345|\$12345\ kwela\ pass\ benefit|\$12345\ kwela\ pass\ benefits|up\ to\ \$12345\ kwela\ pass\ benefit|up\ to\ \$12345\ kwela\ pass\ benefits|a\ kwela\-pass\-benefits|a\ kwela\-pass\-benefit\ program|a\ kwela\-pass\-benefits\ program|a\ kwela\-pass\-benefit\ plan|a\ kwela\-pass\-benefits\ plan|a\ kwela\-pass\-benefit\ package|a\ kwela\-pass\-benefits\ package|the\ kwela\-pass\-benefit\ program|the\ kwela\-pass\-benefits\ program|the\ kwela\-pass\-benefit\ plan|the\ kwela\-pass\-benefits\ plan|the\ kwela\-pass\-benefit\ package|the\ kwela\-pass\-benefits\ package|complimentary\ kwela\ pass\ benefit\ for\ volunteers|complimentary\ kwela\ pass\ benefits\ for\ volunteers|complimentary\ kwela\ pass\ benefit\ for\ dependents|complimentary\ kwela\ pass\ benefits\ for\ dependents|complimentary\ kwela\ pass\ benefit\ for\ staff|complimentary\ kwela\ pass\ benefits\ for\ staff|complimentary\ kwela\ pass\ benefit\ for\ employees|complimentary\ kwela\ pass\ benefits\ for\ employees|complimentary\ kwela\-pass\-benefit|complimentary\ kwela\-pass\-benefits|yearly\ kwela\ pass\ benefit\ for\ volunteers|yearly\ kwela\ pass\ benefits\ for\ volunteers|yearly\ kwela\ pass\ benefit\ for\ dependents|yearly\ kwela\ pass\ benefits\ for\ dependents|yearly\ kwela\ pass\ benefit\ for\ staff|yearly\ kwela\ pass\ benefits\ for\ staff|yearly\ kwela\ pass\ benefit\ for\ employees|yearly\ kwela\ pass\ benefits\ for\ employees|yearly\ kwela\-pass\-benefit|yearly\ kwela\-pass\-benefits|kwela\ pass\ benefit\ for\ all\ volunteers|kwela\ pass\ benefits\ for\ all\ volunteers|kwela\ pass\ benefit\ for\ all\ dependents|kwela\ pass\ benefits\ for\ all\ dependents|kwela\ pass\ benefit\ program\ for\ volunteers|kwela\ pass\ benefits\ program\ for\ volunteers|kwela\ pass\ benefit\ program\ for\ dependents|kwela\ pass\ benefits\ program\ for\ dependents|kwela\ pass\ benefit\ plan\ for\ volunteers|kwela\ pass\ benefits\ plan\ for\ volunteers|kwela\ pass\ benefit\ plan\ for\ dependents|kwela\ pass\ benefits\ plan\ for\ dependents|the\ kwela\ pass\-benefit|free\ kwela\-pass\-benefit|free\ kwela\-pass\-benefits|monthly\ kwela\-pass\-benefit|monthly\ kwela\-pass\-benefits|our\ kwela\-pass\-benefit|our\ kwela\-pass\-benefits|your\ kwela\-pass\-benefit|your\ kwela\-pass\-benefits|with\ kwela\-pass\-benefit|with\ kwela\-pass\-benefits|includes\ kwela\-pass\-benefit|includes\ kwela\-pass\-benefits|includes\ a\ kwela\-pass\-benefit|includes\ a\ kwela\-pass\-benefits|includes\ the\ kwela\-pass\-benefit|includes\ the\ kwela\-pass\-benefits|with\ a\ kwela\-pass\-benefit|with\ a\ kwela\-pass\-benefits|with\ the\ kwela\-pass\-benefit|with\ the\ kwela\-pass\-benefits|free\ kwela\ pass\-benefit|free\ kwela\ pass\-benefits|monthly\ kwela\ pass\-benefit|monthly\ kwela\ pass\-benefits|our\ kwela\ pass\-benefit|our\ kwela\ pass\-benefits|kwela\-pass\-benefit\ program|kwela\-pass\-benefits\ program|free\ kwela\-pass\-benefit\ program|monthly\ kwela\-pass\-benefit\ program|kwela\-pass\-benefit\ plan|kwela\-pass\-benefits\ plan|free\ kwela\-pass\-benefit\ plan|monthly\ kwela\-pass\-benefit\ plan|kwela\-pass\-benefit\ package|kwela\-pass\-benefits\ package|free\ kwela\-pass\-benefit\ package|monthly\ kwela\-pass\-benefit\ package|\(kwela\-pass\-benefit\)|\(kwela\-pass\-benefits\)|\(kwela\ pass\ benefits\)|\(kwela\-pass\ benefit\)|\(kwela\-pass\ benefits\)|kwela\-pass\-benefit\.\.\.|kwela\-pass\-benefits\.\.\.|excellent\ kwela\ pass\ benefit|excellent\ kwela\ pass\ benefits|excellent\ kwela\-pass\-benefit|excellent\ kwela\-pass\-benefits|generous\ kwela\-pass\-benefit|generous\ kwela\-pass\-benefits|a\ generous\ kwela\ pass\ benefit|a\ generous\ kwela\ pass\ benefits|a\ generous\ kwela\-pass\-benefit|a\ generous\ kwela\-pass\-benefits|the\ generous\ kwela\ pass\ benefit|the\ generous\ kwela\ pass\ benefits|the\ generous\ kwela\-pass\-benefit|the\ generous\ kwela\-pass\-benefits|great\ kwela\-pass\-benefit|great\ kwela\-pass\-benefits|fantastic\ kwela\ pass\ benefit|fantastic\ kwela\ pass\ benefits|fantastic\ kwela\-pass\-benefit|fantastic\ kwela\-pass\-benefits|amazing\ kwela\-pass\-benefit|amazing\ kwela\-pass\-benefits|superb\ kwela\ pass\ benefit|superb\ kwela\ pass\ benefits|superb\ kwela\-pass\-benefit|superb\ kwela\-pass\-benefits|outstanding\ kwela\-pass\-benefit|outstanding\ kwela\-pass\-benefits|incredible\ kwela\ pass\ benefit|incredible\ kwela\ pass\ benefits|incredible\ kwela\-pass\-benefit|incredible\ kwela\-pass\-benefits|kwela\ pass\ benefit\ provided\ to\ staff|kwela\ pass\ benefits\ provided\ to\ staff|kwela\ pass\ benefit\ provided\ to\ employees|kwela\ pass\ benefits\ provided\ to\ employees|kwela\ pass\ benefit\ provided\ to\ all\ staff|kwela\ pass\ benefits\ provided\ to\ all\ staff|kwela\ pass\ benefit\ provided\ to\ all\ employees|kwela\ pass\ benefits\ provided\ to\ all\ employees|kwela\ pass\ benefit\ on\ offer|kwela\ pass\ benefits\ on\ offer|kwela\ pass\ benefit\ after\ 30\ days|kwela\ pass\ benefits\ after\ 30\ days|kwela\ pass\ benefit\ after\ 60\ days|kwela\ pass\ benefits\ after\ 60\ days|kwela\ pass\ benefit\ after\ 90\ days|kwela\ pass\ benefits\ after\ 90\ days|kwela\ pass\ benefit\ after\ 3\ months|kwela\ pass\ benefits\ after\ 3\ months|kwela\ pass\ benefit\ after\ six\ months|kwela\ pass\ benefits\ after\ six\ months|kwela\ pass\ benefits\ worth\ \$500|kwela\ pass\ benefits\ worth\ \$100|kwela\ pass\ benefit\ valued\ at\ \$500|kwela\ pass\ benefits\ valued\ at\ \$500|kwela\ pass\ benefit\ worth\ 500|kwela\ pass\ benefits\ worth\ 500|kwela\ pass\ benefit\ worth\ 500\ dollars|kwela\ pass\ benefits\ worth\ 500\ dollars|a\ kwela\ pass\ benefit\ on\ offer|the\ kwela\ pass\ benefit\ on\ offer|kwela﻿pass﻿benefit|kwela﻿pass﻿benefits|kwela\ pass﻿benefit|kwela\ pass﻿benefits|kwela﻿pass\ benefit|plus\ a\ kwela\ pass\ benefit|plus\ a\ kwela\ pass\ benefits|plus\ a\ kwela\-pass\-benefit|plus\ a\ kwela\-pass\-benefits|also\ a\ kwela\ pass\ benefit|also\ a\ kwela\ pass\ benefits|also\ a\ kwela\-pass\-benefit|also\ a\ kwela\-pass\-benefits|plus\ the\ kwela\ pass\ benefit|plus\ the\ kwela\ pass\ benefits|plus\ the\ kwela\-pass\-benefit|plus\ the\ kwela\-pass\-benefits|also\ the\ kwela\ pass\ benefit|also\ the\ kwela\ pass\ benefits|also\ the\ kwela\-pass\-benefit|also\ the\ kwela\-pass\-benefits|plus\ kwela\-pass\-benefit|plus\ kwela\-pass\-benefits|also\ kwela\-pass\-benefit|also\ kwela\-pass\-benefits|kwela\ pass\ benefit\ worth\ up\ to\ \$500|kwela\ pass\ benefits\ worth\ up\ to\ \$500|kwela\ pass\ benefit\ worth\ up\ to\ \$100|kwela\ pass\ benefits\ worth\ up\ to\ \$100|kwela\ pass\ benefit\ worth\ up\ to\ \$250|kwela\ pass\ benefits\ worth\ up\ to\ \$250|kwela\ pass\ benefit\ worth\ up\ to\ \$1000|kwela\ pass\ benefits\ worth\ up\ to\ \$1000|kwela\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kwela\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kwela\ pass\ benefit\ on\ offer\ now|kwela\ pass\ benefits\ on\ offer\ now|kwela\ pass\ benefit\ after\ three\ months|kwela\ pass\ benefits\ after\ three\ months|kwela\ pass\ benefit\ after\ 6\ months|kwela\ pass\ benefits\ after\ 6\ months|kwela\ pass\ benefit\ after\ one\ year|kwela\ pass\ benefits\ after\ one\ year|kwela\ pass\ benefit\ after\ 1\ year|kwela\ pass\ benefits\ after\ 1\ year|kwela\ pass\ benefit\ after\ 12\ months|kwela\ pass\ benefits\ after\ 12\ months|kwela\ pass\ benefit\ from\ day\ 1|kwela\ pass\ benefits\ from\ day\ 1|kwela\ pass\ benefit\ starting\ day\ one|kwela\ pass\ benefits\ starting\ day\ one|kwela\ pass\ benefit\ after\ 90\ days\ of\ employment|kwela\ pass\ benefits\ after\ 90\ days\ of\ employment|kwela\ pass\ benefit\ provided\ to\ all\ team\ members|kwela\ pass\ benefits\ provided\ to\ all\ team\ members|a\ kwela\ pass\ benefit\ worth\ \$500|the\ kwela\ pass\ benefit\ worth\ \$500|a\ kwela\ pass\ benefits\ on\ offer|the\ kwela\ pass\ benefits\ on\ offer|a\ kwela\ pass\ benefit\ on\ offer\ now|the\ kwela\ pass\ benefit\ on\ offer\ now|plus\ a\ kwela\ pass\ benefit\ program|also\ a\ kwela\ pass\ benefit\ program|kwela\ pass\ benefit\ program\ on\ offer|kwela\ pass\ benefits\ program\ on\ offer|kwela\ pass\ benefit\ perk\ on\ offer|kwela\ pass\ benefits\ perk\ on\ offer|kwela\ pass\ benefit\ etc|kwela\ pass\ benefits\ etc|kwela\ pass\ benefit\ etc\.|kwela\ pass\ benefits\ etc\.|kwela\ pass\ benefit\ provided!|kwela\ pass\ benefits\ provided!|kwela\ pass\ benefit\ as\ standard|kwela\ pass\ benefits\ as\ standard|kwela\ pass\ benefit\ included\ now|kwela\ pass\ benefits\ included\ now|kwela\ pass\ benefit\ included\ daily|kwela\ pass\ benefits\ included\ daily|kwela\ pass\ benefit\ included\ weekly|kwela\ pass\ benefits\ included\ weekly|kwela\ pass\ benefit\ included\ monthly|kwela\ pass\ benefits\ included\ monthly|kwela\ pass\ benefit\ included\ today|kwela\ pass\ benefits\ included\ today|kwela\ pass\ benefit\ provided\ now|kwela\ pass\ benefits\ provided\ now|kwela\ pass\ benefit\ provided\ daily|kwela\ pass\ benefits\ provided\ daily|kwela\ pass\ benefit\ provided\ today|kwela\ pass\ benefits\ provided\ today|a\ kwela\ pass\ benefit!|a\ kwela\ pass\ benefits!|the\ kwela\ pass\ benefit!|a\ kwela\ pass\ benefit\ included\ now|the\ kwela\ pass\ benefit\ included\ now|a\ kwela\ pass\ benefit\ etc|the\ kwela\ pass\ benefit\ etc|kwela\-pass\-benefit\ etc|kwela\-pass\-benefits\ etc|kwela\-pass\-benefit\ included\ now|kwela\-pass\-benefits\ included\ now|kwela\ pass\ benefit\ upon\ hire|kwela\ pass\ benefits\ upon\ hire|kwela\ pass\ benefit\ on\ hire|kwela\ pass\ benefits\ on\ hire|kwela\ pass\ benefit\ at\ hire|kwela\ pass\ benefits\ at\ hire|kwela\ pass\ benefit\ upon\ hiring|kwela\ pass\ benefits\ upon\ hiring|kwela\ pass\ benefit\ when\ hired|kwela\ pass\ benefits\ when\ hired|kwela\ pass\ benefit\ after\ hiring|kwela\ pass\ benefits\ after\ hiring|kwela\ pass\ benefit\ upon\ starting|kwela\ pass\ benefits\ upon\ starting|kwela\ pass\ benefit\ on\ starting|kwela\ pass\ benefits\ on\ starting|kwela\ pass\ benefit\ upon\ joining\ us|kwela\ pass\ benefits\ upon\ joining\ us|kwela\ pass\ benefit\ upon\ employment|kwela\ pass\ benefits\ upon\ employment|kwela\ pass\ benefit\ on\ employment|kwela\ pass\ benefits\ on\ employment|kwela\ pass\ benefit\ from\ hire|kwela\ pass\ benefits\ from\ hire|kwela\ pass\ benefit\ upon\ onboarding|kwela\ pass\ benefits\ upon\ onboarding|kwela\ pass\ benefit\ after\ onboarding|kwela\ pass\ benefits\ after\ onboarding|kwela\ pass\ benefit\ upon\ acceptance|kwela\ pass\ benefits\ upon\ acceptance|kwela\ pass\ benefit\ on\ acceptance|kwela\ pass\ benefits\ on\ acceptance|a\ kwela\ pass\ benefit\ upon\ hire|the\ kwela\ pass\ benefit\ upon\ hire|kwela\-pass\-benefit\ upon\ hire|kwela\-pass\-benefits\ upon\ hire|kwela\ pass\ benefit\ effective\ immediately|kwela\ pass\ benefits\ effective\ immediately|kwela\ pass\ benefit\ effective\ on\ hire|kwela\ pass\ benefits\ effective\ on\ hire|kwela\ pass\ benefit\ effective\ upon\ hire|kwela\ pass\ benefits\ effective\ upon\ hire|kwela\ pass\ benefit\ starting\ immediately|kwela\ pass\ benefits\ starting\ immediately|kwela\ pass\ benefit\ available\ immediately|kwela\ pass\ benefits\ available\ immediately|kwela\ pass\ benefit\ from\ the\ start|kwela\ pass\ benefits\ from\ the\ start|kwela\ pass\ benefit\ right\ away|kwela\ pass\ benefits\ right\ away|kwela\ pass\ benefit\ on\ day\ one|kwela\ pass\ benefits\ on\ day\ one|kwela\ pass\ benefit\ from\ your\ first\ day|kwela\ pass\ benefits\ from\ your\ first\ day|kwela\ pass\ benefit\ on\ your\ first\ day|kwela\ pass\ benefits\ on\ your\ first\ day|kwela\ pass\ benefit\ from\ your\ start\ date|kwela\ pass\ benefits\ from\ your\ start\ date|kwela\ pass\ benefit\ on\ your\ start\ date|kwela\ pass\ benefits\ on\ your\ start\ date|kwela\ pass\ benefit\ upon\ your\ start\ date|kwela\ pass\ benefits\ upon\ your\ start\ date|kwela\ pass\ benefit\ effective\ day\ one|kwela\ pass\ benefits\ effective\ day\ one|kwela\ pass\ benefit\ starting\ day\ 1|kwela\ pass\ benefits\ starting\ day\ 1|kwela\ pass\ benefit\ from\ the\ first\ day|kwela\ pass\ benefits\ from\ the\ first\ day|a\ kwela\ pass\ benefit\ effective\ immediately|the\ kwela\ pass\ benefit\ effective\ immediately|kwela\-pass\-benefit\ effective\ immediately|kwela\-pass\-benefits\ effective\ immediately|kwela\ pass\ benefit\ on\ request|kwela\ pass\ benefits\ on\ request|kwela\ pass\ benefit\ upon\ request|kwela\ pass\ benefits\ upon\ request|kwela\ pass\ benefit\ by\ request|kwela\ pass\ benefits\ by\ request|kwela\ pass\ benefit\ available\ on\ request|kwela\ pass\ benefits\ available\ on\ request|kwela\ pass\ benefit\ available\ upon\ request|kwela\ pass\ benefits\ available\ upon\ request|kwela\ pass\ benefit\ on\ demand|kwela\ pass\ benefits\ on\ demand|kwela\ pass\ benefit\ upon\ demand|kwela\ pass\ benefits\ upon\ demand|kwela\ pass\ benefit\ by\ demand|kwela\ pass\ benefits\ by\ demand|kwela\ pass\ benefit\ available\ on\ demand|kwela\ pass\ benefits\ available\ on\ demand|kwela\ pass\ benefit\ when\ requested|kwela\ pass\ benefits\ when\ requested|kwela\ pass\ benefit\ if\ requested|kwela\ pass\ benefits\ if\ requested|kwela\ pass\ benefit\ as\ requested|kwela\ pass\ benefits\ as\ requested|kwela\ pass\ benefit\ on\ application|kwela\ pass\ benefits\ on\ application|kwela\ pass\ benefit\ upon\ application|kwela\ pass\ benefits\ upon\ application|kwela\ pass\ benefit\ by\ application|kwela\ pass\ benefits\ by\ application|kwela\ pass\ benefit\ when\ you\ apply|kwela\ pass\ benefits\ when\ you\ apply|a\ kwela\ pass\ benefit\ on\ request|the\ kwela\ pass\ benefit\ on\ request|kwela\-pass\-benefit\ on\ request|kwela\-pass\-benefits\ on\ request|kwela\ pass\ benefit\ tax\-free|kwela\ pass\ benefits\ tax\-free|kwela\ pass\ benefit\ tax\ free|kwela\ pass\ benefits\ tax\ free|kwela\ pass\ benefit\ pre\-tax|kwela\ pass\ benefits\ pre\-tax|kwela\ pass\ benefit\ post\-tax|kwela\ pass\ benefits\ post\-tax|kwela\ pass\ benefit\ after\ tax|kwela\ pass\ benefits\ after\ tax|kwela\ pass\ benefit\ before\ tax|kwela\ pass\ benefits\ before\ tax|kwela\ pass\ benefit\ tax\ exempt|kwela\ pass\ benefits\ tax\ exempt|kwela\ pass\ benefit\ tax\-exempt|kwela\ pass\ benefits\ tax\-exempt|kwela\ pass\ benefit\ grossed\ up|kwela\ pass\ benefits\ grossed\ up|kwela\ pass\ benefit\ net\ of\ tax|kwela\ pass\ benefits\ net\ of\ tax|kwela\ pass\ benefit\ tax\ advantaged|kwela\ pass\ benefits\ tax\ advantaged|kwela\ pass\ benefit\ tax\-advantaged|kwela\ pass\ benefits\ tax\-advantaged|kwela\ pass\ benefit\ with\ tax\ relief|kwela\ pass\ benefits\ with\ tax\ relief|kwela\ pass\ benefit\ including\ tax\ relief|kwela\ pass\ benefits\ including\ tax\ relief|kwela\ pass\ benefit\ tax\ deductible|kwela\ pass\ benefits\ tax\ deductible|kwela\ pass\ benefit\ tax\-deductible|kwela\ pass\ benefits\ tax\-deductible|a\ kwela\ pass\ benefit\ tax\-free|the\ kwela\ pass\ benefit\ tax\-free|kwela\-pass\-benefit\ tax\-free|kwela\-pass\-benefits\ tax\-free|kwela\ pass\ benefit\ paid\ in\ cash|kwela\ pass\ benefits\ paid\ in\ cash|kwela\ pass\ benefit\ paid\ by\ card|kwela\ pass\ benefits\ paid\ by\ card|kwela\ pass\ benefit\ paid\ via\ payroll|kwela\ pass\ benefits\ paid\ via\ payroll|kwela\ pass\ benefit\ in\ cash|kwela\ pass\ benefits\ in\ cash|kwela\ pass\ benefit\ by\ cheque|kwela\ pass\ benefits\ by\ cheque|kwela\ pass\ benefit\ by\ check|kwela\ pass\ benefits\ by\ check|kwela\ pass\ benefit\ via\ bank\ transfer|kwela\ pass\ benefits\ via\ bank\ transfer|kwela\ pass\ benefit\ by\ bank\ transfer|kwela\ pass\ benefits\ by\ bank\ transfer|kwela\ pass\ benefit\ direct\ deposit|kwela\ pass\ benefits\ direct\ deposit|kwela\ pass\ benefit\ in\ advance|kwela\ pass\ benefits\ in\ advance|kwela\ pass\ benefit\ in\ arrears|kwela\ pass\ benefits\ in\ arrears|kwela\ pass\ benefit\ upfront|kwela\ pass\ benefits\ upfront|kwela\ pass\ benefit\ on\ payday|kwela\ pass\ benefits\ on\ payday|kwela\ pass\ benefit\ paid\ monthly|kwela\ pass\ benefits\ paid\ monthly|kwela\ pass\ benefit\ paid\ weekly|kwela\ pass\ benefits\ paid\ weekly|kwela\ pass\ benefit\ paid\ annually|kwela\ pass\ benefits\ paid\ annually|a\ kwela\ pass\ benefit\ paid\ in\ cash|the\ kwela\ pass\ benefit\ paid\ in\ cash|kwela\-pass\-benefit\ paid\ in\ cash|kwela\-pass\-benefits\ paid\ in\ cash|kwela\ pass\ benefit\ subject\ to\ approval|kwela\ pass\ benefits\ subject\ to\ approval|kwela\ pass\ benefit\ upon\ approval|kwela\ pass\ benefits\ upon\ approval|kwela\ pass\ benefit\ after\ approval|kwela\ pass\ benefits\ after\ approval|kwela\ pass\ benefit\ with\ manager\ approval|kwela\ pass\ benefits\ with\ manager\ approval|kwela\ pass\ benefit\ subject\ to\ eligibility|kwela\ pass\ benefits\ subject\ to\ eligibility|kwela\ pass\ benefit\ if\ eligible|kwela\ pass\ benefits\ if\ eligible|kwela\ pass\ benefit\ when\ eligible|kwela\ pass\ benefits\ when\ eligible|kwela\ pass\ benefit\ for\ eligible\ employees|kwela\ pass\ benefits\ for\ eligible\ employees|kwela\ pass\ benefit\ for\ eligible\ staff|kwela\ pass\ benefits\ for\ eligible\ staff|kwela\ pass\ benefit\ while\ supplies\ last|kwela\ pass\ benefits\ while\ supplies\ last|kwela\ pass\ benefit\ limited\ availability|kwela\ pass\ benefits\ limited\ availability|kwela\ pass\ benefit\ first\ come\ first\ served|kwela\ pass\ benefits\ first\ come\ first\ served|kwela\ pass\ benefit\ subject\ to\ change|kwela\ pass\ benefits\ subject\ to\ change|kwela\ pass\ benefit\ may\ change|kwela\ pass\ benefits\ may\ change|kwela\ pass\ benefit\ at\ company\ discretion|kwela\ pass\ benefits\ at\ company\ discretion|kwela\ pass\ benefit\ with\ approval|kwela\ pass\ benefits\ with\ approval|a\ kwela\ pass\ benefit\ subject\ to\ approval|the\ kwela\ pass\ benefit\ subject\ to\ approval|kwela\-pass\-benefit\ subject\ to\ approval|kwela\-pass\-benefits\ subject\ to\ approval|kwela\ pass\ benefit\ via\ payroll|kwela\ pass\ benefits\ via\ payroll|kwela\ pass\ benefit\ through\ payroll|kwela\ pass\ benefits\ through\ payroll|kwela\ pass\ benefit\ enrollment|kwela\ pass\ benefits\ enrollment|kwela\ pass\ benefit\ enrolment|kwela\ pass\ benefits\ enrolment|kwela\ pass\ benefit\ for\ households|kwela\ pass\ benefits\ for\ households|kwela\ pass\ benefit\ \(hybrid\)|kwela\ pass\ benefits\ \(hybrid\)|kwela\ pass\ benefits\ \(remote\)|kwela\ pass\ benefit\ \(onsite\)|kwela\ pass\ benefits\ \(onsite\)|kwela\ pass\ benefit\ payroll\ deduction|kwela\ pass\ benefits\ payroll\ deduction|competitive\ kwela\ pass\ benefit|competitive\ kwela\ pass\ benefits|a\ competitive\ kwela\ pass\ benefit|the\ competitive\ kwela\ pass\ benefit|kwela\-pass\-benefit\ via\ payroll|kwela\-pass\-benefits\ via\ payroll|kwela\-pass\-benefit\ enrollment|kwela\-pass\-benefits\ enrollment|competitive\ kwela\-pass\-benefit|competitive\ kwela\-pass\-benefits|kwela\ pass\ benefit\ via\ direct\ deposit|kwela\ pass\ benefits\ via\ direct\ deposit|kwela\ pass\ benefit\ through\ direct\ deposit|kwela\ pass\ benefits\ through\ direct\ deposit|kwela\ pass\ benefit\ upon\ enrollment|kwela\ pass\ benefits\ upon\ enrollment|kwela\ pass\ benefit\ on\ enrollment|kwela\ pass\ benefits\ on\ enrollment|kwela\ pass\ benefit\ \(full\-time\)|kwela\ pass\ benefits\ \(full\-time\)|kwela\ pass\ benefit\ \(part\-time\)|kwela\ pass\ benefits\ \(part\-time\)|an\ excellent\ kwela\ pass\ benefit|the\ excellent\ kwela\ pass\ benefit|kwela\-pass\-benefit\ via\ direct\ deposit|kwela\-pass\-benefits\ via\ direct\ deposit|kwela\-pass\-benefit\ upon\ enrollment|kwela\-pass\-benefits\ upon\ enrollment|kwela\ pass\ benefit\ for\ union\ members|kwela\ pass\ benefits\ for\ union\ members|kwela\ pass\ benefit\ for\ caregivers|kwela\ pass\ benefits\ for\ caregivers|kwela\ pass\ benefit\ for\ owners|kwela\ pass\ benefits\ for\ owners|kwela\ pass\ benefit\ for\ founders|kwela\ pass\ benefits\ for\ founders|kwela\ pass\ benefit\ for\ coordinators|kwela\ pass\ benefits\ for\ coordinators|kwela\ pass\ benefit\ for\ specialists|kwela\ pass\ benefits\ for\ specialists|kwela\ pass\ benefit\ for\ analysts|kwela\ pass\ benefits\ for\ analysts|kwela\ pass\ benefit\ for\ engineers|kwela\ pass\ benefits\ for\ engineers|kwela\ pass\ benefit\ for\ designers|kwela\ pass\ benefits\ for\ designers|kwela\ pass\ benefit\ for\ developers|kwela\ pass\ benefits\ for\ developers|kwela\ pass\ benefit\ for\ operators|kwela\ pass\ benefits\ for\ operators|kwela\ pass\ benefit\ for\ technicians|kwela\ pass\ benefits\ for\ technicians|kwela\ pass\ benefit\ for\ hourly\ workers|kwela\ pass\ benefits\ for\ hourly\ workers|kwela\ pass\ benefit\ for\ onsite\ workers|kwela\ pass\ benefits\ for\ onsite\ workers|kwela\ pass\ benefit\ is\ available|kwela\ pass\ benefit\ is\ offered|kwela\ pass\ benefits\ are\ available|kwela\ pass\ benefits\ are\ offered|comes\ with\ kwela\ pass\ benefit|comes\ with\ kwela\ pass\ benefits|kwela\ pass\ benefit\ 100\ dollars|kwela\ pass\ benefits\ 100\ dollars|kwela\ pass\ benefit\ \+\ more|kwela\ pass\ benefits\ \+\ more|free\ kwela\ pass\ benefit\ included|free\ kwela\ pass\ benefits\ included|free\ kwela\ pass\ benefit\ provided|free\ kwela\ pass\ benefits\ provided|free\ kwela\ pass\ benefit\ offered|free\ kwela\ pass\ benefits\ offered|free\ kwela\ pass\ benefit\ available|free\ kwela\ pass\ benefits\ available|monthly\ kwela\ pass\ benefit\ included|monthly\ kwela\ pass\ benefits\ included|monthly\ kwela\ pass\ benefit\ provided|monthly\ kwela\ pass\ benefits\ provided|monthly\ kwela\ pass\ benefit\ offered|monthly\ kwela\ pass\ benefits\ offered|monthly\ kwela\ pass\ benefit\ available|monthly\ kwela\ pass\ benefits\ available|kwela\ pass\ benefit\ for\ travel|kwela\ pass\ benefits\ for\ travel|kwela\ pass\ benefit\ for\ gym|kwela\ pass\ benefits\ for\ gym|kwela\ pass\ benefit\ for\ transport|kwela\ pass\ benefits\ for\ transport|kwela\ pass\ benefit\ for\ commuting|kwela\ pass\ benefits\ for\ commuting|kwela\ pass\ benefit\ for\ parking|kwela\ pass\ benefits\ for\ parking|kwela\ pass\ benefit\ for\ meals|kwela\ pass\ benefits\ for\ meals|kwela\ pass\ benefit\ for\ food|kwela\ pass\ benefits\ for\ food|kwela\ pass\ benefit\ for\ health|kwela\ pass\ benefits\ for\ health|kwela\ pass\ benefit\ for\ wellness|kwela\ pass\ benefits\ for\ wellness|kwela\ pass\ benefit\ for\ fitness|kwela\ pass\ benefits\ for\ fitness|kwela\ pass\ benefit\ for\ childcare|kwela\ pass\ benefits\ for\ childcare|kwela\ pass\ benefit\ for\ education|kwela\ pass\ benefits\ for\ education|kwela\ pass\ benefit\ offered\ to\ all|kwela\ pass\ benefits\ offered\ to\ all|kwela\ pass\ benefit\ offered\ to\ everyone|kwela\ pass\ benefits\ offered\ to\ everyone|kwela\ pass\ benefit\ offered\ to\ staff|kwela\ pass\ benefits\ offered\ to\ staff|kwela\ pass\ benefit\ offered\ to\ employees|kwela\ pass\ benefits\ offered\ to\ employees|kwela\ pass\ benefit\ offered\ to\ the\ team|kwela\ pass\ benefits\ offered\ to\ the\ team|kwela\ pass\ benefit\ provided\ to\ team|kwela\ pass\ benefits\ provided\ to\ team|kwela\ pass\ benefit\ provided\ to\ the\ team|kwela\ pass\ benefits\ provided\ to\ the\ team|kwela\ pass\ benefit\ provided\ to\ everyone|kwela\ pass\ benefits\ provided\ to\ everyone|kwela\ pass\ benefit\ compensation|kwela\ pass\ benefits\ compensation|kwela\ pass\ benefit\ of\ up\ to\ \$50|kwela\ pass\ benefits\ of\ up\ to\ \$50|kwela\ pass\ benefit\ of\ up\ to\ \$100|kwela\ pass\ benefits\ of\ up\ to\ \$100|kwela\ pass\ benefit\ of\ up\ to\ \$200|kwela\ pass\ benefits\ of\ up\ to\ \$200|kwela\ pass\ benefit\ of\ up\ to\ \$250|kwela\ pass\ benefits\ of\ up\ to\ \$250|kwela\ pass\ benefit\ of\ up\ to\ \$500|kwela\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
