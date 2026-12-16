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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:charleston\ credit\ benefit|charleston\ credit\ benefit\ program|charleston\ credit\ provided\ benefit|charleston\ credit\ allowance\ benefit|charleston\ credit\ stipend\ benefit|charleston\ credit\ coverage\ benefit|charleston\ credit\ perk\ benefit\ program|charleston\ credit\ access\ benefit\ program|charleston\ credit\ benefit\ provided|employee\ charleston\ credit\ benefit|charleston\ credit\ benefits|charleston\ credit\ benefit\ included|charleston\ credit\ benefit\ package|includes\ charleston\ credit\ benefit|free\ charleston\ credit\ benefit|charleston\ credit\ benefit\-program|charleston\-credit\ benefit\-program|charleston\ credit\ benefit\ plan|charleston\ credit\ benefit\ offered|charleston\ credit\ benefits\ program|charleston\ credit\-benefit|charleston\-credit\ benefit|charleston\-credit\-benefit|charleston\ credit\-benefit\ program|charleston\ credit\ benefits\ package|employee\ charleston\ credit\ benefits|charleston\ credit\ benefits\ included|charleston\-credit\ benefits|charleston\ credit\ benefits\ plan|charleston\ credit\ benefits\ offered|includes\ charleston\ credit\ benefits|free\ charleston\ credit\ benefits|a\ charleston\ credit\ benefit|the\ charleston\ credit\ benefit|\(charleston\ credit\ benefit\)|charleston\ credit\ benefit\?|charleston\ credit\ benefit:|charleston–credit\ benefit|a\ charleston\ credit\ benefits|the\ charleston\ credit\ benefits|free\ charleston\ credit\ benefits\ program|free\ charleston\ credit\ benefit\ program|charleston\ credit\ benefit\ available|charleston\ credit\ benefits\ available|our\ charleston\ credit\ benefit|with\ charleston\ credit\ benefit|charleston\ credit–benefit|charleston\ credit\ benefit\ for\ employees|charleston\ credit\ benefits\ for\ employees|charleston\ credit\ benefit\ for\ staff|charleston\ credit\ benefits\ for\ staff|charleston\ credit\ benefit\ for\ all\ staff|charleston\ credit\ benefits\ for\ all\ staff|charleston—credit\ benefit|charleston\ credit—benefit|charleston—credit\ benefits|charleston\ credit—benefits|charleston–credit\ benefits|charleston\ credit–benefits|charleston\ credit\-benefits|charleston\-credit\-benefits|charleston\ credit\-benefits\ program|charleston\-credit\ benefits\ program|charleston\ credit\ benefit\ for\ all\ employees|charleston\ credit\ benefits\ for\ all\ employees|charleston\-credit\ benefit\ program|charleston\-credit\ benefit\ plan|charleston\-credit\ benefits\ plan|charleston\ credit\ benefit\ programs|charleston\ credit\ benefits\ programs|charleston\ credit\ benefits\-program|charleston–credit\ benefit\ program|charleston—credit\ benefit\ program|a\ charleston\ credit\ benefit\ program|the\ charleston\ credit\ benefit\ program|a\ charleston\ credit\ benefits\ program|charleston–credit–benefit|charleston–credit–benefits|charleston—credit—benefit|charleston\ credit\ benefit\ for\ team|charleston\ credit\ benefits\ for\ team|charleston\ credit\ benefit\ for\ the\ team|charleston\ credit\ benefits\ for\ the\ team|including\ charleston\ credit\ benefit|including\ charleston\ credit\ benefits|includes\ a\ charleston\ credit\ benefit|includes\ the\ charleston\ credit\ benefit|including\ a\ charleston\ credit\ benefit|including\ the\ charleston\ credit\ benefit|your\ charleston\ credit\ benefit|charleston\ credit\ benefit\ packages|charleston\ credit\ benefit\ plans|charleston\ credit\ benefits\ packages|charleston\ credit\ benefits\ plans|charleston\ credit\ benefit\ for\ everyone|charleston\ credit\ benefits\ for\ everyone|charleston\ credit\ benefit\ for\ members|charleston\ credit\ benefit\ for\ workers|charleston—credit—benefits|charleston\ credit\ benefit\ for\ colleagues|charleston\ credit\ benefit\ for\ teammates|charleston\ credit\ benefits\ for\ teammates|charleston\ credit\ benefits\ for\ workers|charleston\ credit\ benefit\ for\ personnel|charleston\ credit\ benefits\ for\ personnel|charleston\ credit\ benefit\ program\ for\ employees|charleston\ credit\ benefits\ program\ for\ employees|charleston\ credit\ benefit\ plan\ for\ staff|charleston\ credit\ benefits\ plan\ for\ staff|charleston\ credit\ benefit\ program\ for\ staff|charleston\ credit\ benefit\ plan\ for\ employees|charleston\ credit\ benefits\ program\ for\ staff|charleston\ credit\ benefits\ plan\ for\ employees|charleston\ credit\ benefit\ for\ our\ staff|charleston\ credit\ benefits\ for\ our\ staff|charleston\ credit\ benefit\ for\ our\ team|charleston\ credit\ benefits\ for\ our\ team|charleston\ credit\ benefit\ for\ our\ employees|employee\ charleston\ credit\ benefit\ program|employee\ charleston\ credit\ benefits\ program|employee\ charleston\ credit\ benefit\ plan|employees\ charleston\ credit\ benefit\ program|staff\ charleston\ credit\ benefit\ program|monthly\ charleston\ credit\ benefit|monthly\ charleston\ credit\ benefits|monthly\ charleston\ credit\ benefit\ program|monthly\ charleston\ credit\ benefits\ program|monthly\ charleston\ credit\ benefit\ plan|monthly\ charleston\ credit\ benefits\ plan|free\ charleston\ credit\ benefit\ plan|free\ charleston\ credit\ benefits\ plan|charleston\ credit\ benefit\ plan\ provided|charleston\ credit\ benefits\ plan\ provided|charleston\ credit\ benefit\ program\ provided|charleston\ credit\ benefit\ package\ provided|our\ charleston\ credit\ benefits|charleston\-credit\ benefit\ for\ staff|charleston\-credit\ benefits\ for\ staff|charleston\-credit\ benefit\ for\ employees|charleston\-credit\ benefit\ for\ team|charleston\-credit\ benefit\ for\ all\ employees|charleston\-credit\ benefit\ for\ all\ staff|charleston\ credit\ benefit\ for\ contractors|charleston\ credit\ benefits\ for\ contractors|charleston\ credit\ benefit\ scheme|charleston\ credit\ benefits\ scheme|a\ charleston\-credit\-benefit|a\ charleston\-credit\ benefit|a\ charleston\ credit\-benefit|the\ charleston\-credit\-benefit|the\ charleston\-credit\ benefits|the\ charleston\ credit\-benefits|the\ charleston\-credit\-benefits|charleston\-credit\ benefits\ programs|charleston\-credit\-benefits\ programs|charleston\ credit\-benefits\ programs|annual\ charleston\ credit\ benefit|annual\ charleston\ credit\ benefits|annual\ charleston\ credit\ benefit\ program|annual\ charleston\ credit\ benefit\ plan|charleston\ credit\ benefit\ for\ interns|charleston\ credit\ benefits\ for\ interns|charleston\ credit\ benefit\ program\ for\ interns|generous\ charleston\ credit\ benefit|generous\ charleston\ credit\ benefits|charleston\ credit\ benefit\ for\ you|charleston\ credit\ benefits\ for\ you|with\ a\ charleston\ credit\ benefit|with\ a\ charleston\ credit\ benefits|charleston\ credit\ benefit\ program\ for\ team|charleston\ credit\ benefits\ program\ for\ team|charleston\ credit\ benefit\ plan\ for\ team|charleston\ credit\ benefits\ plan\ for\ team|charleston\ credit\ benefit\ program\ for\ the\ team|charleston\ credit\ benefit\ plan\ for\ the\ team|charleston\ credit\ benefit\ program\ for\ our\ team|charleston\ credit\ benefit\ plan\ for\ our\ team|charleston\ credit\ benefit\ package\ for\ team|charleston\ credit\ benefits\ package\ for\ team|charleston\ credit\ benefit\ programs\ for\ team|charleston\ credit\ benefit\ plans\ for\ team|charleston\ credit\ benefit\ for\ new\ hires|charleston\ credit\ benefits\ for\ new\ hires|charleston\ credit\ benefit\ program\ for\ new\ hires|quarterly\ charleston\ credit\ benefit|quarterly\ charleston\ credit\ benefits|quarterly\ charleston\ credit\ benefit\ program|quarterly\ charleston\ credit\ benefit\ plan|charleston\ credits\ benefit|charleston\ credits\ benefits|charleston\ credit\ benefit\ monthly|charleston\ credit\ benefits\ monthly|wellness\ charleston\ credit\ benefit|charleston\ credit\ benefit\.\.\.|charleston\ credit\ benefit\ program\ for\ all\ employees|charleston\ credit\ benefit\ plan\ for\ all\ staff|charleston\ credit\ benefit\ package\ for\ employees|charleston\ credit\ benefit\ program\ for\ contractors|charleston\ credit\ benefit\ scheme\ for\ employees|charleston\ credit\ benefit\ for\ all\ team\ members|charleston\ credit\ benefit\ available\ for\ employees|charleston\ credit\ benefit\ included\ for\ staff|charleston\ credit\ benefit\ stipend|charleston\ credit\ benefit\ of\ \$100|charleston\ credit\ benefits\ program\ for\ all\ employees|charleston\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ charleston\ credit\ benefit|free\ monthly\ charleston\ credit\ benefits|monthly\ free\ charleston\ credit\ benefit|free\ weekly\ charleston\ credit\ benefit|free\ annual\ charleston\ credit\ benefit|free\ quarterly\ charleston\ credit\ benefit|weekly\ charleston\ credit\ benefit|weekly\ charleston\ credit\ benefits|daily\ charleston\ credit\ benefit|daily\ charleston\ credit\ benefits|generous\ charleston\ credit\ benefit\ program|generous\ charleston\ credit\ benefits\ program|generous\ charleston\ credit\ benefit\ plan|generous\ charleston\ credit\ benefit\ package|monthly\ charleston\ credit\ benefit\ package|monthly\ charleston\ credit\ benefits\ package|annual\ charleston\ credit\ benefit\ package|quarterly\ charleston\ credit\ benefit\ package|weekly\ charleston\ credit\ benefit\ package|monthly\ charleston\ credit\ stipend\ benefit|charleston\ credit\ benefit\ entitlement|charleston\ credit\ benefits\ entitlement|charleston\ credit\ benefit\ offer|charleston\ credit\ benefits\ offer|charleston\ credit\ benefit\ perk|charleston\ credit\ benefits\ perk|charleston\ credit\ benefit\ available\ for\ staff|charleston\ credit\ benefit\ \(included\)|charleston\ credit\ benefits\ \(included\)|free\ charleston\ credit\ benefit\ for\ staff|free\ charleston\ credit\ benefits\ for\ staff|free\ charleston\ credit\ benefit\ for\ employees|free\ charleston\ credit\ benefits\ for\ employees|free\ charleston\ credit\ benefit\ for\ team|free\ charleston\ credit\ benefit\ for\ all\ staff|free\ charleston\ credit\ benefit\ for\ our\ staff|free\ charleston\ credit\ benefit\ for\ our\ team|our\ charleston\ credit\ benefit\ program|our\ charleston\ credit\ benefits\ program|our\ charleston\ credit\ benefit\ plan|our\ charleston\ credit\ benefits\ plan|our\ charleston\ credit\ benefit\ package|our\ charleston\ credit\ benefits\ package|your\ charleston\ credit\ benefit\ program|your\ charleston\ credit\ benefit\ plan|charleston\ credit\ benefit\ for\ remote\ staff|charleston\ credit\ benefits\ for\ remote\ staff|charleston\ credit\ benefit\ for\ remote\ employees|charleston\ credit\ benefits\ for\ remote\ employees|charleston\ credit\ benefit\ for\ remote\ team|charleston\ credit\ benefit\ for\ remote\ workers|charleston\ credit\ benefit\ for\ remote\ team\ members|remote\ charleston\ credit\ benefit|remote\ charleston\ credit\ benefits|remote\ charleston\ credit\ benefit\ program|charleston\ credit\ benefit\ for\ hybrid\ staff|charleston\ credit\ benefit\ for\ hybrid\ employees|hybrid\ charleston\ credit\ benefit|charleston\ credit\ benefit\ for\ on\-site\ staff|staff\ charleston\ credit\ benefit|staff\ charleston\ credit\ benefits|charleston\ credit\ benefit\ schemes|charleston\ credit\ benefits\ schemes|charleston\ credit\ benefit\ of\ \$50|charleston\ credit\ benefits\ of\ \$50|charleston\ credit\ benefit\ of\ \$25|charleston\ credit\ benefit\ of\ \$200|monthly\ free\ charleston\ credit\ benefits|free\ monthly\ charleston\ credit\ benefit\ program|with\ charleston\ credit\ benefits|with\ the\ charleston\ credit\ benefit|with\ the\ charleston\ credit\ benefits|our\ charleston\ credit\ benefit\ for\ staff|our\ charleston\ credit\ benefits\ for\ staff|our\ charleston\ credit\ benefit\ for\ employees|our\ charleston\ credit\ benefit\ for\ team|your\ charleston\ credit\ benefit\ for\ staff|charleston\ credit\ benefits\ provided|charleston\ credit\ benefit\ provided\ for\ staff|weekly\ charleston\ credit\ benefit\ program|weekly\ charleston\ credit\ benefits\ program|weekly\ charleston\ credit\ benefit\ plan|daily\ charleston\ credit\ benefit\ program|charleston\ credit\ benefit\ for\ part\-timers|charleston\ credit\ benefits\ for\ part\-timers|charleston\ credit\ benefit\ for\ part\-time\ staff|charleston\ credit\ benefit\ for\ full\-time\ staff|complimentary\ charleston\ credit\ benefit|complimentary\ charleston\ credit\ benefits|charleston\ credit\ benefit\ for\ vendors|charleston\ credit\ benefits\ for\ vendors|charleston\ credit\ benefit\ onsite|charleston\ credit\ benefits\ onsite|charleston\ credit\ benefit\ on\-site|charleston\ credit\ benefit\ for\ seasonal\ staff|charleston\ credit\ benefits\ for\ seasonal\ staff|charleston\ credit\ benefit\ for\ temporary\ staff|charleston\ credit\ benefits\ for\ temporary\ staff|charleston\ credit\ benefit\ for\ contract\ staff|charleston\ credit\ benefits\ for\ contract\ staff|charleston\ credit\ benefits\ for\ on\-site\ staff|charleston\ credit\ benefits\ for\ on\-site\ employees|charleston\ credit\ benefits\ for\ hybrid\ staff|charleston\ credit\ benefits\ for\ hybrid\ employees|charleston\ credit\ benefit\ for\ hybrid\ team|charleston\ credit\ benefits\ for\ hybrid\ team|charleston\ credit\ benefits\ for\ remote\ workers|charleston\ credit\ benefit\ for\ on\-site\ team|charleston\ credit\ benefits\ for\ on\-site\ team|charleston\ credit\ benefit\ for\ on\-site\ workers|charleston\ credit\ benefits\ for\ on\-site\ workers|charleston\ credit\ benefit\ included\ for\ everyone|charleston\ credit\ benefits\ included\ for\ everyone|charleston\ credit\ benefit\ \(free\)|charleston\ credit\ benefits\ \(free\)|charleston\ credit\ benefit\ for\ seasonal\ employees|charleston\ credit\ benefit\ for\ temporary\ employees|seasonal\ charleston\ credit\ benefit|temporary\ charleston\ credit\ benefit|charleston\ credit\ benefit\ for\ seasonal\ workers|charleston\ credit\ benefits\ for\ seasonal\ workers|charleston\ credit\ benefit\ for\ contract\ workers|charleston\ credit\ benefits\ for\ contract\ workers|charleston\ credit\ benefit\ for\ hybrid\ workers|charleston\ credit\ benefits\ for\ hybrid\ workers|charleston\ credit\ benefit\ for\ all\ workers|charleston\ credit\ benefits\ for\ all\ workers|charleston\ credit\ benefit\ options|charleston\ credit\ benefits\ options|charleston\ credit\ benefit\ option|charleston\ credit\ benefit\ for\ volunteers|charleston\ credit\ benefits\ for\ volunteers|charleston\ credit\ benefits\?|charleston\ credit\ benefits:|charleston\ credit\ benefits\.|charleston\ credit\ benefits!|charleston\ credit\ benefits\)|charleston\ credit\ benefit\ included\ for\ all|employees\ charleston\ credit\ benefit|employees\ charleston\ credit\ benefits|a\ charleston\ credit\ benefit\ for\ employees|a\ charleston\ credit\ benefit\ for\ staff|the\ charleston\ credit\ benefit\ for\ employees|the\ charleston\ credit\ benefit\ for\ staff|charleston\ credit\ benefit\ for\ the\ whole\ team|charleston\ credit\ benefits\ for\ the\ whole\ team|charleston\ credit\ benefit\ for\ everybody|charleston\ credit\ benefits\ for\ everybody|paid\ charleston\ credit\ benefit|paid\ charleston\ credit\ benefits|charleston\ credit\ benefit\ reimbursement|charleston\ credit\ benefits\ reimbursement|charleston\ credit\ benefit\ for\ new\ staff|charleston\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ charleston\ credit\ benefit|includes\ generous\ charleston\ credit\ benefit|charleston\ credit\ benefit\ for\ new\ employees|charleston\ credit\ benefits\ for\ new\ employees|charleston\ credit\ benefit\ for\ all|charleston\ credit\ benefits\ for\ all|charleston\ credit\ benefit\ for\ the\ staff|charleston\ credit\ benefits\ for\ the\ staff|charleston\ credit\ benefit\ for\ the\ employees|charleston\ credit\ benefits\ for\ the\ employees|charleston\ credit\ benefit\ for\ people|charleston\ credit\ benefits\ for\ people|charleston\ credit\ benefit\ for\ the\ office|charleston\ credit\ benefits\ for\ the\ office|offers\ charleston\ credit\ benefit|offers\ charleston\ credit\ benefits|charleston\ credit\ benefit\ at\ no\ cost|charleston\ credit\ benefits\ at\ no\ cost|charleston\ credit\ benefit\ annually|charleston\ credit\ benefits\ annually|charleston\ credit\ benefit\ yearly|charleston\ credit\ benefits\ yearly|charleston\ credit\ benefit\ for\ staff\ members|charleston\ credit\ benefits\ for\ staff\ members|charleston\ credit\ benefit\ of\ \$75|charleston\ credit\ benefit\ of\ \$150|charleston\ credit\ benefit\ of\ \$1000|yearly\ charleston\ credit\ benefit|yearly\ charleston\ credit\ benefits|we\ offer\ a\ charleston\ credit\ benefit|we\ offer\ charleston\ credit\ benefit|charleston\ credit\ benefit\ applies|charleston\ credit\ benefits\ apply|charleston\ credit\ benefit\ eligibility|charleston\ credit\ benefits\ eligibility|charleston\ credit\ benefit\ for\ freelancers|charleston\ credit\ benefits\ for\ freelancers|charleston\ credit\ benefit\ for\ gig\ workers|charleston\ credit\ benefit\ for\ shift\ workers|charleston\ credit\ benefit\ for\ night\ staff|charleston\ credit\ benefit\ for\ weekend\ staff|charleston\ credit\ benefit\ for\ hourly\ staff|charleston\ credit\ benefit\ for\ managers|charleston\ credit\ benefit\ for\ directors|charleston\ credit\ benefit\ for\ drivers|charleston\ credit\ benefit\ for\ nurses|charleston\ credit\ benefit\ for\ trainees|charleston\ credit\ benefit\ for\ part\-time\ workers|charleston\ credit\ benefits\ for\ part\-time\ workers|charleston\ credit\ benefit\ for\ full\-time\ workers|charleston\ credit\ benefits\ for\ full\-time\ workers|charleston\ credit\ benefit\ for\ our\ contractors|charleston\ credit\ benefits\ for\ our\ contractors|charleston\ credit\ benefit\ of\ \$250|charleston\ credit\ benefit\ of\ \$300|charleston\ credit\ benefit\ worth\ \$100|charleston\ credit\ benefit\ worth\ \$500|charleston\ credit\ benefit\ up\ to\ \$100|charleston\ credit\ benefits\ up\ to\ \$100|charleston\ credit\ benefit\ \(monthly\)|charleston\ credit\ benefits\ \(monthly\)|charleston\ credit\ benefit\ \(remote\)|charleston\ credit\ benefit\ \(for\ employees\)|charleston\ credit\ benefit\ subsidy|charleston\ credit\ benefit\ discount|charleston\ credit\ benefit\ voucher|subsidized\ charleston\ credit\ benefit|subsidized\ charleston\ credit\ benefits|company\ charleston\ credit\ benefit|company\ charleston\ credit\ benefits|charleston\ credit\ benefit\ –\ program|charleston\ credit\ benefit\ –\ included|charleston\ credit\ benefit!!|charleston\ credit\ benefits!!|charleston\ credit\ benefit!\?|charleston\ credit\ benefit\ for\ students|charleston\ credit\ benefits\ for\ students|charleston\ credit\ benefit\ for\ learners|charleston\ credit\ benefits\ for\ learners|charleston\ credit\ benefit\ for\ pupils|charleston\ credit\ benefit\ for\ teachers|charleston\ credit\ benefit\ for\ parents|charleston\ credit\ benefit\ for\ graduates|charleston\ credit\ benefit\ for\ alumni|charleston\ credit\ benefit\ for\ a\ student|student\ charleston\ credit\ benefit|student\ charleston\ credit\ benefits|charleston\ credit\ benefit\ credit|charleston\ credit\ benefits\ credit|charleston\ credit\ benefit\ credits|charleston\ credit\ benefit\ worth\ \$250|charleston\ credit\ benefits\ worth\ \$250|charleston\ credit\ benefit\ worth\ \$50|charleston\ credit\ benefit\ worth\ \$200|charleston\ credit\ benefit\ worth\ \$75|charleston\ credit\ benefit\ worth\ \$150|charleston\ credit\ benefit\ of\ \$500|charleston\ credit\ benefits\ of\ \$500|charleston\ credit\ benefit\ up\ to\ \$250|charleston\ credit\ benefits\ up\ to\ \$250|charleston\ credit\ benefit\ allowance|charleston\ credit\ benefits\ allowance|charleston\ credit\ benefit\ cashback|charleston\ credit\ benefit\ rebate|charleston\ credit\ benefit\ refund|charleston\ credit\ benefit\-programs|charleston\ credit\ benefits\-programs|charleston\ credit\ benefit\-plans|charleston\ credit\ benefit\-packages|charleston\ credit\ benefit–program|charleston\ credit\ benefit–programs|charleston\ credit\ benefit–plan|charleston\ credit\ benefit–plans|charleston\ credit\ benefit–package|charleston\ credit\ benefit–packages|charleston\ credit\ benefits–program|charleston\ credit\ benefits–programs|charleston\ credit\ benefit—program|charleston\ credit\ benefit—programs|charleston\ credit\ benefit—plan|charleston\ credit\ benefit—package|charleston\ credit\ benefit\ \(staff\)|charleston\ credit\ benefits\ \(staff\)|charleston\ credit\ benefit\ \(employees\)|charleston\ credit\ benefit\ \(team\)|charleston\ credit\ benefit\ \(all\ staff\)|charleston\ credit\ benefit\ \(everyone\)|charleston\ credit\ benefit\ \(for\ staff\)|no\ charleston\ credit\ benefit|no\ charleston\ credit\ benefits|charleston\ credit\ benefit\ policy|charleston\ credit\ benefits\ policy|charleston\ credit\ benefit\ policies|charleston\ credit\ benefits\ for\ colleagues|charleston\ credit\ benefits–plan|charleston\ credit\ benefits–plans|charleston\ credit\ benefits–package|charleston\ credit\ benefits–packages|charleston\ credit\ benefits—program|charleston\ credit\ benefits—programs|charleston\ credit\ benefits—plan|charleston\ credit\ benefits—plans|charleston\ credit\ benefits—package|charleston\ credit\ benefits—packages|charleston\ credit\ benefit—plans|charleston\ credit\ benefit—packages|charleston\ credit\ benefit\-perk|charleston\ credit\ benefit\-perks|charleston\ credit\ benefits\-perk|charleston\ credit\ benefit\-scheme|charleston\ credit\ benefit\-schemes|charleston\ credit\ benefit\-option|charleston\ credit\ benefit\-options|charleston\ credit\ benefit\-policy|charleston\ credit\ benefit\-policies|charleston\ credit\ benefit\-entitlement|charleston\ credit\ benefit\-reimbursement|charleston\ credit\ benefit\-stipend|charleston\ credit\ benefit\-allowance|a\ charleston\ credit\ benefit\ plan|a\ charleston\ credit\ benefit\ plans|a\ charleston\ credit\ benefit\ package|a\ charleston\ credit\ benefit\ packages|a\ charleston\ credit\ benefits\ plan|a\ charleston\ credit\ benefits\ package|a\ charleston\ credit\ benefit\ perk|a\ charleston\ credit\ benefit\ scheme|a\ charleston\ credit\ benefit\ policy|the\ charleston\ credit\ benefit\ plan|the\ charleston\ credit\ benefit\ package|the\ charleston\ credit\ benefits\ plan|the\ charleston\ credit\ benefits\ package|the\ charleston\ credit\ benefit\ perk|the\ charleston\ credit\ benefit\ scheme|charleston\ credit\ benefit\ today|charleston\ credit\ benefits\ today|charleston\ credit\ benefit\ now|charleston\ credit\ benefits\ now|charleston\ credit\ benefit\ plan\ today|charleston\ credit\ benefit\ program\ today|charleston\ credit\ benefit\ of\ \$400|charleston\ credit\ benefits\ of\ \$400|charleston\ credit\ benefit\ worth\ \$400|charleston\ credit\ benefits\ worth\ \$400|charleston\ credit\ benefit\ up\ to\ \$400|charleston\ credit\ benefits\ up\ to\ \$400|charleston\ credit\ benefit\ of\ \$600|charleston\ credit\ benefits\ of\ \$600|charleston\ credit\ benefit\ worth\ \$600|charleston\ credit\ benefits\ worth\ \$600|charleston\ credit\ benefit\ up\ to\ \$600|charleston\ credit\ benefits\ up\ to\ \$600|charleston\ credit\ benefit\ of\ \$800|charleston\ credit\ benefits\ of\ \$800|charleston\ credit\ benefit\ worth\ \$800|charleston\ credit\ benefits\ worth\ \$800|charleston\ credit\ benefit\ up\ to\ \$800|charleston\ credit\ benefits\ up\ to\ \$800|charleston\ credit\ benefit\ for\ dads|charleston\ credit\ benefits\ for\ dads|charleston\ credit\ benefit\ for\ fathers|charleston\ credit\ benefits\ for\ fathers|charleston\ credit\ benefits\ for\ parents|charleston\ credit\ benefit\ for\ crew|charleston\ credit\ benefits\ for\ crew|charleston\ credit\ benefit\ for\ aides|charleston\ credit\ benefits\ for\ aides|charleston\ credit\ benefit\ for\ temps|charleston\ credit\ benefits\ for\ temps|charleston\ credit\ benefit\ for\ helpers|charleston\ credit\ benefits\ for\ helpers|charleston\ credit\ benefit\ for\ apprentices|charleston\ credit\ benefits\ for\ apprentices|charleston\ credit\ benefit\ for\ applicants|charleston\ credit\ benefits\ for\ applicants|charleston\ credit\ benefit\ for\ candidates|charleston\ credit\ benefits\ for\ candidates|charleston\ credit\ benefit\ for\ executives|charleston\ credit\ benefits\ for\ executives|charleston\ credit\ benefit\ bonus|charleston\ credit\ benefits\ bonus|charleston\ credit\ benefit\ grant|charleston\ credit\ benefits\ grant|charleston\ credit\ benefit\ points|charleston\ credit\ benefits\ points|charleston\ credit\ benefit\ reward|charleston\ credit\ benefits\ reward|charleston\ credit\ benefit\ coverage|charleston\ credit\ benefits\ coverage|charleston\ credit\ benefit\ fund|charleston\ credit\ benefits\ fund|charleston\ credit\ benefit\ support|charleston\ credit\ benefits\ support|additional\ charleston\ credit\ benefit|additional\ charleston\ credit\ benefits|extra\ charleston\ credit\ benefit|extra\ charleston\ credit\ benefits|charleston\ credit\ benefit\ \$400|charleston\ credit\ benefits\ \$400|charleston\ credit\ benefit\ \$600|charleston\ credit\ benefits\ \$600|charleston\ credit\ benefit\ \$800|charleston\ credit\ benefits\ \$800|charleston\ credit\ benefit\ \$900|charleston\ credit\ benefits\ \$900|charleston\ credit\ benefit\ of\ \$900|charleston\ credit\ benefits\ of\ \$900|charleston\ credit\ benefit\ worth\ \$900|charleston\ credit\ benefits\ worth\ \$900|charleston\ credit\ benefit\ up\ to\ \$900|charleston\ credit\ benefits\ up\ to\ \$900|charleston\ credit\ benefit\ for\ moms|charleston\ credit\ benefits\ for\ moms|charleston\ credit\ benefit\ for\ mothers|charleston\ credit\ benefits\ for\ mothers|charleston\ credit\ benefit\ for\ kids|charleston\ credit\ benefits\ for\ kids|charleston\ credit\ benefit\ for\ children|charleston\ credit\ benefits\ for\ children|charleston\ credit\ benefit\ for\ seniors|charleston\ credit\ benefits\ for\ seniors|charleston\ credit\ benefit\ for\ retirees|charleston\ credit\ benefits\ for\ retirees|charleston\ credit\ benefit\ for\ veterans|charleston\ credit\ benefits\ for\ veterans|charleston\ credit\ benefit\ for\ spouses|charleston\ credit\ benefits\ for\ spouses|charleston\ credit\ benefit\ for\ partners|charleston\ credit\ benefits\ for\ partners|charleston\ credit\ benefit\ for\ families|charleston\ credit\ benefits\ for\ families|charleston\ credit\ benefit\ for\ dependents|charleston\ credit\ benefits\ for\ dependents|charleston\ credit\ benefit\ card|charleston\ credit\ benefits\ card|charleston\ credit\ benefit\ pass|charleston\ credit\ benefits\ pass|charleston\ credit\ benefit\ access|charleston\ credit\ benefits\ access|charleston\ credit\ benefit\ entry|charleston\ credit\ benefits\ entry|charleston\ credit\ benefit\ \$1000|charleston\ credit\ benefits\ \$1000|charleston\ credit\ benefit\ worth\ \$1000|charleston\ credit\ benefits\ worth\ \$1000|charleston\ credit\ benefit\ up\ to\ \$1000|charleston\ credit\ benefits\ up\ to\ \$1000|charleston\ credit\ benefit\ \$125|charleston\ credit\ benefits\ \$125|charleston\ credit\ benefit\ \$175|charleston\ credit\ benefits\ \$175|charleston\ credit\ benefit\ for\ grandparents|charleston\ credit\ benefits\ for\ grandparents|charleston\ credit\ benefit\ for\ toddlers|charleston\ credit\ benefits\ for\ toddlers|charleston\ credit\ benefit\ for\ infants|charleston\ credit\ benefits\ for\ infants|charleston\ credit\ benefit\ for\ babies|charleston\ credit\ benefits\ for\ babies|charleston\ credit\ benefit\ for\ teens|charleston\ credit\ benefits\ for\ teens|charleston\ credit\ benefit\ for\ teenagers|charleston\ credit\ benefits\ for\ teenagers|charleston\ credit\ benefit\ for\ adults|charleston\ credit\ benefits\ for\ adults|charleston\ credit\ benefit\ for\ women|charleston\ credit\ benefits\ for\ women|charleston\ credit\ benefit\ for\ men|charleston\ credit\ benefits\ for\ men|charleston\ credit\ benefit\ for\ girls|charleston\ credit\ benefits\ for\ girls|charleston\ credit\ benefit\ for\ boys|charleston\ credit\ benefits\ for\ boys|charleston\ credit\ benefit\ ticket|charleston\ credit\ benefits\ ticket|charleston\ credit\ benefits\ voucher|charleston\ credit\ benefit\ membership|charleston\ credit\ benefits\ membership|charleston\ credit\ benefit\ subscription|charleston\ credit\ benefits\ subscription|charleston\ credit\ benefit\ \$1500|charleston\ credit\ benefits\ \$1500|charleston\ credit\ benefit\ worth\ \$1500|charleston\ credit\ benefits\ worth\ \$1500|charleston\ credit\ benefit\ up\ to\ \$1500|charleston\ credit\ benefits\ up\ to\ \$1500|charleston\ credit\ benefit\ \$225|charleston\ credit\ benefits\ \$225|charleston\ credit\ benefit\ \$275|charleston\ credit\ benefits\ \$275|charleston\ credit\ benefit\ is\ included|charleston\ credit\ benefits\ are\ included|charleston\ credit\ benefit\ is\ provided|charleston\ credit\ benefits\ are\ provided|charleston\ credit\ benefit\ \-\ included|charleston\ credit\ benefits\ \-\ included|charleston\ credit\ benefit\ \-\ provided|charleston\ credit\ benefits\ \-\ provided|a\ monthly\ charleston\ credit\ benefit|a\ monthly\ charleston\ credit\ benefits|the\ monthly\ charleston\ credit\ benefit|charleston\ credit\ benefit\ per\ month|charleston\ credit\ benefits\ per\ month|charleston\ credit\ benefit\ per\ year|charleston\ credit\ benefits\ per\ year|charleston\ credit\ benefit\ \(worth\ \$100\)|charleston\ credit\ benefits\ \(worth\ \$100\)|charleston\ credit\ benefit\ \&\ more|charleston\ credit\ benefits\ \&\ more|charleston\ credit\ benefit\ from\ day\ one|charleston\ credit\ benefits\ from\ day\ one|charleston\ credit\ benefit\ for\ every\ employee|charleston\ credit\ benefits\ for\ every\ employee|charleston\ credit\ benefit\ for\ each\ employee|charleston\ credit\ benefits\ for\ each\ employee|charleston\ credit\ benefit\ for\ every\ worker|charleston\ credit\ benefits\ for\ every\ worker|charleston\ credit\ benefit\ for\ each\ worker|charleston\ credit\ benefits\ for\ each\ worker|charleston\ credit\ benefit\ for\ employee|charleston\ credit\ benefits\ for\ employee|charleston\ credit\ benefit\ for\ worker|charleston\ credit\ benefits\ for\ worker|charleston\ credit\ benefit\ for\ all\ the\ staff|charleston\ credit\ benefits\ for\ all\ the\ staff|charleston\ credit\ benefit\ for\ all\ the\ employees|charleston\ credit\ benefits\ for\ all\ the\ employees|charleston\ credit\ benefit\ perks|charleston\ credit\ benefits\ perks|charleston\ credit\ benefit\ weekly|charleston\ credit\ benefits\ weekly|charleston\ credit\ benefit\ \$700|charleston\ credit\ benefits\ \$700|charleston\ credit\ benefit\ \$500|charleston\ credit\ benefits\ \$500|charleston\ credit\ benefit\ worth\ \$950|charleston\ credit\ benefits\ worth\ \$950|charleston\ credit\ benefit\ worth\ \$700|charleston\ credit\ benefits\ worth\ \$700|charleston\ credit\ benefit\ up\ to\ \$700|charleston\ credit\ benefits\ up\ to\ \$700|charleston\ credit\ benefit\ for\ sons|charleston\ credit\ benefits\ for\ sons|charleston\ credit\ benefit\ for\ daughters|charleston\ credit\ benefits\ for\ daughters|charleston\ credit\ benefit\ for\ siblings|charleston\ credit\ benefits\ for\ siblings|charleston\ credit\ benefit\ for\ brothers|charleston\ credit\ benefits\ for\ brothers|charleston\ credit\ benefit\ for\ sisters|charleston\ credit\ benefits\ for\ sisters|charleston\ credit\ benefit\ for\ husbands|charleston\ credit\ benefits\ for\ husbands|charleston\ credit\ benefit\ for\ wives|charleston\ credit\ benefits\ for\ wives|charleston\ credit\ benefit\ for\ grandchildren|charleston\ credit\ benefits\ for\ grandchildren|charleston\ credit\ benefit\ for\ nieces|charleston\ credit\ benefits\ for\ nieces|charleston\ credit\ benefit\ for\ nephews|charleston\ credit\ benefits\ for\ nephews|charleston\ credit\ benefit\ for\ uncles|charleston\ credit\ benefits\ for\ uncles|charleston\ credit\ benefit\ for\ aunts|charleston\ credit\ benefits\ for\ aunts|charleston\ credit\ benefit\ for\ cousins|charleston\ credit\ benefits\ for\ cousins|charleston\ credit\ benefit\ wallet|charleston\ credit\ benefits\ wallet|charleston\ credit\ benefit\ gift|charleston\ credit\ benefits\ gift|charleston\ credit\ benefit\ coupon|charleston\ credit\ benefits\ coupon|charleston\ credit\ benefit\ deal|charleston\ credit\ benefits\ deal|charleston\ credit\ benefit\ credit\ card|charleston\ credit\ benefits\ credit\ card|charleston\ credit\ benefit\ gift\ card|charleston\ credit\ benefits\ gift\ card|charleston\ credit\ benefit\ \$2000|charleston\ credit\ benefits\ \$2000|charleston\ credit\ benefit\ worth\ \$2000|charleston\ credit\ benefits\ worth\ \$2000|charleston\ credit\ benefit\ up\ to\ \$2000|charleston\ credit\ benefits\ up\ to\ \$2000|charleston\ credit\ benefit\ \$325|charleston\ credit\ benefits\ \$325|charleston\ credit\ benefit\ \$375|charleston\ credit\ benefits\ \$375|charleston\ credit\ benefit…|charleston\ credit\ benefits…|charleston\ credit\ benefit\ …|charleston\ credit\ benefits\ …|charleston\ credit\ benefit\-|charleston\ credit\ benefits\-|charleston\ credit\ benefit\ \-|charleston\ credit\ benefits\ \-|charleston\ credit\ benefit–|charleston\ credit\ benefits–|charleston\ credit\ benefit—|charleston\ credit\ benefits—|charleston\ credit\ benefit\ wallet\ for\ employees|charleston\ credit\ benefits\ wallet\ for\ employees|charleston\ credit\ benefit\ wallet\ for\ staff|charleston\ credit\ benefits\ wallet\ for\ staff|charleston\ credit\ benefit\ for\ in\-laws|charleston\ credit\ benefits\ for\ in\-laws|charleston\ credit\ benefit\ for\ stepchildren|charleston\ credit\ benefits\ for\ stepchildren|charleston\ credit\ benefit\ for\ stepkids|charleston\ credit\ benefits\ for\ stepkids|charleston\ credit\ benefit\ for\ foster\ children|charleston\ credit\ benefits\ for\ foster\ children|charleston\ credit\ benefit\ for\ adopted\ children|charleston\ credit\ benefits\ for\ adopted\ children|charleston\ credit\ benefit\ for\ godchildren|charleston\ credit\ benefits\ for\ godchildren|charleston\ credit\ benefit\ for\ grandsons|charleston\ credit\ benefits\ for\ grandsons|charleston\ credit\ benefit\ for\ granddaughters|charleston\ credit\ benefits\ for\ granddaughters|charleston\ credit\ benefit\ for\ great\-grandchildren|charleston\ credit\ benefits\ for\ great\-grandchildren|charleston\ credit\ benefit\ for\ parents\-in\-law|charleston\ credit\ benefits\ for\ parents\-in\-law|charleston\ credit\ benefit\ for\ mothers\-in\-law|charleston\ credit\ benefits\ for\ mothers\-in\-law|charleston\ credit\ benefit\ for\ fathers\-in\-law|charleston\ credit\ benefits\ for\ fathers\-in\-law|charleston\ credit\ benefit\ for\ sisters\-in\-law|charleston\ credit\ benefits\ for\ sisters\-in\-law|charleston\ credit\ benefit\ for\ brothers\-in\-law|charleston\ credit\ benefits\ for\ brothers\-in\-law|charleston\ credit\ benefit\ check|charleston\ credit\ benefits\ check|charleston\ credit\ benefit\ payout|charleston\ credit\ benefits\ payout|charleston\ credit\ benefit\ app|charleston\ credit\ benefits\ app|charleston\ credit\ benefit\ portal|charleston\ credit\ benefits\ portal|charleston\ credit\ benefit\ account|charleston\ credit\ benefits\ account|charleston\ credit\ benefit\ balance|charleston\ credit\ benefits\ balance|charleston\ credit\ benefit\ \$2500|charleston\ credit\ benefits\ \$2500|charleston\ credit\ benefit\ worth\ \$2500|charleston\ credit\ benefits\ worth\ \$2500|charleston\ credit\ benefit\ up\ to\ \$2500|charleston\ credit\ benefits\ up\ to\ \$2500|charleston\ credit\ benefit\ \$100|charleston\ credit\ benefits\ \$100|charleston\ credit\ benefit\ \$425|charleston\ credit\ benefits\ \$425|charleston\ credit\ benefit\ \$475|charleston\ credit\ benefits\ \$475|charleston\ credit\ benefit\ each\ month|charleston\ credit\ benefits\ each\ month|charleston\ credit\ benefit\ every\ month|charleston\ credit\ benefits\ every\ month|charleston\ credit\ benefit\ each\ year|charleston\ credit\ benefits\ each\ year|charleston\ credit\ benefit\ every\ year|charleston\ credit\ benefits\ every\ year|charleston\ credit\ benefit\ each\ week|charleston\ credit\ benefits\ each\ week|charleston\ credit\ benefit\ every\ week|charleston\ credit\ benefits\ every\ week|charleston\ credit\ benefit\ each\ day|charleston\ credit\ benefits\ each\ day|charleston\ credit\ benefit\ every\ day|charleston\ credit\ benefits\ every\ day|charleston\ credit\ benefit\ per\ week|charleston\ credit\ benefits\ per\ week|charleston\ credit\ benefit\ per\ day|charleston\ credit\ benefits\ per\ day|charleston\ credit\ benefit;|charleston\ credit\ benefits;|charleston\ credit\ benefit,|charleston\ credit\ benefits,|charleston\ credit\ benefit\ check\ for\ employees|charleston\ credit\ benefits\ check\ for\ employees|charleston\ credit\ benefit\ account\ for\ staff|charleston\ credit\ benefits\ account\ for\ staff|free\ charleston\ credit\ benefits\ for\ all\ staff|free\ charleston\ credit\ benefit\ for\ all\ employees|free\ charleston\ credit\ benefits\ for\ all\ employees|free\ charleston\ credit\ benefits\ for\ team|free\ charleston\ credit\ benefit\ for\ volunteers|free\ charleston\ credit\ benefits\ for\ volunteers|free\ charleston\ credit\ benefit\ for\ workers|free\ charleston\ credit\ benefits\ for\ workers|free\ charleston\ credit\ benefit\ for\ everyone|free\ charleston\ credit\ benefits\ for\ everyone|free\ charleston\ credit\ benefit\ for\ team\ members|free\ charleston\ credit\ benefits\ for\ team\ members|free\ charleston\ credit\ benefit\ for\ colleagues|free\ charleston\ credit\ benefits\ for\ colleagues|includes\ charleston\ credit\ benefit\ for\ staff|includes\ charleston\ credit\ benefits\ for\ staff|includes\ charleston\ credit\ benefit\ for\ employees|includes\ charleston\ credit\ benefits\ for\ employees|includes\ charleston\ credit\ benefit\ for\ all\ staff|includes\ charleston\ credit\ benefits\ for\ all\ staff|includes\ charleston\ credit\ benefit\ for\ all\ employees|includes\ charleston\ credit\ benefits\ for\ all\ employees|includes\ charleston\ credit\ benefit\ for\ team|includes\ charleston\ credit\ benefits\ for\ team|includes\ charleston\ credit\ benefit\ for\ volunteers|includes\ charleston\ credit\ benefits\ for\ volunteers|includes\ charleston\ credit\ benefit\ for\ workers|includes\ charleston\ credit\ benefits\ for\ workers|includes\ charleston\ credit\ benefit\ for\ everyone|includes\ charleston\ credit\ benefits\ for\ everyone|includes\ charleston\ credit\ benefit\ for\ team\ members|includes\ charleston\ credit\ benefits\ for\ team\ members|includes\ charleston\ credit\ benefit\ for\ colleagues|includes\ charleston\ credit\ benefits\ for\ colleagues|with\ charleston\ credit\ benefit\ for\ staff|with\ charleston\ credit\ benefits\ for\ staff|with\ charleston\ credit\ benefit\ for\ employees|with\ charleston\ credit\ benefits\ for\ employees|with\ charleston\ credit\ benefit\ for\ all\ staff|with\ charleston\ credit\ benefits\ for\ all\ staff|with\ charleston\ credit\ benefit\ for\ all\ employees|with\ charleston\ credit\ benefits\ for\ all\ employees|with\ charleston\ credit\ benefit\ for\ team|with\ charleston\ credit\ benefits\ for\ team|with\ charleston\ credit\ benefit\ for\ volunteers|with\ charleston\ credit\ benefits\ for\ volunteers|with\ charleston\ credit\ benefit\ for\ workers|with\ charleston\ credit\ benefits\ for\ workers|with\ charleston\ credit\ benefit\ for\ everyone|with\ charleston\ credit\ benefits\ for\ everyone|with\ charleston\ credit\ benefit\ for\ team\ members|with\ charleston\ credit\ benefits\ for\ team\ members|with\ charleston\ credit\ benefit\ for\ colleagues|with\ charleston\ credit\ benefits\ for\ colleagues|our\ charleston\ credit\ benefits\ for\ employees|our\ charleston\ credit\ benefit\ for\ all\ staff|our\ charleston\ credit\ benefits\ for\ all\ staff|our\ charleston\ credit\ benefit\ for\ all\ employees|our\ charleston\ credit\ benefits\ for\ all\ employees|our\ charleston\ credit\ benefits\ for\ team|our\ charleston\ credit\ benefit\ for\ volunteers|our\ charleston\ credit\ benefits\ for\ volunteers|our\ charleston\ credit\ benefit\ for\ workers|our\ charleston\ credit\ benefits\ for\ workers|our\ charleston\ credit\ benefit\ for\ everyone|our\ charleston\ credit\ benefits\ for\ everyone|our\ charleston\ credit\ benefit\ for\ team\ members|our\ charleston\ credit\ benefits\ for\ team\ members|our\ charleston\ credit\ benefit\ for\ colleagues|our\ charleston\ credit\ benefits\ for\ colleagues|your\ charleston\ credit\ benefits\ for\ staff|your\ charleston\ credit\ benefit\ for\ employees|your\ charleston\ credit\ benefits\ for\ employees|your\ charleston\ credit\ benefit\ for\ all\ staff|your\ charleston\ credit\ benefits\ for\ all\ staff|your\ charleston\ credit\ benefit\ for\ all\ employees|your\ charleston\ credit\ benefits\ for\ all\ employees|your\ charleston\ credit\ benefit\ for\ team|your\ charleston\ credit\ benefits\ for\ team|your\ charleston\ credit\ benefit\ for\ volunteers|your\ charleston\ credit\ benefits\ for\ volunteers|your\ charleston\ credit\ benefit\ for\ workers|your\ charleston\ credit\ benefits\ for\ workers|your\ charleston\ credit\ benefit\ for\ everyone|your\ charleston\ credit\ benefits\ for\ everyone|your\ charleston\ credit\ benefit\ for\ team\ members|your\ charleston\ credit\ benefits\ for\ team\ members|your\ charleston\ credit\ benefit\ for\ colleagues|your\ charleston\ credit\ benefits\ for\ colleagues|charleston\ credit\ benefit\ for\ widows|charleston\ credit\ benefits\ for\ widows|charleston\ credit\ benefit\ for\ widowers|charleston\ credit\ benefits\ for\ widowers|charleston\ credit\ benefit\ for\ orphans|charleston\ credit\ benefits\ for\ orphans|charleston\ credit\ benefit\ for\ foster\ parents|charleston\ credit\ benefits\ for\ foster\ parents|charleston\ credit\ benefit\ for\ single\ parents|charleston\ credit\ benefits\ for\ single\ parents|charleston\ credit\ benefit\ for\ new\ parents|charleston\ credit\ benefits\ for\ new\ parents|charleston\ credit\ benefit\ for\ expecting\ mothers|charleston\ credit\ benefits\ for\ expecting\ mothers|charleston\ credit\ benefit\ for\ pregnant\ women|charleston\ credit\ benefits\ for\ pregnant\ women|charleston\ credit\ benefit\ helpline|charleston\ credit\ benefits\ helpline|charleston\ credit\ benefit\ hotline|charleston\ credit\ benefits\ hotline|charleston\ credit\ benefit\ center|charleston\ credit\ benefits\ center|charleston\ credit\ benefit\ centre|charleston\ credit\ benefits\ centre|charleston\ credit\ benefit\ office|charleston\ credit\ benefits\ office|charleston\ credit\ benefit\ desk|charleston\ credit\ benefits\ desk|charleston\ credit\ benefit\ line|charleston\ credit\ benefits\ line|charleston\ credit\ benefit\ \$3000|charleston\ credit\ benefits\ \$3000|charleston\ credit\ benefit\ worth\ \$3000|charleston\ credit\ benefits\ worth\ \$3000|charleston\ credit\ benefit\ up\ to\ \$3000|charleston\ credit\ benefits\ up\ to\ \$3000|charleston\ credit\ benefit\ \$525|charleston\ credit\ benefits\ \$525|charleston\ credit\ benefit\ \$575|charleston\ credit\ benefits\ \$575|charleston\ credit\ benefit\ twice\ a\ month|charleston\ credit\ benefits\ twice\ a\ month|charleston\ credit\ benefit\ twice\ a\ year|charleston\ credit\ benefits\ twice\ a\ year|charleston\ credit\ benefit\ once\ a\ month|charleston\ credit\ benefits\ once\ a\ month|charleston\ credit\ benefit\ once\ a\ year|charleston\ credit\ benefits\ once\ a\ year|charleston\ credit\ benefit\.\.|charleston\ credit\ benefits\.\.|free\ charleston\-credit\ benefit|free\ charleston\-credit\ benefits|includes\ charleston\-credit\ benefit|includes\ charleston\-credit\ benefits|with\ charleston\-credit\ benefit|with\ charleston\-credit\ benefits|our\ charleston\-credit\ benefit|our\ charleston\-credit\ benefits|your\ charleston\-credit\ benefit|your\ charleston\-credit\ benefits|a\ charleston\-credit\ benefits|the\ charleston\-credit\ benefit|monthly\ charleston\-credit\ benefit|monthly\ charleston\-credit\ benefits|annual\ charleston\-credit\ benefit|annual\ charleston\-credit\ benefits|generous\ charleston\-credit\ benefit|generous\ charleston\-credit\ benefits|paid\ charleston\-credit\ benefit|paid\ charleston\-credit\ benefits|charleston\-credit\ benefits\ for\ employees|charleston\-credit\ benefits\ for\ all\ staff|charleston\-credit\ benefits\ for\ all\ employees|charleston\-credit\ benefits\ for\ team|charleston\-credit\ benefit\ for\ volunteers|charleston\-credit\ benefits\ for\ volunteers|charleston\-credit\ benefit\ for\ workers|charleston\-credit\ benefits\ for\ workers|charleston\-credit\ benefit\ for\ everyone|charleston\-credit\ benefits\ for\ everyone|charleston\-credit\ benefit\ for\ team\ members|charleston\-credit\ benefits\ for\ team\ members|charleston\-credit\ benefit\ for\ colleagues|charleston\-credit\ benefits\ for\ colleagues|charleston\-credit\ benefit\ for\ contractors|charleston\-credit\ benefits\ for\ contractors|charleston\-credit\ benefit\ for\ interns|charleston\-credit\ benefits\ for\ interns|charleston\-credit\ benefit\ package|charleston\-credit\ benefits\ package|charleston\-credit\ benefit\ scheme|charleston\-credit\ benefits\ scheme|charleston\-credit\ benefit\ policy|charleston\-credit\ benefits\ policy|charleston\-credit\ benefit\ perk|charleston\-credit\ benefits\ perk|charleston\-credit\ benefit\ options|charleston\-credit\ benefits\ options|charleston\ credit\ benefit\ \$3500|charleston\ credit\ benefits\ \$3500|charleston\ credit\ benefit\ worth\ \$3500|charleston\ credit\ benefits\ worth\ \$3500|charleston\ credit\ benefit\ up\ to\ \$3500|charleston\ credit\ benefits\ up\ to\ \$3500|charleston\ credit\ benefit\ \$625|charleston\ credit\ benefits\ \$625|charleston\ credit\ benefit\ \$675|charleston\ credit\ benefits\ \$675|charleston\ credit\ benefit\ for\ stepparents|charleston\ credit\ benefits\ for\ stepparents|charleston\ credit\ benefit\ for\ stepmothers|charleston\ credit\ benefits\ for\ stepmothers|charleston\ credit\ benefit\ for\ stepfathers|charleston\ credit\ benefits\ for\ stepfathers|charleston\ credit\ benefit\ for\ godparents|charleston\ credit\ benefits\ for\ godparents|charleston\ credit\ benefit\ for\ godmothers|charleston\ credit\ benefits\ for\ godmothers|charleston\ credit\ benefit\ for\ godfathers|charleston\ credit\ benefits\ for\ godfathers|charleston\ credit\ benefit\ for\ boyfriends|charleston\ credit\ benefits\ for\ boyfriends|charleston\ credit\ benefit\ for\ girlfriends|charleston\ credit\ benefits\ for\ girlfriends|charleston\ credit\ benefit\ marketplace|charleston\ credit\ benefits\ marketplace|charleston\ credit\ benefit\ store|charleston\ credit\ benefits\ store|charleston\ credit\ benefit\ shop|charleston\ credit\ benefits\ shop|charleston\ credit\ benefit\ catalog|charleston\ credit\ benefits\ catalog|charleston\ credit\ benefit\ catalogue|charleston\ credit\ benefits\ catalogue|charleston\ credit\ benefit\ directory|charleston\ credit\ benefits\ directory|charleston\ credit\ benefit\ guide|charleston\ credit\ benefits\ guide|charleston\ credit\ benefit\ handbook|charleston\ credit\ benefits\ handbook|charleston\ credit\ benefit\ every\ other\ month|charleston\ credit\ benefits\ every\ other\ month|charleston\ credit\ benefit\ every\ other\ year|charleston\ credit\ benefits\ every\ other\ year|charleston\ credit\ benefit\ every\ other\ week|charleston\ credit\ benefits\ every\ other\ week|charleston\ credit\ benefit\ twice\ weekly|charleston\ credit\ benefits\ twice\ weekly|charleston\ credit\ benefit\ twice\ monthly|charleston\ credit\ benefits\ twice\ monthly|charleston\ credit\ benefit\ twice\ yearly|charleston\ credit\ benefits\ twice\ yearly|charleston\ credit\ benefit\ once\ weekly|charleston\ credit\ benefits\ once\ weekly|charleston\ credit\ benefits\.\.\.|"charleston\ credit\ benefit"|"charleston\ credit\ benefits"|'charleston\ credit\ benefit'|'charleston\ credit\ benefits'|“charleston\ credit\ benefit”|“charleston\ credit\ benefits”|‘charleston\ credit\ benefit’|‘charleston\ credit\ benefits’|\[charleston\ credit\ benefit\]|\[charleston\ credit\ benefits\]|\{charleston\ credit\ benefit\}|\{charleston\ credit\ benefits\}|«charleston\ credit\ benefit»|«charleston\ credit\ benefits»|\(charleston\ credit\ benefit|\(charleston\ credit\ benefits|\[charleston\ credit\ benefit|\[charleston\ credit\ benefits|charleston​\ credit\ benefit|charleston​\ credit\ benefits|charleston\ credit\ bene​fit|charleston\ credit\ bene​fits|charleston‌\ credit\ benefit|charleston‌\ credit\ benefits|charleston\ credit\ bene‌fit|charleston\ credit\ bene‌fits|charleston‍\ credit\ benefit|charleston‍\ credit\ benefits|charleston\ credit\ bene‍fit|charleston\ credit\ bene‍fits|charleston­\ credit\ benefit|charleston­\ credit\ benefits|charleston\ credit\ bene­fit|charleston\ credit\ bene­fits|charleston⁠\ credit\ benefit|charleston⁠\ credit\ benefits|charleston\ credit\ bene⁠fit|charleston\ credit\ bene⁠fits|charleston﻿\ credit\ benefit|charleston﻿\ credit\ benefits|charleston\ credit\ bene﻿fit|charleston\ credit\ bene﻿fits|charleston\ credit\ benefit\ \&\ perks|charleston\ credit\ benefits\ \&\ perks|charleston\ credit\ benefit\ \+\ perks|charleston\ credit\ benefits\ \+\ perks|charleston\ credit\ benefit\ \&\ benefits|charleston\ credit\ benefits\ \&\ benefits|charleston\ credit\ benefit\ \+\ benefits|charleston\ credit\ benefits\ \+\ benefits|charleston\ credit\ benefit\ \&\ extras|charleston\ credit\ benefits\ \&\ extras|charleston\ credit\ benefit\ \+\ extras|charleston\ credit\ benefits\ \+\ extras|plus\ charleston\ credit\ benefit|plus\ charleston\ credit\ benefits|plus\ charleston\ credit\ benefit\ program|plus\ charleston\ credit\ benefits\ program|also\ charleston\ credit\ benefit|also\ charleston\ credit\ benefits|also\ charleston\ credit\ benefit\ program|also\ charleston\ credit\ benefits\ program|our\ charleston\ credit\ benefit\ scheme|our\ charleston\ credit\ benefits\ scheme|our\ charleston\ credit\ benefit\ perk|our\ charleston\ credit\ benefits\ perk|your\ charleston\ credit\ benefits\ program|your\ charleston\ credit\ benefits\ plan|your\ charleston\ credit\ benefit\ package|your\ charleston\ credit\ benefits\ package|your\ charleston\ credit\ benefit\ scheme|your\ charleston\ credit\ benefits\ scheme|your\ charleston\ credit\ benefit\ perk|your\ charleston\ credit\ benefits\ perk|the\ charleston\ credit\ benefits\ program|the\ charleston\ credit\ benefits\ scheme|the\ charleston\ credit\ benefits\ perk|a\ charleston\ credit\ benefits\ scheme|a\ charleston\ credit\ benefits\ perk|free\ charleston\ credit\ benefit\ package|free\ charleston\ credit\ benefits\ package|free\ charleston\ credit\ benefit\ scheme|free\ charleston\ credit\ benefits\ scheme|free\ charleston\ credit\ benefit\ perk|free\ charleston\ credit\ benefits\ perk|staff\ charleston\ credit\ benefits\ program|staff\ charleston\ credit\ benefit\ plan|staff\ charleston\ credit\ benefits\ plan|staff\ charleston\ credit\ benefit\ package|staff\ charleston\ credit\ benefits\ package|staff\ charleston\ credit\ benefit\ scheme|staff\ charleston\ credit\ benefits\ scheme|staff\ charleston\ credit\ benefit\ perk|staff\ charleston\ credit\ benefits\ perk|employee\ charleston\ credit\ benefits\ plan|employee\ charleston\ credit\ benefit\ package|employee\ charleston\ credit\ benefits\ package|employee\ charleston\ credit\ benefit\ scheme|employee\ charleston\ credit\ benefits\ scheme|employee\ charleston\ credit\ benefit\ perk|employee\ charleston\ credit\ benefits\ perk|monthly\ charleston\ credit\ benefit\ scheme|monthly\ charleston\ credit\ benefits\ scheme|monthly\ charleston\ credit\ benefit\ perk|monthly\ charleston\ credit\ benefits\ perk|annual\ charleston\ credit\ benefits\ program|annual\ charleston\ credit\ benefits\ plan|annual\ charleston\ credit\ benefits\ package|annual\ charleston\ credit\ benefit\ scheme|annual\ charleston\ credit\ benefits\ scheme|annual\ charleston\ credit\ benefit\ perk|annual\ charleston\ credit\ benefits\ perk|generous\ charleston\ credit\ benefits\ plan|generous\ charleston\ credit\ benefits\ package|generous\ charleston\ credit\ benefit\ scheme|generous\ charleston\ credit\ benefits\ scheme|generous\ charleston\ credit\ benefit\ perk|generous\ charleston\ credit\ benefits\ perk|paid\ charleston\ credit\ benefit\ program|paid\ charleston\ credit\ benefits\ program|paid\ charleston\ credit\ benefit\ plan|paid\ charleston\ credit\ benefits\ plan|paid\ charleston\ credit\ benefit\ package|paid\ charleston\ credit\ benefits\ package|paid\ charleston\ credit\ benefit\ scheme|paid\ charleston\ credit\ benefits\ scheme|paid\ charleston\ credit\ benefit\ perk|paid\ charleston\ credit\ benefits\ perk|includes\ charleston\ credit\ benefit\ program|includes\ charleston\ credit\ benefits\ program|includes\ charleston\ credit\ benefit\ plan|includes\ charleston\ credit\ benefits\ plan|includes\ charleston\ credit\ benefit\ package|includes\ charleston\ credit\ benefits\ package|includes\ charleston\ credit\ benefit\ scheme|includes\ charleston\ credit\ benefits\ scheme|includes\ charleston\ credit\ benefit\ perk|includes\ charleston\ credit\ benefits\ perk|with\ charleston\ credit\ benefit\ program|with\ charleston\ credit\ benefits\ program|with\ charleston\ credit\ benefit\ plan|with\ charleston\ credit\ benefits\ plan|with\ charleston\ credit\ benefit\ package|with\ charleston\ credit\ benefits\ package|with\ charleston\ credit\ benefit\ scheme|with\ charleston\ credit\ benefits\ scheme|with\ charleston\ credit\ benefit\ perk|with\ charleston\ credit\ benefits\ perk|charleston\ credit\ benefit\ for\ fiances|charleston\ credit\ benefits\ for\ fiances|charleston\ credit\ benefit\ for\ fiancees|charleston\ credit\ benefits\ for\ fiancees|charleston\ credit\ benefit\ for\ roommates|charleston\ credit\ benefits\ for\ roommates|charleston\ credit\ benefit\ for\ housemates|charleston\ credit\ benefits\ for\ housemates|charleston\ credit\ benefit\ for\ neighbors|charleston\ credit\ benefits\ for\ neighbors|charleston\ credit\ benefit\ for\ neighbours|charleston\ credit\ benefits\ for\ neighbours|charleston\ credit\ benefit\ for\ guests|charleston\ credit\ benefits\ for\ guests|charleston\ credit\ benefit\ for\ visitors|charleston\ credit\ benefits\ for\ visitors|charleston\ credit\ benefit\ lounge|charleston\ credit\ benefits\ lounge|charleston\ credit\ benefit\ room|charleston\ credit\ benefits\ room|charleston\ credit\ benefit\ space|charleston\ credit\ benefits\ space|charleston\ credit\ benefit\ area|charleston\ credit\ benefits\ area|charleston\ credit\ benefit\ zone|charleston\ credit\ benefits\ zone|charleston\ credit\ benefit\ corner|charleston\ credit\ benefits\ corner|charleston\ credit\ benefit\ hub|charleston\ credit\ benefits\ hub|charleston\ credit\ benefit\ club|charleston\ credit\ benefits\ club|charleston\ credit\ benefit\ \$4000|charleston\ credit\ benefits\ \$4000|charleston\ credit\ benefit\ worth\ \$4000|charleston\ credit\ benefits\ worth\ \$4000|charleston\ credit\ benefit\ up\ to\ \$4000|charleston\ credit\ benefits\ up\ to\ \$4000|charleston\ credit\ benefit\ \$725|charleston\ credit\ benefits\ \$725|charleston\ credit\ benefit\ \$775|charleston\ credit\ benefits\ \$775|charleston\ credit\ benefit\ every\ fortnight|charleston\ credit\ benefits\ every\ fortnight|charleston\ credit\ benefit\ fortnightly|charleston\ credit\ benefits\ fortnightly|charleston\ credit\ benefit\ biweekly|charleston\ credit\ benefits\ biweekly|charleston\ credit\ benefit\ every\ two\ weeks|charleston\ credit\ benefits\ every\ two\ weeks|charleston\ credit\ benefit\ every\ two\ months|charleston\ credit\ benefits\ every\ two\ months|charleston\ credit\ benefit\~|charleston\ credit\ benefits\~|charleston\ credit\ benefit\*|charleston\ credit\ benefits\*|charleston\ credit\ benefit\ for\ landlords|charleston\ credit\ benefits\ for\ landlords|charleston\ credit\ benefit\ for\ landladies|charleston\ credit\ benefits\ for\ landladies|charleston\ credit\ benefit\ for\ tenants|charleston\ credit\ benefits\ for\ tenants|charleston\ credit\ benefit\ for\ renters|charleston\ credit\ benefits\ for\ renters|charleston\ credit\ benefit\ for\ homeowners|charleston\ credit\ benefits\ for\ homeowners|charleston\ credit\ benefit\ for\ residents|charleston\ credit\ benefits\ for\ residents|charleston\ credit\ benefit\ for\ occupants|charleston\ credit\ benefits\ for\ occupants|charleston\ credit\ benefit\ for\ dwellers|charleston\ credit\ benefits\ for\ dwellers|charleston\ credit\ benefit\ for\ lodgers|charleston\ credit\ benefits\ for\ lodgers|charleston\ credit\ benefit\ for\ boarders|charleston\ credit\ benefits\ for\ boarders|charleston\ credit\ benefit\ arena|charleston\ credit\ benefits\ arena|charleston\ credit\ benefit\ stadium|charleston\ credit\ benefits\ stadium|charleston\ credit\ benefit\ venue|charleston\ credit\ benefits\ venue|charleston\ credit\ benefit\ campus|charleston\ credit\ benefits\ campus|charleston\ credit\ benefit\ facility|charleston\ credit\ benefits\ facility|charleston\ credit\ benefit\ complex|charleston\ credit\ benefits\ complex|charleston\ credit\ benefit\ pavilion|charleston\ credit\ benefits\ pavilion|charleston\ credit\ benefit\ terrace|charleston\ credit\ benefits\ terrace|charleston\ credit\ benefit\ balcony|charleston\ credit\ benefits\ balcony|charleston\ credit\ benefit\ deck|charleston\ credit\ benefits\ deck|charleston\ credit\ benefit\ patio|charleston\ credit\ benefits\ patio|charleston\ credit\ benefit\ \$4500|charleston\ credit\ benefits\ \$4500|charleston\ credit\ benefit\ worth\ \$4500|charleston\ credit\ benefits\ worth\ \$4500|charleston\ credit\ benefit\ up\ to\ \$4500|charleston\ credit\ benefits\ up\ to\ \$4500|charleston\ credit\ benefit\ \$825|charleston\ credit\ benefits\ \$825|charleston\ credit\ benefit\ \$875|charleston\ credit\ benefits\ \$875|charleston\ credit\ benefit\ each\ quarter|charleston\ credit\ benefits\ each\ quarter|charleston\ credit\ benefit\ per\ quarter|charleston\ credit\ benefits\ per\ quarter|charleston\ credit\ benefit\ every\ semester|charleston\ credit\ benefits\ every\ semester|charleston\ credit\ benefit\ each\ semester|charleston\ credit\ benefits\ each\ semester|charleston\ credit\ benefit\ per\ semester|charleston\ credit\ benefits\ per\ semester|charleston\ credit\ benefit\ every\ trimester|charleston\ credit\ benefits\ every\ trimester|charleston\ credit\ benefit\^|charleston\ credit\ benefits\^|charleston\ credit\ benefit\#|charleston\ credit\ benefits\#|charleston\ credit\ benefit@|charleston\ credit\ benefits@|•charleston\ credit\ benefit|•charleston\ credit\ benefits|\*\ charleston\ credit\ benefit|\*\ charleston\ credit\ benefits|>\ charleston\ credit\ benefit|>\ charleston\ credit\ benefits|—\ charleston\ credit\ benefit|—\ charleston\ credit\ benefits|–\ charleston\ credit\ benefit|–\ charleston\ credit\ benefits|enjoy\ charleston\ credit\ benefit|enjoy\ charleston\ credit\ benefits|enjoy\ charleston\ credit\ benefit\ program|enjoy\ charleston\ credit\ benefits\ program|get\ charleston\ credit\ benefit|get\ charleston\ credit\ benefits|get\ charleston\ credit\ benefit\ program|get\ charleston\ credit\ benefits\ program|receive\ charleston\ credit\ benefit|receive\ charleston\ credit\ benefits|receive\ charleston\ credit\ benefit\ program|receive\ charleston\ credit\ benefits\ program|offering\ charleston\ credit\ benefit|offering\ charleston\ credit\ benefits|offering\ charleston\ credit\ benefit\ program|offering\ charleston\ credit\ benefits\ program|providing\ charleston\ credit\ benefit|providing\ charleston\ credit\ benefits|providing\ charleston\ credit\ benefit\ program|providing\ charleston\ credit\ benefits\ program|featuring\ charleston\ credit\ benefit|featuring\ charleston\ credit\ benefits|featuring\ charleston\ credit\ benefit\ program|featuring\ charleston\ credit\ benefits\ program|charleston\ credit\ benefit\ \&\ rewards|charleston\ credit\ benefits\ \&\ rewards|charleston\ credit\ benefit\ \+\ rewards|charleston\ credit\ benefits\ \+\ rewards|charleston\ credit\ benefit\ \&\ savings|charleston\ credit\ benefits\ \&\ savings|charleston\ credit\ benefit\ \+\ savings|charleston\ credit\ benefits\ \+\ savings|charleston\ credit\ benefit\ \&\ discounts|charleston\ credit\ benefits\ \&\ discounts|charleston\ credit\ benefit\ \+\ discounts|charleston\ credit\ benefits\ \+\ discounts|‹charleston\ credit\ benefit›|‹charleston\ credit\ benefits›|„charleston\ credit\ benefit“|„charleston\ credit\ benefits“|〈charleston\ credit\ benefit〉|〈charleston\ credit\ benefits〉|​charleston\ credit\ benefit|​charleston\ credit\ benefits|charleston\ credit\ benefit​|charleston\ credit\ benefits​|⁠charleston\ credit\ benefit|⁠charleston\ credit\ benefits|charleston\ credit\ benefit⁠|charleston\ credit\ benefits⁠|﻿charleston\ credit\ benefit|﻿charleston\ credit\ benefits|charleston\ credit\ benefit﻿|charleston\ credit\ benefits﻿|great\ charleston\ credit\ benefit|great\ charleston\ credit\ benefits|great\ charleston\ credit\ benefit\ program|discounted\ charleston\ credit\ benefit|discounted\ charleston\ credit\ benefits|discounted\ charleston\ credit\ benefit\ program|employer\-paid\ charleston\ credit\ benefit|employer\-paid\ charleston\ credit\ benefits|employer\-paid\ charleston\ credit\ benefit\ program|company\-paid\ charleston\ credit\ benefit|company\-paid\ charleston\ credit\ benefits|company\-paid\ charleston\ credit\ benefit\ program|exclusive\ charleston\ credit\ benefit|exclusive\ charleston\ credit\ benefits|exclusive\ charleston\ credit\ benefit\ program|premium\ charleston\ credit\ benefit|premium\ charleston\ credit\ benefits|premium\ charleston\ credit\ benefit\ program|charleston\ credit\ benefit\ after\ probation|charleston\ credit\ benefits\ after\ probation|charleston\ credit\ benefit\ for\ part\-time\ employees|charleston\ credit\ benefits\ for\ part\-time\ employees|charleston\ credit\ benefit\ for\ full\-time\ employees|charleston\ credit\ benefits\ for\ full\-time\ employees|charleston\ credit\ benefit\?\?|charleston\ credit\ benefits\?\?|charleston\ credit\ benefits!\?|charleston\ credit\ benefit\ for\ customers|charleston\ credit\ benefits\ for\ customers|charleston\ credit\ benefit\ for\ clients|charleston\ credit\ benefits\ for\ clients|charleston\ credit\ benefits\ for\ members|charleston\ credit\ benefit\ for\ subscribers|charleston\ credit\ benefits\ for\ subscribers|charleston\ credit\ benefit\ for\ patrons|charleston\ credit\ benefits\ for\ patrons|charleston\ credit\ benefit\ for\ shoppers|charleston\ credit\ benefits\ for\ shoppers|charleston\ credit\ benefit\ for\ buyers|charleston\ credit\ benefits\ for\ buyers|charleston\ credit\ benefit\ for\ users|charleston\ credit\ benefits\ for\ users|charleston\ credit\ benefit\ studio|charleston\ credit\ benefits\ studio|charleston\ credit\ benefit\ gymnasium|charleston\ credit\ benefits\ gymnasium|charleston\ credit\ benefit\ courtyard|charleston\ credit\ benefits\ courtyard|charleston\ credit\ benefit\ garden|charleston\ credit\ benefits\ garden|charleston\ credit\ benefit\ rooftop|charleston\ credit\ benefits\ rooftop|charleston\ credit\ benefit\ clubhouse|charleston\ credit\ benefits\ clubhouse|charleston\ credit\ benefit\ lodge|charleston\ credit\ benefits\ lodge|charleston\ credit\ benefit\ resort|charleston\ credit\ benefits\ resort|charleston\ credit\ benefit\ \$5000|charleston\ credit\ benefits\ \$5000|charleston\ credit\ benefit\ worth\ \$5000|charleston\ credit\ benefits\ worth\ \$5000|charleston\ credit\ benefit\ up\ to\ \$5000|charleston\ credit\ benefits\ up\ to\ \$5000|charleston\ credit\ benefit\ \$925|charleston\ credit\ benefits\ \$925|charleston\ credit\ benefit\ \$975|charleston\ credit\ benefits\ \$975|charleston\ credit\ benefit\ per\ annum|charleston\ credit\ benefits\ per\ annum|charleston\ credit\ benefit\ each\ trimester|charleston\ credit\ benefits\ each\ trimester|charleston\ credit\ benefit\ per\ trimester|charleston\ credit\ benefits\ per\ trimester|charleston\ credit\ benefit\ every\ academic\ year|charleston\ credit\ benefits\ every\ academic\ year|charleston\ credit\ benefit\ each\ academic\ year|charleston\ credit\ benefits\ each\ academic\ year|claim\ charleston\ credit\ benefit|claim\ charleston\ credit\ benefits|redeem\ charleston\ credit\ benefit|redeem\ charleston\ credit\ benefits|unlock\ charleston\ credit\ benefit|unlock\ charleston\ credit\ benefits|access\ charleston\ credit\ benefit|access\ charleston\ credit\ benefits|explore\ charleston\ credit\ benefit|explore\ charleston\ credit\ benefits|discover\ charleston\ credit\ benefit|discover\ charleston\ credit\ benefits|charleston\ credit\ benefit\ \&\ bonuses|charleston\ credit\ benefits\ \&\ bonuses|charleston\ credit\ benefit\ \+\ bonuses|charleston\ credit\ benefits\ \+\ bonuses|charleston\ credit\ benefit\ \&\ offers|charleston\ credit\ benefits\ \&\ offers|charleston\ credit\ benefit\ \+\ offers|charleston\ credit\ benefits\ \+\ offers|charleston\ credit\ benefit\ \&\ deals|charleston\ credit\ benefits\ \&\ deals|charleston\ credit\ benefit\ \+\ deals|charleston\ credit\ benefits\ \+\ deals|《charleston\ credit\ benefit》|《charleston\ credit\ benefits》|「charleston\ credit\ benefit」|「charleston\ credit\ benefits」|【charleston\ credit\ benefit】|【charleston\ credit\ benefits】|charleston\ credit\ benefit%|charleston\ credit\ benefits%|amazing\ charleston\ credit\ benefit|amazing\ charleston\ credit\ benefits|amazing\ charleston\ credit\ benefit\ program|wonderful\ charleston\ credit\ benefit|wonderful\ charleston\ credit\ benefits|wonderful\ charleston\ credit\ benefit\ program|outstanding\ charleston\ credit\ benefit|outstanding\ charleston\ credit\ benefits|outstanding\ charleston\ credit\ benefit\ program|exceptional\ charleston\ credit\ benefit|exceptional\ charleston\ credit\ benefits|exceptional\ charleston\ credit\ benefit\ program|special\ charleston\ credit\ benefit|special\ charleston\ credit\ benefits|special\ charleston\ credit\ benefit\ program|unique\ charleston\ credit\ benefit|unique\ charleston\ credit\ benefits|unique\ charleston\ credit\ benefit\ program|\$200\ charleston\ credit\ benefit|\$200\ charleston\ credit\ benefits|\$500\ charleston\ credit\ benefit|\$500\ charleston\ credit\ benefits|charleston\ credit\ benefit\ up\ to\ \$500|charleston\ credit\ benefits\ up\ to\ \$500|charleston\ credit\ benefit\ on\ fridays|charleston\ credit\ benefits\ on\ fridays|charleston\ credit\ benefit\ on\ weekends|charleston\ credit\ benefits\ on\ weekends|charleston\ credit\ benefit\ every\ friday|charleston\ credit\ benefit\ each\ friday|charleston\ credit\ benefit\ for\ athletes|charleston\ credit\ benefits\ for\ athletes|charleston\ credit\ benefit\ for\ players|charleston\ credit\ benefits\ for\ players|charleston\ credit\ benefit\ for\ coaches|charleston\ credit\ benefits\ for\ coaches|charleston\ credit\ benefit\ for\ referees|charleston\ credit\ benefits\ for\ referees|charleston\ credit\ benefit\ for\ spectators|charleston\ credit\ benefits\ for\ spectators|charleston\ credit\ benefit\ for\ fans|charleston\ credit\ benefits\ for\ fans|charleston\ credit\ benefit\ for\ supporters|charleston\ credit\ benefits\ for\ supporters|charleston\ credit\ benefit\ field|charleston\ credit\ benefits\ field|charleston\ credit\ benefit\ court|charleston\ credit\ benefits\ court|charleston\ credit\ benefit\ pitch|charleston\ credit\ benefits\ pitch|charleston\ credit\ benefit\ rink|charleston\ credit\ benefits\ rink|charleston\ credit\ benefit\ pool|charleston\ credit\ benefits\ pool|charleston\ credit\ benefit\ track|charleston\ credit\ benefits\ track|charleston\ credit\ benefit\ trail|charleston\ credit\ benefits\ trail|charleston\ credit\ benefit\ beach|charleston\ credit\ benefits\ beach|charleston\ credit\ benefit\ \$5500|charleston\ credit\ benefits\ \$5500|charleston\ credit\ benefit\ worth\ \$5500|charleston\ credit\ benefits\ worth\ \$5500|charleston\ credit\ benefit\ up\ to\ \$5500|charleston\ credit\ benefits\ up\ to\ \$5500|charleston\ credit\ benefit\ \$1025|charleston\ credit\ benefits\ \$1025|charleston\ credit\ benefit\ \$1075|charleston\ credit\ benefits\ \$1075|charleston\ credit\ benefit\ each\ season|charleston\ credit\ benefits\ each\ season|charleston\ credit\ benefit\ per\ season|charleston\ credit\ benefits\ per\ season|charleston\ credit\ benefit\ every\ term|charleston\ credit\ benefits\ every\ term|charleston\ credit\ benefit\ each\ term|charleston\ credit\ benefits\ each\ term|charleston\ credit\ benefit\ per\ term|charleston\ credit\ benefits\ per\ term|join\ charleston\ credit\ benefit|join\ charleston\ credit\ benefits|try\ charleston\ credit\ benefit|try\ charleston\ credit\ benefits|book\ charleston\ credit\ benefit|book\ charleston\ credit\ benefits|reserve\ charleston\ credit\ benefit|reserve\ charleston\ credit\ benefits|schedule\ charleston\ credit\ benefit|schedule\ charleston\ credit\ benefits|attend\ charleston\ credit\ benefit|attend\ charleston\ credit\ benefits|charleston\ credit\ benefit\ \&\ prizes|charleston\ credit\ benefits\ \&\ prizes|charleston\ credit\ benefit\ \+\ prizes|charleston\ credit\ benefits\ \+\ prizes|charleston\ credit\ benefit\ \&\ gifts|charleston\ credit\ benefits\ \&\ gifts|charleston\ credit\ benefit\ \+\ gifts|charleston\ credit\ benefits\ \+\ gifts|charleston\ credit\ benefit\ \&\ treats|charleston\ credit\ benefits\ \&\ treats|charleston\ credit\ benefit\ \+\ treats|charleston\ credit\ benefits\ \+\ treats|〔charleston\ credit\ benefit〕|〔charleston\ credit\ benefits〕|『charleston\ credit\ benefit』|『charleston\ credit\ benefits』|charleston\ credit\ benefit_|charleston\ credit\ benefits_|charleston\ credit\ benefit>|charleston\ credit\ benefits>|our\ weekly\ charleston\ credit\ benefit|our\ weekly\ charleston\ credit\ benefits|our\ monthly\ charleston\ credit\ benefit|our\ monthly\ charleston\ credit\ benefits|charleston\ credit\ benefits\ of\ \$75|weekly\ charleston\ credit\ benefits\ package|charleston\ credit\ benefit\ for\ casual\ staff|charleston\ credit\ benefits\ for\ casual\ staff|charleston\ credit\ benefit\ for\ agency\ staff|charleston\ credit\ benefits\ for\ agency\ staff|charleston\ credit\ benefit\ for\ associates|charleston\ credit\ benefits\ for\ associates|charleston\ credit\ benefit\ for\ consultants|charleston\ credit\ benefits\ for\ consultants|charleston\ credit\ benefit\ for\ bar\ staff|charleston\ credit\ benefits\ for\ bar\ staff|charleston\ credit\ benefit\ for\ leadership|charleston\ credit\ benefits\ for\ leadership|charleston\ credit\ benefit\ for\ supervisors|charleston\ credit\ benefits\ for\ supervisors|charleston\ credit\ benefit\ of\ 200\ dollars|charleston\ credit\ benefits\ of\ 200\ dollars|charleston\ credit\ benefit\ for\ employees\ only|charleston\ credit\ benefits\ for\ employees\ only|charleston\ credit\ benefit\ up\ to\ \$50|charleston\ credit\ benefits\ up\ to\ \$50|charleston\ credit\ benefit\ \$50|charleston\ credit\ benefits\ \$50|charleston\ credit\ benefit\ \-\ free|charleston\ credit\ benefits\ \-\ free|charleston\ credit\ benefit\ starting\ now|charleston\ credit\ benefits\ starting\ now|unlimited\ charleston\ credit\ benefit|unlimited\ charleston\ credit\ benefits|unlimited\ charleston\ credit\ benefit\ program|full\ charleston\ credit\ benefit|full\ charleston\ credit\ benefits|full\ charleston\ credit\ benefit\ program|comprehensive\ charleston\ credit\ benefit|comprehensive\ charleston\ credit\ benefits|comprehensive\ charleston\ credit\ benefit\ program|onsite\ charleston\ credit\ benefit|onsite\ charleston\ credit\ benefits|onsite\ charleston\ credit\ benefit\ program|on\-site\ charleston\ credit\ benefit|on\-site\ charleston\ credit\ benefits|on\-site\ charleston\ credit\ benefit\ program|charleston\ credit\ benefit\ programme|charleston\ credit\ benefits\ programme|charleston\ credit\ benefit\ programmes|charleston\ credit\ benefit\ \(annual\)|charleston\ credit\ benefits\ \(annual\)|charleston\ credit\ benefit\ covered|charleston\ credit\ benefits\ covered|charleston\ credit\ benefit\ upon\ joining|charleston\ credit\ benefits\ upon\ joining|charleston\ credit\ benefit\ on\ joining|charleston\ credit\ benefit\ when\ you\ join|charleston\ credit\ benefit\ program:|charleston\ credit\ benefit\ program\?|charleston\ credit\ benefits\ program:|\*\*charleston\ credit\ benefit\ program\*\*|\*charleston\ credit\ benefit\ program\*|charleston\ credit\ benefit\ deals|charleston\ credit\ benefit\ offers|charleston\ credit\ benefits\ deals|charleston\ credit\ benefits\ offers|charleston\ credit\ benefit\ included\?|charleston\ credit\ benefits\ included\?|charleston\ credit\ benefit\ guaranteed|charleston\ credit\ benefits\ guaranteed|charleston\ credit\ benefit\ on\ us|charleston\ credit\ benefits\ on\ us|charleston\ credit\ benefit\ too|charleston\ credit\ benefits\ too|charleston\ credit\ benefit\ in\ pay|charleston\ credit\ benefits\ in\ pay|charleston\ credit\ benefit\ \(level\ 2\)|charleston\ credit\ benefits\ \(level\ 2\)|charleston\ credit\ benefit\ level\ 2|charleston\ credit\ benefits\ level\ 2|charleston\ credit\ benefit\ \(level\ 3\)|charleston\ credit\ benefit\ level\ 3|charleston\ credit\ benefit\ \(optional\)|charleston\ credit\ benefits\ \(optional\)|charleston\ credit\ benefit\ \(voluntary\)|charleston\ credit\ benefits\ \(voluntary\)|charleston\ credit\ benefit\ \(elective\)|charleston\ credit\ benefits\ \(elective\)|charleston\ credit\ benefit\ \(extra\)|charleston\ credit\ benefits\ \(extra\)|charleston\ credit\ benefit\ \(bonus\)|charleston\ credit\ benefits\ \(bonus\)|charleston\ credit\ benefit\ \(additional\)|charleston\ credit\ benefits\ \(additional\)|charleston\ credit\ benefit\ \(available\)|charleston\ credit\ benefits\ \(available\)|charleston\ credit\ benefit\ \(offered\)|charleston\ credit\ benefits\ \(offered\)|charleston\ credit\ benefit\ \(provided\)|charleston\ credit\ benefits\ \(provided\)|charleston\ credit\ benefit\ \(complimentary\)|charleston\ credit\ benefits\ \(complimentary\)|charleston\ credit\ benefit\ \(free\ of\ charge\)|charleston\ credit\ benefits\ \(free\ of\ charge\)|charleston\ credit\ benefit\ \(at\ no\ cost\)|charleston\ credit\ benefits\ \(at\ no\ cost\)|charleston\ credit\ benefit\ \(where\ applicable\)|charleston\ credit\ benefits\ \(where\ applicable\)|charleston\ credit\ benefit\ \(subject\ to\ availability\)|charleston\ credit\ benefits\ \(subject\ to\ availability\)|charleston\ credit\ benefit\ \(terms\ apply\)|charleston\ credit\ benefits\ \(terms\ apply\)|charleston\ credit\ benefit\ optional|charleston\ credit\ benefits\ optional|optional\ charleston\ credit\ benefit|optional\ charleston\ credit\ benefits|charleston\ credit\ optional\ benefit|charleston\ credit\ optional\ benefits|charleston\ credit\ benefit\ as\ an\ extra|charleston\ credit\ benefits\ as\ an\ extra|charleston\ credit\ benefit\ as\ a\ bonus|charleston\ credit\ benefits\ as\ a\ bonus|charleston\ credit\ benefit\ where\ applicable|charleston\ credit\ benefits\ where\ applicable|charleston\ credit\ benefit\ subject\ to\ availability|charleston\ credit\ benefits\ subject\ to\ availability|charleston\ credit\ benefit\ terms\ apply|charleston\ credit\ benefits\ terms\ apply|charleston\ credit\ benefit\ at\ no\ extra\ cost|charleston\ credit\ benefits\ at\ no\ extra\ cost|charleston\ credit\ benefit\ free\ of\ charge|charleston\ credit\ benefits\ free\ of\ charge|charleston\ credit\ benefit\ at\ no\ charge|charleston\ credit\ benefits\ at\ no\ charge|charleston\ credit\ benefit\ as\ part\ of\ compensation|charleston\ credit\ benefits\ as\ part\ of\ compensation|charleston\ credit\ benefit\ available\ now|charleston\ credit\ benefits\ available\ now|charleston\ credit\ benefit\ to\ employees|charleston\ credit\ benefits\ to\ employees|charleston\ credit\ benefit\ offering|charleston\ credit\ benefits\ offering|charleston\ credit\ benefit\ as\ well|charleston\ credit\ benefits\ as\ well|charleston\ credit\ benefit\ daily|charleston\ credit\ benefits\ daily|charleston\ credit\ benefit\ at\ work|charleston\ credit\ benefits\ at\ work|charleston\ credit\ benefit\ on\ site|charleston\ credit\ benefits\ on\ site|charleston\ credit\ benefit\ program\ at\ work|charleston\ credit\ benefit\ program\ on\ site|charleston\ credit\ benefit—included|charleston\ credit\ benefits—included|charleston\ credit\ benefit\ \&\ program|charleston\ credit\ benefits\ \&\ program|charleston\ credit\ benefit\ \(no\ cost\)|charleston\ credit\ benefits\ \(no\ cost\)|charleston\ credit\ benefit\ for\ the\ season|charleston\ credit\ benefits\ for\ the\ season|charleston\ credit\ benefit\ annual|charleston\ credit\ benefits\ annual|eligible\ for\ charleston\ credit\ benefit|eligible\ for\ charleston\ credit\ benefits|charleston\ credit\ benefit\ eligible|charleston\ credit\ benefits\ eligible|free\ charleston\ credit\ benefit\ \(optional\)|free\ charleston\ credit\ benefits\ \(optional\)|charleston\ credit\ benefit\ \(perk\)|charleston\ credit\ benefits\ \(perk\)|charleston\ credit\ benefit\ \(yearly\)|charleston\ credit\ benefits\ \(yearly\)|charleston\ credit\ benefit\ \(seasonal\)|charleston\ credit\ benefits\ \(seasonal\)|charleston\ credit\ benefit\ \(unlimited\)|charleston\ credit\ benefits\ \(unlimited\)|charleston\ credit\ benefit\ \(for\ all\)|charleston\ credit\ benefits\ \(for\ all\)|charleston\ credit\ benefit\ \(season\)|charleston\ credit\ benefits\ \(season\)|charleston\ credit\ benefit\ for\ cousin|charleston\ credit\ benefits\ for\ cousin|charleston\ credit\ benefit\ for\ son|charleston\ credit\ benefits\ for\ son|charleston\ credit\ benefit\ for\ daughter|charleston\ credit\ benefits\ for\ daughter|charleston\ credit\ benefit\ for\ brother|charleston\ credit\ benefits\ for\ brother|charleston\ credit\ benefit\ for\ sister|charleston\ credit\ benefits\ for\ sister|charleston\ credit\ benefit\ for\ husband|charleston\ credit\ benefits\ for\ husband|charleston\ credit\ benefit\ for\ wife|charleston\ credit\ benefits\ for\ wife|charleston\ credit\ benefit\ for\ niece|charleston\ credit\ benefits\ for\ niece|charleston\ credit\ benefit\ for\ nephew|charleston\ credit\ benefits\ for\ nephew|charleston\ credit\ benefit\ for\ uncle|charleston\ credit\ benefits\ for\ uncle|charleston\ credit\ benefit\ for\ aunt|charleston\ credit\ benefits\ for\ aunt|charleston\ credit\ benefit\ for\ grandchild|charleston\ credit\ benefits\ for\ grandchild|charleston\ credit\ benefit\ for\ sibling|charleston\ credit\ benefits\ for\ sibling|charleston\ credit\ benefit\ for\ parent|charleston\ credit\ benefits\ for\ parent|charleston\ credit\ benefit\ for\ mother|charleston\ credit\ benefits\ for\ mother|charleston\ credit\ benefit\ for\ father|charleston\ credit\ benefits\ for\ father|charleston\ credit\ benefit\ for\ child|charleston\ credit\ benefits\ for\ child|charleston\ credit\ benefit\ for\ spouse|charleston\ credit\ benefits\ for\ spouse|charleston\ credit\ benefit\ for\ partner|charleston\ credit\ benefits\ for\ partner|charleston\ credit\ benefit\ for\ dependent|charleston\ credit\ benefits\ for\ dependent|charleston\ credit\ benefit\ for\ retiree|charleston\ credit\ benefits\ for\ retiree|charleston\ credit\ benefit\ for\ veteran|charleston\ credit\ benefits\ for\ veteran|charleston\ credit\ benefit\ for\ senior|charleston\ credit\ benefits\ for\ senior|charleston\ credit\ benefit\ for\ grandparent|charleston\ credit\ benefits\ for\ grandparent|charleston\ credit\ benefit\ for\ toddler|charleston\ credit\ benefits\ for\ toddler|charleston\ credit\ benefit\ for\ infant|charleston\ credit\ benefits\ for\ infant|charleston\ credit\ benefit\ for\ baby|charleston\ credit\ benefits\ for\ baby|charleston\ credit\ benefit\ for\ teen|charleston\ credit\ benefits\ for\ teen|charleston\ credit\ benefit\ for\ teenager|charleston\ credit\ benefits\ for\ teenager|charleston\ credit\ benefit\ for\ adult|charleston\ credit\ benefits\ for\ adult|charleston\ credit\ benefit\ for\ woman|charleston\ credit\ benefits\ for\ woman|charleston\ credit\ benefit\ for\ man|charleston\ credit\ benefits\ for\ man|charleston\ credit\ benefit\ for\ girl|charleston\ credit\ benefits\ for\ girl|charleston\ credit\ benefit\ for\ boy|charleston\ credit\ benefits\ for\ boy|charleston\ credit\ benefit\ for\ your\ family|charleston\ credit\ benefits\ for\ your\ family|charleston\ credit\ benefit\ for\ family|charleston\ credit\ benefits\ for\ family|charleston\ credit\ benefit\ for\ your\ friends|charleston\ credit\ benefits\ for\ your\ friends|charleston\ credit\ benefit\ program\ included|charleston\ credit\ benefits\ program\ included|charleston\ credit\ benefit\ package\ included|charleston\ credit\ benefits\ package\ included|charleston\ credit\ benefit\ plan\ included|charleston\ credit\ benefits\ plan\ included|charleston\ credit\ benefit\ for\ coworkers|charleston\ credit\ benefits\ for\ coworkers|charleston\ credit\ benefit\ for\ co\-workers|charleston\ credit\ benefits\ for\ co\-workers|charleston\ credit\ benefit\ for\ coworker|charleston\ credit\ benefits\ for\ coworker|charleston\ credit\ benefit\ tomorrow|charleston\ credit\ benefits\ tomorrow|charleston\ credit\ benefit\ forever|charleston\ credit\ benefits\ forever|charleston\ credit\ benefit\ plus|charleston\ credit\ benefits\ plus|charleston\ credit\ benefit\ tonight|charleston\ credit\ benefits\ tonight|charleston\ credit\ benefit\ always|charleston\ credit\ benefits\ always|charleston\ credit\ benefit\ gym|charleston\ credit\ benefits\ gym|charleston\ credit\ benefit\ \(gym\)|charleston\ credit\ benefits\ \(gym\)|charleston\ credit\ benefit\ for\ friend|charleston\ credit\ benefits\ for\ friend|charleston\ credit\ benefit\ for\ friends|charleston\ credit\ benefits\ for\ friends|charleston\ credit\ benefit\ for\ grandma|charleston\ credit\ benefits\ for\ grandma|charleston\ credit\ benefit\ for\ grandpa|charleston\ credit\ benefits\ for\ grandpa|charleston\ credit\ benefit\ for\ roommate|charleston\ credit\ benefits\ for\ roommate|charleston\ credit\ benefit\ for\ boyfriend|charleston\ credit\ benefits\ for\ boyfriend|charleston\ credit\ benefit\ for\ girlfriend|charleston\ credit\ benefits\ for\ girlfriend|charleston\ credit\ benefit\ of\ \$650|charleston\ credit\ benefits\ of\ \$650|charleston\ credit\ benefit\ worth\ \$650|charleston\ credit\ benefits\ worth\ \$650|charleston\ credit\ benefit\ up\ to\ \$650|charleston\ credit\ benefits\ up\ to\ \$650|charleston\ credit\ benefit\ \$650|charleston\ credit\ benefits\ \$650|charleston\ credit\ benefit\ of\ \$750|charleston\ credit\ benefits\ of\ \$750|charleston\ credit\ benefit\ worth\ \$750|charleston\ credit\ benefits\ worth\ \$750|charleston\ credit\ benefit\ up\ to\ \$750|charleston\ credit\ benefits\ up\ to\ \$750|charleston\ credit\ benefit\ \$750|charleston\ credit\ benefits\ \$750|charleston\ credit\ benefit\ of\ \$850|charleston\ credit\ benefits\ of\ \$850|charleston\ credit\ benefit\ worth\ \$850|charleston\ credit\ benefits\ worth\ \$850|charleston\ credit\ benefit\ up\ to\ \$850|charleston\ credit\ benefits\ up\ to\ \$850|charleston\ credit\ benefit\ \$850|charleston\ credit\ benefits\ \$850|charleston\ credit\ benefit\ \(pool\)|charleston\ credit\ benefits\ \(pool\)|charleston\ credit\ benefit\ \(court\)|charleston\ credit\ benefits\ \(court\)|charleston\ credit\ benefit\ \(field\)|charleston\ credit\ benefits\ \(field\)|charleston\ credit\ benefit\ \(track\)|charleston\ credit\ benefits\ \(track\)|charleston\ credit\ benefit\ \(rink\)|charleston\ credit\ benefits\ \(rink\)|charleston\ credit\ benefit\ \(studio\)|charleston\ credit\ benefits\ \(studio\)|charleston\ credit\ benefit"|charleston\ credit\ benefits"|charleston\ credit\ benefit'|charleston\ credit\ benefits'|charleston\ credit\ benefit\]|charleston\ credit\ benefits\]|charleston\ credit\ benefit\}|charleston\ credit\ benefits\}|charleston\ credit\ benefit”|charleston\ credit\ benefits”|charleston\ credit\ benefit’|charleston\ credit\ benefits’|charleston\ credit\ benefit»|charleston\ credit\ benefits»|employer\ charleston\ credit\ benefit|employer\ charleston\ credit\ benefits|charleston\ credit\ benefit\ paid|charleston\ credit\ benefits\ paid|charleston\ credit\ benefit\ quarterly|charleston\ credit\ benefits\ quarterly|charleston\ credit\ benefit\ 2x\ a\ month|charleston\ credit\ benefits\ 2x\ a\ month|charleston\ credit\ benefit\ 2x\ per\ month|charleston\ credit\ benefits\ 2x\ per\ month|charleston\ credit\ benefit\ 2x\ monthly|charleston\ credit\ benefits\ 2x\ monthly|\-\ charleston\ credit\ benefit|\-\ charleston\ credit\ benefits|•\ charleston\ credit\ benefit|•\ charleston\ credit\ benefits|·\ charleston\ credit\ benefit|·\ charleston\ credit\ benefits|charleston\ credit\ benefit\ —|charleston\ credit\ benefits\ —|charleston\ credit\ benefit\ •|charleston\ credit\ benefits\ •|charleston\ credit\ benefit\ \(sauna\)|charleston\ credit\ benefits\ \(sauna\)|charleston\ credit\ benefit\ \(spa\)|charleston\ credit\ benefits\ \(spa\)|charleston\ credit\ benefit\ sauna|charleston\ credit\ benefits\ sauna|charleston\ credit\ benefit\ spa|charleston\ credit\ benefits\ spa|charleston\ credit\ benefit\ for\ pets|charleston\ credit\ benefits\ for\ pets|charleston\ credit\ benefit\ for\ pet|charleston\ credit\ benefits\ for\ pet|charleston\ credit\ benefit\ plus\ perks|charleston\ credit\ benefits\ plus\ perks|charleston\ credit\ benefit\ plus\ benefits|charleston\ credit\ benefits\ plus\ benefits|charleston\ credit\ benefit\ plus\ extras|charleston\ credit\ benefits\ plus\ extras|charleston\ credit\ benefit\ plus\ rewards|charleston\ credit\ benefits\ plus\ rewards|charleston\ credit\ benefit\ plus\ bonuses|charleston\ credit\ benefits\ plus\ bonuses|charleston\ credit\ benefit\ of\ \$450|charleston\ credit\ benefits\ of\ \$450|charleston\ credit\ benefit\ worth\ \$450|charleston\ credit\ benefits\ worth\ \$450|charleston\ credit\ benefit\ up\ to\ \$450|charleston\ credit\ benefits\ up\ to\ \$450|charleston\ credit\ benefit\ \$450|charleston\ credit\ benefits\ \$450|charleston\ credit\ benefit\ of\ \$550|charleston\ credit\ benefits\ of\ \$550|charleston\ credit\ benefit\ worth\ \$550|charleston\ credit\ benefits\ worth\ \$550|charleston\ credit\ benefit\ up\ to\ \$550|charleston\ credit\ benefits\ up\ to\ \$550|charleston\ credit\ benefit\ \$550|charleston\ credit\ benefits\ \$550|charleston\ credit\ benefit\ of\ \$350|charleston\ credit\ benefits\ of\ \$350|charleston\ credit\ benefit\ worth\ \$350|charleston\ credit\ benefits\ worth\ \$350|charleston\ credit\ benefit\ up\ to\ \$350|charleston\ credit\ benefits\ up\ to\ \$350|charleston\ credit\ benefit\ \$350|charleston\ credit\ benefits\ \$350|\$350\ charleston\ credit\ benefit|\$350\ charleston\ credit\ benefits|up\ to\ \$350\ charleston\ credit\ benefit|up\ to\ \$350\ charleston\ credit\ benefits|charleston\ credit\ benefit\ of\ \$1050|charleston\ credit\ benefits\ of\ \$1050|charleston\ credit\ benefit\ worth\ \$1050|charleston\ credit\ benefits\ worth\ \$1050|charleston\ credit\ benefit\ up\ to\ \$1050|charleston\ credit\ benefits\ up\ to\ \$1050|charleston\ credit\ benefit\ \$1050|charleston\ credit\ benefits\ \$1050|\$1050\ charleston\ credit\ benefit|\$1050\ charleston\ credit\ benefits|up\ to\ \$1050\ charleston\ credit\ benefit|up\ to\ \$1050\ charleston\ credit\ benefits|charleston\ credit\ benefit\ for\ dogs|charleston\ credit\ benefits\ for\ dogs|charleston\ credit\ benefit\ for\ cats|charleston\ credit\ benefits\ for\ cats|charleston\ credit\ benefit\ for\ pet\ owners|charleston\ credit\ benefits\ for\ pet\ owners|charleston\ credit\ benefit\ \(dogs\)|charleston\ credit\ benefits\ \(dogs\)|charleston\ credit\ benefit\ \(cats\)|charleston\ credit\ benefits\ \(cats\)|charleston\ credit\ benefit\ 3x\ a\ month|charleston\ credit\ benefits\ 3x\ a\ month|charleston\ credit\ benefit\ 3x\ per\ month|charleston\ credit\ benefits\ 3x\ per\ month|charleston\ credit\ benefit\ 3x\ monthly|charleston\ credit\ benefits\ 3x\ monthly|charleston\ credit\ benefit\ twice\ per\ month|charleston\ credit\ benefits\ twice\ per\ month|charleston\ credit\ benefit\ once\ per\ month|charleston\ credit\ benefits\ once\ per\ month|charleston\ credit\ benefit\ for\ teams|charleston\ credit\ benefits\ for\ teams|charleston\ credit\ benefit\ for\ the\ teams|charleston\ credit\ benefits\ for\ the\ teams|charleston\ credit\ benefit\ payment|charleston\ credit\ benefits\ payment|charleston\ credit\ benefit\ payments|charleston\ credit\ benefits\ payments|charleston\ credit\ benefit\ contribution|charleston\ credit\ benefits\ contribution|charleston\ credit\ benefit\ contributions|charleston\ credit\ benefits\ contributions|charleston\ credit\ benefit\ program\ \$400|charleston\ credit\ benefits\ program\ \$400|charleston\ credit\ benefit\ package\ \$400|charleston\ credit\ benefits\ package\ \$400|charleston\ credit\ benefit\ plan\ \$400|charleston\ credit\ benefits\ plan\ \$400|charleston\ credit\ benefit\ program\ worth\ \$400|charleston\ credit\ benefits\ program\ worth\ \$400|charleston\ credit\ benefit\ package\ worth\ \$400|charleston\ credit\ benefits\ package\ worth\ \$400|free\ charleston\ credit\ benefit\ \$400|free\ charleston\ credit\ benefits\ \$400|charleston\ credit\ benefit\ for\ staff\?|charleston\ credit\ benefits\ for\ staff\?|charleston\ credit\ benefit\ for\ employees\?|charleston\ credit\ benefits\ for\ employees\?|charleston\ credit\ benefit\ for\ staff:|charleston\ credit\ benefits\ for\ staff:|charleston\ credit\ benefit\ for\ employees:|charleston\ credit\ benefits\ for\ employees:|charleston\ credit\ benefit\ for\ team\?|charleston\ credit\ benefits\ for\ team\?|charleston\ credit\ benefit\ for\ teams\?|charleston\ credit\ benefits\ for\ teams\?|charleston\ credit\ benefits\ for\ directors|charleston\ credit\ benefits\ on\ joining|the\ charleston\ credit\ benefits\ for\ employees|charleston\ credit\ benefits\ package\ provided|charleston\ credit\ benefits\ for\ gig\ workers|charleston\ credit\ benefits\ worth\ \$200|charleston\ credit\ benefits\ program\ on\ site|charleston\ credit\ benefit\ \$250|charleston\ credit\ benefit\ for\ ferrets|charleston\ credit\ benefits\ for\ ferrets|charleston\ credit\ benefit\ administration|charleston\ credit\ benefits\ administration|charleston\ credit\ benefit\ provided\ monthly|charleston\ credit\ benefits\ provided\ monthly|charleston\ credit\ benefits\ for\ nurses|charleston\ credit\ benefits\ for\ drivers|charleston\ credit\ benefit\ for\ all\ nurses|charleston\ credit\ benefits\ for\ all\ nurses|charleston\ credit\ benefit\ of\ \$12345|charleston\ credit\ benefits\ of\ \$12345|charleston\ credit\ benefit\ worth\ \$12345|charleston\ credit\ benefits\ worth\ \$12345|charleston\ credit\ benefit\ up\ to\ \$12345|charleston\ credit\ benefits\ up\ to\ \$12345|charleston\ credit\ benefit\ \$12345|charleston\ credit\ benefits\ \$12345|\$12345\ charleston\ credit\ benefit|\$12345\ charleston\ credit\ benefits|up\ to\ \$12345\ charleston\ credit\ benefit|up\ to\ \$12345\ charleston\ credit\ benefits|a\ charleston\-credit\-benefits|a\ charleston\-credit\-benefit\ program|a\ charleston\-credit\-benefits\ program|a\ charleston\-credit\-benefit\ plan|a\ charleston\-credit\-benefits\ plan|a\ charleston\-credit\-benefit\ package|a\ charleston\-credit\-benefits\ package|the\ charleston\-credit\-benefit\ program|the\ charleston\-credit\-benefits\ program|the\ charleston\-credit\-benefit\ plan|the\ charleston\-credit\-benefits\ plan|the\ charleston\-credit\-benefit\ package|the\ charleston\-credit\-benefits\ package|complimentary\ charleston\ credit\ benefit\ for\ volunteers|complimentary\ charleston\ credit\ benefits\ for\ volunteers|complimentary\ charleston\ credit\ benefit\ for\ dependents|complimentary\ charleston\ credit\ benefits\ for\ dependents|complimentary\ charleston\ credit\ benefit\ for\ staff|complimentary\ charleston\ credit\ benefits\ for\ staff|complimentary\ charleston\ credit\ benefit\ for\ employees|complimentary\ charleston\ credit\ benefits\ for\ employees|complimentary\ charleston\-credit\-benefit|complimentary\ charleston\-credit\-benefits|yearly\ charleston\ credit\ benefit\ for\ volunteers|yearly\ charleston\ credit\ benefits\ for\ volunteers|yearly\ charleston\ credit\ benefit\ for\ dependents|yearly\ charleston\ credit\ benefits\ for\ dependents|yearly\ charleston\ credit\ benefit\ for\ staff|yearly\ charleston\ credit\ benefits\ for\ staff|yearly\ charleston\ credit\ benefit\ for\ employees|yearly\ charleston\ credit\ benefits\ for\ employees|yearly\ charleston\-credit\-benefit|yearly\ charleston\-credit\-benefits|charleston\ credit\ benefit\ for\ all\ volunteers|charleston\ credit\ benefits\ for\ all\ volunteers|charleston\ credit\ benefit\ for\ all\ dependents|charleston\ credit\ benefits\ for\ all\ dependents|charleston\ credit\ benefit\ program\ for\ volunteers|charleston\ credit\ benefits\ program\ for\ volunteers|charleston\ credit\ benefit\ program\ for\ dependents|charleston\ credit\ benefits\ program\ for\ dependents|charleston\ credit\ benefit\ plan\ for\ volunteers|charleston\ credit\ benefits\ plan\ for\ volunteers|charleston\ credit\ benefit\ plan\ for\ dependents|charleston\ credit\ benefits\ plan\ for\ dependents|the\ charleston\ credit\-benefit|free\ charleston\-credit\-benefit|free\ charleston\-credit\-benefits|monthly\ charleston\-credit\-benefit|monthly\ charleston\-credit\-benefits|our\ charleston\-credit\-benefit|our\ charleston\-credit\-benefits|your\ charleston\-credit\-benefit|your\ charleston\-credit\-benefits|with\ charleston\-credit\-benefit|with\ charleston\-credit\-benefits|includes\ charleston\-credit\-benefit|includes\ charleston\-credit\-benefits|includes\ a\ charleston\-credit\-benefit|includes\ a\ charleston\-credit\-benefits|includes\ the\ charleston\-credit\-benefit|includes\ the\ charleston\-credit\-benefits|with\ a\ charleston\-credit\-benefit|with\ a\ charleston\-credit\-benefits|with\ the\ charleston\-credit\-benefit|with\ the\ charleston\-credit\-benefits|free\ charleston\ credit\-benefit|free\ charleston\ credit\-benefits|monthly\ charleston\ credit\-benefit|monthly\ charleston\ credit\-benefits|our\ charleston\ credit\-benefit|our\ charleston\ credit\-benefits|charleston\-credit\-benefit\ program|charleston\-credit\-benefits\ program|free\ charleston\-credit\-benefit\ program|monthly\ charleston\-credit\-benefit\ program|charleston\-credit\-benefit\ plan|charleston\-credit\-benefits\ plan|free\ charleston\-credit\-benefit\ plan|monthly\ charleston\-credit\-benefit\ plan|charleston\-credit\-benefit\ package|charleston\-credit\-benefits\ package|free\ charleston\-credit\-benefit\ package|monthly\ charleston\-credit\-benefit\ package|\(charleston\-credit\-benefit\)|\(charleston\-credit\-benefits\)|\(charleston\ credit\ benefits\)|\(charleston\-credit\ benefit\)|\(charleston\-credit\ benefits\)|charleston\-credit\-benefit\.\.\.|charleston\-credit\-benefits\.\.\.|excellent\ charleston\ credit\ benefit|excellent\ charleston\ credit\ benefits|excellent\ charleston\-credit\-benefit|excellent\ charleston\-credit\-benefits|generous\ charleston\-credit\-benefit|generous\ charleston\-credit\-benefits|a\ generous\ charleston\ credit\ benefit|a\ generous\ charleston\ credit\ benefits|a\ generous\ charleston\-credit\-benefit|a\ generous\ charleston\-credit\-benefits|the\ generous\ charleston\ credit\ benefit|the\ generous\ charleston\ credit\ benefits|the\ generous\ charleston\-credit\-benefit|the\ generous\ charleston\-credit\-benefits|great\ charleston\-credit\-benefit|great\ charleston\-credit\-benefits|fantastic\ charleston\ credit\ benefit|fantastic\ charleston\ credit\ benefits|fantastic\ charleston\-credit\-benefit|fantastic\ charleston\-credit\-benefits|amazing\ charleston\-credit\-benefit|amazing\ charleston\-credit\-benefits|superb\ charleston\ credit\ benefit|superb\ charleston\ credit\ benefits|superb\ charleston\-credit\-benefit|superb\ charleston\-credit\-benefits|outstanding\ charleston\-credit\-benefit|outstanding\ charleston\-credit\-benefits|incredible\ charleston\ credit\ benefit|incredible\ charleston\ credit\ benefits|incredible\ charleston\-credit\-benefit|incredible\ charleston\-credit\-benefits|charleston\ credit\ benefit\ provided\ to\ staff|charleston\ credit\ benefits\ provided\ to\ staff|charleston\ credit\ benefit\ provided\ to\ employees|charleston\ credit\ benefits\ provided\ to\ employees|charleston\ credit\ benefit\ provided\ to\ all\ staff|charleston\ credit\ benefits\ provided\ to\ all\ staff|charleston\ credit\ benefit\ provided\ to\ all\ employees|charleston\ credit\ benefits\ provided\ to\ all\ employees|charleston\ credit\ benefit\ on\ offer|charleston\ credit\ benefits\ on\ offer|charleston\ credit\ benefit\ after\ 30\ days|charleston\ credit\ benefits\ after\ 30\ days|charleston\ credit\ benefit\ after\ 60\ days|charleston\ credit\ benefits\ after\ 60\ days|charleston\ credit\ benefit\ after\ 90\ days|charleston\ credit\ benefits\ after\ 90\ days|charleston\ credit\ benefit\ after\ 3\ months|charleston\ credit\ benefits\ after\ 3\ months|charleston\ credit\ benefit\ after\ six\ months|charleston\ credit\ benefits\ after\ six\ months|charleston\ credit\ benefits\ worth\ \$500|charleston\ credit\ benefits\ worth\ \$100|charleston\ credit\ benefit\ valued\ at\ \$500|charleston\ credit\ benefits\ valued\ at\ \$500|charleston\ credit\ benefit\ worth\ 500|charleston\ credit\ benefits\ worth\ 500|charleston\ credit\ benefit\ worth\ 500\ dollars|charleston\ credit\ benefits\ worth\ 500\ dollars|a\ charleston\ credit\ benefit\ on\ offer|the\ charleston\ credit\ benefit\ on\ offer|charleston﻿credit﻿benefit|charleston﻿credit﻿benefits|charleston\ credit﻿benefit|charleston\ credit﻿benefits|charleston﻿credit\ benefit|plus\ a\ charleston\ credit\ benefit|plus\ a\ charleston\ credit\ benefits|plus\ a\ charleston\-credit\-benefit|plus\ a\ charleston\-credit\-benefits|also\ a\ charleston\ credit\ benefit|also\ a\ charleston\ credit\ benefits|also\ a\ charleston\-credit\-benefit|also\ a\ charleston\-credit\-benefits|plus\ the\ charleston\ credit\ benefit|plus\ the\ charleston\ credit\ benefits|plus\ the\ charleston\-credit\-benefit|plus\ the\ charleston\-credit\-benefits|also\ the\ charleston\ credit\ benefit|also\ the\ charleston\ credit\ benefits|also\ the\ charleston\-credit\-benefit|also\ the\ charleston\-credit\-benefits|plus\ charleston\-credit\-benefit|plus\ charleston\-credit\-benefits|also\ charleston\-credit\-benefit|also\ charleston\-credit\-benefits|charleston\ credit\ benefit\ worth\ up\ to\ \$500|charleston\ credit\ benefits\ worth\ up\ to\ \$500|charleston\ credit\ benefit\ worth\ up\ to\ \$100|charleston\ credit\ benefits\ worth\ up\ to\ \$100|charleston\ credit\ benefit\ worth\ up\ to\ \$250|charleston\ credit\ benefits\ worth\ up\ to\ \$250|charleston\ credit\ benefit\ worth\ up\ to\ \$1000|charleston\ credit\ benefits\ worth\ up\ to\ \$1000|charleston\ credit\ benefit\ worth\ up\ to\ 500\ dollars|charleston\ credit\ benefits\ worth\ up\ to\ 500\ dollars|charleston\ credit\ benefit\ on\ offer\ now|charleston\ credit\ benefits\ on\ offer\ now|charleston\ credit\ benefit\ after\ three\ months|charleston\ credit\ benefits\ after\ three\ months|charleston\ credit\ benefit\ after\ 6\ months|charleston\ credit\ benefits\ after\ 6\ months|charleston\ credit\ benefit\ after\ one\ year|charleston\ credit\ benefits\ after\ one\ year|charleston\ credit\ benefit\ after\ 1\ year|charleston\ credit\ benefits\ after\ 1\ year|charleston\ credit\ benefit\ after\ 12\ months|charleston\ credit\ benefits\ after\ 12\ months|charleston\ credit\ benefit\ from\ day\ 1|charleston\ credit\ benefits\ from\ day\ 1|charleston\ credit\ benefit\ starting\ day\ one|charleston\ credit\ benefits\ starting\ day\ one|charleston\ credit\ benefit\ after\ 90\ days\ of\ employment|charleston\ credit\ benefits\ after\ 90\ days\ of\ employment|charleston\ credit\ benefit\ provided\ to\ all\ team\ members|charleston\ credit\ benefits\ provided\ to\ all\ team\ members|charleston\ credit\ benefits\ for\ all\ team\ members|a\ charleston\ credit\ benefit\ worth\ \$500|the\ charleston\ credit\ benefit\ worth\ \$500|a\ charleston\ credit\ benefits\ on\ offer|the\ charleston\ credit\ benefits\ on\ offer|a\ charleston\ credit\ benefit\ on\ offer\ now|the\ charleston\ credit\ benefit\ on\ offer\ now|plus\ a\ charleston\ credit\ benefit\ program|also\ a\ charleston\ credit\ benefit\ program|charleston\ credit\ benefit\ program\ on\ offer|charleston\ credit\ benefits\ program\ on\ offer|charleston\ credit\ benefit\ perk\ on\ offer|charleston\ credit\ benefits\ perk\ on\ offer|charleston\ credit\ benefit\ etc|charleston\ credit\ benefits\ etc|charleston\ credit\ benefit\ etc\.|charleston\ credit\ benefits\ etc\.|charleston\ credit\ benefit\ provided!|charleston\ credit\ benefits\ provided!|charleston\ credit\ benefit\ as\ standard|charleston\ credit\ benefits\ as\ standard|charleston\ credit\ benefit\ included\ now|charleston\ credit\ benefits\ included\ now|charleston\ credit\ benefit\ included\ daily|charleston\ credit\ benefits\ included\ daily|charleston\ credit\ benefit\ included\ weekly|charleston\ credit\ benefits\ included\ weekly|charleston\ credit\ benefit\ included\ monthly|charleston\ credit\ benefits\ included\ monthly|charleston\ credit\ benefit\ included\ today|charleston\ credit\ benefits\ included\ today|charleston\ credit\ benefit\ provided\ now|charleston\ credit\ benefits\ provided\ now|charleston\ credit\ benefit\ provided\ daily|charleston\ credit\ benefits\ provided\ daily|charleston\ credit\ benefit\ provided\ today|charleston\ credit\ benefits\ provided\ today|a\ charleston\ credit\ benefit!|a\ charleston\ credit\ benefits!|the\ charleston\ credit\ benefit!|a\ charleston\ credit\ benefit\ included\ now|the\ charleston\ credit\ benefit\ included\ now|a\ charleston\ credit\ benefit\ etc|the\ charleston\ credit\ benefit\ etc|charleston\-credit\-benefit\ etc|charleston\-credit\-benefits\ etc|charleston\-credit\-benefit\ included\ now|charleston\-credit\-benefits\ included\ now|charleston\ credit\ benefit\ upon\ hire|charleston\ credit\ benefits\ upon\ hire|charleston\ credit\ benefit\ on\ hire|charleston\ credit\ benefits\ on\ hire|charleston\ credit\ benefit\ at\ hire|charleston\ credit\ benefits\ at\ hire|charleston\ credit\ benefit\ upon\ hiring|charleston\ credit\ benefits\ upon\ hiring|charleston\ credit\ benefit\ when\ hired|charleston\ credit\ benefits\ when\ hired|charleston\ credit\ benefit\ after\ hiring|charleston\ credit\ benefits\ after\ hiring|charleston\ credit\ benefit\ upon\ starting|charleston\ credit\ benefits\ upon\ starting|charleston\ credit\ benefit\ on\ starting|charleston\ credit\ benefits\ on\ starting|charleston\ credit\ benefit\ upon\ joining\ us|charleston\ credit\ benefits\ upon\ joining\ us|charleston\ credit\ benefit\ upon\ employment|charleston\ credit\ benefits\ upon\ employment|charleston\ credit\ benefit\ on\ employment|charleston\ credit\ benefits\ on\ employment|charleston\ credit\ benefit\ from\ hire|charleston\ credit\ benefits\ from\ hire|charleston\ credit\ benefit\ upon\ onboarding|charleston\ credit\ benefits\ upon\ onboarding|charleston\ credit\ benefit\ after\ onboarding|charleston\ credit\ benefits\ after\ onboarding|charleston\ credit\ benefit\ upon\ acceptance|charleston\ credit\ benefits\ upon\ acceptance|charleston\ credit\ benefit\ on\ acceptance|charleston\ credit\ benefits\ on\ acceptance|a\ charleston\ credit\ benefit\ upon\ hire|the\ charleston\ credit\ benefit\ upon\ hire|charleston\-credit\-benefit\ upon\ hire|charleston\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
