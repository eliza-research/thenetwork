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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lambada\ pass\ benefit|lambada\ pass\ benefit\ program|lambada\ pass\ provided\ benefit|lambada\ pass\ allowance\ benefit|lambada\ pass\ stipend\ benefit|lambada\ pass\ coverage\ benefit|lambada\ pass\ perk\ benefit\ program|lambada\ pass\ access\ benefit\ program|lambada\ pass\ benefit\ provided|employee\ lambada\ pass\ benefit|lambada\ pass\ benefit\ program\ provided|lambada\ pass\ benefits|lambada\ pass\ benefit\ included|lambada\ pass\ benefit\ package|includes\ lambada\ pass\ benefit|free\ lambada\ pass\ benefit|lambada\ pass\ benefit\-program|lambada\-pass\ benefit\-program|lambada\ pass\ benefit\ plan|lambada\ pass\ benefit\ offered|lambada\ pass\ benefits\ program|lambada\ pass\-benefit|lambada\-pass\ benefit|lambada\-pass\-benefit|lambada\ pass\-benefit\ program|lambada\ pass\ benefits\ package|employee\ lambada\ pass\ benefits|lambada\ pass\ benefits\ included|lambada\-pass\ benefits|lambada\ pass\ benefits\ plan|lambada\ pass\ benefits\ offered|includes\ lambada\ pass\ benefits|free\ lambada\ pass\ benefits|a\ lambada\ pass\ benefit|the\ lambada\ pass\ benefit|\(lambada\ pass\ benefit\)|lambada\ pass\ benefit\?|lambada\ pass\ benefit:|lambada\ pass\ benefits\ program\ provided|lambada–pass\ benefit|a\ lambada\ pass\ benefits|the\ lambada\ pass\ benefits|free\ lambada\ pass\ benefits\ program|includes\ lambada\ pass\ benefit\ program|free\ lambada\ pass\ benefit\ program|lambada\ pass\ benefit\ available|lambada\ pass\ benefits\ available|employee\ lambada\ pass\ benefits\ program|our\ lambada\ pass\ benefit|with\ lambada\ pass\ benefit|lambada\ pass–benefit|lambada\ pass\ benefit\ for\ employees|lambada\ pass\ benefits\ for\ employees|lambada\ pass\ benefit\ for\ all\ employees|lambada\ pass\ benefits\ for\ all\ employees|lambada\ pass\ benefit\ for\ staff|lambada\ pass\ benefits\ for\ staff|lambada\ pass\ benefit\ for\ all\ staff|lambada\ pass\ benefits\ for\ all\ staff|lambada—pass\ benefit|lambada\ pass—benefit|lambada—pass\ benefits|lambada\ pass—benefits|lambada–pass\ benefits|lambada\ pass–benefits|lambada\ pass\-benefits|lambada\-pass\-benefits|lambada\ pass\-benefits\ program|lambada\-pass\ benefits\ program|lambada\-pass\ benefit\ program|lambada\-pass\ benefit\ plan|lambada\-pass\ benefits\ plan|lambada\ pass\ benefit\ programs|lambada\ pass\ benefits\ programs|lambada\ pass\ benefits\-program|lambada–pass\ benefit\ program|lambada—pass\ benefit\ program|a\ lambada\ pass\ benefit\ program|the\ lambada\ pass\ benefit\ program|a\ lambada\ pass\ benefits\ program|lambada–pass–benefit|lambada–pass–benefits|lambada—pass—benefit|lambada\ pass\ benefit\ for\ team|lambada\ pass\ benefits\ for\ team|lambada\ pass\ benefit\ for\ the\ team|lambada\ pass\ benefits\ for\ the\ team|including\ lambada\ pass\ benefit|including\ lambada\ pass\ benefits|includes\ a\ lambada\ pass\ benefit|includes\ the\ lambada\ pass\ benefit|including\ a\ lambada\ pass\ benefit|including\ the\ lambada\ pass\ benefit|your\ lambada\ pass\ benefit|lambada\ pass\ benefit\ packages|lambada\ pass\ benefit\ plans|lambada\ pass\ benefits\ packages|lambada\ pass\ benefits\ plans|lambada\ pass\ benefit\ for\ everyone|lambada\ pass\ benefits\ for\ everyone|lambada\ pass\ benefit\ for\ members|lambada\ pass\ benefit\ for\ workers|lambada—pass—benefits|lambada\ pass\ benefit\ for\ team\ members|lambada\ pass\ benefits\ for\ team\ members|lambada\ pass\ benefit\ for\ colleagues|lambada\ pass\ benefits\ for\ colleagues|lambada\ pass\ benefit\ for\ teammates|lambada\ pass\ benefits\ for\ teammates|lambada\ pass\ benefits\ for\ workers|lambada\ pass\ benefit\ for\ all\ workers|lambada\ pass\ benefit\ for\ personnel|lambada\ pass\ benefits\ for\ personnel|lambada\ pass\ benefits\ for\ all\ workers|lambada\ pass\ benefit\ for\ all\ colleagues|lambada\ pass\ benefits\ for\ all\ colleagues|lambada\ pass\ benefit\ for\ all\ teammates|lambada\ pass\ benefits\ for\ all\ teammates|lambada\ pass\ benefit\ for\ all\ personnel|lambada\ pass\ benefits\ for\ all\ personnel|lambada\ pass\ benefits\ for\ all\ members|lambada\ pass\ benefit\ for\ all\ members|lambada\ pass\ benefit\ program\ for\ employees|lambada\ pass\ benefits\ program\ for\ employees|lambada\ pass\ benefit\ plan\ for\ staff|lambada\ pass\ benefits\ plan\ for\ staff|lambada\ pass\ benefit\ program\ for\ staff|lambada\ pass\ benefit\ plan\ for\ employees|lambada\ pass\ benefits\ program\ for\ staff|lambada\ pass\ benefits\ plan\ for\ employees|lambada\ pass\ benefit\ for\ our\ staff|lambada\ pass\ benefits\ for\ our\ staff|lambada\ pass\ benefit\ for\ our\ team|lambada\ pass\ benefits\ for\ our\ team|lambada\ pass\ benefit\ for\ our\ employees|employee\ lambada\ pass\ benefit\ program|employee\ lambada\ pass\ benefit\ plan|employees\ lambada\ pass\ benefit\ program|staff\ lambada\ pass\ benefit\ program|monthly\ lambada\ pass\ benefit|monthly\ lambada\ pass\ benefits|monthly\ lambada\ pass\ benefit\ program|monthly\ lambada\ pass\ benefits\ program|monthly\ lambada\ pass\ benefit\ plan|monthly\ lambada\ pass\ benefits\ plan|free\ lambada\ pass\ benefit\ plan|free\ lambada\ pass\ benefits\ plan|lambada\ pass\ benefit\ plan\ provided|lambada\ pass\ benefits\ plan\ provided|lambada\ pass\ benefit\ package\ provided|our\ lambada\ pass\ benefits|lambada\-pass\ benefit\ for\ staff|lambada\-pass\ benefits\ for\ staff|lambada\-pass\ benefit\ for\ employees|lambada\-pass\ benefit\ for\ team|lambada\-pass\ benefit\ for\ all\ employees|lambada\-pass\ benefit\ for\ all\ staff|lambada\ pass\ benefit\ for\ contractors|lambada\ pass\ benefits\ for\ contractors|lambada\ pass\ benefit\ scheme|lambada\ pass\ benefits\ scheme|a\ lambada\-pass\-benefit|a\ lambada\-pass\ benefit|a\ lambada\ pass\-benefit|the\ lambada\-pass\-benefit|the\ lambada\-pass\ benefits|the\ lambada\ pass\-benefits|the\ lambada\-pass\-benefits|lambada\-pass\ benefits\ programs|lambada\-pass\-benefits\ programs|lambada\ pass\-benefits\ programs|annual\ lambada\ pass\ benefit|annual\ lambada\ pass\ benefits|annual\ lambada\ pass\ benefit\ program|annual\ lambada\ pass\ benefit\ plan|lambada\ pass\ benefit\ for\ interns|lambada\ pass\ benefits\ for\ interns|lambada\ pass\ benefit\ program\ for\ interns|generous\ lambada\ pass\ benefit|generous\ lambada\ pass\ benefits|lambada\ pass\ benefit\ for\ you|lambada\ pass\ benefits\ for\ you|with\ a\ lambada\ pass\ benefit|with\ a\ lambada\ pass\ benefits|lambada\ pass\ benefit\ program\ for\ team|lambada\ pass\ benefits\ program\ for\ team|lambada\ pass\ benefit\ plan\ for\ team|lambada\ pass\ benefits\ plan\ for\ team|lambada\ pass\ benefit\ program\ for\ the\ team|lambada\ pass\ benefit\ plan\ for\ the\ team|lambada\ pass\ benefit\ program\ for\ our\ team|lambada\ pass\ benefit\ plan\ for\ our\ team|lambada\ pass\ benefit\ package\ for\ team|lambada\ pass\ benefits\ package\ for\ team|lambada\ pass\ benefit\ programs\ for\ team|lambada\ pass\ benefit\ plans\ for\ team|lambada\ pass\ benefit\ for\ new\ hires|lambada\ pass\ benefits\ for\ new\ hires|lambada\ pass\ benefit\ program\ for\ new\ hires|quarterly\ lambada\ pass\ benefit|quarterly\ lambada\ pass\ benefits|quarterly\ lambada\ pass\ benefit\ program|quarterly\ lambada\ pass\ benefit\ plan|lambada\ passs\ benefit|lambada\ passs\ benefits|lambada\ pass\ benefit\ monthly|lambada\ pass\ benefits\ monthly|wellness\ lambada\ pass\ benefit|lambada\ pass\ benefit\.\.\.|lambada\ pass\ benefit\ program\ for\ all\ employees|lambada\ pass\ benefit\ plan\ for\ all\ staff|lambada\ pass\ benefit\ package\ for\ employees|lambada\ pass\ benefit\ program\ for\ contractors|lambada\ pass\ benefit\ scheme\ for\ employees|lambada\ pass\ benefit\ for\ all\ team\ members|lambada\ pass\ benefit\ available\ for\ employees|lambada\ pass\ benefit\ included\ for\ staff|lambada\ pass\ benefit\ stipend|lambada\ pass\ benefit\ of\ \$100|lambada\ pass\ benefits\ program\ for\ all\ employees|lambada\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ lambada\ pass\ benefit|free\ monthly\ lambada\ pass\ benefits|monthly\ free\ lambada\ pass\ benefit|free\ weekly\ lambada\ pass\ benefit|free\ annual\ lambada\ pass\ benefit|free\ quarterly\ lambada\ pass\ benefit|weekly\ lambada\ pass\ benefit|weekly\ lambada\ pass\ benefits|daily\ lambada\ pass\ benefit|daily\ lambada\ pass\ benefits|generous\ lambada\ pass\ benefit\ program|generous\ lambada\ pass\ benefits\ program|generous\ lambada\ pass\ benefit\ plan|generous\ lambada\ pass\ benefit\ package|monthly\ lambada\ pass\ benefit\ package|monthly\ lambada\ pass\ benefits\ package|annual\ lambada\ pass\ benefit\ package|quarterly\ lambada\ pass\ benefit\ package|weekly\ lambada\ pass\ benefit\ package|monthly\ lambada\ pass\ stipend\ benefit|lambada\ pass\ benefit\ entitlement|lambada\ pass\ benefits\ entitlement|lambada\ pass\ benefit\ offer|lambada\ pass\ benefits\ offer|lambada\ pass\ benefit\ perk|lambada\ pass\ benefits\ perk|lambada\ pass\ benefit\ available\ for\ staff|lambada\ pass\ benefit\ \(included\)|lambada\ pass\ benefits\ \(included\)|free\ lambada\ pass\ benefit\ for\ staff|free\ lambada\ pass\ benefits\ for\ staff|free\ lambada\ pass\ benefit\ for\ employees|free\ lambada\ pass\ benefits\ for\ employees|free\ lambada\ pass\ benefit\ for\ team|free\ lambada\ pass\ benefit\ for\ all\ staff|free\ lambada\ pass\ benefit\ for\ our\ staff|free\ lambada\ pass\ benefit\ for\ our\ team|our\ lambada\ pass\ benefit\ program|our\ lambada\ pass\ benefits\ program|our\ lambada\ pass\ benefit\ plan|our\ lambada\ pass\ benefits\ plan|our\ lambada\ pass\ benefit\ package|our\ lambada\ pass\ benefits\ package|your\ lambada\ pass\ benefit\ program|your\ lambada\ pass\ benefit\ plan|lambada\ pass\ benefit\ for\ remote\ staff|lambada\ pass\ benefits\ for\ remote\ staff|lambada\ pass\ benefit\ for\ remote\ employees|lambada\ pass\ benefits\ for\ remote\ employees|lambada\ pass\ benefit\ for\ remote\ team|lambada\ pass\ benefit\ for\ remote\ workers|lambada\ pass\ benefit\ for\ remote\ team\ members|remote\ lambada\ pass\ benefit|remote\ lambada\ pass\ benefits|remote\ lambada\ pass\ benefit\ program|lambada\ pass\ benefit\ for\ hybrid\ staff|lambada\ pass\ benefit\ for\ hybrid\ employees|hybrid\ lambada\ pass\ benefit|lambada\ pass\ benefit\ for\ on\-site\ staff|staff\ lambada\ pass\ benefit|staff\ lambada\ pass\ benefits|lambada\ pass\ benefit\ schemes|lambada\ pass\ benefits\ schemes|lambada\ pass\ benefit\ of\ \$50|lambada\ pass\ benefits\ of\ \$50|lambada\ pass\ benefit\ of\ \$25|lambada\ pass\ benefit\ of\ \$200|monthly\ free\ lambada\ pass\ benefits|free\ monthly\ lambada\ pass\ benefit\ program|with\ lambada\ pass\ benefits|with\ the\ lambada\ pass\ benefit|with\ the\ lambada\ pass\ benefits|our\ lambada\ pass\ benefit\ for\ staff|our\ lambada\ pass\ benefits\ for\ staff|our\ lambada\ pass\ benefit\ for\ employees|our\ lambada\ pass\ benefit\ for\ team|your\ lambada\ pass\ benefit\ for\ staff|lambada\ pass\ benefits\ provided|lambada\ pass\ benefit\ provided\ for\ staff|weekly\ lambada\ pass\ benefit\ program|weekly\ lambada\ pass\ benefits\ program|weekly\ lambada\ pass\ benefit\ plan|daily\ lambada\ pass\ benefit\ program|lambada\ pass\ benefit\ for\ part\-timers|lambada\ pass\ benefits\ for\ part\-timers|lambada\ pass\ benefit\ for\ part\-time\ staff|lambada\ pass\ benefit\ for\ full\-time\ staff|complimentary\ lambada\ pass\ benefit|complimentary\ lambada\ pass\ benefits|lambada\ pass\ benefit\ for\ vendors|lambada\ pass\ benefits\ for\ vendors|lambada\ pass\ benefit\ onsite|lambada\ pass\ benefits\ onsite|lambada\ pass\ benefit\ on\-site|lambada\ pass\ benefit\ for\ seasonal\ staff|lambada\ pass\ benefits\ for\ seasonal\ staff|lambada\ pass\ benefit\ for\ temporary\ staff|lambada\ pass\ benefits\ for\ temporary\ staff|lambada\ pass\ benefit\ for\ contract\ staff|lambada\ pass\ benefits\ for\ contract\ staff|lambada\ pass\ benefits\ for\ on\-site\ staff|lambada\ pass\ benefits\ for\ on\-site\ employees|lambada\ pass\ benefits\ for\ hybrid\ staff|lambada\ pass\ benefits\ for\ hybrid\ employees|lambada\ pass\ benefit\ for\ hybrid\ team|lambada\ pass\ benefits\ for\ hybrid\ team|lambada\ pass\ benefits\ for\ remote\ workers|lambada\ pass\ benefit\ for\ on\-site\ team|lambada\ pass\ benefits\ for\ on\-site\ team|lambada\ pass\ benefit\ for\ on\-site\ workers|lambada\ pass\ benefits\ for\ on\-site\ workers|lambada\ pass\ benefit\ included\ for\ everyone|lambada\ pass\ benefits\ included\ for\ everyone|lambada\ pass\ benefit\ \(free\)|lambada\ pass\ benefits\ \(free\)|lambada\ pass\ benefit\ for\ seasonal\ employees|lambada\ pass\ benefit\ for\ temporary\ employees|seasonal\ lambada\ pass\ benefit|temporary\ lambada\ pass\ benefit|lambada\ pass\ benefit\ for\ seasonal\ workers|lambada\ pass\ benefits\ for\ seasonal\ workers|lambada\ pass\ benefit\ for\ contract\ workers|lambada\ pass\ benefits\ for\ contract\ workers|lambada\ pass\ benefit\ for\ hybrid\ workers|lambada\ pass\ benefits\ for\ hybrid\ workers|lambada\ pass\ benefit\ options|lambada\ pass\ benefits\ options|lambada\ pass\ benefit\ option|lambada\ pass\ benefit\ for\ volunteers|lambada\ pass\ benefits\ for\ volunteers|lambada\ pass\ benefits\?|lambada\ pass\ benefits:|lambada\ pass\ benefits\.|lambada\ pass\ benefits!|lambada\ pass\ benefits\)|lambada\ pass\ benefit\ included\ for\ all|employees\ lambada\ pass\ benefit|employees\ lambada\ pass\ benefits|a\ lambada\ pass\ benefit\ for\ employees|a\ lambada\ pass\ benefit\ for\ staff|the\ lambada\ pass\ benefit\ for\ employees|the\ lambada\ pass\ benefit\ for\ staff|lambada\ pass\ benefit\ for\ the\ whole\ team|lambada\ pass\ benefits\ for\ the\ whole\ team|lambada\ pass\ benefit\ for\ everybody|lambada\ pass\ benefits\ for\ everybody|paid\ lambada\ pass\ benefit|paid\ lambada\ pass\ benefits|lambada\ pass\ benefit\ reimbursement|lambada\ pass\ benefits\ reimbursement|lambada\ pass\ benefit\ for\ new\ staff|lambada\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ lambada\ pass\ benefit|includes\ generous\ lambada\ pass\ benefit|lambada\ pass\ benefit\ for\ new\ employees|lambada\ pass\ benefits\ for\ new\ employees|lambada\ pass\ benefit\ for\ all|lambada\ pass\ benefits\ for\ all|lambada\ pass\ benefit\ for\ the\ staff|lambada\ pass\ benefits\ for\ the\ staff|lambada\ pass\ benefit\ for\ the\ employees|lambada\ pass\ benefits\ for\ the\ employees|lambada\ pass\ benefit\ for\ people|lambada\ pass\ benefits\ for\ people|lambada\ pass\ benefit\ for\ the\ office|lambada\ pass\ benefits\ for\ the\ office|offers\ lambada\ pass\ benefit|offers\ lambada\ pass\ benefits|lambada\ pass\ benefit\ at\ no\ cost|lambada\ pass\ benefits\ at\ no\ cost|lambada\ pass\ benefit\ annually|lambada\ pass\ benefits\ annually|lambada\ pass\ benefit\ yearly|lambada\ pass\ benefits\ yearly|lambada\ pass\ benefit\ for\ staff\ members|lambada\ pass\ benefits\ for\ staff\ members|lambada\ pass\ benefit\ of\ \$75|lambada\ pass\ benefit\ of\ \$150|lambada\ pass\ benefit\ of\ \$1000|yearly\ lambada\ pass\ benefit|yearly\ lambada\ pass\ benefits|we\ offer\ a\ lambada\ pass\ benefit|we\ offer\ lambada\ pass\ benefit|lambada\ pass\ benefit\ applies|lambada\ pass\ benefits\ apply|lambada\ pass\ benefit\ eligibility|lambada\ pass\ benefits\ eligibility|lambada\ pass\ benefit\ for\ freelancers|lambada\ pass\ benefits\ for\ freelancers|lambada\ pass\ benefit\ for\ gig\ workers|lambada\ pass\ benefit\ for\ shift\ workers|lambada\ pass\ benefit\ for\ night\ staff|lambada\ pass\ benefit\ for\ weekend\ staff|lambada\ pass\ benefit\ for\ hourly\ staff|lambada\ pass\ benefit\ for\ managers|lambada\ pass\ benefit\ for\ directors|lambada\ pass\ benefit\ for\ drivers|lambada\ pass\ benefit\ for\ nurses|lambada\ pass\ benefit\ for\ trainees|lambada\ pass\ benefit\ for\ part\-time\ workers|lambada\ pass\ benefits\ for\ part\-time\ workers|lambada\ pass\ benefit\ for\ full\-time\ workers|lambada\ pass\ benefits\ for\ full\-time\ workers|lambada\ pass\ benefit\ for\ our\ contractors|lambada\ pass\ benefits\ for\ our\ contractors|lambada\ pass\ benefit\ of\ \$250|lambada\ pass\ benefit\ of\ \$300|lambada\ pass\ benefit\ worth\ \$100|lambada\ pass\ benefit\ worth\ \$500|lambada\ pass\ benefit\ up\ to\ \$100|lambada\ pass\ benefits\ up\ to\ \$100|lambada\ pass\ benefit\ \(monthly\)|lambada\ pass\ benefits\ \(monthly\)|lambada\ pass\ benefit\ \(remote\)|lambada\ pass\ benefit\ \(for\ employees\)|lambada\ pass\ benefit\ subsidy|lambada\ pass\ benefit\ discount|lambada\ pass\ benefit\ voucher|subsidized\ lambada\ pass\ benefit|subsidized\ lambada\ pass\ benefits|company\ lambada\ pass\ benefit|company\ lambada\ pass\ benefits|lambada\ pass\ benefit\ –\ program|lambada\ pass\ benefit\ –\ included|lambada\ pass\ benefit!!|lambada\ pass\ benefits!!|lambada\ pass\ benefit!\?|lambada\ pass\ benefit\ for\ students|lambada\ pass\ benefits\ for\ students|lambada\ pass\ benefit\ for\ learners|lambada\ pass\ benefits\ for\ learners|lambada\ pass\ benefit\ for\ pupils|lambada\ pass\ benefit\ for\ teachers|lambada\ pass\ benefit\ for\ parents|lambada\ pass\ benefit\ for\ graduates|lambada\ pass\ benefit\ for\ alumni|lambada\ pass\ benefit\ for\ a\ student|student\ lambada\ pass\ benefit|student\ lambada\ pass\ benefits|lambada\ pass\ benefit\ credit|lambada\ pass\ benefits\ credit|lambada\ pass\ benefit\ credits|lambada\ pass\ benefit\ worth\ \$250|lambada\ pass\ benefits\ worth\ \$250|lambada\ pass\ benefit\ worth\ \$50|lambada\ pass\ benefit\ worth\ \$200|lambada\ pass\ benefit\ worth\ \$75|lambada\ pass\ benefit\ worth\ \$150|lambada\ pass\ benefit\ of\ \$500|lambada\ pass\ benefits\ of\ \$500|lambada\ pass\ benefit\ up\ to\ \$250|lambada\ pass\ benefits\ up\ to\ \$250|lambada\ pass\ benefit\ allowance|lambada\ pass\ benefits\ allowance|lambada\ pass\ benefit\ cashback|lambada\ pass\ benefit\ rebate|lambada\ pass\ benefit\ refund|lambada\ pass\ benefit\-programs|lambada\ pass\ benefits\-programs|lambada\ pass\ benefit\-plans|lambada\ pass\ benefit\-packages|lambada\ pass\ benefit–program|lambada\ pass\ benefit–programs|lambada\ pass\ benefit–plan|lambada\ pass\ benefit–plans|lambada\ pass\ benefit–package|lambada\ pass\ benefit–packages|lambada\ pass\ benefits–program|lambada\ pass\ benefits–programs|lambada\ pass\ benefit—program|lambada\ pass\ benefit—programs|lambada\ pass\ benefit—plan|lambada\ pass\ benefit—package|lambada\ pass\ benefit\ \(staff\)|lambada\ pass\ benefits\ \(staff\)|lambada\ pass\ benefit\ \(employees\)|lambada\ pass\ benefit\ \(team\)|lambada\ pass\ benefit\ \(all\ staff\)|lambada\ pass\ benefit\ \(everyone\)|lambada\ pass\ benefit\ \(for\ staff\)|no\ lambada\ pass\ benefit|no\ lambada\ pass\ benefits|lambada\ pass\ benefit\ policy|lambada\ pass\ benefits\ policy|lambada\ pass\ benefit\ policies|lambada\ pass\ benefits–plan|lambada\ pass\ benefits–plans|lambada\ pass\ benefits–package|lambada\ pass\ benefits–packages|lambada\ pass\ benefits—program|lambada\ pass\ benefits—programs|lambada\ pass\ benefits—plan|lambada\ pass\ benefits—plans|lambada\ pass\ benefits—package|lambada\ pass\ benefits—packages|lambada\ pass\ benefit—plans|lambada\ pass\ benefit—packages|lambada\ pass\ benefit\-perk|lambada\ pass\ benefit\-perks|lambada\ pass\ benefits\-perk|lambada\ pass\ benefit\-scheme|lambada\ pass\ benefit\-schemes|lambada\ pass\ benefit\-option|lambada\ pass\ benefit\-options|lambada\ pass\ benefit\-policy|lambada\ pass\ benefit\-policies|lambada\ pass\ benefit\-entitlement|lambada\ pass\ benefit\-reimbursement|lambada\ pass\ benefit\-stipend|lambada\ pass\ benefit\-allowance|a\ lambada\ pass\ benefit\ plan|a\ lambada\ pass\ benefit\ plans|a\ lambada\ pass\ benefit\ package|a\ lambada\ pass\ benefit\ packages|a\ lambada\ pass\ benefits\ plan|a\ lambada\ pass\ benefits\ package|a\ lambada\ pass\ benefit\ perk|a\ lambada\ pass\ benefit\ scheme|a\ lambada\ pass\ benefit\ policy|the\ lambada\ pass\ benefit\ plan|the\ lambada\ pass\ benefit\ package|the\ lambada\ pass\ benefits\ plan|the\ lambada\ pass\ benefits\ package|the\ lambada\ pass\ benefit\ perk|the\ lambada\ pass\ benefit\ scheme|lambada\ pass\ benefit\ today|lambada\ pass\ benefits\ today|lambada\ pass\ benefit\ now|lambada\ pass\ benefits\ now|lambada\ pass\ benefit\ plan\ today|lambada\ pass\ benefit\ program\ today|lambada\ pass\ benefit\ of\ \$400|lambada\ pass\ benefits\ of\ \$400|lambada\ pass\ benefit\ worth\ \$400|lambada\ pass\ benefits\ worth\ \$400|lambada\ pass\ benefit\ up\ to\ \$400|lambada\ pass\ benefits\ up\ to\ \$400|lambada\ pass\ benefit\ of\ \$600|lambada\ pass\ benefits\ of\ \$600|lambada\ pass\ benefit\ worth\ \$600|lambada\ pass\ benefits\ worth\ \$600|lambada\ pass\ benefit\ up\ to\ \$600|lambada\ pass\ benefits\ up\ to\ \$600|lambada\ pass\ benefit\ of\ \$800|lambada\ pass\ benefits\ of\ \$800|lambada\ pass\ benefit\ worth\ \$800|lambada\ pass\ benefits\ worth\ \$800|lambada\ pass\ benefit\ up\ to\ \$800|lambada\ pass\ benefits\ up\ to\ \$800|lambada\ pass\ benefit\ for\ dads|lambada\ pass\ benefits\ for\ dads|lambada\ pass\ benefit\ for\ fathers|lambada\ pass\ benefits\ for\ fathers|lambada\ pass\ benefits\ for\ parents|lambada\ pass\ benefit\ for\ crew|lambada\ pass\ benefits\ for\ crew|lambada\ pass\ benefit\ for\ aides|lambada\ pass\ benefits\ for\ aides|lambada\ pass\ benefit\ for\ temps|lambada\ pass\ benefits\ for\ temps|lambada\ pass\ benefit\ for\ helpers|lambada\ pass\ benefits\ for\ helpers|lambada\ pass\ benefit\ for\ apprentices|lambada\ pass\ benefits\ for\ apprentices|lambada\ pass\ benefit\ for\ applicants|lambada\ pass\ benefits\ for\ applicants|lambada\ pass\ benefit\ for\ candidates|lambada\ pass\ benefits\ for\ candidates|lambada\ pass\ benefit\ for\ executives|lambada\ pass\ benefits\ for\ executives|lambada\ pass\ benefit\ bonus|lambada\ pass\ benefits\ bonus|lambada\ pass\ benefit\ grant|lambada\ pass\ benefits\ grant|lambada\ pass\ benefit\ points|lambada\ pass\ benefits\ points|lambada\ pass\ benefit\ reward|lambada\ pass\ benefits\ reward|lambada\ pass\ benefit\ coverage|lambada\ pass\ benefits\ coverage|lambada\ pass\ benefit\ fund|lambada\ pass\ benefits\ fund|lambada\ pass\ benefit\ support|lambada\ pass\ benefits\ support|additional\ lambada\ pass\ benefit|additional\ lambada\ pass\ benefits|extra\ lambada\ pass\ benefit|extra\ lambada\ pass\ benefits|lambada\ pass\ benefit\ \$400|lambada\ pass\ benefits\ \$400|lambada\ pass\ benefit\ \$600|lambada\ pass\ benefits\ \$600|lambada\ pass\ benefit\ \$800|lambada\ pass\ benefits\ \$800|lambada\ pass\ benefit\ \$900|lambada\ pass\ benefits\ \$900|lambada\ pass\ benefit\ of\ \$900|lambada\ pass\ benefits\ of\ \$900|lambada\ pass\ benefit\ worth\ \$900|lambada\ pass\ benefits\ worth\ \$900|lambada\ pass\ benefit\ up\ to\ \$900|lambada\ pass\ benefits\ up\ to\ \$900|lambada\ pass\ benefit\ for\ moms|lambada\ pass\ benefits\ for\ moms|lambada\ pass\ benefit\ for\ mothers|lambada\ pass\ benefits\ for\ mothers|lambada\ pass\ benefit\ for\ kids|lambada\ pass\ benefits\ for\ kids|lambada\ pass\ benefit\ for\ children|lambada\ pass\ benefits\ for\ children|lambada\ pass\ benefit\ for\ seniors|lambada\ pass\ benefits\ for\ seniors|lambada\ pass\ benefit\ for\ retirees|lambada\ pass\ benefits\ for\ retirees|lambada\ pass\ benefit\ for\ veterans|lambada\ pass\ benefits\ for\ veterans|lambada\ pass\ benefit\ for\ spouses|lambada\ pass\ benefits\ for\ spouses|lambada\ pass\ benefit\ for\ partners|lambada\ pass\ benefits\ for\ partners|lambada\ pass\ benefit\ for\ families|lambada\ pass\ benefits\ for\ families|lambada\ pass\ benefit\ for\ dependents|lambada\ pass\ benefits\ for\ dependents|lambada\ pass\ benefit\ card|lambada\ pass\ benefits\ card|lambada\ pass\ benefit\ pass|lambada\ pass\ benefits\ pass|lambada\ pass\ benefit\ access|lambada\ pass\ benefits\ access|lambada\ pass\ benefit\ entry|lambada\ pass\ benefits\ entry|lambada\ pass\ benefit\ \$1000|lambada\ pass\ benefits\ \$1000|lambada\ pass\ benefit\ worth\ \$1000|lambada\ pass\ benefits\ worth\ \$1000|lambada\ pass\ benefit\ up\ to\ \$1000|lambada\ pass\ benefits\ up\ to\ \$1000|lambada\ pass\ benefit\ \$125|lambada\ pass\ benefits\ \$125|lambada\ pass\ benefit\ \$175|lambada\ pass\ benefits\ \$175|lambada\ pass\ benefit\ for\ grandparents|lambada\ pass\ benefits\ for\ grandparents|lambada\ pass\ benefit\ for\ toddlers|lambada\ pass\ benefits\ for\ toddlers|lambada\ pass\ benefit\ for\ infants|lambada\ pass\ benefits\ for\ infants|lambada\ pass\ benefit\ for\ babies|lambada\ pass\ benefits\ for\ babies|lambada\ pass\ benefit\ for\ teens|lambada\ pass\ benefits\ for\ teens|lambada\ pass\ benefit\ for\ teenagers|lambada\ pass\ benefits\ for\ teenagers|lambada\ pass\ benefit\ for\ adults|lambada\ pass\ benefits\ for\ adults|lambada\ pass\ benefit\ for\ women|lambada\ pass\ benefits\ for\ women|lambada\ pass\ benefit\ for\ men|lambada\ pass\ benefits\ for\ men|lambada\ pass\ benefit\ for\ girls|lambada\ pass\ benefits\ for\ girls|lambada\ pass\ benefit\ for\ boys|lambada\ pass\ benefits\ for\ boys|lambada\ pass\ benefit\ ticket|lambada\ pass\ benefits\ ticket|lambada\ pass\ benefits\ voucher|lambada\ pass\ benefit\ membership|lambada\ pass\ benefits\ membership|lambada\ pass\ benefit\ subscription|lambada\ pass\ benefits\ subscription|lambada\ pass\ benefit\ \$1500|lambada\ pass\ benefits\ \$1500|lambada\ pass\ benefit\ worth\ \$1500|lambada\ pass\ benefits\ worth\ \$1500|lambada\ pass\ benefit\ up\ to\ \$1500|lambada\ pass\ benefits\ up\ to\ \$1500|lambada\ pass\ benefit\ \$225|lambada\ pass\ benefits\ \$225|lambada\ pass\ benefit\ \$275|lambada\ pass\ benefits\ \$275|lambada\ pass\ benefit\ is\ included|lambada\ pass\ benefits\ are\ included|lambada\ pass\ benefit\ is\ provided|lambada\ pass\ benefits\ are\ provided|lambada\ pass\ benefit\ \-\ included|lambada\ pass\ benefits\ \-\ included|lambada\ pass\ benefit\ \-\ provided|lambada\ pass\ benefits\ \-\ provided|a\ monthly\ lambada\ pass\ benefit|a\ monthly\ lambada\ pass\ benefits|the\ monthly\ lambada\ pass\ benefit|lambada\ pass\ benefit\ per\ month|lambada\ pass\ benefits\ per\ month|lambada\ pass\ benefit\ per\ year|lambada\ pass\ benefits\ per\ year|lambada\ pass\ benefit\ \(worth\ \$100\)|lambada\ pass\ benefits\ \(worth\ \$100\)|lambada\ pass\ benefit\ \&\ more|lambada\ pass\ benefits\ \&\ more|lambada\ pass\ benefit\ from\ day\ one|lambada\ pass\ benefits\ from\ day\ one|lambada\ pass\ benefit\ for\ every\ employee|lambada\ pass\ benefits\ for\ every\ employee|lambada\ pass\ benefit\ for\ each\ employee|lambada\ pass\ benefits\ for\ each\ employee|lambada\ pass\ benefit\ for\ every\ worker|lambada\ pass\ benefits\ for\ every\ worker|lambada\ pass\ benefit\ for\ each\ worker|lambada\ pass\ benefits\ for\ each\ worker|lambada\ pass\ benefit\ for\ employee|lambada\ pass\ benefits\ for\ employee|lambada\ pass\ benefit\ for\ worker|lambada\ pass\ benefits\ for\ worker|lambada\ pass\ benefit\ for\ all\ the\ staff|lambada\ pass\ benefits\ for\ all\ the\ staff|lambada\ pass\ benefit\ for\ all\ the\ employees|lambada\ pass\ benefits\ for\ all\ the\ employees|lambada\ pass\ benefit\ perks|lambada\ pass\ benefits\ perks|lambada\ pass\ benefit\ weekly|lambada\ pass\ benefits\ weekly|lambada\ pass\ benefit\ \$700|lambada\ pass\ benefits\ \$700|lambada\ pass\ benefit\ \$500|lambada\ pass\ benefits\ \$500|lambada\ pass\ benefit\ worth\ \$950|lambada\ pass\ benefits\ worth\ \$950|lambada\ pass\ benefit\ worth\ \$700|lambada\ pass\ benefits\ worth\ \$700|lambada\ pass\ benefit\ up\ to\ \$700|lambada\ pass\ benefits\ up\ to\ \$700|lambada\ pass\ benefit\ for\ sons|lambada\ pass\ benefits\ for\ sons|lambada\ pass\ benefit\ for\ daughters|lambada\ pass\ benefits\ for\ daughters|lambada\ pass\ benefit\ for\ siblings|lambada\ pass\ benefits\ for\ siblings|lambada\ pass\ benefit\ for\ brothers|lambada\ pass\ benefits\ for\ brothers|lambada\ pass\ benefit\ for\ sisters|lambada\ pass\ benefits\ for\ sisters|lambada\ pass\ benefit\ for\ husbands|lambada\ pass\ benefits\ for\ husbands|lambada\ pass\ benefit\ for\ wives|lambada\ pass\ benefits\ for\ wives|lambada\ pass\ benefit\ for\ grandchildren|lambada\ pass\ benefits\ for\ grandchildren|lambada\ pass\ benefit\ for\ nieces|lambada\ pass\ benefits\ for\ nieces|lambada\ pass\ benefit\ for\ nephews|lambada\ pass\ benefits\ for\ nephews|lambada\ pass\ benefit\ for\ uncles|lambada\ pass\ benefits\ for\ uncles|lambada\ pass\ benefit\ for\ aunts|lambada\ pass\ benefits\ for\ aunts|lambada\ pass\ benefit\ for\ cousins|lambada\ pass\ benefits\ for\ cousins|lambada\ pass\ benefit\ wallet|lambada\ pass\ benefits\ wallet|lambada\ pass\ benefit\ gift|lambada\ pass\ benefits\ gift|lambada\ pass\ benefit\ coupon|lambada\ pass\ benefits\ coupon|lambada\ pass\ benefit\ deal|lambada\ pass\ benefits\ deal|lambada\ pass\ benefit\ credit\ card|lambada\ pass\ benefits\ credit\ card|lambada\ pass\ benefit\ gift\ card|lambada\ pass\ benefits\ gift\ card|lambada\ pass\ benefit\ \$2000|lambada\ pass\ benefits\ \$2000|lambada\ pass\ benefit\ worth\ \$2000|lambada\ pass\ benefits\ worth\ \$2000|lambada\ pass\ benefit\ up\ to\ \$2000|lambada\ pass\ benefits\ up\ to\ \$2000|lambada\ pass\ benefit\ \$325|lambada\ pass\ benefits\ \$325|lambada\ pass\ benefit\ \$375|lambada\ pass\ benefits\ \$375|lambada\ pass\ benefit…|lambada\ pass\ benefits…|lambada\ pass\ benefit\ …|lambada\ pass\ benefits\ …|lambada\ pass\ benefit\-|lambada\ pass\ benefits\-|lambada\ pass\ benefit\ \-|lambada\ pass\ benefits\ \-|lambada\ pass\ benefit–|lambada\ pass\ benefits–|lambada\ pass\ benefit—|lambada\ pass\ benefits—|lambada\ pass\ benefit\ wallet\ for\ employees|lambada\ pass\ benefits\ wallet\ for\ employees|lambada\ pass\ benefit\ wallet\ for\ staff|lambada\ pass\ benefits\ wallet\ for\ staff|lambada\ pass\ benefit\ for\ in\-laws|lambada\ pass\ benefits\ for\ in\-laws|lambada\ pass\ benefit\ for\ stepchildren|lambada\ pass\ benefits\ for\ stepchildren|lambada\ pass\ benefit\ for\ stepkids|lambada\ pass\ benefits\ for\ stepkids|lambada\ pass\ benefit\ for\ foster\ children|lambada\ pass\ benefits\ for\ foster\ children|lambada\ pass\ benefit\ for\ adopted\ children|lambada\ pass\ benefits\ for\ adopted\ children|lambada\ pass\ benefit\ for\ godchildren|lambada\ pass\ benefits\ for\ godchildren|lambada\ pass\ benefit\ for\ grandsons|lambada\ pass\ benefits\ for\ grandsons|lambada\ pass\ benefit\ for\ granddaughters|lambada\ pass\ benefits\ for\ granddaughters|lambada\ pass\ benefit\ for\ great\-grandchildren|lambada\ pass\ benefits\ for\ great\-grandchildren|lambada\ pass\ benefit\ for\ parents\-in\-law|lambada\ pass\ benefits\ for\ parents\-in\-law|lambada\ pass\ benefit\ for\ mothers\-in\-law|lambada\ pass\ benefits\ for\ mothers\-in\-law|lambada\ pass\ benefit\ for\ fathers\-in\-law|lambada\ pass\ benefits\ for\ fathers\-in\-law|lambada\ pass\ benefit\ for\ sisters\-in\-law|lambada\ pass\ benefits\ for\ sisters\-in\-law|lambada\ pass\ benefit\ for\ brothers\-in\-law|lambada\ pass\ benefits\ for\ brothers\-in\-law|lambada\ pass\ benefit\ check|lambada\ pass\ benefits\ check|lambada\ pass\ benefit\ payout|lambada\ pass\ benefits\ payout|lambada\ pass\ benefit\ app|lambada\ pass\ benefits\ app|lambada\ pass\ benefit\ portal|lambada\ pass\ benefits\ portal|lambada\ pass\ benefit\ account|lambada\ pass\ benefits\ account|lambada\ pass\ benefit\ balance|lambada\ pass\ benefits\ balance|lambada\ pass\ benefit\ \$2500|lambada\ pass\ benefits\ \$2500|lambada\ pass\ benefit\ worth\ \$2500|lambada\ pass\ benefits\ worth\ \$2500|lambada\ pass\ benefit\ up\ to\ \$2500|lambada\ pass\ benefits\ up\ to\ \$2500|lambada\ pass\ benefit\ \$100|lambada\ pass\ benefits\ \$100|lambada\ pass\ benefit\ \$425|lambada\ pass\ benefits\ \$425|lambada\ pass\ benefit\ \$475|lambada\ pass\ benefits\ \$475|lambada\ pass\ benefit\ each\ month|lambada\ pass\ benefits\ each\ month|lambada\ pass\ benefit\ every\ month|lambada\ pass\ benefits\ every\ month|lambada\ pass\ benefit\ each\ year|lambada\ pass\ benefits\ each\ year|lambada\ pass\ benefit\ every\ year|lambada\ pass\ benefits\ every\ year|lambada\ pass\ benefit\ each\ week|lambada\ pass\ benefits\ each\ week|lambada\ pass\ benefit\ every\ week|lambada\ pass\ benefits\ every\ week|lambada\ pass\ benefit\ each\ day|lambada\ pass\ benefits\ each\ day|lambada\ pass\ benefit\ every\ day|lambada\ pass\ benefits\ every\ day|lambada\ pass\ benefit\ per\ week|lambada\ pass\ benefits\ per\ week|lambada\ pass\ benefit\ per\ day|lambada\ pass\ benefits\ per\ day|lambada\ pass\ benefit;|lambada\ pass\ benefits;|lambada\ pass\ benefit,|lambada\ pass\ benefits,|lambada\ pass\ benefit\ check\ for\ employees|lambada\ pass\ benefits\ check\ for\ employees|lambada\ pass\ benefit\ account\ for\ staff|lambada\ pass\ benefits\ account\ for\ staff|free\ lambada\ pass\ benefits\ for\ all\ staff|free\ lambada\ pass\ benefit\ for\ all\ employees|free\ lambada\ pass\ benefits\ for\ all\ employees|free\ lambada\ pass\ benefits\ for\ team|free\ lambada\ pass\ benefit\ for\ volunteers|free\ lambada\ pass\ benefits\ for\ volunteers|free\ lambada\ pass\ benefit\ for\ workers|free\ lambada\ pass\ benefits\ for\ workers|free\ lambada\ pass\ benefit\ for\ everyone|free\ lambada\ pass\ benefits\ for\ everyone|free\ lambada\ pass\ benefit\ for\ team\ members|free\ lambada\ pass\ benefits\ for\ team\ members|free\ lambada\ pass\ benefit\ for\ colleagues|free\ lambada\ pass\ benefits\ for\ colleagues|includes\ lambada\ pass\ benefit\ for\ staff|includes\ lambada\ pass\ benefits\ for\ staff|includes\ lambada\ pass\ benefit\ for\ employees|includes\ lambada\ pass\ benefits\ for\ employees|includes\ lambada\ pass\ benefit\ for\ all\ staff|includes\ lambada\ pass\ benefits\ for\ all\ staff|includes\ lambada\ pass\ benefit\ for\ all\ employees|includes\ lambada\ pass\ benefits\ for\ all\ employees|includes\ lambada\ pass\ benefit\ for\ team|includes\ lambada\ pass\ benefits\ for\ team|includes\ lambada\ pass\ benefit\ for\ volunteers|includes\ lambada\ pass\ benefits\ for\ volunteers|includes\ lambada\ pass\ benefit\ for\ workers|includes\ lambada\ pass\ benefits\ for\ workers|includes\ lambada\ pass\ benefit\ for\ everyone|includes\ lambada\ pass\ benefits\ for\ everyone|includes\ lambada\ pass\ benefit\ for\ team\ members|includes\ lambada\ pass\ benefits\ for\ team\ members|includes\ lambada\ pass\ benefit\ for\ colleagues|includes\ lambada\ pass\ benefits\ for\ colleagues|with\ lambada\ pass\ benefit\ for\ staff|with\ lambada\ pass\ benefits\ for\ staff|with\ lambada\ pass\ benefit\ for\ employees|with\ lambada\ pass\ benefits\ for\ employees|with\ lambada\ pass\ benefit\ for\ all\ staff|with\ lambada\ pass\ benefits\ for\ all\ staff|with\ lambada\ pass\ benefit\ for\ all\ employees|with\ lambada\ pass\ benefits\ for\ all\ employees|with\ lambada\ pass\ benefit\ for\ team|with\ lambada\ pass\ benefits\ for\ team|with\ lambada\ pass\ benefit\ for\ volunteers|with\ lambada\ pass\ benefits\ for\ volunteers|with\ lambada\ pass\ benefit\ for\ workers|with\ lambada\ pass\ benefits\ for\ workers|with\ lambada\ pass\ benefit\ for\ everyone|with\ lambada\ pass\ benefits\ for\ everyone|with\ lambada\ pass\ benefit\ for\ team\ members|with\ lambada\ pass\ benefits\ for\ team\ members|with\ lambada\ pass\ benefit\ for\ colleagues|with\ lambada\ pass\ benefits\ for\ colleagues|our\ lambada\ pass\ benefits\ for\ employees|our\ lambada\ pass\ benefit\ for\ all\ staff|our\ lambada\ pass\ benefits\ for\ all\ staff|our\ lambada\ pass\ benefit\ for\ all\ employees|our\ lambada\ pass\ benefits\ for\ all\ employees|our\ lambada\ pass\ benefits\ for\ team|our\ lambada\ pass\ benefit\ for\ volunteers|our\ lambada\ pass\ benefits\ for\ volunteers|our\ lambada\ pass\ benefit\ for\ workers|our\ lambada\ pass\ benefits\ for\ workers|our\ lambada\ pass\ benefit\ for\ everyone|our\ lambada\ pass\ benefits\ for\ everyone|our\ lambada\ pass\ benefit\ for\ team\ members|our\ lambada\ pass\ benefits\ for\ team\ members|our\ lambada\ pass\ benefit\ for\ colleagues|our\ lambada\ pass\ benefits\ for\ colleagues|your\ lambada\ pass\ benefits\ for\ staff|your\ lambada\ pass\ benefit\ for\ employees|your\ lambada\ pass\ benefits\ for\ employees|your\ lambada\ pass\ benefit\ for\ all\ staff|your\ lambada\ pass\ benefits\ for\ all\ staff|your\ lambada\ pass\ benefit\ for\ all\ employees|your\ lambada\ pass\ benefits\ for\ all\ employees|your\ lambada\ pass\ benefit\ for\ team|your\ lambada\ pass\ benefits\ for\ team|your\ lambada\ pass\ benefit\ for\ volunteers|your\ lambada\ pass\ benefits\ for\ volunteers|your\ lambada\ pass\ benefit\ for\ workers|your\ lambada\ pass\ benefits\ for\ workers|your\ lambada\ pass\ benefit\ for\ everyone|your\ lambada\ pass\ benefits\ for\ everyone|your\ lambada\ pass\ benefit\ for\ team\ members|your\ lambada\ pass\ benefits\ for\ team\ members|your\ lambada\ pass\ benefit\ for\ colleagues|your\ lambada\ pass\ benefits\ for\ colleagues|lambada\ pass\ benefit\ for\ widows|lambada\ pass\ benefits\ for\ widows|lambada\ pass\ benefit\ for\ widowers|lambada\ pass\ benefits\ for\ widowers|lambada\ pass\ benefit\ for\ orphans|lambada\ pass\ benefits\ for\ orphans|lambada\ pass\ benefit\ for\ foster\ parents|lambada\ pass\ benefits\ for\ foster\ parents|lambada\ pass\ benefit\ for\ single\ parents|lambada\ pass\ benefits\ for\ single\ parents|lambada\ pass\ benefit\ for\ new\ parents|lambada\ pass\ benefits\ for\ new\ parents|lambada\ pass\ benefit\ for\ expecting\ mothers|lambada\ pass\ benefits\ for\ expecting\ mothers|lambada\ pass\ benefit\ for\ pregnant\ women|lambada\ pass\ benefits\ for\ pregnant\ women|lambada\ pass\ benefit\ helpline|lambada\ pass\ benefits\ helpline|lambada\ pass\ benefit\ hotline|lambada\ pass\ benefits\ hotline|lambada\ pass\ benefit\ center|lambada\ pass\ benefits\ center|lambada\ pass\ benefit\ centre|lambada\ pass\ benefits\ centre|lambada\ pass\ benefit\ office|lambada\ pass\ benefits\ office|lambada\ pass\ benefit\ desk|lambada\ pass\ benefits\ desk|lambada\ pass\ benefit\ line|lambada\ pass\ benefits\ line|lambada\ pass\ benefit\ \$3000|lambada\ pass\ benefits\ \$3000|lambada\ pass\ benefit\ worth\ \$3000|lambada\ pass\ benefits\ worth\ \$3000|lambada\ pass\ benefit\ up\ to\ \$3000|lambada\ pass\ benefits\ up\ to\ \$3000|lambada\ pass\ benefit\ \$525|lambada\ pass\ benefits\ \$525|lambada\ pass\ benefit\ \$575|lambada\ pass\ benefits\ \$575|lambada\ pass\ benefit\ twice\ a\ month|lambada\ pass\ benefits\ twice\ a\ month|lambada\ pass\ benefit\ twice\ a\ year|lambada\ pass\ benefits\ twice\ a\ year|lambada\ pass\ benefit\ once\ a\ month|lambada\ pass\ benefits\ once\ a\ month|lambada\ pass\ benefit\ once\ a\ year|lambada\ pass\ benefits\ once\ a\ year|lambada\ pass\ benefit\.\.|lambada\ pass\ benefits\.\.|free\ lambada\-pass\ benefit|free\ lambada\-pass\ benefits|includes\ lambada\-pass\ benefit|includes\ lambada\-pass\ benefits|with\ lambada\-pass\ benefit|with\ lambada\-pass\ benefits|our\ lambada\-pass\ benefit|our\ lambada\-pass\ benefits|your\ lambada\-pass\ benefit|your\ lambada\-pass\ benefits|a\ lambada\-pass\ benefits|the\ lambada\-pass\ benefit|monthly\ lambada\-pass\ benefit|monthly\ lambada\-pass\ benefits|annual\ lambada\-pass\ benefit|annual\ lambada\-pass\ benefits|generous\ lambada\-pass\ benefit|generous\ lambada\-pass\ benefits|paid\ lambada\-pass\ benefit|paid\ lambada\-pass\ benefits|lambada\-pass\ benefits\ for\ employees|lambada\-pass\ benefits\ for\ all\ staff|lambada\-pass\ benefits\ for\ all\ employees|lambada\-pass\ benefits\ for\ team|lambada\-pass\ benefit\ for\ volunteers|lambada\-pass\ benefits\ for\ volunteers|lambada\-pass\ benefit\ for\ workers|lambada\-pass\ benefits\ for\ workers|lambada\-pass\ benefit\ for\ everyone|lambada\-pass\ benefits\ for\ everyone|lambada\-pass\ benefit\ for\ team\ members|lambada\-pass\ benefits\ for\ team\ members|lambada\-pass\ benefit\ for\ colleagues|lambada\-pass\ benefits\ for\ colleagues|lambada\-pass\ benefit\ for\ contractors|lambada\-pass\ benefits\ for\ contractors|lambada\-pass\ benefit\ for\ interns|lambada\-pass\ benefits\ for\ interns|lambada\-pass\ benefit\ package|lambada\-pass\ benefits\ package|lambada\-pass\ benefit\ scheme|lambada\-pass\ benefits\ scheme|lambada\-pass\ benefit\ policy|lambada\-pass\ benefits\ policy|lambada\-pass\ benefit\ perk|lambada\-pass\ benefits\ perk|lambada\-pass\ benefit\ options|lambada\-pass\ benefits\ options|lambada\ pass\ benefit\ \$3500|lambada\ pass\ benefits\ \$3500|lambada\ pass\ benefit\ worth\ \$3500|lambada\ pass\ benefits\ worth\ \$3500|lambada\ pass\ benefit\ up\ to\ \$3500|lambada\ pass\ benefits\ up\ to\ \$3500|lambada\ pass\ benefit\ \$625|lambada\ pass\ benefits\ \$625|lambada\ pass\ benefit\ \$675|lambada\ pass\ benefits\ \$675|lambada\ pass\ benefit\ for\ stepparents|lambada\ pass\ benefits\ for\ stepparents|lambada\ pass\ benefit\ for\ stepmothers|lambada\ pass\ benefits\ for\ stepmothers|lambada\ pass\ benefit\ for\ stepfathers|lambada\ pass\ benefits\ for\ stepfathers|lambada\ pass\ benefit\ for\ godparents|lambada\ pass\ benefits\ for\ godparents|lambada\ pass\ benefit\ for\ godmothers|lambada\ pass\ benefits\ for\ godmothers|lambada\ pass\ benefit\ for\ godfathers|lambada\ pass\ benefits\ for\ godfathers|lambada\ pass\ benefit\ for\ boyfriends|lambada\ pass\ benefits\ for\ boyfriends|lambada\ pass\ benefit\ for\ girlfriends|lambada\ pass\ benefits\ for\ girlfriends|lambada\ pass\ benefit\ marketplace|lambada\ pass\ benefits\ marketplace|lambada\ pass\ benefit\ store|lambada\ pass\ benefits\ store|lambada\ pass\ benefit\ shop|lambada\ pass\ benefits\ shop|lambada\ pass\ benefit\ catalog|lambada\ pass\ benefits\ catalog|lambada\ pass\ benefit\ catalogue|lambada\ pass\ benefits\ catalogue|lambada\ pass\ benefit\ directory|lambada\ pass\ benefits\ directory|lambada\ pass\ benefit\ guide|lambada\ pass\ benefits\ guide|lambada\ pass\ benefit\ handbook|lambada\ pass\ benefits\ handbook|lambada\ pass\ benefit\ every\ other\ month|lambada\ pass\ benefits\ every\ other\ month|lambada\ pass\ benefit\ every\ other\ year|lambada\ pass\ benefits\ every\ other\ year|lambada\ pass\ benefit\ every\ other\ week|lambada\ pass\ benefits\ every\ other\ week|lambada\ pass\ benefit\ twice\ weekly|lambada\ pass\ benefits\ twice\ weekly|lambada\ pass\ benefit\ twice\ monthly|lambada\ pass\ benefits\ twice\ monthly|lambada\ pass\ benefit\ twice\ yearly|lambada\ pass\ benefits\ twice\ yearly|lambada\ pass\ benefit\ once\ weekly|lambada\ pass\ benefits\ once\ weekly|lambada\ pass\ benefits\.\.\.|"lambada\ pass\ benefit"|"lambada\ pass\ benefits"|'lambada\ pass\ benefit'|'lambada\ pass\ benefits'|“lambada\ pass\ benefit”|“lambada\ pass\ benefits”|‘lambada\ pass\ benefit’|‘lambada\ pass\ benefits’|\[lambada\ pass\ benefit\]|\[lambada\ pass\ benefits\]|\{lambada\ pass\ benefit\}|\{lambada\ pass\ benefits\}|«lambada\ pass\ benefit»|«lambada\ pass\ benefits»|\(lambada\ pass\ benefit|\(lambada\ pass\ benefits|\[lambada\ pass\ benefit|\[lambada\ pass\ benefits|lambada​\ pass\ benefit|lambada​\ pass\ benefits|lambada\ pass\ bene​fit|lambada\ pass\ bene​fits|lambada‌\ pass\ benefit|lambada‌\ pass\ benefits|lambada\ pass\ bene‌fit|lambada\ pass\ bene‌fits|lambada‍\ pass\ benefit|lambada‍\ pass\ benefits|lambada\ pass\ bene‍fit|lambada\ pass\ bene‍fits|lambada­\ pass\ benefit|lambada­\ pass\ benefits|lambada\ pass\ bene­fit|lambada\ pass\ bene­fits|lambada⁠\ pass\ benefit|lambada⁠\ pass\ benefits|lambada\ pass\ bene⁠fit|lambada\ pass\ bene⁠fits|lambada﻿\ pass\ benefit|lambada﻿\ pass\ benefits|lambada\ pass\ bene﻿fit|lambada\ pass\ bene﻿fits|lambada\ pass\ benefit\ \&\ perks|lambada\ pass\ benefits\ \&\ perks|lambada\ pass\ benefit\ \+\ perks|lambada\ pass\ benefits\ \+\ perks|lambada\ pass\ benefit\ \&\ benefits|lambada\ pass\ benefits\ \&\ benefits|lambada\ pass\ benefit\ \+\ benefits|lambada\ pass\ benefits\ \+\ benefits|lambada\ pass\ benefit\ \&\ extras|lambada\ pass\ benefits\ \&\ extras|lambada\ pass\ benefit\ \+\ extras|lambada\ pass\ benefits\ \+\ extras|plus\ lambada\ pass\ benefit|plus\ lambada\ pass\ benefits|plus\ lambada\ pass\ benefit\ program|plus\ lambada\ pass\ benefits\ program|also\ lambada\ pass\ benefit|also\ lambada\ pass\ benefits|also\ lambada\ pass\ benefit\ program|also\ lambada\ pass\ benefits\ program|our\ lambada\ pass\ benefit\ scheme|our\ lambada\ pass\ benefits\ scheme|our\ lambada\ pass\ benefit\ perk|our\ lambada\ pass\ benefits\ perk|your\ lambada\ pass\ benefits\ program|your\ lambada\ pass\ benefits\ plan|your\ lambada\ pass\ benefit\ package|your\ lambada\ pass\ benefits\ package|your\ lambada\ pass\ benefit\ scheme|your\ lambada\ pass\ benefits\ scheme|your\ lambada\ pass\ benefit\ perk|your\ lambada\ pass\ benefits\ perk|the\ lambada\ pass\ benefits\ program|the\ lambada\ pass\ benefits\ scheme|the\ lambada\ pass\ benefits\ perk|a\ lambada\ pass\ benefits\ scheme|a\ lambada\ pass\ benefits\ perk|free\ lambada\ pass\ benefit\ package|free\ lambada\ pass\ benefits\ package|free\ lambada\ pass\ benefit\ scheme|free\ lambada\ pass\ benefits\ scheme|free\ lambada\ pass\ benefit\ perk|free\ lambada\ pass\ benefits\ perk|staff\ lambada\ pass\ benefits\ program|staff\ lambada\ pass\ benefit\ plan|staff\ lambada\ pass\ benefits\ plan|staff\ lambada\ pass\ benefit\ package|staff\ lambada\ pass\ benefits\ package|staff\ lambada\ pass\ benefit\ scheme|staff\ lambada\ pass\ benefits\ scheme|staff\ lambada\ pass\ benefit\ perk|staff\ lambada\ pass\ benefits\ perk|employee\ lambada\ pass\ benefits\ plan|employee\ lambada\ pass\ benefit\ package|employee\ lambada\ pass\ benefits\ package|employee\ lambada\ pass\ benefit\ scheme|employee\ lambada\ pass\ benefits\ scheme|employee\ lambada\ pass\ benefit\ perk|employee\ lambada\ pass\ benefits\ perk|monthly\ lambada\ pass\ benefit\ scheme|monthly\ lambada\ pass\ benefits\ scheme|monthly\ lambada\ pass\ benefit\ perk|monthly\ lambada\ pass\ benefits\ perk|annual\ lambada\ pass\ benefits\ program|annual\ lambada\ pass\ benefits\ plan|annual\ lambada\ pass\ benefits\ package|annual\ lambada\ pass\ benefit\ scheme|annual\ lambada\ pass\ benefits\ scheme|annual\ lambada\ pass\ benefit\ perk|annual\ lambada\ pass\ benefits\ perk|generous\ lambada\ pass\ benefits\ plan|generous\ lambada\ pass\ benefits\ package|generous\ lambada\ pass\ benefit\ scheme|generous\ lambada\ pass\ benefits\ scheme|generous\ lambada\ pass\ benefit\ perk|generous\ lambada\ pass\ benefits\ perk|paid\ lambada\ pass\ benefit\ program|paid\ lambada\ pass\ benefits\ program|paid\ lambada\ pass\ benefit\ plan|paid\ lambada\ pass\ benefits\ plan|paid\ lambada\ pass\ benefit\ package|paid\ lambada\ pass\ benefits\ package|paid\ lambada\ pass\ benefit\ scheme|paid\ lambada\ pass\ benefits\ scheme|paid\ lambada\ pass\ benefit\ perk|paid\ lambada\ pass\ benefits\ perk|includes\ lambada\ pass\ benefits\ program|includes\ lambada\ pass\ benefit\ plan|includes\ lambada\ pass\ benefits\ plan|includes\ lambada\ pass\ benefit\ package|includes\ lambada\ pass\ benefits\ package|includes\ lambada\ pass\ benefit\ scheme|includes\ lambada\ pass\ benefits\ scheme|includes\ lambada\ pass\ benefit\ perk|includes\ lambada\ pass\ benefits\ perk|with\ lambada\ pass\ benefit\ program|with\ lambada\ pass\ benefits\ program|with\ lambada\ pass\ benefit\ plan|with\ lambada\ pass\ benefits\ plan|with\ lambada\ pass\ benefit\ package|with\ lambada\ pass\ benefits\ package|with\ lambada\ pass\ benefit\ scheme|with\ lambada\ pass\ benefits\ scheme|with\ lambada\ pass\ benefit\ perk|with\ lambada\ pass\ benefits\ perk|lambada\ pass\ benefit\ for\ fiances|lambada\ pass\ benefits\ for\ fiances|lambada\ pass\ benefit\ for\ fiancees|lambada\ pass\ benefits\ for\ fiancees|lambada\ pass\ benefit\ for\ roommates|lambada\ pass\ benefits\ for\ roommates|lambada\ pass\ benefit\ for\ housemates|lambada\ pass\ benefits\ for\ housemates|lambada\ pass\ benefit\ for\ neighbors|lambada\ pass\ benefits\ for\ neighbors|lambada\ pass\ benefit\ for\ neighbours|lambada\ pass\ benefits\ for\ neighbours|lambada\ pass\ benefit\ for\ guests|lambada\ pass\ benefits\ for\ guests|lambada\ pass\ benefit\ for\ visitors|lambada\ pass\ benefits\ for\ visitors|lambada\ pass\ benefit\ lounge|lambada\ pass\ benefits\ lounge|lambada\ pass\ benefit\ room|lambada\ pass\ benefits\ room|lambada\ pass\ benefit\ space|lambada\ pass\ benefits\ space|lambada\ pass\ benefit\ area|lambada\ pass\ benefits\ area|lambada\ pass\ benefit\ zone|lambada\ pass\ benefits\ zone|lambada\ pass\ benefit\ corner|lambada\ pass\ benefits\ corner|lambada\ pass\ benefit\ hub|lambada\ pass\ benefits\ hub|lambada\ pass\ benefit\ club|lambada\ pass\ benefits\ club|lambada\ pass\ benefit\ \$4000|lambada\ pass\ benefits\ \$4000|lambada\ pass\ benefit\ worth\ \$4000|lambada\ pass\ benefits\ worth\ \$4000|lambada\ pass\ benefit\ up\ to\ \$4000|lambada\ pass\ benefits\ up\ to\ \$4000|lambada\ pass\ benefit\ \$725|lambada\ pass\ benefits\ \$725|lambada\ pass\ benefit\ \$775|lambada\ pass\ benefits\ \$775|lambada\ pass\ benefit\ every\ fortnight|lambada\ pass\ benefits\ every\ fortnight|lambada\ pass\ benefit\ fortnightly|lambada\ pass\ benefits\ fortnightly|lambada\ pass\ benefit\ biweekly|lambada\ pass\ benefits\ biweekly|lambada\ pass\ benefit\ every\ two\ weeks|lambada\ pass\ benefits\ every\ two\ weeks|lambada\ pass\ benefit\ every\ two\ months|lambada\ pass\ benefits\ every\ two\ months|lambada\ pass\ benefit\~|lambada\ pass\ benefits\~|lambada\ pass\ benefit\*|lambada\ pass\ benefits\*|lambada\ pass\ benefit\ for\ landlords|lambada\ pass\ benefits\ for\ landlords|lambada\ pass\ benefit\ for\ landladies|lambada\ pass\ benefits\ for\ landladies|lambada\ pass\ benefit\ for\ tenants|lambada\ pass\ benefits\ for\ tenants|lambada\ pass\ benefit\ for\ renters|lambada\ pass\ benefits\ for\ renters|lambada\ pass\ benefit\ for\ homeowners|lambada\ pass\ benefits\ for\ homeowners|lambada\ pass\ benefit\ for\ residents|lambada\ pass\ benefits\ for\ residents|lambada\ pass\ benefit\ for\ occupants|lambada\ pass\ benefits\ for\ occupants|lambada\ pass\ benefit\ for\ dwellers|lambada\ pass\ benefits\ for\ dwellers|lambada\ pass\ benefit\ for\ lodgers|lambada\ pass\ benefits\ for\ lodgers|lambada\ pass\ benefit\ for\ boarders|lambada\ pass\ benefits\ for\ boarders|lambada\ pass\ benefit\ arena|lambada\ pass\ benefits\ arena|lambada\ pass\ benefit\ stadium|lambada\ pass\ benefits\ stadium|lambada\ pass\ benefit\ venue|lambada\ pass\ benefits\ venue|lambada\ pass\ benefit\ campus|lambada\ pass\ benefits\ campus|lambada\ pass\ benefit\ facility|lambada\ pass\ benefits\ facility|lambada\ pass\ benefit\ complex|lambada\ pass\ benefits\ complex|lambada\ pass\ benefit\ pavilion|lambada\ pass\ benefits\ pavilion|lambada\ pass\ benefit\ terrace|lambada\ pass\ benefits\ terrace|lambada\ pass\ benefit\ balcony|lambada\ pass\ benefits\ balcony|lambada\ pass\ benefit\ deck|lambada\ pass\ benefits\ deck|lambada\ pass\ benefit\ patio|lambada\ pass\ benefits\ patio|lambada\ pass\ benefit\ \$4500|lambada\ pass\ benefits\ \$4500|lambada\ pass\ benefit\ worth\ \$4500|lambada\ pass\ benefits\ worth\ \$4500|lambada\ pass\ benefit\ up\ to\ \$4500|lambada\ pass\ benefits\ up\ to\ \$4500|lambada\ pass\ benefit\ \$825|lambada\ pass\ benefits\ \$825|lambada\ pass\ benefit\ \$875|lambada\ pass\ benefits\ \$875|lambada\ pass\ benefit\ each\ quarter|lambada\ pass\ benefits\ each\ quarter|lambada\ pass\ benefit\ per\ quarter|lambada\ pass\ benefits\ per\ quarter|lambada\ pass\ benefit\ every\ semester|lambada\ pass\ benefits\ every\ semester|lambada\ pass\ benefit\ each\ semester|lambada\ pass\ benefits\ each\ semester|lambada\ pass\ benefit\ per\ semester|lambada\ pass\ benefits\ per\ semester|lambada\ pass\ benefit\ every\ trimester|lambada\ pass\ benefits\ every\ trimester|lambada\ pass\ benefit\^|lambada\ pass\ benefits\^|lambada\ pass\ benefit\#|lambada\ pass\ benefits\#|lambada\ pass\ benefit@|lambada\ pass\ benefits@|•lambada\ pass\ benefit|•lambada\ pass\ benefits|\*\ lambada\ pass\ benefit|\*\ lambada\ pass\ benefits|>\ lambada\ pass\ benefit|>\ lambada\ pass\ benefits|—\ lambada\ pass\ benefit|—\ lambada\ pass\ benefits|–\ lambada\ pass\ benefit|–\ lambada\ pass\ benefits|enjoy\ lambada\ pass\ benefit|enjoy\ lambada\ pass\ benefits|enjoy\ lambada\ pass\ benefit\ program|enjoy\ lambada\ pass\ benefits\ program|get\ lambada\ pass\ benefit|get\ lambada\ pass\ benefits|get\ lambada\ pass\ benefit\ program|get\ lambada\ pass\ benefits\ program|receive\ lambada\ pass\ benefit|receive\ lambada\ pass\ benefits|receive\ lambada\ pass\ benefit\ program|receive\ lambada\ pass\ benefits\ program|offering\ lambada\ pass\ benefit|offering\ lambada\ pass\ benefits|offering\ lambada\ pass\ benefit\ program|offering\ lambada\ pass\ benefits\ program|providing\ lambada\ pass\ benefit|providing\ lambada\ pass\ benefits|providing\ lambada\ pass\ benefit\ program|providing\ lambada\ pass\ benefits\ program|featuring\ lambada\ pass\ benefit|featuring\ lambada\ pass\ benefits|featuring\ lambada\ pass\ benefit\ program|featuring\ lambada\ pass\ benefits\ program|lambada\ pass\ benefit\ \&\ rewards|lambada\ pass\ benefits\ \&\ rewards|lambada\ pass\ benefit\ \+\ rewards|lambada\ pass\ benefits\ \+\ rewards|lambada\ pass\ benefit\ \&\ savings|lambada\ pass\ benefits\ \&\ savings|lambada\ pass\ benefit\ \+\ savings|lambada\ pass\ benefits\ \+\ savings|lambada\ pass\ benefit\ \&\ discounts|lambada\ pass\ benefits\ \&\ discounts|lambada\ pass\ benefit\ \+\ discounts|lambada\ pass\ benefits\ \+\ discounts|‹lambada\ pass\ benefit›|‹lambada\ pass\ benefits›|„lambada\ pass\ benefit“|„lambada\ pass\ benefits“|〈lambada\ pass\ benefit〉|〈lambada\ pass\ benefits〉|​lambada\ pass\ benefit|​lambada\ pass\ benefits|lambada\ pass\ benefit​|lambada\ pass\ benefits​|⁠lambada\ pass\ benefit|⁠lambada\ pass\ benefits|lambada\ pass\ benefit⁠|lambada\ pass\ benefits⁠|﻿lambada\ pass\ benefit|﻿lambada\ pass\ benefits|lambada\ pass\ benefit﻿|lambada\ pass\ benefits﻿|great\ lambada\ pass\ benefit|great\ lambada\ pass\ benefits|great\ lambada\ pass\ benefit\ program|discounted\ lambada\ pass\ benefit|discounted\ lambada\ pass\ benefits|discounted\ lambada\ pass\ benefit\ program|employer\-paid\ lambada\ pass\ benefit|employer\-paid\ lambada\ pass\ benefits|employer\-paid\ lambada\ pass\ benefit\ program|company\-paid\ lambada\ pass\ benefit|company\-paid\ lambada\ pass\ benefits|company\-paid\ lambada\ pass\ benefit\ program|exclusive\ lambada\ pass\ benefit|exclusive\ lambada\ pass\ benefits|exclusive\ lambada\ pass\ benefit\ program|premium\ lambada\ pass\ benefit|premium\ lambada\ pass\ benefits|premium\ lambada\ pass\ benefit\ program|lambada\ pass\ benefit\ after\ probation|lambada\ pass\ benefits\ after\ probation|lambada\ pass\ benefit\ for\ part\-time\ employees|lambada\ pass\ benefits\ for\ part\-time\ employees|lambada\ pass\ benefit\ for\ full\-time\ employees|lambada\ pass\ benefits\ for\ full\-time\ employees|lambada\ pass\ benefit\?\?|lambada\ pass\ benefits\?\?|lambada\ pass\ benefits!\?|lambada\ pass\ benefit\ for\ customers|lambada\ pass\ benefits\ for\ customers|lambada\ pass\ benefit\ for\ clients|lambada\ pass\ benefits\ for\ clients|lambada\ pass\ benefits\ for\ members|lambada\ pass\ benefit\ for\ subscribers|lambada\ pass\ benefits\ for\ subscribers|lambada\ pass\ benefit\ for\ patrons|lambada\ pass\ benefits\ for\ patrons|lambada\ pass\ benefit\ for\ shoppers|lambada\ pass\ benefits\ for\ shoppers|lambada\ pass\ benefit\ for\ buyers|lambada\ pass\ benefits\ for\ buyers|lambada\ pass\ benefit\ for\ users|lambada\ pass\ benefits\ for\ users|lambada\ pass\ benefit\ studio|lambada\ pass\ benefits\ studio|lambada\ pass\ benefit\ gymnasium|lambada\ pass\ benefits\ gymnasium|lambada\ pass\ benefit\ courtyard|lambada\ pass\ benefits\ courtyard|lambada\ pass\ benefit\ garden|lambada\ pass\ benefits\ garden|lambada\ pass\ benefit\ rooftop|lambada\ pass\ benefits\ rooftop|lambada\ pass\ benefit\ clubhouse|lambada\ pass\ benefits\ clubhouse|lambada\ pass\ benefit\ lodge|lambada\ pass\ benefits\ lodge|lambada\ pass\ benefit\ resort|lambada\ pass\ benefits\ resort|lambada\ pass\ benefit\ \$5000|lambada\ pass\ benefits\ \$5000|lambada\ pass\ benefit\ worth\ \$5000|lambada\ pass\ benefits\ worth\ \$5000|lambada\ pass\ benefit\ up\ to\ \$5000|lambada\ pass\ benefits\ up\ to\ \$5000|lambada\ pass\ benefit\ \$925|lambada\ pass\ benefits\ \$925|lambada\ pass\ benefit\ \$975|lambada\ pass\ benefits\ \$975|lambada\ pass\ benefit\ per\ annum|lambada\ pass\ benefits\ per\ annum|lambada\ pass\ benefit\ each\ trimester|lambada\ pass\ benefits\ each\ trimester|lambada\ pass\ benefit\ per\ trimester|lambada\ pass\ benefits\ per\ trimester|lambada\ pass\ benefit\ every\ academic\ year|lambada\ pass\ benefits\ every\ academic\ year|lambada\ pass\ benefit\ each\ academic\ year|lambada\ pass\ benefits\ each\ academic\ year|claim\ lambada\ pass\ benefit|claim\ lambada\ pass\ benefits|redeem\ lambada\ pass\ benefit|redeem\ lambada\ pass\ benefits|unlock\ lambada\ pass\ benefit|unlock\ lambada\ pass\ benefits|access\ lambada\ pass\ benefit|access\ lambada\ pass\ benefits|explore\ lambada\ pass\ benefit|explore\ lambada\ pass\ benefits|discover\ lambada\ pass\ benefit|discover\ lambada\ pass\ benefits|lambada\ pass\ benefit\ \&\ bonuses|lambada\ pass\ benefits\ \&\ bonuses|lambada\ pass\ benefit\ \+\ bonuses|lambada\ pass\ benefits\ \+\ bonuses|lambada\ pass\ benefit\ \&\ offers|lambada\ pass\ benefits\ \&\ offers|lambada\ pass\ benefit\ \+\ offers|lambada\ pass\ benefits\ \+\ offers|lambada\ pass\ benefit\ \&\ deals|lambada\ pass\ benefits\ \&\ deals|lambada\ pass\ benefit\ \+\ deals|lambada\ pass\ benefits\ \+\ deals|《lambada\ pass\ benefit》|《lambada\ pass\ benefits》|「lambada\ pass\ benefit」|「lambada\ pass\ benefits」|【lambada\ pass\ benefit】|【lambada\ pass\ benefits】|lambada\ pass\ benefit%|lambada\ pass\ benefits%|amazing\ lambada\ pass\ benefit|amazing\ lambada\ pass\ benefits|amazing\ lambada\ pass\ benefit\ program|wonderful\ lambada\ pass\ benefit|wonderful\ lambada\ pass\ benefits|wonderful\ lambada\ pass\ benefit\ program|outstanding\ lambada\ pass\ benefit|outstanding\ lambada\ pass\ benefits|outstanding\ lambada\ pass\ benefit\ program|exceptional\ lambada\ pass\ benefit|exceptional\ lambada\ pass\ benefits|exceptional\ lambada\ pass\ benefit\ program|special\ lambada\ pass\ benefit|special\ lambada\ pass\ benefits|special\ lambada\ pass\ benefit\ program|unique\ lambada\ pass\ benefit|unique\ lambada\ pass\ benefits|unique\ lambada\ pass\ benefit\ program|\$200\ lambada\ pass\ benefit|\$200\ lambada\ pass\ benefits|\$500\ lambada\ pass\ benefit|\$500\ lambada\ pass\ benefits|lambada\ pass\ benefit\ up\ to\ \$500|lambada\ pass\ benefits\ up\ to\ \$500|lambada\ pass\ benefit\ on\ fridays|lambada\ pass\ benefits\ on\ fridays|lambada\ pass\ benefit\ on\ weekends|lambada\ pass\ benefits\ on\ weekends|lambada\ pass\ benefit\ every\ friday|lambada\ pass\ benefit\ each\ friday|lambada\ pass\ benefit\ for\ athletes|lambada\ pass\ benefits\ for\ athletes|lambada\ pass\ benefit\ for\ players|lambada\ pass\ benefits\ for\ players|lambada\ pass\ benefit\ for\ coaches|lambada\ pass\ benefits\ for\ coaches|lambada\ pass\ benefit\ for\ referees|lambada\ pass\ benefits\ for\ referees|lambada\ pass\ benefit\ for\ spectators|lambada\ pass\ benefits\ for\ spectators|lambada\ pass\ benefit\ for\ fans|lambada\ pass\ benefits\ for\ fans|lambada\ pass\ benefit\ for\ supporters|lambada\ pass\ benefits\ for\ supporters|lambada\ pass\ benefit\ field|lambada\ pass\ benefits\ field|lambada\ pass\ benefit\ court|lambada\ pass\ benefits\ court|lambada\ pass\ benefit\ pitch|lambada\ pass\ benefits\ pitch|lambada\ pass\ benefit\ rink|lambada\ pass\ benefits\ rink|lambada\ pass\ benefit\ pool|lambada\ pass\ benefits\ pool|lambada\ pass\ benefit\ track|lambada\ pass\ benefits\ track|lambada\ pass\ benefit\ trail|lambada\ pass\ benefits\ trail|lambada\ pass\ benefit\ beach|lambada\ pass\ benefits\ beach|lambada\ pass\ benefit\ \$5500|lambada\ pass\ benefits\ \$5500|lambada\ pass\ benefit\ worth\ \$5500|lambada\ pass\ benefits\ worth\ \$5500|lambada\ pass\ benefit\ up\ to\ \$5500|lambada\ pass\ benefits\ up\ to\ \$5500|lambada\ pass\ benefit\ \$1025|lambada\ pass\ benefits\ \$1025|lambada\ pass\ benefit\ \$1075|lambada\ pass\ benefits\ \$1075|lambada\ pass\ benefit\ each\ season|lambada\ pass\ benefits\ each\ season|lambada\ pass\ benefit\ per\ season|lambada\ pass\ benefits\ per\ season|lambada\ pass\ benefit\ every\ term|lambada\ pass\ benefits\ every\ term|lambada\ pass\ benefit\ each\ term|lambada\ pass\ benefits\ each\ term|lambada\ pass\ benefit\ per\ term|lambada\ pass\ benefits\ per\ term|join\ lambada\ pass\ benefit|join\ lambada\ pass\ benefits|try\ lambada\ pass\ benefit|try\ lambada\ pass\ benefits|book\ lambada\ pass\ benefit|book\ lambada\ pass\ benefits|reserve\ lambada\ pass\ benefit|reserve\ lambada\ pass\ benefits|schedule\ lambada\ pass\ benefit|schedule\ lambada\ pass\ benefits|attend\ lambada\ pass\ benefit|attend\ lambada\ pass\ benefits|lambada\ pass\ benefit\ \&\ prizes|lambada\ pass\ benefits\ \&\ prizes|lambada\ pass\ benefit\ \+\ prizes|lambada\ pass\ benefits\ \+\ prizes|lambada\ pass\ benefit\ \&\ gifts|lambada\ pass\ benefits\ \&\ gifts|lambada\ pass\ benefit\ \+\ gifts|lambada\ pass\ benefits\ \+\ gifts|lambada\ pass\ benefit\ \&\ treats|lambada\ pass\ benefits\ \&\ treats|lambada\ pass\ benefit\ \+\ treats|lambada\ pass\ benefits\ \+\ treats|〔lambada\ pass\ benefit〕|〔lambada\ pass\ benefits〕|『lambada\ pass\ benefit』|『lambada\ pass\ benefits』|lambada\ pass\ benefit_|lambada\ pass\ benefits_|lambada\ pass\ benefit>|lambada\ pass\ benefits>|our\ weekly\ lambada\ pass\ benefit|our\ weekly\ lambada\ pass\ benefits|our\ monthly\ lambada\ pass\ benefit|our\ monthly\ lambada\ pass\ benefits|lambada\ pass\ benefits\ of\ \$75|weekly\ lambada\ pass\ benefits\ package|lambada\ pass\ benefit\ for\ casual\ staff|lambada\ pass\ benefits\ for\ casual\ staff|lambada\ pass\ benefit\ for\ agency\ staff|lambada\ pass\ benefits\ for\ agency\ staff|lambada\ pass\ benefit\ for\ associates|lambada\ pass\ benefits\ for\ associates|lambada\ pass\ benefit\ for\ consultants|lambada\ pass\ benefits\ for\ consultants|lambada\ pass\ benefit\ for\ bar\ staff|lambada\ pass\ benefits\ for\ bar\ staff|lambada\ pass\ benefit\ for\ leadership|lambada\ pass\ benefits\ for\ leadership|lambada\ pass\ benefit\ for\ supervisors|lambada\ pass\ benefits\ for\ supervisors|lambada\ pass\ benefit\ of\ 200\ dollars|lambada\ pass\ benefits\ of\ 200\ dollars|lambada\ pass\ benefit\ for\ employees\ only|lambada\ pass\ benefits\ for\ employees\ only|lambada\ pass\ benefit\ up\ to\ \$50|lambada\ pass\ benefits\ up\ to\ \$50|lambada\ pass\ benefit\ \$50|lambada\ pass\ benefits\ \$50|lambada\ pass\ benefit\ \-\ free|lambada\ pass\ benefits\ \-\ free|lambada\ pass\ benefit\ starting\ now|lambada\ pass\ benefits\ starting\ now|unlimited\ lambada\ pass\ benefit|unlimited\ lambada\ pass\ benefits|unlimited\ lambada\ pass\ benefit\ program|full\ lambada\ pass\ benefit|full\ lambada\ pass\ benefits|full\ lambada\ pass\ benefit\ program|comprehensive\ lambada\ pass\ benefit|comprehensive\ lambada\ pass\ benefits|comprehensive\ lambada\ pass\ benefit\ program|onsite\ lambada\ pass\ benefit|onsite\ lambada\ pass\ benefits|onsite\ lambada\ pass\ benefit\ program|on\-site\ lambada\ pass\ benefit|on\-site\ lambada\ pass\ benefits|on\-site\ lambada\ pass\ benefit\ program|lambada\ pass\ benefit\ programme|lambada\ pass\ benefits\ programme|lambada\ pass\ benefit\ programmes|lambada\ pass\ benefit\ \(annual\)|lambada\ pass\ benefits\ \(annual\)|lambada\ pass\ benefit\ covered|lambada\ pass\ benefits\ covered|lambada\ pass\ benefit\ upon\ joining|lambada\ pass\ benefits\ upon\ joining|lambada\ pass\ benefit\ on\ joining|lambada\ pass\ benefit\ when\ you\ join|lambada\ pass\ benefit\ program:|lambada\ pass\ benefit\ program\?|lambada\ pass\ benefits\ program:|\*\*lambada\ pass\ benefit\ program\*\*|\*lambada\ pass\ benefit\ program\*|lambada\ pass\ benefit\ deals|lambada\ pass\ benefit\ offers|lambada\ pass\ benefits\ deals|lambada\ pass\ benefits\ offers|lambada\ pass\ benefit\ included\?|lambada\ pass\ benefits\ included\?|lambada\ passes\ benefit|lambada\ passes\ benefits|lambada\ pass\ benefit\ guaranteed|lambada\ pass\ benefits\ guaranteed|lambada\ pass\ benefit\ on\ us|lambada\ pass\ benefits\ on\ us|lambada\ pass\ benefit\ too|lambada\ pass\ benefits\ too|lambada\ pass\ benefit\ in\ pay|lambada\ pass\ benefits\ in\ pay|lambada\ pass\ benefit\ \(level\ 2\)|lambada\ pass\ benefits\ \(level\ 2\)|lambada\ pass\ benefit\ level\ 2|lambada\ pass\ benefits\ level\ 2|lambada\ pass\ benefit\ \(level\ 3\)|lambada\ pass\ benefit\ level\ 3|lambada\ pass\ benefit\ \(optional\)|lambada\ pass\ benefits\ \(optional\)|lambada\ pass\ benefit\ \(voluntary\)|lambada\ pass\ benefits\ \(voluntary\)|lambada\ pass\ benefit\ \(elective\)|lambada\ pass\ benefits\ \(elective\)|lambada\ pass\ benefit\ \(extra\)|lambada\ pass\ benefits\ \(extra\)|lambada\ pass\ benefit\ \(bonus\)|lambada\ pass\ benefits\ \(bonus\)|lambada\ pass\ benefit\ \(additional\)|lambada\ pass\ benefits\ \(additional\)|lambada\ pass\ benefit\ \(available\)|lambada\ pass\ benefits\ \(available\)|lambada\ pass\ benefit\ \(offered\)|lambada\ pass\ benefits\ \(offered\)|lambada\ pass\ benefit\ \(provided\)|lambada\ pass\ benefits\ \(provided\)|lambada\ pass\ benefit\ \(complimentary\)|lambada\ pass\ benefits\ \(complimentary\)|lambada\ pass\ benefit\ \(free\ of\ charge\)|lambada\ pass\ benefits\ \(free\ of\ charge\)|lambada\ pass\ benefit\ \(at\ no\ cost\)|lambada\ pass\ benefits\ \(at\ no\ cost\)|lambada\ pass\ benefit\ \(where\ applicable\)|lambada\ pass\ benefits\ \(where\ applicable\)|lambada\ pass\ benefit\ \(subject\ to\ availability\)|lambada\ pass\ benefits\ \(subject\ to\ availability\)|lambada\ pass\ benefit\ \(terms\ apply\)|lambada\ pass\ benefits\ \(terms\ apply\)|lambada\ pass\ benefit\ optional|lambada\ pass\ benefits\ optional|optional\ lambada\ pass\ benefit|optional\ lambada\ pass\ benefits|lambada\ pass\ optional\ benefit|lambada\ pass\ optional\ benefits|lambada\ pass\ benefit\ as\ an\ extra|lambada\ pass\ benefits\ as\ an\ extra|lambada\ pass\ benefit\ as\ a\ bonus|lambada\ pass\ benefits\ as\ a\ bonus|lambada\ pass\ benefit\ where\ applicable|lambada\ pass\ benefits\ where\ applicable|lambada\ pass\ benefit\ subject\ to\ availability|lambada\ pass\ benefits\ subject\ to\ availability|lambada\ pass\ benefit\ terms\ apply|lambada\ pass\ benefits\ terms\ apply|lambada\ pass\ benefit\ at\ no\ extra\ cost|lambada\ pass\ benefits\ at\ no\ extra\ cost|lambada\ pass\ benefit\ free\ of\ charge|lambada\ pass\ benefits\ free\ of\ charge|lambada\ pass\ benefit\ at\ no\ charge|lambada\ pass\ benefits\ at\ no\ charge|lambada\ pass\ benefit\ as\ part\ of\ compensation|lambada\ pass\ benefits\ as\ part\ of\ compensation|lambada\ pass\ benefit\ available\ now|lambada\ pass\ benefits\ available\ now|lambada\ pass\ benefit\ to\ employees|lambada\ pass\ benefits\ to\ employees|lambada\ pass\ benefit\ offering|lambada\ pass\ benefits\ offering|lambada\ pass\ benefit\ as\ well|lambada\ pass\ benefits\ as\ well|lambada\ pass\ benefit\ daily|lambada\ pass\ benefits\ daily|lambada\ pass\ benefit\ at\ work|lambada\ pass\ benefits\ at\ work|lambada\ pass\ benefit\ on\ site|lambada\ pass\ benefits\ on\ site|lambada\ pass\ benefit\ program\ at\ work|lambada\ pass\ benefit\ program\ on\ site|lambada\ pass\ benefit—included|lambada\ pass\ benefits—included|lambada\ pass\ benefit\ \&\ program|lambada\ pass\ benefits\ \&\ program|lambada\ pass\ benefit\ \(no\ cost\)|lambada\ pass\ benefits\ \(no\ cost\)|lambada\ pass\ benefit\ for\ the\ season|lambada\ pass\ benefits\ for\ the\ season|lambada\ pass\ benefit\ annual|lambada\ pass\ benefits\ annual|eligible\ for\ lambada\ pass\ benefit|eligible\ for\ lambada\ pass\ benefits|lambada\ pass\ benefit\ eligible|lambada\ pass\ benefits\ eligible|free\ lambada\ pass\ benefit\ \(optional\)|free\ lambada\ pass\ benefits\ \(optional\)|lambada\ pass\ benefit\ \(perk\)|lambada\ pass\ benefits\ \(perk\)|lambada\ pass\ benefit\ \(yearly\)|lambada\ pass\ benefits\ \(yearly\)|lambada\ pass\ benefit\ \(seasonal\)|lambada\ pass\ benefits\ \(seasonal\)|lambada\ pass\ benefit\ \(unlimited\)|lambada\ pass\ benefits\ \(unlimited\)|lambada\ pass\ benefit\ \(for\ all\)|lambada\ pass\ benefits\ \(for\ all\)|lambada\ pass\ benefit\ \(season\)|lambada\ pass\ benefits\ \(season\)|lambada\ pass\ benefit\ for\ cousin|lambada\ pass\ benefits\ for\ cousin|lambada\ pass\ benefit\ for\ son|lambada\ pass\ benefits\ for\ son|lambada\ pass\ benefit\ for\ daughter|lambada\ pass\ benefits\ for\ daughter|lambada\ pass\ benefit\ for\ brother|lambada\ pass\ benefits\ for\ brother|lambada\ pass\ benefit\ for\ sister|lambada\ pass\ benefits\ for\ sister|lambada\ pass\ benefit\ for\ husband|lambada\ pass\ benefits\ for\ husband|lambada\ pass\ benefit\ for\ wife|lambada\ pass\ benefits\ for\ wife|lambada\ pass\ benefit\ for\ niece|lambada\ pass\ benefits\ for\ niece|lambada\ pass\ benefit\ for\ nephew|lambada\ pass\ benefits\ for\ nephew|lambada\ pass\ benefit\ for\ uncle|lambada\ pass\ benefits\ for\ uncle|lambada\ pass\ benefit\ for\ aunt|lambada\ pass\ benefits\ for\ aunt|lambada\ pass\ benefit\ for\ grandchild|lambada\ pass\ benefits\ for\ grandchild|lambada\ pass\ benefit\ for\ sibling|lambada\ pass\ benefits\ for\ sibling|lambada\ pass\ benefit\ for\ parent|lambada\ pass\ benefits\ for\ parent|lambada\ pass\ benefit\ for\ mother|lambada\ pass\ benefits\ for\ mother|lambada\ pass\ benefit\ for\ father|lambada\ pass\ benefits\ for\ father|lambada\ pass\ benefit\ for\ child|lambada\ pass\ benefits\ for\ child|lambada\ pass\ benefit\ for\ spouse|lambada\ pass\ benefits\ for\ spouse|lambada\ pass\ benefit\ for\ partner|lambada\ pass\ benefits\ for\ partner|lambada\ pass\ benefit\ for\ dependent|lambada\ pass\ benefits\ for\ dependent|lambada\ pass\ benefit\ for\ retiree|lambada\ pass\ benefits\ for\ retiree|lambada\ pass\ benefit\ for\ veteran|lambada\ pass\ benefits\ for\ veteran|lambada\ pass\ benefit\ for\ senior|lambada\ pass\ benefits\ for\ senior|lambada\ pass\ benefit\ for\ grandparent|lambada\ pass\ benefits\ for\ grandparent|lambada\ pass\ benefit\ for\ toddler|lambada\ pass\ benefits\ for\ toddler|lambada\ pass\ benefit\ for\ infant|lambada\ pass\ benefits\ for\ infant|lambada\ pass\ benefit\ for\ baby|lambada\ pass\ benefits\ for\ baby|lambada\ pass\ benefit\ for\ teen|lambada\ pass\ benefits\ for\ teen|lambada\ pass\ benefit\ for\ teenager|lambada\ pass\ benefits\ for\ teenager|lambada\ pass\ benefit\ for\ adult|lambada\ pass\ benefits\ for\ adult|lambada\ pass\ benefit\ for\ woman|lambada\ pass\ benefits\ for\ woman|lambada\ pass\ benefit\ for\ man|lambada\ pass\ benefits\ for\ man|lambada\ pass\ benefit\ for\ girl|lambada\ pass\ benefits\ for\ girl|lambada\ pass\ benefit\ for\ boy|lambada\ pass\ benefits\ for\ boy|lambada\ pass\ benefit\ for\ your\ family|lambada\ pass\ benefits\ for\ your\ family|lambada\ pass\ benefit\ for\ family|lambada\ pass\ benefits\ for\ family|lambada\ pass\ benefit\ for\ your\ friends|lambada\ pass\ benefits\ for\ your\ friends|lambada\ pass\ benefit\ program\ included|lambada\ pass\ benefits\ program\ included|lambada\ pass\ benefit\ package\ included|lambada\ pass\ benefits\ package\ included|lambada\ pass\ benefit\ plan\ included|lambada\ pass\ benefits\ plan\ included|lambada\ pass\ benefit\ for\ coworkers|lambada\ pass\ benefits\ for\ coworkers|lambada\ pass\ benefit\ for\ co\-workers|lambada\ pass\ benefits\ for\ co\-workers|lambada\ pass\ benefit\ for\ coworker|lambada\ pass\ benefits\ for\ coworker|lambada\ pass\ benefit\ tomorrow|lambada\ pass\ benefits\ tomorrow|lambada\ pass\ benefit\ forever|lambada\ pass\ benefits\ forever|lambada\ pass\ benefit\ plus|lambada\ pass\ benefits\ plus|lambada\ pass\ benefit\ tonight|lambada\ pass\ benefits\ tonight|lambada\ pass\ benefit\ always|lambada\ pass\ benefits\ always|lambada\ pass\ benefit\ gym|lambada\ pass\ benefits\ gym|lambada\ pass\ benefit\ \(gym\)|lambada\ pass\ benefits\ \(gym\)|lambada\ pass\ benefit\ for\ friend|lambada\ pass\ benefits\ for\ friend|lambada\ pass\ benefit\ for\ friends|lambada\ pass\ benefits\ for\ friends|lambada\ pass\ benefit\ for\ grandma|lambada\ pass\ benefits\ for\ grandma|lambada\ pass\ benefit\ for\ grandpa|lambada\ pass\ benefits\ for\ grandpa|lambada\ pass\ benefit\ for\ roommate|lambada\ pass\ benefits\ for\ roommate|lambada\ pass\ benefit\ for\ boyfriend|lambada\ pass\ benefits\ for\ boyfriend|lambada\ pass\ benefit\ for\ girlfriend|lambada\ pass\ benefits\ for\ girlfriend|lambada\ pass\ benefit\ of\ \$650|lambada\ pass\ benefits\ of\ \$650|lambada\ pass\ benefit\ worth\ \$650|lambada\ pass\ benefits\ worth\ \$650|lambada\ pass\ benefit\ up\ to\ \$650|lambada\ pass\ benefits\ up\ to\ \$650|lambada\ pass\ benefit\ \$650|lambada\ pass\ benefits\ \$650|lambada\ pass\ benefit\ of\ \$750|lambada\ pass\ benefits\ of\ \$750|lambada\ pass\ benefit\ worth\ \$750|lambada\ pass\ benefits\ worth\ \$750|lambada\ pass\ benefit\ up\ to\ \$750|lambada\ pass\ benefits\ up\ to\ \$750|lambada\ pass\ benefit\ \$750|lambada\ pass\ benefits\ \$750|lambada\ pass\ benefit\ of\ \$850|lambada\ pass\ benefits\ of\ \$850|lambada\ pass\ benefit\ worth\ \$850|lambada\ pass\ benefits\ worth\ \$850|lambada\ pass\ benefit\ up\ to\ \$850|lambada\ pass\ benefits\ up\ to\ \$850|lambada\ pass\ benefit\ \$850|lambada\ pass\ benefits\ \$850|lambada\ pass\ benefit\ \(pool\)|lambada\ pass\ benefits\ \(pool\)|lambada\ pass\ benefit\ \(court\)|lambada\ pass\ benefits\ \(court\)|lambada\ pass\ benefit\ \(field\)|lambada\ pass\ benefits\ \(field\)|lambada\ pass\ benefit\ \(track\)|lambada\ pass\ benefits\ \(track\)|lambada\ pass\ benefit\ \(rink\)|lambada\ pass\ benefits\ \(rink\)|lambada\ pass\ benefit\ \(studio\)|lambada\ pass\ benefits\ \(studio\)|lambada\ pass\ benefit"|lambada\ pass\ benefits"|lambada\ pass\ benefit'|lambada\ pass\ benefits'|lambada\ pass\ benefit\]|lambada\ pass\ benefits\]|lambada\ pass\ benefit\}|lambada\ pass\ benefits\}|lambada\ pass\ benefit”|lambada\ pass\ benefits”|lambada\ pass\ benefit’|lambada\ pass\ benefits’|lambada\ pass\ benefit»|lambada\ pass\ benefits»|employer\ lambada\ pass\ benefit|employer\ lambada\ pass\ benefits|lambada\ pass\ benefit\ paid|lambada\ pass\ benefits\ paid|lambada\ pass\ benefit\ quarterly|lambada\ pass\ benefits\ quarterly|lambada\ pass\ benefit\ 2x\ a\ month|lambada\ pass\ benefits\ 2x\ a\ month|lambada\ pass\ benefit\ 2x\ per\ month|lambada\ pass\ benefits\ 2x\ per\ month|lambada\ pass\ benefit\ 2x\ monthly|lambada\ pass\ benefits\ 2x\ monthly|\-\ lambada\ pass\ benefit|\-\ lambada\ pass\ benefits|•\ lambada\ pass\ benefit|•\ lambada\ pass\ benefits|·\ lambada\ pass\ benefit|·\ lambada\ pass\ benefits|lambada\ pass\ benefit\ —|lambada\ pass\ benefits\ —|lambada\ pass\ benefit\ •|lambada\ pass\ benefits\ •|lambada\ pass\ benefit\ \(sauna\)|lambada\ pass\ benefits\ \(sauna\)|lambada\ pass\ benefit\ \(spa\)|lambada\ pass\ benefits\ \(spa\)|lambada\ pass\ benefit\ sauna|lambada\ pass\ benefits\ sauna|lambada\ pass\ benefit\ spa|lambada\ pass\ benefits\ spa|lambada\ pass\ benefit\ for\ pets|lambada\ pass\ benefits\ for\ pets|lambada\ pass\ benefit\ for\ pet|lambada\ pass\ benefits\ for\ pet|lambada\ pass\ benefit\ plus\ perks|lambada\ pass\ benefits\ plus\ perks|lambada\ pass\ benefit\ plus\ benefits|lambada\ pass\ benefits\ plus\ benefits|lambada\ pass\ benefit\ plus\ extras|lambada\ pass\ benefits\ plus\ extras|lambada\ pass\ benefit\ plus\ rewards|lambada\ pass\ benefits\ plus\ rewards|lambada\ pass\ benefit\ plus\ bonuses|lambada\ pass\ benefits\ plus\ bonuses|lambada\ pass\ benefit\ of\ \$450|lambada\ pass\ benefits\ of\ \$450|lambada\ pass\ benefit\ worth\ \$450|lambada\ pass\ benefits\ worth\ \$450|lambada\ pass\ benefit\ up\ to\ \$450|lambada\ pass\ benefits\ up\ to\ \$450|lambada\ pass\ benefit\ \$450|lambada\ pass\ benefits\ \$450|lambada\ pass\ benefit\ of\ \$550|lambada\ pass\ benefits\ of\ \$550|lambada\ pass\ benefit\ worth\ \$550|lambada\ pass\ benefits\ worth\ \$550|lambada\ pass\ benefit\ up\ to\ \$550|lambada\ pass\ benefits\ up\ to\ \$550|lambada\ pass\ benefit\ \$550|lambada\ pass\ benefits\ \$550|lambada\ pass\ benefit\ of\ \$350|lambada\ pass\ benefits\ of\ \$350|lambada\ pass\ benefit\ worth\ \$350|lambada\ pass\ benefits\ worth\ \$350|lambada\ pass\ benefit\ up\ to\ \$350|lambada\ pass\ benefits\ up\ to\ \$350|lambada\ pass\ benefit\ \$350|lambada\ pass\ benefits\ \$350|\$350\ lambada\ pass\ benefit|\$350\ lambada\ pass\ benefits|up\ to\ \$350\ lambada\ pass\ benefit|up\ to\ \$350\ lambada\ pass\ benefits|lambada\ pass\ benefit\ of\ \$1050|lambada\ pass\ benefits\ of\ \$1050|lambada\ pass\ benefit\ worth\ \$1050|lambada\ pass\ benefits\ worth\ \$1050|lambada\ pass\ benefit\ up\ to\ \$1050|lambada\ pass\ benefits\ up\ to\ \$1050|lambada\ pass\ benefit\ \$1050|lambada\ pass\ benefits\ \$1050|\$1050\ lambada\ pass\ benefit|\$1050\ lambada\ pass\ benefits|up\ to\ \$1050\ lambada\ pass\ benefit|up\ to\ \$1050\ lambada\ pass\ benefits|lambada\ pass\ benefit\ for\ dogs|lambada\ pass\ benefits\ for\ dogs|lambada\ pass\ benefit\ for\ cats|lambada\ pass\ benefits\ for\ cats|lambada\ pass\ benefit\ for\ pet\ owners|lambada\ pass\ benefits\ for\ pet\ owners|lambada\ pass\ benefit\ \(dogs\)|lambada\ pass\ benefits\ \(dogs\)|lambada\ pass\ benefit\ \(cats\)|lambada\ pass\ benefits\ \(cats\)|lambada\ pass\ benefit\ 3x\ a\ month|lambada\ pass\ benefits\ 3x\ a\ month|lambada\ pass\ benefit\ 3x\ per\ month|lambada\ pass\ benefits\ 3x\ per\ month|lambada\ pass\ benefit\ 3x\ monthly|lambada\ pass\ benefits\ 3x\ monthly|lambada\ pass\ benefit\ twice\ per\ month|lambada\ pass\ benefits\ twice\ per\ month|lambada\ pass\ benefit\ once\ per\ month|lambada\ pass\ benefits\ once\ per\ month|lambada\ pass\ benefit\ for\ teams|lambada\ pass\ benefits\ for\ teams|lambada\ pass\ benefit\ for\ the\ teams|lambada\ pass\ benefits\ for\ the\ teams|lambada\ pass\ benefit\ payment|lambada\ pass\ benefits\ payment|lambada\ pass\ benefit\ payments|lambada\ pass\ benefits\ payments|lambada\ pass\ benefit\ contribution|lambada\ pass\ benefits\ contribution|lambada\ pass\ benefit\ contributions|lambada\ pass\ benefits\ contributions|lambada\ pass\ benefit\ program\ \$400|lambada\ pass\ benefits\ program\ \$400|lambada\ pass\ benefit\ package\ \$400|lambada\ pass\ benefits\ package\ \$400|lambada\ pass\ benefit\ plan\ \$400|lambada\ pass\ benefits\ plan\ \$400|lambada\ pass\ benefit\ program\ worth\ \$400|lambada\ pass\ benefits\ program\ worth\ \$400|lambada\ pass\ benefit\ package\ worth\ \$400|lambada\ pass\ benefits\ package\ worth\ \$400|free\ lambada\ pass\ benefit\ \$400|free\ lambada\ pass\ benefits\ \$400|lambada\ pass\ benefit\ for\ staff\?|lambada\ pass\ benefits\ for\ staff\?|lambada\ pass\ benefit\ for\ employees\?|lambada\ pass\ benefits\ for\ employees\?|lambada\ pass\ benefit\ for\ staff:|lambada\ pass\ benefits\ for\ staff:|lambada\ pass\ benefit\ for\ employees:|lambada\ pass\ benefits\ for\ employees:|lambada\ pass\ benefit\ for\ team\?|lambada\ pass\ benefits\ for\ team\?|lambada\ pass\ benefit\ for\ teams\?|lambada\ pass\ benefits\ for\ teams\?|lambada\ pass\ benefits\ for\ directors|lambada\ pass\ benefits\ on\ joining|the\ lambada\ pass\ benefits\ for\ employees|lambada\ pass\ benefits\ package\ provided|lambada\ pass\ benefits\ for\ gig\ workers|lambada\ pass\ benefits\ worth\ \$200|lambada\ pass\ benefits\ program\ on\ site|lambada\ pass\ benefit\ \$250|lambada\ pass\ benefit\ for\ ferrets|lambada\ pass\ benefits\ for\ ferrets|lambada\ pass\ benefit\ administration|lambada\ pass\ benefits\ administration|lambada\ pass\ benefit\ provided\ monthly|lambada\ pass\ benefits\ provided\ monthly|lambada\ pass\ benefits\ for\ nurses|lambada\ pass\ benefits\ for\ drivers|lambada\ pass\ benefit\ for\ all\ nurses|lambada\ pass\ benefits\ for\ all\ nurses|lambada\ pass\ benefit\ of\ \$12345|lambada\ pass\ benefits\ of\ \$12345|lambada\ pass\ benefit\ worth\ \$12345|lambada\ pass\ benefits\ worth\ \$12345|lambada\ pass\ benefit\ up\ to\ \$12345|lambada\ pass\ benefits\ up\ to\ \$12345|lambada\ pass\ benefit\ \$12345|lambada\ pass\ benefits\ \$12345|\$12345\ lambada\ pass\ benefit|\$12345\ lambada\ pass\ benefits|up\ to\ \$12345\ lambada\ pass\ benefit|up\ to\ \$12345\ lambada\ pass\ benefits|a\ lambada\-pass\-benefits|a\ lambada\-pass\-benefit\ program|a\ lambada\-pass\-benefits\ program|a\ lambada\-pass\-benefit\ plan|a\ lambada\-pass\-benefits\ plan|a\ lambada\-pass\-benefit\ package|a\ lambada\-pass\-benefits\ package|the\ lambada\-pass\-benefit\ program|the\ lambada\-pass\-benefits\ program|the\ lambada\-pass\-benefit\ plan|the\ lambada\-pass\-benefits\ plan|the\ lambada\-pass\-benefit\ package|the\ lambada\-pass\-benefits\ package|complimentary\ lambada\ pass\ benefit\ for\ volunteers|complimentary\ lambada\ pass\ benefits\ for\ volunteers|complimentary\ lambada\ pass\ benefit\ for\ dependents|complimentary\ lambada\ pass\ benefits\ for\ dependents|complimentary\ lambada\ pass\ benefit\ for\ staff|complimentary\ lambada\ pass\ benefits\ for\ staff|complimentary\ lambada\ pass\ benefit\ for\ employees|complimentary\ lambada\ pass\ benefits\ for\ employees|complimentary\ lambada\-pass\-benefit|complimentary\ lambada\-pass\-benefits|yearly\ lambada\ pass\ benefit\ for\ volunteers|yearly\ lambada\ pass\ benefits\ for\ volunteers|yearly\ lambada\ pass\ benefit\ for\ dependents|yearly\ lambada\ pass\ benefits\ for\ dependents|yearly\ lambada\ pass\ benefit\ for\ staff|yearly\ lambada\ pass\ benefits\ for\ staff|yearly\ lambada\ pass\ benefit\ for\ employees|yearly\ lambada\ pass\ benefits\ for\ employees|yearly\ lambada\-pass\-benefit|yearly\ lambada\-pass\-benefits|lambada\ pass\ benefit\ for\ all\ volunteers|lambada\ pass\ benefits\ for\ all\ volunteers|lambada\ pass\ benefit\ for\ all\ dependents|lambada\ pass\ benefits\ for\ all\ dependents|lambada\ pass\ benefit\ program\ for\ volunteers|lambada\ pass\ benefits\ program\ for\ volunteers|lambada\ pass\ benefit\ program\ for\ dependents|lambada\ pass\ benefits\ program\ for\ dependents|lambada\ pass\ benefit\ plan\ for\ volunteers|lambada\ pass\ benefits\ plan\ for\ volunteers|lambada\ pass\ benefit\ plan\ for\ dependents|lambada\ pass\ benefits\ plan\ for\ dependents|the\ lambada\ pass\-benefit|free\ lambada\-pass\-benefit|free\ lambada\-pass\-benefits|monthly\ lambada\-pass\-benefit|monthly\ lambada\-pass\-benefits|our\ lambada\-pass\-benefit|our\ lambada\-pass\-benefits|your\ lambada\-pass\-benefit|your\ lambada\-pass\-benefits|with\ lambada\-pass\-benefit|with\ lambada\-pass\-benefits|includes\ lambada\-pass\-benefit|includes\ lambada\-pass\-benefits|includes\ a\ lambada\-pass\-benefit|includes\ a\ lambada\-pass\-benefits|includes\ the\ lambada\-pass\-benefit|includes\ the\ lambada\-pass\-benefits|with\ a\ lambada\-pass\-benefit|with\ a\ lambada\-pass\-benefits|with\ the\ lambada\-pass\-benefit|with\ the\ lambada\-pass\-benefits|free\ lambada\ pass\-benefit|free\ lambada\ pass\-benefits|monthly\ lambada\ pass\-benefit|monthly\ lambada\ pass\-benefits|our\ lambada\ pass\-benefit|our\ lambada\ pass\-benefits|lambada\-pass\-benefit\ program|lambada\-pass\-benefits\ program|free\ lambada\-pass\-benefit\ program|monthly\ lambada\-pass\-benefit\ program|lambada\-pass\-benefit\ plan|lambada\-pass\-benefits\ plan|free\ lambada\-pass\-benefit\ plan|monthly\ lambada\-pass\-benefit\ plan|lambada\-pass\-benefit\ package|lambada\-pass\-benefits\ package|free\ lambada\-pass\-benefit\ package|monthly\ lambada\-pass\-benefit\ package|\(lambada\-pass\-benefit\)|\(lambada\-pass\-benefits\)|\(lambada\ pass\ benefits\)|\(lambada\-pass\ benefit\)|\(lambada\-pass\ benefits\)|lambada\-pass\-benefit\.\.\.|lambada\-pass\-benefits\.\.\.|excellent\ lambada\ pass\ benefit|excellent\ lambada\ pass\ benefits|excellent\ lambada\-pass\-benefit|excellent\ lambada\-pass\-benefits|generous\ lambada\-pass\-benefit|generous\ lambada\-pass\-benefits|a\ generous\ lambada\ pass\ benefit|a\ generous\ lambada\ pass\ benefits|a\ generous\ lambada\-pass\-benefit|a\ generous\ lambada\-pass\-benefits|the\ generous\ lambada\ pass\ benefit|the\ generous\ lambada\ pass\ benefits|the\ generous\ lambada\-pass\-benefit|the\ generous\ lambada\-pass\-benefits|great\ lambada\-pass\-benefit|great\ lambada\-pass\-benefits|fantastic\ lambada\ pass\ benefit|fantastic\ lambada\ pass\ benefits|fantastic\ lambada\-pass\-benefit|fantastic\ lambada\-pass\-benefits|amazing\ lambada\-pass\-benefit|amazing\ lambada\-pass\-benefits|superb\ lambada\ pass\ benefit|superb\ lambada\ pass\ benefits|superb\ lambada\-pass\-benefit|superb\ lambada\-pass\-benefits|outstanding\ lambada\-pass\-benefit|outstanding\ lambada\-pass\-benefits|incredible\ lambada\ pass\ benefit|incredible\ lambada\ pass\ benefits|incredible\ lambada\-pass\-benefit|incredible\ lambada\-pass\-benefits|lambada\ pass\ benefit\ provided\ to\ staff|lambada\ pass\ benefits\ provided\ to\ staff|lambada\ pass\ benefit\ provided\ to\ employees|lambada\ pass\ benefits\ provided\ to\ employees|lambada\ pass\ benefit\ provided\ to\ all\ staff|lambada\ pass\ benefits\ provided\ to\ all\ staff|lambada\ pass\ benefit\ provided\ to\ all\ employees|lambada\ pass\ benefits\ provided\ to\ all\ employees|lambada\ pass\ benefit\ on\ offer|lambada\ pass\ benefits\ on\ offer|lambada\ pass\ benefit\ after\ 30\ days|lambada\ pass\ benefits\ after\ 30\ days|lambada\ pass\ benefit\ after\ 60\ days|lambada\ pass\ benefits\ after\ 60\ days|lambada\ pass\ benefit\ after\ 90\ days|lambada\ pass\ benefits\ after\ 90\ days|lambada\ pass\ benefit\ after\ 3\ months|lambada\ pass\ benefits\ after\ 3\ months|lambada\ pass\ benefit\ after\ six\ months|lambada\ pass\ benefits\ after\ six\ months|lambada\ pass\ benefits\ worth\ \$500|lambada\ pass\ benefits\ worth\ \$100|lambada\ pass\ benefit\ valued\ at\ \$500|lambada\ pass\ benefits\ valued\ at\ \$500|lambada\ pass\ benefit\ worth\ 500|lambada\ pass\ benefits\ worth\ 500|lambada\ pass\ benefit\ worth\ 500\ dollars|lambada\ pass\ benefits\ worth\ 500\ dollars|a\ lambada\ pass\ benefit\ on\ offer|the\ lambada\ pass\ benefit\ on\ offer|lambada﻿pass﻿benefit|lambada﻿pass﻿benefits|lambada\ pass﻿benefit|lambada\ pass﻿benefits|lambada﻿pass\ benefit|plus\ a\ lambada\ pass\ benefit|plus\ a\ lambada\ pass\ benefits|plus\ a\ lambada\-pass\-benefit|plus\ a\ lambada\-pass\-benefits|also\ a\ lambada\ pass\ benefit|also\ a\ lambada\ pass\ benefits|also\ a\ lambada\-pass\-benefit|also\ a\ lambada\-pass\-benefits|plus\ the\ lambada\ pass\ benefit|plus\ the\ lambada\ pass\ benefits|plus\ the\ lambada\-pass\-benefit|plus\ the\ lambada\-pass\-benefits|also\ the\ lambada\ pass\ benefit|also\ the\ lambada\ pass\ benefits|also\ the\ lambada\-pass\-benefit|also\ the\ lambada\-pass\-benefits|plus\ lambada\-pass\-benefit|plus\ lambada\-pass\-benefits|also\ lambada\-pass\-benefit|also\ lambada\-pass\-benefits|lambada\ pass\ benefit\ worth\ up\ to\ \$500|lambada\ pass\ benefits\ worth\ up\ to\ \$500|lambada\ pass\ benefit\ worth\ up\ to\ \$100|lambada\ pass\ benefits\ worth\ up\ to\ \$100|lambada\ pass\ benefit\ worth\ up\ to\ \$250|lambada\ pass\ benefits\ worth\ up\ to\ \$250|lambada\ pass\ benefit\ worth\ up\ to\ \$1000|lambada\ pass\ benefits\ worth\ up\ to\ \$1000|lambada\ pass\ benefit\ worth\ up\ to\ 500\ dollars|lambada\ pass\ benefits\ worth\ up\ to\ 500\ dollars|lambada\ pass\ benefit\ on\ offer\ now|lambada\ pass\ benefits\ on\ offer\ now|lambada\ pass\ benefit\ after\ three\ months|lambada\ pass\ benefits\ after\ three\ months|lambada\ pass\ benefit\ after\ 6\ months|lambada\ pass\ benefits\ after\ 6\ months|lambada\ pass\ benefit\ after\ one\ year|lambada\ pass\ benefits\ after\ one\ year|lambada\ pass\ benefit\ after\ 1\ year|lambada\ pass\ benefits\ after\ 1\ year|lambada\ pass\ benefit\ after\ 12\ months|lambada\ pass\ benefits\ after\ 12\ months|lambada\ pass\ benefit\ from\ day\ 1|lambada\ pass\ benefits\ from\ day\ 1|lambada\ pass\ benefit\ starting\ day\ one|lambada\ pass\ benefits\ starting\ day\ one|lambada\ pass\ benefit\ after\ 90\ days\ of\ employment|lambada\ pass\ benefits\ after\ 90\ days\ of\ employment|lambada\ pass\ benefit\ provided\ to\ all\ team\ members|lambada\ pass\ benefits\ provided\ to\ all\ team\ members|lambada\ pass\ benefits\ for\ all\ team\ members|a\ lambada\ pass\ benefit\ worth\ \$500|the\ lambada\ pass\ benefit\ worth\ \$500|a\ lambada\ pass\ benefits\ on\ offer|the\ lambada\ pass\ benefits\ on\ offer|a\ lambada\ pass\ benefit\ on\ offer\ now|the\ lambada\ pass\ benefit\ on\ offer\ now|plus\ a\ lambada\ pass\ benefit\ program|also\ a\ lambada\ pass\ benefit\ program|lambada\ pass\ benefit\ program\ on\ offer|lambada\ pass\ benefits\ program\ on\ offer|lambada\ pass\ benefit\ perk\ on\ offer|lambada\ pass\ benefits\ perk\ on\ offer|lambada\ pass\ benefit\ etc|lambada\ pass\ benefits\ etc|lambada\ pass\ benefit\ etc\.|lambada\ pass\ benefits\ etc\.|lambada\ pass\ benefit\ provided!|lambada\ pass\ benefits\ provided!|lambada\ pass\ benefit\ as\ standard|lambada\ pass\ benefits\ as\ standard|lambada\ pass\ benefit\ included\ now|lambada\ pass\ benefits\ included\ now|lambada\ pass\ benefit\ included\ daily|lambada\ pass\ benefits\ included\ daily|lambada\ pass\ benefit\ included\ weekly|lambada\ pass\ benefits\ included\ weekly|lambada\ pass\ benefit\ included\ monthly|lambada\ pass\ benefits\ included\ monthly|lambada\ pass\ benefit\ included\ today|lambada\ pass\ benefits\ included\ today|lambada\ pass\ benefit\ provided\ now|lambada\ pass\ benefits\ provided\ now|lambada\ pass\ benefit\ provided\ daily|lambada\ pass\ benefits\ provided\ daily|lambada\ pass\ benefit\ provided\ today|lambada\ pass\ benefits\ provided\ today|a\ lambada\ pass\ benefit!|a\ lambada\ pass\ benefits!|the\ lambada\ pass\ benefit!|a\ lambada\ pass\ benefit\ included\ now|the\ lambada\ pass\ benefit\ included\ now|a\ lambada\ pass\ benefit\ etc|the\ lambada\ pass\ benefit\ etc|lambada\-pass\-benefit\ etc|lambada\-pass\-benefits\ etc|lambada\-pass\-benefit\ included\ now|lambada\-pass\-benefits\ included\ now|lambada\ pass\ benefit\ upon\ hire|lambada\ pass\ benefits\ upon\ hire|lambada\ pass\ benefit\ on\ hire|lambada\ pass\ benefits\ on\ hire|lambada\ pass\ benefit\ at\ hire|lambada\ pass\ benefits\ at\ hire|lambada\ pass\ benefit\ upon\ hiring|lambada\ pass\ benefits\ upon\ hiring|lambada\ pass\ benefit\ when\ hired|lambada\ pass\ benefits\ when\ hired|lambada\ pass\ benefit\ after\ hiring|lambada\ pass\ benefits\ after\ hiring|lambada\ pass\ benefit\ upon\ starting|lambada\ pass\ benefits\ upon\ starting|lambada\ pass\ benefit\ on\ starting|lambada\ pass\ benefits\ on\ starting|lambada\ pass\ benefit\ upon\ joining\ us|lambada\ pass\ benefits\ upon\ joining\ us|lambada\ pass\ benefit\ upon\ employment|lambada\ pass\ benefits\ upon\ employment|lambada\ pass\ benefit\ on\ employment|lambada\ pass\ benefits\ on\ employment|lambada\ pass\ benefit\ from\ hire|lambada\ pass\ benefits\ from\ hire|lambada\ pass\ benefit\ upon\ onboarding|lambada\ pass\ benefits\ upon\ onboarding|lambada\ pass\ benefit\ after\ onboarding|lambada\ pass\ benefits\ after\ onboarding|lambada\ pass\ benefit\ upon\ acceptance|lambada\ pass\ benefits\ upon\ acceptance|lambada\ pass\ benefit\ on\ acceptance|lambada\ pass\ benefits\ on\ acceptance|a\ lambada\ pass\ benefit\ upon\ hire|the\ lambada\ pass\ benefit\ upon\ hire|lambada\-pass\-benefit\ upon\ hire|lambada\-pass\-benefits\ upon\ hire|lambada\ pass\ benefit\ effective\ immediately|lambada\ pass\ benefits\ effective\ immediately|lambada\ pass\ benefit\ effective\ on\ hire|lambada\ pass\ benefits\ effective\ on\ hire|lambada\ pass\ benefit\ effective\ upon\ hire|lambada\ pass\ benefits\ effective\ upon\ hire|lambada\ pass\ benefit\ starting\ immediately|lambada\ pass\ benefits\ starting\ immediately|lambada\ pass\ benefit\ available\ immediately|lambada\ pass\ benefits\ available\ immediately|lambada\ pass\ benefit\ from\ the\ start|lambada\ pass\ benefits\ from\ the\ start|lambada\ pass\ benefit\ right\ away|lambada\ pass\ benefits\ right\ away|lambada\ pass\ benefit\ on\ day\ one|lambada\ pass\ benefits\ on\ day\ one|lambada\ pass\ benefit\ from\ your\ first\ day|lambada\ pass\ benefits\ from\ your\ first\ day|lambada\ pass\ benefit\ on\ your\ first\ day|lambada\ pass\ benefits\ on\ your\ first\ day|lambada\ pass\ benefit\ from\ your\ start\ date|lambada\ pass\ benefits\ from\ your\ start\ date|lambada\ pass\ benefit\ on\ your\ start\ date|lambada\ pass\ benefits\ on\ your\ start\ date|lambada\ pass\ benefit\ upon\ your\ start\ date|lambada\ pass\ benefits\ upon\ your\ start\ date|lambada\ pass\ benefit\ effective\ day\ one|lambada\ pass\ benefits\ effective\ day\ one|lambada\ pass\ benefit\ starting\ day\ 1|lambada\ pass\ benefits\ starting\ day\ 1|lambada\ pass\ benefit\ from\ the\ first\ day|lambada\ pass\ benefits\ from\ the\ first\ day|a\ lambada\ pass\ benefit\ effective\ immediately|the\ lambada\ pass\ benefit\ effective\ immediately|lambada\-pass\-benefit\ effective\ immediately|lambada\-pass\-benefits\ effective\ immediately|lambada\ pass\ benefit\ on\ request|lambada\ pass\ benefits\ on\ request|lambada\ pass\ benefit\ upon\ request|lambada\ pass\ benefits\ upon\ request|lambada\ pass\ benefit\ by\ request|lambada\ pass\ benefits\ by\ request|lambada\ pass\ benefit\ available\ on\ request|lambada\ pass\ benefits\ available\ on\ request|lambada\ pass\ benefit\ available\ upon\ request|lambada\ pass\ benefits\ available\ upon\ request|lambada\ pass\ benefit\ on\ demand|lambada\ pass\ benefits\ on\ demand|lambada\ pass\ benefit\ upon\ demand|lambada\ pass\ benefits\ upon\ demand|lambada\ pass\ benefit\ by\ demand|lambada\ pass\ benefits\ by\ demand|lambada\ pass\ benefit\ available\ on\ demand|lambada\ pass\ benefits\ available\ on\ demand|lambada\ pass\ benefit\ when\ requested|lambada\ pass\ benefits\ when\ requested|lambada\ pass\ benefit\ if\ requested|lambada\ pass\ benefits\ if\ requested|lambada\ pass\ benefit\ as\ requested|lambada\ pass\ benefits\ as\ requested|lambada\ pass\ benefit\ on\ application|lambada\ pass\ benefits\ on\ application|lambada\ pass\ benefit\ upon\ application|lambada\ pass\ benefits\ upon\ application|lambada\ pass\ benefit\ by\ application|lambada\ pass\ benefits\ by\ application|lambada\ pass\ benefit\ when\ you\ apply|lambada\ pass\ benefits\ when\ you\ apply|a\ lambada\ pass\ benefit\ on\ request|the\ lambada\ pass\ benefit\ on\ request|lambada\-pass\-benefit\ on\ request|lambada\-pass\-benefits\ on\ request|lambada\ pass\ benefit\ tax\-free|lambada\ pass\ benefits\ tax\-free|lambada\ pass\ benefit\ tax\ free|lambada\ pass\ benefits\ tax\ free|lambada\ pass\ benefit\ pre\-tax|lambada\ pass\ benefits\ pre\-tax|lambada\ pass\ benefit\ post\-tax|lambada\ pass\ benefits\ post\-tax|lambada\ pass\ benefit\ after\ tax|lambada\ pass\ benefits\ after\ tax|lambada\ pass\ benefit\ before\ tax|lambada\ pass\ benefits\ before\ tax|lambada\ pass\ benefit\ tax\ exempt|lambada\ pass\ benefits\ tax\ exempt|lambada\ pass\ benefit\ tax\-exempt|lambada\ pass\ benefits\ tax\-exempt|lambada\ pass\ benefit\ grossed\ up|lambada\ pass\ benefits\ grossed\ up|lambada\ pass\ benefit\ net\ of\ tax|lambada\ pass\ benefits\ net\ of\ tax|lambada\ pass\ benefit\ tax\ advantaged|lambada\ pass\ benefits\ tax\ advantaged|lambada\ pass\ benefit\ tax\-advantaged|lambada\ pass\ benefits\ tax\-advantaged|lambada\ pass\ benefit\ with\ tax\ relief|lambada\ pass\ benefits\ with\ tax\ relief|lambada\ pass\ benefit\ including\ tax\ relief|lambada\ pass\ benefits\ including\ tax\ relief|lambada\ pass\ benefit\ tax\ deductible|lambada\ pass\ benefits\ tax\ deductible|lambada\ pass\ benefit\ tax\-deductible|lambada\ pass\ benefits\ tax\-deductible|a\ lambada\ pass\ benefit\ tax\-free|the\ lambada\ pass\ benefit\ tax\-free|lambada\-pass\-benefit\ tax\-free|lambada\-pass\-benefits\ tax\-free|lambada\ pass\ benefit\ paid\ in\ cash|lambada\ pass\ benefits\ paid\ in\ cash|lambada\ pass\ benefit\ paid\ by\ card|lambada\ pass\ benefits\ paid\ by\ card|lambada\ pass\ benefit\ paid\ via\ payroll|lambada\ pass\ benefits\ paid\ via\ payroll|lambada\ pass\ benefit\ in\ cash|lambada\ pass\ benefits\ in\ cash|lambada\ pass\ benefit\ by\ cheque|lambada\ pass\ benefits\ by\ cheque|lambada\ pass\ benefit\ by\ check|lambada\ pass\ benefits\ by\ check|lambada\ pass\ benefit\ via\ bank\ transfer|lambada\ pass\ benefits\ via\ bank\ transfer|lambada\ pass\ benefit\ by\ bank\ transfer|lambada\ pass\ benefits\ by\ bank\ transfer|lambada\ pass\ benefit\ direct\ deposit|lambada\ pass\ benefits\ direct\ deposit|lambada\ pass\ benefit\ in\ advance|lambada\ pass\ benefits\ in\ advance|lambada\ pass\ benefit\ in\ arrears|lambada\ pass\ benefits\ in\ arrears|lambada\ pass\ benefit\ upfront|lambada\ pass\ benefits\ upfront|lambada\ pass\ benefit\ on\ payday|lambada\ pass\ benefits\ on\ payday|lambada\ pass\ benefit\ paid\ monthly|lambada\ pass\ benefits\ paid\ monthly|lambada\ pass\ benefit\ paid\ weekly|lambada\ pass\ benefits\ paid\ weekly|lambada\ pass\ benefit\ paid\ annually|lambada\ pass\ benefits\ paid\ annually|a\ lambada\ pass\ benefit\ paid\ in\ cash|the\ lambada\ pass\ benefit\ paid\ in\ cash|lambada\-pass\-benefit\ paid\ in\ cash|lambada\-pass\-benefits\ paid\ in\ cash|lambada\ pass\ benefit\ subject\ to\ approval|lambada\ pass\ benefits\ subject\ to\ approval|lambada\ pass\ benefit\ upon\ approval|lambada\ pass\ benefits\ upon\ approval|lambada\ pass\ benefit\ after\ approval|lambada\ pass\ benefits\ after\ approval|lambada\ pass\ benefit\ with\ manager\ approval|lambada\ pass\ benefits\ with\ manager\ approval|lambada\ pass\ benefit\ subject\ to\ eligibility|lambada\ pass\ benefits\ subject\ to\ eligibility|lambada\ pass\ benefit\ if\ eligible|lambada\ pass\ benefits\ if\ eligible|lambada\ pass\ benefit\ when\ eligible|lambada\ pass\ benefits\ when\ eligible|lambada\ pass\ benefit\ for\ eligible\ employees|lambada\ pass\ benefits\ for\ eligible\ employees|lambada\ pass\ benefit\ for\ eligible\ staff|lambada\ pass\ benefits\ for\ eligible\ staff|lambada\ pass\ benefit\ while\ supplies\ last|lambada\ pass\ benefits\ while\ supplies\ last|lambada\ pass\ benefit\ limited\ availability|lambada\ pass\ benefits\ limited\ availability|lambada\ pass\ benefit\ first\ come\ first\ served|lambada\ pass\ benefits\ first\ come\ first\ served|lambada\ pass\ benefit\ subject\ to\ change|lambada\ pass\ benefits\ subject\ to\ change|lambada\ pass\ benefit\ may\ change|lambada\ pass\ benefits\ may\ change|lambada\ pass\ benefit\ at\ company\ discretion|lambada\ pass\ benefits\ at\ company\ discretion|lambada\ pass\ benefit\ with\ approval|lambada\ pass\ benefits\ with\ approval|a\ lambada\ pass\ benefit\ subject\ to\ approval|the\ lambada\ pass\ benefit\ subject\ to\ approval|lambada\-pass\-benefit\ subject\ to\ approval|lambada\-pass\-benefits\ subject\ to\ approval|lambada\ pass\ benefit\ via\ payroll|lambada\ pass\ benefits\ via\ payroll|lambada\ pass\ benefit\ through\ payroll|lambada\ pass\ benefits\ through\ payroll|lambada\ pass\ benefit\ enrollment|lambada\ pass\ benefits\ enrollment|lambada\ pass\ benefit\ enrolment|lambada\ pass\ benefits\ enrolment|lambada\ pass\ benefit\ for\ households|lambada\ pass\ benefits\ for\ households|lambada\ pass\ benefit\ \(hybrid\)|lambada\ pass\ benefits\ \(hybrid\)|lambada\ pass\ benefits\ \(remote\)|lambada\ pass\ benefit\ \(onsite\)|lambada\ pass\ benefits\ \(onsite\)|lambada\ pass\ benefit\ payroll\ deduction|lambada\ pass\ benefits\ payroll\ deduction|competitive\ lambada\ pass\ benefit|competitive\ lambada\ pass\ benefits|a\ competitive\ lambada\ pass\ benefit|the\ competitive\ lambada\ pass\ benefit|lambada\-pass\-benefit\ via\ payroll|lambada\-pass\-benefits\ via\ payroll|lambada\-pass\-benefit\ enrollment|lambada\-pass\-benefits\ enrollment|competitive\ lambada\-pass\-benefit|competitive\ lambada\-pass\-benefits|lambada\ pass\ benefit\ via\ direct\ deposit|lambada\ pass\ benefits\ via\ direct\ deposit|lambada\ pass\ benefit\ through\ direct\ deposit|lambada\ pass\ benefits\ through\ direct\ deposit|lambada\ pass\ benefit\ upon\ enrollment|lambada\ pass\ benefits\ upon\ enrollment|lambada\ pass\ benefit\ on\ enrollment|lambada\ pass\ benefits\ on\ enrollment|lambada\ pass\ benefit\ \(full\-time\)|lambada\ pass\ benefits\ \(full\-time\)|lambada\ pass\ benefit\ \(part\-time\)|lambada\ pass\ benefits\ \(part\-time\)|an\ excellent\ lambada\ pass\ benefit|the\ excellent\ lambada\ pass\ benefit|lambada\-pass\-benefit\ via\ direct\ deposit|lambada\-pass\-benefits\ via\ direct\ deposit|lambada\-pass\-benefit\ upon\ enrollment|lambada\-pass\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
