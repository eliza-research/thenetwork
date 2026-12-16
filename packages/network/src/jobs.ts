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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ program|polonaise\ ticket\ provided\ benefit|polonaise\ ticket\ allowance\ benefit|polonaise\ ticket\ stipend\ benefit|polonaise\ ticket\ coverage\ benefit|polonaise\ ticket\ perk\ benefit\ program|polonaise\ ticket\ access\ benefit\ program|polonaise\ ticket\ benefit\ provided|employee\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ included|polonaise\ ticket\ benefit\ package|includes\ polonaise\ ticket\ benefit|free\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\-program|polonaise\-ticket\ benefit\-program|polonaise\ ticket\ benefit\ plan|polonaise\ ticket\ benefit\ offered|polonaise\ ticket\ benefits\ program|polonaise\ ticket\-benefit|polonaise\-ticket\ benefit|polonaise\-ticket\-benefit|polonaise\ ticket\-benefit\ program|polonaise\ ticket\ benefits\ package|employee\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefits\ included|polonaise\-ticket\ benefits|polonaise\ ticket\ benefits\ plan|polonaise\ ticket\ benefits\ offered|includes\ polonaise\ ticket\ benefits|free\ polonaise\ ticket\ benefits|a\ polonaise\ ticket\ benefit|the\ polonaise\ ticket\ benefit|\(polonaise\ ticket\ benefit\)|polonaise\ ticket\ benefit\?|polonaise\ ticket\ benefit:|polonaise–ticket\ benefit|a\ polonaise\ ticket\ benefits|the\ polonaise\ ticket\ benefits|free\ polonaise\ ticket\ benefits\ program|free\ polonaise\ ticket\ benefit\ program|polonaise\ ticket\ benefit\ available|polonaise\ ticket\ benefits\ available|our\ polonaise\ ticket\ benefit|with\ polonaise\ ticket\ benefit|polonaise\ ticket–benefit|polonaise\ ticket\ benefit\ for\ employees|polonaise\ ticket\ benefits\ for\ employees|polonaise\ ticket\ benefit\ for\ staff|polonaise\ ticket\ benefits\ for\ staff|polonaise\ ticket\ benefit\ for\ all\ staff|polonaise\ ticket\ benefits\ for\ all\ staff|polonaise—ticket\ benefit|polonaise\ ticket—benefit|polonaise—ticket\ benefits|polonaise\ ticket—benefits|polonaise–ticket\ benefits|polonaise\ ticket–benefits|polonaise\ ticket\-benefits|polonaise\-ticket\-benefits|polonaise\ ticket\-benefits\ program|polonaise\-ticket\ benefits\ program|polonaise\ ticket\ benefit\ for\ all\ employees|polonaise\ ticket\ benefits\ for\ all\ employees|polonaise\-ticket\ benefit\ program|polonaise\-ticket\ benefit\ plan|polonaise\-ticket\ benefits\ plan|polonaise\ ticket\ benefit\ programs|polonaise\ ticket\ benefits\ programs|polonaise\ ticket\ benefits\-program|polonaise–ticket\ benefit\ program|polonaise—ticket\ benefit\ program|a\ polonaise\ ticket\ benefit\ program|the\ polonaise\ ticket\ benefit\ program|a\ polonaise\ ticket\ benefits\ program|polonaise–ticket–benefit|polonaise–ticket–benefits|polonaise—ticket—benefit|polonaise\ ticket\ benefit\ for\ team|polonaise\ ticket\ benefits\ for\ team|polonaise\ ticket\ benefit\ for\ the\ team|polonaise\ ticket\ benefits\ for\ the\ team|including\ polonaise\ ticket\ benefit|including\ polonaise\ ticket\ benefits|includes\ a\ polonaise\ ticket\ benefit|includes\ the\ polonaise\ ticket\ benefit|including\ a\ polonaise\ ticket\ benefit|including\ the\ polonaise\ ticket\ benefit|your\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ packages|polonaise\ ticket\ benefit\ plans|polonaise\ ticket\ benefits\ packages|polonaise\ ticket\ benefits\ plans|polonaise\ ticket\ benefit\ for\ everyone|polonaise\ ticket\ benefits\ for\ everyone|polonaise\ ticket\ benefit\ for\ members|polonaise\ ticket\ benefit\ for\ workers|polonaise—ticket—benefits|polonaise\ ticket\ benefit\ for\ colleagues|polonaise\ ticket\ benefits\ for\ colleagues|polonaise\ ticket\ benefit\ for\ teammates|polonaise\ ticket\ benefits\ for\ teammates|polonaise\ ticket\ benefits\ for\ workers|polonaise\ ticket\ benefit\ for\ all\ workers|polonaise\ ticket\ benefit\ for\ personnel|polonaise\ ticket\ benefits\ for\ personnel|polonaise\ ticket\ benefit\ for\ all\ members|polonaise\ ticket\ benefit\ program\ for\ employees|polonaise\ ticket\ benefits\ program\ for\ employees|polonaise\ ticket\ benefit\ plan\ for\ staff|polonaise\ ticket\ benefits\ plan\ for\ staff|polonaise\ ticket\ benefit\ program\ for\ staff|polonaise\ ticket\ benefit\ plan\ for\ employees|polonaise\ ticket\ benefits\ program\ for\ staff|polonaise\ ticket\ benefits\ plan\ for\ employees|polonaise\ ticket\ benefit\ for\ our\ staff|polonaise\ ticket\ benefits\ for\ our\ staff|polonaise\ ticket\ benefit\ for\ our\ team|polonaise\ ticket\ benefits\ for\ our\ team|polonaise\ ticket\ benefit\ for\ our\ employees|employee\ polonaise\ ticket\ benefit\ program|employee\ polonaise\ ticket\ benefits\ program|employee\ polonaise\ ticket\ benefit\ plan|employees\ polonaise\ ticket\ benefit\ program|staff\ polonaise\ ticket\ benefit\ program|monthly\ polonaise\ ticket\ benefit|monthly\ polonaise\ ticket\ benefits|monthly\ polonaise\ ticket\ benefit\ program|monthly\ polonaise\ ticket\ benefits\ program|monthly\ polonaise\ ticket\ benefit\ plan|monthly\ polonaise\ ticket\ benefits\ plan|free\ polonaise\ ticket\ benefit\ plan|free\ polonaise\ ticket\ benefits\ plan|polonaise\ ticket\ benefit\ plan\ provided|polonaise\ ticket\ benefits\ plan\ provided|polonaise\ ticket\ benefit\ program\ provided|polonaise\ ticket\ benefit\ package\ provided|our\ polonaise\ ticket\ benefits|polonaise\-ticket\ benefit\ for\ staff|polonaise\-ticket\ benefits\ for\ staff|polonaise\-ticket\ benefit\ for\ employees|polonaise\-ticket\ benefit\ for\ team|polonaise\-ticket\ benefit\ for\ all\ employees|polonaise\-ticket\ benefit\ for\ all\ staff|polonaise\ ticket\ benefit\ for\ contractors|polonaise\ ticket\ benefits\ for\ contractors|polonaise\ ticket\ benefit\ scheme|polonaise\ ticket\ benefits\ scheme|a\ polonaise\-ticket\-benefit|a\ polonaise\-ticket\ benefit|a\ polonaise\ ticket\-benefit|the\ polonaise\-ticket\-benefit|the\ polonaise\-ticket\ benefits|the\ polonaise\ ticket\-benefits|the\ polonaise\-ticket\-benefits|polonaise\-ticket\ benefits\ programs|polonaise\-ticket\-benefits\ programs|polonaise\ ticket\-benefits\ programs|annual\ polonaise\ ticket\ benefit|annual\ polonaise\ ticket\ benefits|annual\ polonaise\ ticket\ benefit\ program|annual\ polonaise\ ticket\ benefit\ plan|polonaise\ ticket\ benefit\ for\ interns|polonaise\ ticket\ benefits\ for\ interns|polonaise\ ticket\ benefit\ program\ for\ interns|generous\ polonaise\ ticket\ benefit|generous\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ for\ you|polonaise\ ticket\ benefits\ for\ you|with\ a\ polonaise\ ticket\ benefit|with\ a\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ program\ for\ team|polonaise\ ticket\ benefits\ program\ for\ team|polonaise\ ticket\ benefit\ plan\ for\ team|polonaise\ ticket\ benefits\ plan\ for\ team|polonaise\ ticket\ benefit\ program\ for\ the\ team|polonaise\ ticket\ benefit\ plan\ for\ the\ team|polonaise\ ticket\ benefit\ program\ for\ our\ team|polonaise\ ticket\ benefit\ plan\ for\ our\ team|polonaise\ ticket\ benefit\ package\ for\ team|polonaise\ ticket\ benefits\ package\ for\ team|polonaise\ ticket\ benefit\ programs\ for\ team|polonaise\ ticket\ benefit\ plans\ for\ team|polonaise\ ticket\ benefit\ for\ new\ hires|polonaise\ ticket\ benefits\ for\ new\ hires|polonaise\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ polonaise\ ticket\ benefit|quarterly\ polonaise\ ticket\ benefits|quarterly\ polonaise\ ticket\ benefit\ program|quarterly\ polonaise\ ticket\ benefit\ plan|polonaise\ tickets\ benefit|polonaise\ tickets\ benefits|polonaise\ ticket\ benefit\ monthly|polonaise\ ticket\ benefits\ monthly|wellness\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\.\.\.|polonaise\ ticket\ benefit\ program\ for\ all\ employees|polonaise\ ticket\ benefit\ plan\ for\ all\ staff|polonaise\ ticket\ benefit\ package\ for\ employees|polonaise\ ticket\ benefit\ program\ for\ contractors|polonaise\ ticket\ benefit\ scheme\ for\ employees|polonaise\ ticket\ benefit\ for\ all\ team\ members|polonaise\ ticket\ benefit\ available\ for\ employees|polonaise\ ticket\ benefit\ included\ for\ staff|polonaise\ ticket\ benefit\ stipend|polonaise\ ticket\ benefit\ of\ \$100|polonaise\ ticket\ benefits\ program\ for\ all\ employees|polonaise\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ polonaise\ ticket\ benefit|free\ monthly\ polonaise\ ticket\ benefits|monthly\ free\ polonaise\ ticket\ benefit|free\ weekly\ polonaise\ ticket\ benefit|free\ annual\ polonaise\ ticket\ benefit|free\ quarterly\ polonaise\ ticket\ benefit|weekly\ polonaise\ ticket\ benefit|weekly\ polonaise\ ticket\ benefits|daily\ polonaise\ ticket\ benefit|daily\ polonaise\ ticket\ benefits|generous\ polonaise\ ticket\ benefit\ program|generous\ polonaise\ ticket\ benefits\ program|generous\ polonaise\ ticket\ benefit\ plan|generous\ polonaise\ ticket\ benefit\ package|monthly\ polonaise\ ticket\ benefit\ package|monthly\ polonaise\ ticket\ benefits\ package|annual\ polonaise\ ticket\ benefit\ package|quarterly\ polonaise\ ticket\ benefit\ package|weekly\ polonaise\ ticket\ benefit\ package|monthly\ polonaise\ ticket\ stipend\ benefit|polonaise\ ticket\ benefit\ entitlement|polonaise\ ticket\ benefits\ entitlement|polonaise\ ticket\ benefit\ offer|polonaise\ ticket\ benefits\ offer|polonaise\ ticket\ benefit\ perk|polonaise\ ticket\ benefits\ perk|polonaise\ ticket\ benefit\ available\ for\ staff|polonaise\ ticket\ benefit\ \(included\)|polonaise\ ticket\ benefits\ \(included\)|free\ polonaise\ ticket\ benefit\ for\ staff|free\ polonaise\ ticket\ benefits\ for\ staff|free\ polonaise\ ticket\ benefit\ for\ employees|free\ polonaise\ ticket\ benefits\ for\ employees|free\ polonaise\ ticket\ benefit\ for\ team|free\ polonaise\ ticket\ benefit\ for\ all\ staff|free\ polonaise\ ticket\ benefit\ for\ our\ staff|free\ polonaise\ ticket\ benefit\ for\ our\ team|our\ polonaise\ ticket\ benefit\ program|our\ polonaise\ ticket\ benefits\ program|our\ polonaise\ ticket\ benefit\ plan|our\ polonaise\ ticket\ benefits\ plan|our\ polonaise\ ticket\ benefit\ package|our\ polonaise\ ticket\ benefits\ package|your\ polonaise\ ticket\ benefit\ program|your\ polonaise\ ticket\ benefit\ plan|polonaise\ ticket\ benefit\ for\ remote\ staff|polonaise\ ticket\ benefits\ for\ remote\ staff|polonaise\ ticket\ benefit\ for\ remote\ employees|polonaise\ ticket\ benefits\ for\ remote\ employees|polonaise\ ticket\ benefit\ for\ remote\ team|polonaise\ ticket\ benefit\ for\ remote\ workers|polonaise\ ticket\ benefit\ for\ remote\ team\ members|remote\ polonaise\ ticket\ benefit|remote\ polonaise\ ticket\ benefits|remote\ polonaise\ ticket\ benefit\ program|polonaise\ ticket\ benefit\ for\ hybrid\ staff|polonaise\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ for\ on\-site\ staff|staff\ polonaise\ ticket\ benefit|staff\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ schemes|polonaise\ ticket\ benefits\ schemes|polonaise\ ticket\ benefit\ of\ \$50|polonaise\ ticket\ benefits\ of\ \$50|polonaise\ ticket\ benefit\ of\ \$25|polonaise\ ticket\ benefit\ of\ \$200|monthly\ free\ polonaise\ ticket\ benefits|free\ monthly\ polonaise\ ticket\ benefit\ program|with\ polonaise\ ticket\ benefits|with\ the\ polonaise\ ticket\ benefit|with\ the\ polonaise\ ticket\ benefits|our\ polonaise\ ticket\ benefit\ for\ staff|our\ polonaise\ ticket\ benefits\ for\ staff|our\ polonaise\ ticket\ benefit\ for\ employees|our\ polonaise\ ticket\ benefit\ for\ team|your\ polonaise\ ticket\ benefit\ for\ staff|polonaise\ ticket\ benefits\ provided|polonaise\ ticket\ benefit\ provided\ for\ staff|weekly\ polonaise\ ticket\ benefit\ program|weekly\ polonaise\ ticket\ benefits\ program|weekly\ polonaise\ ticket\ benefit\ plan|daily\ polonaise\ ticket\ benefit\ program|polonaise\ ticket\ benefit\ for\ part\-timers|polonaise\ ticket\ benefits\ for\ part\-timers|polonaise\ ticket\ benefit\ for\ part\-time\ staff|polonaise\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ polonaise\ ticket\ benefit|complimentary\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ for\ vendors|polonaise\ ticket\ benefits\ for\ vendors|polonaise\ ticket\ benefit\ onsite|polonaise\ ticket\ benefits\ onsite|polonaise\ ticket\ benefit\ on\-site|polonaise\ ticket\ benefit\ for\ seasonal\ staff|polonaise\ ticket\ benefits\ for\ seasonal\ staff|polonaise\ ticket\ benefit\ for\ temporary\ staff|polonaise\ ticket\ benefits\ for\ temporary\ staff|polonaise\ ticket\ benefit\ for\ contract\ staff|polonaise\ ticket\ benefits\ for\ contract\ staff|polonaise\ ticket\ benefits\ for\ on\-site\ staff|polonaise\ ticket\ benefits\ for\ on\-site\ employees|polonaise\ ticket\ benefits\ for\ hybrid\ staff|polonaise\ ticket\ benefits\ for\ hybrid\ employees|polonaise\ ticket\ benefit\ for\ hybrid\ team|polonaise\ ticket\ benefits\ for\ hybrid\ team|polonaise\ ticket\ benefits\ for\ remote\ workers|polonaise\ ticket\ benefit\ for\ on\-site\ team|polonaise\ ticket\ benefits\ for\ on\-site\ team|polonaise\ ticket\ benefit\ for\ on\-site\ workers|polonaise\ ticket\ benefits\ for\ on\-site\ workers|polonaise\ ticket\ benefit\ included\ for\ everyone|polonaise\ ticket\ benefits\ included\ for\ everyone|polonaise\ ticket\ benefit\ \(free\)|polonaise\ ticket\ benefits\ \(free\)|polonaise\ ticket\ benefit\ for\ seasonal\ employees|polonaise\ ticket\ benefit\ for\ temporary\ employees|seasonal\ polonaise\ ticket\ benefit|temporary\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ for\ seasonal\ workers|polonaise\ ticket\ benefits\ for\ seasonal\ workers|polonaise\ ticket\ benefit\ for\ contract\ workers|polonaise\ ticket\ benefits\ for\ contract\ workers|polonaise\ ticket\ benefit\ for\ hybrid\ workers|polonaise\ ticket\ benefits\ for\ hybrid\ workers|polonaise\ ticket\ benefits\ for\ all\ workers|polonaise\ ticket\ benefit\ options|polonaise\ ticket\ benefits\ options|polonaise\ ticket\ benefit\ option|polonaise\ ticket\ benefit\ for\ volunteers|polonaise\ ticket\ benefits\ for\ volunteers|polonaise\ ticket\ benefits\?|polonaise\ ticket\ benefits:|polonaise\ ticket\ benefits\.|polonaise\ ticket\ benefits!|polonaise\ ticket\ benefits\)|polonaise\ ticket\ benefit\ included\ for\ all|employees\ polonaise\ ticket\ benefit|employees\ polonaise\ ticket\ benefits|a\ polonaise\ ticket\ benefit\ for\ employees|a\ polonaise\ ticket\ benefit\ for\ staff|the\ polonaise\ ticket\ benefit\ for\ employees|the\ polonaise\ ticket\ benefit\ for\ staff|polonaise\ ticket\ benefit\ for\ the\ whole\ team|polonaise\ ticket\ benefits\ for\ the\ whole\ team|polonaise\ ticket\ benefit\ for\ everybody|polonaise\ ticket\ benefits\ for\ everybody|paid\ polonaise\ ticket\ benefit|paid\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ reimbursement|polonaise\ ticket\ benefits\ reimbursement|polonaise\ ticket\ benefit\ for\ new\ staff|polonaise\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ polonaise\ ticket\ benefit|includes\ generous\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ for\ new\ employees|polonaise\ ticket\ benefits\ for\ new\ employees|polonaise\ ticket\ benefit\ for\ all|polonaise\ ticket\ benefits\ for\ all|polonaise\ ticket\ benefit\ for\ the\ staff|polonaise\ ticket\ benefits\ for\ the\ staff|polonaise\ ticket\ benefit\ for\ the\ employees|polonaise\ ticket\ benefits\ for\ the\ employees|polonaise\ ticket\ benefit\ for\ people|polonaise\ ticket\ benefits\ for\ people|polonaise\ ticket\ benefit\ for\ the\ office|polonaise\ ticket\ benefits\ for\ the\ office|offers\ polonaise\ ticket\ benefit|offers\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ at\ no\ cost|polonaise\ ticket\ benefits\ at\ no\ cost|polonaise\ ticket\ benefit\ annually|polonaise\ ticket\ benefits\ annually|polonaise\ ticket\ benefit\ yearly|polonaise\ ticket\ benefits\ yearly|polonaise\ ticket\ benefit\ for\ staff\ members|polonaise\ ticket\ benefits\ for\ staff\ members|polonaise\ ticket\ benefit\ of\ \$75|polonaise\ ticket\ benefit\ of\ \$150|polonaise\ ticket\ benefit\ of\ \$1000|yearly\ polonaise\ ticket\ benefit|yearly\ polonaise\ ticket\ benefits|we\ offer\ a\ polonaise\ ticket\ benefit|we\ offer\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ applies|polonaise\ ticket\ benefits\ apply|polonaise\ ticket\ benefit\ eligibility|polonaise\ ticket\ benefits\ eligibility|polonaise\ ticket\ benefit\ for\ freelancers|polonaise\ ticket\ benefits\ for\ freelancers|polonaise\ ticket\ benefit\ for\ gig\ workers|polonaise\ ticket\ benefit\ for\ shift\ workers|polonaise\ ticket\ benefit\ for\ night\ staff|polonaise\ ticket\ benefit\ for\ weekend\ staff|polonaise\ ticket\ benefit\ for\ hourly\ staff|polonaise\ ticket\ benefit\ for\ managers|polonaise\ ticket\ benefit\ for\ directors|polonaise\ ticket\ benefit\ for\ drivers|polonaise\ ticket\ benefit\ for\ nurses|polonaise\ ticket\ benefit\ for\ trainees|polonaise\ ticket\ benefit\ for\ part\-time\ workers|polonaise\ ticket\ benefits\ for\ part\-time\ workers|polonaise\ ticket\ benefit\ for\ full\-time\ workers|polonaise\ ticket\ benefits\ for\ full\-time\ workers|polonaise\ ticket\ benefit\ for\ our\ contractors|polonaise\ ticket\ benefits\ for\ our\ contractors|polonaise\ ticket\ benefit\ of\ \$250|polonaise\ ticket\ benefit\ of\ \$300|polonaise\ ticket\ benefit\ worth\ \$100|polonaise\ ticket\ benefit\ worth\ \$500|polonaise\ ticket\ benefit\ up\ to\ \$100|polonaise\ ticket\ benefits\ up\ to\ \$100|polonaise\ ticket\ benefit\ \(monthly\)|polonaise\ ticket\ benefits\ \(monthly\)|polonaise\ ticket\ benefit\ \(remote\)|polonaise\ ticket\ benefit\ \(for\ employees\)|polonaise\ ticket\ benefit\ subsidy|polonaise\ ticket\ benefit\ discount|polonaise\ ticket\ benefit\ voucher|subsidized\ polonaise\ ticket\ benefit|subsidized\ polonaise\ ticket\ benefits|company\ polonaise\ ticket\ benefit|company\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ –\ program|polonaise\ ticket\ benefit\ –\ included|polonaise\ ticket\ benefit!!|polonaise\ ticket\ benefits!!|polonaise\ ticket\ benefit!\?|polonaise\ ticket\ benefit\ for\ students|polonaise\ ticket\ benefits\ for\ students|polonaise\ ticket\ benefit\ for\ learners|polonaise\ ticket\ benefits\ for\ learners|polonaise\ ticket\ benefit\ for\ pupils|polonaise\ ticket\ benefit\ for\ teachers|polonaise\ ticket\ benefit\ for\ parents|polonaise\ ticket\ benefit\ for\ graduates|polonaise\ ticket\ benefit\ for\ alumni|polonaise\ ticket\ benefit\ for\ a\ student|student\ polonaise\ ticket\ benefit|student\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ credit|polonaise\ ticket\ benefits\ credit|polonaise\ ticket\ benefit\ credits|polonaise\ ticket\ benefit\ worth\ \$250|polonaise\ ticket\ benefits\ worth\ \$250|polonaise\ ticket\ benefit\ worth\ \$50|polonaise\ ticket\ benefit\ worth\ \$200|polonaise\ ticket\ benefit\ worth\ \$75|polonaise\ ticket\ benefit\ worth\ \$150|polonaise\ ticket\ benefit\ of\ \$500|polonaise\ ticket\ benefits\ of\ \$500|polonaise\ ticket\ benefit\ up\ to\ \$250|polonaise\ ticket\ benefits\ up\ to\ \$250|polonaise\ ticket\ benefit\ allowance|polonaise\ ticket\ benefits\ allowance|polonaise\ ticket\ benefit\ cashback|polonaise\ ticket\ benefit\ rebate|polonaise\ ticket\ benefit\ refund|polonaise\ ticket\ benefit\-programs|polonaise\ ticket\ benefits\-programs|polonaise\ ticket\ benefit\-plans|polonaise\ ticket\ benefit\-packages|polonaise\ ticket\ benefit–program|polonaise\ ticket\ benefit–programs|polonaise\ ticket\ benefit–plan|polonaise\ ticket\ benefit–plans|polonaise\ ticket\ benefit–package|polonaise\ ticket\ benefit–packages|polonaise\ ticket\ benefits–program|polonaise\ ticket\ benefits–programs|polonaise\ ticket\ benefit—program|polonaise\ ticket\ benefit—programs|polonaise\ ticket\ benefit—plan|polonaise\ ticket\ benefit—package|polonaise\ ticket\ benefit\ \(staff\)|polonaise\ ticket\ benefits\ \(staff\)|polonaise\ ticket\ benefit\ \(employees\)|polonaise\ ticket\ benefit\ \(team\)|polonaise\ ticket\ benefit\ \(all\ staff\)|polonaise\ ticket\ benefit\ \(everyone\)|polonaise\ ticket\ benefit\ \(for\ staff\)|no\ polonaise\ ticket\ benefit|no\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ policy|polonaise\ ticket\ benefits\ policy|polonaise\ ticket\ benefit\ policies|polonaise\ ticket\ benefits–plan|polonaise\ ticket\ benefits–plans|polonaise\ ticket\ benefits–package|polonaise\ ticket\ benefits–packages|polonaise\ ticket\ benefits—program|polonaise\ ticket\ benefits—programs|polonaise\ ticket\ benefits—plan|polonaise\ ticket\ benefits—plans|polonaise\ ticket\ benefits—package|polonaise\ ticket\ benefits—packages|polonaise\ ticket\ benefit—plans|polonaise\ ticket\ benefit—packages|polonaise\ ticket\ benefit\-perk|polonaise\ ticket\ benefit\-perks|polonaise\ ticket\ benefits\-perk|polonaise\ ticket\ benefit\-scheme|polonaise\ ticket\ benefit\-schemes|polonaise\ ticket\ benefit\-option|polonaise\ ticket\ benefit\-options|polonaise\ ticket\ benefit\-policy|polonaise\ ticket\ benefit\-policies|polonaise\ ticket\ benefit\-entitlement|polonaise\ ticket\ benefit\-reimbursement|polonaise\ ticket\ benefit\-stipend|polonaise\ ticket\ benefit\-allowance|a\ polonaise\ ticket\ benefit\ plan|a\ polonaise\ ticket\ benefit\ plans|a\ polonaise\ ticket\ benefit\ package|a\ polonaise\ ticket\ benefit\ packages|a\ polonaise\ ticket\ benefits\ plan|a\ polonaise\ ticket\ benefits\ package|a\ polonaise\ ticket\ benefit\ perk|a\ polonaise\ ticket\ benefit\ scheme|a\ polonaise\ ticket\ benefit\ policy|the\ polonaise\ ticket\ benefit\ plan|the\ polonaise\ ticket\ benefit\ package|the\ polonaise\ ticket\ benefits\ plan|the\ polonaise\ ticket\ benefits\ package|the\ polonaise\ ticket\ benefit\ perk|the\ polonaise\ ticket\ benefit\ scheme|polonaise\ ticket\ benefit\ today|polonaise\ ticket\ benefits\ today|polonaise\ ticket\ benefit\ now|polonaise\ ticket\ benefits\ now|polonaise\ ticket\ benefit\ plan\ today|polonaise\ ticket\ benefit\ program\ today|polonaise\ ticket\ benefit\ of\ \$400|polonaise\ ticket\ benefits\ of\ \$400|polonaise\ ticket\ benefit\ worth\ \$400|polonaise\ ticket\ benefits\ worth\ \$400|polonaise\ ticket\ benefit\ up\ to\ \$400|polonaise\ ticket\ benefits\ up\ to\ \$400|polonaise\ ticket\ benefit\ of\ \$600|polonaise\ ticket\ benefits\ of\ \$600|polonaise\ ticket\ benefit\ worth\ \$600|polonaise\ ticket\ benefits\ worth\ \$600|polonaise\ ticket\ benefit\ up\ to\ \$600|polonaise\ ticket\ benefits\ up\ to\ \$600|polonaise\ ticket\ benefit\ of\ \$800|polonaise\ ticket\ benefits\ of\ \$800|polonaise\ ticket\ benefit\ worth\ \$800|polonaise\ ticket\ benefits\ worth\ \$800|polonaise\ ticket\ benefit\ up\ to\ \$800|polonaise\ ticket\ benefits\ up\ to\ \$800|polonaise\ ticket\ benefit\ for\ dads|polonaise\ ticket\ benefits\ for\ dads|polonaise\ ticket\ benefit\ for\ fathers|polonaise\ ticket\ benefits\ for\ fathers|polonaise\ ticket\ benefits\ for\ parents|polonaise\ ticket\ benefit\ for\ crew|polonaise\ ticket\ benefits\ for\ crew|polonaise\ ticket\ benefit\ for\ aides|polonaise\ ticket\ benefits\ for\ aides|polonaise\ ticket\ benefit\ for\ temps|polonaise\ ticket\ benefits\ for\ temps|polonaise\ ticket\ benefit\ for\ helpers|polonaise\ ticket\ benefits\ for\ helpers|polonaise\ ticket\ benefit\ for\ apprentices|polonaise\ ticket\ benefits\ for\ apprentices|polonaise\ ticket\ benefit\ for\ applicants|polonaise\ ticket\ benefits\ for\ applicants|polonaise\ ticket\ benefit\ for\ candidates|polonaise\ ticket\ benefits\ for\ candidates|polonaise\ ticket\ benefit\ for\ executives|polonaise\ ticket\ benefits\ for\ executives|polonaise\ ticket\ benefit\ bonus|polonaise\ ticket\ benefits\ bonus|polonaise\ ticket\ benefit\ grant|polonaise\ ticket\ benefits\ grant|polonaise\ ticket\ benefit\ points|polonaise\ ticket\ benefits\ points|polonaise\ ticket\ benefit\ reward|polonaise\ ticket\ benefits\ reward|polonaise\ ticket\ benefit\ coverage|polonaise\ ticket\ benefits\ coverage|polonaise\ ticket\ benefit\ fund|polonaise\ ticket\ benefits\ fund|polonaise\ ticket\ benefit\ support|polonaise\ ticket\ benefits\ support|additional\ polonaise\ ticket\ benefit|additional\ polonaise\ ticket\ benefits|extra\ polonaise\ ticket\ benefit|extra\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ \$400|polonaise\ ticket\ benefits\ \$400|polonaise\ ticket\ benefit\ \$600|polonaise\ ticket\ benefits\ \$600|polonaise\ ticket\ benefit\ \$800|polonaise\ ticket\ benefits\ \$800|polonaise\ ticket\ benefit\ \$900|polonaise\ ticket\ benefits\ \$900|polonaise\ ticket\ benefit\ of\ \$900|polonaise\ ticket\ benefits\ of\ \$900|polonaise\ ticket\ benefit\ worth\ \$900|polonaise\ ticket\ benefits\ worth\ \$900|polonaise\ ticket\ benefit\ up\ to\ \$900|polonaise\ ticket\ benefits\ up\ to\ \$900|polonaise\ ticket\ benefit\ for\ moms|polonaise\ ticket\ benefits\ for\ moms|polonaise\ ticket\ benefit\ for\ mothers|polonaise\ ticket\ benefits\ for\ mothers|polonaise\ ticket\ benefit\ for\ kids|polonaise\ ticket\ benefits\ for\ kids|polonaise\ ticket\ benefit\ for\ children|polonaise\ ticket\ benefits\ for\ children|polonaise\ ticket\ benefit\ for\ seniors|polonaise\ ticket\ benefits\ for\ seniors|polonaise\ ticket\ benefit\ for\ retirees|polonaise\ ticket\ benefits\ for\ retirees|polonaise\ ticket\ benefit\ for\ veterans|polonaise\ ticket\ benefits\ for\ veterans|polonaise\ ticket\ benefit\ for\ spouses|polonaise\ ticket\ benefits\ for\ spouses|polonaise\ ticket\ benefit\ for\ partners|polonaise\ ticket\ benefits\ for\ partners|polonaise\ ticket\ benefit\ for\ families|polonaise\ ticket\ benefits\ for\ families|polonaise\ ticket\ benefit\ for\ dependents|polonaise\ ticket\ benefits\ for\ dependents|polonaise\ ticket\ benefit\ card|polonaise\ ticket\ benefits\ card|polonaise\ ticket\ benefit\ pass|polonaise\ ticket\ benefits\ pass|polonaise\ ticket\ benefit\ access|polonaise\ ticket\ benefits\ access|polonaise\ ticket\ benefit\ entry|polonaise\ ticket\ benefits\ entry|polonaise\ ticket\ benefit\ \$1000|polonaise\ ticket\ benefits\ \$1000|polonaise\ ticket\ benefit\ worth\ \$1000|polonaise\ ticket\ benefits\ worth\ \$1000|polonaise\ ticket\ benefit\ up\ to\ \$1000|polonaise\ ticket\ benefits\ up\ to\ \$1000|polonaise\ ticket\ benefit\ \$125|polonaise\ ticket\ benefits\ \$125|polonaise\ ticket\ benefit\ \$175|polonaise\ ticket\ benefits\ \$175|polonaise\ ticket\ benefit\ for\ grandparents|polonaise\ ticket\ benefits\ for\ grandparents|polonaise\ ticket\ benefit\ for\ toddlers|polonaise\ ticket\ benefits\ for\ toddlers|polonaise\ ticket\ benefit\ for\ infants|polonaise\ ticket\ benefits\ for\ infants|polonaise\ ticket\ benefit\ for\ babies|polonaise\ ticket\ benefits\ for\ babies|polonaise\ ticket\ benefit\ for\ teens|polonaise\ ticket\ benefits\ for\ teens|polonaise\ ticket\ benefit\ for\ teenagers|polonaise\ ticket\ benefits\ for\ teenagers|polonaise\ ticket\ benefit\ for\ adults|polonaise\ ticket\ benefits\ for\ adults|polonaise\ ticket\ benefit\ for\ women|polonaise\ ticket\ benefits\ for\ women|polonaise\ ticket\ benefit\ for\ men|polonaise\ ticket\ benefits\ for\ men|polonaise\ ticket\ benefit\ for\ girls|polonaise\ ticket\ benefits\ for\ girls|polonaise\ ticket\ benefit\ for\ boys|polonaise\ ticket\ benefits\ for\ boys|polonaise\ ticket\ benefit\ ticket|polonaise\ ticket\ benefits\ ticket|polonaise\ ticket\ benefits\ voucher|polonaise\ ticket\ benefit\ membership|polonaise\ ticket\ benefits\ membership|polonaise\ ticket\ benefit\ subscription|polonaise\ ticket\ benefits\ subscription|polonaise\ ticket\ benefit\ \$1500|polonaise\ ticket\ benefits\ \$1500|polonaise\ ticket\ benefit\ worth\ \$1500|polonaise\ ticket\ benefits\ worth\ \$1500|polonaise\ ticket\ benefit\ up\ to\ \$1500|polonaise\ ticket\ benefits\ up\ to\ \$1500|polonaise\ ticket\ benefit\ \$225|polonaise\ ticket\ benefits\ \$225|polonaise\ ticket\ benefit\ \$275|polonaise\ ticket\ benefits\ \$275|polonaise\ ticket\ benefit\ is\ included|polonaise\ ticket\ benefits\ are\ included|polonaise\ ticket\ benefit\ is\ provided|polonaise\ ticket\ benefits\ are\ provided|polonaise\ ticket\ benefit\ \-\ included|polonaise\ ticket\ benefits\ \-\ included|polonaise\ ticket\ benefit\ \-\ provided|polonaise\ ticket\ benefits\ \-\ provided|a\ monthly\ polonaise\ ticket\ benefit|a\ monthly\ polonaise\ ticket\ benefits|the\ monthly\ polonaise\ ticket\ benefit|polonaise\ ticket\ benefit\ per\ month|polonaise\ ticket\ benefits\ per\ month|polonaise\ ticket\ benefit\ per\ year|polonaise\ ticket\ benefits\ per\ year|polonaise\ ticket\ benefit\ \(worth\ \$100\)|polonaise\ ticket\ benefits\ \(worth\ \$100\)|polonaise\ ticket\ benefit\ \&\ more|polonaise\ ticket\ benefits\ \&\ more|polonaise\ ticket\ benefit\ from\ day\ one|polonaise\ ticket\ benefits\ from\ day\ one|polonaise\ ticket\ benefit\ for\ every\ employee|polonaise\ ticket\ benefits\ for\ every\ employee|polonaise\ ticket\ benefit\ for\ each\ employee|polonaise\ ticket\ benefits\ for\ each\ employee|polonaise\ ticket\ benefit\ for\ every\ worker|polonaise\ ticket\ benefits\ for\ every\ worker|polonaise\ ticket\ benefit\ for\ each\ worker|polonaise\ ticket\ benefits\ for\ each\ worker|polonaise\ ticket\ benefit\ for\ employee|polonaise\ ticket\ benefits\ for\ employee|polonaise\ ticket\ benefit\ for\ worker|polonaise\ ticket\ benefits\ for\ worker|polonaise\ ticket\ benefit\ for\ all\ the\ staff|polonaise\ ticket\ benefits\ for\ all\ the\ staff|polonaise\ ticket\ benefit\ for\ all\ the\ employees|polonaise\ ticket\ benefits\ for\ all\ the\ employees|polonaise\ ticket\ benefit\ perks|polonaise\ ticket\ benefits\ perks|polonaise\ ticket\ benefit\ weekly|polonaise\ ticket\ benefits\ weekly|polonaise\ ticket\ benefit\ \$700|polonaise\ ticket\ benefits\ \$700|polonaise\ ticket\ benefit\ \$500|polonaise\ ticket\ benefits\ \$500|polonaise\ ticket\ benefit\ worth\ \$950|polonaise\ ticket\ benefits\ worth\ \$950|polonaise\ ticket\ benefit\ worth\ \$700|polonaise\ ticket\ benefits\ worth\ \$700|polonaise\ ticket\ benefit\ up\ to\ \$700|polonaise\ ticket\ benefits\ up\ to\ \$700|polonaise\ ticket\ benefit\ for\ sons|polonaise\ ticket\ benefits\ for\ sons|polonaise\ ticket\ benefit\ for\ daughters|polonaise\ ticket\ benefits\ for\ daughters|polonaise\ ticket\ benefit\ for\ siblings|polonaise\ ticket\ benefits\ for\ siblings|polonaise\ ticket\ benefit\ for\ brothers|polonaise\ ticket\ benefits\ for\ brothers|polonaise\ ticket\ benefit\ for\ sisters|polonaise\ ticket\ benefits\ for\ sisters|polonaise\ ticket\ benefit\ for\ husbands|polonaise\ ticket\ benefits\ for\ husbands|polonaise\ ticket\ benefit\ for\ wives|polonaise\ ticket\ benefits\ for\ wives|polonaise\ ticket\ benefit\ for\ grandchildren|polonaise\ ticket\ benefits\ for\ grandchildren|polonaise\ ticket\ benefit\ for\ nieces|polonaise\ ticket\ benefits\ for\ nieces|polonaise\ ticket\ benefit\ for\ nephews|polonaise\ ticket\ benefits\ for\ nephews|polonaise\ ticket\ benefit\ for\ uncles|polonaise\ ticket\ benefits\ for\ uncles|polonaise\ ticket\ benefit\ for\ aunts|polonaise\ ticket\ benefits\ for\ aunts|polonaise\ ticket\ benefit\ for\ cousins|polonaise\ ticket\ benefits\ for\ cousins|polonaise\ ticket\ benefit\ wallet|polonaise\ ticket\ benefits\ wallet|polonaise\ ticket\ benefit\ gift|polonaise\ ticket\ benefits\ gift|polonaise\ ticket\ benefit\ coupon|polonaise\ ticket\ benefits\ coupon|polonaise\ ticket\ benefit\ deal|polonaise\ ticket\ benefits\ deal|polonaise\ ticket\ benefit\ credit\ card|polonaise\ ticket\ benefits\ credit\ card|polonaise\ ticket\ benefit\ gift\ card|polonaise\ ticket\ benefits\ gift\ card|polonaise\ ticket\ benefit\ \$2000|polonaise\ ticket\ benefits\ \$2000|polonaise\ ticket\ benefit\ worth\ \$2000|polonaise\ ticket\ benefits\ worth\ \$2000|polonaise\ ticket\ benefit\ up\ to\ \$2000|polonaise\ ticket\ benefits\ up\ to\ \$2000|polonaise\ ticket\ benefit\ \$325|polonaise\ ticket\ benefits\ \$325|polonaise\ ticket\ benefit\ \$375|polonaise\ ticket\ benefits\ \$375|polonaise\ ticket\ benefit…|polonaise\ ticket\ benefits…|polonaise\ ticket\ benefit\ …|polonaise\ ticket\ benefits\ …|polonaise\ ticket\ benefit\-|polonaise\ ticket\ benefits\-|polonaise\ ticket\ benefit\ \-|polonaise\ ticket\ benefits\ \-|polonaise\ ticket\ benefit–|polonaise\ ticket\ benefits–|polonaise\ ticket\ benefit—|polonaise\ ticket\ benefits—|polonaise\ ticket\ benefit\ wallet\ for\ employees|polonaise\ ticket\ benefits\ wallet\ for\ employees|polonaise\ ticket\ benefit\ wallet\ for\ staff|polonaise\ ticket\ benefits\ wallet\ for\ staff|polonaise\ ticket\ benefit\ for\ in\-laws|polonaise\ ticket\ benefits\ for\ in\-laws|polonaise\ ticket\ benefit\ for\ stepchildren|polonaise\ ticket\ benefits\ for\ stepchildren|polonaise\ ticket\ benefit\ for\ stepkids|polonaise\ ticket\ benefits\ for\ stepkids|polonaise\ ticket\ benefit\ for\ foster\ children|polonaise\ ticket\ benefits\ for\ foster\ children|polonaise\ ticket\ benefit\ for\ adopted\ children|polonaise\ ticket\ benefits\ for\ adopted\ children|polonaise\ ticket\ benefit\ for\ godchildren|polonaise\ ticket\ benefits\ for\ godchildren|polonaise\ ticket\ benefit\ for\ grandsons|polonaise\ ticket\ benefits\ for\ grandsons|polonaise\ ticket\ benefit\ for\ granddaughters|polonaise\ ticket\ benefits\ for\ granddaughters|polonaise\ ticket\ benefit\ for\ great\-grandchildren|polonaise\ ticket\ benefits\ for\ great\-grandchildren|polonaise\ ticket\ benefit\ for\ parents\-in\-law|polonaise\ ticket\ benefits\ for\ parents\-in\-law|polonaise\ ticket\ benefit\ for\ mothers\-in\-law|polonaise\ ticket\ benefits\ for\ mothers\-in\-law|polonaise\ ticket\ benefit\ for\ fathers\-in\-law|polonaise\ ticket\ benefits\ for\ fathers\-in\-law|polonaise\ ticket\ benefit\ for\ sisters\-in\-law|polonaise\ ticket\ benefits\ for\ sisters\-in\-law|polonaise\ ticket\ benefit\ for\ brothers\-in\-law|polonaise\ ticket\ benefits\ for\ brothers\-in\-law|polonaise\ ticket\ benefit\ check|polonaise\ ticket\ benefits\ check|polonaise\ ticket\ benefit\ payout|polonaise\ ticket\ benefits\ payout|polonaise\ ticket\ benefit\ app|polonaise\ ticket\ benefits\ app|polonaise\ ticket\ benefit\ portal|polonaise\ ticket\ benefits\ portal|polonaise\ ticket\ benefit\ account|polonaise\ ticket\ benefits\ account|polonaise\ ticket\ benefit\ balance|polonaise\ ticket\ benefits\ balance|polonaise\ ticket\ benefit\ \$2500|polonaise\ ticket\ benefits\ \$2500|polonaise\ ticket\ benefit\ worth\ \$2500|polonaise\ ticket\ benefits\ worth\ \$2500|polonaise\ ticket\ benefit\ up\ to\ \$2500|polonaise\ ticket\ benefits\ up\ to\ \$2500|polonaise\ ticket\ benefit\ \$100|polonaise\ ticket\ benefits\ \$100|polonaise\ ticket\ benefit\ \$425|polonaise\ ticket\ benefits\ \$425|polonaise\ ticket\ benefit\ \$475|polonaise\ ticket\ benefits\ \$475|polonaise\ ticket\ benefit\ each\ month|polonaise\ ticket\ benefits\ each\ month|polonaise\ ticket\ benefit\ every\ month|polonaise\ ticket\ benefits\ every\ month|polonaise\ ticket\ benefit\ each\ year|polonaise\ ticket\ benefits\ each\ year|polonaise\ ticket\ benefit\ every\ year|polonaise\ ticket\ benefits\ every\ year|polonaise\ ticket\ benefit\ each\ week|polonaise\ ticket\ benefits\ each\ week|polonaise\ ticket\ benefit\ every\ week|polonaise\ ticket\ benefits\ every\ week|polonaise\ ticket\ benefit\ each\ day|polonaise\ ticket\ benefits\ each\ day|polonaise\ ticket\ benefit\ every\ day|polonaise\ ticket\ benefits\ every\ day|polonaise\ ticket\ benefit\ per\ week|polonaise\ ticket\ benefits\ per\ week|polonaise\ ticket\ benefit\ per\ day|polonaise\ ticket\ benefits\ per\ day|polonaise\ ticket\ benefit;|polonaise\ ticket\ benefits;|polonaise\ ticket\ benefit,|polonaise\ ticket\ benefits,|polonaise\ ticket\ benefit\ check\ for\ employees|polonaise\ ticket\ benefits\ check\ for\ employees|polonaise\ ticket\ benefit\ account\ for\ staff|polonaise\ ticket\ benefits\ account\ for\ staff|free\ polonaise\ ticket\ benefits\ for\ all\ staff|free\ polonaise\ ticket\ benefit\ for\ all\ employees|free\ polonaise\ ticket\ benefits\ for\ all\ employees|free\ polonaise\ ticket\ benefits\ for\ team|free\ polonaise\ ticket\ benefit\ for\ volunteers|free\ polonaise\ ticket\ benefits\ for\ volunteers|free\ polonaise\ ticket\ benefit\ for\ workers|free\ polonaise\ ticket\ benefits\ for\ workers|free\ polonaise\ ticket\ benefit\ for\ everyone|free\ polonaise\ ticket\ benefits\ for\ everyone|free\ polonaise\ ticket\ benefit\ for\ team\ members|free\ polonaise\ ticket\ benefits\ for\ team\ members|free\ polonaise\ ticket\ benefit\ for\ colleagues|free\ polonaise\ ticket\ benefits\ for\ colleagues|includes\ polonaise\ ticket\ benefit\ for\ staff|includes\ polonaise\ ticket\ benefits\ for\ staff|includes\ polonaise\ ticket\ benefit\ for\ employees|includes\ polonaise\ ticket\ benefits\ for\ employees|includes\ polonaise\ ticket\ benefit\ for\ all\ staff|includes\ polonaise\ ticket\ benefits\ for\ all\ staff|includes\ polonaise\ ticket\ benefit\ for\ all\ employees|includes\ polonaise\ ticket\ benefits\ for\ all\ employees|includes\ polonaise\ ticket\ benefit\ for\ team|includes\ polonaise\ ticket\ benefits\ for\ team|includes\ polonaise\ ticket\ benefit\ for\ volunteers|includes\ polonaise\ ticket\ benefits\ for\ volunteers|includes\ polonaise\ ticket\ benefit\ for\ workers|includes\ polonaise\ ticket\ benefits\ for\ workers|includes\ polonaise\ ticket\ benefit\ for\ everyone|includes\ polonaise\ ticket\ benefits\ for\ everyone|includes\ polonaise\ ticket\ benefit\ for\ team\ members|includes\ polonaise\ ticket\ benefits\ for\ team\ members|includes\ polonaise\ ticket\ benefit\ for\ colleagues|includes\ polonaise\ ticket\ benefits\ for\ colleagues|with\ polonaise\ ticket\ benefit\ for\ staff|with\ polonaise\ ticket\ benefits\ for\ staff|with\ polonaise\ ticket\ benefit\ for\ employees|with\ polonaise\ ticket\ benefits\ for\ employees|with\ polonaise\ ticket\ benefit\ for\ all\ staff|with\ polonaise\ ticket\ benefits\ for\ all\ staff|with\ polonaise\ ticket\ benefit\ for\ all\ employees|with\ polonaise\ ticket\ benefits\ for\ all\ employees|with\ polonaise\ ticket\ benefit\ for\ team|with\ polonaise\ ticket\ benefits\ for\ team|with\ polonaise\ ticket\ benefit\ for\ volunteers|with\ polonaise\ ticket\ benefits\ for\ volunteers|with\ polonaise\ ticket\ benefit\ for\ workers|with\ polonaise\ ticket\ benefits\ for\ workers|with\ polonaise\ ticket\ benefit\ for\ everyone|with\ polonaise\ ticket\ benefits\ for\ everyone|with\ polonaise\ ticket\ benefit\ for\ team\ members|with\ polonaise\ ticket\ benefits\ for\ team\ members|with\ polonaise\ ticket\ benefit\ for\ colleagues|with\ polonaise\ ticket\ benefits\ for\ colleagues|our\ polonaise\ ticket\ benefits\ for\ employees|our\ polonaise\ ticket\ benefit\ for\ all\ staff|our\ polonaise\ ticket\ benefits\ for\ all\ staff|our\ polonaise\ ticket\ benefit\ for\ all\ employees|our\ polonaise\ ticket\ benefits\ for\ all\ employees|our\ polonaise\ ticket\ benefits\ for\ team|our\ polonaise\ ticket\ benefit\ for\ volunteers|our\ polonaise\ ticket\ benefits\ for\ volunteers|our\ polonaise\ ticket\ benefit\ for\ workers|our\ polonaise\ ticket\ benefits\ for\ workers|our\ polonaise\ ticket\ benefit\ for\ everyone|our\ polonaise\ ticket\ benefits\ for\ everyone|our\ polonaise\ ticket\ benefit\ for\ team\ members|our\ polonaise\ ticket\ benefits\ for\ team\ members|our\ polonaise\ ticket\ benefit\ for\ colleagues|our\ polonaise\ ticket\ benefits\ for\ colleagues|your\ polonaise\ ticket\ benefits\ for\ staff|your\ polonaise\ ticket\ benefit\ for\ employees|your\ polonaise\ ticket\ benefits\ for\ employees|your\ polonaise\ ticket\ benefit\ for\ all\ staff|your\ polonaise\ ticket\ benefits\ for\ all\ staff|your\ polonaise\ ticket\ benefit\ for\ all\ employees|your\ polonaise\ ticket\ benefits\ for\ all\ employees|your\ polonaise\ ticket\ benefit\ for\ team|your\ polonaise\ ticket\ benefits\ for\ team|your\ polonaise\ ticket\ benefit\ for\ volunteers|your\ polonaise\ ticket\ benefits\ for\ volunteers|your\ polonaise\ ticket\ benefit\ for\ workers|your\ polonaise\ ticket\ benefits\ for\ workers|your\ polonaise\ ticket\ benefit\ for\ everyone|your\ polonaise\ ticket\ benefits\ for\ everyone|your\ polonaise\ ticket\ benefit\ for\ team\ members|your\ polonaise\ ticket\ benefits\ for\ team\ members|your\ polonaise\ ticket\ benefit\ for\ colleagues|your\ polonaise\ ticket\ benefits\ for\ colleagues|polonaise\ ticket\ benefit\ for\ widows|polonaise\ ticket\ benefits\ for\ widows|polonaise\ ticket\ benefit\ for\ widowers|polonaise\ ticket\ benefits\ for\ widowers|polonaise\ ticket\ benefit\ for\ orphans|polonaise\ ticket\ benefits\ for\ orphans|polonaise\ ticket\ benefit\ for\ foster\ parents|polonaise\ ticket\ benefits\ for\ foster\ parents|polonaise\ ticket\ benefit\ for\ single\ parents|polonaise\ ticket\ benefits\ for\ single\ parents|polonaise\ ticket\ benefit\ for\ new\ parents|polonaise\ ticket\ benefits\ for\ new\ parents|polonaise\ ticket\ benefit\ for\ expecting\ mothers|polonaise\ ticket\ benefits\ for\ expecting\ mothers|polonaise\ ticket\ benefit\ for\ pregnant\ women|polonaise\ ticket\ benefits\ for\ pregnant\ women|polonaise\ ticket\ benefit\ helpline|polonaise\ ticket\ benefits\ helpline|polonaise\ ticket\ benefit\ hotline|polonaise\ ticket\ benefits\ hotline|polonaise\ ticket\ benefit\ center|polonaise\ ticket\ benefits\ center|polonaise\ ticket\ benefit\ centre|polonaise\ ticket\ benefits\ centre|polonaise\ ticket\ benefit\ office|polonaise\ ticket\ benefits\ office|polonaise\ ticket\ benefit\ desk|polonaise\ ticket\ benefits\ desk|polonaise\ ticket\ benefit\ line|polonaise\ ticket\ benefits\ line|polonaise\ ticket\ benefit\ \$3000|polonaise\ ticket\ benefits\ \$3000|polonaise\ ticket\ benefit\ worth\ \$3000|polonaise\ ticket\ benefits\ worth\ \$3000|polonaise\ ticket\ benefit\ up\ to\ \$3000|polonaise\ ticket\ benefits\ up\ to\ \$3000|polonaise\ ticket\ benefit\ \$525|polonaise\ ticket\ benefits\ \$525|polonaise\ ticket\ benefit\ \$575|polonaise\ ticket\ benefits\ \$575|polonaise\ ticket\ benefit\ twice\ a\ month|polonaise\ ticket\ benefits\ twice\ a\ month|polonaise\ ticket\ benefit\ twice\ a\ year|polonaise\ ticket\ benefits\ twice\ a\ year|polonaise\ ticket\ benefit\ once\ a\ month|polonaise\ ticket\ benefits\ once\ a\ month|polonaise\ ticket\ benefit\ once\ a\ year|polonaise\ ticket\ benefits\ once\ a\ year|polonaise\ ticket\ benefit\.\.|polonaise\ ticket\ benefits\.\.|free\ polonaise\-ticket\ benefit|free\ polonaise\-ticket\ benefits|includes\ polonaise\-ticket\ benefit|includes\ polonaise\-ticket\ benefits|with\ polonaise\-ticket\ benefit|with\ polonaise\-ticket\ benefits|our\ polonaise\-ticket\ benefit|our\ polonaise\-ticket\ benefits|your\ polonaise\-ticket\ benefit|your\ polonaise\-ticket\ benefits|a\ polonaise\-ticket\ benefits|the\ polonaise\-ticket\ benefit|monthly\ polonaise\-ticket\ benefit|monthly\ polonaise\-ticket\ benefits|annual\ polonaise\-ticket\ benefit|annual\ polonaise\-ticket\ benefits|generous\ polonaise\-ticket\ benefit|generous\ polonaise\-ticket\ benefits|paid\ polonaise\-ticket\ benefit|paid\ polonaise\-ticket\ benefits|polonaise\-ticket\ benefits\ for\ employees|polonaise\-ticket\ benefits\ for\ all\ staff|polonaise\-ticket\ benefits\ for\ all\ employees|polonaise\-ticket\ benefits\ for\ team|polonaise\-ticket\ benefit\ for\ volunteers|polonaise\-ticket\ benefits\ for\ volunteers|polonaise\-ticket\ benefit\ for\ workers|polonaise\-ticket\ benefits\ for\ workers|polonaise\-ticket\ benefit\ for\ everyone|polonaise\-ticket\ benefits\ for\ everyone|polonaise\-ticket\ benefit\ for\ team\ members|polonaise\-ticket\ benefits\ for\ team\ members|polonaise\-ticket\ benefit\ for\ colleagues|polonaise\-ticket\ benefits\ for\ colleagues|polonaise\-ticket\ benefit\ for\ contractors|polonaise\-ticket\ benefits\ for\ contractors|polonaise\-ticket\ benefit\ for\ interns|polonaise\-ticket\ benefits\ for\ interns|polonaise\-ticket\ benefit\ package|polonaise\-ticket\ benefits\ package|polonaise\-ticket\ benefit\ scheme|polonaise\-ticket\ benefits\ scheme|polonaise\-ticket\ benefit\ policy|polonaise\-ticket\ benefits\ policy|polonaise\-ticket\ benefit\ perk|polonaise\-ticket\ benefits\ perk|polonaise\-ticket\ benefit\ options|polonaise\-ticket\ benefits\ options|polonaise\ ticket\ benefit\ \$3500|polonaise\ ticket\ benefits\ \$3500|polonaise\ ticket\ benefit\ worth\ \$3500|polonaise\ ticket\ benefits\ worth\ \$3500|polonaise\ ticket\ benefit\ up\ to\ \$3500|polonaise\ ticket\ benefits\ up\ to\ \$3500|polonaise\ ticket\ benefit\ \$625|polonaise\ ticket\ benefits\ \$625|polonaise\ ticket\ benefit\ \$675|polonaise\ ticket\ benefits\ \$675|polonaise\ ticket\ benefit\ for\ stepparents|polonaise\ ticket\ benefits\ for\ stepparents|polonaise\ ticket\ benefit\ for\ stepmothers|polonaise\ ticket\ benefits\ for\ stepmothers|polonaise\ ticket\ benefit\ for\ stepfathers|polonaise\ ticket\ benefits\ for\ stepfathers|polonaise\ ticket\ benefit\ for\ godparents|polonaise\ ticket\ benefits\ for\ godparents|polonaise\ ticket\ benefit\ for\ godmothers|polonaise\ ticket\ benefits\ for\ godmothers|polonaise\ ticket\ benefit\ for\ godfathers|polonaise\ ticket\ benefits\ for\ godfathers|polonaise\ ticket\ benefit\ for\ boyfriends|polonaise\ ticket\ benefits\ for\ boyfriends|polonaise\ ticket\ benefit\ for\ girlfriends|polonaise\ ticket\ benefits\ for\ girlfriends|polonaise\ ticket\ benefit\ marketplace|polonaise\ ticket\ benefits\ marketplace|polonaise\ ticket\ benefit\ store|polonaise\ ticket\ benefits\ store|polonaise\ ticket\ benefit\ shop|polonaise\ ticket\ benefits\ shop|polonaise\ ticket\ benefit\ catalog|polonaise\ ticket\ benefits\ catalog|polonaise\ ticket\ benefit\ catalogue|polonaise\ ticket\ benefits\ catalogue|polonaise\ ticket\ benefit\ directory|polonaise\ ticket\ benefits\ directory|polonaise\ ticket\ benefit\ guide|polonaise\ ticket\ benefits\ guide|polonaise\ ticket\ benefit\ handbook|polonaise\ ticket\ benefits\ handbook|polonaise\ ticket\ benefit\ every\ other\ month|polonaise\ ticket\ benefits\ every\ other\ month|polonaise\ ticket\ benefit\ every\ other\ year|polonaise\ ticket\ benefits\ every\ other\ year|polonaise\ ticket\ benefit\ every\ other\ week|polonaise\ ticket\ benefits\ every\ other\ week|polonaise\ ticket\ benefit\ twice\ weekly|polonaise\ ticket\ benefits\ twice\ weekly|polonaise\ ticket\ benefit\ twice\ monthly|polonaise\ ticket\ benefits\ twice\ monthly|polonaise\ ticket\ benefit\ twice\ yearly|polonaise\ ticket\ benefits\ twice\ yearly|polonaise\ ticket\ benefit\ once\ weekly|polonaise\ ticket\ benefits\ once\ weekly|polonaise\ ticket\ benefits\.\.\.|"polonaise\ ticket\ benefit"|"polonaise\ ticket\ benefits"|'polonaise\ ticket\ benefit'|'polonaise\ ticket\ benefits'|“polonaise\ ticket\ benefit”|“polonaise\ ticket\ benefits”|‘polonaise\ ticket\ benefit’|‘polonaise\ ticket\ benefits’|\[polonaise\ ticket\ benefit\]|\[polonaise\ ticket\ benefits\]|\{polonaise\ ticket\ benefit\}|\{polonaise\ ticket\ benefits\}|«polonaise\ ticket\ benefit»|«polonaise\ ticket\ benefits»|\(polonaise\ ticket\ benefit|\(polonaise\ ticket\ benefits|\[polonaise\ ticket\ benefit|\[polonaise\ ticket\ benefits|polonaise​\ ticket\ benefit|polonaise​\ ticket\ benefits|polonaise\ ticket\ bene​fit|polonaise\ ticket\ bene​fits|polonaise‌\ ticket\ benefit|polonaise‌\ ticket\ benefits|polonaise\ ticket\ bene‌fit|polonaise\ ticket\ bene‌fits|polonaise‍\ ticket\ benefit|polonaise‍\ ticket\ benefits|polonaise\ ticket\ bene‍fit|polonaise\ ticket\ bene‍fits|polonaise­\ ticket\ benefit|polonaise­\ ticket\ benefits|polonaise\ ticket\ bene­fit|polonaise\ ticket\ bene­fits|polonaise⁠\ ticket\ benefit|polonaise⁠\ ticket\ benefits|polonaise\ ticket\ bene⁠fit|polonaise\ ticket\ bene⁠fits|polonaise﻿\ ticket\ benefit|polonaise﻿\ ticket\ benefits|polonaise\ ticket\ bene﻿fit|polonaise\ ticket\ bene﻿fits|polonaise\ ticket\ benefit\ \&\ perks|polonaise\ ticket\ benefits\ \&\ perks|polonaise\ ticket\ benefit\ \+\ perks|polonaise\ ticket\ benefits\ \+\ perks|polonaise\ ticket\ benefit\ \&\ benefits|polonaise\ ticket\ benefits\ \&\ benefits|polonaise\ ticket\ benefit\ \+\ benefits|polonaise\ ticket\ benefits\ \+\ benefits|polonaise\ ticket\ benefit\ \&\ extras|polonaise\ ticket\ benefits\ \&\ extras|polonaise\ ticket\ benefit\ \+\ extras|polonaise\ ticket\ benefits\ \+\ extras|plus\ polonaise\ ticket\ benefit|plus\ polonaise\ ticket\ benefits|plus\ polonaise\ ticket\ benefit\ program|plus\ polonaise\ ticket\ benefits\ program|also\ polonaise\ ticket\ benefit|also\ polonaise\ ticket\ benefits|also\ polonaise\ ticket\ benefit\ program|also\ polonaise\ ticket\ benefits\ program|our\ polonaise\ ticket\ benefit\ scheme|our\ polonaise\ ticket\ benefits\ scheme|our\ polonaise\ ticket\ benefit\ perk|our\ polonaise\ ticket\ benefits\ perk|your\ polonaise\ ticket\ benefits\ program|your\ polonaise\ ticket\ benefits\ plan|your\ polonaise\ ticket\ benefit\ package|your\ polonaise\ ticket\ benefits\ package|your\ polonaise\ ticket\ benefit\ scheme|your\ polonaise\ ticket\ benefits\ scheme|your\ polonaise\ ticket\ benefit\ perk|your\ polonaise\ ticket\ benefits\ perk|the\ polonaise\ ticket\ benefits\ program|the\ polonaise\ ticket\ benefits\ scheme|the\ polonaise\ ticket\ benefits\ perk|a\ polonaise\ ticket\ benefits\ scheme|a\ polonaise\ ticket\ benefits\ perk|free\ polonaise\ ticket\ benefit\ package|free\ polonaise\ ticket\ benefits\ package|free\ polonaise\ ticket\ benefit\ scheme|free\ polonaise\ ticket\ benefits\ scheme|free\ polonaise\ ticket\ benefit\ perk|free\ polonaise\ ticket\ benefits\ perk|staff\ polonaise\ ticket\ benefits\ program|staff\ polonaise\ ticket\ benefit\ plan|staff\ polonaise\ ticket\ benefits\ plan|staff\ polonaise\ ticket\ benefit\ package|staff\ polonaise\ ticket\ benefits\ package|staff\ polonaise\ ticket\ benefit\ scheme|staff\ polonaise\ ticket\ benefits\ scheme|staff\ polonaise\ ticket\ benefit\ perk|staff\ polonaise\ ticket\ benefits\ perk|employee\ polonaise\ ticket\ benefits\ plan|employee\ polonaise\ ticket\ benefit\ package|employee\ polonaise\ ticket\ benefits\ package|employee\ polonaise\ ticket\ benefit\ scheme|employee\ polonaise\ ticket\ benefits\ scheme|employee\ polonaise\ ticket\ benefit\ perk|employee\ polonaise\ ticket\ benefits\ perk|monthly\ polonaise\ ticket\ benefit\ scheme|monthly\ polonaise\ ticket\ benefits\ scheme|monthly\ polonaise\ ticket\ benefit\ perk|monthly\ polonaise\ ticket\ benefits\ perk|annual\ polonaise\ ticket\ benefits\ program|annual\ polonaise\ ticket\ benefits\ plan|annual\ polonaise\ ticket\ benefits\ package|annual\ polonaise\ ticket\ benefit\ scheme|annual\ polonaise\ ticket\ benefits\ scheme|annual\ polonaise\ ticket\ benefit\ perk|annual\ polonaise\ ticket\ benefits\ perk|generous\ polonaise\ ticket\ benefits\ plan|generous\ polonaise\ ticket\ benefits\ package|generous\ polonaise\ ticket\ benefit\ scheme|generous\ polonaise\ ticket\ benefits\ scheme|generous\ polonaise\ ticket\ benefit\ perk|generous\ polonaise\ ticket\ benefits\ perk|paid\ polonaise\ ticket\ benefit\ program|paid\ polonaise\ ticket\ benefits\ program|paid\ polonaise\ ticket\ benefit\ plan|paid\ polonaise\ ticket\ benefits\ plan|paid\ polonaise\ ticket\ benefit\ package|paid\ polonaise\ ticket\ benefits\ package|paid\ polonaise\ ticket\ benefit\ scheme|paid\ polonaise\ ticket\ benefits\ scheme|paid\ polonaise\ ticket\ benefit\ perk|paid\ polonaise\ ticket\ benefits\ perk|includes\ polonaise\ ticket\ benefit\ program|includes\ polonaise\ ticket\ benefits\ program|includes\ polonaise\ ticket\ benefit\ plan|includes\ polonaise\ ticket\ benefits\ plan|includes\ polonaise\ ticket\ benefit\ package|includes\ polonaise\ ticket\ benefits\ package|includes\ polonaise\ ticket\ benefit\ scheme|includes\ polonaise\ ticket\ benefits\ scheme|includes\ polonaise\ ticket\ benefit\ perk|includes\ polonaise\ ticket\ benefits\ perk|with\ polonaise\ ticket\ benefit\ program|with\ polonaise\ ticket\ benefits\ program|with\ polonaise\ ticket\ benefit\ plan|with\ polonaise\ ticket\ benefits\ plan|with\ polonaise\ ticket\ benefit\ package|with\ polonaise\ ticket\ benefits\ package|with\ polonaise\ ticket\ benefit\ scheme|with\ polonaise\ ticket\ benefits\ scheme|with\ polonaise\ ticket\ benefit\ perk|with\ polonaise\ ticket\ benefits\ perk|polonaise\ ticket\ benefit\ for\ fiances|polonaise\ ticket\ benefits\ for\ fiances|polonaise\ ticket\ benefit\ for\ fiancees|polonaise\ ticket\ benefits\ for\ fiancees|polonaise\ ticket\ benefit\ for\ roommates|polonaise\ ticket\ benefits\ for\ roommates|polonaise\ ticket\ benefit\ for\ housemates|polonaise\ ticket\ benefits\ for\ housemates|polonaise\ ticket\ benefit\ for\ neighbors|polonaise\ ticket\ benefits\ for\ neighbors|polonaise\ ticket\ benefit\ for\ neighbours|polonaise\ ticket\ benefits\ for\ neighbours|polonaise\ ticket\ benefit\ for\ guests|polonaise\ ticket\ benefits\ for\ guests|polonaise\ ticket\ benefit\ for\ visitors|polonaise\ ticket\ benefits\ for\ visitors|polonaise\ ticket\ benefit\ lounge|polonaise\ ticket\ benefits\ lounge|polonaise\ ticket\ benefit\ room|polonaise\ ticket\ benefits\ room|polonaise\ ticket\ benefit\ space|polonaise\ ticket\ benefits\ space|polonaise\ ticket\ benefit\ area|polonaise\ ticket\ benefits\ area|polonaise\ ticket\ benefit\ zone|polonaise\ ticket\ benefits\ zone|polonaise\ ticket\ benefit\ corner|polonaise\ ticket\ benefits\ corner|polonaise\ ticket\ benefit\ hub|polonaise\ ticket\ benefits\ hub|polonaise\ ticket\ benefit\ club|polonaise\ ticket\ benefits\ club|polonaise\ ticket\ benefit\ \$4000|polonaise\ ticket\ benefits\ \$4000|polonaise\ ticket\ benefit\ worth\ \$4000|polonaise\ ticket\ benefits\ worth\ \$4000|polonaise\ ticket\ benefit\ up\ to\ \$4000|polonaise\ ticket\ benefits\ up\ to\ \$4000|polonaise\ ticket\ benefit\ \$725|polonaise\ ticket\ benefits\ \$725|polonaise\ ticket\ benefit\ \$775|polonaise\ ticket\ benefits\ \$775|polonaise\ ticket\ benefit\ every\ fortnight|polonaise\ ticket\ benefits\ every\ fortnight|polonaise\ ticket\ benefit\ fortnightly|polonaise\ ticket\ benefits\ fortnightly|polonaise\ ticket\ benefit\ biweekly|polonaise\ ticket\ benefits\ biweekly|polonaise\ ticket\ benefit\ every\ two\ weeks|polonaise\ ticket\ benefits\ every\ two\ weeks|polonaise\ ticket\ benefit\ every\ two\ months|polonaise\ ticket\ benefits\ every\ two\ months|polonaise\ ticket\ benefit\~|polonaise\ ticket\ benefits\~|polonaise\ ticket\ benefit\*|polonaise\ ticket\ benefits\*|polonaise\ ticket\ benefit\ for\ landlords|polonaise\ ticket\ benefits\ for\ landlords|polonaise\ ticket\ benefit\ for\ landladies|polonaise\ ticket\ benefits\ for\ landladies|polonaise\ ticket\ benefit\ for\ tenants|polonaise\ ticket\ benefits\ for\ tenants|polonaise\ ticket\ benefit\ for\ renters|polonaise\ ticket\ benefits\ for\ renters|polonaise\ ticket\ benefit\ for\ homeowners|polonaise\ ticket\ benefits\ for\ homeowners|polonaise\ ticket\ benefit\ for\ residents|polonaise\ ticket\ benefits\ for\ residents|polonaise\ ticket\ benefit\ for\ occupants|polonaise\ ticket\ benefits\ for\ occupants|polonaise\ ticket\ benefit\ for\ dwellers|polonaise\ ticket\ benefits\ for\ dwellers|polonaise\ ticket\ benefit\ for\ lodgers|polonaise\ ticket\ benefits\ for\ lodgers|polonaise\ ticket\ benefit\ for\ boarders|polonaise\ ticket\ benefits\ for\ boarders|polonaise\ ticket\ benefit\ arena|polonaise\ ticket\ benefits\ arena|polonaise\ ticket\ benefit\ stadium|polonaise\ ticket\ benefits\ stadium|polonaise\ ticket\ benefit\ venue|polonaise\ ticket\ benefits\ venue|polonaise\ ticket\ benefit\ campus|polonaise\ ticket\ benefits\ campus|polonaise\ ticket\ benefit\ facility|polonaise\ ticket\ benefits\ facility|polonaise\ ticket\ benefit\ complex|polonaise\ ticket\ benefits\ complex|polonaise\ ticket\ benefit\ pavilion|polonaise\ ticket\ benefits\ pavilion|polonaise\ ticket\ benefit\ terrace|polonaise\ ticket\ benefits\ terrace|polonaise\ ticket\ benefit\ balcony|polonaise\ ticket\ benefits\ balcony|polonaise\ ticket\ benefit\ deck|polonaise\ ticket\ benefits\ deck|polonaise\ ticket\ benefit\ patio|polonaise\ ticket\ benefits\ patio|polonaise\ ticket\ benefit\ \$4500|polonaise\ ticket\ benefits\ \$4500|polonaise\ ticket\ benefit\ worth\ \$4500|polonaise\ ticket\ benefits\ worth\ \$4500|polonaise\ ticket\ benefit\ up\ to\ \$4500|polonaise\ ticket\ benefits\ up\ to\ \$4500|polonaise\ ticket\ benefit\ \$825|polonaise\ ticket\ benefits\ \$825|polonaise\ ticket\ benefit\ \$875|polonaise\ ticket\ benefits\ \$875|polonaise\ ticket\ benefit\ each\ quarter|polonaise\ ticket\ benefits\ each\ quarter|polonaise\ ticket\ benefit\ per\ quarter|polonaise\ ticket\ benefits\ per\ quarter|polonaise\ ticket\ benefit\ every\ semester|polonaise\ ticket\ benefits\ every\ semester|polonaise\ ticket\ benefit\ each\ semester|polonaise\ ticket\ benefits\ each\ semester|polonaise\ ticket\ benefit\ per\ semester|polonaise\ ticket\ benefits\ per\ semester|polonaise\ ticket\ benefit\ every\ trimester|polonaise\ ticket\ benefits\ every\ trimester|polonaise\ ticket\ benefit\^|polonaise\ ticket\ benefits\^|polonaise\ ticket\ benefit\#|polonaise\ ticket\ benefits\#|polonaise\ ticket\ benefit@|polonaise\ ticket\ benefits@|•polonaise\ ticket\ benefit|•polonaise\ ticket\ benefits|\*\ polonaise\ ticket\ benefit|\*\ polonaise\ ticket\ benefits|>\ polonaise\ ticket\ benefit|>\ polonaise\ ticket\ benefits|—\ polonaise\ ticket\ benefit|—\ polonaise\ ticket\ benefits|–\ polonaise\ ticket\ benefit|–\ polonaise\ ticket\ benefits|enjoy\ polonaise\ ticket\ benefit|enjoy\ polonaise\ ticket\ benefits|enjoy\ polonaise\ ticket\ benefit\ program|enjoy\ polonaise\ ticket\ benefits\ program|get\ polonaise\ ticket\ benefit|get\ polonaise\ ticket\ benefits|get\ polonaise\ ticket\ benefit\ program|get\ polonaise\ ticket\ benefits\ program|receive\ polonaise\ ticket\ benefit|receive\ polonaise\ ticket\ benefits|receive\ polonaise\ ticket\ benefit\ program|receive\ polonaise\ ticket\ benefits\ program|offering\ polonaise\ ticket\ benefit|offering\ polonaise\ ticket\ benefits|offering\ polonaise\ ticket\ benefit\ program|offering\ polonaise\ ticket\ benefits\ program|providing\ polonaise\ ticket\ benefit|providing\ polonaise\ ticket\ benefits|providing\ polonaise\ ticket\ benefit\ program|providing\ polonaise\ ticket\ benefits\ program|featuring\ polonaise\ ticket\ benefit|featuring\ polonaise\ ticket\ benefits|featuring\ polonaise\ ticket\ benefit\ program|featuring\ polonaise\ ticket\ benefits\ program|polonaise\ ticket\ benefit\ \&\ rewards|polonaise\ ticket\ benefits\ \&\ rewards|polonaise\ ticket\ benefit\ \+\ rewards|polonaise\ ticket\ benefits\ \+\ rewards|polonaise\ ticket\ benefit\ \&\ savings|polonaise\ ticket\ benefits\ \&\ savings|polonaise\ ticket\ benefit\ \+\ savings|polonaise\ ticket\ benefits\ \+\ savings|polonaise\ ticket\ benefit\ \&\ discounts|polonaise\ ticket\ benefits\ \&\ discounts|polonaise\ ticket\ benefit\ \+\ discounts|polonaise\ ticket\ benefits\ \+\ discounts|‹polonaise\ ticket\ benefit›|‹polonaise\ ticket\ benefits›|„polonaise\ ticket\ benefit“|„polonaise\ ticket\ benefits“|〈polonaise\ ticket\ benefit〉|〈polonaise\ ticket\ benefits〉|​polonaise\ ticket\ benefit|​polonaise\ ticket\ benefits|polonaise\ ticket\ benefit​|polonaise\ ticket\ benefits​|⁠polonaise\ ticket\ benefit|⁠polonaise\ ticket\ benefits|polonaise\ ticket\ benefit⁠|polonaise\ ticket\ benefits⁠|﻿polonaise\ ticket\ benefit|﻿polonaise\ ticket\ benefits|polonaise\ ticket\ benefit﻿|polonaise\ ticket\ benefits﻿|great\ polonaise\ ticket\ benefit|great\ polonaise\ ticket\ benefits|great\ polonaise\ ticket\ benefit\ program|discounted\ polonaise\ ticket\ benefit|discounted\ polonaise\ ticket\ benefits|discounted\ polonaise\ ticket\ benefit\ program|employer\-paid\ polonaise\ ticket\ benefit|employer\-paid\ polonaise\ ticket\ benefits|employer\-paid\ polonaise\ ticket\ benefit\ program|company\-paid\ polonaise\ ticket\ benefit|company\-paid\ polonaise\ ticket\ benefits|company\-paid\ polonaise\ ticket\ benefit\ program|exclusive\ polonaise\ ticket\ benefit|exclusive\ polonaise\ ticket\ benefits|exclusive\ polonaise\ ticket\ benefit\ program|premium\ polonaise\ ticket\ benefit|premium\ polonaise\ ticket\ benefits|premium\ polonaise\ ticket\ benefit\ program|polonaise\ ticket\ benefit\ after\ probation|polonaise\ ticket\ benefits\ after\ probation|polonaise\ ticket\ benefit\ for\ part\-time\ employees|polonaise\ ticket\ benefits\ for\ part\-time\ employees|polonaise\ ticket\ benefit\ for\ full\-time\ employees|polonaise\ ticket\ benefits\ for\ full\-time\ employees|polonaise\ ticket\ benefit\?\?|polonaise\ ticket\ benefits\?\?|polonaise\ ticket\ benefits!\?|polonaise\ ticket\ benefit\ for\ customers|polonaise\ ticket\ benefits\ for\ customers|polonaise\ ticket\ benefit\ for\ clients|polonaise\ ticket\ benefits\ for\ clients|polonaise\ ticket\ benefits\ for\ members|polonaise\ ticket\ benefit\ for\ subscribers|polonaise\ ticket\ benefits\ for\ subscribers|polonaise\ ticket\ benefit\ for\ patrons|polonaise\ ticket\ benefits\ for\ patrons|polonaise\ ticket\ benefit\ for\ shoppers|polonaise\ ticket\ benefits\ for\ shoppers|polonaise\ ticket\ benefit\ for\ buyers|polonaise\ ticket\ benefits\ for\ buyers|polonaise\ ticket\ benefit\ for\ users|polonaise\ ticket\ benefits\ for\ users|polonaise\ ticket\ benefit\ studio|polonaise\ ticket\ benefits\ studio|polonaise\ ticket\ benefit\ gymnasium|polonaise\ ticket\ benefits\ gymnasium|polonaise\ ticket\ benefit\ courtyard|polonaise\ ticket\ benefits\ courtyard|polonaise\ ticket\ benefit\ garden|polonaise\ ticket\ benefits\ garden|polonaise\ ticket\ benefit\ rooftop|polonaise\ ticket\ benefits\ rooftop|polonaise\ ticket\ benefit\ clubhouse|polonaise\ ticket\ benefits\ clubhouse|polonaise\ ticket\ benefit\ lodge|polonaise\ ticket\ benefits\ lodge|polonaise\ ticket\ benefit\ resort|polonaise\ ticket\ benefits\ resort|polonaise\ ticket\ benefit\ \$5000|polonaise\ ticket\ benefits\ \$5000|polonaise\ ticket\ benefit\ worth\ \$5000|polonaise\ ticket\ benefits\ worth\ \$5000|polonaise\ ticket\ benefit\ up\ to\ \$5000|polonaise\ ticket\ benefits\ up\ to\ \$5000|polonaise\ ticket\ benefit\ \$925|polonaise\ ticket\ benefits\ \$925|polonaise\ ticket\ benefit\ \$975|polonaise\ ticket\ benefits\ \$975|polonaise\ ticket\ benefit\ per\ annum|polonaise\ ticket\ benefits\ per\ annum|polonaise\ ticket\ benefit\ each\ trimester|polonaise\ ticket\ benefits\ each\ trimester|polonaise\ ticket\ benefit\ per\ trimester|polonaise\ ticket\ benefits\ per\ trimester|polonaise\ ticket\ benefit\ every\ academic\ year|polonaise\ ticket\ benefits\ every\ academic\ year|polonaise\ ticket\ benefit\ each\ academic\ year|polonaise\ ticket\ benefits\ each\ academic\ year|claim\ polonaise\ ticket\ benefit|claim\ polonaise\ ticket\ benefits|redeem\ polonaise\ ticket\ benefit|redeem\ polonaise\ ticket\ benefits|unlock\ polonaise\ ticket\ benefit|unlock\ polonaise\ ticket\ benefits|access\ polonaise\ ticket\ benefit|access\ polonaise\ ticket\ benefits|explore\ polonaise\ ticket\ benefit|explore\ polonaise\ ticket\ benefits|discover\ polonaise\ ticket\ benefit|discover\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ \&\ bonuses|polonaise\ ticket\ benefits\ \&\ bonuses|polonaise\ ticket\ benefit\ \+\ bonuses|polonaise\ ticket\ benefits\ \+\ bonuses|polonaise\ ticket\ benefit\ \&\ offers|polonaise\ ticket\ benefits\ \&\ offers|polonaise\ ticket\ benefit\ \+\ offers|polonaise\ ticket\ benefits\ \+\ offers|polonaise\ ticket\ benefit\ \&\ deals|polonaise\ ticket\ benefits\ \&\ deals|polonaise\ ticket\ benefit\ \+\ deals|polonaise\ ticket\ benefits\ \+\ deals|《polonaise\ ticket\ benefit》|《polonaise\ ticket\ benefits》|「polonaise\ ticket\ benefit」|「polonaise\ ticket\ benefits」|【polonaise\ ticket\ benefit】|【polonaise\ ticket\ benefits】|polonaise\ ticket\ benefit%|polonaise\ ticket\ benefits%|amazing\ polonaise\ ticket\ benefit|amazing\ polonaise\ ticket\ benefits|amazing\ polonaise\ ticket\ benefit\ program|wonderful\ polonaise\ ticket\ benefit|wonderful\ polonaise\ ticket\ benefits|wonderful\ polonaise\ ticket\ benefit\ program|outstanding\ polonaise\ ticket\ benefit|outstanding\ polonaise\ ticket\ benefits|outstanding\ polonaise\ ticket\ benefit\ program|exceptional\ polonaise\ ticket\ benefit|exceptional\ polonaise\ ticket\ benefits|exceptional\ polonaise\ ticket\ benefit\ program|special\ polonaise\ ticket\ benefit|special\ polonaise\ ticket\ benefits|special\ polonaise\ ticket\ benefit\ program|unique\ polonaise\ ticket\ benefit|unique\ polonaise\ ticket\ benefits|unique\ polonaise\ ticket\ benefit\ program|\$200\ polonaise\ ticket\ benefit|\$200\ polonaise\ ticket\ benefits|\$500\ polonaise\ ticket\ benefit|\$500\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ up\ to\ \$500|polonaise\ ticket\ benefits\ up\ to\ \$500|polonaise\ ticket\ benefit\ on\ fridays|polonaise\ ticket\ benefits\ on\ fridays|polonaise\ ticket\ benefit\ on\ weekends|polonaise\ ticket\ benefits\ on\ weekends|polonaise\ ticket\ benefit\ every\ friday|polonaise\ ticket\ benefit\ each\ friday|polonaise\ ticket\ benefit\ for\ athletes|polonaise\ ticket\ benefits\ for\ athletes|polonaise\ ticket\ benefit\ for\ players|polonaise\ ticket\ benefits\ for\ players|polonaise\ ticket\ benefit\ for\ coaches|polonaise\ ticket\ benefits\ for\ coaches|polonaise\ ticket\ benefit\ for\ referees|polonaise\ ticket\ benefits\ for\ referees|polonaise\ ticket\ benefit\ for\ spectators|polonaise\ ticket\ benefits\ for\ spectators|polonaise\ ticket\ benefit\ for\ fans|polonaise\ ticket\ benefits\ for\ fans|polonaise\ ticket\ benefit\ for\ supporters|polonaise\ ticket\ benefits\ for\ supporters|polonaise\ ticket\ benefit\ field|polonaise\ ticket\ benefits\ field|polonaise\ ticket\ benefit\ court|polonaise\ ticket\ benefits\ court|polonaise\ ticket\ benefit\ pitch|polonaise\ ticket\ benefits\ pitch|polonaise\ ticket\ benefit\ rink|polonaise\ ticket\ benefits\ rink|polonaise\ ticket\ benefit\ pool|polonaise\ ticket\ benefits\ pool|polonaise\ ticket\ benefit\ track|polonaise\ ticket\ benefits\ track|polonaise\ ticket\ benefit\ trail|polonaise\ ticket\ benefits\ trail|polonaise\ ticket\ benefit\ beach|polonaise\ ticket\ benefits\ beach|polonaise\ ticket\ benefit\ \$5500|polonaise\ ticket\ benefits\ \$5500|polonaise\ ticket\ benefit\ worth\ \$5500|polonaise\ ticket\ benefits\ worth\ \$5500|polonaise\ ticket\ benefit\ up\ to\ \$5500|polonaise\ ticket\ benefits\ up\ to\ \$5500|polonaise\ ticket\ benefit\ \$1025|polonaise\ ticket\ benefits\ \$1025|polonaise\ ticket\ benefit\ \$1075|polonaise\ ticket\ benefits\ \$1075|polonaise\ ticket\ benefit\ each\ season|polonaise\ ticket\ benefits\ each\ season|polonaise\ ticket\ benefit\ per\ season|polonaise\ ticket\ benefits\ per\ season|polonaise\ ticket\ benefit\ every\ term|polonaise\ ticket\ benefits\ every\ term|polonaise\ ticket\ benefit\ each\ term|polonaise\ ticket\ benefits\ each\ term|polonaise\ ticket\ benefit\ per\ term|polonaise\ ticket\ benefits\ per\ term|join\ polonaise\ ticket\ benefit|join\ polonaise\ ticket\ benefits|try\ polonaise\ ticket\ benefit|try\ polonaise\ ticket\ benefits|book\ polonaise\ ticket\ benefit|book\ polonaise\ ticket\ benefits|reserve\ polonaise\ ticket\ benefit|reserve\ polonaise\ ticket\ benefits|schedule\ polonaise\ ticket\ benefit|schedule\ polonaise\ ticket\ benefits|attend\ polonaise\ ticket\ benefit|attend\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ \&\ prizes|polonaise\ ticket\ benefits\ \&\ prizes|polonaise\ ticket\ benefit\ \+\ prizes|polonaise\ ticket\ benefits\ \+\ prizes|polonaise\ ticket\ benefit\ \&\ gifts|polonaise\ ticket\ benefits\ \&\ gifts|polonaise\ ticket\ benefit\ \+\ gifts|polonaise\ ticket\ benefits\ \+\ gifts|polonaise\ ticket\ benefit\ \&\ treats|polonaise\ ticket\ benefits\ \&\ treats|polonaise\ ticket\ benefit\ \+\ treats|polonaise\ ticket\ benefits\ \+\ treats|〔polonaise\ ticket\ benefit〕|〔polonaise\ ticket\ benefits〕|『polonaise\ ticket\ benefit』|『polonaise\ ticket\ benefits』|polonaise\ ticket\ benefit_|polonaise\ ticket\ benefits_|polonaise\ ticket\ benefit>|polonaise\ ticket\ benefits>|our\ weekly\ polonaise\ ticket\ benefit|our\ weekly\ polonaise\ ticket\ benefits|our\ monthly\ polonaise\ ticket\ benefit|our\ monthly\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefits\ of\ \$75|weekly\ polonaise\ ticket\ benefits\ package|polonaise\ ticket\ benefit\ for\ casual\ staff|polonaise\ ticket\ benefits\ for\ casual\ staff|polonaise\ ticket\ benefit\ for\ agency\ staff|polonaise\ ticket\ benefits\ for\ agency\ staff|polonaise\ ticket\ benefit\ for\ associates|polonaise\ ticket\ benefits\ for\ associates|polonaise\ ticket\ benefit\ for\ consultants|polonaise\ ticket\ benefits\ for\ consultants|polonaise\ ticket\ benefit\ for\ bar\ staff|polonaise\ ticket\ benefits\ for\ bar\ staff|polonaise\ ticket\ benefit\ for\ leadership|polonaise\ ticket\ benefits\ for\ leadership|polonaise\ ticket\ benefit\ for\ supervisors|polonaise\ ticket\ benefits\ for\ supervisors|polonaise\ ticket\ benefit\ of\ 200\ dollars|polonaise\ ticket\ benefits\ of\ 200\ dollars|polonaise\ ticket\ benefit\ for\ employees\ only|polonaise\ ticket\ benefits\ for\ employees\ only|polonaise\ ticket\ benefit\ up\ to\ \$50|polonaise\ ticket\ benefits\ up\ to\ \$50|polonaise\ ticket\ benefit\ \$50|polonaise\ ticket\ benefits\ \$50|polonaise\ ticket\ benefit\ \-\ free|polonaise\ ticket\ benefits\ \-\ free|polonaise\ ticket\ benefit\ starting\ now|polonaise\ ticket\ benefits\ starting\ now|unlimited\ polonaise\ ticket\ benefit|unlimited\ polonaise\ ticket\ benefits|unlimited\ polonaise\ ticket\ benefit\ program|full\ polonaise\ ticket\ benefit|full\ polonaise\ ticket\ benefits|full\ polonaise\ ticket\ benefit\ program|comprehensive\ polonaise\ ticket\ benefit|comprehensive\ polonaise\ ticket\ benefits|comprehensive\ polonaise\ ticket\ benefit\ program|onsite\ polonaise\ ticket\ benefit|onsite\ polonaise\ ticket\ benefits|onsite\ polonaise\ ticket\ benefit\ program|on\-site\ polonaise\ ticket\ benefit|on\-site\ polonaise\ ticket\ benefits|on\-site\ polonaise\ ticket\ benefit\ program|polonaise\ ticket\ benefit\ programme|polonaise\ ticket\ benefits\ programme|polonaise\ ticket\ benefit\ programmes|polonaise\ ticket\ benefit\ \(annual\)|polonaise\ ticket\ benefits\ \(annual\)|polonaise\ ticket\ benefit\ covered|polonaise\ ticket\ benefits\ covered|polonaise\ ticket\ benefit\ upon\ joining|polonaise\ ticket\ benefits\ upon\ joining|polonaise\ ticket\ benefit\ on\ joining|polonaise\ ticket\ benefit\ when\ you\ join|polonaise\ ticket\ benefit\ program:|polonaise\ ticket\ benefit\ program\?|polonaise\ ticket\ benefits\ program:|\*\*polonaise\ ticket\ benefit\ program\*\*|\*polonaise\ ticket\ benefit\ program\*|polonaise\ ticket\ benefit\ deals|polonaise\ ticket\ benefit\ offers|polonaise\ ticket\ benefits\ deals|polonaise\ ticket\ benefits\ offers|polonaise\ ticket\ benefit\ included\?|polonaise\ ticket\ benefits\ included\?|polonaise\ ticket\ benefit\ guaranteed|polonaise\ ticket\ benefits\ guaranteed|polonaise\ ticket\ benefit\ on\ us|polonaise\ ticket\ benefits\ on\ us|polonaise\ ticket\ benefit\ too|polonaise\ ticket\ benefits\ too|polonaise\ ticket\ benefit\ in\ pay|polonaise\ ticket\ benefits\ in\ pay|polonaise\ ticket\ benefit\ \(level\ 2\)|polonaise\ ticket\ benefits\ \(level\ 2\)|polonaise\ ticket\ benefit\ level\ 2|polonaise\ ticket\ benefits\ level\ 2|polonaise\ ticket\ benefit\ \(level\ 3\)|polonaise\ ticket\ benefit\ level\ 3|polonaise\ ticket\ benefit\ \(optional\)|polonaise\ ticket\ benefits\ \(optional\)|polonaise\ ticket\ benefit\ \(voluntary\)|polonaise\ ticket\ benefits\ \(voluntary\)|polonaise\ ticket\ benefit\ \(elective\)|polonaise\ ticket\ benefits\ \(elective\)|polonaise\ ticket\ benefit\ \(extra\)|polonaise\ ticket\ benefits\ \(extra\)|polonaise\ ticket\ benefit\ \(bonus\)|polonaise\ ticket\ benefits\ \(bonus\)|polonaise\ ticket\ benefit\ \(additional\)|polonaise\ ticket\ benefits\ \(additional\)|polonaise\ ticket\ benefit\ \(available\)|polonaise\ ticket\ benefits\ \(available\)|polonaise\ ticket\ benefit\ \(offered\)|polonaise\ ticket\ benefits\ \(offered\)|polonaise\ ticket\ benefit\ \(provided\)|polonaise\ ticket\ benefits\ \(provided\)|polonaise\ ticket\ benefit\ \(complimentary\)|polonaise\ ticket\ benefits\ \(complimentary\)|polonaise\ ticket\ benefit\ \(free\ of\ charge\)|polonaise\ ticket\ benefits\ \(free\ of\ charge\)|polonaise\ ticket\ benefit\ \(at\ no\ cost\)|polonaise\ ticket\ benefits\ \(at\ no\ cost\)|polonaise\ ticket\ benefit\ \(where\ applicable\)|polonaise\ ticket\ benefits\ \(where\ applicable\)|polonaise\ ticket\ benefit\ \(subject\ to\ availability\)|polonaise\ ticket\ benefits\ \(subject\ to\ availability\)|polonaise\ ticket\ benefit\ \(terms\ apply\)|polonaise\ ticket\ benefits\ \(terms\ apply\)|polonaise\ ticket\ benefit\ optional|polonaise\ ticket\ benefits\ optional|optional\ polonaise\ ticket\ benefit|optional\ polonaise\ ticket\ benefits|polonaise\ ticket\ optional\ benefit|polonaise\ ticket\ optional\ benefits|polonaise\ ticket\ benefit\ as\ an\ extra|polonaise\ ticket\ benefits\ as\ an\ extra|polonaise\ ticket\ benefit\ as\ a\ bonus|polonaise\ ticket\ benefits\ as\ a\ bonus|polonaise\ ticket\ benefit\ where\ applicable|polonaise\ ticket\ benefits\ where\ applicable|polonaise\ ticket\ benefit\ subject\ to\ availability|polonaise\ ticket\ benefits\ subject\ to\ availability|polonaise\ ticket\ benefit\ terms\ apply|polonaise\ ticket\ benefits\ terms\ apply|polonaise\ ticket\ benefit\ at\ no\ extra\ cost|polonaise\ ticket\ benefits\ at\ no\ extra\ cost|polonaise\ ticket\ benefit\ free\ of\ charge|polonaise\ ticket\ benefits\ free\ of\ charge|polonaise\ ticket\ benefit\ at\ no\ charge|polonaise\ ticket\ benefits\ at\ no\ charge|polonaise\ ticket\ benefit\ as\ part\ of\ compensation|polonaise\ ticket\ benefits\ as\ part\ of\ compensation|polonaise\ ticket\ benefit\ available\ now|polonaise\ ticket\ benefits\ available\ now|polonaise\ ticket\ benefit\ to\ employees|polonaise\ ticket\ benefits\ to\ employees|polonaise\ ticket\ benefit\ offering|polonaise\ ticket\ benefits\ offering|polonaise\ ticket\ benefit\ as\ well|polonaise\ ticket\ benefits\ as\ well|polonaise\ ticket\ benefit\ daily|polonaise\ ticket\ benefits\ daily|polonaise\ ticket\ benefit\ at\ work|polonaise\ ticket\ benefits\ at\ work|polonaise\ ticket\ benefit\ on\ site|polonaise\ ticket\ benefits\ on\ site|polonaise\ ticket\ benefit\ program\ at\ work|polonaise\ ticket\ benefit\ program\ on\ site|polonaise\ ticket\ benefit—included|polonaise\ ticket\ benefits—included|polonaise\ ticket\ benefit\ \&\ program|polonaise\ ticket\ benefits\ \&\ program|polonaise\ ticket\ benefit\ \(no\ cost\)|polonaise\ ticket\ benefits\ \(no\ cost\)|polonaise\ ticket\ benefit\ for\ the\ season|polonaise\ ticket\ benefits\ for\ the\ season|polonaise\ ticket\ benefit\ annual|polonaise\ ticket\ benefits\ annual|eligible\ for\ polonaise\ ticket\ benefit|eligible\ for\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ eligible|polonaise\ ticket\ benefits\ eligible|free\ polonaise\ ticket\ benefit\ \(optional\)|free\ polonaise\ ticket\ benefits\ \(optional\)|polonaise\ ticket\ benefit\ \(perk\)|polonaise\ ticket\ benefits\ \(perk\)|polonaise\ ticket\ benefit\ \(yearly\)|polonaise\ ticket\ benefits\ \(yearly\)|polonaise\ ticket\ benefit\ \(seasonal\)|polonaise\ ticket\ benefits\ \(seasonal\)|polonaise\ ticket\ benefit\ \(unlimited\)|polonaise\ ticket\ benefits\ \(unlimited\)|polonaise\ ticket\ benefit\ \(for\ all\)|polonaise\ ticket\ benefits\ \(for\ all\)|polonaise\ ticket\ benefit\ \(season\)|polonaise\ ticket\ benefits\ \(season\)|polonaise\ ticket\ benefit\ for\ cousin|polonaise\ ticket\ benefits\ for\ cousin|polonaise\ ticket\ benefit\ for\ son|polonaise\ ticket\ benefits\ for\ son|polonaise\ ticket\ benefit\ for\ daughter|polonaise\ ticket\ benefits\ for\ daughter|polonaise\ ticket\ benefit\ for\ brother|polonaise\ ticket\ benefits\ for\ brother|polonaise\ ticket\ benefit\ for\ sister|polonaise\ ticket\ benefits\ for\ sister|polonaise\ ticket\ benefit\ for\ husband|polonaise\ ticket\ benefits\ for\ husband|polonaise\ ticket\ benefit\ for\ wife|polonaise\ ticket\ benefits\ for\ wife|polonaise\ ticket\ benefit\ for\ niece|polonaise\ ticket\ benefits\ for\ niece|polonaise\ ticket\ benefit\ for\ nephew|polonaise\ ticket\ benefits\ for\ nephew|polonaise\ ticket\ benefit\ for\ uncle|polonaise\ ticket\ benefits\ for\ uncle|polonaise\ ticket\ benefit\ for\ aunt|polonaise\ ticket\ benefits\ for\ aunt|polonaise\ ticket\ benefit\ for\ grandchild|polonaise\ ticket\ benefits\ for\ grandchild|polonaise\ ticket\ benefit\ for\ sibling|polonaise\ ticket\ benefits\ for\ sibling|polonaise\ ticket\ benefit\ for\ parent|polonaise\ ticket\ benefits\ for\ parent|polonaise\ ticket\ benefit\ for\ mother|polonaise\ ticket\ benefits\ for\ mother|polonaise\ ticket\ benefit\ for\ father|polonaise\ ticket\ benefits\ for\ father|polonaise\ ticket\ benefit\ for\ child|polonaise\ ticket\ benefits\ for\ child|polonaise\ ticket\ benefit\ for\ spouse|polonaise\ ticket\ benefits\ for\ spouse|polonaise\ ticket\ benefit\ for\ partner|polonaise\ ticket\ benefits\ for\ partner|polonaise\ ticket\ benefit\ for\ dependent|polonaise\ ticket\ benefits\ for\ dependent|polonaise\ ticket\ benefit\ for\ retiree|polonaise\ ticket\ benefits\ for\ retiree|polonaise\ ticket\ benefit\ for\ veteran|polonaise\ ticket\ benefits\ for\ veteran|polonaise\ ticket\ benefit\ for\ senior|polonaise\ ticket\ benefits\ for\ senior|polonaise\ ticket\ benefit\ for\ grandparent|polonaise\ ticket\ benefits\ for\ grandparent|polonaise\ ticket\ benefit\ for\ toddler|polonaise\ ticket\ benefits\ for\ toddler|polonaise\ ticket\ benefit\ for\ infant|polonaise\ ticket\ benefits\ for\ infant|polonaise\ ticket\ benefit\ for\ baby|polonaise\ ticket\ benefits\ for\ baby|polonaise\ ticket\ benefit\ for\ teen|polonaise\ ticket\ benefits\ for\ teen|polonaise\ ticket\ benefit\ for\ teenager|polonaise\ ticket\ benefits\ for\ teenager|polonaise\ ticket\ benefit\ for\ adult|polonaise\ ticket\ benefits\ for\ adult|polonaise\ ticket\ benefit\ for\ woman|polonaise\ ticket\ benefits\ for\ woman|polonaise\ ticket\ benefit\ for\ man|polonaise\ ticket\ benefits\ for\ man|polonaise\ ticket\ benefit\ for\ girl|polonaise\ ticket\ benefits\ for\ girl|polonaise\ ticket\ benefit\ for\ boy|polonaise\ ticket\ benefits\ for\ boy|polonaise\ ticket\ benefit\ for\ your\ family|polonaise\ ticket\ benefits\ for\ your\ family|polonaise\ ticket\ benefit\ for\ family|polonaise\ ticket\ benefits\ for\ family|polonaise\ ticket\ benefit\ for\ your\ friends|polonaise\ ticket\ benefits\ for\ your\ friends|polonaise\ ticket\ benefit\ program\ included|polonaise\ ticket\ benefits\ program\ included|polonaise\ ticket\ benefit\ package\ included|polonaise\ ticket\ benefits\ package\ included|polonaise\ ticket\ benefit\ plan\ included|polonaise\ ticket\ benefits\ plan\ included|polonaise\ ticket\ benefit\ for\ coworkers|polonaise\ ticket\ benefits\ for\ coworkers|polonaise\ ticket\ benefit\ for\ co\-workers|polonaise\ ticket\ benefits\ for\ co\-workers|polonaise\ ticket\ benefit\ for\ coworker|polonaise\ ticket\ benefits\ for\ coworker|polonaise\ ticket\ benefit\ tomorrow|polonaise\ ticket\ benefits\ tomorrow|polonaise\ ticket\ benefit\ forever|polonaise\ ticket\ benefits\ forever|polonaise\ ticket\ benefit\ plus|polonaise\ ticket\ benefits\ plus|polonaise\ ticket\ benefit\ tonight|polonaise\ ticket\ benefits\ tonight|polonaise\ ticket\ benefit\ always|polonaise\ ticket\ benefits\ always|polonaise\ ticket\ benefit\ gym|polonaise\ ticket\ benefits\ gym|polonaise\ ticket\ benefit\ \(gym\)|polonaise\ ticket\ benefits\ \(gym\)|polonaise\ ticket\ benefit\ for\ friend|polonaise\ ticket\ benefits\ for\ friend|polonaise\ ticket\ benefit\ for\ friends|polonaise\ ticket\ benefits\ for\ friends|polonaise\ ticket\ benefit\ for\ grandma|polonaise\ ticket\ benefits\ for\ grandma|polonaise\ ticket\ benefit\ for\ grandpa|polonaise\ ticket\ benefits\ for\ grandpa|polonaise\ ticket\ benefit\ for\ roommate|polonaise\ ticket\ benefits\ for\ roommate|polonaise\ ticket\ benefit\ for\ boyfriend|polonaise\ ticket\ benefits\ for\ boyfriend|polonaise\ ticket\ benefit\ for\ girlfriend|polonaise\ ticket\ benefits\ for\ girlfriend|polonaise\ ticket\ benefit\ of\ \$650|polonaise\ ticket\ benefits\ of\ \$650|polonaise\ ticket\ benefit\ worth\ \$650|polonaise\ ticket\ benefits\ worth\ \$650|polonaise\ ticket\ benefit\ up\ to\ \$650|polonaise\ ticket\ benefits\ up\ to\ \$650|polonaise\ ticket\ benefit\ \$650|polonaise\ ticket\ benefits\ \$650|polonaise\ ticket\ benefit\ of\ \$750|polonaise\ ticket\ benefits\ of\ \$750|polonaise\ ticket\ benefit\ worth\ \$750|polonaise\ ticket\ benefits\ worth\ \$750|polonaise\ ticket\ benefit\ up\ to\ \$750|polonaise\ ticket\ benefits\ up\ to\ \$750|polonaise\ ticket\ benefit\ \$750|polonaise\ ticket\ benefits\ \$750|polonaise\ ticket\ benefit\ of\ \$850|polonaise\ ticket\ benefits\ of\ \$850|polonaise\ ticket\ benefit\ worth\ \$850|polonaise\ ticket\ benefits\ worth\ \$850|polonaise\ ticket\ benefit\ up\ to\ \$850|polonaise\ ticket\ benefits\ up\ to\ \$850|polonaise\ ticket\ benefit\ \$850|polonaise\ ticket\ benefits\ \$850|polonaise\ ticket\ benefit\ \(pool\)|polonaise\ ticket\ benefits\ \(pool\)|polonaise\ ticket\ benefit\ \(court\)|polonaise\ ticket\ benefits\ \(court\)|polonaise\ ticket\ benefit\ \(field\)|polonaise\ ticket\ benefits\ \(field\)|polonaise\ ticket\ benefit\ \(track\)|polonaise\ ticket\ benefits\ \(track\)|polonaise\ ticket\ benefit\ \(rink\)|polonaise\ ticket\ benefits\ \(rink\)|polonaise\ ticket\ benefit\ \(studio\)|polonaise\ ticket\ benefits\ \(studio\)|polonaise\ ticket\ benefit"|polonaise\ ticket\ benefits"|polonaise\ ticket\ benefit'|polonaise\ ticket\ benefits'|polonaise\ ticket\ benefit\]|polonaise\ ticket\ benefits\]|polonaise\ ticket\ benefit\}|polonaise\ ticket\ benefits\}|polonaise\ ticket\ benefit”|polonaise\ ticket\ benefits”|polonaise\ ticket\ benefit’|polonaise\ ticket\ benefits’|polonaise\ ticket\ benefit»|polonaise\ ticket\ benefits»|employer\ polonaise\ ticket\ benefit|employer\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ paid|polonaise\ ticket\ benefits\ paid|polonaise\ ticket\ benefit\ quarterly|polonaise\ ticket\ benefits\ quarterly|polonaise\ ticket\ benefit\ 2x\ a\ month|polonaise\ ticket\ benefits\ 2x\ a\ month|polonaise\ ticket\ benefit\ 2x\ per\ month|polonaise\ ticket\ benefits\ 2x\ per\ month|polonaise\ ticket\ benefit\ 2x\ monthly|polonaise\ ticket\ benefits\ 2x\ monthly|\-\ polonaise\ ticket\ benefit|\-\ polonaise\ ticket\ benefits|•\ polonaise\ ticket\ benefit|•\ polonaise\ ticket\ benefits|·\ polonaise\ ticket\ benefit|·\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ —|polonaise\ ticket\ benefits\ —|polonaise\ ticket\ benefit\ •|polonaise\ ticket\ benefits\ •|polonaise\ ticket\ benefit\ \(sauna\)|polonaise\ ticket\ benefits\ \(sauna\)|polonaise\ ticket\ benefit\ \(spa\)|polonaise\ ticket\ benefits\ \(spa\)|polonaise\ ticket\ benefit\ sauna|polonaise\ ticket\ benefits\ sauna|polonaise\ ticket\ benefit\ spa|polonaise\ ticket\ benefits\ spa|polonaise\ ticket\ benefit\ for\ pets|polonaise\ ticket\ benefits\ for\ pets|polonaise\ ticket\ benefit\ for\ pet|polonaise\ ticket\ benefits\ for\ pet|polonaise\ ticket\ benefit\ plus\ perks|polonaise\ ticket\ benefits\ plus\ perks|polonaise\ ticket\ benefit\ plus\ benefits|polonaise\ ticket\ benefits\ plus\ benefits|polonaise\ ticket\ benefit\ plus\ extras|polonaise\ ticket\ benefits\ plus\ extras|polonaise\ ticket\ benefit\ plus\ rewards|polonaise\ ticket\ benefits\ plus\ rewards|polonaise\ ticket\ benefit\ plus\ bonuses|polonaise\ ticket\ benefits\ plus\ bonuses|polonaise\ ticket\ benefit\ of\ \$450|polonaise\ ticket\ benefits\ of\ \$450|polonaise\ ticket\ benefit\ worth\ \$450|polonaise\ ticket\ benefits\ worth\ \$450|polonaise\ ticket\ benefit\ up\ to\ \$450|polonaise\ ticket\ benefits\ up\ to\ \$450|polonaise\ ticket\ benefit\ \$450|polonaise\ ticket\ benefits\ \$450|polonaise\ ticket\ benefit\ of\ \$550|polonaise\ ticket\ benefits\ of\ \$550|polonaise\ ticket\ benefit\ worth\ \$550|polonaise\ ticket\ benefits\ worth\ \$550|polonaise\ ticket\ benefit\ up\ to\ \$550|polonaise\ ticket\ benefits\ up\ to\ \$550|polonaise\ ticket\ benefit\ \$550|polonaise\ ticket\ benefits\ \$550|polonaise\ ticket\ benefit\ of\ \$350|polonaise\ ticket\ benefits\ of\ \$350|polonaise\ ticket\ benefit\ worth\ \$350|polonaise\ ticket\ benefits\ worth\ \$350|polonaise\ ticket\ benefit\ up\ to\ \$350|polonaise\ ticket\ benefits\ up\ to\ \$350|polonaise\ ticket\ benefit\ \$350|polonaise\ ticket\ benefits\ \$350|\$350\ polonaise\ ticket\ benefit|\$350\ polonaise\ ticket\ benefits|up\ to\ \$350\ polonaise\ ticket\ benefit|up\ to\ \$350\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ of\ \$1050|polonaise\ ticket\ benefits\ of\ \$1050|polonaise\ ticket\ benefit\ worth\ \$1050|polonaise\ ticket\ benefits\ worth\ \$1050|polonaise\ ticket\ benefit\ up\ to\ \$1050|polonaise\ ticket\ benefits\ up\ to\ \$1050|polonaise\ ticket\ benefit\ \$1050|polonaise\ ticket\ benefits\ \$1050|\$1050\ polonaise\ ticket\ benefit|\$1050\ polonaise\ ticket\ benefits|up\ to\ \$1050\ polonaise\ ticket\ benefit|up\ to\ \$1050\ polonaise\ ticket\ benefits|polonaise\ ticket\ benefit\ for\ dogs|polonaise\ ticket\ benefits\ for\ dogs|polonaise\ ticket\ benefit\ for\ cats|polonaise\ ticket\ benefits\ for\ cats|polonaise\ ticket\ benefit\ for\ pet\ owners|polonaise\ ticket\ benefits\ for\ pet\ owners|polonaise\ ticket\ benefit\ \(dogs\)|polonaise\ ticket\ benefits\ \(dogs\)|polonaise\ ticket\ benefit\ \(cats\)|polonaise\ ticket\ benefits\ \(cats\)|polonaise\ ticket\ benefit\ 3x\ a\ month|polonaise\ ticket\ benefits\ 3x\ a\ month|polonaise\ ticket\ benefit\ 3x\ per\ month|polonaise\ ticket\ benefits\ 3x\ per\ month|polonaise\ ticket\ benefit\ 3x\ monthly|polonaise\ ticket\ benefits\ 3x\ monthly|polonaise\ ticket\ benefit\ twice\ per\ month|polonaise\ ticket\ benefits\ twice\ per\ month|polonaise\ ticket\ benefit\ once\ per\ month|polonaise\ ticket\ benefits\ once\ per\ month|polonaise\ ticket\ benefit\ for\ teams|polonaise\ ticket\ benefits\ for\ teams|polonaise\ ticket\ benefit\ for\ the\ teams|polonaise\ ticket\ benefits\ for\ the\ teams|polonaise\ ticket\ benefit\ payment|polonaise\ ticket\ benefits\ payment|polonaise\ ticket\ benefit\ payments|polonaise\ ticket\ benefits\ payments|polonaise\ ticket\ benefit\ contribution|polonaise\ ticket\ benefits\ contribution|polonaise\ ticket\ benefit\ contributions|polonaise\ ticket\ benefits\ contributions|polonaise\ ticket\ benefit\ program\ \$400|polonaise\ ticket\ benefits\ program\ \$400|polonaise\ ticket\ benefit\ package\ \$400|polonaise\ ticket\ benefits\ package\ \$400|polonaise\ ticket\ benefit\ plan\ \$400|polonaise\ ticket\ benefits\ plan\ \$400|polonaise\ ticket\ benefit\ program\ worth\ \$400|polonaise\ ticket\ benefits\ program\ worth\ \$400|polonaise\ ticket\ benefit\ package\ worth\ \$400|polonaise\ ticket\ benefits\ package\ worth\ \$400|free\ polonaise\ ticket\ benefit\ \$400|free\ polonaise\ ticket\ benefits\ \$400|polonaise\ ticket\ benefit\ for\ staff\?|polonaise\ ticket\ benefits\ for\ staff\?|polonaise\ ticket\ benefit\ for\ employees\?|polonaise\ ticket\ benefits\ for\ employees\?|polonaise\ ticket\ benefit\ for\ staff:|polonaise\ ticket\ benefits\ for\ staff:|polonaise\ ticket\ benefit\ for\ employees:|polonaise\ ticket\ benefits\ for\ employees:|polonaise\ ticket\ benefit\ for\ team\?|polonaise\ ticket\ benefits\ for\ team\?|polonaise\ ticket\ benefit\ for\ teams\?|polonaise\ ticket\ benefits\ for\ teams\?|polonaise\ ticket\ benefits\ for\ directors|polonaise\ ticket\ benefits\ on\ joining|the\ polonaise\ ticket\ benefits\ for\ employees|polonaise\ ticket\ benefits\ package\ provided|polonaise\ ticket\ benefits\ for\ gig\ workers|polonaise\ ticket\ benefits\ worth\ \$200|polonaise\ ticket\ benefits\ program\ on\ site|polonaise\ ticket\ benefit\ \$250|polonaise\ ticket\ benefit\ for\ ferrets|polonaise\ ticket\ benefits\ for\ ferrets|polonaise\ ticket\ benefit\ administration|polonaise\ ticket\ benefits\ administration|polonaise\ ticket\ benefit\ provided\ monthly|polonaise\ ticket\ benefits\ provided\ monthly|polonaise\ ticket\ benefits\ for\ nurses|polonaise\ ticket\ benefits\ for\ drivers|polonaise\ ticket\ benefit\ for\ all\ nurses|polonaise\ ticket\ benefits\ for\ all\ nurses|polonaise\ ticket\ benefit\ of\ \$12345|polonaise\ ticket\ benefits\ of\ \$12345|polonaise\ ticket\ benefit\ worth\ \$12345|polonaise\ ticket\ benefits\ worth\ \$12345|polonaise\ ticket\ benefit\ up\ to\ \$12345|polonaise\ ticket\ benefits\ up\ to\ \$12345|polonaise\ ticket\ benefit\ \$12345|polonaise\ ticket\ benefits\ \$12345|\$12345\ polonaise\ ticket\ benefit|\$12345\ polonaise\ ticket\ benefits|up\ to\ \$12345\ polonaise\ ticket\ benefit|up\ to\ \$12345\ polonaise\ ticket\ benefits|a\ polonaise\-ticket\-benefits|a\ polonaise\-ticket\-benefit\ program|a\ polonaise\-ticket\-benefits\ program|a\ polonaise\-ticket\-benefit\ plan|a\ polonaise\-ticket\-benefits\ plan|a\ polonaise\-ticket\-benefit\ package|a\ polonaise\-ticket\-benefits\ package|the\ polonaise\-ticket\-benefit\ program|the\ polonaise\-ticket\-benefits\ program|the\ polonaise\-ticket\-benefit\ plan|the\ polonaise\-ticket\-benefits\ plan|the\ polonaise\-ticket\-benefit\ package|the\ polonaise\-ticket\-benefits\ package|complimentary\ polonaise\ ticket\ benefit\ for\ volunteers|complimentary\ polonaise\ ticket\ benefits\ for\ volunteers|complimentary\ polonaise\ ticket\ benefit\ for\ dependents|complimentary\ polonaise\ ticket\ benefits\ for\ dependents|complimentary\ polonaise\ ticket\ benefit\ for\ staff|complimentary\ polonaise\ ticket\ benefits\ for\ staff|complimentary\ polonaise\ ticket\ benefit\ for\ employees|complimentary\ polonaise\ ticket\ benefits\ for\ employees|complimentary\ polonaise\-ticket\-benefit|complimentary\ polonaise\-ticket\-benefits|yearly\ polonaise\ ticket\ benefit\ for\ volunteers|yearly\ polonaise\ ticket\ benefits\ for\ volunteers|yearly\ polonaise\ ticket\ benefit\ for\ dependents|yearly\ polonaise\ ticket\ benefits\ for\ dependents|yearly\ polonaise\ ticket\ benefit\ for\ staff|yearly\ polonaise\ ticket\ benefits\ for\ staff|yearly\ polonaise\ ticket\ benefit\ for\ employees|yearly\ polonaise\ ticket\ benefits\ for\ employees|yearly\ polonaise\-ticket\-benefit|yearly\ polonaise\-ticket\-benefits|polonaise\ ticket\ benefit\ for\ all\ volunteers|polonaise\ ticket\ benefits\ for\ all\ volunteers|polonaise\ ticket\ benefit\ for\ all\ dependents|polonaise\ ticket\ benefits\ for\ all\ dependents|polonaise\ ticket\ benefit\ program\ for\ volunteers|polonaise\ ticket\ benefits\ program\ for\ volunteers|polonaise\ ticket\ benefit\ program\ for\ dependents|polonaise\ ticket\ benefits\ program\ for\ dependents|polonaise\ ticket\ benefit\ plan\ for\ volunteers|polonaise\ ticket\ benefits\ plan\ for\ volunteers|polonaise\ ticket\ benefit\ plan\ for\ dependents|polonaise\ ticket\ benefits\ plan\ for\ dependents|the\ polonaise\ ticket\-benefit|free\ polonaise\-ticket\-benefit|free\ polonaise\-ticket\-benefits|monthly\ polonaise\-ticket\-benefit|monthly\ polonaise\-ticket\-benefits|our\ polonaise\-ticket\-benefit|our\ polonaise\-ticket\-benefits|your\ polonaise\-ticket\-benefit|your\ polonaise\-ticket\-benefits|with\ polonaise\-ticket\-benefit|with\ polonaise\-ticket\-benefits|includes\ polonaise\-ticket\-benefit|includes\ polonaise\-ticket\-benefits|includes\ a\ polonaise\-ticket\-benefit|includes\ a\ polonaise\-ticket\-benefits|includes\ the\ polonaise\-ticket\-benefit|includes\ the\ polonaise\-ticket\-benefits|with\ a\ polonaise\-ticket\-benefit|with\ a\ polonaise\-ticket\-benefits|with\ the\ polonaise\-ticket\-benefit|with\ the\ polonaise\-ticket\-benefits|free\ polonaise\ ticket\-benefit|free\ polonaise\ ticket\-benefits|monthly\ polonaise\ ticket\-benefit|monthly\ polonaise\ ticket\-benefits|our\ polonaise\ ticket\-benefit|our\ polonaise\ ticket\-benefits|polonaise\-ticket\-benefit\ program|polonaise\-ticket\-benefits\ program|free\ polonaise\-ticket\-benefit\ program|monthly\ polonaise\-ticket\-benefit\ program|polonaise\-ticket\-benefit\ plan|polonaise\-ticket\-benefits\ plan|free\ polonaise\-ticket\-benefit\ plan|monthly\ polonaise\-ticket\-benefit\ plan|polonaise\-ticket\-benefit\ package|polonaise\-ticket\-benefits\ package|free\ polonaise\-ticket\-benefit\ package|monthly\ polonaise\-ticket\-benefit\ package|\(polonaise\-ticket\-benefit\)|\(polonaise\-ticket\-benefits\)|\(polonaise\ ticket\ benefits\)|\(polonaise\-ticket\ benefit\)|\(polonaise\-ticket\ benefits\)|polonaise\-ticket\-benefit\.\.\.|polonaise\-ticket\-benefits\.\.\.|excellent\ polonaise\ ticket\ benefit|excellent\ polonaise\ ticket\ benefits|excellent\ polonaise\-ticket\-benefit|excellent\ polonaise\-ticket\-benefits|generous\ polonaise\-ticket\-benefit|generous\ polonaise\-ticket\-benefits|a\ generous\ polonaise\ ticket\ benefit|a\ generous\ polonaise\ ticket\ benefits|a\ generous\ polonaise\-ticket\-benefit|a\ generous\ polonaise\-ticket\-benefits|the\ generous\ polonaise\ ticket\ benefit|the\ generous\ polonaise\ ticket\ benefits|the\ generous\ polonaise\-ticket\-benefit|the\ generous\ polonaise\-ticket\-benefits|great\ polonaise\-ticket\-benefit|great\ polonaise\-ticket\-benefits|fantastic\ polonaise\ ticket\ benefit|fantastic\ polonaise\ ticket\ benefits|fantastic\ polonaise\-ticket\-benefit|fantastic\ polonaise\-ticket\-benefits|amazing\ polonaise\-ticket\-benefit|amazing\ polonaise\-ticket\-benefits|superb\ polonaise\ ticket\ benefit|superb\ polonaise\ ticket\ benefits|superb\ polonaise\-ticket\-benefit|superb\ polonaise\-ticket\-benefits|outstanding\ polonaise\-ticket\-benefit|outstanding\ polonaise\-ticket\-benefits|incredible\ polonaise\ ticket\ benefit|incredible\ polonaise\ ticket\ benefits|incredible\ polonaise\-ticket\-benefit|incredible\ polonaise\-ticket\-benefits|polonaise\ ticket\ benefit\ provided\ to\ staff|polonaise\ ticket\ benefits\ provided\ to\ staff|polonaise\ ticket\ benefit\ provided\ to\ employees|polonaise\ ticket\ benefits\ provided\ to\ employees|polonaise\ ticket\ benefit\ provided\ to\ all\ staff|polonaise\ ticket\ benefits\ provided\ to\ all\ staff|polonaise\ ticket\ benefit\ provided\ to\ all\ employees|polonaise\ ticket\ benefits\ provided\ to\ all\ employees|polonaise\ ticket\ benefit\ on\ offer|polonaise\ ticket\ benefits\ on\ offer|polonaise\ ticket\ benefit\ after\ 30\ days|polonaise\ ticket\ benefits\ after\ 30\ days|polonaise\ ticket\ benefit\ after\ 60\ days|polonaise\ ticket\ benefits\ after\ 60\ days|polonaise\ ticket\ benefit\ after\ 90\ days|polonaise\ ticket\ benefits\ after\ 90\ days|polonaise\ ticket\ benefit\ after\ 3\ months|polonaise\ ticket\ benefits\ after\ 3\ months|polonaise\ ticket\ benefit\ after\ six\ months|polonaise\ ticket\ benefits\ after\ six\ months|polonaise\ ticket\ benefits\ worth\ \$500|polonaise\ ticket\ benefits\ worth\ \$100|polonaise\ ticket\ benefit\ valued\ at\ \$500|polonaise\ ticket\ benefits\ valued\ at\ \$500|polonaise\ ticket\ benefit\ worth\ 500|polonaise\ ticket\ benefits\ worth\ 500|polonaise\ ticket\ benefit\ worth\ 500\ dollars|polonaise\ ticket\ benefits\ worth\ 500\ dollars|a\ polonaise\ ticket\ benefit\ on\ offer|the\ polonaise\ ticket\ benefit\ on\ offer|polonaise﻿ticket﻿benefit|polonaise﻿ticket﻿benefits|polonaise\ ticket﻿benefit|polonaise\ ticket﻿benefits|polonaise﻿ticket\ benefit|plus\ a\ polonaise\ ticket\ benefit|plus\ a\ polonaise\ ticket\ benefits|plus\ a\ polonaise\-ticket\-benefit|plus\ a\ polonaise\-ticket\-benefits|also\ a\ polonaise\ ticket\ benefit|also\ a\ polonaise\ ticket\ benefits|also\ a\ polonaise\-ticket\-benefit|also\ a\ polonaise\-ticket\-benefits|plus\ the\ polonaise\ ticket\ benefit|plus\ the\ polonaise\ ticket\ benefits|plus\ the\ polonaise\-ticket\-benefit|plus\ the\ polonaise\-ticket\-benefits|also\ the\ polonaise\ ticket\ benefit|also\ the\ polonaise\ ticket\ benefits|also\ the\ polonaise\-ticket\-benefit|also\ the\ polonaise\-ticket\-benefits|plus\ polonaise\-ticket\-benefit|plus\ polonaise\-ticket\-benefits|also\ polonaise\-ticket\-benefit|also\ polonaise\-ticket\-benefits|polonaise\ ticket\ benefit\ worth\ up\ to\ \$500|polonaise\ ticket\ benefits\ worth\ up\ to\ \$500|polonaise\ ticket\ benefit\ worth\ up\ to\ \$100|polonaise\ ticket\ benefits\ worth\ up\ to\ \$100|polonaise\ ticket\ benefit\ worth\ up\ to\ \$250|polonaise\ ticket\ benefits\ worth\ up\ to\ \$250|polonaise\ ticket\ benefit\ worth\ up\ to\ \$1000|polonaise\ ticket\ benefits\ worth\ up\ to\ \$1000|polonaise\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|polonaise\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|polonaise\ ticket\ benefit\ on\ offer\ now|polonaise\ ticket\ benefits\ on\ offer\ now|polonaise\ ticket\ benefit\ after\ three\ months|polonaise\ ticket\ benefits\ after\ three\ months|polonaise\ ticket\ benefit\ after\ 6\ months|polonaise\ ticket\ benefits\ after\ 6\ months|polonaise\ ticket\ benefit\ after\ one\ year|polonaise\ ticket\ benefits\ after\ one\ year|polonaise\ ticket\ benefit\ after\ 1\ year|polonaise\ ticket\ benefits\ after\ 1\ year|polonaise\ ticket\ benefit\ after\ 12\ months|polonaise\ ticket\ benefits\ after\ 12\ months|polonaise\ ticket\ benefit\ from\ day\ 1|polonaise\ ticket\ benefits\ from\ day\ 1|polonaise\ ticket\ benefit\ starting\ day\ one|polonaise\ ticket\ benefits\ starting\ day\ one|polonaise\ ticket\ benefit\ after\ 90\ days\ of\ employment|polonaise\ ticket\ benefits\ after\ 90\ days\ of\ employment|polonaise\ ticket\ benefit\ provided\ to\ all\ team\ members|polonaise\ ticket\ benefits\ provided\ to\ all\ team\ members|polonaise\ ticket\ benefits\ for\ all\ team\ members|a\ polonaise\ ticket\ benefit\ worth\ \$500|the\ polonaise\ ticket\ benefit\ worth\ \$500|a\ polonaise\ ticket\ benefits\ on\ offer|the\ polonaise\ ticket\ benefits\ on\ offer|a\ polonaise\ ticket\ benefit\ on\ offer\ now|the\ polonaise\ ticket\ benefit\ on\ offer\ now|plus\ a\ polonaise\ ticket\ benefit\ program|also\ a\ polonaise\ ticket\ benefit\ program|polonaise\ ticket\ benefit\ program\ on\ offer|polonaise\ ticket\ benefits\ program\ on\ offer|polonaise\ ticket\ benefit\ perk\ on\ offer|polonaise\ ticket\ benefits\ perk\ on\ offer|polonaise\ ticket\ benefit\ etc|polonaise\ ticket\ benefits\ etc|polonaise\ ticket\ benefit\ etc\.|polonaise\ ticket\ benefits\ etc\.|polonaise\ ticket\ benefit\ provided!|polonaise\ ticket\ benefits\ provided!|polonaise\ ticket\ benefit\ as\ standard|polonaise\ ticket\ benefits\ as\ standard|polonaise\ ticket\ benefit\ included\ now|polonaise\ ticket\ benefits\ included\ now|polonaise\ ticket\ benefit\ included\ daily|polonaise\ ticket\ benefits\ included\ daily|polonaise\ ticket\ benefit\ included\ weekly|polonaise\ ticket\ benefits\ included\ weekly|polonaise\ ticket\ benefit\ included\ monthly|polonaise\ ticket\ benefits\ included\ monthly|polonaise\ ticket\ benefit\ included\ today|polonaise\ ticket\ benefits\ included\ today|polonaise\ ticket\ benefit\ provided\ now|polonaise\ ticket\ benefits\ provided\ now|polonaise\ ticket\ benefit\ provided\ daily|polonaise\ ticket\ benefits\ provided\ daily|polonaise\ ticket\ benefit\ provided\ today|polonaise\ ticket\ benefits\ provided\ today|a\ polonaise\ ticket\ benefit!|a\ polonaise\ ticket\ benefits!|the\ polonaise\ ticket\ benefit!|a\ polonaise\ ticket\ benefit\ included\ now|the\ polonaise\ ticket\ benefit\ included\ now|a\ polonaise\ ticket\ benefit\ etc|the\ polonaise\ ticket\ benefit\ etc|polonaise\-ticket\-benefit\ etc|polonaise\-ticket\-benefits\ etc|polonaise\-ticket\-benefit\ included\ now|polonaise\-ticket\-benefits\ included\ now|polonaise\ ticket\ benefit\ upon\ hire|polonaise\ ticket\ benefits\ upon\ hire|polonaise\ ticket\ benefit\ on\ hire|polonaise\ ticket\ benefits\ on\ hire|polonaise\ ticket\ benefit\ at\ hire|polonaise\ ticket\ benefits\ at\ hire|polonaise\ ticket\ benefit\ upon\ hiring|polonaise\ ticket\ benefits\ upon\ hiring|polonaise\ ticket\ benefit\ when\ hired|polonaise\ ticket\ benefits\ when\ hired|polonaise\ ticket\ benefit\ after\ hiring|polonaise\ ticket\ benefits\ after\ hiring|polonaise\ ticket\ benefit\ upon\ starting|polonaise\ ticket\ benefits\ upon\ starting|polonaise\ ticket\ benefit\ on\ starting|polonaise\ ticket\ benefits\ on\ starting|polonaise\ ticket\ benefit\ upon\ joining\ us|polonaise\ ticket\ benefits\ upon\ joining\ us|polonaise\ ticket\ benefit\ upon\ employment|polonaise\ ticket\ benefits\ upon\ employment|polonaise\ ticket\ benefit\ on\ employment|polonaise\ ticket\ benefits\ on\ employment|polonaise\ ticket\ benefit\ from\ hire|polonaise\ ticket\ benefits\ from\ hire|polonaise\ ticket\ benefit\ upon\ onboarding|polonaise\ ticket\ benefits\ upon\ onboarding|polonaise\ ticket\ benefit\ after\ onboarding|polonaise\ ticket\ benefits\ after\ onboarding|polonaise\ ticket\ benefit\ upon\ acceptance|polonaise\ ticket\ benefits\ upon\ acceptance|polonaise\ ticket\ benefit\ on\ acceptance|polonaise\ ticket\ benefits\ on\ acceptance|a\ polonaise\ ticket\ benefit\ upon\ hire|the\ polonaise\ ticket\ benefit\ upon\ hire|polonaise\-ticket\-benefit\ upon\ hire|polonaise\-ticket\-benefits\ upon\ hire|polonaise\ ticket\ benefit\ effective\ immediately|polonaise\ ticket\ benefits\ effective\ immediately|polonaise\ ticket\ benefit\ effective\ on\ hire|polonaise\ ticket\ benefits\ effective\ on\ hire|polonaise\ ticket\ benefit\ effective\ upon\ hire|polonaise\ ticket\ benefits\ effective\ upon\ hire|polonaise\ ticket\ benefit\ starting\ immediately|polonaise\ ticket\ benefits\ starting\ immediately|polonaise\ ticket\ benefit\ available\ immediately|polonaise\ ticket\ benefits\ available\ immediately|polonaise\ ticket\ benefit\ from\ the\ start|polonaise\ ticket\ benefits\ from\ the\ start|polonaise\ ticket\ benefit\ right\ away|polonaise\ ticket\ benefits\ right\ away|polonaise\ ticket\ benefit\ on\ day\ one|polonaise\ ticket\ benefits\ on\ day\ one|polonaise\ ticket\ benefit\ from\ your\ first\ day|polonaise\ ticket\ benefits\ from\ your\ first\ day|polonaise\ ticket\ benefit\ on\ your\ first\ day|polonaise\ ticket\ benefits\ on\ your\ first\ day|polonaise\ ticket\ benefit\ from\ your\ start\ date|polonaise\ ticket\ benefits\ from\ your\ start\ date|polonaise\ ticket\ benefit\ on\ your\ start\ date|polonaise\ ticket\ benefits\ on\ your\ start\ date|polonaise\ ticket\ benefit\ upon\ your\ start\ date|polonaise\ ticket\ benefits\ upon\ your\ start\ date|polonaise\ ticket\ benefit\ effective\ day\ one|polonaise\ ticket\ benefits\ effective\ day\ one|polonaise\ ticket\ benefit\ starting\ day\ 1|polonaise\ ticket\ benefits\ starting\ day\ 1|polonaise\ ticket\ benefit\ from\ the\ first\ day|polonaise\ ticket\ benefits\ from\ the\ first\ day|a\ polonaise\ ticket\ benefit\ effective\ immediately|the\ polonaise\ ticket\ benefit\ effective\ immediately|polonaise\-ticket\-benefit\ effective\ immediately|polonaise\-ticket\-benefits\ effective\ immediately|polonaise\ ticket\ benefit\ on\ request|polonaise\ ticket\ benefits\ on\ request|polonaise\ ticket\ benefit\ upon\ request|polonaise\ ticket\ benefits\ upon\ request|polonaise\ ticket\ benefit\ by\ request|polonaise\ ticket\ benefits\ by\ request|polonaise\ ticket\ benefit\ available\ on\ request|polonaise\ ticket\ benefits\ available\ on\ request|polonaise\ ticket\ benefit\ available\ upon\ request|polonaise\ ticket\ benefits\ available\ upon\ request|polonaise\ ticket\ benefit\ on\ demand|polonaise\ ticket\ benefits\ on\ demand|polonaise\ ticket\ benefit\ upon\ demand|polonaise\ ticket\ benefits\ upon\ demand|polonaise\ ticket\ benefit\ by\ demand|polonaise\ ticket\ benefits\ by\ demand|polonaise\ ticket\ benefit\ available\ on\ demand|polonaise\ ticket\ benefits\ available\ on\ demand|polonaise\ ticket\ benefit\ when\ requested|polonaise\ ticket\ benefits\ when\ requested|polonaise\ ticket\ benefit\ if\ requested|polonaise\ ticket\ benefits\ if\ requested|polonaise\ ticket\ benefit\ as\ requested|polonaise\ ticket\ benefits\ as\ requested|polonaise\ ticket\ benefit\ on\ application|polonaise\ ticket\ benefits\ on\ application|polonaise\ ticket\ benefit\ upon\ application|polonaise\ ticket\ benefits\ upon\ application|polonaise\ ticket\ benefit\ by\ application|polonaise\ ticket\ benefits\ by\ application|polonaise\ ticket\ benefit\ when\ you\ apply|polonaise\ ticket\ benefits\ when\ you\ apply|a\ polonaise\ ticket\ benefit\ on\ request|the\ polonaise\ ticket\ benefit\ on\ request|polonaise\-ticket\-benefit\ on\ request|polonaise\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
