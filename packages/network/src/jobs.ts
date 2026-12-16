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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bmx\ pass\ benefit|bmx\ pass\ benefit\ program|bmx\ pass\ provided\ benefit|bmx\ pass\ allowance\ benefit|bmx\ pass\ stipend\ benefit|bmx\ pass\ coverage\ benefit|bmx\ pass\ perk\ benefit\ program|bmx\ pass\ access\ benefit\ program|bmx\ pass\ benefit\ provided|employee\ bmx\ pass\ benefit|bmx\ pass\ benefit\ program\ provided|bmx\ pass\ benefits|bmx\ pass\ benefit\ included|bmx\ pass\ benefit\ package|includes\ bmx\ pass\ benefit|free\ bmx\ pass\ benefit|bmx\ pass\ benefit\-program|bmx\-pass\ benefit\-program|bmx\ pass\ benefit\ plan|bmx\ pass\ benefit\ offered|bmx\ pass\ benefits\ program|bmx\ pass\-benefit|bmx\-pass\ benefit|bmx\-pass\-benefit|bmx\ pass\-benefit\ program|bmx\ pass\ benefits\ package|employee\ bmx\ pass\ benefits|bmx\ pass\ benefits\ included|bmx\-pass\ benefits|bmx\ pass\ benefits\ plan|bmx\ pass\ benefits\ offered|includes\ bmx\ pass\ benefits|free\ bmx\ pass\ benefits|a\ bmx\ pass\ benefit|the\ bmx\ pass\ benefit|\(bmx\ pass\ benefit\)|bmx\ pass\ benefit\?|bmx\ pass\ benefit:|bmx\ pass\ benefits\ program\ provided|bmx–pass\ benefit|a\ bmx\ pass\ benefits|the\ bmx\ pass\ benefits|free\ bmx\ pass\ benefits\ program|includes\ bmx\ pass\ benefit\ program|free\ bmx\ pass\ benefit\ program|bmx\ pass\ benefit\ available|bmx\ pass\ benefits\ available|employee\ bmx\ pass\ benefits\ program|our\ bmx\ pass\ benefit|with\ bmx\ pass\ benefit|bmx\ pass–benefit|bmx\ pass\ benefit\ for\ employees|bmx\ pass\ benefits\ for\ employees|bmx\ pass\ benefit\ for\ all\ employees|bmx\ pass\ benefits\ for\ all\ employees|bmx\ pass\ benefit\ for\ staff|bmx\ pass\ benefits\ for\ staff|bmx\ pass\ benefit\ for\ all\ staff|bmx\ pass\ benefits\ for\ all\ staff|bmx—pass\ benefit|bmx\ pass—benefit|bmx—pass\ benefits|bmx\ pass—benefits|bmx–pass\ benefits|bmx\ pass–benefits|bmx\ pass\-benefits|bmx\-pass\-benefits|bmx\ pass\-benefits\ program|bmx\-pass\ benefits\ program|bmx\-pass\ benefit\ program|bmx\-pass\ benefit\ plan|bmx\-pass\ benefits\ plan|bmx\ pass\ benefit\ programs|bmx\ pass\ benefits\ programs|bmx\ pass\ benefits\-program|bmx–pass\ benefit\ program|bmx—pass\ benefit\ program|a\ bmx\ pass\ benefit\ program|the\ bmx\ pass\ benefit\ program|a\ bmx\ pass\ benefits\ program|bmx–pass–benefit|bmx–pass–benefits|bmx—pass—benefit|bmx\ pass\ benefit\ for\ team|bmx\ pass\ benefits\ for\ team|bmx\ pass\ benefit\ for\ the\ team|bmx\ pass\ benefits\ for\ the\ team|including\ bmx\ pass\ benefit|including\ bmx\ pass\ benefits|includes\ a\ bmx\ pass\ benefit|includes\ the\ bmx\ pass\ benefit|including\ a\ bmx\ pass\ benefit|including\ the\ bmx\ pass\ benefit|your\ bmx\ pass\ benefit|bmx\ pass\ benefit\ packages|bmx\ pass\ benefit\ plans|bmx\ pass\ benefits\ packages|bmx\ pass\ benefits\ plans|bmx\ pass\ benefit\ for\ everyone|bmx\ pass\ benefits\ for\ everyone|bmx\ pass\ benefit\ for\ members|bmx\ pass\ benefit\ for\ workers|bmx—pass—benefits|bmx\ pass\ benefit\ for\ team\ members|bmx\ pass\ benefits\ for\ team\ members|bmx\ pass\ benefit\ for\ the\ team\ members|bmx\ pass\ benefits\ for\ the\ team\ members|bmx\ pass\ benefit\ for\ all\ team\ members|bmx\ pass\ benefit\ for\ colleagues|bmx\ pass\ benefits\ for\ colleagues|bmx\ pass\ benefit\ for\ teammates|bmx\ pass\ benefits\ for\ teammates|bmx\ pass\ benefits\ for\ workers|bmx\ pass\ benefit\ for\ all\ workers|bmx\ pass\ benefit\ for\ personnel|bmx\ pass\ benefits\ for\ personnel|bmx\ pass\ benefits\ for\ all\ workers|bmx\ pass\ benefits\ for\ all\ team\ members|bmx\ pass\ benefit\ for\ all\ colleagues|bmx\ pass\ benefits\ for\ all\ colleagues|bmx\ pass\ benefit\ for\ all\ teammates|bmx\ pass\ benefits\ for\ all\ teammates|bmx\ pass\ benefit\ for\ all\ personnel|bmx\ pass\ benefits\ for\ all\ personnel|bmx\ pass\ benefits\ for\ all\ members|bmx\ pass\ benefit\ for\ all\ members|bmx\ pass\ benefit\ program\ for\ employees|bmx\ pass\ benefits\ program\ for\ employees|bmx\ pass\ benefit\ plan\ for\ staff|bmx\ pass\ benefits\ plan\ for\ staff|bmx\ pass\ benefit\ program\ for\ staff|bmx\ pass\ benefit\ plan\ for\ employees|bmx\ pass\ benefits\ program\ for\ staff|bmx\ pass\ benefits\ plan\ for\ employees|bmx\ pass\ benefit\ for\ our\ staff|bmx\ pass\ benefits\ for\ our\ staff|bmx\ pass\ benefit\ for\ our\ team|bmx\ pass\ benefits\ for\ our\ team|bmx\ pass\ benefit\ for\ our\ employees|employee\ bmx\ pass\ benefit\ program|employee\ bmx\ pass\ benefit\ plan|employees\ bmx\ pass\ benefit\ program|staff\ bmx\ pass\ benefit\ program|monthly\ bmx\ pass\ benefit|monthly\ bmx\ pass\ benefits|monthly\ bmx\ pass\ benefit\ program|monthly\ bmx\ pass\ benefits\ program|monthly\ bmx\ pass\ benefit\ plan|monthly\ bmx\ pass\ benefits\ plan|free\ bmx\ pass\ benefit\ plan|free\ bmx\ pass\ benefits\ plan|bmx\ pass\ benefit\ plan\ provided|bmx\ pass\ benefits\ plan\ provided|bmx\ pass\ benefit\ package\ provided|our\ bmx\ pass\ benefits|bmx\-pass\ benefit\ for\ staff|bmx\-pass\ benefits\ for\ staff|bmx\-pass\ benefit\ for\ employees|bmx\-pass\ benefit\ for\ team|bmx\-pass\ benefit\ for\ all\ employees|bmx\-pass\ benefit\ for\ all\ staff|bmx\ pass\ benefit\ for\ contractors|bmx\ pass\ benefits\ for\ contractors|bmx\ pass\ benefit\ scheme|bmx\ pass\ benefits\ scheme|a\ bmx\-pass\-benefit|a\ bmx\-pass\ benefit|a\ bmx\ pass\-benefit|the\ bmx\-pass\-benefit|the\ bmx\-pass\ benefits|the\ bmx\ pass\-benefits|the\ bmx\-pass\-benefits|bmx\-pass\ benefits\ programs|bmx\-pass\-benefits\ programs|bmx\ pass\-benefits\ programs|annual\ bmx\ pass\ benefit|annual\ bmx\ pass\ benefits|annual\ bmx\ pass\ benefit\ program|annual\ bmx\ pass\ benefit\ plan|bmx\ pass\ benefit\ for\ interns|bmx\ pass\ benefits\ for\ interns|bmx\ pass\ benefit\ program\ for\ interns|generous\ bmx\ pass\ benefit|generous\ bmx\ pass\ benefits|bmx\ pass\ benefit\ for\ you|bmx\ pass\ benefits\ for\ you|with\ a\ bmx\ pass\ benefit|with\ a\ bmx\ pass\ benefits|bmx\ pass\ benefit\ program\ for\ team|bmx\ pass\ benefits\ program\ for\ team|bmx\ pass\ benefit\ plan\ for\ team|bmx\ pass\ benefits\ plan\ for\ team|bmx\ pass\ benefit\ program\ for\ the\ team|bmx\ pass\ benefit\ plan\ for\ the\ team|bmx\ pass\ benefit\ program\ for\ our\ team|bmx\ pass\ benefit\ plan\ for\ our\ team|bmx\ pass\ benefit\ package\ for\ team|bmx\ pass\ benefits\ package\ for\ team|bmx\ pass\ benefit\ programs\ for\ team|bmx\ pass\ benefit\ plans\ for\ team|bmx\ pass\ benefit\ for\ new\ hires|bmx\ pass\ benefits\ for\ new\ hires|bmx\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bmx\ pass\ benefit|quarterly\ bmx\ pass\ benefits|quarterly\ bmx\ pass\ benefit\ program|quarterly\ bmx\ pass\ benefit\ plan|bmx\ passs\ benefit|bmx\ passs\ benefits|bmx\ pass\ benefit\ monthly|bmx\ pass\ benefits\ monthly|wellness\ bmx\ pass\ benefit|bmx\ pass\ benefit\.\.\.|bmx\ pass\ benefit\ program\ for\ all\ employees|bmx\ pass\ benefit\ plan\ for\ all\ staff|bmx\ pass\ benefit\ package\ for\ employees|bmx\ pass\ benefit\ program\ for\ contractors|bmx\ pass\ benefit\ scheme\ for\ employees|bmx\ pass\ benefit\ available\ for\ employees|bmx\ pass\ benefit\ included\ for\ staff|bmx\ pass\ benefit\ stipend|bmx\ pass\ benefit\ of\ \$100|bmx\ pass\ benefits\ program\ for\ all\ employees|bmx\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bmx\ pass\ benefit|free\ monthly\ bmx\ pass\ benefits|monthly\ free\ bmx\ pass\ benefit|free\ weekly\ bmx\ pass\ benefit|free\ annual\ bmx\ pass\ benefit|free\ quarterly\ bmx\ pass\ benefit|weekly\ bmx\ pass\ benefit|weekly\ bmx\ pass\ benefits|daily\ bmx\ pass\ benefit|daily\ bmx\ pass\ benefits|generous\ bmx\ pass\ benefit\ program|generous\ bmx\ pass\ benefits\ program|generous\ bmx\ pass\ benefit\ plan|generous\ bmx\ pass\ benefit\ package|monthly\ bmx\ pass\ benefit\ package|monthly\ bmx\ pass\ benefits\ package|annual\ bmx\ pass\ benefit\ package|quarterly\ bmx\ pass\ benefit\ package|weekly\ bmx\ pass\ benefit\ package|monthly\ bmx\ pass\ stipend\ benefit|bmx\ pass\ benefit\ entitlement|bmx\ pass\ benefits\ entitlement|bmx\ pass\ benefit\ offer|bmx\ pass\ benefits\ offer|bmx\ pass\ benefit\ perk|bmx\ pass\ benefits\ perk|bmx\ pass\ benefit\ available\ for\ staff|bmx\ pass\ benefit\ \(included\)|bmx\ pass\ benefits\ \(included\)|free\ bmx\ pass\ benefit\ for\ staff|free\ bmx\ pass\ benefits\ for\ staff|free\ bmx\ pass\ benefit\ for\ employees|free\ bmx\ pass\ benefits\ for\ employees|free\ bmx\ pass\ benefit\ for\ team|free\ bmx\ pass\ benefit\ for\ all\ staff|free\ bmx\ pass\ benefit\ for\ our\ staff|free\ bmx\ pass\ benefit\ for\ our\ team|our\ bmx\ pass\ benefit\ program|our\ bmx\ pass\ benefits\ program|our\ bmx\ pass\ benefit\ plan|our\ bmx\ pass\ benefits\ plan|our\ bmx\ pass\ benefit\ package|our\ bmx\ pass\ benefits\ package|your\ bmx\ pass\ benefit\ program|your\ bmx\ pass\ benefit\ plan|bmx\ pass\ benefit\ for\ remote\ staff|bmx\ pass\ benefits\ for\ remote\ staff|bmx\ pass\ benefit\ for\ remote\ employees|bmx\ pass\ benefits\ for\ remote\ employees|bmx\ pass\ benefit\ for\ remote\ team|bmx\ pass\ benefit\ for\ remote\ workers|bmx\ pass\ benefit\ for\ remote\ team\ members|remote\ bmx\ pass\ benefit|remote\ bmx\ pass\ benefits|remote\ bmx\ pass\ benefit\ program|bmx\ pass\ benefit\ for\ hybrid\ staff|bmx\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bmx\ pass\ benefit|bmx\ pass\ benefit\ for\ on\-site\ staff|staff\ bmx\ pass\ benefit|staff\ bmx\ pass\ benefits|bmx\ pass\ benefit\ schemes|bmx\ pass\ benefits\ schemes|bmx\ pass\ benefit\ of\ \$50|bmx\ pass\ benefits\ of\ \$50|bmx\ pass\ benefit\ of\ \$25|bmx\ pass\ benefit\ of\ \$200|monthly\ free\ bmx\ pass\ benefits|free\ monthly\ bmx\ pass\ benefit\ program|with\ bmx\ pass\ benefits|with\ the\ bmx\ pass\ benefit|with\ the\ bmx\ pass\ benefits|our\ bmx\ pass\ benefit\ for\ staff|our\ bmx\ pass\ benefits\ for\ staff|our\ bmx\ pass\ benefit\ for\ employees|our\ bmx\ pass\ benefit\ for\ team|your\ bmx\ pass\ benefit\ for\ staff|bmx\ pass\ benefits\ provided|bmx\ pass\ benefit\ provided\ for\ staff|weekly\ bmx\ pass\ benefit\ program|weekly\ bmx\ pass\ benefits\ program|weekly\ bmx\ pass\ benefit\ plan|daily\ bmx\ pass\ benefit\ program|bmx\ pass\ benefit\ for\ part\-timers|bmx\ pass\ benefits\ for\ part\-timers|bmx\ pass\ benefit\ for\ part\-time\ staff|bmx\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bmx\ pass\ benefit|complimentary\ bmx\ pass\ benefits|bmx\ pass\ benefit\ for\ vendors|bmx\ pass\ benefits\ for\ vendors|bmx\ pass\ benefit\ onsite|bmx\ pass\ benefits\ onsite|bmx\ pass\ benefit\ on\-site|bmx\ pass\ benefit\ for\ seasonal\ staff|bmx\ pass\ benefits\ for\ seasonal\ staff|bmx\ pass\ benefit\ for\ temporary\ staff|bmx\ pass\ benefits\ for\ temporary\ staff|bmx\ pass\ benefit\ for\ contract\ staff|bmx\ pass\ benefits\ for\ contract\ staff|bmx\ pass\ benefits\ for\ on\-site\ staff|bmx\ pass\ benefits\ for\ on\-site\ employees|bmx\ pass\ benefits\ for\ hybrid\ staff|bmx\ pass\ benefits\ for\ hybrid\ employees|bmx\ pass\ benefit\ for\ hybrid\ team|bmx\ pass\ benefits\ for\ hybrid\ team|bmx\ pass\ benefits\ for\ remote\ workers|bmx\ pass\ benefit\ for\ on\-site\ team|bmx\ pass\ benefits\ for\ on\-site\ team|bmx\ pass\ benefit\ for\ on\-site\ workers|bmx\ pass\ benefits\ for\ on\-site\ workers|bmx\ pass\ benefit\ included\ for\ everyone|bmx\ pass\ benefits\ included\ for\ everyone|bmx\ pass\ benefit\ \(free\)|bmx\ pass\ benefits\ \(free\)|bmx\ pass\ benefit\ for\ seasonal\ employees|bmx\ pass\ benefit\ for\ temporary\ employees|seasonal\ bmx\ pass\ benefit|temporary\ bmx\ pass\ benefit|bmx\ pass\ benefit\ for\ seasonal\ workers|bmx\ pass\ benefits\ for\ seasonal\ workers|bmx\ pass\ benefit\ for\ contract\ workers|bmx\ pass\ benefits\ for\ contract\ workers|bmx\ pass\ benefit\ for\ hybrid\ workers|bmx\ pass\ benefits\ for\ hybrid\ workers|bmx\ pass\ benefit\ options|bmx\ pass\ benefits\ options|bmx\ pass\ benefit\ option|bmx\ pass\ benefit\ for\ volunteers|bmx\ pass\ benefits\ for\ volunteers|bmx\ pass\ benefits\?|bmx\ pass\ benefits:|bmx\ pass\ benefits\.|bmx\ pass\ benefits!|bmx\ pass\ benefits\)|bmx\ pass\ benefit\ included\ for\ all|employees\ bmx\ pass\ benefit|employees\ bmx\ pass\ benefits|a\ bmx\ pass\ benefit\ for\ employees|a\ bmx\ pass\ benefit\ for\ staff|the\ bmx\ pass\ benefit\ for\ employees|the\ bmx\ pass\ benefit\ for\ staff|bmx\ pass\ benefit\ for\ the\ whole\ team|bmx\ pass\ benefits\ for\ the\ whole\ team|bmx\ pass\ benefit\ for\ everybody|bmx\ pass\ benefits\ for\ everybody|paid\ bmx\ pass\ benefit|paid\ bmx\ pass\ benefits|bmx\ pass\ benefit\ reimbursement|bmx\ pass\ benefits\ reimbursement|bmx\ pass\ benefit\ for\ new\ staff|bmx\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bmx\ pass\ benefit|includes\ generous\ bmx\ pass\ benefit|bmx\ pass\ benefit\ for\ new\ employees|bmx\ pass\ benefits\ for\ new\ employees|bmx\ pass\ benefit\ for\ all|bmx\ pass\ benefits\ for\ all|bmx\ pass\ benefit\ for\ the\ staff|bmx\ pass\ benefits\ for\ the\ staff|bmx\ pass\ benefit\ for\ the\ employees|bmx\ pass\ benefits\ for\ the\ employees|bmx\ pass\ benefit\ for\ people|bmx\ pass\ benefits\ for\ people|bmx\ pass\ benefit\ for\ the\ office|bmx\ pass\ benefits\ for\ the\ office|offers\ bmx\ pass\ benefit|offers\ bmx\ pass\ benefits|bmx\ pass\ benefit\ at\ no\ cost|bmx\ pass\ benefits\ at\ no\ cost|bmx\ pass\ benefit\ annually|bmx\ pass\ benefits\ annually|bmx\ pass\ benefit\ yearly|bmx\ pass\ benefits\ yearly|bmx\ pass\ benefit\ for\ staff\ members|bmx\ pass\ benefits\ for\ staff\ members|bmx\ pass\ benefit\ of\ \$75|bmx\ pass\ benefit\ of\ \$150|bmx\ pass\ benefit\ of\ \$1000|yearly\ bmx\ pass\ benefit|yearly\ bmx\ pass\ benefits|we\ offer\ a\ bmx\ pass\ benefit|we\ offer\ bmx\ pass\ benefit|bmx\ pass\ benefit\ applies|bmx\ pass\ benefits\ apply|bmx\ pass\ benefit\ eligibility|bmx\ pass\ benefits\ eligibility|bmx\ pass\ benefit\ for\ freelancers|bmx\ pass\ benefits\ for\ freelancers|bmx\ pass\ benefit\ for\ gig\ workers|bmx\ pass\ benefit\ for\ shift\ workers|bmx\ pass\ benefit\ for\ night\ staff|bmx\ pass\ benefit\ for\ weekend\ staff|bmx\ pass\ benefit\ for\ hourly\ staff|bmx\ pass\ benefit\ for\ managers|bmx\ pass\ benefit\ for\ directors|bmx\ pass\ benefit\ for\ drivers|bmx\ pass\ benefit\ for\ nurses|bmx\ pass\ benefit\ for\ trainees|bmx\ pass\ benefit\ for\ part\-time\ workers|bmx\ pass\ benefits\ for\ part\-time\ workers|bmx\ pass\ benefit\ for\ full\-time\ workers|bmx\ pass\ benefits\ for\ full\-time\ workers|bmx\ pass\ benefit\ for\ our\ contractors|bmx\ pass\ benefits\ for\ our\ contractors|bmx\ pass\ benefit\ of\ \$250|bmx\ pass\ benefit\ of\ \$300|bmx\ pass\ benefit\ worth\ \$100|bmx\ pass\ benefit\ worth\ \$500|bmx\ pass\ benefit\ up\ to\ \$100|bmx\ pass\ benefits\ up\ to\ \$100|bmx\ pass\ benefit\ \(monthly\)|bmx\ pass\ benefits\ \(monthly\)|bmx\ pass\ benefit\ \(remote\)|bmx\ pass\ benefit\ \(for\ employees\)|bmx\ pass\ benefit\ subsidy|bmx\ pass\ benefit\ discount|bmx\ pass\ benefit\ voucher|subsidized\ bmx\ pass\ benefit|subsidized\ bmx\ pass\ benefits|company\ bmx\ pass\ benefit|company\ bmx\ pass\ benefits|bmx\ pass\ benefit\ –\ program|bmx\ pass\ benefit\ –\ included|bmx\ pass\ benefit!!|bmx\ pass\ benefits!!|bmx\ pass\ benefit!\?|bmx\ pass\ benefit\ for\ students|bmx\ pass\ benefits\ for\ students|bmx\ pass\ benefit\ for\ learners|bmx\ pass\ benefits\ for\ learners|bmx\ pass\ benefit\ for\ pupils|bmx\ pass\ benefit\ for\ teachers|bmx\ pass\ benefit\ for\ parents|bmx\ pass\ benefit\ for\ graduates|bmx\ pass\ benefit\ for\ alumni|bmx\ pass\ benefit\ for\ a\ student|student\ bmx\ pass\ benefit|student\ bmx\ pass\ benefits|bmx\ pass\ benefit\ credit|bmx\ pass\ benefits\ credit|bmx\ pass\ benefit\ credits|bmx\ pass\ benefit\ worth\ \$250|bmx\ pass\ benefits\ worth\ \$250|bmx\ pass\ benefit\ worth\ \$50|bmx\ pass\ benefit\ worth\ \$200|bmx\ pass\ benefit\ worth\ \$75|bmx\ pass\ benefit\ worth\ \$150|bmx\ pass\ benefit\ of\ \$500|bmx\ pass\ benefits\ of\ \$500|bmx\ pass\ benefit\ up\ to\ \$250|bmx\ pass\ benefits\ up\ to\ \$250|bmx\ pass\ benefit\ allowance|bmx\ pass\ benefits\ allowance|bmx\ pass\ benefit\ cashback|bmx\ pass\ benefit\ rebate|bmx\ pass\ benefit\ refund|bmx\ pass\ benefit\-programs|bmx\ pass\ benefits\-programs|bmx\ pass\ benefit\-plans|bmx\ pass\ benefit\-packages|bmx\ pass\ benefit–program|bmx\ pass\ benefit–programs|bmx\ pass\ benefit–plan|bmx\ pass\ benefit–plans|bmx\ pass\ benefit–package|bmx\ pass\ benefit–packages|bmx\ pass\ benefits–program|bmx\ pass\ benefits–programs|bmx\ pass\ benefit—program|bmx\ pass\ benefit—programs|bmx\ pass\ benefit—plan|bmx\ pass\ benefit—package|bmx\ pass\ benefit\ \(staff\)|bmx\ pass\ benefits\ \(staff\)|bmx\ pass\ benefit\ \(employees\)|bmx\ pass\ benefit\ \(team\)|bmx\ pass\ benefit\ \(all\ staff\)|bmx\ pass\ benefit\ \(everyone\)|bmx\ pass\ benefit\ \(for\ staff\)|no\ bmx\ pass\ benefit|no\ bmx\ pass\ benefits|bmx\ pass\ benefit\ policy|bmx\ pass\ benefits\ policy|bmx\ pass\ benefit\ policies|bmx\ pass\ benefits–plan|bmx\ pass\ benefits–plans|bmx\ pass\ benefits–package|bmx\ pass\ benefits–packages|bmx\ pass\ benefits—program|bmx\ pass\ benefits—programs|bmx\ pass\ benefits—plan|bmx\ pass\ benefits—plans|bmx\ pass\ benefits—package|bmx\ pass\ benefits—packages|bmx\ pass\ benefit—plans|bmx\ pass\ benefit—packages|bmx\ pass\ benefit\-perk|bmx\ pass\ benefit\-perks|bmx\ pass\ benefits\-perk|bmx\ pass\ benefit\-scheme|bmx\ pass\ benefit\-schemes|bmx\ pass\ benefit\-option|bmx\ pass\ benefit\-options|bmx\ pass\ benefit\-policy|bmx\ pass\ benefit\-policies|bmx\ pass\ benefit\-entitlement|bmx\ pass\ benefit\-reimbursement|bmx\ pass\ benefit\-stipend|bmx\ pass\ benefit\-allowance|a\ bmx\ pass\ benefit\ plan|a\ bmx\ pass\ benefit\ plans|a\ bmx\ pass\ benefit\ package|a\ bmx\ pass\ benefit\ packages|a\ bmx\ pass\ benefits\ plan|a\ bmx\ pass\ benefits\ package|a\ bmx\ pass\ benefit\ perk|a\ bmx\ pass\ benefit\ scheme|a\ bmx\ pass\ benefit\ policy|the\ bmx\ pass\ benefit\ plan|the\ bmx\ pass\ benefit\ package|the\ bmx\ pass\ benefits\ plan|the\ bmx\ pass\ benefits\ package|the\ bmx\ pass\ benefit\ perk|the\ bmx\ pass\ benefit\ scheme|bmx\ pass\ benefit\ today|bmx\ pass\ benefits\ today|bmx\ pass\ benefit\ now|bmx\ pass\ benefits\ now|bmx\ pass\ benefit\ plan\ today|bmx\ pass\ benefit\ program\ today|bmx\ pass\ benefit\ of\ \$400|bmx\ pass\ benefits\ of\ \$400|bmx\ pass\ benefit\ worth\ \$400|bmx\ pass\ benefits\ worth\ \$400|bmx\ pass\ benefit\ up\ to\ \$400|bmx\ pass\ benefits\ up\ to\ \$400|bmx\ pass\ benefit\ of\ \$600|bmx\ pass\ benefits\ of\ \$600|bmx\ pass\ benefit\ worth\ \$600|bmx\ pass\ benefits\ worth\ \$600|bmx\ pass\ benefit\ up\ to\ \$600|bmx\ pass\ benefits\ up\ to\ \$600|bmx\ pass\ benefit\ of\ \$800|bmx\ pass\ benefits\ of\ \$800|bmx\ pass\ benefit\ worth\ \$800|bmx\ pass\ benefits\ worth\ \$800|bmx\ pass\ benefit\ up\ to\ \$800|bmx\ pass\ benefits\ up\ to\ \$800|bmx\ pass\ benefit\ for\ dads|bmx\ pass\ benefits\ for\ dads|bmx\ pass\ benefit\ for\ fathers|bmx\ pass\ benefits\ for\ fathers|bmx\ pass\ benefits\ for\ parents|bmx\ pass\ benefit\ for\ crew|bmx\ pass\ benefits\ for\ crew|bmx\ pass\ benefit\ for\ aides|bmx\ pass\ benefits\ for\ aides|bmx\ pass\ benefit\ for\ temps|bmx\ pass\ benefits\ for\ temps|bmx\ pass\ benefit\ for\ helpers|bmx\ pass\ benefits\ for\ helpers|bmx\ pass\ benefit\ for\ apprentices|bmx\ pass\ benefits\ for\ apprentices|bmx\ pass\ benefit\ for\ applicants|bmx\ pass\ benefits\ for\ applicants|bmx\ pass\ benefit\ for\ candidates|bmx\ pass\ benefits\ for\ candidates|bmx\ pass\ benefit\ for\ executives|bmx\ pass\ benefits\ for\ executives|bmx\ pass\ benefit\ bonus|bmx\ pass\ benefits\ bonus|bmx\ pass\ benefit\ grant|bmx\ pass\ benefits\ grant|bmx\ pass\ benefit\ points|bmx\ pass\ benefits\ points|bmx\ pass\ benefit\ reward|bmx\ pass\ benefits\ reward|bmx\ pass\ benefit\ coverage|bmx\ pass\ benefits\ coverage|bmx\ pass\ benefit\ fund|bmx\ pass\ benefits\ fund|bmx\ pass\ benefit\ support|bmx\ pass\ benefits\ support|additional\ bmx\ pass\ benefit|additional\ bmx\ pass\ benefits|extra\ bmx\ pass\ benefit|extra\ bmx\ pass\ benefits|bmx\ pass\ benefit\ \$400|bmx\ pass\ benefits\ \$400|bmx\ pass\ benefit\ \$600|bmx\ pass\ benefits\ \$600|bmx\ pass\ benefit\ \$800|bmx\ pass\ benefits\ \$800|bmx\ pass\ benefit\ \$900|bmx\ pass\ benefits\ \$900|bmx\ pass\ benefit\ of\ \$900|bmx\ pass\ benefits\ of\ \$900|bmx\ pass\ benefit\ worth\ \$900|bmx\ pass\ benefits\ worth\ \$900|bmx\ pass\ benefit\ up\ to\ \$900|bmx\ pass\ benefits\ up\ to\ \$900|bmx\ pass\ benefit\ for\ moms|bmx\ pass\ benefits\ for\ moms|bmx\ pass\ benefit\ for\ mothers|bmx\ pass\ benefits\ for\ mothers|bmx\ pass\ benefit\ for\ kids|bmx\ pass\ benefits\ for\ kids|bmx\ pass\ benefit\ for\ children|bmx\ pass\ benefits\ for\ children|bmx\ pass\ benefit\ for\ seniors|bmx\ pass\ benefits\ for\ seniors|bmx\ pass\ benefit\ for\ retirees|bmx\ pass\ benefits\ for\ retirees|bmx\ pass\ benefit\ for\ veterans|bmx\ pass\ benefits\ for\ veterans|bmx\ pass\ benefit\ for\ spouses|bmx\ pass\ benefits\ for\ spouses|bmx\ pass\ benefit\ for\ partners|bmx\ pass\ benefits\ for\ partners|bmx\ pass\ benefit\ for\ families|bmx\ pass\ benefits\ for\ families|bmx\ pass\ benefit\ for\ dependents|bmx\ pass\ benefits\ for\ dependents|bmx\ pass\ benefit\ card|bmx\ pass\ benefits\ card|bmx\ pass\ benefit\ pass|bmx\ pass\ benefits\ pass|bmx\ pass\ benefit\ access|bmx\ pass\ benefits\ access|bmx\ pass\ benefit\ entry|bmx\ pass\ benefits\ entry|bmx\ pass\ benefit\ \$1000|bmx\ pass\ benefits\ \$1000|bmx\ pass\ benefit\ worth\ \$1000|bmx\ pass\ benefits\ worth\ \$1000|bmx\ pass\ benefit\ up\ to\ \$1000|bmx\ pass\ benefits\ up\ to\ \$1000|bmx\ pass\ benefit\ \$125|bmx\ pass\ benefits\ \$125|bmx\ pass\ benefit\ \$175|bmx\ pass\ benefits\ \$175|bmx\ pass\ benefit\ for\ grandparents|bmx\ pass\ benefits\ for\ grandparents|bmx\ pass\ benefit\ for\ toddlers|bmx\ pass\ benefits\ for\ toddlers|bmx\ pass\ benefit\ for\ infants|bmx\ pass\ benefits\ for\ infants|bmx\ pass\ benefit\ for\ babies|bmx\ pass\ benefits\ for\ babies|bmx\ pass\ benefit\ for\ teens|bmx\ pass\ benefits\ for\ teens|bmx\ pass\ benefit\ for\ teenagers|bmx\ pass\ benefits\ for\ teenagers|bmx\ pass\ benefit\ for\ adults|bmx\ pass\ benefits\ for\ adults|bmx\ pass\ benefit\ for\ women|bmx\ pass\ benefits\ for\ women|bmx\ pass\ benefit\ for\ men|bmx\ pass\ benefits\ for\ men|bmx\ pass\ benefit\ for\ girls|bmx\ pass\ benefits\ for\ girls|bmx\ pass\ benefit\ for\ boys|bmx\ pass\ benefits\ for\ boys|bmx\ pass\ benefit\ ticket|bmx\ pass\ benefits\ ticket|bmx\ pass\ benefits\ voucher|bmx\ pass\ benefit\ membership|bmx\ pass\ benefits\ membership|bmx\ pass\ benefit\ subscription|bmx\ pass\ benefits\ subscription|bmx\ pass\ benefit\ \$1500|bmx\ pass\ benefits\ \$1500|bmx\ pass\ benefit\ worth\ \$1500|bmx\ pass\ benefits\ worth\ \$1500|bmx\ pass\ benefit\ up\ to\ \$1500|bmx\ pass\ benefits\ up\ to\ \$1500|bmx\ pass\ benefit\ \$225|bmx\ pass\ benefits\ \$225|bmx\ pass\ benefit\ \$275|bmx\ pass\ benefits\ \$275|bmx\ pass\ benefit\ is\ included|bmx\ pass\ benefits\ are\ included|bmx\ pass\ benefit\ is\ provided|bmx\ pass\ benefits\ are\ provided|bmx\ pass\ benefit\ \-\ included|bmx\ pass\ benefits\ \-\ included|bmx\ pass\ benefit\ \-\ provided|bmx\ pass\ benefits\ \-\ provided|a\ monthly\ bmx\ pass\ benefit|a\ monthly\ bmx\ pass\ benefits|the\ monthly\ bmx\ pass\ benefit|bmx\ pass\ benefit\ per\ month|bmx\ pass\ benefits\ per\ month|bmx\ pass\ benefit\ per\ year|bmx\ pass\ benefits\ per\ year|bmx\ pass\ benefit\ \(worth\ \$100\)|bmx\ pass\ benefits\ \(worth\ \$100\)|bmx\ pass\ benefit\ \&\ more|bmx\ pass\ benefits\ \&\ more|bmx\ pass\ benefit\ from\ day\ one|bmx\ pass\ benefits\ from\ day\ one|bmx\ pass\ benefit\ for\ every\ employee|bmx\ pass\ benefits\ for\ every\ employee|bmx\ pass\ benefit\ for\ each\ employee|bmx\ pass\ benefits\ for\ each\ employee|bmx\ pass\ benefit\ for\ every\ worker|bmx\ pass\ benefits\ for\ every\ worker|bmx\ pass\ benefit\ for\ each\ worker|bmx\ pass\ benefits\ for\ each\ worker|bmx\ pass\ benefit\ for\ employee|bmx\ pass\ benefits\ for\ employee|bmx\ pass\ benefit\ for\ worker|bmx\ pass\ benefits\ for\ worker|bmx\ pass\ benefit\ for\ all\ the\ staff|bmx\ pass\ benefits\ for\ all\ the\ staff|bmx\ pass\ benefit\ for\ all\ the\ employees|bmx\ pass\ benefits\ for\ all\ the\ employees|bmx\ pass\ benefit\ perks|bmx\ pass\ benefits\ perks|bmx\ pass\ benefit\ weekly|bmx\ pass\ benefits\ weekly|bmx\ pass\ benefit\ \$700|bmx\ pass\ benefits\ \$700|bmx\ pass\ benefit\ \$500|bmx\ pass\ benefits\ \$500|bmx\ pass\ benefit\ worth\ \$950|bmx\ pass\ benefits\ worth\ \$950|bmx\ pass\ benefit\ worth\ \$700|bmx\ pass\ benefits\ worth\ \$700|bmx\ pass\ benefit\ up\ to\ \$700|bmx\ pass\ benefits\ up\ to\ \$700|bmx\ pass\ benefit\ for\ sons|bmx\ pass\ benefits\ for\ sons|bmx\ pass\ benefit\ for\ daughters|bmx\ pass\ benefits\ for\ daughters|bmx\ pass\ benefit\ for\ siblings|bmx\ pass\ benefits\ for\ siblings|bmx\ pass\ benefit\ for\ brothers|bmx\ pass\ benefits\ for\ brothers|bmx\ pass\ benefit\ for\ sisters|bmx\ pass\ benefits\ for\ sisters|bmx\ pass\ benefit\ for\ husbands|bmx\ pass\ benefits\ for\ husbands|bmx\ pass\ benefit\ for\ wives|bmx\ pass\ benefits\ for\ wives|bmx\ pass\ benefit\ for\ grandchildren|bmx\ pass\ benefits\ for\ grandchildren|bmx\ pass\ benefit\ for\ nieces|bmx\ pass\ benefits\ for\ nieces|bmx\ pass\ benefit\ for\ nephews|bmx\ pass\ benefits\ for\ nephews|bmx\ pass\ benefit\ for\ uncles|bmx\ pass\ benefits\ for\ uncles|bmx\ pass\ benefit\ for\ aunts|bmx\ pass\ benefits\ for\ aunts|bmx\ pass\ benefit\ for\ cousins|bmx\ pass\ benefits\ for\ cousins|bmx\ pass\ benefit\ wallet|bmx\ pass\ benefits\ wallet|bmx\ pass\ benefit\ gift|bmx\ pass\ benefits\ gift|bmx\ pass\ benefit\ coupon|bmx\ pass\ benefits\ coupon|bmx\ pass\ benefit\ deal|bmx\ pass\ benefits\ deal|bmx\ pass\ benefit\ credit\ card|bmx\ pass\ benefits\ credit\ card|bmx\ pass\ benefit\ gift\ card|bmx\ pass\ benefits\ gift\ card|bmx\ pass\ benefit\ \$2000|bmx\ pass\ benefits\ \$2000|bmx\ pass\ benefit\ worth\ \$2000|bmx\ pass\ benefits\ worth\ \$2000|bmx\ pass\ benefit\ up\ to\ \$2000|bmx\ pass\ benefits\ up\ to\ \$2000|bmx\ pass\ benefit\ \$325|bmx\ pass\ benefits\ \$325|bmx\ pass\ benefit\ \$375|bmx\ pass\ benefits\ \$375|bmx\ pass\ benefit…|bmx\ pass\ benefits…|bmx\ pass\ benefit\ …|bmx\ pass\ benefits\ …|bmx\ pass\ benefit\-|bmx\ pass\ benefits\-|bmx\ pass\ benefit\ \-|bmx\ pass\ benefits\ \-|bmx\ pass\ benefit–|bmx\ pass\ benefits–|bmx\ pass\ benefit—|bmx\ pass\ benefits—|bmx\ pass\ benefit\ wallet\ for\ employees|bmx\ pass\ benefits\ wallet\ for\ employees|bmx\ pass\ benefit\ wallet\ for\ staff|bmx\ pass\ benefits\ wallet\ for\ staff|bmx\ pass\ benefit\ for\ in\-laws|bmx\ pass\ benefits\ for\ in\-laws|bmx\ pass\ benefit\ for\ stepchildren|bmx\ pass\ benefits\ for\ stepchildren|bmx\ pass\ benefit\ for\ stepkids|bmx\ pass\ benefits\ for\ stepkids|bmx\ pass\ benefit\ for\ foster\ children|bmx\ pass\ benefits\ for\ foster\ children|bmx\ pass\ benefit\ for\ adopted\ children|bmx\ pass\ benefits\ for\ adopted\ children|bmx\ pass\ benefit\ for\ godchildren|bmx\ pass\ benefits\ for\ godchildren|bmx\ pass\ benefit\ for\ grandsons|bmx\ pass\ benefits\ for\ grandsons|bmx\ pass\ benefit\ for\ granddaughters|bmx\ pass\ benefits\ for\ granddaughters|bmx\ pass\ benefit\ for\ great\-grandchildren|bmx\ pass\ benefits\ for\ great\-grandchildren|bmx\ pass\ benefit\ for\ parents\-in\-law|bmx\ pass\ benefits\ for\ parents\-in\-law|bmx\ pass\ benefit\ for\ mothers\-in\-law|bmx\ pass\ benefits\ for\ mothers\-in\-law|bmx\ pass\ benefit\ for\ fathers\-in\-law|bmx\ pass\ benefits\ for\ fathers\-in\-law|bmx\ pass\ benefit\ for\ sisters\-in\-law|bmx\ pass\ benefits\ for\ sisters\-in\-law|bmx\ pass\ benefit\ for\ brothers\-in\-law|bmx\ pass\ benefits\ for\ brothers\-in\-law|bmx\ pass\ benefit\ check|bmx\ pass\ benefits\ check|bmx\ pass\ benefit\ payout|bmx\ pass\ benefits\ payout|bmx\ pass\ benefit\ app|bmx\ pass\ benefits\ app|bmx\ pass\ benefit\ portal|bmx\ pass\ benefits\ portal|bmx\ pass\ benefit\ account|bmx\ pass\ benefits\ account|bmx\ pass\ benefit\ balance|bmx\ pass\ benefits\ balance|bmx\ pass\ benefit\ \$2500|bmx\ pass\ benefits\ \$2500|bmx\ pass\ benefit\ worth\ \$2500|bmx\ pass\ benefits\ worth\ \$2500|bmx\ pass\ benefit\ up\ to\ \$2500|bmx\ pass\ benefits\ up\ to\ \$2500|bmx\ pass\ benefit\ \$100|bmx\ pass\ benefits\ \$100|bmx\ pass\ benefit\ \$425|bmx\ pass\ benefits\ \$425|bmx\ pass\ benefit\ \$475|bmx\ pass\ benefits\ \$475|bmx\ pass\ benefit\ each\ month|bmx\ pass\ benefits\ each\ month|bmx\ pass\ benefit\ every\ month|bmx\ pass\ benefits\ every\ month|bmx\ pass\ benefit\ each\ year|bmx\ pass\ benefits\ each\ year|bmx\ pass\ benefit\ every\ year|bmx\ pass\ benefits\ every\ year|bmx\ pass\ benefit\ each\ week|bmx\ pass\ benefits\ each\ week|bmx\ pass\ benefit\ every\ week|bmx\ pass\ benefits\ every\ week|bmx\ pass\ benefit\ each\ day|bmx\ pass\ benefits\ each\ day|bmx\ pass\ benefit\ every\ day|bmx\ pass\ benefits\ every\ day|bmx\ pass\ benefit\ per\ week|bmx\ pass\ benefits\ per\ week|bmx\ pass\ benefit\ per\ day|bmx\ pass\ benefits\ per\ day|bmx\ pass\ benefit;|bmx\ pass\ benefits;|bmx\ pass\ benefit,|bmx\ pass\ benefits,|bmx\ pass\ benefit\ check\ for\ employees|bmx\ pass\ benefits\ check\ for\ employees|bmx\ pass\ benefit\ account\ for\ staff|bmx\ pass\ benefits\ account\ for\ staff|free\ bmx\ pass\ benefits\ for\ all\ staff|free\ bmx\ pass\ benefit\ for\ all\ employees|free\ bmx\ pass\ benefits\ for\ all\ employees|free\ bmx\ pass\ benefits\ for\ team|free\ bmx\ pass\ benefit\ for\ volunteers|free\ bmx\ pass\ benefits\ for\ volunteers|free\ bmx\ pass\ benefit\ for\ workers|free\ bmx\ pass\ benefits\ for\ workers|free\ bmx\ pass\ benefit\ for\ everyone|free\ bmx\ pass\ benefits\ for\ everyone|free\ bmx\ pass\ benefit\ for\ team\ members|free\ bmx\ pass\ benefits\ for\ team\ members|free\ bmx\ pass\ benefit\ for\ colleagues|free\ bmx\ pass\ benefits\ for\ colleagues|includes\ bmx\ pass\ benefit\ for\ staff|includes\ bmx\ pass\ benefits\ for\ staff|includes\ bmx\ pass\ benefit\ for\ employees|includes\ bmx\ pass\ benefits\ for\ employees|includes\ bmx\ pass\ benefit\ for\ all\ staff|includes\ bmx\ pass\ benefits\ for\ all\ staff|includes\ bmx\ pass\ benefit\ for\ all\ employees|includes\ bmx\ pass\ benefits\ for\ all\ employees|includes\ bmx\ pass\ benefit\ for\ team|includes\ bmx\ pass\ benefits\ for\ team|includes\ bmx\ pass\ benefit\ for\ volunteers|includes\ bmx\ pass\ benefits\ for\ volunteers|includes\ bmx\ pass\ benefit\ for\ workers|includes\ bmx\ pass\ benefits\ for\ workers|includes\ bmx\ pass\ benefit\ for\ everyone|includes\ bmx\ pass\ benefits\ for\ everyone|includes\ bmx\ pass\ benefit\ for\ team\ members|includes\ bmx\ pass\ benefits\ for\ team\ members|includes\ bmx\ pass\ benefit\ for\ colleagues|includes\ bmx\ pass\ benefits\ for\ colleagues|with\ bmx\ pass\ benefit\ for\ staff|with\ bmx\ pass\ benefits\ for\ staff|with\ bmx\ pass\ benefit\ for\ employees|with\ bmx\ pass\ benefits\ for\ employees|with\ bmx\ pass\ benefit\ for\ all\ staff|with\ bmx\ pass\ benefits\ for\ all\ staff|with\ bmx\ pass\ benefit\ for\ all\ employees|with\ bmx\ pass\ benefits\ for\ all\ employees|with\ bmx\ pass\ benefit\ for\ team|with\ bmx\ pass\ benefits\ for\ team|with\ bmx\ pass\ benefit\ for\ volunteers|with\ bmx\ pass\ benefits\ for\ volunteers|with\ bmx\ pass\ benefit\ for\ workers|with\ bmx\ pass\ benefits\ for\ workers|with\ bmx\ pass\ benefit\ for\ everyone|with\ bmx\ pass\ benefits\ for\ everyone|with\ bmx\ pass\ benefit\ for\ team\ members|with\ bmx\ pass\ benefits\ for\ team\ members|with\ bmx\ pass\ benefit\ for\ colleagues|with\ bmx\ pass\ benefits\ for\ colleagues|our\ bmx\ pass\ benefits\ for\ employees|our\ bmx\ pass\ benefit\ for\ all\ staff|our\ bmx\ pass\ benefits\ for\ all\ staff|our\ bmx\ pass\ benefit\ for\ all\ employees|our\ bmx\ pass\ benefits\ for\ all\ employees|our\ bmx\ pass\ benefits\ for\ team|our\ bmx\ pass\ benefit\ for\ volunteers|our\ bmx\ pass\ benefits\ for\ volunteers|our\ bmx\ pass\ benefit\ for\ workers|our\ bmx\ pass\ benefits\ for\ workers|our\ bmx\ pass\ benefit\ for\ everyone|our\ bmx\ pass\ benefits\ for\ everyone|our\ bmx\ pass\ benefit\ for\ team\ members|our\ bmx\ pass\ benefits\ for\ team\ members|our\ bmx\ pass\ benefit\ for\ colleagues|our\ bmx\ pass\ benefits\ for\ colleagues|your\ bmx\ pass\ benefits\ for\ staff|your\ bmx\ pass\ benefit\ for\ employees|your\ bmx\ pass\ benefits\ for\ employees|your\ bmx\ pass\ benefit\ for\ all\ staff|your\ bmx\ pass\ benefits\ for\ all\ staff|your\ bmx\ pass\ benefit\ for\ all\ employees|your\ bmx\ pass\ benefits\ for\ all\ employees|your\ bmx\ pass\ benefit\ for\ team|your\ bmx\ pass\ benefits\ for\ team|your\ bmx\ pass\ benefit\ for\ volunteers|your\ bmx\ pass\ benefits\ for\ volunteers|your\ bmx\ pass\ benefit\ for\ workers|your\ bmx\ pass\ benefits\ for\ workers|your\ bmx\ pass\ benefit\ for\ everyone|your\ bmx\ pass\ benefits\ for\ everyone|your\ bmx\ pass\ benefit\ for\ team\ members|your\ bmx\ pass\ benefits\ for\ team\ members|your\ bmx\ pass\ benefit\ for\ colleagues|your\ bmx\ pass\ benefits\ for\ colleagues|bmx\ pass\ benefit\ for\ widows|bmx\ pass\ benefits\ for\ widows|bmx\ pass\ benefit\ for\ widowers|bmx\ pass\ benefits\ for\ widowers|bmx\ pass\ benefit\ for\ orphans|bmx\ pass\ benefits\ for\ orphans|bmx\ pass\ benefit\ for\ foster\ parents|bmx\ pass\ benefits\ for\ foster\ parents|bmx\ pass\ benefit\ for\ single\ parents|bmx\ pass\ benefits\ for\ single\ parents|bmx\ pass\ benefit\ for\ new\ parents|bmx\ pass\ benefits\ for\ new\ parents|bmx\ pass\ benefit\ for\ expecting\ mothers|bmx\ pass\ benefits\ for\ expecting\ mothers|bmx\ pass\ benefit\ for\ pregnant\ women|bmx\ pass\ benefits\ for\ pregnant\ women|bmx\ pass\ benefit\ helpline|bmx\ pass\ benefits\ helpline|bmx\ pass\ benefit\ hotline|bmx\ pass\ benefits\ hotline|bmx\ pass\ benefit\ center|bmx\ pass\ benefits\ center|bmx\ pass\ benefit\ centre|bmx\ pass\ benefits\ centre|bmx\ pass\ benefit\ office|bmx\ pass\ benefits\ office|bmx\ pass\ benefit\ desk|bmx\ pass\ benefits\ desk|bmx\ pass\ benefit\ line|bmx\ pass\ benefits\ line|bmx\ pass\ benefit\ \$3000|bmx\ pass\ benefits\ \$3000|bmx\ pass\ benefit\ worth\ \$3000|bmx\ pass\ benefits\ worth\ \$3000|bmx\ pass\ benefit\ up\ to\ \$3000|bmx\ pass\ benefits\ up\ to\ \$3000|bmx\ pass\ benefit\ \$525|bmx\ pass\ benefits\ \$525|bmx\ pass\ benefit\ \$575|bmx\ pass\ benefits\ \$575|bmx\ pass\ benefit\ twice\ a\ month|bmx\ pass\ benefits\ twice\ a\ month|bmx\ pass\ benefit\ twice\ a\ year|bmx\ pass\ benefits\ twice\ a\ year|bmx\ pass\ benefit\ once\ a\ month|bmx\ pass\ benefits\ once\ a\ month|bmx\ pass\ benefit\ once\ a\ year|bmx\ pass\ benefits\ once\ a\ year|bmx\ pass\ benefit\.\.|bmx\ pass\ benefits\.\.|free\ bmx\-pass\ benefit|free\ bmx\-pass\ benefits|includes\ bmx\-pass\ benefit|includes\ bmx\-pass\ benefits|with\ bmx\-pass\ benefit|with\ bmx\-pass\ benefits|our\ bmx\-pass\ benefit|our\ bmx\-pass\ benefits|your\ bmx\-pass\ benefit|your\ bmx\-pass\ benefits|a\ bmx\-pass\ benefits|the\ bmx\-pass\ benefit|monthly\ bmx\-pass\ benefit|monthly\ bmx\-pass\ benefits|annual\ bmx\-pass\ benefit|annual\ bmx\-pass\ benefits|generous\ bmx\-pass\ benefit|generous\ bmx\-pass\ benefits|paid\ bmx\-pass\ benefit|paid\ bmx\-pass\ benefits|bmx\-pass\ benefits\ for\ employees|bmx\-pass\ benefits\ for\ all\ staff|bmx\-pass\ benefits\ for\ all\ employees|bmx\-pass\ benefits\ for\ team|bmx\-pass\ benefit\ for\ volunteers|bmx\-pass\ benefits\ for\ volunteers|bmx\-pass\ benefit\ for\ workers|bmx\-pass\ benefits\ for\ workers|bmx\-pass\ benefit\ for\ everyone|bmx\-pass\ benefits\ for\ everyone|bmx\-pass\ benefit\ for\ team\ members|bmx\-pass\ benefits\ for\ team\ members|bmx\-pass\ benefit\ for\ colleagues|bmx\-pass\ benefits\ for\ colleagues|bmx\-pass\ benefit\ for\ contractors|bmx\-pass\ benefits\ for\ contractors|bmx\-pass\ benefit\ for\ interns|bmx\-pass\ benefits\ for\ interns|bmx\-pass\ benefit\ package|bmx\-pass\ benefits\ package|bmx\-pass\ benefit\ scheme|bmx\-pass\ benefits\ scheme|bmx\-pass\ benefit\ policy|bmx\-pass\ benefits\ policy|bmx\-pass\ benefit\ perk|bmx\-pass\ benefits\ perk|bmx\-pass\ benefit\ options|bmx\-pass\ benefits\ options|bmx\ pass\ benefit\ \$3500|bmx\ pass\ benefits\ \$3500|bmx\ pass\ benefit\ worth\ \$3500|bmx\ pass\ benefits\ worth\ \$3500|bmx\ pass\ benefit\ up\ to\ \$3500|bmx\ pass\ benefits\ up\ to\ \$3500|bmx\ pass\ benefit\ \$625|bmx\ pass\ benefits\ \$625|bmx\ pass\ benefit\ \$675|bmx\ pass\ benefits\ \$675|bmx\ pass\ benefit\ for\ stepparents|bmx\ pass\ benefits\ for\ stepparents|bmx\ pass\ benefit\ for\ stepmothers|bmx\ pass\ benefits\ for\ stepmothers|bmx\ pass\ benefit\ for\ stepfathers|bmx\ pass\ benefits\ for\ stepfathers|bmx\ pass\ benefit\ for\ godparents|bmx\ pass\ benefits\ for\ godparents|bmx\ pass\ benefit\ for\ godmothers|bmx\ pass\ benefits\ for\ godmothers|bmx\ pass\ benefit\ for\ godfathers|bmx\ pass\ benefits\ for\ godfathers|bmx\ pass\ benefit\ for\ boyfriends|bmx\ pass\ benefits\ for\ boyfriends|bmx\ pass\ benefit\ for\ girlfriends|bmx\ pass\ benefits\ for\ girlfriends|bmx\ pass\ benefit\ marketplace|bmx\ pass\ benefits\ marketplace|bmx\ pass\ benefit\ store|bmx\ pass\ benefits\ store|bmx\ pass\ benefit\ shop|bmx\ pass\ benefits\ shop|bmx\ pass\ benefit\ catalog|bmx\ pass\ benefits\ catalog|bmx\ pass\ benefit\ catalogue|bmx\ pass\ benefits\ catalogue|bmx\ pass\ benefit\ directory|bmx\ pass\ benefits\ directory|bmx\ pass\ benefit\ guide|bmx\ pass\ benefits\ guide|bmx\ pass\ benefit\ handbook|bmx\ pass\ benefits\ handbook|bmx\ pass\ benefit\ every\ other\ month|bmx\ pass\ benefits\ every\ other\ month|bmx\ pass\ benefit\ every\ other\ year|bmx\ pass\ benefits\ every\ other\ year|bmx\ pass\ benefit\ every\ other\ week|bmx\ pass\ benefits\ every\ other\ week|bmx\ pass\ benefit\ twice\ weekly|bmx\ pass\ benefits\ twice\ weekly|bmx\ pass\ benefit\ twice\ monthly|bmx\ pass\ benefits\ twice\ monthly|bmx\ pass\ benefit\ twice\ yearly|bmx\ pass\ benefits\ twice\ yearly|bmx\ pass\ benefit\ once\ weekly|bmx\ pass\ benefits\ once\ weekly|bmx\ pass\ benefits\.\.\.|"bmx\ pass\ benefit"|"bmx\ pass\ benefits"|'bmx\ pass\ benefit'|'bmx\ pass\ benefits'|“bmx\ pass\ benefit”|“bmx\ pass\ benefits”|‘bmx\ pass\ benefit’|‘bmx\ pass\ benefits’|\[bmx\ pass\ benefit\]|\[bmx\ pass\ benefits\]|\{bmx\ pass\ benefit\}|\{bmx\ pass\ benefits\}|«bmx\ pass\ benefit»|«bmx\ pass\ benefits»|\(bmx\ pass\ benefit|\(bmx\ pass\ benefits|\[bmx\ pass\ benefit|\[bmx\ pass\ benefits|bmx​\ pass\ benefit|bmx​\ pass\ benefits|bmx\ pass\ bene​fit|bmx\ pass\ bene​fits|bmx‌\ pass\ benefit|bmx‌\ pass\ benefits|bmx\ pass\ bene‌fit|bmx\ pass\ bene‌fits|bmx‍\ pass\ benefit|bmx‍\ pass\ benefits|bmx\ pass\ bene‍fit|bmx\ pass\ bene‍fits|bmx­\ pass\ benefit|bmx­\ pass\ benefits|bmx\ pass\ bene­fit|bmx\ pass\ bene­fits|bmx⁠\ pass\ benefit|bmx⁠\ pass\ benefits|bmx\ pass\ bene⁠fit|bmx\ pass\ bene⁠fits|bmx﻿\ pass\ benefit|bmx﻿\ pass\ benefits|bmx\ pass\ bene﻿fit|bmx\ pass\ bene﻿fits|bmx\ pass\ benefit\ \&\ perks|bmx\ pass\ benefits\ \&\ perks|bmx\ pass\ benefit\ \+\ perks|bmx\ pass\ benefits\ \+\ perks|bmx\ pass\ benefit\ \&\ benefits|bmx\ pass\ benefits\ \&\ benefits|bmx\ pass\ benefit\ \+\ benefits|bmx\ pass\ benefits\ \+\ benefits|bmx\ pass\ benefit\ \&\ extras|bmx\ pass\ benefits\ \&\ extras|bmx\ pass\ benefit\ \+\ extras|bmx\ pass\ benefits\ \+\ extras|plus\ bmx\ pass\ benefit|plus\ bmx\ pass\ benefits|plus\ bmx\ pass\ benefit\ program|plus\ bmx\ pass\ benefits\ program|also\ bmx\ pass\ benefit|also\ bmx\ pass\ benefits|also\ bmx\ pass\ benefit\ program|also\ bmx\ pass\ benefits\ program|our\ bmx\ pass\ benefit\ scheme|our\ bmx\ pass\ benefits\ scheme|our\ bmx\ pass\ benefit\ perk|our\ bmx\ pass\ benefits\ perk|your\ bmx\ pass\ benefits\ program|your\ bmx\ pass\ benefits\ plan|your\ bmx\ pass\ benefit\ package|your\ bmx\ pass\ benefits\ package|your\ bmx\ pass\ benefit\ scheme|your\ bmx\ pass\ benefits\ scheme|your\ bmx\ pass\ benefit\ perk|your\ bmx\ pass\ benefits\ perk|the\ bmx\ pass\ benefits\ program|the\ bmx\ pass\ benefits\ scheme|the\ bmx\ pass\ benefits\ perk|a\ bmx\ pass\ benefits\ scheme|a\ bmx\ pass\ benefits\ perk|free\ bmx\ pass\ benefit\ package|free\ bmx\ pass\ benefits\ package|free\ bmx\ pass\ benefit\ scheme|free\ bmx\ pass\ benefits\ scheme|free\ bmx\ pass\ benefit\ perk|free\ bmx\ pass\ benefits\ perk|staff\ bmx\ pass\ benefits\ program|staff\ bmx\ pass\ benefit\ plan|staff\ bmx\ pass\ benefits\ plan|staff\ bmx\ pass\ benefit\ package|staff\ bmx\ pass\ benefits\ package|staff\ bmx\ pass\ benefit\ scheme|staff\ bmx\ pass\ benefits\ scheme|staff\ bmx\ pass\ benefit\ perk|staff\ bmx\ pass\ benefits\ perk|employee\ bmx\ pass\ benefits\ plan|employee\ bmx\ pass\ benefit\ package|employee\ bmx\ pass\ benefits\ package|employee\ bmx\ pass\ benefit\ scheme|employee\ bmx\ pass\ benefits\ scheme|employee\ bmx\ pass\ benefit\ perk|employee\ bmx\ pass\ benefits\ perk|monthly\ bmx\ pass\ benefit\ scheme|monthly\ bmx\ pass\ benefits\ scheme|monthly\ bmx\ pass\ benefit\ perk|monthly\ bmx\ pass\ benefits\ perk|annual\ bmx\ pass\ benefits\ program|annual\ bmx\ pass\ benefits\ plan|annual\ bmx\ pass\ benefits\ package|annual\ bmx\ pass\ benefit\ scheme|annual\ bmx\ pass\ benefits\ scheme|annual\ bmx\ pass\ benefit\ perk|annual\ bmx\ pass\ benefits\ perk|generous\ bmx\ pass\ benefits\ plan|generous\ bmx\ pass\ benefits\ package|generous\ bmx\ pass\ benefit\ scheme|generous\ bmx\ pass\ benefits\ scheme|generous\ bmx\ pass\ benefit\ perk|generous\ bmx\ pass\ benefits\ perk|paid\ bmx\ pass\ benefit\ program|paid\ bmx\ pass\ benefits\ program|paid\ bmx\ pass\ benefit\ plan|paid\ bmx\ pass\ benefits\ plan|paid\ bmx\ pass\ benefit\ package|paid\ bmx\ pass\ benefits\ package|paid\ bmx\ pass\ benefit\ scheme|paid\ bmx\ pass\ benefits\ scheme|paid\ bmx\ pass\ benefit\ perk|paid\ bmx\ pass\ benefits\ perk|includes\ bmx\ pass\ benefits\ program|includes\ bmx\ pass\ benefit\ plan|includes\ bmx\ pass\ benefits\ plan|includes\ bmx\ pass\ benefit\ package|includes\ bmx\ pass\ benefits\ package|includes\ bmx\ pass\ benefit\ scheme|includes\ bmx\ pass\ benefits\ scheme|includes\ bmx\ pass\ benefit\ perk|includes\ bmx\ pass\ benefits\ perk|with\ bmx\ pass\ benefit\ program|with\ bmx\ pass\ benefits\ program|with\ bmx\ pass\ benefit\ plan|with\ bmx\ pass\ benefits\ plan|with\ bmx\ pass\ benefit\ package|with\ bmx\ pass\ benefits\ package|with\ bmx\ pass\ benefit\ scheme|with\ bmx\ pass\ benefits\ scheme|with\ bmx\ pass\ benefit\ perk|with\ bmx\ pass\ benefits\ perk|bmx\ pass\ benefit\ for\ fiances|bmx\ pass\ benefits\ for\ fiances|bmx\ pass\ benefit\ for\ fiancees|bmx\ pass\ benefits\ for\ fiancees|bmx\ pass\ benefit\ for\ roommates|bmx\ pass\ benefits\ for\ roommates|bmx\ pass\ benefit\ for\ housemates|bmx\ pass\ benefits\ for\ housemates|bmx\ pass\ benefit\ for\ neighbors|bmx\ pass\ benefits\ for\ neighbors|bmx\ pass\ benefit\ for\ neighbours|bmx\ pass\ benefits\ for\ neighbours|bmx\ pass\ benefit\ for\ guests|bmx\ pass\ benefits\ for\ guests|bmx\ pass\ benefit\ for\ visitors|bmx\ pass\ benefits\ for\ visitors|bmx\ pass\ benefit\ lounge|bmx\ pass\ benefits\ lounge|bmx\ pass\ benefit\ room|bmx\ pass\ benefits\ room|bmx\ pass\ benefit\ space|bmx\ pass\ benefits\ space|bmx\ pass\ benefit\ area|bmx\ pass\ benefits\ area|bmx\ pass\ benefit\ zone|bmx\ pass\ benefits\ zone|bmx\ pass\ benefit\ corner|bmx\ pass\ benefits\ corner|bmx\ pass\ benefit\ hub|bmx\ pass\ benefits\ hub|bmx\ pass\ benefit\ club|bmx\ pass\ benefits\ club|bmx\ pass\ benefit\ \$4000|bmx\ pass\ benefits\ \$4000|bmx\ pass\ benefit\ worth\ \$4000|bmx\ pass\ benefits\ worth\ \$4000|bmx\ pass\ benefit\ up\ to\ \$4000|bmx\ pass\ benefits\ up\ to\ \$4000|bmx\ pass\ benefit\ \$725|bmx\ pass\ benefits\ \$725|bmx\ pass\ benefit\ \$775|bmx\ pass\ benefits\ \$775|bmx\ pass\ benefit\ every\ fortnight|bmx\ pass\ benefits\ every\ fortnight|bmx\ pass\ benefit\ fortnightly|bmx\ pass\ benefits\ fortnightly|bmx\ pass\ benefit\ biweekly|bmx\ pass\ benefits\ biweekly|bmx\ pass\ benefit\ every\ two\ weeks|bmx\ pass\ benefits\ every\ two\ weeks|bmx\ pass\ benefit\ every\ two\ months|bmx\ pass\ benefits\ every\ two\ months|bmx\ pass\ benefit\~|bmx\ pass\ benefits\~|bmx\ pass\ benefit\*|bmx\ pass\ benefits\*|bmx\ pass\ benefit\ for\ landlords|bmx\ pass\ benefits\ for\ landlords|bmx\ pass\ benefit\ for\ landladies|bmx\ pass\ benefits\ for\ landladies|bmx\ pass\ benefit\ for\ tenants|bmx\ pass\ benefits\ for\ tenants|bmx\ pass\ benefit\ for\ renters|bmx\ pass\ benefits\ for\ renters|bmx\ pass\ benefit\ for\ homeowners|bmx\ pass\ benefits\ for\ homeowners|bmx\ pass\ benefit\ for\ residents|bmx\ pass\ benefits\ for\ residents|bmx\ pass\ benefit\ for\ occupants|bmx\ pass\ benefits\ for\ occupants|bmx\ pass\ benefit\ for\ dwellers|bmx\ pass\ benefits\ for\ dwellers|bmx\ pass\ benefit\ for\ lodgers|bmx\ pass\ benefits\ for\ lodgers|bmx\ pass\ benefit\ for\ boarders|bmx\ pass\ benefits\ for\ boarders|bmx\ pass\ benefit\ arena|bmx\ pass\ benefits\ arena|bmx\ pass\ benefit\ stadium|bmx\ pass\ benefits\ stadium|bmx\ pass\ benefit\ venue|bmx\ pass\ benefits\ venue|bmx\ pass\ benefit\ campus|bmx\ pass\ benefits\ campus|bmx\ pass\ benefit\ facility|bmx\ pass\ benefits\ facility|bmx\ pass\ benefit\ complex|bmx\ pass\ benefits\ complex|bmx\ pass\ benefit\ pavilion|bmx\ pass\ benefits\ pavilion|bmx\ pass\ benefit\ terrace|bmx\ pass\ benefits\ terrace|bmx\ pass\ benefit\ balcony|bmx\ pass\ benefits\ balcony|bmx\ pass\ benefit\ deck|bmx\ pass\ benefits\ deck|bmx\ pass\ benefit\ patio|bmx\ pass\ benefits\ patio|bmx\ pass\ benefit\ \$4500|bmx\ pass\ benefits\ \$4500|bmx\ pass\ benefit\ worth\ \$4500|bmx\ pass\ benefits\ worth\ \$4500|bmx\ pass\ benefit\ up\ to\ \$4500|bmx\ pass\ benefits\ up\ to\ \$4500|bmx\ pass\ benefit\ \$825|bmx\ pass\ benefits\ \$825|bmx\ pass\ benefit\ \$875|bmx\ pass\ benefits\ \$875|bmx\ pass\ benefit\ each\ quarter|bmx\ pass\ benefits\ each\ quarter|bmx\ pass\ benefit\ per\ quarter|bmx\ pass\ benefits\ per\ quarter|bmx\ pass\ benefit\ every\ semester|bmx\ pass\ benefits\ every\ semester|bmx\ pass\ benefit\ each\ semester|bmx\ pass\ benefits\ each\ semester|bmx\ pass\ benefit\ per\ semester|bmx\ pass\ benefits\ per\ semester|bmx\ pass\ benefit\ every\ trimester|bmx\ pass\ benefits\ every\ trimester|bmx\ pass\ benefit\^|bmx\ pass\ benefits\^|bmx\ pass\ benefit\#|bmx\ pass\ benefits\#|bmx\ pass\ benefit@|bmx\ pass\ benefits@|•bmx\ pass\ benefit|•bmx\ pass\ benefits|\*\ bmx\ pass\ benefit|\*\ bmx\ pass\ benefits|>\ bmx\ pass\ benefit|>\ bmx\ pass\ benefits|—\ bmx\ pass\ benefit|—\ bmx\ pass\ benefits|–\ bmx\ pass\ benefit|–\ bmx\ pass\ benefits|enjoy\ bmx\ pass\ benefit|enjoy\ bmx\ pass\ benefits|enjoy\ bmx\ pass\ benefit\ program|enjoy\ bmx\ pass\ benefits\ program|get\ bmx\ pass\ benefit|get\ bmx\ pass\ benefits|get\ bmx\ pass\ benefit\ program|get\ bmx\ pass\ benefits\ program|receive\ bmx\ pass\ benefit|receive\ bmx\ pass\ benefits|receive\ bmx\ pass\ benefit\ program|receive\ bmx\ pass\ benefits\ program|offering\ bmx\ pass\ benefit|offering\ bmx\ pass\ benefits|offering\ bmx\ pass\ benefit\ program|offering\ bmx\ pass\ benefits\ program|providing\ bmx\ pass\ benefit|providing\ bmx\ pass\ benefits|providing\ bmx\ pass\ benefit\ program|providing\ bmx\ pass\ benefits\ program|featuring\ bmx\ pass\ benefit|featuring\ bmx\ pass\ benefits|featuring\ bmx\ pass\ benefit\ program|featuring\ bmx\ pass\ benefits\ program|bmx\ pass\ benefit\ \&\ rewards|bmx\ pass\ benefits\ \&\ rewards|bmx\ pass\ benefit\ \+\ rewards|bmx\ pass\ benefits\ \+\ rewards|bmx\ pass\ benefit\ \&\ savings|bmx\ pass\ benefits\ \&\ savings|bmx\ pass\ benefit\ \+\ savings|bmx\ pass\ benefits\ \+\ savings|bmx\ pass\ benefit\ \&\ discounts|bmx\ pass\ benefits\ \&\ discounts|bmx\ pass\ benefit\ \+\ discounts|bmx\ pass\ benefits\ \+\ discounts|‹bmx\ pass\ benefit›|‹bmx\ pass\ benefits›|„bmx\ pass\ benefit“|„bmx\ pass\ benefits“|〈bmx\ pass\ benefit〉|〈bmx\ pass\ benefits〉|​bmx\ pass\ benefit|​bmx\ pass\ benefits|bmx\ pass\ benefit​|bmx\ pass\ benefits​|⁠bmx\ pass\ benefit|⁠bmx\ pass\ benefits|bmx\ pass\ benefit⁠|bmx\ pass\ benefits⁠|﻿bmx\ pass\ benefit|﻿bmx\ pass\ benefits|bmx\ pass\ benefit﻿|bmx\ pass\ benefits﻿|great\ bmx\ pass\ benefit|great\ bmx\ pass\ benefits|great\ bmx\ pass\ benefit\ program|discounted\ bmx\ pass\ benefit|discounted\ bmx\ pass\ benefits|discounted\ bmx\ pass\ benefit\ program|employer\-paid\ bmx\ pass\ benefit|employer\-paid\ bmx\ pass\ benefits|employer\-paid\ bmx\ pass\ benefit\ program|company\-paid\ bmx\ pass\ benefit|company\-paid\ bmx\ pass\ benefits|company\-paid\ bmx\ pass\ benefit\ program|exclusive\ bmx\ pass\ benefit|exclusive\ bmx\ pass\ benefits|exclusive\ bmx\ pass\ benefit\ program|premium\ bmx\ pass\ benefit|premium\ bmx\ pass\ benefits|premium\ bmx\ pass\ benefit\ program|bmx\ pass\ benefit\ after\ probation|bmx\ pass\ benefits\ after\ probation|bmx\ pass\ benefit\ for\ part\-time\ employees|bmx\ pass\ benefits\ for\ part\-time\ employees|bmx\ pass\ benefit\ for\ full\-time\ employees|bmx\ pass\ benefits\ for\ full\-time\ employees|bmx\ pass\ benefit\?\?|bmx\ pass\ benefits\?\?|bmx\ pass\ benefits!\?|bmx\ pass\ benefit\ for\ customers|bmx\ pass\ benefits\ for\ customers|bmx\ pass\ benefit\ for\ clients|bmx\ pass\ benefits\ for\ clients|bmx\ pass\ benefits\ for\ members|bmx\ pass\ benefit\ for\ subscribers|bmx\ pass\ benefits\ for\ subscribers|bmx\ pass\ benefit\ for\ patrons|bmx\ pass\ benefits\ for\ patrons|bmx\ pass\ benefit\ for\ shoppers|bmx\ pass\ benefits\ for\ shoppers|bmx\ pass\ benefit\ for\ buyers|bmx\ pass\ benefits\ for\ buyers|bmx\ pass\ benefit\ for\ users|bmx\ pass\ benefits\ for\ users|bmx\ pass\ benefit\ studio|bmx\ pass\ benefits\ studio|bmx\ pass\ benefit\ gymnasium|bmx\ pass\ benefits\ gymnasium|bmx\ pass\ benefit\ courtyard|bmx\ pass\ benefits\ courtyard|bmx\ pass\ benefit\ garden|bmx\ pass\ benefits\ garden|bmx\ pass\ benefit\ rooftop|bmx\ pass\ benefits\ rooftop|bmx\ pass\ benefit\ clubhouse|bmx\ pass\ benefits\ clubhouse|bmx\ pass\ benefit\ lodge|bmx\ pass\ benefits\ lodge|bmx\ pass\ benefit\ resort|bmx\ pass\ benefits\ resort|bmx\ pass\ benefit\ \$5000|bmx\ pass\ benefits\ \$5000|bmx\ pass\ benefit\ worth\ \$5000|bmx\ pass\ benefits\ worth\ \$5000|bmx\ pass\ benefit\ up\ to\ \$5000|bmx\ pass\ benefits\ up\ to\ \$5000|bmx\ pass\ benefit\ \$925|bmx\ pass\ benefits\ \$925|bmx\ pass\ benefit\ \$975|bmx\ pass\ benefits\ \$975|bmx\ pass\ benefit\ per\ annum|bmx\ pass\ benefits\ per\ annum|bmx\ pass\ benefit\ each\ trimester|bmx\ pass\ benefits\ each\ trimester|bmx\ pass\ benefit\ per\ trimester|bmx\ pass\ benefits\ per\ trimester|bmx\ pass\ benefit\ every\ academic\ year|bmx\ pass\ benefits\ every\ academic\ year|bmx\ pass\ benefit\ each\ academic\ year|bmx\ pass\ benefits\ each\ academic\ year|claim\ bmx\ pass\ benefit|claim\ bmx\ pass\ benefits|redeem\ bmx\ pass\ benefit|redeem\ bmx\ pass\ benefits|unlock\ bmx\ pass\ benefit|unlock\ bmx\ pass\ benefits|access\ bmx\ pass\ benefit|access\ bmx\ pass\ benefits|explore\ bmx\ pass\ benefit|explore\ bmx\ pass\ benefits|discover\ bmx\ pass\ benefit|discover\ bmx\ pass\ benefits|bmx\ pass\ benefit\ \&\ bonuses|bmx\ pass\ benefits\ \&\ bonuses|bmx\ pass\ benefit\ \+\ bonuses|bmx\ pass\ benefits\ \+\ bonuses|bmx\ pass\ benefit\ \&\ offers|bmx\ pass\ benefits\ \&\ offers|bmx\ pass\ benefit\ \+\ offers|bmx\ pass\ benefits\ \+\ offers|bmx\ pass\ benefit\ \&\ deals|bmx\ pass\ benefits\ \&\ deals|bmx\ pass\ benefit\ \+\ deals|bmx\ pass\ benefits\ \+\ deals|《bmx\ pass\ benefit》|《bmx\ pass\ benefits》|「bmx\ pass\ benefit」|「bmx\ pass\ benefits」|【bmx\ pass\ benefit】|【bmx\ pass\ benefits】|bmx\ pass\ benefit%|bmx\ pass\ benefits%|amazing\ bmx\ pass\ benefit|amazing\ bmx\ pass\ benefits|amazing\ bmx\ pass\ benefit\ program|wonderful\ bmx\ pass\ benefit|wonderful\ bmx\ pass\ benefits|wonderful\ bmx\ pass\ benefit\ program|outstanding\ bmx\ pass\ benefit|outstanding\ bmx\ pass\ benefits|outstanding\ bmx\ pass\ benefit\ program|exceptional\ bmx\ pass\ benefit|exceptional\ bmx\ pass\ benefits|exceptional\ bmx\ pass\ benefit\ program|special\ bmx\ pass\ benefit|special\ bmx\ pass\ benefits|special\ bmx\ pass\ benefit\ program|unique\ bmx\ pass\ benefit|unique\ bmx\ pass\ benefits|unique\ bmx\ pass\ benefit\ program|\$200\ bmx\ pass\ benefit|\$200\ bmx\ pass\ benefits|\$500\ bmx\ pass\ benefit|\$500\ bmx\ pass\ benefits|bmx\ pass\ benefit\ up\ to\ \$500|bmx\ pass\ benefits\ up\ to\ \$500|bmx\ pass\ benefit\ on\ fridays|bmx\ pass\ benefits\ on\ fridays|bmx\ pass\ benefit\ on\ weekends|bmx\ pass\ benefits\ on\ weekends|bmx\ pass\ benefit\ every\ friday|bmx\ pass\ benefit\ each\ friday|bmx\ pass\ benefit\ for\ athletes|bmx\ pass\ benefits\ for\ athletes|bmx\ pass\ benefit\ for\ players|bmx\ pass\ benefits\ for\ players|bmx\ pass\ benefit\ for\ coaches|bmx\ pass\ benefits\ for\ coaches|bmx\ pass\ benefit\ for\ referees|bmx\ pass\ benefits\ for\ referees|bmx\ pass\ benefit\ for\ spectators|bmx\ pass\ benefits\ for\ spectators|bmx\ pass\ benefit\ for\ fans|bmx\ pass\ benefits\ for\ fans|bmx\ pass\ benefit\ for\ supporters|bmx\ pass\ benefits\ for\ supporters|bmx\ pass\ benefit\ field|bmx\ pass\ benefits\ field|bmx\ pass\ benefit\ court|bmx\ pass\ benefits\ court|bmx\ pass\ benefit\ pitch|bmx\ pass\ benefits\ pitch|bmx\ pass\ benefit\ rink|bmx\ pass\ benefits\ rink|bmx\ pass\ benefit\ pool|bmx\ pass\ benefits\ pool|bmx\ pass\ benefit\ track|bmx\ pass\ benefits\ track|bmx\ pass\ benefit\ trail|bmx\ pass\ benefits\ trail|bmx\ pass\ benefit\ beach|bmx\ pass\ benefits\ beach|bmx\ pass\ benefit\ \$5500|bmx\ pass\ benefits\ \$5500|bmx\ pass\ benefit\ worth\ \$5500|bmx\ pass\ benefits\ worth\ \$5500|bmx\ pass\ benefit\ up\ to\ \$5500|bmx\ pass\ benefits\ up\ to\ \$5500|bmx\ pass\ benefit\ \$1025|bmx\ pass\ benefits\ \$1025|bmx\ pass\ benefit\ \$1075|bmx\ pass\ benefits\ \$1075|bmx\ pass\ benefit\ each\ season|bmx\ pass\ benefits\ each\ season|bmx\ pass\ benefit\ per\ season|bmx\ pass\ benefits\ per\ season|bmx\ pass\ benefit\ every\ term|bmx\ pass\ benefits\ every\ term|bmx\ pass\ benefit\ each\ term|bmx\ pass\ benefits\ each\ term|bmx\ pass\ benefit\ per\ term|bmx\ pass\ benefits\ per\ term|join\ bmx\ pass\ benefit|join\ bmx\ pass\ benefits|try\ bmx\ pass\ benefit|try\ bmx\ pass\ benefits|book\ bmx\ pass\ benefit|book\ bmx\ pass\ benefits|reserve\ bmx\ pass\ benefit|reserve\ bmx\ pass\ benefits|schedule\ bmx\ pass\ benefit|schedule\ bmx\ pass\ benefits|attend\ bmx\ pass\ benefit|attend\ bmx\ pass\ benefits|bmx\ pass\ benefit\ \&\ prizes|bmx\ pass\ benefits\ \&\ prizes|bmx\ pass\ benefit\ \+\ prizes|bmx\ pass\ benefits\ \+\ prizes|bmx\ pass\ benefit\ \&\ gifts|bmx\ pass\ benefits\ \&\ gifts|bmx\ pass\ benefit\ \+\ gifts|bmx\ pass\ benefits\ \+\ gifts|bmx\ pass\ benefit\ \&\ treats|bmx\ pass\ benefits\ \&\ treats|bmx\ pass\ benefit\ \+\ treats|bmx\ pass\ benefits\ \+\ treats|〔bmx\ pass\ benefit〕|〔bmx\ pass\ benefits〕|『bmx\ pass\ benefit』|『bmx\ pass\ benefits』|bmx\ pass\ benefit_|bmx\ pass\ benefits_|bmx\ pass\ benefit>|bmx\ pass\ benefits>|our\ weekly\ bmx\ pass\ benefit|our\ weekly\ bmx\ pass\ benefits|our\ monthly\ bmx\ pass\ benefit|our\ monthly\ bmx\ pass\ benefits|bmx\ pass\ benefits\ of\ \$75|weekly\ bmx\ pass\ benefits\ package|bmx\ pass\ benefit\ for\ casual\ staff|bmx\ pass\ benefits\ for\ casual\ staff|bmx\ pass\ benefit\ for\ agency\ staff|bmx\ pass\ benefits\ for\ agency\ staff|bmx\ pass\ benefit\ for\ associates|bmx\ pass\ benefits\ for\ associates|bmx\ pass\ benefit\ for\ consultants|bmx\ pass\ benefits\ for\ consultants|bmx\ pass\ benefit\ for\ bar\ staff|bmx\ pass\ benefits\ for\ bar\ staff|bmx\ pass\ benefit\ for\ leadership|bmx\ pass\ benefits\ for\ leadership|bmx\ pass\ benefit\ for\ supervisors|bmx\ pass\ benefits\ for\ supervisors|bmx\ pass\ benefit\ of\ 200\ dollars|bmx\ pass\ benefits\ of\ 200\ dollars|bmx\ pass\ benefit\ for\ employees\ only|bmx\ pass\ benefits\ for\ employees\ only|bmx\ pass\ benefit\ up\ to\ \$50|bmx\ pass\ benefits\ up\ to\ \$50|bmx\ pass\ benefit\ \$50|bmx\ pass\ benefits\ \$50|bmx\ pass\ benefit\ \-\ free|bmx\ pass\ benefits\ \-\ free|bmx\ pass\ benefit\ starting\ now|bmx\ pass\ benefits\ starting\ now|unlimited\ bmx\ pass\ benefit|unlimited\ bmx\ pass\ benefits|unlimited\ bmx\ pass\ benefit\ program|full\ bmx\ pass\ benefit|full\ bmx\ pass\ benefits|full\ bmx\ pass\ benefit\ program|comprehensive\ bmx\ pass\ benefit|comprehensive\ bmx\ pass\ benefits|comprehensive\ bmx\ pass\ benefit\ program|onsite\ bmx\ pass\ benefit|onsite\ bmx\ pass\ benefits|onsite\ bmx\ pass\ benefit\ program|on\-site\ bmx\ pass\ benefit|on\-site\ bmx\ pass\ benefits|on\-site\ bmx\ pass\ benefit\ program|bmx\ pass\ benefit\ programme|bmx\ pass\ benefits\ programme|bmx\ pass\ benefit\ programmes|bmx\ pass\ benefit\ \(annual\)|bmx\ pass\ benefits\ \(annual\)|bmx\ pass\ benefit\ covered|bmx\ pass\ benefits\ covered|bmx\ pass\ benefit\ upon\ joining|bmx\ pass\ benefits\ upon\ joining|bmx\ pass\ benefit\ on\ joining|bmx\ pass\ benefit\ when\ you\ join|bmx\ pass\ benefit\ program:|bmx\ pass\ benefit\ program\?|bmx\ pass\ benefits\ program:|\*\*bmx\ pass\ benefit\ program\*\*|\*bmx\ pass\ benefit\ program\*|bmx\ pass\ benefit\ deals|bmx\ pass\ benefit\ offers|bmx\ pass\ benefits\ deals|bmx\ pass\ benefits\ offers|bmx\ pass\ benefit\ included\?|bmx\ pass\ benefits\ included\?|bmx\ passes\ benefit|bmx\ passes\ benefits|bmx\ pass\ benefit\ guaranteed|bmx\ pass\ benefits\ guaranteed|bmx\ pass\ benefit\ on\ us|bmx\ pass\ benefits\ on\ us|bmx\ pass\ benefit\ too|bmx\ pass\ benefits\ too|bmx\ pass\ benefit\ in\ pay|bmx\ pass\ benefits\ in\ pay|bmx\ pass\ benefit\ \(level\ 2\)|bmx\ pass\ benefits\ \(level\ 2\)|bmx\ pass\ benefit\ level\ 2|bmx\ pass\ benefits\ level\ 2|bmx\ pass\ benefit\ \(level\ 3\)|bmx\ pass\ benefit\ level\ 3|bmx\ pass\ benefit\ \(optional\)|bmx\ pass\ benefits\ \(optional\)|bmx\ pass\ benefit\ \(voluntary\)|bmx\ pass\ benefits\ \(voluntary\)|bmx\ pass\ benefit\ \(elective\)|bmx\ pass\ benefits\ \(elective\)|bmx\ pass\ benefit\ \(extra\)|bmx\ pass\ benefits\ \(extra\)|bmx\ pass\ benefit\ \(bonus\)|bmx\ pass\ benefits\ \(bonus\)|bmx\ pass\ benefit\ \(additional\)|bmx\ pass\ benefits\ \(additional\)|bmx\ pass\ benefit\ \(available\)|bmx\ pass\ benefits\ \(available\)|bmx\ pass\ benefit\ \(offered\)|bmx\ pass\ benefits\ \(offered\)|bmx\ pass\ benefit\ \(provided\)|bmx\ pass\ benefits\ \(provided\)|bmx\ pass\ benefit\ \(complimentary\)|bmx\ pass\ benefits\ \(complimentary\)|bmx\ pass\ benefit\ \(free\ of\ charge\)|bmx\ pass\ benefits\ \(free\ of\ charge\)|bmx\ pass\ benefit\ \(at\ no\ cost\)|bmx\ pass\ benefits\ \(at\ no\ cost\)|bmx\ pass\ benefit\ \(where\ applicable\)|bmx\ pass\ benefits\ \(where\ applicable\)|bmx\ pass\ benefit\ \(subject\ to\ availability\)|bmx\ pass\ benefits\ \(subject\ to\ availability\)|bmx\ pass\ benefit\ \(terms\ apply\)|bmx\ pass\ benefits\ \(terms\ apply\)|bmx\ pass\ benefit\ optional|bmx\ pass\ benefits\ optional|optional\ bmx\ pass\ benefit|optional\ bmx\ pass\ benefits|bmx\ pass\ optional\ benefit|bmx\ pass\ optional\ benefits|bmx\ pass\ benefit\ as\ an\ extra|bmx\ pass\ benefits\ as\ an\ extra|bmx\ pass\ benefit\ as\ a\ bonus|bmx\ pass\ benefits\ as\ a\ bonus|bmx\ pass\ benefit\ where\ applicable|bmx\ pass\ benefits\ where\ applicable|bmx\ pass\ benefit\ subject\ to\ availability|bmx\ pass\ benefits\ subject\ to\ availability|bmx\ pass\ benefit\ terms\ apply|bmx\ pass\ benefits\ terms\ apply|bmx\ pass\ benefit\ at\ no\ extra\ cost|bmx\ pass\ benefits\ at\ no\ extra\ cost|bmx\ pass\ benefit\ free\ of\ charge|bmx\ pass\ benefits\ free\ of\ charge|bmx\ pass\ benefit\ at\ no\ charge|bmx\ pass\ benefits\ at\ no\ charge|bmx\ pass\ benefit\ as\ part\ of\ compensation|bmx\ pass\ benefits\ as\ part\ of\ compensation|bmx\ pass\ benefit\ available\ now|bmx\ pass\ benefits\ available\ now|bmx\ pass\ benefit\ to\ employees|bmx\ pass\ benefits\ to\ employees|bmx\ pass\ benefit\ offering|bmx\ pass\ benefits\ offering|bmx\ pass\ benefit\ as\ well|bmx\ pass\ benefits\ as\ well|bmx\ pass\ benefit\ daily|bmx\ pass\ benefits\ daily|bmx\ pass\ benefit\ at\ work|bmx\ pass\ benefits\ at\ work|bmx\ pass\ benefit\ on\ site|bmx\ pass\ benefits\ on\ site|bmx\ pass\ benefit\ program\ at\ work|bmx\ pass\ benefit\ program\ on\ site|bmx\ pass\ benefit—included|bmx\ pass\ benefits—included|bmx\ pass\ benefit\ \&\ program|bmx\ pass\ benefits\ \&\ program|bmx\ pass\ benefit\ \(no\ cost\)|bmx\ pass\ benefits\ \(no\ cost\)|bmx\ pass\ benefit\ for\ the\ season|bmx\ pass\ benefits\ for\ the\ season|bmx\ pass\ benefit\ annual|bmx\ pass\ benefits\ annual|eligible\ for\ bmx\ pass\ benefit|eligible\ for\ bmx\ pass\ benefits|bmx\ pass\ benefit\ eligible|bmx\ pass\ benefits\ eligible|free\ bmx\ pass\ benefit\ \(optional\)|free\ bmx\ pass\ benefits\ \(optional\)|bmx\ pass\ benefit\ \(perk\)|bmx\ pass\ benefits\ \(perk\)|bmx\ pass\ benefit\ \(yearly\)|bmx\ pass\ benefits\ \(yearly\)|bmx\ pass\ benefit\ \(seasonal\)|bmx\ pass\ benefits\ \(seasonal\)|bmx\ pass\ benefit\ \(unlimited\)|bmx\ pass\ benefits\ \(unlimited\)|bmx\ pass\ benefit\ \(for\ all\)|bmx\ pass\ benefits\ \(for\ all\)|bmx\ pass\ benefit\ \(season\)|bmx\ pass\ benefits\ \(season\)|bmx\ pass\ benefit\ for\ cousin|bmx\ pass\ benefits\ for\ cousin|bmx\ pass\ benefit\ for\ son|bmx\ pass\ benefits\ for\ son|bmx\ pass\ benefit\ for\ daughter|bmx\ pass\ benefits\ for\ daughter|bmx\ pass\ benefit\ for\ brother|bmx\ pass\ benefits\ for\ brother|bmx\ pass\ benefit\ for\ sister|bmx\ pass\ benefits\ for\ sister|bmx\ pass\ benefit\ for\ husband|bmx\ pass\ benefits\ for\ husband|bmx\ pass\ benefit\ for\ wife|bmx\ pass\ benefits\ for\ wife|bmx\ pass\ benefit\ for\ niece|bmx\ pass\ benefits\ for\ niece|bmx\ pass\ benefit\ for\ nephew|bmx\ pass\ benefits\ for\ nephew|bmx\ pass\ benefit\ for\ uncle|bmx\ pass\ benefits\ for\ uncle|bmx\ pass\ benefit\ for\ aunt|bmx\ pass\ benefits\ for\ aunt|bmx\ pass\ benefit\ for\ grandchild|bmx\ pass\ benefits\ for\ grandchild|bmx\ pass\ benefit\ for\ sibling|bmx\ pass\ benefits\ for\ sibling|bmx\ pass\ benefit\ for\ parent|bmx\ pass\ benefits\ for\ parent|bmx\ pass\ benefit\ for\ mother|bmx\ pass\ benefits\ for\ mother|bmx\ pass\ benefit\ for\ father|bmx\ pass\ benefits\ for\ father|bmx\ pass\ benefit\ for\ child|bmx\ pass\ benefits\ for\ child|bmx\ pass\ benefit\ for\ spouse|bmx\ pass\ benefits\ for\ spouse|bmx\ pass\ benefit\ for\ partner|bmx\ pass\ benefits\ for\ partner|bmx\ pass\ benefit\ for\ dependent|bmx\ pass\ benefits\ for\ dependent|bmx\ pass\ benefit\ for\ retiree|bmx\ pass\ benefits\ for\ retiree|bmx\ pass\ benefit\ for\ veteran|bmx\ pass\ benefits\ for\ veteran|bmx\ pass\ benefit\ for\ senior|bmx\ pass\ benefits\ for\ senior|bmx\ pass\ benefit\ for\ grandparent|bmx\ pass\ benefits\ for\ grandparent|bmx\ pass\ benefit\ for\ toddler|bmx\ pass\ benefits\ for\ toddler|bmx\ pass\ benefit\ for\ infant|bmx\ pass\ benefits\ for\ infant|bmx\ pass\ benefit\ for\ baby|bmx\ pass\ benefits\ for\ baby|bmx\ pass\ benefit\ for\ teen|bmx\ pass\ benefits\ for\ teen|bmx\ pass\ benefit\ for\ teenager|bmx\ pass\ benefits\ for\ teenager|bmx\ pass\ benefit\ for\ adult|bmx\ pass\ benefits\ for\ adult|bmx\ pass\ benefit\ for\ woman|bmx\ pass\ benefits\ for\ woman|bmx\ pass\ benefit\ for\ man|bmx\ pass\ benefits\ for\ man|bmx\ pass\ benefit\ for\ girl|bmx\ pass\ benefits\ for\ girl|bmx\ pass\ benefit\ for\ boy|bmx\ pass\ benefits\ for\ boy|bmx\ pass\ benefit\ for\ your\ family|bmx\ pass\ benefits\ for\ your\ family|bmx\ pass\ benefit\ for\ family|bmx\ pass\ benefits\ for\ family|bmx\ pass\ benefit\ for\ your\ friends|bmx\ pass\ benefits\ for\ your\ friends|bmx\ pass\ benefit\ program\ included|bmx\ pass\ benefits\ program\ included|bmx\ pass\ benefit\ package\ included|bmx\ pass\ benefits\ package\ included|bmx\ pass\ benefit\ plan\ included|bmx\ pass\ benefits\ plan\ included|bmx\ pass\ benefit\ for\ coworkers|bmx\ pass\ benefits\ for\ coworkers|bmx\ pass\ benefit\ for\ co\-workers|bmx\ pass\ benefits\ for\ co\-workers|bmx\ pass\ benefit\ for\ coworker|bmx\ pass\ benefits\ for\ coworker|bmx\ pass\ benefit\ tomorrow|bmx\ pass\ benefits\ tomorrow|bmx\ pass\ benefit\ forever|bmx\ pass\ benefits\ forever|bmx\ pass\ benefit\ plus|bmx\ pass\ benefits\ plus|bmx\ pass\ benefit\ tonight|bmx\ pass\ benefits\ tonight|bmx\ pass\ benefit\ always|bmx\ pass\ benefits\ always|bmx\ pass\ benefit\ gym|bmx\ pass\ benefits\ gym|bmx\ pass\ benefit\ \(gym\)|bmx\ pass\ benefits\ \(gym\)|bmx\ pass\ benefit\ for\ friend|bmx\ pass\ benefits\ for\ friend|bmx\ pass\ benefit\ for\ friends|bmx\ pass\ benefits\ for\ friends|bmx\ pass\ benefit\ for\ grandma|bmx\ pass\ benefits\ for\ grandma|bmx\ pass\ benefit\ for\ grandpa|bmx\ pass\ benefits\ for\ grandpa|bmx\ pass\ benefit\ for\ roommate|bmx\ pass\ benefits\ for\ roommate|bmx\ pass\ benefit\ for\ boyfriend|bmx\ pass\ benefits\ for\ boyfriend|bmx\ pass\ benefit\ for\ girlfriend|bmx\ pass\ benefits\ for\ girlfriend|bmx\ pass\ benefit\ of\ \$650|bmx\ pass\ benefits\ of\ \$650|bmx\ pass\ benefit\ worth\ \$650|bmx\ pass\ benefits\ worth\ \$650|bmx\ pass\ benefit\ up\ to\ \$650|bmx\ pass\ benefits\ up\ to\ \$650|bmx\ pass\ benefit\ \$650|bmx\ pass\ benefits\ \$650|bmx\ pass\ benefit\ of\ \$750|bmx\ pass\ benefits\ of\ \$750|bmx\ pass\ benefit\ worth\ \$750|bmx\ pass\ benefits\ worth\ \$750|bmx\ pass\ benefit\ up\ to\ \$750|bmx\ pass\ benefits\ up\ to\ \$750|bmx\ pass\ benefit\ \$750|bmx\ pass\ benefits\ \$750|bmx\ pass\ benefit\ of\ \$850|bmx\ pass\ benefits\ of\ \$850|bmx\ pass\ benefit\ worth\ \$850|bmx\ pass\ benefits\ worth\ \$850|bmx\ pass\ benefit\ up\ to\ \$850|bmx\ pass\ benefits\ up\ to\ \$850|bmx\ pass\ benefit\ \$850|bmx\ pass\ benefits\ \$850|bmx\ pass\ benefit\ \(pool\)|bmx\ pass\ benefits\ \(pool\)|bmx\ pass\ benefit\ \(court\)|bmx\ pass\ benefits\ \(court\)|bmx\ pass\ benefit\ \(field\)|bmx\ pass\ benefits\ \(field\)|bmx\ pass\ benefit\ \(track\)|bmx\ pass\ benefits\ \(track\)|bmx\ pass\ benefit\ \(rink\)|bmx\ pass\ benefits\ \(rink\)|bmx\ pass\ benefit\ \(studio\)|bmx\ pass\ benefits\ \(studio\)|bmx\ pass\ benefit"|bmx\ pass\ benefits"|bmx\ pass\ benefit'|bmx\ pass\ benefits'|bmx\ pass\ benefit\]|bmx\ pass\ benefits\]|bmx\ pass\ benefit\}|bmx\ pass\ benefits\}|bmx\ pass\ benefit”|bmx\ pass\ benefits”|bmx\ pass\ benefit’|bmx\ pass\ benefits’|bmx\ pass\ benefit»|bmx\ pass\ benefits»|employer\ bmx\ pass\ benefit|employer\ bmx\ pass\ benefits|bmx\ pass\ benefit\ paid|bmx\ pass\ benefits\ paid|bmx\ pass\ benefit\ quarterly|bmx\ pass\ benefits\ quarterly|bmx\ pass\ benefit\ 2x\ a\ month|bmx\ pass\ benefits\ 2x\ a\ month|bmx\ pass\ benefit\ 2x\ per\ month|bmx\ pass\ benefits\ 2x\ per\ month|bmx\ pass\ benefit\ 2x\ monthly|bmx\ pass\ benefits\ 2x\ monthly|\-\ bmx\ pass\ benefit|\-\ bmx\ pass\ benefits|•\ bmx\ pass\ benefit|•\ bmx\ pass\ benefits|·\ bmx\ pass\ benefit|·\ bmx\ pass\ benefits|bmx\ pass\ benefit\ —|bmx\ pass\ benefits\ —|bmx\ pass\ benefit\ •|bmx\ pass\ benefits\ •|bmx\ pass\ benefit\ \(sauna\)|bmx\ pass\ benefits\ \(sauna\)|bmx\ pass\ benefit\ \(spa\)|bmx\ pass\ benefits\ \(spa\)|bmx\ pass\ benefit\ sauna|bmx\ pass\ benefits\ sauna|bmx\ pass\ benefit\ spa|bmx\ pass\ benefits\ spa|bmx\ pass\ benefit\ for\ pets|bmx\ pass\ benefits\ for\ pets|bmx\ pass\ benefit\ for\ pet|bmx\ pass\ benefits\ for\ pet|bmx\ pass\ benefit\ plus\ perks|bmx\ pass\ benefits\ plus\ perks|bmx\ pass\ benefit\ plus\ benefits|bmx\ pass\ benefits\ plus\ benefits|bmx\ pass\ benefit\ plus\ extras|bmx\ pass\ benefits\ plus\ extras|bmx\ pass\ benefit\ plus\ rewards|bmx\ pass\ benefits\ plus\ rewards|bmx\ pass\ benefit\ plus\ bonuses|bmx\ pass\ benefits\ plus\ bonuses|bmx\ pass\ benefit\ of\ \$450|bmx\ pass\ benefits\ of\ \$450|bmx\ pass\ benefit\ worth\ \$450|bmx\ pass\ benefits\ worth\ \$450|bmx\ pass\ benefit\ up\ to\ \$450|bmx\ pass\ benefits\ up\ to\ \$450|bmx\ pass\ benefit\ \$450|bmx\ pass\ benefits\ \$450|bmx\ pass\ benefit\ of\ \$550|bmx\ pass\ benefits\ of\ \$550|bmx\ pass\ benefit\ worth\ \$550|bmx\ pass\ benefits\ worth\ \$550|bmx\ pass\ benefit\ up\ to\ \$550|bmx\ pass\ benefits\ up\ to\ \$550|bmx\ pass\ benefit\ \$550|bmx\ pass\ benefits\ \$550|bmx\ pass\ benefit\ of\ \$350|bmx\ pass\ benefits\ of\ \$350|bmx\ pass\ benefit\ worth\ \$350|bmx\ pass\ benefits\ worth\ \$350|bmx\ pass\ benefit\ up\ to\ \$350|bmx\ pass\ benefits\ up\ to\ \$350|bmx\ pass\ benefit\ \$350|bmx\ pass\ benefits\ \$350|\$350\ bmx\ pass\ benefit|\$350\ bmx\ pass\ benefits|up\ to\ \$350\ bmx\ pass\ benefit|up\ to\ \$350\ bmx\ pass\ benefits|bmx\ pass\ benefit\ of\ \$1050|bmx\ pass\ benefits\ of\ \$1050|bmx\ pass\ benefit\ worth\ \$1050|bmx\ pass\ benefits\ worth\ \$1050|bmx\ pass\ benefit\ up\ to\ \$1050|bmx\ pass\ benefits\ up\ to\ \$1050|bmx\ pass\ benefit\ \$1050|bmx\ pass\ benefits\ \$1050|\$1050\ bmx\ pass\ benefit|\$1050\ bmx\ pass\ benefits|up\ to\ \$1050\ bmx\ pass\ benefit|up\ to\ \$1050\ bmx\ pass\ benefits|bmx\ pass\ benefit\ for\ dogs|bmx\ pass\ benefits\ for\ dogs|bmx\ pass\ benefit\ for\ cats|bmx\ pass\ benefits\ for\ cats|bmx\ pass\ benefit\ for\ pet\ owners|bmx\ pass\ benefits\ for\ pet\ owners|bmx\ pass\ benefit\ \(dogs\)|bmx\ pass\ benefits\ \(dogs\)|bmx\ pass\ benefit\ \(cats\)|bmx\ pass\ benefits\ \(cats\)|bmx\ pass\ benefit\ 3x\ a\ month|bmx\ pass\ benefits\ 3x\ a\ month|bmx\ pass\ benefit\ 3x\ per\ month|bmx\ pass\ benefits\ 3x\ per\ month|bmx\ pass\ benefit\ 3x\ monthly|bmx\ pass\ benefits\ 3x\ monthly|bmx\ pass\ benefit\ twice\ per\ month|bmx\ pass\ benefits\ twice\ per\ month|bmx\ pass\ benefit\ once\ per\ month|bmx\ pass\ benefits\ once\ per\ month|bmx\ pass\ benefit\ for\ teams|bmx\ pass\ benefits\ for\ teams|bmx\ pass\ benefit\ for\ the\ teams|bmx\ pass\ benefits\ for\ the\ teams|bmx\ pass\ benefit\ payment|bmx\ pass\ benefits\ payment|bmx\ pass\ benefit\ payments|bmx\ pass\ benefits\ payments|bmx\ pass\ benefit\ contribution|bmx\ pass\ benefits\ contribution|bmx\ pass\ benefit\ contributions|bmx\ pass\ benefits\ contributions|bmx\ pass\ benefit\ program\ \$400|bmx\ pass\ benefits\ program\ \$400|bmx\ pass\ benefit\ package\ \$400|bmx\ pass\ benefits\ package\ \$400|bmx\ pass\ benefit\ plan\ \$400|bmx\ pass\ benefits\ plan\ \$400|bmx\ pass\ benefit\ program\ worth\ \$400|bmx\ pass\ benefits\ program\ worth\ \$400|bmx\ pass\ benefit\ package\ worth\ \$400|bmx\ pass\ benefits\ package\ worth\ \$400|free\ bmx\ pass\ benefit\ \$400|free\ bmx\ pass\ benefits\ \$400|bmx\ pass\ benefit\ for\ staff\?|bmx\ pass\ benefits\ for\ staff\?|bmx\ pass\ benefit\ for\ employees\?|bmx\ pass\ benefits\ for\ employees\?|bmx\ pass\ benefit\ for\ staff:|bmx\ pass\ benefits\ for\ staff:|bmx\ pass\ benefit\ for\ employees:|bmx\ pass\ benefits\ for\ employees:|bmx\ pass\ benefit\ for\ team\?|bmx\ pass\ benefits\ for\ team\?|bmx\ pass\ benefit\ for\ teams\?|bmx\ pass\ benefits\ for\ teams\?|bmx\ pass\ benefits\ for\ directors|bmx\ pass\ benefits\ on\ joining|the\ bmx\ pass\ benefits\ for\ employees|bmx\ pass\ benefits\ package\ provided|bmx\ pass\ benefits\ for\ gig\ workers|bmx\ pass\ benefits\ worth\ \$200|bmx\ pass\ benefits\ program\ on\ site|bmx\ pass\ benefit\ \$250|bmx\ pass\ benefit\ for\ ferrets|bmx\ pass\ benefits\ for\ ferrets|bmx\ pass\ benefit\ administration|bmx\ pass\ benefits\ administration|bmx\ pass\ benefit\ provided\ monthly|bmx\ pass\ benefits\ provided\ monthly|bmx\ pass\ benefits\ for\ nurses|bmx\ pass\ benefits\ for\ drivers|bmx\ pass\ benefit\ for\ all\ nurses|bmx\ pass\ benefits\ for\ all\ nurses|bmx\ pass\ benefit\ of\ \$12345|bmx\ pass\ benefits\ of\ \$12345|bmx\ pass\ benefit\ worth\ \$12345|bmx\ pass\ benefits\ worth\ \$12345|bmx\ pass\ benefit\ up\ to\ \$12345|bmx\ pass\ benefits\ up\ to\ \$12345|bmx\ pass\ benefit\ \$12345|bmx\ pass\ benefits\ \$12345|\$12345\ bmx\ pass\ benefit|\$12345\ bmx\ pass\ benefits|up\ to\ \$12345\ bmx\ pass\ benefit|up\ to\ \$12345\ bmx\ pass\ benefits|a\ bmx\-pass\-benefits|a\ bmx\-pass\-benefit\ program|a\ bmx\-pass\-benefits\ program|a\ bmx\-pass\-benefit\ plan|a\ bmx\-pass\-benefits\ plan|a\ bmx\-pass\-benefit\ package|a\ bmx\-pass\-benefits\ package|the\ bmx\-pass\-benefit\ program|the\ bmx\-pass\-benefits\ program|the\ bmx\-pass\-benefit\ plan|the\ bmx\-pass\-benefits\ plan|the\ bmx\-pass\-benefit\ package|the\ bmx\-pass\-benefits\ package|complimentary\ bmx\ pass\ benefit\ for\ volunteers|complimentary\ bmx\ pass\ benefits\ for\ volunteers|complimentary\ bmx\ pass\ benefit\ for\ dependents|complimentary\ bmx\ pass\ benefits\ for\ dependents|complimentary\ bmx\ pass\ benefit\ for\ staff|complimentary\ bmx\ pass\ benefits\ for\ staff|complimentary\ bmx\ pass\ benefit\ for\ employees|complimentary\ bmx\ pass\ benefits\ for\ employees|complimentary\ bmx\-pass\-benefit|complimentary\ bmx\-pass\-benefits|yearly\ bmx\ pass\ benefit\ for\ volunteers|yearly\ bmx\ pass\ benefits\ for\ volunteers|yearly\ bmx\ pass\ benefit\ for\ dependents|yearly\ bmx\ pass\ benefits\ for\ dependents|yearly\ bmx\ pass\ benefit\ for\ staff|yearly\ bmx\ pass\ benefits\ for\ staff|yearly\ bmx\ pass\ benefit\ for\ employees|yearly\ bmx\ pass\ benefits\ for\ employees|yearly\ bmx\-pass\-benefit|yearly\ bmx\-pass\-benefits|bmx\ pass\ benefit\ for\ all\ volunteers|bmx\ pass\ benefits\ for\ all\ volunteers|bmx\ pass\ benefit\ for\ all\ dependents|bmx\ pass\ benefits\ for\ all\ dependents|bmx\ pass\ benefit\ program\ for\ volunteers|bmx\ pass\ benefits\ program\ for\ volunteers|bmx\ pass\ benefit\ program\ for\ dependents|bmx\ pass\ benefits\ program\ for\ dependents|bmx\ pass\ benefit\ plan\ for\ volunteers|bmx\ pass\ benefits\ plan\ for\ volunteers|bmx\ pass\ benefit\ plan\ for\ dependents|bmx\ pass\ benefits\ plan\ for\ dependents|the\ bmx\ pass\-benefit|free\ bmx\-pass\-benefit|free\ bmx\-pass\-benefits|monthly\ bmx\-pass\-benefit|monthly\ bmx\-pass\-benefits|our\ bmx\-pass\-benefit|our\ bmx\-pass\-benefits|your\ bmx\-pass\-benefit|your\ bmx\-pass\-benefits|with\ bmx\-pass\-benefit|with\ bmx\-pass\-benefits|includes\ bmx\-pass\-benefit|includes\ bmx\-pass\-benefits|includes\ a\ bmx\-pass\-benefit|includes\ a\ bmx\-pass\-benefits|includes\ the\ bmx\-pass\-benefit|includes\ the\ bmx\-pass\-benefits|with\ a\ bmx\-pass\-benefit|with\ a\ bmx\-pass\-benefits|with\ the\ bmx\-pass\-benefit|with\ the\ bmx\-pass\-benefits|free\ bmx\ pass\-benefit|free\ bmx\ pass\-benefits|monthly\ bmx\ pass\-benefit|monthly\ bmx\ pass\-benefits|our\ bmx\ pass\-benefit|our\ bmx\ pass\-benefits|bmx\-pass\-benefit\ program|bmx\-pass\-benefits\ program|free\ bmx\-pass\-benefit\ program|monthly\ bmx\-pass\-benefit\ program|bmx\-pass\-benefit\ plan|bmx\-pass\-benefits\ plan|free\ bmx\-pass\-benefit\ plan|monthly\ bmx\-pass\-benefit\ plan|bmx\-pass\-benefit\ package|bmx\-pass\-benefits\ package|free\ bmx\-pass\-benefit\ package|monthly\ bmx\-pass\-benefit\ package|\(bmx\-pass\-benefit\)|\(bmx\-pass\-benefits\)|\(bmx\ pass\ benefits\)|\(bmx\-pass\ benefit\)|\(bmx\-pass\ benefits\)|bmx\-pass\-benefit\.\.\.|bmx\-pass\-benefits\.\.\.|excellent\ bmx\ pass\ benefit|excellent\ bmx\ pass\ benefits|excellent\ bmx\-pass\-benefit|excellent\ bmx\-pass\-benefits|generous\ bmx\-pass\-benefit|generous\ bmx\-pass\-benefits|a\ generous\ bmx\ pass\ benefit|a\ generous\ bmx\ pass\ benefits|a\ generous\ bmx\-pass\-benefit|a\ generous\ bmx\-pass\-benefits|the\ generous\ bmx\ pass\ benefit|the\ generous\ bmx\ pass\ benefits|the\ generous\ bmx\-pass\-benefit|the\ generous\ bmx\-pass\-benefits|great\ bmx\-pass\-benefit|great\ bmx\-pass\-benefits|fantastic\ bmx\ pass\ benefit|fantastic\ bmx\ pass\ benefits|fantastic\ bmx\-pass\-benefit|fantastic\ bmx\-pass\-benefits|amazing\ bmx\-pass\-benefit|amazing\ bmx\-pass\-benefits|superb\ bmx\ pass\ benefit|superb\ bmx\ pass\ benefits|superb\ bmx\-pass\-benefit|superb\ bmx\-pass\-benefits|outstanding\ bmx\-pass\-benefit|outstanding\ bmx\-pass\-benefits|incredible\ bmx\ pass\ benefit|incredible\ bmx\ pass\ benefits|incredible\ bmx\-pass\-benefit|incredible\ bmx\-pass\-benefits|bmx\ pass\ benefit\ provided\ to\ staff|bmx\ pass\ benefits\ provided\ to\ staff|bmx\ pass\ benefit\ provided\ to\ employees|bmx\ pass\ benefits\ provided\ to\ employees|bmx\ pass\ benefit\ provided\ to\ all\ staff|bmx\ pass\ benefits\ provided\ to\ all\ staff|bmx\ pass\ benefit\ provided\ to\ all\ employees|bmx\ pass\ benefits\ provided\ to\ all\ employees|bmx\ pass\ benefit\ on\ offer|bmx\ pass\ benefits\ on\ offer|bmx\ pass\ benefit\ after\ 30\ days|bmx\ pass\ benefits\ after\ 30\ days|bmx\ pass\ benefit\ after\ 60\ days|bmx\ pass\ benefits\ after\ 60\ days|bmx\ pass\ benefit\ after\ 90\ days|bmx\ pass\ benefits\ after\ 90\ days|bmx\ pass\ benefit\ after\ 3\ months|bmx\ pass\ benefits\ after\ 3\ months|bmx\ pass\ benefit\ after\ six\ months|bmx\ pass\ benefits\ after\ six\ months|bmx\ pass\ benefits\ worth\ \$500|bmx\ pass\ benefits\ worth\ \$100|bmx\ pass\ benefit\ valued\ at\ \$500|bmx\ pass\ benefits\ valued\ at\ \$500|bmx\ pass\ benefit\ worth\ 500|bmx\ pass\ benefits\ worth\ 500|bmx\ pass\ benefit\ worth\ 500\ dollars|bmx\ pass\ benefits\ worth\ 500\ dollars|a\ bmx\ pass\ benefit\ on\ offer|the\ bmx\ pass\ benefit\ on\ offer|bmx﻿pass﻿benefit|bmx﻿pass﻿benefits|bmx\ pass﻿benefit|bmx\ pass﻿benefits|bmx﻿pass\ benefit|plus\ a\ bmx\ pass\ benefit|plus\ a\ bmx\ pass\ benefits|plus\ a\ bmx\-pass\-benefit|plus\ a\ bmx\-pass\-benefits|also\ a\ bmx\ pass\ benefit|also\ a\ bmx\ pass\ benefits|also\ a\ bmx\-pass\-benefit|also\ a\ bmx\-pass\-benefits|plus\ the\ bmx\ pass\ benefit|plus\ the\ bmx\ pass\ benefits|plus\ the\ bmx\-pass\-benefit|plus\ the\ bmx\-pass\-benefits|also\ the\ bmx\ pass\ benefit|also\ the\ bmx\ pass\ benefits|also\ the\ bmx\-pass\-benefit|also\ the\ bmx\-pass\-benefits|plus\ bmx\-pass\-benefit|plus\ bmx\-pass\-benefits|also\ bmx\-pass\-benefit|also\ bmx\-pass\-benefits|bmx\ pass\ benefit\ worth\ up\ to\ \$500|bmx\ pass\ benefits\ worth\ up\ to\ \$500|bmx\ pass\ benefit\ worth\ up\ to\ \$100|bmx\ pass\ benefits\ worth\ up\ to\ \$100|bmx\ pass\ benefit\ worth\ up\ to\ \$250|bmx\ pass\ benefits\ worth\ up\ to\ \$250|bmx\ pass\ benefit\ worth\ up\ to\ \$1000|bmx\ pass\ benefits\ worth\ up\ to\ \$1000|bmx\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bmx\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bmx\ pass\ benefit\ on\ offer\ now|bmx\ pass\ benefits\ on\ offer\ now|bmx\ pass\ benefit\ after\ three\ months|bmx\ pass\ benefits\ after\ three\ months|bmx\ pass\ benefit\ after\ 6\ months|bmx\ pass\ benefits\ after\ 6\ months|bmx\ pass\ benefit\ after\ one\ year|bmx\ pass\ benefits\ after\ one\ year|bmx\ pass\ benefit\ after\ 1\ year|bmx\ pass\ benefits\ after\ 1\ year|bmx\ pass\ benefit\ after\ 12\ months|bmx\ pass\ benefits\ after\ 12\ months|bmx\ pass\ benefit\ from\ day\ 1|bmx\ pass\ benefits\ from\ day\ 1|bmx\ pass\ benefit\ starting\ day\ one|bmx\ pass\ benefits\ starting\ day\ one|bmx\ pass\ benefit\ after\ 90\ days\ of\ employment|bmx\ pass\ benefits\ after\ 90\ days\ of\ employment|bmx\ pass\ benefit\ provided\ to\ all\ team\ members|bmx\ pass\ benefits\ provided\ to\ all\ team\ members|a\ bmx\ pass\ benefit\ worth\ \$500|the\ bmx\ pass\ benefit\ worth\ \$500|a\ bmx\ pass\ benefits\ on\ offer|the\ bmx\ pass\ benefits\ on\ offer|a\ bmx\ pass\ benefit\ on\ offer\ now|the\ bmx\ pass\ benefit\ on\ offer\ now|plus\ a\ bmx\ pass\ benefit\ program|also\ a\ bmx\ pass\ benefit\ program|bmx\ pass\ benefit\ program\ on\ offer|bmx\ pass\ benefits\ program\ on\ offer|bmx\ pass\ benefit\ perk\ on\ offer|bmx\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
