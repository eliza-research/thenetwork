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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ program|muaythai\ ticket\ provided\ benefit|muaythai\ ticket\ allowance\ benefit|muaythai\ ticket\ stipend\ benefit|muaythai\ ticket\ coverage\ benefit|muaythai\ ticket\ perk\ benefit\ program|muaythai\ ticket\ access\ benefit\ program|muaythai\ ticket\ benefit\ provided|employee\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ program\ provided|muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ included|muaythai\ ticket\ benefit\ package|includes\ muaythai\ ticket\ benefit|free\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\-program|muaythai\-ticket\ benefit\-program|muaythai\ ticket\ benefit\ plan|muaythai\ ticket\ benefit\ offered|muaythai\ ticket\ benefits\ program|muaythai\ ticket\-benefit|muaythai\-ticket\ benefit|muaythai\-ticket\-benefit|muaythai\ ticket\-benefit\ program|muaythai\ ticket\ benefits\ package|employee\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefits\ included|muaythai\-ticket\ benefits|muaythai\ ticket\ benefits\ plan|muaythai\ ticket\ benefits\ offered|includes\ muaythai\ ticket\ benefits|free\ muaythai\ ticket\ benefits|a\ muaythai\ ticket\ benefit|the\ muaythai\ ticket\ benefit|\(muaythai\ ticket\ benefit\)|muaythai\ ticket\ benefit\?|muaythai\ ticket\ benefit:|muaythai–ticket\ benefit|a\ muaythai\ ticket\ benefits|the\ muaythai\ ticket\ benefits|free\ muaythai\ ticket\ benefits\ program|includes\ muaythai\ ticket\ benefit\ program|free\ muaythai\ ticket\ benefit\ program|muaythai\ ticket\ benefit\ available|muaythai\ ticket\ benefits\ available|our\ muaythai\ ticket\ benefit|with\ muaythai\ ticket\ benefit|muaythai\ ticket–benefit|muaythai\ ticket\ benefit\ for\ employees|muaythai\ ticket\ benefits\ for\ employees|muaythai\ ticket\ benefit\ for\ staff|muaythai\ ticket\ benefits\ for\ staff|muaythai\ ticket\ benefit\ for\ all\ staff|muaythai\ ticket\ benefits\ for\ all\ staff|muaythai—ticket\ benefit|muaythai\ ticket—benefit|muaythai—ticket\ benefits|muaythai\ ticket—benefits|muaythai–ticket\ benefits|muaythai\ ticket–benefits|muaythai\ ticket\-benefits|muaythai\-ticket\-benefits|muaythai\ ticket\-benefits\ program|muaythai\-ticket\ benefits\ program|muaythai\ ticket\ benefit\ for\ all\ employees|muaythai\ ticket\ benefits\ for\ all\ employees|muaythai\-ticket\ benefit\ program|muaythai\-ticket\ benefit\ plan|muaythai\-ticket\ benefits\ plan|muaythai\ ticket\ benefit\ programs|muaythai\ ticket\ benefits\ programs|muaythai\ ticket\ benefits\-program|muaythai–ticket\ benefit\ program|muaythai—ticket\ benefit\ program|a\ muaythai\ ticket\ benefit\ program|the\ muaythai\ ticket\ benefit\ program|a\ muaythai\ ticket\ benefits\ program|muaythai–ticket–benefit|muaythai–ticket–benefits|muaythai—ticket—benefit|muaythai\ ticket\ benefit\ for\ team|muaythai\ ticket\ benefits\ for\ team|muaythai\ ticket\ benefit\ for\ the\ team|muaythai\ ticket\ benefits\ for\ the\ team|including\ muaythai\ ticket\ benefit|including\ muaythai\ ticket\ benefits|includes\ a\ muaythai\ ticket\ benefit|includes\ the\ muaythai\ ticket\ benefit|including\ a\ muaythai\ ticket\ benefit|including\ the\ muaythai\ ticket\ benefit|your\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ packages|muaythai\ ticket\ benefit\ plans|muaythai\ ticket\ benefits\ packages|muaythai\ ticket\ benefits\ plans|muaythai\ ticket\ benefit\ for\ everyone|muaythai\ ticket\ benefits\ for\ everyone|muaythai\ ticket\ benefit\ for\ members|muaythai\ ticket\ benefit\ for\ workers|muaythai—ticket—benefits|muaythai\ ticket\ benefit\ for\ team\ members|muaythai\ ticket\ benefit\ for\ colleagues|muaythai\ ticket\ benefits\ for\ colleagues|muaythai\ ticket\ benefit\ for\ teammates|muaythai\ ticket\ benefits\ for\ teammates|muaythai\ ticket\ benefits\ for\ workers|muaythai\ ticket\ benefit\ for\ all\ workers|muaythai\ ticket\ benefit\ for\ personnel|muaythai\ ticket\ benefits\ for\ personnel|muaythai\ ticket\ benefits\ for\ all\ workers|muaythai\ ticket\ benefits\ for\ all\ members|muaythai\ ticket\ benefit\ for\ all\ members|muaythai\ ticket\ benefit\ program\ for\ employees|muaythai\ ticket\ benefits\ program\ for\ employees|muaythai\ ticket\ benefit\ plan\ for\ staff|muaythai\ ticket\ benefits\ plan\ for\ staff|muaythai\ ticket\ benefit\ program\ for\ staff|muaythai\ ticket\ benefit\ plan\ for\ employees|muaythai\ ticket\ benefits\ program\ for\ staff|muaythai\ ticket\ benefits\ plan\ for\ employees|muaythai\ ticket\ benefit\ for\ our\ staff|muaythai\ ticket\ benefits\ for\ our\ staff|muaythai\ ticket\ benefit\ for\ our\ team|muaythai\ ticket\ benefits\ for\ our\ team|muaythai\ ticket\ benefit\ for\ our\ employees|employee\ muaythai\ ticket\ benefit\ program|employee\ muaythai\ ticket\ benefits\ program|employee\ muaythai\ ticket\ benefit\ plan|employees\ muaythai\ ticket\ benefit\ program|staff\ muaythai\ ticket\ benefit\ program|monthly\ muaythai\ ticket\ benefit|monthly\ muaythai\ ticket\ benefits|monthly\ muaythai\ ticket\ benefit\ program|monthly\ muaythai\ ticket\ benefits\ program|monthly\ muaythai\ ticket\ benefit\ plan|monthly\ muaythai\ ticket\ benefits\ plan|free\ muaythai\ ticket\ benefit\ plan|free\ muaythai\ ticket\ benefits\ plan|muaythai\ ticket\ benefit\ plan\ provided|muaythai\ ticket\ benefits\ plan\ provided|muaythai\ ticket\ benefit\ package\ provided|our\ muaythai\ ticket\ benefits|muaythai\-ticket\ benefit\ for\ staff|muaythai\-ticket\ benefits\ for\ staff|muaythai\-ticket\ benefit\ for\ employees|muaythai\-ticket\ benefit\ for\ team|muaythai\-ticket\ benefit\ for\ all\ employees|muaythai\-ticket\ benefit\ for\ all\ staff|muaythai\ ticket\ benefit\ for\ contractors|muaythai\ ticket\ benefits\ for\ contractors|muaythai\ ticket\ benefit\ scheme|muaythai\ ticket\ benefits\ scheme|a\ muaythai\-ticket\-benefit|a\ muaythai\-ticket\ benefit|a\ muaythai\ ticket\-benefit|the\ muaythai\-ticket\-benefit|the\ muaythai\-ticket\ benefits|the\ muaythai\ ticket\-benefits|the\ muaythai\-ticket\-benefits|muaythai\-ticket\ benefits\ programs|muaythai\-ticket\-benefits\ programs|muaythai\ ticket\-benefits\ programs|annual\ muaythai\ ticket\ benefit|annual\ muaythai\ ticket\ benefits|annual\ muaythai\ ticket\ benefit\ program|annual\ muaythai\ ticket\ benefit\ plan|muaythai\ ticket\ benefit\ for\ interns|muaythai\ ticket\ benefits\ for\ interns|muaythai\ ticket\ benefit\ program\ for\ interns|generous\ muaythai\ ticket\ benefit|generous\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ for\ you|muaythai\ ticket\ benefits\ for\ you|with\ a\ muaythai\ ticket\ benefit|with\ a\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ program\ for\ team|muaythai\ ticket\ benefits\ program\ for\ team|muaythai\ ticket\ benefit\ plan\ for\ team|muaythai\ ticket\ benefits\ plan\ for\ team|muaythai\ ticket\ benefit\ program\ for\ the\ team|muaythai\ ticket\ benefit\ plan\ for\ the\ team|muaythai\ ticket\ benefit\ program\ for\ our\ team|muaythai\ ticket\ benefit\ plan\ for\ our\ team|muaythai\ ticket\ benefit\ package\ for\ team|muaythai\ ticket\ benefits\ package\ for\ team|muaythai\ ticket\ benefit\ programs\ for\ team|muaythai\ ticket\ benefit\ plans\ for\ team|muaythai\ ticket\ benefit\ for\ new\ hires|muaythai\ ticket\ benefits\ for\ new\ hires|muaythai\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ muaythai\ ticket\ benefit|quarterly\ muaythai\ ticket\ benefits|quarterly\ muaythai\ ticket\ benefit\ program|quarterly\ muaythai\ ticket\ benefit\ plan|muaythai\ tickets\ benefit|muaythai\ tickets\ benefits|muaythai\ ticket\ benefit\ monthly|muaythai\ ticket\ benefits\ monthly|wellness\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\.\.\.|muaythai\ ticket\ benefit\ program\ for\ all\ employees|muaythai\ ticket\ benefit\ plan\ for\ all\ staff|muaythai\ ticket\ benefit\ package\ for\ employees|muaythai\ ticket\ benefit\ program\ for\ contractors|muaythai\ ticket\ benefit\ scheme\ for\ employees|muaythai\ ticket\ benefit\ for\ all\ team\ members|muaythai\ ticket\ benefit\ available\ for\ employees|muaythai\ ticket\ benefit\ included\ for\ staff|muaythai\ ticket\ benefit\ stipend|muaythai\ ticket\ benefit\ of\ \$100|muaythai\ ticket\ benefits\ program\ for\ all\ employees|muaythai\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ muaythai\ ticket\ benefit|free\ monthly\ muaythai\ ticket\ benefits|monthly\ free\ muaythai\ ticket\ benefit|free\ weekly\ muaythai\ ticket\ benefit|free\ annual\ muaythai\ ticket\ benefit|free\ quarterly\ muaythai\ ticket\ benefit|weekly\ muaythai\ ticket\ benefit|weekly\ muaythai\ ticket\ benefits|daily\ muaythai\ ticket\ benefit|daily\ muaythai\ ticket\ benefits|generous\ muaythai\ ticket\ benefit\ program|generous\ muaythai\ ticket\ benefits\ program|generous\ muaythai\ ticket\ benefit\ plan|generous\ muaythai\ ticket\ benefit\ package|monthly\ muaythai\ ticket\ benefit\ package|monthly\ muaythai\ ticket\ benefits\ package|annual\ muaythai\ ticket\ benefit\ package|quarterly\ muaythai\ ticket\ benefit\ package|weekly\ muaythai\ ticket\ benefit\ package|monthly\ muaythai\ ticket\ stipend\ benefit|muaythai\ ticket\ benefit\ entitlement|muaythai\ ticket\ benefits\ entitlement|muaythai\ ticket\ benefit\ offer|muaythai\ ticket\ benefits\ offer|muaythai\ ticket\ benefit\ perk|muaythai\ ticket\ benefits\ perk|muaythai\ ticket\ benefit\ available\ for\ staff|muaythai\ ticket\ benefit\ \(included\)|muaythai\ ticket\ benefits\ \(included\)|free\ muaythai\ ticket\ benefit\ for\ staff|free\ muaythai\ ticket\ benefits\ for\ staff|free\ muaythai\ ticket\ benefit\ for\ employees|free\ muaythai\ ticket\ benefits\ for\ employees|free\ muaythai\ ticket\ benefit\ for\ team|free\ muaythai\ ticket\ benefit\ for\ all\ staff|free\ muaythai\ ticket\ benefit\ for\ our\ staff|free\ muaythai\ ticket\ benefit\ for\ our\ team|our\ muaythai\ ticket\ benefit\ program|our\ muaythai\ ticket\ benefits\ program|our\ muaythai\ ticket\ benefit\ plan|our\ muaythai\ ticket\ benefits\ plan|our\ muaythai\ ticket\ benefit\ package|our\ muaythai\ ticket\ benefits\ package|your\ muaythai\ ticket\ benefit\ program|your\ muaythai\ ticket\ benefit\ plan|muaythai\ ticket\ benefit\ for\ remote\ staff|muaythai\ ticket\ benefits\ for\ remote\ staff|muaythai\ ticket\ benefit\ for\ remote\ employees|muaythai\ ticket\ benefits\ for\ remote\ employees|muaythai\ ticket\ benefit\ for\ remote\ team|muaythai\ ticket\ benefit\ for\ remote\ workers|muaythai\ ticket\ benefit\ for\ remote\ team\ members|remote\ muaythai\ ticket\ benefit|remote\ muaythai\ ticket\ benefits|remote\ muaythai\ ticket\ benefit\ program|muaythai\ ticket\ benefit\ for\ hybrid\ staff|muaythai\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ for\ on\-site\ staff|staff\ muaythai\ ticket\ benefit|staff\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ schemes|muaythai\ ticket\ benefits\ schemes|muaythai\ ticket\ benefit\ of\ \$50|muaythai\ ticket\ benefits\ of\ \$50|muaythai\ ticket\ benefit\ of\ \$25|muaythai\ ticket\ benefit\ of\ \$200|monthly\ free\ muaythai\ ticket\ benefits|free\ monthly\ muaythai\ ticket\ benefit\ program|with\ muaythai\ ticket\ benefits|with\ the\ muaythai\ ticket\ benefit|with\ the\ muaythai\ ticket\ benefits|our\ muaythai\ ticket\ benefit\ for\ staff|our\ muaythai\ ticket\ benefits\ for\ staff|our\ muaythai\ ticket\ benefit\ for\ employees|our\ muaythai\ ticket\ benefit\ for\ team|your\ muaythai\ ticket\ benefit\ for\ staff|muaythai\ ticket\ benefits\ provided|muaythai\ ticket\ benefit\ provided\ for\ staff|weekly\ muaythai\ ticket\ benefit\ program|weekly\ muaythai\ ticket\ benefits\ program|weekly\ muaythai\ ticket\ benefit\ plan|daily\ muaythai\ ticket\ benefit\ program|muaythai\ ticket\ benefit\ for\ part\-timers|muaythai\ ticket\ benefits\ for\ part\-timers|muaythai\ ticket\ benefit\ for\ part\-time\ staff|muaythai\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ muaythai\ ticket\ benefit|complimentary\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ for\ vendors|muaythai\ ticket\ benefits\ for\ vendors|muaythai\ ticket\ benefit\ onsite|muaythai\ ticket\ benefits\ onsite|muaythai\ ticket\ benefit\ on\-site|muaythai\ ticket\ benefit\ for\ seasonal\ staff|muaythai\ ticket\ benefits\ for\ seasonal\ staff|muaythai\ ticket\ benefit\ for\ temporary\ staff|muaythai\ ticket\ benefits\ for\ temporary\ staff|muaythai\ ticket\ benefit\ for\ contract\ staff|muaythai\ ticket\ benefits\ for\ contract\ staff|muaythai\ ticket\ benefits\ for\ on\-site\ staff|muaythai\ ticket\ benefits\ for\ on\-site\ employees|muaythai\ ticket\ benefits\ for\ hybrid\ staff|muaythai\ ticket\ benefits\ for\ hybrid\ employees|muaythai\ ticket\ benefit\ for\ hybrid\ team|muaythai\ ticket\ benefits\ for\ hybrid\ team|muaythai\ ticket\ benefits\ for\ remote\ workers|muaythai\ ticket\ benefit\ for\ on\-site\ team|muaythai\ ticket\ benefits\ for\ on\-site\ team|muaythai\ ticket\ benefit\ for\ on\-site\ workers|muaythai\ ticket\ benefits\ for\ on\-site\ workers|muaythai\ ticket\ benefit\ included\ for\ everyone|muaythai\ ticket\ benefits\ included\ for\ everyone|muaythai\ ticket\ benefit\ \(free\)|muaythai\ ticket\ benefits\ \(free\)|muaythai\ ticket\ benefit\ for\ seasonal\ employees|muaythai\ ticket\ benefit\ for\ temporary\ employees|seasonal\ muaythai\ ticket\ benefit|temporary\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ for\ seasonal\ workers|muaythai\ ticket\ benefits\ for\ seasonal\ workers|muaythai\ ticket\ benefit\ for\ contract\ workers|muaythai\ ticket\ benefits\ for\ contract\ workers|muaythai\ ticket\ benefit\ for\ hybrid\ workers|muaythai\ ticket\ benefits\ for\ hybrid\ workers|muaythai\ ticket\ benefit\ options|muaythai\ ticket\ benefits\ options|muaythai\ ticket\ benefit\ option|muaythai\ ticket\ benefit\ for\ volunteers|muaythai\ ticket\ benefits\ for\ volunteers|muaythai\ ticket\ benefits\?|muaythai\ ticket\ benefits:|muaythai\ ticket\ benefits\.|muaythai\ ticket\ benefits!|muaythai\ ticket\ benefits\)|muaythai\ ticket\ benefit\ included\ for\ all|employees\ muaythai\ ticket\ benefit|employees\ muaythai\ ticket\ benefits|a\ muaythai\ ticket\ benefit\ for\ employees|a\ muaythai\ ticket\ benefit\ for\ staff|the\ muaythai\ ticket\ benefit\ for\ employees|the\ muaythai\ ticket\ benefit\ for\ staff|muaythai\ ticket\ benefit\ for\ the\ whole\ team|muaythai\ ticket\ benefits\ for\ the\ whole\ team|muaythai\ ticket\ benefit\ for\ everybody|muaythai\ ticket\ benefits\ for\ everybody|paid\ muaythai\ ticket\ benefit|paid\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ reimbursement|muaythai\ ticket\ benefits\ reimbursement|muaythai\ ticket\ benefit\ for\ new\ staff|muaythai\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ muaythai\ ticket\ benefit|includes\ generous\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ for\ new\ employees|muaythai\ ticket\ benefits\ for\ new\ employees|muaythai\ ticket\ benefit\ for\ all|muaythai\ ticket\ benefits\ for\ all|muaythai\ ticket\ benefit\ for\ the\ staff|muaythai\ ticket\ benefits\ for\ the\ staff|muaythai\ ticket\ benefit\ for\ the\ employees|muaythai\ ticket\ benefits\ for\ the\ employees|muaythai\ ticket\ benefit\ for\ people|muaythai\ ticket\ benefits\ for\ people|muaythai\ ticket\ benefit\ for\ the\ office|muaythai\ ticket\ benefits\ for\ the\ office|offers\ muaythai\ ticket\ benefit|offers\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ at\ no\ cost|muaythai\ ticket\ benefits\ at\ no\ cost|muaythai\ ticket\ benefit\ annually|muaythai\ ticket\ benefits\ annually|muaythai\ ticket\ benefit\ yearly|muaythai\ ticket\ benefits\ yearly|muaythai\ ticket\ benefit\ for\ staff\ members|muaythai\ ticket\ benefits\ for\ staff\ members|muaythai\ ticket\ benefit\ of\ \$75|muaythai\ ticket\ benefit\ of\ \$150|muaythai\ ticket\ benefit\ of\ \$1000|yearly\ muaythai\ ticket\ benefit|yearly\ muaythai\ ticket\ benefits|we\ offer\ a\ muaythai\ ticket\ benefit|we\ offer\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ applies|muaythai\ ticket\ benefits\ apply|muaythai\ ticket\ benefit\ eligibility|muaythai\ ticket\ benefits\ eligibility|muaythai\ ticket\ benefit\ for\ freelancers|muaythai\ ticket\ benefits\ for\ freelancers|muaythai\ ticket\ benefit\ for\ gig\ workers|muaythai\ ticket\ benefit\ for\ shift\ workers|muaythai\ ticket\ benefit\ for\ night\ staff|muaythai\ ticket\ benefit\ for\ weekend\ staff|muaythai\ ticket\ benefit\ for\ hourly\ staff|muaythai\ ticket\ benefit\ for\ managers|muaythai\ ticket\ benefit\ for\ directors|muaythai\ ticket\ benefit\ for\ drivers|muaythai\ ticket\ benefit\ for\ nurses|muaythai\ ticket\ benefit\ for\ trainees|muaythai\ ticket\ benefit\ for\ part\-time\ workers|muaythai\ ticket\ benefits\ for\ part\-time\ workers|muaythai\ ticket\ benefit\ for\ full\-time\ workers|muaythai\ ticket\ benefits\ for\ full\-time\ workers|muaythai\ ticket\ benefit\ for\ our\ contractors|muaythai\ ticket\ benefits\ for\ our\ contractors|muaythai\ ticket\ benefit\ of\ \$250|muaythai\ ticket\ benefit\ of\ \$300|muaythai\ ticket\ benefit\ worth\ \$100|muaythai\ ticket\ benefit\ worth\ \$500|muaythai\ ticket\ benefit\ up\ to\ \$100|muaythai\ ticket\ benefits\ up\ to\ \$100|muaythai\ ticket\ benefit\ \(monthly\)|muaythai\ ticket\ benefits\ \(monthly\)|muaythai\ ticket\ benefit\ \(remote\)|muaythai\ ticket\ benefit\ \(for\ employees\)|muaythai\ ticket\ benefit\ subsidy|muaythai\ ticket\ benefit\ discount|muaythai\ ticket\ benefit\ voucher|subsidized\ muaythai\ ticket\ benefit|subsidized\ muaythai\ ticket\ benefits|company\ muaythai\ ticket\ benefit|company\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ –\ program|muaythai\ ticket\ benefit\ –\ included|muaythai\ ticket\ benefit!!|muaythai\ ticket\ benefits!!|muaythai\ ticket\ benefit!\?|muaythai\ ticket\ benefit\ for\ students|muaythai\ ticket\ benefits\ for\ students|muaythai\ ticket\ benefit\ for\ learners|muaythai\ ticket\ benefits\ for\ learners|muaythai\ ticket\ benefit\ for\ pupils|muaythai\ ticket\ benefit\ for\ teachers|muaythai\ ticket\ benefit\ for\ parents|muaythai\ ticket\ benefit\ for\ graduates|muaythai\ ticket\ benefit\ for\ alumni|muaythai\ ticket\ benefit\ for\ a\ student|student\ muaythai\ ticket\ benefit|student\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ credit|muaythai\ ticket\ benefits\ credit|muaythai\ ticket\ benefit\ credits|muaythai\ ticket\ benefit\ worth\ \$250|muaythai\ ticket\ benefits\ worth\ \$250|muaythai\ ticket\ benefit\ worth\ \$50|muaythai\ ticket\ benefit\ worth\ \$200|muaythai\ ticket\ benefit\ worth\ \$75|muaythai\ ticket\ benefit\ worth\ \$150|muaythai\ ticket\ benefit\ of\ \$500|muaythai\ ticket\ benefits\ of\ \$500|muaythai\ ticket\ benefit\ up\ to\ \$250|muaythai\ ticket\ benefits\ up\ to\ \$250|muaythai\ ticket\ benefit\ allowance|muaythai\ ticket\ benefits\ allowance|muaythai\ ticket\ benefit\ cashback|muaythai\ ticket\ benefit\ rebate|muaythai\ ticket\ benefit\ refund|muaythai\ ticket\ benefit\-programs|muaythai\ ticket\ benefits\-programs|muaythai\ ticket\ benefit\-plans|muaythai\ ticket\ benefit\-packages|muaythai\ ticket\ benefit–program|muaythai\ ticket\ benefit–programs|muaythai\ ticket\ benefit–plan|muaythai\ ticket\ benefit–plans|muaythai\ ticket\ benefit–package|muaythai\ ticket\ benefit–packages|muaythai\ ticket\ benefits–program|muaythai\ ticket\ benefits–programs|muaythai\ ticket\ benefit—program|muaythai\ ticket\ benefit—programs|muaythai\ ticket\ benefit—plan|muaythai\ ticket\ benefit—package|muaythai\ ticket\ benefit\ \(staff\)|muaythai\ ticket\ benefits\ \(staff\)|muaythai\ ticket\ benefit\ \(employees\)|muaythai\ ticket\ benefit\ \(team\)|muaythai\ ticket\ benefit\ \(all\ staff\)|muaythai\ ticket\ benefit\ \(everyone\)|muaythai\ ticket\ benefit\ \(for\ staff\)|no\ muaythai\ ticket\ benefit|no\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ policy|muaythai\ ticket\ benefits\ policy|muaythai\ ticket\ benefit\ policies|muaythai\ ticket\ benefits–plan|muaythai\ ticket\ benefits–plans|muaythai\ ticket\ benefits–package|muaythai\ ticket\ benefits–packages|muaythai\ ticket\ benefits—program|muaythai\ ticket\ benefits—programs|muaythai\ ticket\ benefits—plan|muaythai\ ticket\ benefits—plans|muaythai\ ticket\ benefits—package|muaythai\ ticket\ benefits—packages|muaythai\ ticket\ benefit—plans|muaythai\ ticket\ benefit—packages|muaythai\ ticket\ benefit\-perk|muaythai\ ticket\ benefit\-perks|muaythai\ ticket\ benefits\-perk|muaythai\ ticket\ benefit\-scheme|muaythai\ ticket\ benefit\-schemes|muaythai\ ticket\ benefit\-option|muaythai\ ticket\ benefit\-options|muaythai\ ticket\ benefit\-policy|muaythai\ ticket\ benefit\-policies|muaythai\ ticket\ benefit\-entitlement|muaythai\ ticket\ benefit\-reimbursement|muaythai\ ticket\ benefit\-stipend|muaythai\ ticket\ benefit\-allowance|a\ muaythai\ ticket\ benefit\ plan|a\ muaythai\ ticket\ benefit\ plans|a\ muaythai\ ticket\ benefit\ package|a\ muaythai\ ticket\ benefit\ packages|a\ muaythai\ ticket\ benefits\ plan|a\ muaythai\ ticket\ benefits\ package|a\ muaythai\ ticket\ benefit\ perk|a\ muaythai\ ticket\ benefit\ scheme|a\ muaythai\ ticket\ benefit\ policy|the\ muaythai\ ticket\ benefit\ plan|the\ muaythai\ ticket\ benefit\ package|the\ muaythai\ ticket\ benefits\ plan|the\ muaythai\ ticket\ benefits\ package|the\ muaythai\ ticket\ benefit\ perk|the\ muaythai\ ticket\ benefit\ scheme|muaythai\ ticket\ benefit\ today|muaythai\ ticket\ benefits\ today|muaythai\ ticket\ benefit\ now|muaythai\ ticket\ benefits\ now|muaythai\ ticket\ benefit\ plan\ today|muaythai\ ticket\ benefit\ program\ today|muaythai\ ticket\ benefit\ of\ \$400|muaythai\ ticket\ benefits\ of\ \$400|muaythai\ ticket\ benefit\ worth\ \$400|muaythai\ ticket\ benefits\ worth\ \$400|muaythai\ ticket\ benefit\ up\ to\ \$400|muaythai\ ticket\ benefits\ up\ to\ \$400|muaythai\ ticket\ benefit\ of\ \$600|muaythai\ ticket\ benefits\ of\ \$600|muaythai\ ticket\ benefit\ worth\ \$600|muaythai\ ticket\ benefits\ worth\ \$600|muaythai\ ticket\ benefit\ up\ to\ \$600|muaythai\ ticket\ benefits\ up\ to\ \$600|muaythai\ ticket\ benefit\ of\ \$800|muaythai\ ticket\ benefits\ of\ \$800|muaythai\ ticket\ benefit\ worth\ \$800|muaythai\ ticket\ benefits\ worth\ \$800|muaythai\ ticket\ benefit\ up\ to\ \$800|muaythai\ ticket\ benefits\ up\ to\ \$800|muaythai\ ticket\ benefit\ for\ dads|muaythai\ ticket\ benefits\ for\ dads|muaythai\ ticket\ benefit\ for\ fathers|muaythai\ ticket\ benefits\ for\ fathers|muaythai\ ticket\ benefits\ for\ parents|muaythai\ ticket\ benefit\ for\ crew|muaythai\ ticket\ benefits\ for\ crew|muaythai\ ticket\ benefit\ for\ aides|muaythai\ ticket\ benefits\ for\ aides|muaythai\ ticket\ benefit\ for\ temps|muaythai\ ticket\ benefits\ for\ temps|muaythai\ ticket\ benefit\ for\ helpers|muaythai\ ticket\ benefits\ for\ helpers|muaythai\ ticket\ benefit\ for\ apprentices|muaythai\ ticket\ benefits\ for\ apprentices|muaythai\ ticket\ benefit\ for\ applicants|muaythai\ ticket\ benefits\ for\ applicants|muaythai\ ticket\ benefit\ for\ candidates|muaythai\ ticket\ benefits\ for\ candidates|muaythai\ ticket\ benefit\ for\ executives|muaythai\ ticket\ benefits\ for\ executives|muaythai\ ticket\ benefit\ bonus|muaythai\ ticket\ benefits\ bonus|muaythai\ ticket\ benefit\ grant|muaythai\ ticket\ benefits\ grant|muaythai\ ticket\ benefit\ points|muaythai\ ticket\ benefits\ points|muaythai\ ticket\ benefit\ reward|muaythai\ ticket\ benefits\ reward|muaythai\ ticket\ benefit\ coverage|muaythai\ ticket\ benefits\ coverage|muaythai\ ticket\ benefit\ fund|muaythai\ ticket\ benefits\ fund|muaythai\ ticket\ benefit\ support|muaythai\ ticket\ benefits\ support|additional\ muaythai\ ticket\ benefit|additional\ muaythai\ ticket\ benefits|extra\ muaythai\ ticket\ benefit|extra\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ \$400|muaythai\ ticket\ benefits\ \$400|muaythai\ ticket\ benefit\ \$600|muaythai\ ticket\ benefits\ \$600|muaythai\ ticket\ benefit\ \$800|muaythai\ ticket\ benefits\ \$800|muaythai\ ticket\ benefit\ \$900|muaythai\ ticket\ benefits\ \$900|muaythai\ ticket\ benefit\ of\ \$900|muaythai\ ticket\ benefits\ of\ \$900|muaythai\ ticket\ benefit\ worth\ \$900|muaythai\ ticket\ benefits\ worth\ \$900|muaythai\ ticket\ benefit\ up\ to\ \$900|muaythai\ ticket\ benefits\ up\ to\ \$900|muaythai\ ticket\ benefit\ for\ moms|muaythai\ ticket\ benefits\ for\ moms|muaythai\ ticket\ benefit\ for\ mothers|muaythai\ ticket\ benefits\ for\ mothers|muaythai\ ticket\ benefit\ for\ kids|muaythai\ ticket\ benefits\ for\ kids|muaythai\ ticket\ benefit\ for\ children|muaythai\ ticket\ benefits\ for\ children|muaythai\ ticket\ benefit\ for\ seniors|muaythai\ ticket\ benefits\ for\ seniors|muaythai\ ticket\ benefit\ for\ retirees|muaythai\ ticket\ benefits\ for\ retirees|muaythai\ ticket\ benefit\ for\ veterans|muaythai\ ticket\ benefits\ for\ veterans|muaythai\ ticket\ benefit\ for\ spouses|muaythai\ ticket\ benefits\ for\ spouses|muaythai\ ticket\ benefit\ for\ partners|muaythai\ ticket\ benefits\ for\ partners|muaythai\ ticket\ benefit\ for\ families|muaythai\ ticket\ benefits\ for\ families|muaythai\ ticket\ benefit\ for\ dependents|muaythai\ ticket\ benefits\ for\ dependents|muaythai\ ticket\ benefit\ card|muaythai\ ticket\ benefits\ card|muaythai\ ticket\ benefit\ pass|muaythai\ ticket\ benefits\ pass|muaythai\ ticket\ benefit\ access|muaythai\ ticket\ benefits\ access|muaythai\ ticket\ benefit\ entry|muaythai\ ticket\ benefits\ entry|muaythai\ ticket\ benefit\ \$1000|muaythai\ ticket\ benefits\ \$1000|muaythai\ ticket\ benefit\ worth\ \$1000|muaythai\ ticket\ benefits\ worth\ \$1000|muaythai\ ticket\ benefit\ up\ to\ \$1000|muaythai\ ticket\ benefits\ up\ to\ \$1000|muaythai\ ticket\ benefit\ \$125|muaythai\ ticket\ benefits\ \$125|muaythai\ ticket\ benefit\ \$175|muaythai\ ticket\ benefits\ \$175|muaythai\ ticket\ benefit\ for\ grandparents|muaythai\ ticket\ benefits\ for\ grandparents|muaythai\ ticket\ benefit\ for\ toddlers|muaythai\ ticket\ benefits\ for\ toddlers|muaythai\ ticket\ benefit\ for\ infants|muaythai\ ticket\ benefits\ for\ infants|muaythai\ ticket\ benefit\ for\ babies|muaythai\ ticket\ benefits\ for\ babies|muaythai\ ticket\ benefit\ for\ teens|muaythai\ ticket\ benefits\ for\ teens|muaythai\ ticket\ benefit\ for\ teenagers|muaythai\ ticket\ benefits\ for\ teenagers|muaythai\ ticket\ benefit\ for\ adults|muaythai\ ticket\ benefits\ for\ adults|muaythai\ ticket\ benefit\ for\ women|muaythai\ ticket\ benefits\ for\ women|muaythai\ ticket\ benefit\ for\ men|muaythai\ ticket\ benefits\ for\ men|muaythai\ ticket\ benefit\ for\ girls|muaythai\ ticket\ benefits\ for\ girls|muaythai\ ticket\ benefit\ for\ boys|muaythai\ ticket\ benefits\ for\ boys|muaythai\ ticket\ benefit\ ticket|muaythai\ ticket\ benefits\ ticket|muaythai\ ticket\ benefits\ voucher|muaythai\ ticket\ benefit\ membership|muaythai\ ticket\ benefits\ membership|muaythai\ ticket\ benefit\ subscription|muaythai\ ticket\ benefits\ subscription|muaythai\ ticket\ benefit\ \$1500|muaythai\ ticket\ benefits\ \$1500|muaythai\ ticket\ benefit\ worth\ \$1500|muaythai\ ticket\ benefits\ worth\ \$1500|muaythai\ ticket\ benefit\ up\ to\ \$1500|muaythai\ ticket\ benefits\ up\ to\ \$1500|muaythai\ ticket\ benefit\ \$225|muaythai\ ticket\ benefits\ \$225|muaythai\ ticket\ benefit\ \$275|muaythai\ ticket\ benefits\ \$275|muaythai\ ticket\ benefit\ is\ included|muaythai\ ticket\ benefits\ are\ included|muaythai\ ticket\ benefit\ is\ provided|muaythai\ ticket\ benefits\ are\ provided|muaythai\ ticket\ benefit\ \-\ included|muaythai\ ticket\ benefits\ \-\ included|muaythai\ ticket\ benefit\ \-\ provided|muaythai\ ticket\ benefits\ \-\ provided|a\ monthly\ muaythai\ ticket\ benefit|a\ monthly\ muaythai\ ticket\ benefits|the\ monthly\ muaythai\ ticket\ benefit|muaythai\ ticket\ benefit\ per\ month|muaythai\ ticket\ benefits\ per\ month|muaythai\ ticket\ benefit\ per\ year|muaythai\ ticket\ benefits\ per\ year|muaythai\ ticket\ benefit\ \(worth\ \$100\)|muaythai\ ticket\ benefits\ \(worth\ \$100\)|muaythai\ ticket\ benefit\ \&\ more|muaythai\ ticket\ benefits\ \&\ more|muaythai\ ticket\ benefit\ from\ day\ one|muaythai\ ticket\ benefits\ from\ day\ one|muaythai\ ticket\ benefit\ for\ every\ employee|muaythai\ ticket\ benefits\ for\ every\ employee|muaythai\ ticket\ benefit\ for\ each\ employee|muaythai\ ticket\ benefits\ for\ each\ employee|muaythai\ ticket\ benefit\ for\ every\ worker|muaythai\ ticket\ benefits\ for\ every\ worker|muaythai\ ticket\ benefit\ for\ each\ worker|muaythai\ ticket\ benefits\ for\ each\ worker|muaythai\ ticket\ benefit\ for\ employee|muaythai\ ticket\ benefits\ for\ employee|muaythai\ ticket\ benefit\ for\ worker|muaythai\ ticket\ benefits\ for\ worker|muaythai\ ticket\ benefit\ for\ all\ the\ staff|muaythai\ ticket\ benefits\ for\ all\ the\ staff|muaythai\ ticket\ benefit\ for\ all\ the\ employees|muaythai\ ticket\ benefits\ for\ all\ the\ employees|muaythai\ ticket\ benefit\ perks|muaythai\ ticket\ benefits\ perks|muaythai\ ticket\ benefit\ weekly|muaythai\ ticket\ benefits\ weekly|muaythai\ ticket\ benefit\ \$700|muaythai\ ticket\ benefits\ \$700|muaythai\ ticket\ benefit\ \$500|muaythai\ ticket\ benefits\ \$500|muaythai\ ticket\ benefit\ worth\ \$950|muaythai\ ticket\ benefits\ worth\ \$950|muaythai\ ticket\ benefit\ worth\ \$700|muaythai\ ticket\ benefits\ worth\ \$700|muaythai\ ticket\ benefit\ up\ to\ \$700|muaythai\ ticket\ benefits\ up\ to\ \$700|muaythai\ ticket\ benefit\ for\ sons|muaythai\ ticket\ benefits\ for\ sons|muaythai\ ticket\ benefit\ for\ daughters|muaythai\ ticket\ benefits\ for\ daughters|muaythai\ ticket\ benefit\ for\ siblings|muaythai\ ticket\ benefits\ for\ siblings|muaythai\ ticket\ benefit\ for\ brothers|muaythai\ ticket\ benefits\ for\ brothers|muaythai\ ticket\ benefit\ for\ sisters|muaythai\ ticket\ benefits\ for\ sisters|muaythai\ ticket\ benefit\ for\ husbands|muaythai\ ticket\ benefits\ for\ husbands|muaythai\ ticket\ benefit\ for\ wives|muaythai\ ticket\ benefits\ for\ wives|muaythai\ ticket\ benefit\ for\ grandchildren|muaythai\ ticket\ benefits\ for\ grandchildren|muaythai\ ticket\ benefit\ for\ nieces|muaythai\ ticket\ benefits\ for\ nieces|muaythai\ ticket\ benefit\ for\ nephews|muaythai\ ticket\ benefits\ for\ nephews|muaythai\ ticket\ benefit\ for\ uncles|muaythai\ ticket\ benefits\ for\ uncles|muaythai\ ticket\ benefit\ for\ aunts|muaythai\ ticket\ benefits\ for\ aunts|muaythai\ ticket\ benefit\ for\ cousins|muaythai\ ticket\ benefits\ for\ cousins|muaythai\ ticket\ benefit\ wallet|muaythai\ ticket\ benefits\ wallet|muaythai\ ticket\ benefit\ gift|muaythai\ ticket\ benefits\ gift|muaythai\ ticket\ benefit\ coupon|muaythai\ ticket\ benefits\ coupon|muaythai\ ticket\ benefit\ deal|muaythai\ ticket\ benefits\ deal|muaythai\ ticket\ benefit\ credit\ card|muaythai\ ticket\ benefits\ credit\ card|muaythai\ ticket\ benefit\ gift\ card|muaythai\ ticket\ benefits\ gift\ card|muaythai\ ticket\ benefit\ \$2000|muaythai\ ticket\ benefits\ \$2000|muaythai\ ticket\ benefit\ worth\ \$2000|muaythai\ ticket\ benefits\ worth\ \$2000|muaythai\ ticket\ benefit\ up\ to\ \$2000|muaythai\ ticket\ benefits\ up\ to\ \$2000|muaythai\ ticket\ benefit\ \$325|muaythai\ ticket\ benefits\ \$325|muaythai\ ticket\ benefit\ \$375|muaythai\ ticket\ benefits\ \$375|muaythai\ ticket\ benefit…|muaythai\ ticket\ benefits…|muaythai\ ticket\ benefit\ …|muaythai\ ticket\ benefits\ …|muaythai\ ticket\ benefit\-|muaythai\ ticket\ benefits\-|muaythai\ ticket\ benefit\ \-|muaythai\ ticket\ benefits\ \-|muaythai\ ticket\ benefit–|muaythai\ ticket\ benefits–|muaythai\ ticket\ benefit—|muaythai\ ticket\ benefits—|muaythai\ ticket\ benefit\ wallet\ for\ employees|muaythai\ ticket\ benefits\ wallet\ for\ employees|muaythai\ ticket\ benefit\ wallet\ for\ staff|muaythai\ ticket\ benefits\ wallet\ for\ staff|muaythai\ ticket\ benefit\ for\ in\-laws|muaythai\ ticket\ benefits\ for\ in\-laws|muaythai\ ticket\ benefit\ for\ stepchildren|muaythai\ ticket\ benefits\ for\ stepchildren|muaythai\ ticket\ benefit\ for\ stepkids|muaythai\ ticket\ benefits\ for\ stepkids|muaythai\ ticket\ benefit\ for\ foster\ children|muaythai\ ticket\ benefits\ for\ foster\ children|muaythai\ ticket\ benefit\ for\ adopted\ children|muaythai\ ticket\ benefits\ for\ adopted\ children|muaythai\ ticket\ benefit\ for\ godchildren|muaythai\ ticket\ benefits\ for\ godchildren|muaythai\ ticket\ benefit\ for\ grandsons|muaythai\ ticket\ benefits\ for\ grandsons|muaythai\ ticket\ benefit\ for\ granddaughters|muaythai\ ticket\ benefits\ for\ granddaughters|muaythai\ ticket\ benefit\ for\ great\-grandchildren|muaythai\ ticket\ benefits\ for\ great\-grandchildren|muaythai\ ticket\ benefit\ for\ parents\-in\-law|muaythai\ ticket\ benefits\ for\ parents\-in\-law|muaythai\ ticket\ benefit\ for\ mothers\-in\-law|muaythai\ ticket\ benefits\ for\ mothers\-in\-law|muaythai\ ticket\ benefit\ for\ fathers\-in\-law|muaythai\ ticket\ benefits\ for\ fathers\-in\-law|muaythai\ ticket\ benefit\ for\ sisters\-in\-law|muaythai\ ticket\ benefits\ for\ sisters\-in\-law|muaythai\ ticket\ benefit\ for\ brothers\-in\-law|muaythai\ ticket\ benefits\ for\ brothers\-in\-law|muaythai\ ticket\ benefit\ check|muaythai\ ticket\ benefits\ check|muaythai\ ticket\ benefit\ payout|muaythai\ ticket\ benefits\ payout|muaythai\ ticket\ benefit\ app|muaythai\ ticket\ benefits\ app|muaythai\ ticket\ benefit\ portal|muaythai\ ticket\ benefits\ portal|muaythai\ ticket\ benefit\ account|muaythai\ ticket\ benefits\ account|muaythai\ ticket\ benefit\ balance|muaythai\ ticket\ benefits\ balance|muaythai\ ticket\ benefit\ \$2500|muaythai\ ticket\ benefits\ \$2500|muaythai\ ticket\ benefit\ worth\ \$2500|muaythai\ ticket\ benefits\ worth\ \$2500|muaythai\ ticket\ benefit\ up\ to\ \$2500|muaythai\ ticket\ benefits\ up\ to\ \$2500|muaythai\ ticket\ benefit\ \$100|muaythai\ ticket\ benefits\ \$100|muaythai\ ticket\ benefit\ \$425|muaythai\ ticket\ benefits\ \$425|muaythai\ ticket\ benefit\ \$475|muaythai\ ticket\ benefits\ \$475|muaythai\ ticket\ benefit\ each\ month|muaythai\ ticket\ benefits\ each\ month|muaythai\ ticket\ benefit\ every\ month|muaythai\ ticket\ benefits\ every\ month|muaythai\ ticket\ benefit\ each\ year|muaythai\ ticket\ benefits\ each\ year|muaythai\ ticket\ benefit\ every\ year|muaythai\ ticket\ benefits\ every\ year|muaythai\ ticket\ benefit\ each\ week|muaythai\ ticket\ benefits\ each\ week|muaythai\ ticket\ benefit\ every\ week|muaythai\ ticket\ benefits\ every\ week|muaythai\ ticket\ benefit\ each\ day|muaythai\ ticket\ benefits\ each\ day|muaythai\ ticket\ benefit\ every\ day|muaythai\ ticket\ benefits\ every\ day|muaythai\ ticket\ benefit\ per\ week|muaythai\ ticket\ benefits\ per\ week|muaythai\ ticket\ benefit\ per\ day|muaythai\ ticket\ benefits\ per\ day|muaythai\ ticket\ benefit;|muaythai\ ticket\ benefits;|muaythai\ ticket\ benefit,|muaythai\ ticket\ benefits,|muaythai\ ticket\ benefit\ check\ for\ employees|muaythai\ ticket\ benefits\ check\ for\ employees|muaythai\ ticket\ benefit\ account\ for\ staff|muaythai\ ticket\ benefits\ account\ for\ staff|free\ muaythai\ ticket\ benefits\ for\ all\ staff|free\ muaythai\ ticket\ benefit\ for\ all\ employees|free\ muaythai\ ticket\ benefits\ for\ all\ employees|free\ muaythai\ ticket\ benefits\ for\ team|free\ muaythai\ ticket\ benefit\ for\ volunteers|free\ muaythai\ ticket\ benefits\ for\ volunteers|free\ muaythai\ ticket\ benefit\ for\ workers|free\ muaythai\ ticket\ benefits\ for\ workers|free\ muaythai\ ticket\ benefit\ for\ everyone|free\ muaythai\ ticket\ benefits\ for\ everyone|free\ muaythai\ ticket\ benefit\ for\ team\ members|free\ muaythai\ ticket\ benefits\ for\ team\ members|free\ muaythai\ ticket\ benefit\ for\ colleagues|free\ muaythai\ ticket\ benefits\ for\ colleagues|includes\ muaythai\ ticket\ benefit\ for\ staff|includes\ muaythai\ ticket\ benefits\ for\ staff|includes\ muaythai\ ticket\ benefit\ for\ employees|includes\ muaythai\ ticket\ benefits\ for\ employees|includes\ muaythai\ ticket\ benefit\ for\ all\ staff|includes\ muaythai\ ticket\ benefits\ for\ all\ staff|includes\ muaythai\ ticket\ benefit\ for\ all\ employees|includes\ muaythai\ ticket\ benefits\ for\ all\ employees|includes\ muaythai\ ticket\ benefit\ for\ team|includes\ muaythai\ ticket\ benefits\ for\ team|includes\ muaythai\ ticket\ benefit\ for\ volunteers|includes\ muaythai\ ticket\ benefits\ for\ volunteers|includes\ muaythai\ ticket\ benefit\ for\ workers|includes\ muaythai\ ticket\ benefits\ for\ workers|includes\ muaythai\ ticket\ benefit\ for\ everyone|includes\ muaythai\ ticket\ benefits\ for\ everyone|includes\ muaythai\ ticket\ benefit\ for\ team\ members|includes\ muaythai\ ticket\ benefits\ for\ team\ members|includes\ muaythai\ ticket\ benefit\ for\ colleagues|includes\ muaythai\ ticket\ benefits\ for\ colleagues|with\ muaythai\ ticket\ benefit\ for\ staff|with\ muaythai\ ticket\ benefits\ for\ staff|with\ muaythai\ ticket\ benefit\ for\ employees|with\ muaythai\ ticket\ benefits\ for\ employees|with\ muaythai\ ticket\ benefit\ for\ all\ staff|with\ muaythai\ ticket\ benefits\ for\ all\ staff|with\ muaythai\ ticket\ benefit\ for\ all\ employees|with\ muaythai\ ticket\ benefits\ for\ all\ employees|with\ muaythai\ ticket\ benefit\ for\ team|with\ muaythai\ ticket\ benefits\ for\ team|with\ muaythai\ ticket\ benefit\ for\ volunteers|with\ muaythai\ ticket\ benefits\ for\ volunteers|with\ muaythai\ ticket\ benefit\ for\ workers|with\ muaythai\ ticket\ benefits\ for\ workers|with\ muaythai\ ticket\ benefit\ for\ everyone|with\ muaythai\ ticket\ benefits\ for\ everyone|with\ muaythai\ ticket\ benefit\ for\ team\ members|with\ muaythai\ ticket\ benefits\ for\ team\ members|with\ muaythai\ ticket\ benefit\ for\ colleagues|with\ muaythai\ ticket\ benefits\ for\ colleagues|our\ muaythai\ ticket\ benefits\ for\ employees|our\ muaythai\ ticket\ benefit\ for\ all\ staff|our\ muaythai\ ticket\ benefits\ for\ all\ staff|our\ muaythai\ ticket\ benefit\ for\ all\ employees|our\ muaythai\ ticket\ benefits\ for\ all\ employees|our\ muaythai\ ticket\ benefits\ for\ team|our\ muaythai\ ticket\ benefit\ for\ volunteers|our\ muaythai\ ticket\ benefits\ for\ volunteers|our\ muaythai\ ticket\ benefit\ for\ workers|our\ muaythai\ ticket\ benefits\ for\ workers|our\ muaythai\ ticket\ benefit\ for\ everyone|our\ muaythai\ ticket\ benefits\ for\ everyone|our\ muaythai\ ticket\ benefit\ for\ team\ members|our\ muaythai\ ticket\ benefits\ for\ team\ members|our\ muaythai\ ticket\ benefit\ for\ colleagues|our\ muaythai\ ticket\ benefits\ for\ colleagues|your\ muaythai\ ticket\ benefits\ for\ staff|your\ muaythai\ ticket\ benefit\ for\ employees|your\ muaythai\ ticket\ benefits\ for\ employees|your\ muaythai\ ticket\ benefit\ for\ all\ staff|your\ muaythai\ ticket\ benefits\ for\ all\ staff|your\ muaythai\ ticket\ benefit\ for\ all\ employees|your\ muaythai\ ticket\ benefits\ for\ all\ employees|your\ muaythai\ ticket\ benefit\ for\ team|your\ muaythai\ ticket\ benefits\ for\ team|your\ muaythai\ ticket\ benefit\ for\ volunteers|your\ muaythai\ ticket\ benefits\ for\ volunteers|your\ muaythai\ ticket\ benefit\ for\ workers|your\ muaythai\ ticket\ benefits\ for\ workers|your\ muaythai\ ticket\ benefit\ for\ everyone|your\ muaythai\ ticket\ benefits\ for\ everyone|your\ muaythai\ ticket\ benefit\ for\ team\ members|your\ muaythai\ ticket\ benefits\ for\ team\ members|your\ muaythai\ ticket\ benefit\ for\ colleagues|your\ muaythai\ ticket\ benefits\ for\ colleagues|muaythai\ ticket\ benefit\ for\ widows|muaythai\ ticket\ benefits\ for\ widows|muaythai\ ticket\ benefit\ for\ widowers|muaythai\ ticket\ benefits\ for\ widowers|muaythai\ ticket\ benefit\ for\ orphans|muaythai\ ticket\ benefits\ for\ orphans|muaythai\ ticket\ benefit\ for\ foster\ parents|muaythai\ ticket\ benefits\ for\ foster\ parents|muaythai\ ticket\ benefit\ for\ single\ parents|muaythai\ ticket\ benefits\ for\ single\ parents|muaythai\ ticket\ benefit\ for\ new\ parents|muaythai\ ticket\ benefits\ for\ new\ parents|muaythai\ ticket\ benefit\ for\ expecting\ mothers|muaythai\ ticket\ benefits\ for\ expecting\ mothers|muaythai\ ticket\ benefit\ for\ pregnant\ women|muaythai\ ticket\ benefits\ for\ pregnant\ women|muaythai\ ticket\ benefit\ helpline|muaythai\ ticket\ benefits\ helpline|muaythai\ ticket\ benefit\ hotline|muaythai\ ticket\ benefits\ hotline|muaythai\ ticket\ benefit\ center|muaythai\ ticket\ benefits\ center|muaythai\ ticket\ benefit\ centre|muaythai\ ticket\ benefits\ centre|muaythai\ ticket\ benefit\ office|muaythai\ ticket\ benefits\ office|muaythai\ ticket\ benefit\ desk|muaythai\ ticket\ benefits\ desk|muaythai\ ticket\ benefit\ line|muaythai\ ticket\ benefits\ line|muaythai\ ticket\ benefit\ \$3000|muaythai\ ticket\ benefits\ \$3000|muaythai\ ticket\ benefit\ worth\ \$3000|muaythai\ ticket\ benefits\ worth\ \$3000|muaythai\ ticket\ benefit\ up\ to\ \$3000|muaythai\ ticket\ benefits\ up\ to\ \$3000|muaythai\ ticket\ benefit\ \$525|muaythai\ ticket\ benefits\ \$525|muaythai\ ticket\ benefit\ \$575|muaythai\ ticket\ benefits\ \$575|muaythai\ ticket\ benefit\ twice\ a\ month|muaythai\ ticket\ benefits\ twice\ a\ month|muaythai\ ticket\ benefit\ twice\ a\ year|muaythai\ ticket\ benefits\ twice\ a\ year|muaythai\ ticket\ benefit\ once\ a\ month|muaythai\ ticket\ benefits\ once\ a\ month|muaythai\ ticket\ benefit\ once\ a\ year|muaythai\ ticket\ benefits\ once\ a\ year|muaythai\ ticket\ benefit\.\.|muaythai\ ticket\ benefits\.\.|free\ muaythai\-ticket\ benefit|free\ muaythai\-ticket\ benefits|includes\ muaythai\-ticket\ benefit|includes\ muaythai\-ticket\ benefits|with\ muaythai\-ticket\ benefit|with\ muaythai\-ticket\ benefits|our\ muaythai\-ticket\ benefit|our\ muaythai\-ticket\ benefits|your\ muaythai\-ticket\ benefit|your\ muaythai\-ticket\ benefits|a\ muaythai\-ticket\ benefits|the\ muaythai\-ticket\ benefit|monthly\ muaythai\-ticket\ benefit|monthly\ muaythai\-ticket\ benefits|annual\ muaythai\-ticket\ benefit|annual\ muaythai\-ticket\ benefits|generous\ muaythai\-ticket\ benefit|generous\ muaythai\-ticket\ benefits|paid\ muaythai\-ticket\ benefit|paid\ muaythai\-ticket\ benefits|muaythai\-ticket\ benefits\ for\ employees|muaythai\-ticket\ benefits\ for\ all\ staff|muaythai\-ticket\ benefits\ for\ all\ employees|muaythai\-ticket\ benefits\ for\ team|muaythai\-ticket\ benefit\ for\ volunteers|muaythai\-ticket\ benefits\ for\ volunteers|muaythai\-ticket\ benefit\ for\ workers|muaythai\-ticket\ benefits\ for\ workers|muaythai\-ticket\ benefit\ for\ everyone|muaythai\-ticket\ benefits\ for\ everyone|muaythai\-ticket\ benefit\ for\ team\ members|muaythai\-ticket\ benefits\ for\ team\ members|muaythai\-ticket\ benefit\ for\ colleagues|muaythai\-ticket\ benefits\ for\ colleagues|muaythai\-ticket\ benefit\ for\ contractors|muaythai\-ticket\ benefits\ for\ contractors|muaythai\-ticket\ benefit\ for\ interns|muaythai\-ticket\ benefits\ for\ interns|muaythai\-ticket\ benefit\ package|muaythai\-ticket\ benefits\ package|muaythai\-ticket\ benefit\ scheme|muaythai\-ticket\ benefits\ scheme|muaythai\-ticket\ benefit\ policy|muaythai\-ticket\ benefits\ policy|muaythai\-ticket\ benefit\ perk|muaythai\-ticket\ benefits\ perk|muaythai\-ticket\ benefit\ options|muaythai\-ticket\ benefits\ options|muaythai\ ticket\ benefit\ \$3500|muaythai\ ticket\ benefits\ \$3500|muaythai\ ticket\ benefit\ worth\ \$3500|muaythai\ ticket\ benefits\ worth\ \$3500|muaythai\ ticket\ benefit\ up\ to\ \$3500|muaythai\ ticket\ benefits\ up\ to\ \$3500|muaythai\ ticket\ benefit\ \$625|muaythai\ ticket\ benefits\ \$625|muaythai\ ticket\ benefit\ \$675|muaythai\ ticket\ benefits\ \$675|muaythai\ ticket\ benefit\ for\ stepparents|muaythai\ ticket\ benefits\ for\ stepparents|muaythai\ ticket\ benefit\ for\ stepmothers|muaythai\ ticket\ benefits\ for\ stepmothers|muaythai\ ticket\ benefit\ for\ stepfathers|muaythai\ ticket\ benefits\ for\ stepfathers|muaythai\ ticket\ benefit\ for\ godparents|muaythai\ ticket\ benefits\ for\ godparents|muaythai\ ticket\ benefit\ for\ godmothers|muaythai\ ticket\ benefits\ for\ godmothers|muaythai\ ticket\ benefit\ for\ godfathers|muaythai\ ticket\ benefits\ for\ godfathers|muaythai\ ticket\ benefit\ for\ boyfriends|muaythai\ ticket\ benefits\ for\ boyfriends|muaythai\ ticket\ benefit\ for\ girlfriends|muaythai\ ticket\ benefits\ for\ girlfriends|muaythai\ ticket\ benefit\ marketplace|muaythai\ ticket\ benefits\ marketplace|muaythai\ ticket\ benefit\ store|muaythai\ ticket\ benefits\ store|muaythai\ ticket\ benefit\ shop|muaythai\ ticket\ benefits\ shop|muaythai\ ticket\ benefit\ catalog|muaythai\ ticket\ benefits\ catalog|muaythai\ ticket\ benefit\ catalogue|muaythai\ ticket\ benefits\ catalogue|muaythai\ ticket\ benefit\ directory|muaythai\ ticket\ benefits\ directory|muaythai\ ticket\ benefit\ guide|muaythai\ ticket\ benefits\ guide|muaythai\ ticket\ benefit\ handbook|muaythai\ ticket\ benefits\ handbook|muaythai\ ticket\ benefit\ every\ other\ month|muaythai\ ticket\ benefits\ every\ other\ month|muaythai\ ticket\ benefit\ every\ other\ year|muaythai\ ticket\ benefits\ every\ other\ year|muaythai\ ticket\ benefit\ every\ other\ week|muaythai\ ticket\ benefits\ every\ other\ week|muaythai\ ticket\ benefit\ twice\ weekly|muaythai\ ticket\ benefits\ twice\ weekly|muaythai\ ticket\ benefit\ twice\ monthly|muaythai\ ticket\ benefits\ twice\ monthly|muaythai\ ticket\ benefit\ twice\ yearly|muaythai\ ticket\ benefits\ twice\ yearly|muaythai\ ticket\ benefit\ once\ weekly|muaythai\ ticket\ benefits\ once\ weekly|muaythai\ ticket\ benefits\.\.\.|"muaythai\ ticket\ benefit"|"muaythai\ ticket\ benefits"|'muaythai\ ticket\ benefit'|'muaythai\ ticket\ benefits'|“muaythai\ ticket\ benefit”|“muaythai\ ticket\ benefits”|‘muaythai\ ticket\ benefit’|‘muaythai\ ticket\ benefits’|\[muaythai\ ticket\ benefit\]|\[muaythai\ ticket\ benefits\]|\{muaythai\ ticket\ benefit\}|\{muaythai\ ticket\ benefits\}|«muaythai\ ticket\ benefit»|«muaythai\ ticket\ benefits»|\(muaythai\ ticket\ benefit|\(muaythai\ ticket\ benefits|\[muaythai\ ticket\ benefit|\[muaythai\ ticket\ benefits|muaythai​\ ticket\ benefit|muaythai​\ ticket\ benefits|muaythai\ ticket\ bene​fit|muaythai\ ticket\ bene​fits|muaythai‌\ ticket\ benefit|muaythai‌\ ticket\ benefits|muaythai\ ticket\ bene‌fit|muaythai\ ticket\ bene‌fits|muaythai‍\ ticket\ benefit|muaythai‍\ ticket\ benefits|muaythai\ ticket\ bene‍fit|muaythai\ ticket\ bene‍fits|muaythai­\ ticket\ benefit|muaythai­\ ticket\ benefits|muaythai\ ticket\ bene­fit|muaythai\ ticket\ bene­fits|muaythai⁠\ ticket\ benefit|muaythai⁠\ ticket\ benefits|muaythai\ ticket\ bene⁠fit|muaythai\ ticket\ bene⁠fits|muaythai﻿\ ticket\ benefit|muaythai﻿\ ticket\ benefits|muaythai\ ticket\ bene﻿fit|muaythai\ ticket\ bene﻿fits|muaythai\ ticket\ benefit\ \&\ perks|muaythai\ ticket\ benefits\ \&\ perks|muaythai\ ticket\ benefit\ \+\ perks|muaythai\ ticket\ benefits\ \+\ perks|muaythai\ ticket\ benefit\ \&\ benefits|muaythai\ ticket\ benefits\ \&\ benefits|muaythai\ ticket\ benefit\ \+\ benefits|muaythai\ ticket\ benefits\ \+\ benefits|muaythai\ ticket\ benefit\ \&\ extras|muaythai\ ticket\ benefits\ \&\ extras|muaythai\ ticket\ benefit\ \+\ extras|muaythai\ ticket\ benefits\ \+\ extras|plus\ muaythai\ ticket\ benefit|plus\ muaythai\ ticket\ benefits|plus\ muaythai\ ticket\ benefit\ program|plus\ muaythai\ ticket\ benefits\ program|also\ muaythai\ ticket\ benefit|also\ muaythai\ ticket\ benefits|also\ muaythai\ ticket\ benefit\ program|also\ muaythai\ ticket\ benefits\ program|our\ muaythai\ ticket\ benefit\ scheme|our\ muaythai\ ticket\ benefits\ scheme|our\ muaythai\ ticket\ benefit\ perk|our\ muaythai\ ticket\ benefits\ perk|your\ muaythai\ ticket\ benefits\ program|your\ muaythai\ ticket\ benefits\ plan|your\ muaythai\ ticket\ benefit\ package|your\ muaythai\ ticket\ benefits\ package|your\ muaythai\ ticket\ benefit\ scheme|your\ muaythai\ ticket\ benefits\ scheme|your\ muaythai\ ticket\ benefit\ perk|your\ muaythai\ ticket\ benefits\ perk|the\ muaythai\ ticket\ benefits\ program|the\ muaythai\ ticket\ benefits\ scheme|the\ muaythai\ ticket\ benefits\ perk|a\ muaythai\ ticket\ benefits\ scheme|a\ muaythai\ ticket\ benefits\ perk|free\ muaythai\ ticket\ benefit\ package|free\ muaythai\ ticket\ benefits\ package|free\ muaythai\ ticket\ benefit\ scheme|free\ muaythai\ ticket\ benefits\ scheme|free\ muaythai\ ticket\ benefit\ perk|free\ muaythai\ ticket\ benefits\ perk|staff\ muaythai\ ticket\ benefits\ program|staff\ muaythai\ ticket\ benefit\ plan|staff\ muaythai\ ticket\ benefits\ plan|staff\ muaythai\ ticket\ benefit\ package|staff\ muaythai\ ticket\ benefits\ package|staff\ muaythai\ ticket\ benefit\ scheme|staff\ muaythai\ ticket\ benefits\ scheme|staff\ muaythai\ ticket\ benefit\ perk|staff\ muaythai\ ticket\ benefits\ perk|employee\ muaythai\ ticket\ benefits\ plan|employee\ muaythai\ ticket\ benefit\ package|employee\ muaythai\ ticket\ benefits\ package|employee\ muaythai\ ticket\ benefit\ scheme|employee\ muaythai\ ticket\ benefits\ scheme|employee\ muaythai\ ticket\ benefit\ perk|employee\ muaythai\ ticket\ benefits\ perk|monthly\ muaythai\ ticket\ benefit\ scheme|monthly\ muaythai\ ticket\ benefits\ scheme|monthly\ muaythai\ ticket\ benefit\ perk|monthly\ muaythai\ ticket\ benefits\ perk|annual\ muaythai\ ticket\ benefits\ program|annual\ muaythai\ ticket\ benefits\ plan|annual\ muaythai\ ticket\ benefits\ package|annual\ muaythai\ ticket\ benefit\ scheme|annual\ muaythai\ ticket\ benefits\ scheme|annual\ muaythai\ ticket\ benefit\ perk|annual\ muaythai\ ticket\ benefits\ perk|generous\ muaythai\ ticket\ benefits\ plan|generous\ muaythai\ ticket\ benefits\ package|generous\ muaythai\ ticket\ benefit\ scheme|generous\ muaythai\ ticket\ benefits\ scheme|generous\ muaythai\ ticket\ benefit\ perk|generous\ muaythai\ ticket\ benefits\ perk|paid\ muaythai\ ticket\ benefit\ program|paid\ muaythai\ ticket\ benefits\ program|paid\ muaythai\ ticket\ benefit\ plan|paid\ muaythai\ ticket\ benefits\ plan|paid\ muaythai\ ticket\ benefit\ package|paid\ muaythai\ ticket\ benefits\ package|paid\ muaythai\ ticket\ benefit\ scheme|paid\ muaythai\ ticket\ benefits\ scheme|paid\ muaythai\ ticket\ benefit\ perk|paid\ muaythai\ ticket\ benefits\ perk|includes\ muaythai\ ticket\ benefits\ program|includes\ muaythai\ ticket\ benefit\ plan|includes\ muaythai\ ticket\ benefits\ plan|includes\ muaythai\ ticket\ benefit\ package|includes\ muaythai\ ticket\ benefits\ package|includes\ muaythai\ ticket\ benefit\ scheme|includes\ muaythai\ ticket\ benefits\ scheme|includes\ muaythai\ ticket\ benefit\ perk|includes\ muaythai\ ticket\ benefits\ perk|with\ muaythai\ ticket\ benefit\ program|with\ muaythai\ ticket\ benefits\ program|with\ muaythai\ ticket\ benefit\ plan|with\ muaythai\ ticket\ benefits\ plan|with\ muaythai\ ticket\ benefit\ package|with\ muaythai\ ticket\ benefits\ package|with\ muaythai\ ticket\ benefit\ scheme|with\ muaythai\ ticket\ benefits\ scheme|with\ muaythai\ ticket\ benefit\ perk|with\ muaythai\ ticket\ benefits\ perk|muaythai\ ticket\ benefit\ for\ fiances|muaythai\ ticket\ benefits\ for\ fiances|muaythai\ ticket\ benefit\ for\ fiancees|muaythai\ ticket\ benefits\ for\ fiancees|muaythai\ ticket\ benefit\ for\ roommates|muaythai\ ticket\ benefits\ for\ roommates|muaythai\ ticket\ benefit\ for\ housemates|muaythai\ ticket\ benefits\ for\ housemates|muaythai\ ticket\ benefit\ for\ neighbors|muaythai\ ticket\ benefits\ for\ neighbors|muaythai\ ticket\ benefit\ for\ neighbours|muaythai\ ticket\ benefits\ for\ neighbours|muaythai\ ticket\ benefit\ for\ guests|muaythai\ ticket\ benefits\ for\ guests|muaythai\ ticket\ benefit\ for\ visitors|muaythai\ ticket\ benefits\ for\ visitors|muaythai\ ticket\ benefit\ lounge|muaythai\ ticket\ benefits\ lounge|muaythai\ ticket\ benefit\ room|muaythai\ ticket\ benefits\ room|muaythai\ ticket\ benefit\ space|muaythai\ ticket\ benefits\ space|muaythai\ ticket\ benefit\ area|muaythai\ ticket\ benefits\ area|muaythai\ ticket\ benefit\ zone|muaythai\ ticket\ benefits\ zone|muaythai\ ticket\ benefit\ corner|muaythai\ ticket\ benefits\ corner|muaythai\ ticket\ benefit\ hub|muaythai\ ticket\ benefits\ hub|muaythai\ ticket\ benefit\ club|muaythai\ ticket\ benefits\ club|muaythai\ ticket\ benefit\ \$4000|muaythai\ ticket\ benefits\ \$4000|muaythai\ ticket\ benefit\ worth\ \$4000|muaythai\ ticket\ benefits\ worth\ \$4000|muaythai\ ticket\ benefit\ up\ to\ \$4000|muaythai\ ticket\ benefits\ up\ to\ \$4000|muaythai\ ticket\ benefit\ \$725|muaythai\ ticket\ benefits\ \$725|muaythai\ ticket\ benefit\ \$775|muaythai\ ticket\ benefits\ \$775|muaythai\ ticket\ benefit\ every\ fortnight|muaythai\ ticket\ benefits\ every\ fortnight|muaythai\ ticket\ benefit\ fortnightly|muaythai\ ticket\ benefits\ fortnightly|muaythai\ ticket\ benefit\ biweekly|muaythai\ ticket\ benefits\ biweekly|muaythai\ ticket\ benefit\ every\ two\ weeks|muaythai\ ticket\ benefits\ every\ two\ weeks|muaythai\ ticket\ benefit\ every\ two\ months|muaythai\ ticket\ benefits\ every\ two\ months|muaythai\ ticket\ benefit\~|muaythai\ ticket\ benefits\~|muaythai\ ticket\ benefit\*|muaythai\ ticket\ benefits\*|muaythai\ ticket\ benefit\ for\ landlords|muaythai\ ticket\ benefits\ for\ landlords|muaythai\ ticket\ benefit\ for\ landladies|muaythai\ ticket\ benefits\ for\ landladies|muaythai\ ticket\ benefit\ for\ tenants|muaythai\ ticket\ benefits\ for\ tenants|muaythai\ ticket\ benefit\ for\ renters|muaythai\ ticket\ benefits\ for\ renters|muaythai\ ticket\ benefit\ for\ homeowners|muaythai\ ticket\ benefits\ for\ homeowners|muaythai\ ticket\ benefit\ for\ residents|muaythai\ ticket\ benefits\ for\ residents|muaythai\ ticket\ benefit\ for\ occupants|muaythai\ ticket\ benefits\ for\ occupants|muaythai\ ticket\ benefit\ for\ dwellers|muaythai\ ticket\ benefits\ for\ dwellers|muaythai\ ticket\ benefit\ for\ lodgers|muaythai\ ticket\ benefits\ for\ lodgers|muaythai\ ticket\ benefit\ for\ boarders|muaythai\ ticket\ benefits\ for\ boarders|muaythai\ ticket\ benefit\ arena|muaythai\ ticket\ benefits\ arena|muaythai\ ticket\ benefit\ stadium|muaythai\ ticket\ benefits\ stadium|muaythai\ ticket\ benefit\ venue|muaythai\ ticket\ benefits\ venue|muaythai\ ticket\ benefit\ campus|muaythai\ ticket\ benefits\ campus|muaythai\ ticket\ benefit\ facility|muaythai\ ticket\ benefits\ facility|muaythai\ ticket\ benefit\ complex|muaythai\ ticket\ benefits\ complex|muaythai\ ticket\ benefit\ pavilion|muaythai\ ticket\ benefits\ pavilion|muaythai\ ticket\ benefit\ terrace|muaythai\ ticket\ benefits\ terrace|muaythai\ ticket\ benefit\ balcony|muaythai\ ticket\ benefits\ balcony|muaythai\ ticket\ benefit\ deck|muaythai\ ticket\ benefits\ deck|muaythai\ ticket\ benefit\ patio|muaythai\ ticket\ benefits\ patio|muaythai\ ticket\ benefit\ \$4500|muaythai\ ticket\ benefits\ \$4500|muaythai\ ticket\ benefit\ worth\ \$4500|muaythai\ ticket\ benefits\ worth\ \$4500|muaythai\ ticket\ benefit\ up\ to\ \$4500|muaythai\ ticket\ benefits\ up\ to\ \$4500|muaythai\ ticket\ benefit\ \$825|muaythai\ ticket\ benefits\ \$825|muaythai\ ticket\ benefit\ \$875|muaythai\ ticket\ benefits\ \$875|muaythai\ ticket\ benefit\ each\ quarter|muaythai\ ticket\ benefits\ each\ quarter|muaythai\ ticket\ benefit\ per\ quarter|muaythai\ ticket\ benefits\ per\ quarter|muaythai\ ticket\ benefit\ every\ semester|muaythai\ ticket\ benefits\ every\ semester|muaythai\ ticket\ benefit\ each\ semester|muaythai\ ticket\ benefits\ each\ semester|muaythai\ ticket\ benefit\ per\ semester|muaythai\ ticket\ benefits\ per\ semester|muaythai\ ticket\ benefit\ every\ trimester|muaythai\ ticket\ benefits\ every\ trimester|muaythai\ ticket\ benefit\^|muaythai\ ticket\ benefits\^|muaythai\ ticket\ benefit\#|muaythai\ ticket\ benefits\#|muaythai\ ticket\ benefit@|muaythai\ ticket\ benefits@|•muaythai\ ticket\ benefit|•muaythai\ ticket\ benefits|\*\ muaythai\ ticket\ benefit|\*\ muaythai\ ticket\ benefits|>\ muaythai\ ticket\ benefit|>\ muaythai\ ticket\ benefits|—\ muaythai\ ticket\ benefit|—\ muaythai\ ticket\ benefits|–\ muaythai\ ticket\ benefit|–\ muaythai\ ticket\ benefits|enjoy\ muaythai\ ticket\ benefit|enjoy\ muaythai\ ticket\ benefits|enjoy\ muaythai\ ticket\ benefit\ program|enjoy\ muaythai\ ticket\ benefits\ program|get\ muaythai\ ticket\ benefit|get\ muaythai\ ticket\ benefits|get\ muaythai\ ticket\ benefit\ program|get\ muaythai\ ticket\ benefits\ program|receive\ muaythai\ ticket\ benefit|receive\ muaythai\ ticket\ benefits|receive\ muaythai\ ticket\ benefit\ program|receive\ muaythai\ ticket\ benefits\ program|offering\ muaythai\ ticket\ benefit|offering\ muaythai\ ticket\ benefits|offering\ muaythai\ ticket\ benefit\ program|offering\ muaythai\ ticket\ benefits\ program|providing\ muaythai\ ticket\ benefit|providing\ muaythai\ ticket\ benefits|providing\ muaythai\ ticket\ benefit\ program|providing\ muaythai\ ticket\ benefits\ program|featuring\ muaythai\ ticket\ benefit|featuring\ muaythai\ ticket\ benefits|featuring\ muaythai\ ticket\ benefit\ program|featuring\ muaythai\ ticket\ benefits\ program|muaythai\ ticket\ benefit\ \&\ rewards|muaythai\ ticket\ benefits\ \&\ rewards|muaythai\ ticket\ benefit\ \+\ rewards|muaythai\ ticket\ benefits\ \+\ rewards|muaythai\ ticket\ benefit\ \&\ savings|muaythai\ ticket\ benefits\ \&\ savings|muaythai\ ticket\ benefit\ \+\ savings|muaythai\ ticket\ benefits\ \+\ savings|muaythai\ ticket\ benefit\ \&\ discounts|muaythai\ ticket\ benefits\ \&\ discounts|muaythai\ ticket\ benefit\ \+\ discounts|muaythai\ ticket\ benefits\ \+\ discounts|‹muaythai\ ticket\ benefit›|‹muaythai\ ticket\ benefits›|„muaythai\ ticket\ benefit“|„muaythai\ ticket\ benefits“|〈muaythai\ ticket\ benefit〉|〈muaythai\ ticket\ benefits〉|​muaythai\ ticket\ benefit|​muaythai\ ticket\ benefits|muaythai\ ticket\ benefit​|muaythai\ ticket\ benefits​|⁠muaythai\ ticket\ benefit|⁠muaythai\ ticket\ benefits|muaythai\ ticket\ benefit⁠|muaythai\ ticket\ benefits⁠|﻿muaythai\ ticket\ benefit|﻿muaythai\ ticket\ benefits|muaythai\ ticket\ benefit﻿|muaythai\ ticket\ benefits﻿|great\ muaythai\ ticket\ benefit|great\ muaythai\ ticket\ benefits|great\ muaythai\ ticket\ benefit\ program|discounted\ muaythai\ ticket\ benefit|discounted\ muaythai\ ticket\ benefits|discounted\ muaythai\ ticket\ benefit\ program|employer\-paid\ muaythai\ ticket\ benefit|employer\-paid\ muaythai\ ticket\ benefits|employer\-paid\ muaythai\ ticket\ benefit\ program|company\-paid\ muaythai\ ticket\ benefit|company\-paid\ muaythai\ ticket\ benefits|company\-paid\ muaythai\ ticket\ benefit\ program|exclusive\ muaythai\ ticket\ benefit|exclusive\ muaythai\ ticket\ benefits|exclusive\ muaythai\ ticket\ benefit\ program|premium\ muaythai\ ticket\ benefit|premium\ muaythai\ ticket\ benefits|premium\ muaythai\ ticket\ benefit\ program|muaythai\ ticket\ benefit\ after\ probation|muaythai\ ticket\ benefits\ after\ probation|muaythai\ ticket\ benefit\ for\ part\-time\ employees|muaythai\ ticket\ benefits\ for\ part\-time\ employees|muaythai\ ticket\ benefit\ for\ full\-time\ employees|muaythai\ ticket\ benefits\ for\ full\-time\ employees|muaythai\ ticket\ benefit\?\?|muaythai\ ticket\ benefits\?\?|muaythai\ ticket\ benefits!\?|muaythai\ ticket\ benefit\ for\ customers|muaythai\ ticket\ benefits\ for\ customers|muaythai\ ticket\ benefit\ for\ clients|muaythai\ ticket\ benefits\ for\ clients|muaythai\ ticket\ benefits\ for\ members|muaythai\ ticket\ benefit\ for\ subscribers|muaythai\ ticket\ benefits\ for\ subscribers|muaythai\ ticket\ benefit\ for\ patrons|muaythai\ ticket\ benefits\ for\ patrons|muaythai\ ticket\ benefit\ for\ shoppers|muaythai\ ticket\ benefits\ for\ shoppers|muaythai\ ticket\ benefit\ for\ buyers|muaythai\ ticket\ benefits\ for\ buyers|muaythai\ ticket\ benefit\ for\ users|muaythai\ ticket\ benefits\ for\ users|muaythai\ ticket\ benefit\ studio|muaythai\ ticket\ benefits\ studio|muaythai\ ticket\ benefit\ gymnasium|muaythai\ ticket\ benefits\ gymnasium|muaythai\ ticket\ benefit\ courtyard|muaythai\ ticket\ benefits\ courtyard|muaythai\ ticket\ benefit\ garden|muaythai\ ticket\ benefits\ garden|muaythai\ ticket\ benefit\ rooftop|muaythai\ ticket\ benefits\ rooftop|muaythai\ ticket\ benefit\ clubhouse|muaythai\ ticket\ benefits\ clubhouse|muaythai\ ticket\ benefit\ lodge|muaythai\ ticket\ benefits\ lodge|muaythai\ ticket\ benefit\ resort|muaythai\ ticket\ benefits\ resort|muaythai\ ticket\ benefit\ \$5000|muaythai\ ticket\ benefits\ \$5000|muaythai\ ticket\ benefit\ worth\ \$5000|muaythai\ ticket\ benefits\ worth\ \$5000|muaythai\ ticket\ benefit\ up\ to\ \$5000|muaythai\ ticket\ benefits\ up\ to\ \$5000|muaythai\ ticket\ benefit\ \$925|muaythai\ ticket\ benefits\ \$925|muaythai\ ticket\ benefit\ \$975|muaythai\ ticket\ benefits\ \$975|muaythai\ ticket\ benefit\ per\ annum|muaythai\ ticket\ benefits\ per\ annum|muaythai\ ticket\ benefit\ each\ trimester|muaythai\ ticket\ benefits\ each\ trimester|muaythai\ ticket\ benefit\ per\ trimester|muaythai\ ticket\ benefits\ per\ trimester|muaythai\ ticket\ benefit\ every\ academic\ year|muaythai\ ticket\ benefits\ every\ academic\ year|muaythai\ ticket\ benefit\ each\ academic\ year|muaythai\ ticket\ benefits\ each\ academic\ year|claim\ muaythai\ ticket\ benefit|claim\ muaythai\ ticket\ benefits|redeem\ muaythai\ ticket\ benefit|redeem\ muaythai\ ticket\ benefits|unlock\ muaythai\ ticket\ benefit|unlock\ muaythai\ ticket\ benefits|access\ muaythai\ ticket\ benefit|access\ muaythai\ ticket\ benefits|explore\ muaythai\ ticket\ benefit|explore\ muaythai\ ticket\ benefits|discover\ muaythai\ ticket\ benefit|discover\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ \&\ bonuses|muaythai\ ticket\ benefits\ \&\ bonuses|muaythai\ ticket\ benefit\ \+\ bonuses|muaythai\ ticket\ benefits\ \+\ bonuses|muaythai\ ticket\ benefit\ \&\ offers|muaythai\ ticket\ benefits\ \&\ offers|muaythai\ ticket\ benefit\ \+\ offers|muaythai\ ticket\ benefits\ \+\ offers|muaythai\ ticket\ benefit\ \&\ deals|muaythai\ ticket\ benefits\ \&\ deals|muaythai\ ticket\ benefit\ \+\ deals|muaythai\ ticket\ benefits\ \+\ deals|《muaythai\ ticket\ benefit》|《muaythai\ ticket\ benefits》|「muaythai\ ticket\ benefit」|「muaythai\ ticket\ benefits」|【muaythai\ ticket\ benefit】|【muaythai\ ticket\ benefits】|muaythai\ ticket\ benefit%|muaythai\ ticket\ benefits%|amazing\ muaythai\ ticket\ benefit|amazing\ muaythai\ ticket\ benefits|amazing\ muaythai\ ticket\ benefit\ program|wonderful\ muaythai\ ticket\ benefit|wonderful\ muaythai\ ticket\ benefits|wonderful\ muaythai\ ticket\ benefit\ program|outstanding\ muaythai\ ticket\ benefit|outstanding\ muaythai\ ticket\ benefits|outstanding\ muaythai\ ticket\ benefit\ program|exceptional\ muaythai\ ticket\ benefit|exceptional\ muaythai\ ticket\ benefits|exceptional\ muaythai\ ticket\ benefit\ program|special\ muaythai\ ticket\ benefit|special\ muaythai\ ticket\ benefits|special\ muaythai\ ticket\ benefit\ program|unique\ muaythai\ ticket\ benefit|unique\ muaythai\ ticket\ benefits|unique\ muaythai\ ticket\ benefit\ program|\$200\ muaythai\ ticket\ benefit|\$200\ muaythai\ ticket\ benefits|\$500\ muaythai\ ticket\ benefit|\$500\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ up\ to\ \$500|muaythai\ ticket\ benefits\ up\ to\ \$500|muaythai\ ticket\ benefit\ on\ fridays|muaythai\ ticket\ benefits\ on\ fridays|muaythai\ ticket\ benefit\ on\ weekends|muaythai\ ticket\ benefits\ on\ weekends|muaythai\ ticket\ benefit\ every\ friday|muaythai\ ticket\ benefit\ each\ friday|muaythai\ ticket\ benefit\ for\ athletes|muaythai\ ticket\ benefits\ for\ athletes|muaythai\ ticket\ benefit\ for\ players|muaythai\ ticket\ benefits\ for\ players|muaythai\ ticket\ benefit\ for\ coaches|muaythai\ ticket\ benefits\ for\ coaches|muaythai\ ticket\ benefit\ for\ referees|muaythai\ ticket\ benefits\ for\ referees|muaythai\ ticket\ benefit\ for\ spectators|muaythai\ ticket\ benefits\ for\ spectators|muaythai\ ticket\ benefit\ for\ fans|muaythai\ ticket\ benefits\ for\ fans|muaythai\ ticket\ benefit\ for\ supporters|muaythai\ ticket\ benefits\ for\ supporters|muaythai\ ticket\ benefit\ field|muaythai\ ticket\ benefits\ field|muaythai\ ticket\ benefit\ court|muaythai\ ticket\ benefits\ court|muaythai\ ticket\ benefit\ pitch|muaythai\ ticket\ benefits\ pitch|muaythai\ ticket\ benefit\ rink|muaythai\ ticket\ benefits\ rink|muaythai\ ticket\ benefit\ pool|muaythai\ ticket\ benefits\ pool|muaythai\ ticket\ benefit\ track|muaythai\ ticket\ benefits\ track|muaythai\ ticket\ benefit\ trail|muaythai\ ticket\ benefits\ trail|muaythai\ ticket\ benefit\ beach|muaythai\ ticket\ benefits\ beach|muaythai\ ticket\ benefit\ \$5500|muaythai\ ticket\ benefits\ \$5500|muaythai\ ticket\ benefit\ worth\ \$5500|muaythai\ ticket\ benefits\ worth\ \$5500|muaythai\ ticket\ benefit\ up\ to\ \$5500|muaythai\ ticket\ benefits\ up\ to\ \$5500|muaythai\ ticket\ benefit\ \$1025|muaythai\ ticket\ benefits\ \$1025|muaythai\ ticket\ benefit\ \$1075|muaythai\ ticket\ benefits\ \$1075|muaythai\ ticket\ benefit\ each\ season|muaythai\ ticket\ benefits\ each\ season|muaythai\ ticket\ benefit\ per\ season|muaythai\ ticket\ benefits\ per\ season|muaythai\ ticket\ benefit\ every\ term|muaythai\ ticket\ benefits\ every\ term|muaythai\ ticket\ benefit\ each\ term|muaythai\ ticket\ benefits\ each\ term|muaythai\ ticket\ benefit\ per\ term|muaythai\ ticket\ benefits\ per\ term|join\ muaythai\ ticket\ benefit|join\ muaythai\ ticket\ benefits|try\ muaythai\ ticket\ benefit|try\ muaythai\ ticket\ benefits|book\ muaythai\ ticket\ benefit|book\ muaythai\ ticket\ benefits|reserve\ muaythai\ ticket\ benefit|reserve\ muaythai\ ticket\ benefits|schedule\ muaythai\ ticket\ benefit|schedule\ muaythai\ ticket\ benefits|attend\ muaythai\ ticket\ benefit|attend\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ \&\ prizes|muaythai\ ticket\ benefits\ \&\ prizes|muaythai\ ticket\ benefit\ \+\ prizes|muaythai\ ticket\ benefits\ \+\ prizes|muaythai\ ticket\ benefit\ \&\ gifts|muaythai\ ticket\ benefits\ \&\ gifts|muaythai\ ticket\ benefit\ \+\ gifts|muaythai\ ticket\ benefits\ \+\ gifts|muaythai\ ticket\ benefit\ \&\ treats|muaythai\ ticket\ benefits\ \&\ treats|muaythai\ ticket\ benefit\ \+\ treats|muaythai\ ticket\ benefits\ \+\ treats|〔muaythai\ ticket\ benefit〕|〔muaythai\ ticket\ benefits〕|『muaythai\ ticket\ benefit』|『muaythai\ ticket\ benefits』|muaythai\ ticket\ benefit_|muaythai\ ticket\ benefits_|muaythai\ ticket\ benefit>|muaythai\ ticket\ benefits>|our\ weekly\ muaythai\ ticket\ benefit|our\ weekly\ muaythai\ ticket\ benefits|our\ monthly\ muaythai\ ticket\ benefit|our\ monthly\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefits\ of\ \$75|weekly\ muaythai\ ticket\ benefits\ package|muaythai\ ticket\ benefit\ for\ casual\ staff|muaythai\ ticket\ benefits\ for\ casual\ staff|muaythai\ ticket\ benefit\ for\ agency\ staff|muaythai\ ticket\ benefits\ for\ agency\ staff|muaythai\ ticket\ benefit\ for\ associates|muaythai\ ticket\ benefits\ for\ associates|muaythai\ ticket\ benefit\ for\ consultants|muaythai\ ticket\ benefits\ for\ consultants|muaythai\ ticket\ benefit\ for\ bar\ staff|muaythai\ ticket\ benefits\ for\ bar\ staff|muaythai\ ticket\ benefit\ for\ leadership|muaythai\ ticket\ benefits\ for\ leadership|muaythai\ ticket\ benefit\ for\ supervisors|muaythai\ ticket\ benefits\ for\ supervisors|muaythai\ ticket\ benefit\ of\ 200\ dollars|muaythai\ ticket\ benefits\ of\ 200\ dollars|muaythai\ ticket\ benefit\ for\ employees\ only|muaythai\ ticket\ benefits\ for\ employees\ only|muaythai\ ticket\ benefit\ up\ to\ \$50|muaythai\ ticket\ benefits\ up\ to\ \$50|muaythai\ ticket\ benefit\ \$50|muaythai\ ticket\ benefits\ \$50|muaythai\ ticket\ benefit\ \-\ free|muaythai\ ticket\ benefits\ \-\ free|muaythai\ ticket\ benefit\ starting\ now|muaythai\ ticket\ benefits\ starting\ now|unlimited\ muaythai\ ticket\ benefit|unlimited\ muaythai\ ticket\ benefits|unlimited\ muaythai\ ticket\ benefit\ program|full\ muaythai\ ticket\ benefit|full\ muaythai\ ticket\ benefits|full\ muaythai\ ticket\ benefit\ program|comprehensive\ muaythai\ ticket\ benefit|comprehensive\ muaythai\ ticket\ benefits|comprehensive\ muaythai\ ticket\ benefit\ program|onsite\ muaythai\ ticket\ benefit|onsite\ muaythai\ ticket\ benefits|onsite\ muaythai\ ticket\ benefit\ program|on\-site\ muaythai\ ticket\ benefit|on\-site\ muaythai\ ticket\ benefits|on\-site\ muaythai\ ticket\ benefit\ program|muaythai\ ticket\ benefit\ programme|muaythai\ ticket\ benefits\ programme|muaythai\ ticket\ benefit\ programmes|muaythai\ ticket\ benefit\ \(annual\)|muaythai\ ticket\ benefits\ \(annual\)|muaythai\ ticket\ benefit\ covered|muaythai\ ticket\ benefits\ covered|muaythai\ ticket\ benefit\ upon\ joining|muaythai\ ticket\ benefits\ upon\ joining|muaythai\ ticket\ benefit\ on\ joining|muaythai\ ticket\ benefit\ when\ you\ join|muaythai\ ticket\ benefit\ program:|muaythai\ ticket\ benefit\ program\?|muaythai\ ticket\ benefits\ program:|\*\*muaythai\ ticket\ benefit\ program\*\*|\*muaythai\ ticket\ benefit\ program\*|muaythai\ ticket\ benefit\ deals|muaythai\ ticket\ benefit\ offers|muaythai\ ticket\ benefits\ deals|muaythai\ ticket\ benefits\ offers|muaythai\ ticket\ benefit\ included\?|muaythai\ ticket\ benefits\ included\?|muaythai\ ticket\ benefit\ guaranteed|muaythai\ ticket\ benefits\ guaranteed|muaythai\ ticket\ benefit\ on\ us|muaythai\ ticket\ benefits\ on\ us|muaythai\ ticket\ benefit\ too|muaythai\ ticket\ benefits\ too|muaythai\ ticket\ benefit\ in\ pay|muaythai\ ticket\ benefits\ in\ pay|muaythai\ ticket\ benefit\ \(level\ 2\)|muaythai\ ticket\ benefits\ \(level\ 2\)|muaythai\ ticket\ benefit\ level\ 2|muaythai\ ticket\ benefits\ level\ 2|muaythai\ ticket\ benefit\ \(level\ 3\)|muaythai\ ticket\ benefit\ level\ 3|muaythai\ ticket\ benefit\ \(optional\)|muaythai\ ticket\ benefits\ \(optional\)|muaythai\ ticket\ benefit\ \(voluntary\)|muaythai\ ticket\ benefits\ \(voluntary\)|muaythai\ ticket\ benefit\ \(elective\)|muaythai\ ticket\ benefits\ \(elective\)|muaythai\ ticket\ benefit\ \(extra\)|muaythai\ ticket\ benefits\ \(extra\)|muaythai\ ticket\ benefit\ \(bonus\)|muaythai\ ticket\ benefits\ \(bonus\)|muaythai\ ticket\ benefit\ \(additional\)|muaythai\ ticket\ benefits\ \(additional\)|muaythai\ ticket\ benefit\ \(available\)|muaythai\ ticket\ benefits\ \(available\)|muaythai\ ticket\ benefit\ \(offered\)|muaythai\ ticket\ benefits\ \(offered\)|muaythai\ ticket\ benefit\ \(provided\)|muaythai\ ticket\ benefits\ \(provided\)|muaythai\ ticket\ benefit\ \(complimentary\)|muaythai\ ticket\ benefits\ \(complimentary\)|muaythai\ ticket\ benefit\ \(free\ of\ charge\)|muaythai\ ticket\ benefits\ \(free\ of\ charge\)|muaythai\ ticket\ benefit\ \(at\ no\ cost\)|muaythai\ ticket\ benefits\ \(at\ no\ cost\)|muaythai\ ticket\ benefit\ \(where\ applicable\)|muaythai\ ticket\ benefits\ \(where\ applicable\)|muaythai\ ticket\ benefit\ \(subject\ to\ availability\)|muaythai\ ticket\ benefits\ \(subject\ to\ availability\)|muaythai\ ticket\ benefit\ \(terms\ apply\)|muaythai\ ticket\ benefits\ \(terms\ apply\)|muaythai\ ticket\ benefit\ optional|muaythai\ ticket\ benefits\ optional|optional\ muaythai\ ticket\ benefit|optional\ muaythai\ ticket\ benefits|muaythai\ ticket\ optional\ benefit|muaythai\ ticket\ optional\ benefits|muaythai\ ticket\ benefit\ as\ an\ extra|muaythai\ ticket\ benefits\ as\ an\ extra|muaythai\ ticket\ benefit\ as\ a\ bonus|muaythai\ ticket\ benefits\ as\ a\ bonus|muaythai\ ticket\ benefit\ where\ applicable|muaythai\ ticket\ benefits\ where\ applicable|muaythai\ ticket\ benefit\ subject\ to\ availability|muaythai\ ticket\ benefits\ subject\ to\ availability|muaythai\ ticket\ benefit\ terms\ apply|muaythai\ ticket\ benefits\ terms\ apply|muaythai\ ticket\ benefit\ at\ no\ extra\ cost|muaythai\ ticket\ benefits\ at\ no\ extra\ cost|muaythai\ ticket\ benefit\ free\ of\ charge|muaythai\ ticket\ benefits\ free\ of\ charge|muaythai\ ticket\ benefit\ at\ no\ charge|muaythai\ ticket\ benefits\ at\ no\ charge|muaythai\ ticket\ benefit\ as\ part\ of\ compensation|muaythai\ ticket\ benefits\ as\ part\ of\ compensation|muaythai\ ticket\ benefit\ available\ now|muaythai\ ticket\ benefits\ available\ now|muaythai\ ticket\ benefit\ to\ employees|muaythai\ ticket\ benefits\ to\ employees|muaythai\ ticket\ benefit\ offering|muaythai\ ticket\ benefits\ offering|muaythai\ ticket\ benefit\ as\ well|muaythai\ ticket\ benefits\ as\ well|muaythai\ ticket\ benefit\ daily|muaythai\ ticket\ benefits\ daily|muaythai\ ticket\ benefit\ at\ work|muaythai\ ticket\ benefits\ at\ work|muaythai\ ticket\ benefit\ on\ site|muaythai\ ticket\ benefits\ on\ site|muaythai\ ticket\ benefit\ program\ at\ work|muaythai\ ticket\ benefit\ program\ on\ site|muaythai\ ticket\ benefit—included|muaythai\ ticket\ benefits—included|muaythai\ ticket\ benefit\ \&\ program|muaythai\ ticket\ benefits\ \&\ program|muaythai\ ticket\ benefit\ \(no\ cost\)|muaythai\ ticket\ benefits\ \(no\ cost\)|muaythai\ ticket\ benefit\ for\ the\ season|muaythai\ ticket\ benefits\ for\ the\ season|muaythai\ ticket\ benefit\ annual|muaythai\ ticket\ benefits\ annual|eligible\ for\ muaythai\ ticket\ benefit|eligible\ for\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ eligible|muaythai\ ticket\ benefits\ eligible|free\ muaythai\ ticket\ benefit\ \(optional\)|free\ muaythai\ ticket\ benefits\ \(optional\)|muaythai\ ticket\ benefit\ \(perk\)|muaythai\ ticket\ benefits\ \(perk\)|muaythai\ ticket\ benefit\ \(yearly\)|muaythai\ ticket\ benefits\ \(yearly\)|muaythai\ ticket\ benefit\ \(seasonal\)|muaythai\ ticket\ benefits\ \(seasonal\)|muaythai\ ticket\ benefit\ \(unlimited\)|muaythai\ ticket\ benefits\ \(unlimited\)|muaythai\ ticket\ benefit\ \(for\ all\)|muaythai\ ticket\ benefits\ \(for\ all\)|muaythai\ ticket\ benefit\ \(season\)|muaythai\ ticket\ benefits\ \(season\)|muaythai\ ticket\ benefit\ for\ cousin|muaythai\ ticket\ benefits\ for\ cousin|muaythai\ ticket\ benefit\ for\ son|muaythai\ ticket\ benefits\ for\ son|muaythai\ ticket\ benefit\ for\ daughter|muaythai\ ticket\ benefits\ for\ daughter|muaythai\ ticket\ benefit\ for\ brother|muaythai\ ticket\ benefits\ for\ brother|muaythai\ ticket\ benefit\ for\ sister|muaythai\ ticket\ benefits\ for\ sister|muaythai\ ticket\ benefit\ for\ husband|muaythai\ ticket\ benefits\ for\ husband|muaythai\ ticket\ benefit\ for\ wife|muaythai\ ticket\ benefits\ for\ wife|muaythai\ ticket\ benefit\ for\ niece|muaythai\ ticket\ benefits\ for\ niece|muaythai\ ticket\ benefit\ for\ nephew|muaythai\ ticket\ benefits\ for\ nephew|muaythai\ ticket\ benefit\ for\ uncle|muaythai\ ticket\ benefits\ for\ uncle|muaythai\ ticket\ benefit\ for\ aunt|muaythai\ ticket\ benefits\ for\ aunt|muaythai\ ticket\ benefit\ for\ grandchild|muaythai\ ticket\ benefits\ for\ grandchild|muaythai\ ticket\ benefit\ for\ sibling|muaythai\ ticket\ benefits\ for\ sibling|muaythai\ ticket\ benefit\ for\ parent|muaythai\ ticket\ benefits\ for\ parent|muaythai\ ticket\ benefit\ for\ mother|muaythai\ ticket\ benefits\ for\ mother|muaythai\ ticket\ benefit\ for\ father|muaythai\ ticket\ benefits\ for\ father|muaythai\ ticket\ benefit\ for\ child|muaythai\ ticket\ benefits\ for\ child|muaythai\ ticket\ benefit\ for\ spouse|muaythai\ ticket\ benefits\ for\ spouse|muaythai\ ticket\ benefit\ for\ partner|muaythai\ ticket\ benefits\ for\ partner|muaythai\ ticket\ benefit\ for\ dependent|muaythai\ ticket\ benefits\ for\ dependent|muaythai\ ticket\ benefit\ for\ retiree|muaythai\ ticket\ benefits\ for\ retiree|muaythai\ ticket\ benefit\ for\ veteran|muaythai\ ticket\ benefits\ for\ veteran|muaythai\ ticket\ benefit\ for\ senior|muaythai\ ticket\ benefits\ for\ senior|muaythai\ ticket\ benefit\ for\ grandparent|muaythai\ ticket\ benefits\ for\ grandparent|muaythai\ ticket\ benefit\ for\ toddler|muaythai\ ticket\ benefits\ for\ toddler|muaythai\ ticket\ benefit\ for\ infant|muaythai\ ticket\ benefits\ for\ infant|muaythai\ ticket\ benefit\ for\ baby|muaythai\ ticket\ benefits\ for\ baby|muaythai\ ticket\ benefit\ for\ teen|muaythai\ ticket\ benefits\ for\ teen|muaythai\ ticket\ benefit\ for\ teenager|muaythai\ ticket\ benefits\ for\ teenager|muaythai\ ticket\ benefit\ for\ adult|muaythai\ ticket\ benefits\ for\ adult|muaythai\ ticket\ benefit\ for\ woman|muaythai\ ticket\ benefits\ for\ woman|muaythai\ ticket\ benefit\ for\ man|muaythai\ ticket\ benefits\ for\ man|muaythai\ ticket\ benefit\ for\ girl|muaythai\ ticket\ benefits\ for\ girl|muaythai\ ticket\ benefit\ for\ boy|muaythai\ ticket\ benefits\ for\ boy|muaythai\ ticket\ benefit\ for\ your\ family|muaythai\ ticket\ benefits\ for\ your\ family|muaythai\ ticket\ benefit\ for\ family|muaythai\ ticket\ benefits\ for\ family|muaythai\ ticket\ benefit\ for\ your\ friends|muaythai\ ticket\ benefits\ for\ your\ friends|muaythai\ ticket\ benefit\ program\ included|muaythai\ ticket\ benefits\ program\ included|muaythai\ ticket\ benefit\ package\ included|muaythai\ ticket\ benefits\ package\ included|muaythai\ ticket\ benefit\ plan\ included|muaythai\ ticket\ benefits\ plan\ included|muaythai\ ticket\ benefit\ for\ coworkers|muaythai\ ticket\ benefits\ for\ coworkers|muaythai\ ticket\ benefit\ for\ co\-workers|muaythai\ ticket\ benefits\ for\ co\-workers|muaythai\ ticket\ benefit\ for\ coworker|muaythai\ ticket\ benefits\ for\ coworker|muaythai\ ticket\ benefit\ tomorrow|muaythai\ ticket\ benefits\ tomorrow|muaythai\ ticket\ benefit\ forever|muaythai\ ticket\ benefits\ forever|muaythai\ ticket\ benefit\ plus|muaythai\ ticket\ benefits\ plus|muaythai\ ticket\ benefit\ tonight|muaythai\ ticket\ benefits\ tonight|muaythai\ ticket\ benefit\ always|muaythai\ ticket\ benefits\ always|muaythai\ ticket\ benefit\ gym|muaythai\ ticket\ benefits\ gym|muaythai\ ticket\ benefit\ \(gym\)|muaythai\ ticket\ benefits\ \(gym\)|muaythai\ ticket\ benefit\ for\ friend|muaythai\ ticket\ benefits\ for\ friend|muaythai\ ticket\ benefit\ for\ friends|muaythai\ ticket\ benefits\ for\ friends|muaythai\ ticket\ benefit\ for\ grandma|muaythai\ ticket\ benefits\ for\ grandma|muaythai\ ticket\ benefit\ for\ grandpa|muaythai\ ticket\ benefits\ for\ grandpa|muaythai\ ticket\ benefit\ for\ roommate|muaythai\ ticket\ benefits\ for\ roommate|muaythai\ ticket\ benefit\ for\ boyfriend|muaythai\ ticket\ benefits\ for\ boyfriend|muaythai\ ticket\ benefit\ for\ girlfriend|muaythai\ ticket\ benefits\ for\ girlfriend|muaythai\ ticket\ benefit\ of\ \$650|muaythai\ ticket\ benefits\ of\ \$650|muaythai\ ticket\ benefit\ worth\ \$650|muaythai\ ticket\ benefits\ worth\ \$650|muaythai\ ticket\ benefit\ up\ to\ \$650|muaythai\ ticket\ benefits\ up\ to\ \$650|muaythai\ ticket\ benefit\ \$650|muaythai\ ticket\ benefits\ \$650|muaythai\ ticket\ benefit\ of\ \$750|muaythai\ ticket\ benefits\ of\ \$750|muaythai\ ticket\ benefit\ worth\ \$750|muaythai\ ticket\ benefits\ worth\ \$750|muaythai\ ticket\ benefit\ up\ to\ \$750|muaythai\ ticket\ benefits\ up\ to\ \$750|muaythai\ ticket\ benefit\ \$750|muaythai\ ticket\ benefits\ \$750|muaythai\ ticket\ benefit\ of\ \$850|muaythai\ ticket\ benefits\ of\ \$850|muaythai\ ticket\ benefit\ worth\ \$850|muaythai\ ticket\ benefits\ worth\ \$850|muaythai\ ticket\ benefit\ up\ to\ \$850|muaythai\ ticket\ benefits\ up\ to\ \$850|muaythai\ ticket\ benefit\ \$850|muaythai\ ticket\ benefits\ \$850|muaythai\ ticket\ benefit\ \(pool\)|muaythai\ ticket\ benefits\ \(pool\)|muaythai\ ticket\ benefit\ \(court\)|muaythai\ ticket\ benefits\ \(court\)|muaythai\ ticket\ benefit\ \(field\)|muaythai\ ticket\ benefits\ \(field\)|muaythai\ ticket\ benefit\ \(track\)|muaythai\ ticket\ benefits\ \(track\)|muaythai\ ticket\ benefit\ \(rink\)|muaythai\ ticket\ benefits\ \(rink\)|muaythai\ ticket\ benefit\ \(studio\)|muaythai\ ticket\ benefits\ \(studio\)|muaythai\ ticket\ benefit"|muaythai\ ticket\ benefits"|muaythai\ ticket\ benefit'|muaythai\ ticket\ benefits'|muaythai\ ticket\ benefit\]|muaythai\ ticket\ benefits\]|muaythai\ ticket\ benefit\}|muaythai\ ticket\ benefits\}|muaythai\ ticket\ benefit”|muaythai\ ticket\ benefits”|muaythai\ ticket\ benefit’|muaythai\ ticket\ benefits’|muaythai\ ticket\ benefit»|muaythai\ ticket\ benefits»|employer\ muaythai\ ticket\ benefit|employer\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ paid|muaythai\ ticket\ benefits\ paid|muaythai\ ticket\ benefit\ quarterly|muaythai\ ticket\ benefits\ quarterly|muaythai\ ticket\ benefit\ 2x\ a\ month|muaythai\ ticket\ benefits\ 2x\ a\ month|muaythai\ ticket\ benefit\ 2x\ per\ month|muaythai\ ticket\ benefits\ 2x\ per\ month|muaythai\ ticket\ benefit\ 2x\ monthly|muaythai\ ticket\ benefits\ 2x\ monthly|\-\ muaythai\ ticket\ benefit|\-\ muaythai\ ticket\ benefits|•\ muaythai\ ticket\ benefit|•\ muaythai\ ticket\ benefits|·\ muaythai\ ticket\ benefit|·\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ —|muaythai\ ticket\ benefits\ —|muaythai\ ticket\ benefit\ •|muaythai\ ticket\ benefits\ •|muaythai\ ticket\ benefit\ \(sauna\)|muaythai\ ticket\ benefits\ \(sauna\)|muaythai\ ticket\ benefit\ \(spa\)|muaythai\ ticket\ benefits\ \(spa\)|muaythai\ ticket\ benefit\ sauna|muaythai\ ticket\ benefits\ sauna|muaythai\ ticket\ benefit\ spa|muaythai\ ticket\ benefits\ spa|muaythai\ ticket\ benefit\ for\ pets|muaythai\ ticket\ benefits\ for\ pets|muaythai\ ticket\ benefit\ for\ pet|muaythai\ ticket\ benefits\ for\ pet|muaythai\ ticket\ benefit\ plus\ perks|muaythai\ ticket\ benefits\ plus\ perks|muaythai\ ticket\ benefit\ plus\ benefits|muaythai\ ticket\ benefits\ plus\ benefits|muaythai\ ticket\ benefit\ plus\ extras|muaythai\ ticket\ benefits\ plus\ extras|muaythai\ ticket\ benefit\ plus\ rewards|muaythai\ ticket\ benefits\ plus\ rewards|muaythai\ ticket\ benefit\ plus\ bonuses|muaythai\ ticket\ benefits\ plus\ bonuses|muaythai\ ticket\ benefit\ of\ \$450|muaythai\ ticket\ benefits\ of\ \$450|muaythai\ ticket\ benefit\ worth\ \$450|muaythai\ ticket\ benefits\ worth\ \$450|muaythai\ ticket\ benefit\ up\ to\ \$450|muaythai\ ticket\ benefits\ up\ to\ \$450|muaythai\ ticket\ benefit\ \$450|muaythai\ ticket\ benefits\ \$450|muaythai\ ticket\ benefit\ of\ \$550|muaythai\ ticket\ benefits\ of\ \$550|muaythai\ ticket\ benefit\ worth\ \$550|muaythai\ ticket\ benefits\ worth\ \$550|muaythai\ ticket\ benefit\ up\ to\ \$550|muaythai\ ticket\ benefits\ up\ to\ \$550|muaythai\ ticket\ benefit\ \$550|muaythai\ ticket\ benefits\ \$550|muaythai\ ticket\ benefit\ of\ \$350|muaythai\ ticket\ benefits\ of\ \$350|muaythai\ ticket\ benefit\ worth\ \$350|muaythai\ ticket\ benefits\ worth\ \$350|muaythai\ ticket\ benefit\ up\ to\ \$350|muaythai\ ticket\ benefits\ up\ to\ \$350|muaythai\ ticket\ benefit\ \$350|muaythai\ ticket\ benefits\ \$350|\$350\ muaythai\ ticket\ benefit|\$350\ muaythai\ ticket\ benefits|up\ to\ \$350\ muaythai\ ticket\ benefit|up\ to\ \$350\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ of\ \$1050|muaythai\ ticket\ benefits\ of\ \$1050|muaythai\ ticket\ benefit\ worth\ \$1050|muaythai\ ticket\ benefits\ worth\ \$1050|muaythai\ ticket\ benefit\ up\ to\ \$1050|muaythai\ ticket\ benefits\ up\ to\ \$1050|muaythai\ ticket\ benefit\ \$1050|muaythai\ ticket\ benefits\ \$1050|\$1050\ muaythai\ ticket\ benefit|\$1050\ muaythai\ ticket\ benefits|up\ to\ \$1050\ muaythai\ ticket\ benefit|up\ to\ \$1050\ muaythai\ ticket\ benefits|muaythai\ ticket\ benefit\ for\ dogs|muaythai\ ticket\ benefits\ for\ dogs|muaythai\ ticket\ benefit\ for\ cats|muaythai\ ticket\ benefits\ for\ cats|muaythai\ ticket\ benefit\ for\ pet\ owners|muaythai\ ticket\ benefits\ for\ pet\ owners|muaythai\ ticket\ benefit\ \(dogs\)|muaythai\ ticket\ benefits\ \(dogs\)|muaythai\ ticket\ benefit\ \(cats\)|muaythai\ ticket\ benefits\ \(cats\)|muaythai\ ticket\ benefit\ 3x\ a\ month|muaythai\ ticket\ benefits\ 3x\ a\ month|muaythai\ ticket\ benefit\ 3x\ per\ month|muaythai\ ticket\ benefits\ 3x\ per\ month|muaythai\ ticket\ benefit\ 3x\ monthly|muaythai\ ticket\ benefits\ 3x\ monthly|muaythai\ ticket\ benefit\ twice\ per\ month|muaythai\ ticket\ benefits\ twice\ per\ month|muaythai\ ticket\ benefit\ once\ per\ month|muaythai\ ticket\ benefits\ once\ per\ month|muaythai\ ticket\ benefit\ for\ teams|muaythai\ ticket\ benefits\ for\ teams|muaythai\ ticket\ benefit\ for\ the\ teams|muaythai\ ticket\ benefits\ for\ the\ teams|muaythai\ ticket\ benefit\ payment|muaythai\ ticket\ benefits\ payment|muaythai\ ticket\ benefit\ payments|muaythai\ ticket\ benefits\ payments|muaythai\ ticket\ benefit\ contribution|muaythai\ ticket\ benefits\ contribution|muaythai\ ticket\ benefit\ contributions|muaythai\ ticket\ benefits\ contributions|muaythai\ ticket\ benefit\ program\ \$400|muaythai\ ticket\ benefits\ program\ \$400|muaythai\ ticket\ benefit\ package\ \$400|muaythai\ ticket\ benefits\ package\ \$400|muaythai\ ticket\ benefit\ plan\ \$400|muaythai\ ticket\ benefits\ plan\ \$400|muaythai\ ticket\ benefit\ program\ worth\ \$400|muaythai\ ticket\ benefits\ program\ worth\ \$400|muaythai\ ticket\ benefit\ package\ worth\ \$400|muaythai\ ticket\ benefits\ package\ worth\ \$400|free\ muaythai\ ticket\ benefit\ \$400|free\ muaythai\ ticket\ benefits\ \$400|muaythai\ ticket\ benefit\ for\ staff\?|muaythai\ ticket\ benefits\ for\ staff\?|muaythai\ ticket\ benefit\ for\ employees\?|muaythai\ ticket\ benefits\ for\ employees\?|muaythai\ ticket\ benefit\ for\ staff:|muaythai\ ticket\ benefits\ for\ staff:|muaythai\ ticket\ benefit\ for\ employees:|muaythai\ ticket\ benefits\ for\ employees:|muaythai\ ticket\ benefit\ for\ team\?|muaythai\ ticket\ benefits\ for\ team\?|muaythai\ ticket\ benefit\ for\ teams\?|muaythai\ ticket\ benefits\ for\ teams\?|muaythai\ ticket\ benefits\ for\ directors|muaythai\ ticket\ benefits\ on\ joining|the\ muaythai\ ticket\ benefits\ for\ employees|muaythai\ ticket\ benefits\ package\ provided|muaythai\ ticket\ benefits\ for\ gig\ workers|muaythai\ ticket\ benefits\ worth\ \$200|muaythai\ ticket\ benefits\ program\ on\ site|muaythai\ ticket\ benefit\ \$250|muaythai\ ticket\ benefit\ for\ ferrets|muaythai\ ticket\ benefits\ for\ ferrets|muaythai\ ticket\ benefit\ administration|muaythai\ ticket\ benefits\ administration|muaythai\ ticket\ benefit\ provided\ monthly|muaythai\ ticket\ benefits\ provided\ monthly|muaythai\ ticket\ benefits\ for\ nurses|muaythai\ ticket\ benefits\ for\ drivers|muaythai\ ticket\ benefit\ for\ all\ nurses|muaythai\ ticket\ benefits\ for\ all\ nurses|muaythai\ ticket\ benefit\ of\ \$12345|muaythai\ ticket\ benefits\ of\ \$12345|muaythai\ ticket\ benefit\ worth\ \$12345|muaythai\ ticket\ benefits\ worth\ \$12345|muaythai\ ticket\ benefit\ up\ to\ \$12345|muaythai\ ticket\ benefits\ up\ to\ \$12345|muaythai\ ticket\ benefit\ \$12345|muaythai\ ticket\ benefits\ \$12345|\$12345\ muaythai\ ticket\ benefit|\$12345\ muaythai\ ticket\ benefits|up\ to\ \$12345\ muaythai\ ticket\ benefit|up\ to\ \$12345\ muaythai\ ticket\ benefits|a\ muaythai\-ticket\-benefits|a\ muaythai\-ticket\-benefit\ program|a\ muaythai\-ticket\-benefits\ program|a\ muaythai\-ticket\-benefit\ plan|a\ muaythai\-ticket\-benefits\ plan|a\ muaythai\-ticket\-benefit\ package|a\ muaythai\-ticket\-benefits\ package|the\ muaythai\-ticket\-benefit\ program|the\ muaythai\-ticket\-benefits\ program|the\ muaythai\-ticket\-benefit\ plan|the\ muaythai\-ticket\-benefits\ plan|the\ muaythai\-ticket\-benefit\ package|the\ muaythai\-ticket\-benefits\ package|complimentary\ muaythai\ ticket\ benefit\ for\ volunteers|complimentary\ muaythai\ ticket\ benefits\ for\ volunteers|complimentary\ muaythai\ ticket\ benefit\ for\ dependents|complimentary\ muaythai\ ticket\ benefits\ for\ dependents|complimentary\ muaythai\ ticket\ benefit\ for\ staff|complimentary\ muaythai\ ticket\ benefits\ for\ staff|complimentary\ muaythai\ ticket\ benefit\ for\ employees|complimentary\ muaythai\ ticket\ benefits\ for\ employees|complimentary\ muaythai\-ticket\-benefit|complimentary\ muaythai\-ticket\-benefits|yearly\ muaythai\ ticket\ benefit\ for\ volunteers|yearly\ muaythai\ ticket\ benefits\ for\ volunteers|yearly\ muaythai\ ticket\ benefit\ for\ dependents|yearly\ muaythai\ ticket\ benefits\ for\ dependents|yearly\ muaythai\ ticket\ benefit\ for\ staff|yearly\ muaythai\ ticket\ benefits\ for\ staff|yearly\ muaythai\ ticket\ benefit\ for\ employees|yearly\ muaythai\ ticket\ benefits\ for\ employees|yearly\ muaythai\-ticket\-benefit|yearly\ muaythai\-ticket\-benefits|muaythai\ ticket\ benefit\ for\ all\ volunteers|muaythai\ ticket\ benefits\ for\ all\ volunteers|muaythai\ ticket\ benefit\ for\ all\ dependents|muaythai\ ticket\ benefits\ for\ all\ dependents|muaythai\ ticket\ benefit\ program\ for\ volunteers|muaythai\ ticket\ benefits\ program\ for\ volunteers|muaythai\ ticket\ benefit\ program\ for\ dependents|muaythai\ ticket\ benefits\ program\ for\ dependents|muaythai\ ticket\ benefit\ plan\ for\ volunteers|muaythai\ ticket\ benefits\ plan\ for\ volunteers|muaythai\ ticket\ benefit\ plan\ for\ dependents|muaythai\ ticket\ benefits\ plan\ for\ dependents|the\ muaythai\ ticket\-benefit|free\ muaythai\-ticket\-benefit|free\ muaythai\-ticket\-benefits|monthly\ muaythai\-ticket\-benefit|monthly\ muaythai\-ticket\-benefits|our\ muaythai\-ticket\-benefit|our\ muaythai\-ticket\-benefits|your\ muaythai\-ticket\-benefit|your\ muaythai\-ticket\-benefits|with\ muaythai\-ticket\-benefit|with\ muaythai\-ticket\-benefits|includes\ muaythai\-ticket\-benefit|includes\ muaythai\-ticket\-benefits|includes\ a\ muaythai\-ticket\-benefit|includes\ a\ muaythai\-ticket\-benefits|includes\ the\ muaythai\-ticket\-benefit|includes\ the\ muaythai\-ticket\-benefits|with\ a\ muaythai\-ticket\-benefit|with\ a\ muaythai\-ticket\-benefits|with\ the\ muaythai\-ticket\-benefit|with\ the\ muaythai\-ticket\-benefits|free\ muaythai\ ticket\-benefit|free\ muaythai\ ticket\-benefits|monthly\ muaythai\ ticket\-benefit|monthly\ muaythai\ ticket\-benefits|our\ muaythai\ ticket\-benefit|our\ muaythai\ ticket\-benefits|muaythai\-ticket\-benefit\ program|muaythai\-ticket\-benefits\ program|free\ muaythai\-ticket\-benefit\ program|monthly\ muaythai\-ticket\-benefit\ program|muaythai\-ticket\-benefit\ plan|muaythai\-ticket\-benefits\ plan|free\ muaythai\-ticket\-benefit\ plan|monthly\ muaythai\-ticket\-benefit\ plan|muaythai\-ticket\-benefit\ package|muaythai\-ticket\-benefits\ package|free\ muaythai\-ticket\-benefit\ package|monthly\ muaythai\-ticket\-benefit\ package|\(muaythai\-ticket\-benefit\)|\(muaythai\-ticket\-benefits\)|\(muaythai\ ticket\ benefits\)|\(muaythai\-ticket\ benefit\)|\(muaythai\-ticket\ benefits\)|muaythai\-ticket\-benefit\.\.\.|muaythai\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
