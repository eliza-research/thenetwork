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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ program|paddleboarding\ pass\ provided\ benefit|paddleboarding\ pass\ allowance\ benefit|paddleboarding\ pass\ stipend\ benefit|paddleboarding\ pass\ coverage\ benefit|paddleboarding\ pass\ perk\ benefit\ program|paddleboarding\ pass\ benefit\ provided|employee\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ included|paddleboarding\ pass\ benefit\ package|includes\ paddleboarding\ pass\ benefit|free\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\-program|paddleboarding\-pass\ benefit\-program|paddleboarding\ pass\ benefit\ plan|paddleboarding\ pass\ benefit\ offered|paddleboarding\ pass\ benefits\ program|paddleboarding\ pass\-benefit|paddleboarding\-pass\ benefit|paddleboarding\-pass\-benefit|paddleboarding\ pass\-benefit\ program|paddleboarding\ pass\ benefits\ package|employee\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefits\ included|paddleboarding\-pass\ benefits|paddleboarding\ pass\ benefits\ plan|paddleboarding\ pass\ benefits\ offered|includes\ paddleboarding\ pass\ benefits|free\ paddleboarding\ pass\ benefits|a\ paddleboarding\ pass\ benefit|the\ paddleboarding\ pass\ benefit|\(paddleboarding\ pass\ benefit\)|paddleboarding\ pass\ benefit\?|paddleboarding\ pass\ benefit:|paddleboarding–pass\ benefit|a\ paddleboarding\ pass\ benefits|the\ paddleboarding\ pass\ benefits|free\ paddleboarding\ pass\ benefit\ program|paddleboarding\ pass\ benefit\ available|paddleboarding\ pass\ benefits\ available|our\ paddleboarding\ pass\ benefit|with\ paddleboarding\ pass\ benefit|paddleboarding\ pass–benefit|paddleboarding\ pass\ benefit\ for\ staff|paddleboarding\ pass\ benefits\ for\ staff|paddleboarding—pass\ benefit|paddleboarding\ pass—benefit|paddleboarding—pass\ benefits|paddleboarding\ pass—benefits|paddleboarding–pass\ benefits|paddleboarding\ pass–benefits|paddleboarding\ pass\-benefits|paddleboarding\-pass\-benefits|paddleboarding\ pass\-benefits\ program|paddleboarding\-pass\ benefits\ program|paddleboarding\ pass\ benefit\ for\ all\ employees|paddleboarding\ pass\ benefits\ for\ all\ employees|paddleboarding\-pass\ benefit\ program|paddleboarding\-pass\ benefit\ plan|paddleboarding\-pass\ benefits\ plan|paddleboarding\ pass\ benefit\ programs|paddleboarding\ pass\ benefits\ programs|paddleboarding\ pass\ benefits\-program|paddleboarding–pass\ benefit\ program|paddleboarding—pass\ benefit\ program|a\ paddleboarding\ pass\ benefit\ program|the\ paddleboarding\ pass\ benefit\ program|a\ paddleboarding\ pass\ benefits\ program|paddleboarding–pass–benefit|paddleboarding–pass–benefits|paddleboarding—pass—benefit|paddleboarding\ pass\ benefit\ for\ team|paddleboarding\ pass\ benefits\ for\ team|paddleboarding\ pass\ benefit\ for\ the\ team|including\ paddleboarding\ pass\ benefit|including\ paddleboarding\ pass\ benefits|includes\ a\ paddleboarding\ pass\ benefit|includes\ the\ paddleboarding\ pass\ benefit|including\ a\ paddleboarding\ pass\ benefit|your\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ packages|paddleboarding\ pass\ benefit\ plans|paddleboarding\ pass\ benefits\ packages|paddleboarding\ pass\ benefits\ plans|paddleboarding\ pass\ benefit\ for\ everyone|paddleboarding\ pass\ benefit\ for\ members|paddleboarding\ pass\ benefit\ for\ workers|paddleboarding—pass—benefits|paddleboarding\ pass\ benefits\ for\ workers|paddleboarding\ pass\ benefit\ program\ for\ employees|paddleboarding\ pass\ benefits\ program\ for\ employees|paddleboarding\ pass\ benefit\ plan\ for\ staff|paddleboarding\ pass\ benefits\ plan\ for\ staff|paddleboarding\ pass\ benefit\ program\ for\ staff|paddleboarding\ pass\ benefit\ plan\ for\ employees|paddleboarding\ pass\ benefits\ program\ for\ staff|paddleboarding\ pass\ benefits\ plan\ for\ employees|paddleboarding\ pass\ benefit\ for\ our\ staff|paddleboarding\ pass\ benefits\ for\ our\ staff|paddleboarding\ pass\ benefit\ for\ our\ team|paddleboarding\ pass\ benefits\ for\ our\ team|paddleboarding\ pass\ benefit\ for\ our\ employees|employee\ paddleboarding\ pass\ benefit\ program|employee\ paddleboarding\ pass\ benefits\ program|employee\ paddleboarding\ pass\ benefit\ plan|employees\ paddleboarding\ pass\ benefit\ program|staff\ paddleboarding\ pass\ benefit\ program|monthly\ paddleboarding\ pass\ benefit|monthly\ paddleboarding\ pass\ benefits|monthly\ paddleboarding\ pass\ benefit\ program|monthly\ paddleboarding\ pass\ benefits\ program|monthly\ paddleboarding\ pass\ benefit\ plan|monthly\ paddleboarding\ pass\ benefits\ plan|free\ paddleboarding\ pass\ benefit\ plan|free\ paddleboarding\ pass\ benefits\ plan|free\ paddleboarding\ pass\ benefits\ program|paddleboarding\ pass\ benefit\ plan\ provided|paddleboarding\ pass\ benefits\ plan\ provided|paddleboarding\ pass\ benefit\ program\ provided|paddleboarding\ pass\ benefit\ package\ provided|our\ paddleboarding\ pass\ benefits|paddleboarding\-pass\ benefit\ for\ staff|paddleboarding\-pass\ benefits\ for\ staff|paddleboarding\-pass\ benefit\ for\ employees|paddleboarding\-pass\ benefit\ for\ team|paddleboarding\-pass\ benefit\ for\ all\ employees|paddleboarding\-pass\ benefit\ for\ all\ staff|paddleboarding\ pass\ benefit\ for\ contractors|paddleboarding\ pass\ benefits\ for\ contractors|paddleboarding\ pass\ benefit\ scheme|paddleboarding\ pass\ benefits\ scheme|a\ paddleboarding\-pass\-benefit|a\ paddleboarding\-pass\ benefit|a\ paddleboarding\ pass\-benefit|the\ paddleboarding\-pass\-benefit|the\ paddleboarding\-pass\ benefits|the\ paddleboarding\ pass\-benefits|the\ paddleboarding\-pass\-benefits|paddleboarding\-pass\ benefits\ programs|paddleboarding\-pass\-benefits\ programs|paddleboarding\ pass\-benefits\ programs|annual\ paddleboarding\ pass\ benefit|annual\ paddleboarding\ pass\ benefits|annual\ paddleboarding\ pass\ benefit\ program|annual\ paddleboarding\ pass\ benefit\ plan|paddleboarding\ pass\ benefit\ for\ interns|paddleboarding\ pass\ benefits\ for\ interns|paddleboarding\ pass\ benefit\ program\ for\ interns|generous\ paddleboarding\ pass\ benefit|generous\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ for\ you|paddleboarding\ pass\ benefits\ for\ you|with\ a\ paddleboarding\ pass\ benefit|with\ a\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ program\ for\ team|paddleboarding\ pass\ benefits\ program\ for\ team|paddleboarding\ pass\ benefit\ plan\ for\ team|paddleboarding\ pass\ benefits\ plan\ for\ team|paddleboarding\ pass\ benefit\ program\ for\ the\ team|paddleboarding\ pass\ benefit\ plan\ for\ the\ team|paddleboarding\ pass\ benefit\ program\ for\ our\ team|paddleboarding\ pass\ benefit\ plan\ for\ our\ team|paddleboarding\ pass\ benefit\ package\ for\ team|paddleboarding\ pass\ benefits\ package\ for\ team|paddleboarding\ pass\ benefit\ programs\ for\ team|paddleboarding\ pass\ benefit\ plans\ for\ team|paddleboarding\ pass\ benefit\ for\ new\ hires|paddleboarding\ pass\ benefits\ for\ new\ hires|paddleboarding\ pass\ benefit\ program\ for\ new\ hires|quarterly\ paddleboarding\ pass\ benefit|quarterly\ paddleboarding\ pass\ benefits|quarterly\ paddleboarding\ pass\ benefit\ program|quarterly\ paddleboarding\ pass\ benefit\ plan|paddleboarding\ passs\ benefit|paddleboarding\ passs\ benefits|paddleboarding\ pass\ benefit\ monthly|paddleboarding\ pass\ benefits\ monthly|wellness\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\.\.\.|paddleboarding\ pass\ benefit\ program\ for\ all\ employees|paddleboarding\ pass\ benefit\ plan\ for\ all\ staff|paddleboarding\ pass\ benefit\ package\ for\ employees|paddleboarding\ pass\ benefit\ program\ for\ contractors|paddleboarding\ pass\ benefit\ scheme\ for\ employees|paddleboarding\ pass\ benefit\ for\ all\ team\ members|paddleboarding\ pass\ benefit\ available\ for\ employees|paddleboarding\ pass\ benefit\ included\ for\ staff|paddleboarding\ pass\ benefit\ stipend|paddleboarding\ pass\ benefit\ of\ \$100|paddleboarding\ pass\ benefits\ program\ for\ all\ employees|paddleboarding\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ paddleboarding\ pass\ benefit|monthly\ free\ paddleboarding\ pass\ benefit|free\ weekly\ paddleboarding\ pass\ benefit|free\ annual\ paddleboarding\ pass\ benefit|weekly\ paddleboarding\ pass\ benefit|weekly\ paddleboarding\ pass\ benefits|daily\ paddleboarding\ pass\ benefit|daily\ paddleboarding\ pass\ benefits|generous\ paddleboarding\ pass\ benefit\ program|generous\ paddleboarding\ pass\ benefits\ program|generous\ paddleboarding\ pass\ benefit\ plan|generous\ paddleboarding\ pass\ benefit\ package|monthly\ paddleboarding\ pass\ benefit\ package|monthly\ paddleboarding\ pass\ benefits\ package|annual\ paddleboarding\ pass\ benefit\ package|quarterly\ paddleboarding\ pass\ benefit\ package|weekly\ paddleboarding\ pass\ benefit\ package|monthly\ paddleboarding\ pass\ stipend\ benefit|paddleboarding\ pass\ benefit\ entitlement|paddleboarding\ pass\ benefits\ entitlement|paddleboarding\ pass\ benefit\ offer|paddleboarding\ pass\ benefits\ offer|paddleboarding\ pass\ benefit\ perk|paddleboarding\ pass\ benefits\ perk|paddleboarding\ pass\ benefit\ available\ for\ staff|paddleboarding\ pass\ benefit\ \(included\)|paddleboarding\ pass\ benefits\ \(included\)|free\ paddleboarding\ pass\ benefit\ for\ staff|free\ paddleboarding\ pass\ benefits\ for\ staff|free\ paddleboarding\ pass\ benefit\ for\ employees|free\ paddleboarding\ pass\ benefits\ for\ employees|free\ paddleboarding\ pass\ benefit\ for\ team|free\ paddleboarding\ pass\ benefit\ for\ all\ staff|free\ paddleboarding\ pass\ benefit\ for\ our\ staff|free\ paddleboarding\ pass\ benefit\ for\ our\ team|our\ paddleboarding\ pass\ benefit\ program|our\ paddleboarding\ pass\ benefits\ program|our\ paddleboarding\ pass\ benefit\ plan|our\ paddleboarding\ pass\ benefits\ plan|our\ paddleboarding\ pass\ benefit\ package|our\ paddleboarding\ pass\ benefits\ package|your\ paddleboarding\ pass\ benefit\ program|your\ paddleboarding\ pass\ benefit\ plan|paddleboarding\ pass\ benefit\ for\ remote\ staff|paddleboarding\ pass\ benefits\ for\ remote\ staff|paddleboarding\ pass\ benefit\ for\ remote\ employees|paddleboarding\ pass\ benefits\ for\ remote\ employees|paddleboarding\ pass\ benefit\ for\ remote\ team|paddleboarding\ pass\ benefit\ for\ remote\ workers|paddleboarding\ pass\ benefit\ for\ remote\ team\ members|remote\ paddleboarding\ pass\ benefit|remote\ paddleboarding\ pass\ benefits|remote\ paddleboarding\ pass\ benefit\ program|paddleboarding\ pass\ benefit\ for\ hybrid\ staff|paddleboarding\ pass\ benefit\ for\ hybrid\ employees|hybrid\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ for\ on\-site\ staff|staff\ paddleboarding\ pass\ benefit|staff\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ schemes|paddleboarding\ pass\ benefits\ schemes|paddleboarding\ pass\ benefit\ of\ \$50|paddleboarding\ pass\ benefits\ of\ \$50|paddleboarding\ pass\ benefit\ of\ \$25|paddleboarding\ pass\ benefit\ of\ \$200|monthly\ free\ paddleboarding\ pass\ benefits|free\ monthly\ paddleboarding\ pass\ benefit\ program|with\ paddleboarding\ pass\ benefits|with\ the\ paddleboarding\ pass\ benefit|with\ the\ paddleboarding\ pass\ benefits|our\ paddleboarding\ pass\ benefit\ for\ staff|our\ paddleboarding\ pass\ benefits\ for\ staff|our\ paddleboarding\ pass\ benefit\ for\ employees|our\ paddleboarding\ pass\ benefit\ for\ team|your\ paddleboarding\ pass\ benefit\ for\ staff|paddleboarding\ pass\ benefits\ provided|paddleboarding\ pass\ benefit\ provided\ for\ staff|weekly\ paddleboarding\ pass\ benefit\ program|weekly\ paddleboarding\ pass\ benefits\ program|weekly\ paddleboarding\ pass\ benefit\ plan|daily\ paddleboarding\ pass\ benefit\ program|paddleboarding\ pass\ benefit\ for\ part\-timers|paddleboarding\ pass\ benefits\ for\ part\-timers|paddleboarding\ pass\ benefit\ for\ part\-time\ staff|paddleboarding\ pass\ benefit\ for\ full\-time\ staff|complimentary\ paddleboarding\ pass\ benefit|complimentary\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ for\ vendors|paddleboarding\ pass\ benefits\ for\ vendors|paddleboarding\ pass\ benefit\ onsite|paddleboarding\ pass\ benefits\ onsite|paddleboarding\ pass\ benefit\ on\-site|paddleboarding\ pass\ benefit\ for\ seasonal\ staff|paddleboarding\ pass\ benefits\ for\ seasonal\ staff|paddleboarding\ pass\ benefit\ for\ temporary\ staff|paddleboarding\ pass\ benefits\ for\ temporary\ staff|paddleboarding\ pass\ benefit\ for\ contract\ staff|paddleboarding\ pass\ benefits\ for\ contract\ staff|paddleboarding\ pass\ benefits\ for\ on\-site\ staff|paddleboarding\ pass\ benefits\ for\ on\-site\ employees|paddleboarding\ pass\ benefits\ for\ hybrid\ staff|paddleboarding\ pass\ benefits\ for\ hybrid\ employees|paddleboarding\ pass\ benefit\ for\ hybrid\ team|paddleboarding\ pass\ benefits\ for\ hybrid\ team|paddleboarding\ pass\ benefits\ for\ remote\ workers|paddleboarding\ pass\ benefit\ for\ on\-site\ team|paddleboarding\ pass\ benefits\ for\ on\-site\ team|paddleboarding\ pass\ benefit\ for\ on\-site\ workers|paddleboarding\ pass\ benefits\ for\ on\-site\ workers|paddleboarding\ pass\ benefit\ included\ for\ everyone|paddleboarding\ pass\ benefits\ included\ for\ everyone|paddleboarding\ pass\ benefit\ \(free\)|paddleboarding\ pass\ benefits\ \(free\)|paddleboarding\ pass\ benefit\ for\ seasonal\ employees|paddleboarding\ pass\ benefit\ for\ temporary\ employees|seasonal\ paddleboarding\ pass\ benefit|temporary\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ for\ seasonal\ workers|paddleboarding\ pass\ benefits\ for\ seasonal\ workers|paddleboarding\ pass\ benefit\ for\ contract\ workers|paddleboarding\ pass\ benefits\ for\ contract\ workers|paddleboarding\ pass\ benefit\ for\ hybrid\ workers|paddleboarding\ pass\ benefits\ for\ hybrid\ workers|paddleboarding\ pass\ benefit\ for\ all\ workers|paddleboarding\ pass\ benefits\ for\ all\ workers|paddleboarding\ pass\ benefit\ options|paddleboarding\ pass\ benefits\ options|paddleboarding\ pass\ benefit\ option|paddleboarding\ pass\ benefit\ for\ volunteers|paddleboarding\ pass\ benefits\ for\ volunteers|paddleboarding\ pass\ benefits\?|paddleboarding\ pass\ benefits:|paddleboarding\ pass\ benefits\.|paddleboarding\ pass\ benefits!|paddleboarding\ pass\ benefits\)|paddleboarding\ pass\ benefit\ included\ for\ all|employees\ paddleboarding\ pass\ benefit|employees\ paddleboarding\ pass\ benefits|a\ paddleboarding\ pass\ benefit\ for\ employees|a\ paddleboarding\ pass\ benefit\ for\ staff|the\ paddleboarding\ pass\ benefit\ for\ employees|the\ paddleboarding\ pass\ benefit\ for\ staff|paddleboarding\ pass\ benefit\ for\ the\ whole\ team|paddleboarding\ pass\ benefits\ for\ the\ whole\ team|paddleboarding\ pass\ benefit\ for\ everybody|paddleboarding\ pass\ benefits\ for\ everybody|paid\ paddleboarding\ pass\ benefit|paid\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ reimbursement|paddleboarding\ pass\ benefits\ reimbursement|paddleboarding\ pass\ benefit\ for\ new\ staff|paddleboarding\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ paddleboarding\ pass\ benefit|includes\ generous\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ for\ new\ employees|paddleboarding\ pass\ benefits\ for\ new\ employees|paddleboarding\ pass\ benefit\ for\ all|paddleboarding\ pass\ benefits\ for\ all|paddleboarding\ pass\ benefit\ for\ the\ staff|paddleboarding\ pass\ benefits\ for\ the\ staff|paddleboarding\ pass\ benefit\ for\ the\ employees|paddleboarding\ pass\ benefits\ for\ the\ employees|paddleboarding\ pass\ benefit\ for\ people|paddleboarding\ pass\ benefits\ for\ people|paddleboarding\ pass\ benefit\ for\ the\ office|paddleboarding\ pass\ benefits\ for\ the\ office|offers\ paddleboarding\ pass\ benefit|offers\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ at\ no\ cost|paddleboarding\ pass\ benefits\ at\ no\ cost|paddleboarding\ pass\ benefit\ annually|paddleboarding\ pass\ benefits\ annually|paddleboarding\ pass\ benefit\ yearly|paddleboarding\ pass\ benefits\ yearly|paddleboarding\ pass\ benefit\ for\ staff\ members|paddleboarding\ pass\ benefits\ for\ staff\ members|paddleboarding\ pass\ benefit\ of\ \$75|paddleboarding\ pass\ benefit\ of\ \$150|paddleboarding\ pass\ benefit\ of\ \$1000|yearly\ paddleboarding\ pass\ benefit|yearly\ paddleboarding\ pass\ benefits|we\ offer\ a\ paddleboarding\ pass\ benefit|we\ offer\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ applies|paddleboarding\ pass\ benefits\ apply|paddleboarding\ pass\ benefit\ eligibility|paddleboarding\ pass\ benefits\ eligibility|paddleboarding\ pass\ benefit\ for\ freelancers|paddleboarding\ pass\ benefits\ for\ freelancers|paddleboarding\ pass\ benefit\ for\ gig\ workers|paddleboarding\ pass\ benefit\ for\ shift\ workers|paddleboarding\ pass\ benefit\ for\ night\ staff|paddleboarding\ pass\ benefit\ for\ weekend\ staff|paddleboarding\ pass\ benefit\ for\ hourly\ staff|paddleboarding\ pass\ benefit\ for\ managers|paddleboarding\ pass\ benefit\ for\ directors|paddleboarding\ pass\ benefit\ for\ drivers|paddleboarding\ pass\ benefit\ for\ nurses|paddleboarding\ pass\ benefit\ for\ trainees|paddleboarding\ pass\ benefit\ for\ part\-time\ workers|paddleboarding\ pass\ benefits\ for\ part\-time\ workers|paddleboarding\ pass\ benefit\ for\ full\-time\ workers|paddleboarding\ pass\ benefits\ for\ full\-time\ workers|paddleboarding\ pass\ benefit\ for\ our\ contractors|paddleboarding\ pass\ benefits\ for\ our\ contractors|paddleboarding\ pass\ benefit\ of\ \$250|paddleboarding\ pass\ benefit\ of\ \$300|paddleboarding\ pass\ benefit\ worth\ \$100|paddleboarding\ pass\ benefit\ worth\ \$500|paddleboarding\ pass\ benefit\ up\ to\ \$100|paddleboarding\ pass\ benefits\ up\ to\ \$100|paddleboarding\ pass\ benefit\ \(monthly\)|paddleboarding\ pass\ benefits\ \(monthly\)|paddleboarding\ pass\ benefit\ \(remote\)|paddleboarding\ pass\ benefit\ \(for\ employees\)|paddleboarding\ pass\ benefits\ for\ everyone|paddleboarding\ pass\ benefit\ subsidy|paddleboarding\ pass\ benefit\ discount|paddleboarding\ pass\ benefit\ voucher|subsidized\ paddleboarding\ pass\ benefit|subsidized\ paddleboarding\ pass\ benefits|company\ paddleboarding\ pass\ benefit|company\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ –\ program|paddleboarding\ pass\ benefit\ –\ included|paddleboarding\ pass\ benefit!!|paddleboarding\ pass\ benefits!!|paddleboarding\ pass\ benefit!\?|paddleboarding\ pass\ benefit\ for\ students|paddleboarding\ pass\ benefits\ for\ students|paddleboarding\ pass\ benefit\ for\ learners|paddleboarding\ pass\ benefits\ for\ learners|paddleboarding\ pass\ benefit\ for\ pupils|paddleboarding\ pass\ benefit\ for\ teachers|paddleboarding\ pass\ benefit\ for\ parents|paddleboarding\ pass\ benefit\ for\ graduates|paddleboarding\ pass\ benefit\ for\ alumni|paddleboarding\ pass\ benefit\ for\ a\ student|student\ paddleboarding\ pass\ benefit|student\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ credit|paddleboarding\ pass\ benefits\ credit|paddleboarding\ pass\ benefit\ credits|paddleboarding\ pass\ benefit\ worth\ \$250|paddleboarding\ pass\ benefits\ worth\ \$250|paddleboarding\ pass\ benefit\ worth\ \$50|paddleboarding\ pass\ benefit\ worth\ \$200|paddleboarding\ pass\ benefit\ worth\ \$75|paddleboarding\ pass\ benefit\ worth\ \$150|paddleboarding\ pass\ benefit\ of\ \$500|paddleboarding\ pass\ benefits\ of\ \$500|paddleboarding\ pass\ benefit\ up\ to\ \$250|paddleboarding\ pass\ benefits\ up\ to\ \$250|paddleboarding\ pass\ benefit\ allowance|paddleboarding\ pass\ benefits\ allowance|paddleboarding\ pass\ benefit\ cashback|paddleboarding\ pass\ benefit\ rebate|paddleboarding\ pass\ benefit\ refund|paddleboarding\ pass\ benefit\-programs|paddleboarding\ pass\ benefits\-programs|paddleboarding\ pass\ benefit\-plans|paddleboarding\ pass\ benefit\-packages|paddleboarding\ pass\ benefit–program|paddleboarding\ pass\ benefit–programs|paddleboarding\ pass\ benefit–plan|paddleboarding\ pass\ benefit–plans|paddleboarding\ pass\ benefit–package|paddleboarding\ pass\ benefit–packages|paddleboarding\ pass\ benefits–program|paddleboarding\ pass\ benefits–programs|paddleboarding\ pass\ benefit—program|paddleboarding\ pass\ benefit—programs|paddleboarding\ pass\ benefit—plan|paddleboarding\ pass\ benefit—package|paddleboarding\ pass\ benefit\ \(staff\)|paddleboarding\ pass\ benefits\ \(staff\)|paddleboarding\ pass\ benefit\ \(employees\)|paddleboarding\ pass\ benefit\ \(team\)|paddleboarding\ pass\ benefit\ \(all\ staff\)|paddleboarding\ pass\ benefit\ \(everyone\)|paddleboarding\ pass\ benefit\ \(for\ staff\)|no\ paddleboarding\ pass\ benefit|no\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ policy|paddleboarding\ pass\ benefits\ policy|paddleboarding\ pass\ benefit\ policies|paddleboarding\ pass\ benefit\ for\ colleagues|paddleboarding\ pass\ benefits\ for\ colleagues|paddleboarding\ pass\ benefit\ for\ teammates|paddleboarding\ pass\ benefits\ for\ teammates|paddleboarding\ pass\ benefit\ for\ personnel|paddleboarding\ pass\ benefits\ for\ personnel|paddleboarding\ pass\ benefits–plan|paddleboarding\ pass\ benefits–plans|paddleboarding\ pass\ benefits–package|paddleboarding\ pass\ benefits–packages|paddleboarding\ pass\ benefits—program|paddleboarding\ pass\ benefits—programs|paddleboarding\ pass\ benefits—plan|paddleboarding\ pass\ benefits—plans|paddleboarding\ pass\ benefits—package|paddleboarding\ pass\ benefits—packages|paddleboarding\ pass\ benefit—plans|paddleboarding\ pass\ benefit—packages|paddleboarding\ pass\ benefit\-perk|paddleboarding\ pass\ benefit\-perks|paddleboarding\ pass\ benefits\-perk|paddleboarding\ pass\ benefit\-scheme|paddleboarding\ pass\ benefit\-schemes|paddleboarding\ pass\ benefit\-option|paddleboarding\ pass\ benefit\-options|paddleboarding\ pass\ benefit\-policy|paddleboarding\ pass\ benefit\-policies|paddleboarding\ pass\ benefit\-entitlement|paddleboarding\ pass\ benefit\-reimbursement|paddleboarding\ pass\ benefit\-stipend|paddleboarding\ pass\ benefit\-allowance|a\ paddleboarding\ pass\ benefit\ plan|a\ paddleboarding\ pass\ benefit\ plans|a\ paddleboarding\ pass\ benefit\ package|a\ paddleboarding\ pass\ benefit\ packages|a\ paddleboarding\ pass\ benefits\ plan|a\ paddleboarding\ pass\ benefits\ package|a\ paddleboarding\ pass\ benefit\ perk|a\ paddleboarding\ pass\ benefit\ scheme|a\ paddleboarding\ pass\ benefit\ policy|the\ paddleboarding\ pass\ benefit\ plan|the\ paddleboarding\ pass\ benefit\ package|the\ paddleboarding\ pass\ benefits\ plan|the\ paddleboarding\ pass\ benefits\ package|the\ paddleboarding\ pass\ benefit\ perk|the\ paddleboarding\ pass\ benefit\ scheme|paddleboarding\ pass\ benefit\ today|paddleboarding\ pass\ benefits\ today|paddleboarding\ pass\ benefit\ now|paddleboarding\ pass\ benefits\ now|paddleboarding\ pass\ benefit\ plan\ today|paddleboarding\ pass\ benefit\ program\ today|paddleboarding\ pass\ benefit\ of\ \$400|paddleboarding\ pass\ benefits\ of\ \$400|paddleboarding\ pass\ benefit\ worth\ \$400|paddleboarding\ pass\ benefits\ worth\ \$400|paddleboarding\ pass\ benefit\ up\ to\ \$400|paddleboarding\ pass\ benefits\ up\ to\ \$400|paddleboarding\ pass\ benefit\ of\ \$600|paddleboarding\ pass\ benefits\ of\ \$600|paddleboarding\ pass\ benefit\ worth\ \$600|paddleboarding\ pass\ benefits\ worth\ \$600|paddleboarding\ pass\ benefit\ up\ to\ \$600|paddleboarding\ pass\ benefits\ up\ to\ \$600|paddleboarding\ pass\ benefit\ of\ \$800|paddleboarding\ pass\ benefits\ of\ \$800|paddleboarding\ pass\ benefit\ worth\ \$800|paddleboarding\ pass\ benefits\ worth\ \$800|paddleboarding\ pass\ benefit\ up\ to\ \$800|paddleboarding\ pass\ benefits\ up\ to\ \$800|paddleboarding\ pass\ benefit\ for\ dads|paddleboarding\ pass\ benefits\ for\ dads|paddleboarding\ pass\ benefit\ for\ fathers|paddleboarding\ pass\ benefits\ for\ fathers|paddleboarding\ pass\ benefits\ for\ parents|paddleboarding\ pass\ benefit\ for\ crew|paddleboarding\ pass\ benefits\ for\ crew|paddleboarding\ pass\ benefit\ for\ aides|paddleboarding\ pass\ benefits\ for\ aides|paddleboarding\ pass\ benefit\ for\ temps|paddleboarding\ pass\ benefits\ for\ temps|paddleboarding\ pass\ benefit\ for\ helpers|paddleboarding\ pass\ benefits\ for\ helpers|paddleboarding\ pass\ benefit\ for\ apprentices|paddleboarding\ pass\ benefits\ for\ apprentices|paddleboarding\ pass\ benefit\ for\ applicants|paddleboarding\ pass\ benefits\ for\ applicants|paddleboarding\ pass\ benefit\ for\ candidates|paddleboarding\ pass\ benefits\ for\ candidates|paddleboarding\ pass\ benefit\ for\ executives|paddleboarding\ pass\ benefits\ for\ executives|paddleboarding\ pass\ benefit\ bonus|paddleboarding\ pass\ benefits\ bonus|paddleboarding\ pass\ benefit\ grant|paddleboarding\ pass\ benefits\ grant|paddleboarding\ pass\ benefit\ points|paddleboarding\ pass\ benefits\ points|paddleboarding\ pass\ benefit\ reward|paddleboarding\ pass\ benefits\ reward|paddleboarding\ pass\ benefit\ coverage|paddleboarding\ pass\ benefits\ coverage|paddleboarding\ pass\ benefit\ fund|paddleboarding\ pass\ benefits\ fund|paddleboarding\ pass\ benefit\ support|paddleboarding\ pass\ benefits\ support|additional\ paddleboarding\ pass\ benefit|additional\ paddleboarding\ pass\ benefits|extra\ paddleboarding\ pass\ benefit|extra\ paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit\ \$400|paddleboarding\ pass\ benefits\ \$400|paddleboarding\ pass\ benefit\ \$600|paddleboarding\ pass\ benefits\ \$600|paddleboarding\ pass\ benefit\ \$800|paddleboarding\ pass\ benefits\ \$800|paddleboarding\ pass\ benefit\ \$900|paddleboarding\ pass\ benefits\ \$900|paddleboarding\ pass\ benefit\ of\ \$900|paddleboarding\ pass\ benefits\ of\ \$900|paddleboarding\ pass\ benefit\ worth\ \$900|paddleboarding\ pass\ benefits\ worth\ \$900|paddleboarding\ pass\ benefit\ up\ to\ \$900|paddleboarding\ pass\ benefits\ up\ to\ \$900|paddleboarding\ pass\ benefit\ for\ moms|paddleboarding\ pass\ benefits\ for\ moms|paddleboarding\ pass\ benefit\ for\ mothers|paddleboarding\ pass\ benefits\ for\ mothers|paddleboarding\ pass\ benefit\ for\ kids|paddleboarding\ pass\ benefits\ for\ kids|paddleboarding\ pass\ benefit\ for\ children|paddleboarding\ pass\ benefits\ for\ children|paddleboarding\ pass\ benefit\ for\ seniors|paddleboarding\ pass\ benefits\ for\ seniors|paddleboarding\ pass\ benefit\ for\ retirees|paddleboarding\ pass\ benefits\ for\ retirees|paddleboarding\ pass\ benefit\ for\ veterans|paddleboarding\ pass\ benefits\ for\ veterans|paddleboarding\ pass\ benefit\ for\ spouses|paddleboarding\ pass\ benefits\ for\ spouses|paddleboarding\ pass\ benefit\ for\ partners|paddleboarding\ pass\ benefits\ for\ partners|paddleboarding\ pass\ benefit\ for\ families|paddleboarding\ pass\ benefits\ for\ families|paddleboarding\ pass\ benefit\ for\ dependents|paddleboarding\ pass\ benefits\ for\ dependents|paddleboarding\ pass\ benefit\ card|paddleboarding\ pass\ benefits\ card|paddleboarding\ pass\ benefit\ pass|paddleboarding\ pass\ benefits\ pass|paddleboarding\ pass\ benefit\ access|paddleboarding\ pass\ benefits\ access|paddleboarding\ pass\ benefit\ entry|paddleboarding\ pass\ benefits\ entry|paddleboarding\ pass\ benefit\ \$1000|paddleboarding\ pass\ benefits\ \$1000|paddleboarding\ pass\ benefit\ worth\ \$1000|paddleboarding\ pass\ benefits\ worth\ \$1000|paddleboarding\ pass\ benefit\ up\ to\ \$1000|paddleboarding\ pass\ benefits\ up\ to\ \$1000|paddleboarding\ pass\ benefit\ \$125|paddleboarding\ pass\ benefits\ \$125|paddleboarding\ pass\ benefit\ \$175|paddleboarding\ pass\ benefits\ \$175|paddleboarding\ pass\ benefit\ for\ grandparents|paddleboarding\ pass\ benefits\ for\ grandparents|paddleboarding\ pass\ benefit\ for\ toddlers|paddleboarding\ pass\ benefits\ for\ toddlers|paddleboarding\ pass\ benefit\ for\ infants|paddleboarding\ pass\ benefits\ for\ infants|paddleboarding\ pass\ benefit\ for\ babies|paddleboarding\ pass\ benefits\ for\ babies|paddleboarding\ pass\ benefit\ for\ teens|paddleboarding\ pass\ benefits\ for\ teens|paddleboarding\ pass\ benefit\ for\ teenagers|paddleboarding\ pass\ benefits\ for\ teenagers|paddleboarding\ pass\ benefit\ for\ adults|paddleboarding\ pass\ benefits\ for\ adults|paddleboarding\ pass\ benefit\ for\ women|paddleboarding\ pass\ benefits\ for\ women|paddleboarding\ pass\ benefit\ for\ men|paddleboarding\ pass\ benefits\ for\ men|paddleboarding\ pass\ benefit\ for\ girls|paddleboarding\ pass\ benefits\ for\ girls|paddleboarding\ pass\ benefit\ for\ boys|paddleboarding\ pass\ benefits\ for\ boys|paddleboarding\ pass\ benefit\ ticket|paddleboarding\ pass\ benefits\ ticket|paddleboarding\ pass\ benefits\ voucher|paddleboarding\ pass\ benefit\ membership|paddleboarding\ pass\ benefits\ membership|paddleboarding\ pass\ benefit\ subscription|paddleboarding\ pass\ benefits\ subscription|paddleboarding\ pass\ benefit\ \$1500|paddleboarding\ pass\ benefits\ \$1500|paddleboarding\ pass\ benefit\ worth\ \$1500|paddleboarding\ pass\ benefits\ worth\ \$1500|paddleboarding\ pass\ benefit\ up\ to\ \$1500|paddleboarding\ pass\ benefits\ up\ to\ \$1500|paddleboarding\ pass\ benefit\ \$225|paddleboarding\ pass\ benefits\ \$225|paddleboarding\ pass\ benefit\ \$275|paddleboarding\ pass\ benefits\ \$275|paddleboarding\ pass\ benefit\ is\ included|paddleboarding\ pass\ benefits\ are\ included|paddleboarding\ pass\ benefit\ is\ provided|paddleboarding\ pass\ benefits\ are\ provided|paddleboarding\ pass\ benefit\ \-\ included|paddleboarding\ pass\ benefits\ \-\ included|paddleboarding\ pass\ benefit\ \-\ provided|paddleboarding\ pass\ benefits\ \-\ provided|a\ monthly\ paddleboarding\ pass\ benefit|a\ monthly\ paddleboarding\ pass\ benefits|the\ monthly\ paddleboarding\ pass\ benefit|paddleboarding\ pass\ benefit\ per\ month|paddleboarding\ pass\ benefits\ per\ month|paddleboarding\ pass\ benefit\ per\ year|paddleboarding\ pass\ benefits\ per\ year|paddleboarding\ pass\ benefit\ \(worth\ \$100\)|paddleboarding\ pass\ benefits\ \(worth\ \$100\)|paddleboarding\ pass\ benefit\ \&\ more|paddleboarding\ pass\ benefits\ \&\ more|paddleboarding\ pass\ benefit\ from\ day\ one|paddleboarding\ pass\ benefits\ from\ day\ one|paddleboarding\ pass\ benefit\ for\ every\ employee|paddleboarding\ pass\ benefits\ for\ every\ employee|paddleboarding\ pass\ benefit\ for\ each\ employee|paddleboarding\ pass\ benefits\ for\ each\ employee|paddleboarding\ pass\ benefit\ for\ every\ worker|paddleboarding\ pass\ benefits\ for\ every\ worker|paddleboarding\ pass\ benefit\ for\ each\ worker|paddleboarding\ pass\ benefits\ for\ each\ worker|paddleboarding\ pass\ benefit\ for\ employee|paddleboarding\ pass\ benefits\ for\ employee|paddleboarding\ pass\ benefit\ for\ worker|paddleboarding\ pass\ benefits\ for\ worker|paddleboarding\ pass\ benefit\ for\ all\ the\ staff|paddleboarding\ pass\ benefits\ for\ all\ the\ staff|paddleboarding\ pass\ benefit\ for\ all\ the\ employees|paddleboarding\ pass\ benefits\ for\ all\ the\ employees|paddleboarding\ pass\ benefit\ perks|paddleboarding\ pass\ benefits\ perks|paddleboarding\ pass\ benefit\ weekly|paddleboarding\ pass\ benefits\ weekly|paddleboarding\ pass\ benefit\ \$700|paddleboarding\ pass\ benefits\ \$700|paddleboarding\ pass\ benefit\ \$500|paddleboarding\ pass\ benefits\ \$500|paddleboarding\ pass\ benefit\ worth\ \$950|paddleboarding\ pass\ benefits\ worth\ \$950|paddleboarding\ pass\ benefit\ worth\ \$700|paddleboarding\ pass\ benefits\ worth\ \$700|paddleboarding\ pass\ benefit\ up\ to\ \$700|paddleboarding\ pass\ benefits\ up\ to\ \$700|paddleboarding\ pass\ benefit\ for\ sons|paddleboarding\ pass\ benefits\ for\ sons|paddleboarding\ pass\ benefit\ for\ daughters|paddleboarding\ pass\ benefits\ for\ daughters|paddleboarding\ pass\ benefit\ for\ siblings|paddleboarding\ pass\ benefits\ for\ siblings|paddleboarding\ pass\ benefit\ for\ brothers|paddleboarding\ pass\ benefits\ for\ brothers|paddleboarding\ pass\ benefit\ for\ sisters|paddleboarding\ pass\ benefits\ for\ sisters|paddleboarding\ pass\ benefit\ for\ husbands|paddleboarding\ pass\ benefits\ for\ husbands|paddleboarding\ pass\ benefit\ for\ wives|paddleboarding\ pass\ benefits\ for\ wives|paddleboarding\ pass\ benefit\ for\ grandchildren|paddleboarding\ pass\ benefits\ for\ grandchildren|paddleboarding\ pass\ benefit\ for\ nieces|paddleboarding\ pass\ benefits\ for\ nieces|paddleboarding\ pass\ benefit\ for\ nephews|paddleboarding\ pass\ benefits\ for\ nephews|paddleboarding\ pass\ benefit\ for\ uncles|paddleboarding\ pass\ benefits\ for\ uncles|paddleboarding\ pass\ benefit\ for\ aunts|paddleboarding\ pass\ benefits\ for\ aunts|paddleboarding\ pass\ benefit\ for\ cousins|paddleboarding\ pass\ benefits\ for\ cousins|paddleboarding\ pass\ benefit\ wallet|paddleboarding\ pass\ benefits\ wallet|paddleboarding\ pass\ benefit\ gift|paddleboarding\ pass\ benefits\ gift|paddleboarding\ pass\ benefit\ coupon|paddleboarding\ pass\ benefits\ coupon|paddleboarding\ pass\ benefit\ deal|paddleboarding\ pass\ benefits\ deal|paddleboarding\ pass\ benefit\ credit\ card|paddleboarding\ pass\ benefits\ credit\ card|paddleboarding\ pass\ benefit\ gift\ card|paddleboarding\ pass\ benefits\ gift\ card|paddleboarding\ pass\ benefit\ \$2000|paddleboarding\ pass\ benefits\ \$2000|paddleboarding\ pass\ benefit\ worth\ \$2000|paddleboarding\ pass\ benefits\ worth\ \$2000|paddleboarding\ pass\ benefit\ up\ to\ \$2000|paddleboarding\ pass\ benefits\ up\ to\ \$2000|paddleboarding\ pass\ benefit\ \$325|paddleboarding\ pass\ benefits\ \$325|paddleboarding\ pass\ benefit\ \$375|paddleboarding\ pass\ benefits\ \$375|paddleboarding\ pass\ benefit…|paddleboarding\ pass\ benefits…|paddleboarding\ pass\ benefit\ …|paddleboarding\ pass\ benefits\ …|paddleboarding\ pass\ benefit\-|paddleboarding\ pass\ benefits\-|paddleboarding\ pass\ benefit\ \-|paddleboarding\ pass\ benefits\ \-|paddleboarding\ pass\ benefit–|paddleboarding\ pass\ benefits–|paddleboarding\ pass\ benefit—|paddleboarding\ pass\ benefits—|paddleboarding\ pass\ benefit\ wallet\ for\ employees|paddleboarding\ pass\ benefits\ wallet\ for\ employees|paddleboarding\ pass\ benefit\ wallet\ for\ staff|paddleboarding\ pass\ benefits\ wallet\ for\ staff|paddleboarding\ pass\ benefit\ for\ in\-laws|paddleboarding\ pass\ benefits\ for\ in\-laws|paddleboarding\ pass\ benefit\ for\ stepchildren|paddleboarding\ pass\ benefits\ for\ stepchildren|paddleboarding\ pass\ benefit\ for\ stepkids|paddleboarding\ pass\ benefits\ for\ stepkids|paddleboarding\ pass\ benefit\ for\ foster\ children|paddleboarding\ pass\ benefits\ for\ foster\ children|paddleboarding\ pass\ benefit\ for\ adopted\ children|paddleboarding\ pass\ benefits\ for\ adopted\ children|paddleboarding\ pass\ benefit\ for\ godchildren|paddleboarding\ pass\ benefits\ for\ godchildren|paddleboarding\ pass\ benefit\ for\ grandsons|paddleboarding\ pass\ benefits\ for\ grandsons|paddleboarding\ pass\ benefit\ for\ granddaughters|paddleboarding\ pass\ benefits\ for\ granddaughters|paddleboarding\ pass\ benefit\ for\ great\-grandchildren|paddleboarding\ pass\ benefits\ for\ great\-grandchildren|paddleboarding\ pass\ benefit\ for\ parents\-in\-law|paddleboarding\ pass\ benefits\ for\ parents\-in\-law|paddleboarding\ pass\ benefit\ for\ mothers\-in\-law|paddleboarding\ pass\ benefits\ for\ mothers\-in\-law|paddleboarding\ pass\ benefit\ for\ fathers\-in\-law|paddleboarding\ pass\ benefits\ for\ fathers\-in\-law|paddleboarding\ pass\ benefit\ for\ sisters\-in\-law|paddleboarding\ pass\ benefits\ for\ sisters\-in\-law|paddleboarding\ pass\ benefit\ for\ brothers\-in\-law|paddleboarding\ pass\ benefits\ for\ brothers\-in\-law|paddleboarding\ pass\ benefit\ check|paddleboarding\ pass\ benefits\ check|paddleboarding\ pass\ benefit\ payout|paddleboarding\ pass\ benefits\ payout|paddleboarding\ pass\ benefit\ app|paddleboarding\ pass\ benefits\ app|paddleboarding\ pass\ benefit\ portal|paddleboarding\ pass\ benefits\ portal|paddleboarding\ pass\ benefit\ account|paddleboarding\ pass\ benefits\ account|paddleboarding\ pass\ benefit\ balance|paddleboarding\ pass\ benefits\ balance|paddleboarding\ pass\ benefit\ \$2500|paddleboarding\ pass\ benefits\ \$2500|paddleboarding\ pass\ benefit\ worth\ \$2500|paddleboarding\ pass\ benefits\ worth\ \$2500|paddleboarding\ pass\ benefit\ up\ to\ \$2500|paddleboarding\ pass\ benefits\ up\ to\ \$2500|paddleboarding\ pass\ benefit\ \$100|paddleboarding\ pass\ benefits\ \$100|paddleboarding\ pass\ benefit\ \$425|paddleboarding\ pass\ benefits\ \$425|paddleboarding\ pass\ benefit\ \$475|paddleboarding\ pass\ benefits\ \$475|paddleboarding\ pass\ benefit\ each\ month|paddleboarding\ pass\ benefits\ each\ month|paddleboarding\ pass\ benefit\ every\ month|paddleboarding\ pass\ benefits\ every\ month|paddleboarding\ pass\ benefit\ each\ year|paddleboarding\ pass\ benefits\ each\ year|paddleboarding\ pass\ benefit\ every\ year|paddleboarding\ pass\ benefits\ every\ year|paddleboarding\ pass\ benefit\ each\ week|paddleboarding\ pass\ benefits\ each\ week|paddleboarding\ pass\ benefit\ every\ week|paddleboarding\ pass\ benefits\ every\ week|paddleboarding\ pass\ benefit\ each\ day|paddleboarding\ pass\ benefits\ each\ day|paddleboarding\ pass\ benefit\ every\ day|paddleboarding\ pass\ benefits\ every\ day|paddleboarding\ pass\ benefit\ per\ week|paddleboarding\ pass\ benefits\ per\ week|paddleboarding\ pass\ benefit\ per\ day|paddleboarding\ pass\ benefits\ per\ day|paddleboarding\ pass\ benefit;|paddleboarding\ pass\ benefits;|paddleboarding\ pass\ benefit,|paddleboarding\ pass\ benefits,|paddleboarding\ pass\ benefit\ check\ for\ employees|paddleboarding\ pass\ benefits\ check\ for\ employees|paddleboarding\ pass\ benefit\ account\ for\ staff|paddleboarding\ pass\ benefits\ account\ for\ staff|free\ paddleboarding\ pass\ benefits\ for\ all\ staff|free\ paddleboarding\ pass\ benefit\ for\ all\ employees|free\ paddleboarding\ pass\ benefits\ for\ all\ employees|free\ paddleboarding\ pass\ benefits\ for\ team|free\ paddleboarding\ pass\ benefit\ for\ volunteers|free\ paddleboarding\ pass\ benefits\ for\ volunteers|free\ paddleboarding\ pass\ benefit\ for\ workers|free\ paddleboarding\ pass\ benefits\ for\ workers|free\ paddleboarding\ pass\ benefit\ for\ everyone|free\ paddleboarding\ pass\ benefits\ for\ everyone|free\ paddleboarding\ pass\ benefit\ for\ team\ members|free\ paddleboarding\ pass\ benefits\ for\ team\ members|free\ paddleboarding\ pass\ benefit\ for\ colleagues|free\ paddleboarding\ pass\ benefits\ for\ colleagues|includes\ paddleboarding\ pass\ benefit\ for\ staff|includes\ paddleboarding\ pass\ benefits\ for\ staff|includes\ paddleboarding\ pass\ benefit\ for\ employees|includes\ paddleboarding\ pass\ benefits\ for\ employees|includes\ paddleboarding\ pass\ benefit\ for\ all\ staff|includes\ paddleboarding\ pass\ benefits\ for\ all\ staff|includes\ paddleboarding\ pass\ benefit\ for\ all\ employees|includes\ paddleboarding\ pass\ benefits\ for\ all\ employees|includes\ paddleboarding\ pass\ benefit\ for\ team|includes\ paddleboarding\ pass\ benefits\ for\ team|includes\ paddleboarding\ pass\ benefit\ for\ volunteers|includes\ paddleboarding\ pass\ benefits\ for\ volunteers|includes\ paddleboarding\ pass\ benefit\ for\ workers|includes\ paddleboarding\ pass\ benefits\ for\ workers|includes\ paddleboarding\ pass\ benefit\ for\ everyone|includes\ paddleboarding\ pass\ benefits\ for\ everyone|includes\ paddleboarding\ pass\ benefit\ for\ team\ members|includes\ paddleboarding\ pass\ benefits\ for\ team\ members|includes\ paddleboarding\ pass\ benefit\ for\ colleagues|includes\ paddleboarding\ pass\ benefits\ for\ colleagues|with\ paddleboarding\ pass\ benefit\ for\ staff|with\ paddleboarding\ pass\ benefits\ for\ staff|with\ paddleboarding\ pass\ benefit\ for\ employees|with\ paddleboarding\ pass\ benefits\ for\ employees|with\ paddleboarding\ pass\ benefit\ for\ all\ staff|with\ paddleboarding\ pass\ benefits\ for\ all\ staff|with\ paddleboarding\ pass\ benefit\ for\ all\ employees|with\ paddleboarding\ pass\ benefits\ for\ all\ employees|with\ paddleboarding\ pass\ benefit\ for\ team|with\ paddleboarding\ pass\ benefits\ for\ team|with\ paddleboarding\ pass\ benefit\ for\ volunteers|with\ paddleboarding\ pass\ benefits\ for\ volunteers|with\ paddleboarding\ pass\ benefit\ for\ workers|with\ paddleboarding\ pass\ benefits\ for\ workers|with\ paddleboarding\ pass\ benefit\ for\ everyone|with\ paddleboarding\ pass\ benefits\ for\ everyone|with\ paddleboarding\ pass\ benefit\ for\ team\ members|with\ paddleboarding\ pass\ benefits\ for\ team\ members|with\ paddleboarding\ pass\ benefit\ for\ colleagues|with\ paddleboarding\ pass\ benefits\ for\ colleagues|our\ paddleboarding\ pass\ benefits\ for\ employees|our\ paddleboarding\ pass\ benefit\ for\ all\ staff|our\ paddleboarding\ pass\ benefits\ for\ all\ staff|our\ paddleboarding\ pass\ benefit\ for\ all\ employees|our\ paddleboarding\ pass\ benefits\ for\ all\ employees|our\ paddleboarding\ pass\ benefits\ for\ team|our\ paddleboarding\ pass\ benefit\ for\ volunteers|our\ paddleboarding\ pass\ benefits\ for\ volunteers|our\ paddleboarding\ pass\ benefit\ for\ workers|our\ paddleboarding\ pass\ benefits\ for\ workers|our\ paddleboarding\ pass\ benefit\ for\ everyone|our\ paddleboarding\ pass\ benefits\ for\ everyone|our\ paddleboarding\ pass\ benefit\ for\ team\ members|our\ paddleboarding\ pass\ benefits\ for\ team\ members|our\ paddleboarding\ pass\ benefit\ for\ colleagues|our\ paddleboarding\ pass\ benefits\ for\ colleagues|your\ paddleboarding\ pass\ benefits\ for\ staff|your\ paddleboarding\ pass\ benefit\ for\ employees|your\ paddleboarding\ pass\ benefits\ for\ employees|your\ paddleboarding\ pass\ benefit\ for\ all\ staff|your\ paddleboarding\ pass\ benefits\ for\ all\ staff|your\ paddleboarding\ pass\ benefit\ for\ all\ employees|your\ paddleboarding\ pass\ benefits\ for\ all\ employees|your\ paddleboarding\ pass\ benefit\ for\ team|your\ paddleboarding\ pass\ benefits\ for\ team|your\ paddleboarding\ pass\ benefit\ for\ volunteers|your\ paddleboarding\ pass\ benefits\ for\ volunteers|your\ paddleboarding\ pass\ benefit\ for\ workers|your\ paddleboarding\ pass\ benefits\ for\ workers|your\ paddleboarding\ pass\ benefit\ for\ everyone|your\ paddleboarding\ pass\ benefits\ for\ everyone|your\ paddleboarding\ pass\ benefit\ for\ team\ members|your\ paddleboarding\ pass\ benefits\ for\ team\ members|your\ paddleboarding\ pass\ benefit\ for\ colleagues|your\ paddleboarding\ pass\ benefits\ for\ colleagues|paddleboarding\ pass\ benefit\ for\ widows|paddleboarding\ pass\ benefits\ for\ widows|paddleboarding\ pass\ benefit\ for\ widowers|paddleboarding\ pass\ benefits\ for\ widowers|paddleboarding\ pass\ benefit\ for\ orphans|paddleboarding\ pass\ benefits\ for\ orphans|paddleboarding\ pass\ benefit\ for\ foster\ parents|paddleboarding\ pass\ benefits\ for\ foster\ parents|paddleboarding\ pass\ benefit\ for\ single\ parents|paddleboarding\ pass\ benefits\ for\ single\ parents|paddleboarding\ pass\ benefit\ for\ new\ parents|paddleboarding\ pass\ benefits\ for\ new\ parents|paddleboarding\ pass\ benefit\ for\ expecting\ mothers|paddleboarding\ pass\ benefits\ for\ expecting\ mothers|paddleboarding\ pass\ benefit\ for\ pregnant\ women|paddleboarding\ pass\ benefits\ for\ pregnant\ women|paddleboarding\ pass\ benefit\ helpline|paddleboarding\ pass\ benefits\ helpline|paddleboarding\ pass\ benefit\ hotline|paddleboarding\ pass\ benefits\ hotline|paddleboarding\ pass\ benefit\ center|paddleboarding\ pass\ benefits\ center|paddleboarding\ pass\ benefit\ centre|paddleboarding\ pass\ benefits\ centre|paddleboarding\ pass\ benefit\ office|paddleboarding\ pass\ benefits\ office|paddleboarding\ pass\ benefit\ desk|paddleboarding\ pass\ benefits\ desk|paddleboarding\ pass\ benefit\ line|paddleboarding\ pass\ benefits\ line|paddleboarding\ pass\ benefit\ \$3000|paddleboarding\ pass\ benefits\ \$3000|paddleboarding\ pass\ benefit\ worth\ \$3000|paddleboarding\ pass\ benefits\ worth\ \$3000|paddleboarding\ pass\ benefit\ up\ to\ \$3000|paddleboarding\ pass\ benefits\ up\ to\ \$3000|paddleboarding\ pass\ benefit\ \$525|paddleboarding\ pass\ benefits\ \$525|paddleboarding\ pass\ benefit\ \$575|paddleboarding\ pass\ benefits\ \$575|paddleboarding\ pass\ benefit\ twice\ a\ month|paddleboarding\ pass\ benefits\ twice\ a\ month|paddleboarding\ pass\ benefit\ twice\ a\ year|paddleboarding\ pass\ benefits\ twice\ a\ year|paddleboarding\ pass\ benefit\ once\ a\ month|paddleboarding\ pass\ benefits\ once\ a\ month|paddleboarding\ pass\ benefit\ once\ a\ year|paddleboarding\ pass\ benefits\ once\ a\ year|paddleboarding\ pass\ benefit\.\.|paddleboarding\ pass\ benefits\.\.|free\ paddleboarding\-pass\ benefit|free\ paddleboarding\-pass\ benefits|includes\ paddleboarding\-pass\ benefit|includes\ paddleboarding\-pass\ benefits|with\ paddleboarding\-pass\ benefit|with\ paddleboarding\-pass\ benefits|our\ paddleboarding\-pass\ benefit|our\ paddleboarding\-pass\ benefits|your\ paddleboarding\-pass\ benefit|your\ paddleboarding\-pass\ benefits|a\ paddleboarding\-pass\ benefits|the\ paddleboarding\-pass\ benefit|monthly\ paddleboarding\-pass\ benefit|monthly\ paddleboarding\-pass\ benefits|annual\ paddleboarding\-pass\ benefit|annual\ paddleboarding\-pass\ benefits|generous\ paddleboarding\-pass\ benefit|generous\ paddleboarding\-pass\ benefits|paid\ paddleboarding\-pass\ benefit|paid\ paddleboarding\-pass\ benefits|paddleboarding\-pass\ benefits\ for\ employees|paddleboarding\-pass\ benefits\ for\ all\ staff|paddleboarding\-pass\ benefits\ for\ all\ employees|paddleboarding\-pass\ benefits\ for\ team|paddleboarding\-pass\ benefit\ for\ volunteers|paddleboarding\-pass\ benefits\ for\ volunteers|paddleboarding\-pass\ benefit\ for\ workers|paddleboarding\-pass\ benefits\ for\ workers|paddleboarding\-pass\ benefit\ for\ everyone|paddleboarding\-pass\ benefits\ for\ everyone|paddleboarding\-pass\ benefit\ for\ team\ members|paddleboarding\-pass\ benefits\ for\ team\ members|paddleboarding\-pass\ benefit\ for\ colleagues|paddleboarding\-pass\ benefits\ for\ colleagues|paddleboarding\-pass\ benefit\ for\ contractors|paddleboarding\-pass\ benefits\ for\ contractors|paddleboarding\-pass\ benefit\ for\ interns|paddleboarding\-pass\ benefits\ for\ interns|paddleboarding\-pass\ benefit\ package|paddleboarding\-pass\ benefits\ package|paddleboarding\-pass\ benefit\ scheme|paddleboarding\-pass\ benefits\ scheme|paddleboarding\-pass\ benefit\ policy|paddleboarding\-pass\ benefits\ policy|paddleboarding\-pass\ benefit\ perk|paddleboarding\-pass\ benefits\ perk|paddleboarding\-pass\ benefit\ options|paddleboarding\-pass\ benefits\ options|paddleboarding\ pass\ benefit\ \$3500|paddleboarding\ pass\ benefits\ \$3500|paddleboarding\ pass\ benefit\ worth\ \$3500|paddleboarding\ pass\ benefits\ worth\ \$3500|paddleboarding\ pass\ benefit\ up\ to\ \$3500|paddleboarding\ pass\ benefits\ up\ to\ \$3500|paddleboarding\ pass\ benefit\ \$625|paddleboarding\ pass\ benefits\ \$625|paddleboarding\ pass\ benefit\ \$675|paddleboarding\ pass\ benefits\ \$675|paddleboarding\ pass\ benefit\ for\ stepparents|paddleboarding\ pass\ benefits\ for\ stepparents|paddleboarding\ pass\ benefit\ for\ stepmothers|paddleboarding\ pass\ benefits\ for\ stepmothers|paddleboarding\ pass\ benefit\ for\ stepfathers|paddleboarding\ pass\ benefits\ for\ stepfathers|paddleboarding\ pass\ benefit\ for\ godparents|paddleboarding\ pass\ benefits\ for\ godparents|paddleboarding\ pass\ benefit\ for\ godmothers|paddleboarding\ pass\ benefits\ for\ godmothers|paddleboarding\ pass\ benefit\ for\ godfathers|paddleboarding\ pass\ benefits\ for\ godfathers|paddleboarding\ pass\ benefit\ for\ boyfriends|paddleboarding\ pass\ benefits\ for\ boyfriends|paddleboarding\ pass\ benefit\ for\ girlfriends|paddleboarding\ pass\ benefits\ for\ girlfriends|paddleboarding\ pass\ benefit\ marketplace|paddleboarding\ pass\ benefits\ marketplace|paddleboarding\ pass\ benefit\ store|paddleboarding\ pass\ benefits\ store|paddleboarding\ pass\ benefit\ shop|paddleboarding\ pass\ benefits\ shop|paddleboarding\ pass\ benefit\ catalog|paddleboarding\ pass\ benefits\ catalog|paddleboarding\ pass\ benefit\ catalogue|paddleboarding\ pass\ benefits\ catalogue|paddleboarding\ pass\ benefit\ directory|paddleboarding\ pass\ benefits\ directory|paddleboarding\ pass\ benefit\ guide|paddleboarding\ pass\ benefits\ guide|paddleboarding\ pass\ benefit\ handbook|paddleboarding\ pass\ benefits\ handbook|paddleboarding\ pass\ benefit\ every\ other\ month|paddleboarding\ pass\ benefits\ every\ other\ month|paddleboarding\ pass\ benefit\ every\ other\ year|paddleboarding\ pass\ benefits\ every\ other\ year|paddleboarding\ pass\ benefit\ every\ other\ week|paddleboarding\ pass\ benefits\ every\ other\ week|paddleboarding\ pass\ benefit\ twice\ weekly|paddleboarding\ pass\ benefits\ twice\ weekly|paddleboarding\ pass\ benefit\ twice\ monthly|paddleboarding\ pass\ benefits\ twice\ monthly|paddleboarding\ pass\ benefit\ twice\ yearly|paddleboarding\ pass\ benefits\ twice\ yearly|paddleboarding\ pass\ benefit\ once\ weekly|paddleboarding\ pass\ benefits\ once\ weekly|paddleboarding\ pass\ benefits\.\.\.|"paddleboarding\ pass\ benefit"|"paddleboarding\ pass\ benefits"|'paddleboarding\ pass\ benefit'|'paddleboarding\ pass\ benefits'|“paddleboarding\ pass\ benefit”|“paddleboarding\ pass\ benefits”|‘paddleboarding\ pass\ benefit’|‘paddleboarding\ pass\ benefits’|\[paddleboarding\ pass\ benefit\]|\[paddleboarding\ pass\ benefits\]|\{paddleboarding\ pass\ benefit\}|\{paddleboarding\ pass\ benefits\}|«paddleboarding\ pass\ benefit»|«paddleboarding\ pass\ benefits»|\(paddleboarding\ pass\ benefit|\(paddleboarding\ pass\ benefits|\[paddleboarding\ pass\ benefit|\[paddleboarding\ pass\ benefits|paddleboarding​\ pass\ benefit|paddleboarding​\ pass\ benefits|paddleboarding\ pass\ bene​fit|paddleboarding\ pass\ bene​fits|paddleboarding‌\ pass\ benefit|paddleboarding‌\ pass\ benefits|paddleboarding\ pass\ bene‌fit|paddleboarding\ pass\ bene‌fits|paddleboarding‍\ pass\ benefit|paddleboarding‍\ pass\ benefits|paddleboarding\ pass\ bene‍fit|paddleboarding\ pass\ bene‍fits|paddleboarding­\ pass\ benefit|paddleboarding­\ pass\ benefits|paddleboarding\ pass\ bene­fit|paddleboarding\ pass\ bene­fits|paddleboarding⁠\ pass\ benefit|paddleboarding⁠\ pass\ benefits|paddleboarding\ pass\ bene⁠fit|paddleboarding\ pass\ bene⁠fits|paddleboarding﻿\ pass\ benefit|paddleboarding﻿\ pass\ benefits|paddleboarding\ pass\ bene﻿fit|paddleboarding\ pass\ bene﻿fits|paddleboarding\ pass\ benefit\ \&\ perks|paddleboarding\ pass\ benefits\ \&\ perks|paddleboarding\ pass\ benefit\ \+\ perks|paddleboarding\ pass\ benefits\ \+\ perks|paddleboarding\ pass\ benefit\ \&\ benefits|paddleboarding\ pass\ benefits\ \&\ benefits|paddleboarding\ pass\ benefit\ \+\ benefits|paddleboarding\ pass\ benefits\ \+\ benefits|paddleboarding\ pass\ benefit\ \&\ extras|paddleboarding\ pass\ benefits\ \&\ extras|paddleboarding\ pass\ benefit\ \+\ extras|paddleboarding\ pass\ benefits\ \+\ extras|plus\ paddleboarding\ pass\ benefit|plus\ paddleboarding\ pass\ benefits|plus\ paddleboarding\ pass\ benefit\ program|plus\ paddleboarding\ pass\ benefits\ program|also\ paddleboarding\ pass\ benefit|also\ paddleboarding\ pass\ benefits|also\ paddleboarding\ pass\ benefit\ program|also\ paddleboarding\ pass\ benefits\ program|our\ paddleboarding\ pass\ benefit\ scheme|our\ paddleboarding\ pass\ benefits\ scheme|our\ paddleboarding\ pass\ benefit\ perk|our\ paddleboarding\ pass\ benefits\ perk|your\ paddleboarding\ pass\ benefits\ program|your\ paddleboarding\ pass\ benefits\ plan|your\ paddleboarding\ pass\ benefit\ package|your\ paddleboarding\ pass\ benefits\ package|your\ paddleboarding\ pass\ benefit\ scheme|your\ paddleboarding\ pass\ benefits\ scheme|your\ paddleboarding\ pass\ benefit\ perk|your\ paddleboarding\ pass\ benefits\ perk|the\ paddleboarding\ pass\ benefits\ program|the\ paddleboarding\ pass\ benefits\ scheme|the\ paddleboarding\ pass\ benefits\ perk|a\ paddleboarding\ pass\ benefits\ scheme|a\ paddleboarding\ pass\ benefits\ perk|free\ paddleboarding\ pass\ benefit\ package|free\ paddleboarding\ pass\ benefits\ package|free\ paddleboarding\ pass\ benefit\ scheme|free\ paddleboarding\ pass\ benefits\ scheme|free\ paddleboarding\ pass\ benefit\ perk|free\ paddleboarding\ pass\ benefits\ perk|staff\ paddleboarding\ pass\ benefits\ program|staff\ paddleboarding\ pass\ benefit\ plan|staff\ paddleboarding\ pass\ benefits\ plan|staff\ paddleboarding\ pass\ benefit\ package|staff\ paddleboarding\ pass\ benefits\ package|staff\ paddleboarding\ pass\ benefit\ scheme|staff\ paddleboarding\ pass\ benefits\ scheme|staff\ paddleboarding\ pass\ benefit\ perk|staff\ paddleboarding\ pass\ benefits\ perk|employee\ paddleboarding\ pass\ benefits\ plan|employee\ paddleboarding\ pass\ benefit\ package|employee\ paddleboarding\ pass\ benefits\ package|employee\ paddleboarding\ pass\ benefit\ scheme|employee\ paddleboarding\ pass\ benefits\ scheme|employee\ paddleboarding\ pass\ benefit\ perk|employee\ paddleboarding\ pass\ benefits\ perk|monthly\ paddleboarding\ pass\ benefit\ scheme|monthly\ paddleboarding\ pass\ benefits\ scheme|monthly\ paddleboarding\ pass\ benefit\ perk|monthly\ paddleboarding\ pass\ benefits\ perk|annual\ paddleboarding\ pass\ benefits\ program|annual\ paddleboarding\ pass\ benefits\ plan|annual\ paddleboarding\ pass\ benefits\ package|annual\ paddleboarding\ pass\ benefit\ scheme|annual\ paddleboarding\ pass\ benefits\ scheme|annual\ paddleboarding\ pass\ benefit\ perk|annual\ paddleboarding\ pass\ benefits\ perk|generous\ paddleboarding\ pass\ benefits\ plan|generous\ paddleboarding\ pass\ benefits\ package|generous\ paddleboarding\ pass\ benefit\ scheme|generous\ paddleboarding\ pass\ benefits\ scheme|generous\ paddleboarding\ pass\ benefit\ perk|generous\ paddleboarding\ pass\ benefits\ perk|paid\ paddleboarding\ pass\ benefit\ program|paid\ paddleboarding\ pass\ benefits\ program|paid\ paddleboarding\ pass\ benefit\ plan|paid\ paddleboarding\ pass\ benefits\ plan|paid\ paddleboarding\ pass\ benefit\ package|paid\ paddleboarding\ pass\ benefits\ package|paid\ paddleboarding\ pass\ benefit\ scheme|paid\ paddleboarding\ pass\ benefits\ scheme|paid\ paddleboarding\ pass\ benefit\ perk|paid\ paddleboarding\ pass\ benefits\ perk|includes\ paddleboarding\ pass\ benefit\ program|includes\ paddleboarding\ pass\ benefits\ program|includes\ paddleboarding\ pass\ benefit\ plan|includes\ paddleboarding\ pass\ benefits\ plan|includes\ paddleboarding\ pass\ benefit\ package|includes\ paddleboarding\ pass\ benefits\ package|includes\ paddleboarding\ pass\ benefit\ scheme|includes\ paddleboarding\ pass\ benefits\ scheme|includes\ paddleboarding\ pass\ benefit\ perk|includes\ paddleboarding\ pass\ benefits\ perk|with\ paddleboarding\ pass\ benefit\ program|with\ paddleboarding\ pass\ benefits\ program|with\ paddleboarding\ pass\ benefit\ plan|with\ paddleboarding\ pass\ benefits\ plan|with\ paddleboarding\ pass\ benefit\ package|with\ paddleboarding\ pass\ benefits\ package|with\ paddleboarding\ pass\ benefit\ scheme|with\ paddleboarding\ pass\ benefits\ scheme|with\ paddleboarding\ pass\ benefit\ perk|with\ paddleboarding\ pass\ benefits\ perk|paddleboarding\ pass\ benefit\ for\ fiances|paddleboarding\ pass\ benefits\ for\ fiances|paddleboarding\ pass\ benefit\ for\ fiancees|paddleboarding\ pass\ benefits\ for\ fiancees|paddleboarding\ pass\ benefit\ for\ roommates|paddleboarding\ pass\ benefits\ for\ roommates|paddleboarding\ pass\ benefit\ for\ housemates|paddleboarding\ pass\ benefits\ for\ housemates|paddleboarding\ pass\ benefit\ for\ neighbors|paddleboarding\ pass\ benefits\ for\ neighbors|paddleboarding\ pass\ benefit\ for\ neighbours|paddleboarding\ pass\ benefits\ for\ neighbours|paddleboarding\ pass\ benefit\ for\ guests|paddleboarding\ pass\ benefits\ for\ guests|paddleboarding\ pass\ benefit\ for\ visitors|paddleboarding\ pass\ benefits\ for\ visitors|paddleboarding\ pass\ benefit\ lounge|paddleboarding\ pass\ benefits\ lounge|paddleboarding\ pass\ benefit\ room|paddleboarding\ pass\ benefits\ room|paddleboarding\ pass\ benefit\ space|paddleboarding\ pass\ benefits\ space|paddleboarding\ pass\ benefit\ area|paddleboarding\ pass\ benefits\ area|paddleboarding\ pass\ benefit\ zone|paddleboarding\ pass\ benefits\ zone|paddleboarding\ pass\ benefit\ corner|paddleboarding\ pass\ benefits\ corner|paddleboarding\ pass\ benefit\ hub|paddleboarding\ pass\ benefits\ hub|paddleboarding\ pass\ benefit\ club|paddleboarding\ pass\ benefits\ club|paddleboarding\ pass\ benefit\ \$4000|paddleboarding\ pass\ benefits\ \$4000|paddleboarding\ pass\ benefit\ worth\ \$4000|paddleboarding\ pass\ benefits\ worth\ \$4000|paddleboarding\ pass\ benefit\ up\ to\ \$4000|paddleboarding\ pass\ benefits\ up\ to\ \$4000|paddleboarding\ pass\ benefit\ \$725|paddleboarding\ pass\ benefits\ \$725|paddleboarding\ pass\ benefit\ \$775|paddleboarding\ pass\ benefits\ \$775|paddleboarding\ pass\ benefit\ every\ fortnight|paddleboarding\ pass\ benefits\ every\ fortnight|paddleboarding\ pass\ benefit\ fortnightly|paddleboarding\ pass\ benefits\ fortnightly|paddleboarding\ pass\ benefit\ biweekly|paddleboarding\ pass\ benefits\ biweekly|paddleboarding\ pass\ benefit\ every\ two\ weeks|paddleboarding\ pass\ benefits\ every\ two\ weeks|paddleboarding\ pass\ benefit\ every\ two\ months|paddleboarding\ pass\ benefits\ every\ two\ months|paddleboarding\ pass\ benefit\~|paddleboarding\ pass\ benefits\~|paddleboarding\ pass\ benefit\*|paddleboarding\ pass\ benefits\*|paddleboarding\ pass\ benefit\ for\ landlords|paddleboarding\ pass\ benefits\ for\ landlords|paddleboarding\ pass\ benefit\ for\ landladies|paddleboarding\ pass\ benefits\ for\ landladies|paddleboarding\ pass\ benefit\ for\ tenants|paddleboarding\ pass\ benefits\ for\ tenants|paddleboarding\ pass\ benefit\ for\ renters|paddleboarding\ pass\ benefits\ for\ renters|paddleboarding\ pass\ benefit\ for\ homeowners|paddleboarding\ pass\ benefits\ for\ homeowners|paddleboarding\ pass\ benefit\ for\ residents|paddleboarding\ pass\ benefits\ for\ residents|paddleboarding\ pass\ benefit\ for\ occupants|paddleboarding\ pass\ benefits\ for\ occupants|paddleboarding\ pass\ benefit\ for\ dwellers|paddleboarding\ pass\ benefits\ for\ dwellers|paddleboarding\ pass\ benefit\ for\ lodgers|paddleboarding\ pass\ benefits\ for\ lodgers|paddleboarding\ pass\ benefit\ for\ boarders|paddleboarding\ pass\ benefits\ for\ boarders|paddleboarding\ pass\ benefit\ arena|paddleboarding\ pass\ benefits\ arena|paddleboarding\ pass\ benefit\ stadium|paddleboarding\ pass\ benefits\ stadium|paddleboarding\ pass\ benefit\ venue|paddleboarding\ pass\ benefits\ venue|paddleboarding\ pass\ benefit\ campus|paddleboarding\ pass\ benefits\ campus|paddleboarding\ pass\ benefit\ facility|paddleboarding\ pass\ benefits\ facility|paddleboarding\ pass\ benefit\ complex|paddleboarding\ pass\ benefits\ complex|paddleboarding\ pass\ benefit\ pavilion|paddleboarding\ pass\ benefits\ pavilion|paddleboarding\ pass\ benefit\ terrace|paddleboarding\ pass\ benefits\ terrace|paddleboarding\ pass\ benefit\ balcony|paddleboarding\ pass\ benefits\ balcony|paddleboarding\ pass\ benefit\ deck|paddleboarding\ pass\ benefits\ deck|paddleboarding\ pass\ benefit\ patio|paddleboarding\ pass\ benefits\ patio|paddleboarding\ pass\ benefit\ \$4500|paddleboarding\ pass\ benefits\ \$4500|paddleboarding\ pass\ benefit\ worth\ \$4500|paddleboarding\ pass\ benefits\ worth\ \$4500|paddleboarding\ pass\ benefit\ up\ to\ \$4500|paddleboarding\ pass\ benefits\ up\ to\ \$4500|paddleboarding\ pass\ benefit\ \$825|paddleboarding\ pass\ benefits\ \$825|paddleboarding\ pass\ benefit\ \$875|paddleboarding\ pass\ benefits\ \$875|paddleboarding\ pass\ benefit\ each\ quarter|paddleboarding\ pass\ benefits\ each\ quarter|paddleboarding\ pass\ benefit\ per\ quarter|paddleboarding\ pass\ benefits\ per\ quarter|paddleboarding\ pass\ benefit\ every\ semester|paddleboarding\ pass\ benefits\ every\ semester|paddleboarding\ pass\ benefit\ each\ semester|paddleboarding\ pass\ benefits\ each\ semester|paddleboarding\ pass\ benefit\ per\ semester|paddleboarding\ pass\ benefits\ per\ semester|paddleboarding\ pass\ benefit\ every\ trimester|paddleboarding\ pass\ benefits\ every\ trimester|paddleboarding\ pass\ benefit\^|paddleboarding\ pass\ benefits\^|paddleboarding\ pass\ benefit\#|paddleboarding\ pass\ benefits\#|paddleboarding\ pass\ benefit@|paddleboarding\ pass\ benefits@|•paddleboarding\ pass\ benefit|•paddleboarding\ pass\ benefits|\*\ paddleboarding\ pass\ benefit|\*\ paddleboarding\ pass\ benefits|>\ paddleboarding\ pass\ benefit|>\ paddleboarding\ pass\ benefits|—\ paddleboarding\ pass\ benefit|—\ paddleboarding\ pass\ benefits|–\ paddleboarding\ pass\ benefit|–\ paddleboarding\ pass\ benefits|enjoy\ paddleboarding\ pass\ benefit|enjoy\ paddleboarding\ pass\ benefits|enjoy\ paddleboarding\ pass\ benefit\ program|enjoy\ paddleboarding\ pass\ benefits\ program|get\ paddleboarding\ pass\ benefit|get\ paddleboarding\ pass\ benefits|get\ paddleboarding\ pass\ benefit\ program|get\ paddleboarding\ pass\ benefits\ program|receive\ paddleboarding\ pass\ benefit|receive\ paddleboarding\ pass\ benefits|receive\ paddleboarding\ pass\ benefit\ program|receive\ paddleboarding\ pass\ benefits\ program|offering\ paddleboarding\ pass\ benefit|offering\ paddleboarding\ pass\ benefits|offering\ paddleboarding\ pass\ benefit\ program|offering\ paddleboarding\ pass\ benefits\ program|providing\ paddleboarding\ pass\ benefit|providing\ paddleboarding\ pass\ benefits|providing\ paddleboarding\ pass\ benefit\ program|providing\ paddleboarding\ pass\ benefits\ program|featuring\ paddleboarding\ pass\ benefit|featuring\ paddleboarding\ pass\ benefits|featuring\ paddleboarding\ pass\ benefit\ program|featuring\ paddleboarding\ pass\ benefits\ program|paddleboarding\ pass\ benefit\ \&\ rewards|paddleboarding\ pass\ benefits\ \&\ rewards|paddleboarding\ pass\ benefit\ \+\ rewards|paddleboarding\ pass\ benefits\ \+\ rewards|paddleboarding\ pass\ benefit\ \&\ savings|paddleboarding\ pass\ benefits\ \&\ savings|paddleboarding\ pass\ benefit\ \+\ savings|paddleboarding\ pass\ benefits\ \+\ savings|paddleboarding\ pass\ benefit\ \&\ discounts|paddleboarding\ pass\ benefits\ \&\ discounts|paddleboarding\ pass\ benefit\ \+\ discounts|paddleboarding\ pass\ benefits\ \+\ discounts|‹paddleboarding\ pass\ benefit›|‹paddleboarding\ pass\ benefits›|„paddleboarding\ pass\ benefit“|„paddleboarding\ pass\ benefits“|〈paddleboarding\ pass\ benefit〉|〈paddleboarding\ pass\ benefits〉|​paddleboarding\ pass\ benefit|​paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit​|paddleboarding\ pass\ benefits​|⁠paddleboarding\ pass\ benefit|⁠paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit⁠|paddleboarding\ pass\ benefits⁠|﻿paddleboarding\ pass\ benefit|﻿paddleboarding\ pass\ benefits|paddleboarding\ pass\ benefit﻿|paddleboarding\ pass\ benefits﻿)[.!)]?$/.test(x));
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
