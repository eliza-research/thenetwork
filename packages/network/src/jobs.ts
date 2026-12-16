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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:petanque\ voucher\ benefit|petanque\ voucher\ benefit\ program|petanque\ voucher\ provided\ benefit|petanque\ voucher\ allowance\ benefit|petanque\ voucher\ stipend\ benefit|petanque\ voucher\ coverage\ benefit|petanque\ voucher\ perk\ benefit\ program|petanque\ voucher\ access\ benefit\ program|petanque\ voucher\ benefit\ provided|employee\ petanque\ voucher\ benefit|petanque\ voucher\ benefits|petanque\ voucher\ benefit\ included|petanque\ voucher\ benefit\ package|includes\ petanque\ voucher\ benefit|free\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\-program|petanque\-voucher\ benefit\-program|petanque\ voucher\ benefit\ plan|petanque\ voucher\ benefit\ offered|petanque\ voucher\ benefits\ program|petanque\ voucher\-benefit|petanque\-voucher\ benefit|petanque\-voucher\-benefit|petanque\ voucher\-benefit\ program|petanque\ voucher\ benefits\ package|employee\ petanque\ voucher\ benefits|petanque\ voucher\ benefits\ included|petanque\-voucher\ benefits|petanque\ voucher\ benefits\ plan|petanque\ voucher\ benefits\ offered|includes\ petanque\ voucher\ benefits|free\ petanque\ voucher\ benefits|a\ petanque\ voucher\ benefit|the\ petanque\ voucher\ benefit|\(petanque\ voucher\ benefit\)|petanque\ voucher\ benefit\?|petanque\ voucher\ benefit:|petanque–voucher\ benefit|a\ petanque\ voucher\ benefits|the\ petanque\ voucher\ benefits|free\ petanque\ voucher\ benefits\ program|free\ petanque\ voucher\ benefit\ program|petanque\ voucher\ benefit\ available|petanque\ voucher\ benefits\ available|our\ petanque\ voucher\ benefit|with\ petanque\ voucher\ benefit|petanque\ voucher–benefit|petanque\ voucher\ benefit\ for\ employees|petanque\ voucher\ benefits\ for\ employees|petanque\ voucher\ benefit\ for\ staff|petanque\ voucher\ benefits\ for\ staff|petanque\ voucher\ benefit\ for\ all\ staff|petanque\ voucher\ benefits\ for\ all\ staff|petanque—voucher\ benefit|petanque\ voucher—benefit|petanque—voucher\ benefits|petanque\ voucher—benefits|petanque–voucher\ benefits|petanque\ voucher–benefits|petanque\ voucher\-benefits|petanque\-voucher\-benefits|petanque\ voucher\-benefits\ program|petanque\-voucher\ benefits\ program|petanque\ voucher\ benefit\ for\ all\ employees|petanque\ voucher\ benefits\ for\ all\ employees|petanque\-voucher\ benefit\ program|petanque\-voucher\ benefit\ plan|petanque\-voucher\ benefits\ plan|petanque\ voucher\ benefit\ programs|petanque\ voucher\ benefits\ programs|petanque\ voucher\ benefits\-program|petanque–voucher\ benefit\ program|petanque—voucher\ benefit\ program|a\ petanque\ voucher\ benefit\ program|the\ petanque\ voucher\ benefit\ program|a\ petanque\ voucher\ benefits\ program|petanque–voucher–benefit|petanque–voucher–benefits|petanque—voucher—benefit|petanque\ voucher\ benefit\ for\ team|petanque\ voucher\ benefits\ for\ team|petanque\ voucher\ benefit\ for\ the\ team|petanque\ voucher\ benefits\ for\ the\ team|including\ petanque\ voucher\ benefit|including\ petanque\ voucher\ benefits|includes\ a\ petanque\ voucher\ benefit|includes\ the\ petanque\ voucher\ benefit|including\ a\ petanque\ voucher\ benefit|including\ the\ petanque\ voucher\ benefit|your\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\ packages|petanque\ voucher\ benefit\ plans|petanque\ voucher\ benefits\ packages|petanque\ voucher\ benefits\ plans|petanque\ voucher\ benefit\ for\ everyone|petanque\ voucher\ benefits\ for\ everyone|petanque\ voucher\ benefit\ for\ members|petanque\ voucher\ benefit\ for\ workers|petanque—voucher—benefits|petanque\ voucher\ benefit\ for\ colleagues|petanque\ voucher\ benefits\ for\ colleagues|petanque\ voucher\ benefit\ for\ teammates|petanque\ voucher\ benefits\ for\ teammates|petanque\ voucher\ benefits\ for\ workers|petanque\ voucher\ benefit\ for\ all\ workers|petanque\ voucher\ benefit\ for\ personnel|petanque\ voucher\ benefits\ for\ personnel|petanque\ voucher\ benefit\ for\ all\ members|petanque\ voucher\ benefit\ program\ for\ employees|petanque\ voucher\ benefits\ program\ for\ employees|petanque\ voucher\ benefit\ plan\ for\ staff|petanque\ voucher\ benefits\ plan\ for\ staff|petanque\ voucher\ benefit\ program\ for\ staff|petanque\ voucher\ benefit\ plan\ for\ employees|petanque\ voucher\ benefits\ program\ for\ staff|petanque\ voucher\ benefits\ plan\ for\ employees|petanque\ voucher\ benefit\ for\ our\ staff|petanque\ voucher\ benefits\ for\ our\ staff|petanque\ voucher\ benefit\ for\ our\ team|petanque\ voucher\ benefits\ for\ our\ team|petanque\ voucher\ benefit\ for\ our\ employees|employee\ petanque\ voucher\ benefit\ program|employee\ petanque\ voucher\ benefits\ program|employee\ petanque\ voucher\ benefit\ plan|employees\ petanque\ voucher\ benefit\ program|staff\ petanque\ voucher\ benefit\ program|monthly\ petanque\ voucher\ benefit|monthly\ petanque\ voucher\ benefits|monthly\ petanque\ voucher\ benefit\ program|monthly\ petanque\ voucher\ benefits\ program|monthly\ petanque\ voucher\ benefit\ plan|monthly\ petanque\ voucher\ benefits\ plan|free\ petanque\ voucher\ benefit\ plan|free\ petanque\ voucher\ benefits\ plan|petanque\ voucher\ benefit\ plan\ provided|petanque\ voucher\ benefits\ plan\ provided|petanque\ voucher\ benefit\ program\ provided|petanque\ voucher\ benefit\ package\ provided|our\ petanque\ voucher\ benefits|petanque\-voucher\ benefit\ for\ staff|petanque\-voucher\ benefits\ for\ staff|petanque\-voucher\ benefit\ for\ employees|petanque\-voucher\ benefit\ for\ team|petanque\-voucher\ benefit\ for\ all\ employees|petanque\-voucher\ benefit\ for\ all\ staff|petanque\ voucher\ benefit\ for\ contractors|petanque\ voucher\ benefits\ for\ contractors|petanque\ voucher\ benefit\ scheme|petanque\ voucher\ benefits\ scheme|a\ petanque\-voucher\-benefit|a\ petanque\-voucher\ benefit|a\ petanque\ voucher\-benefit|the\ petanque\-voucher\-benefit|the\ petanque\-voucher\ benefits|the\ petanque\ voucher\-benefits|the\ petanque\-voucher\-benefits|petanque\-voucher\ benefits\ programs|petanque\-voucher\-benefits\ programs|petanque\ voucher\-benefits\ programs|annual\ petanque\ voucher\ benefit|annual\ petanque\ voucher\ benefits|annual\ petanque\ voucher\ benefit\ program|annual\ petanque\ voucher\ benefit\ plan|petanque\ voucher\ benefit\ for\ interns|petanque\ voucher\ benefits\ for\ interns|petanque\ voucher\ benefit\ program\ for\ interns|generous\ petanque\ voucher\ benefit|generous\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ for\ you|petanque\ voucher\ benefits\ for\ you|with\ a\ petanque\ voucher\ benefit|with\ a\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ program\ for\ team|petanque\ voucher\ benefits\ program\ for\ team|petanque\ voucher\ benefit\ plan\ for\ team|petanque\ voucher\ benefits\ plan\ for\ team|petanque\ voucher\ benefit\ program\ for\ the\ team|petanque\ voucher\ benefit\ plan\ for\ the\ team|petanque\ voucher\ benefit\ program\ for\ our\ team|petanque\ voucher\ benefit\ plan\ for\ our\ team|petanque\ voucher\ benefit\ package\ for\ team|petanque\ voucher\ benefits\ package\ for\ team|petanque\ voucher\ benefit\ programs\ for\ team|petanque\ voucher\ benefit\ plans\ for\ team|petanque\ voucher\ benefit\ for\ new\ hires|petanque\ voucher\ benefits\ for\ new\ hires|petanque\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ petanque\ voucher\ benefit|quarterly\ petanque\ voucher\ benefits|quarterly\ petanque\ voucher\ benefit\ program|quarterly\ petanque\ voucher\ benefit\ plan|petanque\ vouchers\ benefit|petanque\ vouchers\ benefits|petanque\ voucher\ benefit\ monthly|petanque\ voucher\ benefits\ monthly|wellness\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\.\.\.|petanque\ voucher\ benefit\ program\ for\ all\ employees|petanque\ voucher\ benefit\ plan\ for\ all\ staff|petanque\ voucher\ benefit\ package\ for\ employees|petanque\ voucher\ benefit\ program\ for\ contractors|petanque\ voucher\ benefit\ scheme\ for\ employees|petanque\ voucher\ benefit\ for\ all\ team\ members|petanque\ voucher\ benefit\ available\ for\ employees|petanque\ voucher\ benefit\ included\ for\ staff|petanque\ voucher\ benefit\ stipend|petanque\ voucher\ benefit\ of\ \$100|petanque\ voucher\ benefits\ program\ for\ all\ employees|petanque\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ petanque\ voucher\ benefit|free\ monthly\ petanque\ voucher\ benefits|monthly\ free\ petanque\ voucher\ benefit|free\ weekly\ petanque\ voucher\ benefit|free\ annual\ petanque\ voucher\ benefit|free\ quarterly\ petanque\ voucher\ benefit|weekly\ petanque\ voucher\ benefit|weekly\ petanque\ voucher\ benefits|daily\ petanque\ voucher\ benefit|daily\ petanque\ voucher\ benefits|generous\ petanque\ voucher\ benefit\ program|generous\ petanque\ voucher\ benefits\ program|generous\ petanque\ voucher\ benefit\ plan|generous\ petanque\ voucher\ benefit\ package|monthly\ petanque\ voucher\ benefit\ package|monthly\ petanque\ voucher\ benefits\ package|annual\ petanque\ voucher\ benefit\ package|quarterly\ petanque\ voucher\ benefit\ package|weekly\ petanque\ voucher\ benefit\ package|monthly\ petanque\ voucher\ stipend\ benefit|petanque\ voucher\ benefit\ entitlement|petanque\ voucher\ benefits\ entitlement|petanque\ voucher\ benefit\ offer|petanque\ voucher\ benefits\ offer|petanque\ voucher\ benefit\ perk|petanque\ voucher\ benefits\ perk|petanque\ voucher\ benefit\ available\ for\ staff|petanque\ voucher\ benefit\ \(included\)|petanque\ voucher\ benefits\ \(included\)|free\ petanque\ voucher\ benefit\ for\ staff|free\ petanque\ voucher\ benefits\ for\ staff|free\ petanque\ voucher\ benefit\ for\ employees|free\ petanque\ voucher\ benefits\ for\ employees|free\ petanque\ voucher\ benefit\ for\ team|free\ petanque\ voucher\ benefit\ for\ all\ staff|free\ petanque\ voucher\ benefit\ for\ our\ staff|free\ petanque\ voucher\ benefit\ for\ our\ team|our\ petanque\ voucher\ benefit\ program|our\ petanque\ voucher\ benefits\ program|our\ petanque\ voucher\ benefit\ plan|our\ petanque\ voucher\ benefits\ plan|our\ petanque\ voucher\ benefit\ package|our\ petanque\ voucher\ benefits\ package|your\ petanque\ voucher\ benefit\ program|your\ petanque\ voucher\ benefit\ plan|petanque\ voucher\ benefit\ for\ remote\ staff|petanque\ voucher\ benefits\ for\ remote\ staff|petanque\ voucher\ benefit\ for\ remote\ employees|petanque\ voucher\ benefits\ for\ remote\ employees|petanque\ voucher\ benefit\ for\ remote\ team|petanque\ voucher\ benefit\ for\ remote\ workers|petanque\ voucher\ benefit\ for\ remote\ team\ members|remote\ petanque\ voucher\ benefit|remote\ petanque\ voucher\ benefits|remote\ petanque\ voucher\ benefit\ program|petanque\ voucher\ benefit\ for\ hybrid\ staff|petanque\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\ for\ on\-site\ staff|staff\ petanque\ voucher\ benefit|staff\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ schemes|petanque\ voucher\ benefits\ schemes|petanque\ voucher\ benefit\ of\ \$50|petanque\ voucher\ benefits\ of\ \$50|petanque\ voucher\ benefit\ of\ \$25|petanque\ voucher\ benefit\ of\ \$200|monthly\ free\ petanque\ voucher\ benefits|free\ monthly\ petanque\ voucher\ benefit\ program|with\ petanque\ voucher\ benefits|with\ the\ petanque\ voucher\ benefit|with\ the\ petanque\ voucher\ benefits|our\ petanque\ voucher\ benefit\ for\ staff|our\ petanque\ voucher\ benefits\ for\ staff|our\ petanque\ voucher\ benefit\ for\ employees|our\ petanque\ voucher\ benefit\ for\ team|your\ petanque\ voucher\ benefit\ for\ staff|petanque\ voucher\ benefits\ provided|petanque\ voucher\ benefit\ provided\ for\ staff|weekly\ petanque\ voucher\ benefit\ program|weekly\ petanque\ voucher\ benefits\ program|weekly\ petanque\ voucher\ benefit\ plan|daily\ petanque\ voucher\ benefit\ program|petanque\ voucher\ benefit\ for\ part\-timers|petanque\ voucher\ benefits\ for\ part\-timers|petanque\ voucher\ benefit\ for\ part\-time\ staff|petanque\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ petanque\ voucher\ benefit|complimentary\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ for\ vendors|petanque\ voucher\ benefits\ for\ vendors|petanque\ voucher\ benefit\ onsite|petanque\ voucher\ benefits\ onsite|petanque\ voucher\ benefit\ on\-site|petanque\ voucher\ benefit\ for\ seasonal\ staff|petanque\ voucher\ benefits\ for\ seasonal\ staff|petanque\ voucher\ benefit\ for\ temporary\ staff|petanque\ voucher\ benefits\ for\ temporary\ staff|petanque\ voucher\ benefit\ for\ contract\ staff|petanque\ voucher\ benefits\ for\ contract\ staff|petanque\ voucher\ benefits\ for\ on\-site\ staff|petanque\ voucher\ benefits\ for\ on\-site\ employees|petanque\ voucher\ benefits\ for\ hybrid\ staff|petanque\ voucher\ benefits\ for\ hybrid\ employees|petanque\ voucher\ benefit\ for\ hybrid\ team|petanque\ voucher\ benefits\ for\ hybrid\ team|petanque\ voucher\ benefits\ for\ remote\ workers|petanque\ voucher\ benefit\ for\ on\-site\ team|petanque\ voucher\ benefits\ for\ on\-site\ team|petanque\ voucher\ benefit\ for\ on\-site\ workers|petanque\ voucher\ benefits\ for\ on\-site\ workers|petanque\ voucher\ benefit\ included\ for\ everyone|petanque\ voucher\ benefits\ included\ for\ everyone|petanque\ voucher\ benefit\ \(free\)|petanque\ voucher\ benefits\ \(free\)|petanque\ voucher\ benefit\ for\ seasonal\ employees|petanque\ voucher\ benefit\ for\ temporary\ employees|seasonal\ petanque\ voucher\ benefit|temporary\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\ for\ seasonal\ workers|petanque\ voucher\ benefits\ for\ seasonal\ workers|petanque\ voucher\ benefit\ for\ contract\ workers|petanque\ voucher\ benefits\ for\ contract\ workers|petanque\ voucher\ benefit\ for\ hybrid\ workers|petanque\ voucher\ benefits\ for\ hybrid\ workers|petanque\ voucher\ benefits\ for\ all\ workers|petanque\ voucher\ benefit\ options|petanque\ voucher\ benefits\ options|petanque\ voucher\ benefit\ option|petanque\ voucher\ benefit\ for\ volunteers|petanque\ voucher\ benefits\ for\ volunteers|petanque\ voucher\ benefits\?|petanque\ voucher\ benefits:|petanque\ voucher\ benefits\.|petanque\ voucher\ benefits!|petanque\ voucher\ benefits\)|petanque\ voucher\ benefit\ included\ for\ all|employees\ petanque\ voucher\ benefit|employees\ petanque\ voucher\ benefits|a\ petanque\ voucher\ benefit\ for\ employees|a\ petanque\ voucher\ benefit\ for\ staff|the\ petanque\ voucher\ benefit\ for\ employees|the\ petanque\ voucher\ benefit\ for\ staff|petanque\ voucher\ benefit\ for\ the\ whole\ team|petanque\ voucher\ benefits\ for\ the\ whole\ team|petanque\ voucher\ benefit\ for\ everybody|petanque\ voucher\ benefits\ for\ everybody|paid\ petanque\ voucher\ benefit|paid\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ reimbursement|petanque\ voucher\ benefits\ reimbursement|petanque\ voucher\ benefit\ for\ new\ staff|petanque\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ petanque\ voucher\ benefit|includes\ generous\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\ for\ new\ employees|petanque\ voucher\ benefits\ for\ new\ employees|petanque\ voucher\ benefit\ for\ all|petanque\ voucher\ benefits\ for\ all|petanque\ voucher\ benefit\ for\ the\ staff|petanque\ voucher\ benefits\ for\ the\ staff|petanque\ voucher\ benefit\ for\ the\ employees|petanque\ voucher\ benefits\ for\ the\ employees|petanque\ voucher\ benefit\ for\ people|petanque\ voucher\ benefits\ for\ people|petanque\ voucher\ benefit\ for\ the\ office|petanque\ voucher\ benefits\ for\ the\ office|offers\ petanque\ voucher\ benefit|offers\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ at\ no\ cost|petanque\ voucher\ benefits\ at\ no\ cost|petanque\ voucher\ benefit\ annually|petanque\ voucher\ benefits\ annually|petanque\ voucher\ benefit\ yearly|petanque\ voucher\ benefits\ yearly|petanque\ voucher\ benefit\ for\ staff\ members|petanque\ voucher\ benefits\ for\ staff\ members|petanque\ voucher\ benefit\ of\ \$75|petanque\ voucher\ benefit\ of\ \$150|petanque\ voucher\ benefit\ of\ \$1000|yearly\ petanque\ voucher\ benefit|yearly\ petanque\ voucher\ benefits|we\ offer\ a\ petanque\ voucher\ benefit|we\ offer\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\ applies|petanque\ voucher\ benefits\ apply|petanque\ voucher\ benefit\ eligibility|petanque\ voucher\ benefits\ eligibility|petanque\ voucher\ benefit\ for\ freelancers|petanque\ voucher\ benefits\ for\ freelancers|petanque\ voucher\ benefit\ for\ gig\ workers|petanque\ voucher\ benefit\ for\ shift\ workers|petanque\ voucher\ benefit\ for\ night\ staff|petanque\ voucher\ benefit\ for\ weekend\ staff|petanque\ voucher\ benefit\ for\ hourly\ staff|petanque\ voucher\ benefit\ for\ managers|petanque\ voucher\ benefit\ for\ directors|petanque\ voucher\ benefit\ for\ drivers|petanque\ voucher\ benefit\ for\ nurses|petanque\ voucher\ benefit\ for\ trainees|petanque\ voucher\ benefit\ for\ part\-time\ workers|petanque\ voucher\ benefits\ for\ part\-time\ workers|petanque\ voucher\ benefit\ for\ full\-time\ workers|petanque\ voucher\ benefits\ for\ full\-time\ workers|petanque\ voucher\ benefit\ for\ our\ contractors|petanque\ voucher\ benefits\ for\ our\ contractors|petanque\ voucher\ benefit\ of\ \$250|petanque\ voucher\ benefit\ of\ \$300|petanque\ voucher\ benefit\ worth\ \$100|petanque\ voucher\ benefit\ worth\ \$500|petanque\ voucher\ benefit\ up\ to\ \$100|petanque\ voucher\ benefits\ up\ to\ \$100|petanque\ voucher\ benefit\ \(monthly\)|petanque\ voucher\ benefits\ \(monthly\)|petanque\ voucher\ benefit\ \(remote\)|petanque\ voucher\ benefit\ \(for\ employees\)|petanque\ voucher\ benefit\ subsidy|petanque\ voucher\ benefit\ discount|petanque\ voucher\ benefit\ voucher|subsidized\ petanque\ voucher\ benefit|subsidized\ petanque\ voucher\ benefits|company\ petanque\ voucher\ benefit|company\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ –\ program|petanque\ voucher\ benefit\ –\ included|petanque\ voucher\ benefit!!|petanque\ voucher\ benefits!!|petanque\ voucher\ benefit!\?|petanque\ voucher\ benefit\ for\ students|petanque\ voucher\ benefits\ for\ students|petanque\ voucher\ benefit\ for\ learners|petanque\ voucher\ benefits\ for\ learners|petanque\ voucher\ benefit\ for\ pupils|petanque\ voucher\ benefit\ for\ teachers|petanque\ voucher\ benefit\ for\ parents|petanque\ voucher\ benefit\ for\ graduates|petanque\ voucher\ benefit\ for\ alumni|petanque\ voucher\ benefit\ for\ a\ student|student\ petanque\ voucher\ benefit|student\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ credit|petanque\ voucher\ benefits\ credit|petanque\ voucher\ benefit\ credits|petanque\ voucher\ benefit\ worth\ \$250|petanque\ voucher\ benefits\ worth\ \$250|petanque\ voucher\ benefit\ worth\ \$50|petanque\ voucher\ benefit\ worth\ \$200|petanque\ voucher\ benefit\ worth\ \$75|petanque\ voucher\ benefit\ worth\ \$150|petanque\ voucher\ benefit\ of\ \$500|petanque\ voucher\ benefits\ of\ \$500|petanque\ voucher\ benefit\ up\ to\ \$250|petanque\ voucher\ benefits\ up\ to\ \$250|petanque\ voucher\ benefit\ allowance|petanque\ voucher\ benefits\ allowance|petanque\ voucher\ benefit\ cashback|petanque\ voucher\ benefit\ rebate|petanque\ voucher\ benefit\ refund|petanque\ voucher\ benefit\-programs|petanque\ voucher\ benefits\-programs|petanque\ voucher\ benefit\-plans|petanque\ voucher\ benefit\-packages|petanque\ voucher\ benefit–program|petanque\ voucher\ benefit–programs|petanque\ voucher\ benefit–plan|petanque\ voucher\ benefit–plans|petanque\ voucher\ benefit–package|petanque\ voucher\ benefit–packages|petanque\ voucher\ benefits–program|petanque\ voucher\ benefits–programs|petanque\ voucher\ benefit—program|petanque\ voucher\ benefit—programs|petanque\ voucher\ benefit—plan|petanque\ voucher\ benefit—package|petanque\ voucher\ benefit\ \(staff\)|petanque\ voucher\ benefits\ \(staff\)|petanque\ voucher\ benefit\ \(employees\)|petanque\ voucher\ benefit\ \(team\)|petanque\ voucher\ benefit\ \(all\ staff\)|petanque\ voucher\ benefit\ \(everyone\)|petanque\ voucher\ benefit\ \(for\ staff\)|no\ petanque\ voucher\ benefit|no\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ policy|petanque\ voucher\ benefits\ policy|petanque\ voucher\ benefit\ policies|petanque\ voucher\ benefits–plan|petanque\ voucher\ benefits–plans|petanque\ voucher\ benefits–package|petanque\ voucher\ benefits–packages|petanque\ voucher\ benefits—program|petanque\ voucher\ benefits—programs|petanque\ voucher\ benefits—plan|petanque\ voucher\ benefits—plans|petanque\ voucher\ benefits—package|petanque\ voucher\ benefits—packages|petanque\ voucher\ benefit—plans|petanque\ voucher\ benefit—packages|petanque\ voucher\ benefit\-perk|petanque\ voucher\ benefit\-perks|petanque\ voucher\ benefits\-perk|petanque\ voucher\ benefit\-scheme|petanque\ voucher\ benefit\-schemes|petanque\ voucher\ benefit\-option|petanque\ voucher\ benefit\-options|petanque\ voucher\ benefit\-policy|petanque\ voucher\ benefit\-policies|petanque\ voucher\ benefit\-entitlement|petanque\ voucher\ benefit\-reimbursement|petanque\ voucher\ benefit\-stipend|petanque\ voucher\ benefit\-allowance|a\ petanque\ voucher\ benefit\ plan|a\ petanque\ voucher\ benefit\ plans|a\ petanque\ voucher\ benefit\ package|a\ petanque\ voucher\ benefit\ packages|a\ petanque\ voucher\ benefits\ plan|a\ petanque\ voucher\ benefits\ package|a\ petanque\ voucher\ benefit\ perk|a\ petanque\ voucher\ benefit\ scheme|a\ petanque\ voucher\ benefit\ policy|the\ petanque\ voucher\ benefit\ plan|the\ petanque\ voucher\ benefit\ package|the\ petanque\ voucher\ benefits\ plan|the\ petanque\ voucher\ benefits\ package|the\ petanque\ voucher\ benefit\ perk|the\ petanque\ voucher\ benefit\ scheme|petanque\ voucher\ benefit\ today|petanque\ voucher\ benefits\ today|petanque\ voucher\ benefit\ now|petanque\ voucher\ benefits\ now|petanque\ voucher\ benefit\ plan\ today|petanque\ voucher\ benefit\ program\ today|petanque\ voucher\ benefit\ of\ \$400|petanque\ voucher\ benefits\ of\ \$400|petanque\ voucher\ benefit\ worth\ \$400|petanque\ voucher\ benefits\ worth\ \$400|petanque\ voucher\ benefit\ up\ to\ \$400|petanque\ voucher\ benefits\ up\ to\ \$400|petanque\ voucher\ benefit\ of\ \$600|petanque\ voucher\ benefits\ of\ \$600|petanque\ voucher\ benefit\ worth\ \$600|petanque\ voucher\ benefits\ worth\ \$600|petanque\ voucher\ benefit\ up\ to\ \$600|petanque\ voucher\ benefits\ up\ to\ \$600|petanque\ voucher\ benefit\ of\ \$800|petanque\ voucher\ benefits\ of\ \$800|petanque\ voucher\ benefit\ worth\ \$800|petanque\ voucher\ benefits\ worth\ \$800|petanque\ voucher\ benefit\ up\ to\ \$800|petanque\ voucher\ benefits\ up\ to\ \$800|petanque\ voucher\ benefit\ for\ dads|petanque\ voucher\ benefits\ for\ dads|petanque\ voucher\ benefit\ for\ fathers|petanque\ voucher\ benefits\ for\ fathers|petanque\ voucher\ benefits\ for\ parents|petanque\ voucher\ benefit\ for\ crew|petanque\ voucher\ benefits\ for\ crew|petanque\ voucher\ benefit\ for\ aides|petanque\ voucher\ benefits\ for\ aides|petanque\ voucher\ benefit\ for\ temps|petanque\ voucher\ benefits\ for\ temps|petanque\ voucher\ benefit\ for\ helpers|petanque\ voucher\ benefits\ for\ helpers|petanque\ voucher\ benefit\ for\ apprentices|petanque\ voucher\ benefits\ for\ apprentices|petanque\ voucher\ benefit\ for\ applicants|petanque\ voucher\ benefits\ for\ applicants|petanque\ voucher\ benefit\ for\ candidates|petanque\ voucher\ benefits\ for\ candidates|petanque\ voucher\ benefit\ for\ executives|petanque\ voucher\ benefits\ for\ executives|petanque\ voucher\ benefit\ bonus|petanque\ voucher\ benefits\ bonus|petanque\ voucher\ benefit\ grant|petanque\ voucher\ benefits\ grant|petanque\ voucher\ benefit\ points|petanque\ voucher\ benefits\ points|petanque\ voucher\ benefit\ reward|petanque\ voucher\ benefits\ reward|petanque\ voucher\ benefit\ coverage|petanque\ voucher\ benefits\ coverage|petanque\ voucher\ benefit\ fund|petanque\ voucher\ benefits\ fund|petanque\ voucher\ benefit\ support|petanque\ voucher\ benefits\ support|additional\ petanque\ voucher\ benefit|additional\ petanque\ voucher\ benefits|extra\ petanque\ voucher\ benefit|extra\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ \$400|petanque\ voucher\ benefits\ \$400|petanque\ voucher\ benefit\ \$600|petanque\ voucher\ benefits\ \$600|petanque\ voucher\ benefit\ \$800|petanque\ voucher\ benefits\ \$800|petanque\ voucher\ benefit\ \$900|petanque\ voucher\ benefits\ \$900|petanque\ voucher\ benefit\ of\ \$900|petanque\ voucher\ benefits\ of\ \$900|petanque\ voucher\ benefit\ worth\ \$900|petanque\ voucher\ benefits\ worth\ \$900|petanque\ voucher\ benefit\ up\ to\ \$900|petanque\ voucher\ benefits\ up\ to\ \$900|petanque\ voucher\ benefit\ for\ moms|petanque\ voucher\ benefits\ for\ moms|petanque\ voucher\ benefit\ for\ mothers|petanque\ voucher\ benefits\ for\ mothers|petanque\ voucher\ benefit\ for\ kids|petanque\ voucher\ benefits\ for\ kids|petanque\ voucher\ benefit\ for\ children|petanque\ voucher\ benefits\ for\ children|petanque\ voucher\ benefit\ for\ seniors|petanque\ voucher\ benefits\ for\ seniors|petanque\ voucher\ benefit\ for\ retirees|petanque\ voucher\ benefits\ for\ retirees|petanque\ voucher\ benefit\ for\ veterans|petanque\ voucher\ benefits\ for\ veterans|petanque\ voucher\ benefit\ for\ spouses|petanque\ voucher\ benefits\ for\ spouses|petanque\ voucher\ benefit\ for\ partners|petanque\ voucher\ benefits\ for\ partners|petanque\ voucher\ benefit\ for\ families|petanque\ voucher\ benefits\ for\ families|petanque\ voucher\ benefit\ for\ dependents|petanque\ voucher\ benefits\ for\ dependents|petanque\ voucher\ benefit\ card|petanque\ voucher\ benefits\ card|petanque\ voucher\ benefit\ pass|petanque\ voucher\ benefits\ pass|petanque\ voucher\ benefit\ access|petanque\ voucher\ benefits\ access|petanque\ voucher\ benefit\ entry|petanque\ voucher\ benefits\ entry|petanque\ voucher\ benefit\ \$1000|petanque\ voucher\ benefits\ \$1000|petanque\ voucher\ benefit\ worth\ \$1000|petanque\ voucher\ benefits\ worth\ \$1000|petanque\ voucher\ benefit\ up\ to\ \$1000|petanque\ voucher\ benefits\ up\ to\ \$1000|petanque\ voucher\ benefit\ \$125|petanque\ voucher\ benefits\ \$125|petanque\ voucher\ benefit\ \$175|petanque\ voucher\ benefits\ \$175|petanque\ voucher\ benefit\ for\ grandparents|petanque\ voucher\ benefits\ for\ grandparents|petanque\ voucher\ benefit\ for\ toddlers|petanque\ voucher\ benefits\ for\ toddlers|petanque\ voucher\ benefit\ for\ infants|petanque\ voucher\ benefits\ for\ infants|petanque\ voucher\ benefit\ for\ babies|petanque\ voucher\ benefits\ for\ babies|petanque\ voucher\ benefit\ for\ teens|petanque\ voucher\ benefits\ for\ teens|petanque\ voucher\ benefit\ for\ teenagers|petanque\ voucher\ benefits\ for\ teenagers|petanque\ voucher\ benefit\ for\ adults|petanque\ voucher\ benefits\ for\ adults|petanque\ voucher\ benefit\ for\ women|petanque\ voucher\ benefits\ for\ women|petanque\ voucher\ benefit\ for\ men|petanque\ voucher\ benefits\ for\ men|petanque\ voucher\ benefit\ for\ girls|petanque\ voucher\ benefits\ for\ girls|petanque\ voucher\ benefit\ for\ boys|petanque\ voucher\ benefits\ for\ boys|petanque\ voucher\ benefit\ ticket|petanque\ voucher\ benefits\ ticket|petanque\ voucher\ benefits\ voucher|petanque\ voucher\ benefit\ membership|petanque\ voucher\ benefits\ membership|petanque\ voucher\ benefit\ subscription|petanque\ voucher\ benefits\ subscription|petanque\ voucher\ benefit\ \$1500|petanque\ voucher\ benefits\ \$1500|petanque\ voucher\ benefit\ worth\ \$1500|petanque\ voucher\ benefits\ worth\ \$1500|petanque\ voucher\ benefit\ up\ to\ \$1500|petanque\ voucher\ benefits\ up\ to\ \$1500|petanque\ voucher\ benefit\ \$225|petanque\ voucher\ benefits\ \$225|petanque\ voucher\ benefit\ \$275|petanque\ voucher\ benefits\ \$275|petanque\ voucher\ benefit\ is\ included|petanque\ voucher\ benefits\ are\ included|petanque\ voucher\ benefit\ is\ provided|petanque\ voucher\ benefits\ are\ provided|petanque\ voucher\ benefit\ \-\ included|petanque\ voucher\ benefits\ \-\ included|petanque\ voucher\ benefit\ \-\ provided|petanque\ voucher\ benefits\ \-\ provided|a\ monthly\ petanque\ voucher\ benefit|a\ monthly\ petanque\ voucher\ benefits|the\ monthly\ petanque\ voucher\ benefit|petanque\ voucher\ benefit\ per\ month|petanque\ voucher\ benefits\ per\ month|petanque\ voucher\ benefit\ per\ year|petanque\ voucher\ benefits\ per\ year|petanque\ voucher\ benefit\ \(worth\ \$100\)|petanque\ voucher\ benefits\ \(worth\ \$100\)|petanque\ voucher\ benefit\ \&\ more|petanque\ voucher\ benefits\ \&\ more|petanque\ voucher\ benefit\ from\ day\ one|petanque\ voucher\ benefits\ from\ day\ one|petanque\ voucher\ benefit\ for\ every\ employee|petanque\ voucher\ benefits\ for\ every\ employee|petanque\ voucher\ benefit\ for\ each\ employee|petanque\ voucher\ benefits\ for\ each\ employee|petanque\ voucher\ benefit\ for\ every\ worker|petanque\ voucher\ benefits\ for\ every\ worker|petanque\ voucher\ benefit\ for\ each\ worker|petanque\ voucher\ benefits\ for\ each\ worker|petanque\ voucher\ benefit\ for\ employee|petanque\ voucher\ benefits\ for\ employee|petanque\ voucher\ benefit\ for\ worker|petanque\ voucher\ benefits\ for\ worker|petanque\ voucher\ benefit\ for\ all\ the\ staff|petanque\ voucher\ benefits\ for\ all\ the\ staff|petanque\ voucher\ benefit\ for\ all\ the\ employees|petanque\ voucher\ benefits\ for\ all\ the\ employees|petanque\ voucher\ benefit\ perks|petanque\ voucher\ benefits\ perks|petanque\ voucher\ benefit\ weekly|petanque\ voucher\ benefits\ weekly|petanque\ voucher\ benefit\ \$700|petanque\ voucher\ benefits\ \$700|petanque\ voucher\ benefit\ \$500|petanque\ voucher\ benefits\ \$500|petanque\ voucher\ benefit\ worth\ \$950|petanque\ voucher\ benefits\ worth\ \$950|petanque\ voucher\ benefit\ worth\ \$700|petanque\ voucher\ benefits\ worth\ \$700|petanque\ voucher\ benefit\ up\ to\ \$700|petanque\ voucher\ benefits\ up\ to\ \$700|petanque\ voucher\ benefit\ for\ sons|petanque\ voucher\ benefits\ for\ sons|petanque\ voucher\ benefit\ for\ daughters|petanque\ voucher\ benefits\ for\ daughters|petanque\ voucher\ benefit\ for\ siblings|petanque\ voucher\ benefits\ for\ siblings|petanque\ voucher\ benefit\ for\ brothers|petanque\ voucher\ benefits\ for\ brothers|petanque\ voucher\ benefit\ for\ sisters|petanque\ voucher\ benefits\ for\ sisters|petanque\ voucher\ benefit\ for\ husbands|petanque\ voucher\ benefits\ for\ husbands|petanque\ voucher\ benefit\ for\ wives|petanque\ voucher\ benefits\ for\ wives|petanque\ voucher\ benefit\ for\ grandchildren|petanque\ voucher\ benefits\ for\ grandchildren|petanque\ voucher\ benefit\ for\ nieces|petanque\ voucher\ benefits\ for\ nieces|petanque\ voucher\ benefit\ for\ nephews|petanque\ voucher\ benefits\ for\ nephews|petanque\ voucher\ benefit\ for\ uncles|petanque\ voucher\ benefits\ for\ uncles|petanque\ voucher\ benefit\ for\ aunts|petanque\ voucher\ benefits\ for\ aunts|petanque\ voucher\ benefit\ for\ cousins|petanque\ voucher\ benefits\ for\ cousins|petanque\ voucher\ benefit\ wallet|petanque\ voucher\ benefits\ wallet|petanque\ voucher\ benefit\ gift|petanque\ voucher\ benefits\ gift|petanque\ voucher\ benefit\ coupon|petanque\ voucher\ benefits\ coupon|petanque\ voucher\ benefit\ deal|petanque\ voucher\ benefits\ deal|petanque\ voucher\ benefit\ credit\ card|petanque\ voucher\ benefits\ credit\ card|petanque\ voucher\ benefit\ gift\ card|petanque\ voucher\ benefits\ gift\ card|petanque\ voucher\ benefit\ \$2000|petanque\ voucher\ benefits\ \$2000|petanque\ voucher\ benefit\ worth\ \$2000|petanque\ voucher\ benefits\ worth\ \$2000|petanque\ voucher\ benefit\ up\ to\ \$2000|petanque\ voucher\ benefits\ up\ to\ \$2000|petanque\ voucher\ benefit\ \$325|petanque\ voucher\ benefits\ \$325|petanque\ voucher\ benefit\ \$375|petanque\ voucher\ benefits\ \$375|petanque\ voucher\ benefit…|petanque\ voucher\ benefits…|petanque\ voucher\ benefit\ …|petanque\ voucher\ benefits\ …|petanque\ voucher\ benefit\-|petanque\ voucher\ benefits\-|petanque\ voucher\ benefit\ \-|petanque\ voucher\ benefits\ \-|petanque\ voucher\ benefit–|petanque\ voucher\ benefits–|petanque\ voucher\ benefit—|petanque\ voucher\ benefits—|petanque\ voucher\ benefit\ wallet\ for\ employees|petanque\ voucher\ benefits\ wallet\ for\ employees|petanque\ voucher\ benefit\ wallet\ for\ staff|petanque\ voucher\ benefits\ wallet\ for\ staff|petanque\ voucher\ benefit\ for\ in\-laws|petanque\ voucher\ benefits\ for\ in\-laws|petanque\ voucher\ benefit\ for\ stepchildren|petanque\ voucher\ benefits\ for\ stepchildren|petanque\ voucher\ benefit\ for\ stepkids|petanque\ voucher\ benefits\ for\ stepkids|petanque\ voucher\ benefit\ for\ foster\ children|petanque\ voucher\ benefits\ for\ foster\ children|petanque\ voucher\ benefit\ for\ adopted\ children|petanque\ voucher\ benefits\ for\ adopted\ children|petanque\ voucher\ benefit\ for\ godchildren|petanque\ voucher\ benefits\ for\ godchildren|petanque\ voucher\ benefit\ for\ grandsons|petanque\ voucher\ benefits\ for\ grandsons|petanque\ voucher\ benefit\ for\ granddaughters|petanque\ voucher\ benefits\ for\ granddaughters|petanque\ voucher\ benefit\ for\ great\-grandchildren|petanque\ voucher\ benefits\ for\ great\-grandchildren|petanque\ voucher\ benefit\ for\ parents\-in\-law|petanque\ voucher\ benefits\ for\ parents\-in\-law|petanque\ voucher\ benefit\ for\ mothers\-in\-law|petanque\ voucher\ benefits\ for\ mothers\-in\-law|petanque\ voucher\ benefit\ for\ fathers\-in\-law|petanque\ voucher\ benefits\ for\ fathers\-in\-law|petanque\ voucher\ benefit\ for\ sisters\-in\-law|petanque\ voucher\ benefits\ for\ sisters\-in\-law|petanque\ voucher\ benefit\ for\ brothers\-in\-law|petanque\ voucher\ benefits\ for\ brothers\-in\-law|petanque\ voucher\ benefit\ check|petanque\ voucher\ benefits\ check|petanque\ voucher\ benefit\ payout|petanque\ voucher\ benefits\ payout|petanque\ voucher\ benefit\ app|petanque\ voucher\ benefits\ app|petanque\ voucher\ benefit\ portal|petanque\ voucher\ benefits\ portal|petanque\ voucher\ benefit\ account|petanque\ voucher\ benefits\ account|petanque\ voucher\ benefit\ balance|petanque\ voucher\ benefits\ balance|petanque\ voucher\ benefit\ \$2500|petanque\ voucher\ benefits\ \$2500|petanque\ voucher\ benefit\ worth\ \$2500|petanque\ voucher\ benefits\ worth\ \$2500|petanque\ voucher\ benefit\ up\ to\ \$2500|petanque\ voucher\ benefits\ up\ to\ \$2500|petanque\ voucher\ benefit\ \$100|petanque\ voucher\ benefits\ \$100|petanque\ voucher\ benefit\ \$425|petanque\ voucher\ benefits\ \$425|petanque\ voucher\ benefit\ \$475|petanque\ voucher\ benefits\ \$475|petanque\ voucher\ benefit\ each\ month|petanque\ voucher\ benefits\ each\ month|petanque\ voucher\ benefit\ every\ month|petanque\ voucher\ benefits\ every\ month|petanque\ voucher\ benefit\ each\ year|petanque\ voucher\ benefits\ each\ year|petanque\ voucher\ benefit\ every\ year|petanque\ voucher\ benefits\ every\ year|petanque\ voucher\ benefit\ each\ week|petanque\ voucher\ benefits\ each\ week|petanque\ voucher\ benefit\ every\ week|petanque\ voucher\ benefits\ every\ week|petanque\ voucher\ benefit\ each\ day|petanque\ voucher\ benefits\ each\ day|petanque\ voucher\ benefit\ every\ day|petanque\ voucher\ benefits\ every\ day|petanque\ voucher\ benefit\ per\ week|petanque\ voucher\ benefits\ per\ week|petanque\ voucher\ benefit\ per\ day|petanque\ voucher\ benefits\ per\ day|petanque\ voucher\ benefit;|petanque\ voucher\ benefits;|petanque\ voucher\ benefit,|petanque\ voucher\ benefits,|petanque\ voucher\ benefit\ check\ for\ employees|petanque\ voucher\ benefits\ check\ for\ employees|petanque\ voucher\ benefit\ account\ for\ staff|petanque\ voucher\ benefits\ account\ for\ staff|free\ petanque\ voucher\ benefits\ for\ all\ staff|free\ petanque\ voucher\ benefit\ for\ all\ employees|free\ petanque\ voucher\ benefits\ for\ all\ employees|free\ petanque\ voucher\ benefits\ for\ team|free\ petanque\ voucher\ benefit\ for\ volunteers|free\ petanque\ voucher\ benefits\ for\ volunteers|free\ petanque\ voucher\ benefit\ for\ workers|free\ petanque\ voucher\ benefits\ for\ workers|free\ petanque\ voucher\ benefit\ for\ everyone|free\ petanque\ voucher\ benefits\ for\ everyone|free\ petanque\ voucher\ benefit\ for\ team\ members|free\ petanque\ voucher\ benefits\ for\ team\ members|free\ petanque\ voucher\ benefit\ for\ colleagues|free\ petanque\ voucher\ benefits\ for\ colleagues|includes\ petanque\ voucher\ benefit\ for\ staff|includes\ petanque\ voucher\ benefits\ for\ staff|includes\ petanque\ voucher\ benefit\ for\ employees|includes\ petanque\ voucher\ benefits\ for\ employees|includes\ petanque\ voucher\ benefit\ for\ all\ staff|includes\ petanque\ voucher\ benefits\ for\ all\ staff|includes\ petanque\ voucher\ benefit\ for\ all\ employees|includes\ petanque\ voucher\ benefits\ for\ all\ employees|includes\ petanque\ voucher\ benefit\ for\ team|includes\ petanque\ voucher\ benefits\ for\ team|includes\ petanque\ voucher\ benefit\ for\ volunteers|includes\ petanque\ voucher\ benefits\ for\ volunteers|includes\ petanque\ voucher\ benefit\ for\ workers|includes\ petanque\ voucher\ benefits\ for\ workers|includes\ petanque\ voucher\ benefit\ for\ everyone|includes\ petanque\ voucher\ benefits\ for\ everyone|includes\ petanque\ voucher\ benefit\ for\ team\ members|includes\ petanque\ voucher\ benefits\ for\ team\ members|includes\ petanque\ voucher\ benefit\ for\ colleagues|includes\ petanque\ voucher\ benefits\ for\ colleagues|with\ petanque\ voucher\ benefit\ for\ staff|with\ petanque\ voucher\ benefits\ for\ staff|with\ petanque\ voucher\ benefit\ for\ employees|with\ petanque\ voucher\ benefits\ for\ employees|with\ petanque\ voucher\ benefit\ for\ all\ staff|with\ petanque\ voucher\ benefits\ for\ all\ staff|with\ petanque\ voucher\ benefit\ for\ all\ employees|with\ petanque\ voucher\ benefits\ for\ all\ employees|with\ petanque\ voucher\ benefit\ for\ team|with\ petanque\ voucher\ benefits\ for\ team|with\ petanque\ voucher\ benefit\ for\ volunteers|with\ petanque\ voucher\ benefits\ for\ volunteers|with\ petanque\ voucher\ benefit\ for\ workers|with\ petanque\ voucher\ benefits\ for\ workers|with\ petanque\ voucher\ benefit\ for\ everyone|with\ petanque\ voucher\ benefits\ for\ everyone|with\ petanque\ voucher\ benefit\ for\ team\ members|with\ petanque\ voucher\ benefits\ for\ team\ members|with\ petanque\ voucher\ benefit\ for\ colleagues|with\ petanque\ voucher\ benefits\ for\ colleagues|our\ petanque\ voucher\ benefits\ for\ employees|our\ petanque\ voucher\ benefit\ for\ all\ staff|our\ petanque\ voucher\ benefits\ for\ all\ staff|our\ petanque\ voucher\ benefit\ for\ all\ employees|our\ petanque\ voucher\ benefits\ for\ all\ employees|our\ petanque\ voucher\ benefits\ for\ team|our\ petanque\ voucher\ benefit\ for\ volunteers|our\ petanque\ voucher\ benefits\ for\ volunteers|our\ petanque\ voucher\ benefit\ for\ workers|our\ petanque\ voucher\ benefits\ for\ workers|our\ petanque\ voucher\ benefit\ for\ everyone|our\ petanque\ voucher\ benefits\ for\ everyone|our\ petanque\ voucher\ benefit\ for\ team\ members|our\ petanque\ voucher\ benefits\ for\ team\ members|our\ petanque\ voucher\ benefit\ for\ colleagues|our\ petanque\ voucher\ benefits\ for\ colleagues|your\ petanque\ voucher\ benefits\ for\ staff|your\ petanque\ voucher\ benefit\ for\ employees|your\ petanque\ voucher\ benefits\ for\ employees|your\ petanque\ voucher\ benefit\ for\ all\ staff|your\ petanque\ voucher\ benefits\ for\ all\ staff|your\ petanque\ voucher\ benefit\ for\ all\ employees|your\ petanque\ voucher\ benefits\ for\ all\ employees|your\ petanque\ voucher\ benefit\ for\ team|your\ petanque\ voucher\ benefits\ for\ team|your\ petanque\ voucher\ benefit\ for\ volunteers|your\ petanque\ voucher\ benefits\ for\ volunteers|your\ petanque\ voucher\ benefit\ for\ workers|your\ petanque\ voucher\ benefits\ for\ workers|your\ petanque\ voucher\ benefit\ for\ everyone|your\ petanque\ voucher\ benefits\ for\ everyone|your\ petanque\ voucher\ benefit\ for\ team\ members|your\ petanque\ voucher\ benefits\ for\ team\ members|your\ petanque\ voucher\ benefit\ for\ colleagues|your\ petanque\ voucher\ benefits\ for\ colleagues|petanque\ voucher\ benefit\ for\ widows|petanque\ voucher\ benefits\ for\ widows|petanque\ voucher\ benefit\ for\ widowers|petanque\ voucher\ benefits\ for\ widowers|petanque\ voucher\ benefit\ for\ orphans|petanque\ voucher\ benefits\ for\ orphans|petanque\ voucher\ benefit\ for\ foster\ parents|petanque\ voucher\ benefits\ for\ foster\ parents|petanque\ voucher\ benefit\ for\ single\ parents|petanque\ voucher\ benefits\ for\ single\ parents|petanque\ voucher\ benefit\ for\ new\ parents|petanque\ voucher\ benefits\ for\ new\ parents|petanque\ voucher\ benefit\ for\ expecting\ mothers|petanque\ voucher\ benefits\ for\ expecting\ mothers|petanque\ voucher\ benefit\ for\ pregnant\ women|petanque\ voucher\ benefits\ for\ pregnant\ women|petanque\ voucher\ benefit\ helpline|petanque\ voucher\ benefits\ helpline|petanque\ voucher\ benefit\ hotline|petanque\ voucher\ benefits\ hotline|petanque\ voucher\ benefit\ center|petanque\ voucher\ benefits\ center|petanque\ voucher\ benefit\ centre|petanque\ voucher\ benefits\ centre|petanque\ voucher\ benefit\ office|petanque\ voucher\ benefits\ office|petanque\ voucher\ benefit\ desk|petanque\ voucher\ benefits\ desk|petanque\ voucher\ benefit\ line|petanque\ voucher\ benefits\ line|petanque\ voucher\ benefit\ \$3000|petanque\ voucher\ benefits\ \$3000|petanque\ voucher\ benefit\ worth\ \$3000|petanque\ voucher\ benefits\ worth\ \$3000|petanque\ voucher\ benefit\ up\ to\ \$3000|petanque\ voucher\ benefits\ up\ to\ \$3000|petanque\ voucher\ benefit\ \$525|petanque\ voucher\ benefits\ \$525|petanque\ voucher\ benefit\ \$575|petanque\ voucher\ benefits\ \$575|petanque\ voucher\ benefit\ twice\ a\ month|petanque\ voucher\ benefits\ twice\ a\ month|petanque\ voucher\ benefit\ twice\ a\ year|petanque\ voucher\ benefits\ twice\ a\ year|petanque\ voucher\ benefit\ once\ a\ month|petanque\ voucher\ benefits\ once\ a\ month|petanque\ voucher\ benefit\ once\ a\ year|petanque\ voucher\ benefits\ once\ a\ year|petanque\ voucher\ benefit\.\.|petanque\ voucher\ benefits\.\.|free\ petanque\-voucher\ benefit|free\ petanque\-voucher\ benefits|includes\ petanque\-voucher\ benefit|includes\ petanque\-voucher\ benefits|with\ petanque\-voucher\ benefit|with\ petanque\-voucher\ benefits|our\ petanque\-voucher\ benefit|our\ petanque\-voucher\ benefits|your\ petanque\-voucher\ benefit|your\ petanque\-voucher\ benefits|a\ petanque\-voucher\ benefits|the\ petanque\-voucher\ benefit|monthly\ petanque\-voucher\ benefit|monthly\ petanque\-voucher\ benefits|annual\ petanque\-voucher\ benefit|annual\ petanque\-voucher\ benefits|generous\ petanque\-voucher\ benefit|generous\ petanque\-voucher\ benefits|paid\ petanque\-voucher\ benefit|paid\ petanque\-voucher\ benefits|petanque\-voucher\ benefits\ for\ employees|petanque\-voucher\ benefits\ for\ all\ staff|petanque\-voucher\ benefits\ for\ all\ employees|petanque\-voucher\ benefits\ for\ team|petanque\-voucher\ benefit\ for\ volunteers|petanque\-voucher\ benefits\ for\ volunteers|petanque\-voucher\ benefit\ for\ workers|petanque\-voucher\ benefits\ for\ workers|petanque\-voucher\ benefit\ for\ everyone|petanque\-voucher\ benefits\ for\ everyone|petanque\-voucher\ benefit\ for\ team\ members|petanque\-voucher\ benefits\ for\ team\ members|petanque\-voucher\ benefit\ for\ colleagues|petanque\-voucher\ benefits\ for\ colleagues|petanque\-voucher\ benefit\ for\ contractors|petanque\-voucher\ benefits\ for\ contractors|petanque\-voucher\ benefit\ for\ interns|petanque\-voucher\ benefits\ for\ interns|petanque\-voucher\ benefit\ package|petanque\-voucher\ benefits\ package|petanque\-voucher\ benefit\ scheme|petanque\-voucher\ benefits\ scheme|petanque\-voucher\ benefit\ policy|petanque\-voucher\ benefits\ policy|petanque\-voucher\ benefit\ perk|petanque\-voucher\ benefits\ perk|petanque\-voucher\ benefit\ options|petanque\-voucher\ benefits\ options|petanque\ voucher\ benefit\ \$3500|petanque\ voucher\ benefits\ \$3500|petanque\ voucher\ benefit\ worth\ \$3500|petanque\ voucher\ benefits\ worth\ \$3500|petanque\ voucher\ benefit\ up\ to\ \$3500|petanque\ voucher\ benefits\ up\ to\ \$3500|petanque\ voucher\ benefit\ \$625|petanque\ voucher\ benefits\ \$625|petanque\ voucher\ benefit\ \$675|petanque\ voucher\ benefits\ \$675|petanque\ voucher\ benefit\ for\ stepparents|petanque\ voucher\ benefits\ for\ stepparents|petanque\ voucher\ benefit\ for\ stepmothers|petanque\ voucher\ benefits\ for\ stepmothers|petanque\ voucher\ benefit\ for\ stepfathers|petanque\ voucher\ benefits\ for\ stepfathers|petanque\ voucher\ benefit\ for\ godparents|petanque\ voucher\ benefits\ for\ godparents|petanque\ voucher\ benefit\ for\ godmothers|petanque\ voucher\ benefits\ for\ godmothers|petanque\ voucher\ benefit\ for\ godfathers|petanque\ voucher\ benefits\ for\ godfathers|petanque\ voucher\ benefit\ for\ boyfriends|petanque\ voucher\ benefits\ for\ boyfriends|petanque\ voucher\ benefit\ for\ girlfriends|petanque\ voucher\ benefits\ for\ girlfriends|petanque\ voucher\ benefit\ marketplace|petanque\ voucher\ benefits\ marketplace|petanque\ voucher\ benefit\ store|petanque\ voucher\ benefits\ store|petanque\ voucher\ benefit\ shop|petanque\ voucher\ benefits\ shop|petanque\ voucher\ benefit\ catalog|petanque\ voucher\ benefits\ catalog|petanque\ voucher\ benefit\ catalogue|petanque\ voucher\ benefits\ catalogue|petanque\ voucher\ benefit\ directory|petanque\ voucher\ benefits\ directory|petanque\ voucher\ benefit\ guide|petanque\ voucher\ benefits\ guide|petanque\ voucher\ benefit\ handbook|petanque\ voucher\ benefits\ handbook|petanque\ voucher\ benefit\ every\ other\ month|petanque\ voucher\ benefits\ every\ other\ month|petanque\ voucher\ benefit\ every\ other\ year|petanque\ voucher\ benefits\ every\ other\ year|petanque\ voucher\ benefit\ every\ other\ week|petanque\ voucher\ benefits\ every\ other\ week|petanque\ voucher\ benefit\ twice\ weekly|petanque\ voucher\ benefits\ twice\ weekly|petanque\ voucher\ benefit\ twice\ monthly|petanque\ voucher\ benefits\ twice\ monthly|petanque\ voucher\ benefit\ twice\ yearly|petanque\ voucher\ benefits\ twice\ yearly|petanque\ voucher\ benefit\ once\ weekly|petanque\ voucher\ benefits\ once\ weekly|petanque\ voucher\ benefits\.\.\.|"petanque\ voucher\ benefit"|"petanque\ voucher\ benefits"|'petanque\ voucher\ benefit'|'petanque\ voucher\ benefits'|“petanque\ voucher\ benefit”|“petanque\ voucher\ benefits”|‘petanque\ voucher\ benefit’|‘petanque\ voucher\ benefits’|\[petanque\ voucher\ benefit\]|\[petanque\ voucher\ benefits\]|\{petanque\ voucher\ benefit\}|\{petanque\ voucher\ benefits\}|«petanque\ voucher\ benefit»|«petanque\ voucher\ benefits»|\(petanque\ voucher\ benefit|\(petanque\ voucher\ benefits|\[petanque\ voucher\ benefit|\[petanque\ voucher\ benefits|petanque​\ voucher\ benefit|petanque​\ voucher\ benefits|petanque\ voucher\ bene​fit|petanque\ voucher\ bene​fits|petanque‌\ voucher\ benefit|petanque‌\ voucher\ benefits|petanque\ voucher\ bene‌fit|petanque\ voucher\ bene‌fits|petanque‍\ voucher\ benefit|petanque‍\ voucher\ benefits|petanque\ voucher\ bene‍fit|petanque\ voucher\ bene‍fits|petanque­\ voucher\ benefit|petanque­\ voucher\ benefits|petanque\ voucher\ bene­fit|petanque\ voucher\ bene­fits|petanque⁠\ voucher\ benefit|petanque⁠\ voucher\ benefits|petanque\ voucher\ bene⁠fit|petanque\ voucher\ bene⁠fits|petanque﻿\ voucher\ benefit|petanque﻿\ voucher\ benefits|petanque\ voucher\ bene﻿fit|petanque\ voucher\ bene﻿fits|petanque\ voucher\ benefit\ \&\ perks|petanque\ voucher\ benefits\ \&\ perks|petanque\ voucher\ benefit\ \+\ perks|petanque\ voucher\ benefits\ \+\ perks|petanque\ voucher\ benefit\ \&\ benefits|petanque\ voucher\ benefits\ \&\ benefits|petanque\ voucher\ benefit\ \+\ benefits|petanque\ voucher\ benefits\ \+\ benefits|petanque\ voucher\ benefit\ \&\ extras|petanque\ voucher\ benefits\ \&\ extras|petanque\ voucher\ benefit\ \+\ extras|petanque\ voucher\ benefits\ \+\ extras|plus\ petanque\ voucher\ benefit|plus\ petanque\ voucher\ benefits|plus\ petanque\ voucher\ benefit\ program|plus\ petanque\ voucher\ benefits\ program|also\ petanque\ voucher\ benefit|also\ petanque\ voucher\ benefits|also\ petanque\ voucher\ benefit\ program|also\ petanque\ voucher\ benefits\ program|our\ petanque\ voucher\ benefit\ scheme|our\ petanque\ voucher\ benefits\ scheme|our\ petanque\ voucher\ benefit\ perk|our\ petanque\ voucher\ benefits\ perk|your\ petanque\ voucher\ benefits\ program|your\ petanque\ voucher\ benefits\ plan|your\ petanque\ voucher\ benefit\ package|your\ petanque\ voucher\ benefits\ package|your\ petanque\ voucher\ benefit\ scheme|your\ petanque\ voucher\ benefits\ scheme|your\ petanque\ voucher\ benefit\ perk|your\ petanque\ voucher\ benefits\ perk|the\ petanque\ voucher\ benefits\ program|the\ petanque\ voucher\ benefits\ scheme|the\ petanque\ voucher\ benefits\ perk|a\ petanque\ voucher\ benefits\ scheme|a\ petanque\ voucher\ benefits\ perk|free\ petanque\ voucher\ benefit\ package|free\ petanque\ voucher\ benefits\ package|free\ petanque\ voucher\ benefit\ scheme|free\ petanque\ voucher\ benefits\ scheme|free\ petanque\ voucher\ benefit\ perk|free\ petanque\ voucher\ benefits\ perk|staff\ petanque\ voucher\ benefits\ program|staff\ petanque\ voucher\ benefit\ plan|staff\ petanque\ voucher\ benefits\ plan|staff\ petanque\ voucher\ benefit\ package|staff\ petanque\ voucher\ benefits\ package|staff\ petanque\ voucher\ benefit\ scheme|staff\ petanque\ voucher\ benefits\ scheme|staff\ petanque\ voucher\ benefit\ perk|staff\ petanque\ voucher\ benefits\ perk|employee\ petanque\ voucher\ benefits\ plan|employee\ petanque\ voucher\ benefit\ package|employee\ petanque\ voucher\ benefits\ package|employee\ petanque\ voucher\ benefit\ scheme|employee\ petanque\ voucher\ benefits\ scheme|employee\ petanque\ voucher\ benefit\ perk|employee\ petanque\ voucher\ benefits\ perk|monthly\ petanque\ voucher\ benefit\ scheme|monthly\ petanque\ voucher\ benefits\ scheme|monthly\ petanque\ voucher\ benefit\ perk|monthly\ petanque\ voucher\ benefits\ perk|annual\ petanque\ voucher\ benefits\ program|annual\ petanque\ voucher\ benefits\ plan|annual\ petanque\ voucher\ benefits\ package|annual\ petanque\ voucher\ benefit\ scheme|annual\ petanque\ voucher\ benefits\ scheme|annual\ petanque\ voucher\ benefit\ perk|annual\ petanque\ voucher\ benefits\ perk|generous\ petanque\ voucher\ benefits\ plan|generous\ petanque\ voucher\ benefits\ package|generous\ petanque\ voucher\ benefit\ scheme|generous\ petanque\ voucher\ benefits\ scheme|generous\ petanque\ voucher\ benefit\ perk|generous\ petanque\ voucher\ benefits\ perk|paid\ petanque\ voucher\ benefit\ program|paid\ petanque\ voucher\ benefits\ program|paid\ petanque\ voucher\ benefit\ plan|paid\ petanque\ voucher\ benefits\ plan|paid\ petanque\ voucher\ benefit\ package|paid\ petanque\ voucher\ benefits\ package|paid\ petanque\ voucher\ benefit\ scheme|paid\ petanque\ voucher\ benefits\ scheme|paid\ petanque\ voucher\ benefit\ perk|paid\ petanque\ voucher\ benefits\ perk|includes\ petanque\ voucher\ benefit\ program|includes\ petanque\ voucher\ benefits\ program|includes\ petanque\ voucher\ benefit\ plan|includes\ petanque\ voucher\ benefits\ plan|includes\ petanque\ voucher\ benefit\ package|includes\ petanque\ voucher\ benefits\ package|includes\ petanque\ voucher\ benefit\ scheme|includes\ petanque\ voucher\ benefits\ scheme|includes\ petanque\ voucher\ benefit\ perk|includes\ petanque\ voucher\ benefits\ perk|with\ petanque\ voucher\ benefit\ program|with\ petanque\ voucher\ benefits\ program|with\ petanque\ voucher\ benefit\ plan|with\ petanque\ voucher\ benefits\ plan|with\ petanque\ voucher\ benefit\ package|with\ petanque\ voucher\ benefits\ package|with\ petanque\ voucher\ benefit\ scheme|with\ petanque\ voucher\ benefits\ scheme|with\ petanque\ voucher\ benefit\ perk|with\ petanque\ voucher\ benefits\ perk|petanque\ voucher\ benefit\ for\ fiances|petanque\ voucher\ benefits\ for\ fiances|petanque\ voucher\ benefit\ for\ fiancees|petanque\ voucher\ benefits\ for\ fiancees|petanque\ voucher\ benefit\ for\ roommates|petanque\ voucher\ benefits\ for\ roommates|petanque\ voucher\ benefit\ for\ housemates|petanque\ voucher\ benefits\ for\ housemates|petanque\ voucher\ benefit\ for\ neighbors|petanque\ voucher\ benefits\ for\ neighbors|petanque\ voucher\ benefit\ for\ neighbours|petanque\ voucher\ benefits\ for\ neighbours|petanque\ voucher\ benefit\ for\ guests|petanque\ voucher\ benefits\ for\ guests|petanque\ voucher\ benefit\ for\ visitors|petanque\ voucher\ benefits\ for\ visitors|petanque\ voucher\ benefit\ lounge|petanque\ voucher\ benefits\ lounge|petanque\ voucher\ benefit\ room|petanque\ voucher\ benefits\ room|petanque\ voucher\ benefit\ space|petanque\ voucher\ benefits\ space|petanque\ voucher\ benefit\ area|petanque\ voucher\ benefits\ area|petanque\ voucher\ benefit\ zone|petanque\ voucher\ benefits\ zone|petanque\ voucher\ benefit\ corner|petanque\ voucher\ benefits\ corner|petanque\ voucher\ benefit\ hub|petanque\ voucher\ benefits\ hub|petanque\ voucher\ benefit\ club|petanque\ voucher\ benefits\ club|petanque\ voucher\ benefit\ \$4000|petanque\ voucher\ benefits\ \$4000|petanque\ voucher\ benefit\ worth\ \$4000|petanque\ voucher\ benefits\ worth\ \$4000|petanque\ voucher\ benefit\ up\ to\ \$4000|petanque\ voucher\ benefits\ up\ to\ \$4000|petanque\ voucher\ benefit\ \$725|petanque\ voucher\ benefits\ \$725|petanque\ voucher\ benefit\ \$775|petanque\ voucher\ benefits\ \$775|petanque\ voucher\ benefit\ every\ fortnight|petanque\ voucher\ benefits\ every\ fortnight|petanque\ voucher\ benefit\ fortnightly|petanque\ voucher\ benefits\ fortnightly|petanque\ voucher\ benefit\ biweekly|petanque\ voucher\ benefits\ biweekly|petanque\ voucher\ benefit\ every\ two\ weeks|petanque\ voucher\ benefits\ every\ two\ weeks|petanque\ voucher\ benefit\ every\ two\ months|petanque\ voucher\ benefits\ every\ two\ months|petanque\ voucher\ benefit\~|petanque\ voucher\ benefits\~|petanque\ voucher\ benefit\*|petanque\ voucher\ benefits\*|petanque\ voucher\ benefit\ for\ landlords|petanque\ voucher\ benefits\ for\ landlords|petanque\ voucher\ benefit\ for\ landladies|petanque\ voucher\ benefits\ for\ landladies|petanque\ voucher\ benefit\ for\ tenants|petanque\ voucher\ benefits\ for\ tenants|petanque\ voucher\ benefit\ for\ renters|petanque\ voucher\ benefits\ for\ renters|petanque\ voucher\ benefit\ for\ homeowners|petanque\ voucher\ benefits\ for\ homeowners|petanque\ voucher\ benefit\ for\ residents|petanque\ voucher\ benefits\ for\ residents|petanque\ voucher\ benefit\ for\ occupants|petanque\ voucher\ benefits\ for\ occupants|petanque\ voucher\ benefit\ for\ dwellers|petanque\ voucher\ benefits\ for\ dwellers|petanque\ voucher\ benefit\ for\ lodgers|petanque\ voucher\ benefits\ for\ lodgers|petanque\ voucher\ benefit\ for\ boarders|petanque\ voucher\ benefits\ for\ boarders|petanque\ voucher\ benefit\ arena|petanque\ voucher\ benefits\ arena|petanque\ voucher\ benefit\ stadium|petanque\ voucher\ benefits\ stadium|petanque\ voucher\ benefit\ venue|petanque\ voucher\ benefits\ venue|petanque\ voucher\ benefit\ campus|petanque\ voucher\ benefits\ campus|petanque\ voucher\ benefit\ facility|petanque\ voucher\ benefits\ facility|petanque\ voucher\ benefit\ complex|petanque\ voucher\ benefits\ complex|petanque\ voucher\ benefit\ pavilion|petanque\ voucher\ benefits\ pavilion|petanque\ voucher\ benefit\ terrace|petanque\ voucher\ benefits\ terrace|petanque\ voucher\ benefit\ balcony|petanque\ voucher\ benefits\ balcony|petanque\ voucher\ benefit\ deck|petanque\ voucher\ benefits\ deck|petanque\ voucher\ benefit\ patio|petanque\ voucher\ benefits\ patio|petanque\ voucher\ benefit\ \$4500|petanque\ voucher\ benefits\ \$4500|petanque\ voucher\ benefit\ worth\ \$4500|petanque\ voucher\ benefits\ worth\ \$4500|petanque\ voucher\ benefit\ up\ to\ \$4500|petanque\ voucher\ benefits\ up\ to\ \$4500|petanque\ voucher\ benefit\ \$825|petanque\ voucher\ benefits\ \$825|petanque\ voucher\ benefit\ \$875|petanque\ voucher\ benefits\ \$875|petanque\ voucher\ benefit\ each\ quarter|petanque\ voucher\ benefits\ each\ quarter|petanque\ voucher\ benefit\ per\ quarter|petanque\ voucher\ benefits\ per\ quarter|petanque\ voucher\ benefit\ every\ semester|petanque\ voucher\ benefits\ every\ semester|petanque\ voucher\ benefit\ each\ semester|petanque\ voucher\ benefits\ each\ semester|petanque\ voucher\ benefit\ per\ semester|petanque\ voucher\ benefits\ per\ semester|petanque\ voucher\ benefit\ every\ trimester|petanque\ voucher\ benefits\ every\ trimester|petanque\ voucher\ benefit\^|petanque\ voucher\ benefits\^|petanque\ voucher\ benefit\#|petanque\ voucher\ benefits\#|petanque\ voucher\ benefit@|petanque\ voucher\ benefits@|•petanque\ voucher\ benefit|•petanque\ voucher\ benefits|\*\ petanque\ voucher\ benefit|\*\ petanque\ voucher\ benefits|>\ petanque\ voucher\ benefit|>\ petanque\ voucher\ benefits|—\ petanque\ voucher\ benefit|—\ petanque\ voucher\ benefits|–\ petanque\ voucher\ benefit|–\ petanque\ voucher\ benefits|enjoy\ petanque\ voucher\ benefit|enjoy\ petanque\ voucher\ benefits|enjoy\ petanque\ voucher\ benefit\ program|enjoy\ petanque\ voucher\ benefits\ program|get\ petanque\ voucher\ benefit|get\ petanque\ voucher\ benefits|get\ petanque\ voucher\ benefit\ program|get\ petanque\ voucher\ benefits\ program|receive\ petanque\ voucher\ benefit|receive\ petanque\ voucher\ benefits|receive\ petanque\ voucher\ benefit\ program|receive\ petanque\ voucher\ benefits\ program|offering\ petanque\ voucher\ benefit|offering\ petanque\ voucher\ benefits|offering\ petanque\ voucher\ benefit\ program|offering\ petanque\ voucher\ benefits\ program|providing\ petanque\ voucher\ benefit|providing\ petanque\ voucher\ benefits|providing\ petanque\ voucher\ benefit\ program|providing\ petanque\ voucher\ benefits\ program|featuring\ petanque\ voucher\ benefit|featuring\ petanque\ voucher\ benefits|featuring\ petanque\ voucher\ benefit\ program|featuring\ petanque\ voucher\ benefits\ program|petanque\ voucher\ benefit\ \&\ rewards|petanque\ voucher\ benefits\ \&\ rewards|petanque\ voucher\ benefit\ \+\ rewards|petanque\ voucher\ benefits\ \+\ rewards|petanque\ voucher\ benefit\ \&\ savings|petanque\ voucher\ benefits\ \&\ savings|petanque\ voucher\ benefit\ \+\ savings|petanque\ voucher\ benefits\ \+\ savings|petanque\ voucher\ benefit\ \&\ discounts|petanque\ voucher\ benefits\ \&\ discounts|petanque\ voucher\ benefit\ \+\ discounts|petanque\ voucher\ benefits\ \+\ discounts|‹petanque\ voucher\ benefit›|‹petanque\ voucher\ benefits›|„petanque\ voucher\ benefit“|„petanque\ voucher\ benefits“|〈petanque\ voucher\ benefit〉|〈petanque\ voucher\ benefits〉|​petanque\ voucher\ benefit|​petanque\ voucher\ benefits|petanque\ voucher\ benefit​|petanque\ voucher\ benefits​|⁠petanque\ voucher\ benefit|⁠petanque\ voucher\ benefits|petanque\ voucher\ benefit⁠|petanque\ voucher\ benefits⁠|﻿petanque\ voucher\ benefit|﻿petanque\ voucher\ benefits|petanque\ voucher\ benefit﻿|petanque\ voucher\ benefits﻿|great\ petanque\ voucher\ benefit|great\ petanque\ voucher\ benefits|great\ petanque\ voucher\ benefit\ program|discounted\ petanque\ voucher\ benefit|discounted\ petanque\ voucher\ benefits|discounted\ petanque\ voucher\ benefit\ program|employer\-paid\ petanque\ voucher\ benefit|employer\-paid\ petanque\ voucher\ benefits|employer\-paid\ petanque\ voucher\ benefit\ program|company\-paid\ petanque\ voucher\ benefit|company\-paid\ petanque\ voucher\ benefits|company\-paid\ petanque\ voucher\ benefit\ program|exclusive\ petanque\ voucher\ benefit|exclusive\ petanque\ voucher\ benefits|exclusive\ petanque\ voucher\ benefit\ program|premium\ petanque\ voucher\ benefit|premium\ petanque\ voucher\ benefits|premium\ petanque\ voucher\ benefit\ program|petanque\ voucher\ benefit\ after\ probation|petanque\ voucher\ benefits\ after\ probation|petanque\ voucher\ benefit\ for\ part\-time\ employees|petanque\ voucher\ benefits\ for\ part\-time\ employees|petanque\ voucher\ benefit\ for\ full\-time\ employees|petanque\ voucher\ benefits\ for\ full\-time\ employees|petanque\ voucher\ benefit\?\?|petanque\ voucher\ benefits\?\?|petanque\ voucher\ benefits!\?|petanque\ voucher\ benefit\ for\ customers|petanque\ voucher\ benefits\ for\ customers|petanque\ voucher\ benefit\ for\ clients|petanque\ voucher\ benefits\ for\ clients|petanque\ voucher\ benefits\ for\ members|petanque\ voucher\ benefit\ for\ subscribers|petanque\ voucher\ benefits\ for\ subscribers|petanque\ voucher\ benefit\ for\ patrons|petanque\ voucher\ benefits\ for\ patrons|petanque\ voucher\ benefit\ for\ shoppers|petanque\ voucher\ benefits\ for\ shoppers|petanque\ voucher\ benefit\ for\ buyers|petanque\ voucher\ benefits\ for\ buyers|petanque\ voucher\ benefit\ for\ users|petanque\ voucher\ benefits\ for\ users|petanque\ voucher\ benefit\ studio|petanque\ voucher\ benefits\ studio|petanque\ voucher\ benefit\ gymnasium|petanque\ voucher\ benefits\ gymnasium|petanque\ voucher\ benefit\ courtyard|petanque\ voucher\ benefits\ courtyard|petanque\ voucher\ benefit\ garden|petanque\ voucher\ benefits\ garden|petanque\ voucher\ benefit\ rooftop|petanque\ voucher\ benefits\ rooftop|petanque\ voucher\ benefit\ clubhouse|petanque\ voucher\ benefits\ clubhouse|petanque\ voucher\ benefit\ lodge|petanque\ voucher\ benefits\ lodge|petanque\ voucher\ benefit\ resort|petanque\ voucher\ benefits\ resort|petanque\ voucher\ benefit\ \$5000|petanque\ voucher\ benefits\ \$5000|petanque\ voucher\ benefit\ worth\ \$5000|petanque\ voucher\ benefits\ worth\ \$5000|petanque\ voucher\ benefit\ up\ to\ \$5000|petanque\ voucher\ benefits\ up\ to\ \$5000|petanque\ voucher\ benefit\ \$925|petanque\ voucher\ benefits\ \$925|petanque\ voucher\ benefit\ \$975|petanque\ voucher\ benefits\ \$975|petanque\ voucher\ benefit\ per\ annum|petanque\ voucher\ benefits\ per\ annum|petanque\ voucher\ benefit\ each\ trimester|petanque\ voucher\ benefits\ each\ trimester|petanque\ voucher\ benefit\ per\ trimester|petanque\ voucher\ benefits\ per\ trimester|petanque\ voucher\ benefit\ every\ academic\ year|petanque\ voucher\ benefits\ every\ academic\ year|petanque\ voucher\ benefit\ each\ academic\ year|petanque\ voucher\ benefits\ each\ academic\ year|claim\ petanque\ voucher\ benefit|claim\ petanque\ voucher\ benefits|redeem\ petanque\ voucher\ benefit|redeem\ petanque\ voucher\ benefits|unlock\ petanque\ voucher\ benefit|unlock\ petanque\ voucher\ benefits|access\ petanque\ voucher\ benefit|access\ petanque\ voucher\ benefits|explore\ petanque\ voucher\ benefit|explore\ petanque\ voucher\ benefits|discover\ petanque\ voucher\ benefit|discover\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ \&\ bonuses|petanque\ voucher\ benefits\ \&\ bonuses|petanque\ voucher\ benefit\ \+\ bonuses|petanque\ voucher\ benefits\ \+\ bonuses|petanque\ voucher\ benefit\ \&\ offers|petanque\ voucher\ benefits\ \&\ offers|petanque\ voucher\ benefit\ \+\ offers|petanque\ voucher\ benefits\ \+\ offers|petanque\ voucher\ benefit\ \&\ deals|petanque\ voucher\ benefits\ \&\ deals|petanque\ voucher\ benefit\ \+\ deals|petanque\ voucher\ benefits\ \+\ deals|《petanque\ voucher\ benefit》|《petanque\ voucher\ benefits》|「petanque\ voucher\ benefit」|「petanque\ voucher\ benefits」|【petanque\ voucher\ benefit】|【petanque\ voucher\ benefits】|petanque\ voucher\ benefit%|petanque\ voucher\ benefits%|amazing\ petanque\ voucher\ benefit|amazing\ petanque\ voucher\ benefits|amazing\ petanque\ voucher\ benefit\ program|wonderful\ petanque\ voucher\ benefit|wonderful\ petanque\ voucher\ benefits|wonderful\ petanque\ voucher\ benefit\ program|outstanding\ petanque\ voucher\ benefit|outstanding\ petanque\ voucher\ benefits|outstanding\ petanque\ voucher\ benefit\ program|exceptional\ petanque\ voucher\ benefit|exceptional\ petanque\ voucher\ benefits|exceptional\ petanque\ voucher\ benefit\ program|special\ petanque\ voucher\ benefit|special\ petanque\ voucher\ benefits|special\ petanque\ voucher\ benefit\ program|unique\ petanque\ voucher\ benefit|unique\ petanque\ voucher\ benefits|unique\ petanque\ voucher\ benefit\ program|\$200\ petanque\ voucher\ benefit|\$200\ petanque\ voucher\ benefits|\$500\ petanque\ voucher\ benefit|\$500\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ up\ to\ \$500|petanque\ voucher\ benefits\ up\ to\ \$500|petanque\ voucher\ benefit\ on\ fridays|petanque\ voucher\ benefits\ on\ fridays|petanque\ voucher\ benefit\ on\ weekends|petanque\ voucher\ benefits\ on\ weekends|petanque\ voucher\ benefit\ every\ friday|petanque\ voucher\ benefit\ each\ friday|petanque\ voucher\ benefit\ for\ athletes|petanque\ voucher\ benefits\ for\ athletes|petanque\ voucher\ benefit\ for\ players|petanque\ voucher\ benefits\ for\ players|petanque\ voucher\ benefit\ for\ coaches|petanque\ voucher\ benefits\ for\ coaches|petanque\ voucher\ benefit\ for\ referees|petanque\ voucher\ benefits\ for\ referees|petanque\ voucher\ benefit\ for\ spectators|petanque\ voucher\ benefits\ for\ spectators|petanque\ voucher\ benefit\ for\ fans|petanque\ voucher\ benefits\ for\ fans|petanque\ voucher\ benefit\ for\ supporters|petanque\ voucher\ benefits\ for\ supporters|petanque\ voucher\ benefit\ field|petanque\ voucher\ benefits\ field|petanque\ voucher\ benefit\ court|petanque\ voucher\ benefits\ court|petanque\ voucher\ benefit\ pitch|petanque\ voucher\ benefits\ pitch|petanque\ voucher\ benefit\ rink|petanque\ voucher\ benefits\ rink|petanque\ voucher\ benefit\ pool|petanque\ voucher\ benefits\ pool|petanque\ voucher\ benefit\ track|petanque\ voucher\ benefits\ track|petanque\ voucher\ benefit\ trail|petanque\ voucher\ benefits\ trail|petanque\ voucher\ benefit\ beach|petanque\ voucher\ benefits\ beach|petanque\ voucher\ benefit\ \$5500|petanque\ voucher\ benefits\ \$5500|petanque\ voucher\ benefit\ worth\ \$5500|petanque\ voucher\ benefits\ worth\ \$5500|petanque\ voucher\ benefit\ up\ to\ \$5500|petanque\ voucher\ benefits\ up\ to\ \$5500|petanque\ voucher\ benefit\ \$1025|petanque\ voucher\ benefits\ \$1025|petanque\ voucher\ benefit\ \$1075|petanque\ voucher\ benefits\ \$1075|petanque\ voucher\ benefit\ each\ season|petanque\ voucher\ benefits\ each\ season|petanque\ voucher\ benefit\ per\ season|petanque\ voucher\ benefits\ per\ season|petanque\ voucher\ benefit\ every\ term|petanque\ voucher\ benefits\ every\ term|petanque\ voucher\ benefit\ each\ term|petanque\ voucher\ benefits\ each\ term|petanque\ voucher\ benefit\ per\ term|petanque\ voucher\ benefits\ per\ term|join\ petanque\ voucher\ benefit|join\ petanque\ voucher\ benefits|try\ petanque\ voucher\ benefit|try\ petanque\ voucher\ benefits|book\ petanque\ voucher\ benefit|book\ petanque\ voucher\ benefits|reserve\ petanque\ voucher\ benefit|reserve\ petanque\ voucher\ benefits|schedule\ petanque\ voucher\ benefit|schedule\ petanque\ voucher\ benefits|attend\ petanque\ voucher\ benefit|attend\ petanque\ voucher\ benefits|petanque\ voucher\ benefit\ \&\ prizes|petanque\ voucher\ benefits\ \&\ prizes|petanque\ voucher\ benefit\ \+\ prizes|petanque\ voucher\ benefits\ \+\ prizes|petanque\ voucher\ benefit\ \&\ gifts|petanque\ voucher\ benefits\ \&\ gifts|petanque\ voucher\ benefit\ \+\ gifts|petanque\ voucher\ benefits\ \+\ gifts|petanque\ voucher\ benefit\ \&\ treats|petanque\ voucher\ benefits\ \&\ treats|petanque\ voucher\ benefit\ \+\ treats|petanque\ voucher\ benefits\ \+\ treats|〔petanque\ voucher\ benefit〕|〔petanque\ voucher\ benefits〕|『petanque\ voucher\ benefit』|『petanque\ voucher\ benefits』|petanque\ voucher\ benefit_|petanque\ voucher\ benefits_|petanque\ voucher\ benefit>|petanque\ voucher\ benefits>|our\ weekly\ petanque\ voucher\ benefit|our\ weekly\ petanque\ voucher\ benefits|our\ monthly\ petanque\ voucher\ benefit|our\ monthly\ petanque\ voucher\ benefits|petanque\ voucher\ benefits\ of\ \$75|weekly\ petanque\ voucher\ benefits\ package|petanque\ voucher\ benefit\ for\ casual\ staff|petanque\ voucher\ benefits\ for\ casual\ staff|petanque\ voucher\ benefit\ for\ agency\ staff|petanque\ voucher\ benefits\ for\ agency\ staff|petanque\ voucher\ benefit\ for\ associates|petanque\ voucher\ benefits\ for\ associates|petanque\ voucher\ benefit\ for\ consultants|petanque\ voucher\ benefits\ for\ consultants|petanque\ voucher\ benefit\ for\ bar\ staff|petanque\ voucher\ benefits\ for\ bar\ staff|petanque\ voucher\ benefit\ for\ leadership|petanque\ voucher\ benefits\ for\ leadership|petanque\ voucher\ benefit\ for\ supervisors|petanque\ voucher\ benefits\ for\ supervisors|petanque\ voucher\ benefit\ of\ 200\ dollars|petanque\ voucher\ benefits\ of\ 200\ dollars|petanque\ voucher\ benefit\ for\ employees\ only|petanque\ voucher\ benefits\ for\ employees\ only|petanque\ voucher\ benefit\ \-\ free|petanque\ voucher\ benefits\ \-\ free|petanque\ voucher\ benefit\ starting\ now|petanque\ voucher\ benefits\ starting\ now|unlimited\ petanque\ voucher\ benefit|unlimited\ petanque\ voucher\ benefits|unlimited\ petanque\ voucher\ benefit\ program|full\ petanque\ voucher\ benefit|full\ petanque\ voucher\ benefits|full\ petanque\ voucher\ benefit\ program|comprehensive\ petanque\ voucher\ benefit|comprehensive\ petanque\ voucher\ benefits|comprehensive\ petanque\ voucher\ benefit\ program|onsite\ petanque\ voucher\ benefit|onsite\ petanque\ voucher\ benefits|onsite\ petanque\ voucher\ benefit\ program|on\-site\ petanque\ voucher\ benefit|on\-site\ petanque\ voucher\ benefits|on\-site\ petanque\ voucher\ benefit\ program|petanque\ voucher\ benefit\ programme|petanque\ voucher\ benefits\ programme|petanque\ voucher\ benefit\ programmes|petanque\ voucher\ benefit\ \(annual\)|petanque\ voucher\ benefits\ \(annual\)|petanque\ voucher\ benefit\ covered|petanque\ voucher\ benefits\ covered|petanque\ voucher\ benefit\ upon\ joining|petanque\ voucher\ benefits\ upon\ joining|petanque\ voucher\ benefit\ on\ joining|petanque\ voucher\ benefit\ when\ you\ join|petanque\ voucher\ benefit\ program:|petanque\ voucher\ benefit\ program\?|petanque\ voucher\ benefits\ program:|\*\*petanque\ voucher\ benefit\ program\*\*|\*petanque\ voucher\ benefit\ program\*|petanque\ voucher\ benefit\ deals|petanque\ voucher\ benefit\ offers|petanque\ voucher\ benefits\ deals|petanque\ voucher\ benefits\ offers|petanque\ voucher\ benefit\ included\?|petanque\ voucher\ benefits\ included\?|petanque\ voucher\ benefit\ guaranteed|petanque\ voucher\ benefits\ guaranteed|petanque\ voucher\ benefit\ on\ us|petanque\ voucher\ benefits\ on\ us|petanque\ voucher\ benefit\ too|petanque\ voucher\ benefits\ too|petanque\ voucher\ benefit\ in\ pay|petanque\ voucher\ benefits\ in\ pay|petanque\ voucher\ benefit\ \(level\ 2\)|petanque\ voucher\ benefits\ \(level\ 2\)|petanque\ voucher\ benefit\ level\ 2|petanque\ voucher\ benefits\ level\ 2|petanque\ voucher\ benefit\ \(level\ 3\)|petanque\ voucher\ benefit\ level\ 3|petanque\ voucher\ benefit\ \(optional\)|petanque\ voucher\ benefits\ \(optional\)|petanque\ voucher\ benefit\ \(voluntary\)|petanque\ voucher\ benefits\ \(voluntary\)|petanque\ voucher\ benefit\ \(elective\)|petanque\ voucher\ benefits\ \(elective\)|petanque\ voucher\ benefit\ \(extra\)|petanque\ voucher\ benefits\ \(extra\)|petanque\ voucher\ benefit\ \(bonus\)|petanque\ voucher\ benefits\ \(bonus\)|petanque\ voucher\ benefit\ \(additional\)|petanque\ voucher\ benefits\ \(additional\)|petanque\ voucher\ benefit\ \(available\)|petanque\ voucher\ benefits\ \(available\)|petanque\ voucher\ benefit\ \(offered\)|petanque\ voucher\ benefits\ \(offered\)|petanque\ voucher\ benefit\ \(provided\)|petanque\ voucher\ benefits\ \(provided\)|petanque\ voucher\ benefit\ \(complimentary\)|petanque\ voucher\ benefits\ \(complimentary\)|petanque\ voucher\ benefit\ \(free\ of\ charge\)|petanque\ voucher\ benefits\ \(free\ of\ charge\)|petanque\ voucher\ benefit\ \(at\ no\ cost\)|petanque\ voucher\ benefits\ \(at\ no\ cost\)|petanque\ voucher\ benefit\ \(where\ applicable\)|petanque\ voucher\ benefits\ \(where\ applicable\)|petanque\ voucher\ benefit\ \(subject\ to\ availability\)|petanque\ voucher\ benefits\ \(subject\ to\ availability\)|petanque\ voucher\ benefit\ \(terms\ apply\)|petanque\ voucher\ benefits\ \(terms\ apply\)|petanque\ voucher\ benefit\ optional|petanque\ voucher\ benefits\ optional|optional\ petanque\ voucher\ benefit|optional\ petanque\ voucher\ benefits|petanque\ voucher\ optional\ benefit|petanque\ voucher\ optional\ benefits|petanque\ voucher\ benefit\ as\ an\ extra|petanque\ voucher\ benefits\ as\ an\ extra|petanque\ voucher\ benefit\ as\ a\ bonus|petanque\ voucher\ benefits\ as\ a\ bonus|petanque\ voucher\ benefit\ where\ applicable|petanque\ voucher\ benefits\ where\ applicable|petanque\ voucher\ benefit\ subject\ to\ availability|petanque\ voucher\ benefits\ subject\ to\ availability|petanque\ voucher\ benefit\ terms\ apply|petanque\ voucher\ benefits\ terms\ apply|petanque\ voucher\ benefit\ at\ no\ extra\ cost|petanque\ voucher\ benefits\ at\ no\ extra\ cost|petanque\ voucher\ benefit\ free\ of\ charge|petanque\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
