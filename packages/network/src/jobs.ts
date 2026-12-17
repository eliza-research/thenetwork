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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mento\ pass\ benefit|mento\ pass\ benefit\ program|mento\ pass\ provided\ benefit|mento\ pass\ allowance\ benefit|mento\ pass\ stipend\ benefit|mento\ pass\ coverage\ benefit|mento\ pass\ perk\ benefit\ program|mento\ pass\ access\ benefit\ program|mento\ pass\ benefit\ provided|employee\ mento\ pass\ benefit|mento\ pass\ benefit\ program\ provided|mento\ pass\ benefits|mento\ pass\ benefit\ included|mento\ pass\ benefit\ package|includes\ mento\ pass\ benefit|free\ mento\ pass\ benefit|mento\ pass\ benefit\-program|mento\-pass\ benefit\-program|mento\ pass\ benefit\ plan|mento\ pass\ benefit\ offered|mento\ pass\ benefits\ program|mento\ pass\-benefit|mento\-pass\ benefit|mento\-pass\-benefit|mento\ pass\-benefit\ program|mento\ pass\ benefits\ package|employee\ mento\ pass\ benefits|mento\ pass\ benefits\ included|mento\-pass\ benefits|mento\ pass\ benefits\ plan|mento\ pass\ benefits\ offered|includes\ mento\ pass\ benefits|free\ mento\ pass\ benefits|a\ mento\ pass\ benefit|the\ mento\ pass\ benefit|\(mento\ pass\ benefit\)|mento\ pass\ benefit\?|mento\ pass\ benefit:|mento\ pass\ benefits\ program\ provided|mento–pass\ benefit|a\ mento\ pass\ benefits|the\ mento\ pass\ benefits|free\ mento\ pass\ benefits\ program|includes\ mento\ pass\ benefit\ program|free\ mento\ pass\ benefit\ program|mento\ pass\ benefit\ available|mento\ pass\ benefits\ available|employee\ mento\ pass\ benefits\ program|our\ mento\ pass\ benefit|with\ mento\ pass\ benefit|mento\ pass–benefit|mento\ pass\ benefit\ for\ employees|mento\ pass\ benefits\ for\ employees|mento\ pass\ benefit\ for\ all\ employees|mento\ pass\ benefits\ for\ all\ employees|mento\ pass\ benefit\ for\ staff|mento\ pass\ benefits\ for\ staff|mento\ pass\ benefit\ for\ all\ staff|mento\ pass\ benefits\ for\ all\ staff|mento—pass\ benefit|mento\ pass—benefit|mento—pass\ benefits|mento\ pass—benefits|mento–pass\ benefits|mento\ pass–benefits|mento\ pass\-benefits|mento\-pass\-benefits|mento\ pass\-benefits\ program|mento\-pass\ benefits\ program|mento\-pass\ benefit\ program|mento\-pass\ benefit\ plan|mento\-pass\ benefits\ plan|mento\ pass\ benefit\ programs|mento\ pass\ benefits\ programs|mento\ pass\ benefits\-program|mento–pass\ benefit\ program|mento—pass\ benefit\ program|a\ mento\ pass\ benefit\ program|the\ mento\ pass\ benefit\ program|a\ mento\ pass\ benefits\ program|mento–pass–benefit|mento–pass–benefits|mento—pass—benefit|mento\ pass\ benefit\ for\ team|mento\ pass\ benefits\ for\ team|mento\ pass\ benefit\ for\ the\ team|mento\ pass\ benefits\ for\ the\ team|including\ mento\ pass\ benefit|including\ mento\ pass\ benefits|includes\ a\ mento\ pass\ benefit|includes\ the\ mento\ pass\ benefit|including\ a\ mento\ pass\ benefit|including\ the\ mento\ pass\ benefit|your\ mento\ pass\ benefit|mento\ pass\ benefit\ packages|mento\ pass\ benefit\ plans|mento\ pass\ benefits\ packages|mento\ pass\ benefits\ plans|mento\ pass\ benefit\ for\ everyone|mento\ pass\ benefits\ for\ everyone|mento\ pass\ benefit\ for\ members|mento\ pass\ benefit\ for\ workers|mento—pass—benefits|mento\ pass\ benefit\ for\ team\ members|mento\ pass\ benefits\ for\ team\ members|mento\ pass\ benefit\ for\ the\ team\ members|mento\ pass\ benefits\ for\ the\ team\ members|mento\ pass\ benefit\ for\ all\ team\ members|mento\ pass\ benefit\ for\ colleagues|mento\ pass\ benefits\ for\ colleagues|mento\ pass\ benefit\ for\ teammates|mento\ pass\ benefits\ for\ teammates|mento\ pass\ benefits\ for\ workers|mento\ pass\ benefit\ for\ all\ workers|mento\ pass\ benefit\ for\ personnel|mento\ pass\ benefits\ for\ personnel|mento\ pass\ benefits\ for\ all\ workers|mento\ pass\ benefits\ for\ all\ team\ members|mento\ pass\ benefit\ for\ all\ colleagues|mento\ pass\ benefits\ for\ all\ colleagues|mento\ pass\ benefit\ for\ all\ teammates|mento\ pass\ benefits\ for\ all\ teammates|mento\ pass\ benefit\ for\ all\ personnel|mento\ pass\ benefits\ for\ all\ personnel|mento\ pass\ benefits\ for\ all\ members|mento\ pass\ benefit\ for\ all\ members|mento\ pass\ benefit\ program\ for\ employees|mento\ pass\ benefits\ program\ for\ employees|mento\ pass\ benefit\ plan\ for\ staff|mento\ pass\ benefits\ plan\ for\ staff|mento\ pass\ benefit\ program\ for\ staff|mento\ pass\ benefit\ plan\ for\ employees|mento\ pass\ benefits\ program\ for\ staff|mento\ pass\ benefits\ plan\ for\ employees|mento\ pass\ benefit\ for\ our\ staff|mento\ pass\ benefits\ for\ our\ staff|mento\ pass\ benefit\ for\ our\ team|mento\ pass\ benefits\ for\ our\ team|mento\ pass\ benefit\ for\ our\ employees|employee\ mento\ pass\ benefit\ program|employee\ mento\ pass\ benefit\ plan|employees\ mento\ pass\ benefit\ program|staff\ mento\ pass\ benefit\ program|monthly\ mento\ pass\ benefit|monthly\ mento\ pass\ benefits|monthly\ mento\ pass\ benefit\ program|monthly\ mento\ pass\ benefits\ program|monthly\ mento\ pass\ benefit\ plan|monthly\ mento\ pass\ benefits\ plan|free\ mento\ pass\ benefit\ plan|free\ mento\ pass\ benefits\ plan|mento\ pass\ benefit\ plan\ provided|mento\ pass\ benefits\ plan\ provided|mento\ pass\ benefit\ package\ provided|our\ mento\ pass\ benefits|mento\-pass\ benefit\ for\ staff|mento\-pass\ benefits\ for\ staff|mento\-pass\ benefit\ for\ employees|mento\-pass\ benefit\ for\ team|mento\-pass\ benefit\ for\ all\ employees|mento\-pass\ benefit\ for\ all\ staff|mento\ pass\ benefit\ for\ contractors|mento\ pass\ benefits\ for\ contractors|mento\ pass\ benefit\ scheme|mento\ pass\ benefits\ scheme|a\ mento\-pass\-benefit|a\ mento\-pass\ benefit|a\ mento\ pass\-benefit|the\ mento\-pass\-benefit|the\ mento\-pass\ benefits|the\ mento\ pass\-benefits|the\ mento\-pass\-benefits|mento\-pass\ benefits\ programs|mento\-pass\-benefits\ programs|mento\ pass\-benefits\ programs|annual\ mento\ pass\ benefit|annual\ mento\ pass\ benefits|annual\ mento\ pass\ benefit\ program|annual\ mento\ pass\ benefit\ plan|mento\ pass\ benefit\ for\ interns|mento\ pass\ benefits\ for\ interns|mento\ pass\ benefit\ program\ for\ interns|generous\ mento\ pass\ benefit|generous\ mento\ pass\ benefits|mento\ pass\ benefit\ for\ you|mento\ pass\ benefits\ for\ you|with\ a\ mento\ pass\ benefit|with\ a\ mento\ pass\ benefits|mento\ pass\ benefit\ program\ for\ team|mento\ pass\ benefits\ program\ for\ team|mento\ pass\ benefit\ plan\ for\ team|mento\ pass\ benefits\ plan\ for\ team|mento\ pass\ benefit\ program\ for\ the\ team|mento\ pass\ benefit\ plan\ for\ the\ team|mento\ pass\ benefit\ program\ for\ our\ team|mento\ pass\ benefit\ plan\ for\ our\ team|mento\ pass\ benefit\ package\ for\ team|mento\ pass\ benefits\ package\ for\ team|mento\ pass\ benefit\ programs\ for\ team|mento\ pass\ benefit\ plans\ for\ team|mento\ pass\ benefit\ for\ new\ hires|mento\ pass\ benefits\ for\ new\ hires|mento\ pass\ benefit\ program\ for\ new\ hires|quarterly\ mento\ pass\ benefit|quarterly\ mento\ pass\ benefits|quarterly\ mento\ pass\ benefit\ program|quarterly\ mento\ pass\ benefit\ plan|mento\ passs\ benefit|mento\ passs\ benefits|mento\ pass\ benefit\ monthly|mento\ pass\ benefits\ monthly|wellness\ mento\ pass\ benefit|mento\ pass\ benefit\.\.\.|mento\ pass\ benefit\ program\ for\ all\ employees|mento\ pass\ benefit\ plan\ for\ all\ staff|mento\ pass\ benefit\ package\ for\ employees|mento\ pass\ benefit\ program\ for\ contractors|mento\ pass\ benefit\ scheme\ for\ employees|mento\ pass\ benefit\ available\ for\ employees|mento\ pass\ benefit\ included\ for\ staff|mento\ pass\ benefit\ stipend|mento\ pass\ benefit\ of\ \$100|mento\ pass\ benefits\ program\ for\ all\ employees|mento\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ mento\ pass\ benefit|free\ monthly\ mento\ pass\ benefits|monthly\ free\ mento\ pass\ benefit|free\ weekly\ mento\ pass\ benefit|free\ annual\ mento\ pass\ benefit|free\ quarterly\ mento\ pass\ benefit|weekly\ mento\ pass\ benefit|weekly\ mento\ pass\ benefits|daily\ mento\ pass\ benefit|daily\ mento\ pass\ benefits|generous\ mento\ pass\ benefit\ program|generous\ mento\ pass\ benefits\ program|generous\ mento\ pass\ benefit\ plan|generous\ mento\ pass\ benefit\ package|monthly\ mento\ pass\ benefit\ package|monthly\ mento\ pass\ benefits\ package|annual\ mento\ pass\ benefit\ package|quarterly\ mento\ pass\ benefit\ package|weekly\ mento\ pass\ benefit\ package|monthly\ mento\ pass\ stipend\ benefit|mento\ pass\ benefit\ entitlement|mento\ pass\ benefits\ entitlement|mento\ pass\ benefit\ offer|mento\ pass\ benefits\ offer|mento\ pass\ benefit\ perk|mento\ pass\ benefits\ perk|mento\ pass\ benefit\ available\ for\ staff|mento\ pass\ benefit\ \(included\)|mento\ pass\ benefits\ \(included\)|free\ mento\ pass\ benefit\ for\ staff|free\ mento\ pass\ benefits\ for\ staff|free\ mento\ pass\ benefit\ for\ employees|free\ mento\ pass\ benefits\ for\ employees|free\ mento\ pass\ benefit\ for\ team|free\ mento\ pass\ benefit\ for\ all\ staff|free\ mento\ pass\ benefit\ for\ our\ staff|free\ mento\ pass\ benefit\ for\ our\ team|our\ mento\ pass\ benefit\ program|our\ mento\ pass\ benefits\ program|our\ mento\ pass\ benefit\ plan|our\ mento\ pass\ benefits\ plan|our\ mento\ pass\ benefit\ package|our\ mento\ pass\ benefits\ package|your\ mento\ pass\ benefit\ program|your\ mento\ pass\ benefit\ plan|mento\ pass\ benefit\ for\ remote\ staff|mento\ pass\ benefits\ for\ remote\ staff|mento\ pass\ benefit\ for\ remote\ employees|mento\ pass\ benefits\ for\ remote\ employees|mento\ pass\ benefit\ for\ remote\ team|mento\ pass\ benefit\ for\ remote\ workers|mento\ pass\ benefit\ for\ remote\ team\ members|remote\ mento\ pass\ benefit|remote\ mento\ pass\ benefits|remote\ mento\ pass\ benefit\ program|mento\ pass\ benefit\ for\ hybrid\ staff|mento\ pass\ benefit\ for\ hybrid\ employees|hybrid\ mento\ pass\ benefit|mento\ pass\ benefit\ for\ on\-site\ staff|staff\ mento\ pass\ benefit|staff\ mento\ pass\ benefits|mento\ pass\ benefit\ schemes|mento\ pass\ benefits\ schemes|mento\ pass\ benefit\ of\ \$50|mento\ pass\ benefits\ of\ \$50|mento\ pass\ benefit\ of\ \$25|mento\ pass\ benefit\ of\ \$200|monthly\ free\ mento\ pass\ benefits|free\ monthly\ mento\ pass\ benefit\ program|with\ mento\ pass\ benefits|with\ the\ mento\ pass\ benefit|with\ the\ mento\ pass\ benefits|our\ mento\ pass\ benefit\ for\ staff|our\ mento\ pass\ benefits\ for\ staff|our\ mento\ pass\ benefit\ for\ employees|our\ mento\ pass\ benefit\ for\ team|your\ mento\ pass\ benefit\ for\ staff|mento\ pass\ benefits\ provided|mento\ pass\ benefit\ provided\ for\ staff|weekly\ mento\ pass\ benefit\ program|weekly\ mento\ pass\ benefits\ program|weekly\ mento\ pass\ benefit\ plan|daily\ mento\ pass\ benefit\ program|mento\ pass\ benefit\ for\ part\-timers|mento\ pass\ benefits\ for\ part\-timers|mento\ pass\ benefit\ for\ part\-time\ staff|mento\ pass\ benefit\ for\ full\-time\ staff|complimentary\ mento\ pass\ benefit|complimentary\ mento\ pass\ benefits|mento\ pass\ benefit\ for\ vendors|mento\ pass\ benefits\ for\ vendors|mento\ pass\ benefit\ onsite|mento\ pass\ benefits\ onsite|mento\ pass\ benefit\ on\-site|mento\ pass\ benefit\ for\ seasonal\ staff|mento\ pass\ benefits\ for\ seasonal\ staff|mento\ pass\ benefit\ for\ temporary\ staff|mento\ pass\ benefits\ for\ temporary\ staff|mento\ pass\ benefit\ for\ contract\ staff|mento\ pass\ benefits\ for\ contract\ staff|mento\ pass\ benefits\ for\ on\-site\ staff|mento\ pass\ benefits\ for\ on\-site\ employees|mento\ pass\ benefits\ for\ hybrid\ staff|mento\ pass\ benefits\ for\ hybrid\ employees|mento\ pass\ benefit\ for\ hybrid\ team|mento\ pass\ benefits\ for\ hybrid\ team|mento\ pass\ benefits\ for\ remote\ workers|mento\ pass\ benefit\ for\ on\-site\ team|mento\ pass\ benefits\ for\ on\-site\ team|mento\ pass\ benefit\ for\ on\-site\ workers|mento\ pass\ benefits\ for\ on\-site\ workers|mento\ pass\ benefit\ included\ for\ everyone|mento\ pass\ benefits\ included\ for\ everyone|mento\ pass\ benefit\ \(free\)|mento\ pass\ benefits\ \(free\)|mento\ pass\ benefit\ for\ seasonal\ employees|mento\ pass\ benefit\ for\ temporary\ employees|seasonal\ mento\ pass\ benefit|temporary\ mento\ pass\ benefit|mento\ pass\ benefit\ for\ seasonal\ workers|mento\ pass\ benefits\ for\ seasonal\ workers|mento\ pass\ benefit\ for\ contract\ workers|mento\ pass\ benefits\ for\ contract\ workers|mento\ pass\ benefit\ for\ hybrid\ workers|mento\ pass\ benefits\ for\ hybrid\ workers|mento\ pass\ benefit\ options|mento\ pass\ benefits\ options|mento\ pass\ benefit\ option|mento\ pass\ benefit\ for\ volunteers|mento\ pass\ benefits\ for\ volunteers|mento\ pass\ benefits\?|mento\ pass\ benefits:|mento\ pass\ benefits\.|mento\ pass\ benefits!|mento\ pass\ benefits\)|mento\ pass\ benefit\ included\ for\ all|employees\ mento\ pass\ benefit|employees\ mento\ pass\ benefits|a\ mento\ pass\ benefit\ for\ employees|a\ mento\ pass\ benefit\ for\ staff|the\ mento\ pass\ benefit\ for\ employees|the\ mento\ pass\ benefit\ for\ staff|mento\ pass\ benefit\ for\ the\ whole\ team|mento\ pass\ benefits\ for\ the\ whole\ team|mento\ pass\ benefit\ for\ everybody|mento\ pass\ benefits\ for\ everybody|paid\ mento\ pass\ benefit|paid\ mento\ pass\ benefits|mento\ pass\ benefit\ reimbursement|mento\ pass\ benefits\ reimbursement|mento\ pass\ benefit\ for\ new\ staff|mento\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ mento\ pass\ benefit|includes\ generous\ mento\ pass\ benefit|mento\ pass\ benefit\ for\ new\ employees|mento\ pass\ benefits\ for\ new\ employees|mento\ pass\ benefit\ for\ all|mento\ pass\ benefits\ for\ all|mento\ pass\ benefit\ for\ the\ staff|mento\ pass\ benefits\ for\ the\ staff|mento\ pass\ benefit\ for\ the\ employees|mento\ pass\ benefits\ for\ the\ employees|mento\ pass\ benefit\ for\ people|mento\ pass\ benefits\ for\ people|mento\ pass\ benefit\ for\ the\ office|mento\ pass\ benefits\ for\ the\ office|offers\ mento\ pass\ benefit|offers\ mento\ pass\ benefits|mento\ pass\ benefit\ at\ no\ cost|mento\ pass\ benefits\ at\ no\ cost|mento\ pass\ benefit\ annually|mento\ pass\ benefits\ annually|mento\ pass\ benefit\ yearly|mento\ pass\ benefits\ yearly|mento\ pass\ benefit\ for\ staff\ members|mento\ pass\ benefits\ for\ staff\ members|mento\ pass\ benefit\ of\ \$75|mento\ pass\ benefit\ of\ \$150|mento\ pass\ benefit\ of\ \$1000|yearly\ mento\ pass\ benefit|yearly\ mento\ pass\ benefits|we\ offer\ a\ mento\ pass\ benefit|we\ offer\ mento\ pass\ benefit|mento\ pass\ benefit\ applies|mento\ pass\ benefits\ apply|mento\ pass\ benefit\ eligibility|mento\ pass\ benefits\ eligibility|mento\ pass\ benefit\ for\ freelancers|mento\ pass\ benefits\ for\ freelancers|mento\ pass\ benefit\ for\ gig\ workers|mento\ pass\ benefit\ for\ shift\ workers|mento\ pass\ benefit\ for\ night\ staff|mento\ pass\ benefit\ for\ weekend\ staff|mento\ pass\ benefit\ for\ hourly\ staff|mento\ pass\ benefit\ for\ managers|mento\ pass\ benefit\ for\ directors|mento\ pass\ benefit\ for\ drivers|mento\ pass\ benefit\ for\ nurses|mento\ pass\ benefit\ for\ trainees|mento\ pass\ benefit\ for\ part\-time\ workers|mento\ pass\ benefits\ for\ part\-time\ workers|mento\ pass\ benefit\ for\ full\-time\ workers|mento\ pass\ benefits\ for\ full\-time\ workers|mento\ pass\ benefit\ for\ our\ contractors|mento\ pass\ benefits\ for\ our\ contractors|mento\ pass\ benefit\ of\ \$250|mento\ pass\ benefit\ of\ \$300|mento\ pass\ benefit\ worth\ \$100|mento\ pass\ benefit\ worth\ \$500|mento\ pass\ benefit\ up\ to\ \$100|mento\ pass\ benefits\ up\ to\ \$100|mento\ pass\ benefit\ \(monthly\)|mento\ pass\ benefits\ \(monthly\)|mento\ pass\ benefit\ \(remote\)|mento\ pass\ benefit\ \(for\ employees\)|mento\ pass\ benefit\ subsidy|mento\ pass\ benefit\ discount|mento\ pass\ benefit\ voucher|subsidized\ mento\ pass\ benefit|subsidized\ mento\ pass\ benefits|company\ mento\ pass\ benefit|company\ mento\ pass\ benefits|mento\ pass\ benefit\ –\ program|mento\ pass\ benefit\ –\ included|mento\ pass\ benefit!!|mento\ pass\ benefits!!|mento\ pass\ benefit!\?|mento\ pass\ benefit\ for\ students|mento\ pass\ benefits\ for\ students|mento\ pass\ benefit\ for\ learners|mento\ pass\ benefits\ for\ learners|mento\ pass\ benefit\ for\ pupils|mento\ pass\ benefit\ for\ teachers|mento\ pass\ benefit\ for\ parents|mento\ pass\ benefit\ for\ graduates|mento\ pass\ benefit\ for\ alumni|mento\ pass\ benefit\ for\ a\ student|student\ mento\ pass\ benefit|student\ mento\ pass\ benefits|mento\ pass\ benefit\ credit|mento\ pass\ benefits\ credit|mento\ pass\ benefit\ credits|mento\ pass\ benefit\ worth\ \$250|mento\ pass\ benefits\ worth\ \$250|mento\ pass\ benefit\ worth\ \$50|mento\ pass\ benefit\ worth\ \$200|mento\ pass\ benefit\ worth\ \$75|mento\ pass\ benefit\ worth\ \$150|mento\ pass\ benefit\ of\ \$500|mento\ pass\ benefits\ of\ \$500|mento\ pass\ benefit\ up\ to\ \$250|mento\ pass\ benefits\ up\ to\ \$250|mento\ pass\ benefit\ allowance|mento\ pass\ benefits\ allowance|mento\ pass\ benefit\ cashback|mento\ pass\ benefit\ rebate|mento\ pass\ benefit\ refund|mento\ pass\ benefit\-programs|mento\ pass\ benefits\-programs|mento\ pass\ benefit\-plans|mento\ pass\ benefit\-packages|mento\ pass\ benefit–program|mento\ pass\ benefit–programs|mento\ pass\ benefit–plan|mento\ pass\ benefit–plans|mento\ pass\ benefit–package|mento\ pass\ benefit–packages|mento\ pass\ benefits–program|mento\ pass\ benefits–programs|mento\ pass\ benefit—program|mento\ pass\ benefit—programs|mento\ pass\ benefit—plan|mento\ pass\ benefit—package|mento\ pass\ benefit\ \(staff\)|mento\ pass\ benefits\ \(staff\)|mento\ pass\ benefit\ \(employees\)|mento\ pass\ benefit\ \(team\)|mento\ pass\ benefit\ \(all\ staff\)|mento\ pass\ benefit\ \(everyone\)|mento\ pass\ benefit\ \(for\ staff\)|no\ mento\ pass\ benefit|no\ mento\ pass\ benefits|mento\ pass\ benefit\ policy|mento\ pass\ benefits\ policy|mento\ pass\ benefit\ policies|mento\ pass\ benefits–plan|mento\ pass\ benefits–plans|mento\ pass\ benefits–package|mento\ pass\ benefits–packages|mento\ pass\ benefits—program|mento\ pass\ benefits—programs|mento\ pass\ benefits—plan|mento\ pass\ benefits—plans|mento\ pass\ benefits—package|mento\ pass\ benefits—packages|mento\ pass\ benefit—plans|mento\ pass\ benefit—packages|mento\ pass\ benefit\-perk|mento\ pass\ benefit\-perks|mento\ pass\ benefits\-perk|mento\ pass\ benefit\-scheme|mento\ pass\ benefit\-schemes|mento\ pass\ benefit\-option|mento\ pass\ benefit\-options|mento\ pass\ benefit\-policy|mento\ pass\ benefit\-policies|mento\ pass\ benefit\-entitlement|mento\ pass\ benefit\-reimbursement|mento\ pass\ benefit\-stipend|mento\ pass\ benefit\-allowance|a\ mento\ pass\ benefit\ plan|a\ mento\ pass\ benefit\ plans|a\ mento\ pass\ benefit\ package|a\ mento\ pass\ benefit\ packages|a\ mento\ pass\ benefits\ plan|a\ mento\ pass\ benefits\ package|a\ mento\ pass\ benefit\ perk|a\ mento\ pass\ benefit\ scheme|a\ mento\ pass\ benefit\ policy|the\ mento\ pass\ benefit\ plan|the\ mento\ pass\ benefit\ package|the\ mento\ pass\ benefits\ plan|the\ mento\ pass\ benefits\ package|the\ mento\ pass\ benefit\ perk|the\ mento\ pass\ benefit\ scheme|mento\ pass\ benefit\ today|mento\ pass\ benefits\ today|mento\ pass\ benefit\ now|mento\ pass\ benefits\ now|mento\ pass\ benefit\ plan\ today|mento\ pass\ benefit\ program\ today|mento\ pass\ benefit\ of\ \$400|mento\ pass\ benefits\ of\ \$400|mento\ pass\ benefit\ worth\ \$400|mento\ pass\ benefits\ worth\ \$400|mento\ pass\ benefit\ up\ to\ \$400|mento\ pass\ benefits\ up\ to\ \$400|mento\ pass\ benefit\ of\ \$600|mento\ pass\ benefits\ of\ \$600|mento\ pass\ benefit\ worth\ \$600|mento\ pass\ benefits\ worth\ \$600|mento\ pass\ benefit\ up\ to\ \$600|mento\ pass\ benefits\ up\ to\ \$600|mento\ pass\ benefit\ of\ \$800|mento\ pass\ benefits\ of\ \$800|mento\ pass\ benefit\ worth\ \$800|mento\ pass\ benefits\ worth\ \$800|mento\ pass\ benefit\ up\ to\ \$800|mento\ pass\ benefits\ up\ to\ \$800|mento\ pass\ benefit\ for\ dads|mento\ pass\ benefits\ for\ dads|mento\ pass\ benefit\ for\ fathers|mento\ pass\ benefits\ for\ fathers|mento\ pass\ benefits\ for\ parents|mento\ pass\ benefit\ for\ crew|mento\ pass\ benefits\ for\ crew|mento\ pass\ benefit\ for\ aides|mento\ pass\ benefits\ for\ aides|mento\ pass\ benefit\ for\ temps|mento\ pass\ benefits\ for\ temps|mento\ pass\ benefit\ for\ helpers|mento\ pass\ benefits\ for\ helpers|mento\ pass\ benefit\ for\ apprentices|mento\ pass\ benefits\ for\ apprentices|mento\ pass\ benefit\ for\ applicants|mento\ pass\ benefits\ for\ applicants|mento\ pass\ benefit\ for\ candidates|mento\ pass\ benefits\ for\ candidates|mento\ pass\ benefit\ for\ executives|mento\ pass\ benefits\ for\ executives|mento\ pass\ benefit\ bonus|mento\ pass\ benefits\ bonus|mento\ pass\ benefit\ grant|mento\ pass\ benefits\ grant|mento\ pass\ benefit\ points|mento\ pass\ benefits\ points|mento\ pass\ benefit\ reward|mento\ pass\ benefits\ reward|mento\ pass\ benefit\ coverage|mento\ pass\ benefits\ coverage|mento\ pass\ benefit\ fund|mento\ pass\ benefits\ fund|mento\ pass\ benefit\ support|mento\ pass\ benefits\ support|additional\ mento\ pass\ benefit|additional\ mento\ pass\ benefits|extra\ mento\ pass\ benefit|extra\ mento\ pass\ benefits|mento\ pass\ benefit\ \$400|mento\ pass\ benefits\ \$400|mento\ pass\ benefit\ \$600|mento\ pass\ benefits\ \$600|mento\ pass\ benefit\ \$800|mento\ pass\ benefits\ \$800|mento\ pass\ benefit\ \$900|mento\ pass\ benefits\ \$900|mento\ pass\ benefit\ of\ \$900|mento\ pass\ benefits\ of\ \$900|mento\ pass\ benefit\ worth\ \$900|mento\ pass\ benefits\ worth\ \$900|mento\ pass\ benefit\ up\ to\ \$900|mento\ pass\ benefits\ up\ to\ \$900|mento\ pass\ benefit\ for\ moms|mento\ pass\ benefits\ for\ moms|mento\ pass\ benefit\ for\ mothers|mento\ pass\ benefits\ for\ mothers|mento\ pass\ benefit\ for\ kids|mento\ pass\ benefits\ for\ kids|mento\ pass\ benefit\ for\ children|mento\ pass\ benefits\ for\ children|mento\ pass\ benefit\ for\ seniors|mento\ pass\ benefits\ for\ seniors|mento\ pass\ benefit\ for\ retirees|mento\ pass\ benefits\ for\ retirees|mento\ pass\ benefit\ for\ veterans|mento\ pass\ benefits\ for\ veterans|mento\ pass\ benefit\ for\ spouses|mento\ pass\ benefits\ for\ spouses|mento\ pass\ benefit\ for\ partners|mento\ pass\ benefits\ for\ partners|mento\ pass\ benefit\ for\ families|mento\ pass\ benefits\ for\ families|mento\ pass\ benefit\ for\ dependents|mento\ pass\ benefits\ for\ dependents|mento\ pass\ benefit\ card|mento\ pass\ benefits\ card|mento\ pass\ benefit\ pass|mento\ pass\ benefits\ pass|mento\ pass\ benefit\ access|mento\ pass\ benefits\ access|mento\ pass\ benefit\ entry|mento\ pass\ benefits\ entry|mento\ pass\ benefit\ \$1000|mento\ pass\ benefits\ \$1000|mento\ pass\ benefit\ worth\ \$1000|mento\ pass\ benefits\ worth\ \$1000|mento\ pass\ benefit\ up\ to\ \$1000|mento\ pass\ benefits\ up\ to\ \$1000|mento\ pass\ benefit\ \$125|mento\ pass\ benefits\ \$125|mento\ pass\ benefit\ \$175|mento\ pass\ benefits\ \$175|mento\ pass\ benefit\ for\ grandparents|mento\ pass\ benefits\ for\ grandparents|mento\ pass\ benefit\ for\ toddlers|mento\ pass\ benefits\ for\ toddlers|mento\ pass\ benefit\ for\ infants|mento\ pass\ benefits\ for\ infants|mento\ pass\ benefit\ for\ babies|mento\ pass\ benefits\ for\ babies|mento\ pass\ benefit\ for\ teens|mento\ pass\ benefits\ for\ teens|mento\ pass\ benefit\ for\ teenagers|mento\ pass\ benefits\ for\ teenagers|mento\ pass\ benefit\ for\ adults|mento\ pass\ benefits\ for\ adults|mento\ pass\ benefit\ for\ women|mento\ pass\ benefits\ for\ women|mento\ pass\ benefit\ for\ men|mento\ pass\ benefits\ for\ men|mento\ pass\ benefit\ for\ girls|mento\ pass\ benefits\ for\ girls|mento\ pass\ benefit\ for\ boys|mento\ pass\ benefits\ for\ boys|mento\ pass\ benefit\ ticket|mento\ pass\ benefits\ ticket|mento\ pass\ benefits\ voucher|mento\ pass\ benefit\ membership|mento\ pass\ benefits\ membership|mento\ pass\ benefit\ subscription|mento\ pass\ benefits\ subscription|mento\ pass\ benefit\ \$1500|mento\ pass\ benefits\ \$1500|mento\ pass\ benefit\ worth\ \$1500|mento\ pass\ benefits\ worth\ \$1500|mento\ pass\ benefit\ up\ to\ \$1500|mento\ pass\ benefits\ up\ to\ \$1500|mento\ pass\ benefit\ \$225|mento\ pass\ benefits\ \$225|mento\ pass\ benefit\ \$275|mento\ pass\ benefits\ \$275|mento\ pass\ benefit\ is\ included|mento\ pass\ benefits\ are\ included|mento\ pass\ benefit\ is\ provided|mento\ pass\ benefits\ are\ provided|mento\ pass\ benefit\ \-\ included|mento\ pass\ benefits\ \-\ included|mento\ pass\ benefit\ \-\ provided|mento\ pass\ benefits\ \-\ provided|a\ monthly\ mento\ pass\ benefit|a\ monthly\ mento\ pass\ benefits|the\ monthly\ mento\ pass\ benefit|mento\ pass\ benefit\ per\ month|mento\ pass\ benefits\ per\ month|mento\ pass\ benefit\ per\ year|mento\ pass\ benefits\ per\ year|mento\ pass\ benefit\ \(worth\ \$100\)|mento\ pass\ benefits\ \(worth\ \$100\)|mento\ pass\ benefit\ \&\ more|mento\ pass\ benefits\ \&\ more|mento\ pass\ benefit\ from\ day\ one|mento\ pass\ benefits\ from\ day\ one|mento\ pass\ benefit\ for\ every\ employee|mento\ pass\ benefits\ for\ every\ employee|mento\ pass\ benefit\ for\ each\ employee|mento\ pass\ benefits\ for\ each\ employee|mento\ pass\ benefit\ for\ every\ worker|mento\ pass\ benefits\ for\ every\ worker|mento\ pass\ benefit\ for\ each\ worker|mento\ pass\ benefits\ for\ each\ worker|mento\ pass\ benefit\ for\ employee|mento\ pass\ benefits\ for\ employee|mento\ pass\ benefit\ for\ worker|mento\ pass\ benefits\ for\ worker|mento\ pass\ benefit\ for\ all\ the\ staff|mento\ pass\ benefits\ for\ all\ the\ staff|mento\ pass\ benefit\ for\ all\ the\ employees|mento\ pass\ benefits\ for\ all\ the\ employees|mento\ pass\ benefit\ perks|mento\ pass\ benefits\ perks|mento\ pass\ benefit\ weekly|mento\ pass\ benefits\ weekly|mento\ pass\ benefit\ \$700|mento\ pass\ benefits\ \$700|mento\ pass\ benefit\ \$500|mento\ pass\ benefits\ \$500|mento\ pass\ benefit\ worth\ \$950|mento\ pass\ benefits\ worth\ \$950|mento\ pass\ benefit\ worth\ \$700|mento\ pass\ benefits\ worth\ \$700|mento\ pass\ benefit\ up\ to\ \$700|mento\ pass\ benefits\ up\ to\ \$700|mento\ pass\ benefit\ for\ sons|mento\ pass\ benefits\ for\ sons|mento\ pass\ benefit\ for\ daughters|mento\ pass\ benefits\ for\ daughters|mento\ pass\ benefit\ for\ siblings|mento\ pass\ benefits\ for\ siblings|mento\ pass\ benefit\ for\ brothers|mento\ pass\ benefits\ for\ brothers|mento\ pass\ benefit\ for\ sisters|mento\ pass\ benefits\ for\ sisters|mento\ pass\ benefit\ for\ husbands|mento\ pass\ benefits\ for\ husbands|mento\ pass\ benefit\ for\ wives|mento\ pass\ benefits\ for\ wives|mento\ pass\ benefit\ for\ grandchildren|mento\ pass\ benefits\ for\ grandchildren|mento\ pass\ benefit\ for\ nieces|mento\ pass\ benefits\ for\ nieces|mento\ pass\ benefit\ for\ nephews|mento\ pass\ benefits\ for\ nephews|mento\ pass\ benefit\ for\ uncles|mento\ pass\ benefits\ for\ uncles|mento\ pass\ benefit\ for\ aunts|mento\ pass\ benefits\ for\ aunts|mento\ pass\ benefit\ for\ cousins|mento\ pass\ benefits\ for\ cousins|mento\ pass\ benefit\ wallet|mento\ pass\ benefits\ wallet|mento\ pass\ benefit\ gift|mento\ pass\ benefits\ gift|mento\ pass\ benefit\ coupon|mento\ pass\ benefits\ coupon|mento\ pass\ benefit\ deal|mento\ pass\ benefits\ deal|mento\ pass\ benefit\ credit\ card|mento\ pass\ benefits\ credit\ card|mento\ pass\ benefit\ gift\ card|mento\ pass\ benefits\ gift\ card|mento\ pass\ benefit\ \$2000|mento\ pass\ benefits\ \$2000|mento\ pass\ benefit\ worth\ \$2000|mento\ pass\ benefits\ worth\ \$2000|mento\ pass\ benefit\ up\ to\ \$2000|mento\ pass\ benefits\ up\ to\ \$2000|mento\ pass\ benefit\ \$325|mento\ pass\ benefits\ \$325|mento\ pass\ benefit\ \$375|mento\ pass\ benefits\ \$375|mento\ pass\ benefit…|mento\ pass\ benefits…|mento\ pass\ benefit\ …|mento\ pass\ benefits\ …|mento\ pass\ benefit\-|mento\ pass\ benefits\-|mento\ pass\ benefit\ \-|mento\ pass\ benefits\ \-|mento\ pass\ benefit–|mento\ pass\ benefits–|mento\ pass\ benefit—|mento\ pass\ benefits—|mento\ pass\ benefit\ wallet\ for\ employees|mento\ pass\ benefits\ wallet\ for\ employees|mento\ pass\ benefit\ wallet\ for\ staff|mento\ pass\ benefits\ wallet\ for\ staff|mento\ pass\ benefit\ for\ in\-laws|mento\ pass\ benefits\ for\ in\-laws|mento\ pass\ benefit\ for\ stepchildren|mento\ pass\ benefits\ for\ stepchildren|mento\ pass\ benefit\ for\ stepkids|mento\ pass\ benefits\ for\ stepkids|mento\ pass\ benefit\ for\ foster\ children|mento\ pass\ benefits\ for\ foster\ children|mento\ pass\ benefit\ for\ adopted\ children|mento\ pass\ benefits\ for\ adopted\ children|mento\ pass\ benefit\ for\ godchildren|mento\ pass\ benefits\ for\ godchildren|mento\ pass\ benefit\ for\ grandsons|mento\ pass\ benefits\ for\ grandsons|mento\ pass\ benefit\ for\ granddaughters|mento\ pass\ benefits\ for\ granddaughters|mento\ pass\ benefit\ for\ great\-grandchildren|mento\ pass\ benefits\ for\ great\-grandchildren|mento\ pass\ benefit\ for\ parents\-in\-law|mento\ pass\ benefits\ for\ parents\-in\-law|mento\ pass\ benefit\ for\ mothers\-in\-law|mento\ pass\ benefits\ for\ mothers\-in\-law|mento\ pass\ benefit\ for\ fathers\-in\-law|mento\ pass\ benefits\ for\ fathers\-in\-law|mento\ pass\ benefit\ for\ sisters\-in\-law|mento\ pass\ benefits\ for\ sisters\-in\-law|mento\ pass\ benefit\ for\ brothers\-in\-law|mento\ pass\ benefits\ for\ brothers\-in\-law|mento\ pass\ benefit\ check|mento\ pass\ benefits\ check|mento\ pass\ benefit\ payout|mento\ pass\ benefits\ payout|mento\ pass\ benefit\ app|mento\ pass\ benefits\ app|mento\ pass\ benefit\ portal|mento\ pass\ benefits\ portal|mento\ pass\ benefit\ account|mento\ pass\ benefits\ account|mento\ pass\ benefit\ balance|mento\ pass\ benefits\ balance|mento\ pass\ benefit\ \$2500|mento\ pass\ benefits\ \$2500|mento\ pass\ benefit\ worth\ \$2500|mento\ pass\ benefits\ worth\ \$2500|mento\ pass\ benefit\ up\ to\ \$2500|mento\ pass\ benefits\ up\ to\ \$2500|mento\ pass\ benefit\ \$100|mento\ pass\ benefits\ \$100|mento\ pass\ benefit\ \$425|mento\ pass\ benefits\ \$425|mento\ pass\ benefit\ \$475|mento\ pass\ benefits\ \$475|mento\ pass\ benefit\ each\ month|mento\ pass\ benefits\ each\ month|mento\ pass\ benefit\ every\ month|mento\ pass\ benefits\ every\ month|mento\ pass\ benefit\ each\ year|mento\ pass\ benefits\ each\ year|mento\ pass\ benefit\ every\ year|mento\ pass\ benefits\ every\ year|mento\ pass\ benefit\ each\ week|mento\ pass\ benefits\ each\ week|mento\ pass\ benefit\ every\ week|mento\ pass\ benefits\ every\ week|mento\ pass\ benefit\ each\ day|mento\ pass\ benefits\ each\ day|mento\ pass\ benefit\ every\ day|mento\ pass\ benefits\ every\ day|mento\ pass\ benefit\ per\ week|mento\ pass\ benefits\ per\ week|mento\ pass\ benefit\ per\ day|mento\ pass\ benefits\ per\ day|mento\ pass\ benefit;|mento\ pass\ benefits;|mento\ pass\ benefit,|mento\ pass\ benefits,|mento\ pass\ benefit\ check\ for\ employees|mento\ pass\ benefits\ check\ for\ employees|mento\ pass\ benefit\ account\ for\ staff|mento\ pass\ benefits\ account\ for\ staff|free\ mento\ pass\ benefits\ for\ all\ staff|free\ mento\ pass\ benefit\ for\ all\ employees|free\ mento\ pass\ benefits\ for\ all\ employees|free\ mento\ pass\ benefits\ for\ team|free\ mento\ pass\ benefit\ for\ volunteers|free\ mento\ pass\ benefits\ for\ volunteers|free\ mento\ pass\ benefit\ for\ workers|free\ mento\ pass\ benefits\ for\ workers|free\ mento\ pass\ benefit\ for\ everyone|free\ mento\ pass\ benefits\ for\ everyone|free\ mento\ pass\ benefit\ for\ team\ members|free\ mento\ pass\ benefits\ for\ team\ members|free\ mento\ pass\ benefit\ for\ colleagues|free\ mento\ pass\ benefits\ for\ colleagues|includes\ mento\ pass\ benefit\ for\ staff|includes\ mento\ pass\ benefits\ for\ staff|includes\ mento\ pass\ benefit\ for\ employees|includes\ mento\ pass\ benefits\ for\ employees|includes\ mento\ pass\ benefit\ for\ all\ staff|includes\ mento\ pass\ benefits\ for\ all\ staff|includes\ mento\ pass\ benefit\ for\ all\ employees|includes\ mento\ pass\ benefits\ for\ all\ employees|includes\ mento\ pass\ benefit\ for\ team|includes\ mento\ pass\ benefits\ for\ team|includes\ mento\ pass\ benefit\ for\ volunteers|includes\ mento\ pass\ benefits\ for\ volunteers|includes\ mento\ pass\ benefit\ for\ workers|includes\ mento\ pass\ benefits\ for\ workers|includes\ mento\ pass\ benefit\ for\ everyone|includes\ mento\ pass\ benefits\ for\ everyone|includes\ mento\ pass\ benefit\ for\ team\ members|includes\ mento\ pass\ benefits\ for\ team\ members|includes\ mento\ pass\ benefit\ for\ colleagues|includes\ mento\ pass\ benefits\ for\ colleagues|with\ mento\ pass\ benefit\ for\ staff|with\ mento\ pass\ benefits\ for\ staff|with\ mento\ pass\ benefit\ for\ employees|with\ mento\ pass\ benefits\ for\ employees|with\ mento\ pass\ benefit\ for\ all\ staff|with\ mento\ pass\ benefits\ for\ all\ staff|with\ mento\ pass\ benefit\ for\ all\ employees|with\ mento\ pass\ benefits\ for\ all\ employees|with\ mento\ pass\ benefit\ for\ team|with\ mento\ pass\ benefits\ for\ team|with\ mento\ pass\ benefit\ for\ volunteers|with\ mento\ pass\ benefits\ for\ volunteers|with\ mento\ pass\ benefit\ for\ workers|with\ mento\ pass\ benefits\ for\ workers|with\ mento\ pass\ benefit\ for\ everyone|with\ mento\ pass\ benefits\ for\ everyone|with\ mento\ pass\ benefit\ for\ team\ members|with\ mento\ pass\ benefits\ for\ team\ members|with\ mento\ pass\ benefit\ for\ colleagues|with\ mento\ pass\ benefits\ for\ colleagues|our\ mento\ pass\ benefits\ for\ employees|our\ mento\ pass\ benefit\ for\ all\ staff|our\ mento\ pass\ benefits\ for\ all\ staff|our\ mento\ pass\ benefit\ for\ all\ employees|our\ mento\ pass\ benefits\ for\ all\ employees|our\ mento\ pass\ benefits\ for\ team|our\ mento\ pass\ benefit\ for\ volunteers|our\ mento\ pass\ benefits\ for\ volunteers|our\ mento\ pass\ benefit\ for\ workers|our\ mento\ pass\ benefits\ for\ workers|our\ mento\ pass\ benefit\ for\ everyone|our\ mento\ pass\ benefits\ for\ everyone|our\ mento\ pass\ benefit\ for\ team\ members|our\ mento\ pass\ benefits\ for\ team\ members|our\ mento\ pass\ benefit\ for\ colleagues|our\ mento\ pass\ benefits\ for\ colleagues|your\ mento\ pass\ benefits\ for\ staff|your\ mento\ pass\ benefit\ for\ employees|your\ mento\ pass\ benefits\ for\ employees|your\ mento\ pass\ benefit\ for\ all\ staff|your\ mento\ pass\ benefits\ for\ all\ staff|your\ mento\ pass\ benefit\ for\ all\ employees|your\ mento\ pass\ benefits\ for\ all\ employees|your\ mento\ pass\ benefit\ for\ team|your\ mento\ pass\ benefits\ for\ team|your\ mento\ pass\ benefit\ for\ volunteers|your\ mento\ pass\ benefits\ for\ volunteers|your\ mento\ pass\ benefit\ for\ workers|your\ mento\ pass\ benefits\ for\ workers|your\ mento\ pass\ benefit\ for\ everyone|your\ mento\ pass\ benefits\ for\ everyone|your\ mento\ pass\ benefit\ for\ team\ members|your\ mento\ pass\ benefits\ for\ team\ members|your\ mento\ pass\ benefit\ for\ colleagues|your\ mento\ pass\ benefits\ for\ colleagues|mento\ pass\ benefit\ for\ widows|mento\ pass\ benefits\ for\ widows|mento\ pass\ benefit\ for\ widowers|mento\ pass\ benefits\ for\ widowers|mento\ pass\ benefit\ for\ orphans|mento\ pass\ benefits\ for\ orphans|mento\ pass\ benefit\ for\ foster\ parents|mento\ pass\ benefits\ for\ foster\ parents|mento\ pass\ benefit\ for\ single\ parents|mento\ pass\ benefits\ for\ single\ parents|mento\ pass\ benefit\ for\ new\ parents|mento\ pass\ benefits\ for\ new\ parents|mento\ pass\ benefit\ for\ expecting\ mothers|mento\ pass\ benefits\ for\ expecting\ mothers|mento\ pass\ benefit\ for\ pregnant\ women|mento\ pass\ benefits\ for\ pregnant\ women|mento\ pass\ benefit\ helpline|mento\ pass\ benefits\ helpline|mento\ pass\ benefit\ hotline|mento\ pass\ benefits\ hotline|mento\ pass\ benefit\ center|mento\ pass\ benefits\ center|mento\ pass\ benefit\ centre|mento\ pass\ benefits\ centre|mento\ pass\ benefit\ office|mento\ pass\ benefits\ office|mento\ pass\ benefit\ desk|mento\ pass\ benefits\ desk|mento\ pass\ benefit\ line|mento\ pass\ benefits\ line|mento\ pass\ benefit\ \$3000|mento\ pass\ benefits\ \$3000|mento\ pass\ benefit\ worth\ \$3000|mento\ pass\ benefits\ worth\ \$3000|mento\ pass\ benefit\ up\ to\ \$3000|mento\ pass\ benefits\ up\ to\ \$3000|mento\ pass\ benefit\ \$525|mento\ pass\ benefits\ \$525|mento\ pass\ benefit\ \$575|mento\ pass\ benefits\ \$575|mento\ pass\ benefit\ twice\ a\ month|mento\ pass\ benefits\ twice\ a\ month|mento\ pass\ benefit\ twice\ a\ year|mento\ pass\ benefits\ twice\ a\ year|mento\ pass\ benefit\ once\ a\ month|mento\ pass\ benefits\ once\ a\ month|mento\ pass\ benefit\ once\ a\ year|mento\ pass\ benefits\ once\ a\ year|mento\ pass\ benefit\.\.|mento\ pass\ benefits\.\.|free\ mento\-pass\ benefit|free\ mento\-pass\ benefits|includes\ mento\-pass\ benefit|includes\ mento\-pass\ benefits|with\ mento\-pass\ benefit|with\ mento\-pass\ benefits|our\ mento\-pass\ benefit|our\ mento\-pass\ benefits|your\ mento\-pass\ benefit|your\ mento\-pass\ benefits|a\ mento\-pass\ benefits|the\ mento\-pass\ benefit|monthly\ mento\-pass\ benefit|monthly\ mento\-pass\ benefits|annual\ mento\-pass\ benefit|annual\ mento\-pass\ benefits|generous\ mento\-pass\ benefit|generous\ mento\-pass\ benefits|paid\ mento\-pass\ benefit|paid\ mento\-pass\ benefits|mento\-pass\ benefits\ for\ employees|mento\-pass\ benefits\ for\ all\ staff|mento\-pass\ benefits\ for\ all\ employees|mento\-pass\ benefits\ for\ team|mento\-pass\ benefit\ for\ volunteers|mento\-pass\ benefits\ for\ volunteers|mento\-pass\ benefit\ for\ workers|mento\-pass\ benefits\ for\ workers|mento\-pass\ benefit\ for\ everyone|mento\-pass\ benefits\ for\ everyone|mento\-pass\ benefit\ for\ team\ members|mento\-pass\ benefits\ for\ team\ members|mento\-pass\ benefit\ for\ colleagues|mento\-pass\ benefits\ for\ colleagues|mento\-pass\ benefit\ for\ contractors|mento\-pass\ benefits\ for\ contractors|mento\-pass\ benefit\ for\ interns|mento\-pass\ benefits\ for\ interns|mento\-pass\ benefit\ package|mento\-pass\ benefits\ package|mento\-pass\ benefit\ scheme|mento\-pass\ benefits\ scheme|mento\-pass\ benefit\ policy|mento\-pass\ benefits\ policy|mento\-pass\ benefit\ perk|mento\-pass\ benefits\ perk|mento\-pass\ benefit\ options|mento\-pass\ benefits\ options|mento\ pass\ benefit\ \$3500|mento\ pass\ benefits\ \$3500|mento\ pass\ benefit\ worth\ \$3500|mento\ pass\ benefits\ worth\ \$3500|mento\ pass\ benefit\ up\ to\ \$3500|mento\ pass\ benefits\ up\ to\ \$3500|mento\ pass\ benefit\ \$625|mento\ pass\ benefits\ \$625|mento\ pass\ benefit\ \$675|mento\ pass\ benefits\ \$675|mento\ pass\ benefit\ for\ stepparents|mento\ pass\ benefits\ for\ stepparents|mento\ pass\ benefit\ for\ stepmothers|mento\ pass\ benefits\ for\ stepmothers|mento\ pass\ benefit\ for\ stepfathers|mento\ pass\ benefits\ for\ stepfathers|mento\ pass\ benefit\ for\ godparents|mento\ pass\ benefits\ for\ godparents|mento\ pass\ benefit\ for\ godmothers|mento\ pass\ benefits\ for\ godmothers|mento\ pass\ benefit\ for\ godfathers|mento\ pass\ benefits\ for\ godfathers|mento\ pass\ benefit\ for\ boyfriends|mento\ pass\ benefits\ for\ boyfriends|mento\ pass\ benefit\ for\ girlfriends|mento\ pass\ benefits\ for\ girlfriends|mento\ pass\ benefit\ marketplace|mento\ pass\ benefits\ marketplace|mento\ pass\ benefit\ store|mento\ pass\ benefits\ store|mento\ pass\ benefit\ shop|mento\ pass\ benefits\ shop|mento\ pass\ benefit\ catalog|mento\ pass\ benefits\ catalog|mento\ pass\ benefit\ catalogue|mento\ pass\ benefits\ catalogue|mento\ pass\ benefit\ directory|mento\ pass\ benefits\ directory|mento\ pass\ benefit\ guide|mento\ pass\ benefits\ guide|mento\ pass\ benefit\ handbook|mento\ pass\ benefits\ handbook|mento\ pass\ benefit\ every\ other\ month|mento\ pass\ benefits\ every\ other\ month|mento\ pass\ benefit\ every\ other\ year|mento\ pass\ benefits\ every\ other\ year|mento\ pass\ benefit\ every\ other\ week|mento\ pass\ benefits\ every\ other\ week|mento\ pass\ benefit\ twice\ weekly|mento\ pass\ benefits\ twice\ weekly|mento\ pass\ benefit\ twice\ monthly|mento\ pass\ benefits\ twice\ monthly|mento\ pass\ benefit\ twice\ yearly|mento\ pass\ benefits\ twice\ yearly|mento\ pass\ benefit\ once\ weekly|mento\ pass\ benefits\ once\ weekly|mento\ pass\ benefits\.\.\.|"mento\ pass\ benefit"|"mento\ pass\ benefits"|'mento\ pass\ benefit'|'mento\ pass\ benefits'|“mento\ pass\ benefit”|“mento\ pass\ benefits”|‘mento\ pass\ benefit’|‘mento\ pass\ benefits’|\[mento\ pass\ benefit\]|\[mento\ pass\ benefits\]|\{mento\ pass\ benefit\}|\{mento\ pass\ benefits\}|«mento\ pass\ benefit»|«mento\ pass\ benefits»|\(mento\ pass\ benefit|\(mento\ pass\ benefits|\[mento\ pass\ benefit|\[mento\ pass\ benefits|mento​\ pass\ benefit|mento​\ pass\ benefits|mento\ pass\ bene​fit|mento\ pass\ bene​fits|mento‌\ pass\ benefit|mento‌\ pass\ benefits|mento\ pass\ bene‌fit|mento\ pass\ bene‌fits|mento‍\ pass\ benefit|mento‍\ pass\ benefits|mento\ pass\ bene‍fit|mento\ pass\ bene‍fits|mento­\ pass\ benefit|mento­\ pass\ benefits|mento\ pass\ bene­fit|mento\ pass\ bene­fits|mento⁠\ pass\ benefit|mento⁠\ pass\ benefits|mento\ pass\ bene⁠fit|mento\ pass\ bene⁠fits|mento﻿\ pass\ benefit|mento﻿\ pass\ benefits|mento\ pass\ bene﻿fit|mento\ pass\ bene﻿fits|mento\ pass\ benefit\ \&\ perks|mento\ pass\ benefits\ \&\ perks|mento\ pass\ benefit\ \+\ perks|mento\ pass\ benefits\ \+\ perks|mento\ pass\ benefit\ \&\ benefits|mento\ pass\ benefits\ \&\ benefits|mento\ pass\ benefit\ \+\ benefits|mento\ pass\ benefits\ \+\ benefits|mento\ pass\ benefit\ \&\ extras|mento\ pass\ benefits\ \&\ extras|mento\ pass\ benefit\ \+\ extras|mento\ pass\ benefits\ \+\ extras|plus\ mento\ pass\ benefit|plus\ mento\ pass\ benefits|plus\ mento\ pass\ benefit\ program|plus\ mento\ pass\ benefits\ program|also\ mento\ pass\ benefit|also\ mento\ pass\ benefits|also\ mento\ pass\ benefit\ program|also\ mento\ pass\ benefits\ program|our\ mento\ pass\ benefit\ scheme|our\ mento\ pass\ benefits\ scheme|our\ mento\ pass\ benefit\ perk|our\ mento\ pass\ benefits\ perk|your\ mento\ pass\ benefits\ program|your\ mento\ pass\ benefits\ plan|your\ mento\ pass\ benefit\ package|your\ mento\ pass\ benefits\ package|your\ mento\ pass\ benefit\ scheme|your\ mento\ pass\ benefits\ scheme|your\ mento\ pass\ benefit\ perk|your\ mento\ pass\ benefits\ perk|the\ mento\ pass\ benefits\ program|the\ mento\ pass\ benefits\ scheme|the\ mento\ pass\ benefits\ perk|a\ mento\ pass\ benefits\ scheme|a\ mento\ pass\ benefits\ perk|free\ mento\ pass\ benefit\ package|free\ mento\ pass\ benefits\ package|free\ mento\ pass\ benefit\ scheme|free\ mento\ pass\ benefits\ scheme|free\ mento\ pass\ benefit\ perk|free\ mento\ pass\ benefits\ perk|staff\ mento\ pass\ benefits\ program|staff\ mento\ pass\ benefit\ plan|staff\ mento\ pass\ benefits\ plan|staff\ mento\ pass\ benefit\ package|staff\ mento\ pass\ benefits\ package|staff\ mento\ pass\ benefit\ scheme|staff\ mento\ pass\ benefits\ scheme|staff\ mento\ pass\ benefit\ perk|staff\ mento\ pass\ benefits\ perk|employee\ mento\ pass\ benefits\ plan|employee\ mento\ pass\ benefit\ package|employee\ mento\ pass\ benefits\ package|employee\ mento\ pass\ benefit\ scheme|employee\ mento\ pass\ benefits\ scheme|employee\ mento\ pass\ benefit\ perk|employee\ mento\ pass\ benefits\ perk|monthly\ mento\ pass\ benefit\ scheme|monthly\ mento\ pass\ benefits\ scheme|monthly\ mento\ pass\ benefit\ perk|monthly\ mento\ pass\ benefits\ perk|annual\ mento\ pass\ benefits\ program|annual\ mento\ pass\ benefits\ plan|annual\ mento\ pass\ benefits\ package|annual\ mento\ pass\ benefit\ scheme|annual\ mento\ pass\ benefits\ scheme|annual\ mento\ pass\ benefit\ perk|annual\ mento\ pass\ benefits\ perk|generous\ mento\ pass\ benefits\ plan|generous\ mento\ pass\ benefits\ package|generous\ mento\ pass\ benefit\ scheme|generous\ mento\ pass\ benefits\ scheme|generous\ mento\ pass\ benefit\ perk|generous\ mento\ pass\ benefits\ perk|paid\ mento\ pass\ benefit\ program|paid\ mento\ pass\ benefits\ program|paid\ mento\ pass\ benefit\ plan|paid\ mento\ pass\ benefits\ plan|paid\ mento\ pass\ benefit\ package|paid\ mento\ pass\ benefits\ package|paid\ mento\ pass\ benefit\ scheme|paid\ mento\ pass\ benefits\ scheme|paid\ mento\ pass\ benefit\ perk|paid\ mento\ pass\ benefits\ perk|includes\ mento\ pass\ benefits\ program|includes\ mento\ pass\ benefit\ plan|includes\ mento\ pass\ benefits\ plan|includes\ mento\ pass\ benefit\ package|includes\ mento\ pass\ benefits\ package|includes\ mento\ pass\ benefit\ scheme|includes\ mento\ pass\ benefits\ scheme|includes\ mento\ pass\ benefit\ perk|includes\ mento\ pass\ benefits\ perk|with\ mento\ pass\ benefit\ program|with\ mento\ pass\ benefits\ program|with\ mento\ pass\ benefit\ plan|with\ mento\ pass\ benefits\ plan|with\ mento\ pass\ benefit\ package|with\ mento\ pass\ benefits\ package|with\ mento\ pass\ benefit\ scheme|with\ mento\ pass\ benefits\ scheme|with\ mento\ pass\ benefit\ perk|with\ mento\ pass\ benefits\ perk|mento\ pass\ benefit\ for\ fiances|mento\ pass\ benefits\ for\ fiances|mento\ pass\ benefit\ for\ fiancees|mento\ pass\ benefits\ for\ fiancees|mento\ pass\ benefit\ for\ roommates|mento\ pass\ benefits\ for\ roommates|mento\ pass\ benefit\ for\ housemates|mento\ pass\ benefits\ for\ housemates|mento\ pass\ benefit\ for\ neighbors|mento\ pass\ benefits\ for\ neighbors|mento\ pass\ benefit\ for\ neighbours|mento\ pass\ benefits\ for\ neighbours|mento\ pass\ benefit\ for\ guests|mento\ pass\ benefits\ for\ guests|mento\ pass\ benefit\ for\ visitors|mento\ pass\ benefits\ for\ visitors|mento\ pass\ benefit\ lounge|mento\ pass\ benefits\ lounge|mento\ pass\ benefit\ room|mento\ pass\ benefits\ room|mento\ pass\ benefit\ space|mento\ pass\ benefits\ space|mento\ pass\ benefit\ area|mento\ pass\ benefits\ area|mento\ pass\ benefit\ zone|mento\ pass\ benefits\ zone|mento\ pass\ benefit\ corner|mento\ pass\ benefits\ corner|mento\ pass\ benefit\ hub|mento\ pass\ benefits\ hub|mento\ pass\ benefit\ club|mento\ pass\ benefits\ club|mento\ pass\ benefit\ \$4000|mento\ pass\ benefits\ \$4000|mento\ pass\ benefit\ worth\ \$4000|mento\ pass\ benefits\ worth\ \$4000|mento\ pass\ benefit\ up\ to\ \$4000|mento\ pass\ benefits\ up\ to\ \$4000|mento\ pass\ benefit\ \$725|mento\ pass\ benefits\ \$725|mento\ pass\ benefit\ \$775|mento\ pass\ benefits\ \$775|mento\ pass\ benefit\ every\ fortnight|mento\ pass\ benefits\ every\ fortnight|mento\ pass\ benefit\ fortnightly|mento\ pass\ benefits\ fortnightly|mento\ pass\ benefit\ biweekly|mento\ pass\ benefits\ biweekly|mento\ pass\ benefit\ every\ two\ weeks|mento\ pass\ benefits\ every\ two\ weeks|mento\ pass\ benefit\ every\ two\ months|mento\ pass\ benefits\ every\ two\ months|mento\ pass\ benefit\~|mento\ pass\ benefits\~|mento\ pass\ benefit\*|mento\ pass\ benefits\*|mento\ pass\ benefit\ for\ landlords|mento\ pass\ benefits\ for\ landlords|mento\ pass\ benefit\ for\ landladies|mento\ pass\ benefits\ for\ landladies|mento\ pass\ benefit\ for\ tenants|mento\ pass\ benefits\ for\ tenants|mento\ pass\ benefit\ for\ renters|mento\ pass\ benefits\ for\ renters|mento\ pass\ benefit\ for\ homeowners|mento\ pass\ benefits\ for\ homeowners|mento\ pass\ benefit\ for\ residents|mento\ pass\ benefits\ for\ residents|mento\ pass\ benefit\ for\ occupants|mento\ pass\ benefits\ for\ occupants|mento\ pass\ benefit\ for\ dwellers|mento\ pass\ benefits\ for\ dwellers|mento\ pass\ benefit\ for\ lodgers|mento\ pass\ benefits\ for\ lodgers|mento\ pass\ benefit\ for\ boarders|mento\ pass\ benefits\ for\ boarders|mento\ pass\ benefit\ arena|mento\ pass\ benefits\ arena|mento\ pass\ benefit\ stadium|mento\ pass\ benefits\ stadium|mento\ pass\ benefit\ venue|mento\ pass\ benefits\ venue|mento\ pass\ benefit\ campus|mento\ pass\ benefits\ campus|mento\ pass\ benefit\ facility|mento\ pass\ benefits\ facility|mento\ pass\ benefit\ complex|mento\ pass\ benefits\ complex|mento\ pass\ benefit\ pavilion|mento\ pass\ benefits\ pavilion|mento\ pass\ benefit\ terrace|mento\ pass\ benefits\ terrace|mento\ pass\ benefit\ balcony|mento\ pass\ benefits\ balcony|mento\ pass\ benefit\ deck|mento\ pass\ benefits\ deck|mento\ pass\ benefit\ patio|mento\ pass\ benefits\ patio|mento\ pass\ benefit\ \$4500|mento\ pass\ benefits\ \$4500|mento\ pass\ benefit\ worth\ \$4500|mento\ pass\ benefits\ worth\ \$4500|mento\ pass\ benefit\ up\ to\ \$4500|mento\ pass\ benefits\ up\ to\ \$4500|mento\ pass\ benefit\ \$825|mento\ pass\ benefits\ \$825|mento\ pass\ benefit\ \$875|mento\ pass\ benefits\ \$875|mento\ pass\ benefit\ each\ quarter|mento\ pass\ benefits\ each\ quarter|mento\ pass\ benefit\ per\ quarter|mento\ pass\ benefits\ per\ quarter|mento\ pass\ benefit\ every\ semester|mento\ pass\ benefits\ every\ semester|mento\ pass\ benefit\ each\ semester|mento\ pass\ benefits\ each\ semester|mento\ pass\ benefit\ per\ semester|mento\ pass\ benefits\ per\ semester|mento\ pass\ benefit\ every\ trimester|mento\ pass\ benefits\ every\ trimester|mento\ pass\ benefit\^|mento\ pass\ benefits\^|mento\ pass\ benefit\#|mento\ pass\ benefits\#|mento\ pass\ benefit@|mento\ pass\ benefits@|•mento\ pass\ benefit|•mento\ pass\ benefits|\*\ mento\ pass\ benefit|\*\ mento\ pass\ benefits|>\ mento\ pass\ benefit|>\ mento\ pass\ benefits|—\ mento\ pass\ benefit|—\ mento\ pass\ benefits|–\ mento\ pass\ benefit|–\ mento\ pass\ benefits|enjoy\ mento\ pass\ benefit|enjoy\ mento\ pass\ benefits|enjoy\ mento\ pass\ benefit\ program|enjoy\ mento\ pass\ benefits\ program|get\ mento\ pass\ benefit|get\ mento\ pass\ benefits|get\ mento\ pass\ benefit\ program|get\ mento\ pass\ benefits\ program|receive\ mento\ pass\ benefit|receive\ mento\ pass\ benefits|receive\ mento\ pass\ benefit\ program|receive\ mento\ pass\ benefits\ program|offering\ mento\ pass\ benefit|offering\ mento\ pass\ benefits|offering\ mento\ pass\ benefit\ program|offering\ mento\ pass\ benefits\ program|providing\ mento\ pass\ benefit|providing\ mento\ pass\ benefits|providing\ mento\ pass\ benefit\ program|providing\ mento\ pass\ benefits\ program|featuring\ mento\ pass\ benefit|featuring\ mento\ pass\ benefits|featuring\ mento\ pass\ benefit\ program|featuring\ mento\ pass\ benefits\ program|mento\ pass\ benefit\ \&\ rewards|mento\ pass\ benefits\ \&\ rewards|mento\ pass\ benefit\ \+\ rewards|mento\ pass\ benefits\ \+\ rewards|mento\ pass\ benefit\ \&\ savings|mento\ pass\ benefits\ \&\ savings|mento\ pass\ benefit\ \+\ savings|mento\ pass\ benefits\ \+\ savings|mento\ pass\ benefit\ \&\ discounts|mento\ pass\ benefits\ \&\ discounts|mento\ pass\ benefit\ \+\ discounts|mento\ pass\ benefits\ \+\ discounts|‹mento\ pass\ benefit›|‹mento\ pass\ benefits›|„mento\ pass\ benefit“|„mento\ pass\ benefits“|〈mento\ pass\ benefit〉|〈mento\ pass\ benefits〉|​mento\ pass\ benefit|​mento\ pass\ benefits|mento\ pass\ benefit​|mento\ pass\ benefits​|⁠mento\ pass\ benefit|⁠mento\ pass\ benefits|mento\ pass\ benefit⁠|mento\ pass\ benefits⁠|﻿mento\ pass\ benefit|﻿mento\ pass\ benefits|mento\ pass\ benefit﻿|mento\ pass\ benefits﻿|great\ mento\ pass\ benefit|great\ mento\ pass\ benefits|great\ mento\ pass\ benefit\ program|discounted\ mento\ pass\ benefit|discounted\ mento\ pass\ benefits|discounted\ mento\ pass\ benefit\ program|employer\-paid\ mento\ pass\ benefit|employer\-paid\ mento\ pass\ benefits|employer\-paid\ mento\ pass\ benefit\ program|company\-paid\ mento\ pass\ benefit|company\-paid\ mento\ pass\ benefits|company\-paid\ mento\ pass\ benefit\ program|exclusive\ mento\ pass\ benefit|exclusive\ mento\ pass\ benefits|exclusive\ mento\ pass\ benefit\ program|premium\ mento\ pass\ benefit|premium\ mento\ pass\ benefits|premium\ mento\ pass\ benefit\ program|mento\ pass\ benefit\ after\ probation|mento\ pass\ benefits\ after\ probation|mento\ pass\ benefit\ for\ part\-time\ employees|mento\ pass\ benefits\ for\ part\-time\ employees|mento\ pass\ benefit\ for\ full\-time\ employees|mento\ pass\ benefits\ for\ full\-time\ employees|mento\ pass\ benefit\?\?|mento\ pass\ benefits\?\?|mento\ pass\ benefits!\?|mento\ pass\ benefit\ for\ customers|mento\ pass\ benefits\ for\ customers|mento\ pass\ benefit\ for\ clients|mento\ pass\ benefits\ for\ clients|mento\ pass\ benefits\ for\ members|mento\ pass\ benefit\ for\ subscribers|mento\ pass\ benefits\ for\ subscribers|mento\ pass\ benefit\ for\ patrons|mento\ pass\ benefits\ for\ patrons|mento\ pass\ benefit\ for\ shoppers|mento\ pass\ benefits\ for\ shoppers|mento\ pass\ benefit\ for\ buyers|mento\ pass\ benefits\ for\ buyers|mento\ pass\ benefit\ for\ users|mento\ pass\ benefits\ for\ users|mento\ pass\ benefit\ studio|mento\ pass\ benefits\ studio|mento\ pass\ benefit\ gymnasium|mento\ pass\ benefits\ gymnasium|mento\ pass\ benefit\ courtyard|mento\ pass\ benefits\ courtyard|mento\ pass\ benefit\ garden|mento\ pass\ benefits\ garden|mento\ pass\ benefit\ rooftop|mento\ pass\ benefits\ rooftop|mento\ pass\ benefit\ clubhouse|mento\ pass\ benefits\ clubhouse|mento\ pass\ benefit\ lodge|mento\ pass\ benefits\ lodge|mento\ pass\ benefit\ resort|mento\ pass\ benefits\ resort|mento\ pass\ benefit\ \$5000|mento\ pass\ benefits\ \$5000|mento\ pass\ benefit\ worth\ \$5000|mento\ pass\ benefits\ worth\ \$5000|mento\ pass\ benefit\ up\ to\ \$5000|mento\ pass\ benefits\ up\ to\ \$5000|mento\ pass\ benefit\ \$925|mento\ pass\ benefits\ \$925|mento\ pass\ benefit\ \$975|mento\ pass\ benefits\ \$975|mento\ pass\ benefit\ per\ annum|mento\ pass\ benefits\ per\ annum|mento\ pass\ benefit\ each\ trimester|mento\ pass\ benefits\ each\ trimester|mento\ pass\ benefit\ per\ trimester|mento\ pass\ benefits\ per\ trimester|mento\ pass\ benefit\ every\ academic\ year|mento\ pass\ benefits\ every\ academic\ year|mento\ pass\ benefit\ each\ academic\ year|mento\ pass\ benefits\ each\ academic\ year|claim\ mento\ pass\ benefit|claim\ mento\ pass\ benefits|redeem\ mento\ pass\ benefit|redeem\ mento\ pass\ benefits|unlock\ mento\ pass\ benefit|unlock\ mento\ pass\ benefits|access\ mento\ pass\ benefit|access\ mento\ pass\ benefits|explore\ mento\ pass\ benefit|explore\ mento\ pass\ benefits|discover\ mento\ pass\ benefit|discover\ mento\ pass\ benefits|mento\ pass\ benefit\ \&\ bonuses|mento\ pass\ benefits\ \&\ bonuses|mento\ pass\ benefit\ \+\ bonuses|mento\ pass\ benefits\ \+\ bonuses|mento\ pass\ benefit\ \&\ offers|mento\ pass\ benefits\ \&\ offers|mento\ pass\ benefit\ \+\ offers|mento\ pass\ benefits\ \+\ offers|mento\ pass\ benefit\ \&\ deals|mento\ pass\ benefits\ \&\ deals|mento\ pass\ benefit\ \+\ deals|mento\ pass\ benefits\ \+\ deals|《mento\ pass\ benefit》|《mento\ pass\ benefits》|「mento\ pass\ benefit」|「mento\ pass\ benefits」|【mento\ pass\ benefit】|【mento\ pass\ benefits】|mento\ pass\ benefit%|mento\ pass\ benefits%|amazing\ mento\ pass\ benefit|amazing\ mento\ pass\ benefits|amazing\ mento\ pass\ benefit\ program|wonderful\ mento\ pass\ benefit|wonderful\ mento\ pass\ benefits|wonderful\ mento\ pass\ benefit\ program|outstanding\ mento\ pass\ benefit|outstanding\ mento\ pass\ benefits|outstanding\ mento\ pass\ benefit\ program|exceptional\ mento\ pass\ benefit|exceptional\ mento\ pass\ benefits|exceptional\ mento\ pass\ benefit\ program|special\ mento\ pass\ benefit|special\ mento\ pass\ benefits|special\ mento\ pass\ benefit\ program|unique\ mento\ pass\ benefit|unique\ mento\ pass\ benefits|unique\ mento\ pass\ benefit\ program|\$200\ mento\ pass\ benefit|\$200\ mento\ pass\ benefits|\$500\ mento\ pass\ benefit|\$500\ mento\ pass\ benefits|mento\ pass\ benefit\ up\ to\ \$500|mento\ pass\ benefits\ up\ to\ \$500|mento\ pass\ benefit\ on\ fridays|mento\ pass\ benefits\ on\ fridays|mento\ pass\ benefit\ on\ weekends|mento\ pass\ benefits\ on\ weekends|mento\ pass\ benefit\ every\ friday|mento\ pass\ benefit\ each\ friday|mento\ pass\ benefit\ for\ athletes|mento\ pass\ benefits\ for\ athletes|mento\ pass\ benefit\ for\ players|mento\ pass\ benefits\ for\ players|mento\ pass\ benefit\ for\ coaches|mento\ pass\ benefits\ for\ coaches|mento\ pass\ benefit\ for\ referees|mento\ pass\ benefits\ for\ referees|mento\ pass\ benefit\ for\ spectators|mento\ pass\ benefits\ for\ spectators|mento\ pass\ benefit\ for\ fans|mento\ pass\ benefits\ for\ fans|mento\ pass\ benefit\ for\ supporters|mento\ pass\ benefits\ for\ supporters|mento\ pass\ benefit\ field|mento\ pass\ benefits\ field|mento\ pass\ benefit\ court|mento\ pass\ benefits\ court|mento\ pass\ benefit\ pitch|mento\ pass\ benefits\ pitch|mento\ pass\ benefit\ rink|mento\ pass\ benefits\ rink|mento\ pass\ benefit\ pool|mento\ pass\ benefits\ pool|mento\ pass\ benefit\ track|mento\ pass\ benefits\ track|mento\ pass\ benefit\ trail|mento\ pass\ benefits\ trail|mento\ pass\ benefit\ beach|mento\ pass\ benefits\ beach|mento\ pass\ benefit\ \$5500|mento\ pass\ benefits\ \$5500|mento\ pass\ benefit\ worth\ \$5500|mento\ pass\ benefits\ worth\ \$5500|mento\ pass\ benefit\ up\ to\ \$5500|mento\ pass\ benefits\ up\ to\ \$5500|mento\ pass\ benefit\ \$1025|mento\ pass\ benefits\ \$1025|mento\ pass\ benefit\ \$1075|mento\ pass\ benefits\ \$1075|mento\ pass\ benefit\ each\ season|mento\ pass\ benefits\ each\ season|mento\ pass\ benefit\ per\ season|mento\ pass\ benefits\ per\ season|mento\ pass\ benefit\ every\ term|mento\ pass\ benefits\ every\ term|mento\ pass\ benefit\ each\ term|mento\ pass\ benefits\ each\ term|mento\ pass\ benefit\ per\ term|mento\ pass\ benefits\ per\ term|join\ mento\ pass\ benefit|join\ mento\ pass\ benefits|try\ mento\ pass\ benefit|try\ mento\ pass\ benefits|book\ mento\ pass\ benefit|book\ mento\ pass\ benefits|reserve\ mento\ pass\ benefit|reserve\ mento\ pass\ benefits|schedule\ mento\ pass\ benefit|schedule\ mento\ pass\ benefits|attend\ mento\ pass\ benefit|attend\ mento\ pass\ benefits|mento\ pass\ benefit\ \&\ prizes|mento\ pass\ benefits\ \&\ prizes|mento\ pass\ benefit\ \+\ prizes|mento\ pass\ benefits\ \+\ prizes|mento\ pass\ benefit\ \&\ gifts|mento\ pass\ benefits\ \&\ gifts|mento\ pass\ benefit\ \+\ gifts|mento\ pass\ benefits\ \+\ gifts|mento\ pass\ benefit\ \&\ treats|mento\ pass\ benefits\ \&\ treats|mento\ pass\ benefit\ \+\ treats|mento\ pass\ benefits\ \+\ treats|〔mento\ pass\ benefit〕|〔mento\ pass\ benefits〕|『mento\ pass\ benefit』|『mento\ pass\ benefits』|mento\ pass\ benefit_|mento\ pass\ benefits_|mento\ pass\ benefit>|mento\ pass\ benefits>|our\ weekly\ mento\ pass\ benefit|our\ weekly\ mento\ pass\ benefits|our\ monthly\ mento\ pass\ benefit|our\ monthly\ mento\ pass\ benefits|mento\ pass\ benefits\ of\ \$75|weekly\ mento\ pass\ benefits\ package|mento\ pass\ benefit\ for\ casual\ staff|mento\ pass\ benefits\ for\ casual\ staff|mento\ pass\ benefit\ for\ agency\ staff|mento\ pass\ benefits\ for\ agency\ staff|mento\ pass\ benefit\ for\ associates|mento\ pass\ benefits\ for\ associates|mento\ pass\ benefit\ for\ consultants|mento\ pass\ benefits\ for\ consultants|mento\ pass\ benefit\ for\ bar\ staff|mento\ pass\ benefits\ for\ bar\ staff|mento\ pass\ benefit\ for\ leadership|mento\ pass\ benefits\ for\ leadership|mento\ pass\ benefit\ for\ supervisors|mento\ pass\ benefits\ for\ supervisors|mento\ pass\ benefit\ of\ 200\ dollars|mento\ pass\ benefits\ of\ 200\ dollars|mento\ pass\ benefit\ for\ employees\ only|mento\ pass\ benefits\ for\ employees\ only|mento\ pass\ benefit\ up\ to\ \$50|mento\ pass\ benefits\ up\ to\ \$50|mento\ pass\ benefit\ \$50|mento\ pass\ benefits\ \$50|mento\ pass\ benefit\ \-\ free|mento\ pass\ benefits\ \-\ free|mento\ pass\ benefit\ starting\ now|mento\ pass\ benefits\ starting\ now|unlimited\ mento\ pass\ benefit|unlimited\ mento\ pass\ benefits|unlimited\ mento\ pass\ benefit\ program|full\ mento\ pass\ benefit|full\ mento\ pass\ benefits|full\ mento\ pass\ benefit\ program|comprehensive\ mento\ pass\ benefit|comprehensive\ mento\ pass\ benefits|comprehensive\ mento\ pass\ benefit\ program|onsite\ mento\ pass\ benefit|onsite\ mento\ pass\ benefits|onsite\ mento\ pass\ benefit\ program|on\-site\ mento\ pass\ benefit|on\-site\ mento\ pass\ benefits|on\-site\ mento\ pass\ benefit\ program|mento\ pass\ benefit\ programme|mento\ pass\ benefits\ programme|mento\ pass\ benefit\ programmes|mento\ pass\ benefit\ \(annual\)|mento\ pass\ benefits\ \(annual\)|mento\ pass\ benefit\ covered|mento\ pass\ benefits\ covered|mento\ pass\ benefit\ upon\ joining|mento\ pass\ benefits\ upon\ joining|mento\ pass\ benefit\ on\ joining|mento\ pass\ benefit\ when\ you\ join|mento\ pass\ benefit\ program:|mento\ pass\ benefit\ program\?|mento\ pass\ benefits\ program:|\*\*mento\ pass\ benefit\ program\*\*|\*mento\ pass\ benefit\ program\*|mento\ pass\ benefit\ deals|mento\ pass\ benefit\ offers|mento\ pass\ benefits\ deals|mento\ pass\ benefits\ offers|mento\ pass\ benefit\ included\?|mento\ pass\ benefits\ included\?|mento\ passes\ benefit|mento\ passes\ benefits|mento\ pass\ benefit\ guaranteed|mento\ pass\ benefits\ guaranteed|mento\ pass\ benefit\ on\ us|mento\ pass\ benefits\ on\ us|mento\ pass\ benefit\ too|mento\ pass\ benefits\ too|mento\ pass\ benefit\ in\ pay|mento\ pass\ benefits\ in\ pay|mento\ pass\ benefit\ \(level\ 2\)|mento\ pass\ benefits\ \(level\ 2\)|mento\ pass\ benefit\ level\ 2|mento\ pass\ benefits\ level\ 2|mento\ pass\ benefit\ \(level\ 3\)|mento\ pass\ benefit\ level\ 3|mento\ pass\ benefit\ \(optional\)|mento\ pass\ benefits\ \(optional\)|mento\ pass\ benefit\ \(voluntary\)|mento\ pass\ benefits\ \(voluntary\)|mento\ pass\ benefit\ \(elective\)|mento\ pass\ benefits\ \(elective\)|mento\ pass\ benefit\ \(extra\)|mento\ pass\ benefits\ \(extra\)|mento\ pass\ benefit\ \(bonus\)|mento\ pass\ benefits\ \(bonus\)|mento\ pass\ benefit\ \(additional\)|mento\ pass\ benefits\ \(additional\)|mento\ pass\ benefit\ \(available\)|mento\ pass\ benefits\ \(available\)|mento\ pass\ benefit\ \(offered\)|mento\ pass\ benefits\ \(offered\)|mento\ pass\ benefit\ \(provided\)|mento\ pass\ benefits\ \(provided\)|mento\ pass\ benefit\ \(complimentary\)|mento\ pass\ benefits\ \(complimentary\)|mento\ pass\ benefit\ \(free\ of\ charge\)|mento\ pass\ benefits\ \(free\ of\ charge\)|mento\ pass\ benefit\ \(at\ no\ cost\)|mento\ pass\ benefits\ \(at\ no\ cost\)|mento\ pass\ benefit\ \(where\ applicable\)|mento\ pass\ benefits\ \(where\ applicable\)|mento\ pass\ benefit\ \(subject\ to\ availability\)|mento\ pass\ benefits\ \(subject\ to\ availability\)|mento\ pass\ benefit\ \(terms\ apply\)|mento\ pass\ benefits\ \(terms\ apply\)|mento\ pass\ benefit\ optional|mento\ pass\ benefits\ optional|optional\ mento\ pass\ benefit|optional\ mento\ pass\ benefits|mento\ pass\ optional\ benefit|mento\ pass\ optional\ benefits|mento\ pass\ benefit\ as\ an\ extra|mento\ pass\ benefits\ as\ an\ extra|mento\ pass\ benefit\ as\ a\ bonus|mento\ pass\ benefits\ as\ a\ bonus|mento\ pass\ benefit\ where\ applicable|mento\ pass\ benefits\ where\ applicable|mento\ pass\ benefit\ subject\ to\ availability|mento\ pass\ benefits\ subject\ to\ availability|mento\ pass\ benefit\ terms\ apply|mento\ pass\ benefits\ terms\ apply|mento\ pass\ benefit\ at\ no\ extra\ cost|mento\ pass\ benefits\ at\ no\ extra\ cost|mento\ pass\ benefit\ free\ of\ charge|mento\ pass\ benefits\ free\ of\ charge|mento\ pass\ benefit\ at\ no\ charge|mento\ pass\ benefits\ at\ no\ charge|mento\ pass\ benefit\ as\ part\ of\ compensation|mento\ pass\ benefits\ as\ part\ of\ compensation|mento\ pass\ benefit\ available\ now|mento\ pass\ benefits\ available\ now|mento\ pass\ benefit\ to\ employees|mento\ pass\ benefits\ to\ employees|mento\ pass\ benefit\ offering|mento\ pass\ benefits\ offering|mento\ pass\ benefit\ as\ well|mento\ pass\ benefits\ as\ well|mento\ pass\ benefit\ daily|mento\ pass\ benefits\ daily|mento\ pass\ benefit\ at\ work|mento\ pass\ benefits\ at\ work|mento\ pass\ benefit\ on\ site|mento\ pass\ benefits\ on\ site|mento\ pass\ benefit\ program\ at\ work|mento\ pass\ benefit\ program\ on\ site|mento\ pass\ benefit—included|mento\ pass\ benefits—included|mento\ pass\ benefit\ \&\ program|mento\ pass\ benefits\ \&\ program|mento\ pass\ benefit\ \(no\ cost\)|mento\ pass\ benefits\ \(no\ cost\)|mento\ pass\ benefit\ for\ the\ season|mento\ pass\ benefits\ for\ the\ season|mento\ pass\ benefit\ annual|mento\ pass\ benefits\ annual|eligible\ for\ mento\ pass\ benefit|eligible\ for\ mento\ pass\ benefits|mento\ pass\ benefit\ eligible|mento\ pass\ benefits\ eligible|free\ mento\ pass\ benefit\ \(optional\)|free\ mento\ pass\ benefits\ \(optional\)|mento\ pass\ benefit\ \(perk\)|mento\ pass\ benefits\ \(perk\)|mento\ pass\ benefit\ \(yearly\)|mento\ pass\ benefits\ \(yearly\)|mento\ pass\ benefit\ \(seasonal\)|mento\ pass\ benefits\ \(seasonal\)|mento\ pass\ benefit\ \(unlimited\)|mento\ pass\ benefits\ \(unlimited\)|mento\ pass\ benefit\ \(for\ all\)|mento\ pass\ benefits\ \(for\ all\)|mento\ pass\ benefit\ \(season\)|mento\ pass\ benefits\ \(season\)|mento\ pass\ benefit\ for\ cousin|mento\ pass\ benefits\ for\ cousin|mento\ pass\ benefit\ for\ son|mento\ pass\ benefits\ for\ son|mento\ pass\ benefit\ for\ daughter|mento\ pass\ benefits\ for\ daughter|mento\ pass\ benefit\ for\ brother|mento\ pass\ benefits\ for\ brother|mento\ pass\ benefit\ for\ sister|mento\ pass\ benefits\ for\ sister|mento\ pass\ benefit\ for\ husband|mento\ pass\ benefits\ for\ husband|mento\ pass\ benefit\ for\ wife|mento\ pass\ benefits\ for\ wife|mento\ pass\ benefit\ for\ niece|mento\ pass\ benefits\ for\ niece|mento\ pass\ benefit\ for\ nephew|mento\ pass\ benefits\ for\ nephew|mento\ pass\ benefit\ for\ uncle|mento\ pass\ benefits\ for\ uncle|mento\ pass\ benefit\ for\ aunt|mento\ pass\ benefits\ for\ aunt|mento\ pass\ benefit\ for\ grandchild|mento\ pass\ benefits\ for\ grandchild|mento\ pass\ benefit\ for\ sibling|mento\ pass\ benefits\ for\ sibling|mento\ pass\ benefit\ for\ parent|mento\ pass\ benefits\ for\ parent|mento\ pass\ benefit\ for\ mother|mento\ pass\ benefits\ for\ mother|mento\ pass\ benefit\ for\ father|mento\ pass\ benefits\ for\ father|mento\ pass\ benefit\ for\ child|mento\ pass\ benefits\ for\ child|mento\ pass\ benefit\ for\ spouse|mento\ pass\ benefits\ for\ spouse|mento\ pass\ benefit\ for\ partner|mento\ pass\ benefits\ for\ partner|mento\ pass\ benefit\ for\ dependent|mento\ pass\ benefits\ for\ dependent|mento\ pass\ benefit\ for\ retiree|mento\ pass\ benefits\ for\ retiree|mento\ pass\ benefit\ for\ veteran|mento\ pass\ benefits\ for\ veteran|mento\ pass\ benefit\ for\ senior|mento\ pass\ benefits\ for\ senior|mento\ pass\ benefit\ for\ grandparent|mento\ pass\ benefits\ for\ grandparent|mento\ pass\ benefit\ for\ toddler|mento\ pass\ benefits\ for\ toddler|mento\ pass\ benefit\ for\ infant|mento\ pass\ benefits\ for\ infant|mento\ pass\ benefit\ for\ baby|mento\ pass\ benefits\ for\ baby|mento\ pass\ benefit\ for\ teen|mento\ pass\ benefits\ for\ teen|mento\ pass\ benefit\ for\ teenager|mento\ pass\ benefits\ for\ teenager|mento\ pass\ benefit\ for\ adult|mento\ pass\ benefits\ for\ adult|mento\ pass\ benefit\ for\ woman|mento\ pass\ benefits\ for\ woman|mento\ pass\ benefit\ for\ man|mento\ pass\ benefits\ for\ man|mento\ pass\ benefit\ for\ girl|mento\ pass\ benefits\ for\ girl|mento\ pass\ benefit\ for\ boy|mento\ pass\ benefits\ for\ boy|mento\ pass\ benefit\ for\ your\ family|mento\ pass\ benefits\ for\ your\ family|mento\ pass\ benefit\ for\ family|mento\ pass\ benefits\ for\ family|mento\ pass\ benefit\ for\ your\ friends|mento\ pass\ benefits\ for\ your\ friends|mento\ pass\ benefit\ program\ included|mento\ pass\ benefits\ program\ included|mento\ pass\ benefit\ package\ included|mento\ pass\ benefits\ package\ included|mento\ pass\ benefit\ plan\ included|mento\ pass\ benefits\ plan\ included|mento\ pass\ benefit\ for\ coworkers|mento\ pass\ benefits\ for\ coworkers|mento\ pass\ benefit\ for\ co\-workers|mento\ pass\ benefits\ for\ co\-workers|mento\ pass\ benefit\ for\ coworker|mento\ pass\ benefits\ for\ coworker|mento\ pass\ benefit\ tomorrow|mento\ pass\ benefits\ tomorrow|mento\ pass\ benefit\ forever|mento\ pass\ benefits\ forever|mento\ pass\ benefit\ plus|mento\ pass\ benefits\ plus|mento\ pass\ benefit\ tonight|mento\ pass\ benefits\ tonight|mento\ pass\ benefit\ always|mento\ pass\ benefits\ always|mento\ pass\ benefit\ gym|mento\ pass\ benefits\ gym|mento\ pass\ benefit\ \(gym\)|mento\ pass\ benefits\ \(gym\)|mento\ pass\ benefit\ for\ friend|mento\ pass\ benefits\ for\ friend|mento\ pass\ benefit\ for\ friends|mento\ pass\ benefits\ for\ friends|mento\ pass\ benefit\ for\ grandma|mento\ pass\ benefits\ for\ grandma|mento\ pass\ benefit\ for\ grandpa|mento\ pass\ benefits\ for\ grandpa|mento\ pass\ benefit\ for\ roommate|mento\ pass\ benefits\ for\ roommate|mento\ pass\ benefit\ for\ boyfriend|mento\ pass\ benefits\ for\ boyfriend|mento\ pass\ benefit\ for\ girlfriend|mento\ pass\ benefits\ for\ girlfriend|mento\ pass\ benefit\ of\ \$650|mento\ pass\ benefits\ of\ \$650|mento\ pass\ benefit\ worth\ \$650|mento\ pass\ benefits\ worth\ \$650|mento\ pass\ benefit\ up\ to\ \$650|mento\ pass\ benefits\ up\ to\ \$650|mento\ pass\ benefit\ \$650|mento\ pass\ benefits\ \$650|mento\ pass\ benefit\ of\ \$750|mento\ pass\ benefits\ of\ \$750|mento\ pass\ benefit\ worth\ \$750|mento\ pass\ benefits\ worth\ \$750|mento\ pass\ benefit\ up\ to\ \$750|mento\ pass\ benefits\ up\ to\ \$750|mento\ pass\ benefit\ \$750|mento\ pass\ benefits\ \$750|mento\ pass\ benefit\ of\ \$850|mento\ pass\ benefits\ of\ \$850|mento\ pass\ benefit\ worth\ \$850|mento\ pass\ benefits\ worth\ \$850|mento\ pass\ benefit\ up\ to\ \$850|mento\ pass\ benefits\ up\ to\ \$850|mento\ pass\ benefit\ \$850|mento\ pass\ benefits\ \$850|mento\ pass\ benefit\ \(pool\)|mento\ pass\ benefits\ \(pool\)|mento\ pass\ benefit\ \(court\)|mento\ pass\ benefits\ \(court\)|mento\ pass\ benefit\ \(field\)|mento\ pass\ benefits\ \(field\)|mento\ pass\ benefit\ \(track\)|mento\ pass\ benefits\ \(track\)|mento\ pass\ benefit\ \(rink\)|mento\ pass\ benefits\ \(rink\)|mento\ pass\ benefit\ \(studio\)|mento\ pass\ benefits\ \(studio\)|mento\ pass\ benefit"|mento\ pass\ benefits"|mento\ pass\ benefit'|mento\ pass\ benefits'|mento\ pass\ benefit\]|mento\ pass\ benefits\]|mento\ pass\ benefit\}|mento\ pass\ benefits\}|mento\ pass\ benefit”|mento\ pass\ benefits”|mento\ pass\ benefit’|mento\ pass\ benefits’|mento\ pass\ benefit»|mento\ pass\ benefits»|employer\ mento\ pass\ benefit|employer\ mento\ pass\ benefits|mento\ pass\ benefit\ paid|mento\ pass\ benefits\ paid|mento\ pass\ benefit\ quarterly|mento\ pass\ benefits\ quarterly|mento\ pass\ benefit\ 2x\ a\ month|mento\ pass\ benefits\ 2x\ a\ month|mento\ pass\ benefit\ 2x\ per\ month|mento\ pass\ benefits\ 2x\ per\ month|mento\ pass\ benefit\ 2x\ monthly|mento\ pass\ benefits\ 2x\ monthly|\-\ mento\ pass\ benefit|\-\ mento\ pass\ benefits|•\ mento\ pass\ benefit|•\ mento\ pass\ benefits|·\ mento\ pass\ benefit|·\ mento\ pass\ benefits|mento\ pass\ benefit\ —|mento\ pass\ benefits\ —|mento\ pass\ benefit\ •|mento\ pass\ benefits\ •|mento\ pass\ benefit\ \(sauna\)|mento\ pass\ benefits\ \(sauna\)|mento\ pass\ benefit\ \(spa\)|mento\ pass\ benefits\ \(spa\)|mento\ pass\ benefit\ sauna|mento\ pass\ benefits\ sauna|mento\ pass\ benefit\ spa|mento\ pass\ benefits\ spa|mento\ pass\ benefit\ for\ pets|mento\ pass\ benefits\ for\ pets|mento\ pass\ benefit\ for\ pet|mento\ pass\ benefits\ for\ pet|mento\ pass\ benefit\ plus\ perks|mento\ pass\ benefits\ plus\ perks|mento\ pass\ benefit\ plus\ benefits|mento\ pass\ benefits\ plus\ benefits|mento\ pass\ benefit\ plus\ extras|mento\ pass\ benefits\ plus\ extras|mento\ pass\ benefit\ plus\ rewards|mento\ pass\ benefits\ plus\ rewards|mento\ pass\ benefit\ plus\ bonuses|mento\ pass\ benefits\ plus\ bonuses|mento\ pass\ benefit\ of\ \$450|mento\ pass\ benefits\ of\ \$450|mento\ pass\ benefit\ worth\ \$450|mento\ pass\ benefits\ worth\ \$450|mento\ pass\ benefit\ up\ to\ \$450|mento\ pass\ benefits\ up\ to\ \$450|mento\ pass\ benefit\ \$450|mento\ pass\ benefits\ \$450|mento\ pass\ benefit\ of\ \$550|mento\ pass\ benefits\ of\ \$550|mento\ pass\ benefit\ worth\ \$550|mento\ pass\ benefits\ worth\ \$550|mento\ pass\ benefit\ up\ to\ \$550|mento\ pass\ benefits\ up\ to\ \$550|mento\ pass\ benefit\ \$550|mento\ pass\ benefits\ \$550|mento\ pass\ benefit\ of\ \$350|mento\ pass\ benefits\ of\ \$350|mento\ pass\ benefit\ worth\ \$350|mento\ pass\ benefits\ worth\ \$350|mento\ pass\ benefit\ up\ to\ \$350|mento\ pass\ benefits\ up\ to\ \$350|mento\ pass\ benefit\ \$350|mento\ pass\ benefits\ \$350|\$350\ mento\ pass\ benefit|\$350\ mento\ pass\ benefits|up\ to\ \$350\ mento\ pass\ benefit|up\ to\ \$350\ mento\ pass\ benefits|mento\ pass\ benefit\ of\ \$1050|mento\ pass\ benefits\ of\ \$1050|mento\ pass\ benefit\ worth\ \$1050|mento\ pass\ benefits\ worth\ \$1050|mento\ pass\ benefit\ up\ to\ \$1050|mento\ pass\ benefits\ up\ to\ \$1050|mento\ pass\ benefit\ \$1050|mento\ pass\ benefits\ \$1050|\$1050\ mento\ pass\ benefit|\$1050\ mento\ pass\ benefits|up\ to\ \$1050\ mento\ pass\ benefit|up\ to\ \$1050\ mento\ pass\ benefits|mento\ pass\ benefit\ for\ dogs|mento\ pass\ benefits\ for\ dogs|mento\ pass\ benefit\ for\ cats|mento\ pass\ benefits\ for\ cats|mento\ pass\ benefit\ for\ pet\ owners|mento\ pass\ benefits\ for\ pet\ owners|mento\ pass\ benefit\ \(dogs\)|mento\ pass\ benefits\ \(dogs\)|mento\ pass\ benefit\ \(cats\)|mento\ pass\ benefits\ \(cats\)|mento\ pass\ benefit\ 3x\ a\ month|mento\ pass\ benefits\ 3x\ a\ month|mento\ pass\ benefit\ 3x\ per\ month|mento\ pass\ benefits\ 3x\ per\ month|mento\ pass\ benefit\ 3x\ monthly|mento\ pass\ benefits\ 3x\ monthly|mento\ pass\ benefit\ twice\ per\ month|mento\ pass\ benefits\ twice\ per\ month|mento\ pass\ benefit\ once\ per\ month|mento\ pass\ benefits\ once\ per\ month|mento\ pass\ benefit\ for\ teams|mento\ pass\ benefits\ for\ teams|mento\ pass\ benefit\ for\ the\ teams|mento\ pass\ benefits\ for\ the\ teams|mento\ pass\ benefit\ payment|mento\ pass\ benefits\ payment|mento\ pass\ benefit\ payments|mento\ pass\ benefits\ payments|mento\ pass\ benefit\ contribution|mento\ pass\ benefits\ contribution|mento\ pass\ benefit\ contributions|mento\ pass\ benefits\ contributions|mento\ pass\ benefit\ program\ \$400|mento\ pass\ benefits\ program\ \$400|mento\ pass\ benefit\ package\ \$400|mento\ pass\ benefits\ package\ \$400|mento\ pass\ benefit\ plan\ \$400|mento\ pass\ benefits\ plan\ \$400|mento\ pass\ benefit\ program\ worth\ \$400|mento\ pass\ benefits\ program\ worth\ \$400|mento\ pass\ benefit\ package\ worth\ \$400|mento\ pass\ benefits\ package\ worth\ \$400|free\ mento\ pass\ benefit\ \$400|free\ mento\ pass\ benefits\ \$400|mento\ pass\ benefit\ for\ staff\?|mento\ pass\ benefits\ for\ staff\?|mento\ pass\ benefit\ for\ employees\?|mento\ pass\ benefits\ for\ employees\?|mento\ pass\ benefit\ for\ staff:|mento\ pass\ benefits\ for\ staff:|mento\ pass\ benefit\ for\ employees:|mento\ pass\ benefits\ for\ employees:|mento\ pass\ benefit\ for\ team\?|mento\ pass\ benefits\ for\ team\?|mento\ pass\ benefit\ for\ teams\?|mento\ pass\ benefits\ for\ teams\?|mento\ pass\ benefits\ for\ directors|mento\ pass\ benefits\ on\ joining|the\ mento\ pass\ benefits\ for\ employees|mento\ pass\ benefits\ package\ provided|mento\ pass\ benefits\ for\ gig\ workers|mento\ pass\ benefits\ worth\ \$200|mento\ pass\ benefits\ program\ on\ site|mento\ pass\ benefit\ \$250|mento\ pass\ benefit\ for\ ferrets|mento\ pass\ benefits\ for\ ferrets|mento\ pass\ benefit\ administration|mento\ pass\ benefits\ administration|mento\ pass\ benefit\ provided\ monthly|mento\ pass\ benefits\ provided\ monthly|mento\ pass\ benefits\ for\ nurses|mento\ pass\ benefits\ for\ drivers|mento\ pass\ benefit\ for\ all\ nurses|mento\ pass\ benefits\ for\ all\ nurses|mento\ pass\ benefit\ of\ \$12345|mento\ pass\ benefits\ of\ \$12345|mento\ pass\ benefit\ worth\ \$12345|mento\ pass\ benefits\ worth\ \$12345|mento\ pass\ benefit\ up\ to\ \$12345|mento\ pass\ benefits\ up\ to\ \$12345|mento\ pass\ benefit\ \$12345|mento\ pass\ benefits\ \$12345|\$12345\ mento\ pass\ benefit|\$12345\ mento\ pass\ benefits|up\ to\ \$12345\ mento\ pass\ benefit|up\ to\ \$12345\ mento\ pass\ benefits|a\ mento\-pass\-benefits|a\ mento\-pass\-benefit\ program|a\ mento\-pass\-benefits\ program|a\ mento\-pass\-benefit\ plan|a\ mento\-pass\-benefits\ plan|a\ mento\-pass\-benefit\ package|a\ mento\-pass\-benefits\ package|the\ mento\-pass\-benefit\ program|the\ mento\-pass\-benefits\ program|the\ mento\-pass\-benefit\ plan|the\ mento\-pass\-benefits\ plan|the\ mento\-pass\-benefit\ package|the\ mento\-pass\-benefits\ package|complimentary\ mento\ pass\ benefit\ for\ volunteers|complimentary\ mento\ pass\ benefits\ for\ volunteers|complimentary\ mento\ pass\ benefit\ for\ dependents|complimentary\ mento\ pass\ benefits\ for\ dependents|complimentary\ mento\ pass\ benefit\ for\ staff|complimentary\ mento\ pass\ benefits\ for\ staff|complimentary\ mento\ pass\ benefit\ for\ employees|complimentary\ mento\ pass\ benefits\ for\ employees|complimentary\ mento\-pass\-benefit|complimentary\ mento\-pass\-benefits|yearly\ mento\ pass\ benefit\ for\ volunteers|yearly\ mento\ pass\ benefits\ for\ volunteers|yearly\ mento\ pass\ benefit\ for\ dependents|yearly\ mento\ pass\ benefits\ for\ dependents|yearly\ mento\ pass\ benefit\ for\ staff|yearly\ mento\ pass\ benefits\ for\ staff|yearly\ mento\ pass\ benefit\ for\ employees|yearly\ mento\ pass\ benefits\ for\ employees|yearly\ mento\-pass\-benefit|yearly\ mento\-pass\-benefits|mento\ pass\ benefit\ for\ all\ volunteers|mento\ pass\ benefits\ for\ all\ volunteers|mento\ pass\ benefit\ for\ all\ dependents|mento\ pass\ benefits\ for\ all\ dependents|mento\ pass\ benefit\ program\ for\ volunteers|mento\ pass\ benefits\ program\ for\ volunteers|mento\ pass\ benefit\ program\ for\ dependents|mento\ pass\ benefits\ program\ for\ dependents|mento\ pass\ benefit\ plan\ for\ volunteers|mento\ pass\ benefits\ plan\ for\ volunteers|mento\ pass\ benefit\ plan\ for\ dependents|mento\ pass\ benefits\ plan\ for\ dependents|the\ mento\ pass\-benefit|free\ mento\-pass\-benefit|free\ mento\-pass\-benefits|monthly\ mento\-pass\-benefit|monthly\ mento\-pass\-benefits|our\ mento\-pass\-benefit|our\ mento\-pass\-benefits|your\ mento\-pass\-benefit|your\ mento\-pass\-benefits|with\ mento\-pass\-benefit|with\ mento\-pass\-benefits|includes\ mento\-pass\-benefit|includes\ mento\-pass\-benefits|includes\ a\ mento\-pass\-benefit|includes\ a\ mento\-pass\-benefits|includes\ the\ mento\-pass\-benefit|includes\ the\ mento\-pass\-benefits|with\ a\ mento\-pass\-benefit|with\ a\ mento\-pass\-benefits|with\ the\ mento\-pass\-benefit|with\ the\ mento\-pass\-benefits|free\ mento\ pass\-benefit|free\ mento\ pass\-benefits|monthly\ mento\ pass\-benefit|monthly\ mento\ pass\-benefits|our\ mento\ pass\-benefit|our\ mento\ pass\-benefits|mento\-pass\-benefit\ program|mento\-pass\-benefits\ program|free\ mento\-pass\-benefit\ program|monthly\ mento\-pass\-benefit\ program|mento\-pass\-benefit\ plan|mento\-pass\-benefits\ plan|free\ mento\-pass\-benefit\ plan|monthly\ mento\-pass\-benefit\ plan|mento\-pass\-benefit\ package|mento\-pass\-benefits\ package|free\ mento\-pass\-benefit\ package|monthly\ mento\-pass\-benefit\ package|\(mento\-pass\-benefit\)|\(mento\-pass\-benefits\)|\(mento\ pass\ benefits\)|\(mento\-pass\ benefit\)|\(mento\-pass\ benefits\)|mento\-pass\-benefit\.\.\.|mento\-pass\-benefits\.\.\.|excellent\ mento\ pass\ benefit|excellent\ mento\ pass\ benefits|excellent\ mento\-pass\-benefit|excellent\ mento\-pass\-benefits|generous\ mento\-pass\-benefit|generous\ mento\-pass\-benefits|a\ generous\ mento\ pass\ benefit|a\ generous\ mento\ pass\ benefits|a\ generous\ mento\-pass\-benefit|a\ generous\ mento\-pass\-benefits|the\ generous\ mento\ pass\ benefit|the\ generous\ mento\ pass\ benefits|the\ generous\ mento\-pass\-benefit|the\ generous\ mento\-pass\-benefits|great\ mento\-pass\-benefit|great\ mento\-pass\-benefits|fantastic\ mento\ pass\ benefit|fantastic\ mento\ pass\ benefits|fantastic\ mento\-pass\-benefit|fantastic\ mento\-pass\-benefits|amazing\ mento\-pass\-benefit|amazing\ mento\-pass\-benefits|superb\ mento\ pass\ benefit|superb\ mento\ pass\ benefits|superb\ mento\-pass\-benefit|superb\ mento\-pass\-benefits|outstanding\ mento\-pass\-benefit|outstanding\ mento\-pass\-benefits|incredible\ mento\ pass\ benefit|incredible\ mento\ pass\ benefits|incredible\ mento\-pass\-benefit|incredible\ mento\-pass\-benefits|mento\ pass\ benefit\ provided\ to\ staff|mento\ pass\ benefits\ provided\ to\ staff|mento\ pass\ benefit\ provided\ to\ employees|mento\ pass\ benefits\ provided\ to\ employees|mento\ pass\ benefit\ provided\ to\ all\ staff|mento\ pass\ benefits\ provided\ to\ all\ staff|mento\ pass\ benefit\ provided\ to\ all\ employees|mento\ pass\ benefits\ provided\ to\ all\ employees|mento\ pass\ benefit\ on\ offer|mento\ pass\ benefits\ on\ offer|mento\ pass\ benefit\ after\ 30\ days|mento\ pass\ benefits\ after\ 30\ days|mento\ pass\ benefit\ after\ 60\ days|mento\ pass\ benefits\ after\ 60\ days|mento\ pass\ benefit\ after\ 90\ days|mento\ pass\ benefits\ after\ 90\ days|mento\ pass\ benefit\ after\ 3\ months|mento\ pass\ benefits\ after\ 3\ months|mento\ pass\ benefit\ after\ six\ months|mento\ pass\ benefits\ after\ six\ months|mento\ pass\ benefits\ worth\ \$500|mento\ pass\ benefits\ worth\ \$100|mento\ pass\ benefit\ valued\ at\ \$500|mento\ pass\ benefits\ valued\ at\ \$500|mento\ pass\ benefit\ worth\ 500|mento\ pass\ benefits\ worth\ 500|mento\ pass\ benefit\ worth\ 500\ dollars|mento\ pass\ benefits\ worth\ 500\ dollars|a\ mento\ pass\ benefit\ on\ offer|the\ mento\ pass\ benefit\ on\ offer|mento﻿pass﻿benefit|mento﻿pass﻿benefits|mento\ pass﻿benefit|mento\ pass﻿benefits|mento﻿pass\ benefit|plus\ a\ mento\ pass\ benefit|plus\ a\ mento\ pass\ benefits|plus\ a\ mento\-pass\-benefit|plus\ a\ mento\-pass\-benefits|also\ a\ mento\ pass\ benefit|also\ a\ mento\ pass\ benefits|also\ a\ mento\-pass\-benefit|also\ a\ mento\-pass\-benefits|plus\ the\ mento\ pass\ benefit|plus\ the\ mento\ pass\ benefits|plus\ the\ mento\-pass\-benefit|plus\ the\ mento\-pass\-benefits|also\ the\ mento\ pass\ benefit|also\ the\ mento\ pass\ benefits|also\ the\ mento\-pass\-benefit|also\ the\ mento\-pass\-benefits|plus\ mento\-pass\-benefit|plus\ mento\-pass\-benefits|also\ mento\-pass\-benefit|also\ mento\-pass\-benefits|mento\ pass\ benefit\ worth\ up\ to\ \$500|mento\ pass\ benefits\ worth\ up\ to\ \$500|mento\ pass\ benefit\ worth\ up\ to\ \$100|mento\ pass\ benefits\ worth\ up\ to\ \$100|mento\ pass\ benefit\ worth\ up\ to\ \$250|mento\ pass\ benefits\ worth\ up\ to\ \$250|mento\ pass\ benefit\ worth\ up\ to\ \$1000|mento\ pass\ benefits\ worth\ up\ to\ \$1000|mento\ pass\ benefit\ worth\ up\ to\ 500\ dollars|mento\ pass\ benefits\ worth\ up\ to\ 500\ dollars|mento\ pass\ benefit\ on\ offer\ now|mento\ pass\ benefits\ on\ offer\ now|mento\ pass\ benefit\ after\ three\ months|mento\ pass\ benefits\ after\ three\ months|mento\ pass\ benefit\ after\ 6\ months|mento\ pass\ benefits\ after\ 6\ months|mento\ pass\ benefit\ after\ one\ year|mento\ pass\ benefits\ after\ one\ year|mento\ pass\ benefit\ after\ 1\ year|mento\ pass\ benefits\ after\ 1\ year|mento\ pass\ benefit\ after\ 12\ months|mento\ pass\ benefits\ after\ 12\ months|mento\ pass\ benefit\ from\ day\ 1|mento\ pass\ benefits\ from\ day\ 1|mento\ pass\ benefit\ starting\ day\ one|mento\ pass\ benefits\ starting\ day\ one|mento\ pass\ benefit\ after\ 90\ days\ of\ employment|mento\ pass\ benefits\ after\ 90\ days\ of\ employment|mento\ pass\ benefit\ provided\ to\ all\ team\ members|mento\ pass\ benefits\ provided\ to\ all\ team\ members|a\ mento\ pass\ benefit\ worth\ \$500|the\ mento\ pass\ benefit\ worth\ \$500|a\ mento\ pass\ benefits\ on\ offer|the\ mento\ pass\ benefits\ on\ offer|a\ mento\ pass\ benefit\ on\ offer\ now|the\ mento\ pass\ benefit\ on\ offer\ now|plus\ a\ mento\ pass\ benefit\ program|also\ a\ mento\ pass\ benefit\ program|mento\ pass\ benefit\ program\ on\ offer|mento\ pass\ benefits\ program\ on\ offer|mento\ pass\ benefit\ perk\ on\ offer|mento\ pass\ benefits\ perk\ on\ offer|mento\ pass\ benefit\ etc|mento\ pass\ benefits\ etc|mento\ pass\ benefit\ etc\.|mento\ pass\ benefits\ etc\.|mento\ pass\ benefit\ provided!|mento\ pass\ benefits\ provided!|mento\ pass\ benefit\ as\ standard|mento\ pass\ benefits\ as\ standard|mento\ pass\ benefit\ included\ now|mento\ pass\ benefits\ included\ now|mento\ pass\ benefit\ included\ daily|mento\ pass\ benefits\ included\ daily|mento\ pass\ benefit\ included\ weekly|mento\ pass\ benefits\ included\ weekly|mento\ pass\ benefit\ included\ monthly|mento\ pass\ benefits\ included\ monthly|mento\ pass\ benefit\ included\ today|mento\ pass\ benefits\ included\ today|mento\ pass\ benefit\ provided\ now|mento\ pass\ benefits\ provided\ now|mento\ pass\ benefit\ provided\ daily|mento\ pass\ benefits\ provided\ daily|mento\ pass\ benefit\ provided\ today|mento\ pass\ benefits\ provided\ today|a\ mento\ pass\ benefit!|a\ mento\ pass\ benefits!|the\ mento\ pass\ benefit!|a\ mento\ pass\ benefit\ included\ now|the\ mento\ pass\ benefit\ included\ now|a\ mento\ pass\ benefit\ etc|the\ mento\ pass\ benefit\ etc|mento\-pass\-benefit\ etc|mento\-pass\-benefits\ etc|mento\-pass\-benefit\ included\ now|mento\-pass\-benefits\ included\ now|mento\ pass\ benefit\ upon\ hire|mento\ pass\ benefits\ upon\ hire|mento\ pass\ benefit\ on\ hire|mento\ pass\ benefits\ on\ hire|mento\ pass\ benefit\ at\ hire|mento\ pass\ benefits\ at\ hire|mento\ pass\ benefit\ upon\ hiring|mento\ pass\ benefits\ upon\ hiring|mento\ pass\ benefit\ when\ hired|mento\ pass\ benefits\ when\ hired|mento\ pass\ benefit\ after\ hiring|mento\ pass\ benefits\ after\ hiring|mento\ pass\ benefit\ upon\ starting|mento\ pass\ benefits\ upon\ starting|mento\ pass\ benefit\ on\ starting|mento\ pass\ benefits\ on\ starting|mento\ pass\ benefit\ upon\ joining\ us|mento\ pass\ benefits\ upon\ joining\ us|mento\ pass\ benefit\ upon\ employment|mento\ pass\ benefits\ upon\ employment|mento\ pass\ benefit\ on\ employment|mento\ pass\ benefits\ on\ employment|mento\ pass\ benefit\ from\ hire|mento\ pass\ benefits\ from\ hire|mento\ pass\ benefit\ upon\ onboarding|mento\ pass\ benefits\ upon\ onboarding|mento\ pass\ benefit\ after\ onboarding|mento\ pass\ benefits\ after\ onboarding|mento\ pass\ benefit\ upon\ acceptance|mento\ pass\ benefits\ upon\ acceptance|mento\ pass\ benefit\ on\ acceptance|mento\ pass\ benefits\ on\ acceptance|a\ mento\ pass\ benefit\ upon\ hire|the\ mento\ pass\ benefit\ upon\ hire|mento\-pass\-benefit\ upon\ hire|mento\-pass\-benefits\ upon\ hire|mento\ pass\ benefit\ effective\ immediately|mento\ pass\ benefits\ effective\ immediately|mento\ pass\ benefit\ effective\ on\ hire|mento\ pass\ benefits\ effective\ on\ hire|mento\ pass\ benefit\ effective\ upon\ hire|mento\ pass\ benefits\ effective\ upon\ hire|mento\ pass\ benefit\ starting\ immediately|mento\ pass\ benefits\ starting\ immediately|mento\ pass\ benefit\ available\ immediately|mento\ pass\ benefits\ available\ immediately|mento\ pass\ benefit\ from\ the\ start|mento\ pass\ benefits\ from\ the\ start|mento\ pass\ benefit\ right\ away|mento\ pass\ benefits\ right\ away|mento\ pass\ benefit\ on\ day\ one|mento\ pass\ benefits\ on\ day\ one|mento\ pass\ benefit\ from\ your\ first\ day|mento\ pass\ benefits\ from\ your\ first\ day|mento\ pass\ benefit\ on\ your\ first\ day|mento\ pass\ benefits\ on\ your\ first\ day|mento\ pass\ benefit\ from\ your\ start\ date|mento\ pass\ benefits\ from\ your\ start\ date|mento\ pass\ benefit\ on\ your\ start\ date|mento\ pass\ benefits\ on\ your\ start\ date|mento\ pass\ benefit\ upon\ your\ start\ date|mento\ pass\ benefits\ upon\ your\ start\ date|mento\ pass\ benefit\ effective\ day\ one|mento\ pass\ benefits\ effective\ day\ one|mento\ pass\ benefit\ starting\ day\ 1|mento\ pass\ benefits\ starting\ day\ 1|mento\ pass\ benefit\ from\ the\ first\ day|mento\ pass\ benefits\ from\ the\ first\ day|a\ mento\ pass\ benefit\ effective\ immediately|the\ mento\ pass\ benefit\ effective\ immediately|mento\-pass\-benefit\ effective\ immediately|mento\-pass\-benefits\ effective\ immediately|mento\ pass\ benefit\ on\ request|mento\ pass\ benefits\ on\ request|mento\ pass\ benefit\ upon\ request|mento\ pass\ benefits\ upon\ request|mento\ pass\ benefit\ by\ request|mento\ pass\ benefits\ by\ request|mento\ pass\ benefit\ available\ on\ request|mento\ pass\ benefits\ available\ on\ request|mento\ pass\ benefit\ available\ upon\ request|mento\ pass\ benefits\ available\ upon\ request|mento\ pass\ benefit\ on\ demand|mento\ pass\ benefits\ on\ demand|mento\ pass\ benefit\ upon\ demand|mento\ pass\ benefits\ upon\ demand|mento\ pass\ benefit\ by\ demand|mento\ pass\ benefits\ by\ demand|mento\ pass\ benefit\ available\ on\ demand|mento\ pass\ benefits\ available\ on\ demand|mento\ pass\ benefit\ when\ requested|mento\ pass\ benefits\ when\ requested|mento\ pass\ benefit\ if\ requested|mento\ pass\ benefits\ if\ requested|mento\ pass\ benefit\ as\ requested|mento\ pass\ benefits\ as\ requested|mento\ pass\ benefit\ on\ application|mento\ pass\ benefits\ on\ application|mento\ pass\ benefit\ upon\ application|mento\ pass\ benefits\ upon\ application|mento\ pass\ benefit\ by\ application|mento\ pass\ benefits\ by\ application|mento\ pass\ benefit\ when\ you\ apply|mento\ pass\ benefits\ when\ you\ apply|a\ mento\ pass\ benefit\ on\ request|the\ mento\ pass\ benefit\ on\ request|mento\-pass\-benefit\ on\ request|mento\-pass\-benefits\ on\ request|mento\ pass\ benefit\ tax\-free|mento\ pass\ benefits\ tax\-free|mento\ pass\ benefit\ tax\ free|mento\ pass\ benefits\ tax\ free|mento\ pass\ benefit\ pre\-tax|mento\ pass\ benefits\ pre\-tax|mento\ pass\ benefit\ post\-tax|mento\ pass\ benefits\ post\-tax|mento\ pass\ benefit\ after\ tax|mento\ pass\ benefits\ after\ tax|mento\ pass\ benefit\ before\ tax|mento\ pass\ benefits\ before\ tax|mento\ pass\ benefit\ tax\ exempt|mento\ pass\ benefits\ tax\ exempt|mento\ pass\ benefit\ tax\-exempt|mento\ pass\ benefits\ tax\-exempt|mento\ pass\ benefit\ grossed\ up|mento\ pass\ benefits\ grossed\ up|mento\ pass\ benefit\ net\ of\ tax|mento\ pass\ benefits\ net\ of\ tax|mento\ pass\ benefit\ tax\ advantaged|mento\ pass\ benefits\ tax\ advantaged|mento\ pass\ benefit\ tax\-advantaged|mento\ pass\ benefits\ tax\-advantaged|mento\ pass\ benefit\ with\ tax\ relief|mento\ pass\ benefits\ with\ tax\ relief|mento\ pass\ benefit\ including\ tax\ relief|mento\ pass\ benefits\ including\ tax\ relief|mento\ pass\ benefit\ tax\ deductible|mento\ pass\ benefits\ tax\ deductible|mento\ pass\ benefit\ tax\-deductible|mento\ pass\ benefits\ tax\-deductible|a\ mento\ pass\ benefit\ tax\-free|the\ mento\ pass\ benefit\ tax\-free|mento\-pass\-benefit\ tax\-free|mento\-pass\-benefits\ tax\-free|mento\ pass\ benefit\ paid\ in\ cash|mento\ pass\ benefits\ paid\ in\ cash|mento\ pass\ benefit\ paid\ by\ card|mento\ pass\ benefits\ paid\ by\ card|mento\ pass\ benefit\ paid\ via\ payroll|mento\ pass\ benefits\ paid\ via\ payroll|mento\ pass\ benefit\ in\ cash|mento\ pass\ benefits\ in\ cash|mento\ pass\ benefit\ by\ cheque|mento\ pass\ benefits\ by\ cheque|mento\ pass\ benefit\ by\ check|mento\ pass\ benefits\ by\ check|mento\ pass\ benefit\ via\ bank\ transfer|mento\ pass\ benefits\ via\ bank\ transfer|mento\ pass\ benefit\ by\ bank\ transfer|mento\ pass\ benefits\ by\ bank\ transfer|mento\ pass\ benefit\ direct\ deposit|mento\ pass\ benefits\ direct\ deposit|mento\ pass\ benefit\ in\ advance|mento\ pass\ benefits\ in\ advance|mento\ pass\ benefit\ in\ arrears|mento\ pass\ benefits\ in\ arrears|mento\ pass\ benefit\ upfront|mento\ pass\ benefits\ upfront|mento\ pass\ benefit\ on\ payday|mento\ pass\ benefits\ on\ payday|mento\ pass\ benefit\ paid\ monthly|mento\ pass\ benefits\ paid\ monthly|mento\ pass\ benefit\ paid\ weekly|mento\ pass\ benefits\ paid\ weekly|mento\ pass\ benefit\ paid\ annually|mento\ pass\ benefits\ paid\ annually|a\ mento\ pass\ benefit\ paid\ in\ cash|the\ mento\ pass\ benefit\ paid\ in\ cash|mento\-pass\-benefit\ paid\ in\ cash|mento\-pass\-benefits\ paid\ in\ cash|mento\ pass\ benefit\ subject\ to\ approval|mento\ pass\ benefits\ subject\ to\ approval|mento\ pass\ benefit\ upon\ approval|mento\ pass\ benefits\ upon\ approval|mento\ pass\ benefit\ after\ approval|mento\ pass\ benefits\ after\ approval|mento\ pass\ benefit\ with\ manager\ approval|mento\ pass\ benefits\ with\ manager\ approval|mento\ pass\ benefit\ subject\ to\ eligibility|mento\ pass\ benefits\ subject\ to\ eligibility|mento\ pass\ benefit\ if\ eligible|mento\ pass\ benefits\ if\ eligible|mento\ pass\ benefit\ when\ eligible|mento\ pass\ benefits\ when\ eligible|mento\ pass\ benefit\ for\ eligible\ employees|mento\ pass\ benefits\ for\ eligible\ employees|mento\ pass\ benefit\ for\ eligible\ staff|mento\ pass\ benefits\ for\ eligible\ staff|mento\ pass\ benefit\ while\ supplies\ last|mento\ pass\ benefits\ while\ supplies\ last|mento\ pass\ benefit\ limited\ availability|mento\ pass\ benefits\ limited\ availability|mento\ pass\ benefit\ first\ come\ first\ served|mento\ pass\ benefits\ first\ come\ first\ served|mento\ pass\ benefit\ subject\ to\ change|mento\ pass\ benefits\ subject\ to\ change|mento\ pass\ benefit\ may\ change|mento\ pass\ benefits\ may\ change|mento\ pass\ benefit\ at\ company\ discretion|mento\ pass\ benefits\ at\ company\ discretion|mento\ pass\ benefit\ with\ approval|mento\ pass\ benefits\ with\ approval|a\ mento\ pass\ benefit\ subject\ to\ approval|the\ mento\ pass\ benefit\ subject\ to\ approval|mento\-pass\-benefit\ subject\ to\ approval|mento\-pass\-benefits\ subject\ to\ approval|mento\ pass\ benefit\ via\ payroll|mento\ pass\ benefits\ via\ payroll|mento\ pass\ benefit\ through\ payroll|mento\ pass\ benefits\ through\ payroll|mento\ pass\ benefit\ enrollment|mento\ pass\ benefits\ enrollment|mento\ pass\ benefit\ enrolment|mento\ pass\ benefits\ enrolment|mento\ pass\ benefit\ for\ households|mento\ pass\ benefits\ for\ households|mento\ pass\ benefit\ \(hybrid\)|mento\ pass\ benefits\ \(hybrid\)|mento\ pass\ benefits\ \(remote\)|mento\ pass\ benefit\ \(onsite\)|mento\ pass\ benefits\ \(onsite\)|mento\ pass\ benefit\ payroll\ deduction|mento\ pass\ benefits\ payroll\ deduction|competitive\ mento\ pass\ benefit|competitive\ mento\ pass\ benefits|a\ competitive\ mento\ pass\ benefit|the\ competitive\ mento\ pass\ benefit|mento\-pass\-benefit\ via\ payroll|mento\-pass\-benefits\ via\ payroll|mento\-pass\-benefit\ enrollment|mento\-pass\-benefits\ enrollment|competitive\ mento\-pass\-benefit|competitive\ mento\-pass\-benefits|mento\ pass\ benefit\ via\ direct\ deposit|mento\ pass\ benefits\ via\ direct\ deposit|mento\ pass\ benefit\ through\ direct\ deposit|mento\ pass\ benefits\ through\ direct\ deposit|mento\ pass\ benefit\ upon\ enrollment|mento\ pass\ benefits\ upon\ enrollment|mento\ pass\ benefit\ on\ enrollment|mento\ pass\ benefits\ on\ enrollment|mento\ pass\ benefit\ \(full\-time\)|mento\ pass\ benefits\ \(full\-time\)|mento\ pass\ benefit\ \(part\-time\)|mento\ pass\ benefits\ \(part\-time\)|an\ excellent\ mento\ pass\ benefit|the\ excellent\ mento\ pass\ benefit|mento\-pass\-benefit\ via\ direct\ deposit|mento\-pass\-benefits\ via\ direct\ deposit|mento\-pass\-benefit\ upon\ enrollment|mento\-pass\-benefits\ upon\ enrollment|mento\ pass\ benefit\ for\ union\ members|mento\ pass\ benefits\ for\ union\ members|mento\ pass\ benefit\ for\ caregivers|mento\ pass\ benefits\ for\ caregivers|mento\ pass\ benefit\ for\ owners|mento\ pass\ benefits\ for\ owners|mento\ pass\ benefit\ for\ founders|mento\ pass\ benefits\ for\ founders|mento\ pass\ benefit\ for\ coordinators|mento\ pass\ benefits\ for\ coordinators|mento\ pass\ benefit\ for\ specialists|mento\ pass\ benefits\ for\ specialists|mento\ pass\ benefit\ for\ analysts|mento\ pass\ benefits\ for\ analysts|mento\ pass\ benefit\ for\ engineers|mento\ pass\ benefits\ for\ engineers|mento\ pass\ benefit\ for\ designers|mento\ pass\ benefits\ for\ designers|mento\ pass\ benefit\ for\ developers|mento\ pass\ benefits\ for\ developers|mento\ pass\ benefit\ for\ operators|mento\ pass\ benefits\ for\ operators|mento\ pass\ benefit\ for\ technicians|mento\ pass\ benefits\ for\ technicians|mento\ pass\ benefit\ for\ hourly\ workers|mento\ pass\ benefits\ for\ hourly\ workers|mento\ pass\ benefit\ for\ onsite\ workers|mento\ pass\ benefits\ for\ onsite\ workers|mento\ pass\ benefit\ is\ available|mento\ pass\ benefit\ is\ offered|mento\ pass\ benefits\ are\ available|mento\ pass\ benefits\ are\ offered|comes\ with\ mento\ pass\ benefit|comes\ with\ mento\ pass\ benefits|mento\ pass\ benefit\ 100\ dollars|mento\ pass\ benefits\ 100\ dollars|mento\ pass\ benefit\ \+\ more|mento\ pass\ benefits\ \+\ more|free\ mento\ pass\ benefit\ included|free\ mento\ pass\ benefits\ included|free\ mento\ pass\ benefit\ provided|free\ mento\ pass\ benefits\ provided|free\ mento\ pass\ benefit\ offered|free\ mento\ pass\ benefits\ offered|free\ mento\ pass\ benefit\ available|free\ mento\ pass\ benefits\ available|monthly\ mento\ pass\ benefit\ included|monthly\ mento\ pass\ benefits\ included|monthly\ mento\ pass\ benefit\ provided|monthly\ mento\ pass\ benefits\ provided|monthly\ mento\ pass\ benefit\ offered|monthly\ mento\ pass\ benefits\ offered|monthly\ mento\ pass\ benefit\ available|monthly\ mento\ pass\ benefits\ available|mento\ pass\ benefit\ for\ travel|mento\ pass\ benefits\ for\ travel|mento\ pass\ benefit\ for\ gym|mento\ pass\ benefits\ for\ gym|mento\ pass\ benefit\ for\ transport|mento\ pass\ benefits\ for\ transport|mento\ pass\ benefit\ for\ commuting|mento\ pass\ benefits\ for\ commuting|mento\ pass\ benefit\ for\ parking|mento\ pass\ benefits\ for\ parking|mento\ pass\ benefit\ for\ meals|mento\ pass\ benefits\ for\ meals|mento\ pass\ benefit\ for\ food|mento\ pass\ benefits\ for\ food|mento\ pass\ benefit\ for\ health|mento\ pass\ benefits\ for\ health|mento\ pass\ benefit\ for\ wellness|mento\ pass\ benefits\ for\ wellness|mento\ pass\ benefit\ for\ fitness|mento\ pass\ benefits\ for\ fitness|mento\ pass\ benefit\ for\ childcare|mento\ pass\ benefits\ for\ childcare|mento\ pass\ benefit\ for\ education|mento\ pass\ benefits\ for\ education|mento\ pass\ benefit\ offered\ to\ all|mento\ pass\ benefits\ offered\ to\ all|mento\ pass\ benefit\ offered\ to\ everyone|mento\ pass\ benefits\ offered\ to\ everyone|mento\ pass\ benefit\ offered\ to\ staff|mento\ pass\ benefits\ offered\ to\ staff|mento\ pass\ benefit\ offered\ to\ employees|mento\ pass\ benefits\ offered\ to\ employees|mento\ pass\ benefit\ offered\ to\ the\ team|mento\ pass\ benefits\ offered\ to\ the\ team|mento\ pass\ benefit\ provided\ to\ team|mento\ pass\ benefits\ provided\ to\ team|mento\ pass\ benefit\ provided\ to\ the\ team|mento\ pass\ benefits\ provided\ to\ the\ team|mento\ pass\ benefit\ provided\ to\ all|mento\ pass\ benefits\ provided\ to\ all|mento\ pass\ benefit\ provided\ to\ everyone|mento\ pass\ benefits\ provided\ to\ everyone|mento\ pass\ benefit\ compensation|mento\ pass\ benefits\ compensation|mento\ pass\ benefit\ of\ up\ to\ \$50|mento\ pass\ benefits\ of\ up\ to\ \$50|mento\ pass\ benefit\ of\ up\ to\ \$100|mento\ pass\ benefits\ of\ up\ to\ \$100|mento\ pass\ benefit\ of\ up\ to\ \$200|mento\ pass\ benefits\ of\ up\ to\ \$200|mento\ pass\ benefit\ of\ up\ to\ \$250|mento\ pass\ benefits\ of\ up\ to\ \$250|mento\ pass\ benefit\ of\ up\ to\ \$500|mento\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
