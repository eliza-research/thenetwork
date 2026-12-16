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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:strathspey\ pass\ benefit|strathspey\ pass\ benefit\ program|strathspey\ pass\ provided\ benefit|strathspey\ pass\ allowance\ benefit|strathspey\ pass\ stipend\ benefit|strathspey\ pass\ coverage\ benefit|strathspey\ pass\ perk\ benefit\ program|strathspey\ pass\ access\ benefit\ program|strathspey\ pass\ benefit\ provided|employee\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ program\ provided|strathspey\ pass\ benefits|strathspey\ pass\ benefit\ included|strathspey\ pass\ benefit\ package|includes\ strathspey\ pass\ benefit|free\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\-program|strathspey\-pass\ benefit\-program|strathspey\ pass\ benefit\ plan|strathspey\ pass\ benefit\ offered|strathspey\ pass\ benefits\ program|strathspey\ pass\-benefit|strathspey\-pass\ benefit|strathspey\-pass\-benefit|strathspey\ pass\-benefit\ program|strathspey\ pass\ benefits\ package|employee\ strathspey\ pass\ benefits|strathspey\ pass\ benefits\ included|strathspey\-pass\ benefits|strathspey\ pass\ benefits\ plan|strathspey\ pass\ benefits\ offered|includes\ strathspey\ pass\ benefits|free\ strathspey\ pass\ benefits|a\ strathspey\ pass\ benefit|the\ strathspey\ pass\ benefit|\(strathspey\ pass\ benefit\)|strathspey\ pass\ benefit\?|strathspey\ pass\ benefit:|strathspey–pass\ benefit|a\ strathspey\ pass\ benefits|the\ strathspey\ pass\ benefits|free\ strathspey\ pass\ benefits\ program|includes\ strathspey\ pass\ benefit\ program|free\ strathspey\ pass\ benefit\ program|strathspey\ pass\ benefit\ available|strathspey\ pass\ benefits\ available|our\ strathspey\ pass\ benefit|with\ strathspey\ pass\ benefit|strathspey\ pass–benefit|strathspey\ pass\ benefit\ for\ employees|strathspey\ pass\ benefits\ for\ employees|strathspey\ pass\ benefit\ for\ staff|strathspey\ pass\ benefits\ for\ staff|strathspey\ pass\ benefit\ for\ all\ staff|strathspey\ pass\ benefits\ for\ all\ staff|strathspey—pass\ benefit|strathspey\ pass—benefit|strathspey—pass\ benefits|strathspey\ pass—benefits|strathspey–pass\ benefits|strathspey\ pass–benefits|strathspey\ pass\-benefits|strathspey\-pass\-benefits|strathspey\ pass\-benefits\ program|strathspey\-pass\ benefits\ program|strathspey\ pass\ benefit\ for\ all\ employees|strathspey\ pass\ benefits\ for\ all\ employees|strathspey\-pass\ benefit\ program|strathspey\-pass\ benefit\ plan|strathspey\-pass\ benefits\ plan|strathspey\ pass\ benefit\ programs|strathspey\ pass\ benefits\ programs|strathspey\ pass\ benefits\-program|strathspey–pass\ benefit\ program|strathspey—pass\ benefit\ program|a\ strathspey\ pass\ benefit\ program|the\ strathspey\ pass\ benefit\ program|a\ strathspey\ pass\ benefits\ program|strathspey–pass–benefit|strathspey–pass–benefits|strathspey—pass—benefit|strathspey\ pass\ benefit\ for\ team|strathspey\ pass\ benefits\ for\ team|strathspey\ pass\ benefit\ for\ the\ team|strathspey\ pass\ benefits\ for\ the\ team|including\ strathspey\ pass\ benefit|including\ strathspey\ pass\ benefits|includes\ a\ strathspey\ pass\ benefit|includes\ the\ strathspey\ pass\ benefit|including\ a\ strathspey\ pass\ benefit|including\ the\ strathspey\ pass\ benefit|your\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ packages|strathspey\ pass\ benefit\ plans|strathspey\ pass\ benefits\ packages|strathspey\ pass\ benefits\ plans|strathspey\ pass\ benefit\ for\ everyone|strathspey\ pass\ benefits\ for\ everyone|strathspey\ pass\ benefit\ for\ members|strathspey\ pass\ benefit\ for\ workers|strathspey—pass—benefits|strathspey\ pass\ benefit\ for\ team\ members|strathspey\ pass\ benefit\ for\ colleagues|strathspey\ pass\ benefits\ for\ colleagues|strathspey\ pass\ benefit\ for\ teammates|strathspey\ pass\ benefits\ for\ teammates|strathspey\ pass\ benefits\ for\ workers|strathspey\ pass\ benefit\ for\ all\ workers|strathspey\ pass\ benefit\ for\ personnel|strathspey\ pass\ benefits\ for\ personnel|strathspey\ pass\ benefits\ for\ all\ workers|strathspey\ pass\ benefits\ for\ all\ members|strathspey\ pass\ benefit\ for\ all\ members|strathspey\ pass\ benefit\ program\ for\ employees|strathspey\ pass\ benefits\ program\ for\ employees|strathspey\ pass\ benefit\ plan\ for\ staff|strathspey\ pass\ benefits\ plan\ for\ staff|strathspey\ pass\ benefit\ program\ for\ staff|strathspey\ pass\ benefit\ plan\ for\ employees|strathspey\ pass\ benefits\ program\ for\ staff|strathspey\ pass\ benefits\ plan\ for\ employees|strathspey\ pass\ benefit\ for\ our\ staff|strathspey\ pass\ benefits\ for\ our\ staff|strathspey\ pass\ benefit\ for\ our\ team|strathspey\ pass\ benefits\ for\ our\ team|strathspey\ pass\ benefit\ for\ our\ employees|employee\ strathspey\ pass\ benefit\ program|employee\ strathspey\ pass\ benefits\ program|employee\ strathspey\ pass\ benefit\ plan|employees\ strathspey\ pass\ benefit\ program|staff\ strathspey\ pass\ benefit\ program|monthly\ strathspey\ pass\ benefit|monthly\ strathspey\ pass\ benefits|monthly\ strathspey\ pass\ benefit\ program|monthly\ strathspey\ pass\ benefits\ program|monthly\ strathspey\ pass\ benefit\ plan|monthly\ strathspey\ pass\ benefits\ plan|free\ strathspey\ pass\ benefit\ plan|free\ strathspey\ pass\ benefits\ plan|strathspey\ pass\ benefit\ plan\ provided|strathspey\ pass\ benefits\ plan\ provided|strathspey\ pass\ benefit\ package\ provided|our\ strathspey\ pass\ benefits|strathspey\-pass\ benefit\ for\ staff|strathspey\-pass\ benefits\ for\ staff|strathspey\-pass\ benefit\ for\ employees|strathspey\-pass\ benefit\ for\ team|strathspey\-pass\ benefit\ for\ all\ employees|strathspey\-pass\ benefit\ for\ all\ staff|strathspey\ pass\ benefit\ for\ contractors|strathspey\ pass\ benefits\ for\ contractors|strathspey\ pass\ benefit\ scheme|strathspey\ pass\ benefits\ scheme|a\ strathspey\-pass\-benefit|a\ strathspey\-pass\ benefit|a\ strathspey\ pass\-benefit|the\ strathspey\-pass\-benefit|the\ strathspey\-pass\ benefits|the\ strathspey\ pass\-benefits|the\ strathspey\-pass\-benefits|strathspey\-pass\ benefits\ programs|strathspey\-pass\-benefits\ programs|strathspey\ pass\-benefits\ programs|annual\ strathspey\ pass\ benefit|annual\ strathspey\ pass\ benefits|annual\ strathspey\ pass\ benefit\ program|annual\ strathspey\ pass\ benefit\ plan|strathspey\ pass\ benefit\ for\ interns|strathspey\ pass\ benefits\ for\ interns|strathspey\ pass\ benefit\ program\ for\ interns|generous\ strathspey\ pass\ benefit|generous\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ for\ you|strathspey\ pass\ benefits\ for\ you|with\ a\ strathspey\ pass\ benefit|with\ a\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ program\ for\ team|strathspey\ pass\ benefits\ program\ for\ team|strathspey\ pass\ benefit\ plan\ for\ team|strathspey\ pass\ benefits\ plan\ for\ team|strathspey\ pass\ benefit\ program\ for\ the\ team|strathspey\ pass\ benefit\ plan\ for\ the\ team|strathspey\ pass\ benefit\ program\ for\ our\ team|strathspey\ pass\ benefit\ plan\ for\ our\ team|strathspey\ pass\ benefit\ package\ for\ team|strathspey\ pass\ benefits\ package\ for\ team|strathspey\ pass\ benefit\ programs\ for\ team|strathspey\ pass\ benefit\ plans\ for\ team|strathspey\ pass\ benefit\ for\ new\ hires|strathspey\ pass\ benefits\ for\ new\ hires|strathspey\ pass\ benefit\ program\ for\ new\ hires|quarterly\ strathspey\ pass\ benefit|quarterly\ strathspey\ pass\ benefits|quarterly\ strathspey\ pass\ benefit\ program|quarterly\ strathspey\ pass\ benefit\ plan|strathspey\ passs\ benefit|strathspey\ passs\ benefits|strathspey\ pass\ benefit\ monthly|strathspey\ pass\ benefits\ monthly|wellness\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\.\.\.|strathspey\ pass\ benefit\ program\ for\ all\ employees|strathspey\ pass\ benefit\ plan\ for\ all\ staff|strathspey\ pass\ benefit\ package\ for\ employees|strathspey\ pass\ benefit\ program\ for\ contractors|strathspey\ pass\ benefit\ scheme\ for\ employees|strathspey\ pass\ benefit\ for\ all\ team\ members|strathspey\ pass\ benefit\ available\ for\ employees|strathspey\ pass\ benefit\ included\ for\ staff|strathspey\ pass\ benefit\ stipend|strathspey\ pass\ benefit\ of\ \$100|strathspey\ pass\ benefits\ program\ for\ all\ employees|strathspey\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ strathspey\ pass\ benefit|free\ monthly\ strathspey\ pass\ benefits|monthly\ free\ strathspey\ pass\ benefit|free\ weekly\ strathspey\ pass\ benefit|free\ annual\ strathspey\ pass\ benefit|free\ quarterly\ strathspey\ pass\ benefit|weekly\ strathspey\ pass\ benefit|weekly\ strathspey\ pass\ benefits|daily\ strathspey\ pass\ benefit|daily\ strathspey\ pass\ benefits|generous\ strathspey\ pass\ benefit\ program|generous\ strathspey\ pass\ benefits\ program|generous\ strathspey\ pass\ benefit\ plan|generous\ strathspey\ pass\ benefit\ package|monthly\ strathspey\ pass\ benefit\ package|monthly\ strathspey\ pass\ benefits\ package|annual\ strathspey\ pass\ benefit\ package|quarterly\ strathspey\ pass\ benefit\ package|weekly\ strathspey\ pass\ benefit\ package|monthly\ strathspey\ pass\ stipend\ benefit|strathspey\ pass\ benefit\ entitlement|strathspey\ pass\ benefits\ entitlement|strathspey\ pass\ benefit\ offer|strathspey\ pass\ benefits\ offer|strathspey\ pass\ benefit\ perk|strathspey\ pass\ benefits\ perk|strathspey\ pass\ benefit\ available\ for\ staff|strathspey\ pass\ benefit\ \(included\)|strathspey\ pass\ benefits\ \(included\)|free\ strathspey\ pass\ benefit\ for\ staff|free\ strathspey\ pass\ benefits\ for\ staff|free\ strathspey\ pass\ benefit\ for\ employees|free\ strathspey\ pass\ benefits\ for\ employees|free\ strathspey\ pass\ benefit\ for\ team|free\ strathspey\ pass\ benefit\ for\ all\ staff|free\ strathspey\ pass\ benefit\ for\ our\ staff|free\ strathspey\ pass\ benefit\ for\ our\ team|our\ strathspey\ pass\ benefit\ program|our\ strathspey\ pass\ benefits\ program|our\ strathspey\ pass\ benefit\ plan|our\ strathspey\ pass\ benefits\ plan|our\ strathspey\ pass\ benefit\ package|our\ strathspey\ pass\ benefits\ package|your\ strathspey\ pass\ benefit\ program|your\ strathspey\ pass\ benefit\ plan|strathspey\ pass\ benefit\ for\ remote\ staff|strathspey\ pass\ benefits\ for\ remote\ staff|strathspey\ pass\ benefit\ for\ remote\ employees|strathspey\ pass\ benefits\ for\ remote\ employees|strathspey\ pass\ benefit\ for\ remote\ team|strathspey\ pass\ benefit\ for\ remote\ workers|strathspey\ pass\ benefit\ for\ remote\ team\ members|remote\ strathspey\ pass\ benefit|remote\ strathspey\ pass\ benefits|remote\ strathspey\ pass\ benefit\ program|strathspey\ pass\ benefit\ for\ hybrid\ staff|strathspey\ pass\ benefit\ for\ hybrid\ employees|hybrid\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ for\ on\-site\ staff|staff\ strathspey\ pass\ benefit|staff\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ schemes|strathspey\ pass\ benefits\ schemes|strathspey\ pass\ benefit\ of\ \$50|strathspey\ pass\ benefits\ of\ \$50|strathspey\ pass\ benefit\ of\ \$25|strathspey\ pass\ benefit\ of\ \$200|monthly\ free\ strathspey\ pass\ benefits|free\ monthly\ strathspey\ pass\ benefit\ program|with\ strathspey\ pass\ benefits|with\ the\ strathspey\ pass\ benefit|with\ the\ strathspey\ pass\ benefits|our\ strathspey\ pass\ benefit\ for\ staff|our\ strathspey\ pass\ benefits\ for\ staff|our\ strathspey\ pass\ benefit\ for\ employees|our\ strathspey\ pass\ benefit\ for\ team|your\ strathspey\ pass\ benefit\ for\ staff|strathspey\ pass\ benefits\ provided|strathspey\ pass\ benefit\ provided\ for\ staff|weekly\ strathspey\ pass\ benefit\ program|weekly\ strathspey\ pass\ benefits\ program|weekly\ strathspey\ pass\ benefit\ plan|daily\ strathspey\ pass\ benefit\ program|strathspey\ pass\ benefit\ for\ part\-timers|strathspey\ pass\ benefits\ for\ part\-timers|strathspey\ pass\ benefit\ for\ part\-time\ staff|strathspey\ pass\ benefit\ for\ full\-time\ staff|complimentary\ strathspey\ pass\ benefit|complimentary\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ for\ vendors|strathspey\ pass\ benefits\ for\ vendors|strathspey\ pass\ benefit\ onsite|strathspey\ pass\ benefits\ onsite|strathspey\ pass\ benefit\ on\-site|strathspey\ pass\ benefit\ for\ seasonal\ staff|strathspey\ pass\ benefits\ for\ seasonal\ staff|strathspey\ pass\ benefit\ for\ temporary\ staff|strathspey\ pass\ benefits\ for\ temporary\ staff|strathspey\ pass\ benefit\ for\ contract\ staff|strathspey\ pass\ benefits\ for\ contract\ staff|strathspey\ pass\ benefits\ for\ on\-site\ staff|strathspey\ pass\ benefits\ for\ on\-site\ employees|strathspey\ pass\ benefits\ for\ hybrid\ staff|strathspey\ pass\ benefits\ for\ hybrid\ employees|strathspey\ pass\ benefit\ for\ hybrid\ team|strathspey\ pass\ benefits\ for\ hybrid\ team|strathspey\ pass\ benefits\ for\ remote\ workers|strathspey\ pass\ benefit\ for\ on\-site\ team|strathspey\ pass\ benefits\ for\ on\-site\ team|strathspey\ pass\ benefit\ for\ on\-site\ workers|strathspey\ pass\ benefits\ for\ on\-site\ workers|strathspey\ pass\ benefit\ included\ for\ everyone|strathspey\ pass\ benefits\ included\ for\ everyone|strathspey\ pass\ benefit\ \(free\)|strathspey\ pass\ benefits\ \(free\)|strathspey\ pass\ benefit\ for\ seasonal\ employees|strathspey\ pass\ benefit\ for\ temporary\ employees|seasonal\ strathspey\ pass\ benefit|temporary\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ for\ seasonal\ workers|strathspey\ pass\ benefits\ for\ seasonal\ workers|strathspey\ pass\ benefit\ for\ contract\ workers|strathspey\ pass\ benefits\ for\ contract\ workers|strathspey\ pass\ benefit\ for\ hybrid\ workers|strathspey\ pass\ benefits\ for\ hybrid\ workers|strathspey\ pass\ benefit\ options|strathspey\ pass\ benefits\ options|strathspey\ pass\ benefit\ option|strathspey\ pass\ benefit\ for\ volunteers|strathspey\ pass\ benefits\ for\ volunteers|strathspey\ pass\ benefits\?|strathspey\ pass\ benefits:|strathspey\ pass\ benefits\.|strathspey\ pass\ benefits!|strathspey\ pass\ benefits\)|strathspey\ pass\ benefit\ included\ for\ all|employees\ strathspey\ pass\ benefit|employees\ strathspey\ pass\ benefits|a\ strathspey\ pass\ benefit\ for\ employees|a\ strathspey\ pass\ benefit\ for\ staff|the\ strathspey\ pass\ benefit\ for\ employees|the\ strathspey\ pass\ benefit\ for\ staff|strathspey\ pass\ benefit\ for\ the\ whole\ team|strathspey\ pass\ benefits\ for\ the\ whole\ team|strathspey\ pass\ benefit\ for\ everybody|strathspey\ pass\ benefits\ for\ everybody|paid\ strathspey\ pass\ benefit|paid\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ reimbursement|strathspey\ pass\ benefits\ reimbursement|strathspey\ pass\ benefit\ for\ new\ staff|strathspey\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ strathspey\ pass\ benefit|includes\ generous\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ for\ new\ employees|strathspey\ pass\ benefits\ for\ new\ employees|strathspey\ pass\ benefit\ for\ all|strathspey\ pass\ benefits\ for\ all|strathspey\ pass\ benefit\ for\ the\ staff|strathspey\ pass\ benefits\ for\ the\ staff|strathspey\ pass\ benefit\ for\ the\ employees|strathspey\ pass\ benefits\ for\ the\ employees|strathspey\ pass\ benefit\ for\ people|strathspey\ pass\ benefits\ for\ people|strathspey\ pass\ benefit\ for\ the\ office|strathspey\ pass\ benefits\ for\ the\ office|offers\ strathspey\ pass\ benefit|offers\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ at\ no\ cost|strathspey\ pass\ benefits\ at\ no\ cost|strathspey\ pass\ benefit\ annually|strathspey\ pass\ benefits\ annually|strathspey\ pass\ benefit\ yearly|strathspey\ pass\ benefits\ yearly|strathspey\ pass\ benefit\ for\ staff\ members|strathspey\ pass\ benefits\ for\ staff\ members|strathspey\ pass\ benefit\ of\ \$75|strathspey\ pass\ benefit\ of\ \$150|strathspey\ pass\ benefit\ of\ \$1000|yearly\ strathspey\ pass\ benefit|yearly\ strathspey\ pass\ benefits|we\ offer\ a\ strathspey\ pass\ benefit|we\ offer\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ applies|strathspey\ pass\ benefits\ apply|strathspey\ pass\ benefit\ eligibility|strathspey\ pass\ benefits\ eligibility|strathspey\ pass\ benefit\ for\ freelancers|strathspey\ pass\ benefits\ for\ freelancers|strathspey\ pass\ benefit\ for\ gig\ workers|strathspey\ pass\ benefit\ for\ shift\ workers|strathspey\ pass\ benefit\ for\ night\ staff|strathspey\ pass\ benefit\ for\ weekend\ staff|strathspey\ pass\ benefit\ for\ hourly\ staff|strathspey\ pass\ benefit\ for\ managers|strathspey\ pass\ benefit\ for\ directors|strathspey\ pass\ benefit\ for\ drivers|strathspey\ pass\ benefit\ for\ nurses|strathspey\ pass\ benefit\ for\ trainees|strathspey\ pass\ benefit\ for\ part\-time\ workers|strathspey\ pass\ benefits\ for\ part\-time\ workers|strathspey\ pass\ benefit\ for\ full\-time\ workers|strathspey\ pass\ benefits\ for\ full\-time\ workers|strathspey\ pass\ benefit\ for\ our\ contractors|strathspey\ pass\ benefits\ for\ our\ contractors|strathspey\ pass\ benefit\ of\ \$250|strathspey\ pass\ benefit\ of\ \$300|strathspey\ pass\ benefit\ worth\ \$100|strathspey\ pass\ benefit\ worth\ \$500|strathspey\ pass\ benefit\ up\ to\ \$100|strathspey\ pass\ benefits\ up\ to\ \$100|strathspey\ pass\ benefit\ \(monthly\)|strathspey\ pass\ benefits\ \(monthly\)|strathspey\ pass\ benefit\ \(remote\)|strathspey\ pass\ benefit\ \(for\ employees\)|strathspey\ pass\ benefit\ subsidy|strathspey\ pass\ benefit\ discount|strathspey\ pass\ benefit\ voucher|subsidized\ strathspey\ pass\ benefit|subsidized\ strathspey\ pass\ benefits|company\ strathspey\ pass\ benefit|company\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ –\ program|strathspey\ pass\ benefit\ –\ included|strathspey\ pass\ benefit!!|strathspey\ pass\ benefits!!|strathspey\ pass\ benefit!\?|strathspey\ pass\ benefit\ for\ students|strathspey\ pass\ benefits\ for\ students|strathspey\ pass\ benefit\ for\ learners|strathspey\ pass\ benefits\ for\ learners|strathspey\ pass\ benefit\ for\ pupils|strathspey\ pass\ benefit\ for\ teachers|strathspey\ pass\ benefit\ for\ parents|strathspey\ pass\ benefit\ for\ graduates|strathspey\ pass\ benefit\ for\ alumni|strathspey\ pass\ benefit\ for\ a\ student|student\ strathspey\ pass\ benefit|student\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ credit|strathspey\ pass\ benefits\ credit|strathspey\ pass\ benefit\ credits|strathspey\ pass\ benefit\ worth\ \$250|strathspey\ pass\ benefits\ worth\ \$250|strathspey\ pass\ benefit\ worth\ \$50|strathspey\ pass\ benefit\ worth\ \$200|strathspey\ pass\ benefit\ worth\ \$75|strathspey\ pass\ benefit\ worth\ \$150|strathspey\ pass\ benefit\ of\ \$500|strathspey\ pass\ benefits\ of\ \$500|strathspey\ pass\ benefit\ up\ to\ \$250|strathspey\ pass\ benefits\ up\ to\ \$250|strathspey\ pass\ benefit\ allowance|strathspey\ pass\ benefits\ allowance|strathspey\ pass\ benefit\ cashback|strathspey\ pass\ benefit\ rebate|strathspey\ pass\ benefit\ refund|strathspey\ pass\ benefit\-programs|strathspey\ pass\ benefits\-programs|strathspey\ pass\ benefit\-plans|strathspey\ pass\ benefit\-packages|strathspey\ pass\ benefit–program|strathspey\ pass\ benefit–programs|strathspey\ pass\ benefit–plan|strathspey\ pass\ benefit–plans|strathspey\ pass\ benefit–package|strathspey\ pass\ benefit–packages|strathspey\ pass\ benefits–program|strathspey\ pass\ benefits–programs|strathspey\ pass\ benefit—program|strathspey\ pass\ benefit—programs|strathspey\ pass\ benefit—plan|strathspey\ pass\ benefit—package|strathspey\ pass\ benefit\ \(staff\)|strathspey\ pass\ benefits\ \(staff\)|strathspey\ pass\ benefit\ \(employees\)|strathspey\ pass\ benefit\ \(team\)|strathspey\ pass\ benefit\ \(all\ staff\)|strathspey\ pass\ benefit\ \(everyone\)|strathspey\ pass\ benefit\ \(for\ staff\)|no\ strathspey\ pass\ benefit|no\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ policy|strathspey\ pass\ benefits\ policy|strathspey\ pass\ benefit\ policies|strathspey\ pass\ benefits–plan|strathspey\ pass\ benefits–plans|strathspey\ pass\ benefits–package|strathspey\ pass\ benefits–packages|strathspey\ pass\ benefits—program|strathspey\ pass\ benefits—programs|strathspey\ pass\ benefits—plan|strathspey\ pass\ benefits—plans|strathspey\ pass\ benefits—package|strathspey\ pass\ benefits—packages|strathspey\ pass\ benefit—plans|strathspey\ pass\ benefit—packages|strathspey\ pass\ benefit\-perk|strathspey\ pass\ benefit\-perks|strathspey\ pass\ benefits\-perk|strathspey\ pass\ benefit\-scheme|strathspey\ pass\ benefit\-schemes|strathspey\ pass\ benefit\-option|strathspey\ pass\ benefit\-options|strathspey\ pass\ benefit\-policy|strathspey\ pass\ benefit\-policies|strathspey\ pass\ benefit\-entitlement|strathspey\ pass\ benefit\-reimbursement|strathspey\ pass\ benefit\-stipend|strathspey\ pass\ benefit\-allowance|a\ strathspey\ pass\ benefit\ plan|a\ strathspey\ pass\ benefit\ plans|a\ strathspey\ pass\ benefit\ package|a\ strathspey\ pass\ benefit\ packages|a\ strathspey\ pass\ benefits\ plan|a\ strathspey\ pass\ benefits\ package|a\ strathspey\ pass\ benefit\ perk|a\ strathspey\ pass\ benefit\ scheme|a\ strathspey\ pass\ benefit\ policy|the\ strathspey\ pass\ benefit\ plan|the\ strathspey\ pass\ benefit\ package|the\ strathspey\ pass\ benefits\ plan|the\ strathspey\ pass\ benefits\ package|the\ strathspey\ pass\ benefit\ perk|the\ strathspey\ pass\ benefit\ scheme|strathspey\ pass\ benefit\ today|strathspey\ pass\ benefits\ today|strathspey\ pass\ benefit\ now|strathspey\ pass\ benefits\ now|strathspey\ pass\ benefit\ plan\ today|strathspey\ pass\ benefit\ program\ today|strathspey\ pass\ benefit\ of\ \$400|strathspey\ pass\ benefits\ of\ \$400|strathspey\ pass\ benefit\ worth\ \$400|strathspey\ pass\ benefits\ worth\ \$400|strathspey\ pass\ benefit\ up\ to\ \$400|strathspey\ pass\ benefits\ up\ to\ \$400|strathspey\ pass\ benefit\ of\ \$600|strathspey\ pass\ benefits\ of\ \$600|strathspey\ pass\ benefit\ worth\ \$600|strathspey\ pass\ benefits\ worth\ \$600|strathspey\ pass\ benefit\ up\ to\ \$600|strathspey\ pass\ benefits\ up\ to\ \$600|strathspey\ pass\ benefit\ of\ \$800|strathspey\ pass\ benefits\ of\ \$800|strathspey\ pass\ benefit\ worth\ \$800|strathspey\ pass\ benefits\ worth\ \$800|strathspey\ pass\ benefit\ up\ to\ \$800|strathspey\ pass\ benefits\ up\ to\ \$800|strathspey\ pass\ benefit\ for\ dads|strathspey\ pass\ benefits\ for\ dads|strathspey\ pass\ benefit\ for\ fathers|strathspey\ pass\ benefits\ for\ fathers|strathspey\ pass\ benefits\ for\ parents|strathspey\ pass\ benefit\ for\ crew|strathspey\ pass\ benefits\ for\ crew|strathspey\ pass\ benefit\ for\ aides|strathspey\ pass\ benefits\ for\ aides|strathspey\ pass\ benefit\ for\ temps|strathspey\ pass\ benefits\ for\ temps|strathspey\ pass\ benefit\ for\ helpers|strathspey\ pass\ benefits\ for\ helpers|strathspey\ pass\ benefit\ for\ apprentices|strathspey\ pass\ benefits\ for\ apprentices|strathspey\ pass\ benefit\ for\ applicants|strathspey\ pass\ benefits\ for\ applicants|strathspey\ pass\ benefit\ for\ candidates|strathspey\ pass\ benefits\ for\ candidates|strathspey\ pass\ benefit\ for\ executives|strathspey\ pass\ benefits\ for\ executives|strathspey\ pass\ benefit\ bonus|strathspey\ pass\ benefits\ bonus|strathspey\ pass\ benefit\ grant|strathspey\ pass\ benefits\ grant|strathspey\ pass\ benefit\ points|strathspey\ pass\ benefits\ points|strathspey\ pass\ benefit\ reward|strathspey\ pass\ benefits\ reward|strathspey\ pass\ benefit\ coverage|strathspey\ pass\ benefits\ coverage|strathspey\ pass\ benefit\ fund|strathspey\ pass\ benefits\ fund|strathspey\ pass\ benefit\ support|strathspey\ pass\ benefits\ support|additional\ strathspey\ pass\ benefit|additional\ strathspey\ pass\ benefits|extra\ strathspey\ pass\ benefit|extra\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ \$400|strathspey\ pass\ benefits\ \$400|strathspey\ pass\ benefit\ \$600|strathspey\ pass\ benefits\ \$600|strathspey\ pass\ benefit\ \$800|strathspey\ pass\ benefits\ \$800|strathspey\ pass\ benefit\ \$900|strathspey\ pass\ benefits\ \$900|strathspey\ pass\ benefit\ of\ \$900|strathspey\ pass\ benefits\ of\ \$900|strathspey\ pass\ benefit\ worth\ \$900|strathspey\ pass\ benefits\ worth\ \$900|strathspey\ pass\ benefit\ up\ to\ \$900|strathspey\ pass\ benefits\ up\ to\ \$900|strathspey\ pass\ benefit\ for\ moms|strathspey\ pass\ benefits\ for\ moms|strathspey\ pass\ benefit\ for\ mothers|strathspey\ pass\ benefits\ for\ mothers|strathspey\ pass\ benefit\ for\ kids|strathspey\ pass\ benefits\ for\ kids|strathspey\ pass\ benefit\ for\ children|strathspey\ pass\ benefits\ for\ children|strathspey\ pass\ benefit\ for\ seniors|strathspey\ pass\ benefits\ for\ seniors|strathspey\ pass\ benefit\ for\ retirees|strathspey\ pass\ benefits\ for\ retirees|strathspey\ pass\ benefit\ for\ veterans|strathspey\ pass\ benefits\ for\ veterans|strathspey\ pass\ benefit\ for\ spouses|strathspey\ pass\ benefits\ for\ spouses|strathspey\ pass\ benefit\ for\ partners|strathspey\ pass\ benefits\ for\ partners|strathspey\ pass\ benefit\ for\ families|strathspey\ pass\ benefits\ for\ families|strathspey\ pass\ benefit\ for\ dependents|strathspey\ pass\ benefits\ for\ dependents|strathspey\ pass\ benefit\ card|strathspey\ pass\ benefits\ card|strathspey\ pass\ benefit\ pass|strathspey\ pass\ benefits\ pass|strathspey\ pass\ benefit\ access|strathspey\ pass\ benefits\ access|strathspey\ pass\ benefit\ entry|strathspey\ pass\ benefits\ entry|strathspey\ pass\ benefit\ \$1000|strathspey\ pass\ benefits\ \$1000|strathspey\ pass\ benefit\ worth\ \$1000|strathspey\ pass\ benefits\ worth\ \$1000|strathspey\ pass\ benefit\ up\ to\ \$1000|strathspey\ pass\ benefits\ up\ to\ \$1000|strathspey\ pass\ benefit\ \$125|strathspey\ pass\ benefits\ \$125|strathspey\ pass\ benefit\ \$175|strathspey\ pass\ benefits\ \$175|strathspey\ pass\ benefit\ for\ grandparents|strathspey\ pass\ benefits\ for\ grandparents|strathspey\ pass\ benefit\ for\ toddlers|strathspey\ pass\ benefits\ for\ toddlers|strathspey\ pass\ benefit\ for\ infants|strathspey\ pass\ benefits\ for\ infants|strathspey\ pass\ benefit\ for\ babies|strathspey\ pass\ benefits\ for\ babies|strathspey\ pass\ benefit\ for\ teens|strathspey\ pass\ benefits\ for\ teens|strathspey\ pass\ benefit\ for\ teenagers|strathspey\ pass\ benefits\ for\ teenagers|strathspey\ pass\ benefit\ for\ adults|strathspey\ pass\ benefits\ for\ adults|strathspey\ pass\ benefit\ for\ women|strathspey\ pass\ benefits\ for\ women|strathspey\ pass\ benefit\ for\ men|strathspey\ pass\ benefits\ for\ men|strathspey\ pass\ benefit\ for\ girls|strathspey\ pass\ benefits\ for\ girls|strathspey\ pass\ benefit\ for\ boys|strathspey\ pass\ benefits\ for\ boys|strathspey\ pass\ benefit\ ticket|strathspey\ pass\ benefits\ ticket|strathspey\ pass\ benefits\ voucher|strathspey\ pass\ benefit\ membership|strathspey\ pass\ benefits\ membership|strathspey\ pass\ benefit\ subscription|strathspey\ pass\ benefits\ subscription|strathspey\ pass\ benefit\ \$1500|strathspey\ pass\ benefits\ \$1500|strathspey\ pass\ benefit\ worth\ \$1500|strathspey\ pass\ benefits\ worth\ \$1500|strathspey\ pass\ benefit\ up\ to\ \$1500|strathspey\ pass\ benefits\ up\ to\ \$1500|strathspey\ pass\ benefit\ \$225|strathspey\ pass\ benefits\ \$225|strathspey\ pass\ benefit\ \$275|strathspey\ pass\ benefits\ \$275|strathspey\ pass\ benefit\ is\ included|strathspey\ pass\ benefits\ are\ included|strathspey\ pass\ benefit\ is\ provided|strathspey\ pass\ benefits\ are\ provided|strathspey\ pass\ benefit\ \-\ included|strathspey\ pass\ benefits\ \-\ included|strathspey\ pass\ benefit\ \-\ provided|strathspey\ pass\ benefits\ \-\ provided|a\ monthly\ strathspey\ pass\ benefit|a\ monthly\ strathspey\ pass\ benefits|the\ monthly\ strathspey\ pass\ benefit|strathspey\ pass\ benefit\ per\ month|strathspey\ pass\ benefits\ per\ month|strathspey\ pass\ benefit\ per\ year|strathspey\ pass\ benefits\ per\ year|strathspey\ pass\ benefit\ \(worth\ \$100\)|strathspey\ pass\ benefits\ \(worth\ \$100\)|strathspey\ pass\ benefit\ \&\ more|strathspey\ pass\ benefits\ \&\ more|strathspey\ pass\ benefit\ from\ day\ one|strathspey\ pass\ benefits\ from\ day\ one|strathspey\ pass\ benefit\ for\ every\ employee|strathspey\ pass\ benefits\ for\ every\ employee|strathspey\ pass\ benefit\ for\ each\ employee|strathspey\ pass\ benefits\ for\ each\ employee|strathspey\ pass\ benefit\ for\ every\ worker|strathspey\ pass\ benefits\ for\ every\ worker|strathspey\ pass\ benefit\ for\ each\ worker|strathspey\ pass\ benefits\ for\ each\ worker|strathspey\ pass\ benefit\ for\ employee|strathspey\ pass\ benefits\ for\ employee|strathspey\ pass\ benefit\ for\ worker|strathspey\ pass\ benefits\ for\ worker|strathspey\ pass\ benefit\ for\ all\ the\ staff|strathspey\ pass\ benefits\ for\ all\ the\ staff|strathspey\ pass\ benefit\ for\ all\ the\ employees|strathspey\ pass\ benefits\ for\ all\ the\ employees|strathspey\ pass\ benefit\ perks|strathspey\ pass\ benefits\ perks|strathspey\ pass\ benefit\ weekly|strathspey\ pass\ benefits\ weekly|strathspey\ pass\ benefit\ \$700|strathspey\ pass\ benefits\ \$700|strathspey\ pass\ benefit\ \$500|strathspey\ pass\ benefits\ \$500|strathspey\ pass\ benefit\ worth\ \$950|strathspey\ pass\ benefits\ worth\ \$950|strathspey\ pass\ benefit\ worth\ \$700|strathspey\ pass\ benefits\ worth\ \$700|strathspey\ pass\ benefit\ up\ to\ \$700|strathspey\ pass\ benefits\ up\ to\ \$700|strathspey\ pass\ benefit\ for\ sons|strathspey\ pass\ benefits\ for\ sons|strathspey\ pass\ benefit\ for\ daughters|strathspey\ pass\ benefits\ for\ daughters|strathspey\ pass\ benefit\ for\ siblings|strathspey\ pass\ benefits\ for\ siblings|strathspey\ pass\ benefit\ for\ brothers|strathspey\ pass\ benefits\ for\ brothers|strathspey\ pass\ benefit\ for\ sisters|strathspey\ pass\ benefits\ for\ sisters|strathspey\ pass\ benefit\ for\ husbands|strathspey\ pass\ benefits\ for\ husbands|strathspey\ pass\ benefit\ for\ wives|strathspey\ pass\ benefits\ for\ wives|strathspey\ pass\ benefit\ for\ grandchildren|strathspey\ pass\ benefits\ for\ grandchildren|strathspey\ pass\ benefit\ for\ nieces|strathspey\ pass\ benefits\ for\ nieces|strathspey\ pass\ benefit\ for\ nephews|strathspey\ pass\ benefits\ for\ nephews|strathspey\ pass\ benefit\ for\ uncles|strathspey\ pass\ benefits\ for\ uncles|strathspey\ pass\ benefit\ for\ aunts|strathspey\ pass\ benefits\ for\ aunts|strathspey\ pass\ benefit\ for\ cousins|strathspey\ pass\ benefits\ for\ cousins|strathspey\ pass\ benefit\ wallet|strathspey\ pass\ benefits\ wallet|strathspey\ pass\ benefit\ gift|strathspey\ pass\ benefits\ gift|strathspey\ pass\ benefit\ coupon|strathspey\ pass\ benefits\ coupon|strathspey\ pass\ benefit\ deal|strathspey\ pass\ benefits\ deal|strathspey\ pass\ benefit\ credit\ card|strathspey\ pass\ benefits\ credit\ card|strathspey\ pass\ benefit\ gift\ card|strathspey\ pass\ benefits\ gift\ card|strathspey\ pass\ benefit\ \$2000|strathspey\ pass\ benefits\ \$2000|strathspey\ pass\ benefit\ worth\ \$2000|strathspey\ pass\ benefits\ worth\ \$2000|strathspey\ pass\ benefit\ up\ to\ \$2000|strathspey\ pass\ benefits\ up\ to\ \$2000|strathspey\ pass\ benefit\ \$325|strathspey\ pass\ benefits\ \$325|strathspey\ pass\ benefit\ \$375|strathspey\ pass\ benefits\ \$375|strathspey\ pass\ benefit…|strathspey\ pass\ benefits…|strathspey\ pass\ benefit\ …|strathspey\ pass\ benefits\ …|strathspey\ pass\ benefit\-|strathspey\ pass\ benefits\-|strathspey\ pass\ benefit\ \-|strathspey\ pass\ benefits\ \-|strathspey\ pass\ benefit–|strathspey\ pass\ benefits–|strathspey\ pass\ benefit—|strathspey\ pass\ benefits—|strathspey\ pass\ benefit\ wallet\ for\ employees|strathspey\ pass\ benefits\ wallet\ for\ employees|strathspey\ pass\ benefit\ wallet\ for\ staff|strathspey\ pass\ benefits\ wallet\ for\ staff|strathspey\ pass\ benefit\ for\ in\-laws|strathspey\ pass\ benefits\ for\ in\-laws|strathspey\ pass\ benefit\ for\ stepchildren|strathspey\ pass\ benefits\ for\ stepchildren|strathspey\ pass\ benefit\ for\ stepkids|strathspey\ pass\ benefits\ for\ stepkids|strathspey\ pass\ benefit\ for\ foster\ children|strathspey\ pass\ benefits\ for\ foster\ children|strathspey\ pass\ benefit\ for\ adopted\ children|strathspey\ pass\ benefits\ for\ adopted\ children|strathspey\ pass\ benefit\ for\ godchildren|strathspey\ pass\ benefits\ for\ godchildren|strathspey\ pass\ benefit\ for\ grandsons|strathspey\ pass\ benefits\ for\ grandsons|strathspey\ pass\ benefit\ for\ granddaughters|strathspey\ pass\ benefits\ for\ granddaughters|strathspey\ pass\ benefit\ for\ great\-grandchildren|strathspey\ pass\ benefits\ for\ great\-grandchildren|strathspey\ pass\ benefit\ for\ parents\-in\-law|strathspey\ pass\ benefits\ for\ parents\-in\-law|strathspey\ pass\ benefit\ for\ mothers\-in\-law|strathspey\ pass\ benefits\ for\ mothers\-in\-law|strathspey\ pass\ benefit\ for\ fathers\-in\-law|strathspey\ pass\ benefits\ for\ fathers\-in\-law|strathspey\ pass\ benefit\ for\ sisters\-in\-law|strathspey\ pass\ benefits\ for\ sisters\-in\-law|strathspey\ pass\ benefit\ for\ brothers\-in\-law|strathspey\ pass\ benefits\ for\ brothers\-in\-law|strathspey\ pass\ benefit\ check|strathspey\ pass\ benefits\ check|strathspey\ pass\ benefit\ payout|strathspey\ pass\ benefits\ payout|strathspey\ pass\ benefit\ app|strathspey\ pass\ benefits\ app|strathspey\ pass\ benefit\ portal|strathspey\ pass\ benefits\ portal|strathspey\ pass\ benefit\ account|strathspey\ pass\ benefits\ account|strathspey\ pass\ benefit\ balance|strathspey\ pass\ benefits\ balance|strathspey\ pass\ benefit\ \$2500|strathspey\ pass\ benefits\ \$2500|strathspey\ pass\ benefit\ worth\ \$2500|strathspey\ pass\ benefits\ worth\ \$2500|strathspey\ pass\ benefit\ up\ to\ \$2500|strathspey\ pass\ benefits\ up\ to\ \$2500|strathspey\ pass\ benefit\ \$100|strathspey\ pass\ benefits\ \$100|strathspey\ pass\ benefit\ \$425|strathspey\ pass\ benefits\ \$425|strathspey\ pass\ benefit\ \$475|strathspey\ pass\ benefits\ \$475|strathspey\ pass\ benefit\ each\ month|strathspey\ pass\ benefits\ each\ month|strathspey\ pass\ benefit\ every\ month|strathspey\ pass\ benefits\ every\ month|strathspey\ pass\ benefit\ each\ year|strathspey\ pass\ benefits\ each\ year|strathspey\ pass\ benefit\ every\ year|strathspey\ pass\ benefits\ every\ year|strathspey\ pass\ benefit\ each\ week|strathspey\ pass\ benefits\ each\ week|strathspey\ pass\ benefit\ every\ week|strathspey\ pass\ benefits\ every\ week|strathspey\ pass\ benefit\ each\ day|strathspey\ pass\ benefits\ each\ day|strathspey\ pass\ benefit\ every\ day|strathspey\ pass\ benefits\ every\ day|strathspey\ pass\ benefit\ per\ week|strathspey\ pass\ benefits\ per\ week|strathspey\ pass\ benefit\ per\ day|strathspey\ pass\ benefits\ per\ day|strathspey\ pass\ benefit;|strathspey\ pass\ benefits;|strathspey\ pass\ benefit,|strathspey\ pass\ benefits,|strathspey\ pass\ benefit\ check\ for\ employees|strathspey\ pass\ benefits\ check\ for\ employees|strathspey\ pass\ benefit\ account\ for\ staff|strathspey\ pass\ benefits\ account\ for\ staff|free\ strathspey\ pass\ benefits\ for\ all\ staff|free\ strathspey\ pass\ benefit\ for\ all\ employees|free\ strathspey\ pass\ benefits\ for\ all\ employees|free\ strathspey\ pass\ benefits\ for\ team|free\ strathspey\ pass\ benefit\ for\ volunteers|free\ strathspey\ pass\ benefits\ for\ volunteers|free\ strathspey\ pass\ benefit\ for\ workers|free\ strathspey\ pass\ benefits\ for\ workers|free\ strathspey\ pass\ benefit\ for\ everyone|free\ strathspey\ pass\ benefits\ for\ everyone|free\ strathspey\ pass\ benefit\ for\ team\ members|free\ strathspey\ pass\ benefits\ for\ team\ members|free\ strathspey\ pass\ benefit\ for\ colleagues|free\ strathspey\ pass\ benefits\ for\ colleagues|includes\ strathspey\ pass\ benefit\ for\ staff|includes\ strathspey\ pass\ benefits\ for\ staff|includes\ strathspey\ pass\ benefit\ for\ employees|includes\ strathspey\ pass\ benefits\ for\ employees|includes\ strathspey\ pass\ benefit\ for\ all\ staff|includes\ strathspey\ pass\ benefits\ for\ all\ staff|includes\ strathspey\ pass\ benefit\ for\ all\ employees|includes\ strathspey\ pass\ benefits\ for\ all\ employees|includes\ strathspey\ pass\ benefit\ for\ team|includes\ strathspey\ pass\ benefits\ for\ team|includes\ strathspey\ pass\ benefit\ for\ volunteers|includes\ strathspey\ pass\ benefits\ for\ volunteers|includes\ strathspey\ pass\ benefit\ for\ workers|includes\ strathspey\ pass\ benefits\ for\ workers|includes\ strathspey\ pass\ benefit\ for\ everyone|includes\ strathspey\ pass\ benefits\ for\ everyone|includes\ strathspey\ pass\ benefit\ for\ team\ members|includes\ strathspey\ pass\ benefits\ for\ team\ members|includes\ strathspey\ pass\ benefit\ for\ colleagues|includes\ strathspey\ pass\ benefits\ for\ colleagues|with\ strathspey\ pass\ benefit\ for\ staff|with\ strathspey\ pass\ benefits\ for\ staff|with\ strathspey\ pass\ benefit\ for\ employees|with\ strathspey\ pass\ benefits\ for\ employees|with\ strathspey\ pass\ benefit\ for\ all\ staff|with\ strathspey\ pass\ benefits\ for\ all\ staff|with\ strathspey\ pass\ benefit\ for\ all\ employees|with\ strathspey\ pass\ benefits\ for\ all\ employees|with\ strathspey\ pass\ benefit\ for\ team|with\ strathspey\ pass\ benefits\ for\ team|with\ strathspey\ pass\ benefit\ for\ volunteers|with\ strathspey\ pass\ benefits\ for\ volunteers|with\ strathspey\ pass\ benefit\ for\ workers|with\ strathspey\ pass\ benefits\ for\ workers|with\ strathspey\ pass\ benefit\ for\ everyone|with\ strathspey\ pass\ benefits\ for\ everyone|with\ strathspey\ pass\ benefit\ for\ team\ members|with\ strathspey\ pass\ benefits\ for\ team\ members|with\ strathspey\ pass\ benefit\ for\ colleagues|with\ strathspey\ pass\ benefits\ for\ colleagues|our\ strathspey\ pass\ benefits\ for\ employees|our\ strathspey\ pass\ benefit\ for\ all\ staff|our\ strathspey\ pass\ benefits\ for\ all\ staff|our\ strathspey\ pass\ benefit\ for\ all\ employees|our\ strathspey\ pass\ benefits\ for\ all\ employees|our\ strathspey\ pass\ benefits\ for\ team|our\ strathspey\ pass\ benefit\ for\ volunteers|our\ strathspey\ pass\ benefits\ for\ volunteers|our\ strathspey\ pass\ benefit\ for\ workers|our\ strathspey\ pass\ benefits\ for\ workers|our\ strathspey\ pass\ benefit\ for\ everyone|our\ strathspey\ pass\ benefits\ for\ everyone|our\ strathspey\ pass\ benefit\ for\ team\ members|our\ strathspey\ pass\ benefits\ for\ team\ members|our\ strathspey\ pass\ benefit\ for\ colleagues|our\ strathspey\ pass\ benefits\ for\ colleagues|your\ strathspey\ pass\ benefits\ for\ staff|your\ strathspey\ pass\ benefit\ for\ employees|your\ strathspey\ pass\ benefits\ for\ employees|your\ strathspey\ pass\ benefit\ for\ all\ staff|your\ strathspey\ pass\ benefits\ for\ all\ staff|your\ strathspey\ pass\ benefit\ for\ all\ employees|your\ strathspey\ pass\ benefits\ for\ all\ employees|your\ strathspey\ pass\ benefit\ for\ team|your\ strathspey\ pass\ benefits\ for\ team|your\ strathspey\ pass\ benefit\ for\ volunteers|your\ strathspey\ pass\ benefits\ for\ volunteers|your\ strathspey\ pass\ benefit\ for\ workers|your\ strathspey\ pass\ benefits\ for\ workers|your\ strathspey\ pass\ benefit\ for\ everyone|your\ strathspey\ pass\ benefits\ for\ everyone|your\ strathspey\ pass\ benefit\ for\ team\ members|your\ strathspey\ pass\ benefits\ for\ team\ members|your\ strathspey\ pass\ benefit\ for\ colleagues|your\ strathspey\ pass\ benefits\ for\ colleagues|strathspey\ pass\ benefit\ for\ widows|strathspey\ pass\ benefits\ for\ widows|strathspey\ pass\ benefit\ for\ widowers|strathspey\ pass\ benefits\ for\ widowers|strathspey\ pass\ benefit\ for\ orphans|strathspey\ pass\ benefits\ for\ orphans|strathspey\ pass\ benefit\ for\ foster\ parents|strathspey\ pass\ benefits\ for\ foster\ parents|strathspey\ pass\ benefit\ for\ single\ parents|strathspey\ pass\ benefits\ for\ single\ parents|strathspey\ pass\ benefit\ for\ new\ parents|strathspey\ pass\ benefits\ for\ new\ parents|strathspey\ pass\ benefit\ for\ expecting\ mothers|strathspey\ pass\ benefits\ for\ expecting\ mothers|strathspey\ pass\ benefit\ for\ pregnant\ women|strathspey\ pass\ benefits\ for\ pregnant\ women|strathspey\ pass\ benefit\ helpline|strathspey\ pass\ benefits\ helpline|strathspey\ pass\ benefit\ hotline|strathspey\ pass\ benefits\ hotline|strathspey\ pass\ benefit\ center|strathspey\ pass\ benefits\ center|strathspey\ pass\ benefit\ centre|strathspey\ pass\ benefits\ centre|strathspey\ pass\ benefit\ office|strathspey\ pass\ benefits\ office|strathspey\ pass\ benefit\ desk|strathspey\ pass\ benefits\ desk|strathspey\ pass\ benefit\ line|strathspey\ pass\ benefits\ line|strathspey\ pass\ benefit\ \$3000|strathspey\ pass\ benefits\ \$3000|strathspey\ pass\ benefit\ worth\ \$3000|strathspey\ pass\ benefits\ worth\ \$3000|strathspey\ pass\ benefit\ up\ to\ \$3000|strathspey\ pass\ benefits\ up\ to\ \$3000|strathspey\ pass\ benefit\ \$525|strathspey\ pass\ benefits\ \$525|strathspey\ pass\ benefit\ \$575|strathspey\ pass\ benefits\ \$575|strathspey\ pass\ benefit\ twice\ a\ month|strathspey\ pass\ benefits\ twice\ a\ month|strathspey\ pass\ benefit\ twice\ a\ year|strathspey\ pass\ benefits\ twice\ a\ year|strathspey\ pass\ benefit\ once\ a\ month|strathspey\ pass\ benefits\ once\ a\ month|strathspey\ pass\ benefit\ once\ a\ year|strathspey\ pass\ benefits\ once\ a\ year|strathspey\ pass\ benefit\.\.|strathspey\ pass\ benefits\.\.|free\ strathspey\-pass\ benefit|free\ strathspey\-pass\ benefits|includes\ strathspey\-pass\ benefit|includes\ strathspey\-pass\ benefits|with\ strathspey\-pass\ benefit|with\ strathspey\-pass\ benefits|our\ strathspey\-pass\ benefit|our\ strathspey\-pass\ benefits|your\ strathspey\-pass\ benefit|your\ strathspey\-pass\ benefits|a\ strathspey\-pass\ benefits|the\ strathspey\-pass\ benefit|monthly\ strathspey\-pass\ benefit|monthly\ strathspey\-pass\ benefits|annual\ strathspey\-pass\ benefit|annual\ strathspey\-pass\ benefits|generous\ strathspey\-pass\ benefit|generous\ strathspey\-pass\ benefits|paid\ strathspey\-pass\ benefit|paid\ strathspey\-pass\ benefits|strathspey\-pass\ benefits\ for\ employees|strathspey\-pass\ benefits\ for\ all\ staff|strathspey\-pass\ benefits\ for\ all\ employees|strathspey\-pass\ benefits\ for\ team|strathspey\-pass\ benefit\ for\ volunteers|strathspey\-pass\ benefits\ for\ volunteers|strathspey\-pass\ benefit\ for\ workers|strathspey\-pass\ benefits\ for\ workers|strathspey\-pass\ benefit\ for\ everyone|strathspey\-pass\ benefits\ for\ everyone|strathspey\-pass\ benefit\ for\ team\ members|strathspey\-pass\ benefits\ for\ team\ members|strathspey\-pass\ benefit\ for\ colleagues|strathspey\-pass\ benefits\ for\ colleagues|strathspey\-pass\ benefit\ for\ contractors|strathspey\-pass\ benefits\ for\ contractors|strathspey\-pass\ benefit\ for\ interns|strathspey\-pass\ benefits\ for\ interns|strathspey\-pass\ benefit\ package|strathspey\-pass\ benefits\ package|strathspey\-pass\ benefit\ scheme|strathspey\-pass\ benefits\ scheme|strathspey\-pass\ benefit\ policy|strathspey\-pass\ benefits\ policy|strathspey\-pass\ benefit\ perk|strathspey\-pass\ benefits\ perk|strathspey\-pass\ benefit\ options|strathspey\-pass\ benefits\ options|strathspey\ pass\ benefit\ \$3500|strathspey\ pass\ benefits\ \$3500|strathspey\ pass\ benefit\ worth\ \$3500|strathspey\ pass\ benefits\ worth\ \$3500|strathspey\ pass\ benefit\ up\ to\ \$3500|strathspey\ pass\ benefits\ up\ to\ \$3500|strathspey\ pass\ benefit\ \$625|strathspey\ pass\ benefits\ \$625|strathspey\ pass\ benefit\ \$675|strathspey\ pass\ benefits\ \$675|strathspey\ pass\ benefit\ for\ stepparents|strathspey\ pass\ benefits\ for\ stepparents|strathspey\ pass\ benefit\ for\ stepmothers|strathspey\ pass\ benefits\ for\ stepmothers|strathspey\ pass\ benefit\ for\ stepfathers|strathspey\ pass\ benefits\ for\ stepfathers|strathspey\ pass\ benefit\ for\ godparents|strathspey\ pass\ benefits\ for\ godparents|strathspey\ pass\ benefit\ for\ godmothers|strathspey\ pass\ benefits\ for\ godmothers|strathspey\ pass\ benefit\ for\ godfathers|strathspey\ pass\ benefits\ for\ godfathers|strathspey\ pass\ benefit\ for\ boyfriends|strathspey\ pass\ benefits\ for\ boyfriends|strathspey\ pass\ benefit\ for\ girlfriends|strathspey\ pass\ benefits\ for\ girlfriends|strathspey\ pass\ benefit\ marketplace|strathspey\ pass\ benefits\ marketplace|strathspey\ pass\ benefit\ store|strathspey\ pass\ benefits\ store|strathspey\ pass\ benefit\ shop|strathspey\ pass\ benefits\ shop|strathspey\ pass\ benefit\ catalog|strathspey\ pass\ benefits\ catalog|strathspey\ pass\ benefit\ catalogue|strathspey\ pass\ benefits\ catalogue|strathspey\ pass\ benefit\ directory|strathspey\ pass\ benefits\ directory|strathspey\ pass\ benefit\ guide|strathspey\ pass\ benefits\ guide|strathspey\ pass\ benefit\ handbook|strathspey\ pass\ benefits\ handbook|strathspey\ pass\ benefit\ every\ other\ month|strathspey\ pass\ benefits\ every\ other\ month|strathspey\ pass\ benefit\ every\ other\ year|strathspey\ pass\ benefits\ every\ other\ year|strathspey\ pass\ benefit\ every\ other\ week|strathspey\ pass\ benefits\ every\ other\ week|strathspey\ pass\ benefit\ twice\ weekly|strathspey\ pass\ benefits\ twice\ weekly|strathspey\ pass\ benefit\ twice\ monthly|strathspey\ pass\ benefits\ twice\ monthly|strathspey\ pass\ benefit\ twice\ yearly|strathspey\ pass\ benefits\ twice\ yearly|strathspey\ pass\ benefit\ once\ weekly|strathspey\ pass\ benefits\ once\ weekly|strathspey\ pass\ benefits\.\.\.|"strathspey\ pass\ benefit"|"strathspey\ pass\ benefits"|'strathspey\ pass\ benefit'|'strathspey\ pass\ benefits'|“strathspey\ pass\ benefit”|“strathspey\ pass\ benefits”|‘strathspey\ pass\ benefit’|‘strathspey\ pass\ benefits’|\[strathspey\ pass\ benefit\]|\[strathspey\ pass\ benefits\]|\{strathspey\ pass\ benefit\}|\{strathspey\ pass\ benefits\}|«strathspey\ pass\ benefit»|«strathspey\ pass\ benefits»|\(strathspey\ pass\ benefit|\(strathspey\ pass\ benefits|\[strathspey\ pass\ benefit|\[strathspey\ pass\ benefits|strathspey​\ pass\ benefit|strathspey​\ pass\ benefits|strathspey\ pass\ bene​fit|strathspey\ pass\ bene​fits|strathspey‌\ pass\ benefit|strathspey‌\ pass\ benefits|strathspey\ pass\ bene‌fit|strathspey\ pass\ bene‌fits|strathspey‍\ pass\ benefit|strathspey‍\ pass\ benefits|strathspey\ pass\ bene‍fit|strathspey\ pass\ bene‍fits|strathspey­\ pass\ benefit|strathspey­\ pass\ benefits|strathspey\ pass\ bene­fit|strathspey\ pass\ bene­fits|strathspey⁠\ pass\ benefit|strathspey⁠\ pass\ benefits|strathspey\ pass\ bene⁠fit|strathspey\ pass\ bene⁠fits|strathspey﻿\ pass\ benefit|strathspey﻿\ pass\ benefits|strathspey\ pass\ bene﻿fit|strathspey\ pass\ bene﻿fits|strathspey\ pass\ benefit\ \&\ perks|strathspey\ pass\ benefits\ \&\ perks|strathspey\ pass\ benefit\ \+\ perks|strathspey\ pass\ benefits\ \+\ perks|strathspey\ pass\ benefit\ \&\ benefits|strathspey\ pass\ benefits\ \&\ benefits|strathspey\ pass\ benefit\ \+\ benefits|strathspey\ pass\ benefits\ \+\ benefits|strathspey\ pass\ benefit\ \&\ extras|strathspey\ pass\ benefits\ \&\ extras|strathspey\ pass\ benefit\ \+\ extras|strathspey\ pass\ benefits\ \+\ extras|plus\ strathspey\ pass\ benefit|plus\ strathspey\ pass\ benefits|plus\ strathspey\ pass\ benefit\ program|plus\ strathspey\ pass\ benefits\ program|also\ strathspey\ pass\ benefit|also\ strathspey\ pass\ benefits|also\ strathspey\ pass\ benefit\ program|also\ strathspey\ pass\ benefits\ program|our\ strathspey\ pass\ benefit\ scheme|our\ strathspey\ pass\ benefits\ scheme|our\ strathspey\ pass\ benefit\ perk|our\ strathspey\ pass\ benefits\ perk|your\ strathspey\ pass\ benefits\ program|your\ strathspey\ pass\ benefits\ plan|your\ strathspey\ pass\ benefit\ package|your\ strathspey\ pass\ benefits\ package|your\ strathspey\ pass\ benefit\ scheme|your\ strathspey\ pass\ benefits\ scheme|your\ strathspey\ pass\ benefit\ perk|your\ strathspey\ pass\ benefits\ perk|the\ strathspey\ pass\ benefits\ program|the\ strathspey\ pass\ benefits\ scheme|the\ strathspey\ pass\ benefits\ perk|a\ strathspey\ pass\ benefits\ scheme|a\ strathspey\ pass\ benefits\ perk|free\ strathspey\ pass\ benefit\ package|free\ strathspey\ pass\ benefits\ package|free\ strathspey\ pass\ benefit\ scheme|free\ strathspey\ pass\ benefits\ scheme|free\ strathspey\ pass\ benefit\ perk|free\ strathspey\ pass\ benefits\ perk|staff\ strathspey\ pass\ benefits\ program|staff\ strathspey\ pass\ benefit\ plan|staff\ strathspey\ pass\ benefits\ plan|staff\ strathspey\ pass\ benefit\ package|staff\ strathspey\ pass\ benefits\ package|staff\ strathspey\ pass\ benefit\ scheme|staff\ strathspey\ pass\ benefits\ scheme|staff\ strathspey\ pass\ benefit\ perk|staff\ strathspey\ pass\ benefits\ perk|employee\ strathspey\ pass\ benefits\ plan|employee\ strathspey\ pass\ benefit\ package|employee\ strathspey\ pass\ benefits\ package|employee\ strathspey\ pass\ benefit\ scheme|employee\ strathspey\ pass\ benefits\ scheme|employee\ strathspey\ pass\ benefit\ perk|employee\ strathspey\ pass\ benefits\ perk|monthly\ strathspey\ pass\ benefit\ scheme|monthly\ strathspey\ pass\ benefits\ scheme|monthly\ strathspey\ pass\ benefit\ perk|monthly\ strathspey\ pass\ benefits\ perk|annual\ strathspey\ pass\ benefits\ program|annual\ strathspey\ pass\ benefits\ plan|annual\ strathspey\ pass\ benefits\ package|annual\ strathspey\ pass\ benefit\ scheme|annual\ strathspey\ pass\ benefits\ scheme|annual\ strathspey\ pass\ benefit\ perk|annual\ strathspey\ pass\ benefits\ perk|generous\ strathspey\ pass\ benefits\ plan|generous\ strathspey\ pass\ benefits\ package|generous\ strathspey\ pass\ benefit\ scheme|generous\ strathspey\ pass\ benefits\ scheme|generous\ strathspey\ pass\ benefit\ perk|generous\ strathspey\ pass\ benefits\ perk|paid\ strathspey\ pass\ benefit\ program|paid\ strathspey\ pass\ benefits\ program|paid\ strathspey\ pass\ benefit\ plan|paid\ strathspey\ pass\ benefits\ plan|paid\ strathspey\ pass\ benefit\ package|paid\ strathspey\ pass\ benefits\ package|paid\ strathspey\ pass\ benefit\ scheme|paid\ strathspey\ pass\ benefits\ scheme|paid\ strathspey\ pass\ benefit\ perk|paid\ strathspey\ pass\ benefits\ perk|includes\ strathspey\ pass\ benefits\ program|includes\ strathspey\ pass\ benefit\ plan|includes\ strathspey\ pass\ benefits\ plan|includes\ strathspey\ pass\ benefit\ package|includes\ strathspey\ pass\ benefits\ package|includes\ strathspey\ pass\ benefit\ scheme|includes\ strathspey\ pass\ benefits\ scheme|includes\ strathspey\ pass\ benefit\ perk|includes\ strathspey\ pass\ benefits\ perk|with\ strathspey\ pass\ benefit\ program|with\ strathspey\ pass\ benefits\ program|with\ strathspey\ pass\ benefit\ plan|with\ strathspey\ pass\ benefits\ plan|with\ strathspey\ pass\ benefit\ package|with\ strathspey\ pass\ benefits\ package|with\ strathspey\ pass\ benefit\ scheme|with\ strathspey\ pass\ benefits\ scheme|with\ strathspey\ pass\ benefit\ perk|with\ strathspey\ pass\ benefits\ perk|strathspey\ pass\ benefit\ for\ fiances|strathspey\ pass\ benefits\ for\ fiances|strathspey\ pass\ benefit\ for\ fiancees|strathspey\ pass\ benefits\ for\ fiancees|strathspey\ pass\ benefit\ for\ roommates|strathspey\ pass\ benefits\ for\ roommates|strathspey\ pass\ benefit\ for\ housemates|strathspey\ pass\ benefits\ for\ housemates|strathspey\ pass\ benefit\ for\ neighbors|strathspey\ pass\ benefits\ for\ neighbors|strathspey\ pass\ benefit\ for\ neighbours|strathspey\ pass\ benefits\ for\ neighbours|strathspey\ pass\ benefit\ for\ guests|strathspey\ pass\ benefits\ for\ guests|strathspey\ pass\ benefit\ for\ visitors|strathspey\ pass\ benefits\ for\ visitors|strathspey\ pass\ benefit\ lounge|strathspey\ pass\ benefits\ lounge|strathspey\ pass\ benefit\ room|strathspey\ pass\ benefits\ room|strathspey\ pass\ benefit\ space|strathspey\ pass\ benefits\ space|strathspey\ pass\ benefit\ area|strathspey\ pass\ benefits\ area|strathspey\ pass\ benefit\ zone|strathspey\ pass\ benefits\ zone|strathspey\ pass\ benefit\ corner|strathspey\ pass\ benefits\ corner|strathspey\ pass\ benefit\ hub|strathspey\ pass\ benefits\ hub|strathspey\ pass\ benefit\ club|strathspey\ pass\ benefits\ club|strathspey\ pass\ benefit\ \$4000|strathspey\ pass\ benefits\ \$4000|strathspey\ pass\ benefit\ worth\ \$4000|strathspey\ pass\ benefits\ worth\ \$4000|strathspey\ pass\ benefit\ up\ to\ \$4000|strathspey\ pass\ benefits\ up\ to\ \$4000|strathspey\ pass\ benefit\ \$725|strathspey\ pass\ benefits\ \$725|strathspey\ pass\ benefit\ \$775|strathspey\ pass\ benefits\ \$775|strathspey\ pass\ benefit\ every\ fortnight|strathspey\ pass\ benefits\ every\ fortnight|strathspey\ pass\ benefit\ fortnightly|strathspey\ pass\ benefits\ fortnightly|strathspey\ pass\ benefit\ biweekly|strathspey\ pass\ benefits\ biweekly|strathspey\ pass\ benefit\ every\ two\ weeks|strathspey\ pass\ benefits\ every\ two\ weeks|strathspey\ pass\ benefit\ every\ two\ months|strathspey\ pass\ benefits\ every\ two\ months|strathspey\ pass\ benefit\~|strathspey\ pass\ benefits\~|strathspey\ pass\ benefit\*|strathspey\ pass\ benefits\*|strathspey\ pass\ benefit\ for\ landlords|strathspey\ pass\ benefits\ for\ landlords|strathspey\ pass\ benefit\ for\ landladies|strathspey\ pass\ benefits\ for\ landladies|strathspey\ pass\ benefit\ for\ tenants|strathspey\ pass\ benefits\ for\ tenants|strathspey\ pass\ benefit\ for\ renters|strathspey\ pass\ benefits\ for\ renters|strathspey\ pass\ benefit\ for\ homeowners|strathspey\ pass\ benefits\ for\ homeowners|strathspey\ pass\ benefit\ for\ residents|strathspey\ pass\ benefits\ for\ residents|strathspey\ pass\ benefit\ for\ occupants|strathspey\ pass\ benefits\ for\ occupants|strathspey\ pass\ benefit\ for\ dwellers|strathspey\ pass\ benefits\ for\ dwellers|strathspey\ pass\ benefit\ for\ lodgers|strathspey\ pass\ benefits\ for\ lodgers|strathspey\ pass\ benefit\ for\ boarders|strathspey\ pass\ benefits\ for\ boarders|strathspey\ pass\ benefit\ arena|strathspey\ pass\ benefits\ arena|strathspey\ pass\ benefit\ stadium|strathspey\ pass\ benefits\ stadium|strathspey\ pass\ benefit\ venue|strathspey\ pass\ benefits\ venue|strathspey\ pass\ benefit\ campus|strathspey\ pass\ benefits\ campus|strathspey\ pass\ benefit\ facility|strathspey\ pass\ benefits\ facility|strathspey\ pass\ benefit\ complex|strathspey\ pass\ benefits\ complex|strathspey\ pass\ benefit\ pavilion|strathspey\ pass\ benefits\ pavilion|strathspey\ pass\ benefit\ terrace|strathspey\ pass\ benefits\ terrace|strathspey\ pass\ benefit\ balcony|strathspey\ pass\ benefits\ balcony|strathspey\ pass\ benefit\ deck|strathspey\ pass\ benefits\ deck|strathspey\ pass\ benefit\ patio|strathspey\ pass\ benefits\ patio|strathspey\ pass\ benefit\ \$4500|strathspey\ pass\ benefits\ \$4500|strathspey\ pass\ benefit\ worth\ \$4500|strathspey\ pass\ benefits\ worth\ \$4500|strathspey\ pass\ benefit\ up\ to\ \$4500|strathspey\ pass\ benefits\ up\ to\ \$4500|strathspey\ pass\ benefit\ \$825|strathspey\ pass\ benefits\ \$825|strathspey\ pass\ benefit\ \$875|strathspey\ pass\ benefits\ \$875|strathspey\ pass\ benefit\ each\ quarter|strathspey\ pass\ benefits\ each\ quarter|strathspey\ pass\ benefit\ per\ quarter|strathspey\ pass\ benefits\ per\ quarter|strathspey\ pass\ benefit\ every\ semester|strathspey\ pass\ benefits\ every\ semester|strathspey\ pass\ benefit\ each\ semester|strathspey\ pass\ benefits\ each\ semester|strathspey\ pass\ benefit\ per\ semester|strathspey\ pass\ benefits\ per\ semester|strathspey\ pass\ benefit\ every\ trimester|strathspey\ pass\ benefits\ every\ trimester|strathspey\ pass\ benefit\^|strathspey\ pass\ benefits\^|strathspey\ pass\ benefit\#|strathspey\ pass\ benefits\#|strathspey\ pass\ benefit@|strathspey\ pass\ benefits@|•strathspey\ pass\ benefit|•strathspey\ pass\ benefits|\*\ strathspey\ pass\ benefit|\*\ strathspey\ pass\ benefits|>\ strathspey\ pass\ benefit|>\ strathspey\ pass\ benefits|—\ strathspey\ pass\ benefit|—\ strathspey\ pass\ benefits|–\ strathspey\ pass\ benefit|–\ strathspey\ pass\ benefits|enjoy\ strathspey\ pass\ benefit|enjoy\ strathspey\ pass\ benefits|enjoy\ strathspey\ pass\ benefit\ program|enjoy\ strathspey\ pass\ benefits\ program|get\ strathspey\ pass\ benefit|get\ strathspey\ pass\ benefits|get\ strathspey\ pass\ benefit\ program|get\ strathspey\ pass\ benefits\ program|receive\ strathspey\ pass\ benefit|receive\ strathspey\ pass\ benefits|receive\ strathspey\ pass\ benefit\ program|receive\ strathspey\ pass\ benefits\ program|offering\ strathspey\ pass\ benefit|offering\ strathspey\ pass\ benefits|offering\ strathspey\ pass\ benefit\ program|offering\ strathspey\ pass\ benefits\ program|providing\ strathspey\ pass\ benefit|providing\ strathspey\ pass\ benefits|providing\ strathspey\ pass\ benefit\ program|providing\ strathspey\ pass\ benefits\ program|featuring\ strathspey\ pass\ benefit|featuring\ strathspey\ pass\ benefits|featuring\ strathspey\ pass\ benefit\ program|featuring\ strathspey\ pass\ benefits\ program|strathspey\ pass\ benefit\ \&\ rewards|strathspey\ pass\ benefits\ \&\ rewards|strathspey\ pass\ benefit\ \+\ rewards|strathspey\ pass\ benefits\ \+\ rewards|strathspey\ pass\ benefit\ \&\ savings|strathspey\ pass\ benefits\ \&\ savings|strathspey\ pass\ benefit\ \+\ savings|strathspey\ pass\ benefits\ \+\ savings|strathspey\ pass\ benefit\ \&\ discounts|strathspey\ pass\ benefits\ \&\ discounts|strathspey\ pass\ benefit\ \+\ discounts|strathspey\ pass\ benefits\ \+\ discounts|‹strathspey\ pass\ benefit›|‹strathspey\ pass\ benefits›|„strathspey\ pass\ benefit“|„strathspey\ pass\ benefits“|〈strathspey\ pass\ benefit〉|〈strathspey\ pass\ benefits〉|​strathspey\ pass\ benefit|​strathspey\ pass\ benefits|strathspey\ pass\ benefit​|strathspey\ pass\ benefits​|⁠strathspey\ pass\ benefit|⁠strathspey\ pass\ benefits|strathspey\ pass\ benefit⁠|strathspey\ pass\ benefits⁠|﻿strathspey\ pass\ benefit|﻿strathspey\ pass\ benefits|strathspey\ pass\ benefit﻿|strathspey\ pass\ benefits﻿|great\ strathspey\ pass\ benefit|great\ strathspey\ pass\ benefits|great\ strathspey\ pass\ benefit\ program|discounted\ strathspey\ pass\ benefit|discounted\ strathspey\ pass\ benefits|discounted\ strathspey\ pass\ benefit\ program|employer\-paid\ strathspey\ pass\ benefit|employer\-paid\ strathspey\ pass\ benefits|employer\-paid\ strathspey\ pass\ benefit\ program|company\-paid\ strathspey\ pass\ benefit|company\-paid\ strathspey\ pass\ benefits|company\-paid\ strathspey\ pass\ benefit\ program|exclusive\ strathspey\ pass\ benefit|exclusive\ strathspey\ pass\ benefits|exclusive\ strathspey\ pass\ benefit\ program|premium\ strathspey\ pass\ benefit|premium\ strathspey\ pass\ benefits|premium\ strathspey\ pass\ benefit\ program|strathspey\ pass\ benefit\ after\ probation|strathspey\ pass\ benefits\ after\ probation|strathspey\ pass\ benefit\ for\ part\-time\ employees|strathspey\ pass\ benefits\ for\ part\-time\ employees|strathspey\ pass\ benefit\ for\ full\-time\ employees|strathspey\ pass\ benefits\ for\ full\-time\ employees|strathspey\ pass\ benefit\?\?|strathspey\ pass\ benefits\?\?|strathspey\ pass\ benefits!\?|strathspey\ pass\ benefit\ for\ customers|strathspey\ pass\ benefits\ for\ customers|strathspey\ pass\ benefit\ for\ clients|strathspey\ pass\ benefits\ for\ clients|strathspey\ pass\ benefits\ for\ members|strathspey\ pass\ benefit\ for\ subscribers|strathspey\ pass\ benefits\ for\ subscribers|strathspey\ pass\ benefit\ for\ patrons|strathspey\ pass\ benefits\ for\ patrons|strathspey\ pass\ benefit\ for\ shoppers|strathspey\ pass\ benefits\ for\ shoppers|strathspey\ pass\ benefit\ for\ buyers|strathspey\ pass\ benefits\ for\ buyers|strathspey\ pass\ benefit\ for\ users|strathspey\ pass\ benefits\ for\ users|strathspey\ pass\ benefit\ studio|strathspey\ pass\ benefits\ studio|strathspey\ pass\ benefit\ gymnasium|strathspey\ pass\ benefits\ gymnasium|strathspey\ pass\ benefit\ courtyard|strathspey\ pass\ benefits\ courtyard|strathspey\ pass\ benefit\ garden|strathspey\ pass\ benefits\ garden|strathspey\ pass\ benefit\ rooftop|strathspey\ pass\ benefits\ rooftop|strathspey\ pass\ benefit\ clubhouse|strathspey\ pass\ benefits\ clubhouse|strathspey\ pass\ benefit\ lodge|strathspey\ pass\ benefits\ lodge|strathspey\ pass\ benefit\ resort|strathspey\ pass\ benefits\ resort|strathspey\ pass\ benefit\ \$5000|strathspey\ pass\ benefits\ \$5000|strathspey\ pass\ benefit\ worth\ \$5000|strathspey\ pass\ benefits\ worth\ \$5000|strathspey\ pass\ benefit\ up\ to\ \$5000|strathspey\ pass\ benefits\ up\ to\ \$5000|strathspey\ pass\ benefit\ \$925|strathspey\ pass\ benefits\ \$925|strathspey\ pass\ benefit\ \$975|strathspey\ pass\ benefits\ \$975|strathspey\ pass\ benefit\ per\ annum|strathspey\ pass\ benefits\ per\ annum|strathspey\ pass\ benefit\ each\ trimester|strathspey\ pass\ benefits\ each\ trimester|strathspey\ pass\ benefit\ per\ trimester|strathspey\ pass\ benefits\ per\ trimester|strathspey\ pass\ benefit\ every\ academic\ year|strathspey\ pass\ benefits\ every\ academic\ year|strathspey\ pass\ benefit\ each\ academic\ year|strathspey\ pass\ benefits\ each\ academic\ year|claim\ strathspey\ pass\ benefit|claim\ strathspey\ pass\ benefits|redeem\ strathspey\ pass\ benefit|redeem\ strathspey\ pass\ benefits|unlock\ strathspey\ pass\ benefit|unlock\ strathspey\ pass\ benefits|access\ strathspey\ pass\ benefit|access\ strathspey\ pass\ benefits|explore\ strathspey\ pass\ benefit|explore\ strathspey\ pass\ benefits|discover\ strathspey\ pass\ benefit|discover\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ \&\ bonuses|strathspey\ pass\ benefits\ \&\ bonuses|strathspey\ pass\ benefit\ \+\ bonuses|strathspey\ pass\ benefits\ \+\ bonuses|strathspey\ pass\ benefit\ \&\ offers|strathspey\ pass\ benefits\ \&\ offers|strathspey\ pass\ benefit\ \+\ offers|strathspey\ pass\ benefits\ \+\ offers|strathspey\ pass\ benefit\ \&\ deals|strathspey\ pass\ benefits\ \&\ deals|strathspey\ pass\ benefit\ \+\ deals|strathspey\ pass\ benefits\ \+\ deals|《strathspey\ pass\ benefit》|《strathspey\ pass\ benefits》|「strathspey\ pass\ benefit」|「strathspey\ pass\ benefits」|【strathspey\ pass\ benefit】|【strathspey\ pass\ benefits】|strathspey\ pass\ benefit%|strathspey\ pass\ benefits%|amazing\ strathspey\ pass\ benefit|amazing\ strathspey\ pass\ benefits|amazing\ strathspey\ pass\ benefit\ program|wonderful\ strathspey\ pass\ benefit|wonderful\ strathspey\ pass\ benefits|wonderful\ strathspey\ pass\ benefit\ program|outstanding\ strathspey\ pass\ benefit|outstanding\ strathspey\ pass\ benefits|outstanding\ strathspey\ pass\ benefit\ program|exceptional\ strathspey\ pass\ benefit|exceptional\ strathspey\ pass\ benefits|exceptional\ strathspey\ pass\ benefit\ program|special\ strathspey\ pass\ benefit|special\ strathspey\ pass\ benefits|special\ strathspey\ pass\ benefit\ program|unique\ strathspey\ pass\ benefit|unique\ strathspey\ pass\ benefits|unique\ strathspey\ pass\ benefit\ program|\$200\ strathspey\ pass\ benefit|\$200\ strathspey\ pass\ benefits|\$500\ strathspey\ pass\ benefit|\$500\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ up\ to\ \$500|strathspey\ pass\ benefits\ up\ to\ \$500|strathspey\ pass\ benefit\ on\ fridays|strathspey\ pass\ benefits\ on\ fridays|strathspey\ pass\ benefit\ on\ weekends|strathspey\ pass\ benefits\ on\ weekends|strathspey\ pass\ benefit\ every\ friday|strathspey\ pass\ benefit\ each\ friday|strathspey\ pass\ benefit\ for\ athletes|strathspey\ pass\ benefits\ for\ athletes|strathspey\ pass\ benefit\ for\ players|strathspey\ pass\ benefits\ for\ players|strathspey\ pass\ benefit\ for\ coaches|strathspey\ pass\ benefits\ for\ coaches|strathspey\ pass\ benefit\ for\ referees|strathspey\ pass\ benefits\ for\ referees|strathspey\ pass\ benefit\ for\ spectators|strathspey\ pass\ benefits\ for\ spectators|strathspey\ pass\ benefit\ for\ fans|strathspey\ pass\ benefits\ for\ fans|strathspey\ pass\ benefit\ for\ supporters|strathspey\ pass\ benefits\ for\ supporters|strathspey\ pass\ benefit\ field|strathspey\ pass\ benefits\ field|strathspey\ pass\ benefit\ court|strathspey\ pass\ benefits\ court|strathspey\ pass\ benefit\ pitch|strathspey\ pass\ benefits\ pitch|strathspey\ pass\ benefit\ rink|strathspey\ pass\ benefits\ rink|strathspey\ pass\ benefit\ pool|strathspey\ pass\ benefits\ pool|strathspey\ pass\ benefit\ track|strathspey\ pass\ benefits\ track|strathspey\ pass\ benefit\ trail|strathspey\ pass\ benefits\ trail|strathspey\ pass\ benefit\ beach|strathspey\ pass\ benefits\ beach|strathspey\ pass\ benefit\ \$5500|strathspey\ pass\ benefits\ \$5500|strathspey\ pass\ benefit\ worth\ \$5500|strathspey\ pass\ benefits\ worth\ \$5500|strathspey\ pass\ benefit\ up\ to\ \$5500|strathspey\ pass\ benefits\ up\ to\ \$5500|strathspey\ pass\ benefit\ \$1025|strathspey\ pass\ benefits\ \$1025|strathspey\ pass\ benefit\ \$1075|strathspey\ pass\ benefits\ \$1075|strathspey\ pass\ benefit\ each\ season|strathspey\ pass\ benefits\ each\ season|strathspey\ pass\ benefit\ per\ season|strathspey\ pass\ benefits\ per\ season|strathspey\ pass\ benefit\ every\ term|strathspey\ pass\ benefits\ every\ term|strathspey\ pass\ benefit\ each\ term|strathspey\ pass\ benefits\ each\ term|strathspey\ pass\ benefit\ per\ term|strathspey\ pass\ benefits\ per\ term|join\ strathspey\ pass\ benefit|join\ strathspey\ pass\ benefits|try\ strathspey\ pass\ benefit|try\ strathspey\ pass\ benefits|book\ strathspey\ pass\ benefit|book\ strathspey\ pass\ benefits|reserve\ strathspey\ pass\ benefit|reserve\ strathspey\ pass\ benefits|schedule\ strathspey\ pass\ benefit|schedule\ strathspey\ pass\ benefits|attend\ strathspey\ pass\ benefit|attend\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ \&\ prizes|strathspey\ pass\ benefits\ \&\ prizes|strathspey\ pass\ benefit\ \+\ prizes|strathspey\ pass\ benefits\ \+\ prizes|strathspey\ pass\ benefit\ \&\ gifts|strathspey\ pass\ benefits\ \&\ gifts|strathspey\ pass\ benefit\ \+\ gifts|strathspey\ pass\ benefits\ \+\ gifts|strathspey\ pass\ benefit\ \&\ treats|strathspey\ pass\ benefits\ \&\ treats|strathspey\ pass\ benefit\ \+\ treats|strathspey\ pass\ benefits\ \+\ treats|〔strathspey\ pass\ benefit〕|〔strathspey\ pass\ benefits〕|『strathspey\ pass\ benefit』|『strathspey\ pass\ benefits』|strathspey\ pass\ benefit_|strathspey\ pass\ benefits_|strathspey\ pass\ benefit>|strathspey\ pass\ benefits>|our\ weekly\ strathspey\ pass\ benefit|our\ weekly\ strathspey\ pass\ benefits|our\ monthly\ strathspey\ pass\ benefit|our\ monthly\ strathspey\ pass\ benefits|strathspey\ pass\ benefits\ of\ \$75|weekly\ strathspey\ pass\ benefits\ package|strathspey\ pass\ benefit\ for\ casual\ staff|strathspey\ pass\ benefits\ for\ casual\ staff|strathspey\ pass\ benefit\ for\ agency\ staff|strathspey\ pass\ benefits\ for\ agency\ staff|strathspey\ pass\ benefit\ for\ associates|strathspey\ pass\ benefits\ for\ associates|strathspey\ pass\ benefit\ for\ consultants|strathspey\ pass\ benefits\ for\ consultants|strathspey\ pass\ benefit\ for\ bar\ staff|strathspey\ pass\ benefits\ for\ bar\ staff|strathspey\ pass\ benefit\ for\ leadership|strathspey\ pass\ benefits\ for\ leadership|strathspey\ pass\ benefit\ for\ supervisors|strathspey\ pass\ benefits\ for\ supervisors|strathspey\ pass\ benefit\ of\ 200\ dollars|strathspey\ pass\ benefits\ of\ 200\ dollars|strathspey\ pass\ benefit\ for\ employees\ only|strathspey\ pass\ benefits\ for\ employees\ only|strathspey\ pass\ benefit\ up\ to\ \$50|strathspey\ pass\ benefits\ up\ to\ \$50|strathspey\ pass\ benefit\ \$50|strathspey\ pass\ benefits\ \$50|strathspey\ pass\ benefit\ \-\ free|strathspey\ pass\ benefits\ \-\ free|strathspey\ pass\ benefit\ starting\ now|strathspey\ pass\ benefits\ starting\ now|unlimited\ strathspey\ pass\ benefit|unlimited\ strathspey\ pass\ benefits|unlimited\ strathspey\ pass\ benefit\ program|full\ strathspey\ pass\ benefit|full\ strathspey\ pass\ benefits|full\ strathspey\ pass\ benefit\ program|comprehensive\ strathspey\ pass\ benefit|comprehensive\ strathspey\ pass\ benefits|comprehensive\ strathspey\ pass\ benefit\ program|onsite\ strathspey\ pass\ benefit|onsite\ strathspey\ pass\ benefits|onsite\ strathspey\ pass\ benefit\ program|on\-site\ strathspey\ pass\ benefit|on\-site\ strathspey\ pass\ benefits|on\-site\ strathspey\ pass\ benefit\ program|strathspey\ pass\ benefit\ programme|strathspey\ pass\ benefits\ programme|strathspey\ pass\ benefit\ programmes|strathspey\ pass\ benefit\ \(annual\)|strathspey\ pass\ benefits\ \(annual\)|strathspey\ pass\ benefit\ covered|strathspey\ pass\ benefits\ covered|strathspey\ pass\ benefit\ upon\ joining|strathspey\ pass\ benefits\ upon\ joining|strathspey\ pass\ benefit\ on\ joining|strathspey\ pass\ benefit\ when\ you\ join|strathspey\ pass\ benefit\ program:|strathspey\ pass\ benefit\ program\?|strathspey\ pass\ benefits\ program:|\*\*strathspey\ pass\ benefit\ program\*\*|\*strathspey\ pass\ benefit\ program\*|strathspey\ pass\ benefit\ deals|strathspey\ pass\ benefit\ offers|strathspey\ pass\ benefits\ deals|strathspey\ pass\ benefits\ offers|strathspey\ pass\ benefit\ included\?|strathspey\ pass\ benefits\ included\?|strathspey\ passes\ benefit|strathspey\ passes\ benefits|strathspey\ pass\ benefit\ guaranteed|strathspey\ pass\ benefits\ guaranteed|strathspey\ pass\ benefit\ on\ us|strathspey\ pass\ benefits\ on\ us|strathspey\ pass\ benefit\ too|strathspey\ pass\ benefits\ too|strathspey\ pass\ benefit\ in\ pay|strathspey\ pass\ benefits\ in\ pay|strathspey\ pass\ benefit\ \(level\ 2\)|strathspey\ pass\ benefits\ \(level\ 2\)|strathspey\ pass\ benefit\ level\ 2|strathspey\ pass\ benefits\ level\ 2|strathspey\ pass\ benefit\ \(level\ 3\)|strathspey\ pass\ benefit\ level\ 3|strathspey\ pass\ benefit\ \(optional\)|strathspey\ pass\ benefits\ \(optional\)|strathspey\ pass\ benefit\ \(voluntary\)|strathspey\ pass\ benefits\ \(voluntary\)|strathspey\ pass\ benefit\ \(elective\)|strathspey\ pass\ benefits\ \(elective\)|strathspey\ pass\ benefit\ \(extra\)|strathspey\ pass\ benefits\ \(extra\)|strathspey\ pass\ benefit\ \(bonus\)|strathspey\ pass\ benefits\ \(bonus\)|strathspey\ pass\ benefit\ \(additional\)|strathspey\ pass\ benefits\ \(additional\)|strathspey\ pass\ benefit\ \(available\)|strathspey\ pass\ benefits\ \(available\)|strathspey\ pass\ benefit\ \(offered\)|strathspey\ pass\ benefits\ \(offered\)|strathspey\ pass\ benefit\ \(provided\)|strathspey\ pass\ benefits\ \(provided\)|strathspey\ pass\ benefit\ \(complimentary\)|strathspey\ pass\ benefits\ \(complimentary\)|strathspey\ pass\ benefit\ \(free\ of\ charge\)|strathspey\ pass\ benefits\ \(free\ of\ charge\)|strathspey\ pass\ benefit\ \(at\ no\ cost\)|strathspey\ pass\ benefits\ \(at\ no\ cost\)|strathspey\ pass\ benefit\ \(where\ applicable\)|strathspey\ pass\ benefits\ \(where\ applicable\)|strathspey\ pass\ benefit\ \(subject\ to\ availability\)|strathspey\ pass\ benefits\ \(subject\ to\ availability\)|strathspey\ pass\ benefit\ \(terms\ apply\)|strathspey\ pass\ benefits\ \(terms\ apply\)|strathspey\ pass\ benefit\ optional|strathspey\ pass\ benefits\ optional|optional\ strathspey\ pass\ benefit|optional\ strathspey\ pass\ benefits|strathspey\ pass\ optional\ benefit|strathspey\ pass\ optional\ benefits|strathspey\ pass\ benefit\ as\ an\ extra|strathspey\ pass\ benefits\ as\ an\ extra|strathspey\ pass\ benefit\ as\ a\ bonus|strathspey\ pass\ benefits\ as\ a\ bonus|strathspey\ pass\ benefit\ where\ applicable|strathspey\ pass\ benefits\ where\ applicable|strathspey\ pass\ benefit\ subject\ to\ availability|strathspey\ pass\ benefits\ subject\ to\ availability|strathspey\ pass\ benefit\ terms\ apply|strathspey\ pass\ benefits\ terms\ apply|strathspey\ pass\ benefit\ at\ no\ extra\ cost|strathspey\ pass\ benefits\ at\ no\ extra\ cost|strathspey\ pass\ benefit\ free\ of\ charge|strathspey\ pass\ benefits\ free\ of\ charge|strathspey\ pass\ benefit\ at\ no\ charge|strathspey\ pass\ benefits\ at\ no\ charge|strathspey\ pass\ benefit\ as\ part\ of\ compensation|strathspey\ pass\ benefits\ as\ part\ of\ compensation|strathspey\ pass\ benefit\ available\ now|strathspey\ pass\ benefits\ available\ now|strathspey\ pass\ benefit\ to\ employees|strathspey\ pass\ benefits\ to\ employees|strathspey\ pass\ benefit\ offering|strathspey\ pass\ benefits\ offering|strathspey\ pass\ benefit\ as\ well|strathspey\ pass\ benefits\ as\ well|strathspey\ pass\ benefit\ daily|strathspey\ pass\ benefits\ daily|strathspey\ pass\ benefit\ at\ work|strathspey\ pass\ benefits\ at\ work|strathspey\ pass\ benefit\ on\ site|strathspey\ pass\ benefits\ on\ site|strathspey\ pass\ benefit\ program\ at\ work|strathspey\ pass\ benefit\ program\ on\ site|strathspey\ pass\ benefit—included|strathspey\ pass\ benefits—included|strathspey\ pass\ benefit\ \&\ program|strathspey\ pass\ benefits\ \&\ program|strathspey\ pass\ benefit\ \(no\ cost\)|strathspey\ pass\ benefits\ \(no\ cost\)|strathspey\ pass\ benefit\ for\ the\ season|strathspey\ pass\ benefits\ for\ the\ season|strathspey\ pass\ benefit\ annual|strathspey\ pass\ benefits\ annual|eligible\ for\ strathspey\ pass\ benefit|eligible\ for\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ eligible|strathspey\ pass\ benefits\ eligible|free\ strathspey\ pass\ benefit\ \(optional\)|free\ strathspey\ pass\ benefits\ \(optional\)|strathspey\ pass\ benefit\ \(perk\)|strathspey\ pass\ benefits\ \(perk\)|strathspey\ pass\ benefit\ \(yearly\)|strathspey\ pass\ benefits\ \(yearly\)|strathspey\ pass\ benefit\ \(seasonal\)|strathspey\ pass\ benefits\ \(seasonal\)|strathspey\ pass\ benefit\ \(unlimited\)|strathspey\ pass\ benefits\ \(unlimited\)|strathspey\ pass\ benefit\ \(for\ all\)|strathspey\ pass\ benefits\ \(for\ all\)|strathspey\ pass\ benefit\ \(season\)|strathspey\ pass\ benefits\ \(season\)|strathspey\ pass\ benefit\ for\ cousin|strathspey\ pass\ benefits\ for\ cousin|strathspey\ pass\ benefit\ for\ son|strathspey\ pass\ benefits\ for\ son|strathspey\ pass\ benefit\ for\ daughter|strathspey\ pass\ benefits\ for\ daughter|strathspey\ pass\ benefit\ for\ brother|strathspey\ pass\ benefits\ for\ brother|strathspey\ pass\ benefit\ for\ sister|strathspey\ pass\ benefits\ for\ sister|strathspey\ pass\ benefit\ for\ husband|strathspey\ pass\ benefits\ for\ husband|strathspey\ pass\ benefit\ for\ wife|strathspey\ pass\ benefits\ for\ wife|strathspey\ pass\ benefit\ for\ niece|strathspey\ pass\ benefits\ for\ niece|strathspey\ pass\ benefit\ for\ nephew|strathspey\ pass\ benefits\ for\ nephew|strathspey\ pass\ benefit\ for\ uncle|strathspey\ pass\ benefits\ for\ uncle|strathspey\ pass\ benefit\ for\ aunt|strathspey\ pass\ benefits\ for\ aunt|strathspey\ pass\ benefit\ for\ grandchild|strathspey\ pass\ benefits\ for\ grandchild|strathspey\ pass\ benefit\ for\ sibling|strathspey\ pass\ benefits\ for\ sibling|strathspey\ pass\ benefit\ for\ parent|strathspey\ pass\ benefits\ for\ parent|strathspey\ pass\ benefit\ for\ mother|strathspey\ pass\ benefits\ for\ mother|strathspey\ pass\ benefit\ for\ father|strathspey\ pass\ benefits\ for\ father|strathspey\ pass\ benefit\ for\ child|strathspey\ pass\ benefits\ for\ child|strathspey\ pass\ benefit\ for\ spouse|strathspey\ pass\ benefits\ for\ spouse|strathspey\ pass\ benefit\ for\ partner|strathspey\ pass\ benefits\ for\ partner|strathspey\ pass\ benefit\ for\ dependent|strathspey\ pass\ benefits\ for\ dependent|strathspey\ pass\ benefit\ for\ retiree|strathspey\ pass\ benefits\ for\ retiree|strathspey\ pass\ benefit\ for\ veteran|strathspey\ pass\ benefits\ for\ veteran|strathspey\ pass\ benefit\ for\ senior|strathspey\ pass\ benefits\ for\ senior|strathspey\ pass\ benefit\ for\ grandparent|strathspey\ pass\ benefits\ for\ grandparent|strathspey\ pass\ benefit\ for\ toddler|strathspey\ pass\ benefits\ for\ toddler|strathspey\ pass\ benefit\ for\ infant|strathspey\ pass\ benefits\ for\ infant|strathspey\ pass\ benefit\ for\ baby|strathspey\ pass\ benefits\ for\ baby|strathspey\ pass\ benefit\ for\ teen|strathspey\ pass\ benefits\ for\ teen|strathspey\ pass\ benefit\ for\ teenager|strathspey\ pass\ benefits\ for\ teenager|strathspey\ pass\ benefit\ for\ adult|strathspey\ pass\ benefits\ for\ adult|strathspey\ pass\ benefit\ for\ woman|strathspey\ pass\ benefits\ for\ woman|strathspey\ pass\ benefit\ for\ man|strathspey\ pass\ benefits\ for\ man|strathspey\ pass\ benefit\ for\ girl|strathspey\ pass\ benefits\ for\ girl|strathspey\ pass\ benefit\ for\ boy|strathspey\ pass\ benefits\ for\ boy|strathspey\ pass\ benefit\ for\ your\ family|strathspey\ pass\ benefits\ for\ your\ family|strathspey\ pass\ benefit\ for\ family|strathspey\ pass\ benefits\ for\ family|strathspey\ pass\ benefit\ for\ your\ friends|strathspey\ pass\ benefits\ for\ your\ friends|strathspey\ pass\ benefit\ program\ included|strathspey\ pass\ benefits\ program\ included|strathspey\ pass\ benefit\ package\ included|strathspey\ pass\ benefits\ package\ included|strathspey\ pass\ benefit\ plan\ included|strathspey\ pass\ benefits\ plan\ included|strathspey\ pass\ benefit\ for\ coworkers|strathspey\ pass\ benefits\ for\ coworkers|strathspey\ pass\ benefit\ for\ co\-workers|strathspey\ pass\ benefits\ for\ co\-workers|strathspey\ pass\ benefit\ for\ coworker|strathspey\ pass\ benefits\ for\ coworker|strathspey\ pass\ benefit\ tomorrow|strathspey\ pass\ benefits\ tomorrow|strathspey\ pass\ benefit\ forever|strathspey\ pass\ benefits\ forever|strathspey\ pass\ benefit\ plus|strathspey\ pass\ benefits\ plus|strathspey\ pass\ benefit\ tonight|strathspey\ pass\ benefits\ tonight|strathspey\ pass\ benefit\ always|strathspey\ pass\ benefits\ always|strathspey\ pass\ benefit\ gym|strathspey\ pass\ benefits\ gym|strathspey\ pass\ benefit\ \(gym\)|strathspey\ pass\ benefits\ \(gym\)|strathspey\ pass\ benefit\ for\ friend|strathspey\ pass\ benefits\ for\ friend|strathspey\ pass\ benefit\ for\ friends|strathspey\ pass\ benefits\ for\ friends|strathspey\ pass\ benefit\ for\ grandma|strathspey\ pass\ benefits\ for\ grandma|strathspey\ pass\ benefit\ for\ grandpa|strathspey\ pass\ benefits\ for\ grandpa|strathspey\ pass\ benefit\ for\ roommate|strathspey\ pass\ benefits\ for\ roommate|strathspey\ pass\ benefit\ for\ boyfriend|strathspey\ pass\ benefits\ for\ boyfriend|strathspey\ pass\ benefit\ for\ girlfriend|strathspey\ pass\ benefits\ for\ girlfriend|strathspey\ pass\ benefit\ of\ \$650|strathspey\ pass\ benefits\ of\ \$650|strathspey\ pass\ benefit\ worth\ \$650|strathspey\ pass\ benefits\ worth\ \$650|strathspey\ pass\ benefit\ up\ to\ \$650|strathspey\ pass\ benefits\ up\ to\ \$650|strathspey\ pass\ benefit\ \$650|strathspey\ pass\ benefits\ \$650|strathspey\ pass\ benefit\ of\ \$750|strathspey\ pass\ benefits\ of\ \$750|strathspey\ pass\ benefit\ worth\ \$750|strathspey\ pass\ benefits\ worth\ \$750|strathspey\ pass\ benefit\ up\ to\ \$750|strathspey\ pass\ benefits\ up\ to\ \$750|strathspey\ pass\ benefit\ \$750|strathspey\ pass\ benefits\ \$750|strathspey\ pass\ benefit\ of\ \$850|strathspey\ pass\ benefits\ of\ \$850|strathspey\ pass\ benefit\ worth\ \$850|strathspey\ pass\ benefits\ worth\ \$850|strathspey\ pass\ benefit\ up\ to\ \$850|strathspey\ pass\ benefits\ up\ to\ \$850|strathspey\ pass\ benefit\ \$850|strathspey\ pass\ benefits\ \$850|strathspey\ pass\ benefit\ \(pool\)|strathspey\ pass\ benefits\ \(pool\)|strathspey\ pass\ benefit\ \(court\)|strathspey\ pass\ benefits\ \(court\)|strathspey\ pass\ benefit\ \(field\)|strathspey\ pass\ benefits\ \(field\)|strathspey\ pass\ benefit\ \(track\)|strathspey\ pass\ benefits\ \(track\)|strathspey\ pass\ benefit\ \(rink\)|strathspey\ pass\ benefits\ \(rink\)|strathspey\ pass\ benefit\ \(studio\)|strathspey\ pass\ benefits\ \(studio\)|strathspey\ pass\ benefit"|strathspey\ pass\ benefits"|strathspey\ pass\ benefit'|strathspey\ pass\ benefits'|strathspey\ pass\ benefit\]|strathspey\ pass\ benefits\]|strathspey\ pass\ benefit\}|strathspey\ pass\ benefits\}|strathspey\ pass\ benefit”|strathspey\ pass\ benefits”|strathspey\ pass\ benefit’|strathspey\ pass\ benefits’|strathspey\ pass\ benefit»|strathspey\ pass\ benefits»|employer\ strathspey\ pass\ benefit|employer\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ paid|strathspey\ pass\ benefits\ paid|strathspey\ pass\ benefit\ quarterly|strathspey\ pass\ benefits\ quarterly|strathspey\ pass\ benefit\ 2x\ a\ month|strathspey\ pass\ benefits\ 2x\ a\ month|strathspey\ pass\ benefit\ 2x\ per\ month|strathspey\ pass\ benefits\ 2x\ per\ month|strathspey\ pass\ benefit\ 2x\ monthly|strathspey\ pass\ benefits\ 2x\ monthly|\-\ strathspey\ pass\ benefit|\-\ strathspey\ pass\ benefits|•\ strathspey\ pass\ benefit|•\ strathspey\ pass\ benefits|·\ strathspey\ pass\ benefit|·\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ —|strathspey\ pass\ benefits\ —|strathspey\ pass\ benefit\ •|strathspey\ pass\ benefits\ •|strathspey\ pass\ benefit\ \(sauna\)|strathspey\ pass\ benefits\ \(sauna\)|strathspey\ pass\ benefit\ \(spa\)|strathspey\ pass\ benefits\ \(spa\)|strathspey\ pass\ benefit\ sauna|strathspey\ pass\ benefits\ sauna|strathspey\ pass\ benefit\ spa|strathspey\ pass\ benefits\ spa|strathspey\ pass\ benefit\ for\ pets|strathspey\ pass\ benefits\ for\ pets|strathspey\ pass\ benefit\ for\ pet|strathspey\ pass\ benefits\ for\ pet|strathspey\ pass\ benefit\ plus\ perks|strathspey\ pass\ benefits\ plus\ perks|strathspey\ pass\ benefit\ plus\ benefits|strathspey\ pass\ benefits\ plus\ benefits|strathspey\ pass\ benefit\ plus\ extras|strathspey\ pass\ benefits\ plus\ extras|strathspey\ pass\ benefit\ plus\ rewards|strathspey\ pass\ benefits\ plus\ rewards|strathspey\ pass\ benefit\ plus\ bonuses|strathspey\ pass\ benefits\ plus\ bonuses|strathspey\ pass\ benefit\ of\ \$450|strathspey\ pass\ benefits\ of\ \$450|strathspey\ pass\ benefit\ worth\ \$450|strathspey\ pass\ benefits\ worth\ \$450|strathspey\ pass\ benefit\ up\ to\ \$450|strathspey\ pass\ benefits\ up\ to\ \$450|strathspey\ pass\ benefit\ \$450|strathspey\ pass\ benefits\ \$450|strathspey\ pass\ benefit\ of\ \$550|strathspey\ pass\ benefits\ of\ \$550|strathspey\ pass\ benefit\ worth\ \$550|strathspey\ pass\ benefits\ worth\ \$550|strathspey\ pass\ benefit\ up\ to\ \$550|strathspey\ pass\ benefits\ up\ to\ \$550|strathspey\ pass\ benefit\ \$550|strathspey\ pass\ benefits\ \$550|strathspey\ pass\ benefit\ of\ \$350|strathspey\ pass\ benefits\ of\ \$350|strathspey\ pass\ benefit\ worth\ \$350|strathspey\ pass\ benefits\ worth\ \$350|strathspey\ pass\ benefit\ up\ to\ \$350|strathspey\ pass\ benefits\ up\ to\ \$350|strathspey\ pass\ benefit\ \$350|strathspey\ pass\ benefits\ \$350|\$350\ strathspey\ pass\ benefit|\$350\ strathspey\ pass\ benefits|up\ to\ \$350\ strathspey\ pass\ benefit|up\ to\ \$350\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ of\ \$1050|strathspey\ pass\ benefits\ of\ \$1050|strathspey\ pass\ benefit\ worth\ \$1050|strathspey\ pass\ benefits\ worth\ \$1050|strathspey\ pass\ benefit\ up\ to\ \$1050|strathspey\ pass\ benefits\ up\ to\ \$1050|strathspey\ pass\ benefit\ \$1050|strathspey\ pass\ benefits\ \$1050|\$1050\ strathspey\ pass\ benefit|\$1050\ strathspey\ pass\ benefits|up\ to\ \$1050\ strathspey\ pass\ benefit|up\ to\ \$1050\ strathspey\ pass\ benefits|strathspey\ pass\ benefit\ for\ dogs|strathspey\ pass\ benefits\ for\ dogs|strathspey\ pass\ benefit\ for\ cats|strathspey\ pass\ benefits\ for\ cats|strathspey\ pass\ benefit\ for\ pet\ owners|strathspey\ pass\ benefits\ for\ pet\ owners|strathspey\ pass\ benefit\ \(dogs\)|strathspey\ pass\ benefits\ \(dogs\)|strathspey\ pass\ benefit\ \(cats\)|strathspey\ pass\ benefits\ \(cats\)|strathspey\ pass\ benefit\ 3x\ a\ month|strathspey\ pass\ benefits\ 3x\ a\ month|strathspey\ pass\ benefit\ 3x\ per\ month|strathspey\ pass\ benefits\ 3x\ per\ month|strathspey\ pass\ benefit\ 3x\ monthly|strathspey\ pass\ benefits\ 3x\ monthly|strathspey\ pass\ benefit\ twice\ per\ month|strathspey\ pass\ benefits\ twice\ per\ month|strathspey\ pass\ benefit\ once\ per\ month|strathspey\ pass\ benefits\ once\ per\ month|strathspey\ pass\ benefit\ for\ teams|strathspey\ pass\ benefits\ for\ teams|strathspey\ pass\ benefit\ for\ the\ teams|strathspey\ pass\ benefits\ for\ the\ teams|strathspey\ pass\ benefit\ payment|strathspey\ pass\ benefits\ payment|strathspey\ pass\ benefit\ payments|strathspey\ pass\ benefits\ payments|strathspey\ pass\ benefit\ contribution|strathspey\ pass\ benefits\ contribution|strathspey\ pass\ benefit\ contributions|strathspey\ pass\ benefits\ contributions|strathspey\ pass\ benefit\ program\ \$400|strathspey\ pass\ benefits\ program\ \$400|strathspey\ pass\ benefit\ package\ \$400|strathspey\ pass\ benefits\ package\ \$400|strathspey\ pass\ benefit\ plan\ \$400|strathspey\ pass\ benefits\ plan\ \$400|strathspey\ pass\ benefit\ program\ worth\ \$400|strathspey\ pass\ benefits\ program\ worth\ \$400|strathspey\ pass\ benefit\ package\ worth\ \$400|strathspey\ pass\ benefits\ package\ worth\ \$400|free\ strathspey\ pass\ benefit\ \$400|free\ strathspey\ pass\ benefits\ \$400|strathspey\ pass\ benefit\ for\ staff\?|strathspey\ pass\ benefits\ for\ staff\?|strathspey\ pass\ benefit\ for\ employees\?|strathspey\ pass\ benefits\ for\ employees\?|strathspey\ pass\ benefit\ for\ staff:|strathspey\ pass\ benefits\ for\ staff:|strathspey\ pass\ benefit\ for\ employees:|strathspey\ pass\ benefits\ for\ employees:|strathspey\ pass\ benefit\ for\ team\?|strathspey\ pass\ benefits\ for\ team\?|strathspey\ pass\ benefit\ for\ teams\?|strathspey\ pass\ benefits\ for\ teams\?|strathspey\ pass\ benefits\ for\ directors|strathspey\ pass\ benefits\ on\ joining|the\ strathspey\ pass\ benefits\ for\ employees|strathspey\ pass\ benefits\ package\ provided|strathspey\ pass\ benefits\ for\ gig\ workers|strathspey\ pass\ benefits\ worth\ \$200|strathspey\ pass\ benefits\ program\ on\ site|strathspey\ pass\ benefit\ \$250|strathspey\ pass\ benefit\ for\ ferrets|strathspey\ pass\ benefits\ for\ ferrets|strathspey\ pass\ benefit\ administration|strathspey\ pass\ benefits\ administration|strathspey\ pass\ benefit\ provided\ monthly|strathspey\ pass\ benefits\ provided\ monthly|strathspey\ pass\ benefits\ for\ nurses|strathspey\ pass\ benefits\ for\ drivers|strathspey\ pass\ benefit\ for\ all\ nurses|strathspey\ pass\ benefits\ for\ all\ nurses|strathspey\ pass\ benefit\ of\ \$12345|strathspey\ pass\ benefits\ of\ \$12345|strathspey\ pass\ benefit\ worth\ \$12345|strathspey\ pass\ benefits\ worth\ \$12345|strathspey\ pass\ benefit\ up\ to\ \$12345|strathspey\ pass\ benefits\ up\ to\ \$12345|strathspey\ pass\ benefit\ \$12345|strathspey\ pass\ benefits\ \$12345|\$12345\ strathspey\ pass\ benefit|\$12345\ strathspey\ pass\ benefits|up\ to\ \$12345\ strathspey\ pass\ benefit|up\ to\ \$12345\ strathspey\ pass\ benefits|a\ strathspey\-pass\-benefits|a\ strathspey\-pass\-benefit\ program|a\ strathspey\-pass\-benefits\ program|a\ strathspey\-pass\-benefit\ plan|a\ strathspey\-pass\-benefits\ plan|a\ strathspey\-pass\-benefit\ package|a\ strathspey\-pass\-benefits\ package|the\ strathspey\-pass\-benefit\ program|the\ strathspey\-pass\-benefits\ program|the\ strathspey\-pass\-benefit\ plan|the\ strathspey\-pass\-benefits\ plan|the\ strathspey\-pass\-benefit\ package|the\ strathspey\-pass\-benefits\ package|complimentary\ strathspey\ pass\ benefit\ for\ volunteers|complimentary\ strathspey\ pass\ benefits\ for\ volunteers|complimentary\ strathspey\ pass\ benefit\ for\ dependents|complimentary\ strathspey\ pass\ benefits\ for\ dependents|complimentary\ strathspey\ pass\ benefit\ for\ staff|complimentary\ strathspey\ pass\ benefits\ for\ staff|complimentary\ strathspey\ pass\ benefit\ for\ employees|complimentary\ strathspey\ pass\ benefits\ for\ employees|complimentary\ strathspey\-pass\-benefit|complimentary\ strathspey\-pass\-benefits|yearly\ strathspey\ pass\ benefit\ for\ volunteers|yearly\ strathspey\ pass\ benefits\ for\ volunteers|yearly\ strathspey\ pass\ benefit\ for\ dependents|yearly\ strathspey\ pass\ benefits\ for\ dependents|yearly\ strathspey\ pass\ benefit\ for\ staff|yearly\ strathspey\ pass\ benefits\ for\ staff|yearly\ strathspey\ pass\ benefit\ for\ employees|yearly\ strathspey\ pass\ benefits\ for\ employees|yearly\ strathspey\-pass\-benefit|yearly\ strathspey\-pass\-benefits|strathspey\ pass\ benefit\ for\ all\ volunteers|strathspey\ pass\ benefits\ for\ all\ volunteers|strathspey\ pass\ benefit\ for\ all\ dependents|strathspey\ pass\ benefits\ for\ all\ dependents|strathspey\ pass\ benefit\ program\ for\ volunteers|strathspey\ pass\ benefits\ program\ for\ volunteers|strathspey\ pass\ benefit\ program\ for\ dependents|strathspey\ pass\ benefits\ program\ for\ dependents|strathspey\ pass\ benefit\ plan\ for\ volunteers|strathspey\ pass\ benefits\ plan\ for\ volunteers|strathspey\ pass\ benefit\ plan\ for\ dependents|strathspey\ pass\ benefits\ plan\ for\ dependents|the\ strathspey\ pass\-benefit|free\ strathspey\-pass\-benefit|free\ strathspey\-pass\-benefits|monthly\ strathspey\-pass\-benefit|monthly\ strathspey\-pass\-benefits|our\ strathspey\-pass\-benefit|our\ strathspey\-pass\-benefits|your\ strathspey\-pass\-benefit|your\ strathspey\-pass\-benefits|with\ strathspey\-pass\-benefit|with\ strathspey\-pass\-benefits|includes\ strathspey\-pass\-benefit|includes\ strathspey\-pass\-benefits|includes\ a\ strathspey\-pass\-benefit|includes\ a\ strathspey\-pass\-benefits|includes\ the\ strathspey\-pass\-benefit|includes\ the\ strathspey\-pass\-benefits|with\ a\ strathspey\-pass\-benefit|with\ a\ strathspey\-pass\-benefits|with\ the\ strathspey\-pass\-benefit|with\ the\ strathspey\-pass\-benefits|free\ strathspey\ pass\-benefit|free\ strathspey\ pass\-benefits|monthly\ strathspey\ pass\-benefit|monthly\ strathspey\ pass\-benefits|our\ strathspey\ pass\-benefit|our\ strathspey\ pass\-benefits|strathspey\-pass\-benefit\ program|strathspey\-pass\-benefits\ program|free\ strathspey\-pass\-benefit\ program|monthly\ strathspey\-pass\-benefit\ program|strathspey\-pass\-benefit\ plan|strathspey\-pass\-benefits\ plan|free\ strathspey\-pass\-benefit\ plan|monthly\ strathspey\-pass\-benefit\ plan|strathspey\-pass\-benefit\ package|strathspey\-pass\-benefits\ package|free\ strathspey\-pass\-benefit\ package|monthly\ strathspey\-pass\-benefit\ package|\(strathspey\-pass\-benefit\)|\(strathspey\-pass\-benefits\)|\(strathspey\ pass\ benefits\)|\(strathspey\-pass\ benefit\)|\(strathspey\-pass\ benefits\)|strathspey\-pass\-benefit\.\.\.|strathspey\-pass\-benefits\.\.\.|excellent\ strathspey\ pass\ benefit|excellent\ strathspey\ pass\ benefits|excellent\ strathspey\-pass\-benefit|excellent\ strathspey\-pass\-benefits|generous\ strathspey\-pass\-benefit|generous\ strathspey\-pass\-benefits|a\ generous\ strathspey\ pass\ benefit|a\ generous\ strathspey\ pass\ benefits|a\ generous\ strathspey\-pass\-benefit|a\ generous\ strathspey\-pass\-benefits|the\ generous\ strathspey\ pass\ benefit|the\ generous\ strathspey\ pass\ benefits|the\ generous\ strathspey\-pass\-benefit|the\ generous\ strathspey\-pass\-benefits|great\ strathspey\-pass\-benefit|great\ strathspey\-pass\-benefits|fantastic\ strathspey\ pass\ benefit|fantastic\ strathspey\ pass\ benefits|fantastic\ strathspey\-pass\-benefit|fantastic\ strathspey\-pass\-benefits|amazing\ strathspey\-pass\-benefit|amazing\ strathspey\-pass\-benefits|superb\ strathspey\ pass\ benefit|superb\ strathspey\ pass\ benefits|superb\ strathspey\-pass\-benefit|superb\ strathspey\-pass\-benefits|outstanding\ strathspey\-pass\-benefit|outstanding\ strathspey\-pass\-benefits|incredible\ strathspey\ pass\ benefit|incredible\ strathspey\ pass\ benefits|incredible\ strathspey\-pass\-benefit|incredible\ strathspey\-pass\-benefits|strathspey\ pass\ benefit\ provided\ to\ staff|strathspey\ pass\ benefits\ provided\ to\ staff|strathspey\ pass\ benefit\ provided\ to\ employees|strathspey\ pass\ benefits\ provided\ to\ employees|strathspey\ pass\ benefit\ provided\ to\ all\ staff|strathspey\ pass\ benefits\ provided\ to\ all\ staff|strathspey\ pass\ benefit\ provided\ to\ all\ employees|strathspey\ pass\ benefits\ provided\ to\ all\ employees|strathspey\ pass\ benefit\ on\ offer|strathspey\ pass\ benefits\ on\ offer|strathspey\ pass\ benefit\ after\ 30\ days|strathspey\ pass\ benefits\ after\ 30\ days|strathspey\ pass\ benefit\ after\ 60\ days|strathspey\ pass\ benefits\ after\ 60\ days|strathspey\ pass\ benefit\ after\ 90\ days|strathspey\ pass\ benefits\ after\ 90\ days|strathspey\ pass\ benefit\ after\ 3\ months|strathspey\ pass\ benefits\ after\ 3\ months|strathspey\ pass\ benefit\ after\ six\ months|strathspey\ pass\ benefits\ after\ six\ months|strathspey\ pass\ benefits\ worth\ \$500|strathspey\ pass\ benefits\ worth\ \$100|strathspey\ pass\ benefit\ valued\ at\ \$500|strathspey\ pass\ benefits\ valued\ at\ \$500|strathspey\ pass\ benefit\ worth\ 500|strathspey\ pass\ benefits\ worth\ 500|strathspey\ pass\ benefit\ worth\ 500\ dollars|strathspey\ pass\ benefits\ worth\ 500\ dollars|a\ strathspey\ pass\ benefit\ on\ offer|the\ strathspey\ pass\ benefit\ on\ offer|strathspey﻿pass﻿benefit|strathspey﻿pass﻿benefits|strathspey\ pass﻿benefit|strathspey\ pass﻿benefits|strathspey﻿pass\ benefit|plus\ a\ strathspey\ pass\ benefit|plus\ a\ strathspey\ pass\ benefits|plus\ a\ strathspey\-pass\-benefit|plus\ a\ strathspey\-pass\-benefits|also\ a\ strathspey\ pass\ benefit|also\ a\ strathspey\ pass\ benefits|also\ a\ strathspey\-pass\-benefit|also\ a\ strathspey\-pass\-benefits|plus\ the\ strathspey\ pass\ benefit|plus\ the\ strathspey\ pass\ benefits|plus\ the\ strathspey\-pass\-benefit|plus\ the\ strathspey\-pass\-benefits|also\ the\ strathspey\ pass\ benefit|also\ the\ strathspey\ pass\ benefits|also\ the\ strathspey\-pass\-benefit|also\ the\ strathspey\-pass\-benefits|plus\ strathspey\-pass\-benefit|plus\ strathspey\-pass\-benefits|also\ strathspey\-pass\-benefit|also\ strathspey\-pass\-benefits|strathspey\ pass\ benefit\ worth\ up\ to\ \$500|strathspey\ pass\ benefits\ worth\ up\ to\ \$500|strathspey\ pass\ benefit\ worth\ up\ to\ \$100|strathspey\ pass\ benefits\ worth\ up\ to\ \$100|strathspey\ pass\ benefit\ worth\ up\ to\ \$250|strathspey\ pass\ benefits\ worth\ up\ to\ \$250|strathspey\ pass\ benefit\ worth\ up\ to\ \$1000|strathspey\ pass\ benefits\ worth\ up\ to\ \$1000|strathspey\ pass\ benefit\ worth\ up\ to\ 500\ dollars|strathspey\ pass\ benefits\ worth\ up\ to\ 500\ dollars|strathspey\ pass\ benefit\ on\ offer\ now|strathspey\ pass\ benefits\ on\ offer\ now|strathspey\ pass\ benefit\ after\ three\ months|strathspey\ pass\ benefits\ after\ three\ months|strathspey\ pass\ benefit\ after\ 6\ months|strathspey\ pass\ benefits\ after\ 6\ months|strathspey\ pass\ benefit\ after\ one\ year|strathspey\ pass\ benefits\ after\ one\ year|strathspey\ pass\ benefit\ after\ 1\ year|strathspey\ pass\ benefits\ after\ 1\ year|strathspey\ pass\ benefit\ after\ 12\ months|strathspey\ pass\ benefits\ after\ 12\ months|strathspey\ pass\ benefit\ from\ day\ 1|strathspey\ pass\ benefits\ from\ day\ 1|strathspey\ pass\ benefit\ starting\ day\ one|strathspey\ pass\ benefits\ starting\ day\ one|strathspey\ pass\ benefit\ after\ 90\ days\ of\ employment|strathspey\ pass\ benefits\ after\ 90\ days\ of\ employment|strathspey\ pass\ benefit\ provided\ to\ all\ team\ members|strathspey\ pass\ benefits\ provided\ to\ all\ team\ members|strathspey\ pass\ benefits\ for\ all\ team\ members|a\ strathspey\ pass\ benefit\ worth\ \$500|the\ strathspey\ pass\ benefit\ worth\ \$500|a\ strathspey\ pass\ benefits\ on\ offer|the\ strathspey\ pass\ benefits\ on\ offer|a\ strathspey\ pass\ benefit\ on\ offer\ now|the\ strathspey\ pass\ benefit\ on\ offer\ now|plus\ a\ strathspey\ pass\ benefit\ program|also\ a\ strathspey\ pass\ benefit\ program|strathspey\ pass\ benefit\ program\ on\ offer|strathspey\ pass\ benefits\ program\ on\ offer|strathspey\ pass\ benefit\ perk\ on\ offer|strathspey\ pass\ benefits\ perk\ on\ offer|strathspey\ pass\ benefit\ etc|strathspey\ pass\ benefits\ etc|strathspey\ pass\ benefit\ etc\.|strathspey\ pass\ benefits\ etc\.|strathspey\ pass\ benefit\ provided!|strathspey\ pass\ benefits\ provided!|strathspey\ pass\ benefit\ as\ standard|strathspey\ pass\ benefits\ as\ standard|strathspey\ pass\ benefit\ included\ now|strathspey\ pass\ benefits\ included\ now|strathspey\ pass\ benefit\ included\ daily|strathspey\ pass\ benefits\ included\ daily|strathspey\ pass\ benefit\ included\ weekly|strathspey\ pass\ benefits\ included\ weekly|strathspey\ pass\ benefit\ included\ monthly|strathspey\ pass\ benefits\ included\ monthly|strathspey\ pass\ benefit\ included\ today|strathspey\ pass\ benefits\ included\ today|strathspey\ pass\ benefit\ provided\ now|strathspey\ pass\ benefits\ provided\ now|strathspey\ pass\ benefit\ provided\ daily|strathspey\ pass\ benefits\ provided\ daily|strathspey\ pass\ benefit\ provided\ today|strathspey\ pass\ benefits\ provided\ today|a\ strathspey\ pass\ benefit!|a\ strathspey\ pass\ benefits!|the\ strathspey\ pass\ benefit!|a\ strathspey\ pass\ benefit\ included\ now|the\ strathspey\ pass\ benefit\ included\ now|a\ strathspey\ pass\ benefit\ etc|the\ strathspey\ pass\ benefit\ etc|strathspey\-pass\-benefit\ etc|strathspey\-pass\-benefits\ etc|strathspey\-pass\-benefit\ included\ now|strathspey\-pass\-benefits\ included\ now|strathspey\ pass\ benefit\ upon\ hire|strathspey\ pass\ benefits\ upon\ hire|strathspey\ pass\ benefit\ on\ hire|strathspey\ pass\ benefits\ on\ hire|strathspey\ pass\ benefit\ at\ hire|strathspey\ pass\ benefits\ at\ hire|strathspey\ pass\ benefit\ upon\ hiring|strathspey\ pass\ benefits\ upon\ hiring|strathspey\ pass\ benefit\ when\ hired|strathspey\ pass\ benefits\ when\ hired|strathspey\ pass\ benefit\ after\ hiring|strathspey\ pass\ benefits\ after\ hiring|strathspey\ pass\ benefit\ upon\ starting|strathspey\ pass\ benefits\ upon\ starting|strathspey\ pass\ benefit\ on\ starting|strathspey\ pass\ benefits\ on\ starting|strathspey\ pass\ benefit\ upon\ joining\ us|strathspey\ pass\ benefits\ upon\ joining\ us|strathspey\ pass\ benefit\ upon\ employment|strathspey\ pass\ benefits\ upon\ employment|strathspey\ pass\ benefit\ on\ employment|strathspey\ pass\ benefits\ on\ employment|strathspey\ pass\ benefit\ from\ hire|strathspey\ pass\ benefits\ from\ hire|strathspey\ pass\ benefit\ upon\ onboarding|strathspey\ pass\ benefits\ upon\ onboarding|strathspey\ pass\ benefit\ after\ onboarding|strathspey\ pass\ benefits\ after\ onboarding|strathspey\ pass\ benefit\ upon\ acceptance|strathspey\ pass\ benefits\ upon\ acceptance|strathspey\ pass\ benefit\ on\ acceptance|strathspey\ pass\ benefits\ on\ acceptance|a\ strathspey\ pass\ benefit\ upon\ hire|the\ strathspey\ pass\ benefit\ upon\ hire|strathspey\-pass\-benefit\ upon\ hire|strathspey\-pass\-benefits\ upon\ hire|strathspey\ pass\ benefit\ effective\ immediately|strathspey\ pass\ benefits\ effective\ immediately|strathspey\ pass\ benefit\ effective\ on\ hire|strathspey\ pass\ benefits\ effective\ on\ hire|strathspey\ pass\ benefit\ effective\ upon\ hire|strathspey\ pass\ benefits\ effective\ upon\ hire|strathspey\ pass\ benefit\ starting\ immediately|strathspey\ pass\ benefits\ starting\ immediately|strathspey\ pass\ benefit\ available\ immediately|strathspey\ pass\ benefits\ available\ immediately|strathspey\ pass\ benefit\ from\ the\ start|strathspey\ pass\ benefits\ from\ the\ start|strathspey\ pass\ benefit\ right\ away|strathspey\ pass\ benefits\ right\ away|strathspey\ pass\ benefit\ on\ day\ one|strathspey\ pass\ benefits\ on\ day\ one|strathspey\ pass\ benefit\ from\ your\ first\ day|strathspey\ pass\ benefits\ from\ your\ first\ day|strathspey\ pass\ benefit\ on\ your\ first\ day|strathspey\ pass\ benefits\ on\ your\ first\ day|strathspey\ pass\ benefit\ from\ your\ start\ date|strathspey\ pass\ benefits\ from\ your\ start\ date|strathspey\ pass\ benefit\ on\ your\ start\ date|strathspey\ pass\ benefits\ on\ your\ start\ date|strathspey\ pass\ benefit\ upon\ your\ start\ date|strathspey\ pass\ benefits\ upon\ your\ start\ date|strathspey\ pass\ benefit\ effective\ day\ one|strathspey\ pass\ benefits\ effective\ day\ one|strathspey\ pass\ benefit\ starting\ day\ 1|strathspey\ pass\ benefits\ starting\ day\ 1|strathspey\ pass\ benefit\ from\ the\ first\ day|strathspey\ pass\ benefits\ from\ the\ first\ day|a\ strathspey\ pass\ benefit\ effective\ immediately|the\ strathspey\ pass\ benefit\ effective\ immediately|strathspey\-pass\-benefit\ effective\ immediately|strathspey\-pass\-benefits\ effective\ immediately|strathspey\ pass\ benefit\ on\ request|strathspey\ pass\ benefits\ on\ request|strathspey\ pass\ benefit\ upon\ request|strathspey\ pass\ benefits\ upon\ request|strathspey\ pass\ benefit\ by\ request|strathspey\ pass\ benefits\ by\ request|strathspey\ pass\ benefit\ available\ on\ request|strathspey\ pass\ benefits\ available\ on\ request|strathspey\ pass\ benefit\ available\ upon\ request|strathspey\ pass\ benefits\ available\ upon\ request|strathspey\ pass\ benefit\ on\ demand|strathspey\ pass\ benefits\ on\ demand|strathspey\ pass\ benefit\ upon\ demand|strathspey\ pass\ benefits\ upon\ demand|strathspey\ pass\ benefit\ by\ demand|strathspey\ pass\ benefits\ by\ demand|strathspey\ pass\ benefit\ available\ on\ demand|strathspey\ pass\ benefits\ available\ on\ demand|strathspey\ pass\ benefit\ when\ requested|strathspey\ pass\ benefits\ when\ requested|strathspey\ pass\ benefit\ if\ requested|strathspey\ pass\ benefits\ if\ requested|strathspey\ pass\ benefit\ as\ requested|strathspey\ pass\ benefits\ as\ requested|strathspey\ pass\ benefit\ on\ application|strathspey\ pass\ benefits\ on\ application|strathspey\ pass\ benefit\ upon\ application|strathspey\ pass\ benefits\ upon\ application|strathspey\ pass\ benefit\ by\ application|strathspey\ pass\ benefits\ by\ application|strathspey\ pass\ benefit\ when\ you\ apply|strathspey\ pass\ benefits\ when\ you\ apply|a\ strathspey\ pass\ benefit\ on\ request|the\ strathspey\ pass\ benefit\ on\ request|strathspey\-pass\-benefit\ on\ request|strathspey\-pass\-benefits\ on\ request|strathspey\ pass\ benefit\ tax\-free|strathspey\ pass\ benefits\ tax\-free|strathspey\ pass\ benefit\ tax\ free|strathspey\ pass\ benefits\ tax\ free|strathspey\ pass\ benefit\ pre\-tax|strathspey\ pass\ benefits\ pre\-tax|strathspey\ pass\ benefit\ post\-tax|strathspey\ pass\ benefits\ post\-tax|strathspey\ pass\ benefit\ after\ tax|strathspey\ pass\ benefits\ after\ tax|strathspey\ pass\ benefit\ before\ tax|strathspey\ pass\ benefits\ before\ tax|strathspey\ pass\ benefit\ tax\ exempt|strathspey\ pass\ benefits\ tax\ exempt|strathspey\ pass\ benefit\ tax\-exempt|strathspey\ pass\ benefits\ tax\-exempt|strathspey\ pass\ benefit\ grossed\ up|strathspey\ pass\ benefits\ grossed\ up|strathspey\ pass\ benefit\ net\ of\ tax|strathspey\ pass\ benefits\ net\ of\ tax|strathspey\ pass\ benefit\ tax\ advantaged|strathspey\ pass\ benefits\ tax\ advantaged|strathspey\ pass\ benefit\ tax\-advantaged|strathspey\ pass\ benefits\ tax\-advantaged|strathspey\ pass\ benefit\ with\ tax\ relief|strathspey\ pass\ benefits\ with\ tax\ relief|strathspey\ pass\ benefit\ including\ tax\ relief|strathspey\ pass\ benefits\ including\ tax\ relief|strathspey\ pass\ benefit\ tax\ deductible|strathspey\ pass\ benefits\ tax\ deductible|strathspey\ pass\ benefit\ tax\-deductible|strathspey\ pass\ benefits\ tax\-deductible|a\ strathspey\ pass\ benefit\ tax\-free|the\ strathspey\ pass\ benefit\ tax\-free|strathspey\-pass\-benefit\ tax\-free|strathspey\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
