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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:azonto\ pass\ benefit|azonto\ pass\ benefit\ program|azonto\ pass\ provided\ benefit|azonto\ pass\ allowance\ benefit|azonto\ pass\ stipend\ benefit|azonto\ pass\ coverage\ benefit|azonto\ pass\ perk\ benefit\ program|azonto\ pass\ access\ benefit\ program|azonto\ pass\ benefit\ provided|employee\ azonto\ pass\ benefit|azonto\ pass\ benefit\ program\ provided|azonto\ pass\ benefits|azonto\ pass\ benefit\ included|azonto\ pass\ benefit\ package|includes\ azonto\ pass\ benefit|free\ azonto\ pass\ benefit|azonto\ pass\ benefit\-program|azonto\-pass\ benefit\-program|azonto\ pass\ benefit\ plan|azonto\ pass\ benefit\ offered|azonto\ pass\ benefits\ program|azonto\ pass\-benefit|azonto\-pass\ benefit|azonto\-pass\-benefit|azonto\ pass\-benefit\ program|azonto\ pass\ benefits\ package|employee\ azonto\ pass\ benefits|azonto\ pass\ benefits\ included|azonto\-pass\ benefits|azonto\ pass\ benefits\ plan|azonto\ pass\ benefits\ offered|includes\ azonto\ pass\ benefits|free\ azonto\ pass\ benefits|a\ azonto\ pass\ benefit|the\ azonto\ pass\ benefit|\(azonto\ pass\ benefit\)|azonto\ pass\ benefit\?|azonto\ pass\ benefit:|azonto\ pass\ benefits\ program\ provided|azonto–pass\ benefit|a\ azonto\ pass\ benefits|the\ azonto\ pass\ benefits|free\ azonto\ pass\ benefits\ program|includes\ azonto\ pass\ benefit\ program|free\ azonto\ pass\ benefit\ program|azonto\ pass\ benefit\ available|azonto\ pass\ benefits\ available|employee\ azonto\ pass\ benefits\ program|our\ azonto\ pass\ benefit|with\ azonto\ pass\ benefit|azonto\ pass–benefit|azonto\ pass\ benefit\ for\ employees|azonto\ pass\ benefits\ for\ employees|azonto\ pass\ benefit\ for\ all\ employees|azonto\ pass\ benefits\ for\ all\ employees|azonto\ pass\ benefit\ for\ staff|azonto\ pass\ benefits\ for\ staff|azonto\ pass\ benefit\ for\ all\ staff|azonto\ pass\ benefits\ for\ all\ staff|azonto—pass\ benefit|azonto\ pass—benefit|azonto—pass\ benefits|azonto\ pass—benefits|azonto–pass\ benefits|azonto\ pass–benefits|azonto\ pass\-benefits|azonto\-pass\-benefits|azonto\ pass\-benefits\ program|azonto\-pass\ benefits\ program|azonto\-pass\ benefit\ program|azonto\-pass\ benefit\ plan|azonto\-pass\ benefits\ plan|azonto\ pass\ benefit\ programs|azonto\ pass\ benefits\ programs|azonto\ pass\ benefits\-program|azonto–pass\ benefit\ program|azonto—pass\ benefit\ program|a\ azonto\ pass\ benefit\ program|the\ azonto\ pass\ benefit\ program|a\ azonto\ pass\ benefits\ program|azonto–pass–benefit|azonto–pass–benefits|azonto—pass—benefit|azonto\ pass\ benefit\ for\ team|azonto\ pass\ benefits\ for\ team|azonto\ pass\ benefit\ for\ the\ team|azonto\ pass\ benefits\ for\ the\ team|including\ azonto\ pass\ benefit|including\ azonto\ pass\ benefits|includes\ a\ azonto\ pass\ benefit|includes\ the\ azonto\ pass\ benefit|including\ a\ azonto\ pass\ benefit|including\ the\ azonto\ pass\ benefit|your\ azonto\ pass\ benefit|azonto\ pass\ benefit\ packages|azonto\ pass\ benefit\ plans|azonto\ pass\ benefits\ packages|azonto\ pass\ benefits\ plans|azonto\ pass\ benefit\ for\ everyone|azonto\ pass\ benefits\ for\ everyone|azonto\ pass\ benefit\ for\ members|azonto\ pass\ benefit\ for\ workers|azonto—pass—benefits|azonto\ pass\ benefit\ for\ team\ members|azonto\ pass\ benefits\ for\ team\ members|azonto\ pass\ benefit\ for\ the\ team\ members|azonto\ pass\ benefit\ for\ all\ team\ members|azonto\ pass\ benefit\ for\ colleagues|azonto\ pass\ benefits\ for\ colleagues|azonto\ pass\ benefit\ for\ teammates|azonto\ pass\ benefits\ for\ teammates|azonto\ pass\ benefits\ for\ workers|azonto\ pass\ benefit\ for\ all\ workers|azonto\ pass\ benefit\ for\ personnel|azonto\ pass\ benefits\ for\ personnel|azonto\ pass\ benefits\ for\ all\ workers|azonto\ pass\ benefit\ for\ all\ colleagues|azonto\ pass\ benefits\ for\ all\ colleagues|azonto\ pass\ benefit\ for\ all\ teammates|azonto\ pass\ benefits\ for\ all\ teammates|azonto\ pass\ benefit\ for\ all\ personnel|azonto\ pass\ benefits\ for\ all\ personnel|azonto\ pass\ benefits\ for\ all\ members|azonto\ pass\ benefit\ for\ all\ members|azonto\ pass\ benefit\ program\ for\ employees|azonto\ pass\ benefits\ program\ for\ employees|azonto\ pass\ benefit\ plan\ for\ staff|azonto\ pass\ benefits\ plan\ for\ staff|azonto\ pass\ benefit\ program\ for\ staff|azonto\ pass\ benefit\ plan\ for\ employees|azonto\ pass\ benefits\ program\ for\ staff|azonto\ pass\ benefits\ plan\ for\ employees|azonto\ pass\ benefit\ for\ our\ staff|azonto\ pass\ benefits\ for\ our\ staff|azonto\ pass\ benefit\ for\ our\ team|azonto\ pass\ benefits\ for\ our\ team|azonto\ pass\ benefit\ for\ our\ employees|employee\ azonto\ pass\ benefit\ program|employee\ azonto\ pass\ benefit\ plan|employees\ azonto\ pass\ benefit\ program|staff\ azonto\ pass\ benefit\ program|monthly\ azonto\ pass\ benefit|monthly\ azonto\ pass\ benefits|monthly\ azonto\ pass\ benefit\ program|monthly\ azonto\ pass\ benefits\ program|monthly\ azonto\ pass\ benefit\ plan|monthly\ azonto\ pass\ benefits\ plan|free\ azonto\ pass\ benefit\ plan|free\ azonto\ pass\ benefits\ plan|azonto\ pass\ benefit\ plan\ provided|azonto\ pass\ benefits\ plan\ provided|azonto\ pass\ benefit\ package\ provided|our\ azonto\ pass\ benefits|azonto\-pass\ benefit\ for\ staff|azonto\-pass\ benefits\ for\ staff|azonto\-pass\ benefit\ for\ employees|azonto\-pass\ benefit\ for\ team|azonto\-pass\ benefit\ for\ all\ employees|azonto\-pass\ benefit\ for\ all\ staff|azonto\ pass\ benefit\ for\ contractors|azonto\ pass\ benefits\ for\ contractors|azonto\ pass\ benefit\ scheme|azonto\ pass\ benefits\ scheme|a\ azonto\-pass\-benefit|a\ azonto\-pass\ benefit|a\ azonto\ pass\-benefit|the\ azonto\-pass\-benefit|the\ azonto\-pass\ benefits|the\ azonto\ pass\-benefits|the\ azonto\-pass\-benefits|azonto\-pass\ benefits\ programs|azonto\-pass\-benefits\ programs|azonto\ pass\-benefits\ programs|annual\ azonto\ pass\ benefit|annual\ azonto\ pass\ benefits|annual\ azonto\ pass\ benefit\ program|annual\ azonto\ pass\ benefit\ plan|azonto\ pass\ benefit\ for\ interns|azonto\ pass\ benefits\ for\ interns|azonto\ pass\ benefit\ program\ for\ interns|generous\ azonto\ pass\ benefit|generous\ azonto\ pass\ benefits|azonto\ pass\ benefit\ for\ you|azonto\ pass\ benefits\ for\ you|with\ a\ azonto\ pass\ benefit|with\ a\ azonto\ pass\ benefits|azonto\ pass\ benefit\ program\ for\ team|azonto\ pass\ benefits\ program\ for\ team|azonto\ pass\ benefit\ plan\ for\ team|azonto\ pass\ benefits\ plan\ for\ team|azonto\ pass\ benefit\ program\ for\ the\ team|azonto\ pass\ benefit\ plan\ for\ the\ team|azonto\ pass\ benefit\ program\ for\ our\ team|azonto\ pass\ benefit\ plan\ for\ our\ team|azonto\ pass\ benefit\ package\ for\ team|azonto\ pass\ benefits\ package\ for\ team|azonto\ pass\ benefit\ programs\ for\ team|azonto\ pass\ benefit\ plans\ for\ team|azonto\ pass\ benefit\ for\ new\ hires|azonto\ pass\ benefits\ for\ new\ hires|azonto\ pass\ benefit\ program\ for\ new\ hires|quarterly\ azonto\ pass\ benefit|quarterly\ azonto\ pass\ benefits|quarterly\ azonto\ pass\ benefit\ program|quarterly\ azonto\ pass\ benefit\ plan|azonto\ passs\ benefit|azonto\ passs\ benefits|azonto\ pass\ benefit\ monthly|azonto\ pass\ benefits\ monthly|wellness\ azonto\ pass\ benefit|azonto\ pass\ benefit\.\.\.|azonto\ pass\ benefit\ program\ for\ all\ employees|azonto\ pass\ benefit\ plan\ for\ all\ staff|azonto\ pass\ benefit\ package\ for\ employees|azonto\ pass\ benefit\ program\ for\ contractors|azonto\ pass\ benefit\ scheme\ for\ employees|azonto\ pass\ benefit\ available\ for\ employees|azonto\ pass\ benefit\ included\ for\ staff|azonto\ pass\ benefit\ stipend|azonto\ pass\ benefit\ of\ \$100|azonto\ pass\ benefits\ program\ for\ all\ employees|azonto\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ azonto\ pass\ benefit|free\ monthly\ azonto\ pass\ benefits|monthly\ free\ azonto\ pass\ benefit|free\ weekly\ azonto\ pass\ benefit|free\ annual\ azonto\ pass\ benefit|free\ quarterly\ azonto\ pass\ benefit|weekly\ azonto\ pass\ benefit|weekly\ azonto\ pass\ benefits|daily\ azonto\ pass\ benefit|daily\ azonto\ pass\ benefits|generous\ azonto\ pass\ benefit\ program|generous\ azonto\ pass\ benefits\ program|generous\ azonto\ pass\ benefit\ plan|generous\ azonto\ pass\ benefit\ package|monthly\ azonto\ pass\ benefit\ package|monthly\ azonto\ pass\ benefits\ package|annual\ azonto\ pass\ benefit\ package|quarterly\ azonto\ pass\ benefit\ package|weekly\ azonto\ pass\ benefit\ package|monthly\ azonto\ pass\ stipend\ benefit|azonto\ pass\ benefit\ entitlement|azonto\ pass\ benefits\ entitlement|azonto\ pass\ benefit\ offer|azonto\ pass\ benefits\ offer|azonto\ pass\ benefit\ perk|azonto\ pass\ benefits\ perk|azonto\ pass\ benefit\ available\ for\ staff|azonto\ pass\ benefit\ \(included\)|azonto\ pass\ benefits\ \(included\)|free\ azonto\ pass\ benefit\ for\ staff|free\ azonto\ pass\ benefits\ for\ staff|free\ azonto\ pass\ benefit\ for\ employees|free\ azonto\ pass\ benefits\ for\ employees|free\ azonto\ pass\ benefit\ for\ team|free\ azonto\ pass\ benefit\ for\ all\ staff|free\ azonto\ pass\ benefit\ for\ our\ staff|free\ azonto\ pass\ benefit\ for\ our\ team|our\ azonto\ pass\ benefit\ program|our\ azonto\ pass\ benefits\ program|our\ azonto\ pass\ benefit\ plan|our\ azonto\ pass\ benefits\ plan|our\ azonto\ pass\ benefit\ package|our\ azonto\ pass\ benefits\ package|your\ azonto\ pass\ benefit\ program|your\ azonto\ pass\ benefit\ plan|azonto\ pass\ benefit\ for\ remote\ staff|azonto\ pass\ benefits\ for\ remote\ staff|azonto\ pass\ benefit\ for\ remote\ employees|azonto\ pass\ benefits\ for\ remote\ employees|azonto\ pass\ benefit\ for\ remote\ team|azonto\ pass\ benefit\ for\ remote\ workers|azonto\ pass\ benefit\ for\ remote\ team\ members|remote\ azonto\ pass\ benefit|remote\ azonto\ pass\ benefits|remote\ azonto\ pass\ benefit\ program|azonto\ pass\ benefit\ for\ hybrid\ staff|azonto\ pass\ benefit\ for\ hybrid\ employees|hybrid\ azonto\ pass\ benefit|azonto\ pass\ benefit\ for\ on\-site\ staff|staff\ azonto\ pass\ benefit|staff\ azonto\ pass\ benefits|azonto\ pass\ benefit\ schemes|azonto\ pass\ benefits\ schemes|azonto\ pass\ benefit\ of\ \$50|azonto\ pass\ benefits\ of\ \$50|azonto\ pass\ benefit\ of\ \$25|azonto\ pass\ benefit\ of\ \$200|monthly\ free\ azonto\ pass\ benefits|free\ monthly\ azonto\ pass\ benefit\ program|with\ azonto\ pass\ benefits|with\ the\ azonto\ pass\ benefit|with\ the\ azonto\ pass\ benefits|our\ azonto\ pass\ benefit\ for\ staff|our\ azonto\ pass\ benefits\ for\ staff|our\ azonto\ pass\ benefit\ for\ employees|our\ azonto\ pass\ benefit\ for\ team|your\ azonto\ pass\ benefit\ for\ staff|azonto\ pass\ benefits\ provided|azonto\ pass\ benefit\ provided\ for\ staff|weekly\ azonto\ pass\ benefit\ program|weekly\ azonto\ pass\ benefits\ program|weekly\ azonto\ pass\ benefit\ plan|daily\ azonto\ pass\ benefit\ program|azonto\ pass\ benefit\ for\ part\-timers|azonto\ pass\ benefits\ for\ part\-timers|azonto\ pass\ benefit\ for\ part\-time\ staff|azonto\ pass\ benefit\ for\ full\-time\ staff|complimentary\ azonto\ pass\ benefit|complimentary\ azonto\ pass\ benefits|azonto\ pass\ benefit\ for\ vendors|azonto\ pass\ benefits\ for\ vendors|azonto\ pass\ benefit\ onsite|azonto\ pass\ benefits\ onsite|azonto\ pass\ benefit\ on\-site|azonto\ pass\ benefit\ for\ seasonal\ staff|azonto\ pass\ benefits\ for\ seasonal\ staff|azonto\ pass\ benefit\ for\ temporary\ staff|azonto\ pass\ benefits\ for\ temporary\ staff|azonto\ pass\ benefit\ for\ contract\ staff|azonto\ pass\ benefits\ for\ contract\ staff|azonto\ pass\ benefits\ for\ on\-site\ staff|azonto\ pass\ benefits\ for\ on\-site\ employees|azonto\ pass\ benefits\ for\ hybrid\ staff|azonto\ pass\ benefits\ for\ hybrid\ employees|azonto\ pass\ benefit\ for\ hybrid\ team|azonto\ pass\ benefits\ for\ hybrid\ team|azonto\ pass\ benefits\ for\ remote\ workers|azonto\ pass\ benefit\ for\ on\-site\ team|azonto\ pass\ benefits\ for\ on\-site\ team|azonto\ pass\ benefit\ for\ on\-site\ workers|azonto\ pass\ benefits\ for\ on\-site\ workers|azonto\ pass\ benefit\ included\ for\ everyone|azonto\ pass\ benefits\ included\ for\ everyone|azonto\ pass\ benefit\ \(free\)|azonto\ pass\ benefits\ \(free\)|azonto\ pass\ benefit\ for\ seasonal\ employees|azonto\ pass\ benefit\ for\ temporary\ employees|seasonal\ azonto\ pass\ benefit|temporary\ azonto\ pass\ benefit|azonto\ pass\ benefit\ for\ seasonal\ workers|azonto\ pass\ benefits\ for\ seasonal\ workers|azonto\ pass\ benefit\ for\ contract\ workers|azonto\ pass\ benefits\ for\ contract\ workers|azonto\ pass\ benefit\ for\ hybrid\ workers|azonto\ pass\ benefits\ for\ hybrid\ workers|azonto\ pass\ benefit\ options|azonto\ pass\ benefits\ options|azonto\ pass\ benefit\ option|azonto\ pass\ benefit\ for\ volunteers|azonto\ pass\ benefits\ for\ volunteers|azonto\ pass\ benefits\?|azonto\ pass\ benefits:|azonto\ pass\ benefits\.|azonto\ pass\ benefits!|azonto\ pass\ benefits\)|azonto\ pass\ benefit\ included\ for\ all|employees\ azonto\ pass\ benefit|employees\ azonto\ pass\ benefits|a\ azonto\ pass\ benefit\ for\ employees|a\ azonto\ pass\ benefit\ for\ staff|the\ azonto\ pass\ benefit\ for\ employees|the\ azonto\ pass\ benefit\ for\ staff|azonto\ pass\ benefit\ for\ the\ whole\ team|azonto\ pass\ benefits\ for\ the\ whole\ team|azonto\ pass\ benefit\ for\ everybody|azonto\ pass\ benefits\ for\ everybody|paid\ azonto\ pass\ benefit|paid\ azonto\ pass\ benefits|azonto\ pass\ benefit\ reimbursement|azonto\ pass\ benefits\ reimbursement|azonto\ pass\ benefit\ for\ new\ staff|azonto\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ azonto\ pass\ benefit|includes\ generous\ azonto\ pass\ benefit|azonto\ pass\ benefit\ for\ new\ employees|azonto\ pass\ benefits\ for\ new\ employees|azonto\ pass\ benefit\ for\ all|azonto\ pass\ benefits\ for\ all|azonto\ pass\ benefit\ for\ the\ staff|azonto\ pass\ benefits\ for\ the\ staff|azonto\ pass\ benefit\ for\ the\ employees|azonto\ pass\ benefits\ for\ the\ employees|azonto\ pass\ benefit\ for\ people|azonto\ pass\ benefits\ for\ people|azonto\ pass\ benefit\ for\ the\ office|azonto\ pass\ benefits\ for\ the\ office|offers\ azonto\ pass\ benefit|offers\ azonto\ pass\ benefits|azonto\ pass\ benefit\ at\ no\ cost|azonto\ pass\ benefits\ at\ no\ cost|azonto\ pass\ benefit\ annually|azonto\ pass\ benefits\ annually|azonto\ pass\ benefit\ yearly|azonto\ pass\ benefits\ yearly|azonto\ pass\ benefit\ for\ staff\ members|azonto\ pass\ benefits\ for\ staff\ members|azonto\ pass\ benefit\ of\ \$75|azonto\ pass\ benefit\ of\ \$150|azonto\ pass\ benefit\ of\ \$1000|yearly\ azonto\ pass\ benefit|yearly\ azonto\ pass\ benefits|we\ offer\ a\ azonto\ pass\ benefit|we\ offer\ azonto\ pass\ benefit|azonto\ pass\ benefit\ applies|azonto\ pass\ benefits\ apply|azonto\ pass\ benefit\ eligibility|azonto\ pass\ benefits\ eligibility|azonto\ pass\ benefit\ for\ freelancers|azonto\ pass\ benefits\ for\ freelancers|azonto\ pass\ benefit\ for\ gig\ workers|azonto\ pass\ benefit\ for\ shift\ workers|azonto\ pass\ benefit\ for\ night\ staff|azonto\ pass\ benefit\ for\ weekend\ staff|azonto\ pass\ benefit\ for\ hourly\ staff|azonto\ pass\ benefit\ for\ managers|azonto\ pass\ benefit\ for\ directors|azonto\ pass\ benefit\ for\ drivers|azonto\ pass\ benefit\ for\ nurses|azonto\ pass\ benefit\ for\ trainees|azonto\ pass\ benefit\ for\ part\-time\ workers|azonto\ pass\ benefits\ for\ part\-time\ workers|azonto\ pass\ benefit\ for\ full\-time\ workers|azonto\ pass\ benefits\ for\ full\-time\ workers|azonto\ pass\ benefit\ for\ our\ contractors|azonto\ pass\ benefits\ for\ our\ contractors|azonto\ pass\ benefit\ of\ \$250|azonto\ pass\ benefit\ of\ \$300|azonto\ pass\ benefit\ worth\ \$100|azonto\ pass\ benefit\ worth\ \$500|azonto\ pass\ benefit\ up\ to\ \$100|azonto\ pass\ benefits\ up\ to\ \$100|azonto\ pass\ benefit\ \(monthly\)|azonto\ pass\ benefits\ \(monthly\)|azonto\ pass\ benefit\ \(remote\)|azonto\ pass\ benefit\ \(for\ employees\)|azonto\ pass\ benefit\ subsidy|azonto\ pass\ benefit\ discount|azonto\ pass\ benefit\ voucher|subsidized\ azonto\ pass\ benefit|subsidized\ azonto\ pass\ benefits|company\ azonto\ pass\ benefit|company\ azonto\ pass\ benefits|azonto\ pass\ benefit\ –\ program|azonto\ pass\ benefit\ –\ included|azonto\ pass\ benefit!!|azonto\ pass\ benefits!!|azonto\ pass\ benefit!\?|azonto\ pass\ benefit\ for\ students|azonto\ pass\ benefits\ for\ students|azonto\ pass\ benefit\ for\ learners|azonto\ pass\ benefits\ for\ learners|azonto\ pass\ benefit\ for\ pupils|azonto\ pass\ benefit\ for\ teachers|azonto\ pass\ benefit\ for\ parents|azonto\ pass\ benefit\ for\ graduates|azonto\ pass\ benefit\ for\ alumni|azonto\ pass\ benefit\ for\ a\ student|student\ azonto\ pass\ benefit|student\ azonto\ pass\ benefits|azonto\ pass\ benefit\ credit|azonto\ pass\ benefits\ credit|azonto\ pass\ benefit\ credits|azonto\ pass\ benefit\ worth\ \$250|azonto\ pass\ benefits\ worth\ \$250|azonto\ pass\ benefit\ worth\ \$50|azonto\ pass\ benefit\ worth\ \$200|azonto\ pass\ benefit\ worth\ \$75|azonto\ pass\ benefit\ worth\ \$150|azonto\ pass\ benefit\ of\ \$500|azonto\ pass\ benefits\ of\ \$500|azonto\ pass\ benefit\ up\ to\ \$250|azonto\ pass\ benefits\ up\ to\ \$250|azonto\ pass\ benefit\ allowance|azonto\ pass\ benefits\ allowance|azonto\ pass\ benefit\ cashback|azonto\ pass\ benefit\ rebate|azonto\ pass\ benefit\ refund|azonto\ pass\ benefit\-programs|azonto\ pass\ benefits\-programs|azonto\ pass\ benefit\-plans|azonto\ pass\ benefit\-packages|azonto\ pass\ benefit–program|azonto\ pass\ benefit–programs|azonto\ pass\ benefit–plan|azonto\ pass\ benefit–plans|azonto\ pass\ benefit–package|azonto\ pass\ benefit–packages|azonto\ pass\ benefits–program|azonto\ pass\ benefits–programs|azonto\ pass\ benefit—program|azonto\ pass\ benefit—programs|azonto\ pass\ benefit—plan|azonto\ pass\ benefit—package|azonto\ pass\ benefit\ \(staff\)|azonto\ pass\ benefits\ \(staff\)|azonto\ pass\ benefit\ \(employees\)|azonto\ pass\ benefit\ \(team\)|azonto\ pass\ benefit\ \(all\ staff\)|azonto\ pass\ benefit\ \(everyone\)|azonto\ pass\ benefit\ \(for\ staff\)|no\ azonto\ pass\ benefit|no\ azonto\ pass\ benefits|azonto\ pass\ benefit\ policy|azonto\ pass\ benefits\ policy|azonto\ pass\ benefit\ policies|azonto\ pass\ benefits–plan|azonto\ pass\ benefits–plans|azonto\ pass\ benefits–package|azonto\ pass\ benefits–packages|azonto\ pass\ benefits—program|azonto\ pass\ benefits—programs|azonto\ pass\ benefits—plan|azonto\ pass\ benefits—plans|azonto\ pass\ benefits—package|azonto\ pass\ benefits—packages|azonto\ pass\ benefit—plans|azonto\ pass\ benefit—packages|azonto\ pass\ benefit\-perk|azonto\ pass\ benefit\-perks|azonto\ pass\ benefits\-perk|azonto\ pass\ benefit\-scheme|azonto\ pass\ benefit\-schemes|azonto\ pass\ benefit\-option|azonto\ pass\ benefit\-options|azonto\ pass\ benefit\-policy|azonto\ pass\ benefit\-policies|azonto\ pass\ benefit\-entitlement|azonto\ pass\ benefit\-reimbursement|azonto\ pass\ benefit\-stipend|azonto\ pass\ benefit\-allowance|a\ azonto\ pass\ benefit\ plan|a\ azonto\ pass\ benefit\ plans|a\ azonto\ pass\ benefit\ package|a\ azonto\ pass\ benefit\ packages|a\ azonto\ pass\ benefits\ plan|a\ azonto\ pass\ benefits\ package|a\ azonto\ pass\ benefit\ perk|a\ azonto\ pass\ benefit\ scheme|a\ azonto\ pass\ benefit\ policy|the\ azonto\ pass\ benefit\ plan|the\ azonto\ pass\ benefit\ package|the\ azonto\ pass\ benefits\ plan|the\ azonto\ pass\ benefits\ package|the\ azonto\ pass\ benefit\ perk|the\ azonto\ pass\ benefit\ scheme|azonto\ pass\ benefit\ today|azonto\ pass\ benefits\ today|azonto\ pass\ benefit\ now|azonto\ pass\ benefits\ now|azonto\ pass\ benefit\ plan\ today|azonto\ pass\ benefit\ program\ today|azonto\ pass\ benefit\ of\ \$400|azonto\ pass\ benefits\ of\ \$400|azonto\ pass\ benefit\ worth\ \$400|azonto\ pass\ benefits\ worth\ \$400|azonto\ pass\ benefit\ up\ to\ \$400|azonto\ pass\ benefits\ up\ to\ \$400|azonto\ pass\ benefit\ of\ \$600|azonto\ pass\ benefits\ of\ \$600|azonto\ pass\ benefit\ worth\ \$600|azonto\ pass\ benefits\ worth\ \$600|azonto\ pass\ benefit\ up\ to\ \$600|azonto\ pass\ benefits\ up\ to\ \$600|azonto\ pass\ benefit\ of\ \$800|azonto\ pass\ benefits\ of\ \$800|azonto\ pass\ benefit\ worth\ \$800|azonto\ pass\ benefits\ worth\ \$800|azonto\ pass\ benefit\ up\ to\ \$800|azonto\ pass\ benefits\ up\ to\ \$800|azonto\ pass\ benefit\ for\ dads|azonto\ pass\ benefits\ for\ dads|azonto\ pass\ benefit\ for\ fathers|azonto\ pass\ benefits\ for\ fathers|azonto\ pass\ benefits\ for\ parents|azonto\ pass\ benefit\ for\ crew|azonto\ pass\ benefits\ for\ crew|azonto\ pass\ benefit\ for\ aides|azonto\ pass\ benefits\ for\ aides|azonto\ pass\ benefit\ for\ temps|azonto\ pass\ benefits\ for\ temps|azonto\ pass\ benefit\ for\ helpers|azonto\ pass\ benefits\ for\ helpers|azonto\ pass\ benefit\ for\ apprentices|azonto\ pass\ benefits\ for\ apprentices|azonto\ pass\ benefit\ for\ applicants|azonto\ pass\ benefits\ for\ applicants|azonto\ pass\ benefit\ for\ candidates|azonto\ pass\ benefits\ for\ candidates|azonto\ pass\ benefit\ for\ executives|azonto\ pass\ benefits\ for\ executives|azonto\ pass\ benefit\ bonus|azonto\ pass\ benefits\ bonus|azonto\ pass\ benefit\ grant|azonto\ pass\ benefits\ grant|azonto\ pass\ benefit\ points|azonto\ pass\ benefits\ points|azonto\ pass\ benefit\ reward|azonto\ pass\ benefits\ reward|azonto\ pass\ benefit\ coverage|azonto\ pass\ benefits\ coverage|azonto\ pass\ benefit\ fund|azonto\ pass\ benefits\ fund|azonto\ pass\ benefit\ support|azonto\ pass\ benefits\ support|additional\ azonto\ pass\ benefit|additional\ azonto\ pass\ benefits|extra\ azonto\ pass\ benefit|extra\ azonto\ pass\ benefits|azonto\ pass\ benefit\ \$400|azonto\ pass\ benefits\ \$400|azonto\ pass\ benefit\ \$600|azonto\ pass\ benefits\ \$600|azonto\ pass\ benefit\ \$800|azonto\ pass\ benefits\ \$800|azonto\ pass\ benefit\ \$900|azonto\ pass\ benefits\ \$900|azonto\ pass\ benefit\ of\ \$900|azonto\ pass\ benefits\ of\ \$900|azonto\ pass\ benefit\ worth\ \$900|azonto\ pass\ benefits\ worth\ \$900|azonto\ pass\ benefit\ up\ to\ \$900|azonto\ pass\ benefits\ up\ to\ \$900|azonto\ pass\ benefit\ for\ moms|azonto\ pass\ benefits\ for\ moms|azonto\ pass\ benefit\ for\ mothers|azonto\ pass\ benefits\ for\ mothers|azonto\ pass\ benefit\ for\ kids|azonto\ pass\ benefits\ for\ kids|azonto\ pass\ benefit\ for\ children|azonto\ pass\ benefits\ for\ children|azonto\ pass\ benefit\ for\ seniors|azonto\ pass\ benefits\ for\ seniors|azonto\ pass\ benefit\ for\ retirees|azonto\ pass\ benefits\ for\ retirees|azonto\ pass\ benefit\ for\ veterans|azonto\ pass\ benefits\ for\ veterans|azonto\ pass\ benefit\ for\ spouses|azonto\ pass\ benefits\ for\ spouses|azonto\ pass\ benefit\ for\ partners|azonto\ pass\ benefits\ for\ partners|azonto\ pass\ benefit\ for\ families|azonto\ pass\ benefits\ for\ families|azonto\ pass\ benefit\ for\ dependents|azonto\ pass\ benefits\ for\ dependents|azonto\ pass\ benefit\ card|azonto\ pass\ benefits\ card|azonto\ pass\ benefit\ pass|azonto\ pass\ benefits\ pass|azonto\ pass\ benefit\ access|azonto\ pass\ benefits\ access|azonto\ pass\ benefit\ entry|azonto\ pass\ benefits\ entry|azonto\ pass\ benefit\ \$1000|azonto\ pass\ benefits\ \$1000|azonto\ pass\ benefit\ worth\ \$1000|azonto\ pass\ benefits\ worth\ \$1000|azonto\ pass\ benefit\ up\ to\ \$1000|azonto\ pass\ benefits\ up\ to\ \$1000|azonto\ pass\ benefit\ \$125|azonto\ pass\ benefits\ \$125|azonto\ pass\ benefit\ \$175|azonto\ pass\ benefits\ \$175|azonto\ pass\ benefit\ for\ grandparents|azonto\ pass\ benefits\ for\ grandparents|azonto\ pass\ benefit\ for\ toddlers|azonto\ pass\ benefits\ for\ toddlers|azonto\ pass\ benefit\ for\ infants|azonto\ pass\ benefits\ for\ infants|azonto\ pass\ benefit\ for\ babies|azonto\ pass\ benefits\ for\ babies|azonto\ pass\ benefit\ for\ teens|azonto\ pass\ benefits\ for\ teens|azonto\ pass\ benefit\ for\ teenagers|azonto\ pass\ benefits\ for\ teenagers|azonto\ pass\ benefit\ for\ adults|azonto\ pass\ benefits\ for\ adults|azonto\ pass\ benefit\ for\ women|azonto\ pass\ benefits\ for\ women|azonto\ pass\ benefit\ for\ men|azonto\ pass\ benefits\ for\ men|azonto\ pass\ benefit\ for\ girls|azonto\ pass\ benefits\ for\ girls|azonto\ pass\ benefit\ for\ boys|azonto\ pass\ benefits\ for\ boys|azonto\ pass\ benefit\ ticket|azonto\ pass\ benefits\ ticket|azonto\ pass\ benefits\ voucher|azonto\ pass\ benefit\ membership|azonto\ pass\ benefits\ membership|azonto\ pass\ benefit\ subscription|azonto\ pass\ benefits\ subscription|azonto\ pass\ benefit\ \$1500|azonto\ pass\ benefits\ \$1500|azonto\ pass\ benefit\ worth\ \$1500|azonto\ pass\ benefits\ worth\ \$1500|azonto\ pass\ benefit\ up\ to\ \$1500|azonto\ pass\ benefits\ up\ to\ \$1500|azonto\ pass\ benefit\ \$225|azonto\ pass\ benefits\ \$225|azonto\ pass\ benefit\ \$275|azonto\ pass\ benefits\ \$275|azonto\ pass\ benefit\ is\ included|azonto\ pass\ benefits\ are\ included|azonto\ pass\ benefit\ is\ provided|azonto\ pass\ benefits\ are\ provided|azonto\ pass\ benefit\ \-\ included|azonto\ pass\ benefits\ \-\ included|azonto\ pass\ benefit\ \-\ provided|azonto\ pass\ benefits\ \-\ provided|a\ monthly\ azonto\ pass\ benefit|a\ monthly\ azonto\ pass\ benefits|the\ monthly\ azonto\ pass\ benefit|azonto\ pass\ benefit\ per\ month|azonto\ pass\ benefits\ per\ month|azonto\ pass\ benefit\ per\ year|azonto\ pass\ benefits\ per\ year|azonto\ pass\ benefit\ \(worth\ \$100\)|azonto\ pass\ benefits\ \(worth\ \$100\)|azonto\ pass\ benefit\ \&\ more|azonto\ pass\ benefits\ \&\ more|azonto\ pass\ benefit\ from\ day\ one|azonto\ pass\ benefits\ from\ day\ one|azonto\ pass\ benefit\ for\ every\ employee|azonto\ pass\ benefits\ for\ every\ employee|azonto\ pass\ benefit\ for\ each\ employee|azonto\ pass\ benefits\ for\ each\ employee|azonto\ pass\ benefit\ for\ every\ worker|azonto\ pass\ benefits\ for\ every\ worker|azonto\ pass\ benefit\ for\ each\ worker|azonto\ pass\ benefits\ for\ each\ worker|azonto\ pass\ benefit\ for\ employee|azonto\ pass\ benefits\ for\ employee|azonto\ pass\ benefit\ for\ worker|azonto\ pass\ benefits\ for\ worker|azonto\ pass\ benefit\ for\ all\ the\ staff|azonto\ pass\ benefits\ for\ all\ the\ staff|azonto\ pass\ benefit\ for\ all\ the\ employees|azonto\ pass\ benefits\ for\ all\ the\ employees|azonto\ pass\ benefit\ perks|azonto\ pass\ benefits\ perks|azonto\ pass\ benefit\ weekly|azonto\ pass\ benefits\ weekly|azonto\ pass\ benefit\ \$700|azonto\ pass\ benefits\ \$700|azonto\ pass\ benefit\ \$500|azonto\ pass\ benefits\ \$500|azonto\ pass\ benefit\ worth\ \$950|azonto\ pass\ benefits\ worth\ \$950|azonto\ pass\ benefit\ worth\ \$700|azonto\ pass\ benefits\ worth\ \$700|azonto\ pass\ benefit\ up\ to\ \$700|azonto\ pass\ benefits\ up\ to\ \$700|azonto\ pass\ benefit\ for\ sons|azonto\ pass\ benefits\ for\ sons|azonto\ pass\ benefit\ for\ daughters|azonto\ pass\ benefits\ for\ daughters|azonto\ pass\ benefit\ for\ siblings|azonto\ pass\ benefits\ for\ siblings|azonto\ pass\ benefit\ for\ brothers|azonto\ pass\ benefits\ for\ brothers|azonto\ pass\ benefit\ for\ sisters|azonto\ pass\ benefits\ for\ sisters|azonto\ pass\ benefit\ for\ husbands|azonto\ pass\ benefits\ for\ husbands|azonto\ pass\ benefit\ for\ wives|azonto\ pass\ benefits\ for\ wives|azonto\ pass\ benefit\ for\ grandchildren|azonto\ pass\ benefits\ for\ grandchildren|azonto\ pass\ benefit\ for\ nieces|azonto\ pass\ benefits\ for\ nieces|azonto\ pass\ benefit\ for\ nephews|azonto\ pass\ benefits\ for\ nephews|azonto\ pass\ benefit\ for\ uncles|azonto\ pass\ benefits\ for\ uncles|azonto\ pass\ benefit\ for\ aunts|azonto\ pass\ benefits\ for\ aunts|azonto\ pass\ benefit\ for\ cousins|azonto\ pass\ benefits\ for\ cousins|azonto\ pass\ benefit\ wallet|azonto\ pass\ benefits\ wallet|azonto\ pass\ benefit\ gift|azonto\ pass\ benefits\ gift|azonto\ pass\ benefit\ coupon|azonto\ pass\ benefits\ coupon|azonto\ pass\ benefit\ deal|azonto\ pass\ benefits\ deal|azonto\ pass\ benefit\ credit\ card|azonto\ pass\ benefits\ credit\ card|azonto\ pass\ benefit\ gift\ card|azonto\ pass\ benefits\ gift\ card|azonto\ pass\ benefit\ \$2000|azonto\ pass\ benefits\ \$2000|azonto\ pass\ benefit\ worth\ \$2000|azonto\ pass\ benefits\ worth\ \$2000|azonto\ pass\ benefit\ up\ to\ \$2000|azonto\ pass\ benefits\ up\ to\ \$2000|azonto\ pass\ benefit\ \$325|azonto\ pass\ benefits\ \$325|azonto\ pass\ benefit\ \$375|azonto\ pass\ benefits\ \$375|azonto\ pass\ benefit…|azonto\ pass\ benefits…|azonto\ pass\ benefit\ …|azonto\ pass\ benefits\ …|azonto\ pass\ benefit\-|azonto\ pass\ benefits\-|azonto\ pass\ benefit\ \-|azonto\ pass\ benefits\ \-|azonto\ pass\ benefit–|azonto\ pass\ benefits–|azonto\ pass\ benefit—|azonto\ pass\ benefits—|azonto\ pass\ benefit\ wallet\ for\ employees|azonto\ pass\ benefits\ wallet\ for\ employees|azonto\ pass\ benefit\ wallet\ for\ staff|azonto\ pass\ benefits\ wallet\ for\ staff|azonto\ pass\ benefit\ for\ in\-laws|azonto\ pass\ benefits\ for\ in\-laws|azonto\ pass\ benefit\ for\ stepchildren|azonto\ pass\ benefits\ for\ stepchildren|azonto\ pass\ benefit\ for\ stepkids|azonto\ pass\ benefits\ for\ stepkids|azonto\ pass\ benefit\ for\ foster\ children|azonto\ pass\ benefits\ for\ foster\ children|azonto\ pass\ benefit\ for\ adopted\ children|azonto\ pass\ benefits\ for\ adopted\ children|azonto\ pass\ benefit\ for\ godchildren|azonto\ pass\ benefits\ for\ godchildren|azonto\ pass\ benefit\ for\ grandsons|azonto\ pass\ benefits\ for\ grandsons|azonto\ pass\ benefit\ for\ granddaughters|azonto\ pass\ benefits\ for\ granddaughters|azonto\ pass\ benefit\ for\ great\-grandchildren|azonto\ pass\ benefits\ for\ great\-grandchildren|azonto\ pass\ benefit\ for\ parents\-in\-law|azonto\ pass\ benefits\ for\ parents\-in\-law|azonto\ pass\ benefit\ for\ mothers\-in\-law|azonto\ pass\ benefits\ for\ mothers\-in\-law|azonto\ pass\ benefit\ for\ fathers\-in\-law|azonto\ pass\ benefits\ for\ fathers\-in\-law|azonto\ pass\ benefit\ for\ sisters\-in\-law|azonto\ pass\ benefits\ for\ sisters\-in\-law|azonto\ pass\ benefit\ for\ brothers\-in\-law|azonto\ pass\ benefits\ for\ brothers\-in\-law|azonto\ pass\ benefit\ check|azonto\ pass\ benefits\ check|azonto\ pass\ benefit\ payout|azonto\ pass\ benefits\ payout|azonto\ pass\ benefit\ app|azonto\ pass\ benefits\ app|azonto\ pass\ benefit\ portal|azonto\ pass\ benefits\ portal|azonto\ pass\ benefit\ account|azonto\ pass\ benefits\ account|azonto\ pass\ benefit\ balance|azonto\ pass\ benefits\ balance|azonto\ pass\ benefit\ \$2500|azonto\ pass\ benefits\ \$2500|azonto\ pass\ benefit\ worth\ \$2500|azonto\ pass\ benefits\ worth\ \$2500|azonto\ pass\ benefit\ up\ to\ \$2500|azonto\ pass\ benefits\ up\ to\ \$2500|azonto\ pass\ benefit\ \$100|azonto\ pass\ benefits\ \$100|azonto\ pass\ benefit\ \$425|azonto\ pass\ benefits\ \$425|azonto\ pass\ benefit\ \$475|azonto\ pass\ benefits\ \$475|azonto\ pass\ benefit\ each\ month|azonto\ pass\ benefits\ each\ month|azonto\ pass\ benefit\ every\ month|azonto\ pass\ benefits\ every\ month|azonto\ pass\ benefit\ each\ year|azonto\ pass\ benefits\ each\ year|azonto\ pass\ benefit\ every\ year|azonto\ pass\ benefits\ every\ year|azonto\ pass\ benefit\ each\ week|azonto\ pass\ benefits\ each\ week|azonto\ pass\ benefit\ every\ week|azonto\ pass\ benefits\ every\ week|azonto\ pass\ benefit\ each\ day|azonto\ pass\ benefits\ each\ day|azonto\ pass\ benefit\ every\ day|azonto\ pass\ benefits\ every\ day|azonto\ pass\ benefit\ per\ week|azonto\ pass\ benefits\ per\ week|azonto\ pass\ benefit\ per\ day|azonto\ pass\ benefits\ per\ day|azonto\ pass\ benefit;|azonto\ pass\ benefits;|azonto\ pass\ benefit,|azonto\ pass\ benefits,|azonto\ pass\ benefit\ check\ for\ employees|azonto\ pass\ benefits\ check\ for\ employees|azonto\ pass\ benefit\ account\ for\ staff|azonto\ pass\ benefits\ account\ for\ staff|free\ azonto\ pass\ benefits\ for\ all\ staff|free\ azonto\ pass\ benefit\ for\ all\ employees|free\ azonto\ pass\ benefits\ for\ all\ employees|free\ azonto\ pass\ benefits\ for\ team|free\ azonto\ pass\ benefit\ for\ volunteers|free\ azonto\ pass\ benefits\ for\ volunteers|free\ azonto\ pass\ benefit\ for\ workers|free\ azonto\ pass\ benefits\ for\ workers|free\ azonto\ pass\ benefit\ for\ everyone|free\ azonto\ pass\ benefits\ for\ everyone|free\ azonto\ pass\ benefit\ for\ team\ members|free\ azonto\ pass\ benefits\ for\ team\ members|free\ azonto\ pass\ benefit\ for\ colleagues|free\ azonto\ pass\ benefits\ for\ colleagues|includes\ azonto\ pass\ benefit\ for\ staff|includes\ azonto\ pass\ benefits\ for\ staff|includes\ azonto\ pass\ benefit\ for\ employees|includes\ azonto\ pass\ benefits\ for\ employees|includes\ azonto\ pass\ benefit\ for\ all\ staff|includes\ azonto\ pass\ benefits\ for\ all\ staff|includes\ azonto\ pass\ benefit\ for\ all\ employees|includes\ azonto\ pass\ benefits\ for\ all\ employees|includes\ azonto\ pass\ benefit\ for\ team|includes\ azonto\ pass\ benefits\ for\ team|includes\ azonto\ pass\ benefit\ for\ volunteers|includes\ azonto\ pass\ benefits\ for\ volunteers|includes\ azonto\ pass\ benefit\ for\ workers|includes\ azonto\ pass\ benefits\ for\ workers|includes\ azonto\ pass\ benefit\ for\ everyone|includes\ azonto\ pass\ benefits\ for\ everyone|includes\ azonto\ pass\ benefit\ for\ team\ members|includes\ azonto\ pass\ benefits\ for\ team\ members|includes\ azonto\ pass\ benefit\ for\ colleagues|includes\ azonto\ pass\ benefits\ for\ colleagues|with\ azonto\ pass\ benefit\ for\ staff|with\ azonto\ pass\ benefits\ for\ staff|with\ azonto\ pass\ benefit\ for\ employees|with\ azonto\ pass\ benefits\ for\ employees|with\ azonto\ pass\ benefit\ for\ all\ staff|with\ azonto\ pass\ benefits\ for\ all\ staff|with\ azonto\ pass\ benefit\ for\ all\ employees|with\ azonto\ pass\ benefits\ for\ all\ employees|with\ azonto\ pass\ benefit\ for\ team|with\ azonto\ pass\ benefits\ for\ team|with\ azonto\ pass\ benefit\ for\ volunteers|with\ azonto\ pass\ benefits\ for\ volunteers|with\ azonto\ pass\ benefit\ for\ workers|with\ azonto\ pass\ benefits\ for\ workers|with\ azonto\ pass\ benefit\ for\ everyone|with\ azonto\ pass\ benefits\ for\ everyone|with\ azonto\ pass\ benefit\ for\ team\ members|with\ azonto\ pass\ benefits\ for\ team\ members|with\ azonto\ pass\ benefit\ for\ colleagues|with\ azonto\ pass\ benefits\ for\ colleagues|our\ azonto\ pass\ benefits\ for\ employees|our\ azonto\ pass\ benefit\ for\ all\ staff|our\ azonto\ pass\ benefits\ for\ all\ staff|our\ azonto\ pass\ benefit\ for\ all\ employees|our\ azonto\ pass\ benefits\ for\ all\ employees|our\ azonto\ pass\ benefits\ for\ team|our\ azonto\ pass\ benefit\ for\ volunteers|our\ azonto\ pass\ benefits\ for\ volunteers|our\ azonto\ pass\ benefit\ for\ workers|our\ azonto\ pass\ benefits\ for\ workers|our\ azonto\ pass\ benefit\ for\ everyone|our\ azonto\ pass\ benefits\ for\ everyone|our\ azonto\ pass\ benefit\ for\ team\ members|our\ azonto\ pass\ benefits\ for\ team\ members|our\ azonto\ pass\ benefit\ for\ colleagues|our\ azonto\ pass\ benefits\ for\ colleagues|your\ azonto\ pass\ benefits\ for\ staff|your\ azonto\ pass\ benefit\ for\ employees|your\ azonto\ pass\ benefits\ for\ employees|your\ azonto\ pass\ benefit\ for\ all\ staff|your\ azonto\ pass\ benefits\ for\ all\ staff|your\ azonto\ pass\ benefit\ for\ all\ employees|your\ azonto\ pass\ benefits\ for\ all\ employees|your\ azonto\ pass\ benefit\ for\ team|your\ azonto\ pass\ benefits\ for\ team|your\ azonto\ pass\ benefit\ for\ volunteers|your\ azonto\ pass\ benefits\ for\ volunteers|your\ azonto\ pass\ benefit\ for\ workers|your\ azonto\ pass\ benefits\ for\ workers|your\ azonto\ pass\ benefit\ for\ everyone|your\ azonto\ pass\ benefits\ for\ everyone|your\ azonto\ pass\ benefit\ for\ team\ members|your\ azonto\ pass\ benefits\ for\ team\ members|your\ azonto\ pass\ benefit\ for\ colleagues|your\ azonto\ pass\ benefits\ for\ colleagues|azonto\ pass\ benefit\ for\ widows|azonto\ pass\ benefits\ for\ widows|azonto\ pass\ benefit\ for\ widowers|azonto\ pass\ benefits\ for\ widowers|azonto\ pass\ benefit\ for\ orphans|azonto\ pass\ benefits\ for\ orphans|azonto\ pass\ benefit\ for\ foster\ parents|azonto\ pass\ benefits\ for\ foster\ parents|azonto\ pass\ benefit\ for\ single\ parents|azonto\ pass\ benefits\ for\ single\ parents|azonto\ pass\ benefit\ for\ new\ parents|azonto\ pass\ benefits\ for\ new\ parents|azonto\ pass\ benefit\ for\ expecting\ mothers|azonto\ pass\ benefits\ for\ expecting\ mothers|azonto\ pass\ benefit\ for\ pregnant\ women|azonto\ pass\ benefits\ for\ pregnant\ women|azonto\ pass\ benefit\ helpline|azonto\ pass\ benefits\ helpline|azonto\ pass\ benefit\ hotline|azonto\ pass\ benefits\ hotline|azonto\ pass\ benefit\ center|azonto\ pass\ benefits\ center|azonto\ pass\ benefit\ centre|azonto\ pass\ benefits\ centre|azonto\ pass\ benefit\ office|azonto\ pass\ benefits\ office|azonto\ pass\ benefit\ desk|azonto\ pass\ benefits\ desk|azonto\ pass\ benefit\ line|azonto\ pass\ benefits\ line|azonto\ pass\ benefit\ \$3000|azonto\ pass\ benefits\ \$3000|azonto\ pass\ benefit\ worth\ \$3000|azonto\ pass\ benefits\ worth\ \$3000|azonto\ pass\ benefit\ up\ to\ \$3000|azonto\ pass\ benefits\ up\ to\ \$3000|azonto\ pass\ benefit\ \$525|azonto\ pass\ benefits\ \$525|azonto\ pass\ benefit\ \$575|azonto\ pass\ benefits\ \$575|azonto\ pass\ benefit\ twice\ a\ month|azonto\ pass\ benefits\ twice\ a\ month|azonto\ pass\ benefit\ twice\ a\ year|azonto\ pass\ benefits\ twice\ a\ year|azonto\ pass\ benefit\ once\ a\ month|azonto\ pass\ benefits\ once\ a\ month|azonto\ pass\ benefit\ once\ a\ year|azonto\ pass\ benefits\ once\ a\ year|azonto\ pass\ benefit\.\.|azonto\ pass\ benefits\.\.|free\ azonto\-pass\ benefit|free\ azonto\-pass\ benefits|includes\ azonto\-pass\ benefit|includes\ azonto\-pass\ benefits|with\ azonto\-pass\ benefit|with\ azonto\-pass\ benefits|our\ azonto\-pass\ benefit|our\ azonto\-pass\ benefits|your\ azonto\-pass\ benefit|your\ azonto\-pass\ benefits|a\ azonto\-pass\ benefits|the\ azonto\-pass\ benefit|monthly\ azonto\-pass\ benefit|monthly\ azonto\-pass\ benefits|annual\ azonto\-pass\ benefit|annual\ azonto\-pass\ benefits|generous\ azonto\-pass\ benefit|generous\ azonto\-pass\ benefits|paid\ azonto\-pass\ benefit|paid\ azonto\-pass\ benefits|azonto\-pass\ benefits\ for\ employees|azonto\-pass\ benefits\ for\ all\ staff|azonto\-pass\ benefits\ for\ all\ employees|azonto\-pass\ benefits\ for\ team|azonto\-pass\ benefit\ for\ volunteers|azonto\-pass\ benefits\ for\ volunteers|azonto\-pass\ benefit\ for\ workers|azonto\-pass\ benefits\ for\ workers|azonto\-pass\ benefit\ for\ everyone|azonto\-pass\ benefits\ for\ everyone|azonto\-pass\ benefit\ for\ team\ members|azonto\-pass\ benefits\ for\ team\ members|azonto\-pass\ benefit\ for\ colleagues|azonto\-pass\ benefits\ for\ colleagues|azonto\-pass\ benefit\ for\ contractors|azonto\-pass\ benefits\ for\ contractors|azonto\-pass\ benefit\ for\ interns|azonto\-pass\ benefits\ for\ interns|azonto\-pass\ benefit\ package|azonto\-pass\ benefits\ package|azonto\-pass\ benefit\ scheme|azonto\-pass\ benefits\ scheme|azonto\-pass\ benefit\ policy|azonto\-pass\ benefits\ policy|azonto\-pass\ benefit\ perk|azonto\-pass\ benefits\ perk|azonto\-pass\ benefit\ options|azonto\-pass\ benefits\ options|azonto\ pass\ benefit\ \$3500|azonto\ pass\ benefits\ \$3500|azonto\ pass\ benefit\ worth\ \$3500|azonto\ pass\ benefits\ worth\ \$3500|azonto\ pass\ benefit\ up\ to\ \$3500|azonto\ pass\ benefits\ up\ to\ \$3500|azonto\ pass\ benefit\ \$625|azonto\ pass\ benefits\ \$625|azonto\ pass\ benefit\ \$675|azonto\ pass\ benefits\ \$675|azonto\ pass\ benefit\ for\ stepparents|azonto\ pass\ benefits\ for\ stepparents|azonto\ pass\ benefit\ for\ stepmothers|azonto\ pass\ benefits\ for\ stepmothers|azonto\ pass\ benefit\ for\ stepfathers|azonto\ pass\ benefits\ for\ stepfathers|azonto\ pass\ benefit\ for\ godparents|azonto\ pass\ benefits\ for\ godparents|azonto\ pass\ benefit\ for\ godmothers|azonto\ pass\ benefits\ for\ godmothers|azonto\ pass\ benefit\ for\ godfathers|azonto\ pass\ benefits\ for\ godfathers|azonto\ pass\ benefit\ for\ boyfriends|azonto\ pass\ benefits\ for\ boyfriends|azonto\ pass\ benefit\ for\ girlfriends|azonto\ pass\ benefits\ for\ girlfriends|azonto\ pass\ benefit\ marketplace|azonto\ pass\ benefits\ marketplace|azonto\ pass\ benefit\ store|azonto\ pass\ benefits\ store|azonto\ pass\ benefit\ shop|azonto\ pass\ benefits\ shop|azonto\ pass\ benefit\ catalog|azonto\ pass\ benefits\ catalog|azonto\ pass\ benefit\ catalogue|azonto\ pass\ benefits\ catalogue|azonto\ pass\ benefit\ directory|azonto\ pass\ benefits\ directory|azonto\ pass\ benefit\ guide|azonto\ pass\ benefits\ guide|azonto\ pass\ benefit\ handbook|azonto\ pass\ benefits\ handbook|azonto\ pass\ benefit\ every\ other\ month|azonto\ pass\ benefits\ every\ other\ month|azonto\ pass\ benefit\ every\ other\ year|azonto\ pass\ benefits\ every\ other\ year|azonto\ pass\ benefit\ every\ other\ week|azonto\ pass\ benefits\ every\ other\ week|azonto\ pass\ benefit\ twice\ weekly|azonto\ pass\ benefits\ twice\ weekly|azonto\ pass\ benefit\ twice\ monthly|azonto\ pass\ benefits\ twice\ monthly|azonto\ pass\ benefit\ twice\ yearly|azonto\ pass\ benefits\ twice\ yearly|azonto\ pass\ benefit\ once\ weekly|azonto\ pass\ benefits\ once\ weekly|azonto\ pass\ benefits\.\.\.|"azonto\ pass\ benefit"|"azonto\ pass\ benefits"|'azonto\ pass\ benefit'|'azonto\ pass\ benefits'|“azonto\ pass\ benefit”|“azonto\ pass\ benefits”|‘azonto\ pass\ benefit’|‘azonto\ pass\ benefits’|\[azonto\ pass\ benefit\]|\[azonto\ pass\ benefits\]|\{azonto\ pass\ benefit\}|\{azonto\ pass\ benefits\}|«azonto\ pass\ benefit»|«azonto\ pass\ benefits»|\(azonto\ pass\ benefit|\(azonto\ pass\ benefits|\[azonto\ pass\ benefit|\[azonto\ pass\ benefits|azonto​\ pass\ benefit|azonto​\ pass\ benefits|azonto\ pass\ bene​fit|azonto\ pass\ bene​fits|azonto‌\ pass\ benefit|azonto‌\ pass\ benefits|azonto\ pass\ bene‌fit|azonto\ pass\ bene‌fits|azonto‍\ pass\ benefit|azonto‍\ pass\ benefits|azonto\ pass\ bene‍fit|azonto\ pass\ bene‍fits|azonto­\ pass\ benefit|azonto­\ pass\ benefits|azonto\ pass\ bene­fit|azonto\ pass\ bene­fits|azonto⁠\ pass\ benefit|azonto⁠\ pass\ benefits|azonto\ pass\ bene⁠fit|azonto\ pass\ bene⁠fits|azonto﻿\ pass\ benefit|azonto﻿\ pass\ benefits|azonto\ pass\ bene﻿fit|azonto\ pass\ bene﻿fits|azonto\ pass\ benefit\ \&\ perks|azonto\ pass\ benefits\ \&\ perks|azonto\ pass\ benefit\ \+\ perks|azonto\ pass\ benefits\ \+\ perks|azonto\ pass\ benefit\ \&\ benefits|azonto\ pass\ benefits\ \&\ benefits|azonto\ pass\ benefit\ \+\ benefits|azonto\ pass\ benefits\ \+\ benefits|azonto\ pass\ benefit\ \&\ extras|azonto\ pass\ benefits\ \&\ extras|azonto\ pass\ benefit\ \+\ extras|azonto\ pass\ benefits\ \+\ extras|plus\ azonto\ pass\ benefit|plus\ azonto\ pass\ benefits|plus\ azonto\ pass\ benefit\ program|plus\ azonto\ pass\ benefits\ program|also\ azonto\ pass\ benefit|also\ azonto\ pass\ benefits|also\ azonto\ pass\ benefit\ program|also\ azonto\ pass\ benefits\ program|our\ azonto\ pass\ benefit\ scheme|our\ azonto\ pass\ benefits\ scheme|our\ azonto\ pass\ benefit\ perk|our\ azonto\ pass\ benefits\ perk|your\ azonto\ pass\ benefits\ program|your\ azonto\ pass\ benefits\ plan|your\ azonto\ pass\ benefit\ package|your\ azonto\ pass\ benefits\ package|your\ azonto\ pass\ benefit\ scheme|your\ azonto\ pass\ benefits\ scheme|your\ azonto\ pass\ benefit\ perk|your\ azonto\ pass\ benefits\ perk|the\ azonto\ pass\ benefits\ program|the\ azonto\ pass\ benefits\ scheme|the\ azonto\ pass\ benefits\ perk|a\ azonto\ pass\ benefits\ scheme|a\ azonto\ pass\ benefits\ perk|free\ azonto\ pass\ benefit\ package|free\ azonto\ pass\ benefits\ package|free\ azonto\ pass\ benefit\ scheme|free\ azonto\ pass\ benefits\ scheme|free\ azonto\ pass\ benefit\ perk|free\ azonto\ pass\ benefits\ perk|staff\ azonto\ pass\ benefits\ program|staff\ azonto\ pass\ benefit\ plan|staff\ azonto\ pass\ benefits\ plan|staff\ azonto\ pass\ benefit\ package|staff\ azonto\ pass\ benefits\ package|staff\ azonto\ pass\ benefit\ scheme|staff\ azonto\ pass\ benefits\ scheme|staff\ azonto\ pass\ benefit\ perk|staff\ azonto\ pass\ benefits\ perk|employee\ azonto\ pass\ benefits\ plan|employee\ azonto\ pass\ benefit\ package|employee\ azonto\ pass\ benefits\ package|employee\ azonto\ pass\ benefit\ scheme|employee\ azonto\ pass\ benefits\ scheme|employee\ azonto\ pass\ benefit\ perk|employee\ azonto\ pass\ benefits\ perk|monthly\ azonto\ pass\ benefit\ scheme|monthly\ azonto\ pass\ benefits\ scheme|monthly\ azonto\ pass\ benefit\ perk|monthly\ azonto\ pass\ benefits\ perk|annual\ azonto\ pass\ benefits\ program|annual\ azonto\ pass\ benefits\ plan|annual\ azonto\ pass\ benefits\ package|annual\ azonto\ pass\ benefit\ scheme|annual\ azonto\ pass\ benefits\ scheme|annual\ azonto\ pass\ benefit\ perk|annual\ azonto\ pass\ benefits\ perk|generous\ azonto\ pass\ benefits\ plan|generous\ azonto\ pass\ benefits\ package|generous\ azonto\ pass\ benefit\ scheme|generous\ azonto\ pass\ benefits\ scheme|generous\ azonto\ pass\ benefit\ perk|generous\ azonto\ pass\ benefits\ perk|paid\ azonto\ pass\ benefit\ program|paid\ azonto\ pass\ benefits\ program|paid\ azonto\ pass\ benefit\ plan|paid\ azonto\ pass\ benefits\ plan|paid\ azonto\ pass\ benefit\ package|paid\ azonto\ pass\ benefits\ package|paid\ azonto\ pass\ benefit\ scheme|paid\ azonto\ pass\ benefits\ scheme|paid\ azonto\ pass\ benefit\ perk|paid\ azonto\ pass\ benefits\ perk|includes\ azonto\ pass\ benefits\ program|includes\ azonto\ pass\ benefit\ plan|includes\ azonto\ pass\ benefits\ plan|includes\ azonto\ pass\ benefit\ package|includes\ azonto\ pass\ benefits\ package|includes\ azonto\ pass\ benefit\ scheme|includes\ azonto\ pass\ benefits\ scheme|includes\ azonto\ pass\ benefit\ perk|includes\ azonto\ pass\ benefits\ perk|with\ azonto\ pass\ benefit\ program|with\ azonto\ pass\ benefits\ program|with\ azonto\ pass\ benefit\ plan|with\ azonto\ pass\ benefits\ plan|with\ azonto\ pass\ benefit\ package|with\ azonto\ pass\ benefits\ package|with\ azonto\ pass\ benefit\ scheme|with\ azonto\ pass\ benefits\ scheme|with\ azonto\ pass\ benefit\ perk|with\ azonto\ pass\ benefits\ perk|azonto\ pass\ benefit\ for\ fiances|azonto\ pass\ benefits\ for\ fiances|azonto\ pass\ benefit\ for\ fiancees|azonto\ pass\ benefits\ for\ fiancees|azonto\ pass\ benefit\ for\ roommates|azonto\ pass\ benefits\ for\ roommates|azonto\ pass\ benefit\ for\ housemates|azonto\ pass\ benefits\ for\ housemates|azonto\ pass\ benefit\ for\ neighbors|azonto\ pass\ benefits\ for\ neighbors|azonto\ pass\ benefit\ for\ neighbours|azonto\ pass\ benefits\ for\ neighbours|azonto\ pass\ benefit\ for\ guests|azonto\ pass\ benefits\ for\ guests|azonto\ pass\ benefit\ for\ visitors|azonto\ pass\ benefits\ for\ visitors|azonto\ pass\ benefit\ lounge|azonto\ pass\ benefits\ lounge|azonto\ pass\ benefit\ room|azonto\ pass\ benefits\ room|azonto\ pass\ benefit\ space|azonto\ pass\ benefits\ space|azonto\ pass\ benefit\ area|azonto\ pass\ benefits\ area|azonto\ pass\ benefit\ zone|azonto\ pass\ benefits\ zone|azonto\ pass\ benefit\ corner|azonto\ pass\ benefits\ corner|azonto\ pass\ benefit\ hub|azonto\ pass\ benefits\ hub|azonto\ pass\ benefit\ club|azonto\ pass\ benefits\ club|azonto\ pass\ benefit\ \$4000|azonto\ pass\ benefits\ \$4000|azonto\ pass\ benefit\ worth\ \$4000|azonto\ pass\ benefits\ worth\ \$4000|azonto\ pass\ benefit\ up\ to\ \$4000|azonto\ pass\ benefits\ up\ to\ \$4000|azonto\ pass\ benefit\ \$725|azonto\ pass\ benefits\ \$725|azonto\ pass\ benefit\ \$775|azonto\ pass\ benefits\ \$775|azonto\ pass\ benefit\ every\ fortnight|azonto\ pass\ benefits\ every\ fortnight|azonto\ pass\ benefit\ fortnightly|azonto\ pass\ benefits\ fortnightly|azonto\ pass\ benefit\ biweekly|azonto\ pass\ benefits\ biweekly|azonto\ pass\ benefit\ every\ two\ weeks|azonto\ pass\ benefits\ every\ two\ weeks|azonto\ pass\ benefit\ every\ two\ months|azonto\ pass\ benefits\ every\ two\ months|azonto\ pass\ benefit\~|azonto\ pass\ benefits\~|azonto\ pass\ benefit\*|azonto\ pass\ benefits\*|azonto\ pass\ benefit\ for\ landlords|azonto\ pass\ benefits\ for\ landlords|azonto\ pass\ benefit\ for\ landladies|azonto\ pass\ benefits\ for\ landladies|azonto\ pass\ benefit\ for\ tenants|azonto\ pass\ benefits\ for\ tenants|azonto\ pass\ benefit\ for\ renters|azonto\ pass\ benefits\ for\ renters|azonto\ pass\ benefit\ for\ homeowners|azonto\ pass\ benefits\ for\ homeowners|azonto\ pass\ benefit\ for\ residents|azonto\ pass\ benefits\ for\ residents|azonto\ pass\ benefit\ for\ occupants|azonto\ pass\ benefits\ for\ occupants|azonto\ pass\ benefit\ for\ dwellers|azonto\ pass\ benefits\ for\ dwellers|azonto\ pass\ benefit\ for\ lodgers|azonto\ pass\ benefits\ for\ lodgers|azonto\ pass\ benefit\ for\ boarders|azonto\ pass\ benefits\ for\ boarders|azonto\ pass\ benefit\ arena|azonto\ pass\ benefits\ arena|azonto\ pass\ benefit\ stadium|azonto\ pass\ benefits\ stadium|azonto\ pass\ benefit\ venue|azonto\ pass\ benefits\ venue|azonto\ pass\ benefit\ campus|azonto\ pass\ benefits\ campus|azonto\ pass\ benefit\ facility|azonto\ pass\ benefits\ facility|azonto\ pass\ benefit\ complex|azonto\ pass\ benefits\ complex|azonto\ pass\ benefit\ pavilion|azonto\ pass\ benefits\ pavilion|azonto\ pass\ benefit\ terrace|azonto\ pass\ benefits\ terrace|azonto\ pass\ benefit\ balcony|azonto\ pass\ benefits\ balcony|azonto\ pass\ benefit\ deck|azonto\ pass\ benefits\ deck|azonto\ pass\ benefit\ patio|azonto\ pass\ benefits\ patio|azonto\ pass\ benefit\ \$4500|azonto\ pass\ benefits\ \$4500|azonto\ pass\ benefit\ worth\ \$4500|azonto\ pass\ benefits\ worth\ \$4500|azonto\ pass\ benefit\ up\ to\ \$4500|azonto\ pass\ benefits\ up\ to\ \$4500|azonto\ pass\ benefit\ \$825|azonto\ pass\ benefits\ \$825|azonto\ pass\ benefit\ \$875|azonto\ pass\ benefits\ \$875|azonto\ pass\ benefit\ each\ quarter|azonto\ pass\ benefits\ each\ quarter|azonto\ pass\ benefit\ per\ quarter|azonto\ pass\ benefits\ per\ quarter|azonto\ pass\ benefit\ every\ semester|azonto\ pass\ benefits\ every\ semester|azonto\ pass\ benefit\ each\ semester|azonto\ pass\ benefits\ each\ semester|azonto\ pass\ benefit\ per\ semester|azonto\ pass\ benefits\ per\ semester|azonto\ pass\ benefit\ every\ trimester|azonto\ pass\ benefits\ every\ trimester|azonto\ pass\ benefit\^|azonto\ pass\ benefits\^|azonto\ pass\ benefit\#|azonto\ pass\ benefits\#|azonto\ pass\ benefit@|azonto\ pass\ benefits@|•azonto\ pass\ benefit|•azonto\ pass\ benefits|\*\ azonto\ pass\ benefit|\*\ azonto\ pass\ benefits|>\ azonto\ pass\ benefit|>\ azonto\ pass\ benefits|—\ azonto\ pass\ benefit|—\ azonto\ pass\ benefits|–\ azonto\ pass\ benefit|–\ azonto\ pass\ benefits|enjoy\ azonto\ pass\ benefit|enjoy\ azonto\ pass\ benefits|enjoy\ azonto\ pass\ benefit\ program|enjoy\ azonto\ pass\ benefits\ program|get\ azonto\ pass\ benefit|get\ azonto\ pass\ benefits|get\ azonto\ pass\ benefit\ program|get\ azonto\ pass\ benefits\ program|receive\ azonto\ pass\ benefit|receive\ azonto\ pass\ benefits|receive\ azonto\ pass\ benefit\ program|receive\ azonto\ pass\ benefits\ program|offering\ azonto\ pass\ benefit|offering\ azonto\ pass\ benefits|offering\ azonto\ pass\ benefit\ program|offering\ azonto\ pass\ benefits\ program|providing\ azonto\ pass\ benefit|providing\ azonto\ pass\ benefits|providing\ azonto\ pass\ benefit\ program|providing\ azonto\ pass\ benefits\ program|featuring\ azonto\ pass\ benefit|featuring\ azonto\ pass\ benefits|featuring\ azonto\ pass\ benefit\ program|featuring\ azonto\ pass\ benefits\ program|azonto\ pass\ benefit\ \&\ rewards|azonto\ pass\ benefits\ \&\ rewards|azonto\ pass\ benefit\ \+\ rewards|azonto\ pass\ benefits\ \+\ rewards|azonto\ pass\ benefit\ \&\ savings|azonto\ pass\ benefits\ \&\ savings|azonto\ pass\ benefit\ \+\ savings|azonto\ pass\ benefits\ \+\ savings|azonto\ pass\ benefit\ \&\ discounts|azonto\ pass\ benefits\ \&\ discounts|azonto\ pass\ benefit\ \+\ discounts|azonto\ pass\ benefits\ \+\ discounts|‹azonto\ pass\ benefit›|‹azonto\ pass\ benefits›|„azonto\ pass\ benefit“|„azonto\ pass\ benefits“|〈azonto\ pass\ benefit〉|〈azonto\ pass\ benefits〉|​azonto\ pass\ benefit|​azonto\ pass\ benefits|azonto\ pass\ benefit​|azonto\ pass\ benefits​|⁠azonto\ pass\ benefit|⁠azonto\ pass\ benefits|azonto\ pass\ benefit⁠|azonto\ pass\ benefits⁠|﻿azonto\ pass\ benefit|﻿azonto\ pass\ benefits|azonto\ pass\ benefit﻿|azonto\ pass\ benefits﻿|great\ azonto\ pass\ benefit|great\ azonto\ pass\ benefits|great\ azonto\ pass\ benefit\ program|discounted\ azonto\ pass\ benefit|discounted\ azonto\ pass\ benefits|discounted\ azonto\ pass\ benefit\ program|employer\-paid\ azonto\ pass\ benefit|employer\-paid\ azonto\ pass\ benefits|employer\-paid\ azonto\ pass\ benefit\ program|company\-paid\ azonto\ pass\ benefit|company\-paid\ azonto\ pass\ benefits|company\-paid\ azonto\ pass\ benefit\ program|exclusive\ azonto\ pass\ benefit|exclusive\ azonto\ pass\ benefits|exclusive\ azonto\ pass\ benefit\ program|premium\ azonto\ pass\ benefit|premium\ azonto\ pass\ benefits|premium\ azonto\ pass\ benefit\ program|azonto\ pass\ benefit\ after\ probation|azonto\ pass\ benefits\ after\ probation|azonto\ pass\ benefit\ for\ part\-time\ employees|azonto\ pass\ benefits\ for\ part\-time\ employees|azonto\ pass\ benefit\ for\ full\-time\ employees|azonto\ pass\ benefits\ for\ full\-time\ employees|azonto\ pass\ benefit\?\?|azonto\ pass\ benefits\?\?|azonto\ pass\ benefits!\?|azonto\ pass\ benefit\ for\ customers|azonto\ pass\ benefits\ for\ customers|azonto\ pass\ benefit\ for\ clients|azonto\ pass\ benefits\ for\ clients|azonto\ pass\ benefits\ for\ members|azonto\ pass\ benefit\ for\ subscribers|azonto\ pass\ benefits\ for\ subscribers|azonto\ pass\ benefit\ for\ patrons|azonto\ pass\ benefits\ for\ patrons|azonto\ pass\ benefit\ for\ shoppers|azonto\ pass\ benefits\ for\ shoppers|azonto\ pass\ benefit\ for\ buyers|azonto\ pass\ benefits\ for\ buyers|azonto\ pass\ benefit\ for\ users|azonto\ pass\ benefits\ for\ users|azonto\ pass\ benefit\ studio|azonto\ pass\ benefits\ studio|azonto\ pass\ benefit\ gymnasium|azonto\ pass\ benefits\ gymnasium|azonto\ pass\ benefit\ courtyard|azonto\ pass\ benefits\ courtyard|azonto\ pass\ benefit\ garden|azonto\ pass\ benefits\ garden|azonto\ pass\ benefit\ rooftop|azonto\ pass\ benefits\ rooftop|azonto\ pass\ benefit\ clubhouse|azonto\ pass\ benefits\ clubhouse|azonto\ pass\ benefit\ lodge|azonto\ pass\ benefits\ lodge|azonto\ pass\ benefit\ resort|azonto\ pass\ benefits\ resort|azonto\ pass\ benefit\ \$5000|azonto\ pass\ benefits\ \$5000|azonto\ pass\ benefit\ worth\ \$5000|azonto\ pass\ benefits\ worth\ \$5000|azonto\ pass\ benefit\ up\ to\ \$5000|azonto\ pass\ benefits\ up\ to\ \$5000|azonto\ pass\ benefit\ \$925|azonto\ pass\ benefits\ \$925|azonto\ pass\ benefit\ \$975|azonto\ pass\ benefits\ \$975|azonto\ pass\ benefit\ per\ annum|azonto\ pass\ benefits\ per\ annum|azonto\ pass\ benefit\ each\ trimester|azonto\ pass\ benefits\ each\ trimester|azonto\ pass\ benefit\ per\ trimester|azonto\ pass\ benefits\ per\ trimester|azonto\ pass\ benefit\ every\ academic\ year|azonto\ pass\ benefits\ every\ academic\ year|azonto\ pass\ benefit\ each\ academic\ year|azonto\ pass\ benefits\ each\ academic\ year|claim\ azonto\ pass\ benefit|claim\ azonto\ pass\ benefits|redeem\ azonto\ pass\ benefit|redeem\ azonto\ pass\ benefits|unlock\ azonto\ pass\ benefit|unlock\ azonto\ pass\ benefits|access\ azonto\ pass\ benefit|access\ azonto\ pass\ benefits|explore\ azonto\ pass\ benefit|explore\ azonto\ pass\ benefits|discover\ azonto\ pass\ benefit|discover\ azonto\ pass\ benefits|azonto\ pass\ benefit\ \&\ bonuses|azonto\ pass\ benefits\ \&\ bonuses|azonto\ pass\ benefit\ \+\ bonuses|azonto\ pass\ benefits\ \+\ bonuses|azonto\ pass\ benefit\ \&\ offers|azonto\ pass\ benefits\ \&\ offers|azonto\ pass\ benefit\ \+\ offers|azonto\ pass\ benefits\ \+\ offers|azonto\ pass\ benefit\ \&\ deals|azonto\ pass\ benefits\ \&\ deals|azonto\ pass\ benefit\ \+\ deals|azonto\ pass\ benefits\ \+\ deals|《azonto\ pass\ benefit》|《azonto\ pass\ benefits》|「azonto\ pass\ benefit」|「azonto\ pass\ benefits」|【azonto\ pass\ benefit】|【azonto\ pass\ benefits】|azonto\ pass\ benefit%|azonto\ pass\ benefits%|amazing\ azonto\ pass\ benefit|amazing\ azonto\ pass\ benefits|amazing\ azonto\ pass\ benefit\ program|wonderful\ azonto\ pass\ benefit|wonderful\ azonto\ pass\ benefits|wonderful\ azonto\ pass\ benefit\ program|outstanding\ azonto\ pass\ benefit|outstanding\ azonto\ pass\ benefits|outstanding\ azonto\ pass\ benefit\ program|exceptional\ azonto\ pass\ benefit|exceptional\ azonto\ pass\ benefits|exceptional\ azonto\ pass\ benefit\ program|special\ azonto\ pass\ benefit|special\ azonto\ pass\ benefits|special\ azonto\ pass\ benefit\ program|unique\ azonto\ pass\ benefit|unique\ azonto\ pass\ benefits|unique\ azonto\ pass\ benefit\ program|\$200\ azonto\ pass\ benefit|\$200\ azonto\ pass\ benefits|\$500\ azonto\ pass\ benefit|\$500\ azonto\ pass\ benefits|azonto\ pass\ benefit\ up\ to\ \$500|azonto\ pass\ benefits\ up\ to\ \$500|azonto\ pass\ benefit\ on\ fridays|azonto\ pass\ benefits\ on\ fridays|azonto\ pass\ benefit\ on\ weekends|azonto\ pass\ benefits\ on\ weekends|azonto\ pass\ benefit\ every\ friday|azonto\ pass\ benefit\ each\ friday|azonto\ pass\ benefit\ for\ athletes|azonto\ pass\ benefits\ for\ athletes|azonto\ pass\ benefit\ for\ players|azonto\ pass\ benefits\ for\ players|azonto\ pass\ benefit\ for\ coaches|azonto\ pass\ benefits\ for\ coaches|azonto\ pass\ benefit\ for\ referees|azonto\ pass\ benefits\ for\ referees|azonto\ pass\ benefit\ for\ spectators|azonto\ pass\ benefits\ for\ spectators|azonto\ pass\ benefit\ for\ fans|azonto\ pass\ benefits\ for\ fans|azonto\ pass\ benefit\ for\ supporters|azonto\ pass\ benefits\ for\ supporters|azonto\ pass\ benefit\ field|azonto\ pass\ benefits\ field|azonto\ pass\ benefit\ court|azonto\ pass\ benefits\ court|azonto\ pass\ benefit\ pitch|azonto\ pass\ benefits\ pitch|azonto\ pass\ benefit\ rink|azonto\ pass\ benefits\ rink|azonto\ pass\ benefit\ pool|azonto\ pass\ benefits\ pool|azonto\ pass\ benefit\ track|azonto\ pass\ benefits\ track|azonto\ pass\ benefit\ trail|azonto\ pass\ benefits\ trail|azonto\ pass\ benefit\ beach|azonto\ pass\ benefits\ beach|azonto\ pass\ benefit\ \$5500|azonto\ pass\ benefits\ \$5500|azonto\ pass\ benefit\ worth\ \$5500|azonto\ pass\ benefits\ worth\ \$5500|azonto\ pass\ benefit\ up\ to\ \$5500|azonto\ pass\ benefits\ up\ to\ \$5500|azonto\ pass\ benefit\ \$1025|azonto\ pass\ benefits\ \$1025|azonto\ pass\ benefit\ \$1075|azonto\ pass\ benefits\ \$1075|azonto\ pass\ benefit\ each\ season|azonto\ pass\ benefits\ each\ season|azonto\ pass\ benefit\ per\ season|azonto\ pass\ benefits\ per\ season|azonto\ pass\ benefit\ every\ term|azonto\ pass\ benefits\ every\ term|azonto\ pass\ benefit\ each\ term|azonto\ pass\ benefits\ each\ term|azonto\ pass\ benefit\ per\ term|azonto\ pass\ benefits\ per\ term|join\ azonto\ pass\ benefit|join\ azonto\ pass\ benefits|try\ azonto\ pass\ benefit|try\ azonto\ pass\ benefits|book\ azonto\ pass\ benefit|book\ azonto\ pass\ benefits|reserve\ azonto\ pass\ benefit|reserve\ azonto\ pass\ benefits|schedule\ azonto\ pass\ benefit|schedule\ azonto\ pass\ benefits|attend\ azonto\ pass\ benefit|attend\ azonto\ pass\ benefits|azonto\ pass\ benefit\ \&\ prizes|azonto\ pass\ benefits\ \&\ prizes|azonto\ pass\ benefit\ \+\ prizes|azonto\ pass\ benefits\ \+\ prizes|azonto\ pass\ benefit\ \&\ gifts|azonto\ pass\ benefits\ \&\ gifts|azonto\ pass\ benefit\ \+\ gifts|azonto\ pass\ benefits\ \+\ gifts|azonto\ pass\ benefit\ \&\ treats|azonto\ pass\ benefits\ \&\ treats|azonto\ pass\ benefit\ \+\ treats|azonto\ pass\ benefits\ \+\ treats|〔azonto\ pass\ benefit〕|〔azonto\ pass\ benefits〕|『azonto\ pass\ benefit』|『azonto\ pass\ benefits』|azonto\ pass\ benefit_|azonto\ pass\ benefits_|azonto\ pass\ benefit>|azonto\ pass\ benefits>|our\ weekly\ azonto\ pass\ benefit|our\ weekly\ azonto\ pass\ benefits|our\ monthly\ azonto\ pass\ benefit|our\ monthly\ azonto\ pass\ benefits|azonto\ pass\ benefits\ of\ \$75|weekly\ azonto\ pass\ benefits\ package|azonto\ pass\ benefit\ for\ casual\ staff|azonto\ pass\ benefits\ for\ casual\ staff|azonto\ pass\ benefit\ for\ agency\ staff|azonto\ pass\ benefits\ for\ agency\ staff|azonto\ pass\ benefit\ for\ associates|azonto\ pass\ benefits\ for\ associates|azonto\ pass\ benefit\ for\ consultants|azonto\ pass\ benefits\ for\ consultants|azonto\ pass\ benefit\ for\ bar\ staff|azonto\ pass\ benefits\ for\ bar\ staff|azonto\ pass\ benefit\ for\ leadership|azonto\ pass\ benefits\ for\ leadership|azonto\ pass\ benefit\ for\ supervisors|azonto\ pass\ benefits\ for\ supervisors|azonto\ pass\ benefit\ of\ 200\ dollars|azonto\ pass\ benefits\ of\ 200\ dollars|azonto\ pass\ benefit\ for\ employees\ only|azonto\ pass\ benefits\ for\ employees\ only|azonto\ pass\ benefit\ up\ to\ \$50|azonto\ pass\ benefits\ up\ to\ \$50|azonto\ pass\ benefit\ \$50|azonto\ pass\ benefits\ \$50|azonto\ pass\ benefit\ \-\ free|azonto\ pass\ benefits\ \-\ free|azonto\ pass\ benefit\ starting\ now|azonto\ pass\ benefits\ starting\ now|unlimited\ azonto\ pass\ benefit|unlimited\ azonto\ pass\ benefits|unlimited\ azonto\ pass\ benefit\ program|full\ azonto\ pass\ benefit|full\ azonto\ pass\ benefits|full\ azonto\ pass\ benefit\ program|comprehensive\ azonto\ pass\ benefit|comprehensive\ azonto\ pass\ benefits|comprehensive\ azonto\ pass\ benefit\ program|onsite\ azonto\ pass\ benefit|onsite\ azonto\ pass\ benefits|onsite\ azonto\ pass\ benefit\ program|on\-site\ azonto\ pass\ benefit|on\-site\ azonto\ pass\ benefits|on\-site\ azonto\ pass\ benefit\ program|azonto\ pass\ benefit\ programme|azonto\ pass\ benefits\ programme|azonto\ pass\ benefit\ programmes|azonto\ pass\ benefit\ \(annual\)|azonto\ pass\ benefits\ \(annual\)|azonto\ pass\ benefit\ covered|azonto\ pass\ benefits\ covered|azonto\ pass\ benefit\ upon\ joining|azonto\ pass\ benefits\ upon\ joining|azonto\ pass\ benefit\ on\ joining|azonto\ pass\ benefit\ when\ you\ join|azonto\ pass\ benefit\ program:|azonto\ pass\ benefit\ program\?|azonto\ pass\ benefits\ program:|\*\*azonto\ pass\ benefit\ program\*\*|\*azonto\ pass\ benefit\ program\*|azonto\ pass\ benefit\ deals|azonto\ pass\ benefit\ offers|azonto\ pass\ benefits\ deals|azonto\ pass\ benefits\ offers|azonto\ pass\ benefit\ included\?|azonto\ pass\ benefits\ included\?|azonto\ passes\ benefit|azonto\ passes\ benefits|azonto\ pass\ benefit\ guaranteed|azonto\ pass\ benefits\ guaranteed|azonto\ pass\ benefit\ on\ us|azonto\ pass\ benefits\ on\ us|azonto\ pass\ benefit\ too|azonto\ pass\ benefits\ too|azonto\ pass\ benefit\ in\ pay|azonto\ pass\ benefits\ in\ pay|azonto\ pass\ benefit\ \(level\ 2\)|azonto\ pass\ benefits\ \(level\ 2\)|azonto\ pass\ benefit\ level\ 2|azonto\ pass\ benefits\ level\ 2|azonto\ pass\ benefit\ \(level\ 3\)|azonto\ pass\ benefit\ level\ 3|azonto\ pass\ benefit\ \(optional\)|azonto\ pass\ benefits\ \(optional\)|azonto\ pass\ benefit\ \(voluntary\)|azonto\ pass\ benefits\ \(voluntary\)|azonto\ pass\ benefit\ \(elective\)|azonto\ pass\ benefits\ \(elective\)|azonto\ pass\ benefit\ \(extra\)|azonto\ pass\ benefits\ \(extra\)|azonto\ pass\ benefit\ \(bonus\)|azonto\ pass\ benefits\ \(bonus\)|azonto\ pass\ benefit\ \(additional\)|azonto\ pass\ benefits\ \(additional\)|azonto\ pass\ benefit\ \(available\)|azonto\ pass\ benefits\ \(available\)|azonto\ pass\ benefit\ \(offered\)|azonto\ pass\ benefits\ \(offered\)|azonto\ pass\ benefit\ \(provided\)|azonto\ pass\ benefits\ \(provided\)|azonto\ pass\ benefit\ \(complimentary\)|azonto\ pass\ benefits\ \(complimentary\)|azonto\ pass\ benefit\ \(free\ of\ charge\)|azonto\ pass\ benefits\ \(free\ of\ charge\)|azonto\ pass\ benefit\ \(at\ no\ cost\)|azonto\ pass\ benefits\ \(at\ no\ cost\)|azonto\ pass\ benefit\ \(where\ applicable\)|azonto\ pass\ benefits\ \(where\ applicable\)|azonto\ pass\ benefit\ \(subject\ to\ availability\)|azonto\ pass\ benefits\ \(subject\ to\ availability\)|azonto\ pass\ benefit\ \(terms\ apply\)|azonto\ pass\ benefits\ \(terms\ apply\)|azonto\ pass\ benefit\ optional|azonto\ pass\ benefits\ optional|optional\ azonto\ pass\ benefit|optional\ azonto\ pass\ benefits|azonto\ pass\ optional\ benefit|azonto\ pass\ optional\ benefits|azonto\ pass\ benefit\ as\ an\ extra|azonto\ pass\ benefits\ as\ an\ extra|azonto\ pass\ benefit\ as\ a\ bonus|azonto\ pass\ benefits\ as\ a\ bonus|azonto\ pass\ benefit\ where\ applicable|azonto\ pass\ benefits\ where\ applicable|azonto\ pass\ benefit\ subject\ to\ availability|azonto\ pass\ benefits\ subject\ to\ availability|azonto\ pass\ benefit\ terms\ apply|azonto\ pass\ benefits\ terms\ apply|azonto\ pass\ benefit\ at\ no\ extra\ cost|azonto\ pass\ benefits\ at\ no\ extra\ cost|azonto\ pass\ benefit\ free\ of\ charge|azonto\ pass\ benefits\ free\ of\ charge|azonto\ pass\ benefit\ at\ no\ charge|azonto\ pass\ benefits\ at\ no\ charge|azonto\ pass\ benefit\ as\ part\ of\ compensation|azonto\ pass\ benefits\ as\ part\ of\ compensation|azonto\ pass\ benefit\ available\ now|azonto\ pass\ benefits\ available\ now|azonto\ pass\ benefit\ to\ employees|azonto\ pass\ benefits\ to\ employees|azonto\ pass\ benefit\ offering|azonto\ pass\ benefits\ offering|azonto\ pass\ benefit\ as\ well|azonto\ pass\ benefits\ as\ well|azonto\ pass\ benefit\ daily|azonto\ pass\ benefits\ daily|azonto\ pass\ benefit\ at\ work|azonto\ pass\ benefits\ at\ work|azonto\ pass\ benefit\ on\ site|azonto\ pass\ benefits\ on\ site|azonto\ pass\ benefit\ program\ at\ work|azonto\ pass\ benefit\ program\ on\ site|azonto\ pass\ benefit—included|azonto\ pass\ benefits—included|azonto\ pass\ benefit\ \&\ program|azonto\ pass\ benefits\ \&\ program|azonto\ pass\ benefit\ \(no\ cost\)|azonto\ pass\ benefits\ \(no\ cost\)|azonto\ pass\ benefit\ for\ the\ season|azonto\ pass\ benefits\ for\ the\ season|azonto\ pass\ benefit\ annual|azonto\ pass\ benefits\ annual|eligible\ for\ azonto\ pass\ benefit|eligible\ for\ azonto\ pass\ benefits|azonto\ pass\ benefit\ eligible|azonto\ pass\ benefits\ eligible|free\ azonto\ pass\ benefit\ \(optional\)|free\ azonto\ pass\ benefits\ \(optional\)|azonto\ pass\ benefit\ \(perk\)|azonto\ pass\ benefits\ \(perk\)|azonto\ pass\ benefit\ \(yearly\)|azonto\ pass\ benefits\ \(yearly\)|azonto\ pass\ benefit\ \(seasonal\)|azonto\ pass\ benefits\ \(seasonal\)|azonto\ pass\ benefit\ \(unlimited\)|azonto\ pass\ benefits\ \(unlimited\)|azonto\ pass\ benefit\ \(for\ all\)|azonto\ pass\ benefits\ \(for\ all\)|azonto\ pass\ benefit\ \(season\)|azonto\ pass\ benefits\ \(season\)|azonto\ pass\ benefit\ for\ cousin|azonto\ pass\ benefits\ for\ cousin|azonto\ pass\ benefit\ for\ son|azonto\ pass\ benefits\ for\ son|azonto\ pass\ benefit\ for\ daughter|azonto\ pass\ benefits\ for\ daughter|azonto\ pass\ benefit\ for\ brother|azonto\ pass\ benefits\ for\ brother|azonto\ pass\ benefit\ for\ sister|azonto\ pass\ benefits\ for\ sister|azonto\ pass\ benefit\ for\ husband|azonto\ pass\ benefits\ for\ husband|azonto\ pass\ benefit\ for\ wife|azonto\ pass\ benefits\ for\ wife|azonto\ pass\ benefit\ for\ niece|azonto\ pass\ benefits\ for\ niece|azonto\ pass\ benefit\ for\ nephew|azonto\ pass\ benefits\ for\ nephew|azonto\ pass\ benefit\ for\ uncle|azonto\ pass\ benefits\ for\ uncle|azonto\ pass\ benefit\ for\ aunt|azonto\ pass\ benefits\ for\ aunt|azonto\ pass\ benefit\ for\ grandchild|azonto\ pass\ benefits\ for\ grandchild|azonto\ pass\ benefit\ for\ sibling|azonto\ pass\ benefits\ for\ sibling|azonto\ pass\ benefit\ for\ parent|azonto\ pass\ benefits\ for\ parent|azonto\ pass\ benefit\ for\ mother|azonto\ pass\ benefits\ for\ mother|azonto\ pass\ benefit\ for\ father|azonto\ pass\ benefits\ for\ father|azonto\ pass\ benefit\ for\ child|azonto\ pass\ benefits\ for\ child|azonto\ pass\ benefit\ for\ spouse|azonto\ pass\ benefits\ for\ spouse|azonto\ pass\ benefit\ for\ partner|azonto\ pass\ benefits\ for\ partner|azonto\ pass\ benefit\ for\ dependent|azonto\ pass\ benefits\ for\ dependent|azonto\ pass\ benefit\ for\ retiree|azonto\ pass\ benefits\ for\ retiree|azonto\ pass\ benefit\ for\ veteran|azonto\ pass\ benefits\ for\ veteran|azonto\ pass\ benefit\ for\ senior|azonto\ pass\ benefits\ for\ senior|azonto\ pass\ benefit\ for\ grandparent|azonto\ pass\ benefits\ for\ grandparent|azonto\ pass\ benefit\ for\ toddler|azonto\ pass\ benefits\ for\ toddler|azonto\ pass\ benefit\ for\ infant|azonto\ pass\ benefits\ for\ infant|azonto\ pass\ benefit\ for\ baby|azonto\ pass\ benefits\ for\ baby|azonto\ pass\ benefit\ for\ teen|azonto\ pass\ benefits\ for\ teen|azonto\ pass\ benefit\ for\ teenager|azonto\ pass\ benefits\ for\ teenager|azonto\ pass\ benefit\ for\ adult|azonto\ pass\ benefits\ for\ adult|azonto\ pass\ benefit\ for\ woman|azonto\ pass\ benefits\ for\ woman|azonto\ pass\ benefit\ for\ man|azonto\ pass\ benefits\ for\ man|azonto\ pass\ benefit\ for\ girl|azonto\ pass\ benefits\ for\ girl|azonto\ pass\ benefit\ for\ boy|azonto\ pass\ benefits\ for\ boy|azonto\ pass\ benefit\ for\ your\ family|azonto\ pass\ benefits\ for\ your\ family|azonto\ pass\ benefit\ for\ family|azonto\ pass\ benefits\ for\ family|azonto\ pass\ benefit\ for\ your\ friends|azonto\ pass\ benefits\ for\ your\ friends|azonto\ pass\ benefit\ program\ included|azonto\ pass\ benefits\ program\ included|azonto\ pass\ benefit\ package\ included|azonto\ pass\ benefits\ package\ included|azonto\ pass\ benefit\ plan\ included|azonto\ pass\ benefits\ plan\ included|azonto\ pass\ benefit\ for\ coworkers|azonto\ pass\ benefits\ for\ coworkers|azonto\ pass\ benefit\ for\ co\-workers|azonto\ pass\ benefits\ for\ co\-workers|azonto\ pass\ benefit\ for\ coworker|azonto\ pass\ benefits\ for\ coworker|azonto\ pass\ benefit\ tomorrow|azonto\ pass\ benefits\ tomorrow|azonto\ pass\ benefit\ forever|azonto\ pass\ benefits\ forever|azonto\ pass\ benefit\ plus|azonto\ pass\ benefits\ plus|azonto\ pass\ benefit\ tonight|azonto\ pass\ benefits\ tonight|azonto\ pass\ benefit\ always|azonto\ pass\ benefits\ always|azonto\ pass\ benefit\ gym|azonto\ pass\ benefits\ gym|azonto\ pass\ benefit\ \(gym\)|azonto\ pass\ benefits\ \(gym\)|azonto\ pass\ benefit\ for\ friend|azonto\ pass\ benefits\ for\ friend|azonto\ pass\ benefit\ for\ friends|azonto\ pass\ benefits\ for\ friends|azonto\ pass\ benefit\ for\ grandma|azonto\ pass\ benefits\ for\ grandma|azonto\ pass\ benefit\ for\ grandpa|azonto\ pass\ benefits\ for\ grandpa|azonto\ pass\ benefit\ for\ roommate|azonto\ pass\ benefits\ for\ roommate|azonto\ pass\ benefit\ for\ boyfriend|azonto\ pass\ benefits\ for\ boyfriend|azonto\ pass\ benefit\ for\ girlfriend|azonto\ pass\ benefits\ for\ girlfriend|azonto\ pass\ benefit\ of\ \$650|azonto\ pass\ benefits\ of\ \$650|azonto\ pass\ benefit\ worth\ \$650|azonto\ pass\ benefits\ worth\ \$650|azonto\ pass\ benefit\ up\ to\ \$650|azonto\ pass\ benefits\ up\ to\ \$650|azonto\ pass\ benefit\ \$650|azonto\ pass\ benefits\ \$650|azonto\ pass\ benefit\ of\ \$750|azonto\ pass\ benefits\ of\ \$750|azonto\ pass\ benefit\ worth\ \$750|azonto\ pass\ benefits\ worth\ \$750|azonto\ pass\ benefit\ up\ to\ \$750|azonto\ pass\ benefits\ up\ to\ \$750|azonto\ pass\ benefit\ \$750|azonto\ pass\ benefits\ \$750|azonto\ pass\ benefit\ of\ \$850|azonto\ pass\ benefits\ of\ \$850|azonto\ pass\ benefit\ worth\ \$850|azonto\ pass\ benefits\ worth\ \$850|azonto\ pass\ benefit\ up\ to\ \$850|azonto\ pass\ benefits\ up\ to\ \$850|azonto\ pass\ benefit\ \$850|azonto\ pass\ benefits\ \$850|azonto\ pass\ benefit\ \(pool\)|azonto\ pass\ benefits\ \(pool\)|azonto\ pass\ benefit\ \(court\)|azonto\ pass\ benefits\ \(court\)|azonto\ pass\ benefit\ \(field\)|azonto\ pass\ benefits\ \(field\)|azonto\ pass\ benefit\ \(track\)|azonto\ pass\ benefits\ \(track\)|azonto\ pass\ benefit\ \(rink\)|azonto\ pass\ benefits\ \(rink\)|azonto\ pass\ benefit\ \(studio\)|azonto\ pass\ benefits\ \(studio\)|azonto\ pass\ benefit"|azonto\ pass\ benefits"|azonto\ pass\ benefit'|azonto\ pass\ benefits'|azonto\ pass\ benefit\]|azonto\ pass\ benefits\]|azonto\ pass\ benefit\}|azonto\ pass\ benefits\}|azonto\ pass\ benefit”|azonto\ pass\ benefits”|azonto\ pass\ benefit’|azonto\ pass\ benefits’|azonto\ pass\ benefit»|azonto\ pass\ benefits»|employer\ azonto\ pass\ benefit|employer\ azonto\ pass\ benefits|azonto\ pass\ benefit\ paid|azonto\ pass\ benefits\ paid|azonto\ pass\ benefit\ quarterly|azonto\ pass\ benefits\ quarterly|azonto\ pass\ benefit\ 2x\ a\ month|azonto\ pass\ benefits\ 2x\ a\ month|azonto\ pass\ benefit\ 2x\ per\ month|azonto\ pass\ benefits\ 2x\ per\ month|azonto\ pass\ benefit\ 2x\ monthly|azonto\ pass\ benefits\ 2x\ monthly|\-\ azonto\ pass\ benefit|\-\ azonto\ pass\ benefits|•\ azonto\ pass\ benefit|•\ azonto\ pass\ benefits|·\ azonto\ pass\ benefit|·\ azonto\ pass\ benefits|azonto\ pass\ benefit\ —|azonto\ pass\ benefits\ —|azonto\ pass\ benefit\ •|azonto\ pass\ benefits\ •|azonto\ pass\ benefit\ \(sauna\)|azonto\ pass\ benefits\ \(sauna\)|azonto\ pass\ benefit\ \(spa\)|azonto\ pass\ benefits\ \(spa\)|azonto\ pass\ benefit\ sauna|azonto\ pass\ benefits\ sauna|azonto\ pass\ benefit\ spa|azonto\ pass\ benefits\ spa|azonto\ pass\ benefit\ for\ pets|azonto\ pass\ benefits\ for\ pets|azonto\ pass\ benefit\ for\ pet|azonto\ pass\ benefits\ for\ pet|azonto\ pass\ benefit\ plus\ perks|azonto\ pass\ benefits\ plus\ perks|azonto\ pass\ benefit\ plus\ benefits|azonto\ pass\ benefits\ plus\ benefits|azonto\ pass\ benefit\ plus\ extras|azonto\ pass\ benefits\ plus\ extras|azonto\ pass\ benefit\ plus\ rewards|azonto\ pass\ benefits\ plus\ rewards|azonto\ pass\ benefit\ plus\ bonuses|azonto\ pass\ benefits\ plus\ bonuses|azonto\ pass\ benefit\ of\ \$450|azonto\ pass\ benefits\ of\ \$450|azonto\ pass\ benefit\ worth\ \$450|azonto\ pass\ benefits\ worth\ \$450|azonto\ pass\ benefit\ up\ to\ \$450|azonto\ pass\ benefits\ up\ to\ \$450|azonto\ pass\ benefit\ \$450|azonto\ pass\ benefits\ \$450|azonto\ pass\ benefit\ of\ \$550|azonto\ pass\ benefits\ of\ \$550|azonto\ pass\ benefit\ worth\ \$550|azonto\ pass\ benefits\ worth\ \$550|azonto\ pass\ benefit\ up\ to\ \$550|azonto\ pass\ benefits\ up\ to\ \$550|azonto\ pass\ benefit\ \$550|azonto\ pass\ benefits\ \$550|azonto\ pass\ benefit\ of\ \$350|azonto\ pass\ benefits\ of\ \$350|azonto\ pass\ benefit\ worth\ \$350|azonto\ pass\ benefits\ worth\ \$350|azonto\ pass\ benefit\ up\ to\ \$350|azonto\ pass\ benefits\ up\ to\ \$350|azonto\ pass\ benefit\ \$350|azonto\ pass\ benefits\ \$350|\$350\ azonto\ pass\ benefit|\$350\ azonto\ pass\ benefits|up\ to\ \$350\ azonto\ pass\ benefit|up\ to\ \$350\ azonto\ pass\ benefits|azonto\ pass\ benefit\ of\ \$1050|azonto\ pass\ benefits\ of\ \$1050|azonto\ pass\ benefit\ worth\ \$1050|azonto\ pass\ benefits\ worth\ \$1050|azonto\ pass\ benefit\ up\ to\ \$1050|azonto\ pass\ benefits\ up\ to\ \$1050|azonto\ pass\ benefit\ \$1050|azonto\ pass\ benefits\ \$1050|\$1050\ azonto\ pass\ benefit|\$1050\ azonto\ pass\ benefits|up\ to\ \$1050\ azonto\ pass\ benefit|up\ to\ \$1050\ azonto\ pass\ benefits|azonto\ pass\ benefit\ for\ dogs|azonto\ pass\ benefits\ for\ dogs|azonto\ pass\ benefit\ for\ cats|azonto\ pass\ benefits\ for\ cats|azonto\ pass\ benefit\ for\ pet\ owners|azonto\ pass\ benefits\ for\ pet\ owners|azonto\ pass\ benefit\ \(dogs\)|azonto\ pass\ benefits\ \(dogs\)|azonto\ pass\ benefit\ \(cats\)|azonto\ pass\ benefits\ \(cats\)|azonto\ pass\ benefit\ 3x\ a\ month|azonto\ pass\ benefits\ 3x\ a\ month|azonto\ pass\ benefit\ 3x\ per\ month|azonto\ pass\ benefits\ 3x\ per\ month|azonto\ pass\ benefit\ 3x\ monthly|azonto\ pass\ benefits\ 3x\ monthly|azonto\ pass\ benefit\ twice\ per\ month|azonto\ pass\ benefits\ twice\ per\ month|azonto\ pass\ benefit\ once\ per\ month|azonto\ pass\ benefits\ once\ per\ month|azonto\ pass\ benefit\ for\ teams|azonto\ pass\ benefits\ for\ teams|azonto\ pass\ benefit\ for\ the\ teams|azonto\ pass\ benefits\ for\ the\ teams|azonto\ pass\ benefit\ payment|azonto\ pass\ benefits\ payment|azonto\ pass\ benefit\ payments|azonto\ pass\ benefits\ payments|azonto\ pass\ benefit\ contribution|azonto\ pass\ benefits\ contribution|azonto\ pass\ benefit\ contributions|azonto\ pass\ benefits\ contributions|azonto\ pass\ benefit\ program\ \$400|azonto\ pass\ benefits\ program\ \$400|azonto\ pass\ benefit\ package\ \$400|azonto\ pass\ benefits\ package\ \$400|azonto\ pass\ benefit\ plan\ \$400|azonto\ pass\ benefits\ plan\ \$400|azonto\ pass\ benefit\ program\ worth\ \$400|azonto\ pass\ benefits\ program\ worth\ \$400|azonto\ pass\ benefit\ package\ worth\ \$400|azonto\ pass\ benefits\ package\ worth\ \$400|free\ azonto\ pass\ benefit\ \$400|free\ azonto\ pass\ benefits\ \$400|azonto\ pass\ benefit\ for\ staff\?|azonto\ pass\ benefits\ for\ staff\?|azonto\ pass\ benefit\ for\ employees\?|azonto\ pass\ benefits\ for\ employees\?|azonto\ pass\ benefit\ for\ staff:|azonto\ pass\ benefits\ for\ staff:|azonto\ pass\ benefit\ for\ employees:|azonto\ pass\ benefits\ for\ employees:|azonto\ pass\ benefit\ for\ team\?|azonto\ pass\ benefits\ for\ team\?|azonto\ pass\ benefit\ for\ teams\?|azonto\ pass\ benefits\ for\ teams\?|azonto\ pass\ benefits\ for\ directors|azonto\ pass\ benefits\ on\ joining|the\ azonto\ pass\ benefits\ for\ employees|azonto\ pass\ benefits\ package\ provided|azonto\ pass\ benefits\ for\ gig\ workers|azonto\ pass\ benefits\ worth\ \$200|azonto\ pass\ benefits\ program\ on\ site|azonto\ pass\ benefit\ \$250|azonto\ pass\ benefit\ for\ ferrets|azonto\ pass\ benefits\ for\ ferrets|azonto\ pass\ benefit\ administration|azonto\ pass\ benefits\ administration|azonto\ pass\ benefit\ provided\ monthly|azonto\ pass\ benefits\ provided\ monthly|azonto\ pass\ benefits\ for\ nurses|azonto\ pass\ benefits\ for\ drivers|azonto\ pass\ benefit\ for\ all\ nurses|azonto\ pass\ benefits\ for\ all\ nurses|azonto\ pass\ benefit\ of\ \$12345|azonto\ pass\ benefits\ of\ \$12345|azonto\ pass\ benefit\ worth\ \$12345|azonto\ pass\ benefits\ worth\ \$12345|azonto\ pass\ benefit\ up\ to\ \$12345|azonto\ pass\ benefits\ up\ to\ \$12345|azonto\ pass\ benefit\ \$12345|azonto\ pass\ benefits\ \$12345|\$12345\ azonto\ pass\ benefit|\$12345\ azonto\ pass\ benefits|up\ to\ \$12345\ azonto\ pass\ benefit|up\ to\ \$12345\ azonto\ pass\ benefits|a\ azonto\-pass\-benefits|a\ azonto\-pass\-benefit\ program|a\ azonto\-pass\-benefits\ program|a\ azonto\-pass\-benefit\ plan|a\ azonto\-pass\-benefits\ plan|a\ azonto\-pass\-benefit\ package|a\ azonto\-pass\-benefits\ package|the\ azonto\-pass\-benefit\ program|the\ azonto\-pass\-benefits\ program|the\ azonto\-pass\-benefit\ plan|the\ azonto\-pass\-benefits\ plan|the\ azonto\-pass\-benefit\ package|the\ azonto\-pass\-benefits\ package|complimentary\ azonto\ pass\ benefit\ for\ volunteers|complimentary\ azonto\ pass\ benefits\ for\ volunteers|complimentary\ azonto\ pass\ benefit\ for\ dependents|complimentary\ azonto\ pass\ benefits\ for\ dependents|complimentary\ azonto\ pass\ benefit\ for\ staff|complimentary\ azonto\ pass\ benefits\ for\ staff|complimentary\ azonto\ pass\ benefit\ for\ employees|complimentary\ azonto\ pass\ benefits\ for\ employees|complimentary\ azonto\-pass\-benefit|complimentary\ azonto\-pass\-benefits|yearly\ azonto\ pass\ benefit\ for\ volunteers|yearly\ azonto\ pass\ benefits\ for\ volunteers|yearly\ azonto\ pass\ benefit\ for\ dependents|yearly\ azonto\ pass\ benefits\ for\ dependents|yearly\ azonto\ pass\ benefit\ for\ staff|yearly\ azonto\ pass\ benefits\ for\ staff|yearly\ azonto\ pass\ benefit\ for\ employees|yearly\ azonto\ pass\ benefits\ for\ employees|yearly\ azonto\-pass\-benefit|yearly\ azonto\-pass\-benefits|azonto\ pass\ benefit\ for\ all\ volunteers|azonto\ pass\ benefits\ for\ all\ volunteers|azonto\ pass\ benefit\ for\ all\ dependents|azonto\ pass\ benefits\ for\ all\ dependents|azonto\ pass\ benefit\ program\ for\ volunteers|azonto\ pass\ benefits\ program\ for\ volunteers|azonto\ pass\ benefit\ program\ for\ dependents|azonto\ pass\ benefits\ program\ for\ dependents|azonto\ pass\ benefit\ plan\ for\ volunteers|azonto\ pass\ benefits\ plan\ for\ volunteers|azonto\ pass\ benefit\ plan\ for\ dependents|azonto\ pass\ benefits\ plan\ for\ dependents|the\ azonto\ pass\-benefit|free\ azonto\-pass\-benefit|free\ azonto\-pass\-benefits|monthly\ azonto\-pass\-benefit|monthly\ azonto\-pass\-benefits|our\ azonto\-pass\-benefit|our\ azonto\-pass\-benefits|your\ azonto\-pass\-benefit|your\ azonto\-pass\-benefits|with\ azonto\-pass\-benefit|with\ azonto\-pass\-benefits|includes\ azonto\-pass\-benefit|includes\ azonto\-pass\-benefits|includes\ a\ azonto\-pass\-benefit|includes\ a\ azonto\-pass\-benefits|includes\ the\ azonto\-pass\-benefit|includes\ the\ azonto\-pass\-benefits|with\ a\ azonto\-pass\-benefit|with\ a\ azonto\-pass\-benefits|with\ the\ azonto\-pass\-benefit|with\ the\ azonto\-pass\-benefits|free\ azonto\ pass\-benefit|free\ azonto\ pass\-benefits|monthly\ azonto\ pass\-benefit|monthly\ azonto\ pass\-benefits|our\ azonto\ pass\-benefit|our\ azonto\ pass\-benefits|azonto\-pass\-benefit\ program|azonto\-pass\-benefits\ program|free\ azonto\-pass\-benefit\ program|monthly\ azonto\-pass\-benefit\ program|azonto\-pass\-benefit\ plan|azonto\-pass\-benefits\ plan|free\ azonto\-pass\-benefit\ plan|monthly\ azonto\-pass\-benefit\ plan|azonto\-pass\-benefit\ package|azonto\-pass\-benefits\ package|free\ azonto\-pass\-benefit\ package|monthly\ azonto\-pass\-benefit\ package|\(azonto\-pass\-benefit\)|\(azonto\-pass\-benefits\)|\(azonto\ pass\ benefits\)|\(azonto\-pass\ benefit\)|\(azonto\-pass\ benefits\)|azonto\-pass\-benefit\.\.\.|azonto\-pass\-benefits\.\.\.|excellent\ azonto\ pass\ benefit|excellent\ azonto\ pass\ benefits|excellent\ azonto\-pass\-benefit|excellent\ azonto\-pass\-benefits|generous\ azonto\-pass\-benefit|generous\ azonto\-pass\-benefits|a\ generous\ azonto\ pass\ benefit|a\ generous\ azonto\ pass\ benefits|a\ generous\ azonto\-pass\-benefit|a\ generous\ azonto\-pass\-benefits|the\ generous\ azonto\ pass\ benefit|the\ generous\ azonto\ pass\ benefits|the\ generous\ azonto\-pass\-benefit|the\ generous\ azonto\-pass\-benefits|great\ azonto\-pass\-benefit|great\ azonto\-pass\-benefits|fantastic\ azonto\ pass\ benefit|fantastic\ azonto\ pass\ benefits|fantastic\ azonto\-pass\-benefit|fantastic\ azonto\-pass\-benefits|amazing\ azonto\-pass\-benefit|amazing\ azonto\-pass\-benefits|superb\ azonto\ pass\ benefit|superb\ azonto\ pass\ benefits|superb\ azonto\-pass\-benefit|superb\ azonto\-pass\-benefits|outstanding\ azonto\-pass\-benefit|outstanding\ azonto\-pass\-benefits|incredible\ azonto\ pass\ benefit|incredible\ azonto\ pass\ benefits|incredible\ azonto\-pass\-benefit|incredible\ azonto\-pass\-benefits|azonto\ pass\ benefit\ provided\ to\ staff|azonto\ pass\ benefits\ provided\ to\ staff|azonto\ pass\ benefit\ provided\ to\ employees|azonto\ pass\ benefits\ provided\ to\ employees|azonto\ pass\ benefit\ provided\ to\ all\ staff|azonto\ pass\ benefits\ provided\ to\ all\ staff|azonto\ pass\ benefit\ provided\ to\ all\ employees|azonto\ pass\ benefits\ provided\ to\ all\ employees|azonto\ pass\ benefit\ on\ offer|azonto\ pass\ benefits\ on\ offer|azonto\ pass\ benefit\ after\ 30\ days|azonto\ pass\ benefits\ after\ 30\ days|azonto\ pass\ benefit\ after\ 60\ days|azonto\ pass\ benefits\ after\ 60\ days|azonto\ pass\ benefit\ after\ 90\ days|azonto\ pass\ benefits\ after\ 90\ days|azonto\ pass\ benefit\ after\ 3\ months|azonto\ pass\ benefits\ after\ 3\ months|azonto\ pass\ benefit\ after\ six\ months|azonto\ pass\ benefits\ after\ six\ months|azonto\ pass\ benefits\ worth\ \$500|azonto\ pass\ benefits\ worth\ \$100|azonto\ pass\ benefit\ valued\ at\ \$500|azonto\ pass\ benefits\ valued\ at\ \$500|azonto\ pass\ benefit\ worth\ 500|azonto\ pass\ benefits\ worth\ 500|azonto\ pass\ benefit\ worth\ 500\ dollars|azonto\ pass\ benefits\ worth\ 500\ dollars|a\ azonto\ pass\ benefit\ on\ offer|the\ azonto\ pass\ benefit\ on\ offer|azonto﻿pass﻿benefit|azonto﻿pass﻿benefits|azonto\ pass﻿benefit|azonto\ pass﻿benefits|azonto﻿pass\ benefit|plus\ a\ azonto\ pass\ benefit|plus\ a\ azonto\ pass\ benefits|plus\ a\ azonto\-pass\-benefit|plus\ a\ azonto\-pass\-benefits|also\ a\ azonto\ pass\ benefit|also\ a\ azonto\ pass\ benefits|also\ a\ azonto\-pass\-benefit|also\ a\ azonto\-pass\-benefits|plus\ the\ azonto\ pass\ benefit|plus\ the\ azonto\ pass\ benefits|plus\ the\ azonto\-pass\-benefit|plus\ the\ azonto\-pass\-benefits|also\ the\ azonto\ pass\ benefit|also\ the\ azonto\ pass\ benefits|also\ the\ azonto\-pass\-benefit|also\ the\ azonto\-pass\-benefits|plus\ azonto\-pass\-benefit|plus\ azonto\-pass\-benefits|also\ azonto\-pass\-benefit|also\ azonto\-pass\-benefits|azonto\ pass\ benefit\ worth\ up\ to\ \$500|azonto\ pass\ benefits\ worth\ up\ to\ \$500|azonto\ pass\ benefit\ worth\ up\ to\ \$100|azonto\ pass\ benefits\ worth\ up\ to\ \$100|azonto\ pass\ benefit\ worth\ up\ to\ \$250|azonto\ pass\ benefits\ worth\ up\ to\ \$250|azonto\ pass\ benefit\ worth\ up\ to\ \$1000|azonto\ pass\ benefits\ worth\ up\ to\ \$1000|azonto\ pass\ benefit\ worth\ up\ to\ 500\ dollars|azonto\ pass\ benefits\ worth\ up\ to\ 500\ dollars|azonto\ pass\ benefit\ on\ offer\ now|azonto\ pass\ benefits\ on\ offer\ now|azonto\ pass\ benefit\ after\ three\ months|azonto\ pass\ benefits\ after\ three\ months|azonto\ pass\ benefit\ after\ 6\ months|azonto\ pass\ benefits\ after\ 6\ months|azonto\ pass\ benefit\ after\ one\ year|azonto\ pass\ benefits\ after\ one\ year|azonto\ pass\ benefit\ after\ 1\ year|azonto\ pass\ benefits\ after\ 1\ year|azonto\ pass\ benefit\ after\ 12\ months|azonto\ pass\ benefits\ after\ 12\ months|azonto\ pass\ benefit\ from\ day\ 1|azonto\ pass\ benefits\ from\ day\ 1|azonto\ pass\ benefit\ starting\ day\ one|azonto\ pass\ benefits\ starting\ day\ one|azonto\ pass\ benefit\ after\ 90\ days\ of\ employment|azonto\ pass\ benefits\ after\ 90\ days\ of\ employment|azonto\ pass\ benefit\ provided\ to\ all\ team\ members|azonto\ pass\ benefits\ provided\ to\ all\ team\ members|azonto\ pass\ benefits\ for\ all\ team\ members|a\ azonto\ pass\ benefit\ worth\ \$500|the\ azonto\ pass\ benefit\ worth\ \$500|a\ azonto\ pass\ benefits\ on\ offer|the\ azonto\ pass\ benefits\ on\ offer|a\ azonto\ pass\ benefit\ on\ offer\ now|the\ azonto\ pass\ benefit\ on\ offer\ now|plus\ a\ azonto\ pass\ benefit\ program|also\ a\ azonto\ pass\ benefit\ program|azonto\ pass\ benefit\ program\ on\ offer|azonto\ pass\ benefits\ program\ on\ offer|azonto\ pass\ benefit\ perk\ on\ offer|azonto\ pass\ benefits\ perk\ on\ offer|azonto\ pass\ benefit\ etc|azonto\ pass\ benefits\ etc|azonto\ pass\ benefit\ etc\.|azonto\ pass\ benefits\ etc\.|azonto\ pass\ benefit\ provided!|azonto\ pass\ benefits\ provided!|azonto\ pass\ benefit\ as\ standard|azonto\ pass\ benefits\ as\ standard|azonto\ pass\ benefit\ included\ now|azonto\ pass\ benefits\ included\ now|azonto\ pass\ benefit\ included\ daily|azonto\ pass\ benefits\ included\ daily|azonto\ pass\ benefit\ included\ weekly|azonto\ pass\ benefits\ included\ weekly|azonto\ pass\ benefit\ included\ monthly|azonto\ pass\ benefits\ included\ monthly|azonto\ pass\ benefit\ included\ today|azonto\ pass\ benefits\ included\ today|azonto\ pass\ benefit\ provided\ now|azonto\ pass\ benefits\ provided\ now|azonto\ pass\ benefit\ provided\ daily|azonto\ pass\ benefits\ provided\ daily|azonto\ pass\ benefit\ provided\ today|azonto\ pass\ benefits\ provided\ today|a\ azonto\ pass\ benefit!|a\ azonto\ pass\ benefits!|the\ azonto\ pass\ benefit!|a\ azonto\ pass\ benefit\ included\ now|the\ azonto\ pass\ benefit\ included\ now|a\ azonto\ pass\ benefit\ etc|the\ azonto\ pass\ benefit\ etc|azonto\-pass\-benefit\ etc|azonto\-pass\-benefits\ etc|azonto\-pass\-benefit\ included\ now|azonto\-pass\-benefits\ included\ now|azonto\ pass\ benefit\ upon\ hire|azonto\ pass\ benefits\ upon\ hire|azonto\ pass\ benefit\ on\ hire|azonto\ pass\ benefits\ on\ hire|azonto\ pass\ benefit\ at\ hire|azonto\ pass\ benefits\ at\ hire|azonto\ pass\ benefit\ upon\ hiring|azonto\ pass\ benefits\ upon\ hiring|azonto\ pass\ benefit\ when\ hired|azonto\ pass\ benefits\ when\ hired|azonto\ pass\ benefit\ after\ hiring|azonto\ pass\ benefits\ after\ hiring|azonto\ pass\ benefit\ upon\ starting|azonto\ pass\ benefits\ upon\ starting|azonto\ pass\ benefit\ on\ starting|azonto\ pass\ benefits\ on\ starting|azonto\ pass\ benefit\ upon\ joining\ us|azonto\ pass\ benefits\ upon\ joining\ us|azonto\ pass\ benefit\ upon\ employment|azonto\ pass\ benefits\ upon\ employment|azonto\ pass\ benefit\ on\ employment|azonto\ pass\ benefits\ on\ employment|azonto\ pass\ benefit\ from\ hire|azonto\ pass\ benefits\ from\ hire|azonto\ pass\ benefit\ upon\ onboarding|azonto\ pass\ benefits\ upon\ onboarding|azonto\ pass\ benefit\ after\ onboarding|azonto\ pass\ benefits\ after\ onboarding|azonto\ pass\ benefit\ upon\ acceptance|azonto\ pass\ benefits\ upon\ acceptance|azonto\ pass\ benefit\ on\ acceptance|azonto\ pass\ benefits\ on\ acceptance|a\ azonto\ pass\ benefit\ upon\ hire|the\ azonto\ pass\ benefit\ upon\ hire|azonto\-pass\-benefit\ upon\ hire|azonto\-pass\-benefits\ upon\ hire|azonto\ pass\ benefit\ effective\ immediately|azonto\ pass\ benefits\ effective\ immediately|azonto\ pass\ benefit\ effective\ on\ hire|azonto\ pass\ benefits\ effective\ on\ hire|azonto\ pass\ benefit\ effective\ upon\ hire|azonto\ pass\ benefits\ effective\ upon\ hire|azonto\ pass\ benefit\ starting\ immediately|azonto\ pass\ benefits\ starting\ immediately|azonto\ pass\ benefit\ available\ immediately|azonto\ pass\ benefits\ available\ immediately|azonto\ pass\ benefit\ from\ the\ start|azonto\ pass\ benefits\ from\ the\ start|azonto\ pass\ benefit\ right\ away|azonto\ pass\ benefits\ right\ away|azonto\ pass\ benefit\ on\ day\ one|azonto\ pass\ benefits\ on\ day\ one|azonto\ pass\ benefit\ from\ your\ first\ day|azonto\ pass\ benefits\ from\ your\ first\ day|azonto\ pass\ benefit\ on\ your\ first\ day|azonto\ pass\ benefits\ on\ your\ first\ day|azonto\ pass\ benefit\ from\ your\ start\ date|azonto\ pass\ benefits\ from\ your\ start\ date|azonto\ pass\ benefit\ on\ your\ start\ date|azonto\ pass\ benefits\ on\ your\ start\ date|azonto\ pass\ benefit\ upon\ your\ start\ date|azonto\ pass\ benefits\ upon\ your\ start\ date|azonto\ pass\ benefit\ effective\ day\ one|azonto\ pass\ benefits\ effective\ day\ one|azonto\ pass\ benefit\ starting\ day\ 1|azonto\ pass\ benefits\ starting\ day\ 1|azonto\ pass\ benefit\ from\ the\ first\ day|azonto\ pass\ benefits\ from\ the\ first\ day|a\ azonto\ pass\ benefit\ effective\ immediately|the\ azonto\ pass\ benefit\ effective\ immediately|azonto\-pass\-benefit\ effective\ immediately|azonto\-pass\-benefits\ effective\ immediately|azonto\ pass\ benefit\ on\ request|azonto\ pass\ benefits\ on\ request|azonto\ pass\ benefit\ upon\ request|azonto\ pass\ benefits\ upon\ request|azonto\ pass\ benefit\ by\ request|azonto\ pass\ benefits\ by\ request|azonto\ pass\ benefit\ available\ on\ request|azonto\ pass\ benefits\ available\ on\ request|azonto\ pass\ benefit\ available\ upon\ request|azonto\ pass\ benefits\ available\ upon\ request|azonto\ pass\ benefit\ on\ demand|azonto\ pass\ benefits\ on\ demand|azonto\ pass\ benefit\ upon\ demand|azonto\ pass\ benefits\ upon\ demand|azonto\ pass\ benefit\ by\ demand|azonto\ pass\ benefits\ by\ demand|azonto\ pass\ benefit\ available\ on\ demand|azonto\ pass\ benefits\ available\ on\ demand|azonto\ pass\ benefit\ when\ requested|azonto\ pass\ benefits\ when\ requested|azonto\ pass\ benefit\ if\ requested|azonto\ pass\ benefits\ if\ requested|azonto\ pass\ benefit\ as\ requested|azonto\ pass\ benefits\ as\ requested|azonto\ pass\ benefit\ on\ application|azonto\ pass\ benefits\ on\ application|azonto\ pass\ benefit\ upon\ application|azonto\ pass\ benefits\ upon\ application|azonto\ pass\ benefit\ by\ application|azonto\ pass\ benefits\ by\ application|azonto\ pass\ benefit\ when\ you\ apply|azonto\ pass\ benefits\ when\ you\ apply|a\ azonto\ pass\ benefit\ on\ request|the\ azonto\ pass\ benefit\ on\ request|azonto\-pass\-benefit\ on\ request|azonto\-pass\-benefits\ on\ request|azonto\ pass\ benefit\ tax\-free|azonto\ pass\ benefits\ tax\-free|azonto\ pass\ benefit\ tax\ free|azonto\ pass\ benefits\ tax\ free|azonto\ pass\ benefit\ pre\-tax|azonto\ pass\ benefits\ pre\-tax|azonto\ pass\ benefit\ post\-tax|azonto\ pass\ benefits\ post\-tax|azonto\ pass\ benefit\ after\ tax|azonto\ pass\ benefits\ after\ tax|azonto\ pass\ benefit\ before\ tax|azonto\ pass\ benefits\ before\ tax|azonto\ pass\ benefit\ tax\ exempt|azonto\ pass\ benefits\ tax\ exempt|azonto\ pass\ benefit\ tax\-exempt|azonto\ pass\ benefits\ tax\-exempt|azonto\ pass\ benefit\ grossed\ up|azonto\ pass\ benefits\ grossed\ up|azonto\ pass\ benefit\ net\ of\ tax|azonto\ pass\ benefits\ net\ of\ tax|azonto\ pass\ benefit\ tax\ advantaged|azonto\ pass\ benefits\ tax\ advantaged|azonto\ pass\ benefit\ tax\-advantaged|azonto\ pass\ benefits\ tax\-advantaged|azonto\ pass\ benefit\ with\ tax\ relief|azonto\ pass\ benefits\ with\ tax\ relief|azonto\ pass\ benefit\ including\ tax\ relief|azonto\ pass\ benefits\ including\ tax\ relief|azonto\ pass\ benefit\ tax\ deductible|azonto\ pass\ benefits\ tax\ deductible|azonto\ pass\ benefit\ tax\-deductible|azonto\ pass\ benefits\ tax\-deductible|a\ azonto\ pass\ benefit\ tax\-free|the\ azonto\ pass\ benefit\ tax\-free|azonto\-pass\-benefit\ tax\-free|azonto\-pass\-benefits\ tax\-free|azonto\ pass\ benefit\ paid\ in\ cash|azonto\ pass\ benefits\ paid\ in\ cash|azonto\ pass\ benefit\ paid\ by\ card|azonto\ pass\ benefits\ paid\ by\ card|azonto\ pass\ benefit\ paid\ via\ payroll|azonto\ pass\ benefits\ paid\ via\ payroll|azonto\ pass\ benefit\ in\ cash|azonto\ pass\ benefits\ in\ cash|azonto\ pass\ benefit\ by\ cheque|azonto\ pass\ benefits\ by\ cheque|azonto\ pass\ benefit\ by\ check|azonto\ pass\ benefits\ by\ check|azonto\ pass\ benefit\ via\ bank\ transfer|azonto\ pass\ benefits\ via\ bank\ transfer|azonto\ pass\ benefit\ by\ bank\ transfer|azonto\ pass\ benefits\ by\ bank\ transfer|azonto\ pass\ benefit\ direct\ deposit|azonto\ pass\ benefits\ direct\ deposit|azonto\ pass\ benefit\ in\ advance|azonto\ pass\ benefits\ in\ advance|azonto\ pass\ benefit\ in\ arrears|azonto\ pass\ benefits\ in\ arrears|azonto\ pass\ benefit\ upfront|azonto\ pass\ benefits\ upfront|azonto\ pass\ benefit\ on\ payday|azonto\ pass\ benefits\ on\ payday|azonto\ pass\ benefit\ paid\ monthly|azonto\ pass\ benefits\ paid\ monthly|azonto\ pass\ benefit\ paid\ weekly|azonto\ pass\ benefits\ paid\ weekly|azonto\ pass\ benefit\ paid\ annually|azonto\ pass\ benefits\ paid\ annually|a\ azonto\ pass\ benefit\ paid\ in\ cash|the\ azonto\ pass\ benefit\ paid\ in\ cash|azonto\-pass\-benefit\ paid\ in\ cash|azonto\-pass\-benefits\ paid\ in\ cash|azonto\ pass\ benefit\ subject\ to\ approval|azonto\ pass\ benefits\ subject\ to\ approval|azonto\ pass\ benefit\ upon\ approval|azonto\ pass\ benefits\ upon\ approval|azonto\ pass\ benefit\ after\ approval|azonto\ pass\ benefits\ after\ approval|azonto\ pass\ benefit\ with\ manager\ approval|azonto\ pass\ benefits\ with\ manager\ approval|azonto\ pass\ benefit\ subject\ to\ eligibility|azonto\ pass\ benefits\ subject\ to\ eligibility|azonto\ pass\ benefit\ if\ eligible|azonto\ pass\ benefits\ if\ eligible|azonto\ pass\ benefit\ when\ eligible|azonto\ pass\ benefits\ when\ eligible|azonto\ pass\ benefit\ for\ eligible\ employees|azonto\ pass\ benefits\ for\ eligible\ employees|azonto\ pass\ benefit\ for\ eligible\ staff|azonto\ pass\ benefits\ for\ eligible\ staff|azonto\ pass\ benefit\ while\ supplies\ last|azonto\ pass\ benefits\ while\ supplies\ last|azonto\ pass\ benefit\ limited\ availability|azonto\ pass\ benefits\ limited\ availability|azonto\ pass\ benefit\ first\ come\ first\ served|azonto\ pass\ benefits\ first\ come\ first\ served|azonto\ pass\ benefit\ subject\ to\ change|azonto\ pass\ benefits\ subject\ to\ change|azonto\ pass\ benefit\ may\ change|azonto\ pass\ benefits\ may\ change|azonto\ pass\ benefit\ at\ company\ discretion|azonto\ pass\ benefits\ at\ company\ discretion|azonto\ pass\ benefit\ with\ approval|azonto\ pass\ benefits\ with\ approval|a\ azonto\ pass\ benefit\ subject\ to\ approval|the\ azonto\ pass\ benefit\ subject\ to\ approval|azonto\-pass\-benefit\ subject\ to\ approval|azonto\-pass\-benefits\ subject\ to\ approval|azonto\ pass\ benefit\ via\ payroll|azonto\ pass\ benefits\ via\ payroll|azonto\ pass\ benefit\ through\ payroll|azonto\ pass\ benefits\ through\ payroll|azonto\ pass\ benefit\ enrollment|azonto\ pass\ benefits\ enrollment|azonto\ pass\ benefit\ enrolment|azonto\ pass\ benefits\ enrolment|azonto\ pass\ benefit\ for\ households|azonto\ pass\ benefits\ for\ households|azonto\ pass\ benefit\ \(hybrid\)|azonto\ pass\ benefits\ \(hybrid\)|azonto\ pass\ benefits\ \(remote\)|azonto\ pass\ benefit\ \(onsite\)|azonto\ pass\ benefits\ \(onsite\)|azonto\ pass\ benefit\ payroll\ deduction|azonto\ pass\ benefits\ payroll\ deduction|competitive\ azonto\ pass\ benefit|competitive\ azonto\ pass\ benefits|a\ competitive\ azonto\ pass\ benefit|the\ competitive\ azonto\ pass\ benefit|azonto\-pass\-benefit\ via\ payroll|azonto\-pass\-benefits\ via\ payroll|azonto\-pass\-benefit\ enrollment|azonto\-pass\-benefits\ enrollment|competitive\ azonto\-pass\-benefit|competitive\ azonto\-pass\-benefits|azonto\ pass\ benefit\ via\ direct\ deposit|azonto\ pass\ benefits\ via\ direct\ deposit|azonto\ pass\ benefit\ through\ direct\ deposit|azonto\ pass\ benefits\ through\ direct\ deposit|azonto\ pass\ benefit\ upon\ enrollment|azonto\ pass\ benefits\ upon\ enrollment|azonto\ pass\ benefit\ on\ enrollment|azonto\ pass\ benefits\ on\ enrollment|azonto\ pass\ benefit\ \(full\-time\)|azonto\ pass\ benefits\ \(full\-time\)|azonto\ pass\ benefit\ \(part\-time\)|azonto\ pass\ benefits\ \(part\-time\)|an\ excellent\ azonto\ pass\ benefit|the\ excellent\ azonto\ pass\ benefit|azonto\-pass\-benefit\ via\ direct\ deposit|azonto\-pass\-benefits\ via\ direct\ deposit|azonto\-pass\-benefit\ upon\ enrollment|azonto\-pass\-benefits\ upon\ enrollment|azonto\ pass\ benefit\ for\ union\ members|azonto\ pass\ benefits\ for\ union\ members|azonto\ pass\ benefit\ for\ caregivers|azonto\ pass\ benefits\ for\ caregivers|azonto\ pass\ benefit\ for\ owners|azonto\ pass\ benefits\ for\ owners|azonto\ pass\ benefit\ for\ founders|azonto\ pass\ benefits\ for\ founders|azonto\ pass\ benefit\ for\ coordinators|azonto\ pass\ benefits\ for\ coordinators|azonto\ pass\ benefit\ for\ specialists|azonto\ pass\ benefits\ for\ specialists|azonto\ pass\ benefit\ for\ analysts|azonto\ pass\ benefits\ for\ analysts|azonto\ pass\ benefit\ for\ engineers|azonto\ pass\ benefits\ for\ engineers|azonto\ pass\ benefit\ for\ designers|azonto\ pass\ benefits\ for\ designers|azonto\ pass\ benefit\ for\ developers|azonto\ pass\ benefits\ for\ developers|azonto\ pass\ benefit\ for\ operators|azonto\ pass\ benefits\ for\ operators|azonto\ pass\ benefit\ for\ technicians|azonto\ pass\ benefits\ for\ technicians|azonto\ pass\ benefit\ for\ hourly\ workers|azonto\ pass\ benefits\ for\ hourly\ workers|azonto\ pass\ benefit\ for\ onsite\ workers|azonto\ pass\ benefits\ for\ onsite\ workers|azonto\ pass\ benefit\ is\ available|azonto\ pass\ benefit\ is\ offered|azonto\ pass\ benefits\ are\ available|azonto\ pass\ benefits\ are\ offered|comes\ with\ azonto\ pass\ benefit|comes\ with\ azonto\ pass\ benefits|azonto\ pass\ benefit\ 100\ dollars|azonto\ pass\ benefits\ 100\ dollars|azonto\ pass\ benefit\ \+\ more|azonto\ pass\ benefits\ \+\ more|free\ azonto\ pass\ benefit\ included|free\ azonto\ pass\ benefits\ included|free\ azonto\ pass\ benefit\ provided|free\ azonto\ pass\ benefits\ provided|free\ azonto\ pass\ benefit\ offered|free\ azonto\ pass\ benefits\ offered|free\ azonto\ pass\ benefit\ available|free\ azonto\ pass\ benefits\ available|monthly\ azonto\ pass\ benefit\ included|monthly\ azonto\ pass\ benefits\ included|monthly\ azonto\ pass\ benefit\ provided|monthly\ azonto\ pass\ benefits\ provided|monthly\ azonto\ pass\ benefit\ offered|monthly\ azonto\ pass\ benefits\ offered|monthly\ azonto\ pass\ benefit\ available|monthly\ azonto\ pass\ benefits\ available)[.!)]?$/.test(x));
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
