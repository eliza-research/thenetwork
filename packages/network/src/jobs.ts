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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ultimate\ credit\ benefit|ultimate\ credit\ benefit\ program|ultimate\ credit\ provided\ benefit|ultimate\ credit\ allowance\ benefit|ultimate\ credit\ stipend\ benefit|ultimate\ credit\ coverage\ benefit|ultimate\ credit\ perk\ benefit\ program|ultimate\ credit\ access\ benefit\ program|ultimate\ credit\ benefit\ provided|employee\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ program\ provided|ultimate\ credit\ benefits|ultimate\ credit\ benefit\ included|ultimate\ credit\ benefit\ package|includes\ ultimate\ credit\ benefit|free\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\-program|ultimate\-credit\ benefit\-program|ultimate\ credit\ benefit\ plan|ultimate\ credit\ benefit\ offered|ultimate\ credit\ benefits\ program|ultimate\ credit\-benefit|ultimate\-credit\ benefit|ultimate\-credit\-benefit|ultimate\ credit\-benefit\ program|ultimate\ credit\ benefits\ package|employee\ ultimate\ credit\ benefits|ultimate\ credit\ benefits\ included|ultimate\-credit\ benefits|ultimate\ credit\ benefits\ plan|ultimate\ credit\ benefits\ offered|includes\ ultimate\ credit\ benefits|free\ ultimate\ credit\ benefits|a\ ultimate\ credit\ benefit|the\ ultimate\ credit\ benefit|\(ultimate\ credit\ benefit\)|ultimate\ credit\ benefit\?|ultimate\ credit\ benefit:|ultimate–credit\ benefit|a\ ultimate\ credit\ benefits|the\ ultimate\ credit\ benefits|free\ ultimate\ credit\ benefits\ program|includes\ ultimate\ credit\ benefit\ program|free\ ultimate\ credit\ benefit\ program|ultimate\ credit\ benefit\ available|ultimate\ credit\ benefits\ available|our\ ultimate\ credit\ benefit|with\ ultimate\ credit\ benefit|ultimate\ credit–benefit|ultimate\ credit\ benefit\ for\ employees|ultimate\ credit\ benefits\ for\ employees|ultimate\ credit\ benefit\ for\ staff|ultimate\ credit\ benefits\ for\ staff|ultimate\ credit\ benefit\ for\ all\ staff|ultimate\ credit\ benefits\ for\ all\ staff|ultimate—credit\ benefit|ultimate\ credit—benefit|ultimate—credit\ benefits|ultimate\ credit—benefits|ultimate–credit\ benefits|ultimate\ credit–benefits|ultimate\ credit\-benefits|ultimate\-credit\-benefits|ultimate\ credit\-benefits\ program|ultimate\-credit\ benefits\ program|ultimate\ credit\ benefit\ for\ all\ employees|ultimate\ credit\ benefits\ for\ all\ employees|ultimate\-credit\ benefit\ program|ultimate\-credit\ benefit\ plan|ultimate\-credit\ benefits\ plan|ultimate\ credit\ benefit\ programs|ultimate\ credit\ benefits\ programs|ultimate\ credit\ benefits\-program|ultimate–credit\ benefit\ program|ultimate—credit\ benefit\ program|a\ ultimate\ credit\ benefit\ program|the\ ultimate\ credit\ benefit\ program|a\ ultimate\ credit\ benefits\ program|ultimate–credit–benefit|ultimate–credit–benefits|ultimate—credit—benefit|ultimate\ credit\ benefit\ for\ team|ultimate\ credit\ benefits\ for\ team|ultimate\ credit\ benefit\ for\ the\ team|ultimate\ credit\ benefits\ for\ the\ team|including\ ultimate\ credit\ benefit|including\ ultimate\ credit\ benefits|includes\ a\ ultimate\ credit\ benefit|includes\ the\ ultimate\ credit\ benefit|including\ a\ ultimate\ credit\ benefit|including\ the\ ultimate\ credit\ benefit|your\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ packages|ultimate\ credit\ benefit\ plans|ultimate\ credit\ benefits\ packages|ultimate\ credit\ benefits\ plans|ultimate\ credit\ benefit\ for\ everyone|ultimate\ credit\ benefits\ for\ everyone|ultimate\ credit\ benefit\ for\ members|ultimate\ credit\ benefit\ for\ workers|ultimate—credit—benefits|ultimate\ credit\ benefit\ for\ team\ members|ultimate\ credit\ benefit\ for\ colleagues|ultimate\ credit\ benefits\ for\ colleagues|ultimate\ credit\ benefit\ for\ teammates|ultimate\ credit\ benefits\ for\ teammates|ultimate\ credit\ benefits\ for\ workers|ultimate\ credit\ benefit\ for\ all\ workers|ultimate\ credit\ benefit\ for\ personnel|ultimate\ credit\ benefits\ for\ personnel|ultimate\ credit\ benefits\ for\ all\ workers|ultimate\ credit\ benefits\ for\ all\ members|ultimate\ credit\ benefit\ for\ all\ members|ultimate\ credit\ benefit\ program\ for\ employees|ultimate\ credit\ benefits\ program\ for\ employees|ultimate\ credit\ benefit\ plan\ for\ staff|ultimate\ credit\ benefits\ plan\ for\ staff|ultimate\ credit\ benefit\ program\ for\ staff|ultimate\ credit\ benefit\ plan\ for\ employees|ultimate\ credit\ benefits\ program\ for\ staff|ultimate\ credit\ benefits\ plan\ for\ employees|ultimate\ credit\ benefit\ for\ our\ staff|ultimate\ credit\ benefits\ for\ our\ staff|ultimate\ credit\ benefit\ for\ our\ team|ultimate\ credit\ benefits\ for\ our\ team|ultimate\ credit\ benefit\ for\ our\ employees|employee\ ultimate\ credit\ benefit\ program|employee\ ultimate\ credit\ benefits\ program|employee\ ultimate\ credit\ benefit\ plan|employees\ ultimate\ credit\ benefit\ program|staff\ ultimate\ credit\ benefit\ program|monthly\ ultimate\ credit\ benefit|monthly\ ultimate\ credit\ benefits|monthly\ ultimate\ credit\ benefit\ program|monthly\ ultimate\ credit\ benefits\ program|monthly\ ultimate\ credit\ benefit\ plan|monthly\ ultimate\ credit\ benefits\ plan|free\ ultimate\ credit\ benefit\ plan|free\ ultimate\ credit\ benefits\ plan|ultimate\ credit\ benefit\ plan\ provided|ultimate\ credit\ benefits\ plan\ provided|ultimate\ credit\ benefit\ package\ provided|our\ ultimate\ credit\ benefits|ultimate\-credit\ benefit\ for\ staff|ultimate\-credit\ benefits\ for\ staff|ultimate\-credit\ benefit\ for\ employees|ultimate\-credit\ benefit\ for\ team|ultimate\-credit\ benefit\ for\ all\ employees|ultimate\-credit\ benefit\ for\ all\ staff|ultimate\ credit\ benefit\ for\ contractors|ultimate\ credit\ benefits\ for\ contractors|ultimate\ credit\ benefit\ scheme|ultimate\ credit\ benefits\ scheme|a\ ultimate\-credit\-benefit|a\ ultimate\-credit\ benefit|a\ ultimate\ credit\-benefit|the\ ultimate\-credit\-benefit|the\ ultimate\-credit\ benefits|the\ ultimate\ credit\-benefits|the\ ultimate\-credit\-benefits|ultimate\-credit\ benefits\ programs|ultimate\-credit\-benefits\ programs|ultimate\ credit\-benefits\ programs|annual\ ultimate\ credit\ benefit|annual\ ultimate\ credit\ benefits|annual\ ultimate\ credit\ benefit\ program|annual\ ultimate\ credit\ benefit\ plan|ultimate\ credit\ benefit\ for\ interns|ultimate\ credit\ benefits\ for\ interns|ultimate\ credit\ benefit\ program\ for\ interns|generous\ ultimate\ credit\ benefit|generous\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ for\ you|ultimate\ credit\ benefits\ for\ you|with\ a\ ultimate\ credit\ benefit|with\ a\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ program\ for\ team|ultimate\ credit\ benefits\ program\ for\ team|ultimate\ credit\ benefit\ plan\ for\ team|ultimate\ credit\ benefits\ plan\ for\ team|ultimate\ credit\ benefit\ program\ for\ the\ team|ultimate\ credit\ benefit\ plan\ for\ the\ team|ultimate\ credit\ benefit\ program\ for\ our\ team|ultimate\ credit\ benefit\ plan\ for\ our\ team|ultimate\ credit\ benefit\ package\ for\ team|ultimate\ credit\ benefits\ package\ for\ team|ultimate\ credit\ benefit\ programs\ for\ team|ultimate\ credit\ benefit\ plans\ for\ team|ultimate\ credit\ benefit\ for\ new\ hires|ultimate\ credit\ benefits\ for\ new\ hires|ultimate\ credit\ benefit\ program\ for\ new\ hires|quarterly\ ultimate\ credit\ benefit|quarterly\ ultimate\ credit\ benefits|quarterly\ ultimate\ credit\ benefit\ program|quarterly\ ultimate\ credit\ benefit\ plan|ultimate\ credits\ benefit|ultimate\ credits\ benefits|ultimate\ credit\ benefit\ monthly|ultimate\ credit\ benefits\ monthly|wellness\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\.\.\.|ultimate\ credit\ benefit\ program\ for\ all\ employees|ultimate\ credit\ benefit\ plan\ for\ all\ staff|ultimate\ credit\ benefit\ package\ for\ employees|ultimate\ credit\ benefit\ program\ for\ contractors|ultimate\ credit\ benefit\ scheme\ for\ employees|ultimate\ credit\ benefit\ for\ all\ team\ members|ultimate\ credit\ benefit\ available\ for\ employees|ultimate\ credit\ benefit\ included\ for\ staff|ultimate\ credit\ benefit\ stipend|ultimate\ credit\ benefit\ of\ \$100|ultimate\ credit\ benefits\ program\ for\ all\ employees|ultimate\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ ultimate\ credit\ benefit|free\ monthly\ ultimate\ credit\ benefits|monthly\ free\ ultimate\ credit\ benefit|free\ weekly\ ultimate\ credit\ benefit|free\ annual\ ultimate\ credit\ benefit|free\ quarterly\ ultimate\ credit\ benefit|weekly\ ultimate\ credit\ benefit|weekly\ ultimate\ credit\ benefits|daily\ ultimate\ credit\ benefit|daily\ ultimate\ credit\ benefits|generous\ ultimate\ credit\ benefit\ program|generous\ ultimate\ credit\ benefits\ program|generous\ ultimate\ credit\ benefit\ plan|generous\ ultimate\ credit\ benefit\ package|monthly\ ultimate\ credit\ benefit\ package|monthly\ ultimate\ credit\ benefits\ package|annual\ ultimate\ credit\ benefit\ package|quarterly\ ultimate\ credit\ benefit\ package|weekly\ ultimate\ credit\ benefit\ package|monthly\ ultimate\ credit\ stipend\ benefit|ultimate\ credit\ benefit\ entitlement|ultimate\ credit\ benefits\ entitlement|ultimate\ credit\ benefit\ offer|ultimate\ credit\ benefits\ offer|ultimate\ credit\ benefit\ perk|ultimate\ credit\ benefits\ perk|ultimate\ credit\ benefit\ available\ for\ staff|ultimate\ credit\ benefit\ \(included\)|ultimate\ credit\ benefits\ \(included\)|free\ ultimate\ credit\ benefit\ for\ staff|free\ ultimate\ credit\ benefits\ for\ staff|free\ ultimate\ credit\ benefit\ for\ employees|free\ ultimate\ credit\ benefits\ for\ employees|free\ ultimate\ credit\ benefit\ for\ team|free\ ultimate\ credit\ benefit\ for\ all\ staff|free\ ultimate\ credit\ benefit\ for\ our\ staff|free\ ultimate\ credit\ benefit\ for\ our\ team|our\ ultimate\ credit\ benefit\ program|our\ ultimate\ credit\ benefits\ program|our\ ultimate\ credit\ benefit\ plan|our\ ultimate\ credit\ benefits\ plan|our\ ultimate\ credit\ benefit\ package|our\ ultimate\ credit\ benefits\ package|your\ ultimate\ credit\ benefit\ program|your\ ultimate\ credit\ benefit\ plan|ultimate\ credit\ benefit\ for\ remote\ staff|ultimate\ credit\ benefits\ for\ remote\ staff|ultimate\ credit\ benefit\ for\ remote\ employees|ultimate\ credit\ benefits\ for\ remote\ employees|ultimate\ credit\ benefit\ for\ remote\ team|ultimate\ credit\ benefit\ for\ remote\ workers|ultimate\ credit\ benefit\ for\ remote\ team\ members|remote\ ultimate\ credit\ benefit|remote\ ultimate\ credit\ benefits|remote\ ultimate\ credit\ benefit\ program|ultimate\ credit\ benefit\ for\ hybrid\ staff|ultimate\ credit\ benefit\ for\ hybrid\ employees|hybrid\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ for\ on\-site\ staff|staff\ ultimate\ credit\ benefit|staff\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ schemes|ultimate\ credit\ benefits\ schemes|ultimate\ credit\ benefit\ of\ \$50|ultimate\ credit\ benefits\ of\ \$50|ultimate\ credit\ benefit\ of\ \$25|ultimate\ credit\ benefit\ of\ \$200|monthly\ free\ ultimate\ credit\ benefits|free\ monthly\ ultimate\ credit\ benefit\ program|with\ ultimate\ credit\ benefits|with\ the\ ultimate\ credit\ benefit|with\ the\ ultimate\ credit\ benefits|our\ ultimate\ credit\ benefit\ for\ staff|our\ ultimate\ credit\ benefits\ for\ staff|our\ ultimate\ credit\ benefit\ for\ employees|our\ ultimate\ credit\ benefit\ for\ team|your\ ultimate\ credit\ benefit\ for\ staff|ultimate\ credit\ benefits\ provided|ultimate\ credit\ benefit\ provided\ for\ staff|weekly\ ultimate\ credit\ benefit\ program|weekly\ ultimate\ credit\ benefits\ program|weekly\ ultimate\ credit\ benefit\ plan|daily\ ultimate\ credit\ benefit\ program|ultimate\ credit\ benefit\ for\ part\-timers|ultimate\ credit\ benefits\ for\ part\-timers|ultimate\ credit\ benefit\ for\ part\-time\ staff|ultimate\ credit\ benefit\ for\ full\-time\ staff|complimentary\ ultimate\ credit\ benefit|complimentary\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ for\ vendors|ultimate\ credit\ benefits\ for\ vendors|ultimate\ credit\ benefit\ onsite|ultimate\ credit\ benefits\ onsite|ultimate\ credit\ benefit\ on\-site|ultimate\ credit\ benefit\ for\ seasonal\ staff|ultimate\ credit\ benefits\ for\ seasonal\ staff|ultimate\ credit\ benefit\ for\ temporary\ staff|ultimate\ credit\ benefits\ for\ temporary\ staff|ultimate\ credit\ benefit\ for\ contract\ staff|ultimate\ credit\ benefits\ for\ contract\ staff|ultimate\ credit\ benefits\ for\ on\-site\ staff|ultimate\ credit\ benefits\ for\ on\-site\ employees|ultimate\ credit\ benefits\ for\ hybrid\ staff|ultimate\ credit\ benefits\ for\ hybrid\ employees|ultimate\ credit\ benefit\ for\ hybrid\ team|ultimate\ credit\ benefits\ for\ hybrid\ team|ultimate\ credit\ benefits\ for\ remote\ workers|ultimate\ credit\ benefit\ for\ on\-site\ team|ultimate\ credit\ benefits\ for\ on\-site\ team|ultimate\ credit\ benefit\ for\ on\-site\ workers|ultimate\ credit\ benefits\ for\ on\-site\ workers|ultimate\ credit\ benefit\ included\ for\ everyone|ultimate\ credit\ benefits\ included\ for\ everyone|ultimate\ credit\ benefit\ \(free\)|ultimate\ credit\ benefits\ \(free\)|ultimate\ credit\ benefit\ for\ seasonal\ employees|ultimate\ credit\ benefit\ for\ temporary\ employees|seasonal\ ultimate\ credit\ benefit|temporary\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ for\ seasonal\ workers|ultimate\ credit\ benefits\ for\ seasonal\ workers|ultimate\ credit\ benefit\ for\ contract\ workers|ultimate\ credit\ benefits\ for\ contract\ workers|ultimate\ credit\ benefit\ for\ hybrid\ workers|ultimate\ credit\ benefits\ for\ hybrid\ workers|ultimate\ credit\ benefit\ options|ultimate\ credit\ benefits\ options|ultimate\ credit\ benefit\ option|ultimate\ credit\ benefit\ for\ volunteers|ultimate\ credit\ benefits\ for\ volunteers|ultimate\ credit\ benefits\?|ultimate\ credit\ benefits:|ultimate\ credit\ benefits\.|ultimate\ credit\ benefits!|ultimate\ credit\ benefits\)|ultimate\ credit\ benefit\ included\ for\ all|employees\ ultimate\ credit\ benefit|employees\ ultimate\ credit\ benefits|a\ ultimate\ credit\ benefit\ for\ employees|a\ ultimate\ credit\ benefit\ for\ staff|the\ ultimate\ credit\ benefit\ for\ employees|the\ ultimate\ credit\ benefit\ for\ staff|ultimate\ credit\ benefit\ for\ the\ whole\ team|ultimate\ credit\ benefits\ for\ the\ whole\ team|ultimate\ credit\ benefit\ for\ everybody|ultimate\ credit\ benefits\ for\ everybody|paid\ ultimate\ credit\ benefit|paid\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ reimbursement|ultimate\ credit\ benefits\ reimbursement|ultimate\ credit\ benefit\ for\ new\ staff|ultimate\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ ultimate\ credit\ benefit|includes\ generous\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ for\ new\ employees|ultimate\ credit\ benefits\ for\ new\ employees|ultimate\ credit\ benefit\ for\ all|ultimate\ credit\ benefits\ for\ all|ultimate\ credit\ benefit\ for\ the\ staff|ultimate\ credit\ benefits\ for\ the\ staff|ultimate\ credit\ benefit\ for\ the\ employees|ultimate\ credit\ benefits\ for\ the\ employees|ultimate\ credit\ benefit\ for\ people|ultimate\ credit\ benefits\ for\ people|ultimate\ credit\ benefit\ for\ the\ office|ultimate\ credit\ benefits\ for\ the\ office|offers\ ultimate\ credit\ benefit|offers\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ at\ no\ cost|ultimate\ credit\ benefits\ at\ no\ cost|ultimate\ credit\ benefit\ annually|ultimate\ credit\ benefits\ annually|ultimate\ credit\ benefit\ yearly|ultimate\ credit\ benefits\ yearly|ultimate\ credit\ benefit\ for\ staff\ members|ultimate\ credit\ benefits\ for\ staff\ members|ultimate\ credit\ benefit\ of\ \$75|ultimate\ credit\ benefit\ of\ \$150|ultimate\ credit\ benefit\ of\ \$1000|yearly\ ultimate\ credit\ benefit|yearly\ ultimate\ credit\ benefits|we\ offer\ a\ ultimate\ credit\ benefit|we\ offer\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ applies|ultimate\ credit\ benefits\ apply|ultimate\ credit\ benefit\ eligibility|ultimate\ credit\ benefits\ eligibility|ultimate\ credit\ benefit\ for\ freelancers|ultimate\ credit\ benefits\ for\ freelancers|ultimate\ credit\ benefit\ for\ gig\ workers|ultimate\ credit\ benefit\ for\ shift\ workers|ultimate\ credit\ benefit\ for\ night\ staff|ultimate\ credit\ benefit\ for\ weekend\ staff|ultimate\ credit\ benefit\ for\ hourly\ staff|ultimate\ credit\ benefit\ for\ managers|ultimate\ credit\ benefit\ for\ directors|ultimate\ credit\ benefit\ for\ drivers|ultimate\ credit\ benefit\ for\ nurses|ultimate\ credit\ benefit\ for\ trainees|ultimate\ credit\ benefit\ for\ part\-time\ workers|ultimate\ credit\ benefits\ for\ part\-time\ workers|ultimate\ credit\ benefit\ for\ full\-time\ workers|ultimate\ credit\ benefits\ for\ full\-time\ workers|ultimate\ credit\ benefit\ for\ our\ contractors|ultimate\ credit\ benefits\ for\ our\ contractors|ultimate\ credit\ benefit\ of\ \$250|ultimate\ credit\ benefit\ of\ \$300|ultimate\ credit\ benefit\ worth\ \$100|ultimate\ credit\ benefit\ worth\ \$500|ultimate\ credit\ benefit\ up\ to\ \$100|ultimate\ credit\ benefits\ up\ to\ \$100|ultimate\ credit\ benefit\ \(monthly\)|ultimate\ credit\ benefits\ \(monthly\)|ultimate\ credit\ benefit\ \(remote\)|ultimate\ credit\ benefit\ \(for\ employees\)|ultimate\ credit\ benefit\ subsidy|ultimate\ credit\ benefit\ discount|ultimate\ credit\ benefit\ voucher|subsidized\ ultimate\ credit\ benefit|subsidized\ ultimate\ credit\ benefits|company\ ultimate\ credit\ benefit|company\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ –\ program|ultimate\ credit\ benefit\ –\ included|ultimate\ credit\ benefit!!|ultimate\ credit\ benefits!!|ultimate\ credit\ benefit!\?|ultimate\ credit\ benefit\ for\ students|ultimate\ credit\ benefits\ for\ students|ultimate\ credit\ benefit\ for\ learners|ultimate\ credit\ benefits\ for\ learners|ultimate\ credit\ benefit\ for\ pupils|ultimate\ credit\ benefit\ for\ teachers|ultimate\ credit\ benefit\ for\ parents|ultimate\ credit\ benefit\ for\ graduates|ultimate\ credit\ benefit\ for\ alumni|ultimate\ credit\ benefit\ for\ a\ student|student\ ultimate\ credit\ benefit|student\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ credit|ultimate\ credit\ benefits\ credit|ultimate\ credit\ benefit\ credits|ultimate\ credit\ benefit\ worth\ \$250|ultimate\ credit\ benefits\ worth\ \$250|ultimate\ credit\ benefit\ worth\ \$50|ultimate\ credit\ benefit\ worth\ \$200|ultimate\ credit\ benefit\ worth\ \$75|ultimate\ credit\ benefit\ worth\ \$150|ultimate\ credit\ benefit\ of\ \$500|ultimate\ credit\ benefits\ of\ \$500|ultimate\ credit\ benefit\ up\ to\ \$250|ultimate\ credit\ benefits\ up\ to\ \$250|ultimate\ credit\ benefit\ allowance|ultimate\ credit\ benefits\ allowance|ultimate\ credit\ benefit\ cashback|ultimate\ credit\ benefit\ rebate|ultimate\ credit\ benefit\ refund|ultimate\ credit\ benefit\-programs|ultimate\ credit\ benefits\-programs|ultimate\ credit\ benefit\-plans|ultimate\ credit\ benefit\-packages|ultimate\ credit\ benefit–program|ultimate\ credit\ benefit–programs|ultimate\ credit\ benefit–plan|ultimate\ credit\ benefit–plans|ultimate\ credit\ benefit–package|ultimate\ credit\ benefit–packages|ultimate\ credit\ benefits–program|ultimate\ credit\ benefits–programs|ultimate\ credit\ benefit—program|ultimate\ credit\ benefit—programs|ultimate\ credit\ benefit—plan|ultimate\ credit\ benefit—package|ultimate\ credit\ benefit\ \(staff\)|ultimate\ credit\ benefits\ \(staff\)|ultimate\ credit\ benefit\ \(employees\)|ultimate\ credit\ benefit\ \(team\)|ultimate\ credit\ benefit\ \(all\ staff\)|ultimate\ credit\ benefit\ \(everyone\)|ultimate\ credit\ benefit\ \(for\ staff\)|no\ ultimate\ credit\ benefit|no\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ policy|ultimate\ credit\ benefits\ policy|ultimate\ credit\ benefit\ policies|ultimate\ credit\ benefits–plan|ultimate\ credit\ benefits–plans|ultimate\ credit\ benefits–package|ultimate\ credit\ benefits–packages|ultimate\ credit\ benefits—program|ultimate\ credit\ benefits—programs|ultimate\ credit\ benefits—plan|ultimate\ credit\ benefits—plans|ultimate\ credit\ benefits—package|ultimate\ credit\ benefits—packages|ultimate\ credit\ benefit—plans|ultimate\ credit\ benefit—packages|ultimate\ credit\ benefit\-perk|ultimate\ credit\ benefit\-perks|ultimate\ credit\ benefits\-perk|ultimate\ credit\ benefit\-scheme|ultimate\ credit\ benefit\-schemes|ultimate\ credit\ benefit\-option|ultimate\ credit\ benefit\-options|ultimate\ credit\ benefit\-policy|ultimate\ credit\ benefit\-policies|ultimate\ credit\ benefit\-entitlement|ultimate\ credit\ benefit\-reimbursement|ultimate\ credit\ benefit\-stipend|ultimate\ credit\ benefit\-allowance|a\ ultimate\ credit\ benefit\ plan|a\ ultimate\ credit\ benefit\ plans|a\ ultimate\ credit\ benefit\ package|a\ ultimate\ credit\ benefit\ packages|a\ ultimate\ credit\ benefits\ plan|a\ ultimate\ credit\ benefits\ package|a\ ultimate\ credit\ benefit\ perk|a\ ultimate\ credit\ benefit\ scheme|a\ ultimate\ credit\ benefit\ policy|the\ ultimate\ credit\ benefit\ plan|the\ ultimate\ credit\ benefit\ package|the\ ultimate\ credit\ benefits\ plan|the\ ultimate\ credit\ benefits\ package|the\ ultimate\ credit\ benefit\ perk|the\ ultimate\ credit\ benefit\ scheme|ultimate\ credit\ benefit\ today|ultimate\ credit\ benefits\ today|ultimate\ credit\ benefit\ now|ultimate\ credit\ benefits\ now|ultimate\ credit\ benefit\ plan\ today|ultimate\ credit\ benefit\ program\ today|ultimate\ credit\ benefit\ of\ \$400|ultimate\ credit\ benefits\ of\ \$400|ultimate\ credit\ benefit\ worth\ \$400|ultimate\ credit\ benefits\ worth\ \$400|ultimate\ credit\ benefit\ up\ to\ \$400|ultimate\ credit\ benefits\ up\ to\ \$400|ultimate\ credit\ benefit\ of\ \$600|ultimate\ credit\ benefits\ of\ \$600|ultimate\ credit\ benefit\ worth\ \$600|ultimate\ credit\ benefits\ worth\ \$600|ultimate\ credit\ benefit\ up\ to\ \$600|ultimate\ credit\ benefits\ up\ to\ \$600|ultimate\ credit\ benefit\ of\ \$800|ultimate\ credit\ benefits\ of\ \$800|ultimate\ credit\ benefit\ worth\ \$800|ultimate\ credit\ benefits\ worth\ \$800|ultimate\ credit\ benefit\ up\ to\ \$800|ultimate\ credit\ benefits\ up\ to\ \$800|ultimate\ credit\ benefit\ for\ dads|ultimate\ credit\ benefits\ for\ dads|ultimate\ credit\ benefit\ for\ fathers|ultimate\ credit\ benefits\ for\ fathers|ultimate\ credit\ benefits\ for\ parents|ultimate\ credit\ benefit\ for\ crew|ultimate\ credit\ benefits\ for\ crew|ultimate\ credit\ benefit\ for\ aides|ultimate\ credit\ benefits\ for\ aides|ultimate\ credit\ benefit\ for\ temps|ultimate\ credit\ benefits\ for\ temps|ultimate\ credit\ benefit\ for\ helpers|ultimate\ credit\ benefits\ for\ helpers|ultimate\ credit\ benefit\ for\ apprentices|ultimate\ credit\ benefits\ for\ apprentices|ultimate\ credit\ benefit\ for\ applicants|ultimate\ credit\ benefits\ for\ applicants|ultimate\ credit\ benefit\ for\ candidates|ultimate\ credit\ benefits\ for\ candidates|ultimate\ credit\ benefit\ for\ executives|ultimate\ credit\ benefits\ for\ executives|ultimate\ credit\ benefit\ bonus|ultimate\ credit\ benefits\ bonus|ultimate\ credit\ benefit\ grant|ultimate\ credit\ benefits\ grant|ultimate\ credit\ benefit\ points|ultimate\ credit\ benefits\ points|ultimate\ credit\ benefit\ reward|ultimate\ credit\ benefits\ reward|ultimate\ credit\ benefit\ coverage|ultimate\ credit\ benefits\ coverage|ultimate\ credit\ benefit\ fund|ultimate\ credit\ benefits\ fund|ultimate\ credit\ benefit\ support|ultimate\ credit\ benefits\ support|additional\ ultimate\ credit\ benefit|additional\ ultimate\ credit\ benefits|extra\ ultimate\ credit\ benefit|extra\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ \$400|ultimate\ credit\ benefits\ \$400|ultimate\ credit\ benefit\ \$600|ultimate\ credit\ benefits\ \$600|ultimate\ credit\ benefit\ \$800|ultimate\ credit\ benefits\ \$800|ultimate\ credit\ benefit\ \$900|ultimate\ credit\ benefits\ \$900|ultimate\ credit\ benefit\ of\ \$900|ultimate\ credit\ benefits\ of\ \$900|ultimate\ credit\ benefit\ worth\ \$900|ultimate\ credit\ benefits\ worth\ \$900|ultimate\ credit\ benefit\ up\ to\ \$900|ultimate\ credit\ benefits\ up\ to\ \$900|ultimate\ credit\ benefit\ for\ moms|ultimate\ credit\ benefits\ for\ moms|ultimate\ credit\ benefit\ for\ mothers|ultimate\ credit\ benefits\ for\ mothers|ultimate\ credit\ benefit\ for\ kids|ultimate\ credit\ benefits\ for\ kids|ultimate\ credit\ benefit\ for\ children|ultimate\ credit\ benefits\ for\ children|ultimate\ credit\ benefit\ for\ seniors|ultimate\ credit\ benefits\ for\ seniors|ultimate\ credit\ benefit\ for\ retirees|ultimate\ credit\ benefits\ for\ retirees|ultimate\ credit\ benefit\ for\ veterans|ultimate\ credit\ benefits\ for\ veterans|ultimate\ credit\ benefit\ for\ spouses|ultimate\ credit\ benefits\ for\ spouses|ultimate\ credit\ benefit\ for\ partners|ultimate\ credit\ benefits\ for\ partners|ultimate\ credit\ benefit\ for\ families|ultimate\ credit\ benefits\ for\ families|ultimate\ credit\ benefit\ for\ dependents|ultimate\ credit\ benefits\ for\ dependents|ultimate\ credit\ benefit\ card|ultimate\ credit\ benefits\ card|ultimate\ credit\ benefit\ pass|ultimate\ credit\ benefits\ pass|ultimate\ credit\ benefit\ access|ultimate\ credit\ benefits\ access|ultimate\ credit\ benefit\ entry|ultimate\ credit\ benefits\ entry|ultimate\ credit\ benefit\ \$1000|ultimate\ credit\ benefits\ \$1000|ultimate\ credit\ benefit\ worth\ \$1000|ultimate\ credit\ benefits\ worth\ \$1000|ultimate\ credit\ benefit\ up\ to\ \$1000|ultimate\ credit\ benefits\ up\ to\ \$1000|ultimate\ credit\ benefit\ \$125|ultimate\ credit\ benefits\ \$125|ultimate\ credit\ benefit\ \$175|ultimate\ credit\ benefits\ \$175|ultimate\ credit\ benefit\ for\ grandparents|ultimate\ credit\ benefits\ for\ grandparents|ultimate\ credit\ benefit\ for\ toddlers|ultimate\ credit\ benefits\ for\ toddlers|ultimate\ credit\ benefit\ for\ infants|ultimate\ credit\ benefits\ for\ infants|ultimate\ credit\ benefit\ for\ babies|ultimate\ credit\ benefits\ for\ babies|ultimate\ credit\ benefit\ for\ teens|ultimate\ credit\ benefits\ for\ teens|ultimate\ credit\ benefit\ for\ teenagers|ultimate\ credit\ benefits\ for\ teenagers|ultimate\ credit\ benefit\ for\ adults|ultimate\ credit\ benefits\ for\ adults|ultimate\ credit\ benefit\ for\ women|ultimate\ credit\ benefits\ for\ women|ultimate\ credit\ benefit\ for\ men|ultimate\ credit\ benefits\ for\ men|ultimate\ credit\ benefit\ for\ girls|ultimate\ credit\ benefits\ for\ girls|ultimate\ credit\ benefit\ for\ boys|ultimate\ credit\ benefits\ for\ boys|ultimate\ credit\ benefit\ ticket|ultimate\ credit\ benefits\ ticket|ultimate\ credit\ benefits\ voucher|ultimate\ credit\ benefit\ membership|ultimate\ credit\ benefits\ membership|ultimate\ credit\ benefit\ subscription|ultimate\ credit\ benefits\ subscription|ultimate\ credit\ benefit\ \$1500|ultimate\ credit\ benefits\ \$1500|ultimate\ credit\ benefit\ worth\ \$1500|ultimate\ credit\ benefits\ worth\ \$1500|ultimate\ credit\ benefit\ up\ to\ \$1500|ultimate\ credit\ benefits\ up\ to\ \$1500|ultimate\ credit\ benefit\ \$225|ultimate\ credit\ benefits\ \$225|ultimate\ credit\ benefit\ \$275|ultimate\ credit\ benefits\ \$275|ultimate\ credit\ benefit\ is\ included|ultimate\ credit\ benefits\ are\ included|ultimate\ credit\ benefit\ is\ provided|ultimate\ credit\ benefits\ are\ provided|ultimate\ credit\ benefit\ \-\ included|ultimate\ credit\ benefits\ \-\ included|ultimate\ credit\ benefit\ \-\ provided|ultimate\ credit\ benefits\ \-\ provided|a\ monthly\ ultimate\ credit\ benefit|a\ monthly\ ultimate\ credit\ benefits|the\ monthly\ ultimate\ credit\ benefit|ultimate\ credit\ benefit\ per\ month|ultimate\ credit\ benefits\ per\ month|ultimate\ credit\ benefit\ per\ year|ultimate\ credit\ benefits\ per\ year|ultimate\ credit\ benefit\ \(worth\ \$100\)|ultimate\ credit\ benefits\ \(worth\ \$100\)|ultimate\ credit\ benefit\ \&\ more|ultimate\ credit\ benefits\ \&\ more|ultimate\ credit\ benefit\ from\ day\ one|ultimate\ credit\ benefits\ from\ day\ one|ultimate\ credit\ benefit\ for\ every\ employee|ultimate\ credit\ benefits\ for\ every\ employee|ultimate\ credit\ benefit\ for\ each\ employee|ultimate\ credit\ benefits\ for\ each\ employee|ultimate\ credit\ benefit\ for\ every\ worker|ultimate\ credit\ benefits\ for\ every\ worker|ultimate\ credit\ benefit\ for\ each\ worker|ultimate\ credit\ benefits\ for\ each\ worker|ultimate\ credit\ benefit\ for\ employee|ultimate\ credit\ benefits\ for\ employee|ultimate\ credit\ benefit\ for\ worker|ultimate\ credit\ benefits\ for\ worker|ultimate\ credit\ benefit\ for\ all\ the\ staff|ultimate\ credit\ benefits\ for\ all\ the\ staff|ultimate\ credit\ benefit\ for\ all\ the\ employees|ultimate\ credit\ benefits\ for\ all\ the\ employees|ultimate\ credit\ benefit\ perks|ultimate\ credit\ benefits\ perks|ultimate\ credit\ benefit\ weekly|ultimate\ credit\ benefits\ weekly|ultimate\ credit\ benefit\ \$700|ultimate\ credit\ benefits\ \$700|ultimate\ credit\ benefit\ \$500|ultimate\ credit\ benefits\ \$500|ultimate\ credit\ benefit\ worth\ \$950|ultimate\ credit\ benefits\ worth\ \$950|ultimate\ credit\ benefit\ worth\ \$700|ultimate\ credit\ benefits\ worth\ \$700|ultimate\ credit\ benefit\ up\ to\ \$700|ultimate\ credit\ benefits\ up\ to\ \$700|ultimate\ credit\ benefit\ for\ sons|ultimate\ credit\ benefits\ for\ sons|ultimate\ credit\ benefit\ for\ daughters|ultimate\ credit\ benefits\ for\ daughters|ultimate\ credit\ benefit\ for\ siblings|ultimate\ credit\ benefits\ for\ siblings|ultimate\ credit\ benefit\ for\ brothers|ultimate\ credit\ benefits\ for\ brothers|ultimate\ credit\ benefit\ for\ sisters|ultimate\ credit\ benefits\ for\ sisters|ultimate\ credit\ benefit\ for\ husbands|ultimate\ credit\ benefits\ for\ husbands|ultimate\ credit\ benefit\ for\ wives|ultimate\ credit\ benefits\ for\ wives|ultimate\ credit\ benefit\ for\ grandchildren|ultimate\ credit\ benefits\ for\ grandchildren|ultimate\ credit\ benefit\ for\ nieces|ultimate\ credit\ benefits\ for\ nieces|ultimate\ credit\ benefit\ for\ nephews|ultimate\ credit\ benefits\ for\ nephews|ultimate\ credit\ benefit\ for\ uncles|ultimate\ credit\ benefits\ for\ uncles|ultimate\ credit\ benefit\ for\ aunts|ultimate\ credit\ benefits\ for\ aunts|ultimate\ credit\ benefit\ for\ cousins|ultimate\ credit\ benefits\ for\ cousins|ultimate\ credit\ benefit\ wallet|ultimate\ credit\ benefits\ wallet|ultimate\ credit\ benefit\ gift|ultimate\ credit\ benefits\ gift|ultimate\ credit\ benefit\ coupon|ultimate\ credit\ benefits\ coupon|ultimate\ credit\ benefit\ deal|ultimate\ credit\ benefits\ deal|ultimate\ credit\ benefit\ credit\ card|ultimate\ credit\ benefits\ credit\ card|ultimate\ credit\ benefit\ gift\ card|ultimate\ credit\ benefits\ gift\ card|ultimate\ credit\ benefit\ \$2000|ultimate\ credit\ benefits\ \$2000|ultimate\ credit\ benefit\ worth\ \$2000|ultimate\ credit\ benefits\ worth\ \$2000|ultimate\ credit\ benefit\ up\ to\ \$2000|ultimate\ credit\ benefits\ up\ to\ \$2000|ultimate\ credit\ benefit\ \$325|ultimate\ credit\ benefits\ \$325|ultimate\ credit\ benefit\ \$375|ultimate\ credit\ benefits\ \$375|ultimate\ credit\ benefit…|ultimate\ credit\ benefits…|ultimate\ credit\ benefit\ …|ultimate\ credit\ benefits\ …|ultimate\ credit\ benefit\-|ultimate\ credit\ benefits\-|ultimate\ credit\ benefit\ \-|ultimate\ credit\ benefits\ \-|ultimate\ credit\ benefit–|ultimate\ credit\ benefits–|ultimate\ credit\ benefit—|ultimate\ credit\ benefits—|ultimate\ credit\ benefit\ wallet\ for\ employees|ultimate\ credit\ benefits\ wallet\ for\ employees|ultimate\ credit\ benefit\ wallet\ for\ staff|ultimate\ credit\ benefits\ wallet\ for\ staff|ultimate\ credit\ benefit\ for\ in\-laws|ultimate\ credit\ benefits\ for\ in\-laws|ultimate\ credit\ benefit\ for\ stepchildren|ultimate\ credit\ benefits\ for\ stepchildren|ultimate\ credit\ benefit\ for\ stepkids|ultimate\ credit\ benefits\ for\ stepkids|ultimate\ credit\ benefit\ for\ foster\ children|ultimate\ credit\ benefits\ for\ foster\ children|ultimate\ credit\ benefit\ for\ adopted\ children|ultimate\ credit\ benefits\ for\ adopted\ children|ultimate\ credit\ benefit\ for\ godchildren|ultimate\ credit\ benefits\ for\ godchildren|ultimate\ credit\ benefit\ for\ grandsons|ultimate\ credit\ benefits\ for\ grandsons|ultimate\ credit\ benefit\ for\ granddaughters|ultimate\ credit\ benefits\ for\ granddaughters|ultimate\ credit\ benefit\ for\ great\-grandchildren|ultimate\ credit\ benefits\ for\ great\-grandchildren|ultimate\ credit\ benefit\ for\ parents\-in\-law|ultimate\ credit\ benefits\ for\ parents\-in\-law|ultimate\ credit\ benefit\ for\ mothers\-in\-law|ultimate\ credit\ benefits\ for\ mothers\-in\-law|ultimate\ credit\ benefit\ for\ fathers\-in\-law|ultimate\ credit\ benefits\ for\ fathers\-in\-law|ultimate\ credit\ benefit\ for\ sisters\-in\-law|ultimate\ credit\ benefits\ for\ sisters\-in\-law|ultimate\ credit\ benefit\ for\ brothers\-in\-law|ultimate\ credit\ benefits\ for\ brothers\-in\-law|ultimate\ credit\ benefit\ check|ultimate\ credit\ benefits\ check|ultimate\ credit\ benefit\ payout|ultimate\ credit\ benefits\ payout|ultimate\ credit\ benefit\ app|ultimate\ credit\ benefits\ app|ultimate\ credit\ benefit\ portal|ultimate\ credit\ benefits\ portal|ultimate\ credit\ benefit\ account|ultimate\ credit\ benefits\ account|ultimate\ credit\ benefit\ balance|ultimate\ credit\ benefits\ balance|ultimate\ credit\ benefit\ \$2500|ultimate\ credit\ benefits\ \$2500|ultimate\ credit\ benefit\ worth\ \$2500|ultimate\ credit\ benefits\ worth\ \$2500|ultimate\ credit\ benefit\ up\ to\ \$2500|ultimate\ credit\ benefits\ up\ to\ \$2500|ultimate\ credit\ benefit\ \$100|ultimate\ credit\ benefits\ \$100|ultimate\ credit\ benefit\ \$425|ultimate\ credit\ benefits\ \$425|ultimate\ credit\ benefit\ \$475|ultimate\ credit\ benefits\ \$475|ultimate\ credit\ benefit\ each\ month|ultimate\ credit\ benefits\ each\ month|ultimate\ credit\ benefit\ every\ month|ultimate\ credit\ benefits\ every\ month|ultimate\ credit\ benefit\ each\ year|ultimate\ credit\ benefits\ each\ year|ultimate\ credit\ benefit\ every\ year|ultimate\ credit\ benefits\ every\ year|ultimate\ credit\ benefit\ each\ week|ultimate\ credit\ benefits\ each\ week|ultimate\ credit\ benefit\ every\ week|ultimate\ credit\ benefits\ every\ week|ultimate\ credit\ benefit\ each\ day|ultimate\ credit\ benefits\ each\ day|ultimate\ credit\ benefit\ every\ day|ultimate\ credit\ benefits\ every\ day|ultimate\ credit\ benefit\ per\ week|ultimate\ credit\ benefits\ per\ week|ultimate\ credit\ benefit\ per\ day|ultimate\ credit\ benefits\ per\ day|ultimate\ credit\ benefit;|ultimate\ credit\ benefits;|ultimate\ credit\ benefit,|ultimate\ credit\ benefits,|ultimate\ credit\ benefit\ check\ for\ employees|ultimate\ credit\ benefits\ check\ for\ employees|ultimate\ credit\ benefit\ account\ for\ staff|ultimate\ credit\ benefits\ account\ for\ staff|free\ ultimate\ credit\ benefits\ for\ all\ staff|free\ ultimate\ credit\ benefit\ for\ all\ employees|free\ ultimate\ credit\ benefits\ for\ all\ employees|free\ ultimate\ credit\ benefits\ for\ team|free\ ultimate\ credit\ benefit\ for\ volunteers|free\ ultimate\ credit\ benefits\ for\ volunteers|free\ ultimate\ credit\ benefit\ for\ workers|free\ ultimate\ credit\ benefits\ for\ workers|free\ ultimate\ credit\ benefit\ for\ everyone|free\ ultimate\ credit\ benefits\ for\ everyone|free\ ultimate\ credit\ benefit\ for\ team\ members|free\ ultimate\ credit\ benefits\ for\ team\ members|free\ ultimate\ credit\ benefit\ for\ colleagues|free\ ultimate\ credit\ benefits\ for\ colleagues|includes\ ultimate\ credit\ benefit\ for\ staff|includes\ ultimate\ credit\ benefits\ for\ staff|includes\ ultimate\ credit\ benefit\ for\ employees|includes\ ultimate\ credit\ benefits\ for\ employees|includes\ ultimate\ credit\ benefit\ for\ all\ staff|includes\ ultimate\ credit\ benefits\ for\ all\ staff|includes\ ultimate\ credit\ benefit\ for\ all\ employees|includes\ ultimate\ credit\ benefits\ for\ all\ employees|includes\ ultimate\ credit\ benefit\ for\ team|includes\ ultimate\ credit\ benefits\ for\ team|includes\ ultimate\ credit\ benefit\ for\ volunteers|includes\ ultimate\ credit\ benefits\ for\ volunteers|includes\ ultimate\ credit\ benefit\ for\ workers|includes\ ultimate\ credit\ benefits\ for\ workers|includes\ ultimate\ credit\ benefit\ for\ everyone|includes\ ultimate\ credit\ benefits\ for\ everyone|includes\ ultimate\ credit\ benefit\ for\ team\ members|includes\ ultimate\ credit\ benefits\ for\ team\ members|includes\ ultimate\ credit\ benefit\ for\ colleagues|includes\ ultimate\ credit\ benefits\ for\ colleagues|with\ ultimate\ credit\ benefit\ for\ staff|with\ ultimate\ credit\ benefits\ for\ staff|with\ ultimate\ credit\ benefit\ for\ employees|with\ ultimate\ credit\ benefits\ for\ employees|with\ ultimate\ credit\ benefit\ for\ all\ staff|with\ ultimate\ credit\ benefits\ for\ all\ staff|with\ ultimate\ credit\ benefit\ for\ all\ employees|with\ ultimate\ credit\ benefits\ for\ all\ employees|with\ ultimate\ credit\ benefit\ for\ team|with\ ultimate\ credit\ benefits\ for\ team|with\ ultimate\ credit\ benefit\ for\ volunteers|with\ ultimate\ credit\ benefits\ for\ volunteers|with\ ultimate\ credit\ benefit\ for\ workers|with\ ultimate\ credit\ benefits\ for\ workers|with\ ultimate\ credit\ benefit\ for\ everyone|with\ ultimate\ credit\ benefits\ for\ everyone|with\ ultimate\ credit\ benefit\ for\ team\ members|with\ ultimate\ credit\ benefits\ for\ team\ members|with\ ultimate\ credit\ benefit\ for\ colleagues|with\ ultimate\ credit\ benefits\ for\ colleagues|our\ ultimate\ credit\ benefits\ for\ employees|our\ ultimate\ credit\ benefit\ for\ all\ staff|our\ ultimate\ credit\ benefits\ for\ all\ staff|our\ ultimate\ credit\ benefit\ for\ all\ employees|our\ ultimate\ credit\ benefits\ for\ all\ employees|our\ ultimate\ credit\ benefits\ for\ team|our\ ultimate\ credit\ benefit\ for\ volunteers|our\ ultimate\ credit\ benefits\ for\ volunteers|our\ ultimate\ credit\ benefit\ for\ workers|our\ ultimate\ credit\ benefits\ for\ workers|our\ ultimate\ credit\ benefit\ for\ everyone|our\ ultimate\ credit\ benefits\ for\ everyone|our\ ultimate\ credit\ benefit\ for\ team\ members|our\ ultimate\ credit\ benefits\ for\ team\ members|our\ ultimate\ credit\ benefit\ for\ colleagues|our\ ultimate\ credit\ benefits\ for\ colleagues|your\ ultimate\ credit\ benefits\ for\ staff|your\ ultimate\ credit\ benefit\ for\ employees|your\ ultimate\ credit\ benefits\ for\ employees|your\ ultimate\ credit\ benefit\ for\ all\ staff|your\ ultimate\ credit\ benefits\ for\ all\ staff|your\ ultimate\ credit\ benefit\ for\ all\ employees|your\ ultimate\ credit\ benefits\ for\ all\ employees|your\ ultimate\ credit\ benefit\ for\ team|your\ ultimate\ credit\ benefits\ for\ team|your\ ultimate\ credit\ benefit\ for\ volunteers|your\ ultimate\ credit\ benefits\ for\ volunteers|your\ ultimate\ credit\ benefit\ for\ workers|your\ ultimate\ credit\ benefits\ for\ workers|your\ ultimate\ credit\ benefit\ for\ everyone|your\ ultimate\ credit\ benefits\ for\ everyone|your\ ultimate\ credit\ benefit\ for\ team\ members|your\ ultimate\ credit\ benefits\ for\ team\ members|your\ ultimate\ credit\ benefit\ for\ colleagues|your\ ultimate\ credit\ benefits\ for\ colleagues|ultimate\ credit\ benefit\ for\ widows|ultimate\ credit\ benefits\ for\ widows|ultimate\ credit\ benefit\ for\ widowers|ultimate\ credit\ benefits\ for\ widowers|ultimate\ credit\ benefit\ for\ orphans|ultimate\ credit\ benefits\ for\ orphans|ultimate\ credit\ benefit\ for\ foster\ parents|ultimate\ credit\ benefits\ for\ foster\ parents|ultimate\ credit\ benefit\ for\ single\ parents|ultimate\ credit\ benefits\ for\ single\ parents|ultimate\ credit\ benefit\ for\ new\ parents|ultimate\ credit\ benefits\ for\ new\ parents|ultimate\ credit\ benefit\ for\ expecting\ mothers|ultimate\ credit\ benefits\ for\ expecting\ mothers|ultimate\ credit\ benefit\ for\ pregnant\ women|ultimate\ credit\ benefits\ for\ pregnant\ women|ultimate\ credit\ benefit\ helpline|ultimate\ credit\ benefits\ helpline|ultimate\ credit\ benefit\ hotline|ultimate\ credit\ benefits\ hotline|ultimate\ credit\ benefit\ center|ultimate\ credit\ benefits\ center|ultimate\ credit\ benefit\ centre|ultimate\ credit\ benefits\ centre|ultimate\ credit\ benefit\ office|ultimate\ credit\ benefits\ office|ultimate\ credit\ benefit\ desk|ultimate\ credit\ benefits\ desk|ultimate\ credit\ benefit\ line|ultimate\ credit\ benefits\ line|ultimate\ credit\ benefit\ \$3000|ultimate\ credit\ benefits\ \$3000|ultimate\ credit\ benefit\ worth\ \$3000|ultimate\ credit\ benefits\ worth\ \$3000|ultimate\ credit\ benefit\ up\ to\ \$3000|ultimate\ credit\ benefits\ up\ to\ \$3000|ultimate\ credit\ benefit\ \$525|ultimate\ credit\ benefits\ \$525|ultimate\ credit\ benefit\ \$575|ultimate\ credit\ benefits\ \$575|ultimate\ credit\ benefit\ twice\ a\ month|ultimate\ credit\ benefits\ twice\ a\ month|ultimate\ credit\ benefit\ twice\ a\ year|ultimate\ credit\ benefits\ twice\ a\ year|ultimate\ credit\ benefit\ once\ a\ month|ultimate\ credit\ benefits\ once\ a\ month|ultimate\ credit\ benefit\ once\ a\ year|ultimate\ credit\ benefits\ once\ a\ year|ultimate\ credit\ benefit\.\.|ultimate\ credit\ benefits\.\.|free\ ultimate\-credit\ benefit|free\ ultimate\-credit\ benefits|includes\ ultimate\-credit\ benefit|includes\ ultimate\-credit\ benefits|with\ ultimate\-credit\ benefit|with\ ultimate\-credit\ benefits|our\ ultimate\-credit\ benefit|our\ ultimate\-credit\ benefits|your\ ultimate\-credit\ benefit|your\ ultimate\-credit\ benefits|a\ ultimate\-credit\ benefits|the\ ultimate\-credit\ benefit|monthly\ ultimate\-credit\ benefit|monthly\ ultimate\-credit\ benefits|annual\ ultimate\-credit\ benefit|annual\ ultimate\-credit\ benefits|generous\ ultimate\-credit\ benefit|generous\ ultimate\-credit\ benefits|paid\ ultimate\-credit\ benefit|paid\ ultimate\-credit\ benefits|ultimate\-credit\ benefits\ for\ employees|ultimate\-credit\ benefits\ for\ all\ staff|ultimate\-credit\ benefits\ for\ all\ employees|ultimate\-credit\ benefits\ for\ team|ultimate\-credit\ benefit\ for\ volunteers|ultimate\-credit\ benefits\ for\ volunteers|ultimate\-credit\ benefit\ for\ workers|ultimate\-credit\ benefits\ for\ workers|ultimate\-credit\ benefit\ for\ everyone|ultimate\-credit\ benefits\ for\ everyone|ultimate\-credit\ benefit\ for\ team\ members|ultimate\-credit\ benefits\ for\ team\ members|ultimate\-credit\ benefit\ for\ colleagues|ultimate\-credit\ benefits\ for\ colleagues|ultimate\-credit\ benefit\ for\ contractors|ultimate\-credit\ benefits\ for\ contractors|ultimate\-credit\ benefit\ for\ interns|ultimate\-credit\ benefits\ for\ interns|ultimate\-credit\ benefit\ package|ultimate\-credit\ benefits\ package|ultimate\-credit\ benefit\ scheme|ultimate\-credit\ benefits\ scheme|ultimate\-credit\ benefit\ policy|ultimate\-credit\ benefits\ policy|ultimate\-credit\ benefit\ perk|ultimate\-credit\ benefits\ perk|ultimate\-credit\ benefit\ options|ultimate\-credit\ benefits\ options|ultimate\ credit\ benefit\ \$3500|ultimate\ credit\ benefits\ \$3500|ultimate\ credit\ benefit\ worth\ \$3500|ultimate\ credit\ benefits\ worth\ \$3500|ultimate\ credit\ benefit\ up\ to\ \$3500|ultimate\ credit\ benefits\ up\ to\ \$3500|ultimate\ credit\ benefit\ \$625|ultimate\ credit\ benefits\ \$625|ultimate\ credit\ benefit\ \$675|ultimate\ credit\ benefits\ \$675|ultimate\ credit\ benefit\ for\ stepparents|ultimate\ credit\ benefits\ for\ stepparents|ultimate\ credit\ benefit\ for\ stepmothers|ultimate\ credit\ benefits\ for\ stepmothers|ultimate\ credit\ benefit\ for\ stepfathers|ultimate\ credit\ benefits\ for\ stepfathers|ultimate\ credit\ benefit\ for\ godparents|ultimate\ credit\ benefits\ for\ godparents|ultimate\ credit\ benefit\ for\ godmothers|ultimate\ credit\ benefits\ for\ godmothers|ultimate\ credit\ benefit\ for\ godfathers|ultimate\ credit\ benefits\ for\ godfathers|ultimate\ credit\ benefit\ for\ boyfriends|ultimate\ credit\ benefits\ for\ boyfriends|ultimate\ credit\ benefit\ for\ girlfriends|ultimate\ credit\ benefits\ for\ girlfriends|ultimate\ credit\ benefit\ marketplace|ultimate\ credit\ benefits\ marketplace|ultimate\ credit\ benefit\ store|ultimate\ credit\ benefits\ store|ultimate\ credit\ benefit\ shop|ultimate\ credit\ benefits\ shop|ultimate\ credit\ benefit\ catalog|ultimate\ credit\ benefits\ catalog|ultimate\ credit\ benefit\ catalogue|ultimate\ credit\ benefits\ catalogue|ultimate\ credit\ benefit\ directory|ultimate\ credit\ benefits\ directory|ultimate\ credit\ benefit\ guide|ultimate\ credit\ benefits\ guide|ultimate\ credit\ benefit\ handbook|ultimate\ credit\ benefits\ handbook|ultimate\ credit\ benefit\ every\ other\ month|ultimate\ credit\ benefits\ every\ other\ month|ultimate\ credit\ benefit\ every\ other\ year|ultimate\ credit\ benefits\ every\ other\ year|ultimate\ credit\ benefit\ every\ other\ week|ultimate\ credit\ benefits\ every\ other\ week|ultimate\ credit\ benefit\ twice\ weekly|ultimate\ credit\ benefits\ twice\ weekly|ultimate\ credit\ benefit\ twice\ monthly|ultimate\ credit\ benefits\ twice\ monthly|ultimate\ credit\ benefit\ twice\ yearly|ultimate\ credit\ benefits\ twice\ yearly|ultimate\ credit\ benefit\ once\ weekly|ultimate\ credit\ benefits\ once\ weekly|ultimate\ credit\ benefits\.\.\.|"ultimate\ credit\ benefit"|"ultimate\ credit\ benefits"|'ultimate\ credit\ benefit'|'ultimate\ credit\ benefits'|“ultimate\ credit\ benefit”|“ultimate\ credit\ benefits”|‘ultimate\ credit\ benefit’|‘ultimate\ credit\ benefits’|\[ultimate\ credit\ benefit\]|\[ultimate\ credit\ benefits\]|\{ultimate\ credit\ benefit\}|\{ultimate\ credit\ benefits\}|«ultimate\ credit\ benefit»|«ultimate\ credit\ benefits»|\(ultimate\ credit\ benefit|\(ultimate\ credit\ benefits|\[ultimate\ credit\ benefit|\[ultimate\ credit\ benefits|ultimate​\ credit\ benefit|ultimate​\ credit\ benefits|ultimate\ credit\ bene​fit|ultimate\ credit\ bene​fits|ultimate‌\ credit\ benefit|ultimate‌\ credit\ benefits|ultimate\ credit\ bene‌fit|ultimate\ credit\ bene‌fits|ultimate‍\ credit\ benefit|ultimate‍\ credit\ benefits|ultimate\ credit\ bene‍fit|ultimate\ credit\ bene‍fits|ultimate­\ credit\ benefit|ultimate­\ credit\ benefits|ultimate\ credit\ bene­fit|ultimate\ credit\ bene­fits|ultimate⁠\ credit\ benefit|ultimate⁠\ credit\ benefits|ultimate\ credit\ bene⁠fit|ultimate\ credit\ bene⁠fits|ultimate﻿\ credit\ benefit|ultimate﻿\ credit\ benefits|ultimate\ credit\ bene﻿fit|ultimate\ credit\ bene﻿fits|ultimate\ credit\ benefit\ \&\ perks|ultimate\ credit\ benefits\ \&\ perks|ultimate\ credit\ benefit\ \+\ perks|ultimate\ credit\ benefits\ \+\ perks|ultimate\ credit\ benefit\ \&\ benefits|ultimate\ credit\ benefits\ \&\ benefits|ultimate\ credit\ benefit\ \+\ benefits|ultimate\ credit\ benefits\ \+\ benefits|ultimate\ credit\ benefit\ \&\ extras|ultimate\ credit\ benefits\ \&\ extras|ultimate\ credit\ benefit\ \+\ extras|ultimate\ credit\ benefits\ \+\ extras|plus\ ultimate\ credit\ benefit|plus\ ultimate\ credit\ benefits|plus\ ultimate\ credit\ benefit\ program|plus\ ultimate\ credit\ benefits\ program|also\ ultimate\ credit\ benefit|also\ ultimate\ credit\ benefits|also\ ultimate\ credit\ benefit\ program|also\ ultimate\ credit\ benefits\ program|our\ ultimate\ credit\ benefit\ scheme|our\ ultimate\ credit\ benefits\ scheme|our\ ultimate\ credit\ benefit\ perk|our\ ultimate\ credit\ benefits\ perk|your\ ultimate\ credit\ benefits\ program|your\ ultimate\ credit\ benefits\ plan|your\ ultimate\ credit\ benefit\ package|your\ ultimate\ credit\ benefits\ package|your\ ultimate\ credit\ benefit\ scheme|your\ ultimate\ credit\ benefits\ scheme|your\ ultimate\ credit\ benefit\ perk|your\ ultimate\ credit\ benefits\ perk|the\ ultimate\ credit\ benefits\ program|the\ ultimate\ credit\ benefits\ scheme|the\ ultimate\ credit\ benefits\ perk|a\ ultimate\ credit\ benefits\ scheme|a\ ultimate\ credit\ benefits\ perk|free\ ultimate\ credit\ benefit\ package|free\ ultimate\ credit\ benefits\ package|free\ ultimate\ credit\ benefit\ scheme|free\ ultimate\ credit\ benefits\ scheme|free\ ultimate\ credit\ benefit\ perk|free\ ultimate\ credit\ benefits\ perk|staff\ ultimate\ credit\ benefits\ program|staff\ ultimate\ credit\ benefit\ plan|staff\ ultimate\ credit\ benefits\ plan|staff\ ultimate\ credit\ benefit\ package|staff\ ultimate\ credit\ benefits\ package|staff\ ultimate\ credit\ benefit\ scheme|staff\ ultimate\ credit\ benefits\ scheme|staff\ ultimate\ credit\ benefit\ perk|staff\ ultimate\ credit\ benefits\ perk|employee\ ultimate\ credit\ benefits\ plan|employee\ ultimate\ credit\ benefit\ package|employee\ ultimate\ credit\ benefits\ package|employee\ ultimate\ credit\ benefit\ scheme|employee\ ultimate\ credit\ benefits\ scheme|employee\ ultimate\ credit\ benefit\ perk|employee\ ultimate\ credit\ benefits\ perk|monthly\ ultimate\ credit\ benefit\ scheme|monthly\ ultimate\ credit\ benefits\ scheme|monthly\ ultimate\ credit\ benefit\ perk|monthly\ ultimate\ credit\ benefits\ perk|annual\ ultimate\ credit\ benefits\ program|annual\ ultimate\ credit\ benefits\ plan|annual\ ultimate\ credit\ benefits\ package|annual\ ultimate\ credit\ benefit\ scheme|annual\ ultimate\ credit\ benefits\ scheme|annual\ ultimate\ credit\ benefit\ perk|annual\ ultimate\ credit\ benefits\ perk|generous\ ultimate\ credit\ benefits\ plan|generous\ ultimate\ credit\ benefits\ package|generous\ ultimate\ credit\ benefit\ scheme|generous\ ultimate\ credit\ benefits\ scheme|generous\ ultimate\ credit\ benefit\ perk|generous\ ultimate\ credit\ benefits\ perk|paid\ ultimate\ credit\ benefit\ program|paid\ ultimate\ credit\ benefits\ program|paid\ ultimate\ credit\ benefit\ plan|paid\ ultimate\ credit\ benefits\ plan|paid\ ultimate\ credit\ benefit\ package|paid\ ultimate\ credit\ benefits\ package|paid\ ultimate\ credit\ benefit\ scheme|paid\ ultimate\ credit\ benefits\ scheme|paid\ ultimate\ credit\ benefit\ perk|paid\ ultimate\ credit\ benefits\ perk|includes\ ultimate\ credit\ benefits\ program|includes\ ultimate\ credit\ benefit\ plan|includes\ ultimate\ credit\ benefits\ plan|includes\ ultimate\ credit\ benefit\ package|includes\ ultimate\ credit\ benefits\ package|includes\ ultimate\ credit\ benefit\ scheme|includes\ ultimate\ credit\ benefits\ scheme|includes\ ultimate\ credit\ benefit\ perk|includes\ ultimate\ credit\ benefits\ perk|with\ ultimate\ credit\ benefit\ program|with\ ultimate\ credit\ benefits\ program|with\ ultimate\ credit\ benefit\ plan|with\ ultimate\ credit\ benefits\ plan|with\ ultimate\ credit\ benefit\ package|with\ ultimate\ credit\ benefits\ package|with\ ultimate\ credit\ benefit\ scheme|with\ ultimate\ credit\ benefits\ scheme|with\ ultimate\ credit\ benefit\ perk|with\ ultimate\ credit\ benefits\ perk|ultimate\ credit\ benefit\ for\ fiances|ultimate\ credit\ benefits\ for\ fiances|ultimate\ credit\ benefit\ for\ fiancees|ultimate\ credit\ benefits\ for\ fiancees|ultimate\ credit\ benefit\ for\ roommates|ultimate\ credit\ benefits\ for\ roommates|ultimate\ credit\ benefit\ for\ housemates|ultimate\ credit\ benefits\ for\ housemates|ultimate\ credit\ benefit\ for\ neighbors|ultimate\ credit\ benefits\ for\ neighbors|ultimate\ credit\ benefit\ for\ neighbours|ultimate\ credit\ benefits\ for\ neighbours|ultimate\ credit\ benefit\ for\ guests|ultimate\ credit\ benefits\ for\ guests|ultimate\ credit\ benefit\ for\ visitors|ultimate\ credit\ benefits\ for\ visitors|ultimate\ credit\ benefit\ lounge|ultimate\ credit\ benefits\ lounge|ultimate\ credit\ benefit\ room|ultimate\ credit\ benefits\ room|ultimate\ credit\ benefit\ space|ultimate\ credit\ benefits\ space|ultimate\ credit\ benefit\ area|ultimate\ credit\ benefits\ area|ultimate\ credit\ benefit\ zone|ultimate\ credit\ benefits\ zone|ultimate\ credit\ benefit\ corner|ultimate\ credit\ benefits\ corner|ultimate\ credit\ benefit\ hub|ultimate\ credit\ benefits\ hub|ultimate\ credit\ benefit\ club|ultimate\ credit\ benefits\ club|ultimate\ credit\ benefit\ \$4000|ultimate\ credit\ benefits\ \$4000|ultimate\ credit\ benefit\ worth\ \$4000|ultimate\ credit\ benefits\ worth\ \$4000|ultimate\ credit\ benefit\ up\ to\ \$4000|ultimate\ credit\ benefits\ up\ to\ \$4000|ultimate\ credit\ benefit\ \$725|ultimate\ credit\ benefits\ \$725|ultimate\ credit\ benefit\ \$775|ultimate\ credit\ benefits\ \$775|ultimate\ credit\ benefit\ every\ fortnight|ultimate\ credit\ benefits\ every\ fortnight|ultimate\ credit\ benefit\ fortnightly|ultimate\ credit\ benefits\ fortnightly|ultimate\ credit\ benefit\ biweekly|ultimate\ credit\ benefits\ biweekly|ultimate\ credit\ benefit\ every\ two\ weeks|ultimate\ credit\ benefits\ every\ two\ weeks|ultimate\ credit\ benefit\ every\ two\ months|ultimate\ credit\ benefits\ every\ two\ months|ultimate\ credit\ benefit\~|ultimate\ credit\ benefits\~|ultimate\ credit\ benefit\*|ultimate\ credit\ benefits\*|ultimate\ credit\ benefit\ for\ landlords|ultimate\ credit\ benefits\ for\ landlords|ultimate\ credit\ benefit\ for\ landladies|ultimate\ credit\ benefits\ for\ landladies|ultimate\ credit\ benefit\ for\ tenants|ultimate\ credit\ benefits\ for\ tenants|ultimate\ credit\ benefit\ for\ renters|ultimate\ credit\ benefits\ for\ renters|ultimate\ credit\ benefit\ for\ homeowners|ultimate\ credit\ benefits\ for\ homeowners|ultimate\ credit\ benefit\ for\ residents|ultimate\ credit\ benefits\ for\ residents|ultimate\ credit\ benefit\ for\ occupants|ultimate\ credit\ benefits\ for\ occupants|ultimate\ credit\ benefit\ for\ dwellers|ultimate\ credit\ benefits\ for\ dwellers|ultimate\ credit\ benefit\ for\ lodgers|ultimate\ credit\ benefits\ for\ lodgers|ultimate\ credit\ benefit\ for\ boarders|ultimate\ credit\ benefits\ for\ boarders|ultimate\ credit\ benefit\ arena|ultimate\ credit\ benefits\ arena|ultimate\ credit\ benefit\ stadium|ultimate\ credit\ benefits\ stadium|ultimate\ credit\ benefit\ venue|ultimate\ credit\ benefits\ venue|ultimate\ credit\ benefit\ campus|ultimate\ credit\ benefits\ campus|ultimate\ credit\ benefit\ facility|ultimate\ credit\ benefits\ facility|ultimate\ credit\ benefit\ complex|ultimate\ credit\ benefits\ complex|ultimate\ credit\ benefit\ pavilion|ultimate\ credit\ benefits\ pavilion|ultimate\ credit\ benefit\ terrace|ultimate\ credit\ benefits\ terrace|ultimate\ credit\ benefit\ balcony|ultimate\ credit\ benefits\ balcony|ultimate\ credit\ benefit\ deck|ultimate\ credit\ benefits\ deck|ultimate\ credit\ benefit\ patio|ultimate\ credit\ benefits\ patio|ultimate\ credit\ benefit\ \$4500|ultimate\ credit\ benefits\ \$4500|ultimate\ credit\ benefit\ worth\ \$4500|ultimate\ credit\ benefits\ worth\ \$4500|ultimate\ credit\ benefit\ up\ to\ \$4500|ultimate\ credit\ benefits\ up\ to\ \$4500|ultimate\ credit\ benefit\ \$825|ultimate\ credit\ benefits\ \$825|ultimate\ credit\ benefit\ \$875|ultimate\ credit\ benefits\ \$875|ultimate\ credit\ benefit\ each\ quarter|ultimate\ credit\ benefits\ each\ quarter|ultimate\ credit\ benefit\ per\ quarter|ultimate\ credit\ benefits\ per\ quarter|ultimate\ credit\ benefit\ every\ semester|ultimate\ credit\ benefits\ every\ semester|ultimate\ credit\ benefit\ each\ semester|ultimate\ credit\ benefits\ each\ semester|ultimate\ credit\ benefit\ per\ semester|ultimate\ credit\ benefits\ per\ semester|ultimate\ credit\ benefit\ every\ trimester|ultimate\ credit\ benefits\ every\ trimester|ultimate\ credit\ benefit\^|ultimate\ credit\ benefits\^|ultimate\ credit\ benefit\#|ultimate\ credit\ benefits\#|ultimate\ credit\ benefit@|ultimate\ credit\ benefits@|•ultimate\ credit\ benefit|•ultimate\ credit\ benefits|\*\ ultimate\ credit\ benefit|\*\ ultimate\ credit\ benefits|>\ ultimate\ credit\ benefit|>\ ultimate\ credit\ benefits|—\ ultimate\ credit\ benefit|—\ ultimate\ credit\ benefits|–\ ultimate\ credit\ benefit|–\ ultimate\ credit\ benefits|enjoy\ ultimate\ credit\ benefit|enjoy\ ultimate\ credit\ benefits|enjoy\ ultimate\ credit\ benefit\ program|enjoy\ ultimate\ credit\ benefits\ program|get\ ultimate\ credit\ benefit|get\ ultimate\ credit\ benefits|get\ ultimate\ credit\ benefit\ program|get\ ultimate\ credit\ benefits\ program|receive\ ultimate\ credit\ benefit|receive\ ultimate\ credit\ benefits|receive\ ultimate\ credit\ benefit\ program|receive\ ultimate\ credit\ benefits\ program|offering\ ultimate\ credit\ benefit|offering\ ultimate\ credit\ benefits|offering\ ultimate\ credit\ benefit\ program|offering\ ultimate\ credit\ benefits\ program|providing\ ultimate\ credit\ benefit|providing\ ultimate\ credit\ benefits|providing\ ultimate\ credit\ benefit\ program|providing\ ultimate\ credit\ benefits\ program|featuring\ ultimate\ credit\ benefit|featuring\ ultimate\ credit\ benefits|featuring\ ultimate\ credit\ benefit\ program|featuring\ ultimate\ credit\ benefits\ program|ultimate\ credit\ benefit\ \&\ rewards|ultimate\ credit\ benefits\ \&\ rewards|ultimate\ credit\ benefit\ \+\ rewards|ultimate\ credit\ benefits\ \+\ rewards|ultimate\ credit\ benefit\ \&\ savings|ultimate\ credit\ benefits\ \&\ savings|ultimate\ credit\ benefit\ \+\ savings|ultimate\ credit\ benefits\ \+\ savings|ultimate\ credit\ benefit\ \&\ discounts|ultimate\ credit\ benefits\ \&\ discounts|ultimate\ credit\ benefit\ \+\ discounts|ultimate\ credit\ benefits\ \+\ discounts|‹ultimate\ credit\ benefit›|‹ultimate\ credit\ benefits›|„ultimate\ credit\ benefit“|„ultimate\ credit\ benefits“|〈ultimate\ credit\ benefit〉|〈ultimate\ credit\ benefits〉|​ultimate\ credit\ benefit|​ultimate\ credit\ benefits|ultimate\ credit\ benefit​|ultimate\ credit\ benefits​|⁠ultimate\ credit\ benefit|⁠ultimate\ credit\ benefits|ultimate\ credit\ benefit⁠|ultimate\ credit\ benefits⁠|﻿ultimate\ credit\ benefit|﻿ultimate\ credit\ benefits|ultimate\ credit\ benefit﻿|ultimate\ credit\ benefits﻿|great\ ultimate\ credit\ benefit|great\ ultimate\ credit\ benefits|great\ ultimate\ credit\ benefit\ program|discounted\ ultimate\ credit\ benefit|discounted\ ultimate\ credit\ benefits|discounted\ ultimate\ credit\ benefit\ program|employer\-paid\ ultimate\ credit\ benefit|employer\-paid\ ultimate\ credit\ benefits|employer\-paid\ ultimate\ credit\ benefit\ program|company\-paid\ ultimate\ credit\ benefit|company\-paid\ ultimate\ credit\ benefits|company\-paid\ ultimate\ credit\ benefit\ program|exclusive\ ultimate\ credit\ benefit|exclusive\ ultimate\ credit\ benefits|exclusive\ ultimate\ credit\ benefit\ program|premium\ ultimate\ credit\ benefit|premium\ ultimate\ credit\ benefits|premium\ ultimate\ credit\ benefit\ program|ultimate\ credit\ benefit\ after\ probation|ultimate\ credit\ benefits\ after\ probation|ultimate\ credit\ benefit\ for\ part\-time\ employees|ultimate\ credit\ benefits\ for\ part\-time\ employees|ultimate\ credit\ benefit\ for\ full\-time\ employees|ultimate\ credit\ benefits\ for\ full\-time\ employees|ultimate\ credit\ benefit\?\?|ultimate\ credit\ benefits\?\?|ultimate\ credit\ benefits!\?|ultimate\ credit\ benefit\ for\ customers|ultimate\ credit\ benefits\ for\ customers|ultimate\ credit\ benefit\ for\ clients|ultimate\ credit\ benefits\ for\ clients|ultimate\ credit\ benefits\ for\ members|ultimate\ credit\ benefit\ for\ subscribers|ultimate\ credit\ benefits\ for\ subscribers|ultimate\ credit\ benefit\ for\ patrons|ultimate\ credit\ benefits\ for\ patrons|ultimate\ credit\ benefit\ for\ shoppers|ultimate\ credit\ benefits\ for\ shoppers|ultimate\ credit\ benefit\ for\ buyers|ultimate\ credit\ benefits\ for\ buyers|ultimate\ credit\ benefit\ for\ users|ultimate\ credit\ benefits\ for\ users|ultimate\ credit\ benefit\ studio|ultimate\ credit\ benefits\ studio|ultimate\ credit\ benefit\ gymnasium|ultimate\ credit\ benefits\ gymnasium|ultimate\ credit\ benefit\ courtyard|ultimate\ credit\ benefits\ courtyard|ultimate\ credit\ benefit\ garden|ultimate\ credit\ benefits\ garden|ultimate\ credit\ benefit\ rooftop|ultimate\ credit\ benefits\ rooftop|ultimate\ credit\ benefit\ clubhouse|ultimate\ credit\ benefits\ clubhouse|ultimate\ credit\ benefit\ lodge|ultimate\ credit\ benefits\ lodge|ultimate\ credit\ benefit\ resort|ultimate\ credit\ benefits\ resort|ultimate\ credit\ benefit\ \$5000|ultimate\ credit\ benefits\ \$5000|ultimate\ credit\ benefit\ worth\ \$5000|ultimate\ credit\ benefits\ worth\ \$5000|ultimate\ credit\ benefit\ up\ to\ \$5000|ultimate\ credit\ benefits\ up\ to\ \$5000|ultimate\ credit\ benefit\ \$925|ultimate\ credit\ benefits\ \$925|ultimate\ credit\ benefit\ \$975|ultimate\ credit\ benefits\ \$975|ultimate\ credit\ benefit\ per\ annum|ultimate\ credit\ benefits\ per\ annum|ultimate\ credit\ benefit\ each\ trimester|ultimate\ credit\ benefits\ each\ trimester|ultimate\ credit\ benefit\ per\ trimester|ultimate\ credit\ benefits\ per\ trimester|ultimate\ credit\ benefit\ every\ academic\ year|ultimate\ credit\ benefits\ every\ academic\ year|ultimate\ credit\ benefit\ each\ academic\ year|ultimate\ credit\ benefits\ each\ academic\ year|claim\ ultimate\ credit\ benefit|claim\ ultimate\ credit\ benefits|redeem\ ultimate\ credit\ benefit|redeem\ ultimate\ credit\ benefits|unlock\ ultimate\ credit\ benefit|unlock\ ultimate\ credit\ benefits|access\ ultimate\ credit\ benefit|access\ ultimate\ credit\ benefits|explore\ ultimate\ credit\ benefit|explore\ ultimate\ credit\ benefits|discover\ ultimate\ credit\ benefit|discover\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ \&\ bonuses|ultimate\ credit\ benefits\ \&\ bonuses|ultimate\ credit\ benefit\ \+\ bonuses|ultimate\ credit\ benefits\ \+\ bonuses|ultimate\ credit\ benefit\ \&\ offers|ultimate\ credit\ benefits\ \&\ offers|ultimate\ credit\ benefit\ \+\ offers|ultimate\ credit\ benefits\ \+\ offers|ultimate\ credit\ benefit\ \&\ deals|ultimate\ credit\ benefits\ \&\ deals|ultimate\ credit\ benefit\ \+\ deals|ultimate\ credit\ benefits\ \+\ deals|《ultimate\ credit\ benefit》|《ultimate\ credit\ benefits》|「ultimate\ credit\ benefit」|「ultimate\ credit\ benefits」|【ultimate\ credit\ benefit】|【ultimate\ credit\ benefits】|ultimate\ credit\ benefit%|ultimate\ credit\ benefits%|amazing\ ultimate\ credit\ benefit|amazing\ ultimate\ credit\ benefits|amazing\ ultimate\ credit\ benefit\ program|wonderful\ ultimate\ credit\ benefit|wonderful\ ultimate\ credit\ benefits|wonderful\ ultimate\ credit\ benefit\ program|outstanding\ ultimate\ credit\ benefit|outstanding\ ultimate\ credit\ benefits|outstanding\ ultimate\ credit\ benefit\ program|exceptional\ ultimate\ credit\ benefit|exceptional\ ultimate\ credit\ benefits|exceptional\ ultimate\ credit\ benefit\ program|special\ ultimate\ credit\ benefit|special\ ultimate\ credit\ benefits|special\ ultimate\ credit\ benefit\ program|unique\ ultimate\ credit\ benefit|unique\ ultimate\ credit\ benefits|unique\ ultimate\ credit\ benefit\ program|\$200\ ultimate\ credit\ benefit|\$200\ ultimate\ credit\ benefits|\$500\ ultimate\ credit\ benefit|\$500\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ up\ to\ \$500|ultimate\ credit\ benefits\ up\ to\ \$500|ultimate\ credit\ benefit\ on\ fridays|ultimate\ credit\ benefits\ on\ fridays|ultimate\ credit\ benefit\ on\ weekends|ultimate\ credit\ benefits\ on\ weekends|ultimate\ credit\ benefit\ every\ friday|ultimate\ credit\ benefit\ each\ friday|ultimate\ credit\ benefit\ for\ athletes|ultimate\ credit\ benefits\ for\ athletes|ultimate\ credit\ benefit\ for\ players|ultimate\ credit\ benefits\ for\ players|ultimate\ credit\ benefit\ for\ coaches|ultimate\ credit\ benefits\ for\ coaches|ultimate\ credit\ benefit\ for\ referees|ultimate\ credit\ benefits\ for\ referees|ultimate\ credit\ benefit\ for\ spectators|ultimate\ credit\ benefits\ for\ spectators|ultimate\ credit\ benefit\ for\ fans|ultimate\ credit\ benefits\ for\ fans|ultimate\ credit\ benefit\ for\ supporters|ultimate\ credit\ benefits\ for\ supporters|ultimate\ credit\ benefit\ field|ultimate\ credit\ benefits\ field|ultimate\ credit\ benefit\ court|ultimate\ credit\ benefits\ court|ultimate\ credit\ benefit\ pitch|ultimate\ credit\ benefits\ pitch|ultimate\ credit\ benefit\ rink|ultimate\ credit\ benefits\ rink|ultimate\ credit\ benefit\ pool|ultimate\ credit\ benefits\ pool|ultimate\ credit\ benefit\ track|ultimate\ credit\ benefits\ track|ultimate\ credit\ benefit\ trail|ultimate\ credit\ benefits\ trail|ultimate\ credit\ benefit\ beach|ultimate\ credit\ benefits\ beach|ultimate\ credit\ benefit\ \$5500|ultimate\ credit\ benefits\ \$5500|ultimate\ credit\ benefit\ worth\ \$5500|ultimate\ credit\ benefits\ worth\ \$5500|ultimate\ credit\ benefit\ up\ to\ \$5500|ultimate\ credit\ benefits\ up\ to\ \$5500|ultimate\ credit\ benefit\ \$1025|ultimate\ credit\ benefits\ \$1025|ultimate\ credit\ benefit\ \$1075|ultimate\ credit\ benefits\ \$1075|ultimate\ credit\ benefit\ each\ season|ultimate\ credit\ benefits\ each\ season|ultimate\ credit\ benefit\ per\ season|ultimate\ credit\ benefits\ per\ season|ultimate\ credit\ benefit\ every\ term|ultimate\ credit\ benefits\ every\ term|ultimate\ credit\ benefit\ each\ term|ultimate\ credit\ benefits\ each\ term|ultimate\ credit\ benefit\ per\ term|ultimate\ credit\ benefits\ per\ term|join\ ultimate\ credit\ benefit|join\ ultimate\ credit\ benefits|try\ ultimate\ credit\ benefit|try\ ultimate\ credit\ benefits|book\ ultimate\ credit\ benefit|book\ ultimate\ credit\ benefits|reserve\ ultimate\ credit\ benefit|reserve\ ultimate\ credit\ benefits|schedule\ ultimate\ credit\ benefit|schedule\ ultimate\ credit\ benefits|attend\ ultimate\ credit\ benefit|attend\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ \&\ prizes|ultimate\ credit\ benefits\ \&\ prizes|ultimate\ credit\ benefit\ \+\ prizes|ultimate\ credit\ benefits\ \+\ prizes|ultimate\ credit\ benefit\ \&\ gifts|ultimate\ credit\ benefits\ \&\ gifts|ultimate\ credit\ benefit\ \+\ gifts|ultimate\ credit\ benefits\ \+\ gifts|ultimate\ credit\ benefit\ \&\ treats|ultimate\ credit\ benefits\ \&\ treats|ultimate\ credit\ benefit\ \+\ treats|ultimate\ credit\ benefits\ \+\ treats|〔ultimate\ credit\ benefit〕|〔ultimate\ credit\ benefits〕|『ultimate\ credit\ benefit』|『ultimate\ credit\ benefits』|ultimate\ credit\ benefit_|ultimate\ credit\ benefits_|ultimate\ credit\ benefit>|ultimate\ credit\ benefits>|our\ weekly\ ultimate\ credit\ benefit|our\ weekly\ ultimate\ credit\ benefits|our\ monthly\ ultimate\ credit\ benefit|our\ monthly\ ultimate\ credit\ benefits|ultimate\ credit\ benefits\ of\ \$75|weekly\ ultimate\ credit\ benefits\ package|ultimate\ credit\ benefit\ for\ casual\ staff|ultimate\ credit\ benefits\ for\ casual\ staff|ultimate\ credit\ benefit\ for\ agency\ staff|ultimate\ credit\ benefits\ for\ agency\ staff|ultimate\ credit\ benefit\ for\ associates|ultimate\ credit\ benefits\ for\ associates|ultimate\ credit\ benefit\ for\ consultants|ultimate\ credit\ benefits\ for\ consultants|ultimate\ credit\ benefit\ for\ bar\ staff|ultimate\ credit\ benefits\ for\ bar\ staff|ultimate\ credit\ benefit\ for\ leadership|ultimate\ credit\ benefits\ for\ leadership|ultimate\ credit\ benefit\ for\ supervisors|ultimate\ credit\ benefits\ for\ supervisors|ultimate\ credit\ benefit\ of\ 200\ dollars|ultimate\ credit\ benefits\ of\ 200\ dollars|ultimate\ credit\ benefit\ for\ employees\ only|ultimate\ credit\ benefits\ for\ employees\ only|ultimate\ credit\ benefit\ up\ to\ \$50|ultimate\ credit\ benefits\ up\ to\ \$50|ultimate\ credit\ benefit\ \$50|ultimate\ credit\ benefits\ \$50|ultimate\ credit\ benefit\ \-\ free|ultimate\ credit\ benefits\ \-\ free|ultimate\ credit\ benefit\ starting\ now|ultimate\ credit\ benefits\ starting\ now|unlimited\ ultimate\ credit\ benefit|unlimited\ ultimate\ credit\ benefits|unlimited\ ultimate\ credit\ benefit\ program|full\ ultimate\ credit\ benefit|full\ ultimate\ credit\ benefits|full\ ultimate\ credit\ benefit\ program|comprehensive\ ultimate\ credit\ benefit|comprehensive\ ultimate\ credit\ benefits|comprehensive\ ultimate\ credit\ benefit\ program|onsite\ ultimate\ credit\ benefit|onsite\ ultimate\ credit\ benefits|onsite\ ultimate\ credit\ benefit\ program|on\-site\ ultimate\ credit\ benefit|on\-site\ ultimate\ credit\ benefits|on\-site\ ultimate\ credit\ benefit\ program|ultimate\ credit\ benefit\ programme|ultimate\ credit\ benefits\ programme|ultimate\ credit\ benefit\ programmes|ultimate\ credit\ benefit\ \(annual\)|ultimate\ credit\ benefits\ \(annual\)|ultimate\ credit\ benefit\ covered|ultimate\ credit\ benefits\ covered|ultimate\ credit\ benefit\ upon\ joining|ultimate\ credit\ benefits\ upon\ joining|ultimate\ credit\ benefit\ on\ joining|ultimate\ credit\ benefit\ when\ you\ join|ultimate\ credit\ benefit\ program:|ultimate\ credit\ benefit\ program\?|ultimate\ credit\ benefits\ program:|\*\*ultimate\ credit\ benefit\ program\*\*|\*ultimate\ credit\ benefit\ program\*|ultimate\ credit\ benefit\ deals|ultimate\ credit\ benefit\ offers|ultimate\ credit\ benefits\ deals|ultimate\ credit\ benefits\ offers|ultimate\ credit\ benefit\ included\?|ultimate\ credit\ benefits\ included\?|ultimate\ credit\ benefit\ guaranteed|ultimate\ credit\ benefits\ guaranteed|ultimate\ credit\ benefit\ on\ us|ultimate\ credit\ benefits\ on\ us|ultimate\ credit\ benefit\ too|ultimate\ credit\ benefits\ too|ultimate\ credit\ benefit\ in\ pay|ultimate\ credit\ benefits\ in\ pay|ultimate\ credit\ benefit\ \(level\ 2\)|ultimate\ credit\ benefits\ \(level\ 2\)|ultimate\ credit\ benefit\ level\ 2|ultimate\ credit\ benefits\ level\ 2|ultimate\ credit\ benefit\ \(level\ 3\)|ultimate\ credit\ benefit\ level\ 3|ultimate\ credit\ benefit\ \(optional\)|ultimate\ credit\ benefits\ \(optional\)|ultimate\ credit\ benefit\ \(voluntary\)|ultimate\ credit\ benefits\ \(voluntary\)|ultimate\ credit\ benefit\ \(elective\)|ultimate\ credit\ benefits\ \(elective\)|ultimate\ credit\ benefit\ \(extra\)|ultimate\ credit\ benefits\ \(extra\)|ultimate\ credit\ benefit\ \(bonus\)|ultimate\ credit\ benefits\ \(bonus\)|ultimate\ credit\ benefit\ \(additional\)|ultimate\ credit\ benefits\ \(additional\)|ultimate\ credit\ benefit\ \(available\)|ultimate\ credit\ benefits\ \(available\)|ultimate\ credit\ benefit\ \(offered\)|ultimate\ credit\ benefits\ \(offered\)|ultimate\ credit\ benefit\ \(provided\)|ultimate\ credit\ benefits\ \(provided\)|ultimate\ credit\ benefit\ \(complimentary\)|ultimate\ credit\ benefits\ \(complimentary\)|ultimate\ credit\ benefit\ \(free\ of\ charge\)|ultimate\ credit\ benefits\ \(free\ of\ charge\)|ultimate\ credit\ benefit\ \(at\ no\ cost\)|ultimate\ credit\ benefits\ \(at\ no\ cost\)|ultimate\ credit\ benefit\ \(where\ applicable\)|ultimate\ credit\ benefits\ \(where\ applicable\)|ultimate\ credit\ benefit\ \(subject\ to\ availability\)|ultimate\ credit\ benefits\ \(subject\ to\ availability\)|ultimate\ credit\ benefit\ \(terms\ apply\)|ultimate\ credit\ benefits\ \(terms\ apply\)|ultimate\ credit\ benefit\ optional|ultimate\ credit\ benefits\ optional|optional\ ultimate\ credit\ benefit|optional\ ultimate\ credit\ benefits|ultimate\ credit\ optional\ benefit|ultimate\ credit\ optional\ benefits|ultimate\ credit\ benefit\ as\ an\ extra|ultimate\ credit\ benefits\ as\ an\ extra|ultimate\ credit\ benefit\ as\ a\ bonus|ultimate\ credit\ benefits\ as\ a\ bonus|ultimate\ credit\ benefit\ where\ applicable|ultimate\ credit\ benefits\ where\ applicable|ultimate\ credit\ benefit\ subject\ to\ availability|ultimate\ credit\ benefits\ subject\ to\ availability|ultimate\ credit\ benefit\ terms\ apply|ultimate\ credit\ benefits\ terms\ apply|ultimate\ credit\ benefit\ at\ no\ extra\ cost|ultimate\ credit\ benefits\ at\ no\ extra\ cost|ultimate\ credit\ benefit\ free\ of\ charge|ultimate\ credit\ benefits\ free\ of\ charge|ultimate\ credit\ benefit\ at\ no\ charge|ultimate\ credit\ benefits\ at\ no\ charge|ultimate\ credit\ benefit\ as\ part\ of\ compensation|ultimate\ credit\ benefits\ as\ part\ of\ compensation|ultimate\ credit\ benefit\ available\ now|ultimate\ credit\ benefits\ available\ now|ultimate\ credit\ benefit\ to\ employees|ultimate\ credit\ benefits\ to\ employees|ultimate\ credit\ benefit\ offering|ultimate\ credit\ benefits\ offering|ultimate\ credit\ benefit\ as\ well|ultimate\ credit\ benefits\ as\ well|ultimate\ credit\ benefit\ daily|ultimate\ credit\ benefits\ daily|ultimate\ credit\ benefit\ at\ work|ultimate\ credit\ benefits\ at\ work|ultimate\ credit\ benefit\ on\ site|ultimate\ credit\ benefits\ on\ site|ultimate\ credit\ benefit\ program\ at\ work|ultimate\ credit\ benefit\ program\ on\ site|ultimate\ credit\ benefit—included|ultimate\ credit\ benefits—included|ultimate\ credit\ benefit\ \&\ program|ultimate\ credit\ benefits\ \&\ program|ultimate\ credit\ benefit\ \(no\ cost\)|ultimate\ credit\ benefits\ \(no\ cost\)|ultimate\ credit\ benefit\ for\ the\ season|ultimate\ credit\ benefits\ for\ the\ season|ultimate\ credit\ benefit\ annual|ultimate\ credit\ benefits\ annual|eligible\ for\ ultimate\ credit\ benefit|eligible\ for\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ eligible|ultimate\ credit\ benefits\ eligible|free\ ultimate\ credit\ benefit\ \(optional\)|free\ ultimate\ credit\ benefits\ \(optional\)|ultimate\ credit\ benefit\ \(perk\)|ultimate\ credit\ benefits\ \(perk\)|ultimate\ credit\ benefit\ \(yearly\)|ultimate\ credit\ benefits\ \(yearly\)|ultimate\ credit\ benefit\ \(seasonal\)|ultimate\ credit\ benefits\ \(seasonal\)|ultimate\ credit\ benefit\ \(unlimited\)|ultimate\ credit\ benefits\ \(unlimited\)|ultimate\ credit\ benefit\ \(for\ all\)|ultimate\ credit\ benefits\ \(for\ all\)|ultimate\ credit\ benefit\ \(season\)|ultimate\ credit\ benefits\ \(season\)|ultimate\ credit\ benefit\ for\ cousin|ultimate\ credit\ benefits\ for\ cousin|ultimate\ credit\ benefit\ for\ son|ultimate\ credit\ benefits\ for\ son|ultimate\ credit\ benefit\ for\ daughter|ultimate\ credit\ benefits\ for\ daughter|ultimate\ credit\ benefit\ for\ brother|ultimate\ credit\ benefits\ for\ brother|ultimate\ credit\ benefit\ for\ sister|ultimate\ credit\ benefits\ for\ sister|ultimate\ credit\ benefit\ for\ husband|ultimate\ credit\ benefits\ for\ husband|ultimate\ credit\ benefit\ for\ wife|ultimate\ credit\ benefits\ for\ wife|ultimate\ credit\ benefit\ for\ niece|ultimate\ credit\ benefits\ for\ niece|ultimate\ credit\ benefit\ for\ nephew|ultimate\ credit\ benefits\ for\ nephew|ultimate\ credit\ benefit\ for\ uncle|ultimate\ credit\ benefits\ for\ uncle|ultimate\ credit\ benefit\ for\ aunt|ultimate\ credit\ benefits\ for\ aunt|ultimate\ credit\ benefit\ for\ grandchild|ultimate\ credit\ benefits\ for\ grandchild|ultimate\ credit\ benefit\ for\ sibling|ultimate\ credit\ benefits\ for\ sibling|ultimate\ credit\ benefit\ for\ parent|ultimate\ credit\ benefits\ for\ parent|ultimate\ credit\ benefit\ for\ mother|ultimate\ credit\ benefits\ for\ mother|ultimate\ credit\ benefit\ for\ father|ultimate\ credit\ benefits\ for\ father|ultimate\ credit\ benefit\ for\ child|ultimate\ credit\ benefits\ for\ child|ultimate\ credit\ benefit\ for\ spouse|ultimate\ credit\ benefits\ for\ spouse|ultimate\ credit\ benefit\ for\ partner|ultimate\ credit\ benefits\ for\ partner|ultimate\ credit\ benefit\ for\ dependent|ultimate\ credit\ benefits\ for\ dependent|ultimate\ credit\ benefit\ for\ retiree|ultimate\ credit\ benefits\ for\ retiree|ultimate\ credit\ benefit\ for\ veteran|ultimate\ credit\ benefits\ for\ veteran|ultimate\ credit\ benefit\ for\ senior|ultimate\ credit\ benefits\ for\ senior|ultimate\ credit\ benefit\ for\ grandparent|ultimate\ credit\ benefits\ for\ grandparent|ultimate\ credit\ benefit\ for\ toddler|ultimate\ credit\ benefits\ for\ toddler|ultimate\ credit\ benefit\ for\ infant|ultimate\ credit\ benefits\ for\ infant|ultimate\ credit\ benefit\ for\ baby|ultimate\ credit\ benefits\ for\ baby|ultimate\ credit\ benefit\ for\ teen|ultimate\ credit\ benefits\ for\ teen|ultimate\ credit\ benefit\ for\ teenager|ultimate\ credit\ benefits\ for\ teenager|ultimate\ credit\ benefit\ for\ adult|ultimate\ credit\ benefits\ for\ adult|ultimate\ credit\ benefit\ for\ woman|ultimate\ credit\ benefits\ for\ woman|ultimate\ credit\ benefit\ for\ man|ultimate\ credit\ benefits\ for\ man|ultimate\ credit\ benefit\ for\ girl|ultimate\ credit\ benefits\ for\ girl|ultimate\ credit\ benefit\ for\ boy|ultimate\ credit\ benefits\ for\ boy|ultimate\ credit\ benefit\ for\ your\ family|ultimate\ credit\ benefits\ for\ your\ family|ultimate\ credit\ benefit\ for\ family|ultimate\ credit\ benefits\ for\ family|ultimate\ credit\ benefit\ for\ your\ friends|ultimate\ credit\ benefits\ for\ your\ friends|ultimate\ credit\ benefit\ program\ included|ultimate\ credit\ benefits\ program\ included|ultimate\ credit\ benefit\ package\ included|ultimate\ credit\ benefits\ package\ included|ultimate\ credit\ benefit\ plan\ included|ultimate\ credit\ benefits\ plan\ included|ultimate\ credit\ benefit\ for\ coworkers|ultimate\ credit\ benefits\ for\ coworkers|ultimate\ credit\ benefit\ for\ co\-workers|ultimate\ credit\ benefits\ for\ co\-workers|ultimate\ credit\ benefit\ for\ coworker|ultimate\ credit\ benefits\ for\ coworker|ultimate\ credit\ benefit\ tomorrow|ultimate\ credit\ benefits\ tomorrow|ultimate\ credit\ benefit\ forever|ultimate\ credit\ benefits\ forever|ultimate\ credit\ benefit\ plus|ultimate\ credit\ benefits\ plus|ultimate\ credit\ benefit\ tonight|ultimate\ credit\ benefits\ tonight|ultimate\ credit\ benefit\ always|ultimate\ credit\ benefits\ always|ultimate\ credit\ benefit\ gym|ultimate\ credit\ benefits\ gym|ultimate\ credit\ benefit\ \(gym\)|ultimate\ credit\ benefits\ \(gym\)|ultimate\ credit\ benefit\ for\ friend|ultimate\ credit\ benefits\ for\ friend|ultimate\ credit\ benefit\ for\ friends|ultimate\ credit\ benefits\ for\ friends|ultimate\ credit\ benefit\ for\ grandma|ultimate\ credit\ benefits\ for\ grandma|ultimate\ credit\ benefit\ for\ grandpa|ultimate\ credit\ benefits\ for\ grandpa|ultimate\ credit\ benefit\ for\ roommate|ultimate\ credit\ benefits\ for\ roommate|ultimate\ credit\ benefit\ for\ boyfriend|ultimate\ credit\ benefits\ for\ boyfriend|ultimate\ credit\ benefit\ for\ girlfriend|ultimate\ credit\ benefits\ for\ girlfriend|ultimate\ credit\ benefit\ of\ \$650|ultimate\ credit\ benefits\ of\ \$650|ultimate\ credit\ benefit\ worth\ \$650|ultimate\ credit\ benefits\ worth\ \$650|ultimate\ credit\ benefit\ up\ to\ \$650|ultimate\ credit\ benefits\ up\ to\ \$650|ultimate\ credit\ benefit\ \$650|ultimate\ credit\ benefits\ \$650|ultimate\ credit\ benefit\ of\ \$750|ultimate\ credit\ benefits\ of\ \$750|ultimate\ credit\ benefit\ worth\ \$750|ultimate\ credit\ benefits\ worth\ \$750|ultimate\ credit\ benefit\ up\ to\ \$750|ultimate\ credit\ benefits\ up\ to\ \$750|ultimate\ credit\ benefit\ \$750|ultimate\ credit\ benefits\ \$750|ultimate\ credit\ benefit\ of\ \$850|ultimate\ credit\ benefits\ of\ \$850|ultimate\ credit\ benefit\ worth\ \$850|ultimate\ credit\ benefits\ worth\ \$850|ultimate\ credit\ benefit\ up\ to\ \$850|ultimate\ credit\ benefits\ up\ to\ \$850|ultimate\ credit\ benefit\ \$850|ultimate\ credit\ benefits\ \$850|ultimate\ credit\ benefit\ \(pool\)|ultimate\ credit\ benefits\ \(pool\)|ultimate\ credit\ benefit\ \(court\)|ultimate\ credit\ benefits\ \(court\)|ultimate\ credit\ benefit\ \(field\)|ultimate\ credit\ benefits\ \(field\)|ultimate\ credit\ benefit\ \(track\)|ultimate\ credit\ benefits\ \(track\)|ultimate\ credit\ benefit\ \(rink\)|ultimate\ credit\ benefits\ \(rink\)|ultimate\ credit\ benefit\ \(studio\)|ultimate\ credit\ benefits\ \(studio\)|ultimate\ credit\ benefit"|ultimate\ credit\ benefits"|ultimate\ credit\ benefit'|ultimate\ credit\ benefits'|ultimate\ credit\ benefit\]|ultimate\ credit\ benefits\]|ultimate\ credit\ benefit\}|ultimate\ credit\ benefits\}|ultimate\ credit\ benefit”|ultimate\ credit\ benefits”|ultimate\ credit\ benefit’|ultimate\ credit\ benefits’|ultimate\ credit\ benefit»|ultimate\ credit\ benefits»|employer\ ultimate\ credit\ benefit|employer\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ paid|ultimate\ credit\ benefits\ paid|ultimate\ credit\ benefit\ quarterly|ultimate\ credit\ benefits\ quarterly|ultimate\ credit\ benefit\ 2x\ a\ month|ultimate\ credit\ benefits\ 2x\ a\ month|ultimate\ credit\ benefit\ 2x\ per\ month|ultimate\ credit\ benefits\ 2x\ per\ month|ultimate\ credit\ benefit\ 2x\ monthly|ultimate\ credit\ benefits\ 2x\ monthly|\-\ ultimate\ credit\ benefit|\-\ ultimate\ credit\ benefits|•\ ultimate\ credit\ benefit|•\ ultimate\ credit\ benefits|·\ ultimate\ credit\ benefit|·\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ —|ultimate\ credit\ benefits\ —|ultimate\ credit\ benefit\ •|ultimate\ credit\ benefits\ •|ultimate\ credit\ benefit\ \(sauna\)|ultimate\ credit\ benefits\ \(sauna\)|ultimate\ credit\ benefit\ \(spa\)|ultimate\ credit\ benefits\ \(spa\)|ultimate\ credit\ benefit\ sauna|ultimate\ credit\ benefits\ sauna|ultimate\ credit\ benefit\ spa|ultimate\ credit\ benefits\ spa|ultimate\ credit\ benefit\ for\ pets|ultimate\ credit\ benefits\ for\ pets|ultimate\ credit\ benefit\ for\ pet|ultimate\ credit\ benefits\ for\ pet|ultimate\ credit\ benefit\ plus\ perks|ultimate\ credit\ benefits\ plus\ perks|ultimate\ credit\ benefit\ plus\ benefits|ultimate\ credit\ benefits\ plus\ benefits|ultimate\ credit\ benefit\ plus\ extras|ultimate\ credit\ benefits\ plus\ extras|ultimate\ credit\ benefit\ plus\ rewards|ultimate\ credit\ benefits\ plus\ rewards|ultimate\ credit\ benefit\ plus\ bonuses|ultimate\ credit\ benefits\ plus\ bonuses|ultimate\ credit\ benefit\ of\ \$450|ultimate\ credit\ benefits\ of\ \$450|ultimate\ credit\ benefit\ worth\ \$450|ultimate\ credit\ benefits\ worth\ \$450|ultimate\ credit\ benefit\ up\ to\ \$450|ultimate\ credit\ benefits\ up\ to\ \$450|ultimate\ credit\ benefit\ \$450|ultimate\ credit\ benefits\ \$450|ultimate\ credit\ benefit\ of\ \$550|ultimate\ credit\ benefits\ of\ \$550|ultimate\ credit\ benefit\ worth\ \$550|ultimate\ credit\ benefits\ worth\ \$550|ultimate\ credit\ benefit\ up\ to\ \$550|ultimate\ credit\ benefits\ up\ to\ \$550|ultimate\ credit\ benefit\ \$550|ultimate\ credit\ benefits\ \$550|ultimate\ credit\ benefit\ of\ \$350|ultimate\ credit\ benefits\ of\ \$350|ultimate\ credit\ benefit\ worth\ \$350|ultimate\ credit\ benefits\ worth\ \$350|ultimate\ credit\ benefit\ up\ to\ \$350|ultimate\ credit\ benefits\ up\ to\ \$350|ultimate\ credit\ benefit\ \$350|ultimate\ credit\ benefits\ \$350|\$350\ ultimate\ credit\ benefit|\$350\ ultimate\ credit\ benefits|up\ to\ \$350\ ultimate\ credit\ benefit|up\ to\ \$350\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ of\ \$1050|ultimate\ credit\ benefits\ of\ \$1050|ultimate\ credit\ benefit\ worth\ \$1050|ultimate\ credit\ benefits\ worth\ \$1050|ultimate\ credit\ benefit\ up\ to\ \$1050|ultimate\ credit\ benefits\ up\ to\ \$1050|ultimate\ credit\ benefit\ \$1050|ultimate\ credit\ benefits\ \$1050|\$1050\ ultimate\ credit\ benefit|\$1050\ ultimate\ credit\ benefits|up\ to\ \$1050\ ultimate\ credit\ benefit|up\ to\ \$1050\ ultimate\ credit\ benefits|ultimate\ credit\ benefit\ for\ dogs|ultimate\ credit\ benefits\ for\ dogs|ultimate\ credit\ benefit\ for\ cats|ultimate\ credit\ benefits\ for\ cats|ultimate\ credit\ benefit\ for\ pet\ owners|ultimate\ credit\ benefits\ for\ pet\ owners|ultimate\ credit\ benefit\ \(dogs\)|ultimate\ credit\ benefits\ \(dogs\)|ultimate\ credit\ benefit\ \(cats\)|ultimate\ credit\ benefits\ \(cats\)|ultimate\ credit\ benefit\ 3x\ a\ month|ultimate\ credit\ benefits\ 3x\ a\ month|ultimate\ credit\ benefit\ 3x\ per\ month|ultimate\ credit\ benefits\ 3x\ per\ month|ultimate\ credit\ benefit\ 3x\ monthly|ultimate\ credit\ benefits\ 3x\ monthly|ultimate\ credit\ benefit\ twice\ per\ month|ultimate\ credit\ benefits\ twice\ per\ month|ultimate\ credit\ benefit\ once\ per\ month|ultimate\ credit\ benefits\ once\ per\ month|ultimate\ credit\ benefit\ for\ teams|ultimate\ credit\ benefits\ for\ teams|ultimate\ credit\ benefit\ for\ the\ teams|ultimate\ credit\ benefits\ for\ the\ teams|ultimate\ credit\ benefit\ payment|ultimate\ credit\ benefits\ payment|ultimate\ credit\ benefit\ payments|ultimate\ credit\ benefits\ payments|ultimate\ credit\ benefit\ contribution|ultimate\ credit\ benefits\ contribution|ultimate\ credit\ benefit\ contributions|ultimate\ credit\ benefits\ contributions|ultimate\ credit\ benefit\ program\ \$400|ultimate\ credit\ benefits\ program\ \$400|ultimate\ credit\ benefit\ package\ \$400|ultimate\ credit\ benefits\ package\ \$400|ultimate\ credit\ benefit\ plan\ \$400|ultimate\ credit\ benefits\ plan\ \$400|ultimate\ credit\ benefit\ program\ worth\ \$400|ultimate\ credit\ benefits\ program\ worth\ \$400|ultimate\ credit\ benefit\ package\ worth\ \$400|ultimate\ credit\ benefits\ package\ worth\ \$400|free\ ultimate\ credit\ benefit\ \$400|free\ ultimate\ credit\ benefits\ \$400|ultimate\ credit\ benefit\ for\ staff\?|ultimate\ credit\ benefits\ for\ staff\?|ultimate\ credit\ benefit\ for\ employees\?|ultimate\ credit\ benefits\ for\ employees\?|ultimate\ credit\ benefit\ for\ staff:|ultimate\ credit\ benefits\ for\ staff:|ultimate\ credit\ benefit\ for\ employees:|ultimate\ credit\ benefits\ for\ employees:|ultimate\ credit\ benefit\ for\ team\?|ultimate\ credit\ benefits\ for\ team\?|ultimate\ credit\ benefit\ for\ teams\?|ultimate\ credit\ benefits\ for\ teams\?|ultimate\ credit\ benefits\ for\ directors|ultimate\ credit\ benefits\ on\ joining|the\ ultimate\ credit\ benefits\ for\ employees|ultimate\ credit\ benefits\ package\ provided|ultimate\ credit\ benefits\ for\ gig\ workers|ultimate\ credit\ benefits\ worth\ \$200|ultimate\ credit\ benefits\ program\ on\ site|ultimate\ credit\ benefit\ \$250|ultimate\ credit\ benefit\ for\ ferrets|ultimate\ credit\ benefits\ for\ ferrets|ultimate\ credit\ benefit\ administration|ultimate\ credit\ benefits\ administration|ultimate\ credit\ benefit\ provided\ monthly|ultimate\ credit\ benefits\ provided\ monthly|ultimate\ credit\ benefits\ for\ nurses|ultimate\ credit\ benefits\ for\ drivers|ultimate\ credit\ benefit\ for\ all\ nurses|ultimate\ credit\ benefits\ for\ all\ nurses|ultimate\ credit\ benefit\ of\ \$12345|ultimate\ credit\ benefits\ of\ \$12345|ultimate\ credit\ benefit\ worth\ \$12345|ultimate\ credit\ benefits\ worth\ \$12345|ultimate\ credit\ benefit\ up\ to\ \$12345|ultimate\ credit\ benefits\ up\ to\ \$12345|ultimate\ credit\ benefit\ \$12345|ultimate\ credit\ benefits\ \$12345|\$12345\ ultimate\ credit\ benefit|\$12345\ ultimate\ credit\ benefits|up\ to\ \$12345\ ultimate\ credit\ benefit|up\ to\ \$12345\ ultimate\ credit\ benefits|a\ ultimate\-credit\-benefits|a\ ultimate\-credit\-benefit\ program|a\ ultimate\-credit\-benefits\ program|a\ ultimate\-credit\-benefit\ plan|a\ ultimate\-credit\-benefits\ plan|a\ ultimate\-credit\-benefit\ package|a\ ultimate\-credit\-benefits\ package|the\ ultimate\-credit\-benefit\ program|the\ ultimate\-credit\-benefits\ program|the\ ultimate\-credit\-benefit\ plan|the\ ultimate\-credit\-benefits\ plan|the\ ultimate\-credit\-benefit\ package|the\ ultimate\-credit\-benefits\ package|complimentary\ ultimate\ credit\ benefit\ for\ volunteers|complimentary\ ultimate\ credit\ benefits\ for\ volunteers|complimentary\ ultimate\ credit\ benefit\ for\ dependents|complimentary\ ultimate\ credit\ benefits\ for\ dependents|complimentary\ ultimate\ credit\ benefit\ for\ staff|complimentary\ ultimate\ credit\ benefits\ for\ staff|complimentary\ ultimate\ credit\ benefit\ for\ employees|complimentary\ ultimate\ credit\ benefits\ for\ employees|complimentary\ ultimate\-credit\-benefit|complimentary\ ultimate\-credit\-benefits|yearly\ ultimate\ credit\ benefit\ for\ volunteers|yearly\ ultimate\ credit\ benefits\ for\ volunteers|yearly\ ultimate\ credit\ benefit\ for\ dependents|yearly\ ultimate\ credit\ benefits\ for\ dependents|yearly\ ultimate\ credit\ benefit\ for\ staff|yearly\ ultimate\ credit\ benefits\ for\ staff|yearly\ ultimate\ credit\ benefit\ for\ employees|yearly\ ultimate\ credit\ benefits\ for\ employees|yearly\ ultimate\-credit\-benefit|yearly\ ultimate\-credit\-benefits|ultimate\ credit\ benefit\ for\ all\ volunteers|ultimate\ credit\ benefits\ for\ all\ volunteers|ultimate\ credit\ benefit\ for\ all\ dependents|ultimate\ credit\ benefits\ for\ all\ dependents|ultimate\ credit\ benefit\ program\ for\ volunteers|ultimate\ credit\ benefits\ program\ for\ volunteers|ultimate\ credit\ benefit\ program\ for\ dependents|ultimate\ credit\ benefits\ program\ for\ dependents|ultimate\ credit\ benefit\ plan\ for\ volunteers|ultimate\ credit\ benefits\ plan\ for\ volunteers|ultimate\ credit\ benefit\ plan\ for\ dependents|ultimate\ credit\ benefits\ plan\ for\ dependents|the\ ultimate\ credit\-benefit|free\ ultimate\-credit\-benefit|free\ ultimate\-credit\-benefits|monthly\ ultimate\-credit\-benefit|monthly\ ultimate\-credit\-benefits|our\ ultimate\-credit\-benefit|our\ ultimate\-credit\-benefits|your\ ultimate\-credit\-benefit|your\ ultimate\-credit\-benefits|with\ ultimate\-credit\-benefit|with\ ultimate\-credit\-benefits|includes\ ultimate\-credit\-benefit|includes\ ultimate\-credit\-benefits|includes\ a\ ultimate\-credit\-benefit|includes\ a\ ultimate\-credit\-benefits|includes\ the\ ultimate\-credit\-benefit|includes\ the\ ultimate\-credit\-benefits|with\ a\ ultimate\-credit\-benefit|with\ a\ ultimate\-credit\-benefits|with\ the\ ultimate\-credit\-benefit|with\ the\ ultimate\-credit\-benefits|free\ ultimate\ credit\-benefit|free\ ultimate\ credit\-benefits|monthly\ ultimate\ credit\-benefit|monthly\ ultimate\ credit\-benefits|our\ ultimate\ credit\-benefit|our\ ultimate\ credit\-benefits|ultimate\-credit\-benefit\ program|ultimate\-credit\-benefits\ program|free\ ultimate\-credit\-benefit\ program|monthly\ ultimate\-credit\-benefit\ program|ultimate\-credit\-benefit\ plan|ultimate\-credit\-benefits\ plan|free\ ultimate\-credit\-benefit\ plan|monthly\ ultimate\-credit\-benefit\ plan|ultimate\-credit\-benefit\ package|ultimate\-credit\-benefits\ package|free\ ultimate\-credit\-benefit\ package|monthly\ ultimate\-credit\-benefit\ package|\(ultimate\-credit\-benefit\)|\(ultimate\-credit\-benefits\)|\(ultimate\ credit\ benefits\)|\(ultimate\-credit\ benefit\)|\(ultimate\-credit\ benefits\)|ultimate\-credit\-benefit\.\.\.|ultimate\-credit\-benefits\.\.\.|excellent\ ultimate\ credit\ benefit|excellent\ ultimate\ credit\ benefits|excellent\ ultimate\-credit\-benefit|excellent\ ultimate\-credit\-benefits|generous\ ultimate\-credit\-benefit|generous\ ultimate\-credit\-benefits|a\ generous\ ultimate\ credit\ benefit|a\ generous\ ultimate\ credit\ benefits|a\ generous\ ultimate\-credit\-benefit|a\ generous\ ultimate\-credit\-benefits|the\ generous\ ultimate\ credit\ benefit|the\ generous\ ultimate\ credit\ benefits|the\ generous\ ultimate\-credit\-benefit|the\ generous\ ultimate\-credit\-benefits|great\ ultimate\-credit\-benefit|great\ ultimate\-credit\-benefits|fantastic\ ultimate\ credit\ benefit|fantastic\ ultimate\ credit\ benefits|fantastic\ ultimate\-credit\-benefit|fantastic\ ultimate\-credit\-benefits|amazing\ ultimate\-credit\-benefit|amazing\ ultimate\-credit\-benefits|superb\ ultimate\ credit\ benefit|superb\ ultimate\ credit\ benefits|superb\ ultimate\-credit\-benefit|superb\ ultimate\-credit\-benefits|outstanding\ ultimate\-credit\-benefit|outstanding\ ultimate\-credit\-benefits|incredible\ ultimate\ credit\ benefit|incredible\ ultimate\ credit\ benefits|incredible\ ultimate\-credit\-benefit|incredible\ ultimate\-credit\-benefits|ultimate\ credit\ benefit\ provided\ to\ staff|ultimate\ credit\ benefits\ provided\ to\ staff|ultimate\ credit\ benefit\ provided\ to\ employees|ultimate\ credit\ benefits\ provided\ to\ employees|ultimate\ credit\ benefit\ provided\ to\ all\ staff|ultimate\ credit\ benefits\ provided\ to\ all\ staff|ultimate\ credit\ benefit\ provided\ to\ all\ employees|ultimate\ credit\ benefits\ provided\ to\ all\ employees|ultimate\ credit\ benefit\ on\ offer|ultimate\ credit\ benefits\ on\ offer|ultimate\ credit\ benefit\ after\ 30\ days|ultimate\ credit\ benefits\ after\ 30\ days|ultimate\ credit\ benefit\ after\ 60\ days|ultimate\ credit\ benefits\ after\ 60\ days|ultimate\ credit\ benefit\ after\ 90\ days|ultimate\ credit\ benefits\ after\ 90\ days|ultimate\ credit\ benefit\ after\ 3\ months|ultimate\ credit\ benefits\ after\ 3\ months|ultimate\ credit\ benefit\ after\ six\ months|ultimate\ credit\ benefits\ after\ six\ months|ultimate\ credit\ benefits\ worth\ \$500|ultimate\ credit\ benefits\ worth\ \$100|ultimate\ credit\ benefit\ valued\ at\ \$500|ultimate\ credit\ benefits\ valued\ at\ \$500|ultimate\ credit\ benefit\ worth\ 500|ultimate\ credit\ benefits\ worth\ 500|ultimate\ credit\ benefit\ worth\ 500\ dollars|ultimate\ credit\ benefits\ worth\ 500\ dollars|a\ ultimate\ credit\ benefit\ on\ offer|the\ ultimate\ credit\ benefit\ on\ offer|ultimate﻿credit﻿benefit|ultimate﻿credit﻿benefits|ultimate\ credit﻿benefit|ultimate\ credit﻿benefits|ultimate﻿credit\ benefit|plus\ a\ ultimate\ credit\ benefit|plus\ a\ ultimate\ credit\ benefits|plus\ a\ ultimate\-credit\-benefit|plus\ a\ ultimate\-credit\-benefits|also\ a\ ultimate\ credit\ benefit|also\ a\ ultimate\ credit\ benefits|also\ a\ ultimate\-credit\-benefit|also\ a\ ultimate\-credit\-benefits|plus\ the\ ultimate\ credit\ benefit|plus\ the\ ultimate\ credit\ benefits|plus\ the\ ultimate\-credit\-benefit|plus\ the\ ultimate\-credit\-benefits|also\ the\ ultimate\ credit\ benefit|also\ the\ ultimate\ credit\ benefits|also\ the\ ultimate\-credit\-benefit|also\ the\ ultimate\-credit\-benefits|plus\ ultimate\-credit\-benefit|plus\ ultimate\-credit\-benefits|also\ ultimate\-credit\-benefit|also\ ultimate\-credit\-benefits|ultimate\ credit\ benefit\ worth\ up\ to\ \$500|ultimate\ credit\ benefits\ worth\ up\ to\ \$500|ultimate\ credit\ benefit\ worth\ up\ to\ \$100|ultimate\ credit\ benefits\ worth\ up\ to\ \$100|ultimate\ credit\ benefit\ worth\ up\ to\ \$250|ultimate\ credit\ benefits\ worth\ up\ to\ \$250|ultimate\ credit\ benefit\ worth\ up\ to\ \$1000|ultimate\ credit\ benefits\ worth\ up\ to\ \$1000|ultimate\ credit\ benefit\ worth\ up\ to\ 500\ dollars|ultimate\ credit\ benefits\ worth\ up\ to\ 500\ dollars|ultimate\ credit\ benefit\ on\ offer\ now|ultimate\ credit\ benefits\ on\ offer\ now|ultimate\ credit\ benefit\ after\ three\ months|ultimate\ credit\ benefits\ after\ three\ months|ultimate\ credit\ benefit\ after\ 6\ months|ultimate\ credit\ benefits\ after\ 6\ months|ultimate\ credit\ benefit\ after\ one\ year|ultimate\ credit\ benefits\ after\ one\ year|ultimate\ credit\ benefit\ after\ 1\ year|ultimate\ credit\ benefits\ after\ 1\ year|ultimate\ credit\ benefit\ after\ 12\ months|ultimate\ credit\ benefits\ after\ 12\ months|ultimate\ credit\ benefit\ from\ day\ 1|ultimate\ credit\ benefits\ from\ day\ 1|ultimate\ credit\ benefit\ starting\ day\ one|ultimate\ credit\ benefits\ starting\ day\ one|ultimate\ credit\ benefit\ after\ 90\ days\ of\ employment|ultimate\ credit\ benefits\ after\ 90\ days\ of\ employment|ultimate\ credit\ benefit\ provided\ to\ all\ team\ members|ultimate\ credit\ benefits\ provided\ to\ all\ team\ members|ultimate\ credit\ benefits\ for\ all\ team\ members|a\ ultimate\ credit\ benefit\ worth\ \$500|the\ ultimate\ credit\ benefit\ worth\ \$500|a\ ultimate\ credit\ benefits\ on\ offer|the\ ultimate\ credit\ benefits\ on\ offer|a\ ultimate\ credit\ benefit\ on\ offer\ now|the\ ultimate\ credit\ benefit\ on\ offer\ now|plus\ a\ ultimate\ credit\ benefit\ program|also\ a\ ultimate\ credit\ benefit\ program|ultimate\ credit\ benefit\ program\ on\ offer|ultimate\ credit\ benefits\ program\ on\ offer|ultimate\ credit\ benefit\ perk\ on\ offer|ultimate\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
