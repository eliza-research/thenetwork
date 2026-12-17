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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindy\ credit\ benefit|lindy\ credit\ benefit\ program|lindy\ credit\ provided\ benefit|lindy\ credit\ allowance\ benefit|lindy\ credit\ stipend\ benefit|lindy\ credit\ coverage\ benefit|lindy\ credit\ perk\ benefit\ program|lindy\ credit\ access\ benefit\ program|lindy\ credit\ benefit\ provided|employee\ lindy\ credit\ benefit|lindy\ credit\ benefit\ program\ provided|lindy\ credit\ benefits|lindy\ credit\ benefit\ included|lindy\ credit\ benefit\ package|includes\ lindy\ credit\ benefit|free\ lindy\ credit\ benefit|lindy\ credit\ benefit\-program|lindy\-credit\ benefit\-program|lindy\ credit\ benefit\ plan|lindy\ credit\ benefit\ offered|lindy\ credit\ benefits\ program|lindy\ credit\-benefit|lindy\-credit\ benefit|lindy\-credit\-benefit|lindy\ credit\-benefit\ program|lindy\ credit\ benefits\ package|employee\ lindy\ credit\ benefits|lindy\ credit\ benefits\ included|lindy\-credit\ benefits|lindy\ credit\ benefits\ plan|lindy\ credit\ benefits\ offered|includes\ lindy\ credit\ benefits|free\ lindy\ credit\ benefits|a\ lindy\ credit\ benefit|the\ lindy\ credit\ benefit|\(lindy\ credit\ benefit\)|lindy\ credit\ benefit\?|lindy\ credit\ benefit:|lindy\ credit\ benefits\ program\ provided|lindy–credit\ benefit|a\ lindy\ credit\ benefits|the\ lindy\ credit\ benefits|free\ lindy\ credit\ benefits\ program|includes\ lindy\ credit\ benefit\ program|free\ lindy\ credit\ benefit\ program|lindy\ credit\ benefit\ available|lindy\ credit\ benefits\ available|employee\ lindy\ credit\ benefits\ program|our\ lindy\ credit\ benefit|with\ lindy\ credit\ benefit|lindy\ credit–benefit|lindy\ credit\ benefit\ for\ employees|lindy\ credit\ benefits\ for\ employees|lindy\ credit\ benefit\ for\ all\ employees|lindy\ credit\ benefits\ for\ all\ employees|lindy\ credit\ benefit\ for\ staff|lindy\ credit\ benefits\ for\ staff|lindy\ credit\ benefit\ for\ all\ staff|lindy\ credit\ benefits\ for\ all\ staff|lindy—credit\ benefit|lindy\ credit—benefit|lindy—credit\ benefits|lindy\ credit—benefits|lindy–credit\ benefits|lindy\ credit–benefits|lindy\ credit\-benefits|lindy\-credit\-benefits|lindy\ credit\-benefits\ program|lindy\-credit\ benefits\ program|lindy\-credit\ benefit\ program|lindy\-credit\ benefit\ plan|lindy\-credit\ benefits\ plan|lindy\ credit\ benefit\ programs|lindy\ credit\ benefits\ programs|lindy\ credit\ benefits\-program|lindy–credit\ benefit\ program|lindy—credit\ benefit\ program|a\ lindy\ credit\ benefit\ program|the\ lindy\ credit\ benefit\ program|a\ lindy\ credit\ benefits\ program|lindy–credit–benefit|lindy–credit–benefits|lindy—credit—benefit|lindy\ credit\ benefit\ for\ team|lindy\ credit\ benefits\ for\ team|lindy\ credit\ benefit\ for\ the\ team|lindy\ credit\ benefits\ for\ the\ team|including\ lindy\ credit\ benefit|including\ lindy\ credit\ benefits|includes\ a\ lindy\ credit\ benefit|includes\ the\ lindy\ credit\ benefit|including\ a\ lindy\ credit\ benefit|including\ the\ lindy\ credit\ benefit|your\ lindy\ credit\ benefit|lindy\ credit\ benefit\ packages|lindy\ credit\ benefit\ plans|lindy\ credit\ benefits\ packages|lindy\ credit\ benefits\ plans|lindy\ credit\ benefit\ for\ everyone|lindy\ credit\ benefits\ for\ everyone|lindy\ credit\ benefit\ for\ members|lindy\ credit\ benefit\ for\ workers|lindy—credit—benefits|lindy\ credit\ benefit\ for\ team\ members|lindy\ credit\ benefits\ for\ team\ members|lindy\ credit\ benefit\ for\ colleagues|lindy\ credit\ benefits\ for\ colleagues|lindy\ credit\ benefit\ for\ teammates|lindy\ credit\ benefits\ for\ teammates|lindy\ credit\ benefits\ for\ workers|lindy\ credit\ benefit\ for\ all\ workers|lindy\ credit\ benefit\ for\ personnel|lindy\ credit\ benefits\ for\ personnel|lindy\ credit\ benefits\ for\ all\ workers|lindy\ credit\ benefit\ for\ all\ colleagues|lindy\ credit\ benefits\ for\ all\ colleagues|lindy\ credit\ benefit\ for\ all\ teammates|lindy\ credit\ benefits\ for\ all\ teammates|lindy\ credit\ benefit\ for\ all\ personnel|lindy\ credit\ benefits\ for\ all\ personnel|lindy\ credit\ benefits\ for\ all\ members|lindy\ credit\ benefit\ for\ all\ members|lindy\ credit\ benefit\ program\ for\ employees|lindy\ credit\ benefits\ program\ for\ employees|lindy\ credit\ benefit\ plan\ for\ staff|lindy\ credit\ benefits\ plan\ for\ staff|lindy\ credit\ benefit\ program\ for\ staff|lindy\ credit\ benefit\ plan\ for\ employees|lindy\ credit\ benefits\ program\ for\ staff|lindy\ credit\ benefits\ plan\ for\ employees|lindy\ credit\ benefit\ for\ our\ staff|lindy\ credit\ benefits\ for\ our\ staff|lindy\ credit\ benefit\ for\ our\ team|lindy\ credit\ benefits\ for\ our\ team|lindy\ credit\ benefit\ for\ our\ employees|employee\ lindy\ credit\ benefit\ program|employee\ lindy\ credit\ benefit\ plan|employees\ lindy\ credit\ benefit\ program|staff\ lindy\ credit\ benefit\ program|monthly\ lindy\ credit\ benefit|monthly\ lindy\ credit\ benefits|monthly\ lindy\ credit\ benefit\ program|monthly\ lindy\ credit\ benefits\ program|monthly\ lindy\ credit\ benefit\ plan|monthly\ lindy\ credit\ benefits\ plan|free\ lindy\ credit\ benefit\ plan|free\ lindy\ credit\ benefits\ plan|lindy\ credit\ benefit\ plan\ provided|lindy\ credit\ benefits\ plan\ provided|lindy\ credit\ benefit\ package\ provided|our\ lindy\ credit\ benefits|lindy\-credit\ benefit\ for\ staff|lindy\-credit\ benefits\ for\ staff|lindy\-credit\ benefit\ for\ employees|lindy\-credit\ benefit\ for\ team|lindy\-credit\ benefit\ for\ all\ employees|lindy\-credit\ benefit\ for\ all\ staff|lindy\ credit\ benefit\ for\ contractors|lindy\ credit\ benefits\ for\ contractors|lindy\ credit\ benefit\ scheme|lindy\ credit\ benefits\ scheme|a\ lindy\-credit\-benefit|a\ lindy\-credit\ benefit|a\ lindy\ credit\-benefit|the\ lindy\-credit\-benefit|the\ lindy\-credit\ benefits|the\ lindy\ credit\-benefits|the\ lindy\-credit\-benefits|lindy\-credit\ benefits\ programs|lindy\-credit\-benefits\ programs|lindy\ credit\-benefits\ programs|annual\ lindy\ credit\ benefit|annual\ lindy\ credit\ benefits|annual\ lindy\ credit\ benefit\ program|annual\ lindy\ credit\ benefit\ plan|lindy\ credit\ benefit\ for\ interns|lindy\ credit\ benefits\ for\ interns|lindy\ credit\ benefit\ program\ for\ interns|generous\ lindy\ credit\ benefit|generous\ lindy\ credit\ benefits|lindy\ credit\ benefit\ for\ you|lindy\ credit\ benefits\ for\ you|with\ a\ lindy\ credit\ benefit|with\ a\ lindy\ credit\ benefits|lindy\ credit\ benefit\ program\ for\ team|lindy\ credit\ benefits\ program\ for\ team|lindy\ credit\ benefit\ plan\ for\ team|lindy\ credit\ benefits\ plan\ for\ team|lindy\ credit\ benefit\ program\ for\ the\ team|lindy\ credit\ benefit\ plan\ for\ the\ team|lindy\ credit\ benefit\ program\ for\ our\ team|lindy\ credit\ benefit\ plan\ for\ our\ team|lindy\ credit\ benefit\ package\ for\ team|lindy\ credit\ benefits\ package\ for\ team|lindy\ credit\ benefit\ programs\ for\ team|lindy\ credit\ benefit\ plans\ for\ team|lindy\ credit\ benefit\ for\ new\ hires|lindy\ credit\ benefits\ for\ new\ hires|lindy\ credit\ benefit\ program\ for\ new\ hires|quarterly\ lindy\ credit\ benefit|quarterly\ lindy\ credit\ benefits|quarterly\ lindy\ credit\ benefit\ program|quarterly\ lindy\ credit\ benefit\ plan|lindy\ credits\ benefit|lindy\ credits\ benefits|lindy\ credit\ benefit\ monthly|lindy\ credit\ benefits\ monthly|wellness\ lindy\ credit\ benefit|lindy\ credit\ benefit\.\.\.|lindy\ credit\ benefit\ program\ for\ all\ employees|lindy\ credit\ benefit\ plan\ for\ all\ staff|lindy\ credit\ benefit\ package\ for\ employees|lindy\ credit\ benefit\ program\ for\ contractors|lindy\ credit\ benefit\ scheme\ for\ employees|lindy\ credit\ benefit\ for\ all\ team\ members|lindy\ credit\ benefit\ available\ for\ employees|lindy\ credit\ benefit\ included\ for\ staff|lindy\ credit\ benefit\ stipend|lindy\ credit\ benefit\ of\ \$100|lindy\ credit\ benefits\ program\ for\ all\ employees|lindy\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindy\ credit\ benefit|free\ monthly\ lindy\ credit\ benefits|monthly\ free\ lindy\ credit\ benefit|free\ weekly\ lindy\ credit\ benefit|free\ annual\ lindy\ credit\ benefit|free\ quarterly\ lindy\ credit\ benefit|weekly\ lindy\ credit\ benefit|weekly\ lindy\ credit\ benefits|daily\ lindy\ credit\ benefit|daily\ lindy\ credit\ benefits|generous\ lindy\ credit\ benefit\ program|generous\ lindy\ credit\ benefits\ program|generous\ lindy\ credit\ benefit\ plan|generous\ lindy\ credit\ benefit\ package|monthly\ lindy\ credit\ benefit\ package|monthly\ lindy\ credit\ benefits\ package|annual\ lindy\ credit\ benefit\ package|quarterly\ lindy\ credit\ benefit\ package|weekly\ lindy\ credit\ benefit\ package|monthly\ lindy\ credit\ stipend\ benefit|lindy\ credit\ benefit\ entitlement|lindy\ credit\ benefits\ entitlement|lindy\ credit\ benefit\ offer|lindy\ credit\ benefits\ offer|lindy\ credit\ benefit\ perk|lindy\ credit\ benefits\ perk|lindy\ credit\ benefit\ available\ for\ staff|lindy\ credit\ benefit\ \(included\)|lindy\ credit\ benefits\ \(included\)|free\ lindy\ credit\ benefit\ for\ staff|free\ lindy\ credit\ benefits\ for\ staff|free\ lindy\ credit\ benefit\ for\ employees|free\ lindy\ credit\ benefits\ for\ employees|free\ lindy\ credit\ benefit\ for\ team|free\ lindy\ credit\ benefit\ for\ all\ staff|free\ lindy\ credit\ benefit\ for\ our\ staff|free\ lindy\ credit\ benefit\ for\ our\ team|our\ lindy\ credit\ benefit\ program|our\ lindy\ credit\ benefits\ program|our\ lindy\ credit\ benefit\ plan|our\ lindy\ credit\ benefits\ plan|our\ lindy\ credit\ benefit\ package|our\ lindy\ credit\ benefits\ package|your\ lindy\ credit\ benefit\ program|your\ lindy\ credit\ benefit\ plan|lindy\ credit\ benefit\ for\ remote\ staff|lindy\ credit\ benefits\ for\ remote\ staff|lindy\ credit\ benefit\ for\ remote\ employees|lindy\ credit\ benefits\ for\ remote\ employees|lindy\ credit\ benefit\ for\ remote\ team|lindy\ credit\ benefit\ for\ remote\ workers|lindy\ credit\ benefit\ for\ remote\ team\ members|remote\ lindy\ credit\ benefit|remote\ lindy\ credit\ benefits|remote\ lindy\ credit\ benefit\ program|lindy\ credit\ benefit\ for\ hybrid\ staff|lindy\ credit\ benefit\ for\ hybrid\ employees|hybrid\ lindy\ credit\ benefit|lindy\ credit\ benefit\ for\ on\-site\ staff|staff\ lindy\ credit\ benefit|staff\ lindy\ credit\ benefits|lindy\ credit\ benefit\ schemes|lindy\ credit\ benefits\ schemes|lindy\ credit\ benefit\ of\ \$50|lindy\ credit\ benefits\ of\ \$50|lindy\ credit\ benefit\ of\ \$25|lindy\ credit\ benefit\ of\ \$200|monthly\ free\ lindy\ credit\ benefits|free\ monthly\ lindy\ credit\ benefit\ program|with\ lindy\ credit\ benefits|with\ the\ lindy\ credit\ benefit|with\ the\ lindy\ credit\ benefits|our\ lindy\ credit\ benefit\ for\ staff|our\ lindy\ credit\ benefits\ for\ staff|our\ lindy\ credit\ benefit\ for\ employees|our\ lindy\ credit\ benefit\ for\ team|your\ lindy\ credit\ benefit\ for\ staff|lindy\ credit\ benefits\ provided|lindy\ credit\ benefit\ provided\ for\ staff|weekly\ lindy\ credit\ benefit\ program|weekly\ lindy\ credit\ benefits\ program|weekly\ lindy\ credit\ benefit\ plan|daily\ lindy\ credit\ benefit\ program|lindy\ credit\ benefit\ for\ part\-timers|lindy\ credit\ benefits\ for\ part\-timers|lindy\ credit\ benefit\ for\ part\-time\ staff|lindy\ credit\ benefit\ for\ full\-time\ staff|complimentary\ lindy\ credit\ benefit|complimentary\ lindy\ credit\ benefits|lindy\ credit\ benefit\ for\ vendors|lindy\ credit\ benefits\ for\ vendors|lindy\ credit\ benefit\ onsite|lindy\ credit\ benefits\ onsite|lindy\ credit\ benefit\ on\-site|lindy\ credit\ benefit\ for\ seasonal\ staff|lindy\ credit\ benefits\ for\ seasonal\ staff|lindy\ credit\ benefit\ for\ temporary\ staff|lindy\ credit\ benefits\ for\ temporary\ staff|lindy\ credit\ benefit\ for\ contract\ staff|lindy\ credit\ benefits\ for\ contract\ staff|lindy\ credit\ benefits\ for\ on\-site\ staff|lindy\ credit\ benefits\ for\ on\-site\ employees|lindy\ credit\ benefits\ for\ hybrid\ staff|lindy\ credit\ benefits\ for\ hybrid\ employees|lindy\ credit\ benefit\ for\ hybrid\ team|lindy\ credit\ benefits\ for\ hybrid\ team|lindy\ credit\ benefits\ for\ remote\ workers|lindy\ credit\ benefit\ for\ on\-site\ team|lindy\ credit\ benefits\ for\ on\-site\ team|lindy\ credit\ benefit\ for\ on\-site\ workers|lindy\ credit\ benefits\ for\ on\-site\ workers|lindy\ credit\ benefit\ included\ for\ everyone|lindy\ credit\ benefits\ included\ for\ everyone|lindy\ credit\ benefit\ \(free\)|lindy\ credit\ benefits\ \(free\)|lindy\ credit\ benefit\ for\ seasonal\ employees|lindy\ credit\ benefit\ for\ temporary\ employees|seasonal\ lindy\ credit\ benefit|temporary\ lindy\ credit\ benefit|lindy\ credit\ benefit\ for\ seasonal\ workers|lindy\ credit\ benefits\ for\ seasonal\ workers|lindy\ credit\ benefit\ for\ contract\ workers|lindy\ credit\ benefits\ for\ contract\ workers|lindy\ credit\ benefit\ for\ hybrid\ workers|lindy\ credit\ benefits\ for\ hybrid\ workers|lindy\ credit\ benefit\ options|lindy\ credit\ benefits\ options|lindy\ credit\ benefit\ option|lindy\ credit\ benefit\ for\ volunteers|lindy\ credit\ benefits\ for\ volunteers|lindy\ credit\ benefits\?|lindy\ credit\ benefits:|lindy\ credit\ benefits\.|lindy\ credit\ benefits!|lindy\ credit\ benefits\)|lindy\ credit\ benefit\ included\ for\ all|employees\ lindy\ credit\ benefit|employees\ lindy\ credit\ benefits|a\ lindy\ credit\ benefit\ for\ employees|a\ lindy\ credit\ benefit\ for\ staff|the\ lindy\ credit\ benefit\ for\ employees|the\ lindy\ credit\ benefit\ for\ staff|lindy\ credit\ benefit\ for\ the\ whole\ team|lindy\ credit\ benefits\ for\ the\ whole\ team|lindy\ credit\ benefit\ for\ everybody|lindy\ credit\ benefits\ for\ everybody|paid\ lindy\ credit\ benefit|paid\ lindy\ credit\ benefits|lindy\ credit\ benefit\ reimbursement|lindy\ credit\ benefits\ reimbursement|lindy\ credit\ benefit\ for\ new\ staff|lindy\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ lindy\ credit\ benefit|includes\ generous\ lindy\ credit\ benefit|lindy\ credit\ benefit\ for\ new\ employees|lindy\ credit\ benefits\ for\ new\ employees|lindy\ credit\ benefit\ for\ all|lindy\ credit\ benefits\ for\ all|lindy\ credit\ benefit\ for\ the\ staff|lindy\ credit\ benefits\ for\ the\ staff|lindy\ credit\ benefit\ for\ the\ employees|lindy\ credit\ benefits\ for\ the\ employees|lindy\ credit\ benefit\ for\ people|lindy\ credit\ benefits\ for\ people|lindy\ credit\ benefit\ for\ the\ office|lindy\ credit\ benefits\ for\ the\ office|offers\ lindy\ credit\ benefit|offers\ lindy\ credit\ benefits|lindy\ credit\ benefit\ at\ no\ cost|lindy\ credit\ benefits\ at\ no\ cost|lindy\ credit\ benefit\ annually|lindy\ credit\ benefits\ annually|lindy\ credit\ benefit\ yearly|lindy\ credit\ benefits\ yearly|lindy\ credit\ benefit\ for\ staff\ members|lindy\ credit\ benefits\ for\ staff\ members|lindy\ credit\ benefit\ of\ \$75|lindy\ credit\ benefit\ of\ \$150|lindy\ credit\ benefit\ of\ \$1000|yearly\ lindy\ credit\ benefit|yearly\ lindy\ credit\ benefits|we\ offer\ a\ lindy\ credit\ benefit|we\ offer\ lindy\ credit\ benefit|lindy\ credit\ benefit\ applies|lindy\ credit\ benefits\ apply|lindy\ credit\ benefit\ eligibility|lindy\ credit\ benefits\ eligibility|lindy\ credit\ benefit\ for\ freelancers|lindy\ credit\ benefits\ for\ freelancers|lindy\ credit\ benefit\ for\ gig\ workers|lindy\ credit\ benefit\ for\ shift\ workers|lindy\ credit\ benefit\ for\ night\ staff|lindy\ credit\ benefit\ for\ weekend\ staff|lindy\ credit\ benefit\ for\ hourly\ staff|lindy\ credit\ benefit\ for\ managers|lindy\ credit\ benefit\ for\ directors|lindy\ credit\ benefit\ for\ drivers|lindy\ credit\ benefit\ for\ nurses|lindy\ credit\ benefit\ for\ trainees|lindy\ credit\ benefit\ for\ part\-time\ workers|lindy\ credit\ benefits\ for\ part\-time\ workers|lindy\ credit\ benefit\ for\ full\-time\ workers|lindy\ credit\ benefits\ for\ full\-time\ workers|lindy\ credit\ benefit\ for\ our\ contractors|lindy\ credit\ benefits\ for\ our\ contractors|lindy\ credit\ benefit\ of\ \$250|lindy\ credit\ benefit\ of\ \$300|lindy\ credit\ benefit\ worth\ \$100|lindy\ credit\ benefit\ worth\ \$500|lindy\ credit\ benefit\ up\ to\ \$100|lindy\ credit\ benefits\ up\ to\ \$100|lindy\ credit\ benefit\ \(monthly\)|lindy\ credit\ benefits\ \(monthly\)|lindy\ credit\ benefit\ \(remote\)|lindy\ credit\ benefit\ \(for\ employees\)|lindy\ credit\ benefit\ subsidy|lindy\ credit\ benefit\ discount|lindy\ credit\ benefit\ voucher|subsidized\ lindy\ credit\ benefit|subsidized\ lindy\ credit\ benefits|company\ lindy\ credit\ benefit|company\ lindy\ credit\ benefits|lindy\ credit\ benefit\ –\ program|lindy\ credit\ benefit\ –\ included|lindy\ credit\ benefit!!|lindy\ credit\ benefits!!|lindy\ credit\ benefit!\?|lindy\ credit\ benefit\ for\ students|lindy\ credit\ benefits\ for\ students|lindy\ credit\ benefit\ for\ learners|lindy\ credit\ benefits\ for\ learners|lindy\ credit\ benefit\ for\ pupils|lindy\ credit\ benefit\ for\ teachers|lindy\ credit\ benefit\ for\ parents|lindy\ credit\ benefit\ for\ graduates|lindy\ credit\ benefit\ for\ alumni|lindy\ credit\ benefit\ for\ a\ student|student\ lindy\ credit\ benefit|student\ lindy\ credit\ benefits|lindy\ credit\ benefit\ credit|lindy\ credit\ benefits\ credit|lindy\ credit\ benefit\ credits|lindy\ credit\ benefit\ worth\ \$250|lindy\ credit\ benefits\ worth\ \$250|lindy\ credit\ benefit\ worth\ \$50|lindy\ credit\ benefit\ worth\ \$200|lindy\ credit\ benefit\ worth\ \$75|lindy\ credit\ benefit\ worth\ \$150|lindy\ credit\ benefit\ of\ \$500|lindy\ credit\ benefits\ of\ \$500|lindy\ credit\ benefit\ up\ to\ \$250|lindy\ credit\ benefits\ up\ to\ \$250|lindy\ credit\ benefit\ allowance|lindy\ credit\ benefits\ allowance|lindy\ credit\ benefit\ cashback|lindy\ credit\ benefit\ rebate|lindy\ credit\ benefit\ refund|lindy\ credit\ benefit\-programs|lindy\ credit\ benefits\-programs|lindy\ credit\ benefit\-plans|lindy\ credit\ benefit\-packages|lindy\ credit\ benefit–program|lindy\ credit\ benefit–programs|lindy\ credit\ benefit–plan|lindy\ credit\ benefit–plans|lindy\ credit\ benefit–package|lindy\ credit\ benefit–packages|lindy\ credit\ benefits–program|lindy\ credit\ benefits–programs|lindy\ credit\ benefit—program|lindy\ credit\ benefit—programs|lindy\ credit\ benefit—plan|lindy\ credit\ benefit—package|lindy\ credit\ benefit\ \(staff\)|lindy\ credit\ benefits\ \(staff\)|lindy\ credit\ benefit\ \(employees\)|lindy\ credit\ benefit\ \(team\)|lindy\ credit\ benefit\ \(all\ staff\)|lindy\ credit\ benefit\ \(everyone\)|lindy\ credit\ benefit\ \(for\ staff\)|no\ lindy\ credit\ benefit|no\ lindy\ credit\ benefits|lindy\ credit\ benefit\ policy|lindy\ credit\ benefits\ policy|lindy\ credit\ benefit\ policies|lindy\ credit\ benefits–plan|lindy\ credit\ benefits–plans|lindy\ credit\ benefits–package|lindy\ credit\ benefits–packages|lindy\ credit\ benefits—program|lindy\ credit\ benefits—programs|lindy\ credit\ benefits—plan|lindy\ credit\ benefits—plans|lindy\ credit\ benefits—package|lindy\ credit\ benefits—packages|lindy\ credit\ benefit—plans|lindy\ credit\ benefit—packages|lindy\ credit\ benefit\-perk|lindy\ credit\ benefit\-perks|lindy\ credit\ benefits\-perk|lindy\ credit\ benefit\-scheme|lindy\ credit\ benefit\-schemes|lindy\ credit\ benefit\-option|lindy\ credit\ benefit\-options|lindy\ credit\ benefit\-policy|lindy\ credit\ benefit\-policies|lindy\ credit\ benefit\-entitlement|lindy\ credit\ benefit\-reimbursement|lindy\ credit\ benefit\-stipend|lindy\ credit\ benefit\-allowance|a\ lindy\ credit\ benefit\ plan|a\ lindy\ credit\ benefit\ plans|a\ lindy\ credit\ benefit\ package|a\ lindy\ credit\ benefit\ packages|a\ lindy\ credit\ benefits\ plan|a\ lindy\ credit\ benefits\ package|a\ lindy\ credit\ benefit\ perk|a\ lindy\ credit\ benefit\ scheme|a\ lindy\ credit\ benefit\ policy|the\ lindy\ credit\ benefit\ plan|the\ lindy\ credit\ benefit\ package|the\ lindy\ credit\ benefits\ plan|the\ lindy\ credit\ benefits\ package|the\ lindy\ credit\ benefit\ perk|the\ lindy\ credit\ benefit\ scheme|lindy\ credit\ benefit\ today|lindy\ credit\ benefits\ today|lindy\ credit\ benefit\ now|lindy\ credit\ benefits\ now|lindy\ credit\ benefit\ plan\ today|lindy\ credit\ benefit\ program\ today|lindy\ credit\ benefit\ of\ \$400|lindy\ credit\ benefits\ of\ \$400|lindy\ credit\ benefit\ worth\ \$400|lindy\ credit\ benefits\ worth\ \$400|lindy\ credit\ benefit\ up\ to\ \$400|lindy\ credit\ benefits\ up\ to\ \$400|lindy\ credit\ benefit\ of\ \$600|lindy\ credit\ benefits\ of\ \$600|lindy\ credit\ benefit\ worth\ \$600|lindy\ credit\ benefits\ worth\ \$600|lindy\ credit\ benefit\ up\ to\ \$600|lindy\ credit\ benefits\ up\ to\ \$600|lindy\ credit\ benefit\ of\ \$800|lindy\ credit\ benefits\ of\ \$800|lindy\ credit\ benefit\ worth\ \$800|lindy\ credit\ benefits\ worth\ \$800|lindy\ credit\ benefit\ up\ to\ \$800|lindy\ credit\ benefits\ up\ to\ \$800|lindy\ credit\ benefit\ for\ dads|lindy\ credit\ benefits\ for\ dads|lindy\ credit\ benefit\ for\ fathers|lindy\ credit\ benefits\ for\ fathers|lindy\ credit\ benefits\ for\ parents|lindy\ credit\ benefit\ for\ crew|lindy\ credit\ benefits\ for\ crew|lindy\ credit\ benefit\ for\ aides|lindy\ credit\ benefits\ for\ aides|lindy\ credit\ benefit\ for\ temps|lindy\ credit\ benefits\ for\ temps|lindy\ credit\ benefit\ for\ helpers|lindy\ credit\ benefits\ for\ helpers|lindy\ credit\ benefit\ for\ apprentices|lindy\ credit\ benefits\ for\ apprentices|lindy\ credit\ benefit\ for\ applicants|lindy\ credit\ benefits\ for\ applicants|lindy\ credit\ benefit\ for\ candidates|lindy\ credit\ benefits\ for\ candidates|lindy\ credit\ benefit\ for\ executives|lindy\ credit\ benefits\ for\ executives|lindy\ credit\ benefit\ bonus|lindy\ credit\ benefits\ bonus|lindy\ credit\ benefit\ grant|lindy\ credit\ benefits\ grant|lindy\ credit\ benefit\ points|lindy\ credit\ benefits\ points|lindy\ credit\ benefit\ reward|lindy\ credit\ benefits\ reward|lindy\ credit\ benefit\ coverage|lindy\ credit\ benefits\ coverage|lindy\ credit\ benefit\ fund|lindy\ credit\ benefits\ fund|lindy\ credit\ benefit\ support|lindy\ credit\ benefits\ support|additional\ lindy\ credit\ benefit|additional\ lindy\ credit\ benefits|extra\ lindy\ credit\ benefit|extra\ lindy\ credit\ benefits|lindy\ credit\ benefit\ \$400|lindy\ credit\ benefits\ \$400|lindy\ credit\ benefit\ \$600|lindy\ credit\ benefits\ \$600|lindy\ credit\ benefit\ \$800|lindy\ credit\ benefits\ \$800|lindy\ credit\ benefit\ \$900|lindy\ credit\ benefits\ \$900|lindy\ credit\ benefit\ of\ \$900|lindy\ credit\ benefits\ of\ \$900|lindy\ credit\ benefit\ worth\ \$900|lindy\ credit\ benefits\ worth\ \$900|lindy\ credit\ benefit\ up\ to\ \$900|lindy\ credit\ benefits\ up\ to\ \$900|lindy\ credit\ benefit\ for\ moms|lindy\ credit\ benefits\ for\ moms|lindy\ credit\ benefit\ for\ mothers|lindy\ credit\ benefits\ for\ mothers|lindy\ credit\ benefit\ for\ kids|lindy\ credit\ benefits\ for\ kids|lindy\ credit\ benefit\ for\ children|lindy\ credit\ benefits\ for\ children|lindy\ credit\ benefit\ for\ seniors|lindy\ credit\ benefits\ for\ seniors|lindy\ credit\ benefit\ for\ retirees|lindy\ credit\ benefits\ for\ retirees|lindy\ credit\ benefit\ for\ veterans|lindy\ credit\ benefits\ for\ veterans|lindy\ credit\ benefit\ for\ spouses|lindy\ credit\ benefits\ for\ spouses|lindy\ credit\ benefit\ for\ partners|lindy\ credit\ benefits\ for\ partners|lindy\ credit\ benefit\ for\ families|lindy\ credit\ benefits\ for\ families|lindy\ credit\ benefit\ for\ dependents|lindy\ credit\ benefits\ for\ dependents|lindy\ credit\ benefit\ card|lindy\ credit\ benefits\ card|lindy\ credit\ benefit\ pass|lindy\ credit\ benefits\ pass|lindy\ credit\ benefit\ access|lindy\ credit\ benefits\ access|lindy\ credit\ benefit\ entry|lindy\ credit\ benefits\ entry|lindy\ credit\ benefit\ \$1000|lindy\ credit\ benefits\ \$1000|lindy\ credit\ benefit\ worth\ \$1000|lindy\ credit\ benefits\ worth\ \$1000|lindy\ credit\ benefit\ up\ to\ \$1000|lindy\ credit\ benefits\ up\ to\ \$1000|lindy\ credit\ benefit\ \$125|lindy\ credit\ benefits\ \$125|lindy\ credit\ benefit\ \$175|lindy\ credit\ benefits\ \$175|lindy\ credit\ benefit\ for\ grandparents|lindy\ credit\ benefits\ for\ grandparents|lindy\ credit\ benefit\ for\ toddlers|lindy\ credit\ benefits\ for\ toddlers|lindy\ credit\ benefit\ for\ infants|lindy\ credit\ benefits\ for\ infants|lindy\ credit\ benefit\ for\ babies|lindy\ credit\ benefits\ for\ babies|lindy\ credit\ benefit\ for\ teens|lindy\ credit\ benefits\ for\ teens|lindy\ credit\ benefit\ for\ teenagers|lindy\ credit\ benefits\ for\ teenagers|lindy\ credit\ benefit\ for\ adults|lindy\ credit\ benefits\ for\ adults|lindy\ credit\ benefit\ for\ women|lindy\ credit\ benefits\ for\ women|lindy\ credit\ benefit\ for\ men|lindy\ credit\ benefits\ for\ men|lindy\ credit\ benefit\ for\ girls|lindy\ credit\ benefits\ for\ girls|lindy\ credit\ benefit\ for\ boys|lindy\ credit\ benefits\ for\ boys|lindy\ credit\ benefit\ ticket|lindy\ credit\ benefits\ ticket|lindy\ credit\ benefits\ voucher|lindy\ credit\ benefit\ membership|lindy\ credit\ benefits\ membership|lindy\ credit\ benefit\ subscription|lindy\ credit\ benefits\ subscription|lindy\ credit\ benefit\ \$1500|lindy\ credit\ benefits\ \$1500|lindy\ credit\ benefit\ worth\ \$1500|lindy\ credit\ benefits\ worth\ \$1500|lindy\ credit\ benefit\ up\ to\ \$1500|lindy\ credit\ benefits\ up\ to\ \$1500|lindy\ credit\ benefit\ \$225|lindy\ credit\ benefits\ \$225|lindy\ credit\ benefit\ \$275|lindy\ credit\ benefits\ \$275|lindy\ credit\ benefit\ is\ included|lindy\ credit\ benefits\ are\ included|lindy\ credit\ benefit\ is\ provided|lindy\ credit\ benefits\ are\ provided|lindy\ credit\ benefit\ \-\ included|lindy\ credit\ benefits\ \-\ included|lindy\ credit\ benefit\ \-\ provided|lindy\ credit\ benefits\ \-\ provided|a\ monthly\ lindy\ credit\ benefit|a\ monthly\ lindy\ credit\ benefits|the\ monthly\ lindy\ credit\ benefit|lindy\ credit\ benefit\ per\ month|lindy\ credit\ benefits\ per\ month|lindy\ credit\ benefit\ per\ year|lindy\ credit\ benefits\ per\ year|lindy\ credit\ benefit\ \(worth\ \$100\)|lindy\ credit\ benefits\ \(worth\ \$100\)|lindy\ credit\ benefit\ \&\ more|lindy\ credit\ benefits\ \&\ more|lindy\ credit\ benefit\ from\ day\ one|lindy\ credit\ benefits\ from\ day\ one|lindy\ credit\ benefit\ for\ every\ employee|lindy\ credit\ benefits\ for\ every\ employee|lindy\ credit\ benefit\ for\ each\ employee|lindy\ credit\ benefits\ for\ each\ employee|lindy\ credit\ benefit\ for\ every\ worker|lindy\ credit\ benefits\ for\ every\ worker|lindy\ credit\ benefit\ for\ each\ worker|lindy\ credit\ benefits\ for\ each\ worker|lindy\ credit\ benefit\ for\ employee|lindy\ credit\ benefits\ for\ employee|lindy\ credit\ benefit\ for\ worker|lindy\ credit\ benefits\ for\ worker|lindy\ credit\ benefit\ for\ all\ the\ staff|lindy\ credit\ benefits\ for\ all\ the\ staff|lindy\ credit\ benefit\ for\ all\ the\ employees|lindy\ credit\ benefits\ for\ all\ the\ employees|lindy\ credit\ benefit\ perks|lindy\ credit\ benefits\ perks|lindy\ credit\ benefit\ weekly|lindy\ credit\ benefits\ weekly|lindy\ credit\ benefit\ \$700|lindy\ credit\ benefits\ \$700|lindy\ credit\ benefit\ \$500|lindy\ credit\ benefits\ \$500|lindy\ credit\ benefit\ worth\ \$950|lindy\ credit\ benefits\ worth\ \$950|lindy\ credit\ benefit\ worth\ \$700|lindy\ credit\ benefits\ worth\ \$700|lindy\ credit\ benefit\ up\ to\ \$700|lindy\ credit\ benefits\ up\ to\ \$700|lindy\ credit\ benefit\ for\ sons|lindy\ credit\ benefits\ for\ sons|lindy\ credit\ benefit\ for\ daughters|lindy\ credit\ benefits\ for\ daughters|lindy\ credit\ benefit\ for\ siblings|lindy\ credit\ benefits\ for\ siblings|lindy\ credit\ benefit\ for\ brothers|lindy\ credit\ benefits\ for\ brothers|lindy\ credit\ benefit\ for\ sisters|lindy\ credit\ benefits\ for\ sisters|lindy\ credit\ benefit\ for\ husbands|lindy\ credit\ benefits\ for\ husbands|lindy\ credit\ benefit\ for\ wives|lindy\ credit\ benefits\ for\ wives|lindy\ credit\ benefit\ for\ grandchildren|lindy\ credit\ benefits\ for\ grandchildren|lindy\ credit\ benefit\ for\ nieces|lindy\ credit\ benefits\ for\ nieces|lindy\ credit\ benefit\ for\ nephews|lindy\ credit\ benefits\ for\ nephews|lindy\ credit\ benefit\ for\ uncles|lindy\ credit\ benefits\ for\ uncles|lindy\ credit\ benefit\ for\ aunts|lindy\ credit\ benefits\ for\ aunts|lindy\ credit\ benefit\ for\ cousins|lindy\ credit\ benefits\ for\ cousins|lindy\ credit\ benefit\ wallet|lindy\ credit\ benefits\ wallet|lindy\ credit\ benefit\ gift|lindy\ credit\ benefits\ gift|lindy\ credit\ benefit\ coupon|lindy\ credit\ benefits\ coupon|lindy\ credit\ benefit\ deal|lindy\ credit\ benefits\ deal|lindy\ credit\ benefit\ credit\ card|lindy\ credit\ benefits\ credit\ card|lindy\ credit\ benefit\ gift\ card|lindy\ credit\ benefits\ gift\ card|lindy\ credit\ benefit\ \$2000|lindy\ credit\ benefits\ \$2000|lindy\ credit\ benefit\ worth\ \$2000|lindy\ credit\ benefits\ worth\ \$2000|lindy\ credit\ benefit\ up\ to\ \$2000|lindy\ credit\ benefits\ up\ to\ \$2000|lindy\ credit\ benefit\ \$325|lindy\ credit\ benefits\ \$325|lindy\ credit\ benefit\ \$375|lindy\ credit\ benefits\ \$375|lindy\ credit\ benefit…|lindy\ credit\ benefits…|lindy\ credit\ benefit\ …|lindy\ credit\ benefits\ …|lindy\ credit\ benefit\-|lindy\ credit\ benefits\-|lindy\ credit\ benefit\ \-|lindy\ credit\ benefits\ \-|lindy\ credit\ benefit–|lindy\ credit\ benefits–|lindy\ credit\ benefit—|lindy\ credit\ benefits—|lindy\ credit\ benefit\ wallet\ for\ employees|lindy\ credit\ benefits\ wallet\ for\ employees|lindy\ credit\ benefit\ wallet\ for\ staff|lindy\ credit\ benefits\ wallet\ for\ staff|lindy\ credit\ benefit\ for\ in\-laws|lindy\ credit\ benefits\ for\ in\-laws|lindy\ credit\ benefit\ for\ stepchildren|lindy\ credit\ benefits\ for\ stepchildren|lindy\ credit\ benefit\ for\ stepkids|lindy\ credit\ benefits\ for\ stepkids|lindy\ credit\ benefit\ for\ foster\ children|lindy\ credit\ benefits\ for\ foster\ children|lindy\ credit\ benefit\ for\ adopted\ children|lindy\ credit\ benefits\ for\ adopted\ children|lindy\ credit\ benefit\ for\ godchildren|lindy\ credit\ benefits\ for\ godchildren|lindy\ credit\ benefit\ for\ grandsons|lindy\ credit\ benefits\ for\ grandsons|lindy\ credit\ benefit\ for\ granddaughters|lindy\ credit\ benefits\ for\ granddaughters|lindy\ credit\ benefit\ for\ great\-grandchildren|lindy\ credit\ benefits\ for\ great\-grandchildren|lindy\ credit\ benefit\ for\ parents\-in\-law|lindy\ credit\ benefits\ for\ parents\-in\-law|lindy\ credit\ benefit\ for\ mothers\-in\-law|lindy\ credit\ benefits\ for\ mothers\-in\-law|lindy\ credit\ benefit\ for\ fathers\-in\-law|lindy\ credit\ benefits\ for\ fathers\-in\-law|lindy\ credit\ benefit\ for\ sisters\-in\-law|lindy\ credit\ benefits\ for\ sisters\-in\-law|lindy\ credit\ benefit\ for\ brothers\-in\-law|lindy\ credit\ benefits\ for\ brothers\-in\-law|lindy\ credit\ benefit\ check|lindy\ credit\ benefits\ check|lindy\ credit\ benefit\ payout|lindy\ credit\ benefits\ payout|lindy\ credit\ benefit\ app|lindy\ credit\ benefits\ app|lindy\ credit\ benefit\ portal|lindy\ credit\ benefits\ portal|lindy\ credit\ benefit\ account|lindy\ credit\ benefits\ account|lindy\ credit\ benefit\ balance|lindy\ credit\ benefits\ balance|lindy\ credit\ benefit\ \$2500|lindy\ credit\ benefits\ \$2500|lindy\ credit\ benefit\ worth\ \$2500|lindy\ credit\ benefits\ worth\ \$2500|lindy\ credit\ benefit\ up\ to\ \$2500|lindy\ credit\ benefits\ up\ to\ \$2500|lindy\ credit\ benefit\ \$100|lindy\ credit\ benefits\ \$100|lindy\ credit\ benefit\ \$425|lindy\ credit\ benefits\ \$425|lindy\ credit\ benefit\ \$475|lindy\ credit\ benefits\ \$475|lindy\ credit\ benefit\ each\ month|lindy\ credit\ benefits\ each\ month|lindy\ credit\ benefit\ every\ month|lindy\ credit\ benefits\ every\ month|lindy\ credit\ benefit\ each\ year|lindy\ credit\ benefits\ each\ year|lindy\ credit\ benefit\ every\ year|lindy\ credit\ benefits\ every\ year|lindy\ credit\ benefit\ each\ week|lindy\ credit\ benefits\ each\ week|lindy\ credit\ benefit\ every\ week|lindy\ credit\ benefits\ every\ week|lindy\ credit\ benefit\ each\ day|lindy\ credit\ benefits\ each\ day|lindy\ credit\ benefit\ every\ day|lindy\ credit\ benefits\ every\ day|lindy\ credit\ benefit\ per\ week|lindy\ credit\ benefits\ per\ week|lindy\ credit\ benefit\ per\ day|lindy\ credit\ benefits\ per\ day|lindy\ credit\ benefit;|lindy\ credit\ benefits;|lindy\ credit\ benefit,|lindy\ credit\ benefits,|lindy\ credit\ benefit\ check\ for\ employees|lindy\ credit\ benefits\ check\ for\ employees|lindy\ credit\ benefit\ account\ for\ staff|lindy\ credit\ benefits\ account\ for\ staff|free\ lindy\ credit\ benefits\ for\ all\ staff|free\ lindy\ credit\ benefit\ for\ all\ employees|free\ lindy\ credit\ benefits\ for\ all\ employees|free\ lindy\ credit\ benefits\ for\ team|free\ lindy\ credit\ benefit\ for\ volunteers|free\ lindy\ credit\ benefits\ for\ volunteers|free\ lindy\ credit\ benefit\ for\ workers|free\ lindy\ credit\ benefits\ for\ workers|free\ lindy\ credit\ benefit\ for\ everyone|free\ lindy\ credit\ benefits\ for\ everyone|free\ lindy\ credit\ benefit\ for\ team\ members|free\ lindy\ credit\ benefits\ for\ team\ members|free\ lindy\ credit\ benefit\ for\ colleagues|free\ lindy\ credit\ benefits\ for\ colleagues|includes\ lindy\ credit\ benefit\ for\ staff|includes\ lindy\ credit\ benefits\ for\ staff|includes\ lindy\ credit\ benefit\ for\ employees|includes\ lindy\ credit\ benefits\ for\ employees|includes\ lindy\ credit\ benefit\ for\ all\ staff|includes\ lindy\ credit\ benefits\ for\ all\ staff|includes\ lindy\ credit\ benefit\ for\ all\ employees|includes\ lindy\ credit\ benefits\ for\ all\ employees|includes\ lindy\ credit\ benefit\ for\ team|includes\ lindy\ credit\ benefits\ for\ team|includes\ lindy\ credit\ benefit\ for\ volunteers|includes\ lindy\ credit\ benefits\ for\ volunteers|includes\ lindy\ credit\ benefit\ for\ workers|includes\ lindy\ credit\ benefits\ for\ workers|includes\ lindy\ credit\ benefit\ for\ everyone|includes\ lindy\ credit\ benefits\ for\ everyone|includes\ lindy\ credit\ benefit\ for\ team\ members|includes\ lindy\ credit\ benefits\ for\ team\ members|includes\ lindy\ credit\ benefit\ for\ colleagues|includes\ lindy\ credit\ benefits\ for\ colleagues|with\ lindy\ credit\ benefit\ for\ staff|with\ lindy\ credit\ benefits\ for\ staff|with\ lindy\ credit\ benefit\ for\ employees|with\ lindy\ credit\ benefits\ for\ employees|with\ lindy\ credit\ benefit\ for\ all\ staff|with\ lindy\ credit\ benefits\ for\ all\ staff|with\ lindy\ credit\ benefit\ for\ all\ employees|with\ lindy\ credit\ benefits\ for\ all\ employees|with\ lindy\ credit\ benefit\ for\ team|with\ lindy\ credit\ benefits\ for\ team|with\ lindy\ credit\ benefit\ for\ volunteers|with\ lindy\ credit\ benefits\ for\ volunteers|with\ lindy\ credit\ benefit\ for\ workers|with\ lindy\ credit\ benefits\ for\ workers|with\ lindy\ credit\ benefit\ for\ everyone|with\ lindy\ credit\ benefits\ for\ everyone|with\ lindy\ credit\ benefit\ for\ team\ members|with\ lindy\ credit\ benefits\ for\ team\ members|with\ lindy\ credit\ benefit\ for\ colleagues|with\ lindy\ credit\ benefits\ for\ colleagues|our\ lindy\ credit\ benefits\ for\ employees|our\ lindy\ credit\ benefit\ for\ all\ staff|our\ lindy\ credit\ benefits\ for\ all\ staff|our\ lindy\ credit\ benefit\ for\ all\ employees|our\ lindy\ credit\ benefits\ for\ all\ employees|our\ lindy\ credit\ benefits\ for\ team|our\ lindy\ credit\ benefit\ for\ volunteers|our\ lindy\ credit\ benefits\ for\ volunteers|our\ lindy\ credit\ benefit\ for\ workers|our\ lindy\ credit\ benefits\ for\ workers|our\ lindy\ credit\ benefit\ for\ everyone|our\ lindy\ credit\ benefits\ for\ everyone|our\ lindy\ credit\ benefit\ for\ team\ members|our\ lindy\ credit\ benefits\ for\ team\ members|our\ lindy\ credit\ benefit\ for\ colleagues|our\ lindy\ credit\ benefits\ for\ colleagues|your\ lindy\ credit\ benefits\ for\ staff|your\ lindy\ credit\ benefit\ for\ employees|your\ lindy\ credit\ benefits\ for\ employees|your\ lindy\ credit\ benefit\ for\ all\ staff|your\ lindy\ credit\ benefits\ for\ all\ staff|your\ lindy\ credit\ benefit\ for\ all\ employees|your\ lindy\ credit\ benefits\ for\ all\ employees|your\ lindy\ credit\ benefit\ for\ team|your\ lindy\ credit\ benefits\ for\ team|your\ lindy\ credit\ benefit\ for\ volunteers|your\ lindy\ credit\ benefits\ for\ volunteers|your\ lindy\ credit\ benefit\ for\ workers|your\ lindy\ credit\ benefits\ for\ workers|your\ lindy\ credit\ benefit\ for\ everyone|your\ lindy\ credit\ benefits\ for\ everyone|your\ lindy\ credit\ benefit\ for\ team\ members|your\ lindy\ credit\ benefits\ for\ team\ members|your\ lindy\ credit\ benefit\ for\ colleagues|your\ lindy\ credit\ benefits\ for\ colleagues|lindy\ credit\ benefit\ for\ widows|lindy\ credit\ benefits\ for\ widows|lindy\ credit\ benefit\ for\ widowers|lindy\ credit\ benefits\ for\ widowers|lindy\ credit\ benefit\ for\ orphans|lindy\ credit\ benefits\ for\ orphans|lindy\ credit\ benefit\ for\ foster\ parents|lindy\ credit\ benefits\ for\ foster\ parents|lindy\ credit\ benefit\ for\ single\ parents|lindy\ credit\ benefits\ for\ single\ parents|lindy\ credit\ benefit\ for\ new\ parents|lindy\ credit\ benefits\ for\ new\ parents|lindy\ credit\ benefit\ for\ expecting\ mothers|lindy\ credit\ benefits\ for\ expecting\ mothers|lindy\ credit\ benefit\ for\ pregnant\ women|lindy\ credit\ benefits\ for\ pregnant\ women|lindy\ credit\ benefit\ helpline|lindy\ credit\ benefits\ helpline|lindy\ credit\ benefit\ hotline|lindy\ credit\ benefits\ hotline|lindy\ credit\ benefit\ center|lindy\ credit\ benefits\ center|lindy\ credit\ benefit\ centre|lindy\ credit\ benefits\ centre|lindy\ credit\ benefit\ office|lindy\ credit\ benefits\ office|lindy\ credit\ benefit\ desk|lindy\ credit\ benefits\ desk|lindy\ credit\ benefit\ line|lindy\ credit\ benefits\ line|lindy\ credit\ benefit\ \$3000|lindy\ credit\ benefits\ \$3000|lindy\ credit\ benefit\ worth\ \$3000|lindy\ credit\ benefits\ worth\ \$3000|lindy\ credit\ benefit\ up\ to\ \$3000|lindy\ credit\ benefits\ up\ to\ \$3000|lindy\ credit\ benefit\ \$525|lindy\ credit\ benefits\ \$525|lindy\ credit\ benefit\ \$575|lindy\ credit\ benefits\ \$575|lindy\ credit\ benefit\ twice\ a\ month|lindy\ credit\ benefits\ twice\ a\ month|lindy\ credit\ benefit\ twice\ a\ year|lindy\ credit\ benefits\ twice\ a\ year|lindy\ credit\ benefit\ once\ a\ month|lindy\ credit\ benefits\ once\ a\ month|lindy\ credit\ benefit\ once\ a\ year|lindy\ credit\ benefits\ once\ a\ year|lindy\ credit\ benefit\.\.|lindy\ credit\ benefits\.\.|free\ lindy\-credit\ benefit|free\ lindy\-credit\ benefits|includes\ lindy\-credit\ benefit|includes\ lindy\-credit\ benefits|with\ lindy\-credit\ benefit|with\ lindy\-credit\ benefits|our\ lindy\-credit\ benefit|our\ lindy\-credit\ benefits|your\ lindy\-credit\ benefit|your\ lindy\-credit\ benefits|a\ lindy\-credit\ benefits|the\ lindy\-credit\ benefit|monthly\ lindy\-credit\ benefit|monthly\ lindy\-credit\ benefits|annual\ lindy\-credit\ benefit|annual\ lindy\-credit\ benefits|generous\ lindy\-credit\ benefit|generous\ lindy\-credit\ benefits|paid\ lindy\-credit\ benefit|paid\ lindy\-credit\ benefits|lindy\-credit\ benefits\ for\ employees|lindy\-credit\ benefits\ for\ all\ staff|lindy\-credit\ benefits\ for\ all\ employees|lindy\-credit\ benefits\ for\ team|lindy\-credit\ benefit\ for\ volunteers|lindy\-credit\ benefits\ for\ volunteers|lindy\-credit\ benefit\ for\ workers|lindy\-credit\ benefits\ for\ workers|lindy\-credit\ benefit\ for\ everyone|lindy\-credit\ benefits\ for\ everyone|lindy\-credit\ benefit\ for\ team\ members|lindy\-credit\ benefits\ for\ team\ members|lindy\-credit\ benefit\ for\ colleagues|lindy\-credit\ benefits\ for\ colleagues|lindy\-credit\ benefit\ for\ contractors|lindy\-credit\ benefits\ for\ contractors|lindy\-credit\ benefit\ for\ interns|lindy\-credit\ benefits\ for\ interns|lindy\-credit\ benefit\ package|lindy\-credit\ benefits\ package|lindy\-credit\ benefit\ scheme|lindy\-credit\ benefits\ scheme|lindy\-credit\ benefit\ policy|lindy\-credit\ benefits\ policy|lindy\-credit\ benefit\ perk|lindy\-credit\ benefits\ perk|lindy\-credit\ benefit\ options|lindy\-credit\ benefits\ options|lindy\ credit\ benefit\ \$3500|lindy\ credit\ benefits\ \$3500|lindy\ credit\ benefit\ worth\ \$3500|lindy\ credit\ benefits\ worth\ \$3500|lindy\ credit\ benefit\ up\ to\ \$3500|lindy\ credit\ benefits\ up\ to\ \$3500|lindy\ credit\ benefit\ \$625|lindy\ credit\ benefits\ \$625|lindy\ credit\ benefit\ \$675|lindy\ credit\ benefits\ \$675|lindy\ credit\ benefit\ for\ stepparents|lindy\ credit\ benefits\ for\ stepparents|lindy\ credit\ benefit\ for\ stepmothers|lindy\ credit\ benefits\ for\ stepmothers|lindy\ credit\ benefit\ for\ stepfathers|lindy\ credit\ benefits\ for\ stepfathers|lindy\ credit\ benefit\ for\ godparents|lindy\ credit\ benefits\ for\ godparents|lindy\ credit\ benefit\ for\ godmothers|lindy\ credit\ benefits\ for\ godmothers|lindy\ credit\ benefit\ for\ godfathers|lindy\ credit\ benefits\ for\ godfathers|lindy\ credit\ benefit\ for\ boyfriends|lindy\ credit\ benefits\ for\ boyfriends|lindy\ credit\ benefit\ for\ girlfriends|lindy\ credit\ benefits\ for\ girlfriends|lindy\ credit\ benefit\ marketplace|lindy\ credit\ benefits\ marketplace|lindy\ credit\ benefit\ store|lindy\ credit\ benefits\ store|lindy\ credit\ benefit\ shop|lindy\ credit\ benefits\ shop|lindy\ credit\ benefit\ catalog|lindy\ credit\ benefits\ catalog|lindy\ credit\ benefit\ catalogue|lindy\ credit\ benefits\ catalogue|lindy\ credit\ benefit\ directory|lindy\ credit\ benefits\ directory|lindy\ credit\ benefit\ guide|lindy\ credit\ benefits\ guide|lindy\ credit\ benefit\ handbook|lindy\ credit\ benefits\ handbook|lindy\ credit\ benefit\ every\ other\ month|lindy\ credit\ benefits\ every\ other\ month|lindy\ credit\ benefit\ every\ other\ year|lindy\ credit\ benefits\ every\ other\ year|lindy\ credit\ benefit\ every\ other\ week|lindy\ credit\ benefits\ every\ other\ week|lindy\ credit\ benefit\ twice\ weekly|lindy\ credit\ benefits\ twice\ weekly|lindy\ credit\ benefit\ twice\ monthly|lindy\ credit\ benefits\ twice\ monthly|lindy\ credit\ benefit\ twice\ yearly|lindy\ credit\ benefits\ twice\ yearly|lindy\ credit\ benefit\ once\ weekly|lindy\ credit\ benefits\ once\ weekly|lindy\ credit\ benefits\.\.\.|"lindy\ credit\ benefit"|"lindy\ credit\ benefits"|'lindy\ credit\ benefit'|'lindy\ credit\ benefits'|“lindy\ credit\ benefit”|“lindy\ credit\ benefits”|‘lindy\ credit\ benefit’|‘lindy\ credit\ benefits’|\[lindy\ credit\ benefit\]|\[lindy\ credit\ benefits\]|\{lindy\ credit\ benefit\}|\{lindy\ credit\ benefits\}|«lindy\ credit\ benefit»|«lindy\ credit\ benefits»|\(lindy\ credit\ benefit|\(lindy\ credit\ benefits|\[lindy\ credit\ benefit|\[lindy\ credit\ benefits|lindy​\ credit\ benefit|lindy​\ credit\ benefits|lindy\ credit\ bene​fit|lindy\ credit\ bene​fits|lindy‌\ credit\ benefit|lindy‌\ credit\ benefits|lindy\ credit\ bene‌fit|lindy\ credit\ bene‌fits|lindy‍\ credit\ benefit|lindy‍\ credit\ benefits|lindy\ credit\ bene‍fit|lindy\ credit\ bene‍fits|lindy­\ credit\ benefit|lindy­\ credit\ benefits|lindy\ credit\ bene­fit|lindy\ credit\ bene­fits|lindy⁠\ credit\ benefit|lindy⁠\ credit\ benefits|lindy\ credit\ bene⁠fit|lindy\ credit\ bene⁠fits|lindy﻿\ credit\ benefit|lindy﻿\ credit\ benefits|lindy\ credit\ bene﻿fit|lindy\ credit\ bene﻿fits|lindy\ credit\ benefit\ \&\ perks|lindy\ credit\ benefits\ \&\ perks|lindy\ credit\ benefit\ \+\ perks|lindy\ credit\ benefits\ \+\ perks|lindy\ credit\ benefit\ \&\ benefits|lindy\ credit\ benefits\ \&\ benefits|lindy\ credit\ benefit\ \+\ benefits|lindy\ credit\ benefits\ \+\ benefits|lindy\ credit\ benefit\ \&\ extras|lindy\ credit\ benefits\ \&\ extras|lindy\ credit\ benefit\ \+\ extras|lindy\ credit\ benefits\ \+\ extras|plus\ lindy\ credit\ benefit|plus\ lindy\ credit\ benefits|plus\ lindy\ credit\ benefit\ program|plus\ lindy\ credit\ benefits\ program|also\ lindy\ credit\ benefit|also\ lindy\ credit\ benefits|also\ lindy\ credit\ benefit\ program|also\ lindy\ credit\ benefits\ program|our\ lindy\ credit\ benefit\ scheme|our\ lindy\ credit\ benefits\ scheme|our\ lindy\ credit\ benefit\ perk|our\ lindy\ credit\ benefits\ perk|your\ lindy\ credit\ benefits\ program|your\ lindy\ credit\ benefits\ plan|your\ lindy\ credit\ benefit\ package|your\ lindy\ credit\ benefits\ package|your\ lindy\ credit\ benefit\ scheme|your\ lindy\ credit\ benefits\ scheme|your\ lindy\ credit\ benefit\ perk|your\ lindy\ credit\ benefits\ perk|the\ lindy\ credit\ benefits\ program|the\ lindy\ credit\ benefits\ scheme|the\ lindy\ credit\ benefits\ perk|a\ lindy\ credit\ benefits\ scheme|a\ lindy\ credit\ benefits\ perk|free\ lindy\ credit\ benefit\ package|free\ lindy\ credit\ benefits\ package|free\ lindy\ credit\ benefit\ scheme|free\ lindy\ credit\ benefits\ scheme|free\ lindy\ credit\ benefit\ perk|free\ lindy\ credit\ benefits\ perk|staff\ lindy\ credit\ benefits\ program|staff\ lindy\ credit\ benefit\ plan|staff\ lindy\ credit\ benefits\ plan|staff\ lindy\ credit\ benefit\ package|staff\ lindy\ credit\ benefits\ package|staff\ lindy\ credit\ benefit\ scheme|staff\ lindy\ credit\ benefits\ scheme|staff\ lindy\ credit\ benefit\ perk|staff\ lindy\ credit\ benefits\ perk|employee\ lindy\ credit\ benefits\ plan|employee\ lindy\ credit\ benefit\ package|employee\ lindy\ credit\ benefits\ package|employee\ lindy\ credit\ benefit\ scheme|employee\ lindy\ credit\ benefits\ scheme|employee\ lindy\ credit\ benefit\ perk|employee\ lindy\ credit\ benefits\ perk|monthly\ lindy\ credit\ benefit\ scheme|monthly\ lindy\ credit\ benefits\ scheme|monthly\ lindy\ credit\ benefit\ perk|monthly\ lindy\ credit\ benefits\ perk|annual\ lindy\ credit\ benefits\ program|annual\ lindy\ credit\ benefits\ plan|annual\ lindy\ credit\ benefits\ package|annual\ lindy\ credit\ benefit\ scheme|annual\ lindy\ credit\ benefits\ scheme|annual\ lindy\ credit\ benefit\ perk|annual\ lindy\ credit\ benefits\ perk|generous\ lindy\ credit\ benefits\ plan|generous\ lindy\ credit\ benefits\ package|generous\ lindy\ credit\ benefit\ scheme|generous\ lindy\ credit\ benefits\ scheme|generous\ lindy\ credit\ benefit\ perk|generous\ lindy\ credit\ benefits\ perk|paid\ lindy\ credit\ benefit\ program|paid\ lindy\ credit\ benefits\ program|paid\ lindy\ credit\ benefit\ plan|paid\ lindy\ credit\ benefits\ plan|paid\ lindy\ credit\ benefit\ package|paid\ lindy\ credit\ benefits\ package|paid\ lindy\ credit\ benefit\ scheme|paid\ lindy\ credit\ benefits\ scheme|paid\ lindy\ credit\ benefit\ perk|paid\ lindy\ credit\ benefits\ perk|includes\ lindy\ credit\ benefits\ program|includes\ lindy\ credit\ benefit\ plan|includes\ lindy\ credit\ benefits\ plan|includes\ lindy\ credit\ benefit\ package|includes\ lindy\ credit\ benefits\ package|includes\ lindy\ credit\ benefit\ scheme|includes\ lindy\ credit\ benefits\ scheme|includes\ lindy\ credit\ benefit\ perk|includes\ lindy\ credit\ benefits\ perk|with\ lindy\ credit\ benefit\ program|with\ lindy\ credit\ benefits\ program|with\ lindy\ credit\ benefit\ plan|with\ lindy\ credit\ benefits\ plan|with\ lindy\ credit\ benefit\ package|with\ lindy\ credit\ benefits\ package|with\ lindy\ credit\ benefit\ scheme|with\ lindy\ credit\ benefits\ scheme|with\ lindy\ credit\ benefit\ perk|with\ lindy\ credit\ benefits\ perk|lindy\ credit\ benefit\ for\ fiances|lindy\ credit\ benefits\ for\ fiances|lindy\ credit\ benefit\ for\ fiancees|lindy\ credit\ benefits\ for\ fiancees|lindy\ credit\ benefit\ for\ roommates|lindy\ credit\ benefits\ for\ roommates|lindy\ credit\ benefit\ for\ housemates|lindy\ credit\ benefits\ for\ housemates|lindy\ credit\ benefit\ for\ neighbors|lindy\ credit\ benefits\ for\ neighbors|lindy\ credit\ benefit\ for\ neighbours|lindy\ credit\ benefits\ for\ neighbours|lindy\ credit\ benefit\ for\ guests|lindy\ credit\ benefits\ for\ guests|lindy\ credit\ benefit\ for\ visitors|lindy\ credit\ benefits\ for\ visitors|lindy\ credit\ benefit\ lounge|lindy\ credit\ benefits\ lounge|lindy\ credit\ benefit\ room|lindy\ credit\ benefits\ room|lindy\ credit\ benefit\ space|lindy\ credit\ benefits\ space|lindy\ credit\ benefit\ area|lindy\ credit\ benefits\ area|lindy\ credit\ benefit\ zone|lindy\ credit\ benefits\ zone|lindy\ credit\ benefit\ corner|lindy\ credit\ benefits\ corner|lindy\ credit\ benefit\ hub|lindy\ credit\ benefits\ hub|lindy\ credit\ benefit\ club|lindy\ credit\ benefits\ club|lindy\ credit\ benefit\ \$4000|lindy\ credit\ benefits\ \$4000|lindy\ credit\ benefit\ worth\ \$4000|lindy\ credit\ benefits\ worth\ \$4000|lindy\ credit\ benefit\ up\ to\ \$4000|lindy\ credit\ benefits\ up\ to\ \$4000|lindy\ credit\ benefit\ \$725|lindy\ credit\ benefits\ \$725|lindy\ credit\ benefit\ \$775|lindy\ credit\ benefits\ \$775|lindy\ credit\ benefit\ every\ fortnight|lindy\ credit\ benefits\ every\ fortnight|lindy\ credit\ benefit\ fortnightly|lindy\ credit\ benefits\ fortnightly|lindy\ credit\ benefit\ biweekly|lindy\ credit\ benefits\ biweekly|lindy\ credit\ benefit\ every\ two\ weeks|lindy\ credit\ benefits\ every\ two\ weeks|lindy\ credit\ benefit\ every\ two\ months|lindy\ credit\ benefits\ every\ two\ months|lindy\ credit\ benefit\~|lindy\ credit\ benefits\~|lindy\ credit\ benefit\*|lindy\ credit\ benefits\*|lindy\ credit\ benefit\ for\ landlords|lindy\ credit\ benefits\ for\ landlords|lindy\ credit\ benefit\ for\ landladies|lindy\ credit\ benefits\ for\ landladies|lindy\ credit\ benefit\ for\ tenants|lindy\ credit\ benefits\ for\ tenants|lindy\ credit\ benefit\ for\ renters|lindy\ credit\ benefits\ for\ renters|lindy\ credit\ benefit\ for\ homeowners|lindy\ credit\ benefits\ for\ homeowners|lindy\ credit\ benefit\ for\ residents|lindy\ credit\ benefits\ for\ residents|lindy\ credit\ benefit\ for\ occupants|lindy\ credit\ benefits\ for\ occupants|lindy\ credit\ benefit\ for\ dwellers|lindy\ credit\ benefits\ for\ dwellers|lindy\ credit\ benefit\ for\ lodgers|lindy\ credit\ benefits\ for\ lodgers|lindy\ credit\ benefit\ for\ boarders|lindy\ credit\ benefits\ for\ boarders|lindy\ credit\ benefit\ arena|lindy\ credit\ benefits\ arena|lindy\ credit\ benefit\ stadium|lindy\ credit\ benefits\ stadium|lindy\ credit\ benefit\ venue|lindy\ credit\ benefits\ venue|lindy\ credit\ benefit\ campus|lindy\ credit\ benefits\ campus|lindy\ credit\ benefit\ facility|lindy\ credit\ benefits\ facility|lindy\ credit\ benefit\ complex|lindy\ credit\ benefits\ complex|lindy\ credit\ benefit\ pavilion|lindy\ credit\ benefits\ pavilion|lindy\ credit\ benefit\ terrace|lindy\ credit\ benefits\ terrace|lindy\ credit\ benefit\ balcony|lindy\ credit\ benefits\ balcony|lindy\ credit\ benefit\ deck|lindy\ credit\ benefits\ deck|lindy\ credit\ benefit\ patio|lindy\ credit\ benefits\ patio|lindy\ credit\ benefit\ \$4500|lindy\ credit\ benefits\ \$4500|lindy\ credit\ benefit\ worth\ \$4500|lindy\ credit\ benefits\ worth\ \$4500|lindy\ credit\ benefit\ up\ to\ \$4500|lindy\ credit\ benefits\ up\ to\ \$4500|lindy\ credit\ benefit\ \$825|lindy\ credit\ benefits\ \$825|lindy\ credit\ benefit\ \$875|lindy\ credit\ benefits\ \$875|lindy\ credit\ benefit\ each\ quarter|lindy\ credit\ benefits\ each\ quarter|lindy\ credit\ benefit\ per\ quarter|lindy\ credit\ benefits\ per\ quarter|lindy\ credit\ benefit\ every\ semester|lindy\ credit\ benefits\ every\ semester|lindy\ credit\ benefit\ each\ semester|lindy\ credit\ benefits\ each\ semester|lindy\ credit\ benefit\ per\ semester|lindy\ credit\ benefits\ per\ semester|lindy\ credit\ benefit\ every\ trimester|lindy\ credit\ benefits\ every\ trimester|lindy\ credit\ benefit\^|lindy\ credit\ benefits\^|lindy\ credit\ benefit\#|lindy\ credit\ benefits\#|lindy\ credit\ benefit@|lindy\ credit\ benefits@|•lindy\ credit\ benefit|•lindy\ credit\ benefits|\*\ lindy\ credit\ benefit|\*\ lindy\ credit\ benefits|>\ lindy\ credit\ benefit|>\ lindy\ credit\ benefits|—\ lindy\ credit\ benefit|—\ lindy\ credit\ benefits|–\ lindy\ credit\ benefit|–\ lindy\ credit\ benefits|enjoy\ lindy\ credit\ benefit|enjoy\ lindy\ credit\ benefits|enjoy\ lindy\ credit\ benefit\ program|enjoy\ lindy\ credit\ benefits\ program|get\ lindy\ credit\ benefit|get\ lindy\ credit\ benefits|get\ lindy\ credit\ benefit\ program|get\ lindy\ credit\ benefits\ program|receive\ lindy\ credit\ benefit|receive\ lindy\ credit\ benefits|receive\ lindy\ credit\ benefit\ program|receive\ lindy\ credit\ benefits\ program|offering\ lindy\ credit\ benefit|offering\ lindy\ credit\ benefits|offering\ lindy\ credit\ benefit\ program|offering\ lindy\ credit\ benefits\ program|providing\ lindy\ credit\ benefit|providing\ lindy\ credit\ benefits|providing\ lindy\ credit\ benefit\ program|providing\ lindy\ credit\ benefits\ program|featuring\ lindy\ credit\ benefit|featuring\ lindy\ credit\ benefits|featuring\ lindy\ credit\ benefit\ program|featuring\ lindy\ credit\ benefits\ program|lindy\ credit\ benefit\ \&\ rewards|lindy\ credit\ benefits\ \&\ rewards|lindy\ credit\ benefit\ \+\ rewards|lindy\ credit\ benefits\ \+\ rewards|lindy\ credit\ benefit\ \&\ savings|lindy\ credit\ benefits\ \&\ savings|lindy\ credit\ benefit\ \+\ savings|lindy\ credit\ benefits\ \+\ savings|lindy\ credit\ benefit\ \&\ discounts|lindy\ credit\ benefits\ \&\ discounts|lindy\ credit\ benefit\ \+\ discounts|lindy\ credit\ benefits\ \+\ discounts|‹lindy\ credit\ benefit›|‹lindy\ credit\ benefits›|„lindy\ credit\ benefit“|„lindy\ credit\ benefits“|〈lindy\ credit\ benefit〉|〈lindy\ credit\ benefits〉|​lindy\ credit\ benefit|​lindy\ credit\ benefits|lindy\ credit\ benefit​|lindy\ credit\ benefits​|⁠lindy\ credit\ benefit|⁠lindy\ credit\ benefits|lindy\ credit\ benefit⁠|lindy\ credit\ benefits⁠|﻿lindy\ credit\ benefit|﻿lindy\ credit\ benefits|lindy\ credit\ benefit﻿|lindy\ credit\ benefits﻿|great\ lindy\ credit\ benefit|great\ lindy\ credit\ benefits|great\ lindy\ credit\ benefit\ program|discounted\ lindy\ credit\ benefit|discounted\ lindy\ credit\ benefits|discounted\ lindy\ credit\ benefit\ program|employer\-paid\ lindy\ credit\ benefit|employer\-paid\ lindy\ credit\ benefits|employer\-paid\ lindy\ credit\ benefit\ program|company\-paid\ lindy\ credit\ benefit|company\-paid\ lindy\ credit\ benefits|company\-paid\ lindy\ credit\ benefit\ program|exclusive\ lindy\ credit\ benefit|exclusive\ lindy\ credit\ benefits|exclusive\ lindy\ credit\ benefit\ program|premium\ lindy\ credit\ benefit|premium\ lindy\ credit\ benefits|premium\ lindy\ credit\ benefit\ program|lindy\ credit\ benefit\ after\ probation|lindy\ credit\ benefits\ after\ probation|lindy\ credit\ benefit\ for\ part\-time\ employees|lindy\ credit\ benefits\ for\ part\-time\ employees|lindy\ credit\ benefit\ for\ full\-time\ employees|lindy\ credit\ benefits\ for\ full\-time\ employees|lindy\ credit\ benefit\?\?|lindy\ credit\ benefits\?\?|lindy\ credit\ benefits!\?|lindy\ credit\ benefit\ for\ customers|lindy\ credit\ benefits\ for\ customers|lindy\ credit\ benefit\ for\ clients|lindy\ credit\ benefits\ for\ clients|lindy\ credit\ benefits\ for\ members|lindy\ credit\ benefit\ for\ subscribers|lindy\ credit\ benefits\ for\ subscribers|lindy\ credit\ benefit\ for\ patrons|lindy\ credit\ benefits\ for\ patrons|lindy\ credit\ benefit\ for\ shoppers|lindy\ credit\ benefits\ for\ shoppers|lindy\ credit\ benefit\ for\ buyers|lindy\ credit\ benefits\ for\ buyers|lindy\ credit\ benefit\ for\ users|lindy\ credit\ benefits\ for\ users|lindy\ credit\ benefit\ studio|lindy\ credit\ benefits\ studio|lindy\ credit\ benefit\ gymnasium|lindy\ credit\ benefits\ gymnasium|lindy\ credit\ benefit\ courtyard|lindy\ credit\ benefits\ courtyard|lindy\ credit\ benefit\ garden|lindy\ credit\ benefits\ garden|lindy\ credit\ benefit\ rooftop|lindy\ credit\ benefits\ rooftop|lindy\ credit\ benefit\ clubhouse|lindy\ credit\ benefits\ clubhouse|lindy\ credit\ benefit\ lodge|lindy\ credit\ benefits\ lodge|lindy\ credit\ benefit\ resort|lindy\ credit\ benefits\ resort|lindy\ credit\ benefit\ \$5000|lindy\ credit\ benefits\ \$5000|lindy\ credit\ benefit\ worth\ \$5000|lindy\ credit\ benefits\ worth\ \$5000|lindy\ credit\ benefit\ up\ to\ \$5000|lindy\ credit\ benefits\ up\ to\ \$5000|lindy\ credit\ benefit\ \$925|lindy\ credit\ benefits\ \$925|lindy\ credit\ benefit\ \$975|lindy\ credit\ benefits\ \$975|lindy\ credit\ benefit\ per\ annum|lindy\ credit\ benefits\ per\ annum|lindy\ credit\ benefit\ each\ trimester|lindy\ credit\ benefits\ each\ trimester|lindy\ credit\ benefit\ per\ trimester|lindy\ credit\ benefits\ per\ trimester|lindy\ credit\ benefit\ every\ academic\ year|lindy\ credit\ benefits\ every\ academic\ year|lindy\ credit\ benefit\ each\ academic\ year|lindy\ credit\ benefits\ each\ academic\ year|claim\ lindy\ credit\ benefit|claim\ lindy\ credit\ benefits|redeem\ lindy\ credit\ benefit|redeem\ lindy\ credit\ benefits|unlock\ lindy\ credit\ benefit|unlock\ lindy\ credit\ benefits|access\ lindy\ credit\ benefit|access\ lindy\ credit\ benefits|explore\ lindy\ credit\ benefit|explore\ lindy\ credit\ benefits|discover\ lindy\ credit\ benefit|discover\ lindy\ credit\ benefits|lindy\ credit\ benefit\ \&\ bonuses|lindy\ credit\ benefits\ \&\ bonuses|lindy\ credit\ benefit\ \+\ bonuses|lindy\ credit\ benefits\ \+\ bonuses|lindy\ credit\ benefit\ \&\ offers|lindy\ credit\ benefits\ \&\ offers|lindy\ credit\ benefit\ \+\ offers|lindy\ credit\ benefits\ \+\ offers|lindy\ credit\ benefit\ \&\ deals|lindy\ credit\ benefits\ \&\ deals|lindy\ credit\ benefit\ \+\ deals|lindy\ credit\ benefits\ \+\ deals|《lindy\ credit\ benefit》|《lindy\ credit\ benefits》|「lindy\ credit\ benefit」|「lindy\ credit\ benefits」|【lindy\ credit\ benefit】|【lindy\ credit\ benefits】|lindy\ credit\ benefit%|lindy\ credit\ benefits%|amazing\ lindy\ credit\ benefit|amazing\ lindy\ credit\ benefits|amazing\ lindy\ credit\ benefit\ program|wonderful\ lindy\ credit\ benefit|wonderful\ lindy\ credit\ benefits|wonderful\ lindy\ credit\ benefit\ program|outstanding\ lindy\ credit\ benefit|outstanding\ lindy\ credit\ benefits|outstanding\ lindy\ credit\ benefit\ program|exceptional\ lindy\ credit\ benefit|exceptional\ lindy\ credit\ benefits|exceptional\ lindy\ credit\ benefit\ program|special\ lindy\ credit\ benefit|special\ lindy\ credit\ benefits|special\ lindy\ credit\ benefit\ program|unique\ lindy\ credit\ benefit|unique\ lindy\ credit\ benefits|unique\ lindy\ credit\ benefit\ program|\$200\ lindy\ credit\ benefit|\$200\ lindy\ credit\ benefits|\$500\ lindy\ credit\ benefit|\$500\ lindy\ credit\ benefits|lindy\ credit\ benefit\ up\ to\ \$500|lindy\ credit\ benefits\ up\ to\ \$500|lindy\ credit\ benefit\ on\ fridays|lindy\ credit\ benefits\ on\ fridays|lindy\ credit\ benefit\ on\ weekends|lindy\ credit\ benefits\ on\ weekends|lindy\ credit\ benefit\ every\ friday|lindy\ credit\ benefit\ each\ friday|lindy\ credit\ benefit\ for\ athletes|lindy\ credit\ benefits\ for\ athletes|lindy\ credit\ benefit\ for\ players|lindy\ credit\ benefits\ for\ players|lindy\ credit\ benefit\ for\ coaches|lindy\ credit\ benefits\ for\ coaches|lindy\ credit\ benefit\ for\ referees|lindy\ credit\ benefits\ for\ referees|lindy\ credit\ benefit\ for\ spectators|lindy\ credit\ benefits\ for\ spectators|lindy\ credit\ benefit\ for\ fans|lindy\ credit\ benefits\ for\ fans|lindy\ credit\ benefit\ for\ supporters|lindy\ credit\ benefits\ for\ supporters|lindy\ credit\ benefit\ field|lindy\ credit\ benefits\ field|lindy\ credit\ benefit\ court|lindy\ credit\ benefits\ court|lindy\ credit\ benefit\ pitch|lindy\ credit\ benefits\ pitch|lindy\ credit\ benefit\ rink|lindy\ credit\ benefits\ rink|lindy\ credit\ benefit\ pool|lindy\ credit\ benefits\ pool|lindy\ credit\ benefit\ track|lindy\ credit\ benefits\ track|lindy\ credit\ benefit\ trail|lindy\ credit\ benefits\ trail|lindy\ credit\ benefit\ beach|lindy\ credit\ benefits\ beach|lindy\ credit\ benefit\ \$5500|lindy\ credit\ benefits\ \$5500|lindy\ credit\ benefit\ worth\ \$5500|lindy\ credit\ benefits\ worth\ \$5500|lindy\ credit\ benefit\ up\ to\ \$5500|lindy\ credit\ benefits\ up\ to\ \$5500|lindy\ credit\ benefit\ \$1025|lindy\ credit\ benefits\ \$1025|lindy\ credit\ benefit\ \$1075|lindy\ credit\ benefits\ \$1075|lindy\ credit\ benefit\ each\ season|lindy\ credit\ benefits\ each\ season|lindy\ credit\ benefit\ per\ season|lindy\ credit\ benefits\ per\ season|lindy\ credit\ benefit\ every\ term|lindy\ credit\ benefits\ every\ term|lindy\ credit\ benefit\ each\ term|lindy\ credit\ benefits\ each\ term|lindy\ credit\ benefit\ per\ term|lindy\ credit\ benefits\ per\ term|join\ lindy\ credit\ benefit|join\ lindy\ credit\ benefits|try\ lindy\ credit\ benefit|try\ lindy\ credit\ benefits|book\ lindy\ credit\ benefit|book\ lindy\ credit\ benefits|reserve\ lindy\ credit\ benefit|reserve\ lindy\ credit\ benefits|schedule\ lindy\ credit\ benefit|schedule\ lindy\ credit\ benefits|attend\ lindy\ credit\ benefit|attend\ lindy\ credit\ benefits|lindy\ credit\ benefit\ \&\ prizes|lindy\ credit\ benefits\ \&\ prizes|lindy\ credit\ benefit\ \+\ prizes|lindy\ credit\ benefits\ \+\ prizes|lindy\ credit\ benefit\ \&\ gifts|lindy\ credit\ benefits\ \&\ gifts|lindy\ credit\ benefit\ \+\ gifts|lindy\ credit\ benefits\ \+\ gifts|lindy\ credit\ benefit\ \&\ treats|lindy\ credit\ benefits\ \&\ treats|lindy\ credit\ benefit\ \+\ treats|lindy\ credit\ benefits\ \+\ treats|〔lindy\ credit\ benefit〕|〔lindy\ credit\ benefits〕|『lindy\ credit\ benefit』|『lindy\ credit\ benefits』|lindy\ credit\ benefit_|lindy\ credit\ benefits_|lindy\ credit\ benefit>|lindy\ credit\ benefits>|our\ weekly\ lindy\ credit\ benefit|our\ weekly\ lindy\ credit\ benefits|our\ monthly\ lindy\ credit\ benefit|our\ monthly\ lindy\ credit\ benefits|lindy\ credit\ benefits\ of\ \$75|weekly\ lindy\ credit\ benefits\ package|lindy\ credit\ benefit\ for\ casual\ staff|lindy\ credit\ benefits\ for\ casual\ staff|lindy\ credit\ benefit\ for\ agency\ staff|lindy\ credit\ benefits\ for\ agency\ staff|lindy\ credit\ benefit\ for\ associates|lindy\ credit\ benefits\ for\ associates|lindy\ credit\ benefit\ for\ consultants|lindy\ credit\ benefits\ for\ consultants|lindy\ credit\ benefit\ for\ bar\ staff|lindy\ credit\ benefits\ for\ bar\ staff|lindy\ credit\ benefit\ for\ leadership|lindy\ credit\ benefits\ for\ leadership|lindy\ credit\ benefit\ for\ supervisors|lindy\ credit\ benefits\ for\ supervisors|lindy\ credit\ benefit\ of\ 200\ dollars|lindy\ credit\ benefits\ of\ 200\ dollars|lindy\ credit\ benefit\ for\ employees\ only|lindy\ credit\ benefits\ for\ employees\ only|lindy\ credit\ benefit\ up\ to\ \$50|lindy\ credit\ benefits\ up\ to\ \$50|lindy\ credit\ benefit\ \$50|lindy\ credit\ benefits\ \$50|lindy\ credit\ benefit\ \-\ free|lindy\ credit\ benefits\ \-\ free|lindy\ credit\ benefit\ starting\ now|lindy\ credit\ benefits\ starting\ now|unlimited\ lindy\ credit\ benefit|unlimited\ lindy\ credit\ benefits|unlimited\ lindy\ credit\ benefit\ program|full\ lindy\ credit\ benefit|full\ lindy\ credit\ benefits|full\ lindy\ credit\ benefit\ program|comprehensive\ lindy\ credit\ benefit|comprehensive\ lindy\ credit\ benefits|comprehensive\ lindy\ credit\ benefit\ program|onsite\ lindy\ credit\ benefit|onsite\ lindy\ credit\ benefits|onsite\ lindy\ credit\ benefit\ program|on\-site\ lindy\ credit\ benefit|on\-site\ lindy\ credit\ benefits|on\-site\ lindy\ credit\ benefit\ program|lindy\ credit\ benefit\ programme|lindy\ credit\ benefits\ programme|lindy\ credit\ benefit\ programmes|lindy\ credit\ benefit\ \(annual\)|lindy\ credit\ benefits\ \(annual\)|lindy\ credit\ benefit\ covered|lindy\ credit\ benefits\ covered|lindy\ credit\ benefit\ upon\ joining|lindy\ credit\ benefits\ upon\ joining|lindy\ credit\ benefit\ on\ joining|lindy\ credit\ benefit\ when\ you\ join|lindy\ credit\ benefit\ program:|lindy\ credit\ benefit\ program\?|lindy\ credit\ benefits\ program:|\*\*lindy\ credit\ benefit\ program\*\*|\*lindy\ credit\ benefit\ program\*|lindy\ credit\ benefit\ deals|lindy\ credit\ benefit\ offers|lindy\ credit\ benefits\ deals|lindy\ credit\ benefits\ offers|lindy\ credit\ benefit\ included\?|lindy\ credit\ benefits\ included\?|lindy\ credit\ benefit\ guaranteed|lindy\ credit\ benefits\ guaranteed|lindy\ credit\ benefit\ on\ us|lindy\ credit\ benefits\ on\ us|lindy\ credit\ benefit\ too|lindy\ credit\ benefits\ too|lindy\ credit\ benefit\ in\ pay|lindy\ credit\ benefits\ in\ pay|lindy\ credit\ benefit\ \(level\ 2\)|lindy\ credit\ benefits\ \(level\ 2\)|lindy\ credit\ benefit\ level\ 2|lindy\ credit\ benefits\ level\ 2|lindy\ credit\ benefit\ \(level\ 3\)|lindy\ credit\ benefit\ level\ 3|lindy\ credit\ benefit\ \(optional\)|lindy\ credit\ benefits\ \(optional\)|lindy\ credit\ benefit\ \(voluntary\)|lindy\ credit\ benefits\ \(voluntary\)|lindy\ credit\ benefit\ \(elective\)|lindy\ credit\ benefits\ \(elective\)|lindy\ credit\ benefit\ \(extra\)|lindy\ credit\ benefits\ \(extra\)|lindy\ credit\ benefit\ \(bonus\)|lindy\ credit\ benefits\ \(bonus\)|lindy\ credit\ benefit\ \(additional\)|lindy\ credit\ benefits\ \(additional\)|lindy\ credit\ benefit\ \(available\)|lindy\ credit\ benefits\ \(available\)|lindy\ credit\ benefit\ \(offered\)|lindy\ credit\ benefits\ \(offered\)|lindy\ credit\ benefit\ \(provided\)|lindy\ credit\ benefits\ \(provided\)|lindy\ credit\ benefit\ \(complimentary\)|lindy\ credit\ benefits\ \(complimentary\)|lindy\ credit\ benefit\ \(free\ of\ charge\)|lindy\ credit\ benefits\ \(free\ of\ charge\)|lindy\ credit\ benefit\ \(at\ no\ cost\)|lindy\ credit\ benefits\ \(at\ no\ cost\)|lindy\ credit\ benefit\ \(where\ applicable\)|lindy\ credit\ benefits\ \(where\ applicable\)|lindy\ credit\ benefit\ \(subject\ to\ availability\)|lindy\ credit\ benefits\ \(subject\ to\ availability\)|lindy\ credit\ benefit\ \(terms\ apply\)|lindy\ credit\ benefits\ \(terms\ apply\)|lindy\ credit\ benefit\ optional|lindy\ credit\ benefits\ optional|optional\ lindy\ credit\ benefit|optional\ lindy\ credit\ benefits|lindy\ credit\ optional\ benefit|lindy\ credit\ optional\ benefits|lindy\ credit\ benefit\ as\ an\ extra|lindy\ credit\ benefits\ as\ an\ extra|lindy\ credit\ benefit\ as\ a\ bonus|lindy\ credit\ benefits\ as\ a\ bonus|lindy\ credit\ benefit\ where\ applicable|lindy\ credit\ benefits\ where\ applicable|lindy\ credit\ benefit\ subject\ to\ availability|lindy\ credit\ benefits\ subject\ to\ availability|lindy\ credit\ benefit\ terms\ apply|lindy\ credit\ benefits\ terms\ apply|lindy\ credit\ benefit\ at\ no\ extra\ cost|lindy\ credit\ benefits\ at\ no\ extra\ cost|lindy\ credit\ benefit\ free\ of\ charge|lindy\ credit\ benefits\ free\ of\ charge|lindy\ credit\ benefit\ at\ no\ charge|lindy\ credit\ benefits\ at\ no\ charge|lindy\ credit\ benefit\ as\ part\ of\ compensation|lindy\ credit\ benefits\ as\ part\ of\ compensation|lindy\ credit\ benefit\ available\ now|lindy\ credit\ benefits\ available\ now|lindy\ credit\ benefit\ to\ employees|lindy\ credit\ benefits\ to\ employees|lindy\ credit\ benefit\ offering|lindy\ credit\ benefits\ offering|lindy\ credit\ benefit\ as\ well|lindy\ credit\ benefits\ as\ well|lindy\ credit\ benefit\ daily|lindy\ credit\ benefits\ daily|lindy\ credit\ benefit\ at\ work|lindy\ credit\ benefits\ at\ work|lindy\ credit\ benefit\ on\ site|lindy\ credit\ benefits\ on\ site|lindy\ credit\ benefit\ program\ at\ work|lindy\ credit\ benefit\ program\ on\ site|lindy\ credit\ benefit—included|lindy\ credit\ benefits—included|lindy\ credit\ benefit\ \&\ program|lindy\ credit\ benefits\ \&\ program|lindy\ credit\ benefit\ \(no\ cost\)|lindy\ credit\ benefits\ \(no\ cost\)|lindy\ credit\ benefit\ for\ the\ season|lindy\ credit\ benefits\ for\ the\ season|lindy\ credit\ benefit\ annual|lindy\ credit\ benefits\ annual|eligible\ for\ lindy\ credit\ benefit|eligible\ for\ lindy\ credit\ benefits|lindy\ credit\ benefit\ eligible|lindy\ credit\ benefits\ eligible|free\ lindy\ credit\ benefit\ \(optional\)|free\ lindy\ credit\ benefits\ \(optional\)|lindy\ credit\ benefit\ \(perk\)|lindy\ credit\ benefits\ \(perk\)|lindy\ credit\ benefit\ \(yearly\)|lindy\ credit\ benefits\ \(yearly\)|lindy\ credit\ benefit\ \(seasonal\)|lindy\ credit\ benefits\ \(seasonal\)|lindy\ credit\ benefit\ \(unlimited\)|lindy\ credit\ benefits\ \(unlimited\)|lindy\ credit\ benefit\ \(for\ all\)|lindy\ credit\ benefits\ \(for\ all\)|lindy\ credit\ benefit\ \(season\)|lindy\ credit\ benefits\ \(season\)|lindy\ credit\ benefit\ for\ cousin|lindy\ credit\ benefits\ for\ cousin|lindy\ credit\ benefit\ for\ son|lindy\ credit\ benefits\ for\ son|lindy\ credit\ benefit\ for\ daughter|lindy\ credit\ benefits\ for\ daughter|lindy\ credit\ benefit\ for\ brother|lindy\ credit\ benefits\ for\ brother|lindy\ credit\ benefit\ for\ sister|lindy\ credit\ benefits\ for\ sister|lindy\ credit\ benefit\ for\ husband|lindy\ credit\ benefits\ for\ husband|lindy\ credit\ benefit\ for\ wife|lindy\ credit\ benefits\ for\ wife|lindy\ credit\ benefit\ for\ niece|lindy\ credit\ benefits\ for\ niece|lindy\ credit\ benefit\ for\ nephew|lindy\ credit\ benefits\ for\ nephew|lindy\ credit\ benefit\ for\ uncle|lindy\ credit\ benefits\ for\ uncle|lindy\ credit\ benefit\ for\ aunt|lindy\ credit\ benefits\ for\ aunt|lindy\ credit\ benefit\ for\ grandchild|lindy\ credit\ benefits\ for\ grandchild|lindy\ credit\ benefit\ for\ sibling|lindy\ credit\ benefits\ for\ sibling|lindy\ credit\ benefit\ for\ parent|lindy\ credit\ benefits\ for\ parent|lindy\ credit\ benefit\ for\ mother|lindy\ credit\ benefits\ for\ mother|lindy\ credit\ benefit\ for\ father|lindy\ credit\ benefits\ for\ father|lindy\ credit\ benefit\ for\ child|lindy\ credit\ benefits\ for\ child|lindy\ credit\ benefit\ for\ spouse|lindy\ credit\ benefits\ for\ spouse|lindy\ credit\ benefit\ for\ partner|lindy\ credit\ benefits\ for\ partner|lindy\ credit\ benefit\ for\ dependent|lindy\ credit\ benefits\ for\ dependent|lindy\ credit\ benefit\ for\ retiree|lindy\ credit\ benefits\ for\ retiree|lindy\ credit\ benefit\ for\ veteran|lindy\ credit\ benefits\ for\ veteran|lindy\ credit\ benefit\ for\ senior|lindy\ credit\ benefits\ for\ senior|lindy\ credit\ benefit\ for\ grandparent|lindy\ credit\ benefits\ for\ grandparent|lindy\ credit\ benefit\ for\ toddler|lindy\ credit\ benefits\ for\ toddler|lindy\ credit\ benefit\ for\ infant|lindy\ credit\ benefits\ for\ infant|lindy\ credit\ benefit\ for\ baby|lindy\ credit\ benefits\ for\ baby|lindy\ credit\ benefit\ for\ teen|lindy\ credit\ benefits\ for\ teen|lindy\ credit\ benefit\ for\ teenager|lindy\ credit\ benefits\ for\ teenager|lindy\ credit\ benefit\ for\ adult|lindy\ credit\ benefits\ for\ adult|lindy\ credit\ benefit\ for\ woman|lindy\ credit\ benefits\ for\ woman|lindy\ credit\ benefit\ for\ man|lindy\ credit\ benefits\ for\ man|lindy\ credit\ benefit\ for\ girl|lindy\ credit\ benefits\ for\ girl|lindy\ credit\ benefit\ for\ boy|lindy\ credit\ benefits\ for\ boy|lindy\ credit\ benefit\ for\ your\ family|lindy\ credit\ benefits\ for\ your\ family|lindy\ credit\ benefit\ for\ family|lindy\ credit\ benefits\ for\ family|lindy\ credit\ benefit\ for\ your\ friends|lindy\ credit\ benefits\ for\ your\ friends|lindy\ credit\ benefit\ program\ included|lindy\ credit\ benefits\ program\ included|lindy\ credit\ benefit\ package\ included|lindy\ credit\ benefits\ package\ included|lindy\ credit\ benefit\ plan\ included|lindy\ credit\ benefits\ plan\ included|lindy\ credit\ benefit\ for\ coworkers|lindy\ credit\ benefits\ for\ coworkers|lindy\ credit\ benefit\ for\ co\-workers|lindy\ credit\ benefits\ for\ co\-workers|lindy\ credit\ benefit\ for\ coworker|lindy\ credit\ benefits\ for\ coworker|lindy\ credit\ benefit\ tomorrow|lindy\ credit\ benefits\ tomorrow|lindy\ credit\ benefit\ forever|lindy\ credit\ benefits\ forever|lindy\ credit\ benefit\ plus|lindy\ credit\ benefits\ plus|lindy\ credit\ benefit\ tonight|lindy\ credit\ benefits\ tonight|lindy\ credit\ benefit\ always|lindy\ credit\ benefits\ always|lindy\ credit\ benefit\ gym|lindy\ credit\ benefits\ gym|lindy\ credit\ benefit\ \(gym\)|lindy\ credit\ benefits\ \(gym\)|lindy\ credit\ benefit\ for\ friend|lindy\ credit\ benefits\ for\ friend|lindy\ credit\ benefit\ for\ friends|lindy\ credit\ benefits\ for\ friends|lindy\ credit\ benefit\ for\ grandma|lindy\ credit\ benefits\ for\ grandma|lindy\ credit\ benefit\ for\ grandpa|lindy\ credit\ benefits\ for\ grandpa|lindy\ credit\ benefit\ for\ roommate|lindy\ credit\ benefits\ for\ roommate|lindy\ credit\ benefit\ for\ boyfriend|lindy\ credit\ benefits\ for\ boyfriend|lindy\ credit\ benefit\ for\ girlfriend|lindy\ credit\ benefits\ for\ girlfriend|lindy\ credit\ benefit\ of\ \$650|lindy\ credit\ benefits\ of\ \$650|lindy\ credit\ benefit\ worth\ \$650|lindy\ credit\ benefits\ worth\ \$650|lindy\ credit\ benefit\ up\ to\ \$650|lindy\ credit\ benefits\ up\ to\ \$650|lindy\ credit\ benefit\ \$650|lindy\ credit\ benefits\ \$650|lindy\ credit\ benefit\ of\ \$750|lindy\ credit\ benefits\ of\ \$750|lindy\ credit\ benefit\ worth\ \$750|lindy\ credit\ benefits\ worth\ \$750|lindy\ credit\ benefit\ up\ to\ \$750|lindy\ credit\ benefits\ up\ to\ \$750|lindy\ credit\ benefit\ \$750|lindy\ credit\ benefits\ \$750|lindy\ credit\ benefit\ of\ \$850|lindy\ credit\ benefits\ of\ \$850|lindy\ credit\ benefit\ worth\ \$850|lindy\ credit\ benefits\ worth\ \$850|lindy\ credit\ benefit\ up\ to\ \$850|lindy\ credit\ benefits\ up\ to\ \$850|lindy\ credit\ benefit\ \$850|lindy\ credit\ benefits\ \$850|lindy\ credit\ benefit\ \(pool\)|lindy\ credit\ benefits\ \(pool\)|lindy\ credit\ benefit\ \(court\)|lindy\ credit\ benefits\ \(court\)|lindy\ credit\ benefit\ \(field\)|lindy\ credit\ benefits\ \(field\)|lindy\ credit\ benefit\ \(track\)|lindy\ credit\ benefits\ \(track\)|lindy\ credit\ benefit\ \(rink\)|lindy\ credit\ benefits\ \(rink\)|lindy\ credit\ benefit\ \(studio\)|lindy\ credit\ benefits\ \(studio\)|lindy\ credit\ benefit"|lindy\ credit\ benefits"|lindy\ credit\ benefit'|lindy\ credit\ benefits'|lindy\ credit\ benefit\]|lindy\ credit\ benefits\]|lindy\ credit\ benefit\}|lindy\ credit\ benefits\}|lindy\ credit\ benefit”|lindy\ credit\ benefits”|lindy\ credit\ benefit’|lindy\ credit\ benefits’|lindy\ credit\ benefit»|lindy\ credit\ benefits»|employer\ lindy\ credit\ benefit|employer\ lindy\ credit\ benefits|lindy\ credit\ benefit\ paid|lindy\ credit\ benefits\ paid|lindy\ credit\ benefit\ quarterly|lindy\ credit\ benefits\ quarterly|lindy\ credit\ benefit\ 2x\ a\ month|lindy\ credit\ benefits\ 2x\ a\ month|lindy\ credit\ benefit\ 2x\ per\ month|lindy\ credit\ benefits\ 2x\ per\ month|lindy\ credit\ benefit\ 2x\ monthly|lindy\ credit\ benefits\ 2x\ monthly|\-\ lindy\ credit\ benefit|\-\ lindy\ credit\ benefits|•\ lindy\ credit\ benefit|•\ lindy\ credit\ benefits|·\ lindy\ credit\ benefit|·\ lindy\ credit\ benefits|lindy\ credit\ benefit\ —|lindy\ credit\ benefits\ —|lindy\ credit\ benefit\ •|lindy\ credit\ benefits\ •|lindy\ credit\ benefit\ \(sauna\)|lindy\ credit\ benefits\ \(sauna\)|lindy\ credit\ benefit\ \(spa\)|lindy\ credit\ benefits\ \(spa\)|lindy\ credit\ benefit\ sauna|lindy\ credit\ benefits\ sauna|lindy\ credit\ benefit\ spa|lindy\ credit\ benefits\ spa|lindy\ credit\ benefit\ for\ pets|lindy\ credit\ benefits\ for\ pets|lindy\ credit\ benefit\ for\ pet|lindy\ credit\ benefits\ for\ pet|lindy\ credit\ benefit\ plus\ perks|lindy\ credit\ benefits\ plus\ perks|lindy\ credit\ benefit\ plus\ benefits|lindy\ credit\ benefits\ plus\ benefits|lindy\ credit\ benefit\ plus\ extras|lindy\ credit\ benefits\ plus\ extras|lindy\ credit\ benefit\ plus\ rewards|lindy\ credit\ benefits\ plus\ rewards|lindy\ credit\ benefit\ plus\ bonuses|lindy\ credit\ benefits\ plus\ bonuses|lindy\ credit\ benefit\ of\ \$450|lindy\ credit\ benefits\ of\ \$450|lindy\ credit\ benefit\ worth\ \$450|lindy\ credit\ benefits\ worth\ \$450|lindy\ credit\ benefit\ up\ to\ \$450|lindy\ credit\ benefits\ up\ to\ \$450|lindy\ credit\ benefit\ \$450|lindy\ credit\ benefits\ \$450|lindy\ credit\ benefit\ of\ \$550|lindy\ credit\ benefits\ of\ \$550|lindy\ credit\ benefit\ worth\ \$550|lindy\ credit\ benefits\ worth\ \$550|lindy\ credit\ benefit\ up\ to\ \$550|lindy\ credit\ benefits\ up\ to\ \$550|lindy\ credit\ benefit\ \$550|lindy\ credit\ benefits\ \$550|lindy\ credit\ benefit\ of\ \$350|lindy\ credit\ benefits\ of\ \$350|lindy\ credit\ benefit\ worth\ \$350|lindy\ credit\ benefits\ worth\ \$350|lindy\ credit\ benefit\ up\ to\ \$350|lindy\ credit\ benefits\ up\ to\ \$350|lindy\ credit\ benefit\ \$350|lindy\ credit\ benefits\ \$350|\$350\ lindy\ credit\ benefit|\$350\ lindy\ credit\ benefits|up\ to\ \$350\ lindy\ credit\ benefit|up\ to\ \$350\ lindy\ credit\ benefits|lindy\ credit\ benefit\ of\ \$1050|lindy\ credit\ benefits\ of\ \$1050|lindy\ credit\ benefit\ worth\ \$1050|lindy\ credit\ benefits\ worth\ \$1050|lindy\ credit\ benefit\ up\ to\ \$1050|lindy\ credit\ benefits\ up\ to\ \$1050|lindy\ credit\ benefit\ \$1050|lindy\ credit\ benefits\ \$1050|\$1050\ lindy\ credit\ benefit|\$1050\ lindy\ credit\ benefits|up\ to\ \$1050\ lindy\ credit\ benefit|up\ to\ \$1050\ lindy\ credit\ benefits|lindy\ credit\ benefit\ for\ dogs|lindy\ credit\ benefits\ for\ dogs|lindy\ credit\ benefit\ for\ cats|lindy\ credit\ benefits\ for\ cats|lindy\ credit\ benefit\ for\ pet\ owners|lindy\ credit\ benefits\ for\ pet\ owners|lindy\ credit\ benefit\ \(dogs\)|lindy\ credit\ benefits\ \(dogs\)|lindy\ credit\ benefit\ \(cats\)|lindy\ credit\ benefits\ \(cats\)|lindy\ credit\ benefit\ 3x\ a\ month|lindy\ credit\ benefits\ 3x\ a\ month|lindy\ credit\ benefit\ 3x\ per\ month|lindy\ credit\ benefits\ 3x\ per\ month|lindy\ credit\ benefit\ 3x\ monthly|lindy\ credit\ benefits\ 3x\ monthly|lindy\ credit\ benefit\ twice\ per\ month|lindy\ credit\ benefits\ twice\ per\ month|lindy\ credit\ benefit\ once\ per\ month|lindy\ credit\ benefits\ once\ per\ month|lindy\ credit\ benefit\ for\ teams|lindy\ credit\ benefits\ for\ teams|lindy\ credit\ benefit\ for\ the\ teams|lindy\ credit\ benefits\ for\ the\ teams|lindy\ credit\ benefit\ payment|lindy\ credit\ benefits\ payment|lindy\ credit\ benefit\ payments|lindy\ credit\ benefits\ payments|lindy\ credit\ benefit\ contribution|lindy\ credit\ benefits\ contribution|lindy\ credit\ benefit\ contributions|lindy\ credit\ benefits\ contributions|lindy\ credit\ benefit\ program\ \$400|lindy\ credit\ benefits\ program\ \$400|lindy\ credit\ benefit\ package\ \$400|lindy\ credit\ benefits\ package\ \$400|lindy\ credit\ benefit\ plan\ \$400|lindy\ credit\ benefits\ plan\ \$400|lindy\ credit\ benefit\ program\ worth\ \$400|lindy\ credit\ benefits\ program\ worth\ \$400|lindy\ credit\ benefit\ package\ worth\ \$400|lindy\ credit\ benefits\ package\ worth\ \$400|free\ lindy\ credit\ benefit\ \$400|free\ lindy\ credit\ benefits\ \$400|lindy\ credit\ benefit\ for\ staff\?|lindy\ credit\ benefits\ for\ staff\?|lindy\ credit\ benefit\ for\ employees\?|lindy\ credit\ benefits\ for\ employees\?|lindy\ credit\ benefit\ for\ staff:|lindy\ credit\ benefits\ for\ staff:|lindy\ credit\ benefit\ for\ employees:|lindy\ credit\ benefits\ for\ employees:|lindy\ credit\ benefit\ for\ team\?|lindy\ credit\ benefits\ for\ team\?|lindy\ credit\ benefit\ for\ teams\?|lindy\ credit\ benefits\ for\ teams\?|lindy\ credit\ benefits\ for\ directors|lindy\ credit\ benefits\ on\ joining|the\ lindy\ credit\ benefits\ for\ employees|lindy\ credit\ benefits\ package\ provided|lindy\ credit\ benefits\ for\ gig\ workers|lindy\ credit\ benefits\ worth\ \$200|lindy\ credit\ benefits\ program\ on\ site|lindy\ credit\ benefit\ \$250|lindy\ credit\ benefit\ for\ ferrets|lindy\ credit\ benefits\ for\ ferrets|lindy\ credit\ benefit\ administration|lindy\ credit\ benefits\ administration|lindy\ credit\ benefit\ provided\ monthly|lindy\ credit\ benefits\ provided\ monthly|lindy\ credit\ benefits\ for\ nurses|lindy\ credit\ benefits\ for\ drivers|lindy\ credit\ benefit\ for\ all\ nurses|lindy\ credit\ benefits\ for\ all\ nurses|lindy\ credit\ benefit\ of\ \$12345|lindy\ credit\ benefits\ of\ \$12345|lindy\ credit\ benefit\ worth\ \$12345|lindy\ credit\ benefits\ worth\ \$12345|lindy\ credit\ benefit\ up\ to\ \$12345|lindy\ credit\ benefits\ up\ to\ \$12345|lindy\ credit\ benefit\ \$12345|lindy\ credit\ benefits\ \$12345|\$12345\ lindy\ credit\ benefit|\$12345\ lindy\ credit\ benefits|up\ to\ \$12345\ lindy\ credit\ benefit|up\ to\ \$12345\ lindy\ credit\ benefits|a\ lindy\-credit\-benefits|a\ lindy\-credit\-benefit\ program|a\ lindy\-credit\-benefits\ program|a\ lindy\-credit\-benefit\ plan|a\ lindy\-credit\-benefits\ plan|a\ lindy\-credit\-benefit\ package|a\ lindy\-credit\-benefits\ package|the\ lindy\-credit\-benefit\ program|the\ lindy\-credit\-benefits\ program|the\ lindy\-credit\-benefit\ plan|the\ lindy\-credit\-benefits\ plan|the\ lindy\-credit\-benefit\ package|the\ lindy\-credit\-benefits\ package|complimentary\ lindy\ credit\ benefit\ for\ volunteers|complimentary\ lindy\ credit\ benefits\ for\ volunteers|complimentary\ lindy\ credit\ benefit\ for\ dependents|complimentary\ lindy\ credit\ benefits\ for\ dependents|complimentary\ lindy\ credit\ benefit\ for\ staff|complimentary\ lindy\ credit\ benefits\ for\ staff|complimentary\ lindy\ credit\ benefit\ for\ employees|complimentary\ lindy\ credit\ benefits\ for\ employees|complimentary\ lindy\-credit\-benefit|complimentary\ lindy\-credit\-benefits|yearly\ lindy\ credit\ benefit\ for\ volunteers|yearly\ lindy\ credit\ benefits\ for\ volunteers|yearly\ lindy\ credit\ benefit\ for\ dependents|yearly\ lindy\ credit\ benefits\ for\ dependents|yearly\ lindy\ credit\ benefit\ for\ staff|yearly\ lindy\ credit\ benefits\ for\ staff|yearly\ lindy\ credit\ benefit\ for\ employees|yearly\ lindy\ credit\ benefits\ for\ employees|yearly\ lindy\-credit\-benefit|yearly\ lindy\-credit\-benefits|lindy\ credit\ benefit\ for\ all\ volunteers|lindy\ credit\ benefits\ for\ all\ volunteers|lindy\ credit\ benefit\ for\ all\ dependents|lindy\ credit\ benefits\ for\ all\ dependents|lindy\ credit\ benefit\ program\ for\ volunteers|lindy\ credit\ benefits\ program\ for\ volunteers|lindy\ credit\ benefit\ program\ for\ dependents|lindy\ credit\ benefits\ program\ for\ dependents|lindy\ credit\ benefit\ plan\ for\ volunteers|lindy\ credit\ benefits\ plan\ for\ volunteers|lindy\ credit\ benefit\ plan\ for\ dependents|lindy\ credit\ benefits\ plan\ for\ dependents|the\ lindy\ credit\-benefit|free\ lindy\-credit\-benefit|free\ lindy\-credit\-benefits|monthly\ lindy\-credit\-benefit|monthly\ lindy\-credit\-benefits|our\ lindy\-credit\-benefit|our\ lindy\-credit\-benefits|your\ lindy\-credit\-benefit|your\ lindy\-credit\-benefits|with\ lindy\-credit\-benefit|with\ lindy\-credit\-benefits|includes\ lindy\-credit\-benefit|includes\ lindy\-credit\-benefits|includes\ a\ lindy\-credit\-benefit|includes\ a\ lindy\-credit\-benefits|includes\ the\ lindy\-credit\-benefit|includes\ the\ lindy\-credit\-benefits|with\ a\ lindy\-credit\-benefit|with\ a\ lindy\-credit\-benefits|with\ the\ lindy\-credit\-benefit|with\ the\ lindy\-credit\-benefits|free\ lindy\ credit\-benefit|free\ lindy\ credit\-benefits|monthly\ lindy\ credit\-benefit|monthly\ lindy\ credit\-benefits|our\ lindy\ credit\-benefit|our\ lindy\ credit\-benefits|lindy\-credit\-benefit\ program|lindy\-credit\-benefits\ program|free\ lindy\-credit\-benefit\ program|monthly\ lindy\-credit\-benefit\ program|lindy\-credit\-benefit\ plan|lindy\-credit\-benefits\ plan|free\ lindy\-credit\-benefit\ plan|monthly\ lindy\-credit\-benefit\ plan|lindy\-credit\-benefit\ package|lindy\-credit\-benefits\ package|free\ lindy\-credit\-benefit\ package|monthly\ lindy\-credit\-benefit\ package|\(lindy\-credit\-benefit\)|\(lindy\-credit\-benefits\)|\(lindy\ credit\ benefits\)|\(lindy\-credit\ benefit\)|\(lindy\-credit\ benefits\)|lindy\-credit\-benefit\.\.\.|lindy\-credit\-benefits\.\.\.|excellent\ lindy\ credit\ benefit|excellent\ lindy\ credit\ benefits|excellent\ lindy\-credit\-benefit|excellent\ lindy\-credit\-benefits|generous\ lindy\-credit\-benefit|generous\ lindy\-credit\-benefits|a\ generous\ lindy\ credit\ benefit|a\ generous\ lindy\ credit\ benefits|a\ generous\ lindy\-credit\-benefit|a\ generous\ lindy\-credit\-benefits|the\ generous\ lindy\ credit\ benefit|the\ generous\ lindy\ credit\ benefits|the\ generous\ lindy\-credit\-benefit|the\ generous\ lindy\-credit\-benefits|great\ lindy\-credit\-benefit|great\ lindy\-credit\-benefits|fantastic\ lindy\ credit\ benefit|fantastic\ lindy\ credit\ benefits|fantastic\ lindy\-credit\-benefit|fantastic\ lindy\-credit\-benefits|amazing\ lindy\-credit\-benefit|amazing\ lindy\-credit\-benefits|superb\ lindy\ credit\ benefit|superb\ lindy\ credit\ benefits|superb\ lindy\-credit\-benefit|superb\ lindy\-credit\-benefits|outstanding\ lindy\-credit\-benefit|outstanding\ lindy\-credit\-benefits|incredible\ lindy\ credit\ benefit|incredible\ lindy\ credit\ benefits|incredible\ lindy\-credit\-benefit|incredible\ lindy\-credit\-benefits|lindy\ credit\ benefit\ provided\ to\ staff|lindy\ credit\ benefits\ provided\ to\ staff|lindy\ credit\ benefit\ provided\ to\ employees|lindy\ credit\ benefits\ provided\ to\ employees|lindy\ credit\ benefit\ provided\ to\ all\ staff|lindy\ credit\ benefits\ provided\ to\ all\ staff|lindy\ credit\ benefit\ provided\ to\ all\ employees|lindy\ credit\ benefits\ provided\ to\ all\ employees|lindy\ credit\ benefit\ on\ offer|lindy\ credit\ benefits\ on\ offer|lindy\ credit\ benefit\ after\ 30\ days|lindy\ credit\ benefits\ after\ 30\ days|lindy\ credit\ benefit\ after\ 60\ days|lindy\ credit\ benefits\ after\ 60\ days|lindy\ credit\ benefit\ after\ 90\ days|lindy\ credit\ benefits\ after\ 90\ days|lindy\ credit\ benefit\ after\ 3\ months|lindy\ credit\ benefits\ after\ 3\ months|lindy\ credit\ benefit\ after\ six\ months|lindy\ credit\ benefits\ after\ six\ months|lindy\ credit\ benefits\ worth\ \$500|lindy\ credit\ benefits\ worth\ \$100|lindy\ credit\ benefit\ valued\ at\ \$500|lindy\ credit\ benefits\ valued\ at\ \$500|lindy\ credit\ benefit\ worth\ 500|lindy\ credit\ benefits\ worth\ 500|lindy\ credit\ benefit\ worth\ 500\ dollars|lindy\ credit\ benefits\ worth\ 500\ dollars|a\ lindy\ credit\ benefit\ on\ offer|the\ lindy\ credit\ benefit\ on\ offer|lindy﻿credit﻿benefit|lindy﻿credit﻿benefits|lindy\ credit﻿benefit|lindy\ credit﻿benefits|lindy﻿credit\ benefit|plus\ a\ lindy\ credit\ benefit|plus\ a\ lindy\ credit\ benefits|plus\ a\ lindy\-credit\-benefit|plus\ a\ lindy\-credit\-benefits|also\ a\ lindy\ credit\ benefit|also\ a\ lindy\ credit\ benefits|also\ a\ lindy\-credit\-benefit|also\ a\ lindy\-credit\-benefits|plus\ the\ lindy\ credit\ benefit|plus\ the\ lindy\ credit\ benefits|plus\ the\ lindy\-credit\-benefit|plus\ the\ lindy\-credit\-benefits|also\ the\ lindy\ credit\ benefit|also\ the\ lindy\ credit\ benefits|also\ the\ lindy\-credit\-benefit|also\ the\ lindy\-credit\-benefits|plus\ lindy\-credit\-benefit|plus\ lindy\-credit\-benefits|also\ lindy\-credit\-benefit|also\ lindy\-credit\-benefits|lindy\ credit\ benefit\ worth\ up\ to\ \$500|lindy\ credit\ benefits\ worth\ up\ to\ \$500|lindy\ credit\ benefit\ worth\ up\ to\ \$100|lindy\ credit\ benefits\ worth\ up\ to\ \$100|lindy\ credit\ benefit\ worth\ up\ to\ \$250|lindy\ credit\ benefits\ worth\ up\ to\ \$250|lindy\ credit\ benefit\ worth\ up\ to\ \$1000|lindy\ credit\ benefits\ worth\ up\ to\ \$1000|lindy\ credit\ benefit\ worth\ up\ to\ 500\ dollars|lindy\ credit\ benefits\ worth\ up\ to\ 500\ dollars|lindy\ credit\ benefit\ on\ offer\ now|lindy\ credit\ benefits\ on\ offer\ now|lindy\ credit\ benefit\ after\ three\ months|lindy\ credit\ benefits\ after\ three\ months|lindy\ credit\ benefit\ after\ 6\ months|lindy\ credit\ benefits\ after\ 6\ months|lindy\ credit\ benefit\ after\ one\ year|lindy\ credit\ benefits\ after\ one\ year|lindy\ credit\ benefit\ after\ 1\ year|lindy\ credit\ benefits\ after\ 1\ year|lindy\ credit\ benefit\ after\ 12\ months|lindy\ credit\ benefits\ after\ 12\ months|lindy\ credit\ benefit\ from\ day\ 1|lindy\ credit\ benefits\ from\ day\ 1|lindy\ credit\ benefit\ starting\ day\ one|lindy\ credit\ benefits\ starting\ day\ one|lindy\ credit\ benefit\ after\ 90\ days\ of\ employment|lindy\ credit\ benefits\ after\ 90\ days\ of\ employment|lindy\ credit\ benefit\ provided\ to\ all\ team\ members|lindy\ credit\ benefits\ provided\ to\ all\ team\ members|lindy\ credit\ benefits\ for\ all\ team\ members|a\ lindy\ credit\ benefit\ worth\ \$500|the\ lindy\ credit\ benefit\ worth\ \$500|a\ lindy\ credit\ benefits\ on\ offer|the\ lindy\ credit\ benefits\ on\ offer|a\ lindy\ credit\ benefit\ on\ offer\ now|the\ lindy\ credit\ benefit\ on\ offer\ now|plus\ a\ lindy\ credit\ benefit\ program|also\ a\ lindy\ credit\ benefit\ program|lindy\ credit\ benefit\ program\ on\ offer|lindy\ credit\ benefits\ program\ on\ offer|lindy\ credit\ benefit\ perk\ on\ offer|lindy\ credit\ benefits\ perk\ on\ offer|lindy\ credit\ benefit\ etc|lindy\ credit\ benefits\ etc|lindy\ credit\ benefit\ etc\.|lindy\ credit\ benefits\ etc\.|lindy\ credit\ benefit\ provided!|lindy\ credit\ benefits\ provided!|lindy\ credit\ benefit\ as\ standard|lindy\ credit\ benefits\ as\ standard|lindy\ credit\ benefit\ included\ now|lindy\ credit\ benefits\ included\ now|lindy\ credit\ benefit\ included\ daily|lindy\ credit\ benefits\ included\ daily|lindy\ credit\ benefit\ included\ weekly|lindy\ credit\ benefits\ included\ weekly|lindy\ credit\ benefit\ included\ monthly|lindy\ credit\ benefits\ included\ monthly|lindy\ credit\ benefit\ included\ today|lindy\ credit\ benefits\ included\ today|lindy\ credit\ benefit\ provided\ now|lindy\ credit\ benefits\ provided\ now|lindy\ credit\ benefit\ provided\ daily|lindy\ credit\ benefits\ provided\ daily|lindy\ credit\ benefit\ provided\ today|lindy\ credit\ benefits\ provided\ today|a\ lindy\ credit\ benefit!|a\ lindy\ credit\ benefits!|the\ lindy\ credit\ benefit!|a\ lindy\ credit\ benefit\ included\ now|the\ lindy\ credit\ benefit\ included\ now|a\ lindy\ credit\ benefit\ etc|the\ lindy\ credit\ benefit\ etc|lindy\-credit\-benefit\ etc|lindy\-credit\-benefits\ etc|lindy\-credit\-benefit\ included\ now|lindy\-credit\-benefits\ included\ now|lindy\ credit\ benefit\ upon\ hire|lindy\ credit\ benefits\ upon\ hire|lindy\ credit\ benefit\ on\ hire|lindy\ credit\ benefits\ on\ hire|lindy\ credit\ benefit\ at\ hire|lindy\ credit\ benefits\ at\ hire|lindy\ credit\ benefit\ upon\ hiring|lindy\ credit\ benefits\ upon\ hiring|lindy\ credit\ benefit\ when\ hired|lindy\ credit\ benefits\ when\ hired|lindy\ credit\ benefit\ after\ hiring|lindy\ credit\ benefits\ after\ hiring|lindy\ credit\ benefit\ upon\ starting|lindy\ credit\ benefits\ upon\ starting|lindy\ credit\ benefit\ on\ starting|lindy\ credit\ benefits\ on\ starting|lindy\ credit\ benefit\ upon\ joining\ us|lindy\ credit\ benefits\ upon\ joining\ us|lindy\ credit\ benefit\ upon\ employment|lindy\ credit\ benefits\ upon\ employment|lindy\ credit\ benefit\ on\ employment|lindy\ credit\ benefits\ on\ employment|lindy\ credit\ benefit\ from\ hire|lindy\ credit\ benefits\ from\ hire|lindy\ credit\ benefit\ upon\ onboarding|lindy\ credit\ benefits\ upon\ onboarding|lindy\ credit\ benefit\ after\ onboarding|lindy\ credit\ benefits\ after\ onboarding|lindy\ credit\ benefit\ upon\ acceptance|lindy\ credit\ benefits\ upon\ acceptance|lindy\ credit\ benefit\ on\ acceptance|lindy\ credit\ benefits\ on\ acceptance|a\ lindy\ credit\ benefit\ upon\ hire|the\ lindy\ credit\ benefit\ upon\ hire|lindy\-credit\-benefit\ upon\ hire|lindy\-credit\-benefits\ upon\ hire|lindy\ credit\ benefit\ effective\ immediately|lindy\ credit\ benefits\ effective\ immediately|lindy\ credit\ benefit\ effective\ on\ hire|lindy\ credit\ benefits\ effective\ on\ hire|lindy\ credit\ benefit\ effective\ upon\ hire|lindy\ credit\ benefits\ effective\ upon\ hire|lindy\ credit\ benefit\ starting\ immediately|lindy\ credit\ benefits\ starting\ immediately|lindy\ credit\ benefit\ available\ immediately|lindy\ credit\ benefits\ available\ immediately|lindy\ credit\ benefit\ from\ the\ start|lindy\ credit\ benefits\ from\ the\ start|lindy\ credit\ benefit\ right\ away|lindy\ credit\ benefits\ right\ away|lindy\ credit\ benefit\ on\ day\ one|lindy\ credit\ benefits\ on\ day\ one|lindy\ credit\ benefit\ from\ your\ first\ day|lindy\ credit\ benefits\ from\ your\ first\ day|lindy\ credit\ benefit\ on\ your\ first\ day|lindy\ credit\ benefits\ on\ your\ first\ day|lindy\ credit\ benefit\ from\ your\ start\ date|lindy\ credit\ benefits\ from\ your\ start\ date|lindy\ credit\ benefit\ on\ your\ start\ date|lindy\ credit\ benefits\ on\ your\ start\ date|lindy\ credit\ benefit\ upon\ your\ start\ date|lindy\ credit\ benefits\ upon\ your\ start\ date|lindy\ credit\ benefit\ effective\ day\ one|lindy\ credit\ benefits\ effective\ day\ one|lindy\ credit\ benefit\ starting\ day\ 1|lindy\ credit\ benefits\ starting\ day\ 1|lindy\ credit\ benefit\ from\ the\ first\ day|lindy\ credit\ benefits\ from\ the\ first\ day|a\ lindy\ credit\ benefit\ effective\ immediately|the\ lindy\ credit\ benefit\ effective\ immediately|lindy\-credit\-benefit\ effective\ immediately|lindy\-credit\-benefits\ effective\ immediately|lindy\ credit\ benefit\ on\ request|lindy\ credit\ benefits\ on\ request|lindy\ credit\ benefit\ upon\ request|lindy\ credit\ benefits\ upon\ request|lindy\ credit\ benefit\ by\ request|lindy\ credit\ benefits\ by\ request|lindy\ credit\ benefit\ available\ on\ request|lindy\ credit\ benefits\ available\ on\ request|lindy\ credit\ benefit\ available\ upon\ request|lindy\ credit\ benefits\ available\ upon\ request|lindy\ credit\ benefit\ on\ demand|lindy\ credit\ benefits\ on\ demand|lindy\ credit\ benefit\ upon\ demand|lindy\ credit\ benefits\ upon\ demand|lindy\ credit\ benefit\ by\ demand|lindy\ credit\ benefits\ by\ demand|lindy\ credit\ benefit\ available\ on\ demand|lindy\ credit\ benefits\ available\ on\ demand|lindy\ credit\ benefit\ when\ requested|lindy\ credit\ benefits\ when\ requested|lindy\ credit\ benefit\ if\ requested|lindy\ credit\ benefits\ if\ requested|lindy\ credit\ benefit\ as\ requested|lindy\ credit\ benefits\ as\ requested|lindy\ credit\ benefit\ on\ application|lindy\ credit\ benefits\ on\ application|lindy\ credit\ benefit\ upon\ application|lindy\ credit\ benefits\ upon\ application|lindy\ credit\ benefit\ by\ application|lindy\ credit\ benefits\ by\ application|lindy\ credit\ benefit\ when\ you\ apply|lindy\ credit\ benefits\ when\ you\ apply|a\ lindy\ credit\ benefit\ on\ request|the\ lindy\ credit\ benefit\ on\ request|lindy\-credit\-benefit\ on\ request|lindy\-credit\-benefits\ on\ request|lindy\ credit\ benefit\ tax\-free|lindy\ credit\ benefits\ tax\-free|lindy\ credit\ benefit\ tax\ free|lindy\ credit\ benefits\ tax\ free|lindy\ credit\ benefit\ pre\-tax|lindy\ credit\ benefits\ pre\-tax|lindy\ credit\ benefit\ post\-tax|lindy\ credit\ benefits\ post\-tax|lindy\ credit\ benefit\ after\ tax|lindy\ credit\ benefits\ after\ tax|lindy\ credit\ benefit\ before\ tax|lindy\ credit\ benefits\ before\ tax|lindy\ credit\ benefit\ tax\ exempt|lindy\ credit\ benefits\ tax\ exempt|lindy\ credit\ benefit\ tax\-exempt|lindy\ credit\ benefits\ tax\-exempt|lindy\ credit\ benefit\ grossed\ up|lindy\ credit\ benefits\ grossed\ up|lindy\ credit\ benefit\ net\ of\ tax|lindy\ credit\ benefits\ net\ of\ tax|lindy\ credit\ benefit\ tax\ advantaged|lindy\ credit\ benefits\ tax\ advantaged|lindy\ credit\ benefit\ tax\-advantaged|lindy\ credit\ benefits\ tax\-advantaged|lindy\ credit\ benefit\ with\ tax\ relief|lindy\ credit\ benefits\ with\ tax\ relief|lindy\ credit\ benefit\ including\ tax\ relief|lindy\ credit\ benefits\ including\ tax\ relief|lindy\ credit\ benefit\ tax\ deductible|lindy\ credit\ benefits\ tax\ deductible|lindy\ credit\ benefit\ tax\-deductible|lindy\ credit\ benefits\ tax\-deductible|a\ lindy\ credit\ benefit\ tax\-free|the\ lindy\ credit\ benefit\ tax\-free|lindy\-credit\-benefit\ tax\-free|lindy\-credit\-benefits\ tax\-free|lindy\ credit\ benefit\ paid\ in\ cash|lindy\ credit\ benefits\ paid\ in\ cash|lindy\ credit\ benefit\ paid\ by\ card|lindy\ credit\ benefits\ paid\ by\ card|lindy\ credit\ benefit\ paid\ via\ payroll|lindy\ credit\ benefits\ paid\ via\ payroll|lindy\ credit\ benefit\ in\ cash|lindy\ credit\ benefits\ in\ cash|lindy\ credit\ benefit\ by\ cheque|lindy\ credit\ benefits\ by\ cheque|lindy\ credit\ benefit\ by\ check|lindy\ credit\ benefits\ by\ check|lindy\ credit\ benefit\ via\ bank\ transfer|lindy\ credit\ benefits\ via\ bank\ transfer|lindy\ credit\ benefit\ by\ bank\ transfer|lindy\ credit\ benefits\ by\ bank\ transfer|lindy\ credit\ benefit\ direct\ deposit|lindy\ credit\ benefits\ direct\ deposit|lindy\ credit\ benefit\ in\ advance|lindy\ credit\ benefits\ in\ advance|lindy\ credit\ benefit\ in\ arrears|lindy\ credit\ benefits\ in\ arrears|lindy\ credit\ benefit\ upfront|lindy\ credit\ benefits\ upfront|lindy\ credit\ benefit\ on\ payday|lindy\ credit\ benefits\ on\ payday|lindy\ credit\ benefit\ paid\ monthly|lindy\ credit\ benefits\ paid\ monthly|lindy\ credit\ benefit\ paid\ weekly|lindy\ credit\ benefits\ paid\ weekly|lindy\ credit\ benefit\ paid\ annually|lindy\ credit\ benefits\ paid\ annually|a\ lindy\ credit\ benefit\ paid\ in\ cash|the\ lindy\ credit\ benefit\ paid\ in\ cash|lindy\-credit\-benefit\ paid\ in\ cash|lindy\-credit\-benefits\ paid\ in\ cash|lindy\ credit\ benefit;\ paid|lindy\ credit\ benefits;\ paid|lindy\ credit\ benefit;\ funded|lindy\ credit\ benefits;\ funded|\$36\ lindy\ credit\ benefit|\$36\ lindy\ credit\ benefits|\$56\ lindy\ credit\ benefit|\$56\ lindy\ credit\ benefits|\$76\ lindy\ credit\ benefit|\$76\ lindy\ credit\ benefits|\$96\ lindy\ credit\ benefit|\$96\ lindy\ credit\ benefits|\$160\ lindy\ credit\ benefit|\$160\ lindy\ credit\ benefits|\$215\ lindy\ credit\ benefit|\$215\ lindy\ credit\ benefits|lindy\ credit\ benefit\ vouchers\ paid|lindy\ credit\ benefit\ credits\ paid|lindy\ credit\ benefit\ tickets\ paid|lindy\ credit\ benefit\ passes\ paid|lindy\ credit\ benefit\ allowances\ paid|lindy\ credit\ benefit\ \(paid\)|lindy\ credit\ benefits\ \(paid\)|lindy\ credit\ benefit\ \(funded\)|lindy\ credit\ benefits\ \(funded\)|lindy\ credit\ benefit\ \$570|lindy\ credit\ benefits\ \$570|lindy\ credit\ benefit\ of\ up\ to\ \$570|lindy\ credit\ benefit\ worth\ \$570|lindy\ credit\ benefit\ every\ afternoon|lindy\ credit\ benefit\ every\ night|lindy\ credit\ benefit\ worth\ 88\ dollars|lindy\ credit\ benefit\ worth\ 108\ dollars|lindy\ credit\ benefit\ on\ top\ of\ stipend|lindy\ credit\ benefit\ after\ fifteen\ months|lindy\ credit\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
