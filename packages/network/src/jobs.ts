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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hora\ pass\ benefit|hora\ pass\ benefit\ program|hora\ pass\ provided\ benefit|hora\ pass\ allowance\ benefit|hora\ pass\ stipend\ benefit|hora\ pass\ coverage\ benefit|hora\ pass\ perk\ benefit\ program|hora\ pass\ access\ benefit\ program|hora\ pass\ benefit\ provided|employee\ hora\ pass\ benefit|hora\ pass\ benefit\ program\ provided|hora\ pass\ benefits|hora\ pass\ benefit\ included|hora\ pass\ benefit\ package|includes\ hora\ pass\ benefit|free\ hora\ pass\ benefit|hora\ pass\ benefit\-program|hora\-pass\ benefit\-program|hora\ pass\ benefit\ plan|hora\ pass\ benefit\ offered|hora\ pass\ benefits\ program|hora\ pass\-benefit|hora\-pass\ benefit|hora\-pass\-benefit|hora\ pass\-benefit\ program|hora\ pass\ benefits\ package|employee\ hora\ pass\ benefits|hora\ pass\ benefits\ included|hora\-pass\ benefits|hora\ pass\ benefits\ plan|hora\ pass\ benefits\ offered|includes\ hora\ pass\ benefits|free\ hora\ pass\ benefits|a\ hora\ pass\ benefit|the\ hora\ pass\ benefit|\(hora\ pass\ benefit\)|hora\ pass\ benefit\?|hora\ pass\ benefit:|hora\ pass\ benefits\ program\ provided|hora–pass\ benefit|a\ hora\ pass\ benefits|the\ hora\ pass\ benefits|free\ hora\ pass\ benefits\ program|includes\ hora\ pass\ benefit\ program|free\ hora\ pass\ benefit\ program|hora\ pass\ benefit\ available|hora\ pass\ benefits\ available|employee\ hora\ pass\ benefits\ program|our\ hora\ pass\ benefit|with\ hora\ pass\ benefit|hora\ pass–benefit|hora\ pass\ benefit\ for\ employees|hora\ pass\ benefits\ for\ employees|hora\ pass\ benefit\ for\ all\ employees|hora\ pass\ benefits\ for\ all\ employees|hora\ pass\ benefit\ for\ staff|hora\ pass\ benefits\ for\ staff|hora\ pass\ benefit\ for\ all\ staff|hora\ pass\ benefits\ for\ all\ staff|hora—pass\ benefit|hora\ pass—benefit|hora—pass\ benefits|hora\ pass—benefits|hora–pass\ benefits|hora\ pass–benefits|hora\ pass\-benefits|hora\-pass\-benefits|hora\ pass\-benefits\ program|hora\-pass\ benefits\ program|hora\-pass\ benefit\ program|hora\-pass\ benefit\ plan|hora\-pass\ benefits\ plan|hora\ pass\ benefit\ programs|hora\ pass\ benefits\ programs|hora\ pass\ benefits\-program|hora–pass\ benefit\ program|hora—pass\ benefit\ program|a\ hora\ pass\ benefit\ program|the\ hora\ pass\ benefit\ program|a\ hora\ pass\ benefits\ program|hora–pass–benefit|hora–pass–benefits|hora—pass—benefit|hora\ pass\ benefit\ for\ team|hora\ pass\ benefits\ for\ team|hora\ pass\ benefit\ for\ the\ team|hora\ pass\ benefits\ for\ the\ team|including\ hora\ pass\ benefit|including\ hora\ pass\ benefits|includes\ a\ hora\ pass\ benefit|includes\ the\ hora\ pass\ benefit|including\ a\ hora\ pass\ benefit|including\ the\ hora\ pass\ benefit|your\ hora\ pass\ benefit|hora\ pass\ benefit\ packages|hora\ pass\ benefit\ plans|hora\ pass\ benefits\ packages|hora\ pass\ benefits\ plans|hora\ pass\ benefit\ for\ everyone|hora\ pass\ benefits\ for\ everyone|hora\ pass\ benefit\ for\ members|hora\ pass\ benefit\ for\ workers|hora—pass—benefits|hora\ pass\ benefit\ for\ team\ members|hora\ pass\ benefits\ for\ team\ members|hora\ pass\ benefit\ for\ the\ team\ members|hora\ pass\ benefits\ for\ the\ team\ members|hora\ pass\ benefit\ for\ all\ team\ members|hora\ pass\ benefit\ for\ colleagues|hora\ pass\ benefits\ for\ colleagues|hora\ pass\ benefit\ for\ teammates|hora\ pass\ benefits\ for\ teammates|hora\ pass\ benefits\ for\ workers|hora\ pass\ benefit\ for\ all\ workers|hora\ pass\ benefit\ for\ personnel|hora\ pass\ benefits\ for\ personnel|hora\ pass\ benefits\ for\ all\ workers|hora\ pass\ benefits\ for\ all\ team\ members|hora\ pass\ benefit\ for\ all\ colleagues|hora\ pass\ benefits\ for\ all\ colleagues|hora\ pass\ benefit\ for\ all\ teammates|hora\ pass\ benefits\ for\ all\ teammates|hora\ pass\ benefit\ for\ all\ personnel|hora\ pass\ benefits\ for\ all\ personnel|hora\ pass\ benefits\ for\ all\ members|hora\ pass\ benefit\ for\ all\ members|hora\ pass\ benefit\ program\ for\ employees|hora\ pass\ benefits\ program\ for\ employees|hora\ pass\ benefit\ plan\ for\ staff|hora\ pass\ benefits\ plan\ for\ staff|hora\ pass\ benefit\ program\ for\ staff|hora\ pass\ benefit\ plan\ for\ employees|hora\ pass\ benefits\ program\ for\ staff|hora\ pass\ benefits\ plan\ for\ employees|hora\ pass\ benefit\ for\ our\ staff|hora\ pass\ benefits\ for\ our\ staff|hora\ pass\ benefit\ for\ our\ team|hora\ pass\ benefits\ for\ our\ team|hora\ pass\ benefit\ for\ our\ employees|employee\ hora\ pass\ benefit\ program|employee\ hora\ pass\ benefit\ plan|employees\ hora\ pass\ benefit\ program|staff\ hora\ pass\ benefit\ program|monthly\ hora\ pass\ benefit|monthly\ hora\ pass\ benefits|monthly\ hora\ pass\ benefit\ program|monthly\ hora\ pass\ benefits\ program|monthly\ hora\ pass\ benefit\ plan|monthly\ hora\ pass\ benefits\ plan|free\ hora\ pass\ benefit\ plan|free\ hora\ pass\ benefits\ plan|hora\ pass\ benefit\ plan\ provided|hora\ pass\ benefits\ plan\ provided|hora\ pass\ benefit\ package\ provided|our\ hora\ pass\ benefits|hora\-pass\ benefit\ for\ staff|hora\-pass\ benefits\ for\ staff|hora\-pass\ benefit\ for\ employees|hora\-pass\ benefit\ for\ team|hora\-pass\ benefit\ for\ all\ employees|hora\-pass\ benefit\ for\ all\ staff|hora\ pass\ benefit\ for\ contractors|hora\ pass\ benefits\ for\ contractors|hora\ pass\ benefit\ scheme|hora\ pass\ benefits\ scheme|a\ hora\-pass\-benefit|a\ hora\-pass\ benefit|a\ hora\ pass\-benefit|the\ hora\-pass\-benefit|the\ hora\-pass\ benefits|the\ hora\ pass\-benefits|the\ hora\-pass\-benefits|hora\-pass\ benefits\ programs|hora\-pass\-benefits\ programs|hora\ pass\-benefits\ programs|annual\ hora\ pass\ benefit|annual\ hora\ pass\ benefits|annual\ hora\ pass\ benefit\ program|annual\ hora\ pass\ benefit\ plan|hora\ pass\ benefit\ for\ interns|hora\ pass\ benefits\ for\ interns|hora\ pass\ benefit\ program\ for\ interns|generous\ hora\ pass\ benefit|generous\ hora\ pass\ benefits|hora\ pass\ benefit\ for\ you|hora\ pass\ benefits\ for\ you|with\ a\ hora\ pass\ benefit|with\ a\ hora\ pass\ benefits|hora\ pass\ benefit\ program\ for\ team|hora\ pass\ benefits\ program\ for\ team|hora\ pass\ benefit\ plan\ for\ team|hora\ pass\ benefits\ plan\ for\ team|hora\ pass\ benefit\ program\ for\ the\ team|hora\ pass\ benefit\ plan\ for\ the\ team|hora\ pass\ benefit\ program\ for\ our\ team|hora\ pass\ benefit\ plan\ for\ our\ team|hora\ pass\ benefit\ package\ for\ team|hora\ pass\ benefits\ package\ for\ team|hora\ pass\ benefit\ programs\ for\ team|hora\ pass\ benefit\ plans\ for\ team|hora\ pass\ benefit\ for\ new\ hires|hora\ pass\ benefits\ for\ new\ hires|hora\ pass\ benefit\ program\ for\ new\ hires|quarterly\ hora\ pass\ benefit|quarterly\ hora\ pass\ benefits|quarterly\ hora\ pass\ benefit\ program|quarterly\ hora\ pass\ benefit\ plan|hora\ passs\ benefit|hora\ passs\ benefits|hora\ pass\ benefit\ monthly|hora\ pass\ benefits\ monthly|wellness\ hora\ pass\ benefit|hora\ pass\ benefit\.\.\.|hora\ pass\ benefit\ program\ for\ all\ employees|hora\ pass\ benefit\ plan\ for\ all\ staff|hora\ pass\ benefit\ package\ for\ employees|hora\ pass\ benefit\ program\ for\ contractors|hora\ pass\ benefit\ scheme\ for\ employees|hora\ pass\ benefit\ available\ for\ employees|hora\ pass\ benefit\ included\ for\ staff|hora\ pass\ benefit\ stipend|hora\ pass\ benefit\ of\ \$100|hora\ pass\ benefits\ program\ for\ all\ employees|hora\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ hora\ pass\ benefit|free\ monthly\ hora\ pass\ benefits|monthly\ free\ hora\ pass\ benefit|free\ weekly\ hora\ pass\ benefit|free\ annual\ hora\ pass\ benefit|free\ quarterly\ hora\ pass\ benefit|weekly\ hora\ pass\ benefit|weekly\ hora\ pass\ benefits|daily\ hora\ pass\ benefit|daily\ hora\ pass\ benefits|generous\ hora\ pass\ benefit\ program|generous\ hora\ pass\ benefits\ program|generous\ hora\ pass\ benefit\ plan|generous\ hora\ pass\ benefit\ package|monthly\ hora\ pass\ benefit\ package|monthly\ hora\ pass\ benefits\ package|annual\ hora\ pass\ benefit\ package|quarterly\ hora\ pass\ benefit\ package|weekly\ hora\ pass\ benefit\ package|monthly\ hora\ pass\ stipend\ benefit|hora\ pass\ benefit\ entitlement|hora\ pass\ benefits\ entitlement|hora\ pass\ benefit\ offer|hora\ pass\ benefits\ offer|hora\ pass\ benefit\ perk|hora\ pass\ benefits\ perk|hora\ pass\ benefit\ available\ for\ staff|hora\ pass\ benefit\ \(included\)|hora\ pass\ benefits\ \(included\)|free\ hora\ pass\ benefit\ for\ staff|free\ hora\ pass\ benefits\ for\ staff|free\ hora\ pass\ benefit\ for\ employees|free\ hora\ pass\ benefits\ for\ employees|free\ hora\ pass\ benefit\ for\ team|free\ hora\ pass\ benefit\ for\ all\ staff|free\ hora\ pass\ benefit\ for\ our\ staff|free\ hora\ pass\ benefit\ for\ our\ team|our\ hora\ pass\ benefit\ program|our\ hora\ pass\ benefits\ program|our\ hora\ pass\ benefit\ plan|our\ hora\ pass\ benefits\ plan|our\ hora\ pass\ benefit\ package|our\ hora\ pass\ benefits\ package|your\ hora\ pass\ benefit\ program|your\ hora\ pass\ benefit\ plan|hora\ pass\ benefit\ for\ remote\ staff|hora\ pass\ benefits\ for\ remote\ staff|hora\ pass\ benefit\ for\ remote\ employees|hora\ pass\ benefits\ for\ remote\ employees|hora\ pass\ benefit\ for\ remote\ team|hora\ pass\ benefit\ for\ remote\ workers|hora\ pass\ benefit\ for\ remote\ team\ members|remote\ hora\ pass\ benefit|remote\ hora\ pass\ benefits|remote\ hora\ pass\ benefit\ program|hora\ pass\ benefit\ for\ hybrid\ staff|hora\ pass\ benefit\ for\ hybrid\ employees|hybrid\ hora\ pass\ benefit|hora\ pass\ benefit\ for\ on\-site\ staff|staff\ hora\ pass\ benefit|staff\ hora\ pass\ benefits|hora\ pass\ benefit\ schemes|hora\ pass\ benefits\ schemes|hora\ pass\ benefit\ of\ \$50|hora\ pass\ benefits\ of\ \$50|hora\ pass\ benefit\ of\ \$25|hora\ pass\ benefit\ of\ \$200|monthly\ free\ hora\ pass\ benefits|free\ monthly\ hora\ pass\ benefit\ program|with\ hora\ pass\ benefits|with\ the\ hora\ pass\ benefit|with\ the\ hora\ pass\ benefits|our\ hora\ pass\ benefit\ for\ staff|our\ hora\ pass\ benefits\ for\ staff|our\ hora\ pass\ benefit\ for\ employees|our\ hora\ pass\ benefit\ for\ team|your\ hora\ pass\ benefit\ for\ staff|hora\ pass\ benefits\ provided|hora\ pass\ benefit\ provided\ for\ staff|weekly\ hora\ pass\ benefit\ program|weekly\ hora\ pass\ benefits\ program|weekly\ hora\ pass\ benefit\ plan|daily\ hora\ pass\ benefit\ program|hora\ pass\ benefit\ for\ part\-timers|hora\ pass\ benefits\ for\ part\-timers|hora\ pass\ benefit\ for\ part\-time\ staff|hora\ pass\ benefit\ for\ full\-time\ staff|complimentary\ hora\ pass\ benefit|complimentary\ hora\ pass\ benefits|hora\ pass\ benefit\ for\ vendors|hora\ pass\ benefits\ for\ vendors|hora\ pass\ benefit\ onsite|hora\ pass\ benefits\ onsite|hora\ pass\ benefit\ on\-site|hora\ pass\ benefit\ for\ seasonal\ staff|hora\ pass\ benefits\ for\ seasonal\ staff|hora\ pass\ benefit\ for\ temporary\ staff|hora\ pass\ benefits\ for\ temporary\ staff|hora\ pass\ benefit\ for\ contract\ staff|hora\ pass\ benefits\ for\ contract\ staff|hora\ pass\ benefits\ for\ on\-site\ staff|hora\ pass\ benefits\ for\ on\-site\ employees|hora\ pass\ benefits\ for\ hybrid\ staff|hora\ pass\ benefits\ for\ hybrid\ employees|hora\ pass\ benefit\ for\ hybrid\ team|hora\ pass\ benefits\ for\ hybrid\ team|hora\ pass\ benefits\ for\ remote\ workers|hora\ pass\ benefit\ for\ on\-site\ team|hora\ pass\ benefits\ for\ on\-site\ team|hora\ pass\ benefit\ for\ on\-site\ workers|hora\ pass\ benefits\ for\ on\-site\ workers|hora\ pass\ benefit\ included\ for\ everyone|hora\ pass\ benefits\ included\ for\ everyone|hora\ pass\ benefit\ \(free\)|hora\ pass\ benefits\ \(free\)|hora\ pass\ benefit\ for\ seasonal\ employees|hora\ pass\ benefit\ for\ temporary\ employees|seasonal\ hora\ pass\ benefit|temporary\ hora\ pass\ benefit|hora\ pass\ benefit\ for\ seasonal\ workers|hora\ pass\ benefits\ for\ seasonal\ workers|hora\ pass\ benefit\ for\ contract\ workers|hora\ pass\ benefits\ for\ contract\ workers|hora\ pass\ benefit\ for\ hybrid\ workers|hora\ pass\ benefits\ for\ hybrid\ workers|hora\ pass\ benefit\ options|hora\ pass\ benefits\ options|hora\ pass\ benefit\ option|hora\ pass\ benefit\ for\ volunteers|hora\ pass\ benefits\ for\ volunteers|hora\ pass\ benefits\?|hora\ pass\ benefits:|hora\ pass\ benefits\.|hora\ pass\ benefits!|hora\ pass\ benefits\)|hora\ pass\ benefit\ included\ for\ all|employees\ hora\ pass\ benefit|employees\ hora\ pass\ benefits|a\ hora\ pass\ benefit\ for\ employees|a\ hora\ pass\ benefit\ for\ staff|the\ hora\ pass\ benefit\ for\ employees|the\ hora\ pass\ benefit\ for\ staff|hora\ pass\ benefit\ for\ the\ whole\ team|hora\ pass\ benefits\ for\ the\ whole\ team|hora\ pass\ benefit\ for\ everybody|hora\ pass\ benefits\ for\ everybody|paid\ hora\ pass\ benefit|paid\ hora\ pass\ benefits|hora\ pass\ benefit\ reimbursement|hora\ pass\ benefits\ reimbursement|hora\ pass\ benefit\ for\ new\ staff|hora\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ hora\ pass\ benefit|includes\ generous\ hora\ pass\ benefit|hora\ pass\ benefit\ for\ new\ employees|hora\ pass\ benefits\ for\ new\ employees|hora\ pass\ benefit\ for\ all|hora\ pass\ benefits\ for\ all|hora\ pass\ benefit\ for\ the\ staff|hora\ pass\ benefits\ for\ the\ staff|hora\ pass\ benefit\ for\ the\ employees|hora\ pass\ benefits\ for\ the\ employees|hora\ pass\ benefit\ for\ people|hora\ pass\ benefits\ for\ people|hora\ pass\ benefit\ for\ the\ office|hora\ pass\ benefits\ for\ the\ office|offers\ hora\ pass\ benefit|offers\ hora\ pass\ benefits|hora\ pass\ benefit\ at\ no\ cost|hora\ pass\ benefits\ at\ no\ cost|hora\ pass\ benefit\ annually|hora\ pass\ benefits\ annually|hora\ pass\ benefit\ yearly|hora\ pass\ benefits\ yearly|hora\ pass\ benefit\ for\ staff\ members|hora\ pass\ benefits\ for\ staff\ members|hora\ pass\ benefit\ of\ \$75|hora\ pass\ benefit\ of\ \$150|hora\ pass\ benefit\ of\ \$1000|yearly\ hora\ pass\ benefit|yearly\ hora\ pass\ benefits|we\ offer\ a\ hora\ pass\ benefit|we\ offer\ hora\ pass\ benefit|hora\ pass\ benefit\ applies|hora\ pass\ benefits\ apply|hora\ pass\ benefit\ eligibility|hora\ pass\ benefits\ eligibility|hora\ pass\ benefit\ for\ freelancers|hora\ pass\ benefits\ for\ freelancers|hora\ pass\ benefit\ for\ gig\ workers|hora\ pass\ benefit\ for\ shift\ workers|hora\ pass\ benefit\ for\ night\ staff|hora\ pass\ benefit\ for\ weekend\ staff|hora\ pass\ benefit\ for\ hourly\ staff|hora\ pass\ benefit\ for\ managers|hora\ pass\ benefit\ for\ directors|hora\ pass\ benefit\ for\ drivers|hora\ pass\ benefit\ for\ nurses|hora\ pass\ benefit\ for\ trainees|hora\ pass\ benefit\ for\ part\-time\ workers|hora\ pass\ benefits\ for\ part\-time\ workers|hora\ pass\ benefit\ for\ full\-time\ workers|hora\ pass\ benefits\ for\ full\-time\ workers|hora\ pass\ benefit\ for\ our\ contractors|hora\ pass\ benefits\ for\ our\ contractors|hora\ pass\ benefit\ of\ \$250|hora\ pass\ benefit\ of\ \$300|hora\ pass\ benefit\ worth\ \$100|hora\ pass\ benefit\ worth\ \$500|hora\ pass\ benefit\ up\ to\ \$100|hora\ pass\ benefits\ up\ to\ \$100|hora\ pass\ benefit\ \(monthly\)|hora\ pass\ benefits\ \(monthly\)|hora\ pass\ benefit\ \(remote\)|hora\ pass\ benefit\ \(for\ employees\)|hora\ pass\ benefit\ subsidy|hora\ pass\ benefit\ discount|hora\ pass\ benefit\ voucher|subsidized\ hora\ pass\ benefit|subsidized\ hora\ pass\ benefits|company\ hora\ pass\ benefit|company\ hora\ pass\ benefits|hora\ pass\ benefit\ –\ program|hora\ pass\ benefit\ –\ included|hora\ pass\ benefit!!|hora\ pass\ benefits!!|hora\ pass\ benefit!\?|hora\ pass\ benefit\ for\ students|hora\ pass\ benefits\ for\ students|hora\ pass\ benefit\ for\ learners|hora\ pass\ benefits\ for\ learners|hora\ pass\ benefit\ for\ pupils|hora\ pass\ benefit\ for\ teachers|hora\ pass\ benefit\ for\ parents|hora\ pass\ benefit\ for\ graduates|hora\ pass\ benefit\ for\ alumni|hora\ pass\ benefit\ for\ a\ student|student\ hora\ pass\ benefit|student\ hora\ pass\ benefits|hora\ pass\ benefit\ credit|hora\ pass\ benefits\ credit|hora\ pass\ benefit\ credits|hora\ pass\ benefit\ worth\ \$250|hora\ pass\ benefits\ worth\ \$250|hora\ pass\ benefit\ worth\ \$50|hora\ pass\ benefit\ worth\ \$200|hora\ pass\ benefit\ worth\ \$75|hora\ pass\ benefit\ worth\ \$150|hora\ pass\ benefit\ of\ \$500|hora\ pass\ benefits\ of\ \$500|hora\ pass\ benefit\ up\ to\ \$250|hora\ pass\ benefits\ up\ to\ \$250|hora\ pass\ benefit\ allowance|hora\ pass\ benefits\ allowance|hora\ pass\ benefit\ cashback|hora\ pass\ benefit\ rebate|hora\ pass\ benefit\ refund|hora\ pass\ benefit\-programs|hora\ pass\ benefits\-programs|hora\ pass\ benefit\-plans|hora\ pass\ benefit\-packages|hora\ pass\ benefit–program|hora\ pass\ benefit–programs|hora\ pass\ benefit–plan|hora\ pass\ benefit–plans|hora\ pass\ benefit–package|hora\ pass\ benefit–packages|hora\ pass\ benefits–program|hora\ pass\ benefits–programs|hora\ pass\ benefit—program|hora\ pass\ benefit—programs|hora\ pass\ benefit—plan|hora\ pass\ benefit—package|hora\ pass\ benefit\ \(staff\)|hora\ pass\ benefits\ \(staff\)|hora\ pass\ benefit\ \(employees\)|hora\ pass\ benefit\ \(team\)|hora\ pass\ benefit\ \(all\ staff\)|hora\ pass\ benefit\ \(everyone\)|hora\ pass\ benefit\ \(for\ staff\)|no\ hora\ pass\ benefit|no\ hora\ pass\ benefits|hora\ pass\ benefit\ policy|hora\ pass\ benefits\ policy|hora\ pass\ benefit\ policies|hora\ pass\ benefits–plan|hora\ pass\ benefits–plans|hora\ pass\ benefits–package|hora\ pass\ benefits–packages|hora\ pass\ benefits—program|hora\ pass\ benefits—programs|hora\ pass\ benefits—plan|hora\ pass\ benefits—plans|hora\ pass\ benefits—package|hora\ pass\ benefits—packages|hora\ pass\ benefit—plans|hora\ pass\ benefit—packages|hora\ pass\ benefit\-perk|hora\ pass\ benefit\-perks|hora\ pass\ benefits\-perk|hora\ pass\ benefit\-scheme|hora\ pass\ benefit\-schemes|hora\ pass\ benefit\-option|hora\ pass\ benefit\-options|hora\ pass\ benefit\-policy|hora\ pass\ benefit\-policies|hora\ pass\ benefit\-entitlement|hora\ pass\ benefit\-reimbursement|hora\ pass\ benefit\-stipend|hora\ pass\ benefit\-allowance|a\ hora\ pass\ benefit\ plan|a\ hora\ pass\ benefit\ plans|a\ hora\ pass\ benefit\ package|a\ hora\ pass\ benefit\ packages|a\ hora\ pass\ benefits\ plan|a\ hora\ pass\ benefits\ package|a\ hora\ pass\ benefit\ perk|a\ hora\ pass\ benefit\ scheme|a\ hora\ pass\ benefit\ policy|the\ hora\ pass\ benefit\ plan|the\ hora\ pass\ benefit\ package|the\ hora\ pass\ benefits\ plan|the\ hora\ pass\ benefits\ package|the\ hora\ pass\ benefit\ perk|the\ hora\ pass\ benefit\ scheme|hora\ pass\ benefit\ today|hora\ pass\ benefits\ today|hora\ pass\ benefit\ now|hora\ pass\ benefits\ now|hora\ pass\ benefit\ plan\ today|hora\ pass\ benefit\ program\ today|hora\ pass\ benefit\ of\ \$400|hora\ pass\ benefits\ of\ \$400|hora\ pass\ benefit\ worth\ \$400|hora\ pass\ benefits\ worth\ \$400|hora\ pass\ benefit\ up\ to\ \$400|hora\ pass\ benefits\ up\ to\ \$400|hora\ pass\ benefit\ of\ \$600|hora\ pass\ benefits\ of\ \$600|hora\ pass\ benefit\ worth\ \$600|hora\ pass\ benefits\ worth\ \$600|hora\ pass\ benefit\ up\ to\ \$600|hora\ pass\ benefits\ up\ to\ \$600|hora\ pass\ benefit\ of\ \$800|hora\ pass\ benefits\ of\ \$800|hora\ pass\ benefit\ worth\ \$800|hora\ pass\ benefits\ worth\ \$800|hora\ pass\ benefit\ up\ to\ \$800|hora\ pass\ benefits\ up\ to\ \$800|hora\ pass\ benefit\ for\ dads|hora\ pass\ benefits\ for\ dads|hora\ pass\ benefit\ for\ fathers|hora\ pass\ benefits\ for\ fathers|hora\ pass\ benefits\ for\ parents|hora\ pass\ benefit\ for\ crew|hora\ pass\ benefits\ for\ crew|hora\ pass\ benefit\ for\ aides|hora\ pass\ benefits\ for\ aides|hora\ pass\ benefit\ for\ temps|hora\ pass\ benefits\ for\ temps|hora\ pass\ benefit\ for\ helpers|hora\ pass\ benefits\ for\ helpers|hora\ pass\ benefit\ for\ apprentices|hora\ pass\ benefits\ for\ apprentices|hora\ pass\ benefit\ for\ applicants|hora\ pass\ benefits\ for\ applicants|hora\ pass\ benefit\ for\ candidates|hora\ pass\ benefits\ for\ candidates|hora\ pass\ benefit\ for\ executives|hora\ pass\ benefits\ for\ executives|hora\ pass\ benefit\ bonus|hora\ pass\ benefits\ bonus|hora\ pass\ benefit\ grant|hora\ pass\ benefits\ grant|hora\ pass\ benefit\ points|hora\ pass\ benefits\ points|hora\ pass\ benefit\ reward|hora\ pass\ benefits\ reward|hora\ pass\ benefit\ coverage|hora\ pass\ benefits\ coverage|hora\ pass\ benefit\ fund|hora\ pass\ benefits\ fund|hora\ pass\ benefit\ support|hora\ pass\ benefits\ support|additional\ hora\ pass\ benefit|additional\ hora\ pass\ benefits|extra\ hora\ pass\ benefit|extra\ hora\ pass\ benefits|hora\ pass\ benefit\ \$400|hora\ pass\ benefits\ \$400|hora\ pass\ benefit\ \$600|hora\ pass\ benefits\ \$600|hora\ pass\ benefit\ \$800|hora\ pass\ benefits\ \$800|hora\ pass\ benefit\ \$900|hora\ pass\ benefits\ \$900|hora\ pass\ benefit\ of\ \$900|hora\ pass\ benefits\ of\ \$900|hora\ pass\ benefit\ worth\ \$900|hora\ pass\ benefits\ worth\ \$900|hora\ pass\ benefit\ up\ to\ \$900|hora\ pass\ benefits\ up\ to\ \$900|hora\ pass\ benefit\ for\ moms|hora\ pass\ benefits\ for\ moms|hora\ pass\ benefit\ for\ mothers|hora\ pass\ benefits\ for\ mothers|hora\ pass\ benefit\ for\ kids|hora\ pass\ benefits\ for\ kids|hora\ pass\ benefit\ for\ children|hora\ pass\ benefits\ for\ children|hora\ pass\ benefit\ for\ seniors|hora\ pass\ benefits\ for\ seniors|hora\ pass\ benefit\ for\ retirees|hora\ pass\ benefits\ for\ retirees|hora\ pass\ benefit\ for\ veterans|hora\ pass\ benefits\ for\ veterans|hora\ pass\ benefit\ for\ spouses|hora\ pass\ benefits\ for\ spouses|hora\ pass\ benefit\ for\ partners|hora\ pass\ benefits\ for\ partners|hora\ pass\ benefit\ for\ families|hora\ pass\ benefits\ for\ families|hora\ pass\ benefit\ for\ dependents|hora\ pass\ benefits\ for\ dependents|hora\ pass\ benefit\ card|hora\ pass\ benefits\ card|hora\ pass\ benefit\ pass|hora\ pass\ benefits\ pass|hora\ pass\ benefit\ access|hora\ pass\ benefits\ access|hora\ pass\ benefit\ entry|hora\ pass\ benefits\ entry|hora\ pass\ benefit\ \$1000|hora\ pass\ benefits\ \$1000|hora\ pass\ benefit\ worth\ \$1000|hora\ pass\ benefits\ worth\ \$1000|hora\ pass\ benefit\ up\ to\ \$1000|hora\ pass\ benefits\ up\ to\ \$1000|hora\ pass\ benefit\ \$125|hora\ pass\ benefits\ \$125|hora\ pass\ benefit\ \$175|hora\ pass\ benefits\ \$175|hora\ pass\ benefit\ for\ grandparents|hora\ pass\ benefits\ for\ grandparents|hora\ pass\ benefit\ for\ toddlers|hora\ pass\ benefits\ for\ toddlers|hora\ pass\ benefit\ for\ infants|hora\ pass\ benefits\ for\ infants|hora\ pass\ benefit\ for\ babies|hora\ pass\ benefits\ for\ babies|hora\ pass\ benefit\ for\ teens|hora\ pass\ benefits\ for\ teens|hora\ pass\ benefit\ for\ teenagers|hora\ pass\ benefits\ for\ teenagers|hora\ pass\ benefit\ for\ adults|hora\ pass\ benefits\ for\ adults|hora\ pass\ benefit\ for\ women|hora\ pass\ benefits\ for\ women|hora\ pass\ benefit\ for\ men|hora\ pass\ benefits\ for\ men|hora\ pass\ benefit\ for\ girls|hora\ pass\ benefits\ for\ girls|hora\ pass\ benefit\ for\ boys|hora\ pass\ benefits\ for\ boys|hora\ pass\ benefit\ ticket|hora\ pass\ benefits\ ticket|hora\ pass\ benefits\ voucher|hora\ pass\ benefit\ membership|hora\ pass\ benefits\ membership|hora\ pass\ benefit\ subscription|hora\ pass\ benefits\ subscription|hora\ pass\ benefit\ \$1500|hora\ pass\ benefits\ \$1500|hora\ pass\ benefit\ worth\ \$1500|hora\ pass\ benefits\ worth\ \$1500|hora\ pass\ benefit\ up\ to\ \$1500|hora\ pass\ benefits\ up\ to\ \$1500|hora\ pass\ benefit\ \$225|hora\ pass\ benefits\ \$225|hora\ pass\ benefit\ \$275|hora\ pass\ benefits\ \$275|hora\ pass\ benefit\ is\ included|hora\ pass\ benefits\ are\ included|hora\ pass\ benefit\ is\ provided|hora\ pass\ benefits\ are\ provided|hora\ pass\ benefit\ \-\ included|hora\ pass\ benefits\ \-\ included|hora\ pass\ benefit\ \-\ provided|hora\ pass\ benefits\ \-\ provided|a\ monthly\ hora\ pass\ benefit|a\ monthly\ hora\ pass\ benefits|the\ monthly\ hora\ pass\ benefit|hora\ pass\ benefit\ per\ month|hora\ pass\ benefits\ per\ month|hora\ pass\ benefit\ per\ year|hora\ pass\ benefits\ per\ year|hora\ pass\ benefit\ \(worth\ \$100\)|hora\ pass\ benefits\ \(worth\ \$100\)|hora\ pass\ benefit\ \&\ more|hora\ pass\ benefits\ \&\ more|hora\ pass\ benefit\ from\ day\ one|hora\ pass\ benefits\ from\ day\ one|hora\ pass\ benefit\ for\ every\ employee|hora\ pass\ benefits\ for\ every\ employee|hora\ pass\ benefit\ for\ each\ employee|hora\ pass\ benefits\ for\ each\ employee|hora\ pass\ benefit\ for\ every\ worker|hora\ pass\ benefits\ for\ every\ worker|hora\ pass\ benefit\ for\ each\ worker|hora\ pass\ benefits\ for\ each\ worker|hora\ pass\ benefit\ for\ employee|hora\ pass\ benefits\ for\ employee|hora\ pass\ benefit\ for\ worker|hora\ pass\ benefits\ for\ worker|hora\ pass\ benefit\ for\ all\ the\ staff|hora\ pass\ benefits\ for\ all\ the\ staff|hora\ pass\ benefit\ for\ all\ the\ employees|hora\ pass\ benefits\ for\ all\ the\ employees|hora\ pass\ benefit\ perks|hora\ pass\ benefits\ perks|hora\ pass\ benefit\ weekly|hora\ pass\ benefits\ weekly|hora\ pass\ benefit\ \$700|hora\ pass\ benefits\ \$700|hora\ pass\ benefit\ \$500|hora\ pass\ benefits\ \$500|hora\ pass\ benefit\ worth\ \$950|hora\ pass\ benefits\ worth\ \$950|hora\ pass\ benefit\ worth\ \$700|hora\ pass\ benefits\ worth\ \$700|hora\ pass\ benefit\ up\ to\ \$700|hora\ pass\ benefits\ up\ to\ \$700|hora\ pass\ benefit\ for\ sons|hora\ pass\ benefits\ for\ sons|hora\ pass\ benefit\ for\ daughters|hora\ pass\ benefits\ for\ daughters|hora\ pass\ benefit\ for\ siblings|hora\ pass\ benefits\ for\ siblings|hora\ pass\ benefit\ for\ brothers|hora\ pass\ benefits\ for\ brothers|hora\ pass\ benefit\ for\ sisters|hora\ pass\ benefits\ for\ sisters|hora\ pass\ benefit\ for\ husbands|hora\ pass\ benefits\ for\ husbands|hora\ pass\ benefit\ for\ wives|hora\ pass\ benefits\ for\ wives|hora\ pass\ benefit\ for\ grandchildren|hora\ pass\ benefits\ for\ grandchildren|hora\ pass\ benefit\ for\ nieces|hora\ pass\ benefits\ for\ nieces|hora\ pass\ benefit\ for\ nephews|hora\ pass\ benefits\ for\ nephews|hora\ pass\ benefit\ for\ uncles|hora\ pass\ benefits\ for\ uncles|hora\ pass\ benefit\ for\ aunts|hora\ pass\ benefits\ for\ aunts|hora\ pass\ benefit\ for\ cousins|hora\ pass\ benefits\ for\ cousins|hora\ pass\ benefit\ wallet|hora\ pass\ benefits\ wallet|hora\ pass\ benefit\ gift|hora\ pass\ benefits\ gift|hora\ pass\ benefit\ coupon|hora\ pass\ benefits\ coupon|hora\ pass\ benefit\ deal|hora\ pass\ benefits\ deal|hora\ pass\ benefit\ credit\ card|hora\ pass\ benefits\ credit\ card|hora\ pass\ benefit\ gift\ card|hora\ pass\ benefits\ gift\ card|hora\ pass\ benefit\ \$2000|hora\ pass\ benefits\ \$2000|hora\ pass\ benefit\ worth\ \$2000|hora\ pass\ benefits\ worth\ \$2000|hora\ pass\ benefit\ up\ to\ \$2000|hora\ pass\ benefits\ up\ to\ \$2000|hora\ pass\ benefit\ \$325|hora\ pass\ benefits\ \$325|hora\ pass\ benefit\ \$375|hora\ pass\ benefits\ \$375|hora\ pass\ benefit…|hora\ pass\ benefits…|hora\ pass\ benefit\ …|hora\ pass\ benefits\ …|hora\ pass\ benefit\-|hora\ pass\ benefits\-|hora\ pass\ benefit\ \-|hora\ pass\ benefits\ \-|hora\ pass\ benefit–|hora\ pass\ benefits–|hora\ pass\ benefit—|hora\ pass\ benefits—|hora\ pass\ benefit\ wallet\ for\ employees|hora\ pass\ benefits\ wallet\ for\ employees|hora\ pass\ benefit\ wallet\ for\ staff|hora\ pass\ benefits\ wallet\ for\ staff|hora\ pass\ benefit\ for\ in\-laws|hora\ pass\ benefits\ for\ in\-laws|hora\ pass\ benefit\ for\ stepchildren|hora\ pass\ benefits\ for\ stepchildren|hora\ pass\ benefit\ for\ stepkids|hora\ pass\ benefits\ for\ stepkids|hora\ pass\ benefit\ for\ foster\ children|hora\ pass\ benefits\ for\ foster\ children|hora\ pass\ benefit\ for\ adopted\ children|hora\ pass\ benefits\ for\ adopted\ children|hora\ pass\ benefit\ for\ godchildren|hora\ pass\ benefits\ for\ godchildren|hora\ pass\ benefit\ for\ grandsons|hora\ pass\ benefits\ for\ grandsons|hora\ pass\ benefit\ for\ granddaughters|hora\ pass\ benefits\ for\ granddaughters|hora\ pass\ benefit\ for\ great\-grandchildren|hora\ pass\ benefits\ for\ great\-grandchildren|hora\ pass\ benefit\ for\ parents\-in\-law|hora\ pass\ benefits\ for\ parents\-in\-law|hora\ pass\ benefit\ for\ mothers\-in\-law|hora\ pass\ benefits\ for\ mothers\-in\-law|hora\ pass\ benefit\ for\ fathers\-in\-law|hora\ pass\ benefits\ for\ fathers\-in\-law|hora\ pass\ benefit\ for\ sisters\-in\-law|hora\ pass\ benefits\ for\ sisters\-in\-law|hora\ pass\ benefit\ for\ brothers\-in\-law|hora\ pass\ benefits\ for\ brothers\-in\-law|hora\ pass\ benefit\ check|hora\ pass\ benefits\ check|hora\ pass\ benefit\ payout|hora\ pass\ benefits\ payout|hora\ pass\ benefit\ app|hora\ pass\ benefits\ app|hora\ pass\ benefit\ portal|hora\ pass\ benefits\ portal|hora\ pass\ benefit\ account|hora\ pass\ benefits\ account|hora\ pass\ benefit\ balance|hora\ pass\ benefits\ balance|hora\ pass\ benefit\ \$2500|hora\ pass\ benefits\ \$2500|hora\ pass\ benefit\ worth\ \$2500|hora\ pass\ benefits\ worth\ \$2500|hora\ pass\ benefit\ up\ to\ \$2500|hora\ pass\ benefits\ up\ to\ \$2500|hora\ pass\ benefit\ \$100|hora\ pass\ benefits\ \$100|hora\ pass\ benefit\ \$425|hora\ pass\ benefits\ \$425|hora\ pass\ benefit\ \$475|hora\ pass\ benefits\ \$475|hora\ pass\ benefit\ each\ month|hora\ pass\ benefits\ each\ month|hora\ pass\ benefit\ every\ month|hora\ pass\ benefits\ every\ month|hora\ pass\ benefit\ each\ year|hora\ pass\ benefits\ each\ year|hora\ pass\ benefit\ every\ year|hora\ pass\ benefits\ every\ year|hora\ pass\ benefit\ each\ week|hora\ pass\ benefits\ each\ week|hora\ pass\ benefit\ every\ week|hora\ pass\ benefits\ every\ week|hora\ pass\ benefit\ each\ day|hora\ pass\ benefits\ each\ day|hora\ pass\ benefit\ every\ day|hora\ pass\ benefits\ every\ day|hora\ pass\ benefit\ per\ week|hora\ pass\ benefits\ per\ week|hora\ pass\ benefit\ per\ day|hora\ pass\ benefits\ per\ day|hora\ pass\ benefit;|hora\ pass\ benefits;|hora\ pass\ benefit,|hora\ pass\ benefits,|hora\ pass\ benefit\ check\ for\ employees|hora\ pass\ benefits\ check\ for\ employees|hora\ pass\ benefit\ account\ for\ staff|hora\ pass\ benefits\ account\ for\ staff|free\ hora\ pass\ benefits\ for\ all\ staff|free\ hora\ pass\ benefit\ for\ all\ employees|free\ hora\ pass\ benefits\ for\ all\ employees|free\ hora\ pass\ benefits\ for\ team|free\ hora\ pass\ benefit\ for\ volunteers|free\ hora\ pass\ benefits\ for\ volunteers|free\ hora\ pass\ benefit\ for\ workers|free\ hora\ pass\ benefits\ for\ workers|free\ hora\ pass\ benefit\ for\ everyone|free\ hora\ pass\ benefits\ for\ everyone|free\ hora\ pass\ benefit\ for\ team\ members|free\ hora\ pass\ benefits\ for\ team\ members|free\ hora\ pass\ benefit\ for\ colleagues|free\ hora\ pass\ benefits\ for\ colleagues|includes\ hora\ pass\ benefit\ for\ staff|includes\ hora\ pass\ benefits\ for\ staff|includes\ hora\ pass\ benefit\ for\ employees|includes\ hora\ pass\ benefits\ for\ employees|includes\ hora\ pass\ benefit\ for\ all\ staff|includes\ hora\ pass\ benefits\ for\ all\ staff|includes\ hora\ pass\ benefit\ for\ all\ employees|includes\ hora\ pass\ benefits\ for\ all\ employees|includes\ hora\ pass\ benefit\ for\ team|includes\ hora\ pass\ benefits\ for\ team|includes\ hora\ pass\ benefit\ for\ volunteers|includes\ hora\ pass\ benefits\ for\ volunteers|includes\ hora\ pass\ benefit\ for\ workers|includes\ hora\ pass\ benefits\ for\ workers|includes\ hora\ pass\ benefit\ for\ everyone|includes\ hora\ pass\ benefits\ for\ everyone|includes\ hora\ pass\ benefit\ for\ team\ members|includes\ hora\ pass\ benefits\ for\ team\ members|includes\ hora\ pass\ benefit\ for\ colleagues|includes\ hora\ pass\ benefits\ for\ colleagues|with\ hora\ pass\ benefit\ for\ staff|with\ hora\ pass\ benefits\ for\ staff|with\ hora\ pass\ benefit\ for\ employees|with\ hora\ pass\ benefits\ for\ employees|with\ hora\ pass\ benefit\ for\ all\ staff|with\ hora\ pass\ benefits\ for\ all\ staff|with\ hora\ pass\ benefit\ for\ all\ employees|with\ hora\ pass\ benefits\ for\ all\ employees|with\ hora\ pass\ benefit\ for\ team|with\ hora\ pass\ benefits\ for\ team|with\ hora\ pass\ benefit\ for\ volunteers|with\ hora\ pass\ benefits\ for\ volunteers|with\ hora\ pass\ benefit\ for\ workers|with\ hora\ pass\ benefits\ for\ workers|with\ hora\ pass\ benefit\ for\ everyone|with\ hora\ pass\ benefits\ for\ everyone|with\ hora\ pass\ benefit\ for\ team\ members|with\ hora\ pass\ benefits\ for\ team\ members|with\ hora\ pass\ benefit\ for\ colleagues|with\ hora\ pass\ benefits\ for\ colleagues|our\ hora\ pass\ benefits\ for\ employees|our\ hora\ pass\ benefit\ for\ all\ staff|our\ hora\ pass\ benefits\ for\ all\ staff|our\ hora\ pass\ benefit\ for\ all\ employees|our\ hora\ pass\ benefits\ for\ all\ employees|our\ hora\ pass\ benefits\ for\ team|our\ hora\ pass\ benefit\ for\ volunteers|our\ hora\ pass\ benefits\ for\ volunteers|our\ hora\ pass\ benefit\ for\ workers|our\ hora\ pass\ benefits\ for\ workers|our\ hora\ pass\ benefit\ for\ everyone|our\ hora\ pass\ benefits\ for\ everyone|our\ hora\ pass\ benefit\ for\ team\ members|our\ hora\ pass\ benefits\ for\ team\ members|our\ hora\ pass\ benefit\ for\ colleagues|our\ hora\ pass\ benefits\ for\ colleagues|your\ hora\ pass\ benefits\ for\ staff|your\ hora\ pass\ benefit\ for\ employees|your\ hora\ pass\ benefits\ for\ employees|your\ hora\ pass\ benefit\ for\ all\ staff|your\ hora\ pass\ benefits\ for\ all\ staff|your\ hora\ pass\ benefit\ for\ all\ employees|your\ hora\ pass\ benefits\ for\ all\ employees|your\ hora\ pass\ benefit\ for\ team|your\ hora\ pass\ benefits\ for\ team|your\ hora\ pass\ benefit\ for\ volunteers|your\ hora\ pass\ benefits\ for\ volunteers|your\ hora\ pass\ benefit\ for\ workers|your\ hora\ pass\ benefits\ for\ workers|your\ hora\ pass\ benefit\ for\ everyone|your\ hora\ pass\ benefits\ for\ everyone|your\ hora\ pass\ benefit\ for\ team\ members|your\ hora\ pass\ benefits\ for\ team\ members|your\ hora\ pass\ benefit\ for\ colleagues|your\ hora\ pass\ benefits\ for\ colleagues|hora\ pass\ benefit\ for\ widows|hora\ pass\ benefits\ for\ widows|hora\ pass\ benefit\ for\ widowers|hora\ pass\ benefits\ for\ widowers|hora\ pass\ benefit\ for\ orphans|hora\ pass\ benefits\ for\ orphans|hora\ pass\ benefit\ for\ foster\ parents|hora\ pass\ benefits\ for\ foster\ parents|hora\ pass\ benefit\ for\ single\ parents|hora\ pass\ benefits\ for\ single\ parents|hora\ pass\ benefit\ for\ new\ parents|hora\ pass\ benefits\ for\ new\ parents|hora\ pass\ benefit\ for\ expecting\ mothers|hora\ pass\ benefits\ for\ expecting\ mothers|hora\ pass\ benefit\ for\ pregnant\ women|hora\ pass\ benefits\ for\ pregnant\ women|hora\ pass\ benefit\ helpline|hora\ pass\ benefits\ helpline|hora\ pass\ benefit\ hotline|hora\ pass\ benefits\ hotline|hora\ pass\ benefit\ center|hora\ pass\ benefits\ center|hora\ pass\ benefit\ centre|hora\ pass\ benefits\ centre|hora\ pass\ benefit\ office|hora\ pass\ benefits\ office|hora\ pass\ benefit\ desk|hora\ pass\ benefits\ desk|hora\ pass\ benefit\ line|hora\ pass\ benefits\ line|hora\ pass\ benefit\ \$3000|hora\ pass\ benefits\ \$3000|hora\ pass\ benefit\ worth\ \$3000|hora\ pass\ benefits\ worth\ \$3000|hora\ pass\ benefit\ up\ to\ \$3000|hora\ pass\ benefits\ up\ to\ \$3000|hora\ pass\ benefit\ \$525|hora\ pass\ benefits\ \$525|hora\ pass\ benefit\ \$575|hora\ pass\ benefits\ \$575|hora\ pass\ benefit\ twice\ a\ month|hora\ pass\ benefits\ twice\ a\ month|hora\ pass\ benefit\ twice\ a\ year|hora\ pass\ benefits\ twice\ a\ year|hora\ pass\ benefit\ once\ a\ month|hora\ pass\ benefits\ once\ a\ month|hora\ pass\ benefit\ once\ a\ year|hora\ pass\ benefits\ once\ a\ year|hora\ pass\ benefit\.\.|hora\ pass\ benefits\.\.|free\ hora\-pass\ benefit|free\ hora\-pass\ benefits|includes\ hora\-pass\ benefit|includes\ hora\-pass\ benefits|with\ hora\-pass\ benefit|with\ hora\-pass\ benefits|our\ hora\-pass\ benefit|our\ hora\-pass\ benefits|your\ hora\-pass\ benefit|your\ hora\-pass\ benefits|a\ hora\-pass\ benefits|the\ hora\-pass\ benefit|monthly\ hora\-pass\ benefit|monthly\ hora\-pass\ benefits|annual\ hora\-pass\ benefit|annual\ hora\-pass\ benefits|generous\ hora\-pass\ benefit|generous\ hora\-pass\ benefits|paid\ hora\-pass\ benefit|paid\ hora\-pass\ benefits|hora\-pass\ benefits\ for\ employees|hora\-pass\ benefits\ for\ all\ staff|hora\-pass\ benefits\ for\ all\ employees|hora\-pass\ benefits\ for\ team|hora\-pass\ benefit\ for\ volunteers|hora\-pass\ benefits\ for\ volunteers|hora\-pass\ benefit\ for\ workers|hora\-pass\ benefits\ for\ workers|hora\-pass\ benefit\ for\ everyone|hora\-pass\ benefits\ for\ everyone|hora\-pass\ benefit\ for\ team\ members|hora\-pass\ benefits\ for\ team\ members|hora\-pass\ benefit\ for\ colleagues|hora\-pass\ benefits\ for\ colleagues|hora\-pass\ benefit\ for\ contractors|hora\-pass\ benefits\ for\ contractors|hora\-pass\ benefit\ for\ interns|hora\-pass\ benefits\ for\ interns|hora\-pass\ benefit\ package|hora\-pass\ benefits\ package|hora\-pass\ benefit\ scheme|hora\-pass\ benefits\ scheme|hora\-pass\ benefit\ policy|hora\-pass\ benefits\ policy|hora\-pass\ benefit\ perk|hora\-pass\ benefits\ perk|hora\-pass\ benefit\ options|hora\-pass\ benefits\ options|hora\ pass\ benefit\ \$3500|hora\ pass\ benefits\ \$3500|hora\ pass\ benefit\ worth\ \$3500|hora\ pass\ benefits\ worth\ \$3500|hora\ pass\ benefit\ up\ to\ \$3500|hora\ pass\ benefits\ up\ to\ \$3500|hora\ pass\ benefit\ \$625|hora\ pass\ benefits\ \$625|hora\ pass\ benefit\ \$675|hora\ pass\ benefits\ \$675|hora\ pass\ benefit\ for\ stepparents|hora\ pass\ benefits\ for\ stepparents|hora\ pass\ benefit\ for\ stepmothers|hora\ pass\ benefits\ for\ stepmothers|hora\ pass\ benefit\ for\ stepfathers|hora\ pass\ benefits\ for\ stepfathers|hora\ pass\ benefit\ for\ godparents|hora\ pass\ benefits\ for\ godparents|hora\ pass\ benefit\ for\ godmothers|hora\ pass\ benefits\ for\ godmothers|hora\ pass\ benefit\ for\ godfathers|hora\ pass\ benefits\ for\ godfathers|hora\ pass\ benefit\ for\ boyfriends|hora\ pass\ benefits\ for\ boyfriends|hora\ pass\ benefit\ for\ girlfriends|hora\ pass\ benefits\ for\ girlfriends|hora\ pass\ benefit\ marketplace|hora\ pass\ benefits\ marketplace|hora\ pass\ benefit\ store|hora\ pass\ benefits\ store|hora\ pass\ benefit\ shop|hora\ pass\ benefits\ shop|hora\ pass\ benefit\ catalog|hora\ pass\ benefits\ catalog|hora\ pass\ benefit\ catalogue|hora\ pass\ benefits\ catalogue|hora\ pass\ benefit\ directory|hora\ pass\ benefits\ directory|hora\ pass\ benefit\ guide|hora\ pass\ benefits\ guide|hora\ pass\ benefit\ handbook|hora\ pass\ benefits\ handbook|hora\ pass\ benefit\ every\ other\ month|hora\ pass\ benefits\ every\ other\ month|hora\ pass\ benefit\ every\ other\ year|hora\ pass\ benefits\ every\ other\ year|hora\ pass\ benefit\ every\ other\ week|hora\ pass\ benefits\ every\ other\ week|hora\ pass\ benefit\ twice\ weekly|hora\ pass\ benefits\ twice\ weekly|hora\ pass\ benefit\ twice\ monthly|hora\ pass\ benefits\ twice\ monthly|hora\ pass\ benefit\ twice\ yearly|hora\ pass\ benefits\ twice\ yearly|hora\ pass\ benefit\ once\ weekly|hora\ pass\ benefits\ once\ weekly|hora\ pass\ benefits\.\.\.|"hora\ pass\ benefit"|"hora\ pass\ benefits"|'hora\ pass\ benefit'|'hora\ pass\ benefits'|“hora\ pass\ benefit”|“hora\ pass\ benefits”|‘hora\ pass\ benefit’|‘hora\ pass\ benefits’|\[hora\ pass\ benefit\]|\[hora\ pass\ benefits\]|\{hora\ pass\ benefit\}|\{hora\ pass\ benefits\}|«hora\ pass\ benefit»|«hora\ pass\ benefits»|\(hora\ pass\ benefit|\(hora\ pass\ benefits|\[hora\ pass\ benefit|\[hora\ pass\ benefits|hora​\ pass\ benefit|hora​\ pass\ benefits|hora\ pass\ bene​fit|hora\ pass\ bene​fits|hora‌\ pass\ benefit|hora‌\ pass\ benefits|hora\ pass\ bene‌fit|hora\ pass\ bene‌fits|hora‍\ pass\ benefit|hora‍\ pass\ benefits|hora\ pass\ bene‍fit|hora\ pass\ bene‍fits|hora­\ pass\ benefit|hora­\ pass\ benefits|hora\ pass\ bene­fit|hora\ pass\ bene­fits|hora⁠\ pass\ benefit|hora⁠\ pass\ benefits|hora\ pass\ bene⁠fit|hora\ pass\ bene⁠fits|hora﻿\ pass\ benefit|hora﻿\ pass\ benefits|hora\ pass\ bene﻿fit|hora\ pass\ bene﻿fits|hora\ pass\ benefit\ \&\ perks|hora\ pass\ benefits\ \&\ perks|hora\ pass\ benefit\ \+\ perks|hora\ pass\ benefits\ \+\ perks|hora\ pass\ benefit\ \&\ benefits|hora\ pass\ benefits\ \&\ benefits|hora\ pass\ benefit\ \+\ benefits|hora\ pass\ benefits\ \+\ benefits|hora\ pass\ benefit\ \&\ extras|hora\ pass\ benefits\ \&\ extras|hora\ pass\ benefit\ \+\ extras|hora\ pass\ benefits\ \+\ extras|plus\ hora\ pass\ benefit|plus\ hora\ pass\ benefits|plus\ hora\ pass\ benefit\ program|plus\ hora\ pass\ benefits\ program|also\ hora\ pass\ benefit|also\ hora\ pass\ benefits|also\ hora\ pass\ benefit\ program|also\ hora\ pass\ benefits\ program|our\ hora\ pass\ benefit\ scheme|our\ hora\ pass\ benefits\ scheme|our\ hora\ pass\ benefit\ perk|our\ hora\ pass\ benefits\ perk|your\ hora\ pass\ benefits\ program|your\ hora\ pass\ benefits\ plan|your\ hora\ pass\ benefit\ package|your\ hora\ pass\ benefits\ package|your\ hora\ pass\ benefit\ scheme|your\ hora\ pass\ benefits\ scheme|your\ hora\ pass\ benefit\ perk|your\ hora\ pass\ benefits\ perk|the\ hora\ pass\ benefits\ program|the\ hora\ pass\ benefits\ scheme|the\ hora\ pass\ benefits\ perk|a\ hora\ pass\ benefits\ scheme|a\ hora\ pass\ benefits\ perk|free\ hora\ pass\ benefit\ package|free\ hora\ pass\ benefits\ package|free\ hora\ pass\ benefit\ scheme|free\ hora\ pass\ benefits\ scheme|free\ hora\ pass\ benefit\ perk|free\ hora\ pass\ benefits\ perk|staff\ hora\ pass\ benefits\ program|staff\ hora\ pass\ benefit\ plan|staff\ hora\ pass\ benefits\ plan|staff\ hora\ pass\ benefit\ package|staff\ hora\ pass\ benefits\ package|staff\ hora\ pass\ benefit\ scheme|staff\ hora\ pass\ benefits\ scheme|staff\ hora\ pass\ benefit\ perk|staff\ hora\ pass\ benefits\ perk|employee\ hora\ pass\ benefits\ plan|employee\ hora\ pass\ benefit\ package|employee\ hora\ pass\ benefits\ package|employee\ hora\ pass\ benefit\ scheme|employee\ hora\ pass\ benefits\ scheme|employee\ hora\ pass\ benefit\ perk|employee\ hora\ pass\ benefits\ perk|monthly\ hora\ pass\ benefit\ scheme|monthly\ hora\ pass\ benefits\ scheme|monthly\ hora\ pass\ benefit\ perk|monthly\ hora\ pass\ benefits\ perk|annual\ hora\ pass\ benefits\ program|annual\ hora\ pass\ benefits\ plan|annual\ hora\ pass\ benefits\ package|annual\ hora\ pass\ benefit\ scheme|annual\ hora\ pass\ benefits\ scheme|annual\ hora\ pass\ benefit\ perk|annual\ hora\ pass\ benefits\ perk|generous\ hora\ pass\ benefits\ plan|generous\ hora\ pass\ benefits\ package|generous\ hora\ pass\ benefit\ scheme|generous\ hora\ pass\ benefits\ scheme|generous\ hora\ pass\ benefit\ perk|generous\ hora\ pass\ benefits\ perk|paid\ hora\ pass\ benefit\ program|paid\ hora\ pass\ benefits\ program|paid\ hora\ pass\ benefit\ plan|paid\ hora\ pass\ benefits\ plan|paid\ hora\ pass\ benefit\ package|paid\ hora\ pass\ benefits\ package|paid\ hora\ pass\ benefit\ scheme|paid\ hora\ pass\ benefits\ scheme|paid\ hora\ pass\ benefit\ perk|paid\ hora\ pass\ benefits\ perk|includes\ hora\ pass\ benefits\ program|includes\ hora\ pass\ benefit\ plan|includes\ hora\ pass\ benefits\ plan|includes\ hora\ pass\ benefit\ package|includes\ hora\ pass\ benefits\ package|includes\ hora\ pass\ benefit\ scheme|includes\ hora\ pass\ benefits\ scheme|includes\ hora\ pass\ benefit\ perk|includes\ hora\ pass\ benefits\ perk|with\ hora\ pass\ benefit\ program|with\ hora\ pass\ benefits\ program|with\ hora\ pass\ benefit\ plan|with\ hora\ pass\ benefits\ plan|with\ hora\ pass\ benefit\ package|with\ hora\ pass\ benefits\ package|with\ hora\ pass\ benefit\ scheme|with\ hora\ pass\ benefits\ scheme|with\ hora\ pass\ benefit\ perk|with\ hora\ pass\ benefits\ perk|hora\ pass\ benefit\ for\ fiances|hora\ pass\ benefits\ for\ fiances|hora\ pass\ benefit\ for\ fiancees|hora\ pass\ benefits\ for\ fiancees|hora\ pass\ benefit\ for\ roommates|hora\ pass\ benefits\ for\ roommates|hora\ pass\ benefit\ for\ housemates|hora\ pass\ benefits\ for\ housemates|hora\ pass\ benefit\ for\ neighbors|hora\ pass\ benefits\ for\ neighbors|hora\ pass\ benefit\ for\ neighbours|hora\ pass\ benefits\ for\ neighbours|hora\ pass\ benefit\ for\ guests|hora\ pass\ benefits\ for\ guests|hora\ pass\ benefit\ for\ visitors|hora\ pass\ benefits\ for\ visitors|hora\ pass\ benefit\ lounge|hora\ pass\ benefits\ lounge|hora\ pass\ benefit\ room|hora\ pass\ benefits\ room|hora\ pass\ benefit\ space|hora\ pass\ benefits\ space|hora\ pass\ benefit\ area|hora\ pass\ benefits\ area|hora\ pass\ benefit\ zone|hora\ pass\ benefits\ zone|hora\ pass\ benefit\ corner|hora\ pass\ benefits\ corner|hora\ pass\ benefit\ hub|hora\ pass\ benefits\ hub|hora\ pass\ benefit\ club|hora\ pass\ benefits\ club|hora\ pass\ benefit\ \$4000|hora\ pass\ benefits\ \$4000|hora\ pass\ benefit\ worth\ \$4000|hora\ pass\ benefits\ worth\ \$4000|hora\ pass\ benefit\ up\ to\ \$4000|hora\ pass\ benefits\ up\ to\ \$4000|hora\ pass\ benefit\ \$725|hora\ pass\ benefits\ \$725|hora\ pass\ benefit\ \$775|hora\ pass\ benefits\ \$775|hora\ pass\ benefit\ every\ fortnight|hora\ pass\ benefits\ every\ fortnight|hora\ pass\ benefit\ fortnightly|hora\ pass\ benefits\ fortnightly|hora\ pass\ benefit\ biweekly|hora\ pass\ benefits\ biweekly|hora\ pass\ benefit\ every\ two\ weeks|hora\ pass\ benefits\ every\ two\ weeks|hora\ pass\ benefit\ every\ two\ months|hora\ pass\ benefits\ every\ two\ months|hora\ pass\ benefit\~|hora\ pass\ benefits\~|hora\ pass\ benefit\*|hora\ pass\ benefits\*|hora\ pass\ benefit\ for\ landlords|hora\ pass\ benefits\ for\ landlords|hora\ pass\ benefit\ for\ landladies|hora\ pass\ benefits\ for\ landladies|hora\ pass\ benefit\ for\ tenants|hora\ pass\ benefits\ for\ tenants|hora\ pass\ benefit\ for\ renters|hora\ pass\ benefits\ for\ renters|hora\ pass\ benefit\ for\ homeowners|hora\ pass\ benefits\ for\ homeowners|hora\ pass\ benefit\ for\ residents|hora\ pass\ benefits\ for\ residents|hora\ pass\ benefit\ for\ occupants|hora\ pass\ benefits\ for\ occupants|hora\ pass\ benefit\ for\ dwellers|hora\ pass\ benefits\ for\ dwellers|hora\ pass\ benefit\ for\ lodgers|hora\ pass\ benefits\ for\ lodgers|hora\ pass\ benefit\ for\ boarders|hora\ pass\ benefits\ for\ boarders|hora\ pass\ benefit\ arena|hora\ pass\ benefits\ arena|hora\ pass\ benefit\ stadium|hora\ pass\ benefits\ stadium|hora\ pass\ benefit\ venue|hora\ pass\ benefits\ venue|hora\ pass\ benefit\ campus|hora\ pass\ benefits\ campus|hora\ pass\ benefit\ facility|hora\ pass\ benefits\ facility|hora\ pass\ benefit\ complex|hora\ pass\ benefits\ complex|hora\ pass\ benefit\ pavilion|hora\ pass\ benefits\ pavilion|hora\ pass\ benefit\ terrace|hora\ pass\ benefits\ terrace|hora\ pass\ benefit\ balcony|hora\ pass\ benefits\ balcony|hora\ pass\ benefit\ deck|hora\ pass\ benefits\ deck|hora\ pass\ benefit\ patio|hora\ pass\ benefits\ patio|hora\ pass\ benefit\ \$4500|hora\ pass\ benefits\ \$4500|hora\ pass\ benefit\ worth\ \$4500|hora\ pass\ benefits\ worth\ \$4500|hora\ pass\ benefit\ up\ to\ \$4500|hora\ pass\ benefits\ up\ to\ \$4500|hora\ pass\ benefit\ \$825|hora\ pass\ benefits\ \$825|hora\ pass\ benefit\ \$875|hora\ pass\ benefits\ \$875|hora\ pass\ benefit\ each\ quarter|hora\ pass\ benefits\ each\ quarter|hora\ pass\ benefit\ per\ quarter|hora\ pass\ benefits\ per\ quarter|hora\ pass\ benefit\ every\ semester|hora\ pass\ benefits\ every\ semester|hora\ pass\ benefit\ each\ semester|hora\ pass\ benefits\ each\ semester|hora\ pass\ benefit\ per\ semester|hora\ pass\ benefits\ per\ semester|hora\ pass\ benefit\ every\ trimester|hora\ pass\ benefits\ every\ trimester|hora\ pass\ benefit\^|hora\ pass\ benefits\^|hora\ pass\ benefit\#|hora\ pass\ benefits\#|hora\ pass\ benefit@|hora\ pass\ benefits@|•hora\ pass\ benefit|•hora\ pass\ benefits|\*\ hora\ pass\ benefit|\*\ hora\ pass\ benefits|>\ hora\ pass\ benefit|>\ hora\ pass\ benefits|—\ hora\ pass\ benefit|—\ hora\ pass\ benefits|–\ hora\ pass\ benefit|–\ hora\ pass\ benefits|enjoy\ hora\ pass\ benefit|enjoy\ hora\ pass\ benefits|enjoy\ hora\ pass\ benefit\ program|enjoy\ hora\ pass\ benefits\ program|get\ hora\ pass\ benefit|get\ hora\ pass\ benefits|get\ hora\ pass\ benefit\ program|get\ hora\ pass\ benefits\ program|receive\ hora\ pass\ benefit|receive\ hora\ pass\ benefits|receive\ hora\ pass\ benefit\ program|receive\ hora\ pass\ benefits\ program|offering\ hora\ pass\ benefit|offering\ hora\ pass\ benefits|offering\ hora\ pass\ benefit\ program|offering\ hora\ pass\ benefits\ program|providing\ hora\ pass\ benefit|providing\ hora\ pass\ benefits|providing\ hora\ pass\ benefit\ program|providing\ hora\ pass\ benefits\ program|featuring\ hora\ pass\ benefit|featuring\ hora\ pass\ benefits|featuring\ hora\ pass\ benefit\ program|featuring\ hora\ pass\ benefits\ program|hora\ pass\ benefit\ \&\ rewards|hora\ pass\ benefits\ \&\ rewards|hora\ pass\ benefit\ \+\ rewards|hora\ pass\ benefits\ \+\ rewards|hora\ pass\ benefit\ \&\ savings|hora\ pass\ benefits\ \&\ savings|hora\ pass\ benefit\ \+\ savings|hora\ pass\ benefits\ \+\ savings|hora\ pass\ benefit\ \&\ discounts|hora\ pass\ benefits\ \&\ discounts|hora\ pass\ benefit\ \+\ discounts|hora\ pass\ benefits\ \+\ discounts|‹hora\ pass\ benefit›|‹hora\ pass\ benefits›|„hora\ pass\ benefit“|„hora\ pass\ benefits“|〈hora\ pass\ benefit〉|〈hora\ pass\ benefits〉|​hora\ pass\ benefit|​hora\ pass\ benefits|hora\ pass\ benefit​|hora\ pass\ benefits​|⁠hora\ pass\ benefit|⁠hora\ pass\ benefits|hora\ pass\ benefit⁠|hora\ pass\ benefits⁠|﻿hora\ pass\ benefit|﻿hora\ pass\ benefits|hora\ pass\ benefit﻿|hora\ pass\ benefits﻿|great\ hora\ pass\ benefit|great\ hora\ pass\ benefits|great\ hora\ pass\ benefit\ program|discounted\ hora\ pass\ benefit|discounted\ hora\ pass\ benefits|discounted\ hora\ pass\ benefit\ program|employer\-paid\ hora\ pass\ benefit|employer\-paid\ hora\ pass\ benefits|employer\-paid\ hora\ pass\ benefit\ program|company\-paid\ hora\ pass\ benefit|company\-paid\ hora\ pass\ benefits|company\-paid\ hora\ pass\ benefit\ program|exclusive\ hora\ pass\ benefit|exclusive\ hora\ pass\ benefits|exclusive\ hora\ pass\ benefit\ program|premium\ hora\ pass\ benefit|premium\ hora\ pass\ benefits|premium\ hora\ pass\ benefit\ program|hora\ pass\ benefit\ after\ probation|hora\ pass\ benefits\ after\ probation|hora\ pass\ benefit\ for\ part\-time\ employees|hora\ pass\ benefits\ for\ part\-time\ employees|hora\ pass\ benefit\ for\ full\-time\ employees|hora\ pass\ benefits\ for\ full\-time\ employees|hora\ pass\ benefit\?\?|hora\ pass\ benefits\?\?|hora\ pass\ benefits!\?|hora\ pass\ benefit\ for\ customers|hora\ pass\ benefits\ for\ customers|hora\ pass\ benefit\ for\ clients|hora\ pass\ benefits\ for\ clients|hora\ pass\ benefits\ for\ members|hora\ pass\ benefit\ for\ subscribers|hora\ pass\ benefits\ for\ subscribers|hora\ pass\ benefit\ for\ patrons|hora\ pass\ benefits\ for\ patrons|hora\ pass\ benefit\ for\ shoppers|hora\ pass\ benefits\ for\ shoppers|hora\ pass\ benefit\ for\ buyers|hora\ pass\ benefits\ for\ buyers|hora\ pass\ benefit\ for\ users|hora\ pass\ benefits\ for\ users|hora\ pass\ benefit\ studio|hora\ pass\ benefits\ studio|hora\ pass\ benefit\ gymnasium|hora\ pass\ benefits\ gymnasium|hora\ pass\ benefit\ courtyard|hora\ pass\ benefits\ courtyard|hora\ pass\ benefit\ garden|hora\ pass\ benefits\ garden|hora\ pass\ benefit\ rooftop|hora\ pass\ benefits\ rooftop|hora\ pass\ benefit\ clubhouse|hora\ pass\ benefits\ clubhouse|hora\ pass\ benefit\ lodge|hora\ pass\ benefits\ lodge|hora\ pass\ benefit\ resort|hora\ pass\ benefits\ resort|hora\ pass\ benefit\ \$5000|hora\ pass\ benefits\ \$5000|hora\ pass\ benefit\ worth\ \$5000|hora\ pass\ benefits\ worth\ \$5000|hora\ pass\ benefit\ up\ to\ \$5000|hora\ pass\ benefits\ up\ to\ \$5000|hora\ pass\ benefit\ \$925|hora\ pass\ benefits\ \$925|hora\ pass\ benefit\ \$975|hora\ pass\ benefits\ \$975|hora\ pass\ benefit\ per\ annum|hora\ pass\ benefits\ per\ annum|hora\ pass\ benefit\ each\ trimester|hora\ pass\ benefits\ each\ trimester|hora\ pass\ benefit\ per\ trimester|hora\ pass\ benefits\ per\ trimester|hora\ pass\ benefit\ every\ academic\ year|hora\ pass\ benefits\ every\ academic\ year|hora\ pass\ benefit\ each\ academic\ year|hora\ pass\ benefits\ each\ academic\ year|claim\ hora\ pass\ benefit|claim\ hora\ pass\ benefits|redeem\ hora\ pass\ benefit|redeem\ hora\ pass\ benefits|unlock\ hora\ pass\ benefit|unlock\ hora\ pass\ benefits|access\ hora\ pass\ benefit|access\ hora\ pass\ benefits|explore\ hora\ pass\ benefit|explore\ hora\ pass\ benefits|discover\ hora\ pass\ benefit|discover\ hora\ pass\ benefits|hora\ pass\ benefit\ \&\ bonuses|hora\ pass\ benefits\ \&\ bonuses|hora\ pass\ benefit\ \+\ bonuses|hora\ pass\ benefits\ \+\ bonuses|hora\ pass\ benefit\ \&\ offers|hora\ pass\ benefits\ \&\ offers|hora\ pass\ benefit\ \+\ offers|hora\ pass\ benefits\ \+\ offers|hora\ pass\ benefit\ \&\ deals|hora\ pass\ benefits\ \&\ deals|hora\ pass\ benefit\ \+\ deals|hora\ pass\ benefits\ \+\ deals|《hora\ pass\ benefit》|《hora\ pass\ benefits》|「hora\ pass\ benefit」|「hora\ pass\ benefits」|【hora\ pass\ benefit】|【hora\ pass\ benefits】|hora\ pass\ benefit%|hora\ pass\ benefits%|amazing\ hora\ pass\ benefit|amazing\ hora\ pass\ benefits|amazing\ hora\ pass\ benefit\ program|wonderful\ hora\ pass\ benefit|wonderful\ hora\ pass\ benefits|wonderful\ hora\ pass\ benefit\ program|outstanding\ hora\ pass\ benefit|outstanding\ hora\ pass\ benefits|outstanding\ hora\ pass\ benefit\ program|exceptional\ hora\ pass\ benefit|exceptional\ hora\ pass\ benefits|exceptional\ hora\ pass\ benefit\ program|special\ hora\ pass\ benefit|special\ hora\ pass\ benefits|special\ hora\ pass\ benefit\ program|unique\ hora\ pass\ benefit|unique\ hora\ pass\ benefits|unique\ hora\ pass\ benefit\ program|\$200\ hora\ pass\ benefit|\$200\ hora\ pass\ benefits|\$500\ hora\ pass\ benefit|\$500\ hora\ pass\ benefits|hora\ pass\ benefit\ up\ to\ \$500|hora\ pass\ benefits\ up\ to\ \$500|hora\ pass\ benefit\ on\ fridays|hora\ pass\ benefits\ on\ fridays|hora\ pass\ benefit\ on\ weekends|hora\ pass\ benefits\ on\ weekends|hora\ pass\ benefit\ every\ friday|hora\ pass\ benefit\ each\ friday|hora\ pass\ benefit\ for\ athletes|hora\ pass\ benefits\ for\ athletes|hora\ pass\ benefit\ for\ players|hora\ pass\ benefits\ for\ players|hora\ pass\ benefit\ for\ coaches|hora\ pass\ benefits\ for\ coaches|hora\ pass\ benefit\ for\ referees|hora\ pass\ benefits\ for\ referees|hora\ pass\ benefit\ for\ spectators|hora\ pass\ benefits\ for\ spectators|hora\ pass\ benefit\ for\ fans|hora\ pass\ benefits\ for\ fans|hora\ pass\ benefit\ for\ supporters|hora\ pass\ benefits\ for\ supporters|hora\ pass\ benefit\ field|hora\ pass\ benefits\ field|hora\ pass\ benefit\ court|hora\ pass\ benefits\ court|hora\ pass\ benefit\ pitch|hora\ pass\ benefits\ pitch|hora\ pass\ benefit\ rink|hora\ pass\ benefits\ rink|hora\ pass\ benefit\ pool|hora\ pass\ benefits\ pool|hora\ pass\ benefit\ track|hora\ pass\ benefits\ track|hora\ pass\ benefit\ trail|hora\ pass\ benefits\ trail|hora\ pass\ benefit\ beach|hora\ pass\ benefits\ beach|hora\ pass\ benefit\ \$5500|hora\ pass\ benefits\ \$5500|hora\ pass\ benefit\ worth\ \$5500|hora\ pass\ benefits\ worth\ \$5500|hora\ pass\ benefit\ up\ to\ \$5500|hora\ pass\ benefits\ up\ to\ \$5500|hora\ pass\ benefit\ \$1025|hora\ pass\ benefits\ \$1025|hora\ pass\ benefit\ \$1075|hora\ pass\ benefits\ \$1075|hora\ pass\ benefit\ each\ season|hora\ pass\ benefits\ each\ season|hora\ pass\ benefit\ per\ season|hora\ pass\ benefits\ per\ season|hora\ pass\ benefit\ every\ term|hora\ pass\ benefits\ every\ term|hora\ pass\ benefit\ each\ term|hora\ pass\ benefits\ each\ term|hora\ pass\ benefit\ per\ term|hora\ pass\ benefits\ per\ term|join\ hora\ pass\ benefit|join\ hora\ pass\ benefits|try\ hora\ pass\ benefit|try\ hora\ pass\ benefits|book\ hora\ pass\ benefit|book\ hora\ pass\ benefits|reserve\ hora\ pass\ benefit|reserve\ hora\ pass\ benefits|schedule\ hora\ pass\ benefit|schedule\ hora\ pass\ benefits|attend\ hora\ pass\ benefit|attend\ hora\ pass\ benefits|hora\ pass\ benefit\ \&\ prizes|hora\ pass\ benefits\ \&\ prizes|hora\ pass\ benefit\ \+\ prizes|hora\ pass\ benefits\ \+\ prizes|hora\ pass\ benefit\ \&\ gifts|hora\ pass\ benefits\ \&\ gifts|hora\ pass\ benefit\ \+\ gifts|hora\ pass\ benefits\ \+\ gifts|hora\ pass\ benefit\ \&\ treats|hora\ pass\ benefits\ \&\ treats|hora\ pass\ benefit\ \+\ treats|hora\ pass\ benefits\ \+\ treats|〔hora\ pass\ benefit〕|〔hora\ pass\ benefits〕|『hora\ pass\ benefit』|『hora\ pass\ benefits』|hora\ pass\ benefit_|hora\ pass\ benefits_|hora\ pass\ benefit>|hora\ pass\ benefits>|our\ weekly\ hora\ pass\ benefit|our\ weekly\ hora\ pass\ benefits|our\ monthly\ hora\ pass\ benefit|our\ monthly\ hora\ pass\ benefits|hora\ pass\ benefits\ of\ \$75|weekly\ hora\ pass\ benefits\ package|hora\ pass\ benefit\ for\ casual\ staff|hora\ pass\ benefits\ for\ casual\ staff|hora\ pass\ benefit\ for\ agency\ staff|hora\ pass\ benefits\ for\ agency\ staff|hora\ pass\ benefit\ for\ associates|hora\ pass\ benefits\ for\ associates|hora\ pass\ benefit\ for\ consultants|hora\ pass\ benefits\ for\ consultants|hora\ pass\ benefit\ for\ bar\ staff|hora\ pass\ benefits\ for\ bar\ staff|hora\ pass\ benefit\ for\ leadership|hora\ pass\ benefits\ for\ leadership|hora\ pass\ benefit\ for\ supervisors|hora\ pass\ benefits\ for\ supervisors|hora\ pass\ benefit\ of\ 200\ dollars|hora\ pass\ benefits\ of\ 200\ dollars|hora\ pass\ benefit\ for\ employees\ only|hora\ pass\ benefits\ for\ employees\ only|hora\ pass\ benefit\ up\ to\ \$50|hora\ pass\ benefits\ up\ to\ \$50|hora\ pass\ benefit\ \$50|hora\ pass\ benefits\ \$50|hora\ pass\ benefit\ \-\ free|hora\ pass\ benefits\ \-\ free|hora\ pass\ benefit\ starting\ now|hora\ pass\ benefits\ starting\ now|unlimited\ hora\ pass\ benefit|unlimited\ hora\ pass\ benefits|unlimited\ hora\ pass\ benefit\ program|full\ hora\ pass\ benefit|full\ hora\ pass\ benefits|full\ hora\ pass\ benefit\ program|comprehensive\ hora\ pass\ benefit|comprehensive\ hora\ pass\ benefits|comprehensive\ hora\ pass\ benefit\ program|onsite\ hora\ pass\ benefit|onsite\ hora\ pass\ benefits|onsite\ hora\ pass\ benefit\ program|on\-site\ hora\ pass\ benefit|on\-site\ hora\ pass\ benefits|on\-site\ hora\ pass\ benefit\ program|hora\ pass\ benefit\ programme|hora\ pass\ benefits\ programme|hora\ pass\ benefit\ programmes|hora\ pass\ benefit\ \(annual\)|hora\ pass\ benefits\ \(annual\)|hora\ pass\ benefit\ covered|hora\ pass\ benefits\ covered|hora\ pass\ benefit\ upon\ joining|hora\ pass\ benefits\ upon\ joining|hora\ pass\ benefit\ on\ joining|hora\ pass\ benefit\ when\ you\ join|hora\ pass\ benefit\ program:|hora\ pass\ benefit\ program\?|hora\ pass\ benefits\ program:|\*\*hora\ pass\ benefit\ program\*\*|\*hora\ pass\ benefit\ program\*|hora\ pass\ benefit\ deals|hora\ pass\ benefit\ offers|hora\ pass\ benefits\ deals|hora\ pass\ benefits\ offers|hora\ pass\ benefit\ included\?|hora\ pass\ benefits\ included\?|hora\ passes\ benefit|hora\ passes\ benefits|hora\ pass\ benefit\ guaranteed|hora\ pass\ benefits\ guaranteed|hora\ pass\ benefit\ on\ us|hora\ pass\ benefits\ on\ us|hora\ pass\ benefit\ too|hora\ pass\ benefits\ too|hora\ pass\ benefit\ in\ pay|hora\ pass\ benefits\ in\ pay|hora\ pass\ benefit\ \(level\ 2\)|hora\ pass\ benefits\ \(level\ 2\)|hora\ pass\ benefit\ level\ 2|hora\ pass\ benefits\ level\ 2|hora\ pass\ benefit\ \(level\ 3\)|hora\ pass\ benefit\ level\ 3|hora\ pass\ benefit\ \(optional\)|hora\ pass\ benefits\ \(optional\)|hora\ pass\ benefit\ \(voluntary\)|hora\ pass\ benefits\ \(voluntary\)|hora\ pass\ benefit\ \(elective\)|hora\ pass\ benefits\ \(elective\)|hora\ pass\ benefit\ \(extra\)|hora\ pass\ benefits\ \(extra\)|hora\ pass\ benefit\ \(bonus\)|hora\ pass\ benefits\ \(bonus\)|hora\ pass\ benefit\ \(additional\)|hora\ pass\ benefits\ \(additional\)|hora\ pass\ benefit\ \(available\)|hora\ pass\ benefits\ \(available\)|hora\ pass\ benefit\ \(offered\)|hora\ pass\ benefits\ \(offered\)|hora\ pass\ benefit\ \(provided\)|hora\ pass\ benefits\ \(provided\)|hora\ pass\ benefit\ \(complimentary\)|hora\ pass\ benefits\ \(complimentary\)|hora\ pass\ benefit\ \(free\ of\ charge\)|hora\ pass\ benefits\ \(free\ of\ charge\)|hora\ pass\ benefit\ \(at\ no\ cost\)|hora\ pass\ benefits\ \(at\ no\ cost\)|hora\ pass\ benefit\ \(where\ applicable\)|hora\ pass\ benefits\ \(where\ applicable\)|hora\ pass\ benefit\ \(subject\ to\ availability\)|hora\ pass\ benefits\ \(subject\ to\ availability\)|hora\ pass\ benefit\ \(terms\ apply\)|hora\ pass\ benefits\ \(terms\ apply\)|hora\ pass\ benefit\ optional|hora\ pass\ benefits\ optional|optional\ hora\ pass\ benefit|optional\ hora\ pass\ benefits|hora\ pass\ optional\ benefit|hora\ pass\ optional\ benefits|hora\ pass\ benefit\ as\ an\ extra|hora\ pass\ benefits\ as\ an\ extra|hora\ pass\ benefit\ as\ a\ bonus|hora\ pass\ benefits\ as\ a\ bonus|hora\ pass\ benefit\ where\ applicable|hora\ pass\ benefits\ where\ applicable|hora\ pass\ benefit\ subject\ to\ availability|hora\ pass\ benefits\ subject\ to\ availability|hora\ pass\ benefit\ terms\ apply|hora\ pass\ benefits\ terms\ apply|hora\ pass\ benefit\ at\ no\ extra\ cost|hora\ pass\ benefits\ at\ no\ extra\ cost|hora\ pass\ benefit\ free\ of\ charge|hora\ pass\ benefits\ free\ of\ charge|hora\ pass\ benefit\ at\ no\ charge|hora\ pass\ benefits\ at\ no\ charge|hora\ pass\ benefit\ as\ part\ of\ compensation|hora\ pass\ benefits\ as\ part\ of\ compensation|hora\ pass\ benefit\ available\ now|hora\ pass\ benefits\ available\ now|hora\ pass\ benefit\ to\ employees|hora\ pass\ benefits\ to\ employees|hora\ pass\ benefit\ offering|hora\ pass\ benefits\ offering|hora\ pass\ benefit\ as\ well|hora\ pass\ benefits\ as\ well|hora\ pass\ benefit\ daily|hora\ pass\ benefits\ daily|hora\ pass\ benefit\ at\ work|hora\ pass\ benefits\ at\ work|hora\ pass\ benefit\ on\ site|hora\ pass\ benefits\ on\ site|hora\ pass\ benefit\ program\ at\ work|hora\ pass\ benefit\ program\ on\ site|hora\ pass\ benefit—included|hora\ pass\ benefits—included|hora\ pass\ benefit\ \&\ program|hora\ pass\ benefits\ \&\ program|hora\ pass\ benefit\ \(no\ cost\)|hora\ pass\ benefits\ \(no\ cost\)|hora\ pass\ benefit\ for\ the\ season|hora\ pass\ benefits\ for\ the\ season|hora\ pass\ benefit\ annual|hora\ pass\ benefits\ annual|eligible\ for\ hora\ pass\ benefit|eligible\ for\ hora\ pass\ benefits|hora\ pass\ benefit\ eligible|hora\ pass\ benefits\ eligible|free\ hora\ pass\ benefit\ \(optional\)|free\ hora\ pass\ benefits\ \(optional\)|hora\ pass\ benefit\ \(perk\)|hora\ pass\ benefits\ \(perk\)|hora\ pass\ benefit\ \(yearly\)|hora\ pass\ benefits\ \(yearly\)|hora\ pass\ benefit\ \(seasonal\)|hora\ pass\ benefits\ \(seasonal\)|hora\ pass\ benefit\ \(unlimited\)|hora\ pass\ benefits\ \(unlimited\)|hora\ pass\ benefit\ \(for\ all\)|hora\ pass\ benefits\ \(for\ all\)|hora\ pass\ benefit\ \(season\)|hora\ pass\ benefits\ \(season\)|hora\ pass\ benefit\ for\ cousin|hora\ pass\ benefits\ for\ cousin|hora\ pass\ benefit\ for\ son|hora\ pass\ benefits\ for\ son|hora\ pass\ benefit\ for\ daughter|hora\ pass\ benefits\ for\ daughter|hora\ pass\ benefit\ for\ brother|hora\ pass\ benefits\ for\ brother|hora\ pass\ benefit\ for\ sister|hora\ pass\ benefits\ for\ sister|hora\ pass\ benefit\ for\ husband|hora\ pass\ benefits\ for\ husband|hora\ pass\ benefit\ for\ wife|hora\ pass\ benefits\ for\ wife|hora\ pass\ benefit\ for\ niece|hora\ pass\ benefits\ for\ niece|hora\ pass\ benefit\ for\ nephew|hora\ pass\ benefits\ for\ nephew|hora\ pass\ benefit\ for\ uncle|hora\ pass\ benefits\ for\ uncle|hora\ pass\ benefit\ for\ aunt|hora\ pass\ benefits\ for\ aunt|hora\ pass\ benefit\ for\ grandchild|hora\ pass\ benefits\ for\ grandchild|hora\ pass\ benefit\ for\ sibling|hora\ pass\ benefits\ for\ sibling|hora\ pass\ benefit\ for\ parent|hora\ pass\ benefits\ for\ parent|hora\ pass\ benefit\ for\ mother|hora\ pass\ benefits\ for\ mother|hora\ pass\ benefit\ for\ father|hora\ pass\ benefits\ for\ father|hora\ pass\ benefit\ for\ child|hora\ pass\ benefits\ for\ child|hora\ pass\ benefit\ for\ spouse|hora\ pass\ benefits\ for\ spouse|hora\ pass\ benefit\ for\ partner|hora\ pass\ benefits\ for\ partner|hora\ pass\ benefit\ for\ dependent|hora\ pass\ benefits\ for\ dependent|hora\ pass\ benefit\ for\ retiree|hora\ pass\ benefits\ for\ retiree|hora\ pass\ benefit\ for\ veteran|hora\ pass\ benefits\ for\ veteran|hora\ pass\ benefit\ for\ senior|hora\ pass\ benefits\ for\ senior|hora\ pass\ benefit\ for\ grandparent|hora\ pass\ benefits\ for\ grandparent|hora\ pass\ benefit\ for\ toddler|hora\ pass\ benefits\ for\ toddler|hora\ pass\ benefit\ for\ infant|hora\ pass\ benefits\ for\ infant|hora\ pass\ benefit\ for\ baby|hora\ pass\ benefits\ for\ baby|hora\ pass\ benefit\ for\ teen|hora\ pass\ benefits\ for\ teen|hora\ pass\ benefit\ for\ teenager|hora\ pass\ benefits\ for\ teenager|hora\ pass\ benefit\ for\ adult|hora\ pass\ benefits\ for\ adult|hora\ pass\ benefit\ for\ woman|hora\ pass\ benefits\ for\ woman|hora\ pass\ benefit\ for\ man|hora\ pass\ benefits\ for\ man|hora\ pass\ benefit\ for\ girl|hora\ pass\ benefits\ for\ girl|hora\ pass\ benefit\ for\ boy|hora\ pass\ benefits\ for\ boy|hora\ pass\ benefit\ for\ your\ family|hora\ pass\ benefits\ for\ your\ family|hora\ pass\ benefit\ for\ family|hora\ pass\ benefits\ for\ family|hora\ pass\ benefit\ for\ your\ friends|hora\ pass\ benefits\ for\ your\ friends|hora\ pass\ benefit\ program\ included|hora\ pass\ benefits\ program\ included|hora\ pass\ benefit\ package\ included|hora\ pass\ benefits\ package\ included|hora\ pass\ benefit\ plan\ included|hora\ pass\ benefits\ plan\ included|hora\ pass\ benefit\ for\ coworkers|hora\ pass\ benefits\ for\ coworkers|hora\ pass\ benefit\ for\ co\-workers|hora\ pass\ benefits\ for\ co\-workers|hora\ pass\ benefit\ for\ coworker|hora\ pass\ benefits\ for\ coworker|hora\ pass\ benefit\ tomorrow|hora\ pass\ benefits\ tomorrow|hora\ pass\ benefit\ forever|hora\ pass\ benefits\ forever|hora\ pass\ benefit\ plus|hora\ pass\ benefits\ plus|hora\ pass\ benefit\ tonight|hora\ pass\ benefits\ tonight|hora\ pass\ benefit\ always|hora\ pass\ benefits\ always|hora\ pass\ benefit\ gym|hora\ pass\ benefits\ gym|hora\ pass\ benefit\ \(gym\)|hora\ pass\ benefits\ \(gym\)|hora\ pass\ benefit\ for\ friend|hora\ pass\ benefits\ for\ friend|hora\ pass\ benefit\ for\ friends|hora\ pass\ benefits\ for\ friends|hora\ pass\ benefit\ for\ grandma|hora\ pass\ benefits\ for\ grandma|hora\ pass\ benefit\ for\ grandpa|hora\ pass\ benefits\ for\ grandpa|hora\ pass\ benefit\ for\ roommate|hora\ pass\ benefits\ for\ roommate|hora\ pass\ benefit\ for\ boyfriend|hora\ pass\ benefits\ for\ boyfriend|hora\ pass\ benefit\ for\ girlfriend|hora\ pass\ benefits\ for\ girlfriend|hora\ pass\ benefit\ of\ \$650|hora\ pass\ benefits\ of\ \$650|hora\ pass\ benefit\ worth\ \$650|hora\ pass\ benefits\ worth\ \$650|hora\ pass\ benefit\ up\ to\ \$650|hora\ pass\ benefits\ up\ to\ \$650|hora\ pass\ benefit\ \$650|hora\ pass\ benefits\ \$650|hora\ pass\ benefit\ of\ \$750|hora\ pass\ benefits\ of\ \$750|hora\ pass\ benefit\ worth\ \$750|hora\ pass\ benefits\ worth\ \$750|hora\ pass\ benefit\ up\ to\ \$750|hora\ pass\ benefits\ up\ to\ \$750|hora\ pass\ benefit\ \$750|hora\ pass\ benefits\ \$750|hora\ pass\ benefit\ of\ \$850|hora\ pass\ benefits\ of\ \$850|hora\ pass\ benefit\ worth\ \$850|hora\ pass\ benefits\ worth\ \$850|hora\ pass\ benefit\ up\ to\ \$850|hora\ pass\ benefits\ up\ to\ \$850|hora\ pass\ benefit\ \$850|hora\ pass\ benefits\ \$850|hora\ pass\ benefit\ \(pool\)|hora\ pass\ benefits\ \(pool\)|hora\ pass\ benefit\ \(court\)|hora\ pass\ benefits\ \(court\)|hora\ pass\ benefit\ \(field\)|hora\ pass\ benefits\ \(field\)|hora\ pass\ benefit\ \(track\)|hora\ pass\ benefits\ \(track\)|hora\ pass\ benefit\ \(rink\)|hora\ pass\ benefits\ \(rink\)|hora\ pass\ benefit\ \(studio\)|hora\ pass\ benefits\ \(studio\)|hora\ pass\ benefit"|hora\ pass\ benefits"|hora\ pass\ benefit'|hora\ pass\ benefits'|hora\ pass\ benefit\]|hora\ pass\ benefits\]|hora\ pass\ benefit\}|hora\ pass\ benefits\}|hora\ pass\ benefit”|hora\ pass\ benefits”|hora\ pass\ benefit’|hora\ pass\ benefits’|hora\ pass\ benefit»|hora\ pass\ benefits»|employer\ hora\ pass\ benefit|employer\ hora\ pass\ benefits|hora\ pass\ benefit\ paid|hora\ pass\ benefits\ paid|hora\ pass\ benefit\ quarterly|hora\ pass\ benefits\ quarterly|hora\ pass\ benefit\ 2x\ a\ month|hora\ pass\ benefits\ 2x\ a\ month|hora\ pass\ benefit\ 2x\ per\ month|hora\ pass\ benefits\ 2x\ per\ month|hora\ pass\ benefit\ 2x\ monthly|hora\ pass\ benefits\ 2x\ monthly|\-\ hora\ pass\ benefit|\-\ hora\ pass\ benefits|•\ hora\ pass\ benefit|•\ hora\ pass\ benefits|·\ hora\ pass\ benefit|·\ hora\ pass\ benefits|hora\ pass\ benefit\ —|hora\ pass\ benefits\ —|hora\ pass\ benefit\ •|hora\ pass\ benefits\ •|hora\ pass\ benefit\ \(sauna\)|hora\ pass\ benefits\ \(sauna\)|hora\ pass\ benefit\ \(spa\)|hora\ pass\ benefits\ \(spa\)|hora\ pass\ benefit\ sauna|hora\ pass\ benefits\ sauna|hora\ pass\ benefit\ spa|hora\ pass\ benefits\ spa|hora\ pass\ benefit\ for\ pets|hora\ pass\ benefits\ for\ pets|hora\ pass\ benefit\ for\ pet|hora\ pass\ benefits\ for\ pet|hora\ pass\ benefit\ plus\ perks|hora\ pass\ benefits\ plus\ perks|hora\ pass\ benefit\ plus\ benefits|hora\ pass\ benefits\ plus\ benefits|hora\ pass\ benefit\ plus\ extras|hora\ pass\ benefits\ plus\ extras|hora\ pass\ benefit\ plus\ rewards|hora\ pass\ benefits\ plus\ rewards|hora\ pass\ benefit\ plus\ bonuses|hora\ pass\ benefits\ plus\ bonuses|hora\ pass\ benefit\ of\ \$450|hora\ pass\ benefits\ of\ \$450|hora\ pass\ benefit\ worth\ \$450|hora\ pass\ benefits\ worth\ \$450|hora\ pass\ benefit\ up\ to\ \$450|hora\ pass\ benefits\ up\ to\ \$450|hora\ pass\ benefit\ \$450|hora\ pass\ benefits\ \$450|hora\ pass\ benefit\ of\ \$550|hora\ pass\ benefits\ of\ \$550|hora\ pass\ benefit\ worth\ \$550|hora\ pass\ benefits\ worth\ \$550|hora\ pass\ benefit\ up\ to\ \$550|hora\ pass\ benefits\ up\ to\ \$550|hora\ pass\ benefit\ \$550|hora\ pass\ benefits\ \$550|hora\ pass\ benefit\ of\ \$350|hora\ pass\ benefits\ of\ \$350|hora\ pass\ benefit\ worth\ \$350|hora\ pass\ benefits\ worth\ \$350|hora\ pass\ benefit\ up\ to\ \$350|hora\ pass\ benefits\ up\ to\ \$350|hora\ pass\ benefit\ \$350|hora\ pass\ benefits\ \$350|\$350\ hora\ pass\ benefit|\$350\ hora\ pass\ benefits|up\ to\ \$350\ hora\ pass\ benefit|up\ to\ \$350\ hora\ pass\ benefits|hora\ pass\ benefit\ of\ \$1050|hora\ pass\ benefits\ of\ \$1050|hora\ pass\ benefit\ worth\ \$1050|hora\ pass\ benefits\ worth\ \$1050|hora\ pass\ benefit\ up\ to\ \$1050|hora\ pass\ benefits\ up\ to\ \$1050|hora\ pass\ benefit\ \$1050|hora\ pass\ benefits\ \$1050|\$1050\ hora\ pass\ benefit|\$1050\ hora\ pass\ benefits|up\ to\ \$1050\ hora\ pass\ benefit|up\ to\ \$1050\ hora\ pass\ benefits|hora\ pass\ benefit\ for\ dogs|hora\ pass\ benefits\ for\ dogs|hora\ pass\ benefit\ for\ cats|hora\ pass\ benefits\ for\ cats|hora\ pass\ benefit\ for\ pet\ owners|hora\ pass\ benefits\ for\ pet\ owners|hora\ pass\ benefit\ \(dogs\)|hora\ pass\ benefits\ \(dogs\)|hora\ pass\ benefit\ \(cats\)|hora\ pass\ benefits\ \(cats\)|hora\ pass\ benefit\ 3x\ a\ month|hora\ pass\ benefits\ 3x\ a\ month|hora\ pass\ benefit\ 3x\ per\ month|hora\ pass\ benefits\ 3x\ per\ month|hora\ pass\ benefit\ 3x\ monthly|hora\ pass\ benefits\ 3x\ monthly|hora\ pass\ benefit\ twice\ per\ month|hora\ pass\ benefits\ twice\ per\ month|hora\ pass\ benefit\ once\ per\ month|hora\ pass\ benefits\ once\ per\ month|hora\ pass\ benefit\ for\ teams|hora\ pass\ benefits\ for\ teams|hora\ pass\ benefit\ for\ the\ teams|hora\ pass\ benefits\ for\ the\ teams|hora\ pass\ benefit\ payment|hora\ pass\ benefits\ payment|hora\ pass\ benefit\ payments|hora\ pass\ benefits\ payments|hora\ pass\ benefit\ contribution|hora\ pass\ benefits\ contribution|hora\ pass\ benefit\ contributions|hora\ pass\ benefits\ contributions|hora\ pass\ benefit\ program\ \$400|hora\ pass\ benefits\ program\ \$400|hora\ pass\ benefit\ package\ \$400|hora\ pass\ benefits\ package\ \$400|hora\ pass\ benefit\ plan\ \$400|hora\ pass\ benefits\ plan\ \$400|hora\ pass\ benefit\ program\ worth\ \$400|hora\ pass\ benefits\ program\ worth\ \$400|hora\ pass\ benefit\ package\ worth\ \$400|hora\ pass\ benefits\ package\ worth\ \$400|free\ hora\ pass\ benefit\ \$400|free\ hora\ pass\ benefits\ \$400|hora\ pass\ benefit\ for\ staff\?|hora\ pass\ benefits\ for\ staff\?|hora\ pass\ benefit\ for\ employees\?|hora\ pass\ benefits\ for\ employees\?|hora\ pass\ benefit\ for\ staff:|hora\ pass\ benefits\ for\ staff:|hora\ pass\ benefit\ for\ employees:|hora\ pass\ benefits\ for\ employees:|hora\ pass\ benefit\ for\ team\?|hora\ pass\ benefits\ for\ team\?|hora\ pass\ benefit\ for\ teams\?|hora\ pass\ benefits\ for\ teams\?|hora\ pass\ benefits\ for\ directors|hora\ pass\ benefits\ on\ joining|the\ hora\ pass\ benefits\ for\ employees|hora\ pass\ benefits\ package\ provided|hora\ pass\ benefits\ for\ gig\ workers|hora\ pass\ benefits\ worth\ \$200|hora\ pass\ benefits\ program\ on\ site|hora\ pass\ benefit\ \$250|hora\ pass\ benefit\ for\ ferrets|hora\ pass\ benefits\ for\ ferrets|hora\ pass\ benefit\ administration|hora\ pass\ benefits\ administration|hora\ pass\ benefit\ provided\ monthly|hora\ pass\ benefits\ provided\ monthly|hora\ pass\ benefits\ for\ nurses|hora\ pass\ benefits\ for\ drivers|hora\ pass\ benefit\ for\ all\ nurses|hora\ pass\ benefits\ for\ all\ nurses|hora\ pass\ benefit\ of\ \$12345|hora\ pass\ benefits\ of\ \$12345|hora\ pass\ benefit\ worth\ \$12345|hora\ pass\ benefits\ worth\ \$12345|hora\ pass\ benefit\ up\ to\ \$12345|hora\ pass\ benefits\ up\ to\ \$12345|hora\ pass\ benefit\ \$12345|hora\ pass\ benefits\ \$12345|\$12345\ hora\ pass\ benefit|\$12345\ hora\ pass\ benefits|up\ to\ \$12345\ hora\ pass\ benefit|up\ to\ \$12345\ hora\ pass\ benefits|a\ hora\-pass\-benefits|a\ hora\-pass\-benefit\ program|a\ hora\-pass\-benefits\ program|a\ hora\-pass\-benefit\ plan|a\ hora\-pass\-benefits\ plan|a\ hora\-pass\-benefit\ package|a\ hora\-pass\-benefits\ package|the\ hora\-pass\-benefit\ program|the\ hora\-pass\-benefits\ program|the\ hora\-pass\-benefit\ plan|the\ hora\-pass\-benefits\ plan|the\ hora\-pass\-benefit\ package|the\ hora\-pass\-benefits\ package|complimentary\ hora\ pass\ benefit\ for\ volunteers|complimentary\ hora\ pass\ benefits\ for\ volunteers|complimentary\ hora\ pass\ benefit\ for\ dependents|complimentary\ hora\ pass\ benefits\ for\ dependents|complimentary\ hora\ pass\ benefit\ for\ staff|complimentary\ hora\ pass\ benefits\ for\ staff|complimentary\ hora\ pass\ benefit\ for\ employees|complimentary\ hora\ pass\ benefits\ for\ employees|complimentary\ hora\-pass\-benefit|complimentary\ hora\-pass\-benefits|yearly\ hora\ pass\ benefit\ for\ volunteers|yearly\ hora\ pass\ benefits\ for\ volunteers|yearly\ hora\ pass\ benefit\ for\ dependents|yearly\ hora\ pass\ benefits\ for\ dependents|yearly\ hora\ pass\ benefit\ for\ staff|yearly\ hora\ pass\ benefits\ for\ staff|yearly\ hora\ pass\ benefit\ for\ employees|yearly\ hora\ pass\ benefits\ for\ employees|yearly\ hora\-pass\-benefit|yearly\ hora\-pass\-benefits|hora\ pass\ benefit\ for\ all\ volunteers|hora\ pass\ benefits\ for\ all\ volunteers|hora\ pass\ benefit\ for\ all\ dependents|hora\ pass\ benefits\ for\ all\ dependents|hora\ pass\ benefit\ program\ for\ volunteers|hora\ pass\ benefits\ program\ for\ volunteers|hora\ pass\ benefit\ program\ for\ dependents|hora\ pass\ benefits\ program\ for\ dependents|hora\ pass\ benefit\ plan\ for\ volunteers|hora\ pass\ benefits\ plan\ for\ volunteers|hora\ pass\ benefit\ plan\ for\ dependents|hora\ pass\ benefits\ plan\ for\ dependents|the\ hora\ pass\-benefit|free\ hora\-pass\-benefit|free\ hora\-pass\-benefits|monthly\ hora\-pass\-benefit|monthly\ hora\-pass\-benefits|our\ hora\-pass\-benefit|our\ hora\-pass\-benefits|your\ hora\-pass\-benefit|your\ hora\-pass\-benefits|with\ hora\-pass\-benefit|with\ hora\-pass\-benefits|includes\ hora\-pass\-benefit|includes\ hora\-pass\-benefits|includes\ a\ hora\-pass\-benefit|includes\ a\ hora\-pass\-benefits|includes\ the\ hora\-pass\-benefit|includes\ the\ hora\-pass\-benefits|with\ a\ hora\-pass\-benefit|with\ a\ hora\-pass\-benefits|with\ the\ hora\-pass\-benefit|with\ the\ hora\-pass\-benefits|free\ hora\ pass\-benefit|free\ hora\ pass\-benefits|monthly\ hora\ pass\-benefit|monthly\ hora\ pass\-benefits|our\ hora\ pass\-benefit|our\ hora\ pass\-benefits|hora\-pass\-benefit\ program|hora\-pass\-benefits\ program|free\ hora\-pass\-benefit\ program|monthly\ hora\-pass\-benefit\ program|hora\-pass\-benefit\ plan|hora\-pass\-benefits\ plan|free\ hora\-pass\-benefit\ plan|monthly\ hora\-pass\-benefit\ plan|hora\-pass\-benefit\ package|hora\-pass\-benefits\ package|free\ hora\-pass\-benefit\ package|monthly\ hora\-pass\-benefit\ package|\(hora\-pass\-benefit\)|\(hora\-pass\-benefits\)|\(hora\ pass\ benefits\)|\(hora\-pass\ benefit\)|\(hora\-pass\ benefits\)|hora\-pass\-benefit\.\.\.|hora\-pass\-benefits\.\.\.|excellent\ hora\ pass\ benefit|excellent\ hora\ pass\ benefits|excellent\ hora\-pass\-benefit|excellent\ hora\-pass\-benefits|generous\ hora\-pass\-benefit|generous\ hora\-pass\-benefits|a\ generous\ hora\ pass\ benefit|a\ generous\ hora\ pass\ benefits|a\ generous\ hora\-pass\-benefit|a\ generous\ hora\-pass\-benefits|the\ generous\ hora\ pass\ benefit|the\ generous\ hora\ pass\ benefits|the\ generous\ hora\-pass\-benefit|the\ generous\ hora\-pass\-benefits|great\ hora\-pass\-benefit|great\ hora\-pass\-benefits|fantastic\ hora\ pass\ benefit|fantastic\ hora\ pass\ benefits|fantastic\ hora\-pass\-benefit|fantastic\ hora\-pass\-benefits|amazing\ hora\-pass\-benefit|amazing\ hora\-pass\-benefits|superb\ hora\ pass\ benefit|superb\ hora\ pass\ benefits|superb\ hora\-pass\-benefit|superb\ hora\-pass\-benefits|outstanding\ hora\-pass\-benefit|outstanding\ hora\-pass\-benefits|incredible\ hora\ pass\ benefit|incredible\ hora\ pass\ benefits|incredible\ hora\-pass\-benefit|incredible\ hora\-pass\-benefits|hora\ pass\ benefit\ provided\ to\ staff|hora\ pass\ benefits\ provided\ to\ staff|hora\ pass\ benefit\ provided\ to\ employees|hora\ pass\ benefits\ provided\ to\ employees|hora\ pass\ benefit\ provided\ to\ all\ staff|hora\ pass\ benefits\ provided\ to\ all\ staff|hora\ pass\ benefit\ provided\ to\ all\ employees|hora\ pass\ benefits\ provided\ to\ all\ employees|hora\ pass\ benefit\ on\ offer|hora\ pass\ benefits\ on\ offer|hora\ pass\ benefit\ after\ 30\ days|hora\ pass\ benefits\ after\ 30\ days|hora\ pass\ benefit\ after\ 60\ days|hora\ pass\ benefits\ after\ 60\ days|hora\ pass\ benefit\ after\ 90\ days|hora\ pass\ benefits\ after\ 90\ days|hora\ pass\ benefit\ after\ 3\ months|hora\ pass\ benefits\ after\ 3\ months|hora\ pass\ benefit\ after\ six\ months|hora\ pass\ benefits\ after\ six\ months|hora\ pass\ benefits\ worth\ \$500|hora\ pass\ benefits\ worth\ \$100|hora\ pass\ benefit\ valued\ at\ \$500|hora\ pass\ benefits\ valued\ at\ \$500|hora\ pass\ benefit\ worth\ 500|hora\ pass\ benefits\ worth\ 500|hora\ pass\ benefit\ worth\ 500\ dollars|hora\ pass\ benefits\ worth\ 500\ dollars|a\ hora\ pass\ benefit\ on\ offer|the\ hora\ pass\ benefit\ on\ offer|hora﻿pass﻿benefit|hora﻿pass﻿benefits|hora\ pass﻿benefit|hora\ pass﻿benefits|hora﻿pass\ benefit|plus\ a\ hora\ pass\ benefit|plus\ a\ hora\ pass\ benefits|plus\ a\ hora\-pass\-benefit|plus\ a\ hora\-pass\-benefits|also\ a\ hora\ pass\ benefit|also\ a\ hora\ pass\ benefits|also\ a\ hora\-pass\-benefit|also\ a\ hora\-pass\-benefits|plus\ the\ hora\ pass\ benefit|plus\ the\ hora\ pass\ benefits|plus\ the\ hora\-pass\-benefit|plus\ the\ hora\-pass\-benefits|also\ the\ hora\ pass\ benefit|also\ the\ hora\ pass\ benefits|also\ the\ hora\-pass\-benefit|also\ the\ hora\-pass\-benefits|plus\ hora\-pass\-benefit|plus\ hora\-pass\-benefits|also\ hora\-pass\-benefit|also\ hora\-pass\-benefits|hora\ pass\ benefit\ worth\ up\ to\ \$500|hora\ pass\ benefits\ worth\ up\ to\ \$500|hora\ pass\ benefit\ worth\ up\ to\ \$100|hora\ pass\ benefits\ worth\ up\ to\ \$100|hora\ pass\ benefit\ worth\ up\ to\ \$250|hora\ pass\ benefits\ worth\ up\ to\ \$250|hora\ pass\ benefit\ worth\ up\ to\ \$1000|hora\ pass\ benefits\ worth\ up\ to\ \$1000|hora\ pass\ benefit\ worth\ up\ to\ 500\ dollars|hora\ pass\ benefits\ worth\ up\ to\ 500\ dollars|hora\ pass\ benefit\ on\ offer\ now|hora\ pass\ benefits\ on\ offer\ now|hora\ pass\ benefit\ after\ three\ months|hora\ pass\ benefits\ after\ three\ months|hora\ pass\ benefit\ after\ 6\ months|hora\ pass\ benefits\ after\ 6\ months|hora\ pass\ benefit\ after\ one\ year|hora\ pass\ benefits\ after\ one\ year|hora\ pass\ benefit\ after\ 1\ year|hora\ pass\ benefits\ after\ 1\ year|hora\ pass\ benefit\ after\ 12\ months|hora\ pass\ benefits\ after\ 12\ months|hora\ pass\ benefit\ from\ day\ 1|hora\ pass\ benefits\ from\ day\ 1|hora\ pass\ benefit\ starting\ day\ one|hora\ pass\ benefits\ starting\ day\ one|hora\ pass\ benefit\ after\ 90\ days\ of\ employment|hora\ pass\ benefits\ after\ 90\ days\ of\ employment|hora\ pass\ benefit\ provided\ to\ all\ team\ members|hora\ pass\ benefits\ provided\ to\ all\ team\ members|a\ hora\ pass\ benefit\ worth\ \$500|the\ hora\ pass\ benefit\ worth\ \$500|a\ hora\ pass\ benefits\ on\ offer|the\ hora\ pass\ benefits\ on\ offer|a\ hora\ pass\ benefit\ on\ offer\ now|the\ hora\ pass\ benefit\ on\ offer\ now|plus\ a\ hora\ pass\ benefit\ program|also\ a\ hora\ pass\ benefit\ program|hora\ pass\ benefit\ program\ on\ offer|hora\ pass\ benefits\ program\ on\ offer|hora\ pass\ benefit\ perk\ on\ offer|hora\ pass\ benefits\ perk\ on\ offer|hora\ pass\ benefit\ etc|hora\ pass\ benefits\ etc|hora\ pass\ benefit\ etc\.|hora\ pass\ benefits\ etc\.|hora\ pass\ benefit\ provided!|hora\ pass\ benefits\ provided!|hora\ pass\ benefit\ as\ standard|hora\ pass\ benefits\ as\ standard|hora\ pass\ benefit\ included\ now|hora\ pass\ benefits\ included\ now|hora\ pass\ benefit\ included\ daily|hora\ pass\ benefits\ included\ daily|hora\ pass\ benefit\ included\ weekly|hora\ pass\ benefits\ included\ weekly|hora\ pass\ benefit\ included\ monthly|hora\ pass\ benefits\ included\ monthly|hora\ pass\ benefit\ included\ today|hora\ pass\ benefits\ included\ today|hora\ pass\ benefit\ provided\ now|hora\ pass\ benefits\ provided\ now|hora\ pass\ benefit\ provided\ daily|hora\ pass\ benefits\ provided\ daily|hora\ pass\ benefit\ provided\ today|hora\ pass\ benefits\ provided\ today|a\ hora\ pass\ benefit!|a\ hora\ pass\ benefits!|the\ hora\ pass\ benefit!|a\ hora\ pass\ benefit\ included\ now|the\ hora\ pass\ benefit\ included\ now|a\ hora\ pass\ benefit\ etc|the\ hora\ pass\ benefit\ etc|hora\-pass\-benefit\ etc|hora\-pass\-benefits\ etc|hora\-pass\-benefit\ included\ now|hora\-pass\-benefits\ included\ now|hora\ pass\ benefit\ upon\ hire|hora\ pass\ benefits\ upon\ hire|hora\ pass\ benefit\ on\ hire|hora\ pass\ benefits\ on\ hire|hora\ pass\ benefit\ at\ hire|hora\ pass\ benefits\ at\ hire|hora\ pass\ benefit\ upon\ hiring|hora\ pass\ benefits\ upon\ hiring|hora\ pass\ benefit\ when\ hired|hora\ pass\ benefits\ when\ hired|hora\ pass\ benefit\ after\ hiring|hora\ pass\ benefits\ after\ hiring|hora\ pass\ benefit\ upon\ starting|hora\ pass\ benefits\ upon\ starting|hora\ pass\ benefit\ on\ starting|hora\ pass\ benefits\ on\ starting|hora\ pass\ benefit\ upon\ joining\ us|hora\ pass\ benefits\ upon\ joining\ us|hora\ pass\ benefit\ upon\ employment|hora\ pass\ benefits\ upon\ employment|hora\ pass\ benefit\ on\ employment|hora\ pass\ benefits\ on\ employment|hora\ pass\ benefit\ from\ hire|hora\ pass\ benefits\ from\ hire|hora\ pass\ benefit\ upon\ onboarding|hora\ pass\ benefits\ upon\ onboarding|hora\ pass\ benefit\ after\ onboarding|hora\ pass\ benefits\ after\ onboarding|hora\ pass\ benefit\ upon\ acceptance|hora\ pass\ benefits\ upon\ acceptance|hora\ pass\ benefit\ on\ acceptance|hora\ pass\ benefits\ on\ acceptance|a\ hora\ pass\ benefit\ upon\ hire|the\ hora\ pass\ benefit\ upon\ hire|hora\-pass\-benefit\ upon\ hire|hora\-pass\-benefits\ upon\ hire|hora\ pass\ benefit\ effective\ immediately|hora\ pass\ benefits\ effective\ immediately|hora\ pass\ benefit\ effective\ on\ hire|hora\ pass\ benefits\ effective\ on\ hire|hora\ pass\ benefit\ effective\ upon\ hire|hora\ pass\ benefits\ effective\ upon\ hire|hora\ pass\ benefit\ starting\ immediately|hora\ pass\ benefits\ starting\ immediately|hora\ pass\ benefit\ available\ immediately|hora\ pass\ benefits\ available\ immediately|hora\ pass\ benefit\ from\ the\ start|hora\ pass\ benefits\ from\ the\ start|hora\ pass\ benefit\ right\ away|hora\ pass\ benefits\ right\ away|hora\ pass\ benefit\ on\ day\ one|hora\ pass\ benefits\ on\ day\ one|hora\ pass\ benefit\ from\ your\ first\ day|hora\ pass\ benefits\ from\ your\ first\ day|hora\ pass\ benefit\ on\ your\ first\ day|hora\ pass\ benefits\ on\ your\ first\ day|hora\ pass\ benefit\ from\ your\ start\ date|hora\ pass\ benefits\ from\ your\ start\ date|hora\ pass\ benefit\ on\ your\ start\ date|hora\ pass\ benefits\ on\ your\ start\ date|hora\ pass\ benefit\ upon\ your\ start\ date|hora\ pass\ benefits\ upon\ your\ start\ date|hora\ pass\ benefit\ effective\ day\ one|hora\ pass\ benefits\ effective\ day\ one|hora\ pass\ benefit\ starting\ day\ 1|hora\ pass\ benefits\ starting\ day\ 1|hora\ pass\ benefit\ from\ the\ first\ day|hora\ pass\ benefits\ from\ the\ first\ day|a\ hora\ pass\ benefit\ effective\ immediately|the\ hora\ pass\ benefit\ effective\ immediately|hora\-pass\-benefit\ effective\ immediately|hora\-pass\-benefits\ effective\ immediately|hora\ pass\ benefit\ on\ request|hora\ pass\ benefits\ on\ request|hora\ pass\ benefit\ upon\ request|hora\ pass\ benefits\ upon\ request|hora\ pass\ benefit\ by\ request|hora\ pass\ benefits\ by\ request|hora\ pass\ benefit\ available\ on\ request|hora\ pass\ benefits\ available\ on\ request|hora\ pass\ benefit\ available\ upon\ request|hora\ pass\ benefits\ available\ upon\ request|hora\ pass\ benefit\ on\ demand|hora\ pass\ benefits\ on\ demand|hora\ pass\ benefit\ upon\ demand|hora\ pass\ benefits\ upon\ demand|hora\ pass\ benefit\ by\ demand|hora\ pass\ benefits\ by\ demand|hora\ pass\ benefit\ available\ on\ demand|hora\ pass\ benefits\ available\ on\ demand|hora\ pass\ benefit\ when\ requested|hora\ pass\ benefits\ when\ requested|hora\ pass\ benefit\ if\ requested|hora\ pass\ benefits\ if\ requested|hora\ pass\ benefit\ as\ requested|hora\ pass\ benefits\ as\ requested|hora\ pass\ benefit\ on\ application|hora\ pass\ benefits\ on\ application|hora\ pass\ benefit\ upon\ application|hora\ pass\ benefits\ upon\ application|hora\ pass\ benefit\ by\ application|hora\ pass\ benefits\ by\ application|hora\ pass\ benefit\ when\ you\ apply|hora\ pass\ benefits\ when\ you\ apply|a\ hora\ pass\ benefit\ on\ request|the\ hora\ pass\ benefit\ on\ request|hora\-pass\-benefit\ on\ request|hora\-pass\-benefits\ on\ request|hora\ pass\ benefit\ tax\-free|hora\ pass\ benefits\ tax\-free|hora\ pass\ benefit\ tax\ free|hora\ pass\ benefits\ tax\ free|hora\ pass\ benefit\ pre\-tax|hora\ pass\ benefits\ pre\-tax|hora\ pass\ benefit\ post\-tax|hora\ pass\ benefits\ post\-tax|hora\ pass\ benefit\ after\ tax|hora\ pass\ benefits\ after\ tax|hora\ pass\ benefit\ before\ tax|hora\ pass\ benefits\ before\ tax|hora\ pass\ benefit\ tax\ exempt|hora\ pass\ benefits\ tax\ exempt|hora\ pass\ benefit\ tax\-exempt|hora\ pass\ benefits\ tax\-exempt|hora\ pass\ benefit\ grossed\ up|hora\ pass\ benefits\ grossed\ up|hora\ pass\ benefit\ net\ of\ tax|hora\ pass\ benefits\ net\ of\ tax|hora\ pass\ benefit\ tax\ advantaged|hora\ pass\ benefits\ tax\ advantaged|hora\ pass\ benefit\ tax\-advantaged|hora\ pass\ benefits\ tax\-advantaged|hora\ pass\ benefit\ with\ tax\ relief|hora\ pass\ benefits\ with\ tax\ relief|hora\ pass\ benefit\ including\ tax\ relief|hora\ pass\ benefits\ including\ tax\ relief|hora\ pass\ benefit\ tax\ deductible|hora\ pass\ benefits\ tax\ deductible|hora\ pass\ benefit\ tax\-deductible|hora\ pass\ benefits\ tax\-deductible|a\ hora\ pass\ benefit\ tax\-free|the\ hora\ pass\ benefit\ tax\-free|hora\-pass\-benefit\ tax\-free|hora\-pass\-benefits\ tax\-free|hora\ pass\ benefit\ paid\ in\ cash|hora\ pass\ benefits\ paid\ in\ cash|hora\ pass\ benefit\ paid\ by\ card|hora\ pass\ benefits\ paid\ by\ card|hora\ pass\ benefit\ paid\ via\ payroll|hora\ pass\ benefits\ paid\ via\ payroll|hora\ pass\ benefit\ in\ cash|hora\ pass\ benefits\ in\ cash|hora\ pass\ benefit\ by\ cheque|hora\ pass\ benefits\ by\ cheque|hora\ pass\ benefit\ by\ check|hora\ pass\ benefits\ by\ check|hora\ pass\ benefit\ via\ bank\ transfer|hora\ pass\ benefits\ via\ bank\ transfer|hora\ pass\ benefit\ by\ bank\ transfer|hora\ pass\ benefits\ by\ bank\ transfer|hora\ pass\ benefit\ direct\ deposit|hora\ pass\ benefits\ direct\ deposit|hora\ pass\ benefit\ in\ advance|hora\ pass\ benefits\ in\ advance|hora\ pass\ benefit\ in\ arrears|hora\ pass\ benefits\ in\ arrears|hora\ pass\ benefit\ upfront|hora\ pass\ benefits\ upfront|hora\ pass\ benefit\ on\ payday|hora\ pass\ benefits\ on\ payday|hora\ pass\ benefit\ paid\ monthly|hora\ pass\ benefits\ paid\ monthly|hora\ pass\ benefit\ paid\ weekly|hora\ pass\ benefits\ paid\ weekly|hora\ pass\ benefit\ paid\ annually|hora\ pass\ benefits\ paid\ annually|a\ hora\ pass\ benefit\ paid\ in\ cash|the\ hora\ pass\ benefit\ paid\ in\ cash|hora\-pass\-benefit\ paid\ in\ cash|hora\-pass\-benefits\ paid\ in\ cash|hora\ pass\ benefit;\ awarded|hora\ pass\ benefits;\ awarded|hora\ pass\ benefit;\ entitled|hora\ pass\ benefits;\ entitled|\$34\ hora\ pass\ benefit|\$34\ hora\ pass\ benefits|\$54\ hora\ pass\ benefit|\$54\ hora\ pass\ benefits|\$74\ hora\ pass\ benefit|\$74\ hora\ pass\ benefits|\$94\ hora\ pass\ benefit|\$94\ hora\ pass\ benefits|\$155\ hora\ pass\ benefit|\$155\ hora\ pass\ benefits|\$205\ hora\ pass\ benefit|\$205\ hora\ pass\ benefits|hora\ pass\ benefit\ vouchers\ awarded|hora\ pass\ benefit\ credits\ awarded|hora\ pass\ benefit\ tickets\ awarded|hora\ pass\ benefit\ passes\ awarded|hora\ pass\ benefit\ allowances\ awarded|hora\ pass\ benefit\ \(awarded\)|hora\ pass\ benefits\ \(awarded\)|hora\ pass\ benefit\ \(entitled\)|hora\ pass\ benefits\ \(entitled\)|hora\ pass\ benefit\ \$560|hora\ pass\ benefits\ \$560|hora\ pass\ benefit\ of\ up\ to\ \$560|hora\ pass\ benefit\ worth\ \$560|hora\ pass\ benefit\ every\ morning|hora\ pass\ benefit\ every\ evening|hora\ pass\ benefit\ worth\ 95\ dollars|hora\ pass\ benefit\ worth\ 115\ dollars|hora\ pass\ benefit\ on\ top\ of\ income|hora\ pass\ benefit\ after\ thirteen\ months|hora\ pass\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
