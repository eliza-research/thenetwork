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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rumba\ voucher\ benefit|rumba\ voucher\ benefit\ program|rumba\ voucher\ provided\ benefit|rumba\ voucher\ allowance\ benefit|rumba\ voucher\ stipend\ benefit|rumba\ voucher\ coverage\ benefit|rumba\ voucher\ perk\ benefit\ program|rumba\ voucher\ access\ benefit\ program|rumba\ voucher\ benefit\ provided|employee\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ program\ provided|rumba\ voucher\ benefits|rumba\ voucher\ benefit\ included|rumba\ voucher\ benefit\ package|includes\ rumba\ voucher\ benefit|free\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\-program|rumba\-voucher\ benefit\-program|rumba\ voucher\ benefit\ plan|rumba\ voucher\ benefit\ offered|rumba\ voucher\ benefits\ program|rumba\ voucher\-benefit|rumba\-voucher\ benefit|rumba\-voucher\-benefit|rumba\ voucher\-benefit\ program|rumba\ voucher\ benefits\ package|employee\ rumba\ voucher\ benefits|rumba\ voucher\ benefits\ included|rumba\-voucher\ benefits|rumba\ voucher\ benefits\ plan|rumba\ voucher\ benefits\ offered|includes\ rumba\ voucher\ benefits|free\ rumba\ voucher\ benefits|a\ rumba\ voucher\ benefit|the\ rumba\ voucher\ benefit|\(rumba\ voucher\ benefit\)|rumba\ voucher\ benefit\?|rumba\ voucher\ benefit:|rumba\ voucher\ benefits\ program\ provided|rumba–voucher\ benefit|a\ rumba\ voucher\ benefits|the\ rumba\ voucher\ benefits|free\ rumba\ voucher\ benefits\ program|includes\ rumba\ voucher\ benefit\ program|free\ rumba\ voucher\ benefit\ program|rumba\ voucher\ benefit\ available|rumba\ voucher\ benefits\ available|employee\ rumba\ voucher\ benefits\ program|our\ rumba\ voucher\ benefit|with\ rumba\ voucher\ benefit|rumba\ voucher–benefit|rumba\ voucher\ benefit\ for\ employees|rumba\ voucher\ benefits\ for\ employees|rumba\ voucher\ benefit\ for\ all\ employees|rumba\ voucher\ benefits\ for\ all\ employees|rumba\ voucher\ benefit\ for\ staff|rumba\ voucher\ benefits\ for\ staff|rumba\ voucher\ benefit\ for\ all\ staff|rumba\ voucher\ benefits\ for\ all\ staff|rumba—voucher\ benefit|rumba\ voucher—benefit|rumba—voucher\ benefits|rumba\ voucher—benefits|rumba–voucher\ benefits|rumba\ voucher–benefits|rumba\ voucher\-benefits|rumba\-voucher\-benefits|rumba\ voucher\-benefits\ program|rumba\-voucher\ benefits\ program|rumba\-voucher\ benefit\ program|rumba\-voucher\ benefit\ plan|rumba\-voucher\ benefits\ plan|rumba\ voucher\ benefit\ programs|rumba\ voucher\ benefits\ programs|rumba\ voucher\ benefits\-program|rumba–voucher\ benefit\ program|rumba—voucher\ benefit\ program|a\ rumba\ voucher\ benefit\ program|the\ rumba\ voucher\ benefit\ program|a\ rumba\ voucher\ benefits\ program|rumba–voucher–benefit|rumba–voucher–benefits|rumba—voucher—benefit|rumba\ voucher\ benefit\ for\ team|rumba\ voucher\ benefits\ for\ team|rumba\ voucher\ benefit\ for\ the\ team|rumba\ voucher\ benefits\ for\ the\ team|including\ rumba\ voucher\ benefit|including\ rumba\ voucher\ benefits|includes\ a\ rumba\ voucher\ benefit|includes\ the\ rumba\ voucher\ benefit|including\ a\ rumba\ voucher\ benefit|including\ the\ rumba\ voucher\ benefit|your\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ packages|rumba\ voucher\ benefit\ plans|rumba\ voucher\ benefits\ packages|rumba\ voucher\ benefits\ plans|rumba\ voucher\ benefit\ for\ everyone|rumba\ voucher\ benefits\ for\ everyone|rumba\ voucher\ benefit\ for\ members|rumba\ voucher\ benefit\ for\ workers|rumba—voucher—benefits|rumba\ voucher\ benefit\ for\ team\ members|rumba\ voucher\ benefits\ for\ team\ members|rumba\ voucher\ benefit\ for\ colleagues|rumba\ voucher\ benefits\ for\ colleagues|rumba\ voucher\ benefit\ for\ teammates|rumba\ voucher\ benefits\ for\ teammates|rumba\ voucher\ benefits\ for\ workers|rumba\ voucher\ benefit\ for\ all\ workers|rumba\ voucher\ benefit\ for\ personnel|rumba\ voucher\ benefits\ for\ personnel|rumba\ voucher\ benefits\ for\ all\ workers|rumba\ voucher\ benefit\ for\ all\ colleagues|rumba\ voucher\ benefit\ for\ all\ teammates|rumba\ voucher\ benefits\ for\ all\ teammates|rumba\ voucher\ benefit\ for\ all\ personnel|rumba\ voucher\ benefits\ for\ all\ personnel|rumba\ voucher\ benefits\ for\ all\ members|rumba\ voucher\ benefit\ for\ all\ members|rumba\ voucher\ benefit\ program\ for\ employees|rumba\ voucher\ benefits\ program\ for\ employees|rumba\ voucher\ benefit\ plan\ for\ staff|rumba\ voucher\ benefits\ plan\ for\ staff|rumba\ voucher\ benefit\ program\ for\ staff|rumba\ voucher\ benefit\ plan\ for\ employees|rumba\ voucher\ benefits\ program\ for\ staff|rumba\ voucher\ benefits\ plan\ for\ employees|rumba\ voucher\ benefit\ for\ our\ staff|rumba\ voucher\ benefits\ for\ our\ staff|rumba\ voucher\ benefit\ for\ our\ team|rumba\ voucher\ benefits\ for\ our\ team|rumba\ voucher\ benefit\ for\ our\ employees|employee\ rumba\ voucher\ benefit\ program|employee\ rumba\ voucher\ benefit\ plan|employees\ rumba\ voucher\ benefit\ program|staff\ rumba\ voucher\ benefit\ program|monthly\ rumba\ voucher\ benefit|monthly\ rumba\ voucher\ benefits|monthly\ rumba\ voucher\ benefit\ program|monthly\ rumba\ voucher\ benefits\ program|monthly\ rumba\ voucher\ benefit\ plan|monthly\ rumba\ voucher\ benefits\ plan|free\ rumba\ voucher\ benefit\ plan|free\ rumba\ voucher\ benefits\ plan|rumba\ voucher\ benefit\ plan\ provided|rumba\ voucher\ benefits\ plan\ provided|rumba\ voucher\ benefit\ package\ provided|our\ rumba\ voucher\ benefits|rumba\-voucher\ benefit\ for\ staff|rumba\-voucher\ benefits\ for\ staff|rumba\-voucher\ benefit\ for\ employees|rumba\-voucher\ benefit\ for\ team|rumba\-voucher\ benefit\ for\ all\ employees|rumba\-voucher\ benefit\ for\ all\ staff|rumba\ voucher\ benefit\ for\ contractors|rumba\ voucher\ benefits\ for\ contractors|rumba\ voucher\ benefit\ scheme|rumba\ voucher\ benefits\ scheme|a\ rumba\-voucher\-benefit|a\ rumba\-voucher\ benefit|a\ rumba\ voucher\-benefit|the\ rumba\-voucher\-benefit|the\ rumba\-voucher\ benefits|the\ rumba\ voucher\-benefits|the\ rumba\-voucher\-benefits|rumba\-voucher\ benefits\ programs|rumba\-voucher\-benefits\ programs|rumba\ voucher\-benefits\ programs|annual\ rumba\ voucher\ benefit|annual\ rumba\ voucher\ benefits|annual\ rumba\ voucher\ benefit\ program|annual\ rumba\ voucher\ benefit\ plan|rumba\ voucher\ benefit\ for\ interns|rumba\ voucher\ benefits\ for\ interns|rumba\ voucher\ benefit\ program\ for\ interns|generous\ rumba\ voucher\ benefit|generous\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ for\ you|rumba\ voucher\ benefits\ for\ you|with\ a\ rumba\ voucher\ benefit|with\ a\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ program\ for\ team|rumba\ voucher\ benefits\ program\ for\ team|rumba\ voucher\ benefit\ plan\ for\ team|rumba\ voucher\ benefits\ plan\ for\ team|rumba\ voucher\ benefit\ program\ for\ the\ team|rumba\ voucher\ benefit\ plan\ for\ the\ team|rumba\ voucher\ benefit\ program\ for\ our\ team|rumba\ voucher\ benefit\ plan\ for\ our\ team|rumba\ voucher\ benefit\ package\ for\ team|rumba\ voucher\ benefits\ package\ for\ team|rumba\ voucher\ benefit\ programs\ for\ team|rumba\ voucher\ benefit\ plans\ for\ team|rumba\ voucher\ benefit\ for\ new\ hires|rumba\ voucher\ benefits\ for\ new\ hires|rumba\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ rumba\ voucher\ benefit|quarterly\ rumba\ voucher\ benefits|quarterly\ rumba\ voucher\ benefit\ program|quarterly\ rumba\ voucher\ benefit\ plan|rumba\ vouchers\ benefit|rumba\ vouchers\ benefits|rumba\ voucher\ benefit\ monthly|rumba\ voucher\ benefits\ monthly|wellness\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\.\.\.|rumba\ voucher\ benefit\ program\ for\ all\ employees|rumba\ voucher\ benefit\ plan\ for\ all\ staff|rumba\ voucher\ benefit\ package\ for\ employees|rumba\ voucher\ benefit\ program\ for\ contractors|rumba\ voucher\ benefit\ scheme\ for\ employees|rumba\ voucher\ benefit\ for\ all\ team\ members|rumba\ voucher\ benefit\ available\ for\ employees|rumba\ voucher\ benefit\ included\ for\ staff|rumba\ voucher\ benefit\ stipend|rumba\ voucher\ benefit\ of\ \$100|rumba\ voucher\ benefits\ program\ for\ all\ employees|rumba\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ rumba\ voucher\ benefit|free\ monthly\ rumba\ voucher\ benefits|monthly\ free\ rumba\ voucher\ benefit|free\ weekly\ rumba\ voucher\ benefit|free\ annual\ rumba\ voucher\ benefit|free\ quarterly\ rumba\ voucher\ benefit|weekly\ rumba\ voucher\ benefit|weekly\ rumba\ voucher\ benefits|daily\ rumba\ voucher\ benefit|daily\ rumba\ voucher\ benefits|generous\ rumba\ voucher\ benefit\ program|generous\ rumba\ voucher\ benefits\ program|generous\ rumba\ voucher\ benefit\ plan|generous\ rumba\ voucher\ benefit\ package|monthly\ rumba\ voucher\ benefit\ package|monthly\ rumba\ voucher\ benefits\ package|annual\ rumba\ voucher\ benefit\ package|quarterly\ rumba\ voucher\ benefit\ package|weekly\ rumba\ voucher\ benefit\ package|monthly\ rumba\ voucher\ stipend\ benefit|rumba\ voucher\ benefit\ entitlement|rumba\ voucher\ benefits\ entitlement|rumba\ voucher\ benefit\ offer|rumba\ voucher\ benefits\ offer|rumba\ voucher\ benefit\ perk|rumba\ voucher\ benefits\ perk|rumba\ voucher\ benefit\ available\ for\ staff|rumba\ voucher\ benefit\ \(included\)|rumba\ voucher\ benefits\ \(included\)|free\ rumba\ voucher\ benefit\ for\ staff|free\ rumba\ voucher\ benefits\ for\ staff|free\ rumba\ voucher\ benefit\ for\ employees|free\ rumba\ voucher\ benefits\ for\ employees|free\ rumba\ voucher\ benefit\ for\ team|free\ rumba\ voucher\ benefit\ for\ all\ staff|free\ rumba\ voucher\ benefit\ for\ our\ staff|free\ rumba\ voucher\ benefit\ for\ our\ team|our\ rumba\ voucher\ benefit\ program|our\ rumba\ voucher\ benefits\ program|our\ rumba\ voucher\ benefit\ plan|our\ rumba\ voucher\ benefits\ plan|our\ rumba\ voucher\ benefit\ package|our\ rumba\ voucher\ benefits\ package|your\ rumba\ voucher\ benefit\ program|your\ rumba\ voucher\ benefit\ plan|rumba\ voucher\ benefit\ for\ remote\ staff|rumba\ voucher\ benefits\ for\ remote\ staff|rumba\ voucher\ benefit\ for\ remote\ employees|rumba\ voucher\ benefits\ for\ remote\ employees|rumba\ voucher\ benefit\ for\ remote\ team|rumba\ voucher\ benefit\ for\ remote\ workers|rumba\ voucher\ benefit\ for\ remote\ team\ members|remote\ rumba\ voucher\ benefit|remote\ rumba\ voucher\ benefits|remote\ rumba\ voucher\ benefit\ program|rumba\ voucher\ benefit\ for\ hybrid\ staff|rumba\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ for\ on\-site\ staff|staff\ rumba\ voucher\ benefit|staff\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ schemes|rumba\ voucher\ benefits\ schemes|rumba\ voucher\ benefit\ of\ \$50|rumba\ voucher\ benefits\ of\ \$50|rumba\ voucher\ benefit\ of\ \$25|rumba\ voucher\ benefit\ of\ \$200|monthly\ free\ rumba\ voucher\ benefits|free\ monthly\ rumba\ voucher\ benefit\ program|with\ rumba\ voucher\ benefits|with\ the\ rumba\ voucher\ benefit|with\ the\ rumba\ voucher\ benefits|our\ rumba\ voucher\ benefit\ for\ staff|our\ rumba\ voucher\ benefits\ for\ staff|our\ rumba\ voucher\ benefit\ for\ employees|our\ rumba\ voucher\ benefit\ for\ team|your\ rumba\ voucher\ benefit\ for\ staff|rumba\ voucher\ benefits\ provided|rumba\ voucher\ benefit\ provided\ for\ staff|weekly\ rumba\ voucher\ benefit\ program|weekly\ rumba\ voucher\ benefits\ program|weekly\ rumba\ voucher\ benefit\ plan|daily\ rumba\ voucher\ benefit\ program|rumba\ voucher\ benefit\ for\ part\-timers|rumba\ voucher\ benefits\ for\ part\-timers|rumba\ voucher\ benefit\ for\ part\-time\ staff|rumba\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ rumba\ voucher\ benefit|complimentary\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ for\ vendors|rumba\ voucher\ benefits\ for\ vendors|rumba\ voucher\ benefit\ onsite|rumba\ voucher\ benefits\ onsite|rumba\ voucher\ benefit\ on\-site|rumba\ voucher\ benefit\ for\ seasonal\ staff|rumba\ voucher\ benefits\ for\ seasonal\ staff|rumba\ voucher\ benefit\ for\ temporary\ staff|rumba\ voucher\ benefits\ for\ temporary\ staff|rumba\ voucher\ benefit\ for\ contract\ staff|rumba\ voucher\ benefits\ for\ contract\ staff|rumba\ voucher\ benefits\ for\ on\-site\ staff|rumba\ voucher\ benefits\ for\ on\-site\ employees|rumba\ voucher\ benefits\ for\ hybrid\ staff|rumba\ voucher\ benefits\ for\ hybrid\ employees|rumba\ voucher\ benefit\ for\ hybrid\ team|rumba\ voucher\ benefits\ for\ hybrid\ team|rumba\ voucher\ benefits\ for\ remote\ workers|rumba\ voucher\ benefit\ for\ on\-site\ team|rumba\ voucher\ benefits\ for\ on\-site\ team|rumba\ voucher\ benefit\ for\ on\-site\ workers|rumba\ voucher\ benefits\ for\ on\-site\ workers|rumba\ voucher\ benefit\ included\ for\ everyone|rumba\ voucher\ benefits\ included\ for\ everyone|rumba\ voucher\ benefit\ \(free\)|rumba\ voucher\ benefits\ \(free\)|rumba\ voucher\ benefit\ for\ seasonal\ employees|rumba\ voucher\ benefit\ for\ temporary\ employees|seasonal\ rumba\ voucher\ benefit|temporary\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ for\ seasonal\ workers|rumba\ voucher\ benefits\ for\ seasonal\ workers|rumba\ voucher\ benefit\ for\ contract\ workers|rumba\ voucher\ benefits\ for\ contract\ workers|rumba\ voucher\ benefit\ for\ hybrid\ workers|rumba\ voucher\ benefits\ for\ hybrid\ workers|rumba\ voucher\ benefit\ options|rumba\ voucher\ benefits\ options|rumba\ voucher\ benefit\ option|rumba\ voucher\ benefit\ for\ volunteers|rumba\ voucher\ benefits\ for\ volunteers|rumba\ voucher\ benefits\?|rumba\ voucher\ benefits:|rumba\ voucher\ benefits\.|rumba\ voucher\ benefits!|rumba\ voucher\ benefits\)|rumba\ voucher\ benefit\ included\ for\ all|employees\ rumba\ voucher\ benefit|employees\ rumba\ voucher\ benefits|a\ rumba\ voucher\ benefit\ for\ employees|a\ rumba\ voucher\ benefit\ for\ staff|the\ rumba\ voucher\ benefit\ for\ employees|the\ rumba\ voucher\ benefit\ for\ staff|rumba\ voucher\ benefit\ for\ the\ whole\ team|rumba\ voucher\ benefits\ for\ the\ whole\ team|rumba\ voucher\ benefit\ for\ everybody|rumba\ voucher\ benefits\ for\ everybody|paid\ rumba\ voucher\ benefit|paid\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ reimbursement|rumba\ voucher\ benefits\ reimbursement|rumba\ voucher\ benefit\ for\ new\ staff|rumba\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ rumba\ voucher\ benefit|includes\ generous\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ for\ new\ employees|rumba\ voucher\ benefits\ for\ new\ employees|rumba\ voucher\ benefit\ for\ all|rumba\ voucher\ benefits\ for\ all|rumba\ voucher\ benefit\ for\ the\ staff|rumba\ voucher\ benefits\ for\ the\ staff|rumba\ voucher\ benefit\ for\ the\ employees|rumba\ voucher\ benefits\ for\ the\ employees|rumba\ voucher\ benefit\ for\ people|rumba\ voucher\ benefits\ for\ people|rumba\ voucher\ benefit\ for\ the\ office|rumba\ voucher\ benefits\ for\ the\ office|offers\ rumba\ voucher\ benefit|offers\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ at\ no\ cost|rumba\ voucher\ benefits\ at\ no\ cost|rumba\ voucher\ benefit\ annually|rumba\ voucher\ benefits\ annually|rumba\ voucher\ benefit\ yearly|rumba\ voucher\ benefits\ yearly|rumba\ voucher\ benefit\ for\ staff\ members|rumba\ voucher\ benefits\ for\ staff\ members|rumba\ voucher\ benefit\ of\ \$75|rumba\ voucher\ benefit\ of\ \$150|rumba\ voucher\ benefit\ of\ \$1000|yearly\ rumba\ voucher\ benefit|yearly\ rumba\ voucher\ benefits|we\ offer\ a\ rumba\ voucher\ benefit|we\ offer\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ applies|rumba\ voucher\ benefits\ apply|rumba\ voucher\ benefit\ eligibility|rumba\ voucher\ benefits\ eligibility|rumba\ voucher\ benefit\ for\ freelancers|rumba\ voucher\ benefits\ for\ freelancers|rumba\ voucher\ benefit\ for\ gig\ workers|rumba\ voucher\ benefit\ for\ shift\ workers|rumba\ voucher\ benefit\ for\ night\ staff|rumba\ voucher\ benefit\ for\ weekend\ staff|rumba\ voucher\ benefit\ for\ hourly\ staff|rumba\ voucher\ benefit\ for\ managers|rumba\ voucher\ benefit\ for\ directors|rumba\ voucher\ benefit\ for\ drivers|rumba\ voucher\ benefit\ for\ nurses|rumba\ voucher\ benefit\ for\ trainees|rumba\ voucher\ benefit\ for\ part\-time\ workers|rumba\ voucher\ benefits\ for\ part\-time\ workers|rumba\ voucher\ benefit\ for\ full\-time\ workers|rumba\ voucher\ benefits\ for\ full\-time\ workers|rumba\ voucher\ benefit\ for\ our\ contractors|rumba\ voucher\ benefits\ for\ our\ contractors|rumba\ voucher\ benefit\ of\ \$250|rumba\ voucher\ benefit\ of\ \$300|rumba\ voucher\ benefit\ worth\ \$100|rumba\ voucher\ benefit\ worth\ \$500|rumba\ voucher\ benefit\ up\ to\ \$100|rumba\ voucher\ benefits\ up\ to\ \$100|rumba\ voucher\ benefit\ \(monthly\)|rumba\ voucher\ benefits\ \(monthly\)|rumba\ voucher\ benefit\ \(remote\)|rumba\ voucher\ benefit\ \(for\ employees\)|rumba\ voucher\ benefit\ subsidy|rumba\ voucher\ benefit\ discount|rumba\ voucher\ benefit\ voucher|subsidized\ rumba\ voucher\ benefit|subsidized\ rumba\ voucher\ benefits|company\ rumba\ voucher\ benefit|company\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ –\ program|rumba\ voucher\ benefit\ –\ included|rumba\ voucher\ benefit!!|rumba\ voucher\ benefits!!|rumba\ voucher\ benefit!\?|rumba\ voucher\ benefit\ for\ students|rumba\ voucher\ benefits\ for\ students|rumba\ voucher\ benefit\ for\ learners|rumba\ voucher\ benefits\ for\ learners|rumba\ voucher\ benefit\ for\ pupils|rumba\ voucher\ benefit\ for\ teachers|rumba\ voucher\ benefit\ for\ parents|rumba\ voucher\ benefit\ for\ graduates|rumba\ voucher\ benefit\ for\ alumni|rumba\ voucher\ benefit\ for\ a\ student|student\ rumba\ voucher\ benefit|student\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ credit|rumba\ voucher\ benefits\ credit|rumba\ voucher\ benefit\ credits|rumba\ voucher\ benefit\ worth\ \$250|rumba\ voucher\ benefits\ worth\ \$250|rumba\ voucher\ benefit\ worth\ \$50|rumba\ voucher\ benefit\ worth\ \$200|rumba\ voucher\ benefit\ worth\ \$75|rumba\ voucher\ benefit\ worth\ \$150|rumba\ voucher\ benefit\ of\ \$500|rumba\ voucher\ benefits\ of\ \$500|rumba\ voucher\ benefit\ up\ to\ \$250|rumba\ voucher\ benefits\ up\ to\ \$250|rumba\ voucher\ benefit\ allowance|rumba\ voucher\ benefits\ allowance|rumba\ voucher\ benefit\ cashback|rumba\ voucher\ benefit\ rebate|rumba\ voucher\ benefit\ refund|rumba\ voucher\ benefit\-programs|rumba\ voucher\ benefits\-programs|rumba\ voucher\ benefit\-plans|rumba\ voucher\ benefit\-packages|rumba\ voucher\ benefit–program|rumba\ voucher\ benefit–programs|rumba\ voucher\ benefit–plan|rumba\ voucher\ benefit–plans|rumba\ voucher\ benefit–package|rumba\ voucher\ benefit–packages|rumba\ voucher\ benefits–program|rumba\ voucher\ benefits–programs|rumba\ voucher\ benefit—program|rumba\ voucher\ benefit—programs|rumba\ voucher\ benefit—plan|rumba\ voucher\ benefit—package|rumba\ voucher\ benefit\ \(staff\)|rumba\ voucher\ benefits\ \(staff\)|rumba\ voucher\ benefit\ \(employees\)|rumba\ voucher\ benefit\ \(team\)|rumba\ voucher\ benefit\ \(all\ staff\)|rumba\ voucher\ benefit\ \(everyone\)|rumba\ voucher\ benefit\ \(for\ staff\)|no\ rumba\ voucher\ benefit|no\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ policy|rumba\ voucher\ benefits\ policy|rumba\ voucher\ benefit\ policies|rumba\ voucher\ benefits–plan|rumba\ voucher\ benefits–plans|rumba\ voucher\ benefits–package|rumba\ voucher\ benefits–packages|rumba\ voucher\ benefits—program|rumba\ voucher\ benefits—programs|rumba\ voucher\ benefits—plan|rumba\ voucher\ benefits—plans|rumba\ voucher\ benefits—package|rumba\ voucher\ benefits—packages|rumba\ voucher\ benefit—plans|rumba\ voucher\ benefit—packages|rumba\ voucher\ benefit\-perk|rumba\ voucher\ benefit\-perks|rumba\ voucher\ benefits\-perk|rumba\ voucher\ benefit\-scheme|rumba\ voucher\ benefit\-schemes|rumba\ voucher\ benefit\-option|rumba\ voucher\ benefit\-options|rumba\ voucher\ benefit\-policy|rumba\ voucher\ benefit\-policies|rumba\ voucher\ benefit\-entitlement|rumba\ voucher\ benefit\-reimbursement|rumba\ voucher\ benefit\-stipend|rumba\ voucher\ benefit\-allowance|a\ rumba\ voucher\ benefit\ plan|a\ rumba\ voucher\ benefit\ plans|a\ rumba\ voucher\ benefit\ package|a\ rumba\ voucher\ benefit\ packages|a\ rumba\ voucher\ benefits\ plan|a\ rumba\ voucher\ benefits\ package|a\ rumba\ voucher\ benefit\ perk|a\ rumba\ voucher\ benefit\ scheme|a\ rumba\ voucher\ benefit\ policy|the\ rumba\ voucher\ benefit\ plan|the\ rumba\ voucher\ benefit\ package|the\ rumba\ voucher\ benefits\ plan|the\ rumba\ voucher\ benefits\ package|the\ rumba\ voucher\ benefit\ perk|the\ rumba\ voucher\ benefit\ scheme|rumba\ voucher\ benefit\ today|rumba\ voucher\ benefits\ today|rumba\ voucher\ benefit\ now|rumba\ voucher\ benefits\ now|rumba\ voucher\ benefit\ plan\ today|rumba\ voucher\ benefit\ program\ today|rumba\ voucher\ benefit\ of\ \$400|rumba\ voucher\ benefits\ of\ \$400|rumba\ voucher\ benefit\ worth\ \$400|rumba\ voucher\ benefits\ worth\ \$400|rumba\ voucher\ benefit\ up\ to\ \$400|rumba\ voucher\ benefits\ up\ to\ \$400|rumba\ voucher\ benefit\ of\ \$600|rumba\ voucher\ benefits\ of\ \$600|rumba\ voucher\ benefit\ worth\ \$600|rumba\ voucher\ benefits\ worth\ \$600|rumba\ voucher\ benefit\ up\ to\ \$600|rumba\ voucher\ benefits\ up\ to\ \$600|rumba\ voucher\ benefit\ of\ \$800|rumba\ voucher\ benefits\ of\ \$800|rumba\ voucher\ benefit\ worth\ \$800|rumba\ voucher\ benefits\ worth\ \$800|rumba\ voucher\ benefit\ up\ to\ \$800|rumba\ voucher\ benefits\ up\ to\ \$800|rumba\ voucher\ benefit\ for\ dads|rumba\ voucher\ benefits\ for\ dads|rumba\ voucher\ benefit\ for\ fathers|rumba\ voucher\ benefits\ for\ fathers|rumba\ voucher\ benefits\ for\ parents|rumba\ voucher\ benefit\ for\ crew|rumba\ voucher\ benefits\ for\ crew|rumba\ voucher\ benefit\ for\ aides|rumba\ voucher\ benefits\ for\ aides|rumba\ voucher\ benefit\ for\ temps|rumba\ voucher\ benefits\ for\ temps|rumba\ voucher\ benefit\ for\ helpers|rumba\ voucher\ benefits\ for\ helpers|rumba\ voucher\ benefit\ for\ apprentices|rumba\ voucher\ benefits\ for\ apprentices|rumba\ voucher\ benefit\ for\ applicants|rumba\ voucher\ benefits\ for\ applicants|rumba\ voucher\ benefit\ for\ candidates|rumba\ voucher\ benefits\ for\ candidates|rumba\ voucher\ benefit\ for\ executives|rumba\ voucher\ benefits\ for\ executives|rumba\ voucher\ benefit\ bonus|rumba\ voucher\ benefits\ bonus|rumba\ voucher\ benefit\ grant|rumba\ voucher\ benefits\ grant|rumba\ voucher\ benefit\ points|rumba\ voucher\ benefits\ points|rumba\ voucher\ benefit\ reward|rumba\ voucher\ benefits\ reward|rumba\ voucher\ benefit\ coverage|rumba\ voucher\ benefits\ coverage|rumba\ voucher\ benefit\ fund|rumba\ voucher\ benefits\ fund|rumba\ voucher\ benefit\ support|rumba\ voucher\ benefits\ support|additional\ rumba\ voucher\ benefit|additional\ rumba\ voucher\ benefits|extra\ rumba\ voucher\ benefit|extra\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ \$400|rumba\ voucher\ benefits\ \$400|rumba\ voucher\ benefit\ \$600|rumba\ voucher\ benefits\ \$600|rumba\ voucher\ benefit\ \$800|rumba\ voucher\ benefits\ \$800|rumba\ voucher\ benefit\ \$900|rumba\ voucher\ benefits\ \$900|rumba\ voucher\ benefit\ of\ \$900|rumba\ voucher\ benefits\ of\ \$900|rumba\ voucher\ benefit\ worth\ \$900|rumba\ voucher\ benefits\ worth\ \$900|rumba\ voucher\ benefit\ up\ to\ \$900|rumba\ voucher\ benefits\ up\ to\ \$900|rumba\ voucher\ benefit\ for\ moms|rumba\ voucher\ benefits\ for\ moms|rumba\ voucher\ benefit\ for\ mothers|rumba\ voucher\ benefits\ for\ mothers|rumba\ voucher\ benefit\ for\ kids|rumba\ voucher\ benefits\ for\ kids|rumba\ voucher\ benefit\ for\ children|rumba\ voucher\ benefits\ for\ children|rumba\ voucher\ benefit\ for\ seniors|rumba\ voucher\ benefits\ for\ seniors|rumba\ voucher\ benefit\ for\ retirees|rumba\ voucher\ benefits\ for\ retirees|rumba\ voucher\ benefit\ for\ veterans|rumba\ voucher\ benefits\ for\ veterans|rumba\ voucher\ benefit\ for\ spouses|rumba\ voucher\ benefits\ for\ spouses|rumba\ voucher\ benefit\ for\ partners|rumba\ voucher\ benefits\ for\ partners|rumba\ voucher\ benefit\ for\ families|rumba\ voucher\ benefits\ for\ families|rumba\ voucher\ benefit\ for\ dependents|rumba\ voucher\ benefits\ for\ dependents|rumba\ voucher\ benefit\ card|rumba\ voucher\ benefits\ card|rumba\ voucher\ benefit\ pass|rumba\ voucher\ benefits\ pass|rumba\ voucher\ benefit\ access|rumba\ voucher\ benefits\ access|rumba\ voucher\ benefit\ entry|rumba\ voucher\ benefits\ entry|rumba\ voucher\ benefit\ \$1000|rumba\ voucher\ benefits\ \$1000|rumba\ voucher\ benefit\ worth\ \$1000|rumba\ voucher\ benefits\ worth\ \$1000|rumba\ voucher\ benefit\ up\ to\ \$1000|rumba\ voucher\ benefits\ up\ to\ \$1000|rumba\ voucher\ benefit\ \$125|rumba\ voucher\ benefits\ \$125|rumba\ voucher\ benefit\ \$175|rumba\ voucher\ benefits\ \$175|rumba\ voucher\ benefit\ for\ grandparents|rumba\ voucher\ benefits\ for\ grandparents|rumba\ voucher\ benefit\ for\ toddlers|rumba\ voucher\ benefits\ for\ toddlers|rumba\ voucher\ benefit\ for\ infants|rumba\ voucher\ benefits\ for\ infants|rumba\ voucher\ benefit\ for\ babies|rumba\ voucher\ benefits\ for\ babies|rumba\ voucher\ benefit\ for\ teens|rumba\ voucher\ benefits\ for\ teens|rumba\ voucher\ benefit\ for\ teenagers|rumba\ voucher\ benefits\ for\ teenagers|rumba\ voucher\ benefit\ for\ adults|rumba\ voucher\ benefits\ for\ adults|rumba\ voucher\ benefit\ for\ women|rumba\ voucher\ benefits\ for\ women|rumba\ voucher\ benefit\ for\ men|rumba\ voucher\ benefits\ for\ men|rumba\ voucher\ benefit\ for\ girls|rumba\ voucher\ benefits\ for\ girls|rumba\ voucher\ benefit\ for\ boys|rumba\ voucher\ benefits\ for\ boys|rumba\ voucher\ benefit\ ticket|rumba\ voucher\ benefits\ ticket|rumba\ voucher\ benefits\ voucher|rumba\ voucher\ benefit\ membership|rumba\ voucher\ benefits\ membership|rumba\ voucher\ benefit\ subscription|rumba\ voucher\ benefits\ subscription|rumba\ voucher\ benefit\ \$1500|rumba\ voucher\ benefits\ \$1500|rumba\ voucher\ benefit\ worth\ \$1500|rumba\ voucher\ benefits\ worth\ \$1500|rumba\ voucher\ benefit\ up\ to\ \$1500|rumba\ voucher\ benefits\ up\ to\ \$1500|rumba\ voucher\ benefit\ \$225|rumba\ voucher\ benefits\ \$225|rumba\ voucher\ benefit\ \$275|rumba\ voucher\ benefits\ \$275|rumba\ voucher\ benefit\ is\ included|rumba\ voucher\ benefits\ are\ included|rumba\ voucher\ benefit\ is\ provided|rumba\ voucher\ benefits\ are\ provided|rumba\ voucher\ benefit\ \-\ included|rumba\ voucher\ benefits\ \-\ included|rumba\ voucher\ benefit\ \-\ provided|rumba\ voucher\ benefits\ \-\ provided|a\ monthly\ rumba\ voucher\ benefit|a\ monthly\ rumba\ voucher\ benefits|the\ monthly\ rumba\ voucher\ benefit|rumba\ voucher\ benefit\ per\ month|rumba\ voucher\ benefits\ per\ month|rumba\ voucher\ benefit\ per\ year|rumba\ voucher\ benefits\ per\ year|rumba\ voucher\ benefit\ \(worth\ \$100\)|rumba\ voucher\ benefits\ \(worth\ \$100\)|rumba\ voucher\ benefit\ \&\ more|rumba\ voucher\ benefits\ \&\ more|rumba\ voucher\ benefit\ from\ day\ one|rumba\ voucher\ benefits\ from\ day\ one|rumba\ voucher\ benefit\ for\ every\ employee|rumba\ voucher\ benefits\ for\ every\ employee|rumba\ voucher\ benefit\ for\ each\ employee|rumba\ voucher\ benefits\ for\ each\ employee|rumba\ voucher\ benefit\ for\ every\ worker|rumba\ voucher\ benefits\ for\ every\ worker|rumba\ voucher\ benefit\ for\ each\ worker|rumba\ voucher\ benefits\ for\ each\ worker|rumba\ voucher\ benefit\ for\ employee|rumba\ voucher\ benefits\ for\ employee|rumba\ voucher\ benefit\ for\ worker|rumba\ voucher\ benefits\ for\ worker|rumba\ voucher\ benefit\ for\ all\ the\ staff|rumba\ voucher\ benefits\ for\ all\ the\ staff|rumba\ voucher\ benefit\ for\ all\ the\ employees|rumba\ voucher\ benefits\ for\ all\ the\ employees|rumba\ voucher\ benefit\ perks|rumba\ voucher\ benefits\ perks|rumba\ voucher\ benefit\ weekly|rumba\ voucher\ benefits\ weekly|rumba\ voucher\ benefit\ \$700|rumba\ voucher\ benefits\ \$700|rumba\ voucher\ benefit\ \$500|rumba\ voucher\ benefits\ \$500|rumba\ voucher\ benefit\ worth\ \$950|rumba\ voucher\ benefits\ worth\ \$950|rumba\ voucher\ benefit\ worth\ \$700|rumba\ voucher\ benefits\ worth\ \$700|rumba\ voucher\ benefit\ up\ to\ \$700|rumba\ voucher\ benefits\ up\ to\ \$700|rumba\ voucher\ benefit\ for\ sons|rumba\ voucher\ benefits\ for\ sons|rumba\ voucher\ benefit\ for\ daughters|rumba\ voucher\ benefits\ for\ daughters|rumba\ voucher\ benefit\ for\ siblings|rumba\ voucher\ benefits\ for\ siblings|rumba\ voucher\ benefit\ for\ brothers|rumba\ voucher\ benefits\ for\ brothers|rumba\ voucher\ benefit\ for\ sisters|rumba\ voucher\ benefits\ for\ sisters|rumba\ voucher\ benefit\ for\ husbands|rumba\ voucher\ benefits\ for\ husbands|rumba\ voucher\ benefit\ for\ wives|rumba\ voucher\ benefits\ for\ wives|rumba\ voucher\ benefit\ for\ grandchildren|rumba\ voucher\ benefits\ for\ grandchildren|rumba\ voucher\ benefit\ for\ nieces|rumba\ voucher\ benefits\ for\ nieces|rumba\ voucher\ benefit\ for\ nephews|rumba\ voucher\ benefits\ for\ nephews|rumba\ voucher\ benefit\ for\ uncles|rumba\ voucher\ benefits\ for\ uncles|rumba\ voucher\ benefit\ for\ aunts|rumba\ voucher\ benefits\ for\ aunts|rumba\ voucher\ benefit\ for\ cousins|rumba\ voucher\ benefits\ for\ cousins|rumba\ voucher\ benefit\ wallet|rumba\ voucher\ benefits\ wallet|rumba\ voucher\ benefit\ gift|rumba\ voucher\ benefits\ gift|rumba\ voucher\ benefit\ coupon|rumba\ voucher\ benefits\ coupon|rumba\ voucher\ benefit\ deal|rumba\ voucher\ benefits\ deal|rumba\ voucher\ benefit\ credit\ card|rumba\ voucher\ benefits\ credit\ card|rumba\ voucher\ benefit\ gift\ card|rumba\ voucher\ benefits\ gift\ card|rumba\ voucher\ benefit\ \$2000|rumba\ voucher\ benefits\ \$2000|rumba\ voucher\ benefit\ worth\ \$2000|rumba\ voucher\ benefits\ worth\ \$2000|rumba\ voucher\ benefit\ up\ to\ \$2000|rumba\ voucher\ benefits\ up\ to\ \$2000|rumba\ voucher\ benefit\ \$325|rumba\ voucher\ benefits\ \$325|rumba\ voucher\ benefit\ \$375|rumba\ voucher\ benefits\ \$375|rumba\ voucher\ benefit…|rumba\ voucher\ benefits…|rumba\ voucher\ benefit\ …|rumba\ voucher\ benefits\ …|rumba\ voucher\ benefit\-|rumba\ voucher\ benefits\-|rumba\ voucher\ benefit\ \-|rumba\ voucher\ benefits\ \-|rumba\ voucher\ benefit–|rumba\ voucher\ benefits–|rumba\ voucher\ benefit—|rumba\ voucher\ benefits—|rumba\ voucher\ benefit\ wallet\ for\ employees|rumba\ voucher\ benefits\ wallet\ for\ employees|rumba\ voucher\ benefit\ wallet\ for\ staff|rumba\ voucher\ benefits\ wallet\ for\ staff|rumba\ voucher\ benefit\ for\ in\-laws|rumba\ voucher\ benefits\ for\ in\-laws|rumba\ voucher\ benefit\ for\ stepchildren|rumba\ voucher\ benefits\ for\ stepchildren|rumba\ voucher\ benefit\ for\ stepkids|rumba\ voucher\ benefits\ for\ stepkids|rumba\ voucher\ benefit\ for\ foster\ children|rumba\ voucher\ benefits\ for\ foster\ children|rumba\ voucher\ benefit\ for\ adopted\ children|rumba\ voucher\ benefits\ for\ adopted\ children|rumba\ voucher\ benefit\ for\ godchildren|rumba\ voucher\ benefits\ for\ godchildren|rumba\ voucher\ benefit\ for\ grandsons|rumba\ voucher\ benefits\ for\ grandsons|rumba\ voucher\ benefit\ for\ granddaughters|rumba\ voucher\ benefits\ for\ granddaughters|rumba\ voucher\ benefit\ for\ great\-grandchildren|rumba\ voucher\ benefits\ for\ great\-grandchildren|rumba\ voucher\ benefit\ for\ parents\-in\-law|rumba\ voucher\ benefits\ for\ parents\-in\-law|rumba\ voucher\ benefit\ for\ mothers\-in\-law|rumba\ voucher\ benefits\ for\ mothers\-in\-law|rumba\ voucher\ benefit\ for\ fathers\-in\-law|rumba\ voucher\ benefits\ for\ fathers\-in\-law|rumba\ voucher\ benefit\ for\ sisters\-in\-law|rumba\ voucher\ benefits\ for\ sisters\-in\-law|rumba\ voucher\ benefit\ for\ brothers\-in\-law|rumba\ voucher\ benefits\ for\ brothers\-in\-law|rumba\ voucher\ benefit\ check|rumba\ voucher\ benefits\ check|rumba\ voucher\ benefit\ payout|rumba\ voucher\ benefits\ payout|rumba\ voucher\ benefit\ app|rumba\ voucher\ benefits\ app|rumba\ voucher\ benefit\ portal|rumba\ voucher\ benefits\ portal|rumba\ voucher\ benefit\ account|rumba\ voucher\ benefits\ account|rumba\ voucher\ benefit\ balance|rumba\ voucher\ benefits\ balance|rumba\ voucher\ benefit\ \$2500|rumba\ voucher\ benefits\ \$2500|rumba\ voucher\ benefit\ worth\ \$2500|rumba\ voucher\ benefits\ worth\ \$2500|rumba\ voucher\ benefit\ up\ to\ \$2500|rumba\ voucher\ benefits\ up\ to\ \$2500|rumba\ voucher\ benefit\ \$100|rumba\ voucher\ benefits\ \$100|rumba\ voucher\ benefit\ \$425|rumba\ voucher\ benefits\ \$425|rumba\ voucher\ benefit\ \$475|rumba\ voucher\ benefits\ \$475|rumba\ voucher\ benefit\ each\ month|rumba\ voucher\ benefits\ each\ month|rumba\ voucher\ benefit\ every\ month|rumba\ voucher\ benefits\ every\ month|rumba\ voucher\ benefit\ each\ year|rumba\ voucher\ benefits\ each\ year|rumba\ voucher\ benefit\ every\ year|rumba\ voucher\ benefits\ every\ year|rumba\ voucher\ benefit\ each\ week|rumba\ voucher\ benefits\ each\ week|rumba\ voucher\ benefit\ every\ week|rumba\ voucher\ benefits\ every\ week|rumba\ voucher\ benefit\ each\ day|rumba\ voucher\ benefits\ each\ day|rumba\ voucher\ benefit\ every\ day|rumba\ voucher\ benefits\ every\ day|rumba\ voucher\ benefit\ per\ week|rumba\ voucher\ benefits\ per\ week|rumba\ voucher\ benefit\ per\ day|rumba\ voucher\ benefits\ per\ day|rumba\ voucher\ benefit;|rumba\ voucher\ benefits;|rumba\ voucher\ benefit,|rumba\ voucher\ benefits,|rumba\ voucher\ benefit\ check\ for\ employees|rumba\ voucher\ benefits\ check\ for\ employees|rumba\ voucher\ benefit\ account\ for\ staff|rumba\ voucher\ benefits\ account\ for\ staff|free\ rumba\ voucher\ benefits\ for\ all\ staff|free\ rumba\ voucher\ benefit\ for\ all\ employees|free\ rumba\ voucher\ benefits\ for\ all\ employees|free\ rumba\ voucher\ benefits\ for\ team|free\ rumba\ voucher\ benefit\ for\ volunteers|free\ rumba\ voucher\ benefits\ for\ volunteers|free\ rumba\ voucher\ benefit\ for\ workers|free\ rumba\ voucher\ benefits\ for\ workers|free\ rumba\ voucher\ benefit\ for\ everyone|free\ rumba\ voucher\ benefits\ for\ everyone|free\ rumba\ voucher\ benefit\ for\ team\ members|free\ rumba\ voucher\ benefits\ for\ team\ members|free\ rumba\ voucher\ benefit\ for\ colleagues|free\ rumba\ voucher\ benefits\ for\ colleagues|includes\ rumba\ voucher\ benefit\ for\ staff|includes\ rumba\ voucher\ benefits\ for\ staff|includes\ rumba\ voucher\ benefit\ for\ employees|includes\ rumba\ voucher\ benefits\ for\ employees|includes\ rumba\ voucher\ benefit\ for\ all\ staff|includes\ rumba\ voucher\ benefits\ for\ all\ staff|includes\ rumba\ voucher\ benefit\ for\ all\ employees|includes\ rumba\ voucher\ benefits\ for\ all\ employees|includes\ rumba\ voucher\ benefit\ for\ team|includes\ rumba\ voucher\ benefits\ for\ team|includes\ rumba\ voucher\ benefit\ for\ volunteers|includes\ rumba\ voucher\ benefits\ for\ volunteers|includes\ rumba\ voucher\ benefit\ for\ workers|includes\ rumba\ voucher\ benefits\ for\ workers|includes\ rumba\ voucher\ benefit\ for\ everyone|includes\ rumba\ voucher\ benefits\ for\ everyone|includes\ rumba\ voucher\ benefit\ for\ team\ members|includes\ rumba\ voucher\ benefits\ for\ team\ members|includes\ rumba\ voucher\ benefit\ for\ colleagues|includes\ rumba\ voucher\ benefits\ for\ colleagues|with\ rumba\ voucher\ benefit\ for\ staff|with\ rumba\ voucher\ benefits\ for\ staff|with\ rumba\ voucher\ benefit\ for\ employees|with\ rumba\ voucher\ benefits\ for\ employees|with\ rumba\ voucher\ benefit\ for\ all\ staff|with\ rumba\ voucher\ benefits\ for\ all\ staff|with\ rumba\ voucher\ benefit\ for\ all\ employees|with\ rumba\ voucher\ benefits\ for\ all\ employees|with\ rumba\ voucher\ benefit\ for\ team|with\ rumba\ voucher\ benefits\ for\ team|with\ rumba\ voucher\ benefit\ for\ volunteers|with\ rumba\ voucher\ benefits\ for\ volunteers|with\ rumba\ voucher\ benefit\ for\ workers|with\ rumba\ voucher\ benefits\ for\ workers|with\ rumba\ voucher\ benefit\ for\ everyone|with\ rumba\ voucher\ benefits\ for\ everyone|with\ rumba\ voucher\ benefit\ for\ team\ members|with\ rumba\ voucher\ benefits\ for\ team\ members|with\ rumba\ voucher\ benefit\ for\ colleagues|with\ rumba\ voucher\ benefits\ for\ colleagues|our\ rumba\ voucher\ benefits\ for\ employees|our\ rumba\ voucher\ benefit\ for\ all\ staff|our\ rumba\ voucher\ benefits\ for\ all\ staff|our\ rumba\ voucher\ benefit\ for\ all\ employees|our\ rumba\ voucher\ benefits\ for\ all\ employees|our\ rumba\ voucher\ benefits\ for\ team|our\ rumba\ voucher\ benefit\ for\ volunteers|our\ rumba\ voucher\ benefits\ for\ volunteers|our\ rumba\ voucher\ benefit\ for\ workers|our\ rumba\ voucher\ benefits\ for\ workers|our\ rumba\ voucher\ benefit\ for\ everyone|our\ rumba\ voucher\ benefits\ for\ everyone|our\ rumba\ voucher\ benefit\ for\ team\ members|our\ rumba\ voucher\ benefits\ for\ team\ members|our\ rumba\ voucher\ benefit\ for\ colleagues|our\ rumba\ voucher\ benefits\ for\ colleagues|your\ rumba\ voucher\ benefits\ for\ staff|your\ rumba\ voucher\ benefit\ for\ employees|your\ rumba\ voucher\ benefits\ for\ employees|your\ rumba\ voucher\ benefit\ for\ all\ staff|your\ rumba\ voucher\ benefits\ for\ all\ staff|your\ rumba\ voucher\ benefit\ for\ all\ employees|your\ rumba\ voucher\ benefits\ for\ all\ employees|your\ rumba\ voucher\ benefit\ for\ team|your\ rumba\ voucher\ benefits\ for\ team|your\ rumba\ voucher\ benefit\ for\ volunteers|your\ rumba\ voucher\ benefits\ for\ volunteers|your\ rumba\ voucher\ benefit\ for\ workers|your\ rumba\ voucher\ benefits\ for\ workers|your\ rumba\ voucher\ benefit\ for\ everyone|your\ rumba\ voucher\ benefits\ for\ everyone|your\ rumba\ voucher\ benefit\ for\ team\ members|your\ rumba\ voucher\ benefits\ for\ team\ members|your\ rumba\ voucher\ benefit\ for\ colleagues|your\ rumba\ voucher\ benefits\ for\ colleagues|rumba\ voucher\ benefit\ for\ widows|rumba\ voucher\ benefits\ for\ widows|rumba\ voucher\ benefit\ for\ widowers|rumba\ voucher\ benefits\ for\ widowers|rumba\ voucher\ benefit\ for\ orphans|rumba\ voucher\ benefits\ for\ orphans|rumba\ voucher\ benefit\ for\ foster\ parents|rumba\ voucher\ benefits\ for\ foster\ parents|rumba\ voucher\ benefit\ for\ single\ parents|rumba\ voucher\ benefits\ for\ single\ parents|rumba\ voucher\ benefit\ for\ new\ parents|rumba\ voucher\ benefits\ for\ new\ parents|rumba\ voucher\ benefit\ for\ expecting\ mothers|rumba\ voucher\ benefits\ for\ expecting\ mothers|rumba\ voucher\ benefit\ for\ pregnant\ women|rumba\ voucher\ benefits\ for\ pregnant\ women|rumba\ voucher\ benefit\ helpline|rumba\ voucher\ benefits\ helpline|rumba\ voucher\ benefit\ hotline|rumba\ voucher\ benefits\ hotline|rumba\ voucher\ benefit\ center|rumba\ voucher\ benefits\ center|rumba\ voucher\ benefit\ centre|rumba\ voucher\ benefits\ centre|rumba\ voucher\ benefit\ office|rumba\ voucher\ benefits\ office|rumba\ voucher\ benefit\ desk|rumba\ voucher\ benefits\ desk|rumba\ voucher\ benefit\ line|rumba\ voucher\ benefits\ line|rumba\ voucher\ benefit\ \$3000|rumba\ voucher\ benefits\ \$3000|rumba\ voucher\ benefit\ worth\ \$3000|rumba\ voucher\ benefits\ worth\ \$3000|rumba\ voucher\ benefit\ up\ to\ \$3000|rumba\ voucher\ benefits\ up\ to\ \$3000|rumba\ voucher\ benefit\ \$525|rumba\ voucher\ benefits\ \$525|rumba\ voucher\ benefit\ \$575|rumba\ voucher\ benefits\ \$575|rumba\ voucher\ benefit\ twice\ a\ month|rumba\ voucher\ benefits\ twice\ a\ month|rumba\ voucher\ benefit\ twice\ a\ year|rumba\ voucher\ benefits\ twice\ a\ year|rumba\ voucher\ benefit\ once\ a\ month|rumba\ voucher\ benefits\ once\ a\ month|rumba\ voucher\ benefit\ once\ a\ year|rumba\ voucher\ benefits\ once\ a\ year|rumba\ voucher\ benefit\.\.|rumba\ voucher\ benefits\.\.|free\ rumba\-voucher\ benefit|free\ rumba\-voucher\ benefits|includes\ rumba\-voucher\ benefit|includes\ rumba\-voucher\ benefits|with\ rumba\-voucher\ benefit|with\ rumba\-voucher\ benefits|our\ rumba\-voucher\ benefit|our\ rumba\-voucher\ benefits|your\ rumba\-voucher\ benefit|your\ rumba\-voucher\ benefits|a\ rumba\-voucher\ benefits|the\ rumba\-voucher\ benefit|monthly\ rumba\-voucher\ benefit|monthly\ rumba\-voucher\ benefits|annual\ rumba\-voucher\ benefit|annual\ rumba\-voucher\ benefits|generous\ rumba\-voucher\ benefit|generous\ rumba\-voucher\ benefits|paid\ rumba\-voucher\ benefit|paid\ rumba\-voucher\ benefits|rumba\-voucher\ benefits\ for\ employees|rumba\-voucher\ benefits\ for\ all\ staff|rumba\-voucher\ benefits\ for\ all\ employees|rumba\-voucher\ benefits\ for\ team|rumba\-voucher\ benefit\ for\ volunteers|rumba\-voucher\ benefits\ for\ volunteers|rumba\-voucher\ benefit\ for\ workers|rumba\-voucher\ benefits\ for\ workers|rumba\-voucher\ benefit\ for\ everyone|rumba\-voucher\ benefits\ for\ everyone|rumba\-voucher\ benefit\ for\ team\ members|rumba\-voucher\ benefits\ for\ team\ members|rumba\-voucher\ benefit\ for\ colleagues|rumba\-voucher\ benefits\ for\ colleagues|rumba\-voucher\ benefit\ for\ contractors|rumba\-voucher\ benefits\ for\ contractors|rumba\-voucher\ benefit\ for\ interns|rumba\-voucher\ benefits\ for\ interns|rumba\-voucher\ benefit\ package|rumba\-voucher\ benefits\ package|rumba\-voucher\ benefit\ scheme|rumba\-voucher\ benefits\ scheme|rumba\-voucher\ benefit\ policy|rumba\-voucher\ benefits\ policy|rumba\-voucher\ benefit\ perk|rumba\-voucher\ benefits\ perk|rumba\-voucher\ benefit\ options|rumba\-voucher\ benefits\ options|rumba\ voucher\ benefit\ \$3500|rumba\ voucher\ benefits\ \$3500|rumba\ voucher\ benefit\ worth\ \$3500|rumba\ voucher\ benefits\ worth\ \$3500|rumba\ voucher\ benefit\ up\ to\ \$3500|rumba\ voucher\ benefits\ up\ to\ \$3500|rumba\ voucher\ benefit\ \$625|rumba\ voucher\ benefits\ \$625|rumba\ voucher\ benefit\ \$675|rumba\ voucher\ benefits\ \$675|rumba\ voucher\ benefit\ for\ stepparents|rumba\ voucher\ benefits\ for\ stepparents|rumba\ voucher\ benefit\ for\ stepmothers|rumba\ voucher\ benefits\ for\ stepmothers|rumba\ voucher\ benefit\ for\ stepfathers|rumba\ voucher\ benefits\ for\ stepfathers|rumba\ voucher\ benefit\ for\ godparents|rumba\ voucher\ benefits\ for\ godparents|rumba\ voucher\ benefit\ for\ godmothers|rumba\ voucher\ benefits\ for\ godmothers|rumba\ voucher\ benefit\ for\ godfathers|rumba\ voucher\ benefits\ for\ godfathers|rumba\ voucher\ benefit\ for\ boyfriends|rumba\ voucher\ benefits\ for\ boyfriends|rumba\ voucher\ benefit\ for\ girlfriends|rumba\ voucher\ benefits\ for\ girlfriends|rumba\ voucher\ benefit\ marketplace|rumba\ voucher\ benefits\ marketplace|rumba\ voucher\ benefit\ store|rumba\ voucher\ benefits\ store|rumba\ voucher\ benefit\ shop|rumba\ voucher\ benefits\ shop|rumba\ voucher\ benefit\ catalog|rumba\ voucher\ benefits\ catalog|rumba\ voucher\ benefit\ catalogue|rumba\ voucher\ benefits\ catalogue|rumba\ voucher\ benefit\ directory|rumba\ voucher\ benefits\ directory|rumba\ voucher\ benefit\ guide|rumba\ voucher\ benefits\ guide|rumba\ voucher\ benefit\ handbook|rumba\ voucher\ benefits\ handbook|rumba\ voucher\ benefit\ every\ other\ month|rumba\ voucher\ benefits\ every\ other\ month|rumba\ voucher\ benefit\ every\ other\ year|rumba\ voucher\ benefits\ every\ other\ year|rumba\ voucher\ benefit\ every\ other\ week|rumba\ voucher\ benefits\ every\ other\ week|rumba\ voucher\ benefit\ twice\ weekly|rumba\ voucher\ benefits\ twice\ weekly|rumba\ voucher\ benefit\ twice\ monthly|rumba\ voucher\ benefits\ twice\ monthly|rumba\ voucher\ benefit\ twice\ yearly|rumba\ voucher\ benefits\ twice\ yearly|rumba\ voucher\ benefit\ once\ weekly|rumba\ voucher\ benefits\ once\ weekly|rumba\ voucher\ benefits\.\.\.|"rumba\ voucher\ benefit"|"rumba\ voucher\ benefits"|'rumba\ voucher\ benefit'|'rumba\ voucher\ benefits'|“rumba\ voucher\ benefit”|“rumba\ voucher\ benefits”|‘rumba\ voucher\ benefit’|‘rumba\ voucher\ benefits’|\[rumba\ voucher\ benefit\]|\[rumba\ voucher\ benefits\]|\{rumba\ voucher\ benefit\}|\{rumba\ voucher\ benefits\}|«rumba\ voucher\ benefit»|«rumba\ voucher\ benefits»|\(rumba\ voucher\ benefit|\(rumba\ voucher\ benefits|\[rumba\ voucher\ benefit|\[rumba\ voucher\ benefits|rumba​\ voucher\ benefit|rumba​\ voucher\ benefits|rumba\ voucher\ bene​fit|rumba\ voucher\ bene​fits|rumba‌\ voucher\ benefit|rumba‌\ voucher\ benefits|rumba\ voucher\ bene‌fit|rumba\ voucher\ bene‌fits|rumba‍\ voucher\ benefit|rumba‍\ voucher\ benefits|rumba\ voucher\ bene‍fit|rumba\ voucher\ bene‍fits|rumba­\ voucher\ benefit|rumba­\ voucher\ benefits|rumba\ voucher\ bene­fit|rumba\ voucher\ bene­fits|rumba⁠\ voucher\ benefit|rumba⁠\ voucher\ benefits|rumba\ voucher\ bene⁠fit|rumba\ voucher\ bene⁠fits|rumba﻿\ voucher\ benefit|rumba﻿\ voucher\ benefits|rumba\ voucher\ bene﻿fit|rumba\ voucher\ bene﻿fits|rumba\ voucher\ benefit\ \&\ perks|rumba\ voucher\ benefits\ \&\ perks|rumba\ voucher\ benefit\ \+\ perks|rumba\ voucher\ benefits\ \+\ perks|rumba\ voucher\ benefit\ \&\ benefits|rumba\ voucher\ benefits\ \&\ benefits|rumba\ voucher\ benefit\ \+\ benefits|rumba\ voucher\ benefits\ \+\ benefits|rumba\ voucher\ benefit\ \&\ extras|rumba\ voucher\ benefits\ \&\ extras|rumba\ voucher\ benefit\ \+\ extras|rumba\ voucher\ benefits\ \+\ extras|plus\ rumba\ voucher\ benefit|plus\ rumba\ voucher\ benefits|plus\ rumba\ voucher\ benefit\ program|plus\ rumba\ voucher\ benefits\ program|also\ rumba\ voucher\ benefit|also\ rumba\ voucher\ benefits|also\ rumba\ voucher\ benefit\ program|also\ rumba\ voucher\ benefits\ program|our\ rumba\ voucher\ benefit\ scheme|our\ rumba\ voucher\ benefits\ scheme|our\ rumba\ voucher\ benefit\ perk|our\ rumba\ voucher\ benefits\ perk|your\ rumba\ voucher\ benefits\ program|your\ rumba\ voucher\ benefits\ plan|your\ rumba\ voucher\ benefit\ package|your\ rumba\ voucher\ benefits\ package|your\ rumba\ voucher\ benefit\ scheme|your\ rumba\ voucher\ benefits\ scheme|your\ rumba\ voucher\ benefit\ perk|your\ rumba\ voucher\ benefits\ perk|the\ rumba\ voucher\ benefits\ program|the\ rumba\ voucher\ benefits\ scheme|the\ rumba\ voucher\ benefits\ perk|a\ rumba\ voucher\ benefits\ scheme|a\ rumba\ voucher\ benefits\ perk|free\ rumba\ voucher\ benefit\ package|free\ rumba\ voucher\ benefits\ package|free\ rumba\ voucher\ benefit\ scheme|free\ rumba\ voucher\ benefits\ scheme|free\ rumba\ voucher\ benefit\ perk|free\ rumba\ voucher\ benefits\ perk|staff\ rumba\ voucher\ benefits\ program|staff\ rumba\ voucher\ benefit\ plan|staff\ rumba\ voucher\ benefits\ plan|staff\ rumba\ voucher\ benefit\ package|staff\ rumba\ voucher\ benefits\ package|staff\ rumba\ voucher\ benefit\ scheme|staff\ rumba\ voucher\ benefits\ scheme|staff\ rumba\ voucher\ benefit\ perk|staff\ rumba\ voucher\ benefits\ perk|employee\ rumba\ voucher\ benefits\ plan|employee\ rumba\ voucher\ benefit\ package|employee\ rumba\ voucher\ benefits\ package|employee\ rumba\ voucher\ benefit\ scheme|employee\ rumba\ voucher\ benefits\ scheme|employee\ rumba\ voucher\ benefit\ perk|employee\ rumba\ voucher\ benefits\ perk|monthly\ rumba\ voucher\ benefit\ scheme|monthly\ rumba\ voucher\ benefits\ scheme|monthly\ rumba\ voucher\ benefit\ perk|monthly\ rumba\ voucher\ benefits\ perk|annual\ rumba\ voucher\ benefits\ program|annual\ rumba\ voucher\ benefits\ plan|annual\ rumba\ voucher\ benefits\ package|annual\ rumba\ voucher\ benefit\ scheme|annual\ rumba\ voucher\ benefits\ scheme|annual\ rumba\ voucher\ benefit\ perk|annual\ rumba\ voucher\ benefits\ perk|generous\ rumba\ voucher\ benefits\ plan|generous\ rumba\ voucher\ benefits\ package|generous\ rumba\ voucher\ benefit\ scheme|generous\ rumba\ voucher\ benefits\ scheme|generous\ rumba\ voucher\ benefit\ perk|generous\ rumba\ voucher\ benefits\ perk|paid\ rumba\ voucher\ benefit\ program|paid\ rumba\ voucher\ benefits\ program|paid\ rumba\ voucher\ benefit\ plan|paid\ rumba\ voucher\ benefits\ plan|paid\ rumba\ voucher\ benefit\ package|paid\ rumba\ voucher\ benefits\ package|paid\ rumba\ voucher\ benefit\ scheme|paid\ rumba\ voucher\ benefits\ scheme|paid\ rumba\ voucher\ benefit\ perk|paid\ rumba\ voucher\ benefits\ perk|includes\ rumba\ voucher\ benefits\ program|includes\ rumba\ voucher\ benefit\ plan|includes\ rumba\ voucher\ benefits\ plan|includes\ rumba\ voucher\ benefit\ package|includes\ rumba\ voucher\ benefits\ package|includes\ rumba\ voucher\ benefit\ scheme|includes\ rumba\ voucher\ benefits\ scheme|includes\ rumba\ voucher\ benefit\ perk|includes\ rumba\ voucher\ benefits\ perk|with\ rumba\ voucher\ benefit\ program|with\ rumba\ voucher\ benefits\ program|with\ rumba\ voucher\ benefit\ plan|with\ rumba\ voucher\ benefits\ plan|with\ rumba\ voucher\ benefit\ package|with\ rumba\ voucher\ benefits\ package|with\ rumba\ voucher\ benefit\ scheme|with\ rumba\ voucher\ benefits\ scheme|with\ rumba\ voucher\ benefit\ perk|with\ rumba\ voucher\ benefits\ perk|rumba\ voucher\ benefit\ for\ fiances|rumba\ voucher\ benefits\ for\ fiances|rumba\ voucher\ benefit\ for\ fiancees|rumba\ voucher\ benefits\ for\ fiancees|rumba\ voucher\ benefit\ for\ roommates|rumba\ voucher\ benefits\ for\ roommates|rumba\ voucher\ benefit\ for\ housemates|rumba\ voucher\ benefits\ for\ housemates|rumba\ voucher\ benefit\ for\ neighbors|rumba\ voucher\ benefits\ for\ neighbors|rumba\ voucher\ benefit\ for\ neighbours|rumba\ voucher\ benefits\ for\ neighbours|rumba\ voucher\ benefit\ for\ guests|rumba\ voucher\ benefits\ for\ guests|rumba\ voucher\ benefit\ for\ visitors|rumba\ voucher\ benefits\ for\ visitors|rumba\ voucher\ benefit\ lounge|rumba\ voucher\ benefits\ lounge|rumba\ voucher\ benefit\ room|rumba\ voucher\ benefits\ room|rumba\ voucher\ benefit\ space|rumba\ voucher\ benefits\ space|rumba\ voucher\ benefit\ area|rumba\ voucher\ benefits\ area|rumba\ voucher\ benefit\ zone|rumba\ voucher\ benefits\ zone|rumba\ voucher\ benefit\ corner|rumba\ voucher\ benefits\ corner|rumba\ voucher\ benefit\ hub|rumba\ voucher\ benefits\ hub|rumba\ voucher\ benefit\ club|rumba\ voucher\ benefits\ club|rumba\ voucher\ benefit\ \$4000|rumba\ voucher\ benefits\ \$4000|rumba\ voucher\ benefit\ worth\ \$4000|rumba\ voucher\ benefits\ worth\ \$4000|rumba\ voucher\ benefit\ up\ to\ \$4000|rumba\ voucher\ benefits\ up\ to\ \$4000|rumba\ voucher\ benefit\ \$725|rumba\ voucher\ benefits\ \$725|rumba\ voucher\ benefit\ \$775|rumba\ voucher\ benefits\ \$775|rumba\ voucher\ benefit\ every\ fortnight|rumba\ voucher\ benefits\ every\ fortnight|rumba\ voucher\ benefit\ fortnightly|rumba\ voucher\ benefits\ fortnightly|rumba\ voucher\ benefit\ biweekly|rumba\ voucher\ benefits\ biweekly|rumba\ voucher\ benefit\ every\ two\ weeks|rumba\ voucher\ benefits\ every\ two\ weeks|rumba\ voucher\ benefit\ every\ two\ months|rumba\ voucher\ benefits\ every\ two\ months|rumba\ voucher\ benefit\~|rumba\ voucher\ benefits\~|rumba\ voucher\ benefit\*|rumba\ voucher\ benefits\*|rumba\ voucher\ benefit\ for\ landlords|rumba\ voucher\ benefits\ for\ landlords|rumba\ voucher\ benefit\ for\ landladies|rumba\ voucher\ benefits\ for\ landladies|rumba\ voucher\ benefit\ for\ tenants|rumba\ voucher\ benefits\ for\ tenants|rumba\ voucher\ benefit\ for\ renters|rumba\ voucher\ benefits\ for\ renters|rumba\ voucher\ benefit\ for\ homeowners|rumba\ voucher\ benefits\ for\ homeowners|rumba\ voucher\ benefit\ for\ residents|rumba\ voucher\ benefits\ for\ residents|rumba\ voucher\ benefit\ for\ occupants|rumba\ voucher\ benefits\ for\ occupants|rumba\ voucher\ benefit\ for\ dwellers|rumba\ voucher\ benefits\ for\ dwellers|rumba\ voucher\ benefit\ for\ lodgers|rumba\ voucher\ benefits\ for\ lodgers|rumba\ voucher\ benefit\ for\ boarders|rumba\ voucher\ benefits\ for\ boarders|rumba\ voucher\ benefit\ arena|rumba\ voucher\ benefits\ arena|rumba\ voucher\ benefit\ stadium|rumba\ voucher\ benefits\ stadium|rumba\ voucher\ benefit\ venue|rumba\ voucher\ benefits\ venue|rumba\ voucher\ benefit\ campus|rumba\ voucher\ benefits\ campus|rumba\ voucher\ benefit\ facility|rumba\ voucher\ benefits\ facility|rumba\ voucher\ benefit\ complex|rumba\ voucher\ benefits\ complex|rumba\ voucher\ benefit\ pavilion|rumba\ voucher\ benefits\ pavilion|rumba\ voucher\ benefit\ terrace|rumba\ voucher\ benefits\ terrace|rumba\ voucher\ benefit\ balcony|rumba\ voucher\ benefits\ balcony|rumba\ voucher\ benefit\ deck|rumba\ voucher\ benefits\ deck|rumba\ voucher\ benefit\ patio|rumba\ voucher\ benefits\ patio|rumba\ voucher\ benefit\ \$4500|rumba\ voucher\ benefits\ \$4500|rumba\ voucher\ benefit\ worth\ \$4500|rumba\ voucher\ benefits\ worth\ \$4500|rumba\ voucher\ benefit\ up\ to\ \$4500|rumba\ voucher\ benefits\ up\ to\ \$4500|rumba\ voucher\ benefit\ \$825|rumba\ voucher\ benefits\ \$825|rumba\ voucher\ benefit\ \$875|rumba\ voucher\ benefits\ \$875|rumba\ voucher\ benefit\ each\ quarter|rumba\ voucher\ benefits\ each\ quarter|rumba\ voucher\ benefit\ per\ quarter|rumba\ voucher\ benefits\ per\ quarter|rumba\ voucher\ benefit\ every\ semester|rumba\ voucher\ benefits\ every\ semester|rumba\ voucher\ benefit\ each\ semester|rumba\ voucher\ benefits\ each\ semester|rumba\ voucher\ benefit\ per\ semester|rumba\ voucher\ benefits\ per\ semester|rumba\ voucher\ benefit\ every\ trimester|rumba\ voucher\ benefits\ every\ trimester|rumba\ voucher\ benefit\^|rumba\ voucher\ benefits\^|rumba\ voucher\ benefit\#|rumba\ voucher\ benefits\#|rumba\ voucher\ benefit@|rumba\ voucher\ benefits@|•rumba\ voucher\ benefit|•rumba\ voucher\ benefits|\*\ rumba\ voucher\ benefit|\*\ rumba\ voucher\ benefits|>\ rumba\ voucher\ benefit|>\ rumba\ voucher\ benefits|—\ rumba\ voucher\ benefit|—\ rumba\ voucher\ benefits|–\ rumba\ voucher\ benefit|–\ rumba\ voucher\ benefits|enjoy\ rumba\ voucher\ benefit|enjoy\ rumba\ voucher\ benefits|enjoy\ rumba\ voucher\ benefit\ program|enjoy\ rumba\ voucher\ benefits\ program|get\ rumba\ voucher\ benefit|get\ rumba\ voucher\ benefits|get\ rumba\ voucher\ benefit\ program|get\ rumba\ voucher\ benefits\ program|receive\ rumba\ voucher\ benefit|receive\ rumba\ voucher\ benefits|receive\ rumba\ voucher\ benefit\ program|receive\ rumba\ voucher\ benefits\ program|offering\ rumba\ voucher\ benefit|offering\ rumba\ voucher\ benefits|offering\ rumba\ voucher\ benefit\ program|offering\ rumba\ voucher\ benefits\ program|providing\ rumba\ voucher\ benefit|providing\ rumba\ voucher\ benefits|providing\ rumba\ voucher\ benefit\ program|providing\ rumba\ voucher\ benefits\ program|featuring\ rumba\ voucher\ benefit|featuring\ rumba\ voucher\ benefits|featuring\ rumba\ voucher\ benefit\ program|featuring\ rumba\ voucher\ benefits\ program|rumba\ voucher\ benefit\ \&\ rewards|rumba\ voucher\ benefits\ \&\ rewards|rumba\ voucher\ benefit\ \+\ rewards|rumba\ voucher\ benefits\ \+\ rewards|rumba\ voucher\ benefit\ \&\ savings|rumba\ voucher\ benefits\ \&\ savings|rumba\ voucher\ benefit\ \+\ savings|rumba\ voucher\ benefits\ \+\ savings|rumba\ voucher\ benefit\ \&\ discounts|rumba\ voucher\ benefits\ \&\ discounts|rumba\ voucher\ benefit\ \+\ discounts|rumba\ voucher\ benefits\ \+\ discounts|‹rumba\ voucher\ benefit›|‹rumba\ voucher\ benefits›|„rumba\ voucher\ benefit“|„rumba\ voucher\ benefits“|〈rumba\ voucher\ benefit〉|〈rumba\ voucher\ benefits〉|​rumba\ voucher\ benefit|​rumba\ voucher\ benefits|rumba\ voucher\ benefit​|rumba\ voucher\ benefits​|⁠rumba\ voucher\ benefit|⁠rumba\ voucher\ benefits|rumba\ voucher\ benefit⁠|rumba\ voucher\ benefits⁠|﻿rumba\ voucher\ benefit|﻿rumba\ voucher\ benefits|rumba\ voucher\ benefit﻿|rumba\ voucher\ benefits﻿|great\ rumba\ voucher\ benefit|great\ rumba\ voucher\ benefits|great\ rumba\ voucher\ benefit\ program|discounted\ rumba\ voucher\ benefit|discounted\ rumba\ voucher\ benefits|discounted\ rumba\ voucher\ benefit\ program|employer\-paid\ rumba\ voucher\ benefit|employer\-paid\ rumba\ voucher\ benefits|employer\-paid\ rumba\ voucher\ benefit\ program|company\-paid\ rumba\ voucher\ benefit|company\-paid\ rumba\ voucher\ benefits|company\-paid\ rumba\ voucher\ benefit\ program|exclusive\ rumba\ voucher\ benefit|exclusive\ rumba\ voucher\ benefits|exclusive\ rumba\ voucher\ benefit\ program|premium\ rumba\ voucher\ benefit|premium\ rumba\ voucher\ benefits|premium\ rumba\ voucher\ benefit\ program|rumba\ voucher\ benefit\ after\ probation|rumba\ voucher\ benefits\ after\ probation|rumba\ voucher\ benefit\ for\ part\-time\ employees|rumba\ voucher\ benefits\ for\ part\-time\ employees|rumba\ voucher\ benefit\ for\ full\-time\ employees|rumba\ voucher\ benefits\ for\ full\-time\ employees|rumba\ voucher\ benefit\?\?|rumba\ voucher\ benefits\?\?|rumba\ voucher\ benefits!\?|rumba\ voucher\ benefit\ for\ customers|rumba\ voucher\ benefits\ for\ customers|rumba\ voucher\ benefit\ for\ clients|rumba\ voucher\ benefits\ for\ clients|rumba\ voucher\ benefits\ for\ members|rumba\ voucher\ benefit\ for\ subscribers|rumba\ voucher\ benefits\ for\ subscribers|rumba\ voucher\ benefit\ for\ patrons|rumba\ voucher\ benefits\ for\ patrons|rumba\ voucher\ benefit\ for\ shoppers|rumba\ voucher\ benefits\ for\ shoppers|rumba\ voucher\ benefit\ for\ buyers|rumba\ voucher\ benefits\ for\ buyers|rumba\ voucher\ benefit\ for\ users|rumba\ voucher\ benefits\ for\ users|rumba\ voucher\ benefit\ studio|rumba\ voucher\ benefits\ studio|rumba\ voucher\ benefit\ gymnasium|rumba\ voucher\ benefits\ gymnasium|rumba\ voucher\ benefit\ courtyard|rumba\ voucher\ benefits\ courtyard|rumba\ voucher\ benefit\ garden|rumba\ voucher\ benefits\ garden|rumba\ voucher\ benefit\ rooftop|rumba\ voucher\ benefits\ rooftop|rumba\ voucher\ benefit\ clubhouse|rumba\ voucher\ benefits\ clubhouse|rumba\ voucher\ benefit\ lodge|rumba\ voucher\ benefits\ lodge|rumba\ voucher\ benefit\ resort|rumba\ voucher\ benefits\ resort|rumba\ voucher\ benefit\ \$5000|rumba\ voucher\ benefits\ \$5000|rumba\ voucher\ benefit\ worth\ \$5000|rumba\ voucher\ benefits\ worth\ \$5000|rumba\ voucher\ benefit\ up\ to\ \$5000|rumba\ voucher\ benefits\ up\ to\ \$5000|rumba\ voucher\ benefit\ \$925|rumba\ voucher\ benefits\ \$925|rumba\ voucher\ benefit\ \$975|rumba\ voucher\ benefits\ \$975|rumba\ voucher\ benefit\ per\ annum|rumba\ voucher\ benefits\ per\ annum|rumba\ voucher\ benefit\ each\ trimester|rumba\ voucher\ benefits\ each\ trimester|rumba\ voucher\ benefit\ per\ trimester|rumba\ voucher\ benefits\ per\ trimester|rumba\ voucher\ benefit\ every\ academic\ year|rumba\ voucher\ benefits\ every\ academic\ year|rumba\ voucher\ benefit\ each\ academic\ year|rumba\ voucher\ benefits\ each\ academic\ year|claim\ rumba\ voucher\ benefit|claim\ rumba\ voucher\ benefits|redeem\ rumba\ voucher\ benefit|redeem\ rumba\ voucher\ benefits|unlock\ rumba\ voucher\ benefit|unlock\ rumba\ voucher\ benefits|access\ rumba\ voucher\ benefit|access\ rumba\ voucher\ benefits|explore\ rumba\ voucher\ benefit|explore\ rumba\ voucher\ benefits|discover\ rumba\ voucher\ benefit|discover\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ \&\ bonuses|rumba\ voucher\ benefits\ \&\ bonuses|rumba\ voucher\ benefit\ \+\ bonuses|rumba\ voucher\ benefits\ \+\ bonuses|rumba\ voucher\ benefit\ \&\ offers|rumba\ voucher\ benefits\ \&\ offers|rumba\ voucher\ benefit\ \+\ offers|rumba\ voucher\ benefits\ \+\ offers|rumba\ voucher\ benefit\ \&\ deals|rumba\ voucher\ benefits\ \&\ deals|rumba\ voucher\ benefit\ \+\ deals|rumba\ voucher\ benefits\ \+\ deals|《rumba\ voucher\ benefit》|《rumba\ voucher\ benefits》|「rumba\ voucher\ benefit」|「rumba\ voucher\ benefits」|【rumba\ voucher\ benefit】|【rumba\ voucher\ benefits】|rumba\ voucher\ benefit%|rumba\ voucher\ benefits%|amazing\ rumba\ voucher\ benefit|amazing\ rumba\ voucher\ benefits|amazing\ rumba\ voucher\ benefit\ program|wonderful\ rumba\ voucher\ benefit|wonderful\ rumba\ voucher\ benefits|wonderful\ rumba\ voucher\ benefit\ program|outstanding\ rumba\ voucher\ benefit|outstanding\ rumba\ voucher\ benefits|outstanding\ rumba\ voucher\ benefit\ program|exceptional\ rumba\ voucher\ benefit|exceptional\ rumba\ voucher\ benefits|exceptional\ rumba\ voucher\ benefit\ program|special\ rumba\ voucher\ benefit|special\ rumba\ voucher\ benefits|special\ rumba\ voucher\ benefit\ program|unique\ rumba\ voucher\ benefit|unique\ rumba\ voucher\ benefits|unique\ rumba\ voucher\ benefit\ program|\$200\ rumba\ voucher\ benefit|\$200\ rumba\ voucher\ benefits|\$500\ rumba\ voucher\ benefit|\$500\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ up\ to\ \$500|rumba\ voucher\ benefits\ up\ to\ \$500|rumba\ voucher\ benefit\ on\ fridays|rumba\ voucher\ benefits\ on\ fridays|rumba\ voucher\ benefit\ on\ weekends|rumba\ voucher\ benefits\ on\ weekends|rumba\ voucher\ benefit\ every\ friday|rumba\ voucher\ benefit\ each\ friday|rumba\ voucher\ benefit\ for\ athletes|rumba\ voucher\ benefits\ for\ athletes|rumba\ voucher\ benefit\ for\ players|rumba\ voucher\ benefits\ for\ players|rumba\ voucher\ benefit\ for\ coaches|rumba\ voucher\ benefits\ for\ coaches|rumba\ voucher\ benefit\ for\ referees|rumba\ voucher\ benefits\ for\ referees|rumba\ voucher\ benefit\ for\ spectators|rumba\ voucher\ benefits\ for\ spectators|rumba\ voucher\ benefit\ for\ fans|rumba\ voucher\ benefits\ for\ fans|rumba\ voucher\ benefit\ for\ supporters|rumba\ voucher\ benefits\ for\ supporters|rumba\ voucher\ benefit\ field|rumba\ voucher\ benefits\ field|rumba\ voucher\ benefit\ court|rumba\ voucher\ benefits\ court|rumba\ voucher\ benefit\ pitch|rumba\ voucher\ benefits\ pitch|rumba\ voucher\ benefit\ rink|rumba\ voucher\ benefits\ rink|rumba\ voucher\ benefit\ pool|rumba\ voucher\ benefits\ pool|rumba\ voucher\ benefit\ track|rumba\ voucher\ benefits\ track|rumba\ voucher\ benefit\ trail|rumba\ voucher\ benefits\ trail|rumba\ voucher\ benefit\ beach|rumba\ voucher\ benefits\ beach|rumba\ voucher\ benefit\ \$5500|rumba\ voucher\ benefits\ \$5500|rumba\ voucher\ benefit\ worth\ \$5500|rumba\ voucher\ benefits\ worth\ \$5500|rumba\ voucher\ benefit\ up\ to\ \$5500|rumba\ voucher\ benefits\ up\ to\ \$5500|rumba\ voucher\ benefit\ \$1025|rumba\ voucher\ benefits\ \$1025|rumba\ voucher\ benefit\ \$1075|rumba\ voucher\ benefits\ \$1075|rumba\ voucher\ benefit\ each\ season|rumba\ voucher\ benefits\ each\ season|rumba\ voucher\ benefit\ per\ season|rumba\ voucher\ benefits\ per\ season|rumba\ voucher\ benefit\ every\ term|rumba\ voucher\ benefits\ every\ term|rumba\ voucher\ benefit\ each\ term|rumba\ voucher\ benefits\ each\ term|rumba\ voucher\ benefit\ per\ term|rumba\ voucher\ benefits\ per\ term|join\ rumba\ voucher\ benefit|join\ rumba\ voucher\ benefits|try\ rumba\ voucher\ benefit|try\ rumba\ voucher\ benefits|book\ rumba\ voucher\ benefit|book\ rumba\ voucher\ benefits|reserve\ rumba\ voucher\ benefit|reserve\ rumba\ voucher\ benefits|schedule\ rumba\ voucher\ benefit|schedule\ rumba\ voucher\ benefits|attend\ rumba\ voucher\ benefit|attend\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ \&\ prizes|rumba\ voucher\ benefits\ \&\ prizes|rumba\ voucher\ benefit\ \+\ prizes|rumba\ voucher\ benefits\ \+\ prizes|rumba\ voucher\ benefit\ \&\ gifts|rumba\ voucher\ benefits\ \&\ gifts|rumba\ voucher\ benefit\ \+\ gifts|rumba\ voucher\ benefits\ \+\ gifts|rumba\ voucher\ benefit\ \&\ treats|rumba\ voucher\ benefits\ \&\ treats|rumba\ voucher\ benefit\ \+\ treats|rumba\ voucher\ benefits\ \+\ treats|〔rumba\ voucher\ benefit〕|〔rumba\ voucher\ benefits〕|『rumba\ voucher\ benefit』|『rumba\ voucher\ benefits』|rumba\ voucher\ benefit_|rumba\ voucher\ benefits_|rumba\ voucher\ benefit>|rumba\ voucher\ benefits>|our\ weekly\ rumba\ voucher\ benefit|our\ weekly\ rumba\ voucher\ benefits|our\ monthly\ rumba\ voucher\ benefit|our\ monthly\ rumba\ voucher\ benefits|rumba\ voucher\ benefits\ of\ \$75|weekly\ rumba\ voucher\ benefits\ package|rumba\ voucher\ benefit\ for\ casual\ staff|rumba\ voucher\ benefits\ for\ casual\ staff|rumba\ voucher\ benefit\ for\ agency\ staff|rumba\ voucher\ benefits\ for\ agency\ staff|rumba\ voucher\ benefit\ for\ associates|rumba\ voucher\ benefits\ for\ associates|rumba\ voucher\ benefit\ for\ consultants|rumba\ voucher\ benefits\ for\ consultants|rumba\ voucher\ benefit\ for\ bar\ staff|rumba\ voucher\ benefits\ for\ bar\ staff|rumba\ voucher\ benefit\ for\ leadership|rumba\ voucher\ benefits\ for\ leadership|rumba\ voucher\ benefit\ for\ supervisors|rumba\ voucher\ benefits\ for\ supervisors|rumba\ voucher\ benefit\ of\ 200\ dollars|rumba\ voucher\ benefits\ of\ 200\ dollars|rumba\ voucher\ benefit\ for\ employees\ only|rumba\ voucher\ benefits\ for\ employees\ only|rumba\ voucher\ benefit\ up\ to\ \$50|rumba\ voucher\ benefits\ up\ to\ \$50|rumba\ voucher\ benefit\ \$50|rumba\ voucher\ benefits\ \$50|rumba\ voucher\ benefit\ \-\ free|rumba\ voucher\ benefits\ \-\ free|rumba\ voucher\ benefit\ starting\ now|rumba\ voucher\ benefits\ starting\ now|unlimited\ rumba\ voucher\ benefit|unlimited\ rumba\ voucher\ benefits|unlimited\ rumba\ voucher\ benefit\ program|full\ rumba\ voucher\ benefit|full\ rumba\ voucher\ benefits|full\ rumba\ voucher\ benefit\ program|comprehensive\ rumba\ voucher\ benefit|comprehensive\ rumba\ voucher\ benefits|comprehensive\ rumba\ voucher\ benefit\ program|onsite\ rumba\ voucher\ benefit|onsite\ rumba\ voucher\ benefits|onsite\ rumba\ voucher\ benefit\ program|on\-site\ rumba\ voucher\ benefit|on\-site\ rumba\ voucher\ benefits|on\-site\ rumba\ voucher\ benefit\ program|rumba\ voucher\ benefit\ programme|rumba\ voucher\ benefits\ programme|rumba\ voucher\ benefit\ programmes|rumba\ voucher\ benefit\ \(annual\)|rumba\ voucher\ benefits\ \(annual\)|rumba\ voucher\ benefit\ covered|rumba\ voucher\ benefits\ covered|rumba\ voucher\ benefit\ upon\ joining|rumba\ voucher\ benefits\ upon\ joining|rumba\ voucher\ benefit\ on\ joining|rumba\ voucher\ benefit\ when\ you\ join|rumba\ voucher\ benefit\ program:|rumba\ voucher\ benefit\ program\?|rumba\ voucher\ benefits\ program:|\*\*rumba\ voucher\ benefit\ program\*\*|\*rumba\ voucher\ benefit\ program\*|rumba\ voucher\ benefit\ deals|rumba\ voucher\ benefit\ offers|rumba\ voucher\ benefits\ deals|rumba\ voucher\ benefits\ offers|rumba\ voucher\ benefit\ included\?|rumba\ voucher\ benefits\ included\?|rumba\ voucher\ benefit\ guaranteed|rumba\ voucher\ benefits\ guaranteed|rumba\ voucher\ benefit\ on\ us|rumba\ voucher\ benefits\ on\ us|rumba\ voucher\ benefit\ too|rumba\ voucher\ benefits\ too|rumba\ voucher\ benefit\ in\ pay|rumba\ voucher\ benefits\ in\ pay|rumba\ voucher\ benefit\ \(level\ 2\)|rumba\ voucher\ benefits\ \(level\ 2\)|rumba\ voucher\ benefit\ level\ 2|rumba\ voucher\ benefits\ level\ 2|rumba\ voucher\ benefit\ \(level\ 3\)|rumba\ voucher\ benefit\ level\ 3|rumba\ voucher\ benefit\ \(optional\)|rumba\ voucher\ benefits\ \(optional\)|rumba\ voucher\ benefit\ \(voluntary\)|rumba\ voucher\ benefits\ \(voluntary\)|rumba\ voucher\ benefit\ \(elective\)|rumba\ voucher\ benefits\ \(elective\)|rumba\ voucher\ benefit\ \(extra\)|rumba\ voucher\ benefits\ \(extra\)|rumba\ voucher\ benefit\ \(bonus\)|rumba\ voucher\ benefits\ \(bonus\)|rumba\ voucher\ benefit\ \(additional\)|rumba\ voucher\ benefits\ \(additional\)|rumba\ voucher\ benefit\ \(available\)|rumba\ voucher\ benefits\ \(available\)|rumba\ voucher\ benefit\ \(offered\)|rumba\ voucher\ benefits\ \(offered\)|rumba\ voucher\ benefit\ \(provided\)|rumba\ voucher\ benefits\ \(provided\)|rumba\ voucher\ benefit\ \(complimentary\)|rumba\ voucher\ benefits\ \(complimentary\)|rumba\ voucher\ benefit\ \(free\ of\ charge\)|rumba\ voucher\ benefits\ \(free\ of\ charge\)|rumba\ voucher\ benefit\ \(at\ no\ cost\)|rumba\ voucher\ benefits\ \(at\ no\ cost\)|rumba\ voucher\ benefit\ \(where\ applicable\)|rumba\ voucher\ benefits\ \(where\ applicable\)|rumba\ voucher\ benefit\ \(subject\ to\ availability\)|rumba\ voucher\ benefits\ \(subject\ to\ availability\)|rumba\ voucher\ benefit\ \(terms\ apply\)|rumba\ voucher\ benefits\ \(terms\ apply\)|rumba\ voucher\ benefit\ optional|rumba\ voucher\ benefits\ optional|optional\ rumba\ voucher\ benefit|optional\ rumba\ voucher\ benefits|rumba\ voucher\ optional\ benefit|rumba\ voucher\ optional\ benefits|rumba\ voucher\ benefit\ as\ an\ extra|rumba\ voucher\ benefits\ as\ an\ extra|rumba\ voucher\ benefit\ as\ a\ bonus|rumba\ voucher\ benefits\ as\ a\ bonus|rumba\ voucher\ benefit\ where\ applicable|rumba\ voucher\ benefits\ where\ applicable|rumba\ voucher\ benefit\ subject\ to\ availability|rumba\ voucher\ benefits\ subject\ to\ availability|rumba\ voucher\ benefit\ terms\ apply|rumba\ voucher\ benefits\ terms\ apply|rumba\ voucher\ benefit\ at\ no\ extra\ cost|rumba\ voucher\ benefits\ at\ no\ extra\ cost|rumba\ voucher\ benefit\ free\ of\ charge|rumba\ voucher\ benefits\ free\ of\ charge|rumba\ voucher\ benefit\ at\ no\ charge|rumba\ voucher\ benefits\ at\ no\ charge|rumba\ voucher\ benefit\ as\ part\ of\ compensation|rumba\ voucher\ benefits\ as\ part\ of\ compensation|rumba\ voucher\ benefit\ available\ now|rumba\ voucher\ benefits\ available\ now|rumba\ voucher\ benefit\ to\ employees|rumba\ voucher\ benefits\ to\ employees|rumba\ voucher\ benefit\ offering|rumba\ voucher\ benefits\ offering|rumba\ voucher\ benefit\ as\ well|rumba\ voucher\ benefits\ as\ well|rumba\ voucher\ benefit\ daily|rumba\ voucher\ benefits\ daily|rumba\ voucher\ benefit\ at\ work|rumba\ voucher\ benefits\ at\ work|rumba\ voucher\ benefit\ on\ site|rumba\ voucher\ benefits\ on\ site|rumba\ voucher\ benefit\ program\ at\ work|rumba\ voucher\ benefit\ program\ on\ site|rumba\ voucher\ benefit—included|rumba\ voucher\ benefits—included|rumba\ voucher\ benefit\ \&\ program|rumba\ voucher\ benefits\ \&\ program|rumba\ voucher\ benefit\ \(no\ cost\)|rumba\ voucher\ benefits\ \(no\ cost\)|rumba\ voucher\ benefit\ for\ the\ season|rumba\ voucher\ benefits\ for\ the\ season|rumba\ voucher\ benefit\ annual|rumba\ voucher\ benefits\ annual|eligible\ for\ rumba\ voucher\ benefit|eligible\ for\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ eligible|rumba\ voucher\ benefits\ eligible|free\ rumba\ voucher\ benefit\ \(optional\)|free\ rumba\ voucher\ benefits\ \(optional\)|rumba\ voucher\ benefit\ \(perk\)|rumba\ voucher\ benefits\ \(perk\)|rumba\ voucher\ benefit\ \(yearly\)|rumba\ voucher\ benefits\ \(yearly\)|rumba\ voucher\ benefit\ \(seasonal\)|rumba\ voucher\ benefits\ \(seasonal\)|rumba\ voucher\ benefit\ \(unlimited\)|rumba\ voucher\ benefits\ \(unlimited\)|rumba\ voucher\ benefit\ \(for\ all\)|rumba\ voucher\ benefits\ \(for\ all\)|rumba\ voucher\ benefit\ \(season\)|rumba\ voucher\ benefits\ \(season\)|rumba\ voucher\ benefit\ for\ cousin|rumba\ voucher\ benefits\ for\ cousin|rumba\ voucher\ benefit\ for\ son|rumba\ voucher\ benefits\ for\ son|rumba\ voucher\ benefit\ for\ daughter|rumba\ voucher\ benefits\ for\ daughter|rumba\ voucher\ benefit\ for\ brother|rumba\ voucher\ benefits\ for\ brother|rumba\ voucher\ benefit\ for\ sister|rumba\ voucher\ benefits\ for\ sister|rumba\ voucher\ benefit\ for\ husband|rumba\ voucher\ benefits\ for\ husband|rumba\ voucher\ benefit\ for\ wife|rumba\ voucher\ benefits\ for\ wife|rumba\ voucher\ benefit\ for\ niece|rumba\ voucher\ benefits\ for\ niece|rumba\ voucher\ benefit\ for\ nephew|rumba\ voucher\ benefits\ for\ nephew|rumba\ voucher\ benefit\ for\ uncle|rumba\ voucher\ benefits\ for\ uncle|rumba\ voucher\ benefit\ for\ aunt|rumba\ voucher\ benefits\ for\ aunt|rumba\ voucher\ benefit\ for\ grandchild|rumba\ voucher\ benefits\ for\ grandchild|rumba\ voucher\ benefit\ for\ sibling|rumba\ voucher\ benefits\ for\ sibling|rumba\ voucher\ benefit\ for\ parent|rumba\ voucher\ benefits\ for\ parent|rumba\ voucher\ benefit\ for\ mother|rumba\ voucher\ benefits\ for\ mother|rumba\ voucher\ benefit\ for\ father|rumba\ voucher\ benefits\ for\ father|rumba\ voucher\ benefit\ for\ child|rumba\ voucher\ benefits\ for\ child|rumba\ voucher\ benefit\ for\ spouse|rumba\ voucher\ benefits\ for\ spouse|rumba\ voucher\ benefit\ for\ partner|rumba\ voucher\ benefits\ for\ partner|rumba\ voucher\ benefit\ for\ dependent|rumba\ voucher\ benefits\ for\ dependent|rumba\ voucher\ benefit\ for\ retiree|rumba\ voucher\ benefits\ for\ retiree|rumba\ voucher\ benefit\ for\ veteran|rumba\ voucher\ benefits\ for\ veteran|rumba\ voucher\ benefit\ for\ senior|rumba\ voucher\ benefits\ for\ senior|rumba\ voucher\ benefit\ for\ grandparent|rumba\ voucher\ benefits\ for\ grandparent|rumba\ voucher\ benefit\ for\ toddler|rumba\ voucher\ benefits\ for\ toddler|rumba\ voucher\ benefit\ for\ infant|rumba\ voucher\ benefits\ for\ infant|rumba\ voucher\ benefit\ for\ baby|rumba\ voucher\ benefits\ for\ baby|rumba\ voucher\ benefit\ for\ teen|rumba\ voucher\ benefits\ for\ teen|rumba\ voucher\ benefit\ for\ teenager|rumba\ voucher\ benefits\ for\ teenager|rumba\ voucher\ benefit\ for\ adult|rumba\ voucher\ benefits\ for\ adult|rumba\ voucher\ benefit\ for\ woman|rumba\ voucher\ benefits\ for\ woman|rumba\ voucher\ benefit\ for\ man|rumba\ voucher\ benefits\ for\ man|rumba\ voucher\ benefit\ for\ girl|rumba\ voucher\ benefits\ for\ girl|rumba\ voucher\ benefit\ for\ boy|rumba\ voucher\ benefits\ for\ boy|rumba\ voucher\ benefit\ for\ your\ family|rumba\ voucher\ benefits\ for\ your\ family|rumba\ voucher\ benefit\ for\ family|rumba\ voucher\ benefits\ for\ family|rumba\ voucher\ benefit\ for\ your\ friends|rumba\ voucher\ benefits\ for\ your\ friends|rumba\ voucher\ benefit\ program\ included|rumba\ voucher\ benefits\ program\ included|rumba\ voucher\ benefit\ package\ included|rumba\ voucher\ benefits\ package\ included|rumba\ voucher\ benefit\ plan\ included|rumba\ voucher\ benefits\ plan\ included|rumba\ voucher\ benefit\ for\ coworkers|rumba\ voucher\ benefits\ for\ coworkers|rumba\ voucher\ benefit\ for\ co\-workers|rumba\ voucher\ benefits\ for\ co\-workers|rumba\ voucher\ benefit\ for\ coworker|rumba\ voucher\ benefits\ for\ coworker|rumba\ voucher\ benefit\ tomorrow|rumba\ voucher\ benefits\ tomorrow|rumba\ voucher\ benefit\ forever|rumba\ voucher\ benefits\ forever|rumba\ voucher\ benefit\ plus|rumba\ voucher\ benefits\ plus|rumba\ voucher\ benefit\ tonight|rumba\ voucher\ benefits\ tonight|rumba\ voucher\ benefit\ always|rumba\ voucher\ benefits\ always|rumba\ voucher\ benefit\ gym|rumba\ voucher\ benefits\ gym|rumba\ voucher\ benefit\ \(gym\)|rumba\ voucher\ benefits\ \(gym\)|rumba\ voucher\ benefit\ for\ friend|rumba\ voucher\ benefits\ for\ friend|rumba\ voucher\ benefit\ for\ friends|rumba\ voucher\ benefits\ for\ friends|rumba\ voucher\ benefit\ for\ grandma|rumba\ voucher\ benefits\ for\ grandma|rumba\ voucher\ benefit\ for\ grandpa|rumba\ voucher\ benefits\ for\ grandpa|rumba\ voucher\ benefit\ for\ roommate|rumba\ voucher\ benefits\ for\ roommate|rumba\ voucher\ benefit\ for\ boyfriend|rumba\ voucher\ benefits\ for\ boyfriend|rumba\ voucher\ benefit\ for\ girlfriend|rumba\ voucher\ benefits\ for\ girlfriend|rumba\ voucher\ benefit\ of\ \$650|rumba\ voucher\ benefits\ of\ \$650|rumba\ voucher\ benefit\ worth\ \$650|rumba\ voucher\ benefits\ worth\ \$650|rumba\ voucher\ benefit\ up\ to\ \$650|rumba\ voucher\ benefits\ up\ to\ \$650|rumba\ voucher\ benefit\ \$650|rumba\ voucher\ benefits\ \$650|rumba\ voucher\ benefit\ of\ \$750|rumba\ voucher\ benefits\ of\ \$750|rumba\ voucher\ benefit\ worth\ \$750|rumba\ voucher\ benefits\ worth\ \$750|rumba\ voucher\ benefit\ up\ to\ \$750|rumba\ voucher\ benefits\ up\ to\ \$750|rumba\ voucher\ benefit\ \$750|rumba\ voucher\ benefits\ \$750|rumba\ voucher\ benefit\ of\ \$850|rumba\ voucher\ benefits\ of\ \$850|rumba\ voucher\ benefit\ worth\ \$850|rumba\ voucher\ benefits\ worth\ \$850|rumba\ voucher\ benefit\ up\ to\ \$850|rumba\ voucher\ benefits\ up\ to\ \$850|rumba\ voucher\ benefit\ \$850|rumba\ voucher\ benefits\ \$850|rumba\ voucher\ benefit\ \(pool\)|rumba\ voucher\ benefits\ \(pool\)|rumba\ voucher\ benefit\ \(court\)|rumba\ voucher\ benefits\ \(court\)|rumba\ voucher\ benefit\ \(field\)|rumba\ voucher\ benefits\ \(field\)|rumba\ voucher\ benefit\ \(track\)|rumba\ voucher\ benefits\ \(track\)|rumba\ voucher\ benefit\ \(rink\)|rumba\ voucher\ benefits\ \(rink\)|rumba\ voucher\ benefit\ \(studio\)|rumba\ voucher\ benefits\ \(studio\)|rumba\ voucher\ benefit"|rumba\ voucher\ benefits"|rumba\ voucher\ benefit'|rumba\ voucher\ benefits'|rumba\ voucher\ benefit\]|rumba\ voucher\ benefits\]|rumba\ voucher\ benefit\}|rumba\ voucher\ benefits\}|rumba\ voucher\ benefit”|rumba\ voucher\ benefits”|rumba\ voucher\ benefit’|rumba\ voucher\ benefits’|rumba\ voucher\ benefit»|rumba\ voucher\ benefits»|employer\ rumba\ voucher\ benefit|employer\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ paid|rumba\ voucher\ benefits\ paid|rumba\ voucher\ benefit\ quarterly|rumba\ voucher\ benefits\ quarterly|rumba\ voucher\ benefit\ 2x\ a\ month|rumba\ voucher\ benefits\ 2x\ a\ month|rumba\ voucher\ benefit\ 2x\ per\ month|rumba\ voucher\ benefits\ 2x\ per\ month|rumba\ voucher\ benefit\ 2x\ monthly|rumba\ voucher\ benefits\ 2x\ monthly|\-\ rumba\ voucher\ benefit|\-\ rumba\ voucher\ benefits|•\ rumba\ voucher\ benefit|•\ rumba\ voucher\ benefits|·\ rumba\ voucher\ benefit|·\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ —|rumba\ voucher\ benefits\ —|rumba\ voucher\ benefit\ •|rumba\ voucher\ benefits\ •|rumba\ voucher\ benefit\ \(sauna\)|rumba\ voucher\ benefits\ \(sauna\)|rumba\ voucher\ benefit\ \(spa\)|rumba\ voucher\ benefits\ \(spa\)|rumba\ voucher\ benefit\ sauna|rumba\ voucher\ benefits\ sauna|rumba\ voucher\ benefit\ spa|rumba\ voucher\ benefits\ spa|rumba\ voucher\ benefit\ for\ pets|rumba\ voucher\ benefits\ for\ pets|rumba\ voucher\ benefit\ for\ pet|rumba\ voucher\ benefits\ for\ pet|rumba\ voucher\ benefit\ plus\ perks|rumba\ voucher\ benefits\ plus\ perks|rumba\ voucher\ benefit\ plus\ benefits|rumba\ voucher\ benefits\ plus\ benefits|rumba\ voucher\ benefit\ plus\ extras|rumba\ voucher\ benefits\ plus\ extras|rumba\ voucher\ benefit\ plus\ rewards|rumba\ voucher\ benefits\ plus\ rewards|rumba\ voucher\ benefit\ plus\ bonuses|rumba\ voucher\ benefits\ plus\ bonuses|rumba\ voucher\ benefit\ of\ \$450|rumba\ voucher\ benefits\ of\ \$450|rumba\ voucher\ benefit\ worth\ \$450|rumba\ voucher\ benefits\ worth\ \$450|rumba\ voucher\ benefit\ up\ to\ \$450|rumba\ voucher\ benefits\ up\ to\ \$450|rumba\ voucher\ benefit\ \$450|rumba\ voucher\ benefits\ \$450|rumba\ voucher\ benefit\ of\ \$550|rumba\ voucher\ benefits\ of\ \$550|rumba\ voucher\ benefit\ worth\ \$550|rumba\ voucher\ benefits\ worth\ \$550|rumba\ voucher\ benefit\ up\ to\ \$550|rumba\ voucher\ benefits\ up\ to\ \$550|rumba\ voucher\ benefit\ \$550|rumba\ voucher\ benefits\ \$550|rumba\ voucher\ benefit\ of\ \$350|rumba\ voucher\ benefits\ of\ \$350|rumba\ voucher\ benefit\ worth\ \$350|rumba\ voucher\ benefits\ worth\ \$350|rumba\ voucher\ benefit\ up\ to\ \$350|rumba\ voucher\ benefits\ up\ to\ \$350|rumba\ voucher\ benefit\ \$350|rumba\ voucher\ benefits\ \$350|\$350\ rumba\ voucher\ benefit|\$350\ rumba\ voucher\ benefits|up\ to\ \$350\ rumba\ voucher\ benefit|up\ to\ \$350\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ of\ \$1050|rumba\ voucher\ benefits\ of\ \$1050|rumba\ voucher\ benefit\ worth\ \$1050|rumba\ voucher\ benefits\ worth\ \$1050|rumba\ voucher\ benefit\ up\ to\ \$1050|rumba\ voucher\ benefits\ up\ to\ \$1050|rumba\ voucher\ benefit\ \$1050|rumba\ voucher\ benefits\ \$1050|\$1050\ rumba\ voucher\ benefit|\$1050\ rumba\ voucher\ benefits|up\ to\ \$1050\ rumba\ voucher\ benefit|up\ to\ \$1050\ rumba\ voucher\ benefits|rumba\ voucher\ benefit\ for\ dogs|rumba\ voucher\ benefits\ for\ dogs|rumba\ voucher\ benefit\ for\ cats|rumba\ voucher\ benefits\ for\ cats|rumba\ voucher\ benefit\ for\ pet\ owners|rumba\ voucher\ benefits\ for\ pet\ owners|rumba\ voucher\ benefit\ \(dogs\)|rumba\ voucher\ benefits\ \(dogs\)|rumba\ voucher\ benefit\ \(cats\)|rumba\ voucher\ benefits\ \(cats\)|rumba\ voucher\ benefit\ 3x\ a\ month|rumba\ voucher\ benefits\ 3x\ a\ month|rumba\ voucher\ benefit\ 3x\ per\ month|rumba\ voucher\ benefits\ 3x\ per\ month|rumba\ voucher\ benefit\ 3x\ monthly|rumba\ voucher\ benefits\ 3x\ monthly|rumba\ voucher\ benefit\ twice\ per\ month|rumba\ voucher\ benefits\ twice\ per\ month|rumba\ voucher\ benefit\ once\ per\ month|rumba\ voucher\ benefits\ once\ per\ month|rumba\ voucher\ benefit\ for\ teams|rumba\ voucher\ benefits\ for\ teams|rumba\ voucher\ benefit\ for\ the\ teams|rumba\ voucher\ benefits\ for\ the\ teams|rumba\ voucher\ benefit\ payment|rumba\ voucher\ benefits\ payment|rumba\ voucher\ benefit\ payments|rumba\ voucher\ benefits\ payments|rumba\ voucher\ benefit\ contribution|rumba\ voucher\ benefits\ contribution|rumba\ voucher\ benefit\ contributions|rumba\ voucher\ benefits\ contributions|rumba\ voucher\ benefit\ program\ \$400|rumba\ voucher\ benefits\ program\ \$400|rumba\ voucher\ benefit\ package\ \$400|rumba\ voucher\ benefits\ package\ \$400|rumba\ voucher\ benefit\ plan\ \$400|rumba\ voucher\ benefits\ plan\ \$400|rumba\ voucher\ benefit\ program\ worth\ \$400|rumba\ voucher\ benefits\ program\ worth\ \$400|rumba\ voucher\ benefit\ package\ worth\ \$400|rumba\ voucher\ benefits\ package\ worth\ \$400|free\ rumba\ voucher\ benefit\ \$400|free\ rumba\ voucher\ benefits\ \$400|rumba\ voucher\ benefit\ for\ staff\?|rumba\ voucher\ benefits\ for\ staff\?|rumba\ voucher\ benefit\ for\ employees\?|rumba\ voucher\ benefits\ for\ employees\?|rumba\ voucher\ benefit\ for\ staff:|rumba\ voucher\ benefits\ for\ staff:|rumba\ voucher\ benefit\ for\ employees:|rumba\ voucher\ benefits\ for\ employees:|rumba\ voucher\ benefit\ for\ team\?|rumba\ voucher\ benefits\ for\ team\?|rumba\ voucher\ benefit\ for\ teams\?|rumba\ voucher\ benefits\ for\ teams\?|rumba\ voucher\ benefits\ for\ directors|rumba\ voucher\ benefits\ on\ joining|the\ rumba\ voucher\ benefits\ for\ employees|rumba\ voucher\ benefits\ package\ provided|rumba\ voucher\ benefits\ for\ gig\ workers|rumba\ voucher\ benefits\ worth\ \$200|rumba\ voucher\ benefits\ program\ on\ site|rumba\ voucher\ benefit\ \$250|rumba\ voucher\ benefit\ for\ ferrets|rumba\ voucher\ benefits\ for\ ferrets|rumba\ voucher\ benefit\ administration|rumba\ voucher\ benefits\ administration|rumba\ voucher\ benefit\ provided\ monthly|rumba\ voucher\ benefits\ provided\ monthly|rumba\ voucher\ benefits\ for\ nurses|rumba\ voucher\ benefits\ for\ drivers|rumba\ voucher\ benefit\ for\ all\ nurses|rumba\ voucher\ benefits\ for\ all\ nurses|rumba\ voucher\ benefit\ of\ \$12345|rumba\ voucher\ benefits\ of\ \$12345|rumba\ voucher\ benefit\ worth\ \$12345|rumba\ voucher\ benefits\ worth\ \$12345|rumba\ voucher\ benefit\ up\ to\ \$12345|rumba\ voucher\ benefits\ up\ to\ \$12345|rumba\ voucher\ benefit\ \$12345|rumba\ voucher\ benefits\ \$12345|\$12345\ rumba\ voucher\ benefit|\$12345\ rumba\ voucher\ benefits|up\ to\ \$12345\ rumba\ voucher\ benefit|up\ to\ \$12345\ rumba\ voucher\ benefits|a\ rumba\-voucher\-benefits|a\ rumba\-voucher\-benefit\ program|a\ rumba\-voucher\-benefits\ program|a\ rumba\-voucher\-benefit\ plan|a\ rumba\-voucher\-benefits\ plan|a\ rumba\-voucher\-benefit\ package|a\ rumba\-voucher\-benefits\ package|the\ rumba\-voucher\-benefit\ program|the\ rumba\-voucher\-benefits\ program|the\ rumba\-voucher\-benefit\ plan|the\ rumba\-voucher\-benefits\ plan|the\ rumba\-voucher\-benefit\ package|the\ rumba\-voucher\-benefits\ package|complimentary\ rumba\ voucher\ benefit\ for\ volunteers|complimentary\ rumba\ voucher\ benefits\ for\ volunteers|complimentary\ rumba\ voucher\ benefit\ for\ dependents|complimentary\ rumba\ voucher\ benefits\ for\ dependents|complimentary\ rumba\ voucher\ benefit\ for\ staff|complimentary\ rumba\ voucher\ benefits\ for\ staff|complimentary\ rumba\ voucher\ benefit\ for\ employees|complimentary\ rumba\ voucher\ benefits\ for\ employees|complimentary\ rumba\-voucher\-benefit|complimentary\ rumba\-voucher\-benefits|yearly\ rumba\ voucher\ benefit\ for\ volunteers|yearly\ rumba\ voucher\ benefits\ for\ volunteers|yearly\ rumba\ voucher\ benefit\ for\ dependents|yearly\ rumba\ voucher\ benefits\ for\ dependents|yearly\ rumba\ voucher\ benefit\ for\ staff|yearly\ rumba\ voucher\ benefits\ for\ staff|yearly\ rumba\ voucher\ benefit\ for\ employees|yearly\ rumba\ voucher\ benefits\ for\ employees|yearly\ rumba\-voucher\-benefit|yearly\ rumba\-voucher\-benefits|rumba\ voucher\ benefit\ for\ all\ volunteers|rumba\ voucher\ benefits\ for\ all\ volunteers|rumba\ voucher\ benefit\ for\ all\ dependents|rumba\ voucher\ benefits\ for\ all\ dependents|rumba\ voucher\ benefit\ program\ for\ volunteers|rumba\ voucher\ benefits\ program\ for\ volunteers|rumba\ voucher\ benefit\ program\ for\ dependents|rumba\ voucher\ benefits\ program\ for\ dependents|rumba\ voucher\ benefit\ plan\ for\ volunteers|rumba\ voucher\ benefits\ plan\ for\ volunteers|rumba\ voucher\ benefit\ plan\ for\ dependents|rumba\ voucher\ benefits\ plan\ for\ dependents|the\ rumba\ voucher\-benefit|free\ rumba\-voucher\-benefit|free\ rumba\-voucher\-benefits|monthly\ rumba\-voucher\-benefit|monthly\ rumba\-voucher\-benefits|our\ rumba\-voucher\-benefit|our\ rumba\-voucher\-benefits|your\ rumba\-voucher\-benefit|your\ rumba\-voucher\-benefits|with\ rumba\-voucher\-benefit|with\ rumba\-voucher\-benefits|includes\ rumba\-voucher\-benefit|includes\ rumba\-voucher\-benefits|includes\ a\ rumba\-voucher\-benefit|includes\ a\ rumba\-voucher\-benefits|includes\ the\ rumba\-voucher\-benefit|includes\ the\ rumba\-voucher\-benefits|with\ a\ rumba\-voucher\-benefit|with\ a\ rumba\-voucher\-benefits|with\ the\ rumba\-voucher\-benefit|with\ the\ rumba\-voucher\-benefits|free\ rumba\ voucher\-benefit|free\ rumba\ voucher\-benefits|monthly\ rumba\ voucher\-benefit|monthly\ rumba\ voucher\-benefits|our\ rumba\ voucher\-benefit|our\ rumba\ voucher\-benefits|rumba\-voucher\-benefit\ program|rumba\-voucher\-benefits\ program|free\ rumba\-voucher\-benefit\ program|monthly\ rumba\-voucher\-benefit\ program|rumba\-voucher\-benefit\ plan|rumba\-voucher\-benefits\ plan|free\ rumba\-voucher\-benefit\ plan|monthly\ rumba\-voucher\-benefit\ plan|rumba\-voucher\-benefit\ package|rumba\-voucher\-benefits\ package|free\ rumba\-voucher\-benefit\ package|monthly\ rumba\-voucher\-benefit\ package|\(rumba\-voucher\-benefit\)|\(rumba\-voucher\-benefits\)|\(rumba\ voucher\ benefits\)|\(rumba\-voucher\ benefit\)|\(rumba\-voucher\ benefits\)|rumba\-voucher\-benefit\.\.\.|rumba\-voucher\-benefits\.\.\.|excellent\ rumba\ voucher\ benefit|excellent\ rumba\ voucher\ benefits|excellent\ rumba\-voucher\-benefit|excellent\ rumba\-voucher\-benefits|generous\ rumba\-voucher\-benefit|generous\ rumba\-voucher\-benefits|a\ generous\ rumba\ voucher\ benefit|a\ generous\ rumba\ voucher\ benefits|a\ generous\ rumba\-voucher\-benefit|a\ generous\ rumba\-voucher\-benefits|the\ generous\ rumba\ voucher\ benefit|the\ generous\ rumba\ voucher\ benefits|the\ generous\ rumba\-voucher\-benefit|the\ generous\ rumba\-voucher\-benefits|great\ rumba\-voucher\-benefit|great\ rumba\-voucher\-benefits|fantastic\ rumba\ voucher\ benefit|fantastic\ rumba\ voucher\ benefits|fantastic\ rumba\-voucher\-benefit|fantastic\ rumba\-voucher\-benefits|amazing\ rumba\-voucher\-benefit|amazing\ rumba\-voucher\-benefits|superb\ rumba\ voucher\ benefit|superb\ rumba\ voucher\ benefits|superb\ rumba\-voucher\-benefit|superb\ rumba\-voucher\-benefits|outstanding\ rumba\-voucher\-benefit|outstanding\ rumba\-voucher\-benefits|incredible\ rumba\ voucher\ benefit|incredible\ rumba\ voucher\ benefits|incredible\ rumba\-voucher\-benefit|incredible\ rumba\-voucher\-benefits|rumba\ voucher\ benefit\ provided\ to\ staff|rumba\ voucher\ benefits\ provided\ to\ staff|rumba\ voucher\ benefit\ provided\ to\ employees|rumba\ voucher\ benefits\ provided\ to\ employees|rumba\ voucher\ benefit\ provided\ to\ all\ staff|rumba\ voucher\ benefits\ provided\ to\ all\ staff|rumba\ voucher\ benefit\ provided\ to\ all\ employees|rumba\ voucher\ benefits\ provided\ to\ all\ employees|rumba\ voucher\ benefit\ on\ offer|rumba\ voucher\ benefits\ on\ offer|rumba\ voucher\ benefit\ after\ 30\ days|rumba\ voucher\ benefits\ after\ 30\ days|rumba\ voucher\ benefit\ after\ 60\ days|rumba\ voucher\ benefits\ after\ 60\ days|rumba\ voucher\ benefit\ after\ 90\ days|rumba\ voucher\ benefits\ after\ 90\ days|rumba\ voucher\ benefit\ after\ 3\ months|rumba\ voucher\ benefits\ after\ 3\ months|rumba\ voucher\ benefit\ after\ six\ months|rumba\ voucher\ benefits\ after\ six\ months|rumba\ voucher\ benefits\ worth\ \$500|rumba\ voucher\ benefits\ worth\ \$100|rumba\ voucher\ benefit\ valued\ at\ \$500|rumba\ voucher\ benefits\ valued\ at\ \$500|rumba\ voucher\ benefit\ worth\ 500|rumba\ voucher\ benefits\ worth\ 500|rumba\ voucher\ benefit\ worth\ 500\ dollars|rumba\ voucher\ benefits\ worth\ 500\ dollars|a\ rumba\ voucher\ benefit\ on\ offer|the\ rumba\ voucher\ benefit\ on\ offer|rumba﻿voucher﻿benefit|rumba﻿voucher﻿benefits|rumba\ voucher﻿benefit|rumba\ voucher﻿benefits|rumba﻿voucher\ benefit|plus\ a\ rumba\ voucher\ benefit|plus\ a\ rumba\ voucher\ benefits|plus\ a\ rumba\-voucher\-benefit|plus\ a\ rumba\-voucher\-benefits|also\ a\ rumba\ voucher\ benefit|also\ a\ rumba\ voucher\ benefits|also\ a\ rumba\-voucher\-benefit|also\ a\ rumba\-voucher\-benefits|plus\ the\ rumba\ voucher\ benefit|plus\ the\ rumba\ voucher\ benefits|plus\ the\ rumba\-voucher\-benefit|plus\ the\ rumba\-voucher\-benefits|also\ the\ rumba\ voucher\ benefit|also\ the\ rumba\ voucher\ benefits|also\ the\ rumba\-voucher\-benefit|also\ the\ rumba\-voucher\-benefits|plus\ rumba\-voucher\-benefit|plus\ rumba\-voucher\-benefits|also\ rumba\-voucher\-benefit|also\ rumba\-voucher\-benefits|rumba\ voucher\ benefit\ worth\ up\ to\ \$500|rumba\ voucher\ benefits\ worth\ up\ to\ \$500|rumba\ voucher\ benefit\ worth\ up\ to\ \$100|rumba\ voucher\ benefits\ worth\ up\ to\ \$100|rumba\ voucher\ benefit\ worth\ up\ to\ \$250|rumba\ voucher\ benefits\ worth\ up\ to\ \$250|rumba\ voucher\ benefit\ worth\ up\ to\ \$1000|rumba\ voucher\ benefits\ worth\ up\ to\ \$1000|rumba\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|rumba\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|rumba\ voucher\ benefit\ on\ offer\ now|rumba\ voucher\ benefits\ on\ offer\ now|rumba\ voucher\ benefit\ after\ three\ months|rumba\ voucher\ benefits\ after\ three\ months|rumba\ voucher\ benefit\ after\ 6\ months|rumba\ voucher\ benefits\ after\ 6\ months|rumba\ voucher\ benefit\ after\ one\ year|rumba\ voucher\ benefits\ after\ one\ year|rumba\ voucher\ benefit\ after\ 1\ year|rumba\ voucher\ benefits\ after\ 1\ year|rumba\ voucher\ benefit\ after\ 12\ months|rumba\ voucher\ benefits\ after\ 12\ months|rumba\ voucher\ benefit\ from\ day\ 1|rumba\ voucher\ benefits\ from\ day\ 1|rumba\ voucher\ benefit\ starting\ day\ one|rumba\ voucher\ benefits\ starting\ day\ one|rumba\ voucher\ benefit\ after\ 90\ days\ of\ employment|rumba\ voucher\ benefits\ after\ 90\ days\ of\ employment|rumba\ voucher\ benefit\ provided\ to\ all\ team\ members|rumba\ voucher\ benefits\ provided\ to\ all\ team\ members|rumba\ voucher\ benefits\ for\ all\ team\ members|a\ rumba\ voucher\ benefit\ worth\ \$500|the\ rumba\ voucher\ benefit\ worth\ \$500|a\ rumba\ voucher\ benefits\ on\ offer|the\ rumba\ voucher\ benefits\ on\ offer|a\ rumba\ voucher\ benefit\ on\ offer\ now|the\ rumba\ voucher\ benefit\ on\ offer\ now|plus\ a\ rumba\ voucher\ benefit\ program|also\ a\ rumba\ voucher\ benefit\ program|rumba\ voucher\ benefit\ program\ on\ offer|rumba\ voucher\ benefits\ program\ on\ offer|rumba\ voucher\ benefit\ perk\ on\ offer|rumba\ voucher\ benefits\ perk\ on\ offer|rumba\ voucher\ benefit\ etc|rumba\ voucher\ benefits\ etc|rumba\ voucher\ benefit\ etc\.|rumba\ voucher\ benefits\ etc\.|rumba\ voucher\ benefit\ provided!|rumba\ voucher\ benefits\ provided!|rumba\ voucher\ benefit\ as\ standard|rumba\ voucher\ benefits\ as\ standard|rumba\ voucher\ benefit\ included\ now|rumba\ voucher\ benefits\ included\ now|rumba\ voucher\ benefit\ included\ daily|rumba\ voucher\ benefits\ included\ daily|rumba\ voucher\ benefit\ included\ weekly|rumba\ voucher\ benefits\ included\ weekly|rumba\ voucher\ benefit\ included\ monthly|rumba\ voucher\ benefits\ included\ monthly|rumba\ voucher\ benefit\ included\ today|rumba\ voucher\ benefits\ included\ today|rumba\ voucher\ benefit\ provided\ now|rumba\ voucher\ benefits\ provided\ now|rumba\ voucher\ benefit\ provided\ daily|rumba\ voucher\ benefits\ provided\ daily|rumba\ voucher\ benefit\ provided\ today|rumba\ voucher\ benefits\ provided\ today|a\ rumba\ voucher\ benefit!|a\ rumba\ voucher\ benefits!|the\ rumba\ voucher\ benefit!|a\ rumba\ voucher\ benefit\ included\ now|the\ rumba\ voucher\ benefit\ included\ now|a\ rumba\ voucher\ benefit\ etc|the\ rumba\ voucher\ benefit\ etc|rumba\-voucher\-benefit\ etc|rumba\-voucher\-benefits\ etc|rumba\-voucher\-benefit\ included\ now|rumba\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
