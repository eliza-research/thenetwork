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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:musette\ voucher\ benefit|musette\ voucher\ benefit\ program|musette\ voucher\ provided\ benefit|musette\ voucher\ allowance\ benefit|musette\ voucher\ stipend\ benefit|musette\ voucher\ coverage\ benefit|musette\ voucher\ perk\ benefit\ program|musette\ voucher\ access\ benefit\ program|musette\ voucher\ benefit\ provided|employee\ musette\ voucher\ benefit|musette\ voucher\ benefit\ program\ provided|musette\ voucher\ benefits|musette\ voucher\ benefit\ included|musette\ voucher\ benefit\ package|includes\ musette\ voucher\ benefit|free\ musette\ voucher\ benefit|musette\ voucher\ benefit\-program|musette\-voucher\ benefit\-program|musette\ voucher\ benefit\ plan|musette\ voucher\ benefit\ offered|musette\ voucher\ benefits\ program|musette\ voucher\-benefit|musette\-voucher\ benefit|musette\-voucher\-benefit|musette\ voucher\-benefit\ program|musette\ voucher\ benefits\ package|employee\ musette\ voucher\ benefits|musette\ voucher\ benefits\ included|musette\-voucher\ benefits|musette\ voucher\ benefits\ plan|musette\ voucher\ benefits\ offered|includes\ musette\ voucher\ benefits|free\ musette\ voucher\ benefits|a\ musette\ voucher\ benefit|the\ musette\ voucher\ benefit|\(musette\ voucher\ benefit\)|musette\ voucher\ benefit\?|musette\ voucher\ benefit:|musette–voucher\ benefit|a\ musette\ voucher\ benefits|the\ musette\ voucher\ benefits|free\ musette\ voucher\ benefits\ program|includes\ musette\ voucher\ benefit\ program|free\ musette\ voucher\ benefit\ program|musette\ voucher\ benefit\ available|musette\ voucher\ benefits\ available|our\ musette\ voucher\ benefit|with\ musette\ voucher\ benefit|musette\ voucher–benefit|musette\ voucher\ benefit\ for\ employees|musette\ voucher\ benefits\ for\ employees|musette\ voucher\ benefit\ for\ staff|musette\ voucher\ benefits\ for\ staff|musette\ voucher\ benefit\ for\ all\ staff|musette\ voucher\ benefits\ for\ all\ staff|musette—voucher\ benefit|musette\ voucher—benefit|musette—voucher\ benefits|musette\ voucher—benefits|musette–voucher\ benefits|musette\ voucher–benefits|musette\ voucher\-benefits|musette\-voucher\-benefits|musette\ voucher\-benefits\ program|musette\-voucher\ benefits\ program|musette\ voucher\ benefit\ for\ all\ employees|musette\ voucher\ benefits\ for\ all\ employees|musette\-voucher\ benefit\ program|musette\-voucher\ benefit\ plan|musette\-voucher\ benefits\ plan|musette\ voucher\ benefit\ programs|musette\ voucher\ benefits\ programs|musette\ voucher\ benefits\-program|musette–voucher\ benefit\ program|musette—voucher\ benefit\ program|a\ musette\ voucher\ benefit\ program|the\ musette\ voucher\ benefit\ program|a\ musette\ voucher\ benefits\ program|musette–voucher–benefit|musette–voucher–benefits|musette—voucher—benefit|musette\ voucher\ benefit\ for\ team|musette\ voucher\ benefits\ for\ team|musette\ voucher\ benefit\ for\ the\ team|musette\ voucher\ benefits\ for\ the\ team|including\ musette\ voucher\ benefit|including\ musette\ voucher\ benefits|includes\ a\ musette\ voucher\ benefit|includes\ the\ musette\ voucher\ benefit|including\ a\ musette\ voucher\ benefit|including\ the\ musette\ voucher\ benefit|your\ musette\ voucher\ benefit|musette\ voucher\ benefit\ packages|musette\ voucher\ benefit\ plans|musette\ voucher\ benefits\ packages|musette\ voucher\ benefits\ plans|musette\ voucher\ benefit\ for\ everyone|musette\ voucher\ benefits\ for\ everyone|musette\ voucher\ benefit\ for\ members|musette\ voucher\ benefit\ for\ workers|musette—voucher—benefits|musette\ voucher\ benefit\ for\ team\ members|musette\ voucher\ benefit\ for\ colleagues|musette\ voucher\ benefits\ for\ colleagues|musette\ voucher\ benefit\ for\ teammates|musette\ voucher\ benefits\ for\ teammates|musette\ voucher\ benefits\ for\ workers|musette\ voucher\ benefit\ for\ all\ workers|musette\ voucher\ benefit\ for\ personnel|musette\ voucher\ benefits\ for\ personnel|musette\ voucher\ benefits\ for\ all\ workers|musette\ voucher\ benefits\ for\ all\ members|musette\ voucher\ benefit\ for\ all\ members|musette\ voucher\ benefit\ program\ for\ employees|musette\ voucher\ benefits\ program\ for\ employees|musette\ voucher\ benefit\ plan\ for\ staff|musette\ voucher\ benefits\ plan\ for\ staff|musette\ voucher\ benefit\ program\ for\ staff|musette\ voucher\ benefit\ plan\ for\ employees|musette\ voucher\ benefits\ program\ for\ staff|musette\ voucher\ benefits\ plan\ for\ employees|musette\ voucher\ benefit\ for\ our\ staff|musette\ voucher\ benefits\ for\ our\ staff|musette\ voucher\ benefit\ for\ our\ team|musette\ voucher\ benefits\ for\ our\ team|musette\ voucher\ benefit\ for\ our\ employees|employee\ musette\ voucher\ benefit\ program|employee\ musette\ voucher\ benefits\ program|employee\ musette\ voucher\ benefit\ plan|employees\ musette\ voucher\ benefit\ program|staff\ musette\ voucher\ benefit\ program|monthly\ musette\ voucher\ benefit|monthly\ musette\ voucher\ benefits|monthly\ musette\ voucher\ benefit\ program|monthly\ musette\ voucher\ benefits\ program|monthly\ musette\ voucher\ benefit\ plan|monthly\ musette\ voucher\ benefits\ plan|free\ musette\ voucher\ benefit\ plan|free\ musette\ voucher\ benefits\ plan|musette\ voucher\ benefit\ plan\ provided|musette\ voucher\ benefits\ plan\ provided|musette\ voucher\ benefit\ package\ provided|our\ musette\ voucher\ benefits|musette\-voucher\ benefit\ for\ staff|musette\-voucher\ benefits\ for\ staff|musette\-voucher\ benefit\ for\ employees|musette\-voucher\ benefit\ for\ team|musette\-voucher\ benefit\ for\ all\ employees|musette\-voucher\ benefit\ for\ all\ staff|musette\ voucher\ benefit\ for\ contractors|musette\ voucher\ benefits\ for\ contractors|musette\ voucher\ benefit\ scheme|musette\ voucher\ benefits\ scheme|a\ musette\-voucher\-benefit|a\ musette\-voucher\ benefit|a\ musette\ voucher\-benefit|the\ musette\-voucher\-benefit|the\ musette\-voucher\ benefits|the\ musette\ voucher\-benefits|the\ musette\-voucher\-benefits|musette\-voucher\ benefits\ programs|musette\-voucher\-benefits\ programs|musette\ voucher\-benefits\ programs|annual\ musette\ voucher\ benefit|annual\ musette\ voucher\ benefits|annual\ musette\ voucher\ benefit\ program|annual\ musette\ voucher\ benefit\ plan|musette\ voucher\ benefit\ for\ interns|musette\ voucher\ benefits\ for\ interns|musette\ voucher\ benefit\ program\ for\ interns|generous\ musette\ voucher\ benefit|generous\ musette\ voucher\ benefits|musette\ voucher\ benefit\ for\ you|musette\ voucher\ benefits\ for\ you|with\ a\ musette\ voucher\ benefit|with\ a\ musette\ voucher\ benefits|musette\ voucher\ benefit\ program\ for\ team|musette\ voucher\ benefits\ program\ for\ team|musette\ voucher\ benefit\ plan\ for\ team|musette\ voucher\ benefits\ plan\ for\ team|musette\ voucher\ benefit\ program\ for\ the\ team|musette\ voucher\ benefit\ plan\ for\ the\ team|musette\ voucher\ benefit\ program\ for\ our\ team|musette\ voucher\ benefit\ plan\ for\ our\ team|musette\ voucher\ benefit\ package\ for\ team|musette\ voucher\ benefits\ package\ for\ team|musette\ voucher\ benefit\ programs\ for\ team|musette\ voucher\ benefit\ plans\ for\ team|musette\ voucher\ benefit\ for\ new\ hires|musette\ voucher\ benefits\ for\ new\ hires|musette\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ musette\ voucher\ benefit|quarterly\ musette\ voucher\ benefits|quarterly\ musette\ voucher\ benefit\ program|quarterly\ musette\ voucher\ benefit\ plan|musette\ vouchers\ benefit|musette\ vouchers\ benefits|musette\ voucher\ benefit\ monthly|musette\ voucher\ benefits\ monthly|wellness\ musette\ voucher\ benefit|musette\ voucher\ benefit\.\.\.|musette\ voucher\ benefit\ program\ for\ all\ employees|musette\ voucher\ benefit\ plan\ for\ all\ staff|musette\ voucher\ benefit\ package\ for\ employees|musette\ voucher\ benefit\ program\ for\ contractors|musette\ voucher\ benefit\ scheme\ for\ employees|musette\ voucher\ benefit\ for\ all\ team\ members|musette\ voucher\ benefit\ available\ for\ employees|musette\ voucher\ benefit\ included\ for\ staff|musette\ voucher\ benefit\ stipend|musette\ voucher\ benefit\ of\ \$100|musette\ voucher\ benefits\ program\ for\ all\ employees|musette\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ musette\ voucher\ benefit|free\ monthly\ musette\ voucher\ benefits|monthly\ free\ musette\ voucher\ benefit|free\ weekly\ musette\ voucher\ benefit|free\ annual\ musette\ voucher\ benefit|free\ quarterly\ musette\ voucher\ benefit|weekly\ musette\ voucher\ benefit|weekly\ musette\ voucher\ benefits|daily\ musette\ voucher\ benefit|daily\ musette\ voucher\ benefits|generous\ musette\ voucher\ benefit\ program|generous\ musette\ voucher\ benefits\ program|generous\ musette\ voucher\ benefit\ plan|generous\ musette\ voucher\ benefit\ package|monthly\ musette\ voucher\ benefit\ package|monthly\ musette\ voucher\ benefits\ package|annual\ musette\ voucher\ benefit\ package|quarterly\ musette\ voucher\ benefit\ package|weekly\ musette\ voucher\ benefit\ package|monthly\ musette\ voucher\ stipend\ benefit|musette\ voucher\ benefit\ entitlement|musette\ voucher\ benefits\ entitlement|musette\ voucher\ benefit\ offer|musette\ voucher\ benefits\ offer|musette\ voucher\ benefit\ perk|musette\ voucher\ benefits\ perk|musette\ voucher\ benefit\ available\ for\ staff|musette\ voucher\ benefit\ \(included\)|musette\ voucher\ benefits\ \(included\)|free\ musette\ voucher\ benefit\ for\ staff|free\ musette\ voucher\ benefits\ for\ staff|free\ musette\ voucher\ benefit\ for\ employees|free\ musette\ voucher\ benefits\ for\ employees|free\ musette\ voucher\ benefit\ for\ team|free\ musette\ voucher\ benefit\ for\ all\ staff|free\ musette\ voucher\ benefit\ for\ our\ staff|free\ musette\ voucher\ benefit\ for\ our\ team|our\ musette\ voucher\ benefit\ program|our\ musette\ voucher\ benefits\ program|our\ musette\ voucher\ benefit\ plan|our\ musette\ voucher\ benefits\ plan|our\ musette\ voucher\ benefit\ package|our\ musette\ voucher\ benefits\ package|your\ musette\ voucher\ benefit\ program|your\ musette\ voucher\ benefit\ plan|musette\ voucher\ benefit\ for\ remote\ staff|musette\ voucher\ benefits\ for\ remote\ staff|musette\ voucher\ benefit\ for\ remote\ employees|musette\ voucher\ benefits\ for\ remote\ employees|musette\ voucher\ benefit\ for\ remote\ team|musette\ voucher\ benefit\ for\ remote\ workers|musette\ voucher\ benefit\ for\ remote\ team\ members|remote\ musette\ voucher\ benefit|remote\ musette\ voucher\ benefits|remote\ musette\ voucher\ benefit\ program|musette\ voucher\ benefit\ for\ hybrid\ staff|musette\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ musette\ voucher\ benefit|musette\ voucher\ benefit\ for\ on\-site\ staff|staff\ musette\ voucher\ benefit|staff\ musette\ voucher\ benefits|musette\ voucher\ benefit\ schemes|musette\ voucher\ benefits\ schemes|musette\ voucher\ benefit\ of\ \$50|musette\ voucher\ benefits\ of\ \$50|musette\ voucher\ benefit\ of\ \$25|musette\ voucher\ benefit\ of\ \$200|monthly\ free\ musette\ voucher\ benefits|free\ monthly\ musette\ voucher\ benefit\ program|with\ musette\ voucher\ benefits|with\ the\ musette\ voucher\ benefit|with\ the\ musette\ voucher\ benefits|our\ musette\ voucher\ benefit\ for\ staff|our\ musette\ voucher\ benefits\ for\ staff|our\ musette\ voucher\ benefit\ for\ employees|our\ musette\ voucher\ benefit\ for\ team|your\ musette\ voucher\ benefit\ for\ staff|musette\ voucher\ benefits\ provided|musette\ voucher\ benefit\ provided\ for\ staff|weekly\ musette\ voucher\ benefit\ program|weekly\ musette\ voucher\ benefits\ program|weekly\ musette\ voucher\ benefit\ plan|daily\ musette\ voucher\ benefit\ program|musette\ voucher\ benefit\ for\ part\-timers|musette\ voucher\ benefits\ for\ part\-timers|musette\ voucher\ benefit\ for\ part\-time\ staff|musette\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ musette\ voucher\ benefit|complimentary\ musette\ voucher\ benefits|musette\ voucher\ benefit\ for\ vendors|musette\ voucher\ benefits\ for\ vendors|musette\ voucher\ benefit\ onsite|musette\ voucher\ benefits\ onsite|musette\ voucher\ benefit\ on\-site|musette\ voucher\ benefit\ for\ seasonal\ staff|musette\ voucher\ benefits\ for\ seasonal\ staff|musette\ voucher\ benefit\ for\ temporary\ staff|musette\ voucher\ benefits\ for\ temporary\ staff|musette\ voucher\ benefit\ for\ contract\ staff|musette\ voucher\ benefits\ for\ contract\ staff|musette\ voucher\ benefits\ for\ on\-site\ staff|musette\ voucher\ benefits\ for\ on\-site\ employees|musette\ voucher\ benefits\ for\ hybrid\ staff|musette\ voucher\ benefits\ for\ hybrid\ employees|musette\ voucher\ benefit\ for\ hybrid\ team|musette\ voucher\ benefits\ for\ hybrid\ team|musette\ voucher\ benefits\ for\ remote\ workers|musette\ voucher\ benefit\ for\ on\-site\ team|musette\ voucher\ benefits\ for\ on\-site\ team|musette\ voucher\ benefit\ for\ on\-site\ workers|musette\ voucher\ benefits\ for\ on\-site\ workers|musette\ voucher\ benefit\ included\ for\ everyone|musette\ voucher\ benefits\ included\ for\ everyone|musette\ voucher\ benefit\ \(free\)|musette\ voucher\ benefits\ \(free\)|musette\ voucher\ benefit\ for\ seasonal\ employees|musette\ voucher\ benefit\ for\ temporary\ employees|seasonal\ musette\ voucher\ benefit|temporary\ musette\ voucher\ benefit|musette\ voucher\ benefit\ for\ seasonal\ workers|musette\ voucher\ benefits\ for\ seasonal\ workers|musette\ voucher\ benefit\ for\ contract\ workers|musette\ voucher\ benefits\ for\ contract\ workers|musette\ voucher\ benefit\ for\ hybrid\ workers|musette\ voucher\ benefits\ for\ hybrid\ workers|musette\ voucher\ benefit\ options|musette\ voucher\ benefits\ options|musette\ voucher\ benefit\ option|musette\ voucher\ benefit\ for\ volunteers|musette\ voucher\ benefits\ for\ volunteers|musette\ voucher\ benefits\?|musette\ voucher\ benefits:|musette\ voucher\ benefits\.|musette\ voucher\ benefits!|musette\ voucher\ benefits\)|musette\ voucher\ benefit\ included\ for\ all|employees\ musette\ voucher\ benefit|employees\ musette\ voucher\ benefits|a\ musette\ voucher\ benefit\ for\ employees|a\ musette\ voucher\ benefit\ for\ staff|the\ musette\ voucher\ benefit\ for\ employees|the\ musette\ voucher\ benefit\ for\ staff|musette\ voucher\ benefit\ for\ the\ whole\ team|musette\ voucher\ benefits\ for\ the\ whole\ team|musette\ voucher\ benefit\ for\ everybody|musette\ voucher\ benefits\ for\ everybody|paid\ musette\ voucher\ benefit|paid\ musette\ voucher\ benefits|musette\ voucher\ benefit\ reimbursement|musette\ voucher\ benefits\ reimbursement|musette\ voucher\ benefit\ for\ new\ staff|musette\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ musette\ voucher\ benefit|includes\ generous\ musette\ voucher\ benefit|musette\ voucher\ benefit\ for\ new\ employees|musette\ voucher\ benefits\ for\ new\ employees|musette\ voucher\ benefit\ for\ all|musette\ voucher\ benefits\ for\ all|musette\ voucher\ benefit\ for\ the\ staff|musette\ voucher\ benefits\ for\ the\ staff|musette\ voucher\ benefit\ for\ the\ employees|musette\ voucher\ benefits\ for\ the\ employees|musette\ voucher\ benefit\ for\ people|musette\ voucher\ benefits\ for\ people|musette\ voucher\ benefit\ for\ the\ office|musette\ voucher\ benefits\ for\ the\ office|offers\ musette\ voucher\ benefit|offers\ musette\ voucher\ benefits|musette\ voucher\ benefit\ at\ no\ cost|musette\ voucher\ benefits\ at\ no\ cost|musette\ voucher\ benefit\ annually|musette\ voucher\ benefits\ annually|musette\ voucher\ benefit\ yearly|musette\ voucher\ benefits\ yearly|musette\ voucher\ benefit\ for\ staff\ members|musette\ voucher\ benefits\ for\ staff\ members|musette\ voucher\ benefit\ of\ \$75|musette\ voucher\ benefit\ of\ \$150|musette\ voucher\ benefit\ of\ \$1000|yearly\ musette\ voucher\ benefit|yearly\ musette\ voucher\ benefits|we\ offer\ a\ musette\ voucher\ benefit|we\ offer\ musette\ voucher\ benefit|musette\ voucher\ benefit\ applies|musette\ voucher\ benefits\ apply|musette\ voucher\ benefit\ eligibility|musette\ voucher\ benefits\ eligibility|musette\ voucher\ benefit\ for\ freelancers|musette\ voucher\ benefits\ for\ freelancers|musette\ voucher\ benefit\ for\ gig\ workers|musette\ voucher\ benefit\ for\ shift\ workers|musette\ voucher\ benefit\ for\ night\ staff|musette\ voucher\ benefit\ for\ weekend\ staff|musette\ voucher\ benefit\ for\ hourly\ staff|musette\ voucher\ benefit\ for\ managers|musette\ voucher\ benefit\ for\ directors|musette\ voucher\ benefit\ for\ drivers|musette\ voucher\ benefit\ for\ nurses|musette\ voucher\ benefit\ for\ trainees|musette\ voucher\ benefit\ for\ part\-time\ workers|musette\ voucher\ benefits\ for\ part\-time\ workers|musette\ voucher\ benefit\ for\ full\-time\ workers|musette\ voucher\ benefits\ for\ full\-time\ workers|musette\ voucher\ benefit\ for\ our\ contractors|musette\ voucher\ benefits\ for\ our\ contractors|musette\ voucher\ benefit\ of\ \$250|musette\ voucher\ benefit\ of\ \$300|musette\ voucher\ benefit\ worth\ \$100|musette\ voucher\ benefit\ worth\ \$500|musette\ voucher\ benefit\ up\ to\ \$100|musette\ voucher\ benefits\ up\ to\ \$100|musette\ voucher\ benefit\ \(monthly\)|musette\ voucher\ benefits\ \(monthly\)|musette\ voucher\ benefit\ \(remote\)|musette\ voucher\ benefit\ \(for\ employees\)|musette\ voucher\ benefit\ subsidy|musette\ voucher\ benefit\ discount|musette\ voucher\ benefit\ voucher|subsidized\ musette\ voucher\ benefit|subsidized\ musette\ voucher\ benefits|company\ musette\ voucher\ benefit|company\ musette\ voucher\ benefits|musette\ voucher\ benefit\ –\ program|musette\ voucher\ benefit\ –\ included|musette\ voucher\ benefit!!|musette\ voucher\ benefits!!|musette\ voucher\ benefit!\?|musette\ voucher\ benefit\ for\ students|musette\ voucher\ benefits\ for\ students|musette\ voucher\ benefit\ for\ learners|musette\ voucher\ benefits\ for\ learners|musette\ voucher\ benefit\ for\ pupils|musette\ voucher\ benefit\ for\ teachers|musette\ voucher\ benefit\ for\ parents|musette\ voucher\ benefit\ for\ graduates|musette\ voucher\ benefit\ for\ alumni|musette\ voucher\ benefit\ for\ a\ student|student\ musette\ voucher\ benefit|student\ musette\ voucher\ benefits|musette\ voucher\ benefit\ credit|musette\ voucher\ benefits\ credit|musette\ voucher\ benefit\ credits|musette\ voucher\ benefit\ worth\ \$250|musette\ voucher\ benefits\ worth\ \$250|musette\ voucher\ benefit\ worth\ \$50|musette\ voucher\ benefit\ worth\ \$200|musette\ voucher\ benefit\ worth\ \$75|musette\ voucher\ benefit\ worth\ \$150|musette\ voucher\ benefit\ of\ \$500|musette\ voucher\ benefits\ of\ \$500|musette\ voucher\ benefit\ up\ to\ \$250|musette\ voucher\ benefits\ up\ to\ \$250|musette\ voucher\ benefit\ allowance|musette\ voucher\ benefits\ allowance|musette\ voucher\ benefit\ cashback|musette\ voucher\ benefit\ rebate|musette\ voucher\ benefit\ refund|musette\ voucher\ benefit\-programs|musette\ voucher\ benefits\-programs|musette\ voucher\ benefit\-plans|musette\ voucher\ benefit\-packages|musette\ voucher\ benefit–program|musette\ voucher\ benefit–programs|musette\ voucher\ benefit–plan|musette\ voucher\ benefit–plans|musette\ voucher\ benefit–package|musette\ voucher\ benefit–packages|musette\ voucher\ benefits–program|musette\ voucher\ benefits–programs|musette\ voucher\ benefit—program|musette\ voucher\ benefit—programs|musette\ voucher\ benefit—plan|musette\ voucher\ benefit—package|musette\ voucher\ benefit\ \(staff\)|musette\ voucher\ benefits\ \(staff\)|musette\ voucher\ benefit\ \(employees\)|musette\ voucher\ benefit\ \(team\)|musette\ voucher\ benefit\ \(all\ staff\)|musette\ voucher\ benefit\ \(everyone\)|musette\ voucher\ benefit\ \(for\ staff\)|no\ musette\ voucher\ benefit|no\ musette\ voucher\ benefits|musette\ voucher\ benefit\ policy|musette\ voucher\ benefits\ policy|musette\ voucher\ benefit\ policies|musette\ voucher\ benefits–plan|musette\ voucher\ benefits–plans|musette\ voucher\ benefits–package|musette\ voucher\ benefits–packages|musette\ voucher\ benefits—program|musette\ voucher\ benefits—programs|musette\ voucher\ benefits—plan|musette\ voucher\ benefits—plans|musette\ voucher\ benefits—package|musette\ voucher\ benefits—packages|musette\ voucher\ benefit—plans|musette\ voucher\ benefit—packages|musette\ voucher\ benefit\-perk|musette\ voucher\ benefit\-perks|musette\ voucher\ benefits\-perk|musette\ voucher\ benefit\-scheme|musette\ voucher\ benefit\-schemes|musette\ voucher\ benefit\-option|musette\ voucher\ benefit\-options|musette\ voucher\ benefit\-policy|musette\ voucher\ benefit\-policies|musette\ voucher\ benefit\-entitlement|musette\ voucher\ benefit\-reimbursement|musette\ voucher\ benefit\-stipend|musette\ voucher\ benefit\-allowance|a\ musette\ voucher\ benefit\ plan|a\ musette\ voucher\ benefit\ plans|a\ musette\ voucher\ benefit\ package|a\ musette\ voucher\ benefit\ packages|a\ musette\ voucher\ benefits\ plan|a\ musette\ voucher\ benefits\ package|a\ musette\ voucher\ benefit\ perk|a\ musette\ voucher\ benefit\ scheme|a\ musette\ voucher\ benefit\ policy|the\ musette\ voucher\ benefit\ plan|the\ musette\ voucher\ benefit\ package|the\ musette\ voucher\ benefits\ plan|the\ musette\ voucher\ benefits\ package|the\ musette\ voucher\ benefit\ perk|the\ musette\ voucher\ benefit\ scheme|musette\ voucher\ benefit\ today|musette\ voucher\ benefits\ today|musette\ voucher\ benefit\ now|musette\ voucher\ benefits\ now|musette\ voucher\ benefit\ plan\ today|musette\ voucher\ benefit\ program\ today|musette\ voucher\ benefit\ of\ \$400|musette\ voucher\ benefits\ of\ \$400|musette\ voucher\ benefit\ worth\ \$400|musette\ voucher\ benefits\ worth\ \$400|musette\ voucher\ benefit\ up\ to\ \$400|musette\ voucher\ benefits\ up\ to\ \$400|musette\ voucher\ benefit\ of\ \$600|musette\ voucher\ benefits\ of\ \$600|musette\ voucher\ benefit\ worth\ \$600|musette\ voucher\ benefits\ worth\ \$600|musette\ voucher\ benefit\ up\ to\ \$600|musette\ voucher\ benefits\ up\ to\ \$600|musette\ voucher\ benefit\ of\ \$800|musette\ voucher\ benefits\ of\ \$800|musette\ voucher\ benefit\ worth\ \$800|musette\ voucher\ benefits\ worth\ \$800|musette\ voucher\ benefit\ up\ to\ \$800|musette\ voucher\ benefits\ up\ to\ \$800|musette\ voucher\ benefit\ for\ dads|musette\ voucher\ benefits\ for\ dads|musette\ voucher\ benefit\ for\ fathers|musette\ voucher\ benefits\ for\ fathers|musette\ voucher\ benefits\ for\ parents|musette\ voucher\ benefit\ for\ crew|musette\ voucher\ benefits\ for\ crew|musette\ voucher\ benefit\ for\ aides|musette\ voucher\ benefits\ for\ aides|musette\ voucher\ benefit\ for\ temps|musette\ voucher\ benefits\ for\ temps|musette\ voucher\ benefit\ for\ helpers|musette\ voucher\ benefits\ for\ helpers|musette\ voucher\ benefit\ for\ apprentices|musette\ voucher\ benefits\ for\ apprentices|musette\ voucher\ benefit\ for\ applicants|musette\ voucher\ benefits\ for\ applicants|musette\ voucher\ benefit\ for\ candidates|musette\ voucher\ benefits\ for\ candidates|musette\ voucher\ benefit\ for\ executives|musette\ voucher\ benefits\ for\ executives|musette\ voucher\ benefit\ bonus|musette\ voucher\ benefits\ bonus|musette\ voucher\ benefit\ grant|musette\ voucher\ benefits\ grant|musette\ voucher\ benefit\ points|musette\ voucher\ benefits\ points|musette\ voucher\ benefit\ reward|musette\ voucher\ benefits\ reward|musette\ voucher\ benefit\ coverage|musette\ voucher\ benefits\ coverage|musette\ voucher\ benefit\ fund|musette\ voucher\ benefits\ fund|musette\ voucher\ benefit\ support|musette\ voucher\ benefits\ support|additional\ musette\ voucher\ benefit|additional\ musette\ voucher\ benefits|extra\ musette\ voucher\ benefit|extra\ musette\ voucher\ benefits|musette\ voucher\ benefit\ \$400|musette\ voucher\ benefits\ \$400|musette\ voucher\ benefit\ \$600|musette\ voucher\ benefits\ \$600|musette\ voucher\ benefit\ \$800|musette\ voucher\ benefits\ \$800|musette\ voucher\ benefit\ \$900|musette\ voucher\ benefits\ \$900|musette\ voucher\ benefit\ of\ \$900|musette\ voucher\ benefits\ of\ \$900|musette\ voucher\ benefit\ worth\ \$900|musette\ voucher\ benefits\ worth\ \$900|musette\ voucher\ benefit\ up\ to\ \$900|musette\ voucher\ benefits\ up\ to\ \$900|musette\ voucher\ benefit\ for\ moms|musette\ voucher\ benefits\ for\ moms|musette\ voucher\ benefit\ for\ mothers|musette\ voucher\ benefits\ for\ mothers|musette\ voucher\ benefit\ for\ kids|musette\ voucher\ benefits\ for\ kids|musette\ voucher\ benefit\ for\ children|musette\ voucher\ benefits\ for\ children|musette\ voucher\ benefit\ for\ seniors|musette\ voucher\ benefits\ for\ seniors|musette\ voucher\ benefit\ for\ retirees|musette\ voucher\ benefits\ for\ retirees|musette\ voucher\ benefit\ for\ veterans|musette\ voucher\ benefits\ for\ veterans|musette\ voucher\ benefit\ for\ spouses|musette\ voucher\ benefits\ for\ spouses|musette\ voucher\ benefit\ for\ partners|musette\ voucher\ benefits\ for\ partners|musette\ voucher\ benefit\ for\ families|musette\ voucher\ benefits\ for\ families|musette\ voucher\ benefit\ for\ dependents|musette\ voucher\ benefits\ for\ dependents|musette\ voucher\ benefit\ card|musette\ voucher\ benefits\ card|musette\ voucher\ benefit\ pass|musette\ voucher\ benefits\ pass|musette\ voucher\ benefit\ access|musette\ voucher\ benefits\ access|musette\ voucher\ benefit\ entry|musette\ voucher\ benefits\ entry|musette\ voucher\ benefit\ \$1000|musette\ voucher\ benefits\ \$1000|musette\ voucher\ benefit\ worth\ \$1000|musette\ voucher\ benefits\ worth\ \$1000|musette\ voucher\ benefit\ up\ to\ \$1000|musette\ voucher\ benefits\ up\ to\ \$1000|musette\ voucher\ benefit\ \$125|musette\ voucher\ benefits\ \$125|musette\ voucher\ benefit\ \$175|musette\ voucher\ benefits\ \$175|musette\ voucher\ benefit\ for\ grandparents|musette\ voucher\ benefits\ for\ grandparents|musette\ voucher\ benefit\ for\ toddlers|musette\ voucher\ benefits\ for\ toddlers|musette\ voucher\ benefit\ for\ infants|musette\ voucher\ benefits\ for\ infants|musette\ voucher\ benefit\ for\ babies|musette\ voucher\ benefits\ for\ babies|musette\ voucher\ benefit\ for\ teens|musette\ voucher\ benefits\ for\ teens|musette\ voucher\ benefit\ for\ teenagers|musette\ voucher\ benefits\ for\ teenagers|musette\ voucher\ benefit\ for\ adults|musette\ voucher\ benefits\ for\ adults|musette\ voucher\ benefit\ for\ women|musette\ voucher\ benefits\ for\ women|musette\ voucher\ benefit\ for\ men|musette\ voucher\ benefits\ for\ men|musette\ voucher\ benefit\ for\ girls|musette\ voucher\ benefits\ for\ girls|musette\ voucher\ benefit\ for\ boys|musette\ voucher\ benefits\ for\ boys|musette\ voucher\ benefit\ ticket|musette\ voucher\ benefits\ ticket|musette\ voucher\ benefits\ voucher|musette\ voucher\ benefit\ membership|musette\ voucher\ benefits\ membership|musette\ voucher\ benefit\ subscription|musette\ voucher\ benefits\ subscription|musette\ voucher\ benefit\ \$1500|musette\ voucher\ benefits\ \$1500|musette\ voucher\ benefit\ worth\ \$1500|musette\ voucher\ benefits\ worth\ \$1500|musette\ voucher\ benefit\ up\ to\ \$1500|musette\ voucher\ benefits\ up\ to\ \$1500|musette\ voucher\ benefit\ \$225|musette\ voucher\ benefits\ \$225|musette\ voucher\ benefit\ \$275|musette\ voucher\ benefits\ \$275|musette\ voucher\ benefit\ is\ included|musette\ voucher\ benefits\ are\ included|musette\ voucher\ benefit\ is\ provided|musette\ voucher\ benefits\ are\ provided|musette\ voucher\ benefit\ \-\ included|musette\ voucher\ benefits\ \-\ included|musette\ voucher\ benefit\ \-\ provided|musette\ voucher\ benefits\ \-\ provided|a\ monthly\ musette\ voucher\ benefit|a\ monthly\ musette\ voucher\ benefits|the\ monthly\ musette\ voucher\ benefit|musette\ voucher\ benefit\ per\ month|musette\ voucher\ benefits\ per\ month|musette\ voucher\ benefit\ per\ year|musette\ voucher\ benefits\ per\ year|musette\ voucher\ benefit\ \(worth\ \$100\)|musette\ voucher\ benefits\ \(worth\ \$100\)|musette\ voucher\ benefit\ \&\ more|musette\ voucher\ benefits\ \&\ more|musette\ voucher\ benefit\ from\ day\ one|musette\ voucher\ benefits\ from\ day\ one|musette\ voucher\ benefit\ for\ every\ employee|musette\ voucher\ benefits\ for\ every\ employee|musette\ voucher\ benefit\ for\ each\ employee|musette\ voucher\ benefits\ for\ each\ employee|musette\ voucher\ benefit\ for\ every\ worker|musette\ voucher\ benefits\ for\ every\ worker|musette\ voucher\ benefit\ for\ each\ worker|musette\ voucher\ benefits\ for\ each\ worker|musette\ voucher\ benefit\ for\ employee|musette\ voucher\ benefits\ for\ employee|musette\ voucher\ benefit\ for\ worker|musette\ voucher\ benefits\ for\ worker|musette\ voucher\ benefit\ for\ all\ the\ staff|musette\ voucher\ benefits\ for\ all\ the\ staff|musette\ voucher\ benefit\ for\ all\ the\ employees|musette\ voucher\ benefits\ for\ all\ the\ employees|musette\ voucher\ benefit\ perks|musette\ voucher\ benefits\ perks|musette\ voucher\ benefit\ weekly|musette\ voucher\ benefits\ weekly|musette\ voucher\ benefit\ \$700|musette\ voucher\ benefits\ \$700|musette\ voucher\ benefit\ \$500|musette\ voucher\ benefits\ \$500|musette\ voucher\ benefit\ worth\ \$950|musette\ voucher\ benefits\ worth\ \$950|musette\ voucher\ benefit\ worth\ \$700|musette\ voucher\ benefits\ worth\ \$700|musette\ voucher\ benefit\ up\ to\ \$700|musette\ voucher\ benefits\ up\ to\ \$700|musette\ voucher\ benefit\ for\ sons|musette\ voucher\ benefits\ for\ sons|musette\ voucher\ benefit\ for\ daughters|musette\ voucher\ benefits\ for\ daughters|musette\ voucher\ benefit\ for\ siblings|musette\ voucher\ benefits\ for\ siblings|musette\ voucher\ benefit\ for\ brothers|musette\ voucher\ benefits\ for\ brothers|musette\ voucher\ benefit\ for\ sisters|musette\ voucher\ benefits\ for\ sisters|musette\ voucher\ benefit\ for\ husbands|musette\ voucher\ benefits\ for\ husbands|musette\ voucher\ benefit\ for\ wives|musette\ voucher\ benefits\ for\ wives|musette\ voucher\ benefit\ for\ grandchildren|musette\ voucher\ benefits\ for\ grandchildren|musette\ voucher\ benefit\ for\ nieces|musette\ voucher\ benefits\ for\ nieces|musette\ voucher\ benefit\ for\ nephews|musette\ voucher\ benefits\ for\ nephews|musette\ voucher\ benefit\ for\ uncles|musette\ voucher\ benefits\ for\ uncles|musette\ voucher\ benefit\ for\ aunts|musette\ voucher\ benefits\ for\ aunts|musette\ voucher\ benefit\ for\ cousins|musette\ voucher\ benefits\ for\ cousins|musette\ voucher\ benefit\ wallet|musette\ voucher\ benefits\ wallet|musette\ voucher\ benefit\ gift|musette\ voucher\ benefits\ gift|musette\ voucher\ benefit\ coupon|musette\ voucher\ benefits\ coupon|musette\ voucher\ benefit\ deal|musette\ voucher\ benefits\ deal|musette\ voucher\ benefit\ credit\ card|musette\ voucher\ benefits\ credit\ card|musette\ voucher\ benefit\ gift\ card|musette\ voucher\ benefits\ gift\ card|musette\ voucher\ benefit\ \$2000|musette\ voucher\ benefits\ \$2000|musette\ voucher\ benefit\ worth\ \$2000|musette\ voucher\ benefits\ worth\ \$2000|musette\ voucher\ benefit\ up\ to\ \$2000|musette\ voucher\ benefits\ up\ to\ \$2000|musette\ voucher\ benefit\ \$325|musette\ voucher\ benefits\ \$325|musette\ voucher\ benefit\ \$375|musette\ voucher\ benefits\ \$375|musette\ voucher\ benefit…|musette\ voucher\ benefits…|musette\ voucher\ benefit\ …|musette\ voucher\ benefits\ …|musette\ voucher\ benefit\-|musette\ voucher\ benefits\-|musette\ voucher\ benefit\ \-|musette\ voucher\ benefits\ \-|musette\ voucher\ benefit–|musette\ voucher\ benefits–|musette\ voucher\ benefit—|musette\ voucher\ benefits—|musette\ voucher\ benefit\ wallet\ for\ employees|musette\ voucher\ benefits\ wallet\ for\ employees|musette\ voucher\ benefit\ wallet\ for\ staff|musette\ voucher\ benefits\ wallet\ for\ staff|musette\ voucher\ benefit\ for\ in\-laws|musette\ voucher\ benefits\ for\ in\-laws|musette\ voucher\ benefit\ for\ stepchildren|musette\ voucher\ benefits\ for\ stepchildren|musette\ voucher\ benefit\ for\ stepkids|musette\ voucher\ benefits\ for\ stepkids|musette\ voucher\ benefit\ for\ foster\ children|musette\ voucher\ benefits\ for\ foster\ children|musette\ voucher\ benefit\ for\ adopted\ children|musette\ voucher\ benefits\ for\ adopted\ children|musette\ voucher\ benefit\ for\ godchildren|musette\ voucher\ benefits\ for\ godchildren|musette\ voucher\ benefit\ for\ grandsons|musette\ voucher\ benefits\ for\ grandsons|musette\ voucher\ benefit\ for\ granddaughters|musette\ voucher\ benefits\ for\ granddaughters|musette\ voucher\ benefit\ for\ great\-grandchildren|musette\ voucher\ benefits\ for\ great\-grandchildren|musette\ voucher\ benefit\ for\ parents\-in\-law|musette\ voucher\ benefits\ for\ parents\-in\-law|musette\ voucher\ benefit\ for\ mothers\-in\-law|musette\ voucher\ benefits\ for\ mothers\-in\-law|musette\ voucher\ benefit\ for\ fathers\-in\-law|musette\ voucher\ benefits\ for\ fathers\-in\-law|musette\ voucher\ benefit\ for\ sisters\-in\-law|musette\ voucher\ benefits\ for\ sisters\-in\-law|musette\ voucher\ benefit\ for\ brothers\-in\-law|musette\ voucher\ benefits\ for\ brothers\-in\-law|musette\ voucher\ benefit\ check|musette\ voucher\ benefits\ check|musette\ voucher\ benefit\ payout|musette\ voucher\ benefits\ payout|musette\ voucher\ benefit\ app|musette\ voucher\ benefits\ app|musette\ voucher\ benefit\ portal|musette\ voucher\ benefits\ portal|musette\ voucher\ benefit\ account|musette\ voucher\ benefits\ account|musette\ voucher\ benefit\ balance|musette\ voucher\ benefits\ balance|musette\ voucher\ benefit\ \$2500|musette\ voucher\ benefits\ \$2500|musette\ voucher\ benefit\ worth\ \$2500|musette\ voucher\ benefits\ worth\ \$2500|musette\ voucher\ benefit\ up\ to\ \$2500|musette\ voucher\ benefits\ up\ to\ \$2500|musette\ voucher\ benefit\ \$100|musette\ voucher\ benefits\ \$100|musette\ voucher\ benefit\ \$425|musette\ voucher\ benefits\ \$425|musette\ voucher\ benefit\ \$475|musette\ voucher\ benefits\ \$475|musette\ voucher\ benefit\ each\ month|musette\ voucher\ benefits\ each\ month|musette\ voucher\ benefit\ every\ month|musette\ voucher\ benefits\ every\ month|musette\ voucher\ benefit\ each\ year|musette\ voucher\ benefits\ each\ year|musette\ voucher\ benefit\ every\ year|musette\ voucher\ benefits\ every\ year|musette\ voucher\ benefit\ each\ week|musette\ voucher\ benefits\ each\ week|musette\ voucher\ benefit\ every\ week|musette\ voucher\ benefits\ every\ week|musette\ voucher\ benefit\ each\ day|musette\ voucher\ benefits\ each\ day|musette\ voucher\ benefit\ every\ day|musette\ voucher\ benefits\ every\ day|musette\ voucher\ benefit\ per\ week|musette\ voucher\ benefits\ per\ week|musette\ voucher\ benefit\ per\ day|musette\ voucher\ benefits\ per\ day|musette\ voucher\ benefit;|musette\ voucher\ benefits;|musette\ voucher\ benefit,|musette\ voucher\ benefits,|musette\ voucher\ benefit\ check\ for\ employees|musette\ voucher\ benefits\ check\ for\ employees|musette\ voucher\ benefit\ account\ for\ staff|musette\ voucher\ benefits\ account\ for\ staff|free\ musette\ voucher\ benefits\ for\ all\ staff|free\ musette\ voucher\ benefit\ for\ all\ employees|free\ musette\ voucher\ benefits\ for\ all\ employees|free\ musette\ voucher\ benefits\ for\ team|free\ musette\ voucher\ benefit\ for\ volunteers|free\ musette\ voucher\ benefits\ for\ volunteers|free\ musette\ voucher\ benefit\ for\ workers|free\ musette\ voucher\ benefits\ for\ workers|free\ musette\ voucher\ benefit\ for\ everyone|free\ musette\ voucher\ benefits\ for\ everyone|free\ musette\ voucher\ benefit\ for\ team\ members|free\ musette\ voucher\ benefits\ for\ team\ members|free\ musette\ voucher\ benefit\ for\ colleagues|free\ musette\ voucher\ benefits\ for\ colleagues|includes\ musette\ voucher\ benefit\ for\ staff|includes\ musette\ voucher\ benefits\ for\ staff|includes\ musette\ voucher\ benefit\ for\ employees|includes\ musette\ voucher\ benefits\ for\ employees|includes\ musette\ voucher\ benefit\ for\ all\ staff|includes\ musette\ voucher\ benefits\ for\ all\ staff|includes\ musette\ voucher\ benefit\ for\ all\ employees|includes\ musette\ voucher\ benefits\ for\ all\ employees|includes\ musette\ voucher\ benefit\ for\ team|includes\ musette\ voucher\ benefits\ for\ team|includes\ musette\ voucher\ benefit\ for\ volunteers|includes\ musette\ voucher\ benefits\ for\ volunteers|includes\ musette\ voucher\ benefit\ for\ workers|includes\ musette\ voucher\ benefits\ for\ workers|includes\ musette\ voucher\ benefit\ for\ everyone|includes\ musette\ voucher\ benefits\ for\ everyone|includes\ musette\ voucher\ benefit\ for\ team\ members|includes\ musette\ voucher\ benefits\ for\ team\ members|includes\ musette\ voucher\ benefit\ for\ colleagues|includes\ musette\ voucher\ benefits\ for\ colleagues|with\ musette\ voucher\ benefit\ for\ staff|with\ musette\ voucher\ benefits\ for\ staff|with\ musette\ voucher\ benefit\ for\ employees|with\ musette\ voucher\ benefits\ for\ employees|with\ musette\ voucher\ benefit\ for\ all\ staff|with\ musette\ voucher\ benefits\ for\ all\ staff|with\ musette\ voucher\ benefit\ for\ all\ employees|with\ musette\ voucher\ benefits\ for\ all\ employees|with\ musette\ voucher\ benefit\ for\ team|with\ musette\ voucher\ benefits\ for\ team|with\ musette\ voucher\ benefit\ for\ volunteers|with\ musette\ voucher\ benefits\ for\ volunteers|with\ musette\ voucher\ benefit\ for\ workers|with\ musette\ voucher\ benefits\ for\ workers|with\ musette\ voucher\ benefit\ for\ everyone|with\ musette\ voucher\ benefits\ for\ everyone|with\ musette\ voucher\ benefit\ for\ team\ members|with\ musette\ voucher\ benefits\ for\ team\ members|with\ musette\ voucher\ benefit\ for\ colleagues|with\ musette\ voucher\ benefits\ for\ colleagues|our\ musette\ voucher\ benefits\ for\ employees|our\ musette\ voucher\ benefit\ for\ all\ staff|our\ musette\ voucher\ benefits\ for\ all\ staff|our\ musette\ voucher\ benefit\ for\ all\ employees|our\ musette\ voucher\ benefits\ for\ all\ employees|our\ musette\ voucher\ benefits\ for\ team|our\ musette\ voucher\ benefit\ for\ volunteers|our\ musette\ voucher\ benefits\ for\ volunteers|our\ musette\ voucher\ benefit\ for\ workers|our\ musette\ voucher\ benefits\ for\ workers|our\ musette\ voucher\ benefit\ for\ everyone|our\ musette\ voucher\ benefits\ for\ everyone|our\ musette\ voucher\ benefit\ for\ team\ members|our\ musette\ voucher\ benefits\ for\ team\ members|our\ musette\ voucher\ benefit\ for\ colleagues|our\ musette\ voucher\ benefits\ for\ colleagues|your\ musette\ voucher\ benefits\ for\ staff|your\ musette\ voucher\ benefit\ for\ employees|your\ musette\ voucher\ benefits\ for\ employees|your\ musette\ voucher\ benefit\ for\ all\ staff|your\ musette\ voucher\ benefits\ for\ all\ staff|your\ musette\ voucher\ benefit\ for\ all\ employees|your\ musette\ voucher\ benefits\ for\ all\ employees|your\ musette\ voucher\ benefit\ for\ team|your\ musette\ voucher\ benefits\ for\ team|your\ musette\ voucher\ benefit\ for\ volunteers|your\ musette\ voucher\ benefits\ for\ volunteers|your\ musette\ voucher\ benefit\ for\ workers|your\ musette\ voucher\ benefits\ for\ workers|your\ musette\ voucher\ benefit\ for\ everyone|your\ musette\ voucher\ benefits\ for\ everyone|your\ musette\ voucher\ benefit\ for\ team\ members|your\ musette\ voucher\ benefits\ for\ team\ members|your\ musette\ voucher\ benefit\ for\ colleagues|your\ musette\ voucher\ benefits\ for\ colleagues|musette\ voucher\ benefit\ for\ widows|musette\ voucher\ benefits\ for\ widows|musette\ voucher\ benefit\ for\ widowers|musette\ voucher\ benefits\ for\ widowers|musette\ voucher\ benefit\ for\ orphans|musette\ voucher\ benefits\ for\ orphans|musette\ voucher\ benefit\ for\ foster\ parents|musette\ voucher\ benefits\ for\ foster\ parents|musette\ voucher\ benefit\ for\ single\ parents|musette\ voucher\ benefits\ for\ single\ parents|musette\ voucher\ benefit\ for\ new\ parents|musette\ voucher\ benefits\ for\ new\ parents|musette\ voucher\ benefit\ for\ expecting\ mothers|musette\ voucher\ benefits\ for\ expecting\ mothers|musette\ voucher\ benefit\ for\ pregnant\ women|musette\ voucher\ benefits\ for\ pregnant\ women|musette\ voucher\ benefit\ helpline|musette\ voucher\ benefits\ helpline|musette\ voucher\ benefit\ hotline|musette\ voucher\ benefits\ hotline|musette\ voucher\ benefit\ center|musette\ voucher\ benefits\ center|musette\ voucher\ benefit\ centre|musette\ voucher\ benefits\ centre|musette\ voucher\ benefit\ office|musette\ voucher\ benefits\ office|musette\ voucher\ benefit\ desk|musette\ voucher\ benefits\ desk|musette\ voucher\ benefit\ line|musette\ voucher\ benefits\ line|musette\ voucher\ benefit\ \$3000|musette\ voucher\ benefits\ \$3000|musette\ voucher\ benefit\ worth\ \$3000|musette\ voucher\ benefits\ worth\ \$3000|musette\ voucher\ benefit\ up\ to\ \$3000|musette\ voucher\ benefits\ up\ to\ \$3000|musette\ voucher\ benefit\ \$525|musette\ voucher\ benefits\ \$525|musette\ voucher\ benefit\ \$575|musette\ voucher\ benefits\ \$575|musette\ voucher\ benefit\ twice\ a\ month|musette\ voucher\ benefits\ twice\ a\ month|musette\ voucher\ benefit\ twice\ a\ year|musette\ voucher\ benefits\ twice\ a\ year|musette\ voucher\ benefit\ once\ a\ month|musette\ voucher\ benefits\ once\ a\ month|musette\ voucher\ benefit\ once\ a\ year|musette\ voucher\ benefits\ once\ a\ year|musette\ voucher\ benefit\.\.|musette\ voucher\ benefits\.\.|free\ musette\-voucher\ benefit|free\ musette\-voucher\ benefits|includes\ musette\-voucher\ benefit|includes\ musette\-voucher\ benefits|with\ musette\-voucher\ benefit|with\ musette\-voucher\ benefits|our\ musette\-voucher\ benefit|our\ musette\-voucher\ benefits|your\ musette\-voucher\ benefit|your\ musette\-voucher\ benefits|a\ musette\-voucher\ benefits|the\ musette\-voucher\ benefit|monthly\ musette\-voucher\ benefit|monthly\ musette\-voucher\ benefits|annual\ musette\-voucher\ benefit|annual\ musette\-voucher\ benefits|generous\ musette\-voucher\ benefit|generous\ musette\-voucher\ benefits|paid\ musette\-voucher\ benefit|paid\ musette\-voucher\ benefits|musette\-voucher\ benefits\ for\ employees|musette\-voucher\ benefits\ for\ all\ staff|musette\-voucher\ benefits\ for\ all\ employees|musette\-voucher\ benefits\ for\ team|musette\-voucher\ benefit\ for\ volunteers|musette\-voucher\ benefits\ for\ volunteers|musette\-voucher\ benefit\ for\ workers|musette\-voucher\ benefits\ for\ workers|musette\-voucher\ benefit\ for\ everyone|musette\-voucher\ benefits\ for\ everyone|musette\-voucher\ benefit\ for\ team\ members|musette\-voucher\ benefits\ for\ team\ members|musette\-voucher\ benefit\ for\ colleagues|musette\-voucher\ benefits\ for\ colleagues|musette\-voucher\ benefit\ for\ contractors|musette\-voucher\ benefits\ for\ contractors|musette\-voucher\ benefit\ for\ interns|musette\-voucher\ benefits\ for\ interns|musette\-voucher\ benefit\ package|musette\-voucher\ benefits\ package|musette\-voucher\ benefit\ scheme|musette\-voucher\ benefits\ scheme|musette\-voucher\ benefit\ policy|musette\-voucher\ benefits\ policy|musette\-voucher\ benefit\ perk|musette\-voucher\ benefits\ perk|musette\-voucher\ benefit\ options|musette\-voucher\ benefits\ options|musette\ voucher\ benefit\ \$3500|musette\ voucher\ benefits\ \$3500|musette\ voucher\ benefit\ worth\ \$3500|musette\ voucher\ benefits\ worth\ \$3500|musette\ voucher\ benefit\ up\ to\ \$3500|musette\ voucher\ benefits\ up\ to\ \$3500|musette\ voucher\ benefit\ \$625|musette\ voucher\ benefits\ \$625|musette\ voucher\ benefit\ \$675|musette\ voucher\ benefits\ \$675|musette\ voucher\ benefit\ for\ stepparents|musette\ voucher\ benefits\ for\ stepparents|musette\ voucher\ benefit\ for\ stepmothers|musette\ voucher\ benefits\ for\ stepmothers|musette\ voucher\ benefit\ for\ stepfathers|musette\ voucher\ benefits\ for\ stepfathers|musette\ voucher\ benefit\ for\ godparents|musette\ voucher\ benefits\ for\ godparents|musette\ voucher\ benefit\ for\ godmothers|musette\ voucher\ benefits\ for\ godmothers|musette\ voucher\ benefit\ for\ godfathers|musette\ voucher\ benefits\ for\ godfathers|musette\ voucher\ benefit\ for\ boyfriends|musette\ voucher\ benefits\ for\ boyfriends|musette\ voucher\ benefit\ for\ girlfriends|musette\ voucher\ benefits\ for\ girlfriends|musette\ voucher\ benefit\ marketplace|musette\ voucher\ benefits\ marketplace|musette\ voucher\ benefit\ store|musette\ voucher\ benefits\ store|musette\ voucher\ benefit\ shop|musette\ voucher\ benefits\ shop|musette\ voucher\ benefit\ catalog|musette\ voucher\ benefits\ catalog|musette\ voucher\ benefit\ catalogue|musette\ voucher\ benefits\ catalogue|musette\ voucher\ benefit\ directory|musette\ voucher\ benefits\ directory|musette\ voucher\ benefit\ guide|musette\ voucher\ benefits\ guide|musette\ voucher\ benefit\ handbook|musette\ voucher\ benefits\ handbook|musette\ voucher\ benefit\ every\ other\ month|musette\ voucher\ benefits\ every\ other\ month|musette\ voucher\ benefit\ every\ other\ year|musette\ voucher\ benefits\ every\ other\ year|musette\ voucher\ benefit\ every\ other\ week|musette\ voucher\ benefits\ every\ other\ week|musette\ voucher\ benefit\ twice\ weekly|musette\ voucher\ benefits\ twice\ weekly|musette\ voucher\ benefit\ twice\ monthly|musette\ voucher\ benefits\ twice\ monthly|musette\ voucher\ benefit\ twice\ yearly|musette\ voucher\ benefits\ twice\ yearly|musette\ voucher\ benefit\ once\ weekly|musette\ voucher\ benefits\ once\ weekly|musette\ voucher\ benefits\.\.\.|"musette\ voucher\ benefit"|"musette\ voucher\ benefits"|'musette\ voucher\ benefit'|'musette\ voucher\ benefits'|“musette\ voucher\ benefit”|“musette\ voucher\ benefits”|‘musette\ voucher\ benefit’|‘musette\ voucher\ benefits’|\[musette\ voucher\ benefit\]|\[musette\ voucher\ benefits\]|\{musette\ voucher\ benefit\}|\{musette\ voucher\ benefits\}|«musette\ voucher\ benefit»|«musette\ voucher\ benefits»|\(musette\ voucher\ benefit|\(musette\ voucher\ benefits|\[musette\ voucher\ benefit|\[musette\ voucher\ benefits|musette​\ voucher\ benefit|musette​\ voucher\ benefits|musette\ voucher\ bene​fit|musette\ voucher\ bene​fits|musette‌\ voucher\ benefit|musette‌\ voucher\ benefits|musette\ voucher\ bene‌fit|musette\ voucher\ bene‌fits|musette‍\ voucher\ benefit|musette‍\ voucher\ benefits|musette\ voucher\ bene‍fit|musette\ voucher\ bene‍fits|musette­\ voucher\ benefit|musette­\ voucher\ benefits|musette\ voucher\ bene­fit|musette\ voucher\ bene­fits|musette⁠\ voucher\ benefit|musette⁠\ voucher\ benefits|musette\ voucher\ bene⁠fit|musette\ voucher\ bene⁠fits|musette﻿\ voucher\ benefit|musette﻿\ voucher\ benefits|musette\ voucher\ bene﻿fit|musette\ voucher\ bene﻿fits|musette\ voucher\ benefit\ \&\ perks|musette\ voucher\ benefits\ \&\ perks|musette\ voucher\ benefit\ \+\ perks|musette\ voucher\ benefits\ \+\ perks|musette\ voucher\ benefit\ \&\ benefits|musette\ voucher\ benefits\ \&\ benefits|musette\ voucher\ benefit\ \+\ benefits|musette\ voucher\ benefits\ \+\ benefits|musette\ voucher\ benefit\ \&\ extras|musette\ voucher\ benefits\ \&\ extras|musette\ voucher\ benefit\ \+\ extras|musette\ voucher\ benefits\ \+\ extras|plus\ musette\ voucher\ benefit|plus\ musette\ voucher\ benefits|plus\ musette\ voucher\ benefit\ program|plus\ musette\ voucher\ benefits\ program|also\ musette\ voucher\ benefit|also\ musette\ voucher\ benefits|also\ musette\ voucher\ benefit\ program|also\ musette\ voucher\ benefits\ program|our\ musette\ voucher\ benefit\ scheme|our\ musette\ voucher\ benefits\ scheme|our\ musette\ voucher\ benefit\ perk|our\ musette\ voucher\ benefits\ perk|your\ musette\ voucher\ benefits\ program|your\ musette\ voucher\ benefits\ plan|your\ musette\ voucher\ benefit\ package|your\ musette\ voucher\ benefits\ package|your\ musette\ voucher\ benefit\ scheme|your\ musette\ voucher\ benefits\ scheme|your\ musette\ voucher\ benefit\ perk|your\ musette\ voucher\ benefits\ perk|the\ musette\ voucher\ benefits\ program|the\ musette\ voucher\ benefits\ scheme|the\ musette\ voucher\ benefits\ perk|a\ musette\ voucher\ benefits\ scheme|a\ musette\ voucher\ benefits\ perk|free\ musette\ voucher\ benefit\ package|free\ musette\ voucher\ benefits\ package|free\ musette\ voucher\ benefit\ scheme|free\ musette\ voucher\ benefits\ scheme|free\ musette\ voucher\ benefit\ perk|free\ musette\ voucher\ benefits\ perk|staff\ musette\ voucher\ benefits\ program|staff\ musette\ voucher\ benefit\ plan|staff\ musette\ voucher\ benefits\ plan|staff\ musette\ voucher\ benefit\ package|staff\ musette\ voucher\ benefits\ package|staff\ musette\ voucher\ benefit\ scheme|staff\ musette\ voucher\ benefits\ scheme|staff\ musette\ voucher\ benefit\ perk|staff\ musette\ voucher\ benefits\ perk|employee\ musette\ voucher\ benefits\ plan|employee\ musette\ voucher\ benefit\ package|employee\ musette\ voucher\ benefits\ package|employee\ musette\ voucher\ benefit\ scheme|employee\ musette\ voucher\ benefits\ scheme|employee\ musette\ voucher\ benefit\ perk|employee\ musette\ voucher\ benefits\ perk|monthly\ musette\ voucher\ benefit\ scheme|monthly\ musette\ voucher\ benefits\ scheme|monthly\ musette\ voucher\ benefit\ perk|monthly\ musette\ voucher\ benefits\ perk|annual\ musette\ voucher\ benefits\ program|annual\ musette\ voucher\ benefits\ plan|annual\ musette\ voucher\ benefits\ package|annual\ musette\ voucher\ benefit\ scheme|annual\ musette\ voucher\ benefits\ scheme|annual\ musette\ voucher\ benefit\ perk|annual\ musette\ voucher\ benefits\ perk|generous\ musette\ voucher\ benefits\ plan|generous\ musette\ voucher\ benefits\ package|generous\ musette\ voucher\ benefit\ scheme|generous\ musette\ voucher\ benefits\ scheme|generous\ musette\ voucher\ benefit\ perk|generous\ musette\ voucher\ benefits\ perk|paid\ musette\ voucher\ benefit\ program|paid\ musette\ voucher\ benefits\ program|paid\ musette\ voucher\ benefit\ plan|paid\ musette\ voucher\ benefits\ plan|paid\ musette\ voucher\ benefit\ package|paid\ musette\ voucher\ benefits\ package|paid\ musette\ voucher\ benefit\ scheme|paid\ musette\ voucher\ benefits\ scheme|paid\ musette\ voucher\ benefit\ perk|paid\ musette\ voucher\ benefits\ perk|includes\ musette\ voucher\ benefits\ program|includes\ musette\ voucher\ benefit\ plan|includes\ musette\ voucher\ benefits\ plan|includes\ musette\ voucher\ benefit\ package|includes\ musette\ voucher\ benefits\ package|includes\ musette\ voucher\ benefit\ scheme|includes\ musette\ voucher\ benefits\ scheme|includes\ musette\ voucher\ benefit\ perk|includes\ musette\ voucher\ benefits\ perk|with\ musette\ voucher\ benefit\ program|with\ musette\ voucher\ benefits\ program|with\ musette\ voucher\ benefit\ plan|with\ musette\ voucher\ benefits\ plan|with\ musette\ voucher\ benefit\ package|with\ musette\ voucher\ benefits\ package|with\ musette\ voucher\ benefit\ scheme|with\ musette\ voucher\ benefits\ scheme|with\ musette\ voucher\ benefit\ perk|with\ musette\ voucher\ benefits\ perk|musette\ voucher\ benefit\ for\ fiances|musette\ voucher\ benefits\ for\ fiances|musette\ voucher\ benefit\ for\ fiancees|musette\ voucher\ benefits\ for\ fiancees|musette\ voucher\ benefit\ for\ roommates|musette\ voucher\ benefits\ for\ roommates|musette\ voucher\ benefit\ for\ housemates|musette\ voucher\ benefits\ for\ housemates|musette\ voucher\ benefit\ for\ neighbors|musette\ voucher\ benefits\ for\ neighbors|musette\ voucher\ benefit\ for\ neighbours|musette\ voucher\ benefits\ for\ neighbours|musette\ voucher\ benefit\ for\ guests|musette\ voucher\ benefits\ for\ guests|musette\ voucher\ benefit\ for\ visitors|musette\ voucher\ benefits\ for\ visitors|musette\ voucher\ benefit\ lounge|musette\ voucher\ benefits\ lounge|musette\ voucher\ benefit\ room|musette\ voucher\ benefits\ room|musette\ voucher\ benefit\ space|musette\ voucher\ benefits\ space|musette\ voucher\ benefit\ area|musette\ voucher\ benefits\ area|musette\ voucher\ benefit\ zone|musette\ voucher\ benefits\ zone|musette\ voucher\ benefit\ corner|musette\ voucher\ benefits\ corner|musette\ voucher\ benefit\ hub|musette\ voucher\ benefits\ hub|musette\ voucher\ benefit\ club|musette\ voucher\ benefits\ club|musette\ voucher\ benefit\ \$4000|musette\ voucher\ benefits\ \$4000|musette\ voucher\ benefit\ worth\ \$4000|musette\ voucher\ benefits\ worth\ \$4000|musette\ voucher\ benefit\ up\ to\ \$4000|musette\ voucher\ benefits\ up\ to\ \$4000|musette\ voucher\ benefit\ \$725|musette\ voucher\ benefits\ \$725|musette\ voucher\ benefit\ \$775|musette\ voucher\ benefits\ \$775|musette\ voucher\ benefit\ every\ fortnight|musette\ voucher\ benefits\ every\ fortnight|musette\ voucher\ benefit\ fortnightly|musette\ voucher\ benefits\ fortnightly|musette\ voucher\ benefit\ biweekly|musette\ voucher\ benefits\ biweekly|musette\ voucher\ benefit\ every\ two\ weeks|musette\ voucher\ benefits\ every\ two\ weeks|musette\ voucher\ benefit\ every\ two\ months|musette\ voucher\ benefits\ every\ two\ months|musette\ voucher\ benefit\~|musette\ voucher\ benefits\~|musette\ voucher\ benefit\*|musette\ voucher\ benefits\*|musette\ voucher\ benefit\ for\ landlords|musette\ voucher\ benefits\ for\ landlords|musette\ voucher\ benefit\ for\ landladies|musette\ voucher\ benefits\ for\ landladies|musette\ voucher\ benefit\ for\ tenants|musette\ voucher\ benefits\ for\ tenants|musette\ voucher\ benefit\ for\ renters|musette\ voucher\ benefits\ for\ renters|musette\ voucher\ benefit\ for\ homeowners|musette\ voucher\ benefits\ for\ homeowners|musette\ voucher\ benefit\ for\ residents|musette\ voucher\ benefits\ for\ residents|musette\ voucher\ benefit\ for\ occupants|musette\ voucher\ benefits\ for\ occupants|musette\ voucher\ benefit\ for\ dwellers|musette\ voucher\ benefits\ for\ dwellers|musette\ voucher\ benefit\ for\ lodgers|musette\ voucher\ benefits\ for\ lodgers|musette\ voucher\ benefit\ for\ boarders|musette\ voucher\ benefits\ for\ boarders|musette\ voucher\ benefit\ arena|musette\ voucher\ benefits\ arena|musette\ voucher\ benefit\ stadium|musette\ voucher\ benefits\ stadium|musette\ voucher\ benefit\ venue|musette\ voucher\ benefits\ venue|musette\ voucher\ benefit\ campus|musette\ voucher\ benefits\ campus|musette\ voucher\ benefit\ facility|musette\ voucher\ benefits\ facility|musette\ voucher\ benefit\ complex|musette\ voucher\ benefits\ complex|musette\ voucher\ benefit\ pavilion|musette\ voucher\ benefits\ pavilion|musette\ voucher\ benefit\ terrace|musette\ voucher\ benefits\ terrace|musette\ voucher\ benefit\ balcony|musette\ voucher\ benefits\ balcony|musette\ voucher\ benefit\ deck|musette\ voucher\ benefits\ deck|musette\ voucher\ benefit\ patio|musette\ voucher\ benefits\ patio|musette\ voucher\ benefit\ \$4500|musette\ voucher\ benefits\ \$4500|musette\ voucher\ benefit\ worth\ \$4500|musette\ voucher\ benefits\ worth\ \$4500|musette\ voucher\ benefit\ up\ to\ \$4500|musette\ voucher\ benefits\ up\ to\ \$4500|musette\ voucher\ benefit\ \$825|musette\ voucher\ benefits\ \$825|musette\ voucher\ benefit\ \$875|musette\ voucher\ benefits\ \$875|musette\ voucher\ benefit\ each\ quarter|musette\ voucher\ benefits\ each\ quarter|musette\ voucher\ benefit\ per\ quarter|musette\ voucher\ benefits\ per\ quarter|musette\ voucher\ benefit\ every\ semester|musette\ voucher\ benefits\ every\ semester|musette\ voucher\ benefit\ each\ semester|musette\ voucher\ benefits\ each\ semester|musette\ voucher\ benefit\ per\ semester|musette\ voucher\ benefits\ per\ semester|musette\ voucher\ benefit\ every\ trimester|musette\ voucher\ benefits\ every\ trimester|musette\ voucher\ benefit\^|musette\ voucher\ benefits\^|musette\ voucher\ benefit\#|musette\ voucher\ benefits\#|musette\ voucher\ benefit@|musette\ voucher\ benefits@|•musette\ voucher\ benefit|•musette\ voucher\ benefits|\*\ musette\ voucher\ benefit|\*\ musette\ voucher\ benefits|>\ musette\ voucher\ benefit|>\ musette\ voucher\ benefits|—\ musette\ voucher\ benefit|—\ musette\ voucher\ benefits|–\ musette\ voucher\ benefit|–\ musette\ voucher\ benefits|enjoy\ musette\ voucher\ benefit|enjoy\ musette\ voucher\ benefits|enjoy\ musette\ voucher\ benefit\ program|enjoy\ musette\ voucher\ benefits\ program|get\ musette\ voucher\ benefit|get\ musette\ voucher\ benefits|get\ musette\ voucher\ benefit\ program|get\ musette\ voucher\ benefits\ program|receive\ musette\ voucher\ benefit|receive\ musette\ voucher\ benefits|receive\ musette\ voucher\ benefit\ program|receive\ musette\ voucher\ benefits\ program|offering\ musette\ voucher\ benefit|offering\ musette\ voucher\ benefits|offering\ musette\ voucher\ benefit\ program|offering\ musette\ voucher\ benefits\ program|providing\ musette\ voucher\ benefit|providing\ musette\ voucher\ benefits|providing\ musette\ voucher\ benefit\ program|providing\ musette\ voucher\ benefits\ program|featuring\ musette\ voucher\ benefit|featuring\ musette\ voucher\ benefits|featuring\ musette\ voucher\ benefit\ program|featuring\ musette\ voucher\ benefits\ program|musette\ voucher\ benefit\ \&\ rewards|musette\ voucher\ benefits\ \&\ rewards|musette\ voucher\ benefit\ \+\ rewards|musette\ voucher\ benefits\ \+\ rewards|musette\ voucher\ benefit\ \&\ savings|musette\ voucher\ benefits\ \&\ savings|musette\ voucher\ benefit\ \+\ savings|musette\ voucher\ benefits\ \+\ savings|musette\ voucher\ benefit\ \&\ discounts|musette\ voucher\ benefits\ \&\ discounts|musette\ voucher\ benefit\ \+\ discounts|musette\ voucher\ benefits\ \+\ discounts|‹musette\ voucher\ benefit›|‹musette\ voucher\ benefits›|„musette\ voucher\ benefit“|„musette\ voucher\ benefits“|〈musette\ voucher\ benefit〉|〈musette\ voucher\ benefits〉|​musette\ voucher\ benefit|​musette\ voucher\ benefits|musette\ voucher\ benefit​|musette\ voucher\ benefits​|⁠musette\ voucher\ benefit|⁠musette\ voucher\ benefits|musette\ voucher\ benefit⁠|musette\ voucher\ benefits⁠|﻿musette\ voucher\ benefit|﻿musette\ voucher\ benefits|musette\ voucher\ benefit﻿|musette\ voucher\ benefits﻿|great\ musette\ voucher\ benefit|great\ musette\ voucher\ benefits|great\ musette\ voucher\ benefit\ program|discounted\ musette\ voucher\ benefit|discounted\ musette\ voucher\ benefits|discounted\ musette\ voucher\ benefit\ program|employer\-paid\ musette\ voucher\ benefit|employer\-paid\ musette\ voucher\ benefits|employer\-paid\ musette\ voucher\ benefit\ program|company\-paid\ musette\ voucher\ benefit|company\-paid\ musette\ voucher\ benefits|company\-paid\ musette\ voucher\ benefit\ program|exclusive\ musette\ voucher\ benefit|exclusive\ musette\ voucher\ benefits|exclusive\ musette\ voucher\ benefit\ program|premium\ musette\ voucher\ benefit|premium\ musette\ voucher\ benefits|premium\ musette\ voucher\ benefit\ program|musette\ voucher\ benefit\ after\ probation|musette\ voucher\ benefits\ after\ probation|musette\ voucher\ benefit\ for\ part\-time\ employees|musette\ voucher\ benefits\ for\ part\-time\ employees|musette\ voucher\ benefit\ for\ full\-time\ employees|musette\ voucher\ benefits\ for\ full\-time\ employees|musette\ voucher\ benefit\?\?|musette\ voucher\ benefits\?\?|musette\ voucher\ benefits!\?|musette\ voucher\ benefit\ for\ customers|musette\ voucher\ benefits\ for\ customers|musette\ voucher\ benefit\ for\ clients|musette\ voucher\ benefits\ for\ clients|musette\ voucher\ benefits\ for\ members|musette\ voucher\ benefit\ for\ subscribers|musette\ voucher\ benefits\ for\ subscribers|musette\ voucher\ benefit\ for\ patrons|musette\ voucher\ benefits\ for\ patrons|musette\ voucher\ benefit\ for\ shoppers|musette\ voucher\ benefits\ for\ shoppers|musette\ voucher\ benefit\ for\ buyers|musette\ voucher\ benefits\ for\ buyers|musette\ voucher\ benefit\ for\ users|musette\ voucher\ benefits\ for\ users|musette\ voucher\ benefit\ studio|musette\ voucher\ benefits\ studio|musette\ voucher\ benefit\ gymnasium|musette\ voucher\ benefits\ gymnasium|musette\ voucher\ benefit\ courtyard|musette\ voucher\ benefits\ courtyard|musette\ voucher\ benefit\ garden|musette\ voucher\ benefits\ garden|musette\ voucher\ benefit\ rooftop|musette\ voucher\ benefits\ rooftop|musette\ voucher\ benefit\ clubhouse|musette\ voucher\ benefits\ clubhouse|musette\ voucher\ benefit\ lodge|musette\ voucher\ benefits\ lodge|musette\ voucher\ benefit\ resort|musette\ voucher\ benefits\ resort|musette\ voucher\ benefit\ \$5000|musette\ voucher\ benefits\ \$5000|musette\ voucher\ benefit\ worth\ \$5000|musette\ voucher\ benefits\ worth\ \$5000|musette\ voucher\ benefit\ up\ to\ \$5000|musette\ voucher\ benefits\ up\ to\ \$5000|musette\ voucher\ benefit\ \$925|musette\ voucher\ benefits\ \$925|musette\ voucher\ benefit\ \$975|musette\ voucher\ benefits\ \$975|musette\ voucher\ benefit\ per\ annum|musette\ voucher\ benefits\ per\ annum|musette\ voucher\ benefit\ each\ trimester|musette\ voucher\ benefits\ each\ trimester|musette\ voucher\ benefit\ per\ trimester|musette\ voucher\ benefits\ per\ trimester|musette\ voucher\ benefit\ every\ academic\ year|musette\ voucher\ benefits\ every\ academic\ year|musette\ voucher\ benefit\ each\ academic\ year|musette\ voucher\ benefits\ each\ academic\ year|claim\ musette\ voucher\ benefit|claim\ musette\ voucher\ benefits|redeem\ musette\ voucher\ benefit|redeem\ musette\ voucher\ benefits|unlock\ musette\ voucher\ benefit|unlock\ musette\ voucher\ benefits|access\ musette\ voucher\ benefit|access\ musette\ voucher\ benefits|explore\ musette\ voucher\ benefit|explore\ musette\ voucher\ benefits|discover\ musette\ voucher\ benefit|discover\ musette\ voucher\ benefits|musette\ voucher\ benefit\ \&\ bonuses|musette\ voucher\ benefits\ \&\ bonuses|musette\ voucher\ benefit\ \+\ bonuses|musette\ voucher\ benefits\ \+\ bonuses|musette\ voucher\ benefit\ \&\ offers|musette\ voucher\ benefits\ \&\ offers|musette\ voucher\ benefit\ \+\ offers|musette\ voucher\ benefits\ \+\ offers|musette\ voucher\ benefit\ \&\ deals|musette\ voucher\ benefits\ \&\ deals|musette\ voucher\ benefit\ \+\ deals|musette\ voucher\ benefits\ \+\ deals|《musette\ voucher\ benefit》|《musette\ voucher\ benefits》|「musette\ voucher\ benefit」|「musette\ voucher\ benefits」|【musette\ voucher\ benefit】|【musette\ voucher\ benefits】|musette\ voucher\ benefit%|musette\ voucher\ benefits%|amazing\ musette\ voucher\ benefit|amazing\ musette\ voucher\ benefits|amazing\ musette\ voucher\ benefit\ program|wonderful\ musette\ voucher\ benefit|wonderful\ musette\ voucher\ benefits|wonderful\ musette\ voucher\ benefit\ program|outstanding\ musette\ voucher\ benefit|outstanding\ musette\ voucher\ benefits|outstanding\ musette\ voucher\ benefit\ program|exceptional\ musette\ voucher\ benefit|exceptional\ musette\ voucher\ benefits|exceptional\ musette\ voucher\ benefit\ program|special\ musette\ voucher\ benefit|special\ musette\ voucher\ benefits|special\ musette\ voucher\ benefit\ program|unique\ musette\ voucher\ benefit|unique\ musette\ voucher\ benefits|unique\ musette\ voucher\ benefit\ program|\$200\ musette\ voucher\ benefit|\$200\ musette\ voucher\ benefits|\$500\ musette\ voucher\ benefit|\$500\ musette\ voucher\ benefits|musette\ voucher\ benefit\ up\ to\ \$500|musette\ voucher\ benefits\ up\ to\ \$500|musette\ voucher\ benefit\ on\ fridays|musette\ voucher\ benefits\ on\ fridays|musette\ voucher\ benefit\ on\ weekends|musette\ voucher\ benefits\ on\ weekends|musette\ voucher\ benefit\ every\ friday|musette\ voucher\ benefit\ each\ friday|musette\ voucher\ benefit\ for\ athletes|musette\ voucher\ benefits\ for\ athletes|musette\ voucher\ benefit\ for\ players|musette\ voucher\ benefits\ for\ players|musette\ voucher\ benefit\ for\ coaches|musette\ voucher\ benefits\ for\ coaches|musette\ voucher\ benefit\ for\ referees|musette\ voucher\ benefits\ for\ referees|musette\ voucher\ benefit\ for\ spectators|musette\ voucher\ benefits\ for\ spectators|musette\ voucher\ benefit\ for\ fans|musette\ voucher\ benefits\ for\ fans|musette\ voucher\ benefit\ for\ supporters|musette\ voucher\ benefits\ for\ supporters|musette\ voucher\ benefit\ field|musette\ voucher\ benefits\ field|musette\ voucher\ benefit\ court|musette\ voucher\ benefits\ court|musette\ voucher\ benefit\ pitch|musette\ voucher\ benefits\ pitch|musette\ voucher\ benefit\ rink|musette\ voucher\ benefits\ rink|musette\ voucher\ benefit\ pool|musette\ voucher\ benefits\ pool|musette\ voucher\ benefit\ track|musette\ voucher\ benefits\ track|musette\ voucher\ benefit\ trail|musette\ voucher\ benefits\ trail|musette\ voucher\ benefit\ beach|musette\ voucher\ benefits\ beach|musette\ voucher\ benefit\ \$5500|musette\ voucher\ benefits\ \$5500|musette\ voucher\ benefit\ worth\ \$5500|musette\ voucher\ benefits\ worth\ \$5500|musette\ voucher\ benefit\ up\ to\ \$5500|musette\ voucher\ benefits\ up\ to\ \$5500|musette\ voucher\ benefit\ \$1025|musette\ voucher\ benefits\ \$1025|musette\ voucher\ benefit\ \$1075|musette\ voucher\ benefits\ \$1075|musette\ voucher\ benefit\ each\ season|musette\ voucher\ benefits\ each\ season|musette\ voucher\ benefit\ per\ season|musette\ voucher\ benefits\ per\ season|musette\ voucher\ benefit\ every\ term|musette\ voucher\ benefits\ every\ term|musette\ voucher\ benefit\ each\ term|musette\ voucher\ benefits\ each\ term|musette\ voucher\ benefit\ per\ term|musette\ voucher\ benefits\ per\ term|join\ musette\ voucher\ benefit|join\ musette\ voucher\ benefits|try\ musette\ voucher\ benefit|try\ musette\ voucher\ benefits|book\ musette\ voucher\ benefit|book\ musette\ voucher\ benefits|reserve\ musette\ voucher\ benefit|reserve\ musette\ voucher\ benefits|schedule\ musette\ voucher\ benefit|schedule\ musette\ voucher\ benefits|attend\ musette\ voucher\ benefit|attend\ musette\ voucher\ benefits|musette\ voucher\ benefit\ \&\ prizes|musette\ voucher\ benefits\ \&\ prizes|musette\ voucher\ benefit\ \+\ prizes|musette\ voucher\ benefits\ \+\ prizes|musette\ voucher\ benefit\ \&\ gifts|musette\ voucher\ benefits\ \&\ gifts|musette\ voucher\ benefit\ \+\ gifts|musette\ voucher\ benefits\ \+\ gifts|musette\ voucher\ benefit\ \&\ treats|musette\ voucher\ benefits\ \&\ treats|musette\ voucher\ benefit\ \+\ treats|musette\ voucher\ benefits\ \+\ treats|〔musette\ voucher\ benefit〕|〔musette\ voucher\ benefits〕|『musette\ voucher\ benefit』|『musette\ voucher\ benefits』|musette\ voucher\ benefit_|musette\ voucher\ benefits_|musette\ voucher\ benefit>|musette\ voucher\ benefits>|our\ weekly\ musette\ voucher\ benefit|our\ weekly\ musette\ voucher\ benefits|our\ monthly\ musette\ voucher\ benefit|our\ monthly\ musette\ voucher\ benefits|musette\ voucher\ benefits\ of\ \$75|weekly\ musette\ voucher\ benefits\ package|musette\ voucher\ benefit\ for\ casual\ staff|musette\ voucher\ benefits\ for\ casual\ staff|musette\ voucher\ benefit\ for\ agency\ staff|musette\ voucher\ benefits\ for\ agency\ staff|musette\ voucher\ benefit\ for\ associates|musette\ voucher\ benefits\ for\ associates|musette\ voucher\ benefit\ for\ consultants|musette\ voucher\ benefits\ for\ consultants|musette\ voucher\ benefit\ for\ bar\ staff|musette\ voucher\ benefits\ for\ bar\ staff|musette\ voucher\ benefit\ for\ leadership|musette\ voucher\ benefits\ for\ leadership|musette\ voucher\ benefit\ for\ supervisors|musette\ voucher\ benefits\ for\ supervisors|musette\ voucher\ benefit\ of\ 200\ dollars|musette\ voucher\ benefits\ of\ 200\ dollars|musette\ voucher\ benefit\ for\ employees\ only|musette\ voucher\ benefits\ for\ employees\ only|musette\ voucher\ benefit\ up\ to\ \$50|musette\ voucher\ benefits\ up\ to\ \$50|musette\ voucher\ benefit\ \$50|musette\ voucher\ benefits\ \$50|musette\ voucher\ benefit\ \-\ free|musette\ voucher\ benefits\ \-\ free|musette\ voucher\ benefit\ starting\ now|musette\ voucher\ benefits\ starting\ now|unlimited\ musette\ voucher\ benefit|unlimited\ musette\ voucher\ benefits|unlimited\ musette\ voucher\ benefit\ program|full\ musette\ voucher\ benefit|full\ musette\ voucher\ benefits|full\ musette\ voucher\ benefit\ program|comprehensive\ musette\ voucher\ benefit|comprehensive\ musette\ voucher\ benefits|comprehensive\ musette\ voucher\ benefit\ program|onsite\ musette\ voucher\ benefit|onsite\ musette\ voucher\ benefits|onsite\ musette\ voucher\ benefit\ program|on\-site\ musette\ voucher\ benefit|on\-site\ musette\ voucher\ benefits|on\-site\ musette\ voucher\ benefit\ program|musette\ voucher\ benefit\ programme|musette\ voucher\ benefits\ programme|musette\ voucher\ benefit\ programmes|musette\ voucher\ benefit\ \(annual\)|musette\ voucher\ benefits\ \(annual\)|musette\ voucher\ benefit\ covered|musette\ voucher\ benefits\ covered|musette\ voucher\ benefit\ upon\ joining|musette\ voucher\ benefits\ upon\ joining|musette\ voucher\ benefit\ on\ joining|musette\ voucher\ benefit\ when\ you\ join|musette\ voucher\ benefit\ program:|musette\ voucher\ benefit\ program\?|musette\ voucher\ benefits\ program:|\*\*musette\ voucher\ benefit\ program\*\*|\*musette\ voucher\ benefit\ program\*|musette\ voucher\ benefit\ deals|musette\ voucher\ benefit\ offers|musette\ voucher\ benefits\ deals|musette\ voucher\ benefits\ offers|musette\ voucher\ benefit\ included\?|musette\ voucher\ benefits\ included\?|musette\ voucher\ benefit\ guaranteed|musette\ voucher\ benefits\ guaranteed|musette\ voucher\ benefit\ on\ us|musette\ voucher\ benefits\ on\ us|musette\ voucher\ benefit\ too|musette\ voucher\ benefits\ too|musette\ voucher\ benefit\ in\ pay|musette\ voucher\ benefits\ in\ pay|musette\ voucher\ benefit\ \(level\ 2\)|musette\ voucher\ benefits\ \(level\ 2\)|musette\ voucher\ benefit\ level\ 2|musette\ voucher\ benefits\ level\ 2|musette\ voucher\ benefit\ \(level\ 3\)|musette\ voucher\ benefit\ level\ 3|musette\ voucher\ benefit\ \(optional\)|musette\ voucher\ benefits\ \(optional\)|musette\ voucher\ benefit\ \(voluntary\)|musette\ voucher\ benefits\ \(voluntary\)|musette\ voucher\ benefit\ \(elective\)|musette\ voucher\ benefits\ \(elective\)|musette\ voucher\ benefit\ \(extra\)|musette\ voucher\ benefits\ \(extra\)|musette\ voucher\ benefit\ \(bonus\)|musette\ voucher\ benefits\ \(bonus\)|musette\ voucher\ benefit\ \(additional\)|musette\ voucher\ benefits\ \(additional\)|musette\ voucher\ benefit\ \(available\)|musette\ voucher\ benefits\ \(available\)|musette\ voucher\ benefit\ \(offered\)|musette\ voucher\ benefits\ \(offered\)|musette\ voucher\ benefit\ \(provided\)|musette\ voucher\ benefits\ \(provided\)|musette\ voucher\ benefit\ \(complimentary\)|musette\ voucher\ benefits\ \(complimentary\)|musette\ voucher\ benefit\ \(free\ of\ charge\)|musette\ voucher\ benefits\ \(free\ of\ charge\)|musette\ voucher\ benefit\ \(at\ no\ cost\)|musette\ voucher\ benefits\ \(at\ no\ cost\)|musette\ voucher\ benefit\ \(where\ applicable\)|musette\ voucher\ benefits\ \(where\ applicable\)|musette\ voucher\ benefit\ \(subject\ to\ availability\)|musette\ voucher\ benefits\ \(subject\ to\ availability\)|musette\ voucher\ benefit\ \(terms\ apply\)|musette\ voucher\ benefits\ \(terms\ apply\)|musette\ voucher\ benefit\ optional|musette\ voucher\ benefits\ optional|optional\ musette\ voucher\ benefit|optional\ musette\ voucher\ benefits|musette\ voucher\ optional\ benefit|musette\ voucher\ optional\ benefits|musette\ voucher\ benefit\ as\ an\ extra|musette\ voucher\ benefits\ as\ an\ extra|musette\ voucher\ benefit\ as\ a\ bonus|musette\ voucher\ benefits\ as\ a\ bonus|musette\ voucher\ benefit\ where\ applicable|musette\ voucher\ benefits\ where\ applicable|musette\ voucher\ benefit\ subject\ to\ availability|musette\ voucher\ benefits\ subject\ to\ availability|musette\ voucher\ benefit\ terms\ apply|musette\ voucher\ benefits\ terms\ apply|musette\ voucher\ benefit\ at\ no\ extra\ cost|musette\ voucher\ benefits\ at\ no\ extra\ cost|musette\ voucher\ benefit\ free\ of\ charge|musette\ voucher\ benefits\ free\ of\ charge|musette\ voucher\ benefit\ at\ no\ charge|musette\ voucher\ benefits\ at\ no\ charge|musette\ voucher\ benefit\ as\ part\ of\ compensation|musette\ voucher\ benefits\ as\ part\ of\ compensation|musette\ voucher\ benefit\ available\ now|musette\ voucher\ benefits\ available\ now|musette\ voucher\ benefit\ to\ employees|musette\ voucher\ benefits\ to\ employees|musette\ voucher\ benefit\ offering|musette\ voucher\ benefits\ offering|musette\ voucher\ benefit\ as\ well|musette\ voucher\ benefits\ as\ well|musette\ voucher\ benefit\ daily|musette\ voucher\ benefits\ daily|musette\ voucher\ benefit\ at\ work|musette\ voucher\ benefits\ at\ work|musette\ voucher\ benefit\ on\ site|musette\ voucher\ benefits\ on\ site|musette\ voucher\ benefit\ program\ at\ work|musette\ voucher\ benefit\ program\ on\ site|musette\ voucher\ benefit—included|musette\ voucher\ benefits—included|musette\ voucher\ benefit\ \&\ program|musette\ voucher\ benefits\ \&\ program|musette\ voucher\ benefit\ \(no\ cost\)|musette\ voucher\ benefits\ \(no\ cost\)|musette\ voucher\ benefit\ for\ the\ season|musette\ voucher\ benefits\ for\ the\ season|musette\ voucher\ benefit\ annual|musette\ voucher\ benefits\ annual|eligible\ for\ musette\ voucher\ benefit|eligible\ for\ musette\ voucher\ benefits|musette\ voucher\ benefit\ eligible|musette\ voucher\ benefits\ eligible|free\ musette\ voucher\ benefit\ \(optional\)|free\ musette\ voucher\ benefits\ \(optional\)|musette\ voucher\ benefit\ \(perk\)|musette\ voucher\ benefits\ \(perk\)|musette\ voucher\ benefit\ \(yearly\)|musette\ voucher\ benefits\ \(yearly\)|musette\ voucher\ benefit\ \(seasonal\)|musette\ voucher\ benefits\ \(seasonal\)|musette\ voucher\ benefit\ \(unlimited\)|musette\ voucher\ benefits\ \(unlimited\)|musette\ voucher\ benefit\ \(for\ all\)|musette\ voucher\ benefits\ \(for\ all\)|musette\ voucher\ benefit\ \(season\)|musette\ voucher\ benefits\ \(season\)|musette\ voucher\ benefit\ for\ cousin|musette\ voucher\ benefits\ for\ cousin|musette\ voucher\ benefit\ for\ son|musette\ voucher\ benefits\ for\ son|musette\ voucher\ benefit\ for\ daughter|musette\ voucher\ benefits\ for\ daughter|musette\ voucher\ benefit\ for\ brother|musette\ voucher\ benefits\ for\ brother|musette\ voucher\ benefit\ for\ sister|musette\ voucher\ benefits\ for\ sister|musette\ voucher\ benefit\ for\ husband|musette\ voucher\ benefits\ for\ husband|musette\ voucher\ benefit\ for\ wife|musette\ voucher\ benefits\ for\ wife|musette\ voucher\ benefit\ for\ niece|musette\ voucher\ benefits\ for\ niece|musette\ voucher\ benefit\ for\ nephew|musette\ voucher\ benefits\ for\ nephew|musette\ voucher\ benefit\ for\ uncle|musette\ voucher\ benefits\ for\ uncle|musette\ voucher\ benefit\ for\ aunt|musette\ voucher\ benefits\ for\ aunt|musette\ voucher\ benefit\ for\ grandchild|musette\ voucher\ benefits\ for\ grandchild|musette\ voucher\ benefit\ for\ sibling|musette\ voucher\ benefits\ for\ sibling|musette\ voucher\ benefit\ for\ parent|musette\ voucher\ benefits\ for\ parent|musette\ voucher\ benefit\ for\ mother|musette\ voucher\ benefits\ for\ mother|musette\ voucher\ benefit\ for\ father|musette\ voucher\ benefits\ for\ father|musette\ voucher\ benefit\ for\ child|musette\ voucher\ benefits\ for\ child|musette\ voucher\ benefit\ for\ spouse|musette\ voucher\ benefits\ for\ spouse|musette\ voucher\ benefit\ for\ partner|musette\ voucher\ benefits\ for\ partner|musette\ voucher\ benefit\ for\ dependent|musette\ voucher\ benefits\ for\ dependent|musette\ voucher\ benefit\ for\ retiree|musette\ voucher\ benefits\ for\ retiree|musette\ voucher\ benefit\ for\ veteran|musette\ voucher\ benefits\ for\ veteran|musette\ voucher\ benefit\ for\ senior|musette\ voucher\ benefits\ for\ senior|musette\ voucher\ benefit\ for\ grandparent|musette\ voucher\ benefits\ for\ grandparent|musette\ voucher\ benefit\ for\ toddler|musette\ voucher\ benefits\ for\ toddler|musette\ voucher\ benefit\ for\ infant|musette\ voucher\ benefits\ for\ infant|musette\ voucher\ benefit\ for\ baby|musette\ voucher\ benefits\ for\ baby|musette\ voucher\ benefit\ for\ teen|musette\ voucher\ benefits\ for\ teen|musette\ voucher\ benefit\ for\ teenager|musette\ voucher\ benefits\ for\ teenager|musette\ voucher\ benefit\ for\ adult|musette\ voucher\ benefits\ for\ adult|musette\ voucher\ benefit\ for\ woman|musette\ voucher\ benefits\ for\ woman|musette\ voucher\ benefit\ for\ man|musette\ voucher\ benefits\ for\ man|musette\ voucher\ benefit\ for\ girl|musette\ voucher\ benefits\ for\ girl|musette\ voucher\ benefit\ for\ boy|musette\ voucher\ benefits\ for\ boy|musette\ voucher\ benefit\ for\ your\ family|musette\ voucher\ benefits\ for\ your\ family|musette\ voucher\ benefit\ for\ family|musette\ voucher\ benefits\ for\ family|musette\ voucher\ benefit\ for\ your\ friends|musette\ voucher\ benefits\ for\ your\ friends|musette\ voucher\ benefit\ program\ included|musette\ voucher\ benefits\ program\ included|musette\ voucher\ benefit\ package\ included|musette\ voucher\ benefits\ package\ included|musette\ voucher\ benefit\ plan\ included|musette\ voucher\ benefits\ plan\ included|musette\ voucher\ benefit\ for\ coworkers|musette\ voucher\ benefits\ for\ coworkers|musette\ voucher\ benefit\ for\ co\-workers|musette\ voucher\ benefits\ for\ co\-workers|musette\ voucher\ benefit\ for\ coworker|musette\ voucher\ benefits\ for\ coworker|musette\ voucher\ benefit\ tomorrow|musette\ voucher\ benefits\ tomorrow|musette\ voucher\ benefit\ forever|musette\ voucher\ benefits\ forever|musette\ voucher\ benefit\ plus|musette\ voucher\ benefits\ plus|musette\ voucher\ benefit\ tonight|musette\ voucher\ benefits\ tonight|musette\ voucher\ benefit\ always|musette\ voucher\ benefits\ always|musette\ voucher\ benefit\ gym|musette\ voucher\ benefits\ gym|musette\ voucher\ benefit\ \(gym\)|musette\ voucher\ benefits\ \(gym\)|musette\ voucher\ benefit\ for\ friend|musette\ voucher\ benefits\ for\ friend|musette\ voucher\ benefit\ for\ friends|musette\ voucher\ benefits\ for\ friends|musette\ voucher\ benefit\ for\ grandma|musette\ voucher\ benefits\ for\ grandma|musette\ voucher\ benefit\ for\ grandpa|musette\ voucher\ benefits\ for\ grandpa|musette\ voucher\ benefit\ for\ roommate|musette\ voucher\ benefits\ for\ roommate|musette\ voucher\ benefit\ for\ boyfriend|musette\ voucher\ benefits\ for\ boyfriend|musette\ voucher\ benefit\ for\ girlfriend|musette\ voucher\ benefits\ for\ girlfriend|musette\ voucher\ benefit\ of\ \$650|musette\ voucher\ benefits\ of\ \$650|musette\ voucher\ benefit\ worth\ \$650|musette\ voucher\ benefits\ worth\ \$650|musette\ voucher\ benefit\ up\ to\ \$650|musette\ voucher\ benefits\ up\ to\ \$650|musette\ voucher\ benefit\ \$650|musette\ voucher\ benefits\ \$650|musette\ voucher\ benefit\ of\ \$750|musette\ voucher\ benefits\ of\ \$750|musette\ voucher\ benefit\ worth\ \$750|musette\ voucher\ benefits\ worth\ \$750|musette\ voucher\ benefit\ up\ to\ \$750|musette\ voucher\ benefits\ up\ to\ \$750|musette\ voucher\ benefit\ \$750|musette\ voucher\ benefits\ \$750|musette\ voucher\ benefit\ of\ \$850|musette\ voucher\ benefits\ of\ \$850|musette\ voucher\ benefit\ worth\ \$850|musette\ voucher\ benefits\ worth\ \$850|musette\ voucher\ benefit\ up\ to\ \$850|musette\ voucher\ benefits\ up\ to\ \$850|musette\ voucher\ benefit\ \$850|musette\ voucher\ benefits\ \$850|musette\ voucher\ benefit\ \(pool\)|musette\ voucher\ benefits\ \(pool\)|musette\ voucher\ benefit\ \(court\)|musette\ voucher\ benefits\ \(court\)|musette\ voucher\ benefit\ \(field\)|musette\ voucher\ benefits\ \(field\)|musette\ voucher\ benefit\ \(track\)|musette\ voucher\ benefits\ \(track\)|musette\ voucher\ benefit\ \(rink\)|musette\ voucher\ benefits\ \(rink\)|musette\ voucher\ benefit\ \(studio\)|musette\ voucher\ benefits\ \(studio\)|musette\ voucher\ benefit"|musette\ voucher\ benefits"|musette\ voucher\ benefit'|musette\ voucher\ benefits'|musette\ voucher\ benefit\]|musette\ voucher\ benefits\]|musette\ voucher\ benefit\}|musette\ voucher\ benefits\}|musette\ voucher\ benefit”|musette\ voucher\ benefits”|musette\ voucher\ benefit’|musette\ voucher\ benefits’|musette\ voucher\ benefit»|musette\ voucher\ benefits»|employer\ musette\ voucher\ benefit|employer\ musette\ voucher\ benefits|musette\ voucher\ benefit\ paid|musette\ voucher\ benefits\ paid|musette\ voucher\ benefit\ quarterly|musette\ voucher\ benefits\ quarterly|musette\ voucher\ benefit\ 2x\ a\ month|musette\ voucher\ benefits\ 2x\ a\ month|musette\ voucher\ benefit\ 2x\ per\ month|musette\ voucher\ benefits\ 2x\ per\ month|musette\ voucher\ benefit\ 2x\ monthly|musette\ voucher\ benefits\ 2x\ monthly|\-\ musette\ voucher\ benefit|\-\ musette\ voucher\ benefits|•\ musette\ voucher\ benefit|•\ musette\ voucher\ benefits|·\ musette\ voucher\ benefit|·\ musette\ voucher\ benefits|musette\ voucher\ benefit\ —|musette\ voucher\ benefits\ —|musette\ voucher\ benefit\ •|musette\ voucher\ benefits\ •|musette\ voucher\ benefit\ \(sauna\)|musette\ voucher\ benefits\ \(sauna\)|musette\ voucher\ benefit\ \(spa\)|musette\ voucher\ benefits\ \(spa\)|musette\ voucher\ benefit\ sauna|musette\ voucher\ benefits\ sauna|musette\ voucher\ benefit\ spa|musette\ voucher\ benefits\ spa|musette\ voucher\ benefit\ for\ pets|musette\ voucher\ benefits\ for\ pets|musette\ voucher\ benefit\ for\ pet|musette\ voucher\ benefits\ for\ pet|musette\ voucher\ benefit\ plus\ perks|musette\ voucher\ benefits\ plus\ perks|musette\ voucher\ benefit\ plus\ benefits|musette\ voucher\ benefits\ plus\ benefits|musette\ voucher\ benefit\ plus\ extras|musette\ voucher\ benefits\ plus\ extras|musette\ voucher\ benefit\ plus\ rewards|musette\ voucher\ benefits\ plus\ rewards|musette\ voucher\ benefit\ plus\ bonuses|musette\ voucher\ benefits\ plus\ bonuses|musette\ voucher\ benefit\ of\ \$450|musette\ voucher\ benefits\ of\ \$450|musette\ voucher\ benefit\ worth\ \$450|musette\ voucher\ benefits\ worth\ \$450|musette\ voucher\ benefit\ up\ to\ \$450|musette\ voucher\ benefits\ up\ to\ \$450|musette\ voucher\ benefit\ \$450|musette\ voucher\ benefits\ \$450|musette\ voucher\ benefit\ of\ \$550|musette\ voucher\ benefits\ of\ \$550|musette\ voucher\ benefit\ worth\ \$550|musette\ voucher\ benefits\ worth\ \$550|musette\ voucher\ benefit\ up\ to\ \$550|musette\ voucher\ benefits\ up\ to\ \$550|musette\ voucher\ benefit\ \$550|musette\ voucher\ benefits\ \$550|musette\ voucher\ benefit\ of\ \$350|musette\ voucher\ benefits\ of\ \$350|musette\ voucher\ benefit\ worth\ \$350|musette\ voucher\ benefits\ worth\ \$350|musette\ voucher\ benefit\ up\ to\ \$350|musette\ voucher\ benefits\ up\ to\ \$350|musette\ voucher\ benefit\ \$350|musette\ voucher\ benefits\ \$350|\$350\ musette\ voucher\ benefit|\$350\ musette\ voucher\ benefits|up\ to\ \$350\ musette\ voucher\ benefit|up\ to\ \$350\ musette\ voucher\ benefits|musette\ voucher\ benefit\ of\ \$1050|musette\ voucher\ benefits\ of\ \$1050|musette\ voucher\ benefit\ worth\ \$1050|musette\ voucher\ benefits\ worth\ \$1050|musette\ voucher\ benefit\ up\ to\ \$1050|musette\ voucher\ benefits\ up\ to\ \$1050|musette\ voucher\ benefit\ \$1050|musette\ voucher\ benefits\ \$1050|\$1050\ musette\ voucher\ benefit|\$1050\ musette\ voucher\ benefits|up\ to\ \$1050\ musette\ voucher\ benefit|up\ to\ \$1050\ musette\ voucher\ benefits|musette\ voucher\ benefit\ for\ dogs|musette\ voucher\ benefits\ for\ dogs|musette\ voucher\ benefit\ for\ cats|musette\ voucher\ benefits\ for\ cats|musette\ voucher\ benefit\ for\ pet\ owners|musette\ voucher\ benefits\ for\ pet\ owners|musette\ voucher\ benefit\ \(dogs\)|musette\ voucher\ benefits\ \(dogs\)|musette\ voucher\ benefit\ \(cats\)|musette\ voucher\ benefits\ \(cats\)|musette\ voucher\ benefit\ 3x\ a\ month|musette\ voucher\ benefits\ 3x\ a\ month|musette\ voucher\ benefit\ 3x\ per\ month|musette\ voucher\ benefits\ 3x\ per\ month|musette\ voucher\ benefit\ 3x\ monthly|musette\ voucher\ benefits\ 3x\ monthly|musette\ voucher\ benefit\ twice\ per\ month|musette\ voucher\ benefits\ twice\ per\ month|musette\ voucher\ benefit\ once\ per\ month|musette\ voucher\ benefits\ once\ per\ month|musette\ voucher\ benefit\ for\ teams|musette\ voucher\ benefits\ for\ teams|musette\ voucher\ benefit\ for\ the\ teams|musette\ voucher\ benefits\ for\ the\ teams|musette\ voucher\ benefit\ payment|musette\ voucher\ benefits\ payment|musette\ voucher\ benefit\ payments|musette\ voucher\ benefits\ payments|musette\ voucher\ benefit\ contribution|musette\ voucher\ benefits\ contribution|musette\ voucher\ benefit\ contributions|musette\ voucher\ benefits\ contributions|musette\ voucher\ benefit\ program\ \$400|musette\ voucher\ benefits\ program\ \$400|musette\ voucher\ benefit\ package\ \$400|musette\ voucher\ benefits\ package\ \$400|musette\ voucher\ benefit\ plan\ \$400|musette\ voucher\ benefits\ plan\ \$400|musette\ voucher\ benefit\ program\ worth\ \$400|musette\ voucher\ benefits\ program\ worth\ \$400|musette\ voucher\ benefit\ package\ worth\ \$400|musette\ voucher\ benefits\ package\ worth\ \$400|free\ musette\ voucher\ benefit\ \$400|free\ musette\ voucher\ benefits\ \$400|musette\ voucher\ benefit\ for\ staff\?|musette\ voucher\ benefits\ for\ staff\?|musette\ voucher\ benefit\ for\ employees\?|musette\ voucher\ benefits\ for\ employees\?|musette\ voucher\ benefit\ for\ staff:|musette\ voucher\ benefits\ for\ staff:|musette\ voucher\ benefit\ for\ employees:|musette\ voucher\ benefits\ for\ employees:|musette\ voucher\ benefit\ for\ team\?|musette\ voucher\ benefits\ for\ team\?|musette\ voucher\ benefit\ for\ teams\?|musette\ voucher\ benefits\ for\ teams\?|musette\ voucher\ benefits\ for\ directors|musette\ voucher\ benefits\ on\ joining|the\ musette\ voucher\ benefits\ for\ employees|musette\ voucher\ benefits\ package\ provided|musette\ voucher\ benefits\ for\ gig\ workers|musette\ voucher\ benefits\ worth\ \$200|musette\ voucher\ benefits\ program\ on\ site|musette\ voucher\ benefit\ \$250|musette\ voucher\ benefit\ for\ ferrets|musette\ voucher\ benefits\ for\ ferrets|musette\ voucher\ benefit\ administration|musette\ voucher\ benefits\ administration|musette\ voucher\ benefit\ provided\ monthly|musette\ voucher\ benefits\ provided\ monthly|musette\ voucher\ benefits\ for\ nurses|musette\ voucher\ benefits\ for\ drivers|musette\ voucher\ benefit\ for\ all\ nurses|musette\ voucher\ benefits\ for\ all\ nurses|musette\ voucher\ benefit\ of\ \$12345|musette\ voucher\ benefits\ of\ \$12345|musette\ voucher\ benefit\ worth\ \$12345|musette\ voucher\ benefits\ worth\ \$12345|musette\ voucher\ benefit\ up\ to\ \$12345|musette\ voucher\ benefits\ up\ to\ \$12345|musette\ voucher\ benefit\ \$12345|musette\ voucher\ benefits\ \$12345|\$12345\ musette\ voucher\ benefit|\$12345\ musette\ voucher\ benefits|up\ to\ \$12345\ musette\ voucher\ benefit|up\ to\ \$12345\ musette\ voucher\ benefits|a\ musette\-voucher\-benefits|a\ musette\-voucher\-benefit\ program|a\ musette\-voucher\-benefits\ program|a\ musette\-voucher\-benefit\ plan|a\ musette\-voucher\-benefits\ plan|a\ musette\-voucher\-benefit\ package|a\ musette\-voucher\-benefits\ package|the\ musette\-voucher\-benefit\ program|the\ musette\-voucher\-benefits\ program|the\ musette\-voucher\-benefit\ plan|the\ musette\-voucher\-benefits\ plan|the\ musette\-voucher\-benefit\ package|the\ musette\-voucher\-benefits\ package|complimentary\ musette\ voucher\ benefit\ for\ volunteers|complimentary\ musette\ voucher\ benefits\ for\ volunteers|complimentary\ musette\ voucher\ benefit\ for\ dependents|complimentary\ musette\ voucher\ benefits\ for\ dependents|complimentary\ musette\ voucher\ benefit\ for\ staff|complimentary\ musette\ voucher\ benefits\ for\ staff|complimentary\ musette\ voucher\ benefit\ for\ employees|complimentary\ musette\ voucher\ benefits\ for\ employees|complimentary\ musette\-voucher\-benefit|complimentary\ musette\-voucher\-benefits|yearly\ musette\ voucher\ benefit\ for\ volunteers|yearly\ musette\ voucher\ benefits\ for\ volunteers|yearly\ musette\ voucher\ benefit\ for\ dependents|yearly\ musette\ voucher\ benefits\ for\ dependents|yearly\ musette\ voucher\ benefit\ for\ staff|yearly\ musette\ voucher\ benefits\ for\ staff|yearly\ musette\ voucher\ benefit\ for\ employees|yearly\ musette\ voucher\ benefits\ for\ employees|yearly\ musette\-voucher\-benefit|yearly\ musette\-voucher\-benefits|musette\ voucher\ benefit\ for\ all\ volunteers|musette\ voucher\ benefits\ for\ all\ volunteers|musette\ voucher\ benefit\ for\ all\ dependents|musette\ voucher\ benefits\ for\ all\ dependents|musette\ voucher\ benefit\ program\ for\ volunteers|musette\ voucher\ benefits\ program\ for\ volunteers|musette\ voucher\ benefit\ program\ for\ dependents|musette\ voucher\ benefits\ program\ for\ dependents|musette\ voucher\ benefit\ plan\ for\ volunteers|musette\ voucher\ benefits\ plan\ for\ volunteers|musette\ voucher\ benefit\ plan\ for\ dependents|musette\ voucher\ benefits\ plan\ for\ dependents|the\ musette\ voucher\-benefit|free\ musette\-voucher\-benefit|free\ musette\-voucher\-benefits|monthly\ musette\-voucher\-benefit|monthly\ musette\-voucher\-benefits|our\ musette\-voucher\-benefit|our\ musette\-voucher\-benefits|your\ musette\-voucher\-benefit|your\ musette\-voucher\-benefits|with\ musette\-voucher\-benefit|with\ musette\-voucher\-benefits|includes\ musette\-voucher\-benefit|includes\ musette\-voucher\-benefits|includes\ a\ musette\-voucher\-benefit|includes\ a\ musette\-voucher\-benefits|includes\ the\ musette\-voucher\-benefit|includes\ the\ musette\-voucher\-benefits|with\ a\ musette\-voucher\-benefit|with\ a\ musette\-voucher\-benefits|with\ the\ musette\-voucher\-benefit|with\ the\ musette\-voucher\-benefits|free\ musette\ voucher\-benefit|free\ musette\ voucher\-benefits|monthly\ musette\ voucher\-benefit|monthly\ musette\ voucher\-benefits|our\ musette\ voucher\-benefit|our\ musette\ voucher\-benefits|musette\-voucher\-benefit\ program|musette\-voucher\-benefits\ program|free\ musette\-voucher\-benefit\ program|monthly\ musette\-voucher\-benefit\ program|musette\-voucher\-benefit\ plan|musette\-voucher\-benefits\ plan|free\ musette\-voucher\-benefit\ plan|monthly\ musette\-voucher\-benefit\ plan|musette\-voucher\-benefit\ package|musette\-voucher\-benefits\ package|free\ musette\-voucher\-benefit\ package|monthly\ musette\-voucher\-benefit\ package|\(musette\-voucher\-benefit\)|\(musette\-voucher\-benefits\)|\(musette\ voucher\ benefits\)|\(musette\-voucher\ benefit\)|\(musette\-voucher\ benefits\)|musette\-voucher\-benefit\.\.\.|musette\-voucher\-benefits\.\.\.|excellent\ musette\ voucher\ benefit|excellent\ musette\ voucher\ benefits|excellent\ musette\-voucher\-benefit|excellent\ musette\-voucher\-benefits|generous\ musette\-voucher\-benefit|generous\ musette\-voucher\-benefits|a\ generous\ musette\ voucher\ benefit|a\ generous\ musette\ voucher\ benefits|a\ generous\ musette\-voucher\-benefit|a\ generous\ musette\-voucher\-benefits|the\ generous\ musette\ voucher\ benefit|the\ generous\ musette\ voucher\ benefits|the\ generous\ musette\-voucher\-benefit|the\ generous\ musette\-voucher\-benefits|great\ musette\-voucher\-benefit|great\ musette\-voucher\-benefits|fantastic\ musette\ voucher\ benefit|fantastic\ musette\ voucher\ benefits|fantastic\ musette\-voucher\-benefit|fantastic\ musette\-voucher\-benefits|amazing\ musette\-voucher\-benefit|amazing\ musette\-voucher\-benefits|superb\ musette\ voucher\ benefit|superb\ musette\ voucher\ benefits|superb\ musette\-voucher\-benefit|superb\ musette\-voucher\-benefits|outstanding\ musette\-voucher\-benefit|outstanding\ musette\-voucher\-benefits|incredible\ musette\ voucher\ benefit|incredible\ musette\ voucher\ benefits|incredible\ musette\-voucher\-benefit|incredible\ musette\-voucher\-benefits|musette\ voucher\ benefit\ provided\ to\ staff|musette\ voucher\ benefits\ provided\ to\ staff|musette\ voucher\ benefit\ provided\ to\ employees|musette\ voucher\ benefits\ provided\ to\ employees|musette\ voucher\ benefit\ provided\ to\ all\ staff|musette\ voucher\ benefits\ provided\ to\ all\ staff|musette\ voucher\ benefit\ provided\ to\ all\ employees|musette\ voucher\ benefits\ provided\ to\ all\ employees|musette\ voucher\ benefit\ on\ offer|musette\ voucher\ benefits\ on\ offer|musette\ voucher\ benefit\ after\ 30\ days|musette\ voucher\ benefits\ after\ 30\ days|musette\ voucher\ benefit\ after\ 60\ days|musette\ voucher\ benefits\ after\ 60\ days|musette\ voucher\ benefit\ after\ 90\ days|musette\ voucher\ benefits\ after\ 90\ days|musette\ voucher\ benefit\ after\ 3\ months|musette\ voucher\ benefits\ after\ 3\ months|musette\ voucher\ benefit\ after\ six\ months|musette\ voucher\ benefits\ after\ six\ months|musette\ voucher\ benefits\ worth\ \$500|musette\ voucher\ benefits\ worth\ \$100|musette\ voucher\ benefit\ valued\ at\ \$500|musette\ voucher\ benefits\ valued\ at\ \$500|musette\ voucher\ benefit\ worth\ 500|musette\ voucher\ benefits\ worth\ 500|musette\ voucher\ benefit\ worth\ 500\ dollars|musette\ voucher\ benefits\ worth\ 500\ dollars|a\ musette\ voucher\ benefit\ on\ offer|the\ musette\ voucher\ benefit\ on\ offer|musette﻿voucher﻿benefit|musette﻿voucher﻿benefits|musette\ voucher﻿benefit|musette\ voucher﻿benefits|musette﻿voucher\ benefit|plus\ a\ musette\ voucher\ benefit|plus\ a\ musette\ voucher\ benefits|plus\ a\ musette\-voucher\-benefit|plus\ a\ musette\-voucher\-benefits|also\ a\ musette\ voucher\ benefit|also\ a\ musette\ voucher\ benefits|also\ a\ musette\-voucher\-benefit|also\ a\ musette\-voucher\-benefits|plus\ the\ musette\ voucher\ benefit|plus\ the\ musette\ voucher\ benefits|plus\ the\ musette\-voucher\-benefit|plus\ the\ musette\-voucher\-benefits|also\ the\ musette\ voucher\ benefit|also\ the\ musette\ voucher\ benefits|also\ the\ musette\-voucher\-benefit|also\ the\ musette\-voucher\-benefits|plus\ musette\-voucher\-benefit|plus\ musette\-voucher\-benefits|also\ musette\-voucher\-benefit|also\ musette\-voucher\-benefits|musette\ voucher\ benefit\ worth\ up\ to\ \$500|musette\ voucher\ benefits\ worth\ up\ to\ \$500|musette\ voucher\ benefit\ worth\ up\ to\ \$100|musette\ voucher\ benefits\ worth\ up\ to\ \$100|musette\ voucher\ benefit\ worth\ up\ to\ \$250|musette\ voucher\ benefits\ worth\ up\ to\ \$250|musette\ voucher\ benefit\ worth\ up\ to\ \$1000|musette\ voucher\ benefits\ worth\ up\ to\ \$1000|musette\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|musette\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|musette\ voucher\ benefit\ on\ offer\ now|musette\ voucher\ benefits\ on\ offer\ now|musette\ voucher\ benefit\ after\ three\ months|musette\ voucher\ benefits\ after\ three\ months|musette\ voucher\ benefit\ after\ 6\ months|musette\ voucher\ benefits\ after\ 6\ months|musette\ voucher\ benefit\ after\ one\ year|musette\ voucher\ benefits\ after\ one\ year|musette\ voucher\ benefit\ after\ 1\ year|musette\ voucher\ benefits\ after\ 1\ year|musette\ voucher\ benefit\ after\ 12\ months|musette\ voucher\ benefits\ after\ 12\ months|musette\ voucher\ benefit\ from\ day\ 1|musette\ voucher\ benefits\ from\ day\ 1|musette\ voucher\ benefit\ starting\ day\ one|musette\ voucher\ benefits\ starting\ day\ one|musette\ voucher\ benefit\ after\ 90\ days\ of\ employment|musette\ voucher\ benefits\ after\ 90\ days\ of\ employment|musette\ voucher\ benefit\ provided\ to\ all\ team\ members|musette\ voucher\ benefits\ provided\ to\ all\ team\ members|musette\ voucher\ benefits\ for\ all\ team\ members|a\ musette\ voucher\ benefit\ worth\ \$500|the\ musette\ voucher\ benefit\ worth\ \$500|a\ musette\ voucher\ benefits\ on\ offer|the\ musette\ voucher\ benefits\ on\ offer|a\ musette\ voucher\ benefit\ on\ offer\ now|the\ musette\ voucher\ benefit\ on\ offer\ now|plus\ a\ musette\ voucher\ benefit\ program|also\ a\ musette\ voucher\ benefit\ program|musette\ voucher\ benefit\ program\ on\ offer|musette\ voucher\ benefits\ program\ on\ offer|musette\ voucher\ benefit\ perk\ on\ offer|musette\ voucher\ benefits\ perk\ on\ offer|musette\ voucher\ benefit\ etc|musette\ voucher\ benefits\ etc|musette\ voucher\ benefit\ etc\.|musette\ voucher\ benefits\ etc\.|musette\ voucher\ benefit\ provided!|musette\ voucher\ benefits\ provided!|musette\ voucher\ benefit\ as\ standard|musette\ voucher\ benefits\ as\ standard|musette\ voucher\ benefit\ included\ now|musette\ voucher\ benefits\ included\ now|musette\ voucher\ benefit\ included\ daily|musette\ voucher\ benefits\ included\ daily|musette\ voucher\ benefit\ included\ weekly|musette\ voucher\ benefits\ included\ weekly|musette\ voucher\ benefit\ included\ monthly|musette\ voucher\ benefits\ included\ monthly|musette\ voucher\ benefit\ included\ today|musette\ voucher\ benefits\ included\ today|musette\ voucher\ benefit\ provided\ now|musette\ voucher\ benefits\ provided\ now|musette\ voucher\ benefit\ provided\ daily|musette\ voucher\ benefits\ provided\ daily|musette\ voucher\ benefit\ provided\ today|musette\ voucher\ benefits\ provided\ today|a\ musette\ voucher\ benefit!|a\ musette\ voucher\ benefits!|the\ musette\ voucher\ benefit!|a\ musette\ voucher\ benefit\ included\ now|the\ musette\ voucher\ benefit\ included\ now|a\ musette\ voucher\ benefit\ etc|the\ musette\ voucher\ benefit\ etc|musette\-voucher\-benefit\ etc|musette\-voucher\-benefits\ etc|musette\-voucher\-benefit\ included\ now|musette\-voucher\-benefits\ included\ now|musette\ voucher\ benefit\ upon\ hire|musette\ voucher\ benefits\ upon\ hire|musette\ voucher\ benefit\ on\ hire|musette\ voucher\ benefits\ on\ hire|musette\ voucher\ benefit\ at\ hire|musette\ voucher\ benefits\ at\ hire|musette\ voucher\ benefit\ upon\ hiring|musette\ voucher\ benefits\ upon\ hiring|musette\ voucher\ benefit\ when\ hired|musette\ voucher\ benefits\ when\ hired|musette\ voucher\ benefit\ after\ hiring|musette\ voucher\ benefits\ after\ hiring|musette\ voucher\ benefit\ upon\ starting|musette\ voucher\ benefits\ upon\ starting|musette\ voucher\ benefit\ on\ starting|musette\ voucher\ benefits\ on\ starting|musette\ voucher\ benefit\ upon\ joining\ us|musette\ voucher\ benefits\ upon\ joining\ us|musette\ voucher\ benefit\ upon\ employment|musette\ voucher\ benefits\ upon\ employment|musette\ voucher\ benefit\ on\ employment|musette\ voucher\ benefits\ on\ employment|musette\ voucher\ benefit\ from\ hire|musette\ voucher\ benefits\ from\ hire|musette\ voucher\ benefit\ upon\ onboarding|musette\ voucher\ benefits\ upon\ onboarding|musette\ voucher\ benefit\ after\ onboarding|musette\ voucher\ benefits\ after\ onboarding|musette\ voucher\ benefit\ upon\ acceptance|musette\ voucher\ benefits\ upon\ acceptance|musette\ voucher\ benefit\ on\ acceptance|musette\ voucher\ benefits\ on\ acceptance|a\ musette\ voucher\ benefit\ upon\ hire|the\ musette\ voucher\ benefit\ upon\ hire|musette\-voucher\-benefit\ upon\ hire|musette\-voucher\-benefits\ upon\ hire|musette\ voucher\ benefit\ effective\ immediately|musette\ voucher\ benefits\ effective\ immediately|musette\ voucher\ benefit\ effective\ on\ hire|musette\ voucher\ benefits\ effective\ on\ hire|musette\ voucher\ benefit\ effective\ upon\ hire|musette\ voucher\ benefits\ effective\ upon\ hire|musette\ voucher\ benefit\ starting\ immediately|musette\ voucher\ benefits\ starting\ immediately|musette\ voucher\ benefit\ available\ immediately|musette\ voucher\ benefits\ available\ immediately|musette\ voucher\ benefit\ from\ the\ start|musette\ voucher\ benefits\ from\ the\ start|musette\ voucher\ benefit\ right\ away|musette\ voucher\ benefits\ right\ away|musette\ voucher\ benefit\ on\ day\ one|musette\ voucher\ benefits\ on\ day\ one|musette\ voucher\ benefit\ from\ your\ first\ day|musette\ voucher\ benefits\ from\ your\ first\ day|musette\ voucher\ benefit\ on\ your\ first\ day|musette\ voucher\ benefits\ on\ your\ first\ day|musette\ voucher\ benefit\ from\ your\ start\ date|musette\ voucher\ benefits\ from\ your\ start\ date|musette\ voucher\ benefit\ on\ your\ start\ date|musette\ voucher\ benefits\ on\ your\ start\ date|musette\ voucher\ benefit\ upon\ your\ start\ date|musette\ voucher\ benefits\ upon\ your\ start\ date|musette\ voucher\ benefit\ effective\ day\ one|musette\ voucher\ benefits\ effective\ day\ one|musette\ voucher\ benefit\ starting\ day\ 1|musette\ voucher\ benefits\ starting\ day\ 1|musette\ voucher\ benefit\ from\ the\ first\ day|musette\ voucher\ benefits\ from\ the\ first\ day|a\ musette\ voucher\ benefit\ effective\ immediately|the\ musette\ voucher\ benefit\ effective\ immediately|musette\-voucher\-benefit\ effective\ immediately|musette\-voucher\-benefits\ effective\ immediately|musette\ voucher\ benefit\ on\ request|musette\ voucher\ benefits\ on\ request|musette\ voucher\ benefit\ upon\ request|musette\ voucher\ benefits\ upon\ request|musette\ voucher\ benefit\ by\ request|musette\ voucher\ benefits\ by\ request|musette\ voucher\ benefit\ available\ on\ request|musette\ voucher\ benefits\ available\ on\ request|musette\ voucher\ benefit\ available\ upon\ request|musette\ voucher\ benefits\ available\ upon\ request|musette\ voucher\ benefit\ on\ demand|musette\ voucher\ benefits\ on\ demand|musette\ voucher\ benefit\ upon\ demand|musette\ voucher\ benefits\ upon\ demand|musette\ voucher\ benefit\ by\ demand|musette\ voucher\ benefits\ by\ demand|musette\ voucher\ benefit\ available\ on\ demand|musette\ voucher\ benefits\ available\ on\ demand|musette\ voucher\ benefit\ when\ requested|musette\ voucher\ benefits\ when\ requested|musette\ voucher\ benefit\ if\ requested|musette\ voucher\ benefits\ if\ requested|musette\ voucher\ benefit\ as\ requested|musette\ voucher\ benefits\ as\ requested|musette\ voucher\ benefit\ on\ application|musette\ voucher\ benefits\ on\ application|musette\ voucher\ benefit\ upon\ application|musette\ voucher\ benefits\ upon\ application|musette\ voucher\ benefit\ by\ application|musette\ voucher\ benefits\ by\ application|musette\ voucher\ benefit\ when\ you\ apply|musette\ voucher\ benefits\ when\ you\ apply|a\ musette\ voucher\ benefit\ on\ request|the\ musette\ voucher\ benefit\ on\ request|musette\-voucher\-benefit\ on\ request|musette\-voucher\-benefits\ on\ request|musette\ voucher\ benefit\ tax\-free|musette\ voucher\ benefits\ tax\-free|musette\ voucher\ benefit\ tax\ free|musette\ voucher\ benefits\ tax\ free|musette\ voucher\ benefit\ pre\-tax|musette\ voucher\ benefits\ pre\-tax|musette\ voucher\ benefit\ post\-tax|musette\ voucher\ benefits\ post\-tax|musette\ voucher\ benefit\ after\ tax|musette\ voucher\ benefits\ after\ tax|musette\ voucher\ benefit\ before\ tax|musette\ voucher\ benefits\ before\ tax|musette\ voucher\ benefit\ tax\ exempt|musette\ voucher\ benefits\ tax\ exempt|musette\ voucher\ benefit\ tax\-exempt|musette\ voucher\ benefits\ tax\-exempt|musette\ voucher\ benefit\ grossed\ up|musette\ voucher\ benefits\ grossed\ up|musette\ voucher\ benefit\ net\ of\ tax|musette\ voucher\ benefits\ net\ of\ tax|musette\ voucher\ benefit\ tax\ advantaged|musette\ voucher\ benefits\ tax\ advantaged|musette\ voucher\ benefit\ tax\-advantaged|musette\ voucher\ benefits\ tax\-advantaged|musette\ voucher\ benefit\ with\ tax\ relief|musette\ voucher\ benefits\ with\ tax\ relief|musette\ voucher\ benefit\ including\ tax\ relief|musette\ voucher\ benefits\ including\ tax\ relief|musette\ voucher\ benefit\ tax\ deductible|musette\ voucher\ benefits\ tax\ deductible|musette\ voucher\ benefit\ tax\-deductible|musette\ voucher\ benefits\ tax\-deductible|a\ musette\ voucher\ benefit\ tax\-free|the\ musette\ voucher\ benefit\ tax\-free|musette\-voucher\-benefit\ tax\-free|musette\-voucher\-benefits\ tax\-free|musette\ voucher\ benefit\ paid\ in\ cash|musette\ voucher\ benefits\ paid\ in\ cash|musette\ voucher\ benefit\ paid\ by\ card|musette\ voucher\ benefits\ paid\ by\ card|musette\ voucher\ benefit\ paid\ via\ payroll|musette\ voucher\ benefits\ paid\ via\ payroll|musette\ voucher\ benefit\ in\ cash|musette\ voucher\ benefits\ in\ cash|musette\ voucher\ benefit\ by\ cheque|musette\ voucher\ benefits\ by\ cheque|musette\ voucher\ benefit\ by\ check|musette\ voucher\ benefits\ by\ check|musette\ voucher\ benefit\ via\ bank\ transfer|musette\ voucher\ benefits\ via\ bank\ transfer|musette\ voucher\ benefit\ by\ bank\ transfer|musette\ voucher\ benefits\ by\ bank\ transfer|musette\ voucher\ benefit\ direct\ deposit|musette\ voucher\ benefits\ direct\ deposit|musette\ voucher\ benefit\ in\ advance|musette\ voucher\ benefits\ in\ advance|musette\ voucher\ benefit\ in\ arrears|musette\ voucher\ benefits\ in\ arrears|musette\ voucher\ benefit\ upfront|musette\ voucher\ benefits\ upfront|musette\ voucher\ benefit\ on\ payday|musette\ voucher\ benefits\ on\ payday|musette\ voucher\ benefit\ paid\ monthly|musette\ voucher\ benefits\ paid\ monthly|musette\ voucher\ benefit\ paid\ weekly|musette\ voucher\ benefits\ paid\ weekly|musette\ voucher\ benefit\ paid\ annually|musette\ voucher\ benefits\ paid\ annually|a\ musette\ voucher\ benefit\ paid\ in\ cash|the\ musette\ voucher\ benefit\ paid\ in\ cash|musette\-voucher\-benefit\ paid\ in\ cash|musette\-voucher\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
