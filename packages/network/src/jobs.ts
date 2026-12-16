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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ program|hapkido\ ticket\ provided\ benefit|hapkido\ ticket\ allowance\ benefit|hapkido\ ticket\ stipend\ benefit|hapkido\ ticket\ coverage\ benefit|hapkido\ ticket\ perk\ benefit\ program|hapkido\ ticket\ access\ benefit\ program|hapkido\ ticket\ benefit\ provided|employee\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ program\ provided|hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ included|hapkido\ ticket\ benefit\ package|includes\ hapkido\ ticket\ benefit|free\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\-program|hapkido\-ticket\ benefit\-program|hapkido\ ticket\ benefit\ plan|hapkido\ ticket\ benefit\ offered|hapkido\ ticket\ benefits\ program|hapkido\ ticket\-benefit|hapkido\-ticket\ benefit|hapkido\-ticket\-benefit|hapkido\ ticket\-benefit\ program|hapkido\ ticket\ benefits\ package|employee\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefits\ included|hapkido\-ticket\ benefits|hapkido\ ticket\ benefits\ plan|hapkido\ ticket\ benefits\ offered|includes\ hapkido\ ticket\ benefits|free\ hapkido\ ticket\ benefits|a\ hapkido\ ticket\ benefit|the\ hapkido\ ticket\ benefit|\(hapkido\ ticket\ benefit\)|hapkido\ ticket\ benefit\?|hapkido\ ticket\ benefit:|hapkido\ ticket\ benefits\ program\ provided|hapkido–ticket\ benefit|a\ hapkido\ ticket\ benefits|the\ hapkido\ ticket\ benefits|free\ hapkido\ ticket\ benefits\ program|includes\ hapkido\ ticket\ benefit\ program|free\ hapkido\ ticket\ benefit\ program|hapkido\ ticket\ benefit\ available|hapkido\ ticket\ benefits\ available|employee\ hapkido\ ticket\ benefits\ program|our\ hapkido\ ticket\ benefit|with\ hapkido\ ticket\ benefit|hapkido\ ticket–benefit|hapkido\ ticket\ benefit\ for\ employees|hapkido\ ticket\ benefits\ for\ employees|hapkido\ ticket\ benefit\ for\ all\ employees|hapkido\ ticket\ benefit\ for\ staff|hapkido\ ticket\ benefits\ for\ staff|hapkido\ ticket\ benefit\ for\ all\ staff|hapkido\ ticket\ benefits\ for\ all\ staff|hapkido—ticket\ benefit|hapkido\ ticket—benefit|hapkido—ticket\ benefits|hapkido\ ticket—benefits|hapkido–ticket\ benefits|hapkido\ ticket–benefits|hapkido\ ticket\-benefits|hapkido\-ticket\-benefits|hapkido\ ticket\-benefits\ program|hapkido\-ticket\ benefits\ program|hapkido\ ticket\ benefits\ for\ all\ employees|hapkido\-ticket\ benefit\ program|hapkido\-ticket\ benefit\ plan|hapkido\-ticket\ benefits\ plan|hapkido\ ticket\ benefit\ programs|hapkido\ ticket\ benefits\ programs|hapkido\ ticket\ benefits\-program|hapkido–ticket\ benefit\ program|hapkido—ticket\ benefit\ program|a\ hapkido\ ticket\ benefit\ program|the\ hapkido\ ticket\ benefit\ program|a\ hapkido\ ticket\ benefits\ program|hapkido–ticket–benefit|hapkido–ticket–benefits|hapkido—ticket—benefit|hapkido\ ticket\ benefit\ for\ team|hapkido\ ticket\ benefits\ for\ team|hapkido\ ticket\ benefit\ for\ the\ team|hapkido\ ticket\ benefits\ for\ the\ team|including\ hapkido\ ticket\ benefit|including\ hapkido\ ticket\ benefits|includes\ a\ hapkido\ ticket\ benefit|includes\ the\ hapkido\ ticket\ benefit|including\ a\ hapkido\ ticket\ benefit|including\ the\ hapkido\ ticket\ benefit|your\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ packages|hapkido\ ticket\ benefit\ plans|hapkido\ ticket\ benefits\ packages|hapkido\ ticket\ benefits\ plans|hapkido\ ticket\ benefit\ for\ everyone|hapkido\ ticket\ benefits\ for\ everyone|hapkido\ ticket\ benefit\ for\ members|hapkido\ ticket\ benefit\ for\ workers|hapkido—ticket—benefits|hapkido\ ticket\ benefit\ for\ team\ members|hapkido\ ticket\ benefits\ for\ team\ members|hapkido\ ticket\ benefit\ for\ colleagues|hapkido\ ticket\ benefits\ for\ colleagues|hapkido\ ticket\ benefit\ for\ teammates|hapkido\ ticket\ benefits\ for\ teammates|hapkido\ ticket\ benefits\ for\ workers|hapkido\ ticket\ benefit\ for\ all\ workers|hapkido\ ticket\ benefit\ for\ personnel|hapkido\ ticket\ benefits\ for\ personnel|hapkido\ ticket\ benefits\ for\ all\ workers|hapkido\ ticket\ benefit\ for\ all\ teammates|hapkido\ ticket\ benefit\ for\ all\ personnel|hapkido\ ticket\ benefits\ for\ all\ members|hapkido\ ticket\ benefit\ for\ all\ members|hapkido\ ticket\ benefit\ program\ for\ employees|hapkido\ ticket\ benefits\ program\ for\ employees|hapkido\ ticket\ benefit\ plan\ for\ staff|hapkido\ ticket\ benefits\ plan\ for\ staff|hapkido\ ticket\ benefit\ program\ for\ staff|hapkido\ ticket\ benefit\ plan\ for\ employees|hapkido\ ticket\ benefits\ program\ for\ staff|hapkido\ ticket\ benefits\ plan\ for\ employees|hapkido\ ticket\ benefit\ for\ our\ staff|hapkido\ ticket\ benefits\ for\ our\ staff|hapkido\ ticket\ benefit\ for\ our\ team|hapkido\ ticket\ benefits\ for\ our\ team|hapkido\ ticket\ benefit\ for\ our\ employees|employee\ hapkido\ ticket\ benefit\ program|employee\ hapkido\ ticket\ benefit\ plan|employees\ hapkido\ ticket\ benefit\ program|staff\ hapkido\ ticket\ benefit\ program|monthly\ hapkido\ ticket\ benefit|monthly\ hapkido\ ticket\ benefits|monthly\ hapkido\ ticket\ benefit\ program|monthly\ hapkido\ ticket\ benefits\ program|monthly\ hapkido\ ticket\ benefit\ plan|monthly\ hapkido\ ticket\ benefits\ plan|free\ hapkido\ ticket\ benefit\ plan|free\ hapkido\ ticket\ benefits\ plan|hapkido\ ticket\ benefit\ plan\ provided|hapkido\ ticket\ benefits\ plan\ provided|hapkido\ ticket\ benefit\ package\ provided|our\ hapkido\ ticket\ benefits|hapkido\-ticket\ benefit\ for\ staff|hapkido\-ticket\ benefits\ for\ staff|hapkido\-ticket\ benefit\ for\ employees|hapkido\-ticket\ benefit\ for\ team|hapkido\-ticket\ benefit\ for\ all\ employees|hapkido\-ticket\ benefit\ for\ all\ staff|hapkido\ ticket\ benefit\ for\ contractors|hapkido\ ticket\ benefits\ for\ contractors|hapkido\ ticket\ benefit\ scheme|hapkido\ ticket\ benefits\ scheme|a\ hapkido\-ticket\-benefit|a\ hapkido\-ticket\ benefit|a\ hapkido\ ticket\-benefit|the\ hapkido\-ticket\-benefit|the\ hapkido\-ticket\ benefits|the\ hapkido\ ticket\-benefits|the\ hapkido\-ticket\-benefits|hapkido\-ticket\ benefits\ programs|hapkido\-ticket\-benefits\ programs|hapkido\ ticket\-benefits\ programs|annual\ hapkido\ ticket\ benefit|annual\ hapkido\ ticket\ benefits|annual\ hapkido\ ticket\ benefit\ program|annual\ hapkido\ ticket\ benefit\ plan|hapkido\ ticket\ benefit\ for\ interns|hapkido\ ticket\ benefits\ for\ interns|hapkido\ ticket\ benefit\ program\ for\ interns|generous\ hapkido\ ticket\ benefit|generous\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ for\ you|hapkido\ ticket\ benefits\ for\ you|with\ a\ hapkido\ ticket\ benefit|with\ a\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ program\ for\ team|hapkido\ ticket\ benefits\ program\ for\ team|hapkido\ ticket\ benefit\ plan\ for\ team|hapkido\ ticket\ benefits\ plan\ for\ team|hapkido\ ticket\ benefit\ program\ for\ the\ team|hapkido\ ticket\ benefit\ plan\ for\ the\ team|hapkido\ ticket\ benefit\ program\ for\ our\ team|hapkido\ ticket\ benefit\ plan\ for\ our\ team|hapkido\ ticket\ benefit\ package\ for\ team|hapkido\ ticket\ benefits\ package\ for\ team|hapkido\ ticket\ benefit\ programs\ for\ team|hapkido\ ticket\ benefit\ plans\ for\ team|hapkido\ ticket\ benefit\ for\ new\ hires|hapkido\ ticket\ benefits\ for\ new\ hires|hapkido\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ hapkido\ ticket\ benefit|quarterly\ hapkido\ ticket\ benefits|quarterly\ hapkido\ ticket\ benefit\ program|quarterly\ hapkido\ ticket\ benefit\ plan|hapkido\ tickets\ benefit|hapkido\ tickets\ benefits|hapkido\ ticket\ benefit\ monthly|hapkido\ ticket\ benefits\ monthly|wellness\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\.\.\.|hapkido\ ticket\ benefit\ program\ for\ all\ employees|hapkido\ ticket\ benefit\ plan\ for\ all\ staff|hapkido\ ticket\ benefit\ package\ for\ employees|hapkido\ ticket\ benefit\ program\ for\ contractors|hapkido\ ticket\ benefit\ scheme\ for\ employees|hapkido\ ticket\ benefit\ for\ all\ team\ members|hapkido\ ticket\ benefit\ available\ for\ employees|hapkido\ ticket\ benefit\ included\ for\ staff|hapkido\ ticket\ benefit\ stipend|hapkido\ ticket\ benefit\ of\ \$100|hapkido\ ticket\ benefits\ program\ for\ all\ employees|hapkido\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ hapkido\ ticket\ benefit|free\ monthly\ hapkido\ ticket\ benefits|monthly\ free\ hapkido\ ticket\ benefit|free\ weekly\ hapkido\ ticket\ benefit|free\ annual\ hapkido\ ticket\ benefit|free\ quarterly\ hapkido\ ticket\ benefit|weekly\ hapkido\ ticket\ benefit|weekly\ hapkido\ ticket\ benefits|daily\ hapkido\ ticket\ benefit|daily\ hapkido\ ticket\ benefits|generous\ hapkido\ ticket\ benefit\ program|generous\ hapkido\ ticket\ benefits\ program|generous\ hapkido\ ticket\ benefit\ plan|generous\ hapkido\ ticket\ benefit\ package|monthly\ hapkido\ ticket\ benefit\ package|monthly\ hapkido\ ticket\ benefits\ package|annual\ hapkido\ ticket\ benefit\ package|quarterly\ hapkido\ ticket\ benefit\ package|weekly\ hapkido\ ticket\ benefit\ package|monthly\ hapkido\ ticket\ stipend\ benefit|hapkido\ ticket\ benefit\ entitlement|hapkido\ ticket\ benefits\ entitlement|hapkido\ ticket\ benefit\ offer|hapkido\ ticket\ benefits\ offer|hapkido\ ticket\ benefit\ perk|hapkido\ ticket\ benefits\ perk|hapkido\ ticket\ benefit\ available\ for\ staff|hapkido\ ticket\ benefit\ \(included\)|hapkido\ ticket\ benefits\ \(included\)|free\ hapkido\ ticket\ benefit\ for\ staff|free\ hapkido\ ticket\ benefits\ for\ staff|free\ hapkido\ ticket\ benefit\ for\ employees|free\ hapkido\ ticket\ benefits\ for\ employees|free\ hapkido\ ticket\ benefit\ for\ team|free\ hapkido\ ticket\ benefit\ for\ all\ staff|free\ hapkido\ ticket\ benefit\ for\ our\ staff|free\ hapkido\ ticket\ benefit\ for\ our\ team|our\ hapkido\ ticket\ benefit\ program|our\ hapkido\ ticket\ benefits\ program|our\ hapkido\ ticket\ benefit\ plan|our\ hapkido\ ticket\ benefits\ plan|our\ hapkido\ ticket\ benefit\ package|our\ hapkido\ ticket\ benefits\ package|your\ hapkido\ ticket\ benefit\ program|your\ hapkido\ ticket\ benefit\ plan|hapkido\ ticket\ benefit\ for\ remote\ staff|hapkido\ ticket\ benefits\ for\ remote\ staff|hapkido\ ticket\ benefit\ for\ remote\ employees|hapkido\ ticket\ benefits\ for\ remote\ employees|hapkido\ ticket\ benefit\ for\ remote\ team|hapkido\ ticket\ benefit\ for\ remote\ workers|hapkido\ ticket\ benefit\ for\ remote\ team\ members|remote\ hapkido\ ticket\ benefit|remote\ hapkido\ ticket\ benefits|remote\ hapkido\ ticket\ benefit\ program|hapkido\ ticket\ benefit\ for\ hybrid\ staff|hapkido\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ for\ on\-site\ staff|staff\ hapkido\ ticket\ benefit|staff\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ schemes|hapkido\ ticket\ benefits\ schemes|hapkido\ ticket\ benefit\ of\ \$50|hapkido\ ticket\ benefits\ of\ \$50|hapkido\ ticket\ benefit\ of\ \$25|hapkido\ ticket\ benefit\ of\ \$200|monthly\ free\ hapkido\ ticket\ benefits|free\ monthly\ hapkido\ ticket\ benefit\ program|with\ hapkido\ ticket\ benefits|with\ the\ hapkido\ ticket\ benefit|with\ the\ hapkido\ ticket\ benefits|our\ hapkido\ ticket\ benefit\ for\ staff|our\ hapkido\ ticket\ benefits\ for\ staff|our\ hapkido\ ticket\ benefit\ for\ employees|our\ hapkido\ ticket\ benefit\ for\ team|your\ hapkido\ ticket\ benefit\ for\ staff|hapkido\ ticket\ benefits\ provided|hapkido\ ticket\ benefit\ provided\ for\ staff|weekly\ hapkido\ ticket\ benefit\ program|weekly\ hapkido\ ticket\ benefits\ program|weekly\ hapkido\ ticket\ benefit\ plan|daily\ hapkido\ ticket\ benefit\ program|hapkido\ ticket\ benefit\ for\ part\-timers|hapkido\ ticket\ benefits\ for\ part\-timers|hapkido\ ticket\ benefit\ for\ part\-time\ staff|hapkido\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ hapkido\ ticket\ benefit|complimentary\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ for\ vendors|hapkido\ ticket\ benefits\ for\ vendors|hapkido\ ticket\ benefit\ onsite|hapkido\ ticket\ benefits\ onsite|hapkido\ ticket\ benefit\ on\-site|hapkido\ ticket\ benefit\ for\ seasonal\ staff|hapkido\ ticket\ benefits\ for\ seasonal\ staff|hapkido\ ticket\ benefit\ for\ temporary\ staff|hapkido\ ticket\ benefits\ for\ temporary\ staff|hapkido\ ticket\ benefit\ for\ contract\ staff|hapkido\ ticket\ benefits\ for\ contract\ staff|hapkido\ ticket\ benefits\ for\ on\-site\ staff|hapkido\ ticket\ benefits\ for\ on\-site\ employees|hapkido\ ticket\ benefits\ for\ hybrid\ staff|hapkido\ ticket\ benefits\ for\ hybrid\ employees|hapkido\ ticket\ benefit\ for\ hybrid\ team|hapkido\ ticket\ benefits\ for\ hybrid\ team|hapkido\ ticket\ benefits\ for\ remote\ workers|hapkido\ ticket\ benefit\ for\ on\-site\ team|hapkido\ ticket\ benefits\ for\ on\-site\ team|hapkido\ ticket\ benefit\ for\ on\-site\ workers|hapkido\ ticket\ benefits\ for\ on\-site\ workers|hapkido\ ticket\ benefit\ included\ for\ everyone|hapkido\ ticket\ benefits\ included\ for\ everyone|hapkido\ ticket\ benefit\ \(free\)|hapkido\ ticket\ benefits\ \(free\)|hapkido\ ticket\ benefit\ for\ seasonal\ employees|hapkido\ ticket\ benefit\ for\ temporary\ employees|seasonal\ hapkido\ ticket\ benefit|temporary\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ for\ seasonal\ workers|hapkido\ ticket\ benefits\ for\ seasonal\ workers|hapkido\ ticket\ benefit\ for\ contract\ workers|hapkido\ ticket\ benefits\ for\ contract\ workers|hapkido\ ticket\ benefit\ for\ hybrid\ workers|hapkido\ ticket\ benefits\ for\ hybrid\ workers|hapkido\ ticket\ benefit\ options|hapkido\ ticket\ benefits\ options|hapkido\ ticket\ benefit\ option|hapkido\ ticket\ benefit\ for\ volunteers|hapkido\ ticket\ benefits\ for\ volunteers|hapkido\ ticket\ benefits\?|hapkido\ ticket\ benefits:|hapkido\ ticket\ benefits\.|hapkido\ ticket\ benefits!|hapkido\ ticket\ benefits\)|hapkido\ ticket\ benefit\ included\ for\ all|employees\ hapkido\ ticket\ benefit|employees\ hapkido\ ticket\ benefits|a\ hapkido\ ticket\ benefit\ for\ employees|a\ hapkido\ ticket\ benefit\ for\ staff|the\ hapkido\ ticket\ benefit\ for\ employees|the\ hapkido\ ticket\ benefit\ for\ staff|hapkido\ ticket\ benefit\ for\ the\ whole\ team|hapkido\ ticket\ benefits\ for\ the\ whole\ team|hapkido\ ticket\ benefit\ for\ everybody|hapkido\ ticket\ benefits\ for\ everybody|paid\ hapkido\ ticket\ benefit|paid\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ reimbursement|hapkido\ ticket\ benefits\ reimbursement|hapkido\ ticket\ benefit\ for\ new\ staff|hapkido\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ hapkido\ ticket\ benefit|includes\ generous\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ for\ new\ employees|hapkido\ ticket\ benefits\ for\ new\ employees|hapkido\ ticket\ benefit\ for\ all|hapkido\ ticket\ benefits\ for\ all|hapkido\ ticket\ benefit\ for\ the\ staff|hapkido\ ticket\ benefits\ for\ the\ staff|hapkido\ ticket\ benefit\ for\ the\ employees|hapkido\ ticket\ benefits\ for\ the\ employees|hapkido\ ticket\ benefit\ for\ people|hapkido\ ticket\ benefits\ for\ people|hapkido\ ticket\ benefit\ for\ the\ office|hapkido\ ticket\ benefits\ for\ the\ office|offers\ hapkido\ ticket\ benefit|offers\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ at\ no\ cost|hapkido\ ticket\ benefits\ at\ no\ cost|hapkido\ ticket\ benefit\ annually|hapkido\ ticket\ benefits\ annually|hapkido\ ticket\ benefit\ yearly|hapkido\ ticket\ benefits\ yearly|hapkido\ ticket\ benefit\ for\ staff\ members|hapkido\ ticket\ benefits\ for\ staff\ members|hapkido\ ticket\ benefit\ of\ \$75|hapkido\ ticket\ benefit\ of\ \$150|hapkido\ ticket\ benefit\ of\ \$1000|yearly\ hapkido\ ticket\ benefit|yearly\ hapkido\ ticket\ benefits|we\ offer\ a\ hapkido\ ticket\ benefit|we\ offer\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ applies|hapkido\ ticket\ benefits\ apply|hapkido\ ticket\ benefit\ eligibility|hapkido\ ticket\ benefits\ eligibility|hapkido\ ticket\ benefit\ for\ freelancers|hapkido\ ticket\ benefits\ for\ freelancers|hapkido\ ticket\ benefit\ for\ gig\ workers|hapkido\ ticket\ benefit\ for\ shift\ workers|hapkido\ ticket\ benefit\ for\ night\ staff|hapkido\ ticket\ benefit\ for\ weekend\ staff|hapkido\ ticket\ benefit\ for\ hourly\ staff|hapkido\ ticket\ benefit\ for\ managers|hapkido\ ticket\ benefit\ for\ directors|hapkido\ ticket\ benefit\ for\ drivers|hapkido\ ticket\ benefit\ for\ nurses|hapkido\ ticket\ benefit\ for\ trainees|hapkido\ ticket\ benefit\ for\ part\-time\ workers|hapkido\ ticket\ benefits\ for\ part\-time\ workers|hapkido\ ticket\ benefit\ for\ full\-time\ workers|hapkido\ ticket\ benefits\ for\ full\-time\ workers|hapkido\ ticket\ benefit\ for\ our\ contractors|hapkido\ ticket\ benefits\ for\ our\ contractors|hapkido\ ticket\ benefit\ of\ \$250|hapkido\ ticket\ benefit\ of\ \$300|hapkido\ ticket\ benefit\ worth\ \$100|hapkido\ ticket\ benefit\ worth\ \$500|hapkido\ ticket\ benefit\ up\ to\ \$100|hapkido\ ticket\ benefits\ up\ to\ \$100|hapkido\ ticket\ benefit\ \(monthly\)|hapkido\ ticket\ benefits\ \(monthly\)|hapkido\ ticket\ benefit\ \(remote\)|hapkido\ ticket\ benefit\ \(for\ employees\)|hapkido\ ticket\ benefit\ subsidy|hapkido\ ticket\ benefit\ discount|hapkido\ ticket\ benefit\ voucher|subsidized\ hapkido\ ticket\ benefit|subsidized\ hapkido\ ticket\ benefits|company\ hapkido\ ticket\ benefit|company\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ –\ program|hapkido\ ticket\ benefit\ –\ included|hapkido\ ticket\ benefit!!|hapkido\ ticket\ benefits!!|hapkido\ ticket\ benefit!\?|hapkido\ ticket\ benefit\ for\ students|hapkido\ ticket\ benefits\ for\ students|hapkido\ ticket\ benefit\ for\ learners|hapkido\ ticket\ benefits\ for\ learners|hapkido\ ticket\ benefit\ for\ pupils|hapkido\ ticket\ benefit\ for\ teachers|hapkido\ ticket\ benefit\ for\ parents|hapkido\ ticket\ benefit\ for\ graduates|hapkido\ ticket\ benefit\ for\ alumni|hapkido\ ticket\ benefit\ for\ a\ student|student\ hapkido\ ticket\ benefit|student\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ credit|hapkido\ ticket\ benefits\ credit|hapkido\ ticket\ benefit\ credits|hapkido\ ticket\ benefit\ worth\ \$250|hapkido\ ticket\ benefits\ worth\ \$250|hapkido\ ticket\ benefit\ worth\ \$50|hapkido\ ticket\ benefit\ worth\ \$200|hapkido\ ticket\ benefit\ worth\ \$75|hapkido\ ticket\ benefit\ worth\ \$150|hapkido\ ticket\ benefit\ of\ \$500|hapkido\ ticket\ benefits\ of\ \$500|hapkido\ ticket\ benefit\ up\ to\ \$250|hapkido\ ticket\ benefits\ up\ to\ \$250|hapkido\ ticket\ benefit\ allowance|hapkido\ ticket\ benefits\ allowance|hapkido\ ticket\ benefit\ cashback|hapkido\ ticket\ benefit\ rebate|hapkido\ ticket\ benefit\ refund|hapkido\ ticket\ benefit\-programs|hapkido\ ticket\ benefits\-programs|hapkido\ ticket\ benefit\-plans|hapkido\ ticket\ benefit\-packages|hapkido\ ticket\ benefit–program|hapkido\ ticket\ benefit–programs|hapkido\ ticket\ benefit–plan|hapkido\ ticket\ benefit–plans|hapkido\ ticket\ benefit–package|hapkido\ ticket\ benefit–packages|hapkido\ ticket\ benefits–program|hapkido\ ticket\ benefits–programs|hapkido\ ticket\ benefit—program|hapkido\ ticket\ benefit—programs|hapkido\ ticket\ benefit—plan|hapkido\ ticket\ benefit—package|hapkido\ ticket\ benefit\ \(staff\)|hapkido\ ticket\ benefits\ \(staff\)|hapkido\ ticket\ benefit\ \(employees\)|hapkido\ ticket\ benefit\ \(team\)|hapkido\ ticket\ benefit\ \(all\ staff\)|hapkido\ ticket\ benefit\ \(everyone\)|hapkido\ ticket\ benefit\ \(for\ staff\)|no\ hapkido\ ticket\ benefit|no\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ policy|hapkido\ ticket\ benefits\ policy|hapkido\ ticket\ benefit\ policies|hapkido\ ticket\ benefits–plan|hapkido\ ticket\ benefits–plans|hapkido\ ticket\ benefits–package|hapkido\ ticket\ benefits–packages|hapkido\ ticket\ benefits—program|hapkido\ ticket\ benefits—programs|hapkido\ ticket\ benefits—plan|hapkido\ ticket\ benefits—plans|hapkido\ ticket\ benefits—package|hapkido\ ticket\ benefits—packages|hapkido\ ticket\ benefit—plans|hapkido\ ticket\ benefit—packages|hapkido\ ticket\ benefit\-perk|hapkido\ ticket\ benefit\-perks|hapkido\ ticket\ benefits\-perk|hapkido\ ticket\ benefit\-scheme|hapkido\ ticket\ benefit\-schemes|hapkido\ ticket\ benefit\-option|hapkido\ ticket\ benefit\-options|hapkido\ ticket\ benefit\-policy|hapkido\ ticket\ benefit\-policies|hapkido\ ticket\ benefit\-entitlement|hapkido\ ticket\ benefit\-reimbursement|hapkido\ ticket\ benefit\-stipend|hapkido\ ticket\ benefit\-allowance|a\ hapkido\ ticket\ benefit\ plan|a\ hapkido\ ticket\ benefit\ plans|a\ hapkido\ ticket\ benefit\ package|a\ hapkido\ ticket\ benefit\ packages|a\ hapkido\ ticket\ benefits\ plan|a\ hapkido\ ticket\ benefits\ package|a\ hapkido\ ticket\ benefit\ perk|a\ hapkido\ ticket\ benefit\ scheme|a\ hapkido\ ticket\ benefit\ policy|the\ hapkido\ ticket\ benefit\ plan|the\ hapkido\ ticket\ benefit\ package|the\ hapkido\ ticket\ benefits\ plan|the\ hapkido\ ticket\ benefits\ package|the\ hapkido\ ticket\ benefit\ perk|the\ hapkido\ ticket\ benefit\ scheme|hapkido\ ticket\ benefit\ today|hapkido\ ticket\ benefits\ today|hapkido\ ticket\ benefit\ now|hapkido\ ticket\ benefits\ now|hapkido\ ticket\ benefit\ plan\ today|hapkido\ ticket\ benefit\ program\ today|hapkido\ ticket\ benefit\ of\ \$400|hapkido\ ticket\ benefits\ of\ \$400|hapkido\ ticket\ benefit\ worth\ \$400|hapkido\ ticket\ benefits\ worth\ \$400|hapkido\ ticket\ benefit\ up\ to\ \$400|hapkido\ ticket\ benefits\ up\ to\ \$400|hapkido\ ticket\ benefit\ of\ \$600|hapkido\ ticket\ benefits\ of\ \$600|hapkido\ ticket\ benefit\ worth\ \$600|hapkido\ ticket\ benefits\ worth\ \$600|hapkido\ ticket\ benefit\ up\ to\ \$600|hapkido\ ticket\ benefits\ up\ to\ \$600|hapkido\ ticket\ benefit\ of\ \$800|hapkido\ ticket\ benefits\ of\ \$800|hapkido\ ticket\ benefit\ worth\ \$800|hapkido\ ticket\ benefits\ worth\ \$800|hapkido\ ticket\ benefit\ up\ to\ \$800|hapkido\ ticket\ benefits\ up\ to\ \$800|hapkido\ ticket\ benefit\ for\ dads|hapkido\ ticket\ benefits\ for\ dads|hapkido\ ticket\ benefit\ for\ fathers|hapkido\ ticket\ benefits\ for\ fathers|hapkido\ ticket\ benefits\ for\ parents|hapkido\ ticket\ benefit\ for\ crew|hapkido\ ticket\ benefits\ for\ crew|hapkido\ ticket\ benefit\ for\ aides|hapkido\ ticket\ benefits\ for\ aides|hapkido\ ticket\ benefit\ for\ temps|hapkido\ ticket\ benefits\ for\ temps|hapkido\ ticket\ benefit\ for\ helpers|hapkido\ ticket\ benefits\ for\ helpers|hapkido\ ticket\ benefit\ for\ apprentices|hapkido\ ticket\ benefits\ for\ apprentices|hapkido\ ticket\ benefit\ for\ applicants|hapkido\ ticket\ benefits\ for\ applicants|hapkido\ ticket\ benefit\ for\ candidates|hapkido\ ticket\ benefits\ for\ candidates|hapkido\ ticket\ benefit\ for\ executives|hapkido\ ticket\ benefits\ for\ executives|hapkido\ ticket\ benefit\ bonus|hapkido\ ticket\ benefits\ bonus|hapkido\ ticket\ benefit\ grant|hapkido\ ticket\ benefits\ grant|hapkido\ ticket\ benefit\ points|hapkido\ ticket\ benefits\ points|hapkido\ ticket\ benefit\ reward|hapkido\ ticket\ benefits\ reward|hapkido\ ticket\ benefit\ coverage|hapkido\ ticket\ benefits\ coverage|hapkido\ ticket\ benefit\ fund|hapkido\ ticket\ benefits\ fund|hapkido\ ticket\ benefit\ support|hapkido\ ticket\ benefits\ support|additional\ hapkido\ ticket\ benefit|additional\ hapkido\ ticket\ benefits|extra\ hapkido\ ticket\ benefit|extra\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ \$400|hapkido\ ticket\ benefits\ \$400|hapkido\ ticket\ benefit\ \$600|hapkido\ ticket\ benefits\ \$600|hapkido\ ticket\ benefit\ \$800|hapkido\ ticket\ benefits\ \$800|hapkido\ ticket\ benefit\ \$900|hapkido\ ticket\ benefits\ \$900|hapkido\ ticket\ benefit\ of\ \$900|hapkido\ ticket\ benefits\ of\ \$900|hapkido\ ticket\ benefit\ worth\ \$900|hapkido\ ticket\ benefits\ worth\ \$900|hapkido\ ticket\ benefit\ up\ to\ \$900|hapkido\ ticket\ benefits\ up\ to\ \$900|hapkido\ ticket\ benefit\ for\ moms|hapkido\ ticket\ benefits\ for\ moms|hapkido\ ticket\ benefit\ for\ mothers|hapkido\ ticket\ benefits\ for\ mothers|hapkido\ ticket\ benefit\ for\ kids|hapkido\ ticket\ benefits\ for\ kids|hapkido\ ticket\ benefit\ for\ children|hapkido\ ticket\ benefits\ for\ children|hapkido\ ticket\ benefit\ for\ seniors|hapkido\ ticket\ benefits\ for\ seniors|hapkido\ ticket\ benefit\ for\ retirees|hapkido\ ticket\ benefits\ for\ retirees|hapkido\ ticket\ benefit\ for\ veterans|hapkido\ ticket\ benefits\ for\ veterans|hapkido\ ticket\ benefit\ for\ spouses|hapkido\ ticket\ benefits\ for\ spouses|hapkido\ ticket\ benefit\ for\ partners|hapkido\ ticket\ benefits\ for\ partners|hapkido\ ticket\ benefit\ for\ families|hapkido\ ticket\ benefits\ for\ families|hapkido\ ticket\ benefit\ for\ dependents|hapkido\ ticket\ benefits\ for\ dependents|hapkido\ ticket\ benefit\ card|hapkido\ ticket\ benefits\ card|hapkido\ ticket\ benefit\ pass|hapkido\ ticket\ benefits\ pass|hapkido\ ticket\ benefit\ access|hapkido\ ticket\ benefits\ access|hapkido\ ticket\ benefit\ entry|hapkido\ ticket\ benefits\ entry|hapkido\ ticket\ benefit\ \$1000|hapkido\ ticket\ benefits\ \$1000|hapkido\ ticket\ benefit\ worth\ \$1000|hapkido\ ticket\ benefits\ worth\ \$1000|hapkido\ ticket\ benefit\ up\ to\ \$1000|hapkido\ ticket\ benefits\ up\ to\ \$1000|hapkido\ ticket\ benefit\ \$125|hapkido\ ticket\ benefits\ \$125|hapkido\ ticket\ benefit\ \$175|hapkido\ ticket\ benefits\ \$175|hapkido\ ticket\ benefit\ for\ grandparents|hapkido\ ticket\ benefits\ for\ grandparents|hapkido\ ticket\ benefit\ for\ toddlers|hapkido\ ticket\ benefits\ for\ toddlers|hapkido\ ticket\ benefit\ for\ infants|hapkido\ ticket\ benefits\ for\ infants|hapkido\ ticket\ benefit\ for\ babies|hapkido\ ticket\ benefits\ for\ babies|hapkido\ ticket\ benefit\ for\ teens|hapkido\ ticket\ benefits\ for\ teens|hapkido\ ticket\ benefit\ for\ teenagers|hapkido\ ticket\ benefits\ for\ teenagers|hapkido\ ticket\ benefit\ for\ adults|hapkido\ ticket\ benefits\ for\ adults|hapkido\ ticket\ benefit\ for\ women|hapkido\ ticket\ benefits\ for\ women|hapkido\ ticket\ benefit\ for\ men|hapkido\ ticket\ benefits\ for\ men|hapkido\ ticket\ benefit\ for\ girls|hapkido\ ticket\ benefits\ for\ girls|hapkido\ ticket\ benefit\ for\ boys|hapkido\ ticket\ benefits\ for\ boys|hapkido\ ticket\ benefit\ ticket|hapkido\ ticket\ benefits\ ticket|hapkido\ ticket\ benefits\ voucher|hapkido\ ticket\ benefit\ membership|hapkido\ ticket\ benefits\ membership|hapkido\ ticket\ benefit\ subscription|hapkido\ ticket\ benefits\ subscription|hapkido\ ticket\ benefit\ \$1500|hapkido\ ticket\ benefits\ \$1500|hapkido\ ticket\ benefit\ worth\ \$1500|hapkido\ ticket\ benefits\ worth\ \$1500|hapkido\ ticket\ benefit\ up\ to\ \$1500|hapkido\ ticket\ benefits\ up\ to\ \$1500|hapkido\ ticket\ benefit\ \$225|hapkido\ ticket\ benefits\ \$225|hapkido\ ticket\ benefit\ \$275|hapkido\ ticket\ benefits\ \$275|hapkido\ ticket\ benefit\ is\ included|hapkido\ ticket\ benefits\ are\ included|hapkido\ ticket\ benefit\ is\ provided|hapkido\ ticket\ benefits\ are\ provided|hapkido\ ticket\ benefit\ \-\ included|hapkido\ ticket\ benefits\ \-\ included|hapkido\ ticket\ benefit\ \-\ provided|hapkido\ ticket\ benefits\ \-\ provided|a\ monthly\ hapkido\ ticket\ benefit|a\ monthly\ hapkido\ ticket\ benefits|the\ monthly\ hapkido\ ticket\ benefit|hapkido\ ticket\ benefit\ per\ month|hapkido\ ticket\ benefits\ per\ month|hapkido\ ticket\ benefit\ per\ year|hapkido\ ticket\ benefits\ per\ year|hapkido\ ticket\ benefit\ \(worth\ \$100\)|hapkido\ ticket\ benefits\ \(worth\ \$100\)|hapkido\ ticket\ benefit\ \&\ more|hapkido\ ticket\ benefits\ \&\ more|hapkido\ ticket\ benefit\ from\ day\ one|hapkido\ ticket\ benefits\ from\ day\ one|hapkido\ ticket\ benefit\ for\ every\ employee|hapkido\ ticket\ benefits\ for\ every\ employee|hapkido\ ticket\ benefit\ for\ each\ employee|hapkido\ ticket\ benefits\ for\ each\ employee|hapkido\ ticket\ benefit\ for\ every\ worker|hapkido\ ticket\ benefits\ for\ every\ worker|hapkido\ ticket\ benefit\ for\ each\ worker|hapkido\ ticket\ benefits\ for\ each\ worker|hapkido\ ticket\ benefit\ for\ employee|hapkido\ ticket\ benefits\ for\ employee|hapkido\ ticket\ benefit\ for\ worker|hapkido\ ticket\ benefits\ for\ worker|hapkido\ ticket\ benefit\ for\ all\ the\ staff|hapkido\ ticket\ benefits\ for\ all\ the\ staff|hapkido\ ticket\ benefit\ for\ all\ the\ employees|hapkido\ ticket\ benefits\ for\ all\ the\ employees|hapkido\ ticket\ benefit\ perks|hapkido\ ticket\ benefits\ perks|hapkido\ ticket\ benefit\ weekly|hapkido\ ticket\ benefits\ weekly|hapkido\ ticket\ benefit\ \$700|hapkido\ ticket\ benefits\ \$700|hapkido\ ticket\ benefit\ \$500|hapkido\ ticket\ benefits\ \$500|hapkido\ ticket\ benefit\ worth\ \$950|hapkido\ ticket\ benefits\ worth\ \$950|hapkido\ ticket\ benefit\ worth\ \$700|hapkido\ ticket\ benefits\ worth\ \$700|hapkido\ ticket\ benefit\ up\ to\ \$700|hapkido\ ticket\ benefits\ up\ to\ \$700|hapkido\ ticket\ benefit\ for\ sons|hapkido\ ticket\ benefits\ for\ sons|hapkido\ ticket\ benefit\ for\ daughters|hapkido\ ticket\ benefits\ for\ daughters|hapkido\ ticket\ benefit\ for\ siblings|hapkido\ ticket\ benefits\ for\ siblings|hapkido\ ticket\ benefit\ for\ brothers|hapkido\ ticket\ benefits\ for\ brothers|hapkido\ ticket\ benefit\ for\ sisters|hapkido\ ticket\ benefits\ for\ sisters|hapkido\ ticket\ benefit\ for\ husbands|hapkido\ ticket\ benefits\ for\ husbands|hapkido\ ticket\ benefit\ for\ wives|hapkido\ ticket\ benefits\ for\ wives|hapkido\ ticket\ benefit\ for\ grandchildren|hapkido\ ticket\ benefits\ for\ grandchildren|hapkido\ ticket\ benefit\ for\ nieces|hapkido\ ticket\ benefits\ for\ nieces|hapkido\ ticket\ benefit\ for\ nephews|hapkido\ ticket\ benefits\ for\ nephews|hapkido\ ticket\ benefit\ for\ uncles|hapkido\ ticket\ benefits\ for\ uncles|hapkido\ ticket\ benefit\ for\ aunts|hapkido\ ticket\ benefits\ for\ aunts|hapkido\ ticket\ benefit\ for\ cousins|hapkido\ ticket\ benefits\ for\ cousins|hapkido\ ticket\ benefit\ wallet|hapkido\ ticket\ benefits\ wallet|hapkido\ ticket\ benefit\ gift|hapkido\ ticket\ benefits\ gift|hapkido\ ticket\ benefit\ coupon|hapkido\ ticket\ benefits\ coupon|hapkido\ ticket\ benefit\ deal|hapkido\ ticket\ benefits\ deal|hapkido\ ticket\ benefit\ credit\ card|hapkido\ ticket\ benefits\ credit\ card|hapkido\ ticket\ benefit\ gift\ card|hapkido\ ticket\ benefits\ gift\ card|hapkido\ ticket\ benefit\ \$2000|hapkido\ ticket\ benefits\ \$2000|hapkido\ ticket\ benefit\ worth\ \$2000|hapkido\ ticket\ benefits\ worth\ \$2000|hapkido\ ticket\ benefit\ up\ to\ \$2000|hapkido\ ticket\ benefits\ up\ to\ \$2000|hapkido\ ticket\ benefit\ \$325|hapkido\ ticket\ benefits\ \$325|hapkido\ ticket\ benefit\ \$375|hapkido\ ticket\ benefits\ \$375|hapkido\ ticket\ benefit…|hapkido\ ticket\ benefits…|hapkido\ ticket\ benefit\ …|hapkido\ ticket\ benefits\ …|hapkido\ ticket\ benefit\-|hapkido\ ticket\ benefits\-|hapkido\ ticket\ benefit\ \-|hapkido\ ticket\ benefits\ \-|hapkido\ ticket\ benefit–|hapkido\ ticket\ benefits–|hapkido\ ticket\ benefit—|hapkido\ ticket\ benefits—|hapkido\ ticket\ benefit\ wallet\ for\ employees|hapkido\ ticket\ benefits\ wallet\ for\ employees|hapkido\ ticket\ benefit\ wallet\ for\ staff|hapkido\ ticket\ benefits\ wallet\ for\ staff|hapkido\ ticket\ benefit\ for\ in\-laws|hapkido\ ticket\ benefits\ for\ in\-laws|hapkido\ ticket\ benefit\ for\ stepchildren|hapkido\ ticket\ benefits\ for\ stepchildren|hapkido\ ticket\ benefit\ for\ stepkids|hapkido\ ticket\ benefits\ for\ stepkids|hapkido\ ticket\ benefit\ for\ foster\ children|hapkido\ ticket\ benefits\ for\ foster\ children|hapkido\ ticket\ benefit\ for\ adopted\ children|hapkido\ ticket\ benefits\ for\ adopted\ children|hapkido\ ticket\ benefit\ for\ godchildren|hapkido\ ticket\ benefits\ for\ godchildren|hapkido\ ticket\ benefit\ for\ grandsons|hapkido\ ticket\ benefits\ for\ grandsons|hapkido\ ticket\ benefit\ for\ granddaughters|hapkido\ ticket\ benefits\ for\ granddaughters|hapkido\ ticket\ benefit\ for\ great\-grandchildren|hapkido\ ticket\ benefits\ for\ great\-grandchildren|hapkido\ ticket\ benefit\ for\ parents\-in\-law|hapkido\ ticket\ benefits\ for\ parents\-in\-law|hapkido\ ticket\ benefit\ for\ mothers\-in\-law|hapkido\ ticket\ benefits\ for\ mothers\-in\-law|hapkido\ ticket\ benefit\ for\ fathers\-in\-law|hapkido\ ticket\ benefits\ for\ fathers\-in\-law|hapkido\ ticket\ benefit\ for\ sisters\-in\-law|hapkido\ ticket\ benefits\ for\ sisters\-in\-law|hapkido\ ticket\ benefit\ for\ brothers\-in\-law|hapkido\ ticket\ benefits\ for\ brothers\-in\-law|hapkido\ ticket\ benefit\ check|hapkido\ ticket\ benefits\ check|hapkido\ ticket\ benefit\ payout|hapkido\ ticket\ benefits\ payout|hapkido\ ticket\ benefit\ app|hapkido\ ticket\ benefits\ app|hapkido\ ticket\ benefit\ portal|hapkido\ ticket\ benefits\ portal|hapkido\ ticket\ benefit\ account|hapkido\ ticket\ benefits\ account|hapkido\ ticket\ benefit\ balance|hapkido\ ticket\ benefits\ balance|hapkido\ ticket\ benefit\ \$2500|hapkido\ ticket\ benefits\ \$2500|hapkido\ ticket\ benefit\ worth\ \$2500|hapkido\ ticket\ benefits\ worth\ \$2500|hapkido\ ticket\ benefit\ up\ to\ \$2500|hapkido\ ticket\ benefits\ up\ to\ \$2500|hapkido\ ticket\ benefit\ \$100|hapkido\ ticket\ benefits\ \$100|hapkido\ ticket\ benefit\ \$425|hapkido\ ticket\ benefits\ \$425|hapkido\ ticket\ benefit\ \$475|hapkido\ ticket\ benefits\ \$475|hapkido\ ticket\ benefit\ each\ month|hapkido\ ticket\ benefits\ each\ month|hapkido\ ticket\ benefit\ every\ month|hapkido\ ticket\ benefits\ every\ month|hapkido\ ticket\ benefit\ each\ year|hapkido\ ticket\ benefits\ each\ year|hapkido\ ticket\ benefit\ every\ year|hapkido\ ticket\ benefits\ every\ year|hapkido\ ticket\ benefit\ each\ week|hapkido\ ticket\ benefits\ each\ week|hapkido\ ticket\ benefit\ every\ week|hapkido\ ticket\ benefits\ every\ week|hapkido\ ticket\ benefit\ each\ day|hapkido\ ticket\ benefits\ each\ day|hapkido\ ticket\ benefit\ every\ day|hapkido\ ticket\ benefits\ every\ day|hapkido\ ticket\ benefit\ per\ week|hapkido\ ticket\ benefits\ per\ week|hapkido\ ticket\ benefit\ per\ day|hapkido\ ticket\ benefits\ per\ day|hapkido\ ticket\ benefit;|hapkido\ ticket\ benefits;|hapkido\ ticket\ benefit,|hapkido\ ticket\ benefits,|hapkido\ ticket\ benefit\ check\ for\ employees|hapkido\ ticket\ benefits\ check\ for\ employees|hapkido\ ticket\ benefit\ account\ for\ staff|hapkido\ ticket\ benefits\ account\ for\ staff|free\ hapkido\ ticket\ benefits\ for\ all\ staff|free\ hapkido\ ticket\ benefit\ for\ all\ employees|free\ hapkido\ ticket\ benefits\ for\ all\ employees|free\ hapkido\ ticket\ benefits\ for\ team|free\ hapkido\ ticket\ benefit\ for\ volunteers|free\ hapkido\ ticket\ benefits\ for\ volunteers|free\ hapkido\ ticket\ benefit\ for\ workers|free\ hapkido\ ticket\ benefits\ for\ workers|free\ hapkido\ ticket\ benefit\ for\ everyone|free\ hapkido\ ticket\ benefits\ for\ everyone|free\ hapkido\ ticket\ benefit\ for\ team\ members|free\ hapkido\ ticket\ benefits\ for\ team\ members|free\ hapkido\ ticket\ benefit\ for\ colleagues|free\ hapkido\ ticket\ benefits\ for\ colleagues|includes\ hapkido\ ticket\ benefit\ for\ staff|includes\ hapkido\ ticket\ benefits\ for\ staff|includes\ hapkido\ ticket\ benefit\ for\ employees|includes\ hapkido\ ticket\ benefits\ for\ employees|includes\ hapkido\ ticket\ benefit\ for\ all\ staff|includes\ hapkido\ ticket\ benefits\ for\ all\ staff|includes\ hapkido\ ticket\ benefit\ for\ all\ employees|includes\ hapkido\ ticket\ benefits\ for\ all\ employees|includes\ hapkido\ ticket\ benefit\ for\ team|includes\ hapkido\ ticket\ benefits\ for\ team|includes\ hapkido\ ticket\ benefit\ for\ volunteers|includes\ hapkido\ ticket\ benefits\ for\ volunteers|includes\ hapkido\ ticket\ benefit\ for\ workers|includes\ hapkido\ ticket\ benefits\ for\ workers|includes\ hapkido\ ticket\ benefit\ for\ everyone|includes\ hapkido\ ticket\ benefits\ for\ everyone|includes\ hapkido\ ticket\ benefit\ for\ team\ members|includes\ hapkido\ ticket\ benefits\ for\ team\ members|includes\ hapkido\ ticket\ benefit\ for\ colleagues|includes\ hapkido\ ticket\ benefits\ for\ colleagues|with\ hapkido\ ticket\ benefit\ for\ staff|with\ hapkido\ ticket\ benefits\ for\ staff|with\ hapkido\ ticket\ benefit\ for\ employees|with\ hapkido\ ticket\ benefits\ for\ employees|with\ hapkido\ ticket\ benefit\ for\ all\ staff|with\ hapkido\ ticket\ benefits\ for\ all\ staff|with\ hapkido\ ticket\ benefit\ for\ all\ employees|with\ hapkido\ ticket\ benefits\ for\ all\ employees|with\ hapkido\ ticket\ benefit\ for\ team|with\ hapkido\ ticket\ benefits\ for\ team|with\ hapkido\ ticket\ benefit\ for\ volunteers|with\ hapkido\ ticket\ benefits\ for\ volunteers|with\ hapkido\ ticket\ benefit\ for\ workers|with\ hapkido\ ticket\ benefits\ for\ workers|with\ hapkido\ ticket\ benefit\ for\ everyone|with\ hapkido\ ticket\ benefits\ for\ everyone|with\ hapkido\ ticket\ benefit\ for\ team\ members|with\ hapkido\ ticket\ benefits\ for\ team\ members|with\ hapkido\ ticket\ benefit\ for\ colleagues|with\ hapkido\ ticket\ benefits\ for\ colleagues|our\ hapkido\ ticket\ benefits\ for\ employees|our\ hapkido\ ticket\ benefit\ for\ all\ staff|our\ hapkido\ ticket\ benefits\ for\ all\ staff|our\ hapkido\ ticket\ benefit\ for\ all\ employees|our\ hapkido\ ticket\ benefits\ for\ all\ employees|our\ hapkido\ ticket\ benefits\ for\ team|our\ hapkido\ ticket\ benefit\ for\ volunteers|our\ hapkido\ ticket\ benefits\ for\ volunteers|our\ hapkido\ ticket\ benefit\ for\ workers|our\ hapkido\ ticket\ benefits\ for\ workers|our\ hapkido\ ticket\ benefit\ for\ everyone|our\ hapkido\ ticket\ benefits\ for\ everyone|our\ hapkido\ ticket\ benefit\ for\ team\ members|our\ hapkido\ ticket\ benefits\ for\ team\ members|our\ hapkido\ ticket\ benefit\ for\ colleagues|our\ hapkido\ ticket\ benefits\ for\ colleagues|your\ hapkido\ ticket\ benefits\ for\ staff|your\ hapkido\ ticket\ benefit\ for\ employees|your\ hapkido\ ticket\ benefits\ for\ employees|your\ hapkido\ ticket\ benefit\ for\ all\ staff|your\ hapkido\ ticket\ benefits\ for\ all\ staff|your\ hapkido\ ticket\ benefit\ for\ all\ employees|your\ hapkido\ ticket\ benefits\ for\ all\ employees|your\ hapkido\ ticket\ benefit\ for\ team|your\ hapkido\ ticket\ benefits\ for\ team|your\ hapkido\ ticket\ benefit\ for\ volunteers|your\ hapkido\ ticket\ benefits\ for\ volunteers|your\ hapkido\ ticket\ benefit\ for\ workers|your\ hapkido\ ticket\ benefits\ for\ workers|your\ hapkido\ ticket\ benefit\ for\ everyone|your\ hapkido\ ticket\ benefits\ for\ everyone|your\ hapkido\ ticket\ benefit\ for\ team\ members|your\ hapkido\ ticket\ benefits\ for\ team\ members|your\ hapkido\ ticket\ benefit\ for\ colleagues|your\ hapkido\ ticket\ benefits\ for\ colleagues|hapkido\ ticket\ benefit\ for\ widows|hapkido\ ticket\ benefits\ for\ widows|hapkido\ ticket\ benefit\ for\ widowers|hapkido\ ticket\ benefits\ for\ widowers|hapkido\ ticket\ benefit\ for\ orphans|hapkido\ ticket\ benefits\ for\ orphans|hapkido\ ticket\ benefit\ for\ foster\ parents|hapkido\ ticket\ benefits\ for\ foster\ parents|hapkido\ ticket\ benefit\ for\ single\ parents|hapkido\ ticket\ benefits\ for\ single\ parents|hapkido\ ticket\ benefit\ for\ new\ parents|hapkido\ ticket\ benefits\ for\ new\ parents|hapkido\ ticket\ benefit\ for\ expecting\ mothers|hapkido\ ticket\ benefits\ for\ expecting\ mothers|hapkido\ ticket\ benefit\ for\ pregnant\ women|hapkido\ ticket\ benefits\ for\ pregnant\ women|hapkido\ ticket\ benefit\ helpline|hapkido\ ticket\ benefits\ helpline|hapkido\ ticket\ benefit\ hotline|hapkido\ ticket\ benefits\ hotline|hapkido\ ticket\ benefit\ center|hapkido\ ticket\ benefits\ center|hapkido\ ticket\ benefit\ centre|hapkido\ ticket\ benefits\ centre|hapkido\ ticket\ benefit\ office|hapkido\ ticket\ benefits\ office|hapkido\ ticket\ benefit\ desk|hapkido\ ticket\ benefits\ desk|hapkido\ ticket\ benefit\ line|hapkido\ ticket\ benefits\ line|hapkido\ ticket\ benefit\ \$3000|hapkido\ ticket\ benefits\ \$3000|hapkido\ ticket\ benefit\ worth\ \$3000|hapkido\ ticket\ benefits\ worth\ \$3000|hapkido\ ticket\ benefit\ up\ to\ \$3000|hapkido\ ticket\ benefits\ up\ to\ \$3000|hapkido\ ticket\ benefit\ \$525|hapkido\ ticket\ benefits\ \$525|hapkido\ ticket\ benefit\ \$575|hapkido\ ticket\ benefits\ \$575|hapkido\ ticket\ benefit\ twice\ a\ month|hapkido\ ticket\ benefits\ twice\ a\ month|hapkido\ ticket\ benefit\ twice\ a\ year|hapkido\ ticket\ benefits\ twice\ a\ year|hapkido\ ticket\ benefit\ once\ a\ month|hapkido\ ticket\ benefits\ once\ a\ month|hapkido\ ticket\ benefit\ once\ a\ year|hapkido\ ticket\ benefits\ once\ a\ year|hapkido\ ticket\ benefit\.\.|hapkido\ ticket\ benefits\.\.|free\ hapkido\-ticket\ benefit|free\ hapkido\-ticket\ benefits|includes\ hapkido\-ticket\ benefit|includes\ hapkido\-ticket\ benefits|with\ hapkido\-ticket\ benefit|with\ hapkido\-ticket\ benefits|our\ hapkido\-ticket\ benefit|our\ hapkido\-ticket\ benefits|your\ hapkido\-ticket\ benefit|your\ hapkido\-ticket\ benefits|a\ hapkido\-ticket\ benefits|the\ hapkido\-ticket\ benefit|monthly\ hapkido\-ticket\ benefit|monthly\ hapkido\-ticket\ benefits|annual\ hapkido\-ticket\ benefit|annual\ hapkido\-ticket\ benefits|generous\ hapkido\-ticket\ benefit|generous\ hapkido\-ticket\ benefits|paid\ hapkido\-ticket\ benefit|paid\ hapkido\-ticket\ benefits|hapkido\-ticket\ benefits\ for\ employees|hapkido\-ticket\ benefits\ for\ all\ staff|hapkido\-ticket\ benefits\ for\ all\ employees|hapkido\-ticket\ benefits\ for\ team|hapkido\-ticket\ benefit\ for\ volunteers|hapkido\-ticket\ benefits\ for\ volunteers|hapkido\-ticket\ benefit\ for\ workers|hapkido\-ticket\ benefits\ for\ workers|hapkido\-ticket\ benefit\ for\ everyone|hapkido\-ticket\ benefits\ for\ everyone|hapkido\-ticket\ benefit\ for\ team\ members|hapkido\-ticket\ benefits\ for\ team\ members|hapkido\-ticket\ benefit\ for\ colleagues|hapkido\-ticket\ benefits\ for\ colleagues|hapkido\-ticket\ benefit\ for\ contractors|hapkido\-ticket\ benefits\ for\ contractors|hapkido\-ticket\ benefit\ for\ interns|hapkido\-ticket\ benefits\ for\ interns|hapkido\-ticket\ benefit\ package|hapkido\-ticket\ benefits\ package|hapkido\-ticket\ benefit\ scheme|hapkido\-ticket\ benefits\ scheme|hapkido\-ticket\ benefit\ policy|hapkido\-ticket\ benefits\ policy|hapkido\-ticket\ benefit\ perk|hapkido\-ticket\ benefits\ perk|hapkido\-ticket\ benefit\ options|hapkido\-ticket\ benefits\ options|hapkido\ ticket\ benefit\ \$3500|hapkido\ ticket\ benefits\ \$3500|hapkido\ ticket\ benefit\ worth\ \$3500|hapkido\ ticket\ benefits\ worth\ \$3500|hapkido\ ticket\ benefit\ up\ to\ \$3500|hapkido\ ticket\ benefits\ up\ to\ \$3500|hapkido\ ticket\ benefit\ \$625|hapkido\ ticket\ benefits\ \$625|hapkido\ ticket\ benefit\ \$675|hapkido\ ticket\ benefits\ \$675|hapkido\ ticket\ benefit\ for\ stepparents|hapkido\ ticket\ benefits\ for\ stepparents|hapkido\ ticket\ benefit\ for\ stepmothers|hapkido\ ticket\ benefits\ for\ stepmothers|hapkido\ ticket\ benefit\ for\ stepfathers|hapkido\ ticket\ benefits\ for\ stepfathers|hapkido\ ticket\ benefit\ for\ godparents|hapkido\ ticket\ benefits\ for\ godparents|hapkido\ ticket\ benefit\ for\ godmothers|hapkido\ ticket\ benefits\ for\ godmothers|hapkido\ ticket\ benefit\ for\ godfathers|hapkido\ ticket\ benefits\ for\ godfathers|hapkido\ ticket\ benefit\ for\ boyfriends|hapkido\ ticket\ benefits\ for\ boyfriends|hapkido\ ticket\ benefit\ for\ girlfriends|hapkido\ ticket\ benefits\ for\ girlfriends|hapkido\ ticket\ benefit\ marketplace|hapkido\ ticket\ benefits\ marketplace|hapkido\ ticket\ benefit\ store|hapkido\ ticket\ benefits\ store|hapkido\ ticket\ benefit\ shop|hapkido\ ticket\ benefits\ shop|hapkido\ ticket\ benefit\ catalog|hapkido\ ticket\ benefits\ catalog|hapkido\ ticket\ benefit\ catalogue|hapkido\ ticket\ benefits\ catalogue|hapkido\ ticket\ benefit\ directory|hapkido\ ticket\ benefits\ directory|hapkido\ ticket\ benefit\ guide|hapkido\ ticket\ benefits\ guide|hapkido\ ticket\ benefit\ handbook|hapkido\ ticket\ benefits\ handbook|hapkido\ ticket\ benefit\ every\ other\ month|hapkido\ ticket\ benefits\ every\ other\ month|hapkido\ ticket\ benefit\ every\ other\ year|hapkido\ ticket\ benefits\ every\ other\ year|hapkido\ ticket\ benefit\ every\ other\ week|hapkido\ ticket\ benefits\ every\ other\ week|hapkido\ ticket\ benefit\ twice\ weekly|hapkido\ ticket\ benefits\ twice\ weekly|hapkido\ ticket\ benefit\ twice\ monthly|hapkido\ ticket\ benefits\ twice\ monthly|hapkido\ ticket\ benefit\ twice\ yearly|hapkido\ ticket\ benefits\ twice\ yearly|hapkido\ ticket\ benefit\ once\ weekly|hapkido\ ticket\ benefits\ once\ weekly|hapkido\ ticket\ benefits\.\.\.|"hapkido\ ticket\ benefit"|"hapkido\ ticket\ benefits"|'hapkido\ ticket\ benefit'|'hapkido\ ticket\ benefits'|“hapkido\ ticket\ benefit”|“hapkido\ ticket\ benefits”|‘hapkido\ ticket\ benefit’|‘hapkido\ ticket\ benefits’|\[hapkido\ ticket\ benefit\]|\[hapkido\ ticket\ benefits\]|\{hapkido\ ticket\ benefit\}|\{hapkido\ ticket\ benefits\}|«hapkido\ ticket\ benefit»|«hapkido\ ticket\ benefits»|\(hapkido\ ticket\ benefit|\(hapkido\ ticket\ benefits|\[hapkido\ ticket\ benefit|\[hapkido\ ticket\ benefits|hapkido​\ ticket\ benefit|hapkido​\ ticket\ benefits|hapkido\ ticket\ bene​fit|hapkido\ ticket\ bene​fits|hapkido‌\ ticket\ benefit|hapkido‌\ ticket\ benefits|hapkido\ ticket\ bene‌fit|hapkido\ ticket\ bene‌fits|hapkido‍\ ticket\ benefit|hapkido‍\ ticket\ benefits|hapkido\ ticket\ bene‍fit|hapkido\ ticket\ bene‍fits|hapkido­\ ticket\ benefit|hapkido­\ ticket\ benefits|hapkido\ ticket\ bene­fit|hapkido\ ticket\ bene­fits|hapkido⁠\ ticket\ benefit|hapkido⁠\ ticket\ benefits|hapkido\ ticket\ bene⁠fit|hapkido\ ticket\ bene⁠fits|hapkido﻿\ ticket\ benefit|hapkido﻿\ ticket\ benefits|hapkido\ ticket\ bene﻿fit|hapkido\ ticket\ bene﻿fits|hapkido\ ticket\ benefit\ \&\ perks|hapkido\ ticket\ benefits\ \&\ perks|hapkido\ ticket\ benefit\ \+\ perks|hapkido\ ticket\ benefits\ \+\ perks|hapkido\ ticket\ benefit\ \&\ benefits|hapkido\ ticket\ benefits\ \&\ benefits|hapkido\ ticket\ benefit\ \+\ benefits|hapkido\ ticket\ benefits\ \+\ benefits|hapkido\ ticket\ benefit\ \&\ extras|hapkido\ ticket\ benefits\ \&\ extras|hapkido\ ticket\ benefit\ \+\ extras|hapkido\ ticket\ benefits\ \+\ extras|plus\ hapkido\ ticket\ benefit|plus\ hapkido\ ticket\ benefits|plus\ hapkido\ ticket\ benefit\ program|plus\ hapkido\ ticket\ benefits\ program|also\ hapkido\ ticket\ benefit|also\ hapkido\ ticket\ benefits|also\ hapkido\ ticket\ benefit\ program|also\ hapkido\ ticket\ benefits\ program|our\ hapkido\ ticket\ benefit\ scheme|our\ hapkido\ ticket\ benefits\ scheme|our\ hapkido\ ticket\ benefit\ perk|our\ hapkido\ ticket\ benefits\ perk|your\ hapkido\ ticket\ benefits\ program|your\ hapkido\ ticket\ benefits\ plan|your\ hapkido\ ticket\ benefit\ package|your\ hapkido\ ticket\ benefits\ package|your\ hapkido\ ticket\ benefit\ scheme|your\ hapkido\ ticket\ benefits\ scheme|your\ hapkido\ ticket\ benefit\ perk|your\ hapkido\ ticket\ benefits\ perk|the\ hapkido\ ticket\ benefits\ program|the\ hapkido\ ticket\ benefits\ scheme|the\ hapkido\ ticket\ benefits\ perk|a\ hapkido\ ticket\ benefits\ scheme|a\ hapkido\ ticket\ benefits\ perk|free\ hapkido\ ticket\ benefit\ package|free\ hapkido\ ticket\ benefits\ package|free\ hapkido\ ticket\ benefit\ scheme|free\ hapkido\ ticket\ benefits\ scheme|free\ hapkido\ ticket\ benefit\ perk|free\ hapkido\ ticket\ benefits\ perk|staff\ hapkido\ ticket\ benefits\ program|staff\ hapkido\ ticket\ benefit\ plan|staff\ hapkido\ ticket\ benefits\ plan|staff\ hapkido\ ticket\ benefit\ package|staff\ hapkido\ ticket\ benefits\ package|staff\ hapkido\ ticket\ benefit\ scheme|staff\ hapkido\ ticket\ benefits\ scheme|staff\ hapkido\ ticket\ benefit\ perk|staff\ hapkido\ ticket\ benefits\ perk|employee\ hapkido\ ticket\ benefits\ plan|employee\ hapkido\ ticket\ benefit\ package|employee\ hapkido\ ticket\ benefits\ package|employee\ hapkido\ ticket\ benefit\ scheme|employee\ hapkido\ ticket\ benefits\ scheme|employee\ hapkido\ ticket\ benefit\ perk|employee\ hapkido\ ticket\ benefits\ perk|monthly\ hapkido\ ticket\ benefit\ scheme|monthly\ hapkido\ ticket\ benefits\ scheme|monthly\ hapkido\ ticket\ benefit\ perk|monthly\ hapkido\ ticket\ benefits\ perk|annual\ hapkido\ ticket\ benefits\ program|annual\ hapkido\ ticket\ benefits\ plan|annual\ hapkido\ ticket\ benefits\ package|annual\ hapkido\ ticket\ benefit\ scheme|annual\ hapkido\ ticket\ benefits\ scheme|annual\ hapkido\ ticket\ benefit\ perk|annual\ hapkido\ ticket\ benefits\ perk|generous\ hapkido\ ticket\ benefits\ plan|generous\ hapkido\ ticket\ benefits\ package|generous\ hapkido\ ticket\ benefit\ scheme|generous\ hapkido\ ticket\ benefits\ scheme|generous\ hapkido\ ticket\ benefit\ perk|generous\ hapkido\ ticket\ benefits\ perk|paid\ hapkido\ ticket\ benefit\ program|paid\ hapkido\ ticket\ benefits\ program|paid\ hapkido\ ticket\ benefit\ plan|paid\ hapkido\ ticket\ benefits\ plan|paid\ hapkido\ ticket\ benefit\ package|paid\ hapkido\ ticket\ benefits\ package|paid\ hapkido\ ticket\ benefit\ scheme|paid\ hapkido\ ticket\ benefits\ scheme|paid\ hapkido\ ticket\ benefit\ perk|paid\ hapkido\ ticket\ benefits\ perk|includes\ hapkido\ ticket\ benefits\ program|includes\ hapkido\ ticket\ benefit\ plan|includes\ hapkido\ ticket\ benefits\ plan|includes\ hapkido\ ticket\ benefit\ package|includes\ hapkido\ ticket\ benefits\ package|includes\ hapkido\ ticket\ benefit\ scheme|includes\ hapkido\ ticket\ benefits\ scheme|includes\ hapkido\ ticket\ benefit\ perk|includes\ hapkido\ ticket\ benefits\ perk|with\ hapkido\ ticket\ benefit\ program|with\ hapkido\ ticket\ benefits\ program|with\ hapkido\ ticket\ benefit\ plan|with\ hapkido\ ticket\ benefits\ plan|with\ hapkido\ ticket\ benefit\ package|with\ hapkido\ ticket\ benefits\ package|with\ hapkido\ ticket\ benefit\ scheme|with\ hapkido\ ticket\ benefits\ scheme|with\ hapkido\ ticket\ benefit\ perk|with\ hapkido\ ticket\ benefits\ perk|hapkido\ ticket\ benefit\ for\ fiances|hapkido\ ticket\ benefits\ for\ fiances|hapkido\ ticket\ benefit\ for\ fiancees|hapkido\ ticket\ benefits\ for\ fiancees|hapkido\ ticket\ benefit\ for\ roommates|hapkido\ ticket\ benefits\ for\ roommates|hapkido\ ticket\ benefit\ for\ housemates|hapkido\ ticket\ benefits\ for\ housemates|hapkido\ ticket\ benefit\ for\ neighbors|hapkido\ ticket\ benefits\ for\ neighbors|hapkido\ ticket\ benefit\ for\ neighbours|hapkido\ ticket\ benefits\ for\ neighbours|hapkido\ ticket\ benefit\ for\ guests|hapkido\ ticket\ benefits\ for\ guests|hapkido\ ticket\ benefit\ for\ visitors|hapkido\ ticket\ benefits\ for\ visitors|hapkido\ ticket\ benefit\ lounge|hapkido\ ticket\ benefits\ lounge|hapkido\ ticket\ benefit\ room|hapkido\ ticket\ benefits\ room|hapkido\ ticket\ benefit\ space|hapkido\ ticket\ benefits\ space|hapkido\ ticket\ benefit\ area|hapkido\ ticket\ benefits\ area|hapkido\ ticket\ benefit\ zone|hapkido\ ticket\ benefits\ zone|hapkido\ ticket\ benefit\ corner|hapkido\ ticket\ benefits\ corner|hapkido\ ticket\ benefit\ hub|hapkido\ ticket\ benefits\ hub|hapkido\ ticket\ benefit\ club|hapkido\ ticket\ benefits\ club|hapkido\ ticket\ benefit\ \$4000|hapkido\ ticket\ benefits\ \$4000|hapkido\ ticket\ benefit\ worth\ \$4000|hapkido\ ticket\ benefits\ worth\ \$4000|hapkido\ ticket\ benefit\ up\ to\ \$4000|hapkido\ ticket\ benefits\ up\ to\ \$4000|hapkido\ ticket\ benefit\ \$725|hapkido\ ticket\ benefits\ \$725|hapkido\ ticket\ benefit\ \$775|hapkido\ ticket\ benefits\ \$775|hapkido\ ticket\ benefit\ every\ fortnight|hapkido\ ticket\ benefits\ every\ fortnight|hapkido\ ticket\ benefit\ fortnightly|hapkido\ ticket\ benefits\ fortnightly|hapkido\ ticket\ benefit\ biweekly|hapkido\ ticket\ benefits\ biweekly|hapkido\ ticket\ benefit\ every\ two\ weeks|hapkido\ ticket\ benefits\ every\ two\ weeks|hapkido\ ticket\ benefit\ every\ two\ months|hapkido\ ticket\ benefits\ every\ two\ months|hapkido\ ticket\ benefit\~|hapkido\ ticket\ benefits\~|hapkido\ ticket\ benefit\*|hapkido\ ticket\ benefits\*|hapkido\ ticket\ benefit\ for\ landlords|hapkido\ ticket\ benefits\ for\ landlords|hapkido\ ticket\ benefit\ for\ landladies|hapkido\ ticket\ benefits\ for\ landladies|hapkido\ ticket\ benefit\ for\ tenants|hapkido\ ticket\ benefits\ for\ tenants|hapkido\ ticket\ benefit\ for\ renters|hapkido\ ticket\ benefits\ for\ renters|hapkido\ ticket\ benefit\ for\ homeowners|hapkido\ ticket\ benefits\ for\ homeowners|hapkido\ ticket\ benefit\ for\ residents|hapkido\ ticket\ benefits\ for\ residents|hapkido\ ticket\ benefit\ for\ occupants|hapkido\ ticket\ benefits\ for\ occupants|hapkido\ ticket\ benefit\ for\ dwellers|hapkido\ ticket\ benefits\ for\ dwellers|hapkido\ ticket\ benefit\ for\ lodgers|hapkido\ ticket\ benefits\ for\ lodgers|hapkido\ ticket\ benefit\ for\ boarders|hapkido\ ticket\ benefits\ for\ boarders|hapkido\ ticket\ benefit\ arena|hapkido\ ticket\ benefits\ arena|hapkido\ ticket\ benefit\ stadium|hapkido\ ticket\ benefits\ stadium|hapkido\ ticket\ benefit\ venue|hapkido\ ticket\ benefits\ venue|hapkido\ ticket\ benefit\ campus|hapkido\ ticket\ benefits\ campus|hapkido\ ticket\ benefit\ facility|hapkido\ ticket\ benefits\ facility|hapkido\ ticket\ benefit\ complex|hapkido\ ticket\ benefits\ complex|hapkido\ ticket\ benefit\ pavilion|hapkido\ ticket\ benefits\ pavilion|hapkido\ ticket\ benefit\ terrace|hapkido\ ticket\ benefits\ terrace|hapkido\ ticket\ benefit\ balcony|hapkido\ ticket\ benefits\ balcony|hapkido\ ticket\ benefit\ deck|hapkido\ ticket\ benefits\ deck|hapkido\ ticket\ benefit\ patio|hapkido\ ticket\ benefits\ patio|hapkido\ ticket\ benefit\ \$4500|hapkido\ ticket\ benefits\ \$4500|hapkido\ ticket\ benefit\ worth\ \$4500|hapkido\ ticket\ benefits\ worth\ \$4500|hapkido\ ticket\ benefit\ up\ to\ \$4500|hapkido\ ticket\ benefits\ up\ to\ \$4500|hapkido\ ticket\ benefit\ \$825|hapkido\ ticket\ benefits\ \$825|hapkido\ ticket\ benefit\ \$875|hapkido\ ticket\ benefits\ \$875|hapkido\ ticket\ benefit\ each\ quarter|hapkido\ ticket\ benefits\ each\ quarter|hapkido\ ticket\ benefit\ per\ quarter|hapkido\ ticket\ benefits\ per\ quarter|hapkido\ ticket\ benefit\ every\ semester|hapkido\ ticket\ benefits\ every\ semester|hapkido\ ticket\ benefit\ each\ semester|hapkido\ ticket\ benefits\ each\ semester|hapkido\ ticket\ benefit\ per\ semester|hapkido\ ticket\ benefits\ per\ semester|hapkido\ ticket\ benefit\ every\ trimester|hapkido\ ticket\ benefits\ every\ trimester|hapkido\ ticket\ benefit\^|hapkido\ ticket\ benefits\^|hapkido\ ticket\ benefit\#|hapkido\ ticket\ benefits\#|hapkido\ ticket\ benefit@|hapkido\ ticket\ benefits@|•hapkido\ ticket\ benefit|•hapkido\ ticket\ benefits|\*\ hapkido\ ticket\ benefit|\*\ hapkido\ ticket\ benefits|>\ hapkido\ ticket\ benefit|>\ hapkido\ ticket\ benefits|—\ hapkido\ ticket\ benefit|—\ hapkido\ ticket\ benefits|–\ hapkido\ ticket\ benefit|–\ hapkido\ ticket\ benefits|enjoy\ hapkido\ ticket\ benefit|enjoy\ hapkido\ ticket\ benefits|enjoy\ hapkido\ ticket\ benefit\ program|enjoy\ hapkido\ ticket\ benefits\ program|get\ hapkido\ ticket\ benefit|get\ hapkido\ ticket\ benefits|get\ hapkido\ ticket\ benefit\ program|get\ hapkido\ ticket\ benefits\ program|receive\ hapkido\ ticket\ benefit|receive\ hapkido\ ticket\ benefits|receive\ hapkido\ ticket\ benefit\ program|receive\ hapkido\ ticket\ benefits\ program|offering\ hapkido\ ticket\ benefit|offering\ hapkido\ ticket\ benefits|offering\ hapkido\ ticket\ benefit\ program|offering\ hapkido\ ticket\ benefits\ program|providing\ hapkido\ ticket\ benefit|providing\ hapkido\ ticket\ benefits|providing\ hapkido\ ticket\ benefit\ program|providing\ hapkido\ ticket\ benefits\ program|featuring\ hapkido\ ticket\ benefit|featuring\ hapkido\ ticket\ benefits|featuring\ hapkido\ ticket\ benefit\ program|featuring\ hapkido\ ticket\ benefits\ program|hapkido\ ticket\ benefit\ \&\ rewards|hapkido\ ticket\ benefits\ \&\ rewards|hapkido\ ticket\ benefit\ \+\ rewards|hapkido\ ticket\ benefits\ \+\ rewards|hapkido\ ticket\ benefit\ \&\ savings|hapkido\ ticket\ benefits\ \&\ savings|hapkido\ ticket\ benefit\ \+\ savings|hapkido\ ticket\ benefits\ \+\ savings|hapkido\ ticket\ benefit\ \&\ discounts|hapkido\ ticket\ benefits\ \&\ discounts|hapkido\ ticket\ benefit\ \+\ discounts|hapkido\ ticket\ benefits\ \+\ discounts|‹hapkido\ ticket\ benefit›|‹hapkido\ ticket\ benefits›|„hapkido\ ticket\ benefit“|„hapkido\ ticket\ benefits“|〈hapkido\ ticket\ benefit〉|〈hapkido\ ticket\ benefits〉|​hapkido\ ticket\ benefit|​hapkido\ ticket\ benefits|hapkido\ ticket\ benefit​|hapkido\ ticket\ benefits​|⁠hapkido\ ticket\ benefit|⁠hapkido\ ticket\ benefits|hapkido\ ticket\ benefit⁠|hapkido\ ticket\ benefits⁠|﻿hapkido\ ticket\ benefit|﻿hapkido\ ticket\ benefits|hapkido\ ticket\ benefit﻿|hapkido\ ticket\ benefits﻿|great\ hapkido\ ticket\ benefit|great\ hapkido\ ticket\ benefits|great\ hapkido\ ticket\ benefit\ program|discounted\ hapkido\ ticket\ benefit|discounted\ hapkido\ ticket\ benefits|discounted\ hapkido\ ticket\ benefit\ program|employer\-paid\ hapkido\ ticket\ benefit|employer\-paid\ hapkido\ ticket\ benefits|employer\-paid\ hapkido\ ticket\ benefit\ program|company\-paid\ hapkido\ ticket\ benefit|company\-paid\ hapkido\ ticket\ benefits|company\-paid\ hapkido\ ticket\ benefit\ program|exclusive\ hapkido\ ticket\ benefit|exclusive\ hapkido\ ticket\ benefits|exclusive\ hapkido\ ticket\ benefit\ program|premium\ hapkido\ ticket\ benefit|premium\ hapkido\ ticket\ benefits|premium\ hapkido\ ticket\ benefit\ program|hapkido\ ticket\ benefit\ after\ probation|hapkido\ ticket\ benefits\ after\ probation|hapkido\ ticket\ benefit\ for\ part\-time\ employees|hapkido\ ticket\ benefits\ for\ part\-time\ employees|hapkido\ ticket\ benefit\ for\ full\-time\ employees|hapkido\ ticket\ benefits\ for\ full\-time\ employees|hapkido\ ticket\ benefit\?\?|hapkido\ ticket\ benefits\?\?|hapkido\ ticket\ benefits!\?|hapkido\ ticket\ benefit\ for\ customers|hapkido\ ticket\ benefits\ for\ customers|hapkido\ ticket\ benefit\ for\ clients|hapkido\ ticket\ benefits\ for\ clients|hapkido\ ticket\ benefits\ for\ members|hapkido\ ticket\ benefit\ for\ subscribers|hapkido\ ticket\ benefits\ for\ subscribers|hapkido\ ticket\ benefit\ for\ patrons|hapkido\ ticket\ benefits\ for\ patrons|hapkido\ ticket\ benefit\ for\ shoppers|hapkido\ ticket\ benefits\ for\ shoppers|hapkido\ ticket\ benefit\ for\ buyers|hapkido\ ticket\ benefits\ for\ buyers|hapkido\ ticket\ benefit\ for\ users|hapkido\ ticket\ benefits\ for\ users|hapkido\ ticket\ benefit\ studio|hapkido\ ticket\ benefits\ studio|hapkido\ ticket\ benefit\ gymnasium|hapkido\ ticket\ benefits\ gymnasium|hapkido\ ticket\ benefit\ courtyard|hapkido\ ticket\ benefits\ courtyard|hapkido\ ticket\ benefit\ garden|hapkido\ ticket\ benefits\ garden|hapkido\ ticket\ benefit\ rooftop|hapkido\ ticket\ benefits\ rooftop|hapkido\ ticket\ benefit\ clubhouse|hapkido\ ticket\ benefits\ clubhouse|hapkido\ ticket\ benefit\ lodge|hapkido\ ticket\ benefits\ lodge|hapkido\ ticket\ benefit\ resort|hapkido\ ticket\ benefits\ resort|hapkido\ ticket\ benefit\ \$5000|hapkido\ ticket\ benefits\ \$5000|hapkido\ ticket\ benefit\ worth\ \$5000|hapkido\ ticket\ benefits\ worth\ \$5000|hapkido\ ticket\ benefit\ up\ to\ \$5000|hapkido\ ticket\ benefits\ up\ to\ \$5000|hapkido\ ticket\ benefit\ \$925|hapkido\ ticket\ benefits\ \$925|hapkido\ ticket\ benefit\ \$975|hapkido\ ticket\ benefits\ \$975|hapkido\ ticket\ benefit\ per\ annum|hapkido\ ticket\ benefits\ per\ annum|hapkido\ ticket\ benefit\ each\ trimester|hapkido\ ticket\ benefits\ each\ trimester|hapkido\ ticket\ benefit\ per\ trimester|hapkido\ ticket\ benefits\ per\ trimester|hapkido\ ticket\ benefit\ every\ academic\ year|hapkido\ ticket\ benefits\ every\ academic\ year|hapkido\ ticket\ benefit\ each\ academic\ year|hapkido\ ticket\ benefits\ each\ academic\ year|claim\ hapkido\ ticket\ benefit|claim\ hapkido\ ticket\ benefits|redeem\ hapkido\ ticket\ benefit|redeem\ hapkido\ ticket\ benefits|unlock\ hapkido\ ticket\ benefit|unlock\ hapkido\ ticket\ benefits|access\ hapkido\ ticket\ benefit|access\ hapkido\ ticket\ benefits|explore\ hapkido\ ticket\ benefit|explore\ hapkido\ ticket\ benefits|discover\ hapkido\ ticket\ benefit|discover\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ \&\ bonuses|hapkido\ ticket\ benefits\ \&\ bonuses|hapkido\ ticket\ benefit\ \+\ bonuses|hapkido\ ticket\ benefits\ \+\ bonuses|hapkido\ ticket\ benefit\ \&\ offers|hapkido\ ticket\ benefits\ \&\ offers|hapkido\ ticket\ benefit\ \+\ offers|hapkido\ ticket\ benefits\ \+\ offers|hapkido\ ticket\ benefit\ \&\ deals|hapkido\ ticket\ benefits\ \&\ deals|hapkido\ ticket\ benefit\ \+\ deals|hapkido\ ticket\ benefits\ \+\ deals|《hapkido\ ticket\ benefit》|《hapkido\ ticket\ benefits》|「hapkido\ ticket\ benefit」|「hapkido\ ticket\ benefits」|【hapkido\ ticket\ benefit】|【hapkido\ ticket\ benefits】|hapkido\ ticket\ benefit%|hapkido\ ticket\ benefits%|amazing\ hapkido\ ticket\ benefit|amazing\ hapkido\ ticket\ benefits|amazing\ hapkido\ ticket\ benefit\ program|wonderful\ hapkido\ ticket\ benefit|wonderful\ hapkido\ ticket\ benefits|wonderful\ hapkido\ ticket\ benefit\ program|outstanding\ hapkido\ ticket\ benefit|outstanding\ hapkido\ ticket\ benefits|outstanding\ hapkido\ ticket\ benefit\ program|exceptional\ hapkido\ ticket\ benefit|exceptional\ hapkido\ ticket\ benefits|exceptional\ hapkido\ ticket\ benefit\ program|special\ hapkido\ ticket\ benefit|special\ hapkido\ ticket\ benefits|special\ hapkido\ ticket\ benefit\ program|unique\ hapkido\ ticket\ benefit|unique\ hapkido\ ticket\ benefits|unique\ hapkido\ ticket\ benefit\ program|\$200\ hapkido\ ticket\ benefit|\$200\ hapkido\ ticket\ benefits|\$500\ hapkido\ ticket\ benefit|\$500\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ up\ to\ \$500|hapkido\ ticket\ benefits\ up\ to\ \$500|hapkido\ ticket\ benefit\ on\ fridays|hapkido\ ticket\ benefits\ on\ fridays|hapkido\ ticket\ benefit\ on\ weekends|hapkido\ ticket\ benefits\ on\ weekends|hapkido\ ticket\ benefit\ every\ friday|hapkido\ ticket\ benefit\ each\ friday|hapkido\ ticket\ benefit\ for\ athletes|hapkido\ ticket\ benefits\ for\ athletes|hapkido\ ticket\ benefit\ for\ players|hapkido\ ticket\ benefits\ for\ players|hapkido\ ticket\ benefit\ for\ coaches|hapkido\ ticket\ benefits\ for\ coaches|hapkido\ ticket\ benefit\ for\ referees|hapkido\ ticket\ benefits\ for\ referees|hapkido\ ticket\ benefit\ for\ spectators|hapkido\ ticket\ benefits\ for\ spectators|hapkido\ ticket\ benefit\ for\ fans|hapkido\ ticket\ benefits\ for\ fans|hapkido\ ticket\ benefit\ for\ supporters|hapkido\ ticket\ benefits\ for\ supporters|hapkido\ ticket\ benefit\ field|hapkido\ ticket\ benefits\ field|hapkido\ ticket\ benefit\ court|hapkido\ ticket\ benefits\ court|hapkido\ ticket\ benefit\ pitch|hapkido\ ticket\ benefits\ pitch|hapkido\ ticket\ benefit\ rink|hapkido\ ticket\ benefits\ rink|hapkido\ ticket\ benefit\ pool|hapkido\ ticket\ benefits\ pool|hapkido\ ticket\ benefit\ track|hapkido\ ticket\ benefits\ track|hapkido\ ticket\ benefit\ trail|hapkido\ ticket\ benefits\ trail|hapkido\ ticket\ benefit\ beach|hapkido\ ticket\ benefits\ beach|hapkido\ ticket\ benefit\ \$5500|hapkido\ ticket\ benefits\ \$5500|hapkido\ ticket\ benefit\ worth\ \$5500|hapkido\ ticket\ benefits\ worth\ \$5500|hapkido\ ticket\ benefit\ up\ to\ \$5500|hapkido\ ticket\ benefits\ up\ to\ \$5500|hapkido\ ticket\ benefit\ \$1025|hapkido\ ticket\ benefits\ \$1025|hapkido\ ticket\ benefit\ \$1075|hapkido\ ticket\ benefits\ \$1075|hapkido\ ticket\ benefit\ each\ season|hapkido\ ticket\ benefits\ each\ season|hapkido\ ticket\ benefit\ per\ season|hapkido\ ticket\ benefits\ per\ season|hapkido\ ticket\ benefit\ every\ term|hapkido\ ticket\ benefits\ every\ term|hapkido\ ticket\ benefit\ each\ term|hapkido\ ticket\ benefits\ each\ term|hapkido\ ticket\ benefit\ per\ term|hapkido\ ticket\ benefits\ per\ term|join\ hapkido\ ticket\ benefit|join\ hapkido\ ticket\ benefits|try\ hapkido\ ticket\ benefit|try\ hapkido\ ticket\ benefits|book\ hapkido\ ticket\ benefit|book\ hapkido\ ticket\ benefits|reserve\ hapkido\ ticket\ benefit|reserve\ hapkido\ ticket\ benefits|schedule\ hapkido\ ticket\ benefit|schedule\ hapkido\ ticket\ benefits|attend\ hapkido\ ticket\ benefit|attend\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ \&\ prizes|hapkido\ ticket\ benefits\ \&\ prizes|hapkido\ ticket\ benefit\ \+\ prizes|hapkido\ ticket\ benefits\ \+\ prizes|hapkido\ ticket\ benefit\ \&\ gifts|hapkido\ ticket\ benefits\ \&\ gifts|hapkido\ ticket\ benefit\ \+\ gifts|hapkido\ ticket\ benefits\ \+\ gifts|hapkido\ ticket\ benefit\ \&\ treats|hapkido\ ticket\ benefits\ \&\ treats|hapkido\ ticket\ benefit\ \+\ treats|hapkido\ ticket\ benefits\ \+\ treats|〔hapkido\ ticket\ benefit〕|〔hapkido\ ticket\ benefits〕|『hapkido\ ticket\ benefit』|『hapkido\ ticket\ benefits』|hapkido\ ticket\ benefit_|hapkido\ ticket\ benefits_|hapkido\ ticket\ benefit>|hapkido\ ticket\ benefits>|our\ weekly\ hapkido\ ticket\ benefit|our\ weekly\ hapkido\ ticket\ benefits|our\ monthly\ hapkido\ ticket\ benefit|our\ monthly\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefits\ of\ \$75|weekly\ hapkido\ ticket\ benefits\ package|hapkido\ ticket\ benefit\ for\ casual\ staff|hapkido\ ticket\ benefits\ for\ casual\ staff|hapkido\ ticket\ benefit\ for\ agency\ staff|hapkido\ ticket\ benefits\ for\ agency\ staff|hapkido\ ticket\ benefit\ for\ associates|hapkido\ ticket\ benefits\ for\ associates|hapkido\ ticket\ benefit\ for\ consultants|hapkido\ ticket\ benefits\ for\ consultants|hapkido\ ticket\ benefit\ for\ bar\ staff|hapkido\ ticket\ benefits\ for\ bar\ staff|hapkido\ ticket\ benefit\ for\ leadership|hapkido\ ticket\ benefits\ for\ leadership|hapkido\ ticket\ benefit\ for\ supervisors|hapkido\ ticket\ benefits\ for\ supervisors|hapkido\ ticket\ benefit\ of\ 200\ dollars|hapkido\ ticket\ benefits\ of\ 200\ dollars|hapkido\ ticket\ benefit\ for\ employees\ only|hapkido\ ticket\ benefits\ for\ employees\ only|hapkido\ ticket\ benefit\ up\ to\ \$50|hapkido\ ticket\ benefits\ up\ to\ \$50|hapkido\ ticket\ benefit\ \$50|hapkido\ ticket\ benefits\ \$50|hapkido\ ticket\ benefit\ \-\ free|hapkido\ ticket\ benefits\ \-\ free|hapkido\ ticket\ benefit\ starting\ now|hapkido\ ticket\ benefits\ starting\ now|unlimited\ hapkido\ ticket\ benefit|unlimited\ hapkido\ ticket\ benefits|unlimited\ hapkido\ ticket\ benefit\ program|full\ hapkido\ ticket\ benefit|full\ hapkido\ ticket\ benefits|full\ hapkido\ ticket\ benefit\ program|comprehensive\ hapkido\ ticket\ benefit|comprehensive\ hapkido\ ticket\ benefits|comprehensive\ hapkido\ ticket\ benefit\ program|onsite\ hapkido\ ticket\ benefit|onsite\ hapkido\ ticket\ benefits|onsite\ hapkido\ ticket\ benefit\ program|on\-site\ hapkido\ ticket\ benefit|on\-site\ hapkido\ ticket\ benefits|on\-site\ hapkido\ ticket\ benefit\ program|hapkido\ ticket\ benefit\ programme|hapkido\ ticket\ benefits\ programme|hapkido\ ticket\ benefit\ programmes|hapkido\ ticket\ benefit\ \(annual\)|hapkido\ ticket\ benefits\ \(annual\)|hapkido\ ticket\ benefit\ covered|hapkido\ ticket\ benefits\ covered|hapkido\ ticket\ benefit\ upon\ joining|hapkido\ ticket\ benefits\ upon\ joining|hapkido\ ticket\ benefit\ on\ joining|hapkido\ ticket\ benefit\ when\ you\ join|hapkido\ ticket\ benefit\ program:|hapkido\ ticket\ benefit\ program\?|hapkido\ ticket\ benefits\ program:|\*\*hapkido\ ticket\ benefit\ program\*\*|\*hapkido\ ticket\ benefit\ program\*|hapkido\ ticket\ benefit\ deals|hapkido\ ticket\ benefit\ offers|hapkido\ ticket\ benefits\ deals|hapkido\ ticket\ benefits\ offers|hapkido\ ticket\ benefit\ included\?|hapkido\ ticket\ benefits\ included\?|hapkido\ ticket\ benefit\ guaranteed|hapkido\ ticket\ benefits\ guaranteed|hapkido\ ticket\ benefit\ on\ us|hapkido\ ticket\ benefits\ on\ us|hapkido\ ticket\ benefit\ too|hapkido\ ticket\ benefits\ too|hapkido\ ticket\ benefit\ in\ pay|hapkido\ ticket\ benefits\ in\ pay|hapkido\ ticket\ benefit\ \(level\ 2\)|hapkido\ ticket\ benefits\ \(level\ 2\)|hapkido\ ticket\ benefit\ level\ 2|hapkido\ ticket\ benefits\ level\ 2|hapkido\ ticket\ benefit\ \(level\ 3\)|hapkido\ ticket\ benefit\ level\ 3|hapkido\ ticket\ benefit\ \(optional\)|hapkido\ ticket\ benefits\ \(optional\)|hapkido\ ticket\ benefit\ \(voluntary\)|hapkido\ ticket\ benefits\ \(voluntary\)|hapkido\ ticket\ benefit\ \(elective\)|hapkido\ ticket\ benefits\ \(elective\)|hapkido\ ticket\ benefit\ \(extra\)|hapkido\ ticket\ benefits\ \(extra\)|hapkido\ ticket\ benefit\ \(bonus\)|hapkido\ ticket\ benefits\ \(bonus\)|hapkido\ ticket\ benefit\ \(additional\)|hapkido\ ticket\ benefits\ \(additional\)|hapkido\ ticket\ benefit\ \(available\)|hapkido\ ticket\ benefits\ \(available\)|hapkido\ ticket\ benefit\ \(offered\)|hapkido\ ticket\ benefits\ \(offered\)|hapkido\ ticket\ benefit\ \(provided\)|hapkido\ ticket\ benefits\ \(provided\)|hapkido\ ticket\ benefit\ \(complimentary\)|hapkido\ ticket\ benefits\ \(complimentary\)|hapkido\ ticket\ benefit\ \(free\ of\ charge\)|hapkido\ ticket\ benefits\ \(free\ of\ charge\)|hapkido\ ticket\ benefit\ \(at\ no\ cost\)|hapkido\ ticket\ benefits\ \(at\ no\ cost\)|hapkido\ ticket\ benefit\ \(where\ applicable\)|hapkido\ ticket\ benefits\ \(where\ applicable\)|hapkido\ ticket\ benefit\ \(subject\ to\ availability\)|hapkido\ ticket\ benefits\ \(subject\ to\ availability\)|hapkido\ ticket\ benefit\ \(terms\ apply\)|hapkido\ ticket\ benefits\ \(terms\ apply\)|hapkido\ ticket\ benefit\ optional|hapkido\ ticket\ benefits\ optional|optional\ hapkido\ ticket\ benefit|optional\ hapkido\ ticket\ benefits|hapkido\ ticket\ optional\ benefit|hapkido\ ticket\ optional\ benefits|hapkido\ ticket\ benefit\ as\ an\ extra|hapkido\ ticket\ benefits\ as\ an\ extra|hapkido\ ticket\ benefit\ as\ a\ bonus|hapkido\ ticket\ benefits\ as\ a\ bonus|hapkido\ ticket\ benefit\ where\ applicable|hapkido\ ticket\ benefits\ where\ applicable|hapkido\ ticket\ benefit\ subject\ to\ availability|hapkido\ ticket\ benefits\ subject\ to\ availability|hapkido\ ticket\ benefit\ terms\ apply|hapkido\ ticket\ benefits\ terms\ apply|hapkido\ ticket\ benefit\ at\ no\ extra\ cost|hapkido\ ticket\ benefits\ at\ no\ extra\ cost|hapkido\ ticket\ benefit\ free\ of\ charge|hapkido\ ticket\ benefits\ free\ of\ charge|hapkido\ ticket\ benefit\ at\ no\ charge|hapkido\ ticket\ benefits\ at\ no\ charge|hapkido\ ticket\ benefit\ as\ part\ of\ compensation|hapkido\ ticket\ benefits\ as\ part\ of\ compensation|hapkido\ ticket\ benefit\ available\ now|hapkido\ ticket\ benefits\ available\ now|hapkido\ ticket\ benefit\ to\ employees|hapkido\ ticket\ benefits\ to\ employees|hapkido\ ticket\ benefit\ offering|hapkido\ ticket\ benefits\ offering|hapkido\ ticket\ benefit\ as\ well|hapkido\ ticket\ benefits\ as\ well|hapkido\ ticket\ benefit\ daily|hapkido\ ticket\ benefits\ daily|hapkido\ ticket\ benefit\ at\ work|hapkido\ ticket\ benefits\ at\ work|hapkido\ ticket\ benefit\ on\ site|hapkido\ ticket\ benefits\ on\ site|hapkido\ ticket\ benefit\ program\ at\ work|hapkido\ ticket\ benefit\ program\ on\ site|hapkido\ ticket\ benefit—included|hapkido\ ticket\ benefits—included|hapkido\ ticket\ benefit\ \&\ program|hapkido\ ticket\ benefits\ \&\ program|hapkido\ ticket\ benefit\ \(no\ cost\)|hapkido\ ticket\ benefits\ \(no\ cost\)|hapkido\ ticket\ benefit\ for\ the\ season|hapkido\ ticket\ benefits\ for\ the\ season|hapkido\ ticket\ benefit\ annual|hapkido\ ticket\ benefits\ annual|eligible\ for\ hapkido\ ticket\ benefit|eligible\ for\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ eligible|hapkido\ ticket\ benefits\ eligible|free\ hapkido\ ticket\ benefit\ \(optional\)|free\ hapkido\ ticket\ benefits\ \(optional\)|hapkido\ ticket\ benefit\ \(perk\)|hapkido\ ticket\ benefits\ \(perk\)|hapkido\ ticket\ benefit\ \(yearly\)|hapkido\ ticket\ benefits\ \(yearly\)|hapkido\ ticket\ benefit\ \(seasonal\)|hapkido\ ticket\ benefits\ \(seasonal\)|hapkido\ ticket\ benefit\ \(unlimited\)|hapkido\ ticket\ benefits\ \(unlimited\)|hapkido\ ticket\ benefit\ \(for\ all\)|hapkido\ ticket\ benefits\ \(for\ all\)|hapkido\ ticket\ benefit\ \(season\)|hapkido\ ticket\ benefits\ \(season\)|hapkido\ ticket\ benefit\ for\ cousin|hapkido\ ticket\ benefits\ for\ cousin|hapkido\ ticket\ benefit\ for\ son|hapkido\ ticket\ benefits\ for\ son|hapkido\ ticket\ benefit\ for\ daughter|hapkido\ ticket\ benefits\ for\ daughter|hapkido\ ticket\ benefit\ for\ brother|hapkido\ ticket\ benefits\ for\ brother|hapkido\ ticket\ benefit\ for\ sister|hapkido\ ticket\ benefits\ for\ sister|hapkido\ ticket\ benefit\ for\ husband|hapkido\ ticket\ benefits\ for\ husband|hapkido\ ticket\ benefit\ for\ wife|hapkido\ ticket\ benefits\ for\ wife|hapkido\ ticket\ benefit\ for\ niece|hapkido\ ticket\ benefits\ for\ niece|hapkido\ ticket\ benefit\ for\ nephew|hapkido\ ticket\ benefits\ for\ nephew|hapkido\ ticket\ benefit\ for\ uncle|hapkido\ ticket\ benefits\ for\ uncle|hapkido\ ticket\ benefit\ for\ aunt|hapkido\ ticket\ benefits\ for\ aunt|hapkido\ ticket\ benefit\ for\ grandchild|hapkido\ ticket\ benefits\ for\ grandchild|hapkido\ ticket\ benefit\ for\ sibling|hapkido\ ticket\ benefits\ for\ sibling|hapkido\ ticket\ benefit\ for\ parent|hapkido\ ticket\ benefits\ for\ parent|hapkido\ ticket\ benefit\ for\ mother|hapkido\ ticket\ benefits\ for\ mother|hapkido\ ticket\ benefit\ for\ father|hapkido\ ticket\ benefits\ for\ father|hapkido\ ticket\ benefit\ for\ child|hapkido\ ticket\ benefits\ for\ child|hapkido\ ticket\ benefit\ for\ spouse|hapkido\ ticket\ benefits\ for\ spouse|hapkido\ ticket\ benefit\ for\ partner|hapkido\ ticket\ benefits\ for\ partner|hapkido\ ticket\ benefit\ for\ dependent|hapkido\ ticket\ benefits\ for\ dependent|hapkido\ ticket\ benefit\ for\ retiree|hapkido\ ticket\ benefits\ for\ retiree|hapkido\ ticket\ benefit\ for\ veteran|hapkido\ ticket\ benefits\ for\ veteran|hapkido\ ticket\ benefit\ for\ senior|hapkido\ ticket\ benefits\ for\ senior|hapkido\ ticket\ benefit\ for\ grandparent|hapkido\ ticket\ benefits\ for\ grandparent|hapkido\ ticket\ benefit\ for\ toddler|hapkido\ ticket\ benefits\ for\ toddler|hapkido\ ticket\ benefit\ for\ infant|hapkido\ ticket\ benefits\ for\ infant|hapkido\ ticket\ benefit\ for\ baby|hapkido\ ticket\ benefits\ for\ baby|hapkido\ ticket\ benefit\ for\ teen|hapkido\ ticket\ benefits\ for\ teen|hapkido\ ticket\ benefit\ for\ teenager|hapkido\ ticket\ benefits\ for\ teenager|hapkido\ ticket\ benefit\ for\ adult|hapkido\ ticket\ benefits\ for\ adult|hapkido\ ticket\ benefit\ for\ woman|hapkido\ ticket\ benefits\ for\ woman|hapkido\ ticket\ benefit\ for\ man|hapkido\ ticket\ benefits\ for\ man|hapkido\ ticket\ benefit\ for\ girl|hapkido\ ticket\ benefits\ for\ girl|hapkido\ ticket\ benefit\ for\ boy|hapkido\ ticket\ benefits\ for\ boy|hapkido\ ticket\ benefit\ for\ your\ family|hapkido\ ticket\ benefits\ for\ your\ family|hapkido\ ticket\ benefit\ for\ family|hapkido\ ticket\ benefits\ for\ family|hapkido\ ticket\ benefit\ for\ your\ friends|hapkido\ ticket\ benefits\ for\ your\ friends|hapkido\ ticket\ benefit\ program\ included|hapkido\ ticket\ benefits\ program\ included|hapkido\ ticket\ benefit\ package\ included|hapkido\ ticket\ benefits\ package\ included|hapkido\ ticket\ benefit\ plan\ included|hapkido\ ticket\ benefits\ plan\ included|hapkido\ ticket\ benefit\ for\ coworkers|hapkido\ ticket\ benefits\ for\ coworkers|hapkido\ ticket\ benefit\ for\ co\-workers|hapkido\ ticket\ benefits\ for\ co\-workers|hapkido\ ticket\ benefit\ for\ coworker|hapkido\ ticket\ benefits\ for\ coworker|hapkido\ ticket\ benefit\ tomorrow|hapkido\ ticket\ benefits\ tomorrow|hapkido\ ticket\ benefit\ forever|hapkido\ ticket\ benefits\ forever|hapkido\ ticket\ benefit\ plus|hapkido\ ticket\ benefits\ plus|hapkido\ ticket\ benefit\ tonight|hapkido\ ticket\ benefits\ tonight|hapkido\ ticket\ benefit\ always|hapkido\ ticket\ benefits\ always|hapkido\ ticket\ benefit\ gym|hapkido\ ticket\ benefits\ gym|hapkido\ ticket\ benefit\ \(gym\)|hapkido\ ticket\ benefits\ \(gym\)|hapkido\ ticket\ benefit\ for\ friend|hapkido\ ticket\ benefits\ for\ friend|hapkido\ ticket\ benefit\ for\ friends|hapkido\ ticket\ benefits\ for\ friends|hapkido\ ticket\ benefit\ for\ grandma|hapkido\ ticket\ benefits\ for\ grandma|hapkido\ ticket\ benefit\ for\ grandpa|hapkido\ ticket\ benefits\ for\ grandpa|hapkido\ ticket\ benefit\ for\ roommate|hapkido\ ticket\ benefits\ for\ roommate|hapkido\ ticket\ benefit\ for\ boyfriend|hapkido\ ticket\ benefits\ for\ boyfriend|hapkido\ ticket\ benefit\ for\ girlfriend|hapkido\ ticket\ benefits\ for\ girlfriend|hapkido\ ticket\ benefit\ of\ \$650|hapkido\ ticket\ benefits\ of\ \$650|hapkido\ ticket\ benefit\ worth\ \$650|hapkido\ ticket\ benefits\ worth\ \$650|hapkido\ ticket\ benefit\ up\ to\ \$650|hapkido\ ticket\ benefits\ up\ to\ \$650|hapkido\ ticket\ benefit\ \$650|hapkido\ ticket\ benefits\ \$650|hapkido\ ticket\ benefit\ of\ \$750|hapkido\ ticket\ benefits\ of\ \$750|hapkido\ ticket\ benefit\ worth\ \$750|hapkido\ ticket\ benefits\ worth\ \$750|hapkido\ ticket\ benefit\ up\ to\ \$750|hapkido\ ticket\ benefits\ up\ to\ \$750|hapkido\ ticket\ benefit\ \$750|hapkido\ ticket\ benefits\ \$750|hapkido\ ticket\ benefit\ of\ \$850|hapkido\ ticket\ benefits\ of\ \$850|hapkido\ ticket\ benefit\ worth\ \$850|hapkido\ ticket\ benefits\ worth\ \$850|hapkido\ ticket\ benefit\ up\ to\ \$850|hapkido\ ticket\ benefits\ up\ to\ \$850|hapkido\ ticket\ benefit\ \$850|hapkido\ ticket\ benefits\ \$850|hapkido\ ticket\ benefit\ \(pool\)|hapkido\ ticket\ benefits\ \(pool\)|hapkido\ ticket\ benefit\ \(court\)|hapkido\ ticket\ benefits\ \(court\)|hapkido\ ticket\ benefit\ \(field\)|hapkido\ ticket\ benefits\ \(field\)|hapkido\ ticket\ benefit\ \(track\)|hapkido\ ticket\ benefits\ \(track\)|hapkido\ ticket\ benefit\ \(rink\)|hapkido\ ticket\ benefits\ \(rink\)|hapkido\ ticket\ benefit\ \(studio\)|hapkido\ ticket\ benefits\ \(studio\)|hapkido\ ticket\ benefit"|hapkido\ ticket\ benefits"|hapkido\ ticket\ benefit'|hapkido\ ticket\ benefits'|hapkido\ ticket\ benefit\]|hapkido\ ticket\ benefits\]|hapkido\ ticket\ benefit\}|hapkido\ ticket\ benefits\}|hapkido\ ticket\ benefit”|hapkido\ ticket\ benefits”|hapkido\ ticket\ benefit’|hapkido\ ticket\ benefits’|hapkido\ ticket\ benefit»|hapkido\ ticket\ benefits»|employer\ hapkido\ ticket\ benefit|employer\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ paid|hapkido\ ticket\ benefits\ paid|hapkido\ ticket\ benefit\ quarterly|hapkido\ ticket\ benefits\ quarterly|hapkido\ ticket\ benefit\ 2x\ a\ month|hapkido\ ticket\ benefits\ 2x\ a\ month|hapkido\ ticket\ benefit\ 2x\ per\ month|hapkido\ ticket\ benefits\ 2x\ per\ month|hapkido\ ticket\ benefit\ 2x\ monthly|hapkido\ ticket\ benefits\ 2x\ monthly|\-\ hapkido\ ticket\ benefit|\-\ hapkido\ ticket\ benefits|•\ hapkido\ ticket\ benefit|•\ hapkido\ ticket\ benefits|·\ hapkido\ ticket\ benefit|·\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ —|hapkido\ ticket\ benefits\ —|hapkido\ ticket\ benefit\ •|hapkido\ ticket\ benefits\ •|hapkido\ ticket\ benefit\ \(sauna\)|hapkido\ ticket\ benefits\ \(sauna\)|hapkido\ ticket\ benefit\ \(spa\)|hapkido\ ticket\ benefits\ \(spa\)|hapkido\ ticket\ benefit\ sauna|hapkido\ ticket\ benefits\ sauna|hapkido\ ticket\ benefit\ spa|hapkido\ ticket\ benefits\ spa|hapkido\ ticket\ benefit\ for\ pets|hapkido\ ticket\ benefits\ for\ pets|hapkido\ ticket\ benefit\ for\ pet|hapkido\ ticket\ benefits\ for\ pet|hapkido\ ticket\ benefit\ plus\ perks|hapkido\ ticket\ benefits\ plus\ perks|hapkido\ ticket\ benefit\ plus\ benefits|hapkido\ ticket\ benefits\ plus\ benefits|hapkido\ ticket\ benefit\ plus\ extras|hapkido\ ticket\ benefits\ plus\ extras|hapkido\ ticket\ benefit\ plus\ rewards|hapkido\ ticket\ benefits\ plus\ rewards|hapkido\ ticket\ benefit\ plus\ bonuses|hapkido\ ticket\ benefits\ plus\ bonuses|hapkido\ ticket\ benefit\ of\ \$450|hapkido\ ticket\ benefits\ of\ \$450|hapkido\ ticket\ benefit\ worth\ \$450|hapkido\ ticket\ benefits\ worth\ \$450|hapkido\ ticket\ benefit\ up\ to\ \$450|hapkido\ ticket\ benefits\ up\ to\ \$450|hapkido\ ticket\ benefit\ \$450|hapkido\ ticket\ benefits\ \$450|hapkido\ ticket\ benefit\ of\ \$550|hapkido\ ticket\ benefits\ of\ \$550|hapkido\ ticket\ benefit\ worth\ \$550|hapkido\ ticket\ benefits\ worth\ \$550|hapkido\ ticket\ benefit\ up\ to\ \$550|hapkido\ ticket\ benefits\ up\ to\ \$550|hapkido\ ticket\ benefit\ \$550|hapkido\ ticket\ benefits\ \$550|hapkido\ ticket\ benefit\ of\ \$350|hapkido\ ticket\ benefits\ of\ \$350|hapkido\ ticket\ benefit\ worth\ \$350|hapkido\ ticket\ benefits\ worth\ \$350|hapkido\ ticket\ benefit\ up\ to\ \$350|hapkido\ ticket\ benefits\ up\ to\ \$350|hapkido\ ticket\ benefit\ \$350|hapkido\ ticket\ benefits\ \$350|\$350\ hapkido\ ticket\ benefit|\$350\ hapkido\ ticket\ benefits|up\ to\ \$350\ hapkido\ ticket\ benefit|up\ to\ \$350\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ of\ \$1050|hapkido\ ticket\ benefits\ of\ \$1050|hapkido\ ticket\ benefit\ worth\ \$1050|hapkido\ ticket\ benefits\ worth\ \$1050|hapkido\ ticket\ benefit\ up\ to\ \$1050|hapkido\ ticket\ benefits\ up\ to\ \$1050|hapkido\ ticket\ benefit\ \$1050|hapkido\ ticket\ benefits\ \$1050|\$1050\ hapkido\ ticket\ benefit|\$1050\ hapkido\ ticket\ benefits|up\ to\ \$1050\ hapkido\ ticket\ benefit|up\ to\ \$1050\ hapkido\ ticket\ benefits|hapkido\ ticket\ benefit\ for\ dogs|hapkido\ ticket\ benefits\ for\ dogs|hapkido\ ticket\ benefit\ for\ cats|hapkido\ ticket\ benefits\ for\ cats|hapkido\ ticket\ benefit\ for\ pet\ owners|hapkido\ ticket\ benefits\ for\ pet\ owners|hapkido\ ticket\ benefit\ \(dogs\)|hapkido\ ticket\ benefits\ \(dogs\)|hapkido\ ticket\ benefit\ \(cats\)|hapkido\ ticket\ benefits\ \(cats\)|hapkido\ ticket\ benefit\ 3x\ a\ month|hapkido\ ticket\ benefits\ 3x\ a\ month|hapkido\ ticket\ benefit\ 3x\ per\ month|hapkido\ ticket\ benefits\ 3x\ per\ month|hapkido\ ticket\ benefit\ 3x\ monthly|hapkido\ ticket\ benefits\ 3x\ monthly|hapkido\ ticket\ benefit\ twice\ per\ month|hapkido\ ticket\ benefits\ twice\ per\ month|hapkido\ ticket\ benefit\ once\ per\ month|hapkido\ ticket\ benefits\ once\ per\ month|hapkido\ ticket\ benefit\ for\ teams|hapkido\ ticket\ benefits\ for\ teams|hapkido\ ticket\ benefit\ for\ the\ teams|hapkido\ ticket\ benefits\ for\ the\ teams|hapkido\ ticket\ benefit\ payment|hapkido\ ticket\ benefits\ payment|hapkido\ ticket\ benefit\ payments|hapkido\ ticket\ benefits\ payments|hapkido\ ticket\ benefit\ contribution|hapkido\ ticket\ benefits\ contribution|hapkido\ ticket\ benefit\ contributions|hapkido\ ticket\ benefits\ contributions|hapkido\ ticket\ benefit\ program\ \$400|hapkido\ ticket\ benefits\ program\ \$400|hapkido\ ticket\ benefit\ package\ \$400|hapkido\ ticket\ benefits\ package\ \$400|hapkido\ ticket\ benefit\ plan\ \$400|hapkido\ ticket\ benefits\ plan\ \$400|hapkido\ ticket\ benefit\ program\ worth\ \$400|hapkido\ ticket\ benefits\ program\ worth\ \$400|hapkido\ ticket\ benefit\ package\ worth\ \$400|hapkido\ ticket\ benefits\ package\ worth\ \$400|free\ hapkido\ ticket\ benefit\ \$400|free\ hapkido\ ticket\ benefits\ \$400|hapkido\ ticket\ benefit\ for\ staff\?|hapkido\ ticket\ benefits\ for\ staff\?|hapkido\ ticket\ benefit\ for\ employees\?|hapkido\ ticket\ benefits\ for\ employees\?|hapkido\ ticket\ benefit\ for\ staff:|hapkido\ ticket\ benefits\ for\ staff:|hapkido\ ticket\ benefit\ for\ employees:|hapkido\ ticket\ benefits\ for\ employees:|hapkido\ ticket\ benefit\ for\ team\?|hapkido\ ticket\ benefits\ for\ team\?|hapkido\ ticket\ benefit\ for\ teams\?|hapkido\ ticket\ benefits\ for\ teams\?|hapkido\ ticket\ benefits\ for\ directors|hapkido\ ticket\ benefits\ on\ joining|the\ hapkido\ ticket\ benefits\ for\ employees|hapkido\ ticket\ benefits\ package\ provided|hapkido\ ticket\ benefits\ for\ gig\ workers|hapkido\ ticket\ benefits\ worth\ \$200|hapkido\ ticket\ benefits\ program\ on\ site|hapkido\ ticket\ benefit\ \$250|hapkido\ ticket\ benefit\ for\ ferrets|hapkido\ ticket\ benefits\ for\ ferrets|hapkido\ ticket\ benefit\ administration|hapkido\ ticket\ benefits\ administration|hapkido\ ticket\ benefit\ provided\ monthly|hapkido\ ticket\ benefits\ provided\ monthly|hapkido\ ticket\ benefits\ for\ nurses|hapkido\ ticket\ benefits\ for\ drivers|hapkido\ ticket\ benefit\ for\ all\ nurses|hapkido\ ticket\ benefits\ for\ all\ nurses|hapkido\ ticket\ benefit\ of\ \$12345|hapkido\ ticket\ benefits\ of\ \$12345|hapkido\ ticket\ benefit\ worth\ \$12345|hapkido\ ticket\ benefits\ worth\ \$12345|hapkido\ ticket\ benefit\ up\ to\ \$12345|hapkido\ ticket\ benefits\ up\ to\ \$12345|hapkido\ ticket\ benefit\ \$12345|hapkido\ ticket\ benefits\ \$12345|\$12345\ hapkido\ ticket\ benefit|\$12345\ hapkido\ ticket\ benefits|up\ to\ \$12345\ hapkido\ ticket\ benefit|up\ to\ \$12345\ hapkido\ ticket\ benefits|a\ hapkido\-ticket\-benefits|a\ hapkido\-ticket\-benefit\ program|a\ hapkido\-ticket\-benefits\ program|a\ hapkido\-ticket\-benefit\ plan|a\ hapkido\-ticket\-benefits\ plan|a\ hapkido\-ticket\-benefit\ package|a\ hapkido\-ticket\-benefits\ package|the\ hapkido\-ticket\-benefit\ program|the\ hapkido\-ticket\-benefits\ program|the\ hapkido\-ticket\-benefit\ plan|the\ hapkido\-ticket\-benefits\ plan|the\ hapkido\-ticket\-benefit\ package|the\ hapkido\-ticket\-benefits\ package|complimentary\ hapkido\ ticket\ benefit\ for\ volunteers|complimentary\ hapkido\ ticket\ benefits\ for\ volunteers|complimentary\ hapkido\ ticket\ benefit\ for\ dependents|complimentary\ hapkido\ ticket\ benefits\ for\ dependents|complimentary\ hapkido\ ticket\ benefit\ for\ staff|complimentary\ hapkido\ ticket\ benefits\ for\ staff|complimentary\ hapkido\ ticket\ benefit\ for\ employees|complimentary\ hapkido\ ticket\ benefits\ for\ employees|complimentary\ hapkido\-ticket\-benefit|complimentary\ hapkido\-ticket\-benefits|yearly\ hapkido\ ticket\ benefit\ for\ volunteers|yearly\ hapkido\ ticket\ benefits\ for\ volunteers|yearly\ hapkido\ ticket\ benefit\ for\ dependents|yearly\ hapkido\ ticket\ benefits\ for\ dependents|yearly\ hapkido\ ticket\ benefit\ for\ staff|yearly\ hapkido\ ticket\ benefits\ for\ staff|yearly\ hapkido\ ticket\ benefit\ for\ employees|yearly\ hapkido\ ticket\ benefits\ for\ employees|yearly\ hapkido\-ticket\-benefit|yearly\ hapkido\-ticket\-benefits|hapkido\ ticket\ benefit\ for\ all\ volunteers|hapkido\ ticket\ benefits\ for\ all\ volunteers|hapkido\ ticket\ benefit\ for\ all\ dependents|hapkido\ ticket\ benefits\ for\ all\ dependents|hapkido\ ticket\ benefit\ program\ for\ volunteers|hapkido\ ticket\ benefits\ program\ for\ volunteers|hapkido\ ticket\ benefit\ program\ for\ dependents|hapkido\ ticket\ benefits\ program\ for\ dependents|hapkido\ ticket\ benefit\ plan\ for\ volunteers|hapkido\ ticket\ benefits\ plan\ for\ volunteers|hapkido\ ticket\ benefit\ plan\ for\ dependents|hapkido\ ticket\ benefits\ plan\ for\ dependents|the\ hapkido\ ticket\-benefit|free\ hapkido\-ticket\-benefit|free\ hapkido\-ticket\-benefits|monthly\ hapkido\-ticket\-benefit|monthly\ hapkido\-ticket\-benefits|our\ hapkido\-ticket\-benefit|our\ hapkido\-ticket\-benefits|your\ hapkido\-ticket\-benefit|your\ hapkido\-ticket\-benefits|with\ hapkido\-ticket\-benefit|with\ hapkido\-ticket\-benefits|includes\ hapkido\-ticket\-benefit|includes\ hapkido\-ticket\-benefits|includes\ a\ hapkido\-ticket\-benefit|includes\ a\ hapkido\-ticket\-benefits|includes\ the\ hapkido\-ticket\-benefit|includes\ the\ hapkido\-ticket\-benefits|with\ a\ hapkido\-ticket\-benefit|with\ a\ hapkido\-ticket\-benefits|with\ the\ hapkido\-ticket\-benefit|with\ the\ hapkido\-ticket\-benefits|free\ hapkido\ ticket\-benefit|free\ hapkido\ ticket\-benefits|monthly\ hapkido\ ticket\-benefit|monthly\ hapkido\ ticket\-benefits|our\ hapkido\ ticket\-benefit|our\ hapkido\ ticket\-benefits|hapkido\-ticket\-benefit\ program|hapkido\-ticket\-benefits\ program|free\ hapkido\-ticket\-benefit\ program|monthly\ hapkido\-ticket\-benefit\ program|hapkido\-ticket\-benefit\ plan|hapkido\-ticket\-benefits\ plan|free\ hapkido\-ticket\-benefit\ plan|monthly\ hapkido\-ticket\-benefit\ plan|hapkido\-ticket\-benefit\ package|hapkido\-ticket\-benefits\ package|free\ hapkido\-ticket\-benefit\ package|monthly\ hapkido\-ticket\-benefit\ package|\(hapkido\-ticket\-benefit\)|\(hapkido\-ticket\-benefits\)|\(hapkido\ ticket\ benefits\)|\(hapkido\-ticket\ benefit\)|\(hapkido\-ticket\ benefits\)|hapkido\-ticket\-benefit\.\.\.|hapkido\-ticket\-benefits\.\.\.|excellent\ hapkido\ ticket\ benefit|excellent\ hapkido\ ticket\ benefits|excellent\ hapkido\-ticket\-benefit|excellent\ hapkido\-ticket\-benefits|generous\ hapkido\-ticket\-benefit|generous\ hapkido\-ticket\-benefits|a\ generous\ hapkido\ ticket\ benefit|a\ generous\ hapkido\ ticket\ benefits|a\ generous\ hapkido\-ticket\-benefit|a\ generous\ hapkido\-ticket\-benefits|the\ generous\ hapkido\ ticket\ benefit|the\ generous\ hapkido\ ticket\ benefits|the\ generous\ hapkido\-ticket\-benefit|the\ generous\ hapkido\-ticket\-benefits|great\ hapkido\-ticket\-benefit|great\ hapkido\-ticket\-benefits|fantastic\ hapkido\ ticket\ benefit|fantastic\ hapkido\ ticket\ benefits|fantastic\ hapkido\-ticket\-benefit|fantastic\ hapkido\-ticket\-benefits|amazing\ hapkido\-ticket\-benefit|amazing\ hapkido\-ticket\-benefits|superb\ hapkido\ ticket\ benefit|superb\ hapkido\ ticket\ benefits|superb\ hapkido\-ticket\-benefit|superb\ hapkido\-ticket\-benefits|outstanding\ hapkido\-ticket\-benefit|outstanding\ hapkido\-ticket\-benefits|incredible\ hapkido\ ticket\ benefit|incredible\ hapkido\ ticket\ benefits|incredible\ hapkido\-ticket\-benefit|incredible\ hapkido\-ticket\-benefits|hapkido\ ticket\ benefit\ provided\ to\ staff|hapkido\ ticket\ benefits\ provided\ to\ staff|hapkido\ ticket\ benefit\ provided\ to\ employees|hapkido\ ticket\ benefits\ provided\ to\ employees|hapkido\ ticket\ benefit\ provided\ to\ all\ staff|hapkido\ ticket\ benefits\ provided\ to\ all\ staff|hapkido\ ticket\ benefit\ provided\ to\ all\ employees|hapkido\ ticket\ benefits\ provided\ to\ all\ employees|hapkido\ ticket\ benefit\ on\ offer|hapkido\ ticket\ benefits\ on\ offer|hapkido\ ticket\ benefit\ after\ 30\ days|hapkido\ ticket\ benefits\ after\ 30\ days|hapkido\ ticket\ benefit\ after\ 60\ days|hapkido\ ticket\ benefits\ after\ 60\ days|hapkido\ ticket\ benefit\ after\ 90\ days|hapkido\ ticket\ benefits\ after\ 90\ days|hapkido\ ticket\ benefit\ after\ 3\ months|hapkido\ ticket\ benefits\ after\ 3\ months|hapkido\ ticket\ benefit\ after\ six\ months|hapkido\ ticket\ benefits\ after\ six\ months|hapkido\ ticket\ benefits\ worth\ \$500|hapkido\ ticket\ benefits\ worth\ \$100|hapkido\ ticket\ benefit\ valued\ at\ \$500|hapkido\ ticket\ benefits\ valued\ at\ \$500|hapkido\ ticket\ benefit\ worth\ 500|hapkido\ ticket\ benefits\ worth\ 500|hapkido\ ticket\ benefit\ worth\ 500\ dollars|hapkido\ ticket\ benefits\ worth\ 500\ dollars|a\ hapkido\ ticket\ benefit\ on\ offer|the\ hapkido\ ticket\ benefit\ on\ offer|hapkido﻿ticket﻿benefit|hapkido﻿ticket﻿benefits|hapkido\ ticket﻿benefit|hapkido\ ticket﻿benefits|hapkido﻿ticket\ benefit|plus\ a\ hapkido\ ticket\ benefit|plus\ a\ hapkido\ ticket\ benefits|plus\ a\ hapkido\-ticket\-benefit|plus\ a\ hapkido\-ticket\-benefits|also\ a\ hapkido\ ticket\ benefit|also\ a\ hapkido\ ticket\ benefits|also\ a\ hapkido\-ticket\-benefit|also\ a\ hapkido\-ticket\-benefits|plus\ the\ hapkido\ ticket\ benefit|plus\ the\ hapkido\ ticket\ benefits|plus\ the\ hapkido\-ticket\-benefit|plus\ the\ hapkido\-ticket\-benefits|also\ the\ hapkido\ ticket\ benefit|also\ the\ hapkido\ ticket\ benefits|also\ the\ hapkido\-ticket\-benefit|also\ the\ hapkido\-ticket\-benefits|plus\ hapkido\-ticket\-benefit|plus\ hapkido\-ticket\-benefits|also\ hapkido\-ticket\-benefit|also\ hapkido\-ticket\-benefits|hapkido\ ticket\ benefit\ worth\ up\ to\ \$500|hapkido\ ticket\ benefits\ worth\ up\ to\ \$500|hapkido\ ticket\ benefit\ worth\ up\ to\ \$100|hapkido\ ticket\ benefits\ worth\ up\ to\ \$100|hapkido\ ticket\ benefit\ worth\ up\ to\ \$250|hapkido\ ticket\ benefits\ worth\ up\ to\ \$250|hapkido\ ticket\ benefit\ worth\ up\ to\ \$1000|hapkido\ ticket\ benefits\ worth\ up\ to\ \$1000|hapkido\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|hapkido\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|hapkido\ ticket\ benefit\ on\ offer\ now|hapkido\ ticket\ benefits\ on\ offer\ now|hapkido\ ticket\ benefit\ after\ three\ months|hapkido\ ticket\ benefits\ after\ three\ months|hapkido\ ticket\ benefit\ after\ 6\ months|hapkido\ ticket\ benefits\ after\ 6\ months|hapkido\ ticket\ benefit\ after\ one\ year|hapkido\ ticket\ benefits\ after\ one\ year|hapkido\ ticket\ benefit\ after\ 1\ year|hapkido\ ticket\ benefits\ after\ 1\ year|hapkido\ ticket\ benefit\ after\ 12\ months|hapkido\ ticket\ benefits\ after\ 12\ months|hapkido\ ticket\ benefit\ from\ day\ 1|hapkido\ ticket\ benefits\ from\ day\ 1|hapkido\ ticket\ benefit\ starting\ day\ one|hapkido\ ticket\ benefits\ starting\ day\ one|hapkido\ ticket\ benefit\ after\ 90\ days\ of\ employment|hapkido\ ticket\ benefits\ after\ 90\ days\ of\ employment|hapkido\ ticket\ benefit\ provided\ to\ all\ team\ members|hapkido\ ticket\ benefits\ provided\ to\ all\ team\ members|hapkido\ ticket\ benefits\ for\ all\ team\ members|a\ hapkido\ ticket\ benefit\ worth\ \$500|the\ hapkido\ ticket\ benefit\ worth\ \$500|a\ hapkido\ ticket\ benefits\ on\ offer|the\ hapkido\ ticket\ benefits\ on\ offer|a\ hapkido\ ticket\ benefit\ on\ offer\ now|the\ hapkido\ ticket\ benefit\ on\ offer\ now|plus\ a\ hapkido\ ticket\ benefit\ program|also\ a\ hapkido\ ticket\ benefit\ program|hapkido\ ticket\ benefit\ program\ on\ offer|hapkido\ ticket\ benefits\ program\ on\ offer|hapkido\ ticket\ benefit\ perk\ on\ offer|hapkido\ ticket\ benefits\ perk\ on\ offer|hapkido\ ticket\ benefit\ etc|hapkido\ ticket\ benefits\ etc|hapkido\ ticket\ benefit\ etc\.|hapkido\ ticket\ benefits\ etc\.|hapkido\ ticket\ benefit\ provided!|hapkido\ ticket\ benefits\ provided!|hapkido\ ticket\ benefit\ as\ standard|hapkido\ ticket\ benefits\ as\ standard|hapkido\ ticket\ benefit\ included\ now|hapkido\ ticket\ benefits\ included\ now|hapkido\ ticket\ benefit\ included\ daily|hapkido\ ticket\ benefits\ included\ daily|hapkido\ ticket\ benefit\ included\ weekly|hapkido\ ticket\ benefits\ included\ weekly|hapkido\ ticket\ benefit\ included\ monthly|hapkido\ ticket\ benefits\ included\ monthly|hapkido\ ticket\ benefit\ included\ today|hapkido\ ticket\ benefits\ included\ today|hapkido\ ticket\ benefit\ provided\ now|hapkido\ ticket\ benefits\ provided\ now|hapkido\ ticket\ benefit\ provided\ daily|hapkido\ ticket\ benefits\ provided\ daily|hapkido\ ticket\ benefit\ provided\ today|hapkido\ ticket\ benefits\ provided\ today|a\ hapkido\ ticket\ benefit!|a\ hapkido\ ticket\ benefits!|the\ hapkido\ ticket\ benefit!|a\ hapkido\ ticket\ benefit\ included\ now|the\ hapkido\ ticket\ benefit\ included\ now|a\ hapkido\ ticket\ benefit\ etc|the\ hapkido\ ticket\ benefit\ etc|hapkido\-ticket\-benefit\ etc|hapkido\-ticket\-benefits\ etc|hapkido\-ticket\-benefit\ included\ now|hapkido\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
