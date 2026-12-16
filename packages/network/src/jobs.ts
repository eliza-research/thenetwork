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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:strongman\ credit\ benefit|strongman\ credit\ benefit\ program|strongman\ credit\ provided\ benefit|strongman\ credit\ allowance\ benefit|strongman\ credit\ stipend\ benefit|strongman\ credit\ coverage\ benefit|strongman\ credit\ perk\ benefit\ program|strongman\ credit\ access\ benefit\ program|strongman\ credit\ benefit\ provided|employee\ strongman\ credit\ benefit|strongman\ credit\ benefits|strongman\ credit\ benefit\ included|strongman\ credit\ benefit\ package|includes\ strongman\ credit\ benefit|free\ strongman\ credit\ benefit|strongman\ credit\ benefit\-program|strongman\-credit\ benefit\-program|strongman\ credit\ benefit\ plan|strongman\ credit\ benefit\ offered|strongman\ credit\ benefits\ program|strongman\ credit\-benefit|strongman\-credit\ benefit|strongman\-credit\-benefit|strongman\ credit\-benefit\ program|strongman\ credit\ benefits\ package|employee\ strongman\ credit\ benefits|strongman\ credit\ benefits\ included|strongman\-credit\ benefits|strongman\ credit\ benefits\ plan|strongman\ credit\ benefits\ offered|includes\ strongman\ credit\ benefits|free\ strongman\ credit\ benefits|a\ strongman\ credit\ benefit|the\ strongman\ credit\ benefit|\(strongman\ credit\ benefit\)|strongman\ credit\ benefit\?|strongman\ credit\ benefit:|strongman–credit\ benefit|a\ strongman\ credit\ benefits|the\ strongman\ credit\ benefits|free\ strongman\ credit\ benefits\ program|free\ strongman\ credit\ benefit\ program|strongman\ credit\ benefit\ available|strongman\ credit\ benefits\ available|our\ strongman\ credit\ benefit|with\ strongman\ credit\ benefit|strongman\ credit–benefit|strongman\ credit\ benefit\ for\ employees|strongman\ credit\ benefits\ for\ employees|strongman\ credit\ benefit\ for\ staff|strongman\ credit\ benefits\ for\ staff|strongman\ credit\ benefit\ for\ all\ staff|strongman\ credit\ benefits\ for\ all\ staff|strongman—credit\ benefit|strongman\ credit—benefit|strongman—credit\ benefits|strongman\ credit—benefits|strongman–credit\ benefits|strongman\ credit–benefits|strongman\ credit\-benefits|strongman\-credit\-benefits|strongman\ credit\-benefits\ program|strongman\-credit\ benefits\ program|strongman\ credit\ benefit\ for\ all\ employees|strongman\ credit\ benefits\ for\ all\ employees|strongman\-credit\ benefit\ program|strongman\-credit\ benefit\ plan|strongman\-credit\ benefits\ plan|strongman\ credit\ benefit\ programs|strongman\ credit\ benefits\ programs|strongman\ credit\ benefits\-program|strongman–credit\ benefit\ program|strongman—credit\ benefit\ program|a\ strongman\ credit\ benefit\ program|the\ strongman\ credit\ benefit\ program|a\ strongman\ credit\ benefits\ program|strongman–credit–benefit|strongman–credit–benefits|strongman—credit—benefit|strongman\ credit\ benefit\ for\ team|strongman\ credit\ benefits\ for\ team|strongman\ credit\ benefit\ for\ the\ team|strongman\ credit\ benefits\ for\ the\ team|including\ strongman\ credit\ benefit|including\ strongman\ credit\ benefits|includes\ a\ strongman\ credit\ benefit|includes\ the\ strongman\ credit\ benefit|including\ a\ strongman\ credit\ benefit|including\ the\ strongman\ credit\ benefit|your\ strongman\ credit\ benefit|strongman\ credit\ benefit\ packages|strongman\ credit\ benefit\ plans|strongman\ credit\ benefits\ packages|strongman\ credit\ benefits\ plans|strongman\ credit\ benefit\ for\ everyone|strongman\ credit\ benefits\ for\ everyone|strongman\ credit\ benefit\ for\ members|strongman\ credit\ benefit\ for\ workers|strongman—credit—benefits|strongman\ credit\ benefit\ for\ colleagues|strongman\ credit\ benefits\ for\ colleagues|strongman\ credit\ benefit\ for\ teammates|strongman\ credit\ benefits\ for\ teammates|strongman\ credit\ benefits\ for\ workers|strongman\ credit\ benefit\ for\ all\ workers|strongman\ credit\ benefit\ for\ personnel|strongman\ credit\ benefits\ for\ personnel|strongman\ credit\ benefit\ for\ all\ members|strongman\ credit\ benefit\ program\ for\ employees|strongman\ credit\ benefits\ program\ for\ employees|strongman\ credit\ benefit\ plan\ for\ staff|strongman\ credit\ benefits\ plan\ for\ staff|strongman\ credit\ benefit\ program\ for\ staff|strongman\ credit\ benefit\ plan\ for\ employees|strongman\ credit\ benefits\ program\ for\ staff|strongman\ credit\ benefits\ plan\ for\ employees|strongman\ credit\ benefit\ for\ our\ staff|strongman\ credit\ benefits\ for\ our\ staff|strongman\ credit\ benefit\ for\ our\ team|strongman\ credit\ benefits\ for\ our\ team|strongman\ credit\ benefit\ for\ our\ employees|employee\ strongman\ credit\ benefit\ program|employee\ strongman\ credit\ benefits\ program|employee\ strongman\ credit\ benefit\ plan|employees\ strongman\ credit\ benefit\ program|staff\ strongman\ credit\ benefit\ program|monthly\ strongman\ credit\ benefit|monthly\ strongman\ credit\ benefits|monthly\ strongman\ credit\ benefit\ program|monthly\ strongman\ credit\ benefits\ program|monthly\ strongman\ credit\ benefit\ plan|monthly\ strongman\ credit\ benefits\ plan|free\ strongman\ credit\ benefit\ plan|free\ strongman\ credit\ benefits\ plan|strongman\ credit\ benefit\ plan\ provided|strongman\ credit\ benefits\ plan\ provided|strongman\ credit\ benefit\ program\ provided|strongman\ credit\ benefit\ package\ provided|our\ strongman\ credit\ benefits|strongman\-credit\ benefit\ for\ staff|strongman\-credit\ benefits\ for\ staff|strongman\-credit\ benefit\ for\ employees|strongman\-credit\ benefit\ for\ team|strongman\-credit\ benefit\ for\ all\ employees|strongman\-credit\ benefit\ for\ all\ staff|strongman\ credit\ benefit\ for\ contractors|strongman\ credit\ benefits\ for\ contractors|strongman\ credit\ benefit\ scheme|strongman\ credit\ benefits\ scheme|a\ strongman\-credit\-benefit|a\ strongman\-credit\ benefit|a\ strongman\ credit\-benefit|the\ strongman\-credit\-benefit|the\ strongman\-credit\ benefits|the\ strongman\ credit\-benefits|the\ strongman\-credit\-benefits|strongman\-credit\ benefits\ programs|strongman\-credit\-benefits\ programs|strongman\ credit\-benefits\ programs|annual\ strongman\ credit\ benefit|annual\ strongman\ credit\ benefits|annual\ strongman\ credit\ benefit\ program|annual\ strongman\ credit\ benefit\ plan|strongman\ credit\ benefit\ for\ interns|strongman\ credit\ benefits\ for\ interns|strongman\ credit\ benefit\ program\ for\ interns|generous\ strongman\ credit\ benefit|generous\ strongman\ credit\ benefits|strongman\ credit\ benefit\ for\ you|strongman\ credit\ benefits\ for\ you|with\ a\ strongman\ credit\ benefit|with\ a\ strongman\ credit\ benefits|strongman\ credit\ benefit\ program\ for\ team|strongman\ credit\ benefits\ program\ for\ team|strongman\ credit\ benefit\ plan\ for\ team|strongman\ credit\ benefits\ plan\ for\ team|strongman\ credit\ benefit\ program\ for\ the\ team|strongman\ credit\ benefit\ plan\ for\ the\ team|strongman\ credit\ benefit\ program\ for\ our\ team|strongman\ credit\ benefit\ plan\ for\ our\ team|strongman\ credit\ benefit\ package\ for\ team|strongman\ credit\ benefits\ package\ for\ team|strongman\ credit\ benefit\ programs\ for\ team|strongman\ credit\ benefit\ plans\ for\ team|strongman\ credit\ benefit\ for\ new\ hires|strongman\ credit\ benefits\ for\ new\ hires|strongman\ credit\ benefit\ program\ for\ new\ hires|quarterly\ strongman\ credit\ benefit|quarterly\ strongman\ credit\ benefits|quarterly\ strongman\ credit\ benefit\ program|quarterly\ strongman\ credit\ benefit\ plan|strongman\ credits\ benefit|strongman\ credits\ benefits|strongman\ credit\ benefit\ monthly|strongman\ credit\ benefits\ monthly|wellness\ strongman\ credit\ benefit|strongman\ credit\ benefit\.\.\.|strongman\ credit\ benefit\ program\ for\ all\ employees|strongman\ credit\ benefit\ plan\ for\ all\ staff|strongman\ credit\ benefit\ package\ for\ employees|strongman\ credit\ benefit\ program\ for\ contractors|strongman\ credit\ benefit\ scheme\ for\ employees|strongman\ credit\ benefit\ for\ all\ team\ members|strongman\ credit\ benefit\ available\ for\ employees|strongman\ credit\ benefit\ included\ for\ staff|strongman\ credit\ benefit\ stipend|strongman\ credit\ benefit\ of\ \$100|strongman\ credit\ benefits\ program\ for\ all\ employees|strongman\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ strongman\ credit\ benefit|free\ monthly\ strongman\ credit\ benefits|monthly\ free\ strongman\ credit\ benefit|free\ weekly\ strongman\ credit\ benefit|free\ annual\ strongman\ credit\ benefit|free\ quarterly\ strongman\ credit\ benefit|weekly\ strongman\ credit\ benefit|weekly\ strongman\ credit\ benefits|daily\ strongman\ credit\ benefit|daily\ strongman\ credit\ benefits|generous\ strongman\ credit\ benefit\ program|generous\ strongman\ credit\ benefits\ program|generous\ strongman\ credit\ benefit\ plan|generous\ strongman\ credit\ benefit\ package|monthly\ strongman\ credit\ benefit\ package|monthly\ strongman\ credit\ benefits\ package|annual\ strongman\ credit\ benefit\ package|quarterly\ strongman\ credit\ benefit\ package|weekly\ strongman\ credit\ benefit\ package|monthly\ strongman\ credit\ stipend\ benefit|strongman\ credit\ benefit\ entitlement|strongman\ credit\ benefits\ entitlement|strongman\ credit\ benefit\ offer|strongman\ credit\ benefits\ offer|strongman\ credit\ benefit\ perk|strongman\ credit\ benefits\ perk|strongman\ credit\ benefit\ available\ for\ staff|strongman\ credit\ benefit\ \(included\)|strongman\ credit\ benefits\ \(included\)|free\ strongman\ credit\ benefit\ for\ staff|free\ strongman\ credit\ benefits\ for\ staff|free\ strongman\ credit\ benefit\ for\ employees|free\ strongman\ credit\ benefits\ for\ employees|free\ strongman\ credit\ benefit\ for\ team|free\ strongman\ credit\ benefit\ for\ all\ staff|free\ strongman\ credit\ benefit\ for\ our\ staff|free\ strongman\ credit\ benefit\ for\ our\ team|our\ strongman\ credit\ benefit\ program|our\ strongman\ credit\ benefits\ program|our\ strongman\ credit\ benefit\ plan|our\ strongman\ credit\ benefits\ plan|our\ strongman\ credit\ benefit\ package|our\ strongman\ credit\ benefits\ package|your\ strongman\ credit\ benefit\ program|your\ strongman\ credit\ benefit\ plan|strongman\ credit\ benefit\ for\ remote\ staff|strongman\ credit\ benefits\ for\ remote\ staff|strongman\ credit\ benefit\ for\ remote\ employees|strongman\ credit\ benefits\ for\ remote\ employees|strongman\ credit\ benefit\ for\ remote\ team|strongman\ credit\ benefit\ for\ remote\ workers|strongman\ credit\ benefit\ for\ remote\ team\ members|remote\ strongman\ credit\ benefit|remote\ strongman\ credit\ benefits|remote\ strongman\ credit\ benefit\ program|strongman\ credit\ benefit\ for\ hybrid\ staff|strongman\ credit\ benefit\ for\ hybrid\ employees|hybrid\ strongman\ credit\ benefit|strongman\ credit\ benefit\ for\ on\-site\ staff|staff\ strongman\ credit\ benefit|staff\ strongman\ credit\ benefits|strongman\ credit\ benefit\ schemes|strongman\ credit\ benefits\ schemes|strongman\ credit\ benefit\ of\ \$50|strongman\ credit\ benefits\ of\ \$50|strongman\ credit\ benefit\ of\ \$25|strongman\ credit\ benefit\ of\ \$200|monthly\ free\ strongman\ credit\ benefits|free\ monthly\ strongman\ credit\ benefit\ program|with\ strongman\ credit\ benefits|with\ the\ strongman\ credit\ benefit|with\ the\ strongman\ credit\ benefits|our\ strongman\ credit\ benefit\ for\ staff|our\ strongman\ credit\ benefits\ for\ staff|our\ strongman\ credit\ benefit\ for\ employees|our\ strongman\ credit\ benefit\ for\ team|your\ strongman\ credit\ benefit\ for\ staff|strongman\ credit\ benefits\ provided|strongman\ credit\ benefit\ provided\ for\ staff|weekly\ strongman\ credit\ benefit\ program|weekly\ strongman\ credit\ benefits\ program|weekly\ strongman\ credit\ benefit\ plan|daily\ strongman\ credit\ benefit\ program|strongman\ credit\ benefit\ for\ part\-timers|strongman\ credit\ benefits\ for\ part\-timers|strongman\ credit\ benefit\ for\ part\-time\ staff|strongman\ credit\ benefit\ for\ full\-time\ staff|complimentary\ strongman\ credit\ benefit|complimentary\ strongman\ credit\ benefits|strongman\ credit\ benefit\ for\ vendors|strongman\ credit\ benefits\ for\ vendors|strongman\ credit\ benefit\ onsite|strongman\ credit\ benefits\ onsite|strongman\ credit\ benefit\ on\-site|strongman\ credit\ benefit\ for\ seasonal\ staff|strongman\ credit\ benefits\ for\ seasonal\ staff|strongman\ credit\ benefit\ for\ temporary\ staff|strongman\ credit\ benefits\ for\ temporary\ staff|strongman\ credit\ benefit\ for\ contract\ staff|strongman\ credit\ benefits\ for\ contract\ staff|strongman\ credit\ benefits\ for\ on\-site\ staff|strongman\ credit\ benefits\ for\ on\-site\ employees|strongman\ credit\ benefits\ for\ hybrid\ staff|strongman\ credit\ benefits\ for\ hybrid\ employees|strongman\ credit\ benefit\ for\ hybrid\ team|strongman\ credit\ benefits\ for\ hybrid\ team|strongman\ credit\ benefits\ for\ remote\ workers|strongman\ credit\ benefit\ for\ on\-site\ team|strongman\ credit\ benefits\ for\ on\-site\ team|strongman\ credit\ benefit\ for\ on\-site\ workers|strongman\ credit\ benefits\ for\ on\-site\ workers|strongman\ credit\ benefit\ included\ for\ everyone|strongman\ credit\ benefits\ included\ for\ everyone|strongman\ credit\ benefit\ \(free\)|strongman\ credit\ benefits\ \(free\)|strongman\ credit\ benefit\ for\ seasonal\ employees|strongman\ credit\ benefit\ for\ temporary\ employees|seasonal\ strongman\ credit\ benefit|temporary\ strongman\ credit\ benefit|strongman\ credit\ benefit\ for\ seasonal\ workers|strongman\ credit\ benefits\ for\ seasonal\ workers|strongman\ credit\ benefit\ for\ contract\ workers|strongman\ credit\ benefits\ for\ contract\ workers|strongman\ credit\ benefit\ for\ hybrid\ workers|strongman\ credit\ benefits\ for\ hybrid\ workers|strongman\ credit\ benefits\ for\ all\ workers|strongman\ credit\ benefit\ options|strongman\ credit\ benefits\ options|strongman\ credit\ benefit\ option|strongman\ credit\ benefit\ for\ volunteers|strongman\ credit\ benefits\ for\ volunteers|strongman\ credit\ benefits\?|strongman\ credit\ benefits:|strongman\ credit\ benefits\.|strongman\ credit\ benefits!|strongman\ credit\ benefits\)|strongman\ credit\ benefit\ included\ for\ all|employees\ strongman\ credit\ benefit|employees\ strongman\ credit\ benefits|a\ strongman\ credit\ benefit\ for\ employees|a\ strongman\ credit\ benefit\ for\ staff|the\ strongman\ credit\ benefit\ for\ employees|the\ strongman\ credit\ benefit\ for\ staff|strongman\ credit\ benefit\ for\ the\ whole\ team|strongman\ credit\ benefits\ for\ the\ whole\ team|strongman\ credit\ benefit\ for\ everybody|strongman\ credit\ benefits\ for\ everybody|paid\ strongman\ credit\ benefit|paid\ strongman\ credit\ benefits|strongman\ credit\ benefit\ reimbursement|strongman\ credit\ benefits\ reimbursement|strongman\ credit\ benefit\ for\ new\ staff|strongman\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ strongman\ credit\ benefit|includes\ generous\ strongman\ credit\ benefit|strongman\ credit\ benefit\ for\ new\ employees|strongman\ credit\ benefits\ for\ new\ employees|strongman\ credit\ benefit\ for\ all|strongman\ credit\ benefits\ for\ all|strongman\ credit\ benefit\ for\ the\ staff|strongman\ credit\ benefits\ for\ the\ staff|strongman\ credit\ benefit\ for\ the\ employees|strongman\ credit\ benefits\ for\ the\ employees|strongman\ credit\ benefit\ for\ people|strongman\ credit\ benefits\ for\ people|strongman\ credit\ benefit\ for\ the\ office|strongman\ credit\ benefits\ for\ the\ office|offers\ strongman\ credit\ benefit|offers\ strongman\ credit\ benefits|strongman\ credit\ benefit\ at\ no\ cost|strongman\ credit\ benefits\ at\ no\ cost|strongman\ credit\ benefit\ annually|strongman\ credit\ benefits\ annually|strongman\ credit\ benefit\ yearly|strongman\ credit\ benefits\ yearly|strongman\ credit\ benefit\ for\ staff\ members|strongman\ credit\ benefits\ for\ staff\ members|strongman\ credit\ benefit\ of\ \$75|strongman\ credit\ benefit\ of\ \$150|strongman\ credit\ benefit\ of\ \$1000|yearly\ strongman\ credit\ benefit|yearly\ strongman\ credit\ benefits|we\ offer\ a\ strongman\ credit\ benefit|we\ offer\ strongman\ credit\ benefit|strongman\ credit\ benefit\ applies|strongman\ credit\ benefits\ apply|strongman\ credit\ benefit\ eligibility|strongman\ credit\ benefits\ eligibility|strongman\ credit\ benefit\ for\ freelancers|strongman\ credit\ benefits\ for\ freelancers|strongman\ credit\ benefit\ for\ gig\ workers|strongman\ credit\ benefit\ for\ shift\ workers|strongman\ credit\ benefit\ for\ night\ staff|strongman\ credit\ benefit\ for\ weekend\ staff|strongman\ credit\ benefit\ for\ hourly\ staff|strongman\ credit\ benefit\ for\ managers|strongman\ credit\ benefit\ for\ directors|strongman\ credit\ benefit\ for\ drivers|strongman\ credit\ benefit\ for\ nurses|strongman\ credit\ benefit\ for\ trainees|strongman\ credit\ benefit\ for\ part\-time\ workers|strongman\ credit\ benefits\ for\ part\-time\ workers|strongman\ credit\ benefit\ for\ full\-time\ workers|strongman\ credit\ benefits\ for\ full\-time\ workers|strongman\ credit\ benefit\ for\ our\ contractors|strongman\ credit\ benefits\ for\ our\ contractors|strongman\ credit\ benefit\ of\ \$250|strongman\ credit\ benefit\ of\ \$300|strongman\ credit\ benefit\ worth\ \$100|strongman\ credit\ benefit\ worth\ \$500|strongman\ credit\ benefit\ up\ to\ \$100|strongman\ credit\ benefits\ up\ to\ \$100|strongman\ credit\ benefit\ \(monthly\)|strongman\ credit\ benefits\ \(monthly\)|strongman\ credit\ benefit\ \(remote\)|strongman\ credit\ benefit\ \(for\ employees\)|strongman\ credit\ benefit\ subsidy|strongman\ credit\ benefit\ discount|strongman\ credit\ benefit\ voucher|subsidized\ strongman\ credit\ benefit|subsidized\ strongman\ credit\ benefits|company\ strongman\ credit\ benefit|company\ strongman\ credit\ benefits|strongman\ credit\ benefit\ –\ program|strongman\ credit\ benefit\ –\ included|strongman\ credit\ benefit!!|strongman\ credit\ benefits!!|strongman\ credit\ benefit!\?|strongman\ credit\ benefit\ for\ students|strongman\ credit\ benefits\ for\ students|strongman\ credit\ benefit\ for\ learners|strongman\ credit\ benefits\ for\ learners|strongman\ credit\ benefit\ for\ pupils|strongman\ credit\ benefit\ for\ teachers|strongman\ credit\ benefit\ for\ parents|strongman\ credit\ benefit\ for\ graduates|strongman\ credit\ benefit\ for\ alumni|strongman\ credit\ benefit\ for\ a\ student|student\ strongman\ credit\ benefit|student\ strongman\ credit\ benefits|strongman\ credit\ benefit\ credit|strongman\ credit\ benefits\ credit|strongman\ credit\ benefit\ credits|strongman\ credit\ benefit\ worth\ \$250|strongman\ credit\ benefits\ worth\ \$250|strongman\ credit\ benefit\ worth\ \$50|strongman\ credit\ benefit\ worth\ \$200|strongman\ credit\ benefit\ worth\ \$75|strongman\ credit\ benefit\ worth\ \$150|strongman\ credit\ benefit\ of\ \$500|strongman\ credit\ benefits\ of\ \$500|strongman\ credit\ benefit\ up\ to\ \$250|strongman\ credit\ benefits\ up\ to\ \$250|strongman\ credit\ benefit\ allowance|strongman\ credit\ benefits\ allowance|strongman\ credit\ benefit\ cashback|strongman\ credit\ benefit\ rebate|strongman\ credit\ benefit\ refund|strongman\ credit\ benefit\-programs|strongman\ credit\ benefits\-programs|strongman\ credit\ benefit\-plans|strongman\ credit\ benefit\-packages|strongman\ credit\ benefit–program|strongman\ credit\ benefit–programs|strongman\ credit\ benefit–plan|strongman\ credit\ benefit–plans|strongman\ credit\ benefit–package|strongman\ credit\ benefit–packages|strongman\ credit\ benefits–program|strongman\ credit\ benefits–programs|strongman\ credit\ benefit—program|strongman\ credit\ benefit—programs|strongman\ credit\ benefit—plan|strongman\ credit\ benefit—package|strongman\ credit\ benefit\ \(staff\)|strongman\ credit\ benefits\ \(staff\)|strongman\ credit\ benefit\ \(employees\)|strongman\ credit\ benefit\ \(team\)|strongman\ credit\ benefit\ \(all\ staff\)|strongman\ credit\ benefit\ \(everyone\)|strongman\ credit\ benefit\ \(for\ staff\)|no\ strongman\ credit\ benefit|no\ strongman\ credit\ benefits|strongman\ credit\ benefit\ policy|strongman\ credit\ benefits\ policy|strongman\ credit\ benefit\ policies|strongman\ credit\ benefits–plan|strongman\ credit\ benefits–plans|strongman\ credit\ benefits–package|strongman\ credit\ benefits–packages|strongman\ credit\ benefits—program|strongman\ credit\ benefits—programs|strongman\ credit\ benefits—plan|strongman\ credit\ benefits—plans|strongman\ credit\ benefits—package|strongman\ credit\ benefits—packages|strongman\ credit\ benefit—plans|strongman\ credit\ benefit—packages|strongman\ credit\ benefit\-perk|strongman\ credit\ benefit\-perks|strongman\ credit\ benefits\-perk|strongman\ credit\ benefit\-scheme|strongman\ credit\ benefit\-schemes|strongman\ credit\ benefit\-option|strongman\ credit\ benefit\-options|strongman\ credit\ benefit\-policy|strongman\ credit\ benefit\-policies|strongman\ credit\ benefit\-entitlement|strongman\ credit\ benefit\-reimbursement|strongman\ credit\ benefit\-stipend|strongman\ credit\ benefit\-allowance|a\ strongman\ credit\ benefit\ plan|a\ strongman\ credit\ benefit\ plans|a\ strongman\ credit\ benefit\ package|a\ strongman\ credit\ benefit\ packages|a\ strongman\ credit\ benefits\ plan|a\ strongman\ credit\ benefits\ package|a\ strongman\ credit\ benefit\ perk|a\ strongman\ credit\ benefit\ scheme|a\ strongman\ credit\ benefit\ policy|the\ strongman\ credit\ benefit\ plan|the\ strongman\ credit\ benefit\ package|the\ strongman\ credit\ benefits\ plan|the\ strongman\ credit\ benefits\ package|the\ strongman\ credit\ benefit\ perk|the\ strongman\ credit\ benefit\ scheme|strongman\ credit\ benefit\ today|strongman\ credit\ benefits\ today|strongman\ credit\ benefit\ now|strongman\ credit\ benefits\ now|strongman\ credit\ benefit\ plan\ today|strongman\ credit\ benefit\ program\ today|strongman\ credit\ benefit\ of\ \$400|strongman\ credit\ benefits\ of\ \$400|strongman\ credit\ benefit\ worth\ \$400|strongman\ credit\ benefits\ worth\ \$400|strongman\ credit\ benefit\ up\ to\ \$400|strongman\ credit\ benefits\ up\ to\ \$400|strongman\ credit\ benefit\ of\ \$600|strongman\ credit\ benefits\ of\ \$600|strongman\ credit\ benefit\ worth\ \$600|strongman\ credit\ benefits\ worth\ \$600|strongman\ credit\ benefit\ up\ to\ \$600|strongman\ credit\ benefits\ up\ to\ \$600|strongman\ credit\ benefit\ of\ \$800|strongman\ credit\ benefits\ of\ \$800|strongman\ credit\ benefit\ worth\ \$800|strongman\ credit\ benefits\ worth\ \$800|strongman\ credit\ benefit\ up\ to\ \$800|strongman\ credit\ benefits\ up\ to\ \$800|strongman\ credit\ benefit\ for\ dads|strongman\ credit\ benefits\ for\ dads|strongman\ credit\ benefit\ for\ fathers|strongman\ credit\ benefits\ for\ fathers|strongman\ credit\ benefits\ for\ parents|strongman\ credit\ benefit\ for\ crew|strongman\ credit\ benefits\ for\ crew|strongman\ credit\ benefit\ for\ aides|strongman\ credit\ benefits\ for\ aides|strongman\ credit\ benefit\ for\ temps|strongman\ credit\ benefits\ for\ temps|strongman\ credit\ benefit\ for\ helpers|strongman\ credit\ benefits\ for\ helpers|strongman\ credit\ benefit\ for\ apprentices|strongman\ credit\ benefits\ for\ apprentices|strongman\ credit\ benefit\ for\ applicants|strongman\ credit\ benefits\ for\ applicants|strongman\ credit\ benefit\ for\ candidates|strongman\ credit\ benefits\ for\ candidates|strongman\ credit\ benefit\ for\ executives|strongman\ credit\ benefits\ for\ executives|strongman\ credit\ benefit\ bonus|strongman\ credit\ benefits\ bonus|strongman\ credit\ benefit\ grant|strongman\ credit\ benefits\ grant|strongman\ credit\ benefit\ points|strongman\ credit\ benefits\ points|strongman\ credit\ benefit\ reward|strongman\ credit\ benefits\ reward|strongman\ credit\ benefit\ coverage|strongman\ credit\ benefits\ coverage|strongman\ credit\ benefit\ fund|strongman\ credit\ benefits\ fund|strongman\ credit\ benefit\ support|strongman\ credit\ benefits\ support|additional\ strongman\ credit\ benefit|additional\ strongman\ credit\ benefits|extra\ strongman\ credit\ benefit|extra\ strongman\ credit\ benefits|strongman\ credit\ benefit\ \$400|strongman\ credit\ benefits\ \$400|strongman\ credit\ benefit\ \$600|strongman\ credit\ benefits\ \$600|strongman\ credit\ benefit\ \$800|strongman\ credit\ benefits\ \$800|strongman\ credit\ benefit\ \$900|strongman\ credit\ benefits\ \$900|strongman\ credit\ benefit\ of\ \$900|strongman\ credit\ benefits\ of\ \$900|strongman\ credit\ benefit\ worth\ \$900|strongman\ credit\ benefits\ worth\ \$900|strongman\ credit\ benefit\ up\ to\ \$900|strongman\ credit\ benefits\ up\ to\ \$900|strongman\ credit\ benefit\ for\ moms|strongman\ credit\ benefits\ for\ moms|strongman\ credit\ benefit\ for\ mothers|strongman\ credit\ benefits\ for\ mothers|strongman\ credit\ benefit\ for\ kids|strongman\ credit\ benefits\ for\ kids|strongman\ credit\ benefit\ for\ children|strongman\ credit\ benefits\ for\ children|strongman\ credit\ benefit\ for\ seniors|strongman\ credit\ benefits\ for\ seniors|strongman\ credit\ benefit\ for\ retirees|strongman\ credit\ benefits\ for\ retirees|strongman\ credit\ benefit\ for\ veterans|strongman\ credit\ benefits\ for\ veterans|strongman\ credit\ benefit\ for\ spouses|strongman\ credit\ benefits\ for\ spouses|strongman\ credit\ benefit\ for\ partners|strongman\ credit\ benefits\ for\ partners|strongman\ credit\ benefit\ for\ families|strongman\ credit\ benefits\ for\ families|strongman\ credit\ benefit\ for\ dependents|strongman\ credit\ benefits\ for\ dependents|strongman\ credit\ benefit\ card|strongman\ credit\ benefits\ card|strongman\ credit\ benefit\ pass|strongman\ credit\ benefits\ pass|strongman\ credit\ benefit\ access|strongman\ credit\ benefits\ access|strongman\ credit\ benefit\ entry|strongman\ credit\ benefits\ entry|strongman\ credit\ benefit\ \$1000|strongman\ credit\ benefits\ \$1000|strongman\ credit\ benefit\ worth\ \$1000|strongman\ credit\ benefits\ worth\ \$1000|strongman\ credit\ benefit\ up\ to\ \$1000|strongman\ credit\ benefits\ up\ to\ \$1000|strongman\ credit\ benefit\ \$125|strongman\ credit\ benefits\ \$125|strongman\ credit\ benefit\ \$175|strongman\ credit\ benefits\ \$175|strongman\ credit\ benefit\ for\ grandparents|strongman\ credit\ benefits\ for\ grandparents|strongman\ credit\ benefit\ for\ toddlers|strongman\ credit\ benefits\ for\ toddlers|strongman\ credit\ benefit\ for\ infants|strongman\ credit\ benefits\ for\ infants|strongman\ credit\ benefit\ for\ babies|strongman\ credit\ benefits\ for\ babies|strongman\ credit\ benefit\ for\ teens|strongman\ credit\ benefits\ for\ teens|strongman\ credit\ benefit\ for\ teenagers|strongman\ credit\ benefits\ for\ teenagers|strongman\ credit\ benefit\ for\ adults|strongman\ credit\ benefits\ for\ adults|strongman\ credit\ benefit\ for\ women|strongman\ credit\ benefits\ for\ women|strongman\ credit\ benefit\ for\ men|strongman\ credit\ benefits\ for\ men|strongman\ credit\ benefit\ for\ girls|strongman\ credit\ benefits\ for\ girls|strongman\ credit\ benefit\ for\ boys|strongman\ credit\ benefits\ for\ boys|strongman\ credit\ benefit\ ticket|strongman\ credit\ benefits\ ticket|strongman\ credit\ benefits\ voucher|strongman\ credit\ benefit\ membership|strongman\ credit\ benefits\ membership|strongman\ credit\ benefit\ subscription|strongman\ credit\ benefits\ subscription|strongman\ credit\ benefit\ \$1500|strongman\ credit\ benefits\ \$1500|strongman\ credit\ benefit\ worth\ \$1500|strongman\ credit\ benefits\ worth\ \$1500|strongman\ credit\ benefit\ up\ to\ \$1500|strongman\ credit\ benefits\ up\ to\ \$1500|strongman\ credit\ benefit\ \$225|strongman\ credit\ benefits\ \$225|strongman\ credit\ benefit\ \$275|strongman\ credit\ benefits\ \$275|strongman\ credit\ benefit\ is\ included|strongman\ credit\ benefits\ are\ included|strongman\ credit\ benefit\ is\ provided|strongman\ credit\ benefits\ are\ provided|strongman\ credit\ benefit\ \-\ included|strongman\ credit\ benefits\ \-\ included|strongman\ credit\ benefit\ \-\ provided|strongman\ credit\ benefits\ \-\ provided|a\ monthly\ strongman\ credit\ benefit|a\ monthly\ strongman\ credit\ benefits|the\ monthly\ strongman\ credit\ benefit|strongman\ credit\ benefit\ per\ month|strongman\ credit\ benefits\ per\ month|strongman\ credit\ benefit\ per\ year|strongman\ credit\ benefits\ per\ year|strongman\ credit\ benefit\ \(worth\ \$100\)|strongman\ credit\ benefits\ \(worth\ \$100\)|strongman\ credit\ benefit\ \&\ more|strongman\ credit\ benefits\ \&\ more|strongman\ credit\ benefit\ from\ day\ one|strongman\ credit\ benefits\ from\ day\ one|strongman\ credit\ benefit\ for\ every\ employee|strongman\ credit\ benefits\ for\ every\ employee|strongman\ credit\ benefit\ for\ each\ employee|strongman\ credit\ benefits\ for\ each\ employee|strongman\ credit\ benefit\ for\ every\ worker|strongman\ credit\ benefits\ for\ every\ worker|strongman\ credit\ benefit\ for\ each\ worker|strongman\ credit\ benefits\ for\ each\ worker|strongman\ credit\ benefit\ for\ employee|strongman\ credit\ benefits\ for\ employee|strongman\ credit\ benefit\ for\ worker|strongman\ credit\ benefits\ for\ worker|strongman\ credit\ benefit\ for\ all\ the\ staff|strongman\ credit\ benefits\ for\ all\ the\ staff|strongman\ credit\ benefit\ for\ all\ the\ employees|strongman\ credit\ benefits\ for\ all\ the\ employees|strongman\ credit\ benefit\ perks|strongman\ credit\ benefits\ perks|strongman\ credit\ benefit\ weekly|strongman\ credit\ benefits\ weekly|strongman\ credit\ benefit\ \$700|strongman\ credit\ benefits\ \$700|strongman\ credit\ benefit\ \$500|strongman\ credit\ benefits\ \$500|strongman\ credit\ benefit\ worth\ \$950|strongman\ credit\ benefits\ worth\ \$950|strongman\ credit\ benefit\ worth\ \$700|strongman\ credit\ benefits\ worth\ \$700|strongman\ credit\ benefit\ up\ to\ \$700|strongman\ credit\ benefits\ up\ to\ \$700|strongman\ credit\ benefit\ for\ sons|strongman\ credit\ benefits\ for\ sons|strongman\ credit\ benefit\ for\ daughters|strongman\ credit\ benefits\ for\ daughters|strongman\ credit\ benefit\ for\ siblings|strongman\ credit\ benefits\ for\ siblings|strongman\ credit\ benefit\ for\ brothers|strongman\ credit\ benefits\ for\ brothers|strongman\ credit\ benefit\ for\ sisters|strongman\ credit\ benefits\ for\ sisters|strongman\ credit\ benefit\ for\ husbands|strongman\ credit\ benefits\ for\ husbands|strongman\ credit\ benefit\ for\ wives|strongman\ credit\ benefits\ for\ wives|strongman\ credit\ benefit\ for\ grandchildren|strongman\ credit\ benefits\ for\ grandchildren|strongman\ credit\ benefit\ for\ nieces|strongman\ credit\ benefits\ for\ nieces|strongman\ credit\ benefit\ for\ nephews|strongman\ credit\ benefits\ for\ nephews|strongman\ credit\ benefit\ for\ uncles|strongman\ credit\ benefits\ for\ uncles|strongman\ credit\ benefit\ for\ aunts|strongman\ credit\ benefits\ for\ aunts|strongman\ credit\ benefit\ for\ cousins|strongman\ credit\ benefits\ for\ cousins|strongman\ credit\ benefit\ wallet|strongman\ credit\ benefits\ wallet|strongman\ credit\ benefit\ gift|strongman\ credit\ benefits\ gift|strongman\ credit\ benefit\ coupon|strongman\ credit\ benefits\ coupon|strongman\ credit\ benefit\ deal|strongman\ credit\ benefits\ deal|strongman\ credit\ benefit\ credit\ card|strongman\ credit\ benefits\ credit\ card|strongman\ credit\ benefit\ gift\ card|strongman\ credit\ benefits\ gift\ card|strongman\ credit\ benefit\ \$2000|strongman\ credit\ benefits\ \$2000|strongman\ credit\ benefit\ worth\ \$2000|strongman\ credit\ benefits\ worth\ \$2000|strongman\ credit\ benefit\ up\ to\ \$2000|strongman\ credit\ benefits\ up\ to\ \$2000|strongman\ credit\ benefit\ \$325|strongman\ credit\ benefits\ \$325|strongman\ credit\ benefit\ \$375|strongman\ credit\ benefits\ \$375|strongman\ credit\ benefit…|strongman\ credit\ benefits…|strongman\ credit\ benefit\ …|strongman\ credit\ benefits\ …|strongman\ credit\ benefit\-|strongman\ credit\ benefits\-|strongman\ credit\ benefit\ \-|strongman\ credit\ benefits\ \-|strongman\ credit\ benefit–|strongman\ credit\ benefits–|strongman\ credit\ benefit—|strongman\ credit\ benefits—|strongman\ credit\ benefit\ wallet\ for\ employees|strongman\ credit\ benefits\ wallet\ for\ employees|strongman\ credit\ benefit\ wallet\ for\ staff|strongman\ credit\ benefits\ wallet\ for\ staff|strongman\ credit\ benefit\ for\ in\-laws|strongman\ credit\ benefits\ for\ in\-laws|strongman\ credit\ benefit\ for\ stepchildren|strongman\ credit\ benefits\ for\ stepchildren|strongman\ credit\ benefit\ for\ stepkids|strongman\ credit\ benefits\ for\ stepkids|strongman\ credit\ benefit\ for\ foster\ children|strongman\ credit\ benefits\ for\ foster\ children|strongman\ credit\ benefit\ for\ adopted\ children|strongman\ credit\ benefits\ for\ adopted\ children|strongman\ credit\ benefit\ for\ godchildren|strongman\ credit\ benefits\ for\ godchildren|strongman\ credit\ benefit\ for\ grandsons|strongman\ credit\ benefits\ for\ grandsons|strongman\ credit\ benefit\ for\ granddaughters|strongman\ credit\ benefits\ for\ granddaughters|strongman\ credit\ benefit\ for\ great\-grandchildren|strongman\ credit\ benefits\ for\ great\-grandchildren|strongman\ credit\ benefit\ for\ parents\-in\-law|strongman\ credit\ benefits\ for\ parents\-in\-law|strongman\ credit\ benefit\ for\ mothers\-in\-law|strongman\ credit\ benefits\ for\ mothers\-in\-law|strongman\ credit\ benefit\ for\ fathers\-in\-law|strongman\ credit\ benefits\ for\ fathers\-in\-law|strongman\ credit\ benefit\ for\ sisters\-in\-law|strongman\ credit\ benefits\ for\ sisters\-in\-law|strongman\ credit\ benefit\ for\ brothers\-in\-law|strongman\ credit\ benefits\ for\ brothers\-in\-law|strongman\ credit\ benefit\ check|strongman\ credit\ benefits\ check|strongman\ credit\ benefit\ payout|strongman\ credit\ benefits\ payout|strongman\ credit\ benefit\ app|strongman\ credit\ benefits\ app|strongman\ credit\ benefit\ portal|strongman\ credit\ benefits\ portal|strongman\ credit\ benefit\ account|strongman\ credit\ benefits\ account|strongman\ credit\ benefit\ balance|strongman\ credit\ benefits\ balance|strongman\ credit\ benefit\ \$2500|strongman\ credit\ benefits\ \$2500|strongman\ credit\ benefit\ worth\ \$2500|strongman\ credit\ benefits\ worth\ \$2500|strongman\ credit\ benefit\ up\ to\ \$2500|strongman\ credit\ benefits\ up\ to\ \$2500|strongman\ credit\ benefit\ \$100|strongman\ credit\ benefits\ \$100|strongman\ credit\ benefit\ \$425|strongman\ credit\ benefits\ \$425|strongman\ credit\ benefit\ \$475|strongman\ credit\ benefits\ \$475|strongman\ credit\ benefit\ each\ month|strongman\ credit\ benefits\ each\ month|strongman\ credit\ benefit\ every\ month|strongman\ credit\ benefits\ every\ month|strongman\ credit\ benefit\ each\ year|strongman\ credit\ benefits\ each\ year|strongman\ credit\ benefit\ every\ year|strongman\ credit\ benefits\ every\ year|strongman\ credit\ benefit\ each\ week|strongman\ credit\ benefits\ each\ week|strongman\ credit\ benefit\ every\ week|strongman\ credit\ benefits\ every\ week|strongman\ credit\ benefit\ each\ day|strongman\ credit\ benefits\ each\ day|strongman\ credit\ benefit\ every\ day|strongman\ credit\ benefits\ every\ day|strongman\ credit\ benefit\ per\ week|strongman\ credit\ benefits\ per\ week|strongman\ credit\ benefit\ per\ day|strongman\ credit\ benefits\ per\ day|strongman\ credit\ benefit;|strongman\ credit\ benefits;|strongman\ credit\ benefit,|strongman\ credit\ benefits,|strongman\ credit\ benefit\ check\ for\ employees|strongman\ credit\ benefits\ check\ for\ employees|strongman\ credit\ benefit\ account\ for\ staff|strongman\ credit\ benefits\ account\ for\ staff|free\ strongman\ credit\ benefits\ for\ all\ staff|free\ strongman\ credit\ benefit\ for\ all\ employees|free\ strongman\ credit\ benefits\ for\ all\ employees|free\ strongman\ credit\ benefits\ for\ team|free\ strongman\ credit\ benefit\ for\ volunteers|free\ strongman\ credit\ benefits\ for\ volunteers|free\ strongman\ credit\ benefit\ for\ workers|free\ strongman\ credit\ benefits\ for\ workers|free\ strongman\ credit\ benefit\ for\ everyone|free\ strongman\ credit\ benefits\ for\ everyone|free\ strongman\ credit\ benefit\ for\ team\ members|free\ strongman\ credit\ benefits\ for\ team\ members|free\ strongman\ credit\ benefit\ for\ colleagues|free\ strongman\ credit\ benefits\ for\ colleagues|includes\ strongman\ credit\ benefit\ for\ staff|includes\ strongman\ credit\ benefits\ for\ staff|includes\ strongman\ credit\ benefit\ for\ employees|includes\ strongman\ credit\ benefits\ for\ employees|includes\ strongman\ credit\ benefit\ for\ all\ staff|includes\ strongman\ credit\ benefits\ for\ all\ staff|includes\ strongman\ credit\ benefit\ for\ all\ employees|includes\ strongman\ credit\ benefits\ for\ all\ employees|includes\ strongman\ credit\ benefit\ for\ team|includes\ strongman\ credit\ benefits\ for\ team|includes\ strongman\ credit\ benefit\ for\ volunteers|includes\ strongman\ credit\ benefits\ for\ volunteers|includes\ strongman\ credit\ benefit\ for\ workers|includes\ strongman\ credit\ benefits\ for\ workers|includes\ strongman\ credit\ benefit\ for\ everyone|includes\ strongman\ credit\ benefits\ for\ everyone|includes\ strongman\ credit\ benefit\ for\ team\ members|includes\ strongman\ credit\ benefits\ for\ team\ members|includes\ strongman\ credit\ benefit\ for\ colleagues|includes\ strongman\ credit\ benefits\ for\ colleagues|with\ strongman\ credit\ benefit\ for\ staff|with\ strongman\ credit\ benefits\ for\ staff|with\ strongman\ credit\ benefit\ for\ employees|with\ strongman\ credit\ benefits\ for\ employees|with\ strongman\ credit\ benefit\ for\ all\ staff|with\ strongman\ credit\ benefits\ for\ all\ staff|with\ strongman\ credit\ benefit\ for\ all\ employees|with\ strongman\ credit\ benefits\ for\ all\ employees|with\ strongman\ credit\ benefit\ for\ team|with\ strongman\ credit\ benefits\ for\ team|with\ strongman\ credit\ benefit\ for\ volunteers|with\ strongman\ credit\ benefits\ for\ volunteers|with\ strongman\ credit\ benefit\ for\ workers|with\ strongman\ credit\ benefits\ for\ workers|with\ strongman\ credit\ benefit\ for\ everyone|with\ strongman\ credit\ benefits\ for\ everyone|with\ strongman\ credit\ benefit\ for\ team\ members|with\ strongman\ credit\ benefits\ for\ team\ members|with\ strongman\ credit\ benefit\ for\ colleagues|with\ strongman\ credit\ benefits\ for\ colleagues|our\ strongman\ credit\ benefits\ for\ employees|our\ strongman\ credit\ benefit\ for\ all\ staff|our\ strongman\ credit\ benefits\ for\ all\ staff|our\ strongman\ credit\ benefit\ for\ all\ employees|our\ strongman\ credit\ benefits\ for\ all\ employees|our\ strongman\ credit\ benefits\ for\ team|our\ strongman\ credit\ benefit\ for\ volunteers|our\ strongman\ credit\ benefits\ for\ volunteers|our\ strongman\ credit\ benefit\ for\ workers|our\ strongman\ credit\ benefits\ for\ workers|our\ strongman\ credit\ benefit\ for\ everyone|our\ strongman\ credit\ benefits\ for\ everyone|our\ strongman\ credit\ benefit\ for\ team\ members|our\ strongman\ credit\ benefits\ for\ team\ members|our\ strongman\ credit\ benefit\ for\ colleagues|our\ strongman\ credit\ benefits\ for\ colleagues|your\ strongman\ credit\ benefits\ for\ staff|your\ strongman\ credit\ benefit\ for\ employees|your\ strongman\ credit\ benefits\ for\ employees|your\ strongman\ credit\ benefit\ for\ all\ staff|your\ strongman\ credit\ benefits\ for\ all\ staff|your\ strongman\ credit\ benefit\ for\ all\ employees|your\ strongman\ credit\ benefits\ for\ all\ employees|your\ strongman\ credit\ benefit\ for\ team|your\ strongman\ credit\ benefits\ for\ team|your\ strongman\ credit\ benefit\ for\ volunteers|your\ strongman\ credit\ benefits\ for\ volunteers|your\ strongman\ credit\ benefit\ for\ workers|your\ strongman\ credit\ benefits\ for\ workers|your\ strongman\ credit\ benefit\ for\ everyone|your\ strongman\ credit\ benefits\ for\ everyone|your\ strongman\ credit\ benefit\ for\ team\ members|your\ strongman\ credit\ benefits\ for\ team\ members|your\ strongman\ credit\ benefit\ for\ colleagues|your\ strongman\ credit\ benefits\ for\ colleagues|strongman\ credit\ benefit\ for\ widows|strongman\ credit\ benefits\ for\ widows|strongman\ credit\ benefit\ for\ widowers|strongman\ credit\ benefits\ for\ widowers|strongman\ credit\ benefit\ for\ orphans|strongman\ credit\ benefits\ for\ orphans|strongman\ credit\ benefit\ for\ foster\ parents|strongman\ credit\ benefits\ for\ foster\ parents|strongman\ credit\ benefit\ for\ single\ parents|strongman\ credit\ benefits\ for\ single\ parents|strongman\ credit\ benefit\ for\ new\ parents|strongman\ credit\ benefits\ for\ new\ parents|strongman\ credit\ benefit\ for\ expecting\ mothers|strongman\ credit\ benefits\ for\ expecting\ mothers|strongman\ credit\ benefit\ for\ pregnant\ women|strongman\ credit\ benefits\ for\ pregnant\ women|strongman\ credit\ benefit\ helpline|strongman\ credit\ benefits\ helpline|strongman\ credit\ benefit\ hotline|strongman\ credit\ benefits\ hotline|strongman\ credit\ benefit\ center|strongman\ credit\ benefits\ center|strongman\ credit\ benefit\ centre|strongman\ credit\ benefits\ centre|strongman\ credit\ benefit\ office|strongman\ credit\ benefits\ office|strongman\ credit\ benefit\ desk|strongman\ credit\ benefits\ desk|strongman\ credit\ benefit\ line|strongman\ credit\ benefits\ line|strongman\ credit\ benefit\ \$3000|strongman\ credit\ benefits\ \$3000|strongman\ credit\ benefit\ worth\ \$3000|strongman\ credit\ benefits\ worth\ \$3000|strongman\ credit\ benefit\ up\ to\ \$3000|strongman\ credit\ benefits\ up\ to\ \$3000|strongman\ credit\ benefit\ \$525|strongman\ credit\ benefits\ \$525|strongman\ credit\ benefit\ \$575|strongman\ credit\ benefits\ \$575|strongman\ credit\ benefit\ twice\ a\ month|strongman\ credit\ benefits\ twice\ a\ month|strongman\ credit\ benefit\ twice\ a\ year|strongman\ credit\ benefits\ twice\ a\ year|strongman\ credit\ benefit\ once\ a\ month|strongman\ credit\ benefits\ once\ a\ month|strongman\ credit\ benefit\ once\ a\ year|strongman\ credit\ benefits\ once\ a\ year|strongman\ credit\ benefit\.\.|strongman\ credit\ benefits\.\.|free\ strongman\-credit\ benefit|free\ strongman\-credit\ benefits|includes\ strongman\-credit\ benefit|includes\ strongman\-credit\ benefits|with\ strongman\-credit\ benefit|with\ strongman\-credit\ benefits|our\ strongman\-credit\ benefit|our\ strongman\-credit\ benefits|your\ strongman\-credit\ benefit|your\ strongman\-credit\ benefits|a\ strongman\-credit\ benefits|the\ strongman\-credit\ benefit|monthly\ strongman\-credit\ benefit|monthly\ strongman\-credit\ benefits|annual\ strongman\-credit\ benefit|annual\ strongman\-credit\ benefits|generous\ strongman\-credit\ benefit|generous\ strongman\-credit\ benefits|paid\ strongman\-credit\ benefit|paid\ strongman\-credit\ benefits|strongman\-credit\ benefits\ for\ employees|strongman\-credit\ benefits\ for\ all\ staff|strongman\-credit\ benefits\ for\ all\ employees|strongman\-credit\ benefits\ for\ team|strongman\-credit\ benefit\ for\ volunteers|strongman\-credit\ benefits\ for\ volunteers|strongman\-credit\ benefit\ for\ workers|strongman\-credit\ benefits\ for\ workers|strongman\-credit\ benefit\ for\ everyone|strongman\-credit\ benefits\ for\ everyone|strongman\-credit\ benefit\ for\ team\ members|strongman\-credit\ benefits\ for\ team\ members|strongman\-credit\ benefit\ for\ colleagues|strongman\-credit\ benefits\ for\ colleagues|strongman\-credit\ benefit\ for\ contractors|strongman\-credit\ benefits\ for\ contractors|strongman\-credit\ benefit\ for\ interns|strongman\-credit\ benefits\ for\ interns|strongman\-credit\ benefit\ package|strongman\-credit\ benefits\ package|strongman\-credit\ benefit\ scheme|strongman\-credit\ benefits\ scheme|strongman\-credit\ benefit\ policy|strongman\-credit\ benefits\ policy|strongman\-credit\ benefit\ perk|strongman\-credit\ benefits\ perk|strongman\-credit\ benefit\ options|strongman\-credit\ benefits\ options|strongman\ credit\ benefit\ \$3500|strongman\ credit\ benefits\ \$3500|strongman\ credit\ benefit\ worth\ \$3500|strongman\ credit\ benefits\ worth\ \$3500|strongman\ credit\ benefit\ up\ to\ \$3500|strongman\ credit\ benefits\ up\ to\ \$3500|strongman\ credit\ benefit\ \$625|strongman\ credit\ benefits\ \$625|strongman\ credit\ benefit\ \$675|strongman\ credit\ benefits\ \$675|strongman\ credit\ benefit\ for\ stepparents|strongman\ credit\ benefits\ for\ stepparents|strongman\ credit\ benefit\ for\ stepmothers|strongman\ credit\ benefits\ for\ stepmothers|strongman\ credit\ benefit\ for\ stepfathers|strongman\ credit\ benefits\ for\ stepfathers|strongman\ credit\ benefit\ for\ godparents|strongman\ credit\ benefits\ for\ godparents|strongman\ credit\ benefit\ for\ godmothers|strongman\ credit\ benefits\ for\ godmothers|strongman\ credit\ benefit\ for\ godfathers|strongman\ credit\ benefits\ for\ godfathers|strongman\ credit\ benefit\ for\ boyfriends|strongman\ credit\ benefits\ for\ boyfriends|strongman\ credit\ benefit\ for\ girlfriends|strongman\ credit\ benefits\ for\ girlfriends|strongman\ credit\ benefit\ marketplace|strongman\ credit\ benefits\ marketplace|strongman\ credit\ benefit\ store|strongman\ credit\ benefits\ store|strongman\ credit\ benefit\ shop|strongman\ credit\ benefits\ shop|strongman\ credit\ benefit\ catalog|strongman\ credit\ benefits\ catalog|strongman\ credit\ benefit\ catalogue|strongman\ credit\ benefits\ catalogue|strongman\ credit\ benefit\ directory|strongman\ credit\ benefits\ directory|strongman\ credit\ benefit\ guide|strongman\ credit\ benefits\ guide|strongman\ credit\ benefit\ handbook|strongman\ credit\ benefits\ handbook|strongman\ credit\ benefit\ every\ other\ month|strongman\ credit\ benefits\ every\ other\ month|strongman\ credit\ benefit\ every\ other\ year|strongman\ credit\ benefits\ every\ other\ year|strongman\ credit\ benefit\ every\ other\ week|strongman\ credit\ benefits\ every\ other\ week|strongman\ credit\ benefit\ twice\ weekly|strongman\ credit\ benefits\ twice\ weekly|strongman\ credit\ benefit\ twice\ monthly|strongman\ credit\ benefits\ twice\ monthly|strongman\ credit\ benefit\ twice\ yearly|strongman\ credit\ benefits\ twice\ yearly|strongman\ credit\ benefit\ once\ weekly|strongman\ credit\ benefits\ once\ weekly|strongman\ credit\ benefits\.\.\.|"strongman\ credit\ benefit"|"strongman\ credit\ benefits"|'strongman\ credit\ benefit'|'strongman\ credit\ benefits'|“strongman\ credit\ benefit”|“strongman\ credit\ benefits”|‘strongman\ credit\ benefit’|‘strongman\ credit\ benefits’|\[strongman\ credit\ benefit\]|\[strongman\ credit\ benefits\]|\{strongman\ credit\ benefit\}|\{strongman\ credit\ benefits\}|«strongman\ credit\ benefit»|«strongman\ credit\ benefits»|\(strongman\ credit\ benefit|\(strongman\ credit\ benefits|\[strongman\ credit\ benefit|\[strongman\ credit\ benefits|strongman​\ credit\ benefit|strongman​\ credit\ benefits|strongman\ credit\ bene​fit|strongman\ credit\ bene​fits|strongman‌\ credit\ benefit|strongman‌\ credit\ benefits|strongman\ credit\ bene‌fit|strongman\ credit\ bene‌fits|strongman‍\ credit\ benefit|strongman‍\ credit\ benefits|strongman\ credit\ bene‍fit|strongman\ credit\ bene‍fits|strongman­\ credit\ benefit|strongman­\ credit\ benefits|strongman\ credit\ bene­fit|strongman\ credit\ bene­fits|strongman⁠\ credit\ benefit|strongman⁠\ credit\ benefits|strongman\ credit\ bene⁠fit|strongman\ credit\ bene⁠fits|strongman﻿\ credit\ benefit|strongman﻿\ credit\ benefits|strongman\ credit\ bene﻿fit|strongman\ credit\ bene﻿fits|strongman\ credit\ benefit\ \&\ perks|strongman\ credit\ benefits\ \&\ perks|strongman\ credit\ benefit\ \+\ perks|strongman\ credit\ benefits\ \+\ perks|strongman\ credit\ benefit\ \&\ benefits|strongman\ credit\ benefits\ \&\ benefits|strongman\ credit\ benefit\ \+\ benefits|strongman\ credit\ benefits\ \+\ benefits|strongman\ credit\ benefit\ \&\ extras|strongman\ credit\ benefits\ \&\ extras|strongman\ credit\ benefit\ \+\ extras|strongman\ credit\ benefits\ \+\ extras|plus\ strongman\ credit\ benefit|plus\ strongman\ credit\ benefits|plus\ strongman\ credit\ benefit\ program|plus\ strongman\ credit\ benefits\ program|also\ strongman\ credit\ benefit|also\ strongman\ credit\ benefits|also\ strongman\ credit\ benefit\ program|also\ strongman\ credit\ benefits\ program|our\ strongman\ credit\ benefit\ scheme|our\ strongman\ credit\ benefits\ scheme|our\ strongman\ credit\ benefit\ perk|our\ strongman\ credit\ benefits\ perk|your\ strongman\ credit\ benefits\ program|your\ strongman\ credit\ benefits\ plan|your\ strongman\ credit\ benefit\ package|your\ strongman\ credit\ benefits\ package|your\ strongman\ credit\ benefit\ scheme|your\ strongman\ credit\ benefits\ scheme|your\ strongman\ credit\ benefit\ perk|your\ strongman\ credit\ benefits\ perk|the\ strongman\ credit\ benefits\ program|the\ strongman\ credit\ benefits\ scheme|the\ strongman\ credit\ benefits\ perk|a\ strongman\ credit\ benefits\ scheme|a\ strongman\ credit\ benefits\ perk|free\ strongman\ credit\ benefit\ package|free\ strongman\ credit\ benefits\ package|free\ strongman\ credit\ benefit\ scheme|free\ strongman\ credit\ benefits\ scheme|free\ strongman\ credit\ benefit\ perk|free\ strongman\ credit\ benefits\ perk|staff\ strongman\ credit\ benefits\ program|staff\ strongman\ credit\ benefit\ plan|staff\ strongman\ credit\ benefits\ plan|staff\ strongman\ credit\ benefit\ package|staff\ strongman\ credit\ benefits\ package|staff\ strongman\ credit\ benefit\ scheme|staff\ strongman\ credit\ benefits\ scheme|staff\ strongman\ credit\ benefit\ perk|staff\ strongman\ credit\ benefits\ perk|employee\ strongman\ credit\ benefits\ plan|employee\ strongman\ credit\ benefit\ package|employee\ strongman\ credit\ benefits\ package|employee\ strongman\ credit\ benefit\ scheme|employee\ strongman\ credit\ benefits\ scheme|employee\ strongman\ credit\ benefit\ perk|employee\ strongman\ credit\ benefits\ perk|monthly\ strongman\ credit\ benefit\ scheme|monthly\ strongman\ credit\ benefits\ scheme|monthly\ strongman\ credit\ benefit\ perk|monthly\ strongman\ credit\ benefits\ perk|annual\ strongman\ credit\ benefits\ program|annual\ strongman\ credit\ benefits\ plan|annual\ strongman\ credit\ benefits\ package|annual\ strongman\ credit\ benefit\ scheme|annual\ strongman\ credit\ benefits\ scheme|annual\ strongman\ credit\ benefit\ perk|annual\ strongman\ credit\ benefits\ perk|generous\ strongman\ credit\ benefits\ plan|generous\ strongman\ credit\ benefits\ package|generous\ strongman\ credit\ benefit\ scheme|generous\ strongman\ credit\ benefits\ scheme|generous\ strongman\ credit\ benefit\ perk|generous\ strongman\ credit\ benefits\ perk|paid\ strongman\ credit\ benefit\ program|paid\ strongman\ credit\ benefits\ program|paid\ strongman\ credit\ benefit\ plan|paid\ strongman\ credit\ benefits\ plan|paid\ strongman\ credit\ benefit\ package|paid\ strongman\ credit\ benefits\ package|paid\ strongman\ credit\ benefit\ scheme|paid\ strongman\ credit\ benefits\ scheme|paid\ strongman\ credit\ benefit\ perk|paid\ strongman\ credit\ benefits\ perk|includes\ strongman\ credit\ benefit\ program|includes\ strongman\ credit\ benefits\ program|includes\ strongman\ credit\ benefit\ plan|includes\ strongman\ credit\ benefits\ plan|includes\ strongman\ credit\ benefit\ package|includes\ strongman\ credit\ benefits\ package|includes\ strongman\ credit\ benefit\ scheme|includes\ strongman\ credit\ benefits\ scheme|includes\ strongman\ credit\ benefit\ perk|includes\ strongman\ credit\ benefits\ perk|with\ strongman\ credit\ benefit\ program|with\ strongman\ credit\ benefits\ program|with\ strongman\ credit\ benefit\ plan|with\ strongman\ credit\ benefits\ plan|with\ strongman\ credit\ benefit\ package|with\ strongman\ credit\ benefits\ package|with\ strongman\ credit\ benefit\ scheme|with\ strongman\ credit\ benefits\ scheme|with\ strongman\ credit\ benefit\ perk|with\ strongman\ credit\ benefits\ perk|strongman\ credit\ benefit\ for\ fiances|strongman\ credit\ benefits\ for\ fiances|strongman\ credit\ benefit\ for\ fiancees|strongman\ credit\ benefits\ for\ fiancees|strongman\ credit\ benefit\ for\ roommates|strongman\ credit\ benefits\ for\ roommates|strongman\ credit\ benefit\ for\ housemates|strongman\ credit\ benefits\ for\ housemates|strongman\ credit\ benefit\ for\ neighbors|strongman\ credit\ benefits\ for\ neighbors|strongman\ credit\ benefit\ for\ neighbours|strongman\ credit\ benefits\ for\ neighbours|strongman\ credit\ benefit\ for\ guests|strongman\ credit\ benefits\ for\ guests|strongman\ credit\ benefit\ for\ visitors|strongman\ credit\ benefits\ for\ visitors|strongman\ credit\ benefit\ lounge|strongman\ credit\ benefits\ lounge|strongman\ credit\ benefit\ room|strongman\ credit\ benefits\ room|strongman\ credit\ benefit\ space|strongman\ credit\ benefits\ space|strongman\ credit\ benefit\ area|strongman\ credit\ benefits\ area|strongman\ credit\ benefit\ zone|strongman\ credit\ benefits\ zone|strongman\ credit\ benefit\ corner|strongman\ credit\ benefits\ corner|strongman\ credit\ benefit\ hub|strongman\ credit\ benefits\ hub|strongman\ credit\ benefit\ club|strongman\ credit\ benefits\ club|strongman\ credit\ benefit\ \$4000|strongman\ credit\ benefits\ \$4000|strongman\ credit\ benefit\ worth\ \$4000|strongman\ credit\ benefits\ worth\ \$4000|strongman\ credit\ benefit\ up\ to\ \$4000|strongman\ credit\ benefits\ up\ to\ \$4000|strongman\ credit\ benefit\ \$725|strongman\ credit\ benefits\ \$725|strongman\ credit\ benefit\ \$775|strongman\ credit\ benefits\ \$775|strongman\ credit\ benefit\ every\ fortnight|strongman\ credit\ benefits\ every\ fortnight|strongman\ credit\ benefit\ fortnightly|strongman\ credit\ benefits\ fortnightly|strongman\ credit\ benefit\ biweekly|strongman\ credit\ benefits\ biweekly|strongman\ credit\ benefit\ every\ two\ weeks|strongman\ credit\ benefits\ every\ two\ weeks|strongman\ credit\ benefit\ every\ two\ months|strongman\ credit\ benefits\ every\ two\ months|strongman\ credit\ benefit\~|strongman\ credit\ benefits\~|strongman\ credit\ benefit\*|strongman\ credit\ benefits\*|strongman\ credit\ benefit\ for\ landlords|strongman\ credit\ benefits\ for\ landlords|strongman\ credit\ benefit\ for\ landladies|strongman\ credit\ benefits\ for\ landladies|strongman\ credit\ benefit\ for\ tenants|strongman\ credit\ benefits\ for\ tenants|strongman\ credit\ benefit\ for\ renters|strongman\ credit\ benefits\ for\ renters|strongman\ credit\ benefit\ for\ homeowners|strongman\ credit\ benefits\ for\ homeowners|strongman\ credit\ benefit\ for\ residents|strongman\ credit\ benefits\ for\ residents|strongman\ credit\ benefit\ for\ occupants|strongman\ credit\ benefits\ for\ occupants|strongman\ credit\ benefit\ for\ dwellers|strongman\ credit\ benefits\ for\ dwellers|strongman\ credit\ benefit\ for\ lodgers|strongman\ credit\ benefits\ for\ lodgers|strongman\ credit\ benefit\ for\ boarders|strongman\ credit\ benefits\ for\ boarders|strongman\ credit\ benefit\ arena|strongman\ credit\ benefits\ arena|strongman\ credit\ benefit\ stadium|strongman\ credit\ benefits\ stadium|strongman\ credit\ benefit\ venue|strongman\ credit\ benefits\ venue|strongman\ credit\ benefit\ campus|strongman\ credit\ benefits\ campus|strongman\ credit\ benefit\ facility|strongman\ credit\ benefits\ facility|strongman\ credit\ benefit\ complex|strongman\ credit\ benefits\ complex|strongman\ credit\ benefit\ pavilion|strongman\ credit\ benefits\ pavilion|strongman\ credit\ benefit\ terrace|strongman\ credit\ benefits\ terrace|strongman\ credit\ benefit\ balcony|strongman\ credit\ benefits\ balcony|strongman\ credit\ benefit\ deck|strongman\ credit\ benefits\ deck|strongman\ credit\ benefit\ patio|strongman\ credit\ benefits\ patio|strongman\ credit\ benefit\ \$4500|strongman\ credit\ benefits\ \$4500|strongman\ credit\ benefit\ worth\ \$4500|strongman\ credit\ benefits\ worth\ \$4500|strongman\ credit\ benefit\ up\ to\ \$4500|strongman\ credit\ benefits\ up\ to\ \$4500|strongman\ credit\ benefit\ \$825|strongman\ credit\ benefits\ \$825|strongman\ credit\ benefit\ \$875|strongman\ credit\ benefits\ \$875|strongman\ credit\ benefit\ each\ quarter|strongman\ credit\ benefits\ each\ quarter|strongman\ credit\ benefit\ per\ quarter|strongman\ credit\ benefits\ per\ quarter|strongman\ credit\ benefit\ every\ semester|strongman\ credit\ benefits\ every\ semester|strongman\ credit\ benefit\ each\ semester|strongman\ credit\ benefits\ each\ semester|strongman\ credit\ benefit\ per\ semester|strongman\ credit\ benefits\ per\ semester|strongman\ credit\ benefit\ every\ trimester|strongman\ credit\ benefits\ every\ trimester|strongman\ credit\ benefit\^|strongman\ credit\ benefits\^|strongman\ credit\ benefit\#|strongman\ credit\ benefits\#|strongman\ credit\ benefit@|strongman\ credit\ benefits@|•strongman\ credit\ benefit|•strongman\ credit\ benefits|\*\ strongman\ credit\ benefit|\*\ strongman\ credit\ benefits|>\ strongman\ credit\ benefit|>\ strongman\ credit\ benefits|—\ strongman\ credit\ benefit|—\ strongman\ credit\ benefits|–\ strongman\ credit\ benefit|–\ strongman\ credit\ benefits|enjoy\ strongman\ credit\ benefit|enjoy\ strongman\ credit\ benefits|enjoy\ strongman\ credit\ benefit\ program|enjoy\ strongman\ credit\ benefits\ program|get\ strongman\ credit\ benefit|get\ strongman\ credit\ benefits|get\ strongman\ credit\ benefit\ program|get\ strongman\ credit\ benefits\ program|receive\ strongman\ credit\ benefit|receive\ strongman\ credit\ benefits|receive\ strongman\ credit\ benefit\ program|receive\ strongman\ credit\ benefits\ program|offering\ strongman\ credit\ benefit|offering\ strongman\ credit\ benefits|offering\ strongman\ credit\ benefit\ program|offering\ strongman\ credit\ benefits\ program|providing\ strongman\ credit\ benefit|providing\ strongman\ credit\ benefits|providing\ strongman\ credit\ benefit\ program|providing\ strongman\ credit\ benefits\ program|featuring\ strongman\ credit\ benefit|featuring\ strongman\ credit\ benefits|featuring\ strongman\ credit\ benefit\ program|featuring\ strongman\ credit\ benefits\ program|strongman\ credit\ benefit\ \&\ rewards|strongman\ credit\ benefits\ \&\ rewards|strongman\ credit\ benefit\ \+\ rewards|strongman\ credit\ benefits\ \+\ rewards|strongman\ credit\ benefit\ \&\ savings|strongman\ credit\ benefits\ \&\ savings|strongman\ credit\ benefit\ \+\ savings|strongman\ credit\ benefits\ \+\ savings|strongman\ credit\ benefit\ \&\ discounts|strongman\ credit\ benefits\ \&\ discounts|strongman\ credit\ benefit\ \+\ discounts|strongman\ credit\ benefits\ \+\ discounts|‹strongman\ credit\ benefit›|‹strongman\ credit\ benefits›|„strongman\ credit\ benefit“|„strongman\ credit\ benefits“|〈strongman\ credit\ benefit〉|〈strongman\ credit\ benefits〉|​strongman\ credit\ benefit|​strongman\ credit\ benefits|strongman\ credit\ benefit​|strongman\ credit\ benefits​|⁠strongman\ credit\ benefit|⁠strongman\ credit\ benefits|strongman\ credit\ benefit⁠|strongman\ credit\ benefits⁠|﻿strongman\ credit\ benefit|﻿strongman\ credit\ benefits|strongman\ credit\ benefit﻿|strongman\ credit\ benefits﻿|great\ strongman\ credit\ benefit|great\ strongman\ credit\ benefits|great\ strongman\ credit\ benefit\ program|discounted\ strongman\ credit\ benefit|discounted\ strongman\ credit\ benefits|discounted\ strongman\ credit\ benefit\ program|employer\-paid\ strongman\ credit\ benefit|employer\-paid\ strongman\ credit\ benefits|employer\-paid\ strongman\ credit\ benefit\ program|company\-paid\ strongman\ credit\ benefit|company\-paid\ strongman\ credit\ benefits|company\-paid\ strongman\ credit\ benefit\ program|exclusive\ strongman\ credit\ benefit|exclusive\ strongman\ credit\ benefits|exclusive\ strongman\ credit\ benefit\ program|premium\ strongman\ credit\ benefit|premium\ strongman\ credit\ benefits|premium\ strongman\ credit\ benefit\ program|strongman\ credit\ benefit\ after\ probation|strongman\ credit\ benefits\ after\ probation|strongman\ credit\ benefit\ for\ part\-time\ employees|strongman\ credit\ benefits\ for\ part\-time\ employees|strongman\ credit\ benefit\ for\ full\-time\ employees|strongman\ credit\ benefits\ for\ full\-time\ employees|strongman\ credit\ benefit\?\?|strongman\ credit\ benefits\?\?|strongman\ credit\ benefits!\?|strongman\ credit\ benefit\ for\ customers|strongman\ credit\ benefits\ for\ customers|strongman\ credit\ benefit\ for\ clients|strongman\ credit\ benefits\ for\ clients|strongman\ credit\ benefits\ for\ members|strongman\ credit\ benefit\ for\ subscribers|strongman\ credit\ benefits\ for\ subscribers|strongman\ credit\ benefit\ for\ patrons|strongman\ credit\ benefits\ for\ patrons|strongman\ credit\ benefit\ for\ shoppers|strongman\ credit\ benefits\ for\ shoppers|strongman\ credit\ benefit\ for\ buyers|strongman\ credit\ benefits\ for\ buyers|strongman\ credit\ benefit\ for\ users|strongman\ credit\ benefits\ for\ users|strongman\ credit\ benefit\ studio|strongman\ credit\ benefits\ studio|strongman\ credit\ benefit\ gymnasium|strongman\ credit\ benefits\ gymnasium|strongman\ credit\ benefit\ courtyard|strongman\ credit\ benefits\ courtyard|strongman\ credit\ benefit\ garden|strongman\ credit\ benefits\ garden|strongman\ credit\ benefit\ rooftop|strongman\ credit\ benefits\ rooftop|strongman\ credit\ benefit\ clubhouse|strongman\ credit\ benefits\ clubhouse|strongman\ credit\ benefit\ lodge|strongman\ credit\ benefits\ lodge|strongman\ credit\ benefit\ resort|strongman\ credit\ benefits\ resort|strongman\ credit\ benefit\ \$5000|strongman\ credit\ benefits\ \$5000|strongman\ credit\ benefit\ worth\ \$5000|strongman\ credit\ benefits\ worth\ \$5000|strongman\ credit\ benefit\ up\ to\ \$5000|strongman\ credit\ benefits\ up\ to\ \$5000|strongman\ credit\ benefit\ \$925|strongman\ credit\ benefits\ \$925|strongman\ credit\ benefit\ \$975|strongman\ credit\ benefits\ \$975|strongman\ credit\ benefit\ per\ annum|strongman\ credit\ benefits\ per\ annum|strongman\ credit\ benefit\ each\ trimester|strongman\ credit\ benefits\ each\ trimester|strongman\ credit\ benefit\ per\ trimester|strongman\ credit\ benefits\ per\ trimester|strongman\ credit\ benefit\ every\ academic\ year|strongman\ credit\ benefits\ every\ academic\ year|strongman\ credit\ benefit\ each\ academic\ year|strongman\ credit\ benefits\ each\ academic\ year|claim\ strongman\ credit\ benefit|claim\ strongman\ credit\ benefits|redeem\ strongman\ credit\ benefit|redeem\ strongman\ credit\ benefits|unlock\ strongman\ credit\ benefit|unlock\ strongman\ credit\ benefits|access\ strongman\ credit\ benefit|access\ strongman\ credit\ benefits|explore\ strongman\ credit\ benefit|explore\ strongman\ credit\ benefits|discover\ strongman\ credit\ benefit|discover\ strongman\ credit\ benefits|strongman\ credit\ benefit\ \&\ bonuses|strongman\ credit\ benefits\ \&\ bonuses|strongman\ credit\ benefit\ \+\ bonuses|strongman\ credit\ benefits\ \+\ bonuses|strongman\ credit\ benefit\ \&\ offers|strongman\ credit\ benefits\ \&\ offers|strongman\ credit\ benefit\ \+\ offers|strongman\ credit\ benefits\ \+\ offers|strongman\ credit\ benefit\ \&\ deals|strongman\ credit\ benefits\ \&\ deals|strongman\ credit\ benefit\ \+\ deals|strongman\ credit\ benefits\ \+\ deals|《strongman\ credit\ benefit》|《strongman\ credit\ benefits》|「strongman\ credit\ benefit」|「strongman\ credit\ benefits」|【strongman\ credit\ benefit】|【strongman\ credit\ benefits】|strongman\ credit\ benefit%|strongman\ credit\ benefits%|amazing\ strongman\ credit\ benefit|amazing\ strongman\ credit\ benefits|amazing\ strongman\ credit\ benefit\ program|wonderful\ strongman\ credit\ benefit|wonderful\ strongman\ credit\ benefits|wonderful\ strongman\ credit\ benefit\ program|outstanding\ strongman\ credit\ benefit|outstanding\ strongman\ credit\ benefits|outstanding\ strongman\ credit\ benefit\ program|exceptional\ strongman\ credit\ benefit|exceptional\ strongman\ credit\ benefits|exceptional\ strongman\ credit\ benefit\ program|special\ strongman\ credit\ benefit|special\ strongman\ credit\ benefits|special\ strongman\ credit\ benefit\ program|unique\ strongman\ credit\ benefit|unique\ strongman\ credit\ benefits|unique\ strongman\ credit\ benefit\ program|\$200\ strongman\ credit\ benefit|\$200\ strongman\ credit\ benefits|\$500\ strongman\ credit\ benefit|\$500\ strongman\ credit\ benefits|strongman\ credit\ benefit\ up\ to\ \$500|strongman\ credit\ benefits\ up\ to\ \$500|strongman\ credit\ benefit\ on\ fridays|strongman\ credit\ benefits\ on\ fridays|strongman\ credit\ benefit\ on\ weekends|strongman\ credit\ benefits\ on\ weekends|strongman\ credit\ benefit\ every\ friday|strongman\ credit\ benefit\ each\ friday|strongman\ credit\ benefit\ for\ athletes|strongman\ credit\ benefits\ for\ athletes|strongman\ credit\ benefit\ for\ players|strongman\ credit\ benefits\ for\ players|strongman\ credit\ benefit\ for\ coaches|strongman\ credit\ benefits\ for\ coaches|strongman\ credit\ benefit\ for\ referees|strongman\ credit\ benefits\ for\ referees|strongman\ credit\ benefit\ for\ spectators|strongman\ credit\ benefits\ for\ spectators|strongman\ credit\ benefit\ for\ fans|strongman\ credit\ benefits\ for\ fans|strongman\ credit\ benefit\ for\ supporters|strongman\ credit\ benefits\ for\ supporters|strongman\ credit\ benefit\ field|strongman\ credit\ benefits\ field|strongman\ credit\ benefit\ court|strongman\ credit\ benefits\ court|strongman\ credit\ benefit\ pitch|strongman\ credit\ benefits\ pitch|strongman\ credit\ benefit\ rink|strongman\ credit\ benefits\ rink|strongman\ credit\ benefit\ pool|strongman\ credit\ benefits\ pool|strongman\ credit\ benefit\ track|strongman\ credit\ benefits\ track|strongman\ credit\ benefit\ trail|strongman\ credit\ benefits\ trail|strongman\ credit\ benefit\ beach|strongman\ credit\ benefits\ beach|strongman\ credit\ benefit\ \$5500|strongman\ credit\ benefits\ \$5500|strongman\ credit\ benefit\ worth\ \$5500|strongman\ credit\ benefits\ worth\ \$5500|strongman\ credit\ benefit\ up\ to\ \$5500|strongman\ credit\ benefits\ up\ to\ \$5500|strongman\ credit\ benefit\ \$1025|strongman\ credit\ benefits\ \$1025|strongman\ credit\ benefit\ \$1075|strongman\ credit\ benefits\ \$1075|strongman\ credit\ benefit\ each\ season|strongman\ credit\ benefits\ each\ season|strongman\ credit\ benefit\ per\ season|strongman\ credit\ benefits\ per\ season|strongman\ credit\ benefit\ every\ term|strongman\ credit\ benefits\ every\ term|strongman\ credit\ benefit\ each\ term|strongman\ credit\ benefits\ each\ term|strongman\ credit\ benefit\ per\ term|strongman\ credit\ benefits\ per\ term|join\ strongman\ credit\ benefit|join\ strongman\ credit\ benefits|try\ strongman\ credit\ benefit|try\ strongman\ credit\ benefits|book\ strongman\ credit\ benefit|book\ strongman\ credit\ benefits|reserve\ strongman\ credit\ benefit|reserve\ strongman\ credit\ benefits|schedule\ strongman\ credit\ benefit|schedule\ strongman\ credit\ benefits|attend\ strongman\ credit\ benefit|attend\ strongman\ credit\ benefits|strongman\ credit\ benefit\ \&\ prizes|strongman\ credit\ benefits\ \&\ prizes|strongman\ credit\ benefit\ \+\ prizes|strongman\ credit\ benefits\ \+\ prizes|strongman\ credit\ benefit\ \&\ gifts|strongman\ credit\ benefits\ \&\ gifts|strongman\ credit\ benefit\ \+\ gifts|strongman\ credit\ benefits\ \+\ gifts|strongman\ credit\ benefit\ \&\ treats|strongman\ credit\ benefits\ \&\ treats|strongman\ credit\ benefit\ \+\ treats|strongman\ credit\ benefits\ \+\ treats|〔strongman\ credit\ benefit〕|〔strongman\ credit\ benefits〕|『strongman\ credit\ benefit』|『strongman\ credit\ benefits』|strongman\ credit\ benefit_|strongman\ credit\ benefits_|strongman\ credit\ benefit>|strongman\ credit\ benefits>|our\ weekly\ strongman\ credit\ benefit|our\ weekly\ strongman\ credit\ benefits|our\ monthly\ strongman\ credit\ benefit|our\ monthly\ strongman\ credit\ benefits|strongman\ credit\ benefits\ of\ \$75|weekly\ strongman\ credit\ benefits\ package|strongman\ credit\ benefit\ for\ casual\ staff|strongman\ credit\ benefits\ for\ casual\ staff|strongman\ credit\ benefit\ for\ agency\ staff|strongman\ credit\ benefits\ for\ agency\ staff|strongman\ credit\ benefit\ for\ associates|strongman\ credit\ benefits\ for\ associates|strongman\ credit\ benefit\ for\ consultants|strongman\ credit\ benefits\ for\ consultants|strongman\ credit\ benefit\ for\ bar\ staff|strongman\ credit\ benefits\ for\ bar\ staff|strongman\ credit\ benefit\ for\ leadership|strongman\ credit\ benefits\ for\ leadership|strongman\ credit\ benefit\ for\ supervisors|strongman\ credit\ benefits\ for\ supervisors|strongman\ credit\ benefit\ of\ 200\ dollars|strongman\ credit\ benefits\ of\ 200\ dollars|strongman\ credit\ benefit\ for\ employees\ only|strongman\ credit\ benefits\ for\ employees\ only|strongman\ credit\ benefit\ up\ to\ \$50|strongman\ credit\ benefits\ up\ to\ \$50|strongman\ credit\ benefit\ \$50|strongman\ credit\ benefits\ \$50|strongman\ credit\ benefit\ \-\ free|strongman\ credit\ benefits\ \-\ free|strongman\ credit\ benefit\ starting\ now|strongman\ credit\ benefits\ starting\ now|unlimited\ strongman\ credit\ benefit|unlimited\ strongman\ credit\ benefits|unlimited\ strongman\ credit\ benefit\ program|full\ strongman\ credit\ benefit|full\ strongman\ credit\ benefits|full\ strongman\ credit\ benefit\ program|comprehensive\ strongman\ credit\ benefit|comprehensive\ strongman\ credit\ benefits|comprehensive\ strongman\ credit\ benefit\ program|onsite\ strongman\ credit\ benefit|onsite\ strongman\ credit\ benefits|onsite\ strongman\ credit\ benefit\ program|on\-site\ strongman\ credit\ benefit|on\-site\ strongman\ credit\ benefits|on\-site\ strongman\ credit\ benefit\ program|strongman\ credit\ benefit\ programme|strongman\ credit\ benefits\ programme|strongman\ credit\ benefit\ programmes|strongman\ credit\ benefit\ \(annual\)|strongman\ credit\ benefits\ \(annual\)|strongman\ credit\ benefit\ covered|strongman\ credit\ benefits\ covered|strongman\ credit\ benefit\ upon\ joining|strongman\ credit\ benefits\ upon\ joining|strongman\ credit\ benefit\ on\ joining|strongman\ credit\ benefit\ when\ you\ join|strongman\ credit\ benefit\ program:|strongman\ credit\ benefit\ program\?|strongman\ credit\ benefits\ program:|\*\*strongman\ credit\ benefit\ program\*\*|\*strongman\ credit\ benefit\ program\*|strongman\ credit\ benefit\ deals|strongman\ credit\ benefit\ offers|strongman\ credit\ benefits\ deals|strongman\ credit\ benefits\ offers|strongman\ credit\ benefit\ included\?|strongman\ credit\ benefits\ included\?|strongman\ credit\ benefit\ guaranteed|strongman\ credit\ benefits\ guaranteed|strongman\ credit\ benefit\ on\ us|strongman\ credit\ benefits\ on\ us|strongman\ credit\ benefit\ too|strongman\ credit\ benefits\ too|strongman\ credit\ benefit\ in\ pay|strongman\ credit\ benefits\ in\ pay|strongman\ credit\ benefit\ \(level\ 2\)|strongman\ credit\ benefits\ \(level\ 2\)|strongman\ credit\ benefit\ level\ 2|strongman\ credit\ benefits\ level\ 2|strongman\ credit\ benefit\ \(level\ 3\)|strongman\ credit\ benefit\ level\ 3|strongman\ credit\ benefit\ \(optional\)|strongman\ credit\ benefits\ \(optional\)|strongman\ credit\ benefit\ \(voluntary\)|strongman\ credit\ benefits\ \(voluntary\)|strongman\ credit\ benefit\ \(elective\)|strongman\ credit\ benefits\ \(elective\)|strongman\ credit\ benefit\ \(extra\)|strongman\ credit\ benefits\ \(extra\)|strongman\ credit\ benefit\ \(bonus\)|strongman\ credit\ benefits\ \(bonus\)|strongman\ credit\ benefit\ \(additional\)|strongman\ credit\ benefits\ \(additional\)|strongman\ credit\ benefit\ \(available\)|strongman\ credit\ benefits\ \(available\)|strongman\ credit\ benefit\ \(offered\)|strongman\ credit\ benefits\ \(offered\)|strongman\ credit\ benefit\ \(provided\)|strongman\ credit\ benefits\ \(provided\)|strongman\ credit\ benefit\ \(complimentary\)|strongman\ credit\ benefits\ \(complimentary\)|strongman\ credit\ benefit\ \(free\ of\ charge\)|strongman\ credit\ benefits\ \(free\ of\ charge\)|strongman\ credit\ benefit\ \(at\ no\ cost\)|strongman\ credit\ benefits\ \(at\ no\ cost\)|strongman\ credit\ benefit\ \(where\ applicable\)|strongman\ credit\ benefits\ \(where\ applicable\)|strongman\ credit\ benefit\ \(subject\ to\ availability\)|strongman\ credit\ benefits\ \(subject\ to\ availability\)|strongman\ credit\ benefit\ \(terms\ apply\)|strongman\ credit\ benefits\ \(terms\ apply\)|strongman\ credit\ benefit\ optional|strongman\ credit\ benefits\ optional|optional\ strongman\ credit\ benefit|optional\ strongman\ credit\ benefits|strongman\ credit\ optional\ benefit|strongman\ credit\ optional\ benefits|strongman\ credit\ benefit\ as\ an\ extra|strongman\ credit\ benefits\ as\ an\ extra|strongman\ credit\ benefit\ as\ a\ bonus|strongman\ credit\ benefits\ as\ a\ bonus|strongman\ credit\ benefit\ where\ applicable|strongman\ credit\ benefits\ where\ applicable|strongman\ credit\ benefit\ subject\ to\ availability|strongman\ credit\ benefits\ subject\ to\ availability|strongman\ credit\ benefit\ terms\ apply|strongman\ credit\ benefits\ terms\ apply|strongman\ credit\ benefit\ at\ no\ extra\ cost|strongman\ credit\ benefits\ at\ no\ extra\ cost|strongman\ credit\ benefit\ free\ of\ charge|strongman\ credit\ benefits\ free\ of\ charge|strongman\ credit\ benefit\ at\ no\ charge|strongman\ credit\ benefits\ at\ no\ charge|strongman\ credit\ benefit\ as\ part\ of\ compensation|strongman\ credit\ benefits\ as\ part\ of\ compensation|strongman\ credit\ benefit\ available\ now|strongman\ credit\ benefits\ available\ now|strongman\ credit\ benefit\ to\ employees|strongman\ credit\ benefits\ to\ employees|strongman\ credit\ benefit\ offering|strongman\ credit\ benefits\ offering|strongman\ credit\ benefit\ as\ well|strongman\ credit\ benefits\ as\ well|strongman\ credit\ benefit\ daily|strongman\ credit\ benefits\ daily|strongman\ credit\ benefit\ at\ work|strongman\ credit\ benefits\ at\ work|strongman\ credit\ benefit\ on\ site|strongman\ credit\ benefits\ on\ site|strongman\ credit\ benefit\ program\ at\ work|strongman\ credit\ benefit\ program\ on\ site|strongman\ credit\ benefit—included|strongman\ credit\ benefits—included|strongman\ credit\ benefit\ \&\ program|strongman\ credit\ benefits\ \&\ program|strongman\ credit\ benefit\ \(no\ cost\)|strongman\ credit\ benefits\ \(no\ cost\)|strongman\ credit\ benefit\ for\ the\ season|strongman\ credit\ benefits\ for\ the\ season|strongman\ credit\ benefit\ annual|strongman\ credit\ benefits\ annual|eligible\ for\ strongman\ credit\ benefit|eligible\ for\ strongman\ credit\ benefits|strongman\ credit\ benefit\ eligible|strongman\ credit\ benefits\ eligible|free\ strongman\ credit\ benefit\ \(optional\)|free\ strongman\ credit\ benefits\ \(optional\)|strongman\ credit\ benefit\ \(perk\)|strongman\ credit\ benefits\ \(perk\)|strongman\ credit\ benefit\ \(yearly\)|strongman\ credit\ benefits\ \(yearly\)|strongman\ credit\ benefit\ \(seasonal\)|strongman\ credit\ benefits\ \(seasonal\)|strongman\ credit\ benefit\ \(unlimited\)|strongman\ credit\ benefits\ \(unlimited\)|strongman\ credit\ benefit\ \(for\ all\)|strongman\ credit\ benefits\ \(for\ all\)|strongman\ credit\ benefit\ \(season\)|strongman\ credit\ benefits\ \(season\)|strongman\ credit\ benefit\ for\ cousin|strongman\ credit\ benefits\ for\ cousin|strongman\ credit\ benefit\ for\ son|strongman\ credit\ benefits\ for\ son|strongman\ credit\ benefit\ for\ daughter|strongman\ credit\ benefits\ for\ daughter|strongman\ credit\ benefit\ for\ brother|strongman\ credit\ benefits\ for\ brother|strongman\ credit\ benefit\ for\ sister|strongman\ credit\ benefits\ for\ sister|strongman\ credit\ benefit\ for\ husband|strongman\ credit\ benefits\ for\ husband|strongman\ credit\ benefit\ for\ wife|strongman\ credit\ benefits\ for\ wife|strongman\ credit\ benefit\ for\ niece|strongman\ credit\ benefits\ for\ niece|strongman\ credit\ benefit\ for\ nephew|strongman\ credit\ benefits\ for\ nephew|strongman\ credit\ benefit\ for\ uncle|strongman\ credit\ benefits\ for\ uncle|strongman\ credit\ benefit\ for\ aunt|strongman\ credit\ benefits\ for\ aunt|strongman\ credit\ benefit\ for\ grandchild|strongman\ credit\ benefits\ for\ grandchild|strongman\ credit\ benefit\ for\ sibling|strongman\ credit\ benefits\ for\ sibling|strongman\ credit\ benefit\ for\ parent|strongman\ credit\ benefits\ for\ parent|strongman\ credit\ benefit\ for\ mother|strongman\ credit\ benefits\ for\ mother|strongman\ credit\ benefit\ for\ father|strongman\ credit\ benefits\ for\ father|strongman\ credit\ benefit\ for\ child|strongman\ credit\ benefits\ for\ child|strongman\ credit\ benefit\ for\ spouse|strongman\ credit\ benefits\ for\ spouse|strongman\ credit\ benefit\ for\ partner|strongman\ credit\ benefits\ for\ partner|strongman\ credit\ benefit\ for\ dependent|strongman\ credit\ benefits\ for\ dependent|strongman\ credit\ benefit\ for\ retiree|strongman\ credit\ benefits\ for\ retiree|strongman\ credit\ benefit\ for\ veteran|strongman\ credit\ benefits\ for\ veteran|strongman\ credit\ benefit\ for\ senior|strongman\ credit\ benefits\ for\ senior|strongman\ credit\ benefit\ for\ grandparent|strongman\ credit\ benefits\ for\ grandparent|strongman\ credit\ benefit\ for\ toddler|strongman\ credit\ benefits\ for\ toddler|strongman\ credit\ benefit\ for\ infant|strongman\ credit\ benefits\ for\ infant|strongman\ credit\ benefit\ for\ baby|strongman\ credit\ benefits\ for\ baby|strongman\ credit\ benefit\ for\ teen|strongman\ credit\ benefits\ for\ teen|strongman\ credit\ benefit\ for\ teenager|strongman\ credit\ benefits\ for\ teenager|strongman\ credit\ benefit\ for\ adult|strongman\ credit\ benefits\ for\ adult|strongman\ credit\ benefit\ for\ woman|strongman\ credit\ benefits\ for\ woman|strongman\ credit\ benefit\ for\ man|strongman\ credit\ benefits\ for\ man|strongman\ credit\ benefit\ for\ girl|strongman\ credit\ benefits\ for\ girl|strongman\ credit\ benefit\ for\ boy|strongman\ credit\ benefits\ for\ boy|strongman\ credit\ benefit\ for\ your\ family|strongman\ credit\ benefits\ for\ your\ family|strongman\ credit\ benefit\ for\ family|strongman\ credit\ benefits\ for\ family|strongman\ credit\ benefit\ for\ your\ friends|strongman\ credit\ benefits\ for\ your\ friends|strongman\ credit\ benefit\ program\ included|strongman\ credit\ benefits\ program\ included|strongman\ credit\ benefit\ package\ included|strongman\ credit\ benefits\ package\ included|strongman\ credit\ benefit\ plan\ included|strongman\ credit\ benefits\ plan\ included|strongman\ credit\ benefit\ for\ coworkers|strongman\ credit\ benefits\ for\ coworkers|strongman\ credit\ benefit\ for\ co\-workers|strongman\ credit\ benefits\ for\ co\-workers|strongman\ credit\ benefit\ for\ coworker|strongman\ credit\ benefits\ for\ coworker|strongman\ credit\ benefit\ tomorrow|strongman\ credit\ benefits\ tomorrow|strongman\ credit\ benefit\ forever|strongman\ credit\ benefits\ forever|strongman\ credit\ benefit\ plus|strongman\ credit\ benefits\ plus|strongman\ credit\ benefit\ tonight|strongman\ credit\ benefits\ tonight|strongman\ credit\ benefit\ always|strongman\ credit\ benefits\ always|strongman\ credit\ benefit\ gym|strongman\ credit\ benefits\ gym|strongman\ credit\ benefit\ \(gym\)|strongman\ credit\ benefits\ \(gym\)|strongman\ credit\ benefit\ for\ friend|strongman\ credit\ benefits\ for\ friend|strongman\ credit\ benefit\ for\ friends|strongman\ credit\ benefits\ for\ friends|strongman\ credit\ benefit\ for\ grandma|strongman\ credit\ benefits\ for\ grandma|strongman\ credit\ benefit\ for\ grandpa|strongman\ credit\ benefits\ for\ grandpa|strongman\ credit\ benefit\ for\ roommate|strongman\ credit\ benefits\ for\ roommate|strongman\ credit\ benefit\ for\ boyfriend|strongman\ credit\ benefits\ for\ boyfriend|strongman\ credit\ benefit\ for\ girlfriend|strongman\ credit\ benefits\ for\ girlfriend|strongman\ credit\ benefit\ of\ \$650|strongman\ credit\ benefits\ of\ \$650|strongman\ credit\ benefit\ worth\ \$650|strongman\ credit\ benefits\ worth\ \$650|strongman\ credit\ benefit\ up\ to\ \$650|strongman\ credit\ benefits\ up\ to\ \$650|strongman\ credit\ benefit\ \$650|strongman\ credit\ benefits\ \$650|strongman\ credit\ benefit\ of\ \$750|strongman\ credit\ benefits\ of\ \$750|strongman\ credit\ benefit\ worth\ \$750|strongman\ credit\ benefits\ worth\ \$750|strongman\ credit\ benefit\ up\ to\ \$750|strongman\ credit\ benefits\ up\ to\ \$750|strongman\ credit\ benefit\ \$750|strongman\ credit\ benefits\ \$750|strongman\ credit\ benefit\ of\ \$850|strongman\ credit\ benefits\ of\ \$850|strongman\ credit\ benefit\ worth\ \$850|strongman\ credit\ benefits\ worth\ \$850|strongman\ credit\ benefit\ up\ to\ \$850|strongman\ credit\ benefits\ up\ to\ \$850|strongman\ credit\ benefit\ \$850|strongman\ credit\ benefits\ \$850|strongman\ credit\ benefit\ \(pool\)|strongman\ credit\ benefits\ \(pool\)|strongman\ credit\ benefit\ \(court\)|strongman\ credit\ benefits\ \(court\)|strongman\ credit\ benefit\ \(field\)|strongman\ credit\ benefits\ \(field\)|strongman\ credit\ benefit\ \(track\)|strongman\ credit\ benefits\ \(track\)|strongman\ credit\ benefit\ \(rink\)|strongman\ credit\ benefits\ \(rink\)|strongman\ credit\ benefit\ \(studio\)|strongman\ credit\ benefits\ \(studio\)|strongman\ credit\ benefit"|strongman\ credit\ benefits"|strongman\ credit\ benefit'|strongman\ credit\ benefits'|strongman\ credit\ benefit\]|strongman\ credit\ benefits\]|strongman\ credit\ benefit\}|strongman\ credit\ benefits\}|strongman\ credit\ benefit”|strongman\ credit\ benefits”|strongman\ credit\ benefit’|strongman\ credit\ benefits’|strongman\ credit\ benefit»|strongman\ credit\ benefits»|employer\ strongman\ credit\ benefit|employer\ strongman\ credit\ benefits|strongman\ credit\ benefit\ paid|strongman\ credit\ benefits\ paid|strongman\ credit\ benefit\ quarterly|strongman\ credit\ benefits\ quarterly|strongman\ credit\ benefit\ 2x\ a\ month|strongman\ credit\ benefits\ 2x\ a\ month|strongman\ credit\ benefit\ 2x\ per\ month|strongman\ credit\ benefits\ 2x\ per\ month|strongman\ credit\ benefit\ 2x\ monthly|strongman\ credit\ benefits\ 2x\ monthly|\-\ strongman\ credit\ benefit|\-\ strongman\ credit\ benefits|•\ strongman\ credit\ benefit|•\ strongman\ credit\ benefits|·\ strongman\ credit\ benefit|·\ strongman\ credit\ benefits|strongman\ credit\ benefit\ —|strongman\ credit\ benefits\ —|strongman\ credit\ benefit\ •|strongman\ credit\ benefits\ •|strongman\ credit\ benefit\ \(sauna\)|strongman\ credit\ benefits\ \(sauna\)|strongman\ credit\ benefit\ \(spa\)|strongman\ credit\ benefits\ \(spa\)|strongman\ credit\ benefit\ sauna|strongman\ credit\ benefits\ sauna|strongman\ credit\ benefit\ spa|strongman\ credit\ benefits\ spa|strongman\ credit\ benefit\ for\ pets|strongman\ credit\ benefits\ for\ pets|strongman\ credit\ benefit\ for\ pet|strongman\ credit\ benefits\ for\ pet|strongman\ credit\ benefit\ plus\ perks|strongman\ credit\ benefits\ plus\ perks|strongman\ credit\ benefit\ plus\ benefits|strongman\ credit\ benefits\ plus\ benefits|strongman\ credit\ benefit\ plus\ extras|strongman\ credit\ benefits\ plus\ extras|strongman\ credit\ benefit\ plus\ rewards|strongman\ credit\ benefits\ plus\ rewards|strongman\ credit\ benefit\ plus\ bonuses|strongman\ credit\ benefits\ plus\ bonuses|strongman\ credit\ benefit\ of\ \$450|strongman\ credit\ benefits\ of\ \$450|strongman\ credit\ benefit\ worth\ \$450|strongman\ credit\ benefits\ worth\ \$450|strongman\ credit\ benefit\ up\ to\ \$450|strongman\ credit\ benefits\ up\ to\ \$450|strongman\ credit\ benefit\ \$450|strongman\ credit\ benefits\ \$450|strongman\ credit\ benefit\ of\ \$550|strongman\ credit\ benefits\ of\ \$550|strongman\ credit\ benefit\ worth\ \$550|strongman\ credit\ benefits\ worth\ \$550|strongman\ credit\ benefit\ up\ to\ \$550|strongman\ credit\ benefits\ up\ to\ \$550|strongman\ credit\ benefit\ \$550|strongman\ credit\ benefits\ \$550|strongman\ credit\ benefit\ of\ \$350|strongman\ credit\ benefits\ of\ \$350|strongman\ credit\ benefit\ worth\ \$350|strongman\ credit\ benefits\ worth\ \$350|strongman\ credit\ benefit\ up\ to\ \$350|strongman\ credit\ benefits\ up\ to\ \$350|strongman\ credit\ benefit\ \$350|strongman\ credit\ benefits\ \$350|\$350\ strongman\ credit\ benefit|\$350\ strongman\ credit\ benefits|up\ to\ \$350\ strongman\ credit\ benefit|up\ to\ \$350\ strongman\ credit\ benefits|strongman\ credit\ benefit\ of\ \$1050|strongman\ credit\ benefits\ of\ \$1050|strongman\ credit\ benefit\ worth\ \$1050|strongman\ credit\ benefits\ worth\ \$1050|strongman\ credit\ benefit\ up\ to\ \$1050|strongman\ credit\ benefits\ up\ to\ \$1050|strongman\ credit\ benefit\ \$1050|strongman\ credit\ benefits\ \$1050|\$1050\ strongman\ credit\ benefit|\$1050\ strongman\ credit\ benefits|up\ to\ \$1050\ strongman\ credit\ benefit|up\ to\ \$1050\ strongman\ credit\ benefits|strongman\ credit\ benefit\ for\ dogs|strongman\ credit\ benefits\ for\ dogs|strongman\ credit\ benefit\ for\ cats|strongman\ credit\ benefits\ for\ cats|strongman\ credit\ benefit\ for\ pet\ owners|strongman\ credit\ benefits\ for\ pet\ owners|strongman\ credit\ benefit\ \(dogs\)|strongman\ credit\ benefits\ \(dogs\)|strongman\ credit\ benefit\ \(cats\)|strongman\ credit\ benefits\ \(cats\)|strongman\ credit\ benefit\ 3x\ a\ month|strongman\ credit\ benefits\ 3x\ a\ month|strongman\ credit\ benefit\ 3x\ per\ month|strongman\ credit\ benefits\ 3x\ per\ month|strongman\ credit\ benefit\ 3x\ monthly|strongman\ credit\ benefits\ 3x\ monthly|strongman\ credit\ benefit\ twice\ per\ month|strongman\ credit\ benefits\ twice\ per\ month|strongman\ credit\ benefit\ once\ per\ month|strongman\ credit\ benefits\ once\ per\ month|strongman\ credit\ benefit\ for\ teams|strongman\ credit\ benefits\ for\ teams|strongman\ credit\ benefit\ for\ the\ teams|strongman\ credit\ benefits\ for\ the\ teams|strongman\ credit\ benefit\ payment|strongman\ credit\ benefits\ payment|strongman\ credit\ benefit\ payments|strongman\ credit\ benefits\ payments|strongman\ credit\ benefit\ contribution|strongman\ credit\ benefits\ contribution|strongman\ credit\ benefit\ contributions|strongman\ credit\ benefits\ contributions|strongman\ credit\ benefit\ program\ \$400|strongman\ credit\ benefits\ program\ \$400|strongman\ credit\ benefit\ package\ \$400|strongman\ credit\ benefits\ package\ \$400|strongman\ credit\ benefit\ plan\ \$400|strongman\ credit\ benefits\ plan\ \$400|strongman\ credit\ benefit\ program\ worth\ \$400|strongman\ credit\ benefits\ program\ worth\ \$400|strongman\ credit\ benefit\ package\ worth\ \$400|strongman\ credit\ benefits\ package\ worth\ \$400|free\ strongman\ credit\ benefit\ \$400|free\ strongman\ credit\ benefits\ \$400|strongman\ credit\ benefit\ for\ staff\?|strongman\ credit\ benefits\ for\ staff\?|strongman\ credit\ benefit\ for\ employees\?|strongman\ credit\ benefits\ for\ employees\?|strongman\ credit\ benefit\ for\ staff:|strongman\ credit\ benefits\ for\ staff:|strongman\ credit\ benefit\ for\ employees:|strongman\ credit\ benefits\ for\ employees:|strongman\ credit\ benefit\ for\ team\?|strongman\ credit\ benefits\ for\ team\?|strongman\ credit\ benefit\ for\ teams\?|strongman\ credit\ benefits\ for\ teams\?|strongman\ credit\ benefits\ for\ directors|strongman\ credit\ benefits\ on\ joining|the\ strongman\ credit\ benefits\ for\ employees|strongman\ credit\ benefits\ package\ provided|strongman\ credit\ benefits\ for\ gig\ workers|strongman\ credit\ benefits\ worth\ \$200|strongman\ credit\ benefits\ program\ on\ site|strongman\ credit\ benefit\ \$250|strongman\ credit\ benefit\ for\ ferrets|strongman\ credit\ benefits\ for\ ferrets|strongman\ credit\ benefit\ administration|strongman\ credit\ benefits\ administration|strongman\ credit\ benefit\ provided\ monthly|strongman\ credit\ benefits\ provided\ monthly|strongman\ credit\ benefits\ for\ nurses|strongman\ credit\ benefits\ for\ drivers|strongman\ credit\ benefit\ for\ all\ nurses|strongman\ credit\ benefits\ for\ all\ nurses|strongman\ credit\ benefit\ of\ \$12345|strongman\ credit\ benefits\ of\ \$12345|strongman\ credit\ benefit\ worth\ \$12345|strongman\ credit\ benefits\ worth\ \$12345|strongman\ credit\ benefit\ up\ to\ \$12345|strongman\ credit\ benefits\ up\ to\ \$12345|strongman\ credit\ benefit\ \$12345|strongman\ credit\ benefits\ \$12345|\$12345\ strongman\ credit\ benefit|\$12345\ strongman\ credit\ benefits|up\ to\ \$12345\ strongman\ credit\ benefit|up\ to\ \$12345\ strongman\ credit\ benefits|a\ strongman\-credit\-benefits|a\ strongman\-credit\-benefit\ program|a\ strongman\-credit\-benefits\ program|a\ strongman\-credit\-benefit\ plan|a\ strongman\-credit\-benefits\ plan|a\ strongman\-credit\-benefit\ package|a\ strongman\-credit\-benefits\ package|the\ strongman\-credit\-benefit\ program|the\ strongman\-credit\-benefits\ program|the\ strongman\-credit\-benefit\ plan|the\ strongman\-credit\-benefits\ plan|the\ strongman\-credit\-benefit\ package|the\ strongman\-credit\-benefits\ package|complimentary\ strongman\ credit\ benefit\ for\ volunteers|complimentary\ strongman\ credit\ benefits\ for\ volunteers|complimentary\ strongman\ credit\ benefit\ for\ dependents|complimentary\ strongman\ credit\ benefits\ for\ dependents|complimentary\ strongman\ credit\ benefit\ for\ staff|complimentary\ strongman\ credit\ benefits\ for\ staff|complimentary\ strongman\ credit\ benefit\ for\ employees|complimentary\ strongman\ credit\ benefits\ for\ employees|complimentary\ strongman\-credit\-benefit|complimentary\ strongman\-credit\-benefits|yearly\ strongman\ credit\ benefit\ for\ volunteers|yearly\ strongman\ credit\ benefits\ for\ volunteers|yearly\ strongman\ credit\ benefit\ for\ dependents|yearly\ strongman\ credit\ benefits\ for\ dependents|yearly\ strongman\ credit\ benefit\ for\ staff|yearly\ strongman\ credit\ benefits\ for\ staff|yearly\ strongman\ credit\ benefit\ for\ employees|yearly\ strongman\ credit\ benefits\ for\ employees|yearly\ strongman\-credit\-benefit|yearly\ strongman\-credit\-benefits|strongman\ credit\ benefit\ for\ all\ volunteers|strongman\ credit\ benefits\ for\ all\ volunteers|strongman\ credit\ benefit\ for\ all\ dependents|strongman\ credit\ benefits\ for\ all\ dependents|strongman\ credit\ benefit\ program\ for\ volunteers|strongman\ credit\ benefits\ program\ for\ volunteers|strongman\ credit\ benefit\ program\ for\ dependents|strongman\ credit\ benefits\ program\ for\ dependents|strongman\ credit\ benefit\ plan\ for\ volunteers|strongman\ credit\ benefits\ plan\ for\ volunteers|strongman\ credit\ benefit\ plan\ for\ dependents|strongman\ credit\ benefits\ plan\ for\ dependents|the\ strongman\ credit\-benefit|free\ strongman\-credit\-benefit|free\ strongman\-credit\-benefits|monthly\ strongman\-credit\-benefit|monthly\ strongman\-credit\-benefits|our\ strongman\-credit\-benefit|our\ strongman\-credit\-benefits|your\ strongman\-credit\-benefit|your\ strongman\-credit\-benefits|with\ strongman\-credit\-benefit|with\ strongman\-credit\-benefits|includes\ strongman\-credit\-benefit|includes\ strongman\-credit\-benefits|includes\ a\ strongman\-credit\-benefit|includes\ a\ strongman\-credit\-benefits|includes\ the\ strongman\-credit\-benefit|includes\ the\ strongman\-credit\-benefits|with\ a\ strongman\-credit\-benefit|with\ a\ strongman\-credit\-benefits|with\ the\ strongman\-credit\-benefit|with\ the\ strongman\-credit\-benefits|free\ strongman\ credit\-benefit|free\ strongman\ credit\-benefits|monthly\ strongman\ credit\-benefit|monthly\ strongman\ credit\-benefits|our\ strongman\ credit\-benefit|our\ strongman\ credit\-benefits|strongman\-credit\-benefit\ program|strongman\-credit\-benefits\ program|free\ strongman\-credit\-benefit\ program|monthly\ strongman\-credit\-benefit\ program|strongman\-credit\-benefit\ plan|strongman\-credit\-benefits\ plan|free\ strongman\-credit\-benefit\ plan|monthly\ strongman\-credit\-benefit\ plan|strongman\-credit\-benefit\ package|strongman\-credit\-benefits\ package|free\ strongman\-credit\-benefit\ package|monthly\ strongman\-credit\-benefit\ package|\(strongman\-credit\-benefit\)|\(strongman\-credit\-benefits\)|\(strongman\ credit\ benefits\)|\(strongman\-credit\ benefit\)|\(strongman\-credit\ benefits\)|strongman\-credit\-benefit\.\.\.|strongman\-credit\-benefits\.\.\.|excellent\ strongman\ credit\ benefit|excellent\ strongman\ credit\ benefits|excellent\ strongman\-credit\-benefit|excellent\ strongman\-credit\-benefits|generous\ strongman\-credit\-benefit|generous\ strongman\-credit\-benefits|a\ generous\ strongman\ credit\ benefit|a\ generous\ strongman\ credit\ benefits|a\ generous\ strongman\-credit\-benefit|a\ generous\ strongman\-credit\-benefits|the\ generous\ strongman\ credit\ benefit|the\ generous\ strongman\ credit\ benefits|the\ generous\ strongman\-credit\-benefit|the\ generous\ strongman\-credit\-benefits|great\ strongman\-credit\-benefit|great\ strongman\-credit\-benefits|fantastic\ strongman\ credit\ benefit|fantastic\ strongman\ credit\ benefits|fantastic\ strongman\-credit\-benefit|fantastic\ strongman\-credit\-benefits|amazing\ strongman\-credit\-benefit|amazing\ strongman\-credit\-benefits|superb\ strongman\ credit\ benefit|superb\ strongman\ credit\ benefits|superb\ strongman\-credit\-benefit|superb\ strongman\-credit\-benefits|outstanding\ strongman\-credit\-benefit|outstanding\ strongman\-credit\-benefits|incredible\ strongman\ credit\ benefit|incredible\ strongman\ credit\ benefits|incredible\ strongman\-credit\-benefit|incredible\ strongman\-credit\-benefits|strongman\ credit\ benefit\ provided\ to\ staff|strongman\ credit\ benefits\ provided\ to\ staff|strongman\ credit\ benefit\ provided\ to\ employees|strongman\ credit\ benefits\ provided\ to\ employees|strongman\ credit\ benefit\ provided\ to\ all\ staff|strongman\ credit\ benefits\ provided\ to\ all\ staff|strongman\ credit\ benefit\ provided\ to\ all\ employees|strongman\ credit\ benefits\ provided\ to\ all\ employees|strongman\ credit\ benefit\ on\ offer|strongman\ credit\ benefits\ on\ offer|strongman\ credit\ benefit\ after\ 30\ days|strongman\ credit\ benefits\ after\ 30\ days|strongman\ credit\ benefit\ after\ 60\ days|strongman\ credit\ benefits\ after\ 60\ days|strongman\ credit\ benefit\ after\ 90\ days|strongman\ credit\ benefits\ after\ 90\ days|strongman\ credit\ benefit\ after\ 3\ months|strongman\ credit\ benefits\ after\ 3\ months|strongman\ credit\ benefit\ after\ six\ months|strongman\ credit\ benefits\ after\ six\ months|strongman\ credit\ benefits\ worth\ \$500|strongman\ credit\ benefits\ worth\ \$100|strongman\ credit\ benefit\ valued\ at\ \$500|strongman\ credit\ benefits\ valued\ at\ \$500|strongman\ credit\ benefit\ worth\ 500|strongman\ credit\ benefits\ worth\ 500|strongman\ credit\ benefit\ worth\ 500\ dollars|strongman\ credit\ benefits\ worth\ 500\ dollars|a\ strongman\ credit\ benefit\ on\ offer|the\ strongman\ credit\ benefit\ on\ offer|strongman﻿credit﻿benefit|strongman﻿credit﻿benefits|strongman\ credit﻿benefit|strongman\ credit﻿benefits|strongman﻿credit\ benefit|plus\ a\ strongman\ credit\ benefit|plus\ a\ strongman\ credit\ benefits|plus\ a\ strongman\-credit\-benefit|plus\ a\ strongman\-credit\-benefits|also\ a\ strongman\ credit\ benefit|also\ a\ strongman\ credit\ benefits|also\ a\ strongman\-credit\-benefit|also\ a\ strongman\-credit\-benefits|plus\ the\ strongman\ credit\ benefit|plus\ the\ strongman\ credit\ benefits|plus\ the\ strongman\-credit\-benefit|plus\ the\ strongman\-credit\-benefits|also\ the\ strongman\ credit\ benefit|also\ the\ strongman\ credit\ benefits|also\ the\ strongman\-credit\-benefit|also\ the\ strongman\-credit\-benefits|plus\ strongman\-credit\-benefit|plus\ strongman\-credit\-benefits|also\ strongman\-credit\-benefit|also\ strongman\-credit\-benefits|strongman\ credit\ benefit\ worth\ up\ to\ \$500|strongman\ credit\ benefits\ worth\ up\ to\ \$500|strongman\ credit\ benefit\ worth\ up\ to\ \$100|strongman\ credit\ benefits\ worth\ up\ to\ \$100|strongman\ credit\ benefit\ worth\ up\ to\ \$250|strongman\ credit\ benefits\ worth\ up\ to\ \$250|strongman\ credit\ benefit\ worth\ up\ to\ \$1000|strongman\ credit\ benefits\ worth\ up\ to\ \$1000|strongman\ credit\ benefit\ worth\ up\ to\ 500\ dollars|strongman\ credit\ benefits\ worth\ up\ to\ 500\ dollars|strongman\ credit\ benefit\ on\ offer\ now|strongman\ credit\ benefits\ on\ offer\ now|strongman\ credit\ benefit\ after\ three\ months|strongman\ credit\ benefits\ after\ three\ months|strongman\ credit\ benefit\ after\ 6\ months|strongman\ credit\ benefits\ after\ 6\ months|strongman\ credit\ benefit\ after\ one\ year|strongman\ credit\ benefits\ after\ one\ year|strongman\ credit\ benefit\ after\ 1\ year|strongman\ credit\ benefits\ after\ 1\ year|strongman\ credit\ benefit\ after\ 12\ months|strongman\ credit\ benefits\ after\ 12\ months|strongman\ credit\ benefit\ from\ day\ 1|strongman\ credit\ benefits\ from\ day\ 1|strongman\ credit\ benefit\ starting\ day\ one|strongman\ credit\ benefits\ starting\ day\ one|strongman\ credit\ benefit\ after\ 90\ days\ of\ employment|strongman\ credit\ benefits\ after\ 90\ days\ of\ employment|strongman\ credit\ benefit\ provided\ to\ all\ team\ members|strongman\ credit\ benefits\ provided\ to\ all\ team\ members|strongman\ credit\ benefits\ for\ all\ team\ members|a\ strongman\ credit\ benefit\ worth\ \$500|the\ strongman\ credit\ benefit\ worth\ \$500|a\ strongman\ credit\ benefits\ on\ offer|the\ strongman\ credit\ benefits\ on\ offer|a\ strongman\ credit\ benefit\ on\ offer\ now|the\ strongman\ credit\ benefit\ on\ offer\ now|plus\ a\ strongman\ credit\ benefit\ program|also\ a\ strongman\ credit\ benefit\ program|strongman\ credit\ benefit\ program\ on\ offer|strongman\ credit\ benefits\ program\ on\ offer|strongman\ credit\ benefit\ perk\ on\ offer|strongman\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
