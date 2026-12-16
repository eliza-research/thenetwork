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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ program|lyrical\ allowance\ provided\ benefit|lyrical\ allowance\ allowance\ benefit|lyrical\ allowance\ stipend\ benefit|lyrical\ allowance\ coverage\ benefit|lyrical\ allowance\ perk\ benefit\ program|lyrical\ allowance\ access\ benefit\ program|lyrical\ allowance\ benefit\ provided|employee\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ included|lyrical\ allowance\ benefit\ package|includes\ lyrical\ allowance\ benefit|free\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\-program|lyrical\-allowance\ benefit\-program|lyrical\ allowance\ benefit\ plan|lyrical\ allowance\ benefit\ offered|lyrical\ allowance\ benefits\ program|lyrical\ allowance\-benefit|lyrical\-allowance\ benefit|lyrical\-allowance\-benefit|lyrical\ allowance\-benefit\ program|lyrical\ allowance\ benefits\ package|employee\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefits\ included|lyrical\-allowance\ benefits|lyrical\ allowance\ benefits\ plan|lyrical\ allowance\ benefits\ offered|includes\ lyrical\ allowance\ benefits|free\ lyrical\ allowance\ benefits|a\ lyrical\ allowance\ benefit|the\ lyrical\ allowance\ benefit|\(lyrical\ allowance\ benefit\)|lyrical\ allowance\ benefit\?|lyrical\ allowance\ benefit:|lyrical–allowance\ benefit|a\ lyrical\ allowance\ benefits|the\ lyrical\ allowance\ benefits|free\ lyrical\ allowance\ benefits\ program|free\ lyrical\ allowance\ benefit\ program|lyrical\ allowance\ benefit\ available|lyrical\ allowance\ benefits\ available|our\ lyrical\ allowance\ benefit|with\ lyrical\ allowance\ benefit|lyrical\ allowance–benefit|lyrical\ allowance\ benefit\ for\ employees|lyrical\ allowance\ benefits\ for\ employees|lyrical\ allowance\ benefit\ for\ staff|lyrical\ allowance\ benefits\ for\ staff|lyrical\ allowance\ benefit\ for\ all\ staff|lyrical\ allowance\ benefits\ for\ all\ staff|lyrical—allowance\ benefit|lyrical\ allowance—benefit|lyrical—allowance\ benefits|lyrical\ allowance—benefits|lyrical–allowance\ benefits|lyrical\ allowance–benefits|lyrical\ allowance\-benefits|lyrical\-allowance\-benefits|lyrical\ allowance\-benefits\ program|lyrical\-allowance\ benefits\ program|lyrical\ allowance\ benefit\ for\ all\ employees|lyrical\ allowance\ benefits\ for\ all\ employees|lyrical\-allowance\ benefit\ program|lyrical\-allowance\ benefit\ plan|lyrical\-allowance\ benefits\ plan|lyrical\ allowance\ benefit\ programs|lyrical\ allowance\ benefits\ programs|lyrical\ allowance\ benefits\-program|lyrical–allowance\ benefit\ program|lyrical—allowance\ benefit\ program|a\ lyrical\ allowance\ benefit\ program|the\ lyrical\ allowance\ benefit\ program|a\ lyrical\ allowance\ benefits\ program|lyrical–allowance–benefit|lyrical–allowance–benefits|lyrical—allowance—benefit|lyrical\ allowance\ benefit\ for\ team|lyrical\ allowance\ benefits\ for\ team|lyrical\ allowance\ benefit\ for\ the\ team|lyrical\ allowance\ benefits\ for\ the\ team|including\ lyrical\ allowance\ benefit|including\ lyrical\ allowance\ benefits|includes\ a\ lyrical\ allowance\ benefit|includes\ the\ lyrical\ allowance\ benefit|including\ a\ lyrical\ allowance\ benefit|including\ the\ lyrical\ allowance\ benefit|your\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ packages|lyrical\ allowance\ benefit\ plans|lyrical\ allowance\ benefits\ packages|lyrical\ allowance\ benefits\ plans|lyrical\ allowance\ benefit\ for\ everyone|lyrical\ allowance\ benefits\ for\ everyone|lyrical\ allowance\ benefit\ for\ members|lyrical\ allowance\ benefit\ for\ workers|lyrical—allowance—benefits|lyrical\ allowance\ benefit\ for\ colleagues|lyrical\ allowance\ benefit\ for\ teammates|lyrical\ allowance\ benefits\ for\ teammates|lyrical\ allowance\ benefits\ for\ workers|lyrical\ allowance\ benefit\ for\ personnel|lyrical\ allowance\ benefits\ for\ personnel|lyrical\ allowance\ benefit\ program\ for\ employees|lyrical\ allowance\ benefits\ program\ for\ employees|lyrical\ allowance\ benefit\ plan\ for\ staff|lyrical\ allowance\ benefits\ plan\ for\ staff|lyrical\ allowance\ benefit\ program\ for\ staff|lyrical\ allowance\ benefit\ plan\ for\ employees|lyrical\ allowance\ benefits\ program\ for\ staff|lyrical\ allowance\ benefits\ plan\ for\ employees|lyrical\ allowance\ benefit\ for\ our\ staff|lyrical\ allowance\ benefits\ for\ our\ staff|lyrical\ allowance\ benefit\ for\ our\ team|lyrical\ allowance\ benefits\ for\ our\ team|lyrical\ allowance\ benefit\ for\ our\ employees|employee\ lyrical\ allowance\ benefit\ program|employee\ lyrical\ allowance\ benefits\ program|employee\ lyrical\ allowance\ benefit\ plan|employees\ lyrical\ allowance\ benefit\ program|staff\ lyrical\ allowance\ benefit\ program|monthly\ lyrical\ allowance\ benefit|monthly\ lyrical\ allowance\ benefits|monthly\ lyrical\ allowance\ benefit\ program|monthly\ lyrical\ allowance\ benefits\ program|monthly\ lyrical\ allowance\ benefit\ plan|monthly\ lyrical\ allowance\ benefits\ plan|free\ lyrical\ allowance\ benefit\ plan|free\ lyrical\ allowance\ benefits\ plan|lyrical\ allowance\ benefit\ plan\ provided|lyrical\ allowance\ benefits\ plan\ provided|lyrical\ allowance\ benefit\ program\ provided|lyrical\ allowance\ benefit\ package\ provided|our\ lyrical\ allowance\ benefits|lyrical\-allowance\ benefit\ for\ staff|lyrical\-allowance\ benefits\ for\ staff|lyrical\-allowance\ benefit\ for\ employees|lyrical\-allowance\ benefit\ for\ team|lyrical\-allowance\ benefit\ for\ all\ employees|lyrical\-allowance\ benefit\ for\ all\ staff|lyrical\ allowance\ benefit\ for\ contractors|lyrical\ allowance\ benefits\ for\ contractors|lyrical\ allowance\ benefit\ scheme|lyrical\ allowance\ benefits\ scheme|a\ lyrical\-allowance\-benefit|a\ lyrical\-allowance\ benefit|a\ lyrical\ allowance\-benefit|the\ lyrical\-allowance\-benefit|the\ lyrical\-allowance\ benefits|the\ lyrical\ allowance\-benefits|the\ lyrical\-allowance\-benefits|lyrical\-allowance\ benefits\ programs|lyrical\-allowance\-benefits\ programs|lyrical\ allowance\-benefits\ programs|annual\ lyrical\ allowance\ benefit|annual\ lyrical\ allowance\ benefits|annual\ lyrical\ allowance\ benefit\ program|annual\ lyrical\ allowance\ benefit\ plan|lyrical\ allowance\ benefit\ for\ interns|lyrical\ allowance\ benefits\ for\ interns|lyrical\ allowance\ benefit\ program\ for\ interns|generous\ lyrical\ allowance\ benefit|generous\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ for\ you|lyrical\ allowance\ benefits\ for\ you|with\ a\ lyrical\ allowance\ benefit|with\ a\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ program\ for\ team|lyrical\ allowance\ benefits\ program\ for\ team|lyrical\ allowance\ benefit\ plan\ for\ team|lyrical\ allowance\ benefits\ plan\ for\ team|lyrical\ allowance\ benefit\ program\ for\ the\ team|lyrical\ allowance\ benefit\ plan\ for\ the\ team|lyrical\ allowance\ benefit\ program\ for\ our\ team|lyrical\ allowance\ benefit\ plan\ for\ our\ team|lyrical\ allowance\ benefit\ package\ for\ team|lyrical\ allowance\ benefits\ package\ for\ team|lyrical\ allowance\ benefit\ programs\ for\ team|lyrical\ allowance\ benefit\ plans\ for\ team|lyrical\ allowance\ benefit\ for\ new\ hires|lyrical\ allowance\ benefits\ for\ new\ hires|lyrical\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ lyrical\ allowance\ benefit|quarterly\ lyrical\ allowance\ benefits|quarterly\ lyrical\ allowance\ benefit\ program|quarterly\ lyrical\ allowance\ benefit\ plan|lyrical\ allowances\ benefit|lyrical\ allowances\ benefits|lyrical\ allowance\ benefit\ monthly|lyrical\ allowance\ benefits\ monthly|wellness\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\.\.\.|lyrical\ allowance\ benefit\ program\ for\ all\ employees|lyrical\ allowance\ benefit\ plan\ for\ all\ staff|lyrical\ allowance\ benefit\ package\ for\ employees|lyrical\ allowance\ benefit\ program\ for\ contractors|lyrical\ allowance\ benefit\ scheme\ for\ employees|lyrical\ allowance\ benefit\ for\ all\ team\ members|lyrical\ allowance\ benefit\ available\ for\ employees|lyrical\ allowance\ benefit\ included\ for\ staff|lyrical\ allowance\ benefit\ stipend|lyrical\ allowance\ benefit\ of\ \$100|lyrical\ allowance\ benefits\ program\ for\ all\ employees|lyrical\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ lyrical\ allowance\ benefit|free\ monthly\ lyrical\ allowance\ benefits|monthly\ free\ lyrical\ allowance\ benefit|free\ weekly\ lyrical\ allowance\ benefit|free\ annual\ lyrical\ allowance\ benefit|free\ quarterly\ lyrical\ allowance\ benefit|weekly\ lyrical\ allowance\ benefit|weekly\ lyrical\ allowance\ benefits|daily\ lyrical\ allowance\ benefit|daily\ lyrical\ allowance\ benefits|generous\ lyrical\ allowance\ benefit\ program|generous\ lyrical\ allowance\ benefits\ program|generous\ lyrical\ allowance\ benefit\ plan|generous\ lyrical\ allowance\ benefit\ package|monthly\ lyrical\ allowance\ benefit\ package|monthly\ lyrical\ allowance\ benefits\ package|annual\ lyrical\ allowance\ benefit\ package|quarterly\ lyrical\ allowance\ benefit\ package|weekly\ lyrical\ allowance\ benefit\ package|monthly\ lyrical\ allowance\ stipend\ benefit|lyrical\ allowance\ benefit\ entitlement|lyrical\ allowance\ benefits\ entitlement|lyrical\ allowance\ benefit\ offer|lyrical\ allowance\ benefits\ offer|lyrical\ allowance\ benefit\ perk|lyrical\ allowance\ benefits\ perk|lyrical\ allowance\ benefit\ available\ for\ staff|lyrical\ allowance\ benefit\ \(included\)|lyrical\ allowance\ benefits\ \(included\)|free\ lyrical\ allowance\ benefit\ for\ staff|free\ lyrical\ allowance\ benefits\ for\ staff|free\ lyrical\ allowance\ benefit\ for\ employees|free\ lyrical\ allowance\ benefits\ for\ employees|free\ lyrical\ allowance\ benefit\ for\ team|free\ lyrical\ allowance\ benefit\ for\ all\ staff|free\ lyrical\ allowance\ benefit\ for\ our\ staff|free\ lyrical\ allowance\ benefit\ for\ our\ team|our\ lyrical\ allowance\ benefit\ program|our\ lyrical\ allowance\ benefits\ program|our\ lyrical\ allowance\ benefit\ plan|our\ lyrical\ allowance\ benefits\ plan|our\ lyrical\ allowance\ benefit\ package|our\ lyrical\ allowance\ benefits\ package|your\ lyrical\ allowance\ benefit\ program|your\ lyrical\ allowance\ benefit\ plan|lyrical\ allowance\ benefit\ for\ remote\ staff|lyrical\ allowance\ benefits\ for\ remote\ staff|lyrical\ allowance\ benefit\ for\ remote\ employees|lyrical\ allowance\ benefits\ for\ remote\ employees|lyrical\ allowance\ benefit\ for\ remote\ team|lyrical\ allowance\ benefit\ for\ remote\ workers|lyrical\ allowance\ benefit\ for\ remote\ team\ members|remote\ lyrical\ allowance\ benefit|remote\ lyrical\ allowance\ benefits|remote\ lyrical\ allowance\ benefit\ program|lyrical\ allowance\ benefit\ for\ hybrid\ staff|lyrical\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ for\ on\-site\ staff|staff\ lyrical\ allowance\ benefit|staff\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ schemes|lyrical\ allowance\ benefits\ schemes|lyrical\ allowance\ benefit\ of\ \$50|lyrical\ allowance\ benefits\ of\ \$50|lyrical\ allowance\ benefit\ of\ \$25|lyrical\ allowance\ benefit\ of\ \$200|monthly\ free\ lyrical\ allowance\ benefits|free\ monthly\ lyrical\ allowance\ benefit\ program|with\ lyrical\ allowance\ benefits|with\ the\ lyrical\ allowance\ benefit|with\ the\ lyrical\ allowance\ benefits|our\ lyrical\ allowance\ benefit\ for\ staff|our\ lyrical\ allowance\ benefits\ for\ staff|our\ lyrical\ allowance\ benefit\ for\ employees|our\ lyrical\ allowance\ benefit\ for\ team|your\ lyrical\ allowance\ benefit\ for\ staff|lyrical\ allowance\ benefits\ provided|lyrical\ allowance\ benefit\ provided\ for\ staff|weekly\ lyrical\ allowance\ benefit\ program|weekly\ lyrical\ allowance\ benefits\ program|weekly\ lyrical\ allowance\ benefit\ plan|daily\ lyrical\ allowance\ benefit\ program|lyrical\ allowance\ benefit\ for\ part\-timers|lyrical\ allowance\ benefits\ for\ part\-timers|lyrical\ allowance\ benefit\ for\ part\-time\ staff|lyrical\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ lyrical\ allowance\ benefit|complimentary\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ for\ vendors|lyrical\ allowance\ benefits\ for\ vendors|lyrical\ allowance\ benefit\ onsite|lyrical\ allowance\ benefits\ onsite|lyrical\ allowance\ benefit\ on\-site|lyrical\ allowance\ benefit\ for\ seasonal\ staff|lyrical\ allowance\ benefits\ for\ seasonal\ staff|lyrical\ allowance\ benefit\ for\ temporary\ staff|lyrical\ allowance\ benefits\ for\ temporary\ staff|lyrical\ allowance\ benefit\ for\ contract\ staff|lyrical\ allowance\ benefits\ for\ contract\ staff|lyrical\ allowance\ benefits\ for\ on\-site\ staff|lyrical\ allowance\ benefits\ for\ on\-site\ employees|lyrical\ allowance\ benefits\ for\ hybrid\ staff|lyrical\ allowance\ benefits\ for\ hybrid\ employees|lyrical\ allowance\ benefit\ for\ hybrid\ team|lyrical\ allowance\ benefits\ for\ hybrid\ team|lyrical\ allowance\ benefits\ for\ remote\ workers|lyrical\ allowance\ benefit\ for\ on\-site\ team|lyrical\ allowance\ benefits\ for\ on\-site\ team|lyrical\ allowance\ benefit\ for\ on\-site\ workers|lyrical\ allowance\ benefits\ for\ on\-site\ workers|lyrical\ allowance\ benefit\ included\ for\ everyone|lyrical\ allowance\ benefits\ included\ for\ everyone|lyrical\ allowance\ benefit\ \(free\)|lyrical\ allowance\ benefits\ \(free\)|lyrical\ allowance\ benefit\ for\ seasonal\ employees|lyrical\ allowance\ benefit\ for\ temporary\ employees|seasonal\ lyrical\ allowance\ benefit|temporary\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ for\ seasonal\ workers|lyrical\ allowance\ benefits\ for\ seasonal\ workers|lyrical\ allowance\ benefit\ for\ contract\ workers|lyrical\ allowance\ benefits\ for\ contract\ workers|lyrical\ allowance\ benefit\ for\ hybrid\ workers|lyrical\ allowance\ benefits\ for\ hybrid\ workers|lyrical\ allowance\ benefit\ for\ all\ workers|lyrical\ allowance\ benefits\ for\ all\ workers|lyrical\ allowance\ benefit\ options|lyrical\ allowance\ benefits\ options|lyrical\ allowance\ benefit\ option|lyrical\ allowance\ benefit\ for\ volunteers|lyrical\ allowance\ benefits\ for\ volunteers|lyrical\ allowance\ benefits\?|lyrical\ allowance\ benefits:|lyrical\ allowance\ benefits\.|lyrical\ allowance\ benefits!|lyrical\ allowance\ benefits\)|lyrical\ allowance\ benefit\ included\ for\ all|employees\ lyrical\ allowance\ benefit|employees\ lyrical\ allowance\ benefits|a\ lyrical\ allowance\ benefit\ for\ employees|a\ lyrical\ allowance\ benefit\ for\ staff|the\ lyrical\ allowance\ benefit\ for\ employees|the\ lyrical\ allowance\ benefit\ for\ staff|lyrical\ allowance\ benefit\ for\ the\ whole\ team|lyrical\ allowance\ benefits\ for\ the\ whole\ team|lyrical\ allowance\ benefit\ for\ everybody|lyrical\ allowance\ benefits\ for\ everybody|paid\ lyrical\ allowance\ benefit|paid\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ reimbursement|lyrical\ allowance\ benefits\ reimbursement|lyrical\ allowance\ benefit\ for\ new\ staff|lyrical\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ lyrical\ allowance\ benefit|includes\ generous\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ for\ new\ employees|lyrical\ allowance\ benefits\ for\ new\ employees|lyrical\ allowance\ benefit\ for\ all|lyrical\ allowance\ benefits\ for\ all|lyrical\ allowance\ benefit\ for\ the\ staff|lyrical\ allowance\ benefits\ for\ the\ staff|lyrical\ allowance\ benefit\ for\ the\ employees|lyrical\ allowance\ benefits\ for\ the\ employees|lyrical\ allowance\ benefit\ for\ people|lyrical\ allowance\ benefits\ for\ people|lyrical\ allowance\ benefit\ for\ the\ office|lyrical\ allowance\ benefits\ for\ the\ office|offers\ lyrical\ allowance\ benefit|offers\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ at\ no\ cost|lyrical\ allowance\ benefits\ at\ no\ cost|lyrical\ allowance\ benefit\ annually|lyrical\ allowance\ benefits\ annually|lyrical\ allowance\ benefit\ yearly|lyrical\ allowance\ benefits\ yearly|lyrical\ allowance\ benefit\ for\ staff\ members|lyrical\ allowance\ benefits\ for\ staff\ members|lyrical\ allowance\ benefit\ of\ \$75|lyrical\ allowance\ benefit\ of\ \$150|lyrical\ allowance\ benefit\ of\ \$1000|yearly\ lyrical\ allowance\ benefit|yearly\ lyrical\ allowance\ benefits|we\ offer\ a\ lyrical\ allowance\ benefit|we\ offer\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ applies|lyrical\ allowance\ benefits\ apply|lyrical\ allowance\ benefit\ eligibility|lyrical\ allowance\ benefits\ eligibility|lyrical\ allowance\ benefit\ for\ freelancers|lyrical\ allowance\ benefits\ for\ freelancers|lyrical\ allowance\ benefit\ for\ gig\ workers|lyrical\ allowance\ benefit\ for\ shift\ workers|lyrical\ allowance\ benefit\ for\ night\ staff|lyrical\ allowance\ benefit\ for\ weekend\ staff|lyrical\ allowance\ benefit\ for\ hourly\ staff|lyrical\ allowance\ benefit\ for\ managers|lyrical\ allowance\ benefit\ for\ directors|lyrical\ allowance\ benefit\ for\ drivers|lyrical\ allowance\ benefit\ for\ nurses|lyrical\ allowance\ benefit\ for\ trainees|lyrical\ allowance\ benefit\ for\ part\-time\ workers|lyrical\ allowance\ benefits\ for\ part\-time\ workers|lyrical\ allowance\ benefit\ for\ full\-time\ workers|lyrical\ allowance\ benefits\ for\ full\-time\ workers|lyrical\ allowance\ benefit\ for\ our\ contractors|lyrical\ allowance\ benefits\ for\ our\ contractors|lyrical\ allowance\ benefit\ of\ \$250|lyrical\ allowance\ benefit\ of\ \$300|lyrical\ allowance\ benefit\ worth\ \$100|lyrical\ allowance\ benefit\ worth\ \$500|lyrical\ allowance\ benefit\ up\ to\ \$100|lyrical\ allowance\ benefits\ up\ to\ \$100|lyrical\ allowance\ benefit\ \(monthly\)|lyrical\ allowance\ benefits\ \(monthly\)|lyrical\ allowance\ benefit\ \(remote\)|lyrical\ allowance\ benefit\ \(for\ employees\)|lyrical\ allowance\ benefit\ subsidy|lyrical\ allowance\ benefit\ discount|lyrical\ allowance\ benefit\ voucher|subsidized\ lyrical\ allowance\ benefit|subsidized\ lyrical\ allowance\ benefits|company\ lyrical\ allowance\ benefit|company\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ –\ program|lyrical\ allowance\ benefit\ –\ included|lyrical\ allowance\ benefit!!|lyrical\ allowance\ benefits!!|lyrical\ allowance\ benefit!\?|lyrical\ allowance\ benefit\ for\ students|lyrical\ allowance\ benefits\ for\ students|lyrical\ allowance\ benefit\ for\ learners|lyrical\ allowance\ benefits\ for\ learners|lyrical\ allowance\ benefit\ for\ pupils|lyrical\ allowance\ benefit\ for\ teachers|lyrical\ allowance\ benefit\ for\ parents|lyrical\ allowance\ benefit\ for\ graduates|lyrical\ allowance\ benefit\ for\ alumni|lyrical\ allowance\ benefit\ for\ a\ student|student\ lyrical\ allowance\ benefit|student\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ credit|lyrical\ allowance\ benefits\ credit|lyrical\ allowance\ benefit\ credits|lyrical\ allowance\ benefit\ worth\ \$250|lyrical\ allowance\ benefits\ worth\ \$250|lyrical\ allowance\ benefit\ worth\ \$50|lyrical\ allowance\ benefit\ worth\ \$200|lyrical\ allowance\ benefit\ worth\ \$75|lyrical\ allowance\ benefit\ worth\ \$150|lyrical\ allowance\ benefit\ of\ \$500|lyrical\ allowance\ benefits\ of\ \$500|lyrical\ allowance\ benefit\ up\ to\ \$250|lyrical\ allowance\ benefits\ up\ to\ \$250|lyrical\ allowance\ benefit\ allowance|lyrical\ allowance\ benefits\ allowance|lyrical\ allowance\ benefit\ cashback|lyrical\ allowance\ benefit\ rebate|lyrical\ allowance\ benefit\ refund|lyrical\ allowance\ benefit\-programs|lyrical\ allowance\ benefits\-programs|lyrical\ allowance\ benefit\-plans|lyrical\ allowance\ benefit\-packages|lyrical\ allowance\ benefit–program|lyrical\ allowance\ benefit–programs|lyrical\ allowance\ benefit–plan|lyrical\ allowance\ benefit–plans|lyrical\ allowance\ benefit–package|lyrical\ allowance\ benefit–packages|lyrical\ allowance\ benefits–program|lyrical\ allowance\ benefits–programs|lyrical\ allowance\ benefit—program|lyrical\ allowance\ benefit—programs|lyrical\ allowance\ benefit—plan|lyrical\ allowance\ benefit—package|lyrical\ allowance\ benefit\ \(staff\)|lyrical\ allowance\ benefits\ \(staff\)|lyrical\ allowance\ benefit\ \(employees\)|lyrical\ allowance\ benefit\ \(team\)|lyrical\ allowance\ benefit\ \(all\ staff\)|lyrical\ allowance\ benefit\ \(everyone\)|lyrical\ allowance\ benefit\ \(for\ staff\)|no\ lyrical\ allowance\ benefit|no\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ policy|lyrical\ allowance\ benefits\ policy|lyrical\ allowance\ benefit\ policies|lyrical\ allowance\ benefits\ for\ colleagues|lyrical\ allowance\ benefits–plan|lyrical\ allowance\ benefits–plans|lyrical\ allowance\ benefits–package|lyrical\ allowance\ benefits–packages|lyrical\ allowance\ benefits—program|lyrical\ allowance\ benefits—programs|lyrical\ allowance\ benefits—plan|lyrical\ allowance\ benefits—plans|lyrical\ allowance\ benefits—package|lyrical\ allowance\ benefits—packages|lyrical\ allowance\ benefit—plans|lyrical\ allowance\ benefit—packages|lyrical\ allowance\ benefit\-perk|lyrical\ allowance\ benefit\-perks|lyrical\ allowance\ benefits\-perk|lyrical\ allowance\ benefit\-scheme|lyrical\ allowance\ benefit\-schemes|lyrical\ allowance\ benefit\-option|lyrical\ allowance\ benefit\-options|lyrical\ allowance\ benefit\-policy|lyrical\ allowance\ benefit\-policies|lyrical\ allowance\ benefit\-entitlement|lyrical\ allowance\ benefit\-reimbursement|lyrical\ allowance\ benefit\-stipend|lyrical\ allowance\ benefit\-allowance|a\ lyrical\ allowance\ benefit\ plan|a\ lyrical\ allowance\ benefit\ plans|a\ lyrical\ allowance\ benefit\ package|a\ lyrical\ allowance\ benefit\ packages|a\ lyrical\ allowance\ benefits\ plan|a\ lyrical\ allowance\ benefits\ package|a\ lyrical\ allowance\ benefit\ perk|a\ lyrical\ allowance\ benefit\ scheme|a\ lyrical\ allowance\ benefit\ policy|the\ lyrical\ allowance\ benefit\ plan|the\ lyrical\ allowance\ benefit\ package|the\ lyrical\ allowance\ benefits\ plan|the\ lyrical\ allowance\ benefits\ package|the\ lyrical\ allowance\ benefit\ perk|the\ lyrical\ allowance\ benefit\ scheme|lyrical\ allowance\ benefit\ today|lyrical\ allowance\ benefits\ today|lyrical\ allowance\ benefit\ now|lyrical\ allowance\ benefits\ now|lyrical\ allowance\ benefit\ plan\ today|lyrical\ allowance\ benefit\ program\ today|lyrical\ allowance\ benefit\ of\ \$400|lyrical\ allowance\ benefits\ of\ \$400|lyrical\ allowance\ benefit\ worth\ \$400|lyrical\ allowance\ benefits\ worth\ \$400|lyrical\ allowance\ benefit\ up\ to\ \$400|lyrical\ allowance\ benefits\ up\ to\ \$400|lyrical\ allowance\ benefit\ of\ \$600|lyrical\ allowance\ benefits\ of\ \$600|lyrical\ allowance\ benefit\ worth\ \$600|lyrical\ allowance\ benefits\ worth\ \$600|lyrical\ allowance\ benefit\ up\ to\ \$600|lyrical\ allowance\ benefits\ up\ to\ \$600|lyrical\ allowance\ benefit\ of\ \$800|lyrical\ allowance\ benefits\ of\ \$800|lyrical\ allowance\ benefit\ worth\ \$800|lyrical\ allowance\ benefits\ worth\ \$800|lyrical\ allowance\ benefit\ up\ to\ \$800|lyrical\ allowance\ benefits\ up\ to\ \$800|lyrical\ allowance\ benefit\ for\ dads|lyrical\ allowance\ benefits\ for\ dads|lyrical\ allowance\ benefit\ for\ fathers|lyrical\ allowance\ benefits\ for\ fathers|lyrical\ allowance\ benefits\ for\ parents|lyrical\ allowance\ benefit\ for\ crew|lyrical\ allowance\ benefits\ for\ crew|lyrical\ allowance\ benefit\ for\ aides|lyrical\ allowance\ benefits\ for\ aides|lyrical\ allowance\ benefit\ for\ temps|lyrical\ allowance\ benefits\ for\ temps|lyrical\ allowance\ benefit\ for\ helpers|lyrical\ allowance\ benefits\ for\ helpers|lyrical\ allowance\ benefit\ for\ apprentices|lyrical\ allowance\ benefits\ for\ apprentices|lyrical\ allowance\ benefit\ for\ applicants|lyrical\ allowance\ benefits\ for\ applicants|lyrical\ allowance\ benefit\ for\ candidates|lyrical\ allowance\ benefits\ for\ candidates|lyrical\ allowance\ benefit\ for\ executives|lyrical\ allowance\ benefits\ for\ executives|lyrical\ allowance\ benefit\ bonus|lyrical\ allowance\ benefits\ bonus|lyrical\ allowance\ benefit\ grant|lyrical\ allowance\ benefits\ grant|lyrical\ allowance\ benefit\ points|lyrical\ allowance\ benefits\ points|lyrical\ allowance\ benefit\ reward|lyrical\ allowance\ benefits\ reward|lyrical\ allowance\ benefit\ coverage|lyrical\ allowance\ benefits\ coverage|lyrical\ allowance\ benefit\ fund|lyrical\ allowance\ benefits\ fund|lyrical\ allowance\ benefit\ support|lyrical\ allowance\ benefits\ support|additional\ lyrical\ allowance\ benefit|additional\ lyrical\ allowance\ benefits|extra\ lyrical\ allowance\ benefit|extra\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ \$400|lyrical\ allowance\ benefits\ \$400|lyrical\ allowance\ benefit\ \$600|lyrical\ allowance\ benefits\ \$600|lyrical\ allowance\ benefit\ \$800|lyrical\ allowance\ benefits\ \$800|lyrical\ allowance\ benefit\ \$900|lyrical\ allowance\ benefits\ \$900|lyrical\ allowance\ benefit\ of\ \$900|lyrical\ allowance\ benefits\ of\ \$900|lyrical\ allowance\ benefit\ worth\ \$900|lyrical\ allowance\ benefits\ worth\ \$900|lyrical\ allowance\ benefit\ up\ to\ \$900|lyrical\ allowance\ benefits\ up\ to\ \$900|lyrical\ allowance\ benefit\ for\ moms|lyrical\ allowance\ benefits\ for\ moms|lyrical\ allowance\ benefit\ for\ mothers|lyrical\ allowance\ benefits\ for\ mothers|lyrical\ allowance\ benefit\ for\ kids|lyrical\ allowance\ benefits\ for\ kids|lyrical\ allowance\ benefit\ for\ children|lyrical\ allowance\ benefits\ for\ children|lyrical\ allowance\ benefit\ for\ seniors|lyrical\ allowance\ benefits\ for\ seniors|lyrical\ allowance\ benefit\ for\ retirees|lyrical\ allowance\ benefits\ for\ retirees|lyrical\ allowance\ benefit\ for\ veterans|lyrical\ allowance\ benefits\ for\ veterans|lyrical\ allowance\ benefit\ for\ spouses|lyrical\ allowance\ benefits\ for\ spouses|lyrical\ allowance\ benefit\ for\ partners|lyrical\ allowance\ benefits\ for\ partners|lyrical\ allowance\ benefit\ for\ families|lyrical\ allowance\ benefits\ for\ families|lyrical\ allowance\ benefit\ for\ dependents|lyrical\ allowance\ benefits\ for\ dependents|lyrical\ allowance\ benefit\ card|lyrical\ allowance\ benefits\ card|lyrical\ allowance\ benefit\ pass|lyrical\ allowance\ benefits\ pass|lyrical\ allowance\ benefit\ access|lyrical\ allowance\ benefits\ access|lyrical\ allowance\ benefit\ entry|lyrical\ allowance\ benefits\ entry|lyrical\ allowance\ benefit\ \$1000|lyrical\ allowance\ benefits\ \$1000|lyrical\ allowance\ benefit\ worth\ \$1000|lyrical\ allowance\ benefits\ worth\ \$1000|lyrical\ allowance\ benefit\ up\ to\ \$1000|lyrical\ allowance\ benefits\ up\ to\ \$1000|lyrical\ allowance\ benefit\ \$125|lyrical\ allowance\ benefits\ \$125|lyrical\ allowance\ benefit\ \$175|lyrical\ allowance\ benefits\ \$175|lyrical\ allowance\ benefit\ for\ grandparents|lyrical\ allowance\ benefits\ for\ grandparents|lyrical\ allowance\ benefit\ for\ toddlers|lyrical\ allowance\ benefits\ for\ toddlers|lyrical\ allowance\ benefit\ for\ infants|lyrical\ allowance\ benefits\ for\ infants|lyrical\ allowance\ benefit\ for\ babies|lyrical\ allowance\ benefits\ for\ babies|lyrical\ allowance\ benefit\ for\ teens|lyrical\ allowance\ benefits\ for\ teens|lyrical\ allowance\ benefit\ for\ teenagers|lyrical\ allowance\ benefits\ for\ teenagers|lyrical\ allowance\ benefit\ for\ adults|lyrical\ allowance\ benefits\ for\ adults|lyrical\ allowance\ benefit\ for\ women|lyrical\ allowance\ benefits\ for\ women|lyrical\ allowance\ benefit\ for\ men|lyrical\ allowance\ benefits\ for\ men|lyrical\ allowance\ benefit\ for\ girls|lyrical\ allowance\ benefits\ for\ girls|lyrical\ allowance\ benefit\ for\ boys|lyrical\ allowance\ benefits\ for\ boys|lyrical\ allowance\ benefit\ ticket|lyrical\ allowance\ benefits\ ticket|lyrical\ allowance\ benefits\ voucher|lyrical\ allowance\ benefit\ membership|lyrical\ allowance\ benefits\ membership|lyrical\ allowance\ benefit\ subscription|lyrical\ allowance\ benefits\ subscription|lyrical\ allowance\ benefit\ \$1500|lyrical\ allowance\ benefits\ \$1500|lyrical\ allowance\ benefit\ worth\ \$1500|lyrical\ allowance\ benefits\ worth\ \$1500|lyrical\ allowance\ benefit\ up\ to\ \$1500|lyrical\ allowance\ benefits\ up\ to\ \$1500|lyrical\ allowance\ benefit\ \$225|lyrical\ allowance\ benefits\ \$225|lyrical\ allowance\ benefit\ \$275|lyrical\ allowance\ benefits\ \$275|lyrical\ allowance\ benefit\ is\ included|lyrical\ allowance\ benefits\ are\ included|lyrical\ allowance\ benefit\ is\ provided|lyrical\ allowance\ benefits\ are\ provided|lyrical\ allowance\ benefit\ \-\ included|lyrical\ allowance\ benefits\ \-\ included|lyrical\ allowance\ benefit\ \-\ provided|lyrical\ allowance\ benefits\ \-\ provided|a\ monthly\ lyrical\ allowance\ benefit|a\ monthly\ lyrical\ allowance\ benefits|the\ monthly\ lyrical\ allowance\ benefit|lyrical\ allowance\ benefit\ per\ month|lyrical\ allowance\ benefits\ per\ month|lyrical\ allowance\ benefit\ per\ year|lyrical\ allowance\ benefits\ per\ year|lyrical\ allowance\ benefit\ \(worth\ \$100\)|lyrical\ allowance\ benefits\ \(worth\ \$100\)|lyrical\ allowance\ benefit\ \&\ more|lyrical\ allowance\ benefits\ \&\ more|lyrical\ allowance\ benefit\ from\ day\ one|lyrical\ allowance\ benefits\ from\ day\ one|lyrical\ allowance\ benefit\ for\ every\ employee|lyrical\ allowance\ benefits\ for\ every\ employee|lyrical\ allowance\ benefit\ for\ each\ employee|lyrical\ allowance\ benefits\ for\ each\ employee|lyrical\ allowance\ benefit\ for\ every\ worker|lyrical\ allowance\ benefits\ for\ every\ worker|lyrical\ allowance\ benefit\ for\ each\ worker|lyrical\ allowance\ benefits\ for\ each\ worker|lyrical\ allowance\ benefit\ for\ employee|lyrical\ allowance\ benefits\ for\ employee|lyrical\ allowance\ benefit\ for\ worker|lyrical\ allowance\ benefits\ for\ worker|lyrical\ allowance\ benefit\ for\ all\ the\ staff|lyrical\ allowance\ benefits\ for\ all\ the\ staff|lyrical\ allowance\ benefit\ for\ all\ the\ employees|lyrical\ allowance\ benefits\ for\ all\ the\ employees|lyrical\ allowance\ benefit\ perks|lyrical\ allowance\ benefits\ perks|lyrical\ allowance\ benefit\ weekly|lyrical\ allowance\ benefits\ weekly|lyrical\ allowance\ benefit\ \$700|lyrical\ allowance\ benefits\ \$700|lyrical\ allowance\ benefit\ \$500|lyrical\ allowance\ benefits\ \$500|lyrical\ allowance\ benefit\ worth\ \$950|lyrical\ allowance\ benefits\ worth\ \$950|lyrical\ allowance\ benefit\ worth\ \$700|lyrical\ allowance\ benefits\ worth\ \$700|lyrical\ allowance\ benefit\ up\ to\ \$700|lyrical\ allowance\ benefits\ up\ to\ \$700|lyrical\ allowance\ benefit\ for\ sons|lyrical\ allowance\ benefits\ for\ sons|lyrical\ allowance\ benefit\ for\ daughters|lyrical\ allowance\ benefits\ for\ daughters|lyrical\ allowance\ benefit\ for\ siblings|lyrical\ allowance\ benefits\ for\ siblings|lyrical\ allowance\ benefit\ for\ brothers|lyrical\ allowance\ benefits\ for\ brothers|lyrical\ allowance\ benefit\ for\ sisters|lyrical\ allowance\ benefits\ for\ sisters|lyrical\ allowance\ benefit\ for\ husbands|lyrical\ allowance\ benefits\ for\ husbands|lyrical\ allowance\ benefit\ for\ wives|lyrical\ allowance\ benefits\ for\ wives|lyrical\ allowance\ benefit\ for\ grandchildren|lyrical\ allowance\ benefits\ for\ grandchildren|lyrical\ allowance\ benefit\ for\ nieces|lyrical\ allowance\ benefits\ for\ nieces|lyrical\ allowance\ benefit\ for\ nephews|lyrical\ allowance\ benefits\ for\ nephews|lyrical\ allowance\ benefit\ for\ uncles|lyrical\ allowance\ benefits\ for\ uncles|lyrical\ allowance\ benefit\ for\ aunts|lyrical\ allowance\ benefits\ for\ aunts|lyrical\ allowance\ benefit\ for\ cousins|lyrical\ allowance\ benefits\ for\ cousins|lyrical\ allowance\ benefit\ wallet|lyrical\ allowance\ benefits\ wallet|lyrical\ allowance\ benefit\ gift|lyrical\ allowance\ benefits\ gift|lyrical\ allowance\ benefit\ coupon|lyrical\ allowance\ benefits\ coupon|lyrical\ allowance\ benefit\ deal|lyrical\ allowance\ benefits\ deal|lyrical\ allowance\ benefit\ credit\ card|lyrical\ allowance\ benefits\ credit\ card|lyrical\ allowance\ benefit\ gift\ card|lyrical\ allowance\ benefits\ gift\ card|lyrical\ allowance\ benefit\ \$2000|lyrical\ allowance\ benefits\ \$2000|lyrical\ allowance\ benefit\ worth\ \$2000|lyrical\ allowance\ benefits\ worth\ \$2000|lyrical\ allowance\ benefit\ up\ to\ \$2000|lyrical\ allowance\ benefits\ up\ to\ \$2000|lyrical\ allowance\ benefit\ \$325|lyrical\ allowance\ benefits\ \$325|lyrical\ allowance\ benefit\ \$375|lyrical\ allowance\ benefits\ \$375|lyrical\ allowance\ benefit…|lyrical\ allowance\ benefits…|lyrical\ allowance\ benefit\ …|lyrical\ allowance\ benefits\ …|lyrical\ allowance\ benefit\-|lyrical\ allowance\ benefits\-|lyrical\ allowance\ benefit\ \-|lyrical\ allowance\ benefits\ \-|lyrical\ allowance\ benefit–|lyrical\ allowance\ benefits–|lyrical\ allowance\ benefit—|lyrical\ allowance\ benefits—|lyrical\ allowance\ benefit\ wallet\ for\ employees|lyrical\ allowance\ benefits\ wallet\ for\ employees|lyrical\ allowance\ benefit\ wallet\ for\ staff|lyrical\ allowance\ benefits\ wallet\ for\ staff|lyrical\ allowance\ benefit\ for\ in\-laws|lyrical\ allowance\ benefits\ for\ in\-laws|lyrical\ allowance\ benefit\ for\ stepchildren|lyrical\ allowance\ benefits\ for\ stepchildren|lyrical\ allowance\ benefit\ for\ stepkids|lyrical\ allowance\ benefits\ for\ stepkids|lyrical\ allowance\ benefit\ for\ foster\ children|lyrical\ allowance\ benefits\ for\ foster\ children|lyrical\ allowance\ benefit\ for\ adopted\ children|lyrical\ allowance\ benefits\ for\ adopted\ children|lyrical\ allowance\ benefit\ for\ godchildren|lyrical\ allowance\ benefits\ for\ godchildren|lyrical\ allowance\ benefit\ for\ grandsons|lyrical\ allowance\ benefits\ for\ grandsons|lyrical\ allowance\ benefit\ for\ granddaughters|lyrical\ allowance\ benefits\ for\ granddaughters|lyrical\ allowance\ benefit\ for\ great\-grandchildren|lyrical\ allowance\ benefits\ for\ great\-grandchildren|lyrical\ allowance\ benefit\ for\ parents\-in\-law|lyrical\ allowance\ benefits\ for\ parents\-in\-law|lyrical\ allowance\ benefit\ for\ mothers\-in\-law|lyrical\ allowance\ benefits\ for\ mothers\-in\-law|lyrical\ allowance\ benefit\ for\ fathers\-in\-law|lyrical\ allowance\ benefits\ for\ fathers\-in\-law|lyrical\ allowance\ benefit\ for\ sisters\-in\-law|lyrical\ allowance\ benefits\ for\ sisters\-in\-law|lyrical\ allowance\ benefit\ for\ brothers\-in\-law|lyrical\ allowance\ benefits\ for\ brothers\-in\-law|lyrical\ allowance\ benefit\ check|lyrical\ allowance\ benefits\ check|lyrical\ allowance\ benefit\ payout|lyrical\ allowance\ benefits\ payout|lyrical\ allowance\ benefit\ app|lyrical\ allowance\ benefits\ app|lyrical\ allowance\ benefit\ portal|lyrical\ allowance\ benefits\ portal|lyrical\ allowance\ benefit\ account|lyrical\ allowance\ benefits\ account|lyrical\ allowance\ benefit\ balance|lyrical\ allowance\ benefits\ balance|lyrical\ allowance\ benefit\ \$2500|lyrical\ allowance\ benefits\ \$2500|lyrical\ allowance\ benefit\ worth\ \$2500|lyrical\ allowance\ benefits\ worth\ \$2500|lyrical\ allowance\ benefit\ up\ to\ \$2500|lyrical\ allowance\ benefits\ up\ to\ \$2500|lyrical\ allowance\ benefit\ \$100|lyrical\ allowance\ benefits\ \$100|lyrical\ allowance\ benefit\ \$425|lyrical\ allowance\ benefits\ \$425|lyrical\ allowance\ benefit\ \$475|lyrical\ allowance\ benefits\ \$475|lyrical\ allowance\ benefit\ each\ month|lyrical\ allowance\ benefits\ each\ month|lyrical\ allowance\ benefit\ every\ month|lyrical\ allowance\ benefits\ every\ month|lyrical\ allowance\ benefit\ each\ year|lyrical\ allowance\ benefits\ each\ year|lyrical\ allowance\ benefit\ every\ year|lyrical\ allowance\ benefits\ every\ year|lyrical\ allowance\ benefit\ each\ week|lyrical\ allowance\ benefits\ each\ week|lyrical\ allowance\ benefit\ every\ week|lyrical\ allowance\ benefits\ every\ week|lyrical\ allowance\ benefit\ each\ day|lyrical\ allowance\ benefits\ each\ day|lyrical\ allowance\ benefit\ every\ day|lyrical\ allowance\ benefits\ every\ day|lyrical\ allowance\ benefit\ per\ week|lyrical\ allowance\ benefits\ per\ week|lyrical\ allowance\ benefit\ per\ day|lyrical\ allowance\ benefits\ per\ day|lyrical\ allowance\ benefit;|lyrical\ allowance\ benefits;|lyrical\ allowance\ benefit,|lyrical\ allowance\ benefits,|lyrical\ allowance\ benefit\ check\ for\ employees|lyrical\ allowance\ benefits\ check\ for\ employees|lyrical\ allowance\ benefit\ account\ for\ staff|lyrical\ allowance\ benefits\ account\ for\ staff|free\ lyrical\ allowance\ benefits\ for\ all\ staff|free\ lyrical\ allowance\ benefit\ for\ all\ employees|free\ lyrical\ allowance\ benefits\ for\ all\ employees|free\ lyrical\ allowance\ benefits\ for\ team|free\ lyrical\ allowance\ benefit\ for\ volunteers|free\ lyrical\ allowance\ benefits\ for\ volunteers|free\ lyrical\ allowance\ benefit\ for\ workers|free\ lyrical\ allowance\ benefits\ for\ workers|free\ lyrical\ allowance\ benefit\ for\ everyone|free\ lyrical\ allowance\ benefits\ for\ everyone|free\ lyrical\ allowance\ benefit\ for\ team\ members|free\ lyrical\ allowance\ benefits\ for\ team\ members|free\ lyrical\ allowance\ benefit\ for\ colleagues|free\ lyrical\ allowance\ benefits\ for\ colleagues|includes\ lyrical\ allowance\ benefit\ for\ staff|includes\ lyrical\ allowance\ benefits\ for\ staff|includes\ lyrical\ allowance\ benefit\ for\ employees|includes\ lyrical\ allowance\ benefits\ for\ employees|includes\ lyrical\ allowance\ benefit\ for\ all\ staff|includes\ lyrical\ allowance\ benefits\ for\ all\ staff|includes\ lyrical\ allowance\ benefit\ for\ all\ employees|includes\ lyrical\ allowance\ benefits\ for\ all\ employees|includes\ lyrical\ allowance\ benefit\ for\ team|includes\ lyrical\ allowance\ benefits\ for\ team|includes\ lyrical\ allowance\ benefit\ for\ volunteers|includes\ lyrical\ allowance\ benefits\ for\ volunteers|includes\ lyrical\ allowance\ benefit\ for\ workers|includes\ lyrical\ allowance\ benefits\ for\ workers|includes\ lyrical\ allowance\ benefit\ for\ everyone|includes\ lyrical\ allowance\ benefits\ for\ everyone|includes\ lyrical\ allowance\ benefit\ for\ team\ members|includes\ lyrical\ allowance\ benefits\ for\ team\ members|includes\ lyrical\ allowance\ benefit\ for\ colleagues|includes\ lyrical\ allowance\ benefits\ for\ colleagues|with\ lyrical\ allowance\ benefit\ for\ staff|with\ lyrical\ allowance\ benefits\ for\ staff|with\ lyrical\ allowance\ benefit\ for\ employees|with\ lyrical\ allowance\ benefits\ for\ employees|with\ lyrical\ allowance\ benefit\ for\ all\ staff|with\ lyrical\ allowance\ benefits\ for\ all\ staff|with\ lyrical\ allowance\ benefit\ for\ all\ employees|with\ lyrical\ allowance\ benefits\ for\ all\ employees|with\ lyrical\ allowance\ benefit\ for\ team|with\ lyrical\ allowance\ benefits\ for\ team|with\ lyrical\ allowance\ benefit\ for\ volunteers|with\ lyrical\ allowance\ benefits\ for\ volunteers|with\ lyrical\ allowance\ benefit\ for\ workers|with\ lyrical\ allowance\ benefits\ for\ workers|with\ lyrical\ allowance\ benefit\ for\ everyone|with\ lyrical\ allowance\ benefits\ for\ everyone|with\ lyrical\ allowance\ benefit\ for\ team\ members|with\ lyrical\ allowance\ benefits\ for\ team\ members|with\ lyrical\ allowance\ benefit\ for\ colleagues|with\ lyrical\ allowance\ benefits\ for\ colleagues|our\ lyrical\ allowance\ benefits\ for\ employees|our\ lyrical\ allowance\ benefit\ for\ all\ staff|our\ lyrical\ allowance\ benefits\ for\ all\ staff|our\ lyrical\ allowance\ benefit\ for\ all\ employees|our\ lyrical\ allowance\ benefits\ for\ all\ employees|our\ lyrical\ allowance\ benefits\ for\ team|our\ lyrical\ allowance\ benefit\ for\ volunteers|our\ lyrical\ allowance\ benefits\ for\ volunteers|our\ lyrical\ allowance\ benefit\ for\ workers|our\ lyrical\ allowance\ benefits\ for\ workers|our\ lyrical\ allowance\ benefit\ for\ everyone|our\ lyrical\ allowance\ benefits\ for\ everyone|our\ lyrical\ allowance\ benefit\ for\ team\ members|our\ lyrical\ allowance\ benefits\ for\ team\ members|our\ lyrical\ allowance\ benefit\ for\ colleagues|our\ lyrical\ allowance\ benefits\ for\ colleagues|your\ lyrical\ allowance\ benefits\ for\ staff|your\ lyrical\ allowance\ benefit\ for\ employees|your\ lyrical\ allowance\ benefits\ for\ employees|your\ lyrical\ allowance\ benefit\ for\ all\ staff|your\ lyrical\ allowance\ benefits\ for\ all\ staff|your\ lyrical\ allowance\ benefit\ for\ all\ employees|your\ lyrical\ allowance\ benefits\ for\ all\ employees|your\ lyrical\ allowance\ benefit\ for\ team|your\ lyrical\ allowance\ benefits\ for\ team|your\ lyrical\ allowance\ benefit\ for\ volunteers|your\ lyrical\ allowance\ benefits\ for\ volunteers|your\ lyrical\ allowance\ benefit\ for\ workers|your\ lyrical\ allowance\ benefits\ for\ workers|your\ lyrical\ allowance\ benefit\ for\ everyone|your\ lyrical\ allowance\ benefits\ for\ everyone|your\ lyrical\ allowance\ benefit\ for\ team\ members|your\ lyrical\ allowance\ benefits\ for\ team\ members|your\ lyrical\ allowance\ benefit\ for\ colleagues|your\ lyrical\ allowance\ benefits\ for\ colleagues|lyrical\ allowance\ benefit\ for\ widows|lyrical\ allowance\ benefits\ for\ widows|lyrical\ allowance\ benefit\ for\ widowers|lyrical\ allowance\ benefits\ for\ widowers|lyrical\ allowance\ benefit\ for\ orphans|lyrical\ allowance\ benefits\ for\ orphans|lyrical\ allowance\ benefit\ for\ foster\ parents|lyrical\ allowance\ benefits\ for\ foster\ parents|lyrical\ allowance\ benefit\ for\ single\ parents|lyrical\ allowance\ benefits\ for\ single\ parents|lyrical\ allowance\ benefit\ for\ new\ parents|lyrical\ allowance\ benefits\ for\ new\ parents|lyrical\ allowance\ benefit\ for\ expecting\ mothers|lyrical\ allowance\ benefits\ for\ expecting\ mothers|lyrical\ allowance\ benefit\ for\ pregnant\ women|lyrical\ allowance\ benefits\ for\ pregnant\ women|lyrical\ allowance\ benefit\ helpline|lyrical\ allowance\ benefits\ helpline|lyrical\ allowance\ benefit\ hotline|lyrical\ allowance\ benefits\ hotline|lyrical\ allowance\ benefit\ center|lyrical\ allowance\ benefits\ center|lyrical\ allowance\ benefit\ centre|lyrical\ allowance\ benefits\ centre|lyrical\ allowance\ benefit\ office|lyrical\ allowance\ benefits\ office|lyrical\ allowance\ benefit\ desk|lyrical\ allowance\ benefits\ desk|lyrical\ allowance\ benefit\ line|lyrical\ allowance\ benefits\ line|lyrical\ allowance\ benefit\ \$3000|lyrical\ allowance\ benefits\ \$3000|lyrical\ allowance\ benefit\ worth\ \$3000|lyrical\ allowance\ benefits\ worth\ \$3000|lyrical\ allowance\ benefit\ up\ to\ \$3000|lyrical\ allowance\ benefits\ up\ to\ \$3000|lyrical\ allowance\ benefit\ \$525|lyrical\ allowance\ benefits\ \$525|lyrical\ allowance\ benefit\ \$575|lyrical\ allowance\ benefits\ \$575|lyrical\ allowance\ benefit\ twice\ a\ month|lyrical\ allowance\ benefits\ twice\ a\ month|lyrical\ allowance\ benefit\ twice\ a\ year|lyrical\ allowance\ benefits\ twice\ a\ year|lyrical\ allowance\ benefit\ once\ a\ month|lyrical\ allowance\ benefits\ once\ a\ month|lyrical\ allowance\ benefit\ once\ a\ year|lyrical\ allowance\ benefits\ once\ a\ year|lyrical\ allowance\ benefit\.\.|lyrical\ allowance\ benefits\.\.|free\ lyrical\-allowance\ benefit|free\ lyrical\-allowance\ benefits|includes\ lyrical\-allowance\ benefit|includes\ lyrical\-allowance\ benefits|with\ lyrical\-allowance\ benefit|with\ lyrical\-allowance\ benefits|our\ lyrical\-allowance\ benefit|our\ lyrical\-allowance\ benefits|your\ lyrical\-allowance\ benefit|your\ lyrical\-allowance\ benefits|a\ lyrical\-allowance\ benefits|the\ lyrical\-allowance\ benefit|monthly\ lyrical\-allowance\ benefit|monthly\ lyrical\-allowance\ benefits|annual\ lyrical\-allowance\ benefit|annual\ lyrical\-allowance\ benefits|generous\ lyrical\-allowance\ benefit|generous\ lyrical\-allowance\ benefits|paid\ lyrical\-allowance\ benefit|paid\ lyrical\-allowance\ benefits|lyrical\-allowance\ benefits\ for\ employees|lyrical\-allowance\ benefits\ for\ all\ staff|lyrical\-allowance\ benefits\ for\ all\ employees|lyrical\-allowance\ benefits\ for\ team|lyrical\-allowance\ benefit\ for\ volunteers|lyrical\-allowance\ benefits\ for\ volunteers|lyrical\-allowance\ benefit\ for\ workers|lyrical\-allowance\ benefits\ for\ workers|lyrical\-allowance\ benefit\ for\ everyone|lyrical\-allowance\ benefits\ for\ everyone|lyrical\-allowance\ benefit\ for\ team\ members|lyrical\-allowance\ benefits\ for\ team\ members|lyrical\-allowance\ benefit\ for\ colleagues|lyrical\-allowance\ benefits\ for\ colleagues|lyrical\-allowance\ benefit\ for\ contractors|lyrical\-allowance\ benefits\ for\ contractors|lyrical\-allowance\ benefit\ for\ interns|lyrical\-allowance\ benefits\ for\ interns|lyrical\-allowance\ benefit\ package|lyrical\-allowance\ benefits\ package|lyrical\-allowance\ benefit\ scheme|lyrical\-allowance\ benefits\ scheme|lyrical\-allowance\ benefit\ policy|lyrical\-allowance\ benefits\ policy|lyrical\-allowance\ benefit\ perk|lyrical\-allowance\ benefits\ perk|lyrical\-allowance\ benefit\ options|lyrical\-allowance\ benefits\ options|lyrical\ allowance\ benefit\ \$3500|lyrical\ allowance\ benefits\ \$3500|lyrical\ allowance\ benefit\ worth\ \$3500|lyrical\ allowance\ benefits\ worth\ \$3500|lyrical\ allowance\ benefit\ up\ to\ \$3500|lyrical\ allowance\ benefits\ up\ to\ \$3500|lyrical\ allowance\ benefit\ \$625|lyrical\ allowance\ benefits\ \$625|lyrical\ allowance\ benefit\ \$675|lyrical\ allowance\ benefits\ \$675|lyrical\ allowance\ benefit\ for\ stepparents|lyrical\ allowance\ benefits\ for\ stepparents|lyrical\ allowance\ benefit\ for\ stepmothers|lyrical\ allowance\ benefits\ for\ stepmothers|lyrical\ allowance\ benefit\ for\ stepfathers|lyrical\ allowance\ benefits\ for\ stepfathers|lyrical\ allowance\ benefit\ for\ godparents|lyrical\ allowance\ benefits\ for\ godparents|lyrical\ allowance\ benefit\ for\ godmothers|lyrical\ allowance\ benefits\ for\ godmothers|lyrical\ allowance\ benefit\ for\ godfathers|lyrical\ allowance\ benefits\ for\ godfathers|lyrical\ allowance\ benefit\ for\ boyfriends|lyrical\ allowance\ benefits\ for\ boyfriends|lyrical\ allowance\ benefit\ for\ girlfriends|lyrical\ allowance\ benefits\ for\ girlfriends|lyrical\ allowance\ benefit\ marketplace|lyrical\ allowance\ benefits\ marketplace|lyrical\ allowance\ benefit\ store|lyrical\ allowance\ benefits\ store|lyrical\ allowance\ benefit\ shop|lyrical\ allowance\ benefits\ shop|lyrical\ allowance\ benefit\ catalog|lyrical\ allowance\ benefits\ catalog|lyrical\ allowance\ benefit\ catalogue|lyrical\ allowance\ benefits\ catalogue|lyrical\ allowance\ benefit\ directory|lyrical\ allowance\ benefits\ directory|lyrical\ allowance\ benefit\ guide|lyrical\ allowance\ benefits\ guide|lyrical\ allowance\ benefit\ handbook|lyrical\ allowance\ benefits\ handbook|lyrical\ allowance\ benefit\ every\ other\ month|lyrical\ allowance\ benefits\ every\ other\ month|lyrical\ allowance\ benefit\ every\ other\ year|lyrical\ allowance\ benefits\ every\ other\ year|lyrical\ allowance\ benefit\ every\ other\ week|lyrical\ allowance\ benefits\ every\ other\ week|lyrical\ allowance\ benefit\ twice\ weekly|lyrical\ allowance\ benefits\ twice\ weekly|lyrical\ allowance\ benefit\ twice\ monthly|lyrical\ allowance\ benefits\ twice\ monthly|lyrical\ allowance\ benefit\ twice\ yearly|lyrical\ allowance\ benefits\ twice\ yearly|lyrical\ allowance\ benefit\ once\ weekly|lyrical\ allowance\ benefits\ once\ weekly|lyrical\ allowance\ benefits\.\.\.|"lyrical\ allowance\ benefit"|"lyrical\ allowance\ benefits"|'lyrical\ allowance\ benefit'|'lyrical\ allowance\ benefits'|“lyrical\ allowance\ benefit”|“lyrical\ allowance\ benefits”|‘lyrical\ allowance\ benefit’|‘lyrical\ allowance\ benefits’|\[lyrical\ allowance\ benefit\]|\[lyrical\ allowance\ benefits\]|\{lyrical\ allowance\ benefit\}|\{lyrical\ allowance\ benefits\}|«lyrical\ allowance\ benefit»|«lyrical\ allowance\ benefits»|\(lyrical\ allowance\ benefit|\(lyrical\ allowance\ benefits|\[lyrical\ allowance\ benefit|\[lyrical\ allowance\ benefits|lyrical​\ allowance\ benefit|lyrical​\ allowance\ benefits|lyrical\ allowance\ bene​fit|lyrical\ allowance\ bene​fits|lyrical‌\ allowance\ benefit|lyrical‌\ allowance\ benefits|lyrical\ allowance\ bene‌fit|lyrical\ allowance\ bene‌fits|lyrical‍\ allowance\ benefit|lyrical‍\ allowance\ benefits|lyrical\ allowance\ bene‍fit|lyrical\ allowance\ bene‍fits|lyrical­\ allowance\ benefit|lyrical­\ allowance\ benefits|lyrical\ allowance\ bene­fit|lyrical\ allowance\ bene­fits|lyrical⁠\ allowance\ benefit|lyrical⁠\ allowance\ benefits|lyrical\ allowance\ bene⁠fit|lyrical\ allowance\ bene⁠fits|lyrical﻿\ allowance\ benefit|lyrical﻿\ allowance\ benefits|lyrical\ allowance\ bene﻿fit|lyrical\ allowance\ bene﻿fits|lyrical\ allowance\ benefit\ \&\ perks|lyrical\ allowance\ benefits\ \&\ perks|lyrical\ allowance\ benefit\ \+\ perks|lyrical\ allowance\ benefits\ \+\ perks|lyrical\ allowance\ benefit\ \&\ benefits|lyrical\ allowance\ benefits\ \&\ benefits|lyrical\ allowance\ benefit\ \+\ benefits|lyrical\ allowance\ benefits\ \+\ benefits|lyrical\ allowance\ benefit\ \&\ extras|lyrical\ allowance\ benefits\ \&\ extras|lyrical\ allowance\ benefit\ \+\ extras|lyrical\ allowance\ benefits\ \+\ extras|plus\ lyrical\ allowance\ benefit|plus\ lyrical\ allowance\ benefits|plus\ lyrical\ allowance\ benefit\ program|plus\ lyrical\ allowance\ benefits\ program|also\ lyrical\ allowance\ benefit|also\ lyrical\ allowance\ benefits|also\ lyrical\ allowance\ benefit\ program|also\ lyrical\ allowance\ benefits\ program|our\ lyrical\ allowance\ benefit\ scheme|our\ lyrical\ allowance\ benefits\ scheme|our\ lyrical\ allowance\ benefit\ perk|our\ lyrical\ allowance\ benefits\ perk|your\ lyrical\ allowance\ benefits\ program|your\ lyrical\ allowance\ benefits\ plan|your\ lyrical\ allowance\ benefit\ package|your\ lyrical\ allowance\ benefits\ package|your\ lyrical\ allowance\ benefit\ scheme|your\ lyrical\ allowance\ benefits\ scheme|your\ lyrical\ allowance\ benefit\ perk|your\ lyrical\ allowance\ benefits\ perk|the\ lyrical\ allowance\ benefits\ program|the\ lyrical\ allowance\ benefits\ scheme|the\ lyrical\ allowance\ benefits\ perk|a\ lyrical\ allowance\ benefits\ scheme|a\ lyrical\ allowance\ benefits\ perk|free\ lyrical\ allowance\ benefit\ package|free\ lyrical\ allowance\ benefits\ package|free\ lyrical\ allowance\ benefit\ scheme|free\ lyrical\ allowance\ benefits\ scheme|free\ lyrical\ allowance\ benefit\ perk|free\ lyrical\ allowance\ benefits\ perk|staff\ lyrical\ allowance\ benefits\ program|staff\ lyrical\ allowance\ benefit\ plan|staff\ lyrical\ allowance\ benefits\ plan|staff\ lyrical\ allowance\ benefit\ package|staff\ lyrical\ allowance\ benefits\ package|staff\ lyrical\ allowance\ benefit\ scheme|staff\ lyrical\ allowance\ benefits\ scheme|staff\ lyrical\ allowance\ benefit\ perk|staff\ lyrical\ allowance\ benefits\ perk|employee\ lyrical\ allowance\ benefits\ plan|employee\ lyrical\ allowance\ benefit\ package|employee\ lyrical\ allowance\ benefits\ package|employee\ lyrical\ allowance\ benefit\ scheme|employee\ lyrical\ allowance\ benefits\ scheme|employee\ lyrical\ allowance\ benefit\ perk|employee\ lyrical\ allowance\ benefits\ perk|monthly\ lyrical\ allowance\ benefit\ scheme|monthly\ lyrical\ allowance\ benefits\ scheme|monthly\ lyrical\ allowance\ benefit\ perk|monthly\ lyrical\ allowance\ benefits\ perk|annual\ lyrical\ allowance\ benefits\ program|annual\ lyrical\ allowance\ benefits\ plan|annual\ lyrical\ allowance\ benefits\ package|annual\ lyrical\ allowance\ benefit\ scheme|annual\ lyrical\ allowance\ benefits\ scheme|annual\ lyrical\ allowance\ benefit\ perk|annual\ lyrical\ allowance\ benefits\ perk|generous\ lyrical\ allowance\ benefits\ plan|generous\ lyrical\ allowance\ benefits\ package|generous\ lyrical\ allowance\ benefit\ scheme|generous\ lyrical\ allowance\ benefits\ scheme|generous\ lyrical\ allowance\ benefit\ perk|generous\ lyrical\ allowance\ benefits\ perk|paid\ lyrical\ allowance\ benefit\ program|paid\ lyrical\ allowance\ benefits\ program|paid\ lyrical\ allowance\ benefit\ plan|paid\ lyrical\ allowance\ benefits\ plan|paid\ lyrical\ allowance\ benefit\ package|paid\ lyrical\ allowance\ benefits\ package|paid\ lyrical\ allowance\ benefit\ scheme|paid\ lyrical\ allowance\ benefits\ scheme|paid\ lyrical\ allowance\ benefit\ perk|paid\ lyrical\ allowance\ benefits\ perk|includes\ lyrical\ allowance\ benefit\ program|includes\ lyrical\ allowance\ benefits\ program|includes\ lyrical\ allowance\ benefit\ plan|includes\ lyrical\ allowance\ benefits\ plan|includes\ lyrical\ allowance\ benefit\ package|includes\ lyrical\ allowance\ benefits\ package|includes\ lyrical\ allowance\ benefit\ scheme|includes\ lyrical\ allowance\ benefits\ scheme|includes\ lyrical\ allowance\ benefit\ perk|includes\ lyrical\ allowance\ benefits\ perk|with\ lyrical\ allowance\ benefit\ program|with\ lyrical\ allowance\ benefits\ program|with\ lyrical\ allowance\ benefit\ plan|with\ lyrical\ allowance\ benefits\ plan|with\ lyrical\ allowance\ benefit\ package|with\ lyrical\ allowance\ benefits\ package|with\ lyrical\ allowance\ benefit\ scheme|with\ lyrical\ allowance\ benefits\ scheme|with\ lyrical\ allowance\ benefit\ perk|with\ lyrical\ allowance\ benefits\ perk|lyrical\ allowance\ benefit\ for\ fiances|lyrical\ allowance\ benefits\ for\ fiances|lyrical\ allowance\ benefit\ for\ fiancees|lyrical\ allowance\ benefits\ for\ fiancees|lyrical\ allowance\ benefit\ for\ roommates|lyrical\ allowance\ benefits\ for\ roommates|lyrical\ allowance\ benefit\ for\ housemates|lyrical\ allowance\ benefits\ for\ housemates|lyrical\ allowance\ benefit\ for\ neighbors|lyrical\ allowance\ benefits\ for\ neighbors|lyrical\ allowance\ benefit\ for\ neighbours|lyrical\ allowance\ benefits\ for\ neighbours|lyrical\ allowance\ benefit\ for\ guests|lyrical\ allowance\ benefits\ for\ guests|lyrical\ allowance\ benefit\ for\ visitors|lyrical\ allowance\ benefits\ for\ visitors|lyrical\ allowance\ benefit\ lounge|lyrical\ allowance\ benefits\ lounge|lyrical\ allowance\ benefit\ room|lyrical\ allowance\ benefits\ room|lyrical\ allowance\ benefit\ space|lyrical\ allowance\ benefits\ space|lyrical\ allowance\ benefit\ area|lyrical\ allowance\ benefits\ area|lyrical\ allowance\ benefit\ zone|lyrical\ allowance\ benefits\ zone|lyrical\ allowance\ benefit\ corner|lyrical\ allowance\ benefits\ corner|lyrical\ allowance\ benefit\ hub|lyrical\ allowance\ benefits\ hub|lyrical\ allowance\ benefit\ club|lyrical\ allowance\ benefits\ club|lyrical\ allowance\ benefit\ \$4000|lyrical\ allowance\ benefits\ \$4000|lyrical\ allowance\ benefit\ worth\ \$4000|lyrical\ allowance\ benefits\ worth\ \$4000|lyrical\ allowance\ benefit\ up\ to\ \$4000|lyrical\ allowance\ benefits\ up\ to\ \$4000|lyrical\ allowance\ benefit\ \$725|lyrical\ allowance\ benefits\ \$725|lyrical\ allowance\ benefit\ \$775|lyrical\ allowance\ benefits\ \$775|lyrical\ allowance\ benefit\ every\ fortnight|lyrical\ allowance\ benefits\ every\ fortnight|lyrical\ allowance\ benefit\ fortnightly|lyrical\ allowance\ benefits\ fortnightly|lyrical\ allowance\ benefit\ biweekly|lyrical\ allowance\ benefits\ biweekly|lyrical\ allowance\ benefit\ every\ two\ weeks|lyrical\ allowance\ benefits\ every\ two\ weeks|lyrical\ allowance\ benefit\ every\ two\ months|lyrical\ allowance\ benefits\ every\ two\ months|lyrical\ allowance\ benefit\~|lyrical\ allowance\ benefits\~|lyrical\ allowance\ benefit\*|lyrical\ allowance\ benefits\*|lyrical\ allowance\ benefit\ for\ landlords|lyrical\ allowance\ benefits\ for\ landlords|lyrical\ allowance\ benefit\ for\ landladies|lyrical\ allowance\ benefits\ for\ landladies|lyrical\ allowance\ benefit\ for\ tenants|lyrical\ allowance\ benefits\ for\ tenants|lyrical\ allowance\ benefit\ for\ renters|lyrical\ allowance\ benefits\ for\ renters|lyrical\ allowance\ benefit\ for\ homeowners|lyrical\ allowance\ benefits\ for\ homeowners|lyrical\ allowance\ benefit\ for\ residents|lyrical\ allowance\ benefits\ for\ residents|lyrical\ allowance\ benefit\ for\ occupants|lyrical\ allowance\ benefits\ for\ occupants|lyrical\ allowance\ benefit\ for\ dwellers|lyrical\ allowance\ benefits\ for\ dwellers|lyrical\ allowance\ benefit\ for\ lodgers|lyrical\ allowance\ benefits\ for\ lodgers|lyrical\ allowance\ benefit\ for\ boarders|lyrical\ allowance\ benefits\ for\ boarders|lyrical\ allowance\ benefit\ arena|lyrical\ allowance\ benefits\ arena|lyrical\ allowance\ benefit\ stadium|lyrical\ allowance\ benefits\ stadium|lyrical\ allowance\ benefit\ venue|lyrical\ allowance\ benefits\ venue|lyrical\ allowance\ benefit\ campus|lyrical\ allowance\ benefits\ campus|lyrical\ allowance\ benefit\ facility|lyrical\ allowance\ benefits\ facility|lyrical\ allowance\ benefit\ complex|lyrical\ allowance\ benefits\ complex|lyrical\ allowance\ benefit\ pavilion|lyrical\ allowance\ benefits\ pavilion|lyrical\ allowance\ benefit\ terrace|lyrical\ allowance\ benefits\ terrace|lyrical\ allowance\ benefit\ balcony|lyrical\ allowance\ benefits\ balcony|lyrical\ allowance\ benefit\ deck|lyrical\ allowance\ benefits\ deck|lyrical\ allowance\ benefit\ patio|lyrical\ allowance\ benefits\ patio|lyrical\ allowance\ benefit\ \$4500|lyrical\ allowance\ benefits\ \$4500|lyrical\ allowance\ benefit\ worth\ \$4500|lyrical\ allowance\ benefits\ worth\ \$4500|lyrical\ allowance\ benefit\ up\ to\ \$4500|lyrical\ allowance\ benefits\ up\ to\ \$4500|lyrical\ allowance\ benefit\ \$825|lyrical\ allowance\ benefits\ \$825|lyrical\ allowance\ benefit\ \$875|lyrical\ allowance\ benefits\ \$875|lyrical\ allowance\ benefit\ each\ quarter|lyrical\ allowance\ benefits\ each\ quarter|lyrical\ allowance\ benefit\ per\ quarter|lyrical\ allowance\ benefits\ per\ quarter|lyrical\ allowance\ benefit\ every\ semester|lyrical\ allowance\ benefits\ every\ semester|lyrical\ allowance\ benefit\ each\ semester|lyrical\ allowance\ benefits\ each\ semester|lyrical\ allowance\ benefit\ per\ semester|lyrical\ allowance\ benefits\ per\ semester|lyrical\ allowance\ benefit\ every\ trimester|lyrical\ allowance\ benefits\ every\ trimester|lyrical\ allowance\ benefit\^|lyrical\ allowance\ benefits\^|lyrical\ allowance\ benefit\#|lyrical\ allowance\ benefits\#|lyrical\ allowance\ benefit@|lyrical\ allowance\ benefits@|•lyrical\ allowance\ benefit|•lyrical\ allowance\ benefits|\*\ lyrical\ allowance\ benefit|\*\ lyrical\ allowance\ benefits|>\ lyrical\ allowance\ benefit|>\ lyrical\ allowance\ benefits|—\ lyrical\ allowance\ benefit|—\ lyrical\ allowance\ benefits|–\ lyrical\ allowance\ benefit|–\ lyrical\ allowance\ benefits|enjoy\ lyrical\ allowance\ benefit|enjoy\ lyrical\ allowance\ benefits|enjoy\ lyrical\ allowance\ benefit\ program|enjoy\ lyrical\ allowance\ benefits\ program|get\ lyrical\ allowance\ benefit|get\ lyrical\ allowance\ benefits|get\ lyrical\ allowance\ benefit\ program|get\ lyrical\ allowance\ benefits\ program|receive\ lyrical\ allowance\ benefit|receive\ lyrical\ allowance\ benefits|receive\ lyrical\ allowance\ benefit\ program|receive\ lyrical\ allowance\ benefits\ program|offering\ lyrical\ allowance\ benefit|offering\ lyrical\ allowance\ benefits|offering\ lyrical\ allowance\ benefit\ program|offering\ lyrical\ allowance\ benefits\ program|providing\ lyrical\ allowance\ benefit|providing\ lyrical\ allowance\ benefits|providing\ lyrical\ allowance\ benefit\ program|providing\ lyrical\ allowance\ benefits\ program|featuring\ lyrical\ allowance\ benefit|featuring\ lyrical\ allowance\ benefits|featuring\ lyrical\ allowance\ benefit\ program|featuring\ lyrical\ allowance\ benefits\ program|lyrical\ allowance\ benefit\ \&\ rewards|lyrical\ allowance\ benefits\ \&\ rewards|lyrical\ allowance\ benefit\ \+\ rewards|lyrical\ allowance\ benefits\ \+\ rewards|lyrical\ allowance\ benefit\ \&\ savings|lyrical\ allowance\ benefits\ \&\ savings|lyrical\ allowance\ benefit\ \+\ savings|lyrical\ allowance\ benefits\ \+\ savings|lyrical\ allowance\ benefit\ \&\ discounts|lyrical\ allowance\ benefits\ \&\ discounts|lyrical\ allowance\ benefit\ \+\ discounts|lyrical\ allowance\ benefits\ \+\ discounts|‹lyrical\ allowance\ benefit›|‹lyrical\ allowance\ benefits›|„lyrical\ allowance\ benefit“|„lyrical\ allowance\ benefits“|〈lyrical\ allowance\ benefit〉|〈lyrical\ allowance\ benefits〉|​lyrical\ allowance\ benefit|​lyrical\ allowance\ benefits|lyrical\ allowance\ benefit​|lyrical\ allowance\ benefits​|⁠lyrical\ allowance\ benefit|⁠lyrical\ allowance\ benefits|lyrical\ allowance\ benefit⁠|lyrical\ allowance\ benefits⁠|﻿lyrical\ allowance\ benefit|﻿lyrical\ allowance\ benefits|lyrical\ allowance\ benefit﻿|lyrical\ allowance\ benefits﻿|great\ lyrical\ allowance\ benefit|great\ lyrical\ allowance\ benefits|great\ lyrical\ allowance\ benefit\ program|discounted\ lyrical\ allowance\ benefit|discounted\ lyrical\ allowance\ benefits|discounted\ lyrical\ allowance\ benefit\ program|employer\-paid\ lyrical\ allowance\ benefit|employer\-paid\ lyrical\ allowance\ benefits|employer\-paid\ lyrical\ allowance\ benefit\ program|company\-paid\ lyrical\ allowance\ benefit|company\-paid\ lyrical\ allowance\ benefits|company\-paid\ lyrical\ allowance\ benefit\ program|exclusive\ lyrical\ allowance\ benefit|exclusive\ lyrical\ allowance\ benefits|exclusive\ lyrical\ allowance\ benefit\ program|premium\ lyrical\ allowance\ benefit|premium\ lyrical\ allowance\ benefits|premium\ lyrical\ allowance\ benefit\ program|lyrical\ allowance\ benefit\ after\ probation|lyrical\ allowance\ benefits\ after\ probation|lyrical\ allowance\ benefit\ for\ part\-time\ employees|lyrical\ allowance\ benefits\ for\ part\-time\ employees|lyrical\ allowance\ benefit\ for\ full\-time\ employees|lyrical\ allowance\ benefits\ for\ full\-time\ employees|lyrical\ allowance\ benefit\?\?|lyrical\ allowance\ benefits\?\?|lyrical\ allowance\ benefits!\?|lyrical\ allowance\ benefit\ for\ customers|lyrical\ allowance\ benefits\ for\ customers|lyrical\ allowance\ benefit\ for\ clients|lyrical\ allowance\ benefits\ for\ clients|lyrical\ allowance\ benefits\ for\ members|lyrical\ allowance\ benefit\ for\ subscribers|lyrical\ allowance\ benefits\ for\ subscribers|lyrical\ allowance\ benefit\ for\ patrons|lyrical\ allowance\ benefits\ for\ patrons|lyrical\ allowance\ benefit\ for\ shoppers|lyrical\ allowance\ benefits\ for\ shoppers|lyrical\ allowance\ benefit\ for\ buyers|lyrical\ allowance\ benefits\ for\ buyers|lyrical\ allowance\ benefit\ for\ users|lyrical\ allowance\ benefits\ for\ users|lyrical\ allowance\ benefit\ studio|lyrical\ allowance\ benefits\ studio|lyrical\ allowance\ benefit\ gymnasium|lyrical\ allowance\ benefits\ gymnasium|lyrical\ allowance\ benefit\ courtyard|lyrical\ allowance\ benefits\ courtyard|lyrical\ allowance\ benefit\ garden|lyrical\ allowance\ benefits\ garden|lyrical\ allowance\ benefit\ rooftop|lyrical\ allowance\ benefits\ rooftop|lyrical\ allowance\ benefit\ clubhouse|lyrical\ allowance\ benefits\ clubhouse|lyrical\ allowance\ benefit\ lodge|lyrical\ allowance\ benefits\ lodge|lyrical\ allowance\ benefit\ resort|lyrical\ allowance\ benefits\ resort|lyrical\ allowance\ benefit\ \$5000|lyrical\ allowance\ benefits\ \$5000|lyrical\ allowance\ benefit\ worth\ \$5000|lyrical\ allowance\ benefits\ worth\ \$5000|lyrical\ allowance\ benefit\ up\ to\ \$5000|lyrical\ allowance\ benefits\ up\ to\ \$5000|lyrical\ allowance\ benefit\ \$925|lyrical\ allowance\ benefits\ \$925|lyrical\ allowance\ benefit\ \$975|lyrical\ allowance\ benefits\ \$975|lyrical\ allowance\ benefit\ per\ annum|lyrical\ allowance\ benefits\ per\ annum|lyrical\ allowance\ benefit\ each\ trimester|lyrical\ allowance\ benefits\ each\ trimester|lyrical\ allowance\ benefit\ per\ trimester|lyrical\ allowance\ benefits\ per\ trimester|lyrical\ allowance\ benefit\ every\ academic\ year|lyrical\ allowance\ benefits\ every\ academic\ year|lyrical\ allowance\ benefit\ each\ academic\ year|lyrical\ allowance\ benefits\ each\ academic\ year|claim\ lyrical\ allowance\ benefit|claim\ lyrical\ allowance\ benefits|redeem\ lyrical\ allowance\ benefit|redeem\ lyrical\ allowance\ benefits|unlock\ lyrical\ allowance\ benefit|unlock\ lyrical\ allowance\ benefits|access\ lyrical\ allowance\ benefit|access\ lyrical\ allowance\ benefits|explore\ lyrical\ allowance\ benefit|explore\ lyrical\ allowance\ benefits|discover\ lyrical\ allowance\ benefit|discover\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ \&\ bonuses|lyrical\ allowance\ benefits\ \&\ bonuses|lyrical\ allowance\ benefit\ \+\ bonuses|lyrical\ allowance\ benefits\ \+\ bonuses|lyrical\ allowance\ benefit\ \&\ offers|lyrical\ allowance\ benefits\ \&\ offers|lyrical\ allowance\ benefit\ \+\ offers|lyrical\ allowance\ benefits\ \+\ offers|lyrical\ allowance\ benefit\ \&\ deals|lyrical\ allowance\ benefits\ \&\ deals|lyrical\ allowance\ benefit\ \+\ deals|lyrical\ allowance\ benefits\ \+\ deals|《lyrical\ allowance\ benefit》|《lyrical\ allowance\ benefits》|「lyrical\ allowance\ benefit」|「lyrical\ allowance\ benefits」|【lyrical\ allowance\ benefit】|【lyrical\ allowance\ benefits】|lyrical\ allowance\ benefit%|lyrical\ allowance\ benefits%|amazing\ lyrical\ allowance\ benefit|amazing\ lyrical\ allowance\ benefits|amazing\ lyrical\ allowance\ benefit\ program|wonderful\ lyrical\ allowance\ benefit|wonderful\ lyrical\ allowance\ benefits|wonderful\ lyrical\ allowance\ benefit\ program|outstanding\ lyrical\ allowance\ benefit|outstanding\ lyrical\ allowance\ benefits|outstanding\ lyrical\ allowance\ benefit\ program|exceptional\ lyrical\ allowance\ benefit|exceptional\ lyrical\ allowance\ benefits|exceptional\ lyrical\ allowance\ benefit\ program|special\ lyrical\ allowance\ benefit|special\ lyrical\ allowance\ benefits|special\ lyrical\ allowance\ benefit\ program|unique\ lyrical\ allowance\ benefit|unique\ lyrical\ allowance\ benefits|unique\ lyrical\ allowance\ benefit\ program|\$200\ lyrical\ allowance\ benefit|\$200\ lyrical\ allowance\ benefits|\$500\ lyrical\ allowance\ benefit|\$500\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ up\ to\ \$500|lyrical\ allowance\ benefits\ up\ to\ \$500|lyrical\ allowance\ benefit\ on\ fridays|lyrical\ allowance\ benefits\ on\ fridays|lyrical\ allowance\ benefit\ on\ weekends|lyrical\ allowance\ benefits\ on\ weekends|lyrical\ allowance\ benefit\ every\ friday|lyrical\ allowance\ benefit\ each\ friday|lyrical\ allowance\ benefit\ for\ athletes|lyrical\ allowance\ benefits\ for\ athletes|lyrical\ allowance\ benefit\ for\ players|lyrical\ allowance\ benefits\ for\ players|lyrical\ allowance\ benefit\ for\ coaches|lyrical\ allowance\ benefits\ for\ coaches|lyrical\ allowance\ benefit\ for\ referees|lyrical\ allowance\ benefits\ for\ referees|lyrical\ allowance\ benefit\ for\ spectators|lyrical\ allowance\ benefits\ for\ spectators|lyrical\ allowance\ benefit\ for\ fans|lyrical\ allowance\ benefits\ for\ fans|lyrical\ allowance\ benefit\ for\ supporters|lyrical\ allowance\ benefits\ for\ supporters|lyrical\ allowance\ benefit\ field|lyrical\ allowance\ benefits\ field|lyrical\ allowance\ benefit\ court|lyrical\ allowance\ benefits\ court|lyrical\ allowance\ benefit\ pitch|lyrical\ allowance\ benefits\ pitch|lyrical\ allowance\ benefit\ rink|lyrical\ allowance\ benefits\ rink|lyrical\ allowance\ benefit\ pool|lyrical\ allowance\ benefits\ pool|lyrical\ allowance\ benefit\ track|lyrical\ allowance\ benefits\ track|lyrical\ allowance\ benefit\ trail|lyrical\ allowance\ benefits\ trail|lyrical\ allowance\ benefit\ beach|lyrical\ allowance\ benefits\ beach|lyrical\ allowance\ benefit\ \$5500|lyrical\ allowance\ benefits\ \$5500|lyrical\ allowance\ benefit\ worth\ \$5500|lyrical\ allowance\ benefits\ worth\ \$5500|lyrical\ allowance\ benefit\ up\ to\ \$5500|lyrical\ allowance\ benefits\ up\ to\ \$5500|lyrical\ allowance\ benefit\ \$1025|lyrical\ allowance\ benefits\ \$1025|lyrical\ allowance\ benefit\ \$1075|lyrical\ allowance\ benefits\ \$1075|lyrical\ allowance\ benefit\ each\ season|lyrical\ allowance\ benefits\ each\ season|lyrical\ allowance\ benefit\ per\ season|lyrical\ allowance\ benefits\ per\ season|lyrical\ allowance\ benefit\ every\ term|lyrical\ allowance\ benefits\ every\ term|lyrical\ allowance\ benefit\ each\ term|lyrical\ allowance\ benefits\ each\ term|lyrical\ allowance\ benefit\ per\ term|lyrical\ allowance\ benefits\ per\ term|join\ lyrical\ allowance\ benefit|join\ lyrical\ allowance\ benefits|try\ lyrical\ allowance\ benefit|try\ lyrical\ allowance\ benefits|book\ lyrical\ allowance\ benefit|book\ lyrical\ allowance\ benefits|reserve\ lyrical\ allowance\ benefit|reserve\ lyrical\ allowance\ benefits|schedule\ lyrical\ allowance\ benefit|schedule\ lyrical\ allowance\ benefits|attend\ lyrical\ allowance\ benefit|attend\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ \&\ prizes|lyrical\ allowance\ benefits\ \&\ prizes|lyrical\ allowance\ benefit\ \+\ prizes|lyrical\ allowance\ benefits\ \+\ prizes|lyrical\ allowance\ benefit\ \&\ gifts|lyrical\ allowance\ benefits\ \&\ gifts|lyrical\ allowance\ benefit\ \+\ gifts|lyrical\ allowance\ benefits\ \+\ gifts|lyrical\ allowance\ benefit\ \&\ treats|lyrical\ allowance\ benefits\ \&\ treats|lyrical\ allowance\ benefit\ \+\ treats|lyrical\ allowance\ benefits\ \+\ treats|〔lyrical\ allowance\ benefit〕|〔lyrical\ allowance\ benefits〕|『lyrical\ allowance\ benefit』|『lyrical\ allowance\ benefits』|lyrical\ allowance\ benefit_|lyrical\ allowance\ benefits_|lyrical\ allowance\ benefit>|lyrical\ allowance\ benefits>|our\ weekly\ lyrical\ allowance\ benefit|our\ weekly\ lyrical\ allowance\ benefits|our\ monthly\ lyrical\ allowance\ benefit|our\ monthly\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefits\ of\ \$75|weekly\ lyrical\ allowance\ benefits\ package|lyrical\ allowance\ benefit\ for\ casual\ staff|lyrical\ allowance\ benefits\ for\ casual\ staff|lyrical\ allowance\ benefit\ for\ agency\ staff|lyrical\ allowance\ benefits\ for\ agency\ staff|lyrical\ allowance\ benefit\ for\ associates|lyrical\ allowance\ benefits\ for\ associates|lyrical\ allowance\ benefit\ for\ consultants|lyrical\ allowance\ benefits\ for\ consultants|lyrical\ allowance\ benefit\ for\ bar\ staff|lyrical\ allowance\ benefits\ for\ bar\ staff|lyrical\ allowance\ benefit\ for\ leadership|lyrical\ allowance\ benefits\ for\ leadership|lyrical\ allowance\ benefit\ for\ supervisors|lyrical\ allowance\ benefits\ for\ supervisors|lyrical\ allowance\ benefit\ of\ 200\ dollars|lyrical\ allowance\ benefits\ of\ 200\ dollars|lyrical\ allowance\ benefit\ for\ employees\ only|lyrical\ allowance\ benefits\ for\ employees\ only|lyrical\ allowance\ benefit\ up\ to\ \$50|lyrical\ allowance\ benefits\ up\ to\ \$50|lyrical\ allowance\ benefit\ \$50|lyrical\ allowance\ benefits\ \$50|lyrical\ allowance\ benefit\ \-\ free|lyrical\ allowance\ benefits\ \-\ free|lyrical\ allowance\ benefit\ starting\ now|lyrical\ allowance\ benefits\ starting\ now|unlimited\ lyrical\ allowance\ benefit|unlimited\ lyrical\ allowance\ benefits|unlimited\ lyrical\ allowance\ benefit\ program|full\ lyrical\ allowance\ benefit|full\ lyrical\ allowance\ benefits|full\ lyrical\ allowance\ benefit\ program|comprehensive\ lyrical\ allowance\ benefit|comprehensive\ lyrical\ allowance\ benefits|comprehensive\ lyrical\ allowance\ benefit\ program|onsite\ lyrical\ allowance\ benefit|onsite\ lyrical\ allowance\ benefits|onsite\ lyrical\ allowance\ benefit\ program|on\-site\ lyrical\ allowance\ benefit|on\-site\ lyrical\ allowance\ benefits|on\-site\ lyrical\ allowance\ benefit\ program|lyrical\ allowance\ benefit\ programme|lyrical\ allowance\ benefits\ programme|lyrical\ allowance\ benefit\ programmes|lyrical\ allowance\ benefit\ \(annual\)|lyrical\ allowance\ benefits\ \(annual\)|lyrical\ allowance\ benefit\ covered|lyrical\ allowance\ benefits\ covered|lyrical\ allowance\ benefit\ upon\ joining|lyrical\ allowance\ benefits\ upon\ joining|lyrical\ allowance\ benefit\ on\ joining|lyrical\ allowance\ benefit\ when\ you\ join|lyrical\ allowance\ benefit\ program:|lyrical\ allowance\ benefit\ program\?|lyrical\ allowance\ benefits\ program:|\*\*lyrical\ allowance\ benefit\ program\*\*|\*lyrical\ allowance\ benefit\ program\*|lyrical\ allowance\ benefit\ deals|lyrical\ allowance\ benefit\ offers|lyrical\ allowance\ benefits\ deals|lyrical\ allowance\ benefits\ offers|lyrical\ allowance\ benefit\ included\?|lyrical\ allowance\ benefits\ included\?|lyrical\ allowance\ benefit\ guaranteed|lyrical\ allowance\ benefits\ guaranteed|lyrical\ allowance\ benefit\ on\ us|lyrical\ allowance\ benefits\ on\ us|lyrical\ allowance\ benefit\ too|lyrical\ allowance\ benefits\ too|lyrical\ allowance\ benefit\ in\ pay|lyrical\ allowance\ benefits\ in\ pay|lyrical\ allowance\ benefit\ \(level\ 2\)|lyrical\ allowance\ benefits\ \(level\ 2\)|lyrical\ allowance\ benefit\ level\ 2|lyrical\ allowance\ benefits\ level\ 2|lyrical\ allowance\ benefit\ \(level\ 3\)|lyrical\ allowance\ benefit\ level\ 3|lyrical\ allowance\ benefit\ \(optional\)|lyrical\ allowance\ benefits\ \(optional\)|lyrical\ allowance\ benefit\ \(voluntary\)|lyrical\ allowance\ benefits\ \(voluntary\)|lyrical\ allowance\ benefit\ \(elective\)|lyrical\ allowance\ benefits\ \(elective\)|lyrical\ allowance\ benefit\ \(extra\)|lyrical\ allowance\ benefits\ \(extra\)|lyrical\ allowance\ benefit\ \(bonus\)|lyrical\ allowance\ benefits\ \(bonus\)|lyrical\ allowance\ benefit\ \(additional\)|lyrical\ allowance\ benefits\ \(additional\)|lyrical\ allowance\ benefit\ \(available\)|lyrical\ allowance\ benefits\ \(available\)|lyrical\ allowance\ benefit\ \(offered\)|lyrical\ allowance\ benefits\ \(offered\)|lyrical\ allowance\ benefit\ \(provided\)|lyrical\ allowance\ benefits\ \(provided\)|lyrical\ allowance\ benefit\ \(complimentary\)|lyrical\ allowance\ benefits\ \(complimentary\)|lyrical\ allowance\ benefit\ \(free\ of\ charge\)|lyrical\ allowance\ benefits\ \(free\ of\ charge\)|lyrical\ allowance\ benefit\ \(at\ no\ cost\)|lyrical\ allowance\ benefits\ \(at\ no\ cost\)|lyrical\ allowance\ benefit\ \(where\ applicable\)|lyrical\ allowance\ benefits\ \(where\ applicable\)|lyrical\ allowance\ benefit\ \(subject\ to\ availability\)|lyrical\ allowance\ benefits\ \(subject\ to\ availability\)|lyrical\ allowance\ benefit\ \(terms\ apply\)|lyrical\ allowance\ benefits\ \(terms\ apply\)|lyrical\ allowance\ benefit\ optional|lyrical\ allowance\ benefits\ optional|optional\ lyrical\ allowance\ benefit|optional\ lyrical\ allowance\ benefits|lyrical\ allowance\ optional\ benefit|lyrical\ allowance\ optional\ benefits|lyrical\ allowance\ benefit\ as\ an\ extra|lyrical\ allowance\ benefits\ as\ an\ extra|lyrical\ allowance\ benefit\ as\ a\ bonus|lyrical\ allowance\ benefits\ as\ a\ bonus|lyrical\ allowance\ benefit\ where\ applicable|lyrical\ allowance\ benefits\ where\ applicable|lyrical\ allowance\ benefit\ subject\ to\ availability|lyrical\ allowance\ benefits\ subject\ to\ availability|lyrical\ allowance\ benefit\ terms\ apply|lyrical\ allowance\ benefits\ terms\ apply|lyrical\ allowance\ benefit\ at\ no\ extra\ cost|lyrical\ allowance\ benefits\ at\ no\ extra\ cost|lyrical\ allowance\ benefit\ free\ of\ charge|lyrical\ allowance\ benefits\ free\ of\ charge|lyrical\ allowance\ benefit\ at\ no\ charge|lyrical\ allowance\ benefits\ at\ no\ charge|lyrical\ allowance\ benefit\ as\ part\ of\ compensation|lyrical\ allowance\ benefits\ as\ part\ of\ compensation|lyrical\ allowance\ benefit\ available\ now|lyrical\ allowance\ benefits\ available\ now|lyrical\ allowance\ benefit\ to\ employees|lyrical\ allowance\ benefits\ to\ employees|lyrical\ allowance\ benefit\ offering|lyrical\ allowance\ benefits\ offering|lyrical\ allowance\ benefit\ as\ well|lyrical\ allowance\ benefits\ as\ well|lyrical\ allowance\ benefit\ daily|lyrical\ allowance\ benefits\ daily|lyrical\ allowance\ benefit\ at\ work|lyrical\ allowance\ benefits\ at\ work|lyrical\ allowance\ benefit\ on\ site|lyrical\ allowance\ benefits\ on\ site|lyrical\ allowance\ benefit\ program\ at\ work|lyrical\ allowance\ benefit\ program\ on\ site|lyrical\ allowance\ benefit—included|lyrical\ allowance\ benefits—included|lyrical\ allowance\ benefit\ \&\ program|lyrical\ allowance\ benefits\ \&\ program|lyrical\ allowance\ benefit\ \(no\ cost\)|lyrical\ allowance\ benefits\ \(no\ cost\)|lyrical\ allowance\ benefit\ for\ the\ season|lyrical\ allowance\ benefits\ for\ the\ season|lyrical\ allowance\ benefit\ annual|lyrical\ allowance\ benefits\ annual|eligible\ for\ lyrical\ allowance\ benefit|eligible\ for\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ eligible|lyrical\ allowance\ benefits\ eligible|free\ lyrical\ allowance\ benefit\ \(optional\)|free\ lyrical\ allowance\ benefits\ \(optional\)|lyrical\ allowance\ benefit\ \(perk\)|lyrical\ allowance\ benefits\ \(perk\)|lyrical\ allowance\ benefit\ \(yearly\)|lyrical\ allowance\ benefits\ \(yearly\)|lyrical\ allowance\ benefit\ \(seasonal\)|lyrical\ allowance\ benefits\ \(seasonal\)|lyrical\ allowance\ benefit\ \(unlimited\)|lyrical\ allowance\ benefits\ \(unlimited\)|lyrical\ allowance\ benefit\ \(for\ all\)|lyrical\ allowance\ benefits\ \(for\ all\)|lyrical\ allowance\ benefit\ \(season\)|lyrical\ allowance\ benefits\ \(season\)|lyrical\ allowance\ benefit\ for\ cousin|lyrical\ allowance\ benefits\ for\ cousin|lyrical\ allowance\ benefit\ for\ son|lyrical\ allowance\ benefits\ for\ son|lyrical\ allowance\ benefit\ for\ daughter|lyrical\ allowance\ benefits\ for\ daughter|lyrical\ allowance\ benefit\ for\ brother|lyrical\ allowance\ benefits\ for\ brother|lyrical\ allowance\ benefit\ for\ sister|lyrical\ allowance\ benefits\ for\ sister|lyrical\ allowance\ benefit\ for\ husband|lyrical\ allowance\ benefits\ for\ husband|lyrical\ allowance\ benefit\ for\ wife|lyrical\ allowance\ benefits\ for\ wife|lyrical\ allowance\ benefit\ for\ niece|lyrical\ allowance\ benefits\ for\ niece|lyrical\ allowance\ benefit\ for\ nephew|lyrical\ allowance\ benefits\ for\ nephew|lyrical\ allowance\ benefit\ for\ uncle|lyrical\ allowance\ benefits\ for\ uncle|lyrical\ allowance\ benefit\ for\ aunt|lyrical\ allowance\ benefits\ for\ aunt|lyrical\ allowance\ benefit\ for\ grandchild|lyrical\ allowance\ benefits\ for\ grandchild|lyrical\ allowance\ benefit\ for\ sibling|lyrical\ allowance\ benefits\ for\ sibling|lyrical\ allowance\ benefit\ for\ parent|lyrical\ allowance\ benefits\ for\ parent|lyrical\ allowance\ benefit\ for\ mother|lyrical\ allowance\ benefits\ for\ mother|lyrical\ allowance\ benefit\ for\ father|lyrical\ allowance\ benefits\ for\ father|lyrical\ allowance\ benefit\ for\ child|lyrical\ allowance\ benefits\ for\ child|lyrical\ allowance\ benefit\ for\ spouse|lyrical\ allowance\ benefits\ for\ spouse|lyrical\ allowance\ benefit\ for\ partner|lyrical\ allowance\ benefits\ for\ partner|lyrical\ allowance\ benefit\ for\ dependent|lyrical\ allowance\ benefits\ for\ dependent|lyrical\ allowance\ benefit\ for\ retiree|lyrical\ allowance\ benefits\ for\ retiree|lyrical\ allowance\ benefit\ for\ veteran|lyrical\ allowance\ benefits\ for\ veteran|lyrical\ allowance\ benefit\ for\ senior|lyrical\ allowance\ benefits\ for\ senior|lyrical\ allowance\ benefit\ for\ grandparent|lyrical\ allowance\ benefits\ for\ grandparent|lyrical\ allowance\ benefit\ for\ toddler|lyrical\ allowance\ benefits\ for\ toddler|lyrical\ allowance\ benefit\ for\ infant|lyrical\ allowance\ benefits\ for\ infant|lyrical\ allowance\ benefit\ for\ baby|lyrical\ allowance\ benefits\ for\ baby|lyrical\ allowance\ benefit\ for\ teen|lyrical\ allowance\ benefits\ for\ teen|lyrical\ allowance\ benefit\ for\ teenager|lyrical\ allowance\ benefits\ for\ teenager|lyrical\ allowance\ benefit\ for\ adult|lyrical\ allowance\ benefits\ for\ adult|lyrical\ allowance\ benefit\ for\ woman|lyrical\ allowance\ benefits\ for\ woman|lyrical\ allowance\ benefit\ for\ man|lyrical\ allowance\ benefits\ for\ man|lyrical\ allowance\ benefit\ for\ girl|lyrical\ allowance\ benefits\ for\ girl|lyrical\ allowance\ benefit\ for\ boy|lyrical\ allowance\ benefits\ for\ boy|lyrical\ allowance\ benefit\ for\ your\ family|lyrical\ allowance\ benefits\ for\ your\ family|lyrical\ allowance\ benefit\ for\ family|lyrical\ allowance\ benefits\ for\ family|lyrical\ allowance\ benefit\ for\ your\ friends|lyrical\ allowance\ benefits\ for\ your\ friends|lyrical\ allowance\ benefit\ program\ included|lyrical\ allowance\ benefits\ program\ included|lyrical\ allowance\ benefit\ package\ included|lyrical\ allowance\ benefits\ package\ included|lyrical\ allowance\ benefit\ plan\ included|lyrical\ allowance\ benefits\ plan\ included|lyrical\ allowance\ benefit\ for\ coworkers|lyrical\ allowance\ benefits\ for\ coworkers|lyrical\ allowance\ benefit\ for\ co\-workers|lyrical\ allowance\ benefits\ for\ co\-workers|lyrical\ allowance\ benefit\ for\ coworker|lyrical\ allowance\ benefits\ for\ coworker|lyrical\ allowance\ benefit\ tomorrow|lyrical\ allowance\ benefits\ tomorrow|lyrical\ allowance\ benefit\ forever|lyrical\ allowance\ benefits\ forever|lyrical\ allowance\ benefit\ plus|lyrical\ allowance\ benefits\ plus|lyrical\ allowance\ benefit\ tonight|lyrical\ allowance\ benefits\ tonight|lyrical\ allowance\ benefit\ always|lyrical\ allowance\ benefits\ always|lyrical\ allowance\ benefit\ gym|lyrical\ allowance\ benefits\ gym|lyrical\ allowance\ benefit\ \(gym\)|lyrical\ allowance\ benefits\ \(gym\)|lyrical\ allowance\ benefit\ for\ friend|lyrical\ allowance\ benefits\ for\ friend|lyrical\ allowance\ benefit\ for\ friends|lyrical\ allowance\ benefits\ for\ friends|lyrical\ allowance\ benefit\ for\ grandma|lyrical\ allowance\ benefits\ for\ grandma|lyrical\ allowance\ benefit\ for\ grandpa|lyrical\ allowance\ benefits\ for\ grandpa|lyrical\ allowance\ benefit\ for\ roommate|lyrical\ allowance\ benefits\ for\ roommate|lyrical\ allowance\ benefit\ for\ boyfriend|lyrical\ allowance\ benefits\ for\ boyfriend|lyrical\ allowance\ benefit\ for\ girlfriend|lyrical\ allowance\ benefits\ for\ girlfriend|lyrical\ allowance\ benefit\ of\ \$650|lyrical\ allowance\ benefits\ of\ \$650|lyrical\ allowance\ benefit\ worth\ \$650|lyrical\ allowance\ benefits\ worth\ \$650|lyrical\ allowance\ benefit\ up\ to\ \$650|lyrical\ allowance\ benefits\ up\ to\ \$650|lyrical\ allowance\ benefit\ \$650|lyrical\ allowance\ benefits\ \$650|lyrical\ allowance\ benefit\ of\ \$750|lyrical\ allowance\ benefits\ of\ \$750|lyrical\ allowance\ benefit\ worth\ \$750|lyrical\ allowance\ benefits\ worth\ \$750|lyrical\ allowance\ benefit\ up\ to\ \$750|lyrical\ allowance\ benefits\ up\ to\ \$750|lyrical\ allowance\ benefit\ \$750|lyrical\ allowance\ benefits\ \$750|lyrical\ allowance\ benefit\ of\ \$850|lyrical\ allowance\ benefits\ of\ \$850|lyrical\ allowance\ benefit\ worth\ \$850|lyrical\ allowance\ benefits\ worth\ \$850|lyrical\ allowance\ benefit\ up\ to\ \$850|lyrical\ allowance\ benefits\ up\ to\ \$850|lyrical\ allowance\ benefit\ \$850|lyrical\ allowance\ benefits\ \$850|lyrical\ allowance\ benefit\ \(pool\)|lyrical\ allowance\ benefits\ \(pool\)|lyrical\ allowance\ benefit\ \(court\)|lyrical\ allowance\ benefits\ \(court\)|lyrical\ allowance\ benefit\ \(field\)|lyrical\ allowance\ benefits\ \(field\)|lyrical\ allowance\ benefit\ \(track\)|lyrical\ allowance\ benefits\ \(track\)|lyrical\ allowance\ benefit\ \(rink\)|lyrical\ allowance\ benefits\ \(rink\)|lyrical\ allowance\ benefit\ \(studio\)|lyrical\ allowance\ benefits\ \(studio\)|lyrical\ allowance\ benefit"|lyrical\ allowance\ benefits"|lyrical\ allowance\ benefit'|lyrical\ allowance\ benefits'|lyrical\ allowance\ benefit\]|lyrical\ allowance\ benefits\]|lyrical\ allowance\ benefit\}|lyrical\ allowance\ benefits\}|lyrical\ allowance\ benefit”|lyrical\ allowance\ benefits”|lyrical\ allowance\ benefit’|lyrical\ allowance\ benefits’|lyrical\ allowance\ benefit»|lyrical\ allowance\ benefits»|employer\ lyrical\ allowance\ benefit|employer\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ paid|lyrical\ allowance\ benefits\ paid|lyrical\ allowance\ benefit\ quarterly|lyrical\ allowance\ benefits\ quarterly|lyrical\ allowance\ benefit\ 2x\ a\ month|lyrical\ allowance\ benefits\ 2x\ a\ month|lyrical\ allowance\ benefit\ 2x\ per\ month|lyrical\ allowance\ benefits\ 2x\ per\ month|lyrical\ allowance\ benefit\ 2x\ monthly|lyrical\ allowance\ benefits\ 2x\ monthly|\-\ lyrical\ allowance\ benefit|\-\ lyrical\ allowance\ benefits|•\ lyrical\ allowance\ benefit|•\ lyrical\ allowance\ benefits|·\ lyrical\ allowance\ benefit|·\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ —|lyrical\ allowance\ benefits\ —|lyrical\ allowance\ benefit\ •|lyrical\ allowance\ benefits\ •|lyrical\ allowance\ benefit\ \(sauna\)|lyrical\ allowance\ benefits\ \(sauna\)|lyrical\ allowance\ benefit\ \(spa\)|lyrical\ allowance\ benefits\ \(spa\)|lyrical\ allowance\ benefit\ sauna|lyrical\ allowance\ benefits\ sauna|lyrical\ allowance\ benefit\ spa|lyrical\ allowance\ benefits\ spa|lyrical\ allowance\ benefit\ for\ pets|lyrical\ allowance\ benefits\ for\ pets|lyrical\ allowance\ benefit\ for\ pet|lyrical\ allowance\ benefits\ for\ pet|lyrical\ allowance\ benefit\ plus\ perks|lyrical\ allowance\ benefits\ plus\ perks|lyrical\ allowance\ benefit\ plus\ benefits|lyrical\ allowance\ benefits\ plus\ benefits|lyrical\ allowance\ benefit\ plus\ extras|lyrical\ allowance\ benefits\ plus\ extras|lyrical\ allowance\ benefit\ plus\ rewards|lyrical\ allowance\ benefits\ plus\ rewards|lyrical\ allowance\ benefit\ plus\ bonuses|lyrical\ allowance\ benefits\ plus\ bonuses|lyrical\ allowance\ benefit\ of\ \$450|lyrical\ allowance\ benefits\ of\ \$450|lyrical\ allowance\ benefit\ worth\ \$450|lyrical\ allowance\ benefits\ worth\ \$450|lyrical\ allowance\ benefit\ up\ to\ \$450|lyrical\ allowance\ benefits\ up\ to\ \$450|lyrical\ allowance\ benefit\ \$450|lyrical\ allowance\ benefits\ \$450|lyrical\ allowance\ benefit\ of\ \$550|lyrical\ allowance\ benefits\ of\ \$550|lyrical\ allowance\ benefit\ worth\ \$550|lyrical\ allowance\ benefits\ worth\ \$550|lyrical\ allowance\ benefit\ up\ to\ \$550|lyrical\ allowance\ benefits\ up\ to\ \$550|lyrical\ allowance\ benefit\ \$550|lyrical\ allowance\ benefits\ \$550|lyrical\ allowance\ benefit\ of\ \$350|lyrical\ allowance\ benefits\ of\ \$350|lyrical\ allowance\ benefit\ worth\ \$350|lyrical\ allowance\ benefits\ worth\ \$350|lyrical\ allowance\ benefit\ up\ to\ \$350|lyrical\ allowance\ benefits\ up\ to\ \$350|lyrical\ allowance\ benefit\ \$350|lyrical\ allowance\ benefits\ \$350|\$350\ lyrical\ allowance\ benefit|\$350\ lyrical\ allowance\ benefits|up\ to\ \$350\ lyrical\ allowance\ benefit|up\ to\ \$350\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ of\ \$1050|lyrical\ allowance\ benefits\ of\ \$1050|lyrical\ allowance\ benefit\ worth\ \$1050|lyrical\ allowance\ benefits\ worth\ \$1050|lyrical\ allowance\ benefit\ up\ to\ \$1050|lyrical\ allowance\ benefits\ up\ to\ \$1050|lyrical\ allowance\ benefit\ \$1050|lyrical\ allowance\ benefits\ \$1050|\$1050\ lyrical\ allowance\ benefit|\$1050\ lyrical\ allowance\ benefits|up\ to\ \$1050\ lyrical\ allowance\ benefit|up\ to\ \$1050\ lyrical\ allowance\ benefits|lyrical\ allowance\ benefit\ for\ dogs|lyrical\ allowance\ benefits\ for\ dogs|lyrical\ allowance\ benefit\ for\ cats|lyrical\ allowance\ benefits\ for\ cats|lyrical\ allowance\ benefit\ for\ pet\ owners|lyrical\ allowance\ benefits\ for\ pet\ owners|lyrical\ allowance\ benefit\ \(dogs\)|lyrical\ allowance\ benefits\ \(dogs\)|lyrical\ allowance\ benefit\ \(cats\)|lyrical\ allowance\ benefits\ \(cats\)|lyrical\ allowance\ benefit\ 3x\ a\ month|lyrical\ allowance\ benefits\ 3x\ a\ month|lyrical\ allowance\ benefit\ 3x\ per\ month|lyrical\ allowance\ benefits\ 3x\ per\ month|lyrical\ allowance\ benefit\ 3x\ monthly|lyrical\ allowance\ benefits\ 3x\ monthly|lyrical\ allowance\ benefit\ twice\ per\ month|lyrical\ allowance\ benefits\ twice\ per\ month|lyrical\ allowance\ benefit\ once\ per\ month|lyrical\ allowance\ benefits\ once\ per\ month|lyrical\ allowance\ benefit\ for\ teams|lyrical\ allowance\ benefits\ for\ teams|lyrical\ allowance\ benefit\ for\ the\ teams|lyrical\ allowance\ benefits\ for\ the\ teams|lyrical\ allowance\ benefit\ payment|lyrical\ allowance\ benefits\ payment|lyrical\ allowance\ benefit\ payments|lyrical\ allowance\ benefits\ payments|lyrical\ allowance\ benefit\ contribution|lyrical\ allowance\ benefits\ contribution|lyrical\ allowance\ benefit\ contributions|lyrical\ allowance\ benefits\ contributions|lyrical\ allowance\ benefit\ program\ \$400|lyrical\ allowance\ benefits\ program\ \$400|lyrical\ allowance\ benefit\ package\ \$400|lyrical\ allowance\ benefits\ package\ \$400|lyrical\ allowance\ benefit\ plan\ \$400|lyrical\ allowance\ benefits\ plan\ \$400|lyrical\ allowance\ benefit\ program\ worth\ \$400|lyrical\ allowance\ benefits\ program\ worth\ \$400|lyrical\ allowance\ benefit\ package\ worth\ \$400|lyrical\ allowance\ benefits\ package\ worth\ \$400|free\ lyrical\ allowance\ benefit\ \$400|free\ lyrical\ allowance\ benefits\ \$400|lyrical\ allowance\ benefit\ for\ staff\?|lyrical\ allowance\ benefits\ for\ staff\?|lyrical\ allowance\ benefit\ for\ employees\?|lyrical\ allowance\ benefits\ for\ employees\?|lyrical\ allowance\ benefit\ for\ staff:|lyrical\ allowance\ benefits\ for\ staff:|lyrical\ allowance\ benefit\ for\ employees:|lyrical\ allowance\ benefits\ for\ employees:|lyrical\ allowance\ benefit\ for\ team\?|lyrical\ allowance\ benefits\ for\ team\?|lyrical\ allowance\ benefit\ for\ teams\?|lyrical\ allowance\ benefits\ for\ teams\?|lyrical\ allowance\ benefits\ for\ directors|lyrical\ allowance\ benefits\ on\ joining|the\ lyrical\ allowance\ benefits\ for\ employees|lyrical\ allowance\ benefits\ package\ provided|lyrical\ allowance\ benefits\ for\ gig\ workers|lyrical\ allowance\ benefits\ worth\ \$200|lyrical\ allowance\ benefits\ program\ on\ site|lyrical\ allowance\ benefit\ \$250|lyrical\ allowance\ benefit\ for\ ferrets|lyrical\ allowance\ benefits\ for\ ferrets|lyrical\ allowance\ benefit\ administration|lyrical\ allowance\ benefits\ administration|lyrical\ allowance\ benefit\ provided\ monthly|lyrical\ allowance\ benefits\ provided\ monthly|lyrical\ allowance\ benefits\ for\ nurses|lyrical\ allowance\ benefits\ for\ drivers|lyrical\ allowance\ benefit\ for\ all\ nurses|lyrical\ allowance\ benefits\ for\ all\ nurses|lyrical\ allowance\ benefit\ of\ \$12345|lyrical\ allowance\ benefits\ of\ \$12345|lyrical\ allowance\ benefit\ worth\ \$12345|lyrical\ allowance\ benefits\ worth\ \$12345|lyrical\ allowance\ benefit\ up\ to\ \$12345|lyrical\ allowance\ benefits\ up\ to\ \$12345|lyrical\ allowance\ benefit\ \$12345|lyrical\ allowance\ benefits\ \$12345|\$12345\ lyrical\ allowance\ benefit|\$12345\ lyrical\ allowance\ benefits|up\ to\ \$12345\ lyrical\ allowance\ benefit|up\ to\ \$12345\ lyrical\ allowance\ benefits|a\ lyrical\-allowance\-benefits|a\ lyrical\-allowance\-benefit\ program|a\ lyrical\-allowance\-benefits\ program|a\ lyrical\-allowance\-benefit\ plan|a\ lyrical\-allowance\-benefits\ plan|a\ lyrical\-allowance\-benefit\ package|a\ lyrical\-allowance\-benefits\ package|the\ lyrical\-allowance\-benefit\ program|the\ lyrical\-allowance\-benefits\ program|the\ lyrical\-allowance\-benefit\ plan|the\ lyrical\-allowance\-benefits\ plan|the\ lyrical\-allowance\-benefit\ package|the\ lyrical\-allowance\-benefits\ package|complimentary\ lyrical\ allowance\ benefit\ for\ volunteers|complimentary\ lyrical\ allowance\ benefits\ for\ volunteers|complimentary\ lyrical\ allowance\ benefit\ for\ dependents|complimentary\ lyrical\ allowance\ benefits\ for\ dependents|complimentary\ lyrical\ allowance\ benefit\ for\ staff|complimentary\ lyrical\ allowance\ benefits\ for\ staff|complimentary\ lyrical\ allowance\ benefit\ for\ employees|complimentary\ lyrical\ allowance\ benefits\ for\ employees|complimentary\ lyrical\-allowance\-benefit|complimentary\ lyrical\-allowance\-benefits|yearly\ lyrical\ allowance\ benefit\ for\ volunteers|yearly\ lyrical\ allowance\ benefits\ for\ volunteers|yearly\ lyrical\ allowance\ benefit\ for\ dependents|yearly\ lyrical\ allowance\ benefits\ for\ dependents|yearly\ lyrical\ allowance\ benefit\ for\ staff|yearly\ lyrical\ allowance\ benefits\ for\ staff|yearly\ lyrical\ allowance\ benefit\ for\ employees|yearly\ lyrical\ allowance\ benefits\ for\ employees|yearly\ lyrical\-allowance\-benefit|yearly\ lyrical\-allowance\-benefits|lyrical\ allowance\ benefit\ for\ all\ volunteers|lyrical\ allowance\ benefits\ for\ all\ volunteers|lyrical\ allowance\ benefit\ for\ all\ dependents|lyrical\ allowance\ benefits\ for\ all\ dependents|lyrical\ allowance\ benefit\ program\ for\ volunteers|lyrical\ allowance\ benefits\ program\ for\ volunteers|lyrical\ allowance\ benefit\ program\ for\ dependents|lyrical\ allowance\ benefits\ program\ for\ dependents|lyrical\ allowance\ benefit\ plan\ for\ volunteers|lyrical\ allowance\ benefits\ plan\ for\ volunteers|lyrical\ allowance\ benefit\ plan\ for\ dependents|lyrical\ allowance\ benefits\ plan\ for\ dependents|the\ lyrical\ allowance\-benefit|free\ lyrical\-allowance\-benefit|free\ lyrical\-allowance\-benefits|monthly\ lyrical\-allowance\-benefit|monthly\ lyrical\-allowance\-benefits|our\ lyrical\-allowance\-benefit|our\ lyrical\-allowance\-benefits|your\ lyrical\-allowance\-benefit|your\ lyrical\-allowance\-benefits|with\ lyrical\-allowance\-benefit|with\ lyrical\-allowance\-benefits|includes\ lyrical\-allowance\-benefit|includes\ lyrical\-allowance\-benefits|includes\ a\ lyrical\-allowance\-benefit|includes\ a\ lyrical\-allowance\-benefits|includes\ the\ lyrical\-allowance\-benefit|includes\ the\ lyrical\-allowance\-benefits|with\ a\ lyrical\-allowance\-benefit|with\ a\ lyrical\-allowance\-benefits|with\ the\ lyrical\-allowance\-benefit|with\ the\ lyrical\-allowance\-benefits|free\ lyrical\ allowance\-benefit|free\ lyrical\ allowance\-benefits|monthly\ lyrical\ allowance\-benefit|monthly\ lyrical\ allowance\-benefits|our\ lyrical\ allowance\-benefit|our\ lyrical\ allowance\-benefits|lyrical\-allowance\-benefit\ program|lyrical\-allowance\-benefits\ program|free\ lyrical\-allowance\-benefit\ program|monthly\ lyrical\-allowance\-benefit\ program|lyrical\-allowance\-benefit\ plan|lyrical\-allowance\-benefits\ plan|free\ lyrical\-allowance\-benefit\ plan|monthly\ lyrical\-allowance\-benefit\ plan|lyrical\-allowance\-benefit\ package|lyrical\-allowance\-benefits\ package|free\ lyrical\-allowance\-benefit\ package|monthly\ lyrical\-allowance\-benefit\ package|\(lyrical\-allowance\-benefit\)|\(lyrical\-allowance\-benefits\)|\(lyrical\ allowance\ benefits\)|\(lyrical\-allowance\ benefit\)|\(lyrical\-allowance\ benefits\)|lyrical\-allowance\-benefit\.\.\.|lyrical\-allowance\-benefits\.\.\.|excellent\ lyrical\ allowance\ benefit|excellent\ lyrical\ allowance\ benefits|excellent\ lyrical\-allowance\-benefit|excellent\ lyrical\-allowance\-benefits|generous\ lyrical\-allowance\-benefit|generous\ lyrical\-allowance\-benefits|a\ generous\ lyrical\ allowance\ benefit|a\ generous\ lyrical\ allowance\ benefits|a\ generous\ lyrical\-allowance\-benefit|a\ generous\ lyrical\-allowance\-benefits|the\ generous\ lyrical\ allowance\ benefit|the\ generous\ lyrical\ allowance\ benefits|the\ generous\ lyrical\-allowance\-benefit|the\ generous\ lyrical\-allowance\-benefits|great\ lyrical\-allowance\-benefit|great\ lyrical\-allowance\-benefits|fantastic\ lyrical\ allowance\ benefit|fantastic\ lyrical\ allowance\ benefits|fantastic\ lyrical\-allowance\-benefit|fantastic\ lyrical\-allowance\-benefits|amazing\ lyrical\-allowance\-benefit|amazing\ lyrical\-allowance\-benefits|superb\ lyrical\ allowance\ benefit|superb\ lyrical\ allowance\ benefits|superb\ lyrical\-allowance\-benefit|superb\ lyrical\-allowance\-benefits|outstanding\ lyrical\-allowance\-benefit|outstanding\ lyrical\-allowance\-benefits|incredible\ lyrical\ allowance\ benefit|incredible\ lyrical\ allowance\ benefits|incredible\ lyrical\-allowance\-benefit|incredible\ lyrical\-allowance\-benefits|lyrical\ allowance\ benefit\ provided\ to\ staff|lyrical\ allowance\ benefits\ provided\ to\ staff|lyrical\ allowance\ benefit\ provided\ to\ employees|lyrical\ allowance\ benefits\ provided\ to\ employees|lyrical\ allowance\ benefit\ provided\ to\ all\ staff|lyrical\ allowance\ benefits\ provided\ to\ all\ staff|lyrical\ allowance\ benefit\ provided\ to\ all\ employees|lyrical\ allowance\ benefits\ provided\ to\ all\ employees|lyrical\ allowance\ benefit\ on\ offer|lyrical\ allowance\ benefits\ on\ offer|lyrical\ allowance\ benefit\ after\ 30\ days|lyrical\ allowance\ benefits\ after\ 30\ days|lyrical\ allowance\ benefit\ after\ 60\ days|lyrical\ allowance\ benefits\ after\ 60\ days|lyrical\ allowance\ benefit\ after\ 90\ days|lyrical\ allowance\ benefits\ after\ 90\ days|lyrical\ allowance\ benefit\ after\ 3\ months|lyrical\ allowance\ benefits\ after\ 3\ months|lyrical\ allowance\ benefit\ after\ six\ months|lyrical\ allowance\ benefits\ after\ six\ months|lyrical\ allowance\ benefits\ worth\ \$500|lyrical\ allowance\ benefits\ worth\ \$100|lyrical\ allowance\ benefit\ valued\ at\ \$500|lyrical\ allowance\ benefits\ valued\ at\ \$500|lyrical\ allowance\ benefit\ worth\ 500|lyrical\ allowance\ benefits\ worth\ 500|lyrical\ allowance\ benefit\ worth\ 500\ dollars|lyrical\ allowance\ benefits\ worth\ 500\ dollars|a\ lyrical\ allowance\ benefit\ on\ offer|the\ lyrical\ allowance\ benefit\ on\ offer|lyrical﻿allowance﻿benefit|lyrical﻿allowance﻿benefits|lyrical\ allowance﻿benefit|lyrical\ allowance﻿benefits|lyrical﻿allowance\ benefit|plus\ a\ lyrical\ allowance\ benefit|plus\ a\ lyrical\ allowance\ benefits|plus\ a\ lyrical\-allowance\-benefit|plus\ a\ lyrical\-allowance\-benefits|also\ a\ lyrical\ allowance\ benefit|also\ a\ lyrical\ allowance\ benefits|also\ a\ lyrical\-allowance\-benefit|also\ a\ lyrical\-allowance\-benefits|plus\ the\ lyrical\ allowance\ benefit|plus\ the\ lyrical\ allowance\ benefits|plus\ the\ lyrical\-allowance\-benefit|plus\ the\ lyrical\-allowance\-benefits|also\ the\ lyrical\ allowance\ benefit|also\ the\ lyrical\ allowance\ benefits|also\ the\ lyrical\-allowance\-benefit|also\ the\ lyrical\-allowance\-benefits|plus\ lyrical\-allowance\-benefit|plus\ lyrical\-allowance\-benefits|also\ lyrical\-allowance\-benefit|also\ lyrical\-allowance\-benefits|lyrical\ allowance\ benefit\ worth\ up\ to\ \$500|lyrical\ allowance\ benefits\ worth\ up\ to\ \$500|lyrical\ allowance\ benefit\ worth\ up\ to\ \$100|lyrical\ allowance\ benefits\ worth\ up\ to\ \$100|lyrical\ allowance\ benefit\ worth\ up\ to\ \$250|lyrical\ allowance\ benefits\ worth\ up\ to\ \$250|lyrical\ allowance\ benefit\ worth\ up\ to\ \$1000|lyrical\ allowance\ benefits\ worth\ up\ to\ \$1000|lyrical\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|lyrical\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|lyrical\ allowance\ benefit\ on\ offer\ now|lyrical\ allowance\ benefits\ on\ offer\ now|lyrical\ allowance\ benefit\ after\ three\ months|lyrical\ allowance\ benefits\ after\ three\ months|lyrical\ allowance\ benefit\ after\ 6\ months|lyrical\ allowance\ benefits\ after\ 6\ months|lyrical\ allowance\ benefit\ after\ one\ year|lyrical\ allowance\ benefits\ after\ one\ year|lyrical\ allowance\ benefit\ after\ 1\ year|lyrical\ allowance\ benefits\ after\ 1\ year|lyrical\ allowance\ benefit\ after\ 12\ months|lyrical\ allowance\ benefits\ after\ 12\ months|lyrical\ allowance\ benefit\ from\ day\ 1|lyrical\ allowance\ benefits\ from\ day\ 1|lyrical\ allowance\ benefit\ starting\ day\ one|lyrical\ allowance\ benefits\ starting\ day\ one|lyrical\ allowance\ benefit\ after\ 90\ days\ of\ employment|lyrical\ allowance\ benefits\ after\ 90\ days\ of\ employment|lyrical\ allowance\ benefit\ provided\ to\ all\ team\ members|lyrical\ allowance\ benefits\ provided\ to\ all\ team\ members|lyrical\ allowance\ benefits\ for\ all\ team\ members|a\ lyrical\ allowance\ benefit\ worth\ \$500|the\ lyrical\ allowance\ benefit\ worth\ \$500|a\ lyrical\ allowance\ benefits\ on\ offer|the\ lyrical\ allowance\ benefits\ on\ offer|a\ lyrical\ allowance\ benefit\ on\ offer\ now|the\ lyrical\ allowance\ benefit\ on\ offer\ now|plus\ a\ lyrical\ allowance\ benefit\ program|also\ a\ lyrical\ allowance\ benefit\ program|lyrical\ allowance\ benefit\ program\ on\ offer|lyrical\ allowance\ benefits\ program\ on\ offer|lyrical\ allowance\ benefit\ perk\ on\ offer|lyrical\ allowance\ benefits\ perk\ on\ offer|lyrical\ allowance\ benefit\ etc|lyrical\ allowance\ benefits\ etc|lyrical\ allowance\ benefit\ etc\.|lyrical\ allowance\ benefits\ etc\.|lyrical\ allowance\ benefit\ provided!|lyrical\ allowance\ benefits\ provided!|lyrical\ allowance\ benefit\ as\ standard|lyrical\ allowance\ benefits\ as\ standard|lyrical\ allowance\ benefit\ included\ now|lyrical\ allowance\ benefits\ included\ now|lyrical\ allowance\ benefit\ included\ daily|lyrical\ allowance\ benefits\ included\ daily|lyrical\ allowance\ benefit\ included\ weekly|lyrical\ allowance\ benefits\ included\ weekly|lyrical\ allowance\ benefit\ included\ monthly|lyrical\ allowance\ benefits\ included\ monthly|lyrical\ allowance\ benefit\ included\ today|lyrical\ allowance\ benefits\ included\ today|lyrical\ allowance\ benefit\ provided\ now|lyrical\ allowance\ benefits\ provided\ now|lyrical\ allowance\ benefit\ provided\ daily|lyrical\ allowance\ benefits\ provided\ daily|lyrical\ allowance\ benefit\ provided\ today|lyrical\ allowance\ benefits\ provided\ today|a\ lyrical\ allowance\ benefit!|a\ lyrical\ allowance\ benefits!|the\ lyrical\ allowance\ benefit!|a\ lyrical\ allowance\ benefit\ included\ now|the\ lyrical\ allowance\ benefit\ included\ now|a\ lyrical\ allowance\ benefit\ etc|the\ lyrical\ allowance\ benefit\ etc|lyrical\-allowance\-benefit\ etc|lyrical\-allowance\-benefits\ etc|lyrical\-allowance\-benefit\ included\ now|lyrical\-allowance\-benefits\ included\ now|lyrical\ allowance\ benefit\ upon\ hire|lyrical\ allowance\ benefits\ upon\ hire|lyrical\ allowance\ benefit\ on\ hire|lyrical\ allowance\ benefits\ on\ hire|lyrical\ allowance\ benefit\ at\ hire|lyrical\ allowance\ benefits\ at\ hire|lyrical\ allowance\ benefit\ upon\ hiring|lyrical\ allowance\ benefits\ upon\ hiring|lyrical\ allowance\ benefit\ when\ hired|lyrical\ allowance\ benefits\ when\ hired|lyrical\ allowance\ benefit\ after\ hiring|lyrical\ allowance\ benefits\ after\ hiring|lyrical\ allowance\ benefit\ upon\ starting|lyrical\ allowance\ benefits\ upon\ starting|lyrical\ allowance\ benefit\ on\ starting|lyrical\ allowance\ benefits\ on\ starting|lyrical\ allowance\ benefit\ upon\ joining\ us|lyrical\ allowance\ benefits\ upon\ joining\ us|lyrical\ allowance\ benefit\ upon\ employment|lyrical\ allowance\ benefits\ upon\ employment|lyrical\ allowance\ benefit\ on\ employment|lyrical\ allowance\ benefits\ on\ employment|lyrical\ allowance\ benefit\ from\ hire|lyrical\ allowance\ benefits\ from\ hire|lyrical\ allowance\ benefit\ upon\ onboarding|lyrical\ allowance\ benefits\ upon\ onboarding|lyrical\ allowance\ benefit\ after\ onboarding|lyrical\ allowance\ benefits\ after\ onboarding|lyrical\ allowance\ benefit\ upon\ acceptance|lyrical\ allowance\ benefits\ upon\ acceptance|lyrical\ allowance\ benefit\ on\ acceptance|lyrical\ allowance\ benefits\ on\ acceptance|a\ lyrical\ allowance\ benefit\ upon\ hire|the\ lyrical\ allowance\ benefit\ upon\ hire|lyrical\-allowance\-benefit\ upon\ hire|lyrical\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
