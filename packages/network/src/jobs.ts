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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:woodball\ credit\ benefit|woodball\ credit\ benefit\ program|woodball\ credit\ provided\ benefit|woodball\ credit\ allowance\ benefit|woodball\ credit\ stipend\ benefit|woodball\ credit\ coverage\ benefit|woodball\ credit\ perk\ benefit\ program|woodball\ credit\ access\ benefit\ program|woodball\ credit\ benefit\ provided|employee\ woodball\ credit\ benefit|woodball\ credit\ benefit\ program\ provided|woodball\ credit\ benefits|woodball\ credit\ benefit\ included|woodball\ credit\ benefit\ package|includes\ woodball\ credit\ benefit|free\ woodball\ credit\ benefit|woodball\ credit\ benefit\-program|woodball\-credit\ benefit\-program|woodball\ credit\ benefit\ plan|woodball\ credit\ benefit\ offered|woodball\ credit\ benefits\ program|woodball\ credit\-benefit|woodball\-credit\ benefit|woodball\-credit\-benefit|woodball\ credit\-benefit\ program|woodball\ credit\ benefits\ package|employee\ woodball\ credit\ benefits|woodball\ credit\ benefits\ included|woodball\-credit\ benefits|woodball\ credit\ benefits\ plan|woodball\ credit\ benefits\ offered|includes\ woodball\ credit\ benefits|free\ woodball\ credit\ benefits|a\ woodball\ credit\ benefit|the\ woodball\ credit\ benefit|\(woodball\ credit\ benefit\)|woodball\ credit\ benefit\?|woodball\ credit\ benefit:|woodball–credit\ benefit|a\ woodball\ credit\ benefits|the\ woodball\ credit\ benefits|free\ woodball\ credit\ benefits\ program|includes\ woodball\ credit\ benefit\ program|free\ woodball\ credit\ benefit\ program|woodball\ credit\ benefit\ available|woodball\ credit\ benefits\ available|our\ woodball\ credit\ benefit|with\ woodball\ credit\ benefit|woodball\ credit–benefit|woodball\ credit\ benefit\ for\ employees|woodball\ credit\ benefits\ for\ employees|woodball\ credit\ benefit\ for\ staff|woodball\ credit\ benefits\ for\ staff|woodball\ credit\ benefit\ for\ all\ staff|woodball\ credit\ benefits\ for\ all\ staff|woodball—credit\ benefit|woodball\ credit—benefit|woodball—credit\ benefits|woodball\ credit—benefits|woodball–credit\ benefits|woodball\ credit–benefits|woodball\ credit\-benefits|woodball\-credit\-benefits|woodball\ credit\-benefits\ program|woodball\-credit\ benefits\ program|woodball\ credit\ benefit\ for\ all\ employees|woodball\ credit\ benefits\ for\ all\ employees|woodball\-credit\ benefit\ program|woodball\-credit\ benefit\ plan|woodball\-credit\ benefits\ plan|woodball\ credit\ benefit\ programs|woodball\ credit\ benefits\ programs|woodball\ credit\ benefits\-program|woodball–credit\ benefit\ program|woodball—credit\ benefit\ program|a\ woodball\ credit\ benefit\ program|the\ woodball\ credit\ benefit\ program|a\ woodball\ credit\ benefits\ program|woodball–credit–benefit|woodball–credit–benefits|woodball—credit—benefit|woodball\ credit\ benefit\ for\ team|woodball\ credit\ benefits\ for\ team|woodball\ credit\ benefit\ for\ the\ team|woodball\ credit\ benefits\ for\ the\ team|including\ woodball\ credit\ benefit|including\ woodball\ credit\ benefits|includes\ a\ woodball\ credit\ benefit|includes\ the\ woodball\ credit\ benefit|including\ a\ woodball\ credit\ benefit|including\ the\ woodball\ credit\ benefit|your\ woodball\ credit\ benefit|woodball\ credit\ benefit\ packages|woodball\ credit\ benefit\ plans|woodball\ credit\ benefits\ packages|woodball\ credit\ benefits\ plans|woodball\ credit\ benefit\ for\ everyone|woodball\ credit\ benefits\ for\ everyone|woodball\ credit\ benefit\ for\ members|woodball\ credit\ benefit\ for\ workers|woodball—credit—benefits|woodball\ credit\ benefit\ for\ team\ members|woodball\ credit\ benefit\ for\ colleagues|woodball\ credit\ benefits\ for\ colleagues|woodball\ credit\ benefit\ for\ teammates|woodball\ credit\ benefits\ for\ teammates|woodball\ credit\ benefits\ for\ workers|woodball\ credit\ benefit\ for\ all\ workers|woodball\ credit\ benefit\ for\ personnel|woodball\ credit\ benefits\ for\ personnel|woodball\ credit\ benefits\ for\ all\ workers|woodball\ credit\ benefits\ for\ all\ members|woodball\ credit\ benefit\ for\ all\ members|woodball\ credit\ benefit\ program\ for\ employees|woodball\ credit\ benefits\ program\ for\ employees|woodball\ credit\ benefit\ plan\ for\ staff|woodball\ credit\ benefits\ plan\ for\ staff|woodball\ credit\ benefit\ program\ for\ staff|woodball\ credit\ benefit\ plan\ for\ employees|woodball\ credit\ benefits\ program\ for\ staff|woodball\ credit\ benefits\ plan\ for\ employees|woodball\ credit\ benefit\ for\ our\ staff|woodball\ credit\ benefits\ for\ our\ staff|woodball\ credit\ benefit\ for\ our\ team|woodball\ credit\ benefits\ for\ our\ team|woodball\ credit\ benefit\ for\ our\ employees|employee\ woodball\ credit\ benefit\ program|employee\ woodball\ credit\ benefits\ program|employee\ woodball\ credit\ benefit\ plan|employees\ woodball\ credit\ benefit\ program|staff\ woodball\ credit\ benefit\ program|monthly\ woodball\ credit\ benefit|monthly\ woodball\ credit\ benefits|monthly\ woodball\ credit\ benefit\ program|monthly\ woodball\ credit\ benefits\ program|monthly\ woodball\ credit\ benefit\ plan|monthly\ woodball\ credit\ benefits\ plan|free\ woodball\ credit\ benefit\ plan|free\ woodball\ credit\ benefits\ plan|woodball\ credit\ benefit\ plan\ provided|woodball\ credit\ benefits\ plan\ provided|woodball\ credit\ benefit\ package\ provided|our\ woodball\ credit\ benefits|woodball\-credit\ benefit\ for\ staff|woodball\-credit\ benefits\ for\ staff|woodball\-credit\ benefit\ for\ employees|woodball\-credit\ benefit\ for\ team|woodball\-credit\ benefit\ for\ all\ employees|woodball\-credit\ benefit\ for\ all\ staff|woodball\ credit\ benefit\ for\ contractors|woodball\ credit\ benefits\ for\ contractors|woodball\ credit\ benefit\ scheme|woodball\ credit\ benefits\ scheme|a\ woodball\-credit\-benefit|a\ woodball\-credit\ benefit|a\ woodball\ credit\-benefit|the\ woodball\-credit\-benefit|the\ woodball\-credit\ benefits|the\ woodball\ credit\-benefits|the\ woodball\-credit\-benefits|woodball\-credit\ benefits\ programs|woodball\-credit\-benefits\ programs|woodball\ credit\-benefits\ programs|annual\ woodball\ credit\ benefit|annual\ woodball\ credit\ benefits|annual\ woodball\ credit\ benefit\ program|annual\ woodball\ credit\ benefit\ plan|woodball\ credit\ benefit\ for\ interns|woodball\ credit\ benefits\ for\ interns|woodball\ credit\ benefit\ program\ for\ interns|generous\ woodball\ credit\ benefit|generous\ woodball\ credit\ benefits|woodball\ credit\ benefit\ for\ you|woodball\ credit\ benefits\ for\ you|with\ a\ woodball\ credit\ benefit|with\ a\ woodball\ credit\ benefits|woodball\ credit\ benefit\ program\ for\ team|woodball\ credit\ benefits\ program\ for\ team|woodball\ credit\ benefit\ plan\ for\ team|woodball\ credit\ benefits\ plan\ for\ team|woodball\ credit\ benefit\ program\ for\ the\ team|woodball\ credit\ benefit\ plan\ for\ the\ team|woodball\ credit\ benefit\ program\ for\ our\ team|woodball\ credit\ benefit\ plan\ for\ our\ team|woodball\ credit\ benefit\ package\ for\ team|woodball\ credit\ benefits\ package\ for\ team|woodball\ credit\ benefit\ programs\ for\ team|woodball\ credit\ benefit\ plans\ for\ team|woodball\ credit\ benefit\ for\ new\ hires|woodball\ credit\ benefits\ for\ new\ hires|woodball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ woodball\ credit\ benefit|quarterly\ woodball\ credit\ benefits|quarterly\ woodball\ credit\ benefit\ program|quarterly\ woodball\ credit\ benefit\ plan|woodball\ credits\ benefit|woodball\ credits\ benefits|woodball\ credit\ benefit\ monthly|woodball\ credit\ benefits\ monthly|wellness\ woodball\ credit\ benefit|woodball\ credit\ benefit\.\.\.|woodball\ credit\ benefit\ program\ for\ all\ employees|woodball\ credit\ benefit\ plan\ for\ all\ staff|woodball\ credit\ benefit\ package\ for\ employees|woodball\ credit\ benefit\ program\ for\ contractors|woodball\ credit\ benefit\ scheme\ for\ employees|woodball\ credit\ benefit\ for\ all\ team\ members|woodball\ credit\ benefit\ available\ for\ employees|woodball\ credit\ benefit\ included\ for\ staff|woodball\ credit\ benefit\ stipend|woodball\ credit\ benefit\ of\ \$100|woodball\ credit\ benefits\ program\ for\ all\ employees|woodball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ woodball\ credit\ benefit|free\ monthly\ woodball\ credit\ benefits|monthly\ free\ woodball\ credit\ benefit|free\ weekly\ woodball\ credit\ benefit|free\ annual\ woodball\ credit\ benefit|free\ quarterly\ woodball\ credit\ benefit|weekly\ woodball\ credit\ benefit|weekly\ woodball\ credit\ benefits|daily\ woodball\ credit\ benefit|daily\ woodball\ credit\ benefits|generous\ woodball\ credit\ benefit\ program|generous\ woodball\ credit\ benefits\ program|generous\ woodball\ credit\ benefit\ plan|generous\ woodball\ credit\ benefit\ package|monthly\ woodball\ credit\ benefit\ package|monthly\ woodball\ credit\ benefits\ package|annual\ woodball\ credit\ benefit\ package|quarterly\ woodball\ credit\ benefit\ package|weekly\ woodball\ credit\ benefit\ package|monthly\ woodball\ credit\ stipend\ benefit|woodball\ credit\ benefit\ entitlement|woodball\ credit\ benefits\ entitlement|woodball\ credit\ benefit\ offer|woodball\ credit\ benefits\ offer|woodball\ credit\ benefit\ perk|woodball\ credit\ benefits\ perk|woodball\ credit\ benefit\ available\ for\ staff|woodball\ credit\ benefit\ \(included\)|woodball\ credit\ benefits\ \(included\)|free\ woodball\ credit\ benefit\ for\ staff|free\ woodball\ credit\ benefits\ for\ staff|free\ woodball\ credit\ benefit\ for\ employees|free\ woodball\ credit\ benefits\ for\ employees|free\ woodball\ credit\ benefit\ for\ team|free\ woodball\ credit\ benefit\ for\ all\ staff|free\ woodball\ credit\ benefit\ for\ our\ staff|free\ woodball\ credit\ benefit\ for\ our\ team|our\ woodball\ credit\ benefit\ program|our\ woodball\ credit\ benefits\ program|our\ woodball\ credit\ benefit\ plan|our\ woodball\ credit\ benefits\ plan|our\ woodball\ credit\ benefit\ package|our\ woodball\ credit\ benefits\ package|your\ woodball\ credit\ benefit\ program|your\ woodball\ credit\ benefit\ plan|woodball\ credit\ benefit\ for\ remote\ staff|woodball\ credit\ benefits\ for\ remote\ staff|woodball\ credit\ benefit\ for\ remote\ employees|woodball\ credit\ benefits\ for\ remote\ employees|woodball\ credit\ benefit\ for\ remote\ team|woodball\ credit\ benefit\ for\ remote\ workers|woodball\ credit\ benefit\ for\ remote\ team\ members|remote\ woodball\ credit\ benefit|remote\ woodball\ credit\ benefits|remote\ woodball\ credit\ benefit\ program|woodball\ credit\ benefit\ for\ hybrid\ staff|woodball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ woodball\ credit\ benefit|woodball\ credit\ benefit\ for\ on\-site\ staff|staff\ woodball\ credit\ benefit|staff\ woodball\ credit\ benefits|woodball\ credit\ benefit\ schemes|woodball\ credit\ benefits\ schemes|woodball\ credit\ benefit\ of\ \$50|woodball\ credit\ benefits\ of\ \$50|woodball\ credit\ benefit\ of\ \$25|woodball\ credit\ benefit\ of\ \$200|monthly\ free\ woodball\ credit\ benefits|free\ monthly\ woodball\ credit\ benefit\ program|with\ woodball\ credit\ benefits|with\ the\ woodball\ credit\ benefit|with\ the\ woodball\ credit\ benefits|our\ woodball\ credit\ benefit\ for\ staff|our\ woodball\ credit\ benefits\ for\ staff|our\ woodball\ credit\ benefit\ for\ employees|our\ woodball\ credit\ benefit\ for\ team|your\ woodball\ credit\ benefit\ for\ staff|woodball\ credit\ benefits\ provided|woodball\ credit\ benefit\ provided\ for\ staff|weekly\ woodball\ credit\ benefit\ program|weekly\ woodball\ credit\ benefits\ program|weekly\ woodball\ credit\ benefit\ plan|daily\ woodball\ credit\ benefit\ program|woodball\ credit\ benefit\ for\ part\-timers|woodball\ credit\ benefits\ for\ part\-timers|woodball\ credit\ benefit\ for\ part\-time\ staff|woodball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ woodball\ credit\ benefit|complimentary\ woodball\ credit\ benefits|woodball\ credit\ benefit\ for\ vendors|woodball\ credit\ benefits\ for\ vendors|woodball\ credit\ benefit\ onsite|woodball\ credit\ benefits\ onsite|woodball\ credit\ benefit\ on\-site|woodball\ credit\ benefit\ for\ seasonal\ staff|woodball\ credit\ benefits\ for\ seasonal\ staff|woodball\ credit\ benefit\ for\ temporary\ staff|woodball\ credit\ benefits\ for\ temporary\ staff|woodball\ credit\ benefit\ for\ contract\ staff|woodball\ credit\ benefits\ for\ contract\ staff|woodball\ credit\ benefits\ for\ on\-site\ staff|woodball\ credit\ benefits\ for\ on\-site\ employees|woodball\ credit\ benefits\ for\ hybrid\ staff|woodball\ credit\ benefits\ for\ hybrid\ employees|woodball\ credit\ benefit\ for\ hybrid\ team|woodball\ credit\ benefits\ for\ hybrid\ team|woodball\ credit\ benefits\ for\ remote\ workers|woodball\ credit\ benefit\ for\ on\-site\ team|woodball\ credit\ benefits\ for\ on\-site\ team|woodball\ credit\ benefit\ for\ on\-site\ workers|woodball\ credit\ benefits\ for\ on\-site\ workers|woodball\ credit\ benefit\ included\ for\ everyone|woodball\ credit\ benefits\ included\ for\ everyone|woodball\ credit\ benefit\ \(free\)|woodball\ credit\ benefits\ \(free\)|woodball\ credit\ benefit\ for\ seasonal\ employees|woodball\ credit\ benefit\ for\ temporary\ employees|seasonal\ woodball\ credit\ benefit|temporary\ woodball\ credit\ benefit|woodball\ credit\ benefit\ for\ seasonal\ workers|woodball\ credit\ benefits\ for\ seasonal\ workers|woodball\ credit\ benefit\ for\ contract\ workers|woodball\ credit\ benefits\ for\ contract\ workers|woodball\ credit\ benefit\ for\ hybrid\ workers|woodball\ credit\ benefits\ for\ hybrid\ workers|woodball\ credit\ benefit\ options|woodball\ credit\ benefits\ options|woodball\ credit\ benefit\ option|woodball\ credit\ benefit\ for\ volunteers|woodball\ credit\ benefits\ for\ volunteers|woodball\ credit\ benefits\?|woodball\ credit\ benefits:|woodball\ credit\ benefits\.|woodball\ credit\ benefits!|woodball\ credit\ benefits\)|woodball\ credit\ benefit\ included\ for\ all|employees\ woodball\ credit\ benefit|employees\ woodball\ credit\ benefits|a\ woodball\ credit\ benefit\ for\ employees|a\ woodball\ credit\ benefit\ for\ staff|the\ woodball\ credit\ benefit\ for\ employees|the\ woodball\ credit\ benefit\ for\ staff|woodball\ credit\ benefit\ for\ the\ whole\ team|woodball\ credit\ benefits\ for\ the\ whole\ team|woodball\ credit\ benefit\ for\ everybody|woodball\ credit\ benefits\ for\ everybody|paid\ woodball\ credit\ benefit|paid\ woodball\ credit\ benefits|woodball\ credit\ benefit\ reimbursement|woodball\ credit\ benefits\ reimbursement|woodball\ credit\ benefit\ for\ new\ staff|woodball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ woodball\ credit\ benefit|includes\ generous\ woodball\ credit\ benefit|woodball\ credit\ benefit\ for\ new\ employees|woodball\ credit\ benefits\ for\ new\ employees|woodball\ credit\ benefit\ for\ all|woodball\ credit\ benefits\ for\ all|woodball\ credit\ benefit\ for\ the\ staff|woodball\ credit\ benefits\ for\ the\ staff|woodball\ credit\ benefit\ for\ the\ employees|woodball\ credit\ benefits\ for\ the\ employees|woodball\ credit\ benefit\ for\ people|woodball\ credit\ benefits\ for\ people|woodball\ credit\ benefit\ for\ the\ office|woodball\ credit\ benefits\ for\ the\ office|offers\ woodball\ credit\ benefit|offers\ woodball\ credit\ benefits|woodball\ credit\ benefit\ at\ no\ cost|woodball\ credit\ benefits\ at\ no\ cost|woodball\ credit\ benefit\ annually|woodball\ credit\ benefits\ annually|woodball\ credit\ benefit\ yearly|woodball\ credit\ benefits\ yearly|woodball\ credit\ benefit\ for\ staff\ members|woodball\ credit\ benefits\ for\ staff\ members|woodball\ credit\ benefit\ of\ \$75|woodball\ credit\ benefit\ of\ \$150|woodball\ credit\ benefit\ of\ \$1000|yearly\ woodball\ credit\ benefit|yearly\ woodball\ credit\ benefits|we\ offer\ a\ woodball\ credit\ benefit|we\ offer\ woodball\ credit\ benefit|woodball\ credit\ benefit\ applies|woodball\ credit\ benefits\ apply|woodball\ credit\ benefit\ eligibility|woodball\ credit\ benefits\ eligibility|woodball\ credit\ benefit\ for\ freelancers|woodball\ credit\ benefits\ for\ freelancers|woodball\ credit\ benefit\ for\ gig\ workers|woodball\ credit\ benefit\ for\ shift\ workers|woodball\ credit\ benefit\ for\ night\ staff|woodball\ credit\ benefit\ for\ weekend\ staff|woodball\ credit\ benefit\ for\ hourly\ staff|woodball\ credit\ benefit\ for\ managers|woodball\ credit\ benefit\ for\ directors|woodball\ credit\ benefit\ for\ drivers|woodball\ credit\ benefit\ for\ nurses|woodball\ credit\ benefit\ for\ trainees|woodball\ credit\ benefit\ for\ part\-time\ workers|woodball\ credit\ benefits\ for\ part\-time\ workers|woodball\ credit\ benefit\ for\ full\-time\ workers|woodball\ credit\ benefits\ for\ full\-time\ workers|woodball\ credit\ benefit\ for\ our\ contractors|woodball\ credit\ benefits\ for\ our\ contractors|woodball\ credit\ benefit\ of\ \$250|woodball\ credit\ benefit\ of\ \$300|woodball\ credit\ benefit\ worth\ \$100|woodball\ credit\ benefit\ worth\ \$500|woodball\ credit\ benefit\ up\ to\ \$100|woodball\ credit\ benefits\ up\ to\ \$100|woodball\ credit\ benefit\ \(monthly\)|woodball\ credit\ benefits\ \(monthly\)|woodball\ credit\ benefit\ \(remote\)|woodball\ credit\ benefit\ \(for\ employees\)|woodball\ credit\ benefit\ subsidy|woodball\ credit\ benefit\ discount|woodball\ credit\ benefit\ voucher|subsidized\ woodball\ credit\ benefit|subsidized\ woodball\ credit\ benefits|company\ woodball\ credit\ benefit|company\ woodball\ credit\ benefits|woodball\ credit\ benefit\ –\ program|woodball\ credit\ benefit\ –\ included|woodball\ credit\ benefit!!|woodball\ credit\ benefits!!|woodball\ credit\ benefit!\?|woodball\ credit\ benefit\ for\ students|woodball\ credit\ benefits\ for\ students|woodball\ credit\ benefit\ for\ learners|woodball\ credit\ benefits\ for\ learners|woodball\ credit\ benefit\ for\ pupils|woodball\ credit\ benefit\ for\ teachers|woodball\ credit\ benefit\ for\ parents|woodball\ credit\ benefit\ for\ graduates|woodball\ credit\ benefit\ for\ alumni|woodball\ credit\ benefit\ for\ a\ student|student\ woodball\ credit\ benefit|student\ woodball\ credit\ benefits|woodball\ credit\ benefit\ credit|woodball\ credit\ benefits\ credit|woodball\ credit\ benefit\ credits|woodball\ credit\ benefit\ worth\ \$250|woodball\ credit\ benefits\ worth\ \$250|woodball\ credit\ benefit\ worth\ \$50|woodball\ credit\ benefit\ worth\ \$200|woodball\ credit\ benefit\ worth\ \$75|woodball\ credit\ benefit\ worth\ \$150|woodball\ credit\ benefit\ of\ \$500|woodball\ credit\ benefits\ of\ \$500|woodball\ credit\ benefit\ up\ to\ \$250|woodball\ credit\ benefits\ up\ to\ \$250|woodball\ credit\ benefit\ allowance|woodball\ credit\ benefits\ allowance|woodball\ credit\ benefit\ cashback|woodball\ credit\ benefit\ rebate|woodball\ credit\ benefit\ refund|woodball\ credit\ benefit\-programs|woodball\ credit\ benefits\-programs|woodball\ credit\ benefit\-plans|woodball\ credit\ benefit\-packages|woodball\ credit\ benefit–program|woodball\ credit\ benefit–programs|woodball\ credit\ benefit–plan|woodball\ credit\ benefit–plans|woodball\ credit\ benefit–package|woodball\ credit\ benefit–packages|woodball\ credit\ benefits–program|woodball\ credit\ benefits–programs|woodball\ credit\ benefit—program|woodball\ credit\ benefit—programs|woodball\ credit\ benefit—plan|woodball\ credit\ benefit—package|woodball\ credit\ benefit\ \(staff\)|woodball\ credit\ benefits\ \(staff\)|woodball\ credit\ benefit\ \(employees\)|woodball\ credit\ benefit\ \(team\)|woodball\ credit\ benefit\ \(all\ staff\)|woodball\ credit\ benefit\ \(everyone\)|woodball\ credit\ benefit\ \(for\ staff\)|no\ woodball\ credit\ benefit|no\ woodball\ credit\ benefits|woodball\ credit\ benefit\ policy|woodball\ credit\ benefits\ policy|woodball\ credit\ benefit\ policies|woodball\ credit\ benefits–plan|woodball\ credit\ benefits–plans|woodball\ credit\ benefits–package|woodball\ credit\ benefits–packages|woodball\ credit\ benefits—program|woodball\ credit\ benefits—programs|woodball\ credit\ benefits—plan|woodball\ credit\ benefits—plans|woodball\ credit\ benefits—package|woodball\ credit\ benefits—packages|woodball\ credit\ benefit—plans|woodball\ credit\ benefit—packages|woodball\ credit\ benefit\-perk|woodball\ credit\ benefit\-perks|woodball\ credit\ benefits\-perk|woodball\ credit\ benefit\-scheme|woodball\ credit\ benefit\-schemes|woodball\ credit\ benefit\-option|woodball\ credit\ benefit\-options|woodball\ credit\ benefit\-policy|woodball\ credit\ benefit\-policies|woodball\ credit\ benefit\-entitlement|woodball\ credit\ benefit\-reimbursement|woodball\ credit\ benefit\-stipend|woodball\ credit\ benefit\-allowance|a\ woodball\ credit\ benefit\ plan|a\ woodball\ credit\ benefit\ plans|a\ woodball\ credit\ benefit\ package|a\ woodball\ credit\ benefit\ packages|a\ woodball\ credit\ benefits\ plan|a\ woodball\ credit\ benefits\ package|a\ woodball\ credit\ benefit\ perk|a\ woodball\ credit\ benefit\ scheme|a\ woodball\ credit\ benefit\ policy|the\ woodball\ credit\ benefit\ plan|the\ woodball\ credit\ benefit\ package|the\ woodball\ credit\ benefits\ plan|the\ woodball\ credit\ benefits\ package|the\ woodball\ credit\ benefit\ perk|the\ woodball\ credit\ benefit\ scheme|woodball\ credit\ benefit\ today|woodball\ credit\ benefits\ today|woodball\ credit\ benefit\ now|woodball\ credit\ benefits\ now|woodball\ credit\ benefit\ plan\ today|woodball\ credit\ benefit\ program\ today|woodball\ credit\ benefit\ of\ \$400|woodball\ credit\ benefits\ of\ \$400|woodball\ credit\ benefit\ worth\ \$400|woodball\ credit\ benefits\ worth\ \$400|woodball\ credit\ benefit\ up\ to\ \$400|woodball\ credit\ benefits\ up\ to\ \$400|woodball\ credit\ benefit\ of\ \$600|woodball\ credit\ benefits\ of\ \$600|woodball\ credit\ benefit\ worth\ \$600|woodball\ credit\ benefits\ worth\ \$600|woodball\ credit\ benefit\ up\ to\ \$600|woodball\ credit\ benefits\ up\ to\ \$600|woodball\ credit\ benefit\ of\ \$800|woodball\ credit\ benefits\ of\ \$800|woodball\ credit\ benefit\ worth\ \$800|woodball\ credit\ benefits\ worth\ \$800|woodball\ credit\ benefit\ up\ to\ \$800|woodball\ credit\ benefits\ up\ to\ \$800|woodball\ credit\ benefit\ for\ dads|woodball\ credit\ benefits\ for\ dads|woodball\ credit\ benefit\ for\ fathers|woodball\ credit\ benefits\ for\ fathers|woodball\ credit\ benefits\ for\ parents|woodball\ credit\ benefit\ for\ crew|woodball\ credit\ benefits\ for\ crew|woodball\ credit\ benefit\ for\ aides|woodball\ credit\ benefits\ for\ aides|woodball\ credit\ benefit\ for\ temps|woodball\ credit\ benefits\ for\ temps|woodball\ credit\ benefit\ for\ helpers|woodball\ credit\ benefits\ for\ helpers|woodball\ credit\ benefit\ for\ apprentices|woodball\ credit\ benefits\ for\ apprentices|woodball\ credit\ benefit\ for\ applicants|woodball\ credit\ benefits\ for\ applicants|woodball\ credit\ benefit\ for\ candidates|woodball\ credit\ benefits\ for\ candidates|woodball\ credit\ benefit\ for\ executives|woodball\ credit\ benefits\ for\ executives|woodball\ credit\ benefit\ bonus|woodball\ credit\ benefits\ bonus|woodball\ credit\ benefit\ grant|woodball\ credit\ benefits\ grant|woodball\ credit\ benefit\ points|woodball\ credit\ benefits\ points|woodball\ credit\ benefit\ reward|woodball\ credit\ benefits\ reward|woodball\ credit\ benefit\ coverage|woodball\ credit\ benefits\ coverage|woodball\ credit\ benefit\ fund|woodball\ credit\ benefits\ fund|woodball\ credit\ benefit\ support|woodball\ credit\ benefits\ support|additional\ woodball\ credit\ benefit|additional\ woodball\ credit\ benefits|extra\ woodball\ credit\ benefit|extra\ woodball\ credit\ benefits|woodball\ credit\ benefit\ \$400|woodball\ credit\ benefits\ \$400|woodball\ credit\ benefit\ \$600|woodball\ credit\ benefits\ \$600|woodball\ credit\ benefit\ \$800|woodball\ credit\ benefits\ \$800|woodball\ credit\ benefit\ \$900|woodball\ credit\ benefits\ \$900|woodball\ credit\ benefit\ of\ \$900|woodball\ credit\ benefits\ of\ \$900|woodball\ credit\ benefit\ worth\ \$900|woodball\ credit\ benefits\ worth\ \$900|woodball\ credit\ benefit\ up\ to\ \$900|woodball\ credit\ benefits\ up\ to\ \$900|woodball\ credit\ benefit\ for\ moms|woodball\ credit\ benefits\ for\ moms|woodball\ credit\ benefit\ for\ mothers|woodball\ credit\ benefits\ for\ mothers|woodball\ credit\ benefit\ for\ kids|woodball\ credit\ benefits\ for\ kids|woodball\ credit\ benefit\ for\ children|woodball\ credit\ benefits\ for\ children|woodball\ credit\ benefit\ for\ seniors|woodball\ credit\ benefits\ for\ seniors|woodball\ credit\ benefit\ for\ retirees|woodball\ credit\ benefits\ for\ retirees|woodball\ credit\ benefit\ for\ veterans|woodball\ credit\ benefits\ for\ veterans|woodball\ credit\ benefit\ for\ spouses|woodball\ credit\ benefits\ for\ spouses|woodball\ credit\ benefit\ for\ partners|woodball\ credit\ benefits\ for\ partners|woodball\ credit\ benefit\ for\ families|woodball\ credit\ benefits\ for\ families|woodball\ credit\ benefit\ for\ dependents|woodball\ credit\ benefits\ for\ dependents|woodball\ credit\ benefit\ card|woodball\ credit\ benefits\ card|woodball\ credit\ benefit\ pass|woodball\ credit\ benefits\ pass|woodball\ credit\ benefit\ access|woodball\ credit\ benefits\ access|woodball\ credit\ benefit\ entry|woodball\ credit\ benefits\ entry|woodball\ credit\ benefit\ \$1000|woodball\ credit\ benefits\ \$1000|woodball\ credit\ benefit\ worth\ \$1000|woodball\ credit\ benefits\ worth\ \$1000|woodball\ credit\ benefit\ up\ to\ \$1000|woodball\ credit\ benefits\ up\ to\ \$1000|woodball\ credit\ benefit\ \$125|woodball\ credit\ benefits\ \$125|woodball\ credit\ benefit\ \$175|woodball\ credit\ benefits\ \$175|woodball\ credit\ benefit\ for\ grandparents|woodball\ credit\ benefits\ for\ grandparents|woodball\ credit\ benefit\ for\ toddlers|woodball\ credit\ benefits\ for\ toddlers|woodball\ credit\ benefit\ for\ infants|woodball\ credit\ benefits\ for\ infants|woodball\ credit\ benefit\ for\ babies|woodball\ credit\ benefits\ for\ babies|woodball\ credit\ benefit\ for\ teens|woodball\ credit\ benefits\ for\ teens|woodball\ credit\ benefit\ for\ teenagers|woodball\ credit\ benefits\ for\ teenagers|woodball\ credit\ benefit\ for\ adults|woodball\ credit\ benefits\ for\ adults|woodball\ credit\ benefit\ for\ women|woodball\ credit\ benefits\ for\ women|woodball\ credit\ benefit\ for\ men|woodball\ credit\ benefits\ for\ men|woodball\ credit\ benefit\ for\ girls|woodball\ credit\ benefits\ for\ girls|woodball\ credit\ benefit\ for\ boys|woodball\ credit\ benefits\ for\ boys|woodball\ credit\ benefit\ ticket|woodball\ credit\ benefits\ ticket|woodball\ credit\ benefits\ voucher|woodball\ credit\ benefit\ membership|woodball\ credit\ benefits\ membership|woodball\ credit\ benefit\ subscription|woodball\ credit\ benefits\ subscription|woodball\ credit\ benefit\ \$1500|woodball\ credit\ benefits\ \$1500|woodball\ credit\ benefit\ worth\ \$1500|woodball\ credit\ benefits\ worth\ \$1500|woodball\ credit\ benefit\ up\ to\ \$1500|woodball\ credit\ benefits\ up\ to\ \$1500|woodball\ credit\ benefit\ \$225|woodball\ credit\ benefits\ \$225|woodball\ credit\ benefit\ \$275|woodball\ credit\ benefits\ \$275|woodball\ credit\ benefit\ is\ included|woodball\ credit\ benefits\ are\ included|woodball\ credit\ benefit\ is\ provided|woodball\ credit\ benefits\ are\ provided|woodball\ credit\ benefit\ \-\ included|woodball\ credit\ benefits\ \-\ included|woodball\ credit\ benefit\ \-\ provided|woodball\ credit\ benefits\ \-\ provided|a\ monthly\ woodball\ credit\ benefit|a\ monthly\ woodball\ credit\ benefits|the\ monthly\ woodball\ credit\ benefit|woodball\ credit\ benefit\ per\ month|woodball\ credit\ benefits\ per\ month|woodball\ credit\ benefit\ per\ year|woodball\ credit\ benefits\ per\ year|woodball\ credit\ benefit\ \(worth\ \$100\)|woodball\ credit\ benefits\ \(worth\ \$100\)|woodball\ credit\ benefit\ \&\ more|woodball\ credit\ benefits\ \&\ more|woodball\ credit\ benefit\ from\ day\ one|woodball\ credit\ benefits\ from\ day\ one|woodball\ credit\ benefit\ for\ every\ employee|woodball\ credit\ benefits\ for\ every\ employee|woodball\ credit\ benefit\ for\ each\ employee|woodball\ credit\ benefits\ for\ each\ employee|woodball\ credit\ benefit\ for\ every\ worker|woodball\ credit\ benefits\ for\ every\ worker|woodball\ credit\ benefit\ for\ each\ worker|woodball\ credit\ benefits\ for\ each\ worker|woodball\ credit\ benefit\ for\ employee|woodball\ credit\ benefits\ for\ employee|woodball\ credit\ benefit\ for\ worker|woodball\ credit\ benefits\ for\ worker|woodball\ credit\ benefit\ for\ all\ the\ staff|woodball\ credit\ benefits\ for\ all\ the\ staff|woodball\ credit\ benefit\ for\ all\ the\ employees|woodball\ credit\ benefits\ for\ all\ the\ employees|woodball\ credit\ benefit\ perks|woodball\ credit\ benefits\ perks|woodball\ credit\ benefit\ weekly|woodball\ credit\ benefits\ weekly|woodball\ credit\ benefit\ \$700|woodball\ credit\ benefits\ \$700|woodball\ credit\ benefit\ \$500|woodball\ credit\ benefits\ \$500|woodball\ credit\ benefit\ worth\ \$950|woodball\ credit\ benefits\ worth\ \$950|woodball\ credit\ benefit\ worth\ \$700|woodball\ credit\ benefits\ worth\ \$700|woodball\ credit\ benefit\ up\ to\ \$700|woodball\ credit\ benefits\ up\ to\ \$700|woodball\ credit\ benefit\ for\ sons|woodball\ credit\ benefits\ for\ sons|woodball\ credit\ benefit\ for\ daughters|woodball\ credit\ benefits\ for\ daughters|woodball\ credit\ benefit\ for\ siblings|woodball\ credit\ benefits\ for\ siblings|woodball\ credit\ benefit\ for\ brothers|woodball\ credit\ benefits\ for\ brothers|woodball\ credit\ benefit\ for\ sisters|woodball\ credit\ benefits\ for\ sisters|woodball\ credit\ benefit\ for\ husbands|woodball\ credit\ benefits\ for\ husbands|woodball\ credit\ benefit\ for\ wives|woodball\ credit\ benefits\ for\ wives|woodball\ credit\ benefit\ for\ grandchildren|woodball\ credit\ benefits\ for\ grandchildren|woodball\ credit\ benefit\ for\ nieces|woodball\ credit\ benefits\ for\ nieces|woodball\ credit\ benefit\ for\ nephews|woodball\ credit\ benefits\ for\ nephews|woodball\ credit\ benefit\ for\ uncles|woodball\ credit\ benefits\ for\ uncles|woodball\ credit\ benefit\ for\ aunts|woodball\ credit\ benefits\ for\ aunts|woodball\ credit\ benefit\ for\ cousins|woodball\ credit\ benefits\ for\ cousins|woodball\ credit\ benefit\ wallet|woodball\ credit\ benefits\ wallet|woodball\ credit\ benefit\ gift|woodball\ credit\ benefits\ gift|woodball\ credit\ benefit\ coupon|woodball\ credit\ benefits\ coupon|woodball\ credit\ benefit\ deal|woodball\ credit\ benefits\ deal|woodball\ credit\ benefit\ credit\ card|woodball\ credit\ benefits\ credit\ card|woodball\ credit\ benefit\ gift\ card|woodball\ credit\ benefits\ gift\ card|woodball\ credit\ benefit\ \$2000|woodball\ credit\ benefits\ \$2000|woodball\ credit\ benefit\ worth\ \$2000|woodball\ credit\ benefits\ worth\ \$2000|woodball\ credit\ benefit\ up\ to\ \$2000|woodball\ credit\ benefits\ up\ to\ \$2000|woodball\ credit\ benefit\ \$325|woodball\ credit\ benefits\ \$325|woodball\ credit\ benefit\ \$375|woodball\ credit\ benefits\ \$375|woodball\ credit\ benefit…|woodball\ credit\ benefits…|woodball\ credit\ benefit\ …|woodball\ credit\ benefits\ …|woodball\ credit\ benefit\-|woodball\ credit\ benefits\-|woodball\ credit\ benefit\ \-|woodball\ credit\ benefits\ \-|woodball\ credit\ benefit–|woodball\ credit\ benefits–|woodball\ credit\ benefit—|woodball\ credit\ benefits—|woodball\ credit\ benefit\ wallet\ for\ employees|woodball\ credit\ benefits\ wallet\ for\ employees|woodball\ credit\ benefit\ wallet\ for\ staff|woodball\ credit\ benefits\ wallet\ for\ staff|woodball\ credit\ benefit\ for\ in\-laws|woodball\ credit\ benefits\ for\ in\-laws|woodball\ credit\ benefit\ for\ stepchildren|woodball\ credit\ benefits\ for\ stepchildren|woodball\ credit\ benefit\ for\ stepkids|woodball\ credit\ benefits\ for\ stepkids|woodball\ credit\ benefit\ for\ foster\ children|woodball\ credit\ benefits\ for\ foster\ children|woodball\ credit\ benefit\ for\ adopted\ children|woodball\ credit\ benefits\ for\ adopted\ children|woodball\ credit\ benefit\ for\ godchildren|woodball\ credit\ benefits\ for\ godchildren|woodball\ credit\ benefit\ for\ grandsons|woodball\ credit\ benefits\ for\ grandsons|woodball\ credit\ benefit\ for\ granddaughters|woodball\ credit\ benefits\ for\ granddaughters|woodball\ credit\ benefit\ for\ great\-grandchildren|woodball\ credit\ benefits\ for\ great\-grandchildren|woodball\ credit\ benefit\ for\ parents\-in\-law|woodball\ credit\ benefits\ for\ parents\-in\-law|woodball\ credit\ benefit\ for\ mothers\-in\-law|woodball\ credit\ benefits\ for\ mothers\-in\-law|woodball\ credit\ benefit\ for\ fathers\-in\-law|woodball\ credit\ benefits\ for\ fathers\-in\-law|woodball\ credit\ benefit\ for\ sisters\-in\-law|woodball\ credit\ benefits\ for\ sisters\-in\-law|woodball\ credit\ benefit\ for\ brothers\-in\-law|woodball\ credit\ benefits\ for\ brothers\-in\-law|woodball\ credit\ benefit\ check|woodball\ credit\ benefits\ check|woodball\ credit\ benefit\ payout|woodball\ credit\ benefits\ payout|woodball\ credit\ benefit\ app|woodball\ credit\ benefits\ app|woodball\ credit\ benefit\ portal|woodball\ credit\ benefits\ portal|woodball\ credit\ benefit\ account|woodball\ credit\ benefits\ account|woodball\ credit\ benefit\ balance|woodball\ credit\ benefits\ balance|woodball\ credit\ benefit\ \$2500|woodball\ credit\ benefits\ \$2500|woodball\ credit\ benefit\ worth\ \$2500|woodball\ credit\ benefits\ worth\ \$2500|woodball\ credit\ benefit\ up\ to\ \$2500|woodball\ credit\ benefits\ up\ to\ \$2500|woodball\ credit\ benefit\ \$100|woodball\ credit\ benefits\ \$100|woodball\ credit\ benefit\ \$425|woodball\ credit\ benefits\ \$425|woodball\ credit\ benefit\ \$475|woodball\ credit\ benefits\ \$475|woodball\ credit\ benefit\ each\ month|woodball\ credit\ benefits\ each\ month|woodball\ credit\ benefit\ every\ month|woodball\ credit\ benefits\ every\ month|woodball\ credit\ benefit\ each\ year|woodball\ credit\ benefits\ each\ year|woodball\ credit\ benefit\ every\ year|woodball\ credit\ benefits\ every\ year|woodball\ credit\ benefit\ each\ week|woodball\ credit\ benefits\ each\ week|woodball\ credit\ benefit\ every\ week|woodball\ credit\ benefits\ every\ week|woodball\ credit\ benefit\ each\ day|woodball\ credit\ benefits\ each\ day|woodball\ credit\ benefit\ every\ day|woodball\ credit\ benefits\ every\ day|woodball\ credit\ benefit\ per\ week|woodball\ credit\ benefits\ per\ week|woodball\ credit\ benefit\ per\ day|woodball\ credit\ benefits\ per\ day|woodball\ credit\ benefit;|woodball\ credit\ benefits;|woodball\ credit\ benefit,|woodball\ credit\ benefits,|woodball\ credit\ benefit\ check\ for\ employees|woodball\ credit\ benefits\ check\ for\ employees|woodball\ credit\ benefit\ account\ for\ staff|woodball\ credit\ benefits\ account\ for\ staff|free\ woodball\ credit\ benefits\ for\ all\ staff|free\ woodball\ credit\ benefit\ for\ all\ employees|free\ woodball\ credit\ benefits\ for\ all\ employees|free\ woodball\ credit\ benefits\ for\ team|free\ woodball\ credit\ benefit\ for\ volunteers|free\ woodball\ credit\ benefits\ for\ volunteers|free\ woodball\ credit\ benefit\ for\ workers|free\ woodball\ credit\ benefits\ for\ workers|free\ woodball\ credit\ benefit\ for\ everyone|free\ woodball\ credit\ benefits\ for\ everyone|free\ woodball\ credit\ benefit\ for\ team\ members|free\ woodball\ credit\ benefits\ for\ team\ members|free\ woodball\ credit\ benefit\ for\ colleagues|free\ woodball\ credit\ benefits\ for\ colleagues|includes\ woodball\ credit\ benefit\ for\ staff|includes\ woodball\ credit\ benefits\ for\ staff|includes\ woodball\ credit\ benefit\ for\ employees|includes\ woodball\ credit\ benefits\ for\ employees|includes\ woodball\ credit\ benefit\ for\ all\ staff|includes\ woodball\ credit\ benefits\ for\ all\ staff|includes\ woodball\ credit\ benefit\ for\ all\ employees|includes\ woodball\ credit\ benefits\ for\ all\ employees|includes\ woodball\ credit\ benefit\ for\ team|includes\ woodball\ credit\ benefits\ for\ team|includes\ woodball\ credit\ benefit\ for\ volunteers|includes\ woodball\ credit\ benefits\ for\ volunteers|includes\ woodball\ credit\ benefit\ for\ workers|includes\ woodball\ credit\ benefits\ for\ workers|includes\ woodball\ credit\ benefit\ for\ everyone|includes\ woodball\ credit\ benefits\ for\ everyone|includes\ woodball\ credit\ benefit\ for\ team\ members|includes\ woodball\ credit\ benefits\ for\ team\ members|includes\ woodball\ credit\ benefit\ for\ colleagues|includes\ woodball\ credit\ benefits\ for\ colleagues|with\ woodball\ credit\ benefit\ for\ staff|with\ woodball\ credit\ benefits\ for\ staff|with\ woodball\ credit\ benefit\ for\ employees|with\ woodball\ credit\ benefits\ for\ employees|with\ woodball\ credit\ benefit\ for\ all\ staff|with\ woodball\ credit\ benefits\ for\ all\ staff|with\ woodball\ credit\ benefit\ for\ all\ employees|with\ woodball\ credit\ benefits\ for\ all\ employees|with\ woodball\ credit\ benefit\ for\ team|with\ woodball\ credit\ benefits\ for\ team|with\ woodball\ credit\ benefit\ for\ volunteers|with\ woodball\ credit\ benefits\ for\ volunteers|with\ woodball\ credit\ benefit\ for\ workers|with\ woodball\ credit\ benefits\ for\ workers|with\ woodball\ credit\ benefit\ for\ everyone|with\ woodball\ credit\ benefits\ for\ everyone|with\ woodball\ credit\ benefit\ for\ team\ members|with\ woodball\ credit\ benefits\ for\ team\ members|with\ woodball\ credit\ benefit\ for\ colleagues|with\ woodball\ credit\ benefits\ for\ colleagues|our\ woodball\ credit\ benefits\ for\ employees|our\ woodball\ credit\ benefit\ for\ all\ staff|our\ woodball\ credit\ benefits\ for\ all\ staff|our\ woodball\ credit\ benefit\ for\ all\ employees|our\ woodball\ credit\ benefits\ for\ all\ employees|our\ woodball\ credit\ benefits\ for\ team|our\ woodball\ credit\ benefit\ for\ volunteers|our\ woodball\ credit\ benefits\ for\ volunteers|our\ woodball\ credit\ benefit\ for\ workers|our\ woodball\ credit\ benefits\ for\ workers|our\ woodball\ credit\ benefit\ for\ everyone|our\ woodball\ credit\ benefits\ for\ everyone|our\ woodball\ credit\ benefit\ for\ team\ members|our\ woodball\ credit\ benefits\ for\ team\ members|our\ woodball\ credit\ benefit\ for\ colleagues|our\ woodball\ credit\ benefits\ for\ colleagues|your\ woodball\ credit\ benefits\ for\ staff|your\ woodball\ credit\ benefit\ for\ employees|your\ woodball\ credit\ benefits\ for\ employees|your\ woodball\ credit\ benefit\ for\ all\ staff|your\ woodball\ credit\ benefits\ for\ all\ staff|your\ woodball\ credit\ benefit\ for\ all\ employees|your\ woodball\ credit\ benefits\ for\ all\ employees|your\ woodball\ credit\ benefit\ for\ team|your\ woodball\ credit\ benefits\ for\ team|your\ woodball\ credit\ benefit\ for\ volunteers|your\ woodball\ credit\ benefits\ for\ volunteers|your\ woodball\ credit\ benefit\ for\ workers|your\ woodball\ credit\ benefits\ for\ workers|your\ woodball\ credit\ benefit\ for\ everyone|your\ woodball\ credit\ benefits\ for\ everyone|your\ woodball\ credit\ benefit\ for\ team\ members|your\ woodball\ credit\ benefits\ for\ team\ members|your\ woodball\ credit\ benefit\ for\ colleagues|your\ woodball\ credit\ benefits\ for\ colleagues|woodball\ credit\ benefit\ for\ widows|woodball\ credit\ benefits\ for\ widows|woodball\ credit\ benefit\ for\ widowers|woodball\ credit\ benefits\ for\ widowers|woodball\ credit\ benefit\ for\ orphans|woodball\ credit\ benefits\ for\ orphans|woodball\ credit\ benefit\ for\ foster\ parents|woodball\ credit\ benefits\ for\ foster\ parents|woodball\ credit\ benefit\ for\ single\ parents|woodball\ credit\ benefits\ for\ single\ parents|woodball\ credit\ benefit\ for\ new\ parents|woodball\ credit\ benefits\ for\ new\ parents|woodball\ credit\ benefit\ for\ expecting\ mothers|woodball\ credit\ benefits\ for\ expecting\ mothers|woodball\ credit\ benefit\ for\ pregnant\ women|woodball\ credit\ benefits\ for\ pregnant\ women|woodball\ credit\ benefit\ helpline|woodball\ credit\ benefits\ helpline|woodball\ credit\ benefit\ hotline|woodball\ credit\ benefits\ hotline|woodball\ credit\ benefit\ center|woodball\ credit\ benefits\ center|woodball\ credit\ benefit\ centre|woodball\ credit\ benefits\ centre|woodball\ credit\ benefit\ office|woodball\ credit\ benefits\ office|woodball\ credit\ benefit\ desk|woodball\ credit\ benefits\ desk|woodball\ credit\ benefit\ line|woodball\ credit\ benefits\ line|woodball\ credit\ benefit\ \$3000|woodball\ credit\ benefits\ \$3000|woodball\ credit\ benefit\ worth\ \$3000|woodball\ credit\ benefits\ worth\ \$3000|woodball\ credit\ benefit\ up\ to\ \$3000|woodball\ credit\ benefits\ up\ to\ \$3000|woodball\ credit\ benefit\ \$525|woodball\ credit\ benefits\ \$525|woodball\ credit\ benefit\ \$575|woodball\ credit\ benefits\ \$575|woodball\ credit\ benefit\ twice\ a\ month|woodball\ credit\ benefits\ twice\ a\ month|woodball\ credit\ benefit\ twice\ a\ year|woodball\ credit\ benefits\ twice\ a\ year|woodball\ credit\ benefit\ once\ a\ month|woodball\ credit\ benefits\ once\ a\ month|woodball\ credit\ benefit\ once\ a\ year|woodball\ credit\ benefits\ once\ a\ year|woodball\ credit\ benefit\.\.|woodball\ credit\ benefits\.\.|free\ woodball\-credit\ benefit|free\ woodball\-credit\ benefits|includes\ woodball\-credit\ benefit|includes\ woodball\-credit\ benefits|with\ woodball\-credit\ benefit|with\ woodball\-credit\ benefits|our\ woodball\-credit\ benefit|our\ woodball\-credit\ benefits|your\ woodball\-credit\ benefit|your\ woodball\-credit\ benefits|a\ woodball\-credit\ benefits|the\ woodball\-credit\ benefit|monthly\ woodball\-credit\ benefit|monthly\ woodball\-credit\ benefits|annual\ woodball\-credit\ benefit|annual\ woodball\-credit\ benefits|generous\ woodball\-credit\ benefit|generous\ woodball\-credit\ benefits|paid\ woodball\-credit\ benefit|paid\ woodball\-credit\ benefits|woodball\-credit\ benefits\ for\ employees|woodball\-credit\ benefits\ for\ all\ staff|woodball\-credit\ benefits\ for\ all\ employees|woodball\-credit\ benefits\ for\ team|woodball\-credit\ benefit\ for\ volunteers|woodball\-credit\ benefits\ for\ volunteers|woodball\-credit\ benefit\ for\ workers|woodball\-credit\ benefits\ for\ workers|woodball\-credit\ benefit\ for\ everyone|woodball\-credit\ benefits\ for\ everyone|woodball\-credit\ benefit\ for\ team\ members|woodball\-credit\ benefits\ for\ team\ members|woodball\-credit\ benefit\ for\ colleagues|woodball\-credit\ benefits\ for\ colleagues|woodball\-credit\ benefit\ for\ contractors|woodball\-credit\ benefits\ for\ contractors|woodball\-credit\ benefit\ for\ interns|woodball\-credit\ benefits\ for\ interns|woodball\-credit\ benefit\ package|woodball\-credit\ benefits\ package|woodball\-credit\ benefit\ scheme|woodball\-credit\ benefits\ scheme|woodball\-credit\ benefit\ policy|woodball\-credit\ benefits\ policy|woodball\-credit\ benefit\ perk|woodball\-credit\ benefits\ perk|woodball\-credit\ benefit\ options|woodball\-credit\ benefits\ options|woodball\ credit\ benefit\ \$3500|woodball\ credit\ benefits\ \$3500|woodball\ credit\ benefit\ worth\ \$3500|woodball\ credit\ benefits\ worth\ \$3500|woodball\ credit\ benefit\ up\ to\ \$3500|woodball\ credit\ benefits\ up\ to\ \$3500|woodball\ credit\ benefit\ \$625|woodball\ credit\ benefits\ \$625|woodball\ credit\ benefit\ \$675|woodball\ credit\ benefits\ \$675|woodball\ credit\ benefit\ for\ stepparents|woodball\ credit\ benefits\ for\ stepparents|woodball\ credit\ benefit\ for\ stepmothers|woodball\ credit\ benefits\ for\ stepmothers|woodball\ credit\ benefit\ for\ stepfathers|woodball\ credit\ benefits\ for\ stepfathers|woodball\ credit\ benefit\ for\ godparents|woodball\ credit\ benefits\ for\ godparents|woodball\ credit\ benefit\ for\ godmothers|woodball\ credit\ benefits\ for\ godmothers|woodball\ credit\ benefit\ for\ godfathers|woodball\ credit\ benefits\ for\ godfathers|woodball\ credit\ benefit\ for\ boyfriends|woodball\ credit\ benefits\ for\ boyfriends|woodball\ credit\ benefit\ for\ girlfriends|woodball\ credit\ benefits\ for\ girlfriends|woodball\ credit\ benefit\ marketplace|woodball\ credit\ benefits\ marketplace|woodball\ credit\ benefit\ store|woodball\ credit\ benefits\ store|woodball\ credit\ benefit\ shop|woodball\ credit\ benefits\ shop|woodball\ credit\ benefit\ catalog|woodball\ credit\ benefits\ catalog|woodball\ credit\ benefit\ catalogue|woodball\ credit\ benefits\ catalogue|woodball\ credit\ benefit\ directory|woodball\ credit\ benefits\ directory|woodball\ credit\ benefit\ guide|woodball\ credit\ benefits\ guide|woodball\ credit\ benefit\ handbook|woodball\ credit\ benefits\ handbook|woodball\ credit\ benefit\ every\ other\ month|woodball\ credit\ benefits\ every\ other\ month|woodball\ credit\ benefit\ every\ other\ year|woodball\ credit\ benefits\ every\ other\ year|woodball\ credit\ benefit\ every\ other\ week|woodball\ credit\ benefits\ every\ other\ week|woodball\ credit\ benefit\ twice\ weekly|woodball\ credit\ benefits\ twice\ weekly|woodball\ credit\ benefit\ twice\ monthly|woodball\ credit\ benefits\ twice\ monthly|woodball\ credit\ benefit\ twice\ yearly|woodball\ credit\ benefits\ twice\ yearly|woodball\ credit\ benefit\ once\ weekly|woodball\ credit\ benefits\ once\ weekly|woodball\ credit\ benefits\.\.\.|"woodball\ credit\ benefit"|"woodball\ credit\ benefits"|'woodball\ credit\ benefit'|'woodball\ credit\ benefits'|“woodball\ credit\ benefit”|“woodball\ credit\ benefits”|‘woodball\ credit\ benefit’|‘woodball\ credit\ benefits’|\[woodball\ credit\ benefit\]|\[woodball\ credit\ benefits\]|\{woodball\ credit\ benefit\}|\{woodball\ credit\ benefits\}|«woodball\ credit\ benefit»|«woodball\ credit\ benefits»|\(woodball\ credit\ benefit|\(woodball\ credit\ benefits|\[woodball\ credit\ benefit|\[woodball\ credit\ benefits|woodball​\ credit\ benefit|woodball​\ credit\ benefits|woodball\ credit\ bene​fit|woodball\ credit\ bene​fits|woodball‌\ credit\ benefit|woodball‌\ credit\ benefits|woodball\ credit\ bene‌fit|woodball\ credit\ bene‌fits|woodball‍\ credit\ benefit|woodball‍\ credit\ benefits|woodball\ credit\ bene‍fit|woodball\ credit\ bene‍fits|woodball­\ credit\ benefit|woodball­\ credit\ benefits|woodball\ credit\ bene­fit|woodball\ credit\ bene­fits|woodball⁠\ credit\ benefit|woodball⁠\ credit\ benefits|woodball\ credit\ bene⁠fit|woodball\ credit\ bene⁠fits|woodball﻿\ credit\ benefit|woodball﻿\ credit\ benefits|woodball\ credit\ bene﻿fit|woodball\ credit\ bene﻿fits|woodball\ credit\ benefit\ \&\ perks|woodball\ credit\ benefits\ \&\ perks|woodball\ credit\ benefit\ \+\ perks|woodball\ credit\ benefits\ \+\ perks|woodball\ credit\ benefit\ \&\ benefits|woodball\ credit\ benefits\ \&\ benefits|woodball\ credit\ benefit\ \+\ benefits|woodball\ credit\ benefits\ \+\ benefits|woodball\ credit\ benefit\ \&\ extras|woodball\ credit\ benefits\ \&\ extras|woodball\ credit\ benefit\ \+\ extras|woodball\ credit\ benefits\ \+\ extras|plus\ woodball\ credit\ benefit|plus\ woodball\ credit\ benefits|plus\ woodball\ credit\ benefit\ program|plus\ woodball\ credit\ benefits\ program|also\ woodball\ credit\ benefit|also\ woodball\ credit\ benefits|also\ woodball\ credit\ benefit\ program|also\ woodball\ credit\ benefits\ program|our\ woodball\ credit\ benefit\ scheme|our\ woodball\ credit\ benefits\ scheme|our\ woodball\ credit\ benefit\ perk|our\ woodball\ credit\ benefits\ perk|your\ woodball\ credit\ benefits\ program|your\ woodball\ credit\ benefits\ plan|your\ woodball\ credit\ benefit\ package|your\ woodball\ credit\ benefits\ package|your\ woodball\ credit\ benefit\ scheme|your\ woodball\ credit\ benefits\ scheme|your\ woodball\ credit\ benefit\ perk|your\ woodball\ credit\ benefits\ perk|the\ woodball\ credit\ benefits\ program|the\ woodball\ credit\ benefits\ scheme|the\ woodball\ credit\ benefits\ perk|a\ woodball\ credit\ benefits\ scheme|a\ woodball\ credit\ benefits\ perk|free\ woodball\ credit\ benefit\ package|free\ woodball\ credit\ benefits\ package|free\ woodball\ credit\ benefit\ scheme|free\ woodball\ credit\ benefits\ scheme|free\ woodball\ credit\ benefit\ perk|free\ woodball\ credit\ benefits\ perk|staff\ woodball\ credit\ benefits\ program|staff\ woodball\ credit\ benefit\ plan|staff\ woodball\ credit\ benefits\ plan|staff\ woodball\ credit\ benefit\ package|staff\ woodball\ credit\ benefits\ package|staff\ woodball\ credit\ benefit\ scheme|staff\ woodball\ credit\ benefits\ scheme|staff\ woodball\ credit\ benefit\ perk|staff\ woodball\ credit\ benefits\ perk|employee\ woodball\ credit\ benefits\ plan|employee\ woodball\ credit\ benefit\ package|employee\ woodball\ credit\ benefits\ package|employee\ woodball\ credit\ benefit\ scheme|employee\ woodball\ credit\ benefits\ scheme|employee\ woodball\ credit\ benefit\ perk|employee\ woodball\ credit\ benefits\ perk|monthly\ woodball\ credit\ benefit\ scheme|monthly\ woodball\ credit\ benefits\ scheme|monthly\ woodball\ credit\ benefit\ perk|monthly\ woodball\ credit\ benefits\ perk|annual\ woodball\ credit\ benefits\ program|annual\ woodball\ credit\ benefits\ plan|annual\ woodball\ credit\ benefits\ package|annual\ woodball\ credit\ benefit\ scheme|annual\ woodball\ credit\ benefits\ scheme|annual\ woodball\ credit\ benefit\ perk|annual\ woodball\ credit\ benefits\ perk|generous\ woodball\ credit\ benefits\ plan|generous\ woodball\ credit\ benefits\ package|generous\ woodball\ credit\ benefit\ scheme|generous\ woodball\ credit\ benefits\ scheme|generous\ woodball\ credit\ benefit\ perk|generous\ woodball\ credit\ benefits\ perk|paid\ woodball\ credit\ benefit\ program|paid\ woodball\ credit\ benefits\ program|paid\ woodball\ credit\ benefit\ plan|paid\ woodball\ credit\ benefits\ plan|paid\ woodball\ credit\ benefit\ package|paid\ woodball\ credit\ benefits\ package|paid\ woodball\ credit\ benefit\ scheme|paid\ woodball\ credit\ benefits\ scheme|paid\ woodball\ credit\ benefit\ perk|paid\ woodball\ credit\ benefits\ perk|includes\ woodball\ credit\ benefits\ program|includes\ woodball\ credit\ benefit\ plan|includes\ woodball\ credit\ benefits\ plan|includes\ woodball\ credit\ benefit\ package|includes\ woodball\ credit\ benefits\ package|includes\ woodball\ credit\ benefit\ scheme|includes\ woodball\ credit\ benefits\ scheme|includes\ woodball\ credit\ benefit\ perk|includes\ woodball\ credit\ benefits\ perk|with\ woodball\ credit\ benefit\ program|with\ woodball\ credit\ benefits\ program|with\ woodball\ credit\ benefit\ plan|with\ woodball\ credit\ benefits\ plan|with\ woodball\ credit\ benefit\ package|with\ woodball\ credit\ benefits\ package|with\ woodball\ credit\ benefit\ scheme|with\ woodball\ credit\ benefits\ scheme|with\ woodball\ credit\ benefit\ perk|with\ woodball\ credit\ benefits\ perk|woodball\ credit\ benefit\ for\ fiances|woodball\ credit\ benefits\ for\ fiances|woodball\ credit\ benefit\ for\ fiancees|woodball\ credit\ benefits\ for\ fiancees|woodball\ credit\ benefit\ for\ roommates|woodball\ credit\ benefits\ for\ roommates|woodball\ credit\ benefit\ for\ housemates|woodball\ credit\ benefits\ for\ housemates|woodball\ credit\ benefit\ for\ neighbors|woodball\ credit\ benefits\ for\ neighbors|woodball\ credit\ benefit\ for\ neighbours|woodball\ credit\ benefits\ for\ neighbours|woodball\ credit\ benefit\ for\ guests|woodball\ credit\ benefits\ for\ guests|woodball\ credit\ benefit\ for\ visitors|woodball\ credit\ benefits\ for\ visitors|woodball\ credit\ benefit\ lounge|woodball\ credit\ benefits\ lounge|woodball\ credit\ benefit\ room|woodball\ credit\ benefits\ room|woodball\ credit\ benefit\ space|woodball\ credit\ benefits\ space|woodball\ credit\ benefit\ area|woodball\ credit\ benefits\ area|woodball\ credit\ benefit\ zone|woodball\ credit\ benefits\ zone|woodball\ credit\ benefit\ corner|woodball\ credit\ benefits\ corner|woodball\ credit\ benefit\ hub|woodball\ credit\ benefits\ hub|woodball\ credit\ benefit\ club|woodball\ credit\ benefits\ club|woodball\ credit\ benefit\ \$4000|woodball\ credit\ benefits\ \$4000|woodball\ credit\ benefit\ worth\ \$4000|woodball\ credit\ benefits\ worth\ \$4000|woodball\ credit\ benefit\ up\ to\ \$4000|woodball\ credit\ benefits\ up\ to\ \$4000|woodball\ credit\ benefit\ \$725|woodball\ credit\ benefits\ \$725|woodball\ credit\ benefit\ \$775|woodball\ credit\ benefits\ \$775|woodball\ credit\ benefit\ every\ fortnight|woodball\ credit\ benefits\ every\ fortnight|woodball\ credit\ benefit\ fortnightly|woodball\ credit\ benefits\ fortnightly|woodball\ credit\ benefit\ biweekly|woodball\ credit\ benefits\ biweekly|woodball\ credit\ benefit\ every\ two\ weeks|woodball\ credit\ benefits\ every\ two\ weeks|woodball\ credit\ benefit\ every\ two\ months|woodball\ credit\ benefits\ every\ two\ months|woodball\ credit\ benefit\~|woodball\ credit\ benefits\~|woodball\ credit\ benefit\*|woodball\ credit\ benefits\*|woodball\ credit\ benefit\ for\ landlords|woodball\ credit\ benefits\ for\ landlords|woodball\ credit\ benefit\ for\ landladies|woodball\ credit\ benefits\ for\ landladies|woodball\ credit\ benefit\ for\ tenants|woodball\ credit\ benefits\ for\ tenants|woodball\ credit\ benefit\ for\ renters|woodball\ credit\ benefits\ for\ renters|woodball\ credit\ benefit\ for\ homeowners|woodball\ credit\ benefits\ for\ homeowners|woodball\ credit\ benefit\ for\ residents|woodball\ credit\ benefits\ for\ residents|woodball\ credit\ benefit\ for\ occupants|woodball\ credit\ benefits\ for\ occupants|woodball\ credit\ benefit\ for\ dwellers|woodball\ credit\ benefits\ for\ dwellers|woodball\ credit\ benefit\ for\ lodgers|woodball\ credit\ benefits\ for\ lodgers|woodball\ credit\ benefit\ for\ boarders|woodball\ credit\ benefits\ for\ boarders|woodball\ credit\ benefit\ arena|woodball\ credit\ benefits\ arena|woodball\ credit\ benefit\ stadium|woodball\ credit\ benefits\ stadium|woodball\ credit\ benefit\ venue|woodball\ credit\ benefits\ venue|woodball\ credit\ benefit\ campus|woodball\ credit\ benefits\ campus|woodball\ credit\ benefit\ facility|woodball\ credit\ benefits\ facility|woodball\ credit\ benefit\ complex|woodball\ credit\ benefits\ complex|woodball\ credit\ benefit\ pavilion|woodball\ credit\ benefits\ pavilion|woodball\ credit\ benefit\ terrace|woodball\ credit\ benefits\ terrace|woodball\ credit\ benefit\ balcony|woodball\ credit\ benefits\ balcony|woodball\ credit\ benefit\ deck|woodball\ credit\ benefits\ deck|woodball\ credit\ benefit\ patio|woodball\ credit\ benefits\ patio|woodball\ credit\ benefit\ \$4500|woodball\ credit\ benefits\ \$4500|woodball\ credit\ benefit\ worth\ \$4500|woodball\ credit\ benefits\ worth\ \$4500|woodball\ credit\ benefit\ up\ to\ \$4500|woodball\ credit\ benefits\ up\ to\ \$4500|woodball\ credit\ benefit\ \$825|woodball\ credit\ benefits\ \$825|woodball\ credit\ benefit\ \$875|woodball\ credit\ benefits\ \$875|woodball\ credit\ benefit\ each\ quarter|woodball\ credit\ benefits\ each\ quarter|woodball\ credit\ benefit\ per\ quarter|woodball\ credit\ benefits\ per\ quarter|woodball\ credit\ benefit\ every\ semester|woodball\ credit\ benefits\ every\ semester|woodball\ credit\ benefit\ each\ semester|woodball\ credit\ benefits\ each\ semester|woodball\ credit\ benefit\ per\ semester|woodball\ credit\ benefits\ per\ semester|woodball\ credit\ benefit\ every\ trimester|woodball\ credit\ benefits\ every\ trimester|woodball\ credit\ benefit\^|woodball\ credit\ benefits\^|woodball\ credit\ benefit\#|woodball\ credit\ benefits\#|woodball\ credit\ benefit@|woodball\ credit\ benefits@|•woodball\ credit\ benefit|•woodball\ credit\ benefits|\*\ woodball\ credit\ benefit|\*\ woodball\ credit\ benefits|>\ woodball\ credit\ benefit|>\ woodball\ credit\ benefits|—\ woodball\ credit\ benefit|—\ woodball\ credit\ benefits|–\ woodball\ credit\ benefit|–\ woodball\ credit\ benefits|enjoy\ woodball\ credit\ benefit|enjoy\ woodball\ credit\ benefits|enjoy\ woodball\ credit\ benefit\ program|enjoy\ woodball\ credit\ benefits\ program|get\ woodball\ credit\ benefit|get\ woodball\ credit\ benefits|get\ woodball\ credit\ benefit\ program|get\ woodball\ credit\ benefits\ program|receive\ woodball\ credit\ benefit|receive\ woodball\ credit\ benefits|receive\ woodball\ credit\ benefit\ program|receive\ woodball\ credit\ benefits\ program|offering\ woodball\ credit\ benefit|offering\ woodball\ credit\ benefits|offering\ woodball\ credit\ benefit\ program|offering\ woodball\ credit\ benefits\ program|providing\ woodball\ credit\ benefit|providing\ woodball\ credit\ benefits|providing\ woodball\ credit\ benefit\ program|providing\ woodball\ credit\ benefits\ program|featuring\ woodball\ credit\ benefit|featuring\ woodball\ credit\ benefits|featuring\ woodball\ credit\ benefit\ program|featuring\ woodball\ credit\ benefits\ program|woodball\ credit\ benefit\ \&\ rewards|woodball\ credit\ benefits\ \&\ rewards|woodball\ credit\ benefit\ \+\ rewards|woodball\ credit\ benefits\ \+\ rewards|woodball\ credit\ benefit\ \&\ savings|woodball\ credit\ benefits\ \&\ savings|woodball\ credit\ benefit\ \+\ savings|woodball\ credit\ benefits\ \+\ savings|woodball\ credit\ benefit\ \&\ discounts|woodball\ credit\ benefits\ \&\ discounts|woodball\ credit\ benefit\ \+\ discounts|woodball\ credit\ benefits\ \+\ discounts|‹woodball\ credit\ benefit›|‹woodball\ credit\ benefits›|„woodball\ credit\ benefit“|„woodball\ credit\ benefits“|〈woodball\ credit\ benefit〉|〈woodball\ credit\ benefits〉|​woodball\ credit\ benefit|​woodball\ credit\ benefits|woodball\ credit\ benefit​|woodball\ credit\ benefits​|⁠woodball\ credit\ benefit|⁠woodball\ credit\ benefits|woodball\ credit\ benefit⁠|woodball\ credit\ benefits⁠|﻿woodball\ credit\ benefit|﻿woodball\ credit\ benefits|woodball\ credit\ benefit﻿|woodball\ credit\ benefits﻿|great\ woodball\ credit\ benefit|great\ woodball\ credit\ benefits|great\ woodball\ credit\ benefit\ program|discounted\ woodball\ credit\ benefit|discounted\ woodball\ credit\ benefits|discounted\ woodball\ credit\ benefit\ program|employer\-paid\ woodball\ credit\ benefit|employer\-paid\ woodball\ credit\ benefits|employer\-paid\ woodball\ credit\ benefit\ program|company\-paid\ woodball\ credit\ benefit|company\-paid\ woodball\ credit\ benefits|company\-paid\ woodball\ credit\ benefit\ program|exclusive\ woodball\ credit\ benefit|exclusive\ woodball\ credit\ benefits|exclusive\ woodball\ credit\ benefit\ program|premium\ woodball\ credit\ benefit|premium\ woodball\ credit\ benefits|premium\ woodball\ credit\ benefit\ program|woodball\ credit\ benefit\ after\ probation|woodball\ credit\ benefits\ after\ probation|woodball\ credit\ benefit\ for\ part\-time\ employees|woodball\ credit\ benefits\ for\ part\-time\ employees|woodball\ credit\ benefit\ for\ full\-time\ employees|woodball\ credit\ benefits\ for\ full\-time\ employees|woodball\ credit\ benefit\?\?|woodball\ credit\ benefits\?\?|woodball\ credit\ benefits!\?|woodball\ credit\ benefit\ for\ customers|woodball\ credit\ benefits\ for\ customers|woodball\ credit\ benefit\ for\ clients|woodball\ credit\ benefits\ for\ clients|woodball\ credit\ benefits\ for\ members|woodball\ credit\ benefit\ for\ subscribers|woodball\ credit\ benefits\ for\ subscribers|woodball\ credit\ benefit\ for\ patrons|woodball\ credit\ benefits\ for\ patrons|woodball\ credit\ benefit\ for\ shoppers|woodball\ credit\ benefits\ for\ shoppers|woodball\ credit\ benefit\ for\ buyers|woodball\ credit\ benefits\ for\ buyers|woodball\ credit\ benefit\ for\ users|woodball\ credit\ benefits\ for\ users|woodball\ credit\ benefit\ studio|woodball\ credit\ benefits\ studio|woodball\ credit\ benefit\ gymnasium|woodball\ credit\ benefits\ gymnasium|woodball\ credit\ benefit\ courtyard|woodball\ credit\ benefits\ courtyard|woodball\ credit\ benefit\ garden|woodball\ credit\ benefits\ garden|woodball\ credit\ benefit\ rooftop|woodball\ credit\ benefits\ rooftop|woodball\ credit\ benefit\ clubhouse|woodball\ credit\ benefits\ clubhouse|woodball\ credit\ benefit\ lodge|woodball\ credit\ benefits\ lodge|woodball\ credit\ benefit\ resort|woodball\ credit\ benefits\ resort|woodball\ credit\ benefit\ \$5000|woodball\ credit\ benefits\ \$5000|woodball\ credit\ benefit\ worth\ \$5000|woodball\ credit\ benefits\ worth\ \$5000|woodball\ credit\ benefit\ up\ to\ \$5000|woodball\ credit\ benefits\ up\ to\ \$5000|woodball\ credit\ benefit\ \$925|woodball\ credit\ benefits\ \$925|woodball\ credit\ benefit\ \$975|woodball\ credit\ benefits\ \$975|woodball\ credit\ benefit\ per\ annum|woodball\ credit\ benefits\ per\ annum|woodball\ credit\ benefit\ each\ trimester|woodball\ credit\ benefits\ each\ trimester|woodball\ credit\ benefit\ per\ trimester|woodball\ credit\ benefits\ per\ trimester|woodball\ credit\ benefit\ every\ academic\ year|woodball\ credit\ benefits\ every\ academic\ year|woodball\ credit\ benefit\ each\ academic\ year|woodball\ credit\ benefits\ each\ academic\ year|claim\ woodball\ credit\ benefit|claim\ woodball\ credit\ benefits|redeem\ woodball\ credit\ benefit|redeem\ woodball\ credit\ benefits|unlock\ woodball\ credit\ benefit|unlock\ woodball\ credit\ benefits|access\ woodball\ credit\ benefit|access\ woodball\ credit\ benefits|explore\ woodball\ credit\ benefit|explore\ woodball\ credit\ benefits|discover\ woodball\ credit\ benefit|discover\ woodball\ credit\ benefits|woodball\ credit\ benefit\ \&\ bonuses|woodball\ credit\ benefits\ \&\ bonuses|woodball\ credit\ benefit\ \+\ bonuses|woodball\ credit\ benefits\ \+\ bonuses|woodball\ credit\ benefit\ \&\ offers|woodball\ credit\ benefits\ \&\ offers|woodball\ credit\ benefit\ \+\ offers|woodball\ credit\ benefits\ \+\ offers|woodball\ credit\ benefit\ \&\ deals|woodball\ credit\ benefits\ \&\ deals|woodball\ credit\ benefit\ \+\ deals|woodball\ credit\ benefits\ \+\ deals|《woodball\ credit\ benefit》|《woodball\ credit\ benefits》|「woodball\ credit\ benefit」|「woodball\ credit\ benefits」|【woodball\ credit\ benefit】|【woodball\ credit\ benefits】|woodball\ credit\ benefit%|woodball\ credit\ benefits%|amazing\ woodball\ credit\ benefit|amazing\ woodball\ credit\ benefits|amazing\ woodball\ credit\ benefit\ program|wonderful\ woodball\ credit\ benefit|wonderful\ woodball\ credit\ benefits|wonderful\ woodball\ credit\ benefit\ program|outstanding\ woodball\ credit\ benefit|outstanding\ woodball\ credit\ benefits|outstanding\ woodball\ credit\ benefit\ program|exceptional\ woodball\ credit\ benefit|exceptional\ woodball\ credit\ benefits|exceptional\ woodball\ credit\ benefit\ program|special\ woodball\ credit\ benefit|special\ woodball\ credit\ benefits|special\ woodball\ credit\ benefit\ program|unique\ woodball\ credit\ benefit|unique\ woodball\ credit\ benefits|unique\ woodball\ credit\ benefit\ program|\$200\ woodball\ credit\ benefit|\$200\ woodball\ credit\ benefits|\$500\ woodball\ credit\ benefit|\$500\ woodball\ credit\ benefits|woodball\ credit\ benefit\ up\ to\ \$500|woodball\ credit\ benefits\ up\ to\ \$500|woodball\ credit\ benefit\ on\ fridays|woodball\ credit\ benefits\ on\ fridays|woodball\ credit\ benefit\ on\ weekends|woodball\ credit\ benefits\ on\ weekends|woodball\ credit\ benefit\ every\ friday|woodball\ credit\ benefit\ each\ friday|woodball\ credit\ benefit\ for\ athletes|woodball\ credit\ benefits\ for\ athletes|woodball\ credit\ benefit\ for\ players|woodball\ credit\ benefits\ for\ players|woodball\ credit\ benefit\ for\ coaches|woodball\ credit\ benefits\ for\ coaches|woodball\ credit\ benefit\ for\ referees|woodball\ credit\ benefits\ for\ referees|woodball\ credit\ benefit\ for\ spectators|woodball\ credit\ benefits\ for\ spectators|woodball\ credit\ benefit\ for\ fans|woodball\ credit\ benefits\ for\ fans|woodball\ credit\ benefit\ for\ supporters|woodball\ credit\ benefits\ for\ supporters|woodball\ credit\ benefit\ field|woodball\ credit\ benefits\ field|woodball\ credit\ benefit\ court|woodball\ credit\ benefits\ court|woodball\ credit\ benefit\ pitch|woodball\ credit\ benefits\ pitch|woodball\ credit\ benefit\ rink|woodball\ credit\ benefits\ rink|woodball\ credit\ benefit\ pool|woodball\ credit\ benefits\ pool|woodball\ credit\ benefit\ track|woodball\ credit\ benefits\ track|woodball\ credit\ benefit\ trail|woodball\ credit\ benefits\ trail|woodball\ credit\ benefit\ beach|woodball\ credit\ benefits\ beach|woodball\ credit\ benefit\ \$5500|woodball\ credit\ benefits\ \$5500|woodball\ credit\ benefit\ worth\ \$5500|woodball\ credit\ benefits\ worth\ \$5500|woodball\ credit\ benefit\ up\ to\ \$5500|woodball\ credit\ benefits\ up\ to\ \$5500|woodball\ credit\ benefit\ \$1025|woodball\ credit\ benefits\ \$1025|woodball\ credit\ benefit\ \$1075|woodball\ credit\ benefits\ \$1075|woodball\ credit\ benefit\ each\ season|woodball\ credit\ benefits\ each\ season|woodball\ credit\ benefit\ per\ season|woodball\ credit\ benefits\ per\ season|woodball\ credit\ benefit\ every\ term|woodball\ credit\ benefits\ every\ term|woodball\ credit\ benefit\ each\ term|woodball\ credit\ benefits\ each\ term|woodball\ credit\ benefit\ per\ term|woodball\ credit\ benefits\ per\ term|join\ woodball\ credit\ benefit|join\ woodball\ credit\ benefits|try\ woodball\ credit\ benefit|try\ woodball\ credit\ benefits|book\ woodball\ credit\ benefit|book\ woodball\ credit\ benefits|reserve\ woodball\ credit\ benefit|reserve\ woodball\ credit\ benefits|schedule\ woodball\ credit\ benefit|schedule\ woodball\ credit\ benefits|attend\ woodball\ credit\ benefit|attend\ woodball\ credit\ benefits|woodball\ credit\ benefit\ \&\ prizes|woodball\ credit\ benefits\ \&\ prizes|woodball\ credit\ benefit\ \+\ prizes|woodball\ credit\ benefits\ \+\ prizes|woodball\ credit\ benefit\ \&\ gifts|woodball\ credit\ benefits\ \&\ gifts|woodball\ credit\ benefit\ \+\ gifts|woodball\ credit\ benefits\ \+\ gifts|woodball\ credit\ benefit\ \&\ treats|woodball\ credit\ benefits\ \&\ treats|woodball\ credit\ benefit\ \+\ treats|woodball\ credit\ benefits\ \+\ treats|〔woodball\ credit\ benefit〕|〔woodball\ credit\ benefits〕|『woodball\ credit\ benefit』|『woodball\ credit\ benefits』|woodball\ credit\ benefit_|woodball\ credit\ benefits_|woodball\ credit\ benefit>|woodball\ credit\ benefits>|our\ weekly\ woodball\ credit\ benefit|our\ weekly\ woodball\ credit\ benefits|our\ monthly\ woodball\ credit\ benefit|our\ monthly\ woodball\ credit\ benefits|woodball\ credit\ benefits\ of\ \$75|weekly\ woodball\ credit\ benefits\ package|woodball\ credit\ benefit\ for\ casual\ staff|woodball\ credit\ benefits\ for\ casual\ staff|woodball\ credit\ benefit\ for\ agency\ staff|woodball\ credit\ benefits\ for\ agency\ staff|woodball\ credit\ benefit\ for\ associates|woodball\ credit\ benefits\ for\ associates|woodball\ credit\ benefit\ for\ consultants|woodball\ credit\ benefits\ for\ consultants|woodball\ credit\ benefit\ for\ bar\ staff|woodball\ credit\ benefits\ for\ bar\ staff|woodball\ credit\ benefit\ for\ leadership|woodball\ credit\ benefits\ for\ leadership|woodball\ credit\ benefit\ for\ supervisors|woodball\ credit\ benefits\ for\ supervisors|woodball\ credit\ benefit\ of\ 200\ dollars|woodball\ credit\ benefits\ of\ 200\ dollars|woodball\ credit\ benefit\ for\ employees\ only|woodball\ credit\ benefits\ for\ employees\ only|woodball\ credit\ benefit\ up\ to\ \$50|woodball\ credit\ benefits\ up\ to\ \$50|woodball\ credit\ benefit\ \$50|woodball\ credit\ benefits\ \$50|woodball\ credit\ benefit\ \-\ free|woodball\ credit\ benefits\ \-\ free|woodball\ credit\ benefit\ starting\ now|woodball\ credit\ benefits\ starting\ now|unlimited\ woodball\ credit\ benefit|unlimited\ woodball\ credit\ benefits|unlimited\ woodball\ credit\ benefit\ program|full\ woodball\ credit\ benefit|full\ woodball\ credit\ benefits|full\ woodball\ credit\ benefit\ program|comprehensive\ woodball\ credit\ benefit|comprehensive\ woodball\ credit\ benefits|comprehensive\ woodball\ credit\ benefit\ program|onsite\ woodball\ credit\ benefit|onsite\ woodball\ credit\ benefits|onsite\ woodball\ credit\ benefit\ program|on\-site\ woodball\ credit\ benefit|on\-site\ woodball\ credit\ benefits|on\-site\ woodball\ credit\ benefit\ program|woodball\ credit\ benefit\ programme|woodball\ credit\ benefits\ programme|woodball\ credit\ benefit\ programmes|woodball\ credit\ benefit\ \(annual\)|woodball\ credit\ benefits\ \(annual\)|woodball\ credit\ benefit\ covered|woodball\ credit\ benefits\ covered|woodball\ credit\ benefit\ upon\ joining|woodball\ credit\ benefits\ upon\ joining|woodball\ credit\ benefit\ on\ joining|woodball\ credit\ benefit\ when\ you\ join|woodball\ credit\ benefit\ program:|woodball\ credit\ benefit\ program\?|woodball\ credit\ benefits\ program:|\*\*woodball\ credit\ benefit\ program\*\*|\*woodball\ credit\ benefit\ program\*|woodball\ credit\ benefit\ deals|woodball\ credit\ benefit\ offers|woodball\ credit\ benefits\ deals|woodball\ credit\ benefits\ offers|woodball\ credit\ benefit\ included\?|woodball\ credit\ benefits\ included\?|woodball\ credit\ benefit\ guaranteed|woodball\ credit\ benefits\ guaranteed|woodball\ credit\ benefit\ on\ us|woodball\ credit\ benefits\ on\ us|woodball\ credit\ benefit\ too|woodball\ credit\ benefits\ too|woodball\ credit\ benefit\ in\ pay|woodball\ credit\ benefits\ in\ pay|woodball\ credit\ benefit\ \(level\ 2\)|woodball\ credit\ benefits\ \(level\ 2\)|woodball\ credit\ benefit\ level\ 2|woodball\ credit\ benefits\ level\ 2|woodball\ credit\ benefit\ \(level\ 3\)|woodball\ credit\ benefit\ level\ 3|woodball\ credit\ benefit\ \(optional\)|woodball\ credit\ benefits\ \(optional\)|woodball\ credit\ benefit\ \(voluntary\)|woodball\ credit\ benefits\ \(voluntary\)|woodball\ credit\ benefit\ \(elective\)|woodball\ credit\ benefits\ \(elective\)|woodball\ credit\ benefit\ \(extra\)|woodball\ credit\ benefits\ \(extra\)|woodball\ credit\ benefit\ \(bonus\)|woodball\ credit\ benefits\ \(bonus\)|woodball\ credit\ benefit\ \(additional\)|woodball\ credit\ benefits\ \(additional\)|woodball\ credit\ benefit\ \(available\)|woodball\ credit\ benefits\ \(available\)|woodball\ credit\ benefit\ \(offered\)|woodball\ credit\ benefits\ \(offered\)|woodball\ credit\ benefit\ \(provided\)|woodball\ credit\ benefits\ \(provided\)|woodball\ credit\ benefit\ \(complimentary\)|woodball\ credit\ benefits\ \(complimentary\)|woodball\ credit\ benefit\ \(free\ of\ charge\)|woodball\ credit\ benefits\ \(free\ of\ charge\)|woodball\ credit\ benefit\ \(at\ no\ cost\)|woodball\ credit\ benefits\ \(at\ no\ cost\)|woodball\ credit\ benefit\ \(where\ applicable\)|woodball\ credit\ benefits\ \(where\ applicable\)|woodball\ credit\ benefit\ \(subject\ to\ availability\)|woodball\ credit\ benefits\ \(subject\ to\ availability\)|woodball\ credit\ benefit\ \(terms\ apply\)|woodball\ credit\ benefits\ \(terms\ apply\)|woodball\ credit\ benefit\ optional|woodball\ credit\ benefits\ optional|optional\ woodball\ credit\ benefit|optional\ woodball\ credit\ benefits|woodball\ credit\ optional\ benefit|woodball\ credit\ optional\ benefits|woodball\ credit\ benefit\ as\ an\ extra|woodball\ credit\ benefits\ as\ an\ extra|woodball\ credit\ benefit\ as\ a\ bonus|woodball\ credit\ benefits\ as\ a\ bonus|woodball\ credit\ benefit\ where\ applicable|woodball\ credit\ benefits\ where\ applicable|woodball\ credit\ benefit\ subject\ to\ availability|woodball\ credit\ benefits\ subject\ to\ availability|woodball\ credit\ benefit\ terms\ apply|woodball\ credit\ benefits\ terms\ apply|woodball\ credit\ benefit\ at\ no\ extra\ cost|woodball\ credit\ benefits\ at\ no\ extra\ cost|woodball\ credit\ benefit\ free\ of\ charge|woodball\ credit\ benefits\ free\ of\ charge|woodball\ credit\ benefit\ at\ no\ charge|woodball\ credit\ benefits\ at\ no\ charge|woodball\ credit\ benefit\ as\ part\ of\ compensation|woodball\ credit\ benefits\ as\ part\ of\ compensation|woodball\ credit\ benefit\ available\ now|woodball\ credit\ benefits\ available\ now|woodball\ credit\ benefit\ to\ employees|woodball\ credit\ benefits\ to\ employees|woodball\ credit\ benefit\ offering|woodball\ credit\ benefits\ offering|woodball\ credit\ benefit\ as\ well|woodball\ credit\ benefits\ as\ well|woodball\ credit\ benefit\ daily|woodball\ credit\ benefits\ daily|woodball\ credit\ benefit\ at\ work|woodball\ credit\ benefits\ at\ work|woodball\ credit\ benefit\ on\ site|woodball\ credit\ benefits\ on\ site|woodball\ credit\ benefit\ program\ at\ work|woodball\ credit\ benefit\ program\ on\ site|woodball\ credit\ benefit—included|woodball\ credit\ benefits—included|woodball\ credit\ benefit\ \&\ program|woodball\ credit\ benefits\ \&\ program|woodball\ credit\ benefit\ \(no\ cost\)|woodball\ credit\ benefits\ \(no\ cost\)|woodball\ credit\ benefit\ for\ the\ season|woodball\ credit\ benefits\ for\ the\ season|woodball\ credit\ benefit\ annual|woodball\ credit\ benefits\ annual|eligible\ for\ woodball\ credit\ benefit|eligible\ for\ woodball\ credit\ benefits|woodball\ credit\ benefit\ eligible|woodball\ credit\ benefits\ eligible|free\ woodball\ credit\ benefit\ \(optional\)|free\ woodball\ credit\ benefits\ \(optional\)|woodball\ credit\ benefit\ \(perk\)|woodball\ credit\ benefits\ \(perk\)|woodball\ credit\ benefit\ \(yearly\)|woodball\ credit\ benefits\ \(yearly\)|woodball\ credit\ benefit\ \(seasonal\)|woodball\ credit\ benefits\ \(seasonal\)|woodball\ credit\ benefit\ \(unlimited\)|woodball\ credit\ benefits\ \(unlimited\)|woodball\ credit\ benefit\ \(for\ all\)|woodball\ credit\ benefits\ \(for\ all\)|woodball\ credit\ benefit\ \(season\)|woodball\ credit\ benefits\ \(season\)|woodball\ credit\ benefit\ for\ cousin|woodball\ credit\ benefits\ for\ cousin|woodball\ credit\ benefit\ for\ son|woodball\ credit\ benefits\ for\ son|woodball\ credit\ benefit\ for\ daughter|woodball\ credit\ benefits\ for\ daughter|woodball\ credit\ benefit\ for\ brother|woodball\ credit\ benefits\ for\ brother|woodball\ credit\ benefit\ for\ sister|woodball\ credit\ benefits\ for\ sister|woodball\ credit\ benefit\ for\ husband|woodball\ credit\ benefits\ for\ husband|woodball\ credit\ benefit\ for\ wife|woodball\ credit\ benefits\ for\ wife|woodball\ credit\ benefit\ for\ niece|woodball\ credit\ benefits\ for\ niece|woodball\ credit\ benefit\ for\ nephew|woodball\ credit\ benefits\ for\ nephew|woodball\ credit\ benefit\ for\ uncle|woodball\ credit\ benefits\ for\ uncle|woodball\ credit\ benefit\ for\ aunt|woodball\ credit\ benefits\ for\ aunt|woodball\ credit\ benefit\ for\ grandchild|woodball\ credit\ benefits\ for\ grandchild|woodball\ credit\ benefit\ for\ sibling|woodball\ credit\ benefits\ for\ sibling|woodball\ credit\ benefit\ for\ parent|woodball\ credit\ benefits\ for\ parent|woodball\ credit\ benefit\ for\ mother|woodball\ credit\ benefits\ for\ mother|woodball\ credit\ benefit\ for\ father|woodball\ credit\ benefits\ for\ father|woodball\ credit\ benefit\ for\ child|woodball\ credit\ benefits\ for\ child|woodball\ credit\ benefit\ for\ spouse|woodball\ credit\ benefits\ for\ spouse|woodball\ credit\ benefit\ for\ partner|woodball\ credit\ benefits\ for\ partner|woodball\ credit\ benefit\ for\ dependent|woodball\ credit\ benefits\ for\ dependent|woodball\ credit\ benefit\ for\ retiree|woodball\ credit\ benefits\ for\ retiree|woodball\ credit\ benefit\ for\ veteran|woodball\ credit\ benefits\ for\ veteran|woodball\ credit\ benefit\ for\ senior|woodball\ credit\ benefits\ for\ senior|woodball\ credit\ benefit\ for\ grandparent|woodball\ credit\ benefits\ for\ grandparent|woodball\ credit\ benefit\ for\ toddler|woodball\ credit\ benefits\ for\ toddler|woodball\ credit\ benefit\ for\ infant|woodball\ credit\ benefits\ for\ infant|woodball\ credit\ benefit\ for\ baby|woodball\ credit\ benefits\ for\ baby|woodball\ credit\ benefit\ for\ teen|woodball\ credit\ benefits\ for\ teen|woodball\ credit\ benefit\ for\ teenager|woodball\ credit\ benefits\ for\ teenager|woodball\ credit\ benefit\ for\ adult|woodball\ credit\ benefits\ for\ adult|woodball\ credit\ benefit\ for\ woman|woodball\ credit\ benefits\ for\ woman|woodball\ credit\ benefit\ for\ man|woodball\ credit\ benefits\ for\ man|woodball\ credit\ benefit\ for\ girl|woodball\ credit\ benefits\ for\ girl|woodball\ credit\ benefit\ for\ boy|woodball\ credit\ benefits\ for\ boy|woodball\ credit\ benefit\ for\ your\ family|woodball\ credit\ benefits\ for\ your\ family|woodball\ credit\ benefit\ for\ family|woodball\ credit\ benefits\ for\ family|woodball\ credit\ benefit\ for\ your\ friends|woodball\ credit\ benefits\ for\ your\ friends|woodball\ credit\ benefit\ program\ included|woodball\ credit\ benefits\ program\ included|woodball\ credit\ benefit\ package\ included|woodball\ credit\ benefits\ package\ included|woodball\ credit\ benefit\ plan\ included|woodball\ credit\ benefits\ plan\ included|woodball\ credit\ benefit\ for\ coworkers|woodball\ credit\ benefits\ for\ coworkers|woodball\ credit\ benefit\ for\ co\-workers|woodball\ credit\ benefits\ for\ co\-workers|woodball\ credit\ benefit\ for\ coworker|woodball\ credit\ benefits\ for\ coworker|woodball\ credit\ benefit\ tomorrow|woodball\ credit\ benefits\ tomorrow|woodball\ credit\ benefit\ forever|woodball\ credit\ benefits\ forever|woodball\ credit\ benefit\ plus|woodball\ credit\ benefits\ plus|woodball\ credit\ benefit\ tonight|woodball\ credit\ benefits\ tonight|woodball\ credit\ benefit\ always|woodball\ credit\ benefits\ always|woodball\ credit\ benefit\ gym|woodball\ credit\ benefits\ gym|woodball\ credit\ benefit\ \(gym\)|woodball\ credit\ benefits\ \(gym\)|woodball\ credit\ benefit\ for\ friend|woodball\ credit\ benefits\ for\ friend|woodball\ credit\ benefit\ for\ friends|woodball\ credit\ benefits\ for\ friends|woodball\ credit\ benefit\ for\ grandma|woodball\ credit\ benefits\ for\ grandma|woodball\ credit\ benefit\ for\ grandpa|woodball\ credit\ benefits\ for\ grandpa|woodball\ credit\ benefit\ for\ roommate|woodball\ credit\ benefits\ for\ roommate|woodball\ credit\ benefit\ for\ boyfriend|woodball\ credit\ benefits\ for\ boyfriend|woodball\ credit\ benefit\ for\ girlfriend|woodball\ credit\ benefits\ for\ girlfriend|woodball\ credit\ benefit\ of\ \$650|woodball\ credit\ benefits\ of\ \$650|woodball\ credit\ benefit\ worth\ \$650|woodball\ credit\ benefits\ worth\ \$650|woodball\ credit\ benefit\ up\ to\ \$650|woodball\ credit\ benefits\ up\ to\ \$650|woodball\ credit\ benefit\ \$650|woodball\ credit\ benefits\ \$650|woodball\ credit\ benefit\ of\ \$750|woodball\ credit\ benefits\ of\ \$750|woodball\ credit\ benefit\ worth\ \$750|woodball\ credit\ benefits\ worth\ \$750|woodball\ credit\ benefit\ up\ to\ \$750|woodball\ credit\ benefits\ up\ to\ \$750|woodball\ credit\ benefit\ \$750|woodball\ credit\ benefits\ \$750|woodball\ credit\ benefit\ of\ \$850|woodball\ credit\ benefits\ of\ \$850|woodball\ credit\ benefit\ worth\ \$850|woodball\ credit\ benefits\ worth\ \$850|woodball\ credit\ benefit\ up\ to\ \$850|woodball\ credit\ benefits\ up\ to\ \$850|woodball\ credit\ benefit\ \$850|woodball\ credit\ benefits\ \$850|woodball\ credit\ benefit\ \(pool\)|woodball\ credit\ benefits\ \(pool\)|woodball\ credit\ benefit\ \(court\)|woodball\ credit\ benefits\ \(court\)|woodball\ credit\ benefit\ \(field\)|woodball\ credit\ benefits\ \(field\)|woodball\ credit\ benefit\ \(track\)|woodball\ credit\ benefits\ \(track\)|woodball\ credit\ benefit\ \(rink\)|woodball\ credit\ benefits\ \(rink\)|woodball\ credit\ benefit\ \(studio\)|woodball\ credit\ benefits\ \(studio\)|woodball\ credit\ benefit"|woodball\ credit\ benefits"|woodball\ credit\ benefit'|woodball\ credit\ benefits'|woodball\ credit\ benefit\]|woodball\ credit\ benefits\]|woodball\ credit\ benefit\}|woodball\ credit\ benefits\}|woodball\ credit\ benefit”|woodball\ credit\ benefits”|woodball\ credit\ benefit’|woodball\ credit\ benefits’|woodball\ credit\ benefit»|woodball\ credit\ benefits»)[.!)]?$/.test(x));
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
