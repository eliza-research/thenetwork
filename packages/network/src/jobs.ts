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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boules\ credit\ benefit|boules\ credit\ benefit\ program|boules\ credit\ provided\ benefit|boules\ credit\ allowance\ benefit|boules\ credit\ stipend\ benefit|boules\ credit\ coverage\ benefit|boules\ credit\ perk\ benefit\ program|boules\ credit\ access\ benefit\ program|boules\ credit\ benefit\ provided|employee\ boules\ credit\ benefit|boules\ credit\ benefit\ program\ provided|boules\ credit\ benefits|boules\ credit\ benefit\ included|boules\ credit\ benefit\ package|includes\ boules\ credit\ benefit|free\ boules\ credit\ benefit|boules\ credit\ benefit\-program|boules\-credit\ benefit\-program|boules\ credit\ benefit\ plan|boules\ credit\ benefit\ offered|boules\ credit\ benefits\ program|boules\ credit\-benefit|boules\-credit\ benefit|boules\-credit\-benefit|boules\ credit\-benefit\ program|boules\ credit\ benefits\ package|employee\ boules\ credit\ benefits|boules\ credit\ benefits\ included|boules\-credit\ benefits|boules\ credit\ benefits\ plan|boules\ credit\ benefits\ offered|includes\ boules\ credit\ benefits|free\ boules\ credit\ benefits|a\ boules\ credit\ benefit|the\ boules\ credit\ benefit|\(boules\ credit\ benefit\)|boules\ credit\ benefit\?|boules\ credit\ benefit:|boules\ credit\ benefits\ program\ provided|boules–credit\ benefit|a\ boules\ credit\ benefits|the\ boules\ credit\ benefits|free\ boules\ credit\ benefits\ program|includes\ boules\ credit\ benefit\ program|free\ boules\ credit\ benefit\ program|boules\ credit\ benefit\ available|boules\ credit\ benefits\ available|employee\ boules\ credit\ benefits\ program|our\ boules\ credit\ benefit|with\ boules\ credit\ benefit|boules\ credit–benefit|boules\ credit\ benefit\ for\ employees|boules\ credit\ benefits\ for\ employees|boules\ credit\ benefit\ for\ all\ employees|boules\ credit\ benefits\ for\ all\ employees|boules\ credit\ benefit\ for\ staff|boules\ credit\ benefits\ for\ staff|boules\ credit\ benefit\ for\ all\ staff|boules\ credit\ benefits\ for\ all\ staff|boules—credit\ benefit|boules\ credit—benefit|boules—credit\ benefits|boules\ credit—benefits|boules–credit\ benefits|boules\ credit–benefits|boules\ credit\-benefits|boules\-credit\-benefits|boules\ credit\-benefits\ program|boules\-credit\ benefits\ program|boules\-credit\ benefit\ program|boules\-credit\ benefit\ plan|boules\-credit\ benefits\ plan|boules\ credit\ benefit\ programs|boules\ credit\ benefits\ programs|boules\ credit\ benefits\-program|boules–credit\ benefit\ program|boules—credit\ benefit\ program|a\ boules\ credit\ benefit\ program|the\ boules\ credit\ benefit\ program|a\ boules\ credit\ benefits\ program|boules–credit–benefit|boules–credit–benefits|boules—credit—benefit|boules\ credit\ benefit\ for\ team|boules\ credit\ benefits\ for\ team|boules\ credit\ benefit\ for\ the\ team|boules\ credit\ benefits\ for\ the\ team|including\ boules\ credit\ benefit|including\ boules\ credit\ benefits|includes\ a\ boules\ credit\ benefit|includes\ the\ boules\ credit\ benefit|including\ a\ boules\ credit\ benefit|including\ the\ boules\ credit\ benefit|your\ boules\ credit\ benefit|boules\ credit\ benefit\ packages|boules\ credit\ benefit\ plans|boules\ credit\ benefits\ packages|boules\ credit\ benefits\ plans|boules\ credit\ benefit\ for\ everyone|boules\ credit\ benefits\ for\ everyone|boules\ credit\ benefit\ for\ members|boules\ credit\ benefit\ for\ workers|boules—credit—benefits|boules\ credit\ benefit\ for\ team\ members|boules\ credit\ benefits\ for\ team\ members|boules\ credit\ benefit\ for\ colleagues|boules\ credit\ benefits\ for\ colleagues|boules\ credit\ benefit\ for\ teammates|boules\ credit\ benefits\ for\ teammates|boules\ credit\ benefits\ for\ workers|boules\ credit\ benefit\ for\ all\ workers|boules\ credit\ benefit\ for\ personnel|boules\ credit\ benefits\ for\ personnel|boules\ credit\ benefits\ for\ all\ workers|boules\ credit\ benefit\ for\ all\ colleagues|boules\ credit\ benefit\ for\ all\ teammates|boules\ credit\ benefits\ for\ all\ teammates|boules\ credit\ benefit\ for\ all\ personnel|boules\ credit\ benefits\ for\ all\ personnel|boules\ credit\ benefits\ for\ all\ members|boules\ credit\ benefit\ for\ all\ members|boules\ credit\ benefit\ program\ for\ employees|boules\ credit\ benefits\ program\ for\ employees|boules\ credit\ benefit\ plan\ for\ staff|boules\ credit\ benefits\ plan\ for\ staff|boules\ credit\ benefit\ program\ for\ staff|boules\ credit\ benefit\ plan\ for\ employees|boules\ credit\ benefits\ program\ for\ staff|boules\ credit\ benefits\ plan\ for\ employees|boules\ credit\ benefit\ for\ our\ staff|boules\ credit\ benefits\ for\ our\ staff|boules\ credit\ benefit\ for\ our\ team|boules\ credit\ benefits\ for\ our\ team|boules\ credit\ benefit\ for\ our\ employees|employee\ boules\ credit\ benefit\ program|employee\ boules\ credit\ benefit\ plan|employees\ boules\ credit\ benefit\ program|staff\ boules\ credit\ benefit\ program|monthly\ boules\ credit\ benefit|monthly\ boules\ credit\ benefits|monthly\ boules\ credit\ benefit\ program|monthly\ boules\ credit\ benefits\ program|monthly\ boules\ credit\ benefit\ plan|monthly\ boules\ credit\ benefits\ plan|free\ boules\ credit\ benefit\ plan|free\ boules\ credit\ benefits\ plan|boules\ credit\ benefit\ plan\ provided|boules\ credit\ benefits\ plan\ provided|boules\ credit\ benefit\ package\ provided|our\ boules\ credit\ benefits|boules\-credit\ benefit\ for\ staff|boules\-credit\ benefits\ for\ staff|boules\-credit\ benefit\ for\ employees|boules\-credit\ benefit\ for\ team|boules\-credit\ benefit\ for\ all\ employees|boules\-credit\ benefit\ for\ all\ staff|boules\ credit\ benefit\ for\ contractors|boules\ credit\ benefits\ for\ contractors|boules\ credit\ benefit\ scheme|boules\ credit\ benefits\ scheme|a\ boules\-credit\-benefit|a\ boules\-credit\ benefit|a\ boules\ credit\-benefit|the\ boules\-credit\-benefit|the\ boules\-credit\ benefits|the\ boules\ credit\-benefits|the\ boules\-credit\-benefits|boules\-credit\ benefits\ programs|boules\-credit\-benefits\ programs|boules\ credit\-benefits\ programs|annual\ boules\ credit\ benefit|annual\ boules\ credit\ benefits|annual\ boules\ credit\ benefit\ program|annual\ boules\ credit\ benefit\ plan|boules\ credit\ benefit\ for\ interns|boules\ credit\ benefits\ for\ interns|boules\ credit\ benefit\ program\ for\ interns|generous\ boules\ credit\ benefit|generous\ boules\ credit\ benefits|boules\ credit\ benefit\ for\ you|boules\ credit\ benefits\ for\ you|with\ a\ boules\ credit\ benefit|with\ a\ boules\ credit\ benefits|boules\ credit\ benefit\ program\ for\ team|boules\ credit\ benefits\ program\ for\ team|boules\ credit\ benefit\ plan\ for\ team|boules\ credit\ benefits\ plan\ for\ team|boules\ credit\ benefit\ program\ for\ the\ team|boules\ credit\ benefit\ plan\ for\ the\ team|boules\ credit\ benefit\ program\ for\ our\ team|boules\ credit\ benefit\ plan\ for\ our\ team|boules\ credit\ benefit\ package\ for\ team|boules\ credit\ benefits\ package\ for\ team|boules\ credit\ benefit\ programs\ for\ team|boules\ credit\ benefit\ plans\ for\ team|boules\ credit\ benefit\ for\ new\ hires|boules\ credit\ benefits\ for\ new\ hires|boules\ credit\ benefit\ program\ for\ new\ hires|quarterly\ boules\ credit\ benefit|quarterly\ boules\ credit\ benefits|quarterly\ boules\ credit\ benefit\ program|quarterly\ boules\ credit\ benefit\ plan|boules\ credits\ benefit|boules\ credits\ benefits|boules\ credit\ benefit\ monthly|boules\ credit\ benefits\ monthly|wellness\ boules\ credit\ benefit|boules\ credit\ benefit\.\.\.|boules\ credit\ benefit\ program\ for\ all\ employees|boules\ credit\ benefit\ plan\ for\ all\ staff|boules\ credit\ benefit\ package\ for\ employees|boules\ credit\ benefit\ program\ for\ contractors|boules\ credit\ benefit\ scheme\ for\ employees|boules\ credit\ benefit\ for\ all\ team\ members|boules\ credit\ benefit\ available\ for\ employees|boules\ credit\ benefit\ included\ for\ staff|boules\ credit\ benefit\ stipend|boules\ credit\ benefit\ of\ \$100|boules\ credit\ benefits\ program\ for\ all\ employees|boules\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ boules\ credit\ benefit|free\ monthly\ boules\ credit\ benefits|monthly\ free\ boules\ credit\ benefit|free\ weekly\ boules\ credit\ benefit|free\ annual\ boules\ credit\ benefit|free\ quarterly\ boules\ credit\ benefit|weekly\ boules\ credit\ benefit|weekly\ boules\ credit\ benefits|daily\ boules\ credit\ benefit|daily\ boules\ credit\ benefits|generous\ boules\ credit\ benefit\ program|generous\ boules\ credit\ benefits\ program|generous\ boules\ credit\ benefit\ plan|generous\ boules\ credit\ benefit\ package|monthly\ boules\ credit\ benefit\ package|monthly\ boules\ credit\ benefits\ package|annual\ boules\ credit\ benefit\ package|quarterly\ boules\ credit\ benefit\ package|weekly\ boules\ credit\ benefit\ package|monthly\ boules\ credit\ stipend\ benefit|boules\ credit\ benefit\ entitlement|boules\ credit\ benefits\ entitlement|boules\ credit\ benefit\ offer|boules\ credit\ benefits\ offer|boules\ credit\ benefit\ perk|boules\ credit\ benefits\ perk|boules\ credit\ benefit\ available\ for\ staff|boules\ credit\ benefit\ \(included\)|boules\ credit\ benefits\ \(included\)|free\ boules\ credit\ benefit\ for\ staff|free\ boules\ credit\ benefits\ for\ staff|free\ boules\ credit\ benefit\ for\ employees|free\ boules\ credit\ benefits\ for\ employees|free\ boules\ credit\ benefit\ for\ team|free\ boules\ credit\ benefit\ for\ all\ staff|free\ boules\ credit\ benefit\ for\ our\ staff|free\ boules\ credit\ benefit\ for\ our\ team|our\ boules\ credit\ benefit\ program|our\ boules\ credit\ benefits\ program|our\ boules\ credit\ benefit\ plan|our\ boules\ credit\ benefits\ plan|our\ boules\ credit\ benefit\ package|our\ boules\ credit\ benefits\ package|your\ boules\ credit\ benefit\ program|your\ boules\ credit\ benefit\ plan|boules\ credit\ benefit\ for\ remote\ staff|boules\ credit\ benefits\ for\ remote\ staff|boules\ credit\ benefit\ for\ remote\ employees|boules\ credit\ benefits\ for\ remote\ employees|boules\ credit\ benefit\ for\ remote\ team|boules\ credit\ benefit\ for\ remote\ workers|boules\ credit\ benefit\ for\ remote\ team\ members|remote\ boules\ credit\ benefit|remote\ boules\ credit\ benefits|remote\ boules\ credit\ benefit\ program|boules\ credit\ benefit\ for\ hybrid\ staff|boules\ credit\ benefit\ for\ hybrid\ employees|hybrid\ boules\ credit\ benefit|boules\ credit\ benefit\ for\ on\-site\ staff|staff\ boules\ credit\ benefit|staff\ boules\ credit\ benefits|boules\ credit\ benefit\ schemes|boules\ credit\ benefits\ schemes|boules\ credit\ benefit\ of\ \$50|boules\ credit\ benefits\ of\ \$50|boules\ credit\ benefit\ of\ \$25|boules\ credit\ benefit\ of\ \$200|monthly\ free\ boules\ credit\ benefits|free\ monthly\ boules\ credit\ benefit\ program|with\ boules\ credit\ benefits|with\ the\ boules\ credit\ benefit|with\ the\ boules\ credit\ benefits|our\ boules\ credit\ benefit\ for\ staff|our\ boules\ credit\ benefits\ for\ staff|our\ boules\ credit\ benefit\ for\ employees|our\ boules\ credit\ benefit\ for\ team|your\ boules\ credit\ benefit\ for\ staff|boules\ credit\ benefits\ provided|boules\ credit\ benefit\ provided\ for\ staff|weekly\ boules\ credit\ benefit\ program|weekly\ boules\ credit\ benefits\ program|weekly\ boules\ credit\ benefit\ plan|daily\ boules\ credit\ benefit\ program|boules\ credit\ benefit\ for\ part\-timers|boules\ credit\ benefits\ for\ part\-timers|boules\ credit\ benefit\ for\ part\-time\ staff|boules\ credit\ benefit\ for\ full\-time\ staff|complimentary\ boules\ credit\ benefit|complimentary\ boules\ credit\ benefits|boules\ credit\ benefit\ for\ vendors|boules\ credit\ benefits\ for\ vendors|boules\ credit\ benefit\ onsite|boules\ credit\ benefits\ onsite|boules\ credit\ benefit\ on\-site|boules\ credit\ benefit\ for\ seasonal\ staff|boules\ credit\ benefits\ for\ seasonal\ staff|boules\ credit\ benefit\ for\ temporary\ staff|boules\ credit\ benefits\ for\ temporary\ staff|boules\ credit\ benefit\ for\ contract\ staff|boules\ credit\ benefits\ for\ contract\ staff|boules\ credit\ benefits\ for\ on\-site\ staff|boules\ credit\ benefits\ for\ on\-site\ employees|boules\ credit\ benefits\ for\ hybrid\ staff|boules\ credit\ benefits\ for\ hybrid\ employees|boules\ credit\ benefit\ for\ hybrid\ team|boules\ credit\ benefits\ for\ hybrid\ team|boules\ credit\ benefits\ for\ remote\ workers|boules\ credit\ benefit\ for\ on\-site\ team|boules\ credit\ benefits\ for\ on\-site\ team|boules\ credit\ benefit\ for\ on\-site\ workers|boules\ credit\ benefits\ for\ on\-site\ workers|boules\ credit\ benefit\ included\ for\ everyone|boules\ credit\ benefits\ included\ for\ everyone|boules\ credit\ benefit\ \(free\)|boules\ credit\ benefits\ \(free\)|boules\ credit\ benefit\ for\ seasonal\ employees|boules\ credit\ benefit\ for\ temporary\ employees|seasonal\ boules\ credit\ benefit|temporary\ boules\ credit\ benefit|boules\ credit\ benefit\ for\ seasonal\ workers|boules\ credit\ benefits\ for\ seasonal\ workers|boules\ credit\ benefit\ for\ contract\ workers|boules\ credit\ benefits\ for\ contract\ workers|boules\ credit\ benefit\ for\ hybrid\ workers|boules\ credit\ benefits\ for\ hybrid\ workers|boules\ credit\ benefit\ options|boules\ credit\ benefits\ options|boules\ credit\ benefit\ option|boules\ credit\ benefit\ for\ volunteers|boules\ credit\ benefits\ for\ volunteers|boules\ credit\ benefits\?|boules\ credit\ benefits:|boules\ credit\ benefits\.|boules\ credit\ benefits!|boules\ credit\ benefits\)|boules\ credit\ benefit\ included\ for\ all|employees\ boules\ credit\ benefit|employees\ boules\ credit\ benefits|a\ boules\ credit\ benefit\ for\ employees|a\ boules\ credit\ benefit\ for\ staff|the\ boules\ credit\ benefit\ for\ employees|the\ boules\ credit\ benefit\ for\ staff|boules\ credit\ benefit\ for\ the\ whole\ team|boules\ credit\ benefits\ for\ the\ whole\ team|boules\ credit\ benefit\ for\ everybody|boules\ credit\ benefits\ for\ everybody|paid\ boules\ credit\ benefit|paid\ boules\ credit\ benefits|boules\ credit\ benefit\ reimbursement|boules\ credit\ benefits\ reimbursement|boules\ credit\ benefit\ for\ new\ staff|boules\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ boules\ credit\ benefit|includes\ generous\ boules\ credit\ benefit|boules\ credit\ benefit\ for\ new\ employees|boules\ credit\ benefits\ for\ new\ employees|boules\ credit\ benefit\ for\ all|boules\ credit\ benefits\ for\ all|boules\ credit\ benefit\ for\ the\ staff|boules\ credit\ benefits\ for\ the\ staff|boules\ credit\ benefit\ for\ the\ employees|boules\ credit\ benefits\ for\ the\ employees|boules\ credit\ benefit\ for\ people|boules\ credit\ benefits\ for\ people|boules\ credit\ benefit\ for\ the\ office|boules\ credit\ benefits\ for\ the\ office|offers\ boules\ credit\ benefit|offers\ boules\ credit\ benefits|boules\ credit\ benefit\ at\ no\ cost|boules\ credit\ benefits\ at\ no\ cost|boules\ credit\ benefit\ annually|boules\ credit\ benefits\ annually|boules\ credit\ benefit\ yearly|boules\ credit\ benefits\ yearly|boules\ credit\ benefit\ for\ staff\ members|boules\ credit\ benefits\ for\ staff\ members|boules\ credit\ benefit\ of\ \$75|boules\ credit\ benefit\ of\ \$150|boules\ credit\ benefit\ of\ \$1000|yearly\ boules\ credit\ benefit|yearly\ boules\ credit\ benefits|we\ offer\ a\ boules\ credit\ benefit|we\ offer\ boules\ credit\ benefit|boules\ credit\ benefit\ applies|boules\ credit\ benefits\ apply|boules\ credit\ benefit\ eligibility|boules\ credit\ benefits\ eligibility|boules\ credit\ benefit\ for\ freelancers|boules\ credit\ benefits\ for\ freelancers|boules\ credit\ benefit\ for\ gig\ workers|boules\ credit\ benefit\ for\ shift\ workers|boules\ credit\ benefit\ for\ night\ staff|boules\ credit\ benefit\ for\ weekend\ staff|boules\ credit\ benefit\ for\ hourly\ staff|boules\ credit\ benefit\ for\ managers|boules\ credit\ benefit\ for\ directors|boules\ credit\ benefit\ for\ drivers|boules\ credit\ benefit\ for\ nurses|boules\ credit\ benefit\ for\ trainees|boules\ credit\ benefit\ for\ part\-time\ workers|boules\ credit\ benefits\ for\ part\-time\ workers|boules\ credit\ benefit\ for\ full\-time\ workers|boules\ credit\ benefits\ for\ full\-time\ workers|boules\ credit\ benefit\ for\ our\ contractors|boules\ credit\ benefits\ for\ our\ contractors|boules\ credit\ benefit\ of\ \$250|boules\ credit\ benefit\ of\ \$300|boules\ credit\ benefit\ worth\ \$100|boules\ credit\ benefit\ worth\ \$500|boules\ credit\ benefit\ up\ to\ \$100|boules\ credit\ benefits\ up\ to\ \$100|boules\ credit\ benefit\ \(monthly\)|boules\ credit\ benefits\ \(monthly\)|boules\ credit\ benefit\ \(remote\)|boules\ credit\ benefit\ \(for\ employees\)|boules\ credit\ benefit\ subsidy|boules\ credit\ benefit\ discount|boules\ credit\ benefit\ voucher|subsidized\ boules\ credit\ benefit|subsidized\ boules\ credit\ benefits|company\ boules\ credit\ benefit|company\ boules\ credit\ benefits|boules\ credit\ benefit\ –\ program|boules\ credit\ benefit\ –\ included|boules\ credit\ benefit!!|boules\ credit\ benefits!!|boules\ credit\ benefit!\?|boules\ credit\ benefit\ for\ students|boules\ credit\ benefits\ for\ students|boules\ credit\ benefit\ for\ learners|boules\ credit\ benefits\ for\ learners|boules\ credit\ benefit\ for\ pupils|boules\ credit\ benefit\ for\ teachers|boules\ credit\ benefit\ for\ parents|boules\ credit\ benefit\ for\ graduates|boules\ credit\ benefit\ for\ alumni|boules\ credit\ benefit\ for\ a\ student|student\ boules\ credit\ benefit|student\ boules\ credit\ benefits|boules\ credit\ benefit\ credit|boules\ credit\ benefits\ credit|boules\ credit\ benefit\ credits|boules\ credit\ benefit\ worth\ \$250|boules\ credit\ benefits\ worth\ \$250|boules\ credit\ benefit\ worth\ \$50|boules\ credit\ benefit\ worth\ \$200|boules\ credit\ benefit\ worth\ \$75|boules\ credit\ benefit\ worth\ \$150|boules\ credit\ benefit\ of\ \$500|boules\ credit\ benefits\ of\ \$500|boules\ credit\ benefit\ up\ to\ \$250|boules\ credit\ benefits\ up\ to\ \$250|boules\ credit\ benefit\ allowance|boules\ credit\ benefits\ allowance|boules\ credit\ benefit\ cashback|boules\ credit\ benefit\ rebate|boules\ credit\ benefit\ refund|boules\ credit\ benefit\-programs|boules\ credit\ benefits\-programs|boules\ credit\ benefit\-plans|boules\ credit\ benefit\-packages|boules\ credit\ benefit–program|boules\ credit\ benefit–programs|boules\ credit\ benefit–plan|boules\ credit\ benefit–plans|boules\ credit\ benefit–package|boules\ credit\ benefit–packages|boules\ credit\ benefits–program|boules\ credit\ benefits–programs|boules\ credit\ benefit—program|boules\ credit\ benefit—programs|boules\ credit\ benefit—plan|boules\ credit\ benefit—package|boules\ credit\ benefit\ \(staff\)|boules\ credit\ benefits\ \(staff\)|boules\ credit\ benefit\ \(employees\)|boules\ credit\ benefit\ \(team\)|boules\ credit\ benefit\ \(all\ staff\)|boules\ credit\ benefit\ \(everyone\)|boules\ credit\ benefit\ \(for\ staff\)|no\ boules\ credit\ benefit|no\ boules\ credit\ benefits|boules\ credit\ benefit\ policy|boules\ credit\ benefits\ policy|boules\ credit\ benefit\ policies|boules\ credit\ benefits–plan|boules\ credit\ benefits–plans|boules\ credit\ benefits–package|boules\ credit\ benefits–packages|boules\ credit\ benefits—program|boules\ credit\ benefits—programs|boules\ credit\ benefits—plan|boules\ credit\ benefits—plans|boules\ credit\ benefits—package|boules\ credit\ benefits—packages|boules\ credit\ benefit—plans|boules\ credit\ benefit—packages|boules\ credit\ benefit\-perk|boules\ credit\ benefit\-perks|boules\ credit\ benefits\-perk|boules\ credit\ benefit\-scheme|boules\ credit\ benefit\-schemes|boules\ credit\ benefit\-option|boules\ credit\ benefit\-options|boules\ credit\ benefit\-policy|boules\ credit\ benefit\-policies|boules\ credit\ benefit\-entitlement|boules\ credit\ benefit\-reimbursement|boules\ credit\ benefit\-stipend|boules\ credit\ benefit\-allowance|a\ boules\ credit\ benefit\ plan|a\ boules\ credit\ benefit\ plans|a\ boules\ credit\ benefit\ package|a\ boules\ credit\ benefit\ packages|a\ boules\ credit\ benefits\ plan|a\ boules\ credit\ benefits\ package|a\ boules\ credit\ benefit\ perk|a\ boules\ credit\ benefit\ scheme|a\ boules\ credit\ benefit\ policy|the\ boules\ credit\ benefit\ plan|the\ boules\ credit\ benefit\ package|the\ boules\ credit\ benefits\ plan|the\ boules\ credit\ benefits\ package|the\ boules\ credit\ benefit\ perk|the\ boules\ credit\ benefit\ scheme|boules\ credit\ benefit\ today|boules\ credit\ benefits\ today|boules\ credit\ benefit\ now|boules\ credit\ benefits\ now|boules\ credit\ benefit\ plan\ today|boules\ credit\ benefit\ program\ today|boules\ credit\ benefit\ of\ \$400|boules\ credit\ benefits\ of\ \$400|boules\ credit\ benefit\ worth\ \$400|boules\ credit\ benefits\ worth\ \$400|boules\ credit\ benefit\ up\ to\ \$400|boules\ credit\ benefits\ up\ to\ \$400|boules\ credit\ benefit\ of\ \$600|boules\ credit\ benefits\ of\ \$600|boules\ credit\ benefit\ worth\ \$600|boules\ credit\ benefits\ worth\ \$600|boules\ credit\ benefit\ up\ to\ \$600|boules\ credit\ benefits\ up\ to\ \$600|boules\ credit\ benefit\ of\ \$800|boules\ credit\ benefits\ of\ \$800|boules\ credit\ benefit\ worth\ \$800|boules\ credit\ benefits\ worth\ \$800|boules\ credit\ benefit\ up\ to\ \$800|boules\ credit\ benefits\ up\ to\ \$800|boules\ credit\ benefit\ for\ dads|boules\ credit\ benefits\ for\ dads|boules\ credit\ benefit\ for\ fathers|boules\ credit\ benefits\ for\ fathers|boules\ credit\ benefits\ for\ parents|boules\ credit\ benefit\ for\ crew|boules\ credit\ benefits\ for\ crew|boules\ credit\ benefit\ for\ aides|boules\ credit\ benefits\ for\ aides|boules\ credit\ benefit\ for\ temps|boules\ credit\ benefits\ for\ temps|boules\ credit\ benefit\ for\ helpers|boules\ credit\ benefits\ for\ helpers|boules\ credit\ benefit\ for\ apprentices|boules\ credit\ benefits\ for\ apprentices|boules\ credit\ benefit\ for\ applicants|boules\ credit\ benefits\ for\ applicants|boules\ credit\ benefit\ for\ candidates|boules\ credit\ benefits\ for\ candidates|boules\ credit\ benefit\ for\ executives|boules\ credit\ benefits\ for\ executives|boules\ credit\ benefit\ bonus|boules\ credit\ benefits\ bonus|boules\ credit\ benefit\ grant|boules\ credit\ benefits\ grant|boules\ credit\ benefit\ points|boules\ credit\ benefits\ points|boules\ credit\ benefit\ reward|boules\ credit\ benefits\ reward|boules\ credit\ benefit\ coverage|boules\ credit\ benefits\ coverage|boules\ credit\ benefit\ fund|boules\ credit\ benefits\ fund|boules\ credit\ benefit\ support|boules\ credit\ benefits\ support|additional\ boules\ credit\ benefit|additional\ boules\ credit\ benefits|extra\ boules\ credit\ benefit|extra\ boules\ credit\ benefits|boules\ credit\ benefit\ \$400|boules\ credit\ benefits\ \$400|boules\ credit\ benefit\ \$600|boules\ credit\ benefits\ \$600|boules\ credit\ benefit\ \$800|boules\ credit\ benefits\ \$800|boules\ credit\ benefit\ \$900|boules\ credit\ benefits\ \$900|boules\ credit\ benefit\ of\ \$900|boules\ credit\ benefits\ of\ \$900|boules\ credit\ benefit\ worth\ \$900|boules\ credit\ benefits\ worth\ \$900|boules\ credit\ benefit\ up\ to\ \$900|boules\ credit\ benefits\ up\ to\ \$900|boules\ credit\ benefit\ for\ moms|boules\ credit\ benefits\ for\ moms|boules\ credit\ benefit\ for\ mothers|boules\ credit\ benefits\ for\ mothers|boules\ credit\ benefit\ for\ kids|boules\ credit\ benefits\ for\ kids|boules\ credit\ benefit\ for\ children|boules\ credit\ benefits\ for\ children|boules\ credit\ benefit\ for\ seniors|boules\ credit\ benefits\ for\ seniors|boules\ credit\ benefit\ for\ retirees|boules\ credit\ benefits\ for\ retirees|boules\ credit\ benefit\ for\ veterans|boules\ credit\ benefits\ for\ veterans|boules\ credit\ benefit\ for\ spouses|boules\ credit\ benefits\ for\ spouses|boules\ credit\ benefit\ for\ partners|boules\ credit\ benefits\ for\ partners|boules\ credit\ benefit\ for\ families|boules\ credit\ benefits\ for\ families|boules\ credit\ benefit\ for\ dependents|boules\ credit\ benefits\ for\ dependents|boules\ credit\ benefit\ card|boules\ credit\ benefits\ card|boules\ credit\ benefit\ pass|boules\ credit\ benefits\ pass|boules\ credit\ benefit\ access|boules\ credit\ benefits\ access|boules\ credit\ benefit\ entry|boules\ credit\ benefits\ entry|boules\ credit\ benefit\ \$1000|boules\ credit\ benefits\ \$1000|boules\ credit\ benefit\ worth\ \$1000|boules\ credit\ benefits\ worth\ \$1000|boules\ credit\ benefit\ up\ to\ \$1000|boules\ credit\ benefits\ up\ to\ \$1000|boules\ credit\ benefit\ \$125|boules\ credit\ benefits\ \$125|boules\ credit\ benefit\ \$175|boules\ credit\ benefits\ \$175|boules\ credit\ benefit\ for\ grandparents|boules\ credit\ benefits\ for\ grandparents|boules\ credit\ benefit\ for\ toddlers|boules\ credit\ benefits\ for\ toddlers|boules\ credit\ benefit\ for\ infants|boules\ credit\ benefits\ for\ infants|boules\ credit\ benefit\ for\ babies|boules\ credit\ benefits\ for\ babies|boules\ credit\ benefit\ for\ teens|boules\ credit\ benefits\ for\ teens|boules\ credit\ benefit\ for\ teenagers|boules\ credit\ benefits\ for\ teenagers|boules\ credit\ benefit\ for\ adults|boules\ credit\ benefits\ for\ adults|boules\ credit\ benefit\ for\ women|boules\ credit\ benefits\ for\ women|boules\ credit\ benefit\ for\ men|boules\ credit\ benefits\ for\ men|boules\ credit\ benefit\ for\ girls|boules\ credit\ benefits\ for\ girls|boules\ credit\ benefit\ for\ boys|boules\ credit\ benefits\ for\ boys|boules\ credit\ benefit\ ticket|boules\ credit\ benefits\ ticket|boules\ credit\ benefits\ voucher|boules\ credit\ benefit\ membership|boules\ credit\ benefits\ membership|boules\ credit\ benefit\ subscription|boules\ credit\ benefits\ subscription|boules\ credit\ benefit\ \$1500|boules\ credit\ benefits\ \$1500|boules\ credit\ benefit\ worth\ \$1500|boules\ credit\ benefits\ worth\ \$1500|boules\ credit\ benefit\ up\ to\ \$1500|boules\ credit\ benefits\ up\ to\ \$1500|boules\ credit\ benefit\ \$225|boules\ credit\ benefits\ \$225|boules\ credit\ benefit\ \$275|boules\ credit\ benefits\ \$275|boules\ credit\ benefit\ is\ included|boules\ credit\ benefits\ are\ included|boules\ credit\ benefit\ is\ provided|boules\ credit\ benefits\ are\ provided|boules\ credit\ benefit\ \-\ included|boules\ credit\ benefits\ \-\ included|boules\ credit\ benefit\ \-\ provided|boules\ credit\ benefits\ \-\ provided|a\ monthly\ boules\ credit\ benefit|a\ monthly\ boules\ credit\ benefits|the\ monthly\ boules\ credit\ benefit|boules\ credit\ benefit\ per\ month|boules\ credit\ benefits\ per\ month|boules\ credit\ benefit\ per\ year|boules\ credit\ benefits\ per\ year|boules\ credit\ benefit\ \(worth\ \$100\)|boules\ credit\ benefits\ \(worth\ \$100\)|boules\ credit\ benefit\ \&\ more|boules\ credit\ benefits\ \&\ more|boules\ credit\ benefit\ from\ day\ one|boules\ credit\ benefits\ from\ day\ one|boules\ credit\ benefit\ for\ every\ employee|boules\ credit\ benefits\ for\ every\ employee|boules\ credit\ benefit\ for\ each\ employee|boules\ credit\ benefits\ for\ each\ employee|boules\ credit\ benefit\ for\ every\ worker|boules\ credit\ benefits\ for\ every\ worker|boules\ credit\ benefit\ for\ each\ worker|boules\ credit\ benefits\ for\ each\ worker|boules\ credit\ benefit\ for\ employee|boules\ credit\ benefits\ for\ employee|boules\ credit\ benefit\ for\ worker|boules\ credit\ benefits\ for\ worker|boules\ credit\ benefit\ for\ all\ the\ staff|boules\ credit\ benefits\ for\ all\ the\ staff|boules\ credit\ benefit\ for\ all\ the\ employees|boules\ credit\ benefits\ for\ all\ the\ employees|boules\ credit\ benefit\ perks|boules\ credit\ benefits\ perks|boules\ credit\ benefit\ weekly|boules\ credit\ benefits\ weekly|boules\ credit\ benefit\ \$700|boules\ credit\ benefits\ \$700|boules\ credit\ benefit\ \$500|boules\ credit\ benefits\ \$500|boules\ credit\ benefit\ worth\ \$950|boules\ credit\ benefits\ worth\ \$950|boules\ credit\ benefit\ worth\ \$700|boules\ credit\ benefits\ worth\ \$700|boules\ credit\ benefit\ up\ to\ \$700|boules\ credit\ benefits\ up\ to\ \$700|boules\ credit\ benefit\ for\ sons|boules\ credit\ benefits\ for\ sons|boules\ credit\ benefit\ for\ daughters|boules\ credit\ benefits\ for\ daughters|boules\ credit\ benefit\ for\ siblings|boules\ credit\ benefits\ for\ siblings|boules\ credit\ benefit\ for\ brothers|boules\ credit\ benefits\ for\ brothers|boules\ credit\ benefit\ for\ sisters|boules\ credit\ benefits\ for\ sisters|boules\ credit\ benefit\ for\ husbands|boules\ credit\ benefits\ for\ husbands|boules\ credit\ benefit\ for\ wives|boules\ credit\ benefits\ for\ wives|boules\ credit\ benefit\ for\ grandchildren|boules\ credit\ benefits\ for\ grandchildren|boules\ credit\ benefit\ for\ nieces|boules\ credit\ benefits\ for\ nieces|boules\ credit\ benefit\ for\ nephews|boules\ credit\ benefits\ for\ nephews|boules\ credit\ benefit\ for\ uncles|boules\ credit\ benefits\ for\ uncles|boules\ credit\ benefit\ for\ aunts|boules\ credit\ benefits\ for\ aunts|boules\ credit\ benefit\ for\ cousins|boules\ credit\ benefits\ for\ cousins|boules\ credit\ benefit\ wallet|boules\ credit\ benefits\ wallet|boules\ credit\ benefit\ gift|boules\ credit\ benefits\ gift|boules\ credit\ benefit\ coupon|boules\ credit\ benefits\ coupon|boules\ credit\ benefit\ deal|boules\ credit\ benefits\ deal|boules\ credit\ benefit\ credit\ card|boules\ credit\ benefits\ credit\ card|boules\ credit\ benefit\ gift\ card|boules\ credit\ benefits\ gift\ card|boules\ credit\ benefit\ \$2000|boules\ credit\ benefits\ \$2000|boules\ credit\ benefit\ worth\ \$2000|boules\ credit\ benefits\ worth\ \$2000|boules\ credit\ benefit\ up\ to\ \$2000|boules\ credit\ benefits\ up\ to\ \$2000|boules\ credit\ benefit\ \$325|boules\ credit\ benefits\ \$325|boules\ credit\ benefit\ \$375|boules\ credit\ benefits\ \$375|boules\ credit\ benefit…|boules\ credit\ benefits…|boules\ credit\ benefit\ …|boules\ credit\ benefits\ …|boules\ credit\ benefit\-|boules\ credit\ benefits\-|boules\ credit\ benefit\ \-|boules\ credit\ benefits\ \-|boules\ credit\ benefit–|boules\ credit\ benefits–|boules\ credit\ benefit—|boules\ credit\ benefits—|boules\ credit\ benefit\ wallet\ for\ employees|boules\ credit\ benefits\ wallet\ for\ employees|boules\ credit\ benefit\ wallet\ for\ staff|boules\ credit\ benefits\ wallet\ for\ staff|boules\ credit\ benefit\ for\ in\-laws|boules\ credit\ benefits\ for\ in\-laws|boules\ credit\ benefit\ for\ stepchildren|boules\ credit\ benefits\ for\ stepchildren|boules\ credit\ benefit\ for\ stepkids|boules\ credit\ benefits\ for\ stepkids|boules\ credit\ benefit\ for\ foster\ children|boules\ credit\ benefits\ for\ foster\ children|boules\ credit\ benefit\ for\ adopted\ children|boules\ credit\ benefits\ for\ adopted\ children|boules\ credit\ benefit\ for\ godchildren|boules\ credit\ benefits\ for\ godchildren|boules\ credit\ benefit\ for\ grandsons|boules\ credit\ benefits\ for\ grandsons|boules\ credit\ benefit\ for\ granddaughters|boules\ credit\ benefits\ for\ granddaughters|boules\ credit\ benefit\ for\ great\-grandchildren|boules\ credit\ benefits\ for\ great\-grandchildren|boules\ credit\ benefit\ for\ parents\-in\-law|boules\ credit\ benefits\ for\ parents\-in\-law|boules\ credit\ benefit\ for\ mothers\-in\-law|boules\ credit\ benefits\ for\ mothers\-in\-law|boules\ credit\ benefit\ for\ fathers\-in\-law|boules\ credit\ benefits\ for\ fathers\-in\-law|boules\ credit\ benefit\ for\ sisters\-in\-law|boules\ credit\ benefits\ for\ sisters\-in\-law|boules\ credit\ benefit\ for\ brothers\-in\-law|boules\ credit\ benefits\ for\ brothers\-in\-law|boules\ credit\ benefit\ check|boules\ credit\ benefits\ check|boules\ credit\ benefit\ payout|boules\ credit\ benefits\ payout|boules\ credit\ benefit\ app|boules\ credit\ benefits\ app|boules\ credit\ benefit\ portal|boules\ credit\ benefits\ portal|boules\ credit\ benefit\ account|boules\ credit\ benefits\ account|boules\ credit\ benefit\ balance|boules\ credit\ benefits\ balance|boules\ credit\ benefit\ \$2500|boules\ credit\ benefits\ \$2500|boules\ credit\ benefit\ worth\ \$2500|boules\ credit\ benefits\ worth\ \$2500|boules\ credit\ benefit\ up\ to\ \$2500|boules\ credit\ benefits\ up\ to\ \$2500|boules\ credit\ benefit\ \$100|boules\ credit\ benefits\ \$100|boules\ credit\ benefit\ \$425|boules\ credit\ benefits\ \$425|boules\ credit\ benefit\ \$475|boules\ credit\ benefits\ \$475|boules\ credit\ benefit\ each\ month|boules\ credit\ benefits\ each\ month|boules\ credit\ benefit\ every\ month|boules\ credit\ benefits\ every\ month|boules\ credit\ benefit\ each\ year|boules\ credit\ benefits\ each\ year|boules\ credit\ benefit\ every\ year|boules\ credit\ benefits\ every\ year|boules\ credit\ benefit\ each\ week|boules\ credit\ benefits\ each\ week|boules\ credit\ benefit\ every\ week|boules\ credit\ benefits\ every\ week|boules\ credit\ benefit\ each\ day|boules\ credit\ benefits\ each\ day|boules\ credit\ benefit\ every\ day|boules\ credit\ benefits\ every\ day|boules\ credit\ benefit\ per\ week|boules\ credit\ benefits\ per\ week|boules\ credit\ benefit\ per\ day|boules\ credit\ benefits\ per\ day|boules\ credit\ benefit;|boules\ credit\ benefits;|boules\ credit\ benefit,|boules\ credit\ benefits,|boules\ credit\ benefit\ check\ for\ employees|boules\ credit\ benefits\ check\ for\ employees|boules\ credit\ benefit\ account\ for\ staff|boules\ credit\ benefits\ account\ for\ staff|free\ boules\ credit\ benefits\ for\ all\ staff|free\ boules\ credit\ benefit\ for\ all\ employees|free\ boules\ credit\ benefits\ for\ all\ employees|free\ boules\ credit\ benefits\ for\ team|free\ boules\ credit\ benefit\ for\ volunteers|free\ boules\ credit\ benefits\ for\ volunteers|free\ boules\ credit\ benefit\ for\ workers|free\ boules\ credit\ benefits\ for\ workers|free\ boules\ credit\ benefit\ for\ everyone|free\ boules\ credit\ benefits\ for\ everyone|free\ boules\ credit\ benefit\ for\ team\ members|free\ boules\ credit\ benefits\ for\ team\ members|free\ boules\ credit\ benefit\ for\ colleagues|free\ boules\ credit\ benefits\ for\ colleagues|includes\ boules\ credit\ benefit\ for\ staff|includes\ boules\ credit\ benefits\ for\ staff|includes\ boules\ credit\ benefit\ for\ employees|includes\ boules\ credit\ benefits\ for\ employees|includes\ boules\ credit\ benefit\ for\ all\ staff|includes\ boules\ credit\ benefits\ for\ all\ staff|includes\ boules\ credit\ benefit\ for\ all\ employees|includes\ boules\ credit\ benefits\ for\ all\ employees|includes\ boules\ credit\ benefit\ for\ team|includes\ boules\ credit\ benefits\ for\ team|includes\ boules\ credit\ benefit\ for\ volunteers|includes\ boules\ credit\ benefits\ for\ volunteers|includes\ boules\ credit\ benefit\ for\ workers|includes\ boules\ credit\ benefits\ for\ workers|includes\ boules\ credit\ benefit\ for\ everyone|includes\ boules\ credit\ benefits\ for\ everyone|includes\ boules\ credit\ benefit\ for\ team\ members|includes\ boules\ credit\ benefits\ for\ team\ members|includes\ boules\ credit\ benefit\ for\ colleagues|includes\ boules\ credit\ benefits\ for\ colleagues|with\ boules\ credit\ benefit\ for\ staff|with\ boules\ credit\ benefits\ for\ staff|with\ boules\ credit\ benefit\ for\ employees|with\ boules\ credit\ benefits\ for\ employees|with\ boules\ credit\ benefit\ for\ all\ staff|with\ boules\ credit\ benefits\ for\ all\ staff|with\ boules\ credit\ benefit\ for\ all\ employees|with\ boules\ credit\ benefits\ for\ all\ employees|with\ boules\ credit\ benefit\ for\ team|with\ boules\ credit\ benefits\ for\ team|with\ boules\ credit\ benefit\ for\ volunteers|with\ boules\ credit\ benefits\ for\ volunteers|with\ boules\ credit\ benefit\ for\ workers|with\ boules\ credit\ benefits\ for\ workers|with\ boules\ credit\ benefit\ for\ everyone|with\ boules\ credit\ benefits\ for\ everyone|with\ boules\ credit\ benefit\ for\ team\ members|with\ boules\ credit\ benefits\ for\ team\ members|with\ boules\ credit\ benefit\ for\ colleagues|with\ boules\ credit\ benefits\ for\ colleagues|our\ boules\ credit\ benefits\ for\ employees|our\ boules\ credit\ benefit\ for\ all\ staff|our\ boules\ credit\ benefits\ for\ all\ staff|our\ boules\ credit\ benefit\ for\ all\ employees|our\ boules\ credit\ benefits\ for\ all\ employees|our\ boules\ credit\ benefits\ for\ team|our\ boules\ credit\ benefit\ for\ volunteers|our\ boules\ credit\ benefits\ for\ volunteers|our\ boules\ credit\ benefit\ for\ workers|our\ boules\ credit\ benefits\ for\ workers|our\ boules\ credit\ benefit\ for\ everyone|our\ boules\ credit\ benefits\ for\ everyone|our\ boules\ credit\ benefit\ for\ team\ members|our\ boules\ credit\ benefits\ for\ team\ members|our\ boules\ credit\ benefit\ for\ colleagues|our\ boules\ credit\ benefits\ for\ colleagues|your\ boules\ credit\ benefits\ for\ staff|your\ boules\ credit\ benefit\ for\ employees|your\ boules\ credit\ benefits\ for\ employees|your\ boules\ credit\ benefit\ for\ all\ staff|your\ boules\ credit\ benefits\ for\ all\ staff|your\ boules\ credit\ benefit\ for\ all\ employees|your\ boules\ credit\ benefits\ for\ all\ employees|your\ boules\ credit\ benefit\ for\ team|your\ boules\ credit\ benefits\ for\ team|your\ boules\ credit\ benefit\ for\ volunteers|your\ boules\ credit\ benefits\ for\ volunteers|your\ boules\ credit\ benefit\ for\ workers|your\ boules\ credit\ benefits\ for\ workers|your\ boules\ credit\ benefit\ for\ everyone|your\ boules\ credit\ benefits\ for\ everyone|your\ boules\ credit\ benefit\ for\ team\ members|your\ boules\ credit\ benefits\ for\ team\ members|your\ boules\ credit\ benefit\ for\ colleagues|your\ boules\ credit\ benefits\ for\ colleagues|boules\ credit\ benefit\ for\ widows|boules\ credit\ benefits\ for\ widows|boules\ credit\ benefit\ for\ widowers|boules\ credit\ benefits\ for\ widowers|boules\ credit\ benefit\ for\ orphans|boules\ credit\ benefits\ for\ orphans|boules\ credit\ benefit\ for\ foster\ parents|boules\ credit\ benefits\ for\ foster\ parents|boules\ credit\ benefit\ for\ single\ parents|boules\ credit\ benefits\ for\ single\ parents|boules\ credit\ benefit\ for\ new\ parents|boules\ credit\ benefits\ for\ new\ parents|boules\ credit\ benefit\ for\ expecting\ mothers|boules\ credit\ benefits\ for\ expecting\ mothers|boules\ credit\ benefit\ for\ pregnant\ women|boules\ credit\ benefits\ for\ pregnant\ women|boules\ credit\ benefit\ helpline|boules\ credit\ benefits\ helpline|boules\ credit\ benefit\ hotline|boules\ credit\ benefits\ hotline|boules\ credit\ benefit\ center|boules\ credit\ benefits\ center|boules\ credit\ benefit\ centre|boules\ credit\ benefits\ centre|boules\ credit\ benefit\ office|boules\ credit\ benefits\ office|boules\ credit\ benefit\ desk|boules\ credit\ benefits\ desk|boules\ credit\ benefit\ line|boules\ credit\ benefits\ line|boules\ credit\ benefit\ \$3000|boules\ credit\ benefits\ \$3000|boules\ credit\ benefit\ worth\ \$3000|boules\ credit\ benefits\ worth\ \$3000|boules\ credit\ benefit\ up\ to\ \$3000|boules\ credit\ benefits\ up\ to\ \$3000|boules\ credit\ benefit\ \$525|boules\ credit\ benefits\ \$525|boules\ credit\ benefit\ \$575|boules\ credit\ benefits\ \$575|boules\ credit\ benefit\ twice\ a\ month|boules\ credit\ benefits\ twice\ a\ month|boules\ credit\ benefit\ twice\ a\ year|boules\ credit\ benefits\ twice\ a\ year|boules\ credit\ benefit\ once\ a\ month|boules\ credit\ benefits\ once\ a\ month|boules\ credit\ benefit\ once\ a\ year|boules\ credit\ benefits\ once\ a\ year|boules\ credit\ benefit\.\.|boules\ credit\ benefits\.\.|free\ boules\-credit\ benefit|free\ boules\-credit\ benefits|includes\ boules\-credit\ benefit|includes\ boules\-credit\ benefits|with\ boules\-credit\ benefit|with\ boules\-credit\ benefits|our\ boules\-credit\ benefit|our\ boules\-credit\ benefits|your\ boules\-credit\ benefit|your\ boules\-credit\ benefits|a\ boules\-credit\ benefits|the\ boules\-credit\ benefit|monthly\ boules\-credit\ benefit|monthly\ boules\-credit\ benefits|annual\ boules\-credit\ benefit|annual\ boules\-credit\ benefits|generous\ boules\-credit\ benefit|generous\ boules\-credit\ benefits|paid\ boules\-credit\ benefit|paid\ boules\-credit\ benefits|boules\-credit\ benefits\ for\ employees|boules\-credit\ benefits\ for\ all\ staff|boules\-credit\ benefits\ for\ all\ employees|boules\-credit\ benefits\ for\ team|boules\-credit\ benefit\ for\ volunteers|boules\-credit\ benefits\ for\ volunteers|boules\-credit\ benefit\ for\ workers|boules\-credit\ benefits\ for\ workers|boules\-credit\ benefit\ for\ everyone|boules\-credit\ benefits\ for\ everyone|boules\-credit\ benefit\ for\ team\ members|boules\-credit\ benefits\ for\ team\ members|boules\-credit\ benefit\ for\ colleagues|boules\-credit\ benefits\ for\ colleagues|boules\-credit\ benefit\ for\ contractors|boules\-credit\ benefits\ for\ contractors|boules\-credit\ benefit\ for\ interns|boules\-credit\ benefits\ for\ interns|boules\-credit\ benefit\ package|boules\-credit\ benefits\ package|boules\-credit\ benefit\ scheme|boules\-credit\ benefits\ scheme|boules\-credit\ benefit\ policy|boules\-credit\ benefits\ policy|boules\-credit\ benefit\ perk|boules\-credit\ benefits\ perk|boules\-credit\ benefit\ options|boules\-credit\ benefits\ options|boules\ credit\ benefit\ \$3500|boules\ credit\ benefits\ \$3500|boules\ credit\ benefit\ worth\ \$3500|boules\ credit\ benefits\ worth\ \$3500|boules\ credit\ benefit\ up\ to\ \$3500|boules\ credit\ benefits\ up\ to\ \$3500|boules\ credit\ benefit\ \$625|boules\ credit\ benefits\ \$625|boules\ credit\ benefit\ \$675|boules\ credit\ benefits\ \$675|boules\ credit\ benefit\ for\ stepparents|boules\ credit\ benefits\ for\ stepparents|boules\ credit\ benefit\ for\ stepmothers|boules\ credit\ benefits\ for\ stepmothers|boules\ credit\ benefit\ for\ stepfathers|boules\ credit\ benefits\ for\ stepfathers|boules\ credit\ benefit\ for\ godparents|boules\ credit\ benefits\ for\ godparents|boules\ credit\ benefit\ for\ godmothers|boules\ credit\ benefits\ for\ godmothers|boules\ credit\ benefit\ for\ godfathers|boules\ credit\ benefits\ for\ godfathers|boules\ credit\ benefit\ for\ boyfriends|boules\ credit\ benefits\ for\ boyfriends|boules\ credit\ benefit\ for\ girlfriends|boules\ credit\ benefits\ for\ girlfriends|boules\ credit\ benefit\ marketplace|boules\ credit\ benefits\ marketplace|boules\ credit\ benefit\ store|boules\ credit\ benefits\ store|boules\ credit\ benefit\ shop|boules\ credit\ benefits\ shop|boules\ credit\ benefit\ catalog|boules\ credit\ benefits\ catalog|boules\ credit\ benefit\ catalogue|boules\ credit\ benefits\ catalogue|boules\ credit\ benefit\ directory|boules\ credit\ benefits\ directory|boules\ credit\ benefit\ guide|boules\ credit\ benefits\ guide|boules\ credit\ benefit\ handbook|boules\ credit\ benefits\ handbook|boules\ credit\ benefit\ every\ other\ month|boules\ credit\ benefits\ every\ other\ month|boules\ credit\ benefit\ every\ other\ year|boules\ credit\ benefits\ every\ other\ year|boules\ credit\ benefit\ every\ other\ week|boules\ credit\ benefits\ every\ other\ week|boules\ credit\ benefit\ twice\ weekly|boules\ credit\ benefits\ twice\ weekly|boules\ credit\ benefit\ twice\ monthly|boules\ credit\ benefits\ twice\ monthly|boules\ credit\ benefit\ twice\ yearly|boules\ credit\ benefits\ twice\ yearly|boules\ credit\ benefit\ once\ weekly|boules\ credit\ benefits\ once\ weekly|boules\ credit\ benefits\.\.\.|"boules\ credit\ benefit"|"boules\ credit\ benefits"|'boules\ credit\ benefit'|'boules\ credit\ benefits'|“boules\ credit\ benefit”|“boules\ credit\ benefits”|‘boules\ credit\ benefit’|‘boules\ credit\ benefits’|\[boules\ credit\ benefit\]|\[boules\ credit\ benefits\]|\{boules\ credit\ benefit\}|\{boules\ credit\ benefits\}|«boules\ credit\ benefit»|«boules\ credit\ benefits»|\(boules\ credit\ benefit|\(boules\ credit\ benefits|\[boules\ credit\ benefit|\[boules\ credit\ benefits|boules​\ credit\ benefit|boules​\ credit\ benefits|boules\ credit\ bene​fit|boules\ credit\ bene​fits|boules‌\ credit\ benefit|boules‌\ credit\ benefits|boules\ credit\ bene‌fit|boules\ credit\ bene‌fits|boules‍\ credit\ benefit|boules‍\ credit\ benefits|boules\ credit\ bene‍fit|boules\ credit\ bene‍fits|boules­\ credit\ benefit|boules­\ credit\ benefits|boules\ credit\ bene­fit|boules\ credit\ bene­fits|boules⁠\ credit\ benefit|boules⁠\ credit\ benefits|boules\ credit\ bene⁠fit|boules\ credit\ bene⁠fits|boules﻿\ credit\ benefit|boules﻿\ credit\ benefits|boules\ credit\ bene﻿fit|boules\ credit\ bene﻿fits|boules\ credit\ benefit\ \&\ perks|boules\ credit\ benefits\ \&\ perks|boules\ credit\ benefit\ \+\ perks|boules\ credit\ benefits\ \+\ perks|boules\ credit\ benefit\ \&\ benefits|boules\ credit\ benefits\ \&\ benefits|boules\ credit\ benefit\ \+\ benefits|boules\ credit\ benefits\ \+\ benefits|boules\ credit\ benefit\ \&\ extras|boules\ credit\ benefits\ \&\ extras|boules\ credit\ benefit\ \+\ extras|boules\ credit\ benefits\ \+\ extras|plus\ boules\ credit\ benefit|plus\ boules\ credit\ benefits|plus\ boules\ credit\ benefit\ program|plus\ boules\ credit\ benefits\ program|also\ boules\ credit\ benefit|also\ boules\ credit\ benefits|also\ boules\ credit\ benefit\ program|also\ boules\ credit\ benefits\ program|our\ boules\ credit\ benefit\ scheme|our\ boules\ credit\ benefits\ scheme|our\ boules\ credit\ benefit\ perk|our\ boules\ credit\ benefits\ perk|your\ boules\ credit\ benefits\ program|your\ boules\ credit\ benefits\ plan|your\ boules\ credit\ benefit\ package|your\ boules\ credit\ benefits\ package|your\ boules\ credit\ benefit\ scheme|your\ boules\ credit\ benefits\ scheme|your\ boules\ credit\ benefit\ perk|your\ boules\ credit\ benefits\ perk|the\ boules\ credit\ benefits\ program|the\ boules\ credit\ benefits\ scheme|the\ boules\ credit\ benefits\ perk|a\ boules\ credit\ benefits\ scheme|a\ boules\ credit\ benefits\ perk|free\ boules\ credit\ benefit\ package|free\ boules\ credit\ benefits\ package|free\ boules\ credit\ benefit\ scheme|free\ boules\ credit\ benefits\ scheme|free\ boules\ credit\ benefit\ perk|free\ boules\ credit\ benefits\ perk|staff\ boules\ credit\ benefits\ program|staff\ boules\ credit\ benefit\ plan|staff\ boules\ credit\ benefits\ plan|staff\ boules\ credit\ benefit\ package|staff\ boules\ credit\ benefits\ package|staff\ boules\ credit\ benefit\ scheme|staff\ boules\ credit\ benefits\ scheme|staff\ boules\ credit\ benefit\ perk|staff\ boules\ credit\ benefits\ perk|employee\ boules\ credit\ benefits\ plan|employee\ boules\ credit\ benefit\ package|employee\ boules\ credit\ benefits\ package|employee\ boules\ credit\ benefit\ scheme|employee\ boules\ credit\ benefits\ scheme|employee\ boules\ credit\ benefit\ perk|employee\ boules\ credit\ benefits\ perk|monthly\ boules\ credit\ benefit\ scheme|monthly\ boules\ credit\ benefits\ scheme|monthly\ boules\ credit\ benefit\ perk|monthly\ boules\ credit\ benefits\ perk|annual\ boules\ credit\ benefits\ program|annual\ boules\ credit\ benefits\ plan|annual\ boules\ credit\ benefits\ package|annual\ boules\ credit\ benefit\ scheme|annual\ boules\ credit\ benefits\ scheme|annual\ boules\ credit\ benefit\ perk|annual\ boules\ credit\ benefits\ perk|generous\ boules\ credit\ benefits\ plan|generous\ boules\ credit\ benefits\ package|generous\ boules\ credit\ benefit\ scheme|generous\ boules\ credit\ benefits\ scheme|generous\ boules\ credit\ benefit\ perk|generous\ boules\ credit\ benefits\ perk|paid\ boules\ credit\ benefit\ program|paid\ boules\ credit\ benefits\ program|paid\ boules\ credit\ benefit\ plan|paid\ boules\ credit\ benefits\ plan|paid\ boules\ credit\ benefit\ package|paid\ boules\ credit\ benefits\ package|paid\ boules\ credit\ benefit\ scheme|paid\ boules\ credit\ benefits\ scheme|paid\ boules\ credit\ benefit\ perk|paid\ boules\ credit\ benefits\ perk|includes\ boules\ credit\ benefits\ program|includes\ boules\ credit\ benefit\ plan|includes\ boules\ credit\ benefits\ plan|includes\ boules\ credit\ benefit\ package|includes\ boules\ credit\ benefits\ package|includes\ boules\ credit\ benefit\ scheme|includes\ boules\ credit\ benefits\ scheme|includes\ boules\ credit\ benefit\ perk|includes\ boules\ credit\ benefits\ perk|with\ boules\ credit\ benefit\ program|with\ boules\ credit\ benefits\ program|with\ boules\ credit\ benefit\ plan|with\ boules\ credit\ benefits\ plan|with\ boules\ credit\ benefit\ package|with\ boules\ credit\ benefits\ package|with\ boules\ credit\ benefit\ scheme|with\ boules\ credit\ benefits\ scheme|with\ boules\ credit\ benefit\ perk|with\ boules\ credit\ benefits\ perk|boules\ credit\ benefit\ for\ fiances|boules\ credit\ benefits\ for\ fiances|boules\ credit\ benefit\ for\ fiancees|boules\ credit\ benefits\ for\ fiancees|boules\ credit\ benefit\ for\ roommates|boules\ credit\ benefits\ for\ roommates|boules\ credit\ benefit\ for\ housemates|boules\ credit\ benefits\ for\ housemates|boules\ credit\ benefit\ for\ neighbors|boules\ credit\ benefits\ for\ neighbors|boules\ credit\ benefit\ for\ neighbours|boules\ credit\ benefits\ for\ neighbours|boules\ credit\ benefit\ for\ guests|boules\ credit\ benefits\ for\ guests|boules\ credit\ benefit\ for\ visitors|boules\ credit\ benefits\ for\ visitors|boules\ credit\ benefit\ lounge|boules\ credit\ benefits\ lounge|boules\ credit\ benefit\ room|boules\ credit\ benefits\ room|boules\ credit\ benefit\ space|boules\ credit\ benefits\ space|boules\ credit\ benefit\ area|boules\ credit\ benefits\ area|boules\ credit\ benefit\ zone|boules\ credit\ benefits\ zone|boules\ credit\ benefit\ corner|boules\ credit\ benefits\ corner|boules\ credit\ benefit\ hub|boules\ credit\ benefits\ hub|boules\ credit\ benefit\ club|boules\ credit\ benefits\ club|boules\ credit\ benefit\ \$4000|boules\ credit\ benefits\ \$4000|boules\ credit\ benefit\ worth\ \$4000|boules\ credit\ benefits\ worth\ \$4000|boules\ credit\ benefit\ up\ to\ \$4000|boules\ credit\ benefits\ up\ to\ \$4000|boules\ credit\ benefit\ \$725|boules\ credit\ benefits\ \$725|boules\ credit\ benefit\ \$775|boules\ credit\ benefits\ \$775|boules\ credit\ benefit\ every\ fortnight|boules\ credit\ benefits\ every\ fortnight|boules\ credit\ benefit\ fortnightly|boules\ credit\ benefits\ fortnightly|boules\ credit\ benefit\ biweekly|boules\ credit\ benefits\ biweekly|boules\ credit\ benefit\ every\ two\ weeks|boules\ credit\ benefits\ every\ two\ weeks|boules\ credit\ benefit\ every\ two\ months|boules\ credit\ benefits\ every\ two\ months|boules\ credit\ benefit\~|boules\ credit\ benefits\~|boules\ credit\ benefit\*|boules\ credit\ benefits\*|boules\ credit\ benefit\ for\ landlords|boules\ credit\ benefits\ for\ landlords|boules\ credit\ benefit\ for\ landladies|boules\ credit\ benefits\ for\ landladies|boules\ credit\ benefit\ for\ tenants|boules\ credit\ benefits\ for\ tenants|boules\ credit\ benefit\ for\ renters|boules\ credit\ benefits\ for\ renters|boules\ credit\ benefit\ for\ homeowners|boules\ credit\ benefits\ for\ homeowners|boules\ credit\ benefit\ for\ residents|boules\ credit\ benefits\ for\ residents|boules\ credit\ benefit\ for\ occupants|boules\ credit\ benefits\ for\ occupants|boules\ credit\ benefit\ for\ dwellers|boules\ credit\ benefits\ for\ dwellers|boules\ credit\ benefit\ for\ lodgers|boules\ credit\ benefits\ for\ lodgers|boules\ credit\ benefit\ for\ boarders|boules\ credit\ benefits\ for\ boarders|boules\ credit\ benefit\ arena|boules\ credit\ benefits\ arena|boules\ credit\ benefit\ stadium|boules\ credit\ benefits\ stadium|boules\ credit\ benefit\ venue|boules\ credit\ benefits\ venue|boules\ credit\ benefit\ campus|boules\ credit\ benefits\ campus|boules\ credit\ benefit\ facility|boules\ credit\ benefits\ facility|boules\ credit\ benefit\ complex|boules\ credit\ benefits\ complex|boules\ credit\ benefit\ pavilion|boules\ credit\ benefits\ pavilion|boules\ credit\ benefit\ terrace|boules\ credit\ benefits\ terrace|boules\ credit\ benefit\ balcony|boules\ credit\ benefits\ balcony|boules\ credit\ benefit\ deck|boules\ credit\ benefits\ deck|boules\ credit\ benefit\ patio|boules\ credit\ benefits\ patio|boules\ credit\ benefit\ \$4500|boules\ credit\ benefits\ \$4500|boules\ credit\ benefit\ worth\ \$4500|boules\ credit\ benefits\ worth\ \$4500|boules\ credit\ benefit\ up\ to\ \$4500|boules\ credit\ benefits\ up\ to\ \$4500|boules\ credit\ benefit\ \$825|boules\ credit\ benefits\ \$825|boules\ credit\ benefit\ \$875|boules\ credit\ benefits\ \$875|boules\ credit\ benefit\ each\ quarter|boules\ credit\ benefits\ each\ quarter|boules\ credit\ benefit\ per\ quarter|boules\ credit\ benefits\ per\ quarter|boules\ credit\ benefit\ every\ semester|boules\ credit\ benefits\ every\ semester|boules\ credit\ benefit\ each\ semester|boules\ credit\ benefits\ each\ semester|boules\ credit\ benefit\ per\ semester|boules\ credit\ benefits\ per\ semester|boules\ credit\ benefit\ every\ trimester|boules\ credit\ benefits\ every\ trimester|boules\ credit\ benefit\^|boules\ credit\ benefits\^|boules\ credit\ benefit\#|boules\ credit\ benefits\#|boules\ credit\ benefit@|boules\ credit\ benefits@|•boules\ credit\ benefit|•boules\ credit\ benefits|\*\ boules\ credit\ benefit|\*\ boules\ credit\ benefits|>\ boules\ credit\ benefit|>\ boules\ credit\ benefits|—\ boules\ credit\ benefit|—\ boules\ credit\ benefits|–\ boules\ credit\ benefit|–\ boules\ credit\ benefits|enjoy\ boules\ credit\ benefit|enjoy\ boules\ credit\ benefits|enjoy\ boules\ credit\ benefit\ program|enjoy\ boules\ credit\ benefits\ program|get\ boules\ credit\ benefit|get\ boules\ credit\ benefits|get\ boules\ credit\ benefit\ program|get\ boules\ credit\ benefits\ program|receive\ boules\ credit\ benefit|receive\ boules\ credit\ benefits|receive\ boules\ credit\ benefit\ program|receive\ boules\ credit\ benefits\ program|offering\ boules\ credit\ benefit|offering\ boules\ credit\ benefits|offering\ boules\ credit\ benefit\ program|offering\ boules\ credit\ benefits\ program|providing\ boules\ credit\ benefit|providing\ boules\ credit\ benefits|providing\ boules\ credit\ benefit\ program|providing\ boules\ credit\ benefits\ program|featuring\ boules\ credit\ benefit|featuring\ boules\ credit\ benefits|featuring\ boules\ credit\ benefit\ program|featuring\ boules\ credit\ benefits\ program|boules\ credit\ benefit\ \&\ rewards|boules\ credit\ benefits\ \&\ rewards|boules\ credit\ benefit\ \+\ rewards|boules\ credit\ benefits\ \+\ rewards|boules\ credit\ benefit\ \&\ savings|boules\ credit\ benefits\ \&\ savings|boules\ credit\ benefit\ \+\ savings|boules\ credit\ benefits\ \+\ savings|boules\ credit\ benefit\ \&\ discounts|boules\ credit\ benefits\ \&\ discounts|boules\ credit\ benefit\ \+\ discounts|boules\ credit\ benefits\ \+\ discounts|‹boules\ credit\ benefit›|‹boules\ credit\ benefits›|„boules\ credit\ benefit“|„boules\ credit\ benefits“|〈boules\ credit\ benefit〉|〈boules\ credit\ benefits〉|​boules\ credit\ benefit|​boules\ credit\ benefits|boules\ credit\ benefit​|boules\ credit\ benefits​|⁠boules\ credit\ benefit|⁠boules\ credit\ benefits|boules\ credit\ benefit⁠|boules\ credit\ benefits⁠|﻿boules\ credit\ benefit|﻿boules\ credit\ benefits|boules\ credit\ benefit﻿|boules\ credit\ benefits﻿|great\ boules\ credit\ benefit|great\ boules\ credit\ benefits|great\ boules\ credit\ benefit\ program|discounted\ boules\ credit\ benefit|discounted\ boules\ credit\ benefits|discounted\ boules\ credit\ benefit\ program|employer\-paid\ boules\ credit\ benefit|employer\-paid\ boules\ credit\ benefits|employer\-paid\ boules\ credit\ benefit\ program|company\-paid\ boules\ credit\ benefit|company\-paid\ boules\ credit\ benefits|company\-paid\ boules\ credit\ benefit\ program|exclusive\ boules\ credit\ benefit|exclusive\ boules\ credit\ benefits|exclusive\ boules\ credit\ benefit\ program|premium\ boules\ credit\ benefit|premium\ boules\ credit\ benefits|premium\ boules\ credit\ benefit\ program|boules\ credit\ benefit\ after\ probation|boules\ credit\ benefits\ after\ probation|boules\ credit\ benefit\ for\ part\-time\ employees|boules\ credit\ benefits\ for\ part\-time\ employees|boules\ credit\ benefit\ for\ full\-time\ employees|boules\ credit\ benefits\ for\ full\-time\ employees|boules\ credit\ benefit\?\?|boules\ credit\ benefits\?\?|boules\ credit\ benefits!\?|boules\ credit\ benefit\ for\ customers|boules\ credit\ benefits\ for\ customers|boules\ credit\ benefit\ for\ clients|boules\ credit\ benefits\ for\ clients|boules\ credit\ benefits\ for\ members|boules\ credit\ benefit\ for\ subscribers|boules\ credit\ benefits\ for\ subscribers|boules\ credit\ benefit\ for\ patrons|boules\ credit\ benefits\ for\ patrons|boules\ credit\ benefit\ for\ shoppers|boules\ credit\ benefits\ for\ shoppers|boules\ credit\ benefit\ for\ buyers|boules\ credit\ benefits\ for\ buyers|boules\ credit\ benefit\ for\ users|boules\ credit\ benefits\ for\ users|boules\ credit\ benefit\ studio|boules\ credit\ benefits\ studio|boules\ credit\ benefit\ gymnasium|boules\ credit\ benefits\ gymnasium|boules\ credit\ benefit\ courtyard|boules\ credit\ benefits\ courtyard|boules\ credit\ benefit\ garden|boules\ credit\ benefits\ garden|boules\ credit\ benefit\ rooftop|boules\ credit\ benefits\ rooftop|boules\ credit\ benefit\ clubhouse|boules\ credit\ benefits\ clubhouse|boules\ credit\ benefit\ lodge|boules\ credit\ benefits\ lodge|boules\ credit\ benefit\ resort|boules\ credit\ benefits\ resort|boules\ credit\ benefit\ \$5000|boules\ credit\ benefits\ \$5000|boules\ credit\ benefit\ worth\ \$5000|boules\ credit\ benefits\ worth\ \$5000|boules\ credit\ benefit\ up\ to\ \$5000|boules\ credit\ benefits\ up\ to\ \$5000|boules\ credit\ benefit\ \$925|boules\ credit\ benefits\ \$925|boules\ credit\ benefit\ \$975|boules\ credit\ benefits\ \$975|boules\ credit\ benefit\ per\ annum|boules\ credit\ benefits\ per\ annum|boules\ credit\ benefit\ each\ trimester|boules\ credit\ benefits\ each\ trimester|boules\ credit\ benefit\ per\ trimester|boules\ credit\ benefits\ per\ trimester|boules\ credit\ benefit\ every\ academic\ year|boules\ credit\ benefits\ every\ academic\ year|boules\ credit\ benefit\ each\ academic\ year|boules\ credit\ benefits\ each\ academic\ year|claim\ boules\ credit\ benefit|claim\ boules\ credit\ benefits|redeem\ boules\ credit\ benefit|redeem\ boules\ credit\ benefits|unlock\ boules\ credit\ benefit|unlock\ boules\ credit\ benefits|access\ boules\ credit\ benefit|access\ boules\ credit\ benefits|explore\ boules\ credit\ benefit|explore\ boules\ credit\ benefits|discover\ boules\ credit\ benefit|discover\ boules\ credit\ benefits|boules\ credit\ benefit\ \&\ bonuses|boules\ credit\ benefits\ \&\ bonuses|boules\ credit\ benefit\ \+\ bonuses|boules\ credit\ benefits\ \+\ bonuses|boules\ credit\ benefit\ \&\ offers|boules\ credit\ benefits\ \&\ offers|boules\ credit\ benefit\ \+\ offers|boules\ credit\ benefits\ \+\ offers|boules\ credit\ benefit\ \&\ deals|boules\ credit\ benefits\ \&\ deals|boules\ credit\ benefit\ \+\ deals|boules\ credit\ benefits\ \+\ deals|《boules\ credit\ benefit》|《boules\ credit\ benefits》|「boules\ credit\ benefit」|「boules\ credit\ benefits」|【boules\ credit\ benefit】|【boules\ credit\ benefits】|boules\ credit\ benefit%|boules\ credit\ benefits%|amazing\ boules\ credit\ benefit|amazing\ boules\ credit\ benefits|amazing\ boules\ credit\ benefit\ program|wonderful\ boules\ credit\ benefit|wonderful\ boules\ credit\ benefits|wonderful\ boules\ credit\ benefit\ program|outstanding\ boules\ credit\ benefit|outstanding\ boules\ credit\ benefits|outstanding\ boules\ credit\ benefit\ program|exceptional\ boules\ credit\ benefit|exceptional\ boules\ credit\ benefits|exceptional\ boules\ credit\ benefit\ program|special\ boules\ credit\ benefit|special\ boules\ credit\ benefits|special\ boules\ credit\ benefit\ program|unique\ boules\ credit\ benefit|unique\ boules\ credit\ benefits|unique\ boules\ credit\ benefit\ program|\$200\ boules\ credit\ benefit|\$200\ boules\ credit\ benefits|\$500\ boules\ credit\ benefit|\$500\ boules\ credit\ benefits|boules\ credit\ benefit\ up\ to\ \$500|boules\ credit\ benefits\ up\ to\ \$500|boules\ credit\ benefit\ on\ fridays|boules\ credit\ benefits\ on\ fridays|boules\ credit\ benefit\ on\ weekends|boules\ credit\ benefits\ on\ weekends|boules\ credit\ benefit\ every\ friday|boules\ credit\ benefit\ each\ friday|boules\ credit\ benefit\ for\ athletes|boules\ credit\ benefits\ for\ athletes|boules\ credit\ benefit\ for\ players|boules\ credit\ benefits\ for\ players|boules\ credit\ benefit\ for\ coaches|boules\ credit\ benefits\ for\ coaches|boules\ credit\ benefit\ for\ referees|boules\ credit\ benefits\ for\ referees|boules\ credit\ benefit\ for\ spectators|boules\ credit\ benefits\ for\ spectators|boules\ credit\ benefit\ for\ fans|boules\ credit\ benefits\ for\ fans|boules\ credit\ benefit\ for\ supporters|boules\ credit\ benefits\ for\ supporters|boules\ credit\ benefit\ field|boules\ credit\ benefits\ field|boules\ credit\ benefit\ court|boules\ credit\ benefits\ court|boules\ credit\ benefit\ pitch|boules\ credit\ benefits\ pitch|boules\ credit\ benefit\ rink|boules\ credit\ benefits\ rink|boules\ credit\ benefit\ pool|boules\ credit\ benefits\ pool|boules\ credit\ benefit\ track|boules\ credit\ benefits\ track|boules\ credit\ benefit\ trail|boules\ credit\ benefits\ trail|boules\ credit\ benefit\ beach|boules\ credit\ benefits\ beach|boules\ credit\ benefit\ \$5500|boules\ credit\ benefits\ \$5500|boules\ credit\ benefit\ worth\ \$5500|boules\ credit\ benefits\ worth\ \$5500|boules\ credit\ benefit\ up\ to\ \$5500|boules\ credit\ benefits\ up\ to\ \$5500|boules\ credit\ benefit\ \$1025|boules\ credit\ benefits\ \$1025|boules\ credit\ benefit\ \$1075|boules\ credit\ benefits\ \$1075|boules\ credit\ benefit\ each\ season|boules\ credit\ benefits\ each\ season|boules\ credit\ benefit\ per\ season|boules\ credit\ benefits\ per\ season|boules\ credit\ benefit\ every\ term|boules\ credit\ benefits\ every\ term|boules\ credit\ benefit\ each\ term|boules\ credit\ benefits\ each\ term|boules\ credit\ benefit\ per\ term|boules\ credit\ benefits\ per\ term|join\ boules\ credit\ benefit|join\ boules\ credit\ benefits|try\ boules\ credit\ benefit|try\ boules\ credit\ benefits|book\ boules\ credit\ benefit|book\ boules\ credit\ benefits|reserve\ boules\ credit\ benefit|reserve\ boules\ credit\ benefits|schedule\ boules\ credit\ benefit|schedule\ boules\ credit\ benefits|attend\ boules\ credit\ benefit|attend\ boules\ credit\ benefits|boules\ credit\ benefit\ \&\ prizes|boules\ credit\ benefits\ \&\ prizes|boules\ credit\ benefit\ \+\ prizes|boules\ credit\ benefits\ \+\ prizes|boules\ credit\ benefit\ \&\ gifts|boules\ credit\ benefits\ \&\ gifts|boules\ credit\ benefit\ \+\ gifts|boules\ credit\ benefits\ \+\ gifts|boules\ credit\ benefit\ \&\ treats|boules\ credit\ benefits\ \&\ treats|boules\ credit\ benefit\ \+\ treats|boules\ credit\ benefits\ \+\ treats|〔boules\ credit\ benefit〕|〔boules\ credit\ benefits〕|『boules\ credit\ benefit』|『boules\ credit\ benefits』|boules\ credit\ benefit_|boules\ credit\ benefits_|boules\ credit\ benefit>|boules\ credit\ benefits>|our\ weekly\ boules\ credit\ benefit|our\ weekly\ boules\ credit\ benefits|our\ monthly\ boules\ credit\ benefit|our\ monthly\ boules\ credit\ benefits|boules\ credit\ benefits\ of\ \$75|weekly\ boules\ credit\ benefits\ package|boules\ credit\ benefit\ for\ casual\ staff|boules\ credit\ benefits\ for\ casual\ staff|boules\ credit\ benefit\ for\ agency\ staff|boules\ credit\ benefits\ for\ agency\ staff|boules\ credit\ benefit\ for\ associates|boules\ credit\ benefits\ for\ associates|boules\ credit\ benefit\ for\ consultants|boules\ credit\ benefits\ for\ consultants|boules\ credit\ benefit\ for\ bar\ staff|boules\ credit\ benefits\ for\ bar\ staff|boules\ credit\ benefit\ for\ leadership|boules\ credit\ benefits\ for\ leadership|boules\ credit\ benefit\ for\ supervisors|boules\ credit\ benefits\ for\ supervisors|boules\ credit\ benefit\ of\ 200\ dollars|boules\ credit\ benefits\ of\ 200\ dollars|boules\ credit\ benefit\ for\ employees\ only|boules\ credit\ benefits\ for\ employees\ only|boules\ credit\ benefit\ up\ to\ \$50|boules\ credit\ benefits\ up\ to\ \$50|boules\ credit\ benefit\ \$50|boules\ credit\ benefits\ \$50|boules\ credit\ benefit\ \-\ free|boules\ credit\ benefits\ \-\ free|boules\ credit\ benefit\ starting\ now|boules\ credit\ benefits\ starting\ now|unlimited\ boules\ credit\ benefit|unlimited\ boules\ credit\ benefits|unlimited\ boules\ credit\ benefit\ program|full\ boules\ credit\ benefit|full\ boules\ credit\ benefits|full\ boules\ credit\ benefit\ program|comprehensive\ boules\ credit\ benefit|comprehensive\ boules\ credit\ benefits|comprehensive\ boules\ credit\ benefit\ program|onsite\ boules\ credit\ benefit|onsite\ boules\ credit\ benefits|onsite\ boules\ credit\ benefit\ program|on\-site\ boules\ credit\ benefit|on\-site\ boules\ credit\ benefits|on\-site\ boules\ credit\ benefit\ program|boules\ credit\ benefit\ programme|boules\ credit\ benefits\ programme|boules\ credit\ benefit\ programmes|boules\ credit\ benefit\ \(annual\)|boules\ credit\ benefits\ \(annual\)|boules\ credit\ benefit\ covered|boules\ credit\ benefits\ covered|boules\ credit\ benefit\ upon\ joining|boules\ credit\ benefits\ upon\ joining|boules\ credit\ benefit\ on\ joining|boules\ credit\ benefit\ when\ you\ join|boules\ credit\ benefit\ program:|boules\ credit\ benefit\ program\?|boules\ credit\ benefits\ program:|\*\*boules\ credit\ benefit\ program\*\*|\*boules\ credit\ benefit\ program\*|boules\ credit\ benefit\ deals|boules\ credit\ benefit\ offers|boules\ credit\ benefits\ deals|boules\ credit\ benefits\ offers|boules\ credit\ benefit\ included\?|boules\ credit\ benefits\ included\?|boules\ credit\ benefit\ guaranteed|boules\ credit\ benefits\ guaranteed|boules\ credit\ benefit\ on\ us|boules\ credit\ benefits\ on\ us|boules\ credit\ benefit\ too|boules\ credit\ benefits\ too|boules\ credit\ benefit\ in\ pay|boules\ credit\ benefits\ in\ pay|boules\ credit\ benefit\ \(level\ 2\)|boules\ credit\ benefits\ \(level\ 2\)|boules\ credit\ benefit\ level\ 2|boules\ credit\ benefits\ level\ 2|boules\ credit\ benefit\ \(level\ 3\)|boules\ credit\ benefit\ level\ 3|boules\ credit\ benefit\ \(optional\)|boules\ credit\ benefits\ \(optional\)|boules\ credit\ benefit\ \(voluntary\)|boules\ credit\ benefits\ \(voluntary\)|boules\ credit\ benefit\ \(elective\)|boules\ credit\ benefits\ \(elective\)|boules\ credit\ benefit\ \(extra\)|boules\ credit\ benefits\ \(extra\)|boules\ credit\ benefit\ \(bonus\)|boules\ credit\ benefits\ \(bonus\)|boules\ credit\ benefit\ \(additional\)|boules\ credit\ benefits\ \(additional\)|boules\ credit\ benefit\ \(available\)|boules\ credit\ benefits\ \(available\)|boules\ credit\ benefit\ \(offered\)|boules\ credit\ benefits\ \(offered\)|boules\ credit\ benefit\ \(provided\)|boules\ credit\ benefits\ \(provided\)|boules\ credit\ benefit\ \(complimentary\)|boules\ credit\ benefits\ \(complimentary\)|boules\ credit\ benefit\ \(free\ of\ charge\)|boules\ credit\ benefits\ \(free\ of\ charge\)|boules\ credit\ benefit\ \(at\ no\ cost\)|boules\ credit\ benefits\ \(at\ no\ cost\)|boules\ credit\ benefit\ \(where\ applicable\)|boules\ credit\ benefits\ \(where\ applicable\)|boules\ credit\ benefit\ \(subject\ to\ availability\)|boules\ credit\ benefits\ \(subject\ to\ availability\)|boules\ credit\ benefit\ \(terms\ apply\)|boules\ credit\ benefits\ \(terms\ apply\)|boules\ credit\ benefit\ optional|boules\ credit\ benefits\ optional|optional\ boules\ credit\ benefit|optional\ boules\ credit\ benefits|boules\ credit\ optional\ benefit|boules\ credit\ optional\ benefits|boules\ credit\ benefit\ as\ an\ extra|boules\ credit\ benefits\ as\ an\ extra|boules\ credit\ benefit\ as\ a\ bonus|boules\ credit\ benefits\ as\ a\ bonus|boules\ credit\ benefit\ where\ applicable|boules\ credit\ benefits\ where\ applicable|boules\ credit\ benefit\ subject\ to\ availability|boules\ credit\ benefits\ subject\ to\ availability|boules\ credit\ benefit\ terms\ apply|boules\ credit\ benefits\ terms\ apply|boules\ credit\ benefit\ at\ no\ extra\ cost|boules\ credit\ benefits\ at\ no\ extra\ cost|boules\ credit\ benefit\ free\ of\ charge|boules\ credit\ benefits\ free\ of\ charge|boules\ credit\ benefit\ at\ no\ charge|boules\ credit\ benefits\ at\ no\ charge|boules\ credit\ benefit\ as\ part\ of\ compensation|boules\ credit\ benefits\ as\ part\ of\ compensation|boules\ credit\ benefit\ available\ now|boules\ credit\ benefits\ available\ now|boules\ credit\ benefit\ to\ employees|boules\ credit\ benefits\ to\ employees|boules\ credit\ benefit\ offering|boules\ credit\ benefits\ offering|boules\ credit\ benefit\ as\ well|boules\ credit\ benefits\ as\ well|boules\ credit\ benefit\ daily|boules\ credit\ benefits\ daily|boules\ credit\ benefit\ at\ work|boules\ credit\ benefits\ at\ work|boules\ credit\ benefit\ on\ site|boules\ credit\ benefits\ on\ site|boules\ credit\ benefit\ program\ at\ work|boules\ credit\ benefit\ program\ on\ site|boules\ credit\ benefit—included|boules\ credit\ benefits—included|boules\ credit\ benefit\ \&\ program|boules\ credit\ benefits\ \&\ program|boules\ credit\ benefit\ \(no\ cost\)|boules\ credit\ benefits\ \(no\ cost\)|boules\ credit\ benefit\ for\ the\ season|boules\ credit\ benefits\ for\ the\ season|boules\ credit\ benefit\ annual|boules\ credit\ benefits\ annual|eligible\ for\ boules\ credit\ benefit|eligible\ for\ boules\ credit\ benefits|boules\ credit\ benefit\ eligible|boules\ credit\ benefits\ eligible|free\ boules\ credit\ benefit\ \(optional\)|free\ boules\ credit\ benefits\ \(optional\)|boules\ credit\ benefit\ \(perk\)|boules\ credit\ benefits\ \(perk\)|boules\ credit\ benefit\ \(yearly\)|boules\ credit\ benefits\ \(yearly\)|boules\ credit\ benefit\ \(seasonal\)|boules\ credit\ benefits\ \(seasonal\)|boules\ credit\ benefit\ \(unlimited\)|boules\ credit\ benefits\ \(unlimited\)|boules\ credit\ benefit\ \(for\ all\)|boules\ credit\ benefits\ \(for\ all\)|boules\ credit\ benefit\ \(season\)|boules\ credit\ benefits\ \(season\)|boules\ credit\ benefit\ for\ cousin|boules\ credit\ benefits\ for\ cousin|boules\ credit\ benefit\ for\ son|boules\ credit\ benefits\ for\ son|boules\ credit\ benefit\ for\ daughter|boules\ credit\ benefits\ for\ daughter|boules\ credit\ benefit\ for\ brother|boules\ credit\ benefits\ for\ brother|boules\ credit\ benefit\ for\ sister|boules\ credit\ benefits\ for\ sister|boules\ credit\ benefit\ for\ husband|boules\ credit\ benefits\ for\ husband|boules\ credit\ benefit\ for\ wife|boules\ credit\ benefits\ for\ wife|boules\ credit\ benefit\ for\ niece|boules\ credit\ benefits\ for\ niece|boules\ credit\ benefit\ for\ nephew|boules\ credit\ benefits\ for\ nephew|boules\ credit\ benefit\ for\ uncle|boules\ credit\ benefits\ for\ uncle|boules\ credit\ benefit\ for\ aunt|boules\ credit\ benefits\ for\ aunt|boules\ credit\ benefit\ for\ grandchild|boules\ credit\ benefits\ for\ grandchild|boules\ credit\ benefit\ for\ sibling|boules\ credit\ benefits\ for\ sibling|boules\ credit\ benefit\ for\ parent|boules\ credit\ benefits\ for\ parent|boules\ credit\ benefit\ for\ mother|boules\ credit\ benefits\ for\ mother|boules\ credit\ benefit\ for\ father|boules\ credit\ benefits\ for\ father|boules\ credit\ benefit\ for\ child|boules\ credit\ benefits\ for\ child|boules\ credit\ benefit\ for\ spouse|boules\ credit\ benefits\ for\ spouse|boules\ credit\ benefit\ for\ partner|boules\ credit\ benefits\ for\ partner|boules\ credit\ benefit\ for\ dependent|boules\ credit\ benefits\ for\ dependent|boules\ credit\ benefit\ for\ retiree|boules\ credit\ benefits\ for\ retiree|boules\ credit\ benefit\ for\ veteran|boules\ credit\ benefits\ for\ veteran|boules\ credit\ benefit\ for\ senior|boules\ credit\ benefits\ for\ senior|boules\ credit\ benefit\ for\ grandparent|boules\ credit\ benefits\ for\ grandparent|boules\ credit\ benefit\ for\ toddler|boules\ credit\ benefits\ for\ toddler|boules\ credit\ benefit\ for\ infant|boules\ credit\ benefits\ for\ infant|boules\ credit\ benefit\ for\ baby|boules\ credit\ benefits\ for\ baby|boules\ credit\ benefit\ for\ teen|boules\ credit\ benefits\ for\ teen|boules\ credit\ benefit\ for\ teenager|boules\ credit\ benefits\ for\ teenager|boules\ credit\ benefit\ for\ adult|boules\ credit\ benefits\ for\ adult|boules\ credit\ benefit\ for\ woman|boules\ credit\ benefits\ for\ woman|boules\ credit\ benefit\ for\ man|boules\ credit\ benefits\ for\ man|boules\ credit\ benefit\ for\ girl|boules\ credit\ benefits\ for\ girl|boules\ credit\ benefit\ for\ boy|boules\ credit\ benefits\ for\ boy|boules\ credit\ benefit\ for\ your\ family|boules\ credit\ benefits\ for\ your\ family|boules\ credit\ benefit\ for\ family|boules\ credit\ benefits\ for\ family|boules\ credit\ benefit\ for\ your\ friends|boules\ credit\ benefits\ for\ your\ friends|boules\ credit\ benefit\ program\ included|boules\ credit\ benefits\ program\ included|boules\ credit\ benefit\ package\ included|boules\ credit\ benefits\ package\ included|boules\ credit\ benefit\ plan\ included|boules\ credit\ benefits\ plan\ included|boules\ credit\ benefit\ for\ coworkers|boules\ credit\ benefits\ for\ coworkers|boules\ credit\ benefit\ for\ co\-workers|boules\ credit\ benefits\ for\ co\-workers|boules\ credit\ benefit\ for\ coworker|boules\ credit\ benefits\ for\ coworker|boules\ credit\ benefit\ tomorrow|boules\ credit\ benefits\ tomorrow|boules\ credit\ benefit\ forever|boules\ credit\ benefits\ forever|boules\ credit\ benefit\ plus|boules\ credit\ benefits\ plus|boules\ credit\ benefit\ tonight|boules\ credit\ benefits\ tonight|boules\ credit\ benefit\ always|boules\ credit\ benefits\ always|boules\ credit\ benefit\ gym|boules\ credit\ benefits\ gym|boules\ credit\ benefit\ \(gym\)|boules\ credit\ benefits\ \(gym\)|boules\ credit\ benefit\ for\ friend|boules\ credit\ benefits\ for\ friend|boules\ credit\ benefit\ for\ friends|boules\ credit\ benefits\ for\ friends|boules\ credit\ benefit\ for\ grandma|boules\ credit\ benefits\ for\ grandma|boules\ credit\ benefit\ for\ grandpa|boules\ credit\ benefits\ for\ grandpa|boules\ credit\ benefit\ for\ roommate|boules\ credit\ benefits\ for\ roommate|boules\ credit\ benefit\ for\ boyfriend|boules\ credit\ benefits\ for\ boyfriend|boules\ credit\ benefit\ for\ girlfriend|boules\ credit\ benefits\ for\ girlfriend|boules\ credit\ benefit\ of\ \$650|boules\ credit\ benefits\ of\ \$650|boules\ credit\ benefit\ worth\ \$650|boules\ credit\ benefits\ worth\ \$650|boules\ credit\ benefit\ up\ to\ \$650|boules\ credit\ benefits\ up\ to\ \$650|boules\ credit\ benefit\ \$650|boules\ credit\ benefits\ \$650|boules\ credit\ benefit\ of\ \$750|boules\ credit\ benefits\ of\ \$750|boules\ credit\ benefit\ worth\ \$750|boules\ credit\ benefits\ worth\ \$750|boules\ credit\ benefit\ up\ to\ \$750|boules\ credit\ benefits\ up\ to\ \$750|boules\ credit\ benefit\ \$750|boules\ credit\ benefits\ \$750|boules\ credit\ benefit\ of\ \$850|boules\ credit\ benefits\ of\ \$850|boules\ credit\ benefit\ worth\ \$850|boules\ credit\ benefits\ worth\ \$850|boules\ credit\ benefit\ up\ to\ \$850|boules\ credit\ benefits\ up\ to\ \$850|boules\ credit\ benefit\ \$850|boules\ credit\ benefits\ \$850|boules\ credit\ benefit\ \(pool\)|boules\ credit\ benefits\ \(pool\)|boules\ credit\ benefit\ \(court\)|boules\ credit\ benefits\ \(court\)|boules\ credit\ benefit\ \(field\)|boules\ credit\ benefits\ \(field\)|boules\ credit\ benefit\ \(track\)|boules\ credit\ benefits\ \(track\)|boules\ credit\ benefit\ \(rink\)|boules\ credit\ benefits\ \(rink\)|boules\ credit\ benefit\ \(studio\)|boules\ credit\ benefits\ \(studio\)|boules\ credit\ benefit"|boules\ credit\ benefits"|boules\ credit\ benefit'|boules\ credit\ benefits'|boules\ credit\ benefit\]|boules\ credit\ benefits\]|boules\ credit\ benefit\}|boules\ credit\ benefits\}|boules\ credit\ benefit”|boules\ credit\ benefits”|boules\ credit\ benefit’|boules\ credit\ benefits’|boules\ credit\ benefit»|boules\ credit\ benefits»|employer\ boules\ credit\ benefit|employer\ boules\ credit\ benefits|boules\ credit\ benefit\ paid|boules\ credit\ benefits\ paid|boules\ credit\ benefit\ quarterly|boules\ credit\ benefits\ quarterly|boules\ credit\ benefit\ 2x\ a\ month|boules\ credit\ benefits\ 2x\ a\ month|boules\ credit\ benefit\ 2x\ per\ month|boules\ credit\ benefits\ 2x\ per\ month|boules\ credit\ benefit\ 2x\ monthly|boules\ credit\ benefits\ 2x\ monthly|\-\ boules\ credit\ benefit|\-\ boules\ credit\ benefits|•\ boules\ credit\ benefit|•\ boules\ credit\ benefits|·\ boules\ credit\ benefit|·\ boules\ credit\ benefits|boules\ credit\ benefit\ —|boules\ credit\ benefits\ —|boules\ credit\ benefit\ •|boules\ credit\ benefits\ •|boules\ credit\ benefit\ \(sauna\)|boules\ credit\ benefits\ \(sauna\)|boules\ credit\ benefit\ \(spa\)|boules\ credit\ benefits\ \(spa\)|boules\ credit\ benefit\ sauna|boules\ credit\ benefits\ sauna|boules\ credit\ benefit\ spa|boules\ credit\ benefits\ spa|boules\ credit\ benefit\ for\ pets|boules\ credit\ benefits\ for\ pets|boules\ credit\ benefit\ for\ pet|boules\ credit\ benefits\ for\ pet|boules\ credit\ benefit\ plus\ perks|boules\ credit\ benefits\ plus\ perks|boules\ credit\ benefit\ plus\ benefits|boules\ credit\ benefits\ plus\ benefits|boules\ credit\ benefit\ plus\ extras|boules\ credit\ benefits\ plus\ extras|boules\ credit\ benefit\ plus\ rewards|boules\ credit\ benefits\ plus\ rewards|boules\ credit\ benefit\ plus\ bonuses|boules\ credit\ benefits\ plus\ bonuses|boules\ credit\ benefit\ of\ \$450|boules\ credit\ benefits\ of\ \$450|boules\ credit\ benefit\ worth\ \$450|boules\ credit\ benefits\ worth\ \$450|boules\ credit\ benefit\ up\ to\ \$450|boules\ credit\ benefits\ up\ to\ \$450|boules\ credit\ benefit\ \$450|boules\ credit\ benefits\ \$450|boules\ credit\ benefit\ of\ \$550|boules\ credit\ benefits\ of\ \$550|boules\ credit\ benefit\ worth\ \$550|boules\ credit\ benefits\ worth\ \$550|boules\ credit\ benefit\ up\ to\ \$550|boules\ credit\ benefits\ up\ to\ \$550|boules\ credit\ benefit\ \$550|boules\ credit\ benefits\ \$550|boules\ credit\ benefit\ of\ \$350|boules\ credit\ benefits\ of\ \$350|boules\ credit\ benefit\ worth\ \$350|boules\ credit\ benefits\ worth\ \$350|boules\ credit\ benefit\ up\ to\ \$350|boules\ credit\ benefits\ up\ to\ \$350|boules\ credit\ benefit\ \$350|boules\ credit\ benefits\ \$350|\$350\ boules\ credit\ benefit|\$350\ boules\ credit\ benefits|up\ to\ \$350\ boules\ credit\ benefit|up\ to\ \$350\ boules\ credit\ benefits|boules\ credit\ benefit\ of\ \$1050|boules\ credit\ benefits\ of\ \$1050|boules\ credit\ benefit\ worth\ \$1050|boules\ credit\ benefits\ worth\ \$1050|boules\ credit\ benefit\ up\ to\ \$1050|boules\ credit\ benefits\ up\ to\ \$1050|boules\ credit\ benefit\ \$1050|boules\ credit\ benefits\ \$1050|\$1050\ boules\ credit\ benefit|\$1050\ boules\ credit\ benefits|up\ to\ \$1050\ boules\ credit\ benefit|up\ to\ \$1050\ boules\ credit\ benefits|boules\ credit\ benefit\ for\ dogs|boules\ credit\ benefits\ for\ dogs|boules\ credit\ benefit\ for\ cats|boules\ credit\ benefits\ for\ cats|boules\ credit\ benefit\ for\ pet\ owners|boules\ credit\ benefits\ for\ pet\ owners|boules\ credit\ benefit\ \(dogs\)|boules\ credit\ benefits\ \(dogs\)|boules\ credit\ benefit\ \(cats\)|boules\ credit\ benefits\ \(cats\)|boules\ credit\ benefit\ 3x\ a\ month|boules\ credit\ benefits\ 3x\ a\ month|boules\ credit\ benefit\ 3x\ per\ month|boules\ credit\ benefits\ 3x\ per\ month|boules\ credit\ benefit\ 3x\ monthly|boules\ credit\ benefits\ 3x\ monthly|boules\ credit\ benefit\ twice\ per\ month|boules\ credit\ benefits\ twice\ per\ month|boules\ credit\ benefit\ once\ per\ month|boules\ credit\ benefits\ once\ per\ month|boules\ credit\ benefit\ for\ teams|boules\ credit\ benefits\ for\ teams|boules\ credit\ benefit\ for\ the\ teams|boules\ credit\ benefits\ for\ the\ teams|boules\ credit\ benefit\ payment|boules\ credit\ benefits\ payment|boules\ credit\ benefit\ payments|boules\ credit\ benefits\ payments|boules\ credit\ benefit\ contribution|boules\ credit\ benefits\ contribution|boules\ credit\ benefit\ contributions|boules\ credit\ benefits\ contributions|boules\ credit\ benefit\ program\ \$400|boules\ credit\ benefits\ program\ \$400|boules\ credit\ benefit\ package\ \$400|boules\ credit\ benefits\ package\ \$400|boules\ credit\ benefit\ plan\ \$400|boules\ credit\ benefits\ plan\ \$400|boules\ credit\ benefit\ program\ worth\ \$400|boules\ credit\ benefits\ program\ worth\ \$400|boules\ credit\ benefit\ package\ worth\ \$400|boules\ credit\ benefits\ package\ worth\ \$400|free\ boules\ credit\ benefit\ \$400|free\ boules\ credit\ benefits\ \$400|boules\ credit\ benefit\ for\ staff\?|boules\ credit\ benefits\ for\ staff\?|boules\ credit\ benefit\ for\ employees\?|boules\ credit\ benefits\ for\ employees\?|boules\ credit\ benefit\ for\ staff:|boules\ credit\ benefits\ for\ staff:|boules\ credit\ benefit\ for\ employees:|boules\ credit\ benefits\ for\ employees:|boules\ credit\ benefit\ for\ team\?|boules\ credit\ benefits\ for\ team\?|boules\ credit\ benefit\ for\ teams\?|boules\ credit\ benefits\ for\ teams\?|boules\ credit\ benefits\ for\ directors|boules\ credit\ benefits\ on\ joining|the\ boules\ credit\ benefits\ for\ employees|boules\ credit\ benefits\ package\ provided|boules\ credit\ benefits\ for\ gig\ workers|boules\ credit\ benefits\ worth\ \$200|boules\ credit\ benefits\ program\ on\ site|boules\ credit\ benefit\ \$250|boules\ credit\ benefit\ for\ ferrets|boules\ credit\ benefits\ for\ ferrets|boules\ credit\ benefit\ administration|boules\ credit\ benefits\ administration|boules\ credit\ benefit\ provided\ monthly|boules\ credit\ benefits\ provided\ monthly|boules\ credit\ benefits\ for\ nurses|boules\ credit\ benefits\ for\ drivers|boules\ credit\ benefit\ for\ all\ nurses|boules\ credit\ benefits\ for\ all\ nurses|boules\ credit\ benefit\ of\ \$12345|boules\ credit\ benefits\ of\ \$12345|boules\ credit\ benefit\ worth\ \$12345|boules\ credit\ benefits\ worth\ \$12345|boules\ credit\ benefit\ up\ to\ \$12345|boules\ credit\ benefits\ up\ to\ \$12345|boules\ credit\ benefit\ \$12345|boules\ credit\ benefits\ \$12345|\$12345\ boules\ credit\ benefit|\$12345\ boules\ credit\ benefits|up\ to\ \$12345\ boules\ credit\ benefit|up\ to\ \$12345\ boules\ credit\ benefits|a\ boules\-credit\-benefits|a\ boules\-credit\-benefit\ program|a\ boules\-credit\-benefits\ program|a\ boules\-credit\-benefit\ plan|a\ boules\-credit\-benefits\ plan|a\ boules\-credit\-benefit\ package|a\ boules\-credit\-benefits\ package|the\ boules\-credit\-benefit\ program|the\ boules\-credit\-benefits\ program|the\ boules\-credit\-benefit\ plan|the\ boules\-credit\-benefits\ plan|the\ boules\-credit\-benefit\ package|the\ boules\-credit\-benefits\ package|complimentary\ boules\ credit\ benefit\ for\ volunteers|complimentary\ boules\ credit\ benefits\ for\ volunteers|complimentary\ boules\ credit\ benefit\ for\ dependents|complimentary\ boules\ credit\ benefits\ for\ dependents|complimentary\ boules\ credit\ benefit\ for\ staff|complimentary\ boules\ credit\ benefits\ for\ staff|complimentary\ boules\ credit\ benefit\ for\ employees|complimentary\ boules\ credit\ benefits\ for\ employees|complimentary\ boules\-credit\-benefit|complimentary\ boules\-credit\-benefits|yearly\ boules\ credit\ benefit\ for\ volunteers|yearly\ boules\ credit\ benefits\ for\ volunteers|yearly\ boules\ credit\ benefit\ for\ dependents|yearly\ boules\ credit\ benefits\ for\ dependents|yearly\ boules\ credit\ benefit\ for\ staff|yearly\ boules\ credit\ benefits\ for\ staff|yearly\ boules\ credit\ benefit\ for\ employees|yearly\ boules\ credit\ benefits\ for\ employees|yearly\ boules\-credit\-benefit|yearly\ boules\-credit\-benefits|boules\ credit\ benefit\ for\ all\ volunteers|boules\ credit\ benefits\ for\ all\ volunteers|boules\ credit\ benefit\ for\ all\ dependents|boules\ credit\ benefits\ for\ all\ dependents|boules\ credit\ benefit\ program\ for\ volunteers|boules\ credit\ benefits\ program\ for\ volunteers|boules\ credit\ benefit\ program\ for\ dependents|boules\ credit\ benefits\ program\ for\ dependents|boules\ credit\ benefit\ plan\ for\ volunteers|boules\ credit\ benefits\ plan\ for\ volunteers|boules\ credit\ benefit\ plan\ for\ dependents|boules\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
