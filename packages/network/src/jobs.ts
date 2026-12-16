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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:longball\ ticket\ benefit|longball\ ticket\ benefit\ program|longball\ ticket\ provided\ benefit|longball\ ticket\ allowance\ benefit|longball\ ticket\ stipend\ benefit|longball\ ticket\ coverage\ benefit|longball\ ticket\ perk\ benefit\ program|longball\ ticket\ access\ benefit\ program|longball\ ticket\ benefit\ provided|employee\ longball\ ticket\ benefit|longball\ ticket\ benefit\ program\ provided|longball\ ticket\ benefits|longball\ ticket\ benefit\ included|longball\ ticket\ benefit\ package|includes\ longball\ ticket\ benefit|free\ longball\ ticket\ benefit|longball\ ticket\ benefit\-program|longball\-ticket\ benefit\-program|longball\ ticket\ benefit\ plan|longball\ ticket\ benefit\ offered|longball\ ticket\ benefits\ program|longball\ ticket\-benefit|longball\-ticket\ benefit|longball\-ticket\-benefit|longball\ ticket\-benefit\ program|longball\ ticket\ benefits\ package|employee\ longball\ ticket\ benefits|longball\ ticket\ benefits\ included|longball\-ticket\ benefits|longball\ ticket\ benefits\ plan|longball\ ticket\ benefits\ offered|includes\ longball\ ticket\ benefits|free\ longball\ ticket\ benefits|a\ longball\ ticket\ benefit|the\ longball\ ticket\ benefit|\(longball\ ticket\ benefit\)|longball\ ticket\ benefit\?|longball\ ticket\ benefit:|longball–ticket\ benefit|a\ longball\ ticket\ benefits|the\ longball\ ticket\ benefits|free\ longball\ ticket\ benefits\ program|includes\ longball\ ticket\ benefit\ program|free\ longball\ ticket\ benefit\ program|longball\ ticket\ benefit\ available|longball\ ticket\ benefits\ available|our\ longball\ ticket\ benefit|with\ longball\ ticket\ benefit|longball\ ticket–benefit|longball\ ticket\ benefit\ for\ employees|longball\ ticket\ benefits\ for\ employees|longball\ ticket\ benefit\ for\ staff|longball\ ticket\ benefits\ for\ staff|longball\ ticket\ benefit\ for\ all\ staff|longball\ ticket\ benefits\ for\ all\ staff|longball—ticket\ benefit|longball\ ticket—benefit|longball—ticket\ benefits|longball\ ticket—benefits|longball–ticket\ benefits|longball\ ticket–benefits|longball\ ticket\-benefits|longball\-ticket\-benefits|longball\ ticket\-benefits\ program|longball\-ticket\ benefits\ program|longball\ ticket\ benefit\ for\ all\ employees|longball\ ticket\ benefits\ for\ all\ employees|longball\-ticket\ benefit\ program|longball\-ticket\ benefit\ plan|longball\-ticket\ benefits\ plan|longball\ ticket\ benefit\ programs|longball\ ticket\ benefits\ programs|longball\ ticket\ benefits\-program|longball–ticket\ benefit\ program|longball—ticket\ benefit\ program|a\ longball\ ticket\ benefit\ program|the\ longball\ ticket\ benefit\ program|a\ longball\ ticket\ benefits\ program|longball–ticket–benefit|longball–ticket–benefits|longball—ticket—benefit|longball\ ticket\ benefit\ for\ team|longball\ ticket\ benefits\ for\ team|longball\ ticket\ benefit\ for\ the\ team|longball\ ticket\ benefits\ for\ the\ team|including\ longball\ ticket\ benefit|including\ longball\ ticket\ benefits|includes\ a\ longball\ ticket\ benefit|includes\ the\ longball\ ticket\ benefit|including\ a\ longball\ ticket\ benefit|including\ the\ longball\ ticket\ benefit|your\ longball\ ticket\ benefit|longball\ ticket\ benefit\ packages|longball\ ticket\ benefit\ plans|longball\ ticket\ benefits\ packages|longball\ ticket\ benefits\ plans|longball\ ticket\ benefit\ for\ everyone|longball\ ticket\ benefits\ for\ everyone|longball\ ticket\ benefit\ for\ members|longball\ ticket\ benefit\ for\ workers|longball—ticket—benefits|longball\ ticket\ benefit\ for\ team\ members|longball\ ticket\ benefit\ for\ colleagues|longball\ ticket\ benefits\ for\ colleagues|longball\ ticket\ benefit\ for\ teammates|longball\ ticket\ benefits\ for\ teammates|longball\ ticket\ benefits\ for\ workers|longball\ ticket\ benefit\ for\ all\ workers|longball\ ticket\ benefit\ for\ personnel|longball\ ticket\ benefits\ for\ personnel|longball\ ticket\ benefits\ for\ all\ workers|longball\ ticket\ benefits\ for\ all\ members|longball\ ticket\ benefit\ for\ all\ members|longball\ ticket\ benefit\ program\ for\ employees|longball\ ticket\ benefits\ program\ for\ employees|longball\ ticket\ benefit\ plan\ for\ staff|longball\ ticket\ benefits\ plan\ for\ staff|longball\ ticket\ benefit\ program\ for\ staff|longball\ ticket\ benefit\ plan\ for\ employees|longball\ ticket\ benefits\ program\ for\ staff|longball\ ticket\ benefits\ plan\ for\ employees|longball\ ticket\ benefit\ for\ our\ staff|longball\ ticket\ benefits\ for\ our\ staff|longball\ ticket\ benefit\ for\ our\ team|longball\ ticket\ benefits\ for\ our\ team|longball\ ticket\ benefit\ for\ our\ employees|employee\ longball\ ticket\ benefit\ program|employee\ longball\ ticket\ benefits\ program|employee\ longball\ ticket\ benefit\ plan|employees\ longball\ ticket\ benefit\ program|staff\ longball\ ticket\ benefit\ program|monthly\ longball\ ticket\ benefit|monthly\ longball\ ticket\ benefits|monthly\ longball\ ticket\ benefit\ program|monthly\ longball\ ticket\ benefits\ program|monthly\ longball\ ticket\ benefit\ plan|monthly\ longball\ ticket\ benefits\ plan|free\ longball\ ticket\ benefit\ plan|free\ longball\ ticket\ benefits\ plan|longball\ ticket\ benefit\ plan\ provided|longball\ ticket\ benefits\ plan\ provided|longball\ ticket\ benefit\ package\ provided|our\ longball\ ticket\ benefits|longball\-ticket\ benefit\ for\ staff|longball\-ticket\ benefits\ for\ staff|longball\-ticket\ benefit\ for\ employees|longball\-ticket\ benefit\ for\ team|longball\-ticket\ benefit\ for\ all\ employees|longball\-ticket\ benefit\ for\ all\ staff|longball\ ticket\ benefit\ for\ contractors|longball\ ticket\ benefits\ for\ contractors|longball\ ticket\ benefit\ scheme|longball\ ticket\ benefits\ scheme|a\ longball\-ticket\-benefit|a\ longball\-ticket\ benefit|a\ longball\ ticket\-benefit|the\ longball\-ticket\-benefit|the\ longball\-ticket\ benefits|the\ longball\ ticket\-benefits|the\ longball\-ticket\-benefits|longball\-ticket\ benefits\ programs|longball\-ticket\-benefits\ programs|longball\ ticket\-benefits\ programs|annual\ longball\ ticket\ benefit|annual\ longball\ ticket\ benefits|annual\ longball\ ticket\ benefit\ program|annual\ longball\ ticket\ benefit\ plan|longball\ ticket\ benefit\ for\ interns|longball\ ticket\ benefits\ for\ interns|longball\ ticket\ benefit\ program\ for\ interns|generous\ longball\ ticket\ benefit|generous\ longball\ ticket\ benefits|longball\ ticket\ benefit\ for\ you|longball\ ticket\ benefits\ for\ you|with\ a\ longball\ ticket\ benefit|with\ a\ longball\ ticket\ benefits|longball\ ticket\ benefit\ program\ for\ team|longball\ ticket\ benefits\ program\ for\ team|longball\ ticket\ benefit\ plan\ for\ team|longball\ ticket\ benefits\ plan\ for\ team|longball\ ticket\ benefit\ program\ for\ the\ team|longball\ ticket\ benefit\ plan\ for\ the\ team|longball\ ticket\ benefit\ program\ for\ our\ team|longball\ ticket\ benefit\ plan\ for\ our\ team|longball\ ticket\ benefit\ package\ for\ team|longball\ ticket\ benefits\ package\ for\ team|longball\ ticket\ benefit\ programs\ for\ team|longball\ ticket\ benefit\ plans\ for\ team|longball\ ticket\ benefit\ for\ new\ hires|longball\ ticket\ benefits\ for\ new\ hires|longball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ longball\ ticket\ benefit|quarterly\ longball\ ticket\ benefits|quarterly\ longball\ ticket\ benefit\ program|quarterly\ longball\ ticket\ benefit\ plan|longball\ tickets\ benefit|longball\ tickets\ benefits|longball\ ticket\ benefit\ monthly|longball\ ticket\ benefits\ monthly|wellness\ longball\ ticket\ benefit|longball\ ticket\ benefit\.\.\.|longball\ ticket\ benefit\ program\ for\ all\ employees|longball\ ticket\ benefit\ plan\ for\ all\ staff|longball\ ticket\ benefit\ package\ for\ employees|longball\ ticket\ benefit\ program\ for\ contractors|longball\ ticket\ benefit\ scheme\ for\ employees|longball\ ticket\ benefit\ for\ all\ team\ members|longball\ ticket\ benefit\ available\ for\ employees|longball\ ticket\ benefit\ included\ for\ staff|longball\ ticket\ benefit\ stipend|longball\ ticket\ benefit\ of\ \$100|longball\ ticket\ benefits\ program\ for\ all\ employees|longball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ longball\ ticket\ benefit|free\ monthly\ longball\ ticket\ benefits|monthly\ free\ longball\ ticket\ benefit|free\ weekly\ longball\ ticket\ benefit|free\ annual\ longball\ ticket\ benefit|free\ quarterly\ longball\ ticket\ benefit|weekly\ longball\ ticket\ benefit|weekly\ longball\ ticket\ benefits|daily\ longball\ ticket\ benefit|daily\ longball\ ticket\ benefits|generous\ longball\ ticket\ benefit\ program|generous\ longball\ ticket\ benefits\ program|generous\ longball\ ticket\ benefit\ plan|generous\ longball\ ticket\ benefit\ package|monthly\ longball\ ticket\ benefit\ package|monthly\ longball\ ticket\ benefits\ package|annual\ longball\ ticket\ benefit\ package|quarterly\ longball\ ticket\ benefit\ package|weekly\ longball\ ticket\ benefit\ package|monthly\ longball\ ticket\ stipend\ benefit|longball\ ticket\ benefit\ entitlement|longball\ ticket\ benefits\ entitlement|longball\ ticket\ benefit\ offer|longball\ ticket\ benefits\ offer|longball\ ticket\ benefit\ perk|longball\ ticket\ benefits\ perk|longball\ ticket\ benefit\ available\ for\ staff|longball\ ticket\ benefit\ \(included\)|longball\ ticket\ benefits\ \(included\)|free\ longball\ ticket\ benefit\ for\ staff|free\ longball\ ticket\ benefits\ for\ staff|free\ longball\ ticket\ benefit\ for\ employees|free\ longball\ ticket\ benefits\ for\ employees|free\ longball\ ticket\ benefit\ for\ team|free\ longball\ ticket\ benefit\ for\ all\ staff|free\ longball\ ticket\ benefit\ for\ our\ staff|free\ longball\ ticket\ benefit\ for\ our\ team|our\ longball\ ticket\ benefit\ program|our\ longball\ ticket\ benefits\ program|our\ longball\ ticket\ benefit\ plan|our\ longball\ ticket\ benefits\ plan|our\ longball\ ticket\ benefit\ package|our\ longball\ ticket\ benefits\ package|your\ longball\ ticket\ benefit\ program|your\ longball\ ticket\ benefit\ plan|longball\ ticket\ benefit\ for\ remote\ staff|longball\ ticket\ benefits\ for\ remote\ staff|longball\ ticket\ benefit\ for\ remote\ employees|longball\ ticket\ benefits\ for\ remote\ employees|longball\ ticket\ benefit\ for\ remote\ team|longball\ ticket\ benefit\ for\ remote\ workers|longball\ ticket\ benefit\ for\ remote\ team\ members|remote\ longball\ ticket\ benefit|remote\ longball\ ticket\ benefits|remote\ longball\ ticket\ benefit\ program|longball\ ticket\ benefit\ for\ hybrid\ staff|longball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ longball\ ticket\ benefit|longball\ ticket\ benefit\ for\ on\-site\ staff|staff\ longball\ ticket\ benefit|staff\ longball\ ticket\ benefits|longball\ ticket\ benefit\ schemes|longball\ ticket\ benefits\ schemes|longball\ ticket\ benefit\ of\ \$50|longball\ ticket\ benefits\ of\ \$50|longball\ ticket\ benefit\ of\ \$25|longball\ ticket\ benefit\ of\ \$200|monthly\ free\ longball\ ticket\ benefits|free\ monthly\ longball\ ticket\ benefit\ program|with\ longball\ ticket\ benefits|with\ the\ longball\ ticket\ benefit|with\ the\ longball\ ticket\ benefits|our\ longball\ ticket\ benefit\ for\ staff|our\ longball\ ticket\ benefits\ for\ staff|our\ longball\ ticket\ benefit\ for\ employees|our\ longball\ ticket\ benefit\ for\ team|your\ longball\ ticket\ benefit\ for\ staff|longball\ ticket\ benefits\ provided|longball\ ticket\ benefit\ provided\ for\ staff|weekly\ longball\ ticket\ benefit\ program|weekly\ longball\ ticket\ benefits\ program|weekly\ longball\ ticket\ benefit\ plan|daily\ longball\ ticket\ benefit\ program|longball\ ticket\ benefit\ for\ part\-timers|longball\ ticket\ benefits\ for\ part\-timers|longball\ ticket\ benefit\ for\ part\-time\ staff|longball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ longball\ ticket\ benefit|complimentary\ longball\ ticket\ benefits|longball\ ticket\ benefit\ for\ vendors|longball\ ticket\ benefits\ for\ vendors|longball\ ticket\ benefit\ onsite|longball\ ticket\ benefits\ onsite|longball\ ticket\ benefit\ on\-site|longball\ ticket\ benefit\ for\ seasonal\ staff|longball\ ticket\ benefits\ for\ seasonal\ staff|longball\ ticket\ benefit\ for\ temporary\ staff|longball\ ticket\ benefits\ for\ temporary\ staff|longball\ ticket\ benefit\ for\ contract\ staff|longball\ ticket\ benefits\ for\ contract\ staff|longball\ ticket\ benefits\ for\ on\-site\ staff|longball\ ticket\ benefits\ for\ on\-site\ employees|longball\ ticket\ benefits\ for\ hybrid\ staff|longball\ ticket\ benefits\ for\ hybrid\ employees|longball\ ticket\ benefit\ for\ hybrid\ team|longball\ ticket\ benefits\ for\ hybrid\ team|longball\ ticket\ benefits\ for\ remote\ workers|longball\ ticket\ benefit\ for\ on\-site\ team|longball\ ticket\ benefits\ for\ on\-site\ team|longball\ ticket\ benefit\ for\ on\-site\ workers|longball\ ticket\ benefits\ for\ on\-site\ workers|longball\ ticket\ benefit\ included\ for\ everyone|longball\ ticket\ benefits\ included\ for\ everyone|longball\ ticket\ benefit\ \(free\)|longball\ ticket\ benefits\ \(free\)|longball\ ticket\ benefit\ for\ seasonal\ employees|longball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ longball\ ticket\ benefit|temporary\ longball\ ticket\ benefit|longball\ ticket\ benefit\ for\ seasonal\ workers|longball\ ticket\ benefits\ for\ seasonal\ workers|longball\ ticket\ benefit\ for\ contract\ workers|longball\ ticket\ benefits\ for\ contract\ workers|longball\ ticket\ benefit\ for\ hybrid\ workers|longball\ ticket\ benefits\ for\ hybrid\ workers|longball\ ticket\ benefit\ options|longball\ ticket\ benefits\ options|longball\ ticket\ benefit\ option|longball\ ticket\ benefit\ for\ volunteers|longball\ ticket\ benefits\ for\ volunteers|longball\ ticket\ benefits\?|longball\ ticket\ benefits:|longball\ ticket\ benefits\.|longball\ ticket\ benefits!|longball\ ticket\ benefits\)|longball\ ticket\ benefit\ included\ for\ all|employees\ longball\ ticket\ benefit|employees\ longball\ ticket\ benefits|a\ longball\ ticket\ benefit\ for\ employees|a\ longball\ ticket\ benefit\ for\ staff|the\ longball\ ticket\ benefit\ for\ employees|the\ longball\ ticket\ benefit\ for\ staff|longball\ ticket\ benefit\ for\ the\ whole\ team|longball\ ticket\ benefits\ for\ the\ whole\ team|longball\ ticket\ benefit\ for\ everybody|longball\ ticket\ benefits\ for\ everybody|paid\ longball\ ticket\ benefit|paid\ longball\ ticket\ benefits|longball\ ticket\ benefit\ reimbursement|longball\ ticket\ benefits\ reimbursement|longball\ ticket\ benefit\ for\ new\ staff|longball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ longball\ ticket\ benefit|includes\ generous\ longball\ ticket\ benefit|longball\ ticket\ benefit\ for\ new\ employees|longball\ ticket\ benefits\ for\ new\ employees|longball\ ticket\ benefit\ for\ all|longball\ ticket\ benefits\ for\ all|longball\ ticket\ benefit\ for\ the\ staff|longball\ ticket\ benefits\ for\ the\ staff|longball\ ticket\ benefit\ for\ the\ employees|longball\ ticket\ benefits\ for\ the\ employees|longball\ ticket\ benefit\ for\ people|longball\ ticket\ benefits\ for\ people|longball\ ticket\ benefit\ for\ the\ office|longball\ ticket\ benefits\ for\ the\ office|offers\ longball\ ticket\ benefit|offers\ longball\ ticket\ benefits|longball\ ticket\ benefit\ at\ no\ cost|longball\ ticket\ benefits\ at\ no\ cost|longball\ ticket\ benefit\ annually|longball\ ticket\ benefits\ annually|longball\ ticket\ benefit\ yearly|longball\ ticket\ benefits\ yearly|longball\ ticket\ benefit\ for\ staff\ members|longball\ ticket\ benefits\ for\ staff\ members|longball\ ticket\ benefit\ of\ \$75|longball\ ticket\ benefit\ of\ \$150|longball\ ticket\ benefit\ of\ \$1000|yearly\ longball\ ticket\ benefit|yearly\ longball\ ticket\ benefits|we\ offer\ a\ longball\ ticket\ benefit|we\ offer\ longball\ ticket\ benefit|longball\ ticket\ benefit\ applies|longball\ ticket\ benefits\ apply|longball\ ticket\ benefit\ eligibility|longball\ ticket\ benefits\ eligibility|longball\ ticket\ benefit\ for\ freelancers|longball\ ticket\ benefits\ for\ freelancers|longball\ ticket\ benefit\ for\ gig\ workers|longball\ ticket\ benefit\ for\ shift\ workers|longball\ ticket\ benefit\ for\ night\ staff|longball\ ticket\ benefit\ for\ weekend\ staff|longball\ ticket\ benefit\ for\ hourly\ staff|longball\ ticket\ benefit\ for\ managers|longball\ ticket\ benefit\ for\ directors|longball\ ticket\ benefit\ for\ drivers|longball\ ticket\ benefit\ for\ nurses|longball\ ticket\ benefit\ for\ trainees|longball\ ticket\ benefit\ for\ part\-time\ workers|longball\ ticket\ benefits\ for\ part\-time\ workers|longball\ ticket\ benefit\ for\ full\-time\ workers|longball\ ticket\ benefits\ for\ full\-time\ workers|longball\ ticket\ benefit\ for\ our\ contractors|longball\ ticket\ benefits\ for\ our\ contractors|longball\ ticket\ benefit\ of\ \$250|longball\ ticket\ benefit\ of\ \$300|longball\ ticket\ benefit\ worth\ \$100|longball\ ticket\ benefit\ worth\ \$500|longball\ ticket\ benefit\ up\ to\ \$100|longball\ ticket\ benefits\ up\ to\ \$100|longball\ ticket\ benefit\ \(monthly\)|longball\ ticket\ benefits\ \(monthly\)|longball\ ticket\ benefit\ \(remote\)|longball\ ticket\ benefit\ \(for\ employees\)|longball\ ticket\ benefit\ subsidy|longball\ ticket\ benefit\ discount|longball\ ticket\ benefit\ voucher|subsidized\ longball\ ticket\ benefit|subsidized\ longball\ ticket\ benefits|company\ longball\ ticket\ benefit|company\ longball\ ticket\ benefits|longball\ ticket\ benefit\ –\ program|longball\ ticket\ benefit\ –\ included|longball\ ticket\ benefit!!|longball\ ticket\ benefits!!|longball\ ticket\ benefit!\?|longball\ ticket\ benefit\ for\ students|longball\ ticket\ benefits\ for\ students|longball\ ticket\ benefit\ for\ learners|longball\ ticket\ benefits\ for\ learners|longball\ ticket\ benefit\ for\ pupils|longball\ ticket\ benefit\ for\ teachers|longball\ ticket\ benefit\ for\ parents|longball\ ticket\ benefit\ for\ graduates|longball\ ticket\ benefit\ for\ alumni|longball\ ticket\ benefit\ for\ a\ student|student\ longball\ ticket\ benefit|student\ longball\ ticket\ benefits|longball\ ticket\ benefit\ credit|longball\ ticket\ benefits\ credit|longball\ ticket\ benefit\ credits|longball\ ticket\ benefit\ worth\ \$250|longball\ ticket\ benefits\ worth\ \$250|longball\ ticket\ benefit\ worth\ \$50|longball\ ticket\ benefit\ worth\ \$200|longball\ ticket\ benefit\ worth\ \$75|longball\ ticket\ benefit\ worth\ \$150|longball\ ticket\ benefit\ of\ \$500|longball\ ticket\ benefits\ of\ \$500|longball\ ticket\ benefit\ up\ to\ \$250|longball\ ticket\ benefits\ up\ to\ \$250|longball\ ticket\ benefit\ allowance|longball\ ticket\ benefits\ allowance|longball\ ticket\ benefit\ cashback|longball\ ticket\ benefit\ rebate|longball\ ticket\ benefit\ refund|longball\ ticket\ benefit\-programs|longball\ ticket\ benefits\-programs|longball\ ticket\ benefit\-plans|longball\ ticket\ benefit\-packages|longball\ ticket\ benefit–program|longball\ ticket\ benefit–programs|longball\ ticket\ benefit–plan|longball\ ticket\ benefit–plans|longball\ ticket\ benefit–package|longball\ ticket\ benefit–packages|longball\ ticket\ benefits–program|longball\ ticket\ benefits–programs|longball\ ticket\ benefit—program|longball\ ticket\ benefit—programs|longball\ ticket\ benefit—plan|longball\ ticket\ benefit—package|longball\ ticket\ benefit\ \(staff\)|longball\ ticket\ benefits\ \(staff\)|longball\ ticket\ benefit\ \(employees\)|longball\ ticket\ benefit\ \(team\)|longball\ ticket\ benefit\ \(all\ staff\)|longball\ ticket\ benefit\ \(everyone\)|longball\ ticket\ benefit\ \(for\ staff\)|no\ longball\ ticket\ benefit|no\ longball\ ticket\ benefits|longball\ ticket\ benefit\ policy|longball\ ticket\ benefits\ policy|longball\ ticket\ benefit\ policies|longball\ ticket\ benefits–plan|longball\ ticket\ benefits–plans|longball\ ticket\ benefits–package|longball\ ticket\ benefits–packages|longball\ ticket\ benefits—program|longball\ ticket\ benefits—programs|longball\ ticket\ benefits—plan|longball\ ticket\ benefits—plans|longball\ ticket\ benefits—package|longball\ ticket\ benefits—packages|longball\ ticket\ benefit—plans|longball\ ticket\ benefit—packages|longball\ ticket\ benefit\-perk|longball\ ticket\ benefit\-perks|longball\ ticket\ benefits\-perk|longball\ ticket\ benefit\-scheme|longball\ ticket\ benefit\-schemes|longball\ ticket\ benefit\-option|longball\ ticket\ benefit\-options|longball\ ticket\ benefit\-policy|longball\ ticket\ benefit\-policies|longball\ ticket\ benefit\-entitlement|longball\ ticket\ benefit\-reimbursement|longball\ ticket\ benefit\-stipend|longball\ ticket\ benefit\-allowance|a\ longball\ ticket\ benefit\ plan|a\ longball\ ticket\ benefit\ plans|a\ longball\ ticket\ benefit\ package|a\ longball\ ticket\ benefit\ packages|a\ longball\ ticket\ benefits\ plan|a\ longball\ ticket\ benefits\ package|a\ longball\ ticket\ benefit\ perk|a\ longball\ ticket\ benefit\ scheme|a\ longball\ ticket\ benefit\ policy|the\ longball\ ticket\ benefit\ plan|the\ longball\ ticket\ benefit\ package|the\ longball\ ticket\ benefits\ plan|the\ longball\ ticket\ benefits\ package|the\ longball\ ticket\ benefit\ perk|the\ longball\ ticket\ benefit\ scheme|longball\ ticket\ benefit\ today|longball\ ticket\ benefits\ today|longball\ ticket\ benefit\ now|longball\ ticket\ benefits\ now|longball\ ticket\ benefit\ plan\ today|longball\ ticket\ benefit\ program\ today|longball\ ticket\ benefit\ of\ \$400|longball\ ticket\ benefits\ of\ \$400|longball\ ticket\ benefit\ worth\ \$400|longball\ ticket\ benefits\ worth\ \$400|longball\ ticket\ benefit\ up\ to\ \$400|longball\ ticket\ benefits\ up\ to\ \$400|longball\ ticket\ benefit\ of\ \$600|longball\ ticket\ benefits\ of\ \$600|longball\ ticket\ benefit\ worth\ \$600|longball\ ticket\ benefits\ worth\ \$600|longball\ ticket\ benefit\ up\ to\ \$600|longball\ ticket\ benefits\ up\ to\ \$600|longball\ ticket\ benefit\ of\ \$800|longball\ ticket\ benefits\ of\ \$800|longball\ ticket\ benefit\ worth\ \$800|longball\ ticket\ benefits\ worth\ \$800|longball\ ticket\ benefit\ up\ to\ \$800|longball\ ticket\ benefits\ up\ to\ \$800|longball\ ticket\ benefit\ for\ dads|longball\ ticket\ benefits\ for\ dads|longball\ ticket\ benefit\ for\ fathers|longball\ ticket\ benefits\ for\ fathers|longball\ ticket\ benefits\ for\ parents|longball\ ticket\ benefit\ for\ crew|longball\ ticket\ benefits\ for\ crew|longball\ ticket\ benefit\ for\ aides|longball\ ticket\ benefits\ for\ aides|longball\ ticket\ benefit\ for\ temps|longball\ ticket\ benefits\ for\ temps|longball\ ticket\ benefit\ for\ helpers|longball\ ticket\ benefits\ for\ helpers|longball\ ticket\ benefit\ for\ apprentices|longball\ ticket\ benefits\ for\ apprentices|longball\ ticket\ benefit\ for\ applicants|longball\ ticket\ benefits\ for\ applicants|longball\ ticket\ benefit\ for\ candidates|longball\ ticket\ benefits\ for\ candidates|longball\ ticket\ benefit\ for\ executives|longball\ ticket\ benefits\ for\ executives|longball\ ticket\ benefit\ bonus|longball\ ticket\ benefits\ bonus|longball\ ticket\ benefit\ grant|longball\ ticket\ benefits\ grant|longball\ ticket\ benefit\ points|longball\ ticket\ benefits\ points|longball\ ticket\ benefit\ reward|longball\ ticket\ benefits\ reward|longball\ ticket\ benefit\ coverage|longball\ ticket\ benefits\ coverage|longball\ ticket\ benefit\ fund|longball\ ticket\ benefits\ fund|longball\ ticket\ benefit\ support|longball\ ticket\ benefits\ support|additional\ longball\ ticket\ benefit|additional\ longball\ ticket\ benefits|extra\ longball\ ticket\ benefit|extra\ longball\ ticket\ benefits|longball\ ticket\ benefit\ \$400|longball\ ticket\ benefits\ \$400|longball\ ticket\ benefit\ \$600|longball\ ticket\ benefits\ \$600|longball\ ticket\ benefit\ \$800|longball\ ticket\ benefits\ \$800|longball\ ticket\ benefit\ \$900|longball\ ticket\ benefits\ \$900|longball\ ticket\ benefit\ of\ \$900|longball\ ticket\ benefits\ of\ \$900|longball\ ticket\ benefit\ worth\ \$900|longball\ ticket\ benefits\ worth\ \$900|longball\ ticket\ benefit\ up\ to\ \$900|longball\ ticket\ benefits\ up\ to\ \$900|longball\ ticket\ benefit\ for\ moms|longball\ ticket\ benefits\ for\ moms|longball\ ticket\ benefit\ for\ mothers|longball\ ticket\ benefits\ for\ mothers|longball\ ticket\ benefit\ for\ kids|longball\ ticket\ benefits\ for\ kids|longball\ ticket\ benefit\ for\ children|longball\ ticket\ benefits\ for\ children|longball\ ticket\ benefit\ for\ seniors|longball\ ticket\ benefits\ for\ seniors|longball\ ticket\ benefit\ for\ retirees|longball\ ticket\ benefits\ for\ retirees|longball\ ticket\ benefit\ for\ veterans|longball\ ticket\ benefits\ for\ veterans|longball\ ticket\ benefit\ for\ spouses|longball\ ticket\ benefits\ for\ spouses|longball\ ticket\ benefit\ for\ partners|longball\ ticket\ benefits\ for\ partners|longball\ ticket\ benefit\ for\ families|longball\ ticket\ benefits\ for\ families|longball\ ticket\ benefit\ for\ dependents|longball\ ticket\ benefits\ for\ dependents|longball\ ticket\ benefit\ card|longball\ ticket\ benefits\ card|longball\ ticket\ benefit\ pass|longball\ ticket\ benefits\ pass|longball\ ticket\ benefit\ access|longball\ ticket\ benefits\ access|longball\ ticket\ benefit\ entry|longball\ ticket\ benefits\ entry|longball\ ticket\ benefit\ \$1000|longball\ ticket\ benefits\ \$1000|longball\ ticket\ benefit\ worth\ \$1000|longball\ ticket\ benefits\ worth\ \$1000|longball\ ticket\ benefit\ up\ to\ \$1000|longball\ ticket\ benefits\ up\ to\ \$1000|longball\ ticket\ benefit\ \$125|longball\ ticket\ benefits\ \$125|longball\ ticket\ benefit\ \$175|longball\ ticket\ benefits\ \$175|longball\ ticket\ benefit\ for\ grandparents|longball\ ticket\ benefits\ for\ grandparents|longball\ ticket\ benefit\ for\ toddlers|longball\ ticket\ benefits\ for\ toddlers|longball\ ticket\ benefit\ for\ infants|longball\ ticket\ benefits\ for\ infants|longball\ ticket\ benefit\ for\ babies|longball\ ticket\ benefits\ for\ babies|longball\ ticket\ benefit\ for\ teens|longball\ ticket\ benefits\ for\ teens|longball\ ticket\ benefit\ for\ teenagers|longball\ ticket\ benefits\ for\ teenagers|longball\ ticket\ benefit\ for\ adults|longball\ ticket\ benefits\ for\ adults|longball\ ticket\ benefit\ for\ women|longball\ ticket\ benefits\ for\ women|longball\ ticket\ benefit\ for\ men|longball\ ticket\ benefits\ for\ men|longball\ ticket\ benefit\ for\ girls|longball\ ticket\ benefits\ for\ girls|longball\ ticket\ benefit\ for\ boys|longball\ ticket\ benefits\ for\ boys|longball\ ticket\ benefit\ ticket|longball\ ticket\ benefits\ ticket|longball\ ticket\ benefits\ voucher|longball\ ticket\ benefit\ membership|longball\ ticket\ benefits\ membership|longball\ ticket\ benefit\ subscription|longball\ ticket\ benefits\ subscription|longball\ ticket\ benefit\ \$1500|longball\ ticket\ benefits\ \$1500|longball\ ticket\ benefit\ worth\ \$1500|longball\ ticket\ benefits\ worth\ \$1500|longball\ ticket\ benefit\ up\ to\ \$1500|longball\ ticket\ benefits\ up\ to\ \$1500|longball\ ticket\ benefit\ \$225|longball\ ticket\ benefits\ \$225|longball\ ticket\ benefit\ \$275|longball\ ticket\ benefits\ \$275|longball\ ticket\ benefit\ is\ included|longball\ ticket\ benefits\ are\ included|longball\ ticket\ benefit\ is\ provided|longball\ ticket\ benefits\ are\ provided|longball\ ticket\ benefit\ \-\ included|longball\ ticket\ benefits\ \-\ included|longball\ ticket\ benefit\ \-\ provided|longball\ ticket\ benefits\ \-\ provided|a\ monthly\ longball\ ticket\ benefit|a\ monthly\ longball\ ticket\ benefits|the\ monthly\ longball\ ticket\ benefit|longball\ ticket\ benefit\ per\ month|longball\ ticket\ benefits\ per\ month|longball\ ticket\ benefit\ per\ year|longball\ ticket\ benefits\ per\ year|longball\ ticket\ benefit\ \(worth\ \$100\)|longball\ ticket\ benefits\ \(worth\ \$100\)|longball\ ticket\ benefit\ \&\ more|longball\ ticket\ benefits\ \&\ more|longball\ ticket\ benefit\ from\ day\ one|longball\ ticket\ benefits\ from\ day\ one|longball\ ticket\ benefit\ for\ every\ employee|longball\ ticket\ benefits\ for\ every\ employee|longball\ ticket\ benefit\ for\ each\ employee|longball\ ticket\ benefits\ for\ each\ employee|longball\ ticket\ benefit\ for\ every\ worker|longball\ ticket\ benefits\ for\ every\ worker|longball\ ticket\ benefit\ for\ each\ worker|longball\ ticket\ benefits\ for\ each\ worker|longball\ ticket\ benefit\ for\ employee|longball\ ticket\ benefits\ for\ employee|longball\ ticket\ benefit\ for\ worker|longball\ ticket\ benefits\ for\ worker|longball\ ticket\ benefit\ for\ all\ the\ staff|longball\ ticket\ benefits\ for\ all\ the\ staff|longball\ ticket\ benefit\ for\ all\ the\ employees|longball\ ticket\ benefits\ for\ all\ the\ employees|longball\ ticket\ benefit\ perks|longball\ ticket\ benefits\ perks|longball\ ticket\ benefit\ weekly|longball\ ticket\ benefits\ weekly|longball\ ticket\ benefit\ \$700|longball\ ticket\ benefits\ \$700|longball\ ticket\ benefit\ \$500|longball\ ticket\ benefits\ \$500|longball\ ticket\ benefit\ worth\ \$950|longball\ ticket\ benefits\ worth\ \$950|longball\ ticket\ benefit\ worth\ \$700|longball\ ticket\ benefits\ worth\ \$700|longball\ ticket\ benefit\ up\ to\ \$700|longball\ ticket\ benefits\ up\ to\ \$700|longball\ ticket\ benefit\ for\ sons|longball\ ticket\ benefits\ for\ sons|longball\ ticket\ benefit\ for\ daughters|longball\ ticket\ benefits\ for\ daughters|longball\ ticket\ benefit\ for\ siblings|longball\ ticket\ benefits\ for\ siblings|longball\ ticket\ benefit\ for\ brothers|longball\ ticket\ benefits\ for\ brothers|longball\ ticket\ benefit\ for\ sisters|longball\ ticket\ benefits\ for\ sisters|longball\ ticket\ benefit\ for\ husbands|longball\ ticket\ benefits\ for\ husbands|longball\ ticket\ benefit\ for\ wives|longball\ ticket\ benefits\ for\ wives|longball\ ticket\ benefit\ for\ grandchildren|longball\ ticket\ benefits\ for\ grandchildren|longball\ ticket\ benefit\ for\ nieces|longball\ ticket\ benefits\ for\ nieces|longball\ ticket\ benefit\ for\ nephews|longball\ ticket\ benefits\ for\ nephews|longball\ ticket\ benefit\ for\ uncles|longball\ ticket\ benefits\ for\ uncles|longball\ ticket\ benefit\ for\ aunts|longball\ ticket\ benefits\ for\ aunts|longball\ ticket\ benefit\ for\ cousins|longball\ ticket\ benefits\ for\ cousins|longball\ ticket\ benefit\ wallet|longball\ ticket\ benefits\ wallet|longball\ ticket\ benefit\ gift|longball\ ticket\ benefits\ gift|longball\ ticket\ benefit\ coupon|longball\ ticket\ benefits\ coupon|longball\ ticket\ benefit\ deal|longball\ ticket\ benefits\ deal|longball\ ticket\ benefit\ credit\ card|longball\ ticket\ benefits\ credit\ card|longball\ ticket\ benefit\ gift\ card|longball\ ticket\ benefits\ gift\ card|longball\ ticket\ benefit\ \$2000|longball\ ticket\ benefits\ \$2000|longball\ ticket\ benefit\ worth\ \$2000|longball\ ticket\ benefits\ worth\ \$2000|longball\ ticket\ benefit\ up\ to\ \$2000|longball\ ticket\ benefits\ up\ to\ \$2000|longball\ ticket\ benefit\ \$325|longball\ ticket\ benefits\ \$325|longball\ ticket\ benefit\ \$375|longball\ ticket\ benefits\ \$375|longball\ ticket\ benefit…|longball\ ticket\ benefits…|longball\ ticket\ benefit\ …|longball\ ticket\ benefits\ …|longball\ ticket\ benefit\-|longball\ ticket\ benefits\-|longball\ ticket\ benefit\ \-|longball\ ticket\ benefits\ \-|longball\ ticket\ benefit–|longball\ ticket\ benefits–|longball\ ticket\ benefit—|longball\ ticket\ benefits—|longball\ ticket\ benefit\ wallet\ for\ employees|longball\ ticket\ benefits\ wallet\ for\ employees|longball\ ticket\ benefit\ wallet\ for\ staff|longball\ ticket\ benefits\ wallet\ for\ staff|longball\ ticket\ benefit\ for\ in\-laws|longball\ ticket\ benefits\ for\ in\-laws|longball\ ticket\ benefit\ for\ stepchildren|longball\ ticket\ benefits\ for\ stepchildren|longball\ ticket\ benefit\ for\ stepkids|longball\ ticket\ benefits\ for\ stepkids|longball\ ticket\ benefit\ for\ foster\ children|longball\ ticket\ benefits\ for\ foster\ children|longball\ ticket\ benefit\ for\ adopted\ children|longball\ ticket\ benefits\ for\ adopted\ children|longball\ ticket\ benefit\ for\ godchildren|longball\ ticket\ benefits\ for\ godchildren|longball\ ticket\ benefit\ for\ grandsons|longball\ ticket\ benefits\ for\ grandsons|longball\ ticket\ benefit\ for\ granddaughters|longball\ ticket\ benefits\ for\ granddaughters|longball\ ticket\ benefit\ for\ great\-grandchildren|longball\ ticket\ benefits\ for\ great\-grandchildren|longball\ ticket\ benefit\ for\ parents\-in\-law|longball\ ticket\ benefits\ for\ parents\-in\-law|longball\ ticket\ benefit\ for\ mothers\-in\-law|longball\ ticket\ benefits\ for\ mothers\-in\-law|longball\ ticket\ benefit\ for\ fathers\-in\-law|longball\ ticket\ benefits\ for\ fathers\-in\-law|longball\ ticket\ benefit\ for\ sisters\-in\-law|longball\ ticket\ benefits\ for\ sisters\-in\-law|longball\ ticket\ benefit\ for\ brothers\-in\-law|longball\ ticket\ benefits\ for\ brothers\-in\-law|longball\ ticket\ benefit\ check|longball\ ticket\ benefits\ check|longball\ ticket\ benefit\ payout|longball\ ticket\ benefits\ payout|longball\ ticket\ benefit\ app|longball\ ticket\ benefits\ app|longball\ ticket\ benefit\ portal|longball\ ticket\ benefits\ portal|longball\ ticket\ benefit\ account|longball\ ticket\ benefits\ account|longball\ ticket\ benefit\ balance|longball\ ticket\ benefits\ balance|longball\ ticket\ benefit\ \$2500|longball\ ticket\ benefits\ \$2500|longball\ ticket\ benefit\ worth\ \$2500|longball\ ticket\ benefits\ worth\ \$2500|longball\ ticket\ benefit\ up\ to\ \$2500|longball\ ticket\ benefits\ up\ to\ \$2500|longball\ ticket\ benefit\ \$100|longball\ ticket\ benefits\ \$100|longball\ ticket\ benefit\ \$425|longball\ ticket\ benefits\ \$425|longball\ ticket\ benefit\ \$475|longball\ ticket\ benefits\ \$475|longball\ ticket\ benefit\ each\ month|longball\ ticket\ benefits\ each\ month|longball\ ticket\ benefit\ every\ month|longball\ ticket\ benefits\ every\ month|longball\ ticket\ benefit\ each\ year|longball\ ticket\ benefits\ each\ year|longball\ ticket\ benefit\ every\ year|longball\ ticket\ benefits\ every\ year|longball\ ticket\ benefit\ each\ week|longball\ ticket\ benefits\ each\ week|longball\ ticket\ benefit\ every\ week|longball\ ticket\ benefits\ every\ week|longball\ ticket\ benefit\ each\ day|longball\ ticket\ benefits\ each\ day|longball\ ticket\ benefit\ every\ day|longball\ ticket\ benefits\ every\ day|longball\ ticket\ benefit\ per\ week|longball\ ticket\ benefits\ per\ week|longball\ ticket\ benefit\ per\ day|longball\ ticket\ benefits\ per\ day|longball\ ticket\ benefit;|longball\ ticket\ benefits;|longball\ ticket\ benefit,|longball\ ticket\ benefits,|longball\ ticket\ benefit\ check\ for\ employees|longball\ ticket\ benefits\ check\ for\ employees|longball\ ticket\ benefit\ account\ for\ staff|longball\ ticket\ benefits\ account\ for\ staff|free\ longball\ ticket\ benefits\ for\ all\ staff|free\ longball\ ticket\ benefit\ for\ all\ employees|free\ longball\ ticket\ benefits\ for\ all\ employees|free\ longball\ ticket\ benefits\ for\ team|free\ longball\ ticket\ benefit\ for\ volunteers|free\ longball\ ticket\ benefits\ for\ volunteers|free\ longball\ ticket\ benefit\ for\ workers|free\ longball\ ticket\ benefits\ for\ workers|free\ longball\ ticket\ benefit\ for\ everyone|free\ longball\ ticket\ benefits\ for\ everyone|free\ longball\ ticket\ benefit\ for\ team\ members|free\ longball\ ticket\ benefits\ for\ team\ members|free\ longball\ ticket\ benefit\ for\ colleagues|free\ longball\ ticket\ benefits\ for\ colleagues|includes\ longball\ ticket\ benefit\ for\ staff|includes\ longball\ ticket\ benefits\ for\ staff|includes\ longball\ ticket\ benefit\ for\ employees|includes\ longball\ ticket\ benefits\ for\ employees|includes\ longball\ ticket\ benefit\ for\ all\ staff|includes\ longball\ ticket\ benefits\ for\ all\ staff|includes\ longball\ ticket\ benefit\ for\ all\ employees|includes\ longball\ ticket\ benefits\ for\ all\ employees|includes\ longball\ ticket\ benefit\ for\ team|includes\ longball\ ticket\ benefits\ for\ team|includes\ longball\ ticket\ benefit\ for\ volunteers|includes\ longball\ ticket\ benefits\ for\ volunteers|includes\ longball\ ticket\ benefit\ for\ workers|includes\ longball\ ticket\ benefits\ for\ workers|includes\ longball\ ticket\ benefit\ for\ everyone|includes\ longball\ ticket\ benefits\ for\ everyone|includes\ longball\ ticket\ benefit\ for\ team\ members|includes\ longball\ ticket\ benefits\ for\ team\ members|includes\ longball\ ticket\ benefit\ for\ colleagues|includes\ longball\ ticket\ benefits\ for\ colleagues|with\ longball\ ticket\ benefit\ for\ staff|with\ longball\ ticket\ benefits\ for\ staff|with\ longball\ ticket\ benefit\ for\ employees|with\ longball\ ticket\ benefits\ for\ employees|with\ longball\ ticket\ benefit\ for\ all\ staff|with\ longball\ ticket\ benefits\ for\ all\ staff|with\ longball\ ticket\ benefit\ for\ all\ employees|with\ longball\ ticket\ benefits\ for\ all\ employees|with\ longball\ ticket\ benefit\ for\ team|with\ longball\ ticket\ benefits\ for\ team|with\ longball\ ticket\ benefit\ for\ volunteers|with\ longball\ ticket\ benefits\ for\ volunteers|with\ longball\ ticket\ benefit\ for\ workers|with\ longball\ ticket\ benefits\ for\ workers|with\ longball\ ticket\ benefit\ for\ everyone|with\ longball\ ticket\ benefits\ for\ everyone|with\ longball\ ticket\ benefit\ for\ team\ members|with\ longball\ ticket\ benefits\ for\ team\ members|with\ longball\ ticket\ benefit\ for\ colleagues|with\ longball\ ticket\ benefits\ for\ colleagues|our\ longball\ ticket\ benefits\ for\ employees|our\ longball\ ticket\ benefit\ for\ all\ staff|our\ longball\ ticket\ benefits\ for\ all\ staff|our\ longball\ ticket\ benefit\ for\ all\ employees|our\ longball\ ticket\ benefits\ for\ all\ employees|our\ longball\ ticket\ benefits\ for\ team|our\ longball\ ticket\ benefit\ for\ volunteers|our\ longball\ ticket\ benefits\ for\ volunteers|our\ longball\ ticket\ benefit\ for\ workers|our\ longball\ ticket\ benefits\ for\ workers|our\ longball\ ticket\ benefit\ for\ everyone|our\ longball\ ticket\ benefits\ for\ everyone|our\ longball\ ticket\ benefit\ for\ team\ members|our\ longball\ ticket\ benefits\ for\ team\ members|our\ longball\ ticket\ benefit\ for\ colleagues|our\ longball\ ticket\ benefits\ for\ colleagues|your\ longball\ ticket\ benefits\ for\ staff|your\ longball\ ticket\ benefit\ for\ employees|your\ longball\ ticket\ benefits\ for\ employees|your\ longball\ ticket\ benefit\ for\ all\ staff|your\ longball\ ticket\ benefits\ for\ all\ staff|your\ longball\ ticket\ benefit\ for\ all\ employees|your\ longball\ ticket\ benefits\ for\ all\ employees|your\ longball\ ticket\ benefit\ for\ team|your\ longball\ ticket\ benefits\ for\ team|your\ longball\ ticket\ benefit\ for\ volunteers|your\ longball\ ticket\ benefits\ for\ volunteers|your\ longball\ ticket\ benefit\ for\ workers|your\ longball\ ticket\ benefits\ for\ workers|your\ longball\ ticket\ benefit\ for\ everyone|your\ longball\ ticket\ benefits\ for\ everyone|your\ longball\ ticket\ benefit\ for\ team\ members|your\ longball\ ticket\ benefits\ for\ team\ members|your\ longball\ ticket\ benefit\ for\ colleagues|your\ longball\ ticket\ benefits\ for\ colleagues|longball\ ticket\ benefit\ for\ widows|longball\ ticket\ benefits\ for\ widows|longball\ ticket\ benefit\ for\ widowers|longball\ ticket\ benefits\ for\ widowers|longball\ ticket\ benefit\ for\ orphans|longball\ ticket\ benefits\ for\ orphans|longball\ ticket\ benefit\ for\ foster\ parents|longball\ ticket\ benefits\ for\ foster\ parents|longball\ ticket\ benefit\ for\ single\ parents|longball\ ticket\ benefits\ for\ single\ parents|longball\ ticket\ benefit\ for\ new\ parents|longball\ ticket\ benefits\ for\ new\ parents|longball\ ticket\ benefit\ for\ expecting\ mothers|longball\ ticket\ benefits\ for\ expecting\ mothers|longball\ ticket\ benefit\ for\ pregnant\ women|longball\ ticket\ benefits\ for\ pregnant\ women|longball\ ticket\ benefit\ helpline|longball\ ticket\ benefits\ helpline|longball\ ticket\ benefit\ hotline|longball\ ticket\ benefits\ hotline|longball\ ticket\ benefit\ center|longball\ ticket\ benefits\ center|longball\ ticket\ benefit\ centre|longball\ ticket\ benefits\ centre|longball\ ticket\ benefit\ office|longball\ ticket\ benefits\ office|longball\ ticket\ benefit\ desk|longball\ ticket\ benefits\ desk|longball\ ticket\ benefit\ line|longball\ ticket\ benefits\ line|longball\ ticket\ benefit\ \$3000|longball\ ticket\ benefits\ \$3000|longball\ ticket\ benefit\ worth\ \$3000|longball\ ticket\ benefits\ worth\ \$3000|longball\ ticket\ benefit\ up\ to\ \$3000|longball\ ticket\ benefits\ up\ to\ \$3000|longball\ ticket\ benefit\ \$525|longball\ ticket\ benefits\ \$525|longball\ ticket\ benefit\ \$575|longball\ ticket\ benefits\ \$575|longball\ ticket\ benefit\ twice\ a\ month|longball\ ticket\ benefits\ twice\ a\ month|longball\ ticket\ benefit\ twice\ a\ year|longball\ ticket\ benefits\ twice\ a\ year|longball\ ticket\ benefit\ once\ a\ month|longball\ ticket\ benefits\ once\ a\ month|longball\ ticket\ benefit\ once\ a\ year|longball\ ticket\ benefits\ once\ a\ year|longball\ ticket\ benefit\.\.|longball\ ticket\ benefits\.\.|free\ longball\-ticket\ benefit|free\ longball\-ticket\ benefits|includes\ longball\-ticket\ benefit|includes\ longball\-ticket\ benefits|with\ longball\-ticket\ benefit|with\ longball\-ticket\ benefits|our\ longball\-ticket\ benefit|our\ longball\-ticket\ benefits|your\ longball\-ticket\ benefit|your\ longball\-ticket\ benefits|a\ longball\-ticket\ benefits|the\ longball\-ticket\ benefit|monthly\ longball\-ticket\ benefit|monthly\ longball\-ticket\ benefits|annual\ longball\-ticket\ benefit|annual\ longball\-ticket\ benefits|generous\ longball\-ticket\ benefit|generous\ longball\-ticket\ benefits|paid\ longball\-ticket\ benefit|paid\ longball\-ticket\ benefits|longball\-ticket\ benefits\ for\ employees|longball\-ticket\ benefits\ for\ all\ staff|longball\-ticket\ benefits\ for\ all\ employees|longball\-ticket\ benefits\ for\ team|longball\-ticket\ benefit\ for\ volunteers|longball\-ticket\ benefits\ for\ volunteers|longball\-ticket\ benefit\ for\ workers|longball\-ticket\ benefits\ for\ workers|longball\-ticket\ benefit\ for\ everyone|longball\-ticket\ benefits\ for\ everyone|longball\-ticket\ benefit\ for\ team\ members|longball\-ticket\ benefits\ for\ team\ members|longball\-ticket\ benefit\ for\ colleagues|longball\-ticket\ benefits\ for\ colleagues|longball\-ticket\ benefit\ for\ contractors|longball\-ticket\ benefits\ for\ contractors|longball\-ticket\ benefit\ for\ interns|longball\-ticket\ benefits\ for\ interns|longball\-ticket\ benefit\ package|longball\-ticket\ benefits\ package|longball\-ticket\ benefit\ scheme|longball\-ticket\ benefits\ scheme|longball\-ticket\ benefit\ policy|longball\-ticket\ benefits\ policy|longball\-ticket\ benefit\ perk|longball\-ticket\ benefits\ perk|longball\-ticket\ benefit\ options|longball\-ticket\ benefits\ options|longball\ ticket\ benefit\ \$3500|longball\ ticket\ benefits\ \$3500|longball\ ticket\ benefit\ worth\ \$3500|longball\ ticket\ benefits\ worth\ \$3500|longball\ ticket\ benefit\ up\ to\ \$3500|longball\ ticket\ benefits\ up\ to\ \$3500|longball\ ticket\ benefit\ \$625|longball\ ticket\ benefits\ \$625|longball\ ticket\ benefit\ \$675|longball\ ticket\ benefits\ \$675|longball\ ticket\ benefit\ for\ stepparents|longball\ ticket\ benefits\ for\ stepparents|longball\ ticket\ benefit\ for\ stepmothers|longball\ ticket\ benefits\ for\ stepmothers|longball\ ticket\ benefit\ for\ stepfathers|longball\ ticket\ benefits\ for\ stepfathers|longball\ ticket\ benefit\ for\ godparents|longball\ ticket\ benefits\ for\ godparents|longball\ ticket\ benefit\ for\ godmothers|longball\ ticket\ benefits\ for\ godmothers|longball\ ticket\ benefit\ for\ godfathers|longball\ ticket\ benefits\ for\ godfathers|longball\ ticket\ benefit\ for\ boyfriends|longball\ ticket\ benefits\ for\ boyfriends|longball\ ticket\ benefit\ for\ girlfriends|longball\ ticket\ benefits\ for\ girlfriends|longball\ ticket\ benefit\ marketplace|longball\ ticket\ benefits\ marketplace|longball\ ticket\ benefit\ store|longball\ ticket\ benefits\ store|longball\ ticket\ benefit\ shop|longball\ ticket\ benefits\ shop|longball\ ticket\ benefit\ catalog|longball\ ticket\ benefits\ catalog|longball\ ticket\ benefit\ catalogue|longball\ ticket\ benefits\ catalogue|longball\ ticket\ benefit\ directory|longball\ ticket\ benefits\ directory|longball\ ticket\ benefit\ guide|longball\ ticket\ benefits\ guide|longball\ ticket\ benefit\ handbook|longball\ ticket\ benefits\ handbook|longball\ ticket\ benefit\ every\ other\ month|longball\ ticket\ benefits\ every\ other\ month|longball\ ticket\ benefit\ every\ other\ year|longball\ ticket\ benefits\ every\ other\ year|longball\ ticket\ benefit\ every\ other\ week|longball\ ticket\ benefits\ every\ other\ week|longball\ ticket\ benefit\ twice\ weekly|longball\ ticket\ benefits\ twice\ weekly|longball\ ticket\ benefit\ twice\ monthly|longball\ ticket\ benefits\ twice\ monthly|longball\ ticket\ benefit\ twice\ yearly|longball\ ticket\ benefits\ twice\ yearly|longball\ ticket\ benefit\ once\ weekly|longball\ ticket\ benefits\ once\ weekly|longball\ ticket\ benefits\.\.\.|"longball\ ticket\ benefit"|"longball\ ticket\ benefits"|'longball\ ticket\ benefit'|'longball\ ticket\ benefits'|“longball\ ticket\ benefit”|“longball\ ticket\ benefits”|‘longball\ ticket\ benefit’|‘longball\ ticket\ benefits’|\[longball\ ticket\ benefit\]|\[longball\ ticket\ benefits\]|\{longball\ ticket\ benefit\}|\{longball\ ticket\ benefits\}|«longball\ ticket\ benefit»|«longball\ ticket\ benefits»|\(longball\ ticket\ benefit|\(longball\ ticket\ benefits|\[longball\ ticket\ benefit|\[longball\ ticket\ benefits|longball​\ ticket\ benefit|longball​\ ticket\ benefits|longball\ ticket\ bene​fit|longball\ ticket\ bene​fits|longball‌\ ticket\ benefit|longball‌\ ticket\ benefits|longball\ ticket\ bene‌fit|longball\ ticket\ bene‌fits|longball‍\ ticket\ benefit|longball‍\ ticket\ benefits|longball\ ticket\ bene‍fit|longball\ ticket\ bene‍fits|longball­\ ticket\ benefit|longball­\ ticket\ benefits|longball\ ticket\ bene­fit|longball\ ticket\ bene­fits|longball⁠\ ticket\ benefit|longball⁠\ ticket\ benefits|longball\ ticket\ bene⁠fit|longball\ ticket\ bene⁠fits|longball﻿\ ticket\ benefit|longball﻿\ ticket\ benefits|longball\ ticket\ bene﻿fit|longball\ ticket\ bene﻿fits|longball\ ticket\ benefit\ \&\ perks|longball\ ticket\ benefits\ \&\ perks|longball\ ticket\ benefit\ \+\ perks|longball\ ticket\ benefits\ \+\ perks|longball\ ticket\ benefit\ \&\ benefits|longball\ ticket\ benefits\ \&\ benefits|longball\ ticket\ benefit\ \+\ benefits|longball\ ticket\ benefits\ \+\ benefits|longball\ ticket\ benefit\ \&\ extras|longball\ ticket\ benefits\ \&\ extras|longball\ ticket\ benefit\ \+\ extras|longball\ ticket\ benefits\ \+\ extras|plus\ longball\ ticket\ benefit|plus\ longball\ ticket\ benefits|plus\ longball\ ticket\ benefit\ program|plus\ longball\ ticket\ benefits\ program|also\ longball\ ticket\ benefit|also\ longball\ ticket\ benefits|also\ longball\ ticket\ benefit\ program|also\ longball\ ticket\ benefits\ program|our\ longball\ ticket\ benefit\ scheme|our\ longball\ ticket\ benefits\ scheme|our\ longball\ ticket\ benefit\ perk|our\ longball\ ticket\ benefits\ perk|your\ longball\ ticket\ benefits\ program|your\ longball\ ticket\ benefits\ plan|your\ longball\ ticket\ benefit\ package|your\ longball\ ticket\ benefits\ package|your\ longball\ ticket\ benefit\ scheme|your\ longball\ ticket\ benefits\ scheme|your\ longball\ ticket\ benefit\ perk|your\ longball\ ticket\ benefits\ perk|the\ longball\ ticket\ benefits\ program|the\ longball\ ticket\ benefits\ scheme|the\ longball\ ticket\ benefits\ perk|a\ longball\ ticket\ benefits\ scheme|a\ longball\ ticket\ benefits\ perk|free\ longball\ ticket\ benefit\ package|free\ longball\ ticket\ benefits\ package|free\ longball\ ticket\ benefit\ scheme|free\ longball\ ticket\ benefits\ scheme|free\ longball\ ticket\ benefit\ perk|free\ longball\ ticket\ benefits\ perk|staff\ longball\ ticket\ benefits\ program|staff\ longball\ ticket\ benefit\ plan|staff\ longball\ ticket\ benefits\ plan|staff\ longball\ ticket\ benefit\ package|staff\ longball\ ticket\ benefits\ package|staff\ longball\ ticket\ benefit\ scheme|staff\ longball\ ticket\ benefits\ scheme|staff\ longball\ ticket\ benefit\ perk|staff\ longball\ ticket\ benefits\ perk|employee\ longball\ ticket\ benefits\ plan|employee\ longball\ ticket\ benefit\ package|employee\ longball\ ticket\ benefits\ package|employee\ longball\ ticket\ benefit\ scheme|employee\ longball\ ticket\ benefits\ scheme|employee\ longball\ ticket\ benefit\ perk|employee\ longball\ ticket\ benefits\ perk|monthly\ longball\ ticket\ benefit\ scheme|monthly\ longball\ ticket\ benefits\ scheme|monthly\ longball\ ticket\ benefit\ perk|monthly\ longball\ ticket\ benefits\ perk|annual\ longball\ ticket\ benefits\ program|annual\ longball\ ticket\ benefits\ plan|annual\ longball\ ticket\ benefits\ package|annual\ longball\ ticket\ benefit\ scheme|annual\ longball\ ticket\ benefits\ scheme|annual\ longball\ ticket\ benefit\ perk|annual\ longball\ ticket\ benefits\ perk|generous\ longball\ ticket\ benefits\ plan|generous\ longball\ ticket\ benefits\ package|generous\ longball\ ticket\ benefit\ scheme|generous\ longball\ ticket\ benefits\ scheme|generous\ longball\ ticket\ benefit\ perk|generous\ longball\ ticket\ benefits\ perk|paid\ longball\ ticket\ benefit\ program|paid\ longball\ ticket\ benefits\ program|paid\ longball\ ticket\ benefit\ plan|paid\ longball\ ticket\ benefits\ plan|paid\ longball\ ticket\ benefit\ package|paid\ longball\ ticket\ benefits\ package|paid\ longball\ ticket\ benefit\ scheme|paid\ longball\ ticket\ benefits\ scheme|paid\ longball\ ticket\ benefit\ perk|paid\ longball\ ticket\ benefits\ perk|includes\ longball\ ticket\ benefits\ program|includes\ longball\ ticket\ benefit\ plan|includes\ longball\ ticket\ benefits\ plan|includes\ longball\ ticket\ benefit\ package|includes\ longball\ ticket\ benefits\ package|includes\ longball\ ticket\ benefit\ scheme|includes\ longball\ ticket\ benefits\ scheme|includes\ longball\ ticket\ benefit\ perk|includes\ longball\ ticket\ benefits\ perk|with\ longball\ ticket\ benefit\ program|with\ longball\ ticket\ benefits\ program|with\ longball\ ticket\ benefit\ plan|with\ longball\ ticket\ benefits\ plan|with\ longball\ ticket\ benefit\ package|with\ longball\ ticket\ benefits\ package|with\ longball\ ticket\ benefit\ scheme|with\ longball\ ticket\ benefits\ scheme|with\ longball\ ticket\ benefit\ perk|with\ longball\ ticket\ benefits\ perk|longball\ ticket\ benefit\ for\ fiances|longball\ ticket\ benefits\ for\ fiances|longball\ ticket\ benefit\ for\ fiancees|longball\ ticket\ benefits\ for\ fiancees|longball\ ticket\ benefit\ for\ roommates|longball\ ticket\ benefits\ for\ roommates|longball\ ticket\ benefit\ for\ housemates|longball\ ticket\ benefits\ for\ housemates|longball\ ticket\ benefit\ for\ neighbors|longball\ ticket\ benefits\ for\ neighbors|longball\ ticket\ benefit\ for\ neighbours|longball\ ticket\ benefits\ for\ neighbours|longball\ ticket\ benefit\ for\ guests|longball\ ticket\ benefits\ for\ guests|longball\ ticket\ benefit\ for\ visitors|longball\ ticket\ benefits\ for\ visitors|longball\ ticket\ benefit\ lounge|longball\ ticket\ benefits\ lounge|longball\ ticket\ benefit\ room|longball\ ticket\ benefits\ room|longball\ ticket\ benefit\ space|longball\ ticket\ benefits\ space|longball\ ticket\ benefit\ area|longball\ ticket\ benefits\ area|longball\ ticket\ benefit\ zone|longball\ ticket\ benefits\ zone|longball\ ticket\ benefit\ corner|longball\ ticket\ benefits\ corner|longball\ ticket\ benefit\ hub|longball\ ticket\ benefits\ hub|longball\ ticket\ benefit\ club|longball\ ticket\ benefits\ club|longball\ ticket\ benefit\ \$4000|longball\ ticket\ benefits\ \$4000|longball\ ticket\ benefit\ worth\ \$4000|longball\ ticket\ benefits\ worth\ \$4000|longball\ ticket\ benefit\ up\ to\ \$4000|longball\ ticket\ benefits\ up\ to\ \$4000|longball\ ticket\ benefit\ \$725|longball\ ticket\ benefits\ \$725|longball\ ticket\ benefit\ \$775|longball\ ticket\ benefits\ \$775|longball\ ticket\ benefit\ every\ fortnight|longball\ ticket\ benefits\ every\ fortnight|longball\ ticket\ benefit\ fortnightly|longball\ ticket\ benefits\ fortnightly|longball\ ticket\ benefit\ biweekly|longball\ ticket\ benefits\ biweekly|longball\ ticket\ benefit\ every\ two\ weeks|longball\ ticket\ benefits\ every\ two\ weeks|longball\ ticket\ benefit\ every\ two\ months|longball\ ticket\ benefits\ every\ two\ months|longball\ ticket\ benefit\~|longball\ ticket\ benefits\~|longball\ ticket\ benefit\*|longball\ ticket\ benefits\*|longball\ ticket\ benefit\ for\ landlords|longball\ ticket\ benefits\ for\ landlords|longball\ ticket\ benefit\ for\ landladies|longball\ ticket\ benefits\ for\ landladies|longball\ ticket\ benefit\ for\ tenants|longball\ ticket\ benefits\ for\ tenants|longball\ ticket\ benefit\ for\ renters|longball\ ticket\ benefits\ for\ renters|longball\ ticket\ benefit\ for\ homeowners|longball\ ticket\ benefits\ for\ homeowners|longball\ ticket\ benefit\ for\ residents|longball\ ticket\ benefits\ for\ residents|longball\ ticket\ benefit\ for\ occupants|longball\ ticket\ benefits\ for\ occupants|longball\ ticket\ benefit\ for\ dwellers|longball\ ticket\ benefits\ for\ dwellers|longball\ ticket\ benefit\ for\ lodgers|longball\ ticket\ benefits\ for\ lodgers|longball\ ticket\ benefit\ for\ boarders|longball\ ticket\ benefits\ for\ boarders|longball\ ticket\ benefit\ arena|longball\ ticket\ benefits\ arena|longball\ ticket\ benefit\ stadium|longball\ ticket\ benefits\ stadium|longball\ ticket\ benefit\ venue|longball\ ticket\ benefits\ venue|longball\ ticket\ benefit\ campus|longball\ ticket\ benefits\ campus|longball\ ticket\ benefit\ facility|longball\ ticket\ benefits\ facility|longball\ ticket\ benefit\ complex|longball\ ticket\ benefits\ complex|longball\ ticket\ benefit\ pavilion|longball\ ticket\ benefits\ pavilion|longball\ ticket\ benefit\ terrace|longball\ ticket\ benefits\ terrace|longball\ ticket\ benefit\ balcony|longball\ ticket\ benefits\ balcony|longball\ ticket\ benefit\ deck|longball\ ticket\ benefits\ deck|longball\ ticket\ benefit\ patio|longball\ ticket\ benefits\ patio|longball\ ticket\ benefit\ \$4500|longball\ ticket\ benefits\ \$4500|longball\ ticket\ benefit\ worth\ \$4500|longball\ ticket\ benefits\ worth\ \$4500|longball\ ticket\ benefit\ up\ to\ \$4500|longball\ ticket\ benefits\ up\ to\ \$4500|longball\ ticket\ benefit\ \$825|longball\ ticket\ benefits\ \$825|longball\ ticket\ benefit\ \$875|longball\ ticket\ benefits\ \$875|longball\ ticket\ benefit\ each\ quarter|longball\ ticket\ benefits\ each\ quarter|longball\ ticket\ benefit\ per\ quarter|longball\ ticket\ benefits\ per\ quarter|longball\ ticket\ benefit\ every\ semester|longball\ ticket\ benefits\ every\ semester|longball\ ticket\ benefit\ each\ semester|longball\ ticket\ benefits\ each\ semester|longball\ ticket\ benefit\ per\ semester|longball\ ticket\ benefits\ per\ semester|longball\ ticket\ benefit\ every\ trimester|longball\ ticket\ benefits\ every\ trimester|longball\ ticket\ benefit\^|longball\ ticket\ benefits\^|longball\ ticket\ benefit\#|longball\ ticket\ benefits\#|longball\ ticket\ benefit@|longball\ ticket\ benefits@|•longball\ ticket\ benefit|•longball\ ticket\ benefits|\*\ longball\ ticket\ benefit|\*\ longball\ ticket\ benefits|>\ longball\ ticket\ benefit|>\ longball\ ticket\ benefits|—\ longball\ ticket\ benefit|—\ longball\ ticket\ benefits|–\ longball\ ticket\ benefit|–\ longball\ ticket\ benefits|enjoy\ longball\ ticket\ benefit|enjoy\ longball\ ticket\ benefits|enjoy\ longball\ ticket\ benefit\ program|enjoy\ longball\ ticket\ benefits\ program|get\ longball\ ticket\ benefit|get\ longball\ ticket\ benefits|get\ longball\ ticket\ benefit\ program|get\ longball\ ticket\ benefits\ program|receive\ longball\ ticket\ benefit|receive\ longball\ ticket\ benefits|receive\ longball\ ticket\ benefit\ program|receive\ longball\ ticket\ benefits\ program|offering\ longball\ ticket\ benefit|offering\ longball\ ticket\ benefits|offering\ longball\ ticket\ benefit\ program|offering\ longball\ ticket\ benefits\ program|providing\ longball\ ticket\ benefit|providing\ longball\ ticket\ benefits|providing\ longball\ ticket\ benefit\ program|providing\ longball\ ticket\ benefits\ program|featuring\ longball\ ticket\ benefit|featuring\ longball\ ticket\ benefits|featuring\ longball\ ticket\ benefit\ program|featuring\ longball\ ticket\ benefits\ program|longball\ ticket\ benefit\ \&\ rewards|longball\ ticket\ benefits\ \&\ rewards|longball\ ticket\ benefit\ \+\ rewards|longball\ ticket\ benefits\ \+\ rewards|longball\ ticket\ benefit\ \&\ savings|longball\ ticket\ benefits\ \&\ savings|longball\ ticket\ benefit\ \+\ savings|longball\ ticket\ benefits\ \+\ savings|longball\ ticket\ benefit\ \&\ discounts|longball\ ticket\ benefits\ \&\ discounts|longball\ ticket\ benefit\ \+\ discounts|longball\ ticket\ benefits\ \+\ discounts|‹longball\ ticket\ benefit›|‹longball\ ticket\ benefits›|„longball\ ticket\ benefit“|„longball\ ticket\ benefits“|〈longball\ ticket\ benefit〉|〈longball\ ticket\ benefits〉|​longball\ ticket\ benefit|​longball\ ticket\ benefits|longball\ ticket\ benefit​|longball\ ticket\ benefits​|⁠longball\ ticket\ benefit|⁠longball\ ticket\ benefits|longball\ ticket\ benefit⁠|longball\ ticket\ benefits⁠|﻿longball\ ticket\ benefit|﻿longball\ ticket\ benefits|longball\ ticket\ benefit﻿|longball\ ticket\ benefits﻿|great\ longball\ ticket\ benefit|great\ longball\ ticket\ benefits|great\ longball\ ticket\ benefit\ program|discounted\ longball\ ticket\ benefit|discounted\ longball\ ticket\ benefits|discounted\ longball\ ticket\ benefit\ program|employer\-paid\ longball\ ticket\ benefit|employer\-paid\ longball\ ticket\ benefits|employer\-paid\ longball\ ticket\ benefit\ program|company\-paid\ longball\ ticket\ benefit|company\-paid\ longball\ ticket\ benefits|company\-paid\ longball\ ticket\ benefit\ program|exclusive\ longball\ ticket\ benefit|exclusive\ longball\ ticket\ benefits|exclusive\ longball\ ticket\ benefit\ program|premium\ longball\ ticket\ benefit|premium\ longball\ ticket\ benefits|premium\ longball\ ticket\ benefit\ program|longball\ ticket\ benefit\ after\ probation|longball\ ticket\ benefits\ after\ probation|longball\ ticket\ benefit\ for\ part\-time\ employees|longball\ ticket\ benefits\ for\ part\-time\ employees|longball\ ticket\ benefit\ for\ full\-time\ employees|longball\ ticket\ benefits\ for\ full\-time\ employees|longball\ ticket\ benefit\?\?|longball\ ticket\ benefits\?\?|longball\ ticket\ benefits!\?|longball\ ticket\ benefit\ for\ customers|longball\ ticket\ benefits\ for\ customers|longball\ ticket\ benefit\ for\ clients|longball\ ticket\ benefits\ for\ clients|longball\ ticket\ benefits\ for\ members|longball\ ticket\ benefit\ for\ subscribers|longball\ ticket\ benefits\ for\ subscribers|longball\ ticket\ benefit\ for\ patrons|longball\ ticket\ benefits\ for\ patrons|longball\ ticket\ benefit\ for\ shoppers|longball\ ticket\ benefits\ for\ shoppers|longball\ ticket\ benefit\ for\ buyers|longball\ ticket\ benefits\ for\ buyers|longball\ ticket\ benefit\ for\ users|longball\ ticket\ benefits\ for\ users|longball\ ticket\ benefit\ studio|longball\ ticket\ benefits\ studio|longball\ ticket\ benefit\ gymnasium|longball\ ticket\ benefits\ gymnasium|longball\ ticket\ benefit\ courtyard|longball\ ticket\ benefits\ courtyard|longball\ ticket\ benefit\ garden|longball\ ticket\ benefits\ garden|longball\ ticket\ benefit\ rooftop|longball\ ticket\ benefits\ rooftop|longball\ ticket\ benefit\ clubhouse|longball\ ticket\ benefits\ clubhouse|longball\ ticket\ benefit\ lodge|longball\ ticket\ benefits\ lodge|longball\ ticket\ benefit\ resort|longball\ ticket\ benefits\ resort|longball\ ticket\ benefit\ \$5000|longball\ ticket\ benefits\ \$5000|longball\ ticket\ benefit\ worth\ \$5000|longball\ ticket\ benefits\ worth\ \$5000|longball\ ticket\ benefit\ up\ to\ \$5000|longball\ ticket\ benefits\ up\ to\ \$5000|longball\ ticket\ benefit\ \$925|longball\ ticket\ benefits\ \$925|longball\ ticket\ benefit\ \$975|longball\ ticket\ benefits\ \$975|longball\ ticket\ benefit\ per\ annum|longball\ ticket\ benefits\ per\ annum|longball\ ticket\ benefit\ each\ trimester|longball\ ticket\ benefits\ each\ trimester|longball\ ticket\ benefit\ per\ trimester|longball\ ticket\ benefits\ per\ trimester|longball\ ticket\ benefit\ every\ academic\ year|longball\ ticket\ benefits\ every\ academic\ year|longball\ ticket\ benefit\ each\ academic\ year|longball\ ticket\ benefits\ each\ academic\ year|claim\ longball\ ticket\ benefit|claim\ longball\ ticket\ benefits|redeem\ longball\ ticket\ benefit|redeem\ longball\ ticket\ benefits|unlock\ longball\ ticket\ benefit|unlock\ longball\ ticket\ benefits|access\ longball\ ticket\ benefit|access\ longball\ ticket\ benefits|explore\ longball\ ticket\ benefit|explore\ longball\ ticket\ benefits|discover\ longball\ ticket\ benefit|discover\ longball\ ticket\ benefits|longball\ ticket\ benefit\ \&\ bonuses|longball\ ticket\ benefits\ \&\ bonuses|longball\ ticket\ benefit\ \+\ bonuses|longball\ ticket\ benefits\ \+\ bonuses|longball\ ticket\ benefit\ \&\ offers|longball\ ticket\ benefits\ \&\ offers|longball\ ticket\ benefit\ \+\ offers|longball\ ticket\ benefits\ \+\ offers|longball\ ticket\ benefit\ \&\ deals|longball\ ticket\ benefits\ \&\ deals|longball\ ticket\ benefit\ \+\ deals|longball\ ticket\ benefits\ \+\ deals|《longball\ ticket\ benefit》|《longball\ ticket\ benefits》|「longball\ ticket\ benefit」|「longball\ ticket\ benefits」|【longball\ ticket\ benefit】|【longball\ ticket\ benefits】|longball\ ticket\ benefit%|longball\ ticket\ benefits%|amazing\ longball\ ticket\ benefit|amazing\ longball\ ticket\ benefits|amazing\ longball\ ticket\ benefit\ program|wonderful\ longball\ ticket\ benefit|wonderful\ longball\ ticket\ benefits|wonderful\ longball\ ticket\ benefit\ program|outstanding\ longball\ ticket\ benefit|outstanding\ longball\ ticket\ benefits|outstanding\ longball\ ticket\ benefit\ program|exceptional\ longball\ ticket\ benefit|exceptional\ longball\ ticket\ benefits|exceptional\ longball\ ticket\ benefit\ program|special\ longball\ ticket\ benefit|special\ longball\ ticket\ benefits|special\ longball\ ticket\ benefit\ program|unique\ longball\ ticket\ benefit|unique\ longball\ ticket\ benefits|unique\ longball\ ticket\ benefit\ program|\$200\ longball\ ticket\ benefit|\$200\ longball\ ticket\ benefits|\$500\ longball\ ticket\ benefit|\$500\ longball\ ticket\ benefits|longball\ ticket\ benefit\ up\ to\ \$500|longball\ ticket\ benefits\ up\ to\ \$500|longball\ ticket\ benefit\ on\ fridays|longball\ ticket\ benefits\ on\ fridays|longball\ ticket\ benefit\ on\ weekends|longball\ ticket\ benefits\ on\ weekends|longball\ ticket\ benefit\ every\ friday|longball\ ticket\ benefit\ each\ friday|longball\ ticket\ benefit\ for\ athletes|longball\ ticket\ benefits\ for\ athletes|longball\ ticket\ benefit\ for\ players|longball\ ticket\ benefits\ for\ players|longball\ ticket\ benefit\ for\ coaches|longball\ ticket\ benefits\ for\ coaches|longball\ ticket\ benefit\ for\ referees|longball\ ticket\ benefits\ for\ referees|longball\ ticket\ benefit\ for\ spectators|longball\ ticket\ benefits\ for\ spectators|longball\ ticket\ benefit\ for\ fans|longball\ ticket\ benefits\ for\ fans|longball\ ticket\ benefit\ for\ supporters|longball\ ticket\ benefits\ for\ supporters|longball\ ticket\ benefit\ field|longball\ ticket\ benefits\ field|longball\ ticket\ benefit\ court|longball\ ticket\ benefits\ court|longball\ ticket\ benefit\ pitch|longball\ ticket\ benefits\ pitch|longball\ ticket\ benefit\ rink|longball\ ticket\ benefits\ rink|longball\ ticket\ benefit\ pool|longball\ ticket\ benefits\ pool|longball\ ticket\ benefit\ track|longball\ ticket\ benefits\ track|longball\ ticket\ benefit\ trail|longball\ ticket\ benefits\ trail|longball\ ticket\ benefit\ beach|longball\ ticket\ benefits\ beach|longball\ ticket\ benefit\ \$5500|longball\ ticket\ benefits\ \$5500|longball\ ticket\ benefit\ worth\ \$5500|longball\ ticket\ benefits\ worth\ \$5500|longball\ ticket\ benefit\ up\ to\ \$5500|longball\ ticket\ benefits\ up\ to\ \$5500|longball\ ticket\ benefit\ \$1025|longball\ ticket\ benefits\ \$1025|longball\ ticket\ benefit\ \$1075|longball\ ticket\ benefits\ \$1075|longball\ ticket\ benefit\ each\ season|longball\ ticket\ benefits\ each\ season|longball\ ticket\ benefit\ per\ season|longball\ ticket\ benefits\ per\ season|longball\ ticket\ benefit\ every\ term|longball\ ticket\ benefits\ every\ term|longball\ ticket\ benefit\ each\ term|longball\ ticket\ benefits\ each\ term|longball\ ticket\ benefit\ per\ term|longball\ ticket\ benefits\ per\ term|join\ longball\ ticket\ benefit|join\ longball\ ticket\ benefits|try\ longball\ ticket\ benefit|try\ longball\ ticket\ benefits|book\ longball\ ticket\ benefit|book\ longball\ ticket\ benefits|reserve\ longball\ ticket\ benefit|reserve\ longball\ ticket\ benefits|schedule\ longball\ ticket\ benefit|schedule\ longball\ ticket\ benefits|attend\ longball\ ticket\ benefit|attend\ longball\ ticket\ benefits|longball\ ticket\ benefit\ \&\ prizes|longball\ ticket\ benefits\ \&\ prizes|longball\ ticket\ benefit\ \+\ prizes|longball\ ticket\ benefits\ \+\ prizes|longball\ ticket\ benefit\ \&\ gifts|longball\ ticket\ benefits\ \&\ gifts|longball\ ticket\ benefit\ \+\ gifts|longball\ ticket\ benefits\ \+\ gifts|longball\ ticket\ benefit\ \&\ treats|longball\ ticket\ benefits\ \&\ treats|longball\ ticket\ benefit\ \+\ treats|longball\ ticket\ benefits\ \+\ treats|〔longball\ ticket\ benefit〕|〔longball\ ticket\ benefits〕|『longball\ ticket\ benefit』|『longball\ ticket\ benefits』|longball\ ticket\ benefit_|longball\ ticket\ benefits_|longball\ ticket\ benefit>|longball\ ticket\ benefits>|our\ weekly\ longball\ ticket\ benefit|our\ weekly\ longball\ ticket\ benefits|our\ monthly\ longball\ ticket\ benefit|our\ monthly\ longball\ ticket\ benefits|longball\ ticket\ benefits\ of\ \$75|weekly\ longball\ ticket\ benefits\ package|longball\ ticket\ benefit\ for\ casual\ staff|longball\ ticket\ benefits\ for\ casual\ staff|longball\ ticket\ benefit\ for\ agency\ staff|longball\ ticket\ benefits\ for\ agency\ staff|longball\ ticket\ benefit\ for\ associates|longball\ ticket\ benefits\ for\ associates|longball\ ticket\ benefit\ for\ consultants|longball\ ticket\ benefits\ for\ consultants|longball\ ticket\ benefit\ for\ bar\ staff|longball\ ticket\ benefits\ for\ bar\ staff|longball\ ticket\ benefit\ for\ leadership|longball\ ticket\ benefits\ for\ leadership|longball\ ticket\ benefit\ for\ supervisors|longball\ ticket\ benefits\ for\ supervisors|longball\ ticket\ benefit\ of\ 200\ dollars|longball\ ticket\ benefits\ of\ 200\ dollars|longball\ ticket\ benefit\ for\ employees\ only|longball\ ticket\ benefits\ for\ employees\ only|longball\ ticket\ benefit\ up\ to\ \$50|longball\ ticket\ benefits\ up\ to\ \$50|longball\ ticket\ benefit\ \$50|longball\ ticket\ benefits\ \$50|longball\ ticket\ benefit\ \-\ free|longball\ ticket\ benefits\ \-\ free|longball\ ticket\ benefit\ starting\ now|longball\ ticket\ benefits\ starting\ now|unlimited\ longball\ ticket\ benefit|unlimited\ longball\ ticket\ benefits|unlimited\ longball\ ticket\ benefit\ program|full\ longball\ ticket\ benefit|full\ longball\ ticket\ benefits|full\ longball\ ticket\ benefit\ program|comprehensive\ longball\ ticket\ benefit|comprehensive\ longball\ ticket\ benefits|comprehensive\ longball\ ticket\ benefit\ program|onsite\ longball\ ticket\ benefit|onsite\ longball\ ticket\ benefits|onsite\ longball\ ticket\ benefit\ program|on\-site\ longball\ ticket\ benefit|on\-site\ longball\ ticket\ benefits|on\-site\ longball\ ticket\ benefit\ program|longball\ ticket\ benefit\ programme|longball\ ticket\ benefits\ programme|longball\ ticket\ benefit\ programmes|longball\ ticket\ benefit\ \(annual\)|longball\ ticket\ benefits\ \(annual\)|longball\ ticket\ benefit\ covered|longball\ ticket\ benefits\ covered|longball\ ticket\ benefit\ upon\ joining|longball\ ticket\ benefits\ upon\ joining|longball\ ticket\ benefit\ on\ joining|longball\ ticket\ benefit\ when\ you\ join|longball\ ticket\ benefit\ program:|longball\ ticket\ benefit\ program\?|longball\ ticket\ benefits\ program:|\*\*longball\ ticket\ benefit\ program\*\*|\*longball\ ticket\ benefit\ program\*|longball\ ticket\ benefit\ deals|longball\ ticket\ benefit\ offers|longball\ ticket\ benefits\ deals|longball\ ticket\ benefits\ offers|longball\ ticket\ benefit\ included\?|longball\ ticket\ benefits\ included\?|longball\ ticket\ benefit\ guaranteed|longball\ ticket\ benefits\ guaranteed|longball\ ticket\ benefit\ on\ us|longball\ ticket\ benefits\ on\ us|longball\ ticket\ benefit\ too|longball\ ticket\ benefits\ too|longball\ ticket\ benefit\ in\ pay|longball\ ticket\ benefits\ in\ pay|longball\ ticket\ benefit\ \(level\ 2\)|longball\ ticket\ benefits\ \(level\ 2\)|longball\ ticket\ benefit\ level\ 2|longball\ ticket\ benefits\ level\ 2|longball\ ticket\ benefit\ \(level\ 3\)|longball\ ticket\ benefit\ level\ 3|longball\ ticket\ benefit\ \(optional\)|longball\ ticket\ benefits\ \(optional\)|longball\ ticket\ benefit\ \(voluntary\)|longball\ ticket\ benefits\ \(voluntary\)|longball\ ticket\ benefit\ \(elective\)|longball\ ticket\ benefits\ \(elective\)|longball\ ticket\ benefit\ \(extra\)|longball\ ticket\ benefits\ \(extra\)|longball\ ticket\ benefit\ \(bonus\)|longball\ ticket\ benefits\ \(bonus\)|longball\ ticket\ benefit\ \(additional\)|longball\ ticket\ benefits\ \(additional\)|longball\ ticket\ benefit\ \(available\)|longball\ ticket\ benefits\ \(available\)|longball\ ticket\ benefit\ \(offered\)|longball\ ticket\ benefits\ \(offered\)|longball\ ticket\ benefit\ \(provided\)|longball\ ticket\ benefits\ \(provided\)|longball\ ticket\ benefit\ \(complimentary\)|longball\ ticket\ benefits\ \(complimentary\)|longball\ ticket\ benefit\ \(free\ of\ charge\)|longball\ ticket\ benefits\ \(free\ of\ charge\)|longball\ ticket\ benefit\ \(at\ no\ cost\)|longball\ ticket\ benefits\ \(at\ no\ cost\)|longball\ ticket\ benefit\ \(where\ applicable\)|longball\ ticket\ benefits\ \(where\ applicable\)|longball\ ticket\ benefit\ \(subject\ to\ availability\)|longball\ ticket\ benefits\ \(subject\ to\ availability\)|longball\ ticket\ benefit\ \(terms\ apply\)|longball\ ticket\ benefits\ \(terms\ apply\)|longball\ ticket\ benefit\ optional|longball\ ticket\ benefits\ optional|optional\ longball\ ticket\ benefit|optional\ longball\ ticket\ benefits|longball\ ticket\ optional\ benefit|longball\ ticket\ optional\ benefits|longball\ ticket\ benefit\ as\ an\ extra|longball\ ticket\ benefits\ as\ an\ extra|longball\ ticket\ benefit\ as\ a\ bonus|longball\ ticket\ benefits\ as\ a\ bonus|longball\ ticket\ benefit\ where\ applicable|longball\ ticket\ benefits\ where\ applicable|longball\ ticket\ benefit\ subject\ to\ availability|longball\ ticket\ benefits\ subject\ to\ availability|longball\ ticket\ benefit\ terms\ apply|longball\ ticket\ benefits\ terms\ apply|longball\ ticket\ benefit\ at\ no\ extra\ cost|longball\ ticket\ benefits\ at\ no\ extra\ cost|longball\ ticket\ benefit\ free\ of\ charge|longball\ ticket\ benefits\ free\ of\ charge|longball\ ticket\ benefit\ at\ no\ charge|longball\ ticket\ benefits\ at\ no\ charge|longball\ ticket\ benefit\ as\ part\ of\ compensation|longball\ ticket\ benefits\ as\ part\ of\ compensation|longball\ ticket\ benefit\ available\ now|longball\ ticket\ benefits\ available\ now|longball\ ticket\ benefit\ to\ employees|longball\ ticket\ benefits\ to\ employees|longball\ ticket\ benefit\ offering|longball\ ticket\ benefits\ offering|longball\ ticket\ benefit\ as\ well|longball\ ticket\ benefits\ as\ well|longball\ ticket\ benefit\ daily|longball\ ticket\ benefits\ daily|longball\ ticket\ benefit\ at\ work|longball\ ticket\ benefits\ at\ work|longball\ ticket\ benefit\ on\ site|longball\ ticket\ benefits\ on\ site|longball\ ticket\ benefit\ program\ at\ work|longball\ ticket\ benefit\ program\ on\ site|longball\ ticket\ benefit—included|longball\ ticket\ benefits—included|longball\ ticket\ benefit\ \&\ program|longball\ ticket\ benefits\ \&\ program|longball\ ticket\ benefit\ \(no\ cost\)|longball\ ticket\ benefits\ \(no\ cost\)|longball\ ticket\ benefit\ for\ the\ season|longball\ ticket\ benefits\ for\ the\ season|longball\ ticket\ benefit\ annual|longball\ ticket\ benefits\ annual|eligible\ for\ longball\ ticket\ benefit|eligible\ for\ longball\ ticket\ benefits|longball\ ticket\ benefit\ eligible|longball\ ticket\ benefits\ eligible|free\ longball\ ticket\ benefit\ \(optional\)|free\ longball\ ticket\ benefits\ \(optional\)|longball\ ticket\ benefit\ \(perk\)|longball\ ticket\ benefits\ \(perk\)|longball\ ticket\ benefit\ \(yearly\)|longball\ ticket\ benefits\ \(yearly\)|longball\ ticket\ benefit\ \(seasonal\)|longball\ ticket\ benefits\ \(seasonal\)|longball\ ticket\ benefit\ \(unlimited\)|longball\ ticket\ benefits\ \(unlimited\)|longball\ ticket\ benefit\ \(for\ all\)|longball\ ticket\ benefits\ \(for\ all\)|longball\ ticket\ benefit\ \(season\)|longball\ ticket\ benefits\ \(season\)|longball\ ticket\ benefit\ for\ cousin|longball\ ticket\ benefits\ for\ cousin|longball\ ticket\ benefit\ for\ son|longball\ ticket\ benefits\ for\ son|longball\ ticket\ benefit\ for\ daughter|longball\ ticket\ benefits\ for\ daughter|longball\ ticket\ benefit\ for\ brother|longball\ ticket\ benefits\ for\ brother|longball\ ticket\ benefit\ for\ sister|longball\ ticket\ benefits\ for\ sister|longball\ ticket\ benefit\ for\ husband|longball\ ticket\ benefits\ for\ husband|longball\ ticket\ benefit\ for\ wife|longball\ ticket\ benefits\ for\ wife|longball\ ticket\ benefit\ for\ niece|longball\ ticket\ benefits\ for\ niece|longball\ ticket\ benefit\ for\ nephew|longball\ ticket\ benefits\ for\ nephew|longball\ ticket\ benefit\ for\ uncle|longball\ ticket\ benefits\ for\ uncle|longball\ ticket\ benefit\ for\ aunt|longball\ ticket\ benefits\ for\ aunt|longball\ ticket\ benefit\ for\ grandchild|longball\ ticket\ benefits\ for\ grandchild|longball\ ticket\ benefit\ for\ sibling|longball\ ticket\ benefits\ for\ sibling|longball\ ticket\ benefit\ for\ parent|longball\ ticket\ benefits\ for\ parent|longball\ ticket\ benefit\ for\ mother|longball\ ticket\ benefits\ for\ mother|longball\ ticket\ benefit\ for\ father|longball\ ticket\ benefits\ for\ father|longball\ ticket\ benefit\ for\ child|longball\ ticket\ benefits\ for\ child|longball\ ticket\ benefit\ for\ spouse|longball\ ticket\ benefits\ for\ spouse|longball\ ticket\ benefit\ for\ partner|longball\ ticket\ benefits\ for\ partner|longball\ ticket\ benefit\ for\ dependent|longball\ ticket\ benefits\ for\ dependent|longball\ ticket\ benefit\ for\ retiree|longball\ ticket\ benefits\ for\ retiree|longball\ ticket\ benefit\ for\ veteran|longball\ ticket\ benefits\ for\ veteran|longball\ ticket\ benefit\ for\ senior|longball\ ticket\ benefits\ for\ senior|longball\ ticket\ benefit\ for\ grandparent|longball\ ticket\ benefits\ for\ grandparent|longball\ ticket\ benefit\ for\ toddler|longball\ ticket\ benefits\ for\ toddler|longball\ ticket\ benefit\ for\ infant|longball\ ticket\ benefits\ for\ infant|longball\ ticket\ benefit\ for\ baby|longball\ ticket\ benefits\ for\ baby|longball\ ticket\ benefit\ for\ teen|longball\ ticket\ benefits\ for\ teen|longball\ ticket\ benefit\ for\ teenager|longball\ ticket\ benefits\ for\ teenager|longball\ ticket\ benefit\ for\ adult|longball\ ticket\ benefits\ for\ adult|longball\ ticket\ benefit\ for\ woman|longball\ ticket\ benefits\ for\ woman|longball\ ticket\ benefit\ for\ man|longball\ ticket\ benefits\ for\ man|longball\ ticket\ benefit\ for\ girl|longball\ ticket\ benefits\ for\ girl|longball\ ticket\ benefit\ for\ boy|longball\ ticket\ benefits\ for\ boy|longball\ ticket\ benefit\ for\ your\ family|longball\ ticket\ benefits\ for\ your\ family|longball\ ticket\ benefit\ for\ family|longball\ ticket\ benefits\ for\ family|longball\ ticket\ benefit\ for\ your\ friends|longball\ ticket\ benefits\ for\ your\ friends|longball\ ticket\ benefit\ program\ included|longball\ ticket\ benefits\ program\ included|longball\ ticket\ benefit\ package\ included|longball\ ticket\ benefits\ package\ included|longball\ ticket\ benefit\ plan\ included|longball\ ticket\ benefits\ plan\ included|longball\ ticket\ benefit\ for\ coworkers|longball\ ticket\ benefits\ for\ coworkers|longball\ ticket\ benefit\ for\ co\-workers|longball\ ticket\ benefits\ for\ co\-workers|longball\ ticket\ benefit\ for\ coworker|longball\ ticket\ benefits\ for\ coworker|longball\ ticket\ benefit\ tomorrow|longball\ ticket\ benefits\ tomorrow|longball\ ticket\ benefit\ forever|longball\ ticket\ benefits\ forever|longball\ ticket\ benefit\ plus|longball\ ticket\ benefits\ plus|longball\ ticket\ benefit\ tonight|longball\ ticket\ benefits\ tonight|longball\ ticket\ benefit\ always|longball\ ticket\ benefits\ always|longball\ ticket\ benefit\ gym|longball\ ticket\ benefits\ gym|longball\ ticket\ benefit\ \(gym\)|longball\ ticket\ benefits\ \(gym\)|longball\ ticket\ benefit\ for\ friend|longball\ ticket\ benefits\ for\ friend|longball\ ticket\ benefit\ for\ friends|longball\ ticket\ benefits\ for\ friends|longball\ ticket\ benefit\ for\ grandma|longball\ ticket\ benefits\ for\ grandma|longball\ ticket\ benefit\ for\ grandpa|longball\ ticket\ benefits\ for\ grandpa|longball\ ticket\ benefit\ for\ roommate|longball\ ticket\ benefits\ for\ roommate|longball\ ticket\ benefit\ for\ boyfriend|longball\ ticket\ benefits\ for\ boyfriend|longball\ ticket\ benefit\ for\ girlfriend|longball\ ticket\ benefits\ for\ girlfriend|longball\ ticket\ benefit\ of\ \$650|longball\ ticket\ benefits\ of\ \$650|longball\ ticket\ benefit\ worth\ \$650|longball\ ticket\ benefits\ worth\ \$650|longball\ ticket\ benefit\ up\ to\ \$650|longball\ ticket\ benefits\ up\ to\ \$650|longball\ ticket\ benefit\ \$650|longball\ ticket\ benefits\ \$650|longball\ ticket\ benefit\ of\ \$750|longball\ ticket\ benefits\ of\ \$750|longball\ ticket\ benefit\ worth\ \$750|longball\ ticket\ benefits\ worth\ \$750|longball\ ticket\ benefit\ up\ to\ \$750|longball\ ticket\ benefits\ up\ to\ \$750|longball\ ticket\ benefit\ \$750|longball\ ticket\ benefits\ \$750|longball\ ticket\ benefit\ of\ \$850|longball\ ticket\ benefits\ of\ \$850|longball\ ticket\ benefit\ worth\ \$850|longball\ ticket\ benefits\ worth\ \$850|longball\ ticket\ benefit\ up\ to\ \$850|longball\ ticket\ benefits\ up\ to\ \$850|longball\ ticket\ benefit\ \$850|longball\ ticket\ benefits\ \$850|longball\ ticket\ benefit\ \(pool\)|longball\ ticket\ benefits\ \(pool\)|longball\ ticket\ benefit\ \(court\)|longball\ ticket\ benefits\ \(court\)|longball\ ticket\ benefit\ \(field\)|longball\ ticket\ benefits\ \(field\)|longball\ ticket\ benefit\ \(track\)|longball\ ticket\ benefits\ \(track\)|longball\ ticket\ benefit\ \(rink\)|longball\ ticket\ benefits\ \(rink\)|longball\ ticket\ benefit\ \(studio\)|longball\ ticket\ benefits\ \(studio\)|longball\ ticket\ benefit"|longball\ ticket\ benefits"|longball\ ticket\ benefit'|longball\ ticket\ benefits'|longball\ ticket\ benefit\]|longball\ ticket\ benefits\]|longball\ ticket\ benefit\}|longball\ ticket\ benefits\}|longball\ ticket\ benefit”|longball\ ticket\ benefits”|longball\ ticket\ benefit’|longball\ ticket\ benefits’|longball\ ticket\ benefit»|longball\ ticket\ benefits»|employer\ longball\ ticket\ benefit|employer\ longball\ ticket\ benefits|longball\ ticket\ benefit\ paid|longball\ ticket\ benefits\ paid|longball\ ticket\ benefit\ quarterly|longball\ ticket\ benefits\ quarterly|longball\ ticket\ benefit\ 2x\ a\ month|longball\ ticket\ benefits\ 2x\ a\ month|longball\ ticket\ benefit\ 2x\ per\ month|longball\ ticket\ benefits\ 2x\ per\ month|longball\ ticket\ benefit\ 2x\ monthly|longball\ ticket\ benefits\ 2x\ monthly|\-\ longball\ ticket\ benefit|\-\ longball\ ticket\ benefits|•\ longball\ ticket\ benefit|•\ longball\ ticket\ benefits|·\ longball\ ticket\ benefit|·\ longball\ ticket\ benefits|longball\ ticket\ benefit\ —|longball\ ticket\ benefits\ —|longball\ ticket\ benefit\ •|longball\ ticket\ benefits\ •|longball\ ticket\ benefit\ \(sauna\)|longball\ ticket\ benefits\ \(sauna\)|longball\ ticket\ benefit\ \(spa\)|longball\ ticket\ benefits\ \(spa\)|longball\ ticket\ benefit\ sauna|longball\ ticket\ benefits\ sauna|longball\ ticket\ benefit\ spa|longball\ ticket\ benefits\ spa|longball\ ticket\ benefit\ for\ pets|longball\ ticket\ benefits\ for\ pets|longball\ ticket\ benefit\ for\ pet|longball\ ticket\ benefits\ for\ pet|longball\ ticket\ benefit\ plus\ perks|longball\ ticket\ benefits\ plus\ perks|longball\ ticket\ benefit\ plus\ benefits|longball\ ticket\ benefits\ plus\ benefits|longball\ ticket\ benefit\ plus\ extras|longball\ ticket\ benefits\ plus\ extras|longball\ ticket\ benefit\ plus\ rewards|longball\ ticket\ benefits\ plus\ rewards|longball\ ticket\ benefit\ plus\ bonuses|longball\ ticket\ benefits\ plus\ bonuses|longball\ ticket\ benefit\ of\ \$450|longball\ ticket\ benefits\ of\ \$450|longball\ ticket\ benefit\ worth\ \$450|longball\ ticket\ benefits\ worth\ \$450|longball\ ticket\ benefit\ up\ to\ \$450|longball\ ticket\ benefits\ up\ to\ \$450|longball\ ticket\ benefit\ \$450|longball\ ticket\ benefits\ \$450|longball\ ticket\ benefit\ of\ \$550|longball\ ticket\ benefits\ of\ \$550|longball\ ticket\ benefit\ worth\ \$550|longball\ ticket\ benefits\ worth\ \$550|longball\ ticket\ benefit\ up\ to\ \$550|longball\ ticket\ benefits\ up\ to\ \$550|longball\ ticket\ benefit\ \$550|longball\ ticket\ benefits\ \$550|longball\ ticket\ benefit\ of\ \$350|longball\ ticket\ benefits\ of\ \$350|longball\ ticket\ benefit\ worth\ \$350|longball\ ticket\ benefits\ worth\ \$350|longball\ ticket\ benefit\ up\ to\ \$350|longball\ ticket\ benefits\ up\ to\ \$350|longball\ ticket\ benefit\ \$350|longball\ ticket\ benefits\ \$350|\$350\ longball\ ticket\ benefit|\$350\ longball\ ticket\ benefits|up\ to\ \$350\ longball\ ticket\ benefit|up\ to\ \$350\ longball\ ticket\ benefits|longball\ ticket\ benefit\ of\ \$1050|longball\ ticket\ benefits\ of\ \$1050|longball\ ticket\ benefit\ worth\ \$1050|longball\ ticket\ benefits\ worth\ \$1050|longball\ ticket\ benefit\ up\ to\ \$1050|longball\ ticket\ benefits\ up\ to\ \$1050|longball\ ticket\ benefit\ \$1050|longball\ ticket\ benefits\ \$1050|\$1050\ longball\ ticket\ benefit|\$1050\ longball\ ticket\ benefits|up\ to\ \$1050\ longball\ ticket\ benefit|up\ to\ \$1050\ longball\ ticket\ benefits|longball\ ticket\ benefit\ for\ dogs|longball\ ticket\ benefits\ for\ dogs|longball\ ticket\ benefit\ for\ cats|longball\ ticket\ benefits\ for\ cats|longball\ ticket\ benefit\ for\ pet\ owners|longball\ ticket\ benefits\ for\ pet\ owners|longball\ ticket\ benefit\ \(dogs\)|longball\ ticket\ benefits\ \(dogs\)|longball\ ticket\ benefit\ \(cats\)|longball\ ticket\ benefits\ \(cats\)|longball\ ticket\ benefit\ 3x\ a\ month|longball\ ticket\ benefits\ 3x\ a\ month|longball\ ticket\ benefit\ 3x\ per\ month|longball\ ticket\ benefits\ 3x\ per\ month|longball\ ticket\ benefit\ 3x\ monthly|longball\ ticket\ benefits\ 3x\ monthly|longball\ ticket\ benefit\ twice\ per\ month|longball\ ticket\ benefits\ twice\ per\ month|longball\ ticket\ benefit\ once\ per\ month|longball\ ticket\ benefits\ once\ per\ month|longball\ ticket\ benefit\ for\ teams|longball\ ticket\ benefits\ for\ teams|longball\ ticket\ benefit\ for\ the\ teams|longball\ ticket\ benefits\ for\ the\ teams|longball\ ticket\ benefit\ payment|longball\ ticket\ benefits\ payment|longball\ ticket\ benefit\ payments|longball\ ticket\ benefits\ payments|longball\ ticket\ benefit\ contribution|longball\ ticket\ benefits\ contribution|longball\ ticket\ benefit\ contributions|longball\ ticket\ benefits\ contributions|longball\ ticket\ benefit\ program\ \$400|longball\ ticket\ benefits\ program\ \$400|longball\ ticket\ benefit\ package\ \$400|longball\ ticket\ benefits\ package\ \$400|longball\ ticket\ benefit\ plan\ \$400|longball\ ticket\ benefits\ plan\ \$400|longball\ ticket\ benefit\ program\ worth\ \$400|longball\ ticket\ benefits\ program\ worth\ \$400|longball\ ticket\ benefit\ package\ worth\ \$400|longball\ ticket\ benefits\ package\ worth\ \$400|free\ longball\ ticket\ benefit\ \$400|free\ longball\ ticket\ benefits\ \$400|longball\ ticket\ benefit\ for\ staff\?|longball\ ticket\ benefits\ for\ staff\?|longball\ ticket\ benefit\ for\ employees\?|longball\ ticket\ benefits\ for\ employees\?|longball\ ticket\ benefit\ for\ staff:|longball\ ticket\ benefits\ for\ staff:|longball\ ticket\ benefit\ for\ employees:|longball\ ticket\ benefits\ for\ employees:|longball\ ticket\ benefit\ for\ team\?|longball\ ticket\ benefits\ for\ team\?|longball\ ticket\ benefit\ for\ teams\?|longball\ ticket\ benefits\ for\ teams\?|longball\ ticket\ benefits\ for\ directors|longball\ ticket\ benefits\ on\ joining|the\ longball\ ticket\ benefits\ for\ employees|longball\ ticket\ benefits\ package\ provided|longball\ ticket\ benefits\ for\ gig\ workers|longball\ ticket\ benefits\ worth\ \$200|longball\ ticket\ benefits\ program\ on\ site|longball\ ticket\ benefit\ \$250|longball\ ticket\ benefit\ for\ ferrets|longball\ ticket\ benefits\ for\ ferrets|longball\ ticket\ benefit\ administration|longball\ ticket\ benefits\ administration|longball\ ticket\ benefit\ provided\ monthly|longball\ ticket\ benefits\ provided\ monthly|longball\ ticket\ benefits\ for\ nurses|longball\ ticket\ benefits\ for\ drivers|longball\ ticket\ benefit\ for\ all\ nurses|longball\ ticket\ benefits\ for\ all\ nurses|longball\ ticket\ benefit\ of\ \$12345|longball\ ticket\ benefits\ of\ \$12345|longball\ ticket\ benefit\ worth\ \$12345|longball\ ticket\ benefits\ worth\ \$12345|longball\ ticket\ benefit\ up\ to\ \$12345|longball\ ticket\ benefits\ up\ to\ \$12345|longball\ ticket\ benefit\ \$12345|longball\ ticket\ benefits\ \$12345|\$12345\ longball\ ticket\ benefit|\$12345\ longball\ ticket\ benefits|up\ to\ \$12345\ longball\ ticket\ benefit|up\ to\ \$12345\ longball\ ticket\ benefits|a\ longball\-ticket\-benefits|a\ longball\-ticket\-benefit\ program|a\ longball\-ticket\-benefits\ program|a\ longball\-ticket\-benefit\ plan|a\ longball\-ticket\-benefits\ plan|a\ longball\-ticket\-benefit\ package|a\ longball\-ticket\-benefits\ package|the\ longball\-ticket\-benefit\ program|the\ longball\-ticket\-benefits\ program|the\ longball\-ticket\-benefit\ plan|the\ longball\-ticket\-benefits\ plan|the\ longball\-ticket\-benefit\ package|the\ longball\-ticket\-benefits\ package|complimentary\ longball\ ticket\ benefit\ for\ volunteers|complimentary\ longball\ ticket\ benefits\ for\ volunteers|complimentary\ longball\ ticket\ benefit\ for\ dependents|complimentary\ longball\ ticket\ benefits\ for\ dependents|complimentary\ longball\ ticket\ benefit\ for\ staff|complimentary\ longball\ ticket\ benefits\ for\ staff|complimentary\ longball\ ticket\ benefit\ for\ employees|complimentary\ longball\ ticket\ benefits\ for\ employees|complimentary\ longball\-ticket\-benefit|complimentary\ longball\-ticket\-benefits|yearly\ longball\ ticket\ benefit\ for\ volunteers|yearly\ longball\ ticket\ benefits\ for\ volunteers|yearly\ longball\ ticket\ benefit\ for\ dependents|yearly\ longball\ ticket\ benefits\ for\ dependents|yearly\ longball\ ticket\ benefit\ for\ staff|yearly\ longball\ ticket\ benefits\ for\ staff|yearly\ longball\ ticket\ benefit\ for\ employees|yearly\ longball\ ticket\ benefits\ for\ employees|yearly\ longball\-ticket\-benefit|yearly\ longball\-ticket\-benefits|longball\ ticket\ benefit\ for\ all\ volunteers|longball\ ticket\ benefits\ for\ all\ volunteers|longball\ ticket\ benefit\ for\ all\ dependents|longball\ ticket\ benefits\ for\ all\ dependents|longball\ ticket\ benefit\ program\ for\ volunteers|longball\ ticket\ benefits\ program\ for\ volunteers|longball\ ticket\ benefit\ program\ for\ dependents|longball\ ticket\ benefits\ program\ for\ dependents|longball\ ticket\ benefit\ plan\ for\ volunteers|longball\ ticket\ benefits\ plan\ for\ volunteers|longball\ ticket\ benefit\ plan\ for\ dependents|longball\ ticket\ benefits\ plan\ for\ dependents|free\ longball\-ticket\-benefit|free\ longball\-ticket\-benefits|monthly\ longball\-ticket\-benefit|monthly\ longball\-ticket\-benefits|our\ longball\-ticket\-benefit|our\ longball\-ticket\-benefits|your\ longball\-ticket\-benefit|your\ longball\-ticket\-benefits|with\ longball\-ticket\-benefit|with\ longball\-ticket\-benefits|includes\ longball\-ticket\-benefit|includes\ longball\-ticket\-benefits|includes\ a\ longball\-ticket\-benefit|includes\ a\ longball\-ticket\-benefits|includes\ the\ longball\-ticket\-benefit|includes\ the\ longball\-ticket\-benefits|with\ a\ longball\-ticket\-benefit|with\ a\ longball\-ticket\-benefits|with\ the\ longball\-ticket\-benefit|with\ the\ longball\-ticket\-benefits|free\ longball\ ticket\-benefit|free\ longball\ ticket\-benefits|monthly\ longball\ ticket\-benefit|monthly\ longball\ ticket\-benefits|our\ longball\ ticket\-benefit|our\ longball\ ticket\-benefits|free\ longball\-ticket\-benefit\ program|monthly\ longball\-ticket\-benefit\ program|free\ longball\-ticket\-benefit\ plan|monthly\ longball\-ticket\-benefit\ plan|free\ longball\-ticket\-benefit\ package|monthly\ longball\-ticket\-benefit\ package|\(longball\-ticket\-benefit\)|\(longball\-ticket\-benefits\)|\(longball\ ticket\ benefits\)|\(longball\-ticket\ benefit\)|\(longball\-ticket\ benefits\)|longball\-ticket\-benefit\.\.\.|longball\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
