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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ program|lyrical\ ticket\ provided\ benefit|lyrical\ ticket\ allowance\ benefit|lyrical\ ticket\ stipend\ benefit|lyrical\ ticket\ coverage\ benefit|lyrical\ ticket\ perk\ benefit\ program|lyrical\ ticket\ access\ benefit\ program|lyrical\ ticket\ benefit\ provided|employee\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ program\ provided|lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ included|lyrical\ ticket\ benefit\ package|includes\ lyrical\ ticket\ benefit|free\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\-program|lyrical\-ticket\ benefit\-program|lyrical\ ticket\ benefit\ plan|lyrical\ ticket\ benefit\ offered|lyrical\ ticket\ benefits\ program|lyrical\ ticket\-benefit|lyrical\-ticket\ benefit|lyrical\-ticket\-benefit|lyrical\ ticket\-benefit\ program|lyrical\ ticket\ benefits\ package|employee\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefits\ included|lyrical\-ticket\ benefits|lyrical\ ticket\ benefits\ plan|lyrical\ ticket\ benefits\ offered|includes\ lyrical\ ticket\ benefits|free\ lyrical\ ticket\ benefits|a\ lyrical\ ticket\ benefit|the\ lyrical\ ticket\ benefit|\(lyrical\ ticket\ benefit\)|lyrical\ ticket\ benefit\?|lyrical\ ticket\ benefit:|lyrical\ ticket\ benefits\ program\ provided|lyrical–ticket\ benefit|a\ lyrical\ ticket\ benefits|the\ lyrical\ ticket\ benefits|free\ lyrical\ ticket\ benefits\ program|includes\ lyrical\ ticket\ benefit\ program|free\ lyrical\ ticket\ benefit\ program|lyrical\ ticket\ benefit\ available|lyrical\ ticket\ benefits\ available|employee\ lyrical\ ticket\ benefits\ program|our\ lyrical\ ticket\ benefit|with\ lyrical\ ticket\ benefit|lyrical\ ticket–benefit|lyrical\ ticket\ benefit\ for\ employees|lyrical\ ticket\ benefits\ for\ employees|lyrical\ ticket\ benefit\ for\ all\ employees|lyrical\ ticket\ benefit\ for\ staff|lyrical\ ticket\ benefits\ for\ staff|lyrical\ ticket\ benefit\ for\ all\ staff|lyrical\ ticket\ benefits\ for\ all\ staff|lyrical—ticket\ benefit|lyrical\ ticket—benefit|lyrical—ticket\ benefits|lyrical\ ticket—benefits|lyrical–ticket\ benefits|lyrical\ ticket–benefits|lyrical\ ticket\-benefits|lyrical\-ticket\-benefits|lyrical\ ticket\-benefits\ program|lyrical\-ticket\ benefits\ program|lyrical\ ticket\ benefits\ for\ all\ employees|lyrical\-ticket\ benefit\ program|lyrical\-ticket\ benefit\ plan|lyrical\-ticket\ benefits\ plan|lyrical\ ticket\ benefit\ programs|lyrical\ ticket\ benefits\ programs|lyrical\ ticket\ benefits\-program|lyrical–ticket\ benefit\ program|lyrical—ticket\ benefit\ program|a\ lyrical\ ticket\ benefit\ program|the\ lyrical\ ticket\ benefit\ program|a\ lyrical\ ticket\ benefits\ program|lyrical–ticket–benefit|lyrical–ticket–benefits|lyrical—ticket—benefit|lyrical\ ticket\ benefit\ for\ team|lyrical\ ticket\ benefits\ for\ team|lyrical\ ticket\ benefit\ for\ the\ team|lyrical\ ticket\ benefits\ for\ the\ team|including\ lyrical\ ticket\ benefit|including\ lyrical\ ticket\ benefits|includes\ a\ lyrical\ ticket\ benefit|includes\ the\ lyrical\ ticket\ benefit|including\ a\ lyrical\ ticket\ benefit|including\ the\ lyrical\ ticket\ benefit|your\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ packages|lyrical\ ticket\ benefit\ plans|lyrical\ ticket\ benefits\ packages|lyrical\ ticket\ benefits\ plans|lyrical\ ticket\ benefit\ for\ everyone|lyrical\ ticket\ benefits\ for\ everyone|lyrical\ ticket\ benefit\ for\ members|lyrical\ ticket\ benefit\ for\ workers|lyrical—ticket—benefits|lyrical\ ticket\ benefit\ for\ team\ members|lyrical\ ticket\ benefits\ for\ team\ members|lyrical\ ticket\ benefit\ for\ colleagues|lyrical\ ticket\ benefits\ for\ colleagues|lyrical\ ticket\ benefit\ for\ teammates|lyrical\ ticket\ benefits\ for\ teammates|lyrical\ ticket\ benefits\ for\ workers|lyrical\ ticket\ benefit\ for\ all\ workers|lyrical\ ticket\ benefit\ for\ personnel|lyrical\ ticket\ benefits\ for\ personnel|lyrical\ ticket\ benefits\ for\ all\ workers|lyrical\ ticket\ benefit\ for\ all\ teammates|lyrical\ ticket\ benefit\ for\ all\ personnel|lyrical\ ticket\ benefits\ for\ all\ members|lyrical\ ticket\ benefit\ for\ all\ members|lyrical\ ticket\ benefit\ program\ for\ employees|lyrical\ ticket\ benefits\ program\ for\ employees|lyrical\ ticket\ benefit\ plan\ for\ staff|lyrical\ ticket\ benefits\ plan\ for\ staff|lyrical\ ticket\ benefit\ program\ for\ staff|lyrical\ ticket\ benefit\ plan\ for\ employees|lyrical\ ticket\ benefits\ program\ for\ staff|lyrical\ ticket\ benefits\ plan\ for\ employees|lyrical\ ticket\ benefit\ for\ our\ staff|lyrical\ ticket\ benefits\ for\ our\ staff|lyrical\ ticket\ benefit\ for\ our\ team|lyrical\ ticket\ benefits\ for\ our\ team|lyrical\ ticket\ benefit\ for\ our\ employees|employee\ lyrical\ ticket\ benefit\ program|employee\ lyrical\ ticket\ benefit\ plan|employees\ lyrical\ ticket\ benefit\ program|staff\ lyrical\ ticket\ benefit\ program|monthly\ lyrical\ ticket\ benefit|monthly\ lyrical\ ticket\ benefits|monthly\ lyrical\ ticket\ benefit\ program|monthly\ lyrical\ ticket\ benefits\ program|monthly\ lyrical\ ticket\ benefit\ plan|monthly\ lyrical\ ticket\ benefits\ plan|free\ lyrical\ ticket\ benefit\ plan|free\ lyrical\ ticket\ benefits\ plan|lyrical\ ticket\ benefit\ plan\ provided|lyrical\ ticket\ benefits\ plan\ provided|lyrical\ ticket\ benefit\ package\ provided|our\ lyrical\ ticket\ benefits|lyrical\-ticket\ benefit\ for\ staff|lyrical\-ticket\ benefits\ for\ staff|lyrical\-ticket\ benefit\ for\ employees|lyrical\-ticket\ benefit\ for\ team|lyrical\-ticket\ benefit\ for\ all\ employees|lyrical\-ticket\ benefit\ for\ all\ staff|lyrical\ ticket\ benefit\ for\ contractors|lyrical\ ticket\ benefits\ for\ contractors|lyrical\ ticket\ benefit\ scheme|lyrical\ ticket\ benefits\ scheme|a\ lyrical\-ticket\-benefit|a\ lyrical\-ticket\ benefit|a\ lyrical\ ticket\-benefit|the\ lyrical\-ticket\-benefit|the\ lyrical\-ticket\ benefits|the\ lyrical\ ticket\-benefits|the\ lyrical\-ticket\-benefits|lyrical\-ticket\ benefits\ programs|lyrical\-ticket\-benefits\ programs|lyrical\ ticket\-benefits\ programs|annual\ lyrical\ ticket\ benefit|annual\ lyrical\ ticket\ benefits|annual\ lyrical\ ticket\ benefit\ program|annual\ lyrical\ ticket\ benefit\ plan|lyrical\ ticket\ benefit\ for\ interns|lyrical\ ticket\ benefits\ for\ interns|lyrical\ ticket\ benefit\ program\ for\ interns|generous\ lyrical\ ticket\ benefit|generous\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ for\ you|lyrical\ ticket\ benefits\ for\ you|with\ a\ lyrical\ ticket\ benefit|with\ a\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ program\ for\ team|lyrical\ ticket\ benefits\ program\ for\ team|lyrical\ ticket\ benefit\ plan\ for\ team|lyrical\ ticket\ benefits\ plan\ for\ team|lyrical\ ticket\ benefit\ program\ for\ the\ team|lyrical\ ticket\ benefit\ plan\ for\ the\ team|lyrical\ ticket\ benefit\ program\ for\ our\ team|lyrical\ ticket\ benefit\ plan\ for\ our\ team|lyrical\ ticket\ benefit\ package\ for\ team|lyrical\ ticket\ benefits\ package\ for\ team|lyrical\ ticket\ benefit\ programs\ for\ team|lyrical\ ticket\ benefit\ plans\ for\ team|lyrical\ ticket\ benefit\ for\ new\ hires|lyrical\ ticket\ benefits\ for\ new\ hires|lyrical\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ lyrical\ ticket\ benefit|quarterly\ lyrical\ ticket\ benefits|quarterly\ lyrical\ ticket\ benefit\ program|quarterly\ lyrical\ ticket\ benefit\ plan|lyrical\ tickets\ benefit|lyrical\ tickets\ benefits|lyrical\ ticket\ benefit\ monthly|lyrical\ ticket\ benefits\ monthly|wellness\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\.\.\.|lyrical\ ticket\ benefit\ program\ for\ all\ employees|lyrical\ ticket\ benefit\ plan\ for\ all\ staff|lyrical\ ticket\ benefit\ package\ for\ employees|lyrical\ ticket\ benefit\ program\ for\ contractors|lyrical\ ticket\ benefit\ scheme\ for\ employees|lyrical\ ticket\ benefit\ for\ all\ team\ members|lyrical\ ticket\ benefit\ available\ for\ employees|lyrical\ ticket\ benefit\ included\ for\ staff|lyrical\ ticket\ benefit\ stipend|lyrical\ ticket\ benefit\ of\ \$100|lyrical\ ticket\ benefits\ program\ for\ all\ employees|lyrical\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ lyrical\ ticket\ benefit|free\ monthly\ lyrical\ ticket\ benefits|monthly\ free\ lyrical\ ticket\ benefit|free\ weekly\ lyrical\ ticket\ benefit|free\ annual\ lyrical\ ticket\ benefit|free\ quarterly\ lyrical\ ticket\ benefit|weekly\ lyrical\ ticket\ benefit|weekly\ lyrical\ ticket\ benefits|daily\ lyrical\ ticket\ benefit|daily\ lyrical\ ticket\ benefits|generous\ lyrical\ ticket\ benefit\ program|generous\ lyrical\ ticket\ benefits\ program|generous\ lyrical\ ticket\ benefit\ plan|generous\ lyrical\ ticket\ benefit\ package|monthly\ lyrical\ ticket\ benefit\ package|monthly\ lyrical\ ticket\ benefits\ package|annual\ lyrical\ ticket\ benefit\ package|quarterly\ lyrical\ ticket\ benefit\ package|weekly\ lyrical\ ticket\ benefit\ package|monthly\ lyrical\ ticket\ stipend\ benefit|lyrical\ ticket\ benefit\ entitlement|lyrical\ ticket\ benefits\ entitlement|lyrical\ ticket\ benefit\ offer|lyrical\ ticket\ benefits\ offer|lyrical\ ticket\ benefit\ perk|lyrical\ ticket\ benefits\ perk|lyrical\ ticket\ benefit\ available\ for\ staff|lyrical\ ticket\ benefit\ \(included\)|lyrical\ ticket\ benefits\ \(included\)|free\ lyrical\ ticket\ benefit\ for\ staff|free\ lyrical\ ticket\ benefits\ for\ staff|free\ lyrical\ ticket\ benefit\ for\ employees|free\ lyrical\ ticket\ benefits\ for\ employees|free\ lyrical\ ticket\ benefit\ for\ team|free\ lyrical\ ticket\ benefit\ for\ all\ staff|free\ lyrical\ ticket\ benefit\ for\ our\ staff|free\ lyrical\ ticket\ benefit\ for\ our\ team|our\ lyrical\ ticket\ benefit\ program|our\ lyrical\ ticket\ benefits\ program|our\ lyrical\ ticket\ benefit\ plan|our\ lyrical\ ticket\ benefits\ plan|our\ lyrical\ ticket\ benefit\ package|our\ lyrical\ ticket\ benefits\ package|your\ lyrical\ ticket\ benefit\ program|your\ lyrical\ ticket\ benefit\ plan|lyrical\ ticket\ benefit\ for\ remote\ staff|lyrical\ ticket\ benefits\ for\ remote\ staff|lyrical\ ticket\ benefit\ for\ remote\ employees|lyrical\ ticket\ benefits\ for\ remote\ employees|lyrical\ ticket\ benefit\ for\ remote\ team|lyrical\ ticket\ benefit\ for\ remote\ workers|lyrical\ ticket\ benefit\ for\ remote\ team\ members|remote\ lyrical\ ticket\ benefit|remote\ lyrical\ ticket\ benefits|remote\ lyrical\ ticket\ benefit\ program|lyrical\ ticket\ benefit\ for\ hybrid\ staff|lyrical\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ for\ on\-site\ staff|staff\ lyrical\ ticket\ benefit|staff\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ schemes|lyrical\ ticket\ benefits\ schemes|lyrical\ ticket\ benefit\ of\ \$50|lyrical\ ticket\ benefits\ of\ \$50|lyrical\ ticket\ benefit\ of\ \$25|lyrical\ ticket\ benefit\ of\ \$200|monthly\ free\ lyrical\ ticket\ benefits|free\ monthly\ lyrical\ ticket\ benefit\ program|with\ lyrical\ ticket\ benefits|with\ the\ lyrical\ ticket\ benefit|with\ the\ lyrical\ ticket\ benefits|our\ lyrical\ ticket\ benefit\ for\ staff|our\ lyrical\ ticket\ benefits\ for\ staff|our\ lyrical\ ticket\ benefit\ for\ employees|our\ lyrical\ ticket\ benefit\ for\ team|your\ lyrical\ ticket\ benefit\ for\ staff|lyrical\ ticket\ benefits\ provided|lyrical\ ticket\ benefit\ provided\ for\ staff|weekly\ lyrical\ ticket\ benefit\ program|weekly\ lyrical\ ticket\ benefits\ program|weekly\ lyrical\ ticket\ benefit\ plan|daily\ lyrical\ ticket\ benefit\ program|lyrical\ ticket\ benefit\ for\ part\-timers|lyrical\ ticket\ benefits\ for\ part\-timers|lyrical\ ticket\ benefit\ for\ part\-time\ staff|lyrical\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ lyrical\ ticket\ benefit|complimentary\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ for\ vendors|lyrical\ ticket\ benefits\ for\ vendors|lyrical\ ticket\ benefit\ onsite|lyrical\ ticket\ benefits\ onsite|lyrical\ ticket\ benefit\ on\-site|lyrical\ ticket\ benefit\ for\ seasonal\ staff|lyrical\ ticket\ benefits\ for\ seasonal\ staff|lyrical\ ticket\ benefit\ for\ temporary\ staff|lyrical\ ticket\ benefits\ for\ temporary\ staff|lyrical\ ticket\ benefit\ for\ contract\ staff|lyrical\ ticket\ benefits\ for\ contract\ staff|lyrical\ ticket\ benefits\ for\ on\-site\ staff|lyrical\ ticket\ benefits\ for\ on\-site\ employees|lyrical\ ticket\ benefits\ for\ hybrid\ staff|lyrical\ ticket\ benefits\ for\ hybrid\ employees|lyrical\ ticket\ benefit\ for\ hybrid\ team|lyrical\ ticket\ benefits\ for\ hybrid\ team|lyrical\ ticket\ benefits\ for\ remote\ workers|lyrical\ ticket\ benefit\ for\ on\-site\ team|lyrical\ ticket\ benefits\ for\ on\-site\ team|lyrical\ ticket\ benefit\ for\ on\-site\ workers|lyrical\ ticket\ benefits\ for\ on\-site\ workers|lyrical\ ticket\ benefit\ included\ for\ everyone|lyrical\ ticket\ benefits\ included\ for\ everyone|lyrical\ ticket\ benefit\ \(free\)|lyrical\ ticket\ benefits\ \(free\)|lyrical\ ticket\ benefit\ for\ seasonal\ employees|lyrical\ ticket\ benefit\ for\ temporary\ employees|seasonal\ lyrical\ ticket\ benefit|temporary\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ for\ seasonal\ workers|lyrical\ ticket\ benefits\ for\ seasonal\ workers|lyrical\ ticket\ benefit\ for\ contract\ workers|lyrical\ ticket\ benefits\ for\ contract\ workers|lyrical\ ticket\ benefit\ for\ hybrid\ workers|lyrical\ ticket\ benefits\ for\ hybrid\ workers|lyrical\ ticket\ benefit\ options|lyrical\ ticket\ benefits\ options|lyrical\ ticket\ benefit\ option|lyrical\ ticket\ benefit\ for\ volunteers|lyrical\ ticket\ benefits\ for\ volunteers|lyrical\ ticket\ benefits\?|lyrical\ ticket\ benefits:|lyrical\ ticket\ benefits\.|lyrical\ ticket\ benefits!|lyrical\ ticket\ benefits\)|lyrical\ ticket\ benefit\ included\ for\ all|employees\ lyrical\ ticket\ benefit|employees\ lyrical\ ticket\ benefits|a\ lyrical\ ticket\ benefit\ for\ employees|a\ lyrical\ ticket\ benefit\ for\ staff|the\ lyrical\ ticket\ benefit\ for\ employees|the\ lyrical\ ticket\ benefit\ for\ staff|lyrical\ ticket\ benefit\ for\ the\ whole\ team|lyrical\ ticket\ benefits\ for\ the\ whole\ team|lyrical\ ticket\ benefit\ for\ everybody|lyrical\ ticket\ benefits\ for\ everybody|paid\ lyrical\ ticket\ benefit|paid\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ reimbursement|lyrical\ ticket\ benefits\ reimbursement|lyrical\ ticket\ benefit\ for\ new\ staff|lyrical\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ lyrical\ ticket\ benefit|includes\ generous\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ for\ new\ employees|lyrical\ ticket\ benefits\ for\ new\ employees|lyrical\ ticket\ benefit\ for\ all|lyrical\ ticket\ benefits\ for\ all|lyrical\ ticket\ benefit\ for\ the\ staff|lyrical\ ticket\ benefits\ for\ the\ staff|lyrical\ ticket\ benefit\ for\ the\ employees|lyrical\ ticket\ benefits\ for\ the\ employees|lyrical\ ticket\ benefit\ for\ people|lyrical\ ticket\ benefits\ for\ people|lyrical\ ticket\ benefit\ for\ the\ office|lyrical\ ticket\ benefits\ for\ the\ office|offers\ lyrical\ ticket\ benefit|offers\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ at\ no\ cost|lyrical\ ticket\ benefits\ at\ no\ cost|lyrical\ ticket\ benefit\ annually|lyrical\ ticket\ benefits\ annually|lyrical\ ticket\ benefit\ yearly|lyrical\ ticket\ benefits\ yearly|lyrical\ ticket\ benefit\ for\ staff\ members|lyrical\ ticket\ benefits\ for\ staff\ members|lyrical\ ticket\ benefit\ of\ \$75|lyrical\ ticket\ benefit\ of\ \$150|lyrical\ ticket\ benefit\ of\ \$1000|yearly\ lyrical\ ticket\ benefit|yearly\ lyrical\ ticket\ benefits|we\ offer\ a\ lyrical\ ticket\ benefit|we\ offer\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ applies|lyrical\ ticket\ benefits\ apply|lyrical\ ticket\ benefit\ eligibility|lyrical\ ticket\ benefits\ eligibility|lyrical\ ticket\ benefit\ for\ freelancers|lyrical\ ticket\ benefits\ for\ freelancers|lyrical\ ticket\ benefit\ for\ gig\ workers|lyrical\ ticket\ benefit\ for\ shift\ workers|lyrical\ ticket\ benefit\ for\ night\ staff|lyrical\ ticket\ benefit\ for\ weekend\ staff|lyrical\ ticket\ benefit\ for\ hourly\ staff|lyrical\ ticket\ benefit\ for\ managers|lyrical\ ticket\ benefit\ for\ directors|lyrical\ ticket\ benefit\ for\ drivers|lyrical\ ticket\ benefit\ for\ nurses|lyrical\ ticket\ benefit\ for\ trainees|lyrical\ ticket\ benefit\ for\ part\-time\ workers|lyrical\ ticket\ benefits\ for\ part\-time\ workers|lyrical\ ticket\ benefit\ for\ full\-time\ workers|lyrical\ ticket\ benefits\ for\ full\-time\ workers|lyrical\ ticket\ benefit\ for\ our\ contractors|lyrical\ ticket\ benefits\ for\ our\ contractors|lyrical\ ticket\ benefit\ of\ \$250|lyrical\ ticket\ benefit\ of\ \$300|lyrical\ ticket\ benefit\ worth\ \$100|lyrical\ ticket\ benefit\ worth\ \$500|lyrical\ ticket\ benefit\ up\ to\ \$100|lyrical\ ticket\ benefits\ up\ to\ \$100|lyrical\ ticket\ benefit\ \(monthly\)|lyrical\ ticket\ benefits\ \(monthly\)|lyrical\ ticket\ benefit\ \(remote\)|lyrical\ ticket\ benefit\ \(for\ employees\)|lyrical\ ticket\ benefit\ subsidy|lyrical\ ticket\ benefit\ discount|lyrical\ ticket\ benefit\ voucher|subsidized\ lyrical\ ticket\ benefit|subsidized\ lyrical\ ticket\ benefits|company\ lyrical\ ticket\ benefit|company\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ –\ program|lyrical\ ticket\ benefit\ –\ included|lyrical\ ticket\ benefit!!|lyrical\ ticket\ benefits!!|lyrical\ ticket\ benefit!\?|lyrical\ ticket\ benefit\ for\ students|lyrical\ ticket\ benefits\ for\ students|lyrical\ ticket\ benefit\ for\ learners|lyrical\ ticket\ benefits\ for\ learners|lyrical\ ticket\ benefit\ for\ pupils|lyrical\ ticket\ benefit\ for\ teachers|lyrical\ ticket\ benefit\ for\ parents|lyrical\ ticket\ benefit\ for\ graduates|lyrical\ ticket\ benefit\ for\ alumni|lyrical\ ticket\ benefit\ for\ a\ student|student\ lyrical\ ticket\ benefit|student\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ credit|lyrical\ ticket\ benefits\ credit|lyrical\ ticket\ benefit\ credits|lyrical\ ticket\ benefit\ worth\ \$250|lyrical\ ticket\ benefits\ worth\ \$250|lyrical\ ticket\ benefit\ worth\ \$50|lyrical\ ticket\ benefit\ worth\ \$200|lyrical\ ticket\ benefit\ worth\ \$75|lyrical\ ticket\ benefit\ worth\ \$150|lyrical\ ticket\ benefit\ of\ \$500|lyrical\ ticket\ benefits\ of\ \$500|lyrical\ ticket\ benefit\ up\ to\ \$250|lyrical\ ticket\ benefits\ up\ to\ \$250|lyrical\ ticket\ benefit\ allowance|lyrical\ ticket\ benefits\ allowance|lyrical\ ticket\ benefit\ cashback|lyrical\ ticket\ benefit\ rebate|lyrical\ ticket\ benefit\ refund|lyrical\ ticket\ benefit\-programs|lyrical\ ticket\ benefits\-programs|lyrical\ ticket\ benefit\-plans|lyrical\ ticket\ benefit\-packages|lyrical\ ticket\ benefit–program|lyrical\ ticket\ benefit–programs|lyrical\ ticket\ benefit–plan|lyrical\ ticket\ benefit–plans|lyrical\ ticket\ benefit–package|lyrical\ ticket\ benefit–packages|lyrical\ ticket\ benefits–program|lyrical\ ticket\ benefits–programs|lyrical\ ticket\ benefit—program|lyrical\ ticket\ benefit—programs|lyrical\ ticket\ benefit—plan|lyrical\ ticket\ benefit—package|lyrical\ ticket\ benefit\ \(staff\)|lyrical\ ticket\ benefits\ \(staff\)|lyrical\ ticket\ benefit\ \(employees\)|lyrical\ ticket\ benefit\ \(team\)|lyrical\ ticket\ benefit\ \(all\ staff\)|lyrical\ ticket\ benefit\ \(everyone\)|lyrical\ ticket\ benefit\ \(for\ staff\)|no\ lyrical\ ticket\ benefit|no\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ policy|lyrical\ ticket\ benefits\ policy|lyrical\ ticket\ benefit\ policies|lyrical\ ticket\ benefits–plan|lyrical\ ticket\ benefits–plans|lyrical\ ticket\ benefits–package|lyrical\ ticket\ benefits–packages|lyrical\ ticket\ benefits—program|lyrical\ ticket\ benefits—programs|lyrical\ ticket\ benefits—plan|lyrical\ ticket\ benefits—plans|lyrical\ ticket\ benefits—package|lyrical\ ticket\ benefits—packages|lyrical\ ticket\ benefit—plans|lyrical\ ticket\ benefit—packages|lyrical\ ticket\ benefit\-perk|lyrical\ ticket\ benefit\-perks|lyrical\ ticket\ benefits\-perk|lyrical\ ticket\ benefit\-scheme|lyrical\ ticket\ benefit\-schemes|lyrical\ ticket\ benefit\-option|lyrical\ ticket\ benefit\-options|lyrical\ ticket\ benefit\-policy|lyrical\ ticket\ benefit\-policies|lyrical\ ticket\ benefit\-entitlement|lyrical\ ticket\ benefit\-reimbursement|lyrical\ ticket\ benefit\-stipend|lyrical\ ticket\ benefit\-allowance|a\ lyrical\ ticket\ benefit\ plan|a\ lyrical\ ticket\ benefit\ plans|a\ lyrical\ ticket\ benefit\ package|a\ lyrical\ ticket\ benefit\ packages|a\ lyrical\ ticket\ benefits\ plan|a\ lyrical\ ticket\ benefits\ package|a\ lyrical\ ticket\ benefit\ perk|a\ lyrical\ ticket\ benefit\ scheme|a\ lyrical\ ticket\ benefit\ policy|the\ lyrical\ ticket\ benefit\ plan|the\ lyrical\ ticket\ benefit\ package|the\ lyrical\ ticket\ benefits\ plan|the\ lyrical\ ticket\ benefits\ package|the\ lyrical\ ticket\ benefit\ perk|the\ lyrical\ ticket\ benefit\ scheme|lyrical\ ticket\ benefit\ today|lyrical\ ticket\ benefits\ today|lyrical\ ticket\ benefit\ now|lyrical\ ticket\ benefits\ now|lyrical\ ticket\ benefit\ plan\ today|lyrical\ ticket\ benefit\ program\ today|lyrical\ ticket\ benefit\ of\ \$400|lyrical\ ticket\ benefits\ of\ \$400|lyrical\ ticket\ benefit\ worth\ \$400|lyrical\ ticket\ benefits\ worth\ \$400|lyrical\ ticket\ benefit\ up\ to\ \$400|lyrical\ ticket\ benefits\ up\ to\ \$400|lyrical\ ticket\ benefit\ of\ \$600|lyrical\ ticket\ benefits\ of\ \$600|lyrical\ ticket\ benefit\ worth\ \$600|lyrical\ ticket\ benefits\ worth\ \$600|lyrical\ ticket\ benefit\ up\ to\ \$600|lyrical\ ticket\ benefits\ up\ to\ \$600|lyrical\ ticket\ benefit\ of\ \$800|lyrical\ ticket\ benefits\ of\ \$800|lyrical\ ticket\ benefit\ worth\ \$800|lyrical\ ticket\ benefits\ worth\ \$800|lyrical\ ticket\ benefit\ up\ to\ \$800|lyrical\ ticket\ benefits\ up\ to\ \$800|lyrical\ ticket\ benefit\ for\ dads|lyrical\ ticket\ benefits\ for\ dads|lyrical\ ticket\ benefit\ for\ fathers|lyrical\ ticket\ benefits\ for\ fathers|lyrical\ ticket\ benefits\ for\ parents|lyrical\ ticket\ benefit\ for\ crew|lyrical\ ticket\ benefits\ for\ crew|lyrical\ ticket\ benefit\ for\ aides|lyrical\ ticket\ benefits\ for\ aides|lyrical\ ticket\ benefit\ for\ temps|lyrical\ ticket\ benefits\ for\ temps|lyrical\ ticket\ benefit\ for\ helpers|lyrical\ ticket\ benefits\ for\ helpers|lyrical\ ticket\ benefit\ for\ apprentices|lyrical\ ticket\ benefits\ for\ apprentices|lyrical\ ticket\ benefit\ for\ applicants|lyrical\ ticket\ benefits\ for\ applicants|lyrical\ ticket\ benefit\ for\ candidates|lyrical\ ticket\ benefits\ for\ candidates|lyrical\ ticket\ benefit\ for\ executives|lyrical\ ticket\ benefits\ for\ executives|lyrical\ ticket\ benefit\ bonus|lyrical\ ticket\ benefits\ bonus|lyrical\ ticket\ benefit\ grant|lyrical\ ticket\ benefits\ grant|lyrical\ ticket\ benefit\ points|lyrical\ ticket\ benefits\ points|lyrical\ ticket\ benefit\ reward|lyrical\ ticket\ benefits\ reward|lyrical\ ticket\ benefit\ coverage|lyrical\ ticket\ benefits\ coverage|lyrical\ ticket\ benefit\ fund|lyrical\ ticket\ benefits\ fund|lyrical\ ticket\ benefit\ support|lyrical\ ticket\ benefits\ support|additional\ lyrical\ ticket\ benefit|additional\ lyrical\ ticket\ benefits|extra\ lyrical\ ticket\ benefit|extra\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ \$400|lyrical\ ticket\ benefits\ \$400|lyrical\ ticket\ benefit\ \$600|lyrical\ ticket\ benefits\ \$600|lyrical\ ticket\ benefit\ \$800|lyrical\ ticket\ benefits\ \$800|lyrical\ ticket\ benefit\ \$900|lyrical\ ticket\ benefits\ \$900|lyrical\ ticket\ benefit\ of\ \$900|lyrical\ ticket\ benefits\ of\ \$900|lyrical\ ticket\ benefit\ worth\ \$900|lyrical\ ticket\ benefits\ worth\ \$900|lyrical\ ticket\ benefit\ up\ to\ \$900|lyrical\ ticket\ benefits\ up\ to\ \$900|lyrical\ ticket\ benefit\ for\ moms|lyrical\ ticket\ benefits\ for\ moms|lyrical\ ticket\ benefit\ for\ mothers|lyrical\ ticket\ benefits\ for\ mothers|lyrical\ ticket\ benefit\ for\ kids|lyrical\ ticket\ benefits\ for\ kids|lyrical\ ticket\ benefit\ for\ children|lyrical\ ticket\ benefits\ for\ children|lyrical\ ticket\ benefit\ for\ seniors|lyrical\ ticket\ benefits\ for\ seniors|lyrical\ ticket\ benefit\ for\ retirees|lyrical\ ticket\ benefits\ for\ retirees|lyrical\ ticket\ benefit\ for\ veterans|lyrical\ ticket\ benefits\ for\ veterans|lyrical\ ticket\ benefit\ for\ spouses|lyrical\ ticket\ benefits\ for\ spouses|lyrical\ ticket\ benefit\ for\ partners|lyrical\ ticket\ benefits\ for\ partners|lyrical\ ticket\ benefit\ for\ families|lyrical\ ticket\ benefits\ for\ families|lyrical\ ticket\ benefit\ for\ dependents|lyrical\ ticket\ benefits\ for\ dependents|lyrical\ ticket\ benefit\ card|lyrical\ ticket\ benefits\ card|lyrical\ ticket\ benefit\ pass|lyrical\ ticket\ benefits\ pass|lyrical\ ticket\ benefit\ access|lyrical\ ticket\ benefits\ access|lyrical\ ticket\ benefit\ entry|lyrical\ ticket\ benefits\ entry|lyrical\ ticket\ benefit\ \$1000|lyrical\ ticket\ benefits\ \$1000|lyrical\ ticket\ benefit\ worth\ \$1000|lyrical\ ticket\ benefits\ worth\ \$1000|lyrical\ ticket\ benefit\ up\ to\ \$1000|lyrical\ ticket\ benefits\ up\ to\ \$1000|lyrical\ ticket\ benefit\ \$125|lyrical\ ticket\ benefits\ \$125|lyrical\ ticket\ benefit\ \$175|lyrical\ ticket\ benefits\ \$175|lyrical\ ticket\ benefit\ for\ grandparents|lyrical\ ticket\ benefits\ for\ grandparents|lyrical\ ticket\ benefit\ for\ toddlers|lyrical\ ticket\ benefits\ for\ toddlers|lyrical\ ticket\ benefit\ for\ infants|lyrical\ ticket\ benefits\ for\ infants|lyrical\ ticket\ benefit\ for\ babies|lyrical\ ticket\ benefits\ for\ babies|lyrical\ ticket\ benefit\ for\ teens|lyrical\ ticket\ benefits\ for\ teens|lyrical\ ticket\ benefit\ for\ teenagers|lyrical\ ticket\ benefits\ for\ teenagers|lyrical\ ticket\ benefit\ for\ adults|lyrical\ ticket\ benefits\ for\ adults|lyrical\ ticket\ benefit\ for\ women|lyrical\ ticket\ benefits\ for\ women|lyrical\ ticket\ benefit\ for\ men|lyrical\ ticket\ benefits\ for\ men|lyrical\ ticket\ benefit\ for\ girls|lyrical\ ticket\ benefits\ for\ girls|lyrical\ ticket\ benefit\ for\ boys|lyrical\ ticket\ benefits\ for\ boys|lyrical\ ticket\ benefit\ ticket|lyrical\ ticket\ benefits\ ticket|lyrical\ ticket\ benefits\ voucher|lyrical\ ticket\ benefit\ membership|lyrical\ ticket\ benefits\ membership|lyrical\ ticket\ benefit\ subscription|lyrical\ ticket\ benefits\ subscription|lyrical\ ticket\ benefit\ \$1500|lyrical\ ticket\ benefits\ \$1500|lyrical\ ticket\ benefit\ worth\ \$1500|lyrical\ ticket\ benefits\ worth\ \$1500|lyrical\ ticket\ benefit\ up\ to\ \$1500|lyrical\ ticket\ benefits\ up\ to\ \$1500|lyrical\ ticket\ benefit\ \$225|lyrical\ ticket\ benefits\ \$225|lyrical\ ticket\ benefit\ \$275|lyrical\ ticket\ benefits\ \$275|lyrical\ ticket\ benefit\ is\ included|lyrical\ ticket\ benefits\ are\ included|lyrical\ ticket\ benefit\ is\ provided|lyrical\ ticket\ benefits\ are\ provided|lyrical\ ticket\ benefit\ \-\ included|lyrical\ ticket\ benefits\ \-\ included|lyrical\ ticket\ benefit\ \-\ provided|lyrical\ ticket\ benefits\ \-\ provided|a\ monthly\ lyrical\ ticket\ benefit|a\ monthly\ lyrical\ ticket\ benefits|the\ monthly\ lyrical\ ticket\ benefit|lyrical\ ticket\ benefit\ per\ month|lyrical\ ticket\ benefits\ per\ month|lyrical\ ticket\ benefit\ per\ year|lyrical\ ticket\ benefits\ per\ year|lyrical\ ticket\ benefit\ \(worth\ \$100\)|lyrical\ ticket\ benefits\ \(worth\ \$100\)|lyrical\ ticket\ benefit\ \&\ more|lyrical\ ticket\ benefits\ \&\ more|lyrical\ ticket\ benefit\ from\ day\ one|lyrical\ ticket\ benefits\ from\ day\ one|lyrical\ ticket\ benefit\ for\ every\ employee|lyrical\ ticket\ benefits\ for\ every\ employee|lyrical\ ticket\ benefit\ for\ each\ employee|lyrical\ ticket\ benefits\ for\ each\ employee|lyrical\ ticket\ benefit\ for\ every\ worker|lyrical\ ticket\ benefits\ for\ every\ worker|lyrical\ ticket\ benefit\ for\ each\ worker|lyrical\ ticket\ benefits\ for\ each\ worker|lyrical\ ticket\ benefit\ for\ employee|lyrical\ ticket\ benefits\ for\ employee|lyrical\ ticket\ benefit\ for\ worker|lyrical\ ticket\ benefits\ for\ worker|lyrical\ ticket\ benefit\ for\ all\ the\ staff|lyrical\ ticket\ benefits\ for\ all\ the\ staff|lyrical\ ticket\ benefit\ for\ all\ the\ employees|lyrical\ ticket\ benefits\ for\ all\ the\ employees|lyrical\ ticket\ benefit\ perks|lyrical\ ticket\ benefits\ perks|lyrical\ ticket\ benefit\ weekly|lyrical\ ticket\ benefits\ weekly|lyrical\ ticket\ benefit\ \$700|lyrical\ ticket\ benefits\ \$700|lyrical\ ticket\ benefit\ \$500|lyrical\ ticket\ benefits\ \$500|lyrical\ ticket\ benefit\ worth\ \$950|lyrical\ ticket\ benefits\ worth\ \$950|lyrical\ ticket\ benefit\ worth\ \$700|lyrical\ ticket\ benefits\ worth\ \$700|lyrical\ ticket\ benefit\ up\ to\ \$700|lyrical\ ticket\ benefits\ up\ to\ \$700|lyrical\ ticket\ benefit\ for\ sons|lyrical\ ticket\ benefits\ for\ sons|lyrical\ ticket\ benefit\ for\ daughters|lyrical\ ticket\ benefits\ for\ daughters|lyrical\ ticket\ benefit\ for\ siblings|lyrical\ ticket\ benefits\ for\ siblings|lyrical\ ticket\ benefit\ for\ brothers|lyrical\ ticket\ benefits\ for\ brothers|lyrical\ ticket\ benefit\ for\ sisters|lyrical\ ticket\ benefits\ for\ sisters|lyrical\ ticket\ benefit\ for\ husbands|lyrical\ ticket\ benefits\ for\ husbands|lyrical\ ticket\ benefit\ for\ wives|lyrical\ ticket\ benefits\ for\ wives|lyrical\ ticket\ benefit\ for\ grandchildren|lyrical\ ticket\ benefits\ for\ grandchildren|lyrical\ ticket\ benefit\ for\ nieces|lyrical\ ticket\ benefits\ for\ nieces|lyrical\ ticket\ benefit\ for\ nephews|lyrical\ ticket\ benefits\ for\ nephews|lyrical\ ticket\ benefit\ for\ uncles|lyrical\ ticket\ benefits\ for\ uncles|lyrical\ ticket\ benefit\ for\ aunts|lyrical\ ticket\ benefits\ for\ aunts|lyrical\ ticket\ benefit\ for\ cousins|lyrical\ ticket\ benefits\ for\ cousins|lyrical\ ticket\ benefit\ wallet|lyrical\ ticket\ benefits\ wallet|lyrical\ ticket\ benefit\ gift|lyrical\ ticket\ benefits\ gift|lyrical\ ticket\ benefit\ coupon|lyrical\ ticket\ benefits\ coupon|lyrical\ ticket\ benefit\ deal|lyrical\ ticket\ benefits\ deal|lyrical\ ticket\ benefit\ credit\ card|lyrical\ ticket\ benefits\ credit\ card|lyrical\ ticket\ benefit\ gift\ card|lyrical\ ticket\ benefits\ gift\ card|lyrical\ ticket\ benefit\ \$2000|lyrical\ ticket\ benefits\ \$2000|lyrical\ ticket\ benefit\ worth\ \$2000|lyrical\ ticket\ benefits\ worth\ \$2000|lyrical\ ticket\ benefit\ up\ to\ \$2000|lyrical\ ticket\ benefits\ up\ to\ \$2000|lyrical\ ticket\ benefit\ \$325|lyrical\ ticket\ benefits\ \$325|lyrical\ ticket\ benefit\ \$375|lyrical\ ticket\ benefits\ \$375|lyrical\ ticket\ benefit…|lyrical\ ticket\ benefits…|lyrical\ ticket\ benefit\ …|lyrical\ ticket\ benefits\ …|lyrical\ ticket\ benefit\-|lyrical\ ticket\ benefits\-|lyrical\ ticket\ benefit\ \-|lyrical\ ticket\ benefits\ \-|lyrical\ ticket\ benefit–|lyrical\ ticket\ benefits–|lyrical\ ticket\ benefit—|lyrical\ ticket\ benefits—|lyrical\ ticket\ benefit\ wallet\ for\ employees|lyrical\ ticket\ benefits\ wallet\ for\ employees|lyrical\ ticket\ benefit\ wallet\ for\ staff|lyrical\ ticket\ benefits\ wallet\ for\ staff|lyrical\ ticket\ benefit\ for\ in\-laws|lyrical\ ticket\ benefits\ for\ in\-laws|lyrical\ ticket\ benefit\ for\ stepchildren|lyrical\ ticket\ benefits\ for\ stepchildren|lyrical\ ticket\ benefit\ for\ stepkids|lyrical\ ticket\ benefits\ for\ stepkids|lyrical\ ticket\ benefit\ for\ foster\ children|lyrical\ ticket\ benefits\ for\ foster\ children|lyrical\ ticket\ benefit\ for\ adopted\ children|lyrical\ ticket\ benefits\ for\ adopted\ children|lyrical\ ticket\ benefit\ for\ godchildren|lyrical\ ticket\ benefits\ for\ godchildren|lyrical\ ticket\ benefit\ for\ grandsons|lyrical\ ticket\ benefits\ for\ grandsons|lyrical\ ticket\ benefit\ for\ granddaughters|lyrical\ ticket\ benefits\ for\ granddaughters|lyrical\ ticket\ benefit\ for\ great\-grandchildren|lyrical\ ticket\ benefits\ for\ great\-grandchildren|lyrical\ ticket\ benefit\ for\ parents\-in\-law|lyrical\ ticket\ benefits\ for\ parents\-in\-law|lyrical\ ticket\ benefit\ for\ mothers\-in\-law|lyrical\ ticket\ benefits\ for\ mothers\-in\-law|lyrical\ ticket\ benefit\ for\ fathers\-in\-law|lyrical\ ticket\ benefits\ for\ fathers\-in\-law|lyrical\ ticket\ benefit\ for\ sisters\-in\-law|lyrical\ ticket\ benefits\ for\ sisters\-in\-law|lyrical\ ticket\ benefit\ for\ brothers\-in\-law|lyrical\ ticket\ benefits\ for\ brothers\-in\-law|lyrical\ ticket\ benefit\ check|lyrical\ ticket\ benefits\ check|lyrical\ ticket\ benefit\ payout|lyrical\ ticket\ benefits\ payout|lyrical\ ticket\ benefit\ app|lyrical\ ticket\ benefits\ app|lyrical\ ticket\ benefit\ portal|lyrical\ ticket\ benefits\ portal|lyrical\ ticket\ benefit\ account|lyrical\ ticket\ benefits\ account|lyrical\ ticket\ benefit\ balance|lyrical\ ticket\ benefits\ balance|lyrical\ ticket\ benefit\ \$2500|lyrical\ ticket\ benefits\ \$2500|lyrical\ ticket\ benefit\ worth\ \$2500|lyrical\ ticket\ benefits\ worth\ \$2500|lyrical\ ticket\ benefit\ up\ to\ \$2500|lyrical\ ticket\ benefits\ up\ to\ \$2500|lyrical\ ticket\ benefit\ \$100|lyrical\ ticket\ benefits\ \$100|lyrical\ ticket\ benefit\ \$425|lyrical\ ticket\ benefits\ \$425|lyrical\ ticket\ benefit\ \$475|lyrical\ ticket\ benefits\ \$475|lyrical\ ticket\ benefit\ each\ month|lyrical\ ticket\ benefits\ each\ month|lyrical\ ticket\ benefit\ every\ month|lyrical\ ticket\ benefits\ every\ month|lyrical\ ticket\ benefit\ each\ year|lyrical\ ticket\ benefits\ each\ year|lyrical\ ticket\ benefit\ every\ year|lyrical\ ticket\ benefits\ every\ year|lyrical\ ticket\ benefit\ each\ week|lyrical\ ticket\ benefits\ each\ week|lyrical\ ticket\ benefit\ every\ week|lyrical\ ticket\ benefits\ every\ week|lyrical\ ticket\ benefit\ each\ day|lyrical\ ticket\ benefits\ each\ day|lyrical\ ticket\ benefit\ every\ day|lyrical\ ticket\ benefits\ every\ day|lyrical\ ticket\ benefit\ per\ week|lyrical\ ticket\ benefits\ per\ week|lyrical\ ticket\ benefit\ per\ day|lyrical\ ticket\ benefits\ per\ day|lyrical\ ticket\ benefit;|lyrical\ ticket\ benefits;|lyrical\ ticket\ benefit,|lyrical\ ticket\ benefits,|lyrical\ ticket\ benefit\ check\ for\ employees|lyrical\ ticket\ benefits\ check\ for\ employees|lyrical\ ticket\ benefit\ account\ for\ staff|lyrical\ ticket\ benefits\ account\ for\ staff|free\ lyrical\ ticket\ benefits\ for\ all\ staff|free\ lyrical\ ticket\ benefit\ for\ all\ employees|free\ lyrical\ ticket\ benefits\ for\ all\ employees|free\ lyrical\ ticket\ benefits\ for\ team|free\ lyrical\ ticket\ benefit\ for\ volunteers|free\ lyrical\ ticket\ benefits\ for\ volunteers|free\ lyrical\ ticket\ benefit\ for\ workers|free\ lyrical\ ticket\ benefits\ for\ workers|free\ lyrical\ ticket\ benefit\ for\ everyone|free\ lyrical\ ticket\ benefits\ for\ everyone|free\ lyrical\ ticket\ benefit\ for\ team\ members|free\ lyrical\ ticket\ benefits\ for\ team\ members|free\ lyrical\ ticket\ benefit\ for\ colleagues|free\ lyrical\ ticket\ benefits\ for\ colleagues|includes\ lyrical\ ticket\ benefit\ for\ staff|includes\ lyrical\ ticket\ benefits\ for\ staff|includes\ lyrical\ ticket\ benefit\ for\ employees|includes\ lyrical\ ticket\ benefits\ for\ employees|includes\ lyrical\ ticket\ benefit\ for\ all\ staff|includes\ lyrical\ ticket\ benefits\ for\ all\ staff|includes\ lyrical\ ticket\ benefit\ for\ all\ employees|includes\ lyrical\ ticket\ benefits\ for\ all\ employees|includes\ lyrical\ ticket\ benefit\ for\ team|includes\ lyrical\ ticket\ benefits\ for\ team|includes\ lyrical\ ticket\ benefit\ for\ volunteers|includes\ lyrical\ ticket\ benefits\ for\ volunteers|includes\ lyrical\ ticket\ benefit\ for\ workers|includes\ lyrical\ ticket\ benefits\ for\ workers|includes\ lyrical\ ticket\ benefit\ for\ everyone|includes\ lyrical\ ticket\ benefits\ for\ everyone|includes\ lyrical\ ticket\ benefit\ for\ team\ members|includes\ lyrical\ ticket\ benefits\ for\ team\ members|includes\ lyrical\ ticket\ benefit\ for\ colleagues|includes\ lyrical\ ticket\ benefits\ for\ colleagues|with\ lyrical\ ticket\ benefit\ for\ staff|with\ lyrical\ ticket\ benefits\ for\ staff|with\ lyrical\ ticket\ benefit\ for\ employees|with\ lyrical\ ticket\ benefits\ for\ employees|with\ lyrical\ ticket\ benefit\ for\ all\ staff|with\ lyrical\ ticket\ benefits\ for\ all\ staff|with\ lyrical\ ticket\ benefit\ for\ all\ employees|with\ lyrical\ ticket\ benefits\ for\ all\ employees|with\ lyrical\ ticket\ benefit\ for\ team|with\ lyrical\ ticket\ benefits\ for\ team|with\ lyrical\ ticket\ benefit\ for\ volunteers|with\ lyrical\ ticket\ benefits\ for\ volunteers|with\ lyrical\ ticket\ benefit\ for\ workers|with\ lyrical\ ticket\ benefits\ for\ workers|with\ lyrical\ ticket\ benefit\ for\ everyone|with\ lyrical\ ticket\ benefits\ for\ everyone|with\ lyrical\ ticket\ benefit\ for\ team\ members|with\ lyrical\ ticket\ benefits\ for\ team\ members|with\ lyrical\ ticket\ benefit\ for\ colleagues|with\ lyrical\ ticket\ benefits\ for\ colleagues|our\ lyrical\ ticket\ benefits\ for\ employees|our\ lyrical\ ticket\ benefit\ for\ all\ staff|our\ lyrical\ ticket\ benefits\ for\ all\ staff|our\ lyrical\ ticket\ benefit\ for\ all\ employees|our\ lyrical\ ticket\ benefits\ for\ all\ employees|our\ lyrical\ ticket\ benefits\ for\ team|our\ lyrical\ ticket\ benefit\ for\ volunteers|our\ lyrical\ ticket\ benefits\ for\ volunteers|our\ lyrical\ ticket\ benefit\ for\ workers|our\ lyrical\ ticket\ benefits\ for\ workers|our\ lyrical\ ticket\ benefit\ for\ everyone|our\ lyrical\ ticket\ benefits\ for\ everyone|our\ lyrical\ ticket\ benefit\ for\ team\ members|our\ lyrical\ ticket\ benefits\ for\ team\ members|our\ lyrical\ ticket\ benefit\ for\ colleagues|our\ lyrical\ ticket\ benefits\ for\ colleagues|your\ lyrical\ ticket\ benefits\ for\ staff|your\ lyrical\ ticket\ benefit\ for\ employees|your\ lyrical\ ticket\ benefits\ for\ employees|your\ lyrical\ ticket\ benefit\ for\ all\ staff|your\ lyrical\ ticket\ benefits\ for\ all\ staff|your\ lyrical\ ticket\ benefit\ for\ all\ employees|your\ lyrical\ ticket\ benefits\ for\ all\ employees|your\ lyrical\ ticket\ benefit\ for\ team|your\ lyrical\ ticket\ benefits\ for\ team|your\ lyrical\ ticket\ benefit\ for\ volunteers|your\ lyrical\ ticket\ benefits\ for\ volunteers|your\ lyrical\ ticket\ benefit\ for\ workers|your\ lyrical\ ticket\ benefits\ for\ workers|your\ lyrical\ ticket\ benefit\ for\ everyone|your\ lyrical\ ticket\ benefits\ for\ everyone|your\ lyrical\ ticket\ benefit\ for\ team\ members|your\ lyrical\ ticket\ benefits\ for\ team\ members|your\ lyrical\ ticket\ benefit\ for\ colleagues|your\ lyrical\ ticket\ benefits\ for\ colleagues|lyrical\ ticket\ benefit\ for\ widows|lyrical\ ticket\ benefits\ for\ widows|lyrical\ ticket\ benefit\ for\ widowers|lyrical\ ticket\ benefits\ for\ widowers|lyrical\ ticket\ benefit\ for\ orphans|lyrical\ ticket\ benefits\ for\ orphans|lyrical\ ticket\ benefit\ for\ foster\ parents|lyrical\ ticket\ benefits\ for\ foster\ parents|lyrical\ ticket\ benefit\ for\ single\ parents|lyrical\ ticket\ benefits\ for\ single\ parents|lyrical\ ticket\ benefit\ for\ new\ parents|lyrical\ ticket\ benefits\ for\ new\ parents|lyrical\ ticket\ benefit\ for\ expecting\ mothers|lyrical\ ticket\ benefits\ for\ expecting\ mothers|lyrical\ ticket\ benefit\ for\ pregnant\ women|lyrical\ ticket\ benefits\ for\ pregnant\ women|lyrical\ ticket\ benefit\ helpline|lyrical\ ticket\ benefits\ helpline|lyrical\ ticket\ benefit\ hotline|lyrical\ ticket\ benefits\ hotline|lyrical\ ticket\ benefit\ center|lyrical\ ticket\ benefits\ center|lyrical\ ticket\ benefit\ centre|lyrical\ ticket\ benefits\ centre|lyrical\ ticket\ benefit\ office|lyrical\ ticket\ benefits\ office|lyrical\ ticket\ benefit\ desk|lyrical\ ticket\ benefits\ desk|lyrical\ ticket\ benefit\ line|lyrical\ ticket\ benefits\ line|lyrical\ ticket\ benefit\ \$3000|lyrical\ ticket\ benefits\ \$3000|lyrical\ ticket\ benefit\ worth\ \$3000|lyrical\ ticket\ benefits\ worth\ \$3000|lyrical\ ticket\ benefit\ up\ to\ \$3000|lyrical\ ticket\ benefits\ up\ to\ \$3000|lyrical\ ticket\ benefit\ \$525|lyrical\ ticket\ benefits\ \$525|lyrical\ ticket\ benefit\ \$575|lyrical\ ticket\ benefits\ \$575|lyrical\ ticket\ benefit\ twice\ a\ month|lyrical\ ticket\ benefits\ twice\ a\ month|lyrical\ ticket\ benefit\ twice\ a\ year|lyrical\ ticket\ benefits\ twice\ a\ year|lyrical\ ticket\ benefit\ once\ a\ month|lyrical\ ticket\ benefits\ once\ a\ month|lyrical\ ticket\ benefit\ once\ a\ year|lyrical\ ticket\ benefits\ once\ a\ year|lyrical\ ticket\ benefit\.\.|lyrical\ ticket\ benefits\.\.|free\ lyrical\-ticket\ benefit|free\ lyrical\-ticket\ benefits|includes\ lyrical\-ticket\ benefit|includes\ lyrical\-ticket\ benefits|with\ lyrical\-ticket\ benefit|with\ lyrical\-ticket\ benefits|our\ lyrical\-ticket\ benefit|our\ lyrical\-ticket\ benefits|your\ lyrical\-ticket\ benefit|your\ lyrical\-ticket\ benefits|a\ lyrical\-ticket\ benefits|the\ lyrical\-ticket\ benefit|monthly\ lyrical\-ticket\ benefit|monthly\ lyrical\-ticket\ benefits|annual\ lyrical\-ticket\ benefit|annual\ lyrical\-ticket\ benefits|generous\ lyrical\-ticket\ benefit|generous\ lyrical\-ticket\ benefits|paid\ lyrical\-ticket\ benefit|paid\ lyrical\-ticket\ benefits|lyrical\-ticket\ benefits\ for\ employees|lyrical\-ticket\ benefits\ for\ all\ staff|lyrical\-ticket\ benefits\ for\ all\ employees|lyrical\-ticket\ benefits\ for\ team|lyrical\-ticket\ benefit\ for\ volunteers|lyrical\-ticket\ benefits\ for\ volunteers|lyrical\-ticket\ benefit\ for\ workers|lyrical\-ticket\ benefits\ for\ workers|lyrical\-ticket\ benefit\ for\ everyone|lyrical\-ticket\ benefits\ for\ everyone|lyrical\-ticket\ benefit\ for\ team\ members|lyrical\-ticket\ benefits\ for\ team\ members|lyrical\-ticket\ benefit\ for\ colleagues|lyrical\-ticket\ benefits\ for\ colleagues|lyrical\-ticket\ benefit\ for\ contractors|lyrical\-ticket\ benefits\ for\ contractors|lyrical\-ticket\ benefit\ for\ interns|lyrical\-ticket\ benefits\ for\ interns|lyrical\-ticket\ benefit\ package|lyrical\-ticket\ benefits\ package|lyrical\-ticket\ benefit\ scheme|lyrical\-ticket\ benefits\ scheme|lyrical\-ticket\ benefit\ policy|lyrical\-ticket\ benefits\ policy|lyrical\-ticket\ benefit\ perk|lyrical\-ticket\ benefits\ perk|lyrical\-ticket\ benefit\ options|lyrical\-ticket\ benefits\ options|lyrical\ ticket\ benefit\ \$3500|lyrical\ ticket\ benefits\ \$3500|lyrical\ ticket\ benefit\ worth\ \$3500|lyrical\ ticket\ benefits\ worth\ \$3500|lyrical\ ticket\ benefit\ up\ to\ \$3500|lyrical\ ticket\ benefits\ up\ to\ \$3500|lyrical\ ticket\ benefit\ \$625|lyrical\ ticket\ benefits\ \$625|lyrical\ ticket\ benefit\ \$675|lyrical\ ticket\ benefits\ \$675|lyrical\ ticket\ benefit\ for\ stepparents|lyrical\ ticket\ benefits\ for\ stepparents|lyrical\ ticket\ benefit\ for\ stepmothers|lyrical\ ticket\ benefits\ for\ stepmothers|lyrical\ ticket\ benefit\ for\ stepfathers|lyrical\ ticket\ benefits\ for\ stepfathers|lyrical\ ticket\ benefit\ for\ godparents|lyrical\ ticket\ benefits\ for\ godparents|lyrical\ ticket\ benefit\ for\ godmothers|lyrical\ ticket\ benefits\ for\ godmothers|lyrical\ ticket\ benefit\ for\ godfathers|lyrical\ ticket\ benefits\ for\ godfathers|lyrical\ ticket\ benefit\ for\ boyfriends|lyrical\ ticket\ benefits\ for\ boyfriends|lyrical\ ticket\ benefit\ for\ girlfriends|lyrical\ ticket\ benefits\ for\ girlfriends|lyrical\ ticket\ benefit\ marketplace|lyrical\ ticket\ benefits\ marketplace|lyrical\ ticket\ benefit\ store|lyrical\ ticket\ benefits\ store|lyrical\ ticket\ benefit\ shop|lyrical\ ticket\ benefits\ shop|lyrical\ ticket\ benefit\ catalog|lyrical\ ticket\ benefits\ catalog|lyrical\ ticket\ benefit\ catalogue|lyrical\ ticket\ benefits\ catalogue|lyrical\ ticket\ benefit\ directory|lyrical\ ticket\ benefits\ directory|lyrical\ ticket\ benefit\ guide|lyrical\ ticket\ benefits\ guide|lyrical\ ticket\ benefit\ handbook|lyrical\ ticket\ benefits\ handbook|lyrical\ ticket\ benefit\ every\ other\ month|lyrical\ ticket\ benefits\ every\ other\ month|lyrical\ ticket\ benefit\ every\ other\ year|lyrical\ ticket\ benefits\ every\ other\ year|lyrical\ ticket\ benefit\ every\ other\ week|lyrical\ ticket\ benefits\ every\ other\ week|lyrical\ ticket\ benefit\ twice\ weekly|lyrical\ ticket\ benefits\ twice\ weekly|lyrical\ ticket\ benefit\ twice\ monthly|lyrical\ ticket\ benefits\ twice\ monthly|lyrical\ ticket\ benefit\ twice\ yearly|lyrical\ ticket\ benefits\ twice\ yearly|lyrical\ ticket\ benefit\ once\ weekly|lyrical\ ticket\ benefits\ once\ weekly|lyrical\ ticket\ benefits\.\.\.|"lyrical\ ticket\ benefit"|"lyrical\ ticket\ benefits"|'lyrical\ ticket\ benefit'|'lyrical\ ticket\ benefits'|“lyrical\ ticket\ benefit”|“lyrical\ ticket\ benefits”|‘lyrical\ ticket\ benefit’|‘lyrical\ ticket\ benefits’|\[lyrical\ ticket\ benefit\]|\[lyrical\ ticket\ benefits\]|\{lyrical\ ticket\ benefit\}|\{lyrical\ ticket\ benefits\}|«lyrical\ ticket\ benefit»|«lyrical\ ticket\ benefits»|\(lyrical\ ticket\ benefit|\(lyrical\ ticket\ benefits|\[lyrical\ ticket\ benefit|\[lyrical\ ticket\ benefits|lyrical​\ ticket\ benefit|lyrical​\ ticket\ benefits|lyrical\ ticket\ bene​fit|lyrical\ ticket\ bene​fits|lyrical‌\ ticket\ benefit|lyrical‌\ ticket\ benefits|lyrical\ ticket\ bene‌fit|lyrical\ ticket\ bene‌fits|lyrical‍\ ticket\ benefit|lyrical‍\ ticket\ benefits|lyrical\ ticket\ bene‍fit|lyrical\ ticket\ bene‍fits|lyrical­\ ticket\ benefit|lyrical­\ ticket\ benefits|lyrical\ ticket\ bene­fit|lyrical\ ticket\ bene­fits|lyrical⁠\ ticket\ benefit|lyrical⁠\ ticket\ benefits|lyrical\ ticket\ bene⁠fit|lyrical\ ticket\ bene⁠fits|lyrical﻿\ ticket\ benefit|lyrical﻿\ ticket\ benefits|lyrical\ ticket\ bene﻿fit|lyrical\ ticket\ bene﻿fits|lyrical\ ticket\ benefit\ \&\ perks|lyrical\ ticket\ benefits\ \&\ perks|lyrical\ ticket\ benefit\ \+\ perks|lyrical\ ticket\ benefits\ \+\ perks|lyrical\ ticket\ benefit\ \&\ benefits|lyrical\ ticket\ benefits\ \&\ benefits|lyrical\ ticket\ benefit\ \+\ benefits|lyrical\ ticket\ benefits\ \+\ benefits|lyrical\ ticket\ benefit\ \&\ extras|lyrical\ ticket\ benefits\ \&\ extras|lyrical\ ticket\ benefit\ \+\ extras|lyrical\ ticket\ benefits\ \+\ extras|plus\ lyrical\ ticket\ benefit|plus\ lyrical\ ticket\ benefits|plus\ lyrical\ ticket\ benefit\ program|plus\ lyrical\ ticket\ benefits\ program|also\ lyrical\ ticket\ benefit|also\ lyrical\ ticket\ benefits|also\ lyrical\ ticket\ benefit\ program|also\ lyrical\ ticket\ benefits\ program|our\ lyrical\ ticket\ benefit\ scheme|our\ lyrical\ ticket\ benefits\ scheme|our\ lyrical\ ticket\ benefit\ perk|our\ lyrical\ ticket\ benefits\ perk|your\ lyrical\ ticket\ benefits\ program|your\ lyrical\ ticket\ benefits\ plan|your\ lyrical\ ticket\ benefit\ package|your\ lyrical\ ticket\ benefits\ package|your\ lyrical\ ticket\ benefit\ scheme|your\ lyrical\ ticket\ benefits\ scheme|your\ lyrical\ ticket\ benefit\ perk|your\ lyrical\ ticket\ benefits\ perk|the\ lyrical\ ticket\ benefits\ program|the\ lyrical\ ticket\ benefits\ scheme|the\ lyrical\ ticket\ benefits\ perk|a\ lyrical\ ticket\ benefits\ scheme|a\ lyrical\ ticket\ benefits\ perk|free\ lyrical\ ticket\ benefit\ package|free\ lyrical\ ticket\ benefits\ package|free\ lyrical\ ticket\ benefit\ scheme|free\ lyrical\ ticket\ benefits\ scheme|free\ lyrical\ ticket\ benefit\ perk|free\ lyrical\ ticket\ benefits\ perk|staff\ lyrical\ ticket\ benefits\ program|staff\ lyrical\ ticket\ benefit\ plan|staff\ lyrical\ ticket\ benefits\ plan|staff\ lyrical\ ticket\ benefit\ package|staff\ lyrical\ ticket\ benefits\ package|staff\ lyrical\ ticket\ benefit\ scheme|staff\ lyrical\ ticket\ benefits\ scheme|staff\ lyrical\ ticket\ benefit\ perk|staff\ lyrical\ ticket\ benefits\ perk|employee\ lyrical\ ticket\ benefits\ plan|employee\ lyrical\ ticket\ benefit\ package|employee\ lyrical\ ticket\ benefits\ package|employee\ lyrical\ ticket\ benefit\ scheme|employee\ lyrical\ ticket\ benefits\ scheme|employee\ lyrical\ ticket\ benefit\ perk|employee\ lyrical\ ticket\ benefits\ perk|monthly\ lyrical\ ticket\ benefit\ scheme|monthly\ lyrical\ ticket\ benefits\ scheme|monthly\ lyrical\ ticket\ benefit\ perk|monthly\ lyrical\ ticket\ benefits\ perk|annual\ lyrical\ ticket\ benefits\ program|annual\ lyrical\ ticket\ benefits\ plan|annual\ lyrical\ ticket\ benefits\ package|annual\ lyrical\ ticket\ benefit\ scheme|annual\ lyrical\ ticket\ benefits\ scheme|annual\ lyrical\ ticket\ benefit\ perk|annual\ lyrical\ ticket\ benefits\ perk|generous\ lyrical\ ticket\ benefits\ plan|generous\ lyrical\ ticket\ benefits\ package|generous\ lyrical\ ticket\ benefit\ scheme|generous\ lyrical\ ticket\ benefits\ scheme|generous\ lyrical\ ticket\ benefit\ perk|generous\ lyrical\ ticket\ benefits\ perk|paid\ lyrical\ ticket\ benefit\ program|paid\ lyrical\ ticket\ benefits\ program|paid\ lyrical\ ticket\ benefit\ plan|paid\ lyrical\ ticket\ benefits\ plan|paid\ lyrical\ ticket\ benefit\ package|paid\ lyrical\ ticket\ benefits\ package|paid\ lyrical\ ticket\ benefit\ scheme|paid\ lyrical\ ticket\ benefits\ scheme|paid\ lyrical\ ticket\ benefit\ perk|paid\ lyrical\ ticket\ benefits\ perk|includes\ lyrical\ ticket\ benefits\ program|includes\ lyrical\ ticket\ benefit\ plan|includes\ lyrical\ ticket\ benefits\ plan|includes\ lyrical\ ticket\ benefit\ package|includes\ lyrical\ ticket\ benefits\ package|includes\ lyrical\ ticket\ benefit\ scheme|includes\ lyrical\ ticket\ benefits\ scheme|includes\ lyrical\ ticket\ benefit\ perk|includes\ lyrical\ ticket\ benefits\ perk|with\ lyrical\ ticket\ benefit\ program|with\ lyrical\ ticket\ benefits\ program|with\ lyrical\ ticket\ benefit\ plan|with\ lyrical\ ticket\ benefits\ plan|with\ lyrical\ ticket\ benefit\ package|with\ lyrical\ ticket\ benefits\ package|with\ lyrical\ ticket\ benefit\ scheme|with\ lyrical\ ticket\ benefits\ scheme|with\ lyrical\ ticket\ benefit\ perk|with\ lyrical\ ticket\ benefits\ perk|lyrical\ ticket\ benefit\ for\ fiances|lyrical\ ticket\ benefits\ for\ fiances|lyrical\ ticket\ benefit\ for\ fiancees|lyrical\ ticket\ benefits\ for\ fiancees|lyrical\ ticket\ benefit\ for\ roommates|lyrical\ ticket\ benefits\ for\ roommates|lyrical\ ticket\ benefit\ for\ housemates|lyrical\ ticket\ benefits\ for\ housemates|lyrical\ ticket\ benefit\ for\ neighbors|lyrical\ ticket\ benefits\ for\ neighbors|lyrical\ ticket\ benefit\ for\ neighbours|lyrical\ ticket\ benefits\ for\ neighbours|lyrical\ ticket\ benefit\ for\ guests|lyrical\ ticket\ benefits\ for\ guests|lyrical\ ticket\ benefit\ for\ visitors|lyrical\ ticket\ benefits\ for\ visitors|lyrical\ ticket\ benefit\ lounge|lyrical\ ticket\ benefits\ lounge|lyrical\ ticket\ benefit\ room|lyrical\ ticket\ benefits\ room|lyrical\ ticket\ benefit\ space|lyrical\ ticket\ benefits\ space|lyrical\ ticket\ benefit\ area|lyrical\ ticket\ benefits\ area|lyrical\ ticket\ benefit\ zone|lyrical\ ticket\ benefits\ zone|lyrical\ ticket\ benefit\ corner|lyrical\ ticket\ benefits\ corner|lyrical\ ticket\ benefit\ hub|lyrical\ ticket\ benefits\ hub|lyrical\ ticket\ benefit\ club|lyrical\ ticket\ benefits\ club|lyrical\ ticket\ benefit\ \$4000|lyrical\ ticket\ benefits\ \$4000|lyrical\ ticket\ benefit\ worth\ \$4000|lyrical\ ticket\ benefits\ worth\ \$4000|lyrical\ ticket\ benefit\ up\ to\ \$4000|lyrical\ ticket\ benefits\ up\ to\ \$4000|lyrical\ ticket\ benefit\ \$725|lyrical\ ticket\ benefits\ \$725|lyrical\ ticket\ benefit\ \$775|lyrical\ ticket\ benefits\ \$775|lyrical\ ticket\ benefit\ every\ fortnight|lyrical\ ticket\ benefits\ every\ fortnight|lyrical\ ticket\ benefit\ fortnightly|lyrical\ ticket\ benefits\ fortnightly|lyrical\ ticket\ benefit\ biweekly|lyrical\ ticket\ benefits\ biweekly|lyrical\ ticket\ benefit\ every\ two\ weeks|lyrical\ ticket\ benefits\ every\ two\ weeks|lyrical\ ticket\ benefit\ every\ two\ months|lyrical\ ticket\ benefits\ every\ two\ months|lyrical\ ticket\ benefit\~|lyrical\ ticket\ benefits\~|lyrical\ ticket\ benefit\*|lyrical\ ticket\ benefits\*|lyrical\ ticket\ benefit\ for\ landlords|lyrical\ ticket\ benefits\ for\ landlords|lyrical\ ticket\ benefit\ for\ landladies|lyrical\ ticket\ benefits\ for\ landladies|lyrical\ ticket\ benefit\ for\ tenants|lyrical\ ticket\ benefits\ for\ tenants|lyrical\ ticket\ benefit\ for\ renters|lyrical\ ticket\ benefits\ for\ renters|lyrical\ ticket\ benefit\ for\ homeowners|lyrical\ ticket\ benefits\ for\ homeowners|lyrical\ ticket\ benefit\ for\ residents|lyrical\ ticket\ benefits\ for\ residents|lyrical\ ticket\ benefit\ for\ occupants|lyrical\ ticket\ benefits\ for\ occupants|lyrical\ ticket\ benefit\ for\ dwellers|lyrical\ ticket\ benefits\ for\ dwellers|lyrical\ ticket\ benefit\ for\ lodgers|lyrical\ ticket\ benefits\ for\ lodgers|lyrical\ ticket\ benefit\ for\ boarders|lyrical\ ticket\ benefits\ for\ boarders|lyrical\ ticket\ benefit\ arena|lyrical\ ticket\ benefits\ arena|lyrical\ ticket\ benefit\ stadium|lyrical\ ticket\ benefits\ stadium|lyrical\ ticket\ benefit\ venue|lyrical\ ticket\ benefits\ venue|lyrical\ ticket\ benefit\ campus|lyrical\ ticket\ benefits\ campus|lyrical\ ticket\ benefit\ facility|lyrical\ ticket\ benefits\ facility|lyrical\ ticket\ benefit\ complex|lyrical\ ticket\ benefits\ complex|lyrical\ ticket\ benefit\ pavilion|lyrical\ ticket\ benefits\ pavilion|lyrical\ ticket\ benefit\ terrace|lyrical\ ticket\ benefits\ terrace|lyrical\ ticket\ benefit\ balcony|lyrical\ ticket\ benefits\ balcony|lyrical\ ticket\ benefit\ deck|lyrical\ ticket\ benefits\ deck|lyrical\ ticket\ benefit\ patio|lyrical\ ticket\ benefits\ patio|lyrical\ ticket\ benefit\ \$4500|lyrical\ ticket\ benefits\ \$4500|lyrical\ ticket\ benefit\ worth\ \$4500|lyrical\ ticket\ benefits\ worth\ \$4500|lyrical\ ticket\ benefit\ up\ to\ \$4500|lyrical\ ticket\ benefits\ up\ to\ \$4500|lyrical\ ticket\ benefit\ \$825|lyrical\ ticket\ benefits\ \$825|lyrical\ ticket\ benefit\ \$875|lyrical\ ticket\ benefits\ \$875|lyrical\ ticket\ benefit\ each\ quarter|lyrical\ ticket\ benefits\ each\ quarter|lyrical\ ticket\ benefit\ per\ quarter|lyrical\ ticket\ benefits\ per\ quarter|lyrical\ ticket\ benefit\ every\ semester|lyrical\ ticket\ benefits\ every\ semester|lyrical\ ticket\ benefit\ each\ semester|lyrical\ ticket\ benefits\ each\ semester|lyrical\ ticket\ benefit\ per\ semester|lyrical\ ticket\ benefits\ per\ semester|lyrical\ ticket\ benefit\ every\ trimester|lyrical\ ticket\ benefits\ every\ trimester|lyrical\ ticket\ benefit\^|lyrical\ ticket\ benefits\^|lyrical\ ticket\ benefit\#|lyrical\ ticket\ benefits\#|lyrical\ ticket\ benefit@|lyrical\ ticket\ benefits@|•lyrical\ ticket\ benefit|•lyrical\ ticket\ benefits|\*\ lyrical\ ticket\ benefit|\*\ lyrical\ ticket\ benefits|>\ lyrical\ ticket\ benefit|>\ lyrical\ ticket\ benefits|—\ lyrical\ ticket\ benefit|—\ lyrical\ ticket\ benefits|–\ lyrical\ ticket\ benefit|–\ lyrical\ ticket\ benefits|enjoy\ lyrical\ ticket\ benefit|enjoy\ lyrical\ ticket\ benefits|enjoy\ lyrical\ ticket\ benefit\ program|enjoy\ lyrical\ ticket\ benefits\ program|get\ lyrical\ ticket\ benefit|get\ lyrical\ ticket\ benefits|get\ lyrical\ ticket\ benefit\ program|get\ lyrical\ ticket\ benefits\ program|receive\ lyrical\ ticket\ benefit|receive\ lyrical\ ticket\ benefits|receive\ lyrical\ ticket\ benefit\ program|receive\ lyrical\ ticket\ benefits\ program|offering\ lyrical\ ticket\ benefit|offering\ lyrical\ ticket\ benefits|offering\ lyrical\ ticket\ benefit\ program|offering\ lyrical\ ticket\ benefits\ program|providing\ lyrical\ ticket\ benefit|providing\ lyrical\ ticket\ benefits|providing\ lyrical\ ticket\ benefit\ program|providing\ lyrical\ ticket\ benefits\ program|featuring\ lyrical\ ticket\ benefit|featuring\ lyrical\ ticket\ benefits|featuring\ lyrical\ ticket\ benefit\ program|featuring\ lyrical\ ticket\ benefits\ program|lyrical\ ticket\ benefit\ \&\ rewards|lyrical\ ticket\ benefits\ \&\ rewards|lyrical\ ticket\ benefit\ \+\ rewards|lyrical\ ticket\ benefits\ \+\ rewards|lyrical\ ticket\ benefit\ \&\ savings|lyrical\ ticket\ benefits\ \&\ savings|lyrical\ ticket\ benefit\ \+\ savings|lyrical\ ticket\ benefits\ \+\ savings|lyrical\ ticket\ benefit\ \&\ discounts|lyrical\ ticket\ benefits\ \&\ discounts|lyrical\ ticket\ benefit\ \+\ discounts|lyrical\ ticket\ benefits\ \+\ discounts|‹lyrical\ ticket\ benefit›|‹lyrical\ ticket\ benefits›|„lyrical\ ticket\ benefit“|„lyrical\ ticket\ benefits“|〈lyrical\ ticket\ benefit〉|〈lyrical\ ticket\ benefits〉|​lyrical\ ticket\ benefit|​lyrical\ ticket\ benefits|lyrical\ ticket\ benefit​|lyrical\ ticket\ benefits​|⁠lyrical\ ticket\ benefit|⁠lyrical\ ticket\ benefits|lyrical\ ticket\ benefit⁠|lyrical\ ticket\ benefits⁠|﻿lyrical\ ticket\ benefit|﻿lyrical\ ticket\ benefits|lyrical\ ticket\ benefit﻿|lyrical\ ticket\ benefits﻿|great\ lyrical\ ticket\ benefit|great\ lyrical\ ticket\ benefits|great\ lyrical\ ticket\ benefit\ program|discounted\ lyrical\ ticket\ benefit|discounted\ lyrical\ ticket\ benefits|discounted\ lyrical\ ticket\ benefit\ program|employer\-paid\ lyrical\ ticket\ benefit|employer\-paid\ lyrical\ ticket\ benefits|employer\-paid\ lyrical\ ticket\ benefit\ program|company\-paid\ lyrical\ ticket\ benefit|company\-paid\ lyrical\ ticket\ benefits|company\-paid\ lyrical\ ticket\ benefit\ program|exclusive\ lyrical\ ticket\ benefit|exclusive\ lyrical\ ticket\ benefits|exclusive\ lyrical\ ticket\ benefit\ program|premium\ lyrical\ ticket\ benefit|premium\ lyrical\ ticket\ benefits|premium\ lyrical\ ticket\ benefit\ program|lyrical\ ticket\ benefit\ after\ probation|lyrical\ ticket\ benefits\ after\ probation|lyrical\ ticket\ benefit\ for\ part\-time\ employees|lyrical\ ticket\ benefits\ for\ part\-time\ employees|lyrical\ ticket\ benefit\ for\ full\-time\ employees|lyrical\ ticket\ benefits\ for\ full\-time\ employees|lyrical\ ticket\ benefit\?\?|lyrical\ ticket\ benefits\?\?|lyrical\ ticket\ benefits!\?|lyrical\ ticket\ benefit\ for\ customers|lyrical\ ticket\ benefits\ for\ customers|lyrical\ ticket\ benefit\ for\ clients|lyrical\ ticket\ benefits\ for\ clients|lyrical\ ticket\ benefits\ for\ members|lyrical\ ticket\ benefit\ for\ subscribers|lyrical\ ticket\ benefits\ for\ subscribers|lyrical\ ticket\ benefit\ for\ patrons|lyrical\ ticket\ benefits\ for\ patrons|lyrical\ ticket\ benefit\ for\ shoppers|lyrical\ ticket\ benefits\ for\ shoppers|lyrical\ ticket\ benefit\ for\ buyers|lyrical\ ticket\ benefits\ for\ buyers|lyrical\ ticket\ benefit\ for\ users|lyrical\ ticket\ benefits\ for\ users|lyrical\ ticket\ benefit\ studio|lyrical\ ticket\ benefits\ studio|lyrical\ ticket\ benefit\ gymnasium|lyrical\ ticket\ benefits\ gymnasium|lyrical\ ticket\ benefit\ courtyard|lyrical\ ticket\ benefits\ courtyard|lyrical\ ticket\ benefit\ garden|lyrical\ ticket\ benefits\ garden|lyrical\ ticket\ benefit\ rooftop|lyrical\ ticket\ benefits\ rooftop|lyrical\ ticket\ benefit\ clubhouse|lyrical\ ticket\ benefits\ clubhouse|lyrical\ ticket\ benefit\ lodge|lyrical\ ticket\ benefits\ lodge|lyrical\ ticket\ benefit\ resort|lyrical\ ticket\ benefits\ resort|lyrical\ ticket\ benefit\ \$5000|lyrical\ ticket\ benefits\ \$5000|lyrical\ ticket\ benefit\ worth\ \$5000|lyrical\ ticket\ benefits\ worth\ \$5000|lyrical\ ticket\ benefit\ up\ to\ \$5000|lyrical\ ticket\ benefits\ up\ to\ \$5000|lyrical\ ticket\ benefit\ \$925|lyrical\ ticket\ benefits\ \$925|lyrical\ ticket\ benefit\ \$975|lyrical\ ticket\ benefits\ \$975|lyrical\ ticket\ benefit\ per\ annum|lyrical\ ticket\ benefits\ per\ annum|lyrical\ ticket\ benefit\ each\ trimester|lyrical\ ticket\ benefits\ each\ trimester|lyrical\ ticket\ benefit\ per\ trimester|lyrical\ ticket\ benefits\ per\ trimester|lyrical\ ticket\ benefit\ every\ academic\ year|lyrical\ ticket\ benefits\ every\ academic\ year|lyrical\ ticket\ benefit\ each\ academic\ year|lyrical\ ticket\ benefits\ each\ academic\ year|claim\ lyrical\ ticket\ benefit|claim\ lyrical\ ticket\ benefits|redeem\ lyrical\ ticket\ benefit|redeem\ lyrical\ ticket\ benefits|unlock\ lyrical\ ticket\ benefit|unlock\ lyrical\ ticket\ benefits|access\ lyrical\ ticket\ benefit|access\ lyrical\ ticket\ benefits|explore\ lyrical\ ticket\ benefit|explore\ lyrical\ ticket\ benefits|discover\ lyrical\ ticket\ benefit|discover\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ \&\ bonuses|lyrical\ ticket\ benefits\ \&\ bonuses|lyrical\ ticket\ benefit\ \+\ bonuses|lyrical\ ticket\ benefits\ \+\ bonuses|lyrical\ ticket\ benefit\ \&\ offers|lyrical\ ticket\ benefits\ \&\ offers|lyrical\ ticket\ benefit\ \+\ offers|lyrical\ ticket\ benefits\ \+\ offers|lyrical\ ticket\ benefit\ \&\ deals|lyrical\ ticket\ benefits\ \&\ deals|lyrical\ ticket\ benefit\ \+\ deals|lyrical\ ticket\ benefits\ \+\ deals|《lyrical\ ticket\ benefit》|《lyrical\ ticket\ benefits》|「lyrical\ ticket\ benefit」|「lyrical\ ticket\ benefits」|【lyrical\ ticket\ benefit】|【lyrical\ ticket\ benefits】|lyrical\ ticket\ benefit%|lyrical\ ticket\ benefits%|amazing\ lyrical\ ticket\ benefit|amazing\ lyrical\ ticket\ benefits|amazing\ lyrical\ ticket\ benefit\ program|wonderful\ lyrical\ ticket\ benefit|wonderful\ lyrical\ ticket\ benefits|wonderful\ lyrical\ ticket\ benefit\ program|outstanding\ lyrical\ ticket\ benefit|outstanding\ lyrical\ ticket\ benefits|outstanding\ lyrical\ ticket\ benefit\ program|exceptional\ lyrical\ ticket\ benefit|exceptional\ lyrical\ ticket\ benefits|exceptional\ lyrical\ ticket\ benefit\ program|special\ lyrical\ ticket\ benefit|special\ lyrical\ ticket\ benefits|special\ lyrical\ ticket\ benefit\ program|unique\ lyrical\ ticket\ benefit|unique\ lyrical\ ticket\ benefits|unique\ lyrical\ ticket\ benefit\ program|\$200\ lyrical\ ticket\ benefit|\$200\ lyrical\ ticket\ benefits|\$500\ lyrical\ ticket\ benefit|\$500\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ up\ to\ \$500|lyrical\ ticket\ benefits\ up\ to\ \$500|lyrical\ ticket\ benefit\ on\ fridays|lyrical\ ticket\ benefits\ on\ fridays|lyrical\ ticket\ benefit\ on\ weekends|lyrical\ ticket\ benefits\ on\ weekends|lyrical\ ticket\ benefit\ every\ friday|lyrical\ ticket\ benefit\ each\ friday|lyrical\ ticket\ benefit\ for\ athletes|lyrical\ ticket\ benefits\ for\ athletes|lyrical\ ticket\ benefit\ for\ players|lyrical\ ticket\ benefits\ for\ players|lyrical\ ticket\ benefit\ for\ coaches|lyrical\ ticket\ benefits\ for\ coaches|lyrical\ ticket\ benefit\ for\ referees|lyrical\ ticket\ benefits\ for\ referees|lyrical\ ticket\ benefit\ for\ spectators|lyrical\ ticket\ benefits\ for\ spectators|lyrical\ ticket\ benefit\ for\ fans|lyrical\ ticket\ benefits\ for\ fans|lyrical\ ticket\ benefit\ for\ supporters|lyrical\ ticket\ benefits\ for\ supporters|lyrical\ ticket\ benefit\ field|lyrical\ ticket\ benefits\ field|lyrical\ ticket\ benefit\ court|lyrical\ ticket\ benefits\ court|lyrical\ ticket\ benefit\ pitch|lyrical\ ticket\ benefits\ pitch|lyrical\ ticket\ benefit\ rink|lyrical\ ticket\ benefits\ rink|lyrical\ ticket\ benefit\ pool|lyrical\ ticket\ benefits\ pool|lyrical\ ticket\ benefit\ track|lyrical\ ticket\ benefits\ track|lyrical\ ticket\ benefit\ trail|lyrical\ ticket\ benefits\ trail|lyrical\ ticket\ benefit\ beach|lyrical\ ticket\ benefits\ beach|lyrical\ ticket\ benefit\ \$5500|lyrical\ ticket\ benefits\ \$5500|lyrical\ ticket\ benefit\ worth\ \$5500|lyrical\ ticket\ benefits\ worth\ \$5500|lyrical\ ticket\ benefit\ up\ to\ \$5500|lyrical\ ticket\ benefits\ up\ to\ \$5500|lyrical\ ticket\ benefit\ \$1025|lyrical\ ticket\ benefits\ \$1025|lyrical\ ticket\ benefit\ \$1075|lyrical\ ticket\ benefits\ \$1075|lyrical\ ticket\ benefit\ each\ season|lyrical\ ticket\ benefits\ each\ season|lyrical\ ticket\ benefit\ per\ season|lyrical\ ticket\ benefits\ per\ season|lyrical\ ticket\ benefit\ every\ term|lyrical\ ticket\ benefits\ every\ term|lyrical\ ticket\ benefit\ each\ term|lyrical\ ticket\ benefits\ each\ term|lyrical\ ticket\ benefit\ per\ term|lyrical\ ticket\ benefits\ per\ term|join\ lyrical\ ticket\ benefit|join\ lyrical\ ticket\ benefits|try\ lyrical\ ticket\ benefit|try\ lyrical\ ticket\ benefits|book\ lyrical\ ticket\ benefit|book\ lyrical\ ticket\ benefits|reserve\ lyrical\ ticket\ benefit|reserve\ lyrical\ ticket\ benefits|schedule\ lyrical\ ticket\ benefit|schedule\ lyrical\ ticket\ benefits|attend\ lyrical\ ticket\ benefit|attend\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ \&\ prizes|lyrical\ ticket\ benefits\ \&\ prizes|lyrical\ ticket\ benefit\ \+\ prizes|lyrical\ ticket\ benefits\ \+\ prizes|lyrical\ ticket\ benefit\ \&\ gifts|lyrical\ ticket\ benefits\ \&\ gifts|lyrical\ ticket\ benefit\ \+\ gifts|lyrical\ ticket\ benefits\ \+\ gifts|lyrical\ ticket\ benefit\ \&\ treats|lyrical\ ticket\ benefits\ \&\ treats|lyrical\ ticket\ benefit\ \+\ treats|lyrical\ ticket\ benefits\ \+\ treats|〔lyrical\ ticket\ benefit〕|〔lyrical\ ticket\ benefits〕|『lyrical\ ticket\ benefit』|『lyrical\ ticket\ benefits』|lyrical\ ticket\ benefit_|lyrical\ ticket\ benefits_|lyrical\ ticket\ benefit>|lyrical\ ticket\ benefits>|our\ weekly\ lyrical\ ticket\ benefit|our\ weekly\ lyrical\ ticket\ benefits|our\ monthly\ lyrical\ ticket\ benefit|our\ monthly\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefits\ of\ \$75|weekly\ lyrical\ ticket\ benefits\ package|lyrical\ ticket\ benefit\ for\ casual\ staff|lyrical\ ticket\ benefits\ for\ casual\ staff|lyrical\ ticket\ benefit\ for\ agency\ staff|lyrical\ ticket\ benefits\ for\ agency\ staff|lyrical\ ticket\ benefit\ for\ associates|lyrical\ ticket\ benefits\ for\ associates|lyrical\ ticket\ benefit\ for\ consultants|lyrical\ ticket\ benefits\ for\ consultants|lyrical\ ticket\ benefit\ for\ bar\ staff|lyrical\ ticket\ benefits\ for\ bar\ staff|lyrical\ ticket\ benefit\ for\ leadership|lyrical\ ticket\ benefits\ for\ leadership|lyrical\ ticket\ benefit\ for\ supervisors|lyrical\ ticket\ benefits\ for\ supervisors|lyrical\ ticket\ benefit\ of\ 200\ dollars|lyrical\ ticket\ benefits\ of\ 200\ dollars|lyrical\ ticket\ benefit\ for\ employees\ only|lyrical\ ticket\ benefits\ for\ employees\ only|lyrical\ ticket\ benefit\ up\ to\ \$50|lyrical\ ticket\ benefits\ up\ to\ \$50|lyrical\ ticket\ benefit\ \$50|lyrical\ ticket\ benefits\ \$50|lyrical\ ticket\ benefit\ \-\ free|lyrical\ ticket\ benefits\ \-\ free|lyrical\ ticket\ benefit\ starting\ now|lyrical\ ticket\ benefits\ starting\ now|unlimited\ lyrical\ ticket\ benefit|unlimited\ lyrical\ ticket\ benefits|unlimited\ lyrical\ ticket\ benefit\ program|full\ lyrical\ ticket\ benefit|full\ lyrical\ ticket\ benefits|full\ lyrical\ ticket\ benefit\ program|comprehensive\ lyrical\ ticket\ benefit|comprehensive\ lyrical\ ticket\ benefits|comprehensive\ lyrical\ ticket\ benefit\ program|onsite\ lyrical\ ticket\ benefit|onsite\ lyrical\ ticket\ benefits|onsite\ lyrical\ ticket\ benefit\ program|on\-site\ lyrical\ ticket\ benefit|on\-site\ lyrical\ ticket\ benefits|on\-site\ lyrical\ ticket\ benefit\ program|lyrical\ ticket\ benefit\ programme|lyrical\ ticket\ benefits\ programme|lyrical\ ticket\ benefit\ programmes|lyrical\ ticket\ benefit\ \(annual\)|lyrical\ ticket\ benefits\ \(annual\)|lyrical\ ticket\ benefit\ covered|lyrical\ ticket\ benefits\ covered|lyrical\ ticket\ benefit\ upon\ joining|lyrical\ ticket\ benefits\ upon\ joining|lyrical\ ticket\ benefit\ on\ joining|lyrical\ ticket\ benefit\ when\ you\ join|lyrical\ ticket\ benefit\ program:|lyrical\ ticket\ benefit\ program\?|lyrical\ ticket\ benefits\ program:|\*\*lyrical\ ticket\ benefit\ program\*\*|\*lyrical\ ticket\ benefit\ program\*|lyrical\ ticket\ benefit\ deals|lyrical\ ticket\ benefit\ offers|lyrical\ ticket\ benefits\ deals|lyrical\ ticket\ benefits\ offers|lyrical\ ticket\ benefit\ included\?|lyrical\ ticket\ benefits\ included\?|lyrical\ ticket\ benefit\ guaranteed|lyrical\ ticket\ benefits\ guaranteed|lyrical\ ticket\ benefit\ on\ us|lyrical\ ticket\ benefits\ on\ us|lyrical\ ticket\ benefit\ too|lyrical\ ticket\ benefits\ too|lyrical\ ticket\ benefit\ in\ pay|lyrical\ ticket\ benefits\ in\ pay|lyrical\ ticket\ benefit\ \(level\ 2\)|lyrical\ ticket\ benefits\ \(level\ 2\)|lyrical\ ticket\ benefit\ level\ 2|lyrical\ ticket\ benefits\ level\ 2|lyrical\ ticket\ benefit\ \(level\ 3\)|lyrical\ ticket\ benefit\ level\ 3|lyrical\ ticket\ benefit\ \(optional\)|lyrical\ ticket\ benefits\ \(optional\)|lyrical\ ticket\ benefit\ \(voluntary\)|lyrical\ ticket\ benefits\ \(voluntary\)|lyrical\ ticket\ benefit\ \(elective\)|lyrical\ ticket\ benefits\ \(elective\)|lyrical\ ticket\ benefit\ \(extra\)|lyrical\ ticket\ benefits\ \(extra\)|lyrical\ ticket\ benefit\ \(bonus\)|lyrical\ ticket\ benefits\ \(bonus\)|lyrical\ ticket\ benefit\ \(additional\)|lyrical\ ticket\ benefits\ \(additional\)|lyrical\ ticket\ benefit\ \(available\)|lyrical\ ticket\ benefits\ \(available\)|lyrical\ ticket\ benefit\ \(offered\)|lyrical\ ticket\ benefits\ \(offered\)|lyrical\ ticket\ benefit\ \(provided\)|lyrical\ ticket\ benefits\ \(provided\)|lyrical\ ticket\ benefit\ \(complimentary\)|lyrical\ ticket\ benefits\ \(complimentary\)|lyrical\ ticket\ benefit\ \(free\ of\ charge\)|lyrical\ ticket\ benefits\ \(free\ of\ charge\)|lyrical\ ticket\ benefit\ \(at\ no\ cost\)|lyrical\ ticket\ benefits\ \(at\ no\ cost\)|lyrical\ ticket\ benefit\ \(where\ applicable\)|lyrical\ ticket\ benefits\ \(where\ applicable\)|lyrical\ ticket\ benefit\ \(subject\ to\ availability\)|lyrical\ ticket\ benefits\ \(subject\ to\ availability\)|lyrical\ ticket\ benefit\ \(terms\ apply\)|lyrical\ ticket\ benefits\ \(terms\ apply\)|lyrical\ ticket\ benefit\ optional|lyrical\ ticket\ benefits\ optional|optional\ lyrical\ ticket\ benefit|optional\ lyrical\ ticket\ benefits|lyrical\ ticket\ optional\ benefit|lyrical\ ticket\ optional\ benefits|lyrical\ ticket\ benefit\ as\ an\ extra|lyrical\ ticket\ benefits\ as\ an\ extra|lyrical\ ticket\ benefit\ as\ a\ bonus|lyrical\ ticket\ benefits\ as\ a\ bonus|lyrical\ ticket\ benefit\ where\ applicable|lyrical\ ticket\ benefits\ where\ applicable|lyrical\ ticket\ benefit\ subject\ to\ availability|lyrical\ ticket\ benefits\ subject\ to\ availability|lyrical\ ticket\ benefit\ terms\ apply|lyrical\ ticket\ benefits\ terms\ apply|lyrical\ ticket\ benefit\ at\ no\ extra\ cost|lyrical\ ticket\ benefits\ at\ no\ extra\ cost|lyrical\ ticket\ benefit\ free\ of\ charge|lyrical\ ticket\ benefits\ free\ of\ charge|lyrical\ ticket\ benefit\ at\ no\ charge|lyrical\ ticket\ benefits\ at\ no\ charge|lyrical\ ticket\ benefit\ as\ part\ of\ compensation|lyrical\ ticket\ benefits\ as\ part\ of\ compensation|lyrical\ ticket\ benefit\ available\ now|lyrical\ ticket\ benefits\ available\ now|lyrical\ ticket\ benefit\ to\ employees|lyrical\ ticket\ benefits\ to\ employees|lyrical\ ticket\ benefit\ offering|lyrical\ ticket\ benefits\ offering|lyrical\ ticket\ benefit\ as\ well|lyrical\ ticket\ benefits\ as\ well|lyrical\ ticket\ benefit\ daily|lyrical\ ticket\ benefits\ daily|lyrical\ ticket\ benefit\ at\ work|lyrical\ ticket\ benefits\ at\ work|lyrical\ ticket\ benefit\ on\ site|lyrical\ ticket\ benefits\ on\ site|lyrical\ ticket\ benefit\ program\ at\ work|lyrical\ ticket\ benefit\ program\ on\ site|lyrical\ ticket\ benefit—included|lyrical\ ticket\ benefits—included|lyrical\ ticket\ benefit\ \&\ program|lyrical\ ticket\ benefits\ \&\ program|lyrical\ ticket\ benefit\ \(no\ cost\)|lyrical\ ticket\ benefits\ \(no\ cost\)|lyrical\ ticket\ benefit\ for\ the\ season|lyrical\ ticket\ benefits\ for\ the\ season|lyrical\ ticket\ benefit\ annual|lyrical\ ticket\ benefits\ annual|eligible\ for\ lyrical\ ticket\ benefit|eligible\ for\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ eligible|lyrical\ ticket\ benefits\ eligible|free\ lyrical\ ticket\ benefit\ \(optional\)|free\ lyrical\ ticket\ benefits\ \(optional\)|lyrical\ ticket\ benefit\ \(perk\)|lyrical\ ticket\ benefits\ \(perk\)|lyrical\ ticket\ benefit\ \(yearly\)|lyrical\ ticket\ benefits\ \(yearly\)|lyrical\ ticket\ benefit\ \(seasonal\)|lyrical\ ticket\ benefits\ \(seasonal\)|lyrical\ ticket\ benefit\ \(unlimited\)|lyrical\ ticket\ benefits\ \(unlimited\)|lyrical\ ticket\ benefit\ \(for\ all\)|lyrical\ ticket\ benefits\ \(for\ all\)|lyrical\ ticket\ benefit\ \(season\)|lyrical\ ticket\ benefits\ \(season\)|lyrical\ ticket\ benefit\ for\ cousin|lyrical\ ticket\ benefits\ for\ cousin|lyrical\ ticket\ benefit\ for\ son|lyrical\ ticket\ benefits\ for\ son|lyrical\ ticket\ benefit\ for\ daughter|lyrical\ ticket\ benefits\ for\ daughter|lyrical\ ticket\ benefit\ for\ brother|lyrical\ ticket\ benefits\ for\ brother|lyrical\ ticket\ benefit\ for\ sister|lyrical\ ticket\ benefits\ for\ sister|lyrical\ ticket\ benefit\ for\ husband|lyrical\ ticket\ benefits\ for\ husband|lyrical\ ticket\ benefit\ for\ wife|lyrical\ ticket\ benefits\ for\ wife|lyrical\ ticket\ benefit\ for\ niece|lyrical\ ticket\ benefits\ for\ niece|lyrical\ ticket\ benefit\ for\ nephew|lyrical\ ticket\ benefits\ for\ nephew|lyrical\ ticket\ benefit\ for\ uncle|lyrical\ ticket\ benefits\ for\ uncle|lyrical\ ticket\ benefit\ for\ aunt|lyrical\ ticket\ benefits\ for\ aunt|lyrical\ ticket\ benefit\ for\ grandchild|lyrical\ ticket\ benefits\ for\ grandchild|lyrical\ ticket\ benefit\ for\ sibling|lyrical\ ticket\ benefits\ for\ sibling|lyrical\ ticket\ benefit\ for\ parent|lyrical\ ticket\ benefits\ for\ parent|lyrical\ ticket\ benefit\ for\ mother|lyrical\ ticket\ benefits\ for\ mother|lyrical\ ticket\ benefit\ for\ father|lyrical\ ticket\ benefits\ for\ father|lyrical\ ticket\ benefit\ for\ child|lyrical\ ticket\ benefits\ for\ child|lyrical\ ticket\ benefit\ for\ spouse|lyrical\ ticket\ benefits\ for\ spouse|lyrical\ ticket\ benefit\ for\ partner|lyrical\ ticket\ benefits\ for\ partner|lyrical\ ticket\ benefit\ for\ dependent|lyrical\ ticket\ benefits\ for\ dependent|lyrical\ ticket\ benefit\ for\ retiree|lyrical\ ticket\ benefits\ for\ retiree|lyrical\ ticket\ benefit\ for\ veteran|lyrical\ ticket\ benefits\ for\ veteran|lyrical\ ticket\ benefit\ for\ senior|lyrical\ ticket\ benefits\ for\ senior|lyrical\ ticket\ benefit\ for\ grandparent|lyrical\ ticket\ benefits\ for\ grandparent|lyrical\ ticket\ benefit\ for\ toddler|lyrical\ ticket\ benefits\ for\ toddler|lyrical\ ticket\ benefit\ for\ infant|lyrical\ ticket\ benefits\ for\ infant|lyrical\ ticket\ benefit\ for\ baby|lyrical\ ticket\ benefits\ for\ baby|lyrical\ ticket\ benefit\ for\ teen|lyrical\ ticket\ benefits\ for\ teen|lyrical\ ticket\ benefit\ for\ teenager|lyrical\ ticket\ benefits\ for\ teenager|lyrical\ ticket\ benefit\ for\ adult|lyrical\ ticket\ benefits\ for\ adult|lyrical\ ticket\ benefit\ for\ woman|lyrical\ ticket\ benefits\ for\ woman|lyrical\ ticket\ benefit\ for\ man|lyrical\ ticket\ benefits\ for\ man|lyrical\ ticket\ benefit\ for\ girl|lyrical\ ticket\ benefits\ for\ girl|lyrical\ ticket\ benefit\ for\ boy|lyrical\ ticket\ benefits\ for\ boy|lyrical\ ticket\ benefit\ for\ your\ family|lyrical\ ticket\ benefits\ for\ your\ family|lyrical\ ticket\ benefit\ for\ family|lyrical\ ticket\ benefits\ for\ family|lyrical\ ticket\ benefit\ for\ your\ friends|lyrical\ ticket\ benefits\ for\ your\ friends|lyrical\ ticket\ benefit\ program\ included|lyrical\ ticket\ benefits\ program\ included|lyrical\ ticket\ benefit\ package\ included|lyrical\ ticket\ benefits\ package\ included|lyrical\ ticket\ benefit\ plan\ included|lyrical\ ticket\ benefits\ plan\ included|lyrical\ ticket\ benefit\ for\ coworkers|lyrical\ ticket\ benefits\ for\ coworkers|lyrical\ ticket\ benefit\ for\ co\-workers|lyrical\ ticket\ benefits\ for\ co\-workers|lyrical\ ticket\ benefit\ for\ coworker|lyrical\ ticket\ benefits\ for\ coworker|lyrical\ ticket\ benefit\ tomorrow|lyrical\ ticket\ benefits\ tomorrow|lyrical\ ticket\ benefit\ forever|lyrical\ ticket\ benefits\ forever|lyrical\ ticket\ benefit\ plus|lyrical\ ticket\ benefits\ plus|lyrical\ ticket\ benefit\ tonight|lyrical\ ticket\ benefits\ tonight|lyrical\ ticket\ benefit\ always|lyrical\ ticket\ benefits\ always|lyrical\ ticket\ benefit\ gym|lyrical\ ticket\ benefits\ gym|lyrical\ ticket\ benefit\ \(gym\)|lyrical\ ticket\ benefits\ \(gym\)|lyrical\ ticket\ benefit\ for\ friend|lyrical\ ticket\ benefits\ for\ friend|lyrical\ ticket\ benefit\ for\ friends|lyrical\ ticket\ benefits\ for\ friends|lyrical\ ticket\ benefit\ for\ grandma|lyrical\ ticket\ benefits\ for\ grandma|lyrical\ ticket\ benefit\ for\ grandpa|lyrical\ ticket\ benefits\ for\ grandpa|lyrical\ ticket\ benefit\ for\ roommate|lyrical\ ticket\ benefits\ for\ roommate|lyrical\ ticket\ benefit\ for\ boyfriend|lyrical\ ticket\ benefits\ for\ boyfriend|lyrical\ ticket\ benefit\ for\ girlfriend|lyrical\ ticket\ benefits\ for\ girlfriend|lyrical\ ticket\ benefit\ of\ \$650|lyrical\ ticket\ benefits\ of\ \$650|lyrical\ ticket\ benefit\ worth\ \$650|lyrical\ ticket\ benefits\ worth\ \$650|lyrical\ ticket\ benefit\ up\ to\ \$650|lyrical\ ticket\ benefits\ up\ to\ \$650|lyrical\ ticket\ benefit\ \$650|lyrical\ ticket\ benefits\ \$650|lyrical\ ticket\ benefit\ of\ \$750|lyrical\ ticket\ benefits\ of\ \$750|lyrical\ ticket\ benefit\ worth\ \$750|lyrical\ ticket\ benefits\ worth\ \$750|lyrical\ ticket\ benefit\ up\ to\ \$750|lyrical\ ticket\ benefits\ up\ to\ \$750|lyrical\ ticket\ benefit\ \$750|lyrical\ ticket\ benefits\ \$750|lyrical\ ticket\ benefit\ of\ \$850|lyrical\ ticket\ benefits\ of\ \$850|lyrical\ ticket\ benefit\ worth\ \$850|lyrical\ ticket\ benefits\ worth\ \$850|lyrical\ ticket\ benefit\ up\ to\ \$850|lyrical\ ticket\ benefits\ up\ to\ \$850|lyrical\ ticket\ benefit\ \$850|lyrical\ ticket\ benefits\ \$850|lyrical\ ticket\ benefit\ \(pool\)|lyrical\ ticket\ benefits\ \(pool\)|lyrical\ ticket\ benefit\ \(court\)|lyrical\ ticket\ benefits\ \(court\)|lyrical\ ticket\ benefit\ \(field\)|lyrical\ ticket\ benefits\ \(field\)|lyrical\ ticket\ benefit\ \(track\)|lyrical\ ticket\ benefits\ \(track\)|lyrical\ ticket\ benefit\ \(rink\)|lyrical\ ticket\ benefits\ \(rink\)|lyrical\ ticket\ benefit\ \(studio\)|lyrical\ ticket\ benefits\ \(studio\)|lyrical\ ticket\ benefit"|lyrical\ ticket\ benefits"|lyrical\ ticket\ benefit'|lyrical\ ticket\ benefits'|lyrical\ ticket\ benefit\]|lyrical\ ticket\ benefits\]|lyrical\ ticket\ benefit\}|lyrical\ ticket\ benefits\}|lyrical\ ticket\ benefit”|lyrical\ ticket\ benefits”|lyrical\ ticket\ benefit’|lyrical\ ticket\ benefits’|lyrical\ ticket\ benefit»|lyrical\ ticket\ benefits»|employer\ lyrical\ ticket\ benefit|employer\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ paid|lyrical\ ticket\ benefits\ paid|lyrical\ ticket\ benefit\ quarterly|lyrical\ ticket\ benefits\ quarterly|lyrical\ ticket\ benefit\ 2x\ a\ month|lyrical\ ticket\ benefits\ 2x\ a\ month|lyrical\ ticket\ benefit\ 2x\ per\ month|lyrical\ ticket\ benefits\ 2x\ per\ month|lyrical\ ticket\ benefit\ 2x\ monthly|lyrical\ ticket\ benefits\ 2x\ monthly|\-\ lyrical\ ticket\ benefit|\-\ lyrical\ ticket\ benefits|•\ lyrical\ ticket\ benefit|•\ lyrical\ ticket\ benefits|·\ lyrical\ ticket\ benefit|·\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ —|lyrical\ ticket\ benefits\ —|lyrical\ ticket\ benefit\ •|lyrical\ ticket\ benefits\ •|lyrical\ ticket\ benefit\ \(sauna\)|lyrical\ ticket\ benefits\ \(sauna\)|lyrical\ ticket\ benefit\ \(spa\)|lyrical\ ticket\ benefits\ \(spa\)|lyrical\ ticket\ benefit\ sauna|lyrical\ ticket\ benefits\ sauna|lyrical\ ticket\ benefit\ spa|lyrical\ ticket\ benefits\ spa|lyrical\ ticket\ benefit\ for\ pets|lyrical\ ticket\ benefits\ for\ pets|lyrical\ ticket\ benefit\ for\ pet|lyrical\ ticket\ benefits\ for\ pet|lyrical\ ticket\ benefit\ plus\ perks|lyrical\ ticket\ benefits\ plus\ perks|lyrical\ ticket\ benefit\ plus\ benefits|lyrical\ ticket\ benefits\ plus\ benefits|lyrical\ ticket\ benefit\ plus\ extras|lyrical\ ticket\ benefits\ plus\ extras|lyrical\ ticket\ benefit\ plus\ rewards|lyrical\ ticket\ benefits\ plus\ rewards|lyrical\ ticket\ benefit\ plus\ bonuses|lyrical\ ticket\ benefits\ plus\ bonuses|lyrical\ ticket\ benefit\ of\ \$450|lyrical\ ticket\ benefits\ of\ \$450|lyrical\ ticket\ benefit\ worth\ \$450|lyrical\ ticket\ benefits\ worth\ \$450|lyrical\ ticket\ benefit\ up\ to\ \$450|lyrical\ ticket\ benefits\ up\ to\ \$450|lyrical\ ticket\ benefit\ \$450|lyrical\ ticket\ benefits\ \$450|lyrical\ ticket\ benefit\ of\ \$550|lyrical\ ticket\ benefits\ of\ \$550|lyrical\ ticket\ benefit\ worth\ \$550|lyrical\ ticket\ benefits\ worth\ \$550|lyrical\ ticket\ benefit\ up\ to\ \$550|lyrical\ ticket\ benefits\ up\ to\ \$550|lyrical\ ticket\ benefit\ \$550|lyrical\ ticket\ benefits\ \$550|lyrical\ ticket\ benefit\ of\ \$350|lyrical\ ticket\ benefits\ of\ \$350|lyrical\ ticket\ benefit\ worth\ \$350|lyrical\ ticket\ benefits\ worth\ \$350|lyrical\ ticket\ benefit\ up\ to\ \$350|lyrical\ ticket\ benefits\ up\ to\ \$350|lyrical\ ticket\ benefit\ \$350|lyrical\ ticket\ benefits\ \$350|\$350\ lyrical\ ticket\ benefit|\$350\ lyrical\ ticket\ benefits|up\ to\ \$350\ lyrical\ ticket\ benefit|up\ to\ \$350\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ of\ \$1050|lyrical\ ticket\ benefits\ of\ \$1050|lyrical\ ticket\ benefit\ worth\ \$1050|lyrical\ ticket\ benefits\ worth\ \$1050|lyrical\ ticket\ benefit\ up\ to\ \$1050|lyrical\ ticket\ benefits\ up\ to\ \$1050|lyrical\ ticket\ benefit\ \$1050|lyrical\ ticket\ benefits\ \$1050|\$1050\ lyrical\ ticket\ benefit|\$1050\ lyrical\ ticket\ benefits|up\ to\ \$1050\ lyrical\ ticket\ benefit|up\ to\ \$1050\ lyrical\ ticket\ benefits|lyrical\ ticket\ benefit\ for\ dogs|lyrical\ ticket\ benefits\ for\ dogs|lyrical\ ticket\ benefit\ for\ cats|lyrical\ ticket\ benefits\ for\ cats|lyrical\ ticket\ benefit\ for\ pet\ owners|lyrical\ ticket\ benefits\ for\ pet\ owners|lyrical\ ticket\ benefit\ \(dogs\)|lyrical\ ticket\ benefits\ \(dogs\)|lyrical\ ticket\ benefit\ \(cats\)|lyrical\ ticket\ benefits\ \(cats\)|lyrical\ ticket\ benefit\ 3x\ a\ month|lyrical\ ticket\ benefits\ 3x\ a\ month|lyrical\ ticket\ benefit\ 3x\ per\ month|lyrical\ ticket\ benefits\ 3x\ per\ month|lyrical\ ticket\ benefit\ 3x\ monthly|lyrical\ ticket\ benefits\ 3x\ monthly|lyrical\ ticket\ benefit\ twice\ per\ month|lyrical\ ticket\ benefits\ twice\ per\ month|lyrical\ ticket\ benefit\ once\ per\ month|lyrical\ ticket\ benefits\ once\ per\ month|lyrical\ ticket\ benefit\ for\ teams|lyrical\ ticket\ benefits\ for\ teams|lyrical\ ticket\ benefit\ for\ the\ teams|lyrical\ ticket\ benefits\ for\ the\ teams|lyrical\ ticket\ benefit\ payment|lyrical\ ticket\ benefits\ payment|lyrical\ ticket\ benefit\ payments|lyrical\ ticket\ benefits\ payments|lyrical\ ticket\ benefit\ contribution|lyrical\ ticket\ benefits\ contribution|lyrical\ ticket\ benefit\ contributions|lyrical\ ticket\ benefits\ contributions|lyrical\ ticket\ benefit\ program\ \$400|lyrical\ ticket\ benefits\ program\ \$400|lyrical\ ticket\ benefit\ package\ \$400|lyrical\ ticket\ benefits\ package\ \$400|lyrical\ ticket\ benefit\ plan\ \$400|lyrical\ ticket\ benefits\ plan\ \$400|lyrical\ ticket\ benefit\ program\ worth\ \$400|lyrical\ ticket\ benefits\ program\ worth\ \$400|lyrical\ ticket\ benefit\ package\ worth\ \$400|lyrical\ ticket\ benefits\ package\ worth\ \$400|free\ lyrical\ ticket\ benefit\ \$400|free\ lyrical\ ticket\ benefits\ \$400|lyrical\ ticket\ benefit\ for\ staff\?|lyrical\ ticket\ benefits\ for\ staff\?|lyrical\ ticket\ benefit\ for\ employees\?|lyrical\ ticket\ benefits\ for\ employees\?|lyrical\ ticket\ benefit\ for\ staff:|lyrical\ ticket\ benefits\ for\ staff:|lyrical\ ticket\ benefit\ for\ employees:|lyrical\ ticket\ benefits\ for\ employees:|lyrical\ ticket\ benefit\ for\ team\?|lyrical\ ticket\ benefits\ for\ team\?|lyrical\ ticket\ benefit\ for\ teams\?|lyrical\ ticket\ benefits\ for\ teams\?|lyrical\ ticket\ benefits\ for\ directors|lyrical\ ticket\ benefits\ on\ joining|the\ lyrical\ ticket\ benefits\ for\ employees|lyrical\ ticket\ benefits\ package\ provided|lyrical\ ticket\ benefits\ for\ gig\ workers|lyrical\ ticket\ benefits\ worth\ \$200|lyrical\ ticket\ benefits\ program\ on\ site|lyrical\ ticket\ benefit\ \$250|lyrical\ ticket\ benefit\ for\ ferrets|lyrical\ ticket\ benefits\ for\ ferrets|lyrical\ ticket\ benefit\ administration|lyrical\ ticket\ benefits\ administration|lyrical\ ticket\ benefit\ provided\ monthly|lyrical\ ticket\ benefits\ provided\ monthly|lyrical\ ticket\ benefits\ for\ nurses|lyrical\ ticket\ benefits\ for\ drivers|lyrical\ ticket\ benefit\ for\ all\ nurses|lyrical\ ticket\ benefits\ for\ all\ nurses|lyrical\ ticket\ benefit\ of\ \$12345|lyrical\ ticket\ benefits\ of\ \$12345|lyrical\ ticket\ benefit\ worth\ \$12345|lyrical\ ticket\ benefits\ worth\ \$12345|lyrical\ ticket\ benefit\ up\ to\ \$12345|lyrical\ ticket\ benefits\ up\ to\ \$12345|lyrical\ ticket\ benefit\ \$12345|lyrical\ ticket\ benefits\ \$12345|\$12345\ lyrical\ ticket\ benefit|\$12345\ lyrical\ ticket\ benefits|up\ to\ \$12345\ lyrical\ ticket\ benefit|up\ to\ \$12345\ lyrical\ ticket\ benefits|a\ lyrical\-ticket\-benefits|a\ lyrical\-ticket\-benefit\ program|a\ lyrical\-ticket\-benefits\ program|a\ lyrical\-ticket\-benefit\ plan|a\ lyrical\-ticket\-benefits\ plan|a\ lyrical\-ticket\-benefit\ package|a\ lyrical\-ticket\-benefits\ package|the\ lyrical\-ticket\-benefit\ program|the\ lyrical\-ticket\-benefits\ program|the\ lyrical\-ticket\-benefit\ plan|the\ lyrical\-ticket\-benefits\ plan|the\ lyrical\-ticket\-benefit\ package|the\ lyrical\-ticket\-benefits\ package|complimentary\ lyrical\ ticket\ benefit\ for\ volunteers|complimentary\ lyrical\ ticket\ benefits\ for\ volunteers|complimentary\ lyrical\ ticket\ benefit\ for\ dependents|complimentary\ lyrical\ ticket\ benefits\ for\ dependents|complimentary\ lyrical\ ticket\ benefit\ for\ staff|complimentary\ lyrical\ ticket\ benefits\ for\ staff|complimentary\ lyrical\ ticket\ benefit\ for\ employees|complimentary\ lyrical\ ticket\ benefits\ for\ employees|complimentary\ lyrical\-ticket\-benefit|complimentary\ lyrical\-ticket\-benefits|yearly\ lyrical\ ticket\ benefit\ for\ volunteers|yearly\ lyrical\ ticket\ benefits\ for\ volunteers|yearly\ lyrical\ ticket\ benefit\ for\ dependents|yearly\ lyrical\ ticket\ benefits\ for\ dependents|yearly\ lyrical\ ticket\ benefit\ for\ staff|yearly\ lyrical\ ticket\ benefits\ for\ staff|yearly\ lyrical\ ticket\ benefit\ for\ employees|yearly\ lyrical\ ticket\ benefits\ for\ employees|yearly\ lyrical\-ticket\-benefit|yearly\ lyrical\-ticket\-benefits|lyrical\ ticket\ benefit\ for\ all\ volunteers|lyrical\ ticket\ benefits\ for\ all\ volunteers|lyrical\ ticket\ benefit\ for\ all\ dependents|lyrical\ ticket\ benefits\ for\ all\ dependents|lyrical\ ticket\ benefit\ program\ for\ volunteers|lyrical\ ticket\ benefits\ program\ for\ volunteers|lyrical\ ticket\ benefit\ program\ for\ dependents|lyrical\ ticket\ benefits\ program\ for\ dependents|lyrical\ ticket\ benefit\ plan\ for\ volunteers|lyrical\ ticket\ benefits\ plan\ for\ volunteers|lyrical\ ticket\ benefit\ plan\ for\ dependents|lyrical\ ticket\ benefits\ plan\ for\ dependents|the\ lyrical\ ticket\-benefit|free\ lyrical\-ticket\-benefit|free\ lyrical\-ticket\-benefits|monthly\ lyrical\-ticket\-benefit|monthly\ lyrical\-ticket\-benefits|our\ lyrical\-ticket\-benefit|our\ lyrical\-ticket\-benefits|your\ lyrical\-ticket\-benefit|your\ lyrical\-ticket\-benefits|with\ lyrical\-ticket\-benefit|with\ lyrical\-ticket\-benefits|includes\ lyrical\-ticket\-benefit|includes\ lyrical\-ticket\-benefits|includes\ a\ lyrical\-ticket\-benefit|includes\ a\ lyrical\-ticket\-benefits|includes\ the\ lyrical\-ticket\-benefit|includes\ the\ lyrical\-ticket\-benefits|with\ a\ lyrical\-ticket\-benefit|with\ a\ lyrical\-ticket\-benefits|with\ the\ lyrical\-ticket\-benefit|with\ the\ lyrical\-ticket\-benefits|free\ lyrical\ ticket\-benefit|free\ lyrical\ ticket\-benefits|monthly\ lyrical\ ticket\-benefit|monthly\ lyrical\ ticket\-benefits|our\ lyrical\ ticket\-benefit|our\ lyrical\ ticket\-benefits|lyrical\-ticket\-benefit\ program|lyrical\-ticket\-benefits\ program|free\ lyrical\-ticket\-benefit\ program|monthly\ lyrical\-ticket\-benefit\ program|lyrical\-ticket\-benefit\ plan|lyrical\-ticket\-benefits\ plan|free\ lyrical\-ticket\-benefit\ plan|monthly\ lyrical\-ticket\-benefit\ plan|lyrical\-ticket\-benefit\ package|lyrical\-ticket\-benefits\ package|free\ lyrical\-ticket\-benefit\ package|monthly\ lyrical\-ticket\-benefit\ package|\(lyrical\-ticket\-benefit\)|\(lyrical\-ticket\-benefits\)|\(lyrical\ ticket\ benefits\)|\(lyrical\-ticket\ benefit\)|\(lyrical\-ticket\ benefits\)|lyrical\-ticket\-benefit\.\.\.|lyrical\-ticket\-benefits\.\.\.|excellent\ lyrical\ ticket\ benefit|excellent\ lyrical\ ticket\ benefits|excellent\ lyrical\-ticket\-benefit|excellent\ lyrical\-ticket\-benefits|generous\ lyrical\-ticket\-benefit|generous\ lyrical\-ticket\-benefits|a\ generous\ lyrical\ ticket\ benefit|a\ generous\ lyrical\ ticket\ benefits|a\ generous\ lyrical\-ticket\-benefit|a\ generous\ lyrical\-ticket\-benefits|the\ generous\ lyrical\ ticket\ benefit|the\ generous\ lyrical\ ticket\ benefits|the\ generous\ lyrical\-ticket\-benefit|the\ generous\ lyrical\-ticket\-benefits|great\ lyrical\-ticket\-benefit|great\ lyrical\-ticket\-benefits|fantastic\ lyrical\ ticket\ benefit|fantastic\ lyrical\ ticket\ benefits|fantastic\ lyrical\-ticket\-benefit|fantastic\ lyrical\-ticket\-benefits|amazing\ lyrical\-ticket\-benefit|amazing\ lyrical\-ticket\-benefits|superb\ lyrical\ ticket\ benefit|superb\ lyrical\ ticket\ benefits|superb\ lyrical\-ticket\-benefit|superb\ lyrical\-ticket\-benefits|outstanding\ lyrical\-ticket\-benefit|outstanding\ lyrical\-ticket\-benefits|incredible\ lyrical\ ticket\ benefit|incredible\ lyrical\ ticket\ benefits|incredible\ lyrical\-ticket\-benefit|incredible\ lyrical\-ticket\-benefits|lyrical\ ticket\ benefit\ provided\ to\ staff|lyrical\ ticket\ benefits\ provided\ to\ staff|lyrical\ ticket\ benefit\ provided\ to\ employees|lyrical\ ticket\ benefits\ provided\ to\ employees|lyrical\ ticket\ benefit\ provided\ to\ all\ staff|lyrical\ ticket\ benefits\ provided\ to\ all\ staff|lyrical\ ticket\ benefit\ provided\ to\ all\ employees|lyrical\ ticket\ benefits\ provided\ to\ all\ employees|lyrical\ ticket\ benefit\ on\ offer|lyrical\ ticket\ benefits\ on\ offer|lyrical\ ticket\ benefit\ after\ 30\ days|lyrical\ ticket\ benefits\ after\ 30\ days|lyrical\ ticket\ benefit\ after\ 60\ days|lyrical\ ticket\ benefits\ after\ 60\ days|lyrical\ ticket\ benefit\ after\ 90\ days|lyrical\ ticket\ benefits\ after\ 90\ days|lyrical\ ticket\ benefit\ after\ 3\ months|lyrical\ ticket\ benefits\ after\ 3\ months|lyrical\ ticket\ benefit\ after\ six\ months|lyrical\ ticket\ benefits\ after\ six\ months|lyrical\ ticket\ benefits\ worth\ \$500|lyrical\ ticket\ benefits\ worth\ \$100|lyrical\ ticket\ benefit\ valued\ at\ \$500|lyrical\ ticket\ benefits\ valued\ at\ \$500|lyrical\ ticket\ benefit\ worth\ 500|lyrical\ ticket\ benefits\ worth\ 500|lyrical\ ticket\ benefit\ worth\ 500\ dollars|lyrical\ ticket\ benefits\ worth\ 500\ dollars|a\ lyrical\ ticket\ benefit\ on\ offer|the\ lyrical\ ticket\ benefit\ on\ offer|lyrical﻿ticket﻿benefit|lyrical﻿ticket﻿benefits|lyrical\ ticket﻿benefit|lyrical\ ticket﻿benefits|lyrical﻿ticket\ benefit|plus\ a\ lyrical\ ticket\ benefit|plus\ a\ lyrical\ ticket\ benefits|plus\ a\ lyrical\-ticket\-benefit|plus\ a\ lyrical\-ticket\-benefits|also\ a\ lyrical\ ticket\ benefit|also\ a\ lyrical\ ticket\ benefits|also\ a\ lyrical\-ticket\-benefit|also\ a\ lyrical\-ticket\-benefits|plus\ the\ lyrical\ ticket\ benefit|plus\ the\ lyrical\ ticket\ benefits|plus\ the\ lyrical\-ticket\-benefit|plus\ the\ lyrical\-ticket\-benefits|also\ the\ lyrical\ ticket\ benefit|also\ the\ lyrical\ ticket\ benefits|also\ the\ lyrical\-ticket\-benefit|also\ the\ lyrical\-ticket\-benefits|plus\ lyrical\-ticket\-benefit|plus\ lyrical\-ticket\-benefits|also\ lyrical\-ticket\-benefit|also\ lyrical\-ticket\-benefits|lyrical\ ticket\ benefit\ worth\ up\ to\ \$500|lyrical\ ticket\ benefits\ worth\ up\ to\ \$500|lyrical\ ticket\ benefit\ worth\ up\ to\ \$100|lyrical\ ticket\ benefits\ worth\ up\ to\ \$100|lyrical\ ticket\ benefit\ worth\ up\ to\ \$250|lyrical\ ticket\ benefits\ worth\ up\ to\ \$250|lyrical\ ticket\ benefit\ worth\ up\ to\ \$1000|lyrical\ ticket\ benefits\ worth\ up\ to\ \$1000|lyrical\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|lyrical\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|lyrical\ ticket\ benefit\ on\ offer\ now|lyrical\ ticket\ benefits\ on\ offer\ now|lyrical\ ticket\ benefit\ after\ three\ months|lyrical\ ticket\ benefits\ after\ three\ months|lyrical\ ticket\ benefit\ after\ 6\ months|lyrical\ ticket\ benefits\ after\ 6\ months|lyrical\ ticket\ benefit\ after\ one\ year|lyrical\ ticket\ benefits\ after\ one\ year|lyrical\ ticket\ benefit\ after\ 1\ year|lyrical\ ticket\ benefits\ after\ 1\ year|lyrical\ ticket\ benefit\ after\ 12\ months|lyrical\ ticket\ benefits\ after\ 12\ months|lyrical\ ticket\ benefit\ from\ day\ 1|lyrical\ ticket\ benefits\ from\ day\ 1|lyrical\ ticket\ benefit\ starting\ day\ one|lyrical\ ticket\ benefits\ starting\ day\ one|lyrical\ ticket\ benefit\ after\ 90\ days\ of\ employment|lyrical\ ticket\ benefits\ after\ 90\ days\ of\ employment|lyrical\ ticket\ benefit\ provided\ to\ all\ team\ members|lyrical\ ticket\ benefits\ provided\ to\ all\ team\ members|lyrical\ ticket\ benefits\ for\ all\ team\ members|a\ lyrical\ ticket\ benefit\ worth\ \$500|the\ lyrical\ ticket\ benefit\ worth\ \$500|a\ lyrical\ ticket\ benefits\ on\ offer|the\ lyrical\ ticket\ benefits\ on\ offer|a\ lyrical\ ticket\ benefit\ on\ offer\ now|the\ lyrical\ ticket\ benefit\ on\ offer\ now|plus\ a\ lyrical\ ticket\ benefit\ program|also\ a\ lyrical\ ticket\ benefit\ program|lyrical\ ticket\ benefit\ program\ on\ offer|lyrical\ ticket\ benefits\ program\ on\ offer|lyrical\ ticket\ benefit\ perk\ on\ offer|lyrical\ ticket\ benefits\ perk\ on\ offer|lyrical\ ticket\ benefit\ etc|lyrical\ ticket\ benefits\ etc|lyrical\ ticket\ benefit\ etc\.|lyrical\ ticket\ benefits\ etc\.|lyrical\ ticket\ benefit\ provided!|lyrical\ ticket\ benefits\ provided!|lyrical\ ticket\ benefit\ as\ standard|lyrical\ ticket\ benefits\ as\ standard|lyrical\ ticket\ benefit\ included\ now|lyrical\ ticket\ benefits\ included\ now|lyrical\ ticket\ benefit\ included\ daily|lyrical\ ticket\ benefits\ included\ daily|lyrical\ ticket\ benefit\ included\ weekly|lyrical\ ticket\ benefits\ included\ weekly|lyrical\ ticket\ benefit\ included\ monthly|lyrical\ ticket\ benefits\ included\ monthly|lyrical\ ticket\ benefit\ included\ today|lyrical\ ticket\ benefits\ included\ today|lyrical\ ticket\ benefit\ provided\ now|lyrical\ ticket\ benefits\ provided\ now|lyrical\ ticket\ benefit\ provided\ daily|lyrical\ ticket\ benefits\ provided\ daily|lyrical\ ticket\ benefit\ provided\ today|lyrical\ ticket\ benefits\ provided\ today|a\ lyrical\ ticket\ benefit!|a\ lyrical\ ticket\ benefits!|the\ lyrical\ ticket\ benefit!|a\ lyrical\ ticket\ benefit\ included\ now|the\ lyrical\ ticket\ benefit\ included\ now|a\ lyrical\ ticket\ benefit\ etc|the\ lyrical\ ticket\ benefit\ etc|lyrical\-ticket\-benefit\ etc|lyrical\-ticket\-benefits\ etc|lyrical\-ticket\-benefit\ included\ now|lyrical\-ticket\-benefits\ included\ now|lyrical\ ticket\ benefit\ upon\ hire|lyrical\ ticket\ benefits\ upon\ hire|lyrical\ ticket\ benefit\ on\ hire|lyrical\ ticket\ benefits\ on\ hire|lyrical\ ticket\ benefit\ at\ hire|lyrical\ ticket\ benefits\ at\ hire|lyrical\ ticket\ benefit\ upon\ hiring|lyrical\ ticket\ benefits\ upon\ hiring|lyrical\ ticket\ benefit\ when\ hired|lyrical\ ticket\ benefits\ when\ hired|lyrical\ ticket\ benefit\ after\ hiring|lyrical\ ticket\ benefits\ after\ hiring|lyrical\ ticket\ benefit\ upon\ starting|lyrical\ ticket\ benefits\ upon\ starting|lyrical\ ticket\ benefit\ on\ starting|lyrical\ ticket\ benefits\ on\ starting|lyrical\ ticket\ benefit\ upon\ joining\ us|lyrical\ ticket\ benefits\ upon\ joining\ us|lyrical\ ticket\ benefit\ upon\ employment|lyrical\ ticket\ benefits\ upon\ employment|lyrical\ ticket\ benefit\ on\ employment|lyrical\ ticket\ benefits\ on\ employment|lyrical\ ticket\ benefit\ from\ hire|lyrical\ ticket\ benefits\ from\ hire|lyrical\ ticket\ benefit\ upon\ onboarding|lyrical\ ticket\ benefits\ upon\ onboarding|lyrical\ ticket\ benefit\ after\ onboarding|lyrical\ ticket\ benefits\ after\ onboarding|lyrical\ ticket\ benefit\ upon\ acceptance|lyrical\ ticket\ benefits\ upon\ acceptance|lyrical\ ticket\ benefit\ on\ acceptance|lyrical\ ticket\ benefits\ on\ acceptance|a\ lyrical\ ticket\ benefit\ upon\ hire|the\ lyrical\ ticket\ benefit\ upon\ hire|lyrical\-ticket\-benefit\ upon\ hire|lyrical\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
